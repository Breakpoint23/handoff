import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeItemFromMarkdown,
  serializeItemMarkdown,
  buildDispatchItemUpdate,
  diffItems,
  VALID_TYPES,
  VALID_STATUSES,
  VALID_PRIORITIES,
  VALID_DISPATCH_ACTIONS,
} from './markdown.js';
import {
  ensureGitRepo,
  commitAll,
  getGitStatus,
  listProposalBranches,
  getFileAtRef,
  getBranchDiff,
  mergeProposalBranch,
  rejectProposalBranch,
  runGit,
  syncWithRemote,
} from './git.js';
import {
  listOpenPullRequests,
  getPullRequestFiles,
  getFileContentAtRef,
  mergePullRequest,
  closePullRequest,
  deleteRemoteBranch,
} from './github.js';

const PROJECTS_FILE = 'projects.json';
const ITEMS_DIR = 'items';

const DEFAULT_PROJECTS = [
  {
    slug: 'general',
    name: 'General',
    description: 'Cross-project ideas, bugs, and tasks',
    repo: '',
    color: '#6366f1',
  },
];

export function slugify(input) {
  return String(input || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'project';
}

export function generateAgentsMd(defaultBranch = 'main') {
  return `# Handoff — AI Agent Guide

This repository stores feature requests and bug reports as Markdown files with YAML frontmatter.

## Repository Layout
- \`projects.json\` — Registered projects (\`slug\`, \`name\`, \`description\`, \`repo\`, \`color\`)
- \`items/<project-slug>/<ID>.md\` — Individual bug (\`BUG-001.md\`) and feature (\`FEAT-001.md\`) items

## Item Schema
\`\`\`markdown
---
id: BUG-001
project: my-project
type: bug # bug | feature
title: Short descriptive title
status: todo # backlog | todo | in_progress | done | wont_fix
priority: high # low | medium | high | critical
labels: [backend, auth]
author: agent:claude
created_at: 2026-01-01T00:00:00.000Z
updated_at: 2026-01-01T00:00:00.000Z
---

## Description
Context, reproduction steps, or acceptance criteria.
\`\`\`

## Rules for AI Agents
1. **Pull before reading**: Always run \`git pull origin ${defaultBranch}\` (or \`handoff sync\`) before checking items.
2. **Never push directly to \`${defaultBranch}\`** for updates that require user approval.
3. **Propose changes via a \`proposal/*\` branch & Pull Request**:
   - Create a branch named \`proposal/<short-slug>\`
   - Add or update the relevant \`items/<project>/<ID>.md\` file(s)
   - Commit and push the branch, then open a Pull Request against \`${defaultBranch}\`
   - Or use the CLI helper:
     - \`handoff list --project <slug> --status todo\`
     - \`handoff propose-create --project <slug> --type bug --title "..." --body "..." --push --pr\`
     - \`handoff propose-update BUG-001 --status done --branch feat/fix --code-pr "https://..." --chat-id "\${ANTIGRAVITY_CONVERSATION_ID:-}" --clear-dispatch --append-note "Fixed in commit abc123" --push --pr\`
4. **User Dispatches & Mid-Run Approvals**:
   - Items may contain \`dispatch_action\` (\`plan\`, \`work\`, \`orchestrate\`, \`merge\`, \`message\`), \`dispatch_message\`, and \`chat_id\` set from the Handoff UI.
   - **\`plan\` (default):** Research read-only and propose a concise implementation plan before modifying code.
   - **\`work\` / \`orchestrate\` / \`merge\` / \`message\`:** Execute the approved instruction (for \`orchestrate\`, run optional \`flash\` explorer -> branch implementation -> independent \`flash\` diff review), run verification, and pass \`--chat-id\` + \`--clear-dispatch\` in your \`propose-update\`.
   - If blocked on an ambiguity or risky decision, stop cleanly and submit \`propose-update <ID> --status in_progress --chat-id "\${ANTIGRAVITY_CONVERSATION_ID:-}" --clear-dispatch --append-note "NEEDS APPROVAL: <question & options>" --push --pr\`.
5. The user reviews your proposal in the Handoff Web UI and approves/merges or rejects it with feedback.
`;
}

export class TrackerStore {
  constructor(config) {
    this.config = config;
    this.dataDir = config.dataDir;
  }

  async ensureInitialized() {
    await ensureGitRepo(this.dataDir, this.config.defaultBranch || 'main');

    const projectsPath = path.join(this.dataDir, PROJECTS_FILE);
    const itemsDir = path.join(this.dataDir, ITEMS_DIR);
    const agentsPath = path.join(this.dataDir, 'AGENTS.md');
    let createdInitial = false;

    if (!fs.existsSync(itemsDir)) {
      fs.mkdirSync(itemsDir, { recursive: true });
      createdInitial = true;
    }

    if (!fs.existsSync(projectsPath)) {
      fs.writeFileSync(projectsPath, JSON.stringify({ projects: DEFAULT_PROJECTS }, null, 2) + '\n');
      createdInitial = true;
    }

    if (!fs.existsSync(agentsPath)) {
      fs.writeFileSync(agentsPath, generateAgentsMd(this.config.defaultBranch || 'main'));
      createdInitial = true;
    }

    const status = await getGitStatus(this.dataDir);
    if (!status.hasCommits || createdInitial) {
      await commitAll(this.dataDir, 'chore: initialize tracker repository');
    }
  }

  getProjects() {
    const projectsPath = path.join(this.dataDir, PROJECTS_FILE);
    if (!fs.existsSync(projectsPath)) return [...DEFAULT_PROJECTS];
    try {
      const parsed = JSON.parse(fs.readFileSync(projectsPath, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : parsed.projects;
      return Array.isArray(list) && list.length > 0 ? list : [...DEFAULT_PROJECTS];
    } catch {
      return [...DEFAULT_PROJECTS];
    }
  }

  async saveProjects(projects, commitMsg = 'chore: update projects') {
    const projectsPath = path.join(this.dataDir, PROJECTS_FILE);
    fs.writeFileSync(projectsPath, JSON.stringify({ projects }, null, 2) + '\n');
    if (this.config.autoCommit) {
      await commitAll(this.dataDir, commitMsg);
      if (this.config.autoPush) {
        await this.tryAutoPush();
      }
    }
    return projects;
  }

  async tryAutoPush() {
    try {
      const status = await getGitStatus(this.dataDir);
      if (!status.remoteUrl) return;
      const targetBranch = status.branch || this.config.defaultBranch || 'main';
      await runGit(this.dataDir, ['push', '-u', 'origin', targetBranch]);
    } catch {
      // Best-effort background sync; explicit Sync surfaces any errors
    }
  }

  async createProject({ name, slug, description = '', repo = '', color = '#6366f1' }) {
    if (!name || !name.trim()) throw new Error('Project name is required.');
    const projects = this.getProjects();
    const finalSlug = slugify(slug || name);
    if (projects.some((p) => p.slug === finalSlug)) {
      throw new Error(`Project "${finalSlug}" already exists.`);
    }
    const project = {
      slug: finalSlug,
      name: name.trim(),
      description: description.trim(),
      repo: repo.trim(),
      color: color || '#6366f1',
    };
    projects.push(project);
    fs.mkdirSync(path.join(this.dataDir, ITEMS_DIR, finalSlug), { recursive: true });
    await this.saveProjects(projects, `chore: add project ${finalSlug}`);
    return project;
  }

  async updateProject(slug, updates) {
    const projects = this.getProjects();
    const idx = projects.findIndex((p) => p.slug === slug);
    if (idx === -1) throw new Error(`Project "${slug}" not found.`);
    projects[idx] = {
      ...projects[idx],
      name: updates.name !== undefined ? String(updates.name).trim() : projects[idx].name,
      description:
        updates.description !== undefined
          ? String(updates.description).trim()
          : projects[idx].description,
      repo: updates.repo !== undefined ? String(updates.repo).trim() : projects[idx].repo,
      color: updates.color !== undefined ? String(updates.color) : projects[idx].color,
    };
    await this.saveProjects(projects, `chore: update project ${slug}`);
    return projects[idx];
  }

  async deleteProject(slug) {
    if (slug === 'general') throw new Error('Cannot delete the default "general" project.');
    const items = this.listItems({ project: slug });
    if (items.length > 0) {
      throw new Error(`Project "${slug}" still has ${items.length} item(s). Move or delete them first.`);
    }
    const projects = this.getProjects().filter((p) => p.slug !== slug);
    await this.saveProjects(projects, `chore: delete project ${slug}`);
    const dir = path.join(this.dataDir, ITEMS_DIR, slug);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    return { deleted: slug };
  }

  listItems(filters = {}) {
    const itemsRoot = path.join(this.dataDir, ITEMS_DIR);
    if (!fs.existsSync(itemsRoot)) return [];

    const items = [];
    const walk = (dir, inferredProject) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, entry.name);
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          const content = fs.readFileSync(full, 'utf8');
          const idFromFile = entry.name.replace(/\.md$/, '');
          const item = normalizeItemFromMarkdown(content, {
            id: idFromFile,
            project: inferredProject || 'general',
          });
          item.filePath = path.relative(this.dataDir, full);
          items.push(item);
        }
      }
    };
    walk(itemsRoot, null);

    let result = items;
    if (filters.project && filters.project !== 'all') {
      result = result.filter((i) => i.project === filters.project);
    }
    if (filters.type && filters.type !== 'all') {
      result = result.filter((i) => i.type === filters.type);
    }
    if (filters.status && filters.status !== 'all') {
      result = result.filter((i) => i.status === filters.status);
    }
    if (filters.priority && filters.priority !== 'all') {
      result = result.filter((i) => i.priority === filters.priority);
    }
    if (filters.q) {
      const q = filters.q.toLowerCase();
      result = result.filter(
        (i) =>
          i.id.toLowerCase().includes(q) ||
          i.title.toLowerCase().includes(q) ||
          i.body.toLowerCase().includes(q) ||
          i.labels.some((l) => l.toLowerCase().includes(q))
      );
    }

    // Sort newest updated first
    result.sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime());
    return result;
  }

  getItem(id) {
    const all = this.listItems();
    return all.find((i) => i.id.toLowerCase() === String(id).toLowerCase()) || null;
  }

  generateNextId(type = 'bug') {
    const prefix = type === 'feature' ? 'FEAT' : 'BUG';
    const all = this.listItems();
    let maxNum = 0;
    const regex = new RegExp(`^${prefix}-(\\d+)$`, 'i');
    for (const item of all) {
      const m = item.id.match(regex);
      if (m) {
        const n = Number(m[1]);
        if (n > maxNum) maxNum = n;
      }
    }
    return `${prefix}-${String(maxNum + 1).padStart(3, '0')}`;
  }

  async generateUniqueNextId(type = 'bug') {
    const prefix = type === 'feature' ? 'FEAT' : 'BUG';
    const regex = new RegExp(`(?:^|/)${prefix}-(\\d+)(?:\\.md)?$`, 'i');
    let maxNum = 0;

    for (const item of this.listItems()) {
      const m = item.id.match(regex);
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
    }

    const refs = await runGit(this.dataDir, [
      'for-each-ref',
      '--format=%(refname:short)',
      'refs/heads/proposal/*',
      'refs/remotes/origin/proposal/*',
    ]);
    if (refs.ok && refs.stdout.trim()) {
      for (const ref of refs.stdout.split('\n').filter(Boolean)) {
        const files = await runGit(this.dataDir, ['ls-tree', '-r', '--name-only', ref, ITEMS_DIR]);
        if (!files.ok) continue;
        for (const f of files.stdout.split('\n')) {
          const m = f.match(regex);
          if (m) maxNum = Math.max(maxNum, Number(m[1]));
        }
      }
    }

    return `${prefix}-${String(maxNum + 1).padStart(3, '0')}`;
  }

  async createItem(input) {
    const type = VALID_TYPES.includes(input.type) ? input.type : 'bug';
    const status = VALID_STATUSES.includes(input.status) ? input.status : 'todo';
    const priority = VALID_PRIORITIES.includes(input.priority) ? input.priority : 'medium';
    const project = slugify(input.project || 'general');
    const title = String(input.title || '').trim();
    if (!title) throw new Error('Title is required.');

    // Auto-register project if missing
    const projects = this.getProjects();
    if (!projects.some((p) => p.slug === project)) {
      projects.push({
        slug: project,
        name: project,
        description: '',
        repo: '',
        color: '#6366f1',
      });
      await this.saveProjects(projects, `chore: auto-register project ${project}`);
    }

    const now = new Date().toISOString();
    const id = input.id || this.generateNextId(type);
    const labels = Array.isArray(input.labels)
      ? input.labels.map((l) => String(l).trim()).filter(Boolean)
      : typeof input.labels === 'string'
        ? input.labels.split(',').map((l) => l.trim()).filter(Boolean)
        : [];

    const item = {
      id,
      project,
      type,
      title,
      status,
      priority,
      labels,
      author: input.author || 'user',
      created_at: now,
      updated_at: now,
      code_branch: String(input.code_branch || input.codeBranch || '').trim(),
      code_pr: String(input.code_pr || input.codePr || '').trim(),
      chat_id: String(input.chat_id || input.chatId || '').trim(),
      dispatch_id: String(input.dispatch_id || '').trim(),
      dispatch_action: VALID_DISPATCH_ACTIONS.includes(input.dispatch_action)
        ? input.dispatch_action
        : '',
      dispatch_message: String(input.dispatch_message || '').trim(),
      dispatch_requested_at: String(input.dispatch_requested_at || '').trim(),
      body: String(input.body || '').trim(),
    };

    const projectDir = path.join(this.dataDir, ITEMS_DIR, project);
    fs.mkdirSync(projectDir, { recursive: true });
    const fullPath = path.join(projectDir, `${id}.md`);
    fs.writeFileSync(fullPath, serializeItemMarkdown(item));
    item.filePath = path.relative(this.dataDir, fullPath);

    if (this.config.autoCommit) {
      await commitAll(this.dataDir, `${type}: add ${id} - ${title}`);
      if (this.config.autoPush) await this.tryAutoPush();
    }
    return item;
  }

  async updateItem(id, updates) {
    const existing = this.getItem(id);
    if (!existing) throw new Error(`Item "${id}" not found.`);

    const oldFullPath = path.join(this.dataDir, existing.filePath);
    const nextProject = updates.project ? slugify(updates.project) : existing.project;
    const nextLabels =
      updates.labels === undefined
        ? existing.labels
        : Array.isArray(updates.labels)
          ? updates.labels.map((l) => String(l).trim()).filter(Boolean)
          : String(updates.labels)
              .split(',')
              .map((l) => l.trim())
              .filter(Boolean);

    const nextCodeBranch =
      updates.code_branch !== undefined
        ? String(updates.code_branch || '').trim()
        : updates.codeBranch !== undefined
          ? String(updates.codeBranch || '').trim()
          : existing.code_branch || '';
    const nextCodePr =
      updates.code_pr !== undefined
        ? String(updates.code_pr || '').trim()
        : updates.codePr !== undefined
          ? String(updates.codePr || '').trim()
          : existing.code_pr || '';
    const nextChatId =
      updates.chat_id !== undefined
        ? String(updates.chat_id || '').trim()
        : updates.chatId !== undefined
          ? String(updates.chatId || '').trim()
          : existing.chat_id || '';

    const updated = {
      ...existing,
      project: nextProject,
      type: VALID_TYPES.includes(updates.type) ? updates.type : existing.type,
      title: updates.title !== undefined ? String(updates.title).trim() : existing.title,
      status: VALID_STATUSES.includes(updates.status) ? updates.status : existing.status,
      priority: VALID_PRIORITIES.includes(updates.priority) ? updates.priority : existing.priority,
      labels: nextLabels,
      code_branch: nextCodeBranch,
      code_pr: nextCodePr,
      chat_id: nextChatId,
      dispatch_id:
        updates.clearDispatch
          ? ''
          : updates.dispatch_id !== undefined
            ? String(updates.dispatch_id || '').trim()
            : existing.dispatch_id || '',
      dispatch_action:
        updates.clearDispatch
          ? ''
          : updates.dispatch_action !== undefined
            ? VALID_DISPATCH_ACTIONS.includes(updates.dispatch_action)
              ? updates.dispatch_action
              : ''
            : existing.dispatch_action || '',
      dispatch_message:
        updates.clearDispatch
          ? ''
          : updates.dispatch_message !== undefined
            ? String(updates.dispatch_message || '').trim()
            : existing.dispatch_message || '',
      dispatch_requested_at:
        updates.clearDispatch
          ? ''
          : updates.dispatch_requested_at !== undefined
            ? String(updates.dispatch_requested_at || '').trim()
            : existing.dispatch_requested_at || '',
      body: updates.body !== undefined ? String(updates.body).trim() : existing.body,
      updated_at: new Date().toISOString(),
    };

    if (!updated.title) throw new Error('Title cannot be empty.');

    const nextDir = path.join(this.dataDir, ITEMS_DIR, nextProject);
    fs.mkdirSync(nextDir, { recursive: true });
    const nextFullPath = path.join(nextDir, `${existing.id}.md`);

    if (nextFullPath !== oldFullPath && fs.existsSync(oldFullPath)) {
      fs.unlinkSync(oldFullPath);
    }

    fs.writeFileSync(nextFullPath, serializeItemMarkdown(updated));
    updated.filePath = path.relative(this.dataDir, nextFullPath);

    if (this.config.autoCommit) {
      await commitAll(this.dataDir, `update: ${existing.id} (${updated.status})`);
      if (this.config.autoPush) await this.tryAutoPush();
    }
    return updated;
  }

  async deleteItem(id) {
    const existing = this.getItem(id);
    if (!existing) throw new Error(`Item "${id}" not found.`);
    const fullPath = path.join(this.dataDir, existing.filePath);
    if (fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
    }
    if (this.config.autoCommit) {
      await commitAll(this.dataDir, `delete: ${existing.id} - ${existing.title}`);
      if (this.config.autoPush) await this.tryAutoPush();
    }
    return { deleted: existing.id };
  }

  async dispatchItem(id, options = {}) {
    const existing = this.getItem(id);
    if (!existing) throw new Error(`Item "${id}" not found.`);
    if (!options.clear && options.action && !VALID_DISPATCH_ACTIONS.includes(options.action)) {
      throw new Error(`Invalid dispatch action "${options.action}". Use: ${VALID_DISPATCH_ACTIONS.join(', ')}`);
    }

    const updated = buildDispatchItemUpdate(existing, options);
    const fullPath = path.join(this.dataDir, existing.filePath);
    fs.writeFileSync(fullPath, serializeItemMarkdown(updated));
    updated.filePath = existing.filePath;

    if (this.config.autoCommit) {
      const msg = options.clear
        ? `dispatch: clear ${existing.id}`
        : `dispatch: ${existing.id} (${updated.dispatch_action})`;
      await commitAll(this.dataDir, msg);
      if (this.config.autoPush) await this.tryAutoPush();
    }
    return updated;
  }

  /**
   * List pending agent proposals from:
   * 1) Open GitHub Pull Requests (when githubRepo + githubToken are configured)
   * 2) Local/remote `proposal/*` git branches (works offline & locally!)
   */
  async listProposals() {
    const status = await getGitStatus(this.dataDir);
    const baseBranch = status.branch || this.config.defaultBranch || 'main';
    const proposals = [];
    const seenBranches = new Set();

    const ghRepo = this.config.githubRepo || status.githubRepoDetected;
    const ghToken = this.config.githubToken;

    // 1. Fetch open GitHub Pull Requests if configured
    if (ghRepo && ghToken) {
      try {
        const prs = await listOpenPullRequests(ghRepo, ghToken);
        for (const pr of prs) {
          seenBranches.add(pr.head.ref);
          const files = await getPullRequestFiles(ghRepo, ghToken, pr.number);
          const itemDiffs = [];
          const rawPatches = [];

          for (const file of files) {
            if (file.patch) {
              rawPatches.push(`--- ${file.filename}\n${file.patch}`);
            }
            if (file.filename.startsWith('items/') && file.filename.endsWith('.md')) {
              const beforeContent =
                file.status === 'added'
                  ? null
                  : await getFileContentAtRef(ghRepo, ghToken, file.filename, pr.base.sha);
              const afterContent =
                file.status === 'removed'
                  ? null
                  : await getFileContentAtRef(ghRepo, ghToken, file.filename, pr.head.sha);

              const beforeItem = beforeContent ? normalizeItemFromMarkdown(beforeContent) : null;
              const afterItem = afterContent ? normalizeItemFromMarkdown(afterContent) : null;
              itemDiffs.push({
                filePath: file.filename,
                ...diffItems(beforeItem, afterItem),
              });
            }
          }

          proposals.push({
            id: `pr-${pr.number}`,
            source: 'github_pr',
            prNumber: pr.number,
            htmlUrl: pr.html_url,
            branchName: pr.head.ref,
            baseBranch: pr.base.ref,
            title: pr.title,
            description: pr.body || '',
            author: pr.user ? pr.user.login : 'agent',
            updatedAt: pr.updated_at,
            itemDiffs,
            rawDiff: rawPatches.join('\n\n'),
          });
        }
      } catch (err) {
        proposals.push({
          id: 'github-error',
          source: 'error',
          title: 'Could not fetch GitHub PRs',
          description: err.message,
          itemDiffs: [],
        });
      }
    }

    // 2. Discover local / origin proposal/* branches not already represented by a PR
    const branches = await listProposalBranches(this.dataDir, baseBranch);
    for (const br of branches) {
      if (seenBranches.has(br.branchName)) continue;

      const itemDiffs = [];
      for (const line of br.changedFilesRaw.split('\n')) {
        if (!line.trim()) continue;
        const [changeType, filePath] = line.split(/\t+/);
        if (!filePath || !filePath.startsWith('items/') || !filePath.endsWith('.md')) continue;

        const beforeContent =
          changeType.startsWith('A') ? null : await getFileAtRef(this.dataDir, baseBranch, filePath);
        const afterContent =
          changeType.startsWith('D') ? null : await getFileAtRef(this.dataDir, br.refName, filePath);

        const beforeItem = beforeContent ? normalizeItemFromMarkdown(beforeContent) : null;
        const afterItem = afterContent ? normalizeItemFromMarkdown(afterContent) : null;
        itemDiffs.push({
          filePath,
          ...diffItems(beforeItem, afterItem),
        });
      }

      const rawDiff = await getBranchDiff(this.dataDir, baseBranch, br.refName);

      proposals.push({
        id: `branch-${br.branchName}`,
        source: 'git_branch',
        refName: br.refName,
        branchName: br.branchName,
        isRemote: br.isRemote,
        baseBranch,
        title: br.title,
        description: '',
        author: br.author,
        updatedAt: br.updatedAt,
        itemDiffs,
        rawDiff,
      });
    }

    return proposals;
  }

  async approveProposal({ source, prNumber, refName, branchName }) {
    const status = await getGitStatus(this.dataDir);
    const baseBranch = status.branch || this.config.defaultBranch || 'main';
    const ghRepo = this.config.githubRepo || status.githubRepoDetected;
    const ghToken = this.config.githubToken;

    if (source === 'github_pr') {
      if (!ghRepo || !ghToken) throw new Error('GitHub repo and token required to merge PR.');
      await mergePullRequest(ghRepo, ghToken, prNumber);
      if (branchName && branchName.startsWith('proposal/')) {
        await deleteRemoteBranch(ghRepo, ghToken, branchName);
      }
      // Pull merged changes locally if remote is configured
      if (status.remoteUrl) {
        await syncWithRemote(this.dataDir, baseBranch);
      }
      return { ok: true, merged: `PR #${prNumber}` };
    }

    if (source === 'git_branch') {
      const res = await mergeProposalBranch(
        this.dataDir,
        refName || branchName,
        branchName,
        baseBranch
      );
      if (!res.ok) throw new Error(res.error);
      return { ok: true, merged: branchName };
    }

    throw new Error('Unknown proposal source.');
  }

  async rejectProposal({ source, prNumber, branchName, isRemote, comment }) {
    const status = await getGitStatus(this.dataDir);
    const ghRepo = this.config.githubRepo || status.githubRepoDetected;
    const ghToken = this.config.githubToken;

    if (source === 'github_pr') {
      if (!ghRepo || !ghToken) throw new Error('GitHub repo and token required to close PR.');
      await closePullRequest(ghRepo, ghToken, prNumber, comment);
      if (branchName && branchName.startsWith('proposal/')) {
        await deleteRemoteBranch(ghRepo, ghToken, branchName);
      }
      return { ok: true, rejected: `PR #${prNumber}` };
    }

    if (source === 'git_branch') {
      const res = await rejectProposalBranch(this.dataDir, branchName, Boolean(isRemote));
      if (!res.ok) throw new Error(res.error);
      return { ok: true, rejected: branchName };
    }

    throw new Error('Unknown proposal source.');
  }

  /**
   * Create a proposal branch (for AI agents or testing the approval flow right from the UI/CLI).
   * Always returns to the original base branch cleanly so `main` stays untouched until approved!
   */
  async createProposal({
    mode,
    itemId,
    project,
    type,
    title,
    status,
    priority,
    labels,
    body,
    appendNote,
    codeBranch,
    codePr,
    chatId,
    clearDispatch = false,
    author = 'agent',
    push = false,
    openPr = false,
  }) {
    const gitStatus = await getGitStatus(this.dataDir);
    if (gitStatus.dirty) {
      await commitAll(this.dataDir, 'chore: save pending local changes before proposal');
    }
    const baseBranch = gitStatus.branch || this.config.defaultBranch || 'main';
    const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);

    let targetId = itemId;
    let proposalTitle = '';
    let branchSlug = '';

    if (mode === 'create') {
      targetId = await this.generateUniqueNextId(type || 'bug');
      branchSlug = `proposal/${targetId.toLowerCase()}-${slugify(title).slice(0, 28)}-${stamp.slice(-4)}`;
      proposalTitle = `Propose ${type || 'bug'} ${targetId}: ${title}`;
    } else {
      const existing = this.getItem(itemId);
      if (!existing) throw new Error(`Item "${itemId}" not found.`);
      targetId = existing.id;
      branchSlug = `proposal/update-${targetId.toLowerCase()}-${stamp.slice(-4)}`;
      proposalTitle = `Propose update to ${targetId}: ${title || existing.title}`;
    }

    const checkoutNew = await runGit(this.dataDir, ['checkout', '-b', branchSlug, baseBranch]);
    if (!checkoutNew.ok) {
      throw new Error(`Failed to create proposal branch: ${checkoutNew.stderr}`);
    }

    let resultItem = null;
    try {
      const prevAutoCommit = this.config.autoCommit;
      this.config.autoCommit = false;
      try {
        if (mode === 'create') {
          resultItem = await this.createItem({
            id: targetId,
            project: project || 'general',
            type: type || 'bug',
            title,
            status: status || 'todo',
            priority: priority || 'medium',
            labels: labels || [],
            codeBranch,
            codePr,
            chatId,
            body: body || '',
            author,
          });
        } else {
          const existing = this.getItem(targetId);
          let nextBody = body !== undefined ? body : existing.body;
          if (appendNote) {
            const stampNote = new Date().toISOString().slice(0, 16).replace('T', ' ');
            const noteBlock = `\n\n### Update (${author} · ${stampNote})\n${appendNote.trim()}`;
            nextBody = `${nextBody.trimEnd()}${noteBlock}`.trim();
          }
          resultItem = await this.updateItem(targetId, {
            project,
            type,
            title,
            status,
            priority,
            labels,
            codeBranch,
            codePr,
            chatId,
            clearDispatch,
            body: nextBody,
          });
        }
      } finally {
        this.config.autoCommit = prevAutoCommit;
      }

      const commit = await commitAll(this.dataDir, proposalTitle);
      if (!commit.ok) {
        throw new Error(`Commit failed on proposal branch: ${commit.stderr}`);
      }

      let pushed = false;
      let pr = null;
      if (push && gitStatus.remoteUrl) {
        const pushRes = await runGit(this.dataDir, ['push', '-u', 'origin', branchSlug]);
        if (!pushRes.ok) {
          throw new Error(`Push failed: ${pushRes.stderr}`);
        }
        pushed = true;

        const ghRepo = this.config.githubRepo || gitStatus.githubRepoDetected;
        const ghToken = this.config.githubToken;
        if (openPr && ghRepo && ghToken) {
          const { createPullRequest } = await import('./github.js');
          pr = await createPullRequest(ghRepo, ghToken, {
            title: proposalTitle,
            body: `Automated proposal by **${author}** for \`${targetId}\`.\n\nReview and approve in the Handoff Web UI or merge this PR.`,
            head: branchSlug,
            base: baseBranch,
          });
        }
      }

      return {
        ok: true,
        branchName: branchSlug,
        title: proposalTitle,
        item: resultItem,
        pushed,
        prUrl: pr ? pr.html_url : null,
        prNumber: pr ? pr.number : null,
      };
    } finally {
      await runGit(this.dataDir, ['checkout', baseBranch]);
    }
  }
}

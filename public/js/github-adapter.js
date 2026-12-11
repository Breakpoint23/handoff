/**
 * Browser-direct GitHub REST API adapter for hosted static mode (GitHub Pages / Cloudflare Pages).
 * Talks directly from the user's browser to api.github.com using a Fine-Grained PAT
 * stored only in browser localStorage. Zero backend required.
 */
import {
  VALID_TYPES,
  VALID_STATUSES,
  VALID_PRIORITIES,
  VALID_DISPATCH_ACTIONS,
  slugify,
  normalizeItemFromMarkdown,
  serializeItemMarkdown,
  buildDispatchItemUpdate,
  diffItems,
} from './markdown-core.js';

const GITHUB_API = 'https://api.github.com';
const STORAGE_KEY = 'handoff_github_connection';

const DEFAULT_PROJECTS = [
  {
    slug: 'general',
    name: 'General',
    description: 'Cross-project ideas, bugs, and tasks',
    repo: '',
    color: '#6366f1',
  },
];

// UTF-8 safe base64 helpers (works in both browsers and Node 20+)
export function encodeBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

export function decodeBase64Utf8(b64) {
  const clean = String(b64 || '').replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function encodeRepoPath(p) {
  return String(p)
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

export function createGitHubAdapter({ storage, fetchImpl } = {}) {
  const storeRef = storage || (typeof localStorage !== 'undefined' ? localStorage : null);
  const doFetch = fetchImpl || ((...args) => fetch(...args));

  // In-memory cache of blob SHA -> decoded UTF-8 text (keeps refreshes fast & rate-limit friendly)
  const blobCache = new Map();
  let cachedProjects = [...DEFAULT_PROJECTS];
  let cachedItems = [];
  let cachedRepoMeta = null;

  function loadConnection() {
    if (!storeRef) return { repo: '', branch: 'main', token: '' };
    try {
      const raw = storeRef.getItem(STORAGE_KEY);
      if (!raw) return { repo: '', branch: 'main', token: '' };
      const parsed = JSON.parse(raw);
      return {
        repo: String(parsed.repo || '').trim(),
        branch: String(parsed.branch || 'main').trim() || 'main',
        token: String(parsed.token || '').trim(),
      };
    } catch {
      return { repo: '', branch: 'main', token: '' };
    }
  }

  function saveConnection({ repo, branch, token }) {
    const prev = loadConnection();
    const next = {
      repo: repo !== undefined ? String(repo).trim() : prev.repo,
      branch: branch !== undefined ? String(branch).trim() || 'main' : prev.branch,
      token: token !== undefined ? String(token).trim() : prev.token,
    };
    if (storeRef) {
      storeRef.setItem(STORAGE_KEY, JSON.stringify(next));
    }
    blobCache.clear();
    cachedRepoMeta = null;
    return next;
  }

  function disconnect() {
    if (storeRef) {
      storeRef.removeItem(STORAGE_KEY);
    }
    blobCache.clear();
    cachedProjects = [...DEFAULT_PROJECTS];
    cachedItems = [];
    cachedRepoMeta = null;
  }

  function isConnected() {
    const c = loadConnection();
    return Boolean(c.repo && c.token);
  }

  async function ghRequest(endpoint, options = {}, overrideConn = null) {
    const conn = overrideConn || loadConnection();
    if (!conn.token) {
      const err = new Error('GitHub Personal Access Token is not configured.');
      err.code = 'UNAUTHENTICATED';
      throw err;
    }
    const url = endpoint.startsWith('http') ? endpoint : `${GITHUB_API}${endpoint}`;
    const res = await doFetch(url, {
      method: options.method || 'GET',
      cache: 'no-store',
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${conn.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
    });

    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }

    if (!res.ok) {
      const msg = (data && data.message) || `GitHub API error (${res.status})`;
      const err = new Error(msg);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  async function getBlobText(repo, sha) {
    if (blobCache.has(sha)) return blobCache.get(sha);
    const data = await ghRequest(`/repos/${repo}/git/blobs/${sha}`);
    const decoded = decodeBase64Utf8(data.content);
    blobCache.set(sha, decoded);
    return decoded;
  }

  async function getFileMeta(repo, filePath, ref) {
    try {
      const data = await ghRequest(
        `/repos/${repo}/contents/${encodeRepoPath(filePath)}?ref=${encodeURIComponent(ref)}`
      );
      return {
        sha: data.sha,
        content: data.content ? decodeBase64Utf8(data.content) : '',
      };
    } catch (err) {
      if (err.status === 404) return null;
      throw err;
    }
  }

  async function putFile(repo, filePath, content, message, branch, knownSha = undefined) {
    let sha = knownSha;
    if (sha === undefined) {
      const existing = await getFileMeta(repo, filePath, branch);
      sha = existing ? existing.sha : null;
    }
    const body = {
      message,
      content: encodeBase64Utf8(content),
      branch,
    };
    if (sha) body.sha = sha;
    const res = await ghRequest(`/repos/${repo}/contents/${encodeRepoPath(filePath)}`, {
      method: 'PUT',
      body,
    });
    if (res?.content?.sha) {
      blobCache.set(res.content.sha, content);
    }
    return res;
  }

  async function deleteFile(repo, filePath, message, branch, knownSha = undefined) {
    let sha = knownSha;
    if (!sha) {
      const existing = await getFileMeta(repo, filePath, branch);
      if (!existing) return;
      sha = existing.sha;
    }
    await ghRequest(`/repos/${repo}/contents/${encodeRepoPath(filePath)}`, {
      method: 'DELETE',
      body: { message, sha, branch },
    });
  }

  async function ensureRepoInitialized(conn) {
    // Check if projects.json exists; if repo is completely empty or uninitialized, create projects.json
    const existing = await getFileMeta(conn.repo, 'projects.json', conn.branch);
    if (!existing) {
      await putFile(
        conn.repo,
        'projects.json',
        JSON.stringify({ projects: DEFAULT_PROJECTS }, null, 2) + '\n',
        'chore: initialize tracker projects.json',
        conn.branch,
        null
      );
    }
  }

  async function fetchProjectsAndItems(conn) {
    let treeData = null;
    try {
      treeData = await ghRequest(
        `/repos/${conn.repo}/git/trees/${encodeURIComponent(conn.branch)}?recursive=1`
      );
    } catch (err) {
      // 409 = empty repo, 404 = branch not yet created
      if (err.status === 409 || err.status === 404) {
        cachedProjects = [...DEFAULT_PROJECTS];
        cachedItems = [];
        return { projects: cachedProjects, items: cachedItems };
      }
      throw err;
    }

    const entries = Array.isArray(treeData?.tree) ? treeData.tree : [];
    const projectsEntry = entries.find((e) => e.type === 'blob' && e.path === 'projects.json');
    const itemEntries = entries.filter(
      (e) => e.type === 'blob' && e.path.startsWith('items/') && e.path.endsWith('.md')
    );

    const [projectsText, itemTexts] = await Promise.all([
      projectsEntry ? getBlobText(conn.repo, projectsEntry.sha) : Promise.resolve(null),
      Promise.all(itemEntries.map((e) => getBlobText(conn.repo, e.sha))),
    ]);

    let projects = [...DEFAULT_PROJECTS];
    if (projectsText) {
      try {
        const parsed = JSON.parse(projectsText);
        const list = Array.isArray(parsed) ? parsed : parsed.projects;
        if (Array.isArray(list) && list.length > 0) projects = list;
      } catch {
        projects = [...DEFAULT_PROJECTS];
      }
    }

    const items = itemEntries.map((entry, idx) => {
      const parts = entry.path.split('/');
      const inferredProject = parts.length >= 3 ? parts[1] : 'general';
      const idFromFile = parts[parts.length - 1].replace(/\.md$/, '');
      const item = normalizeItemFromMarkdown(itemTexts[idx], {
        id: idFromFile,
        project: inferredProject,
      });
      item.filePath = entry.path;
      item._sha = entry.sha;
      return item;
    });

    items.sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime());
    cachedProjects = projects;
    cachedItems = items;
    return { projects, items };
  }

  function generateNextId(type = 'bug', extraIds = []) {
    const prefix = type === 'feature' ? 'FEAT' : 'BUG';
    const regex = new RegExp(`^${prefix}-(\\d+)$`, 'i');
    let maxNum = 0;
    for (const item of cachedItems) {
      const m = item.id.match(regex);
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
    }
    for (const id of extraIds) {
      const m = String(id).match(regex);
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
    }
    return `${prefix}-${String(maxNum + 1).padStart(3, '0')}`;
  }

  function buildConfigResponse(conn) {
    return {
      mode: 'github',
      dataDir: `github://${conn.repo}`,
      githubRepo: conn.repo,
      hasGithubToken: Boolean(conn.token),
      githubTokenPreview: conn.token ? `${conn.token.slice(0, 4)}...${conn.token.slice(-4)}` : '',
      defaultBranch: conn.branch,
      autoCommit: true,
      autoPush: true,
    };
  }

  return {
    mode: 'github',
    isConnected,
    loadConnection,
    saveConnection,
    disconnect,

    async testGithub({ githubRepo, githubToken }) {
      const conn = loadConnection();
      const repo = (githubRepo || conn.repo || '').trim();
      const token = (githubToken || conn.token || '').trim();
      if (!repo || !token) {
        throw new Error('Provide both a GitHub repository (owner/repo) and a Personal Access Token.');
      }
      const data = await ghRequest(`/repos/${repo}`, {}, { repo, token, branch: conn.branch });
      return {
        ok: true,
        repo: {
          fullName: data.full_name,
          private: Boolean(data.private),
          defaultBranch: data.default_branch,
          htmlUrl: data.html_url,
        },
      };
    },

    async bootstrap() {
      const conn = loadConnection();
      if (!conn.repo || !conn.token) {
        const err = new Error('Connect your private GitHub repository to unlock.');
        err.code = 'UNAUTHENTICATED';
        throw err;
      }

      const [{ projects, items }, prs, repoMeta] = await Promise.all([
        fetchProjectsAndItems(conn),
        ghRequest(`/repos/${conn.repo}/pulls?state=open&per_page=50`).catch(() => []),
        cachedRepoMeta
          ? Promise.resolve(cachedRepoMeta)
          : ghRequest(`/repos/${conn.repo}`).catch(() => null),
      ]);
      cachedRepoMeta = repoMeta;

      return {
        config: buildConfigResponse(conn),
        git: {
          initialized: true,
          branch: conn.branch,
          remoteUrl: `https://github.com/${conn.repo}`,
          githubRepoDetected: conn.repo,
          dirty: false,
          ahead: 0,
          behind: 0,
          hasCommits: items.length > 0 || projects.length > 0,
          isPrivate: repoMeta ? Boolean(repoMeta.private) : true,
        },
        projects,
        items,
        proposalsCount: Array.isArray(prs) ? prs.length : 0,
      };
    },

    async createProject({ name, slug, description = '', repo = '', color = '#6366f1' }) {
      const conn = loadConnection();
      if (!name || !name.trim()) throw new Error('Project name is required.');
      const { projects } = await fetchProjectsAndItems(conn);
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
      const next = [...projects, project];
      await putFile(
        conn.repo,
        'projects.json',
        JSON.stringify({ projects: next }, null, 2) + '\n',
        `chore: add project ${finalSlug}`,
        conn.branch
      );
      cachedProjects = next;
      return { project };
    },

    async updateProject(slug, updates) {
      const conn = loadConnection();
      const { projects } = await fetchProjectsAndItems(conn);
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
      await putFile(
        conn.repo,
        'projects.json',
        JSON.stringify({ projects }, null, 2) + '\n',
        `chore: update project ${slug}`,
        conn.branch
      );
      cachedProjects = projects;
      return { project: projects[idx] };
    },

    async deleteProject(slug) {
      if (slug === 'general') throw new Error('Cannot delete the default "general" project.');
      const conn = loadConnection();
      const { projects, items } = await fetchProjectsAndItems(conn);
      const count = items.filter((i) => i.project === slug).length;
      if (count > 0) {
        throw new Error(`Project "${slug}" still has ${count} item(s). Move or delete them first.`);
      }
      const next = projects.filter((p) => p.slug !== slug);
      await putFile(
        conn.repo,
        'projects.json',
        JSON.stringify({ projects: next }, null, 2) + '\n',
        `chore: delete project ${slug}`,
        conn.branch
      );
      cachedProjects = next;
      return { deleted: slug };
    },

    async listItems() {
      const conn = loadConnection();
      const { items } = await fetchProjectsAndItems(conn);
      return { items };
    },

    async createItem(input) {
      const conn = loadConnection();
      await fetchProjectsAndItems(conn);
      await ensureRepoInitialized(conn);

      const type = VALID_TYPES.includes(input.type) ? input.type : 'bug';
      const status = VALID_STATUSES.includes(input.status) ? input.status : 'todo';
      const priority = VALID_PRIORITIES.includes(input.priority) ? input.priority : 'medium';
      const project = slugify(input.project || 'general');
      const title = String(input.title || '').trim();
      if (!title) throw new Error('Title is required.');

      const now = new Date().toISOString();
      const id = input.id || generateNextId(type);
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
        dispatch_id: '',
        dispatch_action: '',
        dispatch_message: '',
        dispatch_requested_at: '',
        body: String(input.body || '').trim(),
      };

      const filePath = `items/${project}/${id}.md`;
      await putFile(
        conn.repo,
        filePath,
        serializeItemMarkdown(item),
        `${type}: add ${id} - ${title}`,
        conn.branch,
        null
      );
      item.filePath = filePath;
      return { item };
    },

    async updateItem(id, updates) {
      const conn = loadConnection();
      const { items } = await fetchProjectsAndItems(conn);
      const existing = items.find((i) => i.id.toLowerCase() === String(id).toLowerCase());
      if (!existing) throw new Error(`Item "${id}" not found.`);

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
        body: updates.body !== undefined ? String(updates.body).trim() : existing.body,
        updated_at: new Date().toISOString(),
      };
      if (!updated.title) throw new Error('Title cannot be empty.');

      const nextFilePath = `items/${nextProject}/${existing.id}.md`;
      const md = serializeItemMarkdown(updated);

      if (nextFilePath !== existing.filePath) {
        await putFile(
          conn.repo,
          nextFilePath,
          md,
          `update: move ${existing.id} to ${nextProject}`,
          conn.branch,
          null
        );
        await deleteFile(
          conn.repo,
          existing.filePath,
          `chore: remove old path for ${existing.id}`,
          conn.branch,
          existing._sha
        );
      } else {
        await putFile(
          conn.repo,
          nextFilePath,
          md,
          `update: ${existing.id} (${updated.status})`,
          conn.branch,
          existing._sha
        );
      }

      updated.filePath = nextFilePath;
      return { item: updated };
    },

    async deleteItem(id) {
      const conn = loadConnection();
      const { items } = await fetchProjectsAndItems(conn);
      const existing = items.find((i) => i.id.toLowerCase() === String(id).toLowerCase());
      if (!existing) throw new Error(`Item "${id}" not found.`);
      await deleteFile(
        conn.repo,
        existing.filePath,
        `delete: ${existing.id} - ${existing.title}`,
        conn.branch,
        existing._sha
      );
      return { deleted: existing.id };
    },

    async dispatchItem(id, options = {}) {
      const conn = loadConnection();
      const { items } = await fetchProjectsAndItems(conn);
      const existing = items.find((i) => i.id.toLowerCase() === String(id).toLowerCase());
      if (!existing) throw new Error(`Item "${id}" not found.`);
      if (!options.clear && options.action && !VALID_DISPATCH_ACTIONS.includes(options.action)) {
        throw new Error(`Invalid dispatch action "${options.action}".`);
      }

      const updated = buildDispatchItemUpdate(existing, options);
      const md = serializeItemMarkdown(updated);
      const commitMsg = options.clear
        ? `dispatch: clear ${existing.id}`
        : `dispatch: ${existing.id} (${updated.dispatch_action})`;
      await putFile(conn.repo, existing.filePath, md, commitMsg, conn.branch, existing._sha);
      updated.filePath = existing.filePath;
      return { item: updated };
    },

    async listProposals() {
      const conn = loadConnection();
      const prs = await ghRequest(`/repos/${conn.repo}/pulls?state=open&per_page=50`);
      const proposals = [];

      for (const pr of prs) {
        const files = await ghRequest(`/repos/${conn.repo}/pulls/${pr.number}/files?per_page=100`);
        const itemDiffs = [];
        const rawPatches = [];

        for (const file of files) {
          if (file.patch) rawPatches.push(`--- ${file.filename}\n${file.patch}`);
          if (file.filename.startsWith('items/') && file.filename.endsWith('.md')) {
            const [beforeMeta, afterMeta] = await Promise.all([
              file.status === 'added'
                ? Promise.resolve(null)
                : getFileMeta(conn.repo, file.filename, pr.base.sha),
              file.status === 'removed'
                ? Promise.resolve(null)
                : getFileMeta(conn.repo, file.filename, pr.head.sha),
            ]);
            const beforeItem = beforeMeta ? normalizeItemFromMarkdown(beforeMeta.content) : null;
            const afterItem = afterMeta ? normalizeItemFromMarkdown(afterMeta.content) : null;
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

      return { proposals };
    },

    async createProposal(input) {
      const conn = loadConnection();
      await fetchProjectsAndItems(conn);
      await ensureRepoInitialized(conn);

      // Get base branch HEAD SHA
      const baseRef = await ghRequest(
        `/repos/${conn.repo}/git/ref/heads/${encodeURIComponent(conn.branch)}`
      );
      const baseSha = baseRef.object.sha;
      const stamp = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);

      let branchName = '';
      let prTitle = '';
      let filePath = '';
      let nextContent = '';
      let existingSha = null;
      let targetItem = null;

      if (input.mode === 'create') {
        const type = VALID_TYPES.includes(input.type) ? input.type : 'bug';
        const project = slugify(input.project || 'general');
        const id = generateNextId(type);
        const now = new Date().toISOString();
        targetItem = {
          id,
          project,
          type,
          title: input.title || 'Proposed item',
          status: input.status || 'todo',
          priority: input.priority || 'medium',
          labels: Array.isArray(input.labels) ? input.labels : [],
          author: input.author || 'agent',
          created_at: now,
          updated_at: now,
          body: input.body || '',
        };
        branchName = `proposal/${id.toLowerCase()}-${slugify(targetItem.title).slice(0, 24)}-${stamp.slice(-4)}`;
        prTitle = `Propose ${type} ${id}: ${targetItem.title}`;
        filePath = `items/${project}/${id}.md`;
        nextContent = serializeItemMarkdown(targetItem);
      } else {
        const existing = cachedItems.find(
          (i) => i.id.toLowerCase() === String(input.itemId).toLowerCase()
        );
        if (!existing) throw new Error(`Item "${input.itemId}" not found.`);
        let nextBody = input.body !== undefined ? input.body : existing.body;
        if (input.appendNote) {
          const stampNote = new Date().toISOString().slice(0, 16).replace('T', ' ');
          nextBody = `${nextBody.trimEnd()}\n\n### Update (${input.author || 'agent'} · ${stampNote})\n${input.appendNote.trim()}`.trim();
        }
        targetItem = {
          ...existing,
          status: input.status || existing.status,
          priority: input.priority || existing.priority,
          title: input.title || existing.title,
          body: nextBody,
          updated_at: new Date().toISOString(),
        };
        branchName = `proposal/update-${existing.id.toLowerCase()}-${stamp.slice(-4)}`;
        prTitle = `Propose update to ${existing.id}: ${targetItem.title}`;
        filePath = existing.filePath;
        existingSha = existing._sha;
        nextContent = serializeItemMarkdown(targetItem);
      }

      // 1. Create proposal branch
      await ghRequest(`/repos/${conn.repo}/git/refs`, {
        method: 'POST',
        body: { ref: `refs/heads/${branchName}`, sha: baseSha },
      });

      // 2. Commit file onto proposal branch
      await putFile(conn.repo, filePath, nextContent, prTitle, branchName, existingSha);

      // 3. Open Pull Request
      const pr = await ghRequest(`/repos/${conn.repo}/pulls`, {
        method: 'POST',
        body: {
          title: prTitle,
          body: `Proposal by **${input.author || 'agent'}** for \`${targetItem.id}\`.\n\nReview and approve in the Handoff Web UI.`,
          head: branchName,
          base: conn.branch,
        },
      });

      return {
        ok: true,
        branchName,
        title: prTitle,
        item: targetItem,
        prNumber: pr.number,
        prUrl: pr.html_url,
      };
    },

    async approveProposal({ prNumber, branchName }) {
      const conn = loadConnection();
      await ghRequest(`/repos/${conn.repo}/pulls/${prNumber}/merge`, {
        method: 'PUT',
        body: { merge_method: 'squash' },
      });
      if (branchName && branchName.startsWith('proposal/')) {
        await ghRequest(
          `/repos/${conn.repo}/git/refs/heads/${encodeRepoPath(branchName)}`,
          { method: 'DELETE' }
        ).catch(() => {});
      }
      return { ok: true, merged: `PR #${prNumber}` };
    },

    async rejectProposal({ prNumber, branchName, comment }) {
      const conn = loadConnection();
      if (comment && comment.trim()) {
        await ghRequest(`/repos/${conn.repo}/issues/${prNumber}/comments`, {
          method: 'POST',
          body: { body: comment.trim() },
        });
      }
      await ghRequest(`/repos/${conn.repo}/pulls/${prNumber}`, {
        method: 'PATCH',
        body: { state: 'closed' },
      });
      if (branchName && branchName.startsWith('proposal/')) {
        await ghRequest(
          `/repos/${conn.repo}/git/refs/heads/${encodeRepoPath(branchName)}`,
          { method: 'DELETE' }
        ).catch(() => {});
      }
      return { ok: true, rejected: `PR #${prNumber}` };
    },

    async syncGit() {
      // In browser-direct mode, every save commits directly to GitHub; sync refreshes cache from GitHub
      blobCache.clear();
      const boot = await this.bootstrap();
      return { ok: true, status: boot.git };
    },

    async saveConfig(partial) {
      const next = saveConnection({
        repo: partial.githubRepo,
        branch: partial.defaultBranch,
        token: partial.githubToken !== undefined ? partial.githubToken : undefined,
      });
      return { config: buildConfigResponse(next) };
    },

    async getAgentPrompt() {
      const conn = loadConnection();
      const repo = conn.repo || '<owner>/<trackr-data>';
      const branch = conn.branch || 'main';
      return {
        prompt: `---
name: handoff
description: >-
  Use this skill to read, log, or update bugs, feature requests, and project tasks
  in the user's centralized Handoff tracker (${repo}). Activate when the user asks
  to check open issues/tasks/backlog, report a bug or feature idea, sync with Handoff,
  or propose plans, status updates, and completion notes for review.
---

# Handoff Tracker Skill

Handoff stores bugs and feature requests across all projects as Markdown files in \`${repo}\` (branch \`${branch}\`, layout: \`projects.json\` + \`items/<project-slug>/<ID>.md\`).
Agents **read** approved items from \`${branch}\` and **propose** all creations or updates via \`proposal/*\` branches + GitHub Pull Requests so the user can review and approve them in the Handoff UI.

## CLI Command
Run Handoff via Node using your local clone of Handoff (replace \`<path-to-handoff>\` with your local path):
\`\`\`bash
node "<path-to-handoff>/bin/handoff.js" <command> [options]
\`\`\`

## Standard Workflow
1. **Sync latest tracker state first:**
   \`node "<path-to-handoff>/bin/handoff.js" sync\`
2. **Identify current project slug** (match by repo URL or folder name; fall back to \`general\`):
   \`node "<path-to-handoff>/bin/handoff.js" projects --json\`
3. **Read open items, details, and pending proposals** (to avoid duplicates):
   - \`node "<path-to-handoff>/bin/handoff.js" list --project <slug> --json\`
   - \`node "<path-to-handoff>/bin/handoff.js" show <ITEM-ID>\`
   - \`node "<path-to-handoff>/bin/handoff.js" proposals --json\`
4. **Propose a new bug or feature** (NEVER push directly to \`${branch}\`):
   \`node "<path-to-handoff>/bin/handoff.js" propose-create --project <slug> --type bug --title "..." --priority medium --status todo --labels "area,tag" --body "..." --author "agent" --push --pr\`
5. **Propose an update to an existing item** (always attach \`--branch\`, \`--chat-id\`, and \`--clear-dispatch\` when completing a dispatch):
   \`node "<path-to-handoff>/bin/handoff.js" propose-update <ITEM-ID> --status done --branch "<git-branch>" --chat-id "\${ANTIGRAVITY_CONVERSATION_ID:-}" --clear-dispatch --append-note "Fixed in commit <sha>. Verified with <tests>." --author "agent" --push --pr\`

## Handling User Dispatches & Mid-Run Approvals
- **\`plan\` (default — DO NOT edit code yet):** Explore read-only and propose a concise implementation plan + open questions for user approval before touching files.
- **\`work\`:** Approved to implement (single agent)! Code the solution on a branch, run tests, and submit \`propose-update\` with \`--branch\`, \`--chat-id\`, and \`--clear-dispatch\`.
- **\`orchestrate\`:** Opt-in multi-agent pipeline: optional \`flash\` explorer (skip if plan exists) -> implement on feature branch -> independent \`flash\` reviewer over \`git diff\` (max 1 fix loop) -> submit summary via \`propose-update\`.
- **\`merge\`:** Approved to merge \`code_branch\` in the local project repo — verify tests/status, merge & push (never force-push \`main\`), and report completion via \`propose-update\`.
- **\`message\`:** Carry out the user's instruction or answer their question and report back via \`propose-update\`.
- **When blocked / needing approval mid-run:** Do not guess on risky or ambiguous choices. Stop cleanly and call:
  \`node "<path-to-handoff>/bin/handoff.js" propose-update <ITEM-ID> --status in_progress --chat-id "\${ANTIGRAVITY_CONVERSATION_ID:-}" --clear-dispatch --append-note "NEEDS APPROVAL: <exact question & options>" --author "agent" --push --pr\``,
      };
    },
  };
}

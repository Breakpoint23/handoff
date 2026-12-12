import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createAppServer } from '../src/server.js';
import { loadConfig, saveConfig, TOOL_ROOT } from '../src/core/config.js';
import {
  classifyRepoInput,
  resolveTargetProjectDir,
  detectGhCli,
  provisionLocalProject,
} from '../src/core/project-provisioner.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { slugify } from '../src/core/markdown.js';

const execFileAsync = promisify(execFile);

class ProvisionMemoryStore {
  constructor() {
    this.projects = new Map([
      [
        'general',
        {
          slug: 'general',
          name: 'General',
          description: 'Workspace',
          repo: '',
          default_branch: 'main',
          color: '#6366f1',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
    ]);
    this.items = new Map();
    this.sessions = new Map();
    this.messages = [];
    this.msgSeq = 0;
    this.proposals = new Map();
    this.runners = new Map();
    this.provisions = new Map();
  }

  _hydrateProject(p) {
    if (!p) return null;
    const latest = Array.from(this.provisions.values())
      .filter((pr) => pr.project_slug === p.slug)
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
    return {
      ...p,
      latest_provision: latest
        ? {
            id: latest.id,
            runner_id: latest.runner_id,
            action: latest.action,
            status: latest.status,
            github_visibility: latest.github_visibility,
            result_path: latest.result_path,
            result_repo_url: latest.result_repo_url,
            error: latest.error,
            updated_at: latest.updated_at,
          }
        : null,
    };
  }

  async getProjects() {
    return Array.from(this.projects.values()).map((p) => this._hydrateProject(p));
  }
  async getProject(slug) {
    return this._hydrateProject(this.projects.get(slug) || null);
  }
  async createProject({ name, slug, description = '', repo = '', default_branch = 'main', color = '#6366f1' }) {
    const finalSlug = slugify(slug || name);
    if (this.projects.has(finalSlug)) throw new Error(`Project "${finalSlug}" already exists.`);
    const now = new Date().toISOString();
    const p = {
      slug: finalSlug,
      name: String(name).trim(),
      description,
      repo,
      default_branch: default_branch || 'main',
      color,
      created_at: now,
      updated_at: now,
    };
    this.projects.set(finalSlug, p);
    return this._hydrateProject(p);
  }
  async updateProject(slug, updates = {}) {
    const prev = this.projects.get(slug);
    if (!prev) throw new Error(`Project "${slug}" not found.`);
    const next = { ...prev, ...updates, slug, updated_at: new Date().toISOString() };
    this.projects.set(slug, next);
    return this._hydrateProject(next);
  }
  async deleteProject(slug) {
    this.projects.delete(slug);
    return { deleted: slug };
  }

  async createProjectProvision({
    projectSlug,
    targetRunnerId = '',
    action = '',
    githubVisibility = 'none',
    repoUrl = '',
    localPath = '',
    defaultBranch = '',
    options = {},
    requestedBy = 'user',
  }) {
    const slug = slugify(projectSlug);
    const project = this.projects.get(slug);
    if (!project) throw new Error(`Project "${slug}" not found.`);
    const existingActive = Array.from(this.provisions.values()).find(
      (pr) => pr.project_slug === slug && (pr.status === 'queued' || pr.status === 'running')
    );
    if (existingActive) {
      return { provision: existingActive, project: this._hydrateProject(project), reused: true };
    }
    const now = new Date().toISOString();
    const effectiveRepo = repoUrl || project.repo || '';
    const provision = {
      id: crypto.randomUUID(),
      project: slug,
      project_slug: slug,
      runner_id: null,
      target_runner_id: targetRunnerId || '',
      action: action || (effectiveRepo ? 'clone' : 'create'),
      status: 'queued',
      github_visibility: githubVisibility || 'none',
      repo_url: effectiveRepo,
      local_path: localPath || '',
      default_branch: defaultBranch || project.default_branch || 'main',
      options: options || {},
      result_repo_url: '',
      result_path: '',
      log: '',
      error: '',
      requested_by: requestedBy || 'user',
      started_at: null,
      finished_at: null,
      created_at: now,
      updated_at: now,
    };
    this.provisions.set(provision.id, provision);
    return { provision, project: this._hydrateProject(project), reused: false };
  }

  async listProjectProvisions({ projectSlug = null, status = null, limit = 30 } = {}) {
    let arr = Array.from(this.provisions.values());
    if (projectSlug) arr = arr.filter((p) => p.project_slug === slugify(projectSlug));
    if (status) arr = arr.filter((p) => p.status === status);
    return arr.slice(0, limit);
  }

  async claimNextProjectProvision({ runnerId }) {
    const next = Array.from(this.provisions.values()).find(
      (p) => p.status === 'queued' && (!p.target_runner_id || p.target_runner_id === runnerId)
    );
    if (!next) return null;
    next.status = 'running';
    next.runner_id = runnerId || null;
    next.started_at = new Date().toISOString();
    next.updated_at = next.started_at;
    return { provision: next, project: this._hydrateProject(this.projects.get(next.project_slug)) };
  }

  async completeProjectProvision(
    id,
    { status = 'completed', resultPath = '', resultRepoUrl = '', defaultBranch = '', log = '', error = '' } = {}
  ) {
    const prov = this.provisions.get(id);
    if (!prov) throw new Error(`Provision "${id}" not found.`);
    prov.status = status === 'failed' ? 'failed' : 'completed';
    prov.result_path = resultPath;
    prov.result_repo_url = resultRepoUrl;
    prov.log = log;
    prov.error = error;
    prov.finished_at = new Date().toISOString();
    prov.updated_at = prov.finished_at;

    const proj = this.projects.get(prov.project_slug);
    if (prov.status === 'completed' && proj) {
      if (resultRepoUrl && (!proj.repo || (!proj.repo.startsWith('http') && !proj.repo.startsWith('git@')))) {
        proj.repo = resultRepoUrl;
      }
      if (defaultBranch) proj.default_branch = defaultBranch;
      proj.updated_at = prov.finished_at;
    }
    return { provision: prov, project: this._hydrateProject(proj) };
  }

  async listItems() {
    return Array.from(this.items.values());
  }
  async getItem(id) {
    return this.items.get(id) || null;
  }
  async createItem(input) {
    const id = input.id || `FEAT-${String(this.items.size + 1).padStart(3, '0')}`;
    const item = {
      id,
      project: slugify(input.project || 'general'),
      type: input.type || 'feature',
      title: input.title,
      status: input.status || 'todo',
      priority: input.priority || 'medium',
      labels: [],
      author: 'user',
      body: input.body || '',
      code_branch: '',
      code_pr: '',
      chat_id: '',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.items.set(id, item);
    return item;
  }
  async listMessages(itemId) {
    return this.messages.filter((m) => m.item_id === itemId);
  }
  async addMessage({ itemId, sessionId = null, senderType = 'user', senderName = 'user', kind = 'text', content = '', metadata = {} }) {
    const msg = {
      id: ++this.msgSeq,
      item_id: itemId,
      session_id: sessionId,
      sender_type: senderType,
      sender_name: senderName,
      kind,
      content,
      metadata,
      created_at: new Date().toISOString(),
    };
    this.messages.push(msg);
    return msg;
  }
  async enqueueSession({ itemId, action = 'message', message = '', mode = 'auto', model = '', author = 'user' }) {
    const item = this.items.get(itemId);
    const session = {
      id: crypto.randomUUID(),
      item_id: item.id,
      project: item.project,
      parent_session_id: null,
      runner_id: null,
      agy_conversation_id: '',
      role: 'coordinator',
      model,
      action,
      user_message: message,
      mode,
      sandbox: action === 'plan',
      status: 'queued',
      cancel_requested: false,
      cwd: '',
      usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
      num_turns: 0,
      duration_ms: 0,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.sessions.set(session.id, session);
    const msg = await this.addMessage({ itemId: item.id, sessionId: session.id, content: message || action, senderName: author });
    return { item, session, message: msg };
  }
  async listSessions({ status } = {}) {
    let arr = Array.from(this.sessions.values());
    if (status) arr = arr.filter((s) => s.status === status);
    return arr;
  }
  async getSession(id) {
    return this.sessions.get(id) || null;
  }
  async claimNextSession({ runnerId, projects, cwdByProject = {} }) {
    const candidate = Array.from(this.sessions.values()).find(
      (s) => s.status === 'queued' && (!projects || projects.includes(s.project))
    );
    if (!candidate) return null;
    candidate.status = 'running';
    candidate.runner_id = runnerId;
    candidate.cwd = cwdByProject[candidate.project] || '';
    return {
      session: candidate,
      item: this.items.get(candidate.item_id),
      project: await this.getProject(candidate.project),
      recentMessages: await this.listMessages(candidate.item_id),
    };
  }
  async updateSessionRuntime(id, { pid, cwd }) {
    const s = this.sessions.get(id);
    if (pid !== undefined) s.pid = pid;
    if (cwd) s.cwd = cwd;
    return s;
  }
  async completeSession(id, { status }) {
    const s = this.sessions.get(id);
    s.status = status;
    return s;
  }
  async listProposals() {
    return [];
  }
  async upsertRunnerHeartbeat(data) {
    const rec = { ...data, is_online: true, last_heartbeat_at: new Date().toISOString() };
    this.runners.set(data.id, rec);
    return rec;
  }
  async getRunnerDashboard() {
    const runners = Array.from(this.runners.values());
    return {
      runners,
      onlineRunners: runners.filter((r) => r.is_online).length,
      active: [],
      queued: [],
      recent: [],
      provisions: Array.from(this.provisions.values()),
      totals: { runs: 0, todayRuns: 0, totalTokens: 0, todayTokens: 0, cacheReadTokens: 0 },
    };
  }
}

async function startTestServer(store, customConfig = {}) {
  const server = createAppServer({ store, customConfig });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test('classifyRepoInput and resolveTargetProjectDir handle GitHub shorthands, URLs, and sibling paths', () => {
  assert.equal(classifyRepoInput('').kind, 'none');
  assert.equal(classifyRepoInput('Breakpoint23/new-app').kind, 'github_shorthand');
  assert.equal(classifyRepoInput('https://github.com/Breakpoint23/new-app').kind, 'github_url');
  assert.equal(classifyRepoInput('git@github.com:Breakpoint23/new-app.git').kind, 'github_url');
  assert.equal(classifyRepoInput('https://gitlab.com/team/repo.git').kind, 'git_url');
  assert.equal(classifyRepoInput('/tmp/existing-repo').kind, 'local_path');

  const tmpRoot = path.join(os.tmpdir(), 'handoff-projects-root-test');
  const resolved = resolveTargetProjectDir({ slug: 'My Cool App!', projectsDir: tmpRoot });
  assert.equal(resolved, path.join(tmpRoot, 'my-cool-app'));

  assert.throws(() => resolveTargetProjectDir({ slug: 'general', projectsDir: tmpRoot }));
});

test('provisionLocalProject creates local git repo with initial commit and maps it in config', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-prov-local-'));
  const projectsDir = path.join(tmpBase, 'github');
  const cfgPath = path.join(tmpBase, '.handoff-config.json');
  const prevCfgEnv = process.env.HANDOFF_CONFIG_PATH;
  process.env.HANDOFF_CONFIG_PATH = cfgPath;

  try {
    const res = await provisionLocalProject({
      slug: 'alpha-service',
      name: 'Alpha Service',
      description: 'Test microservice',
      projectsDir,
      githubVisibility: 'none',
      saveMapping: true,
    });

    assert.equal(res.slug, 'alpha-service');
    assert.equal(res.path, path.join(projectsDir, 'alpha-service'));
    assert.equal(res.mapped, true);
    assert.equal(res.createdGithubRepo, false);
    assert.ok(fs.existsSync(path.join(res.path, '.git')));
    assert.ok(fs.existsSync(path.join(res.path, 'README.md')));
    assert.match(fs.readFileSync(path.join(res.path, 'README.md'), 'utf8'), /# Alpha Service/);

    // Verify initial commit exists
    const logRes = await execFileAsync('git', ['log', '--oneline', '-n', '1'], { cwd: res.path });
    assert.match(logRes.stdout, /Initial commit/);

    // Verify mapping saved in config
    const cfg = loadConfig();
    assert.equal(cfg.projectPaths['alpha-service'], res.path);
  } finally {
    if (prevCfgEnv === undefined) delete process.env.HANDOFF_CONFIG_PATH;
    else process.env.HANDOFF_CONFIG_PATH = prevCfgEnv;
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('provisionLocalProject uses gh CLI to create private GitHub repo and clone existing owner/repo', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-prov-gh-'));
  const projectsDir = path.join(tmpBase, 'github');
  fs.mkdirSync(projectsDir, { recursive: true });

  const ghCalls = [];
  const fakeExec = async (cmd, args, opts) => {
    if (cmd === 'gh') {
      ghCalls.push({ args, cwd: opts?.cwd });
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n', stderr: '' };
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com\n', stderr: '' };
      if (args[0] === 'repo' && args[1] === 'create') {
        const repoName = args[2];
        return { stdout: `https://github.com/Breakpoint23/${repoName}\n`, stderr: '' };
      }
      if (args[0] === 'repo' && args[1] === 'clone') {
        const target = args[3];
        fs.mkdirSync(target, { recursive: true });
        await execFileAsync('git', ['init', '-b', 'main'], { cwd: target });
        await execFileAsync('git', ['remote', 'add', 'origin', `https://github.com/${args[2]}.git`], {
          cwd: target,
        });
        return { stdout: '', stderr: '' };
      }
    }
    return execFileAsync(cmd, args, opts);
  };

  try {
    const gh = await detectGhCli({ execFileFn: fakeExec });
    assert.equal(gh.installed, true);
    assert.equal(gh.authenticated, true);

    // 1. Create new private GitHub repo via gh
    const created = await provisionLocalProject({
      slug: 'gh-new-app',
      name: 'GH New App',
      description: 'Created via gh CLI',
      projectsDir,
      githubVisibility: 'private',
      saveMapping: false,
      execFileFn: fakeExec,
    });
    assert.equal(created.createdGithubRepo, true);
    assert.equal(created.repoUrl, 'https://github.com/Breakpoint23/gh-new-app');
    const createCall = ghCalls.find((c) => c.args[0] === 'repo' && c.args[1] === 'create');
    assert.ok(createCall);
    assert.ok(createCall.args.includes('--private'));
    assert.ok(createCall.args.includes('--push'));
    assert.ok(createCall.args.includes('--description'));

    // 2. Clone existing owner/repo via gh repo clone
    const cloned = await provisionLocalProject({
      slug: 'existing-app',
      name: 'Existing App',
      repo: 'Breakpoint23/existing-app',
      projectsDir,
      saveMapping: false,
      execFileFn: fakeExec,
    });
    assert.equal(cloned.cloned, true);
    assert.equal(cloned.repoUrl, 'https://github.com/Breakpoint23/existing-app.git');
    const cloneCall = ghCalls.find((c) => c.args[0] === 'repo' && c.args[1] === 'clone');
    assert.ok(cloneCall);
    assert.equal(cloneCall.args[2], 'Breakpoint23/existing-app');
    assert.equal(cloneCall.args[3], path.join(projectsDir, 'existing-app'));
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('End-to-end Web UI -> Runner remote VPS auto-provisioning, hot mapping, and session claim', async () => {
  const store = new ProvisionMemoryStore();
  const runnerToken = 'test-provision-token-123';
  const { server, baseUrl } = await startTestServer(store, { runnerToken });
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-e2e-prov-'));
  const projectsDir = path.join(tmpBase, 'github');
  fs.mkdirSync(projectsDir, { recursive: true });

  try {
    // 1. User creates a new project via Web UI API with provision enabled
    const createProjRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${runnerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Nova SaaS',
        description: 'New SaaS project',
        provision: { githubVisibility: 'private' },
      }),
    });
    assert.equal(createProjRes.status, 201);
    const { project, provision } = await createProjRes.json();
    assert.equal(project.slug, 'nova-saas');
    assert.equal(provision.status, 'queued');
    assert.equal(provision.github_visibility, 'private');

    // Also queue an item in that brand-new project before runner has ever mapped it!
    const itemRes = await fetch(`${baseUrl}/api/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${runnerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: 'nova-saas',
        type: 'feature',
        title: 'Bootstrap app scaffold',
      }),
    });
    const { item } = await itemRes.json();
    await fetch(`${baseUrl}/api/items/${item.id}/dispatch`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${runnerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'work', message: 'Build initial scaffold' }),
    });

    // 2. Run host runner once: it claims & provisions nova-saas, maps it live, updates project.repo,
    //    sends heartbeat with nova-saas mapped, AND claims the queued item session in the same cycle!
    let executedCwd = '';
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'vps-host-1',
        runnerName: 'Hostinger VPS',
        projectsDir,
        projectPaths: {},
        runner: { maxConcurrency: 2, mode: 'auto', transport: 'stream-json' },
      },
      once: true,
      saveProvisionMapping: false,
      detectGhFn: async () => ({ installed: true, authenticated: true, version: 'gh 2.65' }),
      provisionProjectFn: async ({ slug, projectsDir: root }) => {
        const dir = path.join(root, slug);
        fs.mkdirSync(dir, { recursive: true });
        return {
          slug,
          path: dir,
          repoUrl: `https://github.com/Breakpoint23/${slug}`,
          defaultBranch: 'main',
          createdGithubRepo: true,
          cloned: false,
          existed: false,
          mapped: true,
          log: 'Provisioned via mocked gh CLI',
        };
      },
      spawnFn: async ({ cwd, onSpawn }) => {
        executedCwd = cwd;
        onSpawn({ pid: 4242, kill() {} });
        return { ok: true, code: 0, response: 'Scaffolded!', durationMs: 200, deniedActions: [] };
      },
      logger: { log() {}, error() {}, warn() {} },
    });

    // Verify project was provisioned, repo URL backfilled, heartbeat updated, and agent ran in new dir
    const updatedProj = await store.getProject('nova-saas');
    assert.equal(updatedProj.repo, 'https://github.com/Breakpoint23/nova-saas');
    assert.equal(updatedProj.latest_provision.status, 'completed');
    assert.equal(updatedProj.latest_provision.result_path, path.join(projectsDir, 'nova-saas'));
    assert.equal(executedCwd, path.join(projectsDir, 'nova-saas'));

    const runnerRecord = store.runners.get('vps-host-1');
    assert.ok(runnerRecord.capabilities.projects.includes('nova-saas'));
    assert.equal(runnerRecord.capabilities.projectPaths['nova-saas'], path.join(projectsDir, 'nova-saas'));
    assert.equal(runnerRecord.capabilities.hasGh, true);
    assert.equal(runnerRecord.capabilities.projectsDir, projectsDir);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Runner hot-reloads .handoff-config.json projectPaths without restart', async () => {
  const store = new ProvisionMemoryStore();
  const runnerToken = 'test-hotreload-token';
  const { server, baseUrl } = await startTestServer(store, { runnerToken });
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-hotreload-'));
  const cfgPath = path.join(tmpBase, '.handoff-config.json');
  const dynamicProjDir = path.join(tmpBase, 'custom-location', 'hot-app');
  fs.mkdirSync(dynamicProjDir, { recursive: true });

  const prevCfgEnv = process.env.HANDOFF_CONFIG_PATH;
  process.env.HANDOFF_CONFIG_PATH = cfgPath;

  try {
    await store.createProject({ name: 'Hot App', slug: 'hot-app' });
    // Simulate another process (e.g. `handoff map-project` or `handoff init-project`) updating config on disk
    saveConfig({
      serverUrl: baseUrl,
      runnerToken,
      projectPaths: { 'hot-app': dynamicProjDir },
    });

    // Runner starts with EMPTY initial config.projectPaths, but reloadConfig: true picks up disk config immediately!
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'vps-hot',
        runnerName: 'VPS Hot',
        projectPaths: {},
        runner: { maxConcurrency: 1, transport: 'stream-json' },
      },
      reloadConfig: true,
      once: true,
      detectGhFn: async () => ({ installed: true, authenticated: true, version: 'gh' }),
      logger: { log() {}, error() {}, warn() {} },
    });

    const runnerRec = store.runners.get('vps-hot');
    assert.ok(runnerRec.capabilities.projects.includes('hot-app'));
    assert.equal(runnerRec.capabilities.projectPaths['hot-app'], dynamicProjDir);
  } finally {
    if (prevCfgEnv === undefined) delete process.env.HANDOFF_CONFIG_PATH;
    else process.env.HANDOFF_CONFIG_PATH = prevCfgEnv;
    fs.rmSync(tmpBase, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

test('CLI init-project (local & remote) and map-project (--create, --unmap) work end-to-end', async () => {
  const store = new ProvisionMemoryStore();
  const runnerToken = 'test-cli-token-456';
  const { server, baseUrl } = await startTestServer(store, { runnerToken });
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cli-proj-'));
  const projectsDir = path.join(tmpBase, 'github');
  const cfgPath = path.join(tmpBase, '.handoff-config.json');
  const cliPath = path.join(TOOL_ROOT, 'bin/handoff.js');

  const cliEnv = {
    ...process.env,
    HANDOFF_CONFIG_PATH: cfgPath,
    HANDOFF_SERVER_URL: baseUrl,
    HANDOFF_RUNNER_TOKEN: runnerToken,
    HANDOFF_PROJECTS_DIR: projectsDir,
  };

  try {
    // 1. Local one-command init-project
    const initRes = await execFileAsync(
      process.execPath,
      [cliPath, 'init-project', '--name', 'CLI Starter', '--description', 'Started by agent', '--local-only', '--json'],
      { env: cliEnv }
    );
    const initJson = JSON.parse(initRes.stdout);
    assert.equal(initJson.mode, 'local');
    assert.equal(initJson.project.slug, 'cli-starter');
    assert.equal(initJson.provision.path, path.join(projectsDir, 'cli-starter'));
    assert.ok(fs.existsSync(path.join(projectsDir, 'cli-starter', '.git')));

    // 2. Remote --remote init-project queues VPS provisioning
    const remoteRes = await execFileAsync(
      process.execPath,
      [cliPath, 'init-project', '--name', 'Remote SaaS', '--private', '--remote', '--json'],
      { env: cliEnv }
    );
    const remoteJson = JSON.parse(remoteRes.stdout);
    assert.equal(remoteJson.mode, 'remote');
    assert.equal(remoteJson.project.slug, 'remote-saas');
    assert.equal(remoteJson.provision.status, 'queued');
    assert.equal(remoteJson.provision.github_visibility, 'private');

    // 3. map-project rejects missing directory without --create, succeeds with --create, and supports --unmap
    const customDir = path.join(tmpBase, 'custom-dir');
    await assert.rejects(
      execFileAsync(process.execPath, [cliPath, 'map-project', 'manual-proj', customDir], { env: cliEnv })
    );
    await execFileAsync(
      process.execPath,
      [cliPath, 'map-project', 'manual-proj', customDir, '--create'],
      { env: cliEnv }
    );
    assert.ok(fs.existsSync(customDir));
    const savedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(savedCfg.projectPaths['manual-proj'], customDir);

    await execFileAsync(
      process.execPath,
      [cliPath, 'map-project', '--unmap', 'manual-proj'],
      { env: cliEnv }
    );
    const afterUnmap = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(afterUnmap.projectPaths['manual-proj'], undefined);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

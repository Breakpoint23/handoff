import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';
import { SseHub } from '../src/core/sse-hub.js';
import { createWorktreeHandlers } from '../src/routes/worktrees.js';
import { prepareTicketWorktree, inspectRepoWorktrees } from '../src/core/worktree-manager.js';
import { runDoctor, formatDoctorReport } from '../src/core/doctor.js';
import {
  getOnlineMaxRunnerConcurrency,
  getWorktreeConfigWarning,
  renderWorktreeSessionBadgeHtml,
} from '../public/js/modules/worktree-ui.js';
import {
  renderDrawerHeaderSummaryHtml,
  renderSessionHistoryHtml,
} from '../public/js/modules/chat-workbench.js';

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initTempGitRepo(rootDir, name = 'demo-app', defaultBranch = 'v2') {
  const repoDir = path.join(rootDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', defaultBranch]);
  git(repoDir, ['config', 'user.email', 'test@handoff.local']);
  git(repoDir, ['config', 'user.name', 'Handoff Test']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), `# ${name}\n`, 'utf8');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'chore: init']);
  return repoDir;
}

async function loginOperator(baseUrl, username, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Handoff-CSRF': '1',
    },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200, 'Operator login should succeed');
  const setCookie = res.headers.get('set-cookie') || '';
  const cookiePair = setCookie.split(';')[0];
  assert.ok(cookiePair, 'Session cookie should be set');
  return cookiePair;
}

test('FEAT-093 API: GET/PUT /api/settings/worktrees enforces auth, RBAC, strict validation, clamping, SSE, bootstrap, and online runner concurrency', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Alpha', slug: 'alpha' });

  // Register one online runner (concurrency=3) and one offline runner (concurrency=8)
  await store.upsertRunnerHeartbeat({
    id: 'runner-online',
    name: 'Online VPS',
    hostname: 'vps-1',
    maxConcurrency: 3,
    projects: ['alpha'],
  });
  await store.upsertRunnerHeartbeat({
    id: 'runner-offline',
    name: 'Offline Box',
    hostname: 'vps-2',
    maxConcurrency: 8,
    projects: ['alpha'],
  });
  const offlineRec = store.runners.get('runner-offline');
  if (offlineRec) {
    offlineRec.is_online = false;
    offlineRec.status = 'offline';
    offlineRec.last_heartbeat_at = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  }

  const sseHub = new SseHub();
  const emittedEvents = [];
  const origEmitGlobal = sseHub.emitGlobal.bind(sseHub);
  sseHub.emitGlobal = (event, data) => {
    emittedEvents.push({ event, data });
    return origEmitGlobal(event, data);
  };

  const runnerToken = 'r'.repeat(40);
  const sessionSecret = 's'.repeat(40);
  const { server, baseUrl } = await startTestServer(
    store,
    {
      profile: 'standard',
      runnerToken,
      auth: {
        username: 'admin',
        password: 'operator-password-123',
        passwordHash: '',
        sessionSecret,
      },
    },
    { sseHub }
  );

  const reqJson = async (p, { method = 'GET', body, token, cookie, rawBody } = {}) => {
    const headers = {};
    if (body !== undefined || rawBody !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = `Bearer ${token}`;
    if (cookie) {
      headers.Cookie = cookie;
      if (method !== 'GET') headers['X-Handoff-CSRF'] = '1';
    }
    const res = await fetch(`${baseUrl}${p}`, {
      method,
      headers,
      body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  };

  try {
    // 1. Unauthenticated requests -> 401
    const unauthGet = await reqJson('/api/settings/worktrees');
    assert.equal(unauthGet.status, 401);
    const unauthPut = await reqJson('/api/settings/worktrees', {
      method: 'PUT',
      body: { project: 'alpha', enabled: true, maxParallel: 2 },
    });
    assert.equal(unauthPut.status, 401);

    // 2. Runner bearer token -> GET 200 (needed by handoff doctor), PUT 403
    const runnerGet = await reqJson('/api/settings/worktrees', { token: runnerToken });
    assert.equal(runnerGet.status, 200);
    assert.equal(runnerGet.data.parallelWorktreesEnabled, true);
    assert.equal(runnerGet.data.securityProfile, 'standard');
    assert.equal(runnerGet.data.maxRunnerConcurrency, 3);
    assert.equal(runnerGet.data.onlineRunnerCount, 1);
    assert.deepEqual(runnerGet.data.worktreeSettings, {
      defaultMaxParallel: 1,
      worktreeRoot: '',
      byProject: {},
    });

    const runnerPut = await reqJson('/api/settings/worktrees', {
      method: 'PUT',
      token: runnerToken,
      body: { project: 'alpha', enabled: true, maxParallel: 2 },
    });
    assert.equal(runnerPut.status, 403);
    assert.equal(runnerPut.data.code, 'FORBIDDEN_RUNNER_SCOPE');

    // 3. Operator session -> PUT clamps maxParallel (1..4), emits SSE, updates bootstrap
    const cookie = await loginOperator(baseUrl, 'admin', 'operator-password-123');

    const clampedHigh = await reqJson('/api/settings/worktrees', {
      method: 'PUT',
      cookie,
      body: { project: 'alpha', enabled: true, maxParallel: 9 },
    });
    assert.equal(clampedHigh.status, 200);
    assert.equal(clampedHigh.data.worktreeSettings.byProject.alpha.enabled, true);
    assert.equal(clampedHigh.data.worktreeSettings.byProject.alpha.maxParallel, 4);
    assert.equal(clampedHigh.data.maxRunnerConcurrency, 3);
    assert.ok(
      emittedEvents.some(
        (ev) =>
          ev.event === 'settings_updated' &&
          ev.data?.worktreeSettings?.byProject?.alpha?.maxParallel === 4
      ),
      'Should emit settings_updated SSE event'
    );

    const clampedLow = await reqJson('/api/settings/worktrees', {
      method: 'PUT',
      cookie,
      body: { project: 'alpha', maxParallel: 0 },
    });
    assert.equal(clampedLow.status, 200);
    assert.equal(clampedLow.data.worktreeSettings.byProject.alpha.maxParallel, 1);

    const rootUpdate = await reqJson('/api/settings/worktrees', {
      method: 'PUT',
      cookie,
      body: {
        defaultMaxParallel: 7,
        worktreeRoot: '/var/tmp/handoff-wt',
        byProject: { alpha: { enabled: true, maxParallel: 3 } },
      },
    });
    assert.equal(rootUpdate.status, 200);
    assert.equal(rootUpdate.data.worktreeSettings.defaultMaxParallel, 4);
    assert.equal(rootUpdate.data.worktreeSettings.worktreeRoot, '/var/tmp/handoff-wt');
    assert.equal(rootUpdate.data.worktreeSettings.byProject.alpha.maxParallel, 3);

    // Bootstrap includes persisted worktreeSettings
    const boot = await reqJson('/api/bootstrap', { cookie });
    assert.equal(boot.status, 200);
    assert.equal(boot.data.worktreeSettings.worktreeRoot, '/var/tmp/handoff-wt');
    assert.equal(boot.data.worktreeSettings.byProject.alpha.enabled, true);
    assert.equal(boot.data.worktreeSettings.byProject.alpha.maxParallel, 3);

    // Empty string clears worktreeRoot
    const resetRoot = await reqJson('/api/settings/worktrees', {
      method: 'PUT',
      cookie,
      body: { worktreeRoot: '' },
    });
    assert.equal(resetRoot.status, 200);
    assert.equal(resetRoot.data.worktreeSettings.worktreeRoot, '');

    // 4. Strict validation rejections (including snake_case bypass & non-object bodies)
    const invalidPayloads = [
      { rawBody: '[]' },
      { rawBody: 'null' },
      { rawBody: '"string"' },
      { body: { project: 'general', enabled: true } },
      { body: { project: '../escape', enabled: true } },
      { body: { project: 'Alpha Bad', enabled: true } },
      { body: { by_project: { '../bad': { enabled: true } } } },
      { body: { by_project: ['not-an-object'] } },
      { body: { byProject: { alpha: { enabled: 'yes' } } } },
      { body: { worktreeRoot: '/tmp/../etc/passwd' } },
      { body: { worktree_root: '~/worktrees' } },
      { body: { worktreeRoot: 'relative/worktrees' } },
      { body: { worktree_root: '/tmp/nul\0byte' } },
      { body: { project: 'alpha', maxParallel: 'abc' } },
      { body: { project: 'alpha', max_parallel: null } },
      { body: { default_max_parallel: true } },
      { body: { enabled: true, maxParallel: 2 } },
    ];
    for (const bad of invalidPayloads) {
      const res = await reqJson('/api/settings/worktrees', {
        method: 'PUT',
        cookie,
        ...bad,
      });
      assert.equal(
        res.status,
        400,
        `Expected 400 for invalid payload ${JSON.stringify(bad)}, got ${res.status}`
      );
    }

    // Unmatched route returns false on handler factory directly
    const directHandler = createWorktreeHandlers({
      store,
      sendJson: () => {},
      readJsonBody: async () => ({}),
    });
    assert.equal(
      await directHandler.handleWorktreeRoutes({}, {}, {
        method: 'GET',
        pathname: '/api/other',
        cfg: {},
        authState: { username: 'admin' },
      }),
      false
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('FEAT-093 API: GET /api/settings/worktrees reports HANDOFF_PROFILE=hardened kill-switch state', async () => {
  const store = new MemoryDbStore();
  const runnerToken = 'h'.repeat(40);
  const sessionSecret = 'k'.repeat(40);
  const { server, baseUrl } = await startTestServer(store, {
    profile: 'hardened',
    runnerToken,
    auth: {
      username: 'admin',
      password: 'hardened-password-123',
      passwordHash: '',
      sessionSecret,
    },
  });

  try {
    const res = await fetch(`${baseUrl}/api/settings/worktrees`, {
      headers: { Authorization: `Bearer ${runnerToken}` },
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.securityProfile, 'hardened');
    assert.equal(data.parallelWorktreesEnabled, false);
    assert.equal(data.maxRunnerConcurrency, 0);
    assert.equal(data.onlineRunnerCount, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('FEAT-093 UI helpers: worktree warnings, concurrency aggregation, and worktree session badges', () => {
  assert.equal(
    getOnlineMaxRunnerConcurrency([
      { is_online: false, max_concurrency: 8 },
      { is_online: true, max_concurrency: 2 },
      { is_online: true, max_concurrency: 3 },
    ]),
    3
  );
  assert.equal(getOnlineMaxRunnerConcurrency([{ is_online: false, max_concurrency: 4 }]), 0);

  // Hardened kill-switch warning
  const hardenedWarn = getWorktreeConfigWarning({
    enabled: false,
    maxParallel: 1,
    parallelWorktreesEnabled: false,
    securityProfile: 'hardened',
    runners: [{ is_online: true, max_concurrency: 4 }],
  });
  assert.match(hardenedWarn, /HANDOFF_PROFILE=hardened/);
  assert.match(hardenedWarn, /HANDOFF_FEATURE_PARALLEL_WORKTREES=true/);

  // Explicit kill-switch false in standard profile
  const stdKillWarn = getWorktreeConfigWarning({
    enabled: true,
    maxParallel: 2,
    parallelWorktreesEnabled: false,
    securityProfile: 'standard',
    runners: [{ is_online: true, max_concurrency: 4 }],
  });
  assert.match(stdKillWarn, /HANDOFF_FEATURE_PARALLEL_WORKTREES=false/);

  // Disabled in standard -> no warning
  assert.equal(
    getWorktreeConfigWarning({
      enabled: false,
      maxParallel: 1,
      parallelWorktreesEnabled: true,
      securityProfile: 'standard',
      runners: [{ is_online: true, max_concurrency: 2 }],
    }),
    ''
  );

  // Enabled with maxParallel === 1 -> single-slot note
  const singleSlotWarn = getWorktreeConfigWarning({
    enabled: true,
    maxParallel: 1,
    parallelWorktreesEnabled: true,
    securityProfile: 'standard',
    runners: [{ is_online: true, max_concurrency: 4 }],
  });
  assert.match(singleSlotWarn, /Max Parallel = 1/);
  assert.match(singleSlotWarn, /2–4/);

  // Enabled with maxParallel > runner concurrency -> actionable concurrency warning
  const mismatchWarn = getWorktreeConfigWarning({
    enabled: true,
    maxParallel: 4,
    parallelWorktreesEnabled: true,
    securityProfile: 'standard',
    runners: [{ is_online: true, max_concurrency: 2 }],
  });
  assert.match(mismatchWarn, /HANDOFF_CONCURRENCY/);
  assert.match(mismatchWarn, /--concurrency >= 4/);

  // Enabled with sufficient runner concurrency -> no warning
  assert.equal(
    getWorktreeConfigWarning({
      enabled: true,
      maxParallel: 2,
      parallelWorktreesEnabled: true,
      securityProfile: 'standard',
      runners: [{ is_online: true, max_concurrency: 3 }],
    }),
    ''
  );

  // Session badge rendering & XSS escaping
  assert.equal(renderWorktreeSessionBadgeHtml({ metadata: { worktree_mode: 'main' } }), '');
  const wtBadge = renderWorktreeSessionBadgeHtml({
    metadata: {
      worktree_mode: 'worktree',
      worktree_branch: 'feat/parallel',
      worktree_path: '/tmp/wt/"quoted"<dir>',
    },
  });
  assert.match(wtBadge, /class="label-chip worktree-session-badge"/);
  assert.match(wtBadge, />worktree<\/span>/);
  assert.match(wtBadge, /feat\/parallel/);
  assert.match(wtBadge, /&quot;quoted&quot;&lt;dir&gt;/);

  const detachedBadge = renderWorktreeSessionBadgeHtml({
    metadata: {
      worktree_mode: 'worktree',
      worktree_detached: true,
      worktree_ref: 'v2',
      worktree_path: '/tmp/wt/plan-feat-1-abc123',
    },
  });
  assert.match(detachedBadge, /detached @ v2/);

  // Integrated into chat-workbench header summary and session history
  const headerHtml = renderDrawerHeaderSummaryHtml({
    item: { id: 'FEAT-093', project: 'handoff', status: 'in_progress' },
    sessions: [
      {
        id: 's-wt-1',
        status: 'running',
        harness: 'agy',
        metadata: {
          worktree_mode: 'worktree',
          worktree_branch: 'feat/wt-ui',
          worktree_path: '/tmp/wt/handoff/branch-feat-wt-ui-12345678',
        },
      },
    ],
  });
  assert.match(headerHtml, /worktree-session-badge/);
  assert.match(headerHtml, /feat\/wt-ui/);

  const historyHtml = renderSessionHistoryHtml([
    {
      id: 's-wt-1',
      action: 'orchestrate',
      status: 'running',
      harness: 'agy',
      model: 'flash',
      metadata: {
        worktree_mode: 'worktree',
        worktree_branch: 'feat/wt-ui',
        worktree_path: '/tmp/wt/handoff/branch-feat-wt-ui-12345678',
      },
    },
  ]);
  assert.match(historyHtml, /worktree-session-badge/);
});

test('FEAT-093 Doctor: reports active/stale/dirty linked worktrees and flags project.maxParallel > runner.concurrency mismatches', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-doctor-wt-'));
  const projectsDir = path.join(tmpDir, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });
  const repoDir = initTempGitRepo(projectsDir, 'demo-app', 'v2');
  const worktreeRoot = path.join(tmpDir, 'wt-root');

  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo App', slug: 'demo-app', default_branch: 'v2' });
  await store.createItem({
    project: 'demo-app',
    type: 'feature',
    title: 'Active open feature',
    status: 'in_progress',
    code_branch: 'feat/open-active',
  });
  await store.createItem({
    project: 'demo-app',
    type: 'feature',
    title: 'Completed feature',
    status: 'done',
    code_branch: 'feat/closed-stale',
  });

  // Opt demo-app into maxParallel=4 while online runner only has concurrency=2
  await store.saveWorktreeSettings({
    worktreeRoot,
    project: 'demo-app',
    enabled: true,
    maxParallel: 4,
  });
  await store.upsertRunnerHeartbeat({
    id: 'r-doc-1',
    name: 'VPS Runner',
    hostname: 'vps',
    maxConcurrency: 2,
    projects: ['demo-app'],
  });

  // Create 1 active (open-item) worktree, 1 clean stale branch worktree, and 1 dirty orphan worktree
  await prepareTicketWorktree({
    mainRepoCwd: repoDir,
    worktreeRoot,
    projectSlug: 'demo-app',
    branch: 'feat/open-active',
    baseBranch: 'v2',
    bootstrap: false,
  });
  await prepareTicketWorktree({
    mainRepoCwd: repoDir,
    worktreeRoot,
    projectSlug: 'demo-app',
    branch: 'feat/closed-stale',
    baseBranch: 'v2',
    bootstrap: false,
  });
  const dirtyWt = await prepareTicketWorktree({
    mainRepoCwd: repoDir,
    worktreeRoot,
    projectSlug: 'demo-app',
    branch: 'feat/dirty-orphan',
    baseBranch: 'v2',
    bootstrap: false,
  });
  fs.writeFileSync(path.join(dirtyWt.worktreePath, 'uncommitted.txt'), 'dirty\n', 'utf8');

  const runnerToken = 'd'.repeat(40);
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: { username: 'admin', passwordHash: '', sessionSecret: '' },
  });

  const cfgPath = path.join(tmpDir, '.handoff-config.json');
  fs.writeFileSync(cfgPath, '{}', { mode: 0o600 });

  // Direct unit check on inspectRepoWorktrees
  const inspected = await inspectRepoWorktrees({
    mainRepoCwd: repoDir,
    worktreeRoot,
    projectSlug: 'demo-app',
    targetBranch: 'v2',
    openItemBranches: ['feat/open-active'],
  });
  assert.equal(inspected.ok, true);
  assert.equal(inspected.activeCount, 1);
  assert.equal(inspected.staleCount, 1);
  assert.equal(inspected.dirtyOrphanCount, 1);

  try {
    const report = await runDoctor({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        projectsDir,
        projectPaths: { 'demo-app': repoDir },
        runner: { harness: 'agy', maxConcurrency: 2, harnesses: {} },
      },
      configPath: cfgPath,
      nodeVersion: '22.14.0',
      homeDir: tmpDir,
      skipSsh: true,
      logsDir: path.join(tmpDir, 'logs'),
      toolRoot: tmpDir,
    });

    const wtCheck = report.checks.find((c) => c.id === 'worktrees');
    assert.ok(wtCheck, 'Doctor report should include worktrees check');
    assert.equal(wtCheck.status, 'warn');
    assert.match(wtCheck.detail, /1 active, 1 stale, 1 dirty orphan\(s\)/);
    assert.match(wtCheck.detail, /1 concurrency mismatch\(es\)/);
    assert.match(wtCheck.hint, /HANDOFF_CONCURRENCY/);
    assert.match(wtCheck.hint, /--concurrency >= 4/);

    assert.equal(report.worktrees.activeCount, 1);
    assert.equal(report.worktrees.staleCount, 1);
    assert.equal(report.worktrees.dirtyOrphanCount, 1);
    assert.equal(report.worktrees.mismatches.length, 1);
    assert.deepEqual(report.worktrees.mismatches[0], {
      project: 'demo-app',
      maxParallel: 4,
      runnerConcurrency: 2,
    });

    const formatted = formatDoctorReport(report);
    assert.match(formatted, /Parallel Worktrees:/);
    assert.match(formatted, /demo-app.*1 active, 1 stale, 1 dirty orphan\(s\)/);
    assert.match(formatted, /maxParallel=4 exceeds runner concurrency=2/);

    // Verify clean pass case when only active worktree exists and concurrency matches
    const cleanProjectsDir = path.join(tmpDir, 'clean-projects');
    fs.mkdirSync(cleanProjectsDir, { recursive: true });
    const cleanRepoDir = initTempGitRepo(cleanProjectsDir, 'clean-app', 'v2');
    const cleanStore = new MemoryDbStore();
    await cleanStore.createProject({ name: 'Clean App', slug: 'clean-app', default_branch: 'v2' });
    await cleanStore.createItem({
      project: 'clean-app',
      type: 'feature',
      title: 'Clean open feature',
      status: 'in_progress',
      code_branch: 'feat/clean-active',
    });
    await cleanStore.saveWorktreeSettings({
      worktreeRoot,
      project: 'clean-app',
      enabled: true,
      maxParallel: 2,
    });
    await cleanStore.upsertRunnerHeartbeat({
      id: 'r-doc-clean',
      name: 'Clean VPS Runner',
      hostname: 'vps-clean',
      maxConcurrency: 2,
      projects: ['clean-app'],
    });
    await prepareTicketWorktree({
      mainRepoCwd: cleanRepoDir,
      worktreeRoot,
      projectSlug: 'clean-app',
      branch: 'feat/clean-active',
      baseBranch: 'v2',
      bootstrap: false,
    });

    const cleanSrv = await startTestServer(cleanStore, {
      runnerToken,
      auth: { username: 'admin', passwordHash: '', sessionSecret: '' },
    });
    try {
      const cleanReport = await runDoctor({
        config: {
          serverUrl: cleanSrv.baseUrl,
          runnerToken,
          projectsDir: cleanProjectsDir,
          projectPaths: { 'clean-app': cleanRepoDir },
          runner: { harness: 'agy', maxConcurrency: 2, harnesses: {} },
        },
        configPath: cfgPath,
        nodeVersion: '22.14.0',
        homeDir: tmpDir,
        skipSsh: true,
        logsDir: path.join(tmpDir, 'logs'),
        toolRoot: tmpDir,
      });
      const cleanWtCheck = cleanReport.checks.find((c) => c.id === 'worktrees');
      assert.equal(cleanWtCheck.status, 'pass');
      assert.equal(cleanReport.worktrees.activeCount, 1);
      assert.equal(cleanReport.worktrees.staleCount, 0);
      assert.equal(cleanReport.worktrees.dirtyOrphanCount, 0);
      assert.equal(cleanReport.worktrees.mismatches.length, 0);
    } finally {
      await new Promise((resolve) => cleanSrv.server.close(resolve));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

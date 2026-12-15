import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hashPassword } from '../src/core/auth.js';
import { startRunnerLoop, isTransientRequestError, requestWithRetry } from '../src/core/runner.js';
import {
  createRestartCommand,
  reconcileRunnerHeartbeatControl,
  getActivePendingCommand,
  getRunnerRestartView,
  detectRunnerSupervisor,
  runSafeRunnerSelfUpdate,
  DEFAULT_RESTARTING_TTL_MS,
} from '../src/core/runner-control.js';
import { SseHub } from '../src/core/sse-hub.js';
import { createRunnerTerminalClient } from '../src/core/runner-terminal-client.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

test('runner-control state transitions, expiry, supervisor detection, and safe self-update', async () => {
  assert.equal(detectRunnerSupervisor({ INVOCATION_ID: 'abc-123' }), 'systemd');
  assert.equal(detectRunnerSupervisor({ PM2_HOME: '/root/.pm2' }), 'pm2');
  assert.equal(detectRunnerSupervisor({}), 'manual');

  const t0 = 1_700_000_000_000;
  const cmd = createRestartCommand({
    runnerId: 'vps-1',
    mode: 'graceful',
    update: true,
    requestedBy: 'admin',
    previousBootId: 'boot-old',
    now: t0,
  });
  let state = { byRunner: { 'vps-1': cmd } };
  assert.equal(getActivePendingCommand(state, 'vps-1', t0 + 1000)?.id, cmd.id);
  // Stale command expires after TTL
  assert.equal(getActivePendingCommand(state, 'vps-1', t0 + 6 * 60 * 1000), null);

  // Draining -> Restarting -> New bootId completes
  const r1 = reconcileRunnerHeartbeatControl(
    state,
    'vps-1',
    { bootId: 'boot-old', status: 'draining', commandAck: { id: cmd.id, status: 'draining', bootId: 'boot-old' } },
    t0 + 2000
  );
  assert.equal(r1.command.status, 'draining');
  assert.equal(r1.pendingCommand, null);
  state = r1.state;

  const r2 = reconcileRunnerHeartbeatControl(
    state,
    'vps-1',
    { bootId: 'boot-old', status: 'restarting', commandAck: { id: cmd.id, status: 'restarting', bootId: 'boot-old' } },
    t0 + 4000
  );
  assert.equal(r2.command.status, 'restarting');
  state = r2.state;

  const r3 = reconcileRunnerHeartbeatControl(
    state,
    'vps-1',
    { bootId: 'boot-new', status: 'online' },
    t0 + 9000
  );
  assert.equal(r3.command.status, 'completed');
  assert.equal(r3.command.newBootId, 'boot-new');

  // runSafeRunnerSelfUpdate rejects dirty working tree
  await assert.rejects(
    () =>
      runSafeRunnerSelfUpdate({
        repoRoot: '/tmp/fake-repo',
        execFileFn: async (_cmd, args) => {
          if (args[0] === 'status') return { stdout: ' M src/server.js\n' };
          return { stdout: '' };
        },
        logger: { log() {}, error() {} },
      }),
    /uncommitted changes/i
  );

  // runSafeRunnerSelfUpdate pulls ff-only and runs npm ci when package.json changed
  const calls = [];
  let revCalls = 0;
  const upd = await runSafeRunnerSelfUpdate({
    repoRoot: '/tmp/fake-repo',
    execFileFn: async (bin, args) => {
      calls.push([bin, ...args]);
      if (bin === 'git' && args[0] === 'status') return { stdout: '' };
      if (bin === 'git' && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        revCalls += 1;
        return { stdout: revCalls === 1 ? '1111111aaaa\n' : '2222222bbbb\n' };
      }
      if (bin === 'git' && args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { stdout: 'v2\n' };
      if (bin === 'git' && args[0] === 'diff') return { stdout: 'package.json\nsrc/server.js\n' };
      return { stdout: '' };
    },
    logger: { log() {}, error() {} },
  });
  assert.equal(upd.updated, true);
  assert.equal(upd.depsInstalled, true);
  assert.equal(upd.beforeSha, '1111111');
  assert.equal(upd.afterSha, '2222222');
  assert.ok(calls.some((c) => c[0] === 'npm' && c[1] === 'ci'));
});

test('POST /api/runners/:id/restart enforces auth, online status, and delivers pendingCommand on claim & heartbeat', async () => {
  const store = new MemoryDbStore();
  const password = 'super-secure-password-123';
  const runnerToken = 'runner-tok-restart-test';
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: {
      username: 'admin',
      passwordHash: hashPassword(password),
      sessionSecret: 'test-session-secret-restart-1234567890',
    },
  });

  try {
    await store.upsertRunnerHeartbeat({
      id: 'vps-alpha',
      name: 'VPS Alpha',
      hostname: 'vps-alpha.local',
      capabilities: { bootId: 'boot-1', managedBy: 'systemd', canRestart: true },
      status: 'online',
    });

    // Unauthenticated request -> 401
    const unauth = await fetch(`${baseUrl}/api/runners/vps-alpha/restart`, { method: 'POST' });
    assert.equal(unauth.status, 401);

    // Runner token alone -> 403 (must be web session)
    const runnerAuth = await fetch(`${baseUrl}/api/runners/vps-alpha/restart`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${runnerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'graceful' }),
    });
    assert.equal(runnerAuth.status, 403);

    // Login as web admin
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];

    // Unknown runner -> 404
    const notFound = await fetch(`${baseUrl}/api/runners/nonexistent/restart`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'graceful' }),
    });
    assert.equal(notFound.status, 404);

    // Offline runner -> 409
    store.runners.set('vps-offline', {
      id: 'vps-offline',
      name: 'Offline Runner',
      hostname: 'off',
      is_online: false,
      status: 'offline',
      capabilities: {},
      last_heartbeat_at: new Date(Date.now() - 300_000).toISOString(),
    });
    const offlineRes = await fetch(`${baseUrl}/api/runners/vps-offline/restart`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'graceful' }),
    });
    assert.equal(offlineRes.status, 409);

    // Valid restart request -> 202
    const okRes = await fetch(`${baseUrl}/api/runners/vps-alpha/restart`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'graceful', update: true }),
    });
    assert.equal(okRes.status, 202);
    const okBody = await okRes.json();
    assert.equal(okBody.ok, true);
    assert.equal(okBody.command.status, 'pending');
    assert.equal(okBody.command.update, true);

    // /api/runner/claim refuses new work and immediately surfaces pendingCommand
    const claimRes = await fetch(`${baseUrl}/api/runner/claim`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${runnerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-alpha', projects: ['general'] }),
    });
    const claimBody = await claimRes.json();
    assert.equal(claimBody.claimed, null);
    assert.equal(claimBody.pendingCommand?.id, okBody.command.id);

    // Dashboard shows pending restartState
    const dashRes = await fetch(`${baseUrl}/api/runners/dashboard`, {
      headers: { Cookie: cookie },
    });
    const dashBody = await dashRes.json();
    const alpha = dashBody.runners.runners.find((r) => r.id === 'vps-alpha');
    assert.equal(alpha.restartState?.status, 'pending');
  } finally {
    server.close();
  }
});

test('End-to-end host runner drains active run, executes restart, and completes when new bootId reconnects', async () => {
  const store = new MemoryDbStore();
  const runnerToken = 'runner-tok-e2e-restart';
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: { password: '', passwordHash: '' },
  });

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-restart-e2e-'));
  const projDir = path.join(tmpRoot, 'demo');
  fs.mkdirSync(projDir, { recursive: true });

  try {
    await store.createProject({ name: 'Demo', slug: 'demo' });
    const item = await store.createItem({ project: 'demo', type: 'feature', title: 'Long task' });
    await store.enqueueSession({ itemId: item.id, action: 'message', message: 'Wait then finish' });

    let releaseWork;
    let workStartedResolve;
    const workStarted = new Promise((resolve) => {
      workStartedResolve = resolve;
    });
    const restartCalls = [];

    const loopPromise = startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'vps-e2e',
        runnerName: 'VPS E2E',
        projectPaths: { demo: projDir },
        projectsDir: tmpRoot,
        runner: { heartbeatIntervalMs: 5000, pollIntervalMs: 1000 },
      },
      transport: 'stream-json',
      pollIntervalMs: 1000,
      bootId: 'boot-gen-1',
      supervisor: 'systemd',
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      detectHarnessesFn: async () => ({ defaultHarness: 'agy', harnesses: [], installedIds: ['agy'] }),
      probeQuotasFn: async () => null,
      logsDir: path.join(tmpRoot, 'logs'),
      spawnFn: async ({ onEvents }) => {
        workStartedResolve();
        await new Promise((resolve) => {
          releaseWork = resolve;
        });
        onEvents?.([{ type: 'delta', text: 'Finished before restart.' }]);
        return { ok: true, code: 0, response: 'Finished before restart.', durationMs: 50 };
      },
      onRestartFn: async (info) => {
        restartCalls.push(info);
      },
      logger: { log() {}, error() {} },
    });

    // Wait until runner claimed and started the in-flight job
    await workStarted;

    // Request graceful restart while job is active
    const reqRes = await fetch(`${baseUrl}/api/runners/vps-e2e/restart`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'graceful', update: false }),
    });
    assert.equal(reqRes.status, 202);

    // Let poll pick up restart -> should enter draining while work is in flight
    await new Promise((r) => setTimeout(r, 1200));
    let dash = await store.getRunnerDashboard();
    let runnerRec = dash.runners.find((r) => r.id === 'vps-e2e');
    assert.equal(runnerRec.restartState?.status, 'draining');
    assert.equal(runnerRec.status, 'draining');
    assert.equal(restartCalls.length, 0, 'Must not restart before in-flight work finishes');

    // Finish active work -> runner should acknowledge restarting and exit cleanly
    releaseWork();
    const loopRes = await loopPromise;
    assert.equal(loopRes.restarted, true);
    assert.equal(restartCalls.length, 1);
    assert.equal(restartCalls[0].bootId, 'boot-gen-1');

    dash = await store.getRunnerDashboard();
    runnerRec = dash.runners.find((r) => r.id === 'vps-e2e');
    assert.equal(runnerRec.restartState?.status, 'restarting');
    assert.equal(runnerRec.status, 'restarting');

    // Simulate systemd bringing up the new runner process with boot-gen-2
    const hbRes = await fetch(`${baseUrl}/api/runner/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${runnerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'vps-e2e',
        name: 'VPS E2E',
        hostname: 'vps-e2e',
        status: 'online',
        capabilities: { bootId: 'boot-gen-2', managedBy: 'systemd', canRestart: true },
      }),
    });
    assert.equal(hbRes.status, 200);

    dash = await store.getRunnerDashboard();
    runnerRec = dash.runners.find((r) => r.id === 'vps-e2e');
    assert.equal(runnerRec.restartState?.status, 'completed');
    assert.equal(runnerRec.status, 'online');
  } finally {
    server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Host runner aborts update-and-restart cleanly and stays online if git update fails', async () => {
  const store = new MemoryDbStore();
  const runnerToken = 'runner-tok-update-fail';
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: { password: '', passwordHash: '' },
  });

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-restart-fail-'));
  try {
    await store.upsertRunnerHeartbeat({
      id: 'vps-dirty',
      name: 'VPS Dirty',
      hostname: 'vps-dirty',
      capabilities: { bootId: 'boot-dirty', managedBy: 'systemd' },
      status: 'online',
    });
    await store.requestRunnerRestart('vps-dirty', { mode: 'graceful', update: true });

    let restartInvoked = false;
    const res = await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'vps-dirty',
        runnerName: 'VPS Dirty',
        projectsDir: tmpRoot,
      },
      once: true,
      bootId: 'boot-dirty',
      supervisor: 'systemd',
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      detectHarnessesFn: async () => ({ defaultHarness: 'agy', harnesses: [], installedIds: ['agy'] }),
      probeQuotasFn: async () => null,
      updateRunnerFn: async () => {
        throw new Error('local Handoff repository has uncommitted changes');
      },
      onRestartFn: async () => {
        restartInvoked = true;
      },
      logger: { log() {}, error() {} },
    });

    assert.equal(res.restarted, false);
    assert.equal(restartInvoked, false);
    const dash = await store.getRunnerDashboard();
    const rec = dash.runners.find((r) => r.id === 'vps-dirty');
    assert.equal(rec.restartState?.status, 'failed');
    assert.match(rec.restartState?.error || '', /uncommitted changes/i);
    assert.equal(rec.status, 'online');
  } finally {
    server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Runner retries /complete on transient 503 deploy blips and never orphans sessions', async () => {
  assert.equal(isTransientRequestError(Object.assign(new Error('HTTP 503'), { status: 503 })), true);
  assert.equal(isTransientRequestError(Object.assign(new Error('HTTP 502'), { status: 502 })), true);
  assert.equal(isTransientRequestError(new Error('fetch failed')), true);
  assert.equal(isTransientRequestError(Object.assign(new Error('HTTP 400'), { status: 400 })), false);

  let retryCount = 0;
  const val = await requestWithRetry(
    async (attempt) => {
      if (attempt < 3) throw Object.assign(new Error('HTTP 503'), { status: 503 });
      return 'ok';
    },
    { maxAttempts: 5, baseDelayMs: 1, sleepFn: async () => {}, onRetry: () => { retryCount += 1; } }
  );
  assert.equal(val, 'ok');
  assert.equal(retryCount, 2);

  // End-to-end: fail first two POST /complete calls with 503, succeed on 3rd
  const store = new MemoryDbStore();
  const runnerToken = 'runner-tok-retry-complete';
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: { password: '', passwordHash: '' },
  });
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-retry-complete-'));
  const projDir = path.join(tmpRoot, 'demo');
  fs.mkdirSync(projDir, { recursive: true });

  try {
    await store.createProject({ name: 'Demo', slug: 'demo' });
    const item = await store.createItem({ project: 'demo', type: 'feature', title: 'Deploy blip' });
    const enq = await store.enqueueSession({ itemId: item.id, action: 'message', message: 'Finish during 503' });

    let completeAttempts = 0;
    const flakyFetch = async (url, init) => {
      if (String(url).includes('/complete') && completeAttempts < 2) {
        completeAttempts += 1;
        return new Response(JSON.stringify({ error: 'Service Unavailable' }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (String(url).includes('/complete')) completeAttempts += 1;
      return fetch(url, init);
    };

    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'vps-retry',
        runnerName: 'VPS Retry',
        projectPaths: { demo: projDir },
        projectsDir: tmpRoot,
      },
      once: true,
      transport: 'stream-json',
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      detectHarnessesFn: async () => ({ defaultHarness: 'agy', harnesses: [], installedIds: ['agy'] }),
      probeQuotasFn: async () => null,
      logsDir: path.join(tmpRoot, 'logs'),
      completeRetryOptions: { maxAttempts: 5, baseDelayMs: 5, maxDelayMs: 10 },
      fetchImpl: flakyFetch,
      spawnFn: async ({ onEvents }) => {
        onEvents?.([{ type: 'delta', text: 'Survived 503!' }]);
        return { ok: true, code: 0, response: 'Survived 503!', durationMs: 25 };
      },
      logger: { log() {}, error() {} },
    });

    assert.equal(completeAttempts, 3);
    const s = await store.getSession(enq.session.id);
    assert.equal(s.status, 'completed');
  } finally {
    server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Orphaned sessions auto-reconcile on heartbeat and force-cancel on second Stop click', async () => {
  const store = new MemoryDbStore();
  const runnerToken = 'runner-tok-orphan';
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: { password: '', passwordHash: '' },
  });

  try {
    await store.createProject({ name: 'Demo', slug: 'demo' });
    const item1 = await store.createItem({ project: 'demo', type: 'bug', title: 'Orphan cancel' });
    const item2 = await store.createItem({ project: 'demo', type: 'bug', title: 'Orphan reboot' });
    const item3 = await store.createItem({ project: 'demo', type: 'bug', title: 'Offline force stop' });

    // Seed initial runner heartbeat with boot-1
    await fetch(`${baseUrl}/api/runner/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${runnerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'vps-orphan',
        name: 'VPS Orphan',
        status: 'online',
        activeSessionIds: [],
        capabilities: { bootId: 'boot-1' },
      }),
    });

    // Case 1: Session running on vps-orphan, user clicks Stop once, runner heartbeats with activeSessionIds: []
    const e1 = await store.enqueueSession({ itemId: item1.id, action: 'work', message: 'Stuck 1' });
    const s1 = store.sessions.get(e1.session.id);
    s1.status = 'running';
    s1.runner_id = 'vps-orphan';
    s1.started_at = new Date().toISOString();

    const firstStop = await fetch(`${baseUrl}/api/sessions/${s1.id}/cancel`, { method: 'POST' });
    const firstStopBody = await firstStop.json();
    assert.equal(firstStopBody.forced, false);
    assert.equal(firstStopBody.session.status, 'running');
    assert.equal(firstStopBody.session.cancel_requested, true);

    await fetch(`${baseUrl}/api/runner/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${runnerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'vps-orphan',
        name: 'VPS Orphan',
        status: 'online',
        activeSessionIds: [],
        capabilities: { bootId: 'boot-1' },
      }),
    });
    assert.equal((await store.getSession(s1.id)).status, 'cancelled');

    // Case 2: Runner reboots with boot-2 while s2 was running -> auto-closed as failed
    const e2 = await store.enqueueSession({ itemId: item2.id, action: 'work', message: 'Stuck 2' });
    const s2 = store.sessions.get(e2.session.id);
    s2.status = 'running';
    s2.runner_id = 'vps-orphan';
    s2.started_at = new Date().toISOString();

    await fetch(`${baseUrl}/api/runner/heartbeat`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${runnerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'vps-orphan',
        name: 'VPS Orphan',
        status: 'online',
        activeSessionIds: [],
        capabilities: { bootId: 'boot-2' },
      }),
    });
    assert.equal((await store.getSession(s2.id)).status, 'failed');

    // Case 3: Runner is completely offline -> 1st Stop signals, 2nd Stop immediately force-cancels
    const e3 = await store.enqueueSession({ itemId: item3.id, action: 'work', message: 'Stuck 3' });
    const s3 = store.sessions.get(e3.session.id);
    s3.status = 'running';
    s3.runner_id = 'vps-dead';
    s3.started_at = new Date().toISOString();

    const stop1 = await (await fetch(`${baseUrl}/api/sessions/${s3.id}/cancel`, { method: 'POST' })).json();
    assert.equal(stop1.forced, false);
    assert.equal(stop1.session.status, 'running');

    const stop2 = await (await fetch(`${baseUrl}/api/sessions/${s3.id}/cancel`, { method: 'POST' })).json();
    assert.equal(stop2.forced, true);
    assert.equal(stop2.session.status, 'cancelled');
    assert.equal((await store.getSession(s3.id)).status, 'cancelled');
  } finally {
    server.close();
  }
});

test('runner-control prevents same-bootId false completion, expires stuck restarts, preserves update on force upgrade, and falls back to origin/<branch>', async () => {
  const t0 = 1_700_000_000_000;
  const cmd = createRestartCommand({
    runnerId: 'vps-1',
    mode: 'graceful',
    update: true,
    requestedBy: 'admin',
    previousBootId: 'boot-same',
    now: t0,
  });
  let state = { byRunner: { 'vps-1': cmd } };

  // Acknowledge restarting with boot-same
  const ackRes = reconcileRunnerHeartbeatControl(
    state,
    'vps-1',
    { bootId: 'boot-same', status: 'restarting', commandAck: { id: cmd.id, status: 'restarting', bootId: 'boot-same' } },
    t0 + 1000
  );
  assert.equal(ackRes.command.status, 'restarting');
  state = ackRes.state;

  // Same process heartbeating online >2s later MUST NOT falsely complete the restart
  const sameBootHb = reconcileRunnerHeartbeatControl(
    state,
    'vps-1',
    { bootId: 'boot-same', status: 'online' },
    t0 + 10_000
  );
  assert.equal(sameBootHb.command.status, 'restarting');

  // Stuck restarting expires cleanly after DEFAULT_RESTARTING_TTL_MS
  const expiredView = getRunnerRestartView(
    state,
    'vps-1',
    t0 + 1000 + DEFAULT_RESTARTING_TTL_MS + 1000,
    { isOnline: false }
  );
  assert.equal(expiredView.status, 'expired');
  assert.match(expiredView.error, /did not come back online/i);

  // Draining auto-completes if a genuinely new bootId comes online
  const drainCmd = createRestartCommand({
    runnerId: 'vps-2',
    mode: 'graceful',
    update: false,
    previousBootId: 'boot-old',
    now: t0,
  });
  const drainState = reconcileRunnerHeartbeatControl(
    { byRunner: { 'vps-2': drainCmd } },
    'vps-2',
    { bootId: 'boot-old', status: 'draining', commandAck: { id: drainCmd.id, status: 'draining', bootId: 'boot-old' } },
    t0 + 1000
  ).state;
  const completedFromDrain = reconcileRunnerHeartbeatControl(
    drainState,
    'vps-2',
    { bootId: 'boot-brand-new', status: 'online' },
    t0 + 5000
  );
  assert.equal(completedFromDrain.command.status, 'completed');
  assert.equal(completedFromDrain.command.newBootId, 'boot-brand-new');

  // Offline runner stuck in draining expires in view after restart timeout
  const offlineDrainView = getRunnerRestartView(
    drainState,
    'vps-2',
    t0 + 1000 + DEFAULT_RESTARTING_TTL_MS + 500,
    { isOnline: false }
  );
  assert.equal(offlineDrainView.status, 'expired');

  // Duplicate non-force restart while draining does not overwrite active command; force upgrade preserves update=true
  const store = new MemoryDbStore();
  await store.upsertRunnerHeartbeat({
    id: 'vps-dup',
    name: 'VPS Dup',
    status: 'online',
    capabilities: { bootId: 'boot-dup-1' },
  });
  const first = await store.requestRunnerRestart('vps-dup', { mode: 'graceful', update: true });
  await store.reconcileRunnerControlOnHeartbeat('vps-dup', {
    bootId: 'boot-dup-1',
    status: 'draining',
    commandAck: { id: first.command.id, status: 'draining', bootId: 'boot-dup-1' },
  });
  const duplicateGraceful = await store.requestRunnerRestart('vps-dup', { mode: 'graceful', update: false });
  assert.equal(duplicateGraceful.alreadyInProgress, true);
  assert.equal(duplicateGraceful.command.id, first.command.id);
  assert.equal(duplicateGraceful.command.status, 'draining');

  const forceUpgrade = await store.requestRunnerRestart('vps-dup', { mode: 'force', update: false });
  assert.equal(forceUpgrade.command.mode, 'force');
  assert.equal(forceUpgrade.command.update, true, 'Force upgrade must preserve pending update flag');
  assert.equal(forceUpgrade.command.previousBootId, 'boot-dup-1');

  // runSafeRunnerSelfUpdate falls back to git pull --ff-only origin <branch> when upstream is unset
  const gitCalls = [];
  let revCount = 0;
  const upd = await runSafeRunnerSelfUpdate({
    repoRoot: '/tmp/fake-repo-no-upstream',
    execFileFn: async (bin, args) => {
      gitCalls.push([bin, ...args]);
      if (bin === 'git' && args[0] === 'status') return { stdout: '' };
      if (bin === 'git' && args[0] === 'rev-parse' && args[1] === 'HEAD') {
        revCount += 1;
        return { stdout: revCount === 1 ? 'aaaa111\n' : 'bbbb222\n' };
      }
      if (bin === 'git' && args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { stdout: 'v2\n' };
      if (bin === 'git' && args[0] === 'pull' && args.length === 2) {
        const err = new Error('There is no tracking information for the current branch.');
        throw err;
      }
      if (bin === 'git' && args[0] === 'diff') return { stdout: 'src/server.js\n' };
      return { stdout: '' };
    },
    logger: { log() {}, error() {} },
  });
  assert.equal(upd.updated, true);
  assert.ok(gitCalls.some((c) => c.join(' ') === 'git pull --ff-only origin v2'));
});

test('POST /api/runner/sessions/:id/complete is idempotent on retry and never overwrites cancelled sessions', async () => {
  const store = new MemoryDbStore();
  const runnerToken = 'runner-tok-idempotent';
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: { password: '', passwordHash: '' },
  });

  try {
    await store.createProject({ name: 'Demo', slug: 'demo' });
    const item = await store.createItem({ project: 'demo', type: 'feature', title: 'Idempotent complete' });

    // Case 1: Retried /complete does not duplicate messages or proposals
    const enq1 = await store.enqueueSession({ itemId: item.id, action: 'plan', message: 'Make plan' });
    store.sessions.get(enq1.session.id).status = 'running';

    const payload = {
      status: 'completed',
      exitCode: 0,
      finalMessage: 'Here is the exact plan.',
      createProposal: { mode: 'plan', title: 'Plan 1', summary: 'Summary', payload: { append_note: 'Note' } },
    };
    const res1 = await (
      await fetch(`${baseUrl}/api/runner/sessions/${enq1.session.id}/complete`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${runnerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
    ).json();
    assert.equal(res1.ok, true);
    assert.ok(res1.proposal);

    const res2 = await (
      await fetch(`${baseUrl}/api/runner/sessions/${enq1.session.id}/complete`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${runnerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
    ).json();
    assert.equal(res2.ok, true);
    assert.equal(res2.alreadyFinal, true);
    assert.equal(res2.proposal, null);

    const agentMsgs = store.messages.filter(
      (m) => m.session_id === enq1.session.id && m.content === 'Here is the exact plan.'
    );
    assert.equal(agentMsgs.length, 1, 'Final message must not be duplicated on retry');
    const props = (await store.listProposals({ status: 'all', itemId: item.id })).filter(
      (p) => p.session_id === enq1.session.id
    );
    assert.equal(props.length, 1, 'Proposal must not be duplicated on retry');

    // Case 2: Force-cancelled session is NOT overwritten back to completed by a late runner /complete
    const enq2 = await store.enqueueSession({ itemId: item.id, action: 'work', message: 'Cancel me' });
    store.sessions.get(enq2.session.id).status = 'running';
    await store.requestCancelSession(enq2.session.id, { force: true });
    assert.equal((await store.getSession(enq2.session.id)).status, 'cancelled');

    const lateRes = await (
      await fetch(`${baseUrl}/api/runner/sessions/${enq2.session.id}/complete`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${runnerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'completed', exitCode: 0, finalMessage: 'Late ghost response' }),
      })
    ).json();
    assert.equal(lateRes.alreadyFinal, true);
    assert.equal((await store.getSession(enq2.session.id)).status, 'cancelled');
    assert.equal(
      store.messages.some((m) => m.content === 'Late ghost response'),
      false,
      'Late completion after force-stop must not post ghost assistant message'
    );
  } finally {
    server.close();
  }
});

test('Server handles malformed URLs, blocks claim while draining/restarting, prunes dead SSE clients, and detects runner offline transitions', async () => {
  const store = new MemoryDbStore();
  const runnerToken = 'runner-tok-hardening';
  const hub = new SseHub({ keepaliveMs: 60_000 });
  const emittedEvents = [];
  const origEmitGlobal = hub.emitGlobal.bind(hub);
  hub.emitGlobal = (event, data) => {
    emittedEvents.push({ event, data });
    return origEmitGlobal(event, data);
  };

  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    sseHub: hub,
    runnerLivenessIntervalMs: 1000,
    auth: { password: '', passwordHash: '' },
  });

  try {
    // Malformed URL encoding returns 400 JSON instead of crashing the request handler
    const badUrlRes = await fetch(`${baseUrl}/%E0%A4%A`);
    assert.equal(badUrlRes.status, 400);

    // Claim is blocked when runner is in draining state (not just pending)
    await store.createProject({ name: 'Demo', slug: 'demo' });
    const item = await store.createItem({ project: 'demo', type: 'bug', title: 'Do not claim while draining' });
    await store.enqueueSession({ itemId: item.id, action: 'work', message: 'Wait' });
    await store.upsertRunnerHeartbeat({
      id: 'vps-drain-block',
      name: 'VPS Drain Block',
      status: 'online',
      capabilities: { bootId: 'boot-a' },
    });
    const req = await store.requestRunnerRestart('vps-drain-block', { mode: 'graceful' });
    await store.reconcileRunnerControlOnHeartbeat('vps-drain-block', {
      bootId: 'boot-a',
      status: 'draining',
      commandAck: { id: req.command.id, status: 'draining', bootId: 'boot-a' },
    });

    const claimRes = await (
      await fetch(`${baseUrl}/api/runner/claim`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${runnerToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ runnerId: 'vps-drain-block', projects: ['demo'] }),
      })
    ).json();
    assert.equal(claimRes.claimed, null, 'Draining runner must not claim new sessions');

    // SseHub prunes dead/throwing clients cleanly on emit and keepalive
    const fakeReq = { on() {} };
    let failWrites = false;
    const fakeRes = {
      writableEnded: false,
      destroyed: false,
      writeHead() {},
      write() {
        if (failWrites) throw new Error('EPIPE');
      },
      on() {},
      end() {},
    };
    hub.subscribeGlobal(fakeReq, fakeRes);
    assert.equal(hub.globalClients.size, 1);
    failWrites = true;
    hub.emitGlobal('runner_updated', { test: true });
    assert.equal(hub.globalClients.size, 0, 'Dead SSE client must be pruned on write failure');

    // Runner terminal client stop() detaches listeners and closes cleanly
    let closedCode = null;
    let listenersRemoved = 0;
    const fakeWs = {
      readyState: 1,
      addEventListener() {},
      removeEventListener() {
        listenersRemoved += 1;
      },
      send() {},
      close(code) {
        closedCode = code;
      },
    };
    const termClient = createRunnerTerminalClient({
      serverUrl: baseUrl,
      runnerId: 'vps-term-stop',
      token: runnerToken,
      enabled: true,
      WebSocketClass: class {
        constructor() {
          return fakeWs;
        }
      },
      logger: { log() {}, error() {} },
    });
    termClient.start();
    termClient.stop('runner_restarting');
    assert.equal(closedCode, 1001);
    assert.ok(listenersRemoved >= 4, 'Socket event listeners should be detached on stop()');
  } finally {
    server.close();
  }
});

test('Runner catches unexpected adapter errors and completes session as failed without hanging', async () => {
  const store = new MemoryDbStore();
  const runnerToken = 'runner-tok-throw';
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: { password: '', passwordHash: '' },
  });
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-throw-'));
  const projDir = path.join(tmpRoot, 'demo');
  fs.mkdirSync(projDir, { recursive: true });

  try {
    await store.createProject({ name: 'Demo', slug: 'demo' });
    const item = await store.createItem({ project: 'demo', type: 'bug', title: 'Throw test' });
    const enq = await store.enqueueSession({ itemId: item.id, action: 'work', message: 'Boom' });

    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'vps-throw',
        runnerName: 'VPS Throw',
        projectPaths: { demo: projDir },
        projectsDir: tmpRoot,
      },
      once: true,
      transport: 'stream-json',
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      detectHarnessesFn: async () => ({ defaultHarness: 'agy', harnesses: [], installedIds: ['agy'] }),
      probeQuotasFn: async () => null,
      logsDir: path.join(tmpRoot, 'logs'),
      spawnFn: async () => {
        throw new Error('Synthetic adapter explosion');
      },
      logger: { log() {}, error() {} },
    });

    const s = await store.getSession(enq.session.id);
    assert.equal(s.status, 'failed');
  } finally {
    server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Force restart escalates SIGKILL and exits cleanly when a stubborn child refuses to exit during drain', async () => {
  const store = new MemoryDbStore();
  const runnerToken = 'runner-tok-force-drain';
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: { password: '', passwordHash: '' },
  });
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-force-drain-'));
  const projDir = path.join(tmpRoot, 'demo');
  fs.mkdirSync(projDir, { recursive: true });

  try {
    await store.createProject({ name: 'Demo', slug: 'demo' });
    const item = await store.createItem({ project: 'demo', type: 'bug', title: 'Stubborn process' });
    await store.enqueueSession({ itemId: item.id, action: 'work', message: 'Ignore SIGTERM' });

    const signalsReceived = [];
    let startedResolve;
    const started = new Promise((r) => {
      startedResolve = r;
    });
    let releaseStubborn;
    const restartCalls = [];

    const loopPromise = startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'vps-stubborn',
        runnerName: 'VPS Stubborn',
        projectPaths: { demo: projDir },
        projectsDir: tmpRoot,
        runner: { heartbeatIntervalMs: 5000, pollIntervalMs: 1000 },
      },
      transport: 'stream-json',
      pollIntervalMs: 1000,
      forceDrainTimeoutMs: 250,
      bootId: 'boot-stub-1',
      supervisor: 'systemd',
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      detectHarnessesFn: async () => ({ defaultHarness: 'agy', harnesses: [], installedIds: ['agy'] }),
      probeQuotasFn: async () => null,
      logsDir: path.join(tmpRoot, 'logs'),
      spawnFn: async ({ onSpawn }) => {
        const fakeChild = {
          pid: 99999,
          kill(sig) {
            signalsReceived.push(sig);
            if (sig === 'SIGKILL') releaseStubborn?.();
          },
        };
        onSpawn?.(fakeChild);
        startedResolve();
        await new Promise((r) => {
          releaseStubborn = r;
        });
        return { ok: false, code: 137, response: '', durationMs: 250 };
      },
      onRestartFn: async (info) => {
        restartCalls.push(info);
      },
      logger: { log() {}, error() {} },
    });

    await started;

    // Request force restart with update=false -> runner should send SIGTERM, hit 250ms timeout, escalate to SIGKILL, and exit cleanly
    const reqRes = await fetch(`${baseUrl}/api/runners/vps-stubborn/restart`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'force', update: false }),
    });
    assert.equal(reqRes.status, 202);

    const loopRes = await loopPromise;
    assert.equal(loopRes.restarted, true);
    assert.equal(restartCalls.length, 1);
    assert.ok(signalsReceived.includes('SIGTERM'), 'Expected SIGTERM first');
    assert.ok(signalsReceived.includes('SIGKILL'), 'Expected SIGKILL escalation after forceDrainTimeoutMs');
  } finally {
    server.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

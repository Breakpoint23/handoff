import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hashPassword } from '../src/core/auth.js';
import { startRunnerLoop } from '../src/core/runner.js';
import {
  createRestartCommand,
  reconcileRunnerHeartbeatControl,
  getActivePendingCommand,
  detectRunnerSupervisor,
  runSafeRunnerSelfUpdate,
} from '../src/core/runner-control.js';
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

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_DOCTOR_INTERVAL_MS,
  createUtilityScheduler,
  createGitHygieneJob,
  createRunnerDoctorJob,
} from '../src/core/utility-scheduler.js';
import { createAppServer } from '../src/server.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { MemoryDbStore } from './helpers/memory-db-store.js';

function createFakeTimers() {
  let nextId = 1;
  const active = new Map();
  const scheduledHistory = [];
  const clearedIds = [];

  const setTimeoutFn = (fn, delay) => {
    const id = nextId++;
    const handle = {
      id,
      fn,
      delay,
      unrefCalled: false,
      unref() {
        this.unrefCalled = true;
      },
    };
    active.set(id, handle);
    scheduledHistory.push({ id, delay });
    return handle;
  };

  const clearTimeoutFn = (handle) => {
    if (!handle) return;
    if (active.has(handle.id)) {
      active.delete(handle.id);
      clearedIds.push(handle.id);
    }
  };

  return {
    active,
    scheduledHistory,
    clearedIds,
    setTimeoutFn,
    clearTimeoutFn,
    fireNext() {
      const first = active.values().next().value;
      if (!first) return null;
      active.delete(first.id);
      first.fn();
      return first;
    },
  };
}

test('createUtilityScheduler applies deterministic full jitter, tracks snapshots, and reschedules after runs', async () => {
  const timers = createFakeTimers();
  let nowMs = Date.parse('2026-06-01T10:00:00.000Z');
  const randomValues = [0, 0.5, 1];
  let randIdx = 0;

  const scheduler = createUtilityScheduler({
    nowFn: () => nowMs,
    randomFn: () => randomValues[randIdx++ % randomValues.length],
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    logger: { log() {}, error() {} },
  });

  const runs = [];
  scheduler.registerJob({
    id: 'job-a',
    intervalMs: 1000,
    minDelayMs: 100,
    run: async ({ reason }) => {
      nowMs += 25;
      runs.push(reason);
      return { ok: true, summary: { tick: runs.length } };
    },
  });

  scheduler.start();
  // First random = 0 -> delay = 100 + floor(0 * 900) = 100
  assert.equal(timers.scheduledHistory.length, 1);
  assert.equal(timers.scheduledHistory[0].delay, 100);
  const firstHandle = timers.active.values().next().value;
  assert.equal(firstHandle.unrefCalled, true);

  let snap = scheduler.getSnapshot();
  assert.equal(snap.running, true);
  assert.equal(snap.jobs.length, 1);
  assert.equal(snap.jobs[0].id, 'job-a');
  assert.equal(snap.jobs[0].intervalMs, 1000);
  assert.equal(snap.jobs[0].lastStatus, 'idle');
  assert.equal(snap.jobs[0].nextRunAt, new Date(nowMs + 100).toISOString());

  // Fire tick 1 -> completes after 25ms, reschedules with random = 0.5 -> 100 + floor(0.5 * 900) = 550
  nowMs += 100;
  timers.fireNext();
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(runs, ['scheduled']);
  assert.equal(timers.scheduledHistory.length, 2);
  assert.equal(timers.scheduledHistory[1].delay, 550);

  snap = scheduler.getSnapshot();
  assert.equal(snap.jobs[0].lastStatus, 'ok');
  assert.equal(snap.jobs[0].lastDurationMs, 25);
  assert.equal(snap.jobs[0].lastError, null);
  assert.deepEqual(snap.jobs[0].lastSummary, { tick: 1 });
  assert.equal(snap.jobs[0].runCount, 1);
  assert.equal(snap.jobs[0].nextRunAt, new Date(nowMs + 550).toISOString());

  // Fire tick 2 -> reschedules with random = 1 -> 100 + floor(1 * 900) = 1000
  nowMs += 550;
  timers.fireNext();
  await new Promise((r) => setImmediate(r));
  assert.equal(timers.scheduledHistory[2].delay, 1000);

  // Stop clears timers and nulls nextRunAt
  scheduler.stop();
  assert.equal(timers.active.size, 0);
  snap = scheduler.getSnapshot();
  assert.equal(snap.running, false);
  assert.equal(snap.jobs[0].nextRunAt, null);
});

test('createUtilityScheduler enforces per-job inFlight overlap lock and clean stop() during in-flight run', async () => {
  const timers = createFakeTimers();
  const scheduler = createUtilityScheduler({
    randomFn: () => 0.5,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    logger: { log() {}, error() {} },
  });

  let releaseRun;
  let invocations = 0;
  scheduler.registerJob({
    id: 'slow-job',
    intervalMs: 1000,
    run: async () => {
      invocations += 1;
      await new Promise((resolve) => {
        releaseRun = resolve;
      });
      return { ok: true, summary: { done: true } };
    },
  });

  scheduler.start();
  // Fire scheduled run (stays inFlight)
  timers.fireNext();
  assert.equal(invocations, 1);
  assert.equal(scheduler.getSnapshot().jobs[0].inFlight, true);

  // Overlapping manual run must be skipped immediately
  const overlap = await scheduler.runJob('slow-job', { reason: 'manual' });
  assert.deepEqual(overlap, { ok: false, skipped: true, reason: 'in_flight' });
  assert.equal(invocations, 1);

  // Calling stop() while job is in-flight must prevent rescheduling when job completes
  scheduler.stop();
  releaseRun();
  await new Promise((r) => setImmediate(r));

  assert.equal(timers.active.size, 0);
  assert.equal(scheduler.getSnapshot().jobs[0].inFlight, false);
  assert.equal(scheduler.getSnapshot().jobs[0].nextRunAt, null);
});

test('createUtilityScheduler isolates thrown job errors so sibling jobs keep running and supports dynamic registerJob()', async () => {
  const timers = createFakeTimers();
  const errorLogs = [];
  const scheduler = createUtilityScheduler({
    randomFn: () => 0.5,
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    logger: { log() {}, error: (msg) => errorLogs.push(msg) },
  });

  scheduler.registerJob({
    id: 'flaky-job',
    intervalMs: 2000,
    run: async () => {
      throw new Error('boom from flaky job');
    },
  });

  let siblingRuns = 0;
  scheduler.registerJob({
    id: 'healthy-sibling',
    intervalMs: 2000,
    run: async () => {
      siblingRuns += 1;
      return { ok: true, summary: { siblingRuns } };
    },
  });

  scheduler.start();
  // Register an extensible future job (e.g. FEAT-084 bug-hunt) dynamically while running
  scheduler.registerJob({
    id: 'bug-hunt',
    intervalMs: 60_000,
    run: async () => ({ ok: true, summary: { findings: 0 } }),
  });

  assert.equal(timers.active.size, 3);

  const flakyRes = await scheduler.runJob('flaky-job');
  assert.equal(flakyRes.ok, false);
  assert.equal(flakyRes.status, 'error');
  assert.match(flakyRes.error, /boom from flaky job/);
  assert.equal(errorLogs.length, 1);

  const siblingRes = await scheduler.runJob('healthy-sibling');
  assert.equal(siblingRes.ok, true);
  assert.equal(siblingRuns, 1);

  const huntRes = await scheduler.runJob('bug-hunt');
  assert.equal(huntRes.ok, true);

  const snap = scheduler.getSnapshot();
  const byId = Object.fromEntries(snap.jobs.map((j) => [j.id, j]));
  assert.equal(byId['flaky-job'].lastStatus, 'error');
  assert.equal(byId['flaky-job'].lastError, 'boom from flaky job');
  assert.equal(byId['flaky-job'].errorCount, 1);
  assert.equal(byId['healthy-sibling'].lastStatus, 'ok');
  assert.equal(byId['bug-hunt'].lastStatus, 'ok');

  scheduler.stop();
  assert.equal(timers.active.size, 0);
});

test('createGitHygieneJob wraps pruneOldRunnerLogs and read-only listPrunableBranches safely', async () => {
  const pruneCalls = [];
  const branchCalls = [];
  const jobFn = createGitHygieneJob({
    logsDir: '/tmp/fake-logs',
    maxAgeDays: 7,
    maxFiles: 50,
    getActiveSessionIds: () => ['sess-active'],
    getRepoEntries: () => [
      { slug: 'general', cwd: '/workspace' },
      { slug: 'app-a', cwd: '/workspace/app-a', targetBranch: 'v2' },
      { slug: 'app-a-dup', cwd: '/workspace/app-a', targetBranch: 'v2' },
      { slug: 'app-b', cwd: '/workspace/app-b' },
    ],
    pruneLogsFn: (opts) => {
      pruneCalls.push(opts);
      return { ok: true, scanned: 10, deleted: ['old-1.log', 'old-2.log'], freedBytes: 4096 };
    },
    listPrunableBranchesFn: async (opts) => {
      branchCalls.push(opts);
      if (opts.cwd === '/workspace/app-a') {
        return { ok: true, prunable: [{ name: 'feat/old-1' }, { name: 'feat/old-2' }] };
      }
      throw new Error('non-fatal git inspect error');
    },
    logger: { log() {}, error() {} },
  });

  const res = await jobFn();
  assert.equal(pruneCalls.length, 1);
  assert.equal(pruneCalls[0].apply, true);
  assert.deepEqual(pruneCalls[0].activeSessionIds, ['sess-active']);
  // General skipped & duplicate path deduplicated
  assert.deepEqual(
    branchCalls.map((c) => c.cwd),
    ['/workspace/app-a', '/workspace/app-b']
  );
  assert.equal(res.ok, true);
  assert.equal(res.status, 'warn');
  assert.deepEqual(res.summary, {
    dryRun: false,
    logsScanned: 10,
    logsDeleted: 2,
    freedBytes: 4096,
    reposChecked: 1,
    prunableBranches: 2,
    reposWithPrunableBranches: 1,
  });

  // dryRun=true skips destructive log pruning
  let dryPruneCalled = false;
  const dryJob = createGitHygieneJob({
    logsDir: '/tmp/fake-logs',
    dryRun: true,
    pruneLogsFn: () => {
      dryPruneCalled = true;
      return { ok: true, deleted: [] };
    },
    listPrunableBranchesFn: async () => ({ ok: true, prunable: [] }),
    getRepoEntries: () => [{ slug: 'app-a', cwd: '/workspace/app-a' }],
  });
  const dryRes = await dryJob();
  assert.equal(dryPruneCalled, false);
  assert.equal(dryRes.status, 'ok');
  assert.equal(dryRes.summary.dryRun, true);
});

test('FEAT-091: createGitHygieneJob wires pruneOrphanedWorktrees with active sessions, branches, open stacked branches, and dryRun', async () => {
  const calls = [];
  const jobFn = createGitHygieneJob({
    logsDir: '/tmp/fake-logs',
    worktreeRoot: '/workspace/.handoff-worktrees',
    getActiveSessionIds: () => ['f33c8270-2d9e-4b3a-b886-7ae5c47f08f5'],
    getActiveBranches: () => ['feat/in-flight'],
    getOpenItemBranches: () => ['feat/stacked-batch'],
    getRepoEntries: () => [
      { slug: 'general', cwd: '/workspace' },
      { slug: 'handoff', cwd: '/workspace/handoff', targetBranch: 'v2' },
    ],
    pruneLogsFn: () => ({ ok: true, scanned: 0, deleted: [], freedBytes: 0 }),
    listPrunableBranchesFn: async () => ({ ok: true, prunable: [] }),
    pruneWorktreesFn: async (opts) => {
      calls.push(opts);
      return {
        ok: true,
        removed: [{ worktreePath: '/workspace/.handoff-worktrees/handoff/plan-feat-1-deadbeef1234' }],
        wouldRemove: [],
        skippedDirty: [{ worktreePath: '/workspace/.handoff-worktrees/handoff/branch-dirty-12345678' }],
      };
    },
    logger: { log() {}, error() {} },
  });

  const res = await jobFn();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    mainRepoCwd: '/workspace/handoff',
    worktreeRoot: '/workspace/.handoff-worktrees',
    projectSlug: 'handoff',
    targetBranch: 'v2',
    activeSessionIds: ['f33c8270-2d9e-4b3a-b886-7ae5c47f08f5'],
    activeBranches: ['feat/in-flight'],
    openItemBranches: ['feat/stacked-batch'],
    dryRun: false,
  });
  assert.equal(res.ok, true);
  assert.equal(res.status, 'warn');
  assert.equal(res.summary.worktreesRemoved, 1);
  assert.equal(res.summary.worktreesWouldRemove, 0);
  assert.equal(res.summary.worktreesSkippedDirty, 1);

  // dryRun=true still forwards activeSessionIds & dryRun=true to pruneWorktreesFn
  const dryCalls = [];
  const dryJob = createGitHygieneJob({
    logsDir: '/tmp/fake-logs',
    worktreeRoot: '/workspace/.handoff-worktrees',
    dryRun: true,
    getActiveSessionIds: () => ['sess-plan-active'],
    getOpenItemBranches: () => ['feat/stacked-batch'],
    getRepoEntries: () => [{ slug: 'handoff', cwd: '/workspace/handoff', targetBranch: 'v2' }],
    listPrunableBranchesFn: async () => ({ ok: true, prunable: [] }),
    pruneWorktreesFn: async (opts) => {
      dryCalls.push(opts);
      return {
        ok: true,
        removed: [],
        wouldRemove: [{ worktreePath: '/workspace/.handoff-worktrees/handoff/branch-old-12345678' }],
        skippedDirty: [],
      };
    },
    logger: { log() {}, error() {} },
  });

  const dryRes = await dryJob();
  assert.equal(dryCalls.length, 1);
  assert.equal(dryCalls[0].dryRun, true);
  assert.deepEqual(dryCalls[0].activeSessionIds, ['sess-plan-active']);
  assert.deepEqual(dryCalls[0].openItemBranches, ['feat/stacked-batch']);
  assert.equal(dryRes.status, 'ok');
  assert.equal(dryRes.summary.worktreesRemoved, 0);
  assert.equal(dryRes.summary.worktreesWouldRemove, 1);
  assert.equal(dryRes.summary.worktreesSkippedDirty, 0);
});

test('createRunnerDoctorJob directly reuses runDoctor with skipSsh=true and produces compact summary', async () => {
  const doctorCalls = [];
  const fakeFetch = async () => ({ ok: true });
  const fakeRegistry = { detectAll: async () => ({}) };

  const jobFn = createRunnerDoctorJob({
    getConfig: () => ({ serverUrl: 'http://127.0.0.1:4173', runnerToken: 'tok' }),
    runDoctorFn: async (opts) => {
      doctorCalls.push(opts);
      return {
        ok: true,
        status: 'warn',
        summary: { pass: 8, warn: 1, fail: 0, total: 9 },
        checks: [
          { id: 'node', status: 'pass' },
          { id: 'hygiene', status: 'warn' },
        ],
      };
    },
    fetchFn: fakeFetch,
    logsDir: '/tmp/logs',
    registry: fakeRegistry,
    timeoutMs: 5000,
  });

  const res = await jobFn();
  assert.equal(doctorCalls.length, 1);
  assert.equal(doctorCalls[0].skipSsh, true);
  assert.equal(doctorCalls[0].timeoutMs, 5000);
  assert.equal(doctorCalls[0].fetchFn, fakeFetch);
  assert.equal(doctorCalls[0].logsDir, '/tmp/logs');
  assert.equal(doctorCalls[0].registry, fakeRegistry);
  assert.equal(res.ok, true);
  assert.equal(res.status, 'warn');
  assert.deepEqual(res.summary, {
    ok: true,
    status: 'warn',
    pass: 8,
    warn: 1,
    fail: 0,
    total: 9,
    failingChecks: [],
    warningChecks: ['hygiene'],
  });
  assert.equal(DEFAULT_DOCTOR_INTERVAL_MS, 30 * 60 * 1000);
});

test('runner heartbeat reports utilities telemetry and GET /api/runners/dashboard exposes runner.utilities cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-util-dash-'));
  const repoDir = path.join(tmpDir, 'demo-app');
  const logsDir = path.join(tmpDir, 'logs');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });

  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo App', slug: 'demo-app', default_branch: 'v2' });
  const runnerToken = 'util-dash-secret';
  const server = createAppServer({
    store,
    customConfig: { runnerToken, auth: { password: '', passwordHash: '' } },
    runnerLivenessIntervalMs: 0,
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'util-runner-1',
        runnerName: 'Utility Runner',
        projectPaths: { 'demo-app': repoDir },
        runner: { maxConcurrency: 1, transport: 'stream-json' },
      },
      once: true,
      transport: 'stream-json',
      logsDir,
      pruneLogsFn: () => ({ ok: true, scanned: 3, deleted: ['old.log'], freedBytes: 512 }),
      listPrunableBranchesFn: async () => ({ ok: true, prunable: [{ name: 'feat/merged' }] }),
      runDoctorFn: async () => ({
        ok: true,
        status: 'pass',
        summary: { pass: 9, warn: 0, fail: 0, total: 9 },
        checks: [],
      }),
      utilityJobs: [
        {
          id: 'bug-hunt',
          intervalMs: 600_000,
          run: async () => ({ ok: true, summary: { swept: 0 } }),
        },
      ],
      detectHarnessesFn: async () => ({
        defaultHarness: 'agy',
        harnesses: [{ id: 'agy', installed: true, authenticated: true, models: [] }],
        installedIds: ['agy'],
      }),
      probeQuotasFn: async () => null,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      logger: { log() {}, error() {} },
    });

    const dashRes = await fetch(`${baseUrl}/api/runners/dashboard`);
    assert.equal(dashRes.status, 200);
    const dashJson = await dashRes.json();
    const runner = dashJson.runners.runners.find((r) => r.id === 'util-runner-1');
    assert.ok(runner, 'Runner should appear in /api/runners/dashboard');
    assert.ok(runner.utilities, 'Runner should expose top-level utilities telemetry');
    assert.deepEqual(runner.utilities, runner.capabilities.utilities);

    const jobsById = Object.fromEntries(runner.utilities.jobs.map((j) => [j.id, j]));
    assert.ok(jobsById['git-hygiene']);
    assert.ok(jobsById['runner-doctor']);
    assert.ok(jobsById['bug-hunt']);

    assert.equal(jobsById['git-hygiene'].lastStatus, 'warn');
    assert.equal(jobsById['git-hygiene'].runCount, 1);
    assert.equal(jobsById['git-hygiene'].lastSummary.logsDeleted, 1);
    assert.equal(jobsById['git-hygiene'].lastSummary.prunableBranches, 1);
    assert.ok(jobsById['git-hygiene'].lastRunAt);
    assert.equal(jobsById['runner-doctor'].lastStatus, 'idle');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveStaleRunnerThresholdMs,
  reconcileStaleRunnerSessions,
} from '../src/core/session-watchdog.js';
import { DbStore } from '../src/core/db-store.js';
import { createAppServer } from '../src/server.js';
import { SseHub } from '../src/core/sse-hub.js';
import { MemoryDbStore } from './helpers/memory-db-store.js';

function createEventRecorderHub() {
  const events = [];
  return {
    events,
    emitItem(itemId, event, data) {
      events.push({ scope: 'item', itemId, event, data });
    },
    emitGlobal(event, data) {
      events.push({ scope: 'global', event, data });
    },
    closeAll() {},
  };
}

test('resolveStaleRunnerThresholdMs defaults to 180s, respects env/arg, and clamps below 90s', () => {
  assert.equal(resolveStaleRunnerThresholdMs({ env: {} }), 180_000);
  assert.equal(
    resolveStaleRunnerThresholdMs({ env: { HANDOFF_STALE_RUNNER_SECONDS: '240' } }),
    240_000
  );
  assert.equal(
    resolveStaleRunnerThresholdMs({
      env: { HANDOFF_STALE_RUNNER_SECONDS: '240' },
      staleRunnerSeconds: 300,
    }),
    300_000
  );
  // Strictly >= 90s runner offline threshold
  assert.equal(
    resolveStaleRunnerThresholdMs({ env: { HANDOFF_STALE_RUNNER_SECONDS: '30' } }),
    90_000
  );
  assert.equal(resolveStaleRunnerThresholdMs({ staleRunnerSeconds: 0 }), 90_000);
  assert.equal(resolveStaleRunnerThresholdMs({ staleRunnerSeconds: -15 }), 90_000);
  assert.equal(resolveStaleRunnerThresholdMs({ staleRunnerSeconds: 90 }), 90_000);
  // Invalid values fall back to default 180s
  assert.equal(
    resolveStaleRunnerThresholdMs({ env: { HANDOFF_STALE_RUNNER_SECONDS: 'not-a-number' } }),
    180_000
  );
});

test('MemoryDbStore.listStaleRunnerSessions filters strictly to top-level running/waiting_approval sessions on stale runners', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo', slug: 'demo', default_branch: 'v2' });
  const item = await store.createItem({
    project: 'demo',
    type: 'feature',
    title: 'Watchdog boundary test',
  });

  const baseMs = Date.parse('2026-06-01T12:00:00.000Z');
  const staleCutoff = new Date(baseMs - 180_000).toISOString(); // 11:57:00Z

  await store.upsertRunnerHeartbeat({ id: 'dead-runner', name: 'Dead VPS', status: 'online' });
  await store.upsertRunnerHeartbeat({ id: 'boundary-runner', name: 'Boundary VPS', status: 'online' });
  await store.upsertRunnerHeartbeat({ id: 'healthy-runner', name: 'Healthy VPS', status: 'online' });

  store.runners.get('dead-runner').last_heartbeat_at = new Date(baseMs - 240_000).toISOString(); // 11:56:00Z (stale)
  store.runners.get('boundary-runner').last_heartbeat_at = staleCutoff; // exact boundary -> NOT strictly < cutoff
  store.runners.get('healthy-runner').last_heartbeat_at = new Date(baseMs - 30_000).toISOString(); // 11:59:30Z

  const mkSession = (overrides) => {
    const id = overrides.id;
    const rec = {
      id,
      item_id: item.id,
      project: 'demo',
      parent_session_id: null,
      runner_id: 'dead-runner',
      status: 'running',
      cancel_requested: false,
      metadata: {},
      started_at: new Date(baseMs - 300_000).toISOString(),
      created_at: new Date(baseMs - 300_000).toISOString(),
      updated_at: new Date(baseMs - 300_000).toISOString(),
      ...overrides,
    };
    store.sessions.set(id, rec);
    return rec;
  };

  // Eligible: running + waiting_approval on dead-runner (second started earlier to verify ASC sort)
  mkSession({
    id: 'sess-running-later',
    status: 'running',
    started_at: new Date(baseMs - 250_000).toISOString(),
  });
  mkSession({
    id: 'sess-waiting-earlier',
    status: 'waiting_approval',
    started_at: new Date(baseMs - 400_000).toISOString(),
  });

  // Excluded cases
  mkSession({ id: 'sess-queued', status: 'queued' });
  mkSession({ id: 'sess-completed', status: 'completed' });
  mkSession({ id: 'sess-failed', status: 'failed' });
  mkSession({ id: 'sess-cancelled', status: 'cancelled' });
  mkSession({ id: 'sess-child', status: 'running', parent_session_id: 'sess-running-later' });
  mkSession({ id: 'sess-unassigned', status: 'running', runner_id: null });
  mkSession({ id: 'sess-boundary', status: 'running', runner_id: 'boundary-runner' });
  mkSession({ id: 'sess-healthy', status: 'running', runner_id: 'healthy-runner' });

  const stale = await store.listStaleRunnerSessions({ staleBefore: staleCutoff });
  assert.deepEqual(
    stale.map((s) => s.id),
    ['sess-waiting-earlier', 'sess-running-later']
  );
  assert.equal(stale[0].runner_name, 'Dead VPS');
  assert.equal(stale[0].runner_last_heartbeat_at, new Date(baseMs - 240_000).toISOString());

  // Invalid cutoff returns empty list safely
  assert.deepEqual(await store.listStaleRunnerSessions({ staleBefore: 'invalid-date' }), []);
  assert.deepEqual(await store.listStaleRunnerSessions({}), []);
});

test('DbStore.listStaleRunnerSessions issues the expected PostgreSQL join & filter query', async () => {
  const queries = [];
  const hbDate = new Date('2026-06-01T11:55:00.000Z');
  const fakePool = {
    async query(sql, params) {
      queries.push({ sql, params });
      return {
        rows: [
          {
            id: 'sess-pg-1',
            item_id: 'FEAT-087',
            project_slug: 'handoff',
            parent_session_id: null,
            runner_id: 'vps-dead',
            status: 'running',
            cancel_requested: false,
            metadata: {},
            started_at: hbDate,
            created_at: hbDate,
            updated_at: hbDate,
            runner_last_heartbeat_at: hbDate,
            runner_name: 'Dead VPS',
          },
        ],
      };
    },
  };
  const dbStore = new DbStore(fakePool);
  const cutoff = '2026-06-01T11:57:00.000Z';
  const rows = await dbStore.listStaleRunnerSessions({ staleBefore: cutoff, limit: 25 });

  assert.equal(queries.length, 1);
  assert.match(queries[0].sql, /INNER JOIN runners r ON r\.id = s\.runner_id/i);
  assert.match(queries[0].sql, /s\.parent_session_id IS NULL/i);
  assert.match(queries[0].sql, /s\.status IN \('running', 'waiting_approval'\)/i);
  assert.match(queries[0].sql, /r\.last_heartbeat_at < \$1::timestamptz/i);
  assert.deepEqual(queries[0].params, [cutoff, 25]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'sess-pg-1');
  assert.equal(rows[0].runner_last_heartbeat_at, hbDate.toISOString());
  assert.equal(rows[0].runner_name, 'Dead VPS');

  // Invalid cutoff skips querying Postgres entirely
  assert.deepEqual(await dbStore.listStaleRunnerSessions({ staleBefore: '' }), []);
  assert.equal(queries.length, 1);
});

test('reconcileStaleRunnerSessions closes stuck running/waiting sessions, honors cancel_requested, handles alreadyFinal, wakes waiters, and emits all 4 SSE events', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Handoff', slug: 'handoff', default_branch: 'v2' });
  const itemA = await store.createItem({ project: 'handoff', type: 'feature', title: 'Stuck running' });
  const itemB = await store.createItem({ project: 'handoff', type: 'feature', title: 'Stuck cancelled' });
  const itemC = await store.createItem({ project: 'handoff', type: 'feature', title: 'Healthy session' });

  const nowMs = Date.parse('2026-06-01T12:00:00.000Z');
  await store.upsertRunnerHeartbeat({ id: 'dead-1', name: 'Dead Runner', status: 'online' });
  await store.upsertRunnerHeartbeat({ id: 'live-1', name: 'Live Runner', status: 'online' });
  store.runners.get('dead-1').last_heartbeat_at = new Date(nowMs - 240_000).toISOString();
  store.runners.get('live-1').last_heartbeat_at = new Date(nowMs - 10_000).toISOString();

  const sRun = (await store.enqueueSession({ itemId: itemA.id, action: 'work', message: 'do work' })).session;
  sRun.status = 'running';
  sRun.runner_id = 'dead-1';
  sRun.started_at = new Date(nowMs - 300_000).toISOString();

  const sWaitCancel = (await store.enqueueSession({ itemId: itemB.id, action: 'work', message: 'cancel me' })).session;
  sWaitCancel.status = 'waiting_approval';
  sWaitCancel.runner_id = 'dead-1';
  sWaitCancel.cancel_requested = true;
  sWaitCancel.started_at = new Date(nowMs - 290_000).toISOString();

  const sHealthy = (await store.enqueueSession({ itemId: itemC.id, action: 'work', message: 'healthy' })).session;
  sHealthy.status = 'running';
  sHealthy.runner_id = 'live-1';
  sHealthy.started_at = new Date(nowMs - 300_000).toISOString();

  const sQueued = (await store.enqueueSession({ itemId: itemC.id, action: 'work', message: 'queued' })).session;
  sQueued.status = 'queued';
  sQueued.runner_id = 'dead-1';

  const hub = createEventRecorderHub();
  const permWakes = [];
  const sessWakes = [];

  const res = await reconcileStaleRunnerSessions({
    store,
    hub,
    notifyPermissionWaiters: (propId, sid) => permWakes.push([propId, sid]),
    notifySessionWaiters: (sid) => sessWakes.push(sid),
    staleThresholdMs: 180_000,
    nowFn: () => nowMs,
    logger: { log() {}, error() {} },
  });

  assert.deepEqual(res, { scanned: 2, reconciled: 2, skipped: 0, errors: 0 });

  // Verify final states & metadata
  const closedRun = await store.getSession(sRun.id);
  assert.equal(closedRun.status, 'failed');
  assert.equal(closedRun.exit_code, 1);
  assert.equal(closedRun.metadata.orphan_reconciled, true);
  assert.equal(closedRun.metadata.stale_runner, true);
  assert.equal(closedRun.metadata.stale_runner_id, 'dead-1');

  const closedCancel = await store.getSession(sWaitCancel.id);
  assert.equal(closedCancel.status, 'cancelled');
  assert.equal(closedCancel.exit_code, 0);
  assert.equal(closedCancel.metadata.orphan_reconciled, true);
  assert.equal(closedCancel.metadata.stale_runner, true);

  // Untouched: healthy runner & queued session
  assert.equal((await store.getSession(sHealthy.id)).status, 'running');
  assert.equal((await store.getSession(sQueued.id)).status, 'queued');

  // Waiters woken for both reconciled sessions
  assert.deepEqual(permWakes, [
    [null, sRun.id],
    [null, sWaitCancel.id],
  ]);
  assert.deepEqual(sessWakes, [sRun.id, sWaitCancel.id]);

  // System messages recorded with orphan_reconciled + stale_runner metadata
  const msgsA = await store.listMessages(itemA.id);
  const sysMsgA = msgsA.find((m) => m.sender_type === 'system' && m.metadata?.stale_runner === true);
  assert.ok(sysMsgA);
  assert.equal(sysMsgA.metadata.orphan_reconciled, true);
  assert.equal(sysMsgA.metadata.status, 'failed');

  // All 4 SSE events emitted for each reconciled session (8 total)
  for (const [itemObj, sessObj] of [
    [itemA, sRun],
    [itemB, sWaitCancel],
  ]) {
    assert.ok(
      hub.events.some((e) => e.scope === 'item' && e.itemId === itemObj.id && e.event === 'message')
    );
    assert.ok(
      hub.events.some(
        (e) =>
          e.scope === 'item' &&
          e.itemId === itemObj.id &&
          e.event === 'session_update' &&
          e.data?.session?.id === sessObj.id
      )
    );
    assert.ok(
      hub.events.some(
        (e) => e.scope === 'global' && e.event === 'item_updated' && e.data?.itemId === itemObj.id
      )
    );
    assert.ok(
      hub.events.some(
        (e) =>
          e.scope === 'global' &&
          e.event === 'runner_updated' &&
          e.data?.runnerId === 'dead-1' &&
          e.data?.sessionId === sessObj.id &&
          e.data?.reason === 'stale_runner_watchdog'
      )
    );
  }

  // Idempotency: if a store returns alreadyFinal, skip messages/waiters/SSE
  const eventsBefore = hub.events.length;
  const alreadyFinalStore = {
    listStaleRunnerSessions: async () => [
      { id: sRun.id, item_id: itemA.id, runner_id: 'dead-1', status: 'running', parent_session_id: null },
      { id: 'queued-bogus', item_id: itemA.id, runner_id: 'dead-1', status: 'queued', parent_session_id: null },
    ],
    completeSession: async () => ({ id: sRun.id, status: 'failed', alreadyFinal: true }),
    addMessage: async () => {
      throw new Error('addMessage must not be called for alreadyFinal sessions');
    },
  };
  const res2 = await reconcileStaleRunnerSessions({
    store: alreadyFinalStore,
    hub,
    notifyPermissionWaiters: () => {
      throw new Error('notifyPermissionWaiters must not be called for alreadyFinal sessions');
    },
    notifySessionWaiters: () => {
      throw new Error('notifySessionWaiters must not be called for alreadyFinal sessions');
    },
    staleThresholdMs: 180_000,
    nowFn: () => nowMs,
    logger: { log() {}, error() {} },
  });
  assert.deepEqual(res2, { scanned: 2, reconciled: 0, skipped: 2, errors: 0 });
  assert.equal(hub.events.length, eventsBefore);
});

test('reconcileStaleRunnerSessions isolates per-session errors so sibling stale sessions still recover', async () => {
  const completed = [];
  const mockStore = {
    listStaleRunnerSessions: async () => [
      { id: 's-fail', item_id: 'FEAT-1', runner_id: 'r-dead', status: 'running', parent_session_id: null },
      { id: 's-ok', item_id: 'FEAT-2', runner_id: 'r-dead', status: 'running', parent_session_id: null },
    ],
    completeSession: async (id, opts) => {
      if (id === 's-fail') throw new Error('simulated DB error');
      completed.push(id);
      return { id, status: opts.status };
    },
    addMessage: async (msg) => ({ id: 1, ...msg }),
  };

  const res = await reconcileStaleRunnerSessions({
    store: mockStore,
    hub: createEventRecorderHub(),
    staleThresholdMs: 180_000,
    nowFn: () => Date.parse('2026-06-01T12:00:00.000Z'),
    logger: { log() {}, error() {} },
  });
  assert.deepEqual(res, { scanned: 2, reconciled: 1, skipped: 0, errors: 1 });
  assert.deepEqual(completed, ['s-ok']);
});

test('createAppServer reuses runnerLivenessTimer with single-flight guard and cleanly clears handle on server.close()', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Handoff', slug: 'handoff', default_branch: 'v2' });
  const item = await store.createItem({ project: 'handoff', type: 'feature', title: 'Silent death E2E' });

  let virtualNow = Date.parse('2026-06-01T12:00:00.000Z');
  await store.upsertRunnerHeartbeat({ id: 'silent-vps', name: 'Silent VPS', status: 'online' });
  store.runners.get('silent-vps').last_heartbeat_at = new Date(virtualNow - 240_000).toISOString();

  const sStuck = (await store.enqueueSession({ itemId: item.id, action: 'work', message: 'stuck' })).session;
  sStuck.status = 'running';
  sStuck.runner_id = 'silent-vps';
  sStuck.started_at = new Date(virtualNow - 250_000).toISOString();

  // Wrap listStaleRunnerSessions to verify single-flight non-overlap
  let activeCalls = 0;
  let maxConcurrentCalls = 0;
  let totalCalls = 0;
  const origListStale = store.listStaleRunnerSessions.bind(store);
  store.listStaleRunnerSessions = async (args) => {
    totalCalls += 1;
    activeCalls += 1;
    maxConcurrentCalls = Math.max(maxConcurrentCalls, activeCalls);
    await new Promise((r) => setTimeout(r, 80));
    try {
      return await origListStale(args);
    } finally {
      activeCalls -= 1;
    }
  };

  const sseHub = new SseHub();
  const capturedEvents = [];
  const origEmitGlobal = sseHub.emitGlobal.bind(sseHub);
  sseHub.emitGlobal = (event, data) => {
    capturedEvents.push({ event, data });
    return origEmitGlobal(event, data);
  };

  const server = createAppServer({
    store,
    sseHub,
    customConfig: { runnerToken: 'watchdog-test-token', auth: { password: '', passwordHash: '' } },
    runnerLivenessIntervalMs: 50,
    staleRunnerSeconds: 180,
    nowFn: () => virtualNow,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    // Wait until the shared runnerLivenessTimer reconciles the stale session
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const curr = await store.getSession(sStuck.id);
      if (curr.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 25));
    }

    const reconciled = await store.getSession(sStuck.id);
    assert.equal(reconciled.status, 'failed');
    assert.equal(reconciled.metadata.orphan_reconciled, true);
    assert.equal(reconciled.metadata.stale_runner, true);
    assert.equal(maxConcurrentCalls, 1, 'runnerLivenessTimer ticks must stay single-flight');
    assert.ok(
      capturedEvents.some(
        (e) =>
          e.event === 'runner_updated' &&
          e.data?.reason === 'stale_runner_watchdog' &&
          e.data?.sessionId === sStuck.id
      )
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // After server.close(), no further ticks should execute
  const callsAfterClose = totalCalls;
  await new Promise((r) => setTimeout(r, 140));
  assert.equal(totalCalls, callsAfterClose, 'runnerLivenessTimer must be cleared on server.close()');
});

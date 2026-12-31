import test from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveStaleRunnerThresholdMs,
  reconcileStaleRunnerSessions,
} from '../src/core/session-watchdog.js';
import { maybeRequeueOrphanedReadOnlySession } from '../src/core/orphan-recovery.js';
import { hashPassword } from '../src/core/auth.js';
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

test('FEAT-089: DbStore._enqueueSessionWithClient and MemoryDbStore.enqueueSession honor skipUserMessage and skipSupersede in parity', async () => {
  // 1. MemoryDbStore parity
  const memStore = new MemoryDbStore();
  await memStore.createProject({ name: 'Handoff', slug: 'handoff', default_branch: 'v2' });
  const agentItem = await memStore.ensureProjectAgent('handoff');
  const { proposal: pendingProp } = await memStore.createProposal({
    mode: 'plan',
    itemId: agentItem.id,
    author: 'agent',
    summary: 'Pending advisor proposal',
    payload: { plan: 'Proposed architecture plan' },
  });

  const msgsBefore = (await memStore.listMessages(agentItem.id)).length;
  const skippedRes = await memStore.enqueueSession({
    itemId: agentItem.id,
    action: 'message',
    message: 'Analyze architecture trade-offs',
    harness: 'codex',
    model: 'gpt-5.4',
    reasoningEffort: 'high',
    mode: 'auto',
    targetRunnerId: 'vps-alpha',
    sandbox: true,
    skipUserMessage: true,
    skipSupersede: true,
    metadata: { orphan_requeue_count: 1 },
  });
  assert.equal(skippedRes.message, null);
  assert.deepEqual(skippedRes.supersededProposals, []);
  assert.equal((await memStore.listMessages(agentItem.id)).length, msgsBefore);
  assert.equal((await memStore.getProposal(pendingProp.id)).status, 'pending');
  assert.equal(skippedRes.session.user_message, 'Analyze architecture trade-offs');
  assert.equal(skippedRes.session.model, 'gpt-5.4');
  assert.equal(skippedRes.session.reasoning_effort, 'high');
  assert.equal(skippedRes.session.target_runner_id, 'vps-alpha');
  assert.equal(skippedRes.session.sandbox, true);

  // Default behavior (without skip flags) still inserts user message and supersedes proposal
  const normalRes = await memStore.enqueueSession({
    itemId: agentItem.id,
    action: 'message',
    message: 'Follow-up user message',
    sandbox: true,
  });
  assert.ok(normalRes.message);
  assert.equal(normalRes.message.sender_type, 'user');
  assert.equal(normalRes.supersededProposals.length, 1);
  const supersededProp = await memStore.getProposal(pendingProp.id);
  assert.equal(supersededProp.status, 'rejected');
  assert.equal(supersededProp.payload?.resolution?.outcome, 'superseded');

  // 2. DbStore._enqueueSessionWithClient parity via mock PG client
  const queries = [];
  const fakeItemRow = {
    id: 'AGENT-HANDOFF',
    project_slug: 'handoff',
    type: 'agent',
    title: 'Project Agent',
    description: '',
    status: 'open',
    priority: 'medium',
    code_branch: '',
    code_pr: '',
    chat_id: '',
    chat_harness: '',
    chat_pref_harness: '',
    chat_model: '',
    chat_effort: '',
    created_at: new Date(),
    updated_at: new Date(),
  };
  const fakeClient = {
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (/SELECT \* FROM items WHERE LOWER\(id\)/i.test(sql)) {
        return { rows: [fakeItemRow] };
      }
      if (/SELECT default_harness/i.test(sql)) {
        return { rows: [{ default_harness: 'agy', default_model: '', preferred_runner_id: '' }] };
      }
      if (/FROM app_settings/i.test(sql)) {
        return { rows: [] };
      }
      if (/INSERT INTO agent_sessions/i.test(sql)) {
        return {
          rows: [
            {
              id: params[0],
              item_id: params[1],
              project_slug: params[2],
              harness: params[3],
              external_session_id: params[4],
              agy_conversation_id: params[5],
              role: 'coordinator',
              model: params[6],
              action: params[7],
              user_message: params[8],
              mode: params[9],
              sandbox: params[10],
              status: 'queued',
              metadata: JSON.parse(params[11]),
              target_runner_id: params[12],
              reasoning_effort: params[13],
              cancel_requested: false,
              created_at: new Date(),
              updated_at: new Date(),
            },
          ],
        };
      }
      if (/SELECT \* FROM items WHERE id = \$1/i.test(sql)) {
        return { rows: [fakeItemRow] };
      }
      return { rows: [] };
    },
  };

  const dbStore = new DbStore({ query: fakeClient.query });
  let supersedeCalled = false;
  dbStore._supersedeStaleProposalsWithClient = async () => {
    supersedeCalled = true;
    return [];
  };
  let addMessageCalled = false;
  dbStore.addMessage = async () => {
    addMessageCalled = true;
    return { id: 1 };
  };
  dbStore.getItem = async () => ({ id: 'AGENT-HANDOFF', project: 'handoff', type: 'agent' });

  const dbRes = await dbStore._enqueueSessionWithClient(fakeClient, {
    itemId: 'AGENT-HANDOFF',
    action: 'message',
    message: 'Check logs read-only',
    harness: 'codex',
    model: 'gpt-5.4',
    reasoningEffort: 'medium',
    mode: 'auto',
    targetRunnerId: 'vps-beta',
    sandbox: true,
    skipUserMessage: true,
    skipSupersede: true,
    metadata: { orphan_requeue_count: 1 },
  });

  assert.equal(supersedeCalled, false, 'skipSupersede must bypass _supersedeStaleProposalsWithClient');
  assert.equal(addMessageCalled, false, 'skipUserMessage must bypass addMessage');
  assert.equal(dbRes.message, null);
  assert.deepEqual(dbRes.supersededProposals, []);
  assert.equal(dbRes.session.user_message, 'Check logs read-only');
  assert.equal(dbRes.session.model, 'gpt-5.4');
  assert.equal(dbRes.session.reasoning_effort, 'medium');
  assert.equal(dbRes.session.target_runner_id, 'vps-beta');
  assert.equal(dbRes.session.sandbox, true);
  assert.equal(
    queries.some((q) => /INSERT INTO messages/i.test(q.sql)),
    false,
    'skipUserMessage must not insert a duplicate message row'
  );
});

test('FEAT-089: maybeRequeueOrphanedReadOnlySession enforces all fail-closed eligibility guards and error isolation', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Handoff', slug: 'handoff', default_branch: 'v2' });
  const item = await store.createItem({ project: 'handoff', type: 'feature', title: 'Guard matrix' });

  const baseSession = {
    id: 'orig-session-1',
    item_id: item.id,
    parent_session_id: null,
    runner_id: 'vps-1',
    target_runner_id: 'vps-1',
    harness: 'codex',
    model: 'gpt-5.4',
    reasoning_effort: 'high',
    action: 'plan',
    user_message: 'Draft implementation plan',
    mode: 'auto',
    sandbox: true,
    cancel_requested: false,
    metadata: { custom_tag: 'keep-me' },
  };

  // Disabled feature
  assert.deepEqual(
    await maybeRequeueOrphanedReadOnlySession({
      store,
      session: baseSession,
      enabled: false,
      logger: { error() {} },
    }),
    { requeued: false, reason: 'disabled' }
  );

  // All ineligible session shapes
  const excludedCases = [
    ['work action', { action: 'work', sandbox: true }, 'action_not_read_only'],
    ['orchestrate action', { action: 'orchestrate', sandbox: true }, 'action_not_read_only'],
    ['merge action', { action: 'merge', sandbox: true }, 'action_not_read_only'],
    ['sandbox false on plan', { action: 'plan', sandbox: false }, 'not_sandboxed'],
    ['sandbox false on message', { action: 'message', sandbox: false }, 'not_sandboxed'],
    ['child session', { parent_session_id: 'parent-1' }, 'child_session'],
    ['cancel_requested', { cancel_requested: true }, 'cancel_requested'],
    ['ephemeral ask', { metadata: { ephemeral: true } }, 'ephemeral_ask'],
    ['bus_kind agent_ask', { metadata: { bus_kind: 'agent_ask' } }, 'bus_session'],
    ['bus_kind agent_delegate', { metadata: { bus_kind: 'agent_delegate' } }, 'bus_session'],
    ['failure triage', { metadata: { is_failure_triage: true } }, 'failure_triage'],
    ['qa_mode bug-hunt', { metadata: { qa_mode: 'bug-hunt' } }, 'qa_bug_hunt'],
    ['qaMode bug-hunt', { metadata: { qaMode: 'BUG-HUNT' } }, 'qa_bug_hunt'],
    ['retry count 1', { metadata: { orphan_requeue_count: 1 } }, 'retry_budget_exhausted'],
    ['retry count 2', { metadata: { orphan_requeue_count: '2' } }, 'retry_budget_exhausted'],
    ['retry count negative', { metadata: { orphan_requeue_count: -1 } }, 'retry_budget_exhausted'],
    ['retry count NaN', { metadata: { orphan_requeue_count: 'NaN' } }, 'retry_budget_exhausted'],
    ['retry count boolean', { metadata: { orphan_requeue_count: true } }, 'retry_budget_exhausted'],
  ];

  for (const [label, overrides, expectedReason] of excludedCases) {
    const res = await maybeRequeueOrphanedReadOnlySession({
      store,
      session: { ...baseSession, ...overrides },
      enabled: true,
      logger: { error() {} },
    });
    assert.equal(res.requeued, false, `${label} must not be requeued`);
    assert.equal(res.reason, expectedReason, `${label} expected reason ${expectedReason}`);
  }
  assert.equal((await store.listSessions({ itemId: item.id })).length, 0);

  // Newer active session blocks auto-resume across queued, running, waiting_approval
  for (const activeStatus of ['queued', 'running', 'waiting_approval']) {
    const active = (
      await store.enqueueSession({ itemId: item.id, action: 'plan', sandbox: true, message: 'active' })
    ).session;
    active.status = activeStatus;

    const blocked = await maybeRequeueOrphanedReadOnlySession({
      store,
      session: baseSession,
      enabled: true,
      logger: { error() {} },
    });
    assert.equal(blocked.requeued, false, `active ${activeStatus} session must block auto-resume`);
    assert.equal(blocked.reason, 'active_session_exists');

    // Clean up active session before next iteration
    active.status = 'completed';
  }

  // Error isolation: throwing store never rejects
  const errors = [];
  const brokenStore = {
    listSessions: async () => [],
    enqueueSession: async () => {
      throw new Error('simulated enqueue failure');
    },
  };
  const errRes = await maybeRequeueOrphanedReadOnlySession({
    store: brokenStore,
    session: baseSession,
    enabled: true,
    logger: { error: (msg) => errors.push(msg) },
  });
  assert.equal(errRes.requeued, false);
  assert.equal(errRes.reason, 'error');
  assert.equal(errors.length, 1);
});

test('FEAT-089: reconcileStaleRunnerSessions auto-resumes read-only plan & advisor turns at most once, preserves pending proposals & fields, and skips writable sessions', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Handoff', slug: 'handoff', default_branch: 'v2' });
  const planItem = await store.createItem({ project: 'handoff', type: 'feature', title: 'Read-only plan' });
  const workItem = await store.createItem({ project: 'handoff', type: 'feature', title: 'Writable work' });
  const agentItem = await store.ensureProjectAgent('handoff');

  const { proposal: pendingProp } = await store.createProposal({
    mode: 'plan',
    itemId: agentItem.id,
    author: 'agent',
    summary: 'Keep this proposal intact',
    payload: { plan: 'Proposed follow-up plan' },
  });

  const nowMs = Date.parse('2026-06-01T12:00:00.000Z');
  await store.upsertRunnerHeartbeat({ id: 'dead-vps', name: 'Dead VPS', status: 'online' });
  store.runners.get('dead-vps').last_heartbeat_at = new Date(nowMs - 240_000).toISOString();

  // 1. Eligible read-only plan session
  const sPlan = (
    await store.enqueueSession({
      itemId: planItem.id,
      action: 'plan',
      message: 'Research orphan recovery architecture',
      harness: 'codex',
      model: 'gpt-5.4',
      reasoningEffort: 'high',
      mode: 'plan',
      targetRunnerId: 'dead-vps',
      sandbox: true,
      metadata: { custom_context: 'preserve-me', quota_alert: 'drop-me' },
    })
  ).session;
  sPlan.status = 'running';
  sPlan.runner_id = 'dead-vps';
  sPlan.started_at = new Date(nowMs - 300_000).toISOString();

  // 2. Eligible read-only Advisor message session (sandbox: true) with pending proposal preserved
  const sAdvisor = (
    await store.enqueueSession({
      itemId: agentItem.id,
      action: 'message',
      message: 'Summarize open blockers without editing files',
      harness: 'claude',
      model: 'claude-sonnet-4-6',
      reasoningEffort: 'medium',
      mode: 'auto',
      targetRunnerId: 'dead-vps',
      sandbox: true,
      skipSupersede: true,
    })
  ).session;
  sAdvisor.status = 'running';
  sAdvisor.runner_id = 'dead-vps';
  sAdvisor.started_at = new Date(nowMs - 290_000).toISOString();

  // 3. Ineligible writable work session
  const sWork = (
    await store.enqueueSession({
      itemId: workItem.id,
      action: 'work',
      message: 'Implement changes',
      sandbox: false,
    })
  ).session;
  sWork.status = 'running';
  sWork.runner_id = 'dead-vps';
  sWork.started_at = new Date(nowMs - 280_000).toISOString();

  const planUserMsgsBefore = (await store.listMessages(planItem.id)).filter(
    (m) => m.sender_type === 'user'
  ).length;
  const advisorUserMsgsBefore = (await store.listMessages(agentItem.id)).filter(
    (m) => m.sender_type === 'user'
  ).length;

  const hub = createEventRecorderHub();
  const res = await reconcileStaleRunnerSessions({
    store,
    hub,
    staleThresholdMs: 180_000,
    orphanAutoResumeEnabled: true,
    nowFn: () => nowMs,
    logger: { log() {}, error() {} },
  });

  assert.deepEqual(res, { scanned: 3, reconciled: 3, skipped: 0, errors: 0 });

  // Original sessions marked failed
  assert.equal((await store.getSession(sPlan.id)).status, 'failed');
  assert.equal((await store.getSession(sAdvisor.id)).status, 'failed');
  assert.equal((await store.getSession(sWork.id)).status, 'failed');

  // Writable work session NOT re-queued
  const workSessions = await store.listSessions({ itemId: workItem.id });
  assert.equal(workSessions.length, 1);

  // Plan session re-queued ONCE with exact parameters & preserved safe metadata
  const planSessions = await store.listSessions({ itemId: planItem.id });
  assert.equal(planSessions.length, 2);
  const resumedPlan = planSessions.find((s) => s.id !== sPlan.id);
  assert.equal(resumedPlan.status, 'queued');
  assert.equal(resumedPlan.action, 'plan');
  assert.equal(resumedPlan.sandbox, true);
  assert.equal(resumedPlan.user_message, 'Research orphan recovery architecture');
  assert.equal(resumedPlan.harness, 'codex');
  assert.equal(resumedPlan.model, 'gpt-5.4');
  assert.equal(resumedPlan.reasoning_effort, 'high');
  assert.equal(resumedPlan.mode, 'plan');
  assert.equal(resumedPlan.target_runner_id, 'dead-vps');
  assert.equal(resumedPlan.metadata.orphan_requeue_count, 1);
  assert.equal(resumedPlan.metadata.resumed_from_session_id, sPlan.id);
  assert.equal(resumedPlan.metadata.orphan_resume_reason, 'stale_runner_watchdog');
  assert.equal(resumedPlan.metadata.custom_context, 'preserve-me');
  assert.equal(resumedPlan.metadata.quota_alert, undefined);
  assert.equal(resumedPlan.metadata.orphan_reconciled, undefined);

  // Advisor session re-queued ONCE with pending proposal preserved
  const advisorSessions = await store.listSessions({ itemId: agentItem.id });
  assert.equal(advisorSessions.length, 2);
  const resumedAdvisor = advisorSessions.find((s) => s.id !== sAdvisor.id);
  assert.equal(resumedAdvisor.status, 'queued');
  assert.equal(resumedAdvisor.action, 'message');
  assert.equal(resumedAdvisor.sandbox, true);
  assert.equal(resumedAdvisor.user_message, 'Summarize open blockers without editing files');
  assert.equal(resumedAdvisor.harness, 'claude');
  assert.equal(resumedAdvisor.model, 'claude-sonnet-4-6');
  assert.equal(resumedAdvisor.reasoning_effort, 'medium');
  assert.equal(resumedAdvisor.target_runner_id, 'dead-vps');
  assert.equal(resumedAdvisor.metadata.orphan_requeue_count, 1);
  assert.equal(resumedAdvisor.metadata.resumed_from_session_id, sAdvisor.id);
  assert.equal(
    (await store.getProposal(pendingProp.id)).status,
    'pending',
    'Auto-resuming Advisor turn must never supersede pending proposals'
  );

  // Zero duplicate user bubbles; exactly one system resume notice per resumed session
  assert.equal(
    (await store.listMessages(planItem.id)).filter((m) => m.sender_type === 'user').length,
    planUserMsgsBefore
  );
  assert.equal(
    (await store.listMessages(agentItem.id)).filter((m) => m.sender_type === 'user').length,
    advisorUserMsgsBefore
  );
  const planResumeNotices = (await store.listMessages(planItem.id)).filter(
    (m) => m.sender_type === 'system' && m.metadata?.orphan_auto_resumed === true
  );
  assert.equal(planResumeNotices.length, 1);
  assert.equal(planResumeNotices[0].metadata.resumed_from_session_id, sPlan.id);

  // All 4 SSE events emitted for resumed session
  assert.ok(
    hub.events.some(
      (e) =>
        e.scope === 'item' &&
        e.itemId === planItem.id &&
        e.event === 'message' &&
        e.data?.message?.metadata?.orphan_auto_resumed === true
    )
  );
  assert.ok(
    hub.events.some(
      (e) =>
        e.scope === 'item' &&
        e.itemId === planItem.id &&
        e.event === 'session_update' &&
        e.data?.session?.id === resumedPlan.id
    )
  );
  assert.ok(
    hub.events.some(
      (e) => e.scope === 'global' && e.event === 'item_updated' && e.data?.itemId === planItem.id
    )
  );
  assert.ok(
    hub.events.some(
      (e) =>
        e.scope === 'global' &&
        e.event === 'runner_updated' &&
        e.data?.reason === 'orphan_auto_resumed' &&
        e.data?.sessionId === resumedPlan.id &&
        e.data?.resumedFromSessionId === sPlan.id
    )
  );

  // Bounded Max 1: if resumedPlan is orphaned again on a dead runner, it is NOT re-queued a second time
  resumedPlan.status = 'running';
  resumedPlan.runner_id = 'dead-vps';
  resumedPlan.started_at = new Date(nowMs - 200_000).toISOString();
  const resSecond = await reconcileStaleRunnerSessions({
    store,
    hub,
    staleThresholdMs: 180_000,
    orphanAutoResumeEnabled: true,
    nowFn: () => nowMs,
    logger: { log() {}, error() {} },
  });
  assert.deepEqual(resSecond, { scanned: 1, reconciled: 1, skipped: 0, errors: 0 });
  assert.equal((await store.getSession(resumedPlan.id)).status, 'failed');
  assert.equal(
    (await store.listSessions({ itemId: planItem.id })).length,
    2,
    'Already-retried session (orphan_requeue_count === 1) must never be auto-requeued a second time'
  );
});

test('FEAT-089: heartbeat bootChanged E2E auto-resumes read-only sessions in standard profile, respects hardened kill-switch, and keeps non-bootChanged orphans close-only', async () => {
  const runnerToken = 'r'.repeat(40);
  const sessionSecret = 's'.repeat(40);

  async function runHeartbeatScenario({ profile, features }) {
    const store = new MemoryDbStore();
    await store.createProject({ name: 'Handoff', slug: 'handoff', default_branch: 'v2' });
    const planItem = await store.createItem({ project: 'handoff', type: 'feature', title: 'Restart plan' });
    const workItem = await store.createItem({ project: 'handoff', type: 'feature', title: 'Restart work' });
    const staleAgeItem = await store.createItem({
      project: 'handoff',
      type: 'feature',
      title: 'Non-bootChanged stale age',
    });

    const customConfig =
      profile === 'hardened'
        ? {
            profile: 'hardened',
            ...(features ? { features } : {}),
            runnerToken,
            auth: {
              username: 'admin',
              passwordHash: hashPassword('StrongHardenedPass!2026'),
              sessionSecret,
            },
          }
        : {
            profile: 'standard',
            ...(features ? { features } : {}),
            runnerToken,
            auth: { password: '', passwordHash: '' },
          };

    const server = createAppServer({
      store,
      customConfig,
      runnerLivenessIntervalMs: 0,
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const headers = {
      Authorization: `Bearer ${runnerToken}`,
      'Content-Type': 'application/json',
    };

    try {
      // Initial heartbeat with boot-1
      const hb1 = await fetch(`${baseUrl}/api/runner/heartbeat`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          id: 'runner-restart-1',
          name: 'Restart Runner',
          hostname: 'vps-1',
          capabilities: { bootId: 'boot-1', projects: ['handoff'] },
          activeSessionIds: [],
        }),
      });
      assert.equal(hb1.status, 200);

      // Enqueue and mark running: read-only plan + writable work + non-bootChanged age>60s plan
      const sPlan = (
        await store.enqueueSession({
          itemId: planItem.id,
          action: 'plan',
          message: 'Inspect bootChanged recovery',
          harness: 'codex',
          model: 'gpt-5.4',
          reasoningEffort: 'high',
          mode: 'plan',
          targetRunnerId: 'runner-restart-1',
          sandbox: true,
        })
      ).session;
      sPlan.status = 'running';
      sPlan.runner_id = 'runner-restart-1';
      sPlan.started_at = new Date().toISOString();

      const sWork = (
        await store.enqueueSession({
          itemId: workItem.id,
          action: 'work',
          message: 'Write code',
          sandbox: false,
        })
      ).session;
      sWork.status = 'running';
      sWork.runner_id = 'runner-restart-1';
      sWork.started_at = new Date().toISOString();

      const sAgeOnly = (
        await store.enqueueSession({
          itemId: staleAgeItem.id,
          action: 'plan',
          message: 'Non-bootChanged orphan',
          sandbox: true,
        })
      ).session;
      sAgeOnly.status = 'running';
      sAgeOnly.runner_id = 'runner-restart-1';
      sAgeOnly.started_at = new Date(Date.now() - 120_000).toISOString();

      // Same boot-1 heartbeat where sPlan & sWork are active, but sAgeOnly is missing -> age>60s close-only
      const hbSameBoot = await fetch(`${baseUrl}/api/runner/heartbeat`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          id: 'runner-restart-1',
          name: 'Restart Runner',
          hostname: 'vps-1',
          capabilities: { bootId: 'boot-1', projects: ['handoff'] },
          activeSessionIds: [sPlan.id, sWork.id],
        }),
      });
      assert.equal(hbSameBoot.status, 200);
      assert.equal((await store.getSession(sAgeOnly.id)).status, 'failed');
      assert.equal(
        (await store.listSessions({ itemId: staleAgeItem.id })).length,
        1,
        'Non-bootChanged age>60s orphan must remain close-only'
      );

      // Runner restarts with boot-2 and empty activeSessionIds
      const hbRestart = await fetch(`${baseUrl}/api/runner/heartbeat`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          id: 'runner-restart-1',
          name: 'Restart Runner',
          hostname: 'vps-1',
          capabilities: { bootId: 'boot-2', projects: ['handoff'] },
          activeSessionIds: [],
        }),
      });
      assert.equal(hbRestart.status, 200);

      const planSessions = await store.listSessions({ itemId: planItem.id });
      const workSessions = await store.listSessions({ itemId: workItem.id });
      const planMessages = await store.listMessages(planItem.id);
      return { sPlan, sWork, planSessions, workSessions, planMessages };
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  // Standard profile: read-only plan auto-resumed once, writable work close-only
  const stdOut = await runHeartbeatScenario({ profile: 'standard' });
  assert.equal(stdOut.workSessions.length, 1);
  assert.equal(stdOut.workSessions[0].status, 'failed');
  assert.equal(stdOut.planSessions.length, 2);
  const stdResumed = stdOut.planSessions.find((s) => s.id !== stdOut.sPlan.id);
  assert.equal(stdResumed.status, 'queued');
  assert.equal(stdResumed.user_message, 'Inspect bootChanged recovery');
  assert.equal(stdResumed.model, 'gpt-5.4');
  assert.equal(stdResumed.reasoning_effort, 'high');
  assert.equal(stdResumed.mode, 'plan');
  assert.equal(stdResumed.target_runner_id, 'runner-restart-1');
  assert.equal(stdResumed.metadata.orphan_requeue_count, 1);
  assert.equal(stdResumed.metadata.orphan_resume_reason, 'runner_restart');
  assert.equal(
    stdOut.planMessages.filter((m) => m.sender_type === 'user').length,
    1,
    'Zero duplicate user chat bubbles on bootChanged auto-resume'
  );
  assert.equal(
    stdOut.planMessages.filter(
      (m) => m.sender_type === 'system' && m.metadata?.orphan_auto_resumed === true
    ).length,
    1
  );

  // Hardened profile default: fail-closed (no auto-resume)
  const hardOut = await runHeartbeatScenario({ profile: 'hardened' });
  assert.equal(hardOut.planSessions.length, 1);
  assert.equal(hardOut.planSessions[0].status, 'failed');
  assert.equal(hardOut.workSessions.length, 1);

  // Hardened profile with explicit opt-in override: auto-resume enabled
  const hardOptInOut = await runHeartbeatScenario({
    profile: 'hardened',
    features: { orphanAutoResumeReadOnly: true },
  });
  assert.equal(hardOptInOut.planSessions.length, 2);
  assert.equal(hardOptInOut.workSessions.length, 1);
});

test('FEAT-089: server watchdog timer threads orphanAutoResumeReadOnly from standard vs hardened profile', async () => {
  const runnerToken = 'r'.repeat(40);
  const sessionSecret = 's'.repeat(40);

  async function runWatchdogProfile(profile) {
    const store = new MemoryDbStore();
    await store.createProject({ name: 'Handoff', slug: 'handoff', default_branch: 'v2' });
    const item = await store.createItem({ project: 'handoff', type: 'feature', title: 'Watchdog E2E' });

    const virtualNow = Date.parse('2026-06-01T12:00:00.000Z');
    await store.upsertRunnerHeartbeat({ id: 'silent-vps', name: 'Silent VPS', status: 'online' });
    store.runners.get('silent-vps').last_heartbeat_at = new Date(virtualNow - 240_000).toISOString();

    const sPlan = (
      await store.enqueueSession({
        itemId: item.id,
        action: 'plan',
        message: 'Read-only watchdog check',
        sandbox: true,
      })
    ).session;
    sPlan.status = 'running';
    sPlan.runner_id = 'silent-vps';
    sPlan.started_at = new Date(virtualNow - 250_000).toISOString();

    const customConfig =
      profile === 'hardened'
        ? {
            profile: 'hardened',
            runnerToken,
            auth: {
              username: 'admin',
              passwordHash: hashPassword('StrongWatchdogPass!2026'),
              sessionSecret,
            },
          }
        : {
            profile: 'standard',
            runnerToken,
            auth: { password: '', passwordHash: '' },
          };

    const server = createAppServer({
      store,
      customConfig,
      runnerLivenessIntervalMs: 50,
      staleRunnerSeconds: 180,
      nowFn: () => virtualNow,
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

    try {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        if ((await store.getSession(sPlan.id)).status === 'failed') break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal((await store.getSession(sPlan.id)).status, 'failed');
      return await store.listSessions({ itemId: item.id });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  const stdSessions = await runWatchdogProfile('standard');
  assert.equal(stdSessions.length, 2, 'standard watchdog must auto-resume eligible read-only plan');
  assert.equal(stdSessions.filter((s) => s.status === 'queued').length, 1);

  const hardSessions = await runWatchdogProfile('hardened');
  assert.equal(hardSessions.length, 1, 'hardened watchdog must default orphanAutoResumeReadOnly=false');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DbStore } from '../src/core/db-store.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';
import {
  formatAcpOptionLabel,
  getDispatchButtonLabel,
  isProposalLiveBlocker,
  isProposalStale,
  partitionProposals,
  classifyInboxItemAttention,
  renderProposalActionButtonsHtml,
  formatProposalStatusLabel,
  getProposalCardStatusClass,
  renderApprovalsSectionsHtml,
} from '../public/js/modules/approvals.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('Non-ACP mode=approval Approve & Continue enqueues follow-up turn; Approve Note Only does not', async () => {
  const store = new MemoryDbStore();
  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: '',
  });

  try {
    await store.createProject({ name: 'Handoff', slug: 'handoff' });
    const item = await store.createItem({
      project: 'handoff',
      type: 'feature',
      title: 'Actionable approvals',
      status: 'in_progress',
      body: 'Initial body',
    });

    // 1. Default / Approve & Continue enqueues follow-up session with user note
    const p1Res = await store.createProposal({
      mode: 'approval',
      itemId: item.id,
      title: 'Choose migration strategy',
      summary: 'NEEDS APPROVAL: Option A or Option B?',
      author: 'agent:agy',
      payload: { status: 'in_progress', append_note: 'NEEDS APPROVAL: Option A or Option B?' },
    });

    const approveContRes = await fetch(`${baseUrl}/api/proposals/${p1Res.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        continueAgent: true,
        note: 'Go with Option A and add tests.',
        harness: 'agy',
        model: 'pro',
      }),
    });
    assert.equal(approveContRes.status, 200);
    const approvedCont = await approveContRes.json();
    assert.equal(approvedCont.proposal.status, 'approved');
    assert.equal(approvedCont.proposal.payload.resolution.continued, true);
    assert.ok(approvedCont.followUp, 'followUp session should be enqueued on Approve & Continue');
    assert.equal(approvedCont.followUp.session.action, 'message');
    assert.equal(approvedCont.followUp.session.status, 'queued');
    assert.equal(approvedCont.followUp.session.model, 'pro');
    assert.match(approvedCont.followUp.session.user_message, /Go with Option A and add tests\./);
    assert.equal(
      approvedCont.proposal.payload.resolution.dispatched_session_id,
      approvedCont.followUp.session.id
    );

    const sessionsAfterCont = await store.listSessions({ itemId: item.id });
    assert.equal(sessionsAfterCont.length, 1);

    // 2. Default (continueAgent omitted) on non-ACP mode=approval also continues the agent
    const pDefaultRes = await store.createProposal({
      mode: 'approval',
      itemId: item.id,
      title: 'Confirm branch name',
      summary: 'NEEDS APPROVAL: Use feat/x?',
      author: 'agent:agy',
      payload: { status: 'in_progress' },
    });
    const defaultApprove = await store.approveProposal(pDefaultRes.proposal.id, { author: 'user' });
    assert.ok(defaultApprove.followUp, 'default approveProposal on mode=approval should continue agent');
    assert.equal(defaultApprove.followUp.session.action, 'message');
    assert.match(defaultApprove.followUp.session.user_message, /Please continue\./);

    const sessionsAfterDefault = await store.listSessions({ itemId: item.id });
    assert.equal(sessionsAfterDefault.length, 2);

    // 3. Approve Note Only (continueAgent: false) updates item & records note_only without enqueuing a session
    const pNoteRes = await store.createProposal({
      mode: 'approval',
      itemId: item.id,
      title: 'Record FYI blocker note',
      summary: 'NEEDS APPROVAL: Just save note',
      author: 'agent:agy',
      payload: { status: 'in_progress', append_note: 'Recorded note only' },
    });
    const noteOnlyRes = await fetch(`${baseUrl}/api/proposals/${pNoteRes.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ continueAgent: false, note: 'Saving for later' }),
    });
    assert.equal(noteOnlyRes.status, 200);
    const noteOnly = await noteOnlyRes.json();
    assert.equal(noteOnly.proposal.status, 'approved');
    assert.equal(noteOnly.proposal.payload.resolution.continued, false);
    assert.equal(noteOnly.proposal.payload.resolution.note_only, true);
    assert.equal(noteOnly.followUp, null);

    const sessionsAfterNoteOnly = await store.listSessions({ itemId: item.id });
    assert.equal(sessionsAfterNoteOnly.length, 2, 'Approve Note Only must not enqueue a new session');

    // 4. Clean Dismiss sets outcome=dismissed without breaking rejectProposal
    const pDismissRes = await store.createProposal({
      mode: 'plan',
      itemId: item.id,
      title: 'Old plan',
      summary: 'Old plan summary',
      payload: { append_note: 'Plan text' },
    });
    const dismissRes = await fetch(`${baseUrl}/api/proposals/${pDismissRes.proposal.id}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dismiss: true }),
    });
    assert.equal(dismissRes.status, 200);
    const dismissed = await dismissRes.json();
    assert.equal(dismissed.proposal.status, 'rejected');
    assert.equal(dismissed.proposal.payload.resolution.outcome, 'dismissed');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('Auto-supersede cleans up stale non-ACP plan/approval proposals on close, dispatch, and follow-up message while protecting live ACP permissions', async () => {
  const store = new MemoryDbStore();
  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: '',
  });

  try {
    await store.createProject({ name: 'Handoff', slug: 'handoff' });
    const itemA = await store.createItem({
      project: 'handoff',
      type: 'feature',
      title: 'Item A - Close test',
      status: 'in_progress',
    });
    const itemB = await store.createItem({
      project: 'handoff',
      type: 'feature',
      title: 'Item B - Dispatch & message test',
      status: 'todo',
    });

    // Live session with ACP permission on itemA
    const liveSess = await store.enqueueSession({ itemId: itemA.id, action: 'work', message: 'Start' });
    store.sessions.get(liveSess.session.id).status = 'running';

    const planA = await store.createProposal({
      mode: 'plan',
      itemId: itemA.id,
      title: 'Plan A',
      payload: { append_note: 'Plan' },
    });
    const approvalA = await store.createProposal({
      mode: 'approval',
      itemId: itemA.id,
      title: 'Approval A',
      payload: { status: 'in_progress' },
    });
    const acpPermA = await store.createProposal({
      mode: 'approval',
      itemId: itemA.id,
      sessionId: liveSess.session.id,
      title: 'Permission: run_command',
      payload: {
        kind: 'acp_permission',
        options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
      },
    });
    const updateA = await store.createProposal({
      mode: 'update',
      itemId: itemA.id,
      title: 'Update metadata',
      payload: { priority: 'high' },
    });

    // Moving itemA to done supersedes non-ACP plan & approval, but NOT live ACP permission or update proposal
    const closeRes = await fetch(`${baseUrl}/api/items/${itemA.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'done' }),
    });
    assert.equal(closeRes.status, 200);
    const closed = await closeRes.json();
    assert.equal(closed.item.status, 'done');
    assert.equal(closed.supersededProposals.length, 2);

    assert.equal((await store.getProposal(planA.proposal.id)).status, 'rejected');
    assert.equal((await store.getProposal(planA.proposal.id)).payload.resolution.outcome, 'superseded');
    assert.equal((await store.getProposal(approvalA.proposal.id)).status, 'rejected');
    assert.equal((await store.getProposal(acpPermA.proposal.id)).status, 'pending', 'ACP permission must stay pending');
    assert.equal((await store.getProposal(updateA.proposal.id)).status, 'pending');

    // Also verify wont_fix triggers auto-supersede
    const itemC = await store.createItem({
      project: 'handoff',
      type: 'bug',
      title: 'Item C - Wont fix',
      status: 'todo',
    });
    const planC = await store.createProposal({
      mode: 'plan',
      itemId: itemC.id,
      title: 'Plan C',
      payload: {},
    });
    await store.updateItem(itemC.id, { status: 'wont_fix' });
    assert.equal((await store.getProposal(planC.proposal.id)).status, 'rejected');
    assert.equal((await store.getProposal(planC.proposal.id)).payload.resolution.outcome, 'superseded');

    // Manual dispatch of work/orchestrate/merge supersedes pending plan/approval on itemB
    for (const action of ['work', 'orchestrate', 'merge']) {
      const pPlan = await store.createProposal({
        mode: 'plan',
        itemId: itemB.id,
        title: `Plan before ${action}`,
        payload: {},
      });
      const pAppr = await store.createProposal({
        mode: 'approval',
        itemId: itemB.id,
        title: `Approval before ${action}`,
        payload: {},
      });
      const dispRes = await fetch(`${baseUrl}/api/items/${itemB.id}/dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, message: `Manual ${action}` }),
      });
      assert.equal(dispRes.status, 201);
      const dispData = await dispRes.json();
      assert.equal(dispData.supersededProposals.length, 2);
      assert.equal((await store.getProposal(pPlan.proposal.id)).status, 'rejected');
      assert.equal((await store.getProposal(pAppr.proposal.id)).status, 'rejected');
      assert.match((await store.getProposal(pAppr.proposal.id)).decision_note, new RegExp(`dispatched ${action}`));
    }

    // Sending a follow-up user message (both dispatch: true and dispatch: false) supersedes pending plan/approval
    const pMsg1 = await store.createProposal({
      mode: 'approval',
      itemId: itemB.id,
      title: 'Approval before dispatched message',
      payload: {},
    });
    const msgRes1 = await fetch(`${baseUrl}/api/items/${itemB.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'New direction, skip that question', dispatch: true }),
    });
    assert.equal(msgRes1.status, 201);
    assert.equal((await store.getProposal(pMsg1.proposal.id)).status, 'rejected');
    assert.equal((await store.getProposal(pMsg1.proposal.id)).payload.resolution.outcome, 'superseded');

    const pMsg2 = await store.createProposal({
      mode: 'plan',
      itemId: itemB.id,
      title: 'Plan before non-dispatch message',
      payload: {},
    });
    const msgRes2 = await fetch(`${baseUrl}/api/items/${itemB.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Leaving a chat note', dispatch: false }),
    });
    assert.equal(msgRes2.status, 201);
    assert.equal((await store.getProposal(pMsg2.proposal.id)).status, 'rejected');

    // Dismiss Stale endpoint sweeps closed-item update proposal & aged proposal, leaving live ACP permission untouched
    const agedProp = await store.createProposal({
      mode: 'update',
      itemId: itemB.id,
      title: 'Very old update',
      payload: { priority: 'low' },
    });
    store.proposals.get(agedProp.proposal.id).created_at = new Date(
      Date.now() - 30 * 3600 * 1000
    ).toISOString();

    const freshProp = await store.createProposal({
      mode: 'update',
      itemId: itemB.id,
      title: 'Fresh update',
      payload: { priority: 'high' },
    });

    const staleRes = await fetch(`${baseUrl}/api/proposals/dismiss-stale`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ staleHours: 24 }),
    });
    assert.equal(staleRes.status, 200);
    const staleData = await staleRes.json();
    assert.equal(staleData.ok, true);
    assert.equal(staleData.dismissedCount, 2, 'Should dismiss closed-item updateA and agedProp');
    assert.equal((await store.getProposal(updateA.proposal.id)).status, 'rejected');
    assert.equal((await store.getProposal(agedProp.proposal.id)).status, 'rejected');
    assert.equal((await store.getProposal(freshProp.proposal.id)).status, 'pending');
    assert.equal((await store.getProposal(acpPermA.proposal.id)).status, 'pending', 'Live ACP perm stays pending');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('DbStore SQL contract executes auto-supersede and approveProposal continueAgent inside transactions', async () => {
  const executedQueries = [];
  const fakeProposalRow = {
    id: '11111111-1111-4111-8111-111111111111',
    item_id: 'FEAT-027',
    session_id: null,
    message_id: 42,
    mode: 'approval',
    title: 'Confirm rollout',
    summary: 'NEEDS APPROVAL: Ship now?',
    author: 'agent:agy',
    payload: { status: 'in_progress' },
    status: 'pending',
    decision_note: '',
    created_at: new Date(),
    resolved_at: null,
  };
  const fakeItemRow = {
    id: 'FEAT-027',
    project_slug: 'handoff',
    type: 'feature',
    title: 'Actionable Approvals',
    status: 'in_progress',
    priority: 'high',
    labels: [],
    body: '',
    code_branch: '',
    code_pr: '',
    chat_id: 'chat-abc',
    chat_harness: 'agy',
    author: 'user',
    created_at: new Date(),
    updated_at: new Date(),
  };

  const fakeClient = {
    async query(sql, params = []) {
      const normalized = String(sql).replace(/\s+/g, ' ').trim();
      executedQueries.push({ sql: normalized, params });

      if (normalized === 'BEGIN' || normalized === 'COMMIT' || normalized === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith('SELECT * FROM proposals WHERE id = $1 FOR UPDATE')) {
        return { rows: [fakeProposalRow], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT * FROM items WHERE LOWER(id) = LOWER($1)')) {
        return { rows: [fakeItemRow], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT default_harness, default_model FROM projects')) {
        return { rows: [{ default_harness: 'agy', default_model: '' }], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT value FROM app_settings')) {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith('UPDATE items SET')) {
        return { rows: [{ ...fakeItemRow, status: params[4] || fakeItemRow.status }], rowCount: 1 };
      }
      if (normalized.startsWith('INSERT INTO agent_sessions')) {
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
              created_at: new Date(),
              updated_at: new Date(),
            },
          ],
          rowCount: 1,
        };
      }
      if (normalized.startsWith('INSERT INTO messages')) {
        return {
          rows: [
            {
              id: 99,
              item_id: params[0],
              session_id: params[1],
              sender_type: params[2],
              sender_name: params[3],
              kind: params[4],
              content: params[5],
              metadata: JSON.parse(params[6] || '{}'),
              created_at: new Date(),
            },
          ],
          rowCount: 1,
        };
      }
      if (normalized.startsWith('SELECT i.*') && normalized.includes('FROM items i')) {
        return { rows: [{ ...fakeItemRow, messages_count: 1, pending_proposals_count: 0 }], rowCount: 1 };
      }
      if (normalized.startsWith('UPDATE proposals SET status = \'approved\'')) {
        return {
          rows: [
            {
              ...fakeProposalRow,
              status: 'approved',
              payload: JSON.parse(params[2]),
              decision_note: params[3],
              resolved_at: new Date(),
            },
          ],
          rowCount: 1,
        };
      }
      if (normalized.startsWith('UPDATE proposals SET status = \'rejected\'')) {
        return { rows: [], rowCount: 0 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };

  const fakePool = {
    async connect() {
      return fakeClient;
    },
    async query(sql, params) {
      return fakeClient.query(sql, params);
    },
  };

  const dbStore = new DbStore(fakePool);
  const res = await dbStore.approveProposal(fakeProposalRow.id, {
    note: 'Ship it!',
    author: 'admin',
  });

  assert.equal(res.proposal.status, 'approved');
  assert.equal(res.proposal.payload.resolution.continued, true);
  assert.ok(res.followUp?.session, 'DbStore.approveProposal should enqueue followUp session');
  assert.equal(res.followUp.session.action, 'message');
  assert.match(res.followUp.session.user_message, /Ship it!/);
  assert.ok(
    executedQueries.some((q) => q.sql.startsWith('INSERT INTO agent_sessions')),
    'Should insert follow-up session row inside transaction'
  );
  assert.ok(
    executedQueries.some((q) => q.sql.includes("COALESCE(payload->>'kind', '') <> 'acp_permission'")),
    'Should run non-ACP auto-supersede query when enqueueing follow-up message'
  );
});

test('UI approvals module renders explicit side-effect labels, groups Live Blockers vs Suggested Changes, and stays strictly CSP-compliant', () => {
  // 1. ACP permission option labels
  const acpHtml = renderProposalActionButtonsHtml({
    id: 'p-acp',
    mode: 'approval',
    payload: {
      kind: 'acp_permission',
      options: [
        { optionId: 'o1', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'o2', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'o3', name: 'Reject', kind: 'reject_once' },
      ],
    },
  });
  assert.ok(acpHtml.includes('>Allow Once<'));
  assert.ok(acpHtml.includes('>Allow Always<'));
  assert.ok(acpHtml.includes('>Deny<'));
  assert.equal(formatAcpOptionLabel({ kind: 'allow_once' }), 'Allow Once');

  // 2. Plan labels
  const planHtml = renderProposalActionButtonsHtml({ id: 'p-plan', mode: 'plan', payload: {} });
  assert.ok(planHtml.includes('>Start Work<'));
  assert.ok(planHtml.includes('>Save Plan Only<'));
  assert.ok(planHtml.includes('>Dismiss<'));
  assert.ok(!planHtml.includes('>Approve<'));

  // 3. Non-ACP approval labels (with inline note input)
  const approvalHtml = renderProposalActionButtonsHtml(
    { id: 'p-app', mode: 'approval', payload: {} },
    { showNoteInput: true }
  );
  assert.ok(approvalHtml.includes('data-approval-note="p-app"'));
  assert.ok(approvalHtml.includes('>Approve &amp; Continue<'));
  assert.ok(approvalHtml.includes('>Approve Note Only<'));
  assert.ok(approvalHtml.includes('>Reject<'));
  assert.ok(!approvalHtml.includes('>Approve<'));

  // 4. Create labels
  const createHtml = renderProposalActionButtonsHtml({ id: 'p-cre', mode: 'create', payload: {} });
  assert.ok(createHtml.includes('>Create Ticket<'));
  assert.ok(createHtml.includes('>Dismiss<'));
  assert.ok(!createHtml.includes('>Approve<'));

  // 5. Update labels
  const updateHtml = renderProposalActionButtonsHtml({ id: 'p-upd', mode: 'update', payload: {} });
  assert.ok(updateHtml.includes('>Apply Changes<'));
  assert.ok(updateHtml.includes('>Dismiss<'));
  assert.ok(!updateHtml.includes('>Approve<'));

  // 6. Dispatch labels
  const dispatchHtml = renderProposalActionButtonsHtml({
    id: 'p-disp',
    mode: 'dispatch',
    payload: { target_item_id: 'FEAT-027', action: 'orchestrate' },
  });
  assert.ok(dispatchHtml.includes('>Run Orchestrate on FEAT-027<'));
  assert.ok(dispatchHtml.includes('>Dismiss<'));
  assert.equal(getDispatchButtonLabel('work', 'BUG-004'), 'Run Work on BUG-004');

  // 7. Live Blockers vs Suggested Changes partitioning & staleness
  const now = Date.parse('2026-12-15T18:00:00Z');
  const itemMap = new Map([
    ['FEAT-1', { id: 'FEAT-1', status: 'in_progress' }],
    ['FEAT-2', { id: 'FEAT-2', status: 'done' }],
  ]);
  const proposals = [
    {
      id: 'prop-plan',
      item_id: 'FEAT-1',
      mode: 'plan',
      status: 'pending',
      created_at: '2026-12-15T17:50:00Z',
      payload: {},
    },
    {
      id: 'prop-approval',
      item_id: 'FEAT-1',
      mode: 'approval',
      status: 'pending',
      created_at: '2026-12-15T17:55:00Z',
      payload: {},
    },
    {
      id: 'prop-acp',
      item_id: 'FEAT-1',
      session_id: 'sess-live',
      mode: 'approval',
      status: 'pending',
      created_at: '2026-12-15T17:54:00Z',
      payload: { kind: 'acp_permission' },
    },
    {
      id: 'prop-stale-closed',
      item_id: 'FEAT-2',
      mode: 'approval',
      status: 'pending',
      created_at: '2026-12-15T17:59:00Z',
      payload: {},
    },
  ];
  const { liveBlockers, suggestedChanges, staleProposals } = partitionProposals(proposals, {
    itemMap,
    activeSessionIds: new Set(['sess-live']),
    nowMs: now,
  });

  // ACP permission ranks ahead of non-ACP approval in Live Blockers; stale closed-item approval moves out of Live Blockers
  assert.deepEqual(
    liveBlockers.map((p) => p.id),
    ['prop-acp', 'prop-approval']
  );
  assert.deepEqual(
    suggestedChanges.map((p) => p.id),
    ['prop-stale-closed', 'prop-plan']
  );
  assert.deepEqual(
    staleProposals.map((p) => p.id),
    ['prop-stale-closed']
  );
  assert.equal(isProposalLiveBlocker(proposals[2]), true);
  assert.equal(isProposalLiveBlocker(proposals[0]), false);
  assert.equal(
    isProposalStale(proposals[3], { itemMap, activeSessionIds: new Set(['sess-live']), nowMs: now }),
    true
  );

  // Inbox attention classification
  const propMap = new Map([
    ['FEAT-1', [proposals[0], proposals[2]]],
    ['FEAT-3', [proposals[0]]],
  ]);
  assert.equal(
    classifyInboxItemAttention({ id: 'FEAT-1', status: 'in_progress' }, propMap, {
      itemMap,
      activeSessionIds: new Set(['sess-live']),
      nowMs: now,
    }),
    'blocker'
  );
  assert.equal(
    classifyInboxItemAttention({ id: 'FEAT-3', status: 'todo' }, propMap, {
      itemMap,
      activeSessionIds: new Set(['sess-live']),
      nowMs: now,
    }),
    'suggestion'
  );

  // Sections HTML renders both groups and Dismiss Stale button
  const sectionsHtml = renderApprovalsSectionsHtml({
    liveBlockers,
    suggestedChanges,
    staleProposals,
    renderCardHtml: (p, meta) =>
      `<div class="mock-card" data-id="${p.id}" data-blocker="${meta.isBlocker}" data-stale="${meta.isStale}"></div>`,
  });
  assert.ok(sectionsHtml.includes('Live Blockers (Needs You Now)'));
  assert.ok(sectionsHtml.includes('Suggested Changes'));
  assert.ok(sectionsHtml.includes('Dismiss Stale (1)'));
  assert.ok(sectionsHtml.includes('data-dismiss-stale="true"'));
  assert.ok(!/\son[a-z]+\s*=/i.test(sectionsHtml));

  // Status labels & classes
  assert.equal(
    formatProposalStatusLabel({
      status: 'rejected',
      payload: { resolution: { outcome: 'superseded', reason: 'item marked done' } },
    }),
    'superseded · item marked done'
  );
  assert.equal(
    getProposalCardStatusClass({
      status: 'rejected',
      payload: { resolution: { outcome: 'superseded' } },
    }),
    'status-superseded'
  );
  assert.equal(
    formatProposalStatusLabel({
      status: 'approved',
      payload: { resolution: { continued: true } },
    }),
    'approved · continued'
  );
  assert.equal(
    formatProposalStatusLabel({
      status: 'approved',
      payload: { resolution: { continued: false, note_only: true } },
    }),
    'approved · note only'
  );

  // Strict CSP check on new frontend module
  const moduleSrc = fs.readFileSync(path.join(ROOT, 'public/js/modules/approvals.js'), 'utf8');
  assert.ok(!/\son(?:click|change|input|submit|keydown)\s*=/i.test(moduleSrc));
});

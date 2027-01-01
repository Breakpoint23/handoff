import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DbStore, applyPayloadToItem } from '../src/core/db-store.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';
import {
  DEFAULT_PIPELINE_PROFILE,
  VALID_PIPELINE_PROFILES,
  normalizePipelineProfile,
  isAgentTargetId,
  renderPipelineProfileOptionsHtml,
  getPlanReviewHealth,
  renderPlanReviewWarningHtml,
  formatAcpOptionLabel,
  getDispatchButtonLabel,
  isAgentPlanProposal,
  isClarifyProposal,
  isProposalLiveBlocker,
  isProposalStale,
  partitionProposals,
  classifyInboxItemAttention,
  renderMergeProposalMetaHtml,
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

test('Ticket Plan approval routes to Run Pipeline (orchestrate + pr_approval), keeps Save Plan Only, and preserves followUpAction=work backward compatibility', async () => {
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
      title: 'Unified UI modes',
      status: 'todo',
      body: 'Initial ticket body',
    });

    // 1. Approve & Run Pipeline (runPipeline/startWork) -> orchestrate + delivery_policy=pr_approval, single session
    const pPipeline = await store.createProposal({
      mode: 'plan',
      itemId: item.id,
      title: 'Implementation Plan',
      summary: 'Plan summary',
      author: 'agent:agy',
      payload: {
        status: 'in_progress',
        append_note: '#### Proposed Plan (agent:agy)\n1. Update store\n2. Update UI',
      },
    });
    const resPipeline = await fetch(`${baseUrl}/api/proposals/${pPipeline.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        startWork: true,
        runPipeline: true,
        deliveryPolicy: 'pr_approval',
        note: 'Proceed with full pipeline',
      }),
    });
    assert.equal(resPipeline.status, 200);
    const dataPipeline = await resPipeline.json();
    assert.equal(dataPipeline.proposal.status, 'approved');
    assert.equal(dataPipeline.proposal.payload.resolution.outcome, 'pipeline_dispatched');
    assert.equal(dataPipeline.proposal.payload.resolution.continued, true);
    assert.equal(dataPipeline.proposal.payload.resolution.action, 'orchestrate');
    assert.equal(dataPipeline.proposal.payload.resolution.delivery_policy, 'pr_approval');
    assert.ok(dataPipeline.followUp?.session, 'followUp orchestrate session must be enqueued');
    assert.equal(dataPipeline.followUp.session.action, 'orchestrate');
    assert.equal(dataPipeline.followUp.session.metadata.delivery_policy, 'pr_approval');
    assert.equal(
      dataPipeline.followUp.session.metadata.approved_plan_proposal_id,
      pPipeline.proposal.id
    );
    assert.match(dataPipeline.item.body, /Proposed Plan/);
    assert.equal((await store.listSessions({ itemId: item.id })).length, 1, 'Must not double-enqueue');

    // 2. Backward compatibility: explicit followUpAction='work' still dispatches 'work'
    const pWork = await store.createProposal({
      mode: 'plan',
      itemId: item.id,
      title: 'Quick work plan',
      summary: 'Local work plan',
      author: 'agent:agy',
      payload: { append_note: '#### Proposed Plan (quick)\n1. Patch file' },
    });
    const resWork = await fetch(`${baseUrl}/api/proposals/${pWork.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ startWork: true, followUpAction: 'work', note: 'Keep local' }),
    });
    assert.equal(resWork.status, 200);
    const dataWork = await resWork.json();
    assert.equal(dataWork.proposal.payload.resolution.outcome, 'work_dispatched');
    assert.equal(dataWork.proposal.payload.resolution.action, 'work');
    assert.equal(dataWork.followUp.session.action, 'work');
    assert.equal((await store.listSessions({ itemId: item.id })).length, 2);

    // 3. Save Plan Only ({}) updates item body without enqueuing a session
    const pSaveOnly = await store.createProposal({
      mode: 'plan',
      itemId: item.id,
      title: 'Save only plan',
      summary: 'Just persist plan',
      author: 'agent:agy',
      payload: { append_note: '#### Proposed Plan (saved)\n1. Defer execution' },
    });
    const resSaveOnly = await fetch(`${baseUrl}/api/proposals/${pSaveOnly.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(resSaveOnly.status, 200);
    const dataSaveOnly = await resSaveOnly.json();
    assert.equal(dataSaveOnly.proposal.status, 'approved');
    assert.equal(dataSaveOnly.proposal.payload.resolution.continued, false);
    assert.equal(dataSaveOnly.proposal.payload.resolution.plan_only, true);
    assert.equal(dataSaveOnly.followUp, null);
    assert.match(dataSaveOnly.item.body, /Defer execution/);
    assert.equal(
      (await store.listSessions({ itemId: item.id })).length,
      2,
      'Save Plan Only must not enqueue a session'
    );
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('DbStore SQL contract executes plan-to-pipeline continuation atomically inside approveProposal transaction', async () => {
  const executedQueries = [];
  const fakePlanProposalRow = {
    id: '22222222-2222-4222-8222-222222222222',
    item_id: 'FEAT-041',
    session_id: null,
    message_id: 55,
    mode: 'plan',
    title: 'Reviewed Plan for FEAT-041',
    summary: 'Plan summary',
    author: 'agent:agy',
    payload: {
      status: 'in_progress',
      append_note: '#### Proposed Plan\n1. Implement continuation',
    },
    status: 'pending',
    decision_note: '',
    created_at: new Date(),
    resolved_at: null,
  };
  const fakeItemRow = {
    id: 'FEAT-041',
    project_slug: 'handoff',
    type: 'feature',
    title: 'Unified Ticket UI Modes',
    status: 'todo',
    priority: 'high',
    labels: [],
    body: 'Initial body',
    code_branch: '',
    code_pr: '',
    chat_id: 'chat-plan',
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
        return { rows: [fakePlanProposalRow], rowCount: 1 };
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
        return { rows: [{ ...fakeItemRow, status: 'in_progress', body: 'Initial body\n\n#### Proposed Plan' }], rowCount: 1 };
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
              metadata: JSON.parse(params[11] || '{}'),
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
              id: 101,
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
        return { rows: [{ ...fakeItemRow, status: 'in_progress', messages_count: 1, pending_proposals_count: 0 }], rowCount: 1 };
      }
      if (normalized.startsWith("UPDATE proposals SET status = 'approved'")) {
        return {
          rows: [
            {
              ...fakePlanProposalRow,
              status: 'approved',
              payload: JSON.parse(params[2]),
              decision_note: params[3],
              resolved_at: new Date(),
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };

  const dbStore = new DbStore({
    async connect() {
      return fakeClient;
    },
    async query(sql, params) {
      return fakeClient.query(sql, params);
    },
  });

  const res = await dbStore.approveProposal(fakePlanProposalRow.id, {
    runPipeline: true,
    deliveryPolicy: 'pr_approval',
    note: 'Ship pipeline',
    author: 'admin',
  });

  assert.equal(res.proposal.status, 'approved');
  assert.equal(res.proposal.payload.resolution.outcome, 'pipeline_dispatched');
  assert.equal(res.proposal.payload.resolution.action, 'orchestrate');
  assert.equal(res.proposal.payload.resolution.delivery_policy, 'pr_approval');
  assert.ok(res.followUp?.session, 'DbStore.approveProposal should enqueue orchestrate followUp');
  assert.equal(res.followUp.session.action, 'orchestrate');
  assert.equal(res.followUp.session.metadata.delivery_policy, 'pr_approval');
  assert.equal(res.followUp.session.metadata.approved_plan_proposal_id, fakePlanProposalRow.id);
  const insertSessionIdx = executedQueries.findIndex((q) => q.sql.startsWith('INSERT INTO agent_sessions'));
  const updateItemIdx = executedQueries.findIndex((q) => q.sql.startsWith('UPDATE items SET'));
  assert.ok(updateItemIdx >= 0 && insertSessionIdx > updateItemIdx, 'Plan body must be updated before session enqueue');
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
  assert.ok(planHtml.includes('data-approve-pipeline="p-plan"'));
  assert.ok(planHtml.includes('>Approve &amp; Run Pipeline<'));
  assert.ok(planHtml.includes('>Save Plan Only<'));
  assert.ok(planHtml.includes('>Dismiss<'));
  assert.ok(!planHtml.includes('>Start Work<'));
  assert.ok(!planHtml.includes('>Approve<'));
  assert.ok(!/\son[a-z]+\s*=/i.test(planHtml));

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

  // 6. Dispatch labels & 4-mode override dropdown + Manual fallback optgroup
  const dispatchHtml = renderProposalActionButtonsHtml({
    id: 'p-disp',
    mode: 'dispatch',
    payload: { target_item_id: 'FEAT-027', action: 'orchestrate' },
  });
  assert.ok(dispatchHtml.includes('>Run Pipeline on FEAT-027<'));
  assert.ok(!dispatchHtml.includes('Run Run Pipeline'));
  assert.ok(dispatchHtml.includes('⚡ Run Pipeline'));
  assert.ok(dispatchHtml.includes('📋 Plan First'));
  assert.ok(dispatchHtml.includes('▶ Quick Work'));
  assert.ok(dispatchHtml.includes('✉ Chat'));
  assert.ok(dispatchHtml.includes('<optgroup label="Manual fallback">'));
  assert.ok(dispatchHtml.includes('✓ Merge (Manual)'));
  assert.ok(dispatchHtml.includes('>Dismiss<'));
  assert.ok(!/\son[a-z]+\s*=/i.test(dispatchHtml));
  assert.equal(getDispatchButtonLabel('orchestrate', 'FEAT-041'), 'Run Pipeline on FEAT-041');
  assert.equal(getDispatchButtonLabel('plan', 'FEAT-041'), 'Run Plan First on FEAT-041');
  assert.equal(getDispatchButtonLabel('work', 'BUG-004'), 'Run Quick Work on BUG-004');
  assert.equal(getDispatchButtonLabel('message', 'FEAT-041'), 'Run Chat on FEAT-041');
  assert.equal(getDispatchButtonLabel('merge', 'FEAT-041'), 'Run Merge (Manual) on FEAT-041');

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
      payload: { resolution: { outcome: 'pipeline_dispatched', continued: true, action: 'orchestrate' } },
    }),
    'approved · pipeline dispatched'
  );
  assert.equal(
    formatProposalStatusLabel({
      status: 'approved',
      payload: { resolution: { outcome: 'work_dispatched', continued: true, action: 'work' } },
    }),
    'approved · work dispatched'
  );
  assert.equal(
    formatProposalStatusLabel({
      status: 'approved',
      payload: { resolution: { continued: false, plan_only: true } },
    }),
    'approved · plan saved'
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

test('Agent Plan Card renders Create Tickets from Plan / Save Plan Only / Dismiss (never Start Work or Run Pipeline) and stays strictly CSP-compliant', () => {
  const agentPropTagged = {
    id: 'p-agent-plan-1',
    item_id: 'AGENT-WORKSPACE',
    mode: 'plan',
    payload: { plan_scope: 'agent' },
  };
  const agentPropFallback = {
    id: 'p-agent-plan-2',
    item_id: 'AGENT-HANDOFF',
    mode: 'plan',
    payload: {},
  };
  const ticketProp = {
    id: 'p-ticket-plan-1',
    item_id: 'FEAT-039',
    mode: 'plan',
    payload: {},
  };

  assert.equal(isAgentPlanProposal(agentPropTagged), true);
  assert.equal(isAgentPlanProposal(agentPropFallback), true);
  assert.equal(isAgentPlanProposal(ticketProp), false);

  const agentHtml = renderProposalActionButtonsHtml(agentPropTagged, { openItemId: 'AGENT-WORKSPACE' });
  assert.ok(agentHtml.includes('data-approve-create-tickets="p-agent-plan-1"'));
  assert.ok(agentHtml.includes('>Create Tickets from Plan<'));
  assert.ok(agentHtml.includes('data-approve="p-agent-plan-1"'));
  assert.ok(agentHtml.includes('data-approve-kind="agent_plan"'));
  assert.ok(agentHtml.includes('>Save Plan Only<'));
  assert.ok(agentHtml.includes('data-dismiss="p-agent-plan-1"'));
  assert.ok(agentHtml.includes('>Dismiss<'));
  assert.ok(!agentHtml.includes('data-approve-pipeline'));
  assert.ok(!agentHtml.includes('Approve &amp; Run Pipeline'));
  assert.ok(!agentHtml.includes('Start Work'));
  assert.ok(!/\son[a-z]+\s*=/i.test(agentHtml));

  assert.equal(
    formatProposalStatusLabel({
      status: 'approved',
      mode: 'plan',
      payload: { plan_scope: 'agent', resolution: { outcome: 'tickets_requested', continued: true } },
    }),
    'approved · creating tickets'
  );
});

test('Agent Plan approval: Create Tickets from Plan enqueues Advisor (action=message, sandbox=true) turn; Save Plan Only and startWork/runPipeline never enqueue orchestrate/work', async () => {
  const store = new MemoryDbStore();
  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: '',
  });

  try {
    await store.createProject({ name: 'Handoff', slug: 'handoff' });
    const agentItem = await store.ensureProjectAgent('handoff');

    // 1. Creating a plan proposal on an agent item auto-tags payload.plan_scope='agent'
    const p1 = await store.createProposal({
      mode: 'plan',
      itemId: agentItem.id,
      title: 'Research & Plan for Handoff',
      summary: 'Cross-module breakdown',
      author: 'agent:agy',
      payload: {
        append_note: '#### Research & Plan\n1. Ticket A\n2. Ticket B',
      },
    });
    assert.equal(p1.proposal.payload.plan_scope, 'agent');

    // 2. Approving with createTickets: true enqueues Advisor (action='message', sandbox=true) follow-up
    const resCreate = await fetch(`${baseUrl}/api/proposals/${p1.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ createTickets: true, note: 'Prioritize Ticket A' }),
    });
    assert.equal(resCreate.status, 200);
    const dataCreate = await resCreate.json();
    assert.equal(dataCreate.proposal.status, 'approved');
    assert.equal(dataCreate.proposal.payload.plan_scope, 'agent');
    assert.equal(dataCreate.proposal.payload.resolution.outcome, 'tickets_requested');
    assert.equal(dataCreate.proposal.payload.resolution.action, 'message');
    assert.ok(dataCreate.followUp?.session, 'Create Tickets from Plan must enqueue Advisor session');
    assert.equal(dataCreate.followUp.session.action, 'message');
    assert.equal(dataCreate.followUp.session.sandbox, true);
    assert.equal(dataCreate.followUp.session.metadata.approved_plan_proposal_id, p1.proposal.id);
    assert.equal(dataCreate.followUp.session.metadata.create_tickets_from_plan, true);
    assert.match(dataCreate.followUp.session.user_message, /propose-create/);
    assert.match(dataCreate.followUp.session.user_message, /Macro-to-Micro baseline/i);
    assert.match(dataCreate.followUp.session.user_message, /zero-call by default/i);
    assert.match(dataCreate.followUp.session.user_message, /### Implementation Plan/);
    assert.match(dataCreate.followUp.session.user_message, /hasExistingPlan\(\)/);
    assert.match(dataCreate.followUp.session.user_message, /Prioritize Ticket A/);
    assert.equal((await store.listSessions({ itemId: agentItem.id })).length, 1);

    // 3. Save Plan Only ({}) saves note without enqueuing any session
    const p2 = await store.createProposal({
      mode: 'plan',
      itemId: agentItem.id,
      title: 'Research Plan Save Only',
      summary: 'Save only',
      author: 'agent:agy',
      payload: { plan_scope: 'agent', append_note: '#### Research & Plan\nSaved only.' },
    });
    const resSave = await fetch(`${baseUrl}/api/proposals/${p2.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(resSave.status, 200);
    const dataSave = await resSave.json();
    assert.equal(dataSave.proposal.payload.resolution.plan_only, true);
    assert.equal(dataSave.proposal.payload.resolution.plan_scope, 'agent');
    assert.equal(dataSave.followUp, null);
    assert.equal((await store.listSessions({ itemId: agentItem.id })).length, 1);

    // 4. Passing startWork/runPipeline/followUpAction='orchestrate' on an agent plan MUST NOT enqueue orchestrate/work
    const p3 = await store.createProposal({
      mode: 'plan',
      itemId: agentItem.id,
      title: 'Guard against Start Work',
      summary: 'Guard test',
      author: 'agent:agy',
      payload: { plan_scope: 'agent', append_note: '#### Research & Plan\nGuarded.' },
    });
    const resGuard = await fetch(`${baseUrl}/api/proposals/${p3.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ startWork: true, runPipeline: true, followUpAction: 'orchestrate' }),
    });
    assert.equal(resGuard.status, 200);
    const dataGuard = await resGuard.json();
    assert.equal(dataGuard.followUp, null, 'Agent plan must NEVER enqueue orchestrate or work');
    assert.equal(dataGuard.proposal.payload.resolution.plan_only, true);
    assert.equal((await store.listSessions({ itemId: agentItem.id })).length, 1);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('DbStore SQL contract: Agent plan Create Tickets from Plan enqueues Advisor (action=message, sandbox=true) atomically', async () => {
  const executedQueries = [];
  const fakeAgentPlanRow = {
    id: '33333333-3333-4333-8333-333333333333',
    item_id: 'AGENT-WORKSPACE',
    session_id: null,
    message_id: 77,
    mode: 'plan',
    title: 'Workspace Research & Plan',
    summary: 'Cross-repo plan',
    author: 'agent:agy',
    payload: {
      plan_scope: 'agent',
      append_note: '#### Research & Plan\n1. Ticket 1',
    },
    status: 'pending',
    decision_note: '',
    created_at: new Date(),
    resolved_at: null,
  };
  const fakeAgentRow = {
    id: 'AGENT-WORKSPACE',
    project_slug: 'general',
    type: 'agent',
    title: 'Workspace Agent',
    status: 'in_progress',
    priority: 'medium',
    labels: [],
    body: 'Workspace channel',
    code_branch: '',
    code_pr: '',
    chat_id: 'ws-chat-1',
    chat_harness: 'agy',
    author: 'system',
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
        return { rows: [fakeAgentPlanRow], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT * FROM items WHERE LOWER(id) = LOWER($1)')) {
        return { rows: [fakeAgentRow], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT default_harness, default_model FROM projects')) {
        return { rows: [{ default_harness: 'agy', default_model: '' }], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT value FROM app_settings')) {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith('UPDATE items SET')) {
        return { rows: [{ ...fakeAgentRow, body: params[7] }], rowCount: 1 };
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
              metadata: JSON.parse(params[11] || '{}'),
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
              id: 202,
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
        return { rows: [{ ...fakeAgentRow, messages_count: 1, pending_proposals_count: 0 }], rowCount: 1 };
      }
      if (normalized.startsWith("UPDATE proposals SET status = 'approved'")) {
        return {
          rows: [
            {
              ...fakeAgentPlanRow,
              status: 'approved',
              payload: JSON.parse(params[2]),
              decision_note: params[3],
              resolved_at: new Date(),
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };

  const dbStore = new DbStore({
    async connect() {
      return fakeClient;
    },
    async query(sql, params) {
      return fakeClient.query(sql, params);
    },
  });

  const res = await dbStore.approveProposal(fakeAgentPlanRow.id, {
    createTickets: true,
    note: 'Break into 3 tickets',
    author: 'admin',
  });

  assert.equal(res.proposal.status, 'approved');
  assert.equal(res.proposal.payload.plan_scope, 'agent');
  assert.equal(res.proposal.payload.resolution.outcome, 'tickets_requested');
  assert.equal(res.proposal.payload.resolution.action, 'message');
  assert.ok(res.followUp?.session);
  assert.equal(res.followUp.session.action, 'message');
  assert.equal(res.followUp.session.sandbox, true);
  assert.equal(res.followUp.session.metadata.create_tickets_from_plan, true);
  assert.equal(res.followUp.session.metadata.approved_plan_proposal_id, fakeAgentPlanRow.id);
  assert.match(res.followUp.session.user_message, /propose-create/);
  assert.match(res.followUp.session.user_message, /Macro-to-Micro baseline/i);
  assert.match(res.followUp.session.user_message, /zero-call by default/i);
  assert.match(res.followUp.session.user_message, /### Implementation Plan/);
  assert.match(res.followUp.session.user_message, /hasExistingPlan\(\)/);
  assert.ok(executedQueries.some((q) => q.sql.startsWith('INSERT INTO agent_sessions')));
  const updateItemsQuery = executedQueries.find((q) => q.sql.startsWith('UPDATE items SET'));
  assert.ok(updateItemsQuery, 'Expected UPDATE items query during plan approval');
  assert.equal(
    updateItemsQuery.params[7],
    fakeAgentRow.body,
    'BUG-013: Agent channel items.body must not be polluted by append_note on plan approval'
  );
  assert.equal(updateItemsQuery.params[7].includes('### Update ('), false);
});

test('BUG-013: applyPayloadToItem and MemoryDbStore block append_note bloat on agent channels while preserving proposals and explicit body edits', async () => {
  const agentExisting = {
    id: 'AGENT-HANDOFF',
    project: 'handoff',
    type: 'agent',
    title: 'Handoff Project Agent',
    status: 'in_progress',
    priority: 'medium',
    labels: [],
    body: 'Persistent project coordinator for Handoff.',
    code_branch: '',
    code_pr: '',
    chat_id: '',
  };

  // 1. Direct applyPayloadToItem guard on agent channels (both snake_case and camelCase)
  const withSnakeNote = applyPayloadToItem(agentExisting, {
    append_note: '#### Research & Plan\nHuge plan wall',
    author: 'agent:agy',
  });
  assert.equal(withSnakeNote.body, agentExisting.body);

  const withCamelNote = applyPayloadToItem(agentExisting, {
    appendNote: 'Another appended note',
    author: 'agent:agy',
  });
  assert.equal(withCamelNote.body, agentExisting.body);

  // Explicit payload.body edits on agent channels still apply (while append_note is still ignored)
  const withExplicitBody = applyPayloadToItem(agentExisting, {
    body: 'Updated concise agent description.',
    append_note: 'Should not be appended',
    author: 'user',
  });
  assert.equal(withExplicitBody.body, 'Updated concise agent description.');

  // Normal feature/bug items still append ### Update (...)
  const ticketExisting = {
    ...agentExisting,
    id: 'FEAT-999',
    type: 'feature',
    body: 'Initial ticket spec.',
  };
  const ticketWithNote = applyPayloadToItem(ticketExisting, {
    append_note: 'Implementation progress note.',
    author: 'agent:agy',
  });
  assert.ok(ticketWithNote.body.includes('Initial ticket spec.'));
  assert.ok(ticketWithNote.body.includes('### Update (agent:agy · '));
  assert.ok(ticketWithNote.body.includes('Implementation progress note.'));

  // 2. End-to-end MemoryDbStore parity across updateItem, createProposal itemDiffs, and approveProposal
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Handoff', slug: 'handoff' });
  const agentItem = await store.ensureProjectAgent('handoff');
  const originalBody = agentItem.body;

  // PATCH/updateItem with append_note does not pollute agent body
  const afterUpdate = await store.updateItem(agentItem.id, {
    append_note: 'Should never append to agent body',
    author: 'agent:agy',
  });
  assert.equal(afterUpdate.body, originalBody);

  // Plan proposal preserves payload.append_note but emits zero body diff changes
  const planNote = '#### Research & Plan\n1. Step one\n2. Step two';
  const createdPlan = await store.createProposal({
    mode: 'plan',
    itemId: agentItem.id,
    title: 'Architecture Plan',
    summary: 'Proposed plan',
    author: 'agent:agy',
    payload: { plan_scope: 'agent', append_note: planNote },
  });
  assert.equal(createdPlan.proposal.payload.append_note, planNote);
  const bodyDiff = createdPlan.proposal.itemDiffs
    .flatMap((d) => d?.changes || [])
    .find((c) => c.field === 'body');
  assert.equal(bodyDiff, undefined, 'Agent plan proposal should not emit a body itemDiff for append_note');

  // Approving the plan proposal keeps agentItem.body clean and preserves proposal.payload.append_note
  const approved = await store.approveProposal(createdPlan.proposal.id, {
    author: 'admin',
  });
  assert.equal(approved.proposal.status, 'approved');
  assert.equal(approved.proposal.payload.append_note, planNote);
  const reloadedAgent = await store.getItem(agentItem.id);
  assert.equal(reloadedAgent.body, originalBody);
  assert.equal(reloadedAgent.body.includes('### Update ('), false);

  // Explicit body update on agent channel still works
  const explicitUpdated = await store.updateItem(agentItem.id, {
    body: 'Custom project coordinator description.',
  });
  assert.equal(explicitUpdated.body, 'Custom project coordinator description.');
});

test('BUG-013: migration 010_clean_agent_channel_bodies.sql is idempotent and strictly scoped to type = agent', () => {
  const migrationPath = path.join(ROOT, 'src/db/migrations/010_clean_agent_channel_bodies.sql');
  assert.ok(fs.existsSync(migrationPath), 'Expected migration 010_clean_agent_channel_bodies.sql to exist');
  const sql = fs.readFileSync(migrationPath, 'utf8');

  assert.match(sql, /UPDATE\s+items\b/i);
  assert.match(sql, /WHERE\s+type\s*=\s*'agent'/i);
  assert.match(sql, /body\s+LIKE\s+E'%\\n### Update \(%'/);
  assert.match(sql, /body\s+LIKE\s+'### Update \(%'/);
  assert.match(sql, /split_part\(\s*body\s*,\s*E'\\n### Update \('\s*,\s*1\s*\)/);
  assert.match(sql, /BTRIM\(/i);
  assert.match(sql, /COALESCE\(/i);
  assert.match(sql, /NULLIF\(/i);
  assert.ok(sql.includes('Persistent coordinator and repository assistant.'));
  // Ensure no unconditional or non-agent UPDATE/DELETE exists in executable SQL
  const sqlNoComments = sql.replace(/--[^\n]*/g, '');
  const updateMatches = sqlNoComments.match(/\bUPDATE\s+\w+/gi) || [];
  assert.equal(updateMatches.length, 1, 'Migration 010 must contain exactly one scoped UPDATE statement');
  assert.equal(/\bDELETE\s+FROM\b/i.test(sqlNoComments), false);
});

test('FEAT-047: renderMergeProposalMetaHtml renders Layered Change Map, risk callouts, filter tabs, hunks, truncation, and Plan-vs-Diff drift badges with strict CSP/XSS safety', () => {
  const mergeProp = {
    id: 'prop-merge-cm-1',
    mode: 'merge',
    status: 'pending',
    payload: {
      code_branch: 'feat/feat-047',
      target_branch: 'v2',
      code_pr: 'https://github.com/Breakpoint23/handoff/pull/47',
      verification: 'Reviewer Verdict: APPROVE',
      change_map: {
        baseRef: 'v2',
        headSha: 'abc1234',
        totals: { files: 8, additions: 210, deletions: 34, binaryFiles: 1 },
        layers: {
          schema: { files: 1, additions: 40, deletions: 0 },
          backend: { files: 2, additions: 120, deletions: 20 },
          frontend: { files: 2, additions: 40, deletions: 10 },
          tests: { files: 2, additions: 10, deletions: 4 },
          config: { files: 1, additions: 0, deletions: 0 },
        },
        files: [
          {
            path: 'src/db/migrations/004_audit.sql',
            status: 'A',
            layer: 'schema',
            additions: 40,
            deletions: 0,
            binary: false,
            patch: '@@ -0,0 +1,2 @@\n+ALTER TABLE items ADD COLUMN audit TEXT;',
          },
          {
            path: 'src/core/auth-guard.js',
            oldPath: 'src/core/old-auth.js',
            status: 'R',
            layer: 'backend',
            additions: 120,
            deletions: 20,
            binary: false,
            patch: '@@ -1,2 +1,2 @@\n-const x = "<script>alert(1)</script>";\n+const x = "safe";',
            patchTruncated: true,
          },
          {
            path: 'public/img/<img onerror=alert(1)>.png',
            status: 'A',
            layer: 'frontend',
            additions: 0,
            deletions: 0,
            binary: true,
          },
        ],
        truncatedCount: 5,
        risks: [
          {
            code: 'schema_migration',
            severity: 'high',
            label: 'Schema / DB Migration',
            detail: '1 SQL file touched',
            files: ['src/db/migrations/004_audit.sql'],
          },
          {
            code: 'auth_security',
            severity: 'high',
            label: 'Auth / Security Sensitive',
            detail: 'Auth guard modified',
            files: ['src/core/auth-guard.js'],
          },
        ],
      },
    },
  };

  const planFlowFiles = [
    { path: 'src/db/migrations/004_audit.sql', status: 'added', label: 'Migration' },
    { path: 'src/core/missing-planned.js', status: 'modified', label: 'Missed File' },
  ];

  const html = renderMergeProposalMetaHtml(mergeProp, { planFlowFiles });

  // Stacked layer bar & totals
  assert.ok(html.includes('cm-panel'));
  assert.ok(html.includes('cm-stacked-bar'));
  assert.ok(html.includes('is-layer-schema'));
  assert.ok(html.includes('is-layer-backend'));
  assert.ok(html.includes('+210'));
  assert.ok(html.includes('-34'));

  // Automated risk callouts
  assert.ok(html.includes('data-cm-risk="schema_migration"'));
  assert.ok(html.includes('data-cm-risk="auth_security"'));
  assert.ok(html.includes('HIGH RISK'));

  // Layer filter tabs + unplanned filter
  assert.ok(html.includes('data-cm-filter="all"'));
  assert.ok(html.includes('data-cm-filter="schema"'));
  assert.ok(html.includes('data-cm-filter="unplanned"'));

  // Click-to-expand hunks, rename arrow, binary tag, truncation notice
  assert.ok(html.includes('<details class="cm-file-row"'));
  assert.ok(html.includes('data-cm-old-file="src/core/old-auth.js"'));
  assert.ok(html.includes('src/core/old-auth.js'));
  assert.ok(html.includes('md-diff-line is-add'));
  assert.ok(html.includes('md-diff-line is-hunk'));
  assert.ok(html.includes('Diff snippet truncated'));
  assert.ok(html.includes('cm-binary-tag'));
  assert.ok(html.includes('+5 additional files omitted'));

  // Plan-vs-Diff drift badges
  assert.ok(html.includes('1 verified in diff'));
  assert.ok(html.includes('2 unplanned touches'));
  assert.ok(html.includes('1 planned not in diff'));
  assert.ok(html.includes('data-cm-drift="verified"'));
  assert.ok(html.includes('data-cm-drift="unplanned"'));

  // Strict XSS & CSP checks
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(!html.includes('<img onerror=alert(1)>'));
  const withoutQuotedVals = html.replace(/"[^"]*"/g, '""');
  assert.ok(!/<[a-z][^>]*\son[a-z]+\s*=/i.test(withoutQuotedVals));

  const changeMapSrc = fs.readFileSync(
    path.join(ROOT, 'public/js/modules/change-map-ui.js'),
    'utf8'
  );
  assert.ok(!/\son(?:click|change|input|keydown|submit|load|error)\s*=/i.test(changeMapSrc));
});

test('Clarify proposals classify as Live Blockers, render Answer Questions button, and prioritize clarify resolution labels', () => {
  const clarifyProp = {
    id: 'p-clarify-ui',
    item_id: 'AGENT-HANDOFF',
    mode: 'approval',
    status: 'pending',
    title: 'Clarify Scope',
    payload: {
      clarify: true,
      clarify_round: 1,
      clarify_spec: {
        round: 1,
        questions: [{ id: 'q1', kind: 'text', prompt: 'What is the target?', options: [] }],
      },
    },
    created_at: new Date().toISOString(),
  };

  assert.equal(isClarifyProposal(clarifyProp), true);
  assert.equal(isProposalLiveBlocker(clarifyProp), true);
  const partitioned = partitionProposals([clarifyProp]);
  assert.equal(partitioned.liveBlockers.length, 1);
  assert.equal(partitioned.liveBlockers[0].id, 'p-clarify-ui');

  const btnHtml = renderProposalActionButtonsHtml(clarifyProp, { sizeClass: 'btn-sm' });
  assert.ok(btnHtml.includes('data-open-approval-detail="p-clarify-ui"'));
  assert.ok(btnHtml.includes('data-open-approval-item="AGENT-HANDOFF"'));
  assert.ok(btnHtml.includes('>Answer Questions<'));
  assert.ok(btnHtml.includes('data-dismiss="p-clarify-ui"'));
  assert.ok(!btnHtml.includes('Approve &amp; Continue'));

  // Resolution status label prioritizes resolution.clarify ahead of resolution.continued
  assert.equal(
    formatProposalStatusLabel({
      status: 'approved',
      mode: 'approval',
      payload: {
        clarify: true,
        resolution: { clarify: true, continued: true, stop_clarifying: false },
      },
    }),
    'approved · answers submitted'
  );
  assert.equal(
    formatProposalStatusLabel({
      status: 'approved',
      mode: 'approval',
      payload: {
        clarify: true,
        resolution: { clarify: true, continued: true, stop_clarifying: true },
      },
    }),
    'approved · proceeded to plan'
  );
  assert.equal(
    formatProposalStatusLabel({
      status: 'rejected',
      mode: 'approval',
      payload: {
        clarify: true,
        resolution: { outcome: 'dismissed' },
      },
    }),
    'dismissed'
  );
});

test('FEAT-112: pipelineProfile validates with HTTP 400 and flows end-to-end across REST routes, MemoryDbStore, and DbStore SQL parity', async () => {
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
      title: 'Pipeline Profile Target',
      status: 'todo',
    });
    const agent = await store.ensureProjectAgent('handoff');

    // 1. HTTP 400 on invalid pipelineProfile across /messages, /dispatch, /proposals (top-level & nested payload/metadata), /approve, and /settings/harness
    const badMsg = await fetch(`${baseUrl}/api/items/${item.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Handoff-CSRF': '1' },
      body: JSON.stringify({ action: 'orchestrate', content: 'Go', pipelineProfile: 'auto' }),
    });
    assert.equal(badMsg.status, 400);
    assert.equal((await badMsg.json()).code, 'INVALID_PIPELINE_PROFILE');

    const badDispatch = await fetch(`${baseUrl}/api/items/${item.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Handoff-CSRF': '1' },
      body: JSON.stringify({ action: 'orchestrate', metadata: { pipeline_profile: 'turbo' } }),
    });
    assert.equal(badDispatch.status, 400);
    assert.equal((await badDispatch.json()).code, 'INVALID_PIPELINE_PROFILE');

    const badPropNested = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Handoff-CSRF': '1' },
      body: JSON.stringify({
        mode: 'dispatch',
        itemId: agent.id,
        payload: { target_item_id: item.id, action: 'orchestrate', pipelineProfile: 'ultra' },
      }),
    });
    assert.equal(badPropNested.status, 400);
    assert.equal((await badPropNested.json()).code, 'INVALID_PIPELINE_PROFILE');

    const badHarness = await fetch(`${baseUrl}/api/settings/harness`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Handoff-CSRF': '1' },
      body: JSON.stringify({ orchestration: { pipelineProfile: 'invalid' } }),
    });
    assert.equal(badHarness.status, 400);
    assert.equal((await badHarness.json()).code, 'INVALID_PIPELINE_PROFILE');

    // 2. Valid PUT /api/settings/harness persists pipelineProfile & folds stages.plan
    const okHarness = await fetch(`${baseUrl}/api/settings/harness`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Handoff-CSRF': '1' },
      body: JSON.stringify({
        orchestration: { pipeline_profile: 'thorough', stages: { plan: { force: true } } },
      }),
    });
    assert.equal(okHarness.status, 200);
    const harnessJson = await okHarness.json();
    assert.equal(harnessJson.harnessSettings.orchestration.pipelineProfile, 'thorough');
    assert.equal(harnessJson.harnessSettings.orchestration.stages.explore.force, true);

    // 3. POST /api/items/:id/messages persists canonical session.metadata.pipeline_profile
    const okMsg = await fetch(`${baseUrl}/api/items/${item.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Handoff-CSRF': '1' },
      body: JSON.stringify({ action: 'orchestrate', content: 'Run fast', pipelineProfile: 'fast' }),
    });
    assert.equal(okMsg.status, 201);
    const msgJson = await okMsg.json();
    assert.equal(msgJson.session.metadata.pipeline_profile, 'fast');
    assert.equal(msgJson.session.metadata.pipelineProfile, undefined);
    assert.equal(msgJson.message.metadata.pipeline_profile, 'fast');

    // 4. POST /api/items/:id/dispatch persists canonical session.metadata.pipeline_profile
    const okDisp = await fetch(`${baseUrl}/api/items/${item.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Handoff-CSRF': '1' },
      body: JSON.stringify({ action: 'orchestrate', message: 'Run thorough', pipeline_profile: 'thorough' }),
    });
    assert.equal(okDisp.status, 201);
    const dispJson = await okDisp.json();
    assert.equal(dispJson.session.metadata.pipeline_profile, 'thorough');
    assert.equal(dispJson.message.metadata.pipeline_profile, 'thorough');

    // 5. POST /api/proposals (mode='dispatch') merges top-level pipelineProfile even when body.payload is supplied
    const okProp = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Handoff-CSRF': '1' },
      body: JSON.stringify({
        mode: 'dispatch',
        itemId: agent.id,
        pipelineProfile: 'fast',
        payload: { target_item_id: item.id, action: 'orchestrate', message: 'Ship slice' },
      }),
    });
    assert.equal(okProp.status, 201);
    const propJson = await okProp.json();
    assert.equal(propJson.proposal.payload.pipeline_profile, 'fast');
    assert.equal(propJson.proposal.payload.pipelineProfile, undefined);

    // 6. POST /api/proposals/:id/approve rejects invalid pipelineProfile with 400 and applies valid Dispatch Card override
    const badApprove = await fetch(`${baseUrl}/api/proposals/${propJson.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Handoff-CSRF': '1' },
      body: JSON.stringify({ pipelineProfile: 'bogus' }),
    });
    assert.equal(badApprove.status, 400);
    assert.equal((await badApprove.json()).code, 'INVALID_PIPELINE_PROFILE');

    const okApprove = await fetch(`${baseUrl}/api/proposals/${propJson.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Handoff-CSRF': '1' },
      body: JSON.stringify({ pipelineProfile: 'thorough' }),
    });
    assert.equal(okApprove.status, 200);
    const approveJson = await okApprove.json();
    assert.equal(approveJson.dispatchedSession.metadata.pipeline_profile, 'thorough');
    assert.equal(approveJson.proposal.payload.resolution.pipeline_profile, 'thorough');
    assert.equal(approveJson.proposal.payload.resolution.requested_pipeline_profile, 'fast');
    assert.equal(approveJson.proposal.payload.resolution.overridden, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // 7. DbStore SQL parity for Dispatch Card pipelineProfile override & 400-tagged invalid validation
  const queries = [];
  const fakePool = {
    async connect() {
      return {
        async query(sql, params) {
          queries.push({ sql, params });
          if (/^BEGIN|^COMMIT|^ROLLBACK/i.test(sql.trim())) return { rows: [] };
          if (sql.includes('FROM proposals WHERE id = $1 FOR UPDATE')) {
            return {
              rows: [
                {
                  id: 'prop-db-112',
                  mode: 'dispatch',
                  item_id: 'AGENT-HANDOFF',
                  session_id: null,
                  message_id: null,
                  title: 'Dispatch FEAT-112',
                  summary: 'Run pipeline',
                  author: 'agent:project',
                  status: 'pending',
                  payload: {
                    target_item_id: 'FEAT-112',
                    action: 'orchestrate',
                    message: 'Execute slice',
                    pipeline_profile: 'fast',
                    metadata: { batch_items: ['FEAT-112'] },
                  },
                },
              ],
            };
          }
          if (/FROM items\b[\s\S]*LOWER\((?:i\.)?id\)\s*=\s*LOWER\(\$1\)/i.test(sql)) {
            const reqId = String(params[0] || '');
            const isAgentRow = reqId.toUpperCase() === 'AGENT-HANDOFF';
            return {
              rows: [
                {
                  id: isAgentRow ? 'AGENT-HANDOFF' : 'FEAT-112',
                  project_slug: 'handoff',
                  type: isAgentRow ? 'agent' : 'feature',
                  status: 'todo',
                  priority: 'high',
                  title: isAgentRow ? 'Handoff Agent' : 'FEAT-112',
                  labels: [],
                  body: '',
                  code_branch: '',
                  code_pr: '',
                  chat_id: '',
                  chat_harness: '',
                  chat_pref_harness: '',
                  chat_model: '',
                  chat_effort: '',
                  created_at: new Date().toISOString(),
                  updated_at: new Date().toISOString(),
                },
              ],
            };
          }
          if (sql.includes('FROM projects WHERE slug = $1')) {
            return { rows: [{ default_harness: '', default_model: '', preferred_runner_id: '' }] };
          }
          if (sql.includes('FROM app_settings')) {
            return { rows: [] };
          }
          if (sql.includes('INSERT INTO agent_sessions')) {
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
                  created_at: new Date().toISOString(),
                  updated_at: new Date().toISOString(),
                },
              ],
            };
          }
          if (sql.includes('UPDATE proposals') && sql.includes("status = 'rejected'")) {
            return { rows: [] };
          }
          if (sql.includes('INSERT INTO messages')) {
            return {
              rows: [
                {
                  id: 1,
                  item_id: params[0],
                  session_id: params[1],
                  sender_type: params[2],
                  sender_name: params[3],
                  kind: params[4],
                  content: params[5],
                  metadata: JSON.parse(params[6]),
                  created_at: new Date().toISOString(),
                },
              ],
            };
          }
          if (sql.includes('UPDATE proposals') && sql.includes("status = 'approved'")) {
            return {
              rows: [
                {
                  id: params[0],
                  mode: 'dispatch',
                  item_id: 'AGENT-HANDOFF',
                  status: 'approved',
                  payload: JSON.parse(params[2]),
                  decision_note: params[3],
                  resolved_at: new Date().toISOString(),
                },
              ],
            };
          }
          return { rows: [] };
        },
        release() {},
      };
    },
    async query() {
      return { rows: [] };
    },
  };

  const dbStore = new DbStore(fakePool);
  await assert.rejects(
    () => dbStore.approveProposal('prop-db-112', { pipelineProfile: 'bad' }),
    (err) => err.status === 400 && err.code === 'INVALID_PIPELINE_PROFILE'
  );

  const dbApproved = await dbStore.approveProposal('prop-db-112', {
    pipelineProfile: 'thorough',
    author: 'alice',
  });
  assert.equal(dbApproved.dispatchedSession.metadata.pipeline_profile, 'thorough');
  assert.equal(dbApproved.proposal.payload.resolution.pipeline_profile, 'thorough');
  assert.equal(dbApproved.proposal.payload.resolution.requested_pipeline_profile, 'fast');
  assert.equal(dbApproved.proposal.payload.resolution.overridden, true);
  const insertSess = queries.find((q) => q.sql.includes('INSERT INTO agent_sessions'));
  assert.equal(JSON.parse(insertSess.params[11]).pipeline_profile, 'thorough');
});

test('FEAT-113: Dispatch Card profile selector (fast/standard/thorough), plan review health helper, resolved profile label, and app.js forwarding wiring', () => {
  assert.deepEqual(VALID_PIPELINE_PROFILES, ['fast', 'standard', 'thorough']);
  assert.equal(DEFAULT_PIPELINE_PROFILE, 'standard');
  assert.equal(normalizePipelineProfile('FAST'), 'fast');
  assert.equal(normalizePipelineProfile('invalid'), 'standard');
  assert.equal(isAgentTargetId('AGENT-HANDOFF'), true);
  assert.equal(isAgentTargetId('FEAT-113'), false);
  const profileOptsHtml = renderPipelineProfileOptionsHtml({ selected: 'fast' });
  assert.ok(profileOptsHtml.includes('<option value="fast" selected>Fast</option>'));
  assert.ok(profileOptsHtml.includes('<option value="standard">Standard</option>'));
  assert.ok(profileOptsHtml.includes('<option value="thorough">Thorough</option>'));

  // 1. Ticket dispatch card renders compact fast | standard | thorough selector defaulting to standard
  const defaultTicketDispatch = {
    id: 'prop-disp-default',
    mode: 'dispatch',
    status: 'pending',
    payload: { target_item_id: 'FEAT-113', action: 'orchestrate' },
  };
  const defaultBtns = renderProposalActionButtonsHtml(defaultTicketDispatch);
  assert.ok(defaultBtns.includes('data-dispatch-profile="prop-disp-default"'));
  assert.ok(defaultBtns.includes('<option value="fast">Fast</option>'));
  assert.ok(defaultBtns.includes('<option value="standard" selected>Standard</option>'));
  assert.ok(defaultBtns.includes('<option value="thorough">Thorough</option>'));
  assert.ok(!/\son[a-z]+\s*=/i.test(defaultBtns));
  assert.ok(!/\sstyle\s*=/i.test(defaultBtns));

  // Explicit payload.pipeline_profile preselects the matching option
  const thoroughDispatch = {
    id: 'prop-disp-thorough',
    mode: 'dispatch',
    status: 'pending',
    payload: { target_item_id: 'FEAT-113', action: 'orchestrate', pipeline_profile: 'thorough' },
  };
  const thoroughBtns = renderProposalActionButtonsHtml(thoroughDispatch);
  assert.ok(thoroughBtns.includes('<option value="thorough" selected>Thorough</option>'));

  // 2. Agent channel dispatch card omits [data-dispatch-profile]
  const agentDispatch = {
    id: 'prop-disp-agent',
    mode: 'dispatch',
    status: 'pending',
    payload: { target_item_id: 'AGENT-HANDOFF', action: 'message', pipeline_profile: 'fast' },
  };
  const agentBtns = renderProposalActionButtonsHtml(agentDispatch);
  assert.equal(agentBtns.includes('data-dispatch-profile='), false);

  // 3. Resolved dispatch status label includes profile
  const resolvedLabel = formatProposalStatusLabel({
    mode: 'dispatch',
    status: 'approved',
    payload: {
      resolution: {
        action: 'orchestrate',
        pipeline_profile: 'thorough',
        harness: 'agy',
        overridden: true,
      },
    },
  });
  assert.equal(resolvedLabel, 'approved · orchestrate · profile:thorough · agy (overridden)');

  // 4. getPlanReviewHealth & renderPlanReviewWarningHtml
  assert.equal(getPlanReviewHealth({ mode: 'plan', payload: { unreviewed_plan: true } }).status, 'unreviewed');
  assert.equal(
    getPlanReviewHealth(
      { mode: 'plan', payload: {} },
      { metadata: { orchestration: { reviewerVerdict: 'CHANGES_REQUESTED' } } }
    ).status,
    'changes_requested'
  );
  // Latest footer wins when an initial CHANGES_REQUESTED is superseded by APPROVE after revision
  assert.equal(
    getPlanReviewHealth({
      mode: 'plan',
      payload: {
        append_note:
          '> **Plan Review (`CHANGES_REQUESTED`):** fix A\n\n> **Plan Review (`APPROVE` after revision):** Verified.',
      },
    }).status,
    'approved'
  );
  assert.equal(
    renderPlanReviewWarningHtml({ mode: 'plan', payload: { plan_review_verdict: 'APPROVE' } }),
    ''
  );
  assert.ok(
    renderPlanReviewWarningHtml({ mode: 'plan', payload: { unreviewed_plan: true } }, null, {
      compact: true,
    }).includes('plan-review-pill is-unreviewed')
  );

  // 5. Static wiring verification in index.html & app.js
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  assert.ok(indexHtml.includes('id="chatPipelineProfileSelect"'));
  assert.ok(indexHtml.includes('data-pane-role="profileSelect"'));
  assert.ok(appJs.includes('data-dispatch-profile='));
  assert.ok(appJs.includes('approveOpts.pipelineProfile = normalizePipelineProfile('));
  assert.ok(appJs.includes('pipelineProfile: selectedPipelineProfile'));
  assert.ok(appJs.includes('syncChatPipelineProfileSelect'));
});

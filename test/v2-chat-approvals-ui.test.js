import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  getPlanMarkdownSource,
  extractDecisionLedgerCounts,
  renderDecisionLedgerSummaryPillsHtml,
  decorateDecisionLedgerHtml,
  getApprovalModeMeta,
  buildCompactApprovalMetaPillsHtml,
  renderCompactApprovalCardHtml,
  orderPendingProposals,
  renderPendingApprovalsStripHtml,
  renderProposalDiffTableHtml,
  renderAcpPermissionDetailHtml,
  renderDispatchDetailHtml,
  renderApprovalDetailModalHtml,
  createApprovalModalState,
  getApprovalRenderKey,
  openApprovalModalState,
  stepApprovalQueue,
  syncApprovalModalAfterUpdate,
  shouldHandleApprovalModalKeydown,
} from '../public/js/modules/chat-approvals-ui.js';
import { renderMarkdown, bindMarkdownEvents } from '../public/js/markdown-preview.js';
import {
  extractPlanFlowDiffFiles,
  computePlanDrift,
  bindChangeMapEvents,
  jumpToChangeMapFile,
} from '../public/js/modules/change-map-ui.js';
import {
  groupTimelineEntries,
  renderActivityGroupHtml,
  bindChatActivityEvents,
  createActivityExpandState,
} from '../public/js/modules/chat-activity.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const SAMPLE_HARNESSES = {
  defaultHarness: 'agy',
  harnesses: [
    {
      id: 'agy',
      name: 'Antigravity',
      installed: true,
      models: [{ id: 'pro', name: 'Pro' }],
      supportedEfforts: ['low', 'medium', 'high'],
    },
    {
      id: 'codex',
      name: 'Codex',
      installed: true,
      models: [{ id: 'gpt-5', name: 'GPT-5' }],
      supportedEfforts: ['medium', 'high'],
    },
  ],
};

function makeProposal(overrides = {}) {
  return {
    id: 'prop-1',
    item_id: 'FEAT-042',
    mode: 'update',
    title: 'Update FEAT-042 status and summary',
    summary: 'Marks FEAT-042 in progress and updates description.',
    author: 'agent:agy',
    status: 'pending',
    payload: { status: 'in_progress', priority: 'high' },
    itemDiffs: [
      {
        changes: [
          { field: 'status', before: 'todo', after: 'in_progress' },
          { field: 'priority', before: 'medium', after: 'high' },
        ],
      },
    ],
    created_at: '2026-12-25T18:00:00.000Z',
    resolved_at: null,
    decision_note: '',
    ...overrides,
  };
}

test('Compact inline cards render crisp 2-line pending layout with DOM anchors and Details button', () => {
  const prop = makeProposal({
    id: 'prop-update-1',
    mode: 'update',
    title: 'Move FEAT-042 to in_progress',
    summary: '**Important**: starting implementation on `v2` branch.',
  });
  const msg = { id: 101, kind: 'approval_request', content: prop.summary, created_at: prop.created_at };
  const html = renderCompactApprovalCardHtml(prop, msg, {
    harnessesCatalog: SAMPLE_HARNESSES,
    formatRelative: () => '2m ago',
  });

  assert.ok(html.includes('chat-approval-card'));
  assert.ok(html.includes('is-compact'));
  assert.ok(!html.includes('is-resolved-bar'));
  assert.ok(html.includes('data-approval-card="prop-update-1"'));
  assert.ok(html.includes('data-proposal-id="prop-update-1"'));
  assert.ok(html.includes('data-approval-msg-id="101"'));
  assert.ok(html.includes('chat-approval-compact-line1'));
  assert.ok(html.includes('chat-approval-compact-line2'));
  assert.ok(html.includes('status → in_progress'));
  assert.ok(html.includes('Important: starting implementation on v2 branch.'));
  assert.ok(html.includes('data-approve="prop-update-1"'));
  assert.ok(html.includes('data-dismiss="prop-update-1"'));
  assert.ok(html.includes('data-open-approval-detail="prop-update-1"'));
  assert.ok(html.includes('>Details<'));
  // Inline compact cards omit inline note input (kept inside detail modal)
  assert.ok(!html.includes('data-approval-note='));
  assert.ok(!/\son[a-z]+\s*=/i.test(html));
});

test('Compact inline cards auto-collapse resolved states (approved, rejected, dismissed, superseded) to 1-line quiet bars', () => {
  const cases = [
    {
      name: 'approved',
      prop: makeProposal({
        id: 'prop-app',
        status: 'approved',
        payload: { resolution: { created_item_id: 'FEAT-099' } },
      }),
      expectStatusClass: 'status-approved',
      expectOpen: 'data-open-item="FEAT-099"',
    },
    {
      name: 'rejected',
      prop: makeProposal({
        id: 'prop-rej',
        status: 'rejected',
        payload: {},
      }),
      expectStatusClass: 'status-rejected',
      expectOpen: 'data-open-item="FEAT-042"',
    },
    {
      name: 'dismissed',
      prop: makeProposal({
        id: 'prop-dis',
        status: 'rejected',
        payload: { resolution: { outcome: 'dismissed' } },
      }),
      expectStatusClass: 'status-dismissed',
      expectOpen: 'data-open-item="FEAT-042"',
    },
    {
      name: 'superseded',
      prop: makeProposal({
        id: 'prop-sup',
        status: 'rejected',
        payload: { resolution: { outcome: 'superseded', reason: 'newer plan' } },
      }),
      expectStatusClass: 'status-superseded',
      expectOpen: 'data-open-item="FEAT-042"',
    },
  ];

  for (const tc of cases) {
    const html = renderCompactApprovalCardHtml(tc.prop, null, {
      activeSession: tc.name === 'approved' ? { id: 'sess-live-1', status: 'running' } : null,
      formatRelative: () => '5m ago',
    });
    assert.ok(html.includes('is-resolved-bar'), `${tc.name} should render as 1-line resolved bar`);
    assert.ok(!html.includes('is-compact'), `${tc.name} should not use pending compact class`);
    assert.ok(html.includes(tc.expectStatusClass), `${tc.name} should include ${tc.expectStatusClass}`);
    assert.ok(html.includes(`data-approval-card="${tc.prop.id}"`));
    assert.ok(html.includes(tc.expectOpen), `${tc.name} should include Open link`);
    assert.ok(html.includes(`data-open-approval-detail="${tc.prop.id}"`));
    assert.ok(html.includes('>Details<'));
    assert.ok(!html.includes('data-approve='), `${tc.name} should not show pending approve actions`);
    if (tc.name === 'approved') {
      assert.ok(html.includes('data-cancel-session="sess-live-1"'));
    }
  }
});

test('Preserves FEAT-039 Agent Plan Card actions and FEAT-041 Ticket Plan Card actions in compact card and detail modal', () => {
  const agentPlan = makeProposal({
    id: 'prop-agent-plan',
    item_id: 'AGENT-HANDOFF',
    mode: 'plan',
    title: 'Research & Architecture Plan',
    summary: '## Proposed Split\n- Ticket A\n- Ticket B',
    payload: { plan_scope: 'agent', plan: '## Proposed Split\n- Ticket A\n- Ticket B' },
  });

  const agentCardHtml = renderCompactApprovalCardHtml(agentPlan);
  assert.ok(agentCardHtml.includes('Agent Plan'));
  assert.ok(agentCardHtml.includes('data-approve-create-tickets="prop-agent-plan"'));
  assert.ok(agentCardHtml.includes('Create Tickets from Plan'));
  assert.ok(agentCardHtml.includes('data-approve-kind="agent_plan"'));
  assert.ok(agentCardHtml.includes('Save Plan Only'));
  assert.ok(agentCardHtml.includes('data-dismiss="prop-agent-plan"'));

  const agentModal = renderApprovalDetailModalHtml({ prop: agentPlan, renderMarkdown });
  assert.ok(agentModal.headerHtml.includes('Agent Plan'));
  assert.ok(agentModal.bodyHtml.includes('Agent Research &amp; Plan'));
  assert.ok(agentModal.footerHtml.includes('Create Tickets from Plan'));
  assert.ok(agentModal.footerHtml.includes('Save Plan Only'));
  assert.ok(agentModal.footerHtml.includes('Dismiss'));

  const ticketPlan = makeProposal({
    id: 'prop-ticket-plan',
    item_id: 'FEAT-042',
    mode: 'plan',
    title: 'FEAT-042 Implementation Plan',
    summary: '1. Extract helper module\n2. Add modal',
    payload: { plan_scope: 'ticket' },
  });

  const ticketCardHtml = renderCompactApprovalCardHtml(ticketPlan);
  assert.ok(ticketCardHtml.includes('Ticket Plan'));
  assert.ok(ticketCardHtml.includes('data-approve-pipeline="prop-ticket-plan"'));
  assert.ok(ticketCardHtml.includes('Approve &amp; Run Pipeline'));
  assert.ok(ticketCardHtml.includes('data-approve-kind="plan"'));
  assert.ok(ticketCardHtml.includes('Save Plan Only'));
  assert.ok(ticketCardHtml.includes('data-dismiss="prop-ticket-plan"'));

  const ticketModal = renderApprovalDetailModalHtml({ prop: ticketPlan, renderMarkdown });
  assert.ok(ticketModal.headerHtml.includes('Ticket Plan'));
  assert.ok(ticketModal.bodyHtml.includes('Ticket Implementation Plan'));
  assert.ok(ticketModal.footerHtml.includes('Approve &amp; Run Pipeline'));
  assert.ok(ticketModal.footerHtml.includes('Save Plan Only'));
  assert.ok(ticketModal.footerHtml.includes('Dismiss'));
});

test('BUG-006 non-main base branch callout and PR/branch pills render on compact merge card and detail modal', () => {
  const mergeProp = makeProposal({
    id: 'prop-merge-v2',
    mode: 'merge',
    title: 'Merge PR #22 into v2',
    summary: 'All tests passed (320/320).',
    payload: {
      code_branch: 'feat/feat-042-chat-approvals-ui',
      target_branch: 'v2',
      code_pr: 'https://github.com/Breakpoint23/handoff/pull/22',
      verification: 'npm test passed',
    },
  });

  const compactHtml = renderCompactApprovalCardHtml(mergeProp);
  assert.ok(compactHtml.includes('merge-branch-pill is-non-main-target'));
  assert.ok(compactHtml.includes('feat/feat-042-chat-approvals-ui'));
  assert.ok(compactHtml.includes('<code>v2</code>'));
  assert.ok(compactHtml.includes('PR #22'));
  assert.ok(compactHtml.includes('data-approve-merge="prop-merge-v2"'));
  assert.ok(compactHtml.includes('data-request-changes="prop-merge-v2"'));

  const modal = renderApprovalDetailModalHtml({ prop: mergeProp, renderMarkdown });
  assert.ok(modal.bodyHtml.includes('merge-base-callout is-non-main'));
  assert.ok(modal.bodyHtml.includes('targeting non-main branch'));
  assert.ok(modal.bodyHtml.includes('PR #22'));
  assert.ok(modal.bodyHtml.includes('npm test passed'));
  assert.ok(modal.footerHtml.includes('data-approval-note="prop-merge-v2"'));
  assert.ok(modal.footerHtml.includes('data-approve-merge="prop-merge-v2"'));
  assert.ok(modal.footerHtml.includes('data-request-changes="prop-merge-v2"'));
});

test('Pinned pending-approvals strip hides at 0 and orders blockers ahead of suggestions when N > 0', () => {
  assert.equal(renderPendingApprovalsStripHtml([]), '');
  assert.equal(
    renderPendingApprovalsStripHtml([makeProposal({ id: 'p-done', status: 'approved' })]),
    ''
  );

  const pSuggest = makeProposal({
    id: 'p-suggest',
    mode: 'update',
    title: 'Update priority',
    created_at: '2026-12-25T18:10:00.000Z',
  });
  const pMerge = makeProposal({
    id: 'p-merge',
    mode: 'merge',
    title: 'Merge PR #19',
    payload: { code_branch: 'feat/a', target_branch: 'v2' },
    created_at: '2026-12-25T18:05:00.000Z',
  });
  const pAcp = makeProposal({
    id: 'p-acp',
    mode: 'approval',
    title: 'Permission: run_command',
    payload: { kind: 'acp_permission', toolName: 'run_command', command: 'npm test' },
    created_at: '2026-12-25T18:01:00.000Z',
  });

  const fixedNowMs = Date.parse('2026-12-25T19:00:00.000Z');
  const ordered = orderPendingProposals([pSuggest, pMerge, pAcp], { nowMs: fixedNowMs });
  assert.deepEqual(
    ordered.map((p) => p.id),
    ['p-acp', 'p-merge', 'p-suggest'],
    'ACP permissions should appear first, followed by merge/approval blockers, then suggestions'
  );

  const stripHtml = renderPendingApprovalsStripHtml([pSuggest, pMerge, pAcp], { nowMs: fixedNowMs });
  assert.ok(stripHtml.includes('3 pending approvals'));
  assert.ok(stripHtml.includes('has-blockers'));
  assert.ok(stripHtml.includes('data-open-approval-detail="p-acp"'));
  assert.ok(stripHtml.includes('data-jump-approval="p-acp"'));
  assert.ok(stripHtml.includes('data-review-all-approvals="true"'));
  assert.ok(stripHtml.includes('Review All (3)'));
  assert.ok(stripHtml.indexOf('p-acp') < stripHtml.indexOf('p-merge'));
  assert.ok(stripHtml.indexOf('p-merge') < stripHtml.indexOf('p-suggest'));
  assert.ok(!/\son[a-z]+\s*=/i.test(stripHtml));
});

test('Detail modal renders all 7 proposal modes (create, update, plan, merge, dispatch, approval, acp_permission)', () => {
  // 1. create
  const createProp = makeProposal({
    id: 'p-create',
    item_id: null,
    mode: 'create',
    title: 'Add dark mode toggle',
    summary: 'Creates a new feature ticket.',
    payload: { type: 'feature', priority: 'high', project: 'handoff', title: 'Add dark mode toggle', body: '## Goal\nToggle theme' },
    itemDiffs: [
      {
        changes: [
          { field: 'type', before: null, after: 'feature' },
          { field: 'priority', before: null, after: 'high' },
          { field: 'body', before: null, after: '## Goal\nToggle theme' },
        ],
      },
    ],
  });
  const createModal = renderApprovalDetailModalHtml({ prop: createProp, renderMarkdown });
  assert.ok(createModal.headerHtml.includes('New Ticket'));
  assert.ok(createModal.bodyHtml.includes('approval-diff-table'));
  assert.ok(createModal.bodyHtml.includes('<h2>Goal</h2>'));
  assert.ok(createModal.footerHtml.includes('Create Ticket'));
  assert.ok(createModal.footerHtml.includes('data-approval-note="p-create"'));

  // 2. update with before -> after diff table
  const updateProp = makeProposal({
    id: 'p-update',
    mode: 'update',
    title: 'Escalate priority',
    summary: 'Priority bump to critical.',
    itemDiffs: [
      {
        changes: [
          { field: 'priority', before: 'medium', after: 'critical' },
          { field: 'labels', before: ['ui'], after: ['ui', 'urgent'] },
        ],
      },
    ],
  });
  const diffHtml = renderProposalDiffTableHtml(updateProp, { renderMarkdown });
  assert.ok(diffHtml.includes('approval-diff-table'));
  assert.ok(diffHtml.includes('medium'));
  assert.ok(diffHtml.includes('critical'));
  assert.ok(diffHtml.includes('ui, urgent'));
  const updateModal = renderApprovalDetailModalHtml({ prop: updateProp, renderMarkdown });
  assert.ok(updateModal.bodyHtml.includes('Proposed Field Changes'));
  assert.ok(updateModal.footerHtml.includes('Apply Changes'));

  // 3. dispatch
  const dispatchProp = makeProposal({
    id: 'p-dispatch',
    mode: 'dispatch',
    title: 'Run pipeline on FEAT-042',
    summary: 'Dispatch FEAT-042 to implementer.',
    payload: {
      target_item_id: 'FEAT-042',
      action: 'orchestrate',
      harness: 'agy',
      model: 'pro',
      effort: 'high',
      instructions: 'Implement **FEAT-042** cleanly.',
    },
  });
  const dispatchDetail = renderDispatchDetailHtml(dispatchProp, { renderMarkdown });
  assert.ok(dispatchDetail.includes('data-open-item="FEAT-042"'));
  assert.ok(dispatchDetail.includes('Run Pipeline'));
  assert.ok(dispatchDetail.includes('<code>agy</code>'));
  assert.ok(dispatchDetail.includes('<code>pro</code>'));
  assert.ok(dispatchDetail.includes('<code>high</code>'));
  assert.ok(dispatchDetail.includes('<strong>'));
  assert.ok(dispatchDetail.includes('data-md-open-item="FEAT-042"'));
  const dispatchModal = renderApprovalDetailModalHtml({
    prop: dispatchProp,
    harnessesCatalog: SAMPLE_HARNESSES,
    renderMarkdown,
  });
  assert.ok(dispatchModal.bodyHtml.includes('Dispatch Payload'));
  assert.ok(dispatchModal.footerHtml.includes('data-approve-dispatch="p-dispatch"'));

  // 4. non-ACP approval
  const approvalProp = makeProposal({
    id: 'p-approval',
    mode: 'approval',
    title: 'Confirm database migration',
    summary: 'NEEDS APPROVAL: Should we add index on proposals(status)?',
    payload: { status: 'in_progress', append_note: 'Awaiting user decision' },
  });
  const approvalModal = renderApprovalDetailModalHtml({ prop: approvalProp, renderMarkdown });
  assert.ok(approvalModal.headerHtml.includes('Approval'));
  assert.ok(approvalModal.bodyHtml.includes('Should we add index'));
  assert.ok(approvalModal.footerHtml.includes('data-approve-continue="p-approval"'));
  assert.ok(approvalModal.footerHtml.includes('data-approve-note-only="p-approval"'));
  assert.ok(approvalModal.footerHtml.includes('data-reject="p-approval"'));
  assert.ok(approvalModal.footerHtml.includes('data-approval-note="p-approval"'));

  // 5. acp_permission
  const acpProp = makeProposal({
    id: 'p-acp',
    mode: 'approval',
    title: 'Permission: run_command',
    summary: 'Run npm test in workspace',
    payload: {
      kind: 'acp_permission',
      toolName: 'run_command',
      toolKind: 'execute',
      command: 'npm test -- --grep approvals',
      filePath: '/home/dev/github/handoff/test/v2-chat-approvals-ui.test.js',
      description: 'Execute unit tests for approvals UI',
      rawInput: { cwd: '/home/dev/github/handoff', timeoutMs: 30000 },
      options: [
        { optionId: 'opt-once', kind: 'allow_once', name: 'Allow Once' },
        { optionId: 'opt-always', kind: 'allow_always', name: 'Allow Always' },
        { optionId: 'opt-deny', kind: 'reject_once', name: 'Deny' },
      ],
    },
  });
  const acpDetail = renderAcpPermissionDetailHtml(acpProp);
  assert.ok(acpDetail.includes('Tool: run_command'));
  assert.ok(acpDetail.includes('Kind: execute'));
  assert.ok(acpDetail.includes('npm test -- --grep approvals'));
  assert.ok(acpDetail.includes('/home/dev/github/handoff/test/v2-chat-approvals-ui.test.js'));
  assert.ok(acpDetail.includes('timeoutMs'));
  assert.ok(acpDetail.includes('Allow Once'));
  assert.ok(acpDetail.includes('Allow Always'));
  assert.ok(acpDetail.includes('Deny'));

  const acpModal = renderApprovalDetailModalHtml({ prop: acpProp, renderMarkdown });
  assert.ok(acpModal.headerHtml.includes('Permission'));
  assert.ok(acpModal.bodyHtml.includes('approval-acp-detail'));
  assert.ok(acpModal.footerHtml.includes('data-perm-approve="p-acp"'));
  assert.ok(acpModal.footerHtml.includes('data-perm-reject="p-acp"'));
  assert.ok(!acpModal.footerHtml.includes('data-approval-note='));
  assert.ok(acpModal.footerHtml.includes('data-close-approval-detail="true"'));
  assert.ok(!acpModal.footerHtml.includes('data-close-modal='));
});

test('Queue navigation, auto-advance, auto-close, and render fingerprint stability', () => {
  const p1 = makeProposal({ id: 'p-1', mode: 'approval', title: 'Blocker 1', created_at: '2026-12-25T18:01:00.000Z' });
  const p2 = makeProposal({ id: 'p-2', mode: 'update', title: 'Update 2', created_at: '2026-12-25T18:02:00.000Z' });
  const p3 = makeProposal({ id: 'p-3', mode: 'create', title: 'Create 3', created_at: '2026-12-25T18:03:00.000Z' });

  let modalState = createApprovalModalState();
  assert.equal(modalState.open, false);

  // Open queue mode ("Review All")
  modalState = openApprovalModalState(modalState, {
    pendingIds: ['p-1', 'p-3', 'p-2'],
    queueMode: true,
  });
  assert.equal(modalState.open, true);
  assert.equal(modalState.queueMode, true);
  assert.equal(modalState.activeProposalId, 'p-1');
  assert.equal(modalState.index, 0);

  // Render queue nav (1 of 3)
  const nav1 = renderApprovalDetailModalHtml({
    prop: p1,
    queueIndex: modalState.index,
    queueTotal: modalState.queueIds.length,
    queueMode: modalState.queueMode,
  });
  assert.ok(nav1.queueNavHtml.includes('1 of 3'));
  assert.ok(nav1.queueNavHtml.includes('data-approval-queue-step="-1"'));
  assert.ok(nav1.queueNavHtml.includes('data-approval-queue-step="1"'));

  // Step forward -> p-3, clamp at bounds
  modalState = stepApprovalQueue(modalState, 1);
  assert.equal(modalState.activeProposalId, 'p-3');
  assert.equal(modalState.index, 1);

  modalState = stepApprovalQueue(modalState, 1);
  assert.equal(modalState.activeProposalId, 'p-2');
  assert.equal(modalState.index, 2);

  // Out-of-bounds step returns same state
  const sameState = stepApprovalQueue(modalState, 1);
  assert.equal(sameState, modalState);

  // Step back -> p-3
  modalState = stepApprovalQueue(modalState, -1);
  assert.equal(modalState.activeProposalId, 'p-3');
  assert.equal(modalState.index, 1);

  // Render key stays identical when another proposal changes (so draft note & scroll are preserved)
  const keyBefore = getApprovalRenderKey(p3, null, null);
  const syncOtherResolved = syncApprovalModalAfterUpdate(
    modalState,
    [{ ...p1, status: 'approved' }, p2, p3]
  );
  assert.equal(syncOtherResolved.shouldClose, false);
  assert.equal(syncOtherResolved.advanced, false);
  assert.equal(syncOtherResolved.state.activeProposalId, 'p-3');
  assert.deepEqual(syncOtherResolved.state.queueIds, ['p-3', 'p-2']);
  assert.equal(syncOtherResolved.state.index, 0);
  const keyAfter = getApprovalRenderKey(p3, null, null);
  assert.equal(keyBefore, keyAfter, 'Render key must not change when only queue length/index changes');

  // Resolving active proposal in queue mode auto-advances to next pending proposal
  const syncAdvance = syncApprovalModalAfterUpdate(
    syncOtherResolved.state,
    [{ ...p1, status: 'approved' }, p2, { ...p3, status: 'approved' }]
  );
  assert.equal(syncAdvance.shouldClose, false);
  assert.equal(syncAdvance.advanced, true);
  assert.equal(syncAdvance.state.activeProposalId, 'p-2');
  assert.equal(syncAdvance.state.index, 0);

  // Resolving final pending proposal in queue mode signals auto-close
  const syncClose = syncApprovalModalAfterUpdate(
    syncAdvance.state,
    [
      { ...p1, status: 'approved' },
      { ...p2, status: 'approved' },
      { ...p3, status: 'approved' },
    ]
  );
  assert.equal(syncClose.shouldClose, true);
  assert.equal(syncClose.state.open, false);

  // Single-card mode preserves resolved card instead of closing
  let singleState = openApprovalModalState(createApprovalModalState(), {
    proposalId: 'p-2',
    pendingIds: ['p-2'],
    queueMode: false,
  });
  const syncSingle = syncApprovalModalAfterUpdate(singleState, [{ ...p2, status: 'approved' }]);
  assert.equal(syncSingle.shouldClose, false);
  assert.equal(syncSingle.state.open, true);
  assert.equal(syncSingle.state.activeProposalId, 'p-2');
  assert.deepEqual(syncSingle.state.queueIds, []);

  // Render key changes when active proposal status changes
  assert.notEqual(
    getApprovalRenderKey(p2, null, null),
    getApprovalRenderKey({ ...p2, status: 'approved' }, null, null)
  );
});

test('Safe keyboard handler supports Esc close and ArrowLeft/ArrowRight only when not focused in inputs', () => {
  const closed = createApprovalModalState();
  assert.equal(shouldHandleApprovalModalKeydown({ key: 'Escape' }, closed), null);

  const openMulti = openApprovalModalState(closed, {
    pendingIds: ['p-1', 'p-2'],
    queueMode: true,
  });

  assert.equal(shouldHandleApprovalModalKeydown({ key: 'Escape' }, openMulti), 'close');
  // Esc closes even if focus is inside an input
  assert.equal(
    shouldHandleApprovalModalKeydown({ key: 'Escape', target: { tagName: 'INPUT' } }, openMulti),
    'close'
  );
  assert.equal(shouldHandleApprovalModalKeydown({ key: 'ArrowRight' }, openMulti), 'next');
  assert.equal(shouldHandleApprovalModalKeydown({ key: 'ArrowLeft' }, openMulti), 'prev');

  // Modifier keys disable Arrow navigation
  assert.equal(
    shouldHandleApprovalModalKeydown({ key: 'ArrowRight', metaKey: true }, openMulti),
    null
  );
  assert.equal(
    shouldHandleApprovalModalKeydown({ key: 'ArrowLeft', ctrlKey: true }, openMulti),
    null
  );

  // Editable target or activeElement blocks ArrowLeft/ArrowRight
  assert.equal(
    shouldHandleApprovalModalKeydown({ key: 'ArrowLeft', target: { tagName: 'INPUT' } }, openMulti),
    null
  );
  assert.equal(
    shouldHandleApprovalModalKeydown({ key: 'ArrowRight', target: { tagName: 'TEXTAREA' } }, openMulti),
    null
  );
  assert.equal(
    shouldHandleApprovalModalKeydown(
      { key: 'ArrowRight', target: { tagName: 'DIV' } },
      openMulti,
      { tagName: 'SELECT' }
    ),
    null
  );
  assert.equal(
    shouldHandleApprovalModalKeydown(
      { key: 'ArrowLeft', target: { tagName: 'DIV', isContentEditable: true } },
      openMulti
    ),
    null
  );

  // Single item queue ignores Arrow keys
  const openSingle = openApprovalModalState(closed, {
    pendingIds: ['p-1'],
    queueMode: true,
  });
  assert.equal(shouldHandleApprovalModalKeydown({ key: 'ArrowRight' }, openSingle), null);
});

test('XSS escaping and unsafe URL blocking across compact cards, pending strip, and detail modal', () => {
  const malicious = makeProposal({
    id: 'prop-"xss',
    item_id: 'FEAT-<1>',
    mode: 'merge',
    title: '<img src=x onerror=alert(1)> Evil Title',
    summary: '<script>alert(1)</script> summary',
    author: '<b>bad</b>',
    payload: {
      code_branch: 'feat/<script>',
      target_branch: 'v2"onload=x',
      code_pr: 'javascript:alert(1)',
      verification: '<svg onload=alert(1)>',
    },
  });

  const compact = renderCompactApprovalCardHtml(malicious);
  const strip = renderPendingApprovalsStripHtml([malicious]);
  const modal = renderApprovalDetailModalHtml({ prop: malicious, renderMarkdown });
  const combined = [compact, strip, modal.headerHtml, modal.queueNavHtml, modal.bodyHtml, modal.footerHtml].join('\n');

  assert.ok(!combined.includes('<script>'));
  assert.ok(!combined.includes('<img '));
  assert.ok(!combined.includes('<svg onload'));
  assert.ok(combined.includes('&lt;svg onload=alert(1)&gt;'));
  assert.ok(combined.includes('&lt;img '));
  assert.ok(combined.includes('&lt;script&gt;'));
  assert.ok(combined.includes('prop-&quot;xss'));
  assert.ok(combined.includes('v2&quot;onload=x'));
  assert.ok(!combined.includes('javascript:alert'));
  // Strip quoted attribute values and verify no real HTML tag carries an inline on*= attribute
  const withoutQuotedAttrVals = combined.replace(/"[^"]*"/g, '""');
  assert.ok(!/<[a-z][^>]*\son[a-z]+\s*=/i.test(withoutQuotedAttrVals));

  // Verify meta pills & mode meta handle missing/null cleanly
  assert.equal(buildCompactApprovalMetaPillsHtml(null), '');
  assert.equal(getApprovalModeMeta(null).key, 'update');
});

test('Strict CSP compliance: zero inline event handlers in chat-approvals-ui.js, index.html, and no data-close-modal on approvalDetailModal', () => {
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const helperSrc = fs.readFileSync(path.join(ROOT, 'public/js/modules/chat-approvals-ui.js'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');

  // Required DOM mount points in public/index.html
  for (const id of [
    'chatPendingApprovalsStrip',
    'approvalDetailModal',
    'approvalDetailHeader',
    'approvalDetailQueueNav',
    'approvalDetailBody',
    'approvalDetailFooter',
    'btnCloseApprovalDetail',
  ]) {
    assert.ok(indexHtml.includes(`id="${id}"`), `Expected id="${id}" in public/index.html`);
  }

  // Dedicated close attribute prevents duplicate/desynced generic closeModal listener
  assert.ok(indexHtml.includes('data-close-approval-detail="true"'));
  assert.ok(!indexHtml.includes('data-close-modal="approvalDetailModal"'));

  // Zero inline on* event handlers across HTML & JS
  assert.ok(!/\son[a-z]+\s*=/i.test(indexHtml), 'public/index.html must not contain inline on* handlers');
  assert.ok(!/\son[a-z]+\s*=/i.test(helperSrc), 'chat-approvals-ui.js must not contain inline on* handlers');
  assert.ok(!/onclick\s*=|onchange\s*=|onsubmit\s*=|onerror\s*=/i.test(appSrc), 'app.js must not emit inline handlers');
});

test('FEAT-044 folded resolved approvals preserve Details modal trigger, Open links, CSP/XSS safety, and active Stop Run breakout', () => {
  const approvedProp = makeProposal({
    id: 'prop-folded-1',
    mode: 'create',
    title: 'Create <script>alert(1)</script> ticket',
    summary: 'Created ticket for follow-up work.',
    status: 'approved',
    decision_note: 'Looks good!',
    payload: { resolution: { created_item_id: 'FEAT-108' } },
  });
  const activeDispatchedProp = makeProposal({
    id: 'prop-live-run',
    mode: 'dispatch',
    title: 'Run pipeline on FEAT-108',
    status: 'approved',
    payload: {
      target_item_id: 'FEAT-108',
      resolution: { target_item_id: 'FEAT-108', dispatched_session_id: 'sess-live-run' },
    },
  });
  const pendingProp = makeProposal({
    id: 'prop-still-pending',
    mode: 'merge',
    title: 'Merge PR #44 into v2',
    status: 'pending',
    payload: { code_branch: 'feat/feat-044', target_branch: 'v2' },
  });

  const proposalMap = new Map([
    [approvedProp.id, approvedProp],
    [activeDispatchedProp.id, activeDispatchedProp],
    [pendingProp.id, pendingProp],
  ]);

  const messages = [
    {
      id: 701,
      session_id: 's-coord',
      sender_type: 'agent',
      sender_name: 'read_file',
      kind: 'tool_call',
      content: 'read_file',
      metadata: { tool: 'read_file', call_id: 'tc-1', input: { Path: 'public/js/app.js' } },
    },
    {
      id: 702,
      session_id: 's-coord',
      sender_type: 'agent',
      sender_name: 'agy',
      kind: 'approval_request',
      content: approvedProp.summary,
      metadata: { proposal_id: approvedProp.id, mode: 'create', status: 'approved' },
    },
    {
      id: 703,
      session_id: 's-coord',
      sender_type: 'agent',
      sender_name: 'agy',
      kind: 'approval_request',
      content: 'Dispatched FEAT-108',
      metadata: { proposal_id: activeDispatchedProp.id, mode: 'dispatch', status: 'approved' },
    },
    {
      id: 704,
      session_id: 's-coord',
      sender_type: 'agent',
      sender_name: 'agy',
      kind: 'approval_request',
      content: 'Ready to merge',
      metadata: { proposal_id: pendingProp.id, mode: 'merge', status: 'pending' },
    },
  ];

  // Clean mode: #701 + #702 fold together; #703 (active dispatched_session_id) and #704 (pending) break out
  const cleanEntries = groupTimelineEntries(messages, {
    proposalMap,
    activeSessionIds: new Set(['s-coord']),
    activeDispatchedSessionIds: new Set(['s-coord', 'sess-live-run']),
    viewMode: 'clean',
  });

  assert.equal(cleanEntries.length, 3);
  assert.equal(cleanEntries[0].type, 'activity_group');
  assert.equal(cleanEntries[0].steps.length, 2);
  assert.equal(cleanEntries[0].steps[1].category, 'approval');
  assert.equal(cleanEntries[0].steps[1].hasResult, true);
  assert.equal(cleanEntries[0].steps[1].status, 'done');

  assert.equal(cleanEntries[1].type, 'message');
  assert.equal(cleanEntries[1].message.id, 703);
  assert.equal(cleanEntries[2].type, 'message');
  assert.equal(cleanEntries[2].message.id, 704);

  // Rendered folded approval preserves Details trigger, Open FEAT-108 link, decision note, and XSS/CSP safety
  const html = renderActivityGroupHtml(cleanEntries[0], {
    expandState: createActivityExpandState(),
    renderMarkdown,
  });
  assert.ok(html.includes('data-open-approval-detail="prop-folded-1"'));
  assert.ok(html.includes('data-approval-msg-id="702"'));
  assert.ok(html.includes('data-open-item="FEAT-108"'));
  assert.ok(html.includes('Looks good!'));
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  const withoutQuotedVals = html.replace(/"[^"]*"/g, '""');
  assert.ok(!/<[a-z][^>]*\son[a-z]+\s*=/i.test(withoutQuotedVals));

  // bindChatActivityEvents prevents <details> toggle on Details button click while letting click bubble to #chatPane
  const detailClickHandlers = [];
  const fakeDetailBtn = {
    addEventListener(type, fn) {
      if (type === 'click') detailClickHandlers.push(fn);
    },
  };
  const fakeContainer = {
    querySelectorAll(selector) {
      if (selector.includes('[data-open-approval-detail]')) return [fakeDetailBtn];
      return [];
    },
  };
  bindChatActivityEvents(fakeContainer, { expandState: createActivityExpandState() });
  assert.equal(detailClickHandlers.length, 1);

  let prevented = false;
  let stopped = false;
  detailClickHandlers[0]({
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
  });
  assert.equal(prevented, true, 'Details button inside <summary> should prevent toggling <details>');
  assert.equal(stopped, false, 'Details button click must bubble to #chatPane delegated modal opener');
});

// ---- FEAT-047: Compact Merge Change Map Pills, Drift Authority & Jump-to-Diff ----

test('FEAT-047: buildCompactApprovalMetaPillsHtml renders layer summary & risk pills and renderApprovalDetailModalHtml renders full Change Map with drift', () => {
  const mergeProp = {
    id: 'prop-merge-ui-1',
    item_id: 'FEAT-047',
    mode: 'merge',
    status: 'pending',
    title: 'Merge FEAT-047',
    summary: 'Ready to merge',
    payload: {
      code_branch: 'feat/feat-047',
      target_branch: 'v2',
      code_pr: 'https://github.com/Breakpoint23/handoff/pull/47',
      change_map: {
        baseRef: 'v2',
        headSha: 'f00ba12',
        totals: { files: 3, additions: 85, deletions: 12, binaryFiles: 0 },
        layers: {
          schema: { files: 1, additions: 25, deletions: 0 },
          backend: { files: 1, additions: 40, deletions: 10 },
          frontend: { files: 1, additions: 20, deletions: 2 },
          tests: { files: 0, additions: 0, deletions: 0 },
          config: { files: 0, additions: 0, deletions: 0 },
        },
        files: [
          {
            path: 'src/core/git-delivery.js',
            status: 'M',
            layer: 'backend',
            additions: 40,
            deletions: 10,
            binary: false,
            patch: '@@ -1,1 +1,2 @@\n+export function buildGitChangeMap() {}',
          },
          {
            path: 'src/db/migrations/004_x.sql',
            status: 'A',
            layer: 'schema',
            additions: 25,
            deletions: 0,
            binary: false,
            patch: '@@ -0,0 +1,1 @@\n+SELECT 1;',
          },
          {
            path: 'public/js/app.js',
            status: 'M',
            layer: 'frontend',
            additions: 20,
            deletions: 2,
            binary: false,
            patch: '@@ -1,1 +1,1 @@\n+bindChangeMapEvents();',
          },
        ],
        truncatedCount: 0,
        risks: [
          {
            code: 'schema_migration',
            severity: 'high',
            label: 'Schema / DB Migration',
            detail: '1 SQL file modified',
            files: ['src/db/migrations/004_x.sql'],
          },
        ],
      },
    },
  };

  // Compact inline pills
  const compactHtml = buildCompactApprovalMetaPillsHtml(mergeProp);
  assert.ok(compactHtml.includes('+85'));
  assert.ok(compactHtml.includes('-12'));
  assert.ok(compactHtml.includes('3f'));
  assert.ok(compactHtml.includes('Schema 1'));
  assert.ok(compactHtml.includes('Backend 1'));
  assert.ok(compactHtml.includes('Frontend 1'));
  assert.ok(compactHtml.includes('⚠ 1 risk'));
  assert.ok(!compactHtml.includes('Tests '));

  // Full detail modal with drift cross-check
  const modal = renderApprovalDetailModalHtml({
    prop: mergeProp,
    planFlowFiles: [{ path: 'src/core/git-delivery.js', status: 'modified', label: 'Git Engine' }],
    renderMarkdown,
  });
  assert.ok(modal.bodyHtml.includes('Layered Change Map'));
  assert.ok(modal.bodyHtml.includes('1 verified in diff'));
  assert.ok(modal.bodyHtml.includes('2 unplanned touches'));
  assert.ok(modal.bodyHtml.includes('data-cm-file="src/core/git-delivery.js"'));
  const withoutQuotedVals = modal.bodyHtml.replace(/"[^"]*"/g, '""');
  assert.ok(!/<[a-z][^>]*\son[a-z]+\s*=/i.test(withoutQuotedVals));
});

test('FEAT-047: extractPlanFlowDiffFiles excludes rejected/dismissed/superseded/pending plan proposals and uses authoritative approved plan', () => {
  const makeFlowMd = (file) =>
    '```flow-diff\n' +
    JSON.stringify({
      title: 'Flow',
      nodes: [{ id: 'a', label: 'Step', kind: 'process', status: 'modified', file }],
      edges: [],
    }) +
    '\n```';

  const rejectedPlan = {
    id: 'plan-rejected',
    mode: 'plan',
    status: 'rejected',
    created_at: '2026-01-02T00:00:00Z',
    payload: { plan: makeFlowMd('src/should-not-appear-rejected.js') },
  };
  const supersededPlan = {
    id: 'plan-superseded',
    mode: 'plan',
    status: 'rejected',
    created_at: '2026-01-03T00:00:00Z',
    payload: {
      plan: makeFlowMd('src/should-not-appear-superseded.js'),
      resolution: { outcome: 'superseded' },
    },
  };
  const pendingPlan = {
    id: 'plan-pending',
    mode: 'plan',
    status: 'pending',
    created_at: '2026-01-04T00:00:00Z',
    payload: { plan: makeFlowMd('src/should-not-appear-pending.js') },
  };

  const messagesWithOnlyNonApproved = [
    {
      id: 1,
      sender_type: 'agent',
      kind: 'approval_request',
      content: makeFlowMd('src/should-not-appear-rejected.js'),
      metadata: { proposal_id: 'plan-rejected', mode: 'plan', status: 'rejected' },
    },
    {
      id: 2,
      sender_type: 'agent',
      kind: 'approval_request',
      content: makeFlowMd('src/should-not-appear-pending.js'),
      metadata: { proposal_id: 'plan-pending', mode: 'plan', status: 'pending' },
    },
  ];

  // With zero approved plan proposals and only approval_request messages, must return empty
  const noneExtracted = extractPlanFlowDiffFiles(messagesWithOnlyNonApproved, [
    rejectedPlan,
    supersededPlan,
    pendingPlan,
  ]);
  assert.deepEqual(noneExtracted, []);

  // Once an approved plan exists, extract ONLY from the newest approved plan (normalizing ./ and :line)
  const approvedPlan = {
    id: 'plan-approved',
    mode: 'plan',
    status: 'approved',
    created_at: '2026-01-01T12:00:00Z',
    resolved_at: '2026-01-01T12:05:00Z',
    payload: { plan: makeFlowMd('./src/core/git-delivery.js:42') },
  };
  const extracted = extractPlanFlowDiffFiles(messagesWithOnlyNonApproved, [
    rejectedPlan,
    supersededPlan,
    pendingPlan,
    approvedPlan,
  ]);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].path, 'src/core/git-delivery.js');

  const drift = computePlanDrift(
    {
      files: [
        { path: 'src/core/git-delivery.js', status: 'M', layer: 'backend' },
        { path: 'src/unplanned.js', status: 'M', layer: 'backend' },
      ],
    },
    extracted
  );
  assert.equal(drift.verifiedCount, 1);
  assert.equal(drift.unplannedCount, 1);
  assert.ok(drift.verifiedFiles.has('src/core/git-delivery.js'));
  assert.ok(drift.unplannedFiles.has('src/unplanned.js'));

  // Production runner shape: approved Plan v1 stores full plan in payload.append_note past 800 chars,
  // summary & approval_request are truncated at 800 chars, while a later rejected Plan v2 also persisted
  // a full `kind: 'plan'` agent chat message sharing `session_id: 'sess-plan-v2'`.
  const longProse = 'Detailed architecture context. '.repeat(35); // > 1000 chars
  const planV1Full = `#### Proposed Plan\n\n${longProse}\n\n${makeFlowMd('src/core/from-append-note.js')}`;
  const planV2Full = `#### Proposed Plan v2\n\n${makeFlowMd('src/core/rejected-v2-leak.js')}`;

  const approvedV1RunnerShape = {
    id: 'plan-v1-approved',
    session_id: 'sess-plan-v1',
    mode: 'plan',
    status: 'approved',
    created_at: '2026-01-05T10:00:00Z',
    resolved_at: '2026-01-05T10:05:00Z',
    summary: planV1Full.slice(0, 800),
    payload: { append_note: planV1Full },
  };
  const rejectedV2RunnerShape = {
    id: 'plan-v2-rejected',
    session_id: 'sess-plan-v2',
    mode: 'plan',
    status: 'rejected',
    created_at: '2026-01-05T11:00:00Z',
    summary: planV2Full.slice(0, 800),
    payload: { append_note: planV2Full },
  };
  const runnerMessages = [
    {
      id: 10,
      session_id: 'sess-plan-v1',
      sender_type: 'agent',
      kind: 'approval_request',
      content: planV1Full.slice(0, 800),
      metadata: { proposal_id: 'plan-v1-approved', mode: 'plan', status: 'approved' },
    },
    {
      id: 11,
      session_id: 'sess-plan-v2',
      sender_type: 'agent',
      kind: 'plan',
      content: planV2Full,
    },
    {
      id: 12,
      session_id: 'sess-plan-v2',
      sender_type: 'agent',
      kind: 'approval_request',
      content: planV2Full.slice(0, 800),
      metadata: { proposal_id: 'plan-v2-rejected', mode: 'plan', status: 'rejected' },
    },
    {
      id: 13,
      session_id: 'sess-orphan-plan',
      sender_type: 'agent',
      kind: 'plan',
      content: makeFlowMd('src/core/unapproved-orphan-plan.js'),
    },
  ];

  // Must extract Plan v1 from payload.append_note and ignore rejected Plan v2's `kind: 'plan'` message
  const fromRunnerApproved = extractPlanFlowDiffFiles(runnerMessages, [
    approvedV1RunnerShape,
    rejectedV2RunnerShape,
  ]);
  assert.deepEqual(
    fromRunnerApproved.map((f) => f.path),
    ['src/core/from-append-note.js']
  );

  // With only rejected Plan v2 and unapproved `kind: 'plan'` messages, must return [] (zero leakage)
  const fromOnlyRejectedPlanMsgs = extractPlanFlowDiffFiles(runnerMessages, [
    rejectedV2RunnerShape,
  ]);
  assert.deepEqual(fromOnlyRejectedPlanMsgs, []);

  // Approved plan whose flow-diff only lives in its linked `kind: 'plan'` message (same session_id)
  const approvedLinkedOnly = {
    id: 'plan-linked-msg',
    session_id: 'sess-approved-plan-msg',
    mode: 'plan',
    status: 'approved',
    created_at: '2026-01-06T00:00:00Z',
    summary: 'Short summary',
    payload: {},
  };
  const linkedPlanExtracted = extractPlanFlowDiffFiles(
    [
      {
        id: 20,
        session_id: 'sess-approved-plan-msg',
        sender_type: 'agent',
        kind: 'plan',
        content: makeFlowMd('src/core/from-linked-plan-msg.js'),
      },
    ],
    [approvedLinkedOnly]
  );
  assert.deepEqual(
    linkedPlanExtracted.map((f) => f.path),
    ['src/core/from-linked-plan-msg.js']
  );
});

test('FEAT-047: bindMarkdownEvents forwards onJumpToDiffFile and bindChangeMapEvents filters & jumpToChangeMapFile expands target row', async () => {
  // 1. bindMarkdownEvents -> handleVisualPreviewClick -> onJumpToDiffFile
  let clickListener = null;
  const fakeMdContainer = {
    addEventListener(type, fn) {
      if (type === 'click') clickListener = fn;
    },
  };
  const jumpedPaths = [];
  bindMarkdownEvents(fakeMdContainer, {
    onJumpToDiffFile: (filePath) => jumpedPaths.push(filePath),
  });
  assert.ok(clickListener, 'click listener should be attached');

  const jumpBtn = { dataset: { cmJumpFile: 'src/core/git-delivery.js' } };
  await clickListener({
    target: {
      closest(selector) {
        if (selector === '[data-cm-jump-file]') return jumpBtn;
        return null;
      },
    },
    preventDefault() {},
    stopPropagation() {},
  });
  assert.deepEqual(jumpedPaths, ['src/core/git-delivery.js']);

  // 2. bindChangeMapEvents filtering + jumpToChangeMapFile
  const makeClassList = (initial = []) => {
    const set = new Set(initial);
    return {
      add: (c) => set.add(c),
      remove: (c) => set.delete(c),
      toggle: (c, force) => (force === undefined ? (set.has(c) ? set.delete(c) : set.add(c)) : force ? set.add(c) : set.delete(c)),
      contains: (c) => set.has(c),
    };
  };

  const tabAll = { dataset: { cmFilter: 'all' }, classList: makeClassList(['active']), setAttribute() {} };
  const tabSchema = { dataset: { cmFilter: 'schema' }, classList: makeClassList(), setAttribute() {} };
  const tabUnplanned = { dataset: { cmFilter: 'unplanned' }, classList: makeClassList(), setAttribute() {} };

  let scrolled = false;
  const rowSchema = {
    dataset: { cmFile: 'src/db/migrations/004_x.sql', cmLayer: 'schema', cmDrift: 'verified' },
    classList: makeClassList(),
    open: false,
    setAttribute() {},
    scrollIntoView() {
      scrolled = true;
    },
  };
  const rowBackend = {
    dataset: {
      cmFile: 'src/core/git-delivery.js',
      cmOldFile: 'src/core/legacy-delivery.js',
      cmLayer: 'backend',
      cmDrift: 'unplanned',
    },
    classList: makeClassList(),
    open: false,
    setAttribute() {},
    scrollIntoView() {
      scrolled = true;
    },
  };

  const panel = {
    dataset: { cmRoot: '1' },
    querySelectorAll(sel) {
      if (sel === '[data-cm-filter]') return [tabAll, tabSchema, tabUnplanned];
      if (sel === '.cm-file-row') return [rowSchema, rowBackend];
      return [];
    },
  };
  rowSchema.closest = () => panel;
  rowBackend.closest = () => panel;

  let cmClickHandler = null;
  const cmContainer = {
    addEventListener(type, fn) {
      if (type === 'click') cmClickHandler = fn;
    },
    querySelectorAll(sel) {
      if (sel === '.cm-file-row') return [rowSchema, rowBackend];
      return [];
    },
    querySelector(sel) {
      if (sel === '[data-cm-root]') return panel;
      return null;
    },
  };

  bindChangeMapEvents(cmContainer);
  assert.ok(cmClickHandler);

  // Filter to schema: backend row hidden
  cmClickHandler({
    target: {
      closest(sel) {
        if (sel === '[data-cm-filter]') return { ...tabSchema, closest: () => panel };
        return null;
      },
    },
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(rowSchema.classList.contains('hidden'), false);
  assert.equal(rowBackend.classList.contains('hidden'), true);

  // Jump to backend file resets filter to 'all', unhides row, opens <details>, and scrolls
  const found = jumpToChangeMapFile(cmContainer, 'src/core/git-delivery.js');
  assert.equal(found, true);
  assert.equal(rowBackend.classList.contains('hidden'), false);
  assert.equal(rowBackend.open, true);
  assert.equal(scrolled, true);
  assert.equal(tabAll.classList.contains('active'), true);

  // Jump via pre-rename oldPath (`data-cm-old-file`) also finds and opens the renamed row
  rowBackend.open = false;
  assert.equal(jumpToChangeMapFile(cmContainer, 'src/core/legacy-delivery.js'), true);
  assert.equal(rowBackend.open, true);

  assert.equal(jumpToChangeMapFile(cmContainer, 'src/nonexistent.js'), false);
});

test('FEAT-113: Plan cards render CSP-safe Decision Ledger badges, UNREVIEWED & CHANGES_REQUESTED warnings, and handle >800-char runner append_note shape without duplication', () => {
  const longPreamble = 'Plan section details. '.repeat(45); // > 900 chars so summary truncates before ledger & footer
  const fullPlanMarkdown = [
    '## Section 0 — Brief',
    longPreamble,
    '## Decision Ledger',
    '| Decision | Status |',
    '|---|---|',
    '| Profile default | `USER-DECIDED` |',
    '| Badge palette | `AGENT-PROPOSED` |',
    '| Split layout | UNRESOLVED-DEFAULTED |',
    '| Extra choice | `USER-DECIDED` |',
    '',
    '```js',
    '// Code block tags must NOT be counted: USER-DECIDED AGENT-PROPOSED UNRESOLVED-DEFAULTED',
    '```',
    '',
    '~~~txt',
    'Tilde fenced code block tag USER-DECIDED must also be ignored',
    '~~~',
    '',
    'Partial token MY-USER-DECIDED-X must be ignored.',
    '',
    '> **Plan Review (`CHANGES_REQUESTED` after revision):** Post-revision re-review by `codex / gpt-5` still noted remaining items after 1 revision cycle.',
  ].join('\n');

  const runnerPlanProp = makeProposal({
    id: 'prop-plan-runner-113',
    item_id: 'FEAT-113',
    mode: 'plan',
    title: 'Proposed Plan for FEAT-113',
    summary: fullPlanMarkdown.slice(0, 800),
    payload: {
      append_note: `#### Proposed Plan\n\n${fullPlanMarkdown}`,
    },
  });
  const linkedMsg = {
    id: 501,
    kind: 'approval_request',
    content: fullPlanMarkdown.slice(0, 800),
    created_at: runnerPlanProp.created_at,
  };

  // Single source of truth picks full payload.append_note over truncated summary
  const source = getPlanMarkdownSource(runnerPlanProp, linkedMsg);
  assert.ok(source.includes('UNRESOLVED-DEFAULTED'));
  assert.ok(source.includes('CHANGES_REQUESTED'));

  // Exact ledger counts (fenced code & partial identifier excluded, no double-counting)
  const counts = extractDecisionLedgerCounts(source);
  assert.deepEqual(counts, {
    userDecided: 2,
    agentProposed: 1,
    unresolvedDefaulted: 1,
    total: 4,
  });

  const ledgerSummaryHtml = renderDecisionLedgerSummaryPillsHtml(runnerPlanProp, linkedMsg);
  assert.ok(ledgerSummaryHtml.includes('decision-ledger-pill is-user-decided'));
  assert.ok(ledgerSummaryHtml.includes('USER-DECIDED <strong>2</strong>'));
  assert.ok(ledgerSummaryHtml.includes('decision-ledger-pill is-agent-proposed'));
  assert.ok(ledgerSummaryHtml.includes('AGENT-PROPOSED <strong>1</strong>'));
  assert.ok(ledgerSummaryHtml.includes('decision-ledger-pill is-unresolved-defaulted'));
  assert.ok(ledgerSummaryHtml.includes('UNRESOLVED-DEFAULTED <strong>1</strong>'));

  // Compact pending card surfaces CHANGES_REQUESTED warning + ledger badges, strictly CSP-safe
  const compactHtml = renderCompactApprovalCardHtml(runnerPlanProp, linkedMsg);
  assert.ok(compactHtml.includes('is-plan-warning'));
  assert.ok(compactHtml.includes('is-plan-changes-requested'));
  assert.ok(compactHtml.includes('plan-review-pill is-changes-requested'));
  assert.ok(compactHtml.includes('plan-review-warning-banner is-changes-requested'));
  assert.ok(compactHtml.includes('role="alert"'));
  assert.ok(compactHtml.includes('decision-ledger-pill is-user-decided'));
  assert.ok(!/\son[a-z]+\s*=/i.test(compactHtml));
  assert.ok(!/\sstyle\s*=/i.test(compactHtml));

  // Detail modal renders full plan with decorated ledger badges, warning banner, and zero duplicate truncated Summary section
  const modal = renderApprovalDetailModalHtml({
    prop: runnerPlanProp,
    msg: linkedMsg,
    renderMarkdown,
  });
  assert.ok(modal.bodyHtml.includes('plan-review-warning-banner is-changes-requested'));
  assert.ok(modal.bodyHtml.includes('approval-plan-ledger-pills'));
  assert.ok(modal.bodyHtml.includes('decision-ledger-pill is-user-decided'));
  assert.ok(modal.bodyHtml.includes('decision-ledger-pill is-agent-proposed'));
  assert.ok(modal.bodyHtml.includes('decision-ledger-pill is-unresolved-defaulted'));
  assert.ok(modal.bodyHtml.includes('MY-USER-DECIDED-X'));
  assert.equal(
    modal.bodyHtml.includes('<div class="approval-detail-section-label">Summary</div>'),
    false,
    'Truncated 800-char summary must not duplicate full append_note plan section'
  );
  assert.equal(
    modal.bodyHtml.includes('<div class="approval-detail-section-label">Details</div>'),
    false,
    'Truncated msg.content already inside append_note must not render a duplicate Details section'
  );
  assert.ok(!/\son[a-z]+\s*=/i.test(modal.bodyHtml));

  // UNREVIEWED plan via structured payload.unreviewed_plan: true AND via footer text
  const unreviewedStructured = makeProposal({
    id: 'prop-plan-unrev-1',
    mode: 'plan',
    title: 'Unreviewed Plan',
    summary: 'Short plan with `USER-DECIDED` tag.',
    payload: { unreviewed_plan: true },
  });
  const unrevCard = renderCompactApprovalCardHtml(unreviewedStructured);
  assert.ok(unrevCard.includes('is-plan-warning'));
  assert.ok(unrevCard.includes('is-plan-unreviewed'));
  assert.ok(unrevCard.includes('plan-review-pill is-unreviewed'));
  assert.ok(unrevCard.includes('plan-review-warning-banner is-unreviewed'));
  assert.ok(unrevCard.includes('UNREVIEWED'));

  const unrevFooter = makeProposal({
    id: 'prop-plan-unrev-2',
    mode: 'plan',
    title: 'Unreviewed Footer Plan',
    summary: 'Plan summary',
    payload: {
      append_note: '#### Proposed Plan\n\n> **Plan Review (`UNREVIEWED`):** Warning — reviewer timed out.',
    },
  });
  const unrevFooterModal = renderApprovalDetailModalHtml({ prop: unrevFooter, renderMarkdown });
  assert.ok(unrevFooterModal.bodyHtml.includes('plan-review-warning-banner is-unreviewed'));

  // decorateDecisionLedgerHtml skips <pre>, visual-preview source, HTML attributes, multi-token <code>, partial identifiers, and lowercase
  const rawHtml = [
    '<p>Status: <code>USER-DECIDED</code> and [AGENT-PROPOSED] and UNRESOLVED-DEFAULTED</p>',
    '<p>Ignore MY-USER-DECIDED-X, USER-DECIDED_2, and user-decided</p>',
    '<p><span title="USER-DECIDED" data-tag="AGENT-PROPOSED">Safe attr</span></p>',
    '<p><code>const tag = "USER-DECIDED";</code></p>',
    '<pre class="md-visual-source hidden">graph TD; A[USER-DECIDED] --> B[AGENT-PROPOSED]</pre>',
    '<pre><code>UNRESOLVED-DEFAULTED</code></pre>',
  ].join('\n');
  const decorated = decorateDecisionLedgerHtml(rawHtml);
  assert.equal((decorated.match(/decision-ledger-pill is-user-decided/g) || []).length, 1);
  assert.equal((decorated.match(/decision-ledger-pill is-agent-proposed/g) || []).length, 1);
  assert.equal((decorated.match(/decision-ledger-pill is-unresolved-defaulted/g) || []).length, 1);
  assert.ok(decorated.includes('title="USER-DECIDED" data-tag="AGENT-PROPOSED"'));
  assert.ok(decorated.includes('<code>const tag = "USER-DECIDED";</code>'));
  assert.ok(
    decorated.includes(
      '<pre class="md-visual-source hidden">graph TD; A[USER-DECIDED] --> B[AGENT-PROPOSED]</pre>'
    )
  );
  assert.ok(decorated.includes('<pre><code>UNRESOLVED-DEFAULTED</code></pre>'));
  assert.ok(decorated.includes('Ignore MY-USER-DECIDED-X, USER-DECIDED_2, and user-decided'));

  // getApprovalRenderKey invalidates on review health, ledger counts, append_note length, and pipeline_profile changes
  const cleanPlan = makeProposal({
    id: 'prop-plan-key',
    mode: 'plan',
    summary: 'Base plan',
    payload: { append_note: 'Base plan' },
  });
  const keyClean = getApprovalRenderKey(cleanPlan);
  const keyUnrev = getApprovalRenderKey({
    ...cleanPlan,
    payload: { append_note: 'Base plan', unreviewed_plan: true },
  });
  const keyLedger = getApprovalRenderKey({
    ...cleanPlan,
    payload: { append_note: 'Base plan USER-DECIDED' },
  });
  assert.notEqual(keyClean, keyUnrev);
  assert.notEqual(keyClean, keyLedger);

  const dispProp = makeProposal({
    id: 'prop-disp-key',
    mode: 'dispatch',
    payload: { target_item_id: 'FEAT-113', action: 'orchestrate', pipeline_profile: 'fast' },
  });
  assert.notEqual(
    getApprovalRenderKey(dispProp),
    getApprovalRenderKey({ ...dispProp, payload: { ...dispProp.payload, pipeline_profile: 'thorough' } })
  );

  // Dispatch detail & compact pills render Profile for tickets and omit for AGENT-* targets
  const ticketDispDetail = renderDispatchDetailHtml(dispProp, { renderMarkdown });
  assert.ok(ticketDispDetail.includes('Profile'));
  assert.ok(ticketDispDetail.includes('<code>fast</code>'));
  const ticketDispPills = buildCompactApprovalMetaPillsHtml(dispProp);
  assert.ok(ticketDispPills.includes('profile:fast'));

  const agentDispProp = makeProposal({
    id: 'prop-disp-agent',
    mode: 'dispatch',
    payload: { target_item_id: 'AGENT-HANDOFF', action: 'message', pipeline_profile: 'fast' },
  });
  const agentDispDetail = renderDispatchDetailHtml(agentDispProp, { renderMarkdown });
  assert.equal(agentDispDetail.includes('>Profile<'), false);
  const agentDispPills = buildCompactApprovalMetaPillsHtml(agentDispProp);
  assert.equal(agentDispPills.includes('profile:'), false);
});

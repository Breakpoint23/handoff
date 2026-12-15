import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { DbStore } from '../src/core/db-store.js';
import { buildRunnerPrompt } from '../src/core/runner.js';
import { buildOrchestratorPrompt } from '../src/core/orchestrator.js';
import { buildProjectAgentPrompt } from '../src/core/project-agent.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';
import {
  isProposalLiveBlocker,
  partitionProposals,
  renderMergeProposalMetaHtml,
  renderProposalActionButtonsHtml,
  formatProposalStatusLabel,
  formatPrLinkLabel,
  sanitizeExternalUrl,
} from '../public/js/modules/approvals.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(ROOT, 'bin/handoff.js');

test('mode=merge proposal lifecycle: create records PR/branch & keeps in_progress, approve dispatches merge agent, reject with requestChanges dispatches follow-up work', async () => {
  const store = new MemoryDbStore();
  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: '',
  });

  try {
    await store.createProject({
      name: 'Handoff',
      slug: 'handoff',
      default_branch: 'v2',
    });

    const item1 = await store.createItem({
      project: 'handoff',
      type: 'feature',
      title: 'Add PR & Merge Approval Lifecycle',
      status: 'todo',
    });
    const item2 = await store.createItem({
      project: 'handoff',
      type: 'feature',
      title: 'Batch Follow-up Ticket',
      status: 'in_progress',
    });

    // 1. Create single-ticket mode=merge proposal -> updates code_branch/code_pr, transitions todo -> in_progress (not done)
    const createRes = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'merge',
        itemId: item1.id,
        branch: 'feat/feat-001-pr-merge',
        pr: 'https://github.com/Breakpoint23/handoff/pull/42',
        verification: 'npm test (42 passed); node --check ok',
        summary: 'Implemented PR & merge approval cards with full tests.',
        author: 'agent:agy-orchestrator',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.proposal.mode, 'merge');
    assert.equal(created.proposal.payload.code_branch, 'feat/feat-001-pr-merge');
    assert.equal(created.proposal.payload.target_branch, 'v2', 'Should inherit project default_branch');
    assert.equal(created.proposal.payload.code_pr, 'https://github.com/Breakpoint23/handoff/pull/42');
    assert.equal(created.proposal.payload.verification, 'npm test (42 passed); node --check ok');
    assert.deepEqual(created.proposal.itemDiffs, [], 'mode=merge should not generate synthetic itemDiffs');

    const itemAfterMergeCard = await store.getItem(item1.id);
    assert.equal(itemAfterMergeCard.status, 'in_progress', 'Item must stay in_progress until merge succeeds');
    assert.equal(itemAfterMergeCard.code_branch, 'feat/feat-001-pr-merge');
    assert.equal(itemAfterMergeCard.code_pr, 'https://github.com/Breakpoint23/handoff/pull/42');

    // 2. Request Changes on mode=merge -> rejects proposal and enqueues follow-up work turn on same branch/PR
    const reqChangesRes = await fetch(`${baseUrl}/api/proposals/${created.proposal.id}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestChanges: true,
        note: 'Please add null-check coverage for empty PR URLs.',
        harness: 'agy',
        model: 'pro',
      }),
    });
    assert.equal(reqChangesRes.status, 200);
    const reqChanges = await reqChangesRes.json();
    assert.equal(reqChanges.proposal.status, 'rejected');
    assert.equal(reqChanges.proposal.payload.resolution.outcome, 'changes_requested');
    assert.ok(reqChanges.followUp?.session, 'Request Changes should enqueue follow-up work session');
    assert.equal(reqChanges.followUp.session.action, 'work');
    assert.equal(reqChanges.followUp.session.item_id, item1.id);
    assert.equal(reqChanges.followUp.session.metadata.delivery_policy, 'pr_approval');
    assert.equal(reqChanges.followUp.session.metadata.source_branch, 'feat/feat-001-pr-merge');
    assert.match(reqChanges.followUp.session.user_message, /null-check coverage/);

    // 3. Rejecting WITHOUT requestChanges does not enqueue a session
    const p2 = await store.createProposal({
      mode: 'merge',
      itemId: item1.id,
      summary: 'Second attempt',
      payload: { code_branch: 'feat/feat-001-pr-merge', target_branch: 'v2' },
    });
    const plainRejectRes = await fetch(`${baseUrl}/api/proposals/${p2.proposal.id}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Hold off until tomorrow' }),
    });
    assert.equal(plainRejectRes.status, 200);
    const plainReject = await plainRejectRes.json();
    assert.equal(plainReject.proposal.status, 'rejected');
    assert.equal(plainReject.followUp, null);

    // 4. Approve & Merge on batched merge proposal -> dispatches merge agent on FINAL batch ticket (item2)
    const batchProp = await store.createProposal({
      mode: 'merge',
      itemId: item1.id,
      summary: 'Batched PR covering both tickets.',
      payload: {
        code_branch: 'feat/batch-pr',
        target_branch: 'v2',
        code_pr: 'https://github.com/Breakpoint23/handoff/pull/43',
        batch_items: [item1.id, item2.id],
        verification: 'All tests green',
      },
    });
    const approveRes = await fetch(`${baseUrl}/api/proposals/${batchProp.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'LGTM, ship to v2!' }),
    });
    assert.equal(approveRes.status, 200);
    const approved = await approveRes.json();
    assert.equal(approved.proposal.status, 'approved');
    assert.equal(approved.proposal.payload.resolution.outcome, 'merge_dispatched');
    assert.equal(approved.proposal.payload.resolution.target_item_id, item2.id);
    assert.ok(approved.dispatchedSession, 'Approve & Merge must dispatch a merge agent session');
    assert.equal(approved.dispatchedSession.action, 'merge');
    assert.equal(approved.dispatchedSession.item_id, item2.id, 'Batch merge dispatches on final batch ticket');
    assert.equal(approved.dispatchedSession.metadata.source_branch, 'feat/batch-pr');
    assert.equal(approved.dispatchedSession.metadata.target_branch, 'v2');
    assert.deepEqual(approved.dispatchedSession.metadata.batch_items, [item1.id, item2.id]);
    assert.match(approved.dispatchedSession.user_message, /LGTM, ship to v2!/);

    // Neither ticket is prematurely marked done before the merge agent completes
    assert.equal((await store.getItem(item1.id)).status, 'in_progress');
    assert.equal((await store.getItem(item2.id)).status, 'in_progress');

    // 5. Closing an item auto-supersedes any leftover pending mode=merge proposal
    const pLeftover = await store.createProposal({
      mode: 'merge',
      itemId: item1.id,
      summary: 'Leftover merge card',
      payload: { code_branch: 'feat/batch-pr', target_branch: 'v2' },
    });
    await store.updateItem(item1.id, { status: 'done' });
    const leftoverAfter = await store.getProposal(pLeftover.proposal.id);
    assert.equal(leftoverAfter.status, 'rejected');
    assert.equal(leftoverAfter.payload.resolution.outcome, 'superseded');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('Delivery policy defaults to pr_approval and preserves branch_only across dispatch and propose-dispatch', async () => {
  const store = new MemoryDbStore();
  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: '',
  });

  try {
    await store.createProject({ name: 'Handoff', slug: 'handoff', default_branch: 'v2' });
    const item = await store.createItem({
      project: 'handoff',
      type: 'feature',
      title: 'Batched ticket',
      status: 'todo',
    });

    // Default delivery_policy on work dispatch -> pr_approval
    const defaultRes = await fetch(`${baseUrl}/api/items/${item.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'work', message: 'Build feature' }),
    });
    assert.equal(defaultRes.status, 201);
    const defaultData = await defaultRes.json();
    assert.equal(defaultData.session.metadata.delivery_policy, 'pr_approval');

    // Explicit branch_only delivery_policy on orchestrate dispatch
    const branchOnlyRes = await fetch(`${baseUrl}/api/items/${item.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'orchestrate',
        deliveryPolicy: 'branch_only',
        message: 'Intermediate batch ticket',
      }),
    });
    assert.equal(branchOnlyRes.status, 201);
    const branchOnlyData = await branchOnlyRes.json();
    assert.equal(branchOnlyData.session.metadata.delivery_policy, 'branch_only');

    // propose-dispatch preserves delivery_policy through approval
    const propDispRes = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'dispatch',
        itemId: 'AGENT-HANDOFF',
        targetItemId: item.id,
        action: 'work',
        deliveryPolicy: 'branch_only',
        message: 'Run ticket 1 of 2 on shared branch',
      }),
    });
    assert.equal(propDispRes.status, 201);
    const propDisp = await propDispRes.json();
    assert.equal(propDisp.proposal.payload.delivery_policy, 'branch_only');

    const approveDispRes = await fetch(`${baseUrl}/api/proposals/${propDisp.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(approveDispRes.status, 200);
    const approvedDisp = await approveDispRes.json();
    assert.equal(approvedDisp.dispatchedSession.metadata.delivery_policy, 'branch_only');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('DbStore SQL contract handles mode=merge create, approve (batch target dispatch), and reject (requestChanges)', async () => {
  const queries = [];
  const itemA = {
    id: 'FEAT-030',
    project_slug: 'handoff',
    type: 'feature',
    title: 'Merge lifecycle',
    status: 'todo',
    priority: 'high',
    labels: [],
    body: '',
    code_branch: '',
    code_pr: '',
    chat_id: 'chat-a',
    chat_harness: 'agy',
    author: 'user',
    created_at: new Date(),
    updated_at: new Date(),
  };
  const itemB = {
    ...itemA,
    id: 'FEAT-031',
    title: 'Final batch ticket',
    status: 'in_progress',
    chat_id: 'chat-b',
  };
  let storedProposal = null;

  const fakeClient = {
    async query(sql, params = []) {
      const normalized = String(sql).replace(/\s+/g, ' ').trim();
      queries.push({ sql: normalized, params });

      if (normalized === 'BEGIN' || normalized === 'COMMIT' || normalized === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith('SELECT id FROM items WHERE LOWER(id) = LOWER($1)')) {
        const hit = String(params[0]).toUpperCase() === 'FEAT-031' ? itemB : itemA;
        return { rows: [{ id: hit.id }], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT * FROM items WHERE LOWER(id) = LOWER($1)')) {
        const hit = String(params[0]).toUpperCase() === 'FEAT-031' ? itemB : itemA;
        return { rows: [hit], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT i.*') && normalized.includes('FROM items i')) {
        const hit = String(params[0]).toUpperCase() === 'FEAT-031' ? itemB : itemA;
        return { rows: [{ ...hit, messages_count: 1, pending_proposals_count: 0 }], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT default_branch FROM projects WHERE slug = $1')) {
        return { rows: [{ default_branch: 'v2' }], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT default_harness, default_model FROM projects')) {
        return { rows: [{ default_harness: 'agy', default_model: '' }], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT value FROM app_settings')) {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith('UPDATE items SET status = $2, code_branch = $3')) {
        itemA.status = params[1];
        itemA.code_branch = params[2];
        itemA.code_pr = params[3];
        return { rows: [itemA], rowCount: 1 };
      }
      if (normalized.startsWith('UPDATE items SET code_branch = $2')) {
        return { rows: [itemB], rowCount: 1 };
      }
      if (normalized.startsWith('INSERT INTO proposals')) {
        storedProposal = {
          id: params[0],
          item_id: params[1],
          session_id: params[2],
          message_id: params[3],
          mode: params[4],
          title: params[5],
          summary: params[6],
          author: params[7],
          payload: JSON.parse(params[8]),
          status: 'pending',
          decision_note: '',
          created_at: new Date(),
          resolved_at: null,
        };
        return { rows: [storedProposal], rowCount: 1 };
      }
      if (normalized.startsWith('SELECT * FROM proposals WHERE id = $1 FOR UPDATE')) {
        return { rows: storedProposal ? [storedProposal] : [], rowCount: storedProposal ? 1 : 0 };
      }
      if (normalized.startsWith("UPDATE proposals SET status = 'approved'")) {
        storedProposal = {
          ...storedProposal,
          status: 'approved',
          payload: JSON.parse(params[2]),
          decision_note: params[3],
          resolved_at: new Date(),
        };
        return { rows: [storedProposal], rowCount: 1 };
      }
      if (normalized.startsWith("UPDATE proposals SET status = 'rejected'")) {
        if (normalized.includes('WHERE id = $1')) {
          storedProposal = {
            ...storedProposal,
            status: 'rejected',
            payload: JSON.parse(params[1]),
            decision_note: params[2],
            resolved_at: new Date(),
          };
          return { rows: [storedProposal], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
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
              id: 50 + queries.length,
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

  // 1. Create merge proposal -> normalizes target_branch from project default_branch ('v2') and updates item to in_progress
  const created = await dbStore.createProposal({
    mode: 'merge',
    itemId: 'FEAT-030',
    summary: 'Ready to merge batch.',
    payload: {
      branch: 'feat/feat-030-pr-merge-approvals',
      pr: 'https://github.com/Breakpoint23/handoff/pull/99',
      batch_items: 'FEAT-030, FEAT-031',
      verification: 'npm test ok',
    },
  });
  assert.equal(created.proposal.payload.target_branch, 'v2');
  assert.deepEqual(created.proposal.payload.batch_items, ['FEAT-030', 'FEAT-031']);
  assert.equal(itemA.status, 'in_progress');
  assert.equal(itemA.code_pr, 'https://github.com/Breakpoint23/handoff/pull/99');

  // 2. Approve merge proposal -> dispatches merge session on FEAT-031 (final batch item)
  const approved = await dbStore.approveProposal(created.proposal.id, { author: 'admin' });
  assert.equal(approved.proposal.status, 'approved');
  assert.equal(approved.proposal.payload.resolution.outcome, 'merge_dispatched');
  assert.equal(approved.dispatchedSession.action, 'merge');
  assert.equal(approved.dispatchedSession.item_id, 'FEAT-031');
  assert.equal(approved.dispatchedSession.metadata.target_branch, 'v2');
  assert.deepEqual(approved.dispatchedSession.metadata.batch_items, ['FEAT-030', 'FEAT-031']);

  // 3. Create another merge proposal and reject with requestChanges -> dispatches follow-up work session
  const created2 = await dbStore.createProposal({
    mode: 'merge',
    itemId: 'FEAT-030',
    summary: 'Second PR',
    payload: { code_branch: 'feat/feat-030-pr-merge-approvals', target_branch: 'v2' },
  });
  const rejected = await dbStore.rejectProposal(created2.proposal.id, {
    author: 'admin',
    requestChanges: true,
    note: 'Fix CSS alignment on mobile',
  });
  assert.equal(rejected.proposal.status, 'rejected');
  assert.equal(rejected.proposal.payload.resolution.outcome, 'changes_requested');
  assert.equal(rejected.followUp.session.action, 'work');
  assert.equal(rejected.followUp.session.item_id, 'FEAT-030');
  assert.match(rejected.followUp.session.user_message, /Fix CSS alignment on mobile/);
});

test('Runner, Orchestrator, and Project Agent prompts honor default_branch and delivery_policy (pr_approval vs branch_only)', () => {
  const item = {
    id: 'FEAT-030',
    project: 'handoff',
    type: 'feature',
    status: 'in_progress',
    priority: 'high',
    title: 'End-to-End PR & Merge Approval Lifecycle',
    code_branch: 'feat/feat-030-pr-merge-approvals',
    code_pr: 'https://github.com/Breakpoint23/handoff/pull/100',
    body: 'Implement PR & merge lifecycle.',
  };
  const project = { name: 'Handoff', slug: 'handoff', default_branch: 'v2' };

  // 1. Work prompt default (pr_approval)
  const workPrPrompt = buildRunnerPrompt({
    item,
    project,
    session: { id: 's-1', action: 'work', metadata: { delivery_policy: 'pr_approval' } },
  });
  assert.match(workPrPrompt, /Default branch: v2/);
  assert.match(workPrPrompt, /Delivery policy: pr_approval/);
  assert.match(workPrPrompt, /gh pr create --base v2/);
  assert.match(workPrPrompt, /propose-merge FEAT-030/);
  assert.match(workPrPrompt, /do NOT mark `done` yet/i);

  // 2. Work prompt branch_only (intermediate batch run)
  const workBranchOnly = buildRunnerPrompt({
    item,
    project,
    session: { id: 's-2', action: 'work', metadata: { delivery_policy: 'branch_only' } },
  });
  assert.match(workBranchOnly, /Delivery policy: branch_only/);
  assert.match(workBranchOnly, /do NOT open a PR yet/i);
  assert.match(workBranchOnly, /propose-update FEAT-030 --status in_progress/);
  assert.doesNotMatch(workBranchOnly, /propose-merge FEAT-030/);

  // 3. Orchestrator prompt pr_approval vs branch_only
  const orchPrPrompt = buildOrchestratorPrompt({
    item,
    project,
    session: { id: 's-3', action: 'orchestrate', metadata: { delivery_policy: 'pr_approval' } },
  });
  assert.match(orchPrPrompt, /Default branch: v2/);
  assert.match(orchPrPrompt, /gh pr create --base v2/);
  assert.match(orchPrPrompt, /propose-merge FEAT-030 --branch <your-branch> --target v2/);

  const orchBranchOnly = buildOrchestratorPrompt({
    item,
    project,
    session: { id: 's-4', action: 'orchestrate', metadata: { delivery_policy: 'branch_only' } },
  });
  assert.match(orchBranchOnly, /Batch Checkpoint/);
  assert.match(orchBranchOnly, /propose-update FEAT-030 --status in_progress/);
  assert.doesNotMatch(orchBranchOnly, /propose-merge FEAT-030/);

  // 4. Merge prompt includes default_branch, conflict/test verification, and all batch items
  const mergePrompt = buildRunnerPrompt({
    item,
    project,
    session: {
      id: 's-5',
      action: 'merge',
      metadata: {
        source_branch: 'feat/feat-030-pr-merge-approvals',
        target_branch: 'v2',
        code_pr: 'https://github.com/Breakpoint23/handoff/pull/100',
        batch_items: ['FEAT-029', 'FEAT-030'],
      },
    },
  });
  assert.match(mergePrompt, /origin\/v2/);
  assert.match(mergePrompt, /propose-update FEAT-029 --status done/);
  assert.match(mergePrompt, /propose-update FEAT-030 --status done/);

  // 5. Project agent prompt documents --delivery-policy branch_only for intermediate batch tickets
  const projAgentPrompt = buildProjectAgentPrompt({
    item: { id: 'AGENT-HANDOFF', project: 'handoff', type: 'agent', title: 'Handoff Agent' },
    project,
    session: { id: 's-6', action: 'message', sandbox: true },
    dispatchPolicy: 'approval',
  });
  assert.match(projAgentPrompt, /--delivery-policy branch_only/);
});

test('CLI handoff propose-merge and dispatch --delivery-policy work end-to-end against server', async () => {
  const store = new MemoryDbStore();
  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: 'test-cli-token',
  });

  try {
    await store.createProject({ name: 'Handoff', slug: 'handoff', default_branch: 'v2' });
    const item = await store.createItem({
      project: 'handoff',
      type: 'feature',
      title: 'CLI propose-merge test',
      status: 'todo',
    });

    const env = {
      ...process.env,
      HANDOFF_SERVER_URL: baseUrl,
      HANDOFF_RUNNER_TOKEN: 'test-cli-token',
    };

    const { stdout: mergeOut } = await execFileAsync(
      process.execPath,
      [
        CLI_PATH,
        'propose-merge',
        item.id,
        '--branch',
        'feat/cli-merge-test',
        '--target',
        'v2',
        '--pr',
        'https://github.com/Breakpoint23/handoff/pull/77',
        '--batch-items',
        `${item.id},FEAT-099`,
        '--verification',
        'npm test passed',
        '--summary',
        'Ready for merge review.',
        '--json',
      ],
      { env }
    );
    const mergeParsed = JSON.parse(mergeOut);
    assert.equal(mergeParsed.proposal.mode, 'merge');
    assert.equal(mergeParsed.proposal.payload.code_branch, 'feat/cli-merge-test');
    assert.equal(mergeParsed.proposal.payload.target_branch, 'v2');
    assert.equal(mergeParsed.proposal.payload.code_pr, 'https://github.com/Breakpoint23/handoff/pull/77');
    assert.deepEqual(mergeParsed.proposal.payload.batch_items, [item.id, 'FEAT-099']);
    assert.equal(mergeParsed.proposal.payload.verification, 'npm test passed');

    const { stdout: dispOut } = await execFileAsync(
      process.execPath,
      [
        CLI_PATH,
        'dispatch',
        item.id,
        '--action',
        'work',
        '--delivery-policy',
        'branch_only',
        '--message',
        'Ticket 1 of batch',
        '--json',
      ],
      { env }
    );
    const dispParsed = JSON.parse(dispOut);
    assert.equal(dispParsed.session.action, 'work');
    assert.equal(dispParsed.session.metadata.delivery_policy, 'branch_only');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('Web UI approvals module renders mode=merge under Live Blockers with PR link, branch pill, Approve & Merge, and Request Changes', () => {
  const now = Date.parse('2026-12-15T19:30:00Z');
  const itemMap = new Map([
    ['FEAT-030', { id: 'FEAT-030', status: 'in_progress' }],
    ['FEAT-031', { id: 'FEAT-031', status: 'done' }],
  ]);

  const mergeProp = {
    id: 'prop-merge-1',
    item_id: 'FEAT-030',
    mode: 'merge',
    status: 'pending',
    created_at: '2026-12-15T19:20:00Z',
    payload: {
      code_branch: 'feat/feat-030-pr-merge-approvals',
      target_branch: 'v2',
      code_pr: 'https://github.com/Breakpoint23/handoff/pull/108',
      batch_items: ['FEAT-029', 'FEAT-030'],
      verification: 'npm test (all green)',
    },
  };
  const staleClosedMerge = {
    id: 'prop-merge-closed',
    item_id: 'FEAT-031',
    mode: 'merge',
    status: 'pending',
    created_at: '2026-12-15T19:25:00Z',
    payload: { code_branch: 'feat/old', target_branch: 'v2' },
  };

  assert.equal(isProposalLiveBlocker(mergeProp), true);
  const { liveBlockers, suggestedChanges, staleProposals } = partitionProposals(
    [mergeProp, staleClosedMerge],
    { itemMap, nowMs: now }
  );
  assert.deepEqual(
    liveBlockers.map((p) => p.id),
    ['prop-merge-1']
  );
  assert.deepEqual(
    suggestedChanges.map((p) => p.id),
    ['prop-merge-closed']
  );
  assert.deepEqual(
    staleProposals.map((p) => p.id),
    ['prop-merge-closed']
  );

  // Meta HTML: branch -> target pill, PR link, batch items, verification
  const metaHtml = renderMergeProposalMetaHtml(mergeProp);
  assert.ok(metaHtml.includes('feat/feat-030-pr-merge-approvals'));
  assert.ok(metaHtml.includes('v2'));
  assert.ok(metaHtml.includes('https://github.com/Breakpoint23/handoff/pull/108'));
  assert.ok(metaHtml.includes('PR #108'));
  assert.ok(metaHtml.includes('Batch: FEAT-029, FEAT-030'));
  assert.ok(metaHtml.includes('npm test (all green)'));
  assert.ok(!/\son[a-z]+\s*=/i.test(metaHtml));

  // Unsafe javascript: PR URL must never become a link
  assert.equal(sanitizeExternalUrl('javascript:alert(1)'), '');
  assert.equal(formatPrLinkLabel('https://github.com/org/repo/pull/55'), 'PR #55');
  const unsafeMeta = renderMergeProposalMetaHtml({
    ...mergeProp,
    payload: { ...mergeProp.payload, code_pr: 'javascript:alert(1)' },
  });
  assert.ok(!unsafeMeta.includes('javascript:alert(1)'));

  // Action buttons: Approve & Merge + Request Changes + inline feedback input
  const btnsHtml = renderProposalActionButtonsHtml(mergeProp, {
    sizeClass: 'btn-sm',
    openItemId: 'FEAT-030',
    showNoteInput: true,
  });
  assert.ok(btnsHtml.includes('data-approve-merge="prop-merge-1"'));
  assert.ok(btnsHtml.includes('>Approve &amp; Merge<'));
  assert.ok(btnsHtml.includes('data-request-changes="prop-merge-1"'));
  assert.ok(btnsHtml.includes('>Request Changes<'));
  assert.ok(btnsHtml.includes('data-approval-note="prop-merge-1"'));
  assert.ok(!/\son[a-z]+\s*=/i.test(btnsHtml));

  // Status labels for merge outcomes
  assert.equal(
    formatProposalStatusLabel({
      status: 'approved',
      mode: 'merge',
      payload: { resolution: { outcome: 'merge_dispatched' } },
    }),
    'approved · merge dispatched'
  );
  assert.equal(
    formatProposalStatusLabel({
      status: 'rejected',
      mode: 'merge',
      payload: { resolution: { outcome: 'changes_requested' } },
    }),
    'changes requested'
  );
});

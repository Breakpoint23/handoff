import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { DbStore } from '../src/core/db-store.js';
import { buildRunnerPrompt, startRunnerLoop } from '../src/core/runner.js';
import { buildOrchestratorPrompt } from '../src/core/orchestrator.js';
import { buildProjectAgentPrompt } from '../src/core/project-agent.js';
import {
  verifyCompletedMerge,
  buildGitChangeMap,
  normalizeChangeMap,
  classifyChangeLayer,
  expandNumstatRename,
} from '../src/core/git-delivery.js';
import { runCrossHarnessOrchestration } from '../src/core/cross-harness-orchestrator.js';
import { createDefaultHarnessRegistry } from '../src/core/harnesses/index.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';
import {
  isNonMainBaseBranch,
  isProposalLiveBlocker,
  partitionProposals,
  renderMergeProposalMetaHtml,
  renderProposalActionButtonsHtml,
  formatProposalStatusLabel,
  formatPrLinkLabel,
  sanitizeExternalUrl,
} from '../public/js/modules/approvals.js';
import { renderDrawerHeaderSummaryHtml } from '../public/js/modules/chat-workbench.js';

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
    assert.ok(reqChanges.followUp?.session, 'Request Changes should enqueue follow-up orchestrate session');
    assert.equal(reqChanges.followUp.session.action, 'orchestrate');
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
    await store.createProject({
      name: 'Handoff',
      slug: 'handoff',
      default_branch: 'v2',
      default_harness: 'claude',
    });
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
  assert.equal(rejected.followUp.session.action, 'orchestrate');
  assert.equal(rejected.followUp.session.item_id, 'FEAT-030');
  assert.match(rejected.followUp.session.user_message, /Fix CSS alignment on mobile/);
});

test('Runner, Orchestrator, and Project Agent prompts honor default_branch, Quick Work local-only, delivery_policy, and deterministic merge auto-close', () => {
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

  // 1. Quick Work prompt is strictly local feature-branch commit only (never pushes/PRs/propose-merge)
  const workPrompt = buildRunnerPrompt({
    item,
    project,
    session: { id: 's-1', action: 'work', metadata: { delivery_policy: 'pr_approval' } },
  });
  assert.match(workPrompt, /Default branch: v2/);
  assert.match(workPrompt, /LOCAL FEATURE-BRANCH COMMIT ONLY/i);
  assert.match(workPrompt, /Do NOT run `git push`, do NOT open a Pull Request/i);
  assert.doesNotMatch(workPrompt, /node .* propose-merge FEAT-030/);

  // 2. Orchestrator prompt pr_approval vs branch_only
  const orchPrPrompt = buildOrchestratorPrompt({
    item,
    project,
    session: { id: 's-3', action: 'orchestrate', metadata: { delivery_policy: 'pr_approval' } },
  });
  assert.match(orchPrPrompt, /Default branch: v2/);
  assert.match(orchPrPrompt, /gh pr create --base v2/);
  assert.match(orchPrPrompt, /PR\/Merge Readiness Check/);
  assert.match(orchPrPrompt, /propose-merge FEAT-030 --branch <your-branch> --target v2/);

  const orchBranchOnly = buildOrchestratorPrompt({
    item,
    project,
    session: { id: 's-4', action: 'orchestrate', metadata: { delivery_policy: 'branch_only' } },
  });
  assert.match(orchBranchOnly, /Batch Checkpoint/);
  assert.match(orchBranchOnly, /propose-update FEAT-030 --status in_progress/);
  assert.doesNotMatch(orchBranchOnly, /propose-merge FEAT-030/);

  // 3. Merge prompt uses deterministic auto-close (no propose-update --status done) and lists all batch items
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
  assert.match(mergePrompt, /Do \*\*NOT\*\* call `propose-update --status done`/i);
  assert.match(mergePrompt, /automatically mark all batch items \(FEAT-029, FEAT-030\) `done`/);

  // 4. Project agent prompt documents --delivery-policy branch_only for intermediate batch tickets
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
    await store.createProject({
      name: 'Handoff',
      slug: 'handoff',
      default_branch: 'v2',
      default_harness: 'claude',
    });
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

  // Meta HTML: branch -> target pill, non-main callout, PR link, batch items, verification
  const metaHtml = renderMergeProposalMetaHtml(mergeProp);
  assert.ok(metaHtml.includes('feat/feat-030-pr-merge-approvals'));
  assert.ok(metaHtml.includes('v2'));
  assert.ok(metaHtml.includes('merge-branch-pill is-non-main-target'));
  assert.ok(metaHtml.includes('merge-base-callout is-non-main'));
  assert.ok(metaHtml.includes('Base branch: <code>v2</code> — targeting non-main branch'));
  assert.ok(metaHtml.includes('https://github.com/Breakpoint23/handoff/pull/108'));
  assert.ok(metaHtml.includes('PR #108'));
  assert.ok(metaHtml.includes('Batch: FEAT-029, FEAT-030'));
  assert.ok(metaHtml.includes('npm test (all green)'));
  assert.ok(!/\son[a-z]+\s*=/i.test(metaHtml));

  // Non-main helper & main/omitted target_branch must NOT show the non-main callout
  assert.equal(isNonMainBaseBranch('v2'), true);
  assert.equal(isNonMainBaseBranch('release/2.0'), true);
  assert.equal(isNonMainBaseBranch('main'), false);
  assert.equal(isNonMainBaseBranch('MAIN'), false);
  assert.equal(isNonMainBaseBranch(''), false);

  const mainMetaHtml = renderMergeProposalMetaHtml({
    ...mergeProp,
    payload: { ...mergeProp.payload, target_branch: 'main' },
  });
  assert.ok(!mainMetaHtml.includes('merge-base-callout'));
  assert.ok(!mainMetaHtml.includes('is-non-main-target'));

  const omittedTargetMetaHtml = renderMergeProposalMetaHtml({
    ...mergeProp,
    payload: { code_branch: 'feat/default-main' },
  });
  assert.ok(!omittedTargetMetaHtml.includes('merge-base-callout'));
  assert.ok(!omittedTargetMetaHtml.includes('is-non-main-target'));

  // XSS in target_branch must be escaped with zero inline handlers on any HTML tag
  const xssTargetMetaHtml = renderMergeProposalMetaHtml({
    ...mergeProp,
    payload: { ...mergeProp.payload, target_branch: 'v2<img src=x onerror=alert(1)>' },
  });
  assert.ok(xssTargetMetaHtml.includes('merge-base-callout is-non-main'));
  assert.ok(!xssTargetMetaHtml.includes('<img'));
  assert.ok(xssTargetMetaHtml.includes('&lt;img'));
  assert.ok(!/<[^>]*\son[a-z]+\s*=/i.test(xssTargetMetaHtml));

  // Drawer header summary chip for non-main defaultBranch (ticket & project agent)
  const v2TicketSummary = renderDrawerHeaderSummaryHtml({
    item: { id: 'BUG-006', project: 'handoff', status: 'in_progress', priority: 'high' },
    isAgent: false,
    defaultBranch: 'v2',
  });
  assert.ok(v2TicketSummary.includes('drawer-summary-base-branch is-non-main'));
  assert.ok(v2TicketSummary.includes('base: v2'));
  assert.ok(!/\son[a-z]+\s*=/i.test(v2TicketSummary));

  const mainTicketSummary = renderDrawerHeaderSummaryHtml({
    item: { id: 'BUG-007', project: 'other', status: 'todo', priority: 'medium' },
    isAgent: false,
    defaultBranch: 'main',
  });
  assert.ok(!mainTicketSummary.includes('drawer-summary-base-branch'));

  const emptyTicketSummary = renderDrawerHeaderSummaryHtml({
    item: { id: 'BUG-008', project: 'other', status: 'todo' },
    isAgent: false,
    defaultBranch: '',
  });
  assert.ok(!emptyTicketSummary.includes('drawer-summary-base-branch'));

  const v2AgentSummary = renderDrawerHeaderSummaryHtml({
    item: { id: 'AGENT-HANDOFF', project: 'handoff' },
    isAgent: true,
    projectName: 'Handoff',
    defaultBranch: 'v2',
  });
  assert.ok(v2AgentSummary.includes('drawer-summary-base-branch is-non-main'));
  assert.ok(v2AgentSummary.includes('base: v2'));

  const generalAgentSummary = renderDrawerHeaderSummaryHtml({
    item: { id: 'AGENT-WORKSPACE', project: 'general' },
    isAgent: true,
    defaultBranch: 'v2',
  });
  assert.ok(!generalAgentSummary.includes('drawer-summary-base-branch'));

  const xssDrawerSummary = renderDrawerHeaderSummaryHtml({
    item: { id: 'BUG-009', project: 'handoff', status: 'todo' },
    isAgent: false,
    defaultBranch: 'v2"><script>alert(1)</script>',
  });
  assert.ok(!xssDrawerSummary.includes('<script>'));
  assert.ok(xssDrawerSummary.includes('&lt;script&gt;'));
  assert.ok(!/\son[a-z]+\s*=/i.test(xssDrawerSummary));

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

test('FEAT-040: verifyCompletedMerge validates clean merged git ancestry, squash-merged PRs, and rejects dirty/unmerged/unpushed repos', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-verify-merge-'));
  const bareOrigin = path.join(tmpDir, 'origin.git');
  const workRepo = path.join(tmpDir, 'work');

  try {
    execFileSync('git', ['init', '--bare', bareOrigin], { stdio: 'ignore' });
    execFileSync('git', ['init', '-b', 'v2', workRepo], { stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workRepo, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', bareOrigin], { cwd: workRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(workRepo, 'base.txt'), 'v1\n');
    execFileSync('git', ['add', 'base.txt'], { cwd: workRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: workRepo, stdio: 'ignore' });
    execFileSync('git', ['push', '-u', 'origin', 'v2'], { cwd: workRepo, stdio: 'ignore' });

    // Create feature branch with unmerged commit
    execFileSync('git', ['checkout', '-b', 'feat/feat-040-merge'], { cwd: workRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(workRepo, 'feat.txt'), 'new\n');
    execFileSync('git', ['add', 'feat.txt'], { cwd: workRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat commit'], { cwd: workRepo, stdio: 'ignore' });

    // 1. Fails when feature branch is NOT merged into origin/v2
    const unmerged = verifyCompletedMerge({
      cwd: workRepo,
      targetBranch: 'v2',
      sourceBranch: 'feat/feat-040-merge',
      ghAvailable: false,
    });
    assert.equal(unmerged.verified, false);
    assert.ok(unmerged.failures.some((f) => /not an ancestor/i.test(f)));

    // 2. Merge locally into v2 without pushing -> fails (unpushed target commits)
    execFileSync('git', ['checkout', 'v2'], { cwd: workRepo, stdio: 'ignore' });
    execFileSync('git', ['merge', '--no-ff', 'feat/feat-040-merge', '-m', 'Merge feat'], { cwd: workRepo, stdio: 'ignore' });
    const unpushed = verifyCompletedMerge({
      cwd: workRepo,
      targetBranch: 'v2',
      sourceBranch: 'feat/feat-040-merge',
      ghAvailable: false,
    });
    assert.equal(unpushed.verified, false);
    assert.ok(unpushed.failures.some((f) => /unpushed commit/i.test(f)));

    // 3. Push v2 to origin -> verified via git_ancestry!
    execFileSync('git', ['push', 'origin', 'v2'], { cwd: workRepo, stdio: 'ignore' });
    const verifiedGit = verifyCompletedMerge({
      cwd: workRepo,
      targetBranch: 'v2',
      sourceBranch: 'feat/feat-040-merge',
      ghAvailable: false,
    });
    assert.equal(verifiedGit.verified, true);
    assert.equal(verifiedGit.method, 'git_ancestry');
    assert.ok(verifiedGit.mergeCommitSha.length >= 7);

    // 4. Dirty working tree -> fails even after push!
    fs.writeFileSync(path.join(workRepo, 'leftover.tmp'), 'dirty\n');
    const dirty = verifyCompletedMerge({
      cwd: workRepo,
      targetBranch: 'v2',
      sourceBranch: 'feat/feat-040-merge',
      ghAvailable: false,
    });
    assert.equal(dirty.verified, false);
    assert.ok(dirty.failures.some((f) => /dirty/i.test(f)));
    fs.unlinkSync(path.join(workRepo, 'leftover.tmp'));

    // 5. Squash-merged PR with deleted branch -> verified via gh_pr path!
    execFileSync('git', ['branch', '-D', 'feat/feat-040-merge'], { cwd: workRepo, stdio: 'ignore' });
    const verifiedPr = verifyCompletedMerge({
      cwd: workRepo,
      targetBranch: 'v2',
      sourceBranch: 'feat/feat-040-merge',
      codePr: 'https://github.com/Breakpoint23/handoff/pull/40',
      ghAvailable: true,
      execFn: (cmd, args, cwd) => {
        if (cmd === 'gh') {
          return {
            ok: true,
            stdout: JSON.stringify({
              state: 'MERGED',
              baseRefName: 'v2',
              mergeCommit: { oid: 'deadbeef1234567890' },
              url: 'https://github.com/Breakpoint23/handoff/pull/40',
            }),
            stderr: '',
          };
        }
        try {
          return {
            ok: true,
            stdout: execFileSync(cmd, args, {
              cwd,
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'pipe'],
            }).trim(),
            stderr: '',
          };
        } catch (err) {
          return { ok: false, stdout: '', stderr: err.message };
        }
      },
    });
    assert.equal(verifiedPr.verified, true);
    assert.equal(verifiedPr.method, 'gh_pr');
    assert.equal(verifiedPr.mergeCommitSha, 'deadbeef1234');

    // 6. OPEN PR with deleted branch -> fails!
    const openPr = verifyCompletedMerge({
      cwd: workRepo,
      targetBranch: 'v2',
      sourceBranch: 'feat/feat-040-merge',
      codePr: 'https://github.com/Breakpoint23/handoff/pull/40',
      ghAvailable: true,
      execFn: (cmd, args, cwd) => {
        if (cmd === 'gh') {
          return {
            ok: true,
            stdout: JSON.stringify({
              state: 'OPEN',
              baseRefName: 'v2',
              url: 'https://github.com/Breakpoint23/handoff/pull/40',
            }),
            stderr: '',
          };
        }
        try {
          return {
            ok: true,
            stdout: execFileSync(cmd, args, {
              cwd,
              encoding: 'utf8',
              stdio: ['ignore', 'pipe', 'pipe'],
            }).trim(),
            stderr: '',
          };
        } catch (err) {
          return { ok: false, stdout: '', stderr: err.message };
        }
      },
    });
    assert.equal(openPr.verified, false);
    assert.ok(openPr.failures.some((f) => /not MERGED/i.test(f)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-040: runner + server deterministic auto-close marks ticket & batch_items done on verified merge and escalates on failed verification', async () => {
  const store = new MemoryDbStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-autoclose-e2e-'));
  const repoDir = path.join(tmpRoot, 'handoff');
  fs.mkdirSync(repoDir, { recursive: true });

  const { server, baseUrl } = await startTestServer(store, {
    runnerToken: 'tok-autoclose',
    auth: { username: 'admin', password: '', passwordHash: '', sessionSecret: 'test-secret' },
  });

  try {
    await store.createProject({
      name: 'Handoff',
      slug: 'handoff',
      default_branch: 'v2',
      default_harness: 'claude',
    });
    const itemA = await store.createItem({
      project: 'handoff',
      type: 'feature',
      title: 'Batch Item 1',
      status: 'in_progress',
    });
    const itemB = await store.createItem({
      project: 'handoff',
      type: 'feature',
      title: 'Batch Item 2',
      status: 'in_progress',
    });

    // Create and approve a batched Merge Approval Card -> dispatches action='merge' on itemB with batch_items=[itemA, itemB]
    const mergePropRes = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'merge',
        itemId: itemA.id,
        codeBranch: 'feat/feat-040-batch',
        targetBranch: 'v2',
        codePr: 'https://github.com/Breakpoint23/handoff/pull/40',
        batchItems: [itemA.id, itemB.id],
        summary: 'Ready to merge batch',
      }),
    });
    assert.equal(mergePropRes.status, 201);
    const { proposal: mergeProp } = await mergePropRes.json();

    const approveRes = await fetch(`${baseUrl}/api/proposals/${mergeProp.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(approveRes.status, 200);

    // Run runner with verified merge -> BOTH itemA and itemB auto-close to done with completion notes!
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'tok-autoclose',
        runnerId: 'runner-autoclose',
        projectPaths: { handoff: repoDir },
        runner: { maxConcurrency: 1, harness: 'claude' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs-ok'),
      detectHarnessesFn: async () => ({
        defaultHarness: 'claude',
        installedIds: ['claude'],
        harnesses: createDefaultHarnessRegistry()
          .getStaticCatalog()
          .map((h) => ({ ...h, installed: true, authenticated: true })),
      }),
      detectGhFn: async () => ({ installed: true, authenticated: true, version: '2.50' }),
      verifyMergeFn: () => ({
        verified: true,
        method: 'gh_pr',
        mergeCommitSha: 'a1b2c3d',
        prUrl: 'https://github.com/Breakpoint23/handoff/pull/40',
        failures: [],
        summary: 'Verified merge into v2 (a1b2c3d) via GitHub PR with clean working tree.',
      }),
      spawnFn: async () => ({
        ok: true,
        code: 0,
        externalSessionId: 'merge-sess-1',
        response: 'Merged PR #40 into v2 cleanly.',
        numTurns: 1,
        durationMs: 40,
      }),
      logger: { log() {}, error() {} },
    });

    const closedA = await store.getItem(itemA.id);
    const closedB = await store.getItem(itemB.id);
    assert.equal(closedA.status, 'done', 'Batch item 1 must auto-close to done');
    assert.equal(closedB.status, 'done', 'Batch item 2 must auto-close to done');
    assert.match(closedA.body, /Auto-closed after verified merge completion/);
    assert.match(closedB.body, /Auto-closed after verified merge completion/);
    assert.equal(closedA.code_pr, 'https://github.com/Breakpoint23/handoff/pull/40');
    assert.equal(closedB.code_pr, 'https://github.com/Breakpoint23/handoff/pull/40');
    // Zero extra propose-update approval cards created
    assert.equal((await store.listProposals({ itemId: itemA.id, status: 'pending' })).length, 0);
    assert.equal((await store.listProposals({ itemId: itemB.id, status: 'pending' })).length, 0);

    // Case 2: Failed post-merge verification (dirty tree) -> keeps item in_progress and raises approval card!
    const itemC = await store.createItem({
      project: 'handoff',
      type: 'feature',
      title: 'Dirty Merge Ticket',
      status: 'in_progress',
    });
    await store.enqueueSession({
      itemId: itemC.id,
      action: 'merge',
      harness: 'claude',
      metadata: {
        source_branch: 'feat/dirty-merge',
        target_branch: 'v2',
        code_pr: 'https://github.com/Breakpoint23/handoff/pull/41',
      },
    });

    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'tok-autoclose',
        runnerId: 'runner-autoclose-fail',
        projectPaths: { handoff: repoDir },
        runner: { maxConcurrency: 1, harness: 'claude' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs-fail'),
      detectHarnessesFn: async () => ({
        defaultHarness: 'claude',
        installedIds: ['claude'],
        harnesses: createDefaultHarnessRegistry()
          .getStaticCatalog()
          .map((h) => ({ ...h, installed: true, authenticated: true })),
      }),
      detectGhFn: async () => ({ installed: true, authenticated: true, version: '2.50' }),
      verifyMergeFn: () => ({
        verified: false,
        method: 'failed',
        mergeCommitSha: '',
        prUrl: 'https://github.com/Breakpoint23/handoff/pull/41',
        failures: ['Working tree is dirty after merge (2 uncommitted items).'],
        summary: 'Merge verification failed: Working tree is dirty after merge.',
      }),
      spawnFn: async () => ({
        ok: true,
        code: 0,
        externalSessionId: 'merge-sess-2',
        response: 'Attempted merge.',
        numTurns: 1,
        durationMs: 30,
      }),
      logger: { log() {}, error() {} },
    });

    const stillOpenC = await store.getItem(itemC.id);
    assert.equal(stillOpenC.status, 'in_progress', 'Failed merge verification must NOT auto-close ticket');
    const escProps = await store.listProposals({ itemId: itemC.id, status: 'pending' });
    assert.equal(escProps.length, 1);
    assert.equal(escProps[0].mode, 'approval');
    assert.match(escProps[0].title, /Merge Verification Failed/);
    assert.match(escProps[0].summary, /Working tree is dirty/);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('FEAT-040: DbStore SQL contract maintains parity with MemoryDbStore for autoCloseMergedItems', async () => {
  const items = new Map([
    [
      'FEAT-040',
      {
        id: 'FEAT-040',
        project_slug: 'handoff',
        type: 'feature',
        title: 'Primary',
        status: 'in_progress',
        priority: 'high',
        labels: [],
        body: 'Initial body',
        code_branch: 'feat/feat-040',
        code_pr: '',
        chat_id: '',
        chat_harness: '',
        author: 'user',
        created_at: new Date(),
        updated_at: new Date(),
      },
    ],
    [
      'FEAT-041',
      {
        id: 'FEAT-041',
        project_slug: 'handoff',
        type: 'feature',
        title: 'Batch Sibling',
        status: 'in_progress',
        priority: 'medium',
        labels: [],
        body: 'Sibling body',
        code_branch: 'feat/feat-040',
        code_pr: '',
        chat_id: '',
        chat_harness: '',
        author: 'user',
        created_at: new Date(),
        updated_at: new Date(),
      },
    ],
  ]);

  const fakeClient = {
    async query(sql, params = []) {
      const norm = String(sql).replace(/\s+/g, ' ').trim();
      if (norm === 'BEGIN' || norm === 'COMMIT' || norm === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }
      if (norm.startsWith('SELECT * FROM agent_sessions WHERE id = $1')) {
        return {
          rows: [
            {
              id: 'sess-merge-sql',
              item_id: 'FEAT-040',
              action: 'merge',
              metadata: {
                source_branch: 'feat/feat-040',
                target_branch: 'v2',
                code_pr: 'https://github.com/Breakpoint23/handoff/pull/40',
                batch_items: ['FEAT-040', 'FEAT-041'],
              },
            },
          ],
          rowCount: 1,
        };
      }
      if (norm.startsWith('SELECT * FROM items WHERE LOWER(id) = LOWER($1)')) {
        const hit = items.get(String(params[0]).toUpperCase());
        return { rows: hit ? [hit] : [], rowCount: hit ? 1 : 0 };
      }
      if (norm.startsWith('SELECT i.*') && norm.includes('FROM items i')) {
        const hit = items.get(String(params[0]).toUpperCase());
        return {
          rows: hit ? [{ ...hit, messages_count: 0, pending_proposals_count: 0 }] : [],
          rowCount: hit ? 1 : 0,
        };
      }
      if (norm.startsWith('UPDATE items SET project_slug = $2')) {
        const hit = items.get(String(params[0]).toUpperCase());
        if (hit) {
          hit.status = params[4];
          hit.body = params[7];
          hit.code_branch = params[8];
          hit.code_pr = params[9];
          return { rows: [hit], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }
      if (norm.startsWith('UPDATE proposals SET status = \'rejected\'')) {
        return { rows: [], rowCount: 0 };
      }
      if (norm.startsWith('INSERT INTO messages')) {
        return {
          rows: [
            {
              id: 'msg-' + params[0],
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
      if (norm.startsWith('UPDATE items SET updated_at = NOW()')) {
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };

  const db = new DbStore({ connect: async () => fakeClient, query: fakeClient.query });
  const res = await db.autoCloseMergedItems({
    sessionId: 'sess-merge-sql',
    note: 'Merged feat/feat-040 into v2 (abc1234). Auto-closed after verified merge completion.',
    codeBranch: 'feat/feat-040',
    codePr: 'https://github.com/Breakpoint23/handoff/pull/40',
    author: 'agent:claude',
  });

  assert.deepEqual(
    res.closedItems.map((i) => `${i.id}:${i.status}`),
    ['FEAT-040:done', 'FEAT-041:done']
  );
  assert.equal(res.messages.length, 2);
  assert.match(items.get('FEAT-040').body, /Auto-closed after verified merge completion/);
  assert.match(items.get('FEAT-041').body, /Auto-closed after verified merge completion/);

  // Idempotent second call closes 0 items because both are already done
  const res2 = await db.autoCloseMergedItems({ sessionId: 'sess-merge-sql', note: 'Duplicate call' });
  assert.equal(res2.closedItems.length, 0);
});

// ---- FEAT-047: Merge Visual Change Map, Orchestrator Wiring & Store Parity ----

test('FEAT-047: buildGitChangeMap parses real temp git repo across all 5 layers with renames, binary, hunks, risks, and truncation', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cm-repo-'));
  try {
    const git = (...args) =>
      execFileSync('git', args, {
        cwd: tmpDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });

    git('init', '-b', 'v2');
    git('config', 'user.email', 'test@handoff.local');
    git('config', 'user.name', 'Test User');

    fs.mkdirSync(path.join(tmpDir, 'src/core'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'public/js'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'src/core/old-auth.js'),
      [
        'export function checkAuth(user) {',
        '  if (!user) return false;',
        '  if (!user.id) return false;',
        '  return Boolean(user.active);',
        '}',
        'export function getUserRole(user) {',
        '  return user?.role || "viewer";',
        '}',
        'export function hasScope(user, scope) {',
        '  return Array.isArray(user?.scopes) && user.scopes.includes(scope);',
        '}',
        '',
      ].join('\n')
    );
    fs.writeFileSync(
      path.join(tmpDir, 'public/js/app.js'),
      'export const version = 1;\nconsole.log(version);\n'
    );
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{\n  "name": "demo",\n  "version": "1.0.0"\n}\n');
    git('add', '-A');
    git('commit', '-m', 'base v2');

    // Create feature branch with all 5 layers + rename + binary
    git('checkout', '-b', 'feat/feat-047-demo');

    // 1. Schema layer (SQL migration -> schema_migration high risk)
    fs.mkdirSync(path.join(tmpDir, 'src/db/migrations'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'src/db/migrations/004_demo.sql'),
      'ALTER TABLE proposals ADD COLUMN IF NOT EXISTS audit_tag TEXT;\nCREATE INDEX IF NOT EXISTS idx_audit ON proposals(audit_tag);\n'
    );

    // 2. Backend layer (rename + modify auth file -> auth_security high risk)
    git('mv', 'src/core/old-auth.js', 'src/core/auth-guard.js');
    fs.writeFileSync(
      path.join(tmpDir, 'src/core/auth-guard.js'),
      [
        'export function checkAuth(user) {',
        '  if (!user) return false;',
        '  if (!user.id) return false;',
        '  return Boolean(user.active);',
        '}',
        'export function getUserRole(user) {',
        '  return user?.role || "viewer";',
        '}',
        'export function hasScope(user, scope) {',
        '  return Array.isArray(user?.scopes) && user.scopes.includes(scope);',
        '}',
        'export function isAdmin(user) {',
        '  return user?.role === "admin";',
        '}',
        '',
      ].join('\n')
    );

    // 3. Frontend layer (JS modification + binary PNG asset -> binary_files medium risk)
    fs.writeFileSync(
      path.join(tmpDir, 'public/js/app.js'),
      'export const version = 2;\nexport const feature = "change-map";\nconsole.log(version, feature);\n'
    );
    fs.mkdirSync(path.join(tmpDir, 'public/img'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'public/img/icon.png'),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
    );

    // 4. Tests layer
    fs.mkdirSync(path.join(tmpDir, 'test'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, 'test/v2-demo.test.js'),
      'import test from "node:test";\ntest("ok", () => {});\n'
    );

    // 5. Config layer
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{\n  "name": "demo",\n  "version": "1.1.0"\n}\n');

    git('add', '-A');
    git('commit', '-m', 'feat: layered changes');

    const cm = buildGitChangeMap({ cwd: tmpDir, targetBranch: 'v2' });
    assert.ok(cm, 'buildGitChangeMap should return a normalized change map');
    assert.equal(cm.baseRef, 'v2');
    assert.ok(cm.headSha.length >= 6);
    assert.equal(cm.totals.files, 6);
    assert.equal(cm.totals.binaryFiles, 1);
    assert.ok(cm.totals.additions > 0);
    assert.ok(cm.totals.deletions > 0);
    assert.equal(cm.truncatedCount, 0);

    // Layer distribution checks
    assert.equal(cm.layers.schema.files, 1);
    assert.equal(cm.layers.backend.files, 1);
    assert.equal(cm.layers.frontend.files, 2); // app.js + icon.png
    assert.equal(cm.layers.tests.files, 1);
    assert.equal(cm.layers.config.files, 1);

    // Rename handling
    const renamed = cm.files.find((f) => f.path === 'src/core/auth-guard.js');
    assert.ok(renamed, 'renamed backend file should be present');
    assert.equal(renamed.status, 'R');
    assert.equal(renamed.oldPath, 'src/core/old-auth.js');
    assert.equal(renamed.layer, 'backend');
    assert.ok(renamed.patch && renamed.patch.includes('@@'));

    // Binary handling
    const binFile = cm.files.find((f) => f.path === 'public/img/icon.png');
    assert.ok(binFile, 'binary file should be present');
    assert.equal(binFile.binary, true);
    assert.equal(binFile.additions, 0);
    assert.equal(binFile.deletions, 0);
    assert.equal(binFile.patch, undefined);

    // Automated risk flags
    const riskCodes = new Set(cm.risks.map((r) => r.code));
    assert.ok(riskCodes.has('schema_migration'));
    assert.ok(riskCodes.has('auth_security'));
    assert.ok(riskCodes.has('binary_files'));
    assert.equal(cm.risks.find((r) => r.code === 'schema_migration').severity, 'high');
    assert.equal(cm.risks.find((r) => r.code === 'auth_security').severity, 'high');

    // Truncation preserves exact pre-truncation aggregate totals & churn order
    const capped = buildGitChangeMap({ cwd: tmpDir, targetBranch: 'v2', maxFiles: 2 });
    assert.equal(capped.files.length, 2);
    assert.equal(capped.truncatedCount, 4);
    assert.deepEqual(capped.totals, cm.totals);
    assert.deepEqual(capped.layers, cm.layers);
    assert.ok(
      capped.files[0].additions + capped.files[0].deletions >=
        capped.files[1].additions + capped.files[1].deletions
    );

    // Non-fatal null on missing ref or invalid cwd
    assert.equal(buildGitChangeMap({ cwd: tmpDir, targetBranch: 'nonexistent-branch-xyz' }), null);
    assert.equal(buildGitChangeMap({ cwd: os.tmpdir(), targetBranch: 'v2' }), null);

    // Pure helper checks
    assert.deepEqual(expandNumstatRename('src/{old => new}/auth.js'), {
      path: 'src/new/auth.js',
      oldPath: 'src/old/auth.js',
    });
    assert.deepEqual(expandNumstatRename('src/{ => sub}/file.js'), {
      path: 'src/sub/file.js',
      oldPath: 'src/file.js',
    });
    assert.equal(classifyChangeLayer('test/v2-auth.test.js'), 'tests');
    assert.equal(classifyChangeLayer('src/db/migrations/005_idx.sql'), 'schema');
    assert.equal(classifyChangeLayer('public/styles.css'), 'frontend');
    assert.equal(classifyChangeLayer('.github/workflows/ci.yml'), 'config');
    assert.equal(classifyChangeLayer('src/server.js'), 'backend');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-047: runCrossHarnessOrchestration attaches changeMap across both default checkPrMergeReadiness and custom checkReadinessFn paths (non-fatal when git unavailable)', async () => {
  const bareDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cm-bare-'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cm-work-'));
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cm-logs-'));
  try {
    const runGit = (cwd, ...args) =>
      execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });

    runGit(bareDir, 'init', '--bare', '-b', 'v2');
    runGit(workDir, 'init', '-b', 'v2');
    runGit(workDir, 'config', 'user.email', 'test@handoff.local');
    runGit(workDir, 'config', 'user.name', 'Test User');
    runGit(workDir, 'remote', 'add', 'origin', bareDir);
    fs.mkdirSync(path.join(workDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(workDir, 'src/index.js'), 'export const x = 1;\n');
    runGit(workDir, 'add', '-A');
    runGit(workDir, 'commit', '-m', 'init v2');
    runGit(workDir, 'push', '-u', 'origin', 'v2');

    runGit(workDir, 'checkout', '-b', 'feat/feat-047-orch');
    fs.writeFileSync(path.join(workDir, 'src/index.js'), 'export const x = 2;\nexport const y = 3;\n');
    runGit(workDir, 'add', '-A');
    runGit(workDir, 'commit', '-m', 'feat: update index');
    runGit(workDir, 'push', '-u', 'origin', 'feat/feat-047-orch');

    const makeMockAdapter = (id, fn) => ({
      id,
      defaultTransport: 'stream-json',
      defaultCommand: id,
      runTurn: async (opts) => fn(opts),
    });

    const baseOpts = {
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          explore: { enabled: false, harness: 'claude', model: '', adapter: null },
          implement: {
            stage: 'implement',
            enabled: true,
            harness: 'claude',
            model: 'claude-sonnet-4-5',
            transport: 'stream-json',
            command: 'claude',
            adapter: makeMockAdapter('claude', async () => ({
              ok: true,
              code: 0,
              externalSessionId: 'impl-cm-1',
              response: 'Completed stage successfully.',
              numTurns: 1,
              durationMs: 20,
            })),
          },
          review: {
            stage: 'review',
            enabled: true,
            harness: 'codex',
            model: 'gpt-5.1-codex-mini',
            transport: 'stream-json',
            command: 'codex',
            adapter: makeMockAdapter('codex', async () => ({
              ok: true,
              code: 0,
              externalSessionId: 'rev-cm-1',
              response: 'VERDICT: APPROVE\nLooks clean.',
              numTurns: 1,
              durationMs: 15,
            })),
          },
        },
      },
      session: {
        id: 'sess-cm-1',
        harness: 'claude',
        action: 'orchestrate',
        metadata: { target_branch: 'v2', delivery_policy: 'pr_approval' },
      },
      item: {
        id: 'FEAT-047',
        project: 'handoff',
        title: 'Change Map',
        type: 'feature',
        status: 'todo',
        priority: 'high',
        body: '## Implementation Plan\nAlready planned.\n',
      },
      project: { slug: 'handoff', name: 'Handoff', default_branch: 'v2' },
      logsDir,
      cliPath: CLI_PATH,
      ghAvailable: false,
      logger: { log() {}, error() {}, warn() {} },
    };

    // Path 1: default checkPrMergeReadiness against real temp repo
    const submittedDefault = [];
    const res1 = await runCrossHarnessOrchestration({
      ...baseOpts,
      cwd: workDir,
      onSubmitMergeProposal: async (payload) => {
        submittedDefault.push(payload);
        return { proposal: { id: 'prop-cm-1' } };
      },
    });
    assert.equal(res1.ok, true);
    assert.equal(submittedDefault.length, 1);
    assert.ok(submittedDefault[0].changeMap, 'default readiness path must attach changeMap');
    assert.equal(submittedDefault[0].changeMap.totals.files, 1);
    assert.equal(submittedDefault[0].changeMap.files[0].path, 'src/index.js');

    // Path 2: custom checkReadinessFn still computes changeMap from cwd
    const submittedCustom = [];
    const res2 = await runCrossHarnessOrchestration({
      ...baseOpts,
      cwd: workDir,
      checkReadinessFn: async () => ({
        ready: true,
        branch: 'feat/feat-047-orch',
        headSha: 'abc1234',
        prUrl: 'https://github.com/Breakpoint23/handoff/pull/47',
        summary: 'Readiness OK',
      }),
      onSubmitMergeProposal: async (payload) => {
        submittedCustom.push(payload);
        return { proposal: { id: 'prop-cm-2' } };
      },
    });
    assert.equal(res2.ok, true);
    assert.equal(submittedCustom.length, 1);
    assert.ok(submittedCustom[0].changeMap, 'custom checkReadinessFn path must attach changeMap');
    assert.equal(submittedCustom[0].changeMap.files[0].path, 'src/index.js');

    // Path 3: non-fatal when git diff is unavailable
    const submittedNoGit = [];
    const res3 = await runCrossHarnessOrchestration({
      ...baseOpts,
      cwd: logsDir, // not a git repo
      checkReadinessFn: async () => ({
        ready: true,
        branch: 'feat/feat-047-orch',
        headSha: 'abc1234',
        summary: 'Readiness OK',
      }),
      onSubmitMergeProposal: async (payload) => {
        submittedNoGit.push(payload);
        return { proposal: { id: 'prop-cm-3' } };
      },
    });
    assert.equal(res3.ok, true);
    assert.equal(submittedNoGit.length, 1);
    assert.equal(submittedNoGit[0].changeMap, undefined);
  } finally {
    fs.rmSync(bareDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test('FEAT-047: POST /api/proposals whitelists change_map and DbStore/MemoryDbStore normalize identically', async () => {
  const store = new MemoryDbStore();
  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: '',
  });

  const rawChangeMap = {
    baseRef: 'v2',
    headSha: 'deadbeef',
    totals: { files: 3, additions: 120, deletions: 15, binaryFiles: 1 },
    files: [
      {
        path: './src/db/migrations/004_test.sql',
        status: 'a',
        additions: 100,
        deletions: 0,
        binary: false,
        patch: Array.from({ length: 80 }, (_, i) => `+line ${i + 1}`).join('\n'),
      },
      {
        path: 'public/img/logo.png',
        status: 'A',
        additions: 99, // binary must clamp to 0
        deletions: 5,
        binary: true,
        patch: 'should-be-dropped',
      },
      {
        path: 'src/core/auth.js',
        oldPath: './src/core/legacy-auth.js',
        status: 'R',
        additions: 20,
        deletions: 15,
        binary: false,
        patch: '@@ -1,2 +1,2 @@\n-old\n+new',
      },
    ],
  };

  try {
    await store.createProject({ name: 'Handoff', slug: 'handoff', default_branch: 'v2' });
    const item = await store.createItem({
      project: 'handoff',
      type: 'feature',
      title: 'Visual Change Map',
      status: 'in_progress',
    });

    // 1. POST /api/proposals with camelCase changeMap
    const res1 = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'merge',
        itemId: item.id,
        codeBranch: 'feat/feat-047',
        targetBranch: 'v2',
        changeMap: rawChangeMap,
        summary: 'Merge with change map',
      }),
    });
    assert.equal(res1.status, 201);
    const data1 = await res1.json();
    const memMap = data1.proposal.payload.change_map;
    assert.ok(memMap, 'change_map should be persisted in proposal payload');
    assert.equal(data1.proposal.payload.changeMap, undefined, 'camelCase changeMap must be stripped');
    assert.equal(memMap.files[0].path, 'src/db/migrations/004_test.sql');
    assert.equal(memMap.files[0].patchTruncated, true);
    assert.equal(memMap.files[0].patch.split('\n').length, 60);
    const binEntry = memMap.files.find((f) => f.path === 'public/img/logo.png');
    assert.equal(binEntry.additions, 0);
    assert.equal(binEntry.patch, undefined);

    // 2. Invalid change_map payload is cleanly stripped
    const resInvalid = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'merge',
        itemId: item.id,
        codeBranch: 'feat/feat-047',
        targetBranch: 'v2',
        change_map: 'not-a-valid-map',
      }),
    });
    assert.equal(resInvalid.status, 201);
    const dataInvalid = await resInvalid.json();
    assert.equal(dataInvalid.proposal.payload.change_map, undefined);

    // 3. DbStore parity check against MemoryDbStore using fake Postgres client
    let persistedPayload = null;
    const itemRow = {
      id: item.id,
      project_slug: 'handoff',
      type: 'feature',
      title: 'Visual Change Map',
      status: 'in_progress',
      priority: 'high',
      labels: [],
      code_branch: 'feat/feat-047',
      code_pr: '',
      chat_id: '',
      body: '',
      created_at: new Date(),
      updated_at: new Date(),
    };
    const fakeClient = {
      async query(sql, params = []) {
        const norm = sql.replace(/\s+/g, ' ').trim();
        if (norm === 'BEGIN' || norm === 'COMMIT' || norm === 'ROLLBACK') {
          return { rows: [], rowCount: 0 };
        }
        if (norm.startsWith('SELECT * FROM items WHERE LOWER(id) = LOWER($1)')) {
          return { rows: [itemRow], rowCount: 1 };
        }
        if (norm.startsWith('SELECT default_branch FROM projects WHERE slug = $1')) {
          return { rows: [{ default_branch: 'v2' }], rowCount: 1 };
        }
        if (norm.startsWith('INSERT INTO proposals')) {
          persistedPayload = JSON.parse(params[8]);
          return {
            rows: [
              {
                id: params[0],
                item_id: params[1],
                session_id: params[2],
                message_id: params[3],
                mode: params[4],
                title: params[5],
                summary: params[6],
                author: params[7],
                payload: persistedPayload,
                status: 'pending',
                decision_note: '',
                created_at: new Date(),
                resolved_at: null,
              },
            ],
            rowCount: 1,
          };
        }
        if (norm.startsWith('INSERT INTO messages')) {
          return {
            rows: [
              {
                id: 501,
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
        if (norm.startsWith('SELECT i.*') && norm.includes('FROM items i')) {
          return { rows: [{ ...itemRow, messages_count: 1, pending_proposals_count: 1 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      },
      release() {},
    };
    const dbStore = new DbStore({ connect: async () => fakeClient, query: fakeClient.query });
    const dbRes = await dbStore.createProposal({
      mode: 'merge',
      itemId: item.id,
      title: 'Merge with change map',
      summary: 'Merge with change map',
      author: 'agent',
      payload: {
        codeBranch: 'feat/feat-047',
        targetBranch: 'v2',
        changeMap: rawChangeMap,
      },
    });

    assert.equal(dbRes.proposal.payload.changeMap, undefined);
    assert.deepEqual(dbRes.proposal.payload.change_map, memMap);
    assert.deepEqual(dbRes.proposal.payload.change_map, normalizeChangeMap(rawChangeMap));
  } finally {
    server.close();
  }
});

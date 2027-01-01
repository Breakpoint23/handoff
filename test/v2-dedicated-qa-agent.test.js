import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ITEM_AGENT_TYPE,
  ITEM_QA_AGENT_TYPE,
  SYSTEM_CHANNEL_ITEM_TYPES,
  ALL_ITEM_TYPES,
  isAgentItem,
  isQaAgentItem,
  isSystemChannelItem,
  getQaAgentItemId,
} from '../src/core/markdown.js';
import { DbStore, applyPayloadToItem } from '../src/core/db-store.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';
import {
  evaluateClaimCandidate,
  buildActiveSiblingsSnapshot,
} from '../src/core/worktree-policy.js';
import { buildRunnerPrompt } from '../src/core/agent-tools-prompt.js';
import { dispatchBugHunt } from '../src/core/handoff-ops.js';
import { buildBugHuntPrompt } from '../src/core/qa/prompts.js';
import {
  parseMcpSessionContext,
  filterMcpToolsForContext,
  createHandoffMcpServer,
} from '../src/core/mcp-server.js';
import { evaluateHandoffOperationPolicy } from '../src/core/permissions/handoff-policy.js';
import { evaluatePermissionRequest } from '../src/core/permission-policy.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { createDefaultHarnessRegistry } from '../src/core/harnesses/index.js';
import { buildChatPickerEntries } from '../public/js/modules/chat-picker.js';
import { groupSidebarChatsByProject } from '../public/js/modules/chat-workspace.js';
import {
  buildMobileProjectStripItems,
  groupInboxItemsByProject,
} from '../public/js/modules/workspace-nav.js';

test('FEAT-106: Migration 012_dedicated_qa_agent.sql is idempotent and defines qa_agent + Bettenburg qa_findings columns', () => {
  const sql = fs.readFileSync(
    path.resolve('src/db/migrations/012_dedicated_qa_agent.sql'),
    'utf8'
  );
  assert.match(sql, /pg_constraint/i);
  assert.match(sql, /DROP CONSTRAINT IF EXISTS/i);
  assert.match(
    sql,
    /ADD CONSTRAINT items_type_check CHECK\s*\(type IN \('bug', 'feature', 'agent', 'qa_agent'\)\)/i
  );
  assert.match(
    sql,
    /CREATE UNIQUE INDEX IF NOT EXISTS idx_items_unique_qa_agent_per_project\s+ON items \(project_slug\)\s+WHERE type = 'qa_agent'/i
  );
  assert.match(sql, /'QA-' \|\| UPPER\(REGEXP_REPLACE\(p\.slug/i);
  assert.match(sql, /WHERE p\.slug <> 'general'/i);
  assert.match(sql, /ON CONFLICT DO NOTHING/i);

  for (const col of [
    'summary TEXT NOT NULL DEFAULT',
    'expected TEXT NOT NULL DEFAULT',
    'actual TEXT NOT NULL DEFAULT',
    'impact TEXT NOT NULL DEFAULT',
    'surface TEXT NOT NULL DEFAULT',
    'suggested_priority TEXT NOT NULL DEFAULT',
    'last_seen_run_id UUID REFERENCES qa_runs\\(id\\) ON DELETE SET NULL',
    'occurrence_count INTEGER NOT NULL DEFAULT 1',
  ]) {
    assert.match(sql, new RegExp(`ADD COLUMN IF NOT EXISTS\\s+${col}`, 'i'));
  }
});

test('FEAT-106: Canonical system-channel helpers in markdown-core / markdown', () => {
  assert.equal(ITEM_QA_AGENT_TYPE, 'qa_agent');
  assert.deepEqual(SYSTEM_CHANNEL_ITEM_TYPES, ['agent', 'qa_agent']);
  assert.deepEqual(ALL_ITEM_TYPES, ['bug', 'feature', 'agent', 'qa_agent']);

  const agentItem = { id: 'AGENT-DEMO', type: 'agent', project: 'demo' };
  const qaItem = { id: 'QA-DEMO', type: 'qa_agent', project: 'demo' };
  const bugItem = { id: 'BUG-001', type: 'bug', project: 'demo' };

  assert.equal(isAgentItem(agentItem), true);
  assert.equal(isAgentItem(qaItem), false);
  assert.equal(isQaAgentItem(qaItem), true);
  assert.equal(isQaAgentItem(agentItem), false);
  assert.equal(isSystemChannelItem(agentItem), true);
  assert.equal(isSystemChannelItem(qaItem), true);
  assert.equal(isSystemChannelItem(bugItem), false);

  assert.equal(getQaAgentItemId('general'), '');
  assert.equal(getQaAgentItemId('GENERAL'), '');
  assert.equal(getQaAgentItemId(''), '');
  assert.equal(getQaAgentItemId('   '), '');
  assert.equal(getQaAgentItemId('handoff'), 'QA-HANDOFF');
  assert.equal(getQaAgentItemId('My App'), 'QA-MY-APP');
});

test('FEAT-106: MemoryDbStore parity for QA-<SLUG> lifecycle, isolation, rename, and fail-closed enqueue', async () => {
  const store = new MemoryDbStore();

  // general has AGENT-WORKSPACE but NEVER a QA channel
  assert.equal(await store.getItem('QA-GENERAL'), null);
  await assert.rejects(
    () => store.ensureProjectQaAgent('general'),
    (err) => err.status === 400 && /concrete project slug/i.test(err.message)
  );
  await assert.rejects(
    () => store.ensureProjectQaAgent(''),
    (err) => err.status === 400
  );

  // createProject automatically creates both AGENT-ALPHA and QA-ALPHA
  await store.createProject({ name: 'Alpha App', slug: 'alpha', default_branch: 'main' });
  const qaAlpha = await store.getItem('QA-ALPHA');
  assert.ok(qaAlpha);
  assert.equal(qaAlpha.type, ITEM_QA_AGENT_TYPE);
  assert.equal(qaAlpha.title, 'Alpha App QA Agent');
  assert.equal(qaAlpha.project, 'alpha');

  // listAgentChannels strictly returns type === 'agent'
  const agentChannels = await store.listAgentChannels();
  assert.ok(agentChannels.every((c) => c.type === ITEM_AGENT_TYPE));
  assert.ok(agentChannels.some((c) => c.id === 'AGENT-ALPHA'));
  assert.ok(!agentChannels.some((c) => c.id === 'QA-ALPHA'));

  // listItems excludes both agent and qa_agent by default
  const defaultItems = await store.listItems({ project: 'alpha' });
  assert.equal(defaultItems.length, 0);
  const explicitQaItems = await store.listItems({ project: 'alpha', type: 'qa_agent' });
  assert.equal(explicitQaItems.length, 1);
  assert.equal(explicitQaItems[0].id, 'QA-ALPHA');

  // getAgentContextSnapshot excludes both agent and qa_agent
  const snapshot = await store.getAgentContextSnapshot('alpha');
  assert.equal(snapshot.openItems.length, 0);

  // updateProject renames both Agent and QA Agent titles
  await store.updateProject('alpha', { name: 'Alpha Prime' });
  assert.equal((await store.getItem('AGENT-ALPHA')).title, 'Alpha Prime Agent');
  assert.equal((await store.getItem('QA-ALPHA')).title, 'Alpha Prime QA Agent');

  // applyPayloadToItem / updateItem preserves qa_agent type & project and ignores append_note
  const updatedQa = await store.updateItem('QA-ALPHA', {
    type: 'bug',
    project: 'general',
    append_note: 'Should be ignored',
  });
  assert.equal(updatedQa.type, ITEM_QA_AGENT_TYPE);
  assert.equal(updatedQa.project, 'alpha');
  assert.doesNotMatch(updatedQa.body, /Should be ignored/);

  // deleteItem rejects QA-<SLUG>
  await assert.rejects(() => store.deleteItem('QA-ALPHA'), /QA Agent channel/i);

  // Fail-closed enqueue on QA-ALPHA
  for (const badAction of ['work', 'orchestrate', 'merge', 'plan']) {
    await assert.rejects(
      () => store.enqueueSession({ itemId: 'QA-ALPHA', action: badAction, sandbox: true }),
      (err) => err.status === 400 && err.code === 'QA_AGENT_READONLY_ONLY'
    );
  }
  await assert.rejects(
    () => store.enqueueSession({ itemId: 'QA-ALPHA', action: 'message', sandbox: false }),
    (err) => err.status === 400 && err.code === 'QA_AGENT_READONLY_ONLY'
  );

  // Allowed message enqueue normalizes sandbox=true, qa_mode='bug-hunt', and never mutates chat_id/code_branch
  const okDispatch = await store.enqueueSession({
    itemId: 'QA-ALPHA',
    action: 'message',
    message: 'Run smoke sweep',
    codeBranch: 'feat/should-ignore',
    chatId: 'chat-should-ignore',
  });
  assert.equal(okDispatch.session.sandbox, true);
  assert.equal(okDispatch.session.metadata.qa_mode, 'bug-hunt');
  assert.equal(okDispatch.session.external_session_id, '');
  assert.equal((await store.getItem('QA-ALPHA')).code_branch, '');
  assert.equal((await store.getItem('QA-ALPHA')).chat_id, '');

  // deleteProject ignores both AGENT-ALPHA and QA-ALPHA in non-empty check and deletes both cleanly
  await store.deleteProject('alpha');
  assert.equal(await store.getItem('AGENT-ALPHA'), null);
  assert.equal(await store.getItem('QA-ALPHA'), null);
});

test('FEAT-106: DbStore SQL contract parity for ensureProjectQaAgent, deleteProject, listItems, snapshot, and fail-closed enqueue', async () => {
  const queries = [];
  const makeFakePool = (queryHandler) => {
    const fakeClient = {
      query: async (sql, params = []) => {
        const cleanSql = String(sql).replace(/\s+/g, ' ').trim();
        queries.push({ sql: cleanSql, params });
        if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(cleanSql)) return { rows: [], rowCount: 0 };
        return queryHandler(cleanSql, params);
      },
      release: () => {},
    };
    return {
      query: fakeClient.query,
      connect: async () => fakeClient,
    };
  };

  // 1. ensureProjectQaAgent rejects 'general' with 400 before touching DB
  const rejectStore = new DbStore(makeFakePool(() => ({ rows: [], rowCount: 0 })));
  await assert.rejects(
    () => rejectStore.ensureProjectQaAgent('general'),
    (err) => err.status === 400
  );
  assert.equal(queries.length, 0);

  // 2. deleteProject excludes both agent & qa_agent and cleans up both
  const delStore = new DbStore(
    makeFakePool((sql) => {
      if (sql.includes("COUNT(*)::int AS cnt")) return { rows: [{ cnt: 0 }], rowCount: 1 };
      if (sql.startsWith('DELETE FROM projects')) return { rows: [{ slug: 'alpha' }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    })
  );
  await delStore.deleteProject('alpha');
  assert.ok(
    queries.some((q) => q.sql.includes("type NOT IN ('agent', 'qa_agent')")),
    'deleteProject empty check must exclude both agent and qa_agent'
  );
  assert.ok(
    queries.some((q) => q.sql.includes("DELETE FROM items WHERE project_slug = $1 AND type IN ('agent', 'qa_agent')")),
    'deleteProject cleanup must delete both agent and qa_agent'
  );

  // 3. listItems & getAgentContextSnapshot exclude both agent and qa_agent
  queries.length = 0;
  const listStore = new DbStore(makeFakePool(() => ({ rows: [], rowCount: 0 })));
  await listStore.listItems({ project: 'alpha' });
  await listStore.getAgentContextSnapshot('alpha');
  assert.ok(queries.some((q) => q.sql.includes("i.type NOT IN ('agent', 'qa_agent')")));
  assert.ok(queries.some((q) => q.sql.includes("WHERE project_slug = $1 AND type NOT IN ('agent', 'qa_agent')")));

  // 4. _enqueueSessionWithClient fails closed on QA-<SLUG> mutating actions / sandbox=false
  const qaRow = {
    id: 'QA-ALPHA',
    project_slug: 'alpha',
    type: 'qa_agent',
    title: 'Alpha QA Agent',
    status: 'in_progress',
    priority: 'medium',
    labels: ['qa_agent'],
    author: 'system',
    body: '',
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
  const enqStore = new DbStore(
    makeFakePool((sql) => {
      if (sql.includes('FROM items WHERE LOWER(id)')) return { rows: [qaRow], rowCount: 1 };
      if (sql.includes('FROM projects WHERE slug')) return { rows: [{ default_harness: '', default_model: '', preferred_runner_id: '' }], rowCount: 1 };
      if (sql.includes('FROM app_settings')) return { rows: [], rowCount: 0 };
      return { rows: [], rowCount: 0 };
    })
  );
  await assert.rejects(
    () => enqStore.enqueueSession({ itemId: 'QA-ALPHA', action: 'work', sandbox: true }),
    (err) => err.status === 400 && err.code === 'QA_AGENT_READONLY_ONLY'
  );
  await assert.rejects(
    () => enqStore.enqueueSession({ itemId: 'QA-ALPHA', action: 'message', sandbox: false }),
    (err) => err.status === 400 && err.code === 'QA_AGENT_READONLY_ONLY'
  );

  // applyPayloadToItem directly preserves qa_agent invariants
  const preserved = applyPayloadToItem(
    { id: 'QA-ALPHA', project: 'alpha', type: 'qa_agent', title: 'Alpha QA Agent', body: 'base', labels: ['qa_agent'] },
    { project: 'other', type: 'bug', append_note: 'should skip' }
  );
  assert.equal(preserved.project, 'alpha');
  assert.equal(preserved.type, 'qa_agent');
  assert.equal(preserved.body, 'base');
});

test('FEAT-106: worktree-policy read_only_qa_agent concurrency, per-item serialization, and non-blocking guarantees', () => {
  const qaItem = { id: 'QA-DEMO', project: 'demo', type: 'qa_agent', title: 'Demo QA Agent' };
  const agentItem = { id: 'AGENT-DEMO', project: 'demo', type: 'agent', title: 'Demo Agent' };
  const ticketItem = { id: 'FEAT-010', project: 'demo', type: 'feature', title: 'Feature', code_branch: 'feat/feat-010' };
  const worktreeSettings = { byProject: { demo: { enabled: true, maxParallel: 2 } } };

  const activeAgentEntry = {
    session: { id: 's-agent', item_id: 'AGENT-DEMO', project: 'demo', action: 'message', status: 'running', sandbox: true },
    item: agentItem,
  };
  const activeHandsOnEntry = {
    session: { id: 's-handson', item_id: 'AGENT-DEMO', project: 'demo', action: 'work', status: 'running', sandbox: false },
    item: agentItem,
  };
  const activeTicketWorktreeEntry = {
    session: {
      id: 's-wt',
      item_id: 'FEAT-010',
      project: 'demo',
      action: 'orchestrate',
      status: 'running',
      sandbox: false,
      metadata: { worktree_mode: 'worktree', worktree_branch: 'feat/feat-010' },
    },
    item: ticketItem,
  };
  const activeQaEntry = {
    session: { id: 's-qa-1', item_id: 'QA-DEMO', project: 'demo', action: 'message', status: 'running', sandbox: true, metadata: { qa_mode: 'bug-hunt' } },
    item: qaItem,
  };

  // 1. QA-<SLUG> runs concurrently with AGENT-<SLUG>, Hands-On agent, and ticket worktrees
  const qaCand = { id: 's-qa-new', item_id: 'QA-DEMO', project: 'demo', action: 'message', sandbox: true };
  const d1 = evaluateClaimCandidate({
    candidate: qaCand,
    item: qaItem,
    activeSessions: [activeAgentEntry, activeHandsOnEntry, activeTicketWorktreeEntry],
    worktreeSettings,
  });
  assert.equal(d1.eligible, true);
  assert.equal(d1.domain, 'read_only_qa_agent');

  // 2. Two sessions on the SAME QA-<SLUG> serialize via per-item lock
  const d2 = evaluateClaimCandidate({
    candidate: qaCand,
    item: qaItem,
    activeSessions: [activeQaEntry],
    worktreeSettings,
  });
  assert.equal(d2.eligible, false);
  assert.equal(d2.reason, 'item_locked');

  // 3. Corrupted qa_agent session with sandbox=false fails closed
  const dCorrupt = evaluateClaimCandidate({
    candidate: { id: 's-qa-bad', item_id: 'QA-DEMO', project: 'demo', action: 'message', sandbox: false },
    item: qaItem,
    activeSessions: [],
    worktreeSettings,
  });
  assert.equal(dCorrupt.eligible, false);
  assert.equal(dCorrupt.reason, 'qa_agent_requires_sandbox');

  // 4. Active QA-<SLUG> NEVER blocks main-domain tickets, merge, Hands-On agent, or worktree tickets
  const mainTicketRes = evaluateClaimCandidate({
    candidate: { id: 's-main', item_id: 'FEAT-010', project: 'demo', action: 'work', sandbox: false },
    item: ticketItem,
    activeSessions: [activeQaEntry],
    worktreeSettings: {},
  });
  assert.equal(mainTicketRes.eligible, true);
  assert.equal(mainTicketRes.domain, 'main');

  const mergeRes = evaluateClaimCandidate({
    candidate: { id: 's-merge', item_id: 'FEAT-010', project: 'demo', action: 'merge', sandbox: false },
    item: ticketItem,
    project: { slug: 'demo', default_branch: 'v2' },
    activeSessions: [activeQaEntry],
    worktreeSettings,
  });
  assert.equal(mergeRes.eligible, true);
  assert.equal(mergeRes.domain, 'main');

  const wtRes = evaluateClaimCandidate({
    candidate: { id: 's-wt-new', item_id: 'FEAT-010', project: 'demo', action: 'orchestrate', sandbox: false },
    item: ticketItem,
    activeSessions: [activeQaEntry],
    worktreeSettings,
  });
  assert.equal(wtRes.eligible, true);
  assert.equal(wtRes.domain, 'worktree');

  // 5. Active QA-<SLUG> never appears in ticket active siblings snapshot
  const siblings = buildActiveSiblingsSnapshot({
    activeSessions: [activeQaEntry, activeTicketWorktreeEntry],
    claimedProject: 'demo',
    claimedItemId: 'FEAT-011',
    claimedIsAgent: false,
  });
  assert.equal(siblings.length, 1);
  assert.equal(siblings[0].itemId, 'FEAT-010');
});

test('FEAT-106: buildRunnerPrompt refuses qa_agent & dispatchBugHunt rejects general and targets QA-<SLUG>', async () => {
  assert.throws(
    () =>
      buildRunnerPrompt({
        item: { id: 'QA-DEMO', project: 'demo', type: 'qa_agent', title: 'Demo QA Agent' },
        project: { slug: 'demo', name: 'Demo' },
        session: { id: 's-1', action: 'message', sandbox: true },
      }),
    /runBugHuntSessionFn/i
  );

  await assert.rejects(
    () => dispatchBugHunt({ request: async () => ({}) }, { projectSlug: 'general' }),
    /concrete project slug/i
  );

  let capturedPath = '';
  const res = await dispatchBugHunt(
    {
      request: async (p) => {
        capturedPath = p;
        return { session: { id: 's-1' }, item: { id: 'QA-DEMO' } };
      },
    },
    { projectSlug: 'demo' }
  );
  assert.equal(res.targetItemId, 'QA-DEMO');
  assert.equal(capturedPath, '/api/items/QA-DEMO/dispatch');
});

test('FEAT-106: 4-Layer Double-Proposal Elimination (Layer 1 Prompt, Layer 2 MCP + Policy, Layer 3 HTTP 403, Layer 4 Completion Suppression)', async () => {
  // ---- Layer 1: Prompt ----
  const bhPrompt = buildBugHuntPrompt({
    project: { slug: 'demo', name: 'Demo' },
    session: { id: 'sess-l1' },
    manifest: { plugins: ['http-fuzzer'], surfaces: {} },
    sandbox: { url: 'http://127.0.0.1:4001', adapter: 'node-http' },
    browser: { available: false, detail: 'none' },
  });
  assert.match(bhPrompt, /handoff_list/);
  assert.match(bhPrompt, /qa-verdict/);
  assert.doesNotMatch(bhPrompt, /handoff_propose_create/);

  // ---- Layer 2: MCP tools/list, tools/call, and permission-policy (Case A MCP + Step 3 CLI) ----
  const qaContexts = [
    {
      name: 'dedicated QA-<SLUG>',
      env: { HANDOFF_MCP_IS_QA_AGENT: '1', HANDOFF_MCP_DISPATCH_POLICY: 'direct' },
      permCtx: { isQaAgent: true, isAgent: false, dispatchPolicy: 'direct', readOnly: true, sandbox: true },
    },
    {
      name: 'legacy AGENT-<SLUG> bug-hunt (isQaContext beats isAgent)',
      env: { HANDOFF_MCP_IS_AGENT: '1', HANDOFF_MCP_QA_MODE: 'bug-hunt', HANDOFF_MCP_DISPATCH_POLICY: 'direct' },
      permCtx: { isAgent: true, qaMode: 'bug-hunt', dispatchPolicy: 'direct', readOnly: true, sandbox: true },
    },
    {
      name: 'stage-qa inside orchestrate',
      env: { HANDOFF_MCP_STAGE_KEY: 'stage-qa', HANDOFF_MCP_DISPATCH_POLICY: 'direct' },
      permCtx: { isAgent: false, stageKey: 'stage-qa', dispatchPolicy: 'direct', readOnly: true, sandbox: true },
    },
  ];

  const deniedMcpTools = [
    'handoff_propose_create',
    'handoff_propose_update',
    'handoff_propose_note_update',
    'handoff_propose_dispatch',
    'handoff_propose_merge',
    'handoff_dispatch',
    'handoff_delegate',
    'handoff_notify',
  ];
  const allowedMcpTools = [
    'handoff_projects',
    'handoff_list',
    'handoff_show',
    'handoff_status',
    'handoff_proposals',
    'handoff_graph_query',
    'handoff_note_read',
    'handoff_graph_impact',
    'handoff_ask',
  ];
  const permOptions = [
    { optionId: 'allow-1', kind: 'allow_once', name: 'Allow once' },
    { optionId: 'deny-1', kind: 'reject_once', name: 'Deny once' },
  ];

  for (const scenario of qaContexts) {
    const parsedCtx = parseMcpSessionContext(scenario.env);
    assert.equal(parsedCtx.sandbox, true, `${scenario.name} must force sandbox=true`);
    assert.equal(parsedCtx.isReadOnly, true, `${scenario.name} must force isReadOnly=true`);

    const visibleNames = filterMcpToolsForContext(parsedCtx).map((t) => t.name);
    for (const tool of deniedMcpTools) {
      assert.ok(!visibleNames.includes(tool), `${scenario.name}: ${tool} must be hidden from tools/list`);
    }
    for (const tool of allowedMcpTools) {
      assert.ok(visibleNames.includes(tool), `${scenario.name}: ${tool} must remain visible in tools/list`);
    }

    // Verify MCP server tools/call blocks mutating tools even if invoked directly
    let apiCalled = false;
    const mcpServer = createHandoffMcpServer({
      api: {
        request: async () => {
          apiCalled = true;
          return { ok: true };
        },
      },
      env: scenario.env,
    });
    const callRes = await mcpServer.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'handoff_propose_create', arguments: { title: 'Duplicate bug', project: 'demo' } },
    });
    assert.equal(callRes.result.isError, true, `${scenario.name}: direct tools/call must fail`);
    assert.equal(apiCalled, false, `${scenario.name}: blocked tool must never call API`);

    // Verify evaluateHandoffOperationPolicy hard-denies all 4 mutating categories
    for (const category of ['handoff_triage', 'handoff_dispatch', 'handoff_bus_delegate', 'handoff_bus_notify']) {
      const verdict = evaluateHandoffOperationPolicy(
        { category, subcommand: 'propose-create' },
        scenario.permCtx
      );
      assert.equal(verdict.decision, 'deny', `${scenario.name}: policy must deny ${category}`);
      assert.match(verdict.rule, /^qa_context_deny_/);
    }

    // Verify Case A (MCP) permission gate denies handoff_propose_create and allows handoff_list
    const mcpDeny = evaluatePermissionRequest(
      { toolName: 'handoff__handoff_propose_create', options: permOptions },
      { ...scenario.permCtx, handoffMcpEnabled: true }
    );
    assert.equal(mcpDeny.decision, 'deny', `${scenario.name}: Case A MCP must deny handoff_propose_create`);
    assert.equal(mcpDeny.rule, 'qa_context_deny_handoff_triage');

    const mcpAllow = evaluatePermissionRequest(
      { toolName: 'handoff__handoff_list', options: permOptions },
      { ...scenario.permCtx, handoffMcpEnabled: true }
    );
    assert.equal(mcpAllow.decision, 'allow', `${scenario.name}: Case A MCP must allow handoff_list`);

    // Verify Step 3 (shell CLI) permission gate denies CLI propose-create / dispatch / notify / delegate
    for (const cliCmd of [
      'node bin/handoff.js propose-create --project demo --title "dup"',
      'node bin/handoff.js dispatch FEAT-001 --action plan',
      'node bin/handoff.js notify AGENT-DEMO "hello"',
      'node bin/handoff.js delegate AGENT-DEMO "do work"',
    ]) {
      const cliDeny = evaluatePermissionRequest(
        { toolName: 'run_command', kind: 'execute', rawInput: { command: cliCmd }, options: permOptions },
        { ...scenario.permCtx, cliPath: 'bin/handoff.js' }
      );
      assert.equal(cliDeny.decision, 'deny', `${scenario.name}: Step 3 CLI must deny "${cliCmd}"`);
      assert.match(cliDeny.rule, /^qa_context_deny_/);
    }
  }

  // ---- Layer 3 (HTTP 403) & Layer 4 (Runner-API completion suppression) + Board fail-closed HTTP ----
  const store = new MemoryDbStore();
  await store.createProject({ slug: 'demo', name: 'Demo', default_branch: 'main' });

  const { server, baseUrl } = await startTestServer(store, {
    profile: 'standard',
    features: { qaPlugins: true, directDispatch: true, handsOnAgents: true },
    auth: { passwordHash: '', password: '' },
    runnerToken: 'tok-qa-test',
  });

  try {
    // Board HTTP fail-closed guards on QA-DEMO (/messages and /dispatch)
    for (const endpoint of ['/api/items/QA-DEMO/dispatch', '/api/items/QA-DEMO/messages']) {
      const badActionRes = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'work', message: 'edit code' }),
      });
      assert.equal(badActionRes.status, 400);
      assert.equal((await badActionRes.json()).code, 'QA_AGENT_READONLY_ONLY');

      const badSandboxRes = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'message', sandbox: false, message: 'unsandboxed' }),
      });
      assert.equal(badSandboxRes.status, 400);
      assert.equal((await badSandboxRes.json()).code, 'QA_AGENT_READONLY_ONLY');
    }

    // Enqueue a valid QA-DEMO session and a legacy AGENT-DEMO bug-hunt session + regular AGENT-DEMO session
    const qaEnq = await store.enqueueSession({ itemId: 'QA-DEMO', action: 'message', message: 'sweep' });
    const legacyBhEnq = await store.enqueueSession({
      itemId: 'AGENT-DEMO',
      action: 'message',
      sandbox: true,
      message: 'legacy sweep',
      metadata: { qa_mode: 'bug-hunt' },
    });
    const normalAgentEnq = await store.enqueueSession({
      itemId: 'AGENT-DEMO',
      action: 'message',
      sandbox: true,
      message: 'regular chat',
    });

    // Layer 3: POST /api/proposals & /api/proposals/create return 403 QA_SESSION_PROPOSAL_BLOCKED
    for (const endpoint of ['/api/proposals', '/api/proposals/create']) {
      const r1 = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'create',
          project: 'demo',
          title: 'Bug from QA-DEMO',
          sessionId: qaEnq.session.id,
        }),
      });
      assert.equal(r1.status, 403);
      assert.equal((await r1.json()).code, 'QA_SESSION_PROPOSAL_BLOCKED');

      const r2 = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-handoff-session-id': legacyBhEnq.session.id,
        },
        body: JSON.stringify({
          mode: 'create',
          project: 'demo',
          title: 'Bug from legacy bug-hunt',
        }),
      });
      assert.equal(r2.status, 403);
      assert.equal((await r2.json()).code, 'QA_SESSION_PROPOSAL_BLOCKED');
    }

    // Regular AGENT-DEMO session is still permitted to submit proposals
    const okProp = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'create',
        project: 'demo',
        title: 'Legit triage ticket',
        sessionId: normalAgentEnq.session.id,
      }),
    });
    assert.equal(okProp.status, 201);

    // Layer 4: /api/runner/sessions/:id/complete suppresses createProposal for QA-DEMO & legacy bug-hunt
    for (const sess of [qaEnq.session, legacyBhEnq.session]) {
      const completeRes = await fetch(`${baseUrl}/api/runner/sessions/${sess.id}/complete`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer tok-qa-test',
        },
        body: JSON.stringify({
          status: 'completed',
          exitCode: 0,
          finalMessage: 'NEEDS APPROVAL: should not create proposal card',
          createProposal: {
            mode: 'approval',
            title: 'Auto proposal should be suppressed',
            summary: 'Must not exist',
          },
        }),
      });
      assert.equal(completeRes.status, 200);
      const body = await completeRes.json();
      assert.equal(body.proposal, null, 'Runner-API must suppress createProposal on QA / bug-hunt sessions');
    }
  } finally {
    await new Promise((r) => server.close(r));
  }

  // Board HTTP qaPlugins=false kill-switch returns 403 FEATURE_DISABLED on QA-DEMO
  const { server: disabledQaServer, baseUrl: disabledQaUrl } = await startTestServer(store, {
    profile: 'standard',
    features: { qaPlugins: false, directDispatch: true, handsOnAgents: false },
    auth: { passwordHash: '', password: '' },
  });
  try {
    for (const endpoint of ['/api/items/QA-DEMO/dispatch', '/api/items/QA-DEMO/messages']) {
      const res = await fetch(`${disabledQaUrl}${endpoint}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'message', message: 'should be blocked' }),
      });
      assert.equal(res.status, 403);
      assert.equal((await res.json()).code, 'FEATURE_DISABLED');
    }
  } finally {
    await new Promise((r) => disabledQaServer.close(r));
  }
});

test('FEAT-106: Runner routes QA-<SLUG> exclusively through runBugHuntSessionFn, propagates MCP QA env, and suppresses Layer 4 proposals', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ slug: 'demo', name: 'Demo', default_branch: 'main' });
  const { session } = await store.enqueueSession({
    itemId: 'QA-DEMO',
    action: 'message',
    message: 'Run QA sweep',
  });

  const { server, baseUrl } = await startTestServer(store, {
    profile: 'standard',
    features: { qaPlugins: true },
    auth: { passwordHash: '', password: '' },
    runnerToken: 'tok-runner-qa',
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-qa-runner-106-'));
  let bugHuntCalled = 0;
  let capturedHandoffMcpEnv = null;
  let capturedPermDecision = null;
  const runnerLogs = [];

  try {
    const registry = createDefaultHarnessRegistry();
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'tok-runner-qa',
        runnerId: 'qa-test-runner',
        runnerName: 'qa-test-runner',
        profile: 'standard',
        features: { qaPlugins: true },
        runner: { harness: 'agy', transport: 'acp' },
        projectPaths: { demo: tmpDir },
      },
      once: true,
      logsDir: tmpDir,
      harnessRegistry: registry,
      detectHarnessesFn: async () => ({
        harnesses: [{ id: 'agy', installed: true, defaultTransport: 'acp' }],
        installedIds: ['agy'],
      }),
      discoverReposFn: async () => [],
      probeQuotasFn: async () => ({}),
      detectGhFn: async () => ({ installed: false, authenticated: false }),
      runBugHuntSessionFn: async ({ buildMcpServersForTurn, onPermissionRequest, item }) => {
        bugHuntCalled += 1;
        assert.equal(item.id, 'QA-DEMO');
        const servers = buildMcpServersForTurn({
          transport: 'acp',
          adapter: registry.get('agy'),
          stageKey: '',
          stageMode: 'plan',
          stageSandbox: true,
          stageReadOnly: true,
          stageMeta: { qaMode: 'bug-hunt' },
        });
        const handoffMcp = servers.find((s) => s.name === 'handoff');
        capturedHandoffMcpEnv = Array.isArray(handoffMcp?.env)
          ? Object.fromEntries(handoffMcp.env.map((e) => [e.name, e.value]))
          : handoffMcp?.env || null;

        capturedPermDecision = await onPermissionRequest(
          {
            toolName: 'handoff__handoff_propose_create',
            options: [
              { optionId: 'allow-1', kind: 'allow_once', name: 'Allow' },
              { optionId: 'deny-1', kind: 'reject_once', name: 'Deny' },
            ],
          },
          { handoffMcpEnabled: true, stageSandbox: true, qaMode: 'bug-hunt' }
        );

        return {
          ok: true,
          code: 0,
          response: 'NEEDS APPROVAL: runner must suppress auto-proposal on QA-<SLUG>',
          externalSessionId: '',
          conversationId: '',
          durationMs: 12,
          orchestrationMeta: {
            engine: 'runner',
            mode: 'bug_hunt',
            qaVerdict: 'PASS',
            qaSummary: 'Clean run',
            qaObservedTools: ['qa_http_probe'],
            qaCounts: { total: 0, blockers: 0, inconveniences: 0, silenced: 0 },
            qaBlockers: [],
            qaInconveniences: [],
          },
        };
      },
      logger: {
        log: (m) => runnerLogs.push(String(m)),
        error: (m) => runnerLogs.push(`ERR: ${String(m)}`),
      },
    });

    assert.equal(
      bugHuntCalled,
      1,
      `QA-<SLUG> must route exclusively to runBugHuntSessionFn (logs: ${runnerLogs.join(' | ')})`
    );
    assert.equal(capturedHandoffMcpEnv?.HANDOFF_MCP_IS_QA_AGENT, '1');
    assert.equal(capturedHandoffMcpEnv?.HANDOFF_MCP_QA_MODE, 'bug-hunt');
    assert.equal(capturedHandoffMcpEnv?.HANDOFF_MCP_STAGE_KEY, '');
    assert.equal(capturedPermDecision?.optionKind, 'reject_once');
    assert.equal(capturedPermDecision?.policyRule, 'qa_context_deny_handoff_triage');

    const completed = store.sessions.get(session.id);
    assert.equal(completed.status, 'completed');
    const qaProposals = await store.listProposals({ status: 'all', itemId: 'QA-DEMO' });
    assert.equal(qaProposals.length, 0, 'Layer 4 must suppress auto-proposals even when NEEDS APPROVAL appears');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((r) => server.close(r));
  }
});

test('FEAT-106: Non-QA UI pickers and workspace nav exclude qa_agent items everywhere', () => {
  const projects = [
    { slug: 'general', name: 'General', color: '#6366f1' },
    { slug: 'demo', name: 'Demo', color: '#10b981' },
  ];
  const agents = [
    { id: 'AGENT-WORKSPACE', project: 'general', type: 'agent', title: 'Workspace Agent', status: 'in_progress' },
    { id: 'AGENT-DEMO', project: 'demo', type: 'agent', title: 'Demo Agent', status: 'in_progress' },
  ];
  const items = [
    { id: 'QA-DEMO', project: 'demo', type: 'qa_agent', title: 'Demo QA Agent', status: 'in_progress' },
    { id: 'BUG-001', project: 'demo', type: 'bug', title: 'Real bug', status: 'todo' },
  ];

  const pickerEntries = buildChatPickerEntries({ projects, agents, items });
  assert.ok(!pickerEntries.some((e) => e.id === 'QA-DEMO'), 'chat-picker must exclude QA-<SLUG>');
  assert.ok(pickerEntries.some((e) => e.id === 'BUG-001'));
  assert.ok(pickerEntries.some((e) => e.id === 'AGENT-DEMO'));

  const sidebar = groupSidebarChatsByProject({ projects, agents, items });
  const demoGroup = sidebar.groups.find((g) => g.slug === 'demo');
  assert.ok(demoGroup);
  assert.equal(demoGroup.openCount, 1, 'chat-workspace openCount must exclude QA-<SLUG>');
  assert.ok(!demoGroup.allTicketThreads.some((t) => t.id === 'QA-DEMO'));

  const scopeEntries = buildMobileProjectStripItems({ projects, agents, items });
  const demoScope = scopeEntries.find((e) => e.slug === 'demo');
  assert.equal(demoScope.openCount, 1, 'workspace-nav openCount must exclude QA-<SLUG>');

  const inbox = groupInboxItemsByProject({ projects, agents, items });
  const inboxDemo = inbox.groups.find((g) => g.slug === 'demo');
  assert.ok(inboxDemo);
  assert.equal(inboxDemo.items.length, 1);
  assert.equal(inboxDemo.items[0].id, 'BUG-001');
});

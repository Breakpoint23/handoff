import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { TOOL_ROOT } from '../src/core/config.js';
import { createAppServer } from '../src/server.js';
import { HandoffApiClient } from '../src/core/api-client.js';
import {
  MCP_TOOLS,
  createHandoffMcpServer,
  parseMcpSessionContext,
  filterMcpToolsForContext,
} from '../src/core/mcp-server.js';
import {
  HANDOFF_MCP_TOOL_OPERATIONS,
  evaluatePermissionRequest,
  isMcpToolPermittedInContext,
} from '../src/core/permission-policy.js';
import {
  queryKnowledgeGraph,
  readKnowledgeNote,
  getKnowledgeImpact,
  proposeNoteUpdate,
  validateHumanNoteUpdateProposal,
} from '../src/core/handoff-ops.js';
import { buildRepoCodeGraph } from '../src/core/knowledge/code-graph.js';
import {
  resolveAgentZonePath,
  writeAgentZoneFile,
  resolveRepoDefaultBranchHeadSha,
  rankRepoModulesWithPageRank,
  renderAgentRepoMap,
  renderAgentWikiIndex,
  renderAgentArchitectureCanvas,
  renderCrossProjectBase,
  refreshAgentWiki,
} from '../src/core/knowledge/agent-wiki.js';
import {
  VAULT_SYNC_JOB_ID,
  createKnowledgeVaultSyncJob,
  runVaultSyncOnce,
} from '../src/core/knowledge/vault-sync.js';
import { mergeKnowledgeRepoHeadShas } from '../src/core/knowledge/knowledge-db-store.js';
import { createUtilityScheduler } from '../src/core/utility-scheduler.js';
import { MemoryDbStore } from './helpers/memory-db-store.js';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initGitRepo(dir, branch = 'main') {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-b', branch]);
  git(dir, ['config', 'user.name', 'Test User']);
  git(dir, ['config', 'user.email', 'test@example.com']);
}

async function startServer(store, { runnerToken = 'runner-tok-117', profile = 'standard' } = {}) {
  const server = createAppServer({
    store,
    customConfig: {
      profile,
      runnerToken,
      auth: { password: '', passwordHash: '' },
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test('FEAT-117: mcp-server.js and handoff-ops.js preserve strict zero runner/git/DB/child_process transitive import invariant', () => {
  const forbiddenSpecifiers = [
    'node:child_process',
    'child_process',
    'pg',
  ];
  const forbiddenFileFragments = [
    '/src/core/runner.js',
    '/src/core/db-store.js',
    '/src/core/acp-client.js',
    '/src/core/stream-parser.js',
    '/src/core/failure-triage.js',
    '/src/core/project-agent.js',
    '/src/core/git-delivery.js',
    '/src/core/git-hygiene.js',
    '/src/core/harnesses/',
    '/src/db/',
  ];

  const visited = new Set();
  const importRe = /(?:import|export)\s+(?:[^'"]*?\bfrom\s*)?['"]([^'"]+)['"]/g;

  const walk = (absFile) => {
    const resolved = path.resolve(absFile);
    if (visited.has(resolved)) return;
    visited.add(resolved);

    const normalized = resolved.replace(/\\/g, '/');
    for (const frag of forbiddenFileFragments) {
      assert.equal(
        normalized.includes(frag),
        false,
        `mcp-server.js import graph must NEVER transitively import ${frag} (found via ${normalized})`
      );
    }

    const src = fs.readFileSync(resolved, 'utf8');
    let m;
    while ((m = importRe.exec(src)) !== null) {
      const spec = m[1];
      assert.equal(
        forbiddenSpecifiers.includes(spec),
        false,
        `Forbidden module "${spec}" imported from ${normalized}`
      );
      if (spec.startsWith('.')) {
        const target = path.resolve(path.dirname(resolved), spec);
        if (fs.existsSync(target) && fs.statSync(target).isFile()) {
          walk(target);
        }
      }
    }
  };

  walk(path.join(TOOL_ROOT, 'src/core/mcp-server.js'));
  walk(path.join(TOOL_ROOT, 'src/core/handoff-ops.js'));
  assert.ok(visited.size >= 4, 'Expected to inspect mcp-server.js and its local dependency graph');
});

test('FEAT-117: all 4 knowledge MCP tools route via handoff-ops -> HTTP API, enforce human-zone & redactSecrets guards, and lock sessionId provenance', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Handoff', slug: 'handoff', defaultBranch: 'v2' });
  const ticket = await store.createItem({
    project: 'handoff',
    type: 'feature',
    title: 'Knowledge Graph MCP Tools',
    body: 'Wire graph query, note read, impact, and note_update proposal.',
  });

  // Seed QA functionality tree in Postgres
  await store.upsertQaProjectSnapshots('runner-1', [
    {
      projectSlug: 'handoff',
      headSha: 'abc1111',
      defaultBranch: 'v2',
      manifestPresent: true,
      manifestValid: true,
      schemaVersion: 1,
      treeSnapshot: {
        modules: [
          {
            id: 'mcp-servers',
            name: 'MCP Servers',
            codePaths: ['src/core/mcp-server.js'],
            features: [
              {
                id: 'graph-tools',
                name: 'Graph MCP Tools',
                codePaths: ['src/core/mcp-server.js', 'src/core/handoff-ops.js'],
              },
            ],
          },
        ],
      },
    },
  ]);

  // Seed static code-symbol graph (automatically joined with QA tree in Postgres)
  const codeGraph = buildRepoCodeGraph({
    project: 'handoff',
    files: {
      'src/core/handoff-ops.js': 'export async function queryKnowledgeGraph() {}\n',
      'src/core/mcp-server.js':
        "import { queryKnowledgeGraph } from './handoff-ops.js';\nexport function createHandoffMcpServer() { return queryKnowledgeGraph; }\n",
    },
  });
  await store.ingestProjectCodeGraph({
    project: 'handoff',
    nodes: codeGraph.nodes,
    edges: codeGraph.edges,
    replaceProject: true,
  });

  // Seed linked human notes (ADR + design note with backlink, item mention, and documents_code)
  await store.indexKnowledgeNote({
    path: 'projects/handoff/adr-mcp.md',
    content: [
      '---',
      'title: "ADR: Stateless MCP Server"',
      'tags: [architecture, mcp]',
      `implements: ${ticket.id}`,
      'documents_code: src/core/mcp-server.js',
      '---',
      '# ADR: Stateless MCP Server',
      '',
      `Details for ${ticket.id}. See also [[projects/handoff/context-budget]].`,
      '',
    ].join('\n'),
  });
  await store.indexKnowledgeNote({
    path: 'projects/handoff/context-budget.md',
    content: [
      '---',
      'title: "Context Budget Policy"',
      'tags: [architecture]',
      '---',
      '# Context Budget Policy',
      '',
      'Referenced by [[projects/handoff/adr-mcp]]. Keeps graph query context packs under 8 KB.',
      '',
    ].join('\n'),
  });

  const agentItem = await store.ensureProjectAgent('handoff');
  const { session: advisorSession } = await store.enqueueSession({
    itemId: agentItem.id,
    action: 'message',
    sandbox: true,
    message: 'Advisor session',
  });

  const runnerToken = 'tok-mcp-117';
  const { server, baseUrl } = await startServer(store, { runnerToken });
  try {
    const api = new HandoffApiClient({ serverUrl: baseUrl, runnerToken });
    const mcpServer = createHandoffMcpServer({
      api,
      env: {
        HANDOFF_SESSION_ID: advisorSession.id,
        HANDOFF_ITEM_ID: agentItem.id,
        HANDOFF_MCP_IS_AGENT: '1',
        HANDOFF_MCP_ACTION: 'message',
        HANDOFF_MCP_SANDBOX: '1',
        HANDOFF_MCP_DISPATCH_POLICY: 'approval',
      },
    });

    const callTool = async (name, args = {}) => {
      const res = await mcpServer.handleMessage({
        jsonrpc: '2.0',
        id: name,
        method: 'tools/call',
        params: { name, arguments: args },
      });
      assert.ok(res && !res.error, `Unexpected RPC error for ${name}: ${JSON.stringify(res)}`);
      return res.result;
    };

    // 1. handoff_graph_query -> FTS + 2-hop PPR ranked context pack <= 8 KB
    const queryRes = await callTool('handoff_graph_query', {
      q: 'Stateless MCP',
      project: 'handoff',
      maxDepth: 2,
      maxBytes: 4096,
    });
    assert.equal(queryRes.isError, false);
    const queryData = JSON.parse(queryRes.content[0].text);
    assert.equal(queryData.ok, true);
    assert.ok(queryData.ranked.some((r) => r.path === 'projects/handoff/adr-mcp.md'));
    assert.ok(queryData.context.byteLength > 0 && queryData.context.byteLength <= 4096);

    // 2. handoff_note_read -> full note + frontmatter + backlinks (inboundEdges) + outboundEdges
    const readRes = await callTool('handoff_note_read', {
      path: 'projects/handoff/context-budget.md',
    });
    assert.equal(readRes.isError, false);
    const readData = JSON.parse(readRes.content[0].text);
    assert.equal(readData.note.path, 'projects/handoff/context-budget.md');
    assert.equal(readData.note.frontmatter.title, 'Context Budget Policy');
    assert.ok(
      readData.inboundEdges.some((e) => e.src_id === 'note:projects/handoff/adr-mcp.md'),
      'Expected backlink from adr-mcp.md'
    );
    assert.ok(
      readData.outboundEdges.some((e) => e.dst_id === 'note:projects/handoff/adr-mcp.md'),
      'Expected outbound wikilink to adr-mcp.md'
    );

    // 3a. handoff_graph_impact from code_path -> surfaces imports, QA features, and ADR note
    const codeImpactRes = await callTool('handoff_graph_impact', {
      code_path: 'src/core/mcp-server.js',
      project: 'handoff',
    });
    assert.equal(codeImpactRes.isError, false);
    const codeImpact = JSON.parse(codeImpactRes.content[0].text);
    assert.ok(codeImpact.impacted.code.some((c) => c.path === 'src/core/handoff-ops.js'));
    assert.ok(codeImpact.impacted.qaCoverage.some((q) => q.path === 'mcp-servers/graph-tools'));
    assert.ok(codeImpact.impacted.notes.some((n) => n.path === 'projects/handoff/adr-mcp.md'));

    // 3b. handoff_graph_impact from item_id -> surfaces ADR note and linked code
    const itemImpactRes = await callTool('handoff_graph_impact', {
      item_id: ticket.id,
      project: 'handoff',
    });
    assert.equal(itemImpactRes.isError, false);
    const itemImpact = JSON.parse(itemImpactRes.content[0].text);
    assert.ok(itemImpact.impacted.notes.some((n) => n.path === 'projects/handoff/adr-mcp.md'));

    // 4a. handoff_propose_note_update -> creates mode='note_update' Approval Card with locked env sessionId
    const adrRead = JSON.parse(
      (await callTool('handoff_note_read', { path: 'projects/handoff/adr-mcp.md' })).content[0].text
    );
    const proposeRes = await callTool('handoff_propose_note_update', {
      notePath: 'projects/handoff/adr-mcp.md',
      expectedRevSha: adrRead.note.rev_sha,
      content: '---\ntitle: "ADR: Stateless MCP Server v2"\n---\nUpdated ADR without secrets.\n',
      diffSummary: 'Document graph tools',
      sessionId: 'spoofed-llm-session-id',
    });
    assert.equal(proposeRes.isError, false);
    const propData = JSON.parse(proposeRes.content[0].text);
    assert.equal(propData.proposal.mode, 'note_update');
    assert.equal(propData.proposal.payload.note_path, 'projects/handoff/adr-mcp.md');
    assert.equal(
      propData.proposal.session_id,
      advisorSession.id,
      'sessionId provenance must come strictly from env.HANDOFF_SESSION_ID'
    );

    // 4b. Reject `_handoff/`, `_agent/`, `.git/`, path traversal, and raw secrets
    const rejectedCases = [
      {
        label: '_handoff zone',
        args: { notePath: '_handoff/handoff/items/FEAT-1.md', content: 'tamper' },
        match: /_handoff/i,
      },
      {
        label: '_HANDOFF uppercase zone',
        args: { notePath: '_HANDOFF/handoff/items/FEAT-1.md', content: 'tamper' },
        match: /_handoff/i,
      },
      {
        label: '_agent zone',
        args: { notePath: '_agent/handoff/repo-map.md', content: 'tamper' },
        match: /_agent/i,
      },
      {
        label: '_Agent mixed-case zone',
        args: { notePath: '_Agent/handoff/repo-map.md', content: 'tamper' },
        match: /_agent/i,
      },
      {
        label: 'path traversal',
        args: { notePath: 'projects/handoff/../../etc/passwd', content: 'tamper' },
        match: /traversal/i,
      },
      {
        label: 'dot-prefixed hidden path',
        args: { notePath: '.obsidian/app.json', content: '{}' },
        match: /dot-prefixed/i,
      },
      {
        label: 'raw GitHub token secret',
        args: {
          notePath: 'projects/handoff/notes.md',
          content: 'Token: ghp_1234567890abcdefghijklmnop123456',
        },
        match: /secret material detected/i,
      },
      {
        label: 'raw Bearer secret in patch',
        args: {
          notePath: 'projects/handoff/notes.md',
          patch: '+Authorization: Bearer supersecrettokenvalue1234567890',
        },
        match: /secret material detected/i,
      },
    ];

    for (const rc of rejectedCases) {
      const bad = await callTool('handoff_propose_note_update', rc.args);
      assert.equal(bad.isError, true, `Expected isError=true for ${rc.label}`);
      assert.match(bad.content[0].text, rc.match, `Unexpected error for ${rc.label}: ${bad.content[0].text}`);
    }

    // 4c. Server-side defense-in-depth: direct HTTP POST /api/proposals also rejects _agent/, _handoff/, and secrets
    const directAgentZone = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${runnerToken}` },
      body: JSON.stringify({
        mode: 'note_update',
        notePath: '_agent/handoff/repo-map.md',
        content: 'direct bypass attempt',
      }),
    });
    assert.equal(directAgentZone.status, 403);

    const directSecret = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${runnerToken}` },
      body: JSON.stringify({
        mode: 'note_update',
        notePath: 'projects/handoff/secret-attempt.md',
        content: 'DATABASE_URL=postgres://admin:supersecretpw@db:5432/handoff',
      }),
    });
    assert.equal(directSecret.status, 400);

    // Direct helper exports sanity checks
    assert.throws(() => validateHumanNoteUpdateProposal({ notePath: '_agent/x/a.md', content: 'x' }));
    const directRead = await readKnowledgeNote(api, 'projects/handoff/context-budget.md');
    assert.equal(directRead.note.path, 'projects/handoff/context-budget.md');
    const directQuery = await queryKnowledgeGraph(api, { q: 'Context Budget', project: 'handoff' });
    assert.equal(directQuery.ok, true);
    const directImpact = await getKnowledgeImpact(api, { target: ticket.id });
    assert.equal(directImpact.ok, true);
    const directPropose = await proposeNoteUpdate(api, {
      notePath: '_shared/glossary.md',
      content: '# Glossary\n\nClean note.\n',
      diffSummary: 'Add glossary',
      sessionId: advisorSession.id,
    });
    assert.equal(directPropose.proposal.mode, 'note_update');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('FEAT-117: Read-only Research & Plan, QA, and Ephemeral Ask sessions expose the 3 read-only graph tools and deny handoff_propose_note_update (policy + MCP + server guard)', async () => {
  assert.equal(MCP_TOOLS.length, 17);
  assert.equal(Object.keys(HANDOFF_MCP_TOOL_OPERATIONS).length, 17);

  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo', slug: 'demo', defaultBranch: 'main' });
  const agentItem = await store.ensureProjectAgent('demo');
  const qaItem = await store.ensureProjectQaAgent('demo');

  const { session: planSession } = await store.enqueueSession({
    itemId: agentItem.id,
    action: 'plan',
    sandbox: true,
    message: 'Research and plan',
  });
  const { session: qaSession } = await store.enqueueSession({
    itemId: qaItem.id,
    action: 'message',
    sandbox: true,
    message: 'Bug hunt sweep',
    metadata: { qa_mode: 'bug-hunt' },
  });
  const { session: askSession } = await store.enqueueSession({
    itemId: agentItem.id,
    action: 'message',
    sandbox: true,
    message: 'Ephemeral read-only question',
    metadata: { ephemeral: true, bus_kind: 'agent_ask' },
  });

  const runnerToken = 'tok-guard-117';
  const { server, baseUrl } = await startServer(store, { runnerToken });
  try {
    const api = new HandoffApiClient({ serverUrl: baseUrl, runnerToken });
    const permOptions = [
      { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
      { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
    ];

    const readOnlyModes = [
      {
        label: 'Research & Plan',
        sessionId: planSession.id,
        env: {
          HANDOFF_SESSION_ID: planSession.id,
          HANDOFF_MCP_IS_AGENT: '1',
          HANDOFF_MCP_ACTION: 'plan',
          HANDOFF_MCP_SANDBOX: '1',
          HANDOFF_MCP_DISPATCH_POLICY: 'direct',
        },
        permCtx: {
          isAgent: true,
          action: 'plan',
          sandbox: true,
          dispatchPolicy: 'direct',
          handoffMcpEnabled: true,
        },
        expectedRule: 'agent_plan_deny_handoff_triage',
        expectedServerCode: 'BUS_PLAN_PROPOSAL_BLOCKED',
      },
      {
        label: 'QA / bug-hunt',
        sessionId: qaSession.id,
        env: {
          HANDOFF_SESSION_ID: qaSession.id,
          HANDOFF_MCP_IS_QA_AGENT: '1',
          HANDOFF_MCP_QA_MODE: 'bug-hunt',
          HANDOFF_MCP_DISPATCH_POLICY: 'direct',
        },
        permCtx: {
          isQaAgent: true,
          qaMode: 'bug-hunt',
          dispatchPolicy: 'direct',
          handoffMcpEnabled: true,
        },
        expectedRule: 'qa_context_deny_handoff_triage',
        expectedServerCode: 'QA_SESSION_PROPOSAL_BLOCKED',
      },
      {
        label: 'Ephemeral Ask',
        sessionId: askSession.id,
        env: {
          HANDOFF_SESSION_ID: askSession.id,
          HANDOFF_MCP_IS_AGENT: '1',
          HANDOFF_MCP_EPHEMERAL_ASK: '1',
          HANDOFF_MCP_DISPATCH_POLICY: 'direct',
        },
        permCtx: {
          isAgent: true,
          isEphemeralAsk: true,
          dispatchPolicy: 'direct',
          handoffMcpEnabled: true,
        },
        expectedRule: 'ephemeral_ask_deny_handoff_triage',
        expectedServerCode: 'BUS_ASK_PROPOSAL_BLOCKED',
      },
    ];

    for (const mode of readOnlyModes) {
      const parsedCtx = parseMcpSessionContext(mode.env);
      const visibleNames = filterMcpToolsForContext(parsedCtx).map((t) => t.name);

      // All 3 read-only graph tools exposed & auto-allowed
      for (const roTool of ['handoff_graph_query', 'handoff_note_read', 'handoff_graph_impact']) {
        assert.ok(visibleNames.includes(roTool), `${mode.label}: expected ${roTool} in tools/list`);
        assert.equal(isMcpToolPermittedInContext(roTool, parsedCtx), true);
        const permRes = evaluatePermissionRequest(
          { toolName: `handoff__${roTool}`, options: permOptions },
          mode.permCtx
        );
        assert.equal(permRes.decision, 'allow', `${mode.label}: ${roTool} must auto-allow`);
        assert.equal(permRes.rule, 'handoff_mcp_readonly');
      }

      // handoff_propose_note_update hidden, policy-denied, MCP tools/call denied, and server guard 403
      assert.equal(
        visibleNames.includes('handoff_propose_note_update'),
        false,
        `${mode.label}: handoff_propose_note_update must be hidden`
      );
      assert.equal(isMcpToolPermittedInContext('handoff_propose_note_update', parsedCtx), false);

      const denyPerm = evaluatePermissionRequest(
        { toolName: 'mcp__handoff__handoff_propose_note_update', options: permOptions },
        mode.permCtx
      );
      assert.equal(denyPerm.decision, 'deny', `${mode.label}: policy must deny handoff_propose_note_update`);
      assert.equal(denyPerm.rule, mode.expectedRule);

      const mcpServer = createHandoffMcpServer({ api, env: mode.env });
      const callDeny = await mcpServer.handleMessage({
        jsonrpc: '2.0',
        id: 'deny-1',
        method: 'tools/call',
        params: {
          name: 'handoff_propose_note_update',
          arguments: { notePath: 'projects/demo/note.md', content: 'Blocked' },
        },
      });
      assert.equal(callDeny.result.isError, true);

      // Server-side checkProposalSessionGuard also rejects direct POST /api/proposals
      const directRes = await fetch(`${baseUrl}/api/proposals`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${runnerToken}`,
        },
        body: JSON.stringify({
          mode: 'note_update',
          sessionId: mode.sessionId,
          notePath: 'projects/demo/note.md',
          content: 'Bypass attempt',
        }),
      });
      assert.equal(directRes.status, 403, `${mode.label}: checkProposalSessionGuard must return 403`);
      const directJson = await directRes.json();
      assert.equal(directJson.code, mode.expectedServerCode);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('FEAT-117: agent-wiki.js enforces strict canonical _agent/ path-jail (incl. symlinks), redactSecrets, PageRank ranking, and valid artifacts', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-agent-wiki-unit-'));
  const vaultDir = path.join(tmpDir, 'vault');
  const outsideDir = path.join(tmpDir, 'outside');
  fs.mkdirSync(path.join(vaultDir, '_agent/demo'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  try {
    // 1. Path-jail rejects any target outside `_agent/`, dot-segments, traversal, and bare `_agent`
    const badPaths = [
      '',
      '_agent',
      'projects/demo/readme.md',
      '_handoff/demo/items.base',
      '_shared/index.md',
      '_daily/2027-01-01.md',
      '_agent/../projects/demo/escape.md',
      '_agent/.git/config',
      '/etc/passwd',
    ];
    for (const p of badPaths) {
      assert.throws(
        () => resolveAgentZonePath(vaultDir, p),
        (err) => err && (err.code === 'AGENT_WIKI_PATH_JAIL' || err.code === 'INVALID_NOTE_PATH'),
        `Expected path-jail rejection for "${p}"`
      );
      assert.throws(() => writeAgentZoneFile(vaultDir, p, 'nope'));
    }

    // 2. Symlink escape inside `_agent/` is strictly rejected
    const symlinkSubdir = path.join(vaultDir, '_agent/escaped-link');
    fs.symlinkSync(outsideDir, symlinkSubdir, 'dir');
    assert.throws(
      () => writeAgentZoneFile(vaultDir, '_agent/escaped-link/pwned.md', 'escape'),
      (err) => err?.code === 'AGENT_WIKI_SYMLINK_ESCAPE'
    );
    assert.equal(fs.existsSync(path.join(outsideDir, 'pwned.md')), false);

    // Symlink target file inside `_agent/` is also rejected
    const outsideFile = path.join(outsideDir, 'target.md');
    fs.writeFileSync(outsideFile, 'original', 'utf8');
    fs.symlinkSync(outsideFile, path.join(vaultDir, '_agent/demo/link-file.md'));
    assert.throws(
      () => writeAgentZoneFile(vaultDir, '_agent/demo/link-file.md', 'overwrite'),
      (err) => err?.code === 'AGENT_WIKI_SYMLINK_ESCAPE'
    );
    assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'original');

    // Dangling file symlink inside `_agent/` (where existsSync returns false) MUST ALSO be rejected
    const danglingOutsideTarget = path.join(outsideDir, 'dangling-created.md');
    assert.equal(fs.existsSync(danglingOutsideTarget), false);
    fs.symlinkSync(danglingOutsideTarget, path.join(vaultDir, '_agent/demo/dangling-file.md'));
    assert.throws(
      () => writeAgentZoneFile(vaultDir, '_agent/demo/dangling-file.md', 'escaped write'),
      (err) => err?.code === 'AGENT_WIKI_SYMLINK_ESCAPE'
    );
    assert.equal(
      fs.existsSync(danglingOutsideTarget),
      false,
      'Dangling file symlink must NEVER create a file outside _agent/'
    );

    // Dangling `_agent` root directory symlink MUST ALSO be rejected
    const vaultWithDanglingRoot = path.join(tmpDir, 'vault-dangling-root');
    const danglingOutsideDir = path.join(outsideDir, 'nonexistent-agent-dir');
    fs.mkdirSync(vaultWithDanglingRoot, { recursive: true });
    fs.symlinkSync(danglingOutsideDir, path.join(vaultWithDanglingRoot, '_agent'), 'dir');
    assert.throws(
      () => writeAgentZoneFile(vaultWithDanglingRoot, '_agent/demo/repo-map.md', 'escaped dir'),
      (err) => err?.code === 'AGENT_WIKI_SYMLINK_ESCAPE'
    );
    assert.equal(fs.existsSync(danglingOutsideDir), false);

    // 3. writeAgentZoneFile redacts secrets via redactSecrets before touching disk
    const secretToken = 'ghp_1234567890abcdefghijklmnop123456';
    const writeRes = writeAgentZoneFile(
      vaultDir,
      '_agent/demo/redaction-check.md',
      `# Check\nLeak: ${secretToken}\nAuthorization: Bearer supersecrettokenvalue1234567890\n`
    );
    assert.equal(writeRes.written, true);
    assert.equal(writeRes.redacted, true);
    const writtenText = fs.readFileSync(writeRes.absPath, 'utf8');
    assert.equal(writtenText.includes(secretToken), false);
    assert.equal(writtenText.includes('supersecrettokenvalue1234567890'), false);
    assert.match(writtenText, /\[REDACTED_TOKEN\]/);

    // 4. PageRank ranks heavily-imported core hub above leaf callers
    const graph = buildRepoCodeGraph({
      project: 'demo',
      files: {
        'src/core/db.js': 'export function query() {}\nexport class Pool {}\n',
        'src/core/auth.js': "import { query } from './db.js';\nexport function verify() { return query; }\n",
        'src/routes/api.js':
          "import { query } from '../core/db.js';\nimport { verify } from '../core/auth.js';\nexport function handle() { return [query, verify]; }\n",
        'src/server.js':
          "import { handle } from './routes/api.js';\nimport { query } from './core/db.js';\nexport function start() { return [handle, query]; }\n",
      },
    });
    const ranked = rankRepoModulesWithPageRank(graph);
    assert.equal(ranked[0].path, 'src/core/db.js', 'Most-imported core module should rank #1');
    assert.equal(ranked[0].inDegree, 3);

    // 5. Renderers produce valid Markdown, JSON Canvas 1.0, and Obsidian .base YAML
    const repoMap = renderAgentRepoMap({
      project: 'demo',
      projectName: 'Demo App',
      headSha: 'abcdef1234567890',
      defaultBranch: 'v2',
      codeGraph: graph,
      rankedModules: ranked,
    });
    assert.match(repoMap, /zone: "agent"/);
    assert.match(repoMap, /src\/core\/db\.js/);
    assert.match(repoMap, /`query`/);

    const wikiIndex = renderAgentWikiIndex({
      project: 'demo',
      projectName: 'Demo App',
      headSha: 'abcdef1234567890',
      defaultBranch: 'v2',
      codeGraph: graph,
      rankedModules: ranked,
      vaultNotes: [{ path: 'projects/demo/adr-01.md', title: 'ADR 01' }],
    });
    assert.match(wikiIndex, /\[\[_agent\/demo\/repo-map\|Repo Map\]\]/);
    assert.match(wikiIndex, /\[\[projects\/demo\/adr-01\|ADR 01\]\]/);

    const canvas = JSON.parse(
      renderAgentArchitectureCanvas({
        project: 'demo',
        projectName: 'Demo App',
        headSha: 'abcdef1234567890',
        codeGraph: graph,
        rankedModules: ranked,
      })
    );
    assert.ok(Array.isArray(canvas.nodes) && canvas.nodes.length >= 5);
    assert.ok(Array.isArray(canvas.edges) && canvas.edges.some((e) => e.label === 'imports'));

    const baseYaml = renderCrossProjectBase({ includeKanban: true });
    assert.match(baseYaml, /file\.inFolder\("_agent"\)/);
    assert.match(baseYaml, /type: table/);
    assert.match(baseYaml, /type: cards/);
    assert.match(baseYaml, /type: kanban/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-117: Vault-owner UtilityScheduler job refreshes _agent/ on default-branch HEAD SHA changes and verified-merge Postgres flag, skipping unchanged repos and non-owners', async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-agent-wiki-e2e-'));
  const bareVaultRemote = path.join(workDir, 'vault-remote.git');
  const vaultA = path.join(workDir, 'vault-runner-a');
  const vaultB = path.join(workDir, 'vault-runner-b');
  const repoDir = path.join(workDir, 'demo-repo');

  let fakeClock = Date.parse('2027-01-01T21:00:00Z');
  const nowFn = () => fakeClock;

  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo App', slug: 'demo', defaultBranch: 'v2' });
  await store.saveKnowledgeVaultSettings({
    vaultOwnerRunnerId: 'runner-a',
    secretPolicy: 'redact',
    includeKanban: false,
    initialized: true,
  });

  const runnerToken = 'tok-wiki-sync-117';
  const { server, baseUrl } = await startServer(store, { runnerToken });

  try {
    // Prepare bare vault remote + two runner clones
    fs.mkdirSync(bareVaultRemote, { recursive: true });
    git(bareVaultRemote, ['init', '--bare', '-b', 'main']);

    initGitRepo(vaultA, 'main');
    git(vaultA, ['remote', 'add', 'origin', bareVaultRemote]);
    fs.mkdirSync(path.join(vaultA, 'projects/demo'), { recursive: true });
    fs.writeFileSync(
      path.join(vaultA, 'projects/demo/overview.md'),
      '---\ntitle: "Demo Overview"\n---\n# Demo Overview\n',
      'utf8'
    );
    git(vaultA, ['add', '.']);
    git(vaultA, ['commit', '-m', 'init vault']);
    git(vaultA, ['push', '-u', 'origin', 'main']);

    git(workDir, ['clone', bareVaultRemote, vaultB]);

    // Prepare mapped code repo on default branch `v2`
    initGitRepo(repoDir, 'v2');
    fs.mkdirSync(path.join(repoDir, 'src/core'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'src/core/engine.js'),
      'export function runEngine() { return 1; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repoDir, 'src/index.js'),
      "import { runEngine } from './core/engine.js';\nexport function main() { return runEngine(); }\n",
      'utf8'
    );
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'initial engine commit']);
    const sha1 = resolveRepoDefaultBranchHeadSha(repoDir, { defaultBranch: 'v2' }).headSha;
    assert.ok(sha1 && sha1.length >= 7);

    const client = new HandoffApiClient({ serverUrl: baseUrl, runnerToken });

    // Non-owner runner-b is skipped and NEVER writes `_agent/`
    const nonOwnerRes = await runVaultSyncOnce({
      client,
      runnerId: 'runner-b',
      vaultDir: vaultB,
      cwdByProject: { demo: repoDir },
      projects: [{ slug: 'demo', name: 'Demo App', default_branch: 'v2' }],
      nowFn,
    });
    assert.equal(nonOwnerRes.status, 'skipped');
    assert.equal(nonOwnerRes.summary.reason, 'not_vault_owner');
    assert.equal(fs.existsSync(path.join(vaultB, '_agent')), false);

    // Schedule on vault-owner runner-a's UtilityScheduler
    const scheduler = createUtilityScheduler({ randomFn: () => 0.5, nowFn });
    scheduler.registerJob({
      id: VAULT_SYNC_JOB_ID,
      intervalMs: 60_000,
      run: createKnowledgeVaultSyncJob({
        client,
        runnerId: 'runner-a',
        getVaultDir: () => vaultA,
        getCwdByProject: () => ({ demo: repoDir }),
        getProjects: () => [{ slug: 'demo', name: 'Demo App', default_branch: 'v2' }],
        nowFn,
      }),
    });

    // Run 1: initial HEAD SHA -> generates all 4 `_agent/` artifacts, commits, pushes, and ingests into Postgres
    const run1 = await scheduler.runJob(VAULT_SYNC_JOB_ID, { reason: 'manual' });
    assert.equal(run1.ok, true);
    assert.deepEqual(run1.summary.agentWikiRefreshedProjects, ['demo']);
    assert.equal(run1.summary.committed, true);
    assert.equal(run1.summary.pushed, true);

    const repoMapPath = path.join(vaultA, '_agent/demo/repo-map.md');
    const wikiIndexPath = path.join(vaultA, '_agent/demo/wiki-index.md');
    const canvasPath = path.join(vaultA, '_agent/demo/architecture.canvas');
    const basePath = path.join(vaultA, '_agent/cross-project.base');

    assert.equal(fs.existsSync(repoMapPath), true);
    assert.equal(fs.existsSync(wikiIndexPath), true);
    assert.equal(fs.existsSync(canvasPath), true);
    assert.equal(fs.existsSync(basePath), true);

    const repoMapV1 = fs.readFileSync(repoMapPath, 'utf8');
    assert.match(repoMapV1, new RegExp(sha1.slice(0, 12)));
    assert.match(repoMapV1, /src\/core\/engine\.js/);
    assert.match(repoMapV1, /`runEngine`/);

    const wikiIndexV1 = fs.readFileSync(wikiIndexPath, 'utf8');
    assert.match(wikiIndexV1, /\[\[projects\/demo\/overview\]\]/);

    const canvasV1 = JSON.parse(fs.readFileSync(canvasPath, 'utf8'));
    assert.ok(canvasV1.edges.some((e) => e.label === 'imports'));

    // Ingested into Postgres -> readable via handoff_note_read!
    const ingestedRepoMap = await store.getKnowledgeNote('_agent/demo/repo-map.md');
    assert.ok(ingestedRepoMap, '_agent/demo/repo-map.md should be ingested into Postgres');
    assert.equal(ingestedRepoMap.zone, 'agent');

    const syncState1 = await store.getKnowledgeSyncState('default');
    assert.equal(syncState1.repo_head_shas._agent_refresh.shas.demo, sha1);

    // Run 2: same HEAD SHA, no refresh flag -> skipped cleanly with zero `_agent/` rewrites!
    fakeClock += 60_000;
    const run2 = await scheduler.runJob(VAULT_SYNC_JOB_ID, { reason: 'manual' });
    assert.equal(run2.ok, true);
    assert.deepEqual(run2.summary.agentWikiRefreshedProjects, []);
    assert.deepEqual(run2.summary.agentWikiSkippedProjects, ['demo']);
    assert.deepEqual(run2.summary.agentWikiFilesWritten, []);

    // Run 3: new commit on default branch `v2` (even if working tree switches to a feature branch!)
    fs.writeFileSync(
      path.join(repoDir, 'src/core/planner.js'),
      "import { runEngine } from './engine.js';\nexport function planGraph() { return runEngine(); }\n",
      'utf8'
    );
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'add planner module on v2']);
    const sha2 = resolveRepoDefaultBranchHeadSha(repoDir, { defaultBranch: 'v2' }).headSha;
    assert.notEqual(sha2, sha1);

    // Switch repo checkout to a feature branch so we prove gating tracks default branch `v2`
    git(repoDir, ['checkout', '-b', 'feat/unrelated-wip']);
    fakeClock += 60_000;

    const run3 = await scheduler.runJob(VAULT_SYNC_JOB_ID, { reason: 'manual' });
    assert.equal(run3.ok, true);
    assert.deepEqual(run3.summary.agentWikiRefreshedProjects, ['demo']);
    const repoMapV2 = fs.readFileSync(repoMapPath, 'utf8');
    assert.match(repoMapV2, new RegExp(sha2.slice(0, 12)));
    assert.match(repoMapV2, /src\/core\/planner\.js/);
    assert.match(repoMapV2, /`planGraph`/);

    // Run 4: Verified merge completion sets Postgres refresh flag -> accelerates `_agent/` refresh even with same SHA
    const mergeItem = await store.createItem({
      project: 'demo',
      type: 'feature',
      title: 'Merge triggers wiki refresh flag',
      status: 'in_progress',
      codeBranch: 'feat/merge-flag',
    });
    const { session: mergeSess } = await store.enqueueSession({
      itemId: mergeItem.id,
      action: 'merge',
      message: 'Merge verified PR',
    });
    await store.claimNextSession({ runnerId: 'runner-b', capabilities: { projects: ['demo'] } });
    const completeRes = await fetch(`${baseUrl}/api/runner/sessions/${mergeSess.id}/complete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${runnerToken}`,
      },
      body: JSON.stringify({
        status: 'completed',
        response: 'Merged cleanly.',
        autoClose: {
          verified: true,
          sourceBranch: 'feat/merge-flag',
          targetBranch: 'v2',
          mergeCommitSha: sha2,
          note: 'Verified merge',
        },
      }),
    });
    assert.equal(completeRes.status, 200);

    const stateAfterMerge = await store.getKnowledgeSyncState('default');
    assert.ok(
      stateAfterMerge.repo_head_shas._agent_refresh?.requestedProjects?.demo,
      'Expected Postgres refresh flag after verified merge'
    );

    fakeClock += 60_000;
    const run4 = await scheduler.runJob(VAULT_SYNC_JOB_ID, { reason: 'manual' });
    assert.equal(run4.ok, true);
    assert.deepEqual(run4.summary.agentWikiRefreshedProjects, ['demo']);

    const stateAfterRun4 = await store.getKnowledgeSyncState('default');
    assert.equal(
      stateAfterRun4.repo_head_shas._agent_refresh?.requestedProjects?.demo,
      undefined,
      'Postgres refresh flag should be cleared after vault-owner refresh'
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('FEAT-117: refreshAgentWiki standalone handles empty/missing repos and force refresh safely', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-agent-wiki-edge-'));
  try {
    const empty = refreshAgentWiki({
      vaultDir: tmpDir,
      cwdByProject: { general: tmpDir, missing: path.join(tmpDir, 'nope') },
    });
    assert.deepEqual(empty.refreshedProjects, []);
    assert.deepEqual(empty.writtenFiles, []);
    assert.equal(fs.existsSync(path.join(tmpDir, '_agent')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-117 review fixes: race-safe _agent_refresh sync-state merge prevents lost merge flags & idle ticks avoid double full-vault reads', async () => {
  // 1. Unit test mergeKnowledgeRepoHeadShas directly for concurrent flags & newer requestedAt preservation
  const merged = mergeKnowledgeRepoHeadShas(
    {
      alpha: 'sha-a1',
      beta: 'sha-b1',
      _agent_refresh: {
        shas: { alpha: 'sha-a1', beta: 'sha-b1' },
        requestedProjects: {
          alpha: { requestedAt: '2027-01-01T21:00:00.000Z', reason: 'verified_merge' },
          beta: { requestedAt: '2027-01-01T21:05:00.000Z', reason: 'verified_merge' },
          gamma: { requestedAt: '2027-01-01T21:02:00.000Z', reason: 'verified_merge' },
        },
      },
    },
    {
      _agent_refresh: {
        shas: { alpha: 'sha-a2' },
        consumedRequests: {
          alpha: '2027-01-01T21:00:00.000Z', // exact match -> cleared
          beta: '2027-01-01T21:01:00.000Z',  // older than 21:05 -> newer beta flag preserved!
        },
        refreshedProjects: ['alpha', 'beta'],
        status: 'ok',
      },
    }
  );
  assert.equal(merged.alpha, 'sha-a1');
  assert.equal(merged.beta, 'sha-b1');
  assert.equal(merged._agent_refresh.shas.alpha, 'sha-a2');
  assert.equal(merged._agent_refresh.shas.beta, 'sha-b1');
  assert.equal(merged._agent_refresh.requestedProjects.alpha, undefined);
  assert.equal(merged._agent_refresh.requestedProjects.beta.requestedAt, '2027-01-01T21:05:00.000Z');
  assert.equal(merged._agent_refresh.requestedProjects.gamma.requestedAt, '2027-01-01T21:02:00.000Z');
  assert.equal(merged._agent_refresh.consumedRequests, undefined);

  // 2. Live server race test: concurrent verified-merge flag written AFTER lease acquisition
  //    must survive both an idle tick and an active tick, and idle ticks must read each vault .md file once.
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-agent-wiki-race-'));
  const vaultDir = path.join(workDir, 'vault');
  const repoDir = path.join(workDir, 'demo-repo');
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo', slug: 'demo', defaultBranch: 'main' });
  await store.createProject({ name: 'Other', slug: 'other', defaultBranch: 'main' });
  await store.saveKnowledgeVaultSettings({
    vaultOwnerRunnerId: 'runner-a',
    secretPolicy: 'redact',
    initialized: true,
  });

  const runnerToken = 'tok-race-117';
  const { server, baseUrl } = await startServer(store, { runnerToken });
  try {
    fs.mkdirSync(path.join(vaultDir, 'projects/demo'), { recursive: true });
    fs.writeFileSync(path.join(vaultDir, 'projects/demo/doc1.md'), '# Doc 1\n', 'utf8');
    fs.writeFileSync(path.join(vaultDir, 'projects/demo/doc2.md'), '# Doc 2\n', 'utf8');

    initGitRepo(repoDir, 'main');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src/app.js'), 'export function boot() {}\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'init']);

    const baseClient = new HandoffApiClient({ serverUrl: baseUrl, runnerToken });

    // Initial sync populates `_agent/demo/*` and records SHA
    const initRes = await runVaultSyncOnce({
      client: baseClient,
      runnerId: 'runner-a',
      vaultDir,
      cwdByProject: { demo: repoDir },
      projects: [{ slug: 'demo', name: 'Demo', default_branch: 'main' }],
    });
    assert.equal(initRes.ok, true);
    assert.deepEqual(initRes.summary.agentWikiRefreshedProjects, ['demo']);

    // Intercept `/api/runner/knowledge/handoff-export` (mid-tick after lease) to simulate a concurrent
    // verified merge on another project (`other`) writing a refresh flag while an IDLE tick is in flight!
    let injectedMidTickFlag = false;
    const racingClient = {
      async request(apiPath, opts) {
        const res = await baseClient.request(apiPath, opts);
        if (apiPath === '/api/runner/knowledge/handoff-export' && !injectedMidTickFlag) {
          injectedMidTickFlag = true;
          await store.updateKnowledgeSyncState({
            vaultId: 'default',
            repoHeadShas: {
              _agent_refresh: {
                requestedProjects: {
                  other: {
                    requestedAt: '2027-01-01T21:10:00.000Z',
                    mergeCommitSha: 'deadbeef',
                    reason: 'verified_merge',
                  },
                },
              },
            },
          });
        }
        return res;
      },
    };

    // Wrap fs.readFileSync to count how many times vault `.md` notes are read during an idle tick
    const mdReadCounts = new Map();
    const countingFs = {
      ...fs,
      readFileSync(filePath, ...rest) {
        const p = String(filePath);
        if (p.startsWith(vaultDir) && p.endsWith('.md')) {
          mdReadCounts.set(p, (mdReadCounts.get(p) || 0) + 1);
        }
        return fs.readFileSync(filePath, ...rest);
      },
    };

    const idleRes = await runVaultSyncOnce({
      client: racingClient,
      runnerId: 'runner-a',
      vaultDir,
      cwdByProject: { demo: repoDir },
      projects: [{ slug: 'demo', name: 'Demo', default_branch: 'main' }],
      fsImpl: countingFs,
    });
    assert.equal(idleRes.ok, true);
    assert.deepEqual(idleRes.summary.agentWikiRefreshedProjects, []);
    assert.deepEqual(idleRes.summary.agentWikiSkippedProjects, ['demo']);

    // Assert every vault `.md` file was read AT MOST ONCE (zero double full-vault read/hash on idle ticks!)
    for (const [filePath, count] of mdReadCounts.entries()) {
      assert.equal(count, 1, `Expected single read for ${filePath} on idle tick, got ${count}`);
    }

    // Assert mid-tick `other` refresh flag survived completely untouched!
    const stateAfterIdle = await store.getKnowledgeSyncState('default');
    assert.equal(
      stateAfterIdle.repo_head_shas._agent_refresh?.requestedProjects?.other?.mergeCommitSha,
      'deadbeef',
      'Concurrent _agent_refresh.requestedProjects flag must NOT be clobbered by idle vault-sync tick'
    );

    // Also test active tick (new commit on `demo`) + concurrent newer flag on `demo` mid-tick!
    fs.writeFileSync(path.join(repoDir, 'src/extra.js'), 'export const extra = 1;\n', 'utf8');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'second commit']);

    let injectedDemoFlagMidActiveTick = false;
    const activeRacingClient = {
      async request(apiPath, opts) {
        const res = await baseClient.request(apiPath, opts);
        if (apiPath === '/api/runner/knowledge/handoff-export' && !injectedDemoFlagMidActiveTick) {
          injectedDemoFlagMidActiveTick = true;
          await store.updateKnowledgeSyncState({
            vaultId: 'default',
            repoHeadShas: {
              _agent_refresh: {
                requestedProjects: {
                  demo: {
                    requestedAt: '2027-01-01T21:20:00.000Z',
                    mergeCommitSha: 'cafebabe',
                    reason: 'verified_merge',
                  },
                },
              },
            },
          });
        }
        return res;
      },
    };

    const activeRes = await runVaultSyncOnce({
      client: activeRacingClient,
      runnerId: 'runner-a',
      vaultDir,
      cwdByProject: { demo: repoDir },
      projects: [{ slug: 'demo', name: 'Demo', default_branch: 'main' }],
    });
    assert.equal(activeRes.ok, true);
    assert.deepEqual(activeRes.summary.agentWikiRefreshedProjects, ['demo']);

    const stateAfterActive = await store.getKnowledgeSyncState('default');
    assert.equal(
      stateAfterActive.repo_head_shas._agent_refresh?.requestedProjects?.other?.mergeCommitSha,
      'deadbeef',
      'Other project flag must survive active vault-sync tick'
    );
    assert.equal(
      stateAfterActive.repo_head_shas._agent_refresh?.requestedProjects?.demo?.mergeCommitSha,
      'cafebabe',
      'Newer mid-tick demo flag must survive active vault-sync tick that did not consume it'
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

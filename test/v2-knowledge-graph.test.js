import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DbStore, VALID_PROPOSAL_MODES } from '../src/core/db-store.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';
import {
  RELATION_DEFAULT_WEIGHTS,
  TYPED_RELATION_KEYS,
  applyUnifiedPatch,
  buildNoteGraphProjection,
  computeContentSha,
  inferVaultZoneAndProject,
  normalizeVaultPath,
  parseMarkdownNote,
  parseYamlFrontmatter,
} from '../src/core/knowledge/markdown-graph.js';
import {
  DEFAULT_CONTEXT_BUDGET_BYTES,
  DEFAULT_PPR_ALPHA,
  DEFAULT_PPR_ITERATIONS,
  MAX_K_HOP_DEPTH,
  MAX_SUBGRAPH_EDGES,
  MAX_SUBGRAPH_NODES,
  HARD_MAX_CONTEXT_BUDGET_BYTES,
  buildAdjacencyIndex,
  extractBoundedSubgraph,
  packContextBudget,
  runPersonalizedPageRank,
} from '../src/core/knowledge/ppr.js';
import {
  filterProposalsByProject,
  resolveProposalProjects,
} from '../public/js/modules/workspace-nav.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('FEAT-115: migration 013_knowledge_graph.sql is idempotent and defines all knowledge tables, FTS GIN, and note_update mode', () => {
  const migPath = path.join(REPO_ROOT, 'src/db/migrations/013_knowledge_graph.sql');
  assert.equal(fs.existsSync(migPath), true, '013_knowledge_graph.sql must exist');
  const sql = fs.readFileSync(migPath, 'utf8');

  for (const table of [
    'knowledge_notes',
    'graph_nodes',
    'graph_edges',
    'knowledge_sync_state',
    'knowledge_pending_writes',
  ]) {
    assert.match(
      sql,
      new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\b`, 'i'),
      `Migration must idempotently create table ${table}`
    );
  }

  assert.match(sql, /rev_sha\s+TEXT/i);
  assert.match(sql, /last_verified_commit\s+TEXT/i);
  assert.match(sql, /lease_runner_id\s+TEXT/i);
  assert.match(sql, /lease_expires_at\s+TIMESTAMPTZ/i);
  assert.match(sql, /repo_head_shas\s+JSONB/i);
  assert.match(sql, /to_tsvector\('english'::regconfig/i);
  assert.match(sql, /GENERATED ALWAYS AS/i);
  assert.match(sql, /USING GIN\s*\(search_tsv\)/i);
  assert.match(sql, /ON CONFLICT\s*\(vault_id\)\s*DO NOTHING/i);
  assert.match(sql, /proposals_mode_check/i);
  assert.match(sql, /'note_update'/);
  assert.equal(VALID_PROPOSAL_MODES.includes('note_update'), true);
});

test('FEAT-115: markdown-graph parses YAML frontmatter, [[wikilinks]], ![[embeds]], non-numeric #tags, item mentions, and typed relations', () => {
  const sample = `---
title: "Unified Knowledge Architecture"
tags: [architecture, knowledge-graph, 123]
last_verified_commit: abc1234def
implements:
  - FEAT-115
depends_on: "[[_shared/postgres-baseline]]"
blocks: [FEAT-116, FEAT-117]
supersedes: projects/handoff/old-notes.md
relates_to:
  - "[[_shared/security-model|Security]]"
documents_code:
  - src/core/knowledge/ppr.js
  - src/core/knowledge/markdown-graph.js
relations:
  relates_to:
    - BUG-042
---
# Heading Ignored Because Frontmatter Title Wins

See [[_shared/glossary#PPR|PageRank Glossary]] and [[projects/handoff/roadmap]].
Embedded diagram: ![[_shared/diagrams/graph-flow.md#v1]].

Relevant tickets: FEAT-115, bug-009, and FEAT-118.
Tags in prose: #graph/ppr, #obsidian-vault, #v2_foundation.
Ignored non-tags: #123 #999 https://example.com#anchor foo#bar.

\`\`\`js
// Inside fenced code block — must NOT be extracted:
const fake = "[[not/a/link]] ![[not/an/embed]] #fake-tag FEAT-999 BUG-888";
\`\`\`

Inline code \`[[inline/ignored]] #inline-ignored FEAT-777\` must also be ignored.
`;

  const parsed = parseMarkdownNote(sample, { path: 'projects/handoff/architecture.md' });

  assert.equal(parsed.path, 'projects/handoff/architecture.md');
  assert.equal(parsed.zone, 'project');
  assert.equal(parsed.project, 'handoff');
  assert.equal(parsed.title, 'Unified Knowledge Architecture');
  assert.equal(parsed.last_verified_commit, 'abc1234def');
  assert.equal(parsed.rev_sha, computeContentSha(sample));
  assert.equal(parsed.hasFrontmatter, true);

  // Wikilinks exclude embeds and code regions
  assert.deepEqual(
    parsed.wikilinks.map((w) => ({ target: w.target, heading: w.heading, alias: w.alias })),
    [
      { target: '_shared/glossary', heading: 'PPR', alias: 'PageRank Glossary' },
      { target: 'projects/handoff/roadmap', heading: '', alias: '' },
    ]
  );

  // Embeds parsed separately
  assert.deepEqual(
    parsed.embeds.map((e) => ({ target: e.target, heading: e.heading })),
    [{ target: '_shared/diagrams/graph-flow.md', heading: 'v1' }]
  );

  // Non-numeric #tags only (frontmatter + body, normalized lowercase, excluding #123, #999, URLs, code)
  assert.deepEqual(
    parsed.tags.slice().sort(),
    ['architecture', 'graph/ppr', 'knowledge-graph', 'obsidian-vault', 'v2_foundation']
  );

  // Item mentions normalized uppercase, ignoring code blocks & inline code
  assert.deepEqual(parsed.itemMentions.slice().sort(), ['BUG-009', 'FEAT-115', 'FEAT-118']);

  // Typed frontmatter relations cover all 6 keys (top-level + nested relations)
  const relPairs = parsed.typedRelations.map((r) => `${r.rel_type}:${r.target}`).sort();
  assert.deepEqual(relPairs, [
    'blocks:FEAT-116',
    'blocks:FEAT-117',
    'depends_on:_shared/postgres-baseline',
    'documents_code:src/core/knowledge/markdown-graph.js',
    'documents_code:src/core/knowledge/ppr.js',
    'implements:FEAT-115',
    'relates_to:BUG-042',
    'relates_to:_shared/security-model',
    'supersedes:projects/handoff/old-notes.md',
  ]);
  assert.deepEqual([...TYPED_RELATION_KEYS], [
    'implements',
    'depends_on',
    'blocks',
    'supersedes',
    'relates_to',
    'documents_code',
  ]);

  // Graph projection builds note, node, stub targets, and weighted edges
  const proj = buildNoteGraphProjection(parsed);
  assert.equal(proj.node.id, 'note:projects/handoff/architecture.md');
  assert.equal(proj.node.kind, 'note');
  assert.equal(proj.node.content_sha, parsed.rev_sha);
  assert.ok(
    proj.edges.some(
      (e) =>
        e.rel_type === 'implements' &&
        e.dst_id === 'item:FEAT-115' &&
        e.weight === RELATION_DEFAULT_WEIGHTS.implements
    )
  );
  assert.ok(proj.edges.some((e) => e.rel_type === 'documents_code' && e.dst_id === 'code:handoff:src/core/knowledge/ppr.js'));
  assert.ok(proj.edges.some((e) => e.rel_type === 'embed' && e.dst_id === 'note:_shared/diagrams/graph-flow.md'));
  assert.ok(proj.edges.some((e) => e.rel_type === 'tagged' && e.dst_id === 'tag:graph/ppr'));
  assert.ok(proj.targetNodes.some((n) => n.id === 'item:FEAT-115' && n.kind === 'item'));
  assert.ok(proj.targetNodes.some((n) => n.id === 'code:handoff:src/core/knowledge/ppr.js' && n.kind === 'code'));
});

test('FEAT-115: path normalization, vault zone inference, frontmatter edge cases, and unified patch applicator', () => {
  assert.deepEqual(inferVaultZoneAndProject('_daily/2027-01-01.md'), { zone: 'daily', project: '' });
  assert.deepEqual(inferVaultZoneAndProject('_shared/guide.md'), { zone: 'shared', project: '' });
  assert.deepEqual(inferVaultZoneAndProject('projects/alpha/spec.md'), { zone: 'project', project: 'alpha' });
  assert.deepEqual(inferVaultZoneAndProject('_agent/beta/memory.md'), { zone: 'agent', project: 'beta' });
  assert.deepEqual(inferVaultZoneAndProject('_handoff/gamma/FEAT-1.md'), { zone: 'handoff', project: 'gamma' });
  assert.deepEqual(inferVaultZoneAndProject('README.md'), { zone: 'other', project: '' });

  assert.equal(normalizeVaultPath('./projects\\handoff//doc.md'), 'projects/handoff/doc.md');
  assert.equal(normalizeVaultPath('../escape.md'), '');
  assert.throws(() => normalizeVaultPath('../escape.md', { strict: true }), (err) => err.status === 400);
  assert.throws(() => normalizeVaultPath('/etc/passwd', { strict: true }), (err) => err.status === 400);

  const noFm = parseYamlFrontmatter('# Just a heading\nBody text');
  assert.equal(noFm.hasFrontmatter, false);
  assert.deepEqual(noFm.frontmatter, {});

  // Prototype-pollution keys in YAML frontmatter are ignored safely
  const unsafeFm = parseYamlFrontmatter(
    '---\ntitle: Safe\n__proto__:\n  polluted: true\nconstructor: evil\nprototype: bad\n---\nBody'
  );
  assert.equal(unsafeFm.frontmatter.title, 'Safe');
  assert.equal(Object.prototype.hasOwnProperty.call(unsafeFm.frontmatter, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(unsafeFm.frontmatter, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(unsafeFm.frontmatter, 'prototype'), false);
  assert.equal(({}).polluted, undefined);

  const patched = applyUnifiedPatch(
    'line 1\nline 2\nline 3\n',
    '@@ -1,3 +1,4 @@\n line 1\n-line 2\n+line 2 updated\n+line 2b\n line 3\n'
  );
  assert.equal(patched, 'line 1\nline 2 updated\nline 2b\nline 3\n');

  // Empty line inside hunk bounds is preserved as blank context line
  const patchedBlank = applyUnifiedPatch(
    'para 1\n\npara 2\n',
    '@@ -1,3 +1,3 @@\n para 1\n\n-para 2\n+para 2 edited\n'
  );
  assert.equal(patchedBlank, 'para 1\n\npara 2 edited\n');

  assert.throws(
    () =>
      applyUnifiedPatch(
        'line 1\nDIFFERENT\nline 3\n',
        '@@ -1,3 +1,3 @@\n line 1\n-line 2\n+line 2 updated\n line 3\n'
      ),
    (err) => err.status === 409 && err.code === 'PATCH_APPLY_CONFLICT'
  );
});

test('FEAT-115: cycle-safe k-hop subgraph bounds, weighted PPR ranking, and byte-budgeted context packer', () => {
  // Cyclic graph with a 5-hop chain + 3-cycle + self-loop
  const edges = [
    { src_id: 'A', dst_id: 'B', rel_type: 'implements', weight: 2.0 },
    { src_id: 'B', dst_id: 'C', rel_type: 'wikilink', weight: 1.0 },
    { src_id: 'C', dst_id: 'A', rel_type: 'relates_to', weight: 1.0 }, // 3-cycle
    { src_id: 'A', dst_id: 'A', rel_type: 'wikilink', weight: 1.0 }, // self-loop
    { src_id: 'C', dst_id: 'D', rel_type: 'wikilink', weight: 1.0 }, // depth 3 from A (via A-C-D = depth 2 undirected)
    { src_id: 'D', dst_id: 'E', rel_type: 'wikilink', weight: 1.0 },
    { src_id: 'E', dst_id: 'F', rel_type: 'wikilink', weight: 1.0 },
    { src_id: 'F', dst_id: 'G', rel_type: 'wikilink', weight: 1.0 }, // beyond maxDepth=3
    { src_id: 'A', dst_id: 'LOW', rel_type: 'tagged', weight: 0.2 },
  ];

  // Even if caller requests maxDepth=10, maxNodes=9999, maxEdges=99999, engine hard-clamps
  const sub = extractBoundedSubgraph({
    edges,
    seedIds: ['A'],
    maxDepth: 10,
    maxNodes: 9999,
    maxEdges: 99999,
  });
  assert.equal(sub.depths.get('A'), 0);
  assert.equal(sub.depths.has('G'), false, 'Nodes beyond MAX_K_HOP_DEPTH (3) must be excluded');
  assert.ok(sub.nodeIds.length <= MAX_SUBGRAPH_NODES);
  assert.ok(sub.edges.length <= MAX_SUBGRAPH_EDGES);

  // Verify node cap truncation (hard <= 500)
  const starEdges = [];
  for (let i = 0; i < 650; i += 1) {
    starEdges.push({ src_id: 'HUB', dst_id: `N${i}`, rel_type: 'wikilink', weight: 1.0 });
  }
  const cappedSub = extractBoundedSubgraph({
    edges: starEdges,
    seedIds: ['HUB'],
    maxDepth: MAX_K_HOP_DEPTH,
    maxNodes: 999,
    maxEdges: 9999,
  });
  assert.equal(cappedSub.nodeIds.length, MAX_SUBGRAPH_NODES);
  assert.equal(cappedSub.truncated, true);

  // Weighted PPR conservation & weight sensitivity
  assert.equal(DEFAULT_PPR_ALPHA, 0.15);
  assert.equal(DEFAULT_PPR_ITERATIONS, 20);
  assert.equal(DEFAULT_CONTEXT_BUDGET_BYTES, 6144);
  const ppr = runPersonalizedPageRank({
    edges,
    seeds: ['A'],
    alpha: DEFAULT_PPR_ALPHA,
    iterations: DEFAULT_PPR_ITERATIONS,
    bounded: true,
  });
  assert.ok(ppr.iterationsRun >= 1 && ppr.iterationsRun <= 20);
  const sumScores = ppr.scores.reduce((acc, s) => acc + s.score, 0);
  assert.ok(Math.abs(sumScores - 1.0) < 1e-6, `PPR mass must sum to 1.0, got ${sumScores}`);
  assert.equal(ppr.scores[0].id, 'A');
  assert.ok(
    ppr.scoreMap.get('B') > ppr.scoreMap.get('LOW'),
    'Higher-weight edge neighbor B must outrank lower-weight edge neighbor LOW'
  );

  // Context packer strictly enforces byte budget (4-8 KB ceiling, UTF-8 safe) and strips LF + CRLF frontmatter
  const notesById = new Map();
  for (const s of ppr.scores) {
    notesById.set(s.id, {
      id: s.id,
      title: `Note ${s.id}`,
      path: `_shared/${s.id}.md`,
      body:
        (s.id === 'A' ? `---\r\ntitle: Note ${s.id}\r\n---\r\n` : `---\ntitle: Note ${s.id}\n---\n`) +
        `Content block for ${s.id} — café 🚀 `.repeat(60),
    });
  }
  const packed = packContextBudget({
    rankedNodes: ppr.scores,
    notesById,
    maxBytes: 4096,
  });
  assert.ok(packed.byteLength <= 4096, `Packed bytes ${packed.byteLength} exceeded 4096`);
  assert.ok(packed.included.length >= 1);
  assert.equal(packed.text.includes('title: Note'), false, 'Frontmatter stripped by default');

  const hardCapped = packContextBudget({
    rankedNodes: ppr.scores,
    notesById,
    maxBytes: 64000,
  });
  assert.equal(hardCapped.maxBytes, HARD_MAX_CONTEXT_BUDGET_BYTES);
  assert.ok(hardCapped.byteLength <= HARD_MAX_CONTEXT_BUDGET_BYTES);
});

test('FEAT-115: DbStore and MemoryDbStore maintain full method parity for knowledge graph APIs', () => {
  const knowledgeMethods = [
    'upsertKnowledgeNote',
    'getKnowledgeNote',
    'listKnowledgeNotes',
    'deleteKnowledgeNote',
    'upsertGraphNode',
    'replaceGraphEdgesForSource',
    'indexKnowledgeNote',
    'searchGraphNodes',
    'getGraphNeighborhood',
    'getKnowledgeSyncState',
    'acquireKnowledgeSyncLease',
    'releaseKnowledgeSyncLease',
    'updateKnowledgeSyncState',
    'enqueueKnowledgePendingWrite',
    'listKnowledgePendingWrites',
    'claimKnowledgePendingWrites',
    'completeKnowledgePendingWrite',
  ];

  for (const method of knowledgeMethods) {
    assert.equal(typeof DbStore.prototype[method], 'function', `DbStore.${method} missing`);
    assert.equal(
      typeof MemoryDbStore.prototype[method],
      'function',
      `MemoryDbStore.${method} missing`
    );
  }
});

test('FEAT-115: MemoryDbStore knowledge notes, FTS search, k-hop neighborhood, leader lease, and pending writes lifecycle', async () => {
  const store = new MemoryDbStore();

  const noteA = `---
title: "Sync Leader Lease"
tags: [vault, sync]
implements: FEAT-115
---
Coordinates vault indexing via [[projects/handoff/ppr-engine]].
Mentions BUG-011.`;

  const noteB = `---
title: "PPR Engine"
tags: [ppr, ranking]
documents_code: src/core/knowledge/ppr.js
---
Runs Personalized PageRank over the graph.`;

  const idxA = await store.indexKnowledgeNote({
    path: 'projects/handoff/sync-lease.md',
    content: noteA,
  });
  const idxB = await store.indexKnowledgeNote({
    path: 'projects/handoff/ppr-engine.md',
    content: noteB,
  });

  assert.equal(idxA.note.zone, 'project');
  assert.equal(idxA.note.project, 'handoff');
  assert.equal(idxA.note.rev_sha, computeContentSha(noteA));
  assert.equal((await store.getKnowledgeNote('projects/handoff/sync-lease.md')).title, 'Sync Leader Lease');
  assert.equal((await store.listKnowledgeNotes({ project: 'handoff', zone: 'project' })).length, 2);

  // Search nodes
  const searchHits = await store.searchGraphNodes({ query: 'PageRank', project: 'handoff' });
  assert.equal(searchHits.length, 1);
  assert.equal(searchHits[0].id, idxB.node.id);

  // Neighborhood traversal
  const hood = await store.getGraphNeighborhood({
    seedIds: [idxA.node.id],
    maxDepth: 2,
  });
  assert.ok(hood.nodes.some((n) => n.id === idxB.node.id));
  assert.ok(hood.nodes.some((n) => n.id === 'item:FEAT-115'));
  assert.ok(hood.edges.some((e) => e.rel_type === 'implements' && e.dst_id === 'item:FEAT-115'));

  // Leader lease acquire -> contention -> expiry takeover -> release
  const t0 = Date.UTC(2027, 0, 1, 12, 0, 0);
  const acq1 = await store.acquireKnowledgeSyncLease({
    runnerId: 'runner-1',
    leaseTtlSeconds: 60,
    now: t0,
  });
  assert.equal(acq1.acquired, true);
  assert.equal(acq1.state.lease_runner_id, 'runner-1');

  const acq2Blocked = await store.acquireKnowledgeSyncLease({
    runnerId: 'runner-2',
    leaseTtlSeconds: 60,
    now: t0 + 30_000,
  });
  assert.equal(acq2Blocked.acquired, false);
  assert.equal(acq2Blocked.state.lease_runner_id, 'runner-1');

  const acq2Expired = await store.acquireKnowledgeSyncLease({
    runnerId: 'runner-2',
    leaseTtlSeconds: 60,
    now: t0 + 61_000,
  });
  assert.equal(acq2Expired.acquired, true);
  assert.equal(acq2Expired.state.lease_runner_id, 'runner-2');

  const syncUpdated = await store.updateKnowledgeSyncState({
    repoHeadShas: { handoff: 'sha-111' },
    lastSyncStatus: 'ok',
    lastSyncAt: new Date(t0 + 62_000).toISOString(),
  });
  assert.deepEqual(syncUpdated.repo_head_shas, { handoff: 'sha-111' });
  assert.equal(syncUpdated.last_sync_status, 'ok');

  const relWrong = await store.releaseKnowledgeSyncLease({ runnerId: 'runner-1' });
  assert.equal(relWrong.released, false);
  const relOk = await store.releaseKnowledgeSyncLease({ runnerId: 'runner-2' });
  assert.equal(relOk.released, true);
  assert.equal(relOk.state.lease_runner_id, '');

  // Pending writes enqueue -> claim -> complete
  const pw = await store.enqueueKnowledgePendingWrite({
    notePath: 'projects/handoff/sync-lease.md',
    content: noteA,
    expectedRevSha: idxA.note.rev_sha,
  });
  assert.equal(pw.status, 'pending');
  const claimed = await store.claimKnowledgePendingWrites({ runnerId: 'runner-1', limit: 10 });
  assert.equal(claimed.length, 1);
  assert.equal(claimed[0].status, 'claimed');
  assert.equal(claimed[0].claimed_by_runner_id, 'runner-1');
  const claimedAgain = await store.claimKnowledgePendingWrites({ runnerId: 'runner-2', limit: 10 });
  assert.equal(claimedAgain.length, 0);
  const done = await store.completeKnowledgePendingWrite(pw.id, { status: 'applied' });
  assert.equal(done.status, 'applied');
  assert.ok(done.applied_at);

  // Delete note removes note + node + incident edges
  const delRes = await store.deleteKnowledgeNote('projects/handoff/sync-lease.md');
  assert.equal(delRes.deleted, true);
  assert.equal(await store.getKnowledgeNote('projects/handoff/sync-lease.md'), null);
});

test('FEAT-115: HTTP mode=note_update lifecycle approves cleanly without mutating ticket and returns 409 on rev_sha drift', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Handoff', slug: 'handoff' });
  const ticket = await store.createItem({
    project: 'handoff',
    type: 'feature',
    title: 'Original Ticket Title',
    status: 'todo',
    priority: 'high',
    labels: ['foundation'],
    body: 'Original ticket body that must never be mutated by note_update.',
  });

  const initialContent = `---
title: "Vault Spec"
---
Initial vault note body.`;
  const seeded = await store.indexKnowledgeNote({
    path: 'projects/handoff/vault-spec.md',
    content: initialContent,
  });
  const rev1 = seeded.note.rev_sha;

  const { server, baseUrl } = await startTestServer(store, {
    auth: { password: '', passwordHash: '' },
    runnerToken: '',
  });
  try {
    // 1. Propose note_update with top-level payload fields (tests proposals.js forwarding!)
    //    Also include ticket-like fields (status/title/body) in payload to prove note_update
    //    NEVER falls through to updateItem() and NEVER mutates the ticket.
    const updatedContent = `---
title: "Vault Spec v2"
implements: ${ticket.id}
---
Updated vault note body with [[_shared/glossary]].`;

    const createRes = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'note_update',
        itemId: ticket.id,
        note_path: 'projects/handoff/vault-spec.md',
        expected_rev_sha: rev1,
        content: updatedContent,
        diff_summary: 'Add glossary wikilink and implements relation',
        status: 'done',
        body: 'SHOULD NEVER OVERWRITE TICKET BODY',
        author: 'agent:implementer',
      }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.equal(created.proposal.mode, 'note_update');
    assert.equal(created.proposal.payload.note_path, 'projects/handoff/vault-spec.md');
    assert.equal(created.proposal.payload.expected_rev_sha, rev1);
    assert.equal(created.proposal.payload.diff_summary, 'Add glossary wikilink and implements relation');
    assert.deepEqual(created.proposal.itemDiffs, []);

    // 2. Also create a second competing proposal against rev1 to test 409 drift later
    const staleCreateRes = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'note_update',
        itemId: ticket.id,
        notePath: 'projects/handoff/vault-spec.md',
        expectedRevSha: rev1,
        content: 'Stale competing content',
        diffSummary: 'Competing edit',
      }),
    });
    assert.equal(staleCreateRes.status, 201);
    const staleCreated = await staleCreateRes.json();

    // 3. Approve first proposal -> updates knowledge_notes, enqueues pending write, NEVER mutates ticket
    const ticketBefore = await store.getItem(ticket.id);
    const approveRes = await fetch(`${baseUrl}/api/proposals/${created.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note: 'Looks good' }),
    });
    assert.equal(approveRes.status, 200);
    const approved = await approveRes.json();
    assert.equal(approved.ok, true);
    assert.equal(approved.proposal.status, 'approved');
    assert.equal(approved.knowledgeNote.path, 'projects/handoff/vault-spec.md');
    assert.equal(approved.knowledgeNote.rev_sha, computeContentSha(updatedContent));
    assert.equal(approved.pendingWrite.note_path, 'projects/handoff/vault-spec.md');
    assert.equal(approved.pendingWrite.expected_rev_sha, rev1);
    assert.equal(approved.pendingWrite.new_rev_sha, computeContentSha(updatedContent));
    assert.equal(approved.pendingWrite.proposal_id, created.proposal.id);

    // Assert ticket was NOT mutated at all
    const ticketAfter = await store.getItem(ticket.id);
    assert.equal(ticketAfter.title, ticketBefore.title);
    assert.equal(ticketAfter.status, ticketBefore.status);
    assert.equal(ticketAfter.priority, ticketBefore.priority);
    assert.deepEqual(ticketAfter.labels, ticketBefore.labels);
    assert.equal(ticketAfter.body, ticketBefore.body);
    assert.equal(ticketAfter.updated_at, ticketBefore.updated_at);

    // 4. Approving the second proposal now MUST fail with HTTP 409 Conflict (rev_sha drifted!)
    const driftRes = await fetch(`${baseUrl}/api/proposals/${staleCreated.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(driftRes.status, 409);
    const driftJson = await driftRes.json();
    assert.equal(driftJson.code, 'NOTE_REV_SHA_CONFLICT');

    // Proposal remains pending, note content unchanged, only 1 pending write exists
    const stillPending = await store.getProposal(staleCreated.proposal.id);
    assert.equal(stillPending.status, 'pending');
    const noteNow = await store.getKnowledgeNote('projects/handoff/vault-spec.md');
    assert.equal(noteNow.body, updatedContent);
    assert.equal((await store.listKnowledgePendingWrites({ status: 'pending' })).length, 1);

    // 5. Patch-based note_update proposal works cleanly when expected_rev_sha matches
    const patchRes = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'note_update',
        note_path: 'projects/handoff/vault-spec.md',
        expected_rev_sha: noteNow.rev_sha,
        patch: `@@ -1,5 +1,5 @@\n ---\n title: "Vault Spec v2"\n implements: ${ticket.id}\n ---\n-Updated vault note body with [[_shared/glossary]].\n+Patched vault note body with [[_shared/glossary]].`,
        diff_summary: 'Patch body line',
      }),
    });
    assert.equal(patchRes.status, 201);
    const patchProp = await patchRes.json();
    const approvePatch = await fetch(`${baseUrl}/api/proposals/${patchProp.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(approvePatch.status, 200);
    const patchedNote = await store.getKnowledgeNote('projects/handoff/vault-spec.md');
    assert.match(patchedNote.body, /Patched vault note body/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('FEAT-115: DbStore SQL contract handles mode=note_update before item_id fallback (409 on drift, never UPDATEs items) and uses WITH RECURSIVE CYCLE & english FTS', async () => {
  const queries = [];
  let currentNoteRow = {
    path: 'projects/handoff/doc.md',
    zone: 'project',
    project: 'handoff',
    title: 'Doc',
    frontmatter: {},
    body: 'Old body',
    rev_sha: 'rev-current',
    last_verified_commit: '',
    created_at: new Date(),
    updated_at: new Date(),
  };

  const fakeClient = {
    async query(sql, params = []) {
      const normalizedSql = String(sql).replace(/\s+/g, ' ').trim();
      queries.push({ sql: normalizedSql, params });

      if (/^(BEGIN|COMMIT|ROLLBACK)$/i.test(normalizedSql)) return { rows: [] };
      if (normalizedSql.startsWith('SELECT * FROM proposals WHERE id = $1 FOR UPDATE')) {
        const isDrift = params[0] === 'prop-drift';
        return {
          rows: [
            {
              id: params[0],
              item_id: 'FEAT-115',
              session_id: null,
              message_id: null,
              mode: 'note_update',
              title: 'Update note: projects/handoff/doc.md',
              summary: 'Summary',
              author: 'agent',
              status: 'pending',
              decision_note: '',
              created_at: new Date(),
              resolved_at: null,
              payload: {
                note_path: 'projects/handoff/doc.md',
                expected_rev_sha: isDrift ? 'rev-stale' : 'rev-current',
                content: '# Updated Doc\nBody [[_shared/a]]',
                diff_summary: 'Update doc',
              },
            },
          ],
        };
      }
      if (normalizedSql.startsWith('SELECT * FROM knowledge_notes WHERE path = $1 FOR UPDATE')) {
        return { rows: [currentNoteRow] };
      }
      if (normalizedSql.startsWith('INSERT INTO knowledge_notes')) {
        currentNoteRow = {
          ...currentNoteRow,
          path: params[0],
          zone: params[1],
          project: params[2],
          title: params[3],
          frontmatter: JSON.parse(params[4]),
          body: params[5],
          rev_sha: params[6],
          last_verified_commit: params[7],
        };
        return { rows: [currentNoteRow] };
      }
      if (normalizedSql.startsWith('INSERT INTO graph_nodes')) {
        if (normalizedSql.includes('FROM UNNEST')) {
          return { rows: [] };
        }
        return {
          rows: [
            {
              id: params[0],
              kind: params[1],
              project: params[2],
              title: params[3],
              path: params[4],
              content_sha: params[5],
              body_excerpt: params[6],
              metadata: JSON.parse(params[7]),
              created_at: new Date(),
              updated_at: new Date(),
            },
          ],
        };
      }
      if (normalizedSql.startsWith('INSERT INTO graph_edges')) {
        if (normalizedSql.includes('FROM UNNEST')) {
          const dstIds = params[1] || [];
          const relTypes = params[2] || [];
          const weights = params[3] || [];
          const provs = params[4] || [];
          return {
            rows: dstIds.map((dstId, idx) => ({
              src_id: params[0],
              dst_id: dstId,
              rel_type: relTypes[idx],
              weight: weights[idx],
              provenance: provs[idx],
              created_at: new Date(),
            })),
          };
        }
        return {
          rows: [
            {
              src_id: params[0],
              dst_id: params[1],
              rel_type: params[2],
              weight: params[3],
              provenance: params[4],
              created_at: new Date(),
            },
          ],
        };
      }
      if (normalizedSql.startsWith('INSERT INTO knowledge_pending_writes')) {
        return {
          rows: [
            {
              id: params[0],
              note_path: params[1],
              operation: params[2],
              content: params[3],
              expected_rev_sha: params[4],
              new_rev_sha: params[5],
              proposal_id: params[6],
              status: 'pending',
              claimed_by_runner_id: '',
              claimed_at: null,
              applied_at: null,
              error: '',
              created_at: new Date(),
              updated_at: new Date(),
            },
          ],
        };
      }
      if (normalizedSql.startsWith('SELECT * FROM items WHERE id = $1')) {
        return {
          rows: [
            {
              id: 'FEAT-115',
              project_slug: 'handoff',
              type: 'feature',
              title: 'Ticket',
              status: 'todo',
              priority: 'high',
              labels: [],
              author: 'user',
              body: 'Immutable body',
              created_at: new Date(),
              updated_at: new Date(),
            },
          ],
        };
      }
      if (normalizedSql.startsWith('UPDATE proposals SET')) {
        return {
          rows: [
            {
              id: params[0],
              item_id: 'FEAT-115',
              mode: 'note_update',
              title: 'Update note: projects/handoff/doc.md',
              summary: 'Summary',
              author: 'agent',
              payload: JSON.parse(params[2]),
              status: 'approved',
              decision_note: params[1],
              created_at: new Date(),
              resolved_at: new Date(),
            },
          ],
        };
      }
      if (normalizedSql.startsWith('INSERT INTO messages')) {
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
              created_at: new Date(),
            },
          ],
        };
      }
      return { rows: [] };
    },
    release() {},
  };

  const fakePool = {
    async connect() {
      return fakeClient;
    },
    async query(sql, params = []) {
      const normalizedSql = String(sql).replace(/\s+/g, ' ').trim();
      queries.push({ sql: normalizedSql, params });
      if (normalizedSql.includes('WITH RECURSIVE walk')) {
        return { rows: [{ node_id: 'note:a.md', depth: 0 }] };
      }
      return { rows: [] };
    },
  };

  const dbStore = new DbStore(fakePool);
  let updateItemCalled = false;
  dbStore.updateItem = async () => {
    updateItemCalled = true;
    throw new Error('updateItem must NEVER be called for mode=note_update');
  };

  // 1. Drift returns HTTP 409 and rolls back
  await assert.rejects(
    () => dbStore.approveProposal('prop-drift', { author: 'operator' }),
    (err) => err.status === 409 && err.code === 'NOTE_REV_SHA_CONFLICT'
  );
  assert.ok(queries.some((q) => q.sql === 'ROLLBACK'));
  assert.equal(updateItemCalled, false);

  // 2. Matching rev_sha succeeds, updates knowledge_notes + pending_writes, and NEVER mutates ticket fields
  queries.length = 0;
  const approved = await dbStore.approveProposal('prop-ok', { author: 'operator' });
  assert.equal(approved.ok, true);
  assert.equal(approved.knowledgeNote.path, 'projects/handoff/doc.md');
  assert.equal(approved.pendingWrite.note_path, 'projects/handoff/doc.md');
  assert.equal(updateItemCalled, false, 'approveProposal(note_update) must NEVER call updateItem');
  assert.equal(
    queries.some(
      (q) =>
        /^UPDATE items\b/i.test(q.sql) &&
        q.sql !== 'UPDATE items SET updated_at = NOW() WHERE id = $1'
    ),
    false,
    'approveProposal(note_update) must NEVER mutate ticket fields in items table'
  );
  assert.ok(queries.some((q) => q.sql.includes('SELECT * FROM knowledge_notes WHERE path = $1 FOR UPDATE')));
  assert.ok(queries.some((q) => q.sql.startsWith('INSERT INTO knowledge_pending_writes')));
  assert.ok(
    queries.some((q) => q.sql.startsWith('INSERT INTO graph_edges') && q.sql.includes('FROM UNNEST')),
    'graph_edges replacement must batch via UNNEST and join graph_nodes'
  );

  // 2b. Standalone replaceGraphEdgesForSource runs inside a transaction
  queries.length = 0;
  await dbStore.replaceGraphEdgesForSource(
    'note:projects/handoff/doc.md',
    [{ dst_id: 'item:FEAT-115', rel_type: 'implements', weight: 1.5 }],
    { targetNodes: [{ id: 'item:FEAT-115', kind: 'item', title: 'FEAT-115' }] }
  );
  assert.equal(queries[0].sql, 'BEGIN');
  assert.equal(queries[queries.length - 1].sql, 'COMMIT');

  // 3. FTS search uses explicit 'english'::regconfig & neighborhood uses WITH RECURSIVE ... CYCLE
  queries.length = 0;
  await dbStore.searchGraphNodes({ query: 'knowledge graph', project: 'handoff' });
  assert.ok(
    queries.some((q) => q.sql.includes("plainto_tsquery('english'::regconfig")),
    'searchGraphNodes must use explicit english regconfig'
  );

  queries.length = 0;
  await dbStore.getGraphNeighborhood({ seedIds: ['note:a.md'], maxDepth: 3 });
  assert.ok(
    queries.some((q) => /WITH RECURSIVE walk/i.test(q.sql) && /CYCLE node_id SET is_cycle/i.test(q.sql)),
    'getGraphNeighborhood must use PostgreSQL WITH RECURSIVE ... CYCLE'
  );
});

test('FEAT-115: resolveProposalProjects handles mode=note_update across vault zones and cross-project links', () => {
  const itemMap = new Map([
    ['AGENT-ALPHA', { id: 'AGENT-ALPHA', project: 'alpha', type: 'agent' }],
    ['FEAT-10', { id: 'FEAT-10', project: 'alpha' }],
  ]);

  // 1. Standalone project note
  const projNote = {
    id: 'p-nu-1',
    mode: 'note_update',
    item_id: null,
    payload: { note_path: 'projects/beta/arch.md', expected_rev_sha: '' },
  };
  assert.deepEqual([...resolveProposalProjects(projNote, itemMap)], ['beta']);

  // 2. Agent-zone note & handoff-zone note
  const agentNote = {
    id: 'p-nu-2',
    mode: 'note_update',
    item_id: null,
    payload: { note_path: '_agent/gamma/memory.md' },
  };
  assert.deepEqual([...resolveProposalProjects(agentNote, itemMap)], ['gamma']);

  const handoffNote = {
    id: 'p-nu-3',
    mode: 'note_update',
    item_id: null,
    payload: { note_path: '_handoff/delta/FEAT-1.md' },
  };
  assert.deepEqual([...resolveProposalProjects(handoffNote, itemMap)], ['delta']);

  // 3. Shared/daily note without item falls back to general
  const sharedNote = {
    id: 'p-nu-4',
    mode: 'note_update',
    item_id: null,
    payload: { note_path: '_shared/glossary.md' },
  };
  assert.deepEqual([...resolveProposalProjects(sharedNote, itemMap)], ['general']);

  // 4. Cross-project: item in alpha proposing edit to projects/beta/... touches both
  const crossProj = {
    id: 'p-nu-5',
    mode: 'note_update',
    item_id: 'AGENT-ALPHA',
    payload: { note_path: 'projects/beta/spec.md' },
  };
  assert.deepEqual([...resolveProposalProjects(crossProj, itemMap)].sort(), ['alpha', 'beta']);

  const filteredBeta = filterProposalsByProject(
    [projNote, agentNote, sharedNote, crossProj],
    'beta',
    itemMap
  );
  assert.deepEqual(
    filteredBeta.map((p) => p.id),
    ['p-nu-1', 'p-nu-5']
  );
});

test('FEAT-115: synthetic 5,000-node / 25,000-edge PPR probe runs well under 50ms p95', () => {
  // Deterministic LCG generator so test is reproducible and fast
  const nodeCount = 5000;
  const edgeCount = 25000;
  const nodes = Array.from({ length: nodeCount }, (_, i) => `n:${i}`);
  const edges = new Array(edgeCount);
  let seed = 1337;
  const nextRand = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed;
  };
  for (let i = 0; i < edgeCount; i += 1) {
    const u = nextRand() % nodeCount;
    let v = nextRand() % nodeCount;
    if (v === u) v = (v + 1) % nodeCount;
    edges[i] = { src_id: nodes[u], dst_id: nodes[v], rel_type: 'wikilink', weight: 1 + (i % 3) * 0.25 };
  }
  const adjacency = buildAdjacencyIndex(edges, { undirected: true });

  // Warmup (run enough iterations for V8 JIT tier-up so concurrent test workers don't stall samples 0-3)
  for (let w = 0; w < 6; w += 1) {
    runPersonalizedPageRank({ adjacency, seeds: [`n:${w}`, `n:${w + 1}`], iterations: 18, bounded: true });
  }

  const boundedSamples = [];
  for (let r = 0; r < 20; r += 1) {
    const res = runPersonalizedPageRank({
      adjacency,
      seeds: [`n:${r * 17}`, `n:${r * 17 + 1}`],
      iterations: 18,
      bounded: true,
    });
    boundedSamples.push(res.elapsedMs);
  }
  boundedSamples.sort((a, b) => a - b);
  const p95Bounded = boundedSamples[Math.floor(boundedSamples.length * 0.95) - 1];
  assert.ok(
    p95Bounded < 50,
    `Expected bounded PPR p95 < 50ms on 5k/25k graph, got ${p95Bounded.toFixed(2)}ms`
  );
});

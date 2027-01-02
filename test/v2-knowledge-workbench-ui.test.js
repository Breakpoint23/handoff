import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { renderMarkdown, slugifyHeading } from '../public/js/markdown-preview.js';
import {
  isNoteUpdateProposal,
  getApprovalCardBadge,
  renderProposalActionButtonsHtml,
  formatProposalStatusLabel,
  renderNoteUpdateProposalMetaHtml,
  renderNoteUpdateConflictBannerHtml,
} from '../public/js/modules/approvals.js';
import {
  getApprovalCardBadge as getChatApprovalCardBadge,
  getApprovalModeMeta,
  buildCompactApprovalMetaPillsHtml,
  renderCompactApprovalCardHtml,
  renderApprovalDetailModalHtml,
} from '../public/js/modules/chat-approvals-ui.js';
import {
  createKnowledgeState,
  buildObsidianUri,
  getDailyNotePath,
  buildDailyNoteTemplate,
  isReadOnlyKnowledgeZone,
  buildCloneHumanNotePath,
  parseNoteFrontmatterAndBody,
  serializeNoteFrontmatterAndBody,
  resolvePageDisplayTitle,
  stripDuplicateLeadingH1,
  toggleMarkdownTaskCheckbox,
  extractMarkdownOutline,
  isNoteStale,
  buildVaultTreeModel,
  findUnlinkedMentions,
  linkFirstUnlinkedMentionInMarkdown,
  buildQuickSwitcherCandidates,
  renderQuickSwitcherListHtml,
  shouldShowFormatToolbar,
  renderConfluenceFormatToolbarHtml,
  renderKnowledgeWorkbenchHtml,
  createKnowledgeWorkbenchController,
} from '../public/js/modules/knowledge-ui.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

// ============================================================================
// 1. Opt-In Obsidian Markdown Renderer (Zero Regression + Obsidian Features)
// ============================================================================

test('FEAT-118 renderMarkdown without obsidian option leaves #123, #6366f1, [[wikilinks]], and ![[embeds]] untouched', () => {
  const input = [
    'Fixes #123 with accent color #6366f1 and #ff00aa.',
    'Keep [[projects/handoff/arch]] and ![[_shared/INDEX]] literal in normal chat.',
    'Also keep #architecture literal in normal tickets.',
    '- [x] Checked task',
    '- [ ] Open task',
  ].join('\n');

  const html = renderMarkdown(input);
  assert.ok(html.includes('#123'), 'Normal mode must preserve #123');
  assert.ok(html.includes('#6366f1'), 'Normal mode must preserve #6366f1');
  assert.ok(html.includes('#architecture'), 'Normal mode must preserve #architecture as plain text');
  assert.equal(html.includes('md-tag-pill'), false, 'Normal mode must NOT emit #tag pills');
  assert.equal(html.includes('md-wikilink'), false, 'Normal mode must NOT emit wikilinks');
  assert.equal(html.includes('md-embed'), false, 'Normal mode must NOT emit embeds');
  assert.equal(html.includes('md-task-checkbox'), false, 'Normal mode must NOT emit interactive checkboxes');
  assert.ok(html.includes('[[projects/handoff/arch]]'));
  assert.ok(html.includes('![[_shared/INDEX]]'));
  assert.ok(html.includes('☑ Checked task'));
  assert.ok(html.includes('☐ Open task'));
});

test('FEAT-118 opt-in renderMarkdown({ obsidian }) renders wikilinks, non-numeric/non-hex #tags, callouts, checkboxes, and protects code spans', () => {
  const known = new Set(['projects/handoff/arch', 'glossary']);
  const md = [
    '---',
    'title: "Test Note"',
    'tags: [ignored-in-body]',
    '---',
    '# Architecture Overview',
    '',
    'See [[projects/handoff/arch|Arch Doc]] and [[missing-note]] plus [[glossary#Terms]].',
    'Tags: #architecture #api/v2 #dev_ops — NOT #123, NOT #6366f1, NOT #ff00aa, NOT #fff, NOT #f0f.',
    'Code protected: `[[not-a-link]] #not-a-tag ![[not-an-embed]]`',
    '',
    '> [!tip]+ Custom Tip Title',
    '> Callout body with FEAT-118.',
    '',
    '- [x] Completed item',
    '- [ ] Pending item',
  ].join('\n');

  const html = renderMarkdown(md, {
    obsidian: {
      hasNote: (target) => known.has(target.toLowerCase()),
      maxEmbedDepth: 2,
    },
  });

  // Frontmatter stripped in reading view
  assert.equal(html.includes('ignored-in-body'), false);

  // Heading slug attribute
  assert.ok(html.includes('id="md-h-architecture-overview"'));
  assert.ok(html.includes('data-heading-slug="architecture-overview"'));

  // Wikilinks: resolved vs unresolved + heading + alias
  assert.ok(
    html.includes('class="md-wikilink is-resolved" data-md-wikilink="projects/handoff/arch"') &&
      html.includes('>Arch Doc</button>')
  );
  assert.ok(
    html.includes('class="md-wikilink is-unresolved" data-md-wikilink="missing-note"')
  );
  assert.ok(
    html.includes('data-md-wikilink="glossary" data-md-wikilink-heading="Terms"')
  );

  // Non-numeric / non-hex #tag pills
  assert.ok(html.includes('class="md-tag-pill" data-md-tag="architecture"') && html.includes('>#architecture</button>'));
  assert.ok(html.includes('class="md-tag-pill" data-md-tag="api/v2"') && html.includes('>#api/v2</button>'));
  assert.ok(html.includes('class="md-tag-pill" data-md-tag="dev_ops"') && html.includes('>#dev_ops</button>'));
  assert.equal(html.includes('data-md-tag="123"'), false, 'Numeric #123 must never become a tag pill');
  assert.equal(html.includes('data-md-tag="6366f1"'), false, 'Hex #6366f1 must never become a tag pill');
  assert.equal(html.includes('data-md-tag="ff00aa"'), false, '6-digit hex #ff00aa must never become a tag pill');
  assert.equal(html.includes('data-md-tag="fff"'), false, 'Hex #fff must never become a tag pill');
  assert.equal(html.includes('data-md-tag="f0f"'), false, 'Hex #f0f must never become a tag pill');
  assert.ok(html.includes('#123'));
  assert.ok(html.includes('#6366f1'));

  // Code span protected
  assert.ok(html.includes('<code>[[not-a-link]] #not-a-tag ![[not-an-embed]]</code>'));

  // Foldable Obsidian callout reusing CALLOUT_META
  assert.ok(html.includes('<details class="md-callout md-callout-tip is-foldable" open>'));
  assert.ok(html.includes('Custom Tip Title'));
  assert.ok(html.includes('data-md-open-item="FEAT-118"'));

  // Interactive task checkboxes
  assert.ok(html.includes('class="md-task-checkbox" data-md-task-index="0" checked'));
  assert.ok(html.includes('class="md-task-checkbox" data-md-task-index="1"'));
  assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'Must never emit inline on* handlers');
});

test('FEAT-118 opt-in renderMarkdown({ obsidian }) resolves ![[embeds]], slices #heading, caps recursion at maxEmbedDepth: 2, and breaks cycles', () => {
  const notesByKey = new Map([
    [
      'level1',
      {
        path: 'projects/handoff/level1.md',
        title: 'Level 1',
        content: '# Intro\nHello from L1.\n\n## Details\nDetail body.\n\n![[level2]]',
      },
    ],
    [
      'level2',
      {
        path: 'projects/handoff/level2.md',
        title: 'Level 2',
        content: 'Hello from L2.\n\n![[level3]]',
      },
    ],
    [
      'level3',
      {
        path: 'projects/handoff/level3.md',
        title: 'Level 3',
        content: 'SHOULD_NOT_APPEAR_AT_DEPTH_3',
      },
    ],
    [
      'cycle-a',
      {
        path: 'projects/handoff/cycle-a.md',
        title: 'Cycle A',
        content: 'Inside Cycle A.\n\n![[cycle-b]]',
      },
    ],
    [
      'cycle-b',
      {
        path: 'projects/handoff/cycle-b.md',
        title: 'Cycle B',
        content: 'Inside Cycle B.\n\n![[cycle-a]]',
      },
    ],
  ]);

  const resolveEmbed = (target) => notesByKey.get(target.toLowerCase()) || null;
  const hasNote = (target) => notesByKey.has(target.toLowerCase());

  // Depth cap at 2: root (0) -> level1 (1) -> level2 (2) -> level3 blocked
  const depthHtml = renderMarkdown('![[level1]]', {
    obsidian: { resolveEmbed, hasNote, maxEmbedDepth: 2, currentPath: 'root.md' },
  });
  assert.ok(depthHtml.includes('Hello from L1.'));
  assert.ok(depthHtml.includes('Hello from L2.'));
  assert.equal(depthHtml.includes('SHOULD_NOT_APPEAR_AT_DEPTH_3'), false);
  assert.ok(depthHtml.includes('md-embed-limit'), 'Depth 3 embed must render limit placeholder');

  // Heading slice: ![[level1#Details]] only embeds Details section, not # Intro
  const headingHtml = renderMarkdown('![[level1#Details]]', {
    obsidian: { resolveEmbed, hasNote, maxEmbedDepth: 1 },
  });
  assert.ok(headingHtml.includes('Detail body.'));
  assert.equal(headingHtml.includes('Hello from L1.'), false);

  // Cycle detection: cycle-a -> cycle-b -> cycle-a
  const cycleHtml = renderMarkdown('![[cycle-a]]', {
    obsidian: { resolveEmbed, hasNote, maxEmbedDepth: 4, currentPath: 'root.md' },
  });
  assert.ok(cycleHtml.includes('Inside Cycle A.'));
  assert.ok(cycleHtml.includes('Inside Cycle B.'));
  assert.ok(cycleHtml.includes('md-embed-cycle'), 'Cyclic embed must trigger cycle guard');

  // Sibling embeds of the same note must NOT falsely trigger cycle detection
  const siblingHtml = renderMarkdown('![[level2]]\n\n![[level2]]', {
    obsidian: { resolveEmbed, hasNote, maxEmbedDepth: 2, currentPath: 'root.md' },
  });
  assert.equal(siblingHtml.includes('md-embed-cycle'), false);
  const matches = siblingHtml.match(/Hello from L2\./g) || [];
  assert.equal(matches.length, 2, 'Both sibling embeds must render cleanly');
});

// ============================================================================
// 2. mode = 'note_update' Approval Cards & 409 Conflict Feedback
// ============================================================================

test('FEAT-118 mode=note_update approval badges, meta pills, action buttons, status labels, diff preview, and 409 Conflict banner', () => {
  const prop = {
    id: 'prop-nu-1',
    mode: 'note_update',
    item_id: 'FEAT-118',
    status: 'pending',
    title: 'Update architecture doc with knowledge workbench',
    summary: 'Documents the 3-pane Obsidian Knowledge workbench.',
    author: 'agent:agy',
    payload: {
      note_path: 'projects/handoff/architecture.md',
      expected_rev_sha: 'abcdef1234567890abcdef1234567890',
      diff_summary: 'Added 3-pane workbench section',
      patch: [
        '--- a/projects/handoff/architecture.md',
        '+++ b/projects/handoff/architecture.md',
        '@@ -1,2 +1,4 @@',
        ' # Architecture',
        '-Old section',
        '+New 3-pane Knowledge Workbench',
        '+Properties Editor',
      ].join('\n'),
    },
  };

  assert.equal(isNoteUpdateProposal(prop), true);

  // Badge parity across approvals.js & chat-approvals-ui.js
  const badge = getApprovalCardBadge(prop);
  assert.deepEqual(getChatApprovalCardBadge(prop), badge);
  assert.deepEqual(getApprovalModeMeta(prop), badge);
  assert.equal(badge.key, 'note_update');
  assert.equal(badge.label, 'Note Update');
  assert.equal(badge.pillClass, 'is-note-update');
  assert.equal(badge.isBlocker, false);

  // Action buttons
  const btnsHtml = renderProposalActionButtonsHtml(prop, { sizeClass: 'btn-sm' });
  assert.ok(btnsHtml.includes('Apply Note Update'));
  assert.ok(btnsHtml.includes('data-approve="prop-nu-1"'));
  assert.ok(btnsHtml.includes('data-approve-kind="note_update"'));
  assert.ok(btnsHtml.includes('data-open-knowledge-note="projects/handoff/architecture.md"'));
  assert.ok(btnsHtml.includes('Dismiss'));

  // Compact meta pills
  const pillsHtml = buildCompactApprovalMetaPillsHtml(prop);
  assert.ok(pillsHtml.includes('projects/handoff/architecture.md'));
  assert.ok(pillsHtml.includes('base:abcdef12'));
  assert.ok(pillsHtml.includes('+2 -1'));

  // Compact chat card
  const compactHtml = renderCompactApprovalCardHtml(prop);
  assert.ok(compactHtml.includes('is-note-update-proposal'));
  assert.ok(compactHtml.includes('Apply Note Update'));
  assert.ok(compactHtml.includes('data-note-update-conflict="prop-nu-1"'));

  // Detail modal includes unified diff preview & note_path
  const detail = renderApprovalDetailModalHtml({ prop });
  assert.ok(detail.bodyHtml.includes('projects/handoff/architecture.md'));
  assert.ok(detail.bodyHtml.includes('note-update-diff-preview'));
  assert.ok(detail.bodyHtml.includes('New 3-pane Knowledge Workbench'));
  assert.ok(detail.footerHtml.includes('Apply Note Update'));

  // 409 Conflict drift banner
  const conflictBanner = renderNoteUpdateConflictBannerHtml({
    message: 'Revision drifted on disk',
    note_path: 'projects/handoff/architecture.md',
    expected_rev_sha: 'abcdef123456',
    current_rev_sha: '999999888888',
  });
  assert.ok(conflictBanner.includes('409 Conflict'));
  assert.ok(conflictBanner.includes('abcdef123456'));
  assert.ok(conflictBanner.includes('999999888888'));
  assert.ok(conflictBanner.includes('Inspect Latest Note'));

  // Meta renderer with conflictError injects banner immediately
  const metaWithConflict = renderNoteUpdateProposalMetaHtml(prop, {
    conflictError: {
      note_path: 'projects/handoff/architecture.md',
      expected_rev_sha: 'abcdef12',
      current_rev_sha: 'fedcba98',
      message: 'Drifted',
    },
  });
  assert.ok(metaWithConflict.includes('409 Conflict'));

  // Resolved status label
  const resolvedLabel = formatProposalStatusLabel({
    mode: 'note_update',
    status: 'approved',
    payload: {
      resolution: {
        outcome: 'note_updated',
        note_path: 'projects/handoff/architecture.md',
      },
    },
  });
  assert.equal(resolvedLabel, 'approved · updated projects/handoff/architecture.md');
});

test('FEAT-118 server HTTP 409 Conflict returns structured note_path, expected_rev_sha, and current_rev_sha on drifted note_update approval', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ slug: 'handoff', name: 'Handoff', color: '#6366f1' });
  const initial = await store.indexKnowledgeNote({
    path: 'projects/handoff/guide.md',
    content: '# Guide\nVersion 1\n',
  });
  const propRes = await store.createProposal({
    mode: 'note_update',
    title: 'Update guide',
    summary: 'Update to v2',
    payload: {
      note_path: 'projects/handoff/guide.md',
      expected_rev_sha: initial.note.rev_sha,
      content: '# Guide\nVersion 2 from agent\n',
    },
  });

  // Human concurrently edits the note before approving -> rev_sha drifts
  const drifted = await store.indexKnowledgeNote({
    path: 'projects/handoff/guide.md',
    content: '# Guide\nVersion 2 from human\n',
  });

  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: '',
  });
  try {
    const res = await fetch(`${baseUrl}/api/proposals/${propRes.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.code, 'NOTE_REV_SHA_CONFLICT');
    assert.equal(body.note_path, 'projects/handoff/guide.md');
    assert.equal(body.expected_rev_sha, initial.note.rev_sha);
    assert.equal(body.current_rev_sha, drifted.note.rev_sha);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ============================================================================
// 3. 3-Pane Obsidian Knowledge Workbench Pure Helpers & Controller
// ============================================================================

test('FEAT-118 Knowledge pure helpers: Obsidian URI encoding, Daily Note, Frontmatter Properties, Outline, Task toggle, Clone path', () => {
  // Strictly encodeURIComponent-safe Obsidian URI
  const uri = buildObsidianUri({
    vaultName: 'My Vault & Notes #1',
    notePath: 'projects/handoff/API & Auth #2?.md',
  });
  assert.equal(
    uri,
    'obsidian://open?vault=My%20Vault%20%26%20Notes%20%231&file=projects%2Fhandoff%2FAPI%20%26%20Auth%20%232%3F.md'
  );
  assert.equal(buildObsidianUri({ vaultName: 'v', notePath: '' }), '');

  // Daily Note path & template
  const d = new Date(2027, 0, 5); // Jan 5, 2027 local
  assert.equal(getDailyNotePath(d), '_daily/2027-01-05.md');
  const dailyTpl = buildDailyNoteTemplate('2027-01-05');
  assert.ok(dailyTpl.includes('type: daily'));
  assert.ok(dailyTpl.includes('# 2027-01-05'));

  // Read-only zone detection & Clone to Human Note path
  assert.equal(isReadOnlyKnowledgeZone('agent'), true);
  assert.equal(isReadOnlyKnowledgeZone('handoff'), true);
  assert.equal(isReadOnlyKnowledgeZone('_agent/handoff/overview.md'), true);
  assert.equal(isReadOnlyKnowledgeZone('_handoff/handoff/FEAT-118.md'), true);
  assert.equal(isReadOnlyKnowledgeZone('projects/handoff/overview.md'), false);
  assert.equal(isReadOnlyKnowledgeZone('_daily/2027-01-05.md'), false);

  assert.equal(
    buildCloneHumanNotePath('_agent/handoff/overview.md', []),
    'projects/handoff/overview.md'
  );
  assert.equal(
    buildCloneHumanNotePath('_agent/handoff/overview.md', ['projects/handoff/overview.md']),
    'projects/handoff/overview-copy.md'
  );
  assert.equal(
    buildCloneHumanNotePath('_handoff/handoff/FEAT-118.md', []),
    'projects/handoff/FEAT-118.md'
  );

  // Frontmatter Properties parse & serialize (preserving unknown keys & blocking __proto__)
  const rawNote = [
    '---',
    'title: "Knowledge Graph"',
    'type: spec',
    'status: active',
    'project: handoff',
    'tags: [obsidian, graph]',
    'items:',
    '  - FEAT-115',
    '  - FEAT-118',
    'code_paths: [src/routes/knowledge.js]',
    'supersedes: [_shared/old-spec.md]',
    'custom_owner: alice',
    '__proto__: polluted',
    '---',
    '# Heading One',
    '',
    '- [ ] First task',
    '- [x] Second task',
    '',
    '```markdown',
    '# Not a heading',
    '- [ ] Not a real task',
    '```',
    '',
    '## Sub Section',
  ].join('\n');

  const parsed = parseNoteFrontmatterAndBody(rawNote);
  assert.equal(parsed.hasFrontmatter, true);
  assert.equal(parsed.frontmatter.type, 'spec');
  assert.equal(parsed.frontmatter.status, 'active');
  assert.equal(parsed.frontmatter.project, 'handoff');
  assert.deepEqual(parsed.frontmatter.tags, ['obsidian', 'graph']);
  assert.deepEqual(parsed.frontmatter.items, ['FEAT-115', 'FEAT-118']);
  assert.deepEqual(parsed.frontmatter.code_paths, ['src/routes/knowledge.js']);
  assert.deepEqual(parsed.frontmatter.supersedes, ['_shared/old-spec.md']);
  assert.equal(parsed.frontmatter.custom_owner, 'alice');
  assert.equal(Object.hasOwn(parsed.frontmatter, '__proto__'), false);

  const reserialized = serializeNoteFrontmatterAndBody(
    { ...parsed.frontmatter, tags: [...parsed.frontmatter.tags, 'ui'] },
    parsed.body
  );
  const reparsed = parseNoteFrontmatterAndBody(reserialized);
  assert.deepEqual(reparsed.frontmatter.tags, ['obsidian', 'graph', 'ui']);
  assert.equal(reparsed.frontmatter.custom_owner, 'alice');

  // Task checkbox toggle skips fenced code blocks
  const toggled = toggleMarkdownTaskCheckbox(rawNote, 0, true);
  assert.ok(toggled.includes('- [x] First task'));
  assert.ok(toggled.includes('- [ ] Not a real task'), 'Fenced code block task must stay untouched');

  // Document Outline skips frontmatter & fenced code blocks and matches slugifyHeading
  const outline = extractMarkdownOutline(rawNote);
  assert.deepEqual(
    outline.map((h) => ({ level: h.level, text: h.text, slug: h.slug })),
    [
      { level: 1, text: 'Heading One', slug: slugifyHeading('Heading One') },
      { level: 2, text: 'Sub Section', slug: slugifyHeading('Sub Section') },
    ]
  );
});

test('FEAT-118 Vault Tree, Stale Filter, Tag Explorer, .base/.canvas list, Unlinked Mentions & Quick Switcher', () => {
  const syncState = { repo_head_shas: { handoff: 'aaaa1111bbbb2222' } };
  const notes = [
    {
      path: '_daily/2027-01-02.md',
      zone: 'daily',
      project: '',
      title: '2027-01-02',
      frontmatter: { tags: ['daily'] },
      body: '# 2027-01-02\nDiscussed Knowledge Workbench architecture today.',
    },
    {
      path: '_shared/INDEX.md',
      zone: 'shared',
      project: '',
      title: 'Workspace Index',
      frontmatter: { tags: ['index'] },
      body: '# Workspace Index\nLinks to [[projects/handoff/workbench]].',
    },
    {
      path: 'projects/handoff/workbench.md',
      zone: 'project',
      project: 'handoff',
      title: 'Knowledge Workbench',
      frontmatter: { tags: ['obsidian', 'ui'], status: 'active' },
      last_verified_commit: 'deadbeef00001111',
      body: '# Knowledge Workbench\nBody with #frontend tag.',
    },
    {
      path: 'projects/handoff/roadmap.base',
      zone: 'project',
      project: 'handoff',
      title: 'roadmap.base',
      frontmatter: {},
      body: 'views: []',
    },
    {
      path: 'projects/handoff/arch.canvas',
      zone: 'project',
      project: 'handoff',
      title: 'arch.canvas',
      frontmatter: {},
      body: '{"nodes":[],"edges":[]}',
    },
    {
      path: '_agent/handoff/ARCHITECTURE.md',
      zone: 'agent',
      project: 'handoff',
      title: 'Agent Architecture',
      frontmatter: { status: 'stale' },
      body: '# Agent Architecture',
    },
    {
      path: '_handoff/handoff/FEAT-118.md',
      zone: 'handoff',
      project: 'handoff',
      title: 'FEAT-118',
      frontmatter: {},
      body: '# FEAT-118',
    },
    {
      path: 'projects/other-repo/notes.md',
      zone: 'project',
      project: 'other-repo',
      title: 'Other Repo',
      frontmatter: {},
      body: '# Other',
    },
  ];

  // Stale detection (commit drift + explicit status: stale)
  assert.equal(isNoteStale(notes[2], syncState).stale, true);
  assert.equal(isNoteStale(notes[5], syncState).stale, true);
  assert.equal(isNoteStale(notes[1], syncState).stale, false);

  // Scoped to 'handoff' excludes 'other-repo' while keeping _daily and _shared
  const tree = buildVaultTreeModel(notes, { activeProject: 'handoff', syncState });
  assert.equal(tree.totalCount, 7);
  assert.equal(tree.staleCount, 2);
  assert.deepEqual(
    tree.zones.map((z) => z.id),
    ['daily', 'shared', 'project', 'agent', 'handoff']
  );
  assert.deepEqual(
    tree.specialFiles.map((f) => f.name),
    ['arch.canvas', 'roadmap.base']
  );
  assert.ok(tree.tags.some((t) => t.tag === 'obsidian' && t.count === 1));
  assert.ok(tree.tags.some((t) => t.tag === 'frontend' && t.count === 1));

  // Stale-only filter
  const staleTree = buildVaultTreeModel(notes, {
    activeProject: 'handoff',
    staleOnly: true,
    syncState,
  });
  assert.equal(staleTree.visibleCount, 2);

  // Unlinked mentions: _daily/2027-01-02.md mentions "Knowledge Workbench" unlinked, while _shared/INDEX.md is linked
  const unlinked = findUnlinkedMentions(notes[2], notes, [
    { src_id: 'note:_shared/INDEX.md', dst_id: 'note:projects/handoff/workbench.md', rel_type: 'wikilink' },
  ]);
  assert.equal(unlinked.length, 1);
  assert.equal(unlinked[0].path, '_daily/2027-01-02.md');

  // Quick Switcher fuzzy ranking across notes + items + code
  const candidates = buildQuickSwitcherCandidates({
    query: 'work',
    notes,
    items: [
      { id: 'FEAT-118', title: 'Knowledge Workbench UI', project: 'handoff', type: 'feature', status: 'todo' },
      { id: 'AGENT-HANDOFF', title: 'Handoff Agent', project: 'handoff', type: 'agent', status: 'in_progress' },
    ],
    codeNodes: [{ id: 'code:handoff:public/js/modules/knowledge-ui.js', path: 'public/js/modules/knowledge-ui.js', title: 'knowledge-ui.js', project: 'handoff' }],
    activeProject: 'handoff',
  });
  assert.ok(candidates.some((c) => c.kind === 'note' && c.id === 'projects/handoff/workbench.md'));
  assert.ok(candidates.some((c) => c.kind === 'item' && c.id === 'FEAT-118'));
  assert.equal(candidates.some((c) => c.id === 'AGENT-HANDOFF'), false, 'System agent channels excluded');

  const swHtml = renderQuickSwitcherListHtml(candidates, 0);
  assert.ok(swHtml.includes('data-kn-switch-kind='));
  assert.equal(/\son[a-z]+\s*=/i.test(swHtml), false);
});

test('FEAT-118 renderKnowledgeWorkbenchHtml covers empty-state init, read-only _agent/_handoff banners, 412 conflict banner, and strict CSP/XSS safety', () => {
  // 1. Uninitialized vault empty state -> 1-click Initialize Unified Vault Layout
  const emptyState = createKnowledgeState();
  emptyState.status = { settings: { initialized: false }, syncState: null, stats: {} };
  const emptyHtml = renderKnowledgeWorkbenchHtml(emptyState);
  assert.ok(emptyHtml.includes('Initialize Unified Vault Layout'));
  assert.ok(emptyHtml.includes('data-kn-action="init-vault"'));

  // 2. Active read-only _agent/ note with XSS title + 412 conflict banner
  const xss = '"><script>alert(1)</script>';
  const activeState = createKnowledgeState();
  activeState.status = {
    settings: { initialized: true, vaultName: 'Work Vault' },
    syncState: { repo_head_shas: { handoff: 'head1234' } },
    stats: {},
  };
  activeState.activeNote = {
    path: '_agent/handoff/overview.md',
    zone: 'agent',
    project: 'handoff',
    title: `Overview ${xss}`,
    rev_sha: 'oldsha123456',
    body: '---\ntype: architecture\nstatus: active\nproject: handoff\ntags: [wiki]\n---\n# Title\nBody text',
  };
  activeState.notes = [activeState.activeNote];
  activeState.selectedPath = activeState.activeNote.path;
  activeState.draftContent = activeState.activeNote.body;
  activeState.conflict412 = {
    notePath: '_agent/handoff/overview.md',
    expectedRevSha: 'oldsha123456',
    currentRevSha: 'newsha987654',
    message: 'Stale write rejected',
  };

  const fullHtml = renderKnowledgeWorkbenchHtml(activeState, {
    projects: [{ slug: 'handoff', name: 'Handoff' }],
    activeProject: 'handoff',
  });
  assert.ok(fullHtml.includes('Clone to Human Note'));
  assert.ok(fullHtml.includes('412 Precondition Failed'));
  assert.ok(fullHtml.includes('oldsha123456'));
  assert.ok(fullHtml.includes('newsha987654'));
  assert.ok(
    fullHtml.includes('obsidian://open?vault=Work%20Vault&amp;file=_agent%2Fhandoff%2Foverview.md')
  );
  assert.equal(fullHtml.includes('<script>alert(1)</script>'), false, 'XSS must be strictly escaped');
  assert.equal(/\son[a-z]+\s*=/i.test(fullHtml), false, 'Must have zero inline on* event handlers');
});

test('FEAT-118 controller enforces If-Match on save, surfaces 412 conflict preserving local draft, and supports Daily Note creation', async () => {
  const savedCalls = [];
  const createdCalls = [];
  const toasts = [];
  let should412 = true;

  const mockApi = {
    async getKnowledgeStatus() {
      return { settings: { initialized: true, vaultName: 'test-vault' }, syncState: {}, stats: {} };
    },
    async listKnowledgeNotes() {
      return {
        notes: [
          {
            path: 'projects/handoff/spec.md',
            zone: 'project',
            project: 'handoff',
            title: 'Spec',
            rev_sha: 'rev-111',
            frontmatter: {},
            body: '# Spec\nOriginal',
          },
        ],
      };
    },
    async getKnowledgeNote(notePath) {
      return {
        note: {
          path: notePath,
          zone: notePath.startsWith('_daily/') ? 'daily' : 'project',
          project: notePath.startsWith('_daily/') ? '' : 'handoff',
          title: 'Spec',
          rev_sha: 'rev-111',
          frontmatter: {},
          body: '# Spec\nOriginal',
        },
        inboundEdges: [],
        outboundEdges: [],
      };
    },
    async saveKnowledgeNote(notePath, data, opts) {
      savedCalls.push({ notePath, data, opts });
      if (should412) {
        const err = new Error('If-Match mismatch');
        err.status = 412;
        err.code = 'PRECONDITION_FAILED';
        err.current_rev_sha = 'rev-222';
        throw err;
      }
      return {
        note: {
          path: notePath,
          zone: 'project',
          project: 'handoff',
          title: 'Spec',
          rev_sha: 'rev-333',
          frontmatter: {},
          body: data.content,
        },
      };
    },
    async createKnowledgeNote(data, opts) {
      createdCalls.push({ data, opts });
      return {
        note: {
          path: data.path,
          zone: 'daily',
          project: '',
          title: data.path,
          rev_sha: 'rev-daily',
          frontmatter: { type: 'daily' },
          body: data.content,
        },
      };
    },
  };

  const state = {
    view: 'knowledge',
    project: 'handoff',
    projects: [{ slug: 'handoff', name: 'Handoff' }],
    items: [],
    knowledge: createKnowledgeState(),
  };

  const controller = createKnowledgeWorkbenchController({
    api: mockApi,
    getState: () => state,
    getContainer: () => null,
    showToast: (msg, kind) => toasts.push({ msg, kind }),
  });

  await controller.refreshView();
  assert.equal(state.knowledge.selectedPath, 'projects/handoff/spec.md');

  // Simulate user editing draft and saving -> sends If-Match and hits 412 Conflict
  state.knowledge.draftContent = '# Spec\nMy unsaved local edits';
  state.knowledge.dirty = true;
  await controller.saveActiveNote();

  assert.equal(savedCalls.length, 1);
  assert.equal(savedCalls[0].opts.ifMatch, '"rev-111"');
  assert.ok(state.knowledge.conflict412, '412 must populate conflict412 banner state');
  assert.equal(state.knowledge.conflict412.currentRevSha, 'rev-222');
  assert.equal(
    state.knowledge.draftContent,
    '# Spec\nMy unsaved local edits',
    '412 conflict must preserve user draft'
  );

  // Overwrite retry using server current_rev_sha succeeds and clears conflict412
  should412 = false;
  await controller.saveActiveNote({ overwriteRevSha: state.knowledge.conflict412.currentRevSha });
  assert.equal(savedCalls.length, 2);
  assert.equal(savedCalls[1].opts.ifMatch, '"rev-222"');
  assert.equal(state.knowledge.conflict412, null);
  assert.equal(state.knowledge.dirty, false);
  assert.equal(state.knowledge.activeNote.rev_sha, 'rev-333');

  // 1-click + Daily Note creation
  await controller.openOrCreateDailyNote();
  assert.equal(createdCalls.length, 1);
  assert.match(createdCalls[0].data.path, /^_daily\/\d{4}-\d{2}-\d{2}\.md$/);
  assert.equal(createdCalls[0].opts.ifNoneMatch, '*');

  // Static CSP check across all FEAT-118 touched frontend files
  for (const rel of [
    'public/index.html',
    'public/js/markdown-preview.js',
    'public/js/modules/approvals.js',
    'public/js/modules/chat-approvals-ui.js',
    'public/js/modules/knowledge-ui.js',
  ]) {
    const src = fs.readFileSync(path.resolve(rel), 'utf8');
    assert.equal(
      /<[^>]*\son[a-z]+\s*=\s*['"]/i.test(src),
      false,
      `${rel} must have zero inline HTML on* handlers`
    );
  }
  assert.ok(toasts.some((t) => t.kind === 'error' && t.msg.includes('412')));
  assert.ok(toasts.some((t) => t.kind === 'success'));
});

test('FEAT-118 review regressions: embedded checkboxes read-only, safe mention linking, cold deep-link hydration, dirty SSE preservation & clean 960px breakpoint handler', async () => {
  // 1. Embedded ![[note]] checkboxes are forced disabled and omit data-md-task-index while parent checkboxes stay interactive
  const embedMap = new Map([
    ['child', { path: 'projects/handoff/child.md', title: 'Child', content: '- [ ] Embedded task\n- [x] Embedded done' }],
  ]);
  const parentHtml = renderMarkdown('- [ ] Parent task 0\n\n![[child]]\n\n- [ ] Parent task 1', {
    obsidian: {
      resolveEmbed: (t) => embedMap.get(t.toLowerCase()) || null,
      hasNote: (t) => embedMap.has(t.toLowerCase()),
      maxEmbedDepth: 2,
      readOnly: false,
    },
  });
  assert.ok(parentHtml.includes('data-md-task-index="0"'));
  assert.ok(parentHtml.includes('data-md-task-index="1"'));
  assert.equal(parentHtml.includes('data-md-task-index="2"'), false, 'Embedded tasks must not receive parent task indices');
  const embedBodyMatch = parentHtml.match(/<div class="md-embed-body">([\s\S]*?)<\/div>/);
  assert.ok(embedBodyMatch, 'Expected embedded body');
  assert.ok(embedBodyMatch[1].includes('disabled'), 'Embedded checkboxes must be disabled');
  assert.equal(embedBodyMatch[1].includes('data-md-task-index='), false, 'Embedded checkboxes must omit data-md-task-index');

  // 2. linkFirstUnlinkedMentionInMarkdown preserves raw YAML frontmatter, fenced code, inline code & existing wikilinks
  const rawDoc = [
    '---',
    'title: "Architecture Guide"',
    'tags: [Architecture]',
    '---',
    'Already linked [[other/doc|Architecture]] and inline `Architecture`.',
    '```js',
    '// Architecture inside fenced code',
    '```',
    'Plain prose mentions Architecture here and Architecture again.',
  ].join('\n');
  const linkedDoc = linkFirstUnlinkedMentionInMarkdown(
    rawDoc,
    'Architecture',
    'projects/handoff/architecture'
  );
  assert.ok(linkedDoc.startsWith('---\ntitle: "Architecture Guide"\ntags: [Architecture]\n---\n'));
  assert.ok(linkedDoc.includes('Already linked [[other/doc|Architecture]] and inline `Architecture`.'));
  assert.ok(linkedDoc.includes('// Architecture inside fenced code'));
  assert.ok(
    linkedDoc.includes(
      'Plain prose mentions [[projects/handoff/architecture|Architecture]] here and Architecture again.'
    )
  );

  // Also ensure frontmatter/code-only doc is returned untouched
  const protectedOnly = '---\ntitle: Architecture\n---\n`Architecture` and [[x|Architecture]]';
  assert.equal(
    linkFirstUnlinkedMentionInMarkdown(protectedOnly, 'Architecture', 'projects/handoff/architecture'),
    protectedOnly
  );

  // 3. Cold deep-link openNote(..., { switchView: true }) hydrates vault status + notes list when !kn.status
  let statusCalls = 0;
  let listCalls = 0;
  let containerWrites = 0;
  const fakeContainer = {
    _html: '',
    get innerHTML() {
      return this._html;
    },
    set innerHTML(val) {
      containerWrites += 1;
      this._html = val;
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
    contains() {
      return false;
    },
  };
  const coldState = {
    view: 'proposals',
    project: 'handoff',
    projects: [{ slug: 'handoff', name: 'Handoff' }],
    items: [],
    knowledge: createKnowledgeState(),
  };
  const coldController = createKnowledgeWorkbenchController({
    api: {
      async getKnowledgeStatus() {
        statusCalls += 1;
        return { settings: { initialized: true, vaultName: 'ProdVault' }, syncState: {}, stats: {} };
      },
      async listKnowledgeNotes() {
        listCalls += 1;
        return {
          notes: [
            { path: 'projects/handoff/arch.md', zone: 'project', project: 'handoff', title: 'Arch', rev_sha: 'sha1', body: '# Arch' },
            { path: '_shared/INDEX.md', zone: 'shared', project: '', title: 'Index', rev_sha: 'sha2', body: '# Index' },
          ],
        };
      },
      async getKnowledgeNote(p) {
        return {
          note: { path: p, zone: 'project', project: 'handoff', title: 'Arch', rev_sha: 'sha1', body: '# Arch\nSee [[_shared/INDEX]].' },
          inboundEdges: [],
          outboundEdges: [],
        };
      },
    },
    getState: () => coldState,
    getContainer: () => fakeContainer,
    onSwitchToKnowledge: () => {
      coldState.view = 'knowledge';
    },
  });

  await coldController.openNote('projects/handoff/arch.md', { switchView: true });
  assert.equal(coldState.view, 'knowledge');
  assert.equal(statusCalls, 1, 'Cold deep-link must hydrate vault status');
  assert.equal(listCalls, 1, 'Cold deep-link must hydrate notes list');
  assert.equal(coldState.knowledge.notes.length, 2);
  assert.ok(fakeContainer._html.includes('obsidian://open?vault=ProdVault&amp;file=projects%2Fhandoff%2Farch.md'));
  assert.ok(fakeContainer._html.includes('class="md-wikilink is-resolved" data-md-wikilink="_shared/INDEX"'));

  // 4. Silent SSE refresh while kn.dirty === true must NOT replace container.innerHTML
  const writesBeforeDirtyRefresh = containerWrites;
  coldState.knowledge.dirty = true;
  await coldController.refreshView({ silent: true });
  assert.equal(
    containerWrites,
    writesBeforeDirtyRefresh,
    'Silent refresh must not clobber active editor DOM while dirty'
  );

  // 5. app.js onCompactBreakpointChange must not contain stray renderTopbar titleEl/countEl block
  const appSrc = fs.readFileSync(path.resolve('public/js/app.js'), 'utf8');
  const bpStart = appSrc.indexOf('const onCompactBreakpointChange = () => {');
  const bpEnd = appSrc.indexOf('if (typeof compactMql.addEventListener', bpStart);
  assert.ok(bpStart > 0 && bpEnd > bpStart, 'Expected onCompactBreakpointChange in app.js');
  const bpBody = appSrc.slice(bpStart, bpEnd);
  assert.equal(bpBody.includes('titleEl'), false, 'onCompactBreakpointChange must not reference out-of-scope titleEl');
  assert.equal(bpBody.includes('countEl'), false, 'onCompactBreakpointChange must not reference out-of-scope countEl');
});

// ============================================================================
// 4. FEAT-121: Confluence 2-Pane Page Workbench, H1 Deduplication, Edit/Done,
//    Inspector Gating & CSS Contract
// ============================================================================

test('FEAT-121 default 2-pane Confluence layout, deduplicated H1, 1-line metadata strip, Edit/Save/Done + 412 preservation, and Inspector local-graph gating', async () => {
  // 1. Default state invariants
  const kn = createKnowledgeState();
  assert.equal(kn.inspectorOpen, false);
  assert.equal(kn.propertiesCollapsed, true);
  assert.equal(kn.viewMode, 'reading');
  assert.equal(kn.agentViewsOpen, false);

  // 2. Single deduplicated H1 helper
  assert.equal(
    resolvePageDisplayTitle({ path: 'projects/handoff/auth.md', title: 'auth' }, { title: 'Auth Architecture' }, '# Auth Architecture\nBody'),
    'Auth Architecture'
  );
  assert.equal(
    stripDuplicateLeadingH1('# Auth Architecture\n\nBody paragraph.', 'Auth Architecture'),
    'Body paragraph.'
  );
  assert.equal(
    stripDuplicateLeadingH1('# Different Heading\n\nBody paragraph.', 'Auth Architecture'),
    '# Different Heading\n\nBody paragraph.'
  );

  // 3. Rendered Reading View: 2-pane default omits right inspector, 1-line metadata strip, single deduplicated H1, centered 760px canvas
  kn.status = { settings: { initialized: true, vaultName: 'WorkVault' }, syncState: {}, stats: {} };
  kn.activeNote = {
    path: 'projects/handoff/arch/auth.md',
    zone: 'project',
    project: 'handoff',
    title: 'Auth Architecture',
    rev_sha: 'sha-auth-1',
    body: '---\ntitle: "Auth Architecture"\ntype: architecture\nstatus: active\ntags: [auth, security]\n---\n# Auth Architecture\n\nSession flow details.',
  };
  kn.notes = [kn.activeNote];
  kn.selectedPath = kn.activeNote.path;
  kn.draftContent = kn.activeNote.body;
  kn.inboundEdges = [{ src_id: 'note:_shared/INDEX.md', dst_id: 'note:projects/handoff/arch/auth.md', rel_type: 'wikilink' }];

  const readingHtml = renderKnowledgeWorkbenchHtml(kn, {
    projects: [{ slug: 'handoff', name: 'Handoff' }],
    activeProject: 'handoff',
  });
  assert.equal(readingHtml.includes('is-inspector-open'), false);
  assert.equal(readingHtml.includes('data-knowledge-inspector-host="1"'), false, 'Right inspector DOM must be omitted while closed');
  assert.ok(readingHtml.includes('Inspector (1)'));
  assert.ok(readingHtml.includes('data-kn-page-canvas="1"'));
  assert.ok(readingHtml.includes('data-kn-meta-strip="1"'));
  assert.equal(readingHtml.includes('data-kn-properties-drawer="1"'), false, 'Properties drawer must be collapsed by default');
  assert.ok(readingHtml.includes('class="kn-meta-chip is-type">architecture</span>'));
  assert.ok(readingHtml.includes('class="kn-meta-chip is-status is-status-active">active</span>'));
  assert.ok(readingHtml.includes('data-kn-filter-tag="auth"'));
  assert.ok(readingHtml.includes('data-kn-action="enter-edit"'));
  assert.equal(readingHtml.includes('data-kn-action="save-note"'), false, 'Clean Reading View omits Save button');
  assert.ok(readingHtml.includes('data-kn-action="copy-path"'));
  assert.ok(readingHtml.includes('data-kn-action="delete-note"'));
  // Dirty Reading View (e.g., task toggle or Properties edit) exposes Save alongside Edit
  kn.dirty = true;
  const dirtyReadingHtml = renderKnowledgeWorkbenchHtml(kn, {
    projects: [{ slug: 'handoff', name: 'Handoff' }],
    activeProject: 'handoff',
  });
  assert.ok(dirtyReadingHtml.includes('data-kn-action="save-note"'), 'Dirty Reading View must render Save button');
  assert.ok(dirtyReadingHtml.includes('data-kn-action="enter-edit"'));
  kn.dirty = false;
  // Single deduplicated H1 (no second <h1> inside reading view)
  const h1Matches = readingHtml.match(/<h1[\s>]/g) || [];
  assert.equal(h1Matches.length, 1, 'Reading view must deduplicate matching leading # H1');
  assert.ok(readingHtml.includes('Session flow details.'));

  // 4. Controller lifecycle: Edit -> Live Preview (human .md) vs Source (.base), Done saves or stays in Edit on 412, and local graph strictly gated on inspectorOpen
  const graphMountCalls = [];
  const queryCalls = [];
  let failWith412 = true;
  const localGraphHostStub = { tagName: 'DIV' };

  const state = {
    view: 'knowledge',
    project: 'handoff',
    projects: [{ slug: 'handoff', name: 'Handoff' }],
    items: [],
    knowledge: createKnowledgeState(),
  };
  state.knowledge.status = { settings: { initialized: true }, syncState: {}, stats: {} };
  state.knowledge.inspectorTab = 'graph'; // Even when inspectorTab is 'graph', inspectorOpen=false must block mount & query!

  const fakeContainer = {
    _html: '',
    get innerHTML() {
      return this._html;
    },
    set innerHTML(v) {
      this._html = v;
    },
    querySelector(sel) {
      if (sel === '[data-knowledge-local-graph]' && this._html.includes('data-knowledge-local-graph="1"')) {
        return localGraphHostStub;
      }
      return null;
    },
    querySelectorAll() {
      return [];
    },
    contains() {
      return false;
    },
  };

  const ctrl = createKnowledgeWorkbenchController({
    api: {
      async getKnowledgeNote(p) {
        return {
          note: {
            path: p,
            zone: p.startsWith('_agent/') ? 'agent' : p.startsWith('_handoff/') ? 'handoff' : 'project',
            project: 'handoff',
            title: p.endsWith('.base') ? 'roadmap.base' : 'Auth Architecture',
            rev_sha: 'sha-1',
            body: p.endsWith('.base') ? 'views: []' : '# Auth Architecture\nBody',
          },
          inboundEdges: [],
          outboundEdges: [],
        };
      },
      async saveKnowledgeNote(notePath, data) {
        if (failWith412) {
          const err = new Error('If-Match mismatch');
          err.status = 412;
          err.code = 'PRECONDITION_FAILED';
          err.current_rev_sha = 'sha-2';
          throw err;
        }
        return {
          note: {
            path: notePath,
            zone: 'project',
            project: 'handoff',
            title: 'Auth Architecture',
            rev_sha: 'sha-3',
            body: data.content,
          },
        };
      },
      async queryKnowledge(params) {
        queryCalls.push(params);
        return { nodes: [{ id: params.seedIds, kind: 'note', title: 'Auth' }], edges: [] };
      },
    },
    getState: () => state,
    getContainer: () => fakeContainer,
    preloadEditor: async () => ({}),
    mountEditor: async () => ({ backend: 'codemirror', destroy: () => {} }),
    mountGraph: (host, opts) => {
      graphMountCalls.push({ host, opts });
      return { update: () => {}, destroy: () => {} };
    },
  });

  // Open human Markdown note with inspectorOpen: false -> zero local graph mounts or queries
  await ctrl.openNote('projects/handoff/arch/auth.md');
  assert.equal(graphMountCalls.length, 0, 'mountGraphExplorer must NOT be called while inspectorOpen is false');
  assert.equal(queryCalls.length, 0, 'Local graph query must NOT fire while inspectorOpen is false');

  // Open Inspector -> mounts Local Graph cleanly
  state.knowledge.inspectorOpen = true;
  ctrl.render();
  assert.equal(graphMountCalls.length, 1, 'mountGraphExplorer must mount once inspectorOpen is true');

  // Enter Edit on human Markdown -> Live Preview
  ctrl.enterEditMode();
  assert.equal(state.knowledge.viewMode, 'live');

  // Dirty edit + Done hitting 412 Conflict -> stays in Edit mode with local draft preserved!
  state.knowledge.draftContent = '# Auth Architecture\nUnsaved conflict edit';
  state.knowledge.dirty = true;
  const doneConflict = await ctrl.finishEditing();
  assert.equal(doneConflict, false);
  assert.equal(state.knowledge.viewMode, 'live', 'Done must stay in Edit mode on 412 Conflict');
  assert.ok(state.knowledge.conflict412);
  assert.equal(state.knowledge.draftContent, '# Auth Architecture\nUnsaved conflict edit');

  // Once 412 resolves, Done saves cleanly and returns to Reading View
  failWith412 = false;
  const doneOk = await ctrl.finishEditing();
  assert.equal(doneOk, true);
  assert.equal(state.knowledge.viewMode, 'reading');
  assert.equal(state.knowledge.dirty, false);

  // Dirty Reading View mutation (e.g. checkbox toggle / Properties edit) surfaces Save, preserves draft on 412, and saves cleanly
  state.knowledge.viewMode = 'reading';
  state.knowledge.draftContent = '# Auth Architecture\n- [x] Toggled in Reading View';
  state.knowledge.dirty = true;
  ctrl.render();
  assert.ok(fakeContainer._html.includes('data-kn-action="save-note"'), 'Dirty Reading View must show Save button');
  failWith412 = true;
  const readingSaveConflict = await ctrl.saveActiveNote();
  assert.equal(readingSaveConflict, false);
  assert.ok(state.knowledge.conflict412, 'Reading View 412 conflict must populate conflict banner');
  assert.equal(state.knowledge.draftContent, '# Auth Architecture\n- [x] Toggled in Reading View');
  assert.equal(state.knowledge.viewMode, 'reading');

  failWith412 = false;
  const readingSaveOk = await ctrl.saveActiveNote();
  assert.equal(readingSaveOk, true);
  assert.equal(state.knowledge.dirty, false);
  assert.equal(fakeContainer._html.includes('data-kn-action="save-note"'), false, 'Clean Reading View hides Save after saving');

  // Enter Edit on .base file -> switches directly to Source mode (not Live Preview)
  await ctrl.openNote('projects/handoff/roadmap.base');
  ctrl.enterEditMode();
  assert.equal(state.knowledge.viewMode, 'source', '.base files must enter Source mode on Edit');

  // Opening a read-only _agent/ note while in Edit mode ('source' or 'live') automatically resets to Reading View
  await ctrl.openNote('_agent/handoff/overview.md');
  assert.equal(state.knowledge.viewMode, 'reading', 'Opening read-only _agent/ note from Source mode must reset to Reading View');
  assert.equal(fakeContainer._html.includes('data-kn-action="done-editing"'), false);
  assert.equal(fakeContainer._html.includes('data-kn-action="enter-edit"'), false);
  assert.ok(fakeContainer._html.includes('Clone to Human Note'));

  // Also verify opening read-only _handoff/ note while in 'live' Edit mode resets to Reading View
  await ctrl.openNote('projects/handoff/arch/auth.md');
  ctrl.enterEditMode();
  assert.equal(state.knowledge.viewMode, 'live');
  await ctrl.openNote('_handoff/handoff/FEAT-121.md');
  assert.equal(state.knowledge.viewMode, 'reading', 'Opening read-only _handoff/ note from Live Preview must reset to Reading View');

  // Enter Edit on read-only note stays in Reading View
  ctrl.enterEditMode();
  assert.equal(state.knowledge.viewMode, 'reading', 'Read-only notes must not enter Edit mode');

  // 5. CSS layout contract & CSP audit for knowledge-tree.js
  const cssSrc = fs.readFileSync(path.resolve('public/styles.css'), 'utf8');
  assert.ok(cssSrc.includes('grid-template-columns: 248px minmax(0, 1fr);'));
  assert.ok(cssSrc.includes('max-width: 760px;'));
  assert.ok(cssSrc.includes('font-size: 28px;'));
  assert.ok(cssSrc.includes('font-size: 15px;'));
  assert.ok(cssSrc.includes('line-height: 1.7;'));
  assert.ok(cssSrc.includes('max-width: none;'));

  const treeSrc = fs.readFileSync(path.resolve('public/js/modules/knowledge-tree.js'), 'utf8');
  assert.equal(/<[^>]*\son[a-z]+\s*=\s*['"]/i.test(treeSrc), false, 'knowledge-tree.js must have zero inline on* handlers');
});

// ============================================================================
// 5. FEAT-122: Sticky 1-Row Confluence Formatting Toolbar & Mobile Drawers
// ============================================================================

test('FEAT-122 formatting toolbar visibility matrix, toolbar routing, responsive mobile drawers & CSS/CSP contract', async () => {
  // 1. Visibility matrix for shouldShowFormatToolbar
  assert.equal(shouldShowFormatToolbar({ viewMode: 'live', isReadOnly: false, isSpecialFile: false }), true);
  assert.equal(shouldShowFormatToolbar({ viewMode: 'source', isReadOnly: false, isSpecialFile: false }), true);
  assert.equal(shouldShowFormatToolbar({ viewMode: 'reading', isReadOnly: false, isSpecialFile: false }), false);
  assert.equal(shouldShowFormatToolbar({ viewMode: 'source', isReadOnly: false, isSpecialFile: true }), false);
  assert.equal(shouldShowFormatToolbar({ viewMode: 'live', isReadOnly: true, isSpecialFile: false }), false);
  assert.equal(shouldShowFormatToolbar({ viewMode: 'source', isReadOnly: true, isSpecialFile: false }), false);

  // 2. Rendered toolbar contains all 11 Confluence commands and zero inline on* handlers
  const toolbarHtml = renderConfluenceFormatToolbarHtml();
  for (const cmd of ['h1', 'h2', 'h3', 'bold', 'italic', 'code', 'ul', 'task', 'callout', 'codeblock', 'wikilink']) {
    assert.ok(toolbarHtml.includes(`data-kn-format-cmd="${cmd}"`), `Toolbar must render ${cmd}`);
  }
  assert.equal(/\son[a-z]+\s*=/i.test(toolbarHtml), false);

  // 3. Workbench HTML gating: shown on human .md Edit, hidden in Reading, hidden on .base/.canvas, hidden on _agent/
  const kn = createKnowledgeState();
  assert.equal(kn.mobilePagesOpen, false, 'Mobile Pages drawer must default to closed');
  kn.status = { settings: { initialized: true, vaultName: 'Vault' }, syncState: {}, stats: {} };
  kn.activeNote = {
    path: 'projects/handoff/guide.md',
    zone: 'project',
    project: 'handoff',
    title: 'Guide',
    rev_sha: 'sha-1',
    body: '# Guide\nBody text',
  };
  kn.notes = [kn.activeNote];
  kn.selectedPath = kn.activeNote.path;
  kn.draftContent = kn.activeNote.body;

  kn.viewMode = 'reading';
  const readHtml = renderKnowledgeWorkbenchHtml(kn, { activeProject: 'handoff' });
  assert.equal(readHtml.includes('data-kn-format-toolbar="1"'), false, 'Toolbar must be hidden in Reading mode');
  assert.ok(readHtml.includes('data-kn-action="toggle-mobile-pages"'), 'Pages mobile trigger must be rendered');
  assert.ok(readHtml.includes('data-kn-mobile-backdrop="1"'), 'Mobile backdrop must be rendered');

  kn.viewMode = 'live';
  const liveHtml = renderKnowledgeWorkbenchHtml(kn, { activeProject: 'handoff' });
  assert.ok(liveHtml.includes('data-kn-format-toolbar="1"'), 'Toolbar must appear in Edit Live Preview mode');

  // .base Source edit hides formatting toolbar
  kn.activeNote = {
    path: 'projects/handoff/roadmap.base',
    zone: 'project',
    project: 'handoff',
    title: 'roadmap.base',
    rev_sha: 'sha-b',
    body: 'views: []',
  };
  kn.selectedPath = kn.activeNote.path;
  kn.draftContent = kn.activeNote.body;
  kn.viewMode = 'source';
  const baseSourceHtml = renderKnowledgeWorkbenchHtml(kn, { activeProject: 'handoff' });
  assert.equal(baseSourceHtml.includes('data-kn-format-toolbar="1"'), false, 'Toolbar must be hidden on .base Source edit');

  // Read-only _agent/ note hides formatting toolbar even if viewMode is source
  kn.activeNote = {
    path: '_agent/handoff/overview.md',
    zone: 'agent',
    project: 'handoff',
    title: 'Overview',
    rev_sha: 'sha-ro',
    body: '# Overview',
  };
  kn.selectedPath = kn.activeNote.path;
  kn.draftContent = kn.activeNote.body;
  const roSourceHtml = renderKnowledgeWorkbenchHtml(kn, { activeProject: 'handoff' });
  assert.equal(roSourceHtml.includes('data-kn-format-toolbar="1"'), false, 'Toolbar must be hidden on read-only notes');

  // 4. Controller applyFormat delegation + mobile drawer state (open, mutual exclusivity, Esc, openNote auto-close)
  const appliedCmds = [];
  const state = {
    view: 'knowledge',
    project: 'handoff',
    projects: [{ slug: 'handoff', name: 'Handoff' }],
    items: [],
    knowledge: createKnowledgeState(),
  };
  state.knowledge.status = { settings: { initialized: true }, syncState: {}, stats: {} };

  const fakeContainer = {
    _html: '',
    get innerHTML() {
      return this._html;
    },
    set innerHTML(v) {
      this._html = v;
    },
    querySelector(sel) {
      if (sel === '[data-knowledge-editor-host]' && this._html.includes('data-knowledge-editor-host="1"')) {
        return { isConnected: true };
      }
      return null;
    },
    querySelectorAll() {
      return [];
    },
    contains() {
      return false;
    },
  };

  const ctrl = createKnowledgeWorkbenchController({
    api: {
      async getKnowledgeNote(p) {
        return {
          note: {
            path: p,
            zone: 'project',
            project: 'handoff',
            title: 'Guide',
            rev_sha: 'sha-1',
            body: '# Guide\nBody',
          },
          inboundEdges: [],
          outboundEdges: [],
        };
      },
    },
    getState: () => state,
    getContainer: () => fakeContainer,
    preloadEditor: async () => ({}),
    mountEditor: async () => ({
      backend: 'codemirror',
      getValue: () => state.knowledge.draftContent,
      setValue: () => {},
      applyFormat: (cmd) => {
        appliedCmds.push(cmd);
        return true;
      },
      destroy: () => {},
    }),
  });

  await ctrl.openNote('projects/handoff/guide.md');
  assert.equal(ctrl.applyFormat('bold'), false, 'applyFormat must be blocked in Reading mode');

  ctrl.enterEditMode();
  await new Promise((r) => setImmediate(r));
  assert.equal(ctrl.applyFormat('bold'), true);
  assert.deepEqual(appliedCmds, ['bold']);

  // Mobile Pages drawer open -> Esc dismisses it
  state.knowledge.mobilePagesOpen = true;
  ctrl.render();
  assert.ok(fakeContainer._html.includes('is-mobile-pages-open'));
  assert.ok(fakeContainer._html.includes('kn-left-rail is-mobile-open'));
  assert.ok(fakeContainer._html.includes('kn-mobile-backdrop is-visible'));
  assert.equal(ctrl.handleEscape({ overlayOnly: true }), true);
  assert.equal(state.knowledge.mobilePagesOpen, false);

  // Mobile Inspector overlay open -> Esc dismisses it
  state.knowledge.inspectorOpen = true;
  ctrl.render();
  assert.ok(fakeContainer._html.includes('kn-inspector-mobile-head'));
  assert.equal(ctrl.handleEscape({ overlayOnly: true }), true);
  assert.equal(state.knowledge.inspectorOpen, false);

  // Selecting a note auto-closes mobilePagesOpen
  state.knowledge.mobilePagesOpen = true;
  await ctrl.openNote('projects/handoff/guide.md');
  assert.equal(state.knowledge.mobilePagesOpen, false);

  // 5. CSS & CSP static checks (including z-index layering strictly below app drawers/modals/toasts/unlock)
  const cssSrc = fs.readFileSync(path.resolve('public/styles.css'), 'utf8');
  assert.ok(cssSrc.includes('.kn-format-toolbar'), 'CSS must style .kn-format-toolbar');
  assert.ok(cssSrc.includes('position: sticky;'), 'Formatting toolbar must be sticky');
  assert.ok(cssSrc.includes('@media (max-width: 900px)'), 'CSS must define <=900px mobile drawer breakpoint');
  assert.ok(cssSrc.includes('.kn-workbench.is-mobile-pages-open > .kn-left-rail'), 'CSS must reveal slide-over Pages drawer');

  const extractZIndex = (pattern, label) => {
    const m = cssSrc.match(pattern);
    assert.ok(m, `Expected z-index rule for ${label}`);
    return Number(m[1]);
  };
  const bottomNavZ = extractZIndex(/\.mobile-bottom-nav\s*\{[^}]*z-index:\s*(\d+)/, '.mobile-bottom-nav');
  const drawerBackdropZ = extractZIndex(/\.drawer-backdrop\s*\{[^}]*z-index:\s*(\d+)/, '.drawer-backdrop');
  const knInspectorOverlayZ = extractZIndex(
    /@media\s*\(max-width:\s*1120px\)\s*\{[\s\S]*?\.kn-right-inspector\s*\{[^}]*z-index:\s*(\d+)/,
    '<=1120px .kn-right-inspector'
  );
  const knInspectorBackdropZ = extractZIndex(
    /@media\s*\(max-width:\s*1120px\)\s*\{[\s\S]*?\.kn-workbench\.is-inspector-open\s*>\s*\.kn-mobile-backdrop\.is-visible\s*\{[^}]*z-index:\s*(\d+)/,
    '<=1120px .kn-mobile-backdrop'
  );
  const knPagesDrawerZ = extractZIndex(
    /@media\s*\(max-width:\s*900px\)\s*\{[\s\S]*?\.kn-left-rail\s*\{[^}]*z-index:\s*(\d+)/,
    '<=900px .kn-left-rail'
  );
  const knMobileBackdropZ = extractZIndex(
    /@media\s*\(max-width:\s*900px\)\s*\{[\s\S]*?\.kn-workbench\.is-mobile-pages-open\s*>\s*\.kn-mobile-backdrop\.is-visible[\s\S]*?z-index:\s*(\d+)/,
    '<=900px .kn-mobile-backdrop'
  );
  assert.ok(
    knInspectorBackdropZ > bottomNavZ &&
      knInspectorOverlayZ > knInspectorBackdropZ &&
      knInspectorOverlayZ < drawerBackdropZ,
    `Inspector overlay z-index (${knInspectorBackdropZ}/${knInspectorOverlayZ}) must sit between .mobile-bottom-nav (${bottomNavZ}) and .drawer-backdrop (${drawerBackdropZ})`
  );
  assert.ok(
    knMobileBackdropZ > bottomNavZ &&
      knPagesDrawerZ > knMobileBackdropZ &&
      knPagesDrawerZ < drawerBackdropZ,
    `Mobile Pages drawer z-index (${knMobileBackdropZ}/${knPagesDrawerZ}) must sit between .mobile-bottom-nav (${bottomNavZ}) and .drawer-backdrop (${drawerBackdropZ})`
  );

  const fmtSrc = fs.readFileSync(path.resolve('public/js/modules/markdown-format.js'), 'utf8');
  assert.equal(/\b(document|window)\b/.test(fmtSrc), false, 'markdown-format.js must have zero DOM globals');
  assert.equal(/<[^>]*\son[a-z]+\s*=\s*['"]/i.test(fmtSrc), false);
});

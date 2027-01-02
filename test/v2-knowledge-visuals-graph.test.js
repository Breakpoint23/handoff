import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  GRAPH_NODE_KIND_META,
  classifyGraphNodeKind,
  filterGraphSubgraph,
  computeForceLayout,
  renderGraphExplorerHtml,
  mountGraphExplorer,
} from '../public/js/modules/graph-explorer.js';
import {
  BASE_VIEW_LAYOUTS,
  parseObsidianBaseYaml,
  evaluateBaseFilter,
  queryBaseNotes,
  renderObsidianBaseViewerHtml,
  mountObsidianBaseViewer,
  parseJsonCanvas,
  renderJsonCanvasViewerHtml,
  mountJsonCanvasViewer,
} from '../public/js/modules/obsidian-views.js';
import {
  VALID_ARTIFACT_KINDS,
  normalizeCanvasArtifact,
  renderCanvasArtifactHtml,
} from '../public/js/modules/canvas-sheet.js';
import {
  extractLinkedNotesForItem,
  buildLinkNoteCandidates,
  addItemIdToNoteFrontmatter,
  renderLinkedContextStripHtml,
  createLinkedContextStripController,
} from '../public/js/modules/linked-context-strip.js';
import {
  createKnowledgeState,
  renderKnowledgeWorkbenchHtml,
} from '../public/js/modules/knowledge-ui.js';
import { renderMarkdown } from '../public/js/markdown-preview.js';
import { renderObsidianBaseYaml, renderJsonCanvas10 } from '../src/core/knowledge/vault-sync.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ============================================================================
// 1. Interactive Local & Global Graph Explorer (graph-explorer.js)
// ============================================================================

test('FEAT-120 classifyGraphNodeKind maps all 6 legend kinds accurately', () => {
  assert.equal(classifyGraphNodeKind({ id: 'note:projects/handoff/guide.md', kind: 'note', path: 'projects/handoff/guide.md' }), 'note');
  assert.equal(
    classifyGraphNodeKind({
      id: 'note:projects/handoff/adr-001.md',
      kind: 'note',
      path: 'projects/handoff/adr-001.md',
      metadata: { type: 'adr' },
    }),
    'adr'
  );
  assert.equal(
    classifyGraphNodeKind({
      id: 'note:_shared/decision.md',
      kind: 'note',
      title: 'ADR-002 Unified Vault',
    }),
    'adr'
  );
  assert.equal(classifyGraphNodeKind({ id: 'item:FEAT-120', kind: 'item', title: 'FEAT-120' }), 'item');
  assert.equal(
    classifyGraphNodeKind({
      id: 'qa:handoff:feat-1',
      kind: 'code',
      metadata: { nodeType: 'qa_feature' },
    }),
    'qa_feature'
  );
  assert.equal(
    classifyGraphNodeKind({
      id: 'code:handoff:src/server.js',
      kind: 'code',
      path: 'src/server.js',
    }),
    'code_file'
  );
  assert.equal(classifyGraphNodeKind({ id: 'tag:architecture', kind: 'tag', title: '#architecture' }), 'tag');
  assert.equal(GRAPH_NODE_KIND_META.filter((m) => m.key !== 'other').length, 6);
});

test('FEAT-120 filterGraphSubgraph and computeForceLayout are deterministic and honor kind/edge filters', () => {
  const nodes = [
    { id: 'note:projects/handoff/arch.md', kind: 'note', title: 'Arch', path: 'projects/handoff/arch.md', depth: 0 },
    { id: 'note:projects/handoff/adr-01.md', kind: 'note', title: 'ADR 01', path: 'projects/handoff/adr-01.md', metadata: { type: 'adr' }, depth: 1 },
    { id: 'item:FEAT-120', kind: 'item', title: 'FEAT-120', depth: 1 },
    { id: 'code:handoff:src/server.js', kind: 'code', title: 'server.js', path: 'src/server.js', depth: 1 },
    { id: 'qa:handoff:graph', kind: 'code', title: 'Graph QA', metadata: { nodeType: 'qa_feature' }, depth: 2 },
    { id: 'tag:obsidian', kind: 'tag', title: '#obsidian', depth: 1 },
  ];
  const edges = [
    { src_id: 'note:projects/handoff/arch.md', dst_id: 'note:projects/handoff/adr-01.md', rel_type: 'wikilink', weight: 1 },
    { src_id: 'note:projects/handoff/arch.md', dst_id: 'item:FEAT-120', rel_type: 'mentions_item', weight: 1.1 },
    { src_id: 'note:projects/handoff/arch.md', dst_id: 'code:handoff:src/server.js', rel_type: 'documents_code', weight: 1.3 },
    { src_id: 'qa:handoff:graph', dst_id: 'code:handoff:src/server.js', rel_type: 'qa_covers_code', weight: 1.2 },
    { src_id: 'note:projects/handoff/arch.md', dst_id: 'tag:obsidian', rel_type: 'tagged', weight: 0.6 },
  ];

  // Filter out `tag` kind and `documents_code` edge
  const filtered = filterGraphSubgraph(nodes, edges, {
    hiddenKinds: new Set(['tag']),
    hiddenEdgeTypes: new Set(['documents_code']),
    seedId: 'note:projects/handoff/arch.md',
  });
  assert.equal(filtered.nodes.some((n) => n.visualKind === 'tag'), false);
  assert.equal(filtered.edges.some((e) => e.rel_type === 'documents_code'), false);
  assert.equal(filtered.edges.some((e) => e.rel_type === 'tagged'), false);
  assert.ok(filtered.neighborMap.get('note:projects/handoff/arch.md').has('item:FEAT-120'));

  // Deterministic force layout: two invocations produce identical coordinates
  const l1 = computeForceLayout(filtered.nodes, filtered.edges, {
    width: 640,
    height: 420,
    seedId: 'note:projects/handoff/arch.md',
  });
  const l2 = computeForceLayout(filtered.nodes, filtered.edges, {
    width: 640,
    height: 420,
    seedId: 'note:projects/handoff/arch.md',
  });
  assert.deepEqual(Array.from(l1.positions.entries()), Array.from(l2.positions.entries()));
  for (const pos of l1.positions.values()) {
    assert.ok(pos.x >= 0 && pos.x <= 640, `x=${pos.x} should be within viewport`);
    assert.ok(pos.y >= 0 && pos.y <= 420, `y=${pos.y} should be within viewport`);
  }

  // Render Local & Global HTML
  const localHtml = renderGraphExplorerHtml({
    nodes,
    edges,
    mode: 'local',
    seedId: 'note:projects/handoff/arch.md',
    depth: 2,
    hoveredNodeId: 'note:projects/handoff/arch.md',
    showGlobalToggle: true,
  });
  assert.ok(localHtml.includes('data-graph-depth="1"'));
  assert.ok(localHtml.includes('data-graph-toggle-kind="adr"'));
  assert.ok(localHtml.includes('data-graph-toggle-kind="qa_feature"'));
  assert.ok(localHtml.includes('data-graph-toggle-edge="mentions_item"'));
  assert.ok(localHtml.includes('is-hovered'));
  assert.ok(localHtml.includes('is-neighbor'));
  assert.ok(localHtml.includes('data-graph-action="open-global"'));
  assert.equal(/on[a-z]+\s*=/i.test(localHtml), false, 'Graph Explorer HTML must contain zero inline event handlers');

  const globalHtml = renderGraphExplorerHtml({
    nodes,
    edges,
    mode: 'global',
  });
  assert.ok(globalHtml.includes('data-graph-mode="global"'));
  assert.equal(globalHtml.includes('data-graph-depth="1"'), false, 'Global mode should not show local hop slider');
});

test('FEAT-120 mountGraphExplorer handles interactive kind/edge filter toggles, depth slider, zoom/fit, and click navigation', () => {
  const rootListeners = new Map();
  const svgListeners = new Map();
  const depthListeners = new Map();
  let lastTransform = '';
  let lastZoomText = '100%';
  let depthValText = '2 hops';

  const makeEl = (listenersMap, extras = {}) => ({
    dataset: {},
    classList: {
      set: new Set(),
      add(c) { this.set.add(c); },
      remove(c) { this.set.delete(c); },
      toggle(c, f) { if (f) this.set.add(c); else this.set.delete(c); },
    },
    addEventListener(ev, fn) { listenersMap.set(ev, fn); },
    removeEventListener(ev) { listenersMap.delete(ev); },
    setAttribute(k, v) { if (k === 'transform') lastTransform = v; },
    ...extras,
  });

  const svgEl = makeEl(svgListeners, {
    querySelectorAll() { return []; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 640, height: 420 }; },
  });
  const depthEl = makeEl(depthListeners);
  const rootEl = makeEl(rootListeners, {
    querySelector(sel) {
      if (sel === '[data-graph-depth]') return depthEl;
      if (sel === '[data-graph-depth-val]') return { set textContent(v) { depthValText = v; } };
      if (sel === '[data-graph-svg]') return svgEl;
      return null;
    },
  });
  const container = {
    innerHTML: '',
    querySelector(sel) {
      if (sel === '[data-graph-explorer]') return rootEl;
      if (sel === '[data-graph-transform]') return { setAttribute(k, v) { if (k === 'transform') lastTransform = v; } };
      if (sel === '[data-graph-zoom-pct]') return { set textContent(v) { lastZoomText = v; } };
      return null;
    },
    querySelectorAll() { return []; },
  };

  let openedNote = '';
  let openedItem = '';
  let depthChangedTo = 0;

  const instance = mountGraphExplorer(container, {
    nodes: [
      { id: 'note:projects/handoff/arch.md', kind: 'note', title: 'Arch', path: 'projects/handoff/arch.md' },
      { id: 'item:FEAT-120', kind: 'item', title: 'FEAT-120' },
      { id: 'tag:ui', kind: 'tag', title: '#ui' },
    ],
    edges: [
      { src_id: 'note:projects/handoff/arch.md', dst_id: 'item:FEAT-120', rel_type: 'mentions_item' },
      { src_id: 'note:projects/handoff/arch.md', dst_id: 'tag:ui', rel_type: 'tagged' },
    ],
    mode: 'local',
    seedId: 'note:projects/handoff/arch.md',
    depth: 2,
    onDepthChange: (d) => { depthChangedTo = d; },
    onOpenNote: (p) => { openedNote = p; },
    onOpenItem: (id) => { openedItem = id; },
  });

  // 1. Zoom in & Fit
  rootListeners.get('click')({
    target: { closest: (s) => (s === '[data-graph-action]' ? { dataset: { graphAction: 'zoom-in' } } : null) },
  });
  assert.equal(lastZoomText, '120%');
  assert.ok(lastTransform.includes('scale(1.2)'));

  rootListeners.get('click')({
    target: { closest: (s) => (s === '[data-graph-action]' ? { dataset: { graphAction: 'fit' } } : null) },
  });
  assert.equal(lastZoomText, '100%');

  // 2. Depth slider change (1-3 hops)
  depthListeners.get('input')({ target: { value: '3' } });
  assert.equal(depthChangedTo, 3);
  assert.equal(depthValText, '3 hops');

  // 3. Kind filter toggle hides `tag`
  rootListeners.get('click')({
    target: { closest: (s) => (s === '[data-graph-toggle-kind]' ? { dataset: { graphToggleKind: 'tag' } } : null) },
  });
  assert.equal(instance.getState().hiddenKinds.has('tag'), true);

  // 4. Click-to-open note and item via pointerdown -> pointerup (< 5px movement)
  svgListeners.get('pointerdown')({
    button: 0,
    clientX: 100,
    clientY: 100,
    target: { closest: (s) => (s === '.ge-node' ? { dataset: { graphNodeId: 'note:projects/handoff/arch.md' } } : null) },
  });
  svgListeners.get('pointerup')({});
  assert.equal(openedNote, 'projects/handoff/arch.md');

  svgListeners.get('pointerdown')({
    button: 0,
    clientX: 200,
    clientY: 200,
    target: { closest: (s) => (s === '.ge-node' ? { dataset: { graphNodeId: 'item:FEAT-120' } } : null) },
  });
  svgListeners.get('pointerup')({});
  assert.equal(openedItem, 'FEAT-120');

  instance.destroy();
});

// ============================================================================
// 2. Native Obsidian `.base` Viewer (Table / Cards / List / Kanban)
// ============================================================================

test('FEAT-120 parseObsidianBaseYaml, evaluateBaseFilter & renderObsidianBaseViewerHtml support all 4 layouts + sorting', () => {
  const rawYaml = renderObsidianBaseYaml({ folder: '_handoff', includeKanban: true });
  const spec = parseObsidianBaseYaml(rawYaml);

  assert.equal(spec.parseError, '');
  assert.equal(spec.views.length, 3);
  assert.deepEqual(
    spec.views.map((v) => v.type),
    ['table', 'cards', 'kanban']
  );
  assert.equal(spec.properties.status.displayName, 'Status');

  // Prototype pollution guard
  const maliciousSpec = parseObsidianBaseYaml('properties:\n  __proto__:\n    displayName: Pwned\n  status:\n    displayName: Status\n');
  assert.equal(Object.hasOwn(maliciousSpec.properties, '__proto__'), false);

  const notes = [
    {
      path: '_handoff/handoff/items/FEAT-120.md',
      title: 'Graph Explorer',
      project: 'handoff',
      zone: 'handoff',
      updated_at: '2027-01-02T01:00:00Z',
      frontmatter: { id: 'FEAT-120', status: 'in_progress', priority: 'high', type: 'feature', project: 'handoff', tags: ['graph', 'ui'] },
    },
    {
      path: '_handoff/handoff/items/FEAT-115.md',
      title: 'Schema Foundation',
      project: 'handoff',
      zone: 'handoff',
      updated_at: '2027-01-01T01:00:00Z',
      frontmatter: { id: 'FEAT-115', status: 'done', priority: 'medium', type: 'feature', project: 'handoff', tags: ['db'] },
    },
    {
      path: 'projects/handoff/outside.md',
      title: 'Outside Handoff Folder',
      project: 'handoff',
      zone: 'project',
      frontmatter: { status: 'active' },
    },
  ];

  // Filter excludes outside folder
  const tableQuery = queryBaseNotes(spec, notes, { viewIndex: 0, sortKey: 'id', sortDir: 'asc' });
  assert.equal(tableQuery.rows.length, 2);
  assert.deepEqual(
    tableQuery.rows.map((r) => r.frontmatter.id),
    ['FEAT-115', 'FEAT-120']
  );

  // Reverse sort
  const descQuery = queryBaseNotes(spec, notes, { viewIndex: 0, sortKey: 'id', sortDir: 'desc' });
  assert.deepEqual(
    descQuery.rows.map((r) => r.frontmatter.id),
    ['FEAT-120', 'FEAT-115']
  );

  // Evaluate tag & property filters
  assert.equal(evaluateBaseFilter(notes[0], 'file.hasTag("graph")'), true);
  assert.equal(evaluateBaseFilter(notes[1], 'file.hasTag("graph")'), false);
  assert.equal(evaluateBaseFilter(notes[0], { or: ['status == "done"', 'priority == "high"'] }), true);
  assert.equal(evaluateBaseFilter(notes[0], { not: ['status == "done"'] }), true);

  // Render all 4 layouts cleanly under strict CSP
  for (const layout of BASE_VIEW_LAYOUTS) {
    const html = renderObsidianBaseViewerHtml({
      baseSpec: spec,
      notes,
      state: { viewIndex: 0, layoutOverride: layout },
    });
    assert.ok(html.includes(`data-base-active-layout="${layout}"`));
    assert.ok(html.includes('FEAT-120'));
    assert.equal(/on[a-z]+\s*=/i.test(html), false, `.base ${layout} HTML must have zero inline handlers`);
  }

  const kanbanHtml = renderObsidianBaseViewerHtml({
    baseSpec: spec,
    notes,
    state: { viewIndex: 2 },
  });
  assert.ok(kanbanHtml.includes('data-kanban-group="in_progress"'));
  assert.ok(kanbanHtml.includes('data-kanban-group="done"'));
});

// ============================================================================
// 3. Native JSON Canvas 1.0 (`.canvas`) Viewer & URL Sanitization
// ============================================================================

test('FEAT-120 parseJsonCanvas & renderJsonCanvasViewerHtml sanitize link URLs strictly and escape HTML in text nodes', () => {
  const generatedCanvasJson = renderJsonCanvas10({
    title: 'Handoff Project',
    project: 'handoff',
    items: [
      { id: 'FEAT-120', title: 'Graph Explorer', status: 'in_progress' },
      { id: 'FEAT-115', title: 'Schema', status: 'done' },
    ],
  });
  const generated = parseJsonCanvas(generatedCanvasJson);
  assert.equal(generated.parseError, '');
  assert.ok(generated.nodes.length >= 4);
  assert.ok(generated.edges.length >= 3);

  // Adversarial canvas testing XSS in text, javascript:/data: in link, and CSS injection in color
  const adversarialCanvas = {
    nodes: [
      { id: 'g1', type: 'group', label: 'Architecture <script>alert(1)</script>', x: -20, y: -20, width: 800, height: 400 },
      {
        id: 't1',
        type: 'text',
        text: '# Safe Heading\n\n<script>alert("xss")</script><img src=x onerror=alert(1)>',
        x: 0,
        y: 0,
        width: 300,
        height: 150,
        color: 'red; background-image: url(javascript:alert(1))',
      },
      { id: 'f1', type: 'file', file: 'projects/handoff/arch.md', x: 350, y: 0, width: 260, height: 120, color: '4' },
      { id: 'l-safe', type: 'link', url: 'https://example.com/docs', x: 0, y: 200, width: 260, height: 100 },
      { id: 'l-js', type: 'link', url: 'javascript:alert(document.cookie)', x: 300, y: 200, width: 260, height: 100 },
      { id: 'l-data', type: 'link', url: 'data:text/html,<script>alert(1)</script>', x: 600, y: 200, width: 260, height: 100 },
      { id: 'l-vbs', type: 'link', url: 'vbscript:msgbox(1)', x: 900, y: 200, width: 260, height: 100 },
    ],
    edges: [
      { id: 'e1', fromNode: 't1', toNode: 'f1', label: 'documents' },
    ],
  };

  const parsed = parseJsonCanvas(adversarialCanvas);
  const safeLinkNode = parsed.nodes.find((n) => n.id === 'l-safe');
  const jsLinkNode = parsed.nodes.find((n) => n.id === 'l-js');
  const dataLinkNode = parsed.nodes.find((n) => n.id === 'l-data');
  const vbsLinkNode = parsed.nodes.find((n) => n.id === 'l-vbs');
  const textNode = parsed.nodes.find((n) => n.id === 't1');

  assert.equal(safeLinkNode.safeUrl, 'https://example.com/docs');
  assert.equal(safeLinkNode.urlBlocked, false);
  assert.equal(jsLinkNode.safeUrl, '');
  assert.equal(jsLinkNode.urlBlocked, true);
  assert.equal(dataLinkNode.safeUrl, '');
  assert.equal(dataLinkNode.urlBlocked, true);
  assert.equal(vbsLinkNode.safeUrl, '');
  assert.equal(vbsLinkNode.urlBlocked, true);
  assert.equal(textNode.color, null, 'Unsafe CSS color string must be rejected');

  const html = renderJsonCanvasViewerHtml({
    canvas: parsed,
    notes: [{ path: 'projects/handoff/arch.md', title: 'Architecture' }],
    renderMarkdown,
  });

  // Safe https link rendered with rel="noopener noreferrer"
  assert.ok(html.includes('href="https://example.com/docs"'));
  assert.ok(html.includes('rel="noopener noreferrer"'));
  // Blocked links have zero dangerous hrefs
  assert.equal(html.toLowerCase().includes('href="javascript:'), false);
  assert.equal(html.toLowerCase().includes('href="data:'), false);
  assert.equal(html.toLowerCase().includes('href="vbscript:'), false);
  assert.ok(html.includes('data-canvas-blocked-url="1"'));
  // Raw script/onerror HTML escaped by renderMarkdown (rendered as literal text, never executable tags)
  assert.equal(html.includes('<script>'), false);
  assert.equal(html.includes('<img'), false);
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('&lt;img'));
  // Group node rendered before text/file nodes
  assert.ok(html.indexOf('data-canvas-node-id="g1"') < html.indexOf('data-canvas-node-id="t1"'));
  // Directional SVG edge & file click target rendered
  assert.ok(html.includes('marker-end="url(#ov-canvas-arrow)"'));
  assert.ok(html.includes('data-kn-open-note="projects/handoff/arch.md"'));
});

// ============================================================================
// 4. Canvas Side-Sheet 'knowledge-graph' Kind (canvas-sheet.js)
// ============================================================================

test('FEAT-120 registers knowledge-graph in VALID_ARTIFACT_KINDS and renders dockable Graph Explorer host', () => {
  assert.equal(VALID_ARTIFACT_KINDS.has('knowledge-graph'), true);

  const normalized = normalizeCanvasArtifact({
    kind: 'knowledge-graph',
    graph: {
      mode: 'local',
      seedId: 'item:FEAT-120',
      seedLabel: 'FEAT-120',
      depth: 2,
      nodes: [
        { id: 'item:FEAT-120', kind: 'item', title: 'FEAT-120' },
        { id: 'note:projects/handoff/arch.md', kind: 'note', title: 'Arch', path: 'projects/handoff/arch.md' },
      ],
      edges: [
        { src_id: 'note:projects/handoff/arch.md', dst_id: 'item:FEAT-120', rel_type: 'mentions_item' },
      ],
    },
  });

  assert.ok(normalized);
  assert.equal(normalized.kind, 'knowledge-graph');
  assert.equal(normalized.title, 'Knowledge Graph · FEAT-120');
  assert.equal(normalized.graph.seedId, 'item:FEAT-120');
  assert.equal(normalized.graph.nodes.length, 2);

  const html = renderCanvasArtifactHtml(normalized, { renderMarkdown });
  assert.ok(html.includes('data-canvas-knowledge-graph="1"'));
  assert.ok(html.includes('data-graph-seed-id="item:FEAT-120"'));
  assert.ok(html.includes('Knowledge Graph'));
  assert.equal(/on[a-z]+\s*=/i.test(html), false);
});

// ============================================================================
// 5. Hybrid Ticket/Chat Linked Context Strip (linked-context-strip.js)
// ============================================================================

test('FEAT-120 linked-context-strip extracts ADR/note pills, filters writable picker candidates, and mutates frontmatter cleanly', () => {
  const notes = [
    {
      path: 'projects/handoff/adr-001-graph.md',
      title: 'ADR-001 Unified Graph',
      zone: 'project',
      project: 'handoff',
      frontmatter: { type: 'adr', items: ['FEAT-120'], project: 'handoff' },
    },
    {
      path: 'projects/handoff/notes.md',
      title: 'Graph Implementation Notes',
      zone: 'project',
      project: 'handoff',
      frontmatter: { type: 'note', project: 'handoff' },
    },
    {
      path: '_agent/handoff/wiki.md',
      title: 'Agent Wiki',
      zone: 'agent',
      project: 'handoff',
      frontmatter: { type: 'note', project: 'handoff' },
    },
    {
      path: '_handoff/handoff/items/FEAT-120.md',
      title: 'Projected Ticket',
      zone: 'handoff',
      project: 'handoff',
      frontmatter: { id: 'FEAT-120' },
    },
  ];

  const ticket = { id: 'FEAT-120', type: 'feature', project: 'handoff' };
  const linked = extractLinkedNotesForItem(ticket, notes, [], [
    { src_id: 'note:projects/handoff/notes.md', dst_id: 'item:FEAT-120', rel_type: 'mentions_item' },
  ]);
  assert.equal(linked.length, 2);
  assert.equal(linked[0].isAdr, true);
  assert.equal(linked[0].path, 'projects/handoff/adr-001-graph.md');
  assert.equal(linked[1].path, 'projects/handoff/notes.md');

  // Picker candidates exclude already-linked and read-only _agent/ & _handoff/ zones
  const extraNotes = [
    ...notes,
    { path: '_shared/runbook.md', title: 'Shared Runbook', zone: 'shared', frontmatter: {} },
  ];
  const candidates = buildLinkNoteCandidates(
    extraNotes,
    linked.map((n) => n.path),
    { project: 'handoff' }
  );
  assert.deepEqual(
    candidates.map((c) => c.path),
    ['_shared/runbook.md']
  );

  // addItemIdToNoteFrontmatter preserves existing fields & avoids duplicates
  const origMd = '---\ntitle: Runbook\ntags: [ops]\nitems: [FEAT-115]\n---\nBody text.\n';
  const updated = addItemIdToNoteFrontmatter(origMd, 'feat-120');
  assert.ok(updated.includes('items: [FEAT-115, FEAT-120]'));
  assert.ok(updated.includes('tags: [ops]'));
  assert.ok(updated.includes('Body text.'));
  const deduped = addItemIdToNoteFrontmatter(updated, 'FEAT-120');
  assert.equal(deduped, updated);

  // Render strip HTML
  const stripHtml = renderLinkedContextStripHtml({
    item: ticket,
    linkedNotes: linked,
    pickerOpen: true,
    pickerCandidates: candidates,
  });
  assert.ok(stripHtml.includes('data-open-knowledge-note="projects/handoff/adr-001-graph.md"'));
  assert.ok(stripHtml.includes('class="ctx-adr-tag">ADR</span>'));
  assert.ok(stripHtml.includes('+ Link Note'));
  assert.ok(stripHtml.includes('Open Graph →'));
  assert.ok(stripHtml.includes('data-ctx-link-note="_shared/runbook.md"'));
  assert.equal(/on[a-z]+\s*=/i.test(stripHtml), false);
});

test('FEAT-120 createLinkedContextStripController links notes via If-Match and opens graph', async () => {
  const savedCalls = [];
  let openedGraphItem = null;
  let openedNotePath = '';

  const listeners = new Map();
  const hostEl = {
    innerHTML: '',
    classes: new Set(['hidden']),
    classList: {
      add(c) { hostEl.classes.add(c); },
      remove(c) { hostEl.classes.delete(c); },
    },
    addEventListener(ev, fn) { listeners.set(ev, fn); },
    querySelector() { return null; },
  };

  const api = {
    async queryKnowledge() {
      return { nodes: [], edges: [] };
    },
    async getKnowledgeNote(p) {
      return {
        note: {
          path: p,
          zone: 'shared',
          rev_sha: 'abc123def456',
          body: '---\ntitle: Shared\n---\nHello',
        },
      };
    },
    async saveKnowledgeNote(p, data, opts) {
      savedCalls.push({ path: p, data, opts });
      return { note: { path: p, body: data.content, rev_sha: 'newsha999' } };
    },
  };

  const ctrl = createLinkedContextStripController({
    api,
    getHostEl: () => hostEl,
    getKnowledgeNotes: () => [{ path: '_shared/doc.md', title: 'Shared', zone: 'shared', frontmatter: {} }],
    onOpenNote: (p) => { openedNotePath = p; },
    onOpenGraph: (it) => { openedGraphItem = it; },
  });

  await ctrl.loadForItem({ id: 'FEAT-120', type: 'feature', project: 'handoff' });
  assert.equal(hostEl.classes.has('hidden'), false);
  assert.ok(hostEl.innerHTML.includes('Open Graph →'));

  // Simulate clicking a note link option in picker
  const onClick = listeners.get('click');
  await onClick({
    target: {
      closest(sel) {
        if (sel === '[data-ctx-link-note]') return { dataset: { ctxLinkNote: '_shared/doc.md' } };
        return null;
      },
    },
  });
  assert.equal(savedCalls.length, 1);
  assert.equal(savedCalls[0].path, '_shared/doc.md');
  assert.equal(savedCalls[0].opts.ifMatch, '"abc123def456"');
  assert.ok(savedCalls[0].data.content.includes('items: [FEAT-120]'));

  // Simulate clicking Open Graph
  await onClick({
    target: {
      closest(sel) {
        if (sel === '[data-ctx-action]') return { dataset: { ctxAction: 'open-graph' } };
        return null;
      },
    },
  });
  assert.equal(openedGraphItem?.id, 'FEAT-120');

  // Simulate clicking a linked note pill
  await onClick({
    target: {
      closest(sel) {
        if (sel === '[data-open-knowledge-note]') return { dataset: { openKnowledgeNote: '_shared/doc.md' } };
        return null;
      },
    },
  });
  assert.equal(openedNotePath, '_shared/doc.md');
});

// ============================================================================
// 6. Knowledge Workbench Integration (.base/.canvas/Local/Global Graph) + Live Server
// ============================================================================

test('FEAT-120 renderKnowledgeWorkbenchHtml integrates Local Graph tab, Global Graph center mode, and native .base/.canvas viewers', () => {
  const kn = createKnowledgeState();
  kn.status = { settings: { initialized: true }, syncState: {}, stats: {} };
  kn.notes = [
    {
      path: '_handoff/workspace.base',
      zone: 'handoff',
      title: 'workspace.base',
      body: renderObsidianBaseYaml({ folder: '_handoff', includeKanban: true }),
      frontmatter: {},
    },
    {
      path: '_handoff/handoff/items/FEAT-120.md',
      zone: 'handoff',
      title: 'Graph Explorer',
      frontmatter: { id: 'FEAT-120', status: 'in_progress', priority: 'medium', type: 'feature' },
    },
    {
      path: '_handoff/workspace.canvas',
      zone: 'handoff',
      title: 'workspace.canvas',
      body: renderJsonCanvas10({ title: 'Workspace', projects: [{ slug: 'handoff', name: 'Handoff' }], items: [] }),
      frontmatter: {},
    },
  ];

  // 1. .base native viewer in reading mode (2-pane default omits right inspector DOM until opened, retains global graph toggle)
  kn.selectedPath = '_handoff/workspace.base';
  kn.activeNote = kn.notes[0];
  kn.draftContent = kn.notes[0].body;
  kn.viewMode = 'reading';
  const baseHtml = renderKnowledgeWorkbenchHtml(kn);
  assert.ok(baseHtml.includes('data-knowledge-base-host="1"'));
  assert.ok(baseHtml.includes('data-obsidian-base-viewer="1"'));
  assert.ok(baseHtml.includes('is-full-bleed'));
  assert.equal(baseHtml.includes('data-knowledge-inspector-host="1"'), false, 'Inspector DOM must be omitted while inspectorOpen is false');
  assert.equal(baseHtml.includes('data-kn-inspector-tab="graph"'), false);
  assert.ok(baseHtml.includes('data-kn-action="toggle-global-graph"'));

  // 2. .canvas native viewer in reading mode
  kn.selectedPath = '_handoff/workspace.canvas';
  kn.activeNote = kn.notes[2];
  kn.draftContent = kn.notes[2].body;
  const canvasHtml = renderKnowledgeWorkbenchHtml(kn);
  assert.ok(canvasHtml.includes('data-knowledge-canvas-host="1"'));
  assert.ok(canvasHtml.includes('data-obsidian-canvas-viewer="1"'));
  assert.ok(canvasHtml.includes('is-full-bleed'));

  // 3. Right inspector Local Graph tab (rendered strictly once inspectorOpen is true)
  kn.inspectorOpen = true;
  kn.inspectorTab = 'graph';
  kn.localGraph = {
    seedId: 'note:_handoff/workspace.canvas',
    depth: 2,
    nodes: [{ id: 'note:_handoff/workspace.canvas', kind: 'note', title: 'workspace.canvas' }],
    edges: [],
    loading: false,
    error: '',
  };
  const localGraphHtml = renderKnowledgeWorkbenchHtml(kn);
  assert.ok(localGraphHtml.includes('data-knowledge-inspector-host="1"'));
  assert.ok(localGraphHtml.includes('data-kn-inspector-tab="graph"'));
  assert.ok(localGraphHtml.includes('data-knowledge-local-graph="1"'));
  assert.ok(localGraphHtml.includes('data-graph-depth="1"'));

  // 4. Center pane Global Graph mode
  kn.centerMode = 'global-graph';
  kn.globalGraph = {
    nodes: [
      { id: 'note:_shared/INDEX.md', kind: 'note', title: 'Index', path: '_shared/INDEX.md' },
      { id: 'item:FEAT-120', kind: 'item', title: 'FEAT-120' },
    ],
    edges: [{ src_id: 'note:_shared/INDEX.md', dst_id: 'item:FEAT-120', rel_type: 'mentions_item' }],
    loading: false,
    error: '',
  };
  const globalHtml = renderKnowledgeWorkbenchHtml(kn);
  assert.ok(globalHtml.includes('data-knowledge-global-graph="1"'));
  assert.ok(globalHtml.includes('data-graph-mode="global"'));
});

test('FEAT-120 server GET /api/knowledge/query supports item seedIds 2-hop local graph and global graph queries', async (t) => {
  const store = new MemoryDbStore();
  await store.createProject({ slug: 'handoff', name: 'Handoff' });
  await store.indexKnowledgeNote({
    path: 'projects/handoff/adr-001.md',
    content: '---\ntitle: ADR-001\ntype: adr\nproject: handoff\nitems: [FEAT-120]\ntags: [graph]\n---\nLinks [[projects/handoff/guide]].',
  });
  await store.indexKnowledgeNote({
    path: 'projects/handoff/guide.md',
    content: '---\ntitle: Guide\ntype: note\nproject: handoff\n---\nDetails about graph explorer.',
  });

  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: '',
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  // Static serving + strict CSP header verification for all 3 new FEAT-120 ESM modules
  for (const modPath of [
    '/js/modules/graph-explorer.js',
    '/js/modules/obsidian-views.js',
    '/js/modules/linked-context-strip.js',
  ]) {
    const modRes = await fetch(`${baseUrl}${modPath}`);
    assert.equal(modRes.status, 200, `Expected 200 for ${modPath}`);
    assert.ok(String(modRes.headers.get('content-type') || '').includes('javascript'));
    assert.ok(String(modRes.headers.get('content-security-policy') || '').includes("script-src 'self'"));
  }

  // 2-hop local graph seeded from item:FEAT-120 reaches adr-001 (1-hop) and guide (2-hop)
  const localRes = await fetch(`${baseUrl}/api/knowledge/query?seedIds=item:FEAT-120&maxDepth=2&maxNodes=100`);
  assert.equal(localRes.status, 200);
  const localData = await localRes.json();
  assert.equal(localData.ok, true);
  const localIds = new Set(localData.nodes.map((n) => n.id));
  assert.ok(localIds.has('item:FEAT-120'));
  assert.ok(localIds.has('note:projects/handoff/adr-001.md'));
  assert.ok(localIds.has('note:projects/handoff/guide.md'));

  // Global graph query (empty q, empty seedIds) returns all seeded nodes & edges
  const globalRes = await fetch(`${baseUrl}/api/knowledge/query?maxDepth=2&maxNodes=200&limit=100`);
  assert.equal(globalRes.status, 200);
  const globalData = await globalRes.json();
  assert.equal(globalData.ok, true);
  assert.ok(globalData.nodes.length >= 3);
  assert.ok(globalData.edges.length >= 2);
});

test('FEAT-120 static CSP audit: zero inline on* HTML attributes in new visual modules & index.html', () => {
  const files = [
    'public/js/modules/graph-explorer.js',
    'public/js/modules/obsidian-views.js',
    'public/js/modules/linked-context-strip.js',
    'public/js/modules/canvas-sheet.js',
    'public/index.html',
  ];
  for (const rel of files) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(
      /<[a-z][^>]*\son(?:click|load|error|change|input|mouseover|mouseout|keydown|keyup|submit|focus|blur)\s*=/i.test(src),
      false,
      `${rel} must contain zero inline HTML on* event handlers under strict CSP`
    );
  }
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  assert.ok(html.includes('id="chatLinkedContextStrip"'));
});

// ============================================================================
// 7. Review Fix Regressions (Event Bubbling, Cold Hydration, Mid-Flight Switch & Teardown)
// ============================================================================

test('FEAT-120 review regressions: .base and .canvas viewers call stopPropagation on note/item clicks and preserve canvas #heading', () => {
  const makeMountContainer = (rootSelector) => {
    const listeners = new Map();
    const rootEl = {
      addEventListener(ev, fn) { listeners.set(ev, fn); },
      removeEventListener(ev) { listeners.delete(ev); },
      querySelector() { return null; },
    };
    const container = {
      innerHTML: '',
      querySelector(sel) {
        if (sel === rootSelector) return rootEl;
        return null;
      },
    };
    return { container, listeners };
  };

  // 1. .base viewer stops propagation for both note & item clicks
  const baseDom = makeMountContainer('[data-obsidian-base-viewer]');
  const baseOpenedNotes = [];
  const baseOpenedItems = [];
  const baseViewer = mountObsidianBaseViewer(baseDom.container, {
    rawYaml: renderObsidianBaseYaml({ folder: '_handoff' }),
    notes: [],
    onOpenNote: (p) => baseOpenedNotes.push(p),
    onOpenItem: (id) => baseOpenedItems.push(id),
  });

  let baseNoteStopped = false;
  baseDom.listeners.get('click')({
    stopPropagation() { baseNoteStopped = true; },
    target: { closest: (s) => (s === '[data-kn-open-note]' ? { dataset: { knOpenNote: '_handoff/handoff/items/FEAT-120.md' } } : null) },
  });
  assert.equal(baseNoteStopped, true);
  assert.deepEqual(baseOpenedNotes, ['_handoff/handoff/items/FEAT-120.md']);

  let baseItemStopped = false;
  baseDom.listeners.get('click')({
    stopPropagation() { baseItemStopped = true; },
    target: { closest: (s) => (s === '[data-open-item]' ? { dataset: { openItem: 'FEAT-120' } } : null) },
  });
  assert.equal(baseItemStopped, true);
  assert.deepEqual(baseOpenedItems, ['FEAT-120']);
  baseViewer.destroy();

  // 2. .canvas viewer stops propagation and forwards subpath heading
  const canvasDom = makeMountContainer('[data-obsidian-canvas-viewer]');
  const canvasOpenedNotes = [];
  const canvasOpenedItems = [];
  const canvasViewer = mountJsonCanvasViewer(canvasDom.container, {
    rawJson: JSON.stringify({
      nodes: [{ id: 'f1', type: 'file', file: 'projects/handoff/arch.md', subpath: '#Graph', x: 0, y: 0, width: 240, height: 120 }],
      edges: [],
    }),
    notes: [],
    onOpenNote: (p, h) => canvasOpenedNotes.push({ path: p, heading: h }),
    onOpenItem: (id) => canvasOpenedItems.push(id),
  });

  let canvasNoteStopped = false;
  canvasDom.listeners.get('click')({
    stopPropagation() { canvasNoteStopped = true; },
    target: {
      closest: (s) =>
        s === '[data-kn-open-note]'
          ? { dataset: { knOpenNote: 'projects/handoff/arch.md', knOpenHeading: 'Graph' } }
          : null,
    },
  });
  assert.equal(canvasNoteStopped, true);
  assert.deepEqual(canvasOpenedNotes, [{ path: 'projects/handoff/arch.md', heading: 'Graph' }]);

  let canvasItemStopped = false;
  canvasDom.listeners.get('click')({
    stopPropagation() { canvasItemStopped = true; },
    target: { closest: (s) => (s === '[data-open-item]' ? { dataset: { openItem: 'FEAT-120' } } : null) },
  });
  assert.equal(canvasItemStopped, true);
  assert.deepEqual(canvasOpenedItems, ['FEAT-120']);
  canvasViewer.destroy();
});

test('FEAT-120 review regressions: Agent cold hydration refresh, mid-flight linkNoteToActiveItem switch/close safety, and app.js invariants', async () => {
  let vaultNotes = [];
  const savedCalls = [];
  const toastErrors = [];
  let resolveGetNote = null;

  const listeners = new Map();
  const hostEl = {
    innerHTML: '',
    classes: new Set(['hidden']),
    classList: {
      add(c) { hostEl.classes.add(c); },
      remove(c) { hostEl.classes.delete(c); },
    },
    addEventListener(ev, fn) { listeners.set(ev, fn); },
    querySelector() { return null; },
  };

  const api = {
    async queryKnowledge() {
      return { nodes: [], edges: [] };
    },
    getKnowledgeNote(p) {
      return new Promise((resolve) => {
        resolveGetNote = () =>
          resolve({
            note: {
              path: p,
              zone: 'shared',
              rev_sha: 'rev-1',
              body: '---\ntitle: Shared\n---\nHello',
            },
          });
      });
    },
    async saveKnowledgeNote(p, data, opts) {
      savedCalls.push({ path: p, content: data.content, opts });
      return { note: { path: p, body: data.content, rev_sha: 'rev-2' } };
    },
  };

  const ctrl = createLinkedContextStripController({
    api,
    getHostEl: () => hostEl,
    getKnowledgeNotes: () => vaultNotes,
    showToast: (msg, kind) => {
      if (kind === 'error') toastErrors.push(msg);
    },
  });

  // 1. Cold-load Agent channel starts empty, then populates upon hydration + refresh()
  await ctrl.loadForItem({ id: 'AGENT-HANDOFF', type: 'agent', project: 'handoff' });
  assert.ok(hostEl.innerHTML.includes('No linked notes yet'));

  vaultNotes = [
    {
      path: 'projects/handoff/adr-001.md',
      title: 'ADR-001 Graph',
      zone: 'project',
      project: 'handoff',
      frontmatter: { type: 'adr', project: 'handoff' },
    },
  ];
  await ctrl.refresh();
  assert.ok(hostEl.innerHTML.includes('ADR-001 Graph'), 'Agent strip must populate after cold hydration refresh()');

  // 2. Mid-flight ticket switch during linkNoteToActiveItem writes original ticket ID (FEAT-120), NOT switched ticket (FEAT-999)
  await ctrl.loadForItem({ id: 'FEAT-120', type: 'feature', project: 'handoff' });
  const linkPromise = listeners.get('click')({
    target: {
      closest: (s) => (s === '[data-ctx-link-note]' ? { dataset: { ctxLinkNote: '_shared/doc.md' } } : null),
    },
  });
  // Switch active item while getKnowledgeNote is still pending
  await ctrl.loadForItem({ id: 'FEAT-999', type: 'feature', project: 'handoff' });
  resolveGetNote();
  await linkPromise;

  assert.equal(toastErrors.length, 0, `Unexpected error toasts: ${toastErrors.join('; ')}`);
  assert.equal(savedCalls.length, 1);
  assert.ok(savedCalls[0].content.includes('items: [FEAT-120]'), 'Must link originating ticket FEAT-120');
  assert.equal(savedCalls[0].content.includes('FEAT-999'), false, 'Must never write newly switched ticket ID');
  assert.ok(hostEl.innerHTML.includes('data-ctx-item-id="FEAT-999"'), 'Active strip must remain on FEAT-999');

  // 3. Mid-flight drawer close (clear()) during linkNoteToActiveItem must NOT throw TypeError
  await ctrl.loadForItem({ id: 'FEAT-121', type: 'feature', project: 'handoff' });
  const closeLinkPromise = listeners.get('click')({
    target: {
      closest: (s) => (s === '[data-ctx-link-note]' ? { dataset: { ctxLinkNote: '_shared/doc2.md' } } : null),
    },
  });
  ctrl.clear();
  resolveGetNote();
  await closeLinkPromise;

  assert.equal(toastErrors.length, 0, `Closing drawer mid-flight must not throw: ${toastErrors.join('; ')}`);
  assert.equal(savedCalls.length, 2);
  assert.ok(savedCalls[1].content.includes('items: [FEAT-121]'));
  assert.equal(hostEl.classes.has('hidden'), true, 'Cleared strip must remain hidden');

  // 4. Verify app.js deduplicates cold hydration via shared promise, calls refresh(), and destroys Canvas graph in openItemDrawer
  const appSrc = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  assert.ok(appSrc.includes('let knowledgeNotesHydrationPromise = null;'));
  assert.ok(appSrc.includes('if (knowledgeNotesHydrationPromise) return knowledgeNotesHydrationPromise;'));
  assert.ok(appSrc.includes('linkedContextStripController.refresh().catch(() => {});'));
  const openDrawerIdx = appSrc.indexOf('async function openItemDrawer(');
  const openDrawerSlice = appSrc.slice(openDrawerIdx, openDrawerIdx + 900);
  assert.ok(
    openDrawerSlice.includes('destroyCanvasGraphInstance()'),
    'openItemDrawer must call destroyCanvasGraphInstance() before resetting state.canvasSheet'
  );
});

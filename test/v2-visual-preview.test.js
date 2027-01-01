import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  VISUAL_PREVIEW_MAX_UI_BYTES,
  UI_PREVIEW_CSP,
  UI_VIEWPORTS,
  parseFlowDiffSpec,
  compileFlowDiffToMermaid,
  buildUiPreviewSrcdoc,
  hydrateVisualPreviews,
  rethemeVisualPreviews,
  handleVisualPreviewClick,
} from '../public/js/modules/visual-preview.js';
import { renderMarkdown } from '../public/js/markdown-preview.js';
import { createAppServer } from '../src/server.js';
import { MemoryDbStore } from './helpers/memory-db-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

/* ---------------- Minimal Fake DOM Helpers for Unit Testing ---------------- */

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...cls) {
      for (const c of cls) set.add(c);
    },
    remove(...cls) {
      for (const c of cls) set.delete(c);
    },
    toggle(c, force) {
      if (force === undefined) {
        if (set.has(c)) {
          set.delete(c);
          return false;
        }
        set.add(c);
        return true;
      }
      if (force) set.add(c);
      else set.delete(c);
      return Boolean(force);
    },
    contains(c) {
      return set.has(c);
    },
    toArray() {
      return [...set];
    },
  };
}

function makeVisualBlock({ kind, code, parentId = '' }) {
  const stage = { innerHTML: '', children: [], appendChild(el) { this.children.push(el); } };
  const stageWrap = { classList: makeClassList() };
  const inspector = { innerHTML: '', classList: makeClassList(['hidden']) };
  const sourcePre = { classList: makeClassList(['hidden']) };
  const codeEl = { textContent: code };
  const buttons = [];

  const block = {
    id: '',
    parentElement: parentId ? { id: parentId, parentElement: null } : null,
    dataset: {
      vpKind: kind,
      vpView: 'preview',
      ...(kind === 'flow-diff' ? { vpFlowMode: 'diff' } : {}),
      ...(kind === 'ui-preview' ? { vpViewport: 'desktop' } : {}),
    },
    classList: makeClassList(['md-code-block', 'md-visual-block', `md-${kind}-block`]),
    closest(sel) {
      if (sel.includes('#chatStreamingBubble') && this.parentElement?.id === 'chatStreamingBubble') {
        return this.parentElement;
      }
      if (sel === '.md-visual-block' || sel === `.md-${kind}-block`) return this;
      return null;
    },
    querySelector(sel) {
      if (sel === '.md-visual-source code' || sel === 'code') return codeEl;
      if (sel === '.md-visual-stage') return stage;
      if (sel === '.md-visual-stage-wrap') return stageWrap;
      if (sel === '.md-flow-inspector') return inspector;
      if (sel === '.md-visual-source') return sourcePre;
      if (sel === '.vp-ui-viewport') return stage.vpViewportEl || null;
      return null;
    },
    querySelectorAll(sel) {
      if (sel.startsWith('[data-vp-action=')) {
        const match = sel.match(/="([^"]+)"/);
        const action = match ? match[1] : '';
        return buttons.filter((b) => b.dataset.vpAction === action);
      }
      if (sel === '.vp-flow-node-chip') {
        return buttons.filter((b) => b.dataset.vpAction === 'inspect-node');
      }
      return [];
    },
    _stage: stage,
    _stageWrap: stageWrap,
    _inspector: inspector,
    _sourcePre: sourcePre,
    _buttons: buttons,
  };

  return block;
}

function makeFakeRoot(blocks, { id = '' } = {}) {
  return {
    id,
    parentElement: null,
    closest(sel) {
      if (id && sel.includes(`#${id}`)) return this;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === '.md-visual-block') return blocks;
      return [];
    },
  };
}

/* ---------------- Tests ---------------- */

test('vendored Mermaid v11 assets, LICENSE, zero CDN references, and package.json hygiene', async () => {
  const mermaidEntry = path.join(ROOT, 'public/vendor/mermaid/mermaid.esm.min.mjs');
  const mermaidLicense = path.join(ROOT, 'public/vendor/mermaid/LICENSE');
  const chunksDir = path.join(ROOT, 'public/vendor/mermaid/chunks/mermaid.esm.min');

  assert.equal(fs.existsSync(mermaidEntry), true, 'mermaid.esm.min.mjs must be vendored');
  assert.ok(fs.statSync(mermaidEntry).size > 10_000);
  assert.equal(fs.existsSync(mermaidLicense), true, 'Mermaid LICENSE must be vendored');
  assert.match(fs.readFileSync(mermaidLicense, 'utf8'), /MIT License/i);
  assert.equal(fs.existsSync(chunksDir), true, 'Mermaid ESM chunks dir must exist');

  const chunkFiles = fs.readdirSync(chunksDir);
  assert.ok(chunkFiles.some((f) => f.endsWith('.mjs')));
  assert.equal(
    chunkFiles.some((f) => f.endsWith('.map')),
    false,
    'Source maps must not be vendored'
  );

  // package.json must NOT add mermaid dependency
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies?.mermaid, undefined);
  assert.equal(pkg.devDependencies?.mermaid, undefined);

  // visual-preview.js must have zero external CDN references and use lazy dynamic import()
  const vpSrc = fs.readFileSync(path.join(ROOT, 'public/js/modules/visual-preview.js'), 'utf8');
  assert.doesNotMatch(vpSrc, /cdn\.jsdelivr|unpkg\.com|cdnjs\.cloudflare|esm\.sh/i);
  assert.match(vpSrc, /import\(MERMAID_VENDOR_SPECIFIER\)/);
  assert.match(vpSrc, /\.\.\/\.\.\/vendor\/mermaid\/mermaid\.esm\.min\.mjs/);

  // Static server serves vendored .mjs with JavaScript MIME type
  const store = new MemoryDbStore();
  const server = createAppServer({
    store,
    customConfig: { auth: { passwordHash: '', password: '' }, runnerToken: '' },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const res = await fetch(`http://127.0.0.1:${port}/vendor/mermaid/mermaid.esm.min.mjs`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /application\/javascript/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('flow-diff parser & compiler handle all 5 node kinds, 4 statuses, diff/before/after modes, and sanitization', () => {
  const rawSpec = JSON.stringify({
    title: 'Checkout Pipeline Diff',
    direction: 'LR',
    nodes: [
      {
        id: 'api/v1 "checkout"; %%evil',
        label: 'POST /checkout "v2" %%inject',
        kind: 'endpoint',
        status: 'modified',
        file: 'src/routes/checkout.js',
        symbol: 'handleCheckout',
        before: 'Direct charge',
        after: 'Validates idempotency key first',
      },
      { id: 'check', label: 'Idempotent?', kind: 'decision', status: 'added' },
      { id: 'legacy', label: 'Legacy Queue', kind: 'process', status: 'removed' },
      { id: 'pg', label: 'Orders DB', kind: 'db', status: 'unchanged' },
      { id: 'evt', label: 'order.created', kind: 'event', status: 'added' },
    ],
    edges: [
      { from: 'api/v1 "checkout"; %%evil', to: 'check', label: 'check key', status: 'added' },
      { from: 'api/v1 "checkout"; %%evil', to: 'legacy', label: 'old path', status: 'removed' },
      { from: 'check', to: 'pg', label: 'INSERT', status: 'added' },
      { from: 'pg', to: 'evt', label: 'emit', status: 'modified' },
    ],
  });

  const parsed = parseFlowDiffSpec(rawSpec);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.spec.nodes.length, 5);
  assert.equal(parsed.spec.nodes[0].safeId, 'n0');
  assert.equal(parsed.spec.nodes[1].safeId, 'n1');

  // Diff mode: all 5 shapes + status classes + linkStyle + sanitized labels
  const diff = compileFlowDiffToMermaid(parsed.spec, { mode: 'diff', theme: 'dark' });
  assert.match(diff.code, /^flowchart LR/m);
  assert.ok(diff.code.includes('n0(["~ POST /checkout \'v2\' inject"])'), 'endpoint stadium shape');
  assert.ok(diff.code.includes('n1{"+ Idempotent?"}'), 'decision diamond shape');
  assert.ok(diff.code.includes('n2["- Legacy Queue"]'), 'process rectangle shape');
  assert.ok(diff.code.includes('n3[("Orders DB")]'), 'db cylinder shape');
  assert.ok(diff.code.includes('n4{{"+ order.created"}}'), 'event hexagon shape');
  assert.ok(!diff.code.includes('%%'));
  assert.ok(diff.code.includes('class n0 fd_modified'));
  assert.ok(diff.code.includes('class n1 fd_added'));
  assert.ok(diff.code.includes('class n2 fd_removed'));
  assert.ok(diff.code.includes('class n3 fd_unchanged'));
  assert.ok(diff.code.includes('n0 ==>|"check key"| n1'));
  assert.ok(diff.code.includes('n0 -.->|"old path"| n2'));
  assert.ok(diff.code.includes('linkStyle 0 stroke:#10b981'));
  assert.ok(diff.code.includes('linkStyle 1 stroke:#ef4444'));
  assert.deepEqual(diff.counts, { unchanged: 1, added: 2, modified: 1, removed: 1 });

  // Before mode: excludes added nodes (n1, n4) and added edges
  const before = compileFlowDiffToMermaid(parsed.spec, { mode: 'before', theme: 'light' });
  assert.equal(before.visibleNodes.map((n) => n.id).join(','), 'api/v1 "checkout"; %%evil,legacy,pg');
  assert.ok(!before.code.includes('Idempotent?'));
  assert.ok(!before.code.includes('order.created'));
  assert.ok(before.code.includes('Legacy Queue'));
  assert.ok(before.code.includes('fill:#ffffff'), 'light theme classDef');

  // After mode: excludes removed nodes (n2) and removed edges
  const after = compileFlowDiffToMermaid(parsed.spec, { mode: 'after', theme: 'dark' });
  assert.equal(after.visibleNodes.some((n) => n.id === 'legacy'), false);
  assert.ok(!after.code.includes('Legacy Queue'));
  assert.ok(after.code.includes('Idempotent?'));
  assert.ok(after.code.includes('order.created'));

  // Empty Before (all added) emits safe placeholder instead of broken Mermaid
  const allAdded = parseFlowDiffSpec({
    nodes: [{ id: 'a', label: 'Brand New', kind: 'process', status: 'added' }],
  });
  assert.equal(allAdded.ok, true);
  const emptyBefore = compileFlowDiffToMermaid(allAdded.spec, { mode: 'before' });
  assert.ok(emptyBefore.code.includes('empty(["No nodes existed before this change"])'));

  // Malformed JSON and invalid structures fail gracefully
  assert.equal(parseFlowDiffSpec('{broken json').ok, false);
  assert.equal(parseFlowDiffSpec('{}').ok, false);
  assert.equal(parseFlowDiffSpec('{"nodes": []}').ok, false);
  assert.equal(
    parseFlowDiffSpec({ nodes: Array.from({ length: 65 }, (_, i) => ({ id: `n${i}` })) }).ok,
    false
  );
});

test('Mermaid hydration lazy-loads only when needed, enforces strict config, handles syntax fallback, and re-themes', async () => {
  let loaderCalls = 0;
  const initCalls = [];
  const renderCalls = [];

  const fakeMermaidLoader = async () => {
    loaderCalls += 1;
    return {
      initialize(cfg) {
        initCalls.push(cfg);
      },
      async render(id, code) {
        renderCalls.push({ id, code });
        if (code.includes('INVALID_SYNTAX')) {
          throw new Error('Parse error on line 1');
        }
        return { svg: `<svg data-render-id="${id}"><g class="node" id="flowchart-n0-1"></g></svg>` };
      },
    };
  };

  // 1. UI-preview-only container must NOT load Mermaid
  const uiOnlyBlock = makeVisualBlock({ kind: 'ui-preview', code: '<div>Hello</div>' });
  const uiRoot = makeFakeRoot([uiOnlyBlock]);
  await hydrateVisualPreviews(uiRoot, { theme: 'dark', mermaidLoader: fakeMermaidLoader });
  assert.equal(loaderCalls, 0, 'Mermaid must not load when only ui-preview blocks exist');

  // 2. Mermaid block loads Mermaid with strict security config
  const okMermaid = makeVisualBlock({ kind: 'mermaid', code: 'graph LR\n  A --> B' });
  const badMermaid = makeVisualBlock({ kind: 'mermaid', code: 'INVALID_SYNTAX' });
  const root = makeFakeRoot([okMermaid, badMermaid]);

  await hydrateVisualPreviews(root, { theme: 'dark', mermaidLoader: fakeMermaidLoader });
  assert.equal(loaderCalls, 2);
  assert.equal(initCalls[0].startOnLoad, false);
  assert.equal(initCalls[0].securityLevel, 'strict');
  assert.equal(initCalls[0].htmlLabels, false);
  assert.equal(initCalls[0].theme, 'dark');

  assert.ok(okMermaid._stage.innerHTML.includes('<svg'));
  assert.equal(okMermaid._sourcePre.classList.contains('hidden'), true);

  // Syntax error fallback shows inline error banner and reveals source
  assert.ok(badMermaid._stage.innerHTML.includes('vp-error-banner'));
  assert.ok(badMermaid._stage.innerHTML.includes('Parse error on line 1'));
  assert.equal(badMermaid._sourcePre.classList.contains('hidden'), false);

  // 3. Re-theming switches Mermaid to 'default' for light theme
  await rethemeVisualPreviews('light', [root], { mermaidLoader: fakeMermaidLoader });
  assert.equal(initCalls[initCalls.length - 1].theme, 'default');
  assert.equal(initCalls[initCalls.length - 1].securityLevel, 'strict');
  assert.equal(initCalls[initCalls.length - 1].htmlLabels, false);
});

test('flow-diff interactive mode switching, Preview/Source toggle, and clickable Node Contract Inspector work via delegated clicks', async () => {
  const renderedCodes = [];
  const fakeMermaidLoader = async () => ({
    initialize() {},
    async render(id, code) {
      renderedCodes.push(code);
      return { svg: `<svg id="${id}"><g class="node" id="flowchart-n0-9"></g></svg>` };
    },
  });

  const specJson = JSON.stringify({
    nodes: [
      {
        id: 'server',
        label: 'POST /api/items',
        kind: 'endpoint',
        status: 'modified',
        file: 'src/server.js',
        symbol: 'createItem',
        before: 'No validation',
        after: 'Validates payload schema',
      },
      { id: 'worker', label: 'Async Queue', kind: 'event', status: 'added' },
    ],
    edges: [{ from: 'server', to: 'worker', label: 'enqueue', status: 'added' }],
  });

  const block = makeVisualBlock({ kind: 'flow-diff', code: specJson });
  const root = makeFakeRoot([block]);
  await hydrateVisualPreviews(root, { theme: 'dark', mermaidLoader: fakeMermaidLoader });
  assert.equal(renderedCodes.length, 1);
  assert.ok(renderedCodes[0].includes('Async Queue'));

  // Click "Before" mode tab
  const beforeBtn = {
    dataset: { vpAction: 'flow-mode', vpValue: 'before' },
    closest(sel) {
      if (sel === '[data-vp-action]') return this;
      if (sel === '.md-visual-block') return block;
      return null;
    },
  };
  await handleVisualPreviewClick(
    { target: beforeBtn, preventDefault() {}, stopPropagation() {} },
    root,
    { theme: 'dark', mermaidLoader: fakeMermaidLoader }
  );
  assert.equal(block.dataset.vpFlowMode, 'before');
  assert.equal(renderedCodes.length, 2);
  assert.equal(renderedCodes[1].includes('Async Queue'), false);

  // Click directly on rendered SVG node group (flowchart-n0-9) to open Node Contract Inspector
  const svgNodeTarget = {
    getAttribute(attr) {
      return attr === 'id' ? 'flowchart-n0-9' : null;
    },
    closest(sel) {
      if (sel === '.md-flow-diff-block') return block;
      if (sel === '.md-visual-stage') return block._stage;
      if (sel === 'g.node, [data-id]') return this;
      return null;
    },
  };
  await handleVisualPreviewClick(
    { target: svgNodeTarget, preventDefault() {}, stopPropagation() {} },
    root
  );
  assert.equal(block._inspector.classList.contains('hidden'), false);
  assert.ok(block._inspector.innerHTML.includes('POST /api/items'));
  assert.ok(block._inspector.innerHTML.includes('data-file-path="src/server.js"'));
  assert.ok(block._inspector.innerHTML.includes('createItem'));
  assert.ok(block._inspector.innerHTML.includes('No validation'));
  assert.ok(block._inspector.innerHTML.includes('Validates payload schema'));

  // Click close inspector button
  const closeBtn = {
    dataset: { vpAction: 'close-inspector' },
    closest(sel) {
      if (sel === '[data-vp-action]') return this;
      if (sel === '.md-visual-block') return block;
      return null;
    },
  };
  await handleVisualPreviewClick(
    { target: closeBtn, preventDefault() {}, stopPropagation() {} },
    root
  );
  assert.equal(block._inspector.classList.contains('hidden'), true);

  // Toggle Preview -> Source
  const sourceBtn = {
    dataset: { vpAction: 'view', vpValue: 'source' },
    closest(sel) {
      if (sel === '[data-vp-action]') return this;
      if (sel === '.md-visual-block') return block;
      return null;
    },
  };
  await handleVisualPreviewClick(
    { target: sourceBtn, preventDefault() {}, stopPropagation() {} },
    root
  );
  assert.equal(block._stageWrap.classList.contains('hidden'), true);
  assert.equal(block._sourcePre.classList.contains('hidden'), false);
});

test('ui-preview enforces empty sandbox="", strict inner CSP, script stripping, 32 KB UTF-8 cap, and viewports', async () => {
  assert.equal(VISUAL_PREVIEW_MAX_UI_BYTES, 32768);
  assert.deepEqual(UI_VIEWPORTS, { desktop: 960, tablet: 640, mobile: 375 });
  assert.equal(
    UI_PREVIEW_CSP,
    "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; script-src 'none'"
  );

  // Strips <script> and competing CSP meta while injecting strict inner CSP
  const rawHtml =
    '<meta http-equiv="Content-Security-Policy" content="default-src *"><style>.card{padding:12px}</style><div class="card">Hello</div><script>alert(1)</script>';
  const built = buildUiPreviewSrcdoc(rawHtml, { theme: 'light' });
  assert.equal(built.ok, true);
  assert.ok(built.srcdoc.includes(`content="${UI_PREVIEW_CSP}"`));
  assert.ok(built.srcdoc.includes('data-theme="light"'));
  assert.ok(built.srcdoc.includes('<div class="card">Hello</div>'));
  assert.equal(built.srcdoc.includes('<script>'), false);
  assert.equal(built.srcdoc.includes('alert(1)'), false);
  assert.equal(built.srcdoc.includes('default-src *'), false);

  // Exact 32 KB boundary vs 32 KB + 1 byte (including multi-byte UTF-8)
  const exact32k = 'a'.repeat(VISUAL_PREVIEW_MAX_UI_BYTES);
  assert.equal(buildUiPreviewSrcdoc(exact32k).ok, true);
  const over32k = 'a'.repeat(VISUAL_PREVIEW_MAX_UI_BYTES + 1);
  const overRes = buildUiPreviewSrcdoc(over32k);
  assert.equal(overRes.ok, false);
  assert.equal(overRes.oversized, true);

  const multiByteOver = '€'.repeat(Math.floor(VISUAL_PREVIEW_MAX_UI_BYTES / 3) + 1);
  assert.equal(buildUiPreviewSrcdoc(multiByteOver).ok, false);

  // Hydrated ui-preview mounts sandbox="" iframe (never allow-scripts or allow-same-origin)
  const uiBlock = makeVisualBlock({ kind: 'ui-preview', code: '<button>Click</button>' });
  const oversizedBlock = makeVisualBlock({ kind: 'ui-preview', code: over32k });
  const root = makeFakeRoot([uiBlock, oversizedBlock]);

  await hydrateVisualPreviews(root, { theme: 'dark' });
  assert.ok(uiBlock._stage.innerHTML.includes('sandbox=""'));
  assert.equal(uiBlock._stage.innerHTML.includes('allow-scripts'), false);
  assert.equal(uiBlock._stage.innerHTML.includes('allow-same-origin'), false);
  assert.ok(uiBlock._stage.innerHTML.includes('is-desktop'));

  // Oversized block shows error banner + source and does NOT mount an iframe
  assert.ok(oversizedBlock._stage.innerHTML.includes('vp-error-banner'));
  assert.equal(oversizedBlock._stage.innerHTML.includes('<iframe'), false);
  assert.equal(oversizedBlock._sourcePre.classList.contains('hidden'), false);

  // Viewport & theme toggles
  const mobileBtn = {
    dataset: { vpAction: 'viewport', vpValue: 'mobile' },
    closest(sel) {
      if (sel === '[data-vp-action]') return this;
      if (sel === '.md-visual-block') return uiBlock;
      return null;
    },
  };
  await handleVisualPreviewClick({ target: mobileBtn, preventDefault() {}, stopPropagation() {} }, root);
  assert.equal(uiBlock.dataset.vpViewport, 'mobile');
  assert.ok(uiBlock._stage.innerHTML.includes('is-mobile'));

  const lightBtn = {
    dataset: { vpAction: 'ui-theme', vpValue: 'light' },
    closest(sel) {
      if (sel === '[data-vp-action]') return this;
      if (sel === '.md-visual-block') return uiBlock;
      return null;
    },
  };
  await handleVisualPreviewClick({ target: lightBtn, preventDefault() {}, stopPropagation() {} }, root);
  assert.equal(uiBlock.dataset.vpUiTheme, 'light');
  assert.ok(uiBlock._stage.innerHTML.includes('data-theme=&quot;light&quot;'));
});

test('hydrateVisualPreviews skips partial hydration inside #chatStreamingBubble', async () => {
  let loaderCalls = 0;
  const fakeLoader = async () => {
    loaderCalls += 1;
    return { initialize() {}, async render() { return { svg: '<svg/>' }; } };
  };

  const blockInStream = makeVisualBlock({
    kind: 'mermaid',
    code: 'graph TD\n  A --> B',
    parentId: 'chatStreamingBubble',
  });
  const streamRoot = makeFakeRoot([blockInStream], { id: 'chatStreamingBubble' });

  const res = await hydrateVisualPreviews(streamRoot, { mermaidLoader: fakeLoader });
  assert.equal(res.hydrated, 0);
  assert.equal(loaderCalls, 0);
  assert.equal(blockInStream._stage.innerHTML, '');

  // Also skips when a non-streaming root contains a descendant inside #chatStreamingBubble
  const wrapperRoot = makeFakeRoot([blockInStream]);
  const res2 = await hydrateVisualPreviews(wrapperRoot, { mermaidLoader: fakeLoader });
  assert.equal(res2.hydrated, 0);
  assert.equal(res2.skipped, 1);
  assert.equal(loaderCalls, 0);
});

test('renderMarkdown emits CSP-safe visual preview containers for flow-diff, mermaid, ui-preview, and html-preview', () => {
  const md = [
    '```flow-diff',
    '{"nodes":[{"id":"a","label":"API","kind":"endpoint","status":"added"}]}',
    '```',
    '',
    '```mermaid',
    'sequenceDiagram',
    '  Alice->>Bob: Hi',
    '```',
    '',
    '```ui-preview',
    '<div class="box">Preview</div>',
    '```',
    '',
    '```html-preview',
    '<section>Legacy Alias</section>',
    '```',
  ].join('\n');

  const html = renderMarkdown(md);
  assert.ok(html.includes('md-flow-diff-block'));
  assert.ok(html.includes('md-mermaid-block'));
  assert.ok(html.includes('md-ui-preview-block'));
  assert.ok(html.includes('data-vp-action="flow-mode"'));
  assert.ok(html.includes('data-vp-action="viewport"'));
  assert.ok(html.includes('data-vp-action="ui-theme"'));
  assert.ok(html.includes('data-vp-action="view"'));
  assert.ok(html.includes('data-vp-action="expand"'));
  assert.ok(html.includes('md-flow-inspector hidden'));
  assert.ok(html.includes('data-lang="html-preview"'));
  // Strictly CSP-compliant: zero inline event handlers
  assert.ok(!/\son[a-z]+\s*=/i.test(html));
});

test('visual-preview resolves light and dark polarity across all curated themes (FEAT-055)', async () => {
  const spec = parseFlowDiffSpec({
    nodes: [{ id: 'a', label: 'Service', kind: 'process', status: 'unchanged' }],
  });
  assert.equal(spec.ok, true);

  // Light curated palettes -> light flow-diff classDefs & light ui-preview srcdoc
  for (const lightTheme of ['light', 'sage-linen', 'gruvbox-light']) {
    const compiled = compileFlowDiffToMermaid(spec.spec, { mode: 'diff', theme: lightTheme });
    assert.ok(
      compiled.code.includes('fill:#ffffff'),
      `Expected light classDef for ${lightTheme}`
    );

    const built = buildUiPreviewSrcdoc('<div>Hi</div>', { theme: lightTheme });
    assert.equal(built.ok, true);
    assert.ok(
      built.srcdoc.includes('data-theme="light"'),
      `Expected data-theme="light" srcdoc for ${lightTheme}`
    );
  }

  // Dark curated palettes -> dark flow-diff classDefs & dark ui-preview srcdoc
  for (const darkTheme of ['dark', 'nordic-frost', 'gruvbox-dark']) {
    const compiled = compileFlowDiffToMermaid(spec.spec, { mode: 'diff', theme: darkTheme });
    assert.ok(
      compiled.code.includes('fill:#181c28'),
      `Expected dark classDef for ${darkTheme}`
    );

    const built = buildUiPreviewSrcdoc('<div>Hi</div>', { theme: darkTheme });
    assert.equal(built.ok, true);
    assert.ok(
      built.srcdoc.includes('data-theme="dark"'),
      `Expected data-theme="dark" srcdoc for ${darkTheme}`
    );
  }

  // Omitted theme falls back to document.documentElement.dataset.themeMode / dataset.theme
  const prevDoc = globalThis.document;
  try {
    globalThis.document = { documentElement: { dataset: { theme: 'sage-linen', themeMode: 'light' } } };
    assert.ok(buildUiPreviewSrcdoc('<div>Auto</div>', { theme: '' }).srcdoc.includes('data-theme="light"'));
    globalThis.document = { documentElement: { dataset: { theme: 'gruvbox-light' } } };
    assert.ok(buildUiPreviewSrcdoc('<div>Auto</div>', { theme: '' }).srcdoc.includes('data-theme="light"'));
    globalThis.document = { documentElement: { dataset: { theme: 'nordic-frost', themeMode: 'dark' } } };
    assert.ok(buildUiPreviewSrcdoc('<div>Auto</div>', { theme: '' }).srcdoc.includes('data-theme="dark"'));
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }

  // rethemeVisualPreviews maps curated light palettes to Mermaid 'default' and dark palettes to 'dark'
  const initThemes = [];
  const fakeLoader = async () => ({
    initialize(cfg) {
      initThemes.push(cfg.theme);
    },
    async render(id) {
      return { svg: `<svg id="${id}"></svg>` };
    },
  });

  const block = makeVisualBlock({ kind: 'mermaid', code: 'graph LR\n  A --> B' });
  const root = makeFakeRoot([block]);

  const sageRes = await rethemeVisualPreviews('sage-linen', [root], { mermaidLoader: fakeLoader });
  assert.equal(sageRes.theme, 'light');
  assert.equal(initThemes[initThemes.length - 1], 'default');

  const gruvLightRes = await rethemeVisualPreviews('gruvbox-light', [root], { mermaidLoader: fakeLoader });
  assert.equal(gruvLightRes.theme, 'light');
  assert.equal(initThemes[initThemes.length - 1], 'default');

  const nordicRes = await rethemeVisualPreviews('nordic-frost', [root], { mermaidLoader: fakeLoader });
  assert.equal(nordicRes.theme, 'dark');
  assert.equal(initThemes[initThemes.length - 1], 'dark');

  const gruvDarkRes = await rethemeVisualPreviews('gruvbox-dark', [root], { mermaidLoader: fakeLoader });
  assert.equal(gruvDarkRes.theme, 'dark');
  assert.equal(initThemes[initThemes.length - 1], 'dark');
});

test('renderMarkdown preserves json, mermaid, flow-diff, and ui-preview blocks after inline triple-backtick mentions (BUG-023)', () => {
  const md = [
    'Use a ```` ```clarify ```` fence for follow-ups, ```` ```flow-diff ```` for diffs, and ```` ```ui-preview ```` for mockups.',
    '',
    '- Step 1: emit ```` ```mermaid ```` or ```json``` metadata.',
    '',
    '```json',
    '{"status": "ok"}',
    '```',
    '',
    '```mermaid',
    'graph TD',
    '  A[Prompt] --> B[Preview]',
    '```',
    '',
    '```flow-diff',
    '{"nodes":[{"id":"n1","label":"Parser","kind":"process","status":"changed"}]}',
    '```',
    '',
    '```ui-preview',
    '<div class="card">Rendered Card</div>',
    '```',
  ].join('\n');

  const html = renderMarkdown(md);
  assert.ok(html.includes('<code>```clarify</code>'), html);
  assert.ok(html.includes('<code>```flow-diff</code>'), html);
  assert.ok(html.includes('<code>```ui-preview</code>'), html);
  assert.ok(html.includes('<code>```mermaid</code>'), html);
  assert.ok(html.includes('<code>json</code>'), html);
  assert.ok(html.includes('<div class="md-code-block" data-lang="json">'), html);
  assert.ok(html.includes('md-mermaid-block'), html);
  assert.ok(html.includes('md-flow-diff-block'), html);
  assert.ok(html.includes('md-ui-preview-block'), html);
  // Strictly CSP-compliant: zero inline event handlers
  assert.ok(!/\son[a-z]+\s*=/i.test(html));

  // Unclosed streaming visual block at EOF must not corrupt preceding visual blocks
  const streamingVisualMd = [
    '```mermaid',
    'graph LR',
    '  Start --> Done',
    '```',
    '',
    '```ui-preview',
    '<div class="partial">Streaming...',
  ].join('\n');

  const streamingHtml = renderMarkdown(streamingVisualMd);
  assert.ok(streamingHtml.includes('md-mermaid-block'), streamingHtml);
  assert.ok(streamingHtml.includes('md-ui-preview-block'), streamingHtml);
  assert.ok(!/\son[a-z]+\s*=/i.test(streamingHtml));
});

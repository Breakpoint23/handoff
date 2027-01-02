import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  MARKDOWN_FORMAT_COMMANDS,
  CONFLUENCE_FORMAT_TOOLBAR_GROUPS,
  applyMarkdownFormat,
  computeMinimalChange,
} from '../public/js/modules/markdown-format.js';
import {
  CM6_VENDOR_SPECIFIER,
  loadCodeMirror,
  resetCodeMirrorLoaderForTest,
  resolveCspNonce,
  normalizeCalloutKind,
  parseWikilinkInner,
  computeLivePreviewDescriptors,
  buildLivePreviewDecorations,
  OBSIDIAN_SLASH_COMMANDS,
  createWikilinkCompletionSource,
  createTagCompletionSource,
  createSlashCompletionSource,
  mountObsidianEditor,
} from '../public/js/modules/obsidian-editor.js';
import {
  createKnowledgeState,
  renderKnowledgeWorkbenchHtml,
  createKnowledgeWorkbenchController,
} from '../public/js/modules/knowledge-ui.js';
import { renderMarkdown } from '../public/js/markdown-preview.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

const ROOT = path.resolve(import.meta.dirname, '..');

/* ---------------- Minimal DOM Mock for Fallback & Mount Tests ---------------- */

function createMockElement(tagName = 'div') {
  const attrs = new Map();
  const listeners = new Map();
  const el = {
    tagName: tagName.toUpperCase(),
    className: '',
    id: '',
    textContent: '',
    value: '',
    readOnly: false,
    spellcheck: true,
    children: [],
    isConnected: true,
    dataset: {},
    _innerHTML: '',
    get innerHTML() {
      return this._innerHTML;
    },
    set innerHTML(val) {
      this._innerHTML = String(val ?? '');
      if (!val) this.children = [];
    },
    setAttribute(name, val) {
      attrs.set(name, String(val));
      if (name.startsWith('data-')) {
        const camel = name
          .slice(5)
          .replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        this.dataset[camel] = String(val);
      }
    },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    dispatchEvent(type, eventObj = {}) {
      const list = listeners.get(type) || [];
      for (const fn of [...list]) fn({ target: this, preventDefault() {}, ...eventObj });
    },
    focus() {
      this._focused = true;
    },
    setSelectionRange(start, end) {
      this._selection = [start, end];
    },
    querySelector(sel) {
      const matchAttr = sel.match(/^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i);
      if (!matchAttr) return null;
      const [, attrName, attrVal] = matchAttr;
      const walk = (node) => {
        for (const ch of node.children || []) {
          const got = ch.getAttribute?.(attrName);
          if (got !== null && (attrVal === undefined || got === attrVal)) return ch;
          const nested = walk(ch);
          if (nested) return nested;
        }
        return null;
      };
      return walk(this);
    },
    querySelectorAll() {
      return [];
    },
  };
  return el;
}

function makeCompletionContext(docText, pos, explicit = false) {
  const lines = docText.split('\n');
  const lineAt = (p) => {
    let off = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const len = lines[i].length;
      if (p <= off + len || i === lines.length - 1) {
        return { number: i + 1, from: off, to: off + len, text: lines[i] };
      }
      off += len + 1;
    }
    return { number: 1, from: 0, to: docText.length, text: docText };
  };
  const line = lineAt(pos);
  const beforeOnLine = line.text.slice(0, pos - line.from);
  return {
    pos,
    explicit,
    state: {
      doc: {
        lineAt,
        sliceString: (a, b) => docText.slice(a, b),
      },
    },
    matchBefore(re) {
      const m = beforeOnLine.match(re);
      if (!m) return null;
      const from = pos - m[0].length;
      return { from, to: pos, text: m[0] };
    },
  };
}

// ============================================================================
// 1. Vendored Self-Hosted CM6 Bundle, Size, MIT LICENSE, CSP & Lazy-Load Checks
// ============================================================================

test('FEAT-119 vendored CodeMirror 6 ESM bundle, gzipped size < 350 KB, MIT LICENSE, CSP hygiene & package.json', async () => {
  const cmEntry = path.join(ROOT, 'public/vendor/codemirror/cm6.esm.min.mjs');
  const cmLicense = path.join(ROOT, 'public/vendor/codemirror/LICENSE');
  const cmDir = path.join(ROOT, 'public/vendor/codemirror');

  assert.equal(fs.existsSync(cmEntry), true, 'cm6.esm.min.mjs must be vendored');
  assert.equal(fs.existsSync(cmLicense), true, 'CodeMirror LICENSE must be vendored');
  assert.match(fs.readFileSync(cmLicense, 'utf8'), /MIT License/i);

  // No source maps committed
  const dirEntries = fs.readdirSync(cmDir);
  assert.equal(
    dirEntries.some((f) => f.endsWith('.map')),
    false,
    'Source maps must not be vendored'
  );

  // Strict < 350 KB gzipped size budget
  const rawBuf = fs.readFileSync(cmEntry);
  const gzipped = zlib.gzipSync(rawBuf, { level: 9 });
  assert.ok(gzipped.length > 30_000, 'CM6 bundle should be non-trivial');
  assert.ok(
    gzipped.length < 350 * 1024,
    `CM6 bundle gzipped size (${gzipped.length} bytes) must be < 350 KB`
  );

  // CSP safety: zero eval / new Function / CDN URLs inside vendored bundle
  const rawSrc = rawBuf.toString('utf8');
  assert.equal(/\beval\s*\(/.test(rawSrc), false, 'Vendored CM6 must not use eval()');
  assert.equal(/\bnew\s+Function\s*\(/.test(rawSrc), false, 'Vendored CM6 must not use new Function()');
  assert.doesNotMatch(rawSrc, /cdn\.jsdelivr|unpkg\.com|cdnjs\.cloudflare|esm\.sh/i);

  // package.json runtime dependencies remain strictly pg + ws
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), ['pg', 'ws']);
  assert.equal(pkg.devDependencies, undefined);

  // Lazy-loading & CSP checks across frontend files
  const editorSrc = fs.readFileSync(path.join(ROOT, 'public/js/modules/obsidian-editor.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');

  assert.equal(CM6_VENDOR_SPECIFIER, '../../vendor/codemirror/cm6.esm.min.mjs');
  assert.match(editorSrc, /import\(CM6_VENDOR_SPECIFIER\)/, 'Must lazy-load CM6 via dynamic import()');
  assert.match(editorSrc, /EditorView\.cspNonce/, 'Must wire EditorView.cspNonce hook');
  assert.doesNotMatch(editorSrc, /cdn\.jsdelivr|unpkg\.com|cdnjs\.cloudflare|esm\.sh/i);
  assert.equal(
    /<[^>]*\son[a-z]+\s*=\s*['"]/i.test(editorSrc),
    false,
    'obsidian-editor.js must have zero inline on* handlers'
  );
  assert.equal(indexHtml.includes('cm6.esm.min.mjs'), false, 'index.html must not eagerly load CM6');
  assert.equal(appSrc.includes('cm6.esm.min.mjs'), false, 'app.js must not statically import CM6');

  // Verify static HTTP server serves /vendor/codemirror/cm6.esm.min.mjs with JS MIME & CSP
  const store = new MemoryDbStore();
  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: '',
  });
  try {
    const res = await fetch(`${baseUrl}/vendor/codemirror/cm6.esm.min.mjs`, {
      headers: { Connection: 'close' },
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /javascript/i);
    const csp = res.headers.get('content-security-policy') || '';
    assert.ok(csp.includes("script-src 'self'"));
    assert.ok(csp.includes("style-src 'self' 'unsafe-inline'"));
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

// ============================================================================
// 2. Real Vendored CM6 Bundle + Live Preview Decorations & Active-Line Reveal
// ============================================================================

test('FEAT-119 real vendored CM6 bundle builds valid Live Preview DecorationSet and reveals raw syntax on active line', async () => {
  resetCodeMirrorLoaderForTest();
  const cm = await loadCodeMirror();

  assert.equal(typeof cm.EditorState?.create, 'function');
  assert.equal(typeof cm.EditorView, 'function');
  assert.ok(cm.EditorView.cspNonce, 'EditorView.cspNonce facet must exist');
  assert.equal(typeof cm.autocompletion, 'function');
  assert.equal(typeof cm.markdown, 'function');
  assert.equal(typeof cm.search, 'function');

  // Verify resolveCspNonce works with explicit value and global fallback
  assert.equal(resolveCspNonce('nonce-abc'), 'nonce-abc');
  globalThis.__HANDOFF_CSP_NONCE__ = 'global-nonce-xyz';
  try {
    assert.equal(resolveCspNonce(), 'global-nonce-xyz');
  } finally {
    delete globalThis.__HANDOFF_CSP_NONCE__;
  }

  const sampleDoc = [
    '---',
    'title: "Live Preview Test"',
    'tags: [obsidian]',
    '---',
    '# Architecture Heading',
    '',
    'This has **bold**, *italic*, ~~strike~~, `inline_code`, and #architecture (not #123 or #6366f1).',
    'Link to [[projects/handoff/arch|Arch Doc]] and [[missing-note]] and [[glossary#Terms]].',
    '- [ ] Open task',
    '- [x] Completed task',
    '',
    '> [!tip] Pro Tip',
    '> Callout body with **emphasis** and [[projects/handoff/arch]].',
    '',
    '```markdown',
    '# Fenced heading must NOT decorate',
    '- [ ] Fenced task must NOT decorate',
    '[[not-a-wikilink]]',
    '> [!note] Fenced callout',
    '```',
  ].join('\n');

  const known = new Set(['projects/handoff/arch', 'glossary']);
  const hasNote = (t) => known.has(String(t || '').toLowerCase());

  // Cursor on line 5 (# Architecture Heading): line 5 reveals raw syntax, while all other lines render Live Preview
  const descriptorsLine5 = computeLivePreviewDescriptors(sampleDoc, new Set([5]), { hasNote });

  // Frontmatter lines 1..4 get frontmatter class
  const fmLines = descriptorsLine5.filter((d) => d.type === 'line' && d.className === 'cm-obsidian-frontmatter-line');
  assert.equal(fmLines.length, 4);

  // Active line 5 (# Architecture Heading) reveals `# ` as syntax marker instead of hiding it
  const line5From = sampleDoc.indexOf('# Architecture Heading');
  assert.ok(
    descriptorsLine5.some((d) => d.type === 'line' && d.from === line5From && d.className.includes('cm-obsidian-h1'))
  );
  assert.equal(
    descriptorsLine5.some((d) => d.type === 'hide' && d.from === line5From),
    false,
    'Active heading line must reveal raw # prefix'
  );
  assert.ok(
    descriptorsLine5.some((d) => d.type === 'mark' && d.from === line5From && d.className === 'cm-obsidian-syntax-marker')
  );

  // Non-active line 5 (cursor moved to line 1): heading `# ` is hidden!
  const descriptorsLine1 = computeLivePreviewDescriptors(sampleDoc, new Set([1]), { hasNote });
  assert.ok(
    descriptorsLine1.some((d) => d.type === 'hide' && d.from === line5From && d.to === line5From + 2),
    'Non-active heading line must hide # prefix'
  );

  // Non-active line 7: bold, italic, strike, inline code, #architecture tag (and NOT #123 or #6366f1)
  assert.ok(descriptorsLine1.some((d) => d.type === 'mark' && d.className === 'cm-obsidian-strong'));
  assert.ok(descriptorsLine1.some((d) => d.type === 'mark' && d.className === 'cm-obsidian-em'));
  assert.ok(descriptorsLine1.some((d) => d.type === 'mark' && d.className === 'cm-obsidian-strike'));
  assert.ok(descriptorsLine1.some((d) => d.type === 'mark' && d.className === 'cm-obsidian-code'));
  const tagMarks = descriptorsLine1.filter((d) => d.type === 'mark' && d.className === 'cm-obsidian-tag');
  assert.equal(tagMarks.length, 1, 'Only #architecture should be marked as tag (not #123 or #6366f1)');
  assert.equal(sampleDoc.slice(tagMarks[0].from, tagMarks[0].to), '#architecture');

  // Non-active line 8: clickable wikilink widgets (resolved vs unresolved + heading)
  const wikilinks = descriptorsLine1.filter((d) => d.type === 'wikilink');
  assert.equal(wikilinks.length, 4, '3 wikilinks on line 8 + 1 inside callout body');
  assert.equal(wikilinks[0].target, 'projects/handoff/arch');
  assert.equal(wikilinks[0].displayLabel, 'Arch Doc');
  assert.equal(wikilinks[0].resolved, true);
  assert.equal(wikilinks[1].target, 'missing-note');
  assert.equal(wikilinks[1].resolved, false);
  assert.equal(wikilinks[2].target, 'glossary');
  assert.equal(wikilinks[2].heading, 'Terms');

  // Active cursor on line 8 reveals raw [[wikilink]] syntax instead of replacing with widget
  const descriptorsLine8 = computeLivePreviewDescriptors(sampleDoc, new Set([8]), { hasNote });
  const line8From = sampleDoc.indexOf('Link to [[projects/handoff/arch');
  const line8To = sampleDoc.indexOf('\n', line8From);
  assert.equal(
    descriptorsLine8.some((d) => d.type === 'wikilink' && d.from >= line8From && d.to <= line8To),
    false,
    'Active cursor line must reveal raw [[wikilink]] syntax'
  );
  assert.ok(
    descriptorsLine8.some(
      (d) => d.type === 'mark' && d.className.includes('cm-obsidian-wikilink-raw') && d.from >= line8From
    )
  );

  // Task checkboxes (open & completed) — fenced task excluded
  const checkboxes = descriptorsLine1.filter((d) => d.type === 'checkbox');
  assert.equal(checkboxes.length, 2, 'Only non-fenced tasks get checkbox widgets');
  assert.equal(checkboxes[0].checked, false);
  assert.equal(checkboxes[1].checked, true);

  // Callout header & continuation body — fenced callout excluded
  const calloutHeads = descriptorsLine1.filter((d) => d.type === 'callout-header');
  assert.equal(calloutHeads.length, 1);
  assert.equal(calloutHeads[0].kind, 'tip');
  assert.equal(calloutHeads[0].title, 'Pro Tip');

  // Verify real CM6 EditorState + buildLivePreviewDecorations compiles cleanly without RangeSet ordering errors
  const cmState = cm.EditorState.create({
    doc: sampleDoc,
    selection: { anchor: 0 },
    extensions: [cm.EditorView.cspNonce.of('test-nonce-123'), cm.EditorState.readOnly.of(true)],
  });
  const decoSet = buildLivePreviewDecorations(cmState, cm, {
    hasNote,
    readOnly: true,
    onOpenWikilink: () => {},
  });
  assert.ok(decoSet.size > 15, 'DecorationSet must contain Live Preview decorations');

  // Inspect widgets created in read-only mode
  let checkboxWidgets = 0;
  let readOnlyCheckboxes = 0;
  let wikilinkWidgets = 0;
  let calloutWidgets = 0;
  const iter = decoSet.iter();
  while (iter.value) {
    const w = iter.value.spec?.widget;
    if (w) {
      if (Object.hasOwn(w, 'checked')) {
        checkboxWidgets += 1;
        if (w.readOnly) readOnlyCheckboxes += 1;
      } else if (Object.hasOwn(w, 'displayLabel')) {
        wikilinkWidgets += 1;
      } else if (Object.hasOwn(w, 'kind')) {
        calloutWidgets += 1;
      }
    }
    iter.next();
  }
  assert.equal(checkboxWidgets, 2);
  assert.equal(readOnlyCheckboxes, 2, 'Read-only mode must lock checkbox widgets');
  assert.equal(wikilinkWidgets, 4);
  assert.equal(calloutWidgets, 1);

  // Verify WeakMap-cached widget classes preserve identity & eq() across rebuilds
  const decoSet2 = buildLivePreviewDecorations(cmState, cm, {
    hasNote,
    readOnly: true,
    onOpenWikilink: () => {},
  });
  const firstWidgets = [];
  const secondWidgets = [];
  for (let it = decoSet.iter(); it.value; it.next()) {
    if (it.value.spec?.widget) firstWidgets.push(it.value.spec.widget);
  }
  for (let it = decoSet2.iter(); it.value; it.next()) {
    if (it.value.spec?.widget) secondWidgets.push(it.value.spec.widget);
  }
  assert.equal(firstWidgets.length, secondWidgets.length);
  for (let i = 0; i < firstWidgets.length; i += 1) {
    assert.equal(
      firstWidgets[i].eq(secondWidgets[i]),
      true,
      'Widget classes must maintain stable identity so CM6 reuses DOM nodes via eq()'
    );
  }

  // Helper sanity checks
  assert.equal(normalizeCalloutKind('danger'), 'caution');
  assert.equal(normalizeCalloutKind('hint'), 'tip');
  assert.deepEqual(parseWikilinkInner('projects/handoff/doc#Section|My Alias'), {
    target: 'projects/handoff/doc',
    heading: 'Section',
    alias: 'My Alias',
    displayLabel: 'My Alias',
  });
});

// ============================================================================
// 3. Custom @codemirror/autocomplete Sources: [[, #, and /
// ============================================================================

test('FEAT-119 [[, #, and / autocomplete sources query /api/knowledge/autocomplete and generate valid CM6 completions', async () => {
  const apiCalls = [];
  const mockApi = {
    async autocompleteKnowledge(params) {
      apiCalls.push(params);
      if (params.type === 'tag') {
        return {
          suggestions: [
            { id: 'tag:architecture', kind: 'tag', title: 'architecture', label: '#architecture' },
            { id: 'tag:obsidian', kind: 'tag', title: 'obsidian', label: '#obsidian' },
          ],
        };
      }
      return {
        suggestions: [
          {
            id: 'note:projects/handoff/arch.md',
            kind: 'note',
            project: 'handoff',
            title: 'Architecture',
            path: 'projects/handoff/arch.md',
          },
          {
            id: 'item:FEAT-119',
            kind: 'item',
            project: 'handoff',
            title: 'CM6 Live Preview Editor',
          },
          {
            id: 'code:handoff:public/js/modules/obsidian-editor.js',
            kind: 'code',
            project: 'handoff',
            title: 'obsidian-editor.js',
            path: 'public/js/modules/obsidian-editor.js',
          },
          {
            id: 'tag:ignored-in-wikilink',
            kind: 'tag',
            title: 'ignored-in-wikilink',
          },
        ],
      };
    },
  };

  const getContext = () => ({
    project: 'handoff',
    notes: [
      {
        path: '_shared/LOCAL.md',
        title: 'Local Unindexed Note',
        frontmatter: { tags: ['local-tag'] },
        body: '# Local\nBody with #body-tag',
      },
    ],
    items: [
      { id: 'BUG-042', title: 'Fix sync edge case', type: 'bug', status: 'todo' },
      { id: 'AGENT-HANDOFF', title: 'System Agent', type: 'agent', status: 'in_progress' },
    ],
  });

  // 1. [[ wikilink autocomplete (notes + items + code, excluding tags & agent channels)
  const wikiSource = createWikilinkCompletionSource({ api: mockApi, getContext });
  const wikiRes = await wikiSource(makeCompletionContext('See [[', 6));
  assert.ok(wikiRes, '[[ must produce autocomplete result');
  assert.equal(wikiRes.from, 6);
  const labels = wikiRes.options.map((o) => o.label);
  assert.ok(labels.includes('Architecture'), 'Must include API vault note');
  assert.ok(labels.includes('FEAT-119'), 'Must include API ticket item');
  assert.ok(labels.includes('obsidian-editor.js'), 'Must include API code file');
  assert.ok(labels.includes('Local Unindexed Note'), 'Must include local note fallback');
  assert.ok(labels.includes('BUG-042'), 'Must include local item fallback');
  assert.equal(labels.includes('AGENT-HANDOFF'), false, 'System agent channels must be excluded');
  assert.equal(labels.includes('ignored-in-wikilink'), false, 'Tags must not appear in [[ wikilinks');

  // Verify closing `]]` is appended when missing, and NOT duplicated when already present
  const archOpt = wikiRes.options.find((o) => o.label === 'Architecture');
  assert.equal(archOpt.apply, 'projects/handoff/arch]]');

  const wikiWithClose = await wikiSource(makeCompletionContext('See [[arch]]', 10));
  const archOptClosed = wikiWithClose.options.find((o) => o.label === 'Architecture');
  assert.equal(archOptClosed.apply, 'projects/handoff/arch', 'Must not duplicate existing closing ]]');

  // Does not hijack heading/alias inside [[note#... or [[note|...
  assert.equal(await wikiSource(makeCompletionContext('[[arch#Head', 11)), null);
  assert.equal(await wikiSource(makeCompletionContext('[[arch|Alias', 12)), null);

  // 2. # tag autocomplete
  const tagSource = createTagCompletionSource({ api: mockApi, getContext });
  const tagRes = await tagSource(makeCompletionContext('Tagged with #', 13));
  assert.ok(tagRes, '# must produce tag completions');
  assert.equal(tagRes.from, 12);
  const tagLabels = tagRes.options.map((o) => o.label);
  assert.ok(tagLabels.includes('#architecture'));
  assert.ok(tagLabels.includes('#obsidian'));
  assert.ok(tagLabels.includes('#local-tag'));
  assert.ok(tagLabels.includes('#body-tag'));

  // Must NOT trigger inside [[note#heading or Markdown ## headings
  assert.equal(await tagSource(makeCompletionContext('[[arch#sec', 10)), null);
  assert.equal(await tagSource(makeCompletionContext('##', 2)), null);

  // 3. / slash command autocomplete (ADR, callout, Mermaid, ticket snippets)
  const slashSource = createSlashCompletionSource();
  const slashAll = slashSource(makeCompletionContext('/', 1));
  assert.ok(slashAll, '/ at start of line must trigger slash commands');
  assert.equal(slashAll.from, 0);
  const cmdNames = slashAll.options.map((o) => o.label);
  assert.ok(cmdNames.includes('/adr'));
  assert.ok(cmdNames.includes('/callout'));
  assert.ok(cmdNames.includes('/mermaid'));
  assert.ok(cmdNames.includes('/ticket'));
  assert.equal(OBSIDIAN_SLASH_COMMANDS.length >= 6, true);

  const slashMermaid = slashSource(makeCompletionContext('Diagram: /mer', 13));
  assert.ok(slashMermaid);
  assert.equal(slashMermaid.from, 9);
  assert.equal(slashMermaid.options.length, 1);
  assert.equal(slashMermaid.options[0].label, '/mermaid');
  assert.ok(slashMermaid.options[0].apply.includes('```mermaid'));

  const slashAdr = slashSource(makeCompletionContext('/adr', 4));
  assert.ok(slashAdr.options[0].apply.includes('## ADR:'));
  assert.match(slashAdr.options[0].apply, /\d{4}-\d{2}-\d{2}/, 'ADR date placeholder must be populated');

  // Must NOT trigger inside URLs or file paths
  assert.equal(slashSource(makeCompletionContext('https://example.com/adr', 23)), null);
  assert.equal(slashSource(makeCompletionContext('src/routes/knowledge', 20)), null);

  assert.ok(apiCalls.some((c) => c.type === 'all'));
  assert.ok(apiCalls.some((c) => c.type === 'tag'));
});

// ============================================================================
// 4. Clean Fallback to <textarea> + renderMarkdown() when CM6 Fails to Load
// ============================================================================

test('FEAT-119 mountObsidianEditor cleanly falls back to <textarea> when vendored CM6 fails to load', async () => {
  const prevDocument = globalThis.document;
  globalThis.document = {
    createElement: (tag) => createMockElement(tag),
  };

  try {
    const hostEl = createMockElement('div');
    const changes = [];
    let saveCalls = 0;
    let fallbackErr = null;

    const editor = await mountObsidianEditor(hostEl, {
      value: '# Fallback Note\n- [ ] Task',
      mode: 'live',
      readOnly: false,
      onChange: (val) => changes.push(val),
      onSave: () => {
        saveCalls += 1;
      },
      onFallback: (err) => {
        fallbackErr = err;
      },
      loadCm6: async () => {
        throw new Error('Simulated CM6 404 network error');
      },
    });

    assert.equal(editor.backend, 'fallback');
    assert.ok(fallbackErr instanceof Error);
    assert.equal(editor.getValue(), '# Fallback Note\n- [ ] Task');

    const notice = hostEl.querySelector('[data-kn-cm6-fallback-notice]');
    const textarea = hostEl.querySelector('[data-kn-fallback-editor]');
    assert.ok(notice, 'Fallback notice must be rendered');
    assert.ok(notice.textContent.includes('Simulated CM6 404 network error'));
    assert.ok(textarea, 'Fallback textarea must be rendered');
    assert.equal(textarea.readOnly, false);

    // Typing triggers onChange
    textarea.value = '# Fallback Note\n- [x] Task';
    textarea.dispatchEvent('input');
    assert.deepEqual(changes, ['# Fallback Note\n- [x] Task']);

    // Cmd/Ctrl+S triggers onSave
    textarea.dispatchEvent('keydown', { metaKey: true, key: 's' });
    assert.equal(saveCalls, 1);

    // Programmatic setValue does NOT trigger spurious onChange
    editor.setValue('# Updated from YAML Properties');
    assert.equal(editor.getValue(), '# Updated from YAML Properties');
    assert.equal(changes.length, 1);

    // Read-only toggle updates textarea.readOnly
    editor.setReadOnly(true);
    assert.equal(textarea.readOnly, true);

    // Reading view fallback continues rendering via renderMarkdown()
    const rendered = renderMarkdown(editor.getValue(), { obsidian: { stripFrontmatter: true } });
    assert.ok(rendered.includes('Updated from YAML Properties'));

    editor.destroy();
    assert.equal(hostEl.children.length, 0);
  } finally {
    globalThis.document = prevDocument;
  }
});

// ============================================================================
// 5. Knowledge Workbench Integration: 3-Mode Toggle, Lazy Load, Read-Only & If-Match
// ============================================================================

test('FEAT-119 knowledge-ui integrates Confluence Reading <-> Edit lifecycle, lazy CM6 preload, read-only lock, and If-Match save', async () => {
  // 1. HTML integrates Reading default ('Edit' CTA), Edit mode ('Save'/'Done' + Source Mode in '⋯' menu), and read-only lock
  const state = {
    view: 'knowledge',
    project: 'handoff',
    projects: [{ slug: 'handoff', name: 'Handoff' }],
    items: [{ id: 'FEAT-119', title: 'CM6 Editor', type: 'feature', status: 'todo' }],
    knowledge: createKnowledgeState(),
  };

  state.knowledge.status = {
    settings: { initialized: true, vaultName: 'TestVault' },
    syncState: {},
    stats: {},
  };
  state.knowledge.activeNote = {
    path: 'projects/handoff/live-note.md',
    zone: 'project',
    project: 'handoff',
    title: 'Live Note',
    rev_sha: 'rev-live-1',
    body: '---\ntitle: "Live Note"\ntags: [editor]\n---\n# Live Note\nHello',
  };
  state.knowledge.notes = [state.knowledge.activeNote];
  state.knowledge.selectedPath = state.knowledge.activeNote.path;
  state.knowledge.draftContent = state.knowledge.activeNote.body;

  // Reading View default renders Edit CTA and Source Mode in '⋯' menu (no crowded 3-segment toggle)
  state.knowledge.viewMode = 'reading';
  const readingHtml = renderKnowledgeWorkbenchHtml(state.knowledge, {
    projects: state.projects,
    activeProject: 'handoff',
  });
  assert.ok(readingHtml.includes('data-kn-action="enter-edit"'));
  assert.ok(readingHtml.includes('data-kn-view-mode="source"'));
  assert.equal(readingHtml.includes('data-kn-action="done-editing"'), false);

  // Live Preview Edit mode renders Save/Done, Source Mode in '⋯' menu, CM6 host, and no conflicting inline title <input>
  state.knowledge.viewMode = 'live';
  const liveHtml = renderKnowledgeWorkbenchHtml(state.knowledge, {
    projects: state.projects,
    activeProject: 'handoff',
  });
  assert.ok(liveHtml.includes('data-kn-action="save-note"'));
  assert.ok(liveHtml.includes('data-kn-action="done-editing"'));
  assert.ok(liveHtml.includes('data-kn-view-mode="source"'));
  assert.ok(liveHtml.includes('data-knowledge-editor-host="1"'));
  assert.ok(liveHtml.includes('data-editor-mode="live"'));
  assert.ok(liveHtml.includes('data-readonly="0"'));

  // Source mode exposes Live Preview & Reading View inside the '⋯' page menu
  state.knowledge.viewMode = 'source';
  const sourceHtml = renderKnowledgeWorkbenchHtml(state.knowledge, {
    projects: state.projects,
    activeProject: 'handoff',
  });
  assert.ok(sourceHtml.includes('data-kn-view-mode="live"'));
  assert.ok(sourceHtml.includes('data-kn-view-mode="reading"'));
  assert.ok(sourceHtml.includes('data-editor-mode="source"'));
  state.knowledge.viewMode = 'live';

  // 2. Controller lazy-loads CM6 strictly on first Knowledge tab render (NOT at construction)
  let preloadCalls = 0;
  const mountCalls = [];
  const savedCalls = [];
  let destroyedCount = 0;

  const editorHostMock = createMockElement('div');
  const fakeContainer = {
    _html: '',
    get innerHTML() {
      return this._html;
    },
    set innerHTML(v) {
      this._html = v;
    },
    querySelector(sel) {
      if (sel === '[data-knowledge-editor-host]') return editorHostMock;
      return null;
    },
    querySelectorAll() {
      return [];
    },
    contains() {
      return false;
    },
  };

  const controller = createKnowledgeWorkbenchController({
    api: {
      async saveKnowledgeNote(notePath, data, opts) {
        savedCalls.push({ notePath, data, opts });
        return {
          note: {
            ...state.knowledge.activeNote,
            rev_sha: 'rev-live-2',
            body: data.content,
          },
        };
      },
    },
    getState: () => state,
    getContainer: () => fakeContainer,
    preloadEditor: async () => {
      preloadCalls += 1;
      return {};
    },
    mountEditor: async (host, opts) => {
      mountCalls.push({ host, opts });
      return {
        backend: 'codemirror',
        getValue: () => opts.value,
        setValue: () => {},
        setMode: () => {},
        destroy: () => {
          destroyedCount += 1;
        },
      };
    },
  });

  // Zero preload before Knowledge tab opens
  assert.equal(preloadCalls, 0, 'CM6 must NOT preload before Knowledge tab opens');

  // First Knowledge render triggers preload strictly once + mounts editor in live mode
  controller.render();
  await new Promise((r) => setImmediate(r));
  assert.equal(preloadCalls, 1, 'CM6 must lazy-load on first Knowledge tab open');
  assert.equal(mountCalls.length, 1);
  assert.equal(mountCalls[0].opts.mode, 'live');
  assert.equal(mountCalls[0].opts.readOnly, false);

  // Typing inside CM6 updates draftContent + dirty state and Cmd+S saves with If-Match
  mountCalls[0].opts.onChange('---\ntitle: "Live Note"\ntags: [editor]\n---\n# Live Note\nEdited in CM6');
  assert.equal(state.knowledge.dirty, true);
  await mountCalls[0].opts.onSave();
  assert.equal(savedCalls.length, 1);
  assert.equal(savedCalls[0].opts.ifMatch, '"rev-live-1"');
  assert.ok(savedCalls[0].data.content.includes('Edited in CM6'));
  assert.equal(state.knowledge.dirty, false);

  // Second render does NOT re-trigger preload, and destroys prior CM6 editor cleanly
  assert.equal(preloadCalls, 1);
  assert.ok(destroyedCount >= 1, 'Re-render must destroy prior CM6 instance');

  // Switching to read-only _agent/ note hides Edit in Reading View and locks CM6 in readOnly mode when inspecting Source
  state.knowledge.activeNote = {
    path: '_agent/handoff/overview.md',
    zone: 'agent',
    project: 'handoff',
    title: 'Agent Overview',
    rev_sha: 'rev-agent-1',
    body: '# Agent Overview',
  };
  state.knowledge.selectedPath = state.knowledge.activeNote.path;
  state.knowledge.draftContent = state.knowledge.activeNote.body;
  state.knowledge.viewMode = 'reading';
  const roReadingHtml = renderKnowledgeWorkbenchHtml(state.knowledge, {
    projects: state.projects,
    activeProject: 'handoff',
  });
  assert.equal(roReadingHtml.includes('data-kn-action="enter-edit"'), false, 'Edit CTA must be hidden on read-only _agent/ notes');
  assert.ok(roReadingHtml.includes('Clone to Human Note'), 'Read-only notes must retain Clone to Human Note');

  state.knowledge.viewMode = 'source';
  controller.render();
  await new Promise((r) => setImmediate(r));
  const lastMount = mountCalls[mountCalls.length - 1];
  assert.equal(lastMount.opts.readOnly, true, '_agent/ notes must lock CM6 in read-only mode');

  controller.destroyEditor();
  assert.equal(controller.getActiveEditor(), null);
});

test('FEAT-119 live /api/knowledge/autocomplete integration with [[ and # completion sources', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ slug: 'handoff', name: 'Handoff', color: '#6366f1' });
  await store.indexKnowledgeNote({
    path: 'projects/handoff/editor-spec.md',
    content: '---\ntitle: "Editor Spec"\ntags: [codemirror, live-preview]\n---\n# Editor Spec\nRefs FEAT-119.\n',
  });
  await store.ingestProjectCodeGraph({
    project: 'handoff',
    nodes: [
      {
        id: 'code:handoff:public/js/modules/obsidian-editor.js',
        kind: 'code',
        project: 'handoff',
        title: 'obsidian-editor.js',
        path: 'public/js/modules/obsidian-editor.js',
        metadata: { nodeType: 'file' },
      },
    ],
    edges: [],
  });

  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: '',
  });
  try {
    const liveApi = {
      async autocompleteKnowledge({ type = 'all', q = '', project = '', limit = 20 } = {}) {
        const params = new URLSearchParams({ type, q, limit: String(limit) });
        if (project) params.set('project', project);
        const res = await fetch(`${baseUrl}/api/knowledge/autocomplete?${params}`, {
          headers: { Connection: 'close' },
        });
        assert.equal(res.status, 200);
        return res.json();
      },
    };

    const wikiSource = createWikilinkCompletionSource({
      api: liveApi,
      getContext: () => ({ project: 'handoff', notes: [], items: [] }),
    });
    const wiki = await wikiSource(makeCompletionContext('Link [[', 7));
    assert.ok(wiki);
    const wikiLabels = wiki.options.map((o) => o.label);
    assert.ok(wikiLabels.includes('Editor Spec'), 'Live [[ must suggest indexed note');
    assert.ok(wikiLabels.includes('obsidian-editor.js'), 'Live [[ must suggest indexed code file');

    const tagSource = createTagCompletionSource({
      api: liveApi,
      getContext: () => ({ project: 'handoff', notes: [] }),
    });
    const tags = await tagSource(makeCompletionContext('Tag #code', 9));
    assert.ok(tags);
    assert.ok(tags.options.some((o) => o.label === '#codemirror'), 'Live # must suggest indexed vault tag');
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});

// ============================================================================
// 6. FEAT-122: Pure markdown-format.js & applyFormat() on CM6 + Fallback
// ============================================================================

test('FEAT-122 markdown-format.js supports all 11 commands cleanly on selections, toggles, multi-line & smart placeholders', () => {
  assert.deepEqual(
    [...MARKDOWN_FORMAT_COMMANDS],
    ['h1', 'h2', 'h3', 'bold', 'italic', 'code', 'ul', 'task', 'callout', 'codeblock', 'wikilink']
  );
  const toolbarCmds = CONFLUENCE_FORMAT_TOOLBAR_GROUPS.flat().map((b) => b.cmd);
  assert.deepEqual(toolbarCmds, [...MARKDOWN_FORMAT_COMMANDS]);

  // 1. Headings (h1, h2, h3): placeholder on blank line, prefix add, level switch, toggle off, multi-line
  const h1Blank = applyMarkdownFormat('', { from: 0, to: 0 }, 'h1');
  assert.equal(h1Blank.text, '# Heading');
  assert.deepEqual(h1Blank.selection, { anchor: 2, head: 9 });

  const h2Added = applyMarkdownFormat('Overview', { from: 3, to: 3 }, 'h2');
  assert.equal(h2Added.text, '## Overview');
  assert.deepEqual(h2Added.selection, { anchor: 6, head: 6 });

  const h2ToH3 = applyMarkdownFormat(h2Added.text, { from: 6, to: 6 }, 'h3');
  assert.equal(h2ToH3.text, '### Overview');
  assert.deepEqual(h2ToH3.selection, { anchor: 7, head: 7 });

  const h3Off = applyMarkdownFormat(h2ToH3.text, { from: 7, to: 7 }, 'h3');
  assert.equal(h3Off.text, 'Overview');
  assert.deepEqual(h3Off.selection, { anchor: 3, head: 3 });

  // 2. Bold, Italic, Code: cursor placeholder, wrap, surrounding unwrap, and bold+italic nesting
  const boldCursor = applyMarkdownFormat('Hello ', { from: 6, to: 6 }, 'bold');
  assert.equal(boldCursor.text, 'Hello **bold text**');
  assert.equal(boldCursor.text.slice(boldCursor.selection.anchor, boldCursor.selection.head), 'bold text');

  const boldWrap = applyMarkdownFormat('Hello world', { from: 6, to: 11 }, 'bold');
  assert.equal(boldWrap.text, 'Hello **world**');
  assert.deepEqual(boldWrap.selection, { anchor: 8, head: 13 });

  // Second bold call immediately unwraps surrounding **
  const boldUnwrap = applyMarkdownFormat(
    boldWrap.text,
    { from: boldWrap.selection.anchor, to: boldWrap.selection.head },
    'bold'
  );
  assert.equal(boldUnwrap.text, 'Hello world');
  assert.deepEqual(boldUnwrap.selection, { anchor: 6, head: 11 });

  // Italic on already-bold text adds single * (does not strip **)
  const boldThenItalic = applyMarkdownFormat(
    boldWrap.text,
    { from: boldWrap.selection.anchor, to: boldWrap.selection.head },
    'italic'
  );
  assert.equal(boldThenItalic.text, 'Hello ***world***');
  const italicOff = applyMarkdownFormat(
    boldThenItalic.text,
    { from: boldThenItalic.selection.anchor, to: boldThenItalic.selection.head },
    'italic'
  );
  assert.equal(italicOff.text, 'Hello **world**');

  // Inline code wrap & unwrap
  const codeWrap = applyMarkdownFormat('run npm test', { from: 4, to: 12 }, 'code');
  assert.equal(codeWrap.text, 'run `npm test`');
  const codeUnwrap = applyMarkdownFormat(
    codeWrap.text,
    { from: codeWrap.selection.anchor, to: codeWrap.selection.head },
    'code'
  );
  assert.equal(codeUnwrap.text, 'run npm test');

  // 3. Bulleted list (ul) & Task checklist (task): multi-line add, convert, and toggle off
  const ulMulti = applyMarkdownFormat('One\nTwo', { from: 0, to: 7 }, 'ul');
  assert.equal(ulMulti.text, '- One\n- Two');

  const ulToTask = applyMarkdownFormat(ulMulti.text, { from: 0, to: ulMulti.text.length }, 'task');
  assert.equal(ulToTask.text, '- [ ] One\n- [ ] Two');

  const taskOff = applyMarkdownFormat(ulToTask.text, { from: 0, to: ulToTask.text.length }, 'task');
  assert.equal(taskOff.text, 'One\nTwo');

  const taskBlank = applyMarkdownFormat('', { from: 0, to: 0 }, 'task');
  assert.equal(taskBlank.text, '- [ ] Task item');
  assert.equal(taskBlank.text.slice(taskBlank.selection.anchor, taskBlank.selection.head), 'Task item');

  // 4. Callout: cursor placeholder & selected multi-line wrapping
  const calloutCursor = applyMarkdownFormat('', { from: 0, to: 0 }, 'callout');
  assert.equal(calloutCursor.text, '> [!note] Note\n> Callout text');
  assert.equal(
    calloutCursor.text.slice(calloutCursor.selection.anchor, calloutCursor.selection.head),
    'Callout text'
  );

  const calloutWrap = applyMarkdownFormat('Line A\nLine B', { from: 0, to: 13 }, 'callout');
  assert.equal(calloutWrap.text, '> [!note] Note\n> Line A\n> Line B');
  assert.equal(calloutWrap.text.slice(calloutWrap.selection.anchor, calloutWrap.selection.head), 'Note');

  // 5. Code block: cursor placeholder, wrap & unwrap toggle
  const cbCursor = applyMarkdownFormat('', { from: 0, to: 0 }, 'codeblock');
  assert.equal(cbCursor.text, '```\ncode\n```');
  assert.equal(cbCursor.text.slice(cbCursor.selection.anchor, cbCursor.selection.head), 'code');

  const cbWrap = applyMarkdownFormat('const x = 1;', { from: 0, to: 12 }, 'codeblock');
  assert.equal(cbWrap.text, '```\nconst x = 1;\n```');

  const cbUnwrap = applyMarkdownFormat(cbWrap.text, { from: 0, to: cbWrap.text.length }, 'codeblock');
  assert.equal(cbUnwrap.text, 'const x = 1;');

  // 6. Wikilink: cursor placeholder, wrap & unwrap
  const wlCursor = applyMarkdownFormat('See ', { from: 4, to: 4 }, 'wikilink');
  assert.equal(wlCursor.text, 'See [[Page Name]]');
  assert.equal(wlCursor.text.slice(wlCursor.selection.anchor, wlCursor.selection.head), 'Page Name');

  const wlWrap = applyMarkdownFormat('See Architecture', { from: 4, to: 16 }, 'wikilink');
  assert.equal(wlWrap.text, 'See [[Architecture]]');
  const wlUnwrap = applyMarkdownFormat(
    wlWrap.text,
    { from: wlWrap.selection.anchor, to: wlWrap.selection.head },
    'wikilink'
  );
  assert.equal(wlUnwrap.text, 'See Architecture');

  // 7. Unknown command is a safe no-op and computeMinimalChange computes minimal span
  const noop = applyMarkdownFormat('hello', { from: 1, to: 3 }, 'unknown');
  assert.equal(noop.text, 'hello');
  assert.deepEqual(noop.selection, { anchor: 1, head: 3 });
  assert.deepEqual(computeMinimalChange('hello world', 'hello **world**'), {
    from: 6,
    to: 11,
    insert: '**world**',
  });
});

test('FEAT-122 handle.applyFormat works atomically on CM6 (preserving undo/redo) and on <textarea> fallback', async () => {
  // Part A: CodeMirror 6 handle with real vendored EditorState + history() + atomic dispatch spy
  const cm = await loadCodeMirror();
  const dispatchLog = [];

  class HeadlessEditorView {
    constructor({ state }) {
      this.state = state;
      this.focused = false;
      this.dispatch = this.dispatch.bind(this);
    }
    dispatch(...specs) {
      dispatchLog.push(specs);
      const tr =
        specs.length === 1 && specs[0]?.startState && specs[0]?.state
          ? specs[0]
          : this.state.update(...specs);
      this.state = tr.state;
      for (const listener of HeadlessEditorView._listeners) {
        listener({ state: this.state, docChanged: tr.docChanged });
      }
    }
    focus() {
      this.focused = true;
    }
    destroy() {
      HeadlessEditorView._listeners = [];
    }
  }
  HeadlessEditorView._listeners = [];
  HeadlessEditorView.cspNonce = cm.EditorView.cspNonce;
  HeadlessEditorView.editable = cm.EditorView.editable;
  HeadlessEditorView.editorAttributes = cm.EditorView.editorAttributes;
  HeadlessEditorView.lineWrapping = cm.EditorView.lineWrapping;
  HeadlessEditorView.theme = cm.EditorView.theme;
  HeadlessEditorView.scrollIntoView = cm.EditorView.scrollIntoView;
  HeadlessEditorView.updateListener = {
    of: (fn) => {
      HeadlessEditorView._listeners.push(fn);
      return [];
    },
  };

  const cmMock = {
    ...cm,
    EditorView: HeadlessEditorView,
    ViewPlugin: { fromClass: () => [] },
    highlightSpecialChars: () => [],
    drawSelection: () => [],
    dropCursor: () => [],
    indentOnInput: () => [],
    bracketMatching: () => [],
    closeBrackets: () => [],
    highlightActiveLine: () => [],
    highlightSelectionMatches: () => [],
    lineNumbers: () => [],
    highlightActiveLineGutter: () => [],
    search: () => [],
    placeholder: () => [],
    autocompletion: () => [],
    syntaxHighlighting: () => [],
    markdown: () => [],
  };

  const cmHost = createMockElement('div');
  const cmChanges = [];
  const cmHandle = await mountObsidianEditor(cmHost, {
    value: 'Hello world',
    mode: 'live',
    readOnly: false,
    onChange: (v) => cmChanges.push(v),
    loadCm6: async () => cmMock,
  });

  assert.equal(cmHandle.backend, 'codemirror');
  // Select "world" (6..11) and apply bold -> strictly ONE atomic dispatch
  cmHandle.view.dispatch({ selection: { anchor: 6, head: 11 } });
  dispatchLog.length = 0;

  const applied = cmHandle.applyFormat('bold');
  assert.equal(applied, true);
  assert.equal(dispatchLog.length, 1, 'CM6 applyFormat must dispatch exactly ONE atomic transaction');
  assert.equal(cmHandle.getValue(), 'Hello **world**');
  assert.deepEqual(
    {
      anchor: cmHandle.view.state.selection.main.anchor,
      head: cmHandle.view.state.selection.main.head,
    },
    { anchor: 8, head: 13 }
  );
  assert.equal(cmHandle.view.focused, true);
  assert.equal(cmChanges[cmChanges.length - 1], 'Hello **world**');

  // Verify CM6 history undo & redo work cleanly on the atomic formatting transaction
  const undoKey = cm.historyKeymap.find((k) => k.key === 'Mod-z');
  const redoKey = cm.historyKeymap.find((k) => k.key === 'Mod-y' || k.mac === 'Mod-Shift-z');
  assert.ok(undoKey?.run, 'Expected CM6 undo command in historyKeymap');
  assert.equal(undoKey.run(cmHandle.view), true);
  assert.equal(cmHandle.getValue(), 'Hello world', 'Ctrl+Z undo must restore pre-format doc in 1 step');
  if (redoKey?.run) {
    assert.equal(redoKey.run(cmHandle.view), true);
    assert.equal(cmHandle.getValue(), 'Hello **world**', 'Redo must re-apply atomic format transaction');
  }

  // Read-only lock blocks CM6 applyFormat
  cmHandle.setReadOnly(true);
  dispatchLog.length = 0;
  assert.equal(cmHandle.applyFormat('h1'), false);
  assert.equal(dispatchLog.length, 0);
  cmHandle.destroy();

  // Part B: <textarea> fallback handle
  const prevDocument = globalThis.document;
  globalThis.document = {
    createElement: (tag) => createMockElement(tag),
  };
  try {
    const fbHost = createMockElement('div');
    const fbChanges = [];
    const fbHandle = await mountObsidianEditor(fbHost, {
      value: 'Hello world',
      mode: 'live',
      readOnly: false,
      onChange: (v) => fbChanges.push(v),
      loadCm6: async () => {
        throw new Error('CM6 offline');
      },
    });
    assert.equal(fbHandle.backend, 'fallback');
    const ta = fbHost.querySelector('[data-kn-fallback-editor]');
    ta.selectionStart = 6;
    ta.selectionEnd = 11;

    assert.equal(fbHandle.applyFormat('wikilink'), true);
    assert.equal(fbHandle.getValue(), 'Hello [[world]]');
    assert.deepEqual(ta._selection, [8, 13]);
    assert.equal(fbChanges[fbChanges.length - 1], 'Hello [[world]]');

    // Read-only lock blocks fallback applyFormat
    fbHandle.setReadOnly(true);
    assert.equal(fbHandle.applyFormat('h1'), false);
    assert.equal(fbHandle.getValue(), 'Hello [[world]]');
    fbHandle.destroy();
  } finally {
    globalThis.document = prevDocument;
  }
});

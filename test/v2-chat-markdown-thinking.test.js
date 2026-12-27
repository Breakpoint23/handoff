import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  renderMarkdown,
  highlightCodeTokens,
  highlightDiffCode,
  bindMarkdownEvents,
} from '../public/js/markdown-preview.js';
import {
  createActivityExpandState,
  groupTimelineEntries,
  renderActivityGroupHtml,
  renderActivityStepHtml,
} from '../public/js/modules/chat-activity.js';
import { AcpUpdateTranslator } from '../src/core/acp-client.js';
import { createAppServer } from '../src/server.js';
import { MemoryDbStore } from './helpers/memory-db-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function stripHtmlTags(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

test('renderMarkdown upgrades fenced code blocks with language badge, copy button, token coloring, and diff highlighting', () => {
  const md = [
    '```js',
    '// greet user',
    'export function greet(name) {',
    '  const count = 42;',
    '  return `Hello <script>${name}</script>`;',
    '}',
    '```',
    '',
    '```json',
    '{"enabled": true, "retries": 3}',
    '```',
    '',
    '```diff',
    '--- a/styles.css',
    '+++ b/styles.css',
    '@@ -1,2 +1,2 @@',
    '---accent: #6366f1;',
    '+--accent: #818cf8;',
    ' color: #fff;',
    '```',
    '',
    '```',
    'plain text output',
    '```',
  ].join('\n');

  const html = renderMarkdown(md);

  // Language badges & CSP-safe Copy buttons
  assert.ok(html.includes('<div class="md-code-block" data-lang="js">'));
  assert.ok(html.includes('<span class="md-code-lang">js</span>'));
  assert.ok(html.includes('class="md-code-copy-btn" data-md-copy-code="1"'));
  assert.ok(html.includes('<span class="md-code-lang">json</span>'));
  assert.ok(html.includes('<div class="md-code-block is-diff" data-lang="diff">'));
  assert.ok(html.includes('<span class="md-code-lang">text</span>'));

  // Zero-dependency token highlighting
  assert.ok(html.includes('<span class="md-tok-comment">// greet user</span>'));
  assert.ok(html.includes('<span class="md-tok-keyword">export</span>'));
  assert.ok(html.includes('<span class="md-tok-keyword">function</span>'));
  assert.ok(html.includes('<span class="md-tok-fn">greet</span>'));
  assert.ok(html.includes('<span class="md-tok-number">42</span>'));
  assert.ok(html.includes('<span class="md-tok-key">&quot;enabled&quot;</span>'));
  assert.ok(html.includes('<span class="md-tok-literal">true</span>'));

  // Diff line coloring (including CSS custom properties starting with --)
  assert.ok(html.includes('<span class="md-diff-line is-meta">--- a/styles.css</span>'));
  assert.ok(html.includes('<span class="md-diff-line is-meta">+++ b/styles.css</span>'));
  assert.ok(html.includes('<span class="md-diff-line is-hunk">@@ -1,2 +1,2 @@</span>'));
  assert.ok(html.includes('<span class="md-diff-line is-del">---accent: #6366f1;</span>'));
  assert.ok(html.includes('<span class="md-diff-line is-add">+--accent: #818cf8;</span>'));
  assert.ok(html.includes('<span class="md-diff-line is-ctx"> color: #fff;</span>'));

  // XSS safety & CSP compliance
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!/\son[a-z]+\s*=/i.test(html));

  // Highlight helpers preserve exact raw textContent
  const rawJs = 'const x = 1; // <ok>';
  assert.equal(stripHtmlTags(highlightCodeTokens(rawJs, 'js')), rawJs);
  const rawDiff = '@@ -1 +1 @@\n-old\n+new';
  assert.equal(stripHtmlTags(highlightDiffCode(rawDiff)), rawDiff);
});

test('renderMarkdown renders file:// links as styled file-path pills and Handoff item IDs as clickable pills', () => {
  const md = [
    'Updated [markdown-preview.js](file:///home/dev/github/handoff/public/js/markdown-preview.js#L10-L42)',
    'and [win path](file:///C:/Users/dev/my%20app/index.js#L5).',
    'Also check bare file:///etc/handoff/config.json.',
    'Safe decode: [xss](file:///tmp/%3Cscript%3Ealert%281%29%3C/script%3E).',
    'Related tickets: FEAT-027, (**BUG-001**), and [external](https://example.com/FEAT-999_doc).',
    'Do not pillify `FEAT-028`, feat/feat-029, MY-FEAT-029, or FEAT-029-branch.',
  ].join('\n');

  const html = renderMarkdown(md);

  // Styled file:// pills (no raw markdown leaked)
  assert.ok(!html.includes('](file://'));
  assert.ok(
    html.includes(
      'class="md-file-pill" data-file-path="/home/dev/github/handoff/public/js/markdown-preview.js#L10-L42"'
    )
  );
  assert.ok(html.includes('<span class="md-file-pill-label">markdown-preview.js</span>'));
  assert.ok(html.includes('<span class="md-file-pill-line">L10-L42</span>'));
  assert.ok(html.includes('data-file-path="C:/Users/dev/my app/index.js#L5"'));
  assert.ok(html.includes('<span class="md-file-pill-line">L5</span>'));
  assert.ok(html.includes('data-file-path="/etc/handoff/config.json"'));
  assert.ok(html.includes('<span class="md-file-pill-label">config.json</span>'));

  // Decoded URI XSS protection
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

  // Item ID pills
  assert.ok(
    html.includes(
      '<button type="button" class="md-item-pill is-feat" data-md-open-item="FEAT-027" title="Open FEAT-027">FEAT-027</button>'
    )
  );
  assert.ok(
    html.includes(
      '<button type="button" class="md-item-pill is-bug" data-md-open-item="BUG-001" title="Open BUG-001">BUG-001</button>'
    )
  );

  // Protected contexts must NOT become item pills
  assert.ok(html.includes('<code>FEAT-028</code>'));
  assert.ok(html.includes('href="https://example.com/FEAT-999_doc"'));
  assert.ok(!html.includes('data-md-open-item="FEAT-028"'));
  assert.ok(!html.includes('data-md-open-item="FEAT-999"'));
  assert.ok(!html.includes('data-md-open-item="FEAT-029"'));
});

test('renderMarkdown renders GitHub-style alert callouts while keeping standard blockquotes intact', () => {
  const md = [
    '> [!NOTE]',
    '> Background details for FEAT-029.',
    '',
    '> [!TIP] Pro tip',
    '> Click any file pill to copy its path.',
    '',
    '> [!IMPORTANT]',
    '> Run `npm test` before committing.',
    '',
    '> [!WARNING]',
    '> Breaking change ahead.',
    '',
    '> [!CAUTION]',
    '> Destructive action.',
    '',
    '> Plain quoted line.',
  ].join('\n');

  const html = renderMarkdown(md);

  for (const [kind, label] of [
    ['note', 'Note'],
    ['tip', 'Tip'],
    ['important', 'Important'],
    ['warning', 'Warning'],
    ['caution', 'Caution'],
  ]) {
    assert.ok(html.includes(`<div class="md-callout md-callout-${kind}" role="note">`), `Missing ${kind} callout`);
    assert.ok(html.includes(`<span>${label}</span>`), `Missing ${label} callout title`);
  }
  assert.ok(html.includes('data-md-open-item="FEAT-029"'));
  assert.ok(html.includes('<p>Pro tip</p>'));
  assert.ok(html.includes('<blockquote>\n<p>Plain quoted line.</p>\n</blockquote>'));
});

test('bindMarkdownEvents handles code copy, file pill copy, and item pill navigation without duplicate listeners', async () => {
  const clickHandlers = [];
  const fakeContainer = {
    addEventListener(type, fn) {
      if (type === 'click') clickHandlers.push(fn);
    },
  };

  const copied = [];
  const opened = [];
  const clipboard = {
    async writeText(txt) {
      copied.push(txt);
    },
  };

  bindMarkdownEvents(fakeContainer, {
    clipboard,
    resetDelayMs: 15,
    onOpenItem: (id) => opened.push(id),
    onCopy: (ok, info) => copied.push(`cb:${ok}:${info.kind}`),
  });
  // Re-binding updates callbacks without adding a second listener
  bindMarkdownEvents(fakeContainer, {
    clipboard,
    resetDelayMs: 15,
    onOpenItem: (id) => opened.push(`open:${id}`),
    onCopy: (ok, info) => copied.push(`cb2:${ok}:${info.kind}`),
  });
  assert.equal(clickHandlers.length, 1);

  // 1. Click code copy button
  const fakeCopyBtn = {
    dataset: {},
    textContent: 'Copy',
    classList: {
      set: new Set(),
      add(c) {
        this.set.add(c);
      },
      remove(c) {
        this.set.delete(c);
      },
    },
    closest(sel) {
      if (sel === '.md-code-copy-btn') return this;
      if (sel === '.md-code-block') {
        return {
          querySelector(s) {
            return s === 'code' ? { textContent: 'const ok = true;' } : null;
          },
        };
      }
      return null;
    },
  };
  await clickHandlers[0]({ target: fakeCopyBtn, preventDefault() {}, stopPropagation() {} });
  assert.equal(fakeCopyBtn.textContent, 'Copied');
  assert.ok(fakeCopyBtn.classList.set.has('is-copied'));
  assert.ok(copied.includes('const ok = true;'));
  assert.ok(copied.includes('cb2:true:code'));
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(fakeCopyBtn.textContent, 'Copy');
  assert.ok(!fakeCopyBtn.classList.set.has('is-copied'));

  // 2. Click file pill
  const fakeFilePill = {
    dataset: { filePath: '/repo/public/js/app.js#L10' },
    classList: { set: new Set(), add(c) { this.set.add(c); }, remove(c) { this.set.delete(c); } },
    closest(sel) {
      return sel === '.md-file-pill[data-file-path]' ? this : null;
    },
  };
  await clickHandlers[0]({ target: fakeFilePill, preventDefault() {}, stopPropagation() {} });
  assert.ok(copied.includes('/repo/public/js/app.js#L10'));
  assert.ok(copied.includes('cb2:true:file'));

  // 3. Click item pill
  const fakeItemPill = {
    dataset: { mdOpenItem: 'FEAT-027' },
    closest(sel) {
      return sel === '.md-item-pill[data-md-open-item]' ? this : null;
    },
  };
  await clickHandlers[0]({ target: fakeItemPill, preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(opened, ['open:FEAT-027']);
});

test('AcpUpdateTranslator buffers agent_thought_chunk, flushes concise thought messages, and records tool duration_ms', () => {
  let clock = 1000;
  const translator = new AcpUpdateTranslator({
    now: () => clock,
    maxThoughtLength: 240,
  });

  // Stream two thought chunks
  const t1 = translator.handleUpdate({
    update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Inspecting ' } },
  });
  clock += 1800;
  const t2 = translator.handleUpdate({
    update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'markdown parser.' } },
  });
  assert.equal(t1[0].type, 'thought_delta');
  assert.equal(t2[0].type, 'thought_delta');
  assert.equal(t1[0].thoughtId, t2[0].thoughtId);
  assert.equal(translator.accumulatedText, '');

  // Tool call flushes buffered thought with elapsed duration_ms before emitting tool_call
  clock += 700;
  const tcEvents = translator.handleUpdate({
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-read-1',
      name: 'read_file',
      title: 'Read file',
      kind: 'read',
      rawInput: { Path: 'public/js/markdown-preview.js' },
    },
  });
  assert.equal(tcEvents.length, 2);
  assert.equal(tcEvents[0].type, 'message');
  assert.equal(tcEvents[0].kind, 'thought');
  assert.equal(tcEvents[0].content, 'Inspecting markdown parser.');
  assert.equal(tcEvents[0].metadata.duration_ms, 2500);
  assert.equal(tcEvents[1].kind, 'tool_call');

  // Tool completion attaches computed duration_ms
  clock += 1450;
  const trEvents = translator.handleUpdate({
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc-read-1',
      status: 'completed',
      content: [{ type: 'text', text: 'export function renderMarkdown()' }],
    },
  });
  assert.equal(trEvents.length, 1);
  assert.equal(trEvents[0].kind, 'tool_result');
  assert.equal(trEvents[0].metadata.duration_ms, 1450);

  // Oversized thought gets cleanly truncated on flushThought()
  clock += 100;
  translator.handleUpdate({
    update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'x'.repeat(500) } },
  });
  clock += 900;
  const flushed = translator.flushThought();
  assert.equal(flushed.length, 1);
  assert.equal(flushed[0].kind, 'thought');
  assert.equal(flushed[0].metadata.truncated, true);
  assert.equal(flushed[0].metadata.duration_ms, 900);
  assert.ok(flushed[0].content.endsWith('… (truncated)'));
  assert.equal(translator.flushThought().length, 0);
});

test('Server relays thought_delta over SSE and persists thought messages without overwriting last_message preview', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Handoff', slug: 'handoff' });
  const item = await store.createItem({
    project: 'handoff',
    type: 'feature',
    title: 'Phase 2 chat',
    body: 'Test thinking stream',
  });
  const { session } = await store.enqueueSession({
    itemId: item.id,
    action: 'work',
    message: 'Implement Phase 2',
  });

  const server = createAppServer({
    store,
    customConfig: { auth: { passwordHash: '', password: '' }, runnerToken: '' },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Open item SSE stream to capture thought_delta & persisted thought message
    const ac = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/items/${item.id}/stream`, { signal: ac.signal });
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';
    const received = [];

    const pump = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const frames = sseBuf.split('\n\n');
          sseBuf = frames.pop() || '';
          for (const frame of frames) {
            const evMatch = frame.match(/^event:\s*(.+)$/m);
            const dataMatch = frame.match(/^data:\s*(.+)$/m);
            if (evMatch && dataMatch) {
              received.push({ event: evMatch[1].trim(), data: JSON.parse(dataMatch[1]) });
            }
          }
        }
      } catch {
        // Aborted on cleanup
      }
    })();

    // Push thought_delta + persisted thought message
    const res = await fetch(`${baseUrl}/api/runner/sessions/${session.id}/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [
          { type: 'thought_delta', thoughtId: 'thought-1', text: 'Planning edits...' },
          {
            type: 'message',
            senderType: 'agent',
            senderName: 'thinking',
            kind: 'thought',
            content: 'Planning edits for markdown-preview.js',
            metadata: { thought_id: 'thought-1', duration_ms: 2100 },
          },
        ],
      }),
    });
    assert.equal(res.status, 200);

    // Wait briefly for SSE delivery
    const deadline = Date.now() + 1000;
    while (
      Date.now() < deadline &&
      (!received.some((r) => r.event === 'thought_delta') ||
        !received.some((r) => r.event === 'message' && r.data?.message?.kind === 'thought'))
    ) {
      await new Promise((r) => setTimeout(r, 15));
    }
    ac.abort();
    await pump;

    const thoughtDeltaEv = received.find((r) => r.event === 'thought_delta');
    assert.ok(thoughtDeltaEv, 'Expected thought_delta SSE event');
    assert.equal(thoughtDeltaEv.data.text, 'Planning edits...');
    assert.equal(thoughtDeltaEv.data.thoughtId, 'thought-1');

    const thoughtMsgEv = received.find(
      (r) => r.event === 'message' && r.data?.message?.kind === 'thought'
    );
    assert.ok(thoughtMsgEv, 'Expected persisted thought message SSE event');
    assert.equal(thoughtMsgEv.data.message.metadata.duration_ms, 2100);

    // Item last_message must ignore internal thought rows and still show user prompt
    const hydrated = await store.getItem(item.id);
    assert.equal(hydrated.last_message?.content, 'Implement Phase 2');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Activity Drawer integrates live streaming thoughts, auto-collapsed summaries, tool duration_ms, and app.js hooks', () => {
  const expandState = createActivityExpandState();

  // 1. Live thinking before any tools -> synthesizes live thinking Activity Drawer with preview
  const liveOnlyEntries = groupTimelineEntries(
    [{ id: 1, session_id: 's1', sender_type: 'user', kind: 'text', content: 'Plan Phase 2' }],
    {
      activeSessionIds: new Set(['s1']),
      hasActiveSession: true,
      liveThought: {
        sessionId: 's1',
        thoughtId: 'thought-1',
        text: 'Step 1: inspect markdown-preview.js\nStep 2: design callouts <script>safe</script>',
        startedAt: Date.now() - 1200,
      },
    }
  );
  assert.equal(liveOnlyEntries.length, 2);
  assert.equal(liveOnlyEntries[1].type, 'activity_group');
  assert.equal(liveOnlyEntries[1].isLive, true);
  assert.ok(liveOnlyEntries[1].liveThought);

  const liveHtml = renderActivityGroupHtml(liveOnlyEntries[1], { expandState, renderMarkdown });
  assert.ok(liveHtml.includes('chat-activity-drawer is-live is-thinking'));
  assert.ok(liveHtml.includes('Thinking…'));
  assert.ok(liveHtml.includes('data-live-thought-preview="1"'));
  assert.ok(liveHtml.includes('Step 2: design callouts &lt;script&gt;safe&lt;/script&gt;'));
  assert.ok(!liveHtml.includes('<script>'));

  // 2. Completed mixed burst (thought + tool with explicit duration_ms) auto-collapses with clean summary
  const completedEntries = groupTimelineEntries(
    [
      {
        id: 10,
        session_id: 's1',
        sender_type: 'agent',
        sender_name: 'thinking',
        kind: 'thought',
        content: 'Need to check `public/js/markdown-preview.js` for FEAT-029.',
        metadata: { thought_id: 'thought-1', duration_ms: 3200 },
        created_at: '2026-12-15T12:00:00.000Z',
      },
      {
        id: 11,
        session_id: 's1',
        sender_type: 'agent',
        sender_name: 'read_file',
        kind: 'tool_call',
        content: 'read_file',
        metadata: { tool: 'read_file', call_id: 'r1', input: { Path: 'public/js/markdown-preview.js' } },
        created_at: '2026-12-15T12:00:01.000Z',
      },
      {
        id: 12,
        session_id: 's1',
        sender_type: 'agent',
        sender_name: 'tool',
        kind: 'tool_result',
        content: 'export function renderMarkdown() {}',
        metadata: { call_id: 'r1', is_error: false, duration_ms: 2400 },
        created_at: '2026-12-15T12:00:01.050Z',
      },
    ],
    { activeSessionIds: new Set(), hasActiveSession: false }
  );
  assert.equal(completedEntries.length, 1);
  const mixedGroup = completedEntries[0];
  assert.equal(mixedGroup.isLive, false);
  assert.equal(mixedGroup.steps.length, 2);
  assert.equal(mixedGroup.steps[0].category, 'thought');
  assert.equal(mixedGroup.steps[0].durationMs, 3200);
  // Tool step prefers metadata.duration_ms (2400ms) over 50ms timestamp diff
  assert.equal(mixedGroup.steps[1].durationMs, 2400);

  const mixedHtml = renderActivityGroupHtml(mixedGroup, { expandState, renderMarkdown });
  assert.ok(!mixedHtml.includes('is-thinking'));
  assert.ok(!mixedHtml.includes(`data-activity-group="${mixedGroup.id}" open`));
  assert.ok(mixedHtml.includes('2 steps'));
  assert.ok(mixedHtml.includes('1 thought, 1 read'));
  assert.ok(mixedHtml.includes('activity-thought-body'));
  assert.ok(mixedHtml.includes('data-md-open-item="FEAT-029"'));
  assert.ok(!/\son[a-z]+\s*=/i.test(mixedHtml));

  // 3. Completed single-thought group shows compact "Thought" header with duration
  const [thoughtOnlyGroup] = groupTimelineEntries([
    {
      id: 20,
      session_id: 's2',
      sender_type: 'agent',
      sender_name: 'thinking',
      kind: 'thought',
      content: 'Verifying edge cases before responding.',
      metadata: { thought_id: 'thought-2', duration_ms: 4100 },
      created_at: '2026-12-15T12:05:00.000Z',
    },
  ]);
  const thoughtOnlyHtml = renderActivityGroupHtml(thoughtOnlyGroup, { expandState });
  assert.ok(thoughtOnlyHtml.includes('>Thought<'));
  assert.ok(thoughtOnlyHtml.includes('Verifying edge cases before responding.'));
  assert.ok(thoughtOnlyHtml.includes('4s'));
  assert.ok(!thoughtOnlyHtml.includes(`data-activity-step="${thoughtOnlyGroup.steps[0].id}" open`));

  // Standalone thought step renders cleanly
  const stepHtml = renderActivityStepHtml(thoughtOnlyGroup.steps[0], { expandState });
  assert.ok(stepHtml.includes('cat-thought'));
  assert.ok(stepHtml.includes('4s'));

  // 4. Verify app.js wires Phase 2 thought_delta + bindMarkdownEvents + FEAT-046 visual preview hooks cleanly
  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  assert.ok(appJs.includes('bindMarkdownEvents'));
  assert.ok(appJs.includes('thought_delta'));
  assert.ok(appJs.includes('liveThought'));
  assert.ok(appJs.includes('hydrateVisualPreviews'));
  assert.ok(appJs.includes('rethemeVisualPreviews'));
  assert.ok(appJs.includes('hydrateTimelineVisualPreviews'));
  assert.ok(appJs.includes('hydrateVisualPreviews(node)'));
  assert.ok(appJs.includes("hydrateVisualPreviews(bodyEl)"));
  assert.ok(appJs.includes("hydrateVisualPreviews($('mainContent'))"));
  assert.ok(appJs.includes("hydrateVisualPreviews($('drawerBodyPreview'))"));
  assert.equal(
    appJs.includes("hydrateVisualPreviews($('chatStreamingContent'))"),
    false,
    'Streaming bubble must never be partially hydrated'
  );
});

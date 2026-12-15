import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createActivityExpandState,
  resetActivityExpandState,
  isActivityGroupExpanded,
  setActivityGroupExpanded,
  isActivityStepExpanded,
  setActivityStepExpanded,
  classifyToolCategory,
  extractFilePath,
  extractLineRange,
  buildLineDiff,
  parseUnifiedDiff,
  extractStepDiff,
  pairToolMessages,
  groupTimelineEntries,
  renderActivityGroupHtml,
  renderActivityStepHtml,
  bindChatActivityEvents,
} from '../public/js/modules/chat-activity.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

test('groupTimelineEntries groups consecutive tool turns, splits on text/session boundaries, and detects live state', () => {
  const messages = [
    { id: 1, session_id: 's1', sender_type: 'user', kind: 'text', content: 'Inspect app.js', created_at: '2026-12-15T10:00:00.000Z' },
    {
      id: 2,
      session_id: 's1',
      sender_type: 'agent',
      sender_name: 'read_file',
      kind: 'tool_call',
      content: 'read_file — `public/js/app.js`',
      metadata: { tool: 'read_file', call_id: 'c1', input: { Path: 'public/js/app.js', StartLine: 1, EndLine: 40 } },
      created_at: '2026-12-15T10:00:01.000Z',
    },
    {
      id: 3,
      session_id: 's1',
      sender_type: 'agent',
      sender_name: 'tool',
      kind: 'tool_result',
      content: '1: import ...',
      metadata: { call_id: 'c1', is_error: false },
      created_at: '2026-12-15T10:00:02.000Z',
    },
    {
      id: 4,
      session_id: 's1',
      sender_type: 'agent',
      sender_name: 'run_command',
      kind: 'tool_call',
      content: 'run_command — `npm test`',
      metadata: { tool: 'run_command', call_id: 'c2', input: { CommandLine: 'npm test', toolSummary: 'Run unit tests' } },
      created_at: '2026-12-15T10:00:03.000Z',
    },
    {
      id: 5,
      session_id: 's1',
      sender_type: 'agent',
      sender_name: 'tool error',
      kind: 'tool_result',
      content: 'AssertionError: expected 1 to equal 2',
      metadata: { call_id: 'c2', is_error: true },
      created_at: '2026-12-15T10:00:08.000Z',
    },
    { id: 6, session_id: 's1', sender_type: 'agent', kind: 'text', content: 'Found a failing test.', created_at: '2026-12-15T10:00:09.000Z' },
    {
      id: 7,
      session_id: 's2',
      sender_type: 'agent',
      sender_name: 'edit_file',
      kind: 'tool_call',
      content: 'edit_file — `public/js/app.js`',
      metadata: { tool: 'edit_file', call_id: 'c3', input: { Path: 'public/js/app.js', Target: 'a', Replacement: 'b' } },
      created_at: '2026-12-15T10:00:12.000Z',
    },
  ];

  const liveEntries = groupTimelineEntries(messages, {
    activeSessionIds: new Set(['s2']),
    hasActiveSession: true,
    isStreamingText: false,
  });

  assert.equal(liveEntries.length, 4);
  assert.equal(liveEntries[0].type, 'message');
  assert.equal(liveEntries[1].type, 'activity_group');
  assert.equal(liveEntries[1].isLive, false);
  assert.equal(liveEntries[1].steps.length, 2);
  assert.equal(liveEntries[1].errorCount, 1);
  assert.equal(liveEntries[1].durationMs, 7000);
  assert.equal(liveEntries[1].stats.counts.read, 1);
  assert.equal(liveEntries[1].stats.counts.command, 1);

  assert.equal(liveEntries[2].type, 'message');
  assert.equal(liveEntries[3].type, 'activity_group');
  assert.equal(liveEntries[3].isLive, true);
  assert.equal(liveEntries[3].steps.length, 1);
  assert.equal(liveEntries[3].steps[0].status, 'running');
  assert.equal(liveEntries[3].activeStep.id, liveEntries[3].steps[0].id);

  // When streaming text starts, trailing group flips out of live spinner state
  const streamingEntries = groupTimelineEntries(messages, {
    activeSessionIds: new Set(['s2']),
    hasActiveSession: true,
    isStreamingText: true,
  });
  assert.equal(streamingEntries[3].isLive, false);

  // Consecutive tool messages from different sessions split into separate drawers
  const crossSession = groupTimelineEntries([
    { id: 10, session_id: 'sA', kind: 'tool_call', sender_name: 'read_file', content: 'read', metadata: { tool: 'read_file', call_id: 'a1' } },
    { id: 11, session_id: 'sB', kind: 'tool_call', sender_name: 'run_command', content: 'cmd', metadata: { tool: 'run_command', call_id: 'b1' } },
  ]);
  assert.equal(crossSession.length, 2);
  assert.equal(crossSession[0].sessionId, 'sA');
  assert.equal(crossSession[1].sessionId, 'sB');
});

test('pairToolMessages matches by call_id (even out-of-order), falls back to adjacent legacy rows, and preserves orphans', () => {
  const steps = pairToolMessages([
    // Parallel calls with out-of-order results
    { id: 101, kind: 'tool_call', sender_name: 'read_file', content: 'read a.js', metadata: { tool: 'read_file', call_id: 'c-a', input: { Path: 'a.js' } } },
    { id: 102, kind: 'tool_call', sender_name: 'read_file', content: 'read b.js', metadata: { tool: 'read_file', call_id: 'c-b', input: { Path: 'b.js' } } },
    { id: 103, kind: 'tool_result', sender_name: 'tool', content: 'content of b', metadata: { call_id: 'c-b', is_error: false } },
    { id: 104, kind: 'tool_result', sender_name: 'tool', content: 'content of a', metadata: { call_id: 'c-a', is_error: false } },
    // Legacy rows without call_id -> adjacent fallback
    { id: 105, kind: 'tool_call', sender_name: 'run_command', content: 'run_command — `echo hi`', metadata: { tool: 'run_command' } },
    { id: 106, kind: 'tool_result', sender_name: 'tool', content: 'hi', metadata: {} },
    // Second consecutive legacy result with no unpaired call -> preserved as orphan step
    { id: 107, kind: 'tool_result', sender_name: 'tool error', content: 'stray stderr', metadata: { is_error: true } },
    // Multiple results sharing the same call_id
    { id: 108, kind: 'tool_call', sender_name: 'run_command', content: 'run_command', metadata: { tool: 'run_command', call_id: 'c-multi', input: { CommandLine: 'make' } } },
    { id: 109, kind: 'tool_result', sender_name: 'tool', content: 'part 1', metadata: { call_id: 'c-multi', is_error: false } },
    { id: 110, kind: 'tool_result', sender_name: 'tool error', content: 'part 2 fail', metadata: { call_id: 'c-multi', is_error: true } },
  ]);

  assert.equal(steps.length, 5);
  assert.equal(steps[0].filePath, 'a.js');
  assert.equal(steps[0].output, 'content of a');
  assert.equal(steps[1].filePath, 'b.js');
  assert.equal(steps[1].output, 'content of b');

  assert.equal(steps[2].category, 'command');
  assert.equal(steps[2].commandInfo.command, 'echo hi');
  assert.equal(steps[2].output, 'hi');

  assert.equal(steps[3].isOrphanResult, true);
  assert.equal(steps[3].isError, true);
  assert.equal(steps[3].output, 'stray stderr');

  assert.equal(steps[4].output, 'part 1\npart 2 fail');
  assert.equal(steps[4].isError, true);
});

test('classifyToolCategory, extractFilePath, and extractLineRange handle common harness schemas', () => {
  assert.equal(classifyToolCategory('default_api:read_file'), 'read');
  assert.equal(classifyToolCategory('mcp__fs__edit_file'), 'edit');
  assert.equal(classifyToolCategory('run_command'), 'command');
  assert.equal(classifyToolCategory('grep_search'), 'search');
  assert.equal(classifyToolCategory('custom_mcp_ping'), 'tool');
  assert.equal(classifyToolCategory('unknown', { kind: 'execute' }), 'command');

  assert.equal(extractFilePath({ Path: '/home/dev/github/handoff/public/js/app.js' }), '/home/dev/github/handoff/public/js/app.js');
  assert.equal(extractFilePath({}, 'read_file — `src/server.js`'), 'src/server.js');
  assert.equal(extractLineRange({ StartLine: 10, EndLine: 45 }), 'L10-L45');
  assert.equal(extractLineRange({ StartLine: 22, EndLine: 22 }), 'L22');
  assert.equal(extractLineRange({ offset: 5, limit: 20 }), 'L5-L24');
  assert.equal(extractLineRange({ start_line: 100 }), 'L100+');
});

test('buildLineDiff and parseUnifiedDiff produce accurate +/- diff lines and handle CSS variable removals', () => {
  const diff = buildLineDiff('const a = 1;\nconst b = 2;\nconst c = 3;', 'const a = 1;\nconst b = 42;\nconst c = 3;\nconst d = 4;');
  assert.equal(diff.removedCount, 1);
  assert.equal(diff.addedCount, 2);
  assert.ok(diff.lines.some((l) => l.type === 'del' && l.text === 'const b = 2;'));
  assert.ok(diff.lines.some((l) => l.type === 'add' && l.text === 'const b = 42;'));
  assert.ok(diff.lines.some((l) => l.type === 'add' && l.text === 'const d = 4;'));

  const unified = parseUnifiedDiff('--- a/styles.css\n+++ b/styles.css\n@@ -1,2 +1,2 @@\n---bg: #000;\n+--bg: #111;\n color: #fff;');
  assert.equal(unified.removedCount, 1);
  assert.equal(unified.addedCount, 1);
  assert.ok(unified.lines.some((l) => l.type === 'meta' && l.text === '--- a/styles.css'));
  assert.ok(unified.lines.some((l) => l.type === 'del' && l.text === '--bg: #000;'));
  assert.ok(unified.lines.some((l) => l.type === 'add' && l.text === '--bg: #111;'));
});

test('Rich step rendering emits shell copy headers, file/line pills, colorized diffs, error tints, and escapes XSS safely', () => {
  const [group] = groupTimelineEntries(
    [
      {
        id: 201,
        session_id: 's1',
        kind: 'tool_call',
        sender_name: 'read_file',
        content: 'read_file',
        metadata: {
          tool: 'read_file',
          call_id: 'r1',
          input: { Path: '/home/dev/github/handoff/public/js/app.js', StartLine: 1995, EndLine: 2020 },
        },
        created_at: '2026-12-15T10:00:00.000Z',
      },
      {
        id: 202,
        session_id: 's1',
        kind: 'tool_result',
        sender_name: 'tool',
        content: 'function renderChatPane() { return "<script>alert(1)</script>"; }',
        metadata: { call_id: 'r1', is_error: false },
        created_at: '2026-12-15T10:00:01.000Z',
      },
      {
        id: 203,
        session_id: 's1',
        kind: 'tool_call',
        sender_name: 'run_command',
        content: 'run_command',
        metadata: {
          tool: 'run_command',
          call_id: 'cmd1',
          input: { CommandLine: 'npm test -- "<img src=x onerror=alert(1)>"', toolSummary: 'Run test suite' },
        },
        created_at: '2026-12-15T10:00:02.000Z',
      },
      {
        id: 204,
        session_id: 's1',
        kind: 'tool_result',
        sender_name: 'tool error',
        content: 'FAIL test/foo.test.js',
        metadata: { call_id: 'cmd1', is_error: true },
        created_at: '2026-12-15T10:00:05.000Z',
      },
      {
        id: 205,
        session_id: 's1',
        kind: 'tool_call',
        sender_name: 'edit_file',
        content: 'edit_file',
        metadata: {
          tool: 'edit_file',
          call_id: 'e1',
          input: {
            Path: 'public/js/app.js',
            Target: 'const oldVal = 1;',
            Replacement: 'const newVal = 2;',
          },
        },
        created_at: '2026-12-15T10:00:06.000Z',
      },
      {
        id: 206,
        session_id: 's1',
        kind: 'tool_result',
        sender_name: 'tool',
        content: 'Applied 1 edit',
        metadata: { call_id: 'e1', is_error: false },
        created_at: '2026-12-15T10:00:07.000Z',
      },
      {
        id: 207,
        session_id: 's1',
        kind: 'tool_call',
        sender_name: 'write_file',
        content: 'write_file',
        metadata: {
          tool: 'write_file',
          call_id: 'w1',
          input: {
            Path: 'public/js/new.js',
            Content: 'export const ok = true;\nexport const count = 2;',
          },
        },
        created_at: '2026-12-15T10:00:08.000Z',
      },
    ],
    { activeSessionIds: new Set(), hasActiveSession: false }
  );

  const html = renderActivityGroupHtml(group);

  // Finished compact summary: 4 steps, breakdown, duration, and 1 failed badge
  assert.ok(html.includes('4 steps'));
  assert.ok(html.includes('1 read, 2 edits, 1 command'));
  assert.ok(html.includes('8s'));
  assert.ok(html.includes('⚠ 1 failed'));
  assert.ok(html.includes('chat-activity-drawer has-error'));

  // File path & line-range pills
  assert.ok(html.includes('activity-file-pill'));
  assert.ok(html.includes('L1995-L2020'));

  // Styled shell command header with copy button & error tint
  assert.ok(html.includes('activity-cmd-header'));
  assert.ok(html.includes('activity-copy-btn'));
  assert.ok(html.includes('data-copy-text="'));
  assert.ok(html.includes('activity-cmd-block is-error'));
  assert.ok(html.includes('activity-cmd-output is-error'));

  // Inline +/- diff view for edit_file and write_file
  assert.ok(html.includes('activity-diff-view'));
  assert.ok(html.includes('activity-diff-line diff-del'));
  assert.ok(html.includes('activity-diff-line diff-add'));
  assert.ok(html.includes('const oldVal = 1;'));
  assert.ok(html.includes('const newVal = 2;'));
  assert.ok(html.includes('export const ok = true;'));

  // Strict CSP & XSS safety: untrusted tags are escaped, zero real inline on* handlers on any element
  assert.ok(!html.includes('<script>'));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));

  const [cleanGroup] = groupTimelineEntries([
    {
      id: 299,
      kind: 'tool_call',
      sender_name: 'run_command',
      content: 'run_command',
      metadata: { tool: 'run_command', call_id: 'clean1', input: { CommandLine: 'npm test' } },
    },
  ]);
  const cleanHtml = renderActivityGroupHtml(cleanGroup);
  assert.ok(!/\son[a-z]+\s*=/i.test(cleanHtml));
});

test('Expanded group and step states survive SSE re-renders and bindChatActivityEvents tracks toggles & copy clicks', async () => {
  const expandState = createActivityExpandState();

  // Initial SSE frame: first tool_call arrives while session is running
  const frame1Messages = [
    {
      id: 500,
      session_id: 'live-1',
      kind: 'tool_call',
      sender_name: 'run_command',
      content: 'run_command',
      metadata: { tool: 'run_command', call_id: 'call-500', input: { CommandLine: 'npm test' } },
      created_at: '2026-12-15T11:00:00.000Z',
    },
  ];

  const [group1] = groupTimelineEntries(frame1Messages, {
    activeSessionIds: new Set(['live-1']),
    hasActiveSession: true,
  });

  // Collapsed by default
  const initialHtml = renderActivityGroupHtml(group1, { expandState });
  assert.ok(initialHtml.includes('chat-activity-drawer is-live'));
  assert.ok(!initialHtml.includes(`data-activity-group="${group1.id}" open`));

  // User expands the drawer and step 0
  setActivityGroupExpanded(expandState, group1.id, true);
  setActivityStepExpanded(expandState, group1.steps[0].id, true);
  assert.equal(isActivityGroupExpanded(expandState, group1.id), true);
  assert.equal(isActivityStepExpanded(expandState, group1.steps[0].id), true);

  // Subsequent SSE frame: result for call-500 arrives AND call-501 starts
  const frame2Messages = [
    ...frame1Messages,
    {
      id: 501,
      session_id: 'live-1',
      kind: 'tool_result',
      sender_name: 'tool',
      content: 'all passed',
      metadata: { call_id: 'call-500', is_error: false },
      created_at: '2026-12-15T11:00:02.000Z',
    },
    {
      id: 502,
      session_id: 'live-1',
      kind: 'tool_call',
      sender_name: 'read_file',
      content: 'read_file',
      metadata: { tool: 'read_file', call_id: 'call-502', input: { Path: 'README.md' } },
      created_at: '2026-12-15T11:00:03.000Z',
    },
  ];

  const [group2] = groupTimelineEntries(frame2Messages, {
    activeSessionIds: new Set(['live-1']),
    hasActiveSession: true,
  });

  // Group ID and first step ID remain identical across SSE updates!
  assert.equal(group2.id, group1.id);
  assert.equal(group2.steps[0].id, group1.steps[0].id);

  const rerenderHtml = renderActivityGroupHtml(group2, { expandState });
  assert.ok(rerenderHtml.includes(`data-activity-group="${group2.id}" open`));
  assert.ok(rerenderHtml.includes(`data-activity-step="${group2.steps[0].id}" open`));
  // Newly arrived step 1 remains collapsed
  assert.ok(!rerenderHtml.includes(`data-activity-step="${group2.steps[1].id}" open`));

  // Simulated DOM binding for toggle + copy button
  const groupListeners = [];
  const stepListeners = [];
  const copyListeners = [];
  const fakeGroupEl = {
    dataset: { activityGroup: group2.id },
    open: false,
    addEventListener(type, fn) {
      if (type === 'toggle') groupListeners.push(fn);
    },
  };
  const fakeStepEl = {
    dataset: { activityStep: group2.steps[1].id },
    open: true,
    addEventListener(type, fn) {
      if (type === 'toggle') stepListeners.push(fn);
    },
  };
  const fakeCopyBtn = {
    dataset: { copyText: 'npm test' },
    textContent: 'Copy',
    classList: {
      classes: new Set(),
      add(c) {
        this.classes.add(c);
      },
      remove(c) {
        this.classes.delete(c);
      },
    },
    addEventListener(type, fn) {
      if (type === 'click') copyListeners.push(fn);
    },
  };
  const fakeContainer = {
    querySelectorAll(selector) {
      if (selector === 'details[data-activity-group]') return [fakeGroupEl];
      if (selector === 'details[data-activity-step]') return [fakeStepEl];
      if (selector === '.activity-copy-btn[data-copy-text]') return [fakeCopyBtn];
      return [];
    },
  };

  let copiedText = '';
  let copyStatus = null;
  bindChatActivityEvents(fakeContainer, {
    expandState,
    resetDelayMs: 15,
    clipboard: {
      async writeText(txt) {
        copiedText = txt;
      },
    },
    onCopy(ok) {
      copyStatus = ok;
    },
  });

  // Toggle closes group and opens step 1
  groupListeners[0]();
  stepListeners[0]();
  assert.equal(isActivityGroupExpanded(expandState, group2.id), false);
  assert.equal(isActivityStepExpanded(expandState, group2.steps[1].id), true);

  // Copy button stops propagation, writes to clipboard, and rapid double-click still resets cleanly to 'Copy'
  let prevented = false;
  let stopped = false;
  const fakeEvent = {
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
  };
  await copyListeners[0](fakeEvent);
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(copiedText, 'npm test');
  assert.equal(copyStatus, true);
  assert.equal(fakeCopyBtn.textContent, 'Copied');

  // Second rapid click while button already reads 'Copied'
  await copyListeners[0](fakeEvent);
  assert.equal(fakeCopyBtn.textContent, 'Copied');
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(fakeCopyBtn.textContent, 'Copy');
  assert.equal(fakeCopyBtn.classList.classes.has('is-copied'), false);

  // Reset clears all expanded groups and steps
  resetActivityExpandState(expandState);
  assert.equal(isActivityGroupExpanded(expandState, group2.id), false);
  assert.equal(isActivityStepExpanded(expandState, group2.steps[0].id), false);
  assert.equal(isActivityStepExpanded(expandState, group2.steps[1].id), false);
});

test('Multi-edit diff truncation, large-edit fallback, namespaced write verbs, and search/tool bodies render accurately', () => {
  // Multi-edit with budget overflow accounts for all truncated lines in subsequent chunks
  const bigLinesA = Array.from({ length: 120 }, (_, i) => `old_${i}`).join('\n');
  const bigLinesB = Array.from({ length: 120 }, (_, i) => `new_${i}`).join('\n');
  const multiDiff = extractStepDiff('edit_file', {
    Edits: [
      { Target: bigLinesA, Replacement: bigLinesB },
      { Target: 'tailOld1\ntailOld2', Replacement: 'tailNew1\ntailNew2' },
    ],
  });
  assert.equal(multiDiff.addedCount, 122);
  assert.equal(multiDiff.removedCount, 122);
  // First chunk has 240 changed lines (160 visible, 80 truncated); second chunk has 4 changed lines (all truncated)
  assert.equal(multiDiff.truncatedCount, 84);

  // ReplacementChunks with line hints
  const chunkDiff = extractStepDiff('multi_replace_file_content', {
    ReplacementChunks: [
      { StartLine: 10, EndLine: 12, TargetContent: 'foo()', ReplacementContent: 'bar()' },
    ],
  });
  assert.ok(chunkDiff.lines.some((l) => l.type === 'hunk' && l.text === '@@ L10-L12 @@'));
  assert.equal(chunkDiff.addedCount, 1);
  assert.equal(chunkDiff.removedCount, 1);

  // Large-edit O(N) prefix/suffix fallback (> 25,000 LCS cells)
  const largeBefore = Array.from({ length: 180 }, (_, i) => (i === 90 ? 'OLD_MID' : `line_${i}`)).join('\n');
  const largeAfter = Array.from({ length: 180 }, (_, i) => (i === 90 ? 'NEW_MID' : `line_${i}`)).join('\n');
  const largeDiff = buildLineDiff(largeBefore, largeAfter);
  assert.equal(largeDiff.removedCount, 1);
  assert.equal(largeDiff.addedCount, 1);
  assert.ok(largeDiff.lines.some((l) => l.type === 'del' && l.text === 'OLD_MID'));
  assert.ok(largeDiff.lines.some((l) => l.type === 'add' && l.text === 'NEW_MID'));

  // Namespaced write_file uses 'Wrote' verb, search renders query+scope, generic tool renders args grid
  const steps = pairToolMessages([
    {
      id: 801,
      kind: 'tool_call',
      sender_name: 'default_api:write_file',
      content: 'write_file',
      metadata: { tool: 'default_api:write_file', call_id: 'nw1', input: { Path: 'src/x.js', Content: 'export const x = 1;' } },
    },
    {
      id: 802,
      kind: 'tool_call',
      sender_name: 'grep_search',
      content: 'grep_search',
      metadata: { tool: 'grep_search', call_id: 'gs1', input: { Query: 'renderChatPane', SearchPath: 'public/js' } },
    },
    {
      id: 803,
      kind: 'tool_result',
      sender_name: 'tool',
      content: 'public/js/app.js:2002: function renderChatPane()',
      metadata: { call_id: 'gs1', is_error: false },
    },
    {
      id: 804,
      kind: 'tool_call',
      sender_name: 'custom_mcp_tool',
      content: 'custom_mcp_tool',
      metadata: { tool: 'custom_mcp_tool', call_id: 'ct1', input: { mode: 'sync', retries: 2 } },
    },
    {
      id: 805,
      kind: 'tool_result',
      sender_name: 'tool',
      content: '{"ok":true}',
      metadata: { call_id: 'ct1', is_error: false },
    },
  ]);

  const writeHtml = renderActivityStepHtml(steps[0]);
  assert.ok(writeHtml.includes('>Wrote<'));
  assert.ok(steps[0].summary.startsWith('Wrote '));

  const searchHtml = renderActivityStepHtml(steps[1]);
  assert.ok(searchHtml.includes('activity-query-pill'));
  assert.ok(searchHtml.includes('renderChatPane'));
  assert.ok(searchHtml.includes('public/js/app.js:2002'));

  const toolHtml = renderActivityStepHtml(steps[2]);
  assert.ok(toolHtml.includes('activity-args-grid'));
  assert.ok(toolHtml.includes('retries'));
  assert.ok(toolHtml.includes('{&quot;ok&quot;:true}'));
});

test('app.js integrates chat-activity module instead of raw per-tool details dumps', () => {
  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  assert.ok(appJs.includes("from './modules/chat-activity.js'"));
  assert.ok(appJs.includes('groupTimelineEntries('));
  assert.ok(appJs.includes('renderActivityGroupHtml('));
  assert.ok(appJs.includes('bindChatActivityEvents('));
  assert.ok(appJs.includes('streamingAfterTool'));
  assert.ok(!appJs.includes('class="chat-tool-details"'));

  // Standalone step render also obeys CSP
  const [step] = pairToolMessages([
    {
      id: 901,
      kind: 'tool_call',
      sender_name: 'search_web',
      content: 'search_web',
      metadata: { tool: 'search_web', call_id: 's1', input: { query: 'handoff <test>' } },
    },
  ]);
  const stepHtml = renderActivityStepHtml(step);
  assert.ok(stepHtml.includes('Search'));
  assert.ok(stepHtml.includes('handoff &lt;test&gt;'));
  assert.ok(!/\son[a-z]+\s*=/i.test(stepHtml));
});

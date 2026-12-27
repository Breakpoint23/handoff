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
  isErrorStatusChangeMessage,
  isInterAgentMessage,
  extractInterAgentInfo,
  renderInterAgentProvenanceHtml,
  renderInterAgentMessageCardHtml,
} from '../public/js/modules/chat-activity.js';
import {
  CHAT_TRACE_MODE_STORAGE_KEY,
  DEFAULT_CHAT_TRACE_MODE,
  normalizeChatTraceMode,
  readChatTraceModePreference,
  writeChatTraceModePreference,
} from '../public/js/modules/chat-workbench.js';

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

  // Consecutive tool messages from different sessions:
  // - In full mode, split into separate drawers per session
  const crossSessionFull = groupTimelineEntries(
    [
      { id: 10, session_id: 'sA', kind: 'tool_call', sender_name: 'read_file', content: 'read', metadata: { tool: 'read_file', call_id: 'a1' } },
      { id: 11, session_id: 'sB', kind: 'tool_call', sender_name: 'run_command', content: 'cmd', metadata: { tool: 'run_command', call_id: 'b1' } },
    ],
    { viewMode: 'full' }
  );
  assert.equal(crossSessionFull.length, 2);
  assert.equal(crossSessionFull[0].sessionId, 'sA');
  assert.equal(crossSessionFull[1].sessionId, 'sB');

  // - In clean mode (default), fold consecutive sessions into one per-turn drawer tracking sessionIds
  const crossSessionClean = groupTimelineEntries([
    { id: 10, session_id: 'sA', kind: 'tool_call', sender_name: 'read_file', content: 'read', metadata: { tool: 'read_file', call_id: 'a1' } },
    { id: 11, session_id: 'sB', kind: 'tool_call', sender_name: 'run_command', content: 'cmd', metadata: { tool: 'run_command', call_id: 'b1' } },
  ]);
  assert.equal(crossSessionClean.length, 1);
  assert.equal(crossSessionClean[0].type, 'activity_group');
  assert.equal(crossSessionClean[0].steps.length, 2);
  assert.equal(crossSessionClean[0].sessionIds.has('sA'), true);
  assert.equal(crossSessionClean[0].sessionIds.has('sB'), true);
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

test('FEAT-044 clean mode folds tools, thoughts, subagent_event, routine status_change, and inactive resolved approvals across child/follow-up sessions into ONE per-turn drawer', () => {
  const proposalMap = new Map([
    [
      'prop-resolved-1',
      {
        id: 'prop-resolved-1',
        item_id: 'FEAT-044',
        mode: 'update',
        title: 'Mark FEAT-044 in_progress',
        summary: 'Updates status to in_progress',
        status: 'approved',
        payload: { status: 'in_progress', resolution: { outcome: 'approved', dispatched_session_id: 'sess-done-child' } },
        created_at: '2026-12-27T01:00:04.000Z',
        resolved_at: '2026-12-27T01:00:05.000Z',
      },
    ],
  ]);

  const messages = [
    { id: 1, session_id: 'coord-1', sender_type: 'user', kind: 'text', content: 'Implement FEAT-044', created_at: '2026-12-27T01:00:00.000Z' },
    { id: 2, session_id: 'coord-1', sender_type: 'agent', sender_name: 'thinking', kind: 'thought', content: 'Reviewing existing trace grouping.', metadata: { thought_id: 't1' }, created_at: '2026-12-27T01:00:01.000Z' },
    { id: 3, session_id: 'coord-1', sender_type: 'agent', sender_name: 'read_file', kind: 'tool_call', content: 'read_file', metadata: { tool: 'read_file', call_id: 'c1', input: { Path: 'public/js/modules/chat-activity.js' } }, created_at: '2026-12-27T01:00:02.000Z' },
    { id: 4, session_id: 'coord-1', sender_type: 'agent', sender_name: 'tool', kind: 'tool_result', content: 'ok', metadata: { call_id: 'c1', is_error: false }, created_at: '2026-12-27T01:00:03.000Z' },
    {
      id: 5,
      session_id: 'sub-1',
      sender_type: 'subagent',
      sender_name: 'Plan Reviewer',
      kind: 'subagent_event',
      content: 'Reviewed FEAT-044 implementation plan — APPROVED.',
      metadata: { parent_session_id: 'coord-1', subagent_key: 'plan-reviewer', harness: 'codex', model: 'gpt-5', status: 'completed' },
      created_at: '2026-12-27T01:00:03.500Z',
    },
    {
      id: 6,
      session_id: 'coord-1',
      sender_type: 'agent',
      sender_name: 'agy',
      kind: 'approval_request',
      content: 'Updates status to in_progress',
      metadata: { proposal_id: 'prop-resolved-1', mode: 'update', status: 'approved' },
      created_at: '2026-12-27T01:00:04.000Z',
    },
    {
      id: 7,
      session_id: 'coord-1',
      sender_type: 'system',
      sender_name: 'user',
      kind: 'status_change',
      content: 'Approved proposal: Mark FEAT-044 in_progress',
      metadata: { proposal_id: 'prop-resolved-1', decision: 'approved' },
      created_at: '2026-12-27T01:00:05.000Z',
    },
    // Follow-up session tool call (no user/agent text in between)
    {
      id: 8,
      session_id: 'followup-2',
      sender_type: 'agent',
      sender_name: 'edit_file',
      kind: 'tool_call',
      content: 'edit_file',
      metadata: { tool: 'edit_file', call_id: 'c2', input: { Path: 'public/js/modules/chat-activity.js', Target: 'a', Replacement: 'b' } },
      created_at: '2026-12-27T01:00:06.000Z',
    },
    {
      id: 9,
      session_id: 'followup-2',
      sender_type: 'agent',
      sender_name: 'tool',
      kind: 'tool_result',
      content: 'Applied edit',
      metadata: { call_id: 'c2', is_error: false },
      created_at: '2026-12-27T01:00:07.000Z',
    },
    { id: 10, session_id: 'followup-2', sender_type: 'agent', kind: 'text', content: 'Implemented FEAT-044.', created_at: '2026-12-27T01:00:08.000Z' },
  ];

  // Clean mode (default): user msg -> 1 collapsed per-turn drawer -> agent text reply
  const cleanEntries = groupTimelineEntries(messages, {
    proposalMap,
    activeSessionIds: new Set(),
    hasActiveSession: false,
  });

  assert.equal(cleanEntries.length, 3);
  assert.equal(cleanEntries[0].type, 'message');
  assert.equal(cleanEntries[1].type, 'activity_group');
  assert.equal(cleanEntries[2].type, 'message');

  const group = cleanEntries[1];
  assert.equal(group.isLive, false);
  assert.equal(group.steps.length, 6);
  assert.deepEqual(
    group.steps.map((s) => s.category),
    ['thought', 'read', 'subagent', 'approval', 'status', 'edit']
  );
  assert.equal(group.sessionIds instanceof Set, true);
  assert.equal(group.sessionIds.has('coord-1'), true);
  assert.equal(group.sessionIds.has('sub-1'), true);
  assert.equal(group.sessionIds.has('followup-2'), true);

  // Accurate isLive detection when a child or follow-up session inside sessionIds is active
  const liveBeforeFinalReply = groupTimelineEntries(messages.slice(0, 9), {
    proposalMap,
    activeSessionIds: new Set(['followup-2']),
    hasActiveSession: true,
    liveThought: {
      sessionId: 'followup-3',
      thoughtId: 'lt-3',
      text: 'Double-checking tests…',
      startedAt: Date.now() - 400,
    },
  });
  assert.equal(liveBeforeFinalReply.length, 2);
  assert.equal(liveBeforeFinalReply[1].type, 'activity_group');
  assert.equal(liveBeforeFinalReply[1].isLive, true);
  assert.equal(liveBeforeFinalReply[1].sessionIds.has('followup-3'), true);
  assert.equal(liveBeforeFinalReply[1].steps[liveBeforeFinalReply[1].steps.length - 1].category, 'thought');

  // Rendered HTML includes breakdown counts, subagent/approval/status icons, and Details button
  const html = renderActivityGroupHtml(group);
  assert.ok(html.includes('6 steps'));
  assert.ok(html.includes('1 thought, 1 read, 1 edit, 1 sub-agent, 1 approval, 1 update'));
  assert.ok(html.includes('Plan Reviewer'));
  assert.ok(html.includes('data-open-approval-detail="prop-resolved-1"'));
  assert.ok(html.includes('data-approval-msg-id="6"'));
  assert.ok(!/\son[a-z]+\s*=/i.test(html));

  // Full mode parity: preserves per-session splitting & standalone cards
  const fullEntries = groupTimelineEntries(messages, {
    proposalMap,
    activeSessionIds: new Set(),
    viewMode: 'full',
  });
  assert.deepEqual(
    fullEntries.map((e) => (e.type === 'activity_group' ? `group:${e.sessionId}` : `msg:${e.message.kind}`)),
    [
      'msg:text',
      'group:coord-1',
      'msg:subagent_event',
      'msg:approval_request',
      'msg:status_change',
      'group:followup-2',
      'msg:text',
    ]
  );
});

test('FEAT-044 pairToolMessages invariants: hasResult=true, active-only subagent running, trailing unpaired-tool scan safety, and legacy result guard', () => {
  const proposalMap = new Map([
    [
      'p-res',
      {
        id: 'p-res',
        mode: 'plan',
        title: 'Saved plan',
        status: 'approved',
        payload: { resolution: { plan_only: true } },
      },
    ],
  ]);

  const bucketMessages = [
    // Historical running subagent_event followed by completed for same session -> earlier running must NOT stay running
    {
      id: 301,
      session_id: 'sub-old',
      sender_type: 'subagent',
      sender_name: 'Code Reviewer',
      kind: 'subagent_event',
      content: 'Starting review…',
      metadata: { parent_session_id: 'coord-1', subagent_key: 'reviewer', status: 'running' },
    },
    {
      id: 302,
      session_id: 'sub-old',
      sender_type: 'subagent',
      sender_name: 'Code Reviewer',
      kind: 'subagent_event',
      content: 'Review complete — APPROVED.',
      metadata: { parent_session_id: 'coord-1', subagent_key: 'reviewer', status: 'completed' },
    },
    // Active running subagent_event in activeSessionIds -> MUST be running with hasResult=true
    {
      id: 303,
      session_id: 'sub-live',
      sender_type: 'subagent',
      sender_name: 'Delivery Agent',
      kind: 'subagent_event',
      content: 'Opening PR…',
      metadata: { parent_session_id: 'coord-1', subagent_key: 'delivery', status: 'running' },
    },
    // Legacy tool_result without call_id right after subagent_event -> MUST NOT corrupt subagent step
    {
      id: 304,
      session_id: 'coord-1',
      sender_type: 'agent',
      sender_name: 'tool',
      kind: 'tool_result',
      content: 'stray legacy output',
      metadata: {},
    },
    // Routine status_change & resolved approval_request -> hasResult=true, status='done'
    {
      id: 305,
      session_id: 'coord-1',
      sender_type: 'system',
      sender_name: 'Handoff',
      kind: 'status_change',
      content: 'Plan saved',
      metadata: { proposal_id: 'p-res', decision: 'approved' },
    },
    {
      id: 306,
      session_id: 'coord-1',
      sender_type: 'agent',
      sender_name: 'agy',
      kind: 'approval_request',
      content: 'Plan summary',
      metadata: { proposal_id: 'p-res', mode: 'plan', status: 'approved' },
    },
    // Failed subagent_event -> isError=true, status='error', hasResult=true
    {
      id: 307,
      session_id: 'sub-fail',
      sender_type: 'subagent',
      sender_name: 'Verifier',
      kind: 'subagent_event',
      content: 'Lint failed',
      metadata: { parent_session_id: 'coord-1', subagent_key: 'verifier', status: 'failed' },
    },
  ];

  const steps = pairToolMessages(bucketMessages, {
    groupId: 'grp:id:301',
    proposalMap,
    activeSessionIds: new Set(['coord-1', 'sub-old', 'sub-live']),
  });

  assert.equal(steps.length, 7);
  // 0: superseded running subagent -> done, hasResult=true
  assert.equal(steps[0].category, 'subagent');
  assert.equal(steps[0].hasResult, true);
  assert.equal(steps[0].status, 'done');
  // 1: completed subagent -> done, hasResult=true
  assert.equal(steps[1].status, 'done');
  assert.equal(steps[1].hasResult, true);
  // 2: live subagent -> running, hasResult=true
  assert.equal(steps[2].category, 'subagent');
  assert.equal(steps[2].hasResult, true);
  assert.equal(steps[2].status, 'running');
  // 3: stray legacy tool_result stayed orphan tool step
  assert.equal(steps[3].category, 'tool');
  assert.equal(steps[3].isOrphanResult, true);
  // 4: status_change -> done, hasResult=true
  assert.equal(steps[4].category, 'status');
  assert.equal(steps[4].hasResult, true);
  assert.equal(steps[4].status, 'done');
  // 5: resolved approval -> done, hasResult=true
  assert.equal(steps[5].category, 'approval');
  assert.equal(steps[5].hasResult, true);
  assert.equal(steps[5].status, 'done');
  // 6: failed subagent -> error, hasResult=true
  assert.equal(steps[6].category, 'subagent');
  assert.equal(steps[6].hasResult, true);
  assert.equal(steps[6].isError, true);
  assert.equal(steps[6].status, 'error');

  // Historical subagent_event with status='running' when NOT in activeSessionIds -> done (never stuck spinner)
  const historicalSteps = pairToolMessages(
    [
      {
        id: 350,
        session_id: 'sub-historical',
        sender_type: 'subagent',
        sender_name: 'Implementer',
        kind: 'subagent_event',
        content: 'Working…',
        metadata: { parent_session_id: 'coord-old', subagent_key: 'impl', status: 'running' },
      },
    ],
    { activeSessionIds: new Set() }
  );
  assert.equal(historicalSteps[0].status, 'done');
  assert.equal(historicalSteps[0].hasResult, true);

  // Trailing unpaired-tool scan in a live group MUST NOT flip trailing status_change / approval / completed subagent to running
  const [liveGroup] = groupTimelineEntries(
    [
      {
        id: 401,
        session_id: 'coord-live',
        sender_type: 'agent',
        sender_name: 'read_file',
        kind: 'tool_call',
        content: 'read_file',
        metadata: { tool: 'read_file', call_id: 'rc1', input: { Path: 'a.js' } },
      },
      {
        id: 402,
        session_id: 'coord-live',
        sender_type: 'agent',
        sender_name: 'tool',
        kind: 'tool_result',
        content: 'ok',
        metadata: { call_id: 'rc1', is_error: false },
      },
      {
        id: 403,
        session_id: 'coord-live',
        sender_type: 'system',
        sender_name: 'Handoff',
        kind: 'status_change',
        content: 'Approved note',
        metadata: { proposal_id: 'p-res', decision: 'approved' },
      },
      {
        id: 404,
        session_id: 'coord-live',
        sender_type: 'agent',
        sender_name: 'agy',
        kind: 'approval_request',
        content: 'Saved plan',
        metadata: { proposal_id: 'p-res', mode: 'plan', status: 'approved' },
      },
    ],
    {
      proposalMap,
      activeSessionIds: new Set(['coord-live']),
      hasActiveSession: true,
    }
  );
  assert.equal(liveGroup.isLive, true);
  assert.equal(liveGroup.steps[1].category, 'status');
  assert.equal(liveGroup.steps[1].status, 'done');
  assert.equal(liveGroup.steps[2].category, 'approval');
  assert.equal(liveGroup.steps[2].status, 'done');
});

test('FEAT-044 breakout invariants: pending approvals, active Stop Run, active Stop Override, crash/orphan notices, quota_alert, user/agent text/plan never fold', () => {
  const proposalMap = new Map([
    [
      'p-pending',
      { id: 'p-pending', mode: 'plan', title: 'Approve Plan', status: 'pending', payload: {} },
    ],
    [
      'p-active-dispatched',
      {
        id: 'p-active-dispatched',
        mode: 'dispatch',
        title: 'Run FEAT-044',
        status: 'approved',
        payload: {
          resolution: { target_item_id: 'FEAT-044', dispatched_session_id: 'sess-running-target' },
        },
      },
    ],
    [
      'p-inactive-dispatched',
      {
        id: 'p-inactive-dispatched',
        mode: 'dispatch',
        title: 'Run FEAT-010 (finished)',
        status: 'approved',
        payload: {
          resolution: { target_item_id: 'FEAT-010', dispatched_session_id: 'sess-finished-target' },
        },
      },
    ],
  ]);

  const messages = [
    // Tool before pending approval
    { id: 1, session_id: 's1', sender_type: 'agent', sender_name: 'read_file', kind: 'tool_call', content: 'read', metadata: { tool: 'read_file', call_id: 'c1' } },
    // 1. Pending approval -> BREAK OUT
    { id: 2, session_id: 's1', sender_type: 'agent', kind: 'approval_request', content: 'Plan', metadata: { proposal_id: 'p-pending', mode: 'plan', status: 'pending' } },
    // 2. Resolved approval with ACTIVE dispatched_session_id -> BREAK OUT (preserves live ■ Stop Run)
    { id: 3, session_id: 's1', sender_type: 'agent', kind: 'approval_request', content: 'Dispatched', metadata: { proposal_id: 'p-active-dispatched', mode: 'dispatch', status: 'approved' } },
    // 3. Direct dispatch with ACTIVE dispatched_session_id -> BREAK OUT (preserves live Open + ■ Stop Override)
    {
      id: 4,
      session_id: 's1',
      sender_type: 'system',
      sender_name: 'agent:project',
      kind: 'status_change',
      content: 'Dispatched **FEAT-044**: Fix crash handling',
      metadata: {
        direct_dispatch: true,
        resolution: { target_item_id: 'FEAT-044', dispatched_session_id: 'sess-queued-override' },
      },
    },
    // 4. Direct dispatch with INACTIVE session whose title contains "crash" -> MUST FOLD (no false error breakout!)
    {
      id: 5,
      session_id: 's1',
      sender_type: 'system',
      sender_name: 'agent:project',
      kind: 'status_change',
      content: 'Dispatched **BUG-099**: Fix orphan crash on startup',
      metadata: {
        direct_dispatch: true,
        resolution: { target_item_id: 'BUG-099', dispatched_session_id: 'sess-done-override' },
      },
    },
    // Inactive resolved approval -> FOLDS together with #5 into one drawer
    { id: 6, session_id: 's1', sender_type: 'agent', kind: 'approval_request', content: 'Done dispatch', metadata: { proposal_id: 'p-inactive-dispatched', mode: 'dispatch', status: 'approved' } },
    // 5. Orphan reconciliation status_change -> BREAK OUT
    {
      id: 7,
      session_id: 's1',
      sender_type: 'system',
      sender_name: 'Handoff',
      kind: 'status_change',
      content: 'Session marked failed after runner restart.',
      metadata: { status: 'failed', orphan_reconciled: true },
    },
    // 6. Metadata is_error status_change -> BREAK OUT
    {
      id: 8,
      session_id: 's1',
      sender_type: 'system',
      sender_name: 'Handoff',
      kind: 'status_change',
      content: 'Runner exited unexpectedly.',
      metadata: { is_error: true },
    },
    // 7. quota_alert -> BREAK OUT
    {
      id: 9,
      session_id: 's1',
      sender_type: 'system',
      sender_name: 'Quota',
      kind: 'quota_alert',
      content: 'Quota threshold exceeded',
      metadata: {},
    },
    // 8. Agent plan reply -> BREAK OUT
    { id: 10, session_id: 's1', sender_type: 'agent', kind: 'plan', content: '## Plan', metadata: {} },
    // 9. User message -> BREAK OUT
    { id: 11, session_id: 's1', sender_type: 'user', kind: 'text', content: 'Proceed', metadata: {} },
  ];

  const entries = groupTimelineEntries(messages, {
    proposalMap,
    activeSessionIds: new Set(['s1']),
    activeDispatchedSessionIds: new Set(['s1', 'sess-running-target', 'sess-queued-override']),
    viewMode: 'clean',
  });

  assert.deepEqual(
    entries.map((e) => (e.type === 'activity_group' ? `group:${e.steps.length}` : `msg:${e.message.id}:${e.message.kind}`)),
    [
      'group:1',
      'msg:2:approval_request',
      'msg:3:approval_request',
      'msg:4:status_change',
      'group:2', // #5 (inactive direct_dispatch with "crash" in title) + #6 (inactive resolved approval)
      'msg:7:status_change',
      'msg:8:status_change',
      'msg:9:quota_alert',
      'msg:10:plan',
      'msg:11:text',
    ]
  );

  // Verify isErrorStatusChangeMessage guards ticket titles vs real error/orphan notices
  assert.equal(isErrorStatusChangeMessage(messages[4]), false);
  assert.equal(isErrorStatusChangeMessage(messages[6]), true);
  assert.equal(isErrorStatusChangeMessage(messages[7]), true);
  assert.equal(
    isErrorStatusChangeMessage({ kind: 'status_change', content: 'Session orphan reconciled', metadata: {} }),
    true
  );
  assert.equal(
    isErrorStatusChangeMessage({ kind: 'status_change', content: 'Approved proposal: Fix crash in parser', metadata: { proposal_id: 'p-1', decision: 'approved' } }),
    false
  );
});

test('FEAT-044 Clean/Full Trace preference persistence, Inspector toggle DOM, and app.js integration', () => {
  const map = new Map();
  const storage = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };

  assert.equal(CHAT_TRACE_MODE_STORAGE_KEY, 'handoff_chat_trace_mode');
  assert.equal(DEFAULT_CHAT_TRACE_MODE, 'clean');
  assert.equal(readChatTraceModePreference(storage), 'clean');

  assert.equal(writeChatTraceModePreference('full', storage), true);
  assert.equal(storage.getItem(CHAT_TRACE_MODE_STORAGE_KEY), 'full');
  assert.equal(readChatTraceModePreference(storage), 'full');

  assert.equal(writeChatTraceModePreference('clean', storage), true);
  assert.equal(readChatTraceModePreference(storage), 'clean');

  // Invalid values normalize to 'clean'
  storage.setItem(CHAT_TRACE_MODE_STORAGE_KEY, 'bogus');
  assert.equal(readChatTraceModePreference(storage), 'clean');
  assert.equal(normalizeChatTraceMode('FULL'), 'full');
  assert.equal(normalizeChatTraceMode('unknown'), 'clean');

  // Failing storage never throws
  const brokenStorage = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('quota');
    },
  };
  assert.equal(readChatTraceModePreference(brokenStorage), 'clean');
  assert.equal(writeChatTraceModePreference('full', brokenStorage), false);

  // Inspector DOM & strict CSP check
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  assert.ok(indexHtml.includes('id="inspectorTraceModeBar"'));
  assert.ok(indexHtml.includes('data-chat-trace-mode="clean"'));
  assert.ok(indexHtml.includes('data-chat-trace-mode="full"'));
  assert.ok(!/\son[a-z]+\s*=/i.test(indexHtml));

  // app.js wiring check
  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  assert.ok(appJs.includes('readChatTraceModePreference'));
  assert.ok(appJs.includes('writeChatTraceModePreference'));
  assert.ok(appJs.includes('inspectorTraceModeBar'));
  assert.ok(appJs.includes('activeDispatchedSessionIds'));
  assert.ok(appJs.includes('viewMode: state.chatTraceMode'));
});

test('BUG-008: bindChatActivityEvents binds root details elements and guards duplicate listeners via WeakSet', () => {
  const expandState = createActivityExpandState();
  const rootGroupToggleListeners = [];
  const childStepToggleListeners = [];
  const copyClickListeners = [];

  const childStepEl = {
    dataset: { activityStep: 'step-root-1' },
    open: false,
    matches: (sel) => sel === 'details[data-activity-step]',
    querySelectorAll: () => [],
    addEventListener(type, fn) {
      if (type === 'toggle') childStepToggleListeners.push(fn);
    },
  };

  const copyBtn = {
    dataset: { copyText: 'git status' },
    textContent: 'Copy',
    classList: {
      add() {},
      remove() {},
    },
    addEventListener(type, fn) {
      if (type === 'click') copyClickListeners.push(fn);
    },
  };

  // Root container IS the <details data-activity-group="..."> returned by patchTimelineChildren
  const rootGroupEl = {
    dataset: { activityGroup: 'grp-root-1' },
    open: false,
    matches: (sel) => sel === 'details[data-activity-group]',
    querySelectorAll(sel) {
      if (sel === 'details[data-activity-step]') return [childStepEl];
      if (sel === '.activity-copy-btn[data-copy-text]') return [copyBtn];
      return [];
    },
    addEventListener(type, fn) {
      if (type === 'toggle') rootGroupToggleListeners.push(fn);
    },
  };

  // Binding twice must attach each listener only once (WeakSet guard)
  bindChatActivityEvents(rootGroupEl, { expandState });
  bindChatActivityEvents(rootGroupEl, { expandState });
  bindChatActivityEvents(childStepEl, { expandState });
  bindChatActivityEvents(childStepEl, { expandState });

  assert.equal(rootGroupToggleListeners.length, 1);
  assert.equal(childStepToggleListeners.length, 1);
  assert.equal(copyClickListeners.length, 1);

  // Toggling root group & child step persists into expandState
  rootGroupEl.open = true;
  rootGroupToggleListeners[0]();
  assert.equal(isActivityGroupExpanded(expandState, 'grp-root-1'), true);

  childStepEl.open = true;
  childStepToggleListeners[0]();
  assert.equal(isActivityStepExpanded(expandState, 'step-root-1'), true);

  rootGroupEl.open = false;
  rootGroupToggleListeners[0]();
  assert.equal(isActivityGroupExpanded(expandState, 'grp-root-1'), false);
});

test('FEAT-051: Inter-Agent messages (agent_note, agent_ask, agent_answer) fold in Clean mode, render standalone cards in Full Trace, preserve hasResult live-turn safety & wire app.js signatures', () => {
  const messages = [
    {
      id: 201,
      session_id: 'sess-main',
      sender_type: 'user',
      sender_name: 'user',
      kind: 'text',
      content: 'Check status across projects',
      created_at: '2026-12-27T10:00:00.000Z',
    },
    {
      id: 202,
      session_id: null,
      sender_type: 'agent',
      sender_name: 'agent:FEAT-010',
      kind: 'agent_note',
      content: 'Updated API contract for **beta**.',
      metadata: {
        bus_kind: 'agent_note',
        source_item_id: 'FEAT-010',
        source_project: 'alpha',
        correlation_id: 'corr-1',
        hop_count: 1,
      },
      created_at: '2026-12-27T10:00:02.000Z',
    },
    {
      id: 203,
      session_id: 'sess-ask-done',
      sender_type: 'agent',
      sender_name: 'AGENT-ALPHA',
      kind: 'agent_ask',
      content: 'Which port does Beta listen on?',
      metadata: {
        bus_kind: 'agent_ask',
        source_item_id: 'AGENT-ALPHA',
        source_project: 'alpha',
        correlation_id: 'corr-2',
        hop_count: 1,
      },
      created_at: '2026-12-27T10:00:03.000Z',
    },
    {
      id: 204,
      session_id: 'sess-ask-done',
      sender_type: 'agent',
      sender_name: 'Beta Agent',
      kind: 'agent_answer',
      content: 'Port `3456` in `src/server.js`.',
      metadata: {
        bus_kind: 'agent_answer',
        source_item_id: 'AGENT-ALPHA',
        source_project: 'alpha',
        correlation_id: 'corr-2',
        hop_count: 1,
      },
      created_at: '2026-12-27T10:00:05.000Z',
    },
    {
      id: 205,
      session_id: 'sess-main',
      sender_type: 'agent',
      sender_name: 'Beta Agent',
      kind: 'text',
      content: 'All systems nominal.',
      created_at: '2026-12-27T10:00:06.000Z',
    },
  ];

  // 1. Helpers
  assert.equal(isInterAgentMessage(messages[0]), false);
  assert.equal(isInterAgentMessage(messages[1]), true);
  assert.equal(isInterAgentMessage(messages[2]), true);
  assert.equal(isInterAgentMessage(messages[3]), true);

  const noteInfo = extractInterAgentInfo(messages[1]);
  assert.equal(noteInfo.kindLabel, 'Peer Note');
  assert.equal(noteInfo.peerItemId, 'FEAT-010');
  assert.equal(noteInfo.direction, 'from');
  assert.equal(noteInfo.hopCount, 1);

  const answerInfo = extractInterAgentInfo(messages[3]);
  assert.equal(answerInfo.kindLabel, 'Peer Answer');
  assert.equal(answerInfo.peerItemId, 'AGENT-ALPHA');
  assert.equal(answerInfo.direction, 'to');
  assert.equal(answerInfo.hopCount, 1);

  // 2. Clean mode folds all 3 inter-agent messages into one per-turn activity drawer
  const cleanEntries = groupTimelineEntries(messages, { viewMode: 'clean' });
  assert.equal(cleanEntries.length, 3);
  assert.equal(cleanEntries[0].type, 'message');
  assert.equal(cleanEntries[1].type, 'activity_group');
  assert.equal(cleanEntries[1].steps.length, 3);
  assert.equal(cleanEntries[1].stats.counts.inter_agent, 3);
  assert.equal(cleanEntries[2].type, 'message');

  const drawerHtml = renderActivityGroupHtml(cleanEntries[1]);
  assert.match(drawerHtml, /3 peer exchanges/);
  assert.match(drawerHtml, /inter-agent-kind-pill is-note/);
  assert.match(drawerHtml, /inter-agent-kind-pill is-ask/);
  assert.match(drawerHtml, /inter-agent-kind-pill is-answer/);
  assert.match(drawerHtml, /data-open-item="FEAT-010"/);
  assert.match(drawerHtml, /data-open-item="AGENT-ALPHA"/);
  assert.match(drawerHtml, /hop 1/);
  assert.ok(!/\son[a-z]+\s*=/i.test(drawerHtml), 'Rendered activity drawer must stay strictly CSP-safe');

  // 3. Full Trace mode keeps all 3 inter-agent messages as standalone cards
  const fullEntries = groupTimelineEntries(messages, { viewMode: 'full' });
  assert.equal(fullEntries.length, 5);
  assert.ok(fullEntries.every((e) => e.type === 'message'));

  const cardHtml = renderInterAgentMessageCardHtml(messages[2], {
    renderMarkdown: (md) => `<p>${md}</p>`,
  });
  assert.match(cardHtml, /chat-msg sender-agent is-inter-agent is-inter-agent-ask/);
  assert.match(cardHtml, /data-inter-agent-kind="agent_ask"/);
  assert.match(cardHtml, /Peer Ask/);
  assert.match(cardHtml, /data-open-item="AGENT-ALPHA"/);
  assert.match(cardHtml, /hop 1/);
  assert.ok(!/\son[a-z]+\s*=/i.test(cardHtml), 'Standalone inter-agent card must stay strictly CSP-safe');

  // 4. Live-turn hasResult invariant:
  //    - Trailing agent_note in an active turn MUST stay status='done' (never stuck 'running')
  //    - Answered agent_ask MUST stay status='done' even if session is still listed active
  //    - Unanswered active agent_ask renders status='running'
  const liveEntries = groupTimelineEntries(
    [
      messages[1], // agent_note (hasResult: true)
      messages[2], // answered agent_ask (sess-ask-done)
      messages[3], // agent_answer (sess-ask-done)
      {
        id: 206,
        session_id: 'sess-ask-live',
        sender_type: 'agent',
        sender_name: 'AGENT-GAMMA',
        kind: 'agent_ask',
        content: 'Is migration 009 applied?',
        metadata: { bus_kind: 'agent_ask', source_item_id: 'AGENT-GAMMA', hop_count: 2 },
        created_at: '2026-12-27T10:00:08.000Z',
      },
    ],
    {
      activeSessionIds: new Set(['sess-ask-done', 'sess-ask-live']),
      hasActiveSession: true,
      viewMode: 'clean',
    }
  );
  assert.equal(liveEntries.length, 1);
  assert.equal(liveEntries[0].isLive, true);
  assert.equal(liveEntries[0].steps[0].hasResult, true);
  assert.equal(liveEntries[0].steps[0].status, 'done');
  assert.equal(liveEntries[0].steps[1].status, 'done', 'Answered agent_ask must not stay running');
  assert.equal(liveEntries[0].steps[2].status, 'done');
  assert.equal(liveEntries[0].steps[3].status, 'running', 'Active unanswered agent_ask should show running');
  assert.equal(liveEntries[0].activeStep.id, liveEntries[0].steps[3].id);

  // Trailing completed agent_note alone during an active main turn must NOT become running
  const liveNoteOnly = groupTimelineEntries([messages[1]], {
    activeSessionIds: new Set(['sess-main']),
    hasActiveSession: true,
    viewMode: 'clean',
  });
  assert.equal(liveNoteOnly[0].steps[0].hasResult, true);
  assert.equal(liveNoteOnly[0].steps[0].status, 'done');

  // 5. Provenance HTML escapes untrusted characters cleanly
  const xssHtml = renderInterAgentProvenanceHtml({
    kindSlug: 'note',
    kindLabel: 'Peer Note',
    peerItemId: 'FEAT-1"><script>alert(1)</script>',
    direction: 'from',
    hopCount: 2,
  });
  assert.ok(!xssHtml.includes('<script>'));
  assert.match(xssHtml, /hop 2/);

  // 6. app.js & styles.css wiring check (BUG-008 keyed patching & domain signatures)
  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  assert.ok(appJs.includes('isInterAgentMessage'));
  assert.ok(appJs.includes('renderInterAgentMessageCardHtml'));
  assert.ok(appJs.includes('s.interAgentInfo'));
  assert.ok(appJs.includes('msg?.metadata?.bus_kind'));
  assert.ok(appJs.includes('msg?.metadata?.hop_count'));

  const stylesCss = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
  assert.ok(stylesCss.includes('.chat-msg.is-inter-agent'));
  assert.ok(stylesCss.includes('.inter-agent-item-chip'));
  assert.ok(stylesCss.includes('.inter-agent-hop-pill'));
  assert.ok(stylesCss.includes('.activity-cat-icon.cat-inter_agent'));

  // 7. Clicking .inter-agent-item-chip[data-open-item] inside .activity-step-summary prevents
  //    toggling the parent <details> while allowing [data-open-item] click handler to run
  const chipClickListeners = [];
  const summaryChipBtn = {
    dataset: { openItem: 'AGENT-ALPHA' },
    addEventListener(type, fn) {
      if (type === 'click') chipClickListeners.push(fn);
    },
  };
  const fakeDrawer = {
    matches: () => false,
    querySelectorAll(sel) {
      if (sel.includes('.activity-step-summary [data-open-item]')) return [summaryChipBtn];
      return [];
    },
  };
  bindChatActivityEvents(fakeDrawer);
  assert.equal(chipClickListeners.length, 1);
  let prevented = false;
  chipClickListeners[0]({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true, 'Summary item chip click must call preventDefault() to avoid toggling <details>');
});

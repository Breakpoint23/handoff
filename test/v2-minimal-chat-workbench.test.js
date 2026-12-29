import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  INSPECTOR_STORAGE_KEY,
  DEFAULT_TICKET_CHAT_ACTION,
  DEFAULT_AGENT_CHAT_ACTION,
  getDefaultChatAction,
  readInspectorOpenPreference,
  writeInspectorOpenPreference,
  resolveInitialInspectorOpen,
  getComposerModes,
  normalizeChatAction,
  getComposerModeMeta,
  getChatInputPlaceholder,
  renderModePopoverOptionsHtml,
  formatShortModelName,
  formatHarnessModelPill,
  getActiveSubagents,
  renderLiveSubagentsBarHtml,
  renderSubagentHistoryHtml,
  renderInspectorTelemetrySummaryHtml,
  renderChatMessageMetaHtml,
  renderDrawerHeaderSummaryHtml,
  shouldHandleInspectorShortcut,
  parseAgentOverviewBody,
  extractApprovedPlanMarkdown,
  renderApprovedPlansDisclosureHtml,
} from '../public/js/modules/chat-workbench.js';
import { renderComposerQuotaBannerHtml } from '../public/js/modules/quota-dashboard.js';
import { defaultActionLabel } from '../public/js/modules/minimal-views.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
}

test('Inspector persistence defaults to collapsed full-width chat and handles storage safely', () => {
  const storage = createMemoryStorage();
  assert.equal(readInspectorOpenPreference(storage), false);
  assert.equal(
    resolveInitialInspectorOpen({ initialPane: 'chat', isCompactViewport: false, storage }),
    false
  );

  assert.equal(writeInspectorOpenPreference(true, storage), true);
  assert.equal(storage.getItem(INSPECTOR_STORAGE_KEY), 'true');
  assert.equal(readInspectorOpenPreference(storage), true);
  assert.equal(
    resolveInitialInspectorOpen({ initialPane: 'chat', isCompactViewport: false, storage }),
    true
  );

  // Mobile/compact viewports always open on chat unless details pane is explicitly requested
  assert.equal(
    resolveInitialInspectorOpen({ initialPane: 'chat', isCompactViewport: true, storage }),
    false
  );
  assert.equal(
    resolveInitialInspectorOpen({ initialPane: 'details', isCompactViewport: true, storage }),
    true
  );

  // Failing storage never throws
  const brokenStorage = {
    getItem() {
      throw new Error('blocked');
    },
    setItem() {
      throw new Error('quota exceeded');
    },
  };
  assert.equal(readInspectorOpenPreference(brokenStorage), false);
  assert.equal(writeInspectorOpenPreference(true, brokenStorage), false);
});

test('Composer mode helpers unify ticket and agent modes cleanly without inline handlers', () => {
  assert.equal(DEFAULT_TICKET_CHAT_ACTION, 'orchestrate');
  assert.equal(DEFAULT_AGENT_CHAT_ACTION, 'message');
  assert.equal(getDefaultChatAction(false), 'orchestrate');
  assert.equal(getDefaultChatAction(true), 'message');

  const ticketModes = getComposerModes(false);
  assert.deepEqual(
    ticketModes.map((m) => m.action),
    ['orchestrate', 'plan', 'work', 'message', 'merge']
  );

  const agentModes = getComposerModes(true);
  assert.deepEqual(
    agentModes.map((m) => m.action),
    ['message', 'plan', 'work']
  );
  assert.equal(getComposerModeMeta('message', true).label, 'Advisor');
  assert.equal(getComposerModeMeta('plan', true).label, 'Research & Plan');
  assert.match(
    getComposerModeMeta('plan', true).description,
    /External web, papers & methodology \+ codebase research, independent plan review & ticket breakdown/i
  );
  assert.equal(getComposerModeMeta('work', true).label, 'Hands-On');
  assert.equal(defaultActionLabel('plan', { isAgent: true }), 'Research & Plan');
  assert.equal(defaultActionLabel('message', { isAgent: true }), 'Advisor');
  assert.equal(defaultActionLabel('work', { isAgent: true }), 'Hands-On');

  // Agent channels clamp ticket-only actions back to Advisor ('message') while preserving 'plan'; tickets default to Run Pipeline ('orchestrate')
  assert.equal(normalizeChatAction('orchestrate', true), 'message');
  assert.equal(normalizeChatAction('plan', true), 'plan');
  assert.equal(normalizeChatAction('orchestrate', false), 'orchestrate');
  assert.equal(normalizeChatAction('unknown', false), 'orchestrate');
  assert.equal(normalizeChatAction('', false), 'orchestrate');
  assert.equal(normalizeChatAction('', true), 'message');

  const ticketHtml = renderModePopoverOptionsHtml({ isAgent: false, activeAction: 'orchestrate' });
  assert.ok(ticketHtml.includes('data-chat-action="orchestrate"'));
  assert.ok(ticketHtml.includes('aria-checked="true"'));
  assert.ok(ticketHtml.includes('>Run Pipeline<'));
  assert.ok(ticketHtml.includes('>Plan First<'));
  assert.ok(ticketHtml.includes('>Quick Work<'));
  assert.ok(ticketHtml.includes('>Chat<'));
  assert.ok(ticketHtml.includes('Manual fallback'));
  assert.ok(ticketHtml.includes('Merge (Manual)'));
  assert.ok(!/\son[a-z]+\s*=/i.test(ticketHtml));

  const agentHtml = renderModePopoverOptionsHtml({ isAgent: true, activeAction: 'plan' });
  assert.ok(agentHtml.includes('Advisor'));
  assert.ok(agentHtml.includes('Research &amp; Plan'));
  assert.ok(agentHtml.includes('data-chat-action="plan"'));
  assert.ok(agentHtml.includes('Hands-On'));
  assert.ok(!agentHtml.includes('Run Pipeline'));
  assert.ok(!agentHtml.includes('Manual fallback'));
  assert.ok(!/\son[a-z]+\s*=/i.test(agentHtml));

  const wsPlanPlaceholder = getChatInputPlaceholder({ action: 'plan', isAgent: true, isWorkspaceAgent: true });
  assert.ok(wsPlanPlaceholder.includes('Workspace Agent (Research & Plan)'));
  assert.match(wsPlanPlaceholder, /external web\/papers\/methodology \+ cross-repo research/i);
  const projPlanPlaceholder = getChatInputPlaceholder({ action: 'plan', isAgent: true, isWorkspaceAgent: false });
  assert.ok(projPlanPlaceholder.includes('Project Agent (Research & Plan)'));
  assert.match(projPlanPlaceholder, /external web\/papers\/methodology \+ codebase research/i);
  assert.ok(getChatInputPlaceholder({ action: 'work', isAgent: true, isWorkspaceAgent: true }).includes('Workspace Agent (Hands-On)'));
  assert.ok(getChatInputPlaceholder({ action: 'message', isAgent: true, isWorkspaceAgent: false }).includes('Project Agent (Advisor)'));
  assert.ok(getChatInputPlaceholder({ action: 'orchestrate', isAgent: false }).includes('Run Pipeline'));
  assert.ok(getChatInputPlaceholder({ action: 'plan', isAgent: false }).includes('Plan First'));
  assert.ok(getChatInputPlaceholder({ action: 'work', isAgent: false }).includes('Quick Work'));
  assert.ok(getChatInputPlaceholder({ action: 'work', isAgent: false }).includes('Independent Code Review'));
});

test('Harness & model pill formatter produces compact labels and switching hints', () => {
  assert.equal(formatShortModelName(''), 'default');
  assert.equal(formatShortModelName('flash'), 'flash');
  assert.equal(formatShortModelName('google/gemini-2.5-flash'), 'gemini-2.5-flash');

  const defPill = formatHarnessModelPill({ harness: 'agy', model: '', isFast: false });
  assert.equal(defPill.label, 'agy · default');
  assert.equal(defPill.isSwitching, false);

  const fastPill = formatHarnessModelPill({
    harness: 'opencode',
    model: 'google/gemini-2.5-flash',
    isFast: true,
    switchingFrom: 'agy',
  });
  assert.equal(fastPill.label, 'opencode · gemini-2.5-flash ⚡');
  assert.equal(fastPill.isSwitching, true);
  assert.ok(fastPill.title.includes('google/gemini-2.5-flash'));
  assert.ok(fastPill.title.includes('switching from agy'));
});

function hasInlineEventHandler(html) {
  const tags = String(html || '').match(/<[^>]*>/g) || [];
  return tags.some((tag) => /\son[a-z]+\s*=/i.test(tag.replace(/"[^"]*"/g, '""')));
}

test('Drawer header minimal summary renders borderless identity/status, quiet live dot, PR link, and omits loud chips', () => {
  const sessions = [
    {
      id: 'coord-1',
      action: 'work',
      status: 'running',
      harness: 'agy',
      model: 'google/gemini-3-pro',
      reasoning_effort: 'xhigh',
      usage: { total_tokens: 14000, thinking_tokens: 3000 },
    },
  ];
  const ticketHtml = renderDrawerHeaderSummaryHtml({
    item: {
      id: 'FEAT-045',
      project: 'handoff',
      status: 'in_progress',
      priority: 'high',
      code_branch: 'feat/feat-045-minimal-drawer-header',
      code_pr: 'https://github.com/acme/handoff/pull/42',
      chat_model: 'gemini-3-pro',
      chat_effort: 'xhigh',
    },
    isAgent: false,
    defaultBranch: 'v2',
    sessions,
  });
  assert.ok(ticketHtml.includes('drawer-summary-item'));
  assert.ok(!ticketHtml.includes('drawer-summary-chip'));
  assert.ok(ticketHtml.includes('In Progress'));
  assert.ok(ticketHtml.includes('drawer-live-dot status-running'));
  assert.ok(ticketHtml.includes('Running'));
  assert.ok(ticketHtml.includes('title="agy · google/gemini-3-pro · xhigh"'));
  assert.ok(ticketHtml.includes('drawer-summary-base-branch is-non-main'));
  assert.ok(ticketHtml.includes('base: v2'));
  assert.ok(ticketHtml.includes('PR ↗'));
  // Secondary metadata removed from top bar (lives in collapsible Details Inspector)
  assert.ok(!ticketHtml.includes('drawer-summary-priority'));
  assert.ok(!ticketHtml.includes('feat/feat-045-minimal-drawer-header'));
  assert.ok(!ticketHtml.includes('14.0k tok'));
  assert.ok(!ticketHtml.includes('📌'));
  assert.ok(!/\son[a-z]+\s*=/i.test(ticketHtml));

  // Idle ticket omits live dot
  const idleTicketHtml = renderDrawerHeaderSummaryHtml({
    item: { id: 'FEAT-046', project: 'handoff', status: 'todo', priority: 'low' },
    isAgent: false,
    sessions: [{ id: 'coord-done', status: 'completed', harness: 'agy', usage: { total_tokens: 5000 } }],
  });
  assert.ok(idleTicketHtml.includes('Todo'));
  assert.ok(!idleTicketHtml.includes('drawer-live-dot'));
  assert.ok(!idleTicketHtml.includes('5.0k tok'));

  // Blocks unsafe javascript: PR links and escapes interpolated attributes
  const xssTicketHtml = renderDrawerHeaderSummaryHtml({
    item: {
      id: 'BUG-1',
      project: 'handoff',
      status: 'todo',
      priority: 'critical',
      code_pr: 'javascript:alert(1)',
    },
    isAgent: false,
    defaultBranch: 'v2"><script>alert(1)</script>',
    sessions: [{ id: 'c1', status: 'waiting_approval', harness: 'agy', model: '<img src=x onerror=alert(1)>' }],
  });
  assert.ok(!xssTicketHtml.includes('<script>'));
  assert.ok(!xssTicketHtml.includes('<img '));
  assert.ok(xssTicketHtml.includes('&lt;img'));
  assert.ok(!xssTicketHtml.includes('javascript:'));
  assert.ok(xssTicketHtml.includes('Approval'));
  assert.equal(hasInlineEventHandler(xssTicketHtml), false);

  const agentActiveHtml = renderDrawerHeaderSummaryHtml({
    item: { id: 'AGENT-HANDOFF', project: 'handoff' },
    isAgent: true,
    activeRunsCount: 2,
    openItemsCount: 7,
    projectName: 'Handoff',
    defaultBranch: 'v2',
  });
  assert.ok(agentActiveHtml.includes('Handoff'));
  assert.ok(agentActiveHtml.includes('base: v2'));
  assert.ok(agentActiveHtml.includes('7 open'));
  assert.ok(agentActiveHtml.includes('2 active runs'));
  assert.ok(agentActiveHtml.includes('drawer-summary-runs is-active'));
  assert.ok(agentActiveHtml.includes('drawer-live-dot'));

  // Agent running its own session shows quiet live dot even when activeRunsCount === 0
  const agentOwnRunHtml = renderDrawerHeaderSummaryHtml({
    item: { id: 'AGENT-WORKSPACE', project: 'general' },
    isAgent: true,
    activeRunsCount: 0,
    openItemsCount: 4,
    sessions: [{ id: 'ws-1', status: 'queued', harness: 'codex', model: 'gpt-5.4' }],
  });
  assert.ok(agentOwnRunHtml.includes('drawer-summary-runs is-active'));
  assert.ok(agentOwnRunHtml.includes('drawer-live-dot status-queued'));
  assert.ok(agentOwnRunHtml.includes('Queued'));
  assert.ok(agentOwnRunHtml.includes('codex · gpt-5.4'));

  // Idle agent omits "0 active runs" and live dot
  const wsIdleHtml = renderDrawerHeaderSummaryHtml({
    item: { id: 'AGENT-WORKSPACE', project: 'general' },
    isAgent: true,
    activeRunsCount: 0,
    openItemsCount: 3,
    sessions: [{ id: 'ws-old', status: 'completed', harness: 'agy', usage: { total_tokens: 9000 } }],
  });
  assert.ok(wsIdleHtml.includes('Workspace'));
  assert.ok(wsIdleHtml.includes('3 open'));
  assert.ok(!wsIdleHtml.includes('0 active runs'));
  assert.ok(!wsIdleHtml.includes('is-active'));
  assert.ok(!wsIdleHtml.includes('drawer-live-dot'));
  assert.ok(!wsIdleHtml.includes('9.0k tok'));
});

test('Live-only subagents strip hides when idle, guards against orphaned past runs, and renders compact active stages', () => {
  // Empty or completed-only subagents stay hidden (empty HTML)
  assert.deepEqual(getActiveSubagents([]), []);
  assert.equal(renderLiveSubagentsBarHtml([]), '');

  const historicalOnly = [
    { id: 'c1', status: 'completed' },
    { id: 's1', parent_session_id: 'c1', role: 'Planner', status: 'completed', model: 'gemini-3-pro' },
    { id: 's2', parent_session_id: 'c1', role: 'Reviewer', status: 'failed', model: 'codex' },
  ];
  assert.deepEqual(getActiveSubagents(historicalOnly), []);
  assert.equal(renderLiveSubagentsBarHtml(historicalOnly), '');

  // Stale-subagent guard: orphaned 'running' subagent under a completed coordinator must NOT leak
  const orphanedPastRun = [
    { id: 'c-old', status: 'completed' },
    { id: 's-orphan', parent_session_id: 'c-old', role: 'Stale Implementer', status: 'running' },
  ];
  assert.deepEqual(getActiveSubagents(orphanedPastRun), []);
  assert.equal(renderLiveSubagentsBarHtml(orphanedPastRun), '');

  // Active coordinator: only active subagents belonging to the active coordinator render
  const mixedRuns = [
    { id: 'c-live', status: 'running', harness: 'agy' },
    { id: 'c-old', status: 'completed', harness: 'agy' },
    { id: 's-done', parent_session_id: 'c-live', role: 'Planner', status: 'completed', model: 'google/gemini-3-pro' },
    {
      id: 's-active',
      parent_session_id: 'c-live',
      role: 'Implementer',
      status: 'running',
      model: 'google/gemini-3-pro',
      metadata: { summary: 'Editing chat workbench' },
    },
    { id: 's-stale', parent_session_id: 'c-old', role: 'Old Reviewer', status: 'running' },
  ];
  const active = getActiveSubagents(mixedRuns, { activeParentId: 'c-live' });
  assert.deepEqual(
    active.map((s) => s.id),
    ['s-active']
  );

  const liveHtml = renderLiveSubagentsBarHtml(mixedRuns, { activeParentId: 'c-live' });
  assert.ok(liveHtml.includes('Active stage'));
  assert.ok(liveHtml.includes('Implementer'));
  assert.ok(liveHtml.includes('gemini-3-pro'));
  assert.ok(liveHtml.includes('Editing chat workbench'));
  assert.ok(!liveHtml.includes('Planner'));
  assert.ok(!liveHtml.includes('Old Reviewer'));
  assert.ok(!/<[^>]*\son[a-z]+\s*=/i.test(liveHtml));

  // XSS escaping in role/model/summary
  const xssLiveHtml = renderLiveSubagentsBarHtml([
    {
      id: 's-xss',
      parent_session_id: 'c-live',
      role: '<script>alert(1)</script>',
      status: 'queued',
      model: '"><img src=x onerror=alert(1)>',
      metadata: { summary: '<b>bad</b>' },
    },
  ]);
  assert.ok(!xssLiveHtml.includes('<script>'));
  assert.ok(!xssLiveHtml.includes('<img '));
  assert.ok(xssLiveHtml.includes('&quot;&gt;&lt;img'));
  assert.equal(hasInlineEventHandler(xssLiveHtml), false);
});

test('Inspector telemetry summary and subagent history render full secondary metadata with XSS safety', () => {
  assert.equal(renderInspectorTelemetrySummaryHtml([], null), '');
  assert.equal(renderSubagentHistoryHtml([]), '');

  const sessions = [
    {
      id: 'c1',
      status: 'completed',
      harness: 'agy',
      model: 'google/gemini-3-pro',
      reasoning_effort: 'high',
      usage: { input_tokens: 8000, output_tokens: 2000, thinking_tokens: 1500, total_tokens: 11500 },
    },
    {
      id: 's1',
      parent_session_id: 'c1',
      role: 'Code Reviewer',
      status: 'completed',
      harness: 'codex',
      model: 'openai/gpt-5.4',
      reasoning_effort: 'medium',
      duration_ms: 5400,
      usage: { total_tokens: 3200, input_tokens: 2400, output_tokens: 800 },
      metadata: { summary: 'Verified header chrome and CSP' },
      finished_at: '2026-12-27T05:00:00Z',
    },
  ];

  const telemetryHtml = renderInspectorTelemetrySummaryHtml(sessions, {
    chat_model: 'google/gemini-3-pro',
    chat_effort: 'high',
  });
  assert.ok(telemetryHtml.includes('Sticky: agy · gemini-3-pro · high'));
  assert.ok(telemetryHtml.includes('1 run'));
  assert.ok(telemetryHtml.includes('11.5k tok'));
  assert.ok(telemetryHtml.includes('Think: 1.5k'));
  assert.ok(!/<[^>]*\son[a-z]+\s*=/i.test(telemetryHtml));

  // Ticket inspector omits duplicate runs/tokens when section header already displays them
  const modelOnlyTelemetryHtml = renderInspectorTelemetrySummaryHtml(
    sessions,
    { chat_model: 'google/gemini-3-pro', chat_effort: 'high' },
    { includeUsage: false }
  );
  assert.ok(modelOnlyTelemetryHtml.includes('Sticky: agy · gemini-3-pro · high'));
  assert.ok(!modelOnlyTelemetryHtml.includes('1 run'));
  assert.ok(!modelOnlyTelemetryHtml.includes('11.5k tok'));

  const subHistoryHtml = renderSubagentHistoryHtml(sessions);
  assert.ok(subHistoryHtml.includes('Code Reviewer'));
  assert.ok(subHistoryHtml.includes('codex · gpt-5.4'));
  assert.ok(subHistoryHtml.includes('class="effort-pill">medium</span>'));
  assert.ok(subHistoryHtml.includes('3.2k tok'));
  assert.ok(subHistoryHtml.includes('5.4s'));
  assert.ok(subHistoryHtml.includes('Verified header chrome and CSP'));
  assert.ok(!/<[^>]*\son[a-z]+\s*=/i.test(subHistoryHtml));

  const xssSubHtml = renderSubagentHistoryHtml([
    {
      id: 's-xss',
      parent_session_id: 'c1',
      role: '<script>evil()</script>',
      status: 'failed',
      model: '"><img src=x onerror=alert(1)>',
      metadata: { summary: '<svg onload=alert(1)>' },
    },
  ]);
  assert.ok(!xssSubHtml.includes('<script>'));
  assert.ok(!xssSubHtml.includes('<img '));
  assert.ok(!xssSubHtml.includes('<svg '));
  assert.ok(xssSubHtml.includes('&quot;&gt;&lt;img'));
  assert.equal(hasInlineEventHandler(xssSubHtml), false);
});

test('Per-message metadata helper produces compact hover-only inline spans with full tooltips and XSS escaping', () => {
  const empty = renderChatMessageMetaHtml({ metadata: {} });
  assert.deepEqual(empty, { headerTagHtml: '', headerStatsHtml: '', tooltipText: '' });

  const meta = renderChatMessageMetaHtml(
    {
      metadata: {
        action: 'work',
        harness: 'agy',
        model: 'google/gemini-3-pro',
        effort: 'xhigh',
        duration_ms: 4200,
        num_turns: 3,
        usage: { input_tokens: 9000, output_tokens: 2000, thinking_tokens: 3000, total_tokens: 14000 },
      },
    },
    {
      actionLabel: (a) => (a === 'work' ? 'Quick Work' : a),
    }
  );
  assert.ok(meta.headerTagHtml.includes('class="chat-action-tag"'));
  assert.ok(meta.headerTagHtml.includes('Quick Work · gemini-3-pro · xhigh'));
  assert.ok(meta.headerStatsHtml.includes('class="chat-stats-foot"'));
  assert.ok(meta.headerStatsHtml.includes('14.0k tok · 4.2s · 3 turns'));
  assert.ok(meta.tooltipText.includes('Quick Work'));
  assert.ok(meta.tooltipText.includes('agy'));
  assert.ok(meta.tooltipText.includes('google/gemini-3-pro'));
  assert.ok(meta.tooltipText.includes('effort:xhigh'));
  assert.ok(meta.tooltipText.includes('Think: 3.0k'));
  assert.ok(!/<[^>]*\son[a-z]+\s*=/i.test(meta.headerTagHtml + meta.headerStatsHtml));

  const xssMeta = renderChatMessageMetaHtml({
    metadata: {
      action: '<script>x</script>',
      model: '"><img src=x onerror=alert(1)>',
    },
  });
  assert.ok(!xssMeta.headerTagHtml.includes('<script>'));
  assert.ok(!xssMeta.headerTagHtml.includes('<img '));
  assert.ok(xssMeta.headerTagHtml.includes('&quot;&gt;&lt;img'));
  assert.equal(hasInlineEventHandler(xssMeta.headerTagHtml), false);
});

test('Inspector keyboard shortcut I respects drawer/modal state and typing targets', () => {
  assert.equal(
    shouldHandleInspectorShortcut({ key: 'i' }, { drawerOpen: true, modalOpen: false }),
    true
  );
  assert.equal(
    shouldHandleInspectorShortcut({ key: 'I' }, { drawerOpen: true, modalOpen: false }),
    true
  );
  assert.equal(
    shouldHandleInspectorShortcut({ key: 'i' }, { drawerOpen: false, modalOpen: false }),
    false
  );
  assert.equal(
    shouldHandleInspectorShortcut({ key: 'i' }, { drawerOpen: true, modalOpen: true }),
    false
  );
  assert.equal(
    shouldHandleInspectorShortcut({ key: 'i', metaKey: true }, { drawerOpen: true, modalOpen: false }),
    false
  );
  assert.equal(
    shouldHandleInspectorShortcut(
      { key: 'i', target: { tagName: 'TEXTAREA' } },
      { drawerOpen: true, modalOpen: false }
    ),
    false
  );
  assert.equal(
    shouldHandleInspectorShortcut(
      { key: 'i' },
      { drawerOpen: true, modalOpen: false, activeElement: { tagName: 'INPUT' } }
    ),
    false
  );
  assert.equal(
    shouldHandleInspectorShortcut(
      { key: 'i' },
      { drawerOpen: true, modalOpen: false, activeElement: { tagName: 'DIV', isContentEditable: true } }
    ),
    false
  );
});

test('Composer quota banner stays hidden unless harness is actively rate-limited or exhausted', () => {
  const quota = {
    byHarness: {
      agy: { harness: 'agy', name: 'Antigravity', status: 'warning', percentUsed: 95 },
      opencode: { harness: 'opencode', name: 'OpenCode', status: 'rate_limited', percentUsed: 100 },
      gemini: { harness: 'gemini', name: 'Gemini CLI', status: 'exhausted', percentUsed: 100 },
    },
    harnesses: [
      { harness: 'agy', name: 'Antigravity', installed: true, status: 'warning' },
      { harness: 'opencode', name: 'OpenCode', installed: true, status: 'rate_limited' },
      { harness: 'gemini', name: 'Gemini CLI', installed: true, status: 'exhausted' },
    ],
  };

  assert.equal(renderComposerQuotaBannerHtml('agy', { quota }), '');
  assert.ok(renderComposerQuotaBannerHtml('opencode', { quota }).includes('Rate Limited'));
  assert.ok(renderComposerQuotaBannerHtml('gemini', { quota }).includes('Exhausted'));
});

test('public/index.html enforces strict CSP and minimalist Phase 1 drawer/composer structure', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');

  // Strict CSP: zero inline on* event handlers
  assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'index.html must not contain inline on* handlers');

  // Legacy split, stacked composer rows, and permanent subagents header removed
  assert.equal(html.includes('workbench-split'), false);
  assert.equal(html.includes('id="agentComposerControls"'), false);
  assert.equal(html.includes('id="chatActionGroup"'), false);
  assert.equal(html.includes('id="chatHarnessBar"'), false);
  assert.equal(html.includes('id="drawerMobileTabs"'), false);
  assert.equal(html.includes('id="chatSubagentsCount"'), false);
  assert.equal(html.includes('⚡ Sub-Agents'), false);

  assert.ok(html.includes('>Run Pipeline<'), 'Initial ticket mode pill should default to Run Pipeline');

  // New minimalist workbench and inspector elements present
  for (const id of [
    'drawerHeaderSummary',
    'btnToggleInspector',
    'drawerInspector',
    'chatSubagentsBar',
    'chatSubagentsList',
    'drawerTelemetrySummary',
    'drawerSubagentsHistorySection',
    'drawerSubagentsHistoryCount',
    'drawerSubagentsHistoryList',
    'chatModePopover',
    'chatHarnessPopover',
    'btnChatModePill',
    'btnChatHarnessPill',
    'btnAgentFastModel',
    'btnAgentResetChat',
    'btnStopSession',
    'btnSendChat',
    'chatQuotaBanner',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `Expected element id="${id}" in public/index.html`);
  }

  // Hover-only borderless chat message metadata is scoped strictly to .chat-msg-header (preserving approval card .chat-action-tag pills)
  const css = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
  assert.ok(css.includes('.chat-msg-header .chat-action-tag'));
  assert.ok(css.includes('.chat-msg-header .chat-stats-foot'));
  assert.ok(css.includes('.drawer-summary-item'));
  assert.ok(css.includes('.drawer-live-dot'));

  // Strict CSP across touched workbench JS files
  for (const rel of ['public/js/modules/chat-workbench.js', 'public/js/app.js']) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.equal(/\son(?:click|change|input|submit|keydown|keyup|error|load)\s*=/i.test(src), false, `Inline handler found in ${rel}`);
  }

  // Regression guard: sticky model/effort changes & drawer switches keep Inspector telemetry and live subagents bar in sync
  const appSrc = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  const persistBlock = appSrc.slice(
    appSrc.indexOf('async function persistActiveChatPreferences'),
    appSrc.indexOf('function syncChatModelCapabilityNote')
  );
  assert.ok(persistBlock.includes('renderDrawerSessionHistory()'), 'persistActiveChatPreferences must refresh ticket inspector telemetry');
  assert.ok(persistBlock.includes('renderAgentOverviewPane(res.item)'), 'persistActiveChatPreferences must refresh agent overview telemetry');

  const openBlock = appSrc.slice(
    appSrc.indexOf('async function openItemDrawer'),
    appSrc.indexOf('// Connect SSE stream before fetching initial chat')
  );
  assert.ok(openBlock.includes("$('chatSubagentsBar')?.classList.add('hidden')"), 'openItemDrawer must reset live subagents strip on drawer switch');

  // BUG-013: Agent Overview pane strips legacy update walls and surfaces collapsed Approved Plans into Canvas Artifact viewer
  const overviewBlock = appSrc.slice(
    appSrc.indexOf('function renderAgentOverviewPane'),
    appSrc.indexOf('function getChatAutoModelInfo')
  );
  assert.ok(overviewBlock.includes('parseAgentOverviewBody(item.body)'));
  assert.ok(overviewBlock.includes('renderApprovedPlansDisclosureHtml('));
  assert.ok(overviewBlock.includes('openCanvasArtifact('));
  assert.ok(overviewBlock.includes('openApprovalDetailModal('));
  assert.ok(css.includes('.agent-ov-plans-disclosure'));
  assert.ok(css.includes('.agent-ov-plan-row'));
});

test('BUG-013: parseAgentOverviewBody strips legacy update walls while preserving clean descriptions and fallback', () => {
  assert.equal(
    parseAgentOverviewBody('Persistent coordinator for the Handoff repo.'),
    'Persistent coordinator for the Handoff repo.'
  );

  // Strips single and repeated ### Update (...) blocks
  assert.equal(
    parseAgentOverviewBody(
      'Persistent project coordinator.\n\n### Update (agent:agy · 2026-12-20 10:00)\nLong plan wall\n\n### Update (agent:agy · 2026-12-21 12:00)\nAnother wall'
    ),
    'Persistent project coordinator.'
  );

  // Handles Windows CRLF line endings cleanly
  assert.equal(
    parseAgentOverviewBody(
      'Workspace coordinator.\r\n\r\n### Update (agent:agy · 2026-12-20 10:00)\r\nPlan body'
    ),
    'Workspace coordinator.'
  );

  // Leading ### Update ( falls back to default description
  assert.equal(
    parseAgentOverviewBody('### Update (agent:agy · 2026-12-20 10:00)\nOnly update content'),
    'Persistent coordinator and repository assistant.'
  );
  assert.equal(
    parseAgentOverviewBody('   \n### Update (agent:agy · 2026-12-20 10:00)\nOnly update content'),
    'Persistent coordinator and repository assistant.'
  );

  // Empty/null/undefined fallback
  assert.equal(parseAgentOverviewBody(''), 'Persistent coordinator and repository assistant.');
  assert.equal(parseAgentOverviewBody('   \n\t  '), 'Persistent coordinator and repository assistant.');
  assert.equal(parseAgentOverviewBody(null), 'Persistent coordinator and repository assistant.');
  assert.equal(parseAgentOverviewBody(undefined, 'Custom fallback.'), 'Custom fallback.');

  // Does not falsely strip headings like "### Updates" without "("
  assert.equal(
    parseAgentOverviewBody('Coordinator overview.\n\n### Updates\nNot a legacy append_note marker.'),
    'Coordinator overview.\n\n### Updates\nNot a legacy append_note marker.'
  );
});

test('BUG-013: extractApprovedPlanMarkdown and renderApprovedPlansDisclosureHtml filter, sort, escape, and stay collapsed by default', () => {
  assert.equal(extractApprovedPlanMarkdown(null), '');
  assert.equal(
    extractApprovedPlanMarkdown({
      title: 'Fallback Title',
      summary: 'Summary text',
      payload: { append_note: '  ## Plan Details\n- Item 1  ' },
    }),
    '## Plan Details\n- Item 1'
  );
  assert.equal(
    extractApprovedPlanMarkdown({
      title: 'Fallback Title',
      summary: 'Summary text',
      payload: { appendNote: 'CamelCase note' },
    }),
    'CamelCase note'
  );
  assert.equal(
    extractApprovedPlanMarkdown({
      title: 'Fallback Title',
      summary: 'Summary fallback',
      payload: {},
    }),
    'Summary fallback'
  );

  // Empty when no approved plans exist
  assert.equal(
    renderApprovedPlansDisclosureHtml([
      { id: 'p-pending', mode: 'plan', status: 'pending', title: 'Pending Plan' },
      { id: 'p-rejected', mode: 'plan', status: 'rejected', title: 'Rejected Plan' },
      { id: 'p-update', mode: 'update', status: 'approved', title: 'Approved Update' },
    ]),
    ''
  );

  const proposals = [
    {
      id: 'plan-old',
      mode: 'plan',
      status: 'approved',
      title: 'Older Architecture Plan',
      created_at: '2026-12-10T10:00:00Z',
      resolved_at: '2026-12-10T11:00:00Z',
    },
    {
      id: 'plan-new',
      mode: 'plan',
      status: 'approved',
      title: 'Latest <script>alert(1)</script> Plan',
      created_at: '2026-12-20T10:00:00Z',
      resolved_at: '2026-12-20T12:00:00Z',
    },
    {
      id: 'plan-mid',
      mode: 'plan',
      status: 'approved',
      title: 'Middle Plan',
      created_at: '2026-12-15T10:00:00Z',
      resolved_at: '2026-12-15T12:00:00Z',
    },
    {
      id: 'plan-pending',
      mode: 'plan',
      status: 'pending',
      title: 'Unapproved Plan',
      created_at: '2026-12-25T10:00:00Z',
    },
  ];

  const html = renderApprovedPlansDisclosureHtml(proposals, {
    formatRelative: (ts) => (ts ? ts.slice(0, 10) : ''),
    limit: 2,
  });

  // Collapsed by default (no `open` attribute on <details>)
  assert.ok(html.includes('<details class="agent-ov-plans-disclosure">'));
  assert.equal(/<details[^>]*\bopen\b/i.test(html), false);
  assert.ok(html.includes('Approved Plans (3)'));

  // Newest-first ordering and limit respected (plan-new before plan-mid, plan-old excluded by limit=2)
  const newIdx = html.indexOf('data-open-approved-plan="plan-new"');
  const midIdx = html.indexOf('data-open-approved-plan="plan-mid"');
  assert.ok(newIdx > 0 && midIdx > newIdx, 'Expected newest approved plan before older plan');
  assert.equal(html.includes('plan-old'), false);
  assert.equal(html.includes('plan-pending'), false);

  // Strict XSS & CSP safety
  assert.equal(html.includes('<script>alert(1)</script>'), false);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  const withoutQuotedVals = html.replace(/"[^"]*"/g, '""');
  assert.equal(/\son[a-z]+\s*=/i.test(withoutQuotedVals), false);
  assert.equal(/\sstyle\s*=/i.test(withoutQuotedVals), false);
});

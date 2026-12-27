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
  renderDrawerHeaderSummaryHtml,
  shouldHandleInspectorShortcut,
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

test('Drawer header 1-line summary renders ticket chips, agent active-runs pill, and escapes XSS', () => {
  const ticketHtml = renderDrawerHeaderSummaryHtml({
    item: {
      id: 'FEAT-025',
      status: 'in_progress',
      priority: 'high',
      code_branch: 'feat/feat-025-minimal-chat',
      code_pr: 'https://github.com/acme/handoff/pull/42',
    },
    isAgent: false,
  });
  assert.ok(ticketHtml.includes('In Progress'));
  assert.ok(ticketHtml.includes('high'));
  assert.ok(ticketHtml.includes('feat/feat-025-minimal-chat'));
  assert.ok(ticketHtml.includes('PR ↗'));
  assert.ok(!/\son[a-z]+\s*=/i.test(ticketHtml));

  // Blocks unsafe javascript: PR links and escapes branch names
  const xssTicketHtml = renderDrawerHeaderSummaryHtml({
    item: {
      id: 'BUG-1',
      status: 'todo',
      priority: 'critical',
      code_branch: 'feat/<script>alert(1)</script>',
      code_pr: 'javascript:alert(1)',
    },
    isAgent: false,
  });
  assert.ok(!xssTicketHtml.includes('<script>'));
  assert.ok(!xssTicketHtml.includes('javascript:'));

  const agentActiveHtml = renderDrawerHeaderSummaryHtml({
    item: { id: 'AGENT-HANDOFF', project: 'handoff' },
    isAgent: true,
    activeRunsCount: 2,
    openItemsCount: 7,
    projectName: 'Handoff',
  });
  assert.ok(agentActiveHtml.includes('Handoff'));
  assert.ok(agentActiveHtml.includes('7 open'));
  assert.ok(agentActiveHtml.includes('● 2 active runs'));
  assert.ok(agentActiveHtml.includes('drawer-summary-runs is-active'));

  const wsIdleHtml = renderDrawerHeaderSummaryHtml({
    item: { id: 'AGENT-WORKSPACE', project: 'general' },
    isAgent: true,
    activeRunsCount: 0,
    openItemsCount: 3,
  });
  assert.ok(wsIdleHtml.includes('Workspace'));
  assert.ok(wsIdleHtml.includes('0 active runs'));
  assert.ok(!wsIdleHtml.includes('is-active'));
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

  // Legacy split & stacked composer rows removed
  assert.equal(html.includes('workbench-split'), false);
  assert.equal(html.includes('id="agentComposerControls"'), false);
  assert.equal(html.includes('id="chatActionGroup"'), false);
  assert.equal(html.includes('id="chatHarnessBar"'), false);
  assert.equal(html.includes('id="drawerMobileTabs"'), false);

  assert.ok(html.includes('>Run Pipeline<'), 'Initial ticket mode pill should default to Run Pipeline');

  // New minimalist workbench elements present
  for (const id of [
    'drawerHeaderSummary',
    'btnToggleInspector',
    'drawerInspector',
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
});

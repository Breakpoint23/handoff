import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  SIDEBAR_COLLAPSE_GROUPS_KEY,
  LAST_THREAD_BY_SCOPE_KEY,
  DEFAULT_VISIBLE_THREADS_PER_PROJECT,
  isDesktopChatSplit,
  normalizeSidebarChatFilter,
  readCollapsedProjectGroups,
  writeCollapsedProjectGroups,
  readLastThreadByScope,
  writeLastThreadForScope,
  resolveProjectDotTone,
  groupSidebarChatsByProject,
  resolveDefaultChatThread,
  flattenVisibleSidebarThreadIds,
  resolveAdjacentThreadId,
  renderProjectGroupedSidebarHtml,
} from '../public/js/modules/chat-workspace.js';
import {
  renderQuickStatusSelectHtml,
  renderQuickDetailsButtonHtml,
  renderBoardCardHtml,
} from '../public/js/modules/minimal-views.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

test('FEAT-065 isDesktopChatSplit & normalizeSidebarChatFilter align with > 960px Chats split', () => {
  assert.equal(isDesktopChatSplit({ view: 'inbox', isCompactViewport: false }), true);
  assert.equal(isDesktopChatSplit({ view: 'inbox', isCompactViewport: true }), false);
  assert.equal(isDesktopChatSplit({ view: 'board', isCompactViewport: false }), false);
  assert.equal(isDesktopChatSplit({ view: 'list', isCompactViewport: false }), false);
  assert.equal(isDesktopChatSplit({ view: 'proposals', isCompactViewport: false }), false);
  assert.equal(isDesktopChatSplit({ view: 'runners', isCompactViewport: false }), false);
  assert.equal(isDesktopChatSplit({ view: 'usage', isCompactViewport: false }), false);

  assert.equal(normalizeSidebarChatFilter('all'), 'all');
  assert.equal(normalizeSidebarChatFilter('needs_you'), 'needs_you');
  assert.equal(normalizeSidebarChatFilter('LIVE'), 'live');
  assert.equal(normalizeSidebarChatFilter('unknown'), 'all');
  assert.equal(normalizeSidebarChatFilter(null), 'all');
  assert.equal(DEFAULT_VISIBLE_THREADS_PER_PROJECT, 5);
});

test('FEAT-065 localStorage persistence for collapsed project groups and per-scope last thread', () => {
  const storage = createMemoryStorage();
  assert.equal(readCollapsedProjectGroups(storage).size, 0);

  writeCollapsedProjectGroups(new Set(['alpha', 'beta']), storage);
  assert.ok(storage.getItem(SIDEBAR_COLLAPSE_GROUPS_KEY));
  assert.deepEqual([...readCollapsedProjectGroups(storage)].sort(), ['alpha', 'beta']);

  // Corrupt JSON degrades safely
  storage.setItem(SIDEBAR_COLLAPSE_GROUPS_KEY, '{not-json');
  assert.equal(readCollapsedProjectGroups(storage).size, 0);

  // Per-scope last thread round-trip & deletion
  assert.deepEqual(readLastThreadByScope(storage), {});
  writeLastThreadForScope('all', 'FEAT-065', storage);
  writeLastThreadForScope('handoff', 'AGENT-HANDOFF', storage);
  assert.ok(storage.getItem(LAST_THREAD_BY_SCOPE_KEY));
  assert.deepEqual(readLastThreadByScope(storage), {
    all: 'FEAT-065',
    handoff: 'AGENT-HANDOFF',
  });

  writeLastThreadForScope('all', '', storage);
  assert.deepEqual(readLastThreadByScope(storage), {
    handoff: 'AGENT-HANDOFF',
  });

  storage.setItem(LAST_THREAD_BY_SCOPE_KEY, '[]');
  assert.deepEqual(readLastThreadByScope(storage), {});
});

test('FEAT-065 resolveProjectDotTone maps hex colors to CSP-safe semantic tone classes', () => {
  assert.equal(resolveProjectDotTone('#6366f1'), 'accent');
  assert.equal(resolveProjectDotTone('#10b981'), 'emerald');
  assert.equal(resolveProjectDotTone('#f59e0b'), 'amber');
  assert.equal(resolveProjectDotTone('#0ea5e9'), 'sky');
  assert.equal(resolveProjectDotTone('#ef4444'), 'rose');
  assert.equal(resolveProjectDotTone('#14b8a6'), 'teal');
  assert.equal(resolveProjectDotTone('#f97316'), 'orange');
  assert.equal(resolveProjectDotTone('#888888'), 'slate');
  assert.equal(resolveProjectDotTone('invalid'), 'accent');
});

test('FEAT-065 groupSidebarChatsByProject groups by project, pins agents, sorts urgency/recency, folds older/done, and filters', () => {
  const nowIso = new Date().toISOString();
  const projects = [
    { slug: 'general', name: 'General', color: '#6366f1' },
    { slug: 'alpha', name: 'Alpha', color: '#10b981' },
    { slug: 'beta', name: 'Beta', color: '#f59e0b' },
  ];
  const agents = [
    { id: 'AGENT-WORKSPACE', project: 'general', type: 'agent', title: 'Workspace Agent' },
    {
      id: 'AGENT-ALPHA',
      project: 'alpha',
      type: 'agent',
      title: 'Alpha Agent',
      active_session: { id: 'sess-ag-a', status: 'running' },
      updated_at: '2026-12-28T05:00:00Z',
    },
    { id: 'AGENT-BETA', project: 'beta', type: 'agent', title: 'Beta Agent' },
  ];
  const items = [
    {
      id: 'FEAT-A-OPEN1',
      project: 'alpha',
      type: 'feature',
      status: 'todo',
      title: 'Open recent',
      updated_at: '2026-12-28T04:00:00Z',
    },
    {
      id: 'FEAT-A-OPEN2',
      project: 'alpha',
      type: 'feature',
      status: 'todo',
      title: 'Open older overflow',
      updated_at: '2026-12-28T02:00:00Z',
    },
    {
      id: 'BUG-A-BLOCKER',
      project: 'alpha',
      type: 'bug',
      status: 'in_progress',
      title: 'Needs approval right now',
      pending_proposals_count: 1,
      updated_at: '2026-12-28T01:00:00Z',
    },
    {
      id: 'FEAT-A-LIVE',
      project: 'alpha',
      type: 'feature',
      status: 'in_progress',
      title: 'Streaming build',
      active_session: { id: 'sess-live', status: 'running' },
      updated_at: '2026-12-28T01:30:00Z',
    },
    {
      id: 'FEAT-A-DONE',
      project: 'alpha',
      type: 'feature',
      status: 'done',
      title: 'Completed release',
      updated_at: '2026-12-28T05:30:00Z',
    },
    {
      id: 'FEAT-B-SUG',
      project: 'beta',
      type: 'feature',
      status: 'todo',
      title: 'Plan proposal ready',
      pending_proposals_count: 1,
      updated_at: '2026-12-28T03:00:00Z',
    },
  ];
  const proposalsByItem = new Map([
    [
      'BUG-A-BLOCKER',
      [
        {
          id: 'p-1',
          mode: 'approval',
          item_id: 'BUG-A-BLOCKER',
          status: 'pending',
          created_at: nowIso,
          payload: {},
        },
      ],
    ],
    [
      'FEAT-B-SUG',
      [
        {
          id: 'p-2',
          mode: 'plan',
          item_id: 'FEAT-B-SUG',
          status: 'pending',
          created_at: nowIso,
          payload: { plan: 'Draft' },
        },
      ],
    ],
  ]);

  // 1. Default view with visibleLimit = 3 folds done + overflow beyond limit
  const model = groupSidebarChatsByProject({
    projects,
    items,
    agents,
    proposalsByItem,
    activeProject: 'all',
    activeItemId: 'FEAT-A-OPEN1',
    visibleLimit: 3,
  });

  // general hidden when empty & inactive
  assert.deepEqual(
    model.groups.map((g) => g.slug),
    ['alpha', 'beta']
  );

  const alpha = model.groups[0];
  assert.equal(alpha.agentThread.id, 'AGENT-ALPHA');
  assert.equal(alpha.agentThread.isLive, true);
  // Sorted: blocker -> live -> open recent; overflow + done folded into olderThreads
  assert.deepEqual(
    alpha.visibleThreads.map((t) => t.id),
    ['BUG-A-BLOCKER', 'FEAT-A-LIVE', 'FEAT-A-OPEN1']
  );
  assert.deepEqual(
    alpha.olderThreads.map((t) => t.id),
    ['FEAT-A-OPEN2', 'FEAT-A-DONE']
  );
  assert.equal(alpha.hiddenOlderCount, 2);
  assert.equal(alpha.olderExpanded, false);

  // 2. Expanding older chats reveals all threads
  const expandedModel = groupSidebarChatsByProject({
    projects,
    items,
    agents,
    proposalsByItem,
    expandedOlderProjects: new Set(['alpha']),
    visibleLimit: 3,
  });
  const alphaExpanded = expandedModel.groups[0];
  assert.equal(alphaExpanded.hiddenOlderCount, 0);
  assert.equal(alphaExpanded.olderExpanded, true);
  assert.equal(alphaExpanded.visibleThreads.length, 5);

  // 3. Filter: 'live' only keeps live threads and auto-expands collapsed groups
  const liveModel = groupSidebarChatsByProject({
    projects,
    items,
    agents,
    proposalsByItem,
    filter: 'live',
    collapsedProjects: new Set(['alpha']),
  });
  assert.deepEqual(
    liveModel.groups.map((g) => g.slug),
    ['alpha']
  );
  assert.equal(liveModel.groups[0].collapsed, false);
  assert.equal(liveModel.groups[0].agentThread.id, 'AGENT-ALPHA');
  assert.deepEqual(
    liveModel.groups[0].visibleThreads.map((t) => t.id),
    ['FEAT-A-LIVE']
  );

  // 4. Filter: 'needs_you' keeps blockers and suggestions
  const needsYouModel = groupSidebarChatsByProject({
    projects,
    items,
    agents,
    proposalsByItem,
    filter: 'needs_you',
  });
  assert.deepEqual(
    needsYouModel.groups.map((g) => g.slug),
    ['alpha', 'beta']
  );
  assert.deepEqual(
    needsYouModel.groups[0].visibleThreads.map((t) => t.id),
    ['BUG-A-BLOCKER']
  );
  assert.deepEqual(
    needsYouModel.groups[1].visibleThreads.map((t) => t.id),
    ['FEAT-B-SUG']
  );

  // 5. Search query matches title/ID/project and auto-expands
  const searchModel = groupSidebarChatsByProject({
    projects,
    items,
    agents,
    proposalsByItem,
    query: 'completed release',
    collapsedProjects: new Set(['alpha']),
  });
  assert.equal(searchModel.groups.length, 1);
  assert.equal(searchModel.groups[0].collapsed, false);
  assert.deepEqual(
    searchModel.groups[0].visibleThreads.map((t) => t.id),
    ['FEAT-A-DONE']
  );
});

test('FEAT-065 resolveDefaultChatThread, J/K thread traversal, and CSP-safe sidebar HTML renderer', () => {
  const projects = [
    { slug: 'alpha', name: 'Alpha', color: '#10b981' },
    { slug: 'beta', name: 'Beta', color: '#0ea5e9' },
  ];
  const agents = [
    { id: 'AGENT-WORKSPACE', project: 'general', type: 'agent', title: 'Workspace Agent' },
    { id: 'AGENT-ALPHA', project: 'alpha', type: 'agent', title: 'Alpha Agent' },
    { id: 'AGENT-BETA', project: 'beta', type: 'agent', title: 'Beta Agent' },
  ];
  const items = [
    {
      id: 'FEAT-A1',
      project: 'alpha',
      type: 'feature',
      status: 'todo',
      title: 'Normal task',
      updated_at: '2026-12-28T04:00:00Z',
    },
    {
      id: 'BUG-B1',
      project: 'beta',
      type: 'bug',
      status: 'in_progress',
      title: 'Live run',
      active_session: { id: 's1', status: 'running' },
      updated_at: '2026-12-28T03:00:00Z',
    },
  ];
  const model = groupSidebarChatsByProject({
    projects,
    items,
    agents,
    activeProject: 'all',
    activeItemId: 'FEAT-A1',
    collapsedProjects: new Set(['beta']),
  });

  // 1. Keeps valid activeItemId in scope
  assert.equal(
    resolveDefaultChatThread({
      groups: model.groups,
      activeProject: 'all',
      activeItemId: 'FEAT-A1',
      lastThreadByScope: { all: 'BUG-B1' },
      agents,
    }),
    'FEAT-A1'
  );

  // 2. Uses persisted scope thread when activeItemId is null or out of scope
  assert.equal(
    resolveDefaultChatThread({
      groups: model.groups,
      activeProject: 'all',
      activeItemId: null,
      lastThreadByScope: { all: 'FEAT-A1' },
      agents,
    }),
    'FEAT-A1'
  );

  // 3. Ignores deleted/stale persisted ID and picks live thread first
  assert.equal(
    resolveDefaultChatThread({
      groups: model.groups,
      activeProject: 'all',
      activeItemId: 'DELETED-999',
      lastThreadByScope: { all: 'DELETED-999' },
      agents,
    }),
    'BUG-B1'
  );

  // 4. Scoped to project with no tickets falls back to pinned Project Agent
  const emptyProjModel = groupSidebarChatsByProject({
    projects: [{ slug: 'empty', name: 'Empty', color: '#f97316' }],
    items: [],
    agents: [{ id: 'AGENT-EMPTY', project: 'empty', type: 'agent', title: 'Empty Agent' }],
  });
  assert.equal(
    resolveDefaultChatThread({
      groups: emptyProjModel.groups,
      activeProject: 'empty',
      activeItemId: null,
      agents: [{ id: 'AGENT-EMPTY', project: 'empty', type: 'agent', title: 'Empty Agent' }],
    }),
    'AGENT-EMPTY'
  );

  // 5. J/K thread traversal skips collapsed beta group and wraps cleanly
  const visibleIds = flattenVisibleSidebarThreadIds(model.groups, { includeWorkspaceAgent: true });
  assert.deepEqual(visibleIds, ['AGENT-WORKSPACE', 'AGENT-ALPHA', 'FEAT-A1']);
  assert.equal(resolveAdjacentThreadId(visibleIds, 'AGENT-WORKSPACE', 'next'), 'AGENT-ALPHA');
  assert.equal(resolveAdjacentThreadId(visibleIds, 'FEAT-A1', 'next'), 'AGENT-WORKSPACE');
  assert.equal(resolveAdjacentThreadId(visibleIds, 'AGENT-WORKSPACE', 'prev'), 'FEAT-A1');
  assert.equal(resolveAdjacentThreadId([], 'FEAT-A1', 'next'), null);

  // 6. Strict CSP sidebar renderer: zero inline style= or on*=
  const html = renderProjectGroupedSidebarHtml(model);
  assert.equal(/\sstyle\s*=/i.test(html), false, 'Sidebar HTML must have zero inline style= attributes');
  assert.equal(/\son[a-z]+\s*=/i.test(html), false, 'Sidebar HTML must have zero inline on*= handlers');
  assert.ok(html.includes('data-open-chat-thread="AGENT-ALPHA"'));
  assert.ok(html.includes('data-open-chat-thread="FEAT-A1"'));
  assert.ok(html.includes('data-project-tasks="alpha"'));
  assert.ok(html.includes('data-project-new-item="alpha"'));
  assert.ok(html.includes('data-toggle-project-group="beta"'));
});

test('FEAT-065 static regression checks: Style 3 nav, unified Tasks, docked drawer lifecycle, Escape ordering, CSP & CSS parity', () => {
  const indexHtml = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.resolve('public/js/app.js'), 'utf8');
  const modJs = fs.readFileSync(path.resolve('public/js/modules/chat-workspace.js'), 'utf8');
  const rawCss = fs.readFileSync(path.resolve('public/styles.css'), 'utf8');
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');

  // Strict CSP on chat-workspace.js and index.html
  assert.equal(/\son[a-z]+\s*=/i.test(indexHtml), false, 'index.html must have zero inline on* handlers');
  assert.equal(/<[^>]*\son[a-z]+\s*=\s*['"]/i.test(modJs), false, 'chat-workspace.js must have zero inline HTML on* handlers');
  assert.equal(/<[^>]*\sstyle\s*=\s*['"]/i.test(modJs), false, 'chat-workspace.js must have zero inline HTML style= attributes');

  // Style 3 top nav (BUG-025): 5 primary tabs inside #viewTabs + Activity/Usage inside sibling #topbarMoreMenu
  const viewTabsMatch = /<div[^>]*id="viewTabs"[^>]*>([\s\S]*?)<\/div>/.exec(indexHtml);
  assert.ok(viewTabsMatch, 'Expected #viewTabs container');
  const tabsHtml = viewTabsMatch[1];
  const tabOrder = [...tabsHtml.matchAll(/id="(nav[A-Za-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(tabOrder, ['navInbox', 'navBoard', 'navProposals', 'navQa', 'navKnowledge']);
  assert.ok(tabsHtml.includes('id="qaAlertBadge"'), '#navQa must carry #qaAlertBadge');

  const moreMenuMatch = /<div[^>]*id="topbarMoreMenu"[^>]*>([\s\S]*?)<\/div>/.exec(indexHtml);
  assert.ok(moreMenuMatch, 'Expected #topbarMoreMenu container');
  assert.ok(
    moreMenuMatch.index > viewTabsMatch.index + viewTabsMatch[0].length,
    '#topbarMoreMenu must be a sibling outside #viewTabs'
  );
  const moreMenuHtml = moreMenuMatch[1];
  const moreOrder = [...moreMenuHtml.matchAll(/id="(nav[A-Za-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(moreOrder, ['navRunners', 'navUsage']);
  assert.ok(moreMenuHtml.includes('id="runnerStatusDot"'), '#navRunners must carry #runnerStatusDot');
  assert.ok(moreMenuHtml.includes('id="runnerActiveBadge"'), '#navRunners must carry #runnerActiveBadge');
  assert.ok(moreMenuHtml.includes('id="quotaAlertBadge"'), '#navUsage must carry #quotaAlertBadge');

  // Single static #navList inside #tasksViewModeBar (zero duplicate IDs across entire index.html)
  const navListMatches = indexHtml.match(/id="navList"/g) || [];
  assert.equal(navListMatches.length, 1, 'Expected exactly one static #navList in public/index.html');
  assert.match(indexHtml, /id="tasksViewModeBar"[\s\S]*?data-view="list"[^>]*id="navList"/);

  // Mobile bottom nav inbox labeled Chats
  assert.match(indexHtml, /id="bottomNavInbox"[\s\S]*?<span class="bottom-nav-label">Chats<\/span>/);

  // #drawerOverlayHost wraps #itemDrawer
  assert.match(indexHtml, /<div id="drawerOverlayHost">\s*<aside[^>]*id="itemDrawer"/);

  // Unused .sidebar-system-nav/.sidebar-system-row/.system-row-label/.system-row-meta removed
  for (const stale of ['sidebar-system-nav', 'sidebar-system-row', 'system-row-label', 'system-row-meta']) {
    assert.equal(indexHtml.includes(stale), false, `index.html must not contain ${stale}`);
    assert.equal(css.includes(`.${stale}`), false, `styles.css must not contain .${stale}`);
  }

  // renderTopbar keeps #viewTabs always visible across all 5 views and marks #navBoard active for list
  const topbarFnStart = appJs.indexOf('function renderTopbar()');
  const topbarFnEnd = appJs.indexOf('function renderMobileProjectStrip', topbarFnStart);
  const topbarBody = appJs.slice(topbarFnStart, topbarFnEnd);
  assert.equal(
    topbarBody.includes("viewTabs.classList.toggle('hidden'"),
    false,
    'renderTopbar must not hide #viewTabs on non-scoped views'
  );
  assert.match(topbarBody, /tab\.dataset\.view === 'board' && state\.view === 'list'/);

  // Default landing view is 'inbox' and project-switch fallback is 'inbox'
  assert.match(appJs, /view:\s*'inbox'/);
  assert.equal(
    appJs.includes("state.view = isMobileViewport() ? 'inbox' : 'board'"),
    false,
    'Project-switch fallback must default to inbox on desktop and mobile'
  );

  // Docked drawer lifecycle, 960px matchMedia listener, non-destructive refresh, and guards
  assert.match(appJs, /function isChatDrawerDocked\s*\(/);
  assert.match(appJs, /function undockItemDrawer\s*\(/);
  assert.match(appJs, /matchMedia\(['"]\(max-width:\s*960px\)['"]\)/);
  assert.match(appJs, /if\s*\(!isChatDrawerDocked\(\)\)\s*\{\s*\$\('drawerBackdrop'\)\.classList\.remove\('hidden'\)/);
  assert.match(appJs, /function bindInboxListeners\s*\(container\s*=/);
  assert.match(appJs, /#chatWorkspaceStage/);

  // Escape priority: closes modals before collapsing inspector before touching non-docked drawer
  const escIdx = appJs.indexOf("if (e.key === 'Escape')");
  const escSnippet = appJs.slice(escIdx, escIdx + 1800);
  const modalIdx = escSnippet.indexOf('if (isAnyModalOpen())');
  const inspIdx = escSnippet.indexOf('state.inspectorOpen');
  const closeIdx = escSnippet.indexOf('!isChatDrawerDocked()');
  assert.ok(modalIdx > 0 && inspIdx > modalIdx && closeIdx > inspIdx, 'Escape must prioritize modals -> inspector -> non-docked drawer');

  // CSS invariants: .content.is-chat-split, .drawer-workbench.is-docked, scoped terminal-docked-right, hybrid widescreen measure
  assert.match(css, /\.content\.is-chat-split\s*\{[^}]*padding\s*:\s*0\b[^}]*overflow\s*:\s*hidden\b/);
  assert.match(css, /\.drawer-workbench\.is-docked\b/);
  assert.match(css, /body\.terminal-docked-right\s+\.drawer-workbench:not\(\.is-docked\)\s*\{/);
  assert.equal(
    /body\.terminal-docked-right\s+\.drawer-workbench\s*\{/.test(css),
    false,
    'body.terminal-docked-right must scope .drawer-workbench with :not(.is-docked)'
  );
  assert.match(css, /max-width\s*:\s*76ch\b/);
  assert.match(css, /min\(1040px,\s*100%\)/);
});

test('BUG-012 quick status dropdown and 1-click Details button renderers (Board & Table, CSP-safe)', () => {
  const statusColumns = [
    { key: 'backlog', label: 'Backlog' },
    { key: 'todo', label: 'Todo' },
    { key: 'in_progress', label: 'In Progress' },
    { key: 'done', label: 'Done' },
  ];

  // 1. renderQuickStatusSelectHtml appends deduplicated wont_fix, marks selected status, and escapes HTML
  const selectHtml = renderQuickStatusSelectHtml(
    { id: 'BUG-012', status: 'in_progress' },
    statusColumns
  );
  assert.ok(selectHtml.includes('class="card-status-select"'));
  assert.ok(selectHtml.includes('data-quick-status="BUG-012"'));
  assert.ok(selectHtml.includes('aria-label="Change status for BUG-012"'));
  assert.ok(selectHtml.includes('<option value="in_progress" selected>In Progress</option>'));
  assert.ok(selectHtml.includes('<option value="wont_fix">Won\'t Fix</option>'));
  assert.equal((selectHtml.match(/value="wont_fix"/g) || []).length, 1);
  assert.equal(/\sstyle\s*=/i.test(selectHtml), false);
  assert.equal(/\son[a-z]+\s*=/i.test(selectHtml), false);

  // Deduplicates wont_fix when already present in statusColumns
  const dedupHtml = renderQuickStatusSelectHtml(
    { id: 'BUG-"X"', status: 'wont_fix' },
    [...statusColumns, { key: 'wont_fix', label: "Won't Fix" }]
  );
  assert.equal((dedupHtml.match(/value="wont_fix"/g) || []).length, 1);
  assert.ok(dedupHtml.includes('<option value="wont_fix" selected>'));
  assert.ok(dedupHtml.includes('data-quick-status="BUG-&quot;X&quot;"'));

  // 2. renderQuickDetailsButtonHtml uses 1.5px Lucide panel-right SVG with zero inline style/on*
  const cardBtnHtml = renderQuickDetailsButtonHtml({ id: 'BUG-012' });
  assert.ok(cardBtnHtml.includes('type="button"'));
  assert.ok(cardBtnHtml.includes('class="card-details-btn"'));
  assert.ok(cardBtnHtml.includes('data-open-details="BUG-012"'));
  assert.ok(cardBtnHtml.includes('title="Open Details"'));
  assert.ok(cardBtnHtml.includes('aria-label="Open details for BUG-012"'));
  assert.ok(cardBtnHtml.includes('ui-icon-panel-right'));
  assert.ok(cardBtnHtml.includes('stroke-width="1.5"'));
  assert.equal(/\sstyle\s*=/i.test(cardBtnHtml), false);
  assert.equal(/\son[a-z]+\s*=/i.test(cardBtnHtml), false);

  const tableBtnHtml = renderQuickDetailsButtonHtml(
    { id: 'BUG-012' },
    { className: 'table-details-btn' }
  );
  assert.ok(tableBtnHtml.includes('class="table-details-btn"'));
  assert.ok(tableBtnHtml.includes('data-open-details="BUG-012"'));

  // 3. Board cards render both quick status select and persistent Details button in .card-top-right
  const boardCardHtml = renderBoardCardHtml(
    {
      id: 'BUG-012',
      project: 'handoff',
      type: 'bug',
      status: 'todo',
      priority: 'high',
      title: 'Quick status & details button',
      messages_count: 0,
      labels: [],
    },
    { activeProject: 'handoff', statusColumns }
  );
  assert.match(
    boardCardHtml,
    /class="card-top-right"[\s\S]*?data-quick-status="BUG-012"[\s\S]*?data-open-details="BUG-012"/
  );
  assert.equal(/\son[a-z]+\s*=/i.test(boardCardHtml), false);
});

test('BUG-012 static regression checks: quick status rollback/disable, Table click guard, 1-click Details, unified docked chat routing & CSS parity', () => {
  const appJs = fs.readFileSync(path.resolve('public/js/app.js'), 'utf8');
  const rawCss = fs.readFileSync(path.resolve('public/styles.css'), 'utf8');
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');

  // 1. Shared bindQuickStatusSelects handles in-flight disable, error rollback, and stopPropagation
  const bindStatusStart = appJs.indexOf('function bindQuickStatusSelects(container)');
  const bindStatusEnd = appJs.indexOf('function bindQuickDetailsButtons', bindStatusStart);
  assert.ok(bindStatusStart > 0 && bindStatusEnd > bindStatusStart, 'Expected bindQuickStatusSelects helper');
  const bindStatusBody = appJs.slice(bindStatusStart, bindStatusEnd);
  assert.match(bindStatusBody, /let prevStatus\s*=\s*sel\.value/);
  assert.match(bindStatusBody, /sel\.disabled\s*=\s*true/);
  assert.match(bindStatusBody, /sel\.value\s*=\s*prevStatus/);
  assert.match(bindStatusBody, /finally\s*\{[\s\S]*?sel\.disabled\s*=\s*false/);
  assert.match(bindStatusBody, /e\.stopPropagation\(\)/);

  // 2. Shared bindQuickDetailsButtons routes to openItemFromView(..., { fromView, initialPane: 'details' })
  const bindDetailsStart = appJs.indexOf('function bindQuickDetailsButtons(container, fromView)');
  const bindDetailsEnd = appJs.indexOf('function attachCardListeners', bindDetailsStart);
  assert.ok(bindDetailsStart > 0 && bindDetailsEnd > bindDetailsStart, 'Expected bindQuickDetailsButtons helper');
  const bindDetailsBody = appJs.slice(bindDetailsStart, bindDetailsEnd);
  assert.match(bindDetailsBody, /e\.stopPropagation\(\)/);
  assert.match(
    bindDetailsBody,
    /openItemFromView\([^,]+,\s*\{\s*fromView,\s*initialPane:\s*'details'\s*\}\)/
  );

  // 3. renderListView uses quick status select, 1-click details button, and click guard
  const listStart = appJs.indexOf('function renderListView()');
  const listEnd = appJs.indexOf('function renderProposalsView()', listStart);
  assert.ok(listStart > 0 && listEnd > listStart, 'Expected renderListView');
  const listBody = appJs.slice(listStart, listEnd);
  assert.match(listBody, /renderQuickStatusSelectHtml\(item,\s*STATUS_COLUMNS\)/);
  assert.match(listBody, /renderQuickDetailsButtonHtml\(item,\s*\{\s*className:\s*'table-details-btn'\s*\}\)/);
  assert.match(listBody, /renderQuickDetailsButtonHtml\(item\)/);
  assert.match(listBody, /bindQuickStatusSelects\(\$\('mainContent'\)\)/);
  assert.match(listBody, /bindQuickDetailsButtons\(\$\('mainContent'\),\s*'list'\)/);
  assert.match(listBody, /if\s*\(e\.target\.closest\(['"]select,\s*button,\s*a['"]\)\)\s*return;/);

  // 4. Unified docked chat routing across openProjectAgent, Runners, Usage, and createItemForm
  const openAgentStart = appJs.indexOf('async function openProjectAgent(');
  const openAgentEnd = appJs.indexOf('async function loadItemChat(', openAgentStart);
  const openAgentBody = appJs.slice(openAgentStart, openAgentEnd);
  assert.match(openAgentBody, /openProjectAgent\(slug,\s*\{\s*fromView\s*=\s*state\.view\s*\}\s*=\s*\{\}\)/);
  assert.match(
    openAgentBody,
    /return openItemFromView\(agentItem\.id,\s*\{\s*fromView,\s*initialPane:\s*'chat'\s*\}\)/
  );
  assert.equal(openAgentBody.includes('openItemDrawer('), false);

  const jumpStart = appJs.indexOf('async function jumpToThreadInChats(');
  const jumpEnd = appJs.indexOf('async function openItemDrawer(', jumpStart);
  const jumpBody = appJs.slice(jumpStart, jumpEnd);
  assert.match(jumpBody, /openProjectAgent\(projectSlug,\s*\{\s*fromView:\s*''\s*\}\)/);

  const runnersStart = appJs.indexOf('function renderRunnersView()');
  const runnersEnd = appJs.indexOf('function renderUsageView()', runnersStart);
  const runnersBody = appJs.slice(runnersStart, runnersEnd);
  assert.match(
    runnersBody,
    /openItemFromView\(el\.dataset\.openItem,\s*\{\s*fromView:\s*state\.view,\s*initialPane:\s*'chat'\s*\}\)/
  );
  assert.equal(runnersBody.includes('openItemDrawer('), false);

  const usageStart = appJs.indexOf('function renderUsageView()');
  const usageEnd = appJs.indexOf('function renderMain(', usageStart);
  const usageBody = appJs.slice(usageStart, usageEnd);
  assert.match(
    usageBody,
    /onOpenItem:\s*\(itemId\)\s*=>\s*openItemFromView\(itemId,\s*\{\s*fromView:\s*state\.view,\s*initialPane:\s*'chat'\s*\}\)/
  );
  assert.equal(usageBody.includes('openItemDrawer('), false);

  const createFormStart = appJs.indexOf("$('createItemForm').addEventListener('submit'");
  const createFormEnd = appJs.indexOf("$('projectName')?.addEventListener", createFormStart);
  const createFormBody = appJs.slice(createFormStart, createFormEnd);
  assert.match(
    createFormBody,
    /openItemFromView\(item\.id,\s*\{\s*fromView:\s*state\.view,\s*initialPane:\s*'chat'\s*\}\)/
  );
  assert.equal(createFormBody.includes('openItemDrawer('), false);

  // 5. CSS: .card-status-select unhidden on desktop, styled for board & table, mobile rules preserved
  const mobileHiddenBlock = /\.mobile-project-pill,[\s\S]*?display\s*:\s*none\s*;[\s\S]*?\}/.exec(css);
  assert.ok(mobileHiddenBlock, 'Expected desktop mobile-only hidden selector block');
  assert.equal(
    mobileHiddenBlock[0].includes('.card-status-select'),
    false,
    '.card-status-select must not be hidden on desktop'
  );
  assert.match(css, /\.card-status-select\s*\{[^}]*height\s*:\s*22px\b[^}]*max-width\s*:\s*108px\b[^}]*font-size\s*:\s*11px\b/);
  assert.match(css, /\.list-table\s+\.card-status-select\s*\{[^}]*height\s*:\s*26px\b/);
  assert.match(css, /\.card-details-btn\s*,\s*\.table-details-btn\s*\{/);
  assert.match(css, /@media\s*\(max-width:\s*768px\)[\s\S]*?\.card-status-select\s*\{[^}]*font-size\s*:\s*16px\b[^}]*height\s*:\s*auto\b/);
  assert.match(css, /@media\s*\(max-width:\s*768px\)[\s\S]*?#btnOpenProjectAgent\s*\{[^}]*height\s*:\s*36px\b/);
});

test('BUG-014 desktop Chats topbar decluttering, scope priority, and cascade-safe responsive compaction', () => {
  const indexHtml = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.resolve('public/js/app.js'), 'utf8');
  const css = fs.readFileSync(path.resolve('public/styles.css'), 'utf8');

  // 1. Preserve all required DOM IDs, initial data-view="inbox", and compactable #btnNewItem markup
  assert.match(indexHtml, /<div class="app-shell" id="appShell" data-view="inbox">/);
  for (const id of [
    'topbarScopeIndicator',
    'pageTitle',
    'itemCountPill',
    'topbarFilterAnchor',
    'btnQuickChatSwitcher',
    'btnOpenProjectAgent',
    'btnNewItem',
  ]) {
    assert.ok(indexHtml.includes(`id="${id}"`), `Expected required topbar DOM id="#${id}"`);
  }
  assert.match(
    indexHtml,
    /id="btnNewItem"[^>]*>[\s\S]*?<span class="new-item-full">\+ New<span class="new-item-word"> Item<\/span><\/span>[\s\S]*?<span class="new-item-short">\+<\/span>[\s\S]*?<kbd>N<\/kbd>/
  );
  assert.equal(/\bon[a-z]+\s*=/i.test(indexHtml), false, 'index.html must preserve strict CSP (no inline handlers)');

  // 2. renderTopbar syncs data-view, hides desktop Chats filters, and '/' shortcut routes to sidebar search / switcher
  const renderTopbarStart = appJs.indexOf('function renderTopbar()');
  const renderTopbarEnd = appJs.indexOf('function renderMobileProjectStrip(', renderTopbarStart);
  assert.ok(renderTopbarStart > 0 && renderTopbarEnd > renderTopbarStart, 'Expected renderTopbar()');
  const renderTopbarBody = appJs.slice(renderTopbarStart, renderTopbarEnd);
  assert.match(renderTopbarBody, /appShell\.dataset\.view\s*=\s*state\.view/);
  assert.match(
    renderTopbarBody,
    /const isDesktopChats\s*=\s*isDesktopChatSplit\(\{\s*view:\s*state\.view,\s*isCompactViewport:\s*isCompactWorkbenchViewport\(\),?\s*\}\)/
  );
  assert.match(
    renderTopbarBody,
    /const showFilters\s*=\s*\(!isDesktopChats && state\.view === 'inbox'\)\s*\|\|\s*state\.view === 'board'\s*\|\|\s*state\.view === 'list'/
  );

  const slashIdx = appJs.indexOf("else if (e.key === '/')");
  const slashEnd = appJs.indexOf('function startLiveSyncLoop()', slashIdx);
  assert.ok(slashIdx > 0 && slashEnd > slashIdx, 'Expected "/" keyboard shortcut handler');
  const slashBody = appJs.slice(slashIdx, slashEnd);
  assert.match(
    slashBody,
    /isDesktopChatSplit\(\{\s*view:\s*state\.view,\s*isCompactViewport:\s*isCompactWorkbenchViewport\(\)\s*\}\)/
  );
  assert.match(slashBody, /\$\('sidebarChatSearch'\)/);
  assert.match(slashBody, /!state\.sidebarCollapsed/);
  assert.match(slashBody, /openChatSwitcher\(\)/);

  // 3. Scope-indicator min-width priority & mobile reset
  assert.match(
    css,
    /\.topbar-scope-indicator\s*\{[^}]*min-width\s*:\s*88px\b[^}]*flex\s*:\s*0 1 auto\b/
  );
  assert.match(css, /\.page-title\s*\{[^}]*min-width\s*:\s*64px\b/);
  assert.match(
    css,
    /@media\s*\(max-width:\s*768px\)\s*\{\s*\.topbar-scope-indicator\s*\{\s*min-width\s*:\s*0\s*;\s*\}\s*\.page-title\s*\{\s*min-width\s*:\s*0\s*;\s*\}/
  );

  // 4. Desktop (> 960px) Chats decluttering & cascade-safe progressive compaction
  assert.match(
    css,
    /@media\s*\(min-width:\s*961px\)\s*\{[\s\S]*?\.app-shell\[data-view="inbox"\]\s+#itemCountPill,\s*\.app-shell\[data-view="inbox"\]\s+#topbarFilterAnchor\s*\{[^}]*display\s*:\s*none\b[\s\S]*?\.app-shell\[data-view="inbox"\]:not\(\.sidebar-collapsed\)\s+#btnOpenProjectAgent\s*\{[^}]*display\s*:\s*none\b/
  );
  assert.match(
    css,
    /@media\s*\(max-width:\s*1439px\)\s*\{[^}]*\.topbar-switcher-label\s*\{[^}]*display\s*:\s*none\b/
  );
  assert.match(
    css,
    /@media\s*\(min-width:\s*769px\)\s+and\s+\(max-width:\s*1439px\)\s*\{[^}]*\.topbar-switcher-btn\s*\{[^}]*gap\s*:\s*4px\b[^}]*padding\s*:\s*5px 7px\b/
  );
  assert.match(
    css,
    /@media\s*\(min-width:\s*769px\)\s+and\s+\(max-width:\s*1359px\)\s*\{[^}]*\.new-item-word\s*\{[^}]*display\s*:\s*none\b/
  );
  assert.match(
    css,
    /@media\s*\(min-width:\s*769px\)\s+and\s+\(max-width:\s*1280px\)\s*\{[^}]*#itemCountPill\s*\{[^}]*display\s*:\s*none\b/
  );
  assert.match(
    css,
    /@media\s*\(min-width:\s*769px\)\s+and\s+\(max-width:\s*1200px\)\s*\{[\s\S]*?\.agent-btn-full\s*\{[^}]*display\s*:\s*none\b[\s\S]*?\.agent-btn-short\s*\{[^}]*display\s*:\s*inline\b[\s\S]*?#btnNewItem kbd\s*\{[^}]*display\s*:\s*none\b/
  );
  assert.match(
    css,
    /@media\s*\(min-width:\s*769px\)\s+and\s+\(max-width:\s*1120px\)\s*\{[\s\S]*?\.filter-btn-label\s*\{[^}]*display\s*:\s*none\b/
  );

  // Cascade order guard: responsive overrides must appear AFTER base .btn-sm, .agent-btn-short, and .topbar-switcher-btn
  const baseBtnSmIdx = css.indexOf('.btn-sm {');
  const baseAgentShortIdx = css.indexOf('.agent-btn-short {');
  const baseSwitcherBtnIdx = css.indexOf('.topbar-switcher-btn {');
  const bug014CssIdx = css.indexOf('/* BUG-014:');
  assert.ok(
    bug014CssIdx > baseBtnSmIdx && bug014CssIdx > baseAgentShortIdx && bug014CssIdx > baseSwitcherBtnIdx,
    'BUG-014 responsive overrides must follow base .btn-sm, .agent-btn-short, and .topbar-switcher-btn rules'
  );
});

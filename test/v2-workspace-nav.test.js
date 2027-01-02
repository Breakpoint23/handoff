import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  SCOPED_VIEWS,
  SIDEBAR_COLLAPSED_STORAGE_KEY,
  isScopedView,
  resolveProposalProjects,
  filterProposalsByProject,
  computeProjectApprovalCounts,
  shouldShowGeneralProject,
  readSidebarCollapsedPreference,
  writeSidebarCollapsedPreference,
  summarizeActiveFilters,
  resolveNextTabIndex,
  computeSidebarMenuPosition,
  formatThemeDisplayLabel,
  canonicalAgentIdForProject,
  buildMobileProjectStripItems,
  groupInboxItemsByProject,
} from '../public/js/modules/workspace-nav.js';
import { createSidebarMenuController } from '../public/js/modules/sidebar-menu.js';
import {
  TOPBAR_MORE_VIEWS,
  isTopbarMoreView,
  computeTopbarMoreRollup,
  resolvePrimaryTabRovingView,
  createTopbarMoreMenuController,
} from '../public/js/modules/topbar-more-menu.js';
import { DbStore } from '../src/core/db-store.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

test('FEAT-054 resolveProposalProjects & filterProposalsByProject cover all 6 VALID_PROPOSAL_MODES', () => {
  const itemMap = new Map([
    ['FEAT-A1', { id: 'FEAT-A1', project: 'alpha', status: 'in_progress' }],
    ['BUG-B1', { id: 'BUG-B1', project: 'beta', status: 'todo' }],
    ['FEAT-G1', { id: 'FEAT-G1', project: 'general', status: 'todo' }],
    ['AGENT-ALPHA', { id: 'AGENT-ALPHA', project: 'alpha', type: 'agent', status: 'in_progress' }],
    ['AGENT-BETA', { id: 'AGENT-BETA', project: 'beta', type: 'agent', status: 'in_progress' }],
  ]);

  // 1. create with explicit project
  const createAlpha = {
    id: 'p-create-alpha',
    mode: 'create',
    item_id: null,
    payload: { project: 'alpha', title: 'New alpha task' },
  };
  assert.deepEqual([...resolveProposalProjects(createAlpha, itemMap)], ['alpha']);

  // 2. create with omitted project defaults to 'general' (matches mapProposalRow)
  const createDefault = {
    id: 'p-create-default',
    mode: 'create',
    item_id: null,
    payload: { title: 'Unscoped task' },
  };
  assert.deepEqual([...resolveProposalProjects(createDefault, itemMap)], ['general']);

  // 3. update proposing a project move touches both source and destination projects
  const updateMove = {
    id: 'p-update-move',
    mode: 'update',
    item_id: 'FEAT-A1',
    payload: { project: 'beta', status: 'todo' },
  };
  assert.deepEqual([...resolveProposalProjects(updateMove, itemMap)].sort(), ['alpha', 'beta']);

  // 4. plan on item
  const planAlpha = {
    id: 'p-plan-alpha',
    mode: 'plan',
    item_id: 'FEAT-A1',
    payload: { plan: 'Step 1' },
  };
  assert.deepEqual([...resolveProposalProjects(planAlpha, itemMap)], ['alpha']);

  // 5. approval (including ACP permission) on item
  const approvalBeta = {
    id: 'p-approval-beta',
    mode: 'approval',
    item_id: 'BUG-B1',
    payload: { kind: 'acp_permission', tool: 'bash' },
  };
  assert.deepEqual([...resolveProposalProjects(approvalBeta, itemMap)], ['beta']);

  // 6. merge including cross-project batch_items
  const mergeBatch = {
    id: 'p-merge-batch',
    mode: 'merge',
    item_id: 'FEAT-A1',
    payload: { code_branch: 'feat/x', target_branch: 'v2', batch_items: ['FEAT-A1', 'BUG-B1'] },
  };
  assert.deepEqual([...resolveProposalProjects(mergeBatch, itemMap)].sort(), ['alpha', 'beta']);

  // 7. dispatch with target_item_id resolved via itemMap
  const dispatchTargetItem = {
    id: 'p-dispatch-item',
    mode: 'dispatch',
    item_id: 'AGENT-ALPHA',
    payload: { target_item_id: 'BUG-B1', action: 'orchestrate' },
  };
  assert.deepEqual(
    [...resolveProposalProjects(dispatchTargetItem, itemMap)].sort(),
    ['alpha', 'beta']
  );

  // 8. dispatch fallback to target_project when target_item_id is not in itemMap
  const dispatchFallback = {
    id: 'p-dispatch-fallback',
    mode: 'dispatch',
    item_id: null,
    payload: { target_item_id: 'UNKNOWN-99', target_project: 'gamma', action: 'work' },
  };
  assert.deepEqual([...resolveProposalProjects(dispatchFallback, itemMap)], ['gamma']);

  // 9. inter-agent delegation dispatch touches source and target projects
  const interAgentDispatch = {
    id: 'p-dispatch-inter-agent',
    mode: 'dispatch',
    item_id: 'AGENT-ALPHA',
    payload: {
      target_item_id: 'AGENT-BETA',
      bus_kind: 'agent_delegate',
      inter_agent: {
        source_item_id: 'AGENT-ALPHA',
        target_item_id: 'AGENT-BETA',
        source_project: 'alpha',
        target_project: 'beta',
      },
    },
  };
  assert.deepEqual(
    [...resolveProposalProjects(interAgentDispatch, itemMap)].sort(),
    ['alpha', 'beta']
  );

  const allProposals = [
    createAlpha,
    createDefault,
    updateMove,
    planAlpha,
    approvalBeta,
    mergeBatch,
    dispatchTargetItem,
    dispatchFallback,
    interAgentDispatch,
  ];
  assert.equal(filterProposalsByProject(allProposals, 'all', itemMap).length, allProposals.length);
  assert.deepEqual(
    filterProposalsByProject(allProposals, 'general', itemMap).map((p) => p.id),
    ['p-create-default']
  );
  assert.deepEqual(
    filterProposalsByProject(allProposals, 'gamma', itemMap).map((p) => p.id),
    ['p-dispatch-fallback']
  );
  assert.deepEqual(
    filterProposalsByProject(allProposals, 'beta', itemMap).map((p) => p.id),
    [
      'p-update-move',
      'p-approval-beta',
      'p-merge-batch',
      'p-dispatch-item',
      'p-dispatch-inter-agent',
    ]
  );
});

test('FEAT-054 computeProjectApprovalCounts computes unique All Projects totals in a single pass without double-counting', () => {
  const now = Date.parse('2026-12-27T12:00:00Z');
  const recentIso = new Date(now - 2 * 3600 * 1000).toISOString();
  const staleIso = new Date(now - 36 * 3600 * 1000).toISOString();

  const itemMap = new Map([
    ['FEAT-A1', { id: 'FEAT-A1', project: 'alpha', status: 'in_progress' }],
    ['BUG-B1', { id: 'BUG-B1', project: 'beta', status: 'todo' }],
    ['AGENT-ALPHA', { id: 'AGENT-ALPHA', project: 'alpha', type: 'agent', status: 'in_progress' }],
    ['AGENT-BETA', { id: 'AGENT-BETA', project: 'beta', type: 'agent', status: 'in_progress' }],
  ]);

  const proposals = [
    // Cross-project merge blocker (touches alpha & beta) -> must count ONCE in all
    {
      id: 'prop-merge-cross',
      mode: 'merge',
      item_id: 'FEAT-A1',
      status: 'pending',
      created_at: recentIso,
      payload: { batch_items: ['FEAT-A1', 'BUG-B1'] },
    },
    // Cross-project inter-agent dispatch suggestion (touches alpha & beta) -> counts ONCE in all
    {
      id: 'prop-dispatch-cross',
      mode: 'dispatch',
      item_id: 'AGENT-ALPHA',
      status: 'pending',
      created_at: recentIso,
      payload: {
        target_item_id: 'AGENT-BETA',
        inter_agent: { source_item_id: 'AGENT-ALPHA', target_item_id: 'AGENT-BETA' },
      },
    },
    // Stale approval in beta -> stale=1, blockers=0
    {
      id: 'prop-stale-beta',
      mode: 'approval',
      item_id: 'BUG-B1',
      status: 'pending',
      created_at: staleIso,
      payload: {},
    },
    // Live ACP permission blocker in alpha
    {
      id: 'prop-acp-alpha',
      mode: 'approval',
      item_id: 'FEAT-A1',
      session_id: 'sess-live',
      status: 'pending',
      created_at: recentIso,
      payload: { kind: 'acp_permission' },
    },
  ];

  const counts = computeProjectApprovalCounts(proposals, itemMap, {
    activeSessionIds: new Set(['sess-live']),
    nowMs: now,
  });

  // 4 distinct proposals total, 2 live blockers (prop-merge-cross, prop-acp-alpha), 1 stale (prop-stale-beta)
  assert.deepEqual(counts.all, { total: 4, blockers: 2, stale: 1 });
  // alpha sees prop-merge-cross (blocker), prop-dispatch-cross (suggestion), prop-acp-alpha (blocker)
  assert.deepEqual(counts.byProject.alpha, { total: 3, blockers: 2, stale: 0 });
  // beta sees prop-merge-cross (blocker), prop-dispatch-cross (suggestion), prop-stale-beta (stale)
  assert.deepEqual(counts.byProject.beta, { total: 3, blockers: 1, stale: 1 });
});

test('FEAT-054 navigation helpers: scoped views, general reachability, sidebar collapse persistence, filters, and tab keynav', () => {
  assert.deepEqual(SCOPED_VIEWS, ['board', 'list', 'inbox', 'proposals', 'qa', 'knowledge']);
  assert.equal(isScopedView('board'), true);
  assert.equal(isScopedView('list'), true);
  assert.equal(isScopedView('inbox'), true);
  assert.equal(isScopedView('proposals'), true);
  assert.equal(isScopedView('qa'), true);
  assert.equal(isScopedView('knowledge'), true);
  assert.equal(isScopedView('runners'), false);
  assert.equal(isScopedView('usage'), false);
  assert.equal(isScopedView(''), false);

  assert.equal(shouldShowGeneralProject({ openCount: 0, pendingApprovals: 0, isActive: false }), false);
  assert.equal(shouldShowGeneralProject({ openCount: 1, pendingApprovals: 0, isActive: false }), true);
  assert.equal(shouldShowGeneralProject({ openCount: 0, pendingApprovals: 2, isActive: false }), true);
  assert.equal(shouldShowGeneralProject({ openCount: 0, pendingApprovals: 0, isActive: true }), true);

  // Storage helpers
  const mem = new Map();
  const mockStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
  };
  assert.equal(readSidebarCollapsedPreference(mockStorage), false);
  assert.equal(writeSidebarCollapsedPreference(true, mockStorage), true);
  assert.equal(mem.get(SIDEBAR_COLLAPSED_STORAGE_KEY), '1');
  assert.equal(readSidebarCollapsedPreference(mockStorage), true);
  assert.equal(writeSidebarCollapsedPreference(false, mockStorage), true);
  assert.equal(readSidebarCollapsedPreference(mockStorage), false);

  const throwingStorage = {
    getItem() {
      throw new Error('denied');
    },
    setItem() {
      throw new Error('denied');
    },
  };
  assert.equal(readSidebarCollapsedPreference(throwingStorage), false);
  assert.equal(writeSidebarCollapsedPreference(true, throwingStorage), false);

  // Active filter summaries
  assert.deepEqual(summarizeActiveFilters({ q: '', type: 'all', priority: 'all' }), {
    activeCount: 0,
    hasActive: false,
    summary: '',
  });
  assert.deepEqual(summarizeActiveFilters({ q: '  csp ', type: 'bug', priority: 'high' }), {
    activeCount: 3,
    hasActive: true,
    summary: '"csp" · bug · high',
  });

  // WAI-ARIA tab keyboard navigation
  assert.equal(resolveNextTabIndex(0, 'ArrowRight', 4), 1);
  assert.equal(resolveNextTabIndex(3, 'ArrowRight', 4), 0);
  assert.equal(resolveNextTabIndex(0, 'ArrowLeft', 4), 3);
  assert.equal(resolveNextTabIndex(2, 'Home', 4), 0);
  assert.equal(resolveNextTabIndex(1, 'End', 4), 3);
  assert.equal(resolveNextTabIndex(1, 'Enter', 4), -1);
});

test('FEAT-054 POST /api/proposals/dismiss-stale scopes dismissal by proposalIds while enforcing staleness in MemoryDbStore', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ slug: 'alpha', name: 'Alpha', color: '#6366f1' });
  await store.createProject({ slug: 'beta', name: 'Beta', color: '#10b981' });

  const itemAlpha = await store.createItem({
    project: 'alpha',
    type: 'feature',
    title: 'Alpha task',
    status: 'in_progress',
  });
  const itemBeta = await store.createItem({
    project: 'beta',
    type: 'bug',
    title: 'Beta bug',
    status: 'in_progress',
  });

  const staleAlpha = await store.createProposal({
    mode: 'plan',
    itemId: itemAlpha.id,
    title: 'Old alpha plan',
    summary: 'Stale plan in alpha',
    payload: { plan: 'old' },
  });
  const freshAlpha = await store.createProposal({
    mode: 'plan',
    itemId: itemAlpha.id,
    title: 'Fresh alpha plan',
    summary: 'Fresh plan in alpha',
    payload: { plan: 'fresh' },
  });
  const staleBeta = await store.createProposal({
    mode: 'plan',
    itemId: itemBeta.id,
    title: 'Old beta plan',
    summary: 'Stale plan in beta',
    payload: { plan: 'old beta' },
  });

  // Age staleAlpha and staleBeta beyond 24h
  const oldIso = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  store.proposals.get(staleAlpha.proposal.id).created_at = oldIso;
  store.proposals.get(staleBeta.proposal.id).created_at = oldIso;

  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: '',
  });
  try {
    // 1. Invalid proposalIds rejected with 400
    const badTypeRes = await fetch(`${baseUrl}/api/proposals/dismiss-stale`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proposalIds: 'not-an-array' }),
    });
    assert.equal(badTypeRes.status, 400);

    const badEntryRes = await fetch(`${baseUrl}/api/proposals/dismiss-stale`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proposalIds: [''] }),
    });
    assert.equal(badEntryRes.status, 400);

    // 2. Empty proposalIds short-circuits to 0 dismissed (never falls back to dismissing all)
    const emptyRes = await fetch(`${baseUrl}/api/proposals/dismiss-stale`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ proposalIds: [], staleHours: 24 }),
    });
    assert.equal(emptyRes.status, 200);
    const emptyData = await emptyRes.json();
    assert.equal(emptyData.ok, true);
    assert.equal(emptyData.dismissedCount, 0);
    assert.equal((await store.getProposal(staleAlpha.proposal.id)).status, 'pending');
    assert.equal((await store.getProposal(staleBeta.proposal.id)).status, 'pending');

    // 3. Scoped proposalIds containing both staleAlpha and freshAlpha dismisses ONLY staleAlpha
    const scopedRes = await fetch(`${baseUrl}/api/proposals/dismiss-stale`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        proposalIds: [staleAlpha.proposal.id, freshAlpha.proposal.id],
        staleHours: 24,
      }),
    });
    assert.equal(scopedRes.status, 200);
    const scopedData = await scopedRes.json();
    assert.equal(scopedData.ok, true);
    assert.equal(scopedData.dismissedCount, 1);
    assert.equal((await store.getProposal(staleAlpha.proposal.id)).status, 'rejected');
    assert.equal(
      (await store.getProposal(freshAlpha.proposal.id)).status,
      'pending',
      'Fresh proposal must not be dismissed even if passed in proposalIds'
    );
    assert.equal(
      (await store.getProposal(staleBeta.proposal.id)).status,
      'pending',
      'Out-of-scope stale proposal in beta must stay pending'
    );

    // 4. Omitting proposalIds stays backward-compatible and dismisses remaining staleBeta
    const globalRes = await fetch(`${baseUrl}/api/proposals/dismiss-stale`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ staleHours: 24 }),
    });
    assert.equal(globalRes.status, 200);
    const globalData = await globalRes.json();
    assert.equal(globalData.dismissedCount, 1);
    assert.equal((await store.getProposal(staleBeta.proposal.id)).status, 'rejected');
    assert.equal((await store.getProposal(freshAlpha.proposal.id)).status, 'pending');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('FEAT-054 DbStore.dismissStaleProposals SQL contract supports scoped proposalIds, empty short-circuit, and server-side staleness guard', async () => {
  const executedQueries = [];
  const staleRow = {
    id: '11111111-1111-4111-8111-111111111111',
    item_id: 'FEAT-A1',
    session_id: null,
    message_id: null,
    mode: 'plan',
    title: 'Old plan',
    summary: '',
    author: 'agent:agy',
    payload: {},
    status: 'pending',
    decision_note: '',
    created_at: new Date(Date.now() - 48 * 3600 * 1000),
    resolved_at: null,
    item_status: 'in_progress',
    session_status: null,
    has_newer_session: false,
    has_newer_user_msg: false,
  };
  const freshRow = {
    ...staleRow,
    id: '22222222-2222-4222-8222-222222222222',
    title: 'Fresh plan',
    created_at: new Date(),
  };

  const fakeClient = {
    async query(sql, params = []) {
      const normalized = String(sql || '').replace(/\s+/g, ' ').trim();
      executedQueries.push({ sql: normalized, params: [...params] });

      if (normalized === 'BEGIN' || normalized === 'COMMIT' || normalized === 'ROLLBACK') {
        return { rows: [], rowCount: 0 };
      }
      if (normalized.startsWith('SELECT p.*')) {
        return { rows: [staleRow, freshRow], rowCount: 2 };
      }
      if (normalized.startsWith('UPDATE proposals')) {
        return {
          rows: [{ ...staleRow, id: params[0], status: 'rejected', decision_note: params[2] }],
          rowCount: 1,
        };
      }
      throw new Error(`Unexpected SQL: ${normalized}`);
    },
    release() {},
  };

  const dbStore = new DbStore({
    async connect() {
      return fakeClient;
    },
    async query(sql, params) {
      return fakeClient.query(sql, params);
    },
  });

  // 1. Empty array short-circuits without opening a DB transaction
  const emptyRes = await dbStore.dismissStaleProposals({ proposalIds: [] });
  assert.deepEqual(emptyRes, { ok: true, dismissedCount: 0, proposals: [] });
  assert.equal(executedQueries.length, 0);

  // 2. Scoped proposalIds passes text[] array param with p.id::text = ANY($2::text[]) and skips freshRow
  const scopedRes = await dbStore.dismissStaleProposals({
    proposalIds: [staleRow.id, freshRow.id],
    staleHours: 24,
    author: 'alice',
  });
  assert.equal(scopedRes.ok, true);
  assert.equal(scopedRes.dismissedCount, 1);
  assert.equal(scopedRes.proposals[0].id, staleRow.id);

  const selectQuery = executedQueries.find((q) => q.sql.startsWith('SELECT p.*'));
  assert.ok(selectQuery, 'Expected SELECT p.* FOR UPDATE OF p query');
  assert.match(selectQuery.sql, /p\.id::text\s*=\s*ANY\(\$2::text\[\]\)/i);
  assert.match(selectQuery.sql, /FOR UPDATE OF p/i);
  assert.deepEqual(selectQuery.params, [null, [staleRow.id, freshRow.id]]);

  const updateQueries = executedQueries.filter((q) => q.sql.startsWith('UPDATE proposals'));
  assert.equal(updateQueries.length, 1, 'Only staleRow should be updated; freshRow skipped');
  assert.equal(updateQueries[0].params[0], staleRow.id);

  // 3. Omitting proposalIds passes null for $2 (backward compatible)
  executedQueries.length = 0;
  await dbStore.dismissStaleProposals({ staleHours: 24 });
  const globalSelect = executedQueries.find((q) => q.sql.startsWith('SELECT p.*'));
  assert.deepEqual(globalSelect.params, [null, null]);
});

test('FEAT-054 static checks: strict CSP compliance, preserved DOM IDs, ARIA tabs/disclosure, and shared openAgentSkillModal()', () => {
  const indexHtml = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.resolve('public/js/app.js'), 'utf8');
  const navJs = fs.readFileSync(path.resolve('public/js/modules/workspace-nav.js'), 'utf8');

  // Strict CSP: zero inline on* event handlers
  assert.equal(/\son[a-z]+\s*=/i.test(indexHtml), false, 'public/index.html must have zero inline on* handlers');
  assert.equal(/\son[a-z]+\s*=/i.test(navJs), false, 'workspace-nav.js must have zero inline on* handlers');

  // All required DOM IDs preserved
  const requiredIds = [
    'sidebar',
    'sidebarGlobalScope',
    'btnToggleSidebar',
    'projectList',
    'btnWorkspaceAgent',
    'workspaceAgentBadge',
    'viewTabs',
    'navBoard',
    'navList',
    'navInbox',
    'navProposals',
    'navRunners',
    'navQa',
    'navKnowledge',
    'navUsage',
    'inboxBadge',
    'proposalsBadge',
    'runnerActiveBadge',
    'qaAlertBadge',
    'quotaAlertBadge',
    'btnMobileFilters',
    'mobileFilterActiveDot',
    'topbarFilters',
    'searchWrap',
    'searchInput',
    'filterType',
    'filterPriority',
    'btnClearFilters',
    'btnMobileProjectSheet',
    'btnOpenProjectAgent',
    'btnNewItem',
    'btnOpenTerminal',
    'btnModelSettings',
    'btnAgentPrompt',
    'agentModal',
    'btnSheetAgentPrompt',
    'btnRefresh',
    'btnTheme',
    'btnSecuritySettings',
    'btnLogout',
    'mobileBottomNav',
    'projectSheetModal',
    'mobileProjectList',
  ];
  for (const id of requiredIds) {
    assert.ok(
      indexHtml.includes(`id="${id}"`),
      `public/index.html must preserve required DOM id="${id}"`
    );
  }

  // WAI-ARIA landmarks, tabs, and disclosure attributes
  assert.match(indexHtml, /id="viewTabs"[^>]*role="tablist"/);
  assert.match(indexHtml, /role="tab"[^>]*data-view="board"[^>]*id="navBoard"/);
  assert.match(indexHtml, /role="tab"[^>]*data-view="proposals"[^>]*id="navProposals"/);
  assert.match(indexHtml, /id="btnToggleSidebar"[\s\S]*?aria-controls="sidebar"/);
  assert.match(indexHtml, /id="btnMobileFilters"[\s\S]*?aria-controls="topbarFilters"/);

  // Shared openAgentSkillModal() wiring without DOM .click() delegation
  assert.match(appJs, /async function openAgentSkillModal\s*\(/);
  assert.equal(
    appJs.includes("$('btnAgentPrompt').click()"),
    false,
    'btnSheetAgentPrompt must call openAgentSkillModal() directly instead of DOM .click()'
  );
  assert.match(appJs, /if\s*\(!isScopedView\(state\.view\)\)/);
});

test('BUG-009 CSS cascade order: base .icon-btn precedes sidebar/topbar overrides and mobile .mobile-filter-btn stays after .topbar-filter-btn', () => {
  const rawCss = fs.readFileSync(path.resolve('public/styles.css'), 'utf8');
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');

  const iconBtnMatches = [...css.matchAll(/(?:^|\n)\s*\.icon-btn\s*\{/g)];
  const iconBtnHoverMatches = [...css.matchAll(/(?:^|\n)\s*\.icon-btn:hover\s*\{/g)];
  assert.equal(iconBtnMatches.length, 1, 'Expected exactly one standalone .icon-btn base rule');
  assert.equal(iconBtnHoverMatches.length, 1, 'Expected exactly one standalone .icon-btn:hover base rule');

  const iconBtnIdx = iconBtnMatches[0].index;
  const iconBtnHoverIdx = iconBtnHoverMatches[0].index;

  const findRuleIndex = (pattern, label) => {
    const match = pattern.exec(css);
    assert.ok(match, `Expected CSS rule for ${label}`);
    return match.index;
  };

  const sidebarCollapseIdx = findRuleIndex(/(?:^|\n)\s*\.sidebar-collapse-btn\s*\{/, '.sidebar-collapse-btn');
  const sidebarAddProjectIdx = findRuleIndex(/(?:^|\n)\s*\.sidebar-add-project-btn\s*\{/, '.sidebar-add-project-btn');
  const sidebarTerminalIdx = findRuleIndex(/(?:^|\n)\s*\.sidebar-terminal-btn\s*\{/, '.sidebar-terminal-btn');
  const sidebarTerminalHoverIdx = findRuleIndex(/(?:^|\n)\s*\.sidebar-terminal-btn:hover\s*\{/, '.sidebar-terminal-btn:hover');
  const topbarFilterIdx = findRuleIndex(/(?:^|\n)\s*\.topbar-filter-btn\s*\{/, '.topbar-filter-btn');
  const topbarFilterHoverIdx = findRuleIndex(/(?:^|\n)\s*\.topbar-filter-btn:hover(?:\s*,|\s*\{)/, '.topbar-filter-btn:hover');

  for (const [label, idx] of [
    ['.sidebar-collapse-btn', sidebarCollapseIdx],
    ['.sidebar-add-project-btn', sidebarAddProjectIdx],
    ['.sidebar-terminal-btn', sidebarTerminalIdx],
    ['.topbar-filter-btn', topbarFilterIdx],
  ]) {
    assert.ok(
      iconBtnIdx < idx,
      `Base .icon-btn (offset ${iconBtnIdx}) must precede ${label} (offset ${idx})`
    );
  }
  assert.ok(
    iconBtnHoverIdx < sidebarTerminalHoverIdx,
    `Base .icon-btn:hover (offset ${iconBtnHoverIdx}) must precede .sidebar-terminal-btn:hover (offset ${sidebarTerminalHoverIdx})`
  );
  assert.ok(
    iconBtnHoverIdx < topbarFilterHoverIdx,
    `Base .icon-btn:hover (offset ${iconBtnHoverIdx}) must precede .topbar-filter-btn:hover (offset ${topbarFilterHoverIdx})`
  );

  // Preserve single-class specificity on .sidebar-terminal-btn and .topbar-filter-btn
  assert.equal(
    /\.icon-btn\.sidebar-terminal-btn\b|\.sidebar-terminal-btn\.icon-btn\b/.test(css),
    false,
    '.sidebar-terminal-btn must keep single-class specificity (do not compound with .icon-btn)'
  );
  assert.equal(
    /\.icon-btn\.topbar-filter-btn\b|\.topbar-filter-btn\.icon-btn\b/.test(css),
    false,
    '.topbar-filter-btn must keep single-class specificity (do not compound with .icon-btn)'
  );

  const topbarFilterBlock = /(?:^|\n)\s*\.topbar-filter-btn\s*\{([^}]*)\}/.exec(css);
  assert.ok(topbarFilterBlock, 'Expected .topbar-filter-btn declaration block');
  assert.match(topbarFilterBlock[1], /white-space\s*:\s*nowrap\b/, '.topbar-filter-btn must set white-space: nowrap');
  assert.match(topbarFilterBlock[1], /flex-shrink\s*:\s*0\b/, '.topbar-filter-btn must set flex-shrink: 0');

  const topbarAnchorBlock = /(?:^|\n)\s*\.topbar-filter-anchor\s*\{([^}]*)\}/.exec(css);
  assert.ok(topbarAnchorBlock, 'Expected .topbar-filter-anchor declaration block');
  assert.match(topbarAnchorBlock[1], /flex-shrink\s*:\s*0\b/, '.topbar-filter-anchor must set flex-shrink: 0');

  // Verify @media (max-width: 768px) .mobile-filter-btn appears after .topbar-filter-btn with 36x36 sizing
  const mediaMatches = [...css.matchAll(/@media\s*\(\s*max-width\s*:\s*768px\s*\)\s*\{/g)];
  assert.ok(mediaMatches.length > 0, 'Expected at least one @media (max-width: 768px) block');

  let mobileFilterMatch = null;
  for (const m of mediaMatches) {
    const openBraceIdx = m.index + m[0].length - 1;
    let depth = 0;
    let closeBraceIdx = -1;
    for (let i = openBraceIdx; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          closeBraceIdx = i;
          break;
        }
      }
    }
    assert.ok(closeBraceIdx > openBraceIdx, 'Expected balanced braces for @media (max-width: 768px) block');
    const body = css.slice(openBraceIdx + 1, closeBraceIdx);
    const rule = /(?:^|\n)\s*\.mobile-filter-btn\s*\{([^}]*)\}/.exec(body);
    if (rule) {
      mobileFilterMatch = {
        mediaIndex: m.index,
        ruleIndex: openBraceIdx + 1 + rule.index,
        declarations: rule[1],
      };
    }
  }

  assert.ok(mobileFilterMatch, 'Expected .mobile-filter-btn rule inside @media (max-width: 768px)');
  assert.ok(
    mobileFilterMatch.mediaIndex > topbarFilterIdx && mobileFilterMatch.ruleIndex > topbarFilterIdx,
    '@media (max-width: 768px) .mobile-filter-btn must remain after .topbar-filter-btn'
  );
  assert.match(mobileFilterMatch.declarations, /width\s*:\s*36px\b/, 'Mobile .mobile-filter-btn must keep width: 36px');
  assert.match(mobileFilterMatch.declarations, /height\s*:\s*36px\b/, 'Mobile .mobile-filter-btn must keep height: 36px');
});

test('FEAT-053 canonicalAgentIdForProject and buildMobileProjectStripItems (5-arg signature, deduplication, blocker vs suggestion separation, general gating)', () => {
  assert.equal(canonicalAgentIdForProject('general'), 'AGENT-WORKSPACE');
  assert.equal(canonicalAgentIdForProject('all'), 'AGENT-WORKSPACE');
  assert.equal(canonicalAgentIdForProject(''), 'AGENT-WORKSPACE');
  assert.equal(canonicalAgentIdForProject('handoff'), 'AGENT-HANDOFF');
  assert.equal(canonicalAgentIdForProject('my_web.app'), 'AGENT-MY-WEB-APP');

  const nowIso = new Date().toISOString();
  const projects = [
    { slug: 'general', name: 'General', color: '#6366f1' },
    { slug: 'alpha', name: 'Alpha', color: '#10b981' },
    { slug: 'beta', name: 'Beta', color: '#f59e0b' },
    { slug: 'gamma', name: 'Gamma', color: '#0ea5e9' },
  ];
  const items = [
    {
      id: 'FEAT-A1',
      project: 'alpha',
      type: 'feature',
      status: 'in_progress',
      pending_proposals_count: 1,
      active_session: { id: 'sess-a1', status: 'running' },
    },
    {
      id: 'BUG-A2',
      project: 'alpha',
      type: 'bug',
      status: 'done',
    },
    {
      id: 'FEAT-B1',
      project: 'beta',
      type: 'feature',
      status: 'todo',
      pending_proposals_count: 1, // Only a Suggested Change (plan), NOT a blocker
    },
    {
      id: 'FEAT-G1',
      project: 'gamma',
      type: 'feature',
      status: 'in_progress',
      active_session: { id: 'sess-g1', status: 'waiting_approval' },
    },
    // Defensive: an agent record accidentally included in items must NOT inflate openCount
    {
      id: 'AGENT-ALPHA',
      project: 'alpha',
      type: 'agent',
      status: 'in_progress',
    },
  ];
  const agents = [
    { id: 'AGENT-WORKSPACE', project: 'general', type: 'agent', title: 'Workspace Agent' },
    { id: 'AGENT-ALPHA', project: 'alpha', type: 'agent', title: 'Alpha Agent' },
    {
      id: 'AGENT-BETA',
      project: 'beta',
      type: 'agent',
      title: 'Beta Agent',
      pending_proposals_count: 1,
    },
  ];
  const proposals = [
    // Cross-project merge blocker touching alpha & beta (must count ONCE in All Projects)
    {
      id: 'prop-merge-alpha-beta',
      mode: 'merge',
      item_id: 'FEAT-A1',
      status: 'pending',
      created_at: nowIso,
      payload: { batch_items: ['FEAT-A1', 'FEAT-B1'] },
    },
    // Suggested Change (plan) on beta -> must NOT trigger hasBlocker on its own
    {
      id: 'prop-plan-beta',
      mode: 'plan',
      item_id: 'FEAT-B1',
      status: 'pending',
      created_at: nowIso,
      payload: { plan: 'Step 1' },
    },
  ];

  // Call with the exact 5-arg ticket signature (no itemMap / approvalCounts passed)
  const chips = buildMobileProjectStripItems({
    projects,
    items,
    proposals,
    agents,
    activeProject: 'alpha',
  });

  // general is hidden when empty and inactive
  assert.deepEqual(
    chips.map((c) => c.slug),
    ['all', 'alpha', 'beta', 'gamma']
  );

  const allChip = chips.find((c) => c.slug === 'all');
  const alphaChip = chips.find((c) => c.slug === 'alpha');
  const betaChip = chips.find((c) => c.slug === 'beta');
  const gammaChip = chips.find((c) => c.slug === 'gamma');

  // Open counts exclude done/wont_fix and type === 'agent'
  assert.equal(allChip.openCount, 3);
  assert.equal(allChip.pendingApprovals, 2); // Deduplicated cross-project merge + plan
  assert.equal(allChip.blockerCount, 1); // Only 1 distinct merge blocker
  assert.equal(allChip.hasBlocker, true);
  assert.equal(allChip.hasLive, true);
  assert.equal(allChip.active, false);
  assert.equal(allChip.agentId, 'AGENT-WORKSPACE');

  assert.equal(alphaChip.active, true);
  assert.equal(alphaChip.openCount, 1);
  assert.equal(alphaChip.blockerCount, 1);
  assert.equal(alphaChip.hasBlocker, true);
  assert.equal(alphaChip.hasLive, true);
  assert.equal(alphaChip.agentId, 'AGENT-ALPHA');

  // beta sees the cross-project merge blocker via fallback itemMap
  assert.equal(betaChip.openCount, 1);
  assert.equal(betaChip.pendingApprovals, 2);
  assert.equal(betaChip.blockerCount, 1);
  assert.equal(betaChip.hasBlocker, true);
  assert.equal(betaChip.hasLive, false);

  // gamma has waiting_approval session -> hasBlocker = true even with 0 blocker proposals
  assert.equal(gammaChip.openCount, 1);
  assert.equal(gammaChip.blockerCount, 0);
  assert.equal(gammaChip.hasBlocker, true);
  assert.equal(gammaChip.agentId, 'AGENT-GAMMA');

  // Suggested Changes alone must NOT set hasBlocker
  const suggestionOnlyChips = buildMobileProjectStripItems({
    projects,
    items: [
      {
        id: 'FEAT-B1',
        project: 'beta',
        type: 'feature',
        status: 'todo',
        pending_proposals_count: 2,
      },
    ],
    proposals: [
      {
        id: 'prop-plan-only',
        mode: 'plan',
        item_id: 'FEAT-B1',
        status: 'pending',
        created_at: nowIso,
        payload: { plan: 'Just a plan' },
      },
    ],
    agents: [{ id: 'AGENT-BETA', project: 'beta', type: 'agent', pending_proposals_count: 1 }],
    activeProject: 'general',
  });
  const betaSug = suggestionOnlyChips.find((c) => c.slug === 'beta');
  const allSug = suggestionOnlyChips.find((c) => c.slug === 'all');
  assert.equal(betaSug.pendingApprovals, 1);
  assert.equal(betaSug.blockerCount, 0);
  assert.equal(betaSug.hasBlocker, false);
  assert.equal(allSug.hasBlocker, false);
  // general appears when activeProject === 'general'
  assert.ok(suggestionOnlyChips.some((c) => c.slug === 'general' && c.active));
});

test('FEAT-053 groupInboxItemsByProject orders blockers and live runs first, attaches canonical agents, and resolves pinned agent', () => {
  const nowIso = new Date().toISOString();
  const projects = [
    { slug: 'general', name: 'General', color: '#6366f1' },
    { slug: 'alpha', name: 'Alpha', color: '#10b981' },
    { slug: 'beta', name: 'Beta', color: '#f59e0b' },
    { slug: 'gamma', name: 'Gamma', color: '#0ea5e9' },
    { slug: 'delta', name: 'Delta', color: '#ec4899' },
  ];
  const agents = [
    {
      id: 'AGENT-WORKSPACE',
      project: 'general',
      type: 'agent',
      title: 'Workspace Agent',
      active_session: { id: 'sess-ws', status: 'running' },
    },
    {
      id: 'AGENT-ALPHA',
      project: 'alpha',
      type: 'agent',
      title: 'Alpha Agent',
      pending_proposals_count: 1, // Suggestion only -> must NOT mark isWaiting
    },
    {
      id: 'AGENT-BETA',
      project: 'beta',
      type: 'agent',
      title: 'Beta Agent',
    },
  ];
  const items = [
    // delta: newest idle item
    {
      id: 'FEAT-D1',
      project: 'delta',
      type: 'feature',
      status: 'todo',
      updated_at: '2026-12-27T16:00:00Z',
    },
    // alpha: suggested change only (must NOT outrank live or blocker)
    {
      id: 'FEAT-A1',
      project: 'alpha',
      type: 'feature',
      status: 'in_progress',
      pending_proposals_count: 1,
      updated_at: '2026-12-27T15:00:00Z',
    },
    // gamma: live running session (no agent record in state.agents -> canonical fallback)
    {
      id: 'FEAT-G1',
      project: 'gamma',
      type: 'feature',
      status: 'in_progress',
      active_session: { id: 'sess-g', status: 'running' },
      updated_at: '2026-12-27T14:00:00Z',
    },
    // beta: older blocker item + newer idle item
    {
      id: 'FEAT-B-IDLE',
      project: 'beta',
      type: 'feature',
      status: 'todo',
      updated_at: '2026-12-27T16:30:00Z',
    },
    {
      id: 'BUG-B-BLOCK',
      project: 'beta',
      type: 'bug',
      status: 'in_progress',
      updated_at: '2026-12-27T12:00:00Z',
    },
    // agent record passed in items must be ignored
    {
      id: 'AGENT-BETA',
      project: 'beta',
      type: 'agent',
      status: 'in_progress',
      updated_at: '2026-12-27T17:00:00Z',
    },
  ];
  const proposalsByItem = new Map([
    [
      'BUG-B-BLOCK',
      [
        {
          id: 'p-block',
          mode: 'approval',
          item_id: 'BUG-B-BLOCK',
          status: 'pending',
          created_at: nowIso,
          payload: {},
        },
      ],
    ],
    [
      'FEAT-A1',
      [
        {
          id: 'p-sug',
          mode: 'plan',
          item_id: 'FEAT-A1',
          status: 'pending',
          created_at: nowIso,
          payload: { plan: 'Draft' },
        },
      ],
    ],
    [
      'AGENT-ALPHA',
      [
        {
          id: 'p-agent-sug',
          mode: 'dispatch',
          item_id: 'AGENT-ALPHA',
          status: 'pending',
          created_at: nowIso,
          payload: {},
        },
      ],
    ],
  ]);

  // 1. All Projects scope -> pinned Workspace Agent + project groups ordered blocker -> live -> recency
  const allGrouped = groupInboxItemsByProject({
    items,
    projects,
    agents,
    proposalsByItem,
    activeProject: 'all',
  });
  assert.equal(allGrouped.pinnedAgent.id, 'AGENT-WORKSPACE');
  assert.equal(allGrouped.pinnedAgent.isWorkspace, true);
  assert.equal(allGrouped.pinnedAgent.isLive, true);
  assert.equal(allGrouped.pinnedAgent.isWaiting, false);

  assert.deepEqual(
    allGrouped.groups.map((g) => g.slug),
    ['beta', 'gamma', 'delta', 'alpha']
  );

  // Within beta, blocker item is ordered before newer idle item; agent record excluded
  const betaGroup = allGrouped.groups[0];
  assert.deepEqual(
    betaGroup.items.map((i) => i.id),
    ['BUG-B-BLOCK', 'FEAT-B-IDLE']
  );
  assert.equal(betaGroup.hasBlocker, true);
  assert.equal(betaGroup.blockerCount, 1);
  assert.equal(betaGroup.agent.id, 'AGENT-BETA');

  // gamma has canonical fallback agent metadata even when omitted from agents[]
  const gammaGroup = allGrouped.groups[1];
  assert.equal(gammaGroup.hasLive, true);
  assert.equal(gammaGroup.hasBlocker, false);
  assert.equal(gammaGroup.agent.id, 'AGENT-GAMMA');
  assert.equal(gammaGroup.agent.title, 'Gamma Agent');
  assert.equal(gammaGroup.agent.record, null);

  // alpha has only Suggested Changes -> NOT marked as blocker or agent.isWaiting
  const alphaGroup = allGrouped.groups[3];
  assert.equal(alphaGroup.hasBlocker, false);
  assert.equal(alphaGroup.agent.isWaiting, false);

  // 2. Single-project scope -> pinned Project Agent + only that project's group
  const singleGrouped = groupInboxItemsByProject({
    items,
    projects,
    agents,
    proposalsByItem,
    activeProject: 'gamma',
  });
  assert.equal(singleGrouped.pinnedAgent.id, 'AGENT-GAMMA');
  assert.equal(singleGrouped.pinnedAgent.isWorkspace, false);
  assert.deepEqual(
    singleGrouped.groups.map((g) => g.slug),
    ['gamma']
  );
});

test('FEAT-053 static checks: mobile project strip, <= 768px parity, scrollLeft preservation, flex-shrink, desktop preservation & strict CSP', () => {
  const indexHtml = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.resolve('public/js/app.js'), 'utf8');
  const navJs = fs.readFileSync(path.resolve('public/js/modules/workspace-nav.js'), 'utf8');
  const css = fs.readFileSync(path.resolve('public/styles.css'), 'utf8');

  // Required FEAT-053 DOM IDs
  for (const id of ['mobileProjectStrip', 'mobileProjectStripTrack', 'mobileBoardBadge']) {
    assert.ok(indexHtml.includes(`id="${id}"`), `public/index.html must include id="${id}"`);
  }

  // Strict CSP (zero inline on* handlers)
  assert.equal(/\son[a-z]+\s*=/i.test(indexHtml), false, 'public/index.html must have zero inline on* handlers');
  assert.equal(/\son[a-z]+\s*=/i.test(navJs), false, 'workspace-nav.js must have zero inline on* handlers');
  assert.equal(/<[^>]*\son[a-z]+\s*=\s*['"]/i.test(appJs), false, 'app.js must have zero inline HTML on* handlers');

  // <= 768px breakpoint parity across JS and CSS
  assert.match(appJs, /function isMobileViewport\s*\(\)\s*\{[\s\S]*?\(max-width:\s*768px\)/);
  assert.match(appJs, /matchMedia\(['"]\(max-width:\s*768px\)['"]\)/);
  assert.match(appJs, /renderMobileProjectStrip/);
  assert.match(appJs, /track\.scrollLeft\s*=\s*prevScrollLeft/);
  assert.match(appJs, /scrollActiveMobileProjectChipIntoView/);
  assert.match(appJs, /renderMobilePinnedAgentCard/);
  // Desktop Inbox branch preserved
  assert.match(appJs, /const agentsStripHtml = renderAgentInboxStrip\(projMap\);/);
  // Scoped mobile bottom nav badges
  assert.match(appJs, /const scopedAttention = getAttentionCount\(state\.project\);/);
  assert.match(appJs, /const mobileBoardBadge = \$\('mobileBoardBadge'\);/);

  // CSS invariants: strip hidden on desktop, flex-shrink: 0 on strip & chips inside <= 768px
  assert.match(css, /\.mobile-project-strip\s*\{[^}]*flex-shrink\s*:\s*0\b/);
  assert.match(css, /\.mobile-project-chip\s*\{[^}]*flex-shrink\s*:\s*0\b/);
  assert.match(css, /#btnOpenProjectAgent\s*\{[^}]*height\s*:\s*36px\b/);
});

test('FEAT-056 computeSidebarMenuPosition & formatThemeDisplayLabel cover expanded, 56px rail, tablet <=960px collapsed trap, and clamping', () => {
  // 1. Expanded desktop sidebar -> opens upward above footer trigger
  const expanded = computeSidebarMenuPosition({
    triggerRect: { left: 10, right: 170, top: 856, bottom: 888 },
    menuWidth: 236,
    menuHeight: 280,
    viewportWidth: 1440,
    viewportHeight: 900,
    collapsed: false,
  });
  assert.deepEqual(expanded, { left: 10, top: 568, placement: 'top' });

  // 2. Collapsed 56px desktop rail (> 960px) -> opens rightward, bottom-aligned
  const collapsedDesktop = computeSidebarMenuPosition({
    triggerRect: { left: 9, right: 47, top: 856, bottom: 888 },
    menuWidth: 236,
    menuHeight: 280,
    viewportWidth: 1440,
    viewportHeight: 900,
    collapsed: true,
  });
  assert.deepEqual(collapsedDesktop, { left: 55, top: 608, placement: 'right' });

  // 3. Exact desktop rail boundary 961px -> right; 960px tablet with persisted collapsed=true -> upward!
  const boundaryDesktop = computeSidebarMenuPosition({
    triggerRect: { left: 9, right: 47, top: 800, bottom: 832 },
    menuWidth: 236,
    menuHeight: 280,
    viewportWidth: 961,
    viewportHeight: 900,
    collapsed: true,
  });
  assert.equal(boundaryDesktop.placement, 'right');
  assert.equal(boundaryDesktop.left, 55);

  const tabletCollapsed = computeSidebarMenuPosition({
    triggerRect: { left: 10, right: 210, top: 760, bottom: 792 },
    menuWidth: 236,
    menuHeight: 280,
    viewportWidth: 960,
    viewportHeight: 820,
    collapsed: true,
  });
  assert.deepEqual(tabletCollapsed, { left: 10, top: 472, placement: 'top' });

  // 4. Short / narrow viewport clamping within [8, max(8, viewport - size - 8)]
  const clamped = computeSidebarMenuPosition({
    triggerRect: { left: 220, right: 390, top: 220, bottom: 252 },
    menuWidth: 240,
    menuHeight: 280,
    viewportWidth: 400,
    viewportHeight: 260,
    collapsed: false,
  });
  assert.deepEqual(clamped, { left: 152, top: 8, placement: 'top' });

  // 5. Theme display labels
  assert.equal(formatThemeDisplayLabel('dark'), 'Dark');
  assert.equal(formatThemeDisplayLabel('light'), 'Light');
  assert.equal(formatThemeDisplayLabel('solarized-dark'), 'Solarized Dark');
  assert.equal(formatThemeDisplayLabel('catppuccin_mocha'), 'Catppuccin Mocha');
  assert.equal(formatThemeDisplayLabel(''), 'Dark');
  assert.equal(formatThemeDisplayLabel(null), 'Dark');
});

function createMockClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    contains: (c) => set.has(c),
    toggle: (c, force) => {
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
  };
}

function createMockEmitter() {
  const listeners = new Map();
  return {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emit(type, event = {}) {
      for (const fn of listeners.get(type) || []) fn(event);
    },
  };
}

test('FEAT-056 createSidebarMenuController manages disclosure state, positioning, dismissal, keep-open theme slot, and keyboard navigation', () => {
  const docEmitter = createMockEmitter();
  const winEmitter = createMockEmitter();
  const sidebarEmitter = createMockEmitter();
  const backdropEmitter = createMockEmitter();
  const triggerEmitter = createMockEmitter();
  const popoverEmitter = createMockEmitter();

  const mockDocument = {
    ...docEmitter,
    activeElement: null,
    documentElement: { clientWidth: 1440, clientHeight: 900 },
  };
  const mockWindow = {
    ...winEmitter,
    innerWidth: 1440,
    innerHeight: 900,
  };

  let triggerFocusCount = 0;
  const triggerEl = {
    ...triggerEmitter,
    classList: createMockClassList(),
    attrs: { 'aria-expanded': 'false' },
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    },
    getAttribute(k) {
      return this.attrs[k] ?? null;
    },
    getBoundingClientRect: () => ({ left: 9, right: 47, top: 856, bottom: 888 }),
    contains: (target) => target === triggerEl,
    focus() {
      triggerFocusCount += 1;
      mockDocument.activeElement = triggerEl;
    },
  };

  const makeButton = (id, { hidden = false, disabled = false, keepOpen = false } = {}) => {
    const btn = {
      id,
      disabled,
      classList: createMockClassList(hidden ? ['hidden'] : []),
      dataset: keepOpen ? { keepMenuOpen: 'true' } : {},
      getAttribute(k) {
        if (k === 'data-keep-menu-open') return keepOpen ? 'true' : null;
        return null;
      },
      closest(selector) {
        if (selector === 'button') return btn;
        if (selector === '.hidden') return btn.classList.contains('hidden') ? btn : null;
        if (selector === '[data-keep-menu-open="true"]') return keepOpen ? btn : null;
        return null;
      },
      focus() {
        mockDocument.activeElement = btn;
      },
    };
    return btn;
  };

  const btnModels = makeButton('btnModelSettings');
  const btnTheme = makeButton('btnTheme', { keepOpen: true });
  const btnDisabled = makeButton('btnDisabled', { disabled: true });
  const btnSecurity = makeButton('btnSecuritySettings');
  const btnLogout = makeButton('btnLogout', { hidden: true });
  const allButtons = [btnModels, btnTheme, btnDisabled, btnSecurity, btnLogout];

  const popoverEl = {
    ...popoverEmitter,
    classList: createMockClassList(['hidden']),
    style: {},
    dataset: {},
    attrs: {},
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    },
    getBoundingClientRect: () => ({ width: 236, height: 280 }),
    querySelectorAll: (sel) => (sel === 'button' ? allButtons : []),
    contains: (target) => target === popoverEl || allButtons.includes(target),
  };

  let collapsed = true;
  let sidebarClosedCount = 0;

  const controller = createSidebarMenuController({
    triggerEl,
    popoverEl,
    sidebarEl: sidebarEmitter,
    backdropEl: backdropEmitter,
    isCollapsed: () => collapsed,
    onCloseSidebar: () => {
      sidebarClosedCount += 1;
    },
    documentRef: mockDocument,
    windowRef: mockWindow,
  });
  controller.bindEvents();

  // Click trigger opens popover and places right of 56px collapsed desktop rail
  triggerEl.emit('click', { stopPropagation() {} });
  assert.equal(controller.isOpen(), true);
  assert.equal(popoverEl.classList.contains('hidden'), false);
  assert.equal(triggerEl.getAttribute('aria-expanded'), 'true');
  assert.equal(popoverEl.style.left, '55px');
  assert.equal(popoverEl.style.top, '608px');
  assert.equal(popoverEl.dataset.placement, 'right');

  // ArrowDown / ArrowUp / Home / End skip disabled and hidden buttons
  mockDocument.activeElement = btnModels;
  popoverEl.emit('keydown', { key: 'ArrowDown', preventDefault() {} });
  assert.equal(mockDocument.activeElement, btnTheme);
  popoverEl.emit('keydown', { key: 'ArrowDown', preventDefault() {} });
  assert.equal(mockDocument.activeElement, btnSecurity, 'Disabled button must be skipped');
  popoverEl.emit('keydown', { key: 'ArrowDown', preventDefault() {} });
  assert.equal(mockDocument.activeElement, btnModels, 'Hidden logout button must be skipped and wrap to first');
  popoverEl.emit('keydown', { key: 'End', preventDefault() {} });
  assert.equal(mockDocument.activeElement, btnSecurity);
  popoverEl.emit('keydown', { key: 'Home', preventDefault() {} });
  assert.equal(mockDocument.activeElement, btnModels);

  // Clicking data-keep-menu-open="true" (#btnTheme) keeps popover open
  popoverEl.emit('click', { target: btnTheme });
  assert.equal(controller.isOpen(), true);
  assert.equal(sidebarClosedCount, 0);

  // Escape inside popover closes and returns focus to triggerEl
  let escapedStopped = false;
  popoverEl.emit('keydown', {
    key: 'Escape',
    preventDefault() {},
    stopPropagation() {
      escapedStopped = true;
    },
  });
  assert.equal(escapedStopped, true);
  assert.equal(controller.isOpen(), false);
  assert.equal(triggerEl.getAttribute('aria-expanded'), 'false');
  assert.equal(triggerFocusCount, 1);

  // Tablet width <= 960px with collapsed=true still places upward ('top')
  mockWindow.innerWidth = 820;
  controller.open();
  assert.equal(popoverEl.dataset.placement, 'top');

  // Clicking a normal action button dismisses popover and closes tablet sidebar
  popoverEl.emit('click', { target: btnModels });
  assert.equal(controller.isOpen(), false);
  assert.equal(sidebarClosedCount, 1);

  // Outside click, resize, scroll, and backdrop click all dismiss
  controller.open();
  mockDocument.emit('click', { target: { outside: true } });
  assert.equal(controller.isOpen(), false);

  controller.open();
  mockWindow.emit('resize');
  assert.equal(controller.isOpen(), false);

  controller.open();
  sidebarEmitter.emit('scroll');
  assert.equal(controller.isOpen(), false);

  controller.open();
  backdropEmitter.emit('click');
  assert.equal(controller.isOpen(), false);

  // destroy() removes event listeners
  controller.destroy();
  triggerEl.emit('click', { stopPropagation() {} });
  assert.equal(controller.isOpen(), false);
});

test('FEAT-056 static architecture checks: top-level body mount, z-index 48, ARIA disclosure, theme slots, decoupled logout, and stale CSS removal', () => {
  const indexHtml = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.resolve('public/js/app.js'), 'utf8');
  const navJs = fs.readFileSync(path.resolve('public/js/modules/workspace-nav.js'), 'utf8');
  const menuJs = fs.readFileSync(path.resolve('public/js/modules/sidebar-menu.js'), 'utf8');
  const rawCss = fs.readFileSync(path.resolve('public/styles.css'), 'utf8');
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');

  // Strict CSP: zero inline on* handlers
  assert.equal(/\son[a-z]+\s*=/i.test(indexHtml), false, 'public/index.html must have zero inline on* handlers');
  assert.equal(/\son[a-z]+\s*=/i.test(navJs), false, 'workspace-nav.js must have zero inline on* handlers');
  assert.equal(/<[^>]*\son[a-z]+\s*=\s*['"]/i.test(menuJs), false, 'sidebar-menu.js must have zero inline HTML on* handlers');
  assert.equal(/<[^>]*\son[a-z]+\s*=\s*['"]/i.test(appJs), false, 'app.js must have zero inline HTML on* handlers');

  // Legacy 7-icon dock removed
  assert.equal(indexHtml.includes('sidebar-utility-dock'), false, 'Legacy .sidebar-utility-dock must be removed from index.html');
  assert.equal(indexHtml.includes('dock-icon-btn'), false, 'Legacy .dock-icon-btn must be removed from index.html');
  assert.equal(css.includes('.sidebar-utility-dock'), false, 'Legacy .sidebar-utility-dock CSS must be removed');
  assert.equal(css.includes('.dock-icon-btn'), false, 'Legacy .dock-icon-btn CSS must be removed');

  // Top-level <body> mount of #sidebarMenuPopover strictly outside <aside id="sidebar"> and after .app-shell
  const sidebarOpenMatch = /<aside\b[^>]*\bid="sidebar"[^>]*>/.exec(indexHtml);
  const sidebarOpenIdx = sidebarOpenMatch ? sidebarOpenMatch.index : -1;
  const sidebarCloseIdx = indexHtml.indexOf('</aside>', sidebarOpenIdx);
  const mainCloseIdx = indexHtml.indexOf('</main>', sidebarCloseIdx);
  const appShellCloseIdx = indexHtml.indexOf('</div>', mainCloseIdx);
  const popoverIdx = indexHtml.indexOf('id="sidebarMenuPopover"');
  assert.ok(sidebarOpenIdx > 0 && sidebarCloseIdx > sidebarOpenIdx, 'Expected <aside id="sidebar">');
  assert.ok(appShellCloseIdx > mainCloseIdx && mainCloseIdx > sidebarCloseIdx, 'Expected </main> and closing .app-shell </div>');
  assert.ok(
    popoverIdx > appShellCloseIdx,
    '#sidebarMenuPopover must be mounted at top-level <body> scope after .app-shell (never inside <aside id="sidebar">)'
  );

  // WAI-ARIA disclosure semantics & FEAT-055 inline swatch slots
  assert.match(indexHtml, /id="btnSidebarMenu"[\s\S]*?aria-expanded="false"[\s\S]*?aria-controls="sidebarMenuPopover"/);
  assert.match(indexHtml, /id="sidebarMenuPopover"[\s\S]*?role="region"[\s\S]*?aria-label="Workspace settings and tools"/);
  assert.match(indexHtml, /id="btnTheme"[\s\S]*?data-keep-menu-open="true"/);
  assert.match(indexHtml, /id="btnSheetAgentPrompt"[^>]*>(?:<svg\b[^>]*>[\s\S]*?<\/svg>\s*)Agent Setup<\/button>/);

  const requiredFeat056Ids = [
    'btnSidebarMenu',
    'sidebarMenuPopover',
    'sidebarThemeSlot',
    'sidebarThemeValue',
    'sidebarMenuLogoutDivider',
    'mobileThemeSlot',
    'btnSheetTheme',
    'mobileThemeValue',
    'navRunners',
    'navUsage',
    'runnerActiveBadge',
    'quotaAlertBadge',
    'btnOpenTerminal',
    'btnModelSettings',
    'btnAgentPrompt',
    'btnSheetAgentPrompt',
    'btnRefresh',
    'btnTheme',
    'btnSecuritySettings',
    'btnLogout',
    'projectSheetModal',
    'mobileProjectList',
  ];
  for (const id of requiredFeat056Ids) {
    assert.ok(indexHtml.includes(`id="${id}"`), `public/index.html must include id="${id}"`);
  }

  // CSS layering, collapsed 4-icon footer, and removal of stale #btnTheme 36x36 rule
  const popoverCssBlock = /(?:^|\n)\s*\.sidebar-menu-popover\s*\{([^}]*)\}/.exec(css);
  assert.ok(popoverCssBlock, 'Expected .sidebar-menu-popover CSS rule');
  assert.match(popoverCssBlock[1], /position\s*:\s*fixed\b/);
  assert.match(popoverCssBlock[1], /z-index\s*:\s*48\b/);
  assert.match(css, /\.app-shell\.sidebar-collapsed\s+\.sidebar-footer-bar\s*\{[^}]*flex-direction\s*:\s*column-reverse\b/);
  assert.equal(
    /#btnTheme\s*\{[^}]*width\s*:\s*36px\b/.test(css),
    false,
    'Stale @media (max-width: 768px) #btnTheme { width: 36px; height: 36px; } rule must be removed'
  );

  // app.js wiring: controller import, decoupled performLogout(), boot + toggle syncThemeIndicators(), divider sync
  assert.match(appJs, /import\s*\{\s*createSidebarMenuController\s*\}\s*from\s*'\.\/modules\/sidebar-menu\.js'/);
  assert.match(appJs, /async function performLogout\s*\(/);
  assert.equal(
    appJs.includes("$('btnLogout').click()"),
    false,
    'btnSheetLogout must call performLogout() directly instead of DOM .click() delegation'
  );
  assert.match(appJs, /function syncThemeIndicators\s*\(/);
  assert.match(appJs, /localStorage\.getItem\('handoff_theme'\)[\s\S]{0,160}syncThemeIndicators\(/);
  assert.match(appJs, /\$\('sidebarMenuLogoutDivider'\)\?\.classList\.toggle\('hidden'/);
  assert.match(appJs, /sidebarMenuController\?\.isOpen\?\.\(\)/);
});

test('BUG-025 computeTopbarMoreRollup and resolvePrimaryTabRovingView handle active sub-views, alert rollup, and roving tabindex', () => {
  assert.deepEqual(TOPBAR_MORE_VIEWS, { runners: 'Activity', usage: 'Usage' });
  assert.equal(isTopbarMoreView('runners'), true);
  assert.equal(isTopbarMoreView('usage'), true);
  assert.equal(isTopbarMoreView('inbox'), false);
  assert.equal(isTopbarMoreView(''), false);

  // 1. Primary view active, runners offline, no alerts
  const idle = computeTopbarMoreRollup({
    activeView: 'inbox',
    runnerOnline: 0,
    runnerRestarting: 0,
    activeRunners: 0,
    quotaAlerts: 0,
  });
  assert.equal(idle.isActiveView, false);
  assert.equal(idle.activeViewKey, '');
  assert.equal(idle.triggerLabel, 'More');
  assert.equal(idle.runnerDotState, 'offline');
  assert.equal(idle.showBadge, false);
  assert.equal(idle.badgeVariant, 'none');
  assert.equal(idle.hasAlert, false);
  assert.equal(idle.triggerAriaLabel, 'More views');

  // 2. Activity active, runner online with 2 active sessions
  const activeRunners = computeTopbarMoreRollup({
    activeView: 'runners',
    runnerOnline: 2,
    runnerRestarting: 0,
    activeRunners: 2,
    quotaAlerts: 0,
  });
  assert.equal(activeRunners.isActiveView, true);
  assert.equal(activeRunners.activeViewKey, 'runners');
  assert.equal(activeRunners.triggerLabel, 'Activity');
  assert.equal(activeRunners.runnerDotState, 'online');
  assert.equal(activeRunners.showBadge, true);
  assert.equal(activeRunners.badgeCount, 2);
  assert.equal(activeRunners.badgeVariant, 'accent');
  assert.equal(activeRunners.hasAlert, false);
  assert.equal(activeRunners.triggerAriaLabel, 'More views (Activity active)');

  // 3. Usage active, runner restarting + quota alert -> warn takes priority and counts roll up
  const warnState = computeTopbarMoreRollup({
    activeView: 'usage',
    runnerOnline: 1,
    runnerRestarting: 1,
    activeRunners: 1,
    quotaAlerts: 2,
  });
  assert.equal(warnState.isActiveView, true);
  assert.equal(warnState.activeViewKey, 'usage');
  assert.equal(warnState.triggerLabel, 'Usage');
  assert.equal(warnState.runnerDotState, 'warn');
  assert.equal(warnState.showBadge, true);
  assert.equal(warnState.badgeCount, 3);
  assert.equal(warnState.badgeVariant, 'warn');
  assert.equal(warnState.hasAlert, true);
  assert.equal(warnState.triggerAriaLabel, 'More views (Usage active)');
  assert.match(warnState.triggerTitle, /quota alerts/i);

  // 4. Roving tabindex target preservation when runners/usage is active
  const primaryViews = ['inbox', 'board', 'proposals', 'qa', 'knowledge'];
  assert.equal(
    resolvePrimaryTabRovingView({ activeView: 'qa', primaryViews, lastPrimaryView: 'inbox' }),
    'qa'
  );
  assert.equal(
    resolvePrimaryTabRovingView({ activeView: 'list', primaryViews, lastPrimaryView: 'inbox' }),
    'board'
  );
  assert.equal(
    resolvePrimaryTabRovingView({ activeView: 'runners', primaryViews, lastPrimaryView: 'knowledge' }),
    'knowledge'
  );
  assert.equal(
    resolvePrimaryTabRovingView({ activeView: 'usage', primaryViews, lastPrimaryView: 'list' }),
    'board'
  );
  assert.equal(
    resolvePrimaryTabRovingView({ activeView: 'usage', primaryViews, lastPrimaryView: 'unknown' }),
    'inbox'
  );
});

test('BUG-025 createTopbarMoreMenuController manages WAI-ARIA disclosure, keyboard nav, outside click, resize, active label highlight, and alert rollup', () => {
  const docEmitter = createMockEmitter();
  const winEmitter = createMockEmitter();
  const triggerEmitter = createMockEmitter();
  const menuEmitter = createMockEmitter();

  const mockDocument = {
    ...docEmitter,
    activeElement: null,
  };
  const mockWindow = {
    ...winEmitter,
  };

  let triggerFocusCount = 0;
  const labelEl = { textContent: 'More' };
  const statusDotEl = { classList: createMockClassList(['dot', 'offline', 'topbar-more-dot']) };
  const badgeEl = {
    textContent: '0',
    classList: createMockClassList(['badge', 'badge-accent', 'hidden', 'topbar-more-badge']),
  };

  const triggerEl = {
    ...triggerEmitter,
    classList: createMockClassList(['topbar-more-btn']),
    title: '',
    attrs: { 'aria-expanded': 'false', 'aria-haspopup': 'menu', 'aria-controls': 'topbarMoreMenu' },
    setAttribute(k, v) {
      this.attrs[k] = String(v);
    },
    getAttribute(k) {
      return this.attrs[k] ?? null;
    },
    contains: (target) => target === triggerEl,
    focus() {
      triggerFocusCount += 1;
      mockDocument.activeElement = triggerEl;
    },
  };

  const makeMenuItem = (id, view, { hidden = false, disabled = false } = {}) => {
    const item = {
      id,
      disabled,
      dataset: { view },
      classList: createMockClassList(hidden ? ['hidden'] : []),
      attrs: { role: 'menuitemradio', 'aria-checked': 'false', 'data-view': view },
      setAttribute(k, v) {
        this.attrs[k] = String(v);
      },
      getAttribute(k) {
        return this.attrs[k] ?? null;
      },
      closest(selector) {
        if (selector.includes('menuitemradio') || selector === 'button') return item;
        if (selector === '.hidden') return item.classList.contains('hidden') ? item : null;
        return null;
      },
      focus() {
        mockDocument.activeElement = item;
      },
    };
    return item;
  };

  const navRunners = makeMenuItem('navRunners', 'runners');
  const navDisabled = makeMenuItem('navDisabled', 'disabled', { disabled: true });
  const navUsage = makeMenuItem('navUsage', 'usage');
  const allItems = [navRunners, navDisabled, navUsage];

  const menuEl = {
    ...menuEmitter,
    classList: createMockClassList(['topbar-more-menu', 'hidden']),
    querySelectorAll: () => allItems,
    contains: (target) => target === menuEl || allItems.includes(target),
  };

  const selectedViews = [];
  const controller = createTopbarMoreMenuController({
    triggerEl,
    menuEl,
    labelEl,
    statusDotEl,
    badgeEl,
    onSelectView: (v) => selectedViews.push(v),
    documentRef: mockDocument,
    windowRef: mockWindow,
  });
  controller.bindEvents();

  // 1. Enter on closed trigger opens menu and focuses first enabled item (#navRunners)
  let enterPrevented = false;
  triggerEl.emit('keydown', {
    key: 'Enter',
    preventDefault() {
      enterPrevented = true;
    },
  });
  assert.equal(enterPrevented, true);
  assert.equal(controller.isOpen(), true);
  assert.equal(triggerEl.getAttribute('aria-expanded'), 'true');
  assert.equal(menuEl.classList.contains('hidden'), false);
  assert.equal(mockDocument.activeElement, navRunners);

  // 2. ArrowDown / ArrowUp cycle through enabled items (skipping disabled) and wrap around
  menuEl.emit('keydown', { key: 'ArrowDown', preventDefault() {} });
  assert.equal(mockDocument.activeElement, navUsage);
  menuEl.emit('keydown', { key: 'ArrowDown', preventDefault() {} });
  assert.equal(mockDocument.activeElement, navRunners);
  menuEl.emit('keydown', { key: 'ArrowUp', preventDefault() {} });
  assert.equal(mockDocument.activeElement, navUsage);
  menuEl.emit('keydown', { key: 'Home', preventDefault() {} });
  assert.equal(mockDocument.activeElement, navRunners);
  menuEl.emit('keydown', { key: 'End', preventDefault() {} });
  assert.equal(mockDocument.activeElement, navUsage);

  // 3. Escape inside menu closes and returns focus to #btnTopbarMore
  let escStopped = false;
  menuEl.emit('keydown', {
    key: 'Escape',
    preventDefault() {},
    stopPropagation() {
      escStopped = true;
    },
  });
  assert.equal(escStopped, true);
  assert.equal(controller.isOpen(), false);
  assert.equal(triggerEl.getAttribute('aria-expanded'), 'false');
  assert.equal(mockDocument.activeElement, triggerEl);
  assert.equal(triggerFocusCount, 1);

  // 4. Space on closed trigger opens and focuses first item; ArrowUp opens and focuses last item
  triggerEl.emit('keydown', { key: ' ', preventDefault() {} });
  assert.equal(controller.isOpen(), true);
  assert.equal(mockDocument.activeElement, navRunners);
  controller.close();

  triggerEl.emit('keydown', { key: 'ArrowUp', preventDefault() {} });
  assert.equal(controller.isOpen(), true);
  assert.equal(mockDocument.activeElement, navUsage);

  // 5. Clicking a menu item (or child span inside it) closes menu and selects view
  const childSpan = {
    closest: (sel) => (sel.includes('menuitemradio') ? navUsage : null),
  };
  menuEl.emit('click', { target: childSpan });
  assert.equal(controller.isOpen(), false);
  assert.deepEqual(selectedViews, ['usage']);

  // 6. Outside click and window resize dismiss without stealing focus
  const prevFocusCount = triggerFocusCount;
  triggerEl.emit('click', { stopPropagation() {} });
  assert.equal(controller.isOpen(), true);
  mockDocument.emit('click', { target: { outside: true } });
  assert.equal(controller.isOpen(), false);
  assert.equal(triggerFocusCount, prevFocusCount);

  controller.open();
  mockWindow.emit('resize');
  assert.equal(controller.isOpen(), false);

  // 7. syncState updates active sub-view label highlight, aria-checked, status dot, and badge rollup
  controller.syncState({
    activeView: 'runners',
    runnerOnline: 1,
    runnerRestarting: 0,
    activeRunners: 2,
    quotaAlerts: 0,
  });
  assert.equal(triggerEl.classList.contains('active'), true);
  assert.equal(labelEl.textContent, 'Activity');
  assert.equal(statusDotEl.classList.contains('offline'), false);
  assert.equal(statusDotEl.classList.contains('warn'), false);
  assert.equal(badgeEl.classList.contains('hidden'), false);
  assert.equal(badgeEl.classList.contains('badge-accent'), true);
  assert.equal(badgeEl.textContent, '2');
  assert.equal(navRunners.getAttribute('aria-checked'), 'true');
  assert.equal(navUsage.getAttribute('aria-checked'), 'false');

  controller.syncState({
    activeView: 'usage',
    runnerOnline: 0,
    runnerRestarting: 1,
    activeRunners: 0,
    quotaAlerts: 1,
  });
  assert.equal(triggerEl.classList.contains('active'), true);
  assert.equal(triggerEl.classList.contains('has-alert'), true);
  assert.equal(labelEl.textContent, 'Usage');
  assert.equal(statusDotEl.classList.contains('warn'), true);
  assert.equal(badgeEl.classList.contains('badge-warn'), true);
  assert.equal(badgeEl.textContent, '1');
  assert.equal(navRunners.getAttribute('aria-checked'), 'false');
  assert.equal(navUsage.getAttribute('aria-checked'), 'true');

  controller.syncState({
    activeView: 'knowledge',
    runnerOnline: 0,
    runnerRestarting: 0,
    activeRunners: 0,
    quotaAlerts: 0,
  });
  assert.equal(triggerEl.classList.contains('active'), false);
  assert.equal(labelEl.textContent, 'More');
  assert.equal(statusDotEl.classList.contains('offline'), true);
  assert.equal(badgeEl.classList.contains('hidden'), true);
  assert.equal(navRunners.getAttribute('aria-checked'), 'false');
  assert.equal(navUsage.getAttribute('aria-checked'), 'false');

  // 8. destroy() removes event listeners
  controller.destroy();
  triggerEl.emit('click', { stopPropagation() {} });
  assert.equal(controller.isOpen(), false);
});

test('BUG-025 static checks: 5 primary WAI-ARIA tabs + sibling More dropdown, shrink-safe CSS, <=768px hiding, and roving tabindex wiring', () => {
  const indexHtml = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.resolve('public/js/app.js'), 'utf8');
  const moreJs = fs.readFileSync(path.resolve('public/js/modules/topbar-more-menu.js'), 'utf8');
  const rawCss = fs.readFileSync(path.resolve('public/styles.css'), 'utf8');
  const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, '');

  // Strict CSP: zero inline on* handlers
  assert.equal(/\son[a-z]+\s*=/i.test(indexHtml), false, 'public/index.html must have zero inline on* handlers');
  assert.equal(/<[^>]*\son[a-z]+\s*=\s*['"]/i.test(moreJs), false, 'topbar-more-menu.js must have zero inline HTML on* handlers');

  // #viewTabs contains exactly 5 primary role="tab" buttons
  const viewTabsMatch = /<div[^>]*id="viewTabs"[^>]*>([\s\S]*?)<\/div>/.exec(indexHtml);
  assert.ok(viewTabsMatch, 'Expected #viewTabs container');
  const viewTabsHtml = viewTabsMatch[1];
  const primaryTabIds = [...viewTabsHtml.matchAll(/role="tab"[\s\S]*?id="(nav[A-Za-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(primaryTabIds, ['navInbox', 'navBoard', 'navProposals', 'navQa', 'navKnowledge']);

  // Sibling #btnTopbarMore + #topbarMoreMenu[role="menu"] outside #viewTabs
  assert.match(
    indexHtml,
    /id="btnTopbarMore"[\s\S]*?aria-haspopup="menu"[\s\S]*?aria-expanded="false"[\s\S]*?aria-controls="topbarMoreMenu"/
  );
  const moreMenuMatch = /<div[^>]*id="topbarMoreMenu"[^>]*role="menu"[^>]*>([\s\S]*?)<\/div>/.exec(indexHtml);
  assert.ok(moreMenuMatch, 'Expected #topbarMoreMenu[role="menu"]');
  assert.ok(
    moreMenuMatch.index > viewTabsMatch.index + viewTabsMatch[0].length,
    '#topbarMoreMenu must be placed outside #viewTabs[role="tablist"]'
  );
  const moreMenuHtml = moreMenuMatch[1];
  assert.match(moreMenuHtml, /role="menuitemradio"[\s\S]*?data-view="runners"[\s\S]*?id="navRunners"/);
  assert.match(moreMenuHtml, /role="menuitemradio"[\s\S]*?data-view="usage"[\s\S]*?id="navUsage"/);
  for (const id of ['runnerStatusDot', 'runnerActiveBadge', 'quotaAlertBadge']) {
    assert.ok(moreMenuHtml.includes(`id="${id}"`), `#topbarMoreMenu must preserve id="${id}"`);
  }

  // CSS: .topbar-view-tabs is shrink-safe (min-width: 0, overflow-x: auto, not flex-shrink: 0)
  const viewTabsCss = /(?:^|\n)\s*\.topbar-view-tabs\s*\{([^}]*)\}/.exec(css);
  assert.ok(viewTabsCss, 'Expected .topbar-view-tabs CSS rule');
  assert.match(viewTabsCss[1], /min-width\s*:\s*0\b/);
  assert.match(viewTabsCss[1], /overflow-x\s*:\s*auto\b/);
  assert.equal(/flex-shrink\s*:\s*0\b/.test(viewTabsCss[1]), false, '.topbar-view-tabs must be shrink-safe');

  // CSS: @media (max-width: 768px) hides #btnTopbarMore and #topbarMoreMenu alongside .topbar-view-tabs
  const mediaMatches = [...css.matchAll(/@media\s*\(\s*max-width\s*:\s*768px\s*\)\s*\{/g)];
  let hidesMoreOnMobile = false;
  for (const m of mediaMatches) {
    const openIdx = m.index + m[0].length - 1;
    let depth = 0;
    let closeIdx = -1;
    for (let i = openIdx; i < css.length; i += 1) {
      if (css[i] === '{') depth += 1;
      else if (css[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    }
    const body = css.slice(openIdx + 1, closeIdx);
    if (
      body.includes('.topbar-view-tabs') &&
      body.includes('#btnTopbarMore') &&
      body.includes('#topbarMoreMenu') &&
      /display\s*:\s*none\b/.test(body)
    ) {
      hidesMoreOnMobile = true;
      break;
    }
  }
  assert.equal(hidesMoreOnMobile, true, '@media (max-width: 768px) must hide #btnTopbarMore and #topbarMoreMenu');

  // app.js wiring: imports, Escape handler, popover tracking, and roving tabindex preservation
  assert.match(appJs, /from\s*'\.\/modules\/topbar-more-menu\.js'/);
  assert.match(appJs, /createTopbarMoreMenuController\s*\(/);
  assert.match(appJs, /resolvePrimaryTabRovingView\s*\(/);
  assert.match(appJs, /topbarMoreMenuController\?\.isOpen\?\.\(\)/);
});

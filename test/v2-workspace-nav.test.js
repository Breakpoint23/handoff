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
} from '../public/js/modules/workspace-nav.js';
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
  assert.deepEqual(SCOPED_VIEWS, ['board', 'list', 'inbox', 'proposals']);
  assert.equal(isScopedView('board'), true);
  assert.equal(isScopedView('list'), true);
  assert.equal(isScopedView('inbox'), true);
  assert.equal(isScopedView('proposals'), true);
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
    'navUsage',
    'inboxBadge',
    'proposalsBadge',
    'runnerActiveBadge',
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
  const dockIconIdx = findRuleIndex(/(?:^|\n)\s*\.dock-icon-btn\s*\{/, '.dock-icon-btn');
  const dockIconHoverIdx = findRuleIndex(/(?:^|\n)\s*\.dock-icon-btn:hover\s*\{/, '.dock-icon-btn:hover');
  const topbarFilterIdx = findRuleIndex(/(?:^|\n)\s*\.topbar-filter-btn\s*\{/, '.topbar-filter-btn');
  const topbarFilterHoverIdx = findRuleIndex(/(?:^|\n)\s*\.topbar-filter-btn:hover(?:\s*,|\s*\{)/, '.topbar-filter-btn:hover');

  for (const [label, idx] of [
    ['.sidebar-collapse-btn', sidebarCollapseIdx],
    ['.sidebar-add-project-btn', sidebarAddProjectIdx],
    ['.dock-icon-btn', dockIconIdx],
    ['.topbar-filter-btn', topbarFilterIdx],
  ]) {
    assert.ok(
      iconBtnIdx < idx,
      `Base .icon-btn (offset ${iconBtnIdx}) must precede ${label} (offset ${idx})`
    );
  }
  assert.ok(
    iconBtnHoverIdx < dockIconHoverIdx,
    `Base .icon-btn:hover (offset ${iconBtnHoverIdx}) must precede .dock-icon-btn:hover (offset ${dockIconHoverIdx})`
  );
  assert.ok(
    iconBtnHoverIdx < topbarFilterHoverIdx,
    `Base .icon-btn:hover (offset ${iconBtnHoverIdx}) must precede .topbar-filter-btn:hover (offset ${topbarFilterHoverIdx})`
  );

  // Preserve single-class specificity on .topbar-filter-btn so mobile .mobile-filter-btn still overrides it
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

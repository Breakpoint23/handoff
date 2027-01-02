/**
 * Scope x View Workspace Navigation & Proposal Scoping helpers (FEAT-054):
 * - Pure ESM with zero DOM dependencies so it stays directly unit-testable
 * - Resolves touched project slugs across all 7 VALID_PROPOSAL_MODES
 * - Single-pass O(N) unique All Projects + per-project approval counts
 * - Sidebar rail collapse persistence, active filter summaries, and tab keyboard nav
 */

import { isSystemChannelItem } from '../markdown-core.js';
import {
  classifyInboxItemAttention,
  isProposalLiveBlocker,
  isProposalStale,
} from './approvals.js';
import { isItemLiveSession, sanitizeHexColor } from './minimal-views.js';

export const SCOPED_VIEWS = Object.freeze(['board', 'list', 'inbox', 'proposals', 'qa', 'knowledge']);
export const SIDEBAR_COLLAPSED_STORAGE_KEY = 'handoff:sidebarCollapsed';

export function isScopedView(view) {
  return SCOPED_VIEWS.includes(String(view || ''));
}

function addProjectSlug(set, slug) {
  const clean = String(slug || '').trim();
  if (clean) set.add(clean);
}

function getItemProject(itemMap, itemId) {
  const cleanId = String(itemId || '').trim();
  if (!cleanId || !itemMap) return '';
  const item =
    typeof itemMap.get === 'function' ? itemMap.get(cleanId) : itemMap[cleanId] || null;
  return String(item?.project || '').trim();
}

/**
 * Resolve the set of project slugs touched by a proposal across all 7
 * VALID_PROPOSAL_MODES (create, update, plan, approval, merge, dispatch, note_update).
 */
export function resolveProposalProjects(proposal, itemMap = null) {
  const projects = new Set();
  if (!proposal || typeof proposal !== 'object') return projects;

  const payload = proposal.payload && typeof proposal.payload === 'object' ? proposal.payload : {};
  const mode = String(proposal.mode || '').trim().toLowerCase();

  addProjectSlug(projects, getItemProject(itemMap, proposal.item_id));

  if (mode === 'create') {
    // Match mapProposalRow(): omitted payload.project defaults to 'general'
    addProjectSlug(projects, payload.project || 'general');
  } else if (mode === 'update') {
    // Include target project when proposing a project move
    if (payload.project) {
      addProjectSlug(projects, payload.project);
    }
  } else if (mode === 'dispatch') {
    const targetItemId = payload.target_item_id || payload.targetItemId || '';
    const targetItemProject = getItemProject(itemMap, targetItemId);
    if (targetItemProject) {
      addProjectSlug(projects, targetItemProject);
    } else {
      addProjectSlug(projects, payload.target_project || payload.targetProject);
    }

    if (payload.inter_agent && typeof payload.inter_agent === 'object') {
      const ia = payload.inter_agent;
      const srcItemProject = getItemProject(itemMap, ia.source_item_id || ia.sourceItemId);
      if (srcItemProject) {
        addProjectSlug(projects, srcItemProject);
      } else {
        addProjectSlug(projects, ia.source_project || ia.sourceProject);
      }

      const iaTargetProject = getItemProject(itemMap, ia.target_item_id || ia.targetItemId);
      if (iaTargetProject) {
        addProjectSlug(projects, iaTargetProject);
      } else {
        addProjectSlug(projects, ia.target_project || ia.targetProject);
      }
    }
  } else if (mode === 'merge') {
    if (Array.isArray(payload.batch_items)) {
      for (const batchItemId of payload.batch_items) {
        addProjectSlug(projects, getItemProject(itemMap, batchItemId));
      }
    }
  } else if (mode === 'note_update') {
    if (payload.project) {
      addProjectSlug(projects, payload.project);
    }
    const notePath = String(payload.note_path || payload.notePath || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\.\//, '');
    const pathMatch = notePath.match(/^(?:projects|_agent|_handoff)\/([^/]+)(?:\/|$)/);
    if (pathMatch && pathMatch[1]) {
      addProjectSlug(projects, pathMatch[1]);
    }
    if (projects.size === 0) {
      addProjectSlug(projects, 'general');
    }
  }

  return projects;
}

export function filterProposalsByProject(proposals = [], activeProject = 'all', itemMap = null) {
  if (!Array.isArray(proposals)) return [];
  const scope = String(activeProject || 'all').trim();
  if (!scope || scope === 'all') return proposals.slice();
  return proposals.filter((prop) => prop && resolveProposalProjects(prop, itemMap).has(scope));
}

/**
 * Single O(N) pass computing unique All Projects totals + per-project totals,
 * live blocker counts, and stale counts without double-counting cross-project proposals.
 */
export function computeProjectApprovalCounts(proposals = [], itemMap = null, partitionCtx = {}) {
  const effectiveItemMap = partitionCtx?.itemMap || itemMap || null;
  const ctx = {
    ...partitionCtx,
    itemMap: effectiveItemMap,
  };

  const all = { total: 0, blockers: 0, stale: 0 };
  const byProject = {};

  for (const prop of proposals || []) {
    if (!prop) continue;
    const stale = isProposalStale(prop, ctx);
    const blocker = isProposalLiveBlocker(prop) && !stale;

    all.total += 1;
    if (blocker) all.blockers += 1;
    if (stale) all.stale += 1;

    const touched = resolveProposalProjects(prop, effectiveItemMap);
    for (const slug of touched) {
      if (!byProject[slug]) {
        byProject[slug] = { total: 0, blockers: 0, stale: 0 };
      }
      byProject[slug].total += 1;
      if (blocker) byProject[slug].blockers += 1;
      if (stale) byProject[slug].stale += 1;
    }
  }

  return { all, byProject };
}

export function shouldShowGeneralProject({
  openCount = 0,
  pendingApprovals = 0,
  isActive = false,
} = {}) {
  return Boolean(Number(openCount) > 0 || Number(pendingApprovals) > 0 || isActive);
}

function resolveStorage(storage) {
  if (storage) return storage;
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function readSidebarCollapsedPreference(storage = null) {
  try {
    const store = resolveStorage(storage);
    if (!store || typeof store.getItem !== 'function') return false;
    const val = store.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY);
    return val === '1' || val === 'true';
  } catch {
    return false;
  }
}

export function writeSidebarCollapsedPreference(collapsed, storage = null) {
  try {
    const store = resolveStorage(storage);
    if (!store || typeof store.setItem !== 'function') return false;
    store.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, collapsed ? '1' : '0');
    return true;
  } catch {
    return false;
  }
}

export function summarizeActiveFilters({ q = '', type = 'all', priority = 'all' } = {}) {
  const parts = [];
  const cleanQ = String(q || '').trim();
  const cleanType = String(type || 'all').trim();
  const cleanPriority = String(priority || 'all').trim();

  if (cleanQ) parts.push(`"${cleanQ}"`);
  if (cleanType && cleanType !== 'all') parts.push(cleanType);
  if (cleanPriority && cleanPriority !== 'all') parts.push(cleanPriority);

  return {
    activeCount: parts.length,
    hasActive: parts.length > 0,
    summary: parts.join(' · '),
  };
}

export function resolveNextTabIndex(currentIndex, key, count) {
  const total = Number(count) || 0;
  if (total <= 0) return -1;
  const idx = Number.isInteger(currentIndex) && currentIndex >= 0 && currentIndex < total ? currentIndex : 0;

  if (key === 'ArrowRight') return (idx + 1) % total;
  if (key === 'ArrowLeft') return (idx - 1 + total) % total;
  if (key === 'Home') return 0;
  if (key === 'End') return total - 1;
  return -1;
}

/**
 * Compute fixed-viewport coordinates for #sidebarMenuPopover (FEAT-056).
 * Strictly gates rightward-of-rail placement on `viewportWidth > 960 && Boolean(collapsed)`
 * matching CSS `@media (min-width: 961px)` so tablet (`<= 960px`) drawers always open upward.
 */
export function computeSidebarMenuPosition({
  triggerRect = null,
  menuWidth = 0,
  menuHeight = 0,
  viewportWidth = 0,
  viewportHeight = 0,
  collapsed = false,
  margin = 8,
  gap = 8,
} = {}) {
  const safeMargin = Number.isFinite(Number(margin)) ? Math.max(0, Number(margin)) : 8;
  const safeGap = Number.isFinite(Number(gap)) ? Math.max(0, Number(gap)) : 8;
  const vw = Number.isFinite(Number(viewportWidth)) ? Math.max(0, Number(viewportWidth)) : 0;
  const vh = Number.isFinite(Number(viewportHeight)) ? Math.max(0, Number(viewportHeight)) : 0;
  const mw = Number.isFinite(Number(menuWidth)) ? Math.max(0, Number(menuWidth)) : 0;
  const mh = Number.isFinite(Number(menuHeight)) ? Math.max(0, Number(menuHeight)) : 0;

  const rect = triggerRect && typeof triggerRect === 'object' ? triggerRect : {};
  const triggerLeft = Number.isFinite(Number(rect.left)) ? Number(rect.left) : safeMargin;
  const triggerRight = Number.isFinite(Number(rect.right)) ? Number(rect.right) : triggerLeft;
  const triggerTop = Number.isFinite(Number(rect.top)) ? Number(rect.top) : safeMargin;
  const triggerBottom = Number.isFinite(Number(rect.bottom)) ? Number(rect.bottom) : triggerTop;

  const placeRight = vw > 960 && Boolean(collapsed);
  const rawLeft = placeRight ? triggerRight + safeGap : triggerLeft;
  const rawTop = placeRight ? triggerBottom - mh : triggerTop - mh - safeGap;

  const maxLeft = Math.max(safeMargin, vw - mw - safeMargin);
  const maxTop = Math.max(safeMargin, vh - mh - safeMargin);
  const left = Math.min(Math.max(rawLeft, safeMargin), maxLeft);
  const top = Math.min(Math.max(rawTop, safeMargin), maxTop);

  return {
    left: Math.round(left),
    top: Math.round(top),
    placement: placeRight ? 'right' : 'top',
  };
}

/**
 * Format a persisted theme ID for compact UI indicators (#sidebarThemeValue, #mobileThemeValue).
 */
export function formatThemeDisplayLabel(themeId) {
  const clean = String(themeId || '').trim();
  if (!clean) return 'Dark';
  const lower = clean.toLowerCase();
  if (lower === 'dark') return 'Dark';
  if (lower === 'light') return 'Light';
  const parts = clean.split(/[-_\s]+/).filter(Boolean);
  if (parts.length === 0) return 'Dark';
  return parts
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(' ');
}

/**
 * Canonical project agent item ID matching migration 002_project_agents.sql.
 */
export function canonicalAgentIdForProject(slug) {
  const clean = String(slug || '').trim();
  if (!clean || clean === 'all' || clean === 'general') return 'AGENT-WORKSPACE';
  return `AGENT-${clean.replace(/[^a-zA-Z0-9]+/g, '-').toUpperCase()}`;
}

function defaultActivityTime(item) {
  if (!item) return 0;
  const candidates = [item.last_message?.created_at, item.updated_at, item.created_at]
    .filter(Boolean)
    .map((iso) => Date.parse(iso))
    .filter((ts) => Number.isFinite(ts));
  return candidates.length ? Math.max(...candidates) : 0;
}

function normalizeProposalsByItem(proposalsByItem) {
  if (proposalsByItem instanceof Map) return proposalsByItem;
  if (proposalsByItem && typeof proposalsByItem === 'object') {
    return new Map(Object.entries(proposalsByItem));
  }
  return new Map();
}

/**
 * Build 1-tap horizontal mobile Project Filter Strip items (All Projects + visible repos)
 * in a single O(P + I + A + Pr) pass.
 *
 * Strictly separates live blockers (active_session.status === 'waiting_approval' or
 * non-stale live blocker proposals) from Suggested Changes.
 */
export function buildMobileProjectStripItems({
  projects = [],
  items = [],
  proposals = [],
  agents = [],
  activeProject = 'all',
  itemMap = null,
  partitionCtx = null,
  approvalCounts = null,
} = {}) {
  const activeSlug = String(activeProject || 'all').trim() || 'all';
  const needFallbackItemMap = !approvalCounts && !itemMap && !partitionCtx?.itemMap;
  const fallbackItemMap = needFallbackItemMap ? new Map() : null;

  const openByProject = new Map();
  const liveProjects = new Set();
  const waitingSessionProjects = new Set();
  const agentByProject = new Map();

  let totalOpen = 0;
  let anyLive = false;
  let anyWaitingSession = false;

  for (const item of items || []) {
    if (!item || typeof item !== 'object') continue;
    if (fallbackItemMap && item.id) fallbackItemMap.set(item.id, item);

    const slug = String(item.project || 'general').trim() || 'general';
    if (!isSystemChannelItem(item)) {
      if (item.status !== 'done' && item.status !== 'wont_fix') {
        totalOpen += 1;
        openByProject.set(slug, (openByProject.get(slug) || 0) + 1);
      }
    }
    if (isItemLiveSession(item)) {
      liveProjects.add(slug);
      anyLive = true;
    }
    if (item.active_session?.status === 'waiting_approval') {
      waitingSessionProjects.add(slug);
      anyWaitingSession = true;
    }
  }

  for (const agent of agents || []) {
    if (!agent || typeof agent !== 'object') continue;
    if (fallbackItemMap && agent.id) fallbackItemMap.set(agent.id, agent);

    const slug = String(agent.project || 'general').trim() || 'general';
    if (!agentByProject.has(slug)) agentByProject.set(slug, agent);

    if (isItemLiveSession(agent)) {
      liveProjects.add(slug);
      anyLive = true;
    }
    if (agent.active_session?.status === 'waiting_approval') {
      waitingSessionProjects.add(slug);
      anyWaitingSession = true;
    }
  }

  const effectiveItemMap = partitionCtx?.itemMap || itemMap || fallbackItemMap;
  const counts =
    approvalCounts ||
    computeProjectApprovalCounts(proposals, effectiveItemMap, partitionCtx || {});

  const allTotals = counts.all || { total: 0, blockers: 0, stale: 0 };
  const wsAgent = agentByProject.get('general') || null;

  const entries = [
    {
      slug: 'all',
      name: 'All Projects',
      color: '#6366f1',
      isAll: true,
      active: activeSlug === 'all',
      openCount: totalOpen,
      pendingApprovals: allTotals.total || 0,
      blockerCount: allTotals.blockers || 0,
      hasBlocker: Boolean((allTotals.blockers || 0) > 0 || anyWaitingSession),
      hasLive: Boolean(anyLive),
      agentId: wsAgent?.id || canonicalAgentIdForProject('general'),
    },
  ];

  for (const proj of projects || []) {
    if (!proj || typeof proj !== 'object') continue;
    const slug = String(proj.slug || '').trim();
    if (!slug) continue;

    const openCount = openByProject.get(slug) || 0;
    const projApprovals = counts.byProject?.[slug] || { total: 0, blockers: 0, stale: 0 };
    const isActive = activeSlug === slug;

    if (
      slug === 'general' &&
      !shouldShowGeneralProject({
        openCount,
        pendingApprovals: projApprovals.total || 0,
        isActive,
      })
    ) {
      continue;
    }

    const projAgent = agentByProject.get(slug) || null;
    entries.push({
      slug,
      name: proj.name || slug,
      color: sanitizeHexColor(proj.color),
      isAll: false,
      active: isActive,
      openCount,
      pendingApprovals: projApprovals.total || 0,
      blockerCount: projApprovals.blockers || 0,
      hasBlocker: Boolean((projApprovals.blockers || 0) > 0 || waitingSessionProjects.has(slug)),
      hasLive: liveProjects.has(slug),
      agentId: projAgent?.id || canonicalAgentIdForProject(slug),
    });
  }

  return entries;
}

function buildAgentMeta(slug, projMap, agentByProject, proposalsMap, partitionCtx) {
  const targetSlug = !slug || slug === 'all' ? 'general' : slug;
  const isWorkspace = targetSlug === 'general';
  const proj = projMap.get(targetSlug) || null;
  const record = agentByProject.get(targetSlug) || null;
  const id = record?.id || canonicalAgentIdForProject(targetSlug);
  const title =
    record?.title || (isWorkspace ? 'Workspace Agent' : `${proj?.name || targetSlug} Agent`);
  const attention = record
    ? classifyInboxItemAttention(record, proposalsMap, partitionCtx)
    : 'idle';
  const isWaiting = attention === 'blocker';
  const isLive = Boolean(record && isItemLiveSession(record));

  return {
    id,
    project: targetSlug,
    title,
    isWorkspace,
    isWaiting,
    isLive,
    isBusy: isWaiting || isLive,
    record,
  };
}

/**
 * Group mobile Inbox threads by project, order projects with live blockers or active runs
 * first, attach each project's canonical AGENT-<SLUG> metadata, and resolve the pinned
 * Workspace Agent (All Projects / general) vs Project Agent (single project).
 */
export function groupInboxItemsByProject({
  items = [],
  projects = [],
  agents = [],
  proposalsByItem = new Map(),
  activeProject = 'all',
  partitionCtx = {},
  getActivityTime = defaultActivityTime,
} = {}) {
  const activeSlug = String(activeProject || 'all').trim() || 'all';
  const activityFn = typeof getActivityTime === 'function' ? getActivityTime : defaultActivityTime;
  const proposalsMap = normalizeProposalsByItem(proposalsByItem);

  const projMap = new Map();
  for (const proj of projects || []) {
    if (!proj || typeof proj !== 'object') continue;
    const slug = String(proj.slug || '').trim();
    if (slug) projMap.set(slug, proj);
  }

  const agentByProject = new Map();
  for (const agent of agents || []) {
    if (!agent || typeof agent !== 'object') continue;
    const slug = String(agent.project || 'general').trim() || 'general';
    if (!agentByProject.has(slug)) agentByProject.set(slug, agent);
  }

  const pinnedSlug = activeSlug === 'all' || activeSlug === 'general' ? 'general' : activeSlug;
  const pinnedAgent = buildAgentMeta(pinnedSlug, projMap, agentByProject, proposalsMap, partitionCtx);

  const buckets = new Map();

  for (const item of items || []) {
    if (!item || typeof item !== 'object' || isSystemChannelItem(item)) continue;
    const slug = String(item.project || 'general').trim() || 'general';
    if (activeSlug !== 'all' && slug !== activeSlug) continue;

    if (!buckets.has(slug)) {
      const proj = projMap.get(slug) || null;
      const agent = buildAgentMeta(slug, projMap, agentByProject, proposalsMap, partitionCtx);
      buckets.set(slug, {
        slug,
        name: proj?.name || (slug === 'general' ? 'General' : slug),
        color: sanitizeHexColor(proj?.color),
        agent,
        entries: [],
        blockerCount: 0,
        liveCount: 0,
        latestActivityTime: 0,
      });
    }

    const bucket = buckets.get(slug);
    const attention = classifyInboxItemAttention(item, proposalsMap, partitionCtx);
    const isBlocker = attention === 'blocker';
    const isLive = isItemLiveSession(item);
    const activityTime = Number(activityFn(item) || 0);

    if (isBlocker) bucket.blockerCount += 1;
    if (isLive) bucket.liveCount += 1;
    if (activityTime > bucket.latestActivityTime) bucket.latestActivityTime = activityTime;

    bucket.entries.push({ item, isBlocker, isLive, activityTime });
  }

  const groups = [];
  for (const bucket of buckets.values()) {
    bucket.entries.sort((a, b) => {
      if (a.isBlocker !== b.isBlocker) return a.isBlocker ? -1 : 1;
      if (a.isLive !== b.isLive) return a.isLive ? -1 : 1;
      if (b.activityTime !== a.activityTime) return b.activityTime - a.activityTime;
      return String(a.item.id || '').localeCompare(String(b.item.id || ''));
    });

    groups.push({
      slug: bucket.slug,
      name: bucket.name,
      color: bucket.color,
      agent: bucket.agent,
      items: bucket.entries.map((e) => e.item),
      blockerCount: bucket.blockerCount,
      liveCount: bucket.liveCount,
      hasBlocker: bucket.blockerCount > 0 || bucket.agent.isWaiting,
      hasLive: bucket.liveCount > 0 || bucket.agent.isLive,
      latestActivityTime: bucket.latestActivityTime,
    });
  }

  groups.sort((a, b) => {
    if (a.hasBlocker !== b.hasBlocker) return a.hasBlocker ? -1 : 1;
    if (a.hasLive !== b.hasLive) return a.hasLive ? -1 : 1;
    if (b.latestActivityTime !== a.latestActivityTime) {
      return b.latestActivityTime - a.latestActivityTime;
    }
    return a.name.localeCompare(b.name);
  });

  return {
    activeProject: activeSlug,
    pinnedAgent,
    groups,
  };
}

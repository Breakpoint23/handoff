/**
 * Scope x View Workspace Navigation & Proposal Scoping helpers (FEAT-054):
 * - Pure ESM with zero DOM dependencies so it stays directly unit-testable
 * - Resolves touched project slugs across all 6 VALID_PROPOSAL_MODES
 * - Single-pass O(N) unique All Projects + per-project approval counts
 * - Sidebar rail collapse persistence, active filter summaries, and tab keyboard nav
 */

import { isProposalLiveBlocker, isProposalStale } from './approvals.js';

export const SCOPED_VIEWS = Object.freeze(['board', 'list', 'inbox', 'proposals']);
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
 * Resolve the set of project slugs touched by a proposal across all 6
 * VALID_PROPOSAL_MODES (create, update, plan, approval, merge, dispatch).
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

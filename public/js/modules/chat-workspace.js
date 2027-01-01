/**
 * Chat-First Studio Workspace helpers (FEAT-065):
 * - Pure ESM with zero DOM dependencies so it stays directly unit-testable
 * - Desktop > 960px split-stage predicate aligned with !isCompactWorkbenchViewport()
 * - Project-grouped chat sidebar model (pinned agent, urgency+recency sort, older fold)
 * - Sidebar filter pills (All / Needs You / Live) + search query
 * - Collapse & per-scope last-thread localStorage persistence
 * - Default thread resolution & J/K thread traversal
 * - Strict-CSP HTML renderer (zero inline style= or on*= attributes)
 */

import { isSystemChannelItem } from '../markdown-core.js';
import { classifyInboxItemAttention } from './approvals.js';
import { escapeHtml, getItemLiveMeta, isItemLiveSession } from './minimal-views.js';
import { canonicalAgentIdForProject, shouldShowGeneralProject } from './workspace-nav.js';
import { renderIcon } from './icons.js';

export const SIDEBAR_COLLAPSE_GROUPS_KEY = 'handoff:collapsedProjectGroups';
export const LAST_THREAD_BY_SCOPE_KEY = 'handoff:lastThreadByScope';
export const DEFAULT_VISIBLE_THREADS_PER_PROJECT = 5;

const VALID_SIDEBAR_FILTERS = new Set(['all', 'needs_you', 'live']);
const CLOSED_STATUSES = new Set(['done', 'wont_fix']);

export function isDesktopChatSplit({ view, isCompactViewport } = {}) {
  return String(view || '') === 'inbox' && !Boolean(isCompactViewport);
}

export function normalizeSidebarChatFilter(filter) {
  const clean = String(filter || 'all').trim().toLowerCase();
  return VALID_SIDEBAR_FILTERS.has(clean) ? clean : 'all';
}

function resolveStorage(storage) {
  if (storage) return storage;
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function readCollapsedProjectGroups(storage = null) {
  try {
    const store = resolveStorage(storage);
    if (!store || typeof store.getItem !== 'function') return new Set();
    const raw = store.getItem(SIDEBAR_COLLAPSE_GROUPS_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.map((s) => String(s || '').trim()).filter(Boolean));
  } catch {
    return new Set();
  }
}

export function writeCollapsedProjectGroups(collapsedSet, storage = null) {
  try {
    const store = resolveStorage(storage);
    if (!store || typeof store.setItem !== 'function') return false;
    const list = Array.from(collapsedSet || [])
      .map((s) => String(s || '').trim())
      .filter(Boolean);
    store.setItem(SIDEBAR_COLLAPSE_GROUPS_KEY, JSON.stringify(list));
    return true;
  } catch {
    return false;
  }
}

export function readLastThreadByScope(storage = null) {
  try {
    const store = resolveStorage(storage);
    if (!store || typeof store.getItem !== 'function') return {};
    const raw = store.getItem(LAST_THREAD_BY_SCOPE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const clean = {};
    for (const [scope, id] of Object.entries(parsed)) {
      const k = String(scope || '').trim();
      const v = String(id || '').trim();
      if (k && v) clean[k] = v;
    }
    return clean;
  } catch {
    return {};
  }
}

export function writeLastThreadForScope(scope, itemId, storage = null) {
  const cleanScope = String(scope || 'all').trim() || 'all';
  const cleanId = String(itemId || '').trim();
  const next = readLastThreadByScope(storage);
  if (cleanId) {
    next[cleanScope] = cleanId;
  } else {
    delete next[cleanScope];
  }
  try {
    const store = resolveStorage(storage);
    if (!store || typeof store.setItem !== 'function') return next;
    store.setItem(LAST_THREAD_BY_SCOPE_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota / privacy errors
  }
  return next;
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
 * Map a project hex color to a deterministic semantic CSS tone class (zero inline style=).
 */
export function resolveProjectDotTone(color) {
  const hex = String(color || '').trim().toLowerCase();
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(hex);
  if (!match) return 'accent';
  let full = match[1];
  if (full.length === 3) {
    full = full
      .split('')
      .map((c) => c + c)
      .join('');
  }
  const r = parseInt(full.slice(0, 2), 16) / 255;
  const g = parseInt(full.slice(2, 4), 16) / 255;
  const b = parseInt(full.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  if (delta < 0.08) return 'slate';
  let hue = 0;
  if (max === r) hue = ((g - b) / delta) % 6;
  else if (max === g) hue = (b - r) / delta + 2;
  else hue = (r - g) / delta + 4;
  hue = Math.round(hue * 60);
  if (hue < 0) hue += 360;

  if (hue < 18 || hue >= 330) return 'rose';
  if (hue < 32) return 'orange';
  if (hue < 75) return 'amber';
  if (hue < 162) return 'emerald';
  if (hue < 192) return 'teal';
  if (hue < 228) return 'sky';
  return 'accent';
}

function threadUrgencyTier(thread) {
  if (thread.isBlocker) return 0;
  if (thread.isLive) return 1;
  if (thread.isSuggestion) return 2;
  if (!thread.isClosed) return 3;
  return 4;
}

function matchesSidebarFilter(thread, filter) {
  if (filter === 'needs_you') {
    return Boolean(thread.isBlocker || thread.isSuggestion);
  }
  if (filter === 'live') {
    return Boolean(thread.isLive);
  }
  return true;
}

function matchesSidebarQuery(thread, query, projectName, projectSlug) {
  if (!query) return true;
  const hay = [
    thread.id,
    thread.title,
    projectName,
    projectSlug,
    ...(Array.isArray(thread.labels) ? thread.labels : []),
    thread.preview || '',
  ]
    .join(' ')
    .toLowerCase();
  return hay.includes(query);
}

/**
 * Group workspace chat threads by project for the upgraded single Chat Sidebar.
 */
export function groupSidebarChatsByProject({
  projects = [],
  items = [],
  agents = [],
  proposalsByItem = new Map(),
  approvalCounts = null,
  activeProject = 'all',
  activeItemId = null,
  filter = 'all',
  query = '',
  collapsedProjects = new Set(),
  expandedOlderProjects = new Set(),
  partitionCtx = {},
  getActivityTime = defaultActivityTime,
  visibleLimit = DEFAULT_VISIBLE_THREADS_PER_PROJECT,
  getVpsStatus = null,
} = {}) {
  const normalizedFilter = normalizeSidebarChatFilter(filter);
  const cleanQuery = String(query || '').trim().toLowerCase();
  const propMap = normalizeProposalsByItem(proposalsByItem);
  const collapsedSet = collapsedProjects instanceof Set ? collapsedProjects : new Set(collapsedProjects || []);
  const expandedOlderSet =
    expandedOlderProjects instanceof Set ? expandedOlderProjects : new Set(expandedOlderProjects || []);
  const limit = Number.isFinite(Number(visibleLimit)) && Number(visibleLimit) > 0
    ? Math.floor(Number(visibleLimit))
    : DEFAULT_VISIBLE_THREADS_PER_PROJECT;

  const agentByProject = new Map();
  for (const ag of agents || []) {
    if (!ag || typeof ag !== 'object') continue;
    const slug = String(ag.project || 'general').trim() || 'general';
    if (!agentByProject.has(slug)) agentByProject.set(slug, ag);
  }

  const itemsByProject = new Map();
  const openCountByProject = new Map();
  for (const item of items || []) {
    if (!item || typeof item !== 'object' || isSystemChannelItem(item)) continue;
    const slug = String(item.project || 'general').trim() || 'general';
    if (!itemsByProject.has(slug)) itemsByProject.set(slug, []);
    itemsByProject.get(slug).push(item);
    if (!CLOSED_STATUSES.has(item.status)) {
      openCountByProject.set(slug, (openCountByProject.get(slug) || 0) + 1);
    }
  }

  const counts = { all: 0, needsYou: 0, live: 0 };
  const groups = [];
  const forceExpand = Boolean(cleanQuery || normalizedFilter !== 'all');

  for (const proj of projects || []) {
    if (!proj || typeof proj !== 'object') continue;
    const slug = String(proj.slug || '').trim();
    if (!slug) continue;

    const openCount = openCountByProject.get(slug) || 0;
    const projApprovals = approvalCounts?.byProject?.[slug] || { total: 0, blockers: 0, stale: 0 };
    const isActiveProject = activeProject === slug;

    if (
      slug === 'general' &&
      !shouldShowGeneralProject({
        openCount,
        pendingApprovals: projApprovals.total || 0,
        isActive: isActiveProject,
      })
    ) {
      continue;
    }

    const name = String(proj.name || slug);
    const tone = resolveProjectDotTone(proj.color);
    const vps = typeof getVpsStatus === 'function' ? getVpsStatus(proj) : null;

    // Pinned Project Agent
    const agRecord = agentByProject.get(slug) || null;
    const agentId = agRecord?.id || canonicalAgentIdForProject(slug);
    const agentAttention = agRecord
      ? classifyInboxItemAttention(agRecord, propMap, partitionCtx)
      : 'idle';
    const agentMeta = agRecord ? getItemLiveMeta(agRecord) : { dotClass: 'status-in_progress', pillLabel: '' };
    const agentThread = {
      id: agentId,
      title: agRecord?.title || (slug === 'general' ? 'Workspace Agent' : `${name} Agent`),
      project: slug,
      isAgent: true,
      isClosed: false,
      isBlocker:
        agentAttention === 'blocker' ||
        agRecord?.active_session?.status === 'waiting_approval',
      isSuggestion: agentAttention === 'suggestion',
      isLive: Boolean(agRecord && isItemLiveSession(agRecord)),
      isActive: activeItemId === agentId,
      dotClass: agentMeta.dotClass,
      pillLabel: agentMeta.pillLabel,
      activityTime: agRecord ? Number(getActivityTime(agRecord) || 0) : 0,
      labels: [],
      preview: agRecord?.last_message?.content || '',
      record: agRecord,
    };

    counts.all += 1;
    if (agentThread.isBlocker || agentThread.isSuggestion) counts.needsYou += 1;
    if (agentThread.isLive) counts.live += 1;

    const rawItems = itemsByProject.get(slug) || [];
    const allTicketThreads = rawItems.map((item) => {
      const attention = classifyInboxItemAttention(item, propMap, partitionCtx);
      const meta = getItemLiveMeta(item);
      const isClosed = CLOSED_STATUSES.has(item.status);
      const thread = {
        id: item.id,
        title: item.title || item.id,
        project: slug,
        type: item.type || 'feature',
        status: item.status || 'todo',
        isAgent: false,
        isClosed,
        isBlocker: attention === 'blocker',
        isSuggestion: attention === 'suggestion',
        isLive: isItemLiveSession(item),
        isActive: activeItemId === item.id,
        dotClass: meta.dotClass,
        pillLabel: meta.pillLabel,
        activityTime: Number(getActivityTime(item) || 0),
        labels: Array.isArray(item.labels) ? item.labels : [],
        preview: item.last_message?.content || item.body || '',
        record: item,
      };
      counts.all += 1;
      if (thread.isBlocker || thread.isSuggestion) counts.needsYou += 1;
      if (thread.isLive) counts.live += 1;
      return thread;
    });

    allTicketThreads.sort((a, b) => {
      const tierDiff = threadUrgencyTier(a) - threadUrgencyTier(b);
      if (tierDiff !== 0) return tierDiff;
      return b.activityTime - a.activityTime;
    });

    const agentMatches =
      matchesSidebarFilter(agentThread, normalizedFilter) &&
      matchesSidebarQuery(agentThread, cleanQuery, name, slug);

    const matchingTickets = allTicketThreads.filter(
      (t) =>
        matchesSidebarFilter(t, normalizedFilter) &&
        matchesSidebarQuery(t, cleanQuery, name, slug)
    );

    if (forceExpand && !agentMatches && matchingTickets.length === 0) {
      continue;
    }

    let visibleThreads = [];
    let olderThreads = [];
    let totalOlderCount = 0;
    const olderExpanded = expandedOlderSet.has(slug);

    if (forceExpand) {
      visibleThreads = matchingTickets;
    } else {
      let openShown = 0;
      for (const t of matchingTickets) {
        const pinnedVisible = t.isActive || t.isBlocker || t.isLive;
        if (t.isClosed) {
          if (pinnedVisible) visibleThreads.push(t);
          else olderThreads.push(t);
        } else if (openShown < limit || pinnedVisible) {
          visibleThreads.push(t);
          openShown += 1;
        } else {
          olderThreads.push(t);
        }
      }
      totalOlderCount = olderThreads.length;
      if (olderExpanded && olderThreads.length > 0) {
        visibleThreads = [...visibleThreads, ...olderThreads];
        olderThreads = [];
      }
    }

    const hasBlocker =
      projApprovals.blockers > 0 ||
      agentThread.isBlocker ||
      allTicketThreads.some((t) => t.isBlocker);
    const hasLive = agentThread.isLive || allTicketThreads.some((t) => t.isLive);

    groups.push({
      slug,
      name,
      description: proj.description || '',
      tone,
      vps,
      openCount,
      pendingApprovals: projApprovals.total || 0,
      blockerCount: projApprovals.blockers || 0,
      hasBlocker,
      hasLive,
      isActiveProject,
      collapsed: forceExpand ? false : collapsedSet.has(slug),
      agentThread: agentMatches ? agentThread : null,
      allAgentThread: agentThread,
      allTicketThreads,
      visibleThreads,
      olderThreads,
      hiddenOlderCount: olderThreads.length,
      totalOlderCount,
      olderExpanded: Boolean(olderExpanded && totalOlderCount > 0),
    });
  }

  return {
    filter: normalizedFilter,
    query: String(query || '').trim(),
    activeProject,
    activeItemId,
    counts,
    groups,
  };
}

/**
 * Resolve the best default chat thread for desktop docked Chat view.
 * Priority: valid current active thread -> persisted scope thread ->
 * highest-urgency blocker -> live -> newest open thread -> pinned agent.
 */
export function resolveDefaultChatThread({
  groups = [],
  activeProject = 'all',
  activeItemId = null,
  lastThreadByScope = {},
  agents = [],
} = {}) {
  const scope = String(activeProject || 'all').trim() || 'all';
  const scopedGroups =
    scope === 'all' ? groups : groups.filter((g) => g.slug === scope);

  const wsAgent = (agents || []).find((a) => a && a.project === 'general') || null;
  const wsAgentId = wsAgent?.id || canonicalAgentIdForProject('general');

  const validIds = new Set();
  const candidates = [];
  if (scope === 'all' && wsAgent) {
    validIds.add(wsAgentId);
  }

  for (const g of scopedGroups) {
    const ag = g.allAgentThread || g.agentThread;
    if (ag?.id) {
      validIds.add(ag.id);
      candidates.push(ag);
    }
    const tickets = Array.isArray(g.allTicketThreads)
      ? g.allTicketThreads
      : [...(g.visibleThreads || []), ...(g.olderThreads || [])];
    for (const t of tickets) {
      if (!t?.id) continue;
      validIds.add(t.id);
      candidates.push(t);
    }
  }

  if (activeItemId && validIds.has(activeItemId)) {
    return activeItemId;
  }

  const persistedId = lastThreadByScope && typeof lastThreadByScope === 'object'
    ? String(lastThreadByScope[scope] || '').trim()
    : '';
  if (persistedId && validIds.has(persistedId)) {
    return persistedId;
  }

  const byRecent = (a, b) => (b.activityTime || 0) - (a.activityTime || 0);
  const blockers = candidates.filter((c) => c.isBlocker).sort(byRecent);
  if (blockers.length > 0) return blockers[0].id;

  const live = candidates.filter((c) => c.isLive).sort(byRecent);
  if (live.length > 0) return live[0].id;

  const openTickets = candidates.filter((c) => !c.isAgent && !c.isClosed).sort(byRecent);
  if (openTickets.length > 0) return openTickets[0].id;

  const anyTickets = candidates.filter((c) => !c.isAgent).sort(byRecent);
  if (anyTickets.length > 0) return anyTickets[0].id;

  if (scope !== 'all') {
    const projGroup = scopedGroups[0];
    if (projGroup?.allAgentThread?.id) return projGroup.allAgentThread.id;
    const projAgent = (agents || []).find((a) => a && a.project === scope);
    if (projAgent?.id) return projAgent.id;
    return canonicalAgentIdForProject(scope);
  }

  if (wsAgent?.id) return wsAgent.id;
  if (scopedGroups[0]?.allAgentThread?.id) return scopedGroups[0].allAgentThread.id;
  return null;
}

export function flattenVisibleSidebarThreadIds(groups = [], { includeWorkspaceAgent = false } = {}) {
  const seen = new Set();
  const ids = [];
  const push = (id) => {
    const clean = String(id || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    ids.push(clean);
  };

  if (includeWorkspaceAgent) {
    push(canonicalAgentIdForProject('general'));
  }

  for (const group of groups || []) {
    if (!group || group.collapsed) continue;
    if (group.agentThread?.id) push(group.agentThread.id);
    for (const thread of group.visibleThreads || []) {
      if (thread?.id) push(thread.id);
    }
  }
  return ids;
}

export function resolveAdjacentThreadId(visibleIds = [], activeItemId = null, direction = 'next') {
  if (!Array.isArray(visibleIds) || visibleIds.length === 0) return null;
  const isPrev = direction === 'prev' || direction === -1 || direction === 'k';
  const idx = activeItemId ? visibleIds.indexOf(activeItemId) : -1;
  if (idx < 0) {
    return isPrev ? visibleIds[visibleIds.length - 1] : visibleIds[0];
  }
  const delta = isPrev ? -1 : 1;
  return visibleIds[(idx + delta + visibleIds.length) % visibleIds.length];
}

function renderSidebarThreadRowHtml(thread) {
  const activeClass = thread.isActive ? ' active' : '';
  const stateClass = thread.isBlocker
    ? ' is-waiting'
    : thread.isLive
      ? ' is-live'
      : thread.isClosed
        ? ' is-closed'
        : '';

  if (thread.isAgent) {
    const statusHtml = thread.isBlocker
      ? `<span class="sidebar-thread-pill is-waiting">Approval</span>`
      : thread.isLive
        ? `<span class="sidebar-thread-pill is-live">Live</span>`
        : '';
    return `
      <button
        type="button"
        class="sidebar-thread-row is-agent${activeClass}${stateClass}"
        data-open-chat-thread="${escapeHtml(thread.id)}"
        data-project-slug="${escapeHtml(thread.project)}"
        title="${escapeHtml(thread.title)}"
      >
        <span class="sidebar-thread-agent-icon" aria-hidden="true">${renderIcon('sparkles', { size: 12 })}</span>
        <span class="sidebar-thread-title">${escapeHtml(thread.title)}</span>
        ${statusHtml}
      </button>
    `;
  }

  const badgeHtml = thread.isBlocker
    ? `<span class="sidebar-thread-pill is-waiting">Approval</span>`
    : thread.isLive
      ? `<span class="sidebar-thread-pill is-live">${escapeHtml(thread.pillLabel || 'Live')}</span>`
      : thread.isSuggestion
        ? `<span class="sidebar-thread-pill is-suggestion">Review</span>`
        : '';

  const tip = `${thread.id} · ${thread.title}`;
  return `
    <button
      type="button"
      class="sidebar-thread-row${activeClass}${stateClass}"
      data-open-chat-thread="${escapeHtml(thread.id)}"
      data-project-slug="${escapeHtml(thread.project)}"
      title="${escapeHtml(tip)}"
    >
      <span class="status-dot ${escapeHtml(thread.dotClass)}" aria-hidden="true"></span>
      <span class="sidebar-thread-title">${escapeHtml(thread.title)}</span>
      ${badgeHtml}
    </button>
  `;
}

/**
 * Render the Project-Grouped Chat Sidebar HTML for #projectList (strict CSP: zero inline style= or on*=).
 */
export function renderProjectGroupedSidebarHtml(model) {
  const groups = Array.isArray(model?.groups) ? model.groups : [];
  if (groups.length === 0) {
    const emptyMsg =
      model?.query || (model?.filter && model.filter !== 'all')
        ? 'No matching chats'
        : 'No projects yet';
    return `<div class="sidebar-chats-empty muted small">${escapeHtml(emptyMsg)}</div>`;
  }

  return groups
    .map((g) => {
      const chevronIcon = renderIcon(g.collapsed ? 'chevron-right' : 'chevron-down', { size: 12 });
      const vpsBadge =
        g.vps?.state === 'provisioning'
          ? `<span class="project-vps-indicator is-provisioning" title="${escapeHtml(g.vps.label)}">${renderIcon('clock', { size: 12 })}</span>`
          : g.vps?.state === 'failed'
            ? `<span class="project-vps-indicator is-failed" title="${escapeHtml(`Provision failed: ${g.vps.error}`)}">${renderIcon('alert-triangle', { size: 12 })}</span>`
            : '';
      const blockerDotHtml = g.hasBlocker
        ? `<span class="scope-blocker-dot" title="${escapeHtml(
            `${g.blockerCount || 1} live blocker${(g.blockerCount || 1) === 1 ? '' : 's'}`
          )}" aria-hidden="true"></span>`
        : '';

      const tipParts = [g.description || g.name];
      if (g.slug !== 'general' && g.vps?.label) {
        tipParts.push(g.vps.path ? `${g.vps.label}: ${g.vps.path}` : g.vps.label);
      }
      if (g.pendingApprovals > 0) {
        tipParts.push(
          `${g.pendingApprovals} pending review${g.pendingApprovals === 1 ? '' : 's'}`
        );
      }

      const threadsHtml = g.collapsed
        ? ''
        : `
          <div class="sidebar-group-threads" role="list">
            ${g.agentThread ? renderSidebarThreadRowHtml(g.agentThread) : ''}
            ${g.visibleThreads.map(renderSidebarThreadRowHtml).join('')}
            ${
              g.hiddenOlderCount > 0
                ? `<button type="button" class="sidebar-group-older-btn" data-toggle-older-chats="${escapeHtml(g.slug)}">Show ${g.hiddenOlderCount} older</button>`
                : g.olderExpanded
                  ? `<button type="button" class="sidebar-group-older-btn is-expanded" data-toggle-older-chats="${escapeHtml(g.slug)}">Hide older</button>`
                  : ''
            }
          </div>
        `;

      return `
        <section class="sidebar-project-group${g.collapsed ? ' is-collapsed' : ''}${g.isActiveProject ? ' is-active-scope' : ''}" data-project-group="${escapeHtml(g.slug)}">
          <div class="project-item sidebar-group-header${g.isActiveProject ? ' active' : ''}" data-project="${escapeHtml(g.slug)}" role="button" tabindex="0" title="${escapeHtml(tipParts.join(' · '))}">
            <button
              type="button"
              class="sidebar-group-chevron"
              data-toggle-project-group="${escapeHtml(g.slug)}"
              aria-expanded="${g.collapsed ? 'false' : 'true'}"
              aria-label="${g.collapsed ? 'Expand' : 'Collapse'} ${escapeHtml(g.name)} chats"
              title="${g.collapsed ? 'Expand' : 'Collapse'} ${escapeHtml(g.name)}"
            >${chevronIcon}</button>
            <span class="project-dot is-tone-${escapeHtml(g.tone)}" aria-hidden="true"></span>
            <span class="project-name">${escapeHtml(g.name)}</span>
            ${vpsBadge}
            ${blockerDotHtml}
            <span class="project-count">${g.openCount}</span>
            <span class="sidebar-group-actions">
              <button
                type="button"
                class="sidebar-group-action-btn"
                data-project-tasks="${escapeHtml(g.slug)}"
                title="Open ${escapeHtml(g.name)} Tasks board"
                aria-label="Open ${escapeHtml(g.name)} Tasks board"
              >${renderIcon('layout-grid', { size: 12 })}</button>
              <button
                type="button"
                class="sidebar-group-action-btn"
                data-project-new-item="${escapeHtml(g.slug)}"
                title="New item in ${escapeHtml(g.name)}"
                aria-label="New item in ${escapeHtml(g.name)}"
              >${renderIcon('plus', { size: 12 })}</button>
              <button
                type="button"
                class="sidebar-group-action-btn project-edit-btn"
                data-edit-project="${escapeHtml(g.slug)}"
                title="Edit ${escapeHtml(g.name)}"
                aria-label="Edit ${escapeHtml(g.name)}"
              >${renderIcon('pencil', { size: 12 })}</button>
            </span>
          </div>
          ${threadsHtml}
        </section>
      `;
    })
    .join('');
}

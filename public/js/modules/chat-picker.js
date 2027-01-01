/**
 * Reusable Project-Grouped Fuzzy Chat Picker (FEAT-066):
 * - Powers the Cmd/Ctrl+K Quick Chat Switcher (Part 2) and Pane 2 inline picker (Part 3)
 * - O(n) fuzzy matcher with zero backtracking regex or O(n^2) DP
 * - Groups Workspace Agent, Project Agents, live blockers, running sessions, and tickets by project
 * - Strict CSP (zero inline style= or on*= attributes)
 */

import { isSystemChannelItem } from '../markdown-core.js';
import { classifyInboxItemAttention } from './approvals.js';
import { resolveProjectDotTone } from './chat-workspace.js';
import { escapeHtml, getItemLiveMeta, isItemLiveSession } from './minimal-views.js';
import { canonicalAgentIdForProject } from './workspace-nav.js';
import { renderIcon } from './icons.js';

const CLOSED_STATUSES = new Set(['done', 'wont_fix']);
const WORD_BOUNDARY_CHARS = new Set([' ', '-', '_', '/', ':', '.', '#']);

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
 * O(n) fuzzy match scorer (exact -> prefix -> word-start -> substring -> ordered subsequence).
 * Returns 0 when query does not match text, or a positive relevance score.
 */
export function fuzzyMatchScore(query, text) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return 1;
  const t = String(text || '').trim().toLowerCase();
  if (!t || q.length > t.length) return 0;

  if (t === q) return 1000;
  if (t.startsWith(q)) return 820 - Math.min(200, t.length - q.length);

  const subIdx = t.indexOf(q);
  if (subIdx > 0) {
    const isBoundary = WORD_BOUNDARY_CHARS.has(t[subIdx - 1]);
    return (isBoundary ? 680 : 520) - Math.min(180, subIdx);
  }

  // Single-pass O(n) ordered subsequence scan
  let qi = 0;
  let score = 120;
  let consecutive = 0;
  let lastMatchIdx = -2;

  for (let ti = 0; ti < t.length && qi < q.length; ti += 1) {
    if (t[ti] === q[qi]) {
      if (ti === lastMatchIdx + 1) {
        consecutive += 1;
        score += 18 + Math.min(20, consecutive * 4);
      } else {
        consecutive = 0;
        if (ti === 0 || WORD_BOUNDARY_CHARS.has(t[ti - 1])) {
          score += 24;
        } else if (lastMatchIdx >= 0) {
          score -= Math.min(12, ti - lastMatchIdx - 1);
        }
      }
      lastMatchIdx = ti;
      qi += 1;
    }
  }

  if (qi < q.length) return 0;
  return Math.max(10, score - Math.min(60, t.length - q.length));
}

function entryUrgencyTier(entry) {
  if (entry.isBlocker) return 0;
  if (entry.isLive) return 1;
  if (entry.isSuggestion) return 2;
  if (entry.isAgent) return 3;
  if (!entry.isClosed) return 4;
  return 5;
}

/**
 * Build searchable chat entries across Workspace Agent, Project Agents, and tickets.
 */
export function buildChatPickerEntries({
  projects = [],
  items = [],
  agents = [],
  proposalsByItem = new Map(),
  partitionCtx = {},
  getActivityTime = defaultActivityTime,
  activeItemId = null,
  disabledItemIds = null,
  disabledLabel = 'Open in Pane 1',
  secondaryItemId = null,
} = {}) {
  const propMap = normalizeProposalsByItem(proposalsByItem);
  const disabledSet = new Set();
  if (disabledItemIds instanceof Set || Array.isArray(disabledItemIds)) {
    for (const rawId of disabledItemIds) {
      const clean = String(rawId || '').trim().toUpperCase();
      if (clean) disabledSet.add(clean);
    }
  }
  const cleanDisabledLabel = String(disabledLabel || 'Open in Pane 1').trim() || 'Open in Pane 1';
  const secondaryKey = secondaryItemId ? String(secondaryItemId).trim().toUpperCase() : '';
  const projBySlug = new Map();
  const projectOrder = new Map();
  let orderIdx = 0;
  for (const proj of projects || []) {
    if (!proj || typeof proj !== 'object') continue;
    const slug = String(proj.slug || '').trim();
    if (!slug) continue;
    projBySlug.set(slug, proj);
    projectOrder.set(slug, orderIdx++);
  }

  const agentByProject = new Map();
  for (const ag of agents || []) {
    if (!ag || typeof ag !== 'object') continue;
    const slug = String(ag.project || 'general').trim() || 'general';
    if (!agentByProject.has(slug)) agentByProject.set(slug, ag);
  }

  const entries = [];
  const seenIds = new Set();

  const pushEntry = (entry) => {
    if (!entry?.id || seenIds.has(entry.id)) return;
    seenIds.add(entry.id);
    const upperId = String(entry.id).trim().toUpperCase();
    const isDisabled = disabledSet.has(upperId);
    entries.push({
      ...entry,
      isDisabled,
      disabledLabel: isDisabled ? cleanDisabledLabel : '',
      isSecondaryActive: Boolean(secondaryKey && upperId === secondaryKey),
    });
  };

  // 1. Workspace Agent
  const wsAgent = agentByProject.get('general') || null;
  const wsId = wsAgent?.id || canonicalAgentIdForProject('general');
  const wsAttention = wsAgent
    ? classifyInboxItemAttention(wsAgent, propMap, partitionCtx)
    : 'idle';
  const wsMeta = wsAgent
    ? getItemLiveMeta(wsAgent)
    : { dotClass: 'status-in_progress', pillLabel: '' };
  pushEntry({
    id: wsId,
    title: wsAgent?.title || 'Workspace Agent',
    projectSlug: 'general',
    projectName: 'Workspace',
    projectOrder: -1,
    tone: 'accent',
    isAgent: true,
    isWorkspaceAgent: true,
    isClosed: false,
    isBlocker:
      wsAttention === 'blocker' || wsAgent?.active_session?.status === 'waiting_approval',
    isSuggestion: wsAttention === 'suggestion',
    isLive: Boolean(wsAgent && isItemLiveSession(wsAgent)),
    isActive: Boolean(activeItemId && activeItemId === wsId),
    dotClass: wsMeta.dotClass,
    pillLabel: wsMeta.pillLabel,
    activityTime: wsAgent ? Number(getActivityTime(wsAgent) || 0) : 0,
    labels: ['workspace', 'agent', 'global'],
    preview: wsAgent?.last_message?.content || 'Cross-project briefings & triage',
  });

  // 2. Project Agents
  for (const proj of projects || []) {
    if (!proj || typeof proj !== 'object') continue;
    const slug = String(proj.slug || '').trim();
    if (!slug || slug === 'general') continue;
    const name = String(proj.name || slug);
    const tone = resolveProjectDotTone(proj.color);
    const ag = agentByProject.get(slug) || null;
    const agId = ag?.id || canonicalAgentIdForProject(slug);
    const attention = ag ? classifyInboxItemAttention(ag, propMap, partitionCtx) : 'idle';
    const meta = ag ? getItemLiveMeta(ag) : { dotClass: 'status-in_progress', pillLabel: '' };

    pushEntry({
      id: agId,
      title: ag?.title || `${name} Agent`,
      projectSlug: slug,
      projectName: name,
      projectOrder: projectOrder.get(slug) ?? 999,
      tone,
      isAgent: true,
      isWorkspaceAgent: false,
      isClosed: false,
      isBlocker:
        attention === 'blocker' || ag?.active_session?.status === 'waiting_approval',
      isSuggestion: attention === 'suggestion',
      isLive: Boolean(ag && isItemLiveSession(ag)),
      isActive: Boolean(activeItemId && activeItemId === agId),
      dotClass: meta.dotClass,
      pillLabel: meta.pillLabel,
      activityTime: ag ? Number(getActivityTime(ag) || 0) : 0,
      labels: ['agent', slug],
      preview: ag?.last_message?.content || '',
    });
  }

  // 3. Ticket Chats
  for (const item of items || []) {
    if (!item || typeof item !== 'object' || isSystemChannelItem(item)) continue;
    const slug = String(item.project || 'general').trim() || 'general';
    const proj = projBySlug.get(slug);
    const name = slug === 'general' ? 'Workspace' : String(proj?.name || slug);
    const tone = slug === 'general' ? 'accent' : resolveProjectDotTone(proj?.color);
    const attention = classifyInboxItemAttention(item, propMap, partitionCtx);
    const meta = getItemLiveMeta(item);

    pushEntry({
      id: item.id,
      title: item.title || item.id,
      projectSlug: slug,
      projectName: name,
      projectOrder: slug === 'general' ? -1 : (projectOrder.get(slug) ?? 999),
      tone,
      type: item.type || 'feature',
      status: item.status || 'todo',
      isAgent: false,
      isWorkspaceAgent: false,
      isClosed: CLOSED_STATUSES.has(item.status),
      isBlocker: attention === 'blocker',
      isSuggestion: attention === 'suggestion',
      isLive: isItemLiveSession(item),
      isActive: Boolean(activeItemId && activeItemId === item.id),
      dotClass: meta.dotClass,
      pillLabel: meta.pillLabel,
      activityTime: Number(getActivityTime(item) || 0),
      labels: Array.isArray(item.labels) ? item.labels : [],
      preview: item.last_message?.content || '',
    });
  }

  return entries;
}

function scoreEntryForTokens(entry, tokens) {
  if (tokens.length === 0) return 1;
  const labelText = Array.isArray(entry.labels) ? entry.labels.join(' ') : '';
  let total = 0;

  for (const token of tokens) {
    const idScore = fuzzyMatchScore(token, entry.id) * 1.25;
    const titleScore = fuzzyMatchScore(token, entry.title) * 1.2;
    const projNameScore = fuzzyMatchScore(token, entry.projectName) * 0.9;
    const projSlugScore = fuzzyMatchScore(token, entry.projectSlug) * 0.85;
    const labelScore = fuzzyMatchScore(token, labelText) * 0.75;
    const previewScore = fuzzyMatchScore(token, entry.preview) * 0.35;

    const best = Math.max(
      idScore,
      titleScore,
      projNameScore,
      projSlugScore,
      labelScore,
      previewScore
    );
    if (best <= 0) return 0;
    total += best;
  }

  return Math.round(total);
}

/**
 * Filter, rank, and group chat picker entries by project.
 */
export function filterAndGroupChatPickerEntries(
  entries = [],
  { query = '', activeProject = 'all' } = {}
) {
  const cleanQuery = String(query || '').trim().toLowerCase();
  const tokens = cleanQuery ? cleanQuery.split(/\s+/).filter(Boolean) : [];
  const hasQuery = tokens.length > 0;

  const matched = [];
  for (const entry of entries || []) {
    if (!entry?.id) continue;
    const score = hasQuery ? scoreEntryForTokens(entry, tokens) : 1;
    if (score <= 0) continue;
    matched.push({
      ...entry,
      matchScore: score,
    });
  }

  const groupMap = new Map();
  for (const entry of matched) {
    const slug = entry.projectSlug || 'general';
    if (!groupMap.has(slug)) {
      groupMap.set(slug, {
        slug,
        name: entry.projectName || (slug === 'general' ? 'Workspace' : slug),
        tone: entry.tone || 'accent',
        projectOrder: entry.projectOrder ?? 999,
        topScore: entry.matchScore,
        hasBlocker: false,
        hasLive: false,
        entries: [],
      });
    }
    const group = groupMap.get(slug);
    group.entries.push(entry);
    if (entry.matchScore > group.topScore) group.topScore = entry.matchScore;
    if (entry.isBlocker) group.hasBlocker = true;
    if (entry.isLive) group.hasLive = true;
  }

  const groups = Array.from(groupMap.values());
  for (const group of groups) {
    group.entries.sort((a, b) => {
      if (hasQuery && b.matchScore !== a.matchScore) {
        return b.matchScore - a.matchScore;
      }
      const tierDiff = entryUrgencyTier(a) - entryUrgencyTier(b);
      if (tierDiff !== 0) return tierDiff;
      return (b.activityTime || 0) - (a.activityTime || 0);
    });
  }

  groups.sort((a, b) => {
    if (hasQuery && b.topScore !== a.topScore) {
      return b.topScore - a.topScore;
    }
    if (!hasQuery) {
      const aWs = a.slug === 'general' ? 0 : 1;
      const bWs = b.slug === 'general' ? 0 : 1;
      if (aWs !== bWs) return aWs - bWs;

      if (activeProject && activeProject !== 'all') {
        const aScope = a.slug === activeProject ? 0 : 1;
        const bScope = b.slug === activeProject ? 0 : 1;
        if (aScope !== bScope) return aScope - bScope;
      }

      if (a.hasBlocker !== b.hasBlocker) return a.hasBlocker ? -1 : 1;
      if (a.hasLive !== b.hasLive) return a.hasLive ? -1 : 1;
    }
    if (a.projectOrder !== b.projectOrder) return a.projectOrder - b.projectOrder;
    return a.name.localeCompare(b.name);
  });

  const flatEntries = [];
  for (const group of groups) {
    for (const entry of group.entries) {
      flatEntries.push(entry);
    }
  }

  return {
    groups,
    flatEntries,
    totalCount: flatEntries.length,
  };
}

/**
 * Bounded O(n) helper to find the first non-disabled entry index starting at `startIndex`
 * moving in direction `step` (+1 or -1). Returns -1 when empty or all entries are disabled.
 */
export function findSelectableIndex(flatEntries = [], startIndex = 0, step = 1) {
  if (!Array.isArray(flatEntries) || flatEntries.length === 0) return -1;
  const len = flatEntries.length;
  const dir = Number(step) < 0 ? -1 : 1;
  const rawStart = Number.isInteger(Number(startIndex)) ? Number(startIndex) : 0;
  const base = ((rawStart % len) + len) % len;
  for (let offset = 0; offset < len; offset += 1) {
    const idx = (((base + offset * dir) % len) + len) % len;
    if (!flatEntries[idx]?.isDisabled) {
      return idx;
    }
  }
  return -1;
}

function renderPickerOptionBadgeHtml(entry) {
  if (entry.isDisabled) {
    return `<span class="chat-picker-pill is-pane-locked">${escapeHtml(entry.disabledLabel || 'Open in Pane 1')}</span>`;
  }
  if (entry.isBlocker) {
    return `<span class="chat-picker-pill is-waiting">${renderIcon('hand', { size: 11 })} Approval</span>`;
  }
  if (entry.isLive) {
    return `<span class="chat-picker-pill is-live">${renderIcon('zap', { size: 11 })} ${escapeHtml(entry.pillLabel || 'Live')}</span>`;
  }
  if (entry.isSuggestion) {
    return `<span class="chat-picker-pill is-suggestion">Review</span>`;
  }
  if (entry.isSecondaryActive) {
    return `<span class="chat-picker-pill is-current">Pane 2</span>`;
  }
  if (entry.isActive) {
    return `<span class="chat-picker-pill is-current">Current</span>`;
  }
  return '';
}

/**
 * Render project-grouped listbox HTML for the Chat Picker (strict CSP: zero inline style=/on*=).
 */
export function renderChatPickerListHtml({
  groups = [],
  flatEntries = [],
  selectedIndex = 0,
  query = '',
} = {}) {
  if (!Array.isArray(flatEntries) || flatEntries.length === 0) {
    const cleanQuery = String(query || '').trim();
    const msg = cleanQuery
      ? `No chats matching "${cleanQuery}"`
      : 'No conversations available yet';
    return `<div class="chat-picker-empty muted small">${escapeHtml(msg)}</div>`;
  }

  const rawSelected = Number(selectedIndex);
  const validSelectedIndex =
    Number.isInteger(rawSelected) &&
    rawSelected >= 0 &&
    rawSelected < flatEntries.length &&
    !flatEntries[rawSelected]?.isDisabled
      ? rawSelected
      : -1;
  let flatIdx = 0;

  return groups
    .map((group) => {
      const optionsHtml = (group.entries || [])
        .map((entry) => {
          const idx = flatIdx++;
          const isDisabled = Boolean(entry.isDisabled);
          const isSelected = !isDisabled && idx === validSelectedIndex;
          const rowClasses = [
            'chat-picker-option',
            isSelected ? 'is-selected' : '',
            isDisabled ? 'is-disabled' : '',
            entry.isAgent ? 'is-agent' : '',
            entry.isActive ? 'is-active-thread' : '',
            entry.isBlocker ? 'is-waiting' : entry.isLive ? 'is-live' : '',
            entry.isClosed ? 'is-closed' : '',
          ]
            .filter(Boolean)
            .join(' ');

          const leadingHtml = entry.isAgent
            ? `<span class="chat-picker-agent-icon" aria-hidden="true">${renderIcon('sparkles', { size: 13 })}</span>`
            : `<span class="status-dot ${escapeHtml(entry.dotClass || 'status-todo')}" aria-hidden="true"></span>`;

          const idChipHtml = entry.isAgent
            ? ''
            : `<span class="chat-picker-item-id">${escapeHtml(entry.id)}</span>`;

          const badgeHtml = renderPickerOptionBadgeHtml(entry);
          const disabledAttrs = isDisabled ? ' disabled aria-disabled="true"' : '';

          return `
            <button
              type="button"
              role="option"
              class="${escapeHtml(rowClasses)}"
              aria-selected="${isSelected ? 'true' : 'false'}"
              data-picker-select-thread="${escapeHtml(entry.id)}"
              data-picker-project="${escapeHtml(entry.projectSlug)}"
              data-picker-index="${idx}"${disabledAttrs}
            >
              ${leadingHtml}
              ${idChipHtml}
              <span class="chat-picker-option-title">${escapeHtml(entry.title)}</span>
              ${badgeHtml}
            </button>
          `;
        })
        .join('');

      return `
        <div class="chat-picker-group" role="group" aria-label="${escapeHtml(group.name)}">
          <div class="chat-picker-group-label">
            <span class="project-dot is-tone-${escapeHtml(group.tone || 'accent')}" aria-hidden="true"></span>
            <span>${escapeHtml(group.name)}</span>
          </div>
          ${optionsHtml}
        </div>
      `;
    })
    .join('');
}

/**
 * Interactive controller binding an input + listbox container to the fuzzy Chat Picker.
 */
export function createChatPickerController({
  inputEl,
  listEl,
  getData,
  onSelect,
  onClose,
} = {}) {
  let query = '';
  let selectedIndex = 0;
  let lastResult = { groups: [], flatEntries: [], totalCount: 0 };
  let bound = false;

  const render = () => {
    const data = typeof getData === 'function' ? getData() || {} : {};
    const entries = buildChatPickerEntries(data);
    lastResult = filterAndGroupChatPickerEntries(entries, {
      query,
      activeProject: data.activeProject || 'all',
    });
    if (lastResult.flatEntries.length === 0) {
      selectedIndex = -1;
    } else if (
      selectedIndex < 0 ||
      selectedIndex >= lastResult.flatEntries.length ||
      lastResult.flatEntries[selectedIndex]?.isDisabled
    ) {
      const start = selectedIndex >= 0 && selectedIndex < lastResult.flatEntries.length
        ? selectedIndex
        : 0;
      selectedIndex = findSelectableIndex(lastResult.flatEntries, start, 1);
    }
    if (listEl) {
      listEl.innerHTML = renderChatPickerListHtml({
        groups: lastResult.groups,
        flatEntries: lastResult.flatEntries,
        selectedIndex,
        query,
      });
      const activeOption = listEl.querySelector?.('.chat-picker-option.is-selected');
      activeOption?.scrollIntoView?.({ block: 'nearest' });
    }
    return lastResult;
  };

  const selectEntryAt = (idx) => {
    if (!Number.isInteger(idx) || idx < 0) return false;
    const entry = lastResult.flatEntries[idx];
    if (!entry || entry.isDisabled) return false;
    onSelect?.(entry);
    return true;
  };

  const handleInput = (e) => {
    query = String(e?.target?.value ?? '');
    selectedIndex = 0;
    render();
  };

  const handleKeydown = (e) => {
    if (!e) return;
    if (e.key === 'Escape') {
      e.preventDefault?.();
      e.stopPropagation?.();
      onClose?.();
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault?.();
      if (lastResult.flatEntries.length > 0) {
        const nextStart =
          selectedIndex < 0 ? 0 : (selectedIndex + 1) % lastResult.flatEntries.length;
        selectedIndex = findSelectableIndex(lastResult.flatEntries, nextStart, 1);
        render();
      }
      return;
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault?.();
      if (lastResult.flatEntries.length > 0) {
        const nextStart =
          selectedIndex < 0
            ? lastResult.flatEntries.length - 1
            : (selectedIndex - 1 + lastResult.flatEntries.length) %
              lastResult.flatEntries.length;
        selectedIndex = findSelectableIndex(lastResult.flatEntries, nextStart, -1);
        render();
      }
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault?.();
      selectEntryAt(selectedIndex);
    }
  };

  const handleListClick = (e) => {
    const btn = e?.target?.closest?.('[data-picker-select-thread]');
    if (!btn) return;
    if (btn.disabled || btn.getAttribute?.('aria-disabled') === 'true') return;
    const idx = Number(btn.dataset?.pickerIndex);
    if (Number.isInteger(idx) && lastResult.flatEntries[idx]) {
      selectEntryAt(idx);
      return;
    }
    const id = btn.dataset?.pickerSelectThread || '';
    const found = lastResult.flatEntries.find((entry) => entry.id === id);
    if (found && !found.isDisabled) onSelect?.(found);
  };

  const bindEvents = () => {
    if (bound) return;
    bound = true;
    inputEl?.addEventListener?.('input', handleInput);
    inputEl?.addEventListener?.('keydown', handleKeydown);
    listEl?.addEventListener?.('click', handleListClick);
  };

  const open = ({ initialQuery = '' } = {}) => {
    bindEvents();
    query = String(initialQuery || '');
    selectedIndex = 0;
    if (inputEl) {
      inputEl.value = query;
    }
    render();
    inputEl?.focus?.();
    inputEl?.select?.();
  };

  const reset = () => {
    query = '';
    selectedIndex = 0;
    if (inputEl) inputEl.value = '';
  };

  return {
    bindEvents,
    open,
    reset,
    render,
    getState: () => ({ query, selectedIndex, totalCount: lastResult.totalCount }),
  };
}

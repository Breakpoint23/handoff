/**
 * Minimal Chat Workbench & Collapsible Inspector Helpers (FEAT-025).
 * Pure ESM helpers for drawer header summary, inspector toggle persistence,
 * unified mode popover, harness/model pill formatting, and keyboard shortcuts.
 */

import { renderIcon } from './icons.js';
import { renderWorktreeSessionBadgeHtml } from './worktree-ui.js';

export const INSPECTOR_STORAGE_KEY = 'handoff_drawer_inspector_open';
export const CHAT_TRACE_MODE_STORAGE_KEY = 'handoff_chat_trace_mode';
export const DEFAULT_CHAT_TRACE_MODE = 'clean';

const STATUS_LABELS = {
  backlog: 'Backlog',
  todo: 'Todo',
  in_progress: 'In Progress',
  done: 'Done',
  wont_fix: "Won't Fix",
};

export const DEFAULT_TICKET_CHAT_ACTION = 'orchestrate';
export const DEFAULT_AGENT_CHAT_ACTION = 'message';

export function getDefaultChatAction(isAgent = false) {
  return isAgent ? DEFAULT_AGENT_CHAT_ACTION : DEFAULT_TICKET_CHAT_ACTION;
}

const TICKET_CHAT_MODES = [
  {
    action: 'orchestrate',
    icon: '⚡',
    iconName: 'zap',
    label: 'Run Pipeline',
    short: 'Run Pipeline',
    description: 'Plan → Implement → Code Review → PR & Merge Gate (default)',
    accentClass: 'chat-mode-option-orchestrate',
  },
  {
    action: 'plan',
    icon: '📋',
    iconName: 'clipboard-list',
    label: 'Plan First',
    short: 'Plan First',
    description: 'Explore & propose a reviewed plan before running the pipeline',
  },
  {
    action: 'work',
    icon: '▶',
    iconName: 'play',
    label: 'Quick Work',
    short: 'Quick Work',
    description: 'Implement + Independent Code Review on local branch (manual push/PR)',
  },
  {
    action: 'message',
    icon: '✉',
    iconName: 'mail',
    label: 'Chat',
    short: 'Chat',
    description: 'Follow-up message in linked thread',
  },
  {
    action: 'merge',
    icon: '✓',
    iconName: 'check',
    label: 'Merge (Manual)',
    short: 'Merge',
    description: 'Manual fallback — normally driven by Merge Approval card',
    secondary: true,
  },
];

const AGENT_CHAT_MODES = [
  {
    action: 'message',
    icon: '🧭',
    iconName: 'compass',
    label: 'Advisor',
    short: 'Advisor',
    description: 'Silent read-only inspection, triage & dispatch (runs concurrently)',
  },
  {
    action: 'plan',
    icon: '🔬',
    iconName: 'flask-conical',
    label: 'Research & Plan',
    short: 'Research & Plan',
    description: 'External web, papers & methodology + codebase research, independent plan review & ticket breakdown',
  },
  {
    action: 'work',
    icon: '🛠',
    iconName: 'wrench',
    label: 'Hands-On',
    short: 'Hands-On',
    description: 'Direct repo access with ACP permission approvals',
  },
];

const TICKET_CHAT_PLACEHOLDERS = {
  orchestrate:
    'Run Pipeline (default): Plan → Implement → Independent Code Review → PR & Merge Gate…',
  plan: 'Plan First: investigate the codebase and propose a detailed plan before editing code…',
  work: 'Quick Work: implement + Independent Code Review on a local branch (manual push/PR)…',
  message: 'Chat with the agent or send a follow-up (resumes linked conversation)…',
  merge: 'Manual merge fallback: verify tests, merge branch into default branch, and push…',
};

function defaultEscapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getDefaultStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function readInspectorOpenPreference(storage = getDefaultStorage()) {
  try {
    return storage?.getItem?.(INSPECTOR_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function writeInspectorOpenPreference(open, storage = getDefaultStorage()) {
  try {
    storage?.setItem?.(INSPECTOR_STORAGE_KEY, open ? 'true' : 'false');
    return true;
  } catch {
    return false;
  }
}

export function normalizeChatTraceMode(mode) {
  return String(mode || '').trim().toLowerCase() === 'full' ? 'full' : DEFAULT_CHAT_TRACE_MODE;
}

export function readChatTraceModePreference(storage = getDefaultStorage()) {
  try {
    const raw = storage?.getItem?.(CHAT_TRACE_MODE_STORAGE_KEY);
    if (raw === null || raw === undefined || raw === '') return DEFAULT_CHAT_TRACE_MODE;
    return normalizeChatTraceMode(raw);
  } catch {
    return DEFAULT_CHAT_TRACE_MODE;
  }
}

export function writeChatTraceModePreference(mode, storage = getDefaultStorage()) {
  try {
    storage?.setItem?.(CHAT_TRACE_MODE_STORAGE_KEY, normalizeChatTraceMode(mode));
    return true;
  } catch {
    return false;
  }
}

export function resolveInitialInspectorOpen({
  initialPane = 'chat',
  isCompactViewport = false,
  storage = getDefaultStorage(),
} = {}) {
  if (initialPane === 'details') return true;
  if (isCompactViewport) return false;
  return readInspectorOpenPreference(storage);
}

export function getComposerModes(isAgent = false, { allowHandsOn = true } = {}) {
  if (!isAgent) return TICKET_CHAT_MODES;
  return allowHandsOn ? AGENT_CHAT_MODES : AGENT_CHAT_MODES.filter((m) => m.action !== 'work');
}

export function normalizeChatAction(action, isAgent = false, { allowHandsOn = true } = {}) {
  const modes = getComposerModes(isAgent, { allowHandsOn });
  const candidate = String(action || '').trim();
  const found = modes.find((m) => m.action === candidate);
  return found ? found.action : getDefaultChatAction(isAgent);
}

export function getComposerModeMeta(action, isAgent = false, { allowHandsOn = true } = {}) {
  const modes = getComposerModes(isAgent, { allowHandsOn });
  const normalized = normalizeChatAction(action, isAgent, { allowHandsOn });
  return modes.find((m) => m.action === normalized) || modes[0];
}

export function getChatInputPlaceholder({
  action,
  isAgent = false,
  isWorkspaceAgent = false,
  allowHandsOn = true,
} = {}) {
  const normalized = normalizeChatAction(action, isAgent, { allowHandsOn });
  if (isAgent) {
    if (normalized === 'plan') {
      return isWorkspaceAgent
        ? 'Ask Workspace Agent (Research & Plan) for external web/papers/methodology + cross-repo research, reviewed plan & ticket breakdown…'
        : 'Ask Project Agent (Research & Plan) for external web/papers/methodology + codebase research, reviewed plan & ticket breakdown…';
    }
    if (normalized === 'work') {
      return isWorkspaceAgent
        ? 'Ask Workspace Agent (Hands-On) to run repo commands or coordinate changes (ACP approvals active)…'
        : 'Ask Project Agent (Hands-On) to run commands or edit files in this repo (ACP approvals active)…';
    }
    return isWorkspaceAgent
      ? 'Ask Workspace Agent (Advisor) about repo status, triage ideas, or dispatch tickets…'
      : 'Ask Project Agent (Advisor) about this repo, branches, backlog, or dispatch tickets…';
  }
  return TICKET_CHAT_PLACEHOLDERS[normalized] || TICKET_CHAT_PLACEHOLDERS.orchestrate;
}

export function renderModePopoverOptionsHtml({
  isAgent = false,
  activeAction,
  allowHandsOn = true,
  escapeHtml = defaultEscapeHtml,
} = {}) {
  const modes = getComposerModes(isAgent, { allowHandsOn });
  const normalized = normalizeChatAction(activeAction, isAgent, { allowHandsOn });
  let dividerInserted = false;
  return modes
    .map((m) => {
      const isActive = m.action === normalized;
      const classes = ['chat-mode-option'];
      if (m.accentClass) classes.push(m.accentClass);
      if (m.secondary) classes.push('chat-mode-option-secondary');
      if (isActive) classes.push('active');
      let prefix = '';
      if (m.secondary && !dividerInserted) {
        dividerInserted = true;
        prefix = '<div class="chat-mode-divider" role="separator"><span>Manual fallback</span></div>';
      }
      return `${prefix}
        <button type="button" class="${classes.join(' ')}" data-chat-action="${escapeHtml(m.action)}" role="menuitemradio" aria-checked="${isActive ? 'true' : 'false'}">
          <span class="chat-mode-opt-icon" aria-hidden="true">${m.iconName ? renderIcon(m.iconName, { size: 15 }) : escapeHtml(m.icon)}</span>
          <span class="chat-mode-opt-text">
            <strong>${escapeHtml(m.label)}</strong>
            <span class="muted small">${escapeHtml(m.description)}</span>
          </span>
        </button>
      `;
    })
    .join('');
}

export function formatShortModelName(modelId) {
  const raw = String(modelId || '').trim();
  if (!raw) return 'default';
  const slashIdx = raw.lastIndexOf('/');
  return slashIdx >= 0 && slashIdx < raw.length - 1 ? raw.slice(slashIdx + 1) : raw;
}

export function formatHarnessModelPill({
  harness = 'agy',
  model = '',
  defaultModel = '',
  effort = '',
  defaultEffort = '',
  isFast = false,
  isSticky = false,
  switchingFrom = '',
} = {}) {
  const hId = String(harness || 'agy').trim() || 'agy';
  const rawModel = String(model || '').trim();
  const probedDefault = String(defaultModel || '').trim();
  const rawEffort = String(effort || '').trim().toLowerCase();
  const policyEffort = String(defaultEffort || '').trim().toLowerCase();
  const shortModel = formatShortModelName(rawModel);
  const effortSuffix = rawEffort ? ` · ${rawEffort}` : '';
  const label = `${hId} · ${shortModel}${effortSuffix}${isFast ? ' ⚡' : ''}`;
  const fullModel = rawModel || (probedDefault ? `auto (${probedDefault})` : 'harness default');
  const fullEffort = rawEffort || (policyEffort ? `auto (${policyEffort})` : 'default');
  const stickyNote = isSticky ? ' · Sticky per-chat' : '';
  const switchNote =
    switchingFrom && switchingFrom !== hId
      ? ` (fresh session — switching from ${switchingFrom})`
      : '';
  return {
    label,
    title: `Harness: ${hId} · Model: ${fullModel}${isFast ? ' (Fast)' : ''} · Effort: ${fullEffort}${stickyNote}${switchNote}`,
    isSwitching: Boolean(switchingFrom && switchingFrom !== hId),
    isSticky: Boolean(isSticky),
  };
}

function formatCompactTokens(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(1)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}k`;
  return String(Math.round(num));
}

export function formatUsageBreakdownTitle(usage = null) {
  if (!usage || typeof usage !== 'object') return '';
  const parts = [];
  const total = Number(usage.total_tokens || 0);
  const input = Number(usage.input_tokens || 0);
  const output = Number(usage.output_tokens || 0);
  const thinking = Number(usage.thinking_tokens || 0);
  const cached = Number(usage.cache_read_tokens || 0);
  if (total > 0) parts.push(`Total: ${formatCompactTokens(total)}`);
  if (input > 0) parts.push(`In: ${formatCompactTokens(input)}`);
  if (output > 0) parts.push(`Out: ${formatCompactTokens(output)}`);
  if (thinking > 0) parts.push(`Think: ${formatCompactTokens(thinking)}`);
  if (cached > 0) parts.push(`Cached: ${formatCompactTokens(cached)}`);
  return parts.join(' · ');
}

export function summarizeChatSessionsTelemetry(sessions = [], item = null) {
  const coordSessions = (Array.isArray(sessions) ? sessions : []).filter((s) => s && !s.parent_session_id);
  const latest = coordSessions[0] || null;
  const totals = {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0,
  };
  for (const s of coordSessions) {
    const u = s.usage || {};
    totals.input_tokens += Number(u.input_tokens || 0);
    totals.output_tokens += Number(u.output_tokens || 0);
    totals.thinking_tokens += Number(u.thinking_tokens || 0);
    totals.cache_read_tokens += Number(u.cache_read_tokens || 0);
    totals.total_tokens += Number(u.total_tokens || 0);
  }
  const stickyModel = String(item?.chat_model || '').trim();
  const stickyEffort = String(item?.chat_effort || '').trim();
  const resolvedHarness = latest?.harness || item?.chat_pref_harness || item?.chat_harness || '';
  const resolvedModel = latest?.model || stickyModel || '';
  const resolvedEffort = latest?.reasoning_effort || stickyEffort || '';
  return {
    runsCount: coordSessions.length,
    harness: resolvedHarness,
    model: resolvedModel,
    effort: resolvedEffort,
    isSticky: Boolean(stickyModel || stickyEffort),
    usage: totals,
  };
}

export function renderSessionHistoryHtml(
  sessions = [],
  {
    escapeHtml = defaultEscapeHtml,
    formatRelative = (ts) => String(ts || ''),
    formatDuration = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`),
    limit = 10,
  } = {}
) {
  const coordSessions = (Array.isArray(sessions) ? sessions : [])
    .filter((s) => s && !s.parent_session_id)
    .slice(0, Math.max(1, Number(limit) || 10));

  if (coordSessions.length === 0) {
    return '<div class="muted small">No sessions recorded yet.</div>';
  }

  return coordSessions
    .map((s) => {
      const statusKey = sanitizeClassToken(s.status, 'completed');
      const harness = String(s.harness || 'agy').trim();
      const model = String(s.model || '').trim();
      const effort = String(s.reasoning_effort || '').trim();
      const modelShort = model ? formatShortModelName(model) : 'default';
      const usage = s.usage || {};
      const totalTok = Number(usage.total_tokens || 0);
      const thinkTok = Number(usage.thinking_tokens || 0);
      const usageTitle = formatUsageBreakdownTitle(usage);
      const durText = Number(s.duration_ms || 0) > 0 ? formatDuration(s.duration_ms) : '';
      const timeText = formatRelative(s.finished_at || s.started_at || s.created_at || '');
      const metaParts = [];
      if (totalTok > 0) {
        metaParts.push(`${formatCompactTokens(totalTok)} tok${thinkTok > 0 ? ` (${formatCompactTokens(thinkTok)} think)` : ''}`);
      }
      if (durText) metaParts.push(durText);
      if (timeText) metaParts.push(timeText);

      const worktreeBadgeHtml = renderWorktreeSessionBadgeHtml(s, { escapeHtml });

      return `
        <div class="session-history-row status-${statusKey}">
          <div class="session-history-top">
            <span class="session-history-status-dot status-${statusKey}" aria-hidden="true"></span>
            <span class="type-pill">${escapeHtml(s.action || 'message')}</span>
            <span class="model-effort-badge" title="${escapeHtml(`${harness}${model ? ` · ${model}` : ''}${effort ? ` · effort=${effort}` : ''}`)}">
              ${escapeHtml(harness)} · ${escapeHtml(modelShort)}${effort ? ` <span class="effort-pill">${escapeHtml(effort)}</span>` : ''}
            </span>
            ${worktreeBadgeHtml}
            <span class="muted small session-history-status">${escapeHtml(s.status || '')}</span>
          </div>
          ${
            metaParts.length > 0
              ? `<div class="session-history-meta muted small" title="${escapeHtml(usageTitle)}">${escapeHtml(metaParts.join(' · '))}</div>`
              : ''
          }
        </div>
      `;
    })
    .join('');
}

function sanitizeClassToken(val, fallback) {
  const clean = String(val || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');
  return clean || fallback;
}

const ACTIVE_SESSION_STATUSES = new Set(['running', 'queued', 'waiting_approval']);

function formatLiveSessionLabel(status) {
  if (status === 'queued') return 'Queued';
  if (status === 'waiting_approval') return 'Approval';
  return 'Running';
}

function formatLiveSessionTooltip(session) {
  if (!session) return '';
  const parts = [];
  const harness = String(session.harness || 'agy').trim() || 'agy';
  parts.push(harness);
  if (session.model) parts.push(String(session.model).trim());
  if (session.reasoning_effort) parts.push(String(session.reasoning_effort).trim());
  return parts.join(' · ');
}

export function getActiveSubagents(sessions = [], { activeParentId = null } = {}) {
  const list = Array.isArray(sessions) ? sessions.filter(Boolean) : [];
  const coords = list.filter((s) => !s.parent_session_id);
  const resolvedParentId =
    activeParentId ||
    coords.find((s) => ACTIVE_SESSION_STATUSES.has(String(s.status || '').trim()))?.id ||
    null;

  // Guard against orphaned subagents from past/crashed runs when coordinator rows exist but none are active
  if (coords.length > 0 && !resolvedParentId) {
    return [];
  }

  return list.filter((s) => {
    if (!s.parent_session_id) return false;
    const status = String(s.status || '').trim();
    if (!ACTIVE_SESSION_STATUSES.has(status)) return false;
    if (resolvedParentId && s.parent_session_id !== resolvedParentId) return false;
    return true;
  });
}

export function renderLiveSubagentsBarHtml(
  sessions = [],
  { activeParentId = null, escapeHtml = defaultEscapeHtml } = {}
) {
  const active = getActiveSubagents(sessions, { activeParentId });
  if (active.length === 0) return '';

  const primaryStatus = active.some((s) => s.status === 'waiting_approval')
    ? 'waiting_approval'
    : active.some((s) => s.status === 'running')
      ? 'running'
      : 'queued';
  const statusKey = sanitizeClassToken(primaryStatus, 'running');

  const itemsHtml = active
    .map((s) => {
      const role = String(s.role || 'Sub-agent').trim() || 'Sub-agent';
      const sStatus = sanitizeClassToken(s.status, 'running');
      const shortModel = s.model ? formatShortModelName(s.model) : '';
      const summary = String(s.metadata?.summary || '').trim();
      const titleParts = [role];
      if (s.model) titleParts.push(String(s.model).trim());
      if (s.status) titleParts.push(String(s.status).trim());
      if (summary) titleParts.push(summary);
      return `<span class="chat-subagents-live-item status-${sStatus}" title="${escapeHtml(titleParts.join(' · '))}"><span class="chat-subagents-live-role">${escapeHtml(role)}</span>${
        shortModel ? `<span class="chat-subagents-live-model">${escapeHtml(shortModel)}</span>` : ''
      }</span>`;
    })
    .join('<span class="chat-subagents-live-sep" aria-hidden="true">·</span>');

  const label = active.length === 1 ? 'Active stage' : `${active.length} active stages`;
  return `<span class="drawer-live-dot status-${statusKey}" aria-hidden="true"></span><span class="chat-subagents-live-label">${escapeHtml(label)}</span><span class="chat-subagents-live-items">${itemsHtml}</span>`;
}

export function renderSubagentHistoryHtml(
  sessions = [],
  {
    escapeHtml = defaultEscapeHtml,
    formatRelative = (ts) => String(ts || ''),
    formatDuration = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`),
    limit = 20,
  } = {}
) {
  const subagents = (Array.isArray(sessions) ? sessions : [])
    .filter((s) => s && s.parent_session_id)
    .slice(0, Math.max(1, Number(limit) || 20));

  if (subagents.length === 0) return '';

  return subagents
    .map((s) => {
      const statusKey = sanitizeClassToken(s.status, 'completed');
      const role = String(s.role || 'sub-agent').trim() || 'sub-agent';
      const harness = String(s.harness || '').trim();
      const model = String(s.model || '').trim();
      const effort = String(s.reasoning_effort || '').trim();
      const modelShort = model ? formatShortModelName(model) : '';
      const runtimeParts = [];
      if (harness) runtimeParts.push(harness);
      if (modelShort) runtimeParts.push(modelShort);
      const runtimeLabel = runtimeParts.join(' · ');
      const runtimeTitle = [harness, model, effort ? `effort=${effort}` : ''].filter(Boolean).join(' · ');

      const usage = s.usage || {};
      const totalTok = Number(usage.total_tokens || 0);
      const usageTitle = formatUsageBreakdownTitle(usage);
      const durText = Number(s.duration_ms || 0) > 0 ? formatDuration(s.duration_ms) : '';
      const timeText = formatRelative(s.finished_at || s.started_at || s.created_at || '');
      const summary = String(s.metadata?.summary || '').trim();

      const metaParts = [];
      if (totalTok > 0) metaParts.push(`${formatCompactTokens(totalTok)} tok`);
      if (durText) metaParts.push(durText);
      if (timeText) metaParts.push(timeText);

      return `
        <div class="session-history-row subagent-history-row status-${statusKey}">
          <div class="session-history-top">
            <span class="session-history-status-dot status-${statusKey}" aria-hidden="true"></span>
            <span class="subagent-history-role">${escapeHtml(role)}</span>
            ${
              runtimeLabel || effort
                ? `<span class="model-effort-badge" title="${escapeHtml(runtimeTitle)}">${escapeHtml(runtimeLabel)}${
                    effort ? ` <span class="effort-pill">${escapeHtml(effort)}</span>` : ''
                  }</span>`
                : ''
            }
            <span class="muted small session-history-status">${escapeHtml(s.status || '')}</span>
          </div>
          ${summary ? `<div class="subagent-history-summary muted small" title="${escapeHtml(summary)}">${escapeHtml(summary)}</div>` : ''}
          ${
            metaParts.length > 0
              ? `<div class="session-history-meta muted small"${usageTitle ? ` title="${escapeHtml(usageTitle)}"` : ''}>${escapeHtml(metaParts.join(' · '))}</div>`
              : ''
          }
        </div>
      `;
    })
    .join('');
}

export function renderInspectorTelemetrySummaryHtml(
  sessions = [],
  item = null,
  { includeUsage = true, escapeHtml = defaultEscapeHtml } = {}
) {
  const telemetry = summarizeChatSessionsTelemetry(sessions, item);
  const parts = [];

  if (telemetry.model || telemetry.effort) {
    const harnessLabel = telemetry.harness || 'agy';
    const modelLabel = telemetry.model ? formatShortModelName(telemetry.model) : 'auto';
    const effortPart = telemetry.effort ? ` · ${telemetry.effort}` : '';
    const pinPrefix = telemetry.isSticky ? 'Sticky: ' : 'Model: ';
    const title = `${telemetry.isSticky ? 'Sticky preference' : 'Resolved model'}: ${harnessLabel} · ${telemetry.model || 'auto'}${telemetry.effort ? ` · effort=${telemetry.effort}` : ''}`;
    parts.push(
      `<span class="inspector-telemetry-item inspector-telemetry-model${telemetry.isSticky ? ' is-sticky' : ''}" title="${escapeHtml(title)}">${escapeHtml(`${pinPrefix}${harnessLabel} · ${modelLabel}${effortPart}`)}</span>`
    );
  }

  if (includeUsage && telemetry.runsCount > 0) {
    parts.push(
      `<span class="inspector-telemetry-item">${escapeHtml(`${telemetry.runsCount} run${telemetry.runsCount === 1 ? '' : 's'}`)}</span>`
    );
  }

  if (includeUsage && telemetry.usage.total_tokens > 0) {
    const breakdownTitle = formatUsageBreakdownTitle(telemetry.usage);
    const title = `${breakdownTitle}${telemetry.runsCount > 0 ? ` (${telemetry.runsCount} run${telemetry.runsCount === 1 ? '' : 's'})` : ''}`;
    parts.push(
      `<span class="inspector-telemetry-item inspector-telemetry-tokens" title="${escapeHtml(title)}">${escapeHtml(`${formatCompactTokens(telemetry.usage.total_tokens)} tok`)}</span>`
    );
  }

  return parts.join('<span class="inspector-telemetry-sep" aria-hidden="true">·</span>');
}

export function renderChatMessageMetaHtml(
  message = null,
  {
    isAgent = false,
    actionLabel = (action) => String(action || ''),
    formatCompact = formatCompactTokens,
    formatDuration = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${ms}ms`),
    escapeHtml = defaultEscapeHtml,
  } = {}
) {
  const meta = message?.metadata || {};
  const tagShortParts = [];
  const tagFullParts = [];

  if (meta.action) {
    const label = actionLabel(meta.action, { isAgent });
    if (label) {
      tagShortParts.push(label);
      tagFullParts.push(label);
    }
  }
  if (meta.harness) {
    tagFullParts.push(String(meta.harness).trim());
    if (!meta.model) {
      tagShortParts.push(String(meta.harness).trim());
    }
  }
  if (meta.model) {
    const rawModel = String(meta.model).trim();
    tagFullParts.push(rawModel);
    tagShortParts.push(formatShortModelName(rawModel));
  }
  if (meta.effort) {
    const effort = String(meta.effort).trim();
    tagFullParts.push(`effort:${effort}`);
    tagShortParts.push(effort);
  }

  const usage = meta.usage || null;
  const statsParts = [];
  const statsTooltipParts = [];
  if (usage?.total_tokens) {
    statsParts.push(`${formatCompact(usage.total_tokens)} tok`);
  }
  const usageBreakdown = formatUsageBreakdownTitle(usage);
  if (usageBreakdown) {
    statsTooltipParts.push(usageBreakdown);
  }
  if (meta.duration_ms) {
    const dur = formatDuration(meta.duration_ms);
    statsParts.push(dur);
    statsTooltipParts.push(dur);
  }
  if (meta.num_turns) {
    const turns = `${meta.num_turns} turns`;
    statsParts.push(turns);
    statsTooltipParts.push(turns);
  }

  const tooltipText = [...tagFullParts, ...statsTooltipParts].filter(Boolean).join(' · ');
  const titleAttr = tooltipText ? ` title="${escapeHtml(tooltipText)}"` : '';

  const headerTagHtml = tagShortParts.length
    ? `<span class="chat-action-tag"${titleAttr}>${escapeHtml(tagShortParts.join(' · '))}</span>`
    : '';
  const headerStatsHtml = statsParts.length
    ? `<span class="chat-stats-foot"${titleAttr}>${escapeHtml(statsParts.join(' · '))}</span>`
    : '';

  return { headerTagHtml, headerStatsHtml, tooltipText };
}

export function renderDrawerHeaderSummaryHtml({
  item = null,
  isAgent = false,
  activeRunsCount = 0,
  openItemsCount = 0,
  projectName = '',
  defaultBranch = '',
  sessions = [],
  escapeHtml = defaultEscapeHtml,
} = {}) {
  if (!item) return '';

  const sessionList = Array.isArray(sessions) ? sessions : [];
  const activeCoord = sessionList.find(
    (s) => s && !s.parent_session_id && ACTIVE_SESSION_STATUSES.has(String(s.status || '').trim())
  );
  const liveStatusKey = activeCoord ? sanitizeClassToken(activeCoord.status, 'running') : '';
  const liveLabel = activeCoord ? formatLiveSessionLabel(activeCoord.status) : '';
  const liveTitle = activeCoord ? formatLiveSessionTooltip(activeCoord) : '';

  const cleanBase = String(defaultBranch || '').trim();
  const showNonMainBase =
    Boolean(cleanBase && cleanBase.toLowerCase() !== 'main') &&
    String(item.project || '').trim().toLowerCase() !== 'general';
  const baseBranchItem = showNonMainBase
    ? `<span class="drawer-summary-item drawer-summary-base-branch is-non-main mono" title="${escapeHtml(`Base branch: ${cleanBase} (non-main)`)}">base: ${escapeHtml(cleanBase)}</span>`
    : '';

  if (isAgent) {
    const isWs = item.project === 'general';
    const scopeLabel = isWs ? 'Workspace' : projectName || item.project || 'Project';
    const runsNum = Math.max(0, Number(activeRunsCount) || 0);
    const openNum = Math.max(0, Number(openItemsCount) || 0);
    const runsText = runsNum === 1 ? '1 active run' : `${runsNum} active runs`;

    const parts = [
      `<span class="drawer-summary-item drawer-summary-scope">${escapeHtml(scopeLabel)}</span>`,
    ];
    if (baseBranchItem) parts.push(baseBranchItem);
    parts.push(`<span class="drawer-summary-item">${escapeHtml(`${openNum} open`)}</span>`);

    if (runsNum > 0 && activeCoord) {
      parts.push(
        `<span class="drawer-summary-item drawer-summary-runs is-active status-${liveStatusKey}" title="${escapeHtml(liveTitle)}"><span class="drawer-live-dot status-${liveStatusKey}" aria-hidden="true"></span>${escapeHtml(`${liveLabel} · ${runsText}`)}</span>`
      );
    } else if (runsNum > 0) {
      parts.push(
        `<span class="drawer-summary-item drawer-summary-runs is-active"><span class="drawer-live-dot status-running" aria-hidden="true"></span>${escapeHtml(runsText)}</span>`
      );
    } else if (activeCoord) {
      parts.push(
        `<span class="drawer-summary-item drawer-summary-runs is-active status-${liveStatusKey}" title="${escapeHtml(liveTitle)}"><span class="drawer-live-dot status-${liveStatusKey}" aria-hidden="true"></span>${escapeHtml(liveLabel)}</span>`
      );
    }

    return parts.join('');
  }

  const parts = [];
  const statusKey = sanitizeClassToken(item.status, 'todo');
  const statusLabel = STATUS_LABELS[item.status] || item.status || 'Todo';
  parts.push(
    `<span class="drawer-summary-item drawer-summary-status status-${statusKey}">${escapeHtml(statusLabel)}</span>`
  );

  if (activeCoord) {
    parts.push(
      `<span class="drawer-summary-item drawer-summary-live status-${liveStatusKey}" title="${escapeHtml(liveTitle)}"><span class="drawer-live-dot status-${liveStatusKey}" aria-hidden="true"></span>${escapeHtml(liveLabel)}</span>`
    );
    const worktreeBadgeHtml = renderWorktreeSessionBadgeHtml(activeCoord, { escapeHtml });
    if (worktreeBadgeHtml) {
      parts.push(worktreeBadgeHtml);
    }
  }

  if (baseBranchItem) {
    parts.push(baseBranchItem);
  }

  const prUrl = String(item.code_pr || '').trim();
  if (/^https?:\/\//i.test(prUrl)) {
    parts.push(
      `<a class="drawer-summary-item drawer-summary-pr" href="${escapeHtml(prUrl)}" target="_blank" rel="noopener noreferrer" title="Open pull request">PR ↗</a>`
    );
  }

  return parts.join('');
}

function isTypingTarget(el) {
  if (!el) return false;
  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  return false;
}

export function shouldHandleInspectorShortcut(
  event,
  { drawerOpen = false, modalOpen = false, activeElement = null } = {}
) {
  if (!event || !drawerOpen || modalOpen) return false;
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  const key = String(event.key || '');
  if (key !== 'i' && key !== 'I') return false;
  if (isTypingTarget(event.target) || isTypingTarget(activeElement)) return false;
  return true;
}

const DEFAULT_AGENT_OVERVIEW_BODY = 'Persistent coordinator and repository assistant.';

export function parseAgentOverviewBody(body, fallback = DEFAULT_AGENT_OVERVIEW_BODY) {
  const normalized = String(body ?? '').replace(/\r\n?/g, '\n');
  let cleaned = normalized;
  if (/^\s*### Update \(/.test(cleaned)) {
    cleaned = '';
  } else {
    const markerIdx = cleaned.indexOf('\n### Update (');
    if (markerIdx >= 0) {
      cleaned = cleaned.slice(0, markerIdx);
    }
  }
  const trimmed = cleaned.trim();
  return trimmed || fallback;
}

export function extractApprovedPlanMarkdown(proposal) {
  if (!proposal || typeof proposal !== 'object') return '';
  const payload = proposal.payload && typeof proposal.payload === 'object' ? proposal.payload : {};
  const candidates = [
    payload.append_note,
    payload.appendNote,
    payload.plan,
    payload.body,
    proposal.summary,
    proposal.title,
  ];
  for (const candidate of candidates) {
    const text = typeof candidate === 'string' ? candidate.trim() : '';
    if (text) return text;
  }
  return '';
}

function getProposalSortTimestamp(proposal) {
  const raw = proposal?.resolved_at || proposal?.created_at || '';
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
}

export function renderApprovedPlansDisclosureHtml(
  proposals = [],
  {
    escapeHtml = defaultEscapeHtml,
    formatRelative = (ts) => String(ts || ''),
    limit = 10,
  } = {}
) {
  const approvedPlans = (Array.isArray(proposals) ? proposals : [])
    .filter((p) => p && p.mode === 'plan' && p.status === 'approved')
    .sort((a, b) => getProposalSortTimestamp(b) - getProposalSortTimestamp(a));

  if (approvedPlans.length === 0) return '';

  const totalCount = approvedPlans.length;
  const visible = approvedPlans.slice(0, Math.max(1, Number(limit) || 10));
  const rowsHtml = visible
    .map((p) => {
      const id = String(p.id || '').trim();
      const title = String(p.title || 'Approved Plan').trim() || 'Approved Plan';
      const timeText = formatRelative(p.resolved_at || p.created_at || '');
      return `
        <button type="button" class="agent-ov-plan-row" data-open-approved-plan="${escapeHtml(id)}" title="${escapeHtml(title)}">
          <span class="agent-ov-plan-title">${escapeHtml(title)}</span>
          ${timeText ? `<span class="agent-ov-plan-time">${escapeHtml(timeText)}</span>` : ''}
        </button>
      `;
    })
    .join('');

  return `
    <details class="agent-ov-plans-disclosure">
      <summary class="agent-ov-plans-summary">
        <span class="agent-ov-plans-chevron" aria-hidden="true">${renderIcon('chevron-right', { size: 13 })}</span>
        <span class="agent-ov-plans-label">Approved Plans (${totalCount})</span>
      </summary>
      <div class="agent-ov-plans-list">
        ${rowsHtml}
      </div>
    </details>
  `;
}

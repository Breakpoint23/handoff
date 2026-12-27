/**
 * Minimal Chat Workbench & Collapsible Inspector Helpers (FEAT-025).
 * Pure ESM helpers for drawer header summary, inspector toggle persistence,
 * unified mode popover, harness/model pill formatting, and keyboard shortcuts.
 */

export const INSPECTOR_STORAGE_KEY = 'handoff_drawer_inspector_open';

export const STATUS_LABELS = {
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

export const TICKET_CHAT_MODES = [
  {
    action: 'orchestrate',
    icon: '⚡',
    label: 'Run Pipeline',
    short: 'Run Pipeline',
    description: 'Plan → Implement → Code Review → PR & Merge Gate (default)',
    accentClass: 'chat-mode-option-orchestrate',
  },
  {
    action: 'plan',
    icon: '📋',
    label: 'Plan First',
    short: 'Plan First',
    description: 'Explore & propose a reviewed plan before running the pipeline',
  },
  {
    action: 'work',
    icon: '▶',
    label: 'Quick Work',
    short: 'Quick Work',
    description: 'Implement + Independent Code Review on local branch (manual push/PR)',
  },
  {
    action: 'message',
    icon: '✉',
    label: 'Chat',
    short: 'Chat',
    description: 'Follow-up message in linked thread',
  },
  {
    action: 'merge',
    icon: '✓',
    label: 'Merge (Manual)',
    short: 'Merge',
    description: 'Manual fallback — normally driven by Merge Approval card',
    secondary: true,
  },
];

export const AGENT_CHAT_MODES = [
  {
    action: 'message',
    icon: '🧭',
    label: 'Advisor',
    short: 'Advisor',
    description: 'Silent read-only inspection, triage & dispatch (runs concurrently)',
  },
  {
    action: 'plan',
    icon: '🔬',
    label: 'Research & Plan',
    short: 'Research & Plan',
    description: 'External web, papers & methodology + codebase research, independent plan review & ticket breakdown',
  },
  {
    action: 'work',
    icon: '🛠',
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

export function resolveInitialInspectorOpen({
  initialPane = 'chat',
  isCompactViewport = false,
  storage = getDefaultStorage(),
} = {}) {
  if (initialPane === 'details') return true;
  if (isCompactViewport) return false;
  return readInspectorOpenPreference(storage);
}

export function getComposerModes(isAgent = false) {
  return isAgent ? AGENT_CHAT_MODES : TICKET_CHAT_MODES;
}

export function normalizeChatAction(action, isAgent = false) {
  const modes = getComposerModes(isAgent);
  const candidate = String(action || '').trim();
  const found = modes.find((m) => m.action === candidate);
  return found ? found.action : getDefaultChatAction(isAgent);
}

export function getComposerModeMeta(action, isAgent = false) {
  const modes = getComposerModes(isAgent);
  const normalized = normalizeChatAction(action, isAgent);
  return modes.find((m) => m.action === normalized) || modes[0];
}

export function getChatInputPlaceholder({
  action,
  isAgent = false,
  isWorkspaceAgent = false,
} = {}) {
  const normalized = normalizeChatAction(action, isAgent);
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
  escapeHtml = defaultEscapeHtml,
} = {}) {
  const modes = getComposerModes(isAgent);
  const normalized = normalizeChatAction(activeAction, isAgent);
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
          <span class="chat-mode-opt-icon" aria-hidden="true">${escapeHtml(m.icon)}</span>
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

export function formatCompactTokens(n) {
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

      return `
        <div class="session-history-row status-${statusKey}">
          <div class="session-history-top">
            <span class="session-history-status-dot status-${statusKey}" aria-hidden="true"></span>
            <span class="type-pill">${escapeHtml(s.action || 'message')}</span>
            <span class="model-effort-badge" title="${escapeHtml(`${harness}${model ? ` · ${model}` : ''}${effort ? ` · effort=${effort}` : ''}`)}">
              ${escapeHtml(harness)} · ${escapeHtml(modelShort)}${effort ? ` <span class="effort-pill">${escapeHtml(effort)}</span>` : ''}
            </span>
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

  const cleanBase = String(defaultBranch || '').trim();
  const showNonMainBase =
    Boolean(cleanBase && cleanBase.toLowerCase() !== 'main') &&
    String(item.project || '').trim().toLowerCase() !== 'general';
  const baseBranchChip = showNonMainBase
    ? `<span class="drawer-summary-chip drawer-summary-base-branch is-non-main mono" title="${escapeHtml(`Base branch: ${cleanBase} (non-main)`)}">base: ${escapeHtml(cleanBase)}</span>`
    : '';

  const telemetry = summarizeChatSessionsTelemetry(sessions, item);
  const telemetryChips = [];
  if (telemetry.model || telemetry.effort) {
    const modelLabel = telemetry.model ? formatShortModelName(telemetry.model) : 'auto';
    const effortPart = telemetry.effort ? ` · ${telemetry.effort}` : '';
    const pinPrefix = telemetry.isSticky ? '📌 ' : '◈ ';
    const chipTitle = `${telemetry.isSticky ? 'Sticky preference' : 'Resolved model'}: ${telemetry.harness || 'agy'} · ${telemetry.model || 'auto'}${telemetry.effort ? ` · effort=${telemetry.effort}` : ''}`;
    telemetryChips.push(
      `<span class="drawer-summary-chip drawer-summary-model ${telemetry.isSticky ? 'is-sticky' : ''}" title="${escapeHtml(chipTitle)}">${escapeHtml(`${pinPrefix}${modelLabel}${effortPart}`)}</span>`
    );
  }
  if (telemetry.usage.total_tokens > 0) {
    const breakdownTitle = formatUsageBreakdownTitle(telemetry.usage);
    telemetryChips.push(
      `<span class="drawer-summary-chip drawer-summary-tokens" title="${escapeHtml(`${breakdownTitle} (${telemetry.runsCount} run${telemetry.runsCount === 1 ? '' : 's'})`)}">⚡ ${escapeHtml(formatCompactTokens(telemetry.usage.total_tokens))} tok</span>`
    );
  }

  if (isAgent) {
    const isWs = item.project === 'general';
    const scopeLabel = isWs ? 'Workspace' : projectName || item.project || 'Project';
    const runsNum = Math.max(0, Number(activeRunsCount) || 0);
    const openNum = Math.max(0, Number(openItemsCount) || 0);
    const runsText = runsNum === 1 ? '1 active run' : `${runsNum} active runs`;
    const runsClass = runsNum > 0 ? 'drawer-summary-chip drawer-summary-runs is-active' : 'drawer-summary-chip drawer-summary-runs';
    const runsPrefix = runsNum > 0 ? '● ' : '';
    return [
      `<span class="drawer-summary-chip drawer-summary-scope">${escapeHtml(scopeLabel)}</span>`,
      ...(baseBranchChip ? [baseBranchChip] : []),
      `<span class="drawer-summary-chip">${escapeHtml(`${openNum} open`)}</span>`,
      `<span class="${runsClass}">${escapeHtml(`${runsPrefix}${runsText}`)}</span>`,
      ...telemetryChips,
    ].join('');
  }

  const parts = [];
  const statusKey = sanitizeClassToken(item.status, 'todo');
  const statusLabel = STATUS_LABELS[item.status] || item.status || 'Todo';
  parts.push(
    `<span class="drawer-summary-chip drawer-summary-status status-${statusKey}">${escapeHtml(statusLabel)}</span>`
  );

  if (item.priority) {
    const prioKey = sanitizeClassToken(item.priority, 'medium');
    parts.push(
      `<span class="drawer-summary-chip drawer-summary-priority priority-${prioKey}">${escapeHtml(item.priority)}</span>`
    );
  }

  const branch = String(item.code_branch || '').trim();
  if (branch) {
    parts.push(
      `<span class="drawer-summary-chip drawer-summary-branch mono" title="${escapeHtml(`Branch: ${branch}`)}">⎇ ${escapeHtml(branch)}</span>`
    );
  }

  if (baseBranchChip) {
    parts.push(baseBranchChip);
  }

  const prUrl = String(item.code_pr || '').trim();
  if (/^https?:\/\//i.test(prUrl)) {
    parts.push(
      `<a class="drawer-summary-chip drawer-summary-pr" href="${escapeHtml(prUrl)}" target="_blank" rel="noopener noreferrer" title="Open pull request">PR ↗</a>`
    );
  }

  parts.push(...telemetryChips);
  return parts.join('');
}

export function isTypingTarget(el) {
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

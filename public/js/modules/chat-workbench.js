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

export const TICKET_CHAT_MODES = [
  {
    action: 'plan',
    icon: '📋',
    label: 'Plan',
    short: 'Plan',
    description: 'Explore freely & output a detailed plan before editing',
  },
  {
    action: 'work',
    icon: '▶',
    label: 'Work',
    short: 'Work',
    description: 'Implement on a feature branch & open PR',
  },
  {
    action: 'orchestrate',
    icon: '⚡',
    label: 'Orchestrate',
    short: 'Orchestrate',
    description: 'Explore, implement & independent review',
    accentClass: 'chat-mode-option-orchestrate',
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
    action: 'work',
    icon: '🛠',
    label: 'Hands-On',
    short: 'Hands-On',
    description: 'Direct repo access with ACP permission approvals',
  },
];

const TICKET_CHAT_PLACEHOLDERS = {
  message: 'Chat with the agent or send a follow-up (resumes linked conversation)…',
  plan: 'Ask the agent to investigate the codebase and propose a plan before editing code…',
  work: 'Implement on a feature branch and open a PR / Merge Approval card…',
  orchestrate: 'Multi-agent pipeline: Explore → Implement → Independent Reviewer (flash)…',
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
  return found ? found.action : 'message';
}

export function getComposerModeMeta(action, isAgent = false) {
  const modes = getComposerModes(isAgent);
  const normalized = normalizeChatAction(action, isAgent);
  return modes.find((m) => m.action === normalized) || modes[0];
}

export function getChatInputPlaceholder({
  action = 'message',
  isAgent = false,
  isWorkspaceAgent = false,
} = {}) {
  const normalized = normalizeChatAction(action, isAgent);
  if (isAgent) {
    if (normalized === 'work') {
      return isWorkspaceAgent
        ? 'Ask Workspace Agent (Hands-On) to run repo commands or coordinate changes (ACP approvals active)…'
        : 'Ask Project Agent (Hands-On) to run commands or edit files in this repo (ACP approvals active)…';
    }
    return isWorkspaceAgent
      ? 'Ask Workspace Agent (Advisor) about repo status, triage ideas, or dispatch tickets…'
      : 'Ask Project Agent (Advisor) about this repo, branches, backlog, or dispatch tickets…';
  }
  return TICKET_CHAT_PLACEHOLDERS[normalized] || TICKET_CHAT_PLACEHOLDERS.message;
}

export function renderModePopoverOptionsHtml({
  isAgent = false,
  activeAction = 'message',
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
  isFast = false,
  switchingFrom = '',
} = {}) {
  const hId = String(harness || 'agy').trim() || 'agy';
  const rawModel = String(model || '').trim();
  const probedDefault = String(defaultModel || '').trim();
  const shortModel = formatShortModelName(rawModel);
  const label = `${hId} · ${shortModel}${isFast ? ' ⚡' : ''}`;
  const fullModel = rawModel || (probedDefault ? `auto (${probedDefault})` : 'harness default');
  const switchNote =
    switchingFrom && switchingFrom !== hId
      ? ` (fresh session — switching from ${switchingFrom})`
      : '';
  return {
    label,
    title: `Harness: ${hId} · Model: ${fullModel}${isFast ? ' (Fast)' : ''}${switchNote}`,
    isSwitching: Boolean(switchingFrom && switchingFrom !== hId),
  };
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
  escapeHtml = defaultEscapeHtml,
} = {}) {
  if (!item) return '';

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
      `<span class="drawer-summary-chip">${escapeHtml(`${openNum} open`)}</span>`,
      `<span class="${runsClass}">${escapeHtml(`${runsPrefix}${runsText}`)}</span>`,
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

  const prUrl = String(item.code_pr || '').trim();
  if (/^https?:\/\//i.test(prUrl)) {
    parts.push(
      `<a class="drawer-summary-chip drawer-summary-pr" href="${escapeHtml(prUrl)}" target="_blank" rel="noopener noreferrer" title="Open pull request">PR ↗</a>`
    );
  }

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

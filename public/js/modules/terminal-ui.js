/**
 * Pure UI helpers, formatters, snippet catalog, and keyboard/layout utilities
 * for the Handoff v2 Hardened Web Terminal (FEAT-022 / FEAT-033).
 *
 * Strictly CSP-compliant: zero inline event handlers, zero external CDNs.
 */

import { resolveTheme, getThemePolarity } from './themes.js';

export const MOBILE_TERMINAL_KEYS = Object.freeze([
  { id: 'ctrl_c', label: 'Ctrl+C', title: 'Send SIGINT (Ctrl+C)', seq: '\x03' },
  { id: 'tab', label: 'Tab', title: 'Autocomplete / Tab', seq: '\t' },
  { id: 'esc', label: 'Esc', title: 'Escape', seq: '\x1b' },
  { id: 'left', label: '←', title: 'Left Arrow', seq: '\x1b[D' },
  { id: 'down', label: '↓', title: 'Down Arrow', seq: '\x1b[B' },
  { id: 'up', label: '↑', title: 'Up Arrow', seq: '\x1b[A' },
  { id: 'right', label: '→', title: 'Right Arrow', seq: '\x1b[C' },
  { id: 'ctrl_d', label: 'Ctrl+D', title: 'EOF (Ctrl+D)', seq: '\x04' },
  { id: 'ctrl_l', label: 'Ctrl+L', title: 'Clear screen (Ctrl+L)', seq: '\x0c' },
]);

export const TERMINAL_QUICK_SNIPPETS = Object.freeze([
  {
    id: 'git_status',
    label: 'Git status',
    command: 'git status -sb',
    description: 'Branch & working tree summary',
  },
  {
    id: 'git_log',
    label: 'Recent commits',
    command: 'git log -n 10 --oneline',
    description: 'Last 10 commits on current branch',
  },
  {
    id: 'npm_test',
    label: 'Run tests',
    command: 'npm test',
    description: 'Execute project test suite',
  },
  {
    id: 'runner_logs',
    label: 'Runner logs',
    command: 'journalctl --user -u handoff-runner.service -n 80 --no-pager',
    description: 'Recent host runner systemd logs',
  },
  {
    id: 'systemd_status',
    label: 'Systemd status',
    command: 'systemctl --user status handoff-runner.service --no-pager',
    description: 'Check handoff-runner service health',
  },
  {
    id: 'disk_mem',
    label: 'Disk & memory',
    command: 'df -h && free -h',
    description: 'VPS storage and RAM overview',
  },
]);

const KEY_SEQ_MAP = new Map(MOBILE_TERMINAL_KEYS.map((k) => [k.id, k.seq]));
const SNIPPET_MAP = new Map(TERMINAL_QUICK_SNIPPETS.map((s) => [s.id, s]));

export const TERMINAL_HEIGHT_STORAGE_KEY = 'handoff_terminal_height_px';
export const TERMINAL_WIDTH_STORAGE_KEY = 'handoff_terminal_width_px';
export const TERMINAL_DOCK_STORAGE_KEY = 'handoff_terminal_dock';
export const TERMINAL_FONT_SIZE_KEY = 'handoff_terminal_font_size';
export const TERMINAL_RIGHT_DOCK_MIN_VIEWPORT = 1024;
export const MIN_TERMINAL_RIGHT_WIDTH = 340;
export const MIN_TERMINAL_FONT_SIZE = 10;
export const MAX_TERMINAL_FONT_SIZE = 22;

export function getXtermThemeForId(themeId) {
  return { ...resolveTheme(themeId).xterm };
}

export function getXtermSearchDecorations(themeId) {
  if (getThemePolarity(themeId) === 'light') {
    return {
      matchBackground: '#fde68a',
      matchBorder: '#d97706',
      matchOverviewRuler: '#f59e0b',
      activeMatchBackground: '#fb923c',
      activeMatchBorder: '#c2410c',
      activeMatchColorOverviewRuler: '#ea580c',
    };
  }
  return {
    matchBackground: '#4b3f19',
    matchBorder: '#d97706',
    matchOverviewRuler: '#f59e0b',
    activeMatchBackground: '#9a3412',
    activeMatchBorder: '#fb923c',
    activeMatchColorOverviewRuler: '#f97316',
  };
}

function getDefaultStorage() {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null;
  } catch {
    return null;
  }
}

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function clampTerminalDrawerHeight(
  heightPx,
  viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 900
) {
  const vh = Math.max(320, Number(viewportHeight) || 900);
  const minPx = Math.min(200, Math.floor(vh * 0.35));
  const maxPx = Math.max(minPx, Math.floor(vh * 0.92));
  const raw = Number(heightPx);
  if (!Number.isFinite(raw)) return Math.round(vh * 0.44);
  return Math.round(Math.max(minPx, Math.min(maxPx, raw)));
}

export function normalizeTerminalDock(dock) {
  return String(dock || '').trim().toLowerCase() === 'right' ? 'right' : 'bottom';
}

export function readTerminalDock({ storage = getDefaultStorage() } = {}) {
  try {
    const saved = storage?.getItem?.(TERMINAL_DOCK_STORAGE_KEY);
    if (saved) return normalizeTerminalDock(saved);
  } catch {
    // Ignore storage errors
  }
  return 'bottom';
}

export function writeTerminalDock(dock, storage = getDefaultStorage()) {
  const normalized = normalizeTerminalDock(dock);
  try {
    storage?.setItem?.(TERMINAL_DOCK_STORAGE_KEY, normalized);
  } catch {
    // Ignore storage errors
  }
  return normalized;
}

export function resolveEffectiveTerminalDock(
  preferredDock,
  viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280
) {
  const normalized = normalizeTerminalDock(preferredDock);
  const vw = Number(viewportWidth);
  if (normalized === 'right' && Number.isFinite(vw) && vw >= TERMINAL_RIGHT_DOCK_MIN_VIEWPORT) {
    return 'right';
  }
  return 'bottom';
}

export function clampTerminalDrawerWidth(
  widthPx,
  viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1440
) {
  const vw = Math.max(360, Number(viewportWidth) || 1440);
  const minPx = Math.min(MIN_TERMINAL_RIGHT_WIDTH, Math.floor(vw * 0.45));
  const maxPx = Math.max(minPx, Math.floor(vw * 0.75));
  const raw = widthPx === null || widthPx === undefined || widthPx === '' ? NaN : Number(widthPx);
  if (!Number.isFinite(raw)) {
    return Math.round(Math.max(minPx, Math.min(540, vw * 0.42)));
  }
  return Math.round(Math.max(minPx, Math.min(maxPx, raw)));
}

export function readTerminalDrawerWidth({
  storage = getDefaultStorage(),
  viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1440,
} = {}) {
  try {
    const saved = storage?.getItem?.(TERMINAL_WIDTH_STORAGE_KEY);
    if (saved !== null && saved !== undefined && saved !== '') {
      const parsed = Number(saved);
      if (Number.isFinite(parsed) && parsed > 0) {
        return clampTerminalDrawerWidth(parsed, viewportWidth);
      }
    }
  } catch {
    // Ignore storage errors
  }
  return null;
}

export function writeTerminalDrawerWidth(
  widthPx,
  {
    storage = getDefaultStorage(),
    viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1440,
  } = {}
) {
  if (widthPx === null || widthPx === undefined) {
    try {
      storage?.removeItem?.(TERMINAL_WIDTH_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
    return null;
  }
  const clamped = clampTerminalDrawerWidth(widthPx, viewportWidth);
  try {
    storage?.setItem?.(TERMINAL_WIDTH_STORAGE_KEY, String(clamped));
  } catch {
    // Ignore storage errors
  }
  return clamped;
}

export function clampTerminalFontSize(sizePx, fallback = 13) {
  const safeFallback = Math.max(
    MIN_TERMINAL_FONT_SIZE,
    Math.min(MAX_TERMINAL_FONT_SIZE, Math.round(Number(fallback) || 13))
  );
  const raw = Number(sizePx);
  if (!Number.isFinite(raw)) return safeFallback;
  return Math.max(MIN_TERMINAL_FONT_SIZE, Math.min(MAX_TERMINAL_FONT_SIZE, Math.round(raw)));
}

export function readTerminalFontSize({
  storage = getDefaultStorage(),
  viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280,
} = {}) {
  const defaultSize = Number(viewportWidth) <= 640 ? 12 : 13;
  try {
    const saved = storage?.getItem?.(TERMINAL_FONT_SIZE_KEY);
    if (saved !== null && saved !== undefined && saved !== '') {
      return clampTerminalFontSize(saved, defaultSize);
    }
  } catch {
    // Ignore storage errors
  }
  return defaultSize;
}

export function writeTerminalFontSize(sizePx, storage = getDefaultStorage()) {
  const clamped = clampTerminalFontSize(sizePx);
  try {
    storage?.setItem?.(TERMINAL_FONT_SIZE_KEY, String(clamped));
  } catch {
    // Ignore storage errors
  }
  return clamped;
}

export function encodeTerminalKeySequence(keyId) {
  return KEY_SEQ_MAP.get(String(keyId || '').trim().toLowerCase()) || '';
}

export function getTerminalSnippetById(snippetId) {
  return SNIPPET_MAP.get(String(snippetId || '').trim()) || null;
}

export function shouldAutoShowKeybar({
  isTouch = false,
  viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1280,
  userOverride = null,
} = {}) {
  if (userOverride === true || userOverride === false) return userOverride;
  return Boolean(isTouch || Number(viewportWidth) <= 768);
}

export function isTerminalToggleShortcut(event) {
  if (!event) return false;
  if (!event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return false;
  return event.code === 'Backquote' || event.key === '`';
}

export function isTerminalSearchShortcut(event) {
  if (!event) return false;
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return false;
  return event.code === 'KeyF' || String(event.key || '').toLowerCase() === 'f';
}

export function formatSearchMatchCount(resultIndex, resultCount, query = '') {
  if (!String(query || '')) return '';
  const count = Number(resultCount);
  if (!Number.isFinite(count) || count <= 0) return 'No matches';
  const idx = Number(resultIndex);
  if (!Number.isFinite(idx) || idx < 0) {
    return `${count} match${count === 1 ? '' : 'es'}`;
  }
  return `${idx + 1} / ${count}`;
}

export function sanitizeExternalHttpUrl(uri) {
  if (typeof uri !== 'string') return '';
  const trimmed = uri.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.href;
  } catch {
    return '';
  }
}

export function openSafeTerminalLink(
  uri,
  { documentRef = typeof document !== 'undefined' ? document : null } = {}
) {
  const safeHref = sanitizeExternalHttpUrl(uri);
  if (!safeHref || !documentRef || typeof documentRef.createElement !== 'function') {
    return false;
  }
  const anchor = documentRef.createElement('a');
  anchor.href = safeHref;
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';
  anchor.click();
  return true;
}

export function buildSafeCdCommand(dirPath) {
  if (typeof dirPath !== 'string') return '';
  const trimmed = dirPath.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) return '';
  const quoted = `'${trimmed.replace(/'/g, "'\\''")}'`;
  return `cd -- ${quoted}\n`;
}

export function resolveProjectDirectory(runner, projectSlug) {
  if (!runner) return '';
  const slug = String(projectSlug || '').trim();
  const paths = runner.projectPaths || {};
  if (slug && paths[slug]) return String(paths[slug]);
  if (slug === 'general' && runner.projectsDir) return String(runner.projectsDir);
  return '';
}

export function chunkTerminalPaste(text, maxBytes = 12 * 1024) {
  const str = String(text ?? '');
  if (!str) return [];
  const limit = Math.max(64, Math.floor(Number(maxBytes) || 12 * 1024));
  const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
  const byteLen = (s) => (encoder ? encoder.encode(s).length : Buffer.byteLength(s, 'utf8'));
  if (byteLen(str) <= limit) return [str];

  const chunks = [];
  let current = '';
  let currentBytes = 0;
  for (const ch of str) {
    const chBytes = byteLen(ch);
    if (current && currentBytes + chBytes > limit) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

export function buildTerminalWsUrl(
  locationLike,
  { runnerId, ticket, project = '', cwd = '', cols = 80, rows = 24 } = {}
) {
  const proto = locationLike?.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = String(locationLike?.host || '127.0.0.1:3456');
  const params = new URLSearchParams();
  params.set('runnerId', String(runnerId || ''));
  params.set('ticket', String(ticket || ''));
  if (project) params.set('project', String(project));
  if (cwd) params.set('cwd', String(cwd));
  if (cols) params.set('cols', String(Math.max(20, Math.min(400, Math.floor(Number(cols) || 80)))));
  if (rows) params.set('rows', String(Math.max(5, Math.min(150, Math.floor(Number(rows) || 24)))));
  return `${proto}//${host}/api/terminal/ws?${params.toString()}`;
}

export function getTerminalEligibleRunners(runnersDash) {
  const list = Array.isArray(runnersDash?.runners) ? runnersDash.runners : [];
  return list.map((r) => {
    const caps = r.capabilities || {};
    const connected = Boolean(caps.terminalConnected);
    const enabled = Boolean(caps.terminalEnabled || connected);
    return {
      id: r.id,
      name: r.name || r.id,
      hostname: r.hostname || '',
      status: r.status || (r.is_online ? 'online' : 'offline'),
      isOnline: Boolean(r.is_online),
      restartState: r.restartState || null,
      terminalEnabled: enabled,
      terminalConnected: connected,
      terminalBlockedReason: caps.terminalBlockedReason || '',
      activeSessions: Number(caps.terminalActiveSessions || 0),
      maxSessions: Number(caps.terminalMaxSessions || 2),
      projects: Array.isArray(caps.projects) ? caps.projects : [],
      projectPaths: caps.projectPaths && typeof caps.projectPaths === 'object' ? caps.projectPaths : {},
      projectsDir: caps.projectsDir || '',
    };
  });
}

export function shouldAutoConnectNewTab(existingTabs, runner) {
  if (!runner?.isOnline || !runner?.terminalConnected) return false;
  if (!Array.isArray(existingTabs) || existingTabs.length === 0) return false;
  return existingTabs.some((tab) => Boolean(tab?.connected));
}

export function hasActiveTerminalTab(tabs, excludeTabId = '') {
  if (!Array.isArray(tabs) || tabs.length === 0) return false;
  return tabs.some(
    (tab) => tab && tab.id !== excludeTabId && Boolean(tab.connected || tab.connecting)
  );
}

export function computeGraceExpiresAtMs(payload, nowMs = Date.now()) {
  if (!payload || typeof payload !== 'object') return 0;
  const active = Boolean(payload.stepUpGraceActive ?? payload.active);
  if (!active) return 0;
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const rawRem = payload.stepUpGraceRemainingSeconds ?? payload.remainingSeconds;
  const remSecs = Number(rawRem);
  if (Number.isFinite(remSecs) && remSecs > 0) {
    return now + Math.ceil(remSecs) * 1000;
  }
  const rawIso = payload.stepUpGraceExpiresAt ?? payload.expiresAt;
  if (rawIso) {
    const parsed = Date.parse(String(rawIso));
    if (Number.isFinite(parsed) && parsed > now) return parsed;
  }
  return 0;
}

export function formatTerminalGracePill({ expiresAtMs = 0, nowMs = Date.now() } = {}) {
  const exp = Number(expiresAtMs);
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  if (!Number.isFinite(exp) || exp <= now) {
    return {
      visible: false,
      remainingSeconds: 0,
      remainingMinutes: 0,
      label: '',
      title: '',
    };
  }
  const remainingSeconds = Math.max(1, Math.ceil((exp - now) / 1000));
  const remainingMinutes = Math.max(1, Math.ceil(remainingSeconds / 60));
  const label = remainingSeconds < 60 ? '<1m' : `${remainingMinutes}m`;
  return {
    visible: true,
    remainingSeconds,
    remainingMinutes,
    label,
    title: `Terminal step-up unlocked (${label} left) — click to lock now`,
  };
}

export function formatGraceConnectStatusLine(remainingSeconds) {
  const secs = Math.max(0, Math.floor(Number(remainingSeconds) || 0));
  const timeDetail =
    secs > 0 ? ` · ${secs < 60 ? '<1m' : `${Math.ceil(secs / 60)}m`} left` : '';
  return `\x1b[90m[Connected via verified step-up grace session${timeDetail} — click header lock pill to lock]\x1b[0m`;
}

export function formatTargetPillLabel({ runner = null, project = '', showRunner = false } = {}) {
  if (!runner) return 'No runner';
  const projLabel = String(project || 'general').trim() || 'general';
  if (showRunner) {
    return `${runner.name || runner.id} · ${projLabel}`;
  }
  return projLabel;
}

export function collectProjectSlugs(runner, stateProjects = []) {
  const paths = runner?.projectPaths || {};
  const slugs = new Set(Object.keys(paths));
  for (const p of stateProjects || []) {
    if (p?.slug) slugs.add(p.slug);
  }
  if (slugs.size === 0) slugs.add('general');
  return Array.from(slugs).sort((a, b) => {
    if (a === 'general') return -1;
    if (b === 'general') return 1;
    return a.localeCompare(b);
  });
}

export function renderTerminalTabsHtml(tabs = [], activeTabId = '', { maxSessions = 2 } = {}) {
  const safeMax = Math.max(1, Number(maxSessions) || 2);
  const items = tabs
    .map((tab) => {
      const isActive = tab.id === activeTabId;
      const dotClass = tab.connected
        ? 'ok'
        : tab.connecting
          ? 'warn'
          : tab.statusClass === 'danger'
            ? 'danger'
            : 'idle';
      const titleText = tab.project ? `${tab.label} · ${tab.project}` : tab.label;
      return `
        <div class="term-tab${isActive ? ' active' : ''}" role="tab" aria-selected="${isActive ? 'true' : 'false'}" data-term-tab="${escapeHtml(tab.id)}" title="${escapeHtml(titleText)}">
          <button type="button" class="term-tab-btn" data-term-tab-select="${escapeHtml(tab.id)}">
            <span class="term-dot ${dotClass}" aria-hidden="true"></span>
            <span class="term-tab-label">${escapeHtml(tab.label)}</span>
          </button>
          ${
            tabs.length > 1 || tab.connected || tab.connecting
              ? `<button type="button" class="term-tab-close" data-term-tab-close="${escapeHtml(tab.id)}" title="Close ${escapeHtml(tab.label)}" aria-label="Close ${escapeHtml(tab.label)}">×</button>`
              : ''
          }
        </div>
      `;
    })
    .join('');

  const atLimit = tabs.length >= safeMax;
  const addBtn = `
    <button
      type="button"
      class="term-tab-add"
      id="btnTerminalNewTab"
      ${atLimit ? 'disabled' : ''}
      title="${atLimit ? `Maximum ${safeMax} concurrent shell tabs for this runner` : `New shell tab (${tabs.length}/${safeMax})`}"
      aria-label="New shell tab"
    >+</button>
  `;
  return items + addBtn;
}

export function renderTargetPopoverHtml({
  runners = [],
  selectedRunnerId = '',
  selectedProject = '',
  stateProjects = [],
  connected = false,
  connecting = false,
  cwd = '',
} = {}) {
  const showRunnerPicker = runners.length > 1;
  const selectedRunner =
    runners.find((r) => r.id === selectedRunnerId) ||
    runners.find((r) => r.isOnline && r.terminalConnected) ||
    runners[0] ||
    null;

  let runnerSection = '';
  if (showRunnerPicker) {
    const runnerRows = runners
      .map((r) => {
        const active = selectedRunner && r.id === selectedRunner.id;
        const rsStatus = r.restartState?.status || '';
        const dotClass = !r.isOnline
          ? 'idle'
          : rsStatus === 'restarting' || rsStatus === 'draining'
            ? 'warn'
            : r.terminalConnected
              ? 'ok'
              : 'danger';
        const meta = !r.isOnline
          ? 'offline'
          : rsStatus === 'draining'
            ? 'draining…'
            : rsStatus === 'restarting'
              ? 'restarting…'
              : r.terminalConnected
                ? `${r.activeSessions}/${r.maxSessions} active`
                : r.terminalBlockedReason === 'root_forbidden'
                  ? 'blocked (root)'
                  : r.terminalEnabled
                    ? 'connecting…'
                    : 'disabled';
        return `
          <button type="button" class="term-popover-item${active ? ' active' : ''}" data-term-pick-runner="${escapeHtml(r.id)}">
            <span class="term-popover-item-main">
              <span class="term-dot ${dotClass}" aria-hidden="true"></span>
              <span class="term-popover-item-label">${escapeHtml(r.name)}</span>
            </span>
            <span class="term-popover-item-meta">${escapeHtml(meta)}</span>
          </button>
        `;
      })
      .join('');
    runnerSection = `
      <div class="term-popover-section">
        <div class="term-popover-heading">Host Runner</div>
        <div class="term-popover-list">${runnerRows}</div>
      </div>
    `;
  } else if (selectedRunner) {
    const statusNote = !selectedRunner.isOnline
      ? 'offline'
      : selectedRunner.terminalConnected
        ? `ready (${selectedRunner.activeSessions}/${selectedRunner.maxSessions})`
        : selectedRunner.terminalBlockedReason === 'root_forbidden'
          ? 'blocked: running as root'
          : selectedRunner.terminalEnabled
            ? 'relay connecting…'
            : 'terminal disabled';
    runnerSection = `
      <div class="term-popover-meta-line">
        <span class="muted small">Host: <strong>${escapeHtml(selectedRunner.name)}</strong> · ${escapeHtml(statusNote)}</span>
      </div>
    `;
  } else {
    runnerSection = `
      <div class="term-popover-meta-line">
        <span class="muted small">No host runners connected.</span>
      </div>
    `;
  }

  const slugs = collectProjectSlugs(selectedRunner, stateProjects);
  const projectRows = slugs
    .map((slug) => {
      const mappedPath = resolveProjectDirectory(selectedRunner, slug);
      const isSelected = slug === selectedProject;
      const canLiveCd = connected && Boolean(mappedPath) && !isSelected;
      const badge = canLiveCd
        ? '<span class="term-cd-badge">cd</span>'
        : !mappedPath
          ? '<span class="term-popover-item-meta">unmapped</span>'
          : '';
      return `
        <button type="button" class="term-popover-item${isSelected ? ' active' : ''}" data-term-pick-project="${escapeHtml(slug)}" title="${escapeHtml(mappedPath || slug)}">
          <span class="term-popover-item-col">
            <span class="term-popover-item-label">${escapeHtml(slug)}</span>
            ${mappedPath ? `<span class="term-popover-item-path">${escapeHtml(mappedPath)}</span>` : ''}
          </span>
          ${badge}
        </button>
      `;
    })
    .join('');

  const cwdLine =
    connected && cwd
      ? `<div class="term-popover-cwd" title="${escapeHtml(cwd)}"><code>${escapeHtml(cwd)}</code></div>`
      : '';

  const actionBtn =
    connected || connecting
      ? '<button type="button" class="btn btn-danger-ghost btn-xs" data-term-action="disconnect">Disconnect Tab</button>'
      : '<button type="button" class="btn btn-primary btn-xs" data-term-action="connect">Connect Shell</button>';

  return `
    ${runnerSection}
    <div class="term-popover-section">
      <div class="term-popover-heading">
        <span>Project Directory</span>
        ${connected ? '<span class="term-popover-hint">click to live cd</span>' : ''}
      </div>
      <div class="term-popover-list term-popover-scroll">${projectRows}</div>
    </div>
    ${cwdLine}
    <div class="term-popover-footer">
      ${actionBtn}
    </div>
  `;
}

export function renderQuickSnippetsHtml(
  snippets = TERMINAL_QUICK_SNIPPETS,
  { connected = false } = {}
) {
  const rows = (Array.isArray(snippets) ? snippets : [])
    .map(
      (s) => `
      <div class="term-snippet-row">
        <button
          type="button"
          class="term-snippet-run"
          data-snippet-run="${escapeHtml(s.id)}"
          title="${connected ? `Run: ${escapeHtml(s.command)}` : `Connect to run: ${escapeHtml(s.command)}`}"
        >
          <span class="term-snippet-label">${escapeHtml(s.label)}</span>
          <code class="term-snippet-cmd">${escapeHtml(s.command)}</code>
        </button>
        <button
          type="button"
          class="term-snippet-insert"
          data-snippet-insert="${escapeHtml(s.id)}"
          title="Insert without pressing Enter"
          aria-label="Insert ${escapeHtml(s.label)} without running"
        >↵</button>
      </div>
    `
    )
    .join('');

  return `
    <div class="term-popover-heading">
      <span>Quick Snippets</span>
      <span class="term-popover-hint">${connected ? 'click to run' : 'connect first'}</span>
    </div>
    <div class="term-snippet-list">${rows}</div>
  `;
}

export function detectActiveProjectAgents(runnersDash, projectSlug) {
  const cleanProject = String(projectSlug || '').trim().toLowerCase();
  if (!cleanProject) return [];
  const active = Array.isArray(runnersDash?.active) ? runnersDash.active : [];
  return active.filter((s) => {
    const status = String(s?.status || '').toLowerCase();
    if (status !== 'running' && status !== 'waiting_approval') return false;
    const proj = String(s?.project || s?.project_slug || '').trim().toLowerCase();
    return proj === cleanProject;
  });
}

export function renderTerminalBusyBannerHtml(activeSessions, projectSlug) {
  if (!Array.isArray(activeSessions) || activeSessions.length === 0) return '';
  const summary = activeSessions
    .slice(0, 3)
    .map((s) => {
      const id = escapeHtml(s.item_id || s.id || 'session');
      const action = escapeHtml(s.action || 'agent');
      const harness = s.harness ? ` · ${escapeHtml(s.harness)}` : '';
      return `<strong>${id}</strong> (${action}${harness})`;
    })
    .join(', ');
  const extra = activeSessions.length > 3 ? ` +${activeSessions.length - 3} more` : '';
  return `
    <span class="term-busy-icon">⚠</span>
    <span>
      Active agent running on <code>${escapeHtml(projectSlug)}</code>: ${summary}${extra}.
      Avoid editing tracked files or switching git branches in this repo while it runs.
    </span>
  `;
}

function formatAuditDuration(startedAt, endedAt) {
  const start = Date.parse(startedAt || '');
  if (!Number.isFinite(start)) return '—';
  const end = endedAt ? Date.parse(endedAt) : Date.now();
  if (!Number.isFinite(end) || end < start) return '—';
  const secs = Math.floor((end - start) / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  if (mins < 60) return `${mins}m ${rem}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

function formatAuditTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function renderTerminalAuditHtml(sessions, { compact = false } = {}) {
  const list = Array.isArray(sessions) ? sessions : [];
  if (list.length === 0) {
    return '<div class="muted small">No Web Terminal sessions recorded yet.</div>';
  }
  const rows = list
    .map((s) => {
      const isActive = s.status === 'active' && !s.ended_at;
      const badgeClass = isActive ? 'sec-badge-ok' : 'sec-badge-neutral';
      const statusText = isActive ? 'Active' : s.close_reason || 'closed';
      const user = escapeHtml(s.username || s.user || 'admin');
      const ip = escapeHtml(s.ip || 'unknown');
      const runner = escapeHtml(s.runner_id || '');
      const cwd = escapeHtml(s.cwd || s.project_slug || '~');
      const started = escapeHtml(formatAuditTime(s.started_at));
      const duration = escapeHtml(formatAuditDuration(s.started_at, s.ended_at));
      const exitTag =
        s.exit_code !== null && s.exit_code !== undefined
          ? `<span class="label-chip">exit ${escapeHtml(String(s.exit_code))}</span>`
          : '';
      return `
        <div class="term-audit-row${compact ? ' compact' : ''}">
          <div class="term-audit-main">
            <span class="sec-badge ${badgeClass}">${escapeHtml(statusText)}</span>
            <strong>${user}</strong>
            <span class="muted small">(${ip})</span>
            <span class="label-chip">${runner}</span>
            <code class="term-audit-cwd" title="${cwd}">${cwd}</code>
            ${exitTag}
          </div>
          <div class="term-audit-meta muted small">
            ${started} · ${duration}
          </div>
        </div>
      `;
    })
    .join('');
  return `<div class="term-audit-list">${rows}</div>`;
}

/**
 * Handoff v2 Web Terminal UI Controller & Helpers (FEAT-022)
 *
 * Uses self-hosted vendored @xterm/xterm + @xterm/addon-fit ESM modules from
 * public/vendor/ (zero third-party CDN, strict CSP compliant).
 */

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

const KEY_SEQ_MAP = new Map(MOBILE_TERMINAL_KEYS.map((k) => [k.id, k.seq]));
const TERMINAL_HEIGHT_STORAGE_KEY = 'handoff_terminal_height_px';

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

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function encodeTerminalKeySequence(keyId) {
  return KEY_SEQ_MAP.get(String(keyId || '').trim().toLowerCase()) || '';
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

function getXtermTheme() {
  const isLight = document.documentElement.dataset.theme === 'light';
  if (isLight) {
    return {
      background: '#f8fafc',
      foreground: '#0f172a',
      cursor: '#4f46e5',
      selectionBackground: 'rgba(99, 102, 241, 0.25)',
    };
  }
  return {
    background: '#0b0e14',
    foreground: '#e5e7eb',
    cursor: '#818cf8',
    selectionBackground: 'rgba(99, 102, 241, 0.35)',
  };
}

let xtermModulesPromise = null;
async function loadVendoredXterm() {
  if (!xtermModulesPromise) {
    xtermModulesPromise = Promise.all([
      import('../vendor/xterm.mjs'),
      import('../vendor/addon-fit.mjs'),
    ]).then(([xtermMod, fitMod]) => ({
      Terminal: xtermMod.Terminal,
      FitAddon: fitMod.FitAddon,
    }));
  }
  return xtermModulesPromise;
}

export function createTerminalController({
  api,
  getState,
  showToast,
  openModal,
  closeModal,
  onOpenSecuritySettings = null,
}) {
  const el = (id) => document.getElementById(id);

  let isOpen = false;
  let isCollapsed = false;
  let isMaximized = false;
  let customHeightPx = null;
  try {
    const savedHeight = Number(localStorage.getItem(TERMINAL_HEIGHT_STORAGE_KEY));
    if (Number.isFinite(savedHeight) && savedHeight >= 180) {
      customHeightPx = savedHeight;
    }
  } catch {
    // Ignore storage errors
  }
  let term = null;
  let fitAddon = null;
  let resizeObserver = null;
  let ws = null;
  let keepaliveTimer = null;
  let connected = false;
  let connecting = false;
  let activeRunnerId = '';
  let activeProject = '';
  let latestReadiness = null;
  let pendingStepUpTarget = null;
  let lastRunnerOptionsSig = '';

  function setStatus(label, stateClass = 'idle') {
    const pill = el('terminalStatusPill');
    if (!pill) return;
    pill.textContent = label;
    pill.className = `term-status-pill ${stateClass}`;
  }

  function updateButtons() {
    const connectBtn = el('btnTerminalConnect');
    const disconnectBtn = el('btnTerminalDisconnect');
    const runnerSel = el('terminalRunnerSelect');
    const projectSel = el('terminalProjectSelect');
    if (connectBtn) {
      connectBtn.classList.toggle('hidden', connected || connecting);
      connectBtn.disabled = connecting;
    }
    if (disconnectBtn) {
      disconnectBtn.classList.toggle('hidden', !connected && !connecting);
    }
    if (runnerSel) runnerSel.disabled = connected || connecting;
    if (projectSel) projectSel.disabled = connected || connecting;
  }

  function updateBusyBanner() {
    const banner = el('terminalBusyBanner');
    if (!banner) return;
    const state = getState();
    const projectSlug = el('terminalProjectSelect')?.value || activeProject || '';
    const selectedRunnerId = activeRunnerId || el('terminalRunnerSelect')?.value || '';
    const selectedRunner = getTerminalEligibleRunners(state?.runners).find((r) => r.id === selectedRunnerId);
    const rsStatus = selectedRunner?.restartState?.status || '';
    const restartWarning =
      selectedRunner && (rsStatus === 'draining' || rsStatus === 'restarting')
        ? `<span class="term-busy-icon">↻</span><span>Runner <strong>${escapeHtml(selectedRunner.name)}</strong> is ${rsStatus === 'draining' ? 'draining for restart' : 'restarting'} — active terminal sessions will disconnect briefly.</span>`
        : '';
    const activeAgents = detectActiveProjectAgents(state?.runners, projectSlug);
    const agentHtml = renderTerminalBusyBannerHtml(activeAgents, projectSlug);
    const html = restartWarning || agentHtml;
    if (html) {
      banner.innerHTML = html;
      banner.classList.remove('hidden');
    } else {
      banner.innerHTML = '';
      banner.classList.add('hidden');
    }
  }

  function populateProjectOptions(runnerId, preferredProject = '') {
    const projectSel = el('terminalProjectSelect');
    if (!projectSel) return;
    const state = getState();
    const runners = getTerminalEligibleRunners(state?.runners);
    const runner = runners.find((r) => r.id === runnerId) || runners[0];
    const paths = runner?.projectPaths || {};
    const slugs = new Set(Object.keys(paths));
    for (const p of state?.projects || []) {
      if (p?.slug) slugs.add(p.slug);
    }
    if (slugs.size === 0) slugs.add('general');

    const prev = preferredProject || projectSel.value || (state?.project && state.project !== 'all' ? state.project : '');
    const sorted = Array.from(slugs).sort((a, b) => {
      if (a === 'general') return -1;
      if (b === 'general') return 1;
      return a.localeCompare(b);
    });

    projectSel.innerHTML = sorted
      .map((slug) => {
        const mappedPath = paths[slug];
        const label = mappedPath ? `${slug} — ${mappedPath}` : slug;
        return `<option value="${escapeHtml(slug)}">${escapeHtml(label)}</option>`;
      })
      .join('');

    if (prev && sorted.includes(prev)) {
      projectSel.value = prev;
    } else if (sorted.length > 0) {
      projectSel.value = sorted[0];
    }
    updateBusyBanner();
  }

  function populateRunnerOptions(preferredRunnerId = '') {
    const runnerSel = el('terminalRunnerSelect');
    if (!runnerSel) return;
    const state = getState();
    const runners = getTerminalEligibleRunners(state?.runners);
    const prev = preferredRunnerId || runnerSel.value;

    if (runners.length === 0) {
      if (lastRunnerOptionsSig !== '__empty__') {
        runnerSel.innerHTML = '<option value="">No runners connected</option>';
        lastRunnerOptionsSig = '__empty__';
      }
      populateProjectOptions('');
      return;
    }

    const optionItems = runners.map((r) => {
      const rsStatus = r.restartState?.status || '';
      const tag = !r.isOnline
        ? 'offline'
        : rsStatus === 'restarting' || rsStatus === 'draining'
          ? rsStatus === 'draining'
            ? 'draining…'
            : 'restarting…'
          : r.terminalConnected
            ? `terminal ready (${r.activeSessions}/${r.maxSessions})`
            : r.terminalBlockedReason === 'root_forbidden'
              ? 'blocked: running as root'
              : r.terminalEnabled
                ? 'relay connecting…'
                : 'terminal disabled';
      return { id: r.id, label: `${r.name} (${tag})` };
    });

    const sig = optionItems.map((o) => `${o.id}::${o.label}`).join('|');
    const changed = sig !== lastRunnerOptionsSig;
    if (changed) {
      runnerSel.innerHTML = optionItems
        .map((o) => `<option value="${escapeHtml(o.id)}">${escapeHtml(o.label)}</option>`)
        .join('');
      lastRunnerOptionsSig = sig;
    }

    const best =
      (prev && runners.find((r) => r.id === prev)) ||
      runners.find((r) => r.isOnline && r.terminalConnected) ||
      runners.find((r) => r.isOnline) ||
      runners[0];
    if (best && (changed || preferredRunnerId || runnerSel.value !== best.id)) {
      runnerSel.value = best.id;
      populateProjectOptions(best.id);
    }
  }

  async function ensureTerminalMounted() {
    const host = el('terminalViewport');
    if (!host) return null;
    if (!term) {
      const { Terminal, FitAddon } = await loadVendoredXterm();
      term = new Terminal({
        cursorBlink: true,
        fontSize: window.innerWidth <= 640 ? 12 : 13,
        fontFamily: 'var(--mono), "JetBrains Mono", "Fira Code", Menlo, Consolas, monospace',
        scrollback: 3000,
        theme: getXtermTheme(),
      });
      fitAddon = new FitAddon();
      term.loadAddon(fitAddon);
      term.open(host);
      term.onData((data) => {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'input', data }));
        }
      });
      term.writeln('\x1b[90mHandoff Hardened Web Terminal ready. Select a runner & project and click Connect.\x1b[0m');

      if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(() => fitAndSendResize());
        resizeObserver.observe(host);
      }
      window.addEventListener('resize', fitAndSendResize);
    } else {
      term.options.theme = getXtermTheme();
    }
    fitAndSendResize();
    return term;
  }

  function fitAndSendResize() {
    if (!term || !fitAddon || !isOpen || isCollapsed) return;
    try {
      fitAddon.fit();
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
      }
    } catch {
      // Ignore layout race before visible
    }
  }

  function stopKeepalive() {
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
  }

  function disconnect(reason = 'client_closed', silent = false) {
    stopKeepalive();
    if (ws) {
      const socket = ws;
      ws = null;
      try {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'close', reason }));
        }
        socket.close(1000, reason);
      } catch {
        // Ignore
      }
    }
    const wasActive = connected || connecting;
    connected = false;
    connecting = false;
    setStatus('Disconnected', 'idle');
    updateButtons();
    if (wasActive && !silent && term) {
      term.writeln(`\r\n\x1b[33m[Disconnected: ${reason}]\x1b[0m`);
    }
  }

  async function openStepUpFlow() {
    const runnerId = el('terminalRunnerSelect')?.value || '';
    const project = el('terminalProjectSelect')?.value || '';
    if (!runnerId) {
      showToast('Select an online host runner first.', 'error');
      return;
    }

    const state = getState();
    const runner = getTerminalEligibleRunners(state?.runners).find((r) => r.id === runnerId);
    if (runner && !runner.isOnline) {
      showToast(`Runner "${runner.name}" is currently offline.`, 'error');
      return;
    }
    if (runner && ['draining', 'restarting'].includes(runner.restartState?.status)) {
      showToast(`Runner "${runner.name}" is restarting — wait a few seconds and try again.`, 'info');
      return;
    }
    if (runner && !runner.terminalConnected) {
      const hint =
        runner.terminalBlockedReason === 'root_forbidden'
          ? 'Runner refused Web Terminal because it is running as root.'
          : runner.terminalEnabled
            ? 'Web Terminal relay is still connecting — wait a few seconds and retry.'
            : 'Enable HANDOFF_ENABLE_TERMINAL=true on the host runner and restart it.';
      showToast(hint, 'error');
      return;
    }

    let readiness;
    try {
      readiness = await api.getTerminalReadiness();
    } catch (err) {
      showToast(err.message || 'Failed to check Web Terminal readiness.', 'error');
      return;
    }
    latestReadiness = readiness;

    const errEl = el('terminalStepUpError');
    const blockedEl = el('terminalStepUpBlocked');
    const formEl = el('terminalStepUpForm');
    const metaEl = el('terminalStepUpMeta');
    const pwField = el('terminalStepUpPasswordField');
    const totpField = el('terminalStepUpTotpField');
    const pwInput = el('terminalStepUpPassword');
    const totpInput = el('terminalStepUpTotp');

    if (errEl) errEl.textContent = '';
    if (pwInput) pwInput.value = '';
    if (totpInput) totpInput.value = '';

    pendingStepUpTarget = {
      runnerId,
      project,
      cwd: runner?.projectPaths?.[project] || '',
    };

    if (metaEl) {
      metaEl.innerHTML = `Runner: <strong>${escapeHtml(runner?.name || runnerId)}</strong> · Project: <code>${escapeHtml(project || 'general')}</code>`;
    }

    if (!readiness.ready) {
      if (blockedEl) {
        blockedEl.innerHTML = `
          <strong>Web Terminal Blocked (Fail-Closed)</strong>
          <div>${escapeHtml(readiness.reason || 'Security prerequisites not met.')}</div>
        `;
        blockedEl.classList.remove('hidden');
      }
      formEl?.classList.add('hidden');
      openModal('terminalStepUpModal');
      return;
    }

    blockedEl?.classList.add('hidden');
    formEl?.classList.remove('hidden');

    const useTotp = readiness.stepUpMethod === 'totp' || Boolean(readiness.totpEnabled);
    if (totpField) totpField.classList.toggle('hidden', !useTotp);
    if (pwField) pwField.classList.toggle('hidden', useTotp);
    if (totpInput) totpInput.required = useTotp;
    if (pwInput) pwInput.required = !useTotp;

    openModal('terminalStepUpModal');
    setTimeout(() => {
      (useTotp ? totpInput : pwInput)?.focus();
    }, 30);
  }

  async function connectWithTicket({ runnerId, project, cwd, ticket }) {
    await ensureTerminalMounted();
    disconnect('reconnecting', true);

    connecting = true;
    activeRunnerId = runnerId;
    activeProject = project;
    setStatus('Connecting…', 'warn');
    updateButtons();
    updateBusyBanner();

    const cols = term?.cols || 80;
    const rows = term?.rows || 24;
    const wsUrl = buildTerminalWsUrl(window.location, {
      runnerId,
      ticket,
      project,
      cwd,
      cols,
      rows,
    });

    const socket = new WebSocket(wsUrl);
    ws = socket;
    let exitFrameSeen = false;

    socket.addEventListener('open', () => {
      if (ws !== socket) return;
      setStatus('Starting shell…', 'warn');
      stopKeepalive();
      keepaliveTimer = setInterval(() => {
        if (ws === socket && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
        }
      }, 25_000);
    });

    socket.addEventListener('message', (event) => {
      if (ws !== socket) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'ready') {
        connecting = false;
        connected = true;
        setStatus(`Connected · ${msg.cwd || project || runnerId}`, 'ok');
        updateButtons();
        term?.reset();
        term?.focus();
        fitAndSendResize();
        return;
      }

      if (msg.type === 'output' && typeof msg.data === 'string') {
        term?.write(msg.data);
        return;
      }

      if (msg.type === 'ping') {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'pong', ts: msg.ts || Date.now() }));
        }
        return;
      }

      if (msg.type === 'error') {
        const message = msg.message || 'Terminal error';
        term?.writeln(`\r\n\x1b[31m[Error: ${message}]\x1b[0m`);
        showToast(message, 'error');
        return;
      }

      if (msg.type === 'exit') {
        exitFrameSeen = true;
        const reason = msg.reason || 'process_exit';
        const codeText = msg.code !== null && msg.code !== undefined ? ` (exit ${msg.code})` : '';
        term?.writeln(`\r\n\x1b[33m[Session ended: ${reason}${codeText}]\x1b[0m`);
      }
    });

    socket.addEventListener('close', (ev) => {
      if (ws !== socket) return;
      stopKeepalive();
      ws = null;
      connected = false;
      connecting = false;
      setStatus('Disconnected', 'idle');
      updateButtons();
      if (!exitFrameSeen && ev.code !== 1000) {
        const detail = ev.reason || `WebSocket closed (${ev.code})`;
        term?.writeln(`\r\n\x1b[31m[Connection closed: ${detail}]\x1b[0m`);
      }
    });

    socket.addEventListener('error', () => {
      if (ws !== socket) return;
      setStatus('Connection Error', 'danger');
    });
  }

  function renderDrawerState() {
    const drawer = el('terminalDrawer');
    const collapseBtn = el('btnTerminalCollapse');
    const maxBtn = el('btnTerminalMaximize');
    if (!drawer) return;
    drawer.classList.toggle('hidden', !isOpen);
    drawer.classList.toggle('collapsed', isCollapsed);
    drawer.classList.toggle('maximized', isMaximized && !isCollapsed);
    drawer.setAttribute('aria-hidden', String(!isOpen));
    if (!isCollapsed && !isMaximized && customHeightPx !== null) {
      drawer.style.height = `${clampTerminalDrawerHeight(customHeightPx, window.innerHeight)}px`;
    } else {
      drawer.style.height = '';
    }
    if (collapseBtn) {
      collapseBtn.textContent = isCollapsed ? '▲' : '▼';
      collapseBtn.title = isCollapsed ? 'Expand terminal' : 'Collapse terminal';
    }
    if (maxBtn) {
      maxBtn.textContent = isMaximized ? '❐' : '▢';
      maxBtn.title = isMaximized ? 'Restore drawer height' : 'Maximize terminal drawer';
    }
    if (isOpen && !isCollapsed) {
      setTimeout(() => fitAndSendResize(), 40);
    }
  }

  async function open({ runnerId = '', project = '', autoPromptConnect = false } = {}) {
    isOpen = true;
    isCollapsed = false;
    populateRunnerOptions(runnerId);
    populateProjectOptions(el('terminalRunnerSelect')?.value || runnerId || '', project);
    if (project) {
      const sel = el('terminalProjectSelect');
      if (sel && Array.from(sel.options).some((o) => o.value === project)) {
        sel.value = project;
      }
    }
    updateBusyBanner();
    updateButtons();
    renderDrawerState();
    await ensureTerminalMounted();
    if (autoPromptConnect && !connected && !connecting) {
      openStepUpFlow();
    }
  }

  function close() {
    if (connected || connecting) {
      disconnect('drawer_closed', true);
    }
    isOpen = false;
    isCollapsed = false;
    isMaximized = false;
    renderDrawerState();
  }

  function syncTheme() {
    if (term) {
      term.options.theme = getXtermTheme();
    }
  }

  function syncRunners() {
    if (!connected && !connecting) {
      populateRunnerOptions();
    }
    updateBusyBanner();
  }

  function bindEvents() {
    el('terminalRunnerSelect')?.addEventListener('change', (e) => {
      populateProjectOptions(e.target.value);
    });

    el('terminalProjectSelect')?.addEventListener('change', () => {
      updateBusyBanner();
    });

    el('btnTerminalConnect')?.addEventListener('click', () => {
      openStepUpFlow();
    });

    el('btnTerminalDisconnect')?.addEventListener('click', () => {
      disconnect('user_disconnected');
    });

    el('btnTerminalCollapse')?.addEventListener('click', () => {
      isCollapsed = !isCollapsed;
      renderDrawerState();
    });

    el('btnTerminalMaximize')?.addEventListener('click', () => {
      isCollapsed = false;
      isMaximized = !isMaximized;
      renderDrawerState();
    });

    el('btnTerminalClose')?.addEventListener('click', () => {
      close();
    });

    // Drag-to-resize terminal drawer height (desktop mouse + mobile touch)
    const resizeHandle = el('terminalResizeHandle');
    if (resizeHandle) {
      let dragging = false;
      let dragStartY = 0;
      let dragStartHeight = 0;
      let dragRafId = null;

      const scheduleFit = () => {
        if (dragRafId !== null) return;
        dragRafId = requestAnimationFrame(() => {
          dragRafId = null;
          fitAndSendResize();
        });
      };

      const finishDrag = (e) => {
        if (!dragging) return;
        dragging = false;
        const drawer = el('terminalDrawer');
        drawer?.classList.remove('resizing');
        try {
          if (e?.pointerId !== undefined && resizeHandle.hasPointerCapture?.(e.pointerId)) {
            resizeHandle.releasePointerCapture(e.pointerId);
          }
        } catch {
          // Ignore pointer capture errors
        }
        if (customHeightPx !== null) {
          try {
            localStorage.setItem(TERMINAL_HEIGHT_STORAGE_KEY, String(customHeightPx));
          } catch {
            // Ignore storage errors
          }
        }
        fitAndSendResize();
      };

      resizeHandle.addEventListener('pointerdown', (e) => {
        if (e.button !== undefined && e.button !== 0) return;
        const drawer = el('terminalDrawer');
        if (!drawer || isCollapsed) return;
        e.preventDefault();
        dragging = true;
        dragStartY = e.clientY;
        dragStartHeight = drawer.getBoundingClientRect().height;
        isMaximized = false;
        drawer.classList.remove('maximized');
        drawer.classList.add('resizing');
        try {
          resizeHandle.setPointerCapture?.(e.pointerId);
        } catch {
          // Ignore
        }
      });

      resizeHandle.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        const drawer = el('terminalDrawer');
        if (!drawer) return;
        const deltaY = dragStartY - e.clientY;
        const nextHeight = clampTerminalDrawerHeight(dragStartHeight + deltaY, window.innerHeight);
        customHeightPx = nextHeight;
        drawer.style.height = `${nextHeight}px`;
        scheduleFit();
      });

      resizeHandle.addEventListener('pointerup', finishDrag);
      resizeHandle.addEventListener('pointercancel', finishDrag);

      resizeHandle.addEventListener('dblclick', () => {
        customHeightPx = null;
        isMaximized = false;
        try {
          localStorage.removeItem(TERMINAL_HEIGHT_STORAGE_KEY);
        } catch {
          // Ignore
        }
        renderDrawerState();
      });
    }

    el('btnTerminalStepUpSecurity')?.addEventListener('click', () => {
      closeModal('terminalStepUpModal');
      if (typeof onOpenSecuritySettings === 'function') onOpenSecuritySettings();
    });

    el('terminalStepUpForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!pendingStepUpTarget) return;
      const errEl = el('terminalStepUpError');
      const pwInput = el('terminalStepUpPassword');
      const totpInput = el('terminalStepUpTotp');
      const submitBtn = el('btnTerminalStepUpSubmit');
      if (errEl) errEl.textContent = '';

      const useTotp = latestReadiness?.stepUpMethod === 'totp' || Boolean(latestReadiness?.totpEnabled);
      const rawCode = String(totpInput?.value || '').trim();
      const isRecovery = rawCode.includes('-') || rawCode.length > 8;
      const payload = {
        runnerId: pendingStepUpTarget.runnerId,
        project: pendingStepUpTarget.project,
      };
      if (useTotp) {
        if (isRecovery) payload.recoveryCode = rawCode;
        else payload.totpCode = rawCode;
      } else {
        payload.password = pwInput?.value || '';
      }

      if (submitBtn) submitBtn.disabled = true;
      try {
        const res = await api.requestTerminalTicket(payload);
        // Immediately scrub sensitive fields from DOM
        if (pwInput) pwInput.value = '';
        if (totpInput) totpInput.value = '';
        closeModal('terminalStepUpModal');
        await connectWithTicket({
          runnerId: pendingStepUpTarget.runnerId,
          project: pendingStepUpTarget.project,
          cwd: pendingStepUpTarget.cwd,
          ticket: res.ticket,
        });
      } catch (err) {
        if (errEl) errEl.textContent = err.message || 'Verification failed.';
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    // Mobile / Touch Shortcut Key Bar
    const keyBar = el('terminalKeyBar');
    if (keyBar) {
      keyBar.innerHTML = MOBILE_TERMINAL_KEYS.map(
        (k) =>
          `<button type="button" class="term-key-btn" data-term-key="${escapeHtml(k.id)}" title="${escapeHtml(k.title)}">${escapeHtml(k.label)}</button>`
      ).join('');
      keyBar.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-term-key]');
        if (!btn) return;
        const seq = encodeTerminalKeySequence(btn.dataset.termKey);
        if (!seq) return;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'input', data: seq }));
        }
        term?.focus();
      });
    }
  }

  return {
    open,
    close,
    disconnect,
    syncRunners,
    syncTheme,
    bindEvents,
    isOpen: () => isOpen,
    isConnected: () => connected,
  };
}

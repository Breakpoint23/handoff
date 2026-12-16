/**
 * Handoff v2 Web Terminal UI Controller (FEAT-022 / FEAT-033 / FEAT-032)
 *
 * Uses self-hosted vendored @xterm/xterm + fit/search/web-links ESM modules
 * from public/vendor/ (zero third-party CDN, strict CSP compliant).
 */

import {
  MOBILE_TERMINAL_KEYS,
  TERMINAL_QUICK_SNIPPETS,
  TERMINAL_HEIGHT_STORAGE_KEY,
  TERMINAL_RIGHT_DOCK_MIN_VIEWPORT,
  MIN_TERMINAL_FONT_SIZE,
  MAX_TERMINAL_FONT_SIZE,
  escapeHtml,
  clampTerminalDrawerHeight,
  clampTerminalDrawerWidth,
  normalizeTerminalDock,
  readTerminalDock,
  writeTerminalDock,
  resolveEffectiveTerminalDock,
  readTerminalDrawerWidth,
  writeTerminalDrawerWidth,
  clampTerminalFontSize,
  readTerminalFontSize,
  writeTerminalFontSize,
  encodeTerminalKeySequence,
  getTerminalSnippetById,
  shouldAutoShowKeybar,
  isTerminalToggleShortcut,
  isTerminalSearchShortcut,
  formatSearchMatchCount,
  sanitizeExternalHttpUrl,
  openSafeTerminalLink,
  buildSafeCdCommand,
  resolveProjectDirectory,
  chunkTerminalPaste,
  buildTerminalWsUrl,
  getTerminalEligibleRunners,
  shouldAutoConnectNewTab,
  hasActiveTerminalTab,
  computeGraceExpiresAtMs,
  formatTerminalGracePill,
  formatGraceConnectStatusLine,
  formatTargetPillLabel,
  collectProjectSlugs,
  renderTerminalTabsHtml,
  renderTargetPopoverHtml,
  renderQuickSnippetsHtml,
  detectActiveProjectAgents,
  renderTerminalBusyBannerHtml,
  renderTerminalAuditHtml,
} from './modules/terminal-ui.js';

export {
  MOBILE_TERMINAL_KEYS,
  TERMINAL_QUICK_SNIPPETS,
  escapeHtml,
  clampTerminalDrawerHeight,
  clampTerminalDrawerWidth,
  normalizeTerminalDock,
  readTerminalDock,
  writeTerminalDock,
  resolveEffectiveTerminalDock,
  readTerminalDrawerWidth,
  writeTerminalDrawerWidth,
  clampTerminalFontSize,
  encodeTerminalKeySequence,
  buildTerminalWsUrl,
  getTerminalEligibleRunners,
  shouldAutoConnectNewTab,
  hasActiveTerminalTab,
  computeGraceExpiresAtMs,
  formatTerminalGracePill,
  formatGraceConnectStatusLine,
  detectActiveProjectAgents,
  renderTerminalBusyBannerHtml,
  renderTerminalAuditHtml,
  buildSafeCdCommand,
  shouldAutoShowKeybar,
  isTerminalToggleShortcut,
  isTerminalSearchShortcut,
  formatSearchMatchCount,
  sanitizeExternalHttpUrl,
  openSafeTerminalLink,
  chunkTerminalPaste,
};

function getXtermTheme(doc = typeof document !== 'undefined' ? document : null) {
  const isLight = doc?.documentElement?.dataset?.theme === 'light';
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

function getSearchDecorations(doc = typeof document !== 'undefined' ? document : null) {
  const isLight = doc?.documentElement?.dataset?.theme === 'light';
  if (isLight) {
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

let xtermModulesPromise = null;
async function loadVendoredXterm() {
  if (!xtermModulesPromise) {
    xtermModulesPromise = Promise.all([
      import('../vendor/xterm.mjs'),
      import('../vendor/addon-fit.mjs'),
      import('../vendor/addon-search.mjs'),
      import('../vendor/addon-web-links.mjs'),
    ]).then(([xtermMod, fitMod, searchMod, webLinksMod]) => ({
      Terminal: xtermMod.Terminal,
      FitAddon: fitMod.FitAddon,
      SearchAddon: searchMod.SearchAddon,
      WebLinksAddon: webLinksMod.WebLinksAddon,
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
  loadXtermFn = loadVendoredXterm,
  WebSocketClass = typeof WebSocket !== 'undefined' ? WebSocket : null,
  documentRef = typeof document !== 'undefined' ? document : null,
  windowRef = typeof window !== 'undefined' ? window : null,
  nowFn = () => Date.now(),
}) {
  const el = (id) => documentRef?.getElementById?.(id) || null;
  const wsOpenState = () => WebSocketClass?.OPEN ?? 1;

  let isOpen = false;
  let isCollapsed = false;
  let isMaximized = false;
  let isSearchOpenState = false;
  let searchCaseSensitive = false;
  let openPopover = null; // null | 'target' | 'snippets' | 'overflow'
  let keybarOverride = null; // null (auto) | true | false
  let fontSize = readTerminalFontSize();
  let preferredDock = readTerminalDock();
  let customWidthPx = readTerminalDrawerWidth({
    viewportWidth: windowRef?.innerWidth ?? 1440,
  });
  let customHeightPx = null;
  try {
    const savedHeight = Number(localStorage.getItem(TERMINAL_HEIGHT_STORAGE_KEY));
    if (Number.isFinite(savedHeight) && savedHeight >= 180) {
      customHeightPx = savedHeight;
    }
  } catch {
    // Ignore storage errors
  }

  let resizeObserver = null;
  let latestReadiness = null;
  let pendingStepUpTarget = null;
  let graceExpiresAtMs = 0;
  let graceTickTimer = null;
  let pendingRevokePromise = null;
  let graceRevokeInFlight = false;
  let graceSeq = 0;
  let nextTabSeq = 1;
  const tabs = [];
  let activeTabId = '';

  function isTouchViewport() {
    try {
      return Boolean(
        windowRef?.matchMedia?.('(pointer: coarse)')?.matches ||
          (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0)
      );
    } catch {
      return false;
    }
  }

  function stopGraceTimer() {
    if (graceTickTimer) {
      clearInterval(graceTickTimer);
      graceTickTimer = null;
    }
  }

  function isGraceActive() {
    return graceExpiresAtMs > nowFn();
  }

  function renderGracePill() {
    const pillBtn = el('btnTerminalGraceLock');
    const labelEl = el('terminalGraceLabel');
    const info = formatTerminalGracePill({ expiresAtMs: graceExpiresAtMs, nowMs: nowFn() });
    if (!info.visible) {
      graceExpiresAtMs = 0;
      stopGraceTimer();
    }
    if (pillBtn) {
      pillBtn.classList.toggle('hidden', !info.visible);
      pillBtn.disabled = graceRevokeInFlight;
      if (info.visible) {
        pillBtn.title = info.title;
        pillBtn.setAttribute('aria-label', info.title);
      }
    }
    if (labelEl) {
      labelEl.textContent = info.visible ? info.label : '';
    }
  }

  function ensureGraceTimer() {
    if (!isGraceActive() || !isOpen) {
      stopGraceTimer();
      return;
    }
    if (!graceTickTimer) {
      graceTickTimer = setInterval(() => {
        renderGracePill();
      }, 15_000);
      if (graceTickTimer.unref) graceTickTimer.unref();
    }
  }

  function applyGraceFromResponse(payload) {
    graceExpiresAtMs = computeGraceExpiresAtMs(payload, nowFn());
    renderGracePill();
    ensureGraceTimer();
  }

  function syncGraceState(payload) {
    graceSeq += 1;
    applyGraceFromResponse(payload);
  }

  async function refreshGraceReadiness() {
    if (typeof api?.getTerminalReadiness !== 'function') return;
    if (pendingRevokePromise) {
      await pendingRevokePromise;
    }
    const seq = ++graceSeq;
    try {
      const readiness = await api.getTerminalReadiness();
      if (seq !== graceSeq || !isOpen) return;
      latestReadiness = readiness;
      applyGraceFromResponse(readiness);
    } catch {
      // Ignore transient readiness errors when opening drawer
    }
  }

  async function revokeGrace({ showFeedback = false } = {}) {
    graceSeq += 1;
    graceExpiresAtMs = 0;
    stopGraceTimer();
    if (latestReadiness && typeof latestReadiness === 'object') {
      latestReadiness = {
        ...latestReadiness,
        stepUpGraceActive: false,
        stepUpGraceExpiresAt: null,
        stepUpGraceRemainingSeconds: 0,
      };
    }
    if (typeof api?.revokeTerminalGrace !== 'function') {
      renderGracePill();
      return true;
    }
    graceRevokeInFlight = true;
    renderGracePill();
    const prev = pendingRevokePromise || Promise.resolve();
    let ok = true;
    const task = prev
      .catch(() => {})
      .then(async () => {
        try {
          const res = await api.revokeTerminalGrace();
          if (res && typeof res === 'object') {
            applyGraceFromResponse(res);
          }
          if (showFeedback) {
            showToast('Web Terminal step-up session locked', 'info');
          }
        } catch (err) {
          ok = false;
          if (showFeedback) {
            showToast(err?.message || 'Could not lock terminal grace session.', 'error');
          }
        }
      })
      .finally(() => {
        if (pendingRevokePromise === task) {
          pendingRevokePromise = null;
        }
        graceRevokeInFlight = false;
        renderGracePill();
      });
    pendingRevokePromise = task;
    await task;
    if (!ok && showFeedback && isOpen) {
      void refreshGraceReadiness();
    }
    return ok;
  }

  function getRunners() {
    return getTerminalEligibleRunners(getState()?.runners);
  }

  function resolveBestRunner(preferredRunnerId = '') {
    const runners = getRunners();
    if (runners.length === 0) return null;
    return (
      (preferredRunnerId && runners.find((r) => r.id === preferredRunnerId)) ||
      runners.find((r) => r.isOnline && r.terminalConnected) ||
      runners.find((r) => r.isOnline) ||
      runners[0]
    );
  }

  function resolveBestProject(runner, preferredProject = '') {
    const state = getState();
    const slugs = collectProjectSlugs(runner, state?.projects || []);
    const candidate =
      preferredProject || (state?.project && state.project !== 'all' ? state.project : '');
    if (candidate && slugs.includes(candidate)) return candidate;
    return slugs[0] || 'general';
  }

  function getActiveTab() {
    return tabs.find((t) => t.id === activeTabId) || tabs[0] || null;
  }

  function getRunnerMaxSessions(runnerId) {
    const runner = resolveBestRunner(runnerId);
    return Math.max(1, Number(runner?.maxSessions || 2));
  }

  function closePopovers() {
    openPopover = null;
    const map = [
      ['terminalTargetPopover', 'btnTerminalTargetPill'],
      ['terminalSnippetsPopover', 'btnTerminalSnippets'],
      ['terminalOverflowPopover', 'btnTerminalOverflow'],
    ];
    for (const [popId, btnId] of map) {
      el(popId)?.classList.add('hidden');
      const btn = el(btnId);
      if (btn) {
        btn.setAttribute('aria-expanded', 'false');
        btn.classList.remove('popover-open');
      }
    }
  }

  function renderTargetPopover() {
    const popover = el('terminalTargetPopover');
    if (!popover) return;
    const tab = getActiveTab();
    const runners = getRunners();
    const state = getState();
    popover.innerHTML = renderTargetPopoverHtml({
      runners,
      selectedRunnerId: tab?.runnerId || '',
      selectedProject: tab?.project || '',
      stateProjects: state?.projects || [],
      connected: Boolean(tab?.connected),
      connecting: Boolean(tab?.connecting),
      cwd: tab?.cwd || '',
    });
  }

  function renderSnippetsPopover() {
    const popover = el('terminalSnippetsPopover');
    if (!popover) return;
    const tab = getActiveTab();
    popover.innerHTML = renderQuickSnippetsHtml(TERMINAL_QUICK_SNIPPETS, {
      connected: Boolean(tab?.connected),
    });
  }

  function renderOverflowState() {
    const tab = getActiveTab();
    const valEl = el('terminalFontSizeValue');
    const decBtn = el('btnTerminalFontDec');
    const incBtn = el('btnTerminalFontInc');
    const discBtn = el('btnTerminalDisconnect');
    const discDiv = el('terminalOverflowDisconnectDivider');
    if (valEl) valEl.textContent = `${fontSize}px`;
    if (decBtn) decBtn.disabled = fontSize <= MIN_TERMINAL_FONT_SIZE;
    if (incBtn) incBtn.disabled = fontSize >= MAX_TERMINAL_FONT_SIZE;
    const showDisconnect = Boolean(tab && (tab.connected || tab.connecting));
    discBtn?.classList.toggle('hidden', !showDisconnect);
    discDiv?.classList.toggle('hidden', !showDisconnect);
  }

  function togglePopover(name) {
    if (openPopover === name) {
      closePopovers();
      return;
    }
    closePopovers();
    openPopover = name;
    if (name === 'target') {
      renderTargetPopover();
      el('terminalTargetPopover')?.classList.remove('hidden');
      el('btnTerminalTargetPill')?.setAttribute('aria-expanded', 'true');
      el('btnTerminalTargetPill')?.classList.add('popover-open');
    } else if (name === 'snippets') {
      renderSnippetsPopover();
      el('terminalSnippetsPopover')?.classList.remove('hidden');
      el('btnTerminalSnippets')?.setAttribute('aria-expanded', 'true');
      el('btnTerminalSnippets')?.classList.add('popover-open');
    } else if (name === 'overflow') {
      renderOverflowState();
      el('terminalOverflowPopover')?.classList.remove('hidden');
      el('btnTerminalOverflow')?.setAttribute('aria-expanded', 'true');
      el('btnTerminalOverflow')?.classList.add('popover-open');
    }
  }

  function syncKeybarVisibility() {
    const keyBar = el('terminalKeyBar');
    const toggleBtn = el('btnTerminalKeybarToggle');
    const show = shouldAutoShowKeybar({
      isTouch: isTouchViewport(),
      viewportWidth: windowRef?.innerWidth ?? 1280,
      userOverride: keybarOverride,
    });
    if (keyBar) keyBar.classList.toggle('hidden', !show);
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-pressed', String(show));
      toggleBtn.classList.toggle('active', show);
      toggleBtn.title = show ? 'Hide shortcut key bar' : 'Show shortcut key bar';
    }
    if (isOpen && !isCollapsed) {
      setTimeout(() => fitAndSendResize(), 20);
    }
  }

  function renderHeader() {
    const tab = getActiveTab();
    const runners = getRunners();
    const runner = resolveBestRunner(tab?.runnerId || '');
    const targetDot = el('terminalTargetDot');
    const targetLabel = el('terminalTargetLabel');
    const targetBtn = el('btnTerminalTargetPill');
    const connectBtn = el('btnTerminalConnect');
    const tabList = el('terminalTabList');

    const dotClass = tab?.connected
      ? 'ok'
      : tab?.connecting
        ? 'warn'
        : tab?.statusClass === 'danger'
          ? 'danger'
          : 'idle';

    if (targetDot) {
      targetDot.className = `term-dot ${dotClass}`;
    }
    if (targetLabel) {
      targetLabel.textContent = formatTargetPillLabel({
        runner,
        project: tab?.project || '',
        showRunner: runners.length > 1,
      });
    }
    if (targetBtn) {
      const statusDetail = tab?.statusText || 'Disconnected';
      const cwdDetail = tab?.cwd ? ` · ${tab.cwd}` : '';
      targetBtn.title = `${runner?.name || 'No runner'} · ${statusDetail}${cwdDetail}`;
    }
    if (connectBtn) {
      const showConnect = Boolean(!tab || (!tab.connected && !tab.connecting));
      connectBtn.classList.toggle('hidden', !showConnect);
      connectBtn.disabled = Boolean(tab?.connecting);
    }
    if (tabList) {
      const maxSessions = getRunnerMaxSessions(tab?.runnerId || runner?.id || '');
      tabList.innerHTML = renderTerminalTabsHtml(tabs, activeTabId, { maxSessions });
    }
    renderGracePill();
    renderOverflowState();
    if (openPopover === 'target') renderTargetPopover();
    if (openPopover === 'snippets') renderSnippetsPopover();
  }

  function updateBusyBanner() {
    const banner = el('terminalBusyBanner');
    if (!banner) return;
    const state = getState();
    const tab = getActiveTab();
    const projectSlug = tab?.project || '';
    const selectedRunnerId = tab?.runnerId || '';
    const selectedRunner = getRunners().find((r) => r.id === selectedRunnerId);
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

  function createTabRecord({ runnerId = '', project = '' } = {}) {
    const runner = resolveBestRunner(runnerId);
    const resolvedRunnerId = runner?.id || runnerId || '';
    const resolvedProject = resolveBestProject(runner, project);
    const seq = nextTabSeq++;
    const tab = {
      id: `term-tab-${seq}`,
      label: `Shell ${seq}`,
      runnerId: resolvedRunnerId,
      project: resolvedProject,
      cwd: resolveProjectDirectory(runner, resolvedProject),
      term: null,
      fitAddon: null,
      searchAddon: null,
      webLinksAddon: null,
      searchResultsDisposable: null,
      paneEl: null,
      ws: null,
      keepaliveTimer: null,
      connected: false,
      connecting: false,
      statusClass: 'idle',
      statusText: 'Disconnected',
    };
    tabs.push(tab);
    return tab;
  }

  function ensureActiveTab({ runnerId = '', project = '' } = {}) {
    if (tabs.length === 0) {
      const first = createTabRecord({ runnerId, project });
      activeTabId = first.id;
      return first;
    }
    const tab = getActiveTab();
    if (tab && !tab.connected && !tab.connecting) {
      if (runnerId) tab.runnerId = runnerId;
      const runner = resolveBestRunner(tab.runnerId);
      if (runner && !tab.runnerId) tab.runnerId = runner.id;
      if (project) {
        tab.project = resolveBestProject(runner, project);
        tab.cwd = resolveProjectDirectory(runner, tab.project);
      }
    }
    return tab;
  }

  function syncVisibleTabPanes() {
    for (const tab of tabs) {
      if (tab.paneEl) {
        tab.paneEl.classList.toggle('hidden', tab.id !== activeTabId);
      }
    }
  }

  function fitAndSendResize(targetTab = getActiveTab()) {
    if (!targetTab || !targetTab.term || !targetTab.fitAddon || !isOpen || isCollapsed) return;
    if (targetTab.id !== activeTabId) return;
    try {
      targetTab.fitAddon.fit();
      if (targetTab.ws && targetTab.ws.readyState === wsOpenState()) {
        targetTab.ws.send(
          JSON.stringify({ type: 'resize', cols: targetTab.term.cols, rows: targetTab.term.rows })
        );
      }
    } catch {
      // Ignore layout race before visible
    }
  }

  async function ensureTabMounted(tab) {
    if (!tab) return null;
    const host = el('terminalViewport');
    if (!host) return null;

    if (!tab.paneEl) {
      const pane = documentRef.createElement('div');
      pane.className = 'term-tab-pane';
      pane.dataset.termPane = tab.id;
      host.appendChild(pane);
      tab.paneEl = pane;
    }

    syncVisibleTabPanes();

    if (!tab.term) {
      const { Terminal, FitAddon, SearchAddon, WebLinksAddon } = await loadXtermFn();
      // Guard if tab was closed while async module load resolved
      if (!tabs.includes(tab)) {
        tab.paneEl?.remove();
        return null;
      }
      const term = new Terminal({
        allowProposedApi: true,
        cursorBlink: true,
        fontSize,
        fontFamily: 'var(--mono), "JetBrains Mono", "Fira Code", Menlo, Consolas, monospace',
        scrollback: 3000,
        theme: getXtermTheme(documentRef),
      });
      const fitAddon = new FitAddon();
      const searchAddon = new SearchAddon();
      const webLinksAddon = new WebLinksAddon((_event, uri) => {
        openSafeTerminalLink(uri);
      });
      term.loadAddon(fitAddon);
      term.loadAddon(searchAddon);
      term.loadAddon(webLinksAddon);
      term.open(tab.paneEl);

      tab.searchResultsDisposable = searchAddon.onDidChangeResults((ev) => {
        if (tab.id !== activeTabId || !isSearchOpenState) return;
        updateSearchMatchCount(ev?.resultIndex ?? -1, ev?.resultCount ?? 0);
      });

      // Let Ctrl+` bubble to global handler and intercept Ctrl/Cmd+F for inline search
      term.attachCustomKeyEventHandler((ev) => {
        if (isTerminalToggleShortcut(ev)) {
          return false;
        }
        if (isTerminalSearchShortcut(ev)) {
          if (ev.type === 'keydown') {
            ev.preventDefault();
            openSearch();
          }
          return false;
        }
        return true;
      });

      term.onData((data) => {
        if (tab.ws && tab.ws.readyState === wsOpenState()) {
          tab.ws.send(JSON.stringify({ type: 'input', data }));
        }
      });
      term.writeln(
        '\x1b[90mHandoff Hardened Web Terminal ready. Click Connect (or press Ctrl+`) to start.\x1b[0m'
      );

      tab.term = term;
      tab.fitAddon = fitAddon;
      tab.searchAddon = searchAddon;
      tab.webLinksAddon = webLinksAddon;

      if (!resizeObserver && typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(() => fitAndSendResize());
        resizeObserver.observe(host);
      }
    } else {
      tab.term.options.theme = getXtermTheme(documentRef);
      tab.term.options.fontSize = fontSize;
    }

    fitAndSendResize(tab);
    return tab.term;
  }

  function stopTabKeepalive(tab) {
    if (tab?.keepaliveTimer) {
      clearInterval(tab.keepaliveTimer);
      tab.keepaliveTimer = null;
    }
  }

  function disconnectTab(tab, reason = 'client_closed', silent = false) {
    if (!tab) return;
    stopTabKeepalive(tab);
    if (tab.ws) {
      const socket = tab.ws;
      tab.ws = null;
      try {
        if (socket.readyState === wsOpenState()) {
          socket.send(JSON.stringify({ type: 'close', reason }));
        }
        socket.close(1000, reason);
      } catch {
        // Ignore
      }
    }
    const wasActive = tab.connected || tab.connecting;
    tab.connected = false;
    tab.connecting = false;
    tab.statusClass = 'idle';
    tab.statusText = 'Disconnected';
    if (wasActive && !silent && tab.term) {
      tab.term.writeln(`\r\n\x1b[33m[Disconnected: ${reason}]\x1b[0m`);
    }
    renderHeader();
    updateBusyBanner();
  }

  function disconnect(reason = 'client_closed', silent = false) {
    const tab = getActiveTab();
    const wasLive = Boolean(tab && (tab.connected || tab.connecting));
    const hadGrace = isGraceActive();
    disconnectTab(tab, reason, silent);
    if (reason === 'user_disconnected' && !hasActiveTerminalTab(tabs) && (wasLive || hadGrace)) {
      void revokeGrace();
    }
  }

  function sendInputToTab(tab, data) {
    if (!tab || !tab.ws || tab.ws.readyState !== wsOpenState()) {
      return false;
    }
    const chunks = chunkTerminalPaste(data);
    for (const chunk of chunks) {
      tab.ws.send(JSON.stringify({ type: 'input', data: chunk }));
    }
    return true;
  }

  async function selectTab(tabId) {
    const prevTab = getActiveTab();
    const tab = tabs.find((t) => t.id === tabId);
    if (!tab) return;
    if (prevTab && prevTab.id !== tab.id) {
      try {
        prevTab.searchAddon?.clearDecorations?.();
      } catch {
        // Ignore
      }
    }
    activeTabId = tab.id;
    syncVisibleTabPanes();
    renderHeader();
    updateBusyBanner();
    await ensureTabMounted(tab);
    fitAndSendResize(tab);
    if (isSearchOpenState) {
      runSearch('next', { incremental: true });
    } else {
      tab.term?.focus();
    }
  }

  function disposeTab(tab) {
    if (!tab) return;
    disconnectTab(tab, 'tab_closed', true);
    try {
      tab.searchResultsDisposable?.dispose?.();
    } catch {
      // Ignore
    }
    try {
      tab.searchAddon?.dispose?.();
    } catch {
      // Ignore
    }
    try {
      tab.webLinksAddon?.dispose?.();
    } catch {
      // Ignore
    }
    try {
      tab.term?.dispose?.();
    } catch {
      // Ignore
    }
    tab.searchResultsDisposable = null;
    tab.searchAddon = null;
    tab.webLinksAddon = null;
    tab.term = null;
    tab.fitAddon = null;
    tab.paneEl?.remove?.();
    tab.paneEl = null;
  }

  async function closeTab(tabId) {
    const idx = tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) return;
    const tab = tabs[idx];
    const wasLive = Boolean(tab.connected || tab.connecting);
    const hadGrace = isGraceActive();
    if (tabs.length === 1) {
      disconnectTab(tab, 'user_disconnected');
      renderHeader();
      if (!hasActiveTerminalTab(tabs) && (wasLive || hadGrace)) {
        void revokeGrace();
      }
      return;
    }
    disposeTab(tab);
    tabs.splice(idx, 1);
    if (!hasActiveTerminalTab(tabs) && (wasLive || hadGrace)) {
      void revokeGrace();
    }
    if (activeTabId === tabId) {
      const next = tabs[Math.max(0, idx - 1)] || tabs[0];
      activeTabId = next ? next.id : '';
    }
    syncVisibleTabPanes();
    renderHeader();
    updateBusyBanner();
    const active = getActiveTab();
    if (active) {
      await ensureTabMounted(active);
      fitAndSendResize(active);
      if (isSearchOpenState) {
        runSearch('next', { incremental: true });
      } else {
        active.term?.focus();
      }
    }
  }

  async function addNewTab() {
    const current = getActiveTab();
    const runner = resolveBestRunner(current?.runnerId || '');
    const maxSessions = getRunnerMaxSessions(runner?.id || '');
    if (tabs.length >= maxSessions) {
      showToast(`Runner allows at most ${maxSessions} concurrent shell tabs.`, 'info');
      return;
    }
    const shouldAutoConnect = shouldAutoConnectNewTab(tabs, runner);
    const tab = createTabRecord({
      runnerId: current?.runnerId || runner?.id || '',
      project: current?.project || '',
    });
    await selectTab(tab.id);
    if (shouldAutoConnect) {
      await startConnectFlow(tab);
    }
  }

  function openStepUpModalForTab(tab, runner, readiness) {
    const errEl = el('terminalStepUpError');
    const blockedEl = el('terminalStepUpBlocked');
    const formEl = el('terminalStepUpForm');
    const metaEl = el('terminalStepUpMeta');
    const noteEl = el('terminalStepUpNote');
    const pwField = el('terminalStepUpPasswordField');
    const totpField = el('terminalStepUpTotpField');
    const pwInput = el('terminalStepUpPassword');
    const totpInput = el('terminalStepUpTotp');

    if (errEl) errEl.textContent = '';
    if (pwInput) pwInput.value = '';
    if (totpInput) totpInput.value = '';

    pendingStepUpTarget = {
      tabId: tab.id,
      runnerId: tab.runnerId,
      project: tab.project,
      cwd: resolveProjectDirectory(runner, tab.project),
    };

    if (metaEl) {
      metaEl.innerHTML = `Runner: <strong>${escapeHtml(runner?.name || tab.runnerId)}</strong> · Project: <code>${escapeHtml(tab.project || 'general')}</code>`;
    }

    if (noteEl) {
      const graceMins = Number(readiness?.stepUpGraceMinutes || 0);
      noteEl.textContent =
        graceMins > 0
          ? `Confirm your identity to connect. Additional tabs and reconnects stay unlocked for ${graceMins} minutes in this browser session.`
          : 'Confirm your identity to mint a single-use 30-second terminal ticket (strict mode).';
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

  async function startConnectFlow(tab = getActiveTab()) {
    if (!tab) return;
    const runner = resolveBestRunner(tab.runnerId);
    if (!runner) {
      showToast('Select an online host runner first.', 'error');
      return;
    }
    tab.runnerId = runner.id;
    if (!tab.project) {
      tab.project = resolveBestProject(runner);
    }

    if (!runner.isOnline) {
      showToast(`Runner "${runner.name}" is currently offline.`, 'error');
      return;
    }
    if (['draining', 'restarting'].includes(runner.restartState?.status)) {
      showToast(`Runner "${runner.name}" is restarting — wait a few seconds and try again.`, 'info');
      return;
    }
    if (!runner.terminalConnected) {
      const hint =
        runner.terminalBlockedReason === 'root_forbidden'
          ? 'Runner refused Web Terminal because it is running as root.'
          : runner.terminalEnabled
            ? 'Web Terminal relay is still connecting — wait a few seconds and retry.'
            : 'Enable HANDOFF_ENABLE_TERMINAL=true on the host runner and restart it.';
      showToast(hint, 'error');
      return;
    }

    if (pendingRevokePromise) {
      await pendingRevokePromise;
    }

    let readiness;
    const readinessSeq = ++graceSeq;
    try {
      readiness = await api.getTerminalReadiness();
    } catch (err) {
      showToast(err.message || 'Failed to check Web Terminal readiness.', 'error');
      return;
    }
    if (readinessSeq === graceSeq) {
      latestReadiness = readiness;
      applyGraceFromResponse(readiness);
    }

    if (!readiness.ready) {
      openStepUpModalForTab(tab, runner, readiness);
      return;
    }

    // Fast path: reuse active session-bound step-up grace window to mint a fresh single-use 30s ticket
    if (readiness.stepUpGraceActive) {
      try {
        const ticketSeq = ++graceSeq;
        const res = await api.requestTerminalTicket({
          runnerId: tab.runnerId,
          project: tab.project,
        });
        if (ticketSeq === graceSeq) {
          applyGraceFromResponse(res);
        }
        await connectTabWithTicket(tab, {
          runnerId: tab.runnerId,
          project: tab.project,
          cwd: resolveProjectDirectory(runner, tab.project),
          ticket: res.ticket,
          viaGrace: res.stepUpMethod === 'grace',
          graceRemainingSeconds: res.stepUpGraceRemainingSeconds,
        });
        return;
      } catch (err) {
        // Grace may have expired or been revoked between readiness check and ticket POST — fall back to step-up modal
        if (err.status === 401) {
          applyGraceFromResponse({ stepUpGraceActive: false });
        } else {
          showToast(err.message || 'Failed to mint terminal ticket.', 'error');
          return;
        }
      }
    }

    openStepUpModalForTab(tab, runner, readiness);
  }

  async function connectTabWithTicket(
    tab,
    { runnerId, project, cwd, ticket, viaGrace = false, graceRemainingSeconds = 0 }
  ) {
    if (!tab) return;
    await ensureTabMounted(tab);
    disconnectTab(tab, 'reconnecting', true);

    tab.connecting = true;
    tab.runnerId = runnerId;
    tab.project = project;
    tab.cwd = cwd || '';
    tab.statusClass = 'warn';
    tab.statusText = 'Connecting…';
    renderHeader();
    updateBusyBanner();

    const cols = tab.term?.cols || 80;
    const rows = tab.term?.rows || 24;
    const wsUrl = buildTerminalWsUrl(
      windowRef?.location || { protocol: 'http:', host: '127.0.0.1:3456' },
      {
        runnerId,
        ticket,
        project,
        cwd,
        cols,
        rows,
      }
    );

    const WsCtor = WebSocketClass || WebSocket;
    const socket = new WsCtor(wsUrl);
    tab.ws = socket;
    let exitFrameSeen = false;

    socket.addEventListener('open', () => {
      if (tab.ws !== socket) return;
      tab.statusClass = 'warn';
      tab.statusText = 'Starting shell…';
      renderHeader();
      stopTabKeepalive(tab);
      tab.keepaliveTimer = setInterval(() => {
        if (tab.ws === socket && socket.readyState === wsOpenState()) {
          socket.send(JSON.stringify({ type: 'ping', ts: nowFn() }));
        }
      }, 25_000);
      if (tab.keepaliveTimer.unref) tab.keepaliveTimer.unref();
    });

    socket.addEventListener('message', (event) => {
      if (tab.ws !== socket) return;
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'ready') {
        tab.connecting = false;
        tab.connected = true;
        tab.cwd = msg.cwd || tab.cwd || '';
        tab.statusClass = 'ok';
        tab.statusText = `Connected · ${tab.cwd || project || runnerId}`;
        renderHeader();
        updateBusyBanner();
        tab.term?.reset();
        if (viaGrace) {
          const remSecs =
            Number(graceRemainingSeconds) > 0
              ? Number(graceRemainingSeconds)
              : formatTerminalGracePill({ expiresAtMs: graceExpiresAtMs, nowMs: nowFn() })
                  .remainingSeconds;
          tab.term?.writeln(formatGraceConnectStatusLine(remSecs));
        }
        if (tab.id === activeTabId) {
          tab.term?.focus();
          fitAndSendResize(tab);
        }
        return;
      }

      if (msg.type === 'output' && typeof msg.data === 'string') {
        tab.term?.write(msg.data);
        return;
      }

      if (msg.type === 'ping') {
        if (socket.readyState === wsOpenState()) {
          socket.send(JSON.stringify({ type: 'pong', ts: msg.ts || nowFn() }));
        }
        return;
      }

      if (msg.type === 'error') {
        const message = msg.message || 'Terminal error';
        tab.term?.writeln(`\r\n\x1b[31m[Error: ${message}]\x1b[0m`);
        showToast(message, 'error');
        return;
      }

      if (msg.type === 'exit') {
        exitFrameSeen = true;
        const reason = msg.reason || 'process_exit';
        const codeText =
          msg.code !== null && msg.code !== undefined ? ` (exit ${msg.code})` : '';
        tab.term?.writeln(`\r\n\x1b[33m[Session ended: ${reason}${codeText}]\x1b[0m`);
      }
    });

    socket.addEventListener('close', (ev) => {
      if (tab.ws !== socket) return;
      stopTabKeepalive(tab);
      tab.ws = null;
      tab.connected = false;
      tab.connecting = false;
      tab.statusClass = 'idle';
      tab.statusText = 'Disconnected';
      renderHeader();
      updateBusyBanner();
      if (!exitFrameSeen && ev.code !== 1000) {
        const detail = ev.reason || `WebSocket closed (${ev.code})`;
        tab.term?.writeln(`\r\n\x1b[31m[Connection closed: ${detail}]\x1b[0m`);
      }
    });

    socket.addEventListener('error', () => {
      if (tab.ws !== socket) return;
      tab.statusClass = 'danger';
      tab.statusText = 'Connection Error';
      renderHeader();
    });
  }

  function applyFontSize(nextSize) {
    fontSize = writeTerminalFontSize(nextSize);
    for (const tab of tabs) {
      if (tab.term) {
        tab.term.options.fontSize = fontSize;
      }
    }
    renderOverflowState();
    fitAndSendResize();
  }

  async function handleProjectPick(projectSlug) {
    const tab = getActiveTab();
    if (!tab) return;
    const runner = resolveBestRunner(tab.runnerId);
    const targetDir = resolveProjectDirectory(runner, projectSlug);

    if (tab.connected && tab.ws && tab.ws.readyState === wsOpenState()) {
      if (!targetDir) {
        showToast(`Project "${projectSlug}" has no mapped path on ${runner?.name || 'this runner'}.`, 'error');
        return;
      }
      const cmd = buildSafeCdCommand(targetDir);
      if (!cmd) {
        showToast('Invalid target directory path.', 'error');
        return;
      }
      sendInputToTab(tab, cmd);
      tab.project = projectSlug;
      tab.cwd = targetDir;
      tab.statusText = `Connected · ${targetDir}`;
      closePopovers();
      renderHeader();
      updateBusyBanner();
      tab.term?.focus();
      showToast(`cd ${projectSlug}`, 'info');
      return;
    }

    tab.project = projectSlug;
    tab.cwd = targetDir;
    closePopovers();
    renderHeader();
    updateBusyBanner();
  }

  async function handleRunnerPick(runnerId) {
    const tab = getActiveTab();
    if (!tab || !runnerId || tab.runnerId === runnerId) {
      closePopovers();
      return;
    }
    const wasLive = tab.connected || tab.connecting;
    const nextRunner = resolveBestRunner(runnerId);
    tab.runnerId = nextRunner?.id || runnerId;
    tab.project = resolveBestProject(nextRunner, tab.project);
    tab.cwd = resolveProjectDirectory(nextRunner, tab.project);
    closePopovers();
    renderHeader();
    updateBusyBanner();

    if (wasLive) {
      disconnectTab(tab, 'switching_runner', true);
      await startConnectFlow(tab);
    }
  }

  function updateSearchMatchCount(resultIndex, resultCount) {
    const countEl = el('terminalSearchCount');
    if (!countEl) return;
    const query = el('terminalSearchInput')?.value || '';
    const text = formatSearchMatchCount(resultIndex, resultCount, query);
    countEl.textContent = text;
    countEl.classList.toggle('no-match', Boolean(query) && Number(resultCount) <= 0);
  }

  function syncSearchControls() {
    const bar = el('terminalSearchBar');
    const toggleBtn = el('btnTerminalSearch');
    const caseBtn = el('btnTerminalSearchCase');
    bar?.classList.toggle('hidden', !isSearchOpenState);
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-pressed', String(isSearchOpenState));
      toggleBtn.classList.toggle('active', isSearchOpenState);
    }
    if (caseBtn) {
      caseBtn.setAttribute('aria-pressed', String(searchCaseSensitive));
      caseBtn.classList.toggle('active', searchCaseSensitive);
    }
  }

  function runSearch(direction = 'next', { incremental = false } = {}) {
    const input = el('terminalSearchInput');
    const query = input?.value || '';
    const tab = getActiveTab();
    if (!query) {
      try {
        tab?.searchAddon?.clearDecorations?.();
      } catch {
        // Ignore
      }
      updateSearchMatchCount(-1, 0);
      return false;
    }
    if (!tab?.searchAddon) {
      updateSearchMatchCount(-1, 0);
      return false;
    }
    const opts = {
      caseSensitive: searchCaseSensitive,
      incremental,
      decorations: getSearchDecorations(documentRef),
    };
    let found = false;
    try {
      found =
        direction === 'prev'
          ? Boolean(tab.searchAddon.findPrevious(query, opts))
          : Boolean(tab.searchAddon.findNext(query, opts));
    } catch {
      found = false;
    }
    if (!found) {
      updateSearchMatchCount(-1, 0);
    }
    return found;
  }

  function openSearch() {
    if (!isOpen || isCollapsed) return;
    closePopovers();
    isSearchOpenState = true;
    syncSearchControls();
    const input = el('terminalSearchInput');
    if (input) {
      if (!input.value) {
        const sel = getActiveTab()?.term?.getSelection?.() || '';
        const cleanSel = sel.trim();
        if (cleanSel && !cleanSel.includes('\n') && cleanSel.length <= 120) {
          input.value = cleanSel;
        }
      }
      input.focus();
      input.select();
      if (input.value) {
        runSearch('next', { incremental: true });
      } else {
        updateSearchMatchCount(-1, 0);
      }
    }
  }

  function closeSearch({ focusTerminal = true } = {}) {
    if (!isSearchOpenState) return;
    isSearchOpenState = false;
    syncSearchControls();
    for (const tab of tabs) {
      try {
        tab.searchAddon?.clearDecorations?.();
      } catch {
        // Ignore
      }
    }
    updateSearchMatchCount(-1, 0);
    if (focusTerminal && isOpen && !isCollapsed) {
      getActiveTab()?.term?.focus();
    }
  }

  function toggleSearch() {
    if (isSearchOpenState) closeSearch();
    else openSearch();
  }

  function getEffectiveDock() {
    return resolveEffectiveTerminalDock(preferredDock, windowRef?.innerWidth ?? 1280);
  }

  function canUseRightDock() {
    return (windowRef?.innerWidth ?? 1280) >= TERMINAL_RIGHT_DOCK_MIN_VIEWPORT;
  }

  function toggleDock() {
    if (!canUseRightDock()) return;
    closePopovers();
    const nextDock = getEffectiveDock() === 'right' ? 'bottom' : 'right';
    preferredDock = writeTerminalDock(nextDock);
    isCollapsed = false;
    isMaximized = false;
    renderDrawerState();
    getActiveTab()?.term?.focus();
  }

  function renderDrawerState() {
    const drawer = el('terminalDrawer');
    const resizeHandle = el('terminalResizeHandle');
    const dockBtn = el('btnTerminalDockToggle');
    const collapseBtn = el('btnTerminalCollapse');
    const maxBtn = el('btnTerminalMaximize');
    if (!drawer) return;

    const effectiveDock = getEffectiveDock();
    const isRight = effectiveDock === 'right';
    const desktopSplitEligible = canUseRightDock();

    drawer.classList.toggle('hidden', !isOpen);
    drawer.classList.toggle('collapsed', isCollapsed);
    drawer.classList.toggle('maximized', isMaximized && !isCollapsed);
    drawer.classList.toggle('dock-right', isRight);
    drawer.setAttribute('aria-hidden', String(!isOpen));

    if (resizeHandle) {
      resizeHandle.setAttribute('aria-orientation', isRight ? 'vertical' : 'horizontal');
      resizeHandle.setAttribute(
        'aria-label',
        isRight ? 'Drag to resize terminal width' : 'Drag to resize terminal height'
      );
      resizeHandle.title = isRight
        ? 'Drag to resize terminal width (double-click to reset)'
        : 'Drag to resize terminal height (double-click to reset)';
    }

    if (isRight) {
      drawer.style.height = '';
      if (!isCollapsed && !isMaximized) {
        const resolvedWidth = clampTerminalDrawerWidth(customWidthPx, windowRef?.innerWidth ?? 1440);
        drawer.style.width = `${resolvedWidth}px`;
        documentRef?.documentElement?.style?.setProperty(
          '--terminal-dock-right-width',
          `${resolvedWidth}px`
        );
      } else {
        drawer.style.width = '';
      }
    } else {
      drawer.style.width = '';
      if (!isCollapsed && !isMaximized && customHeightPx !== null) {
        drawer.style.height = `${clampTerminalDrawerHeight(customHeightPx, windowRef?.innerHeight ?? 900)}px`;
      } else {
        drawer.style.height = '';
      }
    }

    const pushRight = Boolean(isOpen && isRight && !isCollapsed && !isMaximized);
    documentRef?.body?.classList?.toggle('terminal-docked-right', pushRight);

    if (dockBtn) {
      dockBtn.classList.toggle('hidden', !desktopSplitEligible);
      dockBtn.textContent = isRight ? '⬓' : '◨';
      dockBtn.title = isRight ? 'Dock terminal to bottom' : 'Dock terminal to right side';
      dockBtn.setAttribute('aria-pressed', String(isRight));
      dockBtn.classList.toggle('active', isRight);
    }
    if (collapseBtn) {
      collapseBtn.textContent = isCollapsed ? '▲' : isRight ? '▸' : '▼';
      collapseBtn.title = isCollapsed ? 'Expand terminal (Ctrl+`)' : 'Collapse terminal (Ctrl+`)';
    }
    if (maxBtn) {
      maxBtn.textContent = isMaximized ? '❐' : '▢';
      maxBtn.title = isMaximized
        ? isRight
          ? 'Restore right split width'
          : 'Restore drawer height'
        : isRight
          ? 'Maximize terminal panel'
          : 'Maximize terminal drawer';
    }
    if (isCollapsed || !isOpen) {
      closeSearch({ focusTerminal: false });
    }
    if (isOpen && !isCollapsed) {
      setTimeout(() => fitAndSendResize(), 40);
    }
  }

  async function open({ runnerId = '', project = '', autoPromptConnect = false } = {}) {
    isOpen = true;
    isCollapsed = false;
    const tab = ensureActiveTab({ runnerId, project });
    syncKeybarVisibility();
    renderHeader();
    updateBusyBanner();
    renderDrawerState();
    await ensureTabMounted(tab);
    if (autoPromptConnect && !tab.connected && !tab.connecting) {
      await startConnectFlow(tab);
    } else {
      void refreshGraceReadiness();
      tab.term?.focus();
    }
  }

  async function toggle({ project = '' } = {}) {
    if (!isOpen) {
      await open({ project });
      return;
    }
    if (isCollapsed) {
      isCollapsed = false;
      renderDrawerState();
      const tab = getActiveTab();
      await ensureTabMounted(tab);
      tab?.term?.focus();
      return;
    }
    closePopovers();
    isCollapsed = true;
    renderDrawerState();
  }

  function close() {
    const shouldRevoke = isOpen || hasActiveTerminalTab(tabs) || isGraceActive();
    closePopovers();
    closeSearch({ focusTerminal: false });
    for (const tab of Array.from(tabs)) {
      disposeTab(tab);
    }
    tabs.length = 0;
    activeTabId = '';
    nextTabSeq = 1;
    isOpen = false;
    isCollapsed = false;
    isMaximized = false;
    stopGraceTimer();
    renderDrawerState();
    if (shouldRevoke) {
      void revokeGrace();
    }
  }

  function syncTheme() {
    const theme = getXtermTheme(documentRef);
    for (const tab of tabs) {
      if (tab.term) {
        tab.term.options.theme = theme;
      }
    }
    if (isSearchOpenState && (el('terminalSearchInput')?.value || '')) {
      runSearch('next', { incremental: true });
    }
  }

  function syncRunners() {
    const runners = getRunners();
    for (const tab of tabs) {
      if (!tab.connected && !tab.connecting) {
        const best = resolveBestRunner(tab.runnerId);
        if (best && (!tab.runnerId || !runners.some((r) => r.id === tab.runnerId))) {
          tab.runnerId = best.id;
          tab.project = resolveBestProject(best, tab.project);
          tab.cwd = resolveProjectDirectory(best, tab.project);
        }
      }
    }
    renderHeader();
    updateBusyBanner();
  }

  function bindEvents() {
    el('btnTerminalTargetPill')?.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePopover('target');
    });

    el('btnTerminalSnippets')?.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePopover('snippets');
    });

    el('btnTerminalOverflow')?.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePopover('overflow');
    });

    el('btnTerminalKeybarToggle')?.addEventListener('click', () => {
      const currentlyShown = shouldAutoShowKeybar({
        isTouch: isTouchViewport(),
        viewportWidth: windowRef?.innerWidth ?? 1280,
        userOverride: keybarOverride,
      });
      keybarOverride = !currentlyShown;
      syncKeybarVisibility();
      getActiveTab()?.term?.focus();
    });

    el('btnTerminalGraceLock')?.addEventListener('click', () => {
      closePopovers();
      void revokeGrace({ showFeedback: true });
    });

    el('terminalTargetPopover')?.addEventListener('click', (e) => {
      const runnerBtn = e.target.closest('[data-term-pick-runner]');
      if (runnerBtn) {
        handleRunnerPick(runnerBtn.dataset.termPickRunner);
        return;
      }
      const projectBtn = e.target.closest('[data-term-pick-project]');
      if (projectBtn) {
        handleProjectPick(projectBtn.dataset.termPickProject);
        return;
      }
      const actionBtn = e.target.closest('[data-term-action]');
      if (actionBtn) {
        const action = actionBtn.dataset.termAction;
        closePopovers();
        if (action === 'connect') startConnectFlow();
        else if (action === 'disconnect') disconnect('user_disconnected');
      }
    });

    el('terminalSnippetsPopover')?.addEventListener('click', (e) => {
      const runBtn = e.target.closest('[data-snippet-run]');
      const insertBtn = e.target.closest('[data-snippet-insert]');
      const id = runBtn?.dataset.snippetRun || insertBtn?.dataset.snippetInsert;
      if (!id) return;
      const snippet = getTerminalSnippetById(id);
      if (!snippet) return;
      const tab = getActiveTab();
      if (!tab?.connected) {
        showToast('Connect a shell first to run snippets.', 'info');
        return;
      }
      const suffix = runBtn ? '\n' : '';
      sendInputToTab(tab, `${snippet.command}${suffix}`);
      closePopovers();
      tab.term?.focus();
    });

    el('terminalTabList')?.addEventListener('click', (e) => {
      if (e.target.closest('#btnTerminalNewTab')) {
        addNewTab();
        return;
      }
      const closeBtn = e.target.closest('[data-term-tab-close]');
      if (closeBtn) {
        e.stopPropagation();
        closeTab(closeBtn.dataset.termTabClose);
        return;
      }
      const selectBtn = e.target.closest('[data-term-tab-select]');
      if (selectBtn) {
        selectTab(selectBtn.dataset.termTabSelect);
      }
    });

    el('btnTerminalConnect')?.addEventListener('click', () => {
      closePopovers();
      startConnectFlow();
    });

    el('btnTerminalDisconnect')?.addEventListener('click', () => {
      closePopovers();
      disconnect('user_disconnected');
    });

    el('btnTerminalFontDec')?.addEventListener('click', () => {
      applyFontSize(fontSize - 1);
    });

    el('btnTerminalFontInc')?.addEventListener('click', () => {
      applyFontSize(fontSize + 1);
    });

    el('btnTerminalClear')?.addEventListener('click', () => {
      const tab = getActiveTab();
      tab?.term?.clear();
      closePopovers();
      tab?.term?.focus();
    });

    el('btnTerminalCopy')?.addEventListener('click', async () => {
      const tab = getActiveTab();
      const selection = tab?.term?.getSelection?.() || '';
      closePopovers();
      if (!selection) {
        showToast('Select text in the terminal first to copy.', 'info');
        tab?.term?.focus();
        return;
      }
      try {
        await navigator.clipboard.writeText(selection);
        showToast('Copied selection to clipboard', 'success');
      } catch {
        showToast('Clipboard write permission denied.', 'error');
      }
      tab?.term?.focus();
    });

    el('btnTerminalPaste')?.addEventListener('click', async () => {
      const tab = getActiveTab();
      closePopovers();
      if (!tab?.connected) {
        showToast('Connect a shell first to paste.', 'info');
        return;
      }
      try {
        const text = await navigator.clipboard.readText();
        if (!text) {
          showToast('Clipboard is empty.', 'info');
        } else {
          sendInputToTab(tab, text);
        }
      } catch {
        showToast('Clipboard read blocked by browser — use Ctrl/⌘+V directly in the shell.', 'info');
      }
      tab.term?.focus();
    });

    el('btnTerminalCollapse')?.addEventListener('click', () => {
      closePopovers();
      isCollapsed = !isCollapsed;
      renderDrawerState();
    });

    el('btnTerminalMaximize')?.addEventListener('click', () => {
      closePopovers();
      isCollapsed = false;
      isMaximized = !isMaximized;
      renderDrawerState();
    });

    el('btnTerminalSearch')?.addEventListener('click', () => {
      closePopovers();
      toggleSearch();
    });

    el('btnTerminalDockToggle')?.addEventListener('click', () => {
      toggleDock();
    });

    el('terminalSearchInput')?.addEventListener('input', () => {
      runSearch('next', { incremental: true });
    });

    el('terminalSearchInput')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        runSearch(e.shiftKey ? 'prev' : 'next');
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeSearch();
      }
    });

    el('btnTerminalSearchCase')?.addEventListener('click', () => {
      searchCaseSensitive = !searchCaseSensitive;
      syncSearchControls();
      runSearch('next', { incremental: true });
      el('terminalSearchInput')?.focus();
    });

    el('btnTerminalSearchPrev')?.addEventListener('click', () => {
      runSearch('prev');
      el('terminalSearchInput')?.focus();
    });

    el('btnTerminalSearchNext')?.addEventListener('click', () => {
      runSearch('next');
      el('terminalSearchInput')?.focus();
    });

    el('btnTerminalSearchClose')?.addEventListener('click', () => {
      closeSearch();
    });

    el('terminalDrawer')?.addEventListener('keydown', (e) => {
      if (isTerminalSearchShortcut(e)) {
        e.preventDefault();
        openSearch();
      }
    });

    el('btnTerminalClose')?.addEventListener('click', () => {
      close();
    });

    documentRef?.addEventListener?.('click', (e) => {
      if (!openPopover) return;
      if (e.target.closest('.term-popover-anchor')) return;
      closePopovers();
    });

    windowRef?.addEventListener?.('resize', () => {
      syncKeybarVisibility();
      if (isOpen) {
        renderDrawerState();
      }
      fitAndSendResize();
    });

    // Drag-to-resize terminal drawer height (bottom) or width (right split)
    const resizeHandle = el('terminalResizeHandle');
    if (resizeHandle) {
      let dragging = false;
      let dragOrientation = 'bottom';
      let dragStartX = 0;
      let dragStartY = 0;
      let dragStartWidth = 0;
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
        document.body.classList.remove('terminal-resizing');
        try {
          if (e?.pointerId !== undefined && resizeHandle.hasPointerCapture?.(e.pointerId)) {
            resizeHandle.releasePointerCapture(e.pointerId);
          }
        } catch {
          // Ignore pointer capture errors
        }
        if (dragOrientation === 'right') {
          if (customWidthPx !== null) {
            customWidthPx = writeTerminalDrawerWidth(customWidthPx, {
              viewportWidth: window.innerWidth,
            });
          }
        } else if (customHeightPx !== null) {
          try {
            localStorage.setItem(TERMINAL_HEIGHT_STORAGE_KEY, String(customHeightPx));
          } catch {
            // Ignore storage errors
          }
        }
        renderDrawerState();
        fitAndSendResize();
      };

      resizeHandle.addEventListener('pointerdown', (e) => {
        if (e.button !== undefined && e.button !== 0) return;
        const drawer = el('terminalDrawer');
        if (!drawer || isCollapsed) return;
        e.preventDefault();
        dragging = true;
        dragOrientation = getEffectiveDock();
        dragStartX = e.clientX;
        dragStartY = e.clientY;
        const rect = drawer.getBoundingClientRect();
        dragStartWidth = rect.width;
        dragStartHeight = rect.height;
        isMaximized = false;
        drawer.classList.remove('maximized');
        drawer.classList.add('resizing');
        document.body.classList.add('terminal-resizing');
        if (dragOrientation === 'right') {
          document.body.classList.add('terminal-docked-right');
        }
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
        if (dragOrientation === 'right') {
          const deltaX = dragStartX - e.clientX;
          const nextWidth = clampTerminalDrawerWidth(dragStartWidth + deltaX, window.innerWidth);
          customWidthPx = nextWidth;
          drawer.style.width = `${nextWidth}px`;
          document.documentElement.style.setProperty('--terminal-dock-right-width', `${nextWidth}px`);
        } else {
          const deltaY = dragStartY - e.clientY;
          const nextHeight = clampTerminalDrawerHeight(dragStartHeight + deltaY, window.innerHeight);
          customHeightPx = nextHeight;
          drawer.style.height = `${nextHeight}px`;
        }
        scheduleFit();
      });

      resizeHandle.addEventListener('pointerup', finishDrag);
      resizeHandle.addEventListener('pointercancel', finishDrag);

      resizeHandle.addEventListener('dblclick', () => {
        isMaximized = false;
        if (getEffectiveDock() === 'right') {
          customWidthPx = writeTerminalDrawerWidth(null);
        } else {
          customHeightPx = null;
          try {
            localStorage.removeItem(TERMINAL_HEIGHT_STORAGE_KEY);
          } catch {
            // Ignore
          }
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

      const useTotp =
        latestReadiness?.stepUpMethod === 'totp' || Boolean(latestReadiness?.totpEnabled);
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
        const ticketSeq = ++graceSeq;
        const res = await api.requestTerminalTicket(payload);
        if (ticketSeq === graceSeq) {
          applyGraceFromResponse(res);
        }
        // Immediately scrub sensitive fields from DOM
        if (pwInput) pwInput.value = '';
        if (totpInput) totpInput.value = '';
        closeModal('terminalStepUpModal');
        const targetTab =
          tabs.find((t) => t.id === pendingStepUpTarget.tabId) || getActiveTab();
        await connectTabWithTicket(targetTab, {
          runnerId: pendingStepUpTarget.runnerId,
          project: pendingStepUpTarget.project,
          cwd: pendingStepUpTarget.cwd,
          ticket: res.ticket,
          viaGrace: res.stepUpMethod === 'grace',
          graceRemainingSeconds: res.stepUpGraceRemainingSeconds,
        });
      } catch (err) {
        if (errEl) errEl.textContent = err.message || 'Verification failed.';
      } finally {
        if (submitBtn) submitBtn.disabled = false;
      }
    });

    // Mobile / Touch Shortcut Key Bar (desktop-hidden by default, toggleable via keyboard button)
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
        const tab = getActiveTab();
        if (tab?.ws && tab.ws.readyState === wsOpenState()) {
          tab.ws.send(JSON.stringify({ type: 'input', data: seq }));
        }
        tab?.term?.focus();
      });
    }

    syncKeybarVisibility();
    syncSearchControls();
    renderGracePill();
  }

  return {
    open,
    toggle,
    close,
    disconnect,
    addNewTab,
    closeTab,
    startConnectFlow,
    revokeGrace,
    syncGraceState,
    syncRunners,
    syncTheme,
    bindEvents,
    closePopovers,
    openSearch,
    closeSearch,
    toggleDock,
    hasOpenPopover: () => openPopover !== null,
    isSearchOpen: () => isSearchOpenState,
    getDockPosition: () => getEffectiveDock(),
    isOpen: () => isOpen,
    isConnected: () => tabs.some((t) => t.connected),
    isGraceActive,
    getTabCount: () => tabs.length,
  };
}

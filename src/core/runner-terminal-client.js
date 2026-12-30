import WsWebSocket from 'ws';
import {
  createPtySessionManager,
  resolveSafeTerminalCwd,
  isRunningAsRoot,
  DEFAULT_TERMINAL_IDLE_TIMEOUT_MS,
  DEFAULT_TERMINAL_MAX_DURATION_MS,
  DEFAULT_TERMINAL_MAX_SESSIONS,
} from './pty-bridge.js';

const DEFAULT_RUNNER_TERMINAL_KEEPALIVE_MS = 25_000;
const FORBIDDEN_UPGRADE_RE = /\b403\b|FEATURE_DISABLED|Forbidden/i;
const NOOP = () => {};

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 1) return 1;
  return n;
}

function computeReconnectDelayMs({ attempt, baseMs, maxMs, randomFn }) {
  const safeBase = Math.max(1, Number(baseMs) || 1);
  const safeMax = Math.max(1, Number(maxMs) || safeBase);
  const expDelay = Math.min(safeMax, safeBase * Math.pow(2, Math.min(Math.max(0, attempt), 6)));
  const r = clamp01(typeof randomFn === 'function' ? randomFn() : Math.random());
  const jittered = Math.round(expDelay * 0.5 + r * (expDelay * 0.5));
  return Math.max(1, Math.min(safeMax, jittered));
}

function safeTeardownSocket(
  socket,
  {
    mode = 'terminate',
    closeCode = 1001,
    closeReason = 'Runner shutting down',
    killFallbackMs = 250,
    setTimeoutFn = setTimeout,
    clearTimeoutFn = clearTimeout,
  } = {}
) {
  if (!socket) return;
  try {
    socket._handoffDetach?.();
  } catch {
    // Ignore
  }
  // Keep a no-op error listener on EventEmitter sockets so close()/terminate()
  // (e.g. ws.terminate() during CONNECTING) never triggers an unhandled 'error' crash
  if (typeof socket.on === 'function') {
    try {
      socket.on('error', NOOP);
    } catch {
      // Ignore
    }
  }
  if (mode === 'close') {
    try {
      if (typeof socket.close === 'function') {
        socket.close(closeCode, closeReason);
      } else if (typeof socket.terminate === 'function') {
        socket.terminate();
      }
    } catch {
      // Ignore
    }
    if (killFallbackMs > 0 && socket.readyState !== 3) {
      // Fallback hard-terminate so a half-open socket never keeps the Node event loop alive
      const killTimer = setTimeoutFn(() => {
        try {
          if (typeof socket.terminate === 'function') {
            socket.terminate();
          } else if (typeof socket.abort === 'function') {
            socket.abort();
          }
        } catch {
          // Ignore
        }
      }, killFallbackMs);
      killTimer?.unref?.();
      if (typeof socket.once === 'function') {
        try {
          socket.once('close', () => {
            try {
              clearTimeoutFn(killTimer);
            } catch {
              // Ignore
            }
          });
        } catch {
          // Ignore
        }
      }
    }
    return;
  }

  try {
    if (typeof socket.terminate === 'function') {
      socket.terminate();
    } else if (typeof socket.close === 'function') {
      socket.close();
    } else if (typeof socket.abort === 'function') {
      socket.abort();
    }
  } catch {
    // Ignore
  }
}

function isForbiddenUpgradeEvent(ev) {
  if (!ev || typeof ev !== 'object') return false;
  if (
    ev.statusCode === 403 ||
    ev.status === 403 ||
    ev.code === 403 ||
    ev.code === 'FEATURE_DISABLED'
  ) {
    return true;
  }
  const candidates = [
    ev.message,
    ev.reason,
    ev.error?.message,
    ev.error?.cause?.message,
  ];
  return candidates.some((text) => typeof text === 'string' && FORBIDDEN_UPGRADE_RE.test(text));
}

function buildRunnerTerminalWsUrl(serverUrl, runnerId) {
  const base = String(serverUrl || 'http://127.0.0.1:3456').replace(/\/+$/, '');
  const wsBase = base.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
  return `${wsBase}/api/runner/terminal/ws?runnerId=${encodeURIComponent(String(runnerId || ''))}`;
}

export function createRunnerTerminalClient({
  serverUrl,
  runnerId,
  token = '',
  enabled = false,
  maxSessions = DEFAULT_TERMINAL_MAX_SESSIONS,
  idleTimeoutMs = DEFAULT_TERMINAL_IDLE_TIMEOUT_MS,
  maxDurationMs = DEFAULT_TERMINAL_MAX_DURATION_MS,
  keepaliveMs = DEFAULT_RUNNER_TERMINAL_KEEPALIVE_MS,
  reconnectBaseMs = 1000,
  reconnectMaxMs = 30_000,
  getCwdContext = () => ({ cwdByProject: {}, projectsDir: '' }),
  logger = console,
  WebSocketClass = WsWebSocket || globalThis.WebSocket,
  ptyManager: customPtyManager = null,
  ptyOptions = {},
  getUidFn = null,
  getEuidFn = null,
  randomFn = Math.random,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  const runningAsRoot = isRunningAsRoot({ getUidFn, getEuidFn });
  const blockedReason = enabled && runningAsRoot ? 'root_forbidden' : '';
  const effectiveEnabled = Boolean(enabled) && !runningAsRoot;

  const ptyManager =
    customPtyManager ||
    createPtySessionManager({
      enabled: effectiveEnabled,
      maxSessions,
      idleTimeoutMs,
      maxDurationMs,
      getUidFn,
      getEuidFn,
      ...ptyOptions,
    });

  let ws = null;
  let connected = false;
  let stopped = false;
  let disabledByServer = false;
  let reconnectTimer = null;
  let keepaliveTimer = null;
  let reconnectAttempts = 0;

  const sendJson = (payload) => {
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  };

  const clearTimers = () => {
    if (reconnectTimer) {
      clearTimeoutFn(reconnectTimer);
      reconnectTimer = null;
    }
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
  };

  const scheduleReconnect = () => {
    if (stopped || disabledByServer || !effectiveEnabled) return;
    if (reconnectTimer) return;
    const delay = computeReconnectDelayMs({
      attempt: reconnectAttempts,
      baseMs: reconnectBaseMs,
      maxMs: reconnectMaxMs,
      randomFn,
    });
    reconnectAttempts += 1;
    reconnectTimer = setTimeoutFn(() => {
      reconnectTimer = null;
      connect();
    }, delay);
    reconnectTimer?.unref?.();
  };

  const haltOnForbidden = (detail = 'HTTP 403') => {
    if (disabledByServer) return;
    disabledByServer = true;
    stopped = true;
    connected = false;
    clearTimers();
    ptyManager.closeAll('disabled_by_server');
    const closingSocket = ws;
    ws = null;
    safeTeardownSocket(closingSocket, {
      mode: 'terminate',
      setTimeoutFn,
      clearTimeoutFn,
    });
    logger.log(
      `[runner] Web Terminal disabled by server (${detail}); halting terminal relay reconnect loop.`
    );
  };

  const handleServerMessage = (rawData) => {
    let msg;
    try {
      const str = typeof rawData === 'string' ? rawData : Buffer.from(rawData).toString('utf8');
      msg = JSON.parse(str);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    const type = String(msg.type || '');

    if (type === 'ping') {
      sendJson({ type: 'pong', ts: Number(msg.ts || Date.now()) });
      return;
    }
    if (type === 'pong') {
      return;
    }

    const sessionId = String(msg.sessionId || '');
    if (!sessionId) return;

    if (type === 'open') {
      const ctx = (typeof getCwdContext === 'function' ? getCwdContext() : {}) || {};
      const resolvedCwd = resolveSafeTerminalCwd({
        project: msg.project || '',
        requestedCwd: msg.cwd || '',
        cwdByProject: ctx.cwdByProject || {},
        projectsDir: ctx.projectsDir || '',
      });
      const cols = Number(msg.cols || 80);
      const rows = Number(msg.rows || 24);
      let readySent = false;

      try {
        const opened = ptyManager.openSession({
          sessionId,
          cwd: resolvedCwd,
          cols,
          rows,
          onReady: (info) => {
            if (readySent) return;
            readySent = true;
            sendJson({
              type: 'opened',
              sessionId,
              cwd: info?.cwd || resolvedCwd,
              cols: info?.cols || cols,
              rows: info?.rows || rows,
              pid: info?.pid || null,
              limits: ptyManager.getLimits(),
            });
          },
          onOutput: (data) => {
            sendJson({ type: 'output', sessionId, data });
          },
          onError: (err) => {
            sendJson({
              type: 'error',
              sessionId,
              code: err?.code || 'PTY_ERROR',
              message: err?.message || 'PTY bridge error.',
              fatal: !readySent,
            });
          },
          onExit: (info) => {
            sendJson({
              type: 'exit',
              sessionId,
              code: info?.code ?? null,
              signal: info?.signal || '',
              reason: info?.reason || 'process_exit',
            });
          },
        });
        // If a custom mock ptySpawnFn emitted synchronously or doesn't emit onReady, leave onReady to fire
        void opened;
      } catch (err) {
        sendJson({
          type: 'error',
          sessionId,
          code: err?.code || 'OPEN_FAILED',
          message: err?.message || 'Failed to open terminal PTY session.',
          fatal: true,
        });
      }
      return;
    }

    if (type === 'input') {
      if (typeof msg.data === 'string' && msg.data.length > 0) {
        ptyManager.writeInput(sessionId, msg.data);
      }
      return;
    }

    if (type === 'resize') {
      ptyManager.resize(sessionId, msg.cols, msg.rows);
      return;
    }

    if (type === 'close') {
      ptyManager.closeSession(sessionId, String(msg.reason || 'client_closed'));
    }
  };

  const connect = () => {
    if (stopped || disabledByServer || !effectiveEnabled) return;
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) return;
    if (typeof WebSocketClass !== 'function') {
      logger.error('[runner] Built-in WebSocket client is unavailable in this Node runtime.');
      return;
    }

    const wsUrl = buildRunnerTerminalWsUrl(serverUrl, runnerId);
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;

    let socket;
    try {
      socket = new WebSocketClass(wsUrl, { headers });
    } catch (err) {
      if (isForbiddenUpgradeEvent(err)) {
        haltOnForbidden('HTTP 403');
        return;
      }
      logger.error(`[runner] Failed to create terminal relay WebSocket: ${err.message}`);
      scheduleReconnect();
      return;
    }

    ws = socket;

    const onOpen = () => {
      if (ws !== socket) return;
      connected = true;
      reconnectAttempts = 0;
      const limits = ptyManager.getLimits();
      sendJson({
        type: 'hello',
        runnerId,
        terminalEnabled: true,
        maxSessions: limits.maxSessions,
        idleTimeoutMs: limits.idleTimeoutMs,
        maxDurationMs: limits.maxDurationMs,
      });
      if (keepaliveTimer) clearInterval(keepaliveTimer);
      keepaliveTimer = setInterval(() => {
        if (ws === socket && socket.readyState === 1) {
          sendJson({ type: 'ping', ts: Date.now() });
        }
      }, keepaliveMs);
      if (keepaliveTimer.unref) keepaliveTimer.unref();
      logger.log(`[runner] Web Terminal outbound relay connected (${runnerId}).`);
    };

    const onMessage = (event) => {
      if (ws !== socket) return;
      const payload = event && typeof event === 'object' && 'data' in event ? event.data : event;
      handleServerMessage(payload);
    };

    const onUnexpectedResponse = (_req, res) => {
      if (ws !== socket) return;
      const statusCode = Number(res?.statusCode || 0);
      try {
        res?.on?.('error', NOOP);
        res?.resume?.();
        res?.destroy?.();
      } catch {
        // Ignore
      }
      if (statusCode === 403) {
        haltOnForbidden('HTTP 403');
        return;
      }
      connected = false;
      ws = null;
      safeTeardownSocket(socket, {
        mode: 'terminate',
        setTimeoutFn,
        clearTimeoutFn,
      });
      if (!stopped && reconnectAttempts === 0) {
        logger.error(`[runner] Web Terminal relay rejected upgrade with HTTP ${statusCode || 'unknown'}.`);
      }
      scheduleReconnect();
    };

    const onClose = (eventOrCode, reasonBuf) => {
      if (ws !== socket) return;
      const reasonStr =
        typeof reasonBuf === 'string'
          ? reasonBuf
          : Buffer.isBuffer(reasonBuf)
            ? reasonBuf.toString('utf8')
            : '';
      if (
        isForbiddenUpgradeEvent(eventOrCode) ||
        (reasonStr && FORBIDDEN_UPGRADE_RE.test(reasonStr))
      ) {
        haltOnForbidden('HTTP 403');
        return;
      }
      const wasConnected = connected;
      connected = false;
      ws = null;
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      ptyManager.closeAll('tunnel_disconnected');
      if (wasConnected && !stopped && !disabledByServer) {
        logger.log('[runner] Web Terminal relay disconnected; scheduling reconnect.');
      }
      scheduleReconnect();
    };

    const onError = (err) => {
      if (ws !== socket) return;
      if (isForbiddenUpgradeEvent(err)) {
        haltOnForbidden('HTTP 403');
        return;
      }
      if (!stopped && !disabledByServer && reconnectAttempts === 0) {
        const msg = err?.message || err?.error?.message || 'connection error';
        logger.error(`[runner] Web Terminal relay error: ${msg}`);
      }
    };

    if (typeof socket.on === 'function') {
      socket.on('open', onOpen);
      socket.on('message', onMessage);
      socket.on('unexpected-response', onUnexpectedResponse);
      socket.on('close', onClose);
      socket.on('error', onError);
      socket._handoffDetach = () => {
        socket.off?.('open', onOpen) ?? socket.removeListener?.('open', onOpen);
        socket.off?.('message', onMessage) ?? socket.removeListener?.('message', onMessage);
        socket.off?.('unexpected-response', onUnexpectedResponse) ??
          socket.removeListener?.('unexpected-response', onUnexpectedResponse);
        socket.off?.('close', onClose) ?? socket.removeListener?.('close', onClose);
        socket.off?.('error', onError) ?? socket.removeListener?.('error', onError);
      };
    } else if (typeof socket.addEventListener === 'function') {
      socket.addEventListener('open', onOpen);
      socket.addEventListener('message', onMessage);
      socket.addEventListener('close', onClose);
      socket.addEventListener('error', onError);
      socket._handoffDetach = () => {
        socket.removeEventListener?.('open', onOpen);
        socket.removeEventListener?.('message', onMessage);
        socket.removeEventListener?.('close', onClose);
        socket.removeEventListener?.('error', onError);
      };
    }
  };

  return {
    start() {
      if (runningAsRoot && enabled) {
        logger.error(
          '[runner] SECURITY: HANDOFF_ENABLE_TERMINAL=true ignored because runner is executing as root (uid 0).'
        );
        return false;
      }
      if (!effectiveEnabled || disabledByServer) return false;
      stopped = false;
      connect();
      return true;
    },

    stop(reason = 'runner_shutdown') {
      stopped = true;
      connected = false;
      clearTimers();
      ptyManager.closeAll(reason);
      const closingSocket = ws;
      ws = null;
      safeTeardownSocket(closingSocket, {
        mode: 'close',
        closeCode: 1001,
        closeReason: 'Runner shutting down',
        killFallbackMs: 250,
        setTimeoutFn,
        clearTimeoutFn,
      });
    },

    isConnected() {
      return connected && ws !== null && ws.readyState === 1;
    },

    getCapabilities() {
      const limits = ptyManager.getLimits();
      const effectiveBlockedReason = disabledByServer ? 'disabled_by_server' : blockedReason;
      return {
        terminalEnabled: effectiveEnabled && !disabledByServer,
        terminalConnected: this.isConnected(),
        terminalMaxSessions: limits.maxSessions,
        terminalIdleTimeoutMs: limits.idleTimeoutMs,
        terminalMaxDurationMs: limits.maxDurationMs,
        terminalActiveSessions: ptyManager.activeCount(),
        ...(effectiveBlockedReason ? { terminalBlockedReason: effectiveBlockedReason } : {}),
      };
    },
  };
}

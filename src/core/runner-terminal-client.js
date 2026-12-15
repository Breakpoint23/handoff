import {
  createPtySessionManager,
  resolveSafeTerminalCwd,
  isRunningAsRoot,
  DEFAULT_TERMINAL_IDLE_TIMEOUT_MS,
  DEFAULT_TERMINAL_MAX_DURATION_MS,
  DEFAULT_TERMINAL_MAX_SESSIONS,
} from './pty-bridge.js';

export const DEFAULT_RUNNER_TERMINAL_KEEPALIVE_MS = 25_000;

export function buildRunnerTerminalWsUrl(serverUrl, runnerId) {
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
  WebSocketClass = globalThis.WebSocket,
  ptyManager: customPtyManager = null,
  ptyOptions = {},
  getUidFn = null,
  getEuidFn = null,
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
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (keepaliveTimer) {
      clearInterval(keepaliveTimer);
      keepaliveTimer = null;
    }
  };

  const scheduleReconnect = () => {
    if (stopped || !effectiveEnabled) return;
    if (reconnectTimer) return;
    const delay = Math.min(reconnectMaxMs, reconnectBaseMs * Math.pow(2, Math.min(reconnectAttempts, 6)));
    reconnectAttempts += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
    if (reconnectTimer.unref) reconnectTimer.unref();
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
    if (stopped || !effectiveEnabled) return;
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

    const onClose = () => {
      if (ws !== socket) return;
      const wasConnected = connected;
      connected = false;
      ws = null;
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
      ptyManager.closeAll('tunnel_disconnected');
      if (wasConnected && !stopped) {
        logger.log('[runner] Web Terminal relay disconnected; scheduling reconnect.');
      }
      scheduleReconnect();
    };

    const onError = (err) => {
      if (!stopped && reconnectAttempts === 0) {
        const msg = err?.message || err?.error?.message || 'connection error';
        logger.error(`[runner] Web Terminal relay error: ${msg}`);
      }
    };

    if (typeof socket.addEventListener === 'function') {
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
    } else if (typeof socket.on === 'function') {
      socket.on('open', onOpen);
      socket.on('message', onMessage);
      socket.on('close', onClose);
      socket.on('error', onError);
      socket._handoffDetach = () => {
        socket.off?.('open', onOpen) ?? socket.removeListener?.('open', onOpen);
        socket.off?.('message', onMessage) ?? socket.removeListener?.('message', onMessage);
        socket.off?.('close', onClose) ?? socket.removeListener?.('close', onClose);
        socket.off?.('error', onError) ?? socket.removeListener?.('error', onError);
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
      if (!effectiveEnabled) return false;
      stopped = false;
      connect();
      return true;
    },

    stop(reason = 'runner_shutdown') {
      stopped = true;
      connected = false;
      clearTimers();
      ptyManager.closeAll(reason);
      if (ws) {
        const closingSocket = ws;
        ws = null;
        try {
          closingSocket._handoffDetach?.();
        } catch {
          // Ignore
        }
        // Keep a no-op error listener on EventEmitter sockets so close()/terminate() never triggers an unhandled 'error' crash
        if (typeof closingSocket.on === 'function') {
          try {
            closingSocket.on('error', () => {});
          } catch {
            // Ignore
          }
        }
        try {
          closingSocket.close?.(1001, 'Runner shutting down');
        } catch {
          // Ignore
        }
        // Fallback hard-terminate so a half-open socket never keeps the Node event loop alive
        const killTimer = setTimeout(() => {
          try {
            if (typeof closingSocket.terminate === 'function') {
              closingSocket.terminate();
            } else if (typeof closingSocket.abort === 'function') {
              closingSocket.abort();
            }
          } catch {
            // Ignore
          }
        }, 250);
        if (killTimer.unref) killTimer.unref();
      }
    },

    isConnected() {
      return connected && ws !== null && ws.readyState === 1;
    },

    getCapabilities() {
      const limits = ptyManager.getLimits();
      return {
        terminalEnabled: effectiveEnabled,
        terminalConnected: this.isConnected(),
        terminalMaxSessions: limits.maxSessions,
        terminalIdleTimeoutMs: limits.idleTimeoutMs,
        terminalMaxDurationMs: limits.maxDurationMs,
        terminalActiveSessions: ptyManager.activeCount(),
        ...(blockedReason ? { terminalBlockedReason: blockedReason } : {}),
      };
    },
  };
}

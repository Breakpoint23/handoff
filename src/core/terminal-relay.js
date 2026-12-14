import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { clampTerminalDimension } from './pty-bridge.js';

/**
 * Server-side Pure-JS WebSocket Relay for Handoff v2 Web Terminal (FEAT-022).
 *
 * Bridges authenticated browser WebSockets (/api/terminal/ws) to outbound-only
 * host runner WebSocket tunnels (/api/runner/terminal/ws) with:
 * - Structured JSON framing (input, resize, ping, pong, close)
 * - Frame size limits and per-session input rate limits
 * - 25s keepalive pings for reverse proxy (Coolify/Traefik) compatibility
 * - Concurrent session caps and Postgres audit log recording
 */

export const DEFAULT_KEEPALIVE_MS = 25_000;
export const DEFAULT_MAX_BROWSER_PAYLOAD_BYTES = 64 * 1024;
export const DEFAULT_MAX_RUNNER_PAYLOAD_BYTES = 256 * 1024;
export const DEFAULT_MAX_INPUT_BYTES = 16 * 1024;
export const DEFAULT_MAX_INPUT_MSGS_PER_SEC = 200;
export const DEFAULT_MAX_INPUT_BYTES_PER_SEC = 64 * 1024;
export const DEFAULT_MAX_SESSIONS_PER_RUNNER = 2;
export const DEFAULT_OPEN_TIMEOUT_MS = 10_000;

const WS_OPEN = 1;

function truncateWsReason(reason, maxBytes = 120) {
  const buf = Buffer.from(String(reason || ''), 'utf8');
  if (buf.length <= maxBytes) return buf.toString('utf8');
  return buf.subarray(0, maxBytes).toString('utf8').replace(/\uFFFD+$/, '');
}

function safeJsonSend(ws, payload) {
  if (!ws || ws.readyState !== WS_OPEN) return false;
  try {
    ws.send(JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export function validateBrowserTerminalFrame(rawData, { maxInputBytes = DEFAULT_MAX_INPUT_BYTES } = {}) {
  const rawStr = typeof rawData === 'string' ? rawData : Buffer.from(rawData).toString('utf8');
  let msg;
  try {
    msg = JSON.parse(rawStr);
  } catch {
    return { ok: false, code: 'INVALID_JSON', error: 'Terminal frame must be valid JSON.' };
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
    return { ok: false, code: 'INVALID_FRAME', error: 'Terminal frame must be a JSON object.' };
  }

  const type = String(msg.type || '').trim();
  if (type === 'input') {
    if (typeof msg.data !== 'string') {
      return { ok: false, code: 'INVALID_INPUT', error: 'input frame requires string data.' };
    }
    const byteLen = Buffer.byteLength(msg.data, 'utf8');
    if (byteLen > maxInputBytes) {
      return {
        ok: false,
        code: 'FRAME_TOO_LARGE',
        error: `Input chunk exceeds maximum size (${maxInputBytes} bytes).`,
      };
    }
    return { ok: true, frame: { type: 'input', data: msg.data }, byteLen };
  }

  if (type === 'resize') {
    const cols = Number(msg.cols);
    const rows = Number(msg.rows);
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) {
      return { ok: false, code: 'INVALID_RESIZE', error: 'resize requires numeric cols and rows.' };
    }
    return {
      ok: true,
      frame: {
        type: 'resize',
        cols: clampTerminalDimension(cols, 20, 400, 80),
        rows: clampTerminalDimension(rows, 5, 150, 24),
      },
      byteLen: 0,
    };
  }

  if (type === 'ping') {
    return { ok: true, frame: { type: 'ping', ts: Number(msg.ts || Date.now()) }, byteLen: 0 };
  }

  if (type === 'pong') {
    return { ok: true, frame: { type: 'pong', ts: Number(msg.ts || Date.now()) }, byteLen: 0 };
  }

  if (type === 'close') {
    const reason = String(msg.reason || 'client_closed').slice(0, 120);
    return { ok: true, frame: { type: 'close', reason }, byteLen: 0 };
  }

  return { ok: false, code: 'UNKNOWN_FRAME_TYPE', error: `Unsupported terminal frame type "${type}".` };
}

export function createTerminalRelay({
  store = null,
  hub = null,
  keepaliveIntervalMs = DEFAULT_KEEPALIVE_MS,
  maxBrowserPayloadBytes = DEFAULT_MAX_BROWSER_PAYLOAD_BYTES,
  maxRunnerPayloadBytes = DEFAULT_MAX_RUNNER_PAYLOAD_BYTES,
  maxInputBytes = DEFAULT_MAX_INPUT_BYTES,
  maxInputMsgsPerSec = DEFAULT_MAX_INPUT_MSGS_PER_SEC,
  maxInputBytesPerSec = DEFAULT_MAX_INPUT_BYTES_PER_SEC,
  maxSessionsPerRunner = DEFAULT_MAX_SESSIONS_PER_RUNNER,
  openTimeoutMs = DEFAULT_OPEN_TIMEOUT_MS,
  nowFn = () => Date.now(),
} = {}) {
  const browserWss = new WebSocketServer({
    noServer: true,
    maxPayload: maxBrowserPayloadBytes,
  });
  const runnerWss = new WebSocketServer({
    noServer: true,
    maxPayload: maxRunnerPayloadBytes,
  });

  // runnerId -> { runnerId, ws, connectedAt, terminalEnabled, maxSessions, idleTimeoutMs, maxDurationMs, missedPongs, sessions: Set<string> }
  const runnerTunnels = new Map();
  // sessionId -> { id, runnerId, username, ip, project, cwd, cols, rows, browserWs, runnerEntry, startedAt, openTimer, opened, closed, missedPongs, rateWindowStart, rateMsgs, rateBytes }
  const activeSessions = new Map();

  const emitAuditUpdate = (payload) => {
    try {
      hub?.emitGlobal?.('terminal_updated', payload);
    } catch {
      // Ignore SSE errors
    }
  };

  const recordSessionClosed = async (session, closeReason, exitCode = null) => {
    if (session.auditClosed) return;
    session.auditClosed = true;
    const endedAt = new Date(nowFn()).toISOString();
    if (store && typeof store.closeTerminalSession === 'function') {
      try {
        await store.closeTerminalSession(session.id, {
          closeReason: String(closeReason || 'closed').slice(0, 120),
          exitCode: exitCode === undefined ? null : exitCode,
          endedAt,
        });
      } catch {
        // Never crash relay on audit write failure
      }
    }
    emitAuditUpdate({
      sessionId: session.id,
      runnerId: session.runnerId,
      status: 'closed',
      closeReason,
    });
  };

  const teardownSession = async (
    sessionId,
    {
      reason = 'closed',
      exitCode = null,
      signal = '',
      notifyRunner = true,
      notifyBrowser = true,
      browserCloseCode = 1000,
    } = {}
  ) => {
    const session = activeSessions.get(sessionId);
    if (!session || session.closed) return;
    session.closed = true;
    activeSessions.delete(sessionId);

    if (session.openTimer) {
      clearTimeout(session.openTimer);
      session.openTimer = null;
    }

    const runnerEntry = runnerTunnels.get(session.runnerId);
    if (runnerEntry) {
      runnerEntry.sessions.delete(sessionId);
      if (notifyRunner) {
        safeJsonSend(runnerEntry.ws, { type: 'close', sessionId, reason });
      }
    }

    if (notifyBrowser && session.browserWs) {
      safeJsonSend(session.browserWs, {
        type: 'exit',
        code: exitCode,
        signal,
        reason,
      });
      try {
        if (session.browserWs.readyState === WS_OPEN) {
          session.browserWs.close(browserCloseCode, truncateWsReason(reason));
        }
      } catch {
        // Ignore
      }
    }

    await recordSessionClosed(session, reason, exitCode);
  };

  const checkInputRateLimit = (session, byteLen) => {
    const now = nowFn();
    if (now - session.rateWindowStart >= 1000) {
      session.rateWindowStart = now;
      session.rateMsgs = 0;
      session.rateBytes = 0;
    }
    session.rateMsgs += 1;
    session.rateBytes += byteLen;
    if (session.rateMsgs > maxInputMsgsPerSec || session.rateBytes > maxInputBytesPerSec) {
      return false;
    }
    return true;
  };

  const keepaliveTimer = setInterval(() => {
    const ts = nowFn();
    for (const [runnerId, entry] of runnerTunnels.entries()) {
      if (entry.ws.readyState !== WS_OPEN) continue;
      if (entry.missedPongs >= 2) {
        try {
          entry.ws.terminate();
        } catch {
          // Ignore
        }
        continue;
      }
      entry.missedPongs += 1;
      try {
        entry.ws.ping();
      } catch {
        // Ignore
      }
      safeJsonSend(entry.ws, { type: 'ping', ts });
    }

    for (const [sessionId, session] of activeSessions.entries()) {
      if (session.browserWs.readyState !== WS_OPEN) continue;
      if (session.missedPongs >= 2) {
        teardownSession(sessionId, {
          reason: 'keepalive_timeout',
          notifyRunner: true,
          notifyBrowser: false,
        }).catch(() => {});
        try {
          session.browserWs.terminate();
        } catch {
          // Ignore
        }
        continue;
      }
      session.missedPongs += 1;
      try {
        session.browserWs.ping();
      } catch {
        // Ignore
      }
      safeJsonSend(session.browserWs, { type: 'ping', ts });
    }
  }, keepaliveIntervalMs);
  if (keepaliveTimer.unref) keepaliveTimer.unref();

  return {
    getConnectedRunnerIds() {
      return Array.from(runnerTunnels.keys());
    },

    getRunnerTerminalStatus(runnerId) {
      const entry = runnerTunnels.get(runnerId);
      if (!entry || entry.ws.readyState !== WS_OPEN) {
        return {
          connected: false,
          terminalEnabled: false,
          activeSessions: 0,
          maxSessions: maxSessionsPerRunner,
        };
      }
      return {
        connected: true,
        terminalEnabled: Boolean(entry.terminalEnabled),
        activeSessions: entry.sessions.size,
        maxSessions: entry.maxSessions || maxSessionsPerRunner,
        idleTimeoutMs: entry.idleTimeoutMs || null,
        maxDurationMs: entry.maxDurationMs || null,
        connectedAt: entry.connectedAt,
      };
    },

    getStats() {
      const runners = {};
      for (const id of runnerTunnels.keys()) {
        runners[id] = this.getRunnerTerminalStatus(id);
      }
      return {
        connectedRunners: runnerTunnels.size,
        activeSessions: activeSessions.size,
        runners,
      };
    },

    handleRunnerUpgrade(req, socket, head, { runnerId }) {
      const cleanRunnerId = String(runnerId || '').trim();
      runnerWss.handleUpgrade(req, socket, head, (ws) => {
        // Replace any stale tunnel for the same runnerId
        const existing = runnerTunnels.get(cleanRunnerId);
        if (existing && existing.ws !== ws) {
          try {
            existing.ws.close(4001, 'Replaced by newer runner connection');
          } catch {
            // Ignore
          }
          for (const sid of Array.from(existing.sessions)) {
            teardownSession(sid, {
              reason: 'runner_reconnected',
              notifyRunner: false,
              notifyBrowser: true,
              browserCloseCode: 4503,
            }).catch(() => {});
          }
          runnerTunnels.delete(cleanRunnerId);
        }

        const entry = {
          runnerId: cleanRunnerId,
          ws,
          connectedAt: new Date(nowFn()).toISOString(),
          terminalEnabled: true,
          maxSessions: maxSessionsPerRunner,
          idleTimeoutMs: null,
          maxDurationMs: null,
          missedPongs: 0,
          sessions: new Set(),
        };
        runnerTunnels.set(cleanRunnerId, entry);
        hub?.emitGlobal?.('runner_updated', { runnerId: cleanRunnerId, terminalConnected: true });

        ws.on('pong', () => {
          entry.missedPongs = 0;
        });

        ws.on('message', (raw) => {
          entry.missedPongs = 0;
          let msg;
          try {
            msg = JSON.parse(raw.toString('utf8'));
          } catch {
            return;
          }
          if (!msg || typeof msg !== 'object') return;
          const type = String(msg.type || '');

          if (type === 'hello') {
            entry.terminalEnabled = msg.terminalEnabled !== false;
            if (Number.isFinite(Number(msg.maxSessions))) {
              entry.maxSessions = Math.max(1, Math.min(maxSessionsPerRunner, Math.floor(Number(msg.maxSessions))));
            }
            if (Number.isFinite(Number(msg.idleTimeoutMs))) {
              entry.idleTimeoutMs = Number(msg.idleTimeoutMs);
            }
            if (Number.isFinite(Number(msg.maxDurationMs))) {
              entry.maxDurationMs = Number(msg.maxDurationMs);
            }
            return;
          }

          if (type === 'ping') {
            safeJsonSend(ws, { type: 'pong', ts: Number(msg.ts || nowFn()) });
            return;
          }
          if (type === 'pong') {
            return;
          }

          const sessionId = String(msg.sessionId || '');
          const session = activeSessions.get(sessionId);
          if (!session || session.runnerId !== cleanRunnerId) return;

          if (type === 'opened') {
            session.opened = true;
            if (session.openTimer) {
              clearTimeout(session.openTimer);
              session.openTimer = null;
            }
            if (msg.cwd) session.cwd = String(msg.cwd);
            if (Number.isFinite(Number(msg.cols))) session.cols = clampTerminalDimension(msg.cols, 20, 400, session.cols);
            if (Number.isFinite(Number(msg.rows))) session.rows = clampTerminalDimension(msg.rows, 5, 150, session.rows);

            if (store && typeof store.updateTerminalSession === 'function') {
              store
                .updateTerminalSession(session.id, {
                  cwd: session.cwd,
                  cols: session.cols,
                  rows: session.rows,
                  status: 'active',
                })
                .catch(() => {});
            }

            safeJsonSend(session.browserWs, {
              type: 'ready',
              sessionId: session.id,
              runnerId: session.runnerId,
              project: session.project,
              cwd: session.cwd,
              cols: session.cols,
              rows: session.rows,
              limits: msg.limits || {
                idleTimeoutMs: entry.idleTimeoutMs,
                maxDurationMs: entry.maxDurationMs,
                maxSessions: entry.maxSessions,
              },
            });
            emitAuditUpdate({
              sessionId: session.id,
              runnerId: session.runnerId,
              status: 'active',
              cwd: session.cwd,
            });
            return;
          }

          if (type === 'output') {
            if (typeof msg.data === 'string' && msg.data.length > 0) {
              safeJsonSend(session.browserWs, { type: 'output', data: msg.data });
            }
            return;
          }

          if (type === 'error') {
            const code = String(msg.code || 'RUNNER_ERROR');
            const message = String(msg.message || 'Runner terminal error.');
            safeJsonSend(session.browserWs, { type: 'error', code, message });
            if (!session.opened || msg.fatal !== false) {
              teardownSession(session.id, {
                reason: code.toLowerCase(),
                notifyRunner: false,
                notifyBrowser: false,
              }).catch(() => {});
              try {
                if (session.browserWs.readyState === WS_OPEN) {
                  session.browserWs.close(4500, truncateWsReason(message));
                }
              } catch {
                // Ignore
              }
            }
            return;
          }

          if (type === 'exit') {
            teardownSession(session.id, {
              reason: String(msg.reason || 'process_exit'),
              exitCode: msg.code ?? null,
              signal: String(msg.signal || ''),
              notifyRunner: false,
              notifyBrowser: true,
              browserCloseCode: 1000,
            }).catch(() => {});
          }
        });

        let disconnected = false;
        const handleDisconnect = () => {
          if (disconnected) return;
          disconnected = true;
          const isCurrentTunnel = runnerTunnels.get(cleanRunnerId)?.ws === ws;
          if (isCurrentTunnel) {
            runnerTunnels.delete(cleanRunnerId);
          }
          for (const sid of Array.from(entry.sessions)) {
            teardownSession(sid, {
              reason: isCurrentTunnel ? 'runner_disconnected' : 'runner_reconnected',
              notifyRunner: false,
              notifyBrowser: true,
              browserCloseCode: 4503,
            }).catch(() => {});
          }
          if (isCurrentTunnel) {
            if (store && typeof store.closeStaleTerminalSessions === 'function') {
              store
                .closeStaleTerminalSessions({
                  runnerId: cleanRunnerId,
                  closeReason: 'runner_disconnected',
                })
                .catch(() => {});
            }
            hub?.emitGlobal?.('runner_updated', { runnerId: cleanRunnerId, terminalConnected: false });
          }
        };

        ws.on('close', handleDisconnect);
        ws.on('error', () => {
          // 'close' follows 'error'
        });
      });
    },

    handleBrowserUpgrade({ req, socket, head, ticket, ip = '', urlObj = null }) {
      browserWss.handleUpgrade(req, socket, head, async (ws) => {
        const runnerId = String(ticket?.runnerId || '').trim();
        const runnerEntry = runnerTunnels.get(runnerId);

        if (!runnerEntry || runnerEntry.ws.readyState !== WS_OPEN || !runnerEntry.terminalEnabled) {
          safeJsonSend(ws, {
            type: 'error',
            code: 'RUNNER_TERMINAL_UNAVAILABLE',
            message: `Runner "${runnerId}" does not have an active Web Terminal connection (ensure HANDOFF_ENABLE_TERMINAL=true on the runner).`,
          });
          ws.close(4503, 'Runner terminal unavailable');
          return;
        }

        const runnerLimit = Math.min(maxSessionsPerRunner, runnerEntry.maxSessions || maxSessionsPerRunner);
        if (runnerEntry.sessions.size >= runnerLimit) {
          safeJsonSend(ws, {
            type: 'error',
            code: 'MAX_SESSIONS_REACHED',
            message: `Runner "${runnerId}" already has ${runnerLimit} active terminal session(s). Close one before opening another.`,
          });
          ws.close(4429, 'Max concurrent terminal sessions reached');
          return;
        }

        const params = urlObj?.searchParams || new URL(req.url, 'http://localhost').searchParams;
        const cols = clampTerminalDimension(params.get('cols'), 20, 400, 80);
        const rows = clampTerminalDimension(params.get('rows'), 5, 150, 24);
        const project = String(ticket?.project || params.get('project') || '').trim();
        const requestedCwd = String(params.get('cwd') || '').trim();
        const sessionId = crypto.randomUUID();
        const startedAt = new Date(nowFn()).toISOString();

        const session = {
          id: sessionId,
          runnerId,
          username: String(ticket?.username || 'admin'),
          ip: String(ip || ''),
          project,
          cwd: requestedCwd,
          cols,
          rows,
          browserWs: ws,
          runnerEntry,
          startedAt,
          opened: false,
          openSent: false,
          closed: false,
          auditClosed: false,
          earlyCloseReason: '',
          missedPongs: 0,
          openTimer: null,
          rateWindowStart: nowFn(),
          rateMsgs: 0,
          rateBytes: 0,
        };

        activeSessions.set(sessionId, session);
        runnerEntry.sessions.add(sessionId);

        const earlyFrames = [];

        const processBrowserMessage = (raw) => {
          session.missedPongs = 0;
          if (session.closed) return;

          const parsed = validateBrowserTerminalFrame(raw, { maxInputBytes });
          if (!parsed.ok) {
            safeJsonSend(ws, { type: 'error', code: parsed.code, message: parsed.error });
            if (parsed.code === 'FRAME_TOO_LARGE') {
              teardownSession(sessionId, {
                reason: 'frame_too_large',
                notifyRunner: session.openSent,
                notifyBrowser: false,
              }).catch(() => {});
              try {
                ws.close(1009, truncateWsReason(parsed.error));
              } catch {
                // Ignore
              }
            }
            return;
          }

          const frame = parsed.frame;
          if (frame.type === 'ping') {
            safeJsonSend(ws, { type: 'pong', ts: frame.ts });
            return;
          }
          if (frame.type === 'pong') {
            return;
          }
          if (frame.type === 'close') {
            teardownSession(sessionId, {
              reason: frame.reason || 'client_closed',
              notifyRunner: session.openSent,
              notifyBrowser: true,
              browserCloseCode: 1000,
            }).catch(() => {});
            return;
          }

          if (!session.openSent) {
            if (earlyFrames.length < 32) earlyFrames.push(raw);
            return;
          }

          const currentRunner = runnerTunnels.get(runnerId);
          if (!currentRunner || currentRunner.ws.readyState !== WS_OPEN) {
            teardownSession(sessionId, {
              reason: 'runner_disconnected',
              notifyRunner: false,
              notifyBrowser: true,
              browserCloseCode: 4503,
            }).catch(() => {});
            return;
          }

          if (frame.type === 'input') {
            if (!checkInputRateLimit(session, parsed.byteLen)) {
              safeJsonSend(ws, {
                type: 'error',
                code: 'RATE_LIMITED',
                message: 'Terminal input rate limit exceeded.',
              });
              return;
            }
            safeJsonSend(currentRunner.ws, { type: 'input', sessionId, data: frame.data });
            return;
          }

          if (frame.type === 'resize') {
            session.cols = frame.cols;
            session.rows = frame.rows;
            safeJsonSend(currentRunner.ws, {
              type: 'resize',
              sessionId,
              cols: frame.cols,
              rows: frame.rows,
            });
          }
        };

        // Attach WebSocket listeners synchronously BEFORE any async DB work so early
        // close/error/message events are never missed and cannot spawn orphaned PTYs.
        ws.on('pong', () => {
          session.missedPongs = 0;
        });

        ws.on('message', processBrowserMessage);

        ws.on('close', (_code, reasonBuf) => {
          const closeText = reasonBuf ? reasonBuf.toString('utf8').trim() : '';
          session.earlyCloseReason = closeText || 'client_disconnected';
          teardownSession(sessionId, {
            reason: session.earlyCloseReason,
            notifyRunner: session.openSent,
            notifyBrowser: false,
          }).catch(() => {});
        });

        ws.on('error', () => {
          session.earlyCloseReason = 'client_socket_error';
          teardownSession(sessionId, {
            reason: 'client_socket_error',
            notifyRunner: session.openSent,
            notifyBrowser: false,
          }).catch(() => {});
        });

        if (store && typeof store.createTerminalSession === 'function') {
          try {
            await store.createTerminalSession({
              id: sessionId,
              username: session.username,
              ip: session.ip,
              runnerId,
              projectSlug: project,
              cwd: requestedCwd,
              cols,
              rows,
              startedAt,
            });
          } catch {
            // Do not block terminal relay if audit write fails
          }
        }

        // Verify browser and runner tunnel are still alive after async audit insert
        const activeRunner = runnerTunnels.get(runnerId);
        if (session.closed || ws.readyState !== WS_OPEN) {
          session.auditClosed = false;
          await recordSessionClosed(session, session.earlyCloseReason || 'client_disconnected');
          return;
        }
        if (!activeRunner || activeRunner.ws.readyState !== WS_OPEN || !activeRunner.terminalEnabled) {
          safeJsonSend(ws, {
            type: 'error',
            code: 'RUNNER_TERMINAL_UNAVAILABLE',
            message: `Runner "${runnerId}" disconnected before terminal session opened.`,
          });
          await teardownSession(sessionId, {
            reason: 'runner_disconnected',
            notifyRunner: false,
            notifyBrowser: false,
          });
          try {
            ws.close(4503, 'Runner terminal unavailable');
          } catch {
            // Ignore
          }
          return;
        }

        session.openTimer = setTimeout(() => {
          if (!session.opened && !session.closed) {
            safeJsonSend(ws, {
              type: 'error',
              code: 'OPEN_TIMEOUT',
              message: 'Timed out waiting for host runner to start PTY session.',
            });
            teardownSession(sessionId, {
              reason: 'open_timeout',
              notifyRunner: true,
              notifyBrowser: false,
            }).catch(() => {});
            try {
              ws.close(4504, 'Open timeout');
            } catch {
              // Ignore
            }
          }
        }, openTimeoutMs);
        if (session.openTimer.unref) session.openTimer.unref();

        session.openSent = true;
        safeJsonSend(activeRunner.ws, {
          type: 'open',
          sessionId,
          username: session.username,
          ip: session.ip,
          project,
          cwd: requestedCwd,
          cols,
          rows,
        });

        while (earlyFrames.length > 0 && !session.closed) {
          processBrowserMessage(earlyFrames.shift());
        }
      });
    },

    closeAll() {
      clearInterval(keepaliveTimer);
      for (const sessionId of Array.from(activeSessions.keys())) {
        const s = activeSessions.get(sessionId);
        teardownSession(sessionId, {
          reason: 'server_shutdown',
          notifyRunner: true,
          notifyBrowser: true,
          browserCloseCode: 1001,
        }).catch(() => {});
        const t = setTimeout(() => {
          try {
            s?.browserWs?.terminate?.();
          } catch {
            // Ignore
          }
        }, 100);
        if (t.unref) t.unref();
      }
      for (const entry of runnerTunnels.values()) {
        try {
          entry.ws.close(1001, 'Server shutting down');
          const t = setTimeout(() => {
            try {
              entry.ws.terminate();
            } catch {
              // Ignore
            }
          }, 100);
          if (t.unref) t.unref();
        } catch {
          // Ignore
        }
      }
      runnerTunnels.clear();
      try {
        browserWss.close();
      } catch {
        // Ignore
      }
      try {
        runnerWss.close();
      } catch {
        // Ignore
      }
    },
  };
}

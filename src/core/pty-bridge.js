import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PTY_HELPER_PATH = path.join(__dirname, 'pty-helper.py');

export const DEFAULT_TERMINAL_IDLE_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes
export const DEFAULT_TERMINAL_MAX_DURATION_MS = 60 * 60 * 1000; // 60 minutes
export const DEFAULT_TERMINAL_MAX_SESSIONS = 2;

export const TERMINAL_SCRUBBED_ENV_KEYS = Object.freeze([
  'HANDOFF_RUNNER_TOKEN',
  'DATABASE_URL',
  'HANDOFF_SESSION_SECRET',
  'HANDOFF_AUTH_PASSWORD',
  'HANDOFF_AUTH_PASSWORD_HASH',
  'PGPASSWORD',
]);

const SCRUBBED_KEY_PATTERNS = [
  /^HANDOFF_(RUNNER_TOKEN|SESSION_SECRET|AUTH_PASSWORD|AUTH_PASSWORD_HASH|DB_PASSWORD)$/i,
  /^PGPASSWORD$/i,
  /^DATABASE_URL$/i,
];

export function clampTerminalDimension(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

export function isRunningAsRoot({ getUidFn = null, getEuidFn = null } = {}) {
  const uidFn = getUidFn || (typeof process.getuid === 'function' ? () => process.getuid() : null);
  const euidFn = getEuidFn || (typeof process.geteuid === 'function' ? () => process.geteuid() : null);
  const uid = uidFn ? uidFn() : null;
  const euid = euidFn ? euidFn() : null;
  return uid === 0 || euid === 0;
}

/**
 * Return a copy of baseEnv with all Handoff/database secrets removed
 * and safe interactive terminal defaults applied.
 */
export function buildSafeTerminalEnv(baseEnv = process.env, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined || v === null) continue;
    if (TERMINAL_SCRUBBED_ENV_KEYS.includes(k)) continue;
    if (SCRUBBED_KEY_PATTERNS.some((re) => re.test(k))) continue;
    env[k] = String(v);
  }
  env.TERM = env.TERM && env.TERM !== 'dumb' ? env.TERM : 'xterm-256color';
  env.COLORTERM = env.COLORTERM || 'truecolor';
  env.HANDOFF_TERMINAL = '1';
  if (!env.LANG) env.LANG = 'C.UTF-8';
  for (const [k, v] of Object.entries(extra || {})) {
    if (v !== undefined && v !== null) env[k] = String(v);
  }
  return env;
}

function isExistingDir(dirPath) {
  try {
    return Boolean(dirPath && fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory());
  } catch {
    return false;
  }
}

function isWithinDir(candidate, root) {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Resolve a requested project slug or directory into a validated existing
 * working directory bounded to mapped project paths, projectsDir, or home.
 */
export function resolveSafeTerminalCwd({
  project = '',
  requestedCwd = '',
  cwdByProject = {},
  projectsDir = '',
  fallbackCwd = '',
} = {}) {
  const cleanProject = String(project || '').trim();
  if (cleanProject && cwdByProject && cwdByProject[cleanProject]) {
    const mapped = path.resolve(cwdByProject[cleanProject]);
    if (isExistingDir(mapped)) return mapped;
  }

  const allowedRoots = [];
  if (cwdByProject && typeof cwdByProject === 'object') {
    for (const dir of Object.values(cwdByProject)) {
      if (isExistingDir(dir)) allowedRoots.push(path.resolve(dir));
    }
  }
  if (isExistingDir(projectsDir)) allowedRoots.push(path.resolve(projectsDir));
  const homeDir = os.homedir();
  if (isExistingDir(homeDir)) allowedRoots.push(path.resolve(homeDir));

  const cleanReq = String(requestedCwd || '').trim();
  if (cleanReq) {
    const resolvedReq = path.resolve(cleanReq);
    if (isExistingDir(resolvedReq) && allowedRoots.some((root) => isWithinDir(resolvedReq, root))) {
      return resolvedReq;
    }
  }

  if (cwdByProject?.general && isExistingDir(cwdByProject.general)) {
    return path.resolve(cwdByProject.general);
  }
  if (isExistingDir(fallbackCwd)) return path.resolve(fallbackCwd);
  if (isExistingDir(projectsDir)) return path.resolve(projectsDir);
  if (isExistingDir(homeDir)) return path.resolve(homeDir);
  return process.cwd();
}

export function resolveDefaultShell(env = process.env) {
  const candidates = [env?.SHELL, '/bin/bash', '/usr/bin/bash', '/bin/zsh', '/bin/sh'].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      }
    } catch {
      // Try next candidate
    }
  }
  return '/bin/sh';
}

/**
 * Spawn a single interactive PTY session backed by python3 pty-helper.py.
 */
export function spawnPtySession({
  cwd = process.cwd(),
  cols = 80,
  rows = 24,
  shell = '',
  pythonCommand = 'python3',
  env = process.env,
  spawnFn = spawn,
  getUidFn = null,
  getEuidFn = null,
  onReady = null,
  onOutput = null,
  onExit = null,
  onError = null,
} = {}) {
  if (isRunningAsRoot({ getUidFn, getEuidFn })) {
    const err = new Error('Refusing to start Web Terminal PTY as root user.');
    err.code = 'ROOT_FORBIDDEN';
    throw err;
  }

  const safeCols = clampTerminalDimension(cols, 20, 400, 80);
  const safeRows = clampTerminalDimension(rows, 5, 150, 24);
  const safeEnv = buildSafeTerminalEnv(env);
  const resolvedShell = shell || resolveDefaultShell(safeEnv);
  const resolvedCwd = isExistingDir(cwd) ? path.resolve(cwd) : os.homedir();

  const child = spawnFn(
    pythonCommand,
    [
      '-u',
      PTY_HELPER_PATH,
      '--cwd',
      resolvedCwd,
      '--shell',
      resolvedShell,
      '--cols',
      String(safeCols),
      '--rows',
      String(safeRows),
    ],
    {
      cwd: resolvedCwd,
      env: safeEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    }
  );

  let closed = false;
  let exitEmitted = false;
  let pendingCloseReason = '';
  let stdoutBuf = '';
  let stderrBuf = '';
  let killTimer = null;
  let hardTimer = null;

  const emitExitOnce = (payload) => {
    if (exitEmitted) return;
    exitEmitted = true;
    closed = true;
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    if (hardTimer) {
      clearTimeout(hardTimer);
      hardTimer = null;
    }
    if (typeof onExit === 'function') {
      onExit({
        code: payload.code ?? null,
        signal: payload.signal || '',
        reason: pendingCloseReason || payload.reason || 'process_exit',
      });
    }
  };

  const writeFrame = (obj) => {
    if (closed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
    try {
      child.stdin.write(`${JSON.stringify(obj)}\n`);
      return true;
    } catch {
      return false;
    }
  };

  child.stdout?.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nlIdx;
    while ((nlIdx = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nlIdx).trim();
      stdoutBuf = stdoutBuf.slice(nlIdx + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.type === 'ready') {
        if (typeof onReady === 'function') onReady(msg);
      } else if (msg.type === 'output') {
        if (typeof msg.data === 'string' && msg.data.length > 0 && typeof onOutput === 'function') {
          onOutput(msg.data);
        }
      } else if (msg.type === 'error') {
        if (typeof onError === 'function') {
          const err = new Error(msg.message || 'PTY bridge error');
          err.code = msg.code || 'PTY_ERROR';
          onError(err);
        }
      } else if (msg.type === 'exit') {
        emitExitOnce(msg);
      }
    }
  });

  child.stderr?.on('data', (chunk) => {
    stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-4096);
  });

  child.on('error', (err) => {
    if (typeof onError === 'function') onError(err);
    emitExitOnce({ code: 1, signal: '', reason: 'spawn_error' });
  });

  child.on('close', (code, signal) => {
    if (!exitEmitted && code && stderrBuf.trim() && typeof onError === 'function') {
      const err = new Error(`PTY bridge exited (${code}): ${stderrBuf.trim().slice(0, 300)}`);
      err.code = 'PTY_EXITED';
      onError(err);
    }
    emitExitOnce({
      code: code ?? null,
      signal: signal || '',
      reason: pendingCloseReason || (signal ? `signal_${signal}` : 'process_exit'),
    });
  });

  return {
    pid: child.pid || null,
    cwd: resolvedCwd,
    write(data) {
      if (typeof data !== 'string' || !data) return false;
      return writeFrame({ type: 'input', data });
    },
    resize(nextCols, nextRows) {
      const c = clampTerminalDimension(nextCols, 20, 400, safeCols);
      const r = clampTerminalDimension(nextRows, 5, 150, safeRows);
      return writeFrame({ type: 'resize', cols: c, rows: r });
    },
    close(reason = 'closed') {
      if (closed) return;
      pendingCloseReason = pendingCloseReason || String(reason || 'closed');
      writeFrame({ type: 'close', reason: pendingCloseReason });
      try {
        child.stdin?.end?.();
      } catch {
        // Ignore
      }
      closed = true;
      killTimer = setTimeout(() => {
        try {
          child.kill?.('SIGTERM');
        } catch {
          // Ignore
        }
        hardTimer = setTimeout(() => {
          try {
            child.kill?.('SIGKILL');
          } catch {
            // Ignore
          }
        }, 1200);
        if (hardTimer.unref) hardTimer.unref();
      }, 1500);
      if (killTimer.unref) killTimer.unref();
    },
    isClosed() {
      return closed;
    },
  };
}

/**
 * Manages concurrent interactive PTY sessions on the host runner with strict
 * guardrails: explicit opt-in, root refusal, max concurrency (default 2),
 * idle timeout (default 15m), hard max duration (default 60m), and teardown.
 */
export function createPtySessionManager({
  enabled = false,
  maxSessions = DEFAULT_TERMINAL_MAX_SESSIONS,
  idleTimeoutMs = DEFAULT_TERMINAL_IDLE_TIMEOUT_MS,
  maxDurationMs = DEFAULT_TERMINAL_MAX_DURATION_MS,
  pythonCommand = 'python3',
  env = process.env,
  spawnFn = spawn,
  ptySpawnFn = null,
  getUidFn = null,
  getEuidFn = null,
  nowFn = () => Date.now(),
} = {}) {
  const safeMaxSessions = Math.max(1, Math.min(2, Math.floor(Number(maxSessions) || DEFAULT_TERMINAL_MAX_SESSIONS)));
  const safeIdleMs = Math.max(
    1000,
    Math.min(60 * 60 * 1000, Math.floor(Number(idleTimeoutMs) || DEFAULT_TERMINAL_IDLE_TIMEOUT_MS))
  );
  const safeMaxDurationMs = Math.max(
    1000,
    Math.min(60 * 60 * 1000, Math.floor(Number(maxDurationMs) || DEFAULT_TERMINAL_MAX_DURATION_MS))
  );

  const sessions = new Map(); // sessionId -> entry

  const clearSessionTimers = (entry) => {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
    if (entry.maxTimer) {
      clearTimeout(entry.maxTimer);
      entry.maxTimer = null;
    }
  };

  const closeSession = (sessionId, reason = 'closed') => {
    const entry = sessions.get(sessionId);
    if (!entry || entry.closing) return false;
    entry.closing = true;
    entry.closeReason = String(reason || 'closed');
    clearSessionTimers(entry);
    try {
      entry.pty.close(entry.closeReason);
    } catch {
      // Ignore
    }
    return true;
  };

  const resetIdleTimer = (entry) => {
    if (entry.closing) return;
    entry.lastActivityAt = nowFn();
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      closeSession(entry.id, 'idle_timeout');
    }, safeIdleMs);
    if (entry.idleTimer.unref) entry.idleTimer.unref();
  };

  return {
    getLimits() {
      return {
        enabled: Boolean(enabled) && !isRunningAsRoot({ getUidFn, getEuidFn }),
        maxSessions: safeMaxSessions,
        idleTimeoutMs: safeIdleMs,
        maxDurationMs: safeMaxDurationMs,
      };
    },

    activeCount() {
      return sessions.size;
    },

    hasSession(sessionId) {
      return sessions.has(sessionId);
    },

    openSession({
      sessionId,
      cwd,
      cols = 80,
      rows = 24,
      onReady,
      onOutput,
      onExit,
      onError,
    }) {
      if (!enabled) {
        const err = new Error('Web Terminal is disabled on this runner (set HANDOFF_ENABLE_TERMINAL=true).');
        err.code = 'TERMINAL_DISABLED';
        throw err;
      }
      if (isRunningAsRoot({ getUidFn, getEuidFn })) {
        const err = new Error('Refusing to open Web Terminal as root user.');
        err.code = 'ROOT_FORBIDDEN';
        throw err;
      }
      if (!sessionId || typeof sessionId !== 'string') {
        const err = new Error('sessionId is required.');
        err.code = 'INVALID_SESSION';
        throw err;
      }
      if (sessions.has(sessionId)) {
        const err = new Error(`Terminal session ${sessionId} already exists.`);
        err.code = 'DUPLICATE_SESSION';
        throw err;
      }
      if (sessions.size >= safeMaxSessions) {
        const err = new Error(`Maximum concurrent terminal sessions (${safeMaxSessions}) reached on this runner.`);
        err.code = 'MAX_SESSIONS_REACHED';
        throw err;
      }

      const entry = {
        id: sessionId,
        cwd,
        startedAt: nowFn(),
        lastActivityAt: nowFn(),
        closing: false,
        closeReason: '',
        idleTimer: null,
        maxTimer: null,
        pty: null,
      };

      const spawner = ptySpawnFn || spawnPtySession;
      const ptyHandle = spawner({
        cwd,
        cols,
        rows,
        pythonCommand,
        env,
        spawnFn,
        getUidFn,
        getEuidFn,
        onReady: (info) => {
          if (typeof onReady === 'function') onReady(info);
        },
        onOutput: (data) => {
          if (typeof onOutput === 'function') onOutput(data);
        },
        onError: (err) => {
          if (typeof onError === 'function') onError(err);
        },
        onExit: (info) => {
          clearSessionTimers(entry);
          sessions.delete(sessionId);
          if (typeof onExit === 'function') {
            onExit({
              code: info?.code ?? null,
              signal: info?.signal || '',
              reason: entry.closeReason || info?.reason || 'process_exit',
            });
          }
        },
      });

      entry.pty = ptyHandle;
      sessions.set(sessionId, entry);

      resetIdleTimer(entry);
      entry.maxTimer = setTimeout(() => {
        closeSession(sessionId, 'max_duration_exceeded');
      }, safeMaxDurationMs);
      if (entry.maxTimer.unref) entry.maxTimer.unref();

      return {
        sessionId,
        cwd: ptyHandle.cwd || cwd,
        limits: {
          idleTimeoutMs: safeIdleMs,
          maxDurationMs: safeMaxDurationMs,
          maxSessions: safeMaxSessions,
        },
      };
    },

    writeInput(sessionId, data) {
      const entry = sessions.get(sessionId);
      if (!entry || entry.closing) return false;
      resetIdleTimer(entry);
      return entry.pty.write(data);
    },

    resize(sessionId, cols, rows) {
      const entry = sessions.get(sessionId);
      if (!entry || entry.closing) return false;
      resetIdleTimer(entry);
      return entry.pty.resize(cols, rows);
    },

    closeSession,

    closeAll(reason = 'runner_shutdown') {
      const ids = Array.from(sessions.keys());
      for (const id of ids) {
        closeSession(id, reason);
      }
      return ids.length;
    },
  };
}

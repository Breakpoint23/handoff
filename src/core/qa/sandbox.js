import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { loadQaManifest, validateQaManifest } from './manifest.js';
import { buildAdapterLaunchSpec, createStaticDirServer } from './adapters.js';

export const DEFAULT_SANDBOX_TTL_MS = 180_000;
export const MAX_SANDBOX_TTL_MS = 300_000;

const MIN_SANDBOX_TTL_MS = 1_000;
const DEFAULT_RING_BUFFER_BYTES = 64 * 1024;
const DEFAULT_LOG_FILE_BYTES = 512 * 1024;
const DEFAULT_GRACE_MS = 2_000;

function clampTtlMs(rawTtlMs, manifestTtlMs) {
  const candidate =
    rawTtlMs !== undefined && rawTtlMs !== null
      ? Number(rawTtlMs)
      : manifestTtlMs !== undefined && manifestTtlMs !== null
        ? Number(manifestTtlMs)
        : DEFAULT_SANDBOX_TTL_MS;
  if (!Number.isFinite(candidate)) return DEFAULT_SANDBOX_TTL_MS;
  return Math.max(MIN_SANDBOX_TTL_MS, Math.min(MAX_SANDBOX_TTL_MS, Math.floor(candidate)));
}

function allocateLoopbackPort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else resolve(port);
      });
    });
  });
}

function createBoundedLogCapture(logFilePath, { maxRingBytes = DEFAULT_RING_BUFFER_BYTES, maxFileBytes = DEFAULT_LOG_FILE_BYTES } = {}) {
  const chunks = [];
  let ringBytes = 0;
  let fileBytes = 0;
  let fileTruncated = false;
  let fd = null;

  try {
    fd = fs.openSync(logFilePath, 'a', 0o600);
  } catch {
    fd = null;
  }

  const append = (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    if (buf.length === 0) return;

    // 1. Bounded in-memory ring buffer
    if (buf.length >= maxRingBytes) {
      chunks.length = 0;
      const tail = buf.subarray(buf.length - maxRingBytes);
      chunks.push(tail);
      ringBytes = tail.length;
    } else {
      chunks.push(buf);
      ringBytes += buf.length;
      while (ringBytes > maxRingBytes && chunks.length > 0) {
        const overflow = ringBytes - maxRingBytes;
        const head = chunks[0];
        if (head.length <= overflow) {
          chunks.shift();
          ringBytes -= head.length;
        } else {
          chunks[0] = head.subarray(overflow);
          ringBytes -= overflow;
          break;
        }
      }
    }

    // 2. Bounded log file inside tempDir
    if (fd !== null && !fileTruncated) {
      const remaining = maxFileBytes - fileBytes;
      if (remaining <= 0) {
        fileTruncated = true;
        try {
          fs.writeSync(fd, '\n[handoff-qa] log file truncated at byte limit\n');
        } catch {
          // ignore write error during teardown
        }
      } else {
        const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
        try {
          fs.writeSync(fd, slice);
          fileBytes += slice.length;
          if (buf.length > remaining) {
            fileTruncated = true;
            fs.writeSync(fd, '\n[handoff-qa] log file truncated at byte limit\n');
          }
        } catch {
          // ignore write error during teardown
        }
      }
    }
  };

  const getLogs = () => Buffer.concat(chunks).toString('utf8');

  const close = () => {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
      fd = null;
    }
  };

  return { append, getLogs, close };
}

function delay(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function waitWithTimeout(promise, ms) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(false);
      }
    }, ms);
    promise.then(() => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(true);
      }
    });
  });
}

function safeKill(killFn, targetPid, signal) {
  try {
    killFn(targetPid, signal);
    return { ok: true, esrch: false };
  } catch (err) {
    return { ok: false, esrch: err?.code === 'ESRCH', code: err?.code || '' };
  }
}

function isProcessGroupAlive(killFn, pid) {
  if (!pid || pid <= 0) return false;
  if (process.platform === 'win32') {
    const res = safeKill(killFn, pid, 0);
    return res.ok || res.code === 'EPERM';
  }
  const pg = safeKill(killFn, -pid, 0);
  if (pg.ok || pg.code === 'EPERM') return true;
  if (pg.esrch) return false;
  const direct = safeKill(killFn, pid, 0);
  return direct.ok || direct.code === 'EPERM';
}

function signalProcessGroup(killFn, pid, signal) {
  if (!pid || pid <= 0) return;
  if (process.platform !== 'win32') {
    const res = safeKill(killFn, -pid, signal);
    if (res.ok || res.esrch) return;
  }
  safeKill(killFn, pid, signal);
}

async function pollReadiness({
  url,
  method = 'GET',
  expectedStatus = [200],
  timeoutMs = 15_000,
  intervalMs = 150,
  fetchFn = globalThis.fetch,
  getAbortReason,
}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no response';

  while (Date.now() < deadline) {
    const abortReason = getAbortReason();
    if (abortReason) {
      return { ok: false, aborted: true, reason: abortReason };
    }

    const remaining = Math.max(100, deadline - Date.now());
    const controller = new AbortController();
    const reqTimer = setTimeout(() => controller.abort(), Math.min(2000, remaining));
    if (reqTimer.unref) reqTimer.unref();

    try {
      const res = await fetchFn(url, { method, signal: controller.signal });
      clearTimeout(reqTimer);
      await res.body?.cancel?.().catch(() => {});
      if (expectedStatus.includes(res.status)) {
        return { ok: true, status: res.status };
      }
      lastError = `HTTP ${res.status}`;
    } catch (err) {
      clearTimeout(reqTimer);
      lastError = err?.message || String(err);
    }

    const postAbort = getAbortReason();
    if (postAbort) {
      return { ok: false, aborted: true, reason: postAbort };
    }

    const sleepMs = Math.min(intervalMs, Math.max(0, deadline - Date.now()));
    if (sleepMs > 0) {
      await delay(sleepMs);
    }
  }

  return { ok: false, aborted: false, reason: `Readiness probe timed out (${lastError})` };
}

/**
 * Boot an isolated, ephemeral QA sandbox on 127.0.0.1:<port> with a fresh /tmp/handoff-qa-* dir,
 * bounded stdout/stderr log capture, hard wall-clock TTL, and guaranteed process-group + temp-dir teardown.
 */
export async function bootQaSandbox({
  repoRoot,
  manifest = null,
  ttlMs = undefined,
  readinessTimeoutMs = undefined,
  readinessIntervalMs = undefined,
  graceMs = DEFAULT_GRACE_MS,
  maxRingBufferBytes = DEFAULT_RING_BUFFER_BYTES,
  maxLogFileBytes = DEFAULT_LOG_FILE_BYTES,
  spawnFn = spawn,
  fetchFn = globalThis.fetch,
  killFn = process.kill,
  hostEnv = process.env,
  tmpRoot = os.tmpdir(),
  onTimeout = null,
  checkFilesExist = true,
} = {}) {
  if (!repoRoot || typeof repoRoot !== 'string') {
    throw new Error('bootQaSandbox requires repoRoot.');
  }

  let validatedManifest;
  if (manifest) {
    const res = validateQaManifest(manifest, { repoRoot, checkFilesExist });
    if (!res.ok) {
      throw new Error(`Invalid QA manifest: ${res.errors.join('; ')}`);
    }
    validatedManifest = res.manifest;
  } else {
    const loaded = loadQaManifest(repoRoot, { checkFilesExist });
    if (!loaded.ok) {
      throw new Error(`Failed to load QA manifest: ${loaded.errors.join('; ')}`);
    }
    validatedManifest = loaded.manifest;
  }

  const effectiveTtlMs = clampTtlMs(ttlMs, validatedManifest.ttlMs);
  const tempDir = fs.mkdtempSync(path.join(tmpRoot, 'handoff-qa-'));
  try {
    if (process.platform !== 'win32') {
      fs.chmodSync(tempDir, 0o700);
    }
  } catch {
    // ignore chmod failures on restricted filesystems
  }

  const logFile = path.join(tempDir, 'sandbox.log');
  const logCapture = createBoundedLogCapture(logFile, {
    maxRingBytes: maxRingBufferBytes,
    maxFileBytes: maxLogFileBytes,
  });

  let staticHandle = null;
  let child = null;
  let ttlTimer = null;
  let teardownPromise = null;

  const state = {
    stopped: false,
    stopReason: '',
    timedOut: false,
    exited: false,
    exitCode: null,
    exitSignal: null,
    spawnError: null,
  };

  let resolveExit;
  const exitPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });

  const teardown = (reason = 'normal') => {
    if (teardownPromise) return teardownPromise;
    teardownPromise = (async () => {
      if (ttlTimer) {
        clearTimeout(ttlTimer);
        ttlTimer = null;
      }
      state.stopReason = state.stopReason || reason;
      if (reason === 'timeout') {
        state.timedOut = true;
      }

      try {
        if (staticHandle) {
          await staticHandle.close().catch(() => {});
          staticHandle = null;
        }

        if (child && child.pid) {
          const pid = child.pid;
          const needsKill = !state.exited || isProcessGroupAlive(killFn, pid);
          if (needsKill) {
            signalProcessGroup(killFn, pid, 'SIGTERM');
            if (!state.exited) {
              await waitWithTimeout(exitPromise, Math.max(50, graceMs));
            } else {
              await delay(Math.min(150, Math.max(50, graceMs)));
            }
            if (!state.exited || isProcessGroupAlive(killFn, pid)) {
              signalProcessGroup(killFn, pid, 'SIGKILL');
              if (!state.exited) {
                await waitWithTimeout(exitPromise, 500);
              }
            }
          }
        }
      } finally {
        state.stopped = true;
        logCapture.close();
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // best-effort temp dir removal
        }
      }

      return {
        reason: state.stopReason,
        exitCode: state.exitCode,
        exitSignal: state.exitSignal,
        timedOut: state.timedOut,
        logs: logCapture.getLogs(),
      };
    })();
    return teardownPromise;
  };

  const armTtlTimer = () => {
    ttlTimer = setTimeout(() => {
      teardown('timeout')
        .then((result) => {
          if (typeof onTimeout === 'function') {
            try {
              onTimeout(result);
            } catch {
              // ignore user callback errors
            }
          }
        })
        .catch(() => {});
    }, effectiveTtlMs);
    if (ttlTimer.unref) ttlTimer.unref();
  };

  try {
    const adapter = validatedManifest.runtime.adapter;
    let port = 0;
    if (adapter !== 'mcp-stdio' && adapter !== 'static-dir') {
      port = await allocateLoopbackPort('127.0.0.1');
    }

    const spec = buildAdapterLaunchSpec({
      manifest: validatedManifest,
      repoRoot,
      port,
      host: '127.0.0.1',
      tempDir,
      hostEnv,
      checkFilesExist,
    });

    if (spec.kind === 'in-process-static') {
      staticHandle = await createStaticDirServer({
        dir: spec.dir,
        host: '127.0.0.1',
        port: 0,
      });
      port = staticHandle.port;
      spec.port = port;
      armTtlTimer();

      const readiness = validatedManifest.readiness;
      if (readiness) {
        const probeUrl = `${staticHandle.url}${readiness.path}`;
        const probe = await pollReadiness({
          url: probeUrl,
          method: readiness.method,
          expectedStatus: readiness.expectedStatus,
          timeoutMs: readinessTimeoutMs ?? readiness.timeoutMs,
          intervalMs: readinessIntervalMs ?? readiness.intervalMs,
          fetchFn,
          getAbortReason: () => (state.stopped ? `Sandbox stopped (${state.stopReason})` : ''),
        });
        if (!probe.ok) {
          throw new Error(`QA static-dir sandbox failed readiness at ${probeUrl}: ${probe.reason}`);
        }
      }

      return {
        adapter,
        host: '127.0.0.1',
        port,
        url: staticHandle.url,
        tempDir,
        logFile,
        pid: null,
        ttlMs: effectiveTtlMs,
        spec,
        manifest: validatedManifest,
        getLogs: () => logCapture.getLogs(),
        getState: () => ({ ...state }),
        teardown: () => teardown('normal'),
      };
    }

    // Spawn process-based adapter in a detached process group with shell: false
    const stdio = spec.kind === 'mcp-stdio' ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'];
    child = spawnFn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      detached: true,
      shell: false,
      stdio,
    });

    // For mcp-stdio, stdout is exclusively the JSON-RPC protocol stream; never switch it to flowing mode here.
    if (spec.kind !== 'mcp-stdio' && child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (chunk) => logCapture.append(chunk));
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (chunk) => logCapture.append(chunk));
    }
    if (typeof child.on === 'function') {
      child.on('error', (err) => {
        state.spawnError = err;
        state.exited = true;
        logCapture.append(`[handoff-qa] spawn error: ${err?.message || String(err)}\n`);
        resolveExit({ code: null, signal: null, error: err });
      });
      child.on('exit', (code, signal) => {
        state.exited = true;
        state.exitCode = code;
        state.exitSignal = signal;
        resolveExit({ code, signal, error: null });
      });
    }

    armTtlTimer();

    if (spec.kind === 'mcp-stdio') {
      await delay(50);
      if (state.spawnError) {
        throw new Error(`QA mcp-stdio sandbox failed to spawn: ${state.spawnError.message}`);
      }
      if (state.exited) {
        const tail = logCapture.getLogs().slice(-1000).trim();
        throw new Error(
          `QA mcp-stdio process exited immediately (code=${state.exitCode}, signal=${state.exitSignal})${tail ? `: ${tail}` : ''}`
        );
      }

      return {
        adapter,
        host: '127.0.0.1',
        port: 0,
        url: '',
        tempDir,
        logFile,
        pid: child.pid || null,
        child,
        ttlMs: effectiveTtlMs,
        spec,
        manifest: validatedManifest,
        getLogs: () => logCapture.getLogs(),
        getState: () => ({ ...state }),
        teardown: () => teardown('normal'),
      };
    }

    // HTTP adapter readiness polling
    const baseUrl = `http://127.0.0.1:${port}`;
    const readiness = validatedManifest.readiness;
    if (readiness) {
      const probeUrl = `${baseUrl}${readiness.path}`;
      const probe = await pollReadiness({
        url: probeUrl,
        method: readiness.method,
        expectedStatus: readiness.expectedStatus,
        timeoutMs: readinessTimeoutMs ?? readiness.timeoutMs,
        intervalMs: readinessIntervalMs ?? readiness.intervalMs,
        fetchFn,
        getAbortReason: () => {
          if (state.spawnError) return `spawn error: ${state.spawnError.message}`;
          if (state.exited) {
            return `process exited early (code=${state.exitCode}, signal=${state.exitSignal})`;
          }
          if (state.stopped) return `sandbox stopped (${state.stopReason})`;
          return '';
        },
      });
      if (!probe.ok) {
        const tail = logCapture.getLogs().slice(-1200).trim();
        throw new Error(
          `QA sandbox failed readiness at ${probeUrl}: ${probe.reason}${tail ? `\n--- Sandbox logs ---\n${tail}` : ''}`
        );
      }
    }

    return {
      adapter,
      host: '127.0.0.1',
      port,
      url: baseUrl,
      tempDir,
      logFile,
      pid: child.pid || null,
      ttlMs: effectiveTtlMs,
      spec,
      manifest: validatedManifest,
      getLogs: () => logCapture.getLogs(),
      getState: () => ({ ...state }),
      teardown: () => teardown('normal'),
    };
  } catch (err) {
    await teardown(state.exited ? 'crash' : 'boot_failed');
    throw err;
  }
}

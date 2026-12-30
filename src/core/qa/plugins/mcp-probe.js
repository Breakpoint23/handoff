import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { loadQaManifest } from '../manifest.js';
import { buildAdapterLaunchSpec } from '../adapters.js';
import { MAX_QA_OUTPUT_BYTES, redactAndBoundText } from './http-fuzzer.js';

const DEFAULT_MCP_PROBE_TIMEOUT_MS = 5_000;
const MIN_MCP_PROBE_TIMEOUT_MS = 250;
const MAX_MCP_PROBE_TIMEOUT_MS = 15_000;

function clampTimeoutMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return DEFAULT_MCP_PROBE_TIMEOUT_MS;
  return Math.max(MIN_MCP_PROBE_TIMEOUT_MS, Math.min(MAX_MCP_PROBE_TIMEOUT_MS, Math.floor(n)));
}

function resolveDeclaredMcpTarget(manifest, targetName = '') {
  const cleanName = String(targetName || '').trim();
  const hasRuntimeMcp = manifest.runtime?.adapter === 'mcp-stdio';
  const servers = Array.isArray(manifest.mcpServers) ? manifest.mcpServers : [];

  if (cleanName) {
    if ((cleanName === 'runtime' || cleanName === 'default') && hasRuntimeMcp) {
      return { name: cleanName, kind: 'runtime', manifestForSpec: manifest };
    }
    const found = servers.find((s) => s && s.name === cleanName);
    if (!found) {
      const available = [
        ...(hasRuntimeMcp ? ['runtime'] : []),
        ...servers.map((s) => s.name).filter(Boolean),
      ];
      throw new Error(
        `MCP target "${cleanName}" is not declared in .handoff/qa.json. Available targets: ${available.length > 0 ? available.join(', ') : '(none)'}.`
      );
    }
    return {
      name: found.name,
      kind: 'mcpServers',
      manifestForSpec: {
        schemaVersion: 1,
        runtime: {
          adapter: 'mcp-stdio',
          ...(found.module ? { module: found.module } : { entry: found.entry }),
        },
        env: { ...(manifest.env || {}), ...(found.env || {}) },
        ...(manifest.tempDataEnvVar ? { tempDataEnvVar: manifest.tempDataEnvVar } : {}),
      },
    };
  }

  if (hasRuntimeMcp) {
    return { name: 'runtime', kind: 'runtime', manifestForSpec: manifest };
  }
  if (servers.length > 0) {
    const first = servers[0];
    return {
      name: first.name,
      kind: 'mcpServers',
      manifestForSpec: {
        schemaVersion: 1,
        runtime: {
          adapter: 'mcp-stdio',
          ...(first.module ? { module: first.module } : { entry: first.entry }),
        },
        env: { ...(manifest.env || {}), ...(first.env || {}) },
        ...(manifest.tempDataEnvVar ? { tempDataEnvVar: manifest.tempDataEnvVar } : {}),
      },
    };
  }

  throw new Error(
    'No stdio MCP target declared in .handoff/qa.json (set runtime.adapter="mcp-stdio" or add an entry to mcpServers[]).'
  );
}

function signalProcessGroup(killFn, pid, signal) {
  if (!pid || pid <= 0) return;
  if (process.platform !== 'win32') {
    try {
      killFn(-pid, signal);
      return;
    } catch (err) {
      if (err?.code === 'ESRCH') return;
    }
  }
  try {
    killFn(pid, signal);
  } catch {
    // Ignore ESRCH / already exited
  }
}

/**
 * Probe a manifest-declared stdio MCP server for `initialize`, `tools/list`,
 * malformed JSON-RPC resilience, and zero-stdout-pollution guarantees.
 */
export async function runMcpProbe({
  repoRoot,
  targetName = '',
  timeoutMs = DEFAULT_MCP_PROBE_TIMEOUT_MS,
  budget = null,
  spawnFn = spawn,
  killFn = process.kill,
  fsImpl = fs,
  hostEnv = process.env,
  tmpRoot = os.tmpdir(),
} = {}) {
  if (!repoRoot || typeof repoRoot !== 'string') {
    throw new Error('HANDOFF_QA_REPO_ROOT is required to probe manifest-declared MCP targets.');
  }

  const remainingBudget =
    budget && typeof budget.consume === 'function' ? budget.consume('mcp') : null;

  const loaded = loadQaManifest(repoRoot, { checkFilesExist: true, fsImpl });
  if (!loaded.ok) {
    throw new Error(`Failed to load .handoff/qa.json: ${loaded.errors.join('; ')}`);
  }

  const target = resolveDeclaredMcpTarget(loaded.manifest, targetName);
  const effectiveTimeout = clampTimeoutMs(timeoutMs);
  const tempDir = fsImpl.mkdtempSync(path.join(tmpRoot, 'handoff-qa-mcp-probe-'));

  let child = null;
  let exited = false;
  let exitCode = null;
  let exitSignal = null;

  const stdoutPollution = [];
  let stderrRaw = '';
  const pendingById = new Map();
  const parseErrorWaiters = [];
  let stdoutBuf = '';

  const pushStderr = (chunk) => {
    if (stderrRaw.length >= MAX_QA_OUTPUT_BYTES * 2) return;
    stderrRaw += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  };

  const resolveExitPromise = { fn: null };
  const exitPromise = new Promise((resolve) => {
    resolveExitPromise.fn = resolve;
  });

  const handleStdoutLine = (rawLine) => {
    const line = String(rawLine || '').replace(/\r$/, '');
    if (!line.trim()) return;

    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      if (stdoutPollution.length < 20) {
        stdoutPollution.push(redactAndBoundText(line, 256).text);
      }
      return;
    }

    if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0') {
      if (stdoutPollution.length < 20) {
        stdoutPollution.push(redactAndBoundText(line, 256).text);
      }
      return;
    }

    if (msg.id === null && msg.error && parseErrorWaiters.length > 0) {
      const waiter = parseErrorWaiters.shift();
      waiter.resolve(msg);
      return;
    }

    if (msg.id !== undefined && pendingById.has(msg.id)) {
      const entry = pendingById.get(msg.id);
      pendingById.delete(msg.id);
      entry.resolve(msg);
    }
  };

  const waitForResponseById = (id, stepTimeoutMs) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingById.delete(id);
        reject(new Error(`Timed out waiting for JSON-RPC response id=${id} (${stepTimeoutMs}ms)`));
      }, stepTimeoutMs);
      if (timer.unref) timer.unref();
      pendingById.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });

  const waitForParseError = (stepTimeoutMs) =>
    new Promise((resolve) => {
      const waiter = {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      };
      const timer = setTimeout(() => {
        const idx = parseErrorWaiters.indexOf(waiter);
        if (idx >= 0) parseErrorWaiters.splice(idx, 1);
        resolve(null);
      }, stepTimeoutMs);
      if (timer.unref) timer.unref();
      parseErrorWaiters.push(waiter);
    });

  try {
    const spec = buildAdapterLaunchSpec({
      manifest: target.manifestForSpec,
      repoRoot,
      port: 0,
      host: '127.0.0.1',
      tempDir,
      hostEnv,
      fsImpl,
      checkFilesExist: true,
    });

    child = spawnFn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      detached: true,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    child.stdin?.on?.('error', () => {});
    child.stdout?.on?.('data', (chunk) => {
      stdoutBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, nl);
        stdoutBuf = stdoutBuf.slice(nl + 1);
        handleStdoutLine(line);
      }
    });
    child.stderr?.on?.('data', pushStderr);

    child.on?.('error', (err) => {
      exited = true;
      pushStderr(`[spawn error] ${err?.message || err}\n`);
      for (const [, entry] of pendingById) {
        entry.reject(err);
      }
      pendingById.clear();
      resolveExitPromise.fn?.();
    });
    child.on?.('exit', (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      if (stdoutBuf.trim()) {
        handleStdoutLine(stdoutBuf);
        stdoutBuf = '';
      }
      for (const [, entry] of pendingById) {
        entry.reject(new Error(`MCP server exited prematurely (code=${code}, signal=${signal})`));
      }
      pendingById.clear();
      resolveExitPromise.fn?.();
    });

    const writeRaw = (raw) => {
      if (!child?.stdin || child.stdin.destroyed || !child.stdin.writable) {
        throw new Error('MCP server stdin is not writable.');
      }
      child.stdin.write(raw, 'utf8');
    };

    const sendRpc = (id, method, params = {}) => {
      const p = waitForResponseById(id, effectiveTimeout);
      writeRaw(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      return p;
    };

    // 1. initialize
    const initRes = await sendRpc(1, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'handoff-qa-probe', version: '2.0.0' },
    });
    const initializeOk = Boolean(initRes?.result && !initRes?.error);
    const protocolVersion = String(initRes?.result?.protocolVersion || '');
    const serverInfo = initRes?.result?.serverInfo || null;

    // 2. notifications/initialized
    writeRaw(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

    // 3. tools/list
    let toolsListOk = false;
    let toolNames = [];
    let toolsError = '';
    try {
      const toolsRes = await sendRpc(2, 'tools/list', {});
      if (toolsRes?.result && Array.isArray(toolsRes.result.tools)) {
        toolsListOk = true;
        toolNames = toolsRes.result.tools
          .map((t) => (t && typeof t.name === 'string' ? t.name : ''))
          .filter(Boolean)
          .slice(0, 100);
      } else if (toolsRes?.error) {
        toolsError = String(toolsRes.error.message || toolsRes.error.code || 'tools/list error');
      }
    } catch (err) {
      toolsError = err?.message || String(err);
    }

    // 4. Malformed JSON line resilience
    let malformedJsonParseErrorCode = null;
    const parseErrPromise = waitForParseError(Math.min(1_500, effectiveTimeout));
    try {
      writeRaw('{malformed-json\n');
    } catch {
      // Ignore write error if already exited
    }
    const parseErrMsg = await parseErrPromise;
    if (parseErrMsg?.error) {
      malformedJsonParseErrorCode = parseErrMsg.error.code ?? null;
    }

    // 5. Invalid JSON-RPC request resilience (non-string method)
    let invalidRpcErrorCode = null;
    try {
      const invPromise = waitForResponseById(3, Math.min(2_000, effectiveTimeout));
      writeRaw(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 12345 })}\n`);
      const invRes = await invPromise;
      if (invRes?.error) {
        invalidRpcErrorCode = invRes.error.code ?? null;
      }
    } catch {
      // Handled via ping check below
    }

    // 6. Post-malformed liveness check (ping)
    let pingAfterMalformedOk = false;
    let pingError = '';
    if (!exited) {
      try {
        const pingRes = await sendRpc(4, 'ping', {});
        // Either valid empty result or clean -32601 Method not found proves server stayed alive & framing intact
        pingAfterMalformedOk = Boolean(
          pingRes && (pingRes.result !== undefined || pingRes.error?.code === -32601)
        );
      } catch (err) {
        pingError = err?.message || String(err);
      }
    }

    const stderrBounded = redactAndBoundText(stderrRaw, MAX_QA_OUTPUT_BYTES);
    const ok =
      initializeOk &&
      toolsListOk &&
      pingAfterMalformedOk &&
      stdoutPollution.length === 0;

    return {
      ok,
      targetName: target.name,
      targetKind: target.kind,
      initializeOk,
      protocolVersion,
      serverInfo,
      toolsListOk,
      toolsCount: toolNames.length,
      toolNames,
      ...(toolsError ? { toolsError } : {}),
      malformedJsonResilient: pingAfterMalformedOk && (malformedJsonParseErrorCode === -32700 || !exited),
      malformedJsonParseErrorCode,
      invalidRpcResilient: invalidRpcErrorCode === -32600 || pingAfterMalformedOk,
      invalidRpcErrorCode,
      pingAfterMalformedOk,
      ...(pingError ? { pingError } : {}),
      stdoutPollutionCount: stdoutPollution.length,
      stdoutPollution,
      stderr: stderrBounded.text,
      stderrTruncated: stderrBounded.truncated,
      ...(remainingBudget !== null ? { remainingMcpProbes: remainingBudget } : {}),
    };
  } finally {
    if (child) {
      try {
        child.stdin?.end?.();
      } catch {
        // Ignore
      }
      if (!exited && child.pid) {
        signalProcessGroup(killFn, child.pid, 'SIGTERM');
        await Promise.race([
          exitPromise,
          new Promise((r) => setTimeout(r, 300)),
        ]);
        if (!exited) {
          signalProcessGroup(killFn, child.pid, 'SIGKILL');
          await Promise.race([
            exitPromise,
            new Promise((r) => setTimeout(r, 200)),
          ]);
        }
      }
    }
    try {
      fsImpl.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }
}

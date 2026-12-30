import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HANDOFF_MCP_SCRIPT = path.resolve(__dirname, '../../bin/handoff-mcp.js');
const DEFAULT_HANDOFF_QA_MCP_SCRIPT = path.resolve(__dirname, '../../bin/handoff-qa-mcp.js');

export const HANDOFF_MCP_SERVER_NAME = 'handoff';
export const HANDOFF_QA_MCP_SERVER_NAME = 'handoff-qa';

/**
 * Normalize an env or HTTP headers map/array into ACP's strict
 * `Array<{ name: string, value: string }>` (`EnvVariable` / `HttpHeader`) schema.
 */
function normalizeNameValueList(entries) {
  const out = [];
  if (Array.isArray(entries)) {
    for (const item of entries) {
      if (!item || typeof item !== 'object') continue;
      const name = String(item.name || '').trim();
      if (!name || item.value === undefined || item.value === null) continue;
      out.push({ name, value: String(item.value) });
    }
    return out;
  }
  if (entries && typeof entries === 'object') {
    for (const [rawName, rawValue] of Object.entries(entries)) {
      const name = String(rawName || '').trim();
      if (!name || rawValue === undefined || rawValue === null) continue;
      out.push({ name, value: String(rawValue) });
    }
  }
  return out;
}

/**
 * Build an ACP-spec `McpServerStdio` descriptor for the native Handoff stdio MCP server.
 * Always uses absolute `command` (`process.execPath`), absolute `bin/handoff-mcp.js` arg,
 * and `env` formatted as `Array<{ name, value }>`.
 */
export function buildHandoffMcpServerConfig({
  execPath = process.execPath,
  mcpScriptPath = DEFAULT_HANDOFF_MCP_SCRIPT,
  env = {},
} = {}) {
  const absCommand = path.resolve(String(execPath || process.execPath));
  const absScript = path.resolve(String(mcpScriptPath || DEFAULT_HANDOFF_MCP_SCRIPT));
  return {
    name: HANDOFF_MCP_SERVER_NAME,
    command: absCommand,
    args: [absScript],
    env: normalizeNameValueList(env),
  };
}

/**
 * Return true when a normalized `mcpServers` array contains the native `handoff` stdio MCP server.
 */
export function hasHandoffMcpServer(mcpServers = []) {
  if (!Array.isArray(mcpServers)) return false;
  return mcpServers.some(
    (entry) =>
      entry &&
      typeof entry === 'object' &&
      String(entry.name || '').trim().toLowerCase() === HANDOFF_MCP_SERVER_NAME &&
      typeof entry.command === 'string' &&
      entry.command.trim().length > 0
  );
}

/**
 * Build an ACP-spec `McpServerStdio` descriptor for the centralized Handoff QA stdio MCP server.
 */
export function buildHandoffQaMcpServerConfig({
  execPath = process.execPath,
  mcpScriptPath = DEFAULT_HANDOFF_QA_MCP_SCRIPT,
  env = {},
} = {}) {
  const absCommand = path.resolve(String(execPath || process.execPath));
  const absScript = path.resolve(String(mcpScriptPath || DEFAULT_HANDOFF_QA_MCP_SCRIPT));
  return {
    name: HANDOFF_QA_MCP_SERVER_NAME,
    command: absCommand,
    args: [absScript],
    env: normalizeNameValueList(env),
  };
}

/**
 * Return true when a normalized `mcpServers` array contains the centralized `handoff-qa` stdio MCP server.
 */
export function hasHandoffQaMcpServer(mcpServers = []) {
  if (!Array.isArray(mcpServers)) return false;
  return mcpServers.some(
    (entry) =>
      entry &&
      typeof entry === 'object' &&
      String(entry.name || '').trim().toLowerCase() === HANDOFF_QA_MCP_SERVER_NAME &&
      typeof entry.command === 'string' &&
      entry.command.trim().length > 0
  );
}

/**
 * Clone and redact `params.mcpServers[*].env[*].value` and `headers[*].value`
 * to `'[REDACTED]'` before writing `[client->acp]` debug log lines, preventing
 * `HANDOFF_RUNNER_TOKEN` plaintext leaks in `.handoff-logs/*.log`.
 * Returns the original object reference when no `mcpServers` are present.
 */
export function redactJsonRpcForLog(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  const params = obj.params;
  if (
    !params ||
    typeof params !== 'object' ||
    !Array.isArray(params.mcpServers) ||
    params.mcpServers.length === 0
  ) {
    return obj;
  }
  const redactedServers = params.mcpServers.map((server) => {
    if (!server || typeof server !== 'object') return server;
    const next = { ...server };
    if (Array.isArray(server.env)) {
      next.env = server.env.map((entry) =>
        entry && typeof entry === 'object' ? { ...entry, value: '[REDACTED]' } : entry
      );
    }
    if (Array.isArray(server.headers)) {
      next.headers = server.headers.map((entry) =>
        entry && typeof entry === 'object' ? { ...entry, value: '[REDACTED]' } : entry
      );
    }
    return next;
  });
  return {
    ...obj,
    params: {
      ...params,
      mcpServers: redactedServers,
    },
  };
}

/**
 * Detect whether an ACP JSON-RPC error indicates rejection of `mcpServers`
 * (standard JSON-RPC `-32602` Invalid Params or explicit `mcpServers` error text).
 */
export function isMcpServersRejectionError(err) {
  if (!err) return false;
  if (Number(err.code) === -32602) return true;
  const msg = String(err.message || '');
  return /mcpservers|mcp_servers|mcp server/i.test(msg);
}

/**
 * Normalize injectable MCP server descriptors into ACP `McpServer[]` payloads:
 * - Stdio: `{ name, command, args: string[], env: Array<{ name, value }> }`
 * - HTTP / SSE: `{ type: 'http' | 'sse', name, url, headers: Array<{ name, value }> }`
 */
export function normalizeAcpMcpServers(mcpServers = []) {
  if (!Array.isArray(mcpServers) || mcpServers.length === 0) return [];
  const normalized = [];

  for (const entry of mcpServers) {
    if (!entry || typeof entry !== 'object') continue;
    const name = String(entry.name || '').trim();
    if (!name) continue;

    const rawType = String(entry.type || '').trim().toLowerCase();
    const url = typeof entry.url === 'string' ? entry.url.trim() : '';
    const command = typeof entry.command === 'string' ? entry.command.trim() : '';

    if (rawType === 'http' || rawType === 'sse' || (!command && url)) {
      if (!url) continue;
      normalized.push({
        type: rawType === 'sse' ? 'sse' : 'http',
        name,
        url,
        headers: normalizeNameValueList(entry.headers),
      });
      continue;
    }

    if (!command) continue;
    const args = Array.isArray(entry.args)
      ? entry.args.filter((a) => a !== undefined && a !== null).map((a) => String(a))
      : [];
    normalized.push({
      name,
      command,
      args,
      env: normalizeNameValueList(entry.env),
    });
  }

  return normalized;
}

/**
 * Assemble base ACP session parameters (`cwd`, normalized `mcpServers`, and
 * deduplicated `additionalDirectories` gated by `sessionCapabilities.additionalDirectories`).
 */
export function buildAcpSessionParams({
  cwd,
  addDir = '',
  addDirs = [],
  mcpServers = [],
  agentCapabilities = {},
} = {}) {
  const caps = agentCapabilities && typeof agentCapabilities === 'object' ? agentCapabilities : {};
  const sessCaps = caps.sessionCapabilities || caps.session_capabilities || {};
  const resolvedCwd = cwd ? path.resolve(cwd) : '';
  const extraDirs = [];
  const seenResolved = new Set();

  const pushDir = (dir) => {
    if (!dir) return;
    const resolvedDir = path.resolve(dir);
    if (resolvedCwd && resolvedDir === resolvedCwd) return;
    if (seenResolved.has(resolvedDir)) return;
    seenResolved.add(resolvedDir);
    extraDirs.push(dir);
  };

  pushDir(addDir);
  if (Array.isArray(addDirs)) {
    for (const d of addDirs) {
      pushDir(d);
    }
  }

  return {
    cwd,
    mcpServers: normalizeAcpMcpServers(mcpServers),
    ...(extraDirs.length > 0 && sessCaps.additionalDirectories
      ? { additionalDirectories: extraDirs }
      : {}),
  };
}

/**
 * Negotiate an ACP session with fallback chain:
 * `session/resume` -> `session/load` (suppressing replay updates) -> `session/new`.
 *
 * Non-poisoning per-method `-32602` fallback:
 * If a method fails with `-32602` (or an explicit `mcpServers` error) while `mcpServers`
 * is non-empty, retries that same method once with `mcpServers: []`.
 * - If the retry succeeds, returns `{ sessionResult, method, mcpServersAccepted: false }`.
 * - If the retry also fails (e.g. stale `resumeSessionId`), does NOT strip `mcpServers`
 *   for subsequent fallback methods (`session/load` / `session/new`).
 */
export async function establishAcpSession({
  sendRequest,
  baseSessionParams,
  agentCapabilities = {},
  resumeSessionId = '',
  onSuppressUpdates,
  log,
  resumeTimeoutMs = 30000,
  loadTimeoutMs = 30000,
  newTimeoutMs = 60000,
}) {
  const caps = agentCapabilities && typeof agentCapabilities === 'object' ? agentCapabilities : {};
  const sessCaps = caps.sessionCapabilities || caps.session_capabilities || {};
  const effectiveResumeId = String(resumeSessionId || '').trim();
  const writeLog = typeof log === 'function' ? log : () => {};
  const setSuppress = typeof onSuppressUpdates === 'function' ? onSuppressUpdates : () => {};
  const hasMcp =
    Array.isArray(baseSessionParams?.mcpServers) && baseSessionParams.mcpServers.length > 0;

  const tryWithMcpFallback = async (methodName, params, timeoutMs) => {
    try {
      const result = await sendRequest(methodName, params, timeoutMs);
      return { result, mcpServersAccepted: hasMcp };
    } catch (err) {
      if (hasMcp && isMcpServersRejectionError(err)) {
        writeLog(
          `[runner] ${methodName} rejected mcpServers (${err.message}); retrying with mcpServers: []...\n`
        );
        const retryResult = await sendRequest(
          methodName,
          { ...params, mcpServers: [] },
          timeoutMs
        );
        return { result: retryResult, mcpServersAccepted: false };
      }
      throw err;
    }
  };

  let sessionResult = null;
  let method = '';
  let mcpServersAccepted = false;

  if (effectiveResumeId) {
    if (sessCaps.resume !== undefined) {
      try {
        const attempt = await tryWithMcpFallback(
          'session/resume',
          { ...baseSessionParams, sessionId: effectiveResumeId },
          resumeTimeoutMs
        );
        sessionResult = attempt.result;
        mcpServersAccepted = attempt.mcpServersAccepted;
        if (!sessionResult?.sessionId) {
          sessionResult = { ...(sessionResult || {}), sessionId: effectiveResumeId };
        }
        method = 'session/resume';
      } catch (err) {
        writeLog(`[runner] session/resume failed (${err.message}); falling back...\n`);
      }
    }
    if (!sessionResult && (caps.loadSession || caps.load_session || sessCaps.load !== undefined)) {
      try {
        setSuppress(true);
        const attempt = await tryWithMcpFallback(
          'session/load',
          { ...baseSessionParams, sessionId: effectiveResumeId },
          loadTimeoutMs
        );
        sessionResult = attempt.result;
        mcpServersAccepted = attempt.mcpServersAccepted;
        if (!sessionResult?.sessionId) {
          sessionResult = { ...(sessionResult || {}), sessionId: effectiveResumeId };
        }
        method = 'session/load';
      } catch (err) {
        writeLog(`[runner] session/load failed (${err.message}); starting fresh session...\n`);
      } finally {
        setSuppress(false);
      }
    }
  }

  if (!sessionResult) {
    const attempt = await tryWithMcpFallback('session/new', baseSessionParams, newTimeoutMs);
    sessionResult = attempt.result;
    mcpServersAccepted = attempt.mcpServersAccepted;
    method = 'session/new';
  }

  return { sessionResult, method, mcpServersAccepted };
}

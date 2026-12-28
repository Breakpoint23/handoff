import path from 'node:path';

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

  let sessionResult = null;
  let method = '';

  if (effectiveResumeId) {
    if (sessCaps.resume !== undefined) {
      try {
        sessionResult = await sendRequest(
          'session/resume',
          { ...baseSessionParams, sessionId: effectiveResumeId },
          resumeTimeoutMs
        );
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
        sessionResult = await sendRequest(
          'session/load',
          { ...baseSessionParams, sessionId: effectiveResumeId },
          loadTimeoutMs
        );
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
    sessionResult = await sendRequest('session/new', baseSessionParams, newTimeoutMs);
    method = 'session/new';
  }

  return { sessionResult, method };
}

import fs from 'node:fs';
import { loadQaManifest, resolveConfinedPath } from '../manifest.js';

export const MAX_QA_OUTPUT_BYTES = 8 * 1024;
const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const MIN_HTTP_TIMEOUT_MS = 200;
const MAX_HTTP_TIMEOUT_MS = 30_000;
const DEFAULT_FUZZ_MAX_REQUESTS = 12;
const MAX_FUZZ_REQUESTS = 30;
const OVERSIZED_PAYLOAD_BYTES = 64 * 1024;

const ALLOWED_HTTP_METHODS = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
]);

const SENSITIVE_HEADER_KEY_RE =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token)$/i;
const SENSITIVE_HEADER_SUBSTR_RE = /token|secret|password|passwd|apikey|api-key|cookie|auth/i;

export const SECRET_VALUE_PATTERNS = [
  // Bearer tokens in headers or text
  [/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, '$1[REDACTED]'],
  // JWTs
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]'],
  // Cookie / Set-Cookie header lines
  [/^((?:set-)?cookie\s*:\s*).+$/gim, '$1[REDACTED]'],
  // Authorization header lines
  [/^((?:proxy-)?authorization\s*:\s*).+$/gim, '$1[REDACTED]'],
  // JSON secret fields
  [
    /("(?:password|passwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?secret|runner[_-]?token|client[_-]?secret|private[_-]?key|authorization|cookie)"\s*:\s*")([^"]*)(")/gi,
    '$1[REDACTED]$3',
  ],
  // Query / env style key=value secrets
  [
    /\b((?:password|passwd|secret|token|api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?secret|runner[_-]?token|handoff_runner_token|client[_-]?secret)\s*=\s*)([^\s&;,'"`]+)/gi,
    '$1[REDACTED]',
  ],
  // Common provider API key formats
  [/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[A-Za-z0-9_-]{20,})\b/g, '[REDACTED_KEY]'],
];

const STACK_TRACE_LEAK_RE =
  /(?:Traceback \(most recent call last\):|\bat\s+[A-Za-z0-9_$.<>]+\s+\((?:\/|[A-Za-z]:\\)[^)]+:\d+:\d+\)|SyntaxError:|ReferenceError:|TypeError:)/;

function clampTimeoutMs(raw, fallback = DEFAULT_HTTP_TIMEOUT_MS) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(MIN_HTTP_TIMEOUT_MS, Math.min(MAX_HTTP_TIMEOUT_MS, Math.floor(n)));
}

/**
 * Truncate UTF-8 text so its encoded byte length never exceeds `maxBytes`.
 */
function truncateUtf8Bytes(text, maxBytes) {
  const str = String(text ?? '');
  const limit = Math.max(64, Math.floor(Number(maxBytes) || MAX_QA_OUTPUT_BYTES));
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= limit) {
    return { text: str, truncated: false, byteLength: buf.length };
  }
  const suffix = '\n...[truncated]';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const sliceLen = Math.max(0, limit - suffixBytes);
  let cut = buf.subarray(0, sliceLen);
  // Trim trailing incomplete UTF-8 continuation bytes
  while (cut.length > 0 && (cut[cut.length - 1] & 0xc0) === 0x80) {
    cut = cut.subarray(0, cut.length - 1);
  }
  if (cut.length > 0) {
    const lastByte = cut[cut.length - 1];
    let expectedSeq = 1;
    if ((lastByte & 0xe0) === 0xc0) expectedSeq = 2;
    else if ((lastByte & 0xf0) === 0xe0) expectedSeq = 3;
    else if ((lastByte & 0xf8) === 0xf0) expectedSeq = 4;
    if (expectedSeq > 1) {
      cut = cut.subarray(0, cut.length - 1);
    }
  }
  const out = `${cut.toString('utf8')}${suffix}`;
  return { text: out, truncated: true, byteLength: Buffer.byteLength(out, 'utf8') };
}

/**
 * Secret-redact and UTF-8 byte-cap arbitrary QA output or log text (default 8 KB).
 */
export function redactAndBoundText(input, maxBytes = MAX_QA_OUTPUT_BYTES) {
  let text = String(input ?? '');
  for (const [pattern, replacement] of SECRET_VALUE_PATTERNS) {
    text = text.replace(pattern, replacement);
  }
  return truncateUtf8Bytes(text, maxBytes);
}

/**
 * Validate and normalize `HANDOFF_QA_BASE_URL` strictly to `http://127.0.0.1:<port>`.
 * Rejects non-loopback hosts, hostnames (`localhost`), IPv6, HTTPS, credentials, paths, or invalid ports.
 */
export function parsePinnedBaseUrl(rawUrl) {
  if (rawUrl && typeof rawUrl === 'object' && typeof rawUrl.origin === 'string') {
    return parsePinnedBaseUrl(rawUrl.origin);
  }
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('HANDOFF_QA_BASE_URL is not configured for this QA session.');
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid HANDOFF_QA_BASE_URL "${trimmed}": must be http://127.0.0.1:<port>.`);
  }
  if (parsed.protocol !== 'http:') {
    throw new Error(`HANDOFF_QA_BASE_URL must use http:// (got "${parsed.protocol}").`);
  }
  if (parsed.hostname !== '127.0.0.1') {
    throw new Error(
      `HANDOFF_QA_BASE_URL must be pinned strictly to 127.0.0.1 (got "${parsed.hostname}").`
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error('HANDOFF_QA_BASE_URL must not contain credentials.');
  }
  if (!/^\d{1,5}$/.test(parsed.port)) {
    throw new Error('HANDOFF_QA_BASE_URL must specify an explicit numeric port.');
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`HANDOFF_QA_BASE_URL port out of range: ${parsed.port}.`);
  }
  if ((parsed.pathname && parsed.pathname !== '/') || parsed.search || parsed.hash) {
    throw new Error('HANDOFF_QA_BASE_URL must be an origin only (http://127.0.0.1:<port>).');
  }
  return {
    origin: `http://127.0.0.1:${port}`,
    host: '127.0.0.1',
    port,
  };
}

/**
 * Resolve a relative route path strictly against a pinned `http://127.0.0.1:<port>` origin.
 * Rejects absolute URLs, protocol-relative URLs (`//`), schemes, backslashes, and control characters.
 */
export function resolvePinnedPath(pinnedBaseUrl, rawPath) {
  const pinned = parsePinnedBaseUrl(pinnedBaseUrl);
  if (typeof rawPath !== 'string' || !rawPath) {
    throw new Error('Path must be a non-empty relative path starting with "/".');
  }
  if (/[\u0000-\u001f\u007f\s\\]/.test(rawPath)) {
    throw new Error(`Rejected unsafe path "${rawPath}": whitespace, backslashes, and control characters are forbidden.`);
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPath)) {
    throw new Error(`Rejected absolute/scheme URL "${rawPath}": only relative paths starting with "/" are allowed.`);
  }
  if (!rawPath.startsWith('/') || rawPath.startsWith('//')) {
    throw new Error(`Rejected path "${rawPath}": must start with a single "/".`);
  }

  let resolved;
  try {
    resolved = new URL(rawPath, pinned.origin);
  } catch {
    throw new Error(`Invalid relative path "${rawPath}".`);
  }
  if (
    resolved.origin !== pinned.origin ||
    resolved.protocol !== 'http:' ||
    resolved.hostname !== '127.0.0.1' ||
    resolved.port !== String(pinned.port)
  ) {
    throw new Error(`Path "${rawPath}" resolved outside pinned origin ${pinned.origin}.`);
  }

  return {
    origin: pinned.origin,
    port: pinned.port,
    url: resolved.href,
    pathname: resolved.pathname,
    search: resolved.search,
  };
}

/**
 * Sanitize caller-supplied request headers: strips `Host` and invalid control characters.
 */
export function sanitizeRequestHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
    return out;
  }
  for (const [k, v] of Object.entries(rawHeaders)) {
    const key = String(k || '').trim();
    if (!key || !/^[A-Za-z0-9-]+$/.test(key)) continue;
    if (key.toLowerCase() === 'host') continue;
    if (v === undefined || v === null) continue;
    const val = String(v).replace(/[\r\n\0]/g, '');
    out[key] = val;
  }
  return out;
}

/**
 * Convert response headers into a plain lowercase object with sensitive values redacted.
 */
export function redactHeaders(headers) {
  const out = {};
  if (!headers) return out;
  const entries =
    typeof headers.entries === 'function'
      ? Array.from(headers.entries())
      : typeof headers === 'object'
        ? Object.entries(headers)
        : [];
  for (const [rawKey, rawVal] of entries) {
    const key = String(rawKey || '').toLowerCase();
    if (!key) continue;
    if (SENSITIVE_HEADER_KEY_RE.test(key) || SENSITIVE_HEADER_SUBSTR_RE.test(key)) {
      out[key] = '[REDACTED]';
    } else {
      out[key] = redactAndBoundText(String(rawVal ?? ''), 512).text;
    }
  }
  return out;
}

async function readBoundedResponseText(res, maxBytes = MAX_QA_OUTPUT_BYTES) {
  if (!res) return { text: '', truncated: false };
  const byteCap = Math.max(256, maxBytes * 2);
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    let streamTruncated = false;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        if (total + buf.length > byteCap) {
          const take = Math.max(0, byteCap - total);
          if (take > 0) chunks.push(buf.subarray(0, take));
          streamTruncated = true;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(buf);
        total += buf.length;
      }
    } finally {
      reader.releaseLock?.();
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    const bounded = redactAndBoundText(raw, maxBytes);
    return {
      text: bounded.text,
      truncated: streamTruncated || bounded.truncated,
    };
  }
  if (typeof res.text === 'function') {
    const raw = await res.text();
    const bounded = redactAndBoundText(raw, maxBytes);
    return { text: bounded.text, truncated: bounded.truncated };
  }
  return { text: '', truncated: false };
}

function inspectRedirectLocation(status, headers, pinnedOrigin, requestUrl) {
  if (status < 300 || status >= 400) {
    return { redirectLocation: '', crossOriginRedirect: false };
  }
  const rawLocation =
    typeof headers?.get === 'function'
      ? headers.get('location') || ''
      : headers?.location || headers?.Location || '';
  if (!rawLocation) {
    return { redirectLocation: '', crossOriginRedirect: false };
  }
  let crossOrigin = false;
  try {
    const target = new URL(rawLocation, requestUrl);
    crossOrigin = target.origin !== pinnedOrigin;
  } catch {
    crossOrigin = true;
  }
  return {
    redirectLocation: redactAndBoundText(rawLocation, 512).text,
    crossOriginRedirect: crossOrigin,
  };
}

function consumeBudget(budget, kind) {
  if (budget && typeof budget.consume === 'function') {
    return budget.consume(kind);
  }
  return null;
}

/**
 * Execute a single origin-pinned HTTP probe against `HANDOFF_QA_BASE_URL` with `redirect: 'manual'`.
 */
export async function runHttpProbe({
  baseUrl,
  path: reqPath = '/',
  method = 'GET',
  headers = {},
  body = undefined,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  budget = null,
  fetchFn = globalThis.fetch,
} = {}) {
  const resolved = resolvePinnedPath(baseUrl, reqPath);
  const normalizedMethod = String(method || 'GET').trim().toUpperCase();
  if (!ALLOWED_HTTP_METHODS.has(normalizedMethod)) {
    throw new Error(
      `Unsupported HTTP method "${normalizedMethod}". Allowed: ${Array.from(ALLOWED_HTTP_METHODS).join(', ')}.`
    );
  }

  const remainingBudget = consumeBudget(budget, 'http');
  const safeHeaders = sanitizeRequestHeaders(headers);
  const effectiveTimeout = clampTimeoutMs(timeoutMs);

  let effectiveBody;
  if (body !== undefined && body !== null && normalizedMethod !== 'GET' && normalizedMethod !== 'HEAD') {
    if (typeof body === 'string') {
      effectiveBody = body;
    } else {
      effectiveBody = JSON.stringify(body);
      if (!Object.keys(safeHeaders).some((k) => k.toLowerCase() === 'content-type')) {
        safeHeaders['Content-Type'] = 'application/json';
      }
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);
  if (timer.unref) timer.unref();

  const started = Date.now();
  try {
    const res = await fetchFn(resolved.url, {
      method: normalizedMethod,
      headers: safeHeaders,
      ...(effectiveBody !== undefined ? { body: effectiveBody } : {}),
      redirect: 'manual',
      signal: controller.signal,
    });
    const elapsedMs = Date.now() - started;
    const redirectInfo = inspectRedirectLocation(
      res.status,
      res.headers,
      resolved.origin,
      resolved.url
    );
    const bodyResult =
      normalizedMethod === 'HEAD'
        ? { text: '', truncated: false }
        : await readBoundedResponseText(res, MAX_QA_OUTPUT_BYTES);

    return {
      ok: true,
      method: normalizedMethod,
      path: reqPath,
      url: resolved.url,
      status: res.status,
      statusText: String(res.statusText || ''),
      elapsedMs,
      headers: redactHeaders(res.headers),
      body: bodyResult.text,
      bodyTruncated: bodyResult.truncated,
      redirectLocation: redirectInfo.redirectLocation,
      crossOriginRedirect: redirectInfo.crossOriginRedirect,
      ...(remainingBudget !== null ? { remainingHttpProbes: remainingBudget } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}

function extractOpenApiPaths(specObj) {
  if (!specObj || typeof specObj !== 'object' || !specObj.paths || typeof specObj.paths !== 'object') {
    return [];
  }
  const routes = [];
  for (const rawRoute of Object.keys(specObj.paths)) {
    if (typeof rawRoute !== 'string' || !rawRoute.startsWith('/')) continue;
    const concrete = rawRoute.replace(/\{[^}]+\}/g, 'qa-test-id');
    if (!routes.includes(concrete)) routes.push(concrete);
    if (routes.length >= 20) break;
  }
  return routes;
}

/**
 * Run structured HTTP fuzzing against origin-pinned routes (OpenAPI discovery, malformed JSON,
 * wrong Content-Type, foreign Origin CSRF check, invalid Auth, boundary & oversized payloads).
 */
export async function runHttpFuzz({
  baseUrl,
  repoRoot = '',
  paths = [],
  maxRequests = DEFAULT_FUZZ_MAX_REQUESTS,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  budget = null,
  fetchFn = globalThis.fetch,
  fsImpl = fs,
} = {}) {
  const pinned = parsePinnedBaseUrl(baseUrl);
  const requestCap = Math.max(1, Math.min(MAX_FUZZ_REQUESTS, Math.floor(Number(maxRequests) || DEFAULT_FUZZ_MAX_REQUESTS)));

  const discoveredRoutes = [];
  const discoverySources = [];

  const pushRoute = (candidate) => {
    if (typeof candidate !== 'string' || !candidate.trim()) return;
    const trimmed = candidate.trim();
    // Validate relative path safety immediately
    resolvePinnedPath(pinned.origin, trimmed);
    if (!discoveredRoutes.includes(trimmed)) {
      discoveredRoutes.push(trimmed);
    }
  };

  if (Array.isArray(paths)) {
    for (const p of paths) {
      pushRoute(p);
    }
    if (paths.length > 0) discoverySources.push('explicit');
  }

  // Try manifest surfaces (apiSpecPath & uiRoutes)
  let manifestUiRoutes = [];
  if (repoRoot) {
    const loaded = loadQaManifest(repoRoot, { checkFilesExist: false, fsImpl });
    if (loaded.ok && loaded.manifest) {
      if (loaded.manifest.surfaces?.apiSpecPath) {
        const confined = resolveConfinedPath(repoRoot, loaded.manifest.surfaces.apiSpecPath, {
          mustExist: true,
          allowFile: true,
          allowDirectory: false,
          label: 'surfaces.apiSpecPath',
          fsImpl,
        });
        if (confined.ok) {
          try {
            const spec = JSON.parse(fsImpl.readFileSync(confined.resolvedPath, 'utf8'));
            const specRoutes = extractOpenApiPaths(spec);
            for (const r of specRoutes) {
              try {
                pushRoute(r);
              } catch {
                // Skip invalid route patterns
              }
            }
            if (specRoutes.length > 0) discoverySources.push('manifest.apiSpecPath');
          } catch {
            // Non-JSON or unreadable API spec; continue with fallback discovery
          }
        }
      }
      if (Array.isArray(loaded.manifest.surfaces?.uiRoutes)) {
        manifestUiRoutes = loaded.manifest.surfaces.uiRoutes;
      }
    }
  }

  let budgetExhausted = false;
  let probedCount = 0;

  // Attempt loopback OpenAPI discovery if no explicit/spec routes yet
  if (discoveredRoutes.length === 0) {
    try {
      const specProbe = await runHttpProbe({
        baseUrl: pinned.origin,
        path: '/openapi.json',
        method: 'GET',
        timeoutMs,
        budget,
        fetchFn,
      });
      probedCount += 1;
      if (specProbe.status === 200 && specProbe.body && !specProbe.bodyTruncated) {
        try {
          const spec = JSON.parse(specProbe.body);
          const specRoutes = extractOpenApiPaths(spec);
          for (const r of specRoutes) {
            try {
              pushRoute(r);
            } catch {
              // Skip invalid route patterns
            }
          }
          if (specRoutes.length > 0) discoverySources.push('/openapi.json');
        } catch {
          // Ignore non-JSON /openapi.json
        }
      }
    } catch (err) {
      if (err?.code === 'QA_BUDGET_EXCEEDED') {
        budgetExhausted = true;
      }
    }
  }

  if (discoveredRoutes.length === 0) {
    for (const r of manifestUiRoutes) {
      try {
        pushRoute(r);
      } catch {
        // Ignore invalid UI route
      }
    }
    if (discoveredRoutes.length > 0) discoverySources.push('manifest.uiRoutes');
  }
  if (discoveredRoutes.length === 0) {
    discoveredRoutes.push('/');
    discoverySources.push('default');
  }

  const targetRoutes = discoveredRoutes.slice(0, 4);
  const oversizedBody = JSON.stringify({ data: 'A'.repeat(OVERSIZED_PAYLOAD_BYTES) });
  const fuzzCases = [];

  for (const route of targetRoutes) {
    fuzzCases.push(
      {
        caseName: 'malformed_json',
        method: 'POST',
        path: route,
        headers: { 'Content-Type': 'application/json' },
        body: '{"broken":',
      },
      {
        caseName: 'wrong_content_type',
        method: 'POST',
        path: route,
        headers: { 'Content-Type': 'text/plain' },
        body: '{"probe":true}',
      },
      {
        caseName: 'foreign_origin_csrf',
        method: 'POST',
        path: route,
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
        },
        body: '{"csrfProbe":true}',
      },
      {
        caseName: 'invalid_auth_header',
        method: 'GET',
        path: route,
        headers: { Authorization: 'Bearer invalid-qa-probe-token' },
      },
      {
        caseName: 'oversized_payload',
        method: 'POST',
        path: route,
        headers: { 'Content-Type': 'application/json' },
        body: oversizedBody,
      }
    );
  }

  const results = [];
  const anomalies = [];

  for (const tc of fuzzCases) {
    if (probedCount >= requestCap) break;
    if (budgetExhausted) break;
    try {
      const probe = await runHttpProbe({
        baseUrl: pinned.origin,
        path: tc.path,
        method: tc.method,
        headers: tc.headers,
        body: tc.body,
        timeoutMs,
        budget,
        fetchFn,
      });
      probedCount += 1;

      const flags = [];
      if (probe.status >= 500) flags.push('server_5xx');
      if (probe.crossOriginRedirect) flags.push('cross_origin_redirect');
      if (STACK_TRACE_LEAK_RE.test(probe.body || '')) flags.push('stack_trace_leak');
      if (tc.caseName === 'foreign_origin_csrf') {
        const acao = String(probe.headers['access-control-allow-origin'] || '').trim();
        const acac = String(probe.headers['access-control-allow-credentials'] || '').trim().toLowerCase();
        if (acao === 'https://evil.example' || (acao === '*' && acac === 'true')) {
          flags.push('permissive_cors_origin');
        }
      }

      const entry = {
        caseName: tc.caseName,
        method: tc.method,
        path: tc.path,
        status: probe.status,
        elapsedMs: probe.elapsedMs,
        crossOriginRedirect: probe.crossOriginRedirect,
        flags,
        bodySnippet: redactAndBoundText(probe.body, 512).text,
      };
      results.push(entry);
      if (flags.length > 0) {
        anomalies.push(entry);
      }
    } catch (err) {
      if (err?.code === 'QA_BUDGET_EXCEEDED') {
        budgetExhausted = true;
        break;
      }
      const errEntry = {
        caseName: tc.caseName,
        method: tc.method,
        path: tc.path,
        status: 0,
        error: redactAndBoundText(err?.message || String(err), 256).text,
        flags: ['request_error'],
      };
      results.push(errEntry);
      anomalies.push(errEntry);
      probedCount += 1;
    }
  }

  return {
    ok: true,
    origin: pinned.origin,
    discoverySources,
    discoveredRoutes,
    probedCount,
    anomaliesCount: anomalies.length,
    anomalies,
    results,
    budgetExhausted,
    ...(budget && typeof budget.remaining === 'function'
      ? { remainingHttpProbes: budget.remaining('http') }
      : {}),
  };
}

import { isRequestHttps, isTrustedProxyRequest } from './auth.js';

/**
 * Security helpers: operator scope guard, REST CSRF/Origin validation,
 * CSWSH WebSocket Origin validation, fail-closed Web Terminal readiness checks,
 * step-up grace normalization, and strict CSP / HTTP security headers.
 */

export function requireOperatorSession(
  authState,
  res,
  {
    sendJson = null,
    message = 'Operator web session required. Runner bearer tokens are not permitted for this endpoint.',
  } = {}
) {
  if (authState?.authEnabled && (authState?.isRunnerToken || authState?.isRunner)) {
    const payload = {
      error: message,
      code: 'FORBIDDEN_RUNNER_SCOPE',
    };
    if (typeof sendJson === 'function') {
      sendJson(res, 403, payload);
    } else if (res && typeof res.writeHead === 'function') {
      res.writeHead(403, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(payload));
    }
    return false;
  }
  return true;
}

const DEFAULT_TERMINAL_STEPUP_GRACE_MINUTES = 20;
const MAX_TERMINAL_STEPUP_GRACE_MINUTES = 60;

export function normalizeStepUpGraceMinutes(
  value,
  fallback = DEFAULT_TERMINAL_STEPUP_GRACE_MINUTES
) {
  const safeFallback =
    Number.isFinite(Number(fallback)) && Number(fallback) >= 0
      ? Math.min(MAX_TERMINAL_STEPUP_GRACE_MINUTES, Math.floor(Number(fallback)))
      : DEFAULT_TERMINAL_STEPUP_GRACE_MINUTES;
  if (value === undefined || value === null || value === '') return safeFallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return safeFallback;
  return Math.max(0, Math.min(MAX_TERMINAL_STEPUP_GRACE_MINUTES, Math.floor(n)));
}

export function normalizeOrigin(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === '*' || trimmed.toLowerCase() === 'null') {
    return null;
  }
  if (trimmed.endsWith('/')) return null;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  if (!parsed.origin || parsed.origin === 'null') {
    return null;
  }
  // Reject origins carrying credentials, paths, query strings, or fragments
  if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
    return null;
  }

  return parsed.origin;
}

export function getExpectedRequestOrigin(req, { trustProxy = 'loopback' } = {}) {
  const trusted = isTrustedProxyRequest(req, trustProxy);
  const forwardedHost = trusted
    ? String(req?.headers?.['x-forwarded-host'] || '')
        .split(',')[0]
        .trim()
    : '';
  const host = forwardedHost || String(req?.headers?.host || '').trim();
  if (!host || /[\s/\\]/.test(host)) return null;
  const proto = isRequestHttps(req, { trustProxy }) ? 'https:' : 'http:';
  return normalizeOrigin(`${proto}//${host}`);
}

export function validateRestCsrfOrigin(
  req,
  { allowedOrigins = [], trustProxy = 'loopback', requireCsrfHeaders = false } = {}
) {
  const method = String(req?.method || 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return { ok: true };
  }

  const expectedOrigin = getExpectedRequestOrigin(req, { trustProxy });
  const allowedSet = new Set();
  if (expectedOrigin) allowedSet.add(expectedOrigin);
  if (Array.isArray(allowedOrigins)) {
    for (const candidate of allowedOrigins) {
      const norm = normalizeOrigin(candidate);
      if (norm) allowedSet.add(norm);
    }
  }

  const headers = req?.headers || {};
  const hasOriginHeader =
    Object.prototype.hasOwnProperty.call(headers, 'origin') && headers.origin !== undefined;
  let originMatched = false;

  if (hasOriginHeader) {
    const rawOrigin = String(headers.origin ?? '').trim();
    const normOrigin = normalizeOrigin(rawOrigin);
    if (!normOrigin || allowedSet.size === 0 || !allowedSet.has(normOrigin)) {
      return {
        ok: false,
        status: 403,
        code: 'CSRF_ORIGIN_REJECTED',
        reason: !normOrigin ? 'invalid_origin' : 'origin_mismatch',
        error: 'Request rejected: Origin does not match allowed origins.',
      };
    }
    originMatched = true;
  }

  const rawSfs = headers['sec-fetch-site'];
  const hasSfsHeader =
    rawSfs !== undefined && rawSfs !== null && String(rawSfs).trim() !== '';
  const sfs = hasSfsHeader ? String(rawSfs).trim().toLowerCase() : '';

  if (hasSfsHeader) {
    if (sfs === 'cross-site') {
      return {
        ok: false,
        status: 403,
        code: 'CSRF_ORIGIN_REJECTED',
        reason: 'cross_site',
        error: 'Request rejected: cross-site mutations are not permitted.',
      };
    }
    if (sfs === 'same-site') {
      if (!originMatched) {
        return {
          ok: false,
          status: 403,
          code: 'CSRF_ORIGIN_REJECTED',
          reason: 'same_site_without_matching_origin',
          error: 'Request rejected: same-site requests require a matching Origin header.',
        };
      }
    } else if (sfs !== 'same-origin') {
      if (!originMatched) {
        return {
          ok: false,
          status: 403,
          code: 'CSRF_ORIGIN_REJECTED',
          reason: 'untrusted_fetch_site',
          error: 'Request rejected by Sec-Fetch-Site policy.',
        };
      }
    }
  }

  if (!hasOriginHeader && !hasSfsHeader) {
    const hasCsrfHeader = String(headers['x-handoff-csrf'] || '').trim() === '1';
    if (requireCsrfHeaders) {
      if (!hasCsrfHeader) {
        return {
          ok: false,
          status: 403,
          code: 'CSRF_ORIGIN_REJECTED',
          reason: 'missing_csrf_header',
          error: 'Request rejected: Origin, Sec-Fetch-Site: same-origin, or X-Handoff-CSRF: 1 header is required.',
        };
      }
    } else {
      const contentType = String(headers['content-type'] || '').trim();
      const isJsonContentType = /^application\/json(?:\s*;|$)/i.test(contentType);
      if (!hasCsrfHeader && !isJsonContentType) {
        return {
          ok: false,
          status: 403,
          code: 'CSRF_ORIGIN_REJECTED',
          reason: 'missing_origin_or_json',
          error: 'Request rejected: mutating requests without Origin require application/json or X-Handoff-CSRF: 1.',
        };
      }
    }
  }

  return { ok: true };
}

export function validateWebSocketOrigin(
  req,
  { allowedOrigins = [], trustProxy = 'loopback' } = {}
) {
  const rawOrigin = req?.headers?.origin;
  if (rawOrigin === undefined || rawOrigin === null || String(rawOrigin).trim() === '') {
    return {
      ok: false,
      reason: 'missing_origin',
      error: 'WebSocket Upgrade rejected: missing Origin header.',
    };
  }

  const trimmed = String(rawOrigin).trim();
  if (trimmed.toLowerCase() === 'null') {
    return {
      ok: false,
      reason: 'null_origin',
      error: 'WebSocket Upgrade rejected: null Origin is not allowed.',
    };
  }

  const normalizedOrigin = normalizeOrigin(trimmed);
  if (!normalizedOrigin) {
    return {
      ok: false,
      reason: 'invalid_origin',
      error: 'WebSocket Upgrade rejected: malformed Origin header.',
    };
  }

  const expectedOrigin = getExpectedRequestOrigin(req, { trustProxy });
  const allowedSet = new Set();
  if (expectedOrigin) allowedSet.add(expectedOrigin);

  if (Array.isArray(allowedOrigins)) {
    for (const candidate of allowedOrigins) {
      const norm = normalizeOrigin(candidate);
      if (norm) allowedSet.add(norm);
    }
  }

  if (allowedSet.size === 0 || !allowedSet.has(normalizedOrigin)) {
    return {
      ok: false,
      reason: 'origin_mismatch',
      error: 'WebSocket Upgrade rejected: Origin does not match server host.',
      origin: normalizedOrigin,
      expectedOrigin,
    };
  }

  return {
    ok: true,
    origin: normalizedOrigin,
    expectedOrigin,
  };
}

export function checkTerminalReadiness(
  req,
  cfg,
  authState,
  { nodeEnv = process.env.NODE_ENV, totpEnabled = false, trustProxy = undefined } = {}
) {
  const effectiveTrustProxy = trustProxy !== undefined ? trustProxy : cfg?.trustProxy ?? 'loopback';
  const isHttps = isRequestHttps(req, { trustProxy: effectiveTrustProxy });
  const isProduction =
    String(nodeEnv || '').toLowerCase() === 'production' || Boolean(cfg?.terminal?.requireHttps);

  if (!authState?.authEnabled) {
    return {
      ready: false,
      status: 403,
      code: 'TERMINAL_AUTH_REQUIRED',
      reason: 'Server authentication must be enabled before Web Terminal access is permitted.',
      authEnabled: false,
      isHttps,
      isProduction,
      totpEnabled: Boolean(totpEnabled),
    };
  }

  if (isProduction && !isHttps) {
    return {
      ready: false,
      status: 403,
      code: 'TERMINAL_HTTPS_REQUIRED',
      reason: 'HTTPS is required for Web Terminal access in production.',
      authEnabled: true,
      isHttps: false,
      isProduction: true,
      totpEnabled: Boolean(totpEnabled),
    };
  }

  return {
    ready: true,
    status: 200,
    code: 'READY',
    reason: '',
    authEnabled: true,
    isHttps,
    isProduction,
    totpEnabled: Boolean(totpEnabled),
    stepUpMethod: totpEnabled ? 'totp' : 'password',
  };
}

export function buildCspHeader({ isHttps = false } = {}) {
  const connectSrc = isHttps ? "'self' wss:" : "'self' ws: wss:";
  return [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    `connect-src ${connectSrc}`,
    "frame-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

export function buildSecurityHeaders({ isHttps = false } = {}) {
  const headers = {
    'Content-Security-Policy': buildCspHeader({ isHttps }),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  };
  if (isHttps) {
    headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  }
  return headers;
}

import crypto from 'node:crypto';
import { getClientIp } from '../core/auth.js';
import { getExpectedRequestOrigin, requireOperatorSession } from '../core/security.js';
import { isFeatureEnabled, sendFeatureDisabled } from '../core/hardening.js';
import {
  normalizePairingTtlMinutes,
  generatePairingToken,
  hashPairingToken,
  computePairingStatus,
  buildPairingCommands,
  renderRunnerInstallScript,
  normalizeServerUrl,
} from '../core/pairing.js';

/**
 * One-time Runner Pairing Token HTTP routes (FEAT-020).
 * Extracted from src/server.js to keep server routing modular and cohesive.
 */

function resolvePublicServerUrl(req, cfg) {
  const origin = getExpectedRequestOrigin(req, { trustProxy: cfg?.trustProxy });
  if (origin) return normalizeServerUrl(origin);
  return normalizeServerUrl(cfg?.serverUrl || `http://127.0.0.1:${cfg?.port || 3456}`);
}

function serializePairingRecord(record, nowMs = Date.now()) {
  if (!record) return null;
  return {
    id: record.id,
    token_prefix: record.token_prefix || '',
    label: record.label || '',
    created_by: record.created_by || 'admin',
    created_at: record.created_at,
    expires_at: record.expires_at,
    used_at: record.used_at || null,
    revoked_at: record.revoked_at || null,
    redeemed_by_runner_id: record.redeemed_by_runner_id || '',
    redeemed_by_name: record.redeemed_by_name || '',
    status: computePairingStatus(record, nowMs),
  };
}

export function createPairingHandlers({
  store,
  hub = null,
  pairingLimiter,
  sendJson,
  readJsonBody,
  nowFn = () => Date.now(),
  auditLogger = console.log,
}) {
  async function handlePublicPairingRoutes(req, res, { method, pathname, cfg, authState }) {
    if (method === 'GET' && pathname === '/api/pairing/install.sh') {
      if (!isFeatureEnabled(cfg, 'pairing')) {
        return sendFeatureDisabled(res, sendJson, 'pairing', {
          cfg,
          req,
          authState,
          pathname,
          ip: getClientIp(req, { trustProxy: cfg?.trustProxy }),
          logger: auditLogger,
          nowFn,
          message: 'Runner pairing is disabled by server security profile.',
        });
      }
      const script = renderRunnerInstallScript();
      res.writeHead(200, {
        'Content-Type': 'text/x-shellscript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(script);
      return true;
    }

    if (method === 'POST' && pathname === '/api/pairing-tokens/exchange') {
      if (!isFeatureEnabled(cfg, 'pairing')) {
        return sendFeatureDisabled(res, sendJson, 'pairing', {
          cfg,
          req,
          authState,
          pathname,
          ip: getClientIp(req, { trustProxy: cfg?.trustProxy }),
          logger: auditLogger,
          nowFn,
          message: 'Runner pairing is disabled by server security profile.',
        });
      }
      if (!store || typeof store.consumeRunnerPairingToken !== 'function') {
        sendJson(res, 503, { error: 'Pairing store is not initialized.' });
        return true;
      }

      const ip = getClientIp(req, { trustProxy: cfg?.trustProxy });
      if (pairingLimiter) {
        const limitCheck = pairingLimiter.check(ip);
        if (!limitCheck.allowed) {
          sendJson(
            res,
            429,
            {
              error: `Too many pairing attempts. Retry in ${limitCheck.retryAfterSeconds}s.`,
              code: 'RATE_LIMITED',
              retryAfterSeconds: limitCheck.retryAfterSeconds,
            },
            { 'Retry-After': String(limitCheck.retryAfterSeconds) }
          );
          return true;
        }
      }

      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        pairingLimiter?.recordFailure(ip);
        const status = /too large/i.test(err?.message || '') ? 413 : 400;
        sendJson(res, status, {
          error: err?.message || 'Invalid JSON request body.',
          code: status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_JSON',
        });
        return true;
      }
      const rawToken = String(body?.token || '').trim();
      if (!rawToken) {
        pairingLimiter?.recordFailure(ip);
        sendJson(res, 400, { error: 'Pairing token is required.', code: 'PAIRING_TOKEN_REQUIRED' });
        return true;
      }

      const tokenHash = hashPairingToken(rawToken);
      const nowIso = new Date(nowFn()).toISOString();
      const runnerId = String(body?.runnerId || body?.hostname || '').trim().slice(0, 120);
      const runnerName = String(body?.runnerName || body?.hostname || runnerId || '')
        .trim()
        .slice(0, 120);

      const consumed = await store.consumeRunnerPairingToken(tokenHash, {
        runnerId,
        runnerName,
        ip,
        now: nowIso,
      });

      if (!consumed) {
        pairingLimiter?.recordFailure(ip);
        sendJson(res, 401, {
          error: 'Pairing token is invalid, expired, revoked, or has already been used.',
          code: 'PAIRING_TOKEN_INVALID',
        });
        return true;
      }

      pairingLimiter?.reset(ip);
      const serverUrl = resolvePublicServerUrl(req, cfg);
      hub?.emitGlobal('runner_updated', {
        reason: 'pairing_redeemed',
        pairingId: consumed.id,
        runnerId: consumed.redeemed_by_runner_id || runnerId,
      });

      sendJson(res, 200, {
        ok: true,
        pairingId: consumed.id,
        label: consumed.label || '',
        serverUrl,
        runnerToken: cfg?.runnerToken || '',
        openMode: !cfg?.runnerToken,
        redeemedAt: consumed.used_at || nowIso,
      });
      return true;
    }

    return false;
  }

  async function handleProtectedPairingRoutes(req, res, { method, pathname, cfg, authState }) {
    const isPairingEndpoint =
      pathname === '/api/pairing-tokens' ||
      /^\/api\/pairing-tokens\/[^/]+\/revoke$/.test(pathname);
    if (!isPairingEndpoint) return false;

    if (!isFeatureEnabled(cfg, 'pairing')) {
      return sendFeatureDisabled(res, sendJson, 'pairing', {
        cfg,
        req,
        authState,
        pathname,
        ip: getClientIp(req, { trustProxy: cfg?.trustProxy }),
        logger: auditLogger,
        nowFn,
        message: 'Runner pairing is disabled by server security profile.',
      });
    }

    // Runner Bearer tokens cannot mint, list, or revoke pairing tokens when web auth is active
    if (
      !requireOperatorSession(authState, res, {
        sendJson,
        message: 'Runner tokens cannot manage pairing tokens. Sign in to the Web UI as an operator.',
      })
    ) {
      return true;
    }

    if (
      !store ||
      typeof store.createRunnerPairingToken !== 'function' ||
      typeof store.listRunnerPairingTokens !== 'function'
    ) {
      sendJson(res, 503, { error: 'Pairing store is not initialized.' });
      return true;
    }

    if (method === 'GET' && pathname === '/api/pairing-tokens') {
      const nowMs = nowFn();
      const rows = await store.listRunnerPairingTokens({ limit: 30 });
      sendJson(res, 200, {
        tokens: rows.map((r) => serializePairingRecord(r, nowMs)),
        serverUrl: resolvePublicServerUrl(req, cfg),
        hasRunnerToken: Boolean(cfg?.runnerToken),
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/pairing-tokens') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const status = /too large/i.test(err?.message || '') ? 413 : 400;
        sendJson(res, status, {
          error: err?.message || 'Invalid JSON request body.',
          code: status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INVALID_JSON',
        });
        return true;
      }
      const label = String(body?.label || '').trim().slice(0, 80);
      const runnerName = String(body?.runnerName || '').trim().slice(0, 80);
      const installService = body?.installService !== false;
      const ttlMinutes = normalizePairingTtlMinutes(body?.ttlMinutes);
      const nowMs = nowFn();
      const expiresAt = new Date(nowMs + ttlMinutes * 60_000).toISOString();
      const createdAt = new Date(nowMs).toISOString();
      const { token, tokenHash, tokenPrefix } = generatePairingToken();

      const created = await store.createRunnerPairingToken({
        id: crypto.randomUUID(),
        tokenHash,
        tokenPrefix,
        label,
        createdBy: authState?.username || 'admin',
        createdAt,
        expiresAt,
      });

      const serverUrl = resolvePublicServerUrl(req, cfg);
      const commands = buildPairingCommands({
        serverUrl,
        token,
        runnerName: runnerName || label,
        installService,
      });

      sendJson(res, 201, {
        token,
        ttlMinutes,
        serverUrl,
        hasRunnerToken: Boolean(cfg?.runnerToken),
        pairing: serializePairingRecord(created, nowMs),
        commands,
      });
      return true;
    }

    const revokeMatch = pathname.match(/^\/api\/pairing-tokens\/([^/]+)\/revoke$/);
    if (revokeMatch && method === 'POST') {
      const id = revokeMatch[1];
      const revoked = await store.revokeRunnerPairingToken(id, {
        now: new Date(nowFn()).toISOString(),
      });
      if (!revoked) {
        sendJson(res, 404, { error: 'Active pairing token not found (already used, revoked, or unknown).' });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        pairing: serializePairingRecord(revoked, nowFn()),
      });
      return true;
    }

    return false;
  }

  return {
    handlePublicPairingRoutes,
    handleProtectedPairingRoutes,
  };
}

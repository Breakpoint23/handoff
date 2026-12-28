import {
  verifyPassword,
  signSessionToken,
  buildSessionCookie,
  buildClearSessionCookie,
  isRequestHttps,
  getClientIp,
} from '../core/auth.js';
import {
  DEFAULT_TOTP_DIGITS,
  DEFAULT_TOTP_PERIOD,
  generateTotpSecret,
  verifyTotp,
  buildOtpAuthUri,
  generateRecoveryCodes,
  hashRecoveryCode,
  consumeRecoveryCode,
  encryptTotpSecret,
  decryptTotpSecret,
} from '../core/totp.js';
import { renderQrSvg } from '../core/qr-svg.js';
import {
  checkTerminalReadiness,
  normalizeOrigin,
  getExpectedRequestOrigin,
  normalizeStepUpGraceMinutes,
  requireOperatorSession,
} from '../core/security.js';
import {
  isFeatureEnabled,
  sendFeatureDisabled,
  emitSecurityAuditEvent,
} from '../core/hardening.js';

/**
 * Auth, TOTP 2FA enrollment/management, and Web Terminal step-up ticket routes.
 * Extracted from src/server.js to keep server routing modular and cohesive.
 */

function normalizeUsername(username) {
  return String(username || 'admin').trim().toLowerCase() || 'admin';
}

export function createAuthSecurityHandlers({
  store,
  loginLimiter,
  stepUpLimiter,
  terminalTickets,
  revokedNonces = null,
  sendJson,
  readJsonBody,
  nodeEnv,
  nowFn = () => Date.now(),
  auditLogger = console.log,
}) {
  // In-memory replay guard mirrored with persisted lastUsedStep + per-user lock to prevent concurrent races
  const lastUsedStepMem = new Map();
  const userLocks = new Map();
  // In-memory session-bound step-up grace grants (never persisted; server restart forces fresh step-up)
  const stepUpGraceGrants = new Map(); // `${username}:${sessionNonce}` -> { username, sessionNonce, method, ip, verifiedAt, expiresAt }
  const MAX_GRACE_GRANTS = 500;

  function graceKey(username, sessionNonce) {
    const nonce = String(sessionNonce || '').trim();
    if (!nonce) return '';
    return `${normalizeUsername(username)}:${nonce}`;
  }

  function pruneGraceGrants(now = nowFn()) {
    for (const [k, entry] of stepUpGraceGrants.entries()) {
      if (now >= entry.expiresAt) {
        stepUpGraceGrants.delete(k);
      }
    }
  }

  async function resolveStepUpGraceMinutes(cfg) {
    const cfgDefault = normalizeStepUpGraceMinutes(cfg?.terminal?.stepUpGraceMinutes);
    if (store && typeof store.getTerminalSecuritySettings === 'function') {
      const settings = await store.getTerminalSecuritySettings({
        defaultStepUpGraceMinutes: cfgDefault,
      });
      return normalizeStepUpGraceMinutes(settings?.stepUpGraceMinutes, cfgDefault);
    }
    return cfgDefault;
  }

  function getActiveStepUpGrace(username, sessionNonce, { totpEnabled = false, graceMinutes = 0 } = {}) {
    const empty = { active: false, expiresAt: null, remainingSeconds: 0, method: '' };
    if (graceMinutes <= 0) return empty;
    const key = graceKey(username, sessionNonce);
    if (!key) return empty;
    const now = nowFn();
    pruneGraceGrants(now);
    const entry = stepUpGraceGrants.get(key);
    if (!entry) return empty;
    const effectiveExpiresAt = Math.min(entry.expiresAt, entry.verifiedAt + graceMinutes * 60_000);
    if (now >= effectiveExpiresAt) {
      stepUpGraceGrants.delete(key);
      return empty;
    }
    if (totpEnabled && entry.method === 'password') {
      return empty;
    }
    return {
      active: true,
      expiresAt: new Date(effectiveExpiresAt).toISOString(),
      remainingSeconds: Math.max(1, Math.ceil((effectiveExpiresAt - now) / 1000)),
      method: entry.method,
    };
  }

  function grantStepUpGrace(username, sessionNonce, { method = 'password', graceMinutes = 0, ip = '' } = {}) {
    const empty = { active: false, expiresAt: null, remainingSeconds: 0, method: '' };
    if (graceMinutes <= 0) return empty;
    const key = graceKey(username, sessionNonce);
    if (!key) return empty;
    const now = nowFn();
    pruneGraceGrants(now);
    while (stepUpGraceGrants.size >= MAX_GRACE_GRANTS) {
      const oldest = stepUpGraceGrants.keys().next().value;
      if (oldest === undefined) break;
      stepUpGraceGrants.delete(oldest);
    }
    const expiresAt = now + graceMinutes * 60_000;
    stepUpGraceGrants.set(key, {
      username: normalizeUsername(username),
      sessionNonce: String(sessionNonce),
      method: String(method || 'password'),
      ip: String(ip || ''),
      verifiedAt: now,
      expiresAt,
    });
    return {
      active: true,
      expiresAt: new Date(expiresAt).toISOString(),
      remainingSeconds: Math.max(1, Math.ceil((expiresAt - now) / 1000)),
      method: String(method || 'password'),
    };
  }

  function revokeSessionStepUpGrace(username, sessionNonce) {
    const key = graceKey(username, sessionNonce);
    if (key) stepUpGraceGrants.delete(key);
  }

  function revokeUserStepUpGrace(username) {
    const prefix = `${normalizeUsername(username)}:`;
    for (const key of Array.from(stepUpGraceGrants.keys())) {
      if (key.startsWith(prefix)) stepUpGraceGrants.delete(key);
    }
  }

  function revokeAllStepUpGrace() {
    stepUpGraceGrants.clear();
  }

  function withUserLock(username, fn) {
    const key = normalizeUsername(username);
    const prev = userLocks.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const cleanup = next.finally(() => {
      if (userLocks.get(key) === cleanup) userLocks.delete(key);
    });
    userLocks.set(key, cleanup);
    return next;
  }

  function checkStepUpRate(ip, username) {
    const ipCheck = stepUpLimiter.check(ip);
    const userKey = `user:${normalizeUsername(username)}`;
    const userCheck = stepUpLimiter.check(userKey);
    if (!ipCheck.allowed || !userCheck.allowed) {
      return {
        allowed: false,
        retryAfterSeconds: Math.max(ipCheck.retryAfterSeconds, userCheck.retryAfterSeconds),
      };
    }
    return { allowed: true, retryAfterSeconds: 0 };
  }

  function recordStepUpFailure(ip, username) {
    stepUpLimiter.recordFailure(ip);
    stepUpLimiter.recordFailure(`user:${normalizeUsername(username)}`);
  }

  function resetStepUpRate(ip, username) {
    stepUpLimiter.reset(ip);
    stepUpLimiter.reset(`user:${normalizeUsername(username)}`);
  }

  async function getTotpRecord(username) {
    if (!store || typeof store.getAuthTotpRecord !== 'function') return null;
    return store.getAuthTotpRecord(normalizeUsername(username));
  }

  async function saveTotpRecord(username, record) {
    if (!store || typeof store.saveAuthTotpRecord !== 'function') {
      throw new Error('Database store does not support TOTP settings.');
    }
    return store.saveAuthTotpRecord(normalizeUsername(username), record);
  }

  async function deleteTotpRecord(username) {
    if (!store || typeof store.deleteAuthTotpRecord !== 'function') {
      throw new Error('Database store does not support TOTP settings.');
    }
    return store.deleteAuthTotpRecord(normalizeUsername(username));
  }

  function resolveLastUsedStep(username, record) {
    const key = normalizeUsername(username);
    const stored = Number.isFinite(Number(record?.lastUsedStep)) ? Number(record.lastUsedStep) : -1;
    const mem = lastUsedStepMem.has(key) ? lastUsedStepMem.get(key) : -1;
    return Math.max(stored, mem);
  }

  function recordUsedStepInMem(username, step) {
    const key = normalizeUsername(username);
    const prev = lastUsedStepMem.has(key) ? lastUsedStepMem.get(key) : -1;
    if (step > prev) lastUsedStepMem.set(key, step);
  }

  function clearUsedStepInMem(username) {
    lastUsedStepMem.delete(normalizeUsername(username));
  }

  async function verifyUserSecondFactor({
    username,
    sessionSecret,
    totpCode = '',
    recoveryCode = '',
    allowRecovery = true,
  }) {
    const cleanTotp = String(totpCode || '').trim();
    const cleanRecovery = String(recoveryCode || '').trim();

    if (!cleanTotp && !cleanRecovery) {
      return {
        ok: false,
        code: 'TOTP_REQUIRED',
        error: 'Two-factor authentication code is required.',
      };
    }

    return withUserLock(username, async () => {
      const record = await getTotpRecord(username);
      if (!record?.enabled) {
        return {
          ok: false,
          code: 'TOTP_NOT_ENABLED',
          error: 'Two-factor authentication is not enabled.',
        };
      }

      if (cleanTotp) {
        let secret;
        try {
          secret = decryptTotpSecret(record.secretEnc, sessionSecret);
        } catch {
          return {
            ok: false,
            code: 'TOTP_SECRET_UNAVAILABLE',
            error: 'Stored 2FA secret could not be decrypted. Verify HANDOFF_SESSION_SECRET.',
          };
        }

        const lastUsedStep = resolveLastUsedStep(username, record);
        const check = verifyTotp(secret, cleanTotp, {
          timestampMs: nowFn(),
          period: record.period || DEFAULT_TOTP_PERIOD,
          digits: record.digits || DEFAULT_TOTP_DIGITS,
          lastUsedStep,
        });

        if (check.replayed) {
          return {
            ok: false,
            code: 'TOTP_REPLAYED',
            error: 'This authentication code was already used. Wait for the next code.',
          };
        }
        if (check.valid) {
          recordUsedStepInMem(username, check.step);
          const updated = {
            ...record,
            lastUsedStep: check.step,
            lastVerifiedAt: new Date(nowFn()).toISOString(),
          };
          await saveTotpRecord(username, updated);
          return { ok: true, method: 'totp', step: check.step, record: updated };
        }
      }

      if (allowRecovery && cleanRecovery) {
        const consumed = consumeRecoveryCode(cleanRecovery, record.recoveryCodeHashes || []);
        if (consumed.valid) {
          const updated = {
            ...record,
            recoveryCodeHashes: consumed.remainingHashes,
            lastVerifiedAt: new Date(nowFn()).toISOString(),
          };
          await saveTotpRecord(username, updated);
          return {
            ok: true,
            method: 'recovery',
            recoveryCodesRemaining: consumed.remainingHashes.length,
            record: updated,
          };
        }
      }

      return {
        ok: false,
        code: 'INVALID_TOTP',
        error: 'Invalid authentication code.',
      };
    });
  }

  /**
   * Public auth routes evaluated before the global session gate:
   * GET /api/auth/me, POST /api/auth/login, POST /api/auth/logout
   */
  async function handlePublicAuthRoutes(req, res, { method, pathname, cfg, authState }) {
    if (method === 'GET' && pathname === '/api/auth/me') {
      let totpEnabled = false;
      if (authState.authEnabled && authState.authenticated && !authState.isRunner && store) {
        const record = await getTotpRecord(authState.username);
        totpEnabled = Boolean(record?.enabled);
      }
      sendJson(res, 200, {
        authEnabled: authState.authEnabled,
        authenticated: authState.authenticated,
        username: authState.authenticated ? authState.username : null,
        totpEnabled,
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/auth/login') {
      if (!authState.authEnabled) {
        sendJson(res, 200, { ok: true, authEnabled: false, authenticated: true });
        return true;
      }

      const trustProxy = cfg?.trustProxy;
      const ip = getClientIp(req, { trustProxy });
      const rate = loginLimiter.check(ip);
      if (!rate.allowed) {
        emitSecurityAuditEvent(
          'login_rate_limited',
          { ip, retryAfterSeconds: rate.retryAfterSeconds },
          { cfg, logger: auditLogger, nowFn }
        );
        sendJson(
          res,
          429,
          { error: `Too many login attempts. Try again in ${rate.retryAfterSeconds}s.` },
          { 'Retry-After': String(rate.retryAfterSeconds) }
        );
        return true;
      }

      try {
        const body = await readJsonBody(req);
        const expectedUser = cfg.auth?.username || 'admin';
        const providedUser = String(body.username || expectedUser).trim();
        const providedPass = String(body.password || '');
        const userOk = providedUser === expectedUser;
        const passOk = verifyPassword(providedPass, authState.passwordHash);
        if (!userOk || !passOk) {
          loginLimiter.recordFailure(ip);
          emitSecurityAuditEvent(
            'login_failed',
            { ip, username: providedUser, reason: 'invalid_credentials' },
            { cfg, logger: auditLogger, nowFn }
          );
          sendJson(res, 401, { error: 'Invalid username or password.' });
          return true;
        }

        const totpRecord = await getTotpRecord(expectedUser);
        if (totpRecord?.enabled) {
          const totpCode = body.totpCode ?? body.code ?? '';
          const recoveryCode = body.recoveryCode ?? '';
          if (!String(totpCode || '').trim() && !String(recoveryCode || '').trim()) {
            sendJson(res, 401, {
              error: 'Two-factor authentication code required.',
              code: 'TOTP_REQUIRED',
              totpRequired: true,
            });
            return true;
          }

          const factorRes = await verifyUserSecondFactor({
            username: expectedUser,
            sessionSecret: authState.secret,
            totpCode,
            recoveryCode,
            allowRecovery: true,
          });
          if (!factorRes.ok) {
            loginLimiter.recordFailure(ip);
            emitSecurityAuditEvent(
              'login_failed',
              { ip, username: expectedUser, reason: factorRes.code || 'invalid_totp' },
              { cfg, logger: auditLogger, nowFn }
            );
            sendJson(res, 401, { error: factorRes.error, code: factorRes.code });
            return true;
          }
        }

        loginLimiter.reset(ip);
        emitSecurityAuditEvent(
          'login_success',
          { ip, username: expectedUser, totpEnabled: Boolean(totpRecord?.enabled) },
          { cfg, logger: auditLogger, nowFn }
        );
        const epoch =
          typeof store?.getAuthSessionEpoch === 'function'
            ? await store.getAuthSessionEpoch()
            : 1;
        const rawTtlHours = Number(cfg.auth?.sessionTtlHours);
        const ttlHours = Number.isFinite(rawTtlHours) && rawTtlHours > 0 ? rawTtlHours : 336;
        const ttlMs = Math.max(1000, Math.round(ttlHours * 3600 * 1000));
        const maxAgeSeconds = Math.max(1, Math.floor(ttlMs / 1000));
        const sameSite = cfg.auth?.cookieSameSite || 'Lax';
        const token = signSessionToken(authState.secret, {
          username: expectedUser,
          ttlMs,
          epoch,
          nowFn,
        });
        const cookie = buildSessionCookie(token, {
          secure: isRequestHttps(req, { trustProxy }),
          maxAgeSeconds,
          sameSite,
        });
        sendJson(
          res,
          200,
          {
            ok: true,
            authenticated: true,
            username: expectedUser,
            totpEnabled: Boolean(totpRecord?.enabled),
          },
          { 'Set-Cookie': cookie }
        );
        return true;
      } catch (err) {
        sendJson(res, 400, { error: err.message || 'Invalid login request.' });
        return true;
      }
    }

    if (method === 'POST' && pathname === '/api/auth/logout') {
      const trustProxy = cfg?.trustProxy;
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        body = {};
      }
      const allSessions = Boolean(body?.allSessions ?? body?.all_sessions);
      if (allSessions) {
        if (authState?.authEnabled) {
          if (!authState.authenticated) {
            sendJson(res, 401, {
              error: 'Authentication required.',
              code: 'AUTH_REQUIRED',
            });
            return true;
          }
          if (
            !requireOperatorSession(authState, res, {
              sendJson,
              message: 'Runner bearer tokens cannot revoke all operator sessions.',
            })
          ) {
            return true;
          }
        }
        if (typeof store?.bumpAuthSessionEpoch === 'function') {
          await store.bumpAuthSessionEpoch();
        }
        revokeAllStepUpGrace();
        terminalTickets?.clear?.();
      }
      if (authState?.authenticated && authState?.sessionNonce) {
        revokedNonces?.revoke?.(authState.sessionNonce, authState.sessionExp);
        revokeSessionStepUpGrace(authState.username, authState.sessionNonce);
      }
      const cookie = buildClearSessionCookie({
        secure: isRequestHttps(req, { trustProxy }),
        sameSite: cfg.auth?.cookieSameSite || 'Lax',
      });
      emitSecurityAuditEvent(
        allSessions ? 'sessions_revoked_all' : 'logout',
        {
          ip: getClientIp(req, { trustProxy }),
          username: authState?.username || '',
          allSessions,
        },
        { cfg, logger: auditLogger, nowFn }
      );
      sendJson(
        res,
        200,
        { ok: true, authenticated: false, ...(allSessions ? { allSessionsRevoked: true } : {}) },
        { 'Set-Cookie': cookie }
      );
      return true;
    }

    return false;
  }

  /**
   * Authenticated browser-only security routes:
   * GET  /api/auth/2fa/status
   * POST /api/auth/2fa/enroll
   * POST /api/auth/2fa/verify-enrollment
   * POST /api/auth/2fa/recovery-codes/regenerate
   * POST /api/auth/2fa/disable
   * GET  /api/auth/terminal-readiness
   * POST /api/auth/terminal-ticket
   */
  async function handleProtectedAuthRoutes(req, res, { method, pathname, cfg, authState }) {
    if (
      !pathname.startsWith('/api/auth/2fa/') &&
      pathname !== '/api/auth/terminal-readiness' &&
      pathname !== '/api/auth/terminal-ticket' &&
      pathname !== '/api/auth/terminal-security' &&
      pathname !== '/api/auth/terminal-grace/revoke'
    ) {
      return false;
    }

    // All 2FA & terminal readiness/step-up endpoints are operator browser-session-only
    if (
      !requireOperatorSession(authState, res, {
        sendJson,
        message: 'Runner bearer tokens cannot access interactive 2FA or terminal security endpoints.',
      })
    ) {
      return true;
    }

    const trustProxy = cfg?.trustProxy;
    const ip = getClientIp(req, { trustProxy });
    const terminalFeatureEnabled = isFeatureEnabled(cfg, 'terminal');
    if (
      !terminalFeatureEnabled &&
      (pathname === '/api/auth/terminal-readiness' ||
        pathname === '/api/auth/terminal-ticket' ||
        pathname === '/api/auth/terminal-security' ||
        pathname === '/api/auth/terminal-grace/revoke')
    ) {
      return sendFeatureDisabled(res, sendJson, 'terminal', {
        cfg,
        req,
        authState,
        pathname,
        ip,
        logger: auditLogger,
        nowFn,
        message: 'Web Terminal is disabled by server security profile.',
      });
    }

    const effectiveNodeEnv = nodeEnv !== undefined ? nodeEnv : process.env.NODE_ENV;
    const record = await getTotpRecord(authState.username);
    const totpEnabled = Boolean(record?.enabled);
    const graceMinutes = await resolveStepUpGraceMinutes(cfg);
    const activeGrace = getActiveStepUpGrace(authState.username, authState.sessionNonce, {
      totpEnabled,
      graceMinutes,
    });

    if (method === 'GET' && pathname === '/api/auth/terminal-readiness') {
      const readiness = checkTerminalReadiness(req, cfg, authState, {
        nodeEnv: effectiveNodeEnv,
        totpEnabled,
        trustProxy,
      });
      sendJson(res, 200, {
        ...readiness,
        stepUpGraceMinutes: graceMinutes,
        stepUpGraceActive: readiness.ready ? activeGrace.active : false,
        stepUpGraceExpiresAt: readiness.ready ? activeGrace.expiresAt : null,
        stepUpGraceRemainingSeconds: readiness.ready ? activeGrace.remainingSeconds : 0,
      });
      return true;
    }

    if (method === 'GET' && pathname === '/api/auth/2fa/status') {
      const baseReadiness = terminalFeatureEnabled
        ? checkTerminalReadiness(req, cfg, authState, {
            nodeEnv: effectiveNodeEnv,
            totpEnabled,
            trustProxy,
          })
        : {
            ready: false,
            status: 403,
            code: 'FEATURE_DISABLED',
            reason: 'Web Terminal is disabled by server security profile.',
            authEnabled: Boolean(authState.authEnabled),
            isHttps: isRequestHttps(req, { trustProxy }),
            isProduction:
              String(effectiveNodeEnv || '').toLowerCase() === 'production' ||
              Boolean(cfg?.terminal?.requireHttps),
            totpEnabled,
          };
      const terminalReadiness = {
        ...baseReadiness,
        stepUpGraceMinutes: terminalFeatureEnabled ? graceMinutes : 0,
        stepUpGraceActive: baseReadiness.ready ? activeGrace.active : false,
        stepUpGraceExpiresAt: baseReadiness.ready ? activeGrace.expiresAt : null,
        stepUpGraceRemainingSeconds: baseReadiness.ready ? activeGrace.remainingSeconds : 0,
      };
      sendJson(res, 200, {
        authEnabled: authState.authEnabled,
        username: authState.username,
        enabled: totpEnabled,
        pending: Boolean(record && !record.enabled && record.pendingSecretEnc),
        enrolledAt: record?.enrolledAt || null,
        recoveryCodesRemaining: Array.isArray(record?.recoveryCodeHashes)
          ? record.recoveryCodeHashes.length
          : 0,
        hasPersistentSessionSecret: Boolean(cfg.auth?.sessionSecret),
        terminalSecurity: {
          stepUpGraceMinutes: terminalFeatureEnabled ? graceMinutes : 0,
          active: terminalReadiness.stepUpGraceActive,
          expiresAt: terminalReadiness.stepUpGraceExpiresAt,
          remainingSeconds: terminalReadiness.stepUpGraceRemainingSeconds,
        },
        terminalReadiness,
      });
      return true;
    }

    // ---- Web Terminal Step-Up Grace Policy Settings ----
    if (method === 'PUT' && pathname === '/api/auth/terminal-security') {
      if (!store || typeof store.updateTerminalSecuritySettings !== 'function') {
        sendJson(res, 501, { error: 'Terminal security settings are not supported by this store.' });
        return true;
      }
      const body = await readJsonBody(req);
      const rawMinutes = body.stepUpGraceMinutes;
      const n = Number(rawMinutes);
      if (rawMinutes === undefined || rawMinutes === null || rawMinutes === '' || !Number.isFinite(n) || n < 0 || n > 60) {
        sendJson(res, 400, {
          error: 'stepUpGraceMinutes must be a number between 0 and 60.',
          code: 'INVALID_GRACE_MINUTES',
        });
        return true;
      }
      const saved = await store.updateTerminalSecuritySettings({ stepUpGraceMinutes: Math.floor(n) });
      if (saved.stepUpGraceMinutes === 0) {
        revokeAllStepUpGrace();
      }
      const nextGrace = getActiveStepUpGrace(authState.username, authState.sessionNonce, {
        totpEnabled,
        graceMinutes: saved.stepUpGraceMinutes,
      });
      sendJson(res, 200, {
        ok: true,
        stepUpGraceMinutes: saved.stepUpGraceMinutes,
        stepUpGraceActive: nextGrace.active,
        stepUpGraceExpiresAt: nextGrace.expiresAt,
        stepUpGraceRemainingSeconds: nextGrace.remainingSeconds,
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/auth/terminal-grace/revoke') {
      revokeSessionStepUpGrace(authState.username, authState.sessionNonce);
      sendJson(res, 200, {
        ok: true,
        stepUpGraceMinutes: graceMinutes,
        stepUpGraceActive: false,
        stepUpGraceExpiresAt: null,
        stepUpGraceRemainingSeconds: 0,
      });
      return true;
    }

    // ---- Step-Up Web Terminal Ticket Minting ----
    if (method === 'POST' && pathname === '/api/auth/terminal-ticket') {
      const readiness = checkTerminalReadiness(req, cfg, authState, {
        nodeEnv: effectiveNodeEnv,
        totpEnabled,
        trustProxy,
      });
      if (!readiness.ready) {
        sendJson(res, readiness.status, {
          error: readiness.reason,
          code: readiness.code,
        });
        return true;
      }

      const rate = checkStepUpRate(ip, authState.username);
      if (!rate.allowed) {
        sendJson(
          res,
          429,
          {
            error: `Too many step-up verification attempts. Try again in ${rate.retryAfterSeconds}s.`,
            code: 'RATE_LIMITED',
          },
          { 'Retry-After': String(rate.retryAfterSeconds) }
        );
        return true;
      }

      const body = await readJsonBody(req);
      const runnerId = String(body.runnerId || body.runner_id || '').trim();
      if (!runnerId) {
        sendJson(res, 400, { error: 'runnerId is required.', code: 'RUNNER_ID_REQUIRED' });
        return true;
      }

      const passwordProvided = body.password !== undefined && String(body.password) !== '';
      const totpCode = body.totpCode ?? body.code ?? '';
      const recoveryCode = body.recoveryCode ?? '';
      const hasExplicitCredentials =
        passwordProvided ||
        String(totpCode || '').trim() !== '' ||
        String(recoveryCode || '').trim() !== '';

      let verifiedMethod = '';
      let graceInfo = activeGrace;

      if (!hasExplicitCredentials && activeGrace.active) {
        // Valid session-bound step-up grace grant: mint a fresh single-use 30s ticket without re-prompting
        verifiedMethod = 'grace';
      } else if (totpEnabled) {
        // When TOTP is enrolled, TOTP (or recovery code) is always mandatory.
        // If password is also supplied (or policy requires password+TOTP), verify password too.
        if (passwordProvided || cfg.auth?.terminalRequirePasswordWithTotp) {
          if (!passwordProvided || !verifyPassword(String(body.password || ''), authState.passwordHash)) {
            recordStepUpFailure(ip, authState.username);
            sendJson(res, 401, {
              error: 'Invalid password for step-up authentication.',
              code: 'INVALID_CREDENTIALS',
            });
            return true;
          }
        }

        if (!String(totpCode || '').trim() && !String(recoveryCode || '').trim()) {
          recordStepUpFailure(ip, authState.username);
          sendJson(res, 401, {
            error: 'TOTP code is required for terminal step-up authentication.',
            code: 'TOTP_REQUIRED',
          });
          return true;
        }

        const factorRes = await verifyUserSecondFactor({
          username: authState.username,
          sessionSecret: authState.secret,
          totpCode,
          recoveryCode,
          allowRecovery: true,
        });
        if (!factorRes.ok) {
          recordStepUpFailure(ip, authState.username);
          sendJson(res, 401, { error: factorRes.error, code: factorRes.code });
          return true;
        }
        verifiedMethod = factorRes.method || 'totp';
        graceInfo = grantStepUpGrace(authState.username, authState.sessionNonce, {
          method: verifiedMethod,
          graceMinutes,
          ip,
        });
      } else {
        // When TOTP is not yet enrolled, NEVER allow 14-day cookie alone — require password step-up.
        if (!passwordProvided) {
          recordStepUpFailure(ip, authState.username);
          sendJson(res, 401, {
            error: 'Password confirmation is required for terminal step-up authentication.',
            code: 'STEP_UP_REQUIRED',
          });
          return true;
        }
        if (!verifyPassword(String(body.password || ''), authState.passwordHash)) {
          recordStepUpFailure(ip, authState.username);
          sendJson(res, 401, {
            error: 'Invalid password for step-up authentication.',
            code: 'INVALID_CREDENTIALS',
          });
          return true;
        }
        verifiedMethod = 'password';
        graceInfo = grantStepUpGrace(authState.username, authState.sessionNonce, {
          method: 'password',
          graceMinutes,
          ip,
        });
      }

      if (verifiedMethod !== 'grace') {
        resetStepUpRate(ip, authState.username);
      }
      const reqOrigin =
        normalizeOrigin(req.headers?.origin) ||
        getExpectedRequestOrigin(req, { trustProxy }) ||
        '';
      const issued = terminalTickets.issue({
        username: authState.username,
        runnerId,
        project: String(body.project || '').trim(),
        ip,
        origin: reqOrigin,
      });

      sendJson(res, 201, {
        ok: true,
        ...issued,
        wsPath: '/api/terminal/ws',
        stepUpMethod: verifiedMethod,
        stepUpGraceMinutes: graceMinutes,
        stepUpGraceActive: Boolean(graceInfo?.active),
        stepUpGraceExpiresAt: graceInfo?.expiresAt || null,
        stepUpGraceRemainingSeconds: graceInfo?.remainingSeconds || 0,
      });
      return true;
    }

    // ---- 2FA Enrollment & Management (requires authEnabled) ----
    if (!authState.authEnabled) {
      sendJson(res, 403, {
        error: 'Enable server password authentication before configuring 2FA.',
        code: 'AUTH_NOT_ENABLED',
      });
      return true;
    }

    const rate = checkStepUpRate(ip, authState.username);
    if (!rate.allowed) {
      sendJson(
        res,
        429,
        {
          error: `Too many verification attempts. Try again in ${rate.retryAfterSeconds}s.`,
          code: 'RATE_LIMITED',
        },
        { 'Retry-After': String(rate.retryAfterSeconds) }
      );
      return true;
    }

    if (method === 'POST' && pathname === '/api/auth/2fa/enroll') {
      if (totpEnabled) {
        sendJson(res, 409, {
          error: 'Two-factor authentication is already enabled. Disable it before re-enrolling.',
          code: 'TOTP_ALREADY_ENABLED',
        });
        return true;
      }

      const body = await readJsonBody(req);
      if (!verifyPassword(String(body.password || ''), authState.passwordHash)) {
        recordStepUpFailure(ip, authState.username);
        sendJson(res, 401, {
          error: 'Current password is required to start 2FA enrollment.',
          code: 'INVALID_CREDENTIALS',
        });
        return true;
      }

      resetStepUpRate(ip, authState.username);
      const secret = generateTotpSecret(20);
      const pendingSecretEnc = encryptTotpSecret(secret, authState.secret);
      const issuer = String(body.issuer || 'Handoff').trim() || 'Handoff';
      const accountName = authState.username || 'admin';
      const otpauthUri = buildOtpAuthUri({
        secret,
        accountName,
        issuer,
        digits: DEFAULT_TOTP_DIGITS,
        period: DEFAULT_TOTP_PERIOD,
      });
      const qrSvg = renderQrSvg(otpauthUri, { size: 220, margin: 4 });

      await withUserLock(authState.username, () =>
        saveTotpRecord(authState.username, {
          enabled: false,
          pendingSecretEnc,
          pendingCreatedAt: new Date(nowFn()).toISOString(),
          issuer,
          digits: DEFAULT_TOTP_DIGITS,
          period: DEFAULT_TOTP_PERIOD,
          lastUsedStep: -1,
          recoveryCodeHashes: [],
        })
      );

      sendJson(res, 200, {
        ok: true,
        secret,
        otpauthUri,
        qrSvg,
        issuer,
        accountName,
        digits: DEFAULT_TOTP_DIGITS,
        period: DEFAULT_TOTP_PERIOD,
        hasPersistentSessionSecret: Boolean(cfg.auth?.sessionSecret),
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/auth/2fa/verify-enrollment') {
      if (totpEnabled) {
        sendJson(res, 409, { error: 'Two-factor authentication is already enabled.' });
        return true;
      }
      if (!record?.pendingSecretEnc) {
        sendJson(res, 400, {
          error: 'No pending 2FA enrollment found. Start enrollment first.',
          code: 'NO_PENDING_ENROLLMENT',
        });
        return true;
      }

      const body = await readJsonBody(req);
      const code = body.totpCode ?? body.code ?? '';
      let pendingSecret;
      try {
        pendingSecret = decryptTotpSecret(record.pendingSecretEnc, authState.secret);
      } catch {
        sendJson(res, 500, { error: 'Could not decrypt pending 2FA secret.' });
        return true;
      }

      const check = verifyTotp(pendingSecret, code, {
        timestampMs: nowFn(),
        period: record.period || DEFAULT_TOTP_PERIOD,
        digits: record.digits || DEFAULT_TOTP_DIGITS,
        lastUsedStep: -1,
      });

      if (!check.valid) {
        recordStepUpFailure(ip, authState.username);
        sendJson(res, 401, {
          error: 'Invalid 6-digit verification code. Check your authenticator app clock and try again.',
          code: 'INVALID_TOTP',
        });
        return true;
      }

      resetStepUpRate(ip, authState.username);
      revokeUserStepUpGrace(authState.username);
      const recoveryCodes = generateRecoveryCodes(10);
      const recoveryCodeHashes = recoveryCodes.map((c) => hashRecoveryCode(c));
      recordUsedStepInMem(authState.username, check.step);

      await withUserLock(authState.username, () =>
        saveTotpRecord(authState.username, {
          enabled: true,
          secretEnc: record.pendingSecretEnc,
          issuer: record.issuer || 'Handoff',
          digits: record.digits || DEFAULT_TOTP_DIGITS,
          period: record.period || DEFAULT_TOTP_PERIOD,
          lastUsedStep: check.step,
          recoveryCodeHashes,
          enrolledAt: new Date(nowFn()).toISOString(),
          lastVerifiedAt: new Date(nowFn()).toISOString(),
        })
      );

      emitSecurityAuditEvent(
        'totp_enabled',
        { ip, username: authState.username },
        { cfg, logger: auditLogger, nowFn }
      );
      sendJson(res, 200, {
        ok: true,
        enabled: true,
        recoveryCodes,
        recoveryCodesRemaining: recoveryCodes.length,
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/auth/2fa/recovery-codes/regenerate') {
      if (!totpEnabled) {
        sendJson(res, 400, { error: 'Two-factor authentication is not enabled.' });
        return true;
      }
      const body = await readJsonBody(req);
      if (!verifyPassword(String(body.password || ''), authState.passwordHash)) {
        recordStepUpFailure(ip, authState.username);
        sendJson(res, 401, { error: 'Invalid password.', code: 'INVALID_CREDENTIALS' });
        return true;
      }
      const factorRes = await verifyUserSecondFactor({
        username: authState.username,
        sessionSecret: authState.secret,
        totpCode: body.totpCode ?? body.code ?? '',
        allowRecovery: false,
      });
      if (!factorRes.ok) {
        recordStepUpFailure(ip, authState.username);
        sendJson(res, 401, { error: factorRes.error, code: factorRes.code });
        return true;
      }

      resetStepUpRate(ip, authState.username);
      revokeUserStepUpGrace(authState.username);
      const recoveryCodes = generateRecoveryCodes(10);
      const recoveryCodeHashes = recoveryCodes.map((c) => hashRecoveryCode(c));
      await withUserLock(authState.username, () =>
        saveTotpRecord(authState.username, {
          ...factorRes.record,
          recoveryCodeHashes,
        })
      );

      sendJson(res, 200, {
        ok: true,
        recoveryCodes,
        recoveryCodesRemaining: recoveryCodes.length,
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/auth/2fa/disable') {
      if (!totpEnabled) {
        sendJson(res, 400, { error: 'Two-factor authentication is not enabled.' });
        return true;
      }
      const body = await readJsonBody(req);
      if (!verifyPassword(String(body.password || ''), authState.passwordHash)) {
        recordStepUpFailure(ip, authState.username);
        sendJson(res, 401, { error: 'Invalid password.', code: 'INVALID_CREDENTIALS' });
        return true;
      }
      const factorRes = await verifyUserSecondFactor({
        username: authState.username,
        sessionSecret: authState.secret,
        totpCode: body.totpCode ?? body.code ?? '',
        recoveryCode: body.recoveryCode ?? '',
        allowRecovery: true,
      });
      if (!factorRes.ok) {
        recordStepUpFailure(ip, authState.username);
        sendJson(res, 401, { error: factorRes.error, code: factorRes.code });
        return true;
      }

      resetStepUpRate(ip, authState.username);
      clearUsedStepInMem(authState.username);
      revokeUserStepUpGrace(authState.username);
      await withUserLock(authState.username, () => deleteTotpRecord(authState.username));
      if (typeof store?.bumpAuthSessionEpoch === 'function') {
        await store.bumpAuthSessionEpoch();
      }
      terminalTickets?.clear?.();

      emitSecurityAuditEvent(
        'totp_disabled',
        { ip, username: authState.username },
        { cfg, logger: auditLogger, nowFn }
      );
      sendJson(res, 200, { ok: true, enabled: false });
      return true;
    }

    return false;
  }

  return {
    handlePublicAuthRoutes,
    handleProtectedAuthRoutes,
  };
}

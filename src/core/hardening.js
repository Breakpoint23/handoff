/**
 * Security Profile, Fail-Closed Hardening Startup Validation,
 * Feature Kill-Switches, and Structured Security Audit Logging (FEAT-063).
 */

export const HANDOFF_PROFILES = Object.freeze(['standard', 'hardened']);
export const MIN_HARDENED_SECRET_LENGTH = 32;

const FEATURE_ENV_MAP = Object.freeze({
  terminal: 'HANDOFF_FEATURE_TERMINAL',
  pairing: 'HANDOFF_FEATURE_PAIRING',
  runnerSelfUpdate: 'HANDOFF_FEATURE_RUNNER_SELF_UPDATE',
  remoteRestart: 'HANDOFF_FEATURE_REMOTE_RESTART',
  provisioning: 'HANDOFF_FEATURE_PROVISIONING',
  directDispatch: 'HANDOFF_FEATURE_DIRECT_DISPATCH',
  handsOnAgents: 'HANDOFF_FEATURE_HANDS_ON_AGENTS',
  autoTriage: 'HANDOFF_FEATURE_AUTO_TRIAGE',
  qaPlugins: 'HANDOFF_FEATURE_QA_PLUGINS',
  orphanAutoResumeReadOnly: 'HANDOFF_FEATURE_ORPHAN_AUTO_RESUME_READONLY',
  parallelWorktrees: 'HANDOFF_FEATURE_PARALLEL_WORKTREES',
  verificationGate: 'HANDOFF_FEATURE_VERIFICATION_GATE',
  knowledgeVault: 'HANDOFF_FEATURE_KNOWLEDGE_VAULT',
});

const SENSITIVE_AUDIT_KEY_RE =
  /password|secret|token|cookie|authorization|totp|recovery|credential|apikey|api_key/i;

function parseOptionalBoolean(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'boolean') return value;
  const clean = String(value).trim().toLowerCase();
  if (!clean) return undefined;
  if (clean === 'true' || clean === '1' || clean === 'yes' || clean === 'on') return true;
  if (clean === 'false' || clean === '0' || clean === 'no' || clean === 'off') return false;
  return undefined;
}

function normalizeProfile(raw) {
  const clean = String(raw ?? '').trim().toLowerCase();
  return clean === 'hardened' ? 'hardened' : 'standard';
}

/**
 * Resolve effective security profile, feature flags, and audit log state.
 * Precedence per flag: env (HANDOFF_FEATURE_*) > cfg.features[name] > profile default.
 * In `hardened`, all high-risk features default to `false` and `securityAuditLog` defaults to `true`.
 * In `standard`, all features default to `true` and `securityAuditLog` defaults to `false`.
 */
export function resolveSecurityProfile(cfg = {}, env = process.env) {
  const rawEnvProfile = env && env.HANDOFF_PROFILE !== undefined ? String(env.HANDOFF_PROFILE).trim() : '';
  const profile = normalizeProfile(rawEnvProfile || cfg?.profile || 'standard');
  const defaultFeatureEnabled = profile !== 'hardened';

  const features = {};
  for (const [featureName, envKey] of Object.entries(FEATURE_ENV_MAP)) {
    const envOverride = parseOptionalBoolean(env?.[envKey]);
    if (envOverride !== undefined) {
      features[featureName] = envOverride;
      continue;
    }
    const cfgOverride = parseOptionalBoolean(cfg?.features?.[featureName]);
    if (cfgOverride !== undefined) {
      features[featureName] = cfgOverride;
      continue;
    }
    features[featureName] = defaultFeatureEnabled;
  }

  const envAudit = parseOptionalBoolean(env?.HANDOFF_SECURITY_AUDIT_LOG);
  const cfgAudit = parseOptionalBoolean(cfg?.securityAuditLog);
  const securityAuditLog =
    envAudit !== undefined ? envAudit : cfgAudit !== undefined ? cfgAudit : profile === 'hardened';

  return {
    profile,
    features,
    securityAuditLog,
  };
}

/**
 * Fail-closed startup guard for HANDOFF_PROFILE=hardened.
 * Refuses boot unless web auth is enabled and both HANDOFF_SESSION_SECRET
 * and HANDOFF_RUNNER_TOKEN are at least 32 characters long.
 */
export function validateHardenedStartupConfig(cfg = {}, env = process.env) {
  const resolved = resolveSecurityProfile(cfg, env);
  if (resolved.profile !== 'hardened') {
    return { ok: true, profile: resolved.profile, errors: [] };
  }

  const errors = [];
  const hasWebAuth = Boolean(
    cfg?.auth &&
      (String(cfg.auth.passwordHash || '').trim() || String(cfg.auth.password || '').trim())
  );
  if (!hasWebAuth) {
    errors.push(
      'Web authentication must be enabled (set HANDOFF_AUTH_PASSWORD or HANDOFF_AUTH_PASSWORD_HASH).'
    );
  }

  const sessionSecret = String(cfg?.auth?.sessionSecret || '').trim();
  if (sessionSecret.length < MIN_HARDENED_SECRET_LENGTH) {
    errors.push(
      `HANDOFF_SESSION_SECRET must be set and at least ${MIN_HARDENED_SECRET_LENGTH} characters long.`
    );
  }

  const runnerToken = String(cfg?.runnerToken || '').trim();
  if (runnerToken.length < MIN_HARDENED_SECRET_LENGTH) {
    errors.push(
      `HANDOFF_RUNNER_TOKEN must be set and at least ${MIN_HARDENED_SECRET_LENGTH} characters long.`
    );
  }

  if (errors.length > 0) {
    const err = new Error(
      `Refusing to start in HANDOFF_PROFILE=hardened due to insecure configuration:\n- ${errors.join('\n- ')}`
    );
    err.code = 'HARDENED_CONFIG_INVALID';
    err.errors = errors;
    throw err;
  }

  return { ok: true, profile: 'hardened', errors: [] };
}

export function isFeatureEnabled(cfg, featureName, env = process.env) {
  if (!Object.prototype.hasOwnProperty.call(FEATURE_ENV_MAP, featureName)) {
    return false;
  }
  const envKey = FEATURE_ENV_MAP[featureName];
  const envOverride = parseOptionalBoolean(env?.[envKey]);
  if (envOverride !== undefined) {
    return envOverride;
  }
  const rawEnvProfile =
    env && env.HANDOFF_PROFILE !== undefined ? String(env.HANDOFF_PROFILE).trim() : '';
  if (rawEnvProfile && normalizeProfile(rawEnvProfile) === 'hardened') {
    const cfgProfile = normalizeProfile(cfg?.profile || 'standard');
    if (cfgProfile !== 'hardened') {
      return false;
    }
  }
  if (cfg?.features && typeof cfg.features[featureName] === 'boolean') {
    return cfg.features[featureName];
  }
  return Boolean(resolveSecurityProfile(cfg || {}, env).features[featureName]);
}

function sanitizeAuditValue(value, depth = 0) {
  if (depth > 3) return '[truncated]';
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'boolean' || typeof value === 'number') {
    return Number.isNaN(value) ? undefined : value;
  }
  if (typeof value === 'string') {
    return value.length > 512 ? value.slice(0, 512) + '…' : value;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 20)
      .map((entry) => sanitizeAuditValue(entry, depth + 1))
      .filter((entry) => entry !== undefined);
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_AUDIT_KEY_RE.test(k)) continue;
      const clean = sanitizeAuditValue(v, depth + 1);
      if (clean !== undefined) out[k] = clean;
    }
    return out;
  }
  return undefined;
}

/**
 * Emit a single-line structured JSON security audit log record.
 * Automatically strips secret/credential/token/cookie fields.
 */
export function emitSecurityAuditEvent(
  event,
  data = {},
  { cfg = null, env = process.env, logger = console.log, nowFn = () => Date.now() } = {}
) {
  const enabled =
    cfg && typeof cfg.securityAuditLog === 'boolean'
      ? cfg.securityAuditLog
      : resolveSecurityProfile(cfg || {}, env).securityAuditLog;
  if (!enabled) return null;

  const profile =
    cfg?.profile === 'hardened' || cfg?.profile === 'standard'
      ? cfg.profile
      : resolveSecurityProfile(cfg || {}, env).profile;

  const safeData = sanitizeAuditValue(data && typeof data === 'object' ? data : {}, 0) || {};
  const record = {
    ts: new Date(nowFn()).toISOString(),
    audit: 'handoff_security',
    event: String(event || 'unknown'),
    profile,
    ...safeData,
  };

  const line = JSON.stringify(record);
  try {
    if (typeof logger === 'function') {
      logger(line);
    } else if (logger && typeof logger.log === 'function') {
      logger.log(line);
    }
  } catch {
    // Audit logging must never crash request handling
  }
  return record;
}

export function sendFeatureDisabled(res, sendJson, feature, ctx = {}) {
  const {
    cfg = null,
    req = null,
    authState = null,
    pathname = '',
    ip = '',
    message = '',
    env = process.env,
    logger = console.log,
    nowFn = () => Date.now(),
  } = ctx;

  emitSecurityAuditEvent(
    'feature_disabled',
    {
      feature: String(feature || ''),
      method: req?.method || '',
      path: pathname || (req?.url ? String(req.url).split('?')[0] : ''),
      actor: authState?.username || '',
      isRunner: Boolean(authState?.isRunner || authState?.isRunnerToken),
      ip: String(ip || ''),
    },
    { cfg, env, logger, nowFn }
  );

  const payload = {
    error: message || `Feature "${feature}" is disabled by server security profile.`,
    code: 'FEATURE_DISABLED',
    feature: String(feature || ''),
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
  return true;
}

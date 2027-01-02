import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_ACP_IDLE_TIMEOUT_SECONDS,
  DEFAULT_ACP_MAX_STALL_RETRIES,
  parseNonNegativeNumber,
} from './stall-recovery.js';
import { resolveSecurityProfile } from './hardening.js';

export const DEFAULT_LOG_RETENTION_DAYS = 14;
export const DEFAULT_LOG_MAX_FILES = 200;
const DEFAULT_SESSION_TTL_HOURS = 336; // 14 days
const HARDENED_SESSION_TTL_HOURS = 12;

function normalizeCookieSameSite(value, fallback = 'Lax') {
  const clean = String(value ?? '').trim().toLowerCase();
  if (clean === 'strict') return 'Strict';
  if (clean === 'lax') return 'Lax';
  return fallback === 'Strict' ? 'Strict' : 'Lax';
}

function parsePositiveIntervalMs(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function parseSessionTtlHours(value, fallback = DEFAULT_SESSION_TTL_HOURS) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return fallback;
  }
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return n;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const TOOL_ROOT = path.resolve(__dirname, '../..');

export function getConfigPath() {
  if (process.env.HANDOFF_CONFIG_PATH) {
    return path.resolve(process.env.HANDOFF_CONFIG_PATH);
  }
  return path.join(TOOL_ROOT, '.handoff-config.json');
}

export function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function getDefaultProjectsDir(config = null) {
  const configured = config?.projectsDir || process.env.HANDOFF_PROJECTS_DIR || '';
  if (configured && String(configured).trim()) {
    return path.resolve(expandHome(String(configured).trim()));
  }
  return path.dirname(TOOL_ROOT);
}

export function parseWorkspaceRootsInput(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const seen = new Set();
  const out = [];
  for (const entry of list) {
    const trimmed = String(entry || '').trim();
    if (!trimmed) continue;
    const resolved = path.resolve(expandHome(trimmed));
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  }
  return out;
}

export function getWorkspaceRoots(
  config = null,
  { searchRoot = null, includeCommonDefaults = false, homeDir = os.homedir() } = {}
) {
  if (searchRoot && String(searchRoot).trim()) {
    return [path.resolve(expandHome(String(searchRoot).trim()))];
  }
  const seen = new Set();
  const out = [];
  const pushRoot = (dir) => {
    if (!dir || !String(dir).trim()) return;
    const resolved = path.resolve(expandHome(String(dir).trim()));
    if (!seen.has(resolved)) {
      seen.add(resolved);
      out.push(resolved);
    }
  };

  for (const r of parseWorkspaceRootsInput(config?.workspaceRoots)) {
    pushRoot(r);
  }
  if (process.env.HANDOFF_WORKSPACE_ROOTS) {
    for (const r of parseWorkspaceRootsInput(process.env.HANDOFF_WORKSPACE_ROOTS)) {
      pushRoot(r);
    }
  }
  pushRoot(getDefaultProjectsDir(config));

  if (includeCommonDefaults && homeDir) {
    for (const rel of ['github', 'code', 'projects', 'src']) {
      const candidate = path.resolve(homeDir, rel);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
          pushRoot(candidate);
        }
      } catch {
        // Ignore inaccessible directories
      }
    }
  }

  return out;
}

export function getDefaultConfig({ env = process.env, profileOverride = '' } = {}) {
  const security = resolveSecurityProfile(
    profileOverride ? { profile: profileOverride } : {},
    env
  );
  const isHardened = security.profile === 'hardened';
  const defaultHost = isHardened ? '127.0.0.1' : '0.0.0.0';
  const defaultTrustProxy = isHardened ? false : 'loopback';
  const defaultTtlHours = isHardened ? HARDENED_SESSION_TTL_HOURS : DEFAULT_SESSION_TTL_HOURS;
  const defaultSameSite = isHardened ? 'Strict' : 'Lax';

  return {
    profile: security.profile,
    features: { ...security.features },
    securityAuditLog: security.securityAuditLog,
    port: Number(env.HANDOFF_PORT || env.PORT || 3456),
    host: env.HANDOFF_HOST || defaultHost,
    trustProxy:
      env.HANDOFF_TRUST_PROXY !== undefined ? env.HANDOFF_TRUST_PROXY : defaultTrustProxy,
    databaseUrl: env.DATABASE_URL || '',
    serverUrl: env.HANDOFF_SERVER_URL || 'http://127.0.0.1:3456',
    runnerToken: env.HANDOFF_RUNNER_TOKEN || '',
    runnerId: env.HANDOFF_RUNNER_ID || os.hostname(),
    runnerName: env.HANDOFF_RUNNER_NAME || os.hostname(),
    projectsDir: env.HANDOFF_PROJECTS_DIR || path.dirname(TOOL_ROOT),
    workspaceRoots: parseWorkspaceRootsInput(env.HANDOFF_WORKSPACE_ROOTS || ''),
    auth: {
      username: env.HANDOFF_AUTH_USER || 'admin',
      password: env.HANDOFF_AUTH_PASSWORD || '',
      passwordHash: env.HANDOFF_AUTH_PASSWORD_HASH || '',
      sessionSecret: env.HANDOFF_SESSION_SECRET || '',
      sessionTtlHours: parseSessionTtlHours(env.HANDOFF_SESSION_TTL_HOURS, defaultTtlHours),
      cookieSameSite: normalizeCookieSameSite(env.HANDOFF_COOKIE_SAMESITE, defaultSameSite),
      requireCsrfHeaders:
        env.HANDOFF_REQUIRE_CSRF_HEADERS !== undefined
          ? env.HANDOFF_REQUIRE_CSRF_HEADERS === 'true'
          : isHardened,
      allowedOrigins: String(env.HANDOFF_ALLOWED_ORIGINS || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    },
    terminal: {
      enabled: env.HANDOFF_ENABLE_TERMINAL === 'true',
      requireHttps: env.HANDOFF_TERMINAL_REQUIRE_HTTPS === 'true',
      idleTimeoutMs: Number(env.HANDOFF_TERMINAL_IDLE_TIMEOUT_MS || 15 * 60 * 1000),
      maxDurationMs: Number(env.HANDOFF_TERMINAL_MAX_DURATION_MS || 60 * 60 * 1000),
      maxSessions: Number(env.HANDOFF_TERMINAL_MAX_SESSIONS || 2),
      stepUpGraceMinutes: Number(
        env.HANDOFF_TERMINAL_STEPUP_GRACE_MINUTES !== undefined
          ? env.HANDOFF_TERMINAL_STEPUP_GRACE_MINUTES
          : 20
      ),
    },
    projectPaths: {},
    runner: {
      pollIntervalMs: Number(env.HANDOFF_POLL_MS || 2500),
      heartbeatIntervalMs: Number(env.HANDOFF_HEARTBEAT_MS || 20000),
      maxConcurrency: Number(env.HANDOFF_CONCURRENCY || 2),
      harness: env.HANDOFF_HARNESS || 'agy',
      transport: env.HANDOFF_RUNNER_TRANSPORT || 'acp',
      mode: env.HANDOFF_AGENT_MODE || 'auto',
      model: env.HANDOFF_DEFAULT_MODEL || '',
      researchModel: env.HANDOFF_RESEARCH_MODEL || 'flash',
      reviewModel: env.HANDOFF_REVIEW_MODEL || 'flash',
      timeoutSeconds: Number(env.HANDOFF_TIMEOUT_SECONDS || 0),
      idleTimeoutSeconds: parseNonNegativeNumber(
        env.HANDOFF_ACP_IDLE_TIMEOUT_SECONDS,
        DEFAULT_ACP_IDLE_TIMEOUT_SECONDS
      ),
      maxStallRetries: parseNonNegativeNumber(
        env.HANDOFF_ACP_MAX_STALL_RETRIES,
        DEFAULT_ACP_MAX_STALL_RETRIES,
        { integer: true }
      ),
      logRetentionDays: parseNonNegativeNumber(
        env.HANDOFF_LOG_RETENTION_DAYS,
        DEFAULT_LOG_RETENTION_DAYS
      ),
      logMaxFiles: parseNonNegativeNumber(
        env.HANDOFF_LOG_MAX_FILES,
        DEFAULT_LOG_MAX_FILES,
        { integer: true }
      ),
      vaultPath: env.HANDOFF_VAULT_PATH || '',
      vaultSyncIntervalMs: parsePositiveIntervalMs(env.HANDOFF_VAULT_SYNC_INTERVAL_MS, 60000),
      harnesses: {},
      orchestration: {
        engine: env.HANDOFF_ORCHESTRATE_ENGINE || 'runner',
        maxReviewCycles:
          env.HANDOFF_ORCHESTRATE_MAX_REVIEW_CYCLES !== undefined
            ? Number(env.HANDOFF_ORCHESTRATE_MAX_REVIEW_CYCLES)
            : 1,
        stages: {
          explore: {
            enabled: true,
            harness: env.HANDOFF_EXPLORE_HARNESS || '',
            model: env.HANDOFF_EXPLORE_MODEL || '',
          },
          implement: {
            enabled: true,
            harness: env.HANDOFF_IMPLEMENT_HARNESS || '',
            model: env.HANDOFF_IMPLEMENT_MODEL || '',
          },
          review: {
            enabled: true,
            harness: env.HANDOFF_REVIEW_HARNESS || '',
            model: env.HANDOFF_REVIEW_MODEL_STAGE || '',
          },
        },
      },
    },
  };
}

export function loadConfig() {
  const cfgPath = getConfigPath();
  let fileCfg = {};
  if (fs.existsSync(cfgPath)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    } catch {
      fileCfg = {};
    }
  }

  const envProfileRaw = String(process.env.HANDOFF_PROFILE || '').trim().toLowerCase();
  const fileProfileRaw = String(fileCfg.profile || '').trim().toLowerCase();
  const envUpgradedToHardened = envProfileRaw === 'hardened' && fileProfileRaw !== 'hardened';

  const security = resolveSecurityProfile(
    {
      profile: fileCfg.profile,
      features: envUpgradedToHardened ? undefined : fileCfg.features,
      securityAuditLog: envUpgradedToHardened ? undefined : fileCfg.securityAuditLog,
    },
    process.env
  );
  const isHardened = security.profile === 'hardened';
  const defaultTtlHours = isHardened ? HARDENED_SESSION_TTL_HOURS : DEFAULT_SESSION_TTL_HOURS;
  const defaultSameSite = isHardened ? 'Strict' : 'Lax';
  const defaults = getDefaultConfig({ env: process.env, profileOverride: security.profile });

  const merged = {
    ...defaults,
    ...fileCfg,
    profile: security.profile,
    features: { ...security.features },
    securityAuditLog: security.securityAuditLog,
    auth: {
      ...(defaults.auth || {}),
      ...(fileCfg.auth || {}),
    },
    terminal: {
      ...(defaults.terminal || {}),
      ...(fileCfg.terminal || {}),
    },
    projectPaths: {
      ...(defaults.projectPaths || {}),
      ...(fileCfg.projectPaths || {}),
    },
    runner: {
      ...(defaults.runner || {}),
      ...(fileCfg.watcher || {}),
      ...(fileCfg.runner || {}),
    },
  };

  // Environment overrides always win (essential for Coolify / Docker)
  if (process.env.DATABASE_URL) merged.databaseUrl = process.env.DATABASE_URL;
  if (process.env.HANDOFF_SERVER_URL) merged.serverUrl = process.env.HANDOFF_SERVER_URL;
  if (process.env.HANDOFF_RUNNER_TOKEN) merged.runnerToken = process.env.HANDOFF_RUNNER_TOKEN;
  if (process.env.HANDOFF_RUNNER_ID) merged.runnerId = process.env.HANDOFF_RUNNER_ID;
  if (process.env.HANDOFF_RUNNER_NAME) merged.runnerName = process.env.HANDOFF_RUNNER_NAME;
  if (process.env.HANDOFF_PORT || process.env.PORT) {
    merged.port = Number(process.env.HANDOFF_PORT || process.env.PORT);
  }
  if (process.env.HANDOFF_HOST) merged.host = process.env.HANDOFF_HOST;
  if (process.env.HANDOFF_TRUST_PROXY !== undefined) {
    merged.trustProxy = process.env.HANDOFF_TRUST_PROXY;
  }
  if (process.env.HANDOFF_AUTH_USER) merged.auth.username = process.env.HANDOFF_AUTH_USER;
  if (process.env.HANDOFF_AUTH_PASSWORD) merged.auth.password = process.env.HANDOFF_AUTH_PASSWORD;
  if (process.env.HANDOFF_AUTH_PASSWORD_HASH) {
    merged.auth.passwordHash = process.env.HANDOFF_AUTH_PASSWORD_HASH;
  }
  if (process.env.HANDOFF_SESSION_SECRET) {
    merged.auth.sessionSecret = process.env.HANDOFF_SESSION_SECRET;
  }
  merged.auth.sessionTtlHours = parseSessionTtlHours(
    process.env.HANDOFF_SESSION_TTL_HOURS !== undefined
      ? process.env.HANDOFF_SESSION_TTL_HOURS
      : merged.auth.sessionTtlHours,
    defaultTtlHours
  );
  merged.auth.cookieSameSite = normalizeCookieSameSite(
    process.env.HANDOFF_COOKIE_SAMESITE !== undefined
      ? process.env.HANDOFF_COOKIE_SAMESITE
      : merged.auth.cookieSameSite,
    defaultSameSite
  );
  if (process.env.HANDOFF_REQUIRE_CSRF_HEADERS !== undefined) {
    merged.auth.requireCsrfHeaders = process.env.HANDOFF_REQUIRE_CSRF_HEADERS === 'true';
  } else {
    merged.auth.requireCsrfHeaders = Boolean(merged.auth.requireCsrfHeaders);
  }
  if (envUpgradedToHardened) {
    if (!process.env.HANDOFF_HOST) merged.host = '127.0.0.1';
    if (process.env.HANDOFF_TRUST_PROXY === undefined) merged.trustProxy = false;
    if (process.env.HANDOFF_SESSION_TTL_HOURS === undefined) {
      merged.auth.sessionTtlHours = HARDENED_SESSION_TTL_HOURS;
    }
    if (process.env.HANDOFF_COOKIE_SAMESITE === undefined) {
      merged.auth.cookieSameSite = 'Strict';
    }
    if (process.env.HANDOFF_REQUIRE_CSRF_HEADERS === undefined) {
      merged.auth.requireCsrfHeaders = true;
    }
  }
  if (process.env.HANDOFF_ALLOWED_ORIGINS) {
    merged.auth.allowedOrigins = process.env.HANDOFF_ALLOWED_ORIGINS.split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (process.env.HANDOFF_ENABLE_TERMINAL !== undefined) {
    merged.terminal = {
      ...(merged.terminal || {}),
      enabled: process.env.HANDOFF_ENABLE_TERMINAL === 'true',
    };
  }
  if (process.env.HANDOFF_TERMINAL_REQUIRE_HTTPS !== undefined) {
    merged.terminal = {
      ...(merged.terminal || {}),
      requireHttps: process.env.HANDOFF_TERMINAL_REQUIRE_HTTPS === 'true',
    };
  }
  if (process.env.HANDOFF_TERMINAL_IDLE_TIMEOUT_MS !== undefined) {
    merged.terminal = {
      ...(merged.terminal || {}),
      idleTimeoutMs: Number(process.env.HANDOFF_TERMINAL_IDLE_TIMEOUT_MS),
    };
  }
  if (process.env.HANDOFF_TERMINAL_MAX_DURATION_MS !== undefined) {
    merged.terminal = {
      ...(merged.terminal || {}),
      maxDurationMs: Number(process.env.HANDOFF_TERMINAL_MAX_DURATION_MS),
    };
  }
  if (process.env.HANDOFF_TERMINAL_MAX_SESSIONS !== undefined) {
    merged.terminal = {
      ...(merged.terminal || {}),
      maxSessions: Number(process.env.HANDOFF_TERMINAL_MAX_SESSIONS),
    };
  }
  if (process.env.HANDOFF_TERMINAL_STEPUP_GRACE_MINUTES !== undefined) {
    merged.terminal = {
      ...(merged.terminal || {}),
      stepUpGraceMinutes: Number(process.env.HANDOFF_TERMINAL_STEPUP_GRACE_MINUTES),
    };
  }
  if (process.env.HANDOFF_DEFAULT_MODEL !== undefined) {
    merged.runner.model = process.env.HANDOFF_DEFAULT_MODEL;
  }
  if (process.env.HANDOFF_RESEARCH_MODEL) {
    merged.runner.researchModel = process.env.HANDOFF_RESEARCH_MODEL;
  }
  if (process.env.HANDOFF_REVIEW_MODEL) {
    merged.runner.reviewModel = process.env.HANDOFF_REVIEW_MODEL;
  }
  if (process.env.HANDOFF_CONCURRENCY) {
    merged.runner.maxConcurrency = Number(process.env.HANDOFF_CONCURRENCY);
  }
  if (process.env.HANDOFF_HARNESS) {
    merged.runner.harness = process.env.HANDOFF_HARNESS;
  }
  if (process.env.HANDOFF_RUNNER_TRANSPORT) {
    merged.runner.transport = process.env.HANDOFF_RUNNER_TRANSPORT;
  }
  merged.runner.idleTimeoutSeconds = parseNonNegativeNumber(
    merged.runner.idleTimeoutSeconds,
    DEFAULT_ACP_IDLE_TIMEOUT_SECONDS
  );
  merged.runner.maxStallRetries = parseNonNegativeNumber(
    merged.runner.maxStallRetries,
    DEFAULT_ACP_MAX_STALL_RETRIES,
    { integer: true }
  );
  if (process.env.HANDOFF_ACP_IDLE_TIMEOUT_SECONDS !== undefined) {
    merged.runner.idleTimeoutSeconds = parseNonNegativeNumber(
      process.env.HANDOFF_ACP_IDLE_TIMEOUT_SECONDS,
      DEFAULT_ACP_IDLE_TIMEOUT_SECONDS
    );
  }
  if (process.env.HANDOFF_ACP_MAX_STALL_RETRIES !== undefined) {
    merged.runner.maxStallRetries = parseNonNegativeNumber(
      process.env.HANDOFF_ACP_MAX_STALL_RETRIES,
      DEFAULT_ACP_MAX_STALL_RETRIES,
      { integer: true }
    );
  }
  merged.runner.logRetentionDays = parseNonNegativeNumber(
    merged.runner.logRetentionDays,
    DEFAULT_LOG_RETENTION_DAYS
  );
  merged.runner.logMaxFiles = parseNonNegativeNumber(
    merged.runner.logMaxFiles,
    DEFAULT_LOG_MAX_FILES,
    { integer: true }
  );
  if (process.env.HANDOFF_LOG_RETENTION_DAYS !== undefined) {
    merged.runner.logRetentionDays = parseNonNegativeNumber(
      process.env.HANDOFF_LOG_RETENTION_DAYS,
      DEFAULT_LOG_RETENTION_DAYS
    );
  }
  if (process.env.HANDOFF_LOG_MAX_FILES !== undefined) {
    merged.runner.logMaxFiles = parseNonNegativeNumber(
      process.env.HANDOFF_LOG_MAX_FILES,
      DEFAULT_LOG_MAX_FILES,
      { integer: true }
    );
  }
  if (process.env.HANDOFF_VAULT_PATH !== undefined) {
    merged.runner.vaultPath = process.env.HANDOFF_VAULT_PATH;
  }
  if (process.env.HANDOFF_VAULT_SYNC_INTERVAL_MS !== undefined) {
    merged.runner.vaultSyncIntervalMs = parsePositiveIntervalMs(
      process.env.HANDOFF_VAULT_SYNC_INTERVAL_MS,
      merged.runner.vaultSyncIntervalMs || 60000
    );
  }
  if (
    process.env.HANDOFF_ORCHESTRATE_ENGINE ||
    process.env.HANDOFF_ORCHESTRATE_MAX_REVIEW_CYCLES !== undefined ||
    process.env.HANDOFF_EXPLORE_HARNESS ||
    process.env.HANDOFF_EXPLORE_MODEL ||
    process.env.HANDOFF_IMPLEMENT_HARNESS ||
    process.env.HANDOFF_IMPLEMENT_MODEL ||
    process.env.HANDOFF_REVIEW_HARNESS ||
    process.env.HANDOFF_REVIEW_MODEL_STAGE
  ) {
    const existingOrch = merged.runner.orchestration || {};
    const existingStages = existingOrch.stages || {};
    merged.runner.orchestration = {
      ...existingOrch,
      ...(process.env.HANDOFF_ORCHESTRATE_ENGINE ? { engine: process.env.HANDOFF_ORCHESTRATE_ENGINE } : {}),
      ...(process.env.HANDOFF_ORCHESTRATE_MAX_REVIEW_CYCLES !== undefined
        ? { maxReviewCycles: Number(process.env.HANDOFF_ORCHESTRATE_MAX_REVIEW_CYCLES) }
        : {}),
      stages: {
        explore: {
          ...(existingStages.explore || {}),
          ...(process.env.HANDOFF_EXPLORE_HARNESS ? { harness: process.env.HANDOFF_EXPLORE_HARNESS } : {}),
          ...(process.env.HANDOFF_EXPLORE_MODEL ? { model: process.env.HANDOFF_EXPLORE_MODEL } : {}),
        },
        implement: {
          ...(existingStages.implement || {}),
          ...(process.env.HANDOFF_IMPLEMENT_HARNESS ? { harness: process.env.HANDOFF_IMPLEMENT_HARNESS } : {}),
          ...(process.env.HANDOFF_IMPLEMENT_MODEL ? { model: process.env.HANDOFF_IMPLEMENT_MODEL } : {}),
        },
        review: {
          ...(existingStages.review || {}),
          ...(process.env.HANDOFF_REVIEW_HARNESS ? { harness: process.env.HANDOFF_REVIEW_HARNESS } : {}),
          ...(process.env.HANDOFF_REVIEW_MODEL_STAGE ? { model: process.env.HANDOFF_REVIEW_MODEL_STAGE } : {}),
        },
      },
    };
  }
  if (process.env.HANDOFF_PROJECTS_DIR) {
    merged.projectsDir = process.env.HANDOFF_PROJECTS_DIR;
  }
  merged.projectsDir = getDefaultProjectsDir(merged);
  if (process.env.HANDOFF_WORKSPACE_ROOTS !== undefined) {
    merged.workspaceRoots = parseWorkspaceRootsInput(process.env.HANDOFF_WORKSPACE_ROOTS);
  } else {
    merged.workspaceRoots = parseWorkspaceRootsInput(fileCfg.workspaceRoots ?? defaults.workspaceRoots);
  }

  merged.serverUrl = String(merged.serverUrl || 'http://127.0.0.1:3456').replace(/\/+$/, '');
  return merged;
}

export function saveConfig(partial) {
  const current = loadConfig();
  const next = {
    ...current,
    ...partial,
    auth:
      partial.auth !== undefined
        ? { ...(current.auth || {}), ...(partial.auth || {}) }
        : { ...(current.auth || {}) },
    terminal:
      partial.terminal !== undefined
        ? { ...(current.terminal || {}), ...(partial.terminal || {}) }
        : { ...(current.terminal || {}) },
    projectPaths:
      partial.projectPaths !== undefined
        ? { ...(partial.projectPaths || {}) }
        : { ...(current.projectPaths || {}) },
    runner:
      partial.runner !== undefined
        ? { ...(current.runner || {}), ...(partial.runner || {}) }
        : { ...(current.runner || {}) },
  };
  if (next.projectsDir && String(next.projectsDir).trim()) {
    next.projectsDir = path.resolve(expandHome(String(next.projectsDir).trim()));
  } else {
    next.projectsDir = path.dirname(TOOL_ROOT);
  }
  if (partial.workspaceRoots !== undefined) {
    next.workspaceRoots = parseWorkspaceRootsInput(partial.workspaceRoots);
  } else {
    next.workspaceRoots = parseWorkspaceRootsInput(current.workspaceRoots);
  }
  if (next.projectPaths && typeof next.projectPaths === 'object') {
    const normalizedPaths = {};
    for (const [slug, dirPath] of Object.entries(next.projectPaths)) {
      if (dirPath && String(dirPath).trim()) {
        normalizedPaths[slug] = path.resolve(expandHome(String(dirPath).trim()));
      }
    }
    next.projectPaths = normalizedPaths;
  }
  if (partial.features === undefined) delete next.features;
  if (partial.securityAuditLog === undefined) delete next.securityAuditLog;
  if (partial.profile === undefined && !process.env.HANDOFF_PROFILE) delete next.profile;
  const cfgPath = getConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  return next;
}

export function sanitizeConfigForClient(cfg) {
  const security =
    cfg?.profile && cfg?.features && typeof cfg.features === 'object'
      ? { profile: cfg.profile, features: { ...cfg.features } }
      : resolveSecurityProfile(cfg || {});
  return {
    port: cfg.port,
    profile: security.profile,
    features: security.features,
    authEnabled: Boolean(cfg.auth && (cfg.auth.passwordHash || cfg.auth.password)),
    authUsername: (cfg.auth && cfg.auth.username) || 'admin',
    hasRunnerToken: Boolean(cfg.runnerToken),
    runner: {
      maxConcurrency: cfg.runner?.maxConcurrency || 2,
      harness: cfg.runner?.harness || 'agy',
      transport: cfg.runner?.transport || 'acp',
      mode: cfg.runner?.mode || 'auto',
      model: cfg.runner?.model || '',
      researchModel: cfg.runner?.researchModel || 'flash',
      reviewModel: cfg.runner?.reviewModel || 'flash',
      timeoutSeconds: cfg.runner?.timeoutSeconds || 0,
      idleTimeoutSeconds: parseNonNegativeNumber(
        cfg.runner?.idleTimeoutSeconds,
        DEFAULT_ACP_IDLE_TIMEOUT_SECONDS
      ),
      maxStallRetries: parseNonNegativeNumber(
        cfg.runner?.maxStallRetries,
        DEFAULT_ACP_MAX_STALL_RETRIES,
        { integer: true }
      ),
      logRetentionDays: parseNonNegativeNumber(
        cfg.runner?.logRetentionDays,
        DEFAULT_LOG_RETENTION_DAYS
      ),
      logMaxFiles: parseNonNegativeNumber(
        cfg.runner?.logMaxFiles,
        DEFAULT_LOG_MAX_FILES,
        { integer: true }
      ),
      orchestration: cfg.runner?.orchestration || null,
    },
  };
}

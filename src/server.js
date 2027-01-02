import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, sanitizeConfigForClient, TOOL_ROOT } from './core/config.js';
import { createPool } from './db/pool.js';
import { runMigrations } from './db/migrate.js';
import { DbStore } from './core/db-store.js';
import { SseHub } from './core/sse-hub.js';
import { buildHarnessCatalog } from './core/harnesses/catalog.js';
import { DEFAULT_HARNESS_ID } from './core/harnesses/base.js';
import { buildQuotaStatus } from './core/quota.js';
import {
  SESSION_COOKIE_NAME,
  hashPassword,
  verifySessionToken,
  parseCookies,
  isRequestHttps,
  getClientIp,
  createLoginRateLimiter,
  createStepUpRateLimiter,
  createRevokedNonceStore,
  generateSessionSecret,
} from './core/auth.js';
import { createTerminalTicketStore } from './core/terminal-tickets.js';
import { createTerminalRelay } from './core/terminal-relay.js';
import {
  buildSecurityHeaders,
  validateWebSocketOrigin,
  validateRestCsrfOrigin,
  checkTerminalReadiness,
  requireOperatorSession,
} from './core/security.js';
import {
  resolveSecurityProfile,
  validateHardenedStartupConfig,
  isFeatureEnabled,
  sendFeatureDisabled,
  emitSecurityAuditEvent,
} from './core/hardening.js';
import { createAuthSecurityHandlers } from './routes/auth-security.js';
import { createPairingHandlers } from './routes/pairing.js';
import { createRepoDiscoveryHandlers } from './routes/repos.js';
import { createAgentBusHandlers } from './routes/agent-bus.js';
import { createBoardHandlers } from './routes/board.js';
import { createProposalHandlers } from './routes/proposals.js';
import { createRunnerApiHandlers } from './routes/runner-api.js';
import { createQaHandlers } from './routes/qa.js';
import { createWorktreeHandlers } from './routes/worktrees.js';
import { createKnowledgeHandlers } from './routes/knowledge.js';
import { computeDiscoveredReposCatalog } from './core/repo-discovery.js';
import {
  reconcileStaleRunnerSessions,
  resolveStaleRunnerThresholdMs,
} from './core/session-watchdog.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
};

function sendJson(res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers?.['content-length'] || 0);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      const err = new Error('Request body too large');
      err.status = 413;
      req.resume();
      reject(err);
      return;
    }
    const chunks = [];
    let total = 0;
    let exceeded = false;
    req.on('data', (chunk) => {
      if (exceeded) return;
      total += chunk.length;
      if (total > maxBytes) {
        exceeded = true;
        chunks.length = 0;
        const err = new Error('Request body too large');
        err.status = 413;
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (exceeded) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON request body'));
      }
    });
    req.on('error', (err) => {
      if (!exceeded) reject(err);
    });
  });
}

function serveStatic(res, reqPath) {
  const safePath = reqPath === '/' ? '/index.html' : reqPath;
  const fullPath = path.resolve(PUBLIC_DIR, '.' + safePath);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    const indexFallback = path.join(PUBLIC_DIR, 'index.html');
    if (fs.existsSync(indexFallback)) {
      res.writeHead(200, { 'Content-Type': MIME_TYPES['.html'] });
      fs.createReadStream(indexFallback).pipe(res);
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
    return;
  }

  const ext = path.extname(fullPath);
  res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
  fs.createReadStream(fullPath).pipe(res);
}

function verifyBearerToken(req, expectedToken) {
  if (!expectedToken) return false;
  const authHeader = String(req.headers?.authorization || '');
  if (!authHeader.startsWith('Bearer ')) return false;
  const provided = authHeader.slice(7).trim();
  if (!provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function buildAgentPrompt(config) {
  const cliPath = path.join(TOOL_ROOT, 'bin/handoff.js');
  const cliRef = /\s/.test(cliPath) ? `"${cliPath}"` : cliPath;
  const serverUrl = config.serverUrl || 'https://your-handoff-url';
  return `---
name: handoff
description: >-
  Use this skill to read, log, or update bugs, feature requests, and project tasks
  in the user's PostgreSQL-backed Handoff v2 workbench (${serverUrl}). Activate when the user
  asks to check open issues/tasks/backlog, report a bug or feature idea, post progress to
  item chat, or propose plans, status updates, and completion notes for review.
---

# Handoff v2 Agent Skill

Handoff v2 stores projects, items, chat threads, sub-agent runs, and proposals in PostgreSQL behind the Handoff server API.

## CLI Command
\`\`\`bash
node ${cliRef} <command> [options]
\`\`\`
Requires \`HANDOFF_SERVER_URL\` and \`HANDOFF_RUNNER_TOKEN\` in the environment (or \`.handoff-config.json\`).

## Standard Workflow
1. **List projects & open items:**
   - \`node ${cliRef} projects --json\`
   - \`node ${cliRef} list --project <slug> --json\`
   - \`node ${cliRef} show <ITEM-ID>\`
2. **Propose a new bug or feature for user review:**
   \`node ${cliRef} propose-create --project <slug> --type bug --title '...' --priority medium --status todo --labels area,tag --body '...' --author agent:agy\`
3. **Propose an update / completion summary (appears inline in the item chat & Proposals tab):**
   \`node ${cliRef} propose-update <ITEM-ID> --status done --branch <git-branch> --append-note 'Fixed in commit <sha>. Verified with <tests>.' --author agent:agy\`
4. **When blocked / needing mid-run approval:**
   \`node ${cliRef} propose-update <ITEM-ID> --mode approval --status in_progress --append-note 'NEEDS APPROVAL: <exact question & options>' --author agent:agy\`
5. **Start & map a brand-new project on the VPS (creates dir sibling to handoff, uses \`gh\` CLI to create/clone repo, registers in Handoff, and hot-maps for the runner):**
   - Create new project with private GitHub repo: \`node ${cliRef} init-project --name 'My App' --description 'Short summary' --private --json\`
   - Clone an existing GitHub repo: \`node ${cliRef} init-project --name 'My App' --repo owner/my-app --json\`
   - Local git repo only: \`node ${cliRef} init-project --name 'My App' --local-only --json\`
   - Queue provisioning on remote VPS runner: \`node ${cliRef} init-project --name 'My App' --private --remote --json\``;
}

export function createAppServer({
  customConfig = null,
  store = null,
  pool = null,
  sseHub = null,
  terminalTickets = null,
  loginLimiter: customLoginLimiter = null,
  stepUpLimiter: customStepUpLimiter = null,
  pairingLimiter: customPairingLimiter = null,
  nodeEnv = undefined,
  agentBusEnv = undefined,
  nowFn = () => Date.now(),
  onTerminalUpgrade = null,
  terminalRelayOptions = {},
  runnerLivenessIntervalMs = 30_000,
  staleRunnerSeconds = undefined,
  auditLogger = console.log,
} = {}) {
  const loginLimiter = customLoginLimiter || createLoginRateLimiter({ nowFn });
  const stepUpLimiter = customStepUpLimiter || createStepUpRateLimiter({ nowFn });
  const pairingLimiter =
    customPairingLimiter ||
    createLoginRateLimiter({ maxAttempts: 10, windowMs: 15 * 60 * 1000, nowFn });
  const tickets = terminalTickets || createTerminalTicketStore({ nowFn });
  const revokedNonces = createRevokedNonceStore({ nowFn });
  const ephemeralSecret = generateSessionSecret();
  const hub = sseHub || new SseHub();
  const terminalRelay = createTerminalRelay({
    store,
    hub,
    nowFn,
    ...terminalRelayOptions,
  });
  const authSecurity = createAuthSecurityHandlers({
    store,
    loginLimiter,
    stepUpLimiter,
    terminalTickets: tickets,
    revokedNonces,
    sendJson,
    readJsonBody,
    nodeEnv,
    nowFn,
    auditLogger,
  });
  const pairingHandlers = createPairingHandlers({
    store,
    hub,
    pairingLimiter,
    sendJson,
    readJsonBody,
    nowFn,
    auditLogger,
  });
  const repoHandlers = createRepoDiscoveryHandlers({
    store,
    hub,
    sendJson,
    readJsonBody,
    auditLogger,
    nowFn,
  });

  // In-memory wakeups for long-polling ACP permission decisions
  const permissionWaitersByProposal = new Map(); // proposalId -> Set<() => void>
  const permissionWaitersBySession = new Map(); // sessionId -> Set<() => void>
  // In-memory wakeups for long-polling Inter-Agent Bus ephemeral ask completion
  const sessionWaitersBySession = new Map(); // sessionId -> Set<() => void>

  const notifySessionWaiters = (sessionId) => {
    if (sessionId && sessionWaitersBySession.has(sessionId)) {
      for (const wake of sessionWaitersBySession.get(sessionId)) wake();
      sessionWaitersBySession.delete(sessionId);
    }
  };

  const createSessionWaiter = (sessionId, waitMs, req) => {
    const clampedMs = Math.max(0, Math.min(Number(waitMs || 0), 25000));
    let done = false;
    let woken = false;
    let resolvePromise = null;
    let timer = null;

    const wake = () => {
      woken = true;
      cleanup();
    };

    const cleanup = () => {
      if (done) return;
      done = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (sessionId && sessionWaitersBySession.has(sessionId)) {
        const set = sessionWaitersBySession.get(sessionId);
        set.delete(wake);
        if (set.size === 0) sessionWaitersBySession.delete(sessionId);
      }
      req?.off?.('close', wake);
      if (resolvePromise) {
        const fn = resolvePromise;
        resolvePromise = null;
        fn();
      }
    };

    if (clampedMs > 0 && sessionId) {
      if (!sessionWaitersBySession.has(sessionId)) {
        sessionWaitersBySession.set(sessionId, new Set());
      }
      sessionWaitersBySession.get(sessionId).add(wake);
      req?.once?.('close', wake);
    }

    return {
      wait: () => {
        if (clampedMs <= 0 || done || woken) {
          cleanup();
          return Promise.resolve();
        }
        return new Promise((resolve) => {
          resolvePromise = resolve;
          timer = setTimeout(cleanup, clampedMs);
          if (timer.unref) timer.unref();
        });
      },
      cancel: cleanup,
    };
  };

  const agentBusHandlers = createAgentBusHandlers({
    store,
    hub,
    sendJson,
    readJsonBody,
    createSessionWaiter,
    env: agentBusEnv || process.env,
  });

  const notifyPermissionWaiters = (proposalId, sessionId) => {
    if (proposalId && permissionWaitersByProposal.has(proposalId)) {
      for (const wake of permissionWaitersByProposal.get(proposalId)) wake();
      permissionWaitersByProposal.delete(proposalId);
    }
    if (sessionId && permissionWaitersBySession.has(sessionId)) {
      for (const wake of permissionWaitersBySession.get(sessionId)) wake();
      permissionWaitersBySession.delete(sessionId);
    }
  };

  const createPermissionWaiter = (proposalId, sessionId, waitMs, req) => {
    const clampedMs = Math.max(0, Math.min(Number(waitMs || 0), 25000));
    let done = false;
    let woken = false;
    let resolvePromise = null;
    let timer = null;

    const wake = () => {
      woken = true;
      cleanup();
    };

    const cleanup = () => {
      if (done) return;
      done = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (proposalId && permissionWaitersByProposal.has(proposalId)) {
        const set = permissionWaitersByProposal.get(proposalId);
        set.delete(wake);
        if (set.size === 0) permissionWaitersByProposal.delete(proposalId);
      }
      if (sessionId && permissionWaitersBySession.has(sessionId)) {
        const set = permissionWaitersBySession.get(sessionId);
        set.delete(wake);
        if (set.size === 0) permissionWaitersBySession.delete(sessionId);
      }
      req?.off?.('close', wake);
      if (resolvePromise) {
        const fn = resolvePromise;
        resolvePromise = null;
        fn();
      }
    };

    if (clampedMs > 0) {
      if (proposalId) {
        if (!permissionWaitersByProposal.has(proposalId)) {
          permissionWaitersByProposal.set(proposalId, new Set());
        }
        permissionWaitersByProposal.get(proposalId).add(wake);
      }
      if (sessionId) {
        if (!permissionWaitersBySession.has(sessionId)) {
          permissionWaitersBySession.set(sessionId, new Set());
        }
        permissionWaitersBySession.get(sessionId).add(wake);
      }
      req?.once?.('close', wake);
    }

    return {
      wait: () => {
        if (clampedMs <= 0 || done || woken) {
          cleanup();
          return Promise.resolve();
        }
        return new Promise((resolve) => {
          resolvePromise = resolve;
          timer = setTimeout(cleanup, clampedMs);
          if (timer.unref) timer.unref();
        });
      },
      cancel: cleanup,
    };
  };

  // Cache hashed password derived from plaintext HANDOFF_AUTH_PASSWORD so login checks stay fast & timing-safe
  const plainHashCache = new Map();
  // Track last observed bootId per runner so restarted runners automatically reconcile orphaned sessions
  const runnerBootIds = new Map();

  const resolveConfig = () => {
    const base = loadConfig();
    if (!customConfig) return base;
    const rawProfile =
      customConfig.profile !== undefined ? customConfig.profile : base.profile;
    const rawFeatures =
      customConfig.features !== undefined
        ? customConfig.features
        : customConfig.profile !== undefined
          ? undefined
          : base.features;
    const rawAuditLog =
      customConfig.securityAuditLog !== undefined
        ? customConfig.securityAuditLog
        : customConfig.profile !== undefined
          ? undefined
          : base.securityAuditLog;
    const resolved = resolveSecurityProfile(
      {
        profile: rawProfile,
        features: rawFeatures,
        securityAuditLog: rawAuditLog,
      },
      process.env
    );
    const isHardened = resolved.profile === 'hardened';
    const mergedAuth = {
      ...(base.auth || {}),
      ...(isHardened
        ? {
            sessionTtlHours:
              process.env.HANDOFF_SESSION_TTL_HOURS !== undefined
                ? base.auth?.sessionTtlHours
                : 12,
            cookieSameSite:
              process.env.HANDOFF_COOKIE_SAMESITE !== undefined
                ? base.auth?.cookieSameSite
                : 'Strict',
            requireCsrfHeaders:
              process.env.HANDOFF_REQUIRE_CSRF_HEADERS !== undefined
                ? base.auth?.requireCsrfHeaders
                : true,
          }
        : {}),
      ...(customConfig.auth || {}),
    };
    return {
      ...base,
      ...(isHardened
        ? {
            host: process.env.HANDOFF_HOST ? base.host : '127.0.0.1',
            trustProxy:
              process.env.HANDOFF_TRUST_PROXY !== undefined ? base.trustProxy : false,
          }
        : {}),
      ...customConfig,
      auth: mergedAuth,
      terminal: { ...(base.terminal || {}), ...(customConfig.terminal || {}) },
      runner: { ...(base.runner || {}), ...(customConfig.runner || {}) },
      profile: resolved.profile,
      features: resolved.features,
      securityAuditLog: resolved.securityAuditLog,
    };
  };

  validateHardenedStartupConfig(resolveConfig());

  const resolveEffectivePasswordHash = (cfg) => {
    if (cfg.auth?.passwordHash) return cfg.auth.passwordHash;
    const plain = cfg.auth?.password;
    if (!plain) return '';
    if (!plainHashCache.has(plain)) {
      plainHashCache.set(plain, hashPassword(plain));
    }
    return plainHashCache.get(plain);
  };

  const getAuthState = async (req, cfg) => {
    const runnerAuthorized = verifyBearerToken(req, cfg.runnerToken);
    const passwordHash = resolveEffectivePasswordHash(cfg);
    const authEnabled = Boolean(passwordHash);

    if (runnerAuthorized) {
      return {
        authEnabled,
        authenticated: true,
        isRunner: true,
        isRunnerToken: true,
        username: 'runner',
        sessionNonce: '',
        sessionExp: 0,
        secret: cfg.auth?.sessionSecret || ephemeralSecret,
        passwordHash,
      };
    }

    if (!authEnabled) {
      return {
        authEnabled: false,
        authenticated: true,
        isRunner: !cfg.runnerToken, // Open in local dev when no runner token configured
        isRunnerToken: false,
        username: cfg.auth?.username || 'admin',
        sessionNonce: '',
        sessionExp: 0,
        secret: cfg.auth?.sessionSecret || ephemeralSecret,
        passwordHash: '',
      };
    }

    const secret = cfg.auth?.sessionSecret || ephemeralSecret;
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE_NAME];
    const expectedEpoch =
      typeof store?.getAuthSessionEpoch === 'function'
        ? await store.getAuthSessionEpoch()
        : 1;
    const session = verifySessionToken(token, secret, {
      expectedEpoch,
      nowFn,
      isNonceRevoked: (nonce) => revokedNonces.isRevoked(nonce),
    });
    return {
      authEnabled: true,
      authenticated: Boolean(session),
      isRunner: false,
      isRunnerToken: false,
      username: session?.u || cfg.auth?.username || 'admin',
      sessionNonce: session?.n || '',
      sessionExp: session?.exp || 0,
      secret,
      passwordHash,
    };
  };

  const resolveQuotaContext = async (
    cfg = null,
    preloadedDashboard = null,
    preloadedSettings = null
  ) => {
    const effectiveCfg = cfg || resolveConfig();
    const [dashboard, harnessSettings, recentQuotaAlerts] = await Promise.all([
      preloadedDashboard ? Promise.resolve(preloadedDashboard) : store.getRunnerDashboard(),
      preloadedSettings
        ? Promise.resolve(preloadedSettings)
        : typeof store.getHarnessSettings === 'function'
          ? store.getHarnessSettings()
          : Promise.resolve({
              defaultHarness: effectiveCfg.runner?.harness || DEFAULT_HARNESS_ID,
              defaultModel: '',
            }),
      typeof store.listRecentQuotaAlerts === 'function'
        ? store.listRecentQuotaAlerts({ hours: 24, limit: 20 })
        : Promise.resolve([]),
    ]);
    const defaultHarness =
      harnessSettings.defaultHarness || effectiveCfg.runner?.harness || DEFAULT_HARNESS_ID;
    const harnesses = buildHarnessCatalog(dashboard?.runners || [], { defaultHarness });
    const quota = buildQuotaStatus({
      runners: dashboard?.runners || [],
      harnessesCatalog: harnesses,
      recentQuotaAlerts,
      defaultHarness,
    });
    return { dashboard, harnessSettings, harnesses, quota };
  };

  const boardHandlers = createBoardHandlers({
    store,
    hub,
    sendJson,
    readJsonBody,
    resolveConfig,
    getAuthState,
    notifyPermissionWaiters,
    notifySessionWaiters,
    terminalRelay,
    computeDiscoveredReposCatalog,
    resolveQuotaContext,
    auditLogger,
    nowFn,
  });
  const proposalHandlers = createProposalHandlers({
    store,
    hub,
    sendJson,
    readJsonBody,
    resolveConfig,
    getAuthState,
    notifyPermissionWaiters,
  });
  const runnerApiHandlers = createRunnerApiHandlers({
    store,
    hub,
    sendJson,
    readJsonBody,
    resolveConfig,
    getAuthState,
    notifyPermissionWaiters,
    createPermissionWaiter,
    notifySessionWaiters,
    runnerBootIds,
    terminalRelay,
    computeDiscoveredReposCatalog,
    resolveQuotaContext,
    auditLogger,
    nowFn,
  });
  const qaHandlers = createQaHandlers({
    store,
    hub,
    sendJson,
    readJsonBody,
    resolveConfig,
    getAuthState,
    auditLogger,
    nowFn,
  });
  const worktreeHandlers = createWorktreeHandlers({
    store,
    hub,
    sendJson,
    readJsonBody,
    resolveConfig,
    getAuthState,
  });
  const knowledgeHandlers = createKnowledgeHandlers({
    store,
    hub,
    sendJson,
    readJsonBody,
    resolveConfig,
    getAuthState,
    auditLogger,
    nowFn,
  });

  const server = http.createServer(async (req, res) => {
    try {
      const cfg = resolveConfig();
      const secHeaders = buildSecurityHeaders({
        isHttps: isRequestHttps(req, { trustProxy: cfg.trustProxy }),
      });
      for (const [headerName, headerValue] of Object.entries(secHeaders)) {
        res.setHeader(headerName, headerValue);
      }

      const urlObj = new URL(req.url || '/', 'http://localhost');
      let pathname;
      try {
        pathname = decodeURIComponent(urlObj.pathname);
      } catch {
        return sendJson(res, 400, { error: 'Malformed URL encoding.' });
      }
      const method = req.method || 'GET';

      if (pathname.startsWith('/api/')) {
        const authState = await getAuthState(req, cfg);

        // Health endpoint (used by Docker / Coolify healthchecks)
        if (method === 'GET' && pathname === '/api/health') {
          let dbOk = true;
          if (pool) {
            try {
              await pool.query('SELECT 1');
            } catch {
              dbOk = false;
            }
          }
          const healthPayload = {
            ok: dbOk,
            mode: 'db',
            version: '2.0.0',
            authEnabled: authState.authEnabled,
            authenticated: authState.authenticated,
          };
          if (authState.authenticated && authState.authEnabled) {
            healthPayload.username = authState.username || cfg.auth?.username || 'admin';
          }
          return sendJson(res, dbOk ? 200 : 503, healthPayload);
        }

        // REST CSRF / Origin validation on cookie-authenticated mutations & login
        const isMutatingMethod =
          method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
        if (isMutatingMethod) {
          const cookies = parseCookies(req.headers?.cookie);
          const hasSessionCookie = Boolean(cookies[SESSION_COOKIE_NAME]);
          const shouldCheckCsrf = pathname === '/api/auth/login' || hasSessionCookie;
          if (shouldCheckCsrf) {
            const csrfCheck = validateRestCsrfOrigin(req, {
              allowedOrigins: cfg.auth?.allowedOrigins || [],
              trustProxy: cfg.trustProxy,
              requireCsrfHeaders: Boolean(cfg.auth?.requireCsrfHeaders),
            });
            if (!csrfCheck.ok) {
              emitSecurityAuditEvent(
                'csrf_rejected',
                {
                  method,
                  path: pathname,
                  reason: csrfCheck.reason || 'csrf_rejected',
                  ip: getClientIp(req, { trustProxy: cfg.trustProxy }),
                },
                { cfg, logger: auditLogger, nowFn }
              );
              return sendJson(res, csrfCheck.status || 403, {
                error: csrfCheck.error,
                code: csrfCheck.code || 'CSRF_ORIGIN_REJECTED',
              });
            }
          }
        }

        if (await authSecurity.handlePublicAuthRoutes(req, res, { method, pathname, cfg, authState })) {
          return;
        }
        if (await pairingHandlers.handlePublicPairingRoutes(req, res, { method, pathname, cfg, authState })) {
          return;
        }

        // Runner endpoints strictly check runner token when configured
        if (pathname.startsWith('/api/runner/')) {
          if (cfg.runnerToken && !authState.isRunner) {
            emitSecurityAuditEvent(
              'auth_denied',
              {
                method,
                path: pathname,
                reason: 'invalid_runner_token',
                ip: getClientIp(req, { trustProxy: cfg.trustProxy }),
              },
              { cfg, logger: auditLogger, nowFn }
            );
            return sendJson(res, 401, { error: 'Valid runner Bearer token required.' });
          }
        } else if (authState.authEnabled && !authState.authenticated) {
          emitSecurityAuditEvent(
            'auth_denied',
            {
              method,
              path: pathname,
              reason: 'auth_required',
              ip: getClientIp(req, { trustProxy: cfg.trustProxy }),
            },
            { cfg, logger: auditLogger, nowFn }
          );
          return sendJson(res, 401, {
            error: 'Authentication required.',
            code: 'AUTH_REQUIRED',
          });
        }

        if (!store) {
          return sendJson(res, 503, { error: 'Database store is not initialized.' });
        }

        try {
        if (
          await authSecurity.handleProtectedAuthRoutes(req, res, { method, pathname, cfg, authState })
        ) {
          return;
        }
        if (
          await pairingHandlers.handleProtectedPairingRoutes(req, res, { method, pathname, cfg, authState })
        ) {
          return;
        }
        if (await repoHandlers.handleRepoRoutes(req, res, { method, pathname, cfg, authState })) {
          return;
        }
        if (
          await agentBusHandlers.handleAgentBusRoutes(req, res, {
            method,
            pathname,
            urlObj,
            cfg,
            authState,
          })
        ) {
          return;
        }

        // ---- Global SSE Stream ----
        if (method === 'GET' && pathname === '/api/events') {
          hub.subscribeGlobal(req, res);
          return;
        }

        if (
          await boardHandlers.handleBoardRoutes(req, res, {
            method,
            pathname,
            urlObj,
            cfg,
            authState,
          })
        ) {
          return;
        }
        if (
          await proposalHandlers.handleProposalRoutes(req, res, {
            method,
            pathname,
            urlObj,
            cfg,
            authState,
          })
        ) {
          return;
        }
        if (
          await qaHandlers.handleQaRoutes(req, res, {
            method,
            pathname,
            urlObj,
            cfg,
            authState,
          })
        ) {
          return;
        }
        if (
          await worktreeHandlers.handleWorktreeRoutes(req, res, {
            method,
            pathname,
            urlObj,
            cfg,
            authState,
          })
        ) {
          return;
        }
        if (
          await knowledgeHandlers.handleKnowledgeRoutes(req, res, {
            method,
            pathname,
            urlObj,
            cfg,
            authState,
          })
        ) {
          return;
        }

        // ---- Web Terminal Status & Audit Log ----
        if (method === 'GET' && pathname === '/api/terminal/status') {
          if (!isFeatureEnabled(cfg, 'terminal')) {
            return sendFeatureDisabled(res, sendJson, 'terminal', {
              cfg,
              req,
              authState,
              pathname,
              ip: getClientIp(req, { trustProxy: cfg.trustProxy }),
              logger: auditLogger,
              nowFn,
              message: 'Web Terminal is disabled by server security profile.',
            });
          }
          if (
            !requireOperatorSession(authState, res, {
              sendJson,
              message: 'Runner bearer tokens cannot inspect Web Terminal status.',
            })
          ) {
            return;
          }
          const effectiveNodeEnv = nodeEnv !== undefined ? nodeEnv : process.env.NODE_ENV;
          const totpRec =
            typeof store.getAuthTotpRecord === 'function'
              ? await store.getAuthTotpRecord(authState.username)
              : null;
          const readiness = checkTerminalReadiness(req, cfg, authState, {
            nodeEnv: effectiveNodeEnv,
            totpEnabled: Boolean(totpRec?.enabled),
            trustProxy: cfg.trustProxy,
          });
          const dashboard = await store.getRunnerDashboard();
          const runners = (dashboard?.runners || []).map((r) => {
            const liveTerm = terminalRelay.getRunnerTerminalStatus(r.id);
            return {
              id: r.id,
              name: r.name,
              hostname: r.hostname,
              is_online: r.is_online,
              terminalEnabled: Boolean(r.capabilities?.terminalEnabled || liveTerm.terminalEnabled),
              terminalConnected: liveTerm.connected,
              activeSessions: liveTerm.activeSessions,
              maxSessions: liveTerm.maxSessions,
              projects: r.capabilities?.projects || [],
              projectPaths: r.capabilities?.projectPaths || {},
              projectsDir: r.capabilities?.projectsDir || '',
              terminalBlockedReason: r.capabilities?.terminalBlockedReason || '',
            };
          });
          return sendJson(res, 200, {
            readiness,
            relay: terminalRelay.getStats(),
            runners,
            activeAgentSessions: dashboard?.active || [],
          });
        }

        if (method === 'GET' && pathname === '/api/terminal/sessions') {
          if (!isFeatureEnabled(cfg, 'terminal')) {
            return sendFeatureDisabled(res, sendJson, 'terminal', {
              cfg,
              req,
              authState,
              pathname,
              ip: getClientIp(req, { trustProxy: cfg.trustProxy }),
              logger: auditLogger,
              nowFn,
              message: 'Web Terminal is disabled by server security profile.',
            });
          }
          if (
            !requireOperatorSession(authState, res, {
              sendJson,
              message: 'Runner bearer tokens cannot list Web Terminal sessions.',
            })
          ) {
            return;
          }
          const limit = Number(urlObj.searchParams.get('limit') || 50);
          const runnerId = urlObj.searchParams.get('runnerId') || '';
          const status = urlObj.searchParams.get('status') || '';
          const sessions =
            typeof store.listTerminalSessions === 'function'
              ? await store.listTerminalSessions({ limit, runnerId, status })
              : [];
          return sendJson(res, 200, {
            sessions,
            activeCount: sessions.filter((s) => s.status === 'active').length,
          });
        }

        if (
          await runnerApiHandlers.handleRunnerApiRoutes(req, res, {
            method,
            pathname,
            urlObj,
            cfg,
            authState,
          })
        ) {
          return;
        }

        // ---- Config & Agent Prompt ----
        if (method === 'GET' && pathname === '/api/config') {
          return sendJson(res, 200, { config: sanitizeConfigForClient(cfg) });
        }
        if (method === 'GET' && pathname === '/api/agent-prompt') {
          return sendJson(res, 200, { prompt: buildAgentPrompt(cfg) });
        }

        return sendJson(res, 404, { error: 'API route not found' });
      } catch (err) {
        if (!res.headersSent) {
          const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 400;
          return sendJson(res, status, {
            error: err.message || 'Unexpected error',
            ...(err.code ? { code: err.code } : {}),
            ...(err.note_path !== undefined ? { note_path: err.note_path } : {}),
            ...(err.expected_rev_sha !== undefined ? { expected_rev_sha: err.expected_rev_sha } : {}),
            ...(err.current_rev_sha !== undefined ? { current_rev_sha: err.current_rev_sha } : {}),
          });
        }
        return;
      }
    }

    if (method === 'GET' || method === 'HEAD') {
      return serveStatic(res, pathname);
    }

    res.writeHead(405);
    res.end('Method Not Allowed');
    } catch (err) {
      if (!res.headersSent) {
        const status = err?.status && err.status >= 400 && err.status < 600 ? err.status : 500;
        sendJson(res, status, { error: err?.message || 'Internal server error' });
      }
    }
  });

  const rejectUpgrade = (socket, statusCode, statusText, bodyText) => {
    try {
      socket.end(
        `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
          `Connection: close\r\n` +
          `Content-Type: text/plain; charset=utf-8\r\n` +
          `X-Content-Type-Options: nosniff\r\n` +
          `\r\n` +
          `${bodyText}`
      );
      const t = setTimeout(() => socket.destroy(), 250);
      if (t.unref) t.unref();
    } catch {
      socket.destroy();
    }
  };

  server.on('upgrade', async (req, socket, head) => {
    try {
      const cfg = resolveConfig();

      let urlObj;
      let pathname;
      try {
        urlObj = new URL(req.url, 'http://localhost');
        pathname = decodeURIComponent(urlObj.pathname);
      } catch {
        return rejectUpgrade(socket, 400, 'Bad Request', 'Malformed request URL.');
      }

      // ---- Outbound-only Host Runner PTY Tunnel (non-browser, Bearer token auth) ----
      if (pathname === '/api/runner/terminal/ws') {
        if (!isFeatureEnabled(cfg, 'terminal')) {
          emitSecurityAuditEvent(
            'feature_disabled',
            {
              feature: 'terminal',
              transport: 'ws',
              path: pathname,
              ip: getClientIp(req, { trustProxy: cfg.trustProxy }),
            },
            { cfg, logger: auditLogger, nowFn }
          );
          return rejectUpgrade(
            socket,
            403,
            'Forbidden',
            'FEATURE_DISABLED: Web Terminal is disabled by server security profile.'
          );
        }
        const authState = await getAuthState(req, cfg);
        if (cfg.runnerToken) {
          if (!verifyBearerToken(req, cfg.runnerToken)) {
            return rejectUpgrade(socket, 401, 'Unauthorized', 'Valid runner Bearer token required.');
          }
        } else if (authState.authEnabled) {
          return rejectUpgrade(
            socket,
            403,
            'Forbidden',
            'HANDOFF_RUNNER_TOKEN must be configured for Web Terminal runner tunnel.'
          );
        }

        const runnerId = String(urlObj.searchParams.get('runnerId') || '').trim();
        if (!runnerId) {
          return rejectUpgrade(socket, 400, 'Bad Request', 'runnerId query parameter is required.');
        }

        terminalRelay.handleRunnerUpgrade(req, socket, head, { runnerId });
        return;
      }

      if (pathname === '/api/terminal/ws' && !isFeatureEnabled(cfg, 'terminal')) {
        emitSecurityAuditEvent(
          'feature_disabled',
          {
            feature: 'terminal',
            transport: 'ws',
            path: pathname,
            ip: getClientIp(req, { trustProxy: cfg.trustProxy }),
          },
          { cfg, logger: auditLogger, nowFn }
        );
        return rejectUpgrade(
          socket,
          403,
          'Forbidden',
          'FEATURE_DISABLED: Web Terminal is disabled by server security profile.'
        );
      }

      // ---- Browser WebSocket Upgrade (Strict CSWSH Origin + Readiness + Single-Use Ticket) ----
      const originCheck = validateWebSocketOrigin(req, {
        allowedOrigins: cfg.auth?.allowedOrigins || [],
        trustProxy: cfg.trustProxy,
      });
      if (!originCheck.ok) {
        if (pathname === '/api/terminal/ws') {
          emitSecurityAuditEvent(
            'ws_rejected',
            {
              path: pathname,
              reason: originCheck.reason || 'origin_rejected',
              ip: getClientIp(req, { trustProxy: cfg.trustProxy }),
            },
            { cfg, logger: auditLogger, nowFn }
          );
          console.warn(
            `[terminal] Rejected WS upgrade (${originCheck.reason}): origin=${originCheck.origin || req.headers?.origin || 'none'} expected=${originCheck.expectedOrigin || 'none'} proto=${req.headers?.['x-forwarded-proto'] || 'none'}`
          );
        }
        return rejectUpgrade(socket, 403, 'Forbidden', originCheck.error);
      }

      if (pathname !== '/api/terminal/ws') {
        return rejectUpgrade(socket, 404, 'Not Found', 'WebSocket endpoint not found.');
      }

      const authState = await getAuthState(req, cfg);
      const effectiveNodeEnv = nodeEnv !== undefined ? nodeEnv : process.env.NODE_ENV;
      const readiness = checkTerminalReadiness(req, cfg, authState, {
        nodeEnv: effectiveNodeEnv,
        trustProxy: cfg.trustProxy,
      });
      if (!readiness.ready) {
        console.warn(
          `[terminal] Rejected WS upgrade (${readiness.code}): isHttps=${readiness.isHttps} proto=${req.headers?.['x-forwarded-proto'] || 'none'}`
        );
        return rejectUpgrade(socket, readiness.status || 403, 'Forbidden', readiness.reason);
      }

      // Never grant terminal WebSocket upgrade on the 14-day cookie alone — require single-use ticket
      const ticket = urlObj.searchParams.get('ticket') || '';
      const runnerId = urlObj.searchParams.get('runnerId') || '';
      const consumed = tickets.consume(ticket, { runnerId, origin: originCheck.origin });
      if (!consumed.ok) {
        console.warn(`[terminal] Rejected WS ticket (${consumed.reason}) for runner=${runnerId || 'none'}`);
        return rejectUpgrade(
          socket,
          401,
          'Unauthorized',
          `Terminal ticket rejected (${consumed.reason}).`
        );
      }

      if (typeof onTerminalUpgrade === 'function') {
        onTerminalUpgrade({ req, socket, head, ticket: consumed.ticket, origin: originCheck.origin });
        return;
      }

      terminalRelay.handleBrowserUpgrade({
        req,
        socket,
        head,
        ticket: consumed.ticket,
        origin: originCheck.origin,
        ip: getClientIp(req, { trustProxy: cfg.trustProxy }),
        urlObj,
      });
    } catch {
      rejectUpgrade(socket, 500, 'Internal Server Error', 'WebSocket upgrade error.');
    }
  });

  // Watch for runners crossing the 90s offline threshold, restart timeout, or silent death
  // so browsers update promptly and stuck parent sessions recover without a duplicate timer
  const staleRunnerThresholdMs = resolveStaleRunnerThresholdMs({ staleRunnerSeconds });
  let runnerLivenessTimer = null;
  let livenessInFlight = false;
  let lastRunnerStateSig = new Map(); // runnerId -> `${is_online}:${status}:${restartState?.status || ''}`
  if (
    store &&
    runnerLivenessIntervalMs > 0 &&
    (typeof store.listRunners === 'function' || typeof store.listStaleRunnerSessions === 'function')
  ) {
    const checkRunnerLiveness = async () => {
      if (livenessInFlight) return;
      livenessInFlight = true;
      try {
        if (typeof store.listRunners === 'function') {
          const runners = await store.listRunners();
          let changed = false;
          const nextSig = new Map();
          for (const r of runners || []) {
            const sig = `${Boolean(r.is_online)}:${r.status || ''}:${r.restartState?.status || ''}`;
            nextSig.set(r.id, sig);
            if (lastRunnerStateSig.has(r.id) && lastRunnerStateSig.get(r.id) !== sig) {
              changed = true;
            }
          }
          lastRunnerStateSig = nextSig;
          if (changed) {
            hub.emitGlobal('runner_updated', { reason: 'liveness_check' });
          }
        }
        const liveCfg = resolveConfig();
        await reconcileStaleRunnerSessions({
          store,
          hub,
          notifyPermissionWaiters,
          notifySessionWaiters,
          staleThresholdMs: staleRunnerThresholdMs,
          orphanAutoResumeEnabled: isFeatureEnabled(liveCfg, 'orphanAutoResumeReadOnly'),
          nowFn,
        });
      } catch {
        // Non-fatal background liveness & stale-runner watchdog check
      } finally {
        livenessInFlight = false;
      }
    };
    runnerLivenessTimer = setInterval(checkRunnerLiveness, Math.max(50, Number(runnerLivenessIntervalMs)));
    if (runnerLivenessTimer.unref) runnerLivenessTimer.unref();
  }

  server.terminalTickets = tickets;
  server.terminalRelay = terminalRelay;

  const originalClose = server.close.bind(server);
  server.close = (cb) => {
    if (runnerLivenessTimer) {
      clearInterval(runnerLivenessTimer);
      runnerLivenessTimer = null;
    }
    terminalRelay.closeAll();
    hub?.closeAll?.();
    const result = originalClose(cb);
    if (typeof server.closeIdleConnections === 'function') {
      server.closeIdleConnections();
    }
    return result;
  };

  server.on('close', () => {
    if (runnerLivenessTimer) {
      clearInterval(runnerLivenessTimer);
      runnerLivenessTimer = null;
    }
    for (const set of permissionWaitersByProposal.values()) {
      for (const wake of set) wake();
    }
    permissionWaitersByProposal.clear();
    for (const set of permissionWaitersBySession.values()) {
      for (const wake of set) wake();
    }
    permissionWaitersBySession.clear();
    for (const set of sessionWaitersBySession.values()) {
      for (const wake of set) wake();
    }
    sessionWaitersBySession.clear();
    terminalRelay.closeAll();
    tickets.clear();
    revokedNonces.clear();
    hub?.closeAll?.();
  });

  return server;
}

// Start server directly when executed as main entry point
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cfg = loadConfig();
  validateHardenedStartupConfig(cfg);
  const pool = createPool(cfg.databaseUrl);
  await runMigrations(pool);
  const store = new DbStore(pool);
  // Close any phantom active terminal sessions left over from a prior server instance
  if (typeof store.closeStaleTerminalSessions === 'function') {
    await store.closeStaleTerminalSessions({ closeReason: 'server_restarted' }).catch(() => {});
  }
  const server = createAppServer({ store, pool });

  server.listen(cfg.port, cfg.host, () => {
    console.log(`\n  Handoff v2 running at http://${cfg.host}:${cfg.port}`);
    console.log(`  Database: PostgreSQL connected & migrated`);
    console.log(
      `  Auth: ${cfg.auth.passwordHash || cfg.auth.password ? 'enabled' : 'disabled'} | Runner Token: ${cfg.runnerToken ? 'configured' : 'open (dev mode)'}\n`
    );
  });

  const shutdown = async () => {
    console.log('\n[server] Shutting down…');
    await Promise.race([
      new Promise((resolve) => server.close(resolve)),
      new Promise((resolve) => setTimeout(resolve, 3000)),
    ]);
    await pool.end().catch(() => {});
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

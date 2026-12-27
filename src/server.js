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
import { buildQuotaStatus, recommendFailoverHarnesses } from './core/quota.js';
import {
  SESSION_COOKIE_NAME,
  hashPassword,
  verifySessionToken,
  parseCookies,
  isRequestHttps,
  getClientIp,
  createLoginRateLimiter,
  createStepUpRateLimiter,
  generateSessionSecret,
} from './core/auth.js';
import { createTerminalTicketStore } from './core/terminal-tickets.js';
import { createTerminalRelay } from './core/terminal-relay.js';
import {
  buildSecurityHeaders,
  validateWebSocketOrigin,
  checkTerminalReadiness,
} from './core/security.js';
import { createAuthSecurityHandlers } from './routes/auth-security.js';
import { createPairingHandlers } from './routes/pairing.js';
import { createRepoDiscoveryHandlers } from './routes/repos.js';
import { createAgentBusHandlers } from './routes/agent-bus.js';
import {
  isEphemeralAskSession,
  truncateBusAnswer,
  MAX_BUS_ANSWER_CHARS,
} from './core/agent-bus.js';
import { computeDiscoveredReposCatalog } from './core/repo-discovery.js';
import {
  normalizeModelSettings,
  extractRunnerModelDefaults,
} from './core/model-policy.js';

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
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON request body'));
      }
    });
    req.on('error', reject);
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
} = {}) {
  const loginLimiter = customLoginLimiter || createLoginRateLimiter({ nowFn });
  const stepUpLimiter = customStepUpLimiter || createStepUpRateLimiter({ nowFn });
  const pairingLimiter =
    customPairingLimiter ||
    createLoginRateLimiter({ maxAttempts: 10, windowMs: 15 * 60 * 1000, nowFn });
  const tickets = terminalTickets || createTerminalTicketStore({ nowFn });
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
    sendJson,
    readJsonBody,
    nodeEnv,
    nowFn,
  });
  const pairingHandlers = createPairingHandlers({
    store,
    hub,
    pairingLimiter,
    sendJson,
    readJsonBody,
    nowFn,
  });
  const repoHandlers = createRepoDiscoveryHandlers({
    store,
    hub,
    sendJson,
    readJsonBody,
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
    if (!customConfig) return loadConfig();
    const base = loadConfig();
    return {
      ...base,
      ...customConfig,
      auth: { ...(base.auth || {}), ...(customConfig.auth || {}) },
      terminal: { ...(base.terminal || {}), ...(customConfig.terminal || {}) },
      runner: { ...(base.runner || {}), ...(customConfig.runner || {}) },
    };
  };

  const resolveEffectivePasswordHash = (cfg) => {
    if (cfg.auth?.passwordHash) return cfg.auth.passwordHash;
    const plain = cfg.auth?.password;
    if (!plain) return '';
    if (!plainHashCache.has(plain)) {
      plainHashCache.set(plain, hashPassword(plain));
    }
    return plainHashCache.get(plain);
  };

  const getAuthState = (req, cfg) => {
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
        secret: cfg.auth?.sessionSecret || ephemeralSecret,
        passwordHash: '',
      };
    }

    const secret = cfg.auth?.sessionSecret || ephemeralSecret;
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE_NAME];
    const session = verifySessionToken(token, secret);
    return {
      authEnabled: true,
      authenticated: Boolean(session),
      isRunner: false,
      isRunnerToken: false,
      username: session?.u || cfg.auth?.username || 'admin',
      sessionNonce: session?.n || '',
      secret,
      passwordHash,
    };
  };

  const server = http.createServer(async (req, res) => {
    try {
      const secHeaders = buildSecurityHeaders({ isHttps: isRequestHttps(req) });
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
        const cfg = resolveConfig();
        const authState = getAuthState(req, cfg);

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
          return sendJson(res, dbOk ? 200 : 503, {
            ok: dbOk,
            mode: 'db',
            version: '2.0.0',
            authEnabled: authState.authEnabled,
            authenticated: authState.authenticated,
            username: authState.authEnabled ? cfg.auth?.username || 'admin' : undefined,
          });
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
            return sendJson(res, 401, { error: 'Valid runner Bearer token required.' });
          }
        } else if (authState.authEnabled && !authState.authenticated) {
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

        // Lightweight runner token verification endpoint (used by `handoff doctor`)
        if (method === 'GET' && pathname === '/api/runner/ping') {
          return sendJson(res, 200, {
            ok: true,
            runnerTokenConfigured: Boolean(cfg.runnerToken),
          });
        }

        const resolveQuotaContext = async (preloadedDashboard = null, preloadedSettings = null) => {
          const [dashboard, harnessSettings, recentQuotaAlerts] = await Promise.all([
            preloadedDashboard ? Promise.resolve(preloadedDashboard) : store.getRunnerDashboard(),
            preloadedSettings
              ? Promise.resolve(preloadedSettings)
              : typeof store.getHarnessSettings === 'function'
                ? store.getHarnessSettings()
                : Promise.resolve({
                    defaultHarness: cfg.runner?.harness || DEFAULT_HARNESS_ID,
                    defaultModel: '',
                  }),
            typeof store.listRecentQuotaAlerts === 'function'
              ? store.listRecentQuotaAlerts({ hours: 24, limit: 20 })
              : Promise.resolve([]),
          ]);
          const defaultHarness =
            harnessSettings.defaultHarness || cfg.runner?.harness || DEFAULT_HARNESS_ID;
          const harnesses = buildHarnessCatalog(dashboard?.runners || [], { defaultHarness });
          const quota = buildQuotaStatus({
            runners: dashboard?.runners || [],
            harnessesCatalog: harnesses,
            recentQuotaAlerts,
            defaultHarness,
          });
          return { dashboard, harnessSettings, harnesses, quota };
        };

        // ---- Bootstrap ----
        if (method === 'GET' && pathname === '/api/bootstrap') {
          const [
            projects,
            items,
            agents,
            agentPolicy,
            harnessSettings,
            modelSettings,
            proposals,
            dashboard,
          ] = await Promise.all([
            store.getProjects(),
            store.listItems(),
            typeof store.listAgentChannels === 'function' ? store.listAgentChannels() : [],
            typeof store.getAgentPolicy === 'function'
              ? store.getAgentPolicy()
              : { defaultDispatchPolicy: 'approval', byProject: {} },
            typeof store.getHarnessSettings === 'function'
              ? store.getHarnessSettings()
              : { defaultHarness: cfg.runner?.harness || DEFAULT_HARNESS_ID, defaultModel: '' },
            typeof store.getModelSettings === 'function'
              ? store.getModelSettings()
              : normalizeModelSettings({}),
            store.listProposals({ status: 'pending' }),
            store.getRunnerDashboard(),
          ]);
          const { harnesses, quota } = await resolveQuotaContext(dashboard, harnessSettings);
          const terminalSessions =
            typeof store.listTerminalSessions === 'function'
              ? await store.listTerminalSessions({ limit: 20 })
              : [];
          const enrichedDashboard = {
            ...dashboard,
            runners: (dashboard?.runners || []).map((r) => {
              const liveTerm = terminalRelay.getRunnerTerminalStatus(r.id);
              return {
                ...r,
                capabilities: {
                  ...(r.capabilities || {}),
                  terminalConnected: liveTerm.connected,
                  terminalActiveSessions: liveTerm.activeSessions,
                  ...(liveTerm.connected ? { terminalEnabled: liveTerm.terminalEnabled } : {}),
                },
              };
            }),
            terminalRelay: terminalRelay.getStats(),
            terminalSessions,
          };
          const discoveredRepos = computeDiscoveredReposCatalog({
            runners: enrichedDashboard.runners,
            projects,
          });
          return sendJson(res, 200, {
            mode: 'db',
            config: sanitizeConfigForClient(cfg),
            projects,
            items,
            agents,
            agentPolicy,
            harnessSettings,
            modelSettings,
            harnesses,
            quota,
            proposalsCount: proposals.length,
            runners: enrichedDashboard,
            discoveredRepos,
          });
        }

        // ---- Quota & Usage Aggregation ----
        if (method === 'GET' && pathname === '/api/quota') {
          const { quota, harnessSettings } = await resolveQuotaContext();
          return sendJson(res, 200, { ...quota, harnessSettings });
        }

        if (method === 'GET' && pathname === '/api/usage/summary') {
          const rangeParam = String(urlObj.searchParams.get('range') || '').trim().toLowerCase();
          const daysParam = urlObj.searchParams.get('days');
          let days = 7;
          if (daysParam !== null && daysParam !== '') {
            days = Number(daysParam) || 7;
          } else if (rangeParam === 'today' || rangeParam === '1d') {
            days = 1;
          } else if (rangeParam === '30d' || rangeParam === 'month') {
            days = 30;
          } else if (rangeParam === '14d') {
            days = 14;
          }
          const summary =
            typeof store.getUsageSummary === 'function'
              ? await store.getUsageSummary({
                  days,
                  project: urlObj.searchParams.get('project') || '',
                  harness: urlObj.searchParams.get('harness') || '',
                  includeSubagents: urlObj.searchParams.get('includeSubagents') === 'true',
                })
              : null;
          return sendJson(res, 200, summary || {});
        }

        // ---- Harnesses & Model Catalog ----
        if (method === 'GET' && pathname === '/api/harnesses') {
          const [dashboard, harnessSettings, modelSettings] = await Promise.all([
            store.getRunnerDashboard(),
            typeof store.getHarnessSettings === 'function'
              ? store.getHarnessSettings()
              : { defaultHarness: cfg.runner?.harness || DEFAULT_HARNESS_ID, defaultModel: '' },
            typeof store.getModelSettings === 'function'
              ? store.getModelSettings()
              : normalizeModelSettings({}),
          ]);
          const catalog = buildHarnessCatalog(dashboard?.runners || [], {
            defaultHarness: harnessSettings.defaultHarness || cfg.runner?.harness || DEFAULT_HARNESS_ID,
          });
          return sendJson(res, 200, { ...catalog, harnessSettings, modelSettings });
        }

        // ---- Model Policy Settings ----
        if (pathname === '/api/settings/models') {
          if (method === 'GET') {
            const [modelSettings, harnessSettings, dashboard] = await Promise.all([
              typeof store.getModelSettings === 'function'
                ? store.getModelSettings()
                : normalizeModelSettings({}),
              typeof store.getHarnessSettings === 'function'
                ? store.getHarnessSettings()
                : { defaultHarness: cfg.runner?.harness || DEFAULT_HARNESS_ID, defaultModel: '' },
              store.getRunnerDashboard(),
            ]);
            const defaultHarness =
              harnessSettings.defaultHarness || cfg.runner?.harness || DEFAULT_HARNESS_ID;
            const harnesses = buildHarnessCatalog(dashboard?.runners || [], { defaultHarness });
            return sendJson(res, 200, {
              modelSettings,
              defaultHarness,
              runnerDefaults: extractRunnerModelDefaults(harnesses),
              harnesses,
            });
          }
          if (method === 'PUT' || method === 'PATCH') {
            const body = await readJsonBody(req);
            const modelSettings = await store.updateModelSettings(body);
            hub.emitGlobal('settings_updated', { modelSettings });
            return sendJson(res, 200, { modelSettings });
          }
        }

        // ---- Harness Settings ----
        if (pathname === '/api/settings/harness') {
          if (method === 'GET') {
            const harnessSettings =
              typeof store.getHarnessSettings === 'function'
                ? await store.getHarnessSettings()
                : { defaultHarness: cfg.runner?.harness || DEFAULT_HARNESS_ID, defaultModel: '' };
            return sendJson(res, 200, { harnessSettings });
          }
          if (method === 'PUT' || method === 'PATCH') {
            const body = await readJsonBody(req);
            const harnessSettings = await store.updateHarnessSettings({
              defaultHarness: body.defaultHarness ?? body.default_harness,
              defaultModel: body.defaultModel ?? body.default_model,
              orchestration: body.orchestration,
              project: body.project,
              harness: body.harness,
              model: body.model,
            });
            hub.emitGlobal('settings_updated', { harnessSettings });
            if (body.project) {
              const project = await store.getProject(body.project);
              if (project) hub.emitGlobal('projects_updated', { project });
            }
            return sendJson(res, 200, { harnessSettings });
          }
        }

        // ---- Agent Policy Settings ----
        if (pathname === '/api/settings/agent-policy') {
          if (method === 'GET') {
            const agentPolicy = await store.getAgentPolicy();
            return sendJson(res, 200, { agentPolicy });
          }
          if (method === 'PUT' || method === 'PATCH') {
            const body = await readJsonBody(req);
            const agentPolicy = await store.updateAgentPolicy({
              defaultDispatchPolicy: body.defaultDispatchPolicy,
              project: body.project,
              dispatchPolicy: body.dispatchPolicy,
            });
            hub.emitGlobal('settings_updated', { agentPolicy });
            return sendJson(res, 200, { agentPolicy });
          }
        }

        // ---- Projects ----
        if (method === 'GET' && pathname === '/api/projects') {
          return sendJson(res, 200, { projects: await store.getProjects() });
        }
        if (method === 'POST' && pathname === '/api/projects') {
          const body = await readJsonBody(req);
          let project = await store.createProject(body);
          let provision = null;
          if (body.provision && typeof store.createProjectProvision === 'function') {
            const provOpts = typeof body.provision === 'object' ? body.provision : {};
            const pRes = await store.createProjectProvision({
              projectSlug: project.slug,
              targetRunnerId: provOpts.targetRunnerId ?? body.targetRunnerId ?? '',
              action: provOpts.action ?? body.provisionAction ?? '',
              githubVisibility:
                provOpts.githubVisibility ??
                provOpts.github_visibility ??
                body.githubVisibility ??
                body.github_visibility ??
                'none',
              repoUrl: provOpts.repoUrl ?? body.repo ?? '',
              localPath: provOpts.localPath ?? body.localPath ?? '',
              defaultBranch: provOpts.defaultBranch ?? body.default_branch ?? project.default_branch,
              options: {
                githubOwner: provOpts.githubOwner || body.githubOwner || '',
                initReadme: provOpts.initReadme !== false,
                skipGit: Boolean(provOpts.skipGit),
              },
              requestedBy: authState.username || 'user',
            });
            provision = pRes.provision;
            project = pRes.project || project;
            hub.emitGlobal('runner_updated', { provisionId: provision.id, project: project.slug });
          }
          hub.emitGlobal('projects_updated', { project, provision });
          return sendJson(res, 201, provision ? { project, provision } : { project });
        }

        const projectProvisionMatch = pathname.match(/^\/api\/projects\/([^/]+)\/provision$/);
        if (projectProvisionMatch && method === 'POST') {
          const slug = decodeURIComponent(projectProvisionMatch[1]);
          const body = await readJsonBody(req);
          const result = await store.createProjectProvision({
            projectSlug: slug,
            targetRunnerId: body.targetRunnerId ?? body.target_runner_id ?? '',
            action: body.action || '',
            githubVisibility: body.githubVisibility ?? body.github_visibility ?? 'none',
            repoUrl: body.repoUrl ?? body.repo ?? '',
            localPath: body.localPath ?? body.local_path ?? '',
            defaultBranch: body.defaultBranch ?? body.default_branch ?? '',
            options: {
              githubOwner: body.githubOwner || '',
              initReadme: body.initReadme !== false,
              skipGit: Boolean(body.skipGit),
            },
            requestedBy: authState.username || 'user',
          });
          hub.emitGlobal('projects_updated', {
            project: result.project,
            provision: result.provision,
          });
          hub.emitGlobal('runner_updated', {
            provisionId: result.provision.id,
            project: result.project.slug,
          });
          return sendJson(res, result.reused ? 200 : 201, result);
        }

        const projectProvisionsListMatch = pathname.match(/^\/api\/projects\/([^/]+)\/provisions$/);
        if (projectProvisionsListMatch && method === 'GET') {
          const slug = decodeURIComponent(projectProvisionsListMatch[1]);
          const provisions = await store.listProjectProvisions({ projectSlug: slug, limit: 20 });
          return sendJson(res, 200, { provisions });
        }

        const projectAgentMatch = pathname.match(/^\/api\/projects\/([^/]+)\/agent$/);
        if (projectAgentMatch && method === 'GET') {
          const rawSlug = decodeURIComponent(projectAgentMatch[1]);
          const slug = rawSlug === 'workspace' || rawSlug === 'all' ? 'general' : rawSlug;
          const item = await store.ensureProjectAgent(slug);
          if (!item) return sendJson(res, 404, { error: `Project "${slug}" not found.` });
          const limitParam = urlObj.searchParams.get('limit');
          const msgLimit = limitParam
            ? Math.min(1000, Math.max(1, Number(limitParam) || 300))
            : 300;
          const [messages, sessions, proposals, dispatchPolicy] = await Promise.all([
            store.listMessages(item.id, { limit: msgLimit }),
            store.listSessions({ itemId: item.id, limit: 100 }),
            store.listProposals({ status: 'all', itemId: item.id }),
            typeof store.getEffectiveDispatchPolicy === 'function'
              ? store.getEffectiveDispatchPolicy(slug)
              : 'approval',
          ]);
          const totalMessages = Math.max(Number(item.messages_count || 0), messages.length);
          const hasMoreMessages = totalMessages > messages.length;
          return sendJson(res, 200, {
            item,
            messages,
            sessions,
            proposals,
            dispatchPolicy,
            hasMoreMessages,
            totalMessages,
          });
        }

        const projectMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
        if (projectMatch) {
          const slug = projectMatch[1];
          if (method === 'PATCH') {
            const body = await readJsonBody(req);
            const project = await store.updateProject(slug, body);
            hub.emitGlobal('projects_updated', { project });
            return sendJson(res, 200, { project });
          }
          if (method === 'DELETE') {
            const result = await store.deleteProject(slug);
            hub.emitGlobal('projects_updated', result);
            return sendJson(res, 200, result);
          }
        }

        // ---- Items ----
        if (method === 'GET' && pathname === '/api/items') {
          const filters = {
            project: urlObj.searchParams.get('project') || undefined,
            type: urlObj.searchParams.get('type') || undefined,
            status: urlObj.searchParams.get('status') || undefined,
            priority: urlObj.searchParams.get('priority') || undefined,
            q: urlObj.searchParams.get('q') || undefined,
            includeAgents: urlObj.searchParams.get('includeAgents') === 'true',
          };
          return sendJson(res, 200, { items: await store.listItems(filters) });
        }
        if (method === 'POST' && pathname === '/api/items') {
          const body = await readJsonBody(req);
          const item = await store.createItem(body);
          hub.emitGlobal('item_updated', { item });
          return sendJson(res, 201, { item });
        }

        // ---- Item Chat & Live Stream ----
        const itemStreamMatch = pathname.match(/^\/api\/items\/([^/]+)\/stream$/);
        if (itemStreamMatch && method === 'GET') {
          const itemId = itemStreamMatch[1];
          const item = await store.getItem(itemId);
          if (!item) return sendJson(res, 404, { error: `Item "${itemId}" not found.` });
          hub.subscribeItem(item.id, req, res);
          return;
        }

        const itemChatMatch = pathname.match(/^\/api\/items\/([^/]+)\/chat$/);
        if (itemChatMatch && method === 'GET') {
          const itemId = itemChatMatch[1];
          const item = await store.getItem(itemId);
          if (!item) return sendJson(res, 404, { error: `Item "${itemId}" not found.` });
          const limitParam = urlObj.searchParams.get('limit');
          const msgLimit = limitParam
            ? Math.min(1000, Math.max(1, Number(limitParam) || 300))
            : 300;
          const [messages, sessions, proposals] = await Promise.all([
            store.listMessages(item.id, { limit: msgLimit }),
            store.listSessions({ itemId: item.id, limit: 100 }),
            store.listProposals({ status: 'all', itemId: item.id }),
          ]);
          const totalMessages = Math.max(Number(item.messages_count || 0), messages.length);
          const hasMoreMessages = totalMessages > messages.length;
          return sendJson(res, 200, {
            item,
            messages,
            sessions,
            proposals,
            hasMoreMessages,
            totalMessages,
          });
        }

        const itemMessagesMatch = pathname.match(/^\/api\/items\/([^/]+)\/messages$/);
        if (itemMessagesMatch) {
          const itemId = itemMessagesMatch[1];
          if (method === 'GET') {
            const afterId = Number(urlObj.searchParams.get('after') || 0);
            const beforeId = Number(urlObj.searchParams.get('before') || 0);
            const reqLimit = Math.min(1000, Math.max(1, Number(urlObj.searchParams.get('limit') || 300)));
            const fetched = await store.listMessages(itemId, {
              afterId,
              beforeId,
              limit: reqLimit + 1,
            });
            let hasMore = false;
            let messages = fetched;
            if (fetched.length > reqLimit) {
              hasMore = true;
              messages =
                afterId > 0 ? fetched.slice(0, reqLimit) : fetched.slice(fetched.length - reqLimit);
            }
            return sendJson(res, 200, { messages, hasMore });
          }
          if (method === 'POST') {
            const body = await readJsonBody(req);
            const dispatch = body.dispatch !== false;
            if (dispatch) {
              const result = await store.enqueueSession({
                itemId,
                action: body.action || 'message',
                message: body.content ?? body.message ?? '',
                codeBranch: body.codeBranch ?? body.code_branch,
                codePr: body.codePr ?? body.code_pr,
                chatId: body.chatId ?? body.chat_id,
                harness: body.harness || '',
                model: body.model || '',
                reasoningEffort: body.reasoningEffort ?? body.reasoning_effort ?? body.effort ?? '',
                persistPreferences: Boolean(
                  body.persistPreferences ?? body.persist_preferences ?? body.stickyPreferences
                ),
                targetRunnerId: body.targetRunnerId ?? body.target_runner_id,
                mode: body.mode || cfg.runner?.mode || 'auto',
                sandbox: body.sandbox,
                deliveryPolicy: body.deliveryPolicy ?? body.delivery_policy,
                metadata:
                  body.metadata || body.orchestration
                    ? {
                        ...(body.metadata && typeof body.metadata === 'object' ? body.metadata : {}),
                        ...(body.orchestration && typeof body.orchestration === 'object'
                          ? { orchestration: body.orchestration }
                          : {}),
                      }
                    : undefined,
                author: authState.username || 'user',
              });
              hub.emitItem(result.item.id, 'message', { message: result.message });
              hub.emitItem(result.item.id, 'session_update', { session: result.session });
              for (const sp of result.supersededProposals || []) {
                if (sp.item_id) hub.emitItem(sp.item_id, 'proposal_update', { proposal: sp });
                hub.emitGlobal('proposal_updated', { proposal: sp });
              }
              hub.emitGlobal('item_updated', { item: result.item });
              hub.emitGlobal('runner_updated', { sessionId: result.session.id });
              return sendJson(res, 201, result);
            }
            const item = await store.getItem(itemId);
            if (!item) return sendJson(res, 404, { error: `Item "${itemId}" not found.` });
            const supersededProposals = [];
            const msg = await store.addMessage({
              itemId: item.id,
              senderType: 'user',
              senderName: authState.username || 'user',
              kind: 'text',
              content: String(body.content ?? body.message ?? '').trim(),
              supersededOut: supersededProposals,
            });
            hub.emitItem(item.id, 'message', { message: msg });
            for (const sp of supersededProposals) {
              if (sp.item_id) hub.emitItem(sp.item_id, 'proposal_update', { proposal: sp });
              hub.emitGlobal('proposal_updated', { proposal: sp });
            }
            hub.emitGlobal('item_updated', { itemId: item.id });
            return sendJson(res, 201, { item, message: msg, supersededProposals });
          }
        }

        const chatPrefsMatch = pathname.match(/^\/api\/items\/([^/]+)\/chat-preferences$/);
        if (chatPrefsMatch && (method === 'PUT' || method === 'PATCH')) {
          const itemId = chatPrefsMatch[1];
          const body = await readJsonBody(req);
          const item = await store.updateItemChatPreferences(itemId, {
            harness: body.harness ?? body.chat_pref_harness ?? body.chatPrefHarness,
            model: body.model ?? body.chat_model ?? body.chatModel,
            effort: body.effort ?? body.chat_effort ?? body.chatEffort,
            reasoningEffort: body.reasoningEffort ?? body.reasoning_effort,
            reset: Boolean(body.reset),
          });
          hub.emitGlobal('item_updated', { item });
          return sendJson(res, 200, { item });
        }

        const resetChatMatch = pathname.match(/^\/api\/items\/([^/]+)\/reset-chat$/);
        if (resetChatMatch && method === 'POST') {
          const itemId = resetChatMatch[1];
          const result = await store.resetItemChat(itemId, {
            author: authState.username || 'user',
          });
          hub.emitItem(result.item.id, 'message', { message: result.message });
          hub.emitGlobal('item_updated', { item: result.item });
          return sendJson(res, 200, result);
        }

        const dispatchMatch = pathname.match(/^\/api\/items\/([^/]+)\/dispatch$/);
        if (dispatchMatch && method === 'POST') {
          const itemId = dispatchMatch[1];
          const body = await readJsonBody(req);
          const result = await store.enqueueSession({
            itemId,
            action: body.action || 'plan',
            message: body.message ?? body.content ?? '',
            codeBranch: body.codeBranch ?? body.code_branch,
            codePr: body.codePr ?? body.code_pr,
            chatId: body.chatId ?? body.chat_id,
            harness: body.harness || '',
            model: body.model || '',
            reasoningEffort: body.reasoningEffort ?? body.reasoning_effort ?? body.effort ?? '',
            persistPreferences: Boolean(body.persistPreferences ?? body.persist_preferences),
            targetRunnerId: body.targetRunnerId ?? body.target_runner_id,
            mode: body.mode || cfg.runner?.mode || 'auto',
            sandbox: body.sandbox,
            deliveryPolicy: body.deliveryPolicy ?? body.delivery_policy,
            metadata:
              body.metadata || body.orchestration
                ? {
                    ...(body.metadata && typeof body.metadata === 'object' ? body.metadata : {}),
                    ...(body.orchestration && typeof body.orchestration === 'object'
                      ? { orchestration: body.orchestration }
                      : {}),
                  }
                : undefined,
            author: body.author || authState.username || 'user',
          });
          hub.emitItem(result.item.id, 'message', { message: result.message });
          hub.emitItem(result.item.id, 'session_update', { session: result.session });
          for (const sp of result.supersededProposals || []) {
            if (sp.item_id) hub.emitItem(sp.item_id, 'proposal_update', { proposal: sp });
            hub.emitGlobal('proposal_updated', { proposal: sp });
          }
          hub.emitGlobal('item_updated', { item: result.item });
          hub.emitGlobal('runner_updated', { sessionId: result.session.id });

          // If dispatched by a Project/Workspace Agent, post a live status/override card in the calling thread
          const fromItemId = String(body.fromItemId ?? body.from_item_id ?? '').trim();
          if (fromItemId && fromItemId.toLowerCase() !== result.item.id.toLowerCase()) {
            try {
              const sourceItem = await store.getItem(fromItemId);
              if (sourceItem) {
                const notice = await store.addMessage({
                  itemId: sourceItem.id,
                  sessionId: body.sessionId || body.session_id || null,
                  senderType: 'system',
                  senderName: body.author || 'agent:project',
                  kind: 'status_change',
                  content: `Dispatched **${result.item.id}** (${result.session.action}): ${result.item.title}`,
                  metadata: {
                    direct_dispatch: true,
                    resolution: {
                      target_item_id: result.item.id,
                      action: result.session.action,
                      dispatched_session_id: result.session.id,
                    },
                  },
                });
                hub.emitItem(sourceItem.id, 'message', { message: notice });
                hub.emitGlobal('item_updated', { itemId: sourceItem.id });
              }
            } catch {
              // Ignore non-existent fromItemId
            }
          }

          return sendJson(res, 201, result);
        }

        const itemMatch = pathname.match(/^\/api\/items\/([^/]+)$/);
        if (itemMatch) {
          const id = itemMatch[1];
          if (method === 'GET') {
            const item = await store.getItem(id);
            if (!item) return sendJson(res, 404, { error: `Item "${id}" not found.` });
            return sendJson(res, 200, { item });
          }
          if (method === 'PATCH') {
            const body = await readJsonBody(req);
            const supersededProposals = [];
            const item = await store.updateItem(id, body, null, {
              supersededOut: supersededProposals,
            });
            for (const sp of supersededProposals) {
              if (sp.item_id) hub.emitItem(sp.item_id, 'proposal_update', { proposal: sp });
              hub.emitGlobal('proposal_updated', { proposal: sp });
            }
            hub.emitGlobal('item_updated', { item });
            return sendJson(res, 200, { item, supersededProposals });
          }
          if (method === 'DELETE') {
            const result = await store.deleteItem(id);
            hub.emitGlobal('item_deleted', result);
            return sendJson(res, 200, result);
          }
        }

        // ---- Sessions ----
        if (method === 'GET' && pathname === '/api/sessions') {
          const sessions = await store.listSessions({
            itemId: urlObj.searchParams.get('itemId') || undefined,
            status: urlObj.searchParams.get('status') || undefined,
            limit: Number(urlObj.searchParams.get('limit') || 50),
          });
          return sendJson(res, 200, { sessions });
        }
        const sessionCancelMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/cancel$/);
        if (sessionCancelMatch && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await store.requestCancelSession(sessionCancelMatch[1], {
            force: Boolean(body?.force),
          });
          notifyPermissionWaiters(null, result.session.id);
          notifySessionWaiters(result.session.id);
          for (const pid of result.cancelledProposalIds || []) {
            notifyPermissionWaiters(pid, result.session.id);
            const prop = await store.getProposal(pid);
            if (prop) {
              hub.emitItem(result.session.item_id, 'proposal_update', { proposal: prop });
              hub.emitGlobal('proposal_updated', { proposal: prop });
            }
          }
          hub.emitItem(result.session.item_id, 'session_update', { session: result.session });
          if (result.message) {
            hub.emitItem(result.session.item_id, 'message', { message: result.message });
          }
          hub.emitGlobal('item_updated', { itemId: result.session.item_id });
          hub.emitGlobal('runner_updated', { sessionId: result.session.id });
          return sendJson(res, 200, result);
        }
        const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
        if (sessionMatch && method === 'GET') {
          const session = await store.getSession(sessionMatch[1]);
          if (!session) return sendJson(res, 404, { error: 'Session not found.' });
          return sendJson(res, 200, { session });
        }

        // ---- DB-Native Proposals ----
        if (method === 'GET' && pathname === '/api/proposals') {
          const status = urlObj.searchParams.get('status') || 'pending';
          const itemId = urlObj.searchParams.get('itemId') || null;
          const proposals = await store.listProposals({ status, itemId });
          return sendJson(res, 200, { proposals });
        }
        if (
          method === 'POST' &&
          (pathname === '/api/proposals' || pathname === '/api/proposals/create')
        ) {
          const body = await readJsonBody(req);
          const payload = body.payload || {
            project: body.project,
            type: body.type,
            title: body.title,
            status: body.status,
            priority: body.priority,
            labels: body.labels,
            code_branch: body.codeBranch ?? body.code_branch ?? body.branch,
            target_branch: body.targetBranch ?? body.target_branch ?? body.target,
            code_pr: body.codePr ?? body.code_pr ?? body.pr,
            chat_id: body.chatId ?? body.chat_id,
            body: body.body,
            append_note: body.appendNote ?? body.append_note,
            target_item_id: body.targetItemId ?? body.target_item_id,
            action: body.action,
            message: body.message,
            harness: body.harness,
            model: body.model,
            effort: body.effort ?? body.reasoningEffort ?? body.reasoning_effort,
            target_runner_id: body.targetRunnerId ?? body.target_runner_id,
            batch_items: body.batchItems ?? body.batch_items,
            verification: body.verification ?? body.verdict,
            delivery_policy: body.deliveryPolicy ?? body.delivery_policy,
            change_map: body.changeMap ?? body.change_map,
          };
          const result = await store.createProposal({
            mode: body.mode || 'update',
            itemId: body.itemId || body.item_id || body.fromItemId || body.from_item_id || null,
            sessionId: body.sessionId || body.session_id || null,
            title: body.proposalTitle || body.title || '',
            summary: body.summary || body.appendNote || body.append_note || '',
            author: body.author || 'agent',
            payload,
            postChatMessage: body.postChatMessage !== false,
          });
          if (result.proposal.item_id) {
            hub.emitItem(result.proposal.item_id, 'proposal_update', {
              proposal: result.proposal,
            });
            if (result.message) {
              hub.emitItem(result.proposal.item_id, 'message', { message: result.message });
            }
            if (result.session) {
              hub.emitItem(result.proposal.item_id, 'session_update', { session: result.session });
            }
            hub.emitGlobal(
              'item_updated',
              result.item ? { item: result.item } : { itemId: result.proposal.item_id }
            );
          }
          hub.emitGlobal('proposal_updated', { proposal: result.proposal });
          return sendJson(res, 201, result);
        }

        if (method === 'POST' && pathname === '/api/proposals/dismiss-stale') {
          const body = await readJsonBody(req);
          const rawProposalIds =
            body.proposalIds !== undefined
              ? body.proposalIds
              : body.proposal_ids !== undefined
                ? body.proposal_ids
                : undefined;
          let proposalIds = null;
          if (rawProposalIds !== undefined && rawProposalIds !== null) {
            if (!Array.isArray(rawProposalIds)) {
              return sendJson(res, 400, {
                error: 'proposalIds must be an array of proposal ID strings',
              });
            }
            const normalizedIds = [];
            for (const rawId of rawProposalIds) {
              if (typeof rawId !== 'string' || !rawId.trim()) {
                return sendJson(res, 400, {
                  error: 'proposalIds must contain only non-empty strings',
                });
              }
              normalizedIds.push(rawId.trim());
            }
            proposalIds = normalizedIds;
          }
          const result = await store.dismissStaleProposals({
            itemId: body.itemId || body.item_id || null,
            proposalIds,
            staleHours: body.staleHours ?? body.stale_hours ?? 24,
            author: authState.username || 'user',
          });
          const touchedItems = new Set();
          for (const sp of result.proposals || []) {
            if (sp.item_id) {
              touchedItems.add(sp.item_id);
              hub.emitItem(sp.item_id, 'proposal_update', { proposal: sp });
            }
            hub.emitGlobal('proposal_updated', { proposal: sp });
          }
          for (const touchedItemId of touchedItems) {
            hub.emitGlobal('item_updated', { itemId: touchedItemId });
          }
          return sendJson(res, 200, result);
        }

        const approveMatch = pathname.match(/^\/api\/proposals\/([^/]+)\/approve$/);
        if (approveMatch && method === 'POST') {
          const body = await readJsonBody(req);
          const continueAgent =
            body.continueAgent !== undefined
              ? Boolean(body.continueAgent)
              : body.continue_agent !== undefined
                ? Boolean(body.continue_agent)
                : undefined;
          const startWork = Boolean(body.startWork ?? body.start_work);
          const runPipeline = Boolean(body.runPipeline ?? body.run_pipeline);
          const createTickets = Boolean(body.createTickets ?? body.create_tickets);
          const rawFollowUpAction = body.followUpAction ?? body.follow_up_action ?? '';
          const rawDeliveryPolicy = body.deliveryPolicy ?? body.delivery_policy ?? '';
          const result = await store.approveProposal(approveMatch[1], {
            note: body.note || '',
            author: authState.username || 'user',
            optionId: body.optionId ?? body.option_id ?? '',
            overrideAction: body.overrideAction ?? body.override_action ?? '',
            overrideMessage: body.overrideMessage ?? body.override_message,
            continueAgent,
            startWork,
            runPipeline,
            createTickets,
            followUpAction: rawFollowUpAction,
            deliveryPolicy: rawDeliveryPolicy,
            harness: body.harness !== undefined ? String(body.harness || '') : undefined,
            model: body.model !== undefined ? String(body.model || '') : undefined,
            effort:
              body.effort !== undefined
                ? String(body.effort || '')
                : body.reasoningEffort !== undefined
                  ? String(body.reasoningEffort || '')
                  : body.reasoning_effort !== undefined
                    ? String(body.reasoning_effort || '')
                    : undefined,
          });
          notifyPermissionWaiters(result.proposal.id, result.proposal.session_id);
          let followUp = result.followUp || null;
          const isAgentPlanProp =
            result.proposal?.mode === 'plan' &&
            (result.proposal?.payload?.plan_scope === 'agent' ||
              result.item?.type === 'agent' ||
              result.sourceItem?.type === 'agent');
          if (followUp && followUp.item && followUp.session) {
            if (followUp.message) {
              hub.emitItem(followUp.item.id, 'message', { message: followUp.message });
            }
            hub.emitItem(followUp.item.id, 'session_update', { session: followUp.session });
            hub.emitGlobal('runner_updated', { sessionId: followUp.session.id });
          } else if (
            continueAgent !== false &&
            (startWork || runPipeline) &&
            result.item &&
            !result.dispatchedSession &&
            !isAgentPlanProp
          ) {
            followUp = await store.enqueueSession({
              itemId: result.item.id,
              action: rawFollowUpAction || 'orchestrate',
              message: body.note || 'Plan approved! Proceed with implementation.',
              harness: body.harness || '',
              model: body.model || '',
              reasoningEffort: body.reasoningEffort ?? body.reasoning_effort ?? body.effort ?? '',
              deliveryPolicy: rawDeliveryPolicy || 'pr_approval',
              author: authState.username || 'user',
            });
            hub.emitItem(result.item.id, 'message', { message: followUp.message });
            hub.emitItem(result.item.id, 'session_update', { session: followUp.session });
            for (const sp of followUp.supersededProposals || []) {
              if (sp.item_id) hub.emitItem(sp.item_id, 'proposal_update', { proposal: sp });
              hub.emitGlobal('proposal_updated', { proposal: sp });
            }
            hub.emitGlobal('runner_updated', { sessionId: followUp.session.id });
          }
          for (const sp of result.supersededProposals || []) {
            if (sp.item_id) hub.emitItem(sp.item_id, 'proposal_update', { proposal: sp });
            hub.emitGlobal('proposal_updated', { proposal: sp });
          }
          const notifyChannelItem = result.sourceItem || result.item;
          if (notifyChannelItem) {
            hub.emitItem(notifyChannelItem.id, 'proposal_update', { proposal: result.proposal });
            if (result.message) {
              hub.emitItem(notifyChannelItem.id, 'message', { message: result.message });
            }
            if (result.session) {
              hub.emitItem(notifyChannelItem.id, 'session_update', { session: result.session });
            }
            hub.emitGlobal('item_updated', { item: notifyChannelItem });
          }
          if (result.item && (!notifyChannelItem || result.item.id !== notifyChannelItem.id)) {
            hub.emitGlobal('item_updated', { item: result.item });
          }
          if (result.targetItem && result.dispatchedSession) {
            if (result.dispatchedMessage) {
              hub.emitItem(result.targetItem.id, 'message', { message: result.dispatchedMessage });
            }
            hub.emitItem(result.targetItem.id, 'session_update', {
              session: result.dispatchedSession,
            });
            hub.emitGlobal('item_updated', { item: result.targetItem });
            hub.emitGlobal('runner_updated', { sessionId: result.dispatchedSession.id });
          }
          if (result.session) {
            hub.emitGlobal('runner_updated', { sessionId: result.session.id });
          }
          hub.emitGlobal('proposal_updated', { proposal: result.proposal });
          return sendJson(res, 200, { ...result, followUp });
        }

        const rejectMatch = pathname.match(/^\/api\/proposals\/([^/]+)\/reject$/);
        if (rejectMatch && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await store.rejectProposal(rejectMatch[1], {
            note: body.note || body.comment || '',
            author: authState.username || 'user',
            optionId: body.optionId ?? body.option_id ?? '',
            dismiss: Boolean(body.dismiss),
            requestChanges: Boolean(body.requestChanges ?? body.request_changes),
            followUpAction: body.followUpAction ?? body.follow_up_action ?? '',
            harness: body.harness || '',
            model: body.model || '',
            effort: body.effort ?? body.reasoningEffort ?? body.reasoning_effort ?? '',
          });
          notifyPermissionWaiters(result.proposal.id, result.proposal.session_id);
          for (const sp of result.supersededProposals || []) {
            if (sp.item_id) hub.emitItem(sp.item_id, 'proposal_update', { proposal: sp });
            hub.emitGlobal('proposal_updated', { proposal: sp });
          }
          if (result.followUp && result.followUp.item && result.followUp.session) {
            if (result.followUp.message) {
              hub.emitItem(result.followUp.item.id, 'message', { message: result.followUp.message });
            }
            hub.emitItem(result.followUp.item.id, 'session_update', {
              session: result.followUp.session,
            });
            hub.emitGlobal('item_updated', { item: result.followUp.item });
            hub.emitGlobal('runner_updated', { sessionId: result.followUp.session.id });
          }
          if (result.proposal.item_id) {
            hub.emitItem(result.proposal.item_id, 'proposal_update', {
              proposal: result.proposal,
            });
            if (result.message) {
              hub.emitItem(result.proposal.item_id, 'message', { message: result.message });
            }
            if (result.session) {
              hub.emitItem(result.proposal.item_id, 'session_update', { session: result.session });
            }
            hub.emitGlobal('item_updated', { itemId: result.proposal.item_id });
          }
          if (result.session) {
            hub.emitGlobal('runner_updated', { sessionId: result.session.id });
          }
          hub.emitGlobal('proposal_updated', { proposal: result.proposal });
          return sendJson(res, 200, result);
        }

        // ---- Web Terminal Status & Audit Log ----
        if (method === 'GET' && pathname === '/api/terminal/status') {
          const effectiveNodeEnv = nodeEnv !== undefined ? nodeEnv : process.env.NODE_ENV;
          const totpRec =
            typeof store.getAuthTotpRecord === 'function'
              ? await store.getAuthTotpRecord(authState.username)
              : null;
          const readiness = checkTerminalReadiness(req, cfg, authState, {
            nodeEnv: effectiveNodeEnv,
            totpEnabled: Boolean(totpRec?.enabled),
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

        // ---- Runners Dashboard & Runner Protocol ----
        if (method === 'GET' && pathname === '/api/runners/dashboard') {
          const [dashboard, terminalSessions, projects] = await Promise.all([
            store.getRunnerDashboard(),
            typeof store.listTerminalSessions === 'function'
              ? store.listTerminalSessions({ limit: 20 })
              : Promise.resolve([]),
            store.getProjects(),
          ]);
          const enriched = {
            ...dashboard,
            runners: (dashboard?.runners || []).map((r) => {
              const liveTerm = terminalRelay.getRunnerTerminalStatus(r.id);
              return {
                ...r,
                capabilities: {
                  ...(r.capabilities || {}),
                  terminalConnected: liveTerm.connected,
                  terminalActiveSessions: liveTerm.activeSessions,
                  ...(liveTerm.connected ? { terminalEnabled: liveTerm.terminalEnabled } : {}),
                },
              };
            }),
            terminalRelay: terminalRelay.getStats(),
            terminalSessions,
          };
          const discoveredRepos = computeDiscoveredReposCatalog({
            runners: enriched.runners,
            projects,
          });
          return sendJson(res, 200, { runners: enriched, discoveredRepos });
        }

        const runnerRestartMatch = pathname.match(/^\/api\/runners\/([^/]+)\/restart$/);
        if (runnerRestartMatch && method === 'POST') {
          if (authState.authEnabled && authState.isRunner) {
            return sendJson(res, 403, { error: 'Runner restart requires an authenticated web session.' });
          }
          if (typeof store.requestRunnerRestart !== 'function') {
            return sendJson(res, 501, { error: 'Runner restart is not supported by this store.' });
          }
          const targetRunnerId = runnerRestartMatch[1];
          const body = await readJsonBody(req);
          const { runner, command } = await store.requestRunnerRestart(targetRunnerId, {
            mode: body.mode || 'graceful',
            update: Boolean(body.update),
            requestedBy: authState.username || 'user',
          });
          hub.emitGlobal('runner_updated', {
            runnerId: runner.id,
            action: 'restart_requested',
            command,
          });
          return sendJson(res, 202, { ok: true, runnerId: runner.id, command });
        }

        if (method === 'POST' && pathname === '/api/runner/heartbeat') {
          const body = await readJsonBody(req);
          const runnerLookupId = String(body.id || body.hostname || 'default-runner').trim();
          const prevRunner =
            typeof store.getRunner === 'function' ? await store.getRunner(runnerLookupId) : null;
          const prevBootId =
            String(prevRunner?.capabilities?.bootId || '').trim() ||
            runnerBootIds.get(runnerLookupId) ||
            '';
          const runner = await store.upsertRunnerHeartbeat({
            id: body.id,
            name: body.name,
            hostname: body.hostname,
            capabilities: body.capabilities || {},
            maxConcurrency: body.maxConcurrency || 2,
            status: body.status || 'online',
          });
          const currBootId = String(body.capabilities?.bootId || '').trim();
          const bootChanged = Boolean(prevBootId && currBootId && prevBootId !== currBootId);
          if (currBootId) runnerBootIds.set(runner.id, currBootId);

          const [running, waiting, controlRes] = await Promise.all([
            store.listSessions({ status: 'running', runnerId: runner.id, parentOnly: true, limit: 100 }),
            store.listSessions({ status: 'waiting_approval', runnerId: runner.id, parentOnly: true, limit: 100 }),
            typeof store.reconcileRunnerControlOnHeartbeat === 'function'
              ? store.reconcileRunnerControlOnHeartbeat(runner.id, {
                  bootId: currBootId,
                  status: body.status || 'online',
                  commandAck: body.commandAck || null,
                })
              : Promise.resolve({ command: null, pendingCommand: null }),
          ]);

          const reportedActiveIds = Array.isArray(body.activeSessionIds)
            ? new Set(body.activeSessionIds.map((id) => String(id)))
            : Array.isArray(body.capabilities?.activeSessionIds)
              ? new Set(body.capabilities.activeSessionIds.map((id) => String(id)))
              : null;

          const reconciledIds = new Set();
          if (reportedActiveIds && typeof store.completeSession === 'function') {
            const nowMs = Date.now();
            for (const s of [...running, ...waiting]) {
              if (s.parent_session_id || s.runner_id !== runner.id) continue;
              if (reportedActiveIds.has(String(s.id))) continue;
              const startedMs = Date.parse(s.started_at || s.created_at || '');
              const ageMs = Number.isFinite(startedMs) ? nowMs - startedMs : 0;
              if (s.cancel_requested || bootChanged || ageMs > 60_000) {
                const finalStatus = s.cancel_requested ? 'cancelled' : 'failed';
                const reasonText = s.cancel_requested
                  ? 'Orphaned session reconciled as cancelled (no active runner process).'
                  : bootChanged
                    ? 'Session orphaned after runner restart and automatically closed.'
                    : 'Orphaned session reconciled (runner reported no active process for this run).';
                try {
                  const closed = await store.completeSession(s.id, {
                    status: finalStatus,
                    exitCode: s.cancel_requested ? 0 : 1,
                    metadata: { orphan_reconciled: true },
                  });
                  reconciledIds.add(s.id);
                  if (closed?.alreadyFinal) continue;
                  notifyPermissionWaiters(null, s.id);
                  notifySessionWaiters(s.id);
                  const msg = await store.addMessage({
                    itemId: s.item_id,
                    sessionId: s.id,
                    senderType: 'system',
                    senderName: 'Handoff',
                    kind: 'status_change',
                    content: reasonText,
                    metadata: { status: finalStatus, orphan_reconciled: true },
                  });
                  hub.emitItem(s.item_id, 'message', { message: msg });
                  if (closed) hub.emitItem(s.item_id, 'session_update', { session: closed });
                  hub.emitGlobal('item_updated', { itemId: s.item_id });
                } catch {
                  // Never fail heartbeat on orphan cleanup error
                }
              }
            }
          }

          const cancelSessionIdSet = new Set(
            [...running, ...waiting]
              .filter((s) => s.runner_id === runner.id && s.cancel_requested && !reconciledIds.has(s.id))
              .map((s) => s.id)
          );
          // Defense-in-depth: if the runner still reports an active child for a session that was
          // already force-cancelled in DB, include it in cancelSessionIds so the runner kills it
          // and frees its concurrency/ask slot.
          if (reportedActiveIds && reportedActiveIds.size > 0 && typeof store.getSession === 'function') {
            const activeDbIds = new Set([...running, ...waiting].map((s) => String(s.id)));
            for (const activeId of reportedActiveIds) {
              if (activeDbIds.has(activeId) || reconciledIds.has(activeId)) continue;
              try {
                const activeSess = await store.getSession(activeId);
                if (
                  activeSess &&
                  activeSess.runner_id === runner.id &&
                  (activeSess.status === 'cancelled' || activeSess.cancel_requested)
                ) {
                  cancelSessionIdSet.add(activeSess.id);
                }
              } catch {
                // Ignore unknown or malformed activeId
              }
            }
          }
          const cancelSessionIds = Array.from(cancelSessionIdSet);
          hub.emitGlobal('runner_updated', {
            runnerId: runner.id,
            restartState: controlRes?.command || null,
          });
          if (body.capabilities?.quota) {
            hub.emitGlobal('quota_updated', {
              runnerId: runner.id,
              checkedAt: body.capabilities.quota.checkedAt || new Date().toISOString(),
            });
          }
          return sendJson(res, 200, {
            ok: true,
            runner,
            cancelSessionIds,
            pendingCommand: controlRes?.pendingCommand || null,
          });
        }

        if (method === 'POST' && pathname === '/api/runner/claim') {
          const body = await readJsonBody(req);
          if (body.runnerId) {
            if (typeof store.getActiveRunnerCommand === 'function') {
              const { pendingCommand, restartState } = await store.getActiveRunnerCommand(body.runnerId);
              if (
                restartState &&
                restartState.action === 'restart' &&
                ['pending', 'draining', 'restarting'].includes(restartState.status)
              ) {
                return sendJson(res, 200, {
                  claimed: null,
                  pendingCommand: pendingCommand || null,
                });
              }
            } else if (typeof store.getPendingRunnerCommand === 'function') {
              const pendingCommand = await store.getPendingRunnerCommand(body.runnerId);
              if (pendingCommand && pendingCommand.action === 'restart') {
                return sendJson(res, 200, { claimed: null, pendingCommand });
              }
            }
          }
          const claimed = await store.claimNextSession({
            runnerId: body.runnerId,
            projects: Array.isArray(body.projects) ? body.projects : null,
            harnesses: Array.isArray(body.harnesses) ? body.harnesses : null,
            cwdByProject: body.cwdByProject || {},
            askOnly: Boolean(body.askOnly),
            excludeAsk: Boolean(body.excludeAsk),
          });
          if (!claimed) return sendJson(res, 200, { claimed: null });
          hub.emitItem(claimed.item.id, 'session_update', { session: claimed.session });
          hub.emitGlobal('item_updated', { item: claimed.item });
          hub.emitGlobal('runner_updated', { sessionId: claimed.session.id });
          return sendJson(res, 200, { claimed });
        }

        if (method === 'POST' && pathname === '/api/runner/projects/claim') {
          if (typeof store.claimNextProjectProvision !== 'function') {
            return sendJson(res, 200, { claimed: null });
          }
          const body = await readJsonBody(req);
          const claimed = await store.claimNextProjectProvision({
            runnerId: body.runnerId,
          });
          if (!claimed) return sendJson(res, 200, { claimed: null });
          hub.emitGlobal('projects_updated', {
            project: claimed.project,
            provision: claimed.provision,
          });
          hub.emitGlobal('runner_updated', {
            provisionId: claimed.provision.id,
            project: claimed.provision.project_slug,
          });
          return sendJson(res, 200, { claimed });
        }

        const runnerProjCompleteMatch = pathname.match(
          /^\/api\/runner\/projects\/([^/]+)\/complete$/
        );
        if (runnerProjCompleteMatch && method === 'POST') {
          const provisionId = runnerProjCompleteMatch[1];
          const body = await readJsonBody(req);
          const result = await store.completeProjectProvision(provisionId, {
            status: body.status || 'completed',
            resultPath: body.resultPath ?? body.result_path ?? '',
            resultRepoUrl: body.resultRepoUrl ?? body.result_repo_url ?? '',
            defaultBranch: body.defaultBranch ?? body.default_branch ?? '',
            log: body.log || '',
            error: body.error || '',
          });
          hub.emitGlobal('projects_updated', {
            project: result.project,
            provision: result.provision,
          });
          hub.emitGlobal('runner_updated', {
            provisionId: result.provision.id,
            project: result.provision.project_slug,
          });
          return sendJson(res, 200, { ok: true, ...result });
        }

        const runnerRuntimeMatch = pathname.match(/^\/api\/runner\/sessions\/([^/]+)\/runtime$/);
        if (runnerRuntimeMatch && method === 'POST') {
          const body = await readJsonBody(req);
          const session = await store.updateSessionRuntime(runnerRuntimeMatch[1], {
            pid: body.pid,
            externalSessionId: body.externalSessionId ?? body.external_session_id,
            agyConversationId: body.agyConversationId,
            model: body.model || '',
            cwd: body.cwd,
            metadata: body.metadata,
          });
          hub.emitItem(session.item_id, 'session_update', { session });
          if (body.externalSessionId || body.external_session_id || body.agyConversationId) {
            hub.emitGlobal('item_updated', { itemId: session.item_id });
          }
          return sendJson(res, 200, { session });
        }

        const runnerStatusMatch = pathname.match(/^\/api\/runner\/sessions\/([^/]+)\/status$/);
        if (runnerStatusMatch && method === 'GET') {
          const session = await store.getSession(runnerStatusMatch[1]);
          if (!session) return sendJson(res, 404, { error: 'Session not found.' });
          return sendJson(res, 200, {
            id: session.id,
            status: session.status,
            cancel_requested: session.cancel_requested,
          });
        }

        const runnerEventsMatch = pathname.match(/^\/api\/runner\/sessions\/([^/]+)\/events$/);
        if (runnerEventsMatch && method === 'POST') {
          const sessionId = runnerEventsMatch[1];
          const session = await store.getSession(sessionId);
          if (!session) return sendJson(res, 404, { error: 'Session not found.' });

          const body = await readJsonBody(req);
          const events = Array.isArray(body.events) ? body.events : [body];
          const savedMessages = [];
          const subagentSessions = [];

          for (const ev of events) {
            if (!ev || typeof ev !== 'object') continue;

            // Ephemeral live streaming delta (broadcast over SSE only; not persisted per token)
            if (ev.type === 'delta') {
              hub.emitItem(session.item_id, 'delta', {
                sessionId,
                senderName: ev.senderName || session.role,
                subagentKey: ev.subagentKey || null,
                text: String(ev.text || ''),
              });
              continue;
            }

            // Ephemeral live streaming thinking delta (broadcast over SSE only)
            if (ev.type === 'thought_delta') {
              hub.emitItem(session.item_id, 'thought_delta', {
                sessionId,
                senderName: ev.senderName || 'thinking',
                thoughtId: ev.thoughtId || null,
                text: String(ev.text || ''),
              });
              continue;
            }

            if (ev.type === 'conversation_id' && (ev.externalSessionId || ev.conversationId)) {
              const extId = ev.externalSessionId || ev.conversationId;
              const updated = await store.updateSessionRuntime(sessionId, {
                externalSessionId: extId,
                agyConversationId: session.harness === DEFAULT_HARNESS_ID ? extId : '',
              });
              hub.emitItem(session.item_id, 'session_update', { session: updated });
              hub.emitGlobal('item_updated', { itemId: session.item_id });
              continue;
            }

            if (ev.type === 'model_resolved' && ev.model) {
              const resolvedModel = String(ev.model).trim();
              const resolvedEffort = String(ev.effort || ev.reasoningEffort || '').trim();
              if (resolvedModel || resolvedEffort) {
                const updated = await store.updateSessionRuntime(sessionId, {
                  model: resolvedModel,
                  ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : {}),
                });
                hub.emitItem(session.item_id, 'session_update', { session: updated });
                hub.emitGlobal('runner_updated', { sessionId });
              }
              continue;
            }

            if (ev.type === 'effort_resolved' && (ev.effort || ev.reasoningEffort)) {
              const resolvedEffort = String(ev.effort || ev.reasoningEffort || '').trim();
              if (resolvedEffort) {
                const updated = await store.updateSessionRuntime(sessionId, {
                  reasoningEffort: resolvedEffort,
                });
                hub.emitItem(session.item_id, 'session_update', { session: updated });
                hub.emitGlobal('runner_updated', { sessionId });
              }
              continue;
            }

            if (ev.type === 'subagent') {
              const sub = await store.upsertSubagentSession({
                parentSessionId: sessionId,
                subagentKey: ev.subagentKey || ev.role || `sub-${Date.now()}`,
                role: ev.role || 'subagent',
                harness: ev.harness || session.harness || DEFAULT_HARNESS_ID,
                model: ev.model || '',
                status: ev.status || 'running',
                externalSessionId: ev.externalSessionId || ev.conversationId || '',
                agyConversationId:
                  (ev.harness || session.harness || DEFAULT_HARNESS_ID) === DEFAULT_HARNESS_ID
                    ? ev.conversationId || ''
                    : '',
                summary: ev.summary || '',
                usage: ev.usage || null,
                durationMs: ev.durationMs || 0,
              });
              subagentSessions.push(sub);
              hub.emitItem(session.item_id, 'subagent_update', { session: sub });
              if (ev.postMessage !== false && (ev.summary || ev.prompt)) {
                const msg = await store.addMessage({
                  itemId: session.item_id,
                  sessionId: sub.id,
                  senderType: 'subagent',
                  senderName: ev.role || 'Sub-Agent',
                  kind: 'subagent_event',
                  content: ev.summary || ev.prompt || '',
                  metadata: {
                    parent_session_id: sessionId,
                    subagent_key: ev.subagentKey,
                    harness: sub.harness || ev.harness || session.harness || DEFAULT_HARNESS_ID,
                    model: ev.model || '',
                    status: sub.status,
                  },
                });
                savedMessages.push(msg);
                hub.emitItem(session.item_id, 'message', { message: msg });
              }
              continue;
            }

            if (ev.type === 'message') {
              const msg = await store.addMessage({
                itemId: session.item_id,
                sessionId: ev.subagentSessionId || sessionId,
                senderType: ev.senderType || 'agent',
                senderName: ev.senderName || session.harness || DEFAULT_HARNESS_ID,
                kind: ev.kind || 'text',
                content: ev.content || '',
                metadata: ev.metadata || {},
              });
              savedMessages.push(msg);
              hub.emitItem(session.item_id, 'message', { message: msg });
            }
          }

          if (
            savedMessages.some(
              (m) => m.kind !== 'tool_call' && m.kind !== 'tool_result' && m.kind !== 'thought'
            )
          ) {
            hub.emitGlobal('item_updated', { itemId: session.item_id });
          }

          return sendJson(res, 200, {
            ok: true,
            cancel_requested: session.cancel_requested,
            messagesCount: savedMessages.length,
            subagentsCount: subagentSessions.length,
          });
        }

        const runnerPermCreateMatch = pathname.match(
          /^\/api\/runner\/sessions\/([^/]+)\/permission-request$/
        );
        if (runnerPermCreateMatch && method === 'POST') {
          const sessionId = runnerPermCreateMatch[1];
          const session = await store.getSession(sessionId);
          if (!session) return sendJson(res, 404, { error: 'Session not found.' });
          if (isEphemeralAskSession(session)) {
            return sendJson(res, 403, {
              error: 'Interactive permission requests are forbidden for ephemeral read-only ask sessions.',
              code: 'BUS_ASK_NON_INTERACTIVE',
            });
          }

          const body = await readJsonBody(req);
          const options = Array.isArray(body.options) ? body.options : [];
          const title = String(body.title || body.toolName || 'Permission Required').trim();
          const summary = String(body.summary || body.description || title).trim();
          const result = await store.createProposal({
            mode: 'approval',
            itemId: session.item_id,
            sessionId: session.id,
            title: `Permission: ${title}`,
            summary,
            author:
              body.author ||
              (session.action === 'orchestrate'
                ? `agent:${session.harness || DEFAULT_HARNESS_ID}-orchestrator`
                : `agent:${session.harness || DEFAULT_HARNESS_ID}`),
            payload: {
              kind: 'acp_permission',
              toolCallId: String(body.toolCallId || ''),
              toolName: String(body.toolName || title),
              toolKind: String(body.kind || ''),
              command: String(body.command || ''),
              filePath: String(body.filePath || ''),
              description: String(body.description || ''),
              rawInput: body.rawInput && typeof body.rawInput === 'object' ? body.rawInput : {},
              options,
            },
            postChatMessage: true,
          });

          hub.emitItem(session.item_id, 'proposal_update', { proposal: result.proposal });
          if (result.message) {
            hub.emitItem(session.item_id, 'message', { message: result.message });
          }
          if (result.session) {
            hub.emitItem(session.item_id, 'session_update', { session: result.session });
          }
          hub.emitGlobal('proposal_updated', { proposal: result.proposal });
          hub.emitGlobal('item_updated', { itemId: session.item_id });
          hub.emitGlobal('runner_updated', { sessionId: session.id });
          return sendJson(res, 201, result);
        }

        const runnerPermWaitMatch = pathname.match(
          /^\/api\/runner\/sessions\/([^/]+)\/permissions\/([^/]+)$/
        );
        if (runnerPermWaitMatch && method === 'GET') {
          const sessionId = runnerPermWaitMatch[1];
          const proposalId = runnerPermWaitMatch[2];
          const waitMs = Number(urlObj.searchParams.get('waitMs') || 0);

          const loadState = async () => {
            const [proposal, session] = await Promise.all([
              store.getProposal(proposalId),
              store.getSession(sessionId),
            ]);
            return { proposal, session };
          };

          // Register waiter BEFORE loading state to eliminate missed-wakeup TOCTOU races
          const waiter = createPermissionWaiter(proposalId, sessionId, waitMs, req);
          let proposal;
          let session;
          try {
            ({ proposal, session } = await loadState());
            if (!session) return sendJson(res, 404, { error: 'Session not found.' });
            if (!proposal || proposal.session_id !== sessionId) {
              return sendJson(res, 404, { error: 'Permission request not found for session.' });
            }

            if (
              proposal.status === 'pending' &&
              !session.cancel_requested &&
              session.status !== 'cancelled' &&
              waitMs > 0
            ) {
              await waiter.wait();
              ({ proposal, session } = await loadState());
            }
          } finally {
            waiter.cancel();
          }

          return sendJson(res, 200, {
            proposalId: proposal.id,
            status: proposal.status,
            cancel_requested: Boolean(session?.cancel_requested || session?.status === 'cancelled'),
            resolution: proposal.payload?.resolution || null,
          });
        }

        const runnerCompleteMatch = pathname.match(/^\/api\/runner\/sessions\/([^/]+)\/complete$/);
        if (runnerCompleteMatch && method === 'POST') {
          const sessionId = runnerCompleteMatch[1];
          const body = await readJsonBody(req);
          const quotaAlert =
            body.quotaAlert && typeof body.quotaAlert === 'object'
              ? body.quotaAlert
              : body.metadata?.quota_alert && typeof body.metadata.quota_alert === 'object'
                ? body.metadata.quota_alert
                : null;
          const completeMeta = {
            ...(body.metadata || {}),
            ...(quotaAlert ? { quota_alert: quotaAlert } : {}),
          };
          const session = await store.completeSession(sessionId, {
            status: body.status || 'completed',
            exitCode: body.exitCode ?? 0,
            externalSessionId: body.externalSessionId ?? body.external_session_id ?? '',
            agyConversationId: body.agyConversationId || '',
            model: body.model || '',
            reasoningEffort: body.reasoningEffort ?? body.reasoning_effort ?? body.effort ?? '',
            usage: body.usage || null,
            numTurns: body.numTurns || 0,
            durationMs: body.durationMs || 0,
            metadata: completeMeta,
            busAnswer: typeof body.finalMessage === 'string' ? body.finalMessage : '',
          });
          if (!session) {
            return sendJson(res, 404, { error: 'Session not found.' });
          }

          // Idempotent retry / late completion guard: never duplicate final messages or proposals
          if (session.alreadyFinal) {
            notifyPermissionWaiters(null, session.id);
            notifySessionWaiters(session.id);
            hub.emitItem(session.item_id, 'session_update', { session });
            hub.emitGlobal('runner_updated', { sessionId: session.id });
            return sendJson(res, 200, { ok: true, session, proposal: null, alreadyFinal: true });
          }

          const isEphemeralAsk = isEphemeralAskSession(session);
          const harnessLabel = session.harness || DEFAULT_HARNESS_ID;
          let failoverOptions = [];
          if (quotaAlert) {
            try {
              const { quota } = await resolveQuotaContext();
              failoverOptions = recommendFailoverHarnesses(quota.harnesses, harnessLabel);
            } catch {
              failoverOptions = [];
            }
          }

          // Persist final assistant message if provided and not already posted
          let quotaAlertMessagePosted = false;
          if (body.finalMessage && String(body.finalMessage).trim()) {
            const isAgentAnswer = isEphemeralAsk || body.messageKind === 'agent_answer';
            const isQuotaAlertMsg =
              !isAgentAnswer && Boolean(quotaAlert && body.messageKind === 'quota_alert');
            const finalContent = isAgentAnswer
              ? truncateBusAnswer(body.finalMessage, MAX_BUS_ANSWER_CHARS)
              : String(body.finalMessage).trim();
            const msg = await store.addMessage({
              itemId: session.item_id,
              sessionId: session.id,
              senderType: isQuotaAlertMsg ? 'system' : 'agent',
              senderName:
                body.author ||
                (session.action === 'orchestrate' ? `${harnessLabel}-orchestrator` : harnessLabel),
              kind: isAgentAnswer
                ? 'agent_answer'
                : body.messageKind || (session.action === 'plan' ? 'plan' : 'text'),
              content: finalContent,
              metadata: {
                action: session.action,
                harness: harnessLabel,
                model: session.model || undefined,
                effort: session.reasoning_effort || undefined,
                usage: session.usage,
                duration_ms: session.duration_ms,
                num_turns: session.num_turns,
                denied_actions: body.deniedActions || [],
                ...(isAgentAnswer
                  ? {
                      ephemeral: isEphemeralAsk || undefined,
                      bus_kind: 'agent_answer',
                      correlation_id: session.metadata?.correlation_id || undefined,
                      source_session_id: session.metadata?.source_session_id || undefined,
                      source_item_id: session.metadata?.source_item_id || undefined,
                      source_project: session.metadata?.source_project || undefined,
                      hop_count: session.metadata?.hop_count,
                    }
                  : {}),
                ...(isQuotaAlertMsg
                  ? {
                      quota_alert: quotaAlert,
                      failover_options: failoverOptions,
                    }
                  : {}),
              },
              skipSupersede: isAgentAnswer,
            });
            if (isQuotaAlertMsg) quotaAlertMessagePosted = true;
            hub.emitItem(session.item_id, 'message', { message: msg });
          }

          if (quotaAlert && !quotaAlertMessagePosted && !isEphemeralAsk) {
            const alertMsg = await store.addMessage({
              itemId: session.item_id,
              sessionId: session.id,
              senderType: 'system',
              senderName: 'Handoff Quota Monitor',
              kind: 'quota_alert',
              content: quotaAlert.message || quotaAlert.title || 'Harness quota/rate limit reached.',
              metadata: {
                action: session.action,
                harness: harnessLabel,
                model: session.model || undefined,
                effort: session.reasoning_effort || undefined,
                quota_alert: quotaAlert,
                failover_options: failoverOptions,
              },
            });
            hub.emitItem(session.item_id, 'message', { message: alertMsg });
          }

          if (quotaAlert) {
            hub.emitItem(session.item_id, 'quota_alert', {
              sessionId: session.id,
              alert: quotaAlert,
              failoverOptions,
            });
            hub.emitGlobal('quota_updated', {
              harness: harnessLabel,
              sessionId: session.id,
              alert: quotaAlert,
            });
          }

          // Optionally auto-create a DB proposal (strictly suppressed on ephemeral ask sessions)
          let proposal = null;
          if (body.createProposal && !isEphemeralAsk) {
            const pRes = await store.createProposal({
              mode: body.createProposal.mode || 'plan',
              itemId: session.item_id,
              sessionId: session.id,
              title: body.createProposal.title || '',
              summary: body.createProposal.summary || '',
              author: body.createProposal.author || 'agent:agy',
              payload: body.createProposal.payload || {},
              postChatMessage: body.createProposal.postChatMessage !== false,
            });
            proposal = pRes.proposal;
            hub.emitItem(session.item_id, 'proposal_update', { proposal });
            if (pRes.message) {
              hub.emitItem(session.item_id, 'message', { message: pRes.message });
            }
            hub.emitGlobal('proposal_updated', { proposal });
          }

          // Deterministic auto-close for verified action=merge completion (single ticket + batch_items)
          let autoClosedItems = [];
          if (
            session.action === 'merge' &&
            session.status === 'completed' &&
            body.autoClose?.verified === true &&
            typeof store.autoCloseMergedItems === 'function'
          ) {
            const closeRes = await store.autoCloseMergedItems({
              sessionId: session.id,
              note: body.autoClose.note || '',
              codeBranch: body.autoClose.sourceBranch || '',
              codePr: body.autoClose.codePr || '',
              author: body.autoClose.author || `agent:${harnessLabel}`,
              verification: completeMeta.merge_verification || null,
            });
            autoClosedItems = closeRes.closedItems || [];
            for (const msg of closeRes.messages || []) {
              if (msg?.item_id) hub.emitItem(msg.item_id, 'message', { message: msg });
            }
            for (const sp of closeRes.supersededProposals || []) {
              if (sp?.item_id) hub.emitItem(sp.item_id, 'proposal_update', { proposal: sp });
              hub.emitGlobal('proposal_updated', { proposal: sp });
            }
            for (const closed of autoClosedItems) {
              if (closed?.id && closed.id !== session.item_id) {
                hub.emitGlobal('item_updated', { item: closed });
              }
            }
          }

          const item = await store.getItem(session.item_id);
          notifyPermissionWaiters(null, session.id);
          notifySessionWaiters(session.id);
          for (const pid of session.cancelledProposalIds || []) {
            notifyPermissionWaiters(pid, session.id);
            const prop = await store.getProposal(pid);
            if (prop) {
              hub.emitItem(session.item_id, 'proposal_update', { proposal: prop });
              hub.emitGlobal('proposal_updated', { proposal: prop });
            }
          }
          hub.emitItem(session.item_id, 'session_update', { session });
          hub.emitGlobal('item_updated', { item });
          hub.emitGlobal('runner_updated', { sessionId: session.id });
          return sendJson(res, 200, { ok: true, session, proposal, autoClosedItems });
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
          return sendJson(res, status, { error: err.message || 'Unexpected error' });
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

  server.on('upgrade', (req, socket, head) => {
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
      const authState = getAuthState(req, cfg);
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

    // ---- Browser WebSocket Upgrade (Strict CSWSH Origin + Readiness + Single-Use Ticket) ----
    const originCheck = validateWebSocketOrigin(req, {
      allowedOrigins: cfg.auth?.allowedOrigins || [],
    });
    if (!originCheck.ok) {
      if (pathname === '/api/terminal/ws') {
        console.warn(
          `[terminal] Rejected WS upgrade (${originCheck.reason}): origin=${originCheck.origin || req.headers?.origin || 'none'} expected=${originCheck.expectedOrigin || 'none'} proto=${req.headers?.['x-forwarded-proto'] || 'none'}`
        );
      }
      return rejectUpgrade(socket, 403, 'Forbidden', originCheck.error);
    }

    if (pathname !== '/api/terminal/ws') {
      return rejectUpgrade(socket, 404, 'Not Found', 'WebSocket endpoint not found.');
    }

    const authState = getAuthState(req, cfg);
    const effectiveNodeEnv = nodeEnv !== undefined ? nodeEnv : process.env.NODE_ENV;
    const readiness = checkTerminalReadiness(req, cfg, authState, {
      nodeEnv: effectiveNodeEnv,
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
      ip: getClientIp(req),
      urlObj,
    });
  });

  // Watch for runners crossing the 90s offline threshold or restart timeout so browsers update promptly
  let runnerLivenessTimer = null;
  let lastRunnerStateSig = new Map(); // runnerId -> `${is_online}:${status}:${restartState?.status || ''}`
  if (store && runnerLivenessIntervalMs > 0 && typeof store.listRunners === 'function') {
    const checkRunnerLiveness = async () => {
      try {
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
      } catch {
        // Non-fatal background liveness check
      }
    };
    runnerLivenessTimer = setInterval(checkRunnerLiveness, Math.max(1000, Number(runnerLivenessIntervalMs)));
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
    hub?.closeAll?.();
  });

  return server;
}

// Start server directly when executed as main entry point
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cfg = loadConfig();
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

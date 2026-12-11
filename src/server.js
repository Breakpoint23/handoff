import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadConfig,
  saveConfig,
  sanitizeConfigForClient,
  TOOL_ROOT,
} from './core/config.js';
import { TrackerStore } from './core/store.js';
import { getGitStatus, syncWithRemote } from './core/git.js';
import { verifyGithubConnection } from './core/github.js';
import {
  getWatcherStatus,
  readWatcherLog,
  signalWatcherWakeup,
} from './core/watcher.js';
import {
  SESSION_COOKIE_NAME,
  verifyPassword,
  signSessionToken,
  verifySessionToken,
  parseCookies,
  buildSessionCookie,
  buildClearSessionCookie,
  isRequestHttps,
  getClientIp,
  createLoginRateLimiter,
  generateSessionSecret,
} from './core/auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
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

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 2 * 1024 * 1024) {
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

function buildAgentPrompt(config, gitStatus) {
  const cliPath = path.join(TOOL_ROOT, 'bin/handoff.js');
  const ghRepo = config.githubRepo || gitStatus.githubRepoDetected || '<owner>/<trackr-data>';
  const branch = config.defaultBranch || 'main';
  return `---
name: handoff
description: >-
  Use this skill to read, log, or update bugs, feature requests, and project tasks
  in the user's centralized Handoff tracker (${ghRepo}). Activate when the user asks
  to check open issues/tasks/backlog, report a bug or feature idea, sync with Handoff,
  or propose plans, status updates, and completion notes for review.
---

# Handoff Tracker Skill

Handoff stores bugs and feature requests across all projects as Markdown files in \`${ghRepo}\` (branch \`${branch}\`, local clone: \`${config.dataDir}\`).
Agents **read** approved items from \`${branch}\` and **propose** all creations or updates via \`proposal/*\` branches + GitHub Pull Requests so the user can review and approve them in the Handoff UI.

## CLI Command
\`\`\`bash
node "${cliPath}" <command> [options]
\`\`\`

## Standard Workflow
1. **Sync latest tracker state first:**
   \`node "${cliPath}" sync\`
2. **Identify current project slug** (match by repo URL or folder name; fall back to \`general\`):
   \`node "${cliPath}" projects --json\`
3. **Read open items, details, and pending proposals** (to avoid duplicates):
   - \`node "${cliPath}" list --project <slug> --json\`
   - \`node "${cliPath}" show <ITEM-ID>\`
   - \`node "${cliPath}" proposals --json\`
4. **Propose a new bug or feature** (NEVER push directly to \`${branch}\`):
   \`node "${cliPath}" propose-create --project <slug> --type bug --title "..." --priority medium --status todo --labels "area,tag" --body "..." --author "agent" --push --pr\`
5. **Propose an update to an existing item** (always attach \`--branch\`, \`--chat-id\`, and \`--clear-dispatch\` when completing a dispatch):
   \`node "${cliPath}" propose-update <ITEM-ID> --status done --branch "<git-branch>" --chat-id "\${ANTIGRAVITY_CONVERSATION_ID:-}" --clear-dispatch --append-note "Fixed in commit <sha>. Verified with <tests>." --author "agent" --push --pr\`

## Handling User Dispatches & Mid-Run Approvals
- **\`plan\` (default — DO NOT edit code yet):** Explore read-only and propose a concise implementation plan + open questions for user approval before touching files.
- **\`work\`:** Approved to implement (single agent)! Code the solution on a branch, run tests, and submit \`propose-update\` with \`--branch\`, \`--chat-id\`, and \`--clear-dispatch\`.
- **\`orchestrate\`:** Opt-in multi-agent pipeline: optional \`flash\` explorer (skip if plan exists) -> implement on feature branch -> independent \`flash\` reviewer over \`git diff\` (max 1 fix loop) -> submit summary via \`propose-update\`.
- **\`merge\`:** Approved to merge \`code_branch\` in the local project repo — verify tests/status, merge & push (never force-push \`main\`), and report completion via \`propose-update\`.
- **\`message\`:** Carry out the user's instruction or answer their question and report back via \`propose-update\`.
- **When blocked / needing approval mid-run:** Do not guess on risky or ambiguous choices. Stop cleanly and call:
  \`node "${cliPath}" propose-update <ITEM-ID> --status in_progress --chat-id "\${ANTIGRAVITY_CONVERSATION_ID:-}" --clear-dispatch --append-note "NEEDS APPROVAL: <exact question & options>" --author "agent" --push --pr\``;
}

export function createAppServer(customConfig = null) {
  const loginLimiter = createLoginRateLimiter();
  const ephemeralSecret = generateSessionSecret();

  const resolveConfig = () => {
    if (!customConfig) return loadConfig();
    const base = loadConfig();
    return {
      ...base,
      ...customConfig,
      auth: { ...(base.auth || {}), ...(customConfig.auth || {}) },
      watcher: { ...(base.watcher || {}), ...(customConfig.watcher || {}) },
    };
  };

  const getAuthState = (req, cfg) => {
    const authEnabled = Boolean(cfg.auth && cfg.auth.passwordHash);
    if (!authEnabled) {
      return { authEnabled: false, authenticated: true, username: cfg.auth?.username || 'admin' };
    }
    const secret = cfg.auth.sessionSecret || ephemeralSecret;
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE_NAME];
    const session = verifySessionToken(token, secret);
    return {
      authEnabled: true,
      authenticated: Boolean(session),
      username: session?.u || cfg.auth.username || 'admin',
      secret,
    };
  };

  const getStore = async (cfg) => {
    const store = new TrackerStore(cfg);
    await store.ensureInitialized();
    return store;
  };

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, 'http://localhost');
    const pathname = decodeURIComponent(urlObj.pathname);
    const method = req.method || 'GET';

    // Handle API routes
    if (pathname.startsWith('/api/')) {
      const cfg = resolveConfig();
      const authState = getAuthState(req, cfg);

      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, {
          ok: true,
          mode: 'local',
          authEnabled: authState.authEnabled,
          authenticated: authState.authenticated,
          username: authState.authEnabled ? cfg.auth?.username || 'admin' : undefined,
        });
      }

      if (method === 'GET' && pathname === '/api/auth/me') {
        return sendJson(res, 200, {
          authEnabled: authState.authEnabled,
          authenticated: authState.authenticated,
          username: authState.authenticated ? authState.username : null,
        });
      }

      if (method === 'POST' && pathname === '/api/auth/login') {
        if (!authState.authEnabled) {
          return sendJson(res, 200, { ok: true, authEnabled: false, authenticated: true });
        }
        const ip = getClientIp(req);
        const rate = loginLimiter.check(ip);
        if (!rate.allowed) {
          return sendJson(
            res,
            429,
            { error: `Too many login attempts. Try again in ${rate.retryAfterSeconds}s.` },
            { 'Retry-After': String(rate.retryAfterSeconds) }
          );
        }
        try {
          const body = await readJsonBody(req);
          const expectedUser = cfg.auth?.username || 'admin';
          const providedUser = String(body.username || expectedUser).trim();
          const providedPass = String(body.password || '');
          const userOk = providedUser === expectedUser;
          const passOk = verifyPassword(providedPass, cfg.auth.passwordHash);
          if (!userOk || !passOk) {
            loginLimiter.recordFailure(ip);
            return sendJson(res, 401, { error: 'Invalid username or password.' });
          }
          loginLimiter.reset(ip);
          const token = signSessionToken(authState.secret, { username: expectedUser });
          const cookie = buildSessionCookie(token, { secure: isRequestHttps(req) });
          return sendJson(
            res,
            200,
            { ok: true, authenticated: true, username: expectedUser },
            { 'Set-Cookie': cookie }
          );
        } catch (err) {
          return sendJson(res, 400, { error: err.message || 'Invalid login request.' });
        }
      }

      if (method === 'POST' && pathname === '/api/auth/logout') {
        const cookie = buildClearSessionCookie({ secure: isRequestHttps(req) });
        return sendJson(res, 200, { ok: true, authenticated: false }, { 'Set-Cookie': cookie });
      }

      // Enforce session auth on all remaining /api/* endpoints when enabled
      if (authState.authEnabled && !authState.authenticated) {
        return sendJson(res, 401, {
          error: 'Authentication required.',
          code: 'AUTH_REQUIRED',
        });
      }

      try {
        const store = await getStore(cfg);

        if (method === 'GET' && pathname === '/api/bootstrap') {
          const [git, proposals] = await Promise.all([
            getGitStatus(cfg.dataDir),
            store.listProposals(),
          ]);
          const projects = store.getProjects();
          const items = store.listItems();
          return sendJson(res, 200, {
            config: sanitizeConfigForClient(cfg),
            git,
            projects,
            items,
            proposalsCount: proposals.filter((p) => p.source !== 'error').length,
          });
        }

        // Projects
        if (method === 'GET' && pathname === '/api/projects') {
          return sendJson(res, 200, { projects: store.getProjects() });
        }
        if (method === 'POST' && pathname === '/api/projects') {
          const body = await readJsonBody(req);
          const project = await store.createProject(body);
          return sendJson(res, 201, { project });
        }
        const projectMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
        if (projectMatch) {
          const slug = projectMatch[1];
          if (method === 'PATCH') {
            const body = await readJsonBody(req);
            const project = await store.updateProject(slug, body);
            return sendJson(res, 200, { project });
          }
          if (method === 'DELETE') {
            const result = await store.deleteProject(slug);
            return sendJson(res, 200, result);
          }
        }

        // Items
        if (method === 'GET' && pathname === '/api/items') {
          const filters = {
            project: urlObj.searchParams.get('project') || undefined,
            type: urlObj.searchParams.get('type') || undefined,
            status: urlObj.searchParams.get('status') || undefined,
            priority: urlObj.searchParams.get('priority') || undefined,
            q: urlObj.searchParams.get('q') || undefined,
          };
          return sendJson(res, 200, { items: store.listItems(filters) });
        }
        if (method === 'POST' && pathname === '/api/items') {
          const body = await readJsonBody(req);
          const item = await store.createItem(body);
          return sendJson(res, 201, { item });
        }
        const dispatchMatch = pathname.match(/^\/api\/items\/([^/]+)\/dispatch$/);
        if (dispatchMatch && method === 'POST') {
          const id = dispatchMatch[1];
          const body = await readJsonBody(req);
          const item = await store.dispatchItem(id, body);
          const woken = !body.clear ? signalWatcherWakeup(cfg.watcherPidPath) : false;
          return sendJson(res, 200, { item, watcherWoken: woken });
        }

        // Live Watcher Status & Logs (co-located VPS / local mode)
        if (method === 'GET' && pathname === '/api/watcher/status') {
          const status = getWatcherStatus({
            config: cfg,
            store,
            statePath: cfg.watcherStatePath,
            pidPath: cfg.watcherPidPath,
          });
          return sendJson(res, 200, { watcher: status });
        }
        const logMatch = pathname.match(/^\/api\/watcher\/logs\/([^/]+)$/);
        if (logMatch && method === 'GET') {
          const logId = logMatch[1];
          const log = readWatcherLog(logId, cfg.watcherLogsDir);
          return sendJson(res, 200, { log });
        }

        const itemMatch = pathname.match(/^\/api\/items\/([^/]+)$/);
        if (itemMatch) {
          const id = itemMatch[1];
          if (method === 'GET') {
            const item = store.getItem(id);
            if (!item) return sendJson(res, 404, { error: `Item "${id}" not found.` });
            return sendJson(res, 200, { item });
          }
          if (method === 'PATCH') {
            const body = await readJsonBody(req);
            const item = await store.updateItem(id, body);
            return sendJson(res, 200, { item });
          }
          if (method === 'DELETE') {
            const result = await store.deleteItem(id);
            return sendJson(res, 200, result);
          }
        }

        // Proposals (GitHub PRs & local proposal/* branches)
        if (method === 'GET' && pathname === '/api/proposals') {
          const proposals = await store.listProposals();
          return sendJson(res, 200, { proposals });
        }
        if (method === 'POST' && pathname === '/api/proposals/create') {
          const body = await readJsonBody(req);
          const result = await store.createProposal(body);
          return sendJson(res, 201, result);
        }
        if (method === 'POST' && pathname === '/api/proposals/approve') {
          const body = await readJsonBody(req);
          const result = await store.approveProposal(body);
          return sendJson(res, 200, result);
        }
        if (method === 'POST' && pathname === '/api/proposals/reject') {
          const body = await readJsonBody(req);
          const result = await store.rejectProposal(body);
          return sendJson(res, 200, result);
        }

        // Git sync & status
        if (method === 'GET' && pathname === '/api/git/status') {
          const git = await getGitStatus(cfg.dataDir);
          return sendJson(res, 200, { git });
        }
        if (method === 'POST' && pathname === '/api/git/sync') {
          const result = await syncWithRemote(cfg.dataDir, cfg.defaultBranch || 'main');
          if (!result.ok) return sendJson(res, 400, { error: result.error });
          return sendJson(res, 200, result);
        }

        // Config & GitHub check
        if (method === 'GET' && pathname === '/api/config') {
          return sendJson(res, 200, { config: sanitizeConfigForClient(cfg) });
        }
        if (method === 'PATCH' && pathname === '/api/config') {
          const body = await readJsonBody(req);
          const allowed = {};
          if (body.dataDir !== undefined) allowed.dataDir = String(body.dataDir).trim();
          if (body.githubRepo !== undefined) allowed.githubRepo = String(body.githubRepo).trim();
          if (body.githubToken !== undefined) {
            // Allow clearing token with empty string, or updating with new value
            allowed.githubToken = String(body.githubToken).trim();
          }
          if (body.defaultBranch !== undefined) {
            allowed.defaultBranch = String(body.defaultBranch).trim() || 'main';
          }
          if (body.autoCommit !== undefined) allowed.autoCommit = Boolean(body.autoCommit);
          if (body.autoPush !== undefined) allowed.autoPush = Boolean(body.autoPush);
          if (body.projectPaths !== undefined && typeof body.projectPaths === 'object') {
            allowed.projectPaths = body.projectPaths;
          }
          if (body.watcher !== undefined && typeof body.watcher === 'object') {
            allowed.watcher = body.watcher;
          }

          const updated = saveConfig(allowed);
          const nextStore = new TrackerStore(updated);
          await nextStore.ensureInitialized();
          const git = await getGitStatus(updated.dataDir);
          return sendJson(res, 200, {
            config: sanitizeConfigForClient(updated),
            git,
          });
        }
        if (method === 'POST' && pathname === '/api/github/test') {
          const body = await readJsonBody(req);
          const repo = (body.githubRepo || cfg.githubRepo || '').trim();
          const token = (body.githubToken || cfg.githubToken || '').trim();
          if (!repo || !token) {
            return sendJson(res, 400, {
              error: 'Provide both a GitHub repository (owner/repo) and a Personal Access Token.',
            });
          }
          const info = await verifyGithubConnection(repo, token);
          return sendJson(res, 200, { ok: true, repo: info });
        }

        if (method === 'GET' && pathname === '/api/agent-prompt') {
          const git = await getGitStatus(cfg.dataDir);
          return sendJson(res, 200, { prompt: buildAgentPrompt(cfg, git) });
        }

        return sendJson(res, 404, { error: 'API route not found' });
      } catch (err) {
        const status = err.status && err.status >= 400 && err.status < 600 ? err.status : 400;
        return sendJson(res, status, { error: err.message || 'Unexpected error' });
      }
    }

    // Serve static frontend files
    if (method === 'GET' || method === 'HEAD') {
      return serveStatic(res, pathname);
    }

    res.writeHead(405);
    res.end('Method Not Allowed');
  });

  return server;
}

// Start server directly when executed as main entry point
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cfg = loadConfig();
  const server = createAppServer();
  const host = process.env.HANDOFF_HOST || '127.0.0.1';
  server.listen(cfg.port, host, async () => {
    const store = new TrackerStore(cfg);
    await store.ensureInitialized();
    console.log(`\n  Handoff running at http://${host}:${cfg.port}`);
    console.log(`  Data repo: ${cfg.dataDir}\n`);
  });
}

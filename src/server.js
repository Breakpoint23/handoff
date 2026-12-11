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

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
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
  const ghRepo = config.githubRepo || gitStatus.githubRepoDetected || '<your-username>/trackr-data';
  return `You have access to my Handoff tracker stored in a private Git repository.

- Local tracker data repo: ${config.dataDir}
- GitHub tracker repo: ${ghRepo}
- CLI helper: node "${cliPath}"

Workflow:
1. Pull latest before reading:
   node "${cliPath}" sync
2. Inspect open bugs & feature requests (filter by project slug):
   node "${cliPath}" list --project <project-slug> --json
   node "${cliPath}" show <ITEM-ID>
3. NEVER push directly to ${config.defaultBranch || 'main'}. Always propose new bugs/features or status updates for my approval:
   - Propose a new bug/feature:
     node "${cliPath}" propose-create --project <slug> --type bug --title "..." --priority high --body "..." --author "agent" --push --pr
   - Propose an update to an existing item:
     node "${cliPath}" propose-update <ITEM-ID> --status done --append-note "Fixed in PR #..." --author "agent" --push --pr
   (Omit --push --pr if working locally offline; a proposal/* branch will still appear in my Handoff Approvals inbox.)`;
}

export function createAppServer(customConfig = null) {
  const getStore = async () => {
    const cfg = customConfig ? { ...loadConfig(), ...customConfig } : loadConfig();
    const store = new TrackerStore(cfg);
    await store.ensureInitialized();
    return { cfg, store };
  };

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, 'http://localhost');
    const pathname = decodeURIComponent(urlObj.pathname);
    const method = req.method || 'GET';

    // Handle API routes
    if (pathname.startsWith('/api/')) {
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, mode: 'local' });
      }
      try {
        const { cfg, store } = await getStore();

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
          return sendJson(res, 200, { item });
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

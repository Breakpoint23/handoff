/**
 * Dual-mode Storage/API adapter for the Web UI.
 * - Automatically detects the local Node server (`./api/health`) when running locally via `npm start`.
 * - Automatically switches to browser-direct GitHub REST API mode when hosted statically
 *   (GitHub Pages / Cloudflare Pages / Vercel) — or when `?mode=github` is passed in the URL.
 */
import { createGitHubAdapter } from './github-adapter.js';

async function localRequest(path, options = {}) {
  const res = await fetch(path, {
    method: options.method || 'GET',
    credentials: 'same-origin',
    headers: options.body ? { 'Content-Type': 'application/json' } : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data.code || '';
    throw err;
  }
  return data;
}

const localAdapter = {
  mode: 'local',
  isConnected: () => true,
  disconnect: () => {},
  login: (data) => localRequest('./api/auth/login', { method: 'POST', body: data }),
  logout: () => localRequest('./api/auth/logout', { method: 'POST' }),
  getWatcherStatus: () => localRequest('./api/watcher/status'),
  getWatcherLog: (id) => localRequest(`./api/watcher/logs/${encodeURIComponent(id)}`),
  bootstrap: () => localRequest('./api/bootstrap'),
  createProject: (data) => localRequest('./api/projects', { method: 'POST', body: data }),
  updateProject: (slug, data) =>
    localRequest(`./api/projects/${encodeURIComponent(slug)}`, { method: 'PATCH', body: data }),
  deleteProject: (slug) =>
    localRequest(`./api/projects/${encodeURIComponent(slug)}`, { method: 'DELETE' }),
  listItems: () => localRequest('./api/items'),
  createItem: (data) => localRequest('./api/items', { method: 'POST', body: data }),
  updateItem: (id, data) =>
    localRequest(`./api/items/${encodeURIComponent(id)}`, { method: 'PATCH', body: data }),
  dispatchItem: (id, data) =>
    localRequest(`./api/items/${encodeURIComponent(id)}/dispatch`, { method: 'POST', body: data }),
  deleteItem: (id) => localRequest(`./api/items/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  listProposals: () => localRequest('./api/proposals'),
  createProposal: (data) => localRequest('./api/proposals/create', { method: 'POST', body: data }),
  approveProposal: (data) => localRequest('./api/proposals/approve', { method: 'POST', body: data }),
  rejectProposal: (data) => localRequest('./api/proposals/reject', { method: 'POST', body: data }),
  syncGit: () => localRequest('./api/git/sync', { method: 'POST' }),
  saveConfig: (data) => localRequest('./api/config', { method: 'PATCH', body: data }),
  testGithub: (data) => localRequest('./api/github/test', { method: 'POST', body: data }),
  getAgentPrompt: () => localRequest('./api/agent-prompt'),
};

const githubAdapter = createGitHubAdapter();
let activeAdapter = localAdapter;
let serverHealth = { authEnabled: false, authenticated: true, username: 'admin' };

export function getServerHealth() {
  return serverHealth;
}

export async function initApiMode() {
  const params = new URLSearchParams(window.location.search);
  const forced = params.get('mode');
  if (forced === 'github') {
    activeAdapter = githubAdapter;
    return 'github';
  }
  if (forced === 'local') {
    activeAdapter = localAdapter;
    try {
      const res = await fetch('./api/health', { cache: 'no-store', credentials: 'same-origin' });
      if (res.ok) {
        const data = await res.json().catch(() => null);
        if (data) {
          serverHealth = {
            authEnabled: Boolean(data.authEnabled),
            authenticated: data.authenticated !== false,
            username: data.username || 'admin',
          };
        }
      }
    } catch {
      // Ignore
    }
    return 'local';
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const res = await fetch('./api/health', {
      cache: 'no-store',
      credentials: 'same-origin',
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json().catch(() => null);
      if (data && data.mode === 'local') {
        activeAdapter = localAdapter;
        serverHealth = {
          authEnabled: Boolean(data.authEnabled),
          authenticated: data.authenticated !== false,
          username: data.username || 'admin',
        };
        return 'local';
      }
    }
  } catch {
    // No local API server reachable -> static hosted mode
  }

  activeAdapter = githubAdapter;
  return 'github';
}

export function getApiMode() {
  return activeAdapter.mode;
}

export const api = {
  isConnected: () => activeAdapter.isConnected(),
  disconnect: () => activeAdapter.disconnect(),
  login: (data) => (activeAdapter.login ? activeAdapter.login(data) : Promise.resolve({ ok: true })),
  logout: () => (activeAdapter.logout ? activeAdapter.logout() : Promise.resolve({ ok: true })),
  getWatcherStatus: () =>
    activeAdapter.getWatcherStatus
      ? activeAdapter.getWatcherStatus()
      : Promise.reject(new Error('Watcher dashboard is available in VPS/local server mode.')),
  getWatcherLog: (id) =>
    activeAdapter.getWatcherLog
      ? activeAdapter.getWatcherLog(id)
      : Promise.reject(new Error('Watcher logs are available in VPS/local server mode.')),
  bootstrap: () => activeAdapter.bootstrap(),
  createProject: (data) => activeAdapter.createProject(data),
  updateProject: (slug, data) => activeAdapter.updateProject(slug, data),
  deleteProject: (slug) => activeAdapter.deleteProject(slug),
  listItems: () => activeAdapter.listItems(),
  createItem: (data) => activeAdapter.createItem(data),
  updateItem: (id, data) => activeAdapter.updateItem(id, data),
  dispatchItem: (id, data) => activeAdapter.dispatchItem(id, data),
  deleteItem: (id) => activeAdapter.deleteItem(id),
  listProposals: () => activeAdapter.listProposals(),
  createProposal: (data) => activeAdapter.createProposal(data),
  approveProposal: (data) => activeAdapter.approveProposal(data),
  rejectProposal: (data) => activeAdapter.rejectProposal(data),
  syncGit: () => activeAdapter.syncGit(),
  saveConfig: (data) => activeAdapter.saveConfig(data),
  testGithub: (data) => activeAdapter.testGithub(data),
  getAgentPrompt: () => activeAdapter.getAgentPrompt(),
};

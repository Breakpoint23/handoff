/**
 * Handoff v2 Server API + SSE Client
 */
async function request(path, options = {}) {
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

let serverHealth = { ok: true, authEnabled: false, authenticated: true, username: 'admin' };

export function getServerHealth() {
  return serverHealth;
}

export async function initApi() {
  const res = await fetch('./api/health', { cache: 'no-store', credentials: 'same-origin' });
  const data = await res.json().catch(() => ({}));
  serverHealth = {
    ok: Boolean(data.ok),
    authEnabled: Boolean(data.authEnabled),
    authenticated: data.authenticated !== false,
    username: data.username || 'admin',
  };
  return serverHealth;
}

export const api = {
  login: (data) => request('./api/auth/login', { method: 'POST', body: data }),
  logout: () => request('./api/auth/logout', { method: 'POST' }),
  get2faStatus: () => request('./api/auth/2fa/status'),
  enroll2fa: (data) => request('./api/auth/2fa/enroll', { method: 'POST', body: data }),
  verify2faEnrollment: (data) =>
    request('./api/auth/2fa/verify-enrollment', { method: 'POST', body: data }),
  regenerate2faRecoveryCodes: (data) =>
    request('./api/auth/2fa/recovery-codes/regenerate', { method: 'POST', body: data }),
  disable2fa: (data) => request('./api/auth/2fa/disable', { method: 'POST', body: data }),
  getTerminalReadiness: () => request('./api/auth/terminal-readiness'),
  requestTerminalTicket: (data) =>
    request('./api/auth/terminal-ticket', { method: 'POST', body: data }),
  getTerminalStatus: () => request('./api/terminal/status'),
  listTerminalSessions: ({ limit = 30, runnerId = '', status = '' } = {}) => {
    const params = new URLSearchParams();
    if (limit) params.set('limit', String(limit));
    if (runnerId) params.set('runnerId', String(runnerId));
    if (status) params.set('status', String(status));
    const qs = params.toString();
    return request(`./api/terminal/sessions${qs ? `?${qs}` : ''}`);
  },
  bootstrap: () => request('./api/bootstrap'),

  createProject: (data) => request('./api/projects', { method: 'POST', body: data }),
  updateProject: (slug, data) =>
    request(`./api/projects/${encodeURIComponent(slug)}`, { method: 'PATCH', body: data }),
  deleteProject: (slug) =>
    request(`./api/projects/${encodeURIComponent(slug)}`, { method: 'DELETE' }),
  provisionProject: (slug, data = {}) =>
    request(`./api/projects/${encodeURIComponent(slug)}/provision`, { method: 'POST', body: data }),
  listProjectProvisions: (slug) =>
    request(`./api/projects/${encodeURIComponent(slug)}/provisions`),

  listItems: () => request('./api/items'),
  createItem: (data) => request('./api/items', { method: 'POST', body: data }),
  updateItem: (id, data) =>
    request(`./api/items/${encodeURIComponent(id)}`, { method: 'PATCH', body: data }),
  deleteItem: (id) =>
    request(`./api/items/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  // Live Chat & Sessions
  getItemChat: (id, { limit } = {}) => {
    const qs = limit ? `?limit=${encodeURIComponent(limit)}` : '';
    return request(`./api/items/${encodeURIComponent(id)}/chat${qs}`);
  },
  getItemMessages: (id, { before = 0, after = 0, limit = 200 } = {}) => {
    const params = new URLSearchParams();
    if (before > 0) params.set('before', String(before));
    if (after > 0) params.set('after', String(after));
    if (limit > 0) params.set('limit', String(limit));
    const qs = params.toString();
    return request(`./api/items/${encodeURIComponent(id)}/messages${qs ? `?${qs}` : ''}`);
  },
  getProjectAgent: (slug) =>
    request(`./api/projects/${encodeURIComponent(slug || 'general')}/agent`),
  resetItemChat: (id) =>
    request(`./api/items/${encodeURIComponent(id)}/reset-chat`, { method: 'POST' }),
  sendItemMessage: (id, data) =>
    request(`./api/items/${encodeURIComponent(id)}/messages`, { method: 'POST', body: data }),
  cancelSession: (sessionId) =>
    request(`./api/sessions/${encodeURIComponent(sessionId)}/cancel`, { method: 'POST' }),

  // Agent Dispatch Policy & Harness Settings
  getAgentPolicy: () => request('./api/settings/agent-policy'),
  updateAgentPolicy: (data) =>
    request('./api/settings/agent-policy', { method: 'PUT', body: data }),
  getHarnesses: () => request('./api/harnesses'),
  getHarnessSettings: () => request('./api/settings/harness'),
  updateHarnessSettings: (data) =>
    request('./api/settings/harness', { method: 'PUT', body: data }),

  // DB-Native Proposals
  listProposals: (status = 'pending') =>
    request(`./api/proposals?status=${encodeURIComponent(status)}`),
  createProposal: (data) => request('./api/proposals', { method: 'POST', body: data }),
  approveProposal: (id, data = {}) =>
    request(`./api/proposals/${encodeURIComponent(id)}/approve`, { method: 'POST', body: data }),
  rejectProposal: (id, data = {}) =>
    request(`./api/proposals/${encodeURIComponent(id)}/reject`, { method: 'POST', body: data }),

  // Runners, Quota & Telemetry
  getRunnerDashboard: () => request('./api/runners/dashboard'),
  restartRunner: (id, data = {}) =>
    request(`./api/runners/${encodeURIComponent(id)}/restart`, { method: 'POST', body: data }),
  getQuota: () => request('./api/quota'),
  getUsageSummary: ({ days = 7, range = '', project = '', harness = '', includeSubagents = false } = {}) => {
    const params = new URLSearchParams();
    if (range) params.set('range', String(range));
    else if (days) params.set('days', String(days));
    if (project) params.set('project', String(project));
    if (harness) params.set('harness', String(harness));
    if (includeSubagents) params.set('includeSubagents', 'true');
    const qs = params.toString();
    return request(`./api/usage/summary${qs ? `?${qs}` : ''}`);
  },
  getAgentPrompt: () => request('./api/agent-prompt'),
};

export function connectGlobalStream(handlers = {}) {
  const es = new EventSource('./api/events');
  let openedOnce = false;
  es.addEventListener('open', () => {
    if (openedOnce && typeof handlers.onReconnect === 'function') {
      handlers.onReconnect();
    }
    openedOnce = true;
  });
  for (const [ev, fn] of Object.entries(handlers)) {
    if (ev === 'onReconnect' || typeof fn !== 'function') continue;
    es.addEventListener(ev, (e) => {
      try {
        fn(JSON.parse(e.data));
      } catch {
        // Ignore malformed SSE payload
      }
    });
  }
  return es;
}

export function connectItemStream(itemId, handlers = {}) {
  const es = new EventSource(`./api/items/${encodeURIComponent(itemId)}/stream`);
  let openedOnce = false;
  es.addEventListener('open', () => {
    if (openedOnce && typeof handlers.onReconnect === 'function') {
      handlers.onReconnect();
    }
    openedOnce = true;
  });
  for (const [ev, fn] of Object.entries(handlers)) {
    if (ev === 'onReconnect' || typeof fn !== 'function') continue;
    es.addEventListener(ev, (e) => {
      try {
        fn(JSON.parse(e.data));
      } catch {
        // Ignore malformed SSE payload
      }
    });
  }
  return es;
}

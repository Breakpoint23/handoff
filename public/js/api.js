/**
 * Handoff v2 Server API + SSE Client
 */
let unauthorizedHandler = null;

export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = typeof fn === 'function' ? fn : null;
}

async function request(path, options = {}) {
  const method = String(options.method || 'GET').toUpperCase();
  const headers = {};
  if (options.headers && typeof options.headers === 'object') {
    for (const [k, v] of Object.entries(options.headers)) {
      if (v !== undefined && v !== null && v !== '') headers[k] = String(v);
    }
  }
  if (options.body) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    headers['X-Handoff-CSRF'] = '1';
  }
  const res = await fetch(path, {
    method,
    cache: 'no-store',
    credentials: 'same-origin',
    headers: Object.keys(headers).length > 0 ? headers : undefined,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && data.code === 'AUTH_REQUIRED' && !path.includes('/api/auth/login')) {
      unauthorizedHandler?.(data);
    }
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data.code || '';
    err.data = data;
    if (data.note_path !== undefined) err.note_path = data.note_path;
    if (data.expected_rev_sha !== undefined) err.expected_rev_sha = data.expected_rev_sha;
    if (data.current_rev_sha !== undefined) err.current_rev_sha = data.current_rev_sha;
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
    username: data.username || (data.authenticated === false ? '' : 'admin'),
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
  updateTerminalSecurity: (data) =>
    request('./api/auth/terminal-security', { method: 'PUT', body: data }),
  revokeTerminalGrace: () =>
    request('./api/auth/terminal-grace/revoke', { method: 'POST' }),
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
  updateItemChatPreferences: (id, data) =>
    request(`./api/items/${encodeURIComponent(id)}/chat-preferences`, { method: 'PUT', body: data }),
  sendItemMessage: (id, data) =>
    request(`./api/items/${encodeURIComponent(id)}/messages`, { method: 'POST', body: data }),
  dispatchItem: (id, data) =>
    request(`./api/items/${encodeURIComponent(id)}/dispatch`, { method: 'POST', body: data }),
  cancelSession: (sessionId) =>
    request(`./api/sessions/${encodeURIComponent(sessionId)}/cancel`, { method: 'POST' }),

  // Agent Dispatch Policy, Harness & Model Policy Settings
  getAgentPolicy: () => request('./api/settings/agent-policy'),
  updateAgentPolicy: (data) =>
    request('./api/settings/agent-policy', { method: 'PUT', body: data }),
  getHarnesses: () => request('./api/harnesses'),
  getHarnessSettings: () => request('./api/settings/harness'),
  updateHarnessSettings: (data) =>
    request('./api/settings/harness', { method: 'PUT', body: data }),
  getModelSettings: () => request('./api/settings/models'),
  updateModelSettings: (data) =>
    request('./api/settings/models', { method: 'PUT', body: data }),
  getWorktreeSettings: () => request('./api/settings/worktrees'),
  updateWorktreeSettings: (data) =>
    request('./api/settings/worktrees', { method: 'PUT', body: data }),

  // DB-Native Proposals
  listProposals: (status = 'pending') =>
    request(`./api/proposals?status=${encodeURIComponent(status)}`),
  createProposal: (data) => request('./api/proposals', { method: 'POST', body: data }),
  approveProposal: (id, data = {}) => {
    const body = data && typeof data === 'object' ? { ...data } : {};
    if (
      body.clarifyAnswers !== undefined &&
      (typeof body.clarifyAnswers !== 'object' || body.clarifyAnswers === null || Array.isArray(body.clarifyAnswers))
    ) {
      delete body.clarifyAnswers;
    }
    if (body.stopClarifying !== undefined) {
      body.stopClarifying = Boolean(body.stopClarifying);
    }
    return request(`./api/proposals/${encodeURIComponent(id)}/approve`, { method: 'POST', body });
  },
  rejectProposal: (id, data = {}) =>
    request(`./api/proposals/${encodeURIComponent(id)}/reject`, { method: 'POST', body: data }),
  dismissStaleProposals: (data = {}) =>
    request('./api/proposals/dismiss-stale', { method: 'POST', body: data }),

  // Runners, Quota & Telemetry
  getRunnerDashboard: () => request('./api/runners/dashboard'),
  listDiscoveredRepos: () => request('./api/repos/discovered'),
  importDiscoveredRepos: (repos) =>
    request('./api/repos/import', { method: 'POST', body: { repos } }),
  restartRunner: (id, data = {}) =>
    request(`./api/runners/${encodeURIComponent(id)}/restart`, { method: 'POST', body: data }),
  listPairingTokens: () => request('./api/pairing-tokens'),
  createPairingToken: (data = {}) =>
    request('./api/pairing-tokens', { method: 'POST', body: data }),
  revokePairingToken: (id) =>
    request(`./api/pairing-tokens/${encodeURIComponent(id)}/revoke`, { method: 'POST' }),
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

  // QA Workbench & Living Functionality Tree (FEAT-096)
  getQaOverview: () => request('./api/qa/overview'),
  getProjectQa: (slug, { runsLimit, findingsLimit, qaMessagesLimit, status, tier, moduleId } = {}) => {
    const params = new URLSearchParams();
    if (runsLimit) params.set('runsLimit', String(runsLimit));
    if (findingsLimit) params.set('findingsLimit', String(findingsLimit));
    if (qaMessagesLimit) params.set('qaMessagesLimit', String(qaMessagesLimit));
    if (status) params.set('status', String(status));
    if (tier) params.set('tier', String(tier));
    if (moduleId) params.set('moduleId', String(moduleId));
    const qs = params.toString();
    return request(`./api/projects/${encodeURIComponent(slug)}/qa${qs ? `?${qs}` : ''}`);
  },
  triggerQaBugHunt: (slug, data = {}) =>
    request(`./api/projects/${encodeURIComponent(slug)}/qa/bug-hunt`, { method: 'POST', body: data }),
  triageQaFinding: (slug, findingId, data = {}) =>
    request(
      `./api/projects/${encodeURIComponent(slug)}/qa/findings/${encodeURIComponent(findingId)}/triage`,
      { method: 'POST', body: data }
    ),
  createQaComment: (slug, data = {}) =>
    request(`./api/projects/${encodeURIComponent(slug)}/qa/comments`, { method: 'POST', body: data }),
  deleteQaComment: (slug, commentId) =>
    request(
      `./api/projects/${encodeURIComponent(slug)}/qa/comments/${encodeURIComponent(commentId)}`,
      { method: 'DELETE' }
    ),
  applyQaTree: (slug, data = {}) =>
    request(`./api/projects/${encodeURIComponent(slug)}/qa/tree/apply`, {
      method: 'POST',
      body: data,
    }),

  // Unified Obsidian Knowledge Vault & Graph (FEAT-118)
  getKnowledgeStatus: (vaultId = 'default') =>
    request(`./api/knowledge/vault/status?vaultId=${encodeURIComponent(vaultId)}`),
  initKnowledgeVault: (data = {}) =>
    request('./api/knowledge/vault/init', { method: 'POST', body: data }),
  updateKnowledgeVaultSettings: (data = {}) =>
    request('./api/knowledge/vault/settings', { method: 'PUT', body: data }),
  listKnowledgeNotes: ({ project = '', zone = '', limit = 500, offset = 0 } = {}) => {
    const params = new URLSearchParams();
    if (project && project !== 'all') params.set('project', String(project));
    if (zone) params.set('zone', String(zone));
    if (limit) params.set('limit', String(limit));
    if (offset) params.set('offset', String(offset));
    const qs = params.toString();
    return request(`./api/knowledge/notes${qs ? `?${qs}` : ''}`);
  },
  getKnowledgeNote: (notePath) =>
    request(`./api/knowledge/note?path=${encodeURIComponent(notePath)}`),
  createKnowledgeNote: (data, { ifNoneMatch = '' } = {}) =>
    request('./api/knowledge/notes', {
      method: 'POST',
      body: data,
      headers: ifNoneMatch ? { 'If-None-Match': ifNoneMatch } : undefined,
    }),
  saveKnowledgeNote: (notePath, data = {}, { ifMatch = '' } = {}) =>
    request(`./api/knowledge/notes?path=${encodeURIComponent(notePath)}`, {
      method: 'PUT',
      body: { ...data, path: notePath },
      headers: ifMatch ? { 'If-Match': ifMatch } : undefined,
    }),
  deleteKnowledgeNote: (notePath, { ifMatch = '' } = {}) =>
    request(`./api/knowledge/notes?path=${encodeURIComponent(notePath)}`, {
      method: 'DELETE',
      headers: ifMatch ? { 'If-Match': ifMatch } : undefined,
    }),
  queryKnowledge: ({
    q = '',
    project = '',
    kind = '',
    seedIds = '',
    limit = 20,
    maxDepth = 2,
    maxNodes = undefined,
    maxEdges = undefined,
  } = {}) => {
    const params = new URLSearchParams();
    if (q) params.set('q', String(q));
    if (project && project !== 'all') params.set('project', String(project));
    if (kind) params.set('kind', String(kind));
    if (seedIds) {
      const val = Array.isArray(seedIds) ? seedIds.join(',') : String(seedIds);
      if (val) params.set('seedIds', val);
    }
    if (limit) params.set('limit', String(limit));
    if (maxDepth !== undefined) params.set('maxDepth', String(maxDepth));
    if (maxNodes !== undefined) params.set('maxNodes', String(maxNodes));
    if (maxEdges !== undefined) params.set('maxEdges', String(maxEdges));
    const qs = params.toString();
    return request(`./api/knowledge/query${qs ? `?${qs}` : ''}`);
  },
  autocompleteKnowledge: ({ type = 'all', q = '', project = '', limit = 20 } = {}) => {
    const params = new URLSearchParams();
    if (type) params.set('type', String(type));
    if (q) params.set('q', String(q));
    if (project && project !== 'all') params.set('project', String(project));
    if (limit) params.set('limit', String(limit));
    const qs = params.toString();
    return request(`./api/knowledge/autocomplete${qs ? `?${qs}` : ''}`);
  },
  getKnowledgeImpact: ({ target = '', project = '', maxDepth = 2 } = {}) => {
    const params = new URLSearchParams();
    if (target) params.set('target', String(target));
    if (project && project !== 'all') params.set('project', String(project));
    if (maxDepth !== undefined) params.set('maxDepth', String(maxDepth));
    const qs = params.toString();
    return request(`./api/knowledge/impact${qs ? `?${qs}` : ''}`);
  },
};

function createResilientEventSource(url, handlers = {}) {
  let es = null;
  let closedByUser = false;
  let openedOnce = false;
  let reconnectTimer = null;
  let backoffMs = 1500;

  const clearReconnectTimer = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const connect = () => {
    if (closedByUser) return;
    clearReconnectTimer();
    if (es) {
      try {
        es.close();
      } catch {
        // Ignore
      }
    }
    const current = new EventSource(url);
    es = current;

    current.addEventListener('open', () => {
      if (es !== current) return;
      backoffMs = 1500;
      if (openedOnce && typeof handlers.onReconnect === 'function') {
        handlers.onReconnect();
      }
      openedOnce = true;
    });

    current.addEventListener('error', () => {
      if (es !== current || closedByUser) return;
      // Browser auto-retries when readyState === CONNECTING, but stops permanently on CLOSED (e.g. 502/503/401)
      if (current.readyState === EventSource.CLOSED) {
        clearReconnectTimer();
        const delay = backoffMs;
        backoffMs = Math.min(20_000, Math.round(backoffMs * 1.8));
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          connect();
        }, delay);
      }
    });

    for (const [ev, fn] of Object.entries(handlers)) {
      if (ev === 'onReconnect' || typeof fn !== 'function') continue;
      current.addEventListener(ev, (e) => {
        if (es !== current) return;
        try {
          fn(JSON.parse(e.data));
        } catch {
          // Ignore malformed SSE payload
        }
      });
    }
  };

  connect();

  return {
    close() {
      closedByUser = true;
      clearReconnectTimer();
      if (es) {
        try {
          es.close();
        } catch {
          // Ignore
        }
        es = null;
      }
    },
    isClosed() {
      return closedByUser || !es || es.readyState === EventSource.CLOSED;
    },
    reconnect() {
      if (closedByUser) return;
      backoffMs = 1500;
      connect();
    },
  };
}

export function connectGlobalStream(handlers = {}) {
  return createResilientEventSource('./api/events', handlers);
}

export function connectItemStream(itemId, handlers = {}) {
  return createResilientEventSource(`./api/items/${encodeURIComponent(itemId)}/stream`, handlers);
}

export function connectMultiItemStream(itemIds = [], handlers = {}) {
  const ids = [];
  const seen = new Set();
  for (const rawId of Array.isArray(itemIds) ? itemIds : []) {
    const clean = String(rawId || '').trim().toUpperCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    ids.push(clean);
  }
  if (ids.length === 0) {
    return {
      close() {},
      isClosed() {
        return true;
      },
      reconnect() {},
    };
  }
  const qs = ids.map((id) => encodeURIComponent(id)).join(',');
  return createResilientEventSource(`./api/items/stream?ids=${qs}`, handlers);
}

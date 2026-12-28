/**
 * Pure-HTTP Handoff board, proposal, and dispatch operations shared by
 * `bin/handoff.js` and the stdio MCP server (FEAT-049).
 *
 * Invariants:
 * - Zero runner, harness, ACP, git, stream-parser, or database imports.
 * - Zero stdout/stderr side effects.
 */

function cleanStr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export async function listProjects(api) {
  return api.request('/api/projects');
}

export async function listItems(api, { project, type, status, priority, q } = {}) {
  const qs = new URLSearchParams();
  if (project) qs.set('project', String(project));
  if (type) qs.set('type', String(type));
  if (status) qs.set('status', String(status));
  if (priority) qs.set('priority', String(priority));
  if (q) qs.set('q', String(q));
  const suffix = qs.toString() ? `?${qs}` : '';
  return api.request(`/api/items${suffix}`);
}

export async function getItemChat(api, id) {
  const itemId = String(id || '').trim();
  if (!itemId) {
    throw new Error('Item ID is required.');
  }
  return api.request(`/api/items/${encodeURIComponent(itemId)}/chat`);
}

export async function getStatus(api) {
  return api.request('/api/runners/dashboard');
}

export async function listProposals(api, { status = 'pending' } = {}) {
  const effectiveStatus = String(status || 'pending').trim() || 'pending';
  return api.request(`/api/proposals?status=${encodeURIComponent(effectiveStatus)}`);
}

export async function proposeCreate(api, opts = {}) {
  const title = typeof opts.title === 'string' ? opts.title.trim() : String(opts.title || '').trim();
  if (!title) {
    throw new Error('title is required for proposeCreate.');
  }
  return api.request('/api/proposals', {
    method: 'POST',
    body: {
      mode: 'create',
      itemId: opts.itemId || opts.fromItemId || null,
      project: opts.project || 'general',
      type: opts.type || 'bug',
      title: opts.title,
      status: opts.status || 'todo',
      priority: opts.priority || 'medium',
      labels: opts.labels ?? '',
      codeBranch: opts.codeBranch,
      codePr: opts.codePr,
      chatId: opts.chatId,
      body: opts.body || '',
      author: opts.author || 'agent',
      sessionId: opts.sessionId || null,
    },
  });
}

export async function proposeUpdate(api, opts = {}) {
  const itemId = String(opts.itemId || '').trim();
  if (!itemId) {
    throw new Error('itemId is required for proposeUpdate.');
  }
  return api.request('/api/proposals', {
    method: 'POST',
    body: {
      mode: opts.mode || 'update',
      itemId,
      project: opts.project,
      type: opts.type,
      title: opts.title,
      status: opts.status,
      priority: opts.priority,
      labels: opts.labels,
      codeBranch: opts.codeBranch,
      codePr: opts.codePr,
      chatId: opts.chatId,
      body: opts.body,
      appendNote: opts.appendNote,
      author: opts.author || 'agent',
      sessionId: opts.sessionId || null,
    },
  });
}

export async function proposeDispatch(api, opts = {}) {
  const targetItemId = String(opts.targetItemId || '').trim();
  if (!targetItemId) {
    throw new Error('targetItemId is required for proposeDispatch.');
  }
  const itemId = String(opts.fromItemId || opts.itemId || targetItemId).trim();
  return api.request('/api/proposals', {
    method: 'POST',
    body: {
      mode: 'dispatch',
      itemId,
      targetItemId,
      action: opts.action || 'plan',
      message: opts.message || '',
      harness: opts.harness || '',
      model: opts.model || '',
      effort: cleanStr(opts.effort),
      targetRunnerId:
        typeof opts.targetRunnerId === 'string'
          ? opts.targetRunnerId.trim()
          : opts.targetRunnerId,
      deliveryPolicy: opts.deliveryPolicy || undefined,
      batchItems: opts.batchItems || undefined,
      summary: opts.summary || '',
      author: opts.author || 'agent:project',
      sessionId: opts.sessionId || null,
    },
  });
}

export async function proposeMerge(api, opts = {}) {
  const itemId = String(opts.itemId || '').trim();
  if (!itemId) {
    throw new Error('itemId is required for proposeMerge.');
  }
  const changeMap = opts.changeMap && typeof opts.changeMap === 'object' ? opts.changeMap : null;
  return api.request('/api/proposals', {
    method: 'POST',
    body: {
      mode: 'merge',
      itemId,
      title: cleanStr(opts.title),
      summary: cleanStr(opts.summary),
      codeBranch: cleanStr(opts.codeBranch) || undefined,
      targetBranch: cleanStr(opts.targetBranch) || undefined,
      codePr: cleanStr(opts.codePr) || undefined,
      batchItems: Array.isArray(opts.batchItems)
        ? opts.batchItems
        : cleanStr(opts.batchItems) || undefined,
      verification: cleanStr(opts.verification) || undefined,
      chatId: cleanStr(opts.chatId) || undefined,
      ...(changeMap ? { changeMap } : {}),
      author: cleanStr(opts.author) || 'agent',
      sessionId: opts.sessionId || null,
    },
  });
}

export async function dispatchItem(api, opts = {}) {
  const itemId = String(opts.itemId || '').trim();
  if (!itemId) {
    throw new Error('itemId is required for dispatchItem.');
  }
  const fromItemId = String(opts.fromItemId || '').trim();
  const effectiveFromItemId =
    fromItemId && fromItemId.toLowerCase() !== itemId.toLowerCase()
      ? fromItemId
      : undefined;
  return api.request(`/api/items/${encodeURIComponent(itemId)}/dispatch`, {
    method: 'POST',
    body: {
      action: opts.action || 'plan',
      message: opts.message || '',
      codeBranch: opts.codeBranch,
      codePr: opts.codePr,
      chatId: opts.chatId,
      harness: opts.harness || '',
      model: opts.model || '',
      effort: cleanStr(opts.effort),
      targetRunnerId:
        typeof opts.targetRunnerId === 'string'
          ? opts.targetRunnerId.trim()
          : opts.targetRunnerId,
      deliveryPolicy: opts.deliveryPolicy || undefined,
      author: opts.author || undefined,
      fromItemId: effectiveFromItemId,
      sessionId: opts.sessionId || null,
    },
  });
}

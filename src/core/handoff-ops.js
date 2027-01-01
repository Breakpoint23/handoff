/**
 * Pure-HTTP Handoff board, proposal, and dispatch operations shared by
 * `bin/handoff.js` and the stdio MCP server (FEAT-049).
 *
 * Invariants:
 * - Zero runner, harness, ACP, git, stream-parser, or database imports.
 * - Zero stdout/stderr side effects.
 */

import { getQaAgentItemId, slugify } from './markdown.js';
import { inferVaultZoneAndProject, normalizeVaultPath } from './knowledge/markdown-graph.js';
import { containsSecrets } from './secret-redaction.js';

function cleanStr(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function cleanPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : undefined;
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
  const metadata = cleanPlainObject(opts.metadata);
  const pipelineProfile = cleanStr(opts.pipelineProfile ?? opts.pipeline_profile);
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
      ...(pipelineProfile ? { pipelineProfile } : {}),
      batchItems: opts.batchItems || undefined,
      ...(typeof opts.sandbox === 'boolean' ? { sandbox: opts.sandbox } : {}),
      ...(metadata ? { metadata } : {}),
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
  const metadata = cleanPlainObject(opts.metadata);
  const pipelineProfile = cleanStr(opts.pipelineProfile ?? opts.pipeline_profile);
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
      ...(pipelineProfile ? { pipelineProfile } : {}),
      ...(typeof opts.sandbox === 'boolean' ? { sandbox: opts.sandbox } : {}),
      ...(metadata ? { metadata } : {}),
      author: opts.author || undefined,
      fromItemId: effectiveFromItemId,
      sessionId: opts.sessionId || null,
    },
  });
}

function cleanStringList(value) {
  const arr = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(',')
      : [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const clean = cleanStr(item);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/**
 * Dispatch (or propose when `--propose` is set or direct dispatch returns HTTP 403)
 * a dedicated read-only Bug-Hunt QA sweep targeting `QA-<SLUG>`.
 */
export async function dispatchBugHunt(
  api,
  {
    projectSlug,
    message = '',
    modules = [],
    nodes = [],
    scopeNodeIds = [],
    lenses = [],
    propose = false,
    harness = '',
    model = '',
    effort = '',
    targetRunnerId = undefined,
    fromItemId = '',
    author = 'user',
    sessionId = null,
  } = {}
) {
  const rawSlug = String(projectSlug || '').trim();
  const slug = rawSlug ? slugify(rawSlug) : '';
  if (!slug || slug === 'general') {
    throw new Error(
      'Bug-hunt requires a concrete project slug (not "general"), e.g.: handoff bug-hunt handoff.'
    );
  }
  const cleanScopes = cleanStringList([
    ...cleanStringList(modules),
    ...cleanStringList(nodes),
    ...cleanStringList(scopeNodeIds),
  ]);
  const cleanLenses = cleanStringList(lenses);
  const targetItemId = getQaAgentItemId(slug);
  const hasFeatureScopes = cleanScopes.some((s) => s.includes('/'));
  const scopeDesc = [
    cleanScopes.length > 0
      ? `${hasFeatureScopes ? 'targets' : 'modules'} [${cleanScopes.join(', ')}]`
      : 'all configured surfaces',
    cleanLenses.length > 0 ? `lenses [${cleanLenses.join(', ')}]` : '',
  ]
    .filter(Boolean)
    .join(' with ');
  const sweepMessage =
    cleanStr(message) ||
    `Run an adversarial Bug-Hunt QA sweep for project "${slug}" across ${scopeDesc} and report verified findings.`;
  const bugHuntMetadata = {
    qa_mode: 'bug-hunt',
    ...(cleanScopes.length > 0 ? { qa_modules: cleanScopes } : {}),
    ...(cleanLenses.length > 0 ? { qa_lenses: cleanLenses } : {}),
  };

  const submitProposal = async (fallbackReason = '') => {
    const proposalRes = await proposeDispatch(api, {
      fromItemId: cleanStr(fromItemId) || targetItemId,
      targetItemId,
      action: 'message',
      message: sweepMessage,
      harness: cleanStr(harness),
      model: cleanStr(model),
      effort: cleanStr(effort),
      targetRunnerId,
      sandbox: true,
      metadata: bugHuntMetadata,
      summary: `Proposed read-only Bug-Hunt QA sweep on ${targetItemId}.`,
      author: cleanStr(author) || 'user',
      sessionId: sessionId || null,
    });
    return {
      mode: 'proposal',
      targetItemId,
      projectSlug: slug,
      ...(fallbackReason ? { fallbackReason } : {}),
      ...proposalRes,
    };
  };

  if (propose) {
    return submitProposal();
  }

  try {
    const dispatchRes = await dispatchItem(api, {
      itemId: targetItemId,
      action: 'message',
      message: sweepMessage,
      harness: cleanStr(harness),
      model: cleanStr(model),
      effort: cleanStr(effort),
      targetRunnerId,
      sandbox: true,
      metadata: bugHuntMetadata,
      author: cleanStr(author) || 'user',
      fromItemId: cleanStr(fromItemId) || undefined,
      sessionId: sessionId || null,
    });
    return {
      mode: 'direct',
      targetItemId,
      projectSlug: slug,
      ...dispatchRes,
    };
  } catch (err) {
    if (Number(err?.status || 0) === 403) {
      return submitProposal(err?.message || 'Direct dispatch disabled (HTTP 403).');
    }
    throw err;
  }
}

function clampOptionalInt(value, min, max) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function createOpsError(status, message, code = '') {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

/**
 * Query the unified Knowledge Graph with FTS + 2-hop PPR and return a
 * token/byte-budgeted context pack (default <= 6 KB, hard max 8 KB).
 */
export async function queryKnowledgeGraph(api, opts = {}) {
  const qs = new URLSearchParams();
  const q = cleanStr(opts.q ?? opts.query);
  const project = cleanStr(opts.project);
  const kind = cleanStr(opts.kind).toLowerCase();
  const seedList = cleanStringList(opts.seedIds ?? opts.seed_ids);
  const maxDepth = clampOptionalInt(opts.maxDepth ?? opts.max_depth, 0, 3);
  const maxNodes = clampOptionalInt(opts.maxNodes ?? opts.max_nodes, 1, 500);
  const maxEdges = clampOptionalInt(opts.maxEdges ?? opts.max_edges, 0, 2000);
  const limit = clampOptionalInt(opts.limit, 1, 100);
  const maxBytes = clampOptionalInt(opts.maxBytes ?? opts.max_bytes, 256, 8192);

  if (q) qs.set('q', q);
  if (project) qs.set('project', project);
  if (kind) qs.set('kind', kind);
  if (seedList.length > 0) qs.set('seedIds', seedList.join(','));
  if (maxDepth !== null) qs.set('maxDepth', String(maxDepth));
  if (maxNodes !== null) qs.set('maxNodes', String(maxNodes));
  if (maxEdges !== null) qs.set('maxEdges', String(maxEdges));
  if (limit !== null) qs.set('limit', String(limit));
  if (maxBytes !== null) qs.set('maxBytes', String(maxBytes));

  const suffix = qs.toString() ? `?${qs}` : '';
  return api.request(`/api/knowledge/query${suffix}`);
}

/**
 * Read a specific Knowledge Vault note along with its frontmatter, rev_sha,
 * inbound backlinks, and outbound links.
 */
export async function readKnowledgeNote(api, optsOrPath) {
  const rawPath =
    typeof optsOrPath === 'string'
      ? optsOrPath
      : optsOrPath?.path ?? optsOrPath?.notePath ?? optsOrPath?.note_path ?? '';
  const notePath = normalizeVaultPath(rawPath, { strict: true });
  return api.request(`/api/knowledge/note?path=${encodeURIComponent(notePath)}`);
}

/**
 * Compute blast-radius impact from an item ID (FEAT-* / BUG-*), repo code path,
 * note path, or graph node ID across imports, QA features, and ADRs.
 */
export async function getKnowledgeImpact(api, opts = {}) {
  const rawTarget = cleanStr(
    opts.target ??
      opts.itemId ??
      opts.item_id ??
      opts.codePath ??
      opts.code_path ??
      opts.path ??
      opts.id
  );
  if (!rawTarget) {
    throw createOpsError(
      400,
      'target (item_id or code_path) is required for getKnowledgeImpact.',
      'INVALID_IMPACT_TARGET'
    );
  }
  const qs = new URLSearchParams();
  qs.set('target', rawTarget);
  const project = cleanStr(opts.project);
  const maxDepth = clampOptionalInt(opts.maxDepth ?? opts.max_depth, 1, 3);
  const maxNodes = clampOptionalInt(opts.maxNodes ?? opts.max_nodes, 1, 500);
  const maxEdges = clampOptionalInt(opts.maxEdges ?? opts.max_edges, 0, 2000);
  if (project) qs.set('project', project);
  if (maxDepth !== null) qs.set('maxDepth', String(maxDepth));
  if (maxNodes !== null) qs.set('maxNodes', String(maxNodes));
  if (maxEdges !== null) qs.set('maxEdges', String(maxEdges));

  return api.request(`/api/knowledge/impact?${qs}`);
}

/**
 * Validate a proposed human-zone note update before submitting a `mode = 'note_update'`
 * Approval Card. Rejects `_handoff/`, `_agent/`, dot-prefixed internal paths, path
 * traversal, missing content/patch, and raw secrets matched by `redactSecrets`.
 */
export function validateHumanNoteUpdateProposal(opts = {}) {
  const rawPath = opts.notePath ?? opts.note_path ?? opts.path ?? '';
  const notePath = normalizeVaultPath(rawPath, { strict: true });

  const segments = notePath.split('/');
  if (segments.some((seg) => seg.startsWith('.'))) {
    throw createOpsError(
      400,
      `Invalid vault path "${notePath}": hidden dot-prefixed directories/files are forbidden.`,
      'INVALID_NOTE_PATH'
    );
  }

  const rootSegmentLower = String(segments[0] || '').toLowerCase();
  const { zone, project: inferredProject } = inferVaultZoneAndProject(notePath);
  if (zone === 'handoff' || rootSegmentLower === '_handoff') {
    throw createOpsError(
      403,
      `Cannot propose note_update for read-only "_handoff/" projection "${notePath}".`,
      'FORBIDDEN_NOTE_ZONE'
    );
  }
  if (zone === 'agent' || rootSegmentLower === '_agent') {
    throw createOpsError(
      403,
      `Cannot propose note_update for runner-managed "_agent/" zone "${notePath}".`,
      'FORBIDDEN_NOTE_ZONE'
    );
  }

  const hasContent = typeof opts.content === 'string';
  const hasPatch = typeof opts.patch === 'string' && opts.patch.trim().length > 0;
  if (!hasContent && !hasPatch) {
    throw createOpsError(
      400,
      'note_update proposal requires string "content" or unified diff "patch".',
      'INVALID_NOTE_UPDATE_PAYLOAD'
    );
  }

  const diffSummary = cleanStr(opts.diffSummary ?? opts.diff_summary ?? opts.summary);
  const title = cleanStr(opts.title);

  if (
    (hasContent && containsSecrets(opts.content)) ||
    (hasPatch && containsSecrets(opts.patch)) ||
    (diffSummary && containsSecrets(diffSummary)) ||
    (title && containsSecrets(title))
  ) {
    throw createOpsError(
      400,
      'Secret material detected in note_update proposal; remove credentials or tokens before proposing a human note update.',
      'SECRET_DETECTED'
    );
  }

  return {
    notePath,
    zone,
    project: cleanStr(opts.project) || inferredProject || '',
    expectedRevSha: cleanStr(opts.expectedRevSha ?? opts.expected_rev_sha),
    hasContent,
    content: hasContent ? opts.content : undefined,
    hasPatch,
    patch: hasPatch ? opts.patch : undefined,
    diffSummary,
    title,
  };
}

/**
 * Submit an approval-gated `mode = 'note_update'` Approval Card proposing an edit
 * to a human-zone Knowledge Vault note (`projects/`, `_shared/`, `_daily/`).
 */
export async function proposeNoteUpdate(api, opts = {}) {
  const validated = validateHumanNoteUpdateProposal(opts);
  const itemId = cleanStr(opts.fromItemId ?? opts.from_item_id ?? opts.itemId ?? opts.item_id) || null;
  return api.request('/api/proposals', {
    method: 'POST',
    body: {
      mode: 'note_update',
      itemId,
      notePath: validated.notePath,
      expectedRevSha: validated.expectedRevSha,
      ...(validated.hasContent ? { content: validated.content } : {}),
      ...(validated.hasPatch ? { patch: validated.patch } : {}),
      ...(validated.diffSummary ? { diffSummary: validated.diffSummary, summary: validated.diffSummary } : {}),
      ...(validated.title ? { title: validated.title } : {}),
      ...(validated.project ? { project: validated.project } : {}),
      author: cleanStr(opts.author) || 'agent',
      sessionId: opts.sessionId || null,
    },
  });
}

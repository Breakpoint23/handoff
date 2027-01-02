import crypto from 'node:crypto';
import {
  KNOWLEDGE_ZONES,
  GRAPH_NODE_KINDS,
  applyUnifiedPatch,
  buildNoteGraphProjection,
  computeContentSha,
  inferVaultZoneAndProject,
  normalizeVaultPath,
  parseMarkdownNote,
} from './markdown-graph.js';
import {
  MAX_K_HOP_DEPTH,
  MAX_SUBGRAPH_EDGES,
  MAX_SUBGRAPH_NODES,
  extractBoundedSubgraph,
} from './ppr.js';
import {
  CODE_GRAPH_PROVENANCE,
  QA_TREE_JOIN_PROVENANCE,
  buildQaCodeCoverageGraph,
} from './code-graph.js';
import { mergeKnowledgeRepoHeadShas } from './knowledge-db-store.js';

/**
 * In-memory Knowledge Graph store helpers mirroring `knowledge-db-store.js` (FEAT-115).
 * Delegates from `src/core/memory-db-store.js` to maintain strict DbStore/MemoryDbStore parity.
 */

const VALID_PENDING_WRITE_OPS = new Set(['upsert', 'delete']);
const VALID_PENDING_WRITE_STATUSES = new Set(['pending', 'claimed', 'applied', 'failed']);

function httpError(status, message, code = '') {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function clone(val) {
  return val === null || val === undefined ? val : structuredClone(val);
}

export function createKnowledgeMemoryState(nowIso = new Date().toISOString()) {
  return {
    notes: new Map(), // path -> note
    nodes: new Map(), // id -> node
    edges: new Map(), // `${src_id}::${dst_id}::${rel_type}` -> edge
    syncState: new Map([
      [
        'default',
        {
          vault_id: 'default',
          lease_runner_id: '',
          lease_expires_at: null,
          repo_head_shas: {},
          last_sync_at: null,
          last_sync_status: 'idle',
          last_error: '',
          updated_at: nowIso,
        },
      ],
    ]),
    pendingWrites: new Map(), // id -> pendingWrite
  };
}

export function memUpsertKnowledgeNote(state, raw = {}) {
  const notePath = normalizeVaultPath(raw.path ?? raw.note_path ?? raw.notePath ?? '', {
    strict: true,
  });
  const body = String(raw.body ?? raw.content ?? '');
  const inferred = inferVaultZoneAndProject(notePath);
  const rawZone = String(raw.zone || '').trim().toLowerCase();
  const zone = KNOWLEDGE_ZONES.includes(rawZone) ? rawZone : inferred.zone;
  const project = String(raw.project ?? inferred.project ?? '').trim();
  const title = String(raw.title ?? '').trim();
  const frontmatter =
    raw.frontmatter && typeof raw.frontmatter === 'object' && !Array.isArray(raw.frontmatter)
      ? clone(raw.frontmatter)
      : {};
  const revSha = String(raw.rev_sha ?? raw.revSha ?? '').trim() || computeContentSha(body);
  const lastVerifiedCommit = String(
    raw.last_verified_commit ?? raw.lastVerifiedCommit ?? ''
  ).trim();
  const now = new Date().toISOString();
  const prev = state.notes.get(notePath);

  const record = {
    path: notePath,
    zone,
    project,
    title,
    frontmatter,
    body,
    rev_sha: revSha,
    last_verified_commit: lastVerifiedCommit,
    created_at: prev?.created_at || now,
    updated_at: now,
  };
  state.notes.set(notePath, record);
  return clone(record);
}

export function memGetKnowledgeNote(state, rawPath) {
  const notePath = normalizeVaultPath(rawPath);
  if (!notePath) return null;
  const row = state.notes.get(notePath);
  return row ? clone(row) : null;
}

export function memListKnowledgeNotes(
  state,
  { project = '', zone = '', limit = 100, offset = 0 } = {}
) {
  const safeLimit = clampInt(limit, 1, 500, 100);
  const safeOffset = clampInt(offset, 0, 100000, 0);
  const cleanProject = String(project || '').trim();
  const cleanZone = String(zone || '').trim().toLowerCase();

  const rows = Array.from(state.notes.values())
    .filter((n) => (!cleanProject || n.project === cleanProject) && (!cleanZone || n.zone === cleanZone))
    .sort((a, b) => {
      if (b.updated_at !== a.updated_at) return b.updated_at.localeCompare(a.updated_at);
      return a.path.localeCompare(b.path);
    });

  return rows.slice(safeOffset, safeOffset + safeLimit).map(clone);
}

export function memDeleteKnowledgeNote(state, rawPath) {
  const notePath = normalizeVaultPath(rawPath);
  if (!notePath) return { deleted: false, path: '' };
  const deleted = state.notes.delete(notePath);
  const nodeId = `note:${notePath}`;
  state.nodes.delete(nodeId);
  for (const [key, edge] of state.edges.entries()) {
    if (edge.src_id === nodeId || edge.dst_id === nodeId) {
      state.edges.delete(key);
    }
  }
  return { deleted, path: notePath };
}

export function memUpsertGraphNode(state, raw = {}, { stubOnly = false } = {}) {
  const id = String(raw.id || '').trim();
  if (!id) throw httpError(400, 'graph_nodes.id is required.');
  const existing = state.nodes.get(id);
  if (stubOnly && existing) return clone(existing);

  const rawKind = String(raw.kind || 'note').trim().toLowerCase();
  const kind = GRAPH_NODE_KINDS.includes(rawKind) ? rawKind : 'unresolved';
  const now = new Date().toISOString();
  const record = {
    id,
    kind,
    project: String(raw.project || '').trim(),
    title: String(raw.title || '').trim(),
    path: String(raw.path || '').trim(),
    content_sha: String(raw.content_sha ?? raw.contentSha ?? '').trim(),
    body_excerpt: String(raw.body_excerpt ?? raw.bodyExcerpt ?? '').trim(),
    metadata:
      raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)
        ? clone(raw.metadata)
        : {},
    created_at: existing?.created_at || now,
    updated_at: now,
  };
  state.nodes.set(id, record);
  return clone(record);
}

export function memReplaceGraphEdgesForSource(
  state,
  srcId,
  edges = [],
  { targetNodes = [], provenance = null } = {}
) {
  const cleanSrc = String(srcId || '').trim();
  if (!cleanSrc) throw httpError(400, 'srcId is required.');

  for (const target of targetNodes || []) {
    if (target?.id) memUpsertGraphNode(state, target, { stubOnly: true });
  }

  for (const [key, edge] of state.edges.entries()) {
    if (edge.src_id === cleanSrc && (!provenance || edge.provenance === String(provenance))) {
      state.edges.delete(key);
    }
  }

  const now = new Date().toISOString();
  const inserted = [];
  for (const edge of edges || []) {
    if (!edge) continue;
    const dstId = String(edge.dst_id ?? edge.dstId ?? '').trim();
    const relType = String(edge.rel_type ?? edge.relType ?? '').trim();
    if (!dstId || !relType || dstId === cleanSrc) continue;
    if (!state.nodes.has(cleanSrc) || !state.nodes.has(dstId)) continue;
    const weight =
      Number.isFinite(Number(edge.weight)) && Number(edge.weight) >= 0 ? Number(edge.weight) : 1.0;
    const prov = String(edge.provenance || provenance || 'parser').trim() || 'parser';
    const key = `${cleanSrc}::${dstId}::${relType}`;
    const record = {
      src_id: cleanSrc,
      dst_id: dstId,
      rel_type: relType,
      weight,
      provenance: prov,
      created_at: now,
    };
    state.edges.set(key, record);
    inserted.push(clone(record));
  }
  return inserted;
}

export function memIndexKnowledgeNote(
  state,
  { path: rawPath, content, body, project = '', zone = '', resolveWikilink = null } = {}
) {
  const notePath = normalizeVaultPath(rawPath, { strict: true });
  const rawMarkdown = String(content !== undefined ? content : body ?? '');
  const parsed = parseMarkdownNote(rawMarkdown, { path: notePath, project, zone });
  const projection = buildNoteGraphProjection(parsed, { resolveWikilink });

  const note = memUpsertKnowledgeNote(state, projection.note);
  const node = memUpsertGraphNode(state, projection.node);
  const edges = memReplaceGraphEdgesForSource(state, node.id, projection.edges, {
    targetNodes: projection.targetNodes,
  });

  return { note, node, edges, parsed };
}

function tokenizeQuery(query) {
  return String(query || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function memSearchGraphNodes(
  state,
  { query = '', project = '', kind = '', limit = 25 } = {}
) {
  const cleanQuery = String(query || '').trim();
  const cleanProject = String(project || '').trim();
  const cleanKind = String(kind || '').trim().toLowerCase();
  const safeLimit = clampInt(limit, 1, 200, 25);

  const candidates = Array.from(state.nodes.values()).filter(
    (n) => (!cleanProject || n.project === cleanProject) && (!cleanKind || n.kind === cleanKind)
  );

  if (!cleanQuery) {
    return candidates
      .sort((a, b) => {
        if (b.updated_at !== a.updated_at) return b.updated_at.localeCompare(a.updated_at);
        return a.id.localeCompare(b.id);
      })
      .slice(0, safeLimit)
      .map((n) => ({ ...clone(n), rank: 0 }));
  }

  const tokens = tokenizeQuery(cleanQuery);
  if (tokens.length === 0) return [];

  const scored = [];
  for (const n of candidates) {
    const titleLow = String(n.title || '').toLowerCase();
    const pathLow = String(n.path || '').toLowerCase();
    const bodyLow = String(n.body_excerpt || '').toLowerCase();
    const combined = `${titleLow} ${pathLow} ${bodyLow}`;
    let matchedAll = true;
    let rank = 0;
    for (const tok of tokens) {
      if (!combined.includes(tok)) {
        matchedAll = false;
        break;
      }
      if (titleLow.includes(tok)) rank += 1.0;
      if (pathLow.includes(tok)) rank += 0.4;
      if (bodyLow.includes(tok)) rank += 0.2;
    }
    if (matchedAll) {
      scored.push({ node: n, rank });
    }
  }

  scored.sort((a, b) => {
    if (b.rank !== a.rank) return b.rank - a.rank;
    if (b.node.updated_at !== a.node.updated_at) {
      return b.node.updated_at.localeCompare(a.node.updated_at);
    }
    return a.node.id.localeCompare(b.node.id);
  });

  return scored.slice(0, safeLimit).map(({ node, rank }) => ({ ...clone(node), rank }));
}

export function memGetGraphNeighborhood(
  state,
  {
    seedIds = [],
    maxDepth = MAX_K_HOP_DEPTH,
    maxNodes = MAX_SUBGRAPH_NODES,
    maxEdges = MAX_SUBGRAPH_EDGES,
    undirected = true,
  } = {}
) {
  const existingSeeds = Array.from(
    new Set(
      (Array.isArray(seedIds) ? seedIds : [])
        .map((s) => String(s || '').trim())
        .filter((id) => id && state.nodes.has(id))
    )
  );
  if (existingSeeds.length === 0) {
    return { nodes: [], edges: [], depths: {}, truncated: false };
  }

  const sub = extractBoundedSubgraph({
    edges: Array.from(state.edges.values()),
    seedIds: existingSeeds,
    maxDepth,
    maxNodes,
    maxEdges,
    undirected,
  });

  const depths = {};
  for (const [id, d] of sub.depths.entries()) {
    depths[id] = d;
  }

  const nodes = sub.nodeIds
    .map((id) => state.nodes.get(id))
    .filter(Boolean)
    .map((n) => ({ ...clone(n), depth: depths[n.id] ?? 0 }));

  const edges = sub.edges.map((e) => {
    const stored = state.edges.get(`${e.src_id}::${e.dst_id}::${e.rel_type}`);
    return stored ? clone(stored) : clone(e);
  });

  return {
    nodes,
    edges,
    depths,
    truncated: sub.truncated,
  };
}

function ensureSyncRow(state, vaultId) {
  const cleanVault = String(vaultId || 'default').trim() || 'default';
  if (!state.syncState.has(cleanVault)) {
    state.syncState.set(cleanVault, {
      vault_id: cleanVault,
      lease_runner_id: '',
      lease_expires_at: null,
      repo_head_shas: {},
      last_sync_at: null,
      last_sync_status: 'idle',
      last_error: '',
      updated_at: new Date().toISOString(),
    });
  }
  return state.syncState.get(cleanVault);
}

export function memGetKnowledgeSyncState(state, vaultId = 'default') {
  const cleanVault = String(vaultId || 'default').trim() || 'default';
  const row = state.syncState.get(cleanVault);
  return row ? clone(row) : null;
}

export function memAcquireKnowledgeSyncLease(
  state,
  { vaultId = 'default', runnerId, leaseTtlSeconds = 60, now = null } = {}
) {
  const cleanRunner = String(runnerId || '').trim().slice(0, 120);
  if (!cleanRunner) throw httpError(400, 'runnerId is required to acquire knowledge sync lease.');
  const ttl = clampInt(leaseTtlSeconds, 5, 3600, 60);
  const nowDate = now ? new Date(now) : new Date();
  const row = ensureSyncRow(state, vaultId);
  const expiresMs = row.lease_expires_at ? Date.parse(row.lease_expires_at) : 0;
  const canAcquire =
    !row.lease_runner_id ||
    row.lease_runner_id === cleanRunner ||
    !row.lease_expires_at ||
    expiresMs <= nowDate.getTime();

  if (canAcquire) {
    row.lease_runner_id = cleanRunner;
    row.lease_expires_at = new Date(nowDate.getTime() + ttl * 1000).toISOString();
    row.updated_at = nowDate.toISOString();
    return { acquired: true, state: clone(row) };
  }
  return { acquired: false, state: clone(row) };
}

export function memReleaseKnowledgeSyncLease(state, { vaultId = 'default', runnerId } = {}) {
  const cleanVault = String(vaultId || 'default').trim() || 'default';
  const cleanRunner = String(runnerId || '').trim();
  const row = state.syncState.get(cleanVault);
  if (!row) return { released: false, state: null };
  if (row.lease_runner_id === cleanRunner) {
    row.lease_runner_id = '';
    row.lease_expires_at = null;
    row.updated_at = new Date().toISOString();
    return { released: true, state: clone(row) };
  }
  return { released: false, state: clone(row) };
}

export function memUpdateKnowledgeSyncState(
  state,
  {
    vaultId = 'default',
    repoHeadShas = undefined,
    lastSyncStatus = undefined,
    lastError = undefined,
    lastSyncAt = undefined,
  } = {}
) {
  const row = ensureSyncRow(state, vaultId);
  if (repoHeadShas && typeof repoHeadShas === 'object' && !Array.isArray(repoHeadShas)) {
    row.repo_head_shas = mergeKnowledgeRepoHeadShas(row.repo_head_shas, clone(repoHeadShas));
  }
  if (lastSyncStatus !== undefined) {
    row.last_sync_status = String(lastSyncStatus || 'idle');
  }
  if (lastError !== undefined) {
    row.last_error = String(lastError || '');
  }
  if (lastSyncAt !== undefined) {
    row.last_sync_at = lastSyncAt ? new Date(lastSyncAt).toISOString() : null;
  }
  row.updated_at = new Date().toISOString();
  return clone(row);
}

export function memEnqueueKnowledgePendingWrite(
  state,
  {
    notePath,
    note_path,
    operation = 'upsert',
    content = '',
    expectedRevSha = '',
    expected_rev_sha = '',
    newRevSha = '',
    new_rev_sha = '',
    proposalId = null,
    proposal_id = null,
  } = {}
) {
  const cleanPath = normalizeVaultPath(notePath ?? note_path ?? '', { strict: true });
  const op = String(operation || 'upsert').trim().toLowerCase();
  if (!VALID_PENDING_WRITE_OPS.has(op)) {
    throw httpError(400, `Invalid pending write operation "${operation}".`);
  }
  const bodyContent = String(content ?? '');
  const expSha = String(expectedRevSha || expected_rev_sha || '').trim();
  const nextSha =
    String(newRevSha || new_rev_sha || '').trim() ||
    (op === 'upsert' ? computeContentSha(bodyContent) : '');
  const now = new Date().toISOString();
  const record = {
    id: crypto.randomUUID(),
    note_path: cleanPath,
    operation: op,
    content: bodyContent,
    expected_rev_sha: expSha,
    new_rev_sha: nextSha,
    proposal_id: proposalId || proposal_id || null,
    status: 'pending',
    claimed_by_runner_id: '',
    claimed_at: null,
    applied_at: null,
    error: '',
    created_at: now,
    updated_at: now,
  };
  state.pendingWrites.set(record.id, record);
  return clone(record);
}

export function memListKnowledgePendingWrites(
  state,
  { status = '', notePath = '', limit = 50 } = {}
) {
  const safeLimit = clampInt(limit, 1, 200, 50);
  const cleanStatus = String(status || '').trim().toLowerCase();
  const cleanPath = notePath ? normalizeVaultPath(notePath) : '';

  return Array.from(state.pendingWrites.values())
    .filter((w) => (!cleanStatus || w.status === cleanStatus) && (!cleanPath || w.note_path === cleanPath))
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .slice(0, safeLimit)
    .map(clone);
}

export function memClaimKnowledgePendingWrites(state, { runnerId, limit = 20 } = {}) {
  const cleanRunner = String(runnerId || '').trim().slice(0, 120);
  if (!cleanRunner) throw httpError(400, 'runnerId is required to claim pending writes.');
  const safeLimit = clampInt(limit, 1, 100, 20);
  const now = new Date().toISOString();

  const pending = Array.from(state.pendingWrites.values())
    .filter((w) => w.status === 'pending')
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .slice(0, safeLimit);

  const claimed = [];
  for (const w of pending) {
    w.status = 'claimed';
    w.claimed_by_runner_id = cleanRunner;
    w.claimed_at = now;
    w.updated_at = now;
    claimed.push(clone(w));
  }
  return claimed;
}

export function memCompleteKnowledgePendingWrite(state, id, { status = 'applied', error = '' } = {}) {
  const cleanId = String(id || '').trim();
  const row = state.pendingWrites.get(cleanId);
  if (!row) throw httpError(404, `Knowledge pending write "${id}" not found.`);
  const cleanStatus = String(status || 'applied').trim().toLowerCase();
  if (!VALID_PENDING_WRITE_STATUSES.has(cleanStatus) || cleanStatus === 'pending') {
    throw httpError(400, `Invalid completion status "${status}".`);
  }
  const now = new Date().toISOString();
  row.status = cleanStatus;
  row.error = String(error || '').slice(0, 2000);
  if (cleanStatus === 'applied') row.applied_at = now;
  row.updated_at = now;
  return clone(row);
}

export function memApproveNoteUpdateProposal(state, prop, { author = 'user' } = {}) {
  const payload = prop?.payload && typeof prop.payload === 'object' ? prop.payload : {};
  const notePath = normalizeVaultPath(payload.note_path ?? payload.notePath ?? '', {
    strict: true,
  });

  const existing = state.notes.get(notePath) || null;
  const currentRevSha = existing ? String(existing.rev_sha || '') : '';
  const expectedRevSha = String(
    payload.expected_rev_sha ?? payload.expectedRevSha ?? ''
  ).trim();

  if (expectedRevSha !== currentRevSha) {
    const err = httpError(
      409,
      `Note revision conflict for "${notePath}": expected rev_sha "${expectedRevSha || '(new)'}" but current rev_sha is "${currentRevSha || '(missing)'}".`,
      'NOTE_REV_SHA_CONFLICT'
    );
    err.note_path = notePath;
    err.expected_rev_sha = expectedRevSha;
    err.current_rev_sha = currentRevSha;
    throw err;
  }

  let nextContent;
  if (typeof payload.content === 'string') {
    nextContent = payload.content;
  } else if (typeof payload.patch === 'string' && payload.patch.trim()) {
    nextContent = applyUnifiedPatch(existing?.body ?? '', payload.patch);
  } else {
    throw httpError(
      400,
      'note_update proposal payload requires string "content" or unified diff "patch".',
      'INVALID_NOTE_UPDATE_PAYLOAD'
    );
  }

  const indexed = memIndexKnowledgeNote(state, {
    path: notePath,
    content: nextContent,
    project: String(payload.project || existing?.project || '').trim(),
    zone: String(payload.zone || existing?.zone || '').trim(),
  });

  const pendingWrite = memEnqueueKnowledgePendingWrite(state, {
    notePath,
    operation: 'upsert',
    content: nextContent,
    expectedRevSha,
    newRevSha: indexed.note.rev_sha,
    proposalId: prop.id,
  });

  const resolution = {
    outcome: 'note_updated',
    note_path: notePath,
    previous_rev_sha: currentRevSha,
    new_rev_sha: indexed.note.rev_sha,
    pending_write_id: pendingWrite.id,
    diff_summary: String(payload.diff_summary ?? payload.diffSummary ?? '').trim(),
    decidedBy: String(author || 'user'),
    decidedAt: new Date().toISOString(),
  };

  return {
    knowledgeNote: indexed.note,
    pendingWrite,
    resolution,
  };
}

export function memGetKnowledgeNotesByPaths(state, paths = []) {
  const cleanPaths = Array.from(
    new Set((Array.isArray(paths) ? paths : []).map((p) => normalizeVaultPath(p)).filter(Boolean))
  );
  const out = [];
  for (const p of cleanPaths) {
    const row = state.notes.get(p);
    if (row) out.push(clone(row));
  }
  return out;
}

export function memGetGraphNode(state, id) {
  const cleanId = String(id || '').trim();
  if (!cleanId) return null;
  const row = state.nodes.get(cleanId);
  return row ? clone(row) : null;
}

export function memListGraphNodes(
  state,
  { project = '', kind = '', prefix = '', limit = 50 } = {}
) {
  const cleanProject = String(project || '').trim();
  const cleanKind = String(kind || '').trim().toLowerCase();
  const cleanPrefix = String(prefix || '').trim().toLowerCase();
  const safeLimit = clampInt(limit, 1, 500, 50);

  const rows = Array.from(state.nodes.values()).filter((n) => {
    if (cleanProject && n.project !== cleanProject) return false;
    if (cleanKind && n.kind !== cleanKind) return false;
    if (cleanPrefix) {
      const titleLow = String(n.title || '').toLowerCase();
      const pathLow = String(n.path || '').toLowerCase();
      const idLow = String(n.id || '').toLowerCase();
      if (!titleLow.includes(cleanPrefix) && !pathLow.includes(cleanPrefix) && !idLow.includes(cleanPrefix)) {
        return false;
      }
    }
    return true;
  });

  rows.sort((a, b) => {
    if (cleanPrefix) {
      const aStarts = String(a.title || '').toLowerCase().startsWith(cleanPrefix) ? 0 : 1;
      const bStarts = String(b.title || '').toLowerCase().startsWith(cleanPrefix) ? 0 : 1;
      if (aStarts !== bStarts) return aStarts - bStarts;
    }
    if (b.updated_at !== a.updated_at) return b.updated_at.localeCompare(a.updated_at);
    return a.id.localeCompare(b.id);
  });

  return rows.slice(0, safeLimit).map(clone);
}

export function memListGraphEdgesForNode(state, nodeId) {
  const cleanId = String(nodeId || '').trim();
  if (!cleanId) return { inbound: [], outbound: [] };
  const outbound = [];
  const inbound = [];
  for (const edge of state.edges.values()) {
    if (edge.src_id === cleanId) outbound.push(clone(edge));
    if (edge.dst_id === cleanId) inbound.push(clone(edge));
  }
  outbound.sort((a, b) => b.weight - a.weight || a.dst_id.localeCompare(b.dst_id) || a.rel_type.localeCompare(b.rel_type));
  inbound.sort((a, b) => b.weight - a.weight || a.src_id.localeCompare(b.src_id) || a.rel_type.localeCompare(b.rel_type));
  return {
    outbound: outbound.slice(0, 200),
    inbound: inbound.slice(0, 200),
  };
}

export function memIngestProjectCodeGraph(
  state,
  { project, nodes = [], edges = [], treeSnapshot = null, replaceProject = true } = {}
) {
  const cleanProject = String(project || '').trim();
  if (!cleanProject) {
    throw httpError(400, 'project is required to ingest a code graph.');
  }

  const validNodes = [];
  const seenNodeIds = new Set();
  const codeFilePaths = [];
  let codeFileCount = 0;
  let symbolCount = 0;

  for (const rawNode of Array.isArray(nodes) ? nodes : []) {
    if (!rawNode?.id) continue;
    const id = String(rawNode.id).trim();
    if (!id || seenNodeIds.has(id)) continue;
    seenNodeIds.add(id);
    const normalized = {
      ...rawNode,
      id,
      kind: 'code',
      project: String(rawNode.project || cleanProject).trim(),
    };
    validNodes.push(normalized);
    if (normalized.metadata?.nodeType === 'symbol') {
      symbolCount += 1;
    } else {
      codeFileCount += 1;
      if (normalized.path) codeFilePaths.push(normalized.path);
    }
  }

  let effectiveCodePaths = codeFilePaths;
  if (!replaceProject) {
    const existing = [];
    for (const node of state.nodes.values()) {
      if (
        node.project === cleanProject &&
        node.kind === 'code' &&
        (node.metadata?.nodeType || 'code_file') === 'code_file' &&
        node.path
      ) {
        existing.push(node.path);
      }
    }
    effectiveCodePaths = Array.from(new Set([...codeFilePaths, ...existing]));
  }

  const qaJoin = buildQaCodeCoverageGraph({
    project: cleanProject,
    treeSnapshot,
    codeFilePaths: effectiveCodePaths,
  });

  const keepNodeIds = new Set(seenNodeIds);
  for (const qn of qaJoin.qaNodes) {
    if (qn?.id) keepNodeIds.add(qn.id);
  }

  if (replaceProject) {
    const codePrefix = `code:${cleanProject}:`;
    const qaPrefix = `qa:${cleanProject}:`;
    const indexerNodeTypes = new Set(['code_file', 'symbol', 'qa_module', 'qa_feature']);
    for (const [key, edge] of state.edges.entries()) {
      const srcNode = state.nodes.get(edge.src_id);
      if (
        (edge.provenance === CODE_GRAPH_PROVENANCE || edge.provenance === QA_TREE_JOIN_PROVENANCE) &&
        srcNode &&
        srcNode.project === cleanProject &&
        srcNode.kind === 'code'
      ) {
        state.edges.delete(key);
      }
    }
    for (const [id, node] of state.nodes.entries()) {
      if (
        node.project === cleanProject &&
        node.kind === 'code' &&
        (id.startsWith(codePrefix) || id.startsWith(qaPrefix)) &&
        indexerNodeTypes.has(node.metadata?.nodeType) &&
        !keepNodeIds.has(id)
      ) {
        let hasExternalEdge = false;
        for (const edge of state.edges.values()) {
          if (
            (edge.src_id === id || edge.dst_id === id) &&
            edge.provenance !== CODE_GRAPH_PROVENANCE &&
            edge.provenance !== QA_TREE_JOIN_PROVENANCE
          ) {
            hasExternalEdge = true;
            break;
          }
        }
        if (hasExternalEdge) continue;
        state.nodes.delete(id);
        for (const [ekey, edge] of state.edges.entries()) {
          if (edge.src_id === id || edge.dst_id === id) state.edges.delete(ekey);
        }
      }
    }
  }

  for (const n of [...validNodes, ...qaJoin.qaNodes]) {
    memUpsertGraphNode(state, n);
  }

  const now = new Date().toISOString();
  let codeEdgeCount = 0;
  let insertedEdgesCount = 0;
  for (const rawEdge of [...(Array.isArray(edges) ? edges : []), ...qaJoin.qaEdges]) {
    if (!rawEdge) continue;
    const srcId = String(rawEdge.src_id ?? rawEdge.srcId ?? '').trim();
    const dstId = String(rawEdge.dst_id ?? rawEdge.dstId ?? '').trim();
    const relType = String(rawEdge.rel_type ?? rawEdge.relType ?? '').trim();
    if (!srcId || !dstId || !relType || srcId === dstId) continue;
    if (!state.nodes.has(srcId) || !state.nodes.has(dstId)) continue;
    const weight =
      Number.isFinite(Number(rawEdge.weight)) && Number(rawEdge.weight) >= 0
        ? Number(rawEdge.weight)
        : 1.0;
    const provenance = String(rawEdge.provenance || CODE_GRAPH_PROVENANCE).trim();
    const key = `${srcId}::${dstId}::${relType}`;
    state.edges.set(key, {
      src_id: srcId,
      dst_id: dstId,
      rel_type: relType,
      weight,
      provenance,
      created_at: now,
    });
    insertedEdgesCount += 1;
    if (provenance === CODE_GRAPH_PROVENANCE) codeEdgeCount += 1;
  }

  return {
    project: cleanProject,
    codeFileCount,
    symbolCount,
    codeEdgeCount,
    qaNodeCount: qaJoin.qaNodes.length,
    qaCoverageEdgeCount: qaJoin.qaEdges.length,
    matchedCodePaths: qaJoin.matchedCodePaths,
    insertedEdgesCount,
  };
}

export function memGetKnowledgeStats(state) {
  let pendingWritesCount = 0;
  let claimedWritesCount = 0;
  let failedWritesCount = 0;
  for (const w of state.pendingWrites.values()) {
    if (w.status === 'pending') pendingWritesCount += 1;
    else if (w.status === 'claimed') claimedWritesCount += 1;
    else if (w.status === 'failed') failedWritesCount += 1;
  }
  return {
    notesCount: state.notes.size,
    nodesCount: state.nodes.size,
    edgesCount: state.edges.size,
    pendingWritesCount,
    claimedWritesCount,
    failedWritesCount,
  };
}

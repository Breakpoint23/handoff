import crypto from 'node:crypto';
import { withTransaction } from '../../db/pool.js';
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
} from './ppr.js';
import {
  CODE_GRAPH_PROVENANCE,
  QA_TREE_JOIN_PROVENANCE,
  buildQaCodeCoverageGraph,
} from './code-graph.js';

/**
 * PostgreSQL Knowledge Graph persistence helpers used by `DbStore` (FEAT-115).
 * Mirrors `src/core/qa/qa-db-store.js` to keep `DbStore` thin and modular.
 */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_PENDING_WRITE_OPS = new Set(['upsert', 'delete']);
const VALID_PENDING_WRITE_STATUSES = new Set(['pending', 'claimed', 'applied', 'failed']);

function toIso(val) {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : String(val);
}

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

function mapKnowledgeNoteRow(r) {
  if (!r) return null;
  return {
    path: r.path,
    zone: r.zone || 'shared',
    project: r.project || '',
    title: r.title || '',
    frontmatter:
      r.frontmatter && typeof r.frontmatter === 'object' && !Array.isArray(r.frontmatter)
        ? r.frontmatter
        : {},
    body: r.body || '',
    rev_sha: r.rev_sha || '',
    last_verified_commit: r.last_verified_commit || '',
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

function mapGraphNodeRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    kind: r.kind || 'note',
    project: r.project || '',
    title: r.title || '',
    path: r.path || '',
    content_sha: r.content_sha || '',
    body_excerpt: r.body_excerpt || '',
    metadata:
      r.metadata && typeof r.metadata === 'object' && !Array.isArray(r.metadata)
        ? r.metadata
        : {},
    ...(r.rank !== undefined ? { rank: Number(r.rank) } : {}),
    ...(r.depth !== undefined ? { depth: Number(r.depth) } : {}),
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

function mapGraphEdgeRow(r) {
  if (!r) return null;
  return {
    src_id: r.src_id,
    dst_id: r.dst_id,
    rel_type: r.rel_type,
    weight: Number(r.weight ?? 1.0),
    provenance: r.provenance || 'parser',
    created_at: toIso(r.created_at),
  };
}

function mapKnowledgeSyncStateRow(r) {
  if (!r) return null;
  return {
    vault_id: r.vault_id || 'default',
    lease_runner_id: r.lease_runner_id || '',
    lease_expires_at: toIso(r.lease_expires_at),
    repo_head_shas:
      r.repo_head_shas && typeof r.repo_head_shas === 'object' && !Array.isArray(r.repo_head_shas)
        ? r.repo_head_shas
        : {},
    last_sync_at: toIso(r.last_sync_at),
    last_sync_status: r.last_sync_status || 'idle',
    last_error: r.last_error || '',
    updated_at: toIso(r.updated_at),
  };
}

function mapKnowledgePendingWriteRow(r) {
  if (!r) return null;
  return {
    id: r.id,
    note_path: r.note_path,
    operation: r.operation || 'upsert',
    content: r.content || '',
    expected_rev_sha: r.expected_rev_sha || '',
    new_rev_sha: r.new_rev_sha || '',
    proposal_id: r.proposal_id || null,
    status: r.status || 'pending',
    claimed_by_runner_id: r.claimed_by_runner_id || '',
    claimed_at: toIso(r.claimed_at),
    applied_at: toIso(r.applied_at),
    error: r.error || '',
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

function normalizeNoteInput(raw = {}) {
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
      ? raw.frontmatter
      : {};
  const revSha = String(raw.rev_sha ?? raw.revSha ?? '').trim() || computeContentSha(body);
  const lastVerifiedCommit = String(
    raw.last_verified_commit ?? raw.lastVerifiedCommit ?? ''
  ).trim();
  return {
    path: notePath,
    zone,
    project,
    title,
    frontmatter,
    body,
    rev_sha: revSha,
    last_verified_commit: lastVerifiedCommit,
  };
}

function normalizeNodeInput(raw = {}) {
  const id = String(raw.id || '').trim();
  if (!id) throw httpError(400, 'graph_nodes.id is required.');
  const rawKind = String(raw.kind || 'note').trim().toLowerCase();
  const kind = GRAPH_NODE_KINDS.includes(rawKind) ? rawKind : 'unresolved';
  return {
    id,
    kind,
    project: String(raw.project || '').trim(),
    title: String(raw.title || '').trim(),
    path: String(raw.path || '').trim(),
    content_sha: String(raw.content_sha ?? raw.contentSha ?? '').trim(),
    body_excerpt: String(raw.body_excerpt ?? raw.bodyExcerpt ?? '').trim(),
    metadata:
      raw.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata)
        ? raw.metadata
        : {},
  };
}

export async function dbUpsertKnowledgeNote(poolOrClient, rawNote) {
  const note = normalizeNoteInput(rawNote);
  const res = await poolOrClient.query(
    `INSERT INTO knowledge_notes (
      path, zone, project, title, frontmatter, body, rev_sha, last_verified_commit, created_at, updated_at
    ) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,NOW(),NOW())
    ON CONFLICT (path) DO UPDATE SET
      zone = EXCLUDED.zone,
      project = EXCLUDED.project,
      title = EXCLUDED.title,
      frontmatter = EXCLUDED.frontmatter,
      body = EXCLUDED.body,
      rev_sha = EXCLUDED.rev_sha,
      last_verified_commit = EXCLUDED.last_verified_commit,
      updated_at = NOW()
    RETURNING *`,
    [
      note.path,
      note.zone,
      note.project,
      note.title,
      JSON.stringify(note.frontmatter),
      note.body,
      note.rev_sha,
      note.last_verified_commit,
    ]
  );
  return mapKnowledgeNoteRow(res.rows[0]);
}

export async function dbGetKnowledgeNote(poolOrClient, rawPath) {
  const notePath = normalizeVaultPath(rawPath);
  if (!notePath) return null;
  const res = await poolOrClient.query('SELECT * FROM knowledge_notes WHERE path = $1', [notePath]);
  return mapKnowledgeNoteRow(res.rows[0]);
}

export async function dbListKnowledgeNotes(
  poolOrClient,
  { project = '', zone = '', limit = 100, offset = 0 } = {}
) {
  const safeLimit = clampInt(limit, 1, 500, 100);
  const safeOffset = clampInt(offset, 0, 100000, 0);
  const cleanProject = String(project || '').trim();
  const cleanZone = String(zone || '').trim().toLowerCase();
  const res = await poolOrClient.query(
    `SELECT * FROM knowledge_notes
     WHERE ($1::text = '' OR project = $1)
       AND ($2::text = '' OR zone = $2)
     ORDER BY updated_at DESC, path ASC
     LIMIT $3 OFFSET $4`,
    [cleanProject, cleanZone, safeLimit, safeOffset]
  );
  return res.rows.map(mapKnowledgeNoteRow);
}

export async function dbDeleteKnowledgeNote(pool, rawPath) {
  const notePath = normalizeVaultPath(rawPath);
  if (!notePath) return { deleted: false, path: '' };
  return withTransaction(pool, async (client) => {
    const del = await client.query('DELETE FROM knowledge_notes WHERE path = $1 RETURNING path', [
      notePath,
    ]);
    await client.query('DELETE FROM graph_nodes WHERE id = $1', [`note:${notePath}`]);
    return { deleted: Boolean(del.rows[0]), path: notePath };
  });
}

export async function dbUpsertGraphNode(poolOrClient, rawNode, { stubOnly = false } = {}) {
  const node = normalizeNodeInput(rawNode);
  const sql = stubOnly
    ? `INSERT INTO graph_nodes (
         id, kind, project, title, path, content_sha, body_excerpt, metadata, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,NOW(),NOW())
       ON CONFLICT (id) DO NOTHING
       RETURNING *`
    : `INSERT INTO graph_nodes (
         id, kind, project, title, path, content_sha, body_excerpt, metadata, created_at, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,NOW(),NOW())
       ON CONFLICT (id) DO UPDATE SET
         kind = EXCLUDED.kind,
         project = EXCLUDED.project,
         title = EXCLUDED.title,
         path = EXCLUDED.path,
         content_sha = EXCLUDED.content_sha,
         body_excerpt = EXCLUDED.body_excerpt,
         metadata = EXCLUDED.metadata,
         updated_at = NOW()
       RETURNING *`;

  const res = await poolOrClient.query(sql, [
    node.id,
    node.kind,
    node.project,
    node.title,
    node.path,
    node.content_sha,
    node.body_excerpt,
    JSON.stringify(node.metadata),
  ]);
  if (res.rows[0]) return mapGraphNodeRow(res.rows[0]);
  const existing = await poolOrClient.query('SELECT * FROM graph_nodes WHERE id = $1', [node.id]);
  return mapGraphNodeRow(existing.rows[0]);
}

async function dbReplaceGraphEdgesForSourceWithClient(
  client,
  srcId,
  edges = [],
  { targetNodes = [], provenance = null } = {}
) {
  const cleanSrc = String(srcId || '').trim();
  if (!cleanSrc) throw httpError(400, 'srcId is required.');

  const validTargets = [];
  for (const target of targetNodes || []) {
    if (target?.id) validTargets.push(normalizeNodeInput(target));
  }
  if (validTargets.length > 0) {
    await client.query(
      `INSERT INTO graph_nodes (
         id, kind, project, title, path, content_sha, body_excerpt, metadata, created_at, updated_at
       )
       SELECT t.id, t.kind, t.project, t.title, t.path, t.content_sha, t.body_excerpt, t.metadata::jsonb, NOW(), NOW()
       FROM UNNEST(
         $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[]
       ) AS t(id, kind, project, title, path, content_sha, body_excerpt, metadata)
       ON CONFLICT (id) DO NOTHING`,
      [
        validTargets.map((n) => n.id),
        validTargets.map((n) => n.kind),
        validTargets.map((n) => n.project),
        validTargets.map((n) => n.title),
        validTargets.map((n) => n.path),
        validTargets.map((n) => n.content_sha),
        validTargets.map((n) => n.body_excerpt),
        validTargets.map((n) => JSON.stringify(n.metadata)),
      ]
    );
  }

  if (provenance) {
    await client.query(
      'DELETE FROM graph_edges WHERE src_id = $1 AND provenance = $2',
      [cleanSrc, String(provenance)]
    );
  } else {
    await client.query('DELETE FROM graph_edges WHERE src_id = $1', [cleanSrc]);
  }

  const dedupedEdges = new Map();
  for (const edge of edges || []) {
    if (!edge) continue;
    const dstId = String(edge.dst_id ?? edge.dstId ?? '').trim();
    const relType = String(edge.rel_type ?? edge.relType ?? '').trim();
    if (!dstId || !relType || dstId === cleanSrc) continue;
    const weight =
      Number.isFinite(Number(edge.weight)) && Number(edge.weight) >= 0 ? Number(edge.weight) : 1.0;
    const prov = String(edge.provenance || provenance || 'parser').trim() || 'parser';
    dedupedEdges.set(`${dstId}::${relType}`, { dst_id: dstId, rel_type: relType, weight, provenance: prov });
  }

  const edgeList = Array.from(dedupedEdges.values());
  if (edgeList.length === 0) return [];

  const res = await client.query(
    `INSERT INTO graph_edges (src_id, dst_id, rel_type, weight, provenance, created_at)
     SELECT $1, e.dst_id, e.rel_type, e.weight, e.provenance, NOW()
     FROM UNNEST($2::text[], $3::text[], $4::double precision[], $5::text[])
       AS e(dst_id, rel_type, weight, provenance)
     JOIN graph_nodes src_n ON src_n.id = $1
     JOIN graph_nodes dst_n ON dst_n.id = e.dst_id
     ON CONFLICT (src_id, dst_id, rel_type) DO UPDATE SET
       weight = EXCLUDED.weight,
       provenance = EXCLUDED.provenance
     RETURNING *`,
    [
      cleanSrc,
      edgeList.map((e) => e.dst_id),
      edgeList.map((e) => e.rel_type),
      edgeList.map((e) => e.weight),
      edgeList.map((e) => e.provenance),
    ]
  );
  return res.rows.map(mapGraphEdgeRow);
}

export async function dbReplaceGraphEdgesForSource(pool, srcId, edges = [], opts = {}) {
  return withTransaction(pool, (client) =>
    dbReplaceGraphEdgesForSourceWithClient(client, srcId, edges, opts)
  );
}

async function dbIndexKnowledgeNoteWithClient(
  client,
  { path: rawPath, content, body, project = '', zone = '', resolveWikilink = null } = {}
) {
  const notePath = normalizeVaultPath(rawPath, { strict: true });
  const rawMarkdown = String(content !== undefined ? content : body ?? '');
  const parsed = parseMarkdownNote(rawMarkdown, { path: notePath, project, zone });
  const projection = buildNoteGraphProjection(parsed, { resolveWikilink });

  const note = await dbUpsertKnowledgeNote(client, projection.note);
  const node = await dbUpsertGraphNode(client, projection.node);
  const edges = await dbReplaceGraphEdgesForSourceWithClient(client, node.id, projection.edges, {
    targetNodes: projection.targetNodes,
  });

  return { note, node, edges, parsed };
}

export async function dbIndexKnowledgeNote(pool, opts = {}) {
  return withTransaction(pool, (client) => dbIndexKnowledgeNoteWithClient(client, opts));
}

export async function dbSearchGraphNodes(
  poolOrClient,
  { query = '', project = '', kind = '', limit = 25 } = {}
) {
  const cleanQuery = String(query || '').trim();
  const cleanProject = String(project || '').trim();
  const cleanKind = String(kind || '').trim().toLowerCase();
  const safeLimit = clampInt(limit, 1, 200, 25);

  if (!cleanQuery) {
    const res = await poolOrClient.query(
      `SELECT *, 0::double precision AS rank
       FROM graph_nodes
       WHERE ($1::text = '' OR project = $1)
         AND ($2::text = '' OR kind = $2)
       ORDER BY updated_at DESC, id ASC
       LIMIT $3`,
      [cleanProject, cleanKind, safeLimit]
    );
    return res.rows.map(mapGraphNodeRow);
  }

  const res = await poolOrClient.query(
    `SELECT *,
            ts_rank_cd(search_tsv, plainto_tsquery('english'::regconfig, $1)) AS rank
     FROM graph_nodes
     WHERE search_tsv @@ plainto_tsquery('english'::regconfig, $1)
       AND ($2::text = '' OR project = $2)
       AND ($3::text = '' OR kind = $3)
     ORDER BY rank DESC, updated_at DESC, id ASC
     LIMIT $4`,
    [cleanQuery, cleanProject, cleanKind, safeLimit]
  );
  return res.rows.map(mapGraphNodeRow);
}

export async function dbGetGraphNeighborhood(
  poolOrClient,
  {
    seedIds = [],
    maxDepth = MAX_K_HOP_DEPTH,
    maxNodes = MAX_SUBGRAPH_NODES,
    maxEdges = MAX_SUBGRAPH_EDGES,
    undirected = true,
  } = {}
) {
  const cleanSeeds = Array.from(
    new Set((Array.isArray(seedIds) ? seedIds : []).map((s) => String(s || '').trim()).filter(Boolean))
  );
  if (cleanSeeds.length === 0) {
    return { nodes: [], edges: [], depths: {}, truncated: false };
  }

  const depthLimit = clampInt(maxDepth, 0, MAX_K_HOP_DEPTH, MAX_K_HOP_DEPTH);
  const nodeLimit = clampInt(maxNodes, 1, MAX_SUBGRAPH_NODES, MAX_SUBGRAPH_NODES);
  const edgeLimit = clampInt(maxEdges, 0, MAX_SUBGRAPH_EDGES, MAX_SUBGRAPH_EDGES);

  const walkRes = await poolOrClient.query(
    `WITH RECURSIVE walk(node_id, depth) AS (
       SELECT id, 0
       FROM graph_nodes
       WHERE id = ANY($1::text[])
       UNION ALL
       SELECT
         CASE WHEN e.src_id = w.node_id THEN e.dst_id ELSE e.src_id END AS node_id,
         w.depth + 1
       FROM walk w
       JOIN graph_edges e
         ON e.src_id = w.node_id OR ($4::boolean AND e.dst_id = w.node_id)
       WHERE w.depth < $2
     ) CYCLE node_id SET is_cycle USING path_ids
     SELECT node_id, MIN(depth)::int AS depth
     FROM walk
     WHERE NOT is_cycle
     GROUP BY node_id
     ORDER BY MIN(depth) ASC, node_id ASC
     LIMIT $3`,
    [cleanSeeds, depthLimit, nodeLimit + 1, Boolean(undirected)]
  );

  const truncatedNodes = walkRes.rows.length > nodeLimit;
  const keptWalk = walkRes.rows.slice(0, nodeLimit);
  const nodeIds = keptWalk.map((r) => r.node_id);
  const depths = {};
  for (const r of keptWalk) {
    depths[r.node_id] = Number(r.depth);
  }
  if (nodeIds.length === 0) {
    return { nodes: [], edges: [], depths: {}, truncated: false };
  }

  const [nodesRes, edgesRes] = await Promise.all([
    poolOrClient.query('SELECT * FROM graph_nodes WHERE id = ANY($1::text[])', [nodeIds]),
    edgeLimit > 0
      ? poolOrClient.query(
          `SELECT * FROM graph_edges
           WHERE src_id = ANY($1::text[]) AND dst_id = ANY($1::text[])
           ORDER BY weight DESC, src_id ASC, dst_id ASC, rel_type ASC
           LIMIT $2`,
          [nodeIds, edgeLimit + 1]
        )
      : Promise.resolve({ rows: [] }),
  ]);

  const truncatedEdges = edgesRes.rows.length > edgeLimit;
  const nodes = nodesRes.rows.map((r) =>
    mapGraphNodeRow({ ...r, depth: depths[r.id] ?? 0 })
  );
  const edges = edgesRes.rows.slice(0, edgeLimit).map(mapGraphEdgeRow);

  return {
    nodes,
    edges,
    depths,
    truncated: truncatedNodes || truncatedEdges,
  };
}

export async function dbGetKnowledgeSyncState(poolOrClient, vaultId = 'default') {
  const cleanVault = String(vaultId || 'default').trim() || 'default';
  const res = await poolOrClient.query(
    'SELECT * FROM knowledge_sync_state WHERE vault_id = $1',
    [cleanVault]
  );
  return mapKnowledgeSyncStateRow(res.rows[0]);
}

export async function dbAcquireKnowledgeSyncLease(
  pool,
  { vaultId = 'default', runnerId, leaseTtlSeconds = 60, now = null } = {}
) {
  const cleanVault = String(vaultId || 'default').trim() || 'default';
  const cleanRunner = String(runnerId || '').trim().slice(0, 120);
  if (!cleanRunner) throw httpError(400, 'runnerId is required to acquire knowledge sync lease.');
  const ttl = clampInt(leaseTtlSeconds, 5, 3600, 60);
  const nowDate = now ? new Date(now) : new Date();
  const expiresAt = new Date(nowDate.getTime() + ttl * 1000);

  return withTransaction(pool, async (client) => {
    await client.query(
      'INSERT INTO knowledge_sync_state (vault_id) VALUES ($1) ON CONFLICT (vault_id) DO NOTHING',
      [cleanVault]
    );
    const acq = await client.query(
      `UPDATE knowledge_sync_state
       SET lease_runner_id = $2,
           lease_expires_at = $3,
           updated_at = $4
       WHERE vault_id = $1
         AND (
           lease_runner_id = ''
           OR lease_runner_id = $2
           OR lease_expires_at IS NULL
           OR lease_expires_at <= $4
         )
       RETURNING *`,
      [cleanVault, cleanRunner, expiresAt.toISOString(), nowDate.toISOString()]
    );
    if (acq.rows[0]) {
      return { acquired: true, state: mapKnowledgeSyncStateRow(acq.rows[0]) };
    }
    const cur = await client.query('SELECT * FROM knowledge_sync_state WHERE vault_id = $1', [
      cleanVault,
    ]);
    return { acquired: false, state: mapKnowledgeSyncStateRow(cur.rows[0]) };
  });
}

export async function dbReleaseKnowledgeSyncLease(
  poolOrClient,
  { vaultId = 'default', runnerId } = {}
) {
  const cleanVault = String(vaultId || 'default').trim() || 'default';
  const cleanRunner = String(runnerId || '').trim();
  const res = await poolOrClient.query(
    `UPDATE knowledge_sync_state
     SET lease_runner_id = '',
         lease_expires_at = NULL,
         updated_at = NOW()
     WHERE vault_id = $1 AND lease_runner_id = $2
     RETURNING *`,
    [cleanVault, cleanRunner]
  );
  return {
    released: Boolean(res.rows[0]),
    state: res.rows[0]
      ? mapKnowledgeSyncStateRow(res.rows[0])
      : await dbGetKnowledgeSyncState(poolOrClient, cleanVault),
  };
}

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

/**
 * Race-safe merge for `knowledge_sync_state.repo_head_shas` patches.
 * Preserves concurrent project SHAs and `_agent_refresh.requestedProjects` flags:
 * - Merges `_agent_refresh.shas` rather than replacing the map.
 * - Merges `_agent_refresh.requestedProjects`, keeping the newer `requestedAt` per slug.
 * - Applies `_agent_refresh.consumedRequests` (`{ [slug]: consumedRequestedAt }`) by clearing
 *   ONLY flags whose `requestedAt <= consumedRequestedAt`, preserving concurrent newer flags.
 */
export function mergeKnowledgeRepoHeadShas(existingShas = {}, incomingPatch = null) {
  const base = isPlainObject(existingShas) ? { ...existingShas } : {};
  if (!isPlainObject(incomingPatch)) {
    return base;
  }

  const next = { ...base };
  for (const [key, val] of Object.entries(incomingPatch)) {
    if (key === '_agent_refresh') continue;
    next[key] = val;
  }

  if (isPlainObject(incomingPatch._agent_refresh)) {
    const prevRefresh = isPlainObject(base._agent_refresh) ? base._agent_refresh : {};
    const incRefresh = incomingPatch._agent_refresh;

    const mergedShas = {
      ...(isPlainObject(prevRefresh.shas) ? prevRefresh.shas : {}),
      ...(isPlainObject(incRefresh.shas) ? incRefresh.shas : {}),
    };

    const mergedRequested = {
      ...(isPlainObject(prevRefresh.requestedProjects) ? prevRefresh.requestedProjects : {}),
    };

    if (isPlainObject(incRefresh.requestedProjects)) {
      for (const [slug, reqVal] of Object.entries(incRefresh.requestedProjects)) {
        if (!slug) continue;
        if (!reqVal) {
          delete mergedRequested[slug];
          continue;
        }
        const prevEntry = mergedRequested[slug];
        const prevAt = String(prevEntry?.requestedAt || '');
        const incAt = String(reqVal?.requestedAt || '');
        if (!prevEntry || !prevAt || !incAt || incAt >= prevAt) {
          mergedRequested[slug] = reqVal;
        }
      }
    }

    if (isPlainObject(incRefresh.consumedRequests)) {
      for (const [slug, consumedAtRaw] of Object.entries(incRefresh.consumedRequests)) {
        const currentEntry = mergedRequested[slug];
        if (!currentEntry) continue;
        const consumedAt = String(consumedAtRaw || '');
        const currentAt = String(currentEntry?.requestedAt || '');
        if (!consumedAt || !currentAt || currentAt <= consumedAt) {
          delete mergedRequested[slug];
        }
      }
    }

    const mergedRefresh = {
      ...prevRefresh,
      ...incRefresh,
      shas: mergedShas,
      requestedProjects: mergedRequested,
    };
    delete mergedRefresh.consumedRequests;
    next._agent_refresh = mergedRefresh;
  }

  return next;
}

async function dbUpdateKnowledgeSyncStateWithClient(
  client,
  {
    vaultId = 'default',
    repoHeadShas = undefined,
    lastSyncStatus = undefined,
    lastError = undefined,
    lastSyncAt = undefined,
  } = {}
) {
  const cleanVault = String(vaultId || 'default').trim() || 'default';
  await client.query(
    'INSERT INTO knowledge_sync_state (vault_id) VALUES ($1) ON CONFLICT (vault_id) DO NOTHING',
    [cleanVault]
  );
  const existingRes = await client.query(
    'SELECT * FROM knowledge_sync_state WHERE vault_id = $1 FOR UPDATE',
    [cleanVault]
  );
  const existing = mapKnowledgeSyncStateRow(existingRes.rows[0]);
  const nextRepoHeadShas = mergeKnowledgeRepoHeadShas(existing?.repo_head_shas, repoHeadShas);
  const nextStatus =
    lastSyncStatus !== undefined ? String(lastSyncStatus || 'idle') : existing?.last_sync_status || 'idle';
  const nextError =
    lastError !== undefined ? String(lastError || '') : existing?.last_error || '';
  const nextSyncAt =
    lastSyncAt !== undefined
      ? lastSyncAt
        ? new Date(lastSyncAt).toISOString()
        : null
      : existing?.last_sync_at || null;

  const res = await client.query(
    `UPDATE knowledge_sync_state
     SET repo_head_shas = $2::jsonb,
         last_sync_status = $3,
         last_error = $4,
         last_sync_at = $5,
         updated_at = NOW()
     WHERE vault_id = $1
     RETURNING *`,
    [cleanVault, JSON.stringify(nextRepoHeadShas), nextStatus, nextError, nextSyncAt]
  );
  return mapKnowledgeSyncStateRow(res.rows[0]);
}

export async function dbUpdateKnowledgeSyncState(poolOrClient, opts = {}) {
  if (typeof poolOrClient?.connect === 'function') {
    return withTransaction(poolOrClient, (client) =>
      dbUpdateKnowledgeSyncStateWithClient(client, opts)
    );
  }
  return dbUpdateKnowledgeSyncStateWithClient(poolOrClient, opts);
}

export async function dbEnqueueKnowledgePendingWrite(
  poolOrClient,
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
  const propId = proposalId || proposal_id || null;
  const id = crypto.randomUUID();

  const res = await poolOrClient.query(
    `INSERT INTO knowledge_pending_writes (
      id, note_path, operation, content, expected_rev_sha, new_rev_sha, proposal_id, status, created_at, updated_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',NOW(),NOW())
    RETURNING *`,
    [id, cleanPath, op, bodyContent, expSha, nextSha, propId]
  );
  return mapKnowledgePendingWriteRow(res.rows[0]);
}

export async function dbListKnowledgePendingWrites(
  poolOrClient,
  { status = '', notePath = '', limit = 50 } = {}
) {
  const safeLimit = clampInt(limit, 1, 200, 50);
  const cleanStatus = String(status || '').trim().toLowerCase();
  const cleanPath = notePath ? normalizeVaultPath(notePath) : '';
  const res = await poolOrClient.query(
    `SELECT * FROM knowledge_pending_writes
     WHERE ($1::text = '' OR status = $1)
       AND ($2::text = '' OR note_path = $2)
     ORDER BY created_at ASC
     LIMIT $3`,
    [cleanStatus, cleanPath, safeLimit]
  );
  return res.rows.map(mapKnowledgePendingWriteRow);
}

export async function dbClaimKnowledgePendingWrites(
  pool,
  { runnerId, limit = 20 } = {}
) {
  const cleanRunner = String(runnerId || '').trim().slice(0, 120);
  if (!cleanRunner) throw httpError(400, 'runnerId is required to claim pending writes.');
  const safeLimit = clampInt(limit, 1, 100, 20);

  return withTransaction(pool, async (client) => {
    const res = await client.query(
      `WITH picked AS (
         SELECT id
         FROM knowledge_pending_writes
         WHERE status = 'pending'
         ORDER BY created_at ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED
       )
       UPDATE knowledge_pending_writes w
       SET status = 'claimed',
           claimed_by_runner_id = $1,
           claimed_at = NOW(),
           updated_at = NOW()
       FROM picked
       WHERE w.id = picked.id
       RETURNING w.*`,
      [cleanRunner, safeLimit]
    );
    return res.rows.map(mapKnowledgePendingWriteRow);
  });
}

export async function dbCompleteKnowledgePendingWrite(
  poolOrClient,
  id,
  { status = 'applied', error = '' } = {}
) {
  const cleanId = String(id || '').trim();
  if (!UUID_RE.test(cleanId)) {
    throw httpError(404, `Knowledge pending write "${id}" not found.`);
  }
  const cleanStatus = String(status || 'applied').trim().toLowerCase();
  if (!VALID_PENDING_WRITE_STATUSES.has(cleanStatus) || cleanStatus === 'pending') {
    throw httpError(400, `Invalid completion status "${status}".`);
  }
  const res = await poolOrClient.query(
    `UPDATE knowledge_pending_writes
     SET status = $2,
         error = $3,
         applied_at = CASE WHEN $2 = 'applied' THEN NOW() ELSE applied_at END,
         updated_at = NOW()
     WHERE id = $1
     RETURNING *`,
    [cleanId, cleanStatus, String(error || '').slice(0, 2000)]
  );
  if (!res.rows[0]) throw httpError(404, `Knowledge pending write "${id}" not found.`);
  return mapKnowledgePendingWriteRow(res.rows[0]);
}

/**
 * Dedicated `mode = 'note_update'` approval handler executed inside DbStore.approveProposal()'s
 * transaction BEFORE the generic `prop.item_id` fallback.
 * - Verifies `expected_rev_sha === current rev_sha` (throws HTTP 409 on drift)
 * - Updates `knowledge_notes` & re-indexes its graph neighborhood
 * - Enqueues a `knowledge_pending_writes` outbox entry for runner disk sync
 * - NEVER mutates `prop.item_id`
 */
export async function dbApproveNoteUpdateProposal(client, prop, { author = 'user' } = {}) {
  const payload = prop?.payload && typeof prop.payload === 'object' ? prop.payload : {};
  const notePath = normalizeVaultPath(payload.note_path ?? payload.notePath ?? '', {
    strict: true,
  });

  const existingRes = await client.query(
    'SELECT * FROM knowledge_notes WHERE path = $1 FOR UPDATE',
    [notePath]
  );
  const existing = existingRes.rows[0] ? mapKnowledgeNoteRow(existingRes.rows[0]) : null;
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

  const indexed = await dbIndexKnowledgeNoteWithClient(client, {
    path: notePath,
    content: nextContent,
    project: String(payload.project || existing?.project || '').trim(),
    zone: String(payload.zone || existing?.zone || '').trim(),
  });

  const pendingWrite = await dbEnqueueKnowledgePendingWrite(client, {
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

export const KNOWLEDGE_VAULT_SETTINGS_KEY = 'knowledge_vault_settings';

export function normalizeKnowledgeVaultSettings(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const policy = String(src.secretPolicy ?? src.secret_policy ?? 'redact')
    .trim()
    .toLowerCase();
  return {
    vaultId: String(src.vaultId ?? src.vault_id ?? 'default').trim() || 'default',
    vaultOwnerRunnerId: String(
      src.vaultOwnerRunnerId ?? src.vault_owner_runner_id ?? ''
    )
      .trim()
      .slice(0, 120),
    vaultRepoUrl: String(src.vaultRepoUrl ?? src.vault_repo_url ?? '')
      .trim()
      .slice(0, 500),
    vaultLocalPath: String(src.vaultLocalPath ?? src.vault_local_path ?? '')
      .trim()
      .slice(0, 500),
    secretPolicy: policy === 'block' ? 'block' : 'redact',
    includeKanban: Boolean(src.includeKanban ?? src.include_kanban ?? false),
    initialized: Boolean(src.initialized),
    initializedAt: src.initializedAt || src.initialized_at || null,
    initializedBy: String(src.initializedBy ?? src.initialized_by ?? '').trim().slice(0, 120),
  };
}

export async function dbGetKnowledgeNotesByPaths(poolOrClient, paths = []) {
  const cleanPaths = Array.from(
    new Set((Array.isArray(paths) ? paths : []).map((p) => normalizeVaultPath(p)).filter(Boolean))
  );
  if (cleanPaths.length === 0) return [];
  const res = await poolOrClient.query(
    'SELECT * FROM knowledge_notes WHERE path = ANY($1::text[])',
    [cleanPaths]
  );
  return res.rows.map(mapKnowledgeNoteRow);
}

export async function dbGetGraphNode(poolOrClient, id) {
  const cleanId = String(id || '').trim();
  if (!cleanId) return null;
  const res = await poolOrClient.query('SELECT * FROM graph_nodes WHERE id = $1', [cleanId]);
  return mapGraphNodeRow(res.rows[0]);
}

export async function dbListGraphNodes(
  poolOrClient,
  { project = '', kind = '', prefix = '', limit = 50 } = {}
) {
  const cleanProject = String(project || '').trim();
  const cleanKind = String(kind || '').trim().toLowerCase();
  const cleanPrefix = String(prefix || '').trim().toLowerCase();
  const safeLimit = clampInt(limit, 1, 500, 50);

  const res = await poolOrClient.query(
    `SELECT * FROM graph_nodes
     WHERE ($1::text = '' OR project = $1)
       AND ($2::text = '' OR kind = $2)
       AND (
         $3::text = ''
         OR LOWER(title) LIKE '%' || $3 || '%'
         OR LOWER(path) LIKE '%' || $3 || '%'
         OR LOWER(id) LIKE '%' || $3 || '%'
       )
     ORDER BY
       CASE WHEN $3::text <> '' AND LOWER(title) LIKE $3 || '%' THEN 0 ELSE 1 END,
       updated_at DESC,
       id ASC
     LIMIT $4`,
    [cleanProject, cleanKind, cleanPrefix, safeLimit]
  );
  return res.rows.map(mapGraphNodeRow);
}

export async function dbListGraphEdgesForNode(poolOrClient, nodeId) {
  const cleanId = String(nodeId || '').trim();
  if (!cleanId) return { inbound: [], outbound: [] };
  const [outRes, inRes] = await Promise.all([
    poolOrClient.query(
      'SELECT * FROM graph_edges WHERE src_id = $1 ORDER BY weight DESC, dst_id ASC, rel_type ASC LIMIT 200',
      [cleanId]
    ),
    poolOrClient.query(
      'SELECT * FROM graph_edges WHERE dst_id = $1 ORDER BY weight DESC, src_id ASC, rel_type ASC LIMIT 200',
      [cleanId]
    ),
  ]);
  return {
    outbound: outRes.rows.map(mapGraphEdgeRow),
    inbound: inRes.rows.map(mapGraphEdgeRow),
  };
}

/**
 * Batch-ingest static code-symbol graph nodes (`code_file` + `symbol`) and edges
 * (`imports`, `exports_symbol`), then join directly with persisted
 * `qa_project_state.tree_snapshot` (`codePaths`, `routes`) inside Postgres to emit
 * `qa_covers_code` edges without reading `.handoff/qa.json` from disk.
 */
export async function dbIngestProjectCodeGraph(
  pool,
  { project, nodes = [], edges = [], replaceProject = true } = {}
) {
  const cleanProject = String(project || '').trim();
  if (!cleanProject) {
    throw httpError(400, 'project is required to ingest a code graph.');
  }

  return withTransaction(pool, async (client) => {
    const validNodes = [];
    const seenNodeIds = new Set();
    const codeFilePaths = [];
    let codeFileCount = 0;
    let symbolCount = 0;

    for (const rawNode of Array.isArray(nodes) ? nodes : []) {
      if (!rawNode?.id) continue;
      const norm = normalizeNodeInput({ ...rawNode, project: rawNode.project || cleanProject, kind: 'code' });
      if (seenNodeIds.has(norm.id)) continue;
      seenNodeIds.add(norm.id);
      validNodes.push(norm);
      if (norm.metadata?.nodeType === 'symbol') {
        symbolCount += 1;
      } else {
        codeFileCount += 1;
        if (norm.path) codeFilePaths.push(norm.path);
      }
    }

    // Read persisted QA tree_snapshot directly from Postgres (zero disk I/O)
    const qaRes = await client.query(
      'SELECT tree_snapshot, head_sha FROM qa_project_state WHERE project_slug = $1',
      [cleanProject]
    );
    const treeSnapshot = qaRes.rows[0]?.tree_snapshot || null;

    // Also include existing code_file paths in DB when replaceProject is false
    let effectiveCodePaths = codeFilePaths;
    if (!replaceProject) {
      const existingRes = await client.query(
        `SELECT path FROM graph_nodes
         WHERE project = $1 AND kind = 'code' AND COALESCE(metadata->>'nodeType', 'code_file') = 'code_file'`,
        [cleanProject]
      );
      effectiveCodePaths = Array.from(
        new Set([...codeFilePaths, ...existingRes.rows.map((r) => r.path).filter(Boolean)])
      );
    }

    const qaJoin = buildQaCodeCoverageGraph({
      project: cleanProject,
      treeSnapshot,
      codeFilePaths: effectiveCodePaths,
    });

    const allNodes = [...validNodes];
    for (const qn of qaJoin.qaNodes) {
      const norm = normalizeNodeInput(qn);
      if (!seenNodeIds.has(norm.id)) {
        seenNodeIds.add(norm.id);
        allNodes.push(norm);
      }
    }

    if (replaceProject) {
      // Remove previous code_graph & qa_tree_join edges for this project and prune ONLY stale
      // indexer-owned nodes that have no remaining non-indexer edges (preserving frontmatter `documents_code` nodes).
      await client.query(
        `DELETE FROM graph_edges
         WHERE provenance IN ($1, $2)
           AND src_id IN (SELECT id FROM graph_nodes WHERE project = $3 AND kind = 'code')`,
        [CODE_GRAPH_PROVENANCE, QA_TREE_JOIN_PROVENANCE, cleanProject]
      );
      const keepIds = Array.from(seenNodeIds);
      if (keepIds.length > 0) {
        await client.query(
          `DELETE FROM graph_nodes gn
           WHERE gn.project = $1
             AND gn.kind = 'code'
             AND (gn.id LIKE 'code:' || $1 || ':%' OR gn.id LIKE 'qa:' || $1 || ':%')
             AND gn.metadata->>'nodeType' IN ('code_file', 'symbol', 'qa_module', 'qa_feature')
             AND NOT EXISTS (
               SELECT 1 FROM graph_edges ge
               WHERE (ge.src_id = gn.id OR ge.dst_id = gn.id)
                 AND ge.provenance NOT IN ($2, $3)
             )
             AND NOT (gn.id = ANY($4::text[]))`,
          [cleanProject, CODE_GRAPH_PROVENANCE, QA_TREE_JOIN_PROVENANCE, keepIds]
        );
      } else {
        await client.query(
          `DELETE FROM graph_nodes gn
           WHERE gn.project = $1
             AND gn.kind = 'code'
             AND (gn.id LIKE 'code:' || $1 || ':%' OR gn.id LIKE 'qa:' || $1 || ':%')
             AND gn.metadata->>'nodeType' IN ('code_file', 'symbol', 'qa_module', 'qa_feature')
             AND NOT EXISTS (
               SELECT 1 FROM graph_edges ge
               WHERE (ge.src_id = gn.id OR ge.dst_id = gn.id)
                 AND ge.provenance NOT IN ($2, $3)
             )`,
          [cleanProject, CODE_GRAPH_PROVENANCE, QA_TREE_JOIN_PROVENANCE]
        );
      }
    }

    if (allNodes.length > 0) {
      await client.query(
        `INSERT INTO graph_nodes (
           id, kind, project, title, path, content_sha, body_excerpt, metadata, created_at, updated_at
         )
         SELECT t.id, t.kind, t.project, t.title, t.path, t.content_sha, t.body_excerpt, t.metadata::jsonb, NOW(), NOW()
         FROM UNNEST(
           $1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[]
         ) AS t(id, kind, project, title, path, content_sha, body_excerpt, metadata)
         ON CONFLICT (id) DO UPDATE SET
           kind = EXCLUDED.kind,
           project = EXCLUDED.project,
           title = EXCLUDED.title,
           path = EXCLUDED.path,
           content_sha = EXCLUDED.content_sha,
           body_excerpt = EXCLUDED.body_excerpt,
           metadata = EXCLUDED.metadata,
           updated_at = NOW()`,
        [
          allNodes.map((n) => n.id),
          allNodes.map((n) => n.kind),
          allNodes.map((n) => n.project),
          allNodes.map((n) => n.title),
          allNodes.map((n) => n.path),
          allNodes.map((n) => n.content_sha),
          allNodes.map((n) => n.body_excerpt),
          allNodes.map((n) => JSON.stringify(n.metadata)),
        ]
      );
    }

    const dedupEdges = new Map();
    for (const rawEdge of [...(Array.isArray(edges) ? edges : []), ...qaJoin.qaEdges]) {
      if (!rawEdge) continue;
      const srcId = String(rawEdge.src_id ?? rawEdge.srcId ?? '').trim();
      const dstId = String(rawEdge.dst_id ?? rawEdge.dstId ?? '').trim();
      const relType = String(rawEdge.rel_type ?? rawEdge.relType ?? '').trim();
      if (!srcId || !dstId || !relType || srcId === dstId) continue;
      const weight =
        Number.isFinite(Number(rawEdge.weight)) && Number(rawEdge.weight) >= 0
          ? Number(rawEdge.weight)
          : 1.0;
      const provenance = String(rawEdge.provenance || CODE_GRAPH_PROVENANCE).trim();
      dedupEdges.set(`${srcId}::${dstId}::${relType}`, {
        src_id: srcId,
        dst_id: dstId,
        rel_type: relType,
        weight,
        provenance,
      });
    }

    const edgeList = Array.from(dedupEdges.values());
    let insertedEdgesCount = 0;
    if (edgeList.length > 0) {
      const edgeRes = await client.query(
        `INSERT INTO graph_edges (src_id, dst_id, rel_type, weight, provenance, created_at)
         SELECT e.src_id, e.dst_id, e.rel_type, e.weight, e.provenance, NOW()
         FROM UNNEST($1::text[], $2::text[], $3::text[], $4::double precision[], $5::text[])
           AS e(src_id, dst_id, rel_type, weight, provenance)
         JOIN graph_nodes src_n ON src_n.id = e.src_id
         JOIN graph_nodes dst_n ON dst_n.id = e.dst_id
         ON CONFLICT (src_id, dst_id, rel_type) DO UPDATE SET
           weight = EXCLUDED.weight,
           provenance = EXCLUDED.provenance`,
        [
          edgeList.map((e) => e.src_id),
          edgeList.map((e) => e.dst_id),
          edgeList.map((e) => e.rel_type),
          edgeList.map((e) => e.weight),
          edgeList.map((e) => e.provenance),
        ]
      );
      insertedEdgesCount = edgeRes.rowCount || edgeList.length;
    }

    return {
      project: cleanProject,
      codeFileCount,
      symbolCount,
      codeEdgeCount: edgeList.filter((e) => e.provenance === CODE_GRAPH_PROVENANCE).length,
      qaNodeCount: qaJoin.qaNodes.length,
      qaCoverageEdgeCount: qaJoin.qaEdges.length,
      matchedCodePaths: qaJoin.matchedCodePaths,
      insertedEdgesCount,
    };
  });
}

export async function dbGetKnowledgeHandoffExport(poolOrClient) {
  const [projectsRes, itemsRes, plansRes] = await Promise.all([
    poolOrClient.query(
      `SELECT slug, name, description, repo, default_branch, color
       FROM projects
       ORDER BY CASE WHEN slug = 'general' THEN 0 ELSE 1 END, slug ASC`
    ),
    poolOrClient.query(
      `SELECT id, project_slug, type, title, status, priority, labels, code_branch, code_pr, body, created_at, updated_at
       FROM items
       WHERE type NOT IN ('agent', 'qa_agent')
       ORDER BY project_slug ASC, updated_at DESC, id ASC
       LIMIT 2000`
    ),
    poolOrClient.query(
      `SELECT p.id, p.item_id, p.mode, p.title, p.summary, p.status, p.payload, p.created_at, i.project_slug
       FROM proposals p
       LEFT JOIN items i ON i.id = p.item_id
       WHERE p.mode = 'plan' AND p.status IN ('pending', 'approved')
       ORDER BY p.created_at DESC
       LIMIT 300`
    ),
  ]);

  return {
    projects: projectsRes.rows.map((r) => ({
      slug: r.slug,
      name: r.name,
      description: r.description || '',
      repo: r.repo || '',
      default_branch: r.default_branch || 'main',
      color: r.color || '#6366f1',
    })),
    items: itemsRes.rows.map((r) => ({
      id: r.id,
      project: r.project_slug,
      type: r.type,
      title: r.title,
      status: r.status,
      priority: r.priority,
      labels: Array.isArray(r.labels) ? r.labels : [],
      code_branch: r.code_branch || '',
      code_pr: r.code_pr || '',
      body: r.body || '',
      created_at: toIso(r.created_at),
      updated_at: toIso(r.updated_at),
    })),
    plans: plansRes.rows.map((r) => ({
      id: r.id,
      item_id: r.item_id || '',
      project: r.project_slug || r.payload?.project || 'general',
      title: r.title || '',
      summary: r.summary || '',
      status: r.status,
      plan_markdown: String(r.payload?.plan || r.payload?.body || r.summary || ''),
      created_at: toIso(r.created_at),
    })),
  };
}

export async function dbGetKnowledgeStats(poolOrClient) {
  const [notesRes, nodesRes, edgesRes, writesRes] = await Promise.all([
    poolOrClient.query('SELECT COUNT(*)::int AS count FROM knowledge_notes'),
    poolOrClient.query('SELECT COUNT(*)::int AS count FROM graph_nodes'),
    poolOrClient.query('SELECT COUNT(*)::int AS count FROM graph_edges'),
    poolOrClient.query(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'pending')::int AS pending_count,
         COUNT(*) FILTER (WHERE status = 'claimed')::int AS claimed_count,
         COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_count
       FROM knowledge_pending_writes`
    ),
  ]);
  return {
    notesCount: Number(notesRes.rows[0]?.count || 0),
    nodesCount: Number(nodesRes.rows[0]?.count || 0),
    edgesCount: Number(edgesRes.rows[0]?.count || 0),
    pendingWritesCount: Number(writesRes.rows[0]?.pending_count || 0),
    claimedWritesCount: Number(writesRes.rows[0]?.claimed_count || 0),
    failedWritesCount: Number(writesRes.rows[0]?.failed_count || 0),
  };
}

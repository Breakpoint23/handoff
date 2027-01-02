import { performance } from 'node:perf_hooks';

/**
 * Cycle-Safe Bounded k-Hop Subgraph Extractor, Weighted Personalized PageRank (PPR),
 * and Token/Byte-Budgeted Context Packer (FEAT-115).
 * Pure ESM with zero external dependencies.
 */

export const MAX_K_HOP_DEPTH = 3;
export const MAX_SUBGRAPH_NODES = 500;
export const MAX_SUBGRAPH_EDGES = 2000;
export const DEFAULT_PPR_ITERATIONS = 20;
const MIN_PPR_ITERATIONS = 1;
const MAX_PPR_ITERATIONS = 50;
export const DEFAULT_PPR_ALPHA = 0.15;
export const DEFAULT_CONTEXT_BUDGET_BYTES = 6144;
export const HARD_MAX_CONTEXT_BUDGET_BYTES = 8192;

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function normalizeEdgeWeight(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return 1.0;
  return n;
}

/**
 * Build a reusable adjacency index from an edge list.
 * Each entry maps nodeId -> Array<{ to, weight, rel_type, direction }>.
 */
export function buildAdjacencyIndex(edges = [], { undirected = true } = {}) {
  const adj = new Map();
  const pushEdge = (from, to, weight, relType, direction) => {
    let list = adj.get(from);
    if (!list) {
      list = [];
      adj.set(from, list);
    }
    list.push({ to, weight, rel_type: relType, direction });
  };

  for (const edge of edges || []) {
    if (!edge) continue;
    const src = String(edge.src_id ?? edge.srcId ?? '').trim();
    const dst = String(edge.dst_id ?? edge.dstId ?? '').trim();
    if (!src || !dst || src === dst) continue;
    const weight = normalizeEdgeWeight(edge.weight);
    const relType = String(edge.rel_type ?? edge.relType ?? 'wikilink');
    pushEdge(src, dst, weight, relType, 'out');
    if (undirected) {
      pushEdge(dst, src, weight, relType, 'in');
    }
  }
  return adj;
}

/**
 * Cycle-safe bounded k-hop BFS traversal.
 * Hard-clamps depth <= 3, collected nodes <= 500, and collected edges <= 2000.
 */
export function extractBoundedSubgraph({
  edges = [],
  adjacency = null,
  seedIds = [],
  maxDepth = MAX_K_HOP_DEPTH,
  maxNodes = MAX_SUBGRAPH_NODES,
  maxEdges = MAX_SUBGRAPH_EDGES,
  undirected = true,
} = {}) {
  const depthLimit = clampInt(maxDepth, 0, MAX_K_HOP_DEPTH, MAX_K_HOP_DEPTH);
  const nodeLimit = clampInt(maxNodes, 1, MAX_SUBGRAPH_NODES, MAX_SUBGRAPH_NODES);
  const edgeLimit = clampInt(maxEdges, 0, MAX_SUBGRAPH_EDGES, MAX_SUBGRAPH_EDGES);

  const adj = adjacency instanceof Map ? adjacency : buildAdjacencyIndex(edges, { undirected });
  const depths = new Map();
  const nodeToIdx = new Map();
  const nodeIds = [];
  const collectedEdges = [];
  const seenByPair = new Map(); // ((uIdx << 10) | vIdx) -> rel_type string | Set<string>
  const queue = [];
  let truncated = false;

  const tryAddEdge = (uIdx, vIdx, srcId, dstId, relType, weight) => {
    const pairKey = (uIdx << 10) | vIdx;
    const existing = seenByPair.get(pairKey);
    if (existing === relType) return;
    if (existing !== undefined && typeof existing !== 'string' && existing.has(relType)) return;
    if (collectedEdges.length >= edgeLimit) {
      truncated = true;
      return;
    }
    if (existing === undefined) {
      seenByPair.set(pairKey, relType);
    } else if (typeof existing === 'string') {
      seenByPair.set(pairKey, new Set([existing, relType]));
    } else {
      existing.add(relType);
    }
    collectedEdges.push({ src_id: srcId, dst_id: dstId, rel_type: relType, weight });
  };

  for (const rawSeed of seedIds || []) {
    const id = String(rawSeed || '').trim();
    if (!id || depths.has(id)) continue;
    if (nodeIds.length >= nodeLimit) {
      truncated = true;
      break;
    }
    depths.set(id, 0);
    nodeToIdx.set(id, nodeIds.length);
    nodeIds.push(id);
    queue.push(id);
  }

  let head = 0;
  while (head < queue.length) {
    if (truncated && nodeIds.length >= nodeLimit && collectedEdges.length >= edgeLimit) break;
    const current = queue[head];
    head += 1;
    const currentDepth = depths.get(current) ?? 0;
    if (currentDepth >= depthLimit) continue;

    const neighbors = adj.get(current);
    if (!neighbors || neighbors.length === 0) continue;
    const curIdx = nodeToIdx.get(current);

    for (let i = 0; i < neighbors.length; i += 1) {
      const nb = neighbors[i];
      const nextId = nb.to;
      let nextIdx = nodeToIdx.get(nextId);

      if (nextIdx === undefined) {
        if (nodeIds.length >= nodeLimit) {
          truncated = true;
          continue;
        }
        nextIdx = nodeIds.length;
        depths.set(nextId, currentDepth + 1);
        nodeToIdx.set(nextId, nextIdx);
        nodeIds.push(nextId);
        queue.push(nextId);
      }

      if (nb.direction === 'in') {
        tryAddEdge(nextIdx, curIdx, nextId, current, nb.rel_type, nb.weight);
      } else {
        tryAddEdge(curIdx, nextIdx, current, nextId, nb.rel_type, nb.weight);
      }

      if (truncated && nodeIds.length >= nodeLimit && collectedEdges.length >= edgeLimit) break;
    }
  }

  // Capture induced edges among frontier nodes (at depth == depthLimit) without adding new nodes
  if (collectedEdges.length < edgeLimit) {
    for (let i = 0; i < nodeIds.length; i += 1) {
      const u = nodeIds[i];
      if ((depths.get(u) ?? 0) < depthLimit) continue;
      const neighbors = adj.get(u);
      if (!neighbors) continue;
      for (let j = 0; j < neighbors.length; j += 1) {
        const nb = neighbors[j];
        const vIdx = nodeToIdx.get(nb.to);
        if (vIdx === undefined) continue;
        if (nb.direction === 'in') {
          tryAddEdge(vIdx, i, nb.to, u, nb.rel_type, nb.weight);
        } else {
          tryAddEdge(i, vIdx, u, nb.to, nb.rel_type, nb.weight);
        }
        if (truncated && collectedEdges.length >= edgeLimit) break;
      }
      if (truncated && collectedEdges.length >= edgeLimit) break;
    }
  }

  return {
    nodeIds,
    edges: collectedEdges,
    depths,
    truncated,
  };
}

function normalizeSeeds(seeds) {
  const map = new Map();
  if (Array.isArray(seeds)) {
    for (const entry of seeds) {
      if (typeof entry === 'string') {
        const id = entry.trim();
        if (id) map.set(id, (map.get(id) || 0) + 1);
      } else if (entry && typeof entry === 'object' && entry.id) {
        const id = String(entry.id).trim();
        const w = normalizeEdgeWeight(entry.weight ?? 1);
        if (id && w > 0) map.set(id, (map.get(id) || 0) + w);
      }
    }
  } else if (seeds instanceof Map) {
    for (const [k, v] of seeds.entries()) {
      const id = String(k || '').trim();
      const w = normalizeEdgeWeight(v);
      if (id && w > 0) map.set(id, w);
    }
  } else if (seeds && typeof seeds === 'object') {
    for (const [k, v] of Object.entries(seeds)) {
      const id = String(k || '').trim();
      const w = normalizeEdgeWeight(v);
      if (id && w > 0) map.set(id, w);
    }
  }

  let total = 0;
  for (const w of map.values()) total += w;
  if (total <= 0) return new Map();

  const normalized = new Map();
  for (const [id, w] of map.entries()) {
    normalized.set(id, w / total);
  }
  return normalized;
}

/**
 * Weighted Personalized PageRank (15–20 iterations default) using dense typed arrays
 * for predictable sub-millisecond to single-digit-millisecond execution.
 *
 * When `bounded` is true (default), extracts a cycle-safe bounded k-hop subgraph
 * (`maxDepth <= 3`, `<= 500` nodes, `<= 2000` edges) before ranking.
 * Set `bounded: false` to rank directly over a pre-supplied graph (e.g. benchmarks).
 */
export function runPersonalizedPageRank({
  nodes = [],
  edges = [],
  adjacency = null,
  seeds = [],
  alpha = DEFAULT_PPR_ALPHA,
  iterations = DEFAULT_PPR_ITERATIONS,
  maxDepth = MAX_K_HOP_DEPTH,
  maxNodes = MAX_SUBGRAPH_NODES,
  maxEdges = MAX_SUBGRAPH_EDGES,
  bounded = true,
  undirected = true,
  tolerance = 1e-7,
} = {}) {
  const startMs = performance.now();
  const seedWeights = normalizeSeeds(seeds);
  if (seedWeights.size === 0) {
    return {
      scores: [],
      scoreMap: new Map(),
      iterationsRun: 0,
      nodeCount: 0,
      edgeCount: 0,
      truncated: false,
      elapsedMs: performance.now() - startMs,
    };
  }

  const safeAlpha = Number.isFinite(Number(alpha))
    ? Math.max(0.01, Math.min(0.99, Number(alpha)))
    : DEFAULT_PPR_ALPHA;
  const maxIter = clampInt(
    iterations,
    MIN_PPR_ITERATIONS,
    MAX_PPR_ITERATIONS,
    DEFAULT_PPR_ITERATIONS
  );

  let activeNodeIds;
  let activeEdges;
  let depths = new Map();
  let truncated = false;

  if (bounded) {
    const sub = extractBoundedSubgraph({
      edges,
      adjacency,
      seedIds: Array.from(seedWeights.keys()),
      maxDepth,
      maxNodes,
      maxEdges,
      undirected,
    });
    activeNodeIds = sub.nodeIds;
    activeEdges = sub.edges;
    depths = sub.depths;
    truncated = sub.truncated;
  } else {
    const idSet = new Set();
    for (const id of seedWeights.keys()) {
      idSet.add(id);
      depths.set(id, 0);
    }
    for (const n of nodes || []) {
      const id = typeof n === 'string' ? n.trim() : String(n?.id || '').trim();
      if (id) idSet.add(id);
    }
    for (const e of edges || []) {
      const s = String(e?.src_id ?? e?.srcId ?? '').trim();
      const d = String(e?.dst_id ?? e?.dstId ?? '').trim();
      if (s) idSet.add(s);
      if (d) idSet.add(d);
    }
    activeNodeIds = Array.from(idSet);
    activeEdges = edges || [];
  }

  const n = activeNodeIds.length;
  if (n === 0) {
    return {
      scores: [],
      scoreMap: new Map(),
      iterationsRun: 0,
      nodeCount: 0,
      edgeCount: 0,
      truncated,
      elapsedMs: performance.now() - startMs,
    };
  }

  const idToIdx = new Map();
  for (let i = 0; i < n; i += 1) {
    idToIdx.set(activeNodeIds[i], i);
  }

  // Build compact directed edge arrays (and reverse edges if undirected)
  const rawEdgeCount = activeEdges.length;
  const maxDirEdges = undirected ? rawEdgeCount * 2 : rawEdgeCount;
  const edgeSrc = new Int32Array(maxDirEdges);
  const edgeDst = new Int32Array(maxDirEdges);
  const edgeW = new Float64Array(maxDirEdges);
  const outWeight = new Float64Array(n);
  let dirEdgeCount = 0;

  for (let i = 0; i < rawEdgeCount; i += 1) {
    const e = activeEdges[i];
    if (!e) continue;
    const u = idToIdx.get(e.src_id ?? e.srcId);
    const v = idToIdx.get(e.dst_id ?? e.dstId);
    if (u === undefined || v === undefined || u === v) continue;
    const w = normalizeEdgeWeight(e.weight);
    if (w <= 0) continue;

    edgeSrc[dirEdgeCount] = u;
    edgeDst[dirEdgeCount] = v;
    edgeW[dirEdgeCount] = w;
    outWeight[u] += w;
    dirEdgeCount += 1;

    if (undirected) {
      edgeSrc[dirEdgeCount] = v;
      edgeDst[dirEdgeCount] = u;
      edgeW[dirEdgeCount] = w;
      outWeight[v] += w;
      dirEdgeCount += 1;
    }
  }

  // Precompute normalized transition weights per directed edge
  for (let i = 0; i < dirEdgeCount; i += 1) {
    const u = edgeSrc[i];
    const totalOut = outWeight[u];
    edgeW[i] = totalOut > 0 ? edgeW[i] / totalOut : 0;
  }

  // Track dangling nodes (outWeight === 0)
  const danglingIndices = [];
  for (let i = 0; i < n; i += 1) {
    if (outWeight[i] === 0) danglingIndices.push(i);
  }

  // Personalization vector p and initial rank vector r
  const p = new Float64Array(n);
  let seedMass = 0;
  for (const [id, w] of seedWeights.entries()) {
    const idx = idToIdx.get(id);
    if (idx !== undefined) {
      p[idx] = w;
      seedMass += w;
    }
  }
  if (seedMass > 0 && Math.abs(seedMass - 1) > 1e-12) {
    for (let i = 0; i < n; i += 1) p[i] /= seedMass;
  }

  let rank = new Float64Array(p);
  let nextRank = new Float64Array(n);
  const damping = 1 - safeAlpha;
  let iterationsRun = 0;

  for (let iter = 0; iter < maxIter; iter += 1) {
    iterationsRun = iter + 1;
    nextRank.fill(0);

    let danglingMass = 0;
    for (let d = 0; d < danglingIndices.length; d += 1) {
      danglingMass += rank[danglingIndices[d]];
    }

    const teleportScale = safeAlpha + damping * danglingMass;
    for (let i = 0; i < n; i += 1) {
      if (p[i] > 0) nextRank[i] = teleportScale * p[i];
    }

    for (let e = 0; e < dirEdgeCount; e += 1) {
      const u = edgeSrc[e];
      const v = edgeDst[e];
      nextRank[v] += damping * rank[u] * edgeW[e];
    }

    let l1Diff = 0;
    for (let i = 0; i < n; i += 1) {
      l1Diff += Math.abs(nextRank[i] - rank[i]);
    }

    const tmp = rank;
    rank = nextRank;
    nextRank = tmp;

    if (l1Diff <= tolerance) break;
  }

  const scores = new Array(n);
  const scoreMap = new Map();
  for (let i = 0; i < n; i += 1) {
    const id = activeNodeIds[i];
    const score = rank[i];
    scoreMap.set(id, score);
    scores[i] = {
      id,
      score,
      depth: depths.has(id) ? depths.get(id) : -1,
      isSeed: seedWeights.has(id),
    };
  }

  scores.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.id.localeCompare(b.id);
  });

  return {
    scores,
    scoreMap,
    iterationsRun,
    nodeCount: n,
    edgeCount: rawEdgeCount,
    truncated,
    elapsedMs: performance.now() - startMs,
  };
}

function truncateUtf8Bytes(text, maxBytes) {
  const str = String(text ?? '');
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const suffix = '…';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const limit = Math.max(0, maxBytes - suffixBytes);
  let low = 0;
  let high = str.length;
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (Buffer.byteLength(str.slice(0, mid), 'utf8') <= limit) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  return low > 0 ? str.slice(0, low).trimEnd() + suffix : '';
}

function lookupNote(notesById, id) {
  if (!notesById) return null;
  if (typeof notesById.get === 'function') return notesById.get(id) || null;
  return notesById[id] || null;
}

/**
 * Token/byte-budgeted context packer (<= 4-8 KB, hard capped at 8192 bytes).
 * Formats highest-ranked PPR notes into a compact Markdown context block.
 */
export function packContextBudget({
  rankedNodes = [],
  notesById = new Map(),
  maxBytes = DEFAULT_CONTEXT_BUDGET_BYTES,
  hardMaxBytes = HARD_MAX_CONTEXT_BUDGET_BYTES,
  includeFrontmatter = false,
} = {}) {
  const hardLimit = clampInt(
    hardMaxBytes,
    256,
    HARD_MAX_CONTEXT_BUDGET_BYTES,
    HARD_MAX_CONTEXT_BUDGET_BYTES
  );
  const budget = clampInt(maxBytes, 256, hardLimit, DEFAULT_CONTEXT_BUDGET_BYTES);

  const chunks = [];
  const included = [];
  let usedBytes = 0;
  let omittedCount = 0;
  const separator = '\n\n';
  const sepBytes = Buffer.byteLength(separator, 'utf8');

  for (const entry of rankedNodes || []) {
    if (!entry?.id) continue;
    const note = lookupNote(notesById, entry.id);
    if (!note) {
      omittedCount += 1;
      continue;
    }

    const title = String(note.title || entry.title || entry.id).trim();
    const notePath = String(note.path || entry.path || '').trim();
    const scoreStr = Number.isFinite(Number(entry.score)) ? Number(entry.score).toFixed(4) : '0.0000';
    const header = `### ${title}${notePath ? ` (${notePath})` : ''} [score: ${scoreStr}]\n`;

    let bodyText = String(note.body ?? note.body_excerpt ?? '').replace(/\r\n/g, '\n').trim();
    if (!includeFrontmatter && /^---[ \t]*\n/.test(bodyText)) {
      const fmCloseMatch = bodyText.slice(4).match(/\n(?:---|\.\.\.)[ \t]*(?:\n|$)/);
      if (fmCloseMatch && fmCloseMatch.index !== undefined) {
        bodyText = bodyText.slice(4 + fmCloseMatch.index + fmCloseMatch[0].length).trim();
      }
    }

    const prefixBytes = chunks.length > 0 ? sepBytes : 0;
    const remaining = budget - usedBytes - prefixBytes;
    const headerBytes = Buffer.byteLength(header, 'utf8');

    if (remaining <= headerBytes + 16) {
      omittedCount += 1;
      continue;
    }

    const fullEntry = `${header}${bodyText}`;
    const fullBytes = Buffer.byteLength(fullEntry, 'utf8');
    let finalChunk = fullEntry;
    let wasTruncated = false;

    if (fullBytes > remaining) {
      const allowedBodyBytes = remaining - headerBytes;
      const truncatedBody = truncateUtf8Bytes(bodyText, allowedBodyBytes);
      if (!truncatedBody) {
        omittedCount += 1;
        continue;
      }
      finalChunk = `${header}${truncatedBody}`;
      wasTruncated = true;
    }

    const chunkBytes = Buffer.byteLength(finalChunk, 'utf8');
    if (usedBytes + prefixBytes + chunkBytes > budget) {
      omittedCount += 1;
      continue;
    }

    chunks.push(finalChunk);
    usedBytes += prefixBytes + chunkBytes;
    included.push({
      id: entry.id,
      path: notePath,
      title,
      score: Number(entry.score || 0),
      bytes: chunkBytes,
      truncated: wasTruncated,
    });
  }

  const text = chunks.join(separator);
  return {
    text,
    byteLength: Buffer.byteLength(text, 'utf8'),
    maxBytes: budget,
    included,
    omittedCount,
  };
}

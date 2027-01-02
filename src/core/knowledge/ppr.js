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

// Module-level scratch table for synchronous bounded subgraph edge deduplication
// (eliminates per-call 8192-slot array allocations and GC pauses under concurrent load).
const PAIR_TABLE_SIZE = 8192;
const PAIR_TABLE_MASK = PAIR_TABLE_SIZE - 1;
const SCRATCH_PAIR_KEYS = new Int32Array(PAIR_TABLE_SIZE);
const SCRATCH_PAIR_GEN = new Int32Array(PAIR_TABLE_SIZE);
const SCRATCH_PAIR_RELS = new Array(PAIR_TABLE_SIZE);
const SCRATCH_TOUCHED_SLOTS = new Int32Array(MAX_SUBGRAPH_EDGES);
let scratchPairGeneration = 0;

function extractBoundedSubgraphCore({
  edges = [],
  adjacency = null,
  seedIds = [],
  maxDepth = MAX_K_HOP_DEPTH,
  maxNodes = MAX_SUBGRAPH_NODES,
  maxEdges = MAX_SUBGRAPH_EDGES,
  undirected = true,
  collectEdgeObjects = true,
} = {}) {
  const depthLimit = clampInt(maxDepth, 0, MAX_K_HOP_DEPTH, MAX_K_HOP_DEPTH);
  const nodeLimit = clampInt(maxNodes, 1, MAX_SUBGRAPH_NODES, MAX_SUBGRAPH_NODES);
  const edgeLimit = clampInt(maxEdges, 0, MAX_SUBGRAPH_EDGES, MAX_SUBGRAPH_EDGES);

  const adj = adjacency instanceof Map ? adjacency : buildAdjacencyIndex(edges, { undirected });
  const nodeToIdx = new Map();
  const nodeIds = [];
  const depthArr = new Int32Array(nodeLimit);
  const queueIdx = new Int32Array(nodeLimit);
  let queueTail = 0;

  const collectedEdges = collectEdgeObjects ? [] : null;
  const edgeSrc = collectEdgeObjects ? null : new Int32Array(edgeLimit);
  const edgeDst = collectEdgeObjects ? null : new Int32Array(edgeLimit);
  const edgeW = collectEdgeObjects ? null : new Float64Array(edgeLimit);
  let edgeCount = 0;

  scratchPairGeneration += 1;
  if (scratchPairGeneration >= 0x3fffffff) {
    SCRATCH_PAIR_GEN.fill(0);
    scratchPairGeneration = 1;
  }
  const gen = scratchPairGeneration;
  let touchedCount = 0;
  let truncated = false;

  const tryAddEdge = (uIdx, vIdx, srcId, dstId, relType, weight) => {
    if (edgeLimit === 0) {
      truncated = true;
      return;
    }
    const pairCode = ((uIdx << 10) | vIdx) + 1;
    let slot = (Math.imul(pairCode, 2654435761) >>> 19) & PAIR_TABLE_MASK;
    while (true) {
      if (SCRATCH_PAIR_GEN[slot] !== gen) {
        if (edgeCount >= edgeLimit) {
          truncated = true;
          return;
        }
        SCRATCH_PAIR_GEN[slot] = gen;
        SCRATCH_PAIR_KEYS[slot] = pairCode;
        SCRATCH_PAIR_RELS[slot] = relType;
        SCRATCH_TOUCHED_SLOTS[touchedCount++] = slot;
        break;
      }
      if (SCRATCH_PAIR_KEYS[slot] === pairCode) {
        const existing = SCRATCH_PAIR_RELS[slot];
        if (existing === relType) return;
        if (typeof existing !== 'string' && existing.has(relType)) return;
        if (edgeCount >= edgeLimit) {
          truncated = true;
          return;
        }
        if (typeof existing === 'string') {
          SCRATCH_PAIR_RELS[slot] = new Set([existing, relType]);
        } else {
          existing.add(relType);
        }
        break;
      }
      slot = (slot + 1) & PAIR_TABLE_MASK;
    }

    if (collectEdgeObjects) {
      collectedEdges.push({ src_id: srcId, dst_id: dstId, rel_type: relType, weight });
    } else {
      edgeSrc[edgeCount] = uIdx;
      edgeDst[edgeCount] = vIdx;
      edgeW[edgeCount] = weight;
    }
    edgeCount += 1;
  };

  try {
    for (const rawSeed of seedIds || []) {
      const id = String(rawSeed || '').trim();
      if (!id || nodeToIdx.has(id)) continue;
      if (nodeIds.length >= nodeLimit) {
        truncated = true;
        break;
      }
      const idx = nodeIds.length;
      depthArr[idx] = 0;
      nodeToIdx.set(id, idx);
      nodeIds.push(id);
      queueIdx[queueTail++] = idx;
    }

    let head = 0;
    while (head < queueTail) {
      if (truncated && nodeIds.length >= nodeLimit && edgeCount >= edgeLimit) break;
      const curIdx = queueIdx[head++];
      const currentDepth = depthArr[curIdx];
      if (currentDepth >= depthLimit) continue;

      const current = nodeIds[curIdx];
      const neighbors = adj.get(current);
      if (!neighbors || neighbors.length === 0) continue;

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
          depthArr[nextIdx] = currentDepth + 1;
          nodeToIdx.set(nextId, nextIdx);
          nodeIds.push(nextId);
          queueIdx[queueTail++] = nextIdx;
        }

        if (nb.direction === 'in') {
          tryAddEdge(nextIdx, curIdx, nextId, current, nb.rel_type, nb.weight);
        } else {
          tryAddEdge(curIdx, nextIdx, current, nextId, nb.rel_type, nb.weight);
        }

        if (truncated && nodeIds.length >= nodeLimit && edgeCount >= edgeLimit) break;
      }
    }

    // Capture induced edges among frontier nodes (at depth == depthLimit) without adding new nodes
    if (edgeCount < edgeLimit) {
      const totalNodes = nodeIds.length;
      for (let i = 0; i < totalNodes; i += 1) {
        if (depthArr[i] < depthLimit) continue;
        const u = nodeIds[i];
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
          if (truncated && edgeCount >= edgeLimit) break;
        }
        if (truncated && edgeCount >= edgeLimit) break;
      }
    }
  } finally {
    for (let i = 0; i < touchedCount; i += 1) {
      SCRATCH_PAIR_RELS[SCRATCH_TOUCHED_SLOTS[i]] = undefined;
    }
  }

  return {
    nodeIds,
    nodeToIdx,
    depthArr,
    edges: collectedEdges,
    edgeSrc,
    edgeDst,
    edgeW,
    edgeCount,
    truncated,
  };
}

/**
 * Cycle-safe bounded k-hop BFS traversal.
 * Hard-clamps depth <= 3, collected nodes <= 500, and collected edges <= 2000.
 */
export function extractBoundedSubgraph(opts = {}) {
  const res = extractBoundedSubgraphCore({ ...opts, collectEdgeObjects: true });
  const depths = new Map();
  for (let i = 0; i < res.nodeIds.length; i += 1) {
    depths.set(res.nodeIds[i], res.depthArr[i]);
  }
  return {
    nodeIds: res.nodeIds,
    edges: res.edges,
    depths,
    truncated: res.truncated,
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
  let idToIdx;
  let depthArr = null;
  let depths = null;
  let rawEdgeCount = 0;
  let edgeSrc;
  let edgeDst;
  let edgeW;
  let outWeight;
  let dirEdgeCount = 0;
  let truncated = false;

  if (bounded) {
    const sub = extractBoundedSubgraphCore({
      edges,
      adjacency,
      seedIds: Array.from(seedWeights.keys()),
      maxDepth,
      maxNodes,
      maxEdges,
      undirected,
      collectEdgeObjects: false,
    });
    activeNodeIds = sub.nodeIds;
    idToIdx = sub.nodeToIdx;
    depthArr = sub.depthArr;
    rawEdgeCount = sub.edgeCount;
    truncated = sub.truncated;

    const nBounded = activeNodeIds.length;
    if (nBounded === 0) {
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

    const maxDirEdges = undirected ? rawEdgeCount * 2 : rawEdgeCount;
    edgeSrc = new Int32Array(maxDirEdges);
    edgeDst = new Int32Array(maxDirEdges);
    edgeW = new Float64Array(maxDirEdges);
    outWeight = new Float64Array(nBounded);
    const sArr = sub.edgeSrc;
    const dArr = sub.edgeDst;
    const wArr = sub.edgeW;

    for (let i = 0; i < rawEdgeCount; i += 1) {
      const u = sArr[i];
      const v = dArr[i];
      const w = wArr[i];
      if (u === v || w <= 0) continue;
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
  } else {
    const idSet = new Set();
    depths = new Map();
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
    const nUnbounded = activeNodeIds.length;
    if (nUnbounded === 0) {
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

    idToIdx = new Map();
    for (let i = 0; i < nUnbounded; i += 1) {
      idToIdx.set(activeNodeIds[i], i);
    }

    const activeEdges = edges || [];
    rawEdgeCount = activeEdges.length;
    const maxDirEdges = undirected ? rawEdgeCount * 2 : rawEdgeCount;
    edgeSrc = new Int32Array(maxDirEdges);
    edgeDst = new Int32Array(maxDirEdges);
    edgeW = new Float64Array(maxDirEdges);
    outWeight = new Float64Array(nUnbounded);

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
  }

  const n = activeNodeIds.length;
  const damping = 1 - safeAlpha;

  // Precompute damped normalized transition weights per directed edge
  for (let i = 0; i < dirEdgeCount; i += 1) {
    const u = edgeSrc[i];
    const totalOut = outWeight[u];
    edgeW[i] = totalOut > 0 ? (damping * edgeW[i]) / totalOut : 0;
  }

  // Track dangling nodes (outWeight === 0)
  const danglingIndices = [];
  for (let i = 0; i < n; i += 1) {
    if (outWeight[i] === 0) danglingIndices.push(i);
  }

  // Personalization vector p and initial rank vector r
  const p = new Float64Array(n);
  const seedIdxList = [];
  let seedMass = 0;
  for (const [id, w] of seedWeights.entries()) {
    const idx = idToIdx.get(id);
    if (idx !== undefined) {
      p[idx] = w;
      seedIdxList.push(idx);
      seedMass += w;
    }
  }
  if (seedMass > 0 && Math.abs(seedMass - 1) > 1e-12) {
    for (let i = 0; i < seedIdxList.length; i += 1) {
      p[seedIdxList[i]] /= seedMass;
    }
  }

  let rank = new Float64Array(p);
  let nextRank = new Float64Array(n);
  let iterationsRun = 0;
  const danglingCount = danglingIndices.length;
  const seedCount = seedIdxList.length;

  for (let iter = 0; iter < maxIter; iter += 1) {
    iterationsRun = iter + 1;
    nextRank.fill(0);

    let danglingMass = 0;
    for (let d = 0; d < danglingCount; d += 1) {
      danglingMass += rank[danglingIndices[d]];
    }

    const teleportScale = safeAlpha + damping * danglingMass;
    for (let s = 0; s < seedCount; s += 1) {
      const idx = seedIdxList[s];
      nextRank[idx] = teleportScale * p[idx];
    }

    for (let e = 0; e < dirEdgeCount; e += 1) {
      nextRank[edgeDst[e]] += rank[edgeSrc[e]] * edgeW[e];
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
      depth: depthArr !== null ? depthArr[i] : depths.has(id) ? depths.get(id) : -1,
      isSeed: p[i] > 0,
    };
  }

  scores.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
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

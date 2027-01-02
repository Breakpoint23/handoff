/**
 * Interactive Local & Global Knowledge Graph Explorer (FEAT-120)
 *
 * Pure-ESM, zero-dependency, strictly CSP-compliant SVG force-directed graph explorer.
 * Reuses Handoff's visual theme & `.qa-pill` token conventions from `qa-tree-visuals.js`.
 *
 * Capabilities:
 * - Deterministic force-directed layout (`computeForceLayout`) for Local (1–3 hop) & Global graphs
 * - Node-kind color legend & toggle filters (`note`, `adr`, `item`, `qa_feature`, `code_file`, `tag`)
 * - Edge-type filters (`wikilink`, `embed`, `tagged`, `mentions_item`, `documents_code`, `imports`, `qa_covers_code`, ...)
 * - Interactive pan (drag background), zoom (wheel & +/-/Fit controls), node dragging
 * - Hover & keyboard focus neighbor highlighting (dims non-adjacent nodes/edges)
 * - Click-to-open navigation (notes, ADRs, items, tags, code/QA nodes)
 */

import { escapeHtml } from './minimal-views.js';
import { renderIcon } from './icons.js';

export const GRAPH_NODE_KIND_META = Object.freeze([
  { key: 'note', label: 'Note', color: '#6366f1', stroke: '#818cf8', radius: 9 },
  { key: 'adr', label: 'ADR', color: '#a855f7', stroke: '#c084fc', radius: 10 },
  { key: 'item', label: 'Ticket', color: '#f59e0b', stroke: '#fbbf24', radius: 10 },
  { key: 'qa_feature', label: 'QA Feature', color: '#10b981', stroke: '#34d399', radius: 9 },
  { key: 'code_file', label: 'Code File', color: '#06b6d4', stroke: '#22d3ee', radius: 8 },
  { key: 'tag', label: 'Tag', color: '#ec4899', stroke: '#f472b6', radius: 7 },
  { key: 'other', label: 'Other', color: '#94a3b8', stroke: '#cbd5e1', radius: 7 },
]);

const KIND_META_BY_KEY = new Map(GRAPH_NODE_KIND_META.map((m) => [m.key, m]));
const CORE_LEGEND_KINDS = ['note', 'adr', 'item', 'qa_feature', 'code_file', 'tag'];

const MIN_ZOOM = 0.3;
const MAX_ZOOM = 3.0;
const MAX_LAYOUT_NODES = 240;

/**
 * Normalize raw Knowledge Graph node into one of the 6 core visual kinds (+ `other`).
 */
export function classifyGraphNodeKind(node) {
  if (!node || typeof node !== 'object') return 'other';
  const rawKind = String(node.kind || '').trim().toLowerCase();
  const id = String(node.id || '').trim();
  const path = String(node.path || '').trim();
  const title = String(node.title || '').trim();
  const metaType = String(
    node.metadata?.type || node.frontmatter?.type || ''
  )
    .trim()
    .toLowerCase();
  const nodeType = String(node.metadata?.nodeType || '').trim().toLowerCase();

  if (rawKind === 'adr') return 'adr';
  if (rawKind === 'note') {
    if (
      metaType === 'adr' ||
      /(?:^|\/)adr[-_ ]/i.test(path) ||
      /^adr[-_ :\d]/i.test(title)
    ) {
      return 'adr';
    }
    return 'note';
  }
  if (rawKind === 'item' || id.startsWith('item:')) return 'item';
  if (
    rawKind === 'qa_feature' ||
    id.startsWith('qa:') ||
    nodeType === 'qa_feature' ||
    nodeType === 'qa_module'
  ) {
    return 'qa_feature';
  }
  if (rawKind === 'code_file' || rawKind === 'code' || id.startsWith('code:')) {
    return 'code_file';
  }
  if (rawKind === 'tag' || id.startsWith('tag:')) return 'tag';
  return 'other';
}

function getGraphNodeKindMeta(kindKey) {
  return KIND_META_BY_KEY.get(kindKey) || KIND_META_BY_KEY.get('other');
}

function hashStringDeterministic(str) {
  let h = 2166136261;
  const s = String(str || '');
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function shortNodeLabel(node, visualKind) {
  const rawTitle = String(node?.title || '').trim();
  if (rawTitle) {
    return rawTitle.length > 26 ? `${rawTitle.slice(0, 25)}…` : rawTitle;
  }
  const path = String(node?.path || '').trim();
  if (path) {
    const base = path.split('/').pop() || path;
    const clean = base.replace(/\.md$/i, '');
    return clean.length > 26 ? `${clean.slice(0, 25)}…` : clean;
  }
  const id = String(node?.id || '').trim();
  const stripped = id.replace(/^(?:note|item|tag|code|qa|project|unresolved):/, '');
  if (visualKind === 'tag' && !stripped.startsWith('#')) return `#${stripped}`;
  return stripped.length > 26 ? `${stripped.slice(0, 25)}…` : stripped || 'node';
}

/**
 * Normalize & filter graph nodes/edges by active node-kind and edge-type filters.
 * Returns normalized nodes, filtered edges, kind counts, edge-type counts, and neighbor adjacency.
 */
export function filterGraphSubgraph(
  rawNodes = [],
  rawEdges = [],
  {
    hiddenKinds = null,
    hiddenEdgeTypes = null,
    seedId = '',
  } = {}
) {
  const hiddenKindSet =
    hiddenKinds instanceof Set
      ? hiddenKinds
      : new Set(Array.isArray(hiddenKinds) ? hiddenKinds : []);
  const hiddenEdgeSet =
    hiddenEdgeTypes instanceof Set
      ? hiddenEdgeTypes
      : new Set(Array.isArray(hiddenEdgeTypes) ? hiddenEdgeTypes : []);

  const kindCounts = new Map(GRAPH_NODE_KIND_META.map((m) => [m.key, 0]));
  const normalizedAllNodes = [];
  const seenIds = new Set();

  for (const n of Array.isArray(rawNodes) ? rawNodes : []) {
    if (!n || !n.id) continue;
    const id = String(n.id).trim();
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    const visualKind = classifyGraphNodeKind(n);
    kindCounts.set(visualKind, (kindCounts.get(visualKind) || 0) + 1);
    normalizedAllNodes.push({
      ...n,
      id,
      visualKind,
      label: shortNodeLabel(n, visualKind),
      isSeed: Boolean(seedId && id === seedId),
    });
    if (normalizedAllNodes.length >= MAX_LAYOUT_NODES) break;
  }

  const visibleNodes = normalizedAllNodes.filter(
    (n) => n.isSeed || !hiddenKindSet.has(n.visualKind)
  );
  const visibleNodeIdSet = new Set(visibleNodes.map((n) => n.id));

  const edgeTypeCounts = new Map();
  const visibleEdges = [];
  const seenEdgeKeys = new Set();

  for (const e of Array.isArray(rawEdges) ? rawEdges : []) {
    if (!e || !e.src_id || !e.dst_id) continue;
    const src = String(e.src_id).trim();
    const dst = String(e.dst_id).trim();
    if (!src || !dst || src === dst) continue;
    if (!visibleNodeIdSet.has(src) || !visibleNodeIdSet.has(dst)) continue;
    const rel = String(e.rel_type || 'link').trim() || 'link';
    const dedupeKey = `${src}::${dst}::${rel}`;
    if (seenEdgeKeys.has(dedupeKey)) continue;
    seenEdgeKeys.add(dedupeKey);
    edgeTypeCounts.set(rel, (edgeTypeCounts.get(rel) || 0) + 1);
    if (hiddenEdgeSet.has(rel)) continue;
    visibleEdges.push({
      src_id: src,
      dst_id: dst,
      rel_type: rel,
      weight: Number.isFinite(Number(e.weight)) ? Number(e.weight) : 1,
    });
  }

  const neighborMap = new Map();
  const degreeMap = new Map();
  for (const n of visibleNodes) {
    neighborMap.set(n.id, new Set());
    degreeMap.set(n.id, 0);
  }
  for (const e of visibleEdges) {
    neighborMap.get(e.src_id)?.add(e.dst_id);
    neighborMap.get(e.dst_id)?.add(e.src_id);
    degreeMap.set(e.src_id, (degreeMap.get(e.src_id) || 0) + 1);
    degreeMap.set(e.dst_id, (degreeMap.get(e.dst_id) || 0) + 1);
  }

  return {
    allNodeCount: normalizedAllNodes.length,
    nodes: visibleNodes,
    edges: visibleEdges,
    kindCounts,
    edgeTypeCounts,
    neighborMap,
    degreeMap,
  };
}

/**
 * Deterministic Fruchterman-Reingold force-directed layout.
 * Zero Math.random(), bounded complexity, smooth concentric seeding by hop depth.
 */
export function computeForceLayout(
  nodes = [],
  edges = [],
  { width = 640, height = 420, seedId = '', iterations = 75 } = {}
) {
  const safeW = Math.max(240, Number(width) || 640);
  const safeH = Math.max(180, Number(height) || 420);
  const cx = safeW / 2;
  const cy = safeH / 2;

  const list = Array.isArray(nodes) ? nodes.slice(0, MAX_LAYOUT_NODES) : [];
  const count = list.length;
  const positions = new Map();

  if (count === 0) {
    return { positions, width: safeW, height: safeH };
  }
  if (count === 1) {
    positions.set(list[0].id, { x: cx, y: cy });
    return { positions, width: safeW, height: safeH };
  }

  const idxById = new Map();
  const xs = new Float64Array(count);
  const ys = new Float64Array(count);
  const dxs = new Float64Array(count);
  const dys = new Float64Array(count);
  const isSeedArr = new Uint8Array(count);

  const baseRadius = Math.min(safeW, safeH) * 0.34;
  for (let i = 0; i < count; i += 1) {
    const n = list[i];
    idxById.set(n.id, i);
    const isSeed = Boolean((seedId && n.id === seedId) || n.isSeed);
    isSeedArr[i] = isSeed ? 1 : 0;
    if (isSeed) {
      xs[i] = cx;
      ys[i] = cy;
      continue;
    }
    const h = hashStringDeterministic(n.id);
    const depth = Number.isFinite(Number(n.depth)) && Number(n.depth) > 0 ? Number(n.depth) : 1;
    const ringFactor = Math.min(1.15, 0.42 + depth * 0.25);
    const angle = ((i / Math.max(1, count - 1)) * Math.PI * 2) + ((h % 360) * Math.PI) / 1800;
    const jitter = 0.88 + ((h >>> 8) % 24) / 100;
    xs[i] = cx + Math.cos(angle) * baseRadius * ringFactor * jitter;
    ys[i] = cy + Math.sin(angle) * baseRadius * ringFactor * jitter;
  }

  const edgePairs = [];
  for (const e of Array.isArray(edges) ? edges : []) {
    const si = idxById.get(e.src_id);
    const di = idxById.get(e.dst_id);
    if (si === undefined || di === undefined || si === di) continue;
    edgePairs.push([si, di, Math.max(0.4, Math.min(2.0, Number(e.weight) || 1))]);
  }

  const area = safeW * safeH;
  const k = Math.max(28, Math.sqrt(area / count) * 0.62);
  const kSq = k * k;
  const iters = Math.max(15, Math.min(120, Number(iterations) || 75));

  for (let iter = 0; iter < iters; iter += 1) {
    dxs.fill(0);
    dys.fill(0);

    // Pairwise repulsion
    for (let i = 0; i < count; i += 1) {
      for (let j = i + 1; j < count; j += 1) {
        let dx = xs[i] - xs[j];
        let dy = ys[i] - ys[j];
        let distSq = dx * dx + dy * dy;
        if (distSq < 1) {
          dx = ((i % 2 === 0 ? 1 : -1) * 0.7);
          dy = ((j % 2 === 0 ? 1 : -1) * 0.7);
          distSq = dx * dx + dy * dy;
        }
        const dist = Math.sqrt(distSq);
        const force = kSq / dist;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        dxs[i] += fx;
        dys[i] += fy;
        dxs[j] -= fx;
        dys[j] -= fy;
      }
    }

    // Spring attraction along edges
    for (let eIdx = 0; eIdx < edgePairs.length; eIdx += 1) {
      const [si, di, w] = edgePairs[eIdx];
      const dx = xs[si] - xs[di];
      const dy = ys[si] - ys[di];
      const dist = Math.sqrt(dx * dx + dy * dy) || 0.01;
      const force = ((dist * dist) / k) * (0.55 + w * 0.2);
      const fx = (dx / dist) * force;
      const fy = (dy / dist) * force;
      dxs[si] -= fx;
      dys[si] -= fy;
      dxs[di] += fx;
      dys[di] += fy;
    }

    // Center gravity
    const gravity = 0.06;
    for (let i = 0; i < count; i += 1) {
      dxs[i] += (cx - xs[i]) * gravity;
      dys[i] += (cy - ys[i]) * gravity;
    }

    const temp = Math.max(1.5, (Math.min(safeW, safeH) * 0.14) * (1 - iter / (iters + 4)));
    for (let i = 0; i < count; i += 1) {
      if (isSeedArr[i]) {
        // Keep focal node near center for readable local neighborhood
        xs[i] = cx + (xs[i] - cx) * 0.5;
        ys[i] = cy + (ys[i] - cy) * 0.5;
        continue;
      }
      const disp = Math.sqrt(dxs[i] * dxs[i] + dys[i] * dys[i]);
      if (disp > 0) {
        const capped = Math.min(disp, temp);
        xs[i] += (dxs[i] / disp) * capped;
        ys[i] += (dys[i] / disp) * capped;
      }
    }
  }

  // Fit smoothly inside padded bounds
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < count; i += 1) {
    if (xs[i] < minX) minX = xs[i];
    if (xs[i] > maxX) maxX = xs[i];
    if (ys[i] < minY) minY = ys[i];
    if (ys[i] > maxY) maxY = ys[i];
  }

  const padX = Math.min(54, safeW * 0.12);
  const padY = Math.min(42, safeH * 0.12);
  const spanX = Math.max(1, maxX - minX);
  const spanY = Math.max(1, maxY - minY);
  const availW = Math.max(60, safeW - padX * 2);
  const availH = Math.max(60, safeH - padY * 2);
  const scale = Math.min(availW / spanX, availH / spanY, 1.35);
  const midX = (minX + maxX) / 2;
  const midY = (minY + maxY) / 2;

  for (let i = 0; i < count; i += 1) {
    const nx = Math.round((cx + (xs[i] - midX) * scale) * 10) / 10;
    const ny = Math.round((cy + (ys[i] - midY) * scale) * 10) / 10;
    positions.set(list[i].id, { x: nx, y: ny });
  }

  return { positions, width: safeW, height: safeH };
}

/**
 * Pure CSP-safe HTML renderer for the interactive Local/Global Graph Explorer.
 */
export function renderGraphExplorerHtml({
  nodes = [],
  edges = [],
  mode = 'local',
  seedId = '',
  depth = 2,
  hiddenKinds = null,
  hiddenEdgeTypes = null,
  hoveredNodeId = '',
  zoom = 1,
  panX = 0,
  panY = 0,
  width = 640,
  height = 420,
  positions = null,
  compact = false,
  loading = false,
  error = '',
  title = '',
  showGlobalToggle = false,
} = {}) {
  const cleanMode = mode === 'global' ? 'global' : 'local';
  const safeDepth = Math.max(1, Math.min(3, Number(depth) || 2));
  const safeZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number(zoom) || 1));
  const safePanX = Number.isFinite(Number(panX)) ? Number(panX) : 0;
  const safePanY = Number.isFinite(Number(panY)) ? Number(panY) : 0;
  const hiddenKindSet =
    hiddenKinds instanceof Set
      ? hiddenKinds
      : new Set(Array.isArray(hiddenKinds) ? hiddenKinds : []);
  const hiddenEdgeSet =
    hiddenEdgeTypes instanceof Set
      ? hiddenEdgeTypes
      : new Set(Array.isArray(hiddenEdgeTypes) ? hiddenEdgeTypes : []);

  const filtered = filterGraphSubgraph(nodes, edges, {
    hiddenKinds: hiddenKindSet,
    hiddenEdgeTypes: hiddenEdgeSet,
    seedId,
  });

  const layout =
    positions instanceof Map && positions.size > 0
      ? { positions, width, height }
      : computeForceLayout(filtered.nodes, filtered.edges, { width, height, seedId });

  const hoveredNeighbors = hoveredNodeId
    ? filtered.neighborMap.get(hoveredNodeId) || new Set()
    : null;

  const heading =
    title || (cleanMode === 'global' ? 'Global Knowledge Graph' : 'Local Graph');

  const depthControlHtml =
    cleanMode === 'local'
      ? `
        <label class="ge-depth-control" title="Neighborhood traversal depth (1–3 hops)">
          <span class="ge-depth-label">Depth</span>
          <input
            type="range"
            min="1"
            max="3"
            step="1"
            value="${safeDepth}"
            class="ge-depth-slider"
            data-graph-depth="1"
            aria-label="Local graph hop depth"
          />
          <span class="qa-pill qa-pill-muted ge-depth-val" data-graph-depth-val="1">${safeDepth} hop${safeDepth === 1 ? '' : 's'}</span>
        </label>
      `
      : '';

  const globalToggleHtml = showGlobalToggle
    ? `<button type="button" class="btn btn-ghost btn-xs" data-graph-action="open-global" title="Open full Global Graph Explorer">${renderIcon('maximize-2', { size: 11 })} Global</button>`
    : '';

  // Legend pills (core 6 kinds + other if present)
  const legendKeys = [...CORE_LEGEND_KINDS];
  if ((filtered.kindCounts.get('other') || 0) > 0) legendKeys.push('other');
  const legendHtml = legendKeys
    .map((key) => {
      const meta = getGraphNodeKindMeta(key);
      const count = filtered.kindCounts.get(key) || 0;
      const isHidden = hiddenKindSet.has(key);
      return `
        <button
          type="button"
          class="ge-legend-pill${isHidden ? ' is-hidden' : ''}${count === 0 ? ' is-zero' : ''}"
          data-graph-toggle-kind="${escapeHtml(key)}"
          aria-pressed="${isHidden ? 'false' : 'true'}"
          title="${isHidden ? 'Show' : 'Hide'} ${escapeHtml(meta.label)} nodes (${count})"
        >
          <span class="ge-legend-swatch" style="background:${escapeHtml(meta.color)}" aria-hidden="true"></span>
          <span>${escapeHtml(meta.label)}</span>
          <span class="ge-legend-count">${count}</span>
        </button>
      `;
    })
    .join('');

  // Edge type filter pills
  const edgeEntries = Array.from(filtered.edgeTypeCounts.entries()).sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
  );
  const edgeFiltersHtml =
    edgeEntries.length > 0
      ? `
        <div class="ge-edge-filters" role="group" aria-label="Filter edge types">
          <span class="ge-filter-prefix">Edges:</span>
          ${edgeEntries
            .map(([rel, cnt]) => {
              const isHidden = hiddenEdgeSet.has(rel);
              return `
                <button
                  type="button"
                  class="ge-edge-pill${isHidden ? ' is-hidden' : ''}"
                  data-graph-toggle-edge="${escapeHtml(rel)}"
                  aria-pressed="${isHidden ? 'false' : 'true'}"
                  title="${isHidden ? 'Show' : 'Hide'} ${escapeHtml(rel)} edges"
                >${escapeHtml(rel)} <span class="ge-legend-count">${cnt}</span></button>
              `;
            })
            .join('')}
        </div>
      `
      : '';

  let stageHtml = '';
  if (loading) {
    stageHtml = `
      <div class="ge-empty-stage">
        <span class="muted small">Loading graph neighborhood…</span>
      </div>
    `;
  } else if (error) {
    stageHtml = `
      <div class="ge-empty-stage">
        <span class="qa-text-warn small">${escapeHtml(error)}</span>
      </div>
    `;
  } else if (filtered.nodes.length === 0) {
    stageHtml = `
      <div class="ge-empty-stage">
        <span class="muted small">${
          filtered.allNodeCount > 0
            ? 'All nodes hidden by current kind filters.'
            : 'No graph connections yet. Link notes with [[wikilinks]], #tags, or frontmatter items.'
        }</span>
      </div>
    `;
  } else {
    const edgesSvg = filtered.edges
      .map((e, idx) => {
        const p1 = layout.positions.get(e.src_id);
        const p2 = layout.positions.get(e.dst_id);
        if (!p1 || !p2) return '';
        const isIncident =
          Boolean(hoveredNodeId) &&
          (e.src_id === hoveredNodeId || e.dst_id === hoveredNodeId);
        const isDimmed = Boolean(hoveredNodeId) && !isIncident;
        const cls = `ge-edge${isIncident ? ' is-highlighted' : ''}${isDimmed ? ' is-dimmed' : ''}`;
        return `<line class="${cls}" data-edge-idx="${idx}" data-edge-src="${escapeHtml(e.src_id)}" data-edge-dst="${escapeHtml(e.dst_id)}" data-edge-rel="${escapeHtml(e.rel_type)}" x1="${p1.x}" y1="${p1.y}" x2="${p2.x}" y2="${p2.y}" />`;
      })
      .join('');

    const nodesSvg = filtered.nodes
      .map((n) => {
        const pos = layout.positions.get(n.id) || { x: width / 2, y: height / 2 };
        const meta = getGraphNodeKindMeta(n.visualKind);
        const deg = filtered.degreeMap.get(n.id) || 0;
        const r = Math.min(16, meta.radius + Math.min(5, Math.floor(Math.sqrt(deg))));
        const isHovered = hoveredNodeId === n.id;
        const isNeighbor = Boolean(hoveredNeighbors && hoveredNeighbors.has(n.id));
        const isDimmed = Boolean(hoveredNodeId) && !isHovered && !isNeighbor;
        const cls = [
          'ge-node',
          `is-kind-${n.visualKind}`,
          n.isSeed ? 'is-seed' : '',
          isHovered ? 'is-hovered' : '',
          isNeighbor ? 'is-neighbor' : '',
          isDimmed ? 'is-dimmed' : '',
        ]
          .filter(Boolean)
          .join(' ');
        const titleText = `${meta.label}: ${n.title || n.path || n.id} (${deg} link${deg === 1 ? '' : 's'})`;
        return `
          <g
            class="${cls}"
            data-graph-node-id="${escapeHtml(n.id)}"
            data-graph-node-kind="${escapeHtml(n.visualKind)}"
            data-graph-node-raw-kind="${escapeHtml(n.kind || '')}"
            data-graph-node-path="${escapeHtml(n.path || '')}"
            data-graph-node-title="${escapeHtml(n.title || n.id)}"
            data-graph-node-degree="${deg}"
            transform="translate(${pos.x},${pos.y})"
            tabindex="0"
            role="button"
            aria-label="${escapeHtml(titleText)}"
          >
            <title>${escapeHtml(titleText)}</title>
            ${n.isSeed ? `<circle class="ge-node-halo" r="${r + 5}" fill="none" stroke="${escapeHtml(meta.stroke)}" stroke-width="1.5" stroke-dasharray="3 2" />` : ''}
            <circle class="ge-node-dot" r="${r}" fill="${escapeHtml(meta.color)}" stroke="${escapeHtml(meta.stroke)}" stroke-width="${n.isSeed ? 2.2 : 1.4}" />
            <text class="ge-node-label" x="0" y="${r + 12}" text-anchor="middle">${escapeHtml(n.label)}</text>
          </g>
        `;
      })
      .join('');

    stageHtml = `
      <div class="ge-stage" data-graph-stage="1">
        <svg
          class="ge-svg"
          data-graph-svg="1"
          viewBox="0 0 ${layout.width} ${layout.height}"
          role="img"
          aria-label="${escapeHtml(heading)}"
        >
          <g
            class="ge-transform-layer"
            data-graph-transform="1"
            transform="translate(${safePanX},${safePanY}) scale(${safeZoom})"
          >
            <g class="ge-edges">${edgesSvg}</g>
            <g class="ge-nodes">${nodesSvg}</g>
          </g>
        </svg>
      </div>
    `;
  }

  return `
    <div
      class="ge-root${compact ? ' is-compact' : ''} is-mode-${cleanMode}"
      data-graph-explorer="1"
      data-graph-mode="${cleanMode}"
    >
      <div class="ge-toolbar">
        <div class="ge-toolbar-left">
          <span class="ge-title">${renderIcon('map', { size: 13 })} ${escapeHtml(heading)}</span>
          <span class="qa-pill qa-pill-muted">${filtered.nodes.length} nodes · ${filtered.edges.length} edges</span>
        </div>
        <div class="ge-toolbar-right">
          ${depthControlHtml}
          <div class="ge-zoom-group" role="group" aria-label="Graph zoom controls">
            <button type="button" class="btn btn-ghost btn-xs" data-graph-action="zoom-out" title="Zoom out" aria-label="Zoom out">−</button>
            <span class="ge-zoom-pct" data-graph-zoom-pct="1">${Math.round(safeZoom * 100)}%</span>
            <button type="button" class="btn btn-ghost btn-xs" data-graph-action="zoom-in" title="Zoom in" aria-label="Zoom in">+</button>
            <button type="button" class="btn btn-ghost btn-xs" data-graph-action="fit" title="Reset pan and zoom">Fit</button>
          </div>
          ${globalToggleHtml}
        </div>
      </div>

      <div class="ge-legend-bar" role="group" aria-label="Node kind legend and filters">
        ${legendHtml}
      </div>
      ${edgeFiltersHtml}

      ${stageHtml}

      <div class="ge-footer-bar" data-graph-status="1">
        <span class="muted small">Drag canvas to pan · Scroll to zoom · Hover node for neighbors · Click to open</span>
      </div>
    </div>
  `;
}

/**
 * Mount an interactive Graph Explorer into `container` with smooth pan, zoom, node dragging,
 * hover neighbor highlighting, kind/edge filtering, depth slider, and click navigation.
 */
export function mountGraphExplorer(
  container,
  {
    nodes = [],
    edges = [],
    mode = 'local',
    seedId = '',
    depth = 2,
    compact = false,
    loading = false,
    error = '',
    title = '',
    showGlobalToggle = false,
    width = 640,
    height = 420,
    onDepthChange = null,
    onOpenNote = null,
    onOpenItem = null,
    onSelectTag = null,
    onSelectNode = null,
    onOpenGlobal = null,
  } = {}
) {
  if (!container) {
    return {
      update() {},
      destroy() {},
      getState() {
        return null;
      },
    };
  }

  let destroyed = false;
  const state = {
    nodes: Array.isArray(nodes) ? nodes : [],
    edges: Array.isArray(edges) ? edges : [],
    mode: mode === 'global' ? 'global' : 'local',
    seedId: String(seedId || ''),
    depth: Math.max(1, Math.min(3, Number(depth) || 2)),
    compact: Boolean(compact),
    loading: Boolean(loading),
    error: String(error || ''),
    title: String(title || ''),
    showGlobalToggle: Boolean(showGlobalToggle),
    width: Math.max(260, Number(width) || 640),
    height: Math.max(200, Number(height) || 420),
    hiddenKinds: new Set(),
    hiddenEdgeTypes: new Set(),
    zoom: 1,
    panX: 0,
    panY: 0,
    hoveredNodeId: '',
    positions: new Map(),
    neighborMap: new Map(),
  };

  let activeCleanupFns = [];

  function clearBindings() {
    for (const fn of activeCleanupFns) {
      try {
        fn();
      } catch {
        // Ignore cleanup errors
      }
    }
    activeCleanupFns = [];
  }

  function addListener(el, ev, fn, opts) {
    if (!el || typeof el.addEventListener !== 'function') return;
    el.addEventListener(ev, fn, opts);
    activeCleanupFns.push(() => el.removeEventListener(ev, fn, opts));
  }

  function applyTransformDom() {
    const layer = container.querySelector('[data-graph-transform]');
    if (layer) {
      layer.setAttribute(
        'transform',
        `translate(${Math.round(state.panX * 10) / 10},${Math.round(state.panY * 10) / 10}) scale(${Math.round(state.zoom * 1000) / 1000})`
      );
    }
    const pctEl = container.querySelector('[data-graph-zoom-pct]');
    if (pctEl) {
      pctEl.textContent = `${Math.round(state.zoom * 100)}%`;
    }
  }

  function applyHoverDom(nodeId) {
    state.hoveredNodeId = nodeId || '';
    const neighbors = nodeId ? state.neighborMap.get(nodeId) || new Set() : null;

    container.querySelectorAll('.ge-node').forEach((g) => {
      const id = g.dataset?.graphNodeId || '';
      const isHovered = Boolean(nodeId && id === nodeId);
      const isNeighbor = Boolean(neighbors && neighbors.has(id));
      const isDimmed = Boolean(nodeId && !isHovered && !isNeighbor);
      g.classList.toggle('is-hovered', isHovered);
      g.classList.toggle('is-neighbor', isNeighbor);
      g.classList.toggle('is-dimmed', isDimmed);
    });

    container.querySelectorAll('.ge-edge').forEach((line) => {
      const src = line.dataset?.edgeSrc || '';
      const dst = line.dataset?.edgeDst || '';
      const isIncident = Boolean(nodeId && (src === nodeId || dst === nodeId));
      const isDimmed = Boolean(nodeId && !isIncident);
      line.classList.toggle('is-highlighted', isIncident);
      line.classList.toggle('is-dimmed', isDimmed);
    });

    const statusEl = container.querySelector('[data-graph-status]');
    if (statusEl) {
      if (nodeId) {
        const node = state.nodes.find((n) => n.id === nodeId);
        const visualKind = classifyGraphNodeKind(node);
        const meta = getGraphNodeKindMeta(visualKind);
        const deg = state.neighborMap.get(nodeId)?.size || 0;
        const label = node?.title || node?.path || nodeId;
        statusEl.innerHTML = `
          <span class="ge-status-badge" style="border-color:${escapeHtml(meta.color)};color:${escapeHtml(meta.stroke)}">${escapeHtml(meta.label)}</span>
          <strong class="ge-status-name">${escapeHtml(label)}</strong>
          ${node?.path ? `<code class="ge-status-path">${escapeHtml(node.path)}</code>` : ''}
          <span class="muted small">${deg} connection${deg === 1 ? '' : 's'}</span>
        `;
      } else {
        statusEl.innerHTML =
          '<span class="muted small">Drag canvas to pan · Scroll to zoom · Hover node for neighbors · Click to open</span>';
      }
    }
  }

  function triggerNodeNavigation(nodeId) {
    const node = state.nodes.find((n) => n.id === nodeId);
    if (!node) return;
    const visualKind = classifyGraphNodeKind(node);
    if ((visualKind === 'note' || visualKind === 'adr') && node.path) {
      onOpenNote?.(node.path, node);
      return;
    }
    if (visualKind === 'item') {
      const itemId = String(node.id || '').replace(/^item:/i, '') || node.title;
      if (itemId) {
        onOpenItem?.(itemId.toUpperCase(), node);
        return;
      }
    }
    if (visualKind === 'tag') {
      const tag = String(node.title || node.id || '')
        .replace(/^tag:/i, '')
        .replace(/^#/, '');
      if (tag) {
        onSelectTag?.(tag, node);
        return;
      }
    }
    onSelectNode?.(node);
  }

  function recomputeLayout() {
    const filtered = filterGraphSubgraph(state.nodes, state.edges, {
      hiddenKinds: state.hiddenKinds,
      hiddenEdgeTypes: state.hiddenEdgeTypes,
      seedId: state.seedId,
    });
    state.neighborMap = filtered.neighborMap;
    const layout = computeForceLayout(filtered.nodes, filtered.edges, {
      width: state.width,
      height: state.height,
      seedId: state.seedId,
    });
    state.positions = layout.positions;
  }

  function render() {
    if (destroyed) return;
    clearBindings();
    recomputeLayout();

    container.innerHTML = renderGraphExplorerHtml({
      nodes: state.nodes,
      edges: state.edges,
      mode: state.mode,
      seedId: state.seedId,
      depth: state.depth,
      hiddenKinds: state.hiddenKinds,
      hiddenEdgeTypes: state.hiddenEdgeTypes,
      hoveredNodeId: state.hoveredNodeId,
      zoom: state.zoom,
      panX: state.panX,
      panY: state.panY,
      width: state.width,
      height: state.height,
      positions: state.positions,
      compact: state.compact,
      loading: state.loading,
      error: state.error,
      title: state.title,
      showGlobalToggle: state.showGlobalToggle,
    });

    bindEvents();
  }

  function bindEvents() {
    const root = container.querySelector('[data-graph-explorer]');
    if (!root) return;

    // Toolbar, legend & edge-filter clicks
    addListener(root, 'click', (e) => {
      const kindBtn = e.target?.closest?.('[data-graph-toggle-kind]');
      if (kindBtn) {
        const k = kindBtn.dataset.graphToggleKind;
        if (state.hiddenKinds.has(k)) state.hiddenKinds.delete(k);
        else state.hiddenKinds.add(k);
        render();
        return;
      }

      const edgeBtn = e.target?.closest?.('[data-graph-toggle-edge]');
      if (edgeBtn) {
        const rel = edgeBtn.dataset.graphToggleEdge;
        if (state.hiddenEdgeTypes.has(rel)) state.hiddenEdgeTypes.delete(rel);
        else state.hiddenEdgeTypes.add(rel);
        render();
        return;
      }

      const actionBtn = e.target?.closest?.('[data-graph-action]');
      if (actionBtn) {
        const act = actionBtn.dataset.graphAction;
        if (act === 'zoom-in') {
          state.zoom = Math.min(MAX_ZOOM, Math.round(state.zoom * 1.2 * 100) / 100);
          applyTransformDom();
        } else if (act === 'zoom-out') {
          state.zoom = Math.max(MIN_ZOOM, Math.round((state.zoom / 1.2) * 100) / 100);
          applyTransformDom();
        } else if (act === 'fit') {
          state.zoom = 1;
          state.panX = 0;
          state.panY = 0;
          applyTransformDom();
        } else if (act === 'open-global') {
          onOpenGlobal?.();
        }
      }
    });

    // Depth slider (1–3 hops)
    const depthSlider = root.querySelector('[data-graph-depth]');
    if (depthSlider) {
      addListener(depthSlider, 'input', (e) => {
        const nextDepth = Math.max(1, Math.min(3, Number(e.target.value) || 2));
        state.depth = nextDepth;
        const valEl = root.querySelector('[data-graph-depth-val]');
        if (valEl) valEl.textContent = `${nextDepth} hop${nextDepth === 1 ? '' : 's'}`;
        onDepthChange?.(nextDepth);
      });
    }

    const svg = root.querySelector('[data-graph-svg]');
    if (!svg) return;

    // Hover & keyboard focus highlighting
    addListener(svg, 'pointerover', (e) => {
      const nodeEl = e.target?.closest?.('.ge-node');
      const nextId = nodeEl?.dataset?.graphNodeId || '';
      if (nextId !== state.hoveredNodeId) {
        applyHoverDom(nextId);
      }
    });
    addListener(svg, 'pointerleave', () => {
      if (state.hoveredNodeId) applyHoverDom('');
    });
    addListener(svg, 'focusin', (e) => {
      const nodeEl = e.target?.closest?.('.ge-node');
      const nextId = nodeEl?.dataset?.graphNodeId || '';
      if (nextId) applyHoverDom(nextId);
    });
    addListener(svg, 'keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      const nodeEl = e.target?.closest?.('.ge-node');
      if (!nodeEl) return;
      e.preventDefault();
      triggerNodeNavigation(nodeEl.dataset.graphNodeId);
    });

    // Wheel zoom
    addListener(
      svg,
      'wheel',
      (e) => {
        e.preventDefault();
        const factor = e.deltaY > 0 ? 0.9 : 1.12;
        const nextZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, state.zoom * factor));
        const rect = typeof svg.getBoundingClientRect === 'function' ? svg.getBoundingClientRect() : null;
        if (rect && rect.width > 0 && rect.height > 0) {
          const sx = ((e.clientX - rect.left) / rect.width) * state.width;
          const sy = ((e.clientY - rect.top) / rect.height) * state.height;
          const ratio = nextZoom / state.zoom;
          state.panX = sx - (sx - state.panX) * ratio;
          state.panY = sy - (sy - state.panY) * ratio;
        }
        state.zoom = nextZoom;
        applyTransformDom();
      },
      { passive: false }
    );

    // Pointer pan & node drag + click detection
    let dragMode = ''; // 'pan' | 'node'
    let dragNodeId = '';
    let dragNodeEl = null;
    let startClientX = 0;
    let startClientY = 0;
    let startPanX = 0;
    let startPanY = 0;
    let startNodePos = null;
    let movedPx = 0;

    addListener(svg, 'pointerdown', (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      const nodeEl = e.target?.closest?.('.ge-node');
      startClientX = e.clientX || 0;
      startClientY = e.clientY || 0;
      movedPx = 0;

      if (nodeEl) {
        dragMode = 'node';
        dragNodeId = nodeEl.dataset.graphNodeId || '';
        dragNodeEl = nodeEl;
        startNodePos = state.positions.get(dragNodeId) || { x: state.width / 2, y: state.height / 2 };
      } else {
        dragMode = 'pan';
        dragNodeId = '';
        dragNodeEl = null;
        startPanX = state.panX;
        startPanY = state.panY;
        svg.classList.add('is-panning');
      }
      if (typeof svg.setPointerCapture === 'function' && e.pointerId !== undefined) {
        try {
          svg.setPointerCapture(e.pointerId);
        } catch {
          // Ignore synthetic pointer events
        }
      }
    });

    addListener(svg, 'pointermove', (e) => {
      if (!dragMode) return;
      const dxPx = (e.clientX || 0) - startClientX;
      const dyPx = (e.clientY || 0) - startClientY;
      movedPx = Math.max(movedPx, Math.hypot(dxPx, dyPx));

      const rect = typeof svg.getBoundingClientRect === 'function' ? svg.getBoundingClientRect() : null;
      const scaleX = rect && rect.width > 0 ? state.width / rect.width : 1;
      const scaleY = rect && rect.height > 0 ? state.height / rect.height : 1;

      if (dragMode === 'pan') {
        state.panX = startPanX + dxPx * scaleX;
        state.panY = startPanY + dyPx * scaleY;
        applyTransformDom();
      } else if (dragMode === 'node' && dragNodeId && startNodePos) {
        const nx = Math.round((startNodePos.x + (dxPx * scaleX) / state.zoom) * 10) / 10;
        const ny = Math.round((startNodePos.y + (dyPx * scaleY) / state.zoom) * 10) / 10;
        state.positions.set(dragNodeId, { x: nx, y: ny });
        if (dragNodeEl) {
          dragNodeEl.setAttribute('transform', `translate(${nx},${ny})`);
        }
        // Update incident edge endpoints live
        svg.querySelectorAll('.ge-edge').forEach((line) => {
          if (line.dataset.edgeSrc === dragNodeId) {
            line.setAttribute('x1', String(nx));
            line.setAttribute('y1', String(ny));
          } else if (line.dataset.edgeDst === dragNodeId) {
            line.setAttribute('x2', String(nx));
            line.setAttribute('y2', String(ny));
          }
        });
      }
    });

    const endDrag = (e) => {
      if (!dragMode) return;
      const wasNode = dragMode === 'node';
      const clickedId = dragNodeId;
      const wasClick = movedPx < 5;
      dragMode = '';
      dragNodeId = '';
      dragNodeEl = null;
      startNodePos = null;
      svg.classList.remove('is-panning');
      if (typeof svg.releasePointerCapture === 'function' && e?.pointerId !== undefined) {
        try {
          svg.releasePointerCapture(e.pointerId);
        } catch {
          // Ignore
        }
      }
      if (wasNode && wasClick && clickedId) {
        triggerNodeNavigation(clickedId);
      }
    };

    addListener(svg, 'pointerup', endDrag);
    addListener(svg, 'pointercancel', endDrag);
  }

  render();

  return {
    update(next = {}) {
      if (destroyed) return;
      if (next.nodes !== undefined) state.nodes = Array.isArray(next.nodes) ? next.nodes : [];
      if (next.edges !== undefined) state.edges = Array.isArray(next.edges) ? next.edges : [];
      if (next.mode !== undefined) state.mode = next.mode === 'global' ? 'global' : 'local';
      if (next.seedId !== undefined) state.seedId = String(next.seedId || '');
      if (next.depth !== undefined) state.depth = Math.max(1, Math.min(3, Number(next.depth) || 2));
      if (next.loading !== undefined) state.loading = Boolean(next.loading);
      if (next.error !== undefined) state.error = String(next.error || '');
      if (next.title !== undefined) state.title = String(next.title || '');
      if (next.compact !== undefined) state.compact = Boolean(next.compact);
      if (next.showGlobalToggle !== undefined) state.showGlobalToggle = Boolean(next.showGlobalToggle);
      if (next.resetViewport) {
        state.zoom = 1;
        state.panX = 0;
        state.panY = 0;
      }
      render();
    },
    destroy() {
      destroyed = true;
      clearBindings();
    },
    getState() {
      return {
        ...state,
        hiddenKinds: new Set(state.hiddenKinds),
        hiddenEdgeTypes: new Set(state.hiddenEdgeTypes),
      };
    },
  };
}

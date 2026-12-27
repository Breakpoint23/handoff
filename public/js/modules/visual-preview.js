/**
 * Visual Plan Previews engine (FEAT-046):
 * - Interactive `flow-diff` JSON -> color-coded Mermaid SVG compiler + Node Contract Inspector
 * - Self-hosted lazy-loaded Mermaid v11 renderer (securityLevel: 'strict', htmlLabels: false)
 * - Sandboxed `ui-preview` / `html-preview` static HTML+CSS mockup renderer (sandbox="", strict inner CSP, 32 KB cap)
 */

import { getThemePolarity } from './themes.js';

export const VISUAL_PREVIEW_MAX_UI_BYTES = 32_768;

export const UI_PREVIEW_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; script-src 'none'";

export const UI_VIEWPORTS = Object.freeze({
  desktop: 960,
  tablet: 640,
  mobile: 375,
});

export const FLOW_NODE_KINDS = Object.freeze(['endpoint', 'process', 'decision', 'db', 'event']);
export const FLOW_STATUSES = Object.freeze(['unchanged', 'added', 'modified', 'removed']);
export const FLOW_DIRECTIONS = Object.freeze(['LR', 'TD', 'TB', 'RL', 'BT']);

const FLOW_NODE_KIND_SET = new Set(FLOW_NODE_KINDS);
const FLOW_STATUS_SET = new Set(FLOW_STATUSES);
const FLOW_DIRECTION_SET = new Set(FLOW_DIRECTIONS);

const MAX_FLOW_NODES = 60;
const MAX_FLOW_EDGES = 120;
const MERMAID_VENDOR_SPECIFIER = '../../vendor/mermaid/mermaid.esm.min.mjs';

const textEncoder = new TextEncoder();

let cachedMermaidPromise = null;
let renderCounter = 0;

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeTheme(theme) {
  if (typeof theme === 'string' && theme.trim()) {
    return getThemePolarity(theme);
  }
  if (typeof document !== 'undefined') {
    const mode = document.documentElement?.dataset?.themeMode;
    if (mode === 'light' || mode === 'dark') return mode;
    const active = document.documentElement?.dataset?.theme;
    if (active) return getThemePolarity(active);
  }
  return 'dark';
}

export function normalizeVisualPreviewKind(rawLang) {
  const lang = String(rawLang || '').trim().toLowerCase();
  if (lang === 'flow-diff') return 'flow-diff';
  if (lang === 'mermaid') return 'mermaid';
  if (lang === 'ui-preview' || lang === 'html-preview') return 'ui-preview';
  return '';
}

function sanitizeControlChars(str, maxLen = 400) {
  return String(str ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, maxLen);
}

function sanitizeMermaidLabel(raw, maxLen = 84) {
  const cleaned = sanitizeControlChars(raw, maxLen * 2)
    .replace(/%%/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/"/g, "'")
    .replace(/[`<>{}\[\]|;]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return 'step';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function normalizeContractValue(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return sanitizeControlChars(value, 600);
  try {
    return sanitizeControlChars(JSON.stringify(value), 600);
  } catch {
    return sanitizeControlChars(String(value), 600);
  }
}

/* ---------------- flow-diff JSON Parser & Mermaid Compiler ---------------- */

export function parseFlowDiffSpec(raw) {
  let parsed = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) {
      return { ok: false, error: 'Empty flow-diff JSON block.' };
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return { ok: false, error: `Invalid flow-diff JSON: ${err?.message || 'parse error'}` };
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: 'flow-diff payload must be a JSON object with a "nodes" array.' };
  }
  if (!Array.isArray(parsed.nodes) || parsed.nodes.length === 0) {
    return { ok: false, error: 'flow-diff requires a non-empty "nodes" array.' };
  }
  if (parsed.nodes.length > MAX_FLOW_NODES) {
    return {
      ok: false,
      error: `flow-diff exceeds the maximum of ${MAX_FLOW_NODES} nodes (received ${parsed.nodes.length}).`,
    };
  }

  const rawEdges = Array.isArray(parsed.edges) ? parsed.edges : [];
  if (rawEdges.length > MAX_FLOW_EDGES) {
    return {
      ok: false,
      error: `flow-diff exceeds the maximum of ${MAX_FLOW_EDGES} edges (received ${rawEdges.length}).`,
    };
  }

  const dirRaw = String(parsed.direction || 'LR').trim().toUpperCase();
  const direction = FLOW_DIRECTION_SET.has(dirRaw) ? dirRaw : 'LR';
  const title = sanitizeControlChars(parsed.title || '', 120);

  const seenIds = new Set();
  const idToSafe = new Map();
  const nodes = [];

  for (let i = 0; i < parsed.nodes.length; i++) {
    const item = parsed.nodes[i];
    if (!item || typeof item !== 'object') continue;
    const rawId = sanitizeControlChars(item.id ?? `node_${i}`, 80) || `node_${i}`;
    if (seenIds.has(rawId)) continue;
    seenIds.add(rawId);

    const safeId = `n${nodes.length}`;
    idToSafe.set(rawId, safeId);

    const kindRaw = String(item.kind || 'process').trim().toLowerCase();
    const kind = FLOW_NODE_KIND_SET.has(kindRaw) ? kindRaw : 'process';

    const statusRaw = String(item.status || 'unchanged').trim().toLowerCase();
    const status = FLOW_STATUS_SET.has(statusRaw) ? statusRaw : 'unchanged';

    nodes.push({
      id: rawId,
      safeId,
      label: sanitizeControlChars(item.label ?? rawId, 120) || rawId,
      kind,
      status,
      file: sanitizeControlChars(item.file || '', 240),
      symbol: sanitizeControlChars(item.symbol || '', 120),
      before: normalizeContractValue(item.before),
      after: normalizeContractValue(item.after),
    });
  }

  if (nodes.length === 0) {
    return { ok: false, error: 'flow-diff contains no valid node objects.' };
  }

  const edges = [];
  for (const edge of rawEdges) {
    if (!edge || typeof edge !== 'object') continue;
    const fromId = sanitizeControlChars(edge.from || '', 80);
    const toId = sanitizeControlChars(edge.to || '', 80);
    if (!idToSafe.has(fromId) || !idToSafe.has(toId)) continue;

    const statusRaw = String(edge.status || 'unchanged').trim().toLowerCase();
    const status = FLOW_STATUS_SET.has(statusRaw) ? statusRaw : 'unchanged';

    edges.push({
      from: fromId,
      to: toId,
      fromSafeId: idToSafe.get(fromId),
      toSafeId: idToSafe.get(toId),
      label: sanitizeControlChars(edge.label || '', 80),
      status,
    });
  }

  return {
    ok: true,
    spec: { title, direction, nodes, edges },
  };
}

function formatNodeShape(safeId, label, kind) {
  const safeLabel = sanitizeMermaidLabel(label);
  switch (kind) {
    case 'endpoint':
      return `${safeId}(["${safeLabel}"])`;
    case 'decision':
      return `${safeId}{"${safeLabel}"}`;
    case 'db':
      return `${safeId}[("${safeLabel}")]`;
    case 'event':
      return `${safeId}{{"${safeLabel}"}}`;
    case 'process':
    default:
      return `${safeId}["${safeLabel}"]`;
  }
}

function getFlowClassDefs(theme) {
  if (theme === 'light') {
    return [
      'classDef fd_unchanged fill:#ffffff,stroke:#94a3b8,color:#111827,stroke-width:1.5px',
      'classDef fd_added fill:#ecfdf5,stroke:#059669,color:#065f46,stroke-width:2px',
      'classDef fd_modified fill:#fffbeb,stroke:#d97706,color:#92400e,stroke-width:2px',
      'classDef fd_removed fill:#fef2f2,stroke:#dc2626,color:#991b1b,stroke-width:2px,stroke-dasharray:5 4',
      'classDef fd_empty fill:#f5f7fb,stroke:#c7d0e0,color:#64748b,stroke-dasharray:4 4',
    ];
  }
  return [
    'classDef fd_unchanged fill:#181c28,stroke:#475569,color:#e8ecf4,stroke-width:1.5px',
    'classDef fd_added fill:#0d2e24,stroke:#10b981,color:#a7f3d0,stroke-width:2px',
    'classDef fd_modified fill:#33240d,stroke:#f59e0b,color:#fde68a,stroke-width:2px',
    'classDef fd_removed fill:#331419,stroke:#ef4444,color:#fecaca,stroke-width:2px,stroke-dasharray:5 4',
    'classDef fd_empty fill:#131620,stroke:#343c54,color:#8b95ad,stroke-dasharray:4 4',
  ];
}

function getEdgeLinkStyle(status, mode, theme) {
  const neutralStroke = theme === 'light' ? '#64748b' : '#64748b';
  if (mode !== 'diff') {
    return `stroke:${neutralStroke},stroke-width:1.5px`;
  }
  if (status === 'added') return 'stroke:#10b981,stroke-width:2.5px';
  if (status === 'modified') return 'stroke:#f59e0b,stroke-width:2.5px';
  if (status === 'removed') return 'stroke:#ef4444,stroke-width:2px,stroke-dasharray:5 4';
  return `stroke:${neutralStroke},stroke-width:1.5px`;
}

export function compileFlowDiffToMermaid(spec, { mode = 'diff', theme = 'dark' } = {}) {
  const normMode = mode === 'before' || mode === 'after' ? mode : 'diff';
  const normTheme = normalizeTheme(theme);
  const direction = FLOW_DIRECTION_SET.has(spec?.direction) ? spec.direction : 'LR';

  const allNodes = Array.isArray(spec?.nodes) ? spec.nodes : [];
  const allEdges = Array.isArray(spec?.edges) ? spec.edges : [];

  const counts = { unchanged: 0, added: 0, modified: 0, removed: 0 };
  for (const n of allNodes) {
    if (FLOW_STATUS_SET.has(n.status)) counts[n.status] += 1;
  }

  const visibleNodes = allNodes.filter((n) => {
    if (normMode === 'before') return n.status !== 'added';
    if (normMode === 'after') return n.status !== 'removed';
    return true;
  });
  const visibleIdSet = new Set(visibleNodes.map((n) => n.safeId));

  const visibleEdges = allEdges.filter((e) => {
    if (!visibleIdSet.has(e.fromSafeId) || !visibleIdSet.has(e.toSafeId)) return false;
    if (normMode === 'before') return e.status !== 'added';
    if (normMode === 'after') return e.status !== 'removed';
    return true;
  });

  const lines = [`flowchart ${direction}`];

  if (visibleNodes.length === 0) {
    const emptyMsg =
      normMode === 'before'
        ? 'No nodes existed before this change'
        : normMode === 'after'
          ? 'All nodes removed after this change'
          : 'No nodes defined';
    lines.push(`  empty(["${emptyMsg}"])`);
    lines.push('  class empty fd_empty');
  } else {
    for (const node of visibleNodes) {
      let displayLabel = node.label;
      if (normMode === 'diff') {
        if (node.status === 'added') displayLabel = `+ ${node.label}`;
        else if (node.status === 'modified') displayLabel = `~ ${node.label}`;
        else if (node.status === 'removed') displayLabel = `- ${node.label}`;
      }
      lines.push(`  ${formatNodeShape(node.safeId, displayLabel, node.kind)}`);
    }

    const linkStyles = [];
    for (let i = 0; i < visibleEdges.length; i++) {
      const edge = visibleEdges[i];
      let arrow = '-->';
      if (normMode === 'diff') {
        if (edge.status === 'added') arrow = '==>';
        else if (edge.status === 'removed') arrow = '-.->';
      }
      const edgeLabel = edge.label ? sanitizeMermaidLabel(edge.label, 48) : '';
      const edgeStmt = edgeLabel
        ? `  ${edge.fromSafeId} ${arrow}|"${edgeLabel}"| ${edge.toSafeId}`
        : `  ${edge.fromSafeId} ${arrow} ${edge.toSafeId}`;
      lines.push(edgeStmt);
      linkStyles.push(`  linkStyle ${i} ${getEdgeLinkStyle(edge.status, normMode, normTheme)}`);
    }

    lines.push(...linkStyles);

    for (const node of visibleNodes) {
      const cls = normMode === 'diff' ? `fd_${node.status}` : 'fd_unchanged';
      lines.push(`  class ${node.safeId} ${cls}`);
    }
  }

  for (const def of getFlowClassDefs(normTheme)) {
    lines.push(`  ${def}`);
  }

  return {
    code: lines.join('\n'),
    mode: normMode,
    theme: normTheme,
    visibleNodes,
    visibleEdges,
    counts,
  };
}

/* ---------------- Sandboxed ui-preview Builder ---------------- */

function stripUnsafeUiTags(html) {
  return String(html ?? '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script\b[^>]*>/gi, '')
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?\s*content-security-policy\s*["']?[^>]*>/gi, '')
    .replace(/<base\b[^>]*>/gi, '');
}

function buildUiPreviewBaseStyles(theme) {
  const isLight = theme === 'light';
  const vars = isLight
    ? '--bg:#f5f7fb;--bg-elev:#ffffff;--bg-card:#ffffff;--border:#dfe4ee;--text:#111827;--text-muted:#64748b;--accent:#4f46e5;--accent-soft:rgba(79,70,229,0.1);'
    : '--bg:#0c0e14;--bg-elev:#131620;--bg-card:#181c28;--border:#252b3d;--text:#e8ecf4;--text-muted:#8b95ad;--accent:#6366f1;--accent-soft:rgba(99,102,241,0.16);';

  return `<style data-vp-base="1">
:root{${vars}}
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,sans-serif;font-size:14px;line-height:1.45}
body{padding:16px}
</style>`;
}

export function buildUiPreviewSrcdoc(rawHtml, { theme = 'dark' } = {}) {
  const normTheme = normalizeTheme(theme);
  const raw = String(rawHtml ?? '');
  const byteLength = textEncoder.encode(raw).length;

  if (byteLength > VISUAL_PREVIEW_MAX_UI_BYTES) {
    const kb = (byteLength / 1024).toFixed(1);
    return {
      ok: false,
      oversized: true,
      byteLength,
      maxBytes: VISUAL_PREVIEW_MAX_UI_BYTES,
      error: `UI preview payload (${kb} KB) exceeds the 32 KB safety limit. Inspecting source instead.`,
      srcdoc: '',
    };
  }

  const cleaned = stripUnsafeUiTags(raw);
  const cspMeta = `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${UI_PREVIEW_CSP}">`;
  const baseStyle = buildUiPreviewBaseStyles(normTheme);

  let srcdoc;
  if (/<head\b[^>]*>/i.test(cleaned)) {
    srcdoc = cleaned.replace(/<head\b[^>]*>/i, (match) => `${match}${cspMeta}${baseStyle}`);
    if (/<html\b[^>]*>/i.test(srcdoc)) {
      srcdoc = srcdoc.replace(/<html\b([^>]*)>/i, (_m, attrs) => {
        if (/\bdata-theme\s*=/i.test(attrs)) {
          return `<html${attrs.replace(/\bdata-theme\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, `data-theme="${normTheme}"`)}>`;
        }
        return `<html${attrs} data-theme="${normTheme}">`;
      });
    }
  } else {
    srcdoc = `<!DOCTYPE html><html lang="en" data-theme="${normTheme}"><head>${cspMeta}${baseStyle}</head><body>${cleaned}</body></html>`;
  }

  return {
    ok: true,
    oversized: false,
    byteLength,
    maxBytes: VISUAL_PREVIEW_MAX_UI_BYTES,
    srcdoc,
  };
}

/* ---------------- Lazy Mermaid Loader ---------------- */

async function loadMermaid(customLoader = null) {
  if (typeof customLoader === 'function') {
    const mod = await customLoader();
    return mod?.default || mod;
  }
  if (!cachedMermaidPromise) {
    cachedMermaidPromise = import(MERMAID_VENDOR_SPECIFIER).then((mod) => mod?.default || mod);
  }
  try {
    return await cachedMermaidPromise;
  } catch (err) {
    cachedMermaidPromise = null;
    throw err;
  }
}

function cleanupStrayMermaidNodes(renderId) {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return;
  for (const id of [renderId, `d${renderId}`]) {
    const stray = document.getElementById(id);
    if (stray && typeof stray.remove === 'function') {
      stray.remove();
    }
  }
}

async function renderMermaidSvg(code, { theme = 'dark', mermaidLoader = null } = {}) {
  const mermaid = await loadMermaid(mermaidLoader);
  if (!mermaid || typeof mermaid.initialize !== 'function' || typeof mermaid.render !== 'function') {
    throw new Error('Mermaid runtime unavailable.');
  }
  const normTheme = normalizeTheme(theme);
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    htmlLabels: false,
    theme: normTheme === 'light' ? 'default' : 'dark',
  });

  renderCounter += 1;
  const renderId = `handoff-vp-${renderCounter}`;
  try {
    const res = await mermaid.render(renderId, code);
    const svg = typeof res === 'string' ? res : res?.svg || '';
    if (!svg) throw new Error('Mermaid returned empty SVG output.');
    return svg;
  } catch (err) {
    cleanupStrayMermaidNodes(renderId);
    throw err;
  }
}

/* ---------------- DOM Helpers & Node Contract Inspector ---------------- */

function isInsideStreamingBubble(el) {
  if (!el) return false;
  if (typeof el.closest === 'function') {
    if (el.closest('#chatStreamingBubble, #chatStreamingContent')) return true;
  }
  let cur = el;
  while (cur) {
    if (cur.id === 'chatStreamingBubble' || cur.id === 'chatStreamingContent') return true;
    cur = cur.parentElement || cur.parentNode || null;
  }
  return false;
}

function hashSource(str) {
  let h = 2166136261;
  const s = String(str ?? '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function getBlockSourceCode(block) {
  const codeEl = block?.querySelector?.('.md-visual-source code') || block?.querySelector?.('code');
  return codeEl?.textContent || '';
}

function setBlockView(block, view) {
  const normView = view === 'source' ? 'source' : 'preview';
  block.dataset.vpView = normView;
  const stageWrap = block.querySelector('.md-visual-stage-wrap');
  const sourcePre = block.querySelector('.md-visual-source');
  if (stageWrap) stageWrap.classList.toggle('hidden', normView !== 'preview');
  if (sourcePre) sourcePre.classList.toggle('hidden', normView !== 'source');

  block.querySelectorAll('[data-vp-action="view"]').forEach((btn) => {
    const active = btn.dataset.vpValue === normView;
    btn.classList.toggle('active', active);
    btn.setAttribute?.('aria-pressed', active ? 'true' : 'false');
  });
}

function renderFlowInspectorHtml(spec, safeId) {
  const node = spec.nodes.find((n) => n.safeId === safeId);
  if (!node) return '';

  const incoming = spec.edges.filter((e) => e.toSafeId === safeId);
  const outgoing = spec.edges.filter((e) => e.fromSafeId === safeId);

  const filePillHtml = node.file
    ? `<button type="button" class="md-file-pill" data-file-path="${escapeHtml(node.file)}" title="Copy path: ${escapeHtml(node.file)}"><span class="md-file-pill-label">${escapeHtml(node.file)}</span></button><button type="button" class="vp-btn vp-btn-jump-diff" data-cm-jump-file="${escapeHtml(node.file)}" title="Jump to diff hunk for ${escapeHtml(node.file)}">Inspect Diff →</button>`
    : '';
  const symbolHtml = node.symbol
    ? `<code class="vp-inspector-symbol">${escapeHtml(node.symbol)}</code>`
    : '';

  const contractHtml =
    node.before || node.after
      ? `<div class="vp-inspector-diff">
          <div class="vp-inspector-col is-before">
            <div class="vp-inspector-col-label">Before</div>
            <div class="vp-inspector-col-body">${escapeHtml(node.before || '—')}</div>
          </div>
          <div class="vp-inspector-col is-after">
            <div class="vp-inspector-col-label">After</div>
            <div class="vp-inspector-col-body">${escapeHtml(node.after || '—')}</div>
          </div>
        </div>`
      : '<div class="vp-inspector-empty">No before/after contract notes provided for this node.</div>';

  const edgesSummary =
    incoming.length || outgoing.length
      ? `<div class="vp-inspector-edges">
          ${incoming.length ? `<span>In: ${incoming.map((e) => escapeHtml(e.from)).join(', ')}</span>` : ''}
          ${outgoing.length ? `<span>Out: ${outgoing.map((e) => escapeHtml(e.to)).join(', ')}</span>` : ''}
        </div>`
      : '';

  return `<div class="vp-inspector-card">
    <div class="vp-inspector-head">
      <div class="vp-inspector-title">
        <strong>${escapeHtml(node.label)}</strong>
        <span class="vp-pill vp-kind-pill">${escapeHtml(node.kind)}</span>
        <span class="vp-pill vp-status-pill is-${escapeHtml(node.status)}">${escapeHtml(node.status)}</span>
      </div>
      <button type="button" class="vp-btn vp-btn-close" data-vp-action="close-inspector" aria-label="Close inspector">×</button>
    </div>
    ${filePillHtml || symbolHtml ? `<div class="vp-inspector-loc">${filePillHtml}${symbolHtml}</div>` : ''}
    ${contractHtml}
    ${edgesSummary}
  </div>`;
}

function renderFlowMetaBarHtml(compiled, selectedSafeId = '') {
  const { counts, visibleNodes } = compiled;
  const legendParts = [
    counts.added ? `<span class="vp-legend-item is-added">+${counts.added} added</span>` : '',
    counts.modified ? `<span class="vp-legend-item is-modified">~${counts.modified} modified</span>` : '',
    counts.removed ? `<span class="vp-legend-item is-removed">-${counts.removed} removed</span>` : '',
    counts.unchanged ? `<span class="vp-legend-item is-unchanged">${counts.unchanged} unchanged</span>` : '',
  ]
    .filter(Boolean)
    .join('');

  const chipsHtml = visibleNodes
    .map((n) => {
      const active = selectedSafeId === n.safeId ? ' active' : '';
      return `<button type="button" class="vp-flow-node-chip is-${escapeHtml(n.status)}${active}" data-vp-action="inspect-node" data-vp-node-id="${escapeHtml(n.safeId)}" title="Inspect ${escapeHtml(n.label)}">${escapeHtml(n.label)}</button>`;
    })
    .join('');

  return `<div class="vp-flow-meta">
    ${legendParts ? `<div class="vp-flow-legend">${legendParts}</div>` : ''}
    ${chipsHtml ? `<div class="vp-flow-nodes-bar" role="group" aria-label="Inspect flow nodes">${chipsHtml}</div>` : ''}
  </div>`;
}

function showInlineError(block, message, { revealSource = true } = {}) {
  const stage = block.querySelector('.md-visual-stage');
  if (stage) {
    stage.innerHTML = `<div class="vp-error-banner" role="alert"><strong>Preview fallback:</strong> ${escapeHtml(message)}</div>`;
  }
  const inspector = block.querySelector('.md-flow-inspector');
  if (inspector) {
    inspector.innerHTML = '';
    inspector.classList.add('hidden');
  }
  if (revealSource) {
    const sourcePre = block.querySelector('.md-visual-source');
    if (sourcePre) sourcePre.classList.remove('hidden');
  }
}

/* ---------------- Per-Kind Hydrators ---------------- */

async function hydrateMermaidBlock(block, { theme, mermaidLoader }) {
  const rawCode = getBlockSourceCode(block);
  const stage = block.querySelector('.md-visual-stage');
  if (!stage) return;

  try {
    const svg = await renderMermaidSvg(rawCode, { theme, mermaidLoader });
    stage.innerHTML = `<div class="vp-svg-canvas">${svg}</div>`;
    setBlockView(block, block.dataset.vpView || 'preview');
  } catch (err) {
    showInlineError(block, err?.message || 'Mermaid diagram syntax error.', { revealSource: true });
  }
}

async function hydrateFlowDiffBlock(block, { theme, mermaidLoader }) {
  const rawCode = getBlockSourceCode(block);
  const stage = block.querySelector('.md-visual-stage');
  if (!stage) return;

  const parsed = parseFlowDiffSpec(rawCode);
  if (!parsed.ok) {
    showInlineError(block, parsed.error, { revealSource: true });
    return;
  }

  const mode = block.dataset.vpFlowMode || 'diff';
  const compiled = compileFlowDiffToMermaid(parsed.spec, { mode, theme });

  block.querySelectorAll('[data-vp-action="flow-mode"]').forEach((btn) => {
    const active = btn.dataset.vpValue === compiled.mode;
    btn.classList.toggle('active', active);
    btn.setAttribute?.('aria-pressed', active ? 'true' : 'false');
  });

  try {
    const svg = await renderMermaidSvg(compiled.code, { theme, mermaidLoader });
    const selectedId = block.dataset.vpSelectedNode || '';
    const stillVisible = compiled.visibleNodes.some((n) => n.safeId === selectedId);
    const activeNodeId = stillVisible ? selectedId : '';
    block.dataset.vpSelectedNode = activeNodeId;

    const titleHtml = parsed.spec.title
      ? `<div class="vp-flow-title">${escapeHtml(parsed.spec.title)}</div>`
      : '';
    stage.innerHTML = `${titleHtml}<div class="vp-svg-canvas is-interactive">${svg}</div>${renderFlowMetaBarHtml(compiled, activeNodeId)}`;

    const inspector = block.querySelector('.md-flow-inspector');
    if (inspector) {
      if (activeNodeId) {
        inspector.innerHTML = renderFlowInspectorHtml(parsed.spec, activeNodeId);
        inspector.classList.remove('hidden');
      } else {
        inspector.innerHTML = '';
        inspector.classList.add('hidden');
      }
    }
    setBlockView(block, block.dataset.vpView || 'preview');
  } catch (err) {
    showInlineError(block, err?.message || 'Unable to render flow-diff diagram.', {
      revealSource: true,
    });
  }
}

function hydrateUiPreviewBlock(block, { theme }) {
  const rawHtml = getBlockSourceCode(block);
  const stage = block.querySelector('.md-visual-stage');
  if (!stage) return;

  const uiTheme =
    block.dataset.vpUiThemeManual === '1' && block.dataset.vpUiTheme
      ? normalizeTheme(block.dataset.vpUiTheme)
      : normalizeTheme(theme);
  block.dataset.vpUiTheme = uiTheme;

  const viewportKey = Object.prototype.hasOwnProperty.call(
    UI_VIEWPORTS,
    block.dataset.vpViewport || ''
  )
    ? block.dataset.vpViewport
    : 'desktop';
  block.dataset.vpViewport = viewportKey;

  block.querySelectorAll('[data-vp-action="viewport"]').forEach((btn) => {
    const active = btn.dataset.vpValue === viewportKey;
    btn.classList.toggle('active', active);
    btn.setAttribute?.('aria-pressed', active ? 'true' : 'false');
  });
  block.querySelectorAll('[data-vp-action="ui-theme"]').forEach((btn) => {
    const active = btn.dataset.vpValue === uiTheme;
    btn.classList.toggle('active', active);
    btn.setAttribute?.('aria-pressed', active ? 'true' : 'false');
  });

  const built = buildUiPreviewSrcdoc(rawHtml, { theme: uiTheme });
  if (!built.ok) {
    showInlineError(block, built.error, { revealSource: true });
    return;
  }

  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const wrap = document.createElement('div');
    wrap.className = `vp-ui-viewport is-${viewportKey}`;
    wrap.dataset.vpViewport = viewportKey;

    const iframe = document.createElement('iframe');
    iframe.className = 'vp-ui-iframe';
    iframe.setAttribute('sandbox', '');
    iframe.setAttribute('referrerpolicy', 'no-referrer');
    iframe.setAttribute('title', 'Sandboxed UI preview');
    iframe.setAttribute('srcdoc', built.srcdoc);

    wrap.appendChild(iframe);
    stage.innerHTML = '';
    stage.appendChild(wrap);
  } else {
    stage.innerHTML = `<div class="vp-ui-viewport is-${viewportKey}" data-vp-viewport="${viewportKey}"><iframe class="vp-ui-iframe" sandbox="" referrerpolicy="no-referrer" title="Sandboxed UI preview" srcdoc="${escapeHtml(built.srcdoc)}"></iframe></div>`;
  }

  setBlockView(block, block.dataset.vpView || 'preview');
}

/* ---------------- Public Hydration & Re-theming API ---------------- */

export async function hydrateVisualPreviews(
  root,
  { theme = null, force = false, mermaidLoader = null } = {}
) {
  if (!root || typeof root.querySelectorAll !== 'function') return { hydrated: 0, skipped: 0 };
  if (isInsideStreamingBubble(root)) return { hydrated: 0, skipped: 1 };

  const blocks = Array.from(root.querySelectorAll('.md-visual-block'));
  if (blocks.length === 0) return { hydrated: 0, skipped: 0 };

  const resolvedTheme = normalizeTheme(theme);
  let hydrated = 0;
  let skipped = 0;

  for (const block of blocks) {
    if (isInsideStreamingBubble(block)) {
      skipped += 1;
      continue;
    }
    const kind = block.dataset?.vpKind || '';
    const mode = block.dataset?.vpFlowMode || 'diff';
    const viewport = block.dataset?.vpViewport || 'desktop';
    const uiTheme =
      block.dataset?.vpUiThemeManual === '1' && block.dataset?.vpUiTheme
        ? block.dataset.vpUiTheme
        : resolvedTheme;
    const rawCode = getBlockSourceCode(block);
    const sig = `${kind}:${resolvedTheme}:${mode}:${viewport}:${uiTheme}:${hashSource(rawCode)}`;

    if (!force && block.dataset?.vpHydratedSig === sig) {
      skipped += 1;
      continue;
    }

    if (kind === 'mermaid') {
      await hydrateMermaidBlock(block, { theme: resolvedTheme, mermaidLoader });
    } else if (kind === 'flow-diff') {
      await hydrateFlowDiffBlock(block, { theme: resolvedTheme, mermaidLoader });
    } else if (kind === 'ui-preview') {
      hydrateUiPreviewBlock(block, { theme: resolvedTheme });
    } else {
      skipped += 1;
      continue;
    }

    if (block.dataset) block.dataset.vpHydratedSig = sig;
    hydrated += 1;
  }

  return { hydrated, skipped };
}

export async function rethemeVisualPreviews(theme, roots = null, { mermaidLoader = null } = {}) {
  const resolvedTheme = normalizeTheme(theme);
  let targetRoots = Array.isArray(roots) ? roots.filter(Boolean) : [];
  if (targetRoots.length === 0 && typeof document !== 'undefined') {
    targetRoots = [
      document.getElementById('chatTimeline'),
      document.getElementById('approvalDetailBody'),
      document.getElementById('mainContent'),
      document.getElementById('drawerBodyPreview'),
    ].filter(Boolean);
  }

  let totalHydrated = 0;
  for (const r of targetRoots) {
    const res = await hydrateVisualPreviews(r, {
      theme: resolvedTheme,
      force: true,
      mermaidLoader,
    });
    totalHydrated += res.hydrated;
  }
  return { hydrated: totalHydrated, theme: resolvedTheme };
}

/* ---------------- Expand Lightbox Modal ---------------- */

let expandEscBound = false;

function closeExpandOverlay() {
  if (typeof document === 'undefined') return;
  const existing = document.getElementById('vpExpandOverlay');
  if (existing) {
    existing.classList.add('hidden');
    existing.setAttribute('aria-hidden', 'true');
    const body = existing.querySelector('.vp-expand-body');
    if (body) body.innerHTML = '';
  }
}

function openExpandOverlay(block) {
  if (typeof document === 'undefined' || !document.body) return;
  let overlay = document.getElementById('vpExpandOverlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'vpExpandOverlay';
    overlay.className = 'vp-expand-overlay hidden';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Expanded visual preview');
    overlay.innerHTML = `
      <div class="vp-expand-dialog">
        <div class="vp-expand-header">
          <span class="vp-expand-title">Visual Preview</span>
          <button type="button" class="vp-btn vp-btn-close" data-vp-close-expand="1" aria-label="Close expanded preview">Close ×</button>
        </div>
        <div class="vp-expand-body"></div>
      </div>
    `;
    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay || ev.target?.closest?.('[data-vp-close-expand]')) {
        closeExpandOverlay();
      }
    });
    document.body.appendChild(overlay);
  }

  if (!expandEscBound) {
    expandEscBound = true;
    document.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape') closeExpandOverlay();
    });
  }

  const titleEl = overlay.querySelector('.vp-expand-title');
  const bodyEl = overlay.querySelector('.vp-expand-body');
  const langLabel = block.querySelector('.md-code-lang')?.textContent || 'Visual Preview';
  if (titleEl) titleEl.textContent = langLabel;

  if (bodyEl) {
    bodyEl.innerHTML = '';
    const kind = block.dataset?.vpKind || '';
    if (kind === 'ui-preview') {
      const built = buildUiPreviewSrcdoc(getBlockSourceCode(block), {
        theme: block.dataset?.vpUiTheme || normalizeTheme(),
      });
      if (built.ok) {
        const iframe = document.createElement('iframe');
        iframe.className = 'vp-ui-iframe is-expanded';
        iframe.setAttribute('sandbox', '');
        iframe.setAttribute('referrerpolicy', 'no-referrer');
        iframe.setAttribute('title', 'Expanded sandboxed UI preview');
        iframe.setAttribute('srcdoc', built.srcdoc);
        bodyEl.appendChild(iframe);
      } else {
        bodyEl.innerHTML = `<div class="vp-error-banner" role="alert"><strong>Preview fallback:</strong> ${escapeHtml(built.error)}</div>`;
      }
    } else {
      const svgCanvas = block.querySelector('.vp-svg-canvas');
      if (svgCanvas) {
        bodyEl.appendChild(svgCanvas.cloneNode(true));
      }
    }
  }

  overlay.classList.remove('hidden');
  overlay.setAttribute('aria-hidden', 'false');
}

/* ---------------- Delegated Click Interaction Handler ---------------- */

function extractSafeNodeIdFromSvgTarget(target) {
  const nodeGroup = target?.closest?.('g.node, [data-id]');
  if (!nodeGroup) return '';
  const dataId = nodeGroup.getAttribute?.('data-id') || nodeGroup.dataset?.id || '';
  if (/^n\d+$/.test(dataId)) return dataId;
  const domId = nodeGroup.getAttribute?.('id') || nodeGroup.id || '';
  const match = domId.match(/(?:^|-)flowchart-(n\d+)-|^(n\d+)$/);
  return match ? match[1] || match[2] || '' : '';
}

function toggleFlowNodeInspector(block, safeId) {
  if (!block || !safeId) return;
  const parsed = parseFlowDiffSpec(getBlockSourceCode(block));
  if (!parsed.ok) return;

  const inspector = block.querySelector('.md-flow-inspector');
  if (!inspector) return;

  const prev = block.dataset.vpSelectedNode || '';
  const next = prev === safeId ? '' : safeId;
  block.dataset.vpSelectedNode = next;

  block.querySelectorAll('.vp-flow-node-chip').forEach((chip) => {
    chip.classList.toggle('active', chip.dataset.vpNodeId === next);
  });

  if (!next) {
    inspector.innerHTML = '';
    inspector.classList.add('hidden');
    return;
  }

  inspector.innerHTML = renderFlowInspectorHtml(parsed.spec, next);
  inspector.classList.remove('hidden');
}

export async function handleVisualPreviewClick(event, _container, opts = {}) {
  const target = event?.target;
  if (!target || typeof target.closest !== 'function') return false;

  const jumpDiffBtn = target.closest('[data-cm-jump-file]');
  if (jumpDiffBtn) {
    event.preventDefault?.();
    event.stopPropagation?.();
    const filePath = jumpDiffBtn.dataset?.cmJumpFile || '';
    if (filePath && typeof opts.onJumpToDiffFile === 'function') {
      opts.onJumpToDiffFile(filePath);
      return true;
    }
    return false;
  }

  const actionBtn = target.closest('[data-vp-action]');
  if (actionBtn) {
    const block = actionBtn.closest('.md-visual-block');
    if (!block || isInsideStreamingBubble(block)) return false;

    event.preventDefault?.();
    event.stopPropagation?.();

    const action = actionBtn.dataset?.vpAction || '';
    const value = actionBtn.dataset?.vpValue || '';

    if (action === 'view') {
      setBlockView(block, value);
      return true;
    }

    if (action === 'flow-mode') {
      block.dataset.vpFlowMode = value === 'before' || value === 'after' ? value : 'diff';
      block.dataset.vpView = 'preview';
      block.dataset.vpHydratedSig = '';
      await hydrateFlowDiffBlock(block, {
        theme: normalizeTheme(opts.theme),
        mermaidLoader: opts.mermaidLoader || null,
      });
      return true;
    }

    if (action === 'viewport') {
      if (Object.prototype.hasOwnProperty.call(UI_VIEWPORTS, value)) {
        block.dataset.vpViewport = value;
        block.dataset.vpView = 'preview';
        block.dataset.vpHydratedSig = '';
        const vpEl = block.querySelector('.vp-ui-viewport');
        if (vpEl) {
          vpEl.className = `vp-ui-viewport is-${value}`;
          vpEl.dataset.vpViewport = value;
        } else {
          hydrateUiPreviewBlock(block, { theme: normalizeTheme(opts.theme) });
        }
        block.querySelectorAll('[data-vp-action="viewport"]').forEach((btn) => {
          const active = btn.dataset.vpValue === value;
          btn.classList.toggle('active', active);
          btn.setAttribute?.('aria-pressed', active ? 'true' : 'false');
        });
        setBlockView(block, 'preview');
      }
      return true;
    }

    if (action === 'ui-theme') {
      block.dataset.vpUiTheme = value === 'light' ? 'light' : 'dark';
      block.dataset.vpUiThemeManual = '1';
      block.dataset.vpView = 'preview';
      block.dataset.vpHydratedSig = '';
      hydrateUiPreviewBlock(block, { theme: block.dataset.vpUiTheme });
      return true;
    }

    if (action === 'inspect-node') {
      const safeId = actionBtn.dataset?.vpNodeId || '';
      toggleFlowNodeInspector(block, safeId);
      return true;
    }

    if (action === 'close-inspector') {
      block.dataset.vpSelectedNode = '';
      const inspector = block.querySelector('.md-flow-inspector');
      if (inspector) {
        inspector.innerHTML = '';
        inspector.classList.add('hidden');
      }
      block.querySelectorAll('.vp-flow-node-chip').forEach((chip) => {
        chip.classList.remove('active');
      });
      return true;
    }

    if (action === 'expand') {
      openExpandOverlay(block);
      return true;
    }
  }

  // Click directly on a rendered Mermaid SVG node inside a flow-diff diagram
  const flowBlock = target.closest('.md-flow-diff-block');
  if (flowBlock && !isInsideStreamingBubble(flowBlock) && target.closest('.md-visual-stage')) {
    const safeId = extractSafeNodeIdFromSvgTarget(target);
    if (safeId) {
      event.preventDefault?.();
      event.stopPropagation?.();
      toggleFlowNodeInspector(flowBlock, safeId);
      return true;
    }
  }

  return false;
}

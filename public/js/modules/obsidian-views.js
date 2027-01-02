/**
 * Native Obsidian `.base` (Table / Cards / List / Kanban) & JSON Canvas 1.0 `.canvas` Viewers (FEAT-120)
 *
 * Pure-ESM, zero-dependency, strictly CSP-compliant renderers & interactive controllers:
 * 1. `.base` YAML Viewer: parses Obsidian Bases (`filters`, `properties`, `views`) and renders
 *    sortable Table, Cards, List, and Kanban views over indexed Postgres note frontmatter.
 * 2. `.canvas` JSON Canvas 1.0 Viewer: read-only pan/zoom spatial board supporting `text`,
 *    `file`, `link`, and `group` nodes + directional `edges`.
 *    - `text` nodes render via HTML-escaping `renderMarkdown()` (`../markdown-preview.js`)
 *    - `link` node URLs are strictly sanitized via `sanitizeExternalUrl()` (`./approvals.js`),
 *      blocking `javascript:`, `data:`, `vbscript:`, and all non-http(s) schemes.
 */

import { escapeHtml } from './minimal-views.js';
import { renderIcon } from './icons.js';
import { sanitizeExternalUrl } from './approvals.js';
import { renderMarkdown as defaultRenderMarkdown, bindMarkdownEvents } from '../markdown-preview.js';

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const BASE_VIEW_LAYOUTS = Object.freeze(['table', 'cards', 'list', 'kanban']);

const CANVAS_PRESET_COLORS = Object.freeze({
  '1': { border: '#ef4444', bg: 'rgba(239, 68, 68, 0.10)', accent: '#f87171' },
  '2': { border: '#f97316', bg: 'rgba(249, 115, 22, 0.10)', accent: '#fb923c' },
  '3': { border: '#eab308', bg: 'rgba(234, 179, 8, 0.10)', accent: '#facc15' },
  '4': { border: '#22c55e', bg: 'rgba(34, 197, 94, 0.10)', accent: '#4ade80' },
  '5': { border: '#06b6d4', bg: 'rgba(6, 182, 212, 0.10)', accent: '#22d3ee' },
  '6': { border: '#a855f7', bg: 'rgba(168, 85, 247, 0.10)', accent: '#c084fc' },
});

const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/* ============================================================================
 * 1. Obsidian `.base` YAML Parser, Filter Engine & Multi-View Renderer
 * ============================================================================ */

function unquoteScalar(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    const inner = s.slice(1, -1);
    return s[0] === '"'
      ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
      : inner.replace(/''/g, "'");
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null' || s === '~') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  return s;
}

function parseInlineList(raw) {
  const inner = String(raw || '').trim().slice(1, -1).trim();
  if (!inner) return [];
  const out = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      if (ch === quote && inner[i - 1] !== '\\') quote = '';
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ',') {
      out.push(unquoteScalar(cur));
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) out.push(unquoteScalar(cur));
  return out;
}

function stripYamlComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && line[i - 1] !== '\\') quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function tokenizeYamlLines(rawYaml) {
  const lines = String(rawYaml ?? '').replace(/\r\n?/g, '\n').split('\n');
  const tokens = [];
  for (let i = 0; i < lines.length; i += 1) {
    const cleaned = stripYamlComment(lines[i]);
    if (!cleaned.trim()) continue;
    const indent = cleaned.match(/^ */)[0].length;
    tokens.push({ indent, text: cleaned.trim(), line: i + 1 });
  }
  return tokens;
}

function parseYamlBlock(tokens, startIdx, minIndent) {
  if (startIdx >= tokens.length) return { value: null, nextIdx: startIdx };
  const first = tokens[startIdx];
  if (first.indent < minIndent) return { value: null, nextIdx: startIdx };

  // Sequence block
  if (first.text === '-' || first.text.startsWith('- ')) {
    const arr = [];
    let idx = startIdx;
    const seqIndent = first.indent;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok.indent < seqIndent) break;
      if (tok.indent > seqIndent) break;
      if (!(tok.text === '-' || tok.text.startsWith('- '))) break;

      const rest = tok.text.slice(1).trim();
      idx += 1;

      if (!rest) {
        if (idx < tokens.length && tokens[idx].indent > seqIndent) {
          const child = parseYamlBlock(tokens, idx, tokens[idx].indent);
          arr.push(child.value);
          idx = child.nextIdx;
        } else {
          arr.push(null);
        }
        continue;
      }

      // Check inline mapping item: `- key: value`
      const kvMatch = rest.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
      if (kvMatch && !rest.startsWith('"') && !rest.startsWith("'")) {
        const obj = {};
        const key = kvMatch[1];
        const valRaw = kvMatch[2].trim();
        const itemIndent = seqIndent + 2;

        if (!UNSAFE_KEYS.has(key)) {
          if (!valRaw) {
            if (idx < tokens.length && tokens[idx].indent > seqIndent) {
              const child = parseYamlBlock(tokens, idx, tokens[idx].indent);
              obj[key] = child.value;
              idx = child.nextIdx;
            } else {
              obj[key] = null;
            }
          } else if (valRaw.startsWith('[') && valRaw.endsWith(']')) {
            obj[key] = parseInlineList(valRaw);
          } else {
            obj[key] = unquoteScalar(valRaw);
          }
        }

        // Parse remaining keys belonging to this object item
        while (idx < tokens.length && tokens[idx].indent >= itemIndent) {
          const sub = tokens[idx];
          if (sub.text === '-' || sub.text.startsWith('- ')) break;
          const subKv = sub.text.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
          if (!subKv) {
            idx += 1;
            continue;
          }
          const subKey = subKv[1];
          const subVal = subKv[2].trim();
          const subIndent = sub.indent;
          idx += 1;
          if (UNSAFE_KEYS.has(subKey)) continue;

          if (!subVal) {
            if (idx < tokens.length && tokens[idx].indent > subIndent) {
              const child = parseYamlBlock(tokens, idx, tokens[idx].indent);
              obj[subKey] = child.value;
              idx = child.nextIdx;
            } else {
              obj[subKey] = null;
            }
          } else if (subVal.startsWith('[') && subVal.endsWith(']')) {
            obj[subKey] = parseInlineList(subVal);
          } else {
            obj[subKey] = unquoteScalar(subVal);
          }
        }
        arr.push(obj);
      } else if (rest.startsWith('[') && rest.endsWith(']')) {
        arr.push(parseInlineList(rest));
      } else {
        arr.push(unquoteScalar(rest));
      }
    }
    return { value: arr, nextIdx: idx };
  }

  // Mapping block
  const obj = {};
  let idx = startIdx;
  const mapIndent = first.indent;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok.indent < mapIndent) break;
    if (tok.indent > mapIndent) {
      idx += 1;
      continue;
    }
    const kvMatch = tok.text.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!kvMatch) {
      idx += 1;
      continue;
    }
    const key = kvMatch[1];
    const valRaw = kvMatch[2].trim();
    idx += 1;
    if (UNSAFE_KEYS.has(key)) continue;

    if (!valRaw) {
      if (idx < tokens.length && tokens[idx].indent > mapIndent) {
        const child = parseYamlBlock(tokens, idx, tokens[idx].indent);
        obj[key] = child.value;
        idx = child.nextIdx;
      } else {
        obj[key] = null;
      }
    } else if (valRaw.startsWith('[') && valRaw.endsWith(']')) {
      obj[key] = parseInlineList(valRaw);
    } else {
      obj[key] = unquoteScalar(valRaw);
    }
  }
  return { value: obj, nextIdx: idx };
}

/**
 * Parse an Obsidian `.base` YAML file into a normalized spec: `{ filters, properties, views }`.
 */
export function parseObsidianBaseYaml(rawYaml) {
  const source = String(rawYaml ?? '');
  const tokens = tokenizeYamlLines(source);
  if (tokens.length === 0) {
    return {
      filters: null,
      properties: {},
      views: [{ type: 'table', name: 'All Notes', order: ['file.name', 'type', 'status', 'project', 'updated_at'] }],
      parseError: '',
    };
  }

  try {
    const { value } = parseYamlBlock(tokens, 0, 0);
    const root = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const rawProps =
      root.properties && typeof root.properties === 'object' && !Array.isArray(root.properties)
        ? root.properties
        : {};
    const properties = {};
    for (const [k, v] of Object.entries(rawProps)) {
      if (UNSAFE_KEYS.has(k)) continue;
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        properties[k] = {
          displayName: String(v.displayName || v.label || k),
        };
      } else {
        properties[k] = { displayName: String(v || k) };
      }
    }

    const rawViews = Array.isArray(root.views) ? root.views : [];
    const views = rawViews
      .filter((v) => v && typeof v === 'object')
      .map((v, idx) => {
        const rawType = String(v.type || 'table').trim().toLowerCase();
        const type = BASE_VIEW_LAYOUTS.includes(rawType) ? rawType : 'table';
        const order = Array.isArray(v.order)
          ? v.order.map((c) => String(c || '').trim()).filter(Boolean)
          : [];
        const groupBy =
          typeof v.groupBy === 'string'
            ? { property: v.groupBy.trim(), direction: 'ASC' }
            : v.groupBy && typeof v.groupBy === 'object'
              ? {
                  property: String(v.groupBy.property || 'status').trim(),
                  direction: String(v.groupBy.direction || 'ASC').toUpperCase() === 'DESC' ? 'DESC' : 'ASC',
                }
              : null;
        const sort = Array.isArray(v.sort)
          ? v.sort
              .filter((s) => s && typeof s === 'object' && s.property)
              .map((s) => ({
                property: String(s.property).trim(),
                direction: String(s.direction || 'ASC').toUpperCase() === 'DESC' ? 'DESC' : 'ASC',
              }))
          : [];
        return {
          type,
          name: String(v.name || `${type[0].toUpperCase()}${type.slice(1)} View ${idx + 1}`),
          order,
          filters: v.filters || null,
          groupBy,
          sort,
        };
      });

    if (views.length === 0) {
      const propKeys = Object.keys(properties);
      views.push({
        type: 'table',
        name: 'Table',
        order: propKeys.length > 0 ? ['file.name', ...propKeys] : ['file.name', 'type', 'status', 'project', 'updated_at'],
        filters: null,
        groupBy: null,
        sort: [],
      });
    }

    return {
      filters: root.filters || null,
      properties,
      views,
      parseError: '',
    };
  } catch (err) {
    return {
      filters: null,
      properties: {},
      views: [{ type: 'table', name: 'Table', order: ['file.name', 'status', 'project'], filters: null, groupBy: null, sort: [] }],
      parseError: err?.message || 'Unable to parse .base YAML',
    };
  }
}

function normalizeNotePath(p) {
  return String(p ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

function getNoteBaseProperty(note, propKey) {
  if (!note || typeof note !== 'object') return '';
  const key = String(propKey || '').trim();
  const normPath = normalizeNotePath(note.path);
  const segs = normPath.split('/').filter(Boolean);
  const filename = segs[segs.length - 1] || normPath;
  const dotIdx = filename.lastIndexOf('.');
  const ext = dotIdx > 0 ? filename.slice(dotIdx + 1).toLowerCase() : '';
  const basename = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
  const folder = segs.length > 1 ? segs.slice(0, -1).join('/') : '';
  const fm = note.frontmatter && typeof note.frontmatter === 'object' ? note.frontmatter : {};

  if (key === 'file.name') return note.title || basename;
  if (key === 'file.basename') return basename;
  if (key === 'file.path') return normPath;
  if (key === 'file.folder') return folder;
  if (key === 'file.ext') return ext;
  if (key === 'file.mtime' || key === 'updated_at') return note.updated_at || fm.updated_at || '';
  if (key === 'file.ctime' || key === 'created_at') return note.created_at || fm.created_at || '';
  if (key === 'title') return note.title || fm.title || basename;
  if (key === 'project') return fm.project || note.project || '';
  if (key === 'zone') return note.zone || '';
  if (key === 'tags' || key === 'file.tags') {
    const rawTags = fm.tags;
    if (Array.isArray(rawTags)) return rawTags.map((t) => String(t).replace(/^#/, ''));
    if (typeof rawTags === 'string' && rawTags.trim()) {
      return rawTags.split(',').map((t) => t.trim().replace(/^#/, '')).filter(Boolean);
    }
    return [];
  }
  if (Object.hasOwn(fm, key)) return fm[key];
  if (Object.hasOwn(note, key)) return note[key];
  return '';
}

function evaluateStringFilterExpr(note, rawExpr) {
  const expr = String(rawExpr ?? '').trim();
  if (!expr) return true;
  if (expr.startsWith('!')) {
    return !evaluateStringFilterExpr(note, expr.slice(1).trim());
  }

  // file.inFolder("folder")
  const inFolderMatch = expr.match(/^file\.inFolder\(\s*(['"])(.*?)\1\s*\)$/i);
  if (inFolderMatch) {
    const targetFolder = normalizeNotePath(inFolderMatch[2]).replace(/\/+$/, '').toLowerCase();
    const notePath = normalizeNotePath(note.path).toLowerCase();
    if (!targetFolder) return true;
    return notePath === targetFolder || notePath.startsWith(`${targetFolder}/`);
  }

  // file.hasTag("tag")
  const hasTagMatch = expr.match(/^file\.hasTag\(\s*(['"])(.*?)\1\s*\)$/i);
  if (hasTagMatch) {
    const needle = hasTagMatch[2].replace(/^#/, '').trim().toLowerCase();
    const tags = getNoteBaseProperty(note, 'tags');
    return Array.isArray(tags) && tags.some((t) => String(t).toLowerCase() === needle || String(t).toLowerCase().startsWith(`${needle}/`));
  }

  // prop.contains("val") or prop.startsWith("val")
  const methodMatch = expr.match(/^([A-Za-z0-9_.-]+)\.(contains|startsWith|endsWith)\(\s*(['"])(.*?)\3\s*\)$/i);
  if (methodMatch) {
    const propVal = getNoteBaseProperty(note, methodMatch[1]);
    const fn = methodMatch[2].toLowerCase();
    const needle = methodMatch[4].toLowerCase();
    if (Array.isArray(propVal)) {
      return propVal.some((v) => String(v).toLowerCase().includes(needle));
    }
    const hay = String(propVal ?? '').toLowerCase();
    if (fn === 'contains') return hay.includes(needle);
    if (fn === 'startswith') return hay.startsWith(needle);
    if (fn === 'endswith') return hay.endsWith(needle);
  }

  // prop == "val" or prop != "val"
  const cmpMatch = expr.match(/^([A-Za-z0-9_.-]+)\s*(==|!=)\s*(.+)$/);
  if (cmpMatch) {
    const propVal = getNoteBaseProperty(note, cmpMatch[1]);
    const op = cmpMatch[2];
    const rhs = unquoteScalar(cmpMatch[3]);
    const leftStr = String(propVal ?? '').trim().toLowerCase();
    const rightStr = String(rhs ?? '').trim().toLowerCase();
    const equal = Array.isArray(propVal)
      ? propVal.some((v) => String(v).trim().toLowerCase() === rightStr)
      : leftStr === rightStr;
    return op === '==' ? equal : !equal;
  }

  // Fallback substring match on path/title
  const hay = `${note.path || ''} ${note.title || ''}`.toLowerCase();
  return hay.includes(expr.toLowerCase());
}

/**
 * Recursively evaluate Obsidian `.base` filter rules (`and`, `or`, `not`, string expressions).
 */
export function evaluateBaseFilter(note, filterNode) {
  if (!filterNode) return true;
  if (typeof filterNode === 'string') {
    return evaluateStringFilterExpr(note, filterNode);
  }
  if (Array.isArray(filterNode)) {
    return filterNode.every((item) => evaluateBaseFilter(note, item));
  }
  if (typeof filterNode === 'object') {
    if (Array.isArray(filterNode.and)) {
      return filterNode.and.every((child) => evaluateBaseFilter(note, child));
    }
    if (Array.isArray(filterNode.or)) {
      return filterNode.or.length === 0 || filterNode.or.some((child) => evaluateBaseFilter(note, child));
    }
    if (filterNode.not !== undefined) {
      if (Array.isArray(filterNode.not)) {
        return !filterNode.not.some((child) => evaluateBaseFilter(note, child));
      }
      return !evaluateBaseFilter(note, filterNode.not);
    }
  }
  return true;
}

function compareValues(a, b, dir = 'asc') {
  const mult = dir === 'desc' ? -1 : 1;
  const sa = Array.isArray(a) ? a.join(', ') : String(a ?? '').trim();
  const sb = Array.isArray(b) ? b.join(', ') : String(b ?? '').trim();
  if (!sa && !sb) return 0;
  if (!sa) return 1;
  if (!sb) return -1;
  const na = Number(sa);
  const nb = Number(sb);
  if (Number.isFinite(na) && Number.isFinite(nb) && sa !== '' && sb !== '') {
    return (na - nb) * mult;
  }
  return sa.localeCompare(sb, undefined, { numeric: true, sensitivity: 'base' }) * mult;
}

/**
 * Apply `.base` top-level + view filters, search query, sorting, and Kanban grouping.
 */
export function queryBaseNotes(
  baseSpec,
  notes = [],
  {
    viewIndex = 0,
    layoutOverride = '',
    sortKey = '',
    sortDir = 'asc',
    groupByOverride = '',
    searchQuery = '',
  } = {}
) {
  const views = Array.isArray(baseSpec?.views) && baseSpec.views.length > 0
    ? baseSpec.views
    : [{ type: 'table', name: 'Table', order: ['file.name', 'status', 'project'] }];
  const safeViewIdx = Math.max(0, Math.min(views.length - 1, Number(viewIndex) || 0));
  const activeView = views[safeViewIdx];
  const layout = BASE_VIEW_LAYOUTS.includes(layoutOverride) ? layoutOverride : activeView.type || 'table';

  const propDefs = baseSpec?.properties && typeof baseSpec.properties === 'object' ? baseSpec.properties : {};
  const rawColumns =
    Array.isArray(activeView.order) && activeView.order.length > 0
      ? activeView.order
      : Object.keys(propDefs).length > 0
        ? ['file.name', ...Object.keys(propDefs)]
        : ['file.name', 'type', 'status', 'project', 'updated_at'];

  const columns = rawColumns.map((key) => ({
    key,
    label:
      propDefs[key]?.displayName ||
      (key === 'file.name' ? 'Name' : key === 'file.path' ? 'Path' : key),
  }));

  const q = String(searchQuery || '').trim().toLowerCase();
  const matched = [];
  for (const note of Array.isArray(notes) ? notes : []) {
    if (!note || !note.path) continue;
    // Never include .base/.canvas files themselves unless explicitly matching ext filter
    if (!evaluateBaseFilter(note, baseSpec?.filters)) continue;
    if (activeView.filters && !evaluateBaseFilter(note, activeView.filters)) continue;
    if (q) {
      const hay = [
        note.path,
        note.title,
        ...columns.map((c) => {
          const v = getNoteBaseProperty(note, c.key);
          return Array.isArray(v) ? v.join(' ') : String(v ?? '');
        }),
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) continue;
    }
    matched.push(note);
  }

  const effectiveSortKey = sortKey || activeView.sort?.[0]?.property || columns[0]?.key || 'file.name';
  const effectiveSortDir = sortKey
    ? sortDir === 'desc'
      ? 'desc'
      : 'asc'
    : activeView.sort?.[0]?.direction === 'DESC'
      ? 'desc'
      : 'asc';

  const rows = [...matched].sort((a, b) =>
    compareValues(
      getNoteBaseProperty(a, effectiveSortKey),
      getNoteBaseProperty(b, effectiveSortKey),
      effectiveSortDir
    )
  );

  const groupByProp =
    String(groupByOverride || activeView.groupBy?.property || 'status').trim() || 'status';

  const groups = new Map();
  if (layout === 'kanban') {
    for (const note of rows) {
      const rawVal = getNoteBaseProperty(note, groupByProp);
      const bucketKey = Array.isArray(rawVal)
        ? String(rawVal[0] || '(none)')
        : String(rawVal ?? '').trim() || '(none)';
      if (!groups.has(bucketKey)) groups.set(bucketKey, []);
      groups.get(bucketKey).push(note);
    }
  }

  return {
    views,
    activeViewIndex: safeViewIdx,
    activeView,
    layout,
    columns,
    rows,
    sortKey: effectiveSortKey,
    sortDir: effectiveSortDir,
    groupByProp,
    groups,
  };
}

function formatBaseCellHtml(note, colKey) {
  const val = getNoteBaseProperty(note, colKey);
  if (colKey === 'file.name' || colKey === 'title') {
    const label = String(val || note.title || note.path);
    return `<button type="button" class="ov-base-link" data-kn-open-note="${escapeHtml(note.path)}">${escapeHtml(label)}</button>`;
  }
  if (colKey === 'id' && /^(?:FEAT|BUG)-\d+$/i.test(String(val || ''))) {
    const upper = String(val).toUpperCase();
    return `<button type="button" class="ov-base-item-pill" data-open-item="${escapeHtml(upper)}">${escapeHtml(upper)}</button>`;
  }
  if (Array.isArray(val)) {
    if (val.length === 0) return '<span class="muted">—</span>';
    return val
      .slice(0, 6)
      .map((item) => `<span class="ov-base-pill">${escapeHtml(String(item))}</span>`)
      .join(' ');
  }
  const str = String(val ?? '').trim();
  if (!str) return '<span class="muted">—</span>';
  if (colKey === 'status' || colKey === 'priority' || colKey === 'type') {
    return `<span class="ov-base-pill is-prop-${escapeHtml(colKey)} is-val-${escapeHtml(str.toLowerCase().replace(/[^a-z0-9_-]/g, ''))}">${escapeHtml(str)}</span>`;
  }
  if (colKey === 'updated_at' || colKey === 'created_at' || colKey === 'file.mtime') {
    const d = Date.parse(str);
    if (Number.isFinite(d)) {
      return `<span class="muted small" title="${escapeHtml(str)}">${escapeHtml(new Date(d).toISOString().slice(0, 10))}</span>`;
    }
  }
  return `<span>${escapeHtml(str)}</span>`;
}

/**
 * Render an Obsidian `.base` file as sortable Table / Cards / List / Kanban HTML.
 */
export function renderObsidianBaseViewerHtml({
  baseSpec,
  notes = [],
  state = {},
} = {}) {
  const query = queryBaseNotes(baseSpec, notes, state);
  const { views, activeViewIndex, layout, columns, rows, sortKey, sortDir, groupByProp, groups } = query;

  const viewTabsHtml = views
    .map(
      (v, idx) => `
        <button
          type="button"
          class="ov-base-view-tab${idx === activeViewIndex ? ' active' : ''}"
          data-base-view-index="${idx}"
          aria-pressed="${idx === activeViewIndex ? 'true' : 'false'}"
        >${escapeHtml(v.name)}</button>
      `
    )
    .join('');

  const layoutButtonsHtml = BASE_VIEW_LAYOUTS.map((mode) => {
    const label = mode[0].toUpperCase() + mode.slice(1);
    const active = layout === mode;
    return `
      <button
        type="button"
        class="seg-btn${active ? ' active' : ''}"
        data-base-layout="${mode}"
        aria-pressed="${active ? 'true' : 'false'}"
      >${escapeHtml(label)}</button>
    `;
  }).join('');

  const groupableProps = Array.from(
    new Set([
      groupByProp,
      'status',
      'priority',
      'type',
      'project',
      ...columns.map((c) => c.key).filter((k) => !k.startsWith('file.') && k !== 'updated_at'),
    ])
  );
  const kanbanGroupSelectHtml =
    layout === 'kanban'
      ? `
        <label class="ov-base-groupby">
          <span class="muted small">Group by</span>
          <select class="select-sm" data-base-group-by="1" aria-label="Kanban group by property">
            ${groupableProps
              .map(
                (p) =>
                  `<option value="${escapeHtml(p)}"${p === groupByProp ? ' selected' : ''}>${escapeHtml(p)}</option>`
              )
              .join('')}
          </select>
        </label>
      `
      : '';

  let bodyHtml = '';
  if (baseSpec?.parseError) {
    bodyHtml = `<div class="kn-error-banner" role="alert">${escapeHtml(baseSpec.parseError)}</div>`;
  } else if (rows.length === 0) {
    bodyHtml = `<div class="ov-empty muted small">No vault notes match this <code>.base</code> filter.</div>`;
  } else if (layout === 'table') {
    bodyHtml = `
      <div class="ov-base-table-wrap">
        <table class="ov-base-table" data-base-table="1">
          <thead>
            <tr>
              ${columns
                .map((col) => {
                  const isSorted = sortKey === col.key;
                  const indicator = isSorted ? (sortDir === 'desc' ? ' ↓' : ' ↑') : '';
                  return `
                    <th>
                      <button
                        type="button"
                        class="ov-base-sort-btn${isSorted ? ' is-sorted' : ''}"
                        data-base-sort="${escapeHtml(col.key)}"
                        aria-sort="${isSorted ? (sortDir === 'desc' ? 'descending' : 'ascending') : 'none'}"
                      >${escapeHtml(col.label)}${indicator}</button>
                    </th>
                  `;
                })
                .join('')}
            </tr>
          </thead>
          <tbody>
            ${rows
              .map(
                (note) => `
                  <tr data-base-row-path="${escapeHtml(note.path)}">
                    ${columns.map((col) => `<td>${formatBaseCellHtml(note, col.key)}</td>`).join('')}
                  </tr>
                `
              )
              .join('')}
          </tbody>
        </table>
      </div>
    `;
  } else if (layout === 'cards') {
    bodyHtml = `
      <div class="ov-base-cards" data-base-cards="1">
        ${rows
          .map((note) => {
            const title = String(getNoteBaseProperty(note, 'title') || note.path);
            const metaCols = columns.filter((c) => c.key !== 'file.name' && c.key !== 'title');
            return `
              <article class="ov-base-card" data-base-card-path="${escapeHtml(note.path)}">
                <div class="ov-base-card-head">
                  <button type="button" class="ov-base-link ov-base-card-title" data-kn-open-note="${escapeHtml(note.path)}">${escapeHtml(title)}</button>
                </div>
                <div class="ov-base-card-path muted small">${escapeHtml(note.path)}</div>
                <div class="ov-base-card-props">
                  ${metaCols
                    .map(
                      (c) => `
                        <div class="ov-base-card-prop">
                          <span class="ov-base-card-prop-key">${escapeHtml(c.label)}</span>
                          <span class="ov-base-card-prop-val">${formatBaseCellHtml(note, c.key)}</span>
                        </div>
                      `
                    )
                    .join('')}
                </div>
              </article>
            `;
          })
          .join('')}
      </div>
    `;
  } else if (layout === 'list') {
    bodyHtml = `
      <ul class="ov-base-list" data-base-list="1">
        ${rows
          .map((note) => {
            const title = String(getNoteBaseProperty(note, 'title') || note.path);
            const badges = columns
              .filter((c) => c.key !== 'file.name' && c.key !== 'title')
              .slice(0, 4)
              .map((c) => formatBaseCellHtml(note, c.key))
              .join('');
            return `
              <li class="ov-base-list-row" data-base-list-path="${escapeHtml(note.path)}">
                <button type="button" class="ov-base-link" data-kn-open-note="${escapeHtml(note.path)}">${escapeHtml(title)}</button>
                <div class="ov-base-list-meta">${badges}</div>
              </li>
            `;
          })
          .join('')}
      </ul>
    `;
  } else if (layout === 'kanban') {
    const orderedKeys = Array.from(groups.keys()).sort((a, b) => {
      const rank = { in_progress: 0, active: 0, todo: 1, draft: 1, backlog: 2, verified: 3, done: 4, wont_fix: 5, archived: 5 };
      const ra = rank[a.toLowerCase()] ?? 99;
      const rb = rank[b.toLowerCase()] ?? 99;
      if (ra !== rb) return ra - rb;
      return a.localeCompare(b);
    });
    bodyHtml = `
      <div class="ov-base-kanban" data-base-kanban="1" data-base-kanban-prop="${escapeHtml(groupByProp)}">
        ${orderedKeys
          .map((colKey) => {
            const colNotes = groups.get(colKey) || [];
            return `
              <section class="ov-kanban-col" data-kanban-group="${escapeHtml(colKey)}">
                <div class="ov-kanban-col-head">
                  <strong class="ov-kanban-col-title">${escapeHtml(colKey)}</strong>
                  <span class="qa-pill qa-pill-muted">${colNotes.length}</span>
                </div>
                <div class="ov-kanban-col-cards">
                  ${colNotes
                    .map((note) => {
                      const title = String(getNoteBaseProperty(note, 'title') || note.path);
                      const badges = columns
                        .filter((c) => c.key !== 'file.name' && c.key !== 'title' && c.key !== groupByProp)
                        .slice(0, 3)
                        .map((c) => formatBaseCellHtml(note, c.key))
                        .join('');
                      return `
                        <article class="ov-kanban-card">
                          <button type="button" class="ov-base-link ov-kanban-card-title" data-kn-open-note="${escapeHtml(note.path)}">${escapeHtml(title)}</button>
                          <div class="ov-kanban-card-meta">${badges}</div>
                        </article>
                      `;
                    })
                    .join('')}
                </div>
              </section>
            `;
          })
          .join('')}
      </div>
    `;
  }

  return `
    <div class="ov-base-root" data-obsidian-base-viewer="1" data-base-active-layout="${escapeHtml(layout)}">
      <div class="ov-base-toolbar">
        <div class="ov-base-views" role="tablist" aria-label="Base views">
          ${viewTabsHtml}
        </div>
        <div class="ov-base-controls">
          <input
            type="search"
            class="ov-base-search"
            data-base-search="1"
            value="${escapeHtml(state.searchQuery || '')}"
            placeholder="Filter rows…"
            aria-label="Filter base rows"
          />
          ${kanbanGroupSelectHtml}
          <div class="segmented ov-base-layout-toggle" role="group" aria-label="Base layout mode">
            ${layoutButtonsHtml}
          </div>
          <span class="qa-pill qa-pill-muted">${rows.length} row${rows.length === 1 ? '' : 's'}</span>
        </div>
      </div>
      <div class="ov-base-body">${bodyHtml}</div>
    </div>
  `;
}

/**
 * Mount an interactive Obsidian `.base` viewer into `container`.
 */
export function mountObsidianBaseViewer(
  container,
  { rawYaml = '', notes = [], onOpenNote = null, onOpenItem = null } = {}
) {
  if (!container) return { destroy() {} };
  const baseSpec = parseObsidianBaseYaml(rawYaml);
  const viewState = {
    viewIndex: 0,
    layoutOverride: '',
    sortKey: '',
    sortDir: 'asc',
    groupByOverride: '',
    searchQuery: '',
  };

  let cleanupFns = [];
  const clear = () => {
    for (const fn of cleanupFns) {
      try {
        fn();
      } catch {
        // Ignore
      }
    }
    cleanupFns = [];
  };

  function render() {
    clear();
    container.innerHTML = renderObsidianBaseViewerHtml({
      baseSpec,
      notes,
      state: viewState,
    });

    const root = container.querySelector('[data-obsidian-base-viewer]');
    if (!root) return;

    const onClick = (e) => {
      const openItemEl = e.target?.closest?.('[data-open-item]');
      if (openItemEl) {
        e.stopPropagation?.();
        onOpenItem?.(openItemEl.dataset.openItem);
        return;
      }
      const openNoteEl = e.target?.closest?.('[data-kn-open-note]');
      if (openNoteEl) {
        e.stopPropagation?.();
        onOpenNote?.(openNoteEl.dataset.knOpenNote);
        return;
      }
      const tabEl = e.target?.closest?.('[data-base-view-index]');
      if (tabEl) {
        viewState.viewIndex = Number(tabEl.dataset.baseViewIndex) || 0;
        viewState.layoutOverride = '';
        viewState.sortKey = '';
        viewState.groupByOverride = '';
        render();
        return;
      }
      const layoutEl = e.target?.closest?.('[data-base-layout]');
      if (layoutEl) {
        viewState.layoutOverride = layoutEl.dataset.baseLayout || '';
        render();
        return;
      }
      const sortEl = e.target?.closest?.('[data-base-sort]');
      if (sortEl) {
        const key = sortEl.dataset.baseSort;
        if (viewState.sortKey === key) {
          viewState.sortDir = viewState.sortDir === 'asc' ? 'desc' : 'asc';
        } else {
          viewState.sortKey = key;
          viewState.sortDir = 'asc';
        }
        render();
      }
    };
    root.addEventListener('click', onClick);
    cleanupFns.push(() => root.removeEventListener('click', onClick));

    const searchEl = root.querySelector('[data-base-search]');
    if (searchEl) {
      const onInput = (e) => {
        viewState.searchQuery = e.target.value;
        render();
        const nextInp = container.querySelector('[data-base-search]');
        if (nextInp) {
          nextInp.focus();
          nextInp.setSelectionRange?.(nextInp.value.length, nextInp.value.length);
        }
      };
      searchEl.addEventListener('input', onInput);
      cleanupFns.push(() => searchEl.removeEventListener('input', onInput));
    }

    const groupSel = root.querySelector('[data-base-group-by]');
    if (groupSel) {
      const onChange = (e) => {
        viewState.groupByOverride = e.target.value;
        render();
      };
      groupSel.addEventListener('change', onChange);
      cleanupFns.push(() => groupSel.removeEventListener('change', onChange));
    }
  }

  render();
  return { destroy: clear };
}

/* ============================================================================
 * 2. JSON Canvas 1.0 (`.canvas`) Parser & Read-Only Pan/Zoom Viewer
 * ============================================================================ */

function resolveSafeCanvasColor(rawColor) {
  const s = String(rawColor ?? '').trim();
  if (!s) return null;
  if (CANVAS_PRESET_COLORS[s]) return CANVAS_PRESET_COLORS[s];
  if (SAFE_HEX_COLOR_RE.test(s)) {
    return { border: s, bg: 'rgba(148, 163, 184, 0.08)', accent: s };
  }
  return null;
}

/**
 * Parse and normalize a JSON Canvas 1.0 document.
 * Strictly sanitizes `type: "link"` URLs via `sanitizeExternalUrl()` (http/https only).
 */
export function parseJsonCanvas(rawJson) {
  let parsed = null;
  if (typeof rawJson === 'string') {
    const trimmed = rawJson.trim();
    if (!trimmed) {
      return { nodes: [], edges: [], bounds: { minX: 0, minY: 0, maxX: 600, maxY: 400, width: 600, height: 400 }, parseError: '' };
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return {
        nodes: [],
        edges: [],
        bounds: { minX: 0, minY: 0, maxX: 600, maxY: 400, width: 600, height: 400 },
        parseError: `Invalid JSON Canvas: ${err?.message || 'parse error'}`,
      };
    }
  } else if (rawJson && typeof rawJson === 'object') {
    parsed = rawJson;
  }

  if (!parsed || typeof parsed !== 'object') {
    return {
      nodes: [],
      edges: [],
      bounds: { minX: 0, minY: 0, maxX: 600, maxY: 400, width: 600, height: 400 },
      parseError: 'Canvas document must be a JSON object.',
    };
  }

  const rawNodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
  const rawEdges = Array.isArray(parsed.edges) ? parsed.edges : [];

  const nodes = [];
  const nodeById = new Map();
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const n of rawNodes) {
    if (!n || typeof n !== 'object' || !n.id) continue;
    const id = String(n.id).trim();
    if (!id || nodeById.has(id)) continue;
    const rawType = String(n.type || 'text').trim().toLowerCase();
    const type = ['text', 'file', 'link', 'group'].includes(rawType) ? rawType : 'text';
    const x = Number.isFinite(Number(n.x)) ? Number(n.x) : 0;
    const y = Number.isFinite(Number(n.y)) ? Number(n.y) : 0;
    const width = Math.max(80, Number.isFinite(Number(n.width)) ? Number(n.width) : 260);
    const height = Math.max(48, Number.isFinite(Number(n.height)) ? Number(n.height) : 120);
    const color = resolveSafeCanvasColor(n.color);
    const rawUrl = type === 'link' ? String(n.url ?? '').trim() : '';
    const safeUrl = type === 'link' ? sanitizeExternalUrl(rawUrl) : '';

    const normalized = {
      id,
      type,
      x,
      y,
      width,
      height,
      color,
      text: type === 'text' ? String(n.text ?? '') : '',
      file: type === 'file' ? normalizeNotePath(n.file ?? '') : '',
      subpath: type === 'file' ? String(n.subpath ?? '').trim() : '',
      url: rawUrl,
      safeUrl,
      urlBlocked: Boolean(type === 'link' && rawUrl && !safeUrl),
      label: type === 'group' ? String(n.label ?? '') : '',
    };
    nodes.push(normalized);
    nodeById.set(id, normalized);

    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x + width > maxX) maxX = x + width;
    if (y + height > maxY) maxY = y + height;
  }

  const validSides = new Set(['top', 'right', 'bottom', 'left']);
  const edges = [];
  for (const e of rawEdges) {
    if (!e || typeof e !== 'object') continue;
    const fromNode = String(e.fromNode || '').trim();
    const toNode = String(e.toNode || '').trim();
    if (!nodeById.has(fromNode) || !nodeById.has(toNode)) continue;
    const fromSide = validSides.has(String(e.fromSide || '').toLowerCase())
      ? String(e.fromSide).toLowerCase()
      : '';
    const toSide = validSides.has(String(e.toSide || '').toLowerCase())
      ? String(e.toSide).toLowerCase()
      : '';
    edges.push({
      id: String(e.id || `${fromNode}->${toNode}`),
      fromNode,
      toNode,
      fromSide,
      toSide,
      fromEnd: String(e.fromEnd || 'none').toLowerCase() === 'arrow' ? 'arrow' : 'none',
      toEnd: String(e.toEnd || 'arrow').toLowerCase() === 'none' ? 'none' : 'arrow',
      color: resolveSafeCanvasColor(e.color),
      label: String(e.label ?? '').trim(),
    });
  }

  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 600;
    maxY = 400;
  }
  const pad = 60;
  return {
    nodes,
    edges,
    bounds: {
      minX: minX - pad,
      minY: minY - pad,
      maxX: maxX + pad,
      maxY: maxY + pad,
      width: Math.max(320, maxX - minX + pad * 2),
      height: Math.max(240, maxY - minY + pad * 2),
    },
    parseError: '',
  };
}

function getNodeSideAnchor(node, side, offsetX, offsetY) {
  const x = node.x - offsetX;
  const y = node.y - offsetY;
  switch (side) {
    case 'top':
      return { x: x + node.width / 2, y, dx: 0, dy: -1 };
    case 'bottom':
      return { x: x + node.width / 2, y: y + node.height, dx: 0, dy: 1 };
    case 'left':
      return { x, y: y + node.height / 2, dx: -1, dy: 0 };
    case 'right':
    default:
      return { x: x + node.width, y: y + node.height / 2, dx: 1, dy: 0 };
  }
}

function pickAutoSides(fromNode, toNode) {
  const fcx = fromNode.x + fromNode.width / 2;
  const fcy = fromNode.y + fromNode.height / 2;
  const tcx = toNode.x + toNode.width / 2;
  const tcy = toNode.y + toNode.height / 2;
  const dx = tcx - fcx;
  const dy = tcy - fcy;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? { from: 'right', to: 'left' } : { from: 'left', to: 'right' };
  }
  return dy >= 0 ? { from: 'bottom', to: 'top' } : { from: 'top', to: 'bottom' };
}

/**
 * Render a JSON Canvas 1.0 document as a read-only pan/zoom spatial board.
 */
export function renderJsonCanvasViewerHtml({
  canvas,
  notes = [],
  renderMarkdown = defaultRenderMarkdown,
  obsidianCtx = null,
  zoom = 1,
  panX = 0,
  panY = 0,
} = {}) {
  const parsed =
    canvas && typeof canvas === 'object' && Array.isArray(canvas.nodes)
      ? canvas
      : parseJsonCanvas(canvas);

  if (parsed.parseError) {
    return `<div class="ov-canvas-root" data-obsidian-canvas-viewer="1"><div class="kn-error-banner" role="alert">${escapeHtml(parsed.parseError)}</div></div>`;
  }

  const safeZoom = Math.max(0.25, Math.min(2.5, Number(zoom) || 1));
  const safePanX = Number.isFinite(Number(panX)) ? Number(panX) : 0;
  const safePanY = Number.isFinite(Number(panY)) ? Number(panY) : 0;
  const { minX, minY, width: boardW, height: boardH } = parsed.bounds;

  const noteMap = new Map();
  for (const n of Array.isArray(notes) ? notes : []) {
    if (n?.path) noteMap.set(normalizeNotePath(n.path).toLowerCase(), n);
  }
  const nodeById = new Map(parsed.nodes.map((n) => [n.id, n]));

  // Render groups first (behind regular cards)
  const orderedNodes = [
    ...parsed.nodes.filter((n) => n.type === 'group'),
    ...parsed.nodes.filter((n) => n.type !== 'group'),
  ];

  const edgesSvg = parsed.edges
    .map((e) => {
      const from = nodeById.get(e.fromNode);
      const to = nodeById.get(e.toNode);
      if (!from || !to) return '';
      const auto = pickAutoSides(from, to);
      const p1 = getNodeSideAnchor(from, e.fromSide || auto.from, minX, minY);
      const p2 = getNodeSideAnchor(to, e.toSide || auto.to, minX, minY);
      const dist = Math.max(36, Math.min(120, Math.hypot(p2.x - p1.x, p2.y - p1.y) * 0.38));
      const c1x = Math.round((p1.x + p1.dx * dist) * 10) / 10;
      const c1y = Math.round((p1.y + p1.dy * dist) * 10) / 10;
      const c2x = Math.round((p2.x + p2.dx * dist) * 10) / 10;
      const c2y = Math.round((p2.y + p2.dy * dist) * 10) / 10;
      const stroke = e.color?.border || 'var(--border-strong, #64748b)';
      const markerEnd = e.toEnd === 'arrow' ? ' marker-end="url(#ov-canvas-arrow)"' : '';
      const markerStart = e.fromEnd === 'arrow' ? ' marker-start="url(#ov-canvas-arrow)"' : '';
      const midX = Math.round(((p1.x + p2.x) / 2) * 10) / 10;
      const midY = Math.round(((p1.y + p2.y) / 2) * 10) / 10;
      const labelSvg = e.label
        ? `<text class="ov-canvas-edge-label" x="${midX}" y="${midY - 6}" text-anchor="middle">${escapeHtml(e.label)}</text>`
        : '';
      return `<g class="ov-canvas-edge"><path d="M ${p1.x} ${p1.y} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${p2.x} ${p2.y}" fill="none" stroke="${escapeHtml(stroke)}" stroke-width="1.8"${markerStart}${markerEnd} />${labelSvg}</g>`;
    })
    .join('');

  const nodesHtml = orderedNodes
    .map((node) => {
      const left = Math.round((node.x - minX) * 10) / 10;
      const top = Math.round((node.y - minY) * 10) / 10;
      const styleParts = [
        `left:${left}px`,
        `top:${top}px`,
        `width:${node.width}px`,
        `height:${node.height}px`,
      ];
      if (node.color?.border) styleParts.push(`border-color:${node.color.border}`);
      if (node.color?.bg) styleParts.push(`background:${node.color.bg}`);

      let innerHtml = '';
      if (node.type === 'group') {
        innerHtml = `<div class="ov-canvas-group-label">${escapeHtml(node.label || 'Group')}</div>`;
      } else if (node.type === 'text') {
        const rendered = renderMarkdown(
          node.text,
          obsidianCtx ? { obsidian: obsidianCtx } : undefined
        );
        innerHtml = `<div class="ov-canvas-text md-preview">${rendered}</div>`;
      } else if (node.type === 'file') {
        const matchedNote = noteMap.get(node.file.toLowerCase()) || null;
        const displayTitle = matchedNote?.title || node.file.split('/').pop() || node.file;
        const heading = node.subpath ? node.subpath.replace(/^#/, '') : '';
        const itemMatch = displayTitle.match(/^((?:FEAT|BUG)-\d+)/i) || node.file.match(/\/((?:FEAT|BUG)-\d+)\.md$/i);
        innerHtml = `
          <div class="ov-canvas-file-card">
            <div class="ov-canvas-node-kind">${renderIcon('map', { size: 12 })} File</div>
            <button
              type="button"
              class="ov-canvas-file-btn"
              data-kn-open-note="${escapeHtml(node.file)}"
              ${heading ? `data-kn-open-heading="${escapeHtml(heading)}"` : ''}
            >${escapeHtml(displayTitle)}</button>
            <code class="ov-canvas-file-path">${escapeHtml(node.file)}${heading ? `#${escapeHtml(heading)}` : ''}</code>
            ${
              itemMatch
                ? `<button type="button" class="btn btn-ghost btn-xs ov-canvas-item-btn" data-open-item="${escapeHtml(itemMatch[1].toUpperCase())}">Open ${escapeHtml(itemMatch[1].toUpperCase())}</button>`
                : ''
            }
          </div>
        `;
      } else if (node.type === 'link') {
        if (node.safeUrl) {
          innerHtml = `
            <div class="ov-canvas-link-card">
              <div class="ov-canvas-node-kind">External Link</div>
              <a
                class="ov-canvas-external-link"
                href="${escapeHtml(node.safeUrl)}"
                target="_blank"
                rel="noopener noreferrer"
              >${escapeHtml(node.safeUrl)} ↗</a>
            </div>
          `;
        } else {
          innerHtml = `
            <div class="ov-canvas-link-card is-blocked" data-canvas-blocked-url="1">
              <div class="ov-canvas-node-kind qa-text-warn">${renderIcon('alert-triangle', { size: 12 })} Blocked Link</div>
              <span class="muted small">Unsafe or unsupported URL scheme blocked by CSP policy.</span>
            </div>
          `;
        }
      }

      return `
        <div
          class="ov-canvas-node is-type-${escapeHtml(node.type)}"
          data-canvas-node-id="${escapeHtml(node.id)}"
          data-canvas-node-type="${escapeHtml(node.type)}"
          style="${styleParts.join(';')}"
        >${innerHtml}</div>
      `;
    })
    .join('');

  return `
    <div class="ov-canvas-root" data-obsidian-canvas-viewer="1">
      <div class="ov-canvas-toolbar">
        <div class="ov-canvas-toolbar-left">
          <span class="ov-canvas-title">${renderIcon('layout-grid', { size: 13 })} JSON Canvas 1.0 (Read-Only)</span>
          <span class="qa-pill qa-pill-muted">${parsed.nodes.length} nodes · ${parsed.edges.length} edges</span>
        </div>
        <div class="ov-canvas-toolbar-right">
          <button type="button" class="btn btn-ghost btn-xs" data-canvas-action="zoom-out" aria-label="Zoom out">−</button>
          <span class="ov-canvas-zoom-pct" data-canvas-zoom-pct="1">${Math.round(safeZoom * 100)}%</span>
          <button type="button" class="btn btn-ghost btn-xs" data-canvas-action="zoom-in" aria-label="Zoom in">+</button>
          <button type="button" class="btn btn-ghost btn-xs" data-canvas-action="fit">Fit</button>
          <button type="button" class="btn btn-ghost btn-xs" data-canvas-action="reset">100%</button>
        </div>
      </div>

      <div class="ov-canvas-viewport" data-canvas-viewport="1">
        <div
          class="ov-canvas-world"
          data-canvas-world="1"
          style="width:${boardW}px;height:${boardH}px;transform:translate(${safePanX}px,${safePanY}px) scale(${safeZoom})"
        >
          <svg
            class="ov-canvas-edges-svg"
            width="${boardW}"
            height="${boardH}"
            viewBox="0 0 ${boardW} ${boardH}"
            aria-hidden="true"
          >
            <defs>
              <marker id="ov-canvas-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="var(--border-strong, #64748b)" />
              </marker>
            </defs>
            ${edgesSvg}
          </svg>
          <div class="ov-canvas-nodes-layer">${nodesHtml}</div>
        </div>
      </div>
    </div>
  `;
}

/**
 * Mount an interactive read-only pan/zoom JSON Canvas 1.0 viewer into `container`.
 */
export function mountJsonCanvasViewer(
  container,
  {
    rawJson = '',
    notes = [],
    renderMarkdown = defaultRenderMarkdown,
    obsidianCtx = null,
    onOpenNote = null,
    onOpenItem = null,
    onOpenWikilink = null,
  } = {}
) {
  if (!container) return { destroy() {} };
  const parsed = parseJsonCanvas(rawJson);
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  const cleanupFns = [];

  container.innerHTML = renderJsonCanvasViewerHtml({
    canvas: parsed,
    notes,
    renderMarkdown,
    obsidianCtx,
    zoom,
    panX,
    panY,
  });

  const root = container.querySelector('[data-obsidian-canvas-viewer]');
  const viewport = container.querySelector('[data-canvas-viewport]');
  const world = container.querySelector('[data-canvas-world]');
  const pctEl = container.querySelector('[data-canvas-zoom-pct]');

  const applyTransform = () => {
    if (world) {
      world.style.transform = `translate(${Math.round(panX)}px,${Math.round(panY)}px) scale(${Math.round(zoom * 1000) / 1000})`;
    }
    if (pctEl) {
      pctEl.textContent = `${Math.round(zoom * 100)}%`;
    }
  };

  const fitToViewport = () => {
    if (!viewport || !parsed.bounds) {
      zoom = 1;
      panX = 0;
      panY = 0;
      applyTransform();
      return;
    }
    const vw = viewport.clientWidth || 720;
    const vh = viewport.clientHeight || 480;
    const sx = (vw - 24) / Math.max(1, parsed.bounds.width);
    const sy = (vh - 24) / Math.max(1, parsed.bounds.height);
    zoom = Math.max(0.25, Math.min(1.0, Math.min(sx, sy)));
    panX = Math.max(8, (vw - parsed.bounds.width * zoom) / 2);
    panY = Math.max(8, (vh - parsed.bounds.height * zoom) / 2);
    applyTransform();
  };

  // Auto-fit large canvases on initial mount
  fitToViewport();

  if (root) {
    // Bind markdown links/wikilinks inside text nodes
    bindMarkdownEvents(root, {
      onOpenItem: (id) => onOpenItem?.(id),
      onOpenWikilink: (target, heading) => onOpenWikilink?.(target, heading),
    });

    const onClick = (e) => {
      const openItemEl = e.target?.closest?.('[data-open-item]');
      if (openItemEl) {
        e.stopPropagation?.();
        onOpenItem?.(openItemEl.dataset.openItem);
        return;
      }
      const openNoteEl = e.target?.closest?.('[data-kn-open-note]');
      if (openNoteEl) {
        e.stopPropagation?.();
        onOpenNote?.(openNoteEl.dataset.knOpenNote, openNoteEl.dataset.knOpenHeading || '');
        return;
      }
      const actionEl = e.target?.closest?.('[data-canvas-action]');
      if (!actionEl) return;
      const act = actionEl.dataset.canvasAction;
      if (act === 'zoom-in') {
        zoom = Math.min(2.5, zoom * 1.2);
        applyTransform();
      } else if (act === 'zoom-out') {
        zoom = Math.max(0.25, zoom / 1.2);
        applyTransform();
      } else if (act === 'fit') {
        fitToViewport();
      } else if (act === 'reset') {
        zoom = 1;
        panX = 0;
        panY = 0;
        applyTransform();
      }
    };
    root.addEventListener('click', onClick);
    cleanupFns.push(() => root.removeEventListener('click', onClick));
  }

  if (viewport) {
    let panning = false;
    let startX = 0;
    let startY = 0;
    let origPanX = 0;
    let origPanY = 0;

    const onWheel = (e) => {
      e.preventDefault();
      const factor = e.deltaY > 0 ? 0.9 : 1.12;
      zoom = Math.max(0.25, Math.min(2.5, zoom * factor));
      applyTransform();
    };
    const onPointerDown = (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      if (e.target?.closest?.('a, button, input, select')) return;
      panning = true;
      startX = e.clientX || 0;
      startY = e.clientY || 0;
      origPanX = panX;
      origPanY = panY;
      viewport.classList.add('is-panning');
    };
    const onPointerMove = (e) => {
      if (!panning) return;
      panX = origPanX + ((e.clientX || 0) - startX);
      panY = origPanY + ((e.clientY || 0) - startY);
      applyTransform();
    };
    const onPointerUp = () => {
      if (!panning) return;
      panning = false;
      viewport.classList.remove('is-panning');
    };

    viewport.addEventListener('wheel', onWheel, { passive: false });
    viewport.addEventListener('pointerdown', onPointerDown);
    viewport.addEventListener('pointermove', onPointerMove);
    viewport.addEventListener('pointerup', onPointerUp);
    viewport.addEventListener('pointercancel', onPointerUp);
    cleanupFns.push(() => {
      viewport.removeEventListener('wheel', onWheel);
      viewport.removeEventListener('pointerdown', onPointerDown);
      viewport.removeEventListener('pointermove', onPointerMove);
      viewport.removeEventListener('pointerup', onPointerUp);
      viewport.removeEventListener('pointercancel', onPointerUp);
    });
  }

  return {
    destroy() {
      for (const fn of cleanupFns) {
        try {
          fn();
        } catch {
          // Ignore
        }
      }
      cleanupFns.length = 0;
    },
  };
}

/**
 * Confluence-Style 2-Pane Knowledge Workbench UI & Controller (FEAT-121)
 *
 * - Pure ESM, zero DOM dependencies in all view-model & HTML helpers for direct unit testing
 * - Strictly CSP-compliant (zero inline on* handlers, strict escaping)
 * - Default 2-Pane Layout (248px nested Page Tree + centered max-width 760px / ~70ch readable prose canvas;
 *   full-bleed width for .base, .canvas, and Global Graph)
 * - Right Inspector omitted from DOM & Local Graph mount/query gated until opened via Inspector (N) toggle
 * - Properties collapsed by default into a quiet 1-line metadata chip row beneath a single deduplicated 28px H1 title
 * - Crisp Reading View default with working Edit -> Live Preview (or Source for .base/.canvas), Save/Done
 *   (preserving 412 Conflict handling), hidden Edit on read-only _agent/_handoff (preserving Clone to Human Note),
 *   and '⋯' page menu (Source Mode / Open in Obsidian / Copy Path / Delete Page)
 * - Non-blocking background preloadEditor() strictly once on first Knowledge tab open
 */

import {
  escapeHtml,
  renderMarkdown,
  bindMarkdownEvents,
  slugifyHeading,
} from '../markdown-preview.js';
import { renderIcon } from './icons.js';
import { mountObsidianEditor, loadCodeMirror } from './obsidian-editor.js';
import {
  applyMarkdownFormat,
  CONFLUENCE_FORMAT_TOOLBAR_GROUPS,
} from './markdown-format.js';
import { mountGraphExplorer, renderGraphExplorerHtml } from './graph-explorer.js';
import {
  mountObsidianBaseViewer,
  mountJsonCanvasViewer,
  parseObsidianBaseYaml,
  parseJsonCanvas,
  renderObsidianBaseViewerHtml,
  renderJsonCanvasViewerHtml,
} from './obsidian-views.js';
import {
  normalizeKnowledgePath,
  inferZoneFromPath,
  isReadOnlyKnowledgeZone,
  isSpecialKnowledgeFile,
  isNoteStale,
  resolveNewPagePath,
  buildObsidianUri,
  getDailyNotePath,
  buildDailyNoteTemplate,
  buildCloneHumanNotePath,
  buildQuickSwitcherCandidates,
  renderQuickSwitcherListHtml,
  buildVaultTreeModel,
  buildConfluencePageTreeModel,
  buildNoteBreadcrumbSegments,
  renderConfluenceSidebarHtml,
} from './knowledge-tree.js';

export {
  isReadOnlyKnowledgeZone,
  isNoteStale,
  buildObsidianUri,
  getDailyNotePath,
  buildDailyNoteTemplate,
  buildCloneHumanNotePath,
  buildQuickSwitcherCandidates,
  renderQuickSwitcherListHtml,
  buildVaultTreeModel,
};

const KNOWLEDGE_TYPE_OPTIONS = Object.freeze([
  '',
  'note',
  'moc',
  'adr',
  'daily',
  'spec',
  'runbook',
  'guide',
  'architecture',
]);

const KNOWLEDGE_STATUS_OPTIONS = Object.freeze([
  '',
  'draft',
  'active',
  'verified',
  'stale',
  'archived',
]);

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function createKnowledgeState() {
  return {
    loading: false,
    initializing: false,
    saving: false,
    error: '',
    featureDisabled: false,
    status: null, // { settings, syncState, stats }
    notes: [],
    noteCache: new Map(), // path -> full note object
    selectedPath: '',
    activeNote: null, // full note object
    inboundEdges: [],
    outboundEdges: [],
    draftContent: '',
    dirty: false,
    viewMode: 'reading', // 'live' | 'source' | 'reading'
    centerMode: 'note', // 'note' | 'global-graph'
    editorFallback: false,
    inspectorOpen: false,
    mobilePagesOpen: false,
    inspectorTab: 'backlinks', // 'backlinks' | 'outline' | 'graph'
    localGraphDepth: 2,
    localGraph: { seedId: '', depth: 2, nodes: [], edges: [], loading: false, error: '' },
    globalGraph: { nodes: [], edges: [], loading: false, error: '' },
    propertiesCollapsed: true,
    pageMenuOpen: false,
    agentViewsOpen: false,
    collapsedZones: new Set(),
    collapsedFolders: new Set(),
    searchQuery: '',
    searchResults: null, // null when inactive, or array from /api/knowledge/query
    searching: false,
    tagFilter: '',
    staleOnly: false,
    conflict412: null, // { notePath, expectedRevSha, currentRevSha, message }
    creatingNewNote: false,
    newNoteTitleInput: '',
    newNoteParentDir: '',
    newNoteZone: 'project',
    newNoteCustomPathOpen: false,
    newNotePathInput: '',
    switcherOpen: false,
    switcherQuery: '',
    switcherIndex: 0,
    switcherCodeNodes: [],
    seq: 0,
  };
}

function resolveVaultDisplayName(settings = null) {
  const s = settings && typeof settings === 'object' ? settings : {};
  if (s.vaultName && String(s.vaultName).trim()) return String(s.vaultName).trim();
  const localPath = String(s.vaultLocalPath || '').trim().replace(/[\\/]+$/, '');
  if (localPath) {
    const segs = localPath.split(/[\\/]/).filter(Boolean);
    if (segs.length > 0) return segs[segs.length - 1];
  }
  const vid = String(s.vaultId || '').trim();
  return vid && vid !== 'default' ? vid : 'handoff-vault';
}

function unquoteYamlScalar(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    const inner = trimmed.slice(1, -1);
    return trimmed[0] === '"'
      ? inner.replace(/\\"/g, '"').replace(/\\\\/g, '\\')
      : inner.replace(/''/g, "'");
  }
  return trimmed;
}

function parseInlineYamlList(raw) {
  const inner = String(raw || '').trim().slice(1, -1).trim();
  if (!inner) return [];
  const out = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      if (ch === quote && inner[i - 1] !== '\\') {
        quote = '';
      }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ',') {
      const val = unquoteYamlScalar(cur);
      if (val) out.push(val);
      cur = '';
      continue;
    }
    cur += ch;
  }
  const last = unquoteYamlScalar(cur);
  if (last) out.push(last);
  return out;
}

/**
 * Pure zero-dependency YAML frontmatter + body splitter for the Properties editor.
 * Preserves unknown frontmatter fields alongside the 7 structured properties.
 */
export function parseNoteFrontmatterAndBody(markdown) {
  const normalized = String(markdown ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length < 3 || lines[0].trim() !== '---') {
    return { frontmatter: {}, body: normalized, hasFrontmatter: false };
  }

  let endIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const t = lines[i].trim();
    if (t === '---' || t === '...') {
      endIdx = i;
      break;
    }
  }
  if (endIdx < 1) {
    return { frontmatter: {}, body: normalized, hasFrontmatter: false };
  }

  const fmLines = lines.slice(1, endIdx);
  const fm = {};
  let currentListKey = null;

  for (const line of fmLines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (currentListKey && /^\s*-\s+(.*)$/.test(line)) {
      const itemVal = unquoteYamlScalar(line.replace(/^\s*-\s+/, ''));
      if (itemVal) {
        if (!Array.isArray(fm[currentListKey])) fm[currentListKey] = [];
        fm[currentListKey].push(itemVal);
      }
      continue;
    }

    const kv = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!kv) {
      currentListKey = null;
      continue;
    }
    const key = kv[1];
    if (UNSAFE_KEYS.has(key)) {
      currentListKey = null;
      continue;
    }
    const rawVal = kv[2].trim();
    if (!rawVal) {
      fm[key] = [];
      currentListKey = key;
      continue;
    }
    currentListKey = null;
    if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      fm[key] = parseInlineYamlList(rawVal);
    } else if (rawVal === 'true') {
      fm[key] = true;
    } else if (rawVal === 'false') {
      fm[key] = false;
    } else {
      fm[key] = unquoteYamlScalar(rawVal);
    }
  }

  const body = lines.slice(endIdx + 1).join('\n').replace(/^\n/, '');
  return { frontmatter: fm, body, hasFrontmatter: true };
}

function formatYamlScalar(value) {
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  const str = String(value ?? '');
  if (!str) return '""';
  if (/^[A-Za-z0-9_./-]+$/.test(str) && !/^(?:true|false|null|~)$/i.test(str)) {
    return str;
  }
  return `"${str.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function serializeNoteFrontmatterAndBody(frontmatter = {}, body = '') {
  const fm = frontmatter && typeof frontmatter === 'object' ? frontmatter : {};
  const orderedKeys = [];
  const preferredOrder = [
    'title',
    'type',
    'status',
    'project',
    'tags',
    'items',
    'code_paths',
    'supersedes',
    'last_verified_commit',
  ];
  for (const k of preferredOrder) {
    if (Object.hasOwn(fm, k)) orderedKeys.push(k);
  }
  for (const k of Object.keys(fm)) {
    if (!UNSAFE_KEYS.has(k) && !orderedKeys.includes(k)) {
      orderedKeys.push(k);
    }
  }

  const yamlLines = [];
  for (const key of orderedKeys) {
    const val = fm[key];
    if (val === undefined || val === null) continue;
    if (Array.isArray(val)) {
      const cleanItems = val.map((v) => String(v ?? '').trim()).filter(Boolean);
      if (cleanItems.length === 0) continue;
      yamlLines.push(`${key}: [${cleanItems.map((v) => formatYamlScalar(v)).join(', ')}]`);
    } else if (typeof val === 'string') {
      const trimmed = val.trim();
      if (!trimmed) continue;
      yamlLines.push(`${key}: ${formatYamlScalar(trimmed)}`);
    } else if (typeof val === 'boolean' || typeof val === 'number') {
      yamlLines.push(`${key}: ${String(val)}`);
    }
  }

  const cleanBody = String(body ?? '').replace(/\r\n?/g, '\n');
  if (yamlLines.length === 0) {
    return cleanBody;
  }
  return `---\n${yamlLines.join('\n')}\n---\n${cleanBody}`;
}

function normalizeFrontmatterArray(val) {
  if (Array.isArray(val)) {
    return val.map((v) => String(v ?? '').trim()).filter(Boolean);
  }
  if (typeof val === 'string' && val.trim()) {
    return val
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

/**
 * Resolve the single canonical Confluence page display title from frontmatter, leading H1, or note metadata.
 */
export function resolvePageDisplayTitle(activeNote, frontmatter = {}, body = '') {
  const fmTitle = String(frontmatter?.title || '').trim();
  if (fmTitle) return fmTitle;

  const lines = String(body ?? '').replace(/\r\n?/g, '\n').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const h1 = trimmed.match(/^#\s+(.+?)\s*#*\s*$/);
    if (h1 && h1[1].trim()) return h1[1].trim();
    break;
  }

  const noteTitle = String(activeNote?.title || '').trim();
  if (noteTitle) return noteTitle;

  const cleanPath = normalizeKnowledgePath(activeNote?.path || '');
  const base = cleanPath.split('/').pop() || cleanPath;
  return base.replace(/\.md$/i, '') || 'Untitled';
}

/**
 * Suppress a duplicate leading `# H1` line in Reading View when it matches the rendered page title.
 */
export function stripDuplicateLeadingH1(markdownBody, displayTitle) {
  const normalized = String(markdownBody ?? '').replace(/\r\n?/g, '\n');
  const titleNorm = String(displayTitle || '').trim();
  if (!normalized || !titleNorm) return normalized;

  const lines = normalized.split('\n');
  let firstIdx = 0;
  while (firstIdx < lines.length && !lines[firstIdx].trim()) {
    firstIdx += 1;
  }
  if (firstIdx >= lines.length) return normalized;

  const h1 = lines[firstIdx].trim().match(/^#\s+(.+?)\s*#*\s*$/);
  if (!h1) return normalized;

  const h1Text = h1[1].trim();
  const matches =
    h1Text.toLowerCase() === titleNorm.toLowerCase() ||
    slugifyHeading(h1Text) === slugifyHeading(titleNorm);
  if (!matches) return normalized;

  let nextIdx = firstIdx + 1;
  if (nextIdx < lines.length && !lines[nextIdx].trim()) {
    nextIdx += 1;
  }
  return lines.slice(nextIdx).join('\n');
}

/**
 * Toggle the N-th markdown task checkbox (`- [ ]` <-> `- [x]`) outside frontmatter and fenced code blocks.
 */
export function toggleMarkdownTaskCheckbox(markdown, targetIndex, nextChecked) {
  const normalized = String(markdown ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  let startLine = 0;

  if (lines.length >= 3 && lines[0].trim() === '---') {
    for (let i = 1; i < lines.length; i += 1) {
      const t = lines[i].trim();
      if (t === '---' || t === '...') {
        startLine = i + 1;
        break;
      }
    }
  }

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let taskIdx = 0;

  for (let i = startLine; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = line.match(/^[ \t]*(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        if (!(marker[0] === '`' && fenceMatch[2].includes('`'))) {
          inFence = true;
          fenceChar = marker[0];
          fenceLen = marker.length;
        }
        continue;
      }
      if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*$/.test(fenceMatch[2])) {
        inFence = false;
        continue;
      }
    }
    if (inFence) continue;

    const m = line.match(/^([ \t]*[-*+]\s+)\[([ xX])\](\s*.*)$/);
    if (m) {
      if (taskIdx === targetIndex) {
        const mark = nextChecked ? 'x' : ' ';
        lines[i] = `${m[1]}[${mark}]${m[3]}`;
        return lines.join('\n');
      }
      taskIdx += 1;
    }
  }

  return normalized;
}

/**
 * Extract Document Outline (TOC) headings outside YAML frontmatter and fenced code blocks.
 */
export function extractMarkdownOutline(markdown) {
  const normalized = String(markdown ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  let startLine = 0;

  if (lines.length >= 3 && lines[0].trim() === '---') {
    for (let i = 1; i < lines.length; i += 1) {
      const t = lines[i].trim();
      if (t === '---' || t === '...') {
        startLine = i + 1;
        break;
      }
    }
  }

  const outline = [];
  const slugCounts = new Map();
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = startLine; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = line.match(/^[ \t]*(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        if (!(marker[0] === '`' && fenceMatch[2].includes('`'))) {
          inFence = true;
          fenceChar = marker[0];
          fenceLen = marker.length;
        }
        continue;
      }
      if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*$/.test(fenceMatch[2])) {
        inFence = false;
        continue;
      }
    }
    if (inFence) continue;

    const hm = line.match(/^(#{1,6})\s+(.*)$/);
    if (!hm) continue;
    const level = hm[1].length;
    const text = hm[2].trim();
    const baseSlug = slugifyHeading(text);
    const seen = slugCounts.get(baseSlug) || 0;
    slugCounts.set(baseSlug, seen + 1);
    const slug = seen === 0 ? baseSlug : `${baseSlug}-${seen + 1}`;
    outline.push({ level, text, slug, line: i + 1 });
  }

  return outline;
}

const PROTECTED_INLINE_SPAN_RE = /`+[^`]*`+|!?\[\[[^\]]+\]\]|\[[^\]]*\]\([^)]*\)/g;

function splitRawFrontmatterLines(markdown) {
  const normalized = String(markdown ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  let bodyStart = 0;
  if (lines.length >= 3 && lines[0].trim() === '---') {
    for (let i = 1; i < lines.length; i += 1) {
      const t = lines[i].trim();
      if (t === '---' || t === '...') {
        bodyStart = i + 1;
        break;
      }
    }
  }
  return { lines, bodyStart };
}

function findUnprotectedMentionInLine(line, mentionRe) {
  let lastIdx = 0;
  PROTECTED_INLINE_SPAN_RE.lastIndex = 0;
  let span;
  while ((span = PROTECTED_INLINE_SPAN_RE.exec(line)) !== null) {
    if (span.index > lastIdx) {
      const segment = line.slice(lastIdx, span.index);
      const m = mentionRe.exec(segment);
      if (m) return { matched: m[1], offset: lastIdx + m.index, length: m[0].length };
    }
    lastIdx = span.index + span[0].length;
  }
  if (lastIdx < line.length) {
    const segment = line.slice(lastIdx);
    const m = mentionRe.exec(segment);
    if (m) return { matched: m[1], offset: lastIdx + m.index, length: m[0].length };
  }
  return null;
}

/**
 * Safely replace the first unprotected body prose mention of `term` with `[[targetLink|matched]]`.
 * Strictly preserves raw YAML frontmatter, fenced code blocks, inline code spans, and existing wikilinks/links.
 */
export function linkFirstUnlinkedMentionInMarkdown(markdown, term, targetLink) {
  const raw = String(markdown ?? '');
  const cleanTerm = String(term || '').trim();
  const cleanTarget = String(targetLink || '').trim();
  if (!raw || !cleanTerm || !cleanTarget) return raw;

  const { lines, bodyStart } = splitRawFrontmatterLines(raw);
  const escapedTerm = cleanTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const mentionRe = new RegExp(`\\b(${escapedTerm})\\b`, 'i');

  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = bodyStart; i < lines.length; i += 1) {
    const line = lines[i];
    const fenceMatch = line.match(/^[ \t]*(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!inFence) {
        if (!(marker[0] === '`' && fenceMatch[2].includes('`'))) {
          inFence = true;
          fenceChar = marker[0];
          fenceLen = marker.length;
        }
        continue;
      }
      if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*$/.test(fenceMatch[2])) {
        inFence = false;
        continue;
      }
    }
    if (inFence) continue;

    const hit = findUnprotectedMentionInLine(line, mentionRe);
    if (hit) {
      lines[i] =
        line.slice(0, hit.offset) +
        `[[${cleanTarget}|${hit.matched}]]` +
        line.slice(hit.offset + hit.length);
      return lines.join('\n');
    }
  }

  return raw;
}

export function findUnlinkedMentions(targetNote, allNotes = [], inboundEdges = []) {
  if (!targetNote || !targetNote.path) return [];
  const targetPath = normalizeKnowledgePath(targetNote.path);
  const basename = (targetPath.split('/').pop() || '').replace(/\.md$/i, '');
  const title = String(targetNote.title || '').trim();

  const terms = [];
  if (title && title.length >= 3) terms.push(title);
  if (basename && basename.length >= 3 && basename.toLowerCase() !== title.toLowerCase()) {
    terms.push(basename);
  }
  if (terms.length === 0) return [];

  const linkedSrcPaths = new Set();
  for (const edge of Array.isArray(inboundEdges) ? inboundEdges : []) {
    if (edge?.src_id && edge.src_id.startsWith('note:')) {
      linkedSrcPaths.add(edge.src_id.slice('note:'.length).toLowerCase());
    }
  }

  const escapedTerms = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const mentionRe = new RegExp(`\\b(${escapedTerms.join('|')})\\b`, 'i');

  const results = [];
  for (const note of Array.isArray(allNotes) ? allNotes : []) {
    if (!note || !note.path) continue;
    const p = normalizeKnowledgePath(note.path);
    if (p.toLowerCase() === targetPath.toLowerCase()) continue;
    if (linkedSrcPaths.has(p.toLowerCase())) continue;

    const rawBody = String(note.body || '');
    if (!rawBody) continue;
    const { lines, bodyStart } = splitRawFrontmatterLines(rawBody);
    let inFence = false;
    let fenceChar = '';
    let fenceLen = 0;

    for (let i = bodyStart; i < lines.length; i += 1) {
      const line = lines[i];
      const fenceMatch = line.match(/^[ \t]*(`{3,}|~{3,})(.*)$/);
      if (fenceMatch) {
        const marker = fenceMatch[1];
        if (!inFence) {
          if (!(marker[0] === '`' && fenceMatch[2].includes('`'))) {
            inFence = true;
            fenceChar = marker[0];
            fenceLen = marker.length;
          }
          continue;
        }
        if (marker[0] === fenceChar && marker.length >= fenceLen && /^\s*$/.test(fenceMatch[2])) {
          inFence = false;
          continue;
        }
      }
      if (inFence) continue;

      const hit = findUnprotectedMentionInLine(line, mentionRe);
      if (hit) {
        results.push({
          path: p,
          title: note.title || p.split('/').pop() || p,
          zone: note.zone || inferZoneFromPath(p),
          matchedTerm: hit.matched,
          snippet: line.trim().slice(0, 140),
        });
        break;
      }
    }
    if (results.length >= 25) break;
  }

  return results;
}

function renderConfluencePropertiesHtml(
  frontmatter = {},
  { readOnly = false, collapsed = true, projects = [], staleInfo = null } = {}
) {
  const fm = frontmatter && typeof frontmatter === 'object' ? frontmatter : {};
  const disabledAttr = readOnly ? ' disabled' : '';

  const typeVal = String(fm.type || '').trim();
  const statusVal = String(fm.status || '').trim();
  const projectVal = String(fm.project || '').trim();
  const tagsList = normalizeFrontmatterArray(fm.tags);

  const typeOptions = KNOWLEDGE_TYPE_OPTIONS.includes(typeVal)
    ? KNOWLEDGE_TYPE_OPTIONS
    : [...KNOWLEDGE_TYPE_OPTIONS, typeVal];
  const statusOptions = KNOWLEDGE_STATUS_OPTIONS.includes(statusVal)
    ? KNOWLEDGE_STATUS_OPTIONS
    : [...KNOWLEDGE_STATUS_OPTIONS, statusVal];
  const projectSlugs = Array.from(
    new Set([
      '',
      ...projects.map((p) => p?.slug).filter(Boolean),
      ...(projectVal ? [projectVal] : []),
    ])
  );

  // Quiet 1-line Confluence metadata chip row (Type · Status · #tags · Properties ▾)
  const metaParts = [];
  if (typeVal) {
    metaParts.push(`<span class="kn-meta-chip is-type">${escapeHtml(typeVal)}</span>`);
  }
  if (statusVal) {
    metaParts.push(
      `<span class="kn-meta-chip is-status is-status-${escapeHtml(statusVal.toLowerCase())}">${escapeHtml(statusVal)}</span>`
    );
  }
  if (staleInfo?.stale && statusVal.toLowerCase() !== 'stale') {
    metaParts.push(
      `<span class="kn-meta-chip is-stale" title="${escapeHtml(staleInfo.reason || 'Stale')}">stale</span>`
    );
  }
  for (const tag of tagsList.slice(0, 6)) {
    const cleanTag = tag.replace(/^#/, '').toLowerCase();
    if (!cleanTag) continue;
    metaParts.push(
      `<button type="button" class="kn-meta-tag" data-kn-filter-tag="${escapeHtml(cleanTag)}">#${escapeHtml(cleanTag)}</button>`
    );
  }
  if (tagsList.length > 6) {
    metaParts.push(`<span class="kn-meta-more muted small">+${tagsList.length - 6}</span>`);
  }

  const stripMetaHtml =
    metaParts.length > 0
      ? metaParts.join('<span class="kn-meta-sep" aria-hidden="true">·</span>')
      : '';

  const chipRow = (key, label, placeholder) => {
    const vals = normalizeFrontmatterArray(fm[key]);
    const chipsHtml = vals
      .map((v) => {
        const isItemId = key === 'items' && /^(?:FEAT|BUG)-\d+$/i.test(v);
        const labelHtml = isItemId
          ? `<button type="button" class="kn-prop-chip-link" data-open-item="${escapeHtml(v.toUpperCase())}">${escapeHtml(v)}</button>`
          : `<span>${escapeHtml(v)}</span>`;
        const removeBtn = readOnly
          ? ''
          : `<button type="button" class="kn-prop-chip-rm" data-kn-prop-remove="${escapeHtml(key)}" data-kn-prop-value="${escapeHtml(v)}" aria-label="Remove ${escapeHtml(v)}">&times;</button>`;
        return `<span class="kn-prop-chip">${labelHtml}${removeBtn}</span>`;
      })
      .join('');

    const addInput = readOnly
      ? ''
      : `<input type="text" class="kn-prop-chip-input" data-kn-prop-add="${escapeHtml(key)}" placeholder="${escapeHtml(placeholder)}" aria-label="Add ${escapeHtml(label)}" />`;

    return `
      <div class="kn-prop-row">
        <span class="kn-prop-key">${escapeHtml(label)}</span>
        <div class="kn-prop-chips">
          ${chipsHtml || (readOnly ? '<span class="muted small">—</span>' : '')}
          ${addInput}
        </div>
      </div>
    `;
  };

  const expandedBodyHtml = collapsed
    ? ''
    : `
      <div class="kn-properties-card" data-kn-properties-drawer="1">
        <div class="kn-properties-body">
          <div class="kn-prop-scalars">
            <label class="kn-prop-scalar">
              <span class="kn-prop-key">type</span>
              <select class="select-sm kn-prop-select" data-kn-prop-scalar="type"${disabledAttr}>
                ${typeOptions
                  .map(
                    (opt) =>
                      `<option value="${escapeHtml(opt)}"${opt === typeVal ? ' selected' : ''}>${escapeHtml(opt || '—')}</option>`
                  )
                  .join('')}
              </select>
            </label>
            <label class="kn-prop-scalar">
              <span class="kn-prop-key">status</span>
              <select class="select-sm kn-prop-select" data-kn-prop-scalar="status"${disabledAttr}>
                ${statusOptions
                  .map(
                    (opt) =>
                      `<option value="${escapeHtml(opt)}"${opt === statusVal ? ' selected' : ''}>${escapeHtml(opt || '—')}</option>`
                  )
                  .join('')}
              </select>
            </label>
            <label class="kn-prop-scalar">
              <span class="kn-prop-key">project</span>
              <select class="select-sm kn-prop-select" data-kn-prop-scalar="project"${disabledAttr}>
                ${projectSlugs
                  .map(
                    (slug) =>
                      `<option value="${escapeHtml(slug)}"${slug === projectVal ? ' selected' : ''}>${escapeHtml(slug || '—')}</option>`
                  )
                  .join('')}
              </select>
            </label>
          </div>
          ${chipRow('tags', 'tags', '+ tag (Enter)')}
          ${chipRow('items', 'items', '+ FEAT-121')}
          ${chipRow('code_paths', 'code_paths', '+ src/routes/knowledge.js')}
          ${chipRow('supersedes', 'supersedes', '+ path/to/old-note.md')}
        </div>
      </div>
    `;

  return `
    <section class="kn-properties-wrap${collapsed ? ' is-collapsed' : ' is-expanded'}" aria-label="Page Properties">
      <div class="kn-meta-strip" data-kn-meta-strip="1">
        ${stripMetaHtml}
        ${stripMetaHtml ? '<span class="kn-meta-sep" aria-hidden="true">·</span>' : ''}
        <button
          type="button"
          class="kn-properties-strip-toggle"
          data-kn-action="toggle-properties"
          aria-expanded="${collapsed ? 'false' : 'true'}"
        >
          <span>Properties</span>
          <span class="kn-properties-chevron" aria-hidden="true">${renderIcon(collapsed ? 'chevron-down' : 'chevron-up', { size: 12 })}</span>
        </button>
      </div>
      ${expandedBodyHtml}
    </section>
  `;
}

function createSyncNoteResolver(notes = [], noteCache = new Map()) {
  const byExact = new Map();
  const byNoExt = new Map();
  const byBase = new Map();

  const register = (n) => {
    if (!n?.path) return;
    const norm = normalizeKnowledgePath(n.path);
    const lower = norm.toLowerCase();
    const noExt = lower.replace(/\.md$/i, '');
    const base = (noExt.split('/').pop() || '').toLowerCase();
    byExact.set(lower, n);
    byNoExt.set(noExt, n);
    if (base && !byBase.has(base)) byBase.set(base, n);
  };

  for (const n of Array.isArray(notes) ? notes : []) register(n);
  if (noteCache instanceof Map) {
    for (const n of noteCache.values()) register(n);
  }

  const findNote = (target) => {
    const clean = normalizeKnowledgePath(target).toLowerCase();
    if (!clean) return null;
    const noExt = clean.replace(/\.md$/i, '');
    return byExact.get(clean) || byNoExt.get(noExt) || byBase.get(noExt) || null;
  };

  return {
    findNote,
    hasNote: (target) => Boolean(findNote(target)),
    resolveEmbed: (target) => {
      const found = findNote(target);
      if (!found) return null;
      return {
        path: found.path,
        title: found.title || found.path.split('/').pop() || found.path,
        content: String(found.body || ''),
      };
    },
  };
}

export function shouldShowFormatToolbar({
  viewMode = 'reading',
  isReadOnly = false,
  isSpecialFile = false,
} = {}) {
  const isEdit = viewMode === 'live' || viewMode === 'source';
  return Boolean(isEdit && !isReadOnly && !isSpecialFile);
}

export function renderConfluenceFormatToolbarHtml() {
  const groupsHtml = CONFLUENCE_FORMAT_TOOLBAR_GROUPS.map((group) => {
    const buttonsHtml = group
      .map((btn) => {
        const extraCls = btn.styleClass ? ` ${btn.styleClass}` : '';
        return `<button type="button" class="kn-format-btn${extraCls}" data-kn-format-cmd="${escapeHtml(btn.cmd)}" title="${escapeHtml(btn.title)}" aria-label="${escapeHtml(btn.title)}">${escapeHtml(btn.label)}</button>`;
      })
      .join('');
    return `<div class="kn-format-group" role="group">${buttonsHtml}</div>`;
  }).join('<span class="kn-format-sep" role="separator" aria-orientation="vertical"></span>');

  return `
    <div class="kn-format-toolbar" data-kn-format-toolbar="1" role="toolbar" aria-label="Markdown formatting">
      ${groupsHtml}
    </div>
  `;
}

function renderMobilePagesButtonHtml(knState) {
  const open = Boolean(knState.mobilePagesOpen);
  return `
    <button
      type="button"
      class="btn btn-ghost btn-xs kn-mobile-pages-btn${open ? ' active' : ''}"
      data-kn-action="toggle-mobile-pages"
      aria-expanded="${open ? 'true' : 'false'}"
      aria-controls="knowledgeLeftRail"
      title="Browse pages"
    >${renderIcon('panel-left', { size: 13 })}<span>Pages</span></button>
  `;
}

export function renderKnowledgeWorkbenchHtml(
  knState,
  { projects = [], activeProject = 'all' } = {}
) {
  if (knState.featureDisabled) {
    return `
      <div class="kn-empty-state empty-state">
        <div class="kn-empty-icon" aria-hidden="true">${renderIcon('lock', { size: 28 })}</div>
        <h3>Knowledge Vault Disabled</h3>
        <p class="muted">The Knowledge Vault is currently disabled by the server security profile (<code>knowledgeVault</code> feature flag).</p>
      </div>
    `;
  }

  const settings = knState.status?.settings || {};
  const syncState = knState.status?.syncState || null;
  const initialized = Boolean(settings.initialized) || (knState.notes && knState.notes.length > 0);

  if (!knState.loading && knState.status && !initialized) {
    return `
      <div class="kn-empty-state empty-state">
        <div class="kn-empty-icon" aria-hidden="true">${renderIcon('map', { size: 32 })}</div>
        <h3>Unified Obsidian Knowledge Vault</h3>
        <p class="muted">Initialize the 4-zone Obsidian vault layout (<code>_daily/</code>, <code>_shared/</code>, <code>projects/</code>, <code>_agent/</code>, <code>_handoff/</code>) with bidirectional Git sync, YAML properties, backlinks, and agent graph memory.</p>
        ${knState.error ? `<div class="kn-error-banner" role="alert">${escapeHtml(knState.error)}</div>` : ''}
        <div class="kn-empty-actions">
          <button type="button" class="btn btn-primary" data-kn-action="init-vault"${knState.initializing ? ' disabled' : ''}>
            ${knState.initializing ? 'Initializing Vault…' : 'Initialize Unified Vault Layout'}
          </button>
        </div>
      </div>
    `;
  }

  const tree = buildConfluencePageTreeModel(knState.notes, {
    activeProject,
    tagFilter: knState.tagFilter,
    staleOnly: knState.staleOnly,
    syncState,
    searchQuery: knState.searchResults ? '' : knState.searchQuery,
  });

  const sidebarHtml = renderConfluenceSidebarHtml(knState, tree, { activeProject });

  const activeNote = knState.activeNote;
  const inbound = Array.isArray(knState.inboundEdges) ? knState.inboundEdges : [];
  const inspectorOpen = Boolean(knState.inspectorOpen);
  const mobilePagesOpen = Boolean(knState.mobilePagesOpen);
  const mobilePagesBtnHtml = renderMobilePagesButtonHtml(knState);

  // ---- Center Pane ----
  let centerHtml = '';

  if (knState.centerMode === 'global-graph') {
    const gg = knState.globalGraph || { nodes: [], edges: [], loading: false, error: '' };
    centerHtml = `
      <div class="kn-note-toolbar">
        <div class="kn-note-breadcrumb">
          ${mobilePagesBtnHtml}
          <span class="kn-crumb-section">Agent Maps &amp; Views</span>
          <span class="kn-crumb-sep" aria-hidden="true">/</span>
          <strong class="kn-crumb-current">Global Knowledge Graph</strong>
        </div>
        <div class="kn-note-actions">
          <button type="button" class="btn btn-ghost btn-xs" data-kn-action="refresh-global-graph">${renderIcon('refresh-cw', { size: 12 })} Refresh</button>
          <button type="button" class="btn btn-primary btn-xs" data-kn-action="close-global-graph">Back to Page</button>
        </div>
      </div>
      <div class="kn-global-graph-host is-full-bleed" data-knowledge-global-graph="1">
        ${renderGraphExplorerHtml({
          nodes: gg.nodes,
          edges: gg.edges,
          mode: 'global',
          loading: gg.loading,
          error: gg.error,
          title: 'Global Knowledge Graph',
          width: 840,
          height: 520,
        })}
      </div>
    `;
  } else if (!activeNote) {
    centerHtml = `
      <div class="kn-note-toolbar kn-empty-mobile-bar">
        <div class="kn-note-breadcrumb">
          ${mobilePagesBtnHtml}
          <strong class="kn-crumb-current">Knowledge Pages</strong>
        </div>
      </div>
      <div class="kn-center-empty">
        <div class="kn-empty-icon" aria-hidden="true">${renderIcon('map', { size: 28 })}</div>
        <h3>Select a Page or Start Writing</h3>
        <p class="muted small">Browse the page tree, press <kbd>⌘O</kbd> / <kbd>Ctrl+O</kbd> for Quick Switcher, or create a new page.</p>
        <div class="kn-empty-actions">
          <button type="button" class="btn btn-primary btn-sm" data-kn-action="new-note">+ New Page</button>
          <button type="button" class="btn btn-ghost btn-sm" data-kn-action="daily-note">+ Daily Entry</button>
          <button type="button" class="btn btn-ghost btn-sm" data-kn-action="open-switcher">Quick Switcher (⌘O)</button>
        </div>
      </div>
    `;
  } else {
    const notePath = normalizeKnowledgePath(activeNote.path);
    const zone = activeNote.zone || inferZoneFromPath(notePath);
    const isReadOnly = isReadOnlyKnowledgeZone(zone);
    const isSpecialFile = isSpecialKnowledgeFile(notePath);
    const staleInfo = isNoteStale(activeNote, syncState);
    const vaultName = resolveVaultDisplayName(settings);
    const obsidianUri = buildObsidianUri({ vaultName, notePath });
    const parsedDraft = parseNoteFrontmatterAndBody(knState.draftContent);
    const pageTitle = resolvePageDisplayTitle(
      activeNote,
      parsedDraft.frontmatter,
      parsedDraft.body
    );
    const titleSlug = slugifyHeading(pageTitle);
    const resolver = createSyncNoteResolver(knState.notes, knState.noteCache);
    const activeViewMode =
      knState.viewMode === 'live' || knState.viewMode === 'source' ? knState.viewMode : 'reading';
    const isEditMode = activeViewMode === 'live' || activeViewMode === 'source';
    const breadcrumbs = buildNoteBreadcrumbSegments(notePath, {
      activeProject,
      title: pageTitle,
    });

    const breadcrumbHtml = breadcrumbs
      .map((c, idx) => {
        const sep = idx > 0 ? '<span class="kn-crumb-sep" aria-hidden="true">/</span>' : '';
        const cls = c.isCurrent ? 'kn-crumb-current' : c.isSection ? 'kn-crumb-section' : 'kn-crumb-part';
        return `${sep}<span class="${cls}">${escapeHtml(c.label)}</span>`;
      })
      .join('');

    const statusBadgeHtml = isReadOnly
      ? '<span class="kn-save-status is-readonly">Read-only</span>'
      : knState.saving
        ? '<span class="kn-save-status is-saving">Saving…</span>'
        : knState.dirty
          ? '<span class="kn-save-status is-unsaved kn-dirty-dot" title="Unsaved changes">● Unsaved</span>'
          : '<span class="kn-save-status is-saved">Saved</span>';

    const primaryActionHtml = isEditMode
      ? `
        ${
          !isReadOnly
            ? `<button type="button" class="btn btn-ghost btn-xs" data-kn-action="save-note"${knState.saving || !knState.dirty ? ' disabled' : ''}>${knState.saving ? 'Saving…' : 'Save'}</button>`
            : ''
        }
        <button type="button" class="btn btn-primary btn-xs" data-kn-action="done-editing"${knState.saving ? ' disabled' : ''}>Done</button>
      `
      : !isReadOnly
        ? `
          ${
            knState.dirty || knState.saving
              ? `<button type="button" class="btn btn-primary btn-xs" data-kn-action="save-note"${knState.saving ? ' disabled' : ''}>${knState.saving ? 'Saving…' : 'Save'}</button>`
              : ''
          }
          <button type="button" class="btn ${knState.dirty || knState.saving ? 'btn-ghost' : 'btn-primary'} btn-xs" data-kn-action="enter-edit">${renderIcon('pencil', { size: 12 })} Edit</button>
        `
        : '';

    const menuModeItemsHtml =
      activeViewMode === 'source'
        ? `
          ${
            !isSpecialFile && !isReadOnly
              ? '<button type="button" role="menuitem" class="kn-menu-item" data-kn-view-mode="live">Live Preview</button>'
              : ''
          }
          <button type="button" role="menuitem" class="kn-menu-item" data-kn-view-mode="reading">Reading View</button>
        `
        : '<button type="button" role="menuitem" class="kn-menu-item" data-kn-view-mode="source">Source Mode</button>';

    const pageMenuHtml = `
      <div class="kn-page-menu-wrap">
        <button
          type="button"
          class="btn btn-ghost btn-xs kn-page-menu-trigger${knState.pageMenuOpen ? ' active' : ''}"
          data-kn-action="toggle-page-menu"
          aria-haspopup="menu"
          aria-expanded="${knState.pageMenuOpen ? 'true' : 'false'}"
          aria-label="More page actions"
          title="More page actions"
        >${renderIcon('more-horizontal', { size: 14 })}</button>
        <div
          class="kn-page-menu${knState.pageMenuOpen ? ' is-open' : ''}"
          role="menu"
          data-kn-page-menu="1"
          ${knState.pageMenuOpen ? '' : 'hidden'}
        >
          ${menuModeItemsHtml}
          ${
            obsidianUri
              ? `<a role="menuitem" class="kn-menu-item kn-obsidian-link" href="${escapeHtml(obsidianUri)}" title="Open in Obsidian desktop app">Open in Obsidian ↗</a>`
              : ''
          }
          <button type="button" role="menuitem" class="kn-menu-item" data-kn-action="copy-path">Copy Path</button>
          ${
            isReadOnly
              ? '<button type="button" role="menuitem" class="kn-menu-item" data-kn-action="clone-human">Clone to Human Note</button>'
              : `
                <div class="kn-menu-sep" role="separator"></div>
                <button type="button" role="menuitem" class="kn-menu-item is-danger" data-kn-action="delete-note">Delete Page</button>
              `
          }
        </div>
      </div>
    `;

    const readOnlyBannerHtml = isReadOnly
      ? `
        <div class="kn-readonly-banner is-${escapeHtml(zone)}" role="note">
          <div class="kn-readonly-copy">
            <strong>${zone === 'agent' ? 'Agent-Maintained Wiki (_agent/)' : 'Read-Only Handoff Projection (_handoff/)'}</strong>
            <span>${
              zone === 'agent'
                ? 'This note is automatically refreshed by agents. Clone it to a human note to customize permanently.'
                : 'This note is projected 1-way from Postgres items/plans. Clone it to a human note to edit freely.'
            }</span>
          </div>
          <button type="button" class="btn btn-secondary btn-xs" data-kn-action="clone-human">Clone to Human Note</button>
        </div>
      `
      : '';

    const conflictBannerHtml = knState.conflict412
      ? `
        <div class="kn-conflict-banner" role="alert">
          <div class="kn-conflict-head">
            <span aria-hidden="true">${renderIcon('alert-triangle', { size: 15 })}</span>
            <strong>412 Precondition Failed — Concurrent Edit Conflict</strong>
          </div>
          <p class="kn-conflict-copy">${escapeHtml(knState.conflict412.message || 'This note was modified since you opened it. Your local edits are preserved below.')}</p>
          <div class="kn-conflict-shas muted small">
            <span>Your base: <code>${escapeHtml((knState.conflict412.expectedRevSha || '').slice(0, 12) || '—')}</code></span>
            <span>Server latest: <code>${escapeHtml((knState.conflict412.currentRevSha || '').slice(0, 12) || '—')}</code></span>
          </div>
          <div class="kn-conflict-actions">
            <button type="button" class="btn btn-primary btn-xs" data-kn-action="conflict-reload">Reload Latest (Discard Local)</button>
            <button type="button" class="btn btn-danger-ghost btn-xs" data-kn-action="conflict-overwrite">Overwrite with My Changes</button>
            <button type="button" class="btn btn-ghost btn-xs" data-kn-action="conflict-copy">Copy My Draft</button>
          </div>
        </div>
      `
      : '';

    let stageContentHtml = '';
    const isFullBleed = isSpecialFile;

    if (isEditMode) {
      const editorHtml = `
        <div
          class="kn-editor-host"
          data-knowledge-editor-host="1"
          data-editor-mode="${escapeHtml(activeViewMode)}"
          data-note-path="${escapeHtml(notePath)}"
          data-readonly="${isReadOnly ? '1' : '0'}"
        >
          <textarea
            class="kn-source-textarea"
            id="knowledgeSourceTextarea"
            data-kn-source-editor="1"
            spellcheck="false"
            aria-label="Note markdown source"
            ${isReadOnly ? 'readonly' : ''}
          >${escapeHtml(knState.draftContent)}</textarea>
        </div>
      `;

      if (isSpecialFile) {
        stageContentHtml = editorHtml;
      } else {
        const formatToolbarHtml = shouldShowFormatToolbar({
          viewMode: activeViewMode,
          isReadOnly,
          isSpecialFile,
        })
          ? renderConfluenceFormatToolbarHtml()
          : '';
        stageContentHtml = `
          <div class="kn-page-canvas" data-kn-page-canvas="1">
            ${renderConfluencePropertiesHtml(parsedDraft.frontmatter, {
              readOnly: isReadOnly,
              collapsed: knState.propertiesCollapsed,
              projects,
              staleInfo,
            })}
            ${formatToolbarHtml}
            ${editorHtml}
          </div>
        `;
      }
    } else if (isSpecialFile) {
      const lowerNote = notePath.toLowerCase();
      if (lowerNote.endsWith('.base')) {
        const baseSpec = parseObsidianBaseYaml(knState.draftContent);
        stageContentHtml = `
          <div class="kn-special-viewer-host is-full-bleed" id="knowledgeBaseHost" data-knowledge-base-host="1">
            ${renderObsidianBaseViewerHtml({ baseSpec, notes: knState.notes })}
          </div>
        `;
      } else {
        const canvas = parseJsonCanvas(knState.draftContent);
        stageContentHtml = `
          <div class="kn-special-viewer-host is-full-bleed" id="knowledgeCanvasHost" data-knowledge-canvas-host="1">
            ${renderJsonCanvasViewerHtml({
              canvas,
              notes: knState.notes,
              renderMarkdown,
              obsidianCtx: {
                resolveEmbed: resolver.resolveEmbed,
                hasNote: resolver.hasNote,
                maxEmbedDepth: 2,
                currentPath: notePath,
                stripFrontmatter: true,
                readOnly: true,
              },
            })}
          </div>
        `;
      }
    } else {
      const dedupedBody = stripDuplicateLeadingH1(parsedDraft.body, pageTitle);
      const renderedMd = renderMarkdown(dedupedBody, {
        obsidian: {
          resolveEmbed: resolver.resolveEmbed,
          hasNote: resolver.hasNote,
          maxEmbedDepth: 2,
          currentPath: notePath,
          stripFrontmatter: false,
          readOnly: isReadOnly,
        },
      });
      stageContentHtml = `
        <article class="kn-page-canvas" data-kn-page-canvas="1">
          <header class="kn-page-header">
            <h1 class="kn-page-title" id="md-h-${escapeHtml(titleSlug)}" data-heading-slug="${escapeHtml(titleSlug)}">${escapeHtml(pageTitle)}</h1>
            ${renderConfluencePropertiesHtml(parsedDraft.frontmatter, {
              readOnly: isReadOnly,
              collapsed: knState.propertiesCollapsed,
              projects,
              staleInfo,
            })}
          </header>
          <div class="kn-reading-view md-preview" id="knowledgeReadingView" data-knowledge-reading-view="1">
            ${renderedMd}
          </div>
        </article>
      `;
    }

    centerHtml = `
      <div class="kn-note-toolbar">
        <div class="kn-note-breadcrumb" title="${escapeHtml(notePath)}">
          ${mobilePagesBtnHtml}
          ${breadcrumbHtml}
          ${staleInfo.stale ? `<span class="kn-stale-badge" title="${escapeHtml(staleInfo.reason)}">Stale</span>` : ''}
          ${statusBadgeHtml}
        </div>
        <div class="kn-note-actions">
          ${primaryActionHtml}
          <button
            type="button"
            class="btn btn-ghost btn-xs kn-inspector-toggle${inspectorOpen ? ' active' : ''}"
            data-kn-action="toggle-inspector"
            aria-pressed="${inspectorOpen ? 'true' : 'false'}"
            aria-label="Inspector (${inbound.length})"
            title="Toggle Inspector (Backlinks, Outline, Local Graph)"
          >${renderIcon('panel-right', { size: 13 })}<span class="kn-inspector-btn-label"> Inspector</span> (${inbound.length})</button>
          ${pageMenuHtml}
        </div>
      </div>
      ${readOnlyBannerHtml}
      ${conflictBannerHtml}
      ${knState.error ? `<div class="kn-error-banner" role="alert">${escapeHtml(knState.error)}</div>` : ''}
      <div class="kn-center-scroll${isFullBleed ? ' is-full-bleed' : ''}">
        ${stageContentHtml}
      </div>
    `;
  }

  // ---- Right Inspector (strictly omitted from DOM while closed) ----
  let rightInspectorHtml = '';
  if (inspectorOpen) {
    const outline = activeNote ? extractMarkdownOutline(knState.draftContent) : [];
    const unlinked = activeNote
      ? findUnlinkedMentions(activeNote, knState.notes, inbound)
      : [];

    const backlinksTabHtml = !activeNote
      ? '<div class="muted small kn-pad-sm">Open a page to inspect backlinks and unlinked mentions.</div>'
      : `
        <div class="kn-inspector-section">
          <div class="kn-section-head"><span>Linked Mentions (${inbound.length})</span></div>
          ${
            inbound.length === 0
              ? '<div class="muted small kn-pad-xs">No backlinks yet.</div>'
              : inbound
                  .map((e) => {
                    const src = String(e.src_id || '');
                    const isNote = src.startsWith('note:');
                    const isItem = src.startsWith('item:');
                    const targetVal = isNote ? src.slice(5) : isItem ? src.slice(5) : src;
                    const attr = isNote
                      ? `data-kn-open-note="${escapeHtml(targetVal)}"`
                      : isItem
                        ? `data-open-item="${escapeHtml(targetVal)}"`
                        : '';
                    return `
                      <button type="button" class="kn-backlink-row" ${attr}>
                        <span class="kn-backlink-target">${escapeHtml(targetVal)}</span>
                        <span class="kn-rel-pill">${escapeHtml(e.rel_type || 'wikilink')}</span>
                      </button>
                    `;
                  })
                  .join('')
          }
        </div>
        <div class="kn-inspector-section">
          <div class="kn-section-head"><span>Unlinked Mentions (${unlinked.length})</span></div>
          ${
            unlinked.length === 0
              ? '<div class="muted small kn-pad-xs">No unlinked mentions detected.</div>'
              : unlinked
                  .map(
                    (u) => `
                      <div class="kn-unlinked-row">
                        <button type="button" class="kn-unlinked-open" data-kn-open-note="${escapeHtml(u.path)}">
                          <strong>${escapeHtml(u.title)}</strong>
                          <span class="muted small">${escapeHtml(u.snippet)}</span>
                        </button>
                        ${
                          !isReadOnlyKnowledgeZone(u.zone)
                            ? `<button type="button" class="btn btn-ghost btn-xs" data-kn-link-mention="${escapeHtml(u.path)}" data-kn-mention-term="${escapeHtml(u.matchedTerm)}" title="Convert mention to [[wikilink]]">Link</button>`
                            : ''
                        }
                      </div>
                    `
                  )
                  .join('')
          }
        </div>
      `;

    const outlineTabHtml = !activeNote
      ? '<div class="muted small kn-pad-sm">Open a page to view its document outline.</div>'
      : outline.length === 0
        ? '<div class="muted small kn-pad-xs">No headings in this page.</div>'
        : `
          <nav class="kn-outline-list" aria-label="Document Outline">
            ${outline
              .map(
                (h) => `
                  <button
                    type="button"
                    class="kn-outline-item is-h${Math.min(6, Math.max(1, h.level))}"
                    data-kn-outline-slug="${escapeHtml(h.slug)}"
                    data-kn-outline-line="${h.line}"
                    title="Jump to ${escapeHtml(h.text)}"
                  >${escapeHtml(h.text)}</button>
                `
              )
              .join('')}
          </nav>
        `;

    const localGraphTabHtml = !activeNote
      ? '<div class="muted small kn-pad-sm">Open a page to explore its 1–3 hop local graph.</div>'
      : `
        <div class="kn-local-graph-host" data-knowledge-local-graph="1">
          ${renderGraphExplorerHtml({
            nodes: knState.localGraph?.nodes || [],
            edges: knState.localGraph?.edges || [],
            mode: 'local',
            seedId: `note:${normalizeKnowledgePath(activeNote.path)}`,
            depth: knState.localGraphDepth || 2,
            loading: Boolean(knState.localGraph?.loading),
            error: knState.localGraph?.error || '',
            title: 'Local Graph',
            compact: true,
            showGlobalToggle: true,
            width: 340,
            height: 300,
          })}
        </div>
      `;

    const activeInspectorTab =
      knState.inspectorTab === 'outline'
        ? 'outline'
        : knState.inspectorTab === 'graph'
          ? 'graph'
          : 'backlinks';

    rightInspectorHtml = `
      <aside class="kn-right-inspector" aria-label="Knowledge Inspector" data-knowledge-inspector-host="1">
        <div class="kn-inspector-mobile-head">
          <span class="kn-mobile-drawer-title">Inspector</span>
          <button
            type="button"
            class="icon-btn kn-mobile-drawer-close"
            data-kn-action="close-inspector"
            aria-label="Close inspector"
            title="Close (Esc)"
          >${renderIcon('x', { size: 15 })}</button>
        </div>
        <div class="kn-inspector-tabs" role="tablist" aria-label="Inspector tabs">
          <button
            type="button"
            class="kn-inspector-tab${activeInspectorTab === 'backlinks' ? ' active' : ''}"
            role="tab"
            aria-selected="${activeInspectorTab === 'backlinks' ? 'true' : 'false'}"
            data-kn-inspector-tab="backlinks"
          >Backlinks (${inbound.length})</button>
          <button
            type="button"
            class="kn-inspector-tab${activeInspectorTab === 'outline' ? ' active' : ''}"
            role="tab"
            aria-selected="${activeInspectorTab === 'outline' ? 'true' : 'false'}"
            data-kn-inspector-tab="outline"
          >Outline (${outline.length})</button>
          <button
            type="button"
            class="kn-inspector-tab${activeInspectorTab === 'graph' ? ' active' : ''}"
            role="tab"
            aria-selected="${activeInspectorTab === 'graph' ? 'true' : 'false'}"
            data-kn-inspector-tab="graph"
          >Graph</button>
        </div>
        <div class="kn-inspector-body">
          ${
            activeInspectorTab === 'outline'
              ? outlineTabHtml
              : activeInspectorTab === 'graph'
                ? localGraphTabHtml
                : backlinksTabHtml
          }
        </div>
      </aside>
    `;
  }

  return `
    <div class="kn-workbench${inspectorOpen ? ' is-inspector-open' : ''}${mobilePagesOpen ? ' is-mobile-pages-open' : ''}" id="knowledgeWorkbench" data-knowledge-workbench="1">
      <div
        class="kn-mobile-backdrop${mobilePagesOpen || inspectorOpen ? ' is-visible' : ''}"
        data-kn-mobile-backdrop="1"
        data-kn-action="dismiss-mobile-drawers"
        aria-hidden="true"
      ></div>
      ${sidebarHtml}
      <section class="kn-center-pane" aria-label="Page Workbench">
        ${centerHtml}
      </section>
      ${rightInspectorHtml}
    </div>
  `;
}

export function createKnowledgeWorkbenchController({
  api,
  getState,
  getContainer,
  getSwitcherRefs = () => ({}),
  showToast = () => {},
  onOpenItem = () => {},
  onSwitchToKnowledge = () => {},
  onTopbarUpdate = () => {},
  clipboard = null,
  mountEditor = mountObsidianEditor,
  preloadEditor = loadCodeMirror,
  mountGraph = mountGraphExplorer,
} = {}) {
  let searchDebounce = null;
  let switcherDebounce = null;
  let switcherBound = false;
  let activeEditor = null;
  let activeEditorPath = '';
  let editorMountSeq = 0;
  let pendingEditorScrollLine = 0;
  let cm6Preloaded = false;
  let activeLocalGraph = null;
  let activeGlobalGraph = null;
  let activeSpecialViewer = null;
  let localGraphSeq = 0;
  let globalGraphSeq = 0;

  const getKn = () => getState().knowledge;

  function destroyMountedWidgets() {
    if (activeLocalGraph) {
      try {
        activeLocalGraph.destroy?.();
      } catch {
        // Ignore
      }
      activeLocalGraph = null;
    }
    if (activeGlobalGraph) {
      try {
        activeGlobalGraph.destroy?.();
      } catch {
        // Ignore
      }
      activeGlobalGraph = null;
    }
    if (activeSpecialViewer) {
      try {
        activeSpecialViewer.destroy?.();
      } catch {
        // Ignore
      }
      activeSpecialViewer = null;
    }
  }

  function destroyActiveEditor() {
    editorMountSeq += 1;
    destroyMountedWidgets();
    if (activeEditor) {
      try {
        activeEditor.destroy?.();
      } catch {
        // Ignore teardown errors
      }
      activeEditor = null;
      activeEditorPath = '';
    }
  }

  function syncToolbarDirtyState(container) {
    if (!container) return;
    const kn = getKn();
    const saveBtn = container.querySelector('[data-kn-action="save-note"]');
    if (saveBtn) saveBtn.disabled = !kn.dirty || kn.saving;
    const statusEl = container.querySelector('.kn-save-status');
    if (statusEl && !statusEl.classList?.contains('is-readonly')) {
      if (kn.saving) {
        statusEl.className = 'kn-save-status is-saving';
        statusEl.textContent = 'Saving…';
      } else if (kn.dirty) {
        statusEl.className = 'kn-save-status is-unsaved kn-dirty-dot';
        statusEl.title = 'Unsaved changes';
        statusEl.textContent = '● Unsaved';
      } else {
        statusEl.className = 'kn-save-status is-saved';
        statusEl.title = '';
        statusEl.textContent = 'Saved';
      }
    }
  }

  function syncPageMenuDom(container, open) {
    const kn = getKn();
    kn.pageMenuOpen = Boolean(open);
    if (!container) return;
    const trigger = container.querySelector('[data-kn-action="toggle-page-menu"]');
    const menu = container.querySelector('[data-kn-page-menu]');
    if (trigger) {
      trigger.setAttribute?.('aria-expanded', kn.pageMenuOpen ? 'true' : 'false');
      trigger.classList?.toggle('active', kn.pageMenuOpen);
    }
    if (menu) {
      menu.classList?.toggle('is-open', kn.pageMenuOpen);
      if (kn.pageMenuOpen) {
        menu.removeAttribute?.('hidden');
        menu.hidden = false;
      } else {
        menu.setAttribute?.('hidden', '');
        menu.hidden = true;
      }
    }
  }

  function syncNewPagePreviewDom(container) {
    if (!container) return;
    const kn = getKn();
    const previewEl = container.querySelector('[data-kn-new-page-preview]');
    if (!previewEl) return;
    const resolved = resolveNewPagePath({
      title: kn.newNoteTitleInput || 'page-title',
      zone: kn.newNoteZone || 'project',
      parentDir: kn.newNoteParentDir || '',
      activeProject: getState().project || 'all',
      existingPaths: (kn.notes || []).map((n) => n.path),
      customPath: kn.newNotePathInput || '',
    });
    previewEl.innerHTML = resolved.ok
      ? `→ <code>${escapeHtml(resolved.path)}</code>`
      : `<span class="kn-preview-err">${escapeHtml(resolved.error)}</span>`;
  }

  function handleOpenWikilink(target, heading) {
    const kn = getKn();
    const cleanTarget = String(target || '').trim();
    if (!cleanTarget && heading) {
      scrollToHeading(slugifyHeading(heading));
      return;
    }
    if (/^(?:FEAT|BUG)-\d+$/i.test(cleanTarget)) {
      onOpenItem(cleanTarget.toUpperCase());
      return;
    }
    const resolver = createSyncNoteResolver(kn.notes, kn.noteCache);
    const found = resolver.findNote(cleanTarget);
    if (found) {
      openNote(found.path, { heading });
      return;
    }
    if (/\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|sql|json|css|html|sh|yml|yaml)$/i.test(cleanTarget)) {
      kn.searchQuery = cleanTarget;
      runFtsSearch(cleanTarget);
      render();
      return;
    }
    const resolved = resolveNewPagePath({
      title: cleanTarget.includes('/') ? cleanTarget.split('/').pop() : cleanTarget,
      customPath: cleanTarget.includes('/') ? cleanTarget : '',
      zone: 'project',
      activeProject: getState().project || 'all',
      existingPaths: (kn.notes || []).map((n) => n.path),
    });
    if (resolved.ok) {
      createHumanNote(resolved.path, '', { title: resolved.title });
    }
  }

  function render() {
    const container = getContainer?.();
    if (!container) return;
    destroyActiveEditor();
    const appState = getState();
    const kn = getKn();
    // Non-blocking background preload of self-hosted CM6 strictly once on first Knowledge tab open
    if (!cm6Preloaded && typeof preloadEditor === 'function') {
      cm6Preloaded = true;
      Promise.resolve()
        .then(() => preloadEditor())
        .catch(() => {});
    }
    container.innerHTML = renderKnowledgeWorkbenchHtml(kn, {
      projects: appState.projects || [],
      activeProject: appState.project || 'all',
    });
    bindWorkbenchEvents(container);
    onTopbarUpdate();
  }

  function hasActiveCenterFocus() {
    const container = getContainer?.();
    if (!container || typeof document === 'undefined') return false;
    const active = document.activeElement;
    if (!active || !container.contains(active)) return false;
    const tag = String(active.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT') return true;
    if (active.isContentEditable) return true;
    return Boolean(typeof active.closest === 'function' && active.closest('.cm-editor'));
  }

  function hydrateVaultListing(statusRes, notesRes) {
    const kn = getKn();
    kn.featureDisabled = false;
    if (statusRes) kn.status = statusRes;
    if (notesRes && Array.isArray(notesRes.notes)) {
      kn.notes = notesRes.notes;
      for (const n of kn.notes) {
        if (!n?.path) continue;
        const cached = kn.noteCache.get(n.path);
        if (!cached || cached.rev_sha !== n.rev_sha || (!cached.body && n.body)) {
          kn.noteCache.set(n.path, n);
        }
      }
    }
  }

  async function refreshView({ silent = false } = {}) {
    const kn = getKn();
    const seq = ++kn.seq;
    if (!silent) {
      kn.loading = true;
      kn.error = '';
    }
    try {
      const [statusRes, notesRes] = await Promise.all([
        api.getKnowledgeStatus(),
        api.listKnowledgeNotes({ limit: 500 }),
      ]);
      if (seq !== kn.seq) return;
      hydrateVaultListing(statusRes, notesRes);
      kn.loading = false;
      kn.error = '';

      if (kn.selectedPath) {
        const stillExists = kn.notes.some((n) => n.path === kn.selectedPath);
        if (stillExists && !kn.dirty) {
          await openNote(kn.selectedPath, { silent: true });
          return;
        }
      } else if (kn.notes.length > 0 && !kn.activeNote) {
        const preferred =
          kn.notes.find((n) => n.zone === 'project' && !isSpecialKnowledgeFile(n.path)) ||
          kn.notes.find((n) => n.path === '_shared/INDEX.md') ||
          kn.notes.find((n) => !isSpecialKnowledgeFile(n.path)) ||
          kn.notes[0];
        if (preferred) {
          await openNote(preferred.path, { silent: true });
          return;
        }
      }

      if (getState().view === 'knowledge') {
        if (silent && (kn.dirty || hasActiveCenterFocus())) {
          onTopbarUpdate();
        } else {
          render();
        }
      } else {
        onTopbarUpdate();
      }
    } catch (err) {
      if (seq !== kn.seq) return;
      kn.loading = false;
      if (err?.status === 403 && err?.code === 'FEATURE_DISABLED') {
        kn.featureDisabled = true;
        kn.error = '';
      } else {
        kn.error = err?.message || 'Failed to load Knowledge Vault.';
      }
      if (getState().view === 'knowledge') render();
    }
  }

  async function openNote(rawPath, { heading = '', silent = false, switchView = false } = {}) {
    const kn = getKn();
    const cleanPath = normalizeKnowledgePath(rawPath);
    if (!cleanPath) return;

    if (switchView && getState().view !== 'knowledge') {
      onSwitchToKnowledge();
    }

    kn.selectedPath = cleanPath;
    kn.centerMode = 'note';
    kn.pageMenuOpen = false;
    kn.mobilePagesOpen = false;
    pendingEditorScrollLine = 0;
    if (
      isReadOnlyKnowledgeZone(cleanPath) ||
      (isSpecialKnowledgeFile(cleanPath) && kn.viewMode === 'live')
    ) {
      kn.viewMode = 'reading';
    }
    kn.conflict412 = null;
    kn.error = '';

    const needsVaultHydration = !kn.status;

    try {
      const [noteRes, statusSettled, notesSettled] = await Promise.all([
        api.getKnowledgeNote(cleanPath),
        needsVaultHydration
          ? api.getKnowledgeStatus().catch(() => null)
          : Promise.resolve(null),
        needsVaultHydration
          ? api.listKnowledgeNotes({ limit: 500 }).catch(() => null)
          : Promise.resolve(null),
      ]);
      if (needsVaultHydration && (statusSettled || notesSettled)) {
        hydrateVaultListing(statusSettled, notesSettled);
      }
      if (kn.selectedPath !== cleanPath) return;
      kn.activeNote = noteRes.note || null;
      if (isReadOnlyKnowledgeZone(kn.activeNote?.zone || cleanPath)) {
        kn.viewMode = 'reading';
      }
      kn.inboundEdges = Array.isArray(noteRes.inboundEdges) ? noteRes.inboundEdges : [];
      kn.outboundEdges = Array.isArray(noteRes.outboundEdges) ? noteRes.outboundEdges : [];
      const shouldLoadLocalGraph = Boolean(kn.inspectorOpen && kn.inspectorTab === 'graph');
      kn.localGraph = {
        seedId: '',
        depth: kn.localGraphDepth || 2,
        nodes: [],
        edges: [],
        loading: shouldLoadLocalGraph,
        error: '',
      };
      kn.draftContent = String(noteRes.note?.body ?? '');
      kn.dirty = false;
      if (noteRes.note?.path) {
        kn.noteCache.set(noteRes.note.path, noteRes.note);
        if (!kn.notes.some((n) => n.path === noteRes.note.path)) {
          kn.notes.push(noteRes.note);
        }
      }
      if (getState().view === 'knowledge') {
        render();
        if (heading) {
          scrollToHeading(slugifyHeading(heading));
        }
        if (shouldLoadLocalGraph) {
          loadLocalGraph({ force: true });
        }
      }
      // Pre-warm cache for outbound embedded notes so synchronous ![[embeds]] render full bodies
      const embedTargets = (kn.outboundEdges || [])
        .filter((e) => e.rel_type === 'embed' && String(e.dst_id || '').startsWith('note:'))
        .map((e) => e.dst_id.slice(5))
        .filter((p) => !kn.noteCache.has(p) || !kn.noteCache.get(p)?.body);
      if (embedTargets.length > 0) {
        Promise.all(
          embedTargets.slice(0, 8).map((p) =>
            api
              .getKnowledgeNote(p)
              .then((r) => {
                if (r?.note?.path) kn.noteCache.set(r.note.path, r.note);
              })
              .catch(() => {})
          )
        ).then(() => {
          if (
            kn.selectedPath === cleanPath &&
            getState().view === 'knowledge' &&
            kn.viewMode === 'reading'
          ) {
            render();
          }
        });
      }
    } catch (err) {
      if (!silent) {
        showToast(err?.message || `Failed to open ${cleanPath}`, 'error');
      }
      kn.error = err?.message || `Failed to open ${cleanPath}`;
      if (getState().view === 'knowledge') render();
    }
  }

  async function saveActiveNote({ overwriteRevSha = '' } = {}) {
    const kn = getKn();
    if (!kn.activeNote || kn.saving) return false;
    const notePath = normalizeKnowledgePath(kn.activeNote.path);
    if (isReadOnlyKnowledgeZone(kn.activeNote.zone || notePath)) {
      showToast('Read-only zone — clone to a human note to edit.', 'error');
      return false;
    }

    const revSha = String(overwriteRevSha || kn.activeNote.rev_sha || '').trim();
    kn.saving = true;
    kn.error = '';
    if (getState().view === 'knowledge') render();

    try {
      const res = await api.saveKnowledgeNote(
        notePath,
        { content: kn.draftContent },
        { ifMatch: revSha ? `"${revSha}"` : '' }
      );
      kn.saving = false;
      kn.conflict412 = null;
      kn.activeNote = res.note;
      kn.draftContent = String(res.note?.body ?? kn.draftContent);
      kn.dirty = false;
      if (res.note?.path) {
        kn.noteCache.set(res.note.path, res.note);
        const idx = kn.notes.findIndex((n) => n.path === res.note.path);
        if (idx >= 0) kn.notes[idx] = res.note;
        else kn.notes.push(res.note);
      }
      showToast(`Saved ${notePath}`, 'success');
      if (getState().view === 'knowledge') render();
      return true;
    } catch (err) {
      kn.saving = false;
      if (err?.status === 412 || err?.code === 'PRECONDITION_FAILED') {
        kn.conflict412 = {
          notePath: err.note_path || notePath,
          expectedRevSha: revSha,
          currentRevSha: err.current_rev_sha || err.data?.current_rev_sha || '',
          message: err.message,
        };
        showToast('412 Conflict: Note changed on server. Review conflict banner.', 'error');
      } else {
        kn.error = err?.message || 'Failed to save note.';
        showToast(kn.error, 'error');
      }
      if (getState().view === 'knowledge') render();
      return false;
    }
  }

  function applyFormat(cmd) {
    const kn = getKn();
    if (!kn.activeNote) return false;
    const notePath = normalizeKnowledgePath(kn.activeNote.path);
    const isReadOnly = isReadOnlyKnowledgeZone(kn.activeNote.zone || notePath);
    const isSpecialFile = isSpecialKnowledgeFile(notePath);
    if (!shouldShowFormatToolbar({ viewMode: kn.viewMode, isReadOnly, isSpecialFile })) {
      return false;
    }
    if (activeEditor && typeof activeEditor.applyFormat === 'function') {
      return Boolean(activeEditor.applyFormat(cmd));
    }
    const container = getContainer?.();
    const textarea = container?.querySelector?.('[data-kn-source-editor]');
    if (!textarea || textarea.readOnly) return false;
    const curDoc = String(textarea.value ?? kn.draftContent ?? '');
    const from = Number.isFinite(textarea.selectionStart) ? textarea.selectionStart : curDoc.length;
    const to = Number.isFinite(textarea.selectionEnd) ? textarea.selectionEnd : from;
    const res = applyMarkdownFormat(curDoc, { from, to }, cmd);
    if (res.text === curDoc) {
      textarea.focus?.();
      return false;
    }
    textarea.value = res.text;
    textarea.focus?.();
    if (typeof textarea.setSelectionRange === 'function') {
      textarea.setSelectionRange(res.selection.anchor, res.selection.head);
    }
    textarea.selectionStart = res.selection.anchor;
    textarea.selectionEnd = res.selection.head;
    kn.draftContent = res.text;
    const nextDirty = kn.draftContent !== String(kn.activeNote?.body ?? '');
    if (nextDirty !== kn.dirty) {
      kn.dirty = nextDirty;
      syncToolbarDirtyState(container);
    }
    return true;
  }

  function isOverlayInspectorViewport() {
    return typeof window === 'undefined' || typeof window.matchMedia !== 'function'
      ? true
      : window.matchMedia('(max-width: 1120px)').matches;
  }

  function handleEscape({ overlayOnly = false } = {}) {
    const kn = getKn();
    const container = getContainer?.();
    if (kn.pageMenuOpen) {
      syncPageMenuDom(container, false);
      container?.querySelector?.('[data-kn-action="toggle-page-menu"]')?.focus?.();
      return true;
    }
    if (kn.mobilePagesOpen) {
      kn.mobilePagesOpen = false;
      render();
      getContainer?.()?.querySelector?.('[data-kn-action="toggle-mobile-pages"]')?.focus?.();
      return true;
    }
    if (kn.inspectorOpen && (!overlayOnly || isOverlayInspectorViewport())) {
      kn.inspectorOpen = false;
      render();
      getContainer?.()?.querySelector?.('[data-kn-action="toggle-inspector"]')?.focus?.();
      return true;
    }
    return false;
  }

  function enterEditMode() {
    const kn = getKn();
    if (!kn.activeNote) return;
    const notePath = normalizeKnowledgePath(kn.activeNote.path);
    if (isReadOnlyKnowledgeZone(kn.activeNote.zone || notePath)) {
      showToast('Read-only zone — clone to a human note to edit.', 'error');
      return;
    }
    kn.pageMenuOpen = false;
    kn.viewMode = isSpecialKnowledgeFile(notePath) ? 'source' : 'live';
    if (getState().view === 'knowledge') render();
  }

  async function finishEditing() {
    const kn = getKn();
    kn.pageMenuOpen = false;
    if (
      kn.activeNote &&
      !isReadOnlyKnowledgeZone(kn.activeNote.zone || kn.activeNote.path) &&
      kn.dirty
    ) {
      const ok = await saveActiveNote();
      if (!ok || kn.conflict412 || kn.dirty) {
        // Stay in Edit mode so the user can resolve 412 Conflict or save error without losing draft
        return false;
      }
    }
    kn.viewMode = 'reading';
    if (getState().view === 'knowledge') render();
    return true;
  }

  async function deleteActiveNote() {
    const kn = getKn();
    if (!kn.activeNote) return;
    const notePath = normalizeKnowledgePath(kn.activeNote.path);
    if (isReadOnlyKnowledgeZone(kn.activeNote.zone || notePath)) return;
    kn.pageMenuOpen = false;
    if (typeof confirm === 'function' && !confirm(`Delete knowledge note "${notePath}"?`)) {
      return;
    }
    const revSha = String(kn.activeNote.rev_sha || '').trim();
    try {
      await api.deleteKnowledgeNote(notePath, { ifMatch: revSha ? `"${revSha}"` : '' });
      kn.noteCache.delete(notePath);
      kn.notes = kn.notes.filter((n) => n.path !== notePath);
      kn.activeNote = null;
      kn.selectedPath = '';
      kn.draftContent = '';
      kn.dirty = false;
      kn.conflict412 = null;
      kn.viewMode = 'reading';
      showToast(`Deleted ${notePath}`, 'info');
      render();
    } catch (err) {
      if (err?.status === 412) {
        kn.conflict412 = {
          notePath,
          expectedRevSha: revSha,
          currentRevSha: err.current_rev_sha || err.data?.current_rev_sha || '',
          message: err.message,
        };
        render();
      }
      showToast(err?.message || 'Failed to delete note', 'error');
    }
  }

  async function openOrCreateDailyNote() {
    const kn = getKn();
    const dailyPath = getDailyNotePath(new Date());
    const existing = kn.notes.find((n) => n.path === dailyPath);
    if (existing) {
      await openNote(dailyPath);
      return;
    }
    const dateStr = dailyPath.replace(/^_daily\/|\.md$/g, '');
    const content = buildDailyNoteTemplate(dateStr);
    try {
      const res = await api.createKnowledgeNote(
        { path: dailyPath, content },
        { ifNoneMatch: '*' }
      );
      if (res?.note) {
        kn.notes.push(res.note);
        kn.noteCache.set(res.note.path, res.note);
      }
      showToast(`Created ${dailyPath}`, 'success');
      kn.viewMode = 'live';
      await openNote(dailyPath);
    } catch (err) {
      if (err?.status === 409 || err?.status === 412) {
        await openNote(dailyPath);
      } else {
        showToast(err?.message || 'Failed to create daily note', 'error');
      }
    }
  }

  async function createHumanNote(rawPath, content = '', { title = '' } = {}) {
    const kn = getKn();
    let notePath = normalizeKnowledgePath(rawPath);
    if (!notePath) return;
    if (!/\.[a-z0-9]+$/i.test(notePath)) notePath = `${notePath}.md`;
    if (isReadOnlyKnowledgeZone(notePath)) {
      showToast('Cannot create pages in read-only _agent/ or _handoff/ zones.', 'error');
      return;
    }
    const activeProj = getState().project;
    const defaultTitle =
      String(title || '').trim() ||
      (notePath.split('/').pop() || notePath).replace(/\.md$/i, '');
    const initialContent =
      content ||
      serializeNoteFrontmatterAndBody(
        {
          title: defaultTitle,
          type: 'note',
          status: 'draft',
          ...(activeProj && activeProj !== 'all' && activeProj !== 'general'
            ? { project: activeProj }
            : {}),
          tags: [],
        },
        `# ${defaultTitle}\n\n`
      );
    try {
      const res = await api.createKnowledgeNote({ path: notePath, content: initialContent });
      if (res?.note) {
        kn.notes.push(res.note);
        kn.noteCache.set(res.note.path, res.note);
      }
      kn.creatingNewNote = false;
      kn.newNoteTitleInput = '';
      kn.newNoteParentDir = '';
      kn.newNoteCustomPathOpen = false;
      kn.newNotePathInput = '';
      kn.viewMode = isSpecialKnowledgeFile(notePath) ? 'source' : 'live';
      showToast(`Created ${notePath}`, 'success');
      await openNote(notePath);
    } catch (err) {
      showToast(err?.message || `Failed to create ${notePath}`, 'error');
    }
  }

  async function cloneActiveToHumanNote() {
    const kn = getKn();
    if (!kn.activeNote) return;
    kn.pageMenuOpen = false;
    const destPath = buildCloneHumanNotePath(
      kn.activeNote.path,
      kn.notes.map((n) => n.path)
    );
    const { frontmatter, body } = parseNoteFrontmatterAndBody(kn.draftContent);
    const clonedFm = {
      ...frontmatter,
      status: 'draft',
      cloned_from: kn.activeNote.path,
    };
    const content = serializeNoteFrontmatterAndBody(clonedFm, body);
    await createHumanNote(destPath, content);
  }

  async function initVault() {
    const kn = getKn();
    if (kn.initializing) return;
    kn.initializing = true;
    kn.error = '';
    render();
    try {
      const res = await api.initKnowledgeVault({ seedStarterNotes: true });
      kn.initializing = false;
      showToast(
        `Vault initialized (${(res?.seededNotes || []).length} starter notes created)`,
        'success'
      );
      await refreshView();
    } catch (err) {
      kn.initializing = false;
      kn.error = err?.message || 'Vault initialization failed.';
      showToast(kn.error, 'error');
      render();
    }
  }

  function updateProperty(mutator) {
    const kn = getKn();
    if (!kn.activeNote || isReadOnlyKnowledgeZone(kn.activeNote.zone || kn.activeNote.path)) return;
    const { frontmatter, body } = parseNoteFrontmatterAndBody(kn.draftContent);
    mutator(frontmatter);
    kn.draftContent = serializeNoteFrontmatterAndBody(frontmatter, body);
    kn.dirty = kn.draftContent !== String(kn.activeNote.body ?? '');
    render();
  }

  function scrollToHeading(slug) {
    const container = getContainer?.();
    if (!container || !slug) return;
    const selector =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? `[data-heading-slug="${CSS.escape(slug)}"]`
        : `[data-heading-slug="${String(slug).replace(/"/g, '\\"')}"]`;
    const el = container.querySelector(selector);
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }

  async function linkUnlinkedMention(sourcePath, term) {
    const kn = getKn();
    if (!kn.activeNote || !sourcePath || !term) return;
    try {
      const res = await api.getKnowledgeNote(sourcePath);
      const srcNote = res?.note;
      if (!srcNote || isReadOnlyKnowledgeZone(srcNote.zone || srcNote.path)) return;
      const targetLink = kn.activeNote.path.replace(/\.md$/i, '');
      const updatedBody = linkFirstUnlinkedMentionInMarkdown(srcNote.body || '', term, targetLink);
      if (updatedBody === srcNote.body) return;
      await api.saveKnowledgeNote(
        srcNote.path,
        { content: updatedBody },
        { ifMatch: srcNote.rev_sha ? `"${srcNote.rev_sha}"` : '' }
      );
      showToast(`Linked mention in ${srcNote.path}`, 'success');
      await refreshView({ silent: true });
      await openNote(kn.activeNote.path, { silent: true });
    } catch (err) {
      showToast(err?.message || 'Failed to link mention', 'error');
    }
  }

  function runFtsSearch(query) {
    const kn = getKn();
    kn.searchQuery = query;
    if (searchDebounce) clearTimeout(searchDebounce);
    const trimmed = String(query || '').trim();
    if (!trimmed) {
      kn.searchResults = null;
      kn.searching = false;
      render();
      return;
    }
    searchDebounce = setTimeout(async () => {
      kn.searching = true;
      try {
        const res = await api.queryKnowledge({
          q: trimmed,
          project: getState().project === 'all' ? '' : getState().project,
          limit: 20,
        });
        if (kn.searchQuery.trim() !== trimmed) return;
        kn.searchResults = Array.isArray(res?.ranked) ? res.ranked : [];
      } catch {
        kn.searchResults = null;
      } finally {
        kn.searching = false;
        if (getState().view === 'knowledge') {
          render();
          const input = getContainer?.()?.querySelector('[data-kn-search-input]');
          if (input) {
            input.focus();
            input.setSelectionRange?.(input.value.length, input.value.length);
          }
        }
      }
    }, 220);
  }

  async function loadLocalGraph({ force = false, depth = undefined } = {}) {
    const kn = getKn();
    // Gate local graph queries strictly on inspectorOpen
    if (!kn.inspectorOpen || !kn.activeNote?.path) return;
    const seedId = `note:${normalizeKnowledgePath(kn.activeNote.path)}`;
    const nextDepth = Math.max(1, Math.min(3, Number(depth ?? kn.localGraphDepth) || 2));
    kn.localGraphDepth = nextDepth;
    if (
      !force &&
      kn.localGraph?.seedId === seedId &&
      kn.localGraph?.depth === nextDepth &&
      !kn.localGraph?.loading &&
      Array.isArray(kn.localGraph?.nodes) &&
      kn.localGraph.nodes.length > 0
    ) {
      return;
    }
    const seq = ++localGraphSeq;
    kn.localGraph = {
      seedId,
      depth: nextDepth,
      nodes: kn.localGraph?.seedId === seedId ? kn.localGraph.nodes || [] : [],
      edges: kn.localGraph?.seedId === seedId ? kn.localGraph.edges || [] : [],
      loading: true,
      error: '',
    };
    activeLocalGraph?.update?.({ loading: true, depth: nextDepth, seedId, error: '' });
    try {
      const res = await api.queryKnowledge({
        seedIds: seedId,
        maxDepth: nextDepth,
        maxNodes: 100,
        maxEdges: 300,
      });
      if (seq !== localGraphSeq) return;
      kn.localGraph = {
        seedId,
        depth: nextDepth,
        nodes: Array.isArray(res?.nodes) ? res.nodes : [],
        edges: Array.isArray(res?.edges) ? res.edges : [],
        loading: false,
        error: '',
      };
      if (activeLocalGraph) {
        activeLocalGraph.update({
          nodes: kn.localGraph.nodes,
          edges: kn.localGraph.edges,
          seedId,
          depth: nextDepth,
          loading: false,
          error: '',
        });
      } else if (getState().view === 'knowledge' && kn.inspectorOpen && kn.inspectorTab === 'graph') {
        render();
      }
    } catch (err) {
      if (seq !== localGraphSeq) return;
      kn.localGraph = {
        seedId,
        depth: nextDepth,
        nodes: [],
        edges: [],
        loading: false,
        error: err?.message || 'Failed to load local graph.',
      };
      activeLocalGraph?.update?.({ loading: false, error: kn.localGraph.error });
    }
  }

  async function loadGlobalGraph({ force = false } = {}) {
    const kn = getKn();
    if (!force && !kn.globalGraph?.loading && (kn.globalGraph?.nodes || []).length > 0) {
      return;
    }
    const seq = ++globalGraphSeq;
    kn.globalGraph = {
      nodes: kn.globalGraph?.nodes || [],
      edges: kn.globalGraph?.edges || [],
      loading: true,
      error: '',
    };
    activeGlobalGraph?.update?.({ loading: true, error: '' });
    try {
      const proj = getState().project;
      const res = await api.queryKnowledge({
        project: proj && proj !== 'all' && proj !== 'general' ? proj : '',
        maxDepth: 2,
        maxNodes: 200,
        maxEdges: 1000,
        limit: 100,
      });
      if (seq !== globalGraphSeq) return;
      kn.globalGraph = {
        nodes: Array.isArray(res?.nodes) ? res.nodes : [],
        edges: Array.isArray(res?.edges) ? res.edges : [],
        loading: false,
        error: '',
      };
      if (activeGlobalGraph) {
        activeGlobalGraph.update({
          nodes: kn.globalGraph.nodes,
          edges: kn.globalGraph.edges,
          loading: false,
          error: '',
        });
      } else if (getState().view === 'knowledge' && kn.centerMode === 'global-graph') {
        render();
      }
    } catch (err) {
      if (seq !== globalGraphSeq) return;
      kn.globalGraph = {
        nodes: [],
        edges: [],
        loading: false,
        error: err?.message || 'Failed to load global graph.',
      };
      activeGlobalGraph?.update?.({ loading: false, error: kn.globalGraph.error });
    }
  }

  function bindWorkbenchEvents(container) {
    const kn = getKn();

    // Mount interactive Global Graph Explorer when in global-graph center mode
    const globalGraphHost = container.querySelector('[data-knowledge-global-graph]');
    if (globalGraphHost && typeof mountGraph === 'function') {
      const gg = kn.globalGraph || { nodes: [], edges: [], loading: false, error: '' };
      activeGlobalGraph = mountGraph(globalGraphHost, {
        nodes: gg.nodes,
        edges: gg.edges,
        mode: 'global',
        loading: gg.loading,
        error: gg.error,
        title: 'Global Knowledge Graph',
        width: 840,
        height: 520,
        onOpenNote: (p) => openNote(p),
        onOpenItem: (id) => onOpenItem(id),
        onSelectTag: (tag) => {
          kn.centerMode = 'note';
          kn.tagFilter = String(tag || '').toLowerCase();
          render();
        },
        onSelectNode: (node) => {
          if (node?.path) {
            kn.centerMode = 'note';
            kn.searchQuery = node.path;
            runFtsSearch(node.path);
            render();
          }
        },
      });
    }

    // Mount interactive Local Graph Explorer strictly gated on kn.inspectorOpen
    if (kn.inspectorOpen && kn.activeNote?.path && typeof mountGraph === 'function') {
      const localGraphHost = container.querySelector('[data-knowledge-local-graph]');
      if (localGraphHost) {
        const seedId = `note:${normalizeKnowledgePath(kn.activeNote.path)}`;
        const lg = kn.localGraph || { nodes: [], edges: [], loading: false, error: '' };
        activeLocalGraph = mountGraph(localGraphHost, {
          nodes: lg.nodes,
          edges: lg.edges,
          mode: 'local',
          seedId,
          depth: kn.localGraphDepth || 2,
          loading: lg.loading,
          error: lg.error,
          title: 'Local Graph',
          compact: true,
          showGlobalToggle: true,
          width: 340,
          height: 300,
          onDepthChange: (nextDepth) => {
            loadLocalGraph({ force: true, depth: nextDepth });
          },
          onOpenNote: (p) => openNote(p),
          onOpenItem: (id) => onOpenItem(id),
          onSelectTag: (tag) => {
            kn.tagFilter = String(tag || '').toLowerCase();
            render();
          },
          onSelectNode: (node) => {
            if (node?.path) {
              kn.searchQuery = node.path;
              runFtsSearch(node.path);
              render();
            }
          },
          onOpenGlobal: () => {
            kn.centerMode = 'global-graph';
            render();
            loadGlobalGraph({ force: true });
          },
        });
      }
    }

    // Mount native .base viewer in reading mode
    const baseHost = container.querySelector('[data-knowledge-base-host]');
    if (baseHost && kn.activeNote) {
      activeSpecialViewer = mountObsidianBaseViewer(baseHost, {
        rawYaml: kn.draftContent,
        notes: kn.notes,
        onOpenNote: (p) => openNote(p),
        onOpenItem: (id) => onOpenItem(id),
      });
    }

    // Mount native .canvas JSON Canvas 1.0 viewer in reading mode
    const canvasHost = container.querySelector('[data-knowledge-canvas-host]');
    if (canvasHost && kn.activeNote) {
      const resolver = createSyncNoteResolver(kn.notes, kn.noteCache);
      activeSpecialViewer = mountJsonCanvasViewer(canvasHost, {
        rawJson: kn.draftContent,
        notes: kn.notes,
        renderMarkdown,
        obsidianCtx: {
          resolveEmbed: resolver.resolveEmbed,
          hasNote: resolver.hasNote,
          maxEmbedDepth: 2,
          currentPath: normalizeKnowledgePath(kn.activeNote.path),
          stripFrontmatter: true,
          readOnly: true,
        },
        onOpenNote: (p, heading) => openNote(p, { heading }),
        onOpenItem: (id) => onOpenItem(id),
        onOpenWikilink: (target, heading) => handleOpenWikilink(target, heading),
      });
    }

    // Bind Obsidian markdown interactions on reading view
    const readingEl = container.querySelector('[data-knowledge-reading-view]');
    if (readingEl) {
      bindMarkdownEvents(readingEl, {
        onOpenItem: (itemId) => onOpenItem(itemId),
        onOpenWikilink: (target, heading) => handleOpenWikilink(target, heading),
        onClickTag: (tag) => {
          const clean = String(tag || '').toLowerCase();
          kn.tagFilter = kn.tagFilter === clean ? '' : clean;
          render();
        },
        onToggleTask: (taskIndex, checked) => {
          if (!kn.activeNote || isReadOnlyKnowledgeZone(kn.activeNote.zone || kn.activeNote.path)) return;
          kn.draftContent = toggleMarkdownTaskCheckbox(kn.draftContent, taskIndex, checked);
          kn.dirty = kn.draftContent !== String(kn.activeNote.body ?? '');
          render();
        },
        onCopy: (ok) => showToast(ok ? 'Copied' : 'Copy failed', ok ? 'info' : 'error'),
      });
    }

    const searchInput = container.querySelector('[data-kn-search-input]');
    searchInput?.addEventListener('input', (e) => runFtsSearch(e.target.value));

    const agentViewsDetails = container.querySelector('[data-kn-agent-views]');
    agentViewsDetails?.addEventListener('toggle', () => {
      kn.agentViewsOpen = Boolean(agentViewsDetails.open);
    });

    const sourceEditor = container.querySelector('[data-kn-source-editor]');
    sourceEditor?.addEventListener('input', (e) => {
      kn.draftContent = e.target.value;
      const nextDirty = kn.draftContent !== String(kn.activeNote?.body ?? '');
      if (nextDirty !== kn.dirty) {
        kn.dirty = nextDirty;
        syncToolbarDirtyState(container);
      }
    });
    sourceEditor?.addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && String(e.key || '').toLowerCase() === 's') {
        e.preventDefault();
        saveActiveNote();
      }
    });

    // Mount self-hosted CodeMirror 6 Live Preview / Source editor (with automatic textarea fallback)
    const editorHost = container.querySelector('[data-knowledge-editor-host]');
    if (
      editorHost &&
      kn.activeNote &&
      (kn.viewMode === 'live' || kn.viewMode === 'source') &&
      typeof mountEditor === 'function'
    ) {
      const notePath = normalizeKnowledgePath(kn.activeNote.path);
      const isReadOnly = isReadOnlyKnowledgeZone(kn.activeNote.zone || notePath);
      const isSpecialFile = isSpecialKnowledgeFile(notePath);
      const resolver = createSyncNoteResolver(kn.notes, kn.noteCache);
      const mountSeq = ++editorMountSeq;

      Promise.resolve()
        .then(() =>
          mountEditor(editorHost, {
            value: kn.draftContent,
            mode: kn.viewMode,
            readOnly: isReadOnly,
            isMarkdown: !isSpecialFile,
            api,
            getContext: () => ({
              notes: kn.notes,
              items: getState().items || [],
              project: getState().project || 'all',
            }),
            hasNote: resolver.hasNote,
            onChange: (nextVal) => {
              kn.draftContent = nextVal;
              const nextDirty = kn.draftContent !== String(kn.activeNote?.body ?? '');
              if (nextDirty !== kn.dirty) {
                kn.dirty = nextDirty;
                syncToolbarDirtyState(container);
              }
            },
            onSave: () => {
              saveActiveNote();
            },
            onOpenWikilink: (target, heading) => {
              handleOpenWikilink(target, heading);
            },
            onFallback: () => {
              kn.editorFallback = true;
            },
            isCancelled: () =>
              mountSeq !== editorMountSeq ||
              (typeof editorHost.isConnected === 'boolean' && !editorHost.isConnected),
          })
        )
        .then((instance) => {
          if (!instance) return;
          if (
            mountSeq !== editorMountSeq ||
            (typeof editorHost.isConnected === 'boolean' && !editorHost.isConnected)
          ) {
            try {
              instance.destroy?.();
            } catch {
              // Ignore stale mount cleanup error
            }
            return;
          }
          activeEditor = instance;
          activeEditorPath = notePath;
          if (typeof instance.getValue === 'function' && instance.getValue() !== kn.draftContent) {
            instance.setValue?.(kn.draftContent);
          }
          if (instance.backend === 'codemirror') {
            kn.editorFallback = false;
          }
          if (pendingEditorScrollLine > 0) {
            const lineNo = pendingEditorScrollLine;
            pendingEditorScrollLine = 0;
            instance.scrollToLine?.(lineNo);
          }
        })
        .catch(() => {
          kn.editorFallback = true;
        });
    }

    // Properties scalar selects
    container.querySelectorAll('[data-kn-prop-scalar]').forEach((sel) => {
      sel.addEventListener('change', (e) => {
        const key = sel.dataset.knPropScalar;
        const val = e.target.value;
        updateProperty((fm) => {
          if (val) fm[key] = val;
          else delete fm[key];
        });
      });
    });

    // Properties chip add inputs
    container.querySelectorAll('[data-kn-prop-add]').forEach((inp) => {
      const commit = () => {
        const key = inp.dataset.knPropAdd;
        const raw = String(inp.value || '').trim();
        if (!raw) return;
        const additions = raw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        inp.value = '';
        updateProperty((fm) => {
          const cur = normalizeFrontmatterArray(fm[key]);
          for (const a of additions) {
            const clean = key === 'tags' ? a.replace(/^#/, '') : a;
            if (clean && !cur.includes(clean)) cur.push(clean);
          }
          fm[key] = cur;
        });
      };
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ',') {
          e.preventDefault();
          commit();
        }
      });
      inp.addEventListener('blur', commit);
    });

    // Title-first "+ New Page" form & live path preview
    const newNoteForm = container.querySelector('[data-kn-new-note-form]');
    if (newNoteForm) {
      const titleInput = newNoteForm.querySelector('[data-kn-new-page-title]');
      const customPathInput = newNoteForm.querySelector('[data-kn-new-note-path]');
      const customDisclosure = newNoteForm.querySelector('.kn-custom-path-disclosure');

      titleInput?.addEventListener('input', (e) => {
        kn.newNoteTitleInput = e.target.value;
        syncNewPagePreviewDom(container);
      });
      customPathInput?.addEventListener('input', (e) => {
        kn.newNotePathInput = e.target.value;
        syncNewPagePreviewDom(container);
      });
      customDisclosure?.addEventListener('toggle', () => {
        kn.newNoteCustomPathOpen = Boolean(customDisclosure.open);
      });

      newNoteForm.addEventListener('submit', (e) => {
        e.preventDefault();
        const titleVal = String(titleInput?.value ?? kn.newNoteTitleInput ?? '').trim();
        const customVal = String(customPathInput?.value ?? kn.newNotePathInput ?? '').trim();
        if (!titleVal && !customVal) {
          showToast('Enter a page title or custom path.', 'error');
          titleInput?.focus?.();
          return;
        }
        const resolved = resolveNewPagePath({
          title: titleVal,
          zone: kn.newNoteZone || 'project',
          parentDir: kn.newNoteParentDir || '',
          activeProject: getState().project || 'all',
          existingPaths: (kn.notes || []).map((n) => n.path),
          customPath: customVal,
        });
        if (!resolved.ok) {
          showToast(resolved.error || 'Invalid page path.', 'error');
          return;
        }
        createHumanNote(resolved.path, '', { title: resolved.title });
      });
    }

    // Delegated click & keyboard handler on workbench
    const root = container.querySelector('[data-knowledge-workbench]');
    root?.addEventListener('mousedown', (e) => {
      if (e.target?.closest?.('[data-kn-format-cmd]')) {
        e.preventDefault();
      }
    });

    root?.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !e.defaultPrevented) {
        const insideInspector = Boolean(e.target?.closest?.('.kn-right-inspector'));
        if (handleEscape({ overlayOnly: !insideInspector })) {
          e.preventDefault();
          e.stopPropagation?.();
        }
      }
    });

    root?.addEventListener('click', async (e) => {
      const target = e.target;

      // Close page menu on outside click or Obsidian URI click
      if (kn.pageMenuOpen && (!target.closest?.('.kn-page-menu-wrap') || target.closest?.('.kn-obsidian-link'))) {
        syncPageMenuDom(container, false);
      }

      const formatBtnEl = target.closest('[data-kn-format-cmd]');
      if (formatBtnEl) {
        applyFormat(formatBtnEl.dataset.knFormatCmd);
        return;
      }

      const openItemEl = target.closest('[data-open-item]');
      if (openItemEl) {
        onOpenItem(openItemEl.dataset.openItem);
        return;
      }

      const newChildEl = target.closest('[data-kn-new-child-parent]');
      if (newChildEl) {
        e.stopPropagation?.();
        kn.creatingNewNote = true;
        kn.newNoteParentDir = String(newChildEl.dataset.knNewChildParent || '').trim();
        kn.newNoteTitleInput = '';
        kn.newNotePathInput = '';
        kn.newNoteCustomPathOpen = false;
        render();
        container.querySelector('[data-kn-new-page-title]')?.focus?.();
        return;
      }

      const newPageZoneEl = target.closest('[data-kn-new-page-zone]');
      if (newPageZoneEl) {
        const z = String(newPageZoneEl.dataset.knNewPageZone || 'project');
        kn.newNoteZone = z === 'daily' || z === 'shared' ? z : 'project';
        render();
        container.querySelector('[data-kn-new-page-title]')?.focus?.();
        return;
      }

      const toggleFolderEl = target.closest('[data-kn-toggle-folder]');
      if (toggleFolderEl) {
        const key = String(toggleFolderEl.dataset.knToggleFolder || '');
        if (key) {
          if (kn.collapsedFolders.has(key)) kn.collapsedFolders.delete(key);
          else kn.collapsedFolders.add(key);
          render();
        }
        return;
      }

      const openNoteEl = target.closest('[data-kn-open-note]');
      if (openNoteEl) {
        openNote(openNoteEl.dataset.knOpenNote);
        return;
      }

      const toggleZoneEl = target.closest('[data-kn-toggle-zone]');
      if (toggleZoneEl) {
        const z = toggleZoneEl.dataset.knToggleZone;
        if (kn.collapsedZones.has(z)) kn.collapsedZones.delete(z);
        else kn.collapsedZones.add(z);
        render();
        return;
      }

      const filterTagEl = target.closest('[data-kn-filter-tag]');
      if (filterTagEl) {
        const t = filterTagEl.dataset.knFilterTag;
        kn.tagFilter = kn.tagFilter === t ? '' : t;
        render();
        return;
      }

      const viewModeEl = target.closest('[data-kn-view-mode]');
      if (viewModeEl) {
        const requested = String(viewModeEl.dataset.knViewMode || 'reading');
        let nextMode =
          requested === 'live' || requested === 'source' ? requested : 'reading';
        const notePath = normalizeKnowledgePath(kn.activeNote?.path || '');
        if (isSpecialKnowledgeFile(notePath) && nextMode === 'live') {
          nextMode = 'source';
        }
        const prevMode = kn.viewMode;
        kn.pageMenuOpen = false;
        kn.viewMode = nextMode;
        // Live Preview <-> Source toggle reconfigures active CM6 in-place (preserves cursor & undo history)
        if (
          activeEditor &&
          activeEditorPath === kn.selectedPath &&
          (prevMode === 'live' || prevMode === 'source') &&
          (nextMode === 'live' || nextMode === 'source') &&
          typeof activeEditor.setMode === 'function'
        ) {
          activeEditor.setMode(nextMode);
          if (nextMode === 'source') {
            viewModeEl.dataset.knViewMode = 'live';
            viewModeEl.textContent = 'Live Preview';
          } else {
            viewModeEl.dataset.knViewMode = 'source';
            viewModeEl.textContent = 'Source Mode';
          }
          syncPageMenuDom(container, false);
          const host = container.querySelector('[data-knowledge-editor-host]');
          if (host?.dataset) host.dataset.editorMode = nextMode;
          return;
        }
        render();
        return;
      }

      const inspTabEl = target.closest('[data-kn-inspector-tab]');
      if (inspTabEl) {
        const nextTab = String(inspTabEl.dataset.knInspectorTab || 'backlinks');
        kn.inspectorTab =
          nextTab === 'outline' ? 'outline' : nextTab === 'graph' ? 'graph' : 'backlinks';
        render();
        if (kn.inspectorOpen && kn.inspectorTab === 'graph') {
          loadLocalGraph();
        }
        return;
      }

      const outlineEl = target.closest('[data-kn-outline-slug]');
      if (outlineEl) {
        const shouldCloseOverlay = Boolean(kn.inspectorOpen && isOverlayInspectorViewport());
        if (kn.viewMode === 'live' || kn.viewMode === 'source') {
          const lineNo = Number(outlineEl.dataset.knOutlineLine);
          if (Number.isFinite(lineNo) && lineNo > 0) {
            if (shouldCloseOverlay) {
              kn.inspectorOpen = false;
              pendingEditorScrollLine = lineNo;
              render();
            } else {
              activeEditor?.scrollToLine?.(lineNo);
            }
            return;
          }
        }
        if (kn.viewMode !== 'reading' || shouldCloseOverlay) {
          if (kn.viewMode !== 'reading') kn.viewMode = 'reading';
          if (shouldCloseOverlay) kn.inspectorOpen = false;
          render();
        }
        scrollToHeading(outlineEl.dataset.knOutlineSlug);
        return;
      }

      const propRemoveEl = target.closest('[data-kn-prop-remove]');
      if (propRemoveEl) {
        const key = propRemoveEl.dataset.knPropRemove;
        const val = propRemoveEl.dataset.knPropValue;
        updateProperty((fm) => {
          const cur = normalizeFrontmatterArray(fm[key]).filter((v) => v !== val);
          if (cur.length > 0) fm[key] = cur;
          else delete fm[key];
        });
        return;
      }

      const linkMentionEl = target.closest('[data-kn-link-mention]');
      if (linkMentionEl) {
        linkUnlinkedMention(linkMentionEl.dataset.knLinkMention, linkMentionEl.dataset.knMentionTerm);
        return;
      }

      const actionEl = target.closest('[data-kn-action]');
      if (!actionEl) return;
      const action = actionEl.dataset.knAction;

      if (action === 'init-vault') {
        initVault();
      } else if (action === 'daily-note') {
        openOrCreateDailyNote();
      } else if (action === 'new-note') {
        const proj = getState().project;
        kn.creatingNewNote = true;
        kn.newNoteParentDir = '';
        kn.newNoteZone = proj && proj !== 'all' && proj !== 'general' ? 'project' : 'shared';
        kn.newNoteTitleInput = '';
        kn.newNotePathInput = '';
        kn.newNoteCustomPathOpen = false;
        render();
        container.querySelector('[data-kn-new-page-title]')?.focus?.();
      } else if (action === 'clear-new-page-parent') {
        kn.newNoteParentDir = '';
        render();
        container.querySelector('[data-kn-new-page-title]')?.focus?.();
      } else if (action === 'cancel-new-note') {
        kn.creatingNewNote = false;
        kn.newNoteTitleInput = '';
        kn.newNoteParentDir = '';
        kn.newNotePathInput = '';
        kn.newNoteCustomPathOpen = false;
        render();
      } else if (action === 'toggle-stale') {
        kn.staleOnly = !kn.staleOnly;
        render();
      } else if (action === 'toggle-global-graph') {
        kn.centerMode = kn.centerMode === 'global-graph' ? 'note' : 'global-graph';
        kn.pageMenuOpen = false;
        kn.mobilePagesOpen = false;
        render();
        if (kn.centerMode === 'global-graph') {
          loadGlobalGraph({ force: true });
        }
      } else if (action === 'close-global-graph') {
        kn.centerMode = 'note';
        render();
      } else if (action === 'refresh-global-graph') {
        loadGlobalGraph({ force: true });
      } else if (action === 'toggle-mobile-pages') {
        kn.mobilePagesOpen = !kn.mobilePagesOpen;
        if (kn.mobilePagesOpen) {
          kn.inspectorOpen = false;
          kn.pageMenuOpen = false;
        }
        render();
      } else if (action === 'close-mobile-pages') {
        kn.mobilePagesOpen = false;
        render();
      } else if (action === 'close-inspector') {
        kn.inspectorOpen = false;
        render();
      } else if (action === 'dismiss-mobile-drawers') {
        kn.mobilePagesOpen = false;
        kn.inspectorOpen = false;
        kn.pageMenuOpen = false;
        render();
      } else if (action === 'toggle-inspector') {
        kn.inspectorOpen = !kn.inspectorOpen;
        kn.pageMenuOpen = false;
        if (kn.inspectorOpen) kn.mobilePagesOpen = false;
        render();
        if (kn.inspectorOpen && kn.inspectorTab === 'graph') {
          loadLocalGraph();
        }
      } else if (action === 'toggle-page-menu') {
        e.stopPropagation?.();
        syncPageMenuDom(container, !kn.pageMenuOpen);
      } else if (action === 'enter-edit') {
        enterEditMode();
      } else if (action === 'done-editing') {
        await finishEditing();
      } else if (action === 'copy-path') {
        syncPageMenuDom(container, false);
        const notePath = normalizeKnowledgePath(kn.activeNote?.path || '');
        if (!notePath) return;
        const clip = clipboard || (typeof navigator !== 'undefined' ? navigator.clipboard : null);
        if (clip && typeof clip.writeText === 'function') {
          await clip.writeText(notePath).catch(() => {});
          showToast(`Copied path: ${notePath}`, 'info');
        }
      } else if (action === 'clear-tag') {
        kn.tagFilter = '';
        render();
      } else if (action === 'clear-search') {
        kn.searchQuery = '';
        kn.searchResults = null;
        render();
      } else if (action === 'refresh') {
        refreshView();
      } else if (action === 'toggle-properties') {
        kn.propertiesCollapsed = !kn.propertiesCollapsed;
        render();
      } else if (action === 'save-note') {
        await saveActiveNote();
      } else if (action === 'delete-note') {
        await deleteActiveNote();
      } else if (action === 'clone-human') {
        await cloneActiveToHumanNote();
      } else if (action === 'open-switcher') {
        openQuickSwitcher();
      } else if (action === 'conflict-reload') {
        kn.conflict412 = null;
        kn.dirty = false;
        if (kn.selectedPath) openNote(kn.selectedPath);
      } else if (action === 'conflict-overwrite') {
        const latestSha = kn.conflict412?.currentRevSha || '';
        await saveActiveNote({ overwriteRevSha: latestSha });
      } else if (action === 'conflict-copy') {
        const clip = clipboard || (typeof navigator !== 'undefined' ? navigator.clipboard : null);
        if (clip && typeof clip.writeText === 'function') {
          await clip.writeText(kn.draftContent).catch(() => {});
          showToast('Local draft copied to clipboard', 'info');
        }
      }
    });

    // Empty-state init button outside workbench wrapper
    container.querySelector('[data-kn-action="init-vault"]')?.addEventListener('click', () => {
      if (!container.querySelector('[data-knowledge-workbench]')) {
        initVault();
      }
    });
  }

  // ---- Cmd/Ctrl+O Quick Switcher ----

  function getSwitcherCandidates() {
    const appState = getState();
    const kn = getKn();
    return buildQuickSwitcherCandidates({
      query: kn.switcherQuery,
      notes: kn.notes,
      items: appState.items || [],
      codeNodes: kn.switcherCodeNodes,
      activeProject: appState.project || 'all',
    });
  }

  function renderQuickSwitcher() {
    const { listEl } = getSwitcherRefs();
    if (!listEl) return;
    const kn = getKn();
    const candidates = getSwitcherCandidates();
    if (kn.switcherIndex >= candidates.length) kn.switcherIndex = 0;
    listEl.innerHTML = renderQuickSwitcherListHtml(candidates, kn.switcherIndex);
  }

  function selectQuickSwitcherCandidate(candidate) {
    closeQuickSwitcher();
    if (!candidate) return;
    if (candidate.kind === 'note') {
      openNote(candidate.id, { switchView: true });
    } else if (candidate.kind === 'item') {
      onOpenItem(candidate.id);
    } else if (candidate.kind === 'code') {
      onSwitchToKnowledge();
      const kn = getKn();
      kn.searchQuery = candidate.id;
      runFtsSearch(candidate.id);
      render();
    }
  }

  function bindQuickSwitcherOnce() {
    if (switcherBound) return;
    const { modalEl, inputEl, listEl } = getSwitcherRefs();
    if (!modalEl || !inputEl || !listEl) return;
    switcherBound = true;

    modalEl.addEventListener('click', (e) => {
      if (e.target === modalEl) closeQuickSwitcher();
    });

    inputEl.addEventListener('input', (e) => {
      const kn = getKn();
      kn.switcherQuery = e.target.value;
      kn.switcherIndex = 0;
      renderQuickSwitcher();

      if (switcherDebounce) clearTimeout(switcherDebounce);
      const q = String(kn.switcherQuery || '').trim();
      switcherDebounce = setTimeout(async () => {
        try {
          const res = await api.autocompleteKnowledge({
            type: 'code',
            q,
            project: getState().project === 'all' ? '' : getState().project,
            limit: 15,
          });
          kn.switcherCodeNodes = Array.isArray(res?.suggestions) ? res.suggestions : [];
          if (kn.switcherOpen) renderQuickSwitcher();
        } catch {
          // Ignore autocomplete errors
        }
      }, 160);
    });

    inputEl.addEventListener('keydown', (e) => {
      const kn = getKn();
      const candidates = getSwitcherCandidates();
      if (e.key === 'Escape') {
        e.preventDefault();
        closeQuickSwitcher();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (candidates.length > 0) {
          kn.switcherIndex = (kn.switcherIndex + 1) % candidates.length;
          renderQuickSwitcher();
        }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (candidates.length > 0) {
          kn.switcherIndex = (kn.switcherIndex - 1 + candidates.length) % candidates.length;
          renderQuickSwitcher();
        }
      } else if (e.key === 'Enter') {
        e.preventDefault();
        if (candidates[kn.switcherIndex]) {
          selectQuickSwitcherCandidate(candidates[kn.switcherIndex]);
        }
      }
    });

    listEl.addEventListener('click', (e) => {
      const row = e.target.closest('[data-kn-switch-index]');
      if (!row) return;
      const idx = Number(row.dataset.knSwitchIndex);
      const candidates = getSwitcherCandidates();
      if (Number.isInteger(idx) && candidates[idx]) {
        selectQuickSwitcherCandidate(candidates[idx]);
      }
    });
  }

  function openQuickSwitcher() {
    bindQuickSwitcherOnce();
    const { modalEl, inputEl } = getSwitcherRefs();
    if (!modalEl || !inputEl) return;
    const kn = getKn();
    const closeOverlayInspector = Boolean(kn.inspectorOpen && isOverlayInspectorViewport());
    if (kn.mobilePagesOpen || closeOverlayInspector) {
      kn.mobilePagesOpen = false;
      if (closeOverlayInspector) kn.inspectorOpen = false;
      render();
    }
    kn.switcherOpen = true;
    kn.switcherQuery = '';
    kn.switcherIndex = 0;
    inputEl.value = '';
    modalEl.classList.remove('hidden');
    modalEl.setAttribute('aria-hidden', 'false');
    if (kn.notes.length === 0 && !kn.loading) {
      refreshView({ silent: true }).then(() => {
        if (kn.switcherOpen) renderQuickSwitcher();
      });
    }
    renderQuickSwitcher();
    requestAnimationFrame(() => inputEl.focus());
  }

  function closeQuickSwitcher() {
    const { modalEl } = getSwitcherRefs();
    const kn = getKn();
    kn.switcherOpen = false;
    if (modalEl) {
      modalEl.classList.add('hidden');
      modalEl.setAttribute('aria-hidden', 'true');
    }
  }

  function handleKnowledgeUpdated() {
    if (getState().view === 'knowledge') {
      refreshView({ silent: true }).catch(() => {});
    }
  }

  return {
    render,
    refreshView,
    openNote,
    saveActiveNote,
    enterEditMode,
    finishEditing,
    applyFormat,
    handleEscape,
    openOrCreateDailyNote,
    openQuickSwitcher,
    closeQuickSwitcher,
    handleKnowledgeUpdated,
    destroyEditor: destroyActiveEditor,
    getActiveEditor: () => activeEditor,
  };
}

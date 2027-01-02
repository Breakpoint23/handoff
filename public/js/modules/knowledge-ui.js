/**
 * Obsidian-Style 3-Pane Knowledge Workbench UI & Controller (FEAT-118)
 *
 * - Pure ESM, zero DOM dependencies in all view-model & HTML helpers for direct unit testing
 * - Strictly CSP-compliant (zero inline on* handlers, strict escaping)
 * - Left Rail: 4-zone + _handoff/ folder tree, FTS search, Stale-doc filter, Tag Explorer, .base/.canvas list
 * - Center Pane: Structured YAML Properties chip editor, Reading/Source toggle (CM6 slot ready for Ticket 5/6),
 *   strictly encoded obsidian://open URI, If-Match/412 conflict banner, read-only _agent/_handoff banners with
 *   "Clone to Human Note", and 1-click "Initialize Unified Vault Layout" empty state
 * - Right Inspector: Tabbed Backlinks & Unlinked Mentions + Document Outline (TOC)
 * - Quick Capture: Cmd/Ctrl+O Quick Switcher (notes + tickets + code) and 1-click + Daily Note
 */

import {
  escapeHtml,
  renderMarkdown,
  bindMarkdownEvents,
  slugifyHeading,
} from '../markdown-preview.js';
import { renderIcon } from './icons.js';
import { mountObsidianEditor, loadCodeMirror } from './obsidian-editor.js';
import { mountGraphExplorer, renderGraphExplorerHtml } from './graph-explorer.js';
import {
  mountObsidianBaseViewer,
  mountJsonCanvasViewer,
  parseObsidianBaseYaml,
  parseJsonCanvas,
  renderObsidianBaseViewerHtml,
  renderJsonCanvasViewerHtml,
} from './obsidian-views.js';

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

const ZONE_META = Object.freeze([
  { id: 'daily', prefix: '_daily/', label: '_daily/', title: 'Daily Notes', readOnly: false },
  { id: 'shared', prefix: '_shared/', label: '_shared/', title: 'Shared Knowledge', readOnly: false },
  { id: 'project', prefix: 'projects/', label: 'projects/', title: 'Project Notes', readOnly: false },
  { id: 'agent', prefix: '_agent/', label: '_agent/', title: 'Agent Wiki (Read-Only)', readOnly: true },
  { id: 'handoff', prefix: '_handoff/', label: '_handoff/', title: 'Handoff Projections (Read-Only)', readOnly: true },
  { id: 'other', prefix: '', label: 'other', title: 'Root & Other Notes', readOnly: false },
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
    inspectorTab: 'backlinks', // 'backlinks' | 'outline' | 'graph'
    localGraphDepth: 2,
    localGraph: { seedId: '', depth: 2, nodes: [], edges: [], loading: false, error: '' },
    globalGraph: { nodes: [], edges: [], loading: false, error: '' },
    propertiesCollapsed: false,
    collapsedZones: new Set(),
    searchQuery: '',
    searchResults: null, // null when inactive, or array from /api/knowledge/query
    searching: false,
    tagFilter: '',
    staleOnly: false,
    conflict412: null, // { notePath, expectedRevSha, currentRevSha, message }
    creatingNewNote: false,
    newNotePathInput: '',
    switcherOpen: false,
    switcherQuery: '',
    switcherIndex: 0,
    switcherCodeNodes: [],
    seq: 0,
  };
}

function normalizeKnowledgePath(rawPath) {
  return String(rawPath ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

function inferZoneFromPath(rawPath) {
  const clean = normalizeKnowledgePath(rawPath);
  if (!clean) return 'other';
  const root = clean.split('/')[0].toLowerCase();
  if (root === '_daily') return 'daily';
  if (root === '_shared') return 'shared';
  if (root === 'projects') return 'project';
  if (root === '_agent') return 'agent';
  if (root === '_handoff') return 'handoff';
  return 'other';
}

export function isReadOnlyKnowledgeZone(zoneOrPath) {
  const raw = String(zoneOrPath || '').trim();
  if (!raw) return false;
  const lower = raw.toLowerCase();
  if (lower === 'agent' || lower === 'handoff') return true;
  const inferred = inferZoneFromPath(raw);
  return inferred === 'agent' || inferred === 'handoff';
}

/**
 * Strictly URI-encoded Obsidian deep link (`obsidian://open?vault=...&file=...`).
 * Prevents URI injection with spaces, `#`, `&`, `?`, quotes, and Unicode.
 */
export function buildObsidianUri({ vaultName = '', notePath = '' } = {}) {
  const cleanPath = normalizeKnowledgePath(notePath);
  if (!cleanPath) return '';
  const params = [];
  const cleanVault = String(vaultName || '').trim();
  if (cleanVault) {
    params.push(`vault=${encodeURIComponent(cleanVault)}`);
  }
  params.push(`file=${encodeURIComponent(cleanPath)}`);
  return `obsidian://open?${params.join('&')}`;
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

export function getDailyNotePath(date = new Date()) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const yyyy = String(d.getFullYear());
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `_daily/${yyyy}-${mm}-${dd}.md`;
}

export function buildDailyNoteTemplate(dateStr) {
  const cleanDate = String(dateStr || '').trim() || getDailyNotePath().replace(/^_daily\/|\.md$/g, '');
  return [
    '---',
    'type: daily',
    'status: active',
    `date: "${cleanDate}"`,
    'tags: [daily]',
    '---',
    `# ${cleanDate}`,
    '',
    '## Focus',
    '- [ ] ',
    '',
    '## Notes',
    '',
  ].join('\n');
}

export function buildCloneHumanNotePath(sourcePath, existingPaths = []) {
  const clean = normalizeKnowledgePath(sourcePath);
  const existingSet = new Set(
    (Array.isArray(existingPaths) ? existingPaths : []).map((p) => normalizeKnowledgePath(p).toLowerCase())
  );
  const parts = clean.split('/').filter(Boolean);
  let candidate = '';
  if ((parts[0] === '_agent' || parts[0] === '_handoff') && parts.length >= 3) {
    candidate = `projects/${parts.slice(1).join('/')}`;
  } else if ((parts[0] === '_agent' || parts[0] === '_handoff') && parts.length === 2) {
    candidate = `_shared/${parts[1]}`;
  } else {
    candidate = `_shared/${parts[parts.length - 1] || 'cloned-note.md'}`;
  }
  if (!/\.[a-z0-9]+$/i.test(candidate)) {
    candidate = `${candidate}.md`;
  }
  if (!existingSet.has(candidate.toLowerCase())) return candidate;

  const dotIdx = candidate.lastIndexOf('.');
  const base = dotIdx > 0 ? candidate.slice(0, dotIdx) : candidate;
  const ext = dotIdx > 0 ? candidate.slice(dotIdx) : '.md';
  for (let i = 1; i <= 50; i += 1) {
    const suffixed = i === 1 ? `${base}-copy${ext}` : `${base}-copy-${i}${ext}`;
    if (!existingSet.has(suffixed.toLowerCase())) return suffixed;
  }
  return `${base}-${Date.now()}${ext}`;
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

export function isNoteStale(note, syncState = null) {
  if (!note || typeof note !== 'object') return { stale: false, reason: '' };
  const fm = note.frontmatter && typeof note.frontmatter === 'object' ? note.frontmatter : {};
  const fmStatus = String(fm.status || '').trim().toLowerCase();
  if (fmStatus === 'stale' || fmStatus === 'deprecated') {
    return { stale: true, reason: `status: ${fmStatus}` };
  }
  const verifiedCommit = String(
    note.last_verified_commit || fm.last_verified_commit || ''
  ).trim();
  const project = String(note.project || fm.project || '').trim();
  const repoShas =
    syncState?.repo_head_shas && typeof syncState.repo_head_shas === 'object'
      ? syncState.repo_head_shas
      : {};
  const headSha = project && typeof repoShas[project] === 'string' ? repoShas[project].trim() : '';
  if (verifiedCommit && headSha && !headSha.startsWith(verifiedCommit) && !verifiedCommit.startsWith(headSha)) {
    return {
      stale: true,
      reason: `verified at ${verifiedCommit.slice(0, 7)} (HEAD ${headSha.slice(0, 7)})`,
    };
  }
  return { stale: false, reason: '' };
}

function extractNoteTags(note) {
  const tags = new Set();
  const fmTags = normalizeFrontmatterArray(note?.frontmatter?.tags);
  for (const t of fmTags) {
    const clean = t.replace(/^#/, '').trim().toLowerCase();
    if (clean) tags.add(clean);
  }
  const body = String(note?.body || '');
  if (body) {
    const re = /(?:^|[\s([{\-,;:])#([A-Za-z][A-Za-z0-9/_-]*)/g;
    let m;
    while ((m = re.exec(body)) !== null) {
      const candidate = m[1].toLowerCase();
      if (!/^[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(candidate)) {
        tags.add(candidate);
      }
    }
  }
  return tags;
}

export function buildVaultTreeModel(
  notes = [],
  { activeProject = 'all', tagFilter = '', staleOnly = false, syncState = null, searchQuery = '' } = {}
) {
  const scope = String(activeProject || 'all').trim();
  const normTag = String(tagFilter || '').trim().replace(/^#/, '').toLowerCase();
  const q = String(searchQuery || '').trim().toLowerCase();

  const tagCounts = new Map();
  const specialFiles = [];
  const zoneMap = new Map(ZONE_META.map((z) => [z.id, { ...z, notes: [] }]));

  let staleCount = 0;
  let scopedTotal = 0;
  let visibleCount = 0;

  for (const note of Array.isArray(notes) ? notes : []) {
    if (!note || !note.path) continue;
    const notePath = normalizeKnowledgePath(note.path);
    const zone = note.zone || inferZoneFromPath(notePath);
    const noteProj = String(note.project || note.frontmatter?.project || '').trim();

    // When a specific project is selected, show shared/daily notes + that project's notes
    if (scope && scope !== 'all' && scope !== 'general') {
      if (zone !== 'daily' && zone !== 'shared' && noteProj && noteProj !== scope) {
        continue;
      }
    }

    scopedTotal += 1;
    const staleInfo = isNoteStale(note, syncState);
    if (staleInfo.stale) staleCount += 1;

    const noteTags = extractNoteTags(note);
    for (const t of noteTags) {
      tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
    }

    const lowerPath = notePath.toLowerCase();
    if (lowerPath.endsWith('.base') || lowerPath.endsWith('.canvas')) {
      specialFiles.push({
        path: notePath,
        name: notePath.split('/').pop() || notePath,
        ext: lowerPath.endsWith('.base') ? 'base' : 'canvas',
        zone,
        project: noteProj,
      });
    }

    if (staleOnly && !staleInfo.stale) continue;
    if (normTag && !noteTags.has(normTag)) continue;
    if (q) {
      const hay = `${notePath} ${note.title || ''} ${Array.from(noteTags).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    visibleCount += 1;
    const bucket = zoneMap.get(zone) || zoneMap.get('other');
    const relPath =
      bucket.prefix && notePath.startsWith(bucket.prefix)
        ? notePath.slice(bucket.prefix.length)
        : notePath;
    bucket.notes.push({
      ...note,
      path: notePath,
      zone,
      relPath,
      stale: staleInfo.stale,
      staleReason: staleInfo.reason,
      tags: Array.from(noteTags),
    });
  }

  for (const bucket of zoneMap.values()) {
    bucket.notes.sort((a, b) => a.path.localeCompare(b.path));
  }

  const zones = ZONE_META.map((z) => zoneMap.get(z.id)).filter(
    (z) => z.id !== 'other' || z.notes.length > 0
  );

  const tags = Array.from(tagCounts.entries())
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));

  specialFiles.sort((a, b) => a.path.localeCompare(b.path));

  return {
    zones,
    tags,
    specialFiles,
    staleCount,
    totalCount: scopedTotal,
    visibleCount,
  };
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

function fuzzyScore(text, query) {
  const hay = String(text || '').toLowerCase();
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return 1;
  if (hay === needle) return 100;
  if (hay.startsWith(needle)) return 80;
  const idx = hay.indexOf(needle);
  if (idx >= 0) return 60 - Math.min(idx, 30);

  // Subsequence fuzzy match
  let ni = 0;
  let gaps = 0;
  for (let hi = 0; hi < hay.length && ni < needle.length; hi += 1) {
    if (hay[hi] === needle[ni]) {
      ni += 1;
    } else if (ni > 0) {
      gaps += 1;
    }
  }
  if (ni === needle.length) {
    return Math.max(10, 40 - gaps);
  }
  return 0;
}

/**
 * Fuzzy-rank notes, Handoff tickets, and code files for the Cmd/Ctrl+O Quick Switcher.
 */
export function buildQuickSwitcherCandidates({
  query = '',
  notes = [],
  items = [],
  codeNodes = [],
  activeProject = 'all',
  limit = 30,
} = {}) {
  const q = String(query || '').trim();
  const scope = String(activeProject || 'all').trim();
  const candidates = [];

  for (const note of Array.isArray(notes) ? notes : []) {
    if (!note?.path) continue;
    const label = note.title || note.path.split('/').pop() || note.path;
    const score = Math.max(fuzzyScore(label, q), fuzzyScore(note.path, q));
    if (score <= 0) continue;
    const projBonus = scope && scope !== 'all' && note.project === scope ? 5 : 0;
    candidates.push({
      kind: 'note',
      id: note.path,
      label,
      subtitle: note.path,
      badge: note.zone || inferZoneFromPath(note.path),
      score: score + projBonus + 2,
    });
  }

  for (const item of Array.isArray(items) ? items : []) {
    if (!item?.id || item.type === 'agent' || item.type === 'qa_agent') continue;
    const score = Math.max(fuzzyScore(item.id, q), fuzzyScore(item.title || '', q));
    if (score <= 0) continue;
    const projBonus = scope && scope !== 'all' && item.project === scope ? 5 : 0;
    candidates.push({
      kind: 'item',
      id: item.id,
      label: `${item.id} · ${item.title || ''}`,
      subtitle: `${item.project || 'general'} · ${item.status || 'todo'}`,
      badge: item.type === 'bug' ? 'bug' : 'feature',
      score: score + projBonus,
    });
  }

  for (const cn of Array.isArray(codeNodes) ? codeNodes : []) {
    const codePath = String(cn?.path || cn?.title || cn?.id || '').trim();
    if (!codePath) continue;
    const score = Math.max(fuzzyScore(cn.title || '', q), fuzzyScore(codePath, q));
    if (score <= 0) continue;
    candidates.push({
      kind: 'code',
      id: codePath,
      label: cn.title || codePath,
      subtitle: cn.project ? `${cn.project} · ${codePath}` : codePath,
      badge: 'code',
      score,
    });
  }

  candidates.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
  return candidates.slice(0, Math.max(1, Number(limit) || 30));
}

export function renderQuickSwitcherListHtml(candidates = [], activeIndex = 0) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return '<div class="chat-switcher-empty muted small">No matching notes, tickets, or code files.</div>';
  }
  return candidates
    .map((c, idx) => {
      const isActive = idx === activeIndex;
      const kindCls = `is-${c.kind}`;
      return `
        <button
          type="button"
          class="chat-switcher-row kn-switcher-row ${kindCls}${isActive ? ' active' : ''}"
          role="option"
          aria-selected="${isActive ? 'true' : 'false'}"
          data-kn-switch-kind="${escapeHtml(c.kind)}"
          data-kn-switch-id="${escapeHtml(c.id)}"
          data-kn-switch-index="${idx}"
        >
          <span class="kn-switcher-badge ${kindCls}">${escapeHtml(c.badge)}</span>
          <span class="kn-switcher-main">
            <span class="kn-switcher-label">${escapeHtml(c.label)}</span>
            <span class="kn-switcher-sub muted small">${escapeHtml(c.subtitle)}</span>
          </span>
        </button>
      `;
    })
    .join('');
}

function renderPropertiesEditorHtml(frontmatter = {}, { readOnly = false, collapsed = false, projects = [] } = {}) {
  const fm = frontmatter && typeof frontmatter === 'object' ? frontmatter : {};
  const disabledAttr = readOnly ? ' disabled' : '';

  const typeVal = String(fm.type || '').trim();
  const statusVal = String(fm.status || '').trim();
  const projectVal = String(fm.project || '').trim();

  const typeOptions = KNOWLEDGE_TYPE_OPTIONS.includes(typeVal)
    ? KNOWLEDGE_TYPE_OPTIONS
    : [...KNOWLEDGE_TYPE_OPTIONS, typeVal];
  const statusOptions = KNOWLEDGE_STATUS_OPTIONS.includes(statusVal)
    ? KNOWLEDGE_STATUS_OPTIONS
    : [...KNOWLEDGE_STATUS_OPTIONS, statusVal];
  const projectSlugs = Array.from(
    new Set(['', ...projects.map((p) => p?.slug).filter(Boolean), ...(projectVal ? [projectVal] : [])])
  );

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

  return `
    <section class="kn-properties-card${collapsed ? ' is-collapsed' : ''}" aria-label="Note Properties">
      <button type="button" class="kn-properties-toggle" data-kn-action="toggle-properties" aria-expanded="${collapsed ? 'false' : 'true'}">
        <span class="kn-properties-chevron" aria-hidden="true">${renderIcon(collapsed ? 'chevron-right' : 'chevron-down', { size: 13 })}</span>
        <span>Properties</span>
        <span class="muted small">YAML Frontmatter</span>
      </button>
      ${
        collapsed
          ? ''
          : `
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
          ${chipRow('items', 'items', '+ FEAT-118')}
          ${chipRow('code_paths', 'code_paths', '+ src/routes/knowledge.js')}
          ${chipRow('supersedes', 'supersedes', '+ path/to/old-note.md')}
        </div>
      `
      }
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

  const tree = buildVaultTreeModel(knState.notes, {
    activeProject,
    tagFilter: knState.tagFilter,
    staleOnly: knState.staleOnly,
    syncState,
    searchQuery: knState.searchResults ? '' : knState.searchQuery,
  });

  // ---- Left Rail ----
  const searchResultsHtml =
    Array.isArray(knState.searchResults) && knState.searchQuery.trim()
      ? `
        <div class="kn-search-results">
          <div class="kn-section-head">
            <span>Search Results (${knState.searchResults.length})</span>
            <button type="button" class="btn btn-ghost btn-xs" data-kn-action="clear-search">Clear</button>
          </div>
          ${
            knState.searchResults.length === 0
              ? '<div class="muted small kn-pad-sm">No FTS/graph matches found.</div>'
              : knState.searchResults
                  .map((r) => {
                    const isNote = r.kind === 'note' && r.path;
                    const isItem = r.kind === 'item';
                    const itemId = isItem ? String(r.id || '').replace(/^item:/, '') : '';
                    const attr = isNote
                      ? `data-kn-open-note="${escapeHtml(r.path)}"`
                      : isItem && itemId
                        ? `data-open-item="${escapeHtml(itemId)}"`
                        : '';
                    return `
                      <button type="button" class="kn-search-hit${r.path === knState.selectedPath ? ' active' : ''}" ${attr}>
                        <div class="kn-search-hit-title">
                          <span class="kn-kind-pill is-${escapeHtml(r.kind || 'note')}">${escapeHtml(r.kind || 'note')}</span>
                          <span>${escapeHtml(r.title || r.path || r.id)}</span>
                        </div>
                        ${r.body_excerpt ? `<div class="kn-search-hit-excerpt muted small">${escapeHtml(String(r.body_excerpt).slice(0, 100))}</div>` : ''}
                      </button>
                    `;
                  })
                  .join('')
          }
        </div>
      `
      : '';

  const newNoteFormHtml = knState.creatingNewNote
    ? `
      <form class="kn-new-note-form" data-kn-new-note-form="1">
        <input
          type="text"
          class="kn-new-note-input"
          data-kn-new-note-path="1"
          value="${escapeHtml(knState.newNotePathInput)}"
          placeholder="projects/handoff/my-note.md"
          aria-label="New note path"
          required
        />
        <div class="kn-new-note-actions">
          <button type="submit" class="btn btn-primary btn-xs">Create</button>
          <button type="button" class="btn btn-ghost btn-xs" data-kn-action="cancel-new-note">Cancel</button>
        </div>
      </form>
    `
    : '';

  const zonesHtml = tree.zones
    .map((zone) => {
      const collapsed = knState.collapsedZones.has(zone.id);
      const notesHtml = collapsed
        ? ''
        : zone.notes.length === 0
          ? '<div class="kn-tree-empty muted small">No notes</div>'
          : zone.notes
              .map((n) => {
                const isActive = n.path === knState.selectedPath;
                const displayName = n.title || n.relPath.replace(/\.md$/i, '');
                return `
                  <button
                    type="button"
                    class="kn-tree-item${isActive ? ' active' : ''}${n.stale ? ' is-stale' : ''}"
                    data-kn-open-note="${escapeHtml(n.path)}"
                    title="${escapeHtml(n.path)}"
                  >
                    <span class="kn-tree-item-label">${escapeHtml(displayName)}</span>
                    ${n.stale ? `<span class="kn-stale-dot" title="${escapeHtml(n.staleReason || 'Stale')}">stale</span>` : ''}
                  </button>
                `;
              })
              .join('');

      return `
        <div class="kn-zone-group" data-kn-zone="${escapeHtml(zone.id)}">
          <button
            type="button"
            class="kn-zone-header"
            data-kn-toggle-zone="${escapeHtml(zone.id)}"
            aria-expanded="${collapsed ? 'false' : 'true'}"
            title="${escapeHtml(zone.title)}"
          >
            <span class="kn-zone-chevron" aria-hidden="true">${renderIcon(collapsed ? 'chevron-right' : 'chevron-down', { size: 12 })}</span>
            <span class="kn-zone-label">${escapeHtml(zone.label)}</span>
            ${zone.readOnly ? '<span class="kn-ro-badge">RO</span>' : ''}
            <span class="kn-zone-count">${zone.notes.length}</span>
          </button>
          <div class="kn-zone-items">${notesHtml}</div>
        </div>
      `;
    })
    .join('');

  const tagsHtml =
    tree.tags.length > 0
      ? `
        <div class="kn-rail-section">
          <div class="kn-section-head">
            <span>Tags (${tree.tags.length})</span>
            ${knState.tagFilter ? '<button type="button" class="btn btn-ghost btn-xs" data-kn-action="clear-tag">Clear</button>' : ''}
          </div>
          <div class="kn-tag-cloud">
            ${tree.tags
              .slice(0, 40)
              .map(
                (t) =>
                  `<button type="button" class="kn-tag-chip${knState.tagFilter === t.tag ? ' active' : ''}" data-kn-filter-tag="${escapeHtml(t.tag)}">#${escapeHtml(t.tag)} <span class="kn-tag-count">${t.count}</span></button>`
              )
              .join('')}
          </div>
        </div>
      `
      : '';

  const specialFilesHtml =
    tree.specialFiles.length > 0
      ? `
        <div class="kn-rail-section">
          <div class="kn-section-head"><span>.base &amp; .canvas (${tree.specialFiles.length})</span></div>
          <div class="kn-special-list">
            ${tree.specialFiles
              .map(
                (f) => `
                  <button type="button" class="kn-tree-item${f.path === knState.selectedPath ? ' active' : ''}" data-kn-open-note="${escapeHtml(f.path)}" title="${escapeHtml(f.path)}">
                    <span class="kn-ext-pill is-${escapeHtml(f.ext)}">.${escapeHtml(f.ext)}</span>
                    <span class="kn-tree-item-label">${escapeHtml(f.name)}</span>
                  </button>
                `
              )
              .join('')}
          </div>
        </div>
      `
      : '';

  // ---- Center Pane ----
  let centerHtml = '';
  const activeNote = knState.activeNote;

  if (knState.centerMode === 'global-graph') {
    const gg = knState.globalGraph || { nodes: [], edges: [], loading: false, error: '' };
    centerHtml = `
      <div class="kn-note-toolbar">
        <div class="kn-note-breadcrumb">
          <span class="kn-zone-pill is-shared">graph</span>
          <strong class="kn-note-path">Global Knowledge Graph</strong>
        </div>
        <div class="kn-note-actions">
          <button type="button" class="btn btn-ghost btn-xs" data-kn-action="refresh-global-graph">${renderIcon('refresh-cw', { size: 12 })} Refresh</button>
          <button type="button" class="btn btn-primary btn-xs" data-kn-action="close-global-graph">Back to Note</button>
        </div>
      </div>
      <div class="kn-global-graph-host" data-knowledge-global-graph="1">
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
      <div class="kn-center-empty">
        <div class="kn-empty-icon" aria-hidden="true">${renderIcon('map', { size: 28 })}</div>
        <h3>Select a Note or Capture Something New</h3>
        <p class="muted small">Browse the vault tree, press <kbd>⌘O</kbd> / <kbd>Ctrl+O</kbd> for Quick Switcher, or create today's Daily Note.</p>
        <div class="kn-empty-actions">
          <button type="button" class="btn btn-primary btn-sm" data-kn-action="daily-note">+ Daily Note</button>
          <button type="button" class="btn btn-ghost btn-sm" data-kn-action="new-note">+ New Note</button>
          <button type="button" class="btn btn-ghost btn-sm" data-kn-action="open-switcher">Quick Switcher (⌘O)</button>
        </div>
      </div>
    `;
  } else {
    const notePath = normalizeKnowledgePath(activeNote.path);
    const zone = activeNote.zone || inferZoneFromPath(notePath);
    const isReadOnly = isReadOnlyKnowledgeZone(zone);
    const staleInfo = isNoteStale(activeNote, syncState);
    const vaultName = resolveVaultDisplayName(settings);
    const obsidianUri = buildObsidianUri({ vaultName, notePath });
    const parsedDraft = parseNoteFrontmatterAndBody(knState.draftContent);
    const resolver = createSyncNoteResolver(knState.notes, knState.noteCache);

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

    const isSpecialFile = /\.(?:base|canvas)$/i.test(notePath);
    const activeViewMode =
      knState.viewMode === 'live' || knState.viewMode === 'source' ? knState.viewMode : 'reading';
    let bodyStageHtml = '';
    if (activeViewMode === 'live' || activeViewMode === 'source') {
      bodyStageHtml = `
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
    } else if (isSpecialFile) {
      const lowerNote = notePath.toLowerCase();
      if (lowerNote.endsWith('.base')) {
        const baseSpec = parseObsidianBaseYaml(knState.draftContent);
        bodyStageHtml = `
          <div class="kn-special-viewer-host" id="knowledgeBaseHost" data-knowledge-base-host="1">
            ${renderObsidianBaseViewerHtml({ baseSpec, notes: knState.notes })}
          </div>
        `;
      } else {
        const canvas = parseJsonCanvas(knState.draftContent);
        bodyStageHtml = `
          <div class="kn-special-viewer-host" id="knowledgeCanvasHost" data-knowledge-canvas-host="1">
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
      const renderedMd = renderMarkdown(knState.draftContent, {
        obsidian: {
          resolveEmbed: resolver.resolveEmbed,
          hasNote: resolver.hasNote,
          maxEmbedDepth: 2,
          currentPath: notePath,
          stripFrontmatter: true,
          readOnly: isReadOnly,
        },
      });
      bodyStageHtml = `
        <div class="kn-reading-view md-preview" id="knowledgeReadingView" data-knowledge-reading-view="1">
          ${renderedMd}
        </div>
      `;
    }

    centerHtml = `
      <div class="kn-note-toolbar">
        <div class="kn-note-breadcrumb">
          <span class="kn-zone-pill is-${escapeHtml(zone)}">${escapeHtml(zone)}</span>
          <code class="kn-note-path" title="${escapeHtml(notePath)}">${escapeHtml(notePath)}</code>
          ${staleInfo.stale ? `<span class="kn-stale-badge" title="${escapeHtml(staleInfo.reason)}">Stale</span>` : ''}
          ${knState.dirty ? '<span class="kn-dirty-dot" title="Unsaved changes">● Unsaved</span>' : ''}
        </div>
        <div class="kn-note-actions">
          <div class="segmented kn-mode-toggle" role="group" aria-label="Note view mode">
            <button type="button" class="seg-btn${activeViewMode === 'live' ? ' active' : ''}" data-kn-view-mode="live" aria-pressed="${activeViewMode === 'live' ? 'true' : 'false'}">Live Preview</button>
            <button type="button" class="seg-btn${activeViewMode === 'source' ? ' active' : ''}" data-kn-view-mode="source" aria-pressed="${activeViewMode === 'source' ? 'true' : 'false'}">Source</button>
            <button type="button" class="seg-btn${activeViewMode === 'reading' ? ' active' : ''}" data-kn-view-mode="reading" aria-pressed="${activeViewMode === 'reading' ? 'true' : 'false'}">Reading</button>
          </div>
          ${
            obsidianUri
              ? `<a class="btn btn-ghost btn-xs kn-obsidian-link" href="${escapeHtml(obsidianUri)}" title="Open in Obsidian desktop app">Open in Obsidian ↗</a>`
              : ''
          }
          ${
            !isReadOnly
              ? `<button type="button" class="btn btn-primary btn-xs" data-kn-action="save-note"${knState.saving || !knState.dirty ? ' disabled' : ''}>${knState.saving ? 'Saving…' : 'Save'}</button>
                 <button type="button" class="btn btn-danger-ghost btn-xs" data-kn-action="delete-note" title="Delete note">Delete</button>`
              : ''
          }
        </div>
      </div>
      ${readOnlyBannerHtml}
      ${conflictBannerHtml}
      ${knState.error ? `<div class="kn-error-banner" role="alert">${escapeHtml(knState.error)}</div>` : ''}
      <div class="kn-center-scroll">
        ${
          !isSpecialFile
            ? renderPropertiesEditorHtml(parsedDraft.frontmatter, {
                readOnly: isReadOnly,
                collapsed: knState.propertiesCollapsed,
                projects,
              })
            : ''
        }
        ${bodyStageHtml}
      </div>
    `;
  }

  // ---- Right Inspector ----
  const outline = activeNote ? extractMarkdownOutline(knState.draftContent) : [];
  const unlinked = activeNote
    ? findUnlinkedMentions(activeNote, knState.notes, knState.inboundEdges)
    : [];
  const inbound = Array.isArray(knState.inboundEdges) ? knState.inboundEdges : [];

  const backlinksTabHtml = !activeNote
    ? '<div class="muted small kn-pad-sm">Open a note to inspect backlinks and unlinked mentions.</div>'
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
    ? '<div class="muted small kn-pad-sm">Open a note to view its document outline.</div>'
    : outline.length === 0
      ? '<div class="muted small kn-pad-xs">No headings in this note.</div>'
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
    ? '<div class="muted small kn-pad-sm">Open a note to explore its 1–3 hop local graph.</div>'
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

  return `
    <div class="kn-workbench" id="knowledgeWorkbench" data-knowledge-workbench="1">
      <aside class="kn-left-rail" aria-label="Vault Explorer">
        <div class="kn-rail-top">
          <div class="kn-search-box">
            <input
              type="search"
              class="kn-search-input"
              id="knowledgeSearchInput"
              data-kn-search-input="1"
              value="${escapeHtml(knState.searchQuery)}"
              placeholder="Search vault (FTS)…"
              aria-label="Search knowledge vault"
            />
            <button type="button" class="kn-kbd-btn" data-kn-action="open-switcher" title="Quick Switcher (⌘O / Ctrl+O)">⌘O</button>
          </div>
          <div class="kn-rail-quick-actions">
            <button type="button" class="btn btn-primary btn-xs" data-kn-action="daily-note" title="Open or create today's Daily Note">+ Daily Note</button>
            <button type="button" class="btn btn-ghost btn-xs" data-kn-action="new-note" title="Create a new human note">+ Note</button>
            <button
              type="button"
              class="btn btn-ghost btn-xs kn-global-graph-btn${knState.centerMode === 'global-graph' ? ' active' : ''}"
              data-kn-action="toggle-global-graph"
              aria-pressed="${knState.centerMode === 'global-graph' ? 'true' : 'false'}"
              title="Toggle Global Knowledge Graph Explorer"
            >Graph</button>
            <button
              type="button"
              class="btn btn-ghost btn-xs kn-stale-filter-btn${knState.staleOnly ? ' active' : ''}"
              data-kn-action="toggle-stale"
              aria-pressed="${knState.staleOnly ? 'true' : 'false'}"
              title="Show only stale notes"
            >Stale${tree.staleCount > 0 ? ` (${tree.staleCount})` : ''}</button>
          </div>
          ${newNoteFormHtml}
        </div>
        <div class="kn-rail-scroll">
          ${searchResultsHtml}
          <div class="kn-tree-section">
            <div class="kn-section-head">
              <span>Vault (${tree.visibleCount}/${tree.totalCount})</span>
              <button type="button" class="btn btn-ghost btn-xs" data-kn-action="refresh" title="Refresh vault">${renderIcon('refresh-cw', { size: 12 })}</button>
            </div>
            ${zonesHtml}
          </div>
          ${tagsHtml}
          ${specialFilesHtml}
        </div>
      </aside>

      <section class="kn-center-pane" aria-label="Note Workbench">
        ${centerHtml}
      </section>

      <aside class="kn-right-inspector" aria-label="Knowledge Inspector" data-knowledge-inspector-host="1">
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
} = {}) {
  let searchDebounce = null;
  let switcherDebounce = null;
  let switcherBound = false;
  let activeEditor = null;
  let activeEditorPath = '';
  let editorMountSeq = 0;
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
    const breadcrumb = container.querySelector('.kn-note-breadcrumb');
    if (breadcrumb && typeof document !== 'undefined') {
      const existingDot = breadcrumb.querySelector('.kn-dirty-dot');
      if (kn.dirty && !existingDot) {
        const dot = document.createElement('span');
        dot.className = 'kn-dirty-dot';
        dot.title = 'Unsaved changes';
        dot.textContent = '● Unsaved';
        breadcrumb.appendChild(dot);
      } else if (!kn.dirty && existingDot) {
        existingDot.remove();
      }
    }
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
    // If target looks like a repository code file path, jump to FTS/graph search instead of creating a .md note
    if (/\.(?:js|mjs|cjs|ts|tsx|jsx|py|go|rs|sql|json|css|html|sh|yml|yaml)$/i.test(cleanTarget)) {
      kn.searchQuery = cleanTarget;
      runFtsSearch(cleanTarget);
      render();
      return;
    }
    const activeProj = getState().project;
    const prefix =
      activeProj && activeProj !== 'all' && activeProj !== 'general'
        ? `projects/${activeProj}/`
        : '_shared/';
    const targetPath = cleanTarget.includes('/') ? cleanTarget : `${prefix}${cleanTarget}`;
    createHumanNote(targetPath);
  }

  function render() {
    const container = getContainer?.();
    if (!container) return;
    destroyActiveEditor();
    const appState = getState();
    const kn = getKn();
    // Lazy-load self-hosted CodeMirror 6 strictly on first Knowledge tab open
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

      // If a note is selected and still exists, reload it cleanly when not dirty
      if (kn.selectedPath) {
        const stillExists = kn.notes.some((n) => n.path === kn.selectedPath);
        if (stillExists && !kn.dirty) {
          await openNote(kn.selectedPath, { silent: true });
          return;
        }
      } else if (kn.notes.length > 0 && !kn.activeNote) {
        const preferred =
          kn.notes.find((n) => n.path === '_shared/INDEX.md') ||
          kn.notes.find((n) => n.zone === 'project') ||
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
    if (/\.(?:base|canvas)$/i.test(cleanPath) && kn.viewMode === 'live') {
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
      kn.inboundEdges = Array.isArray(noteRes.inboundEdges) ? noteRes.inboundEdges : [];
      kn.outboundEdges = Array.isArray(noteRes.outboundEdges) ? noteRes.outboundEdges : [];
      kn.localGraph = {
        seedId: '',
        depth: kn.localGraphDepth || 2,
        nodes: [],
        edges: [],
        loading: kn.inspectorTab === 'graph',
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
        if (kn.inspectorTab === 'graph') {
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
          if (kn.selectedPath === cleanPath && getState().view === 'knowledge' && kn.viewMode === 'reading') {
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
    if (!kn.activeNote || kn.saving) return;
    const notePath = normalizeKnowledgePath(kn.activeNote.path);
    if (isReadOnlyKnowledgeZone(kn.activeNote.zone || notePath)) {
      showToast('Read-only zone — clone to a human note to edit.', 'error');
      return;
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
    }
  }

  async function deleteActiveNote() {
    const kn = getKn();
    if (!kn.activeNote) return;
    const notePath = normalizeKnowledgePath(kn.activeNote.path);
    if (isReadOnlyKnowledgeZone(kn.activeNote.zone || notePath)) return;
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

  async function createHumanNote(rawPath, content = '') {
    const kn = getKn();
    let notePath = normalizeKnowledgePath(rawPath);
    if (!notePath) return;
    if (!/\.[a-z0-9]+$/i.test(notePath)) notePath = `${notePath}.md`;
    const activeProj = getState().project;
    const defaultTitle = (notePath.split('/').pop() || notePath).replace(/\.md$/i, '');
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
      kn.newNotePathInput = '';
      kn.viewMode = 'live';
      showToast(`Created ${notePath}`, 'success');
      await openNote(notePath);
    } catch (err) {
      showToast(err?.message || `Failed to create ${notePath}`, 'error');
    }
  }

  async function cloneActiveToHumanNote() {
    const kn = getKn();
    if (!kn.activeNote) return;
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
    const el = container.querySelector(`[data-heading-slug="${CSS.escape(slug)}"]`);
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
    if (!kn.activeNote?.path) return;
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
      } else if (getState().view === 'knowledge' && kn.inspectorTab === 'graph') {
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
    if (globalGraphHost) {
      const gg = kn.globalGraph || { nodes: [], edges: [], loading: false, error: '' };
      activeGlobalGraph = mountGraphExplorer(globalGraphHost, {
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

    // Mount interactive Local Graph Explorer in Right Inspector
    const localGraphHost = container.querySelector('[data-knowledge-local-graph]');
    if (localGraphHost && kn.activeNote?.path) {
      const seedId = `note:${normalizeKnowledgePath(kn.activeNote.path)}`;
      const lg = kn.localGraph || { nodes: [], edges: [], loading: false, error: '' };
      activeLocalGraph = mountGraphExplorer(localGraphHost, {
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
      const isSpecialFile = /\.(?:base|canvas)$/i.test(notePath);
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

    // New note form
    const newNoteForm = container.querySelector('[data-kn-new-note-form]');
    newNoteForm?.addEventListener('submit', (e) => {
      e.preventDefault();
      const inp = newNoteForm.querySelector('[data-kn-new-note-path]');
      const val = String(inp?.value || '').trim();
      if (val) createHumanNote(val);
    });

    // Delegated click handler on workbench
    const root = container.querySelector('[data-knowledge-workbench]');
    root?.addEventListener('click', async (e) => {
      const target = e.target;

      const openItemEl = target.closest('[data-open-item]');
      if (openItemEl) {
        onOpenItem(openItemEl.dataset.openItem);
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
        const nextMode =
          requested === 'live' || requested === 'source' ? requested : 'reading';
        const prevMode = kn.viewMode;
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
          container.querySelectorAll('[data-kn-view-mode]').forEach((btn) => {
            const active = btn.dataset.knViewMode === nextMode;
            btn.classList?.toggle('active', active);
            btn.setAttribute?.('aria-pressed', active ? 'true' : 'false');
          });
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
        if (kn.inspectorTab === 'graph') {
          loadLocalGraph();
        }
        return;
      }

      const outlineEl = target.closest('[data-kn-outline-slug]');
      if (outlineEl) {
        if ((kn.viewMode === 'live' || kn.viewMode === 'source') && activeEditor) {
          const lineNo = Number(outlineEl.dataset.knOutlineLine);
          if (Number.isFinite(lineNo) && lineNo > 0) {
            activeEditor.scrollToLine?.(lineNo);
            return;
          }
        }
        if (kn.viewMode !== 'reading') {
          kn.viewMode = 'reading';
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
        kn.newNotePathInput =
          proj && proj !== 'all' && proj !== 'general' ? `projects/${proj}/` : '_shared/';
        render();
        const inp = container.querySelector('[data-kn-new-note-path]');
        if (inp) {
          inp.focus();
          inp.setSelectionRange?.(inp.value.length, inp.value.length);
        }
      } else if (action === 'cancel-new-note') {
        kn.creatingNewNote = false;
        render();
      } else if (action === 'toggle-stale') {
        kn.staleOnly = !kn.staleOnly;
        render();
      } else if (action === 'toggle-global-graph') {
        kn.centerMode = kn.centerMode === 'global-graph' ? 'note' : 'global-graph';
        render();
        if (kn.centerMode === 'global-graph') {
          loadGlobalGraph({ force: true });
        }
      } else if (action === 'close-global-graph') {
        kn.centerMode = 'note';
        render();
      } else if (action === 'refresh-global-graph') {
        loadGlobalGraph({ force: true });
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
        saveActiveNote();
      } else if (action === 'delete-note') {
        deleteActiveNote();
      } else if (action === 'clone-human') {
        cloneActiveToHumanNote();
      } else if (action === 'open-switcher') {
        openQuickSwitcher();
      } else if (action === 'conflict-reload') {
        kn.conflict412 = null;
        kn.dirty = false;
        if (kn.selectedPath) openNote(kn.selectedPath);
      } else if (action === 'conflict-overwrite') {
        const latestSha = kn.conflict412?.currentRevSha || '';
        saveActiveNote({ overwriteRevSha: latestSha });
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
    openOrCreateDailyNote,
    openQuickSwitcher,
    closeQuickSwitcher,
    handleKnowledgeUpdated,
    destroyEditor: destroyActiveEditor,
    getActiveEditor: () => activeEditor,
  };
}

/**
 * Confluence-Style Nested Page Tree & Title-First Slugifier (FEAT-121)
 *
 * Pure ESM module with zero DOM globals:
 * - Safe title-first page slugifier & collision-free path resolver (blocks ../ traversal & RO zones)
 * - Nested Confluence page tree builder grouping notes into:
 *   1. Project Pages (nested subfolders/child pages with hover '+' child creation)
 *   2. Daily Journal (_daily/, newest first)
 *   3. Shared Docs (_shared/, nested)
 *   4. Collapsed-by-default Agent Maps & Views footer (_agent/, _handoff/, .base, .canvas, Open Knowledge Graph)
 * - Pure CSP-safe HTML renderer for the 248px left sidebar rail
 */

import { escapeHtml } from '../markdown-preview.js';
import { renderIcon } from './icons.js';

const ZONE_META = Object.freeze([
  { id: 'daily', prefix: '_daily/', label: '_daily/', title: 'Daily Notes', readOnly: false },
  { id: 'shared', prefix: '_shared/', label: '_shared/', title: 'Shared Knowledge', readOnly: false },
  { id: 'project', prefix: 'projects/', label: 'projects/', title: 'Project Notes', readOnly: false },
  { id: 'agent', prefix: '_agent/', label: '_agent/', title: 'Agent Wiki (Read-Only)', readOnly: true },
  { id: 'handoff', prefix: '_handoff/', label: '_handoff/', title: 'Handoff Projections (Read-Only)', readOnly: true },
  { id: 'other', prefix: '', label: 'other', title: 'Root & Other Notes', readOnly: false },
]);

export function normalizeKnowledgePath(rawPath) {
  return String(rawPath ?? '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '');
}

export function inferZoneFromPath(rawPath) {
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

export function isSpecialKnowledgeFile(rawPath) {
  return /\.(?:base|canvas)$/i.test(String(rawPath || '').trim());
}

function normalizeArrayField(val) {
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
  if (
    verifiedCommit &&
    headSha &&
    !headSha.startsWith(verifiedCommit) &&
    !verifiedCommit.startsWith(headSha)
  ) {
    return {
      stale: true,
      reason: `verified at ${verifiedCommit.slice(0, 7)} (HEAD ${headSha.slice(0, 7)})`,
    };
  }
  return { stale: false, reason: '' };
}

function extractNoteTags(note) {
  const tags = new Set();
  const fmTags = normalizeArrayField(note?.frontmatter?.tags);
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

/**
 * Safely normalize a human page title into a clean, traversal-free filename slug.
 * Never produces path separators, `..`, leading dots, or empty strings.
 */
export function slugifyPageTitle(title) {
  const normalized = String(title ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
    .replace(/-+$/g, '');
  return normalized || 'untitled';
}

function sanitizeSafeSegments(rawPath) {
  const raw = String(rawPath ?? '').replace(/\\/g, '/').replace(/\0/g, '');
  const parts = raw.split('/');
  const safe = [];
  for (const seg of parts) {
    const trimmed = seg.trim();
    if (!trimmed || trimmed === '.' || trimmed === '..') continue;
    if (trimmed.includes('..')) {
      const cleaned = trimmed.replace(/\.\.+/g, '').replace(/^\.+/, '').trim();
      if (cleaned) safe.push(cleaned);
      continue;
    }
    safe.push(trimmed);
  }
  return safe;
}

function sanitizeParentDirectory(rawDir) {
  const segs = sanitizeSafeSegments(rawDir);
  if (segs.length === 0) return '';
  if (segs[0].toLowerCase() === '_agent' || segs[0].toLowerCase() === '_handoff') {
    return '';
  }
  return `${segs.join('/')}/`;
}

export function sanitizeCustomPagePath(rawPath) {
  const raw = String(rawPath ?? '').trim();
  if (!raw) {
    return { ok: false, path: '', error: 'Custom path cannot be empty.' };
  }
  const rawSegs = raw.replace(/\\/g, '/').replace(/\0/g, '').split('/');
  if (rawSegs.some((seg) => seg.trim() === '..')) {
    return { ok: false, path: '', error: 'Path traversal ("..") is not allowed.' };
  }
  const segs = sanitizeSafeSegments(raw);
  if (segs.length === 0) {
    return { ok: false, path: '', error: 'Invalid page path.' };
  }
  const rootLower = segs[0].toLowerCase();
  if (rootLower === '_agent' || rootLower === '_handoff') {
    return {
      ok: false,
      path: '',
      error: 'Cannot create pages inside read-only _agent/ or _handoff/ zones.',
    };
  }
  let joined = segs.join('/');
  if (!/\.[a-z0-9]+$/i.test(joined)) {
    joined = `${joined}.md`;
  }
  return { ok: true, path: joined, error: '' };
}

function deduplicatePagePath(candidatePath, existingPaths = []) {
  const existingSet = new Set(
    (Array.isArray(existingPaths) ? existingPaths : []).map((p) =>
      normalizeKnowledgePath(p).toLowerCase()
    )
  );
  const clean = normalizeKnowledgePath(candidatePath);
  if (!existingSet.has(clean.toLowerCase())) return clean;

  const dotIdx = clean.lastIndexOf('.');
  const slashIdx = clean.lastIndexOf('/');
  const hasExt = dotIdx > slashIdx + 1;
  const base = hasExt ? clean.slice(0, dotIdx) : clean;
  const ext = hasExt ? clean.slice(dotIdx) : '.md';

  for (let i = 2; i <= 999; i += 1) {
    const next = `${base}-${i}${ext}`;
    if (!existingSet.has(next.toLowerCase())) return next;
  }
  return `${base}-${Date.now()}${ext}`;
}

function resolveDefaultZoneDir({ zone = 'project', activeProject = 'all' } = {}) {
  const z = String(zone || 'project').trim().toLowerCase();
  if (z === 'daily') return '_daily/';
  if (z === 'shared') return '_shared/';
  const proj = String(activeProject || '').trim();
  if (proj && proj !== 'all' && proj !== 'general') {
    const safeProj = sanitizeSafeSegments(proj).join('/');
    if (safeProj) {
      return `projects/${safeProj}/`;
    }
  }
  return '_shared/';
}

/**
 * Title-first collision-free page path resolver for "+ New Page" and hover "+" child creation.
 */
export function resolveNewPagePath({
  title = '',
  zone = 'project',
  parentDir = '',
  activeProject = 'all',
  existingPaths = [],
  customPath = '',
} = {}) {
  const trimmedCustom = String(customPath || '').trim();
  const trimmedTitle = String(title || '').trim();

  if (trimmedCustom) {
    const sanitized = sanitizeCustomPagePath(trimmedCustom);
    if (!sanitized.ok) {
      return {
        ok: false,
        path: '',
        slug: '',
        title: trimmedTitle,
        dir: '',
        error: sanitized.error,
      };
    }
    const uniquePath = deduplicatePagePath(sanitized.path, existingPaths);
    const stem = (uniquePath.split('/').pop() || uniquePath).replace(/\.md$/i, '');
    const slashIdx = uniquePath.lastIndexOf('/');
    return {
      ok: true,
      path: uniquePath,
      slug: stem,
      title: trimmedTitle || stem,
      dir: slashIdx >= 0 ? uniquePath.slice(0, slashIdx + 1) : '',
      error: '',
    };
  }

  const slug = slugifyPageTitle(trimmedTitle);
  const safeParent = sanitizeParentDirectory(parentDir);
  const dir = safeParent || resolveDefaultZoneDir({ zone, activeProject });
  const uniquePath = deduplicatePagePath(`${dir}${slug}.md`, existingPaths);

  return {
    ok: true,
    path: uniquePath,
    slug,
    title: trimmedTitle || slug,
    dir,
    error: '',
  };
}

function getNoteDisplayTitle(note) {
  const explicit = String(note?.title || note?.frontmatter?.title || '').trim();
  if (explicit) return explicit;
  const clean = normalizeKnowledgePath(note?.path || '');
  const base = clean.split('/').pop() || clean;
  return base.replace(/\.md$/i, '') || clean;
}

function stripBasePrefix(notePath, prefixes) {
  const norm = normalizeKnowledgePath(notePath);
  for (const prefix of prefixes) {
    if (prefix && norm.toLowerCase().startsWith(prefix.toLowerCase())) {
      return {
        basePrefix: norm.slice(0, prefix.length),
        relPath: norm.slice(prefix.length),
      };
    }
  }
  return { basePrefix: '', relPath: norm };
}

function sortTreeNodes(nodes) {
  nodes.sort((a, b) => {
    const aIsBranch = a.kind === 'folder' || a.children.length > 0 ? 0 : 1;
    const bIsBranch = b.kind === 'folder' || b.children.length > 0 ? 0 : 1;
    if (aIsBranch !== bIsBranch) return aIsBranch - bIsBranch;
    const aLabel = a.kind === 'folder' ? a.name : a.title;
    const bLabel = b.kind === 'folder' ? b.name : b.title;
    return aLabel.localeCompare(bLabel, undefined, { sensitivity: 'base' });
  });
  for (const node of nodes) {
    if (node.children.length > 0) {
      sortTreeNodes(node.children);
    }
  }
}

function finalizeTreeNodes(map, depth = 0) {
  const out = [];
  for (const entry of map.values()) {
    const children = finalizeTreeNodes(entry._children, depth + 1);
    const descendantCount = children.reduce(
      (sum, child) => sum + (child.kind === 'page' ? 1 : 0) + child.descendantCount,
      0
    );
    out.push({
      kind: entry.kind,
      id: entry.id,
      name: entry.name,
      title: entry.title,
      path: entry.path,
      folderPath: entry.folderPath,
      childDir: entry.childDir,
      note: entry.note,
      stale: Boolean(entry.note?.stale),
      staleReason: entry.note?.staleReason || '',
      depth,
      descendantCount,
      children,
    });
  }
  sortTreeNodes(out);
  return out;
}

function buildNestedPageNodes(notesList, { preferredPrefixes = [] } = {}) {
  const rootMap = new Map();

  for (const note of notesList) {
    const { basePrefix, relPath } = stripBasePrefix(note.path, preferredPrefixes);
    const segs = relPath.split('/').filter(Boolean);
    if (segs.length === 0) continue;

    let currentMap = rootMap;
    let accumPrefix = basePrefix;

    for (let i = 0; i < segs.length - 1; i += 1) {
      const seg = segs[i];
      const key = seg.toLowerCase();
      accumPrefix = `${accumPrefix}${seg}/`;
      let folderEntry = currentMap.get(key);
      if (!folderEntry) {
        folderEntry = {
          kind: 'folder',
          id: `folder:${accumPrefix}`,
          name: seg,
          title: seg,
          path: '',
          folderPath: accumPrefix,
          childDir: accumPrefix,
          note: null,
          _children: new Map(),
        };
        currentMap.set(key, folderEntry);
      }
      currentMap = folderEntry._children;
    }

    const fileSeg = segs[segs.length - 1];
    const isMd = /\.md$/i.test(fileSeg);
    const stem = isMd ? fileSeg.replace(/\.md$/i, '') : fileSeg;
    const key = isMd ? stem.toLowerCase() : fileSeg.toLowerCase();
    const childDir = `${accumPrefix}${stem}/`;
    const title = getNoteDisplayTitle(note);

    const existing = currentMap.get(key);
    if (existing && existing.kind === 'folder' && isMd) {
      // Promote folder into a Confluence parent page that retains all nested child pages
      existing.kind = 'page';
      existing.id = note.path;
      existing.title = title;
      existing.path = note.path;
      existing.childDir = existing.folderPath || childDir;
      existing.note = note;
    } else if (existing && existing.kind === 'page') {
      // Rare collision between two files with same stem (e.g., foo.md and foo.txt)
      currentMap.set(`${key}:${fileSeg.toLowerCase()}`, {
        kind: 'page',
        id: note.path,
        name: fileSeg,
        title,
        path: note.path,
        folderPath: childDir,
        childDir,
        note,
        _children: new Map(),
      });
    } else {
      currentMap.set(key, {
        kind: 'page',
        id: note.path,
        name: stem,
        title,
        path: note.path,
        folderPath: childDir,
        childDir,
        note,
        _children: new Map(),
      });
    }
  }

  return finalizeTreeNodes(rootMap, 0);
}

/**
 * Legacy 4-zone flat tree model preserved for backward compatibility with existing helpers/tests.
 */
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

/**
 * Confluence-style human-first nested page tree model.
 * Groups notes into Project Pages (nested), Daily Journal (newest first),
 * Shared Docs (nested), and collapsed-by-default Agent Maps & Views (_agent, _handoff, .base, .canvas).
 */
export function buildConfluencePageTreeModel(
  notes = [],
  { activeProject = 'all', tagFilter = '', staleOnly = false, syncState = null, searchQuery = '' } = {}
) {
  const scope = String(activeProject || 'all').trim();
  const normTag = String(tagFilter || '').trim().replace(/^#/, '').toLowerCase();
  const q = String(searchQuery || '').trim().toLowerCase();

  const tagCounts = new Map();
  const projectList = [];
  const dailyList = [];
  const sharedList = [];
  const agentNotes = [];
  const handoffNotes = [];
  const views = [];

  let staleCount = 0;
  let scopedTotal = 0;
  let visibleCount = 0;

  for (const note of Array.isArray(notes) ? notes : []) {
    if (!note || !note.path) continue;
    const notePath = normalizeKnowledgePath(note.path);
    const zone = note.zone || inferZoneFromPath(notePath);
    const noteProj = String(note.project || note.frontmatter?.project || '').trim();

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

    if (staleOnly && !staleInfo.stale) continue;
    if (normTag && !noteTags.has(normTag)) continue;
    if (q) {
      const hay = `${notePath} ${note.title || ''} ${Array.from(noteTags).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    visibleCount += 1;
    const enriched = {
      ...note,
      path: notePath,
      zone,
      title: getNoteDisplayTitle(note),
      stale: staleInfo.stale,
      staleReason: staleInfo.reason,
      tags: Array.from(noteTags),
    };

    if (isSpecialKnowledgeFile(notePath)) {
      views.push({
        ...enriched,
        name: notePath.split('/').pop() || notePath,
        ext: notePath.toLowerCase().endsWith('.base') ? 'base' : 'canvas',
      });
      continue;
    }

    if (zone === 'project') {
      projectList.push(enriched);
    } else if (zone === 'daily') {
      dailyList.push(enriched);
    } else if (zone === 'agent') {
      agentNotes.push(enriched);
    } else if (zone === 'handoff') {
      handoffNotes.push(enriched);
    } else {
      sharedList.push(enriched);
    }
  }

  // Daily Journal sorted newest first
  dailyList.sort((a, b) => b.path.localeCompare(a.path));
  agentNotes.sort((a, b) => a.path.localeCompare(b.path));
  handoffNotes.sort((a, b) => a.path.localeCompare(b.path));
  views.sort((a, b) => a.path.localeCompare(b.path));

  const scopedProjectBase =
    scope && scope !== 'all' && scope !== 'general' ? `projects/${scope}/` : 'projects/';
  const projectPrefixes =
    scopedProjectBase !== 'projects/' ? [scopedProjectBase, 'projects/'] : ['projects/'];

  const projectNodes = buildNestedPageNodes(projectList, {
    preferredPrefixes: projectPrefixes,
  });
  const sharedNodes = buildNestedPageNodes(sharedList, {
    preferredPrefixes: ['_shared/'],
  });

  const tags = Array.from(tagCounts.entries())
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));

  return {
    projectPages: {
      id: 'project',
      label: 'Project Pages',
      baseDir: scopedProjectBase !== 'projects/' ? scopedProjectBase : resolveDefaultZoneDir({ zone: 'project', activeProject: scope }),
      nodes: projectNodes,
      count: projectList.length,
    },
    dailyJournal: {
      id: 'daily',
      label: 'Daily Journal',
      baseDir: '_daily/',
      notes: dailyList,
      count: dailyList.length,
    },
    sharedDocs: {
      id: 'shared',
      label: 'Shared Docs',
      baseDir: '_shared/',
      nodes: sharedNodes,
      count: sharedList.length,
    },
    agentViews: {
      id: 'agent-views',
      label: 'Agent Maps & Views',
      agentNotes,
      handoffNotes,
      views,
      count: agentNotes.length + handoffNotes.length + views.length,
    },
    tags,
    specialFiles: views,
    staleCount,
    totalCount: scopedTotal,
    visibleCount,
  };
}

/**
 * Derive human-friendly Confluence breadcrumb segments from a note path.
 */
export function buildNoteBreadcrumbSegments(
  notePath,
  { activeProject = 'all', title = '' } = {}
) {
  const clean = normalizeKnowledgePath(notePath);
  if (!clean) return [];
  const zone = inferZoneFromPath(clean);
  const scope = String(activeProject || 'all').trim();

  let sectionLabel = 'Shared Docs';
  let rel = clean;
  if (zone === 'project') {
    sectionLabel = 'Project Pages';
    const projPrefix =
      scope && scope !== 'all' && scope !== 'general' ? `projects/${scope}/` : 'projects/';
    if (clean.toLowerCase().startsWith(projPrefix.toLowerCase())) {
      rel = clean.slice(projPrefix.length);
    } else if (clean.toLowerCase().startsWith('projects/')) {
      rel = clean.slice('projects/'.length);
    }
  } else if (zone === 'daily') {
    sectionLabel = 'Daily Journal';
    rel = clean.replace(/^_daily\//i, '');
  } else if (zone === 'shared') {
    sectionLabel = 'Shared Docs';
    rel = clean.replace(/^_shared\//i, '');
  } else if (zone === 'agent') {
    sectionLabel = 'Agent Wiki';
    rel = clean.replace(/^_agent\//i, '');
  } else if (zone === 'handoff') {
    sectionLabel = 'Handoff Views';
    rel = clean.replace(/^_handoff\//i, '');
  }

  const segs = rel.split('/').filter(Boolean);
  const crumbs = [{ label: sectionLabel, isSection: true }];
  for (let i = 0; i < segs.length; i += 1) {
    const isLast = i === segs.length - 1;
    const rawSeg = segs[i];
    const label = isLast
      ? String(title || '').trim() || rawSeg.replace(/\.md$/i, '')
      : rawSeg;
    crumbs.push({ label, isCurrent: isLast });
  }
  return crumbs;
}

function renderNestedTreeNodesHtml(
  nodes,
  { selectedPath = '', collapsedFolders = new Set() } = {}
) {
  if (!Array.isArray(nodes) || nodes.length === 0) return '';
  return nodes
    .map((node) => {
      const hasChildren = Array.isArray(node.children) && node.children.length > 0;
      const folderKey = node.folderPath || node.childDir || node.id;
      const isCollapsed = hasChildren && collapsedFolders.has(folderKey);
      const isActive = node.kind === 'page' && node.path === selectedPath;
      const indentLevel = Math.min(5, Math.max(0, Number(node.depth) || 0));

      const chevronHtml = hasChildren
        ? `<button
            type="button"
            class="kn-tree-chevron"
            data-kn-toggle-folder="${escapeHtml(folderKey)}"
            aria-expanded="${isCollapsed ? 'false' : 'true'}"
            aria-label="${isCollapsed ? 'Expand' : 'Collapse'} ${escapeHtml(node.kind === 'folder' ? node.name : node.title)}"
          >${renderIcon(isCollapsed ? 'chevron-right' : 'chevron-down', { size: 12 })}</button>`
        : '<span class="kn-tree-chevron-spacer" aria-hidden="true"></span>';

      const rowMainHtml =
        node.kind === 'folder'
          ? `<button
              type="button"
              class="kn-tree-node-btn is-folder"
              data-kn-toggle-folder="${escapeHtml(folderKey)}"
              aria-expanded="${isCollapsed ? 'false' : 'true'}"
              title="${escapeHtml(node.folderPath)}"
            >
              <span class="kn-tree-item-label">${escapeHtml(node.name)}</span>
            </button>`
          : `<button
              type="button"
              class="kn-tree-node-btn is-page${isActive ? ' active' : ''}${node.stale ? ' is-stale' : ''}"
              data-kn-open-note="${escapeHtml(node.path)}"
              title="${escapeHtml(node.path)}"
            >
              <span class="kn-tree-item-label">${escapeHtml(node.title)}</span>
              ${node.stale ? `<span class="kn-stale-dot" title="${escapeHtml(node.staleReason || 'Stale')}">stale</span>` : ''}
            </button>`;

      const addChildBtnHtml = `<button
        type="button"
        class="kn-tree-add-child"
        data-kn-new-child-parent="${escapeHtml(node.childDir || node.folderPath)}"
        title="New child page inside ${escapeHtml(node.kind === 'folder' ? node.name : node.title)}"
        aria-label="New child page inside ${escapeHtml(node.kind === 'folder' ? node.name : node.title)}"
      >${renderIcon('plus', { size: 12 })}</button>`;

      const childrenHtml =
        hasChildren && !isCollapsed
          ? `<div class="kn-tree-children">${renderNestedTreeNodesHtml(node.children, {
              selectedPath,
              collapsedFolders,
            })}</div>`
          : '';

      return `
        <div class="kn-tree-branch" data-kn-depth="${indentLevel}">
          <div class="kn-tree-row${isActive ? ' active' : ''}">
            ${chevronHtml}
            ${rowMainHtml}
            ${addChildBtnHtml}
          </div>
          ${childrenHtml}
        </div>
      `;
    })
    .join('');
}

function renderNewPageFormHtml(knState, { activeProject = 'all' } = {}) {
  if (!knState.creatingNewNote) return '';
  const parentDir = String(knState.newNoteParentDir || '').trim();
  const selectedZone = knState.newNoteZone || 'project';
  const titleVal = String(knState.newNoteTitleInput || '');
  const customVal = String(knState.newNotePathInput || '');
  const existingPaths = (knState.notes || []).map((n) => n.path);
  const preview = resolveNewPagePath({
    title: titleVal || 'page-title',
    zone: selectedZone,
    parentDir,
    activeProject,
    existingPaths,
    customPath: customVal,
  });

  const parentNoticeHtml = parentDir
    ? `
      <div class="kn-new-page-parent">
        <span class="muted small">Parent: <code>${escapeHtml(parentDir)}</code></span>
        <button type="button" class="btn btn-ghost btn-xs" data-kn-action="clear-new-page-parent" title="Reset parent folder">&times;</button>
      </div>
    `
    : `
      <div class="kn-new-page-zones" role="group" aria-label="Page section">
        <button type="button" class="kn-zone-pill-btn${selectedZone === 'project' ? ' active' : ''}" data-kn-new-page-zone="project">Project</button>
        <button type="button" class="kn-zone-pill-btn${selectedZone === 'shared' ? ' active' : ''}" data-kn-new-page-zone="shared">Shared</button>
        <button type="button" class="kn-zone-pill-btn${selectedZone === 'daily' ? ' active' : ''}" data-kn-new-page-zone="daily">Daily</button>
      </div>
    `;

  return `
    <form class="kn-new-note-form" data-kn-new-note-form="1">
      <input
        type="text"
        class="kn-new-page-title-input"
        data-kn-new-page-title="1"
        value="${escapeHtml(titleVal)}"
        placeholder="Page title (e.g. Auth Architecture)"
        aria-label="New page title"
        autocomplete="off"
      />
      ${parentNoticeHtml}
      <div class="kn-new-page-preview muted small" data-kn-new-page-preview="1">
        ${preview.ok ? `→ <code>${escapeHtml(preview.path)}</code>` : `<span class="kn-preview-err">${escapeHtml(preview.error)}</span>`}
      </div>
      <details class="kn-custom-path-disclosure"${knState.newNoteCustomPathOpen || customVal ? ' open' : ''}>
        <summary class="kn-custom-path-summary">Custom path</summary>
        <input
          type="text"
          class="kn-new-note-input"
          data-kn-new-note-path="1"
          value="${escapeHtml(customVal)}"
          placeholder="${escapeHtml(preview.ok ? preview.path : 'projects/handoff/my-page.md')}"
          aria-label="Custom page path (optional)"
        />
      </details>
      <div class="kn-new-note-actions">
        <button type="submit" class="btn btn-primary btn-xs">Create Page</button>
        <button type="button" class="btn btn-ghost btn-xs" data-kn-action="cancel-new-note">Cancel</button>
      </div>
    </form>
  `;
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

export function getDailyNotePath(date = new Date()) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const yyyy = String(d.getFullYear());
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `_daily/${yyyy}-${mm}-${dd}.md`;
}

export function buildDailyNoteTemplate(dateStr) {
  const cleanDate =
    String(dateStr || '').trim() || getDailyNotePath().replace(/^_daily\/|\.md$/g, '');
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
    (Array.isArray(existingPaths) ? existingPaths : []).map((p) =>
      normalizeKnowledgePath(p).toLowerCase()
    )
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

function fuzzyScore(text, query) {
  const hay = String(text || '').toLowerCase();
  const needle = String(query || '').trim().toLowerCase();
  if (!needle) return 1;
  if (hay === needle) return 100;
  if (hay.startsWith(needle)) return 80;
  const idx = hay.indexOf(needle);
  if (idx >= 0) return 60 - Math.min(idx, 30);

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

export function renderConfluenceSidebarHtml(
  knState,
  tree,
  { activeProject = 'all' } = {}
) {
  const collapsedFolders =
    knState.collapsedFolders instanceof Set ? knState.collapsedFolders : new Set();
  const collapsedSections =
    knState.collapsedZones instanceof Set ? knState.collapsedZones : new Set();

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
              ? '<div class="muted small kn-pad-sm">No matching pages found.</div>'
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

  const activeFilterBarHtml =
    knState.tagFilter || knState.staleOnly
      ? `
        <div class="kn-active-filters">
          ${
            knState.tagFilter
              ? `<button type="button" class="kn-filter-pill" data-kn-action="clear-tag" title="Clear tag filter">#${escapeHtml(knState.tagFilter)} &times;</button>`
              : ''
          }
          ${
            knState.staleOnly
              ? `<button type="button" class="kn-filter-pill is-stale" data-kn-action="toggle-stale" title="Show all pages">Stale only &times;</button>`
              : ''
          }
        </div>
      `
      : '';

  const renderSectionHeader = (id, label, count, addActionAttr) => {
    const collapsed = collapsedSections.has(id);
    return `
      <div class="kn-nav-section-head">
        <button
          type="button"
          class="kn-nav-section-toggle"
          data-kn-toggle-zone="${escapeHtml(id)}"
          aria-expanded="${collapsed ? 'false' : 'true'}"
        >
          <span class="kn-zone-chevron" aria-hidden="true">${renderIcon(collapsed ? 'chevron-right' : 'chevron-down', { size: 12 })}</span>
          <span class="kn-nav-section-label">${escapeHtml(label)}</span>
          <span class="kn-zone-count">${count}</span>
        </button>
        ${addActionAttr ? `<button type="button" class="kn-section-add-btn" ${addActionAttr} aria-label="New page in ${escapeHtml(label)}" title="New page in ${escapeHtml(label)}">${renderIcon('plus', { size: 12 })}</button>` : ''}
      </div>
    `;
  };

  // 1. Project Pages (nested)
  const projCollapsed = collapsedSections.has('project');
  const projectSectionHtml = `
    <div class="kn-nav-section" data-kn-section="project">
      ${renderSectionHeader(
        'project',
        tree.projectPages.label,
        tree.projectPages.count,
        `data-kn-new-child-parent="${escapeHtml(tree.projectPages.baseDir)}"`
      )}
      ${
        projCollapsed
          ? ''
          : `<div class="kn-nav-section-body">${
              tree.projectPages.nodes.length === 0
                ? '<div class="kn-tree-empty muted small">No project pages yet</div>'
                : renderNestedTreeNodesHtml(tree.projectPages.nodes, {
                    selectedPath: knState.selectedPath,
                    collapsedFolders,
                  })
            }</div>`
      }
    </div>
  `;

  // 2. Daily Journal (newest first)
  const dailyCollapsed = collapsedSections.has('daily');
  const dailySectionHtml = `
    <div class="kn-nav-section" data-kn-section="daily">
      ${renderSectionHeader(
        'daily',
        tree.dailyJournal.label,
        tree.dailyJournal.count,
        'data-kn-action="daily-note"'
      )}
      ${
        dailyCollapsed
          ? ''
          : `<div class="kn-nav-section-body">${
              tree.dailyJournal.notes.length === 0
                ? '<div class="kn-tree-empty muted small">No daily entries</div>'
                : tree.dailyJournal.notes
                    .map((n) => {
                      const isActive = n.path === knState.selectedPath;
                      return `
                        <button
                          type="button"
                          class="kn-tree-item${isActive ? ' active' : ''}${n.stale ? ' is-stale' : ''}"
                          data-kn-open-note="${escapeHtml(n.path)}"
                          title="${escapeHtml(n.path)}"
                        >
                          <span class="kn-tree-item-label">${escapeHtml(n.title)}</span>
                          ${n.stale ? `<span class="kn-stale-dot" title="${escapeHtml(n.staleReason || 'Stale')}">stale</span>` : ''}
                        </button>
                      `;
                    })
                    .join('')
            }</div>`
      }
    </div>
  `;

  // 3. Shared Docs (nested)
  const sharedCollapsed = collapsedSections.has('shared');
  const sharedSectionHtml = `
    <div class="kn-nav-section" data-kn-section="shared">
      ${renderSectionHeader(
        'shared',
        tree.sharedDocs.label,
        tree.sharedDocs.count,
        'data-kn-new-child-parent="_shared/"'
      )}
      ${
        sharedCollapsed
          ? ''
          : `<div class="kn-nav-section-body">${
              tree.sharedDocs.nodes.length === 0
                ? '<div class="kn-tree-empty muted small">No shared docs</div>'
                : renderNestedTreeNodesHtml(tree.sharedDocs.nodes, {
                    selectedPath: knState.selectedPath,
                    collapsedFolders,
                  })
            }</div>`
      }
    </div>
  `;

  // 4. Collapsed-by-default Agent Maps & Views footer
  const av = tree.agentViews;
  const agentViewsFooterHtml = `
    <details class="kn-agent-views-footer" data-kn-agent-views="1"${knState.agentViewsOpen ? ' open' : ''}>
      <summary class="kn-agent-views-summary">
        <span class="kn-agent-views-title">${escapeHtml(av.label)}</span>
        <span class="kn-zone-count">${av.count}</span>
      </summary>
      <div class="kn-agent-views-body">
        <button
          type="button"
          class="kn-tree-item kn-graph-nav-btn${knState.centerMode === 'global-graph' ? ' active' : ''}"
          data-kn-action="toggle-global-graph"
          aria-pressed="${knState.centerMode === 'global-graph' ? 'true' : 'false'}"
        >
          <span aria-hidden="true">${renderIcon('map', { size: 13 })}</span>
          <span class="kn-tree-item-label">Open Knowledge Graph</span>
        </button>
        ${
          av.views.length > 0
            ? `
              <div class="kn-agent-subhead">Views (.base &amp; .canvas)</div>
              ${av.views
                .map(
                  (f) => `
                    <button type="button" class="kn-tree-item${f.path === knState.selectedPath ? ' active' : ''}" data-kn-open-note="${escapeHtml(f.path)}" title="${escapeHtml(f.path)}">
                      <span class="kn-ext-pill is-${escapeHtml(f.ext)}">.${escapeHtml(f.ext)}</span>
                      <span class="kn-tree-item-label">${escapeHtml(f.name)}</span>
                    </button>
                  `
                )
                .join('')}
            `
            : ''
        }
        ${
          av.agentNotes.length > 0
            ? `
              <div class="kn-agent-subhead">Agent Wiki <span class="kn-ro-badge">RO</span></div>
              ${av.agentNotes
                .map(
                  (n) => `
                    <button type="button" class="kn-tree-item${n.path === knState.selectedPath ? ' active' : ''}" data-kn-open-note="${escapeHtml(n.path)}" title="${escapeHtml(n.path)}">
                      <span class="kn-tree-item-label">${escapeHtml(n.title)}</span>
                    </button>
                  `
                )
                .join('')}
            `
            : ''
        }
        ${
          av.handoffNotes.length > 0
            ? `
              <div class="kn-agent-subhead">Handoff Projections <span class="kn-ro-badge">RO</span></div>
              ${av.handoffNotes
                .map(
                  (n) => `
                    <button type="button" class="kn-tree-item${n.path === knState.selectedPath ? ' active' : ''}" data-kn-open-note="${escapeHtml(n.path)}" title="${escapeHtml(n.path)}">
                      <span class="kn-tree-item-label">${escapeHtml(n.title)}</span>
                    </button>
                  `
                )
                .join('')}
            `
            : ''
        }
      </div>
    </details>
  `;

  const mobileOpen = Boolean(knState.mobilePagesOpen);
  return `
    <aside
      class="kn-left-rail${mobileOpen ? ' is-mobile-open' : ''}"
      id="knowledgeLeftRail"
      data-kn-left-rail="1"
      aria-label="Page Tree"
    >
      <div class="kn-mobile-drawer-head">
        <span class="kn-mobile-drawer-title">Pages</span>
        <button
          type="button"
          class="icon-btn kn-mobile-drawer-close"
          data-kn-action="close-mobile-pages"
          aria-label="Close pages drawer"
          title="Close (Esc)"
        >${renderIcon('x', { size: 15 })}</button>
      </div>
      <div class="kn-rail-top">
        <div class="kn-search-box">
          <input
            type="search"
            class="kn-search-input"
            id="knowledgeSearchInput"
            data-kn-search-input="1"
            value="${escapeHtml(knState.searchQuery)}"
            placeholder="Search pages…"
            aria-label="Search knowledge pages"
          />
          <button type="button" class="kn-kbd-btn" data-kn-action="open-switcher" title="Quick Switcher (⌘O / Ctrl+O)">⌘O</button>
        </div>
        <div class="kn-rail-primary-actions">
          <button type="button" class="btn btn-primary btn-xs kn-new-page-cta" data-kn-action="new-note" title="Create a new page">+ New Page</button>
          <button type="button" class="btn btn-ghost btn-xs" data-kn-action="daily-note" title="Open or create today's Daily Journal entry">Daily</button>
          ${
            tree.staleCount > 0 || knState.staleOnly
              ? `<button
                  type="button"
                  class="btn btn-ghost btn-xs kn-stale-filter-btn${knState.staleOnly ? ' active' : ''}"
                  data-kn-action="toggle-stale"
                  aria-pressed="${knState.staleOnly ? 'true' : 'false'}"
                  title="Filter stale pages"
                >Stale (${tree.staleCount})</button>`
              : ''
          }
        </div>
        ${renderNewPageFormHtml(knState, { activeProject })}
        ${activeFilterBarHtml}
      </div>
      <div class="kn-rail-scroll">
        ${searchResultsHtml}
        ${projectSectionHtml}
        ${dailySectionHtml}
        ${sharedSectionHtml}
      </div>
      ${agentViewsFooterHtml}
    </aside>
  `;
}

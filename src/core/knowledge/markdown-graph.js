import crypto from 'node:crypto';

/**
 * Zero-dependency pure-ESM Markdown Knowledge Graph Parser (FEAT-115).
 * Parses YAML frontmatter, [[wikilinks]], ![[embeds]], non-numeric #tags,
 * Handoff item mentions (FEAT-* / BUG-*), and typed frontmatter relations.
 */

export const KNOWLEDGE_ZONES = Object.freeze([
  'daily',
  'shared',
  'project',
  'agent',
  'handoff',
  'other',
]);

export const GRAPH_NODE_KINDS = Object.freeze([
  'note',
  'item',
  'tag',
  'code',
  'project',
  'unresolved',
]);

export const TYPED_RELATION_KEYS = Object.freeze([
  'implements',
  'depends_on',
  'blocks',
  'supersedes',
  'relates_to',
  'documents_code',
]);

export const RELATION_DEFAULT_WEIGHTS = Object.freeze({
  implements: 1.5,
  depends_on: 1.4,
  blocks: 1.4,
  supersedes: 1.3,
  documents_code: 1.3,
  embed: 1.2,
  mentions_item: 1.1,
  relates_to: 1.0,
  wikilink: 1.0,
  tagged: 0.6,
});

const UNSAFE_YAML_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ITEM_ID_EXACT_RE = /^(FEAT|BUG)-\d+$/i;
const ITEM_MENTION_RE = /\b(FEAT|BUG)-(\d+)\b/gi;
const EMBED_RE = /!\[\[([^\]\r\n]+)\]\]/g;
const WIKILINK_RE = /(?<!!)\[\[([^\]\r\n]+)\]\]/g;
// Non-numeric #tag: must start with a letter, preceded by start-of-string or non-word/non-URL separator.
const TAG_RE = /(?:^|[\s([{\-,;:])#([A-Za-z][A-Za-z0-9_/-]*)/g;

function createHttpError(status, message, code = '') {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

/**
 * Deterministic SHA-256 hex digest for note revisions and graph node content_sha.
 */
export function computeContentSha(content) {
  return crypto
    .createHash('sha256')
    .update(String(content ?? ''), 'utf8')
    .digest('hex');
}

/**
 * Normalize a vault-relative POSIX path and reject traversal / absolute / NUL paths.
 * When `strict` is true, throws an HTTP 400 error on invalid input.
 */
export function normalizeVaultPath(rawPath, { strict = false } = {}) {
  const input = String(rawPath ?? '').trim();
  if (!input) {
    if (strict) throw createHttpError(400, 'note_path is required.', 'INVALID_NOTE_PATH');
    return '';
  }
  if (input.includes('\0') || input.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(input)) {
    if (strict) {
      throw createHttpError(
        400,
        `Invalid vault path "${input}": must be a relative path inside the vault.`,
        'INVALID_NOTE_PATH'
      );
    }
    return '';
  }
  const normalized = input.replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '');
  const segments = normalized.split('/');
  const clean = [];
  for (const seg of segments) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (strict) {
        throw createHttpError(
          400,
          `Invalid vault path "${input}": path traversal ("..") is forbidden.`,
          'INVALID_NOTE_PATH'
        );
      }
      return '';
    }
    clean.push(seg);
  }
  const result = clean.join('/');
  if (!result && strict) {
    throw createHttpError(400, 'note_path is required.', 'INVALID_NOTE_PATH');
  }
  return result;
}

/**
 * Infer vault zone and project slug from a vault-relative path:
 * - _daily/...          -> { zone: 'daily', project: '' }
 * - _shared/...         -> { zone: 'shared', project: '' }
 * - projects/<slug>/... -> { zone: 'project', project: '<slug>' }
 * - _agent/<slug>/...   -> { zone: 'agent', project: '<slug>' }
 * - _handoff/<slug>/... -> { zone: 'handoff', project: '<slug>' }
 * - otherwise           -> { zone: 'other', project: '' }
 */
export function inferVaultZoneAndProject(vaultPath) {
  const clean = normalizeVaultPath(vaultPath);
  if (!clean) return { zone: 'other', project: '' };
  const parts = clean.split('/');
  const root = parts[0];
  if (root === '_daily') return { zone: 'daily', project: '' };
  if (root === '_shared') return { zone: 'shared', project: '' };
  if (root === 'projects' && parts.length >= 2 && parts[1]) {
    return { zone: 'project', project: parts[1] };
  }
  if (root === '_agent' && parts.length >= 2 && parts[1]) {
    return { zone: 'agent', project: parts[1] };
  }
  if (root === '_handoff' && parts.length >= 2 && parts[1]) {
    return { zone: 'handoff', project: parts[1] };
  }
  return { zone: 'other', project: '' };
}

function stripInlineYamlComment(raw) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && raw[i - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
      return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function splitFlowList(inner) {
  const items = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let bracketDepth = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
    } else if (ch === '"' && !inSingle && inner[i - 1] !== '\\') {
      inDouble = !inDouble;
      current += ch;
    } else if (!inSingle && !inDouble && ch === '[') {
      bracketDepth += 1;
      current += ch;
    } else if (!inSingle && !inDouble && ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      current += ch;
    } else if (!inSingle && !inDouble && bracketDepth === 0 && ch === ',') {
      const trimmed = current.trim();
      if (trimmed) items.push(parseYamlScalar(trimmed));
      current = '';
    } else {
      current += ch;
    }
  }
  const tail = current.trim();
  if (tail) items.push(parseYamlScalar(tail));
  return items;
}

function parseYamlScalar(raw) {
  const cleaned = stripInlineYamlComment(String(raw ?? '')).trim();
  if (!cleaned) return '';
  if (cleaned === 'null' || cleaned === '~') return null;
  if (cleaned === 'true') return true;
  if (cleaned === 'false') return false;

  if (cleaned.startsWith('"') && cleaned.endsWith('"') && cleaned.length >= 2) {
    const inner = cleaned.slice(1, -1);
    return inner.replace(/\\(["\\ntr])/g, (_, esc) => {
      if (esc === 'n') return '\n';
      if (esc === 't') return '\t';
      if (esc === 'r') return '\r';
      return esc;
    });
  }
  if (cleaned.startsWith("'") && cleaned.endsWith("'") && cleaned.length >= 2) {
    return cleaned.slice(1, -1).replace(/''/g, "'");
  }
  if (cleaned.startsWith('[') && cleaned.endsWith(']')) {
    const inner = cleaned.slice(1, -1).trim();
    if (!inner) return [];
    return splitFlowList(inner);
  }
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(cleaned)) {
    const num = Number(cleaned);
    if (Number.isFinite(num)) return num;
  }
  return cleaned;
}

function parseYamlBlockLines(lines, startIdx = 0, baseIndent = 0) {
  const obj = {};
  let i = startIdx;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      i += 1;
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (indent < baseIndent) break;

    const kvMatch = line.slice(indent).match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!kvMatch) {
      i += 1;
      continue;
    }
    const key = kvMatch[1];
    const rawVal = stripInlineYamlComment(kvMatch[2]).trim();
    i += 1;
    const isUnsafeKey = UNSAFE_YAML_KEYS.has(key);
    const assignKey = (val) => {
      if (!isUnsafeKey) obj[key] = val;
    };

    if (rawVal === '|' || rawVal === '>') {
      // Block scalar
      const folded = rawVal === '>';
      const scalarLines = [];
      let blockIndent = null;
      while (i < lines.length) {
        const nextLine = lines[i];
        if (!nextLine.trim()) {
          scalarLines.push('');
          i += 1;
          continue;
        }
        const nextIndent = nextLine.length - nextLine.trimStart().length;
        if (nextIndent <= indent) break;
        if (blockIndent === null) blockIndent = nextIndent;
        scalarLines.push(nextLine.slice(Math.min(blockIndent, nextIndent)));
        i += 1;
      }
      assignKey(
        folded
          ? scalarLines.join(' ').replace(/\s+/g, ' ').trim()
          : scalarLines.join('\n').trimEnd()
      );
      continue;
    }

    if (rawVal !== '') {
      assignKey(parseYamlScalar(rawVal));
      continue;
    }

    // Look ahead for block sequence or nested mapping
    let lookIdx = i;
    while (lookIdx < lines.length) {
      const lt = lines[lookIdx].trim();
      if (lt && !lt.startsWith('#')) break;
      lookIdx += 1;
    }
    if (lookIdx >= lines.length) {
      assignKey('');
      continue;
    }

    const nextLine = lines[lookIdx];
    const nextIndent = nextLine.length - nextLine.trimStart().length;
    const nextTrimmed = nextLine.trim();

    if (nextIndent > indent && nextTrimmed.startsWith('-')) {
      const arr = [];
      i = lookIdx;
      while (i < lines.length) {
        const cur = lines[i];
        const curTrimmed = cur.trim();
        if (!curTrimmed || curTrimmed.startsWith('#')) {
          i += 1;
          continue;
        }
        const curIndent = cur.length - cur.trimStart().length;
        if (curIndent < nextIndent) break;
        if (curIndent === nextIndent && /^-\s*/.test(curTrimmed)) {
          const itemRaw = curTrimmed.replace(/^-\s*/, '');
          arr.push(parseYamlScalar(itemRaw));
          i += 1;
        } else {
          break;
        }
      }
      assignKey(arr);
    } else if (nextIndent === indent && /^-\s+/.test(nextTrimmed)) {
      // Dash-aligned YAML sequence (indent == key indent)
      const arr = [];
      i = lookIdx;
      while (i < lines.length) {
        const cur = lines[i];
        const curTrimmed = cur.trim();
        if (!curTrimmed || curTrimmed.startsWith('#')) {
          i += 1;
          continue;
        }
        const curIndent = cur.length - cur.trimStart().length;
        if (curIndent !== indent || !/^-\s+/.test(curTrimmed)) break;
        arr.push(parseYamlScalar(curTrimmed.replace(/^-\s+/, '')));
        i += 1;
      }
      assignKey(arr);
    } else if (nextIndent > indent && /^[A-Za-z0-9_.-]+\s*:/.test(nextTrimmed)) {
      const nested = parseYamlBlockLines(lines, lookIdx, nextIndent);
      assignKey(nested.value);
      i = nested.nextIndex;
    } else {
      assignKey('');
    }
  }

  return { value: obj, nextIndex: i };
}

/**
 * Parse YAML frontmatter block at the start of a Markdown document.
 */
export function parseYamlFrontmatter(markdown) {
  const text = String(markdown ?? '').replace(/^\uFEFF/, '');
  const normalized = text.replace(/\r\n/g, '\n');
  if (!/^---[ \t]*\n/.test(normalized)) {
    return { frontmatter: {}, body: normalized, hasFrontmatter: false, rawFrontmatter: '' };
  }

  const lines = normalized.split('\n');
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) {
    return { frontmatter: {}, body: normalized, hasFrontmatter: false, rawFrontmatter: '' };
  }

  const fmLines = lines.slice(1, closeIdx);
  const rawFrontmatter = fmLines.join('\n');
  const parsed = parseYamlBlockLines(fmLines, 0, 0).value;
  const body = lines.slice(closeIdx + 1).join('\n');

  return {
    frontmatter: parsed,
    body,
    hasFrontmatter: true,
    rawFrontmatter,
  };
}

/**
 * Mask fenced code blocks and inline code spans so body extractors never treat
 * code samples as wikilinks, embeds, tags, or item mentions.
 */
function stripCodeRegions(markdownBody) {
  const lines = String(markdownBody ?? '').split('\n');
  const out = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (!inFence) {
      const openMatch = trimmed.match(/^(`{3,}|~{3,})/);
      if (openMatch) {
        inFence = true;
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        out.push('');
        continue;
      }
      // Strip inline code spans (`...` or ``...``)
      out.push(line.replace(/(`+)([^`]*?)\1/g, ' '));
    } else {
      const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(trimmed)) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      out.push('');
    }
  }
  return out.join('\n');
}

function parseLinkTargetSpec(rawInner) {
  const inner = String(rawInner ?? '').trim();
  if (!inner) return null;
  let targetPart = inner;
  let alias = '';
  const pipeIdx = inner.indexOf('|');
  if (pipeIdx !== -1) {
    targetPart = inner.slice(0, pipeIdx).trim();
    alias = inner.slice(pipeIdx + 1).trim();
  }
  let heading = '';
  const hashIdx = targetPart.indexOf('#');
  if (hashIdx !== -1) {
    heading = targetPart.slice(hashIdx + 1).trim();
    targetPart = targetPart.slice(0, hashIdx).trim();
  }
  if (!targetPart && !heading) return null;
  return {
    raw: inner,
    target: targetPart,
    heading,
    alias,
  };
}

function extractTitleFromBody(body, vaultPath) {
  const headingMatch = String(body ?? '').match(/^\s*#\s+(.+?)\s*$/m);
  if (headingMatch && headingMatch[1]) {
    return headingMatch[1].replace(/\s+#+\s*$/, '').trim();
  }
  const cleanPath = normalizeVaultPath(vaultPath);
  if (!cleanPath) return '';
  const base = cleanPath.split('/').pop() || '';
  return base.replace(/\.md$/i, '');
}

function toStringArray(value) {
  if (Array.isArray(value)) {
    return value.map((v) => String(v ?? '').trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  return [];
}

function unwrapWikilinkSyntax(raw) {
  const s = String(raw ?? '').trim();
  const match = s.match(/^!?\[\[([^\]]+)\]\]$/);
  if (!match) return s;
  const spec = parseLinkTargetSpec(match[1]);
  return spec?.target || s;
}

function normalizeTagToken(rawTag) {
  const clean = String(rawTag ?? '')
    .trim()
    .replace(/^#+/, '')
    .toLowerCase();
  if (!clean) return '';
  // Require at least one ASCII letter and valid tag characters (rejects purely numeric #123)
  if (!/^[a-z][a-z0-9_/-]*$/.test(clean)) return '';
  return clean;
}

/**
 * Parse a Markdown knowledge note into frontmatter, body, links, embeds, tags,
 * item mentions, and typed frontmatter relations.
 */
export function parseMarkdownNote(markdown, { path: notePath = '', project = '', zone = '' } = {}) {
  const rawText = String(markdown ?? '');
  const cleanPath = normalizeVaultPath(notePath);
  const { frontmatter, body, hasFrontmatter } = parseYamlFrontmatter(rawText);
  const inferred = inferVaultZoneAndProject(cleanPath);

  const fmZone = String(frontmatter.zone ?? '').trim().toLowerCase();
  const resolvedZone =
    (KNOWLEDGE_ZONES.includes(zone) && zone) ||
    (KNOWLEDGE_ZONES.includes(fmZone) && fmZone) ||
    inferred.zone;

  const resolvedProject =
    String(project || frontmatter.project || inferred.project || '').trim();

  const resolvedTitle =
    String(frontmatter.title ?? '').trim() || extractTitleFromBody(body, cleanPath);

  const revSha = computeContentSha(rawText);
  const lastVerifiedCommit = String(
    frontmatter.last_verified_commit ?? frontmatter.lastVerifiedCommit ?? ''
  ).trim();

  const scannableBody = stripCodeRegions(body);

  // 1. Embeds: ![[...]]
  const embeds = [];
  const seenEmbeds = new Set();
  EMBED_RE.lastIndex = 0;
  let m;
  while ((m = EMBED_RE.exec(scannableBody)) !== null) {
    const spec = parseLinkTargetSpec(m[1]);
    if (!spec || !spec.target) continue;
    const key = `${spec.target}#${spec.heading}`;
    if (seenEmbeds.has(key)) continue;
    seenEmbeds.add(key);
    embeds.push(spec);
  }

  // 2. Wikilinks: [[...]] (excluding embeds)
  const wikilinks = [];
  const seenLinks = new Set();
  WIKILINK_RE.lastIndex = 0;
  while ((m = WIKILINK_RE.exec(scannableBody)) !== null) {
    const spec = parseLinkTargetSpec(m[1]);
    if (!spec || !spec.target) continue;
    const key = `${spec.target}#${spec.heading}`;
    if (seenLinks.has(key)) continue;
    seenLinks.add(key);
    wikilinks.push(spec);
  }

  // 3. Tags: frontmatter tags + non-numeric body #tags
  const tagSet = new Set();
  for (const fmTag of toStringArray(frontmatter.tags)) {
    for (const piece of fmTag.split(/[\s,]+/)) {
      const norm = normalizeTagToken(piece);
      if (norm) tagSet.add(norm);
    }
  }
  TAG_RE.lastIndex = 0;
  while ((m = TAG_RE.exec(scannableBody)) !== null) {
    const norm = normalizeTagToken(m[1]);
    if (norm) tagSet.add(norm);
  }
  const tags = Array.from(tagSet);

  // 4. Handoff Item mentions: FEAT-*, BUG-* (body + frontmatter.items / frontmatter.id)
  const mentionSet = new Set();
  for (const rawItem of [
    ...toStringArray(frontmatter.items),
    ...(typeof frontmatter.id === 'string' ? [frontmatter.id] : []),
  ]) {
    const cleanItem = unwrapWikilinkSyntax(rawItem).trim();
    if (ITEM_ID_EXACT_RE.test(cleanItem)) {
      mentionSet.add(cleanItem.toUpperCase());
    }
  }
  ITEM_MENTION_RE.lastIndex = 0;
  while ((m = ITEM_MENTION_RE.exec(scannableBody)) !== null) {
    mentionSet.add(`${m[1].toUpperCase()}-${m[2]}`);
  }
  const itemMentions = Array.from(mentionSet);

  // 5. Typed frontmatter relations (top-level or nested under frontmatter.relations)
  const typedRelations = [];
  const seenTyped = new Set();
  const relSources = [frontmatter];
  if (
    frontmatter.relations &&
    typeof frontmatter.relations === 'object' &&
    !Array.isArray(frontmatter.relations)
  ) {
    relSources.push(frontmatter.relations);
  }

  for (const source of relSources) {
    for (const relType of TYPED_RELATION_KEYS) {
      const values = toStringArray(source[relType]);
      for (const rawVal of values) {
        const target = unwrapWikilinkSyntax(rawVal);
        if (!target) continue;
        const dedupeKey = `${relType}::${target}`;
        if (seenTyped.has(dedupeKey)) continue;
        seenTyped.add(dedupeKey);
        typedRelations.push({
          rel_type: relType,
          target,
          raw: rawVal,
        });
      }
    }
  }

  return {
    path: cleanPath,
    zone: resolvedZone,
    project: resolvedProject,
    title: resolvedTitle,
    frontmatter,
    hasFrontmatter,
    body,
    raw: rawText,
    rev_sha: revSha,
    last_verified_commit: lastVerifiedCommit,
    wikilinks,
    embeds,
    tags,
    itemMentions,
    typedRelations,
  };
}

function defaultResolveWikilink(target, { currentProject = '' } = {}) {
  const clean = String(target ?? '').trim();
  if (!clean) return { id: '', kind: 'unresolved', path: '', title: '' };
  if (ITEM_ID_EXACT_RE.test(clean)) {
    const upper = clean.toUpperCase();
    return { id: `item:${upper}`, kind: 'item', path: '', title: upper };
  }
  const normalized = normalizeVaultPath(clean.endsWith('.md') ? clean : `${clean}.md`);
  if (normalized) {
    const inferred = inferVaultZoneAndProject(normalized);
    return {
      id: `note:${normalized}`,
      kind: 'note',
      path: normalized,
      project: inferred.project || currentProject,
      title: extractTitleFromBody('', normalized),
    };
  }
  return {
    id: `unresolved:${clean.toLowerCase()}`,
    kind: 'unresolved',
    path: clean,
    project: currentProject,
    title: clean,
  };
}

function buildBodyExcerpt(body, maxChars = 600) {
  const collapsed = String(body ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return collapsed.length > maxChars ? collapsed.slice(0, maxChars) : collapsed;
}

/**
 * Convert a parsed note into DB-ready `knowledge_notes`, primary `graph_nodes`,
 * stub target `graph_nodes`, and weighted `graph_edges`.
 */
export function buildNoteGraphProjection(parsedNote, { resolveWikilink = null } = {}) {
  const parsed =
    parsedNote && typeof parsedNote === 'object' && parsedNote.rev_sha
      ? parsedNote
      : parseMarkdownNote(parsedNote?.body ?? '', {
          path: parsedNote?.path ?? '',
          project: parsedNote?.project ?? '',
          zone: parsedNote?.zone ?? '',
        });

  const notePath = normalizeVaultPath(parsed.path, { strict: true });
  const srcId = `note:${notePath}`;
  const resolver =
    typeof resolveWikilink === 'function' ? resolveWikilink : defaultResolveWikilink;

  const note = {
    path: notePath,
    zone: KNOWLEDGE_ZONES.includes(parsed.zone) ? parsed.zone : 'other',
    project: String(parsed.project || '').trim(),
    title: String(parsed.title || '').trim(),
    frontmatter:
      parsed.frontmatter && typeof parsed.frontmatter === 'object' && !Array.isArray(parsed.frontmatter)
        ? parsed.frontmatter
        : {},
    body: String(parsed.raw ?? parsed.body ?? ''),
    rev_sha: parsed.rev_sha || computeContentSha(parsed.raw ?? parsed.body ?? ''),
    last_verified_commit: String(parsed.last_verified_commit || '').trim(),
  };

  const node = {
    id: srcId,
    kind: 'note',
    project: note.project,
    title: note.title,
    path: note.path,
    content_sha: note.rev_sha,
    body_excerpt: buildBodyExcerpt(parsed.body ?? note.body),
    metadata: {
      zone: note.zone,
      tags: Array.isArray(parsed.tags) ? parsed.tags : [],
      last_verified_commit: note.last_verified_commit,
    },
  };

  const targetNodeMap = new Map();
  const edgeMap = new Map();

  const registerTarget = (targetNode) => {
    if (!targetNode?.id || targetNode.id === srcId) return;
    if (!targetNodeMap.has(targetNode.id)) {
      targetNodeMap.set(targetNode.id, {
        id: targetNode.id,
        kind: GRAPH_NODE_KINDS.includes(targetNode.kind) ? targetNode.kind : 'unresolved',
        project: String(targetNode.project || '').trim(),
        title: String(targetNode.title || targetNode.id).trim(),
        path: String(targetNode.path || '').trim(),
        content_sha: String(targetNode.content_sha || '').trim(),
        body_excerpt: '',
        metadata: targetNode.metadata && typeof targetNode.metadata === 'object' ? targetNode.metadata : {},
      });
    }
  };

  const addEdge = (dstNode, relType, provenance = 'parser') => {
    if (!dstNode?.id || dstNode.id === srcId) return;
    registerTarget(dstNode);
    const key = `${srcId}::${dstNode.id}::${relType}`;
    const weight = RELATION_DEFAULT_WEIGHTS[relType] ?? 1.0;
    if (!edgeMap.has(key)) {
      edgeMap.set(key, {
        src_id: srcId,
        dst_id: dstNode.id,
        rel_type: relType,
        weight,
        provenance,
      });
    }
  };

  for (const link of parsed.wikilinks || []) {
    const resolved = resolver(link.target, {
      currentPath: notePath,
      currentProject: note.project,
      relType: 'wikilink',
    });
    addEdge(resolved, 'wikilink', 'parser');
  }

  for (const embed of parsed.embeds || []) {
    const resolved = resolver(embed.target, {
      currentPath: notePath,
      currentProject: note.project,
      relType: 'embed',
    });
    addEdge(resolved, 'embed', 'parser');
  }

  for (const tag of parsed.tags || []) {
    addEdge(
      {
        id: `tag:${tag}`,
        kind: 'tag',
        project: '',
        title: `#${tag}`,
        path: '',
      },
      'tagged',
      'parser'
    );
  }

  for (const itemId of parsed.itemMentions || []) {
    addEdge(
      {
        id: `item:${itemId}`,
        kind: 'item',
        project: note.project,
        title: itemId,
        path: '',
      },
      'mentions_item',
      'parser'
    );
  }

  for (const rel of parsed.typedRelations || []) {
    let dstNode;
    if (rel.rel_type === 'documents_code') {
      const cleanCodePath = normalizeVaultPath(rel.target) || rel.target;
      const codePrefix = note.project ? `${note.project}:` : '';
      dstNode = {
        id: `code:${codePrefix}${cleanCodePath}`,
        kind: 'code',
        project: note.project,
        title: cleanCodePath,
        path: cleanCodePath,
      };
    } else if (ITEM_ID_EXACT_RE.test(rel.target)) {
      const upper = rel.target.toUpperCase();
      dstNode = {
        id: `item:${upper}`,
        kind: 'item',
        project: note.project,
        title: upper,
        path: '',
      };
    } else {
      dstNode = resolver(rel.target, {
        currentPath: notePath,
        currentProject: note.project,
        relType: rel.rel_type,
      });
    }
    addEdge(dstNode, rel.rel_type, 'frontmatter');
  }

  return {
    note,
    node,
    targetNodes: Array.from(targetNodeMap.values()),
    edges: Array.from(edgeMap.values()),
  };
}

/**
 * Pure-ESM unified diff patch applicator for `note_update` proposals that supply `patch`
 * instead of full replacement `content`. Throws HTTP 409 if any hunk does not match.
 */
export function applyUnifiedPatch(originalText, patchText) {
  const sourceLines = String(originalText ?? '').replace(/\r\n/g, '\n').split('\n');
  const patchLines = String(patchText ?? '').replace(/\r\n/g, '\n').split('\n');

  const hunks = [];
  let idx = 0;
  while (idx < patchLines.length) {
    const header = patchLines[idx].match(/^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/);
    if (!header) {
      idx += 1;
      continue;
    }
    const oldStart = Math.max(1, Number(header[1]));
    const oldCount = header[2] !== undefined ? Number(header[2]) : 1;
    const newCount = header[4] !== undefined ? Number(header[4]) : 1;
    const hunkLines = [];
    let seenOld = 0;
    let seenNew = 0;
    idx += 1;
    while (idx < patchLines.length && !patchLines[idx].startsWith('@@')) {
      const line = patchLines[idx];
      if (line.startsWith(' ')) {
        hunkLines.push(line);
        seenOld += 1;
        seenNew += 1;
      } else if (line.startsWith('-')) {
        hunkLines.push(line);
        seenOld += 1;
      } else if (line.startsWith('+')) {
        hunkLines.push(line);
        seenNew += 1;
      } else if (line === '\\ No newline at end of file') {
        // ignore marker
      } else if (line === '') {
        // Empty line inside hunk bounds represents a blank context line (editors often strip trailing space)
        if (seenOld < oldCount && seenNew < newCount) {
          hunkLines.push(' ');
          seenOld += 1;
          seenNew += 1;
        }
      } else {
        break;
      }
      idx += 1;
    }
    hunks.push({ oldStart, lines: hunkLines });
  }

  if (hunks.length === 0) {
    throw createHttpError(400, 'Invalid unified diff patch: no @@ hunks found.', 'INVALID_PATCH');
  }

  const out = [];
  let cursor = 0;
  for (const hunk of hunks) {
    const targetIdx = hunk.oldStart - 1;
    if (targetIdx < cursor || targetIdx > sourceLines.length) {
      throw createHttpError(
        409,
        `Patch hunk at line ${hunk.oldStart} cannot be applied cleanly.`,
        'PATCH_APPLY_CONFLICT'
      );
    }
    while (cursor < targetIdx) {
      out.push(sourceLines[cursor]);
      cursor += 1;
    }
    for (const hLine of hunk.lines) {
      const prefix = hLine[0];
      const text = hLine.slice(1);
      if (prefix === ' ') {
        if (sourceLines[cursor] !== text) {
          throw createHttpError(
            409,
            `Patch context mismatch at line ${cursor + 1}.`,
            'PATCH_APPLY_CONFLICT'
          );
        }
        out.push(sourceLines[cursor]);
        cursor += 1;
      } else if (prefix === '-') {
        if (sourceLines[cursor] !== text) {
          throw createHttpError(
            409,
            `Patch removal mismatch at line ${cursor + 1}.`,
            'PATCH_APPLY_CONFLICT'
          );
        }
        cursor += 1;
      } else if (prefix === '+') {
        out.push(text);
      }
    }
  }
  while (cursor < sourceLines.length) {
    out.push(sourceLines[cursor]);
    cursor += 1;
  }
  return out.join('\n');
}

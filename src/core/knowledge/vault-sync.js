import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { redactSecrets, REDACT_RULES } from '../failure-triage.js';
import { SECRET_VALUE_PATTERNS } from '../qa/plugins/http-fuzzer.js';
import {
  computeContentSha,
  inferVaultZoneAndProject,
  normalizeVaultPath,
} from './markdown-graph.js';
import { buildRepoCodeGraph } from './code-graph.js';
import { refreshAgentWiki, resolveRepoDefaultBranchHeadSha } from './agent-wiki.js';

/**
 * Leader-Gated Runner Git Vault Syncer & 1-Way `_handoff/` Projection Emitter (FEAT-116).
 *
 * Hard Invariants:
 * - Registered on `createUtilityScheduler` (`src/core/utility-scheduler.js`) as a single-flight,
 *   jittered background job gated by `vault_owner_runner_id` / `knowledge_sync_state` leader lease.
 * - Safe two-way Git loop (`git pull --rebase --autostash`, NEVER force-push).
 * - Preserves human edits on divergence by writing deterministic `<note>.conflict-<timestamp>.md` copies.
 * - Runs linear-time secret scanning via `redactSecrets` / `REDACT_RULES` (`failure-triage.js`) +
 *   `SECRET_VALUE_PATTERNS` (`http-fuzzer.js`) to redact or block secrets strictly BEFORE `git add`.
 * - Emits 1-way `_handoff/` read-only projections (items, plans, Obsidian `.base`, JSON Canvas 1.0 `.canvas`).
 */

export const DEFAULT_VAULT_SYNC_INTERVAL_MS = 60 * 1000;
const DEFAULT_VAULT_LEASE_TTL_SECONDS = 90;
export const VAULT_SYNC_JOB_ID = 'knowledge-vault-sync';

const GIT_TIMEOUT_MS = 25_000;
const INGEST_CHUNK_MAX_NOTES = 200;
const INGEST_CHUNK_MAX_BYTES = 2 * 1024 * 1024;
const SKIP_VAULT_DIRS = new Set(['.git', '.obsidian', '_handoff', 'node_modules', '.trash']);
const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.zip', '.gz', '.tar', '.woff', '.woff2',
]);

function formatConflictTimestamp(nowMs) {
  const d = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now());
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  );
}

/**
 * Compute a deterministic `<stem>.conflict-<YYYYMMDDTHHMMSSZ>.md` vault-relative path
 * that never overwrites an existing conflict copy.
 */
export function buildConflictCopyPath(notePath, { nowMs = Date.now(), vaultDir = '', fsImpl = fs } = {}) {
  const clean = normalizeVaultPath(notePath, { strict: true });
  const ts = formatConflictTimestamp(nowMs);
  const ext = path.posix.extname(clean) || '.md';
  const stem = clean.endsWith(ext) ? clean.slice(0, -ext.length) : clean;

  let candidate = `${stem}.conflict-${ts}${ext}`;
  if (!vaultDir) return candidate;

  let counter = 2;
  while (fsImpl.existsSync(path.join(vaultDir, candidate)) && counter < 1000) {
    candidate = `${stem}.conflict-${ts}-${counter}${ext}`;
    counter += 1;
  }
  return candidate;
}

/**
 * Resolve a vault-relative POSIX path strictly inside `vaultDir`, rejecting traversal
 * and symlink escapes.
 */
function resolveVaultFilePath(vaultDir, rawRelPath, { fsImpl = fs } = {}) {
  const rootAbs = path.resolve(vaultDir);
  const cleanRel = normalizeVaultPath(rawRelPath, { strict: true });
  const absPath = path.resolve(rootAbs, cleanRel);
  if (absPath !== rootAbs && !absPath.startsWith(rootAbs + path.sep)) {
    const err = new Error(`Vault path "${rawRelPath}" escapes vault root.`);
    err.status = 400;
    err.code = 'VAULT_PATH_ESCAPE';
    throw err;
  }
  // Check existing parent/file symlinks if realpathSync is available
  if (typeof fsImpl.realpathSync === 'function' && fsImpl.existsSync(rootAbs)) {
    const realRoot = fsImpl.realpathSync(rootAbs);
    let checkTarget = absPath;
    while (checkTarget !== rootAbs && !fsImpl.existsSync(checkTarget)) {
      checkTarget = path.dirname(checkTarget);
    }
    if (fsImpl.existsSync(checkTarget)) {
      const realTarget = fsImpl.realpathSync(checkTarget);
      if (realTarget !== realRoot && !realTarget.startsWith(realRoot + path.sep)) {
        const err = new Error(`Vault path "${rawRelPath}" resolves outside vault root via symlink.`);
        err.status = 400;
        err.code = 'VAULT_SYMLINK_ESCAPE';
        throw err;
      }
    }
  }
  return { relPath: cleanRel, absPath };
}

/**
 * Linear-time content secret scanner combining `redactSecrets` / `REDACT_RULES` from
 * `src/core/failure-triage.js` and `SECRET_VALUE_PATTERNS` from `src/core/qa/plugins/http-fuzzer.js`.
 */
export function scanVaultContentForSecrets(content) {
  const original = String(content ?? '');
  if (!original) {
    return { hasSecrets: false, redacted: '', matchCount: 0, rulesCount: REDACT_RULES.length };
  }

  let matchCount = 0;
  let working = original;

  // Pass 1: failure-triage.js linear-time REDACT_RULES via redactSecrets
  const afterPrimary = redactSecrets(working);
  if (afterPrimary !== working) {
    for (const { pattern } of REDACT_RULES) {
      const re = new RegExp(pattern.source, pattern.flags);
      const hits = working.match(re);
      if (hits) matchCount += hits.length;
    }
    working = afterPrimary;
  }

  // Pass 2: http-fuzzer.js SECRET_VALUE_PATTERNS (cookies, auth headers, query/env tokens)
  for (const [pattern, replacement] of SECRET_VALUE_PATTERNS) {
    const re = new RegExp(pattern.source, pattern.flags);
    const next = working.replace(re, replacement);
    if (next !== working) {
      const hits = working.match(new RegExp(pattern.source, pattern.flags));
      if (hits) matchCount += hits.length;
      working = next;
    }
  }

  return {
    hasSecrets: working !== original,
    redacted: working,
    matchCount: working !== original ? Math.max(1, matchCount) : 0,
    rulesCount: REDACT_RULES.length + SECRET_VALUE_PATTERNS.length,
  };
}

/**
 * Pre-`git add` secret guard over candidate vault-relative files.
 * - `secretPolicy: 'block'`: excludes any file containing secrets from `stagePaths` and records it in `blockedFiles`.
 * - `secretPolicy: 'redact'` (default): rewrites offending file with redacted content before `git add` and records it in `redactedFiles`.
 */
export function guardVaultFilesBeforeGitAdd(
  vaultDir,
  relPaths = [],
  { secretPolicy = 'redact', fsImpl = fs } = {}
) {
  const policy = String(secretPolicy || 'redact').trim().toLowerCase() === 'block' ? 'block' : 'redact';
  const stagePaths = [];
  const blockedFiles = [];
  const redactedFiles = [];

  for (const rawRel of Array.isArray(relPaths) ? relPaths : []) {
    const rel = normalizeVaultPath(rawRel);
    if (!rel) continue;
    const ext = path.posix.extname(rel).toLowerCase();
    if (BINARY_EXTENSIONS.has(ext)) {
      stagePaths.push(rel);
      continue;
    }
    let absPath;
    try {
      ({ absPath } = resolveVaultFilePath(vaultDir, rel, { fsImpl }));
    } catch {
      continue;
    }
    if (!fsImpl.existsSync(absPath)) continue;
    let stat;
    try {
      stat = fsImpl.statSync(absPath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;

    const rawText = fsImpl.readFileSync(absPath, 'utf8');
    const scan = scanVaultContentForSecrets(rawText);
    if (!scan.hasSecrets) {
      stagePaths.push(rel);
      continue;
    }

    if (policy === 'block') {
      blockedFiles.push({ path: rel, matchCount: scan.matchCount });
      continue;
    }

    fsImpl.writeFileSync(absPath, scan.redacted, 'utf8');
    redactedFiles.push({ path: rel, matchCount: scan.matchCount });
    stagePaths.push(rel);
  }

  return {
    policy,
    stagePaths,
    blockedFiles,
    redactedFiles,
  };
}

function yamlQuote(val) {
  const s = String(val ?? '');
  return JSON.stringify(s);
}

/**
 * Render a deterministic 1-way `_handoff/<slug>/items/<ID>.md` projection note.
 */
function renderHandoffItemNote(item) {
  const labels = Array.isArray(item.labels) ? item.labels.map((l) => String(l).trim()).filter(Boolean) : [];
  const fm = [
    '---',
    `id: ${yamlQuote(item.id)}`,
    `project: ${yamlQuote(item.project || 'general')}`,
    `type: ${yamlQuote(item.type || 'feature')}`,
    `status: ${yamlQuote(item.status || 'todo')}`,
    `priority: ${yamlQuote(item.priority || 'medium')}`,
    `title: ${yamlQuote(item.title || item.id)}`,
    `labels: [${labels.map(yamlQuote).join(', ')}]`,
    ...(item.code_branch ? [`code_branch: ${yamlQuote(item.code_branch)}`] : []),
    ...(item.code_pr ? [`code_pr: ${yamlQuote(item.code_pr)}`] : []),
    ...(item.updated_at ? [`updated_at: ${yamlQuote(item.updated_at)}`] : []),
    'readonly: true',
    'source: "handoff-postgres"',
    '---',
    '',
    `# ${item.id}: ${item.title || ''}`.trimEnd(),
    '',
    String(item.body || '').trim(),
    '',
  ];
  return scanVaultContentForSecrets(fm.join('\n')).redacted;
}

/**
 * Render a deterministic 1-way `_handoff/<slug>/plans/<ID>-<shortId>.md` projection note.
 */
function renderHandoffPlanNote(plan) {
  const fm = [
    '---',
    `proposal_id: ${yamlQuote(plan.id)}`,
    ...(plan.item_id ? [`item_id: ${yamlQuote(plan.item_id)}`] : []),
    `project: ${yamlQuote(plan.project || 'general')}`,
    `status: ${yamlQuote(plan.status || 'pending')}`,
    `title: ${yamlQuote(plan.title || 'Plan')}`,
    ...(plan.created_at ? [`created_at: ${yamlQuote(plan.created_at)}`] : []),
    'readonly: true',
    'source: "handoff-postgres"',
    '---',
    '',
    `# ${plan.title || 'Plan'}`,
    '',
    String(plan.plan_markdown || plan.summary || '').trim(),
    '',
  ];
  return scanVaultContentForSecrets(fm.join('\n')).redacted;
}

/**
 * Emit a valid Obsidian `.base` YAML file (table + cards views, plus optional 1.14+ kanban view).
 */
export function renderObsidianBaseYaml({
  folder = '_handoff',
  includeKanban = false,
} = {}) {
  const cleanFolder = normalizeVaultPath(folder) || '_handoff';
  const lines = [
    'filters:',
    '  and:',
    `    - 'file.inFolder("${cleanFolder}")'`,
    '    - \'file.ext == "md"\'',
    'properties:',
    '  id:',
    '    displayName: ID',
    '  status:',
    '    displayName: Status',
    '  priority:',
    '    displayName: Priority',
    '  type:',
    '    displayName: Type',
    '  project:',
    '    displayName: Project',
    '  updated_at:',
    '    displayName: Updated',
    'views:',
    '  - type: table',
    '    name: Items Table',
    '    order:',
    '      - id',
    '      - file.name',
    '      - status',
    '      - priority',
    '      - type',
    '      - updated_at',
    '  - type: cards',
    '    name: Items Cards',
    '    order:',
    '      - id',
    '      - title',
    '      - status',
    '      - priority',
  ];

  if (includeKanban) {
    lines.push(
      '  - type: kanban',
      '    name: Board (Kanban)',
      '    groupBy:',
      '      property: status',
      '      direction: ASC',
      '    order:',
      '      - id',
      '      - title',
      '      - priority'
    );
  }

  return lines.join('\n') + '\n';
}

function deterministicCanvasId(seed) {
  return crypto.createHash('sha1').update(String(seed)).digest('hex').slice(0, 16);
}

/**
 * Emit a valid JSON Canvas 1.0 (`.canvas`) projection for a project or workspace.
 * Spec: https://jsoncanvas.org/spec/1.0/
 */
export function renderJsonCanvas10({
  title = 'Handoff Overview',
  project = '',
  items = [],
  projects = [],
} = {}) {
  const nodes = [];
  const edges = [];

  const rootId = deterministicCanvasId(`root:${project || 'workspace'}`);
  nodes.push({
    id: rootId,
    type: 'text',
    text: `# ${title}\n\nRead-only Postgres mirror generated by Handoff.`,
    x: 0,
    y: 0,
    width: 360,
    height: 120,
    color: '4',
  });

  if (project) {
    const statusOrder = ['in_progress', 'todo', 'backlog', 'done', 'wont_fix'];
    const byStatus = new Map();
    for (const st of statusOrder) byStatus.set(st, []);
    for (const item of items) {
      const bucket = byStatus.get(item.status) || byStatus.get('todo');
      bucket.push(item);
    }

    let colIdx = 0;
    for (const st of statusOrder) {
      const list = byStatus.get(st) || [];
      if (list.length === 0) continue;
      const colX = colIdx * 360;
      const headerId = deterministicCanvasId(`status:${project}:${st}`);
      nodes.push({
        id: headerId,
        type: 'text',
        text: `## ${st} (${list.length})`,
        x: colX,
        y: 180,
        width: 320,
        height: 70,
        color: st === 'in_progress' ? '3' : st === 'done' ? '4' : '5',
      });
      edges.push({
        id: deterministicCanvasId(`edge:${rootId}:${headerId}`),
        fromNode: rootId,
        toNode: headerId,
        label: st,
      });

      list.slice(0, 30).forEach((item, rowIdx) => {
        const fileRel = `_handoff/${project}/items/${item.id}.md`;
        const itemNodeId = deterministicCanvasId(`item:${project}:${item.id}`);
        nodes.push({
          id: itemNodeId,
          type: 'file',
          file: fileRel,
          x: colX,
          y: 280 + rowIdx * 160,
          width: 320,
          height: 130,
        });
        edges.push({
          id: deterministicCanvasId(`edge:${headerId}:${itemNodeId}`),
          fromNode: headerId,
          toNode: itemNodeId,
        });
      });

      colIdx += 1;
    }
  } else {
    const projectList = Array.isArray(projects) ? projects : [];
    projectList.forEach((proj, idx) => {
      const projNodeId = deterministicCanvasId(`project:${proj.slug}`);
      const projItemsCount = items.filter((i) => i.project === proj.slug).length;
      nodes.push({
        id: projNodeId,
        type: 'text',
        text: `## ${proj.name || proj.slug}\n\nSlug: \`${proj.slug}\`\nItems: ${projItemsCount}`,
        x: (idx % 4) * 360,
        y: 200 + Math.floor(idx / 4) * 180,
        width: 320,
        height: 140,
        color: '5',
      });
      edges.push({
        id: deterministicCanvasId(`edge:${rootId}:${projNodeId}`),
        fromNode: rootId,
        toNode: projNodeId,
      });
    });
  }

  return JSON.stringify({ nodes, edges }, null, 2) + '\n';
}

function listFilesRecursive(dirAbs, baseRel = '', fsImpl = fs) {
  const out = [];
  if (!fsImpl.existsSync(dirAbs)) return out;
  for (const entry of fsImpl.readdirSync(dirAbs, { withFileTypes: true })) {
    if (entry.isSymbolicLink && entry.isSymbolicLink()) continue;
    const rel = baseRel ? `${baseRel}/${entry.name}` : entry.name;
    const abs = path.join(dirAbs, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFilesRecursive(abs, rel, fsImpl));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

/**
 * Emit deterministic 1-way `_handoff/` mirror files (items, plans, `.base`, `.canvas`)
 * and prune stale files strictly within `_handoff/`.
 */
export function emitHandoffProjections(
  vaultDir,
  exportData = {},
  { includeKanban = false, fsImpl = fs } = {}
) {
  const projects = Array.isArray(exportData?.projects) ? exportData.projects : [];
  const items = Array.isArray(exportData?.items) ? exportData.items : [];
  const plans = Array.isArray(exportData?.plans) ? exportData.plans : [];

  const desiredFiles = new Map(); // vault-relative path -> content

  // Workspace-level projections
  desiredFiles.set(
    '_handoff/workspace.base',
    renderObsidianBaseYaml({ folder: '_handoff', includeKanban })
  );
  desiredFiles.set(
    '_handoff/workspace.canvas',
    renderJsonCanvas10({
      title: 'Handoff Workspace',
      projects,
      items,
    })
  );

  const itemsByProject = new Map();
  for (const item of items) {
    const slug = String(item.project || 'general').trim() || 'general';
    if (!itemsByProject.has(slug)) itemsByProject.set(slug, []);
    itemsByProject.get(slug).push(item);
    const safeId = String(item.id || '').replace(/[^A-Za-z0-9._-]/g, '_');
    if (safeId) {
      desiredFiles.set(`_handoff/${slug}/items/${safeId}.md`, renderHandoffItemNote(item));
    }
  }

  for (const plan of plans) {
    const slug = String(plan.project || 'general').trim() || 'general';
    const shortId = String(plan.id || '').slice(0, 8) || 'plan';
    const prefix = plan.item_id
      ? `${String(plan.item_id).replace(/[^A-Za-z0-9._-]/g, '_')}-${shortId}`
      : `plan-${shortId}`;
    desiredFiles.set(`_handoff/${slug}/plans/${prefix}.md`, renderHandoffPlanNote(plan));
  }

  const allProjectSlugs = new Set([
    ...projects.map((p) => String(p.slug || '').trim()).filter(Boolean),
    ...itemsByProject.keys(),
  ]);

  for (const slug of allProjectSlugs) {
    const proj = projects.find((p) => p.slug === slug) || { slug, name: slug };
    const projItems = itemsByProject.get(slug) || [];
    desiredFiles.set(
      `_handoff/${slug}/items.base`,
      renderObsidianBaseYaml({ folder: `_handoff/${slug}/items`, includeKanban })
    );
    desiredFiles.set(
      `_handoff/${slug}/overview.canvas`,
      renderJsonCanvas10({
        title: `${proj.name || slug} Overview`,
        project: slug,
        items: projItems,
      })
    );
  }

  const written = [];
  const removed = [];

  for (const [relPath, content] of desiredFiles.entries()) {
    const { absPath } = resolveVaultFilePath(vaultDir, relPath, { fsImpl });
    let unchanged = false;
    if (fsImpl.existsSync(absPath)) {
      try {
        unchanged = fsImpl.readFileSync(absPath, 'utf8') === content;
      } catch {
        unchanged = false;
      }
    }
    if (!unchanged) {
      fsImpl.mkdirSync(path.dirname(absPath), { recursive: true });
      fsImpl.writeFileSync(absPath, content, 'utf8');
      written.push(relPath);
    }
  }

  // Prune stale files strictly inside `_handoff/`
  const handoffRootAbs = path.join(path.resolve(vaultDir), '_handoff');
  if (fsImpl.existsSync(handoffRootAbs)) {
    const existingHandoffFiles = listFilesRecursive(handoffRootAbs, '_handoff', fsImpl);
    for (const rel of existingHandoffFiles) {
      if (!desiredFiles.has(rel)) {
        const { absPath } = resolveVaultFilePath(vaultDir, rel, { fsImpl });
        try {
          fsImpl.unlinkSync(absPath);
          removed.push(rel);
        } catch {
          // Non-fatal stale cleanup
        }
      }
    }
  }

  return {
    totalGenerated: desiredFiles.size,
    written,
    removed,
  };
}

function runGit(cwd, args, { execFileSyncFn = execFileSync, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  try {
    const stdout = execFileSyncFn('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: String(stdout ?? ''), stderr: '' };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err?.stdout ?? ''),
      stderr: String(err?.stderr ?? err?.message ?? ''),
      status: err?.status ?? 1,
    };
  }
}

function parsePorcelainStatus(porcelainOutput) {
  const modifiedOrUntracked = [];
  const deleted = [];
  const lines = String(porcelainOutput || '').split(/\r?\n/);
  for (const line of lines) {
    if (!line || line.length < 4) continue;
    const xy = line.slice(0, 2);
    let filePart = line.slice(3).trim();
    if (!filePart) continue;
    // Handle rename syntax `old -> new`
    if (filePart.includes(' -> ')) {
      filePart = filePart.split(' -> ').pop().trim();
    }
    // Strip surrounding git quotes if present
    if (filePart.startsWith('"') && filePart.endsWith('"')) {
      try {
        filePart = JSON.parse(filePart);
      } catch {
        filePart = filePart.slice(1, -1);
      }
    }
    const clean = normalizeVaultPath(filePart);
    if (!clean) continue;
    if (xy.includes('D')) {
      deleted.push(clean);
    } else {
      modifiedOrUntracked.push(clean);
    }
  }
  return {
    modifiedOrUntracked: Array.from(new Set(modifiedOrUntracked)),
    deleted: Array.from(new Set(deleted)),
  };
}

function chunkNotesForIngest(
  notesBatch,
  { maxNotes = INGEST_CHUNK_MAX_NOTES, maxBytes = INGEST_CHUNK_MAX_BYTES } = {}
) {
  const list = Array.isArray(notesBatch) ? notesBatch : [];
  if (list.length === 0) return [];
  const chunks = [];
  let current = [];
  let currentBytes = 0;

  for (const entry of list) {
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8') + 2;
    if (
      current.length > 0 &&
      (current.length >= maxNotes || currentBytes + entryBytes > maxBytes)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(entry);
    currentBytes += entryBytes;
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

function scanVaultMarkdownNotes(vaultDir, { fsImpl = fs } = {}) {
  const rootAbs = path.resolve(vaultDir);
  const notes = new Map(); // relPath -> { path, content, rev_sha, zone, project }
  if (!fsImpl.existsSync(rootAbs)) return notes;

  const stack = [''];
  while (stack.length > 0) {
    const relDir = stack.pop();
    const absDir = relDir ? path.join(rootAbs, relDir) : rootAbs;
    let entries;
    try {
      entries = fsImpl.readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry?.name) continue;
      if (entry.isSymbolicLink && entry.isSymbolicLink()) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_VAULT_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
        stack.push(rel);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        const cleanRel = normalizeVaultPath(rel);
        if (!cleanRel) continue;
        try {
          const content = fsImpl.readFileSync(path.join(rootAbs, cleanRel), 'utf8');
          const { zone, project } = inferVaultZoneAndProject(cleanRel);
          if (zone === 'handoff') continue;
          notes.set(cleanRel, {
            path: cleanRel,
            content,
            rev_sha: computeContentSha(content),
            zone,
            project,
          });
        } catch {
          // Skip unreadable file
        }
      }
    }
  }
  return notes;
}

/**
 * Perform one leader-gated, safe two-way Git vault sync cycle:
 * 1. Acquire leader lease (respecting `vault_owner_runner_id` & `knowledge_sync_state`).
 * 2. Safe `git pull --rebase --autostash` (never force-push; deterministic `.conflict-<ts>.md` on rebase conflict).
 * 3. Drain approved `knowledge_pending_writes` (preserving human edits + writing conflict copies on divergence).
 * 4. Emit 1-way `_handoff/` read-only projections (items, plans, `.base`, `.canvas`).
 * 5. Run pre-`git add` secret scan (`redact` or `block`), stage clean files, commit, and push safely.
 * 6. Ingest changed/deleted human `.md` notes and change-gated project code graphs to Postgres.
 */
export async function runVaultSyncOnce({
  client,
  runnerId,
  vaultDir,
  vaultId = 'default',
  leaseTtlSeconds = DEFAULT_VAULT_LEASE_TTL_SECONDS,
  secretPolicy = null,
  includeKanban = null,
  cwdByProject = {},
  projects = [],
  lastNoteShas = null,
  nowFn = () => Date.now(),
  fsImpl = fs,
  execFileSyncFn = execFileSync,
  logger = console,
} = {}) {
  const cleanRunnerId = String(runnerId || '').trim();
  const cleanVaultId = String(vaultId || 'default').trim() || 'default';
  if (!cleanRunnerId) {
    return { ok: false, status: 'error', error: 'runnerId is required for vault sync.' };
  }
  if (!vaultDir || !fsImpl.existsSync(vaultDir)) {
    return {
      ok: true,
      status: 'skipped',
      summary: { reason: 'vault_dir_missing', vaultDir: vaultDir || '' },
    };
  }

  // 1. Acquire/renew leader lease from server (respects vault_owner_runner_id + lease TTL)
  let leaseRes;
  try {
    leaseRes = await client.request('/api/runner/knowledge/lease', {
      method: 'POST',
      body: {
        vaultId: cleanVaultId,
        runnerId: cleanRunnerId,
        leaseTtlSeconds,
      },
    });
  } catch (err) {
    if (err?.status === 403 && err?.body?.code === 'FEATURE_DISABLED') {
      return { ok: true, status: 'skipped', summary: { reason: 'feature_disabled' } };
    }
    return { ok: false, status: 'error', error: err?.message || String(err) };
  }

  if (!leaseRes?.acquired) {
    return {
      ok: true,
      status: 'skipped',
      summary: {
        reason: leaseRes?.reason || 'not_leader',
        leader: leaseRes?.state?.lease_runner_id || leaseRes?.vaultOwnerRunnerId || '',
      },
    };
  }

  const vaultSettings = leaseRes.settings || {};
  const effectiveSecretPolicy =
    secretPolicy || vaultSettings.secretPolicy || 'redact';
  const effectiveIncludeKanban =
    includeKanban !== null && includeKanban !== undefined
      ? Boolean(includeKanban)
      : Boolean(vaultSettings.includeKanban);

  const summary = {
    vaultId: cleanVaultId,
    runnerId: cleanRunnerId,
    pulled: false,
    pushed: false,
    committed: false,
    pendingWritesClaimed: 0,
    pendingWritesApplied: 0,
    pendingWritesFailed: 0,
    conflictCopies: [],
    handoffFilesWritten: 0,
    handoffFilesRemoved: 0,
    agentWikiRefreshedProjects: [],
    agentWikiSkippedProjects: [],
    agentWikiFilesWritten: [],
    notesIngested: 0,
    notesDeleted: 0,
    codeGraphsIndexed: 0,
    redactedFiles: [],
    blockedFiles: [],
  };

  const gitOpts = { execFileSyncFn };
  const isGitRepo = fsImpl.existsSync(path.join(vaultDir, '.git'));
  let hasOriginRemote = false;
  let currentBranch = 'main';

  if (isGitRepo) {
    const remoteRes = runGit(vaultDir, ['remote'], gitOpts);
    hasOriginRemote =
      remoteRes.ok &&
      remoteRes.stdout
        .split(/\r?\n/)
        .map((s) => s.trim())
        .includes('origin');

    const branchRes = runGit(vaultDir, ['rev-parse', '--abbrev-ref', 'HEAD'], gitOpts);
    if (branchRes.ok && branchRes.stdout.trim() && branchRes.stdout.trim() !== 'HEAD') {
      currentBranch = branchRes.stdout.trim();
    }

    // 2. Safe two-way pull: `git pull --rebase --autostash` (NEVER force-push)
    if (hasOriginRemote) {
      const remoteRef = runGit(vaultDir, ['ls-remote', '--heads', 'origin', currentBranch], gitOpts);
      if (remoteRef.ok && remoteRef.stdout.trim()) {
        const pullRes = runGit(
          vaultDir,
          ['pull', '--rebase', '--autostash', 'origin', currentBranch],
          gitOpts
        );
        // NOTE: Modern Git can exit 0 on `pull --rebase --autostash` even when autostash-pop leaves
        // unmerged (`U`) files in the index. Always inspect `--diff-filter=U` after pull!
        const unmergedRes = runGit(
          vaultDir,
          ['-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=U'],
          gitOpts
        );
        const unmergedFiles = unmergedRes.ok
          ? unmergedRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
          : [];

        if (pullRes.ok && unmergedFiles.length === 0) {
          summary.pulled = true;
        } else {
          // Handle rebase or autostash-pop conflict cleanly without data loss or force-push:
          // capture conflicting versions into deterministic `.conflict-<ts>.md` copies and clear conflict state.
          const inRebase =
            fsImpl.existsSync(path.join(vaultDir, '.git', 'rebase-merge')) ||
            fsImpl.existsSync(path.join(vaultDir, '.git', 'rebase-apply'));

          const conflictSnapshots = [];
          for (const uFile of unmergedFiles) {
            const cleanRel = normalizeVaultPath(uFile);
            if (!cleanRel) continue;
            // Stage 2 = upstream/ours in rebase or HEAD in stash-pop; Stage 3 = local commit/stashed human edit
            const stage2 = runGit(vaultDir, ['show', `:2:${cleanRel}`], gitOpts);
            const stage3 = runGit(vaultDir, ['show', `:3:${cleanRel}`], gitOpts);
            if (stage2.ok || stage3.ok) {
              conflictSnapshots.push({
                relPath: cleanRel,
                remoteContent: stage2.ok ? stage2.stdout : '',
                localContent: stage3.ok ? stage3.stdout : '',
              });
            }
          }

          if (inRebase) {
            runGit(vaultDir, ['rebase', '--abort'], gitOpts);
            if (conflictSnapshots.length > 0) {
              runGit(vaultDir, ['fetch', 'origin', currentBranch], gitOpts);
              // Merge remote cleanly without force-push; verify zero unmerged files before writing conflict copies
              const mergeRes = runGit(
                vaultDir,
                [
                  '-c', 'user.name=Handoff Vault Sync',
                  '-c', 'user.email=handoff-vault@localhost',
                  'merge', '--no-edit', '-X', 'theirs', `origin/${currentBranch}`,
                ],
                gitOpts
              );
              const postMergeUnmergedRes = runGit(
                vaultDir,
                ['-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=U'],
                gitOpts
              );
              const postMergeUnmerged = postMergeUnmergedRes.ok
                ? postMergeUnmergedRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
                : [];
              if (!mergeRes.ok || postMergeUnmerged.length > 0) {
                runGit(vaultDir, ['merge', '--abort'], gitOpts);
                logger?.warn?.(
                  `[vault-sync] Merge fallback after rebase conflict could not resolve cleanly (aborted): ${mergeRes.stderr.trim()}`
                );
              } else {
                for (const snap of conflictSnapshots) {
                  const conflictRel = buildConflictCopyPath(snap.relPath, {
                    nowMs: nowFn(),
                    vaultDir,
                    fsImpl,
                  });
                  const { absPath: conflictAbs } = resolveVaultFilePath(vaultDir, conflictRel, { fsImpl });
                  const safeContent =
                    effectiveSecretPolicy === 'redact'
                      ? scanVaultContentForSecrets(snap.localContent).redacted
                      : snap.localContent;
                  fsImpl.mkdirSync(path.dirname(conflictAbs), { recursive: true });
                  fsImpl.writeFileSync(conflictAbs, safeContent, 'utf8');
                  summary.conflictCopies.push(conflictRel);
                }
                summary.pulled = true;
              }
            }
          } else if (conflictSnapshots.length > 0) {
            // Autostash pop conflict: HEAD is already on origin/<branch>; keep human edit in note and save remote copy
            for (const snap of conflictSnapshots) {
              const { absPath: noteAbs } = resolveVaultFilePath(vaultDir, snap.relPath, { fsImpl });
              const safeLocal =
                effectiveSecretPolicy === 'redact'
                  ? scanVaultContentForSecrets(snap.localContent).redacted
                  : snap.localContent;
              fsImpl.mkdirSync(path.dirname(noteAbs), { recursive: true });
              fsImpl.writeFileSync(noteAbs, safeLocal, 'utf8');
              runGit(vaultDir, ['reset', 'HEAD', '--', snap.relPath], gitOpts);

              const conflictRel = buildConflictCopyPath(snap.relPath, {
                nowMs: nowFn(),
                vaultDir,
                fsImpl,
              });
              const { absPath: conflictAbs } = resolveVaultFilePath(vaultDir, conflictRel, { fsImpl });
              const safeRemote =
                effectiveSecretPolicy === 'redact'
                  ? scanVaultContentForSecrets(snap.remoteContent).redacted
                  : snap.remoteContent;
              fsImpl.mkdirSync(path.dirname(conflictAbs), { recursive: true });
              fsImpl.writeFileSync(conflictAbs, safeRemote, 'utf8');
              summary.conflictCopies.push(conflictRel);
            }
            summary.pulled = true;
          } else {
            logger?.warn?.(
              `[vault-sync] git pull --rebase --autostash failed (non-fatal): ${pullRes.stderr.trim()}`
            );
          }
        }
      }
    }
  }

  // 3. Drain approved `knowledge_pending_writes`
  let claimedWrites = [];
  try {
    const claimRes = await client.request('/api/runner/knowledge/pending-writes/claim', {
      method: 'POST',
      body: { runnerId: cleanRunnerId, limit: 50 },
    });
    claimedWrites = Array.isArray(claimRes?.writes) ? claimRes.writes : [];
  } catch (err) {
    logger?.warn?.(`[vault-sync] Failed to claim pending writes: ${err?.message || String(err)}`);
  }
  summary.pendingWritesClaimed = claimedWrites.length;

  for (const write of claimedWrites) {
    try {
      const { relPath, absPath } = resolveVaultFilePath(vaultDir, write.note_path, { fsImpl });
      const existsOnDisk = fsImpl.existsSync(absPath);
      const diskContent = existsOnDisk ? fsImpl.readFileSync(absPath, 'utf8') : '';
      const diskSha = existsOnDisk ? computeContentSha(diskContent) : '';
      const expectedSha = String(write.expected_rev_sha || '').trim();
      const targetSha = String(write.new_rev_sha || '').trim();

      if (write.operation === 'delete') {
        if (existsOnDisk && expectedSha && diskSha !== expectedSha) {
          summary.pendingWritesFailed += 1;
          await client.request(`/api/runner/knowledge/pending-writes/${encodeURIComponent(write.id)}/complete`, {
            method: 'POST',
            body: {
              status: 'failed',
              error: `Diverged on disk (expected ${expectedSha.slice(0, 12)}, disk ${diskSha.slice(0, 12)}); preserved human edit.`,
            },
          });
          continue;
        }
        if (existsOnDisk) {
          fsImpl.unlinkSync(absPath);
        }
        summary.pendingWritesApplied += 1;
        await client.request(`/api/runner/knowledge/pending-writes/${encodeURIComponent(write.id)}/complete`, {
          method: 'POST',
          body: { status: 'applied' },
        });
        continue;
      }

      // operation === 'upsert'
      const incomingScan = scanVaultContentForSecrets(write.content);
      if (incomingScan.hasSecrets && effectiveSecretPolicy === 'block') {
        summary.pendingWritesFailed += 1;
        summary.blockedFiles.push({ path: relPath, matchCount: incomingScan.matchCount });
        await client.request(`/api/runner/knowledge/pending-writes/${encodeURIComponent(write.id)}/complete`, {
          method: 'POST',
          body: {
            status: 'failed',
            error: 'Secret detected in pending write content; blocked before writing to vault.',
          },
        });
        continue;
      }
      const contentToWrite =
        incomingScan.hasSecrets && effectiveSecretPolicy === 'redact'
          ? incomingScan.redacted
          : String(write.content ?? '');

      const divergedOnDisk =
        existsOnDisk &&
        diskSha !== targetSha &&
        ((expectedSha && diskSha !== expectedSha) || (!expectedSha && diskContent !== contentToWrite));

      if (divergedOnDisk) {
        // Preserve the human's on-disk edit untouched and write deterministic conflict copy
        const conflictRel = buildConflictCopyPath(relPath, {
          nowMs: nowFn(),
          vaultDir,
          fsImpl,
        });
        const { absPath: conflictAbs } = resolveVaultFilePath(vaultDir, conflictRel, { fsImpl });
        fsImpl.mkdirSync(path.dirname(conflictAbs), { recursive: true });
        fsImpl.writeFileSync(conflictAbs, contentToWrite, 'utf8');
        summary.conflictCopies.push(conflictRel);
        summary.pendingWritesApplied += 1;
        await client.request(`/api/runner/knowledge/pending-writes/${encodeURIComponent(write.id)}/complete`, {
          method: 'POST',
          body: {
            status: 'applied',
            error: `conflict_copy:${conflictRel}`,
          },
        });
        continue;
      }

      fsImpl.mkdirSync(path.dirname(absPath), { recursive: true });
      fsImpl.writeFileSync(absPath, contentToWrite, 'utf8');
      summary.pendingWritesApplied += 1;
      await client.request(`/api/runner/knowledge/pending-writes/${encodeURIComponent(write.id)}/complete`, {
        method: 'POST',
        body: { status: 'applied' },
      });
    } catch (err) {
      summary.pendingWritesFailed += 1;
      try {
        await client.request(`/api/runner/knowledge/pending-writes/${encodeURIComponent(write.id)}/complete`, {
          method: 'POST',
          body: { status: 'failed', error: err?.message || String(err) },
        });
      } catch {
        // Best-effort failure reporting
      }
    }
  }

  // 4. Emit 1-way `_handoff/` read-only projections
  let exportedProjects = [];
  try {
    const exportData = await client.request('/api/runner/knowledge/handoff-export');
    if (exportData && exportData.ok !== false) {
      if (Array.isArray(exportData.projects)) {
        exportedProjects = exportData.projects;
      }
      const projRes = emitHandoffProjections(vaultDir, exportData, {
        includeKanban: effectiveIncludeKanban,
        fsImpl,
      });
      summary.handoffFilesWritten = projRes.written.length;
      summary.handoffFilesRemoved = projRes.removed.length;
    }
  } catch (err) {
    logger?.warn?.(`[vault-sync] Failed to emit _handoff/ projections: ${err?.message || String(err)}`);
  }

  // Merge project metadata (prefer runner-supplied projects, enrich with exported DB projects)
  const mergedProjectsMap = new Map();
  for (const p of exportedProjects) {
    if (p?.slug) mergedProjectsMap.set(p.slug, p);
  }
  for (const p of Array.isArray(projects) ? projects : []) {
    if (p?.slug) mergedProjectsMap.set(p.slug, { ...(mergedProjectsMap.get(p.slug) || {}), ...p });
  }
  const mergedProjects = Array.from(mergedProjectsMap.values());

  // 4b. HEAD-SHA change-gated `_agent/` wiki & repo-map refresher (strict `_agent/` path-jail + redactSecrets BEFORE git add)
  const prevRepoHeadShas =
    leaseRes.state?.repo_head_shas && typeof leaseRes.state.repo_head_shas === 'object'
      ? { ...leaseRes.state.repo_head_shas }
      : {};
  // Sparse delta only: NEVER echo unchanged Step-1 keys back on /ingest so concurrent
  // Postgres `_agent_refresh.requestedProjects` flags written mid-tick are never clobbered.
  const repoHeadShasDelta = {};
  const prevAgentRefresh =
    prevRepoHeadShas._agent_refresh &&
    typeof prevRepoHeadShas._agent_refresh === 'object' &&
    !Array.isArray(prevRepoHeadShas._agent_refresh)
      ? prevRepoHeadShas._agent_refresh
      : {};

  let agentWikiGraphsByProject = {};
  let agentWikiHeadShasByProject = {};
  const mappedRepoCount = Object.entries(cwdByProject || {}).filter(
    ([slug, dir]) => slug && slug !== 'general' && dir && fsImpl.existsSync(dir)
  ).length;

  if (mappedRepoCount > 0) {
    try {
      const wikiRes = refreshAgentWiki({
        vaultDir,
        cwdByProject,
        projects: mergedProjects,
        prevRepoHeadShas: prevAgentRefresh.shas || {},
        refreshRequests: prevAgentRefresh.requestedProjects || {},
        includeKanban: effectiveIncludeKanban,
        nowFn,
        fsImpl,
        execFileSyncFn,
      });
      summary.agentWikiRefreshedProjects = wikiRes.refreshedProjects;
      summary.agentWikiSkippedProjects = wikiRes.skippedProjects;
      summary.agentWikiFilesWritten = wikiRes.writtenFiles;
      agentWikiGraphsByProject = wikiRes.codeGraphsByProject || {};
      agentWikiHeadShasByProject = wikiRes.headShasByProject || {};
      const hasConsumedRequests = Object.keys(wikiRes.consumedRequests || {}).length > 0;
      if (wikiRes.refreshedProjects.length > 0 || hasConsumedRequests) {
        repoHeadShasDelta._agent_refresh = {
          shas: wikiRes.refreshedWikiShas || {},
          consumedRequests: wikiRes.consumedRequests || {},
          lastRefreshedAt: wikiRes.updatedAt,
          refreshedProjects: wikiRes.refreshedProjects,
          status: 'ok',
        };
      }
    } catch (err) {
      logger?.warn?.(
        `[vault-sync] Failed to refresh _agent/ wiki artifacts: ${err?.message || String(err)}`
      );
      repoHeadShasDelta._agent_refresh = {
        status: 'error',
        lastError: err?.message || String(err),
      };
    }
  }

  // 5. Pre-`git add` secret guard, commit & safe push (NEVER force-push)
  if (isGitRepo) {
    const mergeHeadExists = fsImpl.existsSync(path.join(vaultDir, '.git', 'MERGE_HEAD'));
    const preStageUnmerged = runGit(
      vaultDir,
      ['-c', 'core.quotepath=false', 'diff', '--name-only', '--diff-filter=U'],
      gitOpts
    );
    const hasUnmergedIndex =
      mergeHeadExists || (preStageUnmerged.ok && preStageUnmerged.stdout.trim().length > 0);

    if (!hasUnmergedIndex) {
      const statusRes = runGit(
        vaultDir,
        ['-c', 'core.quotepath=false', 'status', '--porcelain', '-uall'],
        gitOpts
      );
      if (statusRes.ok && statusRes.stdout.trim()) {
        const { modifiedOrUntracked, deleted } = parsePorcelainStatus(statusRes.stdout);
        const guard = guardVaultFilesBeforeGitAdd(vaultDir, modifiedOrUntracked, {
          secretPolicy: effectiveSecretPolicy,
          fsImpl,
        });
        summary.redactedFiles.push(...guard.redactedFiles);
        summary.blockedFiles.push(...guard.blockedFiles);

        // Unstage any pre-staged blocked files so raw secrets can NEVER be committed
        if (guard.blockedFiles.length > 0) {
          const blockedPaths = guard.blockedFiles.map((f) => f.path);
          const resetRes = runGit(vaultDir, ['reset', 'HEAD', '--', ...blockedPaths], gitOpts);
          if (!resetRes.ok) {
            runGit(vaultDir, ['rm', '--cached', '--ignore-unmatch', '--', ...blockedPaths], gitOpts);
          }
        }

        if (guard.stagePaths.length > 0) {
          runGit(vaultDir, ['add', '--', ...guard.stagePaths], gitOpts);
        }
        if (deleted.length > 0) {
          runGit(vaultDir, ['add', '-u', '--', ...deleted], gitOpts);
        }

        const cachedDiff = runGit(vaultDir, ['diff', '--cached', '--quiet'], gitOpts);
        if (!cachedDiff.ok) {
          const msg = `handoff: sync vault (${guard.stagePaths.length} updated, ${deleted.length} removed)`;
          const commitRes = runGit(
            vaultDir,
            [
              '-c', 'user.name=Handoff Vault Sync',
              '-c', 'user.email=handoff-vault@localhost',
              'commit',
              '-m',
              msg,
            ],
            gitOpts
          );
          if (commitRes.ok) {
            summary.committed = true;
          }
        }
      }

      if (hasOriginRemote) {
        const aheadCheck = runGit(vaultDir, ['rev-list', '--count', `origin/${currentBranch}..HEAD`], gitOpts);
        const hasUnpushed =
          !aheadCheck.ok || Number(String(aheadCheck.stdout || '0').trim()) > 0;
        if (summary.committed || hasUnpushed) {
          let pushRes = runGit(vaultDir, ['push', 'origin', currentBranch], gitOpts);
          if (!pushRes.ok) {
            // Safe rebase retry once — NEVER force-push
            const retryPull = runGit(
              vaultDir,
              ['pull', '--rebase', '--autostash', 'origin', currentBranch],
              gitOpts
            );
            if (retryPull.ok) {
              pushRes = runGit(vaultDir, ['push', 'origin', currentBranch], gitOpts);
            } else {
              runGit(vaultDir, ['rebase', '--abort'], gitOpts);
            }
          }
          summary.pushed = pushRes.ok;
        }
      }
    }
  }

  // 6. Scan human/agent `.md` notes and ingest changes into Postgres (excluding blocked secret files)
  const currentNotes = scanVaultMarkdownNotes(vaultDir, { fsImpl });
  const blockedPathSet = new Set(summary.blockedFiles.map((f) => f.path));
  const notesBatch = [];
  const prevShas = lastNoteShas instanceof Map ? lastNoteShas : null;

  for (const [relPath, entry] of currentNotes.entries()) {
    if (blockedPathSet.has(relPath)) continue;
    if (!prevShas || prevShas.get(relPath) !== entry.rev_sha) {
      notesBatch.push({
        path: entry.path,
        content: entry.content,
        project: entry.project,
        zone: entry.zone,
      });
    }
  }
  if (prevShas) {
    for (const prevPath of prevShas.keys()) {
      if (!currentNotes.has(prevPath) && !blockedPathSet.has(prevPath)) {
        notesBatch.push({ path: prevPath, deleted: true });
      }
    }
  }

  // 7. Change-gated static code-symbol graph indexing per mapped repo (reuses code graphs built in Step 4b)
  for (const [slug, repoCwd] of Object.entries(cwdByProject || {})) {
    if (!slug || slug === 'general' || !repoCwd || !fsImpl.existsSync(repoCwd)) continue;
    const projMeta = mergedProjectsMap.get(slug);
    const defaultBranch = String(projMeta?.default_branch || 'main').trim() || 'main';
    const headSha =
      agentWikiHeadShasByProject[slug] ??
      resolveRepoDefaultBranchHeadSha(repoCwd, { defaultBranch, execFileSyncFn }).headSha;
    if (headSha && prevRepoHeadShas[slug] === headSha) continue;

    try {
      const graph =
        agentWikiGraphsByProject[slug] || buildRepoCodeGraph({ repoRoot: repoCwd, project: slug, fsImpl });
      await client.request('/api/runner/knowledge/code-graph', {
        method: 'POST',
        body: {
          runnerId: cleanRunnerId,
          project: slug,
          headSha,
          nodes: graph.nodes,
          edges: graph.edges,
          replaceProject: true,
        },
      });
      if (headSha) repoHeadShasDelta[slug] = headSha;
      summary.codeGraphsIndexed += 1;
    } catch (err) {
      logger?.warn?.(
        `[vault-sync] Failed to index code graph for "${slug}": ${err?.message || String(err)}`
      );
    }
  }

  // Upload changed/deleted notes in bounded count & byte chunks + sync state on final request
  const syncStatus =
    summary.blockedFiles.length > 0 || summary.pendingWritesFailed > 0 ? 'warn' : 'ok';
  const lastError =
    summary.blockedFiles.length > 0
      ? `Blocked ${summary.blockedFiles.length} file(s) containing secrets before git add.`
      : '';
  const syncAtIso = new Date(nowFn()).toISOString();

  const hasRepoHeadShasDelta = Object.keys(repoHeadShasDelta).length > 0;

  try {
    const chunks = chunkNotesForIngest(notesBatch);
    if (chunks.length === 0) {
      await client.request('/api/runner/knowledge/ingest', {
        method: 'POST',
        body: {
          runnerId: cleanRunnerId,
          vaultId: cleanVaultId,
          notes: [],
          ...(hasRepoHeadShasDelta ? { repoHeadShas: repoHeadShasDelta } : {}),
          lastSyncStatus: syncStatus,
          lastError,
          lastSyncAt: syncAtIso,
        },
      });
    } else {
      for (let i = 0; i < chunks.length; i += 1) {
        const isFinal = i === chunks.length - 1;
        await client.request('/api/runner/knowledge/ingest', {
          method: 'POST',
          body: {
            runnerId: cleanRunnerId,
            vaultId: cleanVaultId,
            notes: chunks[i],
            ...(isFinal
              ? {
                  ...(hasRepoHeadShasDelta ? { repoHeadShas: repoHeadShasDelta } : {}),
                  lastSyncStatus: syncStatus,
                  lastError,
                  lastSyncAt: syncAtIso,
                }
              : {}),
          },
        });
      }
    }
    summary.notesIngested = notesBatch.filter((n) => !n.deleted).length;
    summary.notesDeleted = notesBatch.filter((n) => n.deleted).length;
    summary.ingestChunks = chunks.length || 1;

    if (prevShas) {
      prevShas.clear();
      for (const [relPath, entry] of currentNotes.entries()) {
        if (blockedPathSet.has(relPath)) continue;
        prevShas.set(relPath, entry.rev_sha);
      }
    }
  } catch (err) {
    return {
      ok: false,
      status: 'error',
      error: err?.message || String(err),
      summary,
    };
  }

  return {
    ok: true,
    status: syncStatus,
    summary,
  };
}

/**
 * Create a single-flight, jittered `createUtilityScheduler` job for leader-gated
 * Git Obsidian vault syncing and code-symbol graph indexing.
 */
export function createKnowledgeVaultSyncJob({
  client,
  runnerId,
  getVaultDir = () => '',
  getCwdByProject = () => ({}),
  getProjects = () => [],
  isEnabled = () => true,
  vaultId = 'default',
  leaseTtlSeconds = DEFAULT_VAULT_LEASE_TTL_SECONDS,
  secretPolicy = null,
  includeKanban = null,
  nowFn = () => Date.now(),
  fsImpl = fs,
  execFileSyncFn = execFileSync,
  logger = console,
} = {}) {
  const lastNoteShas = new Map();

  return async function runKnowledgeVaultSyncJob() {
    if (typeof isEnabled === 'function' && !isEnabled()) {
      return { ok: true, status: 'skipped', summary: { reason: 'disabled' } };
    }
    const vaultDir = typeof getVaultDir === 'function' ? String(getVaultDir() || '').trim() : '';
    if (!vaultDir) {
      return { ok: true, status: 'skipped', summary: { reason: 'vault_not_configured' } };
    }
    const cwdByProject = typeof getCwdByProject === 'function' ? getCwdByProject() || {} : {};
    const projects = typeof getProjects === 'function' ? getProjects() || [] : [];
    return runVaultSyncOnce({
      client,
      runnerId,
      vaultDir,
      vaultId,
      leaseTtlSeconds,
      secretPolicy,
      includeKanban,
      cwdByProject,
      projects,
      lastNoteShas,
      nowFn,
      fsImpl,
      execFileSyncFn,
      logger,
    });
  };
}

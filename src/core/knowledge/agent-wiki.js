import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { redactSecrets } from '../failure-triage.js';
import { normalizeVaultPath } from './markdown-graph.js';
import { buildRepoCodeGraph } from './code-graph.js';
import { runPersonalizedPageRank } from './ppr.js';

/**
 * HEAD-SHA Change-Gated `_agent/` Wiki & Repo Map Refresher (FEAT-117).
 *
 * Security & Architecture Invariants:
 * - Strict canonical path-jail (`resolveAgentZonePath`): writes are permitted
 *   EXCLUSIVELY inside `<vaultDir>/_agent/` (rejects `..`, absolute paths,
 *   dot-segments, other vault zones, and symlink escapes).
 * - Every generated file passes through `redactSecrets` (`src/core/failure-triage.js`)
 *   before touching disk or `git add`.
 * - Triggered from the vault-owner runner's `UtilityScheduler` job whenever any
 *   mapped repo's default-branch `HEAD` SHA changes vs. `knowledge_sync_state.repo_head_shas`
 *   (mirroring `headSha` gating in `src/core/qa/snapshot-sync.js`), optionally
 *   accelerated by a Postgres refresh flag set after `verifyCompletedMerge`.
 * - Generates `_agent/<slug>/repo-map.md` (PageRank-ranked modules/exports),
 *   `_agent/<slug>/wiki-index.md`, `_agent/<slug>/architecture.canvas` (JSON Canvas 1.0),
 *   and `_agent/cross-project.base`.
 */

const GIT_TIMEOUT_MS = 5000;
const MAX_REPO_MAP_MODULES = 50;
const MAX_CANVAS_MODULES = 28;
const MAX_EXPORTS_PER_MODULE = 12;

function createJailError(code, message) {
  const err = new Error(message);
  err.status = 400;
  err.code = code;
  return err;
}

function runGitSafe(cwd, args, execFileSyncFn = execFileSync) {
  try {
    const out = execFileSyncFn('git', args, {
      cwd,
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return { ok: true, stdout: String(out || '').trim() };
  } catch {
    return { ok: false, stdout: '' };
  }
}

function sanitizeProjectSlug(slug) {
  const clean = String(slug || '').trim();
  if (!clean || clean === 'general' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(clean)) {
    return '';
  }
  return clean;
}

function yamlQuote(val) {
  return JSON.stringify(String(val ?? ''));
}

function deterministicCanvasId(seed) {
  return crypto.createHash('sha1').update(String(seed)).digest('hex').slice(0, 16);
}

function safeLstat(fsImpl, targetPath) {
  if (typeof fsImpl?.lstatSync !== 'function') return null;
  try {
    return fsImpl.lstatSync(targetPath);
  } catch {
    return null;
  }
}

/**
 * Enforce a strict canonical path-jail confining all writes strictly inside `<vaultDir>/_agent/`.
 * Rejects empty paths, traversal, dot-prefixed segments, other vault zones, and symlink escapes
 * (including dangling symlinks where `existsSync` returns false).
 */
export function resolveAgentZonePath(vaultDir, rawRelPath, { fsImpl = fs } = {}) {
  const rawVault = String(vaultDir || '').trim();
  if (!rawVault) {
    throw createJailError('AGENT_WIKI_PATH_JAIL', 'vaultDir is required for _agent/ writes.');
  }
  const cleanRel = normalizeVaultPath(rawRelPath, { strict: true });
  if (!cleanRel.startsWith('_agent/') || cleanRel.length <= '_agent/'.length) {
    throw createJailError(
      'AGENT_WIKI_PATH_JAIL',
      `Agent wiki path "${rawRelPath}" is outside the "_agent/" write jail.`
    );
  }
  const segments = cleanRel.split('/');
  if (segments.some((seg) => !seg || seg.startsWith('.'))) {
    throw createJailError(
      'AGENT_WIKI_PATH_JAIL',
      `Agent wiki path "${rawRelPath}" contains a forbidden dot-prefixed segment.`
    );
  }

  const vaultRootAbs = path.resolve(rawVault);
  const agentRootAbs = path.resolve(vaultRootAbs, '_agent');
  const targetAbs = path.resolve(vaultRootAbs, cleanRel);

  if (targetAbs === agentRootAbs || !targetAbs.startsWith(agentRootAbs + path.sep)) {
    throw createJailError(
      'AGENT_WIKI_PATH_JAIL',
      `Agent wiki path "${rawRelPath}" escapes canonical "_agent/" directory.`
    );
  }

  const hasRealpath = typeof fsImpl.realpathSync === 'function';

  // Probe `_agent` directly via lstatSync (never gated by existsSync) so dangling symlinks cannot slip past.
  const agentLstat = safeLstat(fsImpl, agentRootAbs);
  if (agentLstat?.isSymbolicLink?.()) {
    throw createJailError(
      'AGENT_WIKI_SYMLINK_ESCAPE',
      '"_agent" directory cannot be a symlink.'
    );
  }

  let realAgentRoot = agentRootAbs;
  if (hasRealpath && fsImpl.existsSync(vaultRootAbs)) {
    const realVaultRoot = fsImpl.realpathSync(vaultRootAbs);
    const expectedRealAgentRoot = path.join(realVaultRoot, '_agent');
    realAgentRoot =
      agentLstat && fsImpl.existsSync(agentRootAbs)
        ? fsImpl.realpathSync(agentRootAbs)
        : expectedRealAgentRoot;

    if (realAgentRoot !== expectedRealAgentRoot) {
      throw createJailError(
        'AGENT_WIKI_SYMLINK_ESCAPE',
        '"_agent" resolves outside canonical vault root.'
      );
    }
  }

  // Probe the target and every ancestor under `_agent/` directly via lstatSync (catches dangling symlinks too).
  let cursor = targetAbs;
  while (cursor !== agentRootAbs && cursor !== path.dirname(cursor)) {
    const cursorLstat = safeLstat(fsImpl, cursor);
    if (cursorLstat) {
      if (cursorLstat.isSymbolicLink?.()) {
        throw createJailError(
          'AGENT_WIKI_SYMLINK_ESCAPE',
          `Agent wiki path "${rawRelPath}" traverses or targets a symlink.`
        );
      }
      if (hasRealpath && fsImpl.existsSync(cursor)) {
        const realCursor = fsImpl.realpathSync(cursor);
        if (
          realCursor !== realAgentRoot &&
          !realCursor.startsWith(realAgentRoot + path.sep)
        ) {
          throw createJailError(
            'AGENT_WIKI_SYMLINK_ESCAPE',
            `Agent wiki path "${rawRelPath}" resolves outside canonical "_agent/" via symlink.`
          );
        }
      }
    }
    cursor = path.dirname(cursor);
  }

  return { relPath: cleanRel, absPath: targetAbs };
}

/**
 * Write a file strictly inside `_agent/` after enforcing canonical path-jail
 * and redacting secrets via `redactSecrets` (`src/core/failure-triage.js`).
 */
export function writeAgentZoneFile(vaultDir, relPath, content, { fsImpl = fs } = {}) {
  const { relPath: cleanRel, absPath } = resolveAgentZonePath(vaultDir, relPath, { fsImpl });
  const raw = String(content ?? '');
  const safeContent = redactSecrets(raw);
  const redacted = safeContent !== raw;

  let unchanged = false;
  if (fsImpl.existsSync(absPath)) {
    try {
      unchanged = fsImpl.readFileSync(absPath, 'utf8') === safeContent;
    } catch {
      unchanged = false;
    }
  }

  if (!unchanged) {
    fsImpl.mkdirSync(path.dirname(absPath), { recursive: true });
    // Re-verify canonical path after directory creation in case of race/symlink
    resolveAgentZonePath(vaultDir, cleanRel, { fsImpl });
    fsImpl.writeFileSync(absPath, safeContent, 'utf8');
  }

  return {
    relPath: cleanRel,
    absPath,
    written: !unchanged,
    redacted,
  };
}

/**
 * Resolve a mapped repository's default-branch HEAD SHA (mirroring `headSha` gating
 * in `src/core/qa/snapshot-sync.js`). Prefers `origin/<defaultBranch>` when it is
 * strictly ahead of local `<defaultBranch>`, otherwise local `<defaultBranch>`,
 * falling back to `HEAD` when the default branch ref is absent.
 */
export function resolveRepoDefaultBranchHeadSha(
  repoCwd,
  { defaultBranch = 'main', execFileSyncFn = execFileSync } = {}
) {
  const cleanBranch = String(defaultBranch || 'main').trim() || 'main';
  if (!repoCwd) {
    return { headSha: '', branch: cleanBranch, ref: '' };
  }

  const localRef = `refs/heads/${cleanBranch}`;
  const remoteRef = `refs/remotes/origin/${cleanBranch}`;
  const localRes = runGitSafe(repoCwd, ['rev-parse', '--verify', '--quiet', localRef], execFileSyncFn);
  const remoteRes = runGitSafe(repoCwd, ['rev-parse', '--verify', '--quiet', remoteRef], execFileSyncFn);

  if (localRes.ok && localRes.stdout && remoteRes.ok && remoteRes.stdout) {
    if (localRes.stdout !== remoteRes.stdout) {
      const remoteAhead = runGitSafe(
        repoCwd,
        ['merge-base', '--is-ancestor', localRes.stdout, remoteRes.stdout],
        execFileSyncFn
      );
      if (remoteAhead.ok) {
        return { headSha: remoteRes.stdout, branch: cleanBranch, ref: remoteRef };
      }
    }
    return { headSha: localRes.stdout, branch: cleanBranch, ref: localRef };
  }

  if (localRes.ok && localRes.stdout) {
    return { headSha: localRes.stdout, branch: cleanBranch, ref: localRef };
  }
  if (remoteRes.ok && remoteRes.stdout) {
    return { headSha: remoteRes.stdout, branch: cleanBranch, ref: remoteRef };
  }

  const headRes = runGitSafe(repoCwd, ['rev-parse', 'HEAD'], execFileSyncFn);
  if (headRes.ok && headRes.stdout) {
    const branchRes = runGitSafe(repoCwd, ['rev-parse', '--abbrev-ref', 'HEAD'], execFileSyncFn);
    const activeBranch =
      branchRes.ok && branchRes.stdout && branchRes.stdout !== 'HEAD'
        ? branchRes.stdout
        : cleanBranch;
    return { headSha: headRes.stdout, branch: activeBranch, ref: 'HEAD' };
  }

  return { headSha: '', branch: cleanBranch, ref: '' };
}

/**
 * Rank a repository's code modules using directed Personalized PageRank over
 * static `imports` edges so heavily-depended-on core modules surface first.
 */
export function rankRepoModulesWithPageRank(codeGraph = {}) {
  const rawNodes = Array.isArray(codeGraph?.nodes) ? codeGraph.nodes : [];
  const rawEdges = Array.isArray(codeGraph?.edges) ? codeGraph.edges : [];

  const fileNodes = rawNodes.filter(
    (n) => n && n.id && n.kind === 'code' && (n.metadata?.nodeType || 'code_file') === 'code_file'
  );
  if (fileNodes.length === 0) {
    return [];
  }

  const fileNodeById = new Map(fileNodes.map((n) => [n.id, n]));
  const inDegree = new Map();
  const outDegree = new Map();
  for (const n of fileNodes) {
    inDegree.set(n.id, 0);
    outDegree.set(n.id, 0);
  }

  const importEdges = [];
  for (const edge of rawEdges) {
    if (!edge || edge.rel_type !== 'imports') continue;
    if (!fileNodeById.has(edge.src_id) || !fileNodeById.has(edge.dst_id)) continue;
    importEdges.push(edge);
    outDegree.set(edge.src_id, (outDegree.get(edge.src_id) || 0) + 1);
    inDegree.set(edge.dst_id, (inDegree.get(edge.dst_id) || 0) + 1);
  }

  const fileIds = fileNodes.map((n) => n.id);
  const ppr = runPersonalizedPageRank({
    nodes: fileIds,
    edges: importEdges,
    seeds: fileIds,
    bounded: false,
    undirected: false,
    iterations: 20,
  });

  const ranked = fileNodes.map((node) => {
    const exportsList = Array.isArray(node.metadata?.exports) ? node.metadata.exports : [];
    const importsList = Array.isArray(node.metadata?.imports) ? node.metadata.imports : [];
    return {
      id: node.id,
      path: node.path || node.title || node.id,
      score: Number(ppr.scoreMap.get(node.id) || 0),
      inDegree: inDegree.get(node.id) || 0,
      outDegree: outDegree.get(node.id) || 0,
      exports: exportsList,
      imports: importsList,
    };
  });

  ranked.sort((a, b) => {
    if (Math.abs(b.score - a.score) > 1e-12) return b.score - a.score;
    if (b.inDegree !== a.inDegree) return b.inDegree - a.inDegree;
    if (b.exports.length !== a.exports.length) return b.exports.length - a.exports.length;
    return a.path.localeCompare(b.path);
  });

  return ranked.map((entry, idx) => ({ ...entry, rank: idx + 1 }));
}

function getTopGroupKey(relPath) {
  const parts = String(relPath || '').split('/').filter(Boolean);
  if (parts.length <= 1) return '(root)';
  if (parts.length === 2) return parts[0];
  return `${parts[0]}/${parts[1]}`;
}

/**
 * Render `_agent/<slug>/repo-map.md` with PageRank-ranked modules and exported symbols.
 */
export function renderAgentRepoMap({
  project,
  projectName = '',
  headSha = '',
  defaultBranch = 'main',
  codeGraph = {},
  rankedModules = null,
  updatedAt = new Date().toISOString(),
} = {}) {
  const slug = sanitizeProjectSlug(project) || String(project || 'project').trim();
  const displayName = String(projectName || slug).trim();
  const ranked = Array.isArray(rankedModules)
    ? rankedModules
    : rankRepoModulesWithPageRank(codeGraph);
  const stats = codeGraph?.stats || {};
  const fileCount = Number(stats.codeFileCount ?? ranked.length);
  const symbolCount = Number(stats.symbolCount ?? 0);
  const importEdgeCount = Number(stats.importEdgeCount ?? 0);
  const shortSha = headSha ? headSha.slice(0, 12) : 'uncommitted';

  const lines = [
    '---',
    `title: ${yamlQuote(`${displayName} Repo Map`)}`,
    `project: ${yamlQuote(slug)}`,
    'zone: "agent"',
    `head_sha: ${yamlQuote(headSha)}`,
    `default_branch: ${yamlQuote(defaultBranch)}`,
    'generated_by: "handoff-agent-wiki"',
    'readonly: true',
    `updated_at: ${yamlQuote(updatedAt)}`,
    'tags: [agent-wiki, repo-map]',
    '---',
    '',
    `# ${displayName} Repo Map`,
    '',
    `- **Project:** \`${slug}\` · **Branch:** \`${defaultBranch}\` · **HEAD:** \`${shortSha}\``,
    `- **Indexed:** ${fileCount} module(s), ${symbolCount} exported symbol(s), ${importEdgeCount} internal import edge(s)`,
    `- **Related:** [[_agent/${slug}/wiki-index|Wiki Index]] · [[_agent/${slug}/architecture.canvas|Architecture Canvas]] · [[_agent/cross-project.base|Cross-Project Base]]`,
    '',
    '## Top PageRank Modules & Exports',
    '',
  ];

  if (ranked.length === 0) {
    lines.push('_No JS/TS modules indexed yet._', '');
  } else {
    lines.push('| Rank | Module | PPR | In / Out | Key Exports |');
    lines.push('|---:|---|---:|---:|---|');
    for (const mod of ranked.slice(0, MAX_REPO_MAP_MODULES)) {
      const exportSlice = mod.exports.slice(0, MAX_EXPORTS_PER_MODULE);
      const suffix =
        mod.exports.length > MAX_EXPORTS_PER_MODULE
          ? ` (+${mod.exports.length - MAX_EXPORTS_PER_MODULE})`
          : '';
      const exportsCell =
        exportSlice.length > 0
          ? `${exportSlice.map((e) => `\`${e}\``).join(', ')}${suffix}`
          : '_none_';
      lines.push(
        `| ${mod.rank} | \`${mod.path}\` | ${mod.score.toFixed(4)} | ${mod.inDegree} / ${mod.outDegree} | ${exportsCell} |`
      );
    }
    lines.push('');
  }

  return redactSecrets(lines.join('\n'));
}

/**
 * Render `_agent/<slug>/wiki-index.md` summarizing directory hubs and linked project notes.
 */
export function renderAgentWikiIndex({
  project,
  projectName = '',
  headSha = '',
  defaultBranch = 'main',
  codeGraph = {},
  rankedModules = null,
  vaultNotes = [],
  updatedAt = new Date().toISOString(),
} = {}) {
  const slug = sanitizeProjectSlug(project) || String(project || 'project').trim();
  const displayName = String(projectName || slug).trim();
  const ranked = Array.isArray(rankedModules)
    ? rankedModules
    : rankRepoModulesWithPageRank(codeGraph);
  const shortSha = headSha ? headSha.slice(0, 12) : 'uncommitted';

  const groups = new Map();
  for (const mod of ranked) {
    const key = getTopGroupKey(mod.path);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(mod);
  }
  const sortedGroups = Array.from(groups.entries()).sort(
    (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])
  );

  const projectHumanNotes = (Array.isArray(vaultNotes) ? vaultNotes : [])
    .filter((n) => {
      const p = String(typeof n === 'string' ? n : n?.path || '').trim();
      return p.startsWith(`projects/${slug}/`) && p.endsWith('.md');
    })
    .map((n) => (typeof n === 'string' ? { path: n, title: '' } : n))
    .sort((a, b) => String(a.path).localeCompare(String(b.path)));

  const lines = [
    '---',
    `title: ${yamlQuote(`${displayName} Wiki Index`)}`,
    `project: ${yamlQuote(slug)}`,
    'zone: "agent"',
    `head_sha: ${yamlQuote(headSha)}`,
    `default_branch: ${yamlQuote(defaultBranch)}`,
    'generated_by: "handoff-agent-wiki"',
    'readonly: true',
    `updated_at: ${yamlQuote(updatedAt)}`,
    'tags: [agent-wiki, wiki-index]',
    '---',
    '',
    `# ${displayName} Wiki Index`,
    '',
    `- **Branch:** \`${defaultBranch}\` · **HEAD:** \`${shortSha}\` · **Modules:** ${ranked.length}`,
    `- **Generated Artifacts:** [[_agent/${slug}/repo-map|Repo Map]] · [[_agent/${slug}/architecture.canvas|Architecture Canvas]] · [[_agent/cross-project.base|Cross-Project Base]]`,
    '',
    '## Architecture Areas',
    '',
  ];

  if (sortedGroups.length === 0) {
    lines.push('_No indexed source directories._', '');
  } else {
    for (const [groupKey, mods] of sortedGroups.slice(0, 25)) {
      const topHub = mods[0];
      lines.push(
        `- **\`${groupKey}\`** (${mods.length} file${mods.length === 1 ? '' : 's'}) — top hub: \`${topHub.path}\` (PPR ${topHub.score.toFixed(4)}, ${topHub.inDegree} inbound)`
      );
    }
    lines.push('');
  }

  lines.push('## Human Knowledge Notes', '');
  if (projectHumanNotes.length === 0) {
    lines.push(`_No human notes under \`projects/${slug}/\` yet._`, '');
  } else {
    for (const note of projectHumanNotes.slice(0, 50)) {
      const linkTarget = String(note.path).replace(/\.md$/i, '');
      const label = note.title ? `|${note.title}` : '';
      lines.push(`- [[${linkTarget}${label}]]`);
    }
    lines.push('');
  }

  return redactSecrets(lines.join('\n'));
}

/**
 * Render `_agent/<slug>/architecture.canvas` conforming to JSON Canvas 1.0.
 */
export function renderAgentArchitectureCanvas({
  project,
  projectName = '',
  headSha = '',
  codeGraph = {},
  rankedModules = null,
} = {}) {
  const slug = sanitizeProjectSlug(project) || String(project || 'project').trim();
  const displayName = String(projectName || slug).trim();
  const ranked = Array.isArray(rankedModules)
    ? rankedModules
    : rankRepoModulesWithPageRank(codeGraph);
  const rawEdges = Array.isArray(codeGraph?.edges) ? codeGraph.edges : [];
  const shortSha = headSha ? headSha.slice(0, 12) : 'uncommitted';

  const nodes = [];
  const edges = [];

  const rootId = deterministicCanvasId(`agent-root:${slug}`);
  nodes.push({
    id: rootId,
    type: 'text',
    text: `# ${displayName} Architecture\n\nHEAD: \`${shortSha}\`\nModules: ${ranked.length}`,
    x: 0,
    y: 0,
    width: 360,
    height: 120,
    color: '4',
  });

  const topModules = ranked.slice(0, MAX_CANVAS_MODULES);
  const groups = new Map();
  for (const mod of topModules) {
    const key = getTopGroupKey(mod.path);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(mod);
  }

  const canvasNodeIdByCodeId = new Map();
  let colIdx = 0;

  for (const [groupKey, mods] of groups.entries()) {
    const colX = colIdx * 380;
    const headerId = deterministicCanvasId(`agent-group:${slug}:${groupKey}`);
    nodes.push({
      id: headerId,
      type: 'text',
      text: `## ${groupKey}\n${mods.length} top module(s)`,
      x: colX,
      y: 180,
      width: 340,
      height: 75,
      color: '5',
    });
    edges.push({
      id: deterministicCanvasId(`agent-edge:${rootId}:${headerId}`),
      fromNode: rootId,
      toNode: headerId,
    });

    mods.forEach((mod, rowIdx) => {
      const nodeId = deterministicCanvasId(`agent-mod:${slug}:${mod.path}`);
      canvasNodeIdByCodeId.set(mod.id, nodeId);
      const exportPreview = mod.exports.slice(0, 6).join(', ');
      const bodyLines = [
        `### ${path.posix.basename(mod.path)}`,
        `\`${mod.path}\``,
        `PPR: ${mod.score.toFixed(4)} · in: ${mod.inDegree} · out: ${mod.outDegree}`,
      ];
      if (exportPreview) {
        bodyLines.push(`Exports: ${exportPreview}`);
      }
      nodes.push({
        id: nodeId,
        type: 'text',
        text: bodyLines.join('\n'),
        x: colX,
        y: 280 + rowIdx * 170,
        width: 340,
        height: 140,
        ...(mod.rank <= 3 ? { color: '3' } : {}),
      });
      edges.push({
        id: deterministicCanvasId(`agent-edge:${headerId}:${nodeId}`),
        fromNode: headerId,
        toNode: nodeId,
      });
    });

    colIdx += 1;
  }

  // Add import edges between the top ranked modules shown on the canvas
  const seenEdgeIds = new Set(edges.map((e) => e.id));
  for (const rawEdge of rawEdges) {
    if (!rawEdge || rawEdge.rel_type !== 'imports') continue;
    const fromCanvas = canvasNodeIdByCodeId.get(rawEdge.src_id);
    const toCanvas = canvasNodeIdByCodeId.get(rawEdge.dst_id);
    if (!fromCanvas || !toCanvas || fromCanvas === toCanvas) continue;
    const edgeId = deterministicCanvasId(`agent-imp:${fromCanvas}:${toCanvas}`);
    if (seenEdgeIds.has(edgeId)) continue;
    seenEdgeIds.add(edgeId);
    edges.push({
      id: edgeId,
      fromNode: fromCanvas,
      toNode: toCanvas,
      label: 'imports',
    });
  }

  return redactSecrets(JSON.stringify({ nodes, edges }, null, 2) + '\n');
}

/**
 * Render `_agent/cross-project.base` (Obsidian `.base` YAML) indexing all
 * generated `_agent/` wiki maps across projects.
 */
export function renderCrossProjectBase({ includeKanban = false } = {}) {
  const lines = [
    'filters:',
    '  and:',
    '    - \'file.inFolder("_agent")\'',
    '    - \'file.ext == "md"\'',
    'properties:',
    '  project:',
    '    displayName: Project',
    '  title:',
    '    displayName: Document',
    '  default_branch:',
    '    displayName: Branch',
    '  head_sha:',
    '    displayName: HEAD SHA',
    '  updated_at:',
    '    displayName: Updated',
    'views:',
    '  - type: table',
    '    name: Cross-Project Agent Wiki',
    '    order:',
    '      - project',
    '      - title',
    '      - default_branch',
    '      - head_sha',
    '      - updated_at',
    '  - type: cards',
    '    name: Project Maps',
    '    order:',
    '      - project',
    '      - title',
    '      - head_sha',
  ];

  if (includeKanban) {
    lines.push(
      '  - type: kanban',
      '    name: By Project',
      '    groupBy:',
      '      property: project',
      '      direction: ASC',
      '    order:',
      '      - title',
      '      - default_branch',
      '      - head_sha'
    );
  }

  return redactSecrets(lines.join('\n') + '\n');
}

function listProjectHumanNotes(vaultDir, slug, { fsImpl = fs } = {}) {
  const cleanSlug = sanitizeProjectSlug(slug);
  if (!vaultDir || !cleanSlug) return [];
  const projectDirAbs = path.join(path.resolve(vaultDir), 'projects', cleanSlug);
  if (!fsImpl.existsSync(projectDirAbs)) return [];

  const found = [];
  const stack = [''];
  while (stack.length > 0 && found.length < 200) {
    const relSub = stack.pop();
    const absDir = relSub ? path.join(projectDirAbs, relSub) : projectDirAbs;
    let entries;
    try {
      entries = fsImpl.readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry?.name || entry.name.startsWith('.')) continue;
      if (entry.isSymbolicLink && entry.isSymbolicLink()) continue;
      const subPath = relSub ? `${relSub}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        stack.push(subPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        found.push({ path: `projects/${cleanSlug}/${subPath}`, title: '' });
        if (found.length >= 200) break;
      }
    }
  }
  found.sort((a, b) => a.path.localeCompare(b.path));
  return found;
}

/**
 * Refresh `_agent/<slug>/repo-map.md`, `_agent/<slug>/wiki-index.md`,
 * `_agent/<slug>/architecture.canvas`, and `_agent/cross-project.base`
 * strictly for mapped projects whose default-branch HEAD SHA changed vs.
 * `prevRepoHeadShas` or that have an explicit Postgres `refreshRequests` flag.
 */
export function refreshAgentWiki({
  vaultDir,
  cwdByProject = {},
  projects = [],
  prevRepoHeadShas = {},
  refreshRequests = {},
  codeGraphsByProject = {},
  vaultNotes = null,
  getVaultNotes = null,
  includeKanban = false,
  force = false,
  nowFn = () => Date.now(),
  fsImpl = fs,
  execFileSyncFn = execFileSync,
} = {}) {
  const prevShas =
    prevRepoHeadShas && typeof prevRepoHeadShas === 'object' && !Array.isArray(prevRepoHeadShas)
      ? { ...prevRepoHeadShas }
      : {};
  const pendingRequests =
    refreshRequests && typeof refreshRequests === 'object' && !Array.isArray(refreshRequests)
      ? { ...refreshRequests }
      : {};
  const projectMap = new Map(
    (Array.isArray(projects) ? projects : [])
      .filter((p) => p && p.slug)
      .map((p) => [String(p.slug).trim(), p])
  );

  const nextWikiShas = { ...prevShas };
  const refreshedWikiShas = {};
  const remainingRequests = { ...pendingRequests };
  const consumedRequests = {};
  const headShasByProject = {};
  const resolvedCodeGraphs = { ...(codeGraphsByProject || {}) };
  const refreshedProjects = [];
  const skippedProjects = [];
  const writtenFiles = [];
  const redactedFiles = [];
  const updatedAt = new Date(Number(nowFn()) || Date.now()).toISOString();

  const mappedEntries = Object.entries(cwdByProject || {})
    .map(([rawSlug, repoCwd]) => [sanitizeProjectSlug(rawSlug), String(repoCwd || '').trim()])
    .filter(([slug, repoCwd]) => Boolean(slug && repoCwd && fsImpl.existsSync(repoCwd)))
    .sort((a, b) => a[0].localeCompare(b[0]));

  for (const [slug, repoCwd] of mappedEntries) {
    const projMeta = projectMap.get(slug) || { slug, name: slug, default_branch: 'main' };
    const defaultBranch = String(projMeta.default_branch || 'main').trim() || 'main';
    const { headSha, branch: resolvedBranch } = resolveRepoDefaultBranchHeadSha(repoCwd, {
      defaultBranch,
      execFileSyncFn,
    });
    headShasByProject[slug] = headSha;

    const repoMapRel = `_agent/${slug}/repo-map.md`;
    const wikiIndexRel = `_agent/${slug}/wiki-index.md`;
    const canvasRel = `_agent/${slug}/architecture.canvas`;
    const artifactsExist =
      fsImpl.existsSync(path.join(vaultDir, repoMapRel)) &&
      fsImpl.existsSync(path.join(vaultDir, wikiIndexRel)) &&
      fsImpl.existsSync(path.join(vaultDir, canvasRel));

    const prevSha = String(prevShas[slug] || '').trim();
    const requestEntry = pendingRequests[slug];
    const hasRefreshFlag = Boolean(requestEntry);
    const shaChanged = Boolean(headSha && headSha !== prevSha);
    const shouldRefresh = Boolean(force || hasRefreshFlag || shaChanged || !artifactsExist);

    if (!shouldRefresh) {
      skippedProjects.push(slug);
      continue;
    }

    const codeGraph =
      resolvedCodeGraphs[slug] || buildRepoCodeGraph({ repoRoot: repoCwd, project: slug, fsImpl });
    resolvedCodeGraphs[slug] = codeGraph;

    const rankedModules = rankRepoModulesWithPageRank(codeGraph);
    const projectName = String(projMeta.name || slug).trim();

    // Defer human note discovery strictly until a project actually refreshes (zero I/O on idle ticks).
    const projectVaultNotes = Array.isArray(vaultNotes)
      ? vaultNotes
      : typeof getVaultNotes === 'function'
        ? getVaultNotes(slug)
        : listProjectHumanNotes(vaultDir, slug, { fsImpl });

    const outputs = [
      [
        repoMapRel,
        renderAgentRepoMap({
          project: slug,
          projectName,
          headSha,
          defaultBranch: resolvedBranch,
          codeGraph,
          rankedModules,
          updatedAt,
        }),
      ],
      [
        wikiIndexRel,
        renderAgentWikiIndex({
          project: slug,
          projectName,
          headSha,
          defaultBranch: resolvedBranch,
          codeGraph,
          rankedModules,
          vaultNotes: projectVaultNotes,
          updatedAt,
        }),
      ],
      [
        canvasRel,
        renderAgentArchitectureCanvas({
          project: slug,
          projectName,
          headSha,
          codeGraph,
          rankedModules,
        }),
      ],
    ];

    for (const [relPath, content] of outputs) {
      const res = writeAgentZoneFile(vaultDir, relPath, content, { fsImpl });
      if (res.written) writtenFiles.push(res.relPath);
      if (res.redacted) redactedFiles.push(res.relPath);
    }

    if (headSha) {
      nextWikiShas[slug] = headSha;
      refreshedWikiShas[slug] = headSha;
    }
    if (hasRefreshFlag) {
      consumedRequests[slug] =
        requestEntry && typeof requestEntry === 'object'
          ? String(requestEntry.requestedAt || '')
          : '';
      delete remainingRequests[slug];
    }
    refreshedProjects.push(slug);
  }

  // Emit `_agent/cross-project.base` when at least one project refreshed or when missing
  const crossBaseRel = '_agent/cross-project.base';
  const crossBaseExists = fsImpl.existsSync(path.join(vaultDir, crossBaseRel));
  if (mappedEntries.length > 0 && (refreshedProjects.length > 0 || force || !crossBaseExists)) {
    const baseRes = writeAgentZoneFile(
      vaultDir,
      crossBaseRel,
      renderCrossProjectBase({ includeKanban }),
      { fsImpl }
    );
    if (baseRes.written) writtenFiles.push(baseRes.relPath);
    if (baseRes.redacted) redactedFiles.push(baseRes.relPath);
  }

  return {
    refreshedProjects,
    skippedProjects,
    writtenFiles,
    redactedFiles,
    nextWikiShas,
    refreshedWikiShas,
    remainingRequests,
    consumedRequests,
    headShasByProject,
    codeGraphsByProject: resolvedCodeGraphs,
    updatedAt,
  };
}

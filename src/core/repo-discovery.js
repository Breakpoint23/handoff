import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { expandHome, getWorkspaceRoots } from './config.js';
import { slugify } from './markdown.js';

const execFileAsync = promisify(execFile);

const SKIP_DIR_NAMES = new Set([
  'node_modules',
  'vendor',
  'dist',
  'build',
  'target',
  '__pycache__',
  'venv',
  '.venv',
  'coverage',
  'tmp',
  'temp',
]);

/**
 * Remove embedded HTTP(S) basic-auth credentials from a git remote URL
 * so personal access tokens or passwords are never leaked into the DB or Web UI.
 */
export function sanitizeGitRemoteUrl(rawUrl) {
  const value = String(rawUrl || '').trim();
  if (!value) return '';
  if (/^https?:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      if (parsed.username || parsed.password) {
        parsed.username = '';
        parsed.password = '';
      }
      return parsed.toString().replace(/\/+$/, '');
    } catch {
      return value.replace(/^(https?:\/\/)[^/@]+@/i, '$1').replace(/\/+$/, '');
    }
  }
  return value.replace(/\/+$/, '');
}

/**
 * Normalize a git remote URL or shorthand ("owner/repo") into a canonical
 * lowercase identity string ("github.com/owner/repo") for matching repos across runners.
 */
export function normalizeRepoIdentity(rawUrl) {
  const cleaned = sanitizeGitRemoteUrl(rawUrl);
  if (!cleaned) return '';
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(cleaned)) {
    return `github.com/${cleaned.toLowerCase().replace(/\.git$/i, '')}`;
  }
  const sshMatch = cleaned.match(/^(?:ssh:\/\/)?git@([^/:]+)[:/](.+)$/i);
  if (sshMatch) {
    const host = sshMatch[1].toLowerCase();
    const repoPath = sshMatch[2].replace(/^\/+/, '').replace(/\.git$/i, '').toLowerCase();
    return `${host}/${repoPath}`;
  }
  if (/^https?:\/\//i.test(cleaned)) {
    try {
      const parsed = new URL(cleaned);
      const repoPath = parsed.pathname.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
      return `${parsed.host.toLowerCase()}/${repoPath}`;
    } catch {
      return cleaned.toLowerCase().replace(/\.git$/i, '');
    }
  }
  return cleaned.toLowerCase().replace(/\.git$/i, '');
}

async function runGitSafe(cwd, args, { execFileFn = execFileAsync, timeoutMs = 2500 } = {}) {
  try {
    const res = await execFileFn('git', args, {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      encoding: 'utf8',
    });
    return { ok: true, stdout: String(res?.stdout || '').trim() };
  } catch {
    return { ok: false, stdout: '' };
  }
}

/**
 * Inspect a single local git repository directory without mutating it.
 */
export async function scanGitRepoMetadata(
  repoDir,
  { root = '', execFileFn = execFileAsync, timeoutMs = 2500 } = {}
) {
  const resolvedPath = path.resolve(repoDir);
  const name = path.basename(resolvedPath);
  const [remoteRes, branchRes, originHeadRes, statusRes] = await Promise.all([
    runGitSafe(resolvedPath, ['remote', 'get-url', 'origin'], { execFileFn, timeoutMs }),
    runGitSafe(resolvedPath, ['rev-parse', '--abbrev-ref', 'HEAD'], { execFileFn, timeoutMs }),
    runGitSafe(resolvedPath, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], {
      execFileFn,
      timeoutMs,
    }),
    runGitSafe(resolvedPath, ['status', '--porcelain=v1'], { execFileFn, timeoutMs }),
  ]);

  const remoteUrl = sanitizeGitRemoteUrl(remoteRes.ok ? remoteRes.stdout : '');
  const currentBranch = branchRes.ok && branchRes.stdout ? branchRes.stdout : '';
  let defaultBranch = '';
  if (originHeadRes.ok && originHeadRes.stdout) {
    defaultBranch = originHeadRes.stdout.replace(/^origin\//, '').trim();
  }
  if (!defaultBranch && currentBranch && currentBranch !== 'HEAD') {
    defaultBranch = currentBranch;
  }
  if (!defaultBranch) {
    defaultBranch = 'main';
  }

  const dirtyLines =
    statusRes.ok && statusRes.stdout
      ? statusRes.stdout.split('\n').filter((line) => line.trim().length > 0)
      : [];

  return {
    name,
    slug: slugify(name),
    path: resolvedPath,
    root: root ? path.resolve(root) : path.dirname(resolvedPath),
    remoteUrl,
    branch: currentBranch || defaultBranch,
    defaultBranch,
    dirty: dirtyLines.length > 0,
    dirtyCount: dirtyLines.length,
  };
}

function hasGitMarker(dirPath, fsImpl = fs) {
  try {
    return fsImpl.existsSync(path.join(dirPath, '.git'));
  } catch {
    return false;
  }
}

/**
 * Scan configured workspace roots (e.g. ~/github, ~/code) on a host runner for local .git repos.
 * Stops descending into a directory once a .git marker is found, skips hidden/build folders,
 * and annotates each repo with any existing mapped project slug.
 */
export async function scanWorkspaceRootsForGitRepos({
  roots = [],
  mappedPaths = {},
  maxDepth = 2,
  maxRepos = 100,
  execFileFn = execFileAsync,
  fsImpl = fs,
  timeoutMs = 2500,
} = {}) {
  const safeDepth = Math.min(4, Math.max(1, Number(maxDepth || 2)));
  const safeMax = Math.min(250, Math.max(1, Number(maxRepos || 100)));

  const slugByResolvedPath = new Map();
  for (const [slug, mappedDir] of Object.entries(mappedPaths || {})) {
    if (!slug || slug === 'general' || !mappedDir) continue;
    slugByResolvedPath.set(path.resolve(String(mappedDir)), slug);
  }

  const candidateDirs = [];
  const seenPaths = new Set();

  const walk = (dir, root, depth) => {
    if (candidateDirs.length >= safeMax) return;
    let entries;
    try {
      entries = fsImpl.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (candidateDirs.length >= safeMax) break;
      if (!entry || !entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || SKIP_DIR_NAMES.has(entry.name)) continue;

      const fullPath = path.resolve(dir, entry.name);
      if (seenPaths.has(fullPath)) continue;

      if (hasGitMarker(fullPath, fsImpl)) {
        seenPaths.add(fullPath);
        candidateDirs.push({ dir: fullPath, root });
        continue;
      }

      if (depth < safeDepth) {
        walk(fullPath, root, depth + 1);
      }
    }
  };

  for (const rawRoot of Array.isArray(roots) ? roots : []) {
    if (!rawRoot) continue;
    const resolvedRoot = path.resolve(String(rawRoot));
    try {
      if (!fsImpl.existsSync(resolvedRoot) || !fsImpl.statSync(resolvedRoot).isDirectory()) {
        continue;
      }
    } catch {
      continue;
    }

    // If the configured root itself is a git repository, record it directly
    if (hasGitMarker(resolvedRoot, fsImpl)) {
      if (!seenPaths.has(resolvedRoot) && candidateDirs.length < safeMax) {
        seenPaths.add(resolvedRoot);
        candidateDirs.push({ dir: resolvedRoot, root: resolvedRoot });
      }
      continue;
    }

    walk(resolvedRoot, resolvedRoot, 1);
  }

  const repos = [];
  for (const item of candidateDirs) {
    const meta = await scanGitRepoMetadata(item.dir, {
      root: item.root,
      execFileFn,
      timeoutMs,
    });
    repos.push({
      ...meta,
      mappedProjectSlug: slugByResolvedPath.get(meta.path) || '',
    });
  }

  repos.sort((a, b) => {
    const nameCmp = String(a.name || '').localeCompare(String(b.name || ''));
    return nameCmp !== 0 ? nameCmp : String(a.path || '').localeCompare(String(b.path || ''));
  });

  return {
    roots: (Array.isArray(roots) ? roots : []).map((r) => path.resolve(String(r))),
    repos,
    scannedAt: new Date().toISOString(),
  };
}

/**
 * Compute runner ownership & automatic routing metadata for a single Handoff project.
 */
export function computeProjectOwnership(project, runners = []) {
  const slug = project?.slug || '';
  const preferredRunnerId = String(project?.preferred_runner_id || '').trim();
  const owners = [];

  for (const r of Array.isArray(runners) ? runners : []) {
    if (!r || !r.id) continue;
    const projectsList = Array.isArray(r.capabilities?.projects) ? r.capabilities.projects : [];
    const projectPaths = r.capabilities?.projectPaths || {};
    const mappedPath = projectPaths[slug] || '';
    if (!projectsList.includes(slug) && !mappedPath) continue;
    owners.push({
      runnerId: r.id,
      runnerName: r.name || r.id,
      hostname: r.hostname || '',
      isOnline: Boolean(r.is_online),
      path: mappedPath,
      isPreferred: Boolean(preferredRunnerId && preferredRunnerId === r.id),
    });
  }

  owners.sort((a, b) => {
    if (a.isPreferred !== b.isPreferred) return a.isPreferred ? -1 : 1;
    if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
    return String(a.runnerName).localeCompare(String(b.runnerName));
  });

  const preferredRunner = preferredRunnerId
    ? (runners || []).find((r) => r.id === preferredRunnerId) || null
    : null;

  let routingMode = 'unmapped';
  let effectiveRunnerId = '';
  let effectiveRunnerName = '';

  if (preferredRunnerId) {
    routingMode = 'pinned';
    effectiveRunnerId = preferredRunnerId;
    effectiveRunnerName = preferredRunner?.name || preferredRunnerId;
  } else if (owners.length === 1) {
    routingMode = 'auto_single';
    effectiveRunnerId = owners[0].runnerId;
    effectiveRunnerName = owners[0].runnerName;
  } else if (owners.length > 1) {
    routingMode = 'auto_multi';
    const onlineOwner = owners.find((o) => o.isOnline) || owners[0];
    effectiveRunnerId = onlineOwner.runnerId;
    effectiveRunnerName = onlineOwner.runnerName;
  }

  return {
    slug,
    preferredRunnerId,
    owners,
    routingMode,
    effectiveRunnerId,
    effectiveRunnerName,
    hasOnlineOwner: owners.some((o) => o.isOnline),
  };
}

/**
 * Aggregate discovered local git repos across all connected runners and classify
 * mapped vs. unmapped repos against current Handoff projects.
 */
export function computeDiscoveredReposCatalog({ runners = [], projects = [] } = {}) {
  const projectBySlug = new Map();
  const projectByIdentity = new Map();
  for (const p of Array.isArray(projects) ? projects : []) {
    if (!p || !p.slug || p.slug === 'general') continue;
    projectBySlug.set(p.slug, p);
    const ident = normalizeRepoIdentity(p.repo);
    if (ident && !projectByIdentity.has(ident)) {
      projectByIdentity.set(ident, p);
    }
  }

  const all = [];
  const unmapped = [];
  const workspaceRootsByRunner = {};
  let runnersScanned = 0;

  for (const r of Array.isArray(runners) ? runners : []) {
    if (!r || !r.id) continue;
    const caps = r.capabilities || {};
    const roots = Array.isArray(caps.workspaceRoots)
      ? caps.workspaceRoots
      : caps.projectsDir
        ? [caps.projectsDir]
        : [];
    workspaceRootsByRunner[r.id] = roots;

    const discovered = Array.isArray(caps.discoveredRepos) ? caps.discoveredRepos : [];
    if (Array.isArray(caps.discoveredRepos)) runnersScanned++;

    const runnerProjectPaths = caps.projectPaths || {};
    const mappedSlugByPath = new Map();
    for (const [slug, dir] of Object.entries(runnerProjectPaths)) {
      if (!slug || slug === 'general' || !dir) continue;
      if (!projectBySlug.has(slug)) continue;
      mappedSlugByPath.set(path.resolve(String(dir)), slug);
    }

    for (const repo of discovered) {
      if (!repo || !repo.path) continue;
      const resolvedPath = path.resolve(String(repo.path));
      const sanitizedRemote = sanitizeGitRemoteUrl(repo.remoteUrl || '');
      const identity = normalizeRepoIdentity(sanitizedRemote);

      const mappedByPath = mappedSlugByPath.get(resolvedPath) || '';
      const mappedByHint =
        repo.mappedProjectSlug &&
        projectBySlug.has(repo.mappedProjectSlug) &&
        runnerProjectPaths[repo.mappedProjectSlug]
          ? repo.mappedProjectSlug
          : '';
      const mappedProjectSlug = mappedByPath || mappedByHint || '';
      const isMapped = Boolean(mappedProjectSlug);

      const suggestedSlug = slugify(repo.slug || repo.name || path.basename(resolvedPath));
      let existingProject = null;
      if (!isMapped) {
        if (identity && projectByIdentity.has(identity)) {
          existingProject = projectByIdentity.get(identity);
        } else if (suggestedSlug && projectBySlug.has(suggestedSlug)) {
          existingProject = projectBySlug.get(suggestedSlug);
        }
      }

      const entry = {
        key: `${r.id}::${resolvedPath}`,
        runnerId: r.id,
        runnerName: r.name || r.id,
        runnerHostname: r.hostname || '',
        runnerOnline: Boolean(r.is_online),
        name: repo.name || path.basename(resolvedPath),
        slug: suggestedSlug,
        path: resolvedPath,
        root: repo.root || '',
        remoteUrl: sanitizedRemote,
        branch: repo.branch || repo.defaultBranch || 'main',
        defaultBranch: repo.defaultBranch || repo.branch || 'main',
        dirty: Boolean(repo.dirty),
        dirtyCount: Number(repo.dirtyCount || 0),
        isMapped,
        mappedProjectSlug,
        existingProjectSlug: existingProject?.slug || '',
        existingProjectName: existingProject?.name || '',
      };

      all.push(entry);
      if (!isMapped) {
        unmapped.push(entry);
      }
    }
  }

  unmapped.sort((a, b) => {
    if (a.runnerOnline !== b.runnerOnline) return a.runnerOnline ? -1 : 1;
    const runnerCmp = String(a.runnerName).localeCompare(String(b.runnerName));
    if (runnerCmp !== 0) return runnerCmp;
    return String(a.name).localeCompare(String(b.name));
  });

  return {
    unmapped,
    repos: all,
    runnersScanned,
    workspaceRootsByRunner,
  };
}

function extractRepoDirName(repoUrl) {
  if (!repoUrl) return '';
  const cleaned = String(repoUrl).trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  const parts = cleaned.split(/[/:]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/**
 * Resolve a Handoff project slug to a local working directory on this host machine.
 */
export function resolveProjectPath(projectSlug, projectMeta, config = {}, searchRoot = null) {
  const mapped = config.projectPaths && config.projectPaths[projectSlug];
  if (mapped) {
    const resolved = path.resolve(expandHome(mapped));
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return { path: resolved, source: 'config' };
    }
  }

  if (projectMeta && projectMeta.repo && !/^https?:\/\/|^git@/i.test(projectMeta.repo)) {
    const resolvedRepo = path.resolve(expandHome(projectMeta.repo));
    if (fs.existsSync(resolvedRepo) && fs.statSync(resolvedRepo).isDirectory()) {
      return { path: resolvedRepo, source: 'project_repo' };
    }
  }

  const scanRoots = getWorkspaceRoots(config, { searchRoot });
  const repoHint = extractRepoDirName(projectMeta?.repo || '');
  const targetSlugs = new Set([slugify(projectSlug)]);
  if (repoHint) targetSlugs.add(slugify(repoHint));
  if (projectMeta?.name) targetSlugs.add(slugify(projectMeta.name));

  for (const parentDir of scanRoots) {
    if (!fs.existsSync(parentDir)) continue;
    try {
      const entries = fs.readdirSync(parentDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        if (targetSlugs.has(slugify(entry.name))) {
          return { path: path.join(parentDir, entry.name), source: 'auto_sibling' };
        }
      }
    } catch {
      // Ignore unreadable parent directory
    }
  }

  return null;
}

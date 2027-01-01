import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { defaultExecCommand } from './harnesses/base.js';
import { isHygieneProtectedBranch } from './git-hygiene.js';
import { resolveSecurityProfile } from './hardening.js';

/**
 * Branch-keyed & detached Git worktree lifecycle manager (FEAT-091).
 *
 * Safety invariants:
 * - Worktree paths are strictly confined outside `mainRepoCwd` under `<worktreeRoot>/<safeProjectSlug>/`.
 * - Writable branch worktrees are branch-keyed (`branch-<safeBranchSlug>-<hash8>`) so stacked
 *   single-branch ticket batches reuse the same worktree sequentially without branch collisions.
 * - Detached read-only `plan` snapshots (`plan-<safeItemId>-<shortSessionId>`) never lock a named branch ref.
 * - Never runs `git worktree add --force` or `git worktree remove --force`, and never falls back to `mainRepoCwd`.
 * - `.worktreeinclude` copies only gitignored regular files confined inside `mainRepoCwd`, rejects
 *   path traversal and escaping symlinks, caps file count (100) and total bytes (50 MiB), never
 *   clobbers existing/tracked files (`COPYFILE_EXCL`), and fails closed in `HANDOFF_PROFILE=hardened`.
 * - `node_modules` symlinking runs only when `node_modules` is gitignored and `package-lock.json`
 *   blob OID matches `mainRepoCwd` `HEAD` in both repos.
 */

const DEFAULT_WORKTREE_DIR_NAME = '.handoff-worktrees';
const MAX_WORKTREE_INCLUDE_FILES = 100;
const MAX_WORKTREE_INCLUDE_BYTES = 50 * 1024 * 1024;
const WORKTREE_INCLUDE_FILENAME = '.worktreeinclude';
const SHORT_SESSION_MAX_LEN = 12;
const SHORT_SESSION_MIN_LEN = 6;

function createWorktreeError(code, message, details = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, details);
  return err;
}

function isExecOk(res) {
  if (!res || typeof res !== 'object') return false;
  if (typeof res.code === 'number') return res.code === 0;
  return Boolean(res.ok);
}

function isInsideDir(realParent, realTarget) {
  const parent = path.resolve(realParent);
  const target = path.resolve(realTarget);
  if (target === parent) return true;
  const prefix = parent.endsWith(path.sep) ? parent : parent + path.sep;
  return target.startsWith(prefix);
}

function realpathThroughExistingAncestor(targetPath, fsImpl = fs) {
  const resolved = path.resolve(targetPath);
  const trailing = [];
  let cursor = resolved;

  while (true) {
    if (fsImpl.existsSync(cursor)) {
      const realCursor = fsImpl.realpathSync(cursor);
      return trailing.length > 0 ? path.join(realCursor, ...trailing) : realCursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    trailing.unshift(path.basename(cursor));
    cursor = parent;
  }
}

function pathExistsOrIsSymlink(targetPath, fsImpl = fs) {
  try {
    fsImpl.lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function sanitizeSegment(raw, fallback, maxLen = 48) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/\.+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/^-+|-+$/g, '');
  return cleaned || fallback;
}

function sanitizeProjectSlug(projectSlug) {
  const raw = String(projectSlug || '').trim();
  if (!raw || raw.includes('\0') || raw.includes('..') || raw.includes('/') || raw.includes('\\')) {
    throw createWorktreeError(
      'WORKTREE_INVALID_PROJECT_SLUG',
      `Invalid projectSlug for worktree path: "${raw}"`
    );
  }
  const safe = sanitizeSegment(raw, '', 64);
  if (!safe) {
    throw createWorktreeError(
      'WORKTREE_INVALID_PROJECT_SLUG',
      `Invalid projectSlug for worktree path: "${raw}"`
    );
  }
  return safe;
}

function normalizeBranchName(raw = '') {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('refs/heads/')) {
    s = s.slice('refs/heads/'.length);
  }
  return s;
}

function normalizeAndValidateBranch(rawBranch) {
  const branch = normalizeBranchName(rawBranch);
  if (
    !branch ||
    branch.includes('\0') ||
    branch.includes('..') ||
    branch.includes('@{') ||
    branch.includes('\\') ||
    branch.startsWith('-') ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.endsWith('.') ||
    branch.endsWith('.lock') ||
    branch.includes('//') ||
    /[\s~^:?*[\]\x00-\x1f\x7f]/.test(branch)
  ) {
    throw createWorktreeError('WORKTREE_INVALID_BRANCH', `Invalid git branch name: "${rawBranch}"`);
  }
  return branch;
}

function normalizeShortSessionId(sessionId) {
  const raw = String(sessionId || '').trim();
  if (!raw) return '';
  const alnum = raw.toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (alnum.length >= SHORT_SESSION_MIN_LEN) {
    return alnum.slice(0, SHORT_SESSION_MAX_LEN);
  }
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, SHORT_SESSION_MAX_LEN);
}

function resolveEffectiveWorktreeRoot({ projectsDir = '', worktreeRoot = '', mainRepoCwd = '', fsImpl = fs } = {}) {
  let rawRoot = '';
  if (String(worktreeRoot || '').trim()) {
    rawRoot = path.resolve(String(worktreeRoot).trim());
  } else if (String(projectsDir || '').trim()) {
    rawRoot = path.join(path.resolve(String(projectsDir).trim()), DEFAULT_WORKTREE_DIR_NAME);
  } else if (String(mainRepoCwd || '').trim()) {
    rawRoot = path.join(path.dirname(path.resolve(String(mainRepoCwd).trim())), DEFAULT_WORKTREE_DIR_NAME);
  } else {
    throw createWorktreeError(
      'WORKTREE_INVALID_ROOT',
      'One of worktreeRoot, projectsDir, or mainRepoCwd is required to resolve worktree root.'
    );
  }

  const realRoot = realpathThroughExistingAncestor(rawRoot, fsImpl);

  if (String(mainRepoCwd || '').trim()) {
    const realMain = realpathThroughExistingAncestor(String(mainRepoCwd).trim(), fsImpl);
    if (isInsideDir(realMain, realRoot) || isInsideDir(realRoot, realMain)) {
      throw createWorktreeError(
        'WORKTREE_INVALID_ROOT',
        `Worktree root (${realRoot}) must be strictly outside mainRepoCwd (${realMain}).`
      );
    }
  }

  return realRoot;
}

function assertConfinedTarget(realContainer, targetPath, label, fsImpl = fs) {
  const realTarget = realpathThroughExistingAncestor(targetPath, fsImpl);
  if (!isInsideDir(realContainer, realTarget) || realTarget === realContainer) {
    throw createWorktreeError(
      'WORKTREE_OUTSIDE_ROOT',
      `${label} (${realTarget}) escapes confined worktree root (${realContainer}).`
    );
  }
  return realTarget;
}

function parseWorktreeListPorcelain(stdout = '', fsImpl = fs) {
  const entries = [];
  let current = null;

  const flush = () => {
    if (!current || !current.path) return;
    let realPath = path.resolve(current.path);
    try {
      if (fsImpl.existsSync(current.path)) {
        realPath = fsImpl.realpathSync(current.path);
      } else {
        realPath = realpathThroughExistingAncestor(current.path, fsImpl);
      }
    } catch {
      realPath = path.resolve(current.path);
    }
    entries.push({ ...current, realPath });
    current = null;
  };

  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }
    if (line.startsWith('worktree ')) {
      flush();
      current = {
        path: line.slice('worktree '.length).trim(),
        head: '',
        branch: '',
        detached: false,
        bare: false,
        locked: false,
        lockedReason: '',
        prunable: false,
        prunableReason: '',
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length).trim();
    } else if (line.startsWith('branch ')) {
      current.branch = normalizeBranchName(line.slice('branch '.length).trim());
    } else if (line === 'detached') {
      current.detached = true;
    } else if (line === 'bare') {
      current.bare = true;
    } else if (line === 'locked' || line.startsWith('locked ')) {
      current.locked = true;
      current.lockedReason = line.slice('locked'.length).trim();
    } else if (line === 'prunable' || line.startsWith('prunable ')) {
      current.prunable = true;
      current.prunableReason = line.slice('prunable'.length).trim();
    }
  }
  flush();
  return entries;
}

async function listGitWorktrees(realMainRepo, { execFn = defaultExecCommand, fsImpl = fs, timeoutMs = 10000, env } = {}) {
  const res = await execFn('git', ['-C', realMainRepo, 'worktree', 'list', '--porcelain'], {
    timeoutMs,
    env,
  });
  if (!isExecOk(res)) {
    throw createWorktreeError(
      'WORKTREE_GIT_ERROR',
      `Failed to list git worktrees for ${realMainRepo}: ${res?.stderr || res?.stdout || 'unknown error'}`
    );
  }
  return parseWorktreeListPorcelain(res.stdout, fsImpl);
}

function isVerifiedNodeModulesSymlink(worktreePath, realMainRepo, fsImpl = fs) {
  const linkPath = path.join(worktreePath, 'node_modules');
  const mainNodeModules = path.join(realMainRepo, 'node_modules');
  try {
    const lstat = fsImpl.lstatSync(linkPath);
    if (!lstat.isSymbolicLink()) return false;
    if (!fsImpl.existsSync(mainNodeModules)) return false;
    const realMainNm = fsImpl.realpathSync(mainNodeModules);
    if (!isInsideDir(realMainRepo, realMainNm)) return false;
    const realLink = fsImpl.realpathSync(linkPath);
    return realLink === realMainNm;
  } catch {
    return false;
  }
}

async function inspectWorktreeDirtiness({
  worktreePath,
  realMainRepo,
  execFn = defaultExecCommand,
  fsImpl = fs,
  timeoutMs = 10000,
  env,
}) {
  const hasVerifiedNodeModulesSymlink = isVerifiedNodeModulesSymlink(worktreePath, realMainRepo, fsImpl);
  const res = await execFn('git', ['-C', worktreePath, 'status', '--porcelain'], {
    timeoutMs,
    env,
  });
  if (!isExecOk(res)) {
    return {
      dirty: true,
      statusFailed: true,
      hasVerifiedNodeModulesSymlink,
      dirtyEntries: [res?.stderr || 'git status failed'],
    };
  }
  const lines = String(res.stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean);

  if (lines.length === 0) {
    return {
      dirty: false,
      statusFailed: false,
      hasVerifiedNodeModulesSymlink,
      dirtyEntries: [],
    };
  }

  const dirtyEntries = lines.filter((line) => {
    const trimmed = line.trim();
    const isUntrackedNodeModules = trimmed === '?? node_modules' || trimmed === '?? node_modules/';
    return !(isUntrackedNodeModules && hasVerifiedNodeModulesSymlink);
  });

  return {
    dirty: dirtyEntries.length > 0,
    statusFailed: false,
    hasVerifiedNodeModulesSymlink,
    dirtyEntries,
  };
}

function hasNoEscapingSymlinkAncestors(realRoot, relPath, fsImpl = fs) {
  const parts = String(relPath || '')
    .split('/')
    .filter(Boolean);
  let cursor = realRoot;
  for (const part of parts) {
    cursor = path.join(cursor, part);
    if (!pathExistsOrIsSymlink(cursor, fsImpl)) {
      break;
    }
    let st;
    try {
      st = fsImpl.lstatSync(cursor);
    } catch {
      return false;
    }
    if (st.isSymbolicLink()) {
      return false;
    }
    let realCursor;
    try {
      realCursor = fsImpl.realpathSync(cursor);
    } catch {
      return false;
    }
    if (!isInsideDir(realRoot, realCursor)) {
      return false;
    }
  }
  return true;
}

function validateWorktreeIncludePattern(rawPattern) {
  if (rawPattern.includes('\0')) {
    return { ok: false, reason: 'invalid_pattern_nul' };
  }
  const pattern = rawPattern.trim();
  if (!pattern) return { ok: false, reason: 'empty' };
  if (pattern.startsWith('/') || pattern.startsWith('\\') || /^[a-zA-Z]:/.test(pattern)) {
    return { ok: false, reason: 'invalid_pattern_absolute' };
  }
  if (pattern.startsWith('~')) {
    return { ok: false, reason: 'invalid_pattern_home' };
  }
  if (pattern.startsWith(':')) {
    return { ok: false, reason: 'invalid_pattern_pathspec_magic' };
  }
  if (pattern.startsWith('!')) {
    return { ok: false, reason: 'invalid_pattern_negation' };
  }
  if (pattern.includes('\\')) {
    return { ok: false, reason: 'invalid_pattern_backslash' };
  }
  const segments = pattern.split('/');
  if (segments.some((seg) => seg === '..')) {
    return { ok: false, reason: 'invalid_pattern_traversal' };
  }
  return { ok: true, pattern };
}

async function resolveCommitRef(realMainRepo, candidates, { execFn = defaultExecCommand, timeoutMs = 8000, env }) {
  for (const raw of candidates) {
    const ref = String(raw || '').trim();
    if (!ref) continue;
    const res = await execFn('git', ['-C', realMainRepo, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], {
      timeoutMs,
      env,
    });
    if (isExecOk(res) && res.stdout) {
      return ref;
    }
  }
  return 'HEAD';
}

function extractDetachedPlanShortSessionId(worktreePath) {
  const base = path.basename(worktreePath);
  if (!base.startsWith('plan-')) return '';
  const lastDash = base.lastIndexOf('-');
  if (lastDash <= 'plan-'.length) return '';
  return base.slice(lastDash + 1);
}

/**
 * Resolve a deterministic, branch-keyed worktree path strictly outside `mainRepoCwd`:
 * `<worktreeRoot>/<safeProjectSlug>/branch-<safeBranchSlug>-<hash8>`
 */
export function resolveBranchWorktreePath({
  projectsDir = '',
  worktreeRoot = '',
  mainRepoCwd = '',
  projectSlug,
  branch,
  fsImpl = fs,
} = {}) {
  const safeProjectSlug = sanitizeProjectSlug(projectSlug);
  const normalizedBranch = normalizeAndValidateBranch(branch);
  const effectiveRoot = resolveEffectiveWorktreeRoot({ projectsDir, worktreeRoot, mainRepoCwd, fsImpl });
  const projectDir = assertConfinedTarget(
    effectiveRoot,
    path.join(effectiveRoot, safeProjectSlug),
    'Project worktree directory',
    fsImpl
  );
  const safeBranchSlug = sanitizeSegment(normalizedBranch, 'branch', 48);
  const hash8 = crypto.createHash('sha256').update(normalizedBranch).digest('hex').slice(0, 8);
  const dirName = `branch-${safeBranchSlug}-${hash8}`;
  return assertConfinedTarget(projectDir, path.join(projectDir, dirName), 'Branch worktree path', fsImpl);
}

/**
 * Resolve an ephemeral per-session detached worktree path for read-only `plan` snapshots:
 * `<worktreeRoot>/<safeProjectSlug>/plan-<safeItemId>-<shortSessionId>`
 */
export function resolveDetachedPlanWorktreePath({
  projectsDir = '',
  worktreeRoot = '',
  mainRepoCwd = '',
  projectSlug,
  itemId,
  sessionId,
  fsImpl = fs,
} = {}) {
  const safeProjectSlug = sanitizeProjectSlug(projectSlug);
  const safeItemId = sanitizeSegment(itemId, 'item', 48);
  const shortSessionId = normalizeShortSessionId(sessionId);
  if (!shortSessionId) {
    throw createWorktreeError(
      'WORKTREE_INVALID_SESSION_ID',
      'sessionId is required to resolve a detached plan worktree path.'
    );
  }
  const effectiveRoot = resolveEffectiveWorktreeRoot({ projectsDir, worktreeRoot, mainRepoCwd, fsImpl });
  const projectDir = assertConfinedTarget(
    effectiveRoot,
    path.join(effectiveRoot, safeProjectSlug),
    'Project worktree directory',
    fsImpl
  );
  const dirName = `plan-${safeItemId}-${shortSessionId}`;
  return assertConfinedTarget(projectDir, path.join(projectDir, dirName), 'Detached plan worktree path', fsImpl);
}

/**
 * Copy gitignored regular files listed in `<mainRepoCwd>/.worktreeinclude` into `worktreePath`
 * with strict path confinement, symlink rejection, file/byte caps, non-clobbering copy, and
 * hardened-profile fail-closed enforcement.
 */
export async function applyWorktreeInclude({
  mainRepoCwd,
  worktreePath,
  hardenedProfile = false,
  allowWorktreeInclude = false,
  env = process.env,
  maxFiles = MAX_WORKTREE_INCLUDE_FILES,
  maxBytes = MAX_WORKTREE_INCLUDE_BYTES,
  execFn = defaultExecCommand,
  fsImpl = fs,
  timeoutMs = 10000,
} = {}) {
  const isHardened = Boolean(hardenedProfile) || resolveSecurityProfile({}, env).profile === 'hardened';
  if (isHardened && !allowWorktreeInclude) {
    return {
      ok: true,
      applied: false,
      skipped: true,
      reason: 'hardened_profile_disabled',
      copied: [],
      rejected: [],
      totalBytes: 0,
    };
  }

  const realMainRepo = fsImpl.realpathSync(path.resolve(mainRepoCwd));
  const realWorktree = fsImpl.realpathSync(path.resolve(worktreePath));
  const includeFile = path.join(realMainRepo, WORKTREE_INCLUDE_FILENAME);

  if (!pathExistsOrIsSymlink(includeFile, fsImpl)) {
    return {
      ok: true,
      applied: false,
      skipped: true,
      reason: 'no_worktreeinclude',
      copied: [],
      rejected: [],
      totalBytes: 0,
    };
  }

  const includeStat = fsImpl.lstatSync(includeFile);
  if (includeStat.isSymbolicLink() || !includeStat.isFile()) {
    return {
      ok: true,
      applied: false,
      skipped: true,
      reason: 'invalid_worktreeinclude_file',
      copied: [],
      rejected: [{ entry: WORKTREE_INCLUDE_FILENAME, reason: 'symlink_or_non_regular_file' }],
      totalBytes: 0,
    };
  }

  const realIncludeFile = fsImpl.realpathSync(includeFile);
  if (!isInsideDir(realMainRepo, realIncludeFile)) {
    return {
      ok: true,
      applied: false,
      skipped: true,
      reason: 'invalid_worktreeinclude_file',
      copied: [],
      rejected: [{ entry: WORKTREE_INCLUDE_FILENAME, reason: 'outside_main_repo' }],
      totalBytes: 0,
    };
  }

  const rawContent = fsImpl.readFileSync(realIncludeFile, 'utf8');
  const validPatterns = [];
  const rejected = [];

  for (const rawLine of rawContent.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const checked = validateWorktreeIncludePattern(rawLine);
    if (!checked.ok) {
      rejected.push({ entry: trimmed, reason: checked.reason });
      continue;
    }
    validPatterns.push(checked.pattern);
  }

  if (validPatterns.length === 0) {
    return {
      ok: true,
      applied: false,
      skipped: true,
      reason: rejected.length > 0 ? 'all_patterns_rejected' : 'no_patterns',
      copied: [],
      rejected,
      totalBytes: 0,
    };
  }

  const pathspecs = [
    ...validPatterns.map((p) => `:(glob)${p.endsWith('/') ? `${p}**` : p}`),
    ':(exclude)node_modules',
    ':(exclude).venv',
  ];

  const lsRes = await execFn(
    'git',
    ['-C', realMainRepo, '-c', 'core.quotePath=false', 'ls-files', '--others', '--ignored', '--exclude-standard', '--', ...pathspecs],
    { timeoutMs, env }
  );
  if (!isExecOk(lsRes)) {
    throw createWorktreeError(
      'WORKTREE_INCLUDE_LS_FAILED',
      `Failed to enumerate .worktreeinclude candidates: ${lsRes?.stderr || lsRes?.stdout || 'unknown error'}`
    );
  }

  const candidates = Array.from(
    new Set(
      String(lsRes.stdout || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    )
  ).sort();

  const copied = [];
  let totalBytes = 0;

  for (const relPath of candidates) {
    const segs = relPath.split('/');
    if (
      relPath.includes('\0') ||
      relPath.startsWith('/') ||
      segs.some((s) => s === '..' || s === '.' || s === 'node_modules' || s === '.venv' || s === '.git')
    ) {
      rejected.push({ entry: relPath, reason: 'invalid_candidate_path' });
      continue;
    }

    const src = path.join(realMainRepo, ...segs);
    if (!hasNoEscapingSymlinkAncestors(realMainRepo, relPath, fsImpl)) {
      rejected.push({ entry: relPath, reason: 'symlink_rejected' });
      continue;
    }

    let lstat;
    try {
      lstat = fsImpl.lstatSync(src);
    } catch {
      rejected.push({ entry: relPath, reason: 'stat_failed' });
      continue;
    }
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      rejected.push({ entry: relPath, reason: 'non_regular_or_symlink' });
      continue;
    }

    let realSrc;
    try {
      realSrc = fsImpl.realpathSync(src);
    } catch {
      rejected.push({ entry: relPath, reason: 'realpath_failed' });
      continue;
    }
    if (!isInsideDir(realMainRepo, realSrc)) {
      rejected.push({ entry: relPath, reason: 'outside_main_repo' });
      continue;
    }

    const dst = path.join(realWorktree, ...segs);
    const parentRel = segs.slice(0, -1).join('/');
    if (parentRel && !hasNoEscapingSymlinkAncestors(realWorktree, parentRel, fsImpl)) {
      rejected.push({ entry: relPath, reason: 'destination_symlink_escape' });
      continue;
    }

    if (pathExistsOrIsSymlink(dst, fsImpl)) {
      rejected.push({ entry: relPath, reason: 'destination_exists' });
      continue;
    }

    if (copied.length >= maxFiles) {
      rejected.push({ entry: relPath, reason: 'max_files_exceeded' });
      continue;
    }
    if (totalBytes + lstat.size > maxBytes) {
      rejected.push({ entry: relPath, reason: 'max_bytes_exceeded' });
      continue;
    }

    const dstParent = path.dirname(dst);
    fsImpl.mkdirSync(dstParent, { recursive: true });
    const realDstParent = fsImpl.realpathSync(dstParent);
    if (!isInsideDir(realWorktree, realDstParent)) {
      rejected.push({ entry: relPath, reason: 'destination_outside_worktree' });
      continue;
    }

    try {
      fsImpl.copyFileSync(realSrc, dst, fs.constants.COPYFILE_EXCL);
      copied.push(relPath);
      totalBytes += lstat.size;
    } catch (err) {
      rejected.push({ entry: relPath, reason: err?.code === 'EEXIST' ? 'destination_exists' : 'copy_failed' });
    }
  }

  return {
    ok: true,
    applied: copied.length > 0,
    skipped: false,
    reason: copied.length > 0 ? 'applied' : 'no_matching_files',
    copied,
    rejected,
    totalBytes,
  };
}

/**
 * Symlink `<mainRepoCwd>/node_modules` into `<worktreePath>/node_modules` only when:
 * - `<mainRepoCwd>/node_modules` exists as a confined directory inside `mainRepoCwd`,
 * - `node_modules` is gitignored in both `mainRepoCwd` and `worktreePath`,
 * - `HEAD:package-lock.json` blob OID in `mainRepoCwd` matches both working-tree `package-lock.json` files.
 */
export async function linkNodeModulesIfLockfileMatches({
  mainRepoCwd,
  worktreePath,
  execFn = defaultExecCommand,
  fsImpl = fs,
  timeoutMs = 8000,
  env = process.env,
} = {}) {
  const realMainRepo = fsImpl.realpathSync(path.resolve(mainRepoCwd));
  const realWorktree = fsImpl.realpathSync(path.resolve(worktreePath));
  const mainNodeModules = path.join(realMainRepo, 'node_modules');
  const dstNodeModules = path.join(realWorktree, 'node_modules');

  if (!fsImpl.existsSync(mainNodeModules)) {
    return { linked: false, alreadyLinked: false, reason: 'no_main_node_modules' };
  }

  let realMainNm;
  try {
    realMainNm = fsImpl.realpathSync(mainNodeModules);
  } catch {
    return { linked: false, alreadyLinked: false, reason: 'no_main_node_modules' };
  }
  if (!isInsideDir(realMainRepo, realMainNm)) {
    return { linked: false, alreadyLinked: false, reason: 'main_node_modules_outside_repo' };
  }
  try {
    if (!fsImpl.statSync(realMainNm).isDirectory()) {
      return { linked: false, alreadyLinked: false, reason: 'main_node_modules_not_directory' };
    }
  } catch {
    return { linked: false, alreadyLinked: false, reason: 'no_main_node_modules' };
  }

  if (pathExistsOrIsSymlink(dstNodeModules, fsImpl)) {
    if (isVerifiedNodeModulesSymlink(realWorktree, realMainRepo, fsImpl)) {
      return {
        linked: true,
        alreadyLinked: true,
        reason: 'already_linked',
        targetPath: realMainNm,
        linkPath: dstNodeModules,
      };
    }
    return { linked: false, alreadyLinked: false, reason: 'destination_exists' };
  }

  const [mainIgnoreRes, wtIgnoreRes] = await Promise.all([
    execFn('git', ['-C', realMainRepo, 'check-ignore', '-q', 'node_modules'], { timeoutMs, env }),
    execFn('git', ['-C', realWorktree, 'check-ignore', '-q', 'node_modules'], { timeoutMs, env }),
  ]);
  if (!isExecOk(mainIgnoreRes) || !isExecOk(wtIgnoreRes)) {
    return { linked: false, alreadyLinked: false, reason: 'node_modules_not_ignored' };
  }

  const headLockRes = await execFn(
    'git',
    ['-C', realMainRepo, 'rev-parse', '--verify', '--quiet', 'HEAD:package-lock.json'],
    { timeoutMs, env }
  );
  const headOid = String(headLockRes?.stdout || '').trim();
  if (!isExecOk(headLockRes) || !headOid) {
    return { linked: false, alreadyLinked: false, reason: 'no_lockfile_in_head' };
  }

  const mainLock = path.join(realMainRepo, 'package-lock.json');
  const wtLock = path.join(realWorktree, 'package-lock.json');
  if (!pathExistsOrIsSymlink(mainLock, fsImpl) || !pathExistsOrIsSymlink(wtLock, fsImpl)) {
    return { linked: false, alreadyLinked: false, reason: 'missing_lockfile' };
  }

  const mainLockLstat = fsImpl.lstatSync(mainLock);
  const wtLockLstat = fsImpl.lstatSync(wtLock);
  if (mainLockLstat.isSymbolicLink() || !mainLockLstat.isFile() || wtLockLstat.isSymbolicLink() || !wtLockLstat.isFile()) {
    return { linked: false, alreadyLinked: false, reason: 'invalid_lockfile' };
  }

  const [mainHashRes, wtHashRes] = await Promise.all([
    execFn('git', ['-C', realMainRepo, 'hash-object', '--', mainLock], { timeoutMs, env }),
    execFn('git', ['-C', realMainRepo, 'hash-object', '--', wtLock], { timeoutMs, env }),
  ]);
  const mainOid = String(mainHashRes?.stdout || '').trim();
  const wtOid = String(wtHashRes?.stdout || '').trim();
  if (!isExecOk(mainHashRes) || !isExecOk(wtHashRes) || !mainOid || !wtOid) {
    return { linked: false, alreadyLinked: false, reason: 'lockfile_hash_failed' };
  }

  if (headOid !== mainOid || headOid !== wtOid) {
    return { linked: false, alreadyLinked: false, reason: 'lockfile_mismatch' };
  }

  fsImpl.symlinkSync(realMainNm, dstNodeModules, process.platform === 'win32' ? 'junction' : 'dir');
  return {
    linked: true,
    alreadyLinked: false,
    reason: 'linked',
    targetPath: realMainNm,
    linkPath: dstNodeModules,
  };
}

/**
 * Prepare either an ephemeral detached read-only `plan` snapshot worktree or a reusable
 * branch-keyed writable worktree.
 */
export async function prepareTicketWorktree({
  mainRepoCwd,
  projectsDir = '',
  worktreeRoot = '',
  projectSlug,
  itemId = '',
  sessionId = '',
  branch = '',
  baseBranch = '',
  detached = false,
  hardenedProfile = false,
  allowWorktreeInclude = false,
  bootstrap = !detached,
  execFn = defaultExecCommand,
  fsImpl = fs,
  timeoutMs = 15000,
  env = process.env,
} = {}) {
  if (!String(mainRepoCwd || '').trim() || !fsImpl.existsSync(mainRepoCwd)) {
    throw createWorktreeError('WORKTREE_INVALID_MAIN_REPO', `mainRepoCwd does not exist: "${mainRepoCwd}"`);
  }

  const realMainRepo = fsImpl.realpathSync(path.resolve(mainRepoCwd));
  const effectiveRoot = resolveEffectiveWorktreeRoot({
    projectsDir,
    worktreeRoot,
    mainRepoCwd: realMainRepo,
    fsImpl,
  });
  const safeProjectSlug = sanitizeProjectSlug(projectSlug);
  const projectWorktreeDir = assertConfinedTarget(
    effectiveRoot,
    path.join(effectiveRoot, safeProjectSlug),
    'Project worktree directory',
    fsImpl
  );

  let worktrees = await listGitWorktrees(realMainRepo, { execFn, fsImpl, timeoutMs, env });

  if (detached) {
    const planPath = resolveDetachedPlanWorktreePath({
      projectsDir,
      worktreeRoot: effectiveRoot,
      mainRepoCwd: realMainRepo,
      projectSlug,
      itemId,
      sessionId,
      fsImpl,
    });
    const normalizedBranch = branch ? normalizeAndValidateBranch(branch) : '';
    const normalizedBase = baseBranch ? normalizeAndValidateBranch(baseBranch) : '';
    const targetRef = await resolveCommitRef(
      realMainRepo,
      [
        normalizedBranch ? `refs/heads/${normalizedBranch}` : '',
        normalizedBranch,
        normalizedBase ? `refs/heads/${normalizedBase}` : '',
        normalizedBase ? `refs/remotes/origin/${normalizedBase}` : '',
        normalizedBase,
        'HEAD',
      ],
      { execFn, timeoutMs, env }
    );

    const existing = worktrees.find((w) => w.realPath === planPath);
    let reused = false;
    if (existing) {
      if (!existing.detached) {
        throw createWorktreeError(
          'WORKTREE_PATH_COLLISION',
          `Detached plan path ${planPath} is already occupied by a non-detached worktree.`
        );
      }
      reused = true;
    } else {
      if (pathExistsOrIsSymlink(planPath, fsImpl)) {
        throw createWorktreeError(
          'WORKTREE_PATH_EXISTS',
          `Detached plan worktree path already exists on disk: ${planPath}`
        );
      }
      fsImpl.mkdirSync(path.dirname(planPath), { recursive: true });
      const addRes = await execFn('git', ['-C', realMainRepo, 'worktree', 'add', '--detach', planPath, targetRef], {
        timeoutMs,
        env,
      });
      if (!isExecOk(addRes)) {
        throw createWorktreeError(
          'WORKTREE_GIT_ERROR',
          `Failed to create detached plan worktree at ${planPath}: ${addRes?.stderr || addRes?.stdout || 'unknown error'}`
        );
      }
    }

    const realPlanPath = fsImpl.realpathSync(planPath);
    let includeRes = null;
    let nodeModulesRes = null;
    if (bootstrap) {
      includeRes = await applyWorktreeInclude({
        mainRepoCwd: realMainRepo,
        worktreePath: realPlanPath,
        hardenedProfile,
        allowWorktreeInclude,
        env,
        execFn,
        fsImpl,
        timeoutMs,
      });
      nodeModulesRes = await linkNodeModulesIfLockfileMatches({
        mainRepoCwd: realMainRepo,
        worktreePath: realPlanPath,
        execFn,
        fsImpl,
        timeoutMs,
        env,
      });
    }

    return {
      worktreePath: realPlanPath,
      mainRepoCwd: realMainRepo,
      worktreeRoot: effectiveRoot,
      branch: normalizedBranch,
      baseRef: targetRef,
      detached: true,
      reused,
      bootstrap: {
        skipped: !bootstrap,
        include: includeRes,
        nodeModules: nodeModulesRes,
      },
    };
  }

  // Writable branch-keyed mode
  const normalizedBranch = normalizeAndValidateBranch(branch);
  let branchHolder = worktrees.find((w) => !w.detached && w.branch === normalizedBranch);

  if (branchHolder && branchHolder.prunable && !fsImpl.existsSync(branchHolder.path)) {
    await execFn('git', ['-C', realMainRepo, 'worktree', 'prune'], { timeoutMs, env });
    worktrees = await listGitWorktrees(realMainRepo, { execFn, fsImpl, timeoutMs, env });
    branchHolder = worktrees.find((w) => !w.detached && w.branch === normalizedBranch);
  }

  let targetPath = '';
  let reused = false;
  let resolvedBaseRef = '';

  if (branchHolder) {
    if (branchHolder.realPath === realMainRepo) {
      throw createWorktreeError(
        'WORKTREE_BRANCH_IN_MAIN_REPO',
        `Branch "${normalizedBranch}" is already checked out in mainRepoCwd (${realMainRepo}). Refusing to use --force or fall back to mainRepoCwd.`,
        { branch: normalizedBranch, mainRepoCwd: realMainRepo }
      );
    }
    if (!isInsideDir(projectWorktreeDir, branchHolder.realPath)) {
      throw createWorktreeError(
        'WORKTREE_BRANCH_OUTSIDE_ROOT',
        `Branch "${normalizedBranch}" is already checked out in an external worktree (${branchHolder.realPath}) outside ${projectWorktreeDir}.`,
        { branch: normalizedBranch, existingWorktreePath: branchHolder.realPath }
      );
    }
    targetPath = branchHolder.realPath;
    reused = true;
  } else {
    targetPath = resolveBranchWorktreePath({
      projectsDir,
      worktreeRoot: effectiveRoot,
      mainRepoCwd: realMainRepo,
      projectSlug,
      branch: normalizedBranch,
      fsImpl,
    });

    const pathHolder = worktrees.find((w) => w.realPath === targetPath);
    if (pathHolder) {
      throw createWorktreeError(
        'WORKTREE_PATH_COLLISION',
        `Worktree path ${targetPath} is already registered to branch "${pathHolder.branch || '(detached)'}".`,
        { branch: normalizedBranch, worktreePath: targetPath }
      );
    }
    if (pathExistsOrIsSymlink(targetPath, fsImpl)) {
      throw createWorktreeError(
        'WORKTREE_PATH_EXISTS',
        `Target branch worktree path already exists on disk: ${targetPath}`,
        { branch: normalizedBranch, worktreePath: targetPath }
      );
    }

    fsImpl.mkdirSync(path.dirname(targetPath), { recursive: true });

    const localBranchRes = await execFn(
      'git',
      ['-C', realMainRepo, 'rev-parse', '--verify', '--quiet', `refs/heads/${normalizedBranch}`],
      { timeoutMs, env }
    );

    let addRes;
    if (isExecOk(localBranchRes) && localBranchRes.stdout) {
      resolvedBaseRef = `refs/heads/${normalizedBranch}`;
      addRes = await execFn('git', ['-C', realMainRepo, 'worktree', 'add', targetPath, normalizedBranch], {
        timeoutMs,
        env,
      });
    } else {
      const normalizedBase = baseBranch ? normalizeAndValidateBranch(baseBranch) : '';
      resolvedBaseRef = await resolveCommitRef(
        realMainRepo,
        [
          normalizedBase ? `refs/heads/${normalizedBase}` : '',
          normalizedBase ? `refs/remotes/origin/${normalizedBase}` : '',
          normalizedBase,
          'HEAD',
        ],
        { execFn, timeoutMs, env }
      );
      addRes = await execFn(
        'git',
        ['-C', realMainRepo, 'worktree', 'add', '-b', normalizedBranch, targetPath, resolvedBaseRef],
        { timeoutMs, env }
      );
    }

    if (!isExecOk(addRes)) {
      throw createWorktreeError(
        'WORKTREE_GIT_ERROR',
        `Failed to create branch worktree for "${normalizedBranch}" at ${targetPath}: ${addRes?.stderr || addRes?.stdout || 'unknown error'}`,
        { branch: normalizedBranch, worktreePath: targetPath }
      );
    }
  }

  const realWorktreePath = fsImpl.realpathSync(targetPath);
  let includeRes = null;
  let nodeModulesRes = null;
  if (bootstrap) {
    includeRes = await applyWorktreeInclude({
      mainRepoCwd: realMainRepo,
      worktreePath: realWorktreePath,
      hardenedProfile,
      allowWorktreeInclude,
      env,
      execFn,
      fsImpl,
      timeoutMs,
    });
    nodeModulesRes = await linkNodeModulesIfLockfileMatches({
      mainRepoCwd: realMainRepo,
      worktreePath: realWorktreePath,
      execFn,
      fsImpl,
      timeoutMs,
      env,
    });
  }

  return {
    worktreePath: realWorktreePath,
    mainRepoCwd: realMainRepo,
    worktreeRoot: effectiveRoot,
    branch: normalizedBranch,
    baseRef: resolvedBaseRef,
    detached: false,
    reused,
    bootstrap: {
      skipped: !bootstrap,
      include: includeRes,
      nodeModules: nodeModulesRes,
    },
  };
}

/**
 * Cleanly tear down a detached read-only `plan` snapshot worktree (never `--force`,
 * refuses `mainRepoCwd` and non-detached branch worktrees).
 */
export async function removeDetachedWorktree({
  mainRepoCwd,
  worktreePath,
  projectsDir = '',
  worktreeRoot = '',
  execFn = defaultExecCommand,
  fsImpl = fs,
  timeoutMs = 10000,
  env = process.env,
} = {}) {
  if (!String(mainRepoCwd || '').trim() || !fsImpl.existsSync(mainRepoCwd)) {
    throw createWorktreeError('WORKTREE_INVALID_MAIN_REPO', `mainRepoCwd does not exist: "${mainRepoCwd}"`);
  }
  if (!String(worktreePath || '').trim()) {
    throw createWorktreeError('WORKTREE_INVALID_PATH', 'worktreePath is required.');
  }

  const realMainRepo = fsImpl.realpathSync(path.resolve(mainRepoCwd));
  const realTarget = realpathThroughExistingAncestor(worktreePath, fsImpl);

  if (realTarget === realMainRepo) {
    throw createWorktreeError('WORKTREE_CANNOT_REMOVE_MAIN', 'Refusing to remove mainRepoCwd as a detached worktree.');
  }

  if (String(worktreeRoot || '').trim() || String(projectsDir || '').trim()) {
    const effectiveRoot = resolveEffectiveWorktreeRoot({
      projectsDir,
      worktreeRoot,
      mainRepoCwd: realMainRepo,
      fsImpl,
    });
    if (!isInsideDir(effectiveRoot, realTarget) || realTarget === effectiveRoot) {
      throw createWorktreeError(
        'WORKTREE_OUTSIDE_ROOT',
        `Detached worktree (${realTarget}) is outside configured worktreeRoot (${effectiveRoot}).`
      );
    }
  }

  const worktrees = await listGitWorktrees(realMainRepo, { execFn, fsImpl, timeoutMs, env });
  const entry = worktrees.find((w) => w.realPath === realTarget);

  if (!entry) {
    if (!pathExistsOrIsSymlink(realTarget, fsImpl)) {
      await execFn('git', ['-C', realMainRepo, 'worktree', 'prune'], { timeoutMs, env });
      return { ok: true, removed: false, reason: 'already_absent', worktreePath: realTarget };
    }
    throw createWorktreeError(
      'WORKTREE_NOT_REGISTERED',
      `Refusing to remove unregistered directory via removeDetachedWorktree: ${realTarget}`
    );
  }

  if (!entry.detached) {
    throw createWorktreeError(
      'WORKTREE_NOT_DETACHED',
      `Refusing to remove non-detached worktree (${realTarget} on branch "${entry.branch}") via removeDetachedWorktree.`
    );
  }

  if (entry.prunable && !fsImpl.existsSync(entry.path)) {
    await execFn('git', ['-C', realMainRepo, 'worktree', 'prune'], { timeoutMs, env });
    return { ok: true, removed: true, prunedOnly: true, worktreePath: realTarget };
  }

  if (isVerifiedNodeModulesSymlink(realTarget, realMainRepo, fsImpl)) {
    fsImpl.unlinkSync(path.join(realTarget, 'node_modules'));
  }

  const rmRes = await execFn('git', ['-C', realMainRepo, 'worktree', 'remove', realTarget], {
    timeoutMs,
    env,
  });
  if (!isExecOk(rmRes)) {
    throw createWorktreeError(
      'WORKTREE_REMOVE_FAILED',
      `Failed to remove detached worktree ${realTarget}: ${rmRes?.stderr || rmRes?.stdout || 'unknown error'}`
    );
  }

  await execFn('git', ['-C', realMainRepo, 'worktree', 'prune'], { timeoutMs, env });
  return { ok: true, removed: true, worktreePath: realTarget };
}

/**
 * Release a clean linked worktree holding `branch` prior to merge/checkout in `mainRepoCwd`,
 * preserving the local branch ref and commits in the shared `.git` object store.
 * Refuses dirty worktrees (never `--force`).
 */
export async function releaseBranchWorktreeForMerge({
  mainRepoCwd,
  branch,
  projectsDir = '',
  worktreeRoot = '',
  execFn = defaultExecCommand,
  fsImpl = fs,
  timeoutMs = 10000,
  env = process.env,
} = {}) {
  if (!String(mainRepoCwd || '').trim() || !fsImpl.existsSync(mainRepoCwd)) {
    throw createWorktreeError('WORKTREE_INVALID_MAIN_REPO', `mainRepoCwd does not exist: "${mainRepoCwd}"`);
  }
  const normalizedBranch = normalizeAndValidateBranch(branch);
  const realMainRepo = fsImpl.realpathSync(path.resolve(mainRepoCwd));

  const worktrees = await listGitWorktrees(realMainRepo, { execFn, fsImpl, timeoutMs, env });
  const linked = worktrees.find(
    (w) => w.realPath !== realMainRepo && !w.detached && w.branch === normalizedBranch
  );

  if (!linked) {
    return {
      ok: true,
      released: false,
      reason: 'no_linked_worktree',
      branch: normalizedBranch,
      worktreePath: '',
    };
  }

  if (String(worktreeRoot || '').trim() || String(projectsDir || '').trim()) {
    const effectiveRoot = resolveEffectiveWorktreeRoot({
      projectsDir,
      worktreeRoot,
      mainRepoCwd: realMainRepo,
      fsImpl,
    });
    if (!isInsideDir(effectiveRoot, linked.realPath) || linked.realPath === effectiveRoot) {
      throw createWorktreeError(
        'WORKTREE_OUTSIDE_ROOT',
        `Linked worktree for branch "${normalizedBranch}" (${linked.realPath}) is outside worktreeRoot (${effectiveRoot}).`
      );
    }
  }

  if (linked.prunable && !fsImpl.existsSync(linked.path)) {
    await execFn('git', ['-C', realMainRepo, 'worktree', 'prune'], { timeoutMs, env });
    return {
      ok: true,
      released: true,
      prunedOnly: true,
      branch: normalizedBranch,
      worktreePath: linked.realPath,
    };
  }

  const dirtiness = await inspectWorktreeDirtiness({
    worktreePath: linked.realPath,
    realMainRepo,
    execFn,
    fsImpl,
    timeoutMs,
    env,
  });
  if (dirtiness.dirty) {
    throw createWorktreeError(
      'WORKTREE_DIRTY',
      `Cannot release linked worktree for branch "${normalizedBranch}" (${linked.realPath}): worktree has uncommitted or untracked changes. Commit or stash changes before merging.`,
      {
        branch: normalizedBranch,
        worktreePath: linked.realPath,
        dirtyEntries: dirtiness.dirtyEntries,
      }
    );
  }

  if (dirtiness.hasVerifiedNodeModulesSymlink) {
    fsImpl.unlinkSync(path.join(linked.realPath, 'node_modules'));
  }

  const rmRes = await execFn('git', ['-C', realMainRepo, 'worktree', 'remove', linked.realPath], {
    timeoutMs,
    env,
  });
  if (!isExecOk(rmRes)) {
    throw createWorktreeError(
      'WORKTREE_REMOVE_FAILED',
      `Failed to release worktree ${linked.realPath} for branch "${normalizedBranch}": ${rmRes?.stderr || rmRes?.stdout || 'unknown error'}`
    );
  }

  await execFn('git', ['-C', realMainRepo, 'worktree', 'prune'], { timeoutMs, env });
  return {
    ok: true,
    released: true,
    branch: normalizedBranch,
    worktreePath: linked.realPath,
  };
}

/**
 * Branch-aware cleanup of orphaned managed worktrees:
 * - Preserves `mainRepoCwd`, external worktrees outside `worktreeRoot`, locked worktrees,
 *   protected branches, active session branches, open item branches (stacked batches),
 *   active detached `plan-*` sessions, and any dirty worktrees.
 * - Removes stale detached `plan-*` snapshots and clean closed/merged branch worktrees
 *   (never `--force`) and prunes stale git worktree metadata.
 */
export async function pruneOrphanedWorktrees({
  mainRepoCwd,
  projectsDir = '',
  worktreeRoot = '',
  projectSlug = '',
  targetBranch = '',
  activeSessionIds = [],
  activeBranches = [],
  openItemBranches = [],
  dryRun = false,
  execFn = defaultExecCommand,
  fsImpl = fs,
  timeoutMs = 10000,
  env = process.env,
} = {}) {
  if (!String(mainRepoCwd || '').trim() || !fsImpl.existsSync(mainRepoCwd)) {
    return {
      ok: false,
      dryRun: Boolean(dryRun),
      scanned: 0,
      removed: [],
      wouldRemove: [],
      skippedDirty: [],
      preserved: [],
      errors: [{ reason: 'invalid_main_repo', mainRepoCwd }],
      prunedMetadata: false,
    };
  }

  const realMainRepo = fsImpl.realpathSync(path.resolve(mainRepoCwd));
  const effectiveRoot = resolveEffectiveWorktreeRoot({
    projectsDir,
    worktreeRoot,
    mainRepoCwd: realMainRepo,
    fsImpl,
  });
  const confinementScope = String(projectSlug || '').trim()
    ? assertConfinedTarget(
        effectiveRoot,
        path.join(effectiveRoot, sanitizeProjectSlug(projectSlug)),
        'Project worktree directory',
        fsImpl
      )
    : effectiveRoot;

  const activeShortSessionIds = new Set(
    (Array.isArray(activeSessionIds) ? activeSessionIds : [])
      .map((id) => normalizeShortSessionId(id))
      .filter(Boolean)
  );
  const activeBranchSet = new Set(
    (Array.isArray(activeBranches) ? activeBranches : [])
      .map((b) => normalizeBranchName(b))
      .filter(Boolean)
  );
  const openItemBranchSet = new Set(
    (Array.isArray(openItemBranches) ? openItemBranches : [])
      .map((b) => normalizeBranchName(b))
      .filter(Boolean)
  );

  const worktrees = await listGitWorktrees(realMainRepo, { execFn, fsImpl, timeoutMs, env });

  let scanned = 0;
  const removed = [];
  const wouldRemove = [];
  const skippedDirty = [];
  const preserved = [];
  const errors = [];

  for (const entry of worktrees) {
    if (entry.realPath === realMainRepo) continue;
    if (!isInsideDir(confinementScope, entry.realPath) || entry.realPath === confinementScope) continue;

    scanned += 1;

    if (entry.locked) {
      preserved.push({
        worktreePath: entry.realPath,
        branch: entry.branch,
        detached: entry.detached,
        reason: 'locked',
      });
      continue;
    }

    if (entry.prunable && !fsImpl.existsSync(entry.path)) {
      const record = {
        worktreePath: entry.realPath,
        branch: entry.branch,
        detached: entry.detached,
        reason: 'prunable_missing_dir',
      };
      if (dryRun) {
        wouldRemove.push(record);
      } else {
        removed.push(record);
      }
      continue;
    }

    if (entry.detached) {
      const shortSessionId = extractDetachedPlanShortSessionId(entry.realPath);
      if (shortSessionId && activeShortSessionIds.has(shortSessionId)) {
        preserved.push({
          worktreePath: entry.realPath,
          branch: '',
          detached: true,
          reason: 'active_plan_session',
        });
        continue;
      }

      const dirtiness = await inspectWorktreeDirtiness({
        worktreePath: entry.realPath,
        realMainRepo,
        execFn,
        fsImpl,
        timeoutMs,
        env,
      });
      if (dirtiness.dirty) {
        skippedDirty.push({
          worktreePath: entry.realPath,
          branch: '',
          detached: true,
          reason: 'dirty',
          dirtyEntries: dirtiness.dirtyEntries,
        });
        continue;
      }

      const record = {
        worktreePath: entry.realPath,
        branch: '',
        detached: true,
        reason: 'stale_detached_plan',
      };
      if (dryRun) {
        wouldRemove.push(record);
        continue;
      }

      if (dirtiness.hasVerifiedNodeModulesSymlink) {
        fsImpl.unlinkSync(path.join(entry.realPath, 'node_modules'));
      }
      const rmRes = await execFn('git', ['-C', realMainRepo, 'worktree', 'remove', entry.realPath], {
        timeoutMs,
        env,
      });
      if (isExecOk(rmRes)) {
        removed.push(record);
      } else {
        errors.push({
          worktreePath: entry.realPath,
          reason: 'remove_failed',
          error: rmRes?.stderr || rmRes?.stdout || 'unknown error',
        });
      }
      continue;
    }

    // Named branch worktree
    if (isHygieneProtectedBranch(entry.branch, targetBranch)) {
      preserved.push({
        worktreePath: entry.realPath,
        branch: entry.branch,
        detached: false,
        reason: 'protected_branch',
      });
      continue;
    }
    if (activeBranchSet.has(entry.branch)) {
      preserved.push({
        worktreePath: entry.realPath,
        branch: entry.branch,
        detached: false,
        reason: 'active_branch',
      });
      continue;
    }
    if (openItemBranchSet.has(entry.branch)) {
      preserved.push({
        worktreePath: entry.realPath,
        branch: entry.branch,
        detached: false,
        reason: 'open_item_branch',
      });
      continue;
    }

    const dirtiness = await inspectWorktreeDirtiness({
      worktreePath: entry.realPath,
      realMainRepo,
      execFn,
      fsImpl,
      timeoutMs,
      env,
    });
    if (dirtiness.dirty) {
      skippedDirty.push({
        worktreePath: entry.realPath,
        branch: entry.branch,
        detached: false,
        reason: 'dirty',
        dirtyEntries: dirtiness.dirtyEntries,
      });
      continue;
    }

    const record = {
      worktreePath: entry.realPath,
      branch: entry.branch,
      detached: false,
      reason: 'orphaned_branch_worktree',
    };
    if (dryRun) {
      wouldRemove.push(record);
      continue;
    }

    if (dirtiness.hasVerifiedNodeModulesSymlink) {
      fsImpl.unlinkSync(path.join(entry.realPath, 'node_modules'));
    }
    const rmRes = await execFn('git', ['-C', realMainRepo, 'worktree', 'remove', entry.realPath], {
      timeoutMs,
      env,
    });
    if (isExecOk(rmRes)) {
      removed.push(record);
    } else {
      errors.push({
        worktreePath: entry.realPath,
        branch: entry.branch,
        reason: 'remove_failed',
        error: rmRes?.stderr || rmRes?.stdout || 'unknown error',
      });
    }
  }

  let prunedMetadata = false;
  if (!dryRun) {
    const pruneRes = await execFn('git', ['-C', realMainRepo, 'worktree', 'prune'], {
      timeoutMs,
      env,
    });
    prunedMetadata = isExecOk(pruneRes);
  }

  return {
    ok: errors.length === 0,
    dryRun: Boolean(dryRun),
    scanned,
    removed,
    wouldRemove,
    skippedDirty,
    preserved,
    errors,
    prunedMetadata,
  };
}

/**
 * Read-only worktree inspection wrapper for `handoff doctor` (FEAT-093).
 * Runs a single `pruneOrphanedWorktrees({ dryRun: true })` pass and classifies
 * managed linked worktrees into active/preserved, stale/prunable, and dirty orphans.
 */
export async function inspectRepoWorktrees(opts = {}) {
  try {
    const res = await pruneOrphanedWorktrees({ ...opts, dryRun: true });
    const preserved = Array.isArray(res?.preserved) ? res.preserved : [];
    const wouldRemove = Array.isArray(res?.wouldRemove) ? res.wouldRemove : [];
    const skippedDirty = Array.isArray(res?.skippedDirty) ? res.skippedDirty : [];
    const errors = Array.isArray(res?.errors) ? res.errors : [];
    return {
      ok: Boolean(res?.ok),
      activeCount: preserved.length,
      staleCount: wouldRemove.length,
      dirtyOrphanCount: skippedDirty.length,
      linkedWorktrees: [...preserved, ...wouldRemove, ...skippedDirty],
      preserved,
      wouldRemove,
      skippedDirty,
      errors,
    };
  } catch (err) {
    return {
      ok: false,
      activeCount: 0,
      staleCount: 0,
      dirtyOrphanCount: 0,
      linkedWorktrees: [],
      preserved: [],
      wouldRemove: [],
      skippedDirty: [],
      errors: [{ reason: 'inspect_failed', error: err?.message || String(err) }],
    };
  }
}

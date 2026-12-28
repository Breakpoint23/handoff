import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_LOG_RETENTION_DAYS, DEFAULT_LOG_MAX_FILES } from './config.js';
import { defaultExecCommand } from './harnesses/base.js';
import { isProtectedBranchName } from './permissions/delivery-validators.js';

export { DEFAULT_LOG_RETENTION_DAYS, DEFAULT_LOG_MAX_FILES };

/**
 * Pure, dependency-injected Git branch hygiene & runner log retention module (FEAT-061).
 *
 * Safety invariants:
 * - Never runs `git branch -D` (strictly non-force `-d` only).
 * - Always protects `main`, `master`, `v2`, `HEAD`, `targetBranch`, checked-out
 *   worktree branches, and branches associated with active sessions.
 * - `pruneMergedBranches` defaults strictly to dry-run (`apply = false`).
 * - `pruneOldRunnerLogs` only removes inactive per-session `*.log` files,
 *   preserving daemon logs (`runner.log`, `server.log`, `watcher.log`),
 *   non-`.log` files (`model-cache.json`), and active session logs.
 * - `inspectLegacyDataDir` is strictly read-only and never deletes user `data/`.
 */

export const DEFAULT_HYGIENE_INTERVAL_MS = 6 * 60 * 60 * 1000;

export const DAEMON_LOG_FILES = Object.freeze(
  new Set(['runner.log', 'server.log', 'watcher.log'])
);

function isExecOk(res) {
  if (!res || typeof res !== 'object') return false;
  if (typeof res.code === 'number') return res.code === 0;
  return Boolean(res.ok);
}

function normalizeBranchName(raw = '') {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('* ') || s.startsWith('+ ')) {
    s = s.slice(2).trim();
  }
  if (s.startsWith('refs/heads/')) {
    s = s.slice('refs/heads/'.length);
  }
  return s;
}

/**
 * Hygiene-level protected branch check: guards `main`, `master`, `v2`, `HEAD`,
 * empty names, and the repository's configured `targetBranch`.
 */
export function isHygieneProtectedBranch(branch = '', targetBranch = '') {
  const normalized = normalizeBranchName(branch);
  if (!normalized) return true;
  if (normalized.toLowerCase() === 'v2') return true;
  return isProtectedBranchName(normalized, targetBranch);
}

/**
 * Parse `git worktree list --porcelain` to find all local branches currently
 * checked out in any linked or main worktree.
 */
export async function listCheckedOutWorktreeBranches(
  cwd,
  { execFn = defaultExecCommand, timeoutMs = 5000, env } = {}
) {
  if (!cwd) return [];
  try {
    const res = await execFn('git', ['-C', cwd, 'worktree', 'list', '--porcelain'], {
      timeoutMs,
      env,
    });
    if (!isExecOk(res)) return [];
    const branches = new Set();
    for (const rawLine of String(res.stdout || '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith('branch refs/heads/')) {
        const name = line.slice('branch refs/heads/'.length).trim();
        if (name) branches.add(name);
      }
    }
    return Array.from(branches).sort();
  } catch {
    return [];
  }
}

/**
 * Resolve the effective target/default branch for a repository.
 */
export async function resolveTargetBranch({
  cwd,
  targetBranch = '',
  execFn = defaultExecCommand,
  timeoutMs = 5000,
  env,
} = {}) {
  const explicit = normalizeBranchName(targetBranch);
  if (explicit) return explicit;
  if (!cwd) return 'main';

  try {
    const originHead = await execFn(
      'git',
      ['-C', cwd, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
      { timeoutMs, env }
    );
    if (isExecOk(originHead) && originHead.stdout) {
      const ref = String(originHead.stdout).trim();
      const stripped = ref.startsWith('origin/') ? ref.slice('origin/'.length) : ref;
      if (stripped) return stripped;
    }
  } catch {
    // Fallback below
  }

  try {
    const headRes = await execFn('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      timeoutMs,
      env,
    });
    if (isExecOk(headRes)) {
      const head = String(headRes.stdout || '').trim();
      if (head && head !== 'HEAD') return head;
    }
  } catch {
    // Fallback below
  }

  return 'main';
}

function parseBranchLines(stdout = '') {
  const out = [];
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    // Skip detached HEAD lines like "(HEAD detached at abc1234)"
    if (trimmed.startsWith('(') || trimmed.startsWith('* (')) continue;
    const name = normalizeBranchName(trimmed);
    if (name && !name.startsWith('(')) out.push(name);
  }
  return out;
}

/**
 * Inspect a git repository and list local branches that are safely prunable.
 *
 * Checks `git branch --merged <targetBranch>` (falling back to `origin/<targetBranch>`
 * if needed), plus optional `--include-squashed` verified strictly via
 * `gh pr list --state merged --json headRefName,baseRefName`.
 */
export async function listPrunableBranches({
  cwd,
  targetBranch = '',
  includeSquashed = false,
  activeBranches = [],
  execFn = defaultExecCommand,
  timeoutMs = 8000,
  env,
} = {}) {
  if (!cwd) {
    return {
      ok: false,
      cwd: '',
      targetBranch: normalizeBranchName(targetBranch),
      currentBranch: '',
      worktreeBranches: [],
      prunable: [],
      skipped: [],
      error: 'Missing repository directory',
    };
  }

  const [headRes, worktreeBranches, resolvedTarget] = await Promise.all([
    execFn('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs, env }).catch(
      () => ({ ok: false, code: 1, stdout: '', stderr: '' })
    ),
    listCheckedOutWorktreeBranches(cwd, { execFn, timeoutMs, env }),
    resolveTargetBranch({ cwd, targetBranch, execFn, timeoutMs, env }),
  ]);

  const rawHead = isExecOk(headRes) ? String(headRes.stdout || '').trim() : '';
  const currentBranch = rawHead && rawHead !== 'HEAD' ? rawHead : '';

  let mergedRes = await execFn(
    'git',
    ['-C', cwd, 'branch', '--format=%(refname:short)', '--merged', resolvedTarget],
    { timeoutMs, env }
  );

  if (!isExecOk(mergedRes) && resolvedTarget && !resolvedTarget.startsWith('origin/')) {
    const remoteFallback = await execFn(
      'git',
      ['-C', cwd, 'branch', '--format=%(refname:short)', '--merged', `origin/${resolvedTarget}`],
      { timeoutMs, env }
    );
    if (isExecOk(remoteFallback)) {
      mergedRes = remoteFallback;
    }
  }

  if (!isExecOk(mergedRes)) {
    return {
      ok: false,
      cwd,
      targetBranch: resolvedTarget,
      currentBranch,
      worktreeBranches,
      prunable: [],
      skipped: [],
      error: mergedRes?.stderr || `Unable to inspect merged branches for target "${resolvedTarget}"`,
    };
  }

  const candidateMap = new Map();
  for (const name of parseBranchLines(mergedRes.stdout)) {
    candidateMap.set(name, 'git_merged');
  }

  let squashedLookupWarning = '';
  if (includeSquashed) {
    try {
      const [localRes, ghRes] = await Promise.all([
        execFn('git', ['-C', cwd, 'branch', '--format=%(refname:short)'], { timeoutMs, env }),
        execFn(
          'gh',
          ['pr', 'list', '--state', 'merged', '--limit', '200', '--json', 'headRefName,baseRefName'],
          { cwd, timeoutMs, env }
        ),
      ]);
      if (isExecOk(localRes) && isExecOk(ghRes)) {
        const localBranches = new Set(parseBranchLines(localRes.stdout));
        const parsed = JSON.parse(String(ghRes.stdout || '[]'));
        if (Array.isArray(parsed)) {
          for (const pr of parsed) {
            const headRef = normalizeBranchName(pr?.headRefName || '');
            const baseRef = normalizeBranchName(pr?.baseRefName || '');
            if (!headRef || baseRef !== resolvedTarget) continue;
            if (!localBranches.has(headRef)) continue;
            if (!candidateMap.has(headRef)) {
              candidateMap.set(headRef, 'gh_merged_pr');
            }
          }
        }
      } else {
        squashedLookupWarning =
          ghRes?.stderr || localRes?.stderr || 'Unable to query merged PRs via gh CLI';
      }
    } catch (err) {
      squashedLookupWarning = err?.message || String(err);
    }
  }

  const worktreeSet = new Set(worktreeBranches);
  const activeSet = new Set(
    (Array.isArray(activeBranches) ? activeBranches : [])
      .map((b) => normalizeBranchName(b))
      .filter(Boolean)
  );

  const prunable = [];
  const skipped = [];

  for (const [name, source] of Array.from(candidateMap.entries()).sort(([a], [b]) =>
    a.localeCompare(b)
  )) {
    if (isHygieneProtectedBranch(name, resolvedTarget)) {
      skipped.push({ name, source, reason: 'protected_branch' });
      continue;
    }
    if (currentBranch && name === currentBranch) {
      skipped.push({ name, source, reason: 'current_head' });
      continue;
    }
    if (worktreeSet.has(name)) {
      skipped.push({ name, source, reason: 'checked_out_worktree' });
      continue;
    }
    if (activeSet.has(name)) {
      skipped.push({ name, source, reason: 'active_session' });
      continue;
    }
    prunable.push({ name, source });
  }

  return {
    ok: true,
    cwd,
    targetBranch: resolvedTarget,
    currentBranch,
    worktreeBranches,
    prunable,
    skipped,
    ...(squashedLookupWarning ? { warning: squashedLookupWarning } : {}),
  };
}

/**
 * Prune safely merged branches.
 *
 * Defaults strictly to dry-run (`apply = false`). When `apply = true`, uses
 * strictly non-force `git branch -d` (NEVER `-D`), optionally deletes verified
 * remote branches on `origin` when `remote = true`, and runs `git fetch --prune origin`.
 */
export async function pruneMergedBranches({
  cwd,
  targetBranch = '',
  apply = false,
  remote = false,
  includeSquashed = false,
  activeBranches = [],
  execFn = defaultExecCommand,
  timeoutMs = 8000,
  env,
} = {}) {
  const listed = await listPrunableBranches({
    cwd,
    targetBranch,
    includeSquashed,
    activeBranches,
    execFn,
    timeoutMs,
    env,
  });

  if (!listed.ok) {
    return {
      ...listed,
      dryRun: !apply,
      deleted: [],
      remoteDeleted: [],
      failed: [],
      fetchedPrune: false,
    };
  }

  if (!apply) {
    return {
      ...listed,
      dryRun: true,
      deleted: [],
      remoteDeleted: [],
      failed: [],
      fetchedPrune: false,
    };
  }

  const worktreeSet = new Set(listed.worktreeBranches || []);
  const activeSet = new Set(
    (Array.isArray(activeBranches) ? activeBranches : [])
      .map((b) => normalizeBranchName(b))
      .filter(Boolean)
  );

  const deleted = [];
  const remoteDeleted = [];
  const failed = [];

  for (const candidate of listed.prunable) {
    const name = candidate.name;
    // Defense-in-depth re-check before every deletion
    if (
      isHygieneProtectedBranch(name, listed.targetBranch) ||
      (listed.currentBranch && name === listed.currentBranch) ||
      worktreeSet.has(name) ||
      activeSet.has(name)
    ) {
      listed.skipped.push({ name, source: candidate.source, reason: 'safety_guard' });
      continue;
    }

    let localSha = '';
    if (remote) {
      const shaRes = await execFn(
        'git',
        ['-C', cwd, 'rev-parse', '--verify', '--quiet', `refs/heads/${name}`],
        { timeoutMs, env }
      );
      if (isExecOk(shaRes)) {
        localSha = String(shaRes.stdout || '').trim();
      }
    }

    // Strictly non-force `-d` — NEVER `-D`
    const delRes = await execFn('git', ['-C', cwd, 'branch', '-d', name], { timeoutMs, env });
    if (!isExecOk(delRes)) {
      const hint =
        candidate.source === 'gh_merged_pr'
          ? 'git branch -d refused (squash-merged PR commit is not an ancestor of HEAD; force-delete is intentionally disabled)'
          : 'git branch -d refused (branch is not fully merged into HEAD)';
      failed.push({
        name,
        scope: 'local',
        source: candidate.source,
        reason: delRes?.stderr ? `${delRes.stderr} (${hint})` : hint,
      });
      continue;
    }

    deleted.push(name);

    if (remote) {
      const remoteRef = `refs/heads/${name}`;
      const lsRemote = await execFn(
        'git',
        ['-C', cwd, 'ls-remote', '--heads', 'origin', remoteRef],
        { timeoutMs, env }
      );
      const matchLine = isExecOk(lsRemote)
        ? String(lsRemote.stdout || '')
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => line.endsWith(`\t${remoteRef}`) || line.endsWith(` ${remoteRef}`))
        : '';
      const remoteSha = matchLine ? matchLine.split(/\s+/)[0] : '';

      if (remoteSha) {
        let remoteVerifiedMerged = Boolean(localSha && remoteSha === localSha);
        if (!remoteVerifiedMerged && listed.targetBranch) {
          const ancRes = await execFn(
            'git',
            ['-C', cwd, 'merge-base', '--is-ancestor', remoteSha, `origin/${listed.targetBranch}`],
            { timeoutMs, env }
          );
          remoteVerifiedMerged = isExecOk(ancRes);
        }

        if (!remoteVerifiedMerged) {
          failed.push({
            name,
            scope: 'remote',
            source: candidate.source,
            reason: `Refused remote delete: origin/${name} (${remoteSha.slice(0, 12)}) differs from merged local ref (${localSha ? localSha.slice(0, 12) : 'unknown'}) and is not verified as an ancestor of origin/${listed.targetBranch}`,
          });
        } else {
          const pushDel = await execFn('git', ['-C', cwd, 'push', 'origin', '--delete', name], {
            timeoutMs,
            env,
          });
          if (isExecOk(pushDel)) {
            remoteDeleted.push(name);
          } else {
            failed.push({
              name,
              scope: 'remote',
              source: candidate.source,
              reason: pushDel?.stderr || 'Failed to delete remote branch on origin',
            });
          }
        }
      }
    }
  }

  let fetchedPrune = false;
  try {
    const fetchRes = await execFn('git', ['-C', cwd, 'fetch', '--prune', 'origin'], {
      timeoutMs,
      env,
    });
    fetchedPrune = isExecOk(fetchRes);
  } catch {
    fetchedPrune = false;
  }

  return {
    ...listed,
    dryRun: false,
    deleted,
    remoteDeleted,
    failed,
    fetchedPrune,
  };
}

/**
 * Non-fatal post-merge cleanup for a single verified source branch.
 *
 * Called strictly AFTER `verifyCompletedMerge()` succeeds. Uses only non-force
 * `git branch -d` and `git fetch --prune origin`, never throws, and respects
 * all protected-branch / HEAD / worktree / active-session guards.
 */
export async function cleanupMergedSourceBranch({
  cwd,
  sourceBranch = '',
  targetBranch = '',
  activeBranches = [],
  execFn = defaultExecCommand,
  timeoutMs = 8000,
  env,
} = {}) {
  const branch = normalizeBranchName(sourceBranch);
  const target = normalizeBranchName(targetBranch);

  if (!cwd || !branch) {
    return {
      ok: true,
      branch,
      skipped: true,
      reason: 'missing_cwd_or_branch',
      deleted: false,
      fetchedPrune: false,
    };
  }

  if (isHygieneProtectedBranch(branch, target)) {
    return {
      ok: true,
      branch,
      skipped: true,
      reason: 'protected_branch',
      deleted: false,
      fetchedPrune: false,
    };
  }

  const activeSet = new Set(
    (Array.isArray(activeBranches) ? activeBranches : [])
      .map((b) => normalizeBranchName(b))
      .filter(Boolean)
  );
  if (activeSet.has(branch)) {
    return {
      ok: true,
      branch,
      skipped: true,
      reason: 'active_session',
      deleted: false,
      fetchedPrune: false,
    };
  }

  const runFetchPrune = async () => {
    try {
      const fetchRes = await execFn('git', ['-C', cwd, 'fetch', '--prune', 'origin'], {
        timeoutMs,
        env,
      });
      return isExecOk(fetchRes);
    } catch {
      return false;
    }
  };

  try {
    const [headRes, worktreeBranches, existsRes] = await Promise.all([
      execFn('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeoutMs, env }),
      listCheckedOutWorktreeBranches(cwd, { execFn, timeoutMs, env }),
      execFn('git', ['-C', cwd, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {
        timeoutMs,
        env,
      }),
    ]);

    const currentBranch = isExecOk(headRes) ? String(headRes.stdout || '').trim() : '';
    if (!isExecOk(existsRes)) {
      const fetchedPrune = await runFetchPrune();
      return {
        ok: true,
        branch,
        skipped: true,
        reason: 'already_deleted',
        deleted: false,
        fetchedPrune,
      };
    }

    if (currentBranch === branch) {
      const fetchedPrune = await runFetchPrune();
      return {
        ok: true,
        branch,
        skipped: true,
        reason: 'current_head',
        deleted: false,
        fetchedPrune,
      };
    }

    if (worktreeBranches.includes(branch)) {
      const fetchedPrune = await runFetchPrune();
      return {
        ok: true,
        branch,
        skipped: true,
        reason: 'checked_out_worktree',
        deleted: false,
        fetchedPrune,
      };
    }

    // Strictly non-force `-d` — NEVER `-D`
    const delRes = await execFn('git', ['-C', cwd, 'branch', '-d', branch], { timeoutMs, env });
    const deleted = isExecOk(delRes);
    const fetchedPrune = await runFetchPrune();

    return {
      ok: true,
      branch,
      skipped: false,
      deleted,
      deleteError: deleted ? '' : delRes?.stderr || 'git branch -d refused',
      fetchedPrune,
    };
  } catch (err) {
    return {
      ok: false,
      branch,
      skipped: false,
      deleted: false,
      deleteError: err?.message || String(err),
      fetchedPrune: false,
    };
  }
}

function isActiveSessionLog(filename, activeSessionIds) {
  if (!activeSessionIds || activeSessionIds.length === 0) return false;
  for (const rawId of activeSessionIds) {
    const id = String(rawId || '').trim();
    if (!id) continue;
    if (filename === `${id}.log` || filename.startsWith(`${id}-`)) {
      return true;
    }
  }
  return false;
}

/**
 * Bound `.handoff-logs/` disk usage by pruning old or excess per-session `*.log` files.
 *
 * Preserves:
 * - Non-`.log` files (e.g. `model-cache.json`)
 * - Daemon log files (`runner.log`, `server.log`, `watcher.log`)
 * - Any log file belonging to an active session ID (`<id>.log`, `<id>-stage-*.log`)
 */
export function pruneOldRunnerLogs({
  logsDir,
  maxAgeDays = DEFAULT_LOG_RETENTION_DAYS,
  maxFiles = DEFAULT_LOG_MAX_FILES,
  activeSessionIds = [],
  apply = true,
  fsImpl = fs,
  nowFn = () => Date.now(),
} = {}) {
  const result = {
    ok: true,
    dryRun: !apply,
    logsDir: logsDir || '',
    scanned: 0,
    kept: 0,
    deleted: [],
    wouldDelete: [],
    freedBytes: 0,
    errors: [],
  };

  if (!logsDir) return result;

  try {
    if (!fsImpl.existsSync(logsDir)) return result;
  } catch {
    return result;
  }

  let entries = [];
  try {
    entries = fsImpl.readdirSync(logsDir);
  } catch (err) {
    result.ok = false;
    result.errors.push(err?.message || String(err));
    return result;
  }

  const parsedAge = Number(maxAgeDays);
  const effectiveAgeDays =
    Number.isFinite(parsedAge) && parsedAge >= 0 ? parsedAge : DEFAULT_LOG_RETENTION_DAYS;
  const parsedMaxFiles = Number(maxFiles);
  const effectiveMaxFiles =
    Number.isFinite(parsedMaxFiles) && parsedMaxFiles >= 0
      ? Math.floor(parsedMaxFiles)
      : DEFAULT_LOG_MAX_FILES;

  const nowMs = Number(nowFn());
  const ageCutoffMs = effectiveAgeDays > 0 ? nowMs - effectiveAgeDays * 24 * 60 * 60 * 1000 : null;
  const activeIds = Array.isArray(activeSessionIds) ? activeSessionIds : [];

  const eligible = [];
  let activeLogCount = 0;

  for (const name of entries) {
    if (!name.endsWith('.log')) continue;
    if (DAEMON_LOG_FILES.has(name)) continue;

    const fullPath = path.join(logsDir, name);
    let stat;
    try {
      stat = typeof fsImpl.lstatSync === 'function' ? fsImpl.lstatSync(fullPath) : fsImpl.statSync(fullPath);
    } catch {
      continue;
    }
    if (!stat || typeof stat.isFile !== 'function' || !stat.isFile()) continue;

    result.scanned++;
    if (isActiveSessionLog(name, activeIds)) {
      activeLogCount++;
      result.kept++;
      continue;
    }

    eligible.push({
      name,
      fullPath,
      size: Number(stat.size || 0),
      mtimeMs: Number(stat.mtimeMs || 0),
    });
  }

  // Sort newest first; tie-break by filename descending for deterministic ordering
  eligible.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));

  let keptEligible = 0;
  for (const file of eligible) {
    const tooOld = ageCutoffMs !== null && file.mtimeMs < ageCutoffMs;
    const overCountCap =
      effectiveMaxFiles > 0 && activeLogCount + keptEligible >= effectiveMaxFiles;

    if (!tooOld && !overCountCap) {
      keptEligible++;
      result.kept++;
      continue;
    }

    if (!apply) {
      result.wouldDelete.push(file.name);
      result.freedBytes += file.size;
      continue;
    }

    try {
      fsImpl.unlinkSync(file.fullPath);
      result.deleted.push(file.name);
      result.freedBytes += file.size;
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        result.errors.push(`${file.name}: ${err?.message || String(err)}`);
      }
    }
  }

  return result;
}

/**
 * Read-only inspection of `.handoff-logs/` for `handoff doctor`.
 */
export function inspectLogsHygiene({
  logsDir,
  maxAgeDays = DEFAULT_LOG_RETENTION_DAYS,
  maxFiles = DEFAULT_LOG_MAX_FILES,
  fsImpl = fs,
  nowFn = () => Date.now(),
} = {}) {
  if (!logsDir) {
    return { exists: false, logsDir: '', fileCount: 0, sessionLogCount: 0, totalBytes: 0, prunableCount: 0 };
  }

  let exists = false;
  try {
    exists = fsImpl.existsSync(logsDir);
  } catch {
    exists = false;
  }
  if (!exists) {
    return { exists: false, logsDir, fileCount: 0, sessionLogCount: 0, totalBytes: 0, prunableCount: 0 };
  }

  let entries = [];
  try {
    entries = fsImpl.readdirSync(logsDir);
  } catch {
    return { exists: true, logsDir, fileCount: 0, sessionLogCount: 0, totalBytes: 0, prunableCount: 0 };
  }

  let fileCount = 0;
  let sessionLogCount = 0;
  let totalBytes = 0;

  for (const name of entries) {
    const fullPath = path.join(logsDir, name);
    let stat;
    try {
      stat = typeof fsImpl.lstatSync === 'function' ? fsImpl.lstatSync(fullPath) : fsImpl.statSync(fullPath);
    } catch {
      continue;
    }
    if (!stat || typeof stat.isFile !== 'function' || !stat.isFile()) continue;
    fileCount++;
    totalBytes += Number(stat.size || 0);
    if (name.endsWith('.log') && !DAEMON_LOG_FILES.has(name)) {
      sessionLogCount++;
    }
  }

  const dryRun = pruneOldRunnerLogs({
    logsDir,
    maxAgeDays,
    maxFiles,
    apply: false,
    fsImpl,
    nowFn,
  });

  return {
    exists: true,
    logsDir,
    fileCount,
    sessionLogCount,
    totalBytes,
    prunableCount: dryRun.wouldDelete.length,
    prunableBytes: dryRun.freedBytes,
  };
}

/**
 * Strictly read-only inspection for a legacy/untracked `data/` directory inside
 * the Handoff repository root. Never modifies or deletes user data.
 */
export async function inspectLegacyDataDir({
  rootDir,
  execFn = defaultExecCommand,
  fsImpl = fs,
  timeoutMs = 4000,
  env,
} = {}) {
  const dataPath = rootDir ? path.join(rootDir, 'data') : '';
  const empty = { exists: false, path: dataPath, entryCount: 0, untracked: false };
  if (!rootDir) return empty;

  try {
    if (!fsImpl.existsSync(dataPath)) return empty;
    const stat = fsImpl.statSync(dataPath);
    if (!stat || typeof stat.isDirectory !== 'function' || !stat.isDirectory()) return empty;
  } catch {
    return empty;
  }

  let entryCount = 0;
  try {
    entryCount = fsImpl.readdirSync(dataPath).length;
  } catch {
    entryCount = 0;
  }

  let untracked = false;
  try {
    const trackedRes = await execFn('git', ['-C', rootDir, 'ls-files', '--', 'data'], {
      timeoutMs,
      env,
    });
    if (isExecOk(trackedRes)) {
      untracked = String(trackedRes.stdout || '').trim() === '';
    }
  } catch {
    untracked = false;
  }

  return {
    exists: true,
    path: dataPath,
    entryCount,
    untracked,
  };
}

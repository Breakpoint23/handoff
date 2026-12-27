import { execFileSync } from 'node:child_process';
import { isProtectedBranchName } from './permissions/delivery-validators.js';

/**
 * Deterministic, read-only Git & GitHub CLI inspection helpers for:
 * 1. Pre-Merge-Card PR/Merge Readiness Checks (`checkPrMergeReadiness`)
 * 2. Post-Merge Verification before deterministic ticket auto-close (`verifyCompletedMerge`)
 * 3. Repository/PR state inspection (`inspectGitAndPrState`, `extractPrUrlFromText`, `parseRepoOwnerSlug`)
 *
 * All subprocess calls use an injectable `execFn` so unit tests run fast and deterministically
 * against either real temporary git repositories or mocked `gh` responses.
 */

function defaultExec(cmd, args, cwd, timeoutMs = 4000) {
  if (!cwd) return { ok: false, stdout: '', stderr: 'Missing working directory' };
  try {
    const stdout = execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, stdout: String(stdout || '').trim(), stderr: '' };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err?.stdout || '').trim(),
      stderr: String(err?.stderr || err?.message || '').trim(),
    };
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    if (t.unref) t.unref();
  });
}

export function extractPrUrlFromText(text = '') {
  const matches = String(text || '').match(
    /https?:\/\/[^\s)>"'`]+\/(?:pull|merge_requests|pull-requests)\/\d+/gi
  );
  if (!matches || matches.length === 0) return '';
  return matches[matches.length - 1].replace(/[.,;]+$/, '');
}

export function parseRepoOwnerSlug(repoUrl = '') {
  const raw = String(repoUrl || '').trim();
  if (!raw) return '';

  // Plain owner/repo
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)) {
    return raw.replace(/\.git$/i, '').toLowerCase();
  }

  // HTTPS / SSH URLs (github.com/owner/repo, git@github.com:owner/repo.git)
  const match = raw.match(
    /(?:github\.com|gitlab\.com|bitbucket\.org|[^/@:\s]+\.[^/@:\s]+)[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?(?:\/.*)?$/i
  );
  return match ? match[1].toLowerCase() : '';
}

/**
 * Collect final git branch, HEAD short SHA, and PR URL using read-only commands
 * and stage summaries. Never mutates git state and never throws.
 */
export function inspectGitAndPrState({
  cwd = '',
  targetBranch = 'main',
  item = null,
  session = null,
  implementSummary = '',
  fixSummary = '',
  deliverySummary = '',
  execFn = defaultExec,
} = {}) {
  const branchRes = execFn('git', ['rev-parse', '--abbrev-ref', 'HEAD'], cwd, 3000);
  const gitBranch = branchRes?.ok ? String(branchRes.stdout || '').trim() : '';
  const branch =
    (gitBranch && gitBranch !== 'HEAD' ? gitBranch : '') ||
    String(session?.metadata?.source_branch || item?.code_branch || '').trim();
  const shaRes = execFn('git', ['rev-parse', '--short', 'HEAD'], cwd, 3000);
  const headSha = shaRes?.ok ? String(shaRes.stdout || '').trim() : '';

  let prUrl =
    extractPrUrlFromText(deliverySummary) ||
    extractPrUrlFromText(fixSummary) ||
    extractPrUrlFromText(implementSummary) ||
    String(session?.metadata?.code_pr || item?.code_pr || '').trim();

  if (!prUrl && cwd && branch && branch !== targetBranch) {
    const ghRes = execFn('gh', ['pr', 'view', branch, '--json', 'url', '-q', '.url'], cwd, 4000);
    const ghUrl = ghRes?.ok ? String(ghRes.stdout || '').trim() : '';
    if (/^https?:\/\//i.test(ghUrl)) {
      prUrl = ghUrl;
    }
  }

  return { branch, headSha, prUrl };
}

function parseJsonSafe(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Deterministic PR/Merge Readiness Check run before submitting a Merge Approval Card
 * on `delivery_policy === 'pr_approval'`.
 *
 * Verifies:
 * 1. Clean working tree (`git status --porcelain` empty)
 * 2. Valid non-protected feature branch (not detached HEAD, not targetBranch/main/master)
 * 3. Feature branch pushed to `origin` and local HEAD matches `refs/remotes/origin/<branch>`
 * 4. PR open and mergeable with no conflicts (when `gh` is authenticated or `prUrl` is present;
 *    falls back to git-only readiness when `gh` is unavailable and no PR URL exists)
 * 5. Reviewer verdict recorded
 */
export async function checkPrMergeReadiness({
  cwd = '',
  targetBranch = 'main',
  sourceBranch = '',
  prUrl = '',
  reviewerVerdict = '',
  reviewEnabled = true,
  fixCyclesCompleted = 0,
  ghAvailable = true,
  execFn = defaultExec,
  retryDelayMs = 1500,
  sleepFn = defaultSleep,
} = {}) {
  const failures = [];
  const checks = {
    cleanTree: false,
    featureBranch: false,
    remoteMatch: false,
    prOpenAndMergeable: false,
    reviewerVerdict: false,
  };

  // 1. Clean working tree
  const statusRes = execFn('git', ['status', '--porcelain'], cwd, 3000);
  if (!statusRes?.ok) {
    failures.push('Unable to inspect git working tree status.');
  } else if (String(statusRes.stdout || '').trim() !== '') {
    const dirtyLines = String(statusRes.stdout || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    failures.push(
      `Working tree is not clean (${dirtyLines.length} uncommitted change${dirtyLines.length === 1 ? '' : 's'}).`
    );
  } else {
    checks.cleanTree = true;
  }

  // 2. Valid feature branch
  const branchRes = execFn('git', ['rev-parse', '--abbrev-ref', 'HEAD'], cwd, 3000);
  const detectedBranch = branchRes?.ok ? String(branchRes.stdout || '').trim() : '';
  const branch =
    detectedBranch && detectedBranch !== 'HEAD'
      ? detectedBranch
      : String(sourceBranch || '').trim();

  if (!branch || detectedBranch === 'HEAD') {
    failures.push('Repository is on a detached HEAD or feature branch could not be determined.');
  } else if (isProtectedBranchName(branch, targetBranch)) {
    failures.push(`Checked-out branch "${branch}" is protected (must be a feature/fix branch off "${targetBranch}").`);
  } else {
    checks.featureBranch = true;
  }

  // 3. Pushed & HEAD matches remote
  const fullShaRes = execFn('git', ['rev-parse', 'HEAD'], cwd, 3000);
  const headFullSha = fullShaRes?.ok ? String(fullShaRes.stdout || '').trim() : '';
  const shortShaRes = execFn('git', ['rev-parse', '--short', 'HEAD'], cwd, 3000);
  const headSha = shortShaRes?.ok
    ? String(shortShaRes.stdout || '').trim()
    : headFullSha.slice(0, 7);
  let remoteSha = '';

  if (checks.featureBranch && headFullSha) {
    const remoteRes = execFn(
      'git',
      ['rev-parse', '--verify', `refs/remotes/origin/${branch}`],
      cwd,
      3000
    );
    remoteSha = remoteRes?.ok ? String(remoteRes.stdout || '').trim() : '';
    if (!remoteSha) {
      failures.push(`Feature branch "${branch}" has not been pushed to origin.`);
    } else if (remoteSha !== headFullSha) {
      failures.push(
        `Local HEAD (${headSha}) does not match origin/${branch} (${remoteSha.slice(0, 7)}).`
      );
    } else {
      checks.remoteMatch = true;
    }
  } else if (!headFullSha) {
    failures.push('Unable to resolve local HEAD commit SHA.');
  }

  // 4. PR open & mergeable (when gh is authenticated or PR URL is present)
  let resolvedPrUrl = String(prUrl || '').trim();
  let prState = '';
  let mergeable = '';
  let mergeStateStatus = '';

  const shouldCheckPr = Boolean(ghAvailable || resolvedPrUrl);
  if (shouldCheckPr && checks.featureBranch) {
    const prTarget = resolvedPrUrl || branch;
    const queryPr = () =>
      execFn(
        'gh',
        [
          'pr',
          'view',
          prTarget,
          '--json',
          'url,state,mergeable,mergeStateStatus,headRefName,baseRefName,headRefOid',
        ],
        cwd,
        5000
      );

    let prRes = queryPr();
    let prData = prRes?.ok ? parseJsonSafe(prRes.stdout) : null;

    if (prData && prData.state === 'OPEN' && prData.mergeable === 'UNKNOWN' && retryDelayMs > 0) {
      await sleepFn(retryDelayMs);
      const retryRes = queryPr();
      const retryData = retryRes?.ok ? parseJsonSafe(retryRes.stdout) : null;
      if (retryData) {
        prRes = retryRes;
        prData = retryData;
      }
    }

    if (!prData) {
      failures.push(
        `No open Pull Request found for "${prTarget}"${prRes?.stderr ? ` (${prRes.stderr.slice(0, 140)})` : ''}.`
      );
    } else {
      resolvedPrUrl = String(prData.url || resolvedPrUrl).trim();
      prState = String(prData.state || '').toUpperCase();
      mergeable = String(prData.mergeable || '').toUpperCase();
      mergeStateStatus = String(prData.mergeStateStatus || '').toUpperCase();
      const baseRefName = String(prData.baseRefName || '').trim();
      const headRefOid = String(prData.headRefOid || '').trim();

      let prOk = true;
      if (prState !== 'OPEN') {
        failures.push(`Pull Request is "${prState || 'unknown'}" instead of OPEN.`);
        prOk = false;
      }
      if (targetBranch && baseRefName && baseRefName !== targetBranch) {
        failures.push(`Pull Request base branch is "${baseRefName}", expected "${targetBranch}".`);
        prOk = false;
      }
      if (mergeable === 'CONFLICTING' || mergeStateStatus === 'DIRTY') {
        failures.push(`Pull Request has merge conflicts (mergeable=${mergeable || 'CONFLICTING'}, state=${mergeStateStatus || 'DIRTY'}).`);
        prOk = false;
      }
      if (headFullSha && headRefOid && headRefOid !== headFullSha) {
        failures.push(
          `Pull Request head commit (${headRefOid.slice(0, 7)}) does not match local HEAD (${headSha}).`
        );
        prOk = false;
      }
      if (prOk) {
        checks.prOpenAndMergeable = true;
      }
    }
  } else if (!shouldCheckPr) {
    checks.prOpenAndMergeable = 'skipped_no_gh';
  }

  // 5. Reviewer verdict recorded
  const verdict = String(reviewerVerdict || '').trim().toUpperCase();
  if (!reviewEnabled) {
    checks.reviewerVerdict = true;
  } else if (
    verdict === 'APPROVE' ||
    verdict === 'UNKNOWN' ||
    (verdict === 'CHANGES_REQUESTED' && Number(fixCyclesCompleted || 0) > 0)
  ) {
    checks.reviewerVerdict = true;
  } else {
    failures.push(
      `Independent Code Reviewer verdict is not ready ("${verdict || 'missing'}", fixCycles=${Number(fixCyclesCompleted || 0)}).`
    );
  }

  const ready = failures.length === 0;
  const prSummary =
    checks.prOpenAndMergeable === 'skipped_no_gh'
      ? 'PR check skipped (gh unavailable)'
      : checks.prOpenAndMergeable
        ? `PR OPEN (${mergeable || 'MERGEABLE'})`
        : 'PR not ready';
  const summary = ready
    ? `Readiness OK: clean tree, ${branch}@${headSha} synced with origin, ${prSummary}, reviewer=${verdict || 'SKIPPED'}`
    : `Readiness FAILED: ${failures.join(' ')}`;

  return {
    ready,
    checks,
    failures,
    branch,
    headSha,
    headFullSha,
    remoteSha,
    prUrl: resolvedPrUrl,
    prState,
    mergeable,
    mergeStateStatus,
    summary,
  };
}

/**
 * Deterministic post-merge verification executed by the runner after an `action === 'merge'`
 * session finishes cleanly, before allowing automatic ticket/batch closure.
 *
 * Verifies:
 * 1. No merge/rebase/cherry-pick in progress and zero unmerged conflict paths
 * 2. Clean git working tree (`git status --porcelain` empty)
 * 3. Source branch / PR is genuinely merged into `targetBranch` (preferring `gh pr view`
 *    `state === 'MERGED'` for squash-merges & deleted branches, falling back to git ancestry
 *    into `origin/<targetBranch>` with zero unpushed target commits)
 */
export function verifyCompletedMerge({
  cwd = '',
  targetBranch = 'main',
  sourceBranch = '',
  codePr = '',
  ghAvailable = true,
  execFn = defaultExec,
} = {}) {
  const failures = [];
  const target = String(targetBranch || 'main').trim() || 'main';
  const source = String(sourceBranch || '').trim();
  let resolvedPrUrl = String(codePr || '').trim();
  let mergeCommitSha = '';
  let method = 'failed';

  // 1. No in-progress merge/rebase/cherry-pick or unresolved conflicts
  for (const sentinel of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD']) {
    const check = execFn('git', ['rev-parse', '--verify', '-q', sentinel], cwd, 2000);
    if (check?.ok) {
      failures.push(`Git operation still in progress (${sentinel} exists).`);
    }
  }
  const unmergedRes = execFn('git', ['diff', '--name-only', '--diff-filter=U'], cwd, 3000);
  if (unmergedRes?.ok && String(unmergedRes.stdout || '').trim() !== '') {
    const files = String(unmergedRes.stdout || '')
      .split('\n')
      .map((f) => f.trim())
      .filter(Boolean);
    failures.push(`Unresolved merge conflicts remain in: ${files.slice(0, 5).join(', ')}.`);
  }

  // 2. Clean working tree
  const statusRes = execFn('git', ['status', '--porcelain'], cwd, 3000);
  if (!statusRes?.ok) {
    failures.push('Unable to inspect git working tree status after merge.');
  } else if (String(statusRes.stdout || '').trim() !== '') {
    const dirtyCount = String(statusRes.stdout || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean).length;
    failures.push(
      `Working tree is dirty after merge (${dirtyCount} uncommitted/untracked item${dirtyCount === 1 ? '' : 's'}).`
    );
  }

  // 3. Verified merged into targetBranch
  let mergedVerified = false;
  let prFailureNote = '';

  // Path A: GitHub PR verification (handles squash merge + --delete-branch accurately)
  if (ghAvailable && (resolvedPrUrl || source)) {
    const prTarget = resolvedPrUrl || source;
    const prRes = execFn(
      'gh',
      ['pr', 'view', prTarget, '--json', 'state,baseRefName,mergeCommit,url'],
      cwd,
      5000
    );
    const prData = prRes?.ok ? parseJsonSafe(prRes.stdout) : null;
    if (prData) {
      resolvedPrUrl = String(prData.url || resolvedPrUrl).trim();
      const state = String(prData.state || '').toUpperCase();
      const baseRefName = String(prData.baseRefName || '').trim();
      if (state === 'MERGED') {
        if (target && baseRefName && baseRefName !== target) {
          failures.push(`Pull Request was merged into "${baseRefName}", expected "${target}".`);
        } else {
          mergedVerified = true;
          method = 'gh_pr';
          mergeCommitSha = String(prData.mergeCommit?.oid || '').trim().slice(0, 12);
        }
      } else {
        prFailureNote = `Pull Request "${prTarget}" is in state "${state || 'UNKNOWN'}", not MERGED.`;
      }
    } else if (resolvedPrUrl) {
      prFailureNote = `Unable to verify Pull Request "${resolvedPrUrl}" via gh CLI.`;
    }
  }

  // Path B: Git ancestry verification into origin/<targetBranch>
  if (!mergedVerified && failures.length === 0) {
    const remoteTargetRef = `refs/remotes/origin/${target}`;
    const remoteTargetRes = execFn('git', ['rev-parse', '--verify', remoteTargetRef], cwd, 3000);
    if (!remoteTargetRes?.ok) {
      failures.push(
        prFailureNote || `Remote target branch "origin/${target}" could not be resolved.`
      );
    } else {
      const targetSha = String(remoteTargetRes.stdout || '').trim();
      const currentBranchRes = execFn('git', ['rev-parse', '--abbrev-ref', 'HEAD'], cwd, 2000);
      const currentBranch = currentBranchRes?.ok ? String(currentBranchRes.stdout || '').trim() : '';

      // If checked out on targetBranch, ensure local commits were pushed to origin/<targetBranch>
      let unpushedTarget = false;
      if (currentBranch === target) {
        const aheadRes = execFn(
          'git',
          ['rev-list', '--count', `${remoteTargetRef}..HEAD`],
          cwd,
          3000
        );
        const aheadCount = aheadRes?.ok ? Number(String(aheadRes.stdout || '').trim()) : NaN;
        if (!Number.isFinite(aheadCount) || aheadCount > 0) {
          failures.push(
            `Local "${target}" has ${Number.isFinite(aheadCount) ? aheadCount : 'unverified'} unpushed commit(s) ahead of origin/${target}.`
          );
          unpushedTarget = true;
        }
      }

      if (!unpushedTarget) {
        if (source) {
          const localSrc = execFn('git', ['rev-parse', '--verify', `refs/heads/${source}`], cwd, 2000);
          const remoteSrc = !localSrc?.ok
            ? execFn('git', ['rev-parse', '--verify', `refs/remotes/origin/${source}`], cwd, 2000)
            : null;
          const srcRef = localSrc?.ok
            ? `refs/heads/${source}`
            : remoteSrc?.ok
              ? `refs/remotes/origin/${source}`
              : '';

          if (!srcRef) {
            failures.push(
              prFailureNote ||
                `Cannot verify merge: PR not confirmed MERGED and source branch "${source}" was not found locally or on origin.`
            );
          } else {
            const ancRes = execFn(
              'git',
              ['merge-base', '--is-ancestor', srcRef, remoteTargetRef],
              cwd,
              3000
            );
            if (!ancRes?.ok) {
              failures.push(
                prFailureNote || `Source branch "${source}" is not an ancestor of origin/${target}.`
              );
            } else {
              mergedVerified = true;
              method = 'git_ancestry';
              mergeCommitSha = targetSha.slice(0, 12);
            }
          }
        } else {
          // No explicit sourceBranch metadata: verify clean HEAD matches origin/<target>
          const headRes = execFn('git', ['rev-parse', 'HEAD'], cwd, 2000);
          const headSha = headRes?.ok ? String(headRes.stdout || '').trim() : '';
          if (currentBranch === target && headSha && headSha === targetSha) {
            mergedVerified = true;
            method = 'git_ancestry';
            mergeCommitSha = targetSha.slice(0, 12);
          } else {
            failures.push(
              prFailureNote ||
                `Cannot verify merge into origin/${target} without an approved source branch or PR.`
            );
          }
        }
      }
    }
  }

  const verified = mergedVerified && failures.length === 0;
  const summary = verified
    ? `Verified merge into ${target}${mergeCommitSha ? ` (${mergeCommitSha})` : ''} via ${method === 'gh_pr' ? 'GitHub PR' : 'git ancestry'} with clean working tree.`
    : `Merge verification failed: ${failures.join(' ')}`;

  return {
    verified,
    failures,
    method: verified ? method : 'failed',
    mergeCommitSha,
    prUrl: resolvedPrUrl,
    summary,
  };
}

/* ---------------- Visual Change Map (FEAT-047) ---------------- */

export const CHANGE_MAP_LAYERS = Object.freeze(['schema', 'backend', 'frontend', 'tests', 'config']);
const CHANGE_MAP_LAYER_SET = new Set(CHANGE_MAP_LAYERS);
const VALID_DIFF_STATUSES = new Set(['A', 'M', 'D', 'R', 'C', 'T']);
const VALID_RISK_SEVERITIES = new Set(['high', 'medium', 'low']);

const DEFAULT_MAX_FILES = 120;
const HARD_MAX_FILES = 250;
const DEFAULT_MAX_PATCH_FILES = 30;
const DEFAULT_MAX_PATCH_LINES = 60;
const DEFAULT_MAX_PATCH_CHARS = 2400;
const MAX_TOTAL_PATCH_CHARS = 65_536;
const LARGE_DIFF_LINES_THRESHOLD = 800;
const LARGE_DIFF_FILES_THRESHOLD = 25;

const AUTH_SECURITY_PATH_RE =
  /(?:^|[/._-])(auth|security|permission|permissions|token|tokens|oauth|session|sessions|crypto|rbac|policy|policies|secret|secrets)(?:[/._-]|$)/i;

function normalizeRelPath(rawPath) {
  let clean = String(rawPath ?? '').trim();
  if (!clean) return '';
  if (clean.startsWith('"') && clean.endsWith('"') && clean.length >= 2) {
    clean = clean
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  clean = clean.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  while (clean.startsWith('./')) clean = clean.slice(2);
  while (clean.startsWith('/')) clean = clean.slice(1);
  return clean.slice(0, 300);
}

/**
 * Deterministic architectural layer classification for a repo-relative file path.
 * Precedence: tests -> schema -> frontend -> config -> backend.
 */
export function classifyChangeLayer(filePath) {
  const p = normalizeRelPath(filePath);
  if (!p) return 'backend';
  if (/(?:^|\/)(?:test|tests|__tests__)\//i.test(p) || /\.(?:test|spec)\.[^/]+$/i.test(p)) {
    return 'tests';
  }
  if (
    /\.sql$/i.test(p) ||
    /(?:^|\/)(?:migrations|schema|schemas)\//i.test(p) ||
    /(?:^|\/)schema\.[^/]+$/i.test(p)
  ) {
    return 'schema';
  }
  if (
    /(?:^|\/)(?:public|client|web|ui|frontend|static|assets)\//i.test(p) ||
    /\.(?:css|scss|sass|less|html|htm|jsx|tsx|vue|svelte)$/i.test(p)
  ) {
    return 'frontend';
  }
  if (
    /\.(?:json|ya?ml|toml|ini|env|md|markdown|mdx|lock|cfg|conf)$/i.test(p) ||
    /(?:^|\/)(?:\.github\/|\.vscode\/|\.eslintrc|\.prettierrc|Dockerfile|docker-compose|Makefile|Procfile|\.gitignore|\.npmrc|\.nvmrc|LICENSE|README)/i.test(
      p
    )
  ) {
    return 'config';
  }
  return 'backend';
}

/**
 * Expand git `--numstat` rename path syntax:
 * - `src/{old => new}/file.js` -> `{ path: 'src/new/file.js', oldPath: 'src/old/file.js' }`
 * - `old.js => new.js` -> `{ path: 'new.js', oldPath: 'old.js' }`
 * - `src/app.js` -> `{ path: 'src/app.js', oldPath: '' }`
 */
export function expandNumstatRename(rawPath) {
  const clean = String(rawPath ?? '').trim();
  if (!clean) return { path: '', oldPath: '' };

  const braceMatch = clean.match(/^(.*?)\{([^{}]*?) => ([^{}]*?)\}(.*)$/);
  if (braceMatch) {
    const [, prefix, oldPart, newPart, suffix] = braceMatch;
    const oldPath = normalizeRelPath(`${prefix}${oldPart}${suffix}`);
    const nextPath = normalizeRelPath(`${prefix}${newPart}${suffix}`);
    return { path: nextPath, oldPath: oldPath !== nextPath ? oldPath : '' };
  }

  const arrowIdx = clean.indexOf(' => ');
  if (arrowIdx !== -1) {
    const oldPath = normalizeRelPath(clean.slice(0, arrowIdx));
    const nextPath = normalizeRelPath(clean.slice(arrowIdx + 4));
    return { path: nextPath, oldPath: oldPath !== nextPath ? oldPath : '' };
  }

  return { path: normalizeRelPath(clean), oldPath: '' };
}

function clampNonNegInt(value, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.floor(n);
}

function truncatePatchText(rawPatch, { maxLines = DEFAULT_MAX_PATCH_LINES, maxChars = DEFAULT_MAX_PATCH_CHARS } = {}) {
  const text = String(rawPatch ?? '').replace(/\r\n/g, '\n').trimEnd();
  if (!text) return { patch: '', truncated: false };

  let truncated = false;
  const lines = text.split('\n');
  let out = text;
  if (lines.length > maxLines) {
    out = lines.slice(0, maxLines).join('\n');
    truncated = true;
  }
  if (out.length > maxChars) {
    out = out.slice(0, maxChars).trimEnd();
    truncated = true;
  }
  return { patch: out, truncated };
}

export function detectChangeMapRisks(allFiles = [], totals = null) {
  const list = Array.isArray(allFiles) ? allFiles : [];
  const totalFiles = totals ? clampNonNegInt(totals.files, list.length) : list.length;
  const totalAdd = totals
    ? clampNonNegInt(totals.additions, 0)
    : list.reduce((sum, f) => sum + clampNonNegInt(f?.additions, 0), 0);
  const totalDel = totals
    ? clampNonNegInt(totals.deletions, 0)
    : list.reduce((sum, f) => sum + clampNonNegInt(f?.deletions, 0), 0);
  const totalBinary = totals
    ? clampNonNegInt(totals.binaryFiles, 0)
    : list.filter((f) => Boolean(f?.binary)).length;

  const risks = [];

  const schemaFiles = list.filter((f) => f?.layer === 'schema').map((f) => f.path);
  if (schemaFiles.length > 0) {
    risks.push({
      code: 'schema_migration',
      severity: 'high',
      label: 'Schema / DB Migration',
      detail: `${schemaFiles.length} SQL/schema file${schemaFiles.length === 1 ? '' : 's'} touched — verify rollback & idempotency.`,
      files: schemaFiles.slice(0, 10),
    });
  }

  const authFiles = list
    .filter((f) => f?.layer !== 'tests' && AUTH_SECURITY_PATH_RE.test(String(f?.path || '')))
    .map((f) => f.path);
  if (authFiles.length > 0) {
    risks.push({
      code: 'auth_security',
      severity: 'high',
      label: 'Auth / Security Sensitive',
      detail: `${authFiles.length} auth, permission, or security-sensitive file${authFiles.length === 1 ? '' : 's'} modified.`,
      files: authFiles.slice(0, 10),
    });
  }

  const binaryFiles = list.filter((f) => Boolean(f?.binary)).map((f) => f.path);
  if (totalBinary > 0 || binaryFiles.length > 0) {
    const count = Math.max(totalBinary, binaryFiles.length);
    risks.push({
      code: 'binary_files',
      severity: 'medium',
      label: 'Binary Changes',
      detail: `${count} binary file${count === 1 ? '' : 's'} included in diff.`,
      files: binaryFiles.slice(0, 10),
    });
  }

  const totalLines = totalAdd + totalDel;
  if (totalLines >= LARGE_DIFF_LINES_THRESHOLD || totalFiles >= LARGE_DIFF_FILES_THRESHOLD) {
    risks.push({
      code: 'large_diff',
      severity: 'medium',
      label: 'Large Diff',
      detail: `${totalFiles} file${totalFiles === 1 ? '' : 's'} (+${totalAdd} / -${totalDel} lines) — review carefully by layer.`,
      files: list.slice(0, 5).map((f) => f.path),
    });
  }

  return risks;
}

function emptyLayerMap() {
  return {
    schema: { files: 0, additions: 0, deletions: 0 },
    backend: { files: 0, additions: 0, deletions: 0 },
    frontend: { files: 0, additions: 0, deletions: 0 },
    tests: { files: 0, additions: 0, deletions: 0 },
    config: { files: 0, additions: 0, deletions: 0 },
  };
}

/**
 * Shared normalizer & bounding guard for `change_map` payloads across
 * `buildGitChangeMap`, `DbStore.createProposal`, and `MemoryDbStore.createProposal`.
 * Returns `null` for invalid or non-object payloads.
 */
export function normalizeChangeMap(
  raw,
  {
    maxFiles = DEFAULT_MAX_FILES,
    maxPatchLines = DEFAULT_MAX_PATCH_LINES,
    maxPatchChars = DEFAULT_MAX_PATCH_CHARS,
    maxTotalPatchChars = MAX_TOTAL_PATCH_CHARS,
  } = {}
) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!Array.isArray(raw.files) && (!raw.totals || typeof raw.totals !== 'object')) {
    return null;
  }

  const fileCap = Math.max(1, Math.min(HARD_MAX_FILES, clampNonNegInt(maxFiles, DEFAULT_MAX_FILES) || DEFAULT_MAX_FILES));
  const lineCap = Math.max(1, Math.min(200, clampNonNegInt(maxPatchLines, DEFAULT_MAX_PATCH_LINES) || DEFAULT_MAX_PATCH_LINES));
  const charCap = Math.max(120, Math.min(12_000, clampNonNegInt(maxPatchChars, DEFAULT_MAX_PATCH_CHARS) || DEFAULT_MAX_PATCH_CHARS));
  const totalBudget = Math.max(1024, Math.min(256 * 1024, clampNonNegInt(maxTotalPatchChars, MAX_TOTAL_PATCH_CHARS) || MAX_TOTAL_PATCH_CHARS));

  const rawFiles = Array.isArray(raw.files) ? raw.files : [];
  const seenPaths = new Set();
  const parsedFiles = [];

  for (const entry of rawFiles) {
    if (!entry || typeof entry !== 'object') continue;
    const relPath = normalizeRelPath(entry.path);
    if (!relPath || seenPaths.has(relPath)) continue;
    seenPaths.add(relPath);

    const oldPath = normalizeRelPath(entry.oldPath ?? entry.old_path ?? '');
    const rawStatus = String(entry.status || 'M').trim().toUpperCase().slice(0, 1);
    const status = VALID_DIFF_STATUSES.has(rawStatus) ? rawStatus : 'M';
    const rawLayer = String(entry.layer || '').trim().toLowerCase();
    const layer = CHANGE_MAP_LAYER_SET.has(rawLayer) ? rawLayer : classifyChangeLayer(relPath);
    const binary = Boolean(entry.binary);
    const additions = binary ? 0 : clampNonNegInt(entry.additions, 0);
    const deletions = binary ? 0 : clampNonNegInt(entry.deletions, 0);

    parsedFiles.push({
      path: relPath,
      ...(oldPath && oldPath !== relPath ? { oldPath } : {}),
      status,
      layer,
      additions,
      deletions,
      binary,
      rawPatch: binary ? '' : String(entry.patch || ''),
      rawPatchTruncated: Boolean(entry.patchTruncated ?? entry.patch_truncated),
    });
  }

  // Compute exact aggregates across all parsed files before capping
  const computedTotals = { files: parsedFiles.length, additions: 0, deletions: 0, binaryFiles: 0 };
  const computedLayers = emptyLayerMap();
  for (const f of parsedFiles) {
    computedTotals.additions += f.additions;
    computedTotals.deletions += f.deletions;
    if (f.binary) computedTotals.binaryFiles += 1;
    computedLayers[f.layer].files += 1;
    computedLayers[f.layer].additions += f.additions;
    computedLayers[f.layer].deletions += f.deletions;
  }

  // Churn-sort descending, tie-break alphabetically by path
  parsedFiles.sort((a, b) => {
    const churnDiff = b.additions + b.deletions - (a.additions + a.deletions);
    if (churnDiff !== 0) return churnDiff;
    return a.path.localeCompare(b.path);
  });

  const extraTruncated = Math.max(0, parsedFiles.length - fileCap);
  const capped = parsedFiles.slice(0, fileCap);

  // Apply per-file and total patch budgets
  let remainingPatchBudget = totalBudget;
  const files = capped.map((f) => {
    const item = {
      path: f.path,
      ...(f.oldPath ? { oldPath: f.oldPath } : {}),
      status: f.status,
      layer: f.layer,
      additions: f.additions,
      deletions: f.deletions,
      binary: f.binary,
    };
    if (!f.binary && f.rawPatch) {
      const { patch, truncated } = truncatePatchText(f.rawPatch, {
        maxLines: lineCap,
        maxChars: charCap,
      });
      if (patch && remainingPatchBudget >= 200) {
        if (patch.length <= remainingPatchBudget) {
          item.patch = patch;
          remainingPatchBudget -= patch.length;
          if (truncated || f.rawPatchTruncated) item.patchTruncated = true;
        } else {
          item.patch = patch.slice(0, remainingPatchBudget).trimEnd();
          remainingPatchBudget = 0;
          item.patchTruncated = true;
        }
      } else if (patch) {
        item.patchTruncated = true;
      }
    }
    return item;
  });

  // Preserve pre-truncation aggregate totals when supplied and >= visible sums
  const rawTotals = raw.totals && typeof raw.totals === 'object' ? raw.totals : null;
  const totals = {
    files: Math.max(computedTotals.files, rawTotals ? clampNonNegInt(rawTotals.files, 0) : 0),
    additions: Math.max(
      computedTotals.additions,
      rawTotals ? clampNonNegInt(rawTotals.additions, 0) : 0
    ),
    deletions: Math.max(
      computedTotals.deletions,
      rawTotals ? clampNonNegInt(rawTotals.deletions, 0) : 0
    ),
    binaryFiles: Math.max(
      computedTotals.binaryFiles,
      rawTotals
        ? clampNonNegInt(rawTotals.binaryFiles ?? rawTotals.binary_files, 0)
        : 0
    ),
  };

  const layers = emptyLayerMap();
  const rawLayers = raw.layers && typeof raw.layers === 'object' ? raw.layers : null;
  for (const key of CHANGE_MAP_LAYERS) {
    const rl = rawLayers && rawLayers[key] && typeof rawLayers[key] === 'object' ? rawLayers[key] : null;
    layers[key] = {
      files: Math.max(computedLayers[key].files, rl ? clampNonNegInt(rl.files, 0) : 0),
      additions: Math.max(computedLayers[key].additions, rl ? clampNonNegInt(rl.additions, 0) : 0),
      deletions: Math.max(computedLayers[key].deletions, rl ? clampNonNegInt(rl.deletions, 0) : 0),
    };
  }

  const rawTruncated = clampNonNegInt(raw.truncatedCount ?? raw.truncated_count, 0);
  const truncatedCount = Math.max(rawTruncated + extraTruncated, Math.max(0, totals.files - files.length));

  let risks;
  if (Array.isArray(raw.risks)) {
    risks = raw.risks
      .filter((r) => r && typeof r === 'object' && String(r.code || '').trim())
      .slice(0, 10)
      .map((r) => {
        const sev = String(r.severity || 'medium').trim().toLowerCase();
        return {
          code: String(r.code).trim().slice(0, 48),
          severity: VALID_RISK_SEVERITIES.has(sev) ? sev : 'medium',
          label: String(r.label || r.code).trim().slice(0, 80),
          detail: String(r.detail || '').trim().slice(0, 240),
          files: Array.isArray(r.files)
            ? r.files.map((p) => normalizeRelPath(p)).filter(Boolean).slice(0, 10)
            : [],
        };
      });
  } else {
    risks = detectChangeMapRisks(parsedFiles, totals);
  }

  return {
    baseRef: String(raw.baseRef ?? raw.base_ref ?? '').trim().slice(0, 120),
    headSha: String(raw.headSha ?? raw.head_sha ?? '').trim().slice(0, 64),
    totals,
    layers,
    files,
    truncatedCount,
    risks,
  };
}

function parseBatchedUnifiedDiff(rawDiff) {
  const patches = new Map();
  const text = String(rawDiff || '').replace(/\r\n/g, '\n');
  if (!text.trim()) return patches;

  const sections = text.split(/^diff --git /m);
  for (let i = 1; i < sections.length; i++) {
    const section = sections[i];
    const lines = section.split('\n');
    const headerLine = lines[0] || '';

    let filePath = '';
    let deletedPath = '';
    let isBinarySection = false;
    let firstHunkIdx = -1;

    for (let j = 1; j < lines.length; j++) {
      const line = lines[j];
      if (line.startsWith('@@ ')) {
        firstHunkIdx = j;
        break;
      }
      if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
        isBinarySection = true;
      } else if (line.startsWith('rename to ')) {
        filePath = normalizeRelPath(line.slice('rename to '.length));
      } else if (line.startsWith('+++ b/')) {
        filePath = normalizeRelPath(line.slice('+++ b/'.length));
      } else if (line.startsWith('--- a/')) {
        deletedPath = normalizeRelPath(line.slice('--- a/'.length));
      }
    }

    if (!filePath && deletedPath) {
      filePath = deletedPath;
    }
    if (!filePath) {
      const hdrMatch = headerLine.match(/^a\/(.+?)\s+b\/(.+)$/);
      if (hdrMatch) {
        filePath = normalizeRelPath(hdrMatch[2]);
      }
    }

    if (!filePath || isBinarySection) continue;

    let snippet = '';
    if (firstHunkIdx !== -1) {
      snippet = lines.slice(firstHunkIdx).join('\n').trimEnd();
    } else {
      // Pure rename / mode change / empty file without @@ hunks
      snippet = lines
        .slice(1)
        .filter((l) => !/^index [0-9a-f]+\.\.[0-9a-f]+/i.test(l))
        .join('\n')
        .trimEnd();
    }

    if (snippet) {
      patches.set(filePath, snippet);
    }
  }
  return patches;
}

/**
 * Deterministic read-only Git Change Map builder.
 * Runs read-only `git diff --numstat -M` and `git diff --name-status -M` against
 * `<baseRef>...HEAD`, plus a single bounded `git diff --unified=3` call for top churn files.
 * Never mutates git state and never throws; returns `null` when git diff is unavailable.
 */
export function buildGitChangeMap({
  cwd = '',
  targetBranch = 'main',
  execFn = defaultExec,
  maxFiles = DEFAULT_MAX_FILES,
  maxPatchFiles = DEFAULT_MAX_PATCH_FILES,
  maxPatchLines = DEFAULT_MAX_PATCH_LINES,
  maxPatchChars = DEFAULT_MAX_PATCH_CHARS,
} = {}) {
  try {
    if (!cwd || typeof execFn !== 'function') return null;
    const target = String(targetBranch || 'main').trim() || 'main';

    // Resolve base ref: local targetBranch first, then refs/remotes/origin/<targetBranch>
    let diffBaseRef = '';
    let displayBaseRef = '';
    const directRef = execFn('git', ['rev-parse', '--verify', '--quiet', target], cwd, 3000);
    if (directRef?.ok) {
      diffBaseRef = target;
      displayBaseRef = target;
    } else if (!target.startsWith('refs/') && !target.startsWith('origin/')) {
      const remoteCandidate = `refs/remotes/origin/${target}`;
      const remoteRef = execFn('git', ['rev-parse', '--verify', '--quiet', remoteCandidate], cwd, 3000);
      if (remoteRef?.ok) {
        diffBaseRef = remoteCandidate;
        displayBaseRef = `origin/${target}`;
      }
    }
    if (!diffBaseRef) return null;

    const headRes = execFn('git', ['rev-parse', '--short', 'HEAD'], cwd, 3000);
    if (!headRes?.ok) return null;
    const headSha = String(headRes.stdout || '').trim();

    const range = `${diffBaseRef}...HEAD`;
    const numstatRes = execFn('git', ['diff', '--numstat', '-M', range], cwd, 5000);
    if (!numstatRes?.ok) return null;
    const nameStatusRes = execFn('git', ['diff', '--name-status', '-M', range], cwd, 5000);
    if (!nameStatusRes?.ok) return null;

    // 1. Parse --name-status -M for exact status codes and rename oldPath/newPath
    const statusByPath = new Map();
    const statusOrder = [];
    for (const rawLine of String(nameStatusRes.stdout || '').split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split('\t');
      const code = String(parts[0] || '').trim().toUpperCase();
      const statusChar = code.slice(0, 1);
      if (!VALID_DIFF_STATUSES.has(statusChar)) continue;

      if ((statusChar === 'R' || statusChar === 'C') && parts.length >= 3) {
        const oldPath = normalizeRelPath(parts[1]);
        const newPath = normalizeRelPath(parts[2]);
        if (newPath) {
          statusByPath.set(newPath, { status: statusChar, oldPath: oldPath !== newPath ? oldPath : '' });
          statusOrder.push(newPath);
        }
      } else if (parts.length >= 2) {
        const filePath = normalizeRelPath(parts[1]);
        if (filePath) {
          statusByPath.set(filePath, { status: statusChar, oldPath: '' });
          statusOrder.push(filePath);
        }
      }
    }

    // 2. Parse --numstat -M for exact +add/-del and binary markers
    const fileMap = new Map();
    for (const rawLine of String(numstatRes.stdout || '').split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split('\t');
      if (parts.length < 3) continue;

      const addRaw = parts[0].trim();
      const delRaw = parts[1].trim();
      const rawPath = parts.slice(2).join('\t').trim();
      const expanded = expandNumstatRename(rawPath);
      const relPath = expanded.path;
      if (!relPath) continue;

      const binary = addRaw === '-' || delRaw === '-';
      const additions = binary ? 0 : clampNonNegInt(addRaw, 0);
      const deletions = binary ? 0 : clampNonNegInt(delRaw, 0);
      const meta = statusByPath.get(relPath);
      const status = meta?.status || (expanded.oldPath ? 'R' : 'M');
      const oldPath = meta?.oldPath || expanded.oldPath || '';

      fileMap.set(relPath, {
        path: relPath,
        ...(oldPath && oldPath !== relPath ? { oldPath } : {}),
        status,
        layer: classifyChangeLayer(relPath),
        additions,
        deletions,
        binary,
      });
    }

    // Include any files seen only in --name-status (e.g. empty file / pure mode change)
    for (const relPath of statusOrder) {
      if (fileMap.has(relPath)) continue;
      const meta = statusByPath.get(relPath);
      fileMap.set(relPath, {
        path: relPath,
        ...(meta?.oldPath ? { oldPath: meta.oldPath } : {}),
        status: meta?.status || 'M',
        layer: classifyChangeLayer(relPath),
        additions: 0,
        deletions: 0,
        binary: false,
      });
    }

    const allFiles = Array.from(fileMap.values());

    // Exact totals across ALL files before truncation
    const totals = { files: allFiles.length, additions: 0, deletions: 0, binaryFiles: 0 };
    const layers = emptyLayerMap();
    for (const f of allFiles) {
      totals.additions += f.additions;
      totals.deletions += f.deletions;
      if (f.binary) totals.binaryFiles += 1;
      layers[f.layer].files += 1;
      layers[f.layer].additions += f.additions;
      layers[f.layer].deletions += f.deletions;
    }

    // Churn-sort descending, tie-break alphabetically
    allFiles.sort((a, b) => {
      const churnDiff = b.additions + b.deletions - (a.additions + a.deletions);
      if (churnDiff !== 0) return churnDiff;
      return a.path.localeCompare(b.path);
    });

    const risks = detectChangeMapRisks(allFiles, totals);

    const fileCap = Math.max(1, Math.min(HARD_MAX_FILES, clampNonNegInt(maxFiles, DEFAULT_MAX_FILES) || DEFAULT_MAX_FILES));
    const cappedFiles = allFiles.slice(0, fileCap);
    const truncatedCount = Math.max(0, allFiles.length - cappedFiles.length);

    // 3. Single batched unified diff for top non-binary files (best-effort; never fatal)
    const patchCap = Math.max(0, Math.min(60, clampNonNegInt(maxPatchFiles, DEFAULT_MAX_PATCH_FILES)));
    const patchTargets = cappedFiles.filter((f) => !f.binary).slice(0, patchCap);
    const patchPathSpecs = [];
    const seenSpec = new Set();
    for (const f of patchTargets) {
      if (f.oldPath && !seenSpec.has(f.oldPath)) {
        seenSpec.add(f.oldPath);
        patchPathSpecs.push(f.oldPath);
      }
      if (!seenSpec.has(f.path)) {
        seenSpec.add(f.path);
        patchPathSpecs.push(f.path);
      }
    }

    if (patchPathSpecs.length > 0) {
      const patchRes = execFn(
        'git',
        ['diff', '--unified=3', '--no-color', '-M', range, '--', ...patchPathSpecs],
        cwd,
        6000
      );
      if (patchRes?.ok && patchRes.stdout) {
        const patchesByPath = parseBatchedUnifiedDiff(patchRes.stdout);
        for (const f of cappedFiles) {
          if (f.binary) continue;
          const rawPatch = patchesByPath.get(f.path);
          if (rawPatch) {
            f.patch = rawPatch;
          }
        }
      }
    }

    return normalizeChangeMap(
      {
        baseRef: displayBaseRef,
        headSha,
        totals,
        layers,
        files: cappedFiles,
        truncatedCount,
        risks,
      },
      { maxFiles: fileCap, maxPatchLines, maxPatchChars }
    );
  } catch {
    return null;
  }
}

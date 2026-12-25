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

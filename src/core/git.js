import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

const execFileAsync = promisify(execFile);

export async function runGit(cwd, args, options = {}) {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(options.env || {}) },
    });
    return { ok: true, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() };
  } catch (err) {
    return {
      ok: false,
      stdout: (err.stdout || '').trimEnd(),
      stderr: (err.stderr || err.message || '').trimEnd(),
      code: err.code,
    };
  }
}

export function isGitRepo(dir) {
  return fs.existsSync(path.join(dir, '.git'));
}

export async function ensureGitIdentity(dir) {
  const name = await runGit(dir, ['config', 'user.name']);
  if (!name.ok || !name.stdout.trim()) {
    await runGit(dir, ['config', 'user.name', 'Handoff']);
  }
  const email = await runGit(dir, ['config', 'user.email']);
  if (!email.ok || !email.stdout.trim()) {
    await runGit(dir, ['config', 'user.email', 'handoff@local']);
  }
}

export async function ensureGitRepo(dir, defaultBranch = 'main') {
  fs.mkdirSync(dir, { recursive: true });
  if (!isGitRepo(dir)) {
    const init = await runGit(dir, ['init', '-b', defaultBranch]);
    if (!init.ok) {
      await runGit(dir, ['init']);
      await runGit(dir, ['checkout', '-B', defaultBranch]);
    }
  }
  await ensureGitIdentity(dir);
}

export async function getGitStatus(dir) {
  if (!isGitRepo(dir)) {
    return {
      initialized: false,
      branch: null,
      remoteUrl: '',
      githubRepoDetected: '',
      dirty: false,
      ahead: 0,
      behind: 0,
      hasCommits: false,
    };
  }

  const branchRes = await runGit(dir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const headRes = await runGit(dir, ['rev-parse', '--verify', 'HEAD']);
  const remoteRes = await runGit(dir, ['remote', 'get-url', 'origin']);
  const porcelainRes = await runGit(dir, ['status', '--porcelain']);

  let ahead = 0;
  let behind = 0;
  if (headRes.ok) {
    const abRes = await runGit(dir, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}']);
    if (abRes.ok && abRes.stdout) {
      const parts = abRes.stdout.trim().split(/\s+/);
      ahead = Number(parts[0] || 0);
      behind = Number(parts[1] || 0);
    }
  }

  const remoteUrl = remoteRes.ok ? remoteRes.stdout.trim() : '';
  const githubRepoDetected = parseGithubRepoFromRemote(remoteUrl);

  return {
    initialized: true,
    branch: branchRes.ok ? branchRes.stdout.trim() : 'main',
    remoteUrl,
    githubRepoDetected,
    dirty: Boolean(porcelainRes.ok && porcelainRes.stdout.trim()),
    ahead,
    behind,
    hasCommits: headRes.ok,
  };
}

export function parseGithubRepoFromRemote(remoteUrl) {
  if (!remoteUrl) return '';
  // git@github.com:owner/repo.git or https://github.com/owner/repo.git
  const m = remoteUrl.match(/github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?$/i);
  return m ? m[1] : '';
}

export async function commitAll(dir, message) {
  if (!isGitRepo(dir)) return { ok: false, stderr: 'Not a git repo' };
  await ensureGitIdentity(dir);
  await runGit(dir, ['add', '-A']);
  const diffCheck = await runGit(dir, ['status', '--porcelain']);
  if (!diffCheck.stdout.trim()) {
    return { ok: true, skipped: true };
  }
  return runGit(dir, ['commit', '-m', message]);
}

export async function syncWithRemote(dir, branch = 'main') {
  const status = await getGitStatus(dir);
  if (!status.initialized) return { ok: false, error: 'Data directory is not a git repository.' };
  if (!status.remoteUrl) return { ok: false, error: 'No git remote "origin" configured.' };

  // Commit any local uncommitted changes first to keep sync clean
  if (status.dirty) {
    await commitAll(dir, 'chore: sync local tracker changes');
  }

  const fetchRes = await runGit(dir, ['fetch', 'origin', '--prune']);
  if (!fetchRes.ok) {
    return { ok: false, error: `Fetch failed: ${fetchRes.stderr}` };
  }

  const targetBranch = status.branch || branch;
  const pullRes = await runGit(dir, ['pull', '--rebase', 'origin', targetBranch]);
  if (!pullRes.ok) {
    // If remote branch doesn't exist yet, allow pushing initial branch
    if (!/couldn't find remote ref/i.test(pullRes.stderr)) {
      await runGit(dir, ['rebase', '--abort']);
      return { ok: false, error: `Pull failed: ${pullRes.stderr}` };
    }
  }

  const pushRes = await runGit(dir, ['push', '-u', 'origin', targetBranch]);
  if (!pushRes.ok) {
    return { ok: false, error: `Push failed: ${pushRes.stderr}` };
  }

  // Clean up local proposal/* branches whose remote tracking ref was deleted or that have no diff left
  await pruneStaleProposalBranches(dir, targetBranch);

  return { ok: true, status: await getGitStatus(dir) };
}

export async function pruneStaleProposalBranches(dir, baseBranch = 'main') {
  if (!isGitRepo(dir)) return [];
  const refsRes = await runGit(dir, [
    'for-each-ref',
    '--format=%(refname:short)|%(upstream:track)',
    'refs/heads/proposal/*',
  ]);
  if (!refsRes.ok || !refsRes.stdout.trim()) return [];

  const pruned = [];
  for (const line of refsRes.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [branchName, track] = line.split('|');
    if (!branchName) continue;
    const diffRes = await runGit(dir, ['diff', '--name-status', `${baseBranch}...${branchName}`]);
    const hasNoDiff = diffRes.ok && !diffRes.stdout.trim();
    const upstreamGone = track && track.includes('gone');
    if (hasNoDiff || upstreamGone) {
      const del = await runGit(dir, ['branch', '-D', branchName]);
      if (del.ok) pruned.push(branchName);
    }
  }
  return pruned;
}

export async function listProposalBranches(dir, baseBranch = 'main') {
  if (!isGitRepo(dir)) return [];
  const headOk = await runGit(dir, ['rev-parse', '--verify', 'HEAD']);
  if (!headOk.ok) return [];

  const refsRes = await runGit(dir, [
    'for-each-ref',
    '--format=%(refname:short)|%(committerdate:iso8601)|%(authorname)|%(subject)',
    'refs/heads/proposal/*',
    'refs/remotes/origin/proposal/*',
  ]);
  if (!refsRes.ok || !refsRes.stdout.trim()) return [];

  const seen = new Map();
  for (const line of refsRes.stdout.split('\n')) {
    if (!line.trim()) continue;
    const [refName, date, author, ...subjectParts] = line.split('|');
    const subject = subjectParts.join('|');
    const isRemote = refName.startsWith('origin/');
    const branchName = isRemote ? refName.replace(/^origin\//, '') : refName;

    // Prefer local branch ref if both local and remote exist
    if (seen.has(branchName) && isRemote) continue;

    // Skip branches already merged into baseBranch
    const diffNames = await runGit(dir, ['diff', '--name-status', `${baseBranch}...${refName}`]);
    if (!diffNames.ok || !diffNames.stdout.trim()) continue;

    seen.set(branchName, {
      refName,
      branchName,
      isRemote,
      updatedAt: date,
      author,
      title: subject || branchName,
      changedFilesRaw: diffNames.stdout,
    });
  }

  return Array.from(seen.values());
}

export async function getFileAtRef(dir, ref, relPath) {
  const res = await runGit(dir, ['show', `${ref}:${relPath}`]);
  return res.ok ? res.stdout : null;
}

export async function getBranchDiff(dir, baseBranch, refName) {
  const res = await runGit(dir, ['diff', `${baseBranch}...${refName}`]);
  return res.ok ? res.stdout : '';
}

export async function mergeProposalBranch(dir, refName, branchName, baseBranch = 'main') {
  const checkout = await runGit(dir, ['checkout', baseBranch]);
  if (!checkout.ok) {
    return { ok: false, error: `Could not switch to ${baseBranch}: ${checkout.stderr}` };
  }

  const merge = await runGit(dir, [
    'merge',
    '--no-ff',
    refName,
    '-m',
    `approve: merge proposal ${branchName}`,
  ]);
  if (!merge.ok) {
    await runGit(dir, ['merge', '--abort']);
    return { ok: false, error: `Merge conflict or error: ${merge.stderr}` };
  }

  // Clean up local branch if it exists
  await runGit(dir, ['branch', '-d', branchName]);
  return { ok: true };
}

export async function rejectProposalBranch(dir, branchName, isRemote = false) {
  const delLocal = await runGit(dir, ['branch', '-D', branchName]);
  let delRemote = { ok: true };
  if (isRemote) {
    delRemote = await runGit(dir, ['push', 'origin', '--delete', branchName]);
  }
  if (!delLocal.ok && !isRemote) {
    return { ok: false, error: delLocal.stderr };
  }
  if (isRemote && !delRemote.ok && !delLocal.ok) {
    return { ok: false, error: delRemote.stderr };
  }
  return { ok: true };
}

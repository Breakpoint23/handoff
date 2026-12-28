import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  DEFAULT_LOG_RETENTION_DAYS,
  DEFAULT_LOG_MAX_FILES,
  isHygieneProtectedBranch,
  listCheckedOutWorktreeBranches,
  listPrunableBranches,
  pruneMergedBranches,
  cleanupMergedSourceBranch,
  pruneOldRunnerLogs,
  inspectLogsHygiene,
  inspectLegacyDataDir,
} from '../src/core/git-hygiene.js';
import { loadConfig, sanitizeConfigForClient } from '../src/core/config.js';
import { buildRunnerPrompt } from '../src/core/agent-tools-prompt.js';
import { createAppServer } from '../src/server.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { runDoctor } from '../src/core/doctor.js';
import { MemoryDbStore } from './helpers/memory-db-store.js';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initTempGitFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-hygiene-git-'));
  const bareDir = path.join(root, 'origin.git');
  const repoDir = path.join(root, 'repo');
  const wtDir = path.join(root, 'wt-checked-out');
  fs.mkdirSync(bareDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });

  git(bareDir, ['init', '--bare']);
  git(repoDir, ['init', '-b', 'v2']);
  git(repoDir, ['config', 'user.name', 'Handoff Test']);
  git(repoDir, ['config', 'user.email', 'test@handoff.local']);
  git(repoDir, ['remote', 'add', 'origin', bareDir]);

  fs.writeFileSync(path.join(repoDir, 'README.md'), '# base\n');
  git(repoDir, ['add', 'README.md']);
  git(repoDir, ['commit', '-m', 'init']);
  git(repoDir, ['push', '-u', 'origin', 'v2']);
  git(bareDir, ['symbolic-ref', 'HEAD', 'refs/heads/v2']);

  // Protected branch `main` at same commit
  git(repoDir, ['branch', 'main', 'v2']);

  // 1. Merged branch (should be prunable locally & remotely)
  git(repoDir, ['checkout', '-b', 'feat/merged-one']);
  fs.writeFileSync(path.join(repoDir, 'merged.txt'), 'done\n');
  git(repoDir, ['add', 'merged.txt']);
  git(repoDir, ['commit', '-m', 'feat: merged one']);
  git(repoDir, ['push', '-u', 'origin', 'feat/merged-one']);
  git(repoDir, ['checkout', 'v2']);
  git(repoDir, ['merge', '--no-ff', 'feat/merged-one', '-m', 'merge feat/merged-one']);
  git(repoDir, ['push', 'origin', 'v2']);

  // 2. Unmerged branch (must never be listed or deleted)
  git(repoDir, ['checkout', '-b', 'feat/unmerged-wip']);
  fs.writeFileSync(path.join(repoDir, 'wip.txt'), 'wip\n');
  git(repoDir, ['add', 'wip.txt']);
  git(repoDir, ['commit', '-m', 'wip']);
  git(repoDir, ['checkout', 'v2']);

  // 3. Merged branch checked out in a linked worktree (must be skipped)
  git(repoDir, ['branch', 'feat/in-worktree', 'v2']);
  git(repoDir, ['worktree', 'add', wtDir, 'feat/in-worktree']);

  // 4. Merged branch attached to an active session (must be skipped)
  git(repoDir, ['branch', 'feat/active-session', 'v2']);

  return { root, bareDir, repoDir, wtDir };
}

test('isHygieneProtectedBranch guards main, master, v2, HEAD, empty, and targetBranch', () => {
  assert.equal(isHygieneProtectedBranch('main', 'v2'), true);
  assert.equal(isHygieneProtectedBranch('master', 'v2'), true);
  assert.equal(isHygieneProtectedBranch('v2', 'main'), true);
  assert.equal(isHygieneProtectedBranch('HEAD', 'v2'), true);
  assert.equal(isHygieneProtectedBranch('refs/heads/v2', 'main'), true);
  assert.equal(isHygieneProtectedBranch('release', 'release'), true);
  assert.equal(isHygieneProtectedBranch('', 'v2'), true);
  assert.equal(isHygieneProtectedBranch('feat/hygiene', 'v2'), false);
});

test('listPrunableBranches & pruneMergedBranches: dry-run default, --apply/--remote, and all safety guards on real git repo', async () => {
  const { root, repoDir } = initTempGitFixture();
  try {
    const worktrees = await listCheckedOutWorktreeBranches(repoDir);
    assert.ok(worktrees.includes('v2'));
    assert.ok(worktrees.includes('feat/in-worktree'));

    const listed = await listPrunableBranches({
      cwd: repoDir,
      targetBranch: 'v2',
      activeBranches: ['feat/active-session'],
    });
    assert.equal(listed.ok, true);
    assert.equal(listed.targetBranch, 'v2');
    assert.equal(listed.currentBranch, 'v2');
    assert.deepEqual(
      listed.prunable.map((b) => b.name),
      ['feat/merged-one']
    );

    const skippedMap = Object.fromEntries(listed.skipped.map((s) => [s.name, s.reason]));
    assert.equal(skippedMap.v2, 'protected_branch');
    assert.equal(skippedMap.main, 'protected_branch');
    assert.equal(skippedMap['feat/in-worktree'], 'checked_out_worktree');
    assert.equal(skippedMap['feat/active-session'], 'active_session');
    assert.equal(skippedMap['feat/unmerged-wip'], undefined);

    // Dry-run by default (apply omitted -> false)
    const dryRes = await pruneMergedBranches({
      cwd: repoDir,
      targetBranch: 'v2',
      activeBranches: ['feat/active-session'],
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.deepEqual(dryRes.deleted, []);
    assert.deepEqual(dryRes.remoteDeleted, []);
    assert.equal(dryRes.fetchedPrune, false);
    assert.ok(git(repoDir, ['branch', '--list', 'feat/merged-one']).includes('feat/merged-one'));

    // Apply with --remote deletes local & remote merged branch, keeps protected/worktree/active/unmerged
    const applyRes = await pruneMergedBranches({
      cwd: repoDir,
      targetBranch: 'v2',
      apply: true,
      remote: true,
      activeBranches: ['feat/active-session'],
    });
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.dryRun, false);
    assert.deepEqual(applyRes.deleted, ['feat/merged-one']);
    assert.deepEqual(applyRes.remoteDeleted, ['feat/merged-one']);
    assert.deepEqual(applyRes.failed, []);
    assert.equal(applyRes.fetchedPrune, true);

    const remainingLocal = git(repoDir, ['branch', '--format=%(refname:short)']).split('\n');
    assert.equal(remainingLocal.includes('feat/merged-one'), false);
    assert.equal(remainingLocal.includes('v2'), true);
    assert.equal(remainingLocal.includes('main'), true);
    assert.equal(remainingLocal.includes('feat/unmerged-wip'), true);
    assert.equal(remainingLocal.includes('feat/in-worktree'), true);
    assert.equal(remainingLocal.includes('feat/active-session'), true);

    const remoteHeads = git(repoDir, ['ls-remote', '--heads', 'origin']);
    assert.equal(remoteHeads.includes('refs/heads/feat/merged-one'), false);
    assert.equal(remoteHeads.includes('refs/heads/v2'), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pruneMergedBranches with --include-squashed verifies via gh and NEVER calls git branch -D', async () => {
  const calls = [];
  const execFn = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'git' && args.includes('--abbrev-ref')) {
      return { ok: true, code: 0, stdout: 'v2', stderr: '' };
    }
    if (cmd === 'git' && args.includes('worktree')) {
      return { ok: true, code: 0, stdout: 'worktree /repo\nbranch refs/heads/v2\n', stderr: '' };
    }
    if (cmd === 'git' && args.includes('--merged')) {
      return { ok: true, code: 0, stdout: 'v2\nfeat/clean-merge\n', stderr: '' };
    }
    if (cmd === 'git' && args.includes('branch') && args.includes('--format=%(refname:short)')) {
      return {
        ok: true,
        code: 0,
        stdout: 'v2\nfeat/clean-merge\nfeat/squashed-pr\nfeat/other-base\n',
        stderr: '',
      };
    }
    if (cmd === 'gh' && args[0] === 'pr' && args[1] === 'list') {
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify([
          { headRefName: 'feat/squashed-pr', baseRefName: 'v2' },
          { headRefName: 'feat/other-base', baseRefName: 'main' },
          { headRefName: 'feat/not-local', baseRefName: 'v2' },
        ]),
        stderr: '',
      };
    }
    if (cmd === 'git' && args.includes('-d') && args.includes('feat/clean-merge')) {
      return { ok: true, code: 0, stdout: 'Deleted branch feat/clean-merge', stderr: '' };
    }
    if (cmd === 'git' && args.includes('-d') && args.includes('feat/squashed-pr')) {
      return {
        ok: false,
        code: 1,
        stdout: '',
        stderr: "error: The branch 'feat/squashed-pr' is not fully merged.",
      };
    }
    if (cmd === 'git' && args.includes('fetch')) {
      return { ok: true, code: 0, stdout: '', stderr: '' };
    }
    return { ok: false, code: 1, stdout: '', stderr: 'unexpected' };
  };

  const res = await pruneMergedBranches({
    cwd: '/repo',
    targetBranch: 'v2',
    apply: true,
    includeSquashed: true,
    execFn,
  });

  assert.equal(res.ok, true);
  assert.deepEqual(
    res.prunable.map((p) => [p.name, p.source]),
    [
      ['feat/clean-merge', 'git_merged'],
      ['feat/squashed-pr', 'gh_merged_pr'],
    ]
  );
  assert.deepEqual(res.deleted, ['feat/clean-merge']);
  assert.equal(res.failed.length, 1);
  assert.equal(res.failed[0].name, 'feat/squashed-pr');
  assert.match(res.failed[0].reason, /force-delete is intentionally disabled/i);

  // Strict invariant: NEVER invoke -D or --force
  for (const call of calls) {
    assert.equal(call.includes('-D'), false, `Forbidden -D flag in call: ${call.join(' ')}`);
    assert.equal(call.includes('--force'), false, `Forbidden --force flag in call: ${call.join(' ')}`);
  }
});

test('cleanupMergedSourceBranch deletes merged source branch non-fatally and respects all guards', async () => {
  const { root, repoDir } = initTempGitFixture();
  try {
    // Protected branch skipped
    const protRes = await cleanupMergedSourceBranch({
      cwd: repoDir,
      sourceBranch: 'v2',
      targetBranch: 'v2',
    });
    assert.equal(protRes.ok, true);
    assert.equal(protRes.skipped, true);
    assert.equal(protRes.reason, 'protected_branch');

    // Worktree branch skipped
    const wtRes = await cleanupMergedSourceBranch({
      cwd: repoDir,
      sourceBranch: 'feat/in-worktree',
      targetBranch: 'v2',
    });
    assert.equal(wtRes.ok, true);
    assert.equal(wtRes.skipped, true);
    assert.equal(wtRes.reason, 'checked_out_worktree');

    // Merged branch deleted cleanly via non-force -d
    const delRes = await cleanupMergedSourceBranch({
      cwd: repoDir,
      sourceBranch: 'feat/merged-one',
      targetBranch: 'v2',
    });
    assert.equal(delRes.ok, true);
    assert.equal(delRes.deleted, true);
    assert.equal(delRes.fetchedPrune, true);
    assert.equal(git(repoDir, ['branch', '--list', 'feat/merged-one']), '');

    // Calling again treats already-deleted branch gracefully
    const againRes = await cleanupMergedSourceBranch({
      cwd: repoDir,
      sourceBranch: 'feat/merged-one',
      targetBranch: 'v2',
    });
    assert.equal(againRes.ok, true);
    assert.equal(againRes.skipped, true);
    assert.equal(againRes.reason, 'already_deleted');

    // Unmerged branch is refused by -d (non-fatal, never force-deleted)
    const unmergedRes = await cleanupMergedSourceBranch({
      cwd: repoDir,
      sourceBranch: 'feat/unmerged-wip',
      targetBranch: 'v2',
    });
    assert.equal(unmergedRes.ok, true);
    assert.equal(unmergedRes.deleted, false);
    assert.ok(git(repoDir, ['branch', '--list', 'feat/unmerged-wip']).includes('feat/unmerged-wip'));

    // Throwing execFn never throws out of cleanupMergedSourceBranch
    const errRes = await cleanupMergedSourceBranch({
      cwd: repoDir,
      sourceBranch: 'feat/any',
      targetBranch: 'v2',
      execFn: async () => {
        throw new Error('boom');
      },
    });
    assert.equal(errRes.ok, false);
    assert.match(errRes.deleteError, /boom/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pruneOldRunnerLogs & inspectLogsHygiene respect age/count caps and preserve daemon/json/active logs', () => {
  const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-hygiene-logs-'));
  const nowMs = Date.parse('2026-05-01T12:00:00Z');
  const dayMs = 24 * 60 * 60 * 1000;

  const makeFile = (name, ageDays, content = 'x'.repeat(120)) => {
    const p = path.join(logsDir, name);
    fs.writeFileSync(p, content);
    const mtime = new Date(nowMs - ageDays * dayMs);
    fs.utimesSync(p, mtime, mtime);
  };

  try {
    makeFile('model-cache.json', 90, '{"models":[]}');
    makeFile('runner.log', 90);
    makeFile('server.log', 90);
    makeFile('watcher.log', 90);
    makeFile('sess-active.log', 30);
    makeFile('sess-active-stage-1.log', 30);
    makeFile('sess-old-20d.log', 20);
    makeFile('sess-old-16d.log', 16);
    makeFile('sess-recent-2d.log', 2);
    makeFile('sess-recent-1d.log', 1);

    // Read-only inspect
    const info = inspectLogsHygiene({
      logsDir,
      maxAgeDays: 14,
      maxFiles: 200,
      nowFn: () => nowMs,
    });
    assert.equal(info.exists, true);
    assert.equal(info.sessionLogCount, 6);
    assert.equal(info.prunableCount, 4); // activeSessionIds not passed to static inspect

    // Dry-run with activeSessionIds
    const dry = pruneOldRunnerLogs({
      logsDir,
      maxAgeDays: 14,
      maxFiles: 200,
      activeSessionIds: ['sess-active'],
      apply: false,
      nowFn: () => nowMs,
    });
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.wouldDelete.sort(), ['sess-old-16d.log', 'sess-old-20d.log']);
    assert.equal(fs.existsSync(path.join(logsDir, 'sess-old-20d.log')), true);

    // Apply age cap
    const applied = pruneOldRunnerLogs({
      logsDir,
      maxAgeDays: 14,
      maxFiles: 200,
      activeSessionIds: ['sess-active'],
      apply: true,
      nowFn: () => nowMs,
    });
    assert.deepEqual(applied.deleted.sort(), ['sess-old-16d.log', 'sess-old-20d.log']);
    assert.equal(applied.freedBytes, 240);
    assert.equal(fs.existsSync(path.join(logsDir, 'model-cache.json')), true);
    assert.equal(fs.existsSync(path.join(logsDir, 'runner.log')), true);
    assert.equal(fs.existsSync(path.join(logsDir, 'server.log')), true);
    assert.equal(fs.existsSync(path.join(logsDir, 'watcher.log')), true);
    assert.equal(fs.existsSync(path.join(logsDir, 'sess-active.log')), true);
    assert.equal(fs.existsSync(path.join(logsDir, 'sess-active-stage-1.log')), true);
    assert.equal(fs.existsSync(path.join(logsDir, 'sess-recent-2d.log')), true);
    assert.equal(fs.existsSync(path.join(logsDir, 'sess-recent-1d.log')), true);

    // Apply count cap (active=2 + recent=2 -> cap 3 removes oldest non-active sess-recent-2d.log)
    const capApplied = pruneOldRunnerLogs({
      logsDir,
      maxAgeDays: 0,
      maxFiles: 3,
      activeSessionIds: ['sess-active'],
      apply: true,
      nowFn: () => nowMs,
    });
    assert.deepEqual(capApplied.deleted, ['sess-recent-2d.log']);
    assert.equal(fs.existsSync(path.join(logsDir, 'sess-recent-1d.log')), true);
    assert.equal(fs.existsSync(path.join(logsDir, 'sess-active.log')), true);
  } finally {
    fs.rmSync(logsDir, { recursive: true, force: true });
  }
});

test('config.js honors HANDOFF_LOG_RETENTION_DAYS and HANDOFF_LOG_MAX_FILES defaults, overrides, and 0', () => {
  const prevCfgPath = process.env.HANDOFF_CONFIG_PATH;
  const prevDays = process.env.HANDOFF_LOG_RETENTION_DAYS;
  const prevFiles = process.env.HANDOFF_LOG_MAX_FILES;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-hygiene-cfg-'));
  process.env.HANDOFF_CONFIG_PATH = path.join(tmpDir, 'nonexistent.json');

  try {
    delete process.env.HANDOFF_LOG_RETENTION_DAYS;
    delete process.env.HANDOFF_LOG_MAX_FILES;
    const def = loadConfig();
    assert.equal(def.runner.logRetentionDays, DEFAULT_LOG_RETENTION_DAYS);
    assert.equal(def.runner.logMaxFiles, DEFAULT_LOG_MAX_FILES);

    process.env.HANDOFF_LOG_RETENTION_DAYS = '7';
    process.env.HANDOFF_LOG_MAX_FILES = '50';
    const custom = loadConfig();
    assert.equal(custom.runner.logRetentionDays, 7);
    assert.equal(custom.runner.logMaxFiles, 50);
    assert.equal(sanitizeConfigForClient(custom).runner.logRetentionDays, 7);
    assert.equal(sanitizeConfigForClient(custom).runner.logMaxFiles, 50);

    process.env.HANDOFF_LOG_RETENTION_DAYS = '0';
    process.env.HANDOFF_LOG_MAX_FILES = '0';
    const disabled = loadConfig();
    assert.equal(disabled.runner.logRetentionDays, 0);
    assert.equal(disabled.runner.logMaxFiles, 0);
    assert.equal(sanitizeConfigForClient(disabled).runner.logRetentionDays, 0);
    assert.equal(sanitizeConfigForClient(disabled).runner.logMaxFiles, 0);
  } finally {
    if (prevCfgPath === undefined) delete process.env.HANDOFF_CONFIG_PATH;
    else process.env.HANDOFF_CONFIG_PATH = prevCfgPath;
    if (prevDays === undefined) delete process.env.HANDOFF_LOG_RETENTION_DAYS;
    else process.env.HANDOFF_LOG_RETENTION_DAYS = prevDays;
    if (prevFiles === undefined) delete process.env.HANDOFF_LOG_MAX_FILES;
    else process.env.HANDOFF_LOG_MAX_FILES = prevFiles;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildRunnerPrompt action=merge includes --delete-branch and fetch --prune without pre-verification local deletion', () => {
  const prompt = buildRunnerPrompt({
    item: {
      id: 'FEAT-061',
      project: 'handoff',
      type: 'feature',
      status: 'in_progress',
      priority: 'medium',
      title: 'Git hygiene',
      code_branch: 'feat/git-hygiene-and-pruning',
      code_pr: 'https://github.com/Breakpoint23/handoff/pull/61',
    },
    project: { name: 'Handoff', slug: 'handoff', default_branch: 'v2' },
    session: { id: 'sess-61', action: 'merge' },
  });

  assert.match(prompt, /gh pr merge --delete-branch/);
  assert.match(prompt, /git pull --ff-only origin v2 && git fetch --prune origin/);
  assert.match(prompt, /Do \*\*NOT\*\* delete the local source branch before exiting/i);
  assert.match(prompt, /runner will automatically run non-force `git branch -d` cleanup strictly after merge verification succeeds/i);
});

test('runner.js runs log retention on startup and non-fatal post-merge cleanup strictly AFTER verifyCompletedMerge', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-hygiene-runner-'));
  const repoDir = path.join(tmpDir, 'demo-app');
  const logsDir = path.join(tmpDir, 'logs');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });

  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo App', slug: 'demo-app', default_branch: 'v2' });
  const itemPass = await store.createItem({
    project: 'demo-app',
    type: 'feature',
    title: 'Verified merge cleanup test',
    code_branch: 'feat/verified-merge',
  });
  const itemFail = await store.createItem({
    project: 'demo-app',
    type: 'feature',
    title: 'Unverified merge skips cleanup',
    code_branch: 'feat/unverified-merge',
  });

  const runnerToken = 'hygiene-runner-secret';
  const server = createAppServer({
    store,
    customConfig: { runnerToken, auth: { password: '', passwordHash: '' } },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Verified merge: verify runs BEFORE cleanup, and throwing cleanup is non-fatal (item still auto-closes!)
    const dispatch1 = await fetch(`${baseUrl}/api/items/${itemPass.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'merge',
        message: 'Merge verified branch',
        branch: 'feat/verified-merge',
      }),
    });
    assert.equal(dispatch1.status, 201);

    const callOrder = [];
    const pruneCalls = [];
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'hygiene-runner-1',
        projectPaths: { 'demo-app': repoDir },
        runner: { maxConcurrency: 1, transport: 'stream-json', logRetentionDays: 9, logMaxFiles: 42 },
      },
      once: true,
      transport: 'stream-json',
      logsDir,
      pruneLogsFn: (opts) => {
        pruneCalls.push(opts);
        return { ok: true, deleted: [], freedBytes: 0 };
      },
      verifyMergeFn: async ({ sourceBranch, targetBranch }) => {
        callOrder.push(`verify:${sourceBranch}->${targetBranch}`);
        return { verified: true, mergeCommitSha: 'abc1234', summary: 'Merged cleanly' };
      },
      cleanupMergedBranchFn: async ({ sourceBranch, targetBranch }) => {
        callOrder.push(`cleanup:${sourceBranch}->${targetBranch}`);
        throw new Error('simulated non-fatal cleanup error');
      },
      spawnFn: async () => ({
        ok: true,
        code: 0,
        finalText: 'Merged feat/verified-merge into v2.',
        durationMs: 10,
      }),
      logger: { log() {}, error() {} },
    });

    assert.equal(pruneCalls.length, 1);
    assert.equal(pruneCalls[0].maxAgeDays, 9);
    assert.equal(pruneCalls[0].maxFiles, 42);
    assert.equal(pruneCalls[0].apply, true);
    assert.deepEqual(callOrder, [
      'verify:feat/verified-merge->v2',
      'cleanup:feat/verified-merge->v2',
    ]);
    const updatedPass = await store.getItem(itemPass.id);
    assert.equal(updatedPass.status, 'done');

    // 2. Unverified merge: cleanupMergedBranchFn MUST NOT be called
    const dispatch2 = await fetch(`${baseUrl}/api/items/${itemFail.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'merge',
        message: 'Merge unverified branch',
        branch: 'feat/unverified-merge',
      }),
    });
    assert.equal(dispatch2.status, 201);

    let cleanupCalledOnFail = false;
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'hygiene-runner-1',
        projectPaths: { 'demo-app': repoDir },
        runner: { maxConcurrency: 1, transport: 'stream-json' },
      },
      once: true,
      transport: 'stream-json',
      logsDir,
      pruneLogsFn: () => ({ ok: true, deleted: [], freedBytes: 0 }),
      verifyMergeFn: async () => ({
        verified: false,
        failures: ['Working tree not clean'],
      }),
      cleanupMergedBranchFn: async () => {
        cleanupCalledOnFail = true;
        return { ok: true, deleted: true };
      },
      spawnFn: async () => ({
        ok: true,
        code: 0,
        finalText: 'Attempted merge.',
        durationMs: 10,
      }),
      logger: { log() {}, error() {} },
    });

    assert.equal(cleanupCalledOnFail, false);
    const updatedFail = await store.getItem(itemFail.id);
    assert.notEqual(updatedFail.status, 'done');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('doctor.js reports stale merged branches, log hygiene, and untracked legacy data/ strictly read-only', async () => {
  const { root, repoDir } = initTempGitFixture();
  const logsDir = path.join(root, '.handoff-logs');
  const toolRoot = path.join(root, 'tool-root');
  const legacyData = path.join(toolRoot, 'data');
  const legacyFile = path.join(legacyData, 'legacy-item.md');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(legacyData, { recursive: true });
  fs.writeFileSync(legacyFile, '# legacy\n');

  // Make toolRoot a git repo with untracked data/
  git(toolRoot, ['init', '-b', 'v2']);

  // Create one stale log older than 14 days
  const nowMs = Date.parse('2026-06-01T00:00:00Z');
  const oldLog = path.join(logsDir, 'old-session.log');
  fs.writeFileSync(oldLog, 'stale log content');
  const oldDate = new Date(nowMs - 30 * 24 * 60 * 60 * 1000);
  fs.utimesSync(oldLog, oldDate, oldDate);

  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo', slug: 'demo', default_branch: 'v2' });
  const runnerToken = 'doc-hygiene-token';
  const server = createAppServer({
    store,
    customConfig: { runnerToken, auth: { password: '', passwordHash: '' } },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const legacyCheck = await inspectLegacyDataDir({ rootDir: toolRoot });
    assert.equal(legacyCheck.exists, true);
    assert.equal(legacyCheck.untracked, true);
    assert.equal(legacyCheck.entryCount, 1);

    const cfgPath = path.join(root, '.handoff-config.json');
    fs.writeFileSync(cfgPath, '{}', { mode: 0o600 });

    const report = await runDoctor({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        projectPaths: { demo: repoDir },
        runner: { harness: 'agy', harnesses: {}, logRetentionDays: 14, logMaxFiles: 200 },
      },
      configPath: cfgPath,
      nodeVersion: '22.14.0',
      homeDir: root,
      skipSsh: true,
      logsDir,
      toolRoot,
      nowFn: () => nowMs,
      registry: {
        detectAll: async () => ({
          defaultHarness: 'agy',
          harnesses: [{ id: 'agy', name: 'AGY', installed: true, authenticated: true, models: [] }],
        }),
      },
    });

    assert.equal(report.ok, true);
    const hygieneCheck = report.checks.find((c) => c.id === 'hygiene');
    assert.ok(hygieneCheck);
    assert.equal(hygieneCheck.status, 'warn');
    assert.match(hygieneCheck.detail, /stale merged branch/i);
    assert.match(hygieneCheck.detail, /untracked data\//i);
    assert.equal(report.hygiene.totalStaleMergedBranches, 2); // feat/merged-one + feat/active-session (no active session list in offline doctor)
    assert.equal(report.hygiene.logs.prunableCount, 1);
    assert.equal(report.hygiene.legacyDataDir.exists, true);
    assert.equal(report.hygiene.legacyDataDir.untracked, true);

    // Strictly read-only: legacy data/ and stale logs are NEVER deleted by doctor
    assert.equal(fs.existsSync(legacyFile), true);
    assert.equal(fs.existsSync(oldLog), true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI handoff prune-branches defaults to dry-run and prunes merged branches with --apply', () => {
  const { root, repoDir } = initTempGitFixture();
  const cliPath = path.resolve(process.cwd(), 'bin/handoff.js');
  const tmpCfg = path.join(root, '.handoff-config.json');
  fs.writeFileSync(tmpCfg, JSON.stringify({ serverUrl: 'http://127.0.0.1:1', projectPaths: {} }));

  try {
    const dryOut = execFileSync(
      process.execPath,
      [cliPath, 'prune-branches', '--path', repoDir, '--target', 'v2', '--json'],
      {
        encoding: 'utf8',
        env: { ...process.env, HANDOFF_CONFIG_PATH: tmpCfg },
      }
    );
    const dryParsed = JSON.parse(dryOut);
    assert.equal(dryParsed.ok, true);
    assert.equal(dryParsed.dryRun, true);
    assert.ok(dryParsed.prunable.some((b) => b.name === 'feat/merged-one'));
    assert.ok(git(repoDir, ['branch', '--list', 'feat/merged-one']).includes('feat/merged-one'));

    const applyOut = execFileSync(
      process.execPath,
      [cliPath, 'prune-branches', '--path', repoDir, '--target', 'v2', '--apply', '--json'],
      {
        encoding: 'utf8',
        env: { ...process.env, HANDOFF_CONFIG_PATH: tmpCfg },
      }
    );
    const applyParsed = JSON.parse(applyOut);
    assert.equal(applyParsed.ok, true);
    assert.equal(applyParsed.dryRun, false);
    assert.ok(applyParsed.deleted.includes('feat/merged-one'));
    assert.equal(git(repoDir, ['branch', '--list', 'feat/merged-one']), '');
    assert.ok(git(repoDir, ['branch', '--list', 'feat/unmerged-wip']).includes('feat/unmerged-wip'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pruneMergedBranches with --apply --remote refuses deleting an ahead/diverged remote branch', async () => {
  const { root, bareDir, repoDir } = initTempGitFixture();
  const secondClone = path.join(root, 'second-clone');
  try {
    // Push a brand-new unmerged commit onto origin/feat/merged-one from another clone
    // while local repoDir still has the stale already-merged local ref.
    git(root, ['clone', bareDir, secondClone]);
    git(secondClone, ['config', 'user.name', 'Colleague']);
    git(secondClone, ['config', 'user.email', 'colleague@handoff.local']);
    git(secondClone, ['checkout', 'feat/merged-one']);
    fs.writeFileSync(path.join(secondClone, 'unmerged-remote.txt'), 'new remote work\n');
    git(secondClone, ['add', 'unmerged-remote.txt']);
    git(secondClone, ['commit', '-m', 'feat: newer unmerged remote commit']);
    git(secondClone, ['push', 'origin', 'feat/merged-one']);

    const remoteShaBefore = git(repoDir, ['ls-remote', '--heads', 'origin', 'refs/heads/feat/merged-one'])
      .split(/\s+/)[0];
    assert.ok(remoteShaBefore);

    const res = await pruneMergedBranches({
      cwd: repoDir,
      targetBranch: 'v2',
      apply: true,
      remote: true,
      activeBranches: ['feat/active-session'],
    });

    assert.equal(res.ok, true);
    assert.deepEqual(res.deleted, ['feat/merged-one']);
    assert.deepEqual(res.remoteDeleted, []);
    assert.equal(res.failed.length, 1);
    assert.equal(res.failed[0].name, 'feat/merged-one');
    assert.equal(res.failed[0].scope, 'remote');
    assert.match(res.failed[0].reason, /Refused remote delete/i);

    // Remote branch with newer unmerged commit MUST remain intact on origin!
    const remoteHeadsAfter = git(repoDir, ['ls-remote', '--heads', 'origin', 'refs/heads/feat/merged-one']);
    assert.ok(
      remoteHeadsAfter.startsWith(remoteShaBefore),
      `Expected origin/feat/merged-one (${remoteShaBefore}) to remain intact, got: ${remoteHeadsAfter}`
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

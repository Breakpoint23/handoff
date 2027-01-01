import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  resolveBranchWorktreePath,
  resolveDetachedPlanWorktreePath,
  applyWorktreeInclude,
  linkNodeModulesIfLockfileMatches,
  prepareTicketWorktree,
  removeDetachedWorktree,
  releaseBranchWorktreeForMerge,
  pruneOrphanedWorktrees,
} from '../src/core/worktree-manager.js';
import { cleanupMergedSourceBranch } from '../src/core/git-hygiene.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createTempGitRepo(baseDir, name = 'handoff', defaultBranch = 'v2') {
  const repoDir = path.join(baseDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init', '-b', defaultBranch]);
  git(repoDir, ['config', 'user.email', 'test@handoff.local']);
  git(repoDir, ['config', 'user.name', 'Handoff Test']);
  fs.writeFileSync(path.join(repoDir, '.gitignore'), 'node_modules\n.env\n.env.*\nconfig/*.local\nsecrets/\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Test Repo\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, 'package-lock.json'),
    JSON.stringify({ name: 'test-repo', lockfileVersion: 3 }, null, 2) + '\n',
    'utf8'
  );
  git(repoDir, ['add', '.']);
  git(repoDir, ['commit', '-m', 'chore: initial commit']);
  return repoDir;
}

test('FEAT-091: resolveBranchWorktreePath and resolveDetachedPlanWorktreePath enforce strict outside-repo confinement and collision-free hashing', () => {
  const base = makeTempDir('handoff-wt-paths-');
  try {
    const projectsDir = path.join(base, 'projects');
    const mainRepoCwd = path.join(projectsDir, 'handoff');
    fs.mkdirSync(mainRepoCwd, { recursive: true });

    const p1 = resolveBranchWorktreePath({
      projectsDir,
      mainRepoCwd,
      projectSlug: 'handoff',
      branch: 'feat/a-b',
    });
    const p2 = resolveBranchWorktreePath({
      projectsDir,
      mainRepoCwd,
      projectSlug: 'handoff',
      branch: 'feat/a/b',
    });
    assert.notEqual(p1, p2, 'Distinct branch names that sanitize similarly must hash to distinct paths');
    assert.ok(p1.startsWith(path.join(fs.realpathSync(projectsDir), '.handoff-worktrees', 'handoff', 'branch-feat-a-b-')));
    assert.equal(p1.startsWith(fs.realpathSync(mainRepoCwd) + path.sep), false);

    const planPath = resolveDetachedPlanWorktreePath({
      projectsDir,
      mainRepoCwd,
      projectSlug: 'handoff',
      itemId: 'FEAT-091',
      sessionId: 'f33c8270-2d9e-4b3a-b886-7ae5c47f08f5',
    });
    assert.equal(
      path.basename(planPath),
      'plan-feat-091-f33c82702d9e'
    );

    // Reject worktreeRoot inside mainRepoCwd
    assert.throws(
      () =>
        resolveBranchWorktreePath({
          worktreeRoot: path.join(mainRepoCwd, '.worktrees'),
          mainRepoCwd,
          projectSlug: 'handoff',
          branch: 'feat/bad',
        }),
      (err) => err.code === 'WORKTREE_INVALID_ROOT'
    );

    // Reject traversal projectSlug
    assert.throws(
      () =>
        resolveBranchWorktreePath({
          projectsDir,
          projectSlug: '../escape',
          branch: 'feat/bad',
        }),
      (err) => err.code === 'WORKTREE_INVALID_PROJECT_SLUG'
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('FEAT-091: parallel branch worktrees, stacked ticket reuse, concurrent detached plan snapshots, and main-repo collision refusal', async () => {
  const base = makeTempDir('handoff-wt-core-');
  try {
    const projectsDir = path.join(base, 'projects');
    const worktreeRoot = path.join(projectsDir, '.handoff-worktrees');
    const mainRepo = createTempGitRepo(projectsDir, 'handoff', 'v2');

    // 1. Parallel worktrees on two distinct branches
    const wtAlpha = await prepareTicketWorktree({
      mainRepoCwd: mainRepo,
      worktreeRoot,
      projectSlug: 'handoff',
      itemId: 'FEAT-100',
      branch: 'feat/alpha',
      baseBranch: 'v2',
    });
    const wtBeta = await prepareTicketWorktree({
      mainRepoCwd: mainRepo,
      worktreeRoot,
      projectSlug: 'handoff',
      itemId: 'FEAT-101',
      branch: 'feat/beta',
      baseBranch: 'v2',
    });

    assert.equal(wtAlpha.reused, false);
    assert.equal(wtBeta.reused, false);
    assert.notEqual(wtAlpha.worktreePath, wtBeta.worktreePath);
    assert.equal(git(wtAlpha.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']), 'feat/alpha');
    assert.equal(git(wtBeta.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']), 'feat/beta');

    // Commit in FEAT-100 on feat/alpha
    fs.writeFileSync(path.join(wtAlpha.worktreePath, 'alpha.txt'), 'from FEAT-100\n', 'utf8');
    git(wtAlpha.worktreePath, ['add', 'alpha.txt']);
    git(wtAlpha.worktreePath, ['commit', '-m', 'feat: alpha step 1']);

    // 2. Stacked sequential ticket reuse (FEAT-100 -> FEAT-102 on the same branch)
    const wtAlphaStacked = await prepareTicketWorktree({
      mainRepoCwd: mainRepo,
      worktreeRoot,
      projectSlug: 'handoff',
      itemId: 'FEAT-102',
      branch: 'feat/alpha',
      baseBranch: 'v2',
    });
    assert.equal(wtAlphaStacked.reused, true);
    assert.equal(wtAlphaStacked.worktreePath, wtAlpha.worktreePath);
    assert.equal(fs.readFileSync(path.join(wtAlphaStacked.worktreePath, 'alpha.txt'), 'utf8'), 'from FEAT-100\n');

    // 3. Concurrent detached read-only plan snapshot on the EXACT SAME active branch + finally teardown
    const planSnap = await prepareTicketWorktree({
      mainRepoCwd: mainRepo,
      worktreeRoot,
      projectSlug: 'handoff',
      itemId: 'FEAT-102',
      sessionId: 'a1b2c3d4-e5f6-4789-abcd-000011112222',
      branch: 'feat/alpha',
      baseBranch: 'v2',
      detached: true,
    });
    try {
      assert.equal(planSnap.detached, true);
      assert.equal(planSnap.bootstrap.skipped, true);
      assert.notEqual(planSnap.worktreePath, wtAlpha.worktreePath);
      assert.equal(git(planSnap.worktreePath, ['rev-parse', '--abbrev-ref', 'HEAD']), 'HEAD');
      assert.equal(fs.readFileSync(path.join(planSnap.worktreePath, 'alpha.txt'), 'utf8'), 'from FEAT-100\n');

      // removeDetachedWorktree must refuse mainRepoCwd and non-detached branch worktrees
      await assert.rejects(
        () => removeDetachedWorktree({ mainRepoCwd: mainRepo, worktreePath: mainRepo, worktreeRoot }),
        (err) => err.code === 'WORKTREE_CANNOT_REMOVE_MAIN'
      );
      await assert.rejects(
        () => removeDetachedWorktree({ mainRepoCwd: mainRepo, worktreePath: wtAlpha.worktreePath, worktreeRoot }),
        (err) => err.code === 'WORKTREE_NOT_DETACHED'
      );
    } finally {
      const removed = await removeDetachedWorktree({
        mainRepoCwd: mainRepo,
        worktreePath: planSnap.worktreePath,
        worktreeRoot,
      });
      assert.equal(removed.removed, true);
    }
    assert.equal(fs.existsSync(planSnap.worktreePath), false);

    // 4. Strict refusal when target branch is checked out in mainRepoCwd (never --force, never fallback)
    await assert.rejects(
      () =>
        prepareTicketWorktree({
          mainRepoCwd: mainRepo,
          worktreeRoot,
          projectSlug: 'handoff',
          itemId: 'FEAT-103',
          branch: 'v2',
          baseBranch: 'v2',
        }),
      (err) => err.code === 'WORKTREE_BRANCH_IN_MAIN_REPO'
    );

    // 5. Strict refusal when branch is checked out outside worktreeRoot
    const externalWt = path.join(base, 'external-wt');
    git(mainRepo, ['worktree', 'add', '-b', 'feat/external', externalWt, 'v2']);
    await assert.rejects(
      () =>
        prepareTicketWorktree({
          mainRepoCwd: mainRepo,
          worktreeRoot,
          projectSlug: 'handoff',
          itemId: 'FEAT-104',
          branch: 'feat/external',
          baseBranch: 'v2',
        }),
      (err) => err.code === 'WORKTREE_BRANCH_OUTSIDE_ROOT'
    );
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('FEAT-091: .worktreeinclude safe bootstrap rejects traversal/symlinks/tracked clobber, enforces caps, and fails closed in hardened profile', async () => {
  const base = makeTempDir('handoff-wt-include-');
  try {
    const projectsDir = path.join(base, 'projects');
    const worktreeRoot = path.join(projectsDir, '.handoff-worktrees');
    const mainRepo = createTempGitRepo(projectsDir, 'handoff', 'v2');
    const outsideSecret = path.join(base, 'outside-secret.txt');
    fs.writeFileSync(outsideSecret, 'TOP_SECRET=1\n', 'utf8');

    // Create valid ignored files and malicious symlink/traversal entries
    fs.writeFileSync(path.join(mainRepo, '.env'), 'PORT=4173\n', 'utf8');
    fs.mkdirSync(path.join(mainRepo, 'config'), { recursive: true });
    fs.writeFileSync(path.join(mainRepo, 'config', 'dev.local'), 'DEBUG=1\n', 'utf8');
    fs.symlinkSync(outsideSecret, path.join(mainRepo, '.env.escape'));
    fs.writeFileSync(
      path.join(mainRepo, '.worktreeinclude'),
      [
        '# Valid patterns',
        '.env',
        '.env.*',
        'config/*.local',
        'README.md',
        '# Malicious patterns',
        '../outside-secret.txt',
        '/etc/passwd',
        '~/id_rsa',
        '!.env',
        ':(top).env',
      ].join('\n') + '\n',
      'utf8'
    );

    const wt = await prepareTicketWorktree({
      mainRepoCwd: mainRepo,
      worktreeRoot,
      projectSlug: 'handoff',
      itemId: 'FEAT-200',
      branch: 'feat/include-test',
      baseBranch: 'v2',
      bootstrap: false,
    });

    // 1. Hardened profile fails closed by default
    const hardenedSkip = await applyWorktreeInclude({
      mainRepoCwd: mainRepo,
      worktreePath: wt.worktreePath,
      env: { HANDOFF_PROFILE: 'hardened' },
    });
    assert.equal(hardenedSkip.skipped, true);
    assert.equal(hardenedSkip.reason, 'hardened_profile_disabled');
    assert.equal(fs.existsSync(path.join(wt.worktreePath, '.env')), false);

    // 2. Standard profile copies only valid gitignored regular files; rejects bad patterns and escaping symlink
    const res = await applyWorktreeInclude({
      mainRepoCwd: mainRepo,
      worktreePath: wt.worktreePath,
      env: { HANDOFF_PROFILE: 'standard' },
    });
    assert.equal(res.applied, true);
    assert.deepEqual(res.copied, ['.env', 'config/dev.local']);
    assert.equal(fs.readFileSync(path.join(wt.worktreePath, '.env'), 'utf8'), 'PORT=4173\n');
    assert.equal(fs.readFileSync(path.join(wt.worktreePath, 'config', 'dev.local'), 'utf8'), 'DEBUG=1\n');
    assert.equal(fs.existsSync(path.join(wt.worktreePath, '.env.escape')), false);
    assert.equal(fs.readFileSync(path.join(wt.worktreePath, 'README.md'), 'utf8'), '# Test Repo\n');
    assert.ok(res.rejected.some((r) => r.entry === '../outside-secret.txt' && r.reason === 'invalid_pattern_traversal'));
    assert.ok(res.rejected.some((r) => r.entry === '/etc/passwd' && r.reason === 'invalid_pattern_absolute'));
    assert.ok(res.rejected.some((r) => r.entry === '~/id_rsa' && r.reason === 'invalid_pattern_home'));
    assert.ok(res.rejected.some((r) => r.entry === '!.env' && r.reason === 'invalid_pattern_negation'));
    assert.ok(res.rejected.some((r) => r.entry === ':(top).env' && r.reason === 'invalid_pattern_pathspec_magic'));
    assert.ok(res.rejected.some((r) => r.entry === '.env.escape' && /symlink/i.test(r.reason)));

    // 3. Re-running never clobbers existing files (COPYFILE_EXCL) and caps work
    const wtCaps = await prepareTicketWorktree({
      mainRepoCwd: mainRepo,
      worktreeRoot,
      projectSlug: 'handoff',
      itemId: 'FEAT-201',
      branch: 'feat/include-caps',
      baseBranch: 'v2',
      bootstrap: false,
    });
    const capRes = await applyWorktreeInclude({
      mainRepoCwd: mainRepo,
      worktreePath: wtCaps.worktreePath,
      env: { HANDOFF_PROFILE: 'hardened' },
      allowWorktreeInclude: true,
      maxFiles: 1,
    });
    assert.equal(capRes.copied.length, 1);
    assert.ok(capRes.rejected.some((r) => r.reason === 'max_files_exceeded'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('FEAT-091: linkNodeModulesIfLockfileMatches enforces gitignore + HEAD lockfile blob OID match', async () => {
  const base = makeTempDir('handoff-wt-nm-');
  try {
    const projectsDir = path.join(base, 'projects');
    const worktreeRoot = path.join(projectsDir, '.handoff-worktrees');
    const mainRepo = createTempGitRepo(projectsDir, 'handoff', 'v2');
    fs.mkdirSync(path.join(mainRepo, 'node_modules', 'demo-pkg'), { recursive: true });
    fs.writeFileSync(path.join(mainRepo, 'node_modules', 'demo-pkg', 'index.js'), 'export const x = 1;\n', 'utf8');

    // 1. Matching lockfile + gitignored node_modules -> symlinks cleanly
    const wtMatch = await prepareTicketWorktree({
      mainRepoCwd: mainRepo,
      worktreeRoot,
      projectSlug: 'handoff',
      itemId: 'FEAT-300',
      branch: 'feat/nm-match',
      baseBranch: 'v2',
    });
    assert.equal(wtMatch.bootstrap.nodeModules.linked, true);
    const nmLink = path.join(wtMatch.worktreePath, 'node_modules');
    assert.equal(fs.lstatSync(nmLink).isSymbolicLink(), true);
    assert.equal(fs.realpathSync(nmLink), fs.realpathSync(path.join(mainRepo, 'node_modules')));
    // Status must stay clean
    assert.equal(git(wtMatch.worktreePath, ['status', '--porcelain']), '');

    // 2. Diverged lockfile in worktree -> refuses symlink
    const wtMismatch = await prepareTicketWorktree({
      mainRepoCwd: mainRepo,
      worktreeRoot,
      projectSlug: 'handoff',
      itemId: 'FEAT-301',
      branch: 'feat/nm-mismatch',
      baseBranch: 'v2',
      bootstrap: false,
    });
    fs.writeFileSync(
      path.join(wtMismatch.worktreePath, 'package-lock.json'),
      JSON.stringify({ name: 'test-repo', lockfileVersion: 3, changed: true }) + '\n',
      'utf8'
    );
    const mismatchRes = await linkNodeModulesIfLockfileMatches({
      mainRepoCwd: mainRepo,
      worktreePath: wtMismatch.worktreePath,
    });
    assert.equal(mismatchRes.linked, false);
    assert.equal(mismatchRes.reason, 'lockfile_mismatch');
    assert.equal(fs.existsSync(path.join(wtMismatch.worktreePath, 'node_modules')), false);

    // 3. Non-ignored (or directory-only trailing-slash) node_modules -> refuses symlink so git status stays clean
    const wtUnignored = await prepareTicketWorktree({
      mainRepoCwd: mainRepo,
      worktreeRoot,
      projectSlug: 'handoff',
      itemId: 'FEAT-302',
      branch: 'feat/nm-unignored',
      baseBranch: 'v2',
      bootstrap: false,
    });
    fs.writeFileSync(path.join(wtUnignored.worktreePath, '.gitignore'), '.env\n', 'utf8');
    const unignoredRes = await linkNodeModulesIfLockfileMatches({
      mainRepoCwd: mainRepo,
      worktreePath: wtUnignored.worktreePath,
    });
    assert.equal(unignoredRes.linked, false);
    assert.equal(unignoredRes.reason, 'node_modules_not_ignored');

    // Trailing-slash `node_modules/` does not ignore symlinks in git, so it is also safely skipped
    fs.writeFileSync(path.join(wtUnignored.worktreePath, '.gitignore'), 'node_modules/\n', 'utf8');
    const trailingSlashRes = await linkNodeModulesIfLockfileMatches({
      mainRepoCwd: mainRepo,
      worktreePath: wtUnignored.worktreePath,
    });
    assert.equal(trailingSlashRes.linked, false);
    assert.equal(trailingSlashRes.reason, 'node_modules_not_ignored');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('FEAT-091: releaseBranchWorktreeForMerge refuses dirty worktrees and cleanly frees branch for checkout + cleanupMergedSourceBranch', async () => {
  const base = makeTempDir('handoff-wt-release-');
  try {
    const projectsDir = path.join(base, 'projects');
    const worktreeRoot = path.join(projectsDir, '.handoff-worktrees');
    const mainRepo = createTempGitRepo(projectsDir, 'handoff', 'v2');
    fs.mkdirSync(path.join(mainRepo, 'node_modules'), { recursive: true });

    const wt = await prepareTicketWorktree({
      mainRepoCwd: mainRepo,
      worktreeRoot,
      projectSlug: 'handoff',
      itemId: 'FEAT-400',
      branch: 'feat/ready-to-merge',
      baseBranch: 'v2',
    });

    // Make worktree dirty -> must refuse with WORKTREE_DIRTY
    fs.writeFileSync(path.join(wt.worktreePath, 'feature.js'), 'export const ok = true;\n', 'utf8');
    await assert.rejects(
      () => releaseBranchWorktreeForMerge({ mainRepoCwd: mainRepo, branch: 'feat/ready-to-merge' }),
      (err) => err.code === 'WORKTREE_DIRTY'
    );
    assert.equal(fs.existsSync(wt.worktreePath), true);

    // Commit change so worktree is clean -> release succeeds while preserving branch ref and commit
    git(wt.worktreePath, ['add', 'feature.js']);
    git(wt.worktreePath, ['commit', '-m', 'feat: add feature']);

    const rel = await releaseBranchWorktreeForMerge({
      mainRepoCwd: mainRepo,
      branch: 'feat/ready-to-merge',
    });
    assert.equal(rel.ok, true);
    assert.equal(rel.released, true);
    assert.equal(fs.existsSync(wt.worktreePath), false);

    // mainRepo can now checkout feat/ready-to-merge, merge into v2, and cleanupMergedSourceBranch deletes branch cleanly
    git(mainRepo, ['checkout', 'feat/ready-to-merge']);
    assert.equal(fs.readFileSync(path.join(mainRepo, 'feature.js'), 'utf8'), 'export const ok = true;\n');
    git(mainRepo, ['checkout', 'v2']);
    git(mainRepo, ['merge', '--no-ff', 'feat/ready-to-merge', '-m', 'Merge feat/ready-to-merge']);

    const cleanup = await cleanupMergedSourceBranch({
      cwd: mainRepo,
      sourceBranch: 'feat/ready-to-merge',
      targetBranch: 'v2',
    });
    assert.equal(cleanup.ok, true);
    assert.equal(cleanup.deleted, true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('FEAT-091: pruneOrphanedWorktrees preserves open stacked branches, active UUID plan sessions, and dirty worktrees while pruning stale plans and closed branches', async () => {
  const base = makeTempDir('handoff-wt-prune-');
  try {
    const projectsDir = path.join(base, 'projects');
    const worktreeRoot = path.join(projectsDir, '.handoff-worktrees');
    const mainRepo = createTempGitRepo(projectsDir, 'handoff', 'v2');

    const activePlanSessionId = 'f33c8270-2d9e-4b3a-b886-7ae5c47f08f5';
    const stalePlanSessionId = 'deadbeef-1111-4222-8333-444455556666';

    const wtOpenStacked = await prepareTicketWorktree({
      mainRepoCwd: mainRepo,
      worktreeRoot,
      projectSlug: 'handoff',
      itemId: 'FEAT-500',
      branch: 'feat/stacked-open',
      baseBranch: 'v2',
    });
    const wtClosedClean = await prepareTicketWorktree({
      mainRepoCwd: mainRepo,
      worktreeRoot,
      projectSlug: 'handoff',
      itemId: 'FEAT-501',
      branch: 'feat/closed-clean',
      baseBranch: 'v2',
    });
    const wtClosedDirty = await prepareTicketWorktree({
      mainRepoCwd: mainRepo,
      worktreeRoot,
      projectSlug: 'handoff',
      itemId: 'FEAT-502',
      branch: 'feat/closed-dirty',
      baseBranch: 'v2',
    });
    fs.writeFileSync(path.join(wtClosedDirty.worktreePath, 'uncommitted.txt'), 'wip\n', 'utf8');

    const wtActivePlan = await prepareTicketWorktree({
      mainRepoCwd: mainRepo,
      worktreeRoot,
      projectSlug: 'handoff',
      itemId: 'FEAT-500',
      sessionId: activePlanSessionId,
      branch: 'feat/stacked-open',
      baseBranch: 'v2',
      detached: true,
    });
    const wtStalePlan = await prepareTicketWorktree({
      mainRepoCwd: mainRepo,
      worktreeRoot,
      projectSlug: 'handoff',
      itemId: 'FEAT-499',
      sessionId: stalePlanSessionId,
      baseBranch: 'v2',
      detached: true,
    });

    // 1. Dry-run reports candidates without removing anything
    const dryRes = await pruneOrphanedWorktrees({
      mainRepoCwd: mainRepo,
      worktreeRoot,
      projectSlug: 'handoff',
      targetBranch: 'v2',
      activeSessionIds: [activePlanSessionId],
      activeBranches: [],
      openItemBranches: ['feat/stacked-open'],
      dryRun: true,
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.removed.length, 0);
    assert.equal(dryRes.wouldRemove.length, 2);
    assert.equal(dryRes.skippedDirty.length, 1);
    assert.equal(fs.existsSync(wtClosedClean.worktreePath), true);
    assert.equal(fs.existsSync(wtStalePlan.worktreePath), true);

    // 2. Apply removes stale plan + clean closed branch while preserving open stacked, active plan, and dirty
    const applyRes = await pruneOrphanedWorktrees({
      mainRepoCwd: mainRepo,
      worktreeRoot,
      projectSlug: 'handoff',
      targetBranch: 'v2',
      activeSessionIds: [activePlanSessionId],
      activeBranches: [],
      openItemBranches: ['feat/stacked-open'],
      dryRun: false,
    });
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.prunedMetadata, true);
    assert.equal(applyRes.removed.length, 2);
    assert.equal(applyRes.skippedDirty.length, 1);
    assert.equal(applyRes.skippedDirty[0].branch, 'feat/closed-dirty');

    assert.equal(fs.existsSync(wtClosedClean.worktreePath), false);
    assert.equal(fs.existsSync(wtStalePlan.worktreePath), false);
    assert.equal(fs.existsSync(wtOpenStacked.worktreePath), true);
    assert.equal(fs.existsSync(wtActivePlan.worktreePath), true);
    assert.equal(fs.existsSync(wtClosedDirty.worktreePath), true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

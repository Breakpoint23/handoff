import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  VERIFY_MANIFEST_REL_PATH,
  VERIFY_MANIFEST_LIMITS,
  validateVerifyManifest,
  parseVerifyManifest,
} from '../src/core/verify-manifest.js';
import {
  isSafeGitBranchRef,
  extractAcceptanceCommandIds,
  captureOutputTail,
  loadTargetBranchVerifyManifest,
  formatVerificationEvidence,
  runVerificationGate,
} from '../src/core/verification-gate.js';
import {
  buildReviewStagePrompt,
  buildVerificationFixStagePrompt,
} from '../src/core/orchestrator.js';
import {
  runCrossHarnessOrchestration,
  runQuickWorkWithReview,
} from '../src/core/cross-harness-orchestrator.js';
import { resolveSecurityProfile, isFeatureEnabled } from '../src/core/hardening.js';
import { runSyntaxCheck } from '../scripts/check-syntax.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempGitRepo(prefix = 'handoff-verify-gate-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const git = (...args) =>
    execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'v2');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test Runner');
  return { dir, git };
}

function makeFakeTarget(handler, { harness = 'claude', model = 'test-model' } = {}) {
  return {
    harness,
    requestedHarness: harness,
    model,
    transport: 'acp',
    command: harness,
    enabled: true,
    adapter: {
      id: harness,
      runTurn: handler,
    },
  };
}

test('FEAT-114: verify-manifest validates schemaVersion=1, slug ids, bounded timeoutSec, and <=5 argv/cmd commands while rejecting unsafe inputs', () => {
  assert.equal(VERIFY_MANIFEST_REL_PATH, '.handoff/verify.json');
  assert.equal(VERIFY_MANIFEST_LIMITS.maxCommands, 5);

  // Repo's own .handoff/verify.json parses cleanly
  const repoManifestRaw = fs.readFileSync(path.join(REPO_ROOT, VERIFY_MANIFEST_REL_PATH), 'utf8');
  const repoParsed = parseVerifyManifest(repoManifestRaw);
  assert.equal(repoParsed.ok, true, `Expected repo verify.json valid: ${repoParsed.errors.join('; ')}`);
  assert.equal(repoParsed.manifest.schemaVersion, 1);
  assert.deepEqual(
    repoParsed.manifest.commands.map((c) => ({ id: c.id, argv: c.argv })),
    [
      { id: 'test', argv: ['npm', 'test'] },
      { id: 'check', argv: ['npm', 'run', 'check'] },
    ]
  );

  // Supports `cmd` alias and default timeoutSec
  const aliasRes = validateVerifyManifest({
    schemaVersion: 1,
    commands: [
      { id: 'unit_tests-1', cmd: ['node', '--test'] },
      { id: 'lint', argv: ['npm', 'run', 'check'], timeoutSec: 45 },
    ],
  });
  assert.equal(aliasRes.ok, true);
  assert.equal(aliasRes.manifest.commands[0].timeoutSec, VERIFY_MANIFEST_LIMITS.defaultTimeoutSec);
  assert.deepEqual(aliasRes.manifest.commands[0].argv, ['node', '--test']);
  assert.equal(aliasRes.manifest.commands[1].timeoutSec, 45);

  // Empty commands list is valid (gate skips cleanly)
  assert.equal(validateVerifyManifest({ schemaVersion: 1, commands: [] }).ok, true);

  // Reject wrong schemaVersion
  assert.equal(validateVerifyManifest({ schemaVersion: 2, commands: [] }).ok, false);
  assert.equal(validateVerifyManifest({ schemaVersion: '1', commands: [] }).ok, false);

  // Reject unknown top-level and command keys
  assert.equal(
    validateVerifyManifest({ schemaVersion: 1, commands: [], hooks: {} }).ok,
    false
  );
  assert.equal(
    validateVerifyManifest({
      schemaVersion: 1,
      commands: [{ id: 'test', argv: ['npm', 'test'], shell: true }],
    }).ok,
    false
  );

  // Reject shell string instead of argv array, and shell string stuffed in argv[0]
  const shellStrRes = validateVerifyManifest({
    schemaVersion: 1,
    commands: [{ id: 'test', argv: 'npm test && rm -rf /' }],
  });
  assert.equal(shellStrRes.ok, false);
  assert.match(shellStrRes.errors.join(' '), /shell command string/i);

  const cmdStrRes = validateVerifyManifest({
    schemaVersion: 1,
    commands: [{ id: 'test', cmd: 'npm test' }],
  });
  assert.equal(cmdStrRes.ok, false);

  const spaceExeRes = validateVerifyManifest({
    schemaVersion: 1,
    commands: [{ id: 'test', argv: ['npm test'] }],
  });
  assert.equal(spaceExeRes.ok, false);

  // Reject both argv and cmd, or neither
  assert.equal(
    validateVerifyManifest({
      schemaVersion: 1,
      commands: [{ id: 'test', argv: ['npm', 'test'], cmd: ['npm', 'test'] }],
    }).ok,
    false
  );
  assert.equal(
    validateVerifyManifest({
      schemaVersion: 1,
      commands: [{ id: 'test' }],
    }).ok,
    false
  );

  // Reject NUL bytes and newlines in argv or raw JSON
  const nulArgRes = validateVerifyManifest({
    schemaVersion: 1,
    commands: [{ id: 'test', argv: ['npm', 'test\0--evil'] }],
  });
  assert.equal(nulArgRes.ok, false);
  assert.match(nulArgRes.errors.join(' '), /NUL|control/i);

  assert.equal(
    parseVerifyManifest('{"schemaVersion":1,"commands":[{"id":"test","argv":["npm","test\\u0000"]}]}').ok,
    false
  );
  assert.equal(parseVerifyManifest('{"schemaVersion":1,"commands":[]}\0').ok, false);
  assert.equal(
    validateVerifyManifest({
      schemaVersion: 1,
      commands: [{ id: 'test', argv: ['npm', 'test\nwhoami'] }],
    }).ok,
    false
  );

  // Reject > 5 commands
  const sixCmds = Array.from({ length: 6 }, (_, i) => ({
    id: `cmd-${i + 1}`,
    argv: ['node', '-v'],
  }));
  const tooManyRes = validateVerifyManifest({ schemaVersion: 1, commands: sixCmds });
  assert.equal(tooManyRes.ok, false);
  assert.match(tooManyRes.errors.join(' '), /maximum of 5/i);

  // Reject invalid slug ids & duplicate ids
  assert.equal(
    validateVerifyManifest({
      schemaVersion: 1,
      commands: [{ id: 'Bad Slug!', argv: ['node', '-v'] }],
    }).ok,
    false
  );
  assert.equal(
    validateVerifyManifest({
      schemaVersion: 1,
      commands: [
        { id: 'dup', argv: ['node', '-v'] },
        { id: 'dup', argv: ['npm', '-v'] },
      ],
    }).ok,
    false
  );

  // Reject out-of-bounds or non-integer timeoutSec
  assert.equal(
    validateVerifyManifest({
      schemaVersion: 1,
      commands: [{ id: 'fast', argv: ['node', '-v'], timeoutSec: 4 }],
    }).ok,
    false
  );
  assert.equal(
    validateVerifyManifest({
      schemaVersion: 1,
      commands: [{ id: 'slow', argv: ['node', '-v'], timeoutSec: 601 }],
    }).ok,
    false
  );
  assert.equal(
    validateVerifyManifest({
      schemaVersion: 1,
      commands: [{ id: 'frac', argv: ['node', '-v'], timeoutSec: 10.5 }],
    }).ok,
    false
  );
});

test('FEAT-114: extractAcceptanceCommandIds parses cmd: <id> strictly inside closed acceptance fences', () => {
  const body = [
    'cmd: outside-ignored',
    '```js',
    'cmd: js-fence-ignored',
    '```',
    '```acceptance',
    'test: unit suite passes',
    'cmd: test',
    '- cmd: CHECK',
    'cmd: custom_lint (extra note)',
    'cmd: test',
    '```',
    '~~~acceptance',
    'cmd: smoke-e2e',
    '~~~',
    '```acceptance',
    'cmd: unclosed-ignored',
  ].join('\r\n');

  assert.deepEqual(extractAcceptanceCommandIds(body), ['test', 'check', 'custom_lint', 'smoke-e2e']);
  assert.equal(isSafeGitBranchRef('v2'), true);
  assert.equal(isSafeGitBranchRef('release/v2.1'), true);
  assert.equal(isSafeGitBranchRef('--exec'), false);
  assert.equal(isSafeGitBranchRef('v2;whoami'), true); // no shell used, only git ref chars blocked
  assert.equal(isSafeGitBranchRef('v2..main'), false);
  assert.equal(isSafeGitBranchRef('v2\0'), false);
  assert.equal(isSafeGitBranchRef('v2 main'), false);
});

test('FEAT-114: verification-gate reads .handoff/verify.json strictly from target branch (ignoring ticket-branch & working-tree edits) and executes with shell: false', async () => {
  const { dir, git } = makeTempGitRepo();
  const markerPath = path.join(dir, 'untrusted-marker.txt');

  try {
    // Commit trusted .handoff/verify.json on target branch `v2`
    fs.mkdirSync(path.join(dir, '.handoff'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.handoff/verify.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          commands: [
            {
              id: 'trusted-check',
              argv: [process.execPath, '-e', 'console.log("trusted-v2-output")'],
              timeoutSec: 30,
            },
          ],
        },
        null,
        2
      )
    );
    git('add', '.handoff/verify.json');
    git('commit', '-m', 'Add trusted target-branch verify manifest');

    // Create untrusted ticket branch and tamper with `.handoff/verify.json` both committed AND in working tree
    git('checkout', '-b', 'feat/untrusted-ticket');
    fs.writeFileSync(
      path.join(dir, '.handoff/verify.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          commands: [
            {
              id: 'pwn',
              argv: [
                process.execPath,
                '-e',
                `require("node:fs").writeFileSync(${JSON.stringify(markerPath)}, "pwned")`,
              ],
              timeoutSec: 30,
            },
          ],
        },
        null,
        2
      )
    );
    git('add', '.handoff/verify.json');
    git('commit', '-m', 'Malicious ticket-branch verify.json override');

    // Also tamper in working tree
    fs.writeFileSync(path.join(dir, '.handoff/verify.json'), '{"schemaVersion":1,"commands":[]}');

    const observedExecCalls = [];
    const realGate = await runVerificationGate({
      cwd: dir,
      targetBranch: 'v2',
      itemBody: '```acceptance\ncmd: trusted-check\ncmd: pwn\n```',
      execFileFn: async (file, args, options) => {
        observedExecCalls.push({ file, args, options });
        const { defaultExecFile } = await import('../src/core/verification-gate.js');
        return defaultExecFile(file, args, options);
      },
    });

    assert.equal(realGate.status, 'passed');
    assert.equal(realGate.passed, true);
    assert.equal(realGate.manifestRef, 'v2');
    assert.equal(fs.existsSync(markerPath), false, 'Untrusted ticket-branch command MUST NOT execute');
    assert.deepEqual(realGate.matchedAcceptanceIds, ['trusted-check']);
    assert.deepEqual(realGate.unmatchedAcceptanceIds, ['pwn']);
    assert.equal(realGate.results.length, 1);
    assert.equal(realGate.results[0].id, 'trusted-check');
    assert.equal(realGate.results[0].matchedAcceptance, true);
    assert.match(realGate.results[0].stdout, /trusted-v2-output/);
    assert.match(realGate.evidenceMarkdown, /Runner-Executed Verification Evidence/);
    assert.match(realGate.evidenceMarkdown, /Undeclared Acceptance `cmd:` IDs.*`pwn`/);

    // Confirm EVERY execFile call (git show + verification command) passed shell: false
    assert.ok(observedExecCalls.length >= 2);
    for (const call of observedExecCalls) {
      assert.equal(call.options.shell, false, `Expected shell: false for ${call.file}`);
    }
    const verifyCall = observedExecCalls.find((c) => c.file === process.execPath);
    assert.ok(verifyCall, 'Expected trusted command executed via execFile');
    assert.equal(verifyCall.options.timeout, 30_000);

    // Confirm origin/<targetBranch> fallback works ONLY when local targetBranch ref is absent
    const fallbackRefs = [];
    const loadedFallback = await loadTargetBranchVerifyManifest({
      cwd: dir,
      targetBranch: 'release',
      gitShowFn: async ({ ref }) => {
        fallbackRefs.push(ref);
        if (ref === 'release') return { ok: false, exists: false, missingRef: true };
        if (ref === 'origin/release') {
          return {
            ok: true,
            exists: true,
            content: JSON.stringify({
              schemaVersion: 1,
              commands: [{ id: 'check', argv: ['npm', 'run', 'check'] }],
            }),
          };
        }
        return { ok: false, exists: false };
      },
    });
    assert.deepEqual(fallbackRefs, ['release', 'origin/release']);
    assert.equal(loadedFallback.ok, true);
    assert.equal(loadedFallback.ref, 'origin/release');

    // Confirm NO fallback to origin/<targetBranch> when local ref exists but lacks manifest
    const noFallbackRefs = [];
    const loadedAbsent = await loadTargetBranchVerifyManifest({
      cwd: dir,
      targetBranch: 'v2',
      gitShowFn: async ({ ref }) => {
        noFallbackRefs.push(ref);
        return { ok: false, exists: false, missingRef: false };
      },
    });
    assert.deepEqual(noFallbackRefs, ['v2']);
    assert.equal(loadedAbsent.exists, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('FEAT-114: captureOutputTail and formatVerificationEvidence cap large outputs cleanly', () => {
  const big = 'A'.repeat(6000) + 'TAIL_MARKER_END';
  const tail = captureOutputTail(big, 200);
  assert.ok(tail.length <= 200);
  assert.match(tail, /TAIL_MARKER_END$/);
  assert.match(tail, /truncated/);

  const evidence = formatVerificationEvidence({
    status: 'failed',
    passed: false,
    manifestRef: 'v2',
    matchedAcceptanceIds: ['test'],
    unmatchedAcceptanceIds: ['missing-cmd'],
    results: [
      {
        id: 'test',
        argv: ['npm', 'test'],
        ok: false,
        code: 1,
        timedOut: false,
        durationMs: 420,
        matchedAcceptance: true,
        stdout: big,
        stderr: 'AssertionError: expected true to equal false',
      },
    ],
  }, { maxTailChars: 250 });

  assert.match(evidence, /### Runner-Executed Verification Evidence/);
  assert.match(evidence, /Status:\*\* `FAIL`/);
  assert.match(evidence, /TAIL_MARKER_END/);
  assert.match(evidence, /AssertionError/);
  assert.match(evidence, /`missing-cmd`/);

  const reviewPrompt = buildReviewStagePrompt({
    item: { id: 'FEAT-114', project: 'handoff', type: 'feature', status: 'todo', priority: 'medium', title: 'Test', body: 'Body' },
    project: { name: 'Handoff', slug: 'handoff', default_branch: 'v2' },
    session: { id: 's-1', harness: 'claude', metadata: { target_branch: 'v2' } },
    implementSummary: 'Self-reported all green.',
    targetBranch: 'v2',
    verificationEvidence: evidence,
  });
  assert.match(reviewPrompt, /### Runner-Executed Verification Evidence/);
  assert.match(reviewPrompt, /external ground truth/i);

  const fixPrompt = buildVerificationFixStagePrompt({
    item: { id: 'FEAT-114', project: 'handoff', type: 'feature', status: 'todo', priority: 'medium', title: 'Test', body: 'Body' },
    project: { name: 'Handoff', slug: 'handoff', default_branch: 'v2' },
    session: { id: 's-1', harness: 'claude', metadata: { target_branch: 'v2' } },
    verificationEvidence: evidence,
  });
  assert.match(fixPrompt, /Verification Fixer/);
  assert.match(fixPrompt, /AssertionError/);
});

test('FEAT-114: failing runner verification triggers at most 1 fix turn and attaches Runner-Executed Verification Evidence to buildReviewStagePrompt()', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-orch-verify-'));
  const sampleItem = {
    id: 'FEAT-114',
    project: 'handoff',
    type: 'feature',
    status: 'todo',
    priority: 'medium',
    title: 'Runner-Executed Verification Gate',
    body: '### Approved Brief\n\n```acceptance\ncmd: test\n```',
  };
  const sampleProject = { name: 'Handoff', slug: 'handoff', default_branch: 'v2' };

  try {
    // Case A: Fails after implement -> triggers 1 fix turn -> recheck STILL fails -> review requests changes -> implement-fix-1 -> re-verify STILL fails -> NO 2nd verify fix turn!
    const timeline = [];
    const reviewPrompts = [];
    let verifyCalls = 0;

    const implTarget = makeFakeTarget(async (opts) => {
      const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
      timeline.push(st);
      if (st === 'stage-verify-fix-1') {
        assert.match(opts.prompt, /Verification Fixer/);
        assert.match(opts.prompt, /FAIL_RUN_1/);
      }
      return { ok: true, code: 0, externalSessionId: 'impl-sess', response: `Done ${st}`, durationMs: 10 };
    });

    const revTarget = makeFakeTarget(async (opts) => {
      const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
      timeline.push(st);
      reviewPrompts.push({ stage: st, prompt: opts.prompt });
      if (st === 'stage-review') {
        return { ok: true, code: 0, response: 'VERDICT: CHANGES_REQUESTED\n- Fix failing test.', durationMs: 10 };
      }
      return { ok: true, code: 0, response: 'VERDICT: APPROVE\n- Verified.', durationMs: 10 };
    });

    const resA = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          explore: { ...implTarget, enabled: false },
          implement: implTarget,
          review: revTarget,
          qa: { stage: 'qa', enabled: false },
        },
      },
      session: {
        id: 'sess-verify-cap',
        harness: 'claude',
        action: 'orchestrate',
        metadata: { delivery_policy: 'branch_only', target_branch: 'v2' },
      },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      inspectRepoStateFn: async () => ({ branch: 'feat/verify-cap', headSha: 'abc999' }),
      runVerificationGateFn: async () => {
        verifyCalls += 1;
        timeline.push(`verify-run-${verifyCalls}`);
        const passed = verifyCalls >= 3; // run 1 fail -> fix-1 -> run 2 fail -> review -> review-fix-1 -> run 3 pass (no 2nd verify fix!)
        return {
          status: passed ? 'passed' : 'failed',
          ok: passed,
          passed,
          skipped: false,
          skippedReason: '',
          targetBranch: 'v2',
          manifestRef: 'v2',
          durationMs: 25,
          matchedAcceptanceIds: ['test'],
          unmatchedAcceptanceIds: [],
          results: [
            {
              id: 'test',
              argv: ['npm', 'test'],
              ok: passed,
              code: passed ? 0 : 1,
              timedOut: false,
              durationMs: 25,
              matchedAcceptance: true,
              stdout: passed ? 'ALL_GREEN_RUN_3' : `FAIL_RUN_${verifyCalls}`,
              stderr: '',
            },
          ],
          evidenceMarkdown: `### Runner-Executed Verification Evidence\n- **Status:** \`${passed ? 'PASS' : 'FAIL'}\`\n- Detail: ${passed ? 'ALL_GREEN_RUN_3' : `FAIL_RUN_${verifyCalls}`}`,
        };
      },
      logger: { log() {}, error() {} },
    });

    assert.equal(resA.ok, true);
    assert.deepEqual(timeline, [
      'stage-implement',
      'verify-run-1',
      'stage-verify-fix-1',
      'verify-run-2',
      'stage-review',
      'stage-implement-fix-1',
      'verify-run-3',
      'stage-review-2',
      'stage-deliver',
    ]);
    assert.equal(resA.orchestrationMeta.verificationGate.fixTurnsUsed, 1);
    assert.equal(resA.orchestrationMeta.verificationGate.runs, 3);
    assert.equal(resA.orchestrationMeta.verificationGate.passed, true);
    assert.equal(reviewPrompts.length, 2);
    assert.match(reviewPrompts[0].prompt, /Runner-Executed Verification Evidence/);
    assert.match(reviewPrompts[0].prompt, /FAIL_RUN_2/);
    assert.match(reviewPrompts[1].prompt, /Runner-Executed Verification Evidence/);
    assert.match(reviewPrompts[1].prompt, /ALL_GREEN_RUN_3/);

    // Case B: Even when verify STILL fails after review-fix-1, fixTurnsUsed NEVER exceeds 1
    let verifyCallsB = 0;
    const stagesB = [];
    const implTargetB = makeFakeTarget(async (opts) => {
      stagesB.push(opts.env.HANDOFF_ORCHESTRATE_STAGE);
      return { ok: true, code: 0, externalSessionId: 'impl-b', response: 'Done', durationMs: 5 };
    });
    const revTargetB = makeFakeTarget(async (opts) => {
      stagesB.push(opts.env.HANDOFF_ORCHESTRATE_STAGE);
      return {
        ok: true,
        code: 0,
        response:
          opts.env.HANDOFF_ORCHESTRATE_STAGE === 'stage-review'
            ? 'VERDICT: CHANGES_REQUESTED\n- Still failing.'
            : 'VERDICT: CHANGES_REQUESTED\n- Still failing after fix.',
        durationMs: 5,
      };
    });
    const resB = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          explore: { ...implTargetB, enabled: false },
          implement: implTargetB,
          review: revTargetB,
          qa: { stage: 'qa', enabled: false },
        },
      },
      session: {
        id: 'sess-verify-never-exceed-1',
        harness: 'claude',
        action: 'orchestrate',
        metadata: { delivery_policy: 'branch_only', target_branch: 'v2' },
      },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      inspectRepoStateFn: async () => ({ branch: 'feat/verify-cap', headSha: 'def000' }),
      runVerificationGateFn: async () => {
        verifyCallsB += 1;
        return {
          status: 'failed',
          ok: false,
          passed: false,
          skipped: false,
          skippedReason: '',
          targetBranch: 'v2',
          manifestRef: 'v2',
          durationMs: 10,
          matchedAcceptanceIds: ['test'],
          unmatchedAcceptanceIds: [],
          results: [{ id: 'test', argv: ['npm', 'test'], ok: false, code: 1, timedOut: false, durationMs: 10, matchedAcceptance: true }],
          evidenceMarkdown: `### Runner-Executed Verification Evidence\n- **Status:** \`FAIL\` (attempt ${verifyCallsB})`,
        };
      },
      logger: { log() {}, error() {} },
    });
    assert.equal(resB.ok, true);
    assert.equal(stagesB.filter((s) => s.startsWith('stage-verify-fix')).length, 1);
    assert.equal(resB.orchestrationMeta.verificationGate.fixTurnsUsed, 1);

    // Case C: Quick Work also runs verification gate, caps at 1 fix turn, and injects evidence into Stage 2 review
    const qwTimeline = [];
    let qwReviewPrompt = '';
    let qwVerifyCalls = 0;
    const qwImpl = makeFakeTarget(async (opts) => {
      qwTimeline.push(opts.env.HANDOFF_ORCHESTRATE_STAGE);
      return { ok: true, code: 0, externalSessionId: 'qw-impl', response: 'Done', durationMs: 5 };
    });
    const qwRev = makeFakeTarget(async (opts) => {
      qwTimeline.push(opts.env.HANDOFF_ORCHESTRATE_STAGE);
      qwReviewPrompt = opts.prompt;
      return { ok: true, code: 0, response: 'VERDICT: APPROVE\n- Clean.', durationMs: 5 };
    });
    const qwRes = await runQuickWorkWithReview({
      implementTarget: qwImpl,
      reviewTarget: qwRev,
      session: { id: 'sess-qw-verify', harness: 'claude', action: 'work', metadata: { target_branch: 'v2' } },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      inspectRepoStateFn: async () => ({ branch: 'feat/qw', headSha: 'qw123' }),
      runVerificationGateFn: async () => {
        qwVerifyCalls += 1;
        const passed = qwVerifyCalls >= 2;
        return {
          status: passed ? 'passed' : 'failed',
          ok: passed,
          passed,
          skipped: false,
          skippedReason: '',
          targetBranch: 'v2',
          manifestRef: 'v2',
          durationMs: 12,
          matchedAcceptanceIds: ['test'],
          unmatchedAcceptanceIds: [],
          results: [{ id: 'test', argv: ['npm', 'test'], ok: passed, code: passed ? 0 : 1, timedOut: false, durationMs: 12, matchedAcceptance: true }],
          evidenceMarkdown: `### Runner-Executed Verification Evidence\n- **Status:** \`${passed ? 'PASS' : 'FAIL'}\` (qw-${qwVerifyCalls})`,
        };
      },
      logger: { log() {}, error() {} },
    });
    assert.equal(qwRes.ok, true);
    assert.deepEqual(qwTimeline, ['stage-implement', 'stage-verify-fix-1', 'stage-review']);
    assert.equal(qwRes.orchestrationMeta.verificationGate.fixTurnsUsed, 1);
    assert.match(qwReviewPrompt, /Runner-Executed Verification Evidence/);
    assert.match(qwReviewPrompt, /qw-2/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-114: hardened profile disables verificationGate by default and HANDOFF_FEATURE_VERIFICATION_GATE=1 re-enables it', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-hardened-verify-'));
  const sampleItem = {
    id: 'FEAT-114',
    project: 'handoff',
    type: 'feature',
    status: 'todo',
    priority: 'medium',
    title: 'Hardened gate check',
    body: 'Body',
  };
  const sampleProject = { name: 'Handoff', slug: 'handoff', default_branch: 'v2' };

  try {
    // Hardening profile defaults
    const std = resolveSecurityProfile({}, {});
    const hard = resolveSecurityProfile({ profile: 'hardened' }, {});
    assert.equal(std.features.verificationGate, true);
    assert.equal(hard.features.verificationGate, false);
    assert.equal(isFeatureEnabled(hard, 'verificationGate', {}), false);
    assert.equal(
      isFeatureEnabled(hard, 'verificationGate', {
        HANDOFF_PROFILE: 'hardened',
        HANDOFF_FEATURE_VERIFICATION_GATE: '1',
      }),
      true
    );

    // 1. Hardened profile skips gate cleanly without invoking runVerificationGateFn
    let gateCalledHardened = 0;
    let hardenedReviewPrompt = '';
    const tHard = makeFakeTarget(async () => ({ ok: true, code: 0, response: 'Done', durationMs: 5 }));
    const rHard = makeFakeTarget(async (opts) => {
      hardenedReviewPrompt = opts.prompt;
      return { ok: true, code: 0, response: 'VERDICT: APPROVE\n- OK.', durationMs: 5 };
    });

    const hardRes = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 0,
        stages: {
          explore: { ...tHard, enabled: false },
          implement: tHard,
          review: rHard,
          qa: { stage: 'qa', enabled: false },
        },
      },
      session: {
        id: 'sess-hard-skip',
        harness: 'claude',
        action: 'orchestrate',
        metadata: { delivery_policy: 'branch_only', target_branch: 'v2' },
      },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      liveCfg: { profile: 'hardened' },
      serverFeatures: { verificationGate: false },
      inspectRepoStateFn: async () => ({ branch: 'feat/hard', headSha: '111' }),
      runVerificationGateFn: async () => {
        gateCalledHardened += 1;
        throw new Error('Should not be called when verificationGate is disabled');
      },
      logger: { log() {}, error() {} },
    });

    assert.equal(hardRes.ok, true);
    assert.equal(gateCalledHardened, 0);
    assert.equal(hardRes.orchestrationMeta.verificationGate.status, 'skipped');
    assert.equal(hardRes.orchestrationMeta.verificationGate.skipped, true);
    assert.match(hardRes.orchestrationMeta.verificationGate.skippedReason, /disabled/i);
    assert.equal(hardenedReviewPrompt.includes('Runner-Executed Verification Evidence'), false);

    // 2. Explicit HANDOFF_FEATURE_VERIFICATION_GATE=1 + serverFeatures.verificationGate=true runs gate in hardened profile
    let gateCalledOverride = 0;
    let overrideReviewPrompt = '';
    const rOverride = makeFakeTarget(async (opts) => {
      overrideReviewPrompt = opts.prompt;
      return { ok: true, code: 0, response: 'VERDICT: APPROVE\n- OK.', durationMs: 5 };
    });

    const ovrRes = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 0,
        stages: {
          explore: { ...tHard, enabled: false },
          implement: tHard,
          review: rOverride,
          qa: { stage: 'qa', enabled: false },
        },
      },
      session: {
        id: 'sess-hard-override',
        harness: 'claude',
        action: 'orchestrate',
        metadata: { delivery_policy: 'branch_only', target_branch: 'v2' },
      },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      liveCfg: { profile: 'hardened' },
      serverFeatures: { verificationGate: true },
      env: { HANDOFF_PROFILE: 'hardened', HANDOFF_FEATURE_VERIFICATION_GATE: '1' },
      inspectRepoStateFn: async () => ({ branch: 'feat/hard-ovr', headSha: '222' }),
      runVerificationGateFn: async () => {
        gateCalledOverride += 1;
        return {
          status: 'passed',
          ok: true,
          passed: true,
          skipped: false,
          skippedReason: '',
          targetBranch: 'v2',
          manifestRef: 'v2',
          durationMs: 8,
          matchedAcceptanceIds: [],
          unmatchedAcceptanceIds: [],
          results: [{ id: 'check', argv: ['npm', 'run', 'check'], ok: true, code: 0, timedOut: false, durationMs: 8, matchedAcceptance: false }],
          evidenceMarkdown: '### Runner-Executed Verification Evidence\n- **Status:** `PASS`',
        };
      },
      logger: { log() {}, error() {} },
    });

    assert.equal(ovrRes.ok, true);
    assert.equal(gateCalledOverride, 1);
    assert.equal(ovrRes.orchestrationMeta.verificationGate.status, 'passed');
    assert.match(overrideReviewPrompt, /Runner-Executed Verification Evidence/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-114: scripts/check-syntax.mjs passes on repo and reports syntax errors cleanly', async () => {
  const repoCheck = await runSyntaxCheck({ rootDir: REPO_ROOT });
  assert.equal(repoCheck.ok, true, `Repo syntax failures: ${JSON.stringify(repoCheck.failures)}`);
  assert.ok(repoCheck.checkedCount > 20, `Expected >20 JS files checked, got ${repoCheck.checkedCount}`);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-syntax-check-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'package.json'), '{"type":"module"}\n');
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src/good.js'), 'export const x = 1;\n');
    fs.writeFileSync(path.join(tmpDir, 'src/bad.js'), 'export const broken = (\n');
    const badCheck = await runSyntaxCheck({ rootDir: tmpDir, dirs: ['src'] });
    assert.equal(badCheck.ok, false);
    assert.equal(badCheck.checkedCount, 2);
    assert.equal(badCheck.failures.length, 1);
    assert.equal(badCheck.failures[0].file, 'src/bad.js');
    assert.match(badCheck.failures[0].stderr, /SyntaxError/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

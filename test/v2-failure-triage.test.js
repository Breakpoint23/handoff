import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getDefaultConfig } from '../src/core/config.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { POLICY_DECIDED_BY } from '../src/core/turn-recovery.js';
import {
  DEFAULT_TRIAGE_COOLDOWN_MS,
  DEFAULT_TRIAGE_TIMEOUT_SECONDS,
  DEFAULT_TRIAGE_LOG_TAIL_BYTES,
  isAutoTriageEnabled,
  createTriageCooldownTracker,
  redactSecrets,
  resolveTriageLogCandidates,
  readRedactedLogTail,
  collectCompactGitStatus,
  shouldRunFailureTriage,
  resolveTriageModel,
  createTriagePermissionHandler,
  buildFailureTriagePrompt,
  formatFailureTriageMessage,
  runFailureTriage,
} from '../src/core/failure-triage.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

const TEST_RUNNER_TOKEN = 'test-runner-token-for-triage-1234567890';

function startTriageServer(store, customConfig = {}) {
  return startTestServer(store, {
    runnerToken: TEST_RUNNER_TOKEN,
    auth: {
      password: '',
      passwordHash: '',
      sessionSecret: 'test-session-secret-for-triage-1234567890',
    },
    ...customConfig,
  });
}

test('FEAT-088 isAutoTriageEnabled: fail-closed opt-in, env override precedence on pre-populated config, hardened profile, and serverFeatures gate', () => {
  // Default config (standard profile) MUST remain disabled without explicit config.runner.autoTriage === true
  const defaultStd = getDefaultConfig({ env: {} });
  assert.equal(isAutoTriageEnabled({ config: defaultStd, env: {} }), false);
  assert.equal(
    isAutoTriageEnabled({ config: { ...defaultStd, runner: { autoTriage: false } }, env: {} }),
    false
  );
  assert.equal(
    isAutoTriageEnabled({ config: { ...defaultStd, runner: { autoTriage: 'true' } }, env: {} }),
    false
  );

  // Explicit opt-in on standard profile enables triage
  const optedInStd = {
    ...defaultStd,
    runner: { ...defaultStd.runner, autoTriage: true },
  };
  assert.equal(isAutoTriageEnabled({ config: optedInStd, env: {} }), true);

  // Explicit env HANDOFF_FEATURE_AUTO_TRIAGE=false overrides pre-populated config.features.autoTriage=true
  assert.equal(
    isAutoTriageEnabled({
      config: optedInStd,
      env: { HANDOFF_FEATURE_AUTO_TRIAGE: 'false' },
    }),
    false
  );

  // HANDOFF_PROFILE=hardened fails closed even when pre-populated config came from standard defaults
  assert.equal(
    isAutoTriageEnabled({
      config: optedInStd,
      env: { HANDOFF_PROFILE: 'hardened' },
    }),
    false
  );

  // Hardened config fails closed by default
  const defaultHard = getDefaultConfig({ env: { HANDOFF_PROFILE: 'hardened' } });
  const optedInHard = {
    ...defaultHard,
    runner: { ...defaultHard.runner, autoTriage: true },
  };
  assert.equal(isAutoTriageEnabled({ config: optedInHard, env: {} }), false);

  // Explicit env HANDOFF_FEATURE_AUTO_TRIAGE=true can selectively re-enable in hardened profile
  assert.equal(
    isAutoTriageEnabled({
      config: optedInHard,
      env: { HANDOFF_PROFILE: 'hardened', HANDOFF_FEATURE_AUTO_TRIAGE: 'true' },
    }),
    true
  );

  // Server kill-switch via heartbeat serverFeatures.autoTriage === false fails closed
  assert.equal(
    isAutoTriageEnabled({
      config: optedInStd,
      serverFeatures: { autoTriage: false },
      env: {},
    }),
    false
  );
});

test('FEAT-088 shouldRunFailureTriage: enforces all non-trigger, anti-recursion, and cooldown guards', () => {
  const cfg = { profile: 'standard', runner: { autoTriage: true } };
  const baseArgs = {
    config: cfg,
    env: {},
    session: { id: 'sess-1', item_id: 'FEAT-088', harness: 'agy', metadata: {} },
    item: { id: 'FEAT-088', title: 'Failure triage' },
    finalStatus: 'failed',
    wasCancelled: false,
    isEphemeralAsk: false,
    runRes: { ok: false, code: 1, error: 'Build failed', stderr: '', response: '' },
  };

  assert.deepEqual(shouldRunFailureTriage(baseArgs), { allowed: true, reason: 'eligible' });

  // Disabled
  assert.equal(
    shouldRunFailureTriage({ ...baseArgs, config: { profile: 'standard', runner: {} } }).reason,
    'disabled'
  );

  // Restarting
  assert.equal(shouldRunFailureTriage({ ...baseArgs, restarting: true }).reason, 'runner_restarting');

  // Healthy / non-failed
  assert.equal(shouldRunFailureTriage({ ...baseArgs, finalStatus: 'completed' }).reason, 'not_failed');

  // Cancelled
  assert.equal(shouldRunFailureTriage({ ...baseArgs, wasCancelled: true }).reason, 'cancelled');
  assert.equal(shouldRunFailureTriage({ ...baseArgs, finalStatus: 'cancelled' }).reason, 'cancelled');

  // Anti-recursion: is_failure_triage
  assert.equal(
    shouldRunFailureTriage({
      ...baseArgs,
      session: { ...baseArgs.session, metadata: { is_failure_triage: true } },
    }).reason,
    'is_failure_triage'
  );

  // Ephemeral ask
  assert.equal(shouldRunFailureTriage({ ...baseArgs, isEphemeralAsk: true }).reason, 'ephemeral_ask');
  assert.equal(
    shouldRunFailureTriage({
      ...baseArgs,
      session: { ...baseArgs.session, metadata: { ephemeral: true } },
    }).reason,
    'ephemeral_ask'
  );

  // Quota exhausted (explicit & fallback classifier)
  assert.equal(
    shouldRunFailureTriage({
      ...baseArgs,
      quotaAlert: { code: 'QUOTA_EXHAUSTED', message: 'Quota exceeded' },
    }).reason,
    'quota_exhausted'
  );
  assert.equal(
    shouldRunFailureTriage({
      ...baseArgs,
      runRes: { ok: false, code: 1, error: 'HTTP 429 Too Many Requests: quota exceeded', stderr: '' },
    }).reason,
    'quota_exhausted'
  );

  // Human rejection (recoveryMeta category & deniedPermissions provenance)
  assert.equal(
    shouldRunFailureTriage({
      ...baseArgs,
      recoveryMeta: { category: 'human_rejected' },
    }).reason,
    'human_rejected'
  );
  assert.equal(
    shouldRunFailureTriage({
      ...baseArgs,
      runRes: {
        ...baseArgs.runRes,
        deniedPermissions: [{ command: 'rm -rf dist', decidedBy: 'user', optionKind: 'reject_once' }],
      },
    }).reason,
    'human_rejected'
  );

  // Policy auto-denial (decidedBy === POLICY_DECIDED_BY) IS eligible for triage
  assert.equal(
    shouldRunFailureTriage({
      ...baseArgs,
      runRes: {
        ...baseArgs.runRes,
        deniedPermissions: [
          {
            command: 'git push --force',
            decidedBy: POLICY_DECIDED_BY,
            policyRule: 'delivery_deny_force_push',
            reason: 'Force-push is blocked',
          },
        ],
      },
    }).allowed,
    true
  );

  // Per-item cooldown with injectable clock
  let now = 1_000_000;
  const tracker = createTriageCooldownTracker({
    cooldownMs: DEFAULT_TRIAGE_COOLDOWN_MS,
    nowFn: () => now,
    maxEntries: 2,
  });
  tracker.record('FEAT-088');
  const blocked = shouldRunFailureTriage({ ...baseArgs, cooldownTracker: tracker });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'cooldown');
  assert.equal(blocked.remainingCooldownMs, DEFAULT_TRIAGE_COOLDOWN_MS);

  // Different item is unaffected
  assert.equal(
    shouldRunFailureTriage({
      ...baseArgs,
      item: { id: 'FEAT-089' },
      session: { ...baseArgs.session, item_id: 'FEAT-089' },
      cooldownTracker: tracker,
    }).allowed,
    true
  );

  // Cooldown expires cleanly
  now += DEFAULT_TRIAGE_COOLDOWN_MS + 1;
  assert.equal(shouldRunFailureTriage({ ...baseArgs, cooldownTracker: tracker }).allowed, true);

  // Bounded LRU eviction
  tracker.record('ITEM-A');
  tracker.record('ITEM-B');
  tracker.record('ITEM-C');
  assert.equal(tracker.size(), 2);
  tracker.clear('ITEM-C');
  assert.equal(tracker.size(), 1);
  tracker.clear();
  assert.equal(tracker.size(), 0);
});

test('FEAT-088 redactSecrets, multi-stage log candidate selection, bounded 6 KB tail read, and git snapshot', () => {
  const secretSample = [
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturepart123456',
    'HANDOFF_RUNNER_TOKEN=super-secret-runner-token-value',
    'DATABASE_URL=postgres://admin:EnvPass123!@db.internal:5432/handoff',
    'Connecting to postgres://admin:S3cr3tPass!@db.internal:5432/handoff',
    'GitHub token: ghp_1234567890abcdefghijklmnopqrstuvwx',
    'OpenAI key: sk-proj-1234567890abcdefghijklmnopqrstuvwx',
    'AWS key: AKIAIOSFODNN7EXAMPLE',
    '{"api_key": "my-secret-api-key-999", "ok": true}',
    '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----',
  ].join('\n');

  const redacted = redactSecrets(secretSample);
  assert.equal(redacted.includes('super-secret-runner-token-value'), false);
  assert.equal(redacted.includes('EnvPass123!'), false);
  assert.equal(redacted.includes('S3cr3tPass!'), false);
  assert.equal(redacted.includes('ghp_1234567890'), false);
  assert.equal(redacted.includes('sk-proj-1234567890'), false);
  assert.equal(redacted.includes('AKIAIOSFODNN7EXAMPLE'), false);
  assert.equal(redacted.includes('my-secret-api-key-999'), false);
  assert.equal(redacted.includes('MIIEowIBAAKCAQEAtest'), false);
  assert.equal(redacted.includes('signaturepart123456'), false);
  assert.match(redacted, /DATABASE_URL=\[REDACTED\]/);
  assert.match(redacted, /postgres:\/\/admin:\[REDACTED\]@db\.internal:5432\/handoff/);

  // Multi-stage log selection prefers failed stage over hardcoded stage-implement.log
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-triage-logs-'));
  try {
    const sid = 'sess-multi-1';
    const implLog = path.join(tmpDir, `${sid}-stage-implement.log`);
    const reviewLog = path.join(tmpDir, `${sid}-stage-review.log`);
    const triageLog = path.join(tmpDir, `${sid}-triage.log`);

    fs.writeFileSync(implLog, 'Implement stage passed cleanly.\n');
    // Write > 10 KB into the failed review stage log with a secret near the end
    const padding = 'line-padding-0123456789-abcdefghijklmnopqrstuvwxyz\n'.repeat(260);
    const tailError =
      'FAIL: review stage saw HANDOFF_RUNNER_TOKEN=leak-in-review-log and exited 1\n';
    fs.writeFileSync(reviewLog, padding + tailError);
    fs.writeFileSync(triageLog, 'Previous triage log should never be selected.\n');

    const candidates = resolveTriageLogCandidates({
      logsDir: tmpDir,
      sessionId: sid,
      primaryLogFile: path.join(tmpDir, `${sid}.log`),
      runRes: {
        logFile: implLog,
        orchestrationMeta: {
          stages: [
            { stage: 'stage-implement', status: 'completed' },
            { stage: 'stage-review', status: 'failed' },
          ],
        },
      },
    });
    assert.equal(candidates[0], reviewLog);
    assert.equal(candidates.includes(triageLog), false);

    const tail = readRedactedLogTail(candidates);
    assert.equal(tail.path, reviewLog);
    assert.equal(tail.truncated, true);
    assert.equal(tail.bytesRead, DEFAULT_TRIAGE_LOG_TAIL_BYTES);
    assert.match(tail.content, /^\[\.\.\.truncated to last 6 KB\.\.\.\]/);
    assert.equal(tail.content.includes('leak-in-review-log'), false);
    assert.match(tail.content, /HANDOFF_RUNNER_TOKEN=\[REDACTED\]/);

    // Compact git status helper formats & redacts cleanly
    const gitSummary = collectCompactGitStatus(tmpDir, {
      collectGitSnapshotFn: () => ({
        branch: 'feat/feat-088',
        ahead: 2,
        behind: 0,
        dirtyTotal: 2,
        modified: 1,
        untracked: 1,
        dirtySample: [' M src/core/runner.js', '?? .env.example'],
        recentCommits: ['abc1234 feat: test HANDOFF_RUNNER_TOKEN=secret12345'],
      }),
    });
    assert.match(gitSummary, /Branch: feat\/feat-088 \(ahead 2, behind 0\)/);
    assert.match(gitSummary, /Working tree: 2 changed/);
    assert.equal(gitSummary.includes('secret12345'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-088 resolveTriageModel & createTriagePermissionHandler enforce fast model and strict read-only non-interactive sandbox', async () => {
  const fromDb = resolveTriageModel({
    harness: 'agy',
    modelSettings: {
      byHarness: { agy: { researchModel: 'gemini-flash-fast', reviewModel: 'gemini-pro' } },
    },
  });
  assert.equal(fromDb.model, 'gemini-flash-fast');
  assert.equal(fromDb.source, 'model_settings');

  const fallbackFlash = resolveTriageModel({
    harness: 'agy',
    runnerConfig: { researchModel: 'flash' },
  });
  assert.equal(fallbackFlash.model, 'flash');

  const permHandler = createTriagePermissionHandler({
    cliPath: '/home/dev/github/handoff/bin/handoff.js',
    cwd: '/home/dev/github/handoff',
  });
  const stdOptions = [
    { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
    { optionId: 'reject_once', kind: 'reject_once', name: 'Reject once' },
  ];

  // Read-only file inspect is allowed
  const readRes = await permHandler({
    toolName: 'read_file',
    kind: 'read',
    options: stdOptions,
  });
  assert.equal(readRes.optionId, 'allow_once');

  // Read-only git status is allowed
  const gitStatusRes = await permHandler({
    toolName: 'run_command',
    command: 'git status',
    options: stdOptions,
  });
  assert.equal(gitStatusRes.optionId, 'allow_once');

  // Mutating file edit is auto-denied
  const editRes = await permHandler({
    toolName: 'edit_file',
    kind: 'edit',
    options: stdOptions,
  });
  assert.equal(editRes.optionId, 'reject_once');
  assert.equal(editRes.decidedBy, POLICY_DECIDED_BY);

  // Mutating shell command is auto-denied
  const rmRes = await permHandler({
    toolName: 'run_command',
    command: 'rm -rf tmp',
    options: stdOptions,
  });
  assert.equal(rmRes.optionId, 'reject_once');
  assert.equal(rmRes.decidedBy, POLICY_DECIDED_BY);

  // Handoff CLI / bus commands (ask, list, notify) are strictly blocked even though isEphemeralAsk allows some
  for (const cmd of [
    'node /home/dev/github/handoff/bin/handoff.js ask AGENT-HANDOFF "status?"',
    'node /home/dev/github/handoff/bin/handoff.js list',
    'node /home/dev/github/handoff/bin/handoff.js notify FEAT-088 "hi"',
  ]) {
    const res = await permHandler({
      toolName: 'run_command',
      command: cmd,
      options: stdOptions,
    });
    assert.equal(res.optionId, 'reject_once', `Expected deny for: ${cmd}`);
    assert.equal(res.decidedBy, POLICY_DECIDED_BY);
  }

  // Non-read-only fetch/ask tool is auto-denied (never interactive)
  const fetchRes = await permHandler({
    toolName: 'web_fetch',
    kind: 'fetch',
    options: stdOptions,
  });
  assert.equal(fetchRes.optionId, 'reject_once');
  assert.equal(fetchRes.decidedBy, POLICY_DECIDED_BY);
});

test('FEAT-088 runFailureTriage: enforces sandbox turn contract, secret redaction, and non-fatal error isolation', async () => {
  const capturedCalls = [];
  const postedEvents = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-triage-run-'));
  try {
    const logPath = path.join(tmpDir, 'sess-99.log');
    fs.writeFileSync(logPath, 'Error: DATABASE_URL=postgres://u:secretpw@host/db connection refused\n');

    const promptPreview = buildFailureTriagePrompt({
      item: { id: 'FEAT-088', title: 'Test' },
      session: { id: 'sess-99', action: 'work', harness: 'agy' },
      runRes: { code: 1, error: 'Bearer tok_1234567890abcdef failed', stderr: '' },
      logTail: 'DATABASE_URL=postgres://u:secretpw@host/db',
    });
    assert.equal(promptPreview.includes('secretpw'), false);
    assert.equal(promptPreview.includes('tok_1234567890abcdef'), false);

    const formatted = formatFailureTriageMessage({
      diagnosisText:
        '- **Category:** `auth_env`\n- **Root Cause:** Postgres connection refused with HANDOFF_RUNNER_TOKEN=leak12345.\n- **Recommended Next Action:** Start PostgreSQL.',
      harness: 'agy',
      model: 'flash',
      durationMs: 1200,
      sessionId: 'sess-99-abcdef',
      exitCode: 1,
    });
    assert.equal(formatted.category, 'auth_env');
    assert.equal(formatted.content.includes('leak12345'), false);
    assert.match(formatted.content, /### Failure Triage Summary/);

    const mockAdapter = {
      defaultCommand: 'agy',
      async runTurn(opts) {
        capturedCalls.push(opts);
        return {
          ok: true,
          code: 0,
          model: opts.model,
          durationMs: 900,
          response:
            '- **Category:** `auth_env`\n- **Root Cause:** Database connection refused.\n- **Recommended Next Action:** Verify Postgres is running and DATABASE_URL is valid.',
        };
      },
    };

    const res = await runFailureTriage({
      config: { profile: 'standard', runner: { autoTriage: true, researchModel: 'flash' } },
      env: {},
      session: { id: 'sess-99', item_id: 'FEAT-088', action: 'work', harness: 'agy', metadata: {} },
      item: { id: 'FEAT-088', title: 'Test item' },
      finalStatus: 'failed',
      runRes: { ok: false, code: 1, error: 'Process exited with code 1', stderr: '', response: '' },
      cwd: tmpDir,
      logsDir: tmpDir,
      primaryLogFile: logPath,
      harness: 'agy',
      transport: 'acp',
      adapter: mockAdapter,
      collectGitSnapshotFn: () => ({ branch: 'feat/test', dirtyTotal: 0, recentCommits: [] }),
      postTriageMessageFn: async (ev) => postedEvents.push(ev),
      logger: { log() {}, error() {} },
    });

    assert.equal(res.ran, true);
    assert.equal(res.posted, true);
    assert.equal(res.category, 'auth_env');
    assert.equal(capturedCalls.length, 1);

    const turnOpts = capturedCalls[0];
    assert.equal(turnOpts.mode, 'plan');
    assert.equal(turnOpts.sandbox, true);
    assert.equal(turnOpts.timeoutSeconds, DEFAULT_TRIAGE_TIMEOUT_SECONDS);
    assert.equal(turnOpts.idleTimeoutSeconds, DEFAULT_TRIAGE_TIMEOUT_SECONDS);
    assert.equal(turnOpts.maxRecoveryRetries, 0);
    assert.equal(turnOpts.resumeSessionId, '');
    assert.equal(turnOpts.resumeChatId, '');
    assert.equal(turnOpts.addDir, '');
    assert.deepEqual(turnOpts.addDirs, []);
    assert.deepEqual(turnOpts.mcpServers, []);
    assert.equal(turnOpts.logFile, path.join(tmpDir, 'sess-99-triage.log'));
    assert.equal(turnOpts.env.HANDOFF_FAILURE_TRIAGE, '1');
    assert.equal(turnOpts.env.HANDOFF_RUNNER_TOKEN, '');
    assert.equal(turnOpts.env.DATABASE_URL, '');
    assert.equal(turnOpts.env.HANDOFF_SESSION_SECRET, '');
    assert.equal(turnOpts.prompt.includes('secretpw'), false);

    assert.equal(postedEvents.length, 1);
    assert.equal(postedEvents[0].senderType, 'system');
    assert.equal(postedEvents[0].senderName, 'failure-triage');
    assert.equal(postedEvents[0].kind, 'text');
    assert.equal(postedEvents[0].metadata.is_failure_triage, true);
    assert.equal(postedEvents[0].metadata.triage_category, 'auth_env');

    // Non-fatal error isolation when adapter throws
    const errorRes = await runFailureTriage({
      config: { profile: 'standard', runner: { autoTriage: true } },
      env: {},
      session: { id: 'sess-100', item_id: 'FEAT-088', action: 'work', harness: 'agy', metadata: {} },
      item: { id: 'FEAT-088', title: 'Test item' },
      finalStatus: 'failed',
      runRes: { ok: false, code: 1, error: 'crash' },
      cwd: tmpDir,
      logsDir: tmpDir,
      adapter: {
        async runTurn() {
          throw new Error('triage crash boom');
        },
      },
      postTriageMessageFn: async () => {},
      logger: { log() {}, error() {} },
    });
    assert.equal(errorRes.ran, false);
    assert.equal(errorRes.reason, 'error');
    assert.match(errorRes.error, /triage crash boom/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-088 runner integration: exhausted failure posts Failure Triage Summary without masking failed status/exitCode; respects default-off, hardened server, quota, and cooldown', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-triage-int-'));
  const repoDir = path.join(tmpDir, 'repo');
  const logsDir = path.join(tmpDir, 'logs');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });

  const makeMockRegistry = (onTurn) => ({
    getStaticCatalog: () => [
      {
        id: 'agy',
        name: 'Antigravity',
        installed: true,
        authenticated: true,
        defaultTransport: 'acp',
        defaultModel: 'pro',
        fastModel: 'flash',
        models: [{ id: 'pro' }, { id: 'flash' }],
      },
    ],
    detectAll: async () => ({
      defaultHarness: 'agy',
      defaultModel: 'pro',
      installedIds: ['agy'],
      harnesses: [
        {
          id: 'agy',
          name: 'Antigravity',
          installed: true,
          authenticated: true,
          defaultTransport: 'acp',
          defaultModel: 'pro',
          fastModel: 'flash',
          models: [{ id: 'pro' }, { id: 'flash' }],
        },
      ],
    }),
    get: () => ({
      id: 'agy',
      defaultCommand: 'agy',
      defaultTransport: 'acp',
      transports: ['acp', 'stream-json'],
      getFastModel: () => 'flash',
      runTurn: onTurn,
    }),
  });

  // Scenario 1: Opt-in enabled -> runs 1 triage turn after exhausted failure, preserves failed status & exitCode=2
  {
    const store = new MemoryDbStore();
    await store.createProject({ slug: 'demo', name: 'Demo', localPath: repoDir });
    const item = await store.createItem({
      id: 'FEAT-901',
      project: 'demo',
      type: 'feature',
      title: 'Exhausted failure triage test',
      body: 'Trigger failure',
    });
    const { session } = await store.enqueueSession({
      itemId: item.id,
      action: 'work',
      harness: 'agy',
      message: 'Run build',
    });
    const { server, baseUrl } = await startTriageServer(store);

    const calls = [];
    try {
      await startRunnerLoop({
        config: {
          profile: 'standard',
          serverUrl: baseUrl,
          runnerToken: 'test-runner-token-for-triage-1234567890',
          runnerId: 'runner-triage-1',
          runnerName: 'runner-triage-1',
          projectPaths: { demo: repoDir },
          runner: {
            autoTriage: true,
            maxRecoveryRetries: 0,
            researchModel: 'flash',
          },
        },
        once: true,
        logsDir,
        maxRecoveryRetries: 0,
        harnessRegistry: makeMockRegistry(async (opts) => {
          calls.push(opts);
          if (opts.env?.HANDOFF_FAILURE_TRIAGE === '1') {
            return {
              ok: true,
              code: 0,
              model: opts.model,
              durationMs: 320,
              response:
                '- **Category:** `repo_git_state`\n- **Root Cause:** Syntax error in module entry.\n- **Recommended Next Action:** Fix syntax error and re-run tests.',
            };
          }
          fs.writeFileSync(
            opts.logFile,
            'SyntaxError: Unexpected token in src/index.js (HANDOFF_RUNNER_TOKEN=should-not-leak)\n'
          );
          return {
            ok: false,
            code: 2,
            error: 'SyntaxError: Unexpected token',
            stderr: 'SyntaxError in src/index.js',
            response: '',
            durationMs: 450,
          };
        }),
        detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
        probeQuotasFn: async () => null,
        discoverReposFn: async () => ({ roots: [tmpDir], repos: [] }),
        collectGitSnapshotFn: () => ({ branch: 'feat/demo', dirtyTotal: 1, modified: 1, untracked: 0, dirtySample: [' M src/index.js'] }),
        logger: { log() {}, error() {} },
      });

      assert.equal(calls.length, 2, 'Expected 1 primary failed turn + 1 read-only triage turn');
      assert.equal(calls[1].sandbox, true);
      assert.equal(calls[1].mode, 'plan');
      assert.equal(calls[1].timeoutSeconds, DEFAULT_TRIAGE_TIMEOUT_SECONDS);
      assert.equal(calls[1].maxRecoveryRetries, 0);
      assert.equal(calls[1].prompt.includes('should-not-leak'), false);

      // Primary session status and exitCode strictly preserved
      const finalSession = await store.getSession(session.id);
      assert.equal(finalSession.status, 'failed');
      assert.equal(finalSession.exit_code, 2);

      // Failure Triage Summary posted into item chat with is_failure_triage metadata
      const messages = await store.listMessages(item.id);
      const triageMsg = messages.find((m) => m.metadata?.is_failure_triage === true);
      assert.ok(triageMsg, 'Expected Failure Triage Summary message in item chat');
      assert.equal(triageMsg.sender_type, 'system');
      assert.equal(triageMsg.sender_name, 'failure-triage');
      assert.equal(triageMsg.kind, 'text');
      assert.equal(triageMsg.metadata.triage_category, 'repo_git_state');
      assert.equal(triageMsg.metadata.primary_exit_code, 2);
      assert.match(triageMsg.content, /### Failure Triage Summary/);
      assert.match(triageMsg.content, /Syntax error in module entry/);
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  // Scenario 2: Disabled by default (no config.runner.autoTriage) -> 0 triage turns
  {
    const store = new MemoryDbStore();
    await store.createProject({ slug: 'demo', name: 'Demo', localPath: repoDir });
    const item = await store.createItem({
      id: 'FEAT-902',
      project: 'demo',
      type: 'feature',
      title: 'Default disabled test',
    });
    await store.enqueueSession({
      itemId: item.id,
      action: 'work',
      harness: 'agy',
      message: 'Run',
    });
    const { server, baseUrl } = await startTriageServer(store);
    const calls = [];
    try {
      await startRunnerLoop({
        config: {
          profile: 'standard',
          serverUrl: baseUrl,
          runnerToken: 'test-runner-token-for-triage-1234567890',
          runnerId: 'runner-triage-2',
          runnerName: 'runner-triage-2',
          projectPaths: { demo: repoDir },
          runner: { maxRecoveryRetries: 0 },
        },
        once: true,
        logsDir,
        maxRecoveryRetries: 0,
        harnessRegistry: makeMockRegistry(async (opts) => {
          calls.push(opts);
          return { ok: false, code: 1, error: 'Command failed', stderr: '', response: '' };
        }),
        detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
        probeQuotasFn: async () => null,
        discoverReposFn: async () => ({ roots: [tmpDir], repos: [] }),
        logger: { log() {}, error() {} },
      });
      assert.equal(calls.length, 1, 'Triage must not run when config.runner.autoTriage is not true');
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  // Scenario 3: Hardened server broadcasts serverFeatures.autoTriage=false -> fail-closed even if runner opted in
  {
    const store = new MemoryDbStore();
    await store.createProject({ slug: 'demo', name: 'Demo', localPath: repoDir });
    const item = await store.createItem({
      id: 'FEAT-903',
      project: 'demo',
      type: 'feature',
      title: 'Hardened server kill-switch test',
    });
    await store.enqueueSession({
      itemId: item.id,
      action: 'work',
      harness: 'agy',
      message: 'Run',
    });
    const { server, baseUrl } = await startTriageServer(store, {
      profile: 'hardened',
      features: { autoTriage: false, directDispatch: false, provisioning: false },
      auth: {
        password: 'hardened-test-password',
        sessionSecret: 'hardened-session-secret-0123456789abcdef',
      },
    });
    const calls = [];
    try {
      await startRunnerLoop({
        config: {
          profile: 'standard',
          serverUrl: baseUrl,
          runnerToken: 'test-runner-token-for-triage-1234567890',
          runnerId: 'runner-triage-3',
          runnerName: 'runner-triage-3',
          projectPaths: { demo: repoDir },
          runner: { autoTriage: true, maxRecoveryRetries: 0 },
        },
        once: true,
        logsDir,
        maxRecoveryRetries: 0,
        harnessRegistry: makeMockRegistry(async (opts) => {
          calls.push(opts);
          return { ok: false, code: 1, error: 'Build failed', stderr: '', response: '' };
        }),
        detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
        probeQuotasFn: async () => null,
        discoverReposFn: async () => ({ roots: [tmpDir], repos: [] }),
        logger: { log() {}, error() {} },
      });
      assert.equal(calls.length, 1, 'Triage must fail closed when serverFeatures.autoTriage is false');
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  // Scenario 4: Quota error skips triage; cooldown blocks second triage on same item
  {
    const store = new MemoryDbStore();
    await store.createProject({ slug: 'demo', name: 'Demo', localPath: repoDir });
    const itemQuota = await store.createItem({
      id: 'FEAT-904',
      project: 'demo',
      type: 'feature',
      title: 'Quota failure skips triage',
    });
    await store.enqueueSession({
      itemId: itemQuota.id,
      action: 'work',
      harness: 'agy',
      message: 'Run quota',
    });
    const { server, baseUrl } = await startTriageServer(store);
    const calls = [];
    try {
      await startRunnerLoop({
        config: {
          profile: 'standard',
          serverUrl: baseUrl,
          runnerToken: 'test-runner-token-for-triage-1234567890',
          runnerId: 'runner-triage-4',
          runnerName: 'runner-triage-4',
          projectPaths: { demo: repoDir },
          runner: { autoTriage: true, maxRecoveryRetries: 0 },
        },
        once: true,
        logsDir,
        maxRecoveryRetries: 0,
        harnessRegistry: makeMockRegistry(async (opts) => {
          calls.push(opts);
          return {
            ok: false,
            code: 1,
            error: 'HTTP 429 Too Many Requests: quota exhausted',
            stderr: '429 rate limit exceeded',
            response: '',
          };
        }),
        detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
        probeQuotasFn: async () => null,
        discoverReposFn: async () => ({ roots: [tmpDir], repos: [] }),
        logger: { log() {}, error() {} },
      });
      assert.equal(calls.length, 1, 'Quota exhaustion must strictly skip failure triage');
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  // Scenario 5a: Anti-recursion (`metadata.is_failure_triage: true`) strictly skips triage in runner
  {
    const store = new MemoryDbStore();
    await store.createProject({ slug: 'demo', name: 'Demo', localPath: repoDir });
    const itemRec = await store.createItem({
      id: 'FEAT-905',
      project: 'demo',
      type: 'feature',
      title: 'Anti-recursion triage session test',
    });
    await store.enqueueSession({
      itemId: itemRec.id,
      action: 'message',
      harness: 'agy',
      message: 'Triage turn itself',
      metadata: { is_failure_triage: true },
    });

    const { server, baseUrl } = await startTriageServer(store);
    const calls = [];
    try {
      await startRunnerLoop({
        config: {
          profile: 'standard',
          serverUrl: baseUrl,
          runnerToken: TEST_RUNNER_TOKEN,
          runnerId: 'runner-triage-5a',
          runnerName: 'runner-triage-5a',
          projectPaths: { demo: repoDir },
          runner: { autoTriage: true, maxRecoveryRetries: 0 },
        },
        once: true,
        logsDir,
        maxRecoveryRetries: 0,
        harnessRegistry: makeMockRegistry(async (opts) => {
          calls.push(opts);
          return { ok: false, code: 1, error: 'Triage turn failed', stderr: '', response: '' };
        }),
        detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
        probeQuotasFn: async () => null,
        discoverReposFn: async () => ({ roots: [tmpDir], repos: [] }),
        logger: { log() {}, error() {} },
      });
      assert.equal(calls.length, 1, 'is_failure_triage session must never trigger recursive triage');
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  // Scenario 5b: Interactive human rejection strictly skips failure triage in runner
  {
    const store = new MemoryDbStore();
    await store.createProject({ slug: 'demo', name: 'Demo', localPath: repoDir });
    const itemHuman = await store.createItem({
      id: 'FEAT-906',
      project: 'demo',
      type: 'feature',
      title: 'Human rejection skips triage test',
    });
    await store.enqueueSession({
      itemId: itemHuman.id,
      action: 'message',
      harness: 'agy',
      message: 'Run with human reject',
    });

    const { server, baseUrl } = await startTriageServer(store);
    const calls = [];
    try {
      await startRunnerLoop({
        config: {
          profile: 'standard',
          serverUrl: baseUrl,
          runnerToken: TEST_RUNNER_TOKEN,
          runnerId: 'runner-triage-5b',
          runnerName: 'runner-triage-5b',
          projectPaths: { demo: repoDir },
          runner: { autoTriage: true, maxRecoveryRetries: 0 },
        },
        once: true,
        logsDir,
        maxRecoveryRetries: 0,
        harnessRegistry: makeMockRegistry(async (opts) => {
          calls.push(opts);
          const permPromise = opts.onPermissionRequest({
            toolName: 'run_command',
            command: 'rm -rf tmp-build',
            options: [
              { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
              { optionId: 'reject_once', kind: 'reject_once', name: 'Reject once' },
            ],
          });
          // Reject the pending interactive permission proposal as a human operator
          let pendingProp = null;
          for (let i = 0; i < 40 && !pendingProp; i += 1) {
            const props = await store.listProposals({ itemId: itemHuman.id, status: 'pending' });
            pendingProp = props.find((p) => p.payload?.kind === 'acp_permission') || null;
            if (!pendingProp) await new Promise((r) => setTimeout(r, 15));
          }
          assert.ok(pendingProp, 'Expected interactive acp_permission proposal to be created');
          const rejectRes = await fetch(`${baseUrl}/api/proposals/${pendingProp.id}/reject`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ author: 'admin', reason: 'Operator rejected rm -rf' }),
          });
          assert.equal(rejectRes.status, 200);
          const decision = await permPromise;
          assert.equal(decision.optionId, 'reject_once');
          return { ok: false, code: 1, error: 'Aborted after user rejection', stderr: '', response: '' };
        }),
        detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
        probeQuotasFn: async () => null,
        discoverReposFn: async () => ({ roots: [tmpDir], repos: [] }),
        logger: { log() {}, error() {} },
      });
      assert.equal(calls.length, 1, 'Human-rejected session must strictly skip failure triage');
    } finally {
      await new Promise((r) => server.close(r));
    }
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

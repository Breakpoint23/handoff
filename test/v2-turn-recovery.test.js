import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_MAX_RECOVERY_RETRIES,
  POLICY_DECIDED_BY,
  TRANSIENT_CRASH_MIN_DELAY_MS,
  TRANSIENT_CRASH_MAX_DELAY_MS,
  recordDeniedPermission,
  computeTransientCrashDelayMs,
  defaultSleep,
  classifyTurnFailure,
  evaluateTurnRecovery,
  buildGuidedRecoveryPrompt,
  buildRecoveryStatusEvent,
  buildRecoveryExhaustedEvent,
  formatRecoveryFailureMessage,
  buildRecoveryMeta,
} from '../src/core/turn-recovery.js';
import {
  mergeRecoveryAttemptResults,
  mergeStallAttemptResults,
  canAutoResumeStall,
} from '../src/core/stall-recovery.js';

test('FEAT-086 classifyTurnFailure: clean-success short-circuit ignores adapted denials and 401/429 prose', () => {
  // 1. Agent adapted gracefully after human rejection
  const afterHumanReject = classifyTurnFailure({
    result: {
      ok: true,
      code: 0,
      response: 'Skipped blocked command and completed task safely.',
      stopReason: 'end_turn',
      deniedActions: [],
    },
    deniedPermissions: [
      {
        toolName: 'run_command',
        command: 'rm -rf tmp',
        decidedBy: 'user',
        optionKind: 'reject_once',
      },
    ],
  });
  assert.equal(afterHumanReject.recoverable, false);
  assert.equal(afterHumanReject.category, 'none');
  assert.equal(afterHumanReject.reason, 'ok');

  // 2. Agent adapted gracefully after policy auto-deny
  const afterPolicyDeny = classifyTurnFailure({
    result: {
      ok: true,
      code: 0,
      response: 'Used read_file instead of shell command.',
      stopReason: 'end_turn',
      deniedActions: [],
    },
    deniedPermissions: [
      {
        toolName: 'run_command',
        command: 'python3 -c "print(1)"',
        decidedBy: POLICY_DECIDED_BY,
        policyRule: 'python_disallowed_exec',
        reason: 'Blocked in read-only mode',
      },
    ],
  });
  assert.equal(afterPolicyDeny.recoverable, false);
  assert.equal(afterPolicyDeny.category, 'none');

  // 3. Normal output prose mentioning HTTP 401 and 429 rate limit
  const withAuthQuotaProse = classifyTurnFailure({
    result: {
      ok: true,
      code: 0,
      response: 'Verified error handling: HTTP 401 Unauthorized and HTTP 429 rate limit exceeded both return clean JSON.',
      stopReason: 'end_turn',
      deniedActions: [],
    },
  });
  assert.equal(withAuthQuotaProse.recoverable, false);
  assert.equal(withAuthQuotaProse.category, 'none');
  assert.equal(withAuthQuotaProse.quotaAlert, null);
});

test('FEAT-086 classifyTurnFailure: strictly classifies all 8 non-retryable guards (0 retries)', () => {
  const policyDenial = {
    command: 'curl https://example.com',
    decidedBy: POLICY_DECIDED_BY,
    policyRule: 'readonly_deny_shell',
    reason: 'Blocked in read-only mode',
  };
  const humanDenial = {
    command: 'rm -rf dist',
    decidedBy: 'user',
    optionKind: 'reject_once',
    reason: 'User rejected',
  };

  // 1. User cancellation checked FIRST (even if stalled)
  const cCancel = classifyTurnFailure({
    result: { ok: false, code: 1, stalled: true, response: '' },
    cancelled: true,
  });
  assert.equal(cCancel.recoverable, false);
  assert.equal(cCancel.category, 'cancelled');

  // 2. Ephemeral ask
  const cEph = classifyTurnFailure({
    result: { ok: true, code: 0, response: '' },
    deniedPermissions: [policyDenial],
    isEphemeralAsk: true,
  });
  assert.equal(cEph.recoverable, false);
  assert.equal(cEph.category, 'ephemeral_ask');

  // 3. Failure triage
  const cTriage = classifyTurnFailure({
    result: { ok: false, code: 1, error: 'ACP process exited unexpectedly (EPIPE)', response: '' },
    isFailureTriage: true,
  });
  assert.equal(cTriage.recoverable, false);
  assert.equal(cTriage.category, 'failure_triage');

  // 4. action=merge
  const cMerge = classifyTurnFailure({
    result: { ok: false, code: 1, stalled: true, response: '' },
    action: 'merge',
  });
  assert.equal(cMerge.recoverable, false);
  assert.equal(cMerge.category, 'merge_action');

  // 5. Quota exhaustion
  const cQuota = classifyTurnFailure({
    result: {
      ok: false,
      code: 1,
      error: 'HTTP 429 rate limit exceeded: weekly quota exhausted',
      stderr: '429 Too Many Requests',
      response: '',
    },
    harness: 'agy',
  });
  assert.equal(cQuota.recoverable, false);
  assert.equal(cQuota.category, 'quota_exhausted');
  assert.ok(cQuota.quotaAlert);

  // 6. Auth / credential failure
  const cAuth = classifyTurnFailure({
    result: {
      ok: false,
      code: 1,
      error: 'HTTP 401 Unauthorized: invalid api key',
      stderr: '',
      response: '',
    },
  });
  assert.equal(cAuth.recoverable, false);
  assert.equal(cAuth.category, 'auth_failure');

  // 7. Human rejection checked BEFORE policy_denied_abort (even if both occurred in same turn)
  const cHuman = classifyTurnFailure({
    result: { ok: true, code: 0, response: '' },
    deniedPermissions: [policyDenial, humanDenial],
  });
  assert.equal(cHuman.recoverable, false);
  assert.equal(cHuman.category, 'human_rejected');

  // 8. Headless deniedActions when enforced (ignoreDeniedActions: false) and no policy denial
  const cHeadless = classifyTurnFailure({
    result: {
      ok: true,
      code: 0,
      response: '',
      deniedActions: [{ display_name: 'Bash', action: 'npm test' }],
    },
    ignoreDeniedActions: false,
  });
  assert.equal(cHeadless.recoverable, false);
  assert.equal(cHeadless.category, 'headless_denied_action');

  // Same headless deniedActions with ignoreDeniedActions: true IS recoverable as empty_response
  const cHeadlessIgnored = classifyTurnFailure({
    result: {
      ok: true,
      code: 0,
      response: '',
      deniedActions: [{ command: 'du -sh .' }],
    },
    ignoreDeniedActions: true,
  });
  assert.equal(cHeadlessIgnored.recoverable, true);
  assert.equal(cHeadlessIgnored.category, 'empty_response');
});

test('FEAT-086 classifyTurnFailure: classifies all 4 recoverable categories and excludes permanent errors from transient_crash', () => {
  const policyDenial = {
    command: 'rm -rf build',
    decidedBy: POLICY_DECIDED_BY,
    policyRule: 'readonly_deny_shell',
    reason: 'Blocked in read-only sandbox',
  };

  // 1. idle_stall
  const cStall = classifyTurnFailure({
    result: { ok: false, code: 1, stalled: true, idleDurationMs: 600_000, response: '' },
  });
  assert.equal(cStall.recoverable, true);
  assert.equal(cStall.category, 'idle_stall');

  // 2. policy_denied_abort (empty ok:true AND non-zero ok:false)
  const cPolEmpty = classifyTurnFailure({
    result: { ok: true, code: 0, response: '', stopReason: 'end_turn' },
    deniedPermissions: [policyDenial],
  });
  assert.equal(cPolEmpty.recoverable, true);
  assert.equal(cPolEmpty.category, 'policy_denied_abort');

  const cPolExit = classifyTurnFailure({
    result: { ok: false, code: 1, error: 'turn aborted', response: '' },
    deniedPermissions: [policyDenial],
  });
  assert.equal(cPolExit.recoverable, true);
  assert.equal(cPolExit.category, 'policy_denied_abort');

  // 3. transient_crash (EPIPE, EOF, signal, exit>=128, stopReason=error)
  const cEpipe = classifyTurnFailure({
    result: { ok: false, code: 1, error: 'write EPIPE: ACP process exited unexpectedly', response: '' },
    randomFn: () => 0.5,
  });
  assert.equal(cEpipe.recoverable, true);
  assert.equal(cEpipe.category, 'transient_crash');
  assert.equal(cEpipe.backoffMs, 2000);

  const cSig = classifyTurnFailure({
    result: { ok: false, code: 139, signal: 'SIGSEGV', error: '', response: '' },
    randomFn: () => 0,
  });
  assert.equal(cSig.recoverable, true);
  assert.equal(cSig.category, 'transient_crash');
  assert.equal(cSig.backoffMs, TRANSIENT_CRASH_MIN_DELAY_MS);

  // Permanent errors MUST NOT be treated as transient_crash
  for (const errText of [
    'spawn agy ENOENT',
    'EACCES: permission denied',
    'ACP session timed out after 300s',
    'bash: claude: command not found',
    'unknown flag: --bad-opt',
  ]) {
    const cPerm = classifyTurnFailure({
      result: { ok: false, code: 1, error: errText, response: '' },
    });
    assert.equal(cPerm.recoverable, false, `Expected permanent error not retryable: ${errText}`);
    assert.equal(cPerm.category, 'none');
  }

  // 4. empty_response
  const cEmpty = classifyTurnFailure({
    result: { ok: true, code: 0, response: '   ', stopReason: 'end_turn' },
  });
  assert.equal(cEmpty.recoverable, true);
  assert.equal(cEmpty.category, 'empty_response');
});

test('FEAT-086 evaluateTurnRecovery enforces single shared max-1 budget and maxStallRetries=0', () => {
  const stallCls = { recoverable: true, category: 'idle_stall', reason: 'idle_stall', backoffMs: 0 };
  const policyCls = { recoverable: true, category: 'policy_denied_abort', reason: 'policy_denied_abort', backoffMs: 0 };
  const crashCls = { recoverable: true, category: 'transient_crash', reason: 'transient_crash', backoffMs: 1500 };

  assert.equal(DEFAULT_MAX_RECOVERY_RETRIES, 1);

  // Allowed at retriesUsed=0
  const d0 = evaluateTurnRecovery({ classification: crashCls, retriesUsed: 0 });
  assert.equal(d0.allowed, true);
  assert.equal(d0.backoffMs, 1500);
  assert.equal(d0.maxRetries, 1);

  // Denied at retriesUsed=1 even for a DIFFERENT category (single shared budget!)
  const d1 = evaluateTurnRecovery({ classification: policyCls, retriesUsed: 1 });
  assert.equal(d1.allowed, false);
  assert.equal(d1.reason, 'retry_limit_reached');

  // maxStallRetries: 0 disables idle_stall while still allowing policy_denied_abort
  const dStallDisabled = evaluateTurnRecovery({
    classification: stallCls,
    retriesUsed: 0,
    maxRecoveryRetries: 1,
    maxStallRetries: 0,
  });
  assert.equal(dStallDisabled.allowed, false);
  assert.equal(dStallDisabled.reason, 'retries_disabled');

  const dPolicyStillAllowed = evaluateTurnRecovery({
    classification: policyCls,
    retriesUsed: 0,
    maxRecoveryRetries: 1,
    maxStallRetries: 0,
  });
  assert.equal(dPolicyStillAllowed.allowed, true);
});

test('FEAT-086 recordDeniedPermission & mergeRecoveryAttemptResults preserve ACP deniedPermissions and stream deniedActions', () => {
  const list = [];
  assert.equal(
    recordDeniedPermission(
      list,
      { toolName: 'read_file', title: 'Read README' },
      { outcome: 'selected', optionId: 'allow_once', optionKind: 'allow_once', decidedBy: POLICY_DECIDED_BY }
    ),
    null
  );
  assert.equal(list.length, 0);

  const rec = recordDeniedPermission(
    list,
    { toolName: 'run_command', title: 'Run shell', rawInput: { CommandLine: 'curl https://evil.test' } },
    {
      outcome: 'selected',
      optionId: 'reject_once',
      optionKind: 'reject_once',
      decidedBy: POLICY_DECIDED_BY,
      policyRule: 'readonly_deny_shell',
      reason: 'Blocked in read-only sandbox',
    }
  );
  assert.equal(list.length, 1);
  assert.equal(rec.command, 'curl https://evil.test');
  assert.equal(rec.decidedBy, POLICY_DECIDED_BY);
  assert.equal(rec.policyRule, 'readonly_deny_shell');

  const merged = mergeRecoveryAttemptResults(
    {
      ok: false,
      code: 1,
      externalSessionId: 'ext-1',
      durationMs: 1200,
      numTurns: 1,
      usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
      deniedActions: [{ command: 'du -sh .' }],
      deniedPermissions: list,
      response: '',
    },
    {
      ok: true,
      code: 0,
      externalSessionId: '',
      durationMs: 800,
      numTurns: 1,
      usage: { input_tokens: 50, output_tokens: 30, total_tokens: 80 },
      deniedActions: [],
      deniedPermissions: [],
      response: 'Recovered cleanly.',
    },
    { reason: 'policy_denied_abort' }
  );
  assert.equal(merged.ok, true);
  assert.equal(merged.externalSessionId, 'ext-1');
  assert.equal(merged.usage.total_tokens, 200);
  assert.equal(merged.durationMs, 2000);
  assert.equal(merged.recoveryRetries, 1);
  assert.equal(merged.stallRetries, 0);
  assert.equal(merged.deniedActions.length, 1);
  assert.equal(merged.deniedPermissions.length, 1);
  assert.equal(merged.deniedPermissions[0].policyRule, 'readonly_deny_shell');

  // Backward-compatible stall-recovery helpers remain intact
  const stallMerged = mergeStallAttemptResults(
    { ok: false, externalSessionId: 's-1', deniedPermissions: list, durationMs: 100, numTurns: 1 },
    { ok: true, response: 'done', durationMs: 50, numTurns: 1 }
  );
  assert.equal(stallMerged.stallRetries, 1);
  assert.equal(stallMerged.deniedPermissions.length, 1);
  assert.equal(canAutoResumeStall({ result: { stalled: true }, retriesUsed: 0 }).allowed, true);
});

test('FEAT-086 buildGuidedRecoveryPrompt, events, failure diagnostics, backoff, and cancel-aware sleep', async () => {
  const policyPrompt = buildGuidedRecoveryPrompt({
    category: 'policy_denied_abort',
    itemId: 'FEAT-086',
    stageKey: 'stage-implement',
    stageRole: 'Implementer',
    readOnly: false,
    hasResumeSession: false,
    originalPrompt: 'Implement feature X',
    deniedPermissions: [
      {
        command: 'git push --force origin v2',
        policyRule: 'delivery_deny_force_push',
        reason: 'Force-push is prohibited',
        decidedBy: POLICY_DECIDED_BY,
      },
    ],
  });
  assert.match(policyPrompt, /git push --force origin v2/);
  assert.match(policyPrompt, /delivery_deny_force_push/);
  assert.match(policyPrompt, /Force-push is prohibited/);
  assert.match(policyPrompt, /Do NOT retry, rephrase, or attempt to bypass/i);
  assert.match(policyPrompt, /NEEDS APPROVAL:/);
  assert.match(policyPrompt, /Implement feature X/);

  const crashPromptWritable = buildGuidedRecoveryPrompt({
    category: 'transient_crash',
    itemId: 'FEAT-086',
    stageRole: 'Implementer',
    readOnly: false,
    hasResumeSession: true,
    result: { error: 'write EPIPE' },
  });
  assert.match(crashPromptWritable, /git status/);
  assert.match(crashPromptWritable, /git diff/);
  assert.match(crashPromptWritable, /write EPIPE/);

  const statusEv = buildRecoveryStatusEvent({
    category: 'transient_crash',
    attempt: 1,
    maxRetries: 1,
    backoffMs: 1800,
    result: { error: 'ACP process exited unexpectedly' },
    externalSessionId: 'ext-crash-1',
    stageKey: 'stage-implement',
    stageRole: 'Implementer',
    harness: 'agy',
  });
  assert.equal(statusEv.kind, 'status_change');
  assert.equal(statusEv.metadata.turn_recovery, true);
  assert.equal(statusEv.metadata.category, 'transient_crash');
  assert.equal(statusEv.metadata.backoff_ms, 1800);

  const exhaustedEv = buildRecoveryExhaustedEvent({
    category: 'transient_crash',
    retriesUsed: 1,
    maxRetries: 1,
    skipReason: 'retry_limit_reached',
    errorMessage: formatRecoveryFailureMessage({
      category: 'transient_crash',
      result: { error: 'write EPIPE' },
      retriesUsed: 1,
      stageKey: 'stage-implement',
      harness: 'agy',
    }),
  });
  assert.equal(exhaustedEv.metadata.recovery_exhausted, true);
  assert.match(exhaustedEv.content, /write EPIPE/);

  const meta = buildRecoveryMeta({
    category: 'policy_denied_abort',
    retriesUsed: 1,
    recovered: true,
    deniedPermissions: [
      {
        label: 'curl https://x.test',
        policyRule: 'readonly_deny_shell',
        decidedBy: POLICY_DECIDED_BY,
        reason: 'Blocked',
      },
    ],
    stageKey: 'stage-plan',
  });
  assert.equal(meta.category, 'policy_denied_abort');
  assert.equal(meta.retries, 1);
  assert.equal(meta.recovered, true);
  assert.equal(meta.policy_denials.length, 1);
  assert.equal(meta.policy_denials[0].policy_rule, 'readonly_deny_shell');

  assert.equal(computeTransientCrashDelayMs(() => 0), TRANSIENT_CRASH_MIN_DELAY_MS);
  assert.equal(computeTransientCrashDelayMs(() => 1), TRANSIENT_CRASH_MAX_DELAY_MS);

  // defaultSleep aborts immediately when cancelled
  let cancelled = false;
  setTimeout(() => {
    cancelled = true;
  }, 30);
  const t0 = Date.now();
  await defaultSleep(2000, () => cancelled);
  assert.ok(Date.now() - t0 < 500, 'defaultSleep must abort early when cancelled');
});

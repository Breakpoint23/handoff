/**
 * Unified Turn Recovery Engine (FEAT-086):
 * Erlang/Temporal-style failure classification, single-budget (max 1) bounded recovery,
 * ACP/stream policy-denial tracking, guided recovery prompting, and jittered transient-crash resume.
 */

import { classifyQuotaError } from './quota.js';
import {
  DEFAULT_ACP_MAX_STALL_RETRIES,
  parseNonNegativeNumber,
  buildStallRecoveryPrompt,
  buildStallStatusEvent,
  formatStallFailureMessage,
} from './stall-recovery.js';

export const DEFAULT_MAX_RECOVERY_RETRIES = 1;
export const POLICY_DECIDED_BY = 'runner:permission-policy';
export const TRANSIENT_CRASH_MIN_DELAY_MS = 1000;
export const TRANSIENT_CRASH_MAX_DELAY_MS = 3000;

const CRASH_SIGNALS = new Set([
  'SIGKILL',
  'SIGSEGV',
  'SIGABRT',
  'SIGBUS',
  'SIGTERM',
  'SIGHUP',
  'SIGPIPE',
]);

const PERMANENT_ERROR_PATTERN =
  /\b(?:ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|command\s+not\s+found|not\s+installed|not\s+available|no\s+such\s+file\s+or\s+directory|timed?\s*out|timeout|unknown\s+(?:flag|option|argument|command|subcommand)|invalid\s+(?:flag|option|argument)|unrecognized\s+(?:flag|option|argument)|cannot\s+find\s+module|module\s+not\s+found|syntax\s*error)\b/i;

const TRANSIENT_CRASH_PATTERN =
  /\b(?:EPIPE|ECONNRESET|ECONNABORTED|ERR_IPC_CHANNEL_CLOSED|EOF|broken\s+pipe|unexpected\s+eof|stdio\s+closed|stream\s+closed|channel\s+closed|socket\s+hang\s+up|connection\s+reset|acp\s+process\s+exited\s+unexpectedly|exited\s+unexpectedly|process\s+crashed|crashed|segmentation\s+fault|abort\s+trap|killed\s+by\s+signal|acp\s+turn\s+ended\s+with\s+error)\b/i;

const AUTH_FAILURE_PATTERN =
  /\b(?:(?:http(?:\s+status)?\s*|status(?:\s+code)?\s*[:=]?\s*|code\s*[:=]?\s*|error\s+)(?:401|403)|401\s+unauthorized|403\s+forbidden|unauthorized|unauthenticated|authentication\s+(?:failed|error|required)|invalid[\s_-]+(?:api[\s_-]?key|token|credentials?|auth)|expired[\s_-]+(?:token|credentials?|session)|not\s+logged\s+in|please\s+(?:login|log\s+in|authenticate)|missing[\s_-]+api[\s_-]?key|credentials?\s+(?:missing|expired|invalid|revoked)|oauth\s+(?:error|failed|expired)|ERR_AUTH)\b/i;

/**
 * Record an ACP permission denial onto `list` while preserving provenance (`decidedBy`, `policyRule`, `reason`).
 * Returns the recorded entry, or `null` if `decision` was an approval.
 */
export function recordDeniedPermission(list, reqInfo = {}, decision = null) {
  const outcome = String(decision?.outcome || '').toLowerCase();
  const optionKind = String(decision?.optionKind || '').toLowerCase();
  const optionId = String(decision?.optionId || '').toLowerCase();
  const isDenied =
    !decision ||
    outcome === 'cancelled' ||
    optionKind.startsWith('reject') ||
    optionKind.startsWith('deny') ||
    optionId.startsWith('reject') ||
    optionId.startsWith('deny');

  if (!isDenied) return null;

  const command = String(
    reqInfo?.command ||
      reqInfo?.rawInput?.CommandLine ||
      reqInfo?.rawInput?.command ||
      ''
  ).trim();
  const toolName = String(reqInfo?.toolName || '').trim();
  const title = String(reqInfo?.title || '').trim();
  const label = command || title || toolName || 'blocked tool call';

  const entry = {
    toolName,
    title,
    command,
    label,
    reason: String(decision?.reason || '').trim(),
    decidedBy: String(decision?.decidedBy || '').trim(),
    policyRule: String(decision?.policyRule || decision?.rule || '').trim(),
    optionKind: String(decision?.optionKind || '').trim(),
    outcome: String(decision?.outcome || '').trim(),
  };

  if (Array.isArray(list)) {
    list.push(entry);
  }
  return entry;
}

/**
 * Compute full-jitter backoff in [1000ms, 3000ms] before a transient-crash resume.
 */
export function computeTransientCrashDelayMs(randomFn = Math.random) {
  const raw = typeof randomFn === 'function' ? Number(randomFn()) : Math.random();
  const r = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0.5;
  return Math.round(
    TRANSIENT_CRASH_MIN_DELAY_MS +
      r * (TRANSIENT_CRASH_MAX_DELAY_MS - TRANSIENT_CRASH_MIN_DELAY_MS)
  );
}

/**
 * Cancel-aware sleep helper for backoff delays.
 */
export async function defaultSleep(ms, isCancelled = () => false) {
  const total = Math.max(0, Number(ms) || 0);
  if (total <= 0 || isCancelled?.()) return;
  const deadline = Date.now() + total;
  while (!isCancelled?.()) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const step = Math.min(remaining, 100);
    await new Promise((resolve) => {
      setTimeout(resolve, step);
    });
  }
}

function isAuthFailure({ error = '', stderr = '', response = '' } = {}) {
  const parts = [String(error || ''), String(stderr || '')];
  const respStr = String(response || '');
  if (respStr && (respStr.length <= 600 || /^error[:\s]/i.test(respStr.trim()))) {
    parts.push(respStr);
  }
  const combined = parts.filter(Boolean).join('\n').trim();
  if (!combined) return false;
  return AUTH_FAILURE_PATTERN.test(combined);
}

function isTransientCrashResult(result) {
  if (!result || result.ok || result.stalled) return false;

  const combined = [String(result.error || ''), String(result.stderr || '')]
    .filter(Boolean)
    .join('\n')
    .trim();

  if (combined && PERMANENT_ERROR_PATTERN.test(combined)) {
    return false;
  }

  const sig = String(result.signal || '').trim().toUpperCase();
  if (sig && CRASH_SIGNALS.has(sig)) {
    return true;
  }

  if (combined && TRANSIENT_CRASH_PATTERN.test(combined)) {
    return true;
  }

  const code = Number(result.code);
  if (Number.isFinite(code) && code >= 128 && code !== 127) {
    return true;
  }
  if (result.stopReason === 'error') {
    return true;
  }

  return false;
}

function extractEntryLabel(entry) {
  if (!entry) return '';
  if (typeof entry === 'string') return entry.replace(/\s+/g, ' ').trim();
  if (typeof entry === 'object') {
    const raw =
      entry.command ||
      entry.label ||
      entry.tool_input?.command ||
      entry.tool_input?.CommandLine ||
      entry.rawInput?.CommandLine ||
      entry.rawInput?.command ||
      entry.title ||
      entry.tool_name ||
      entry.toolName ||
      entry.display_name ||
      entry.action ||
      '';
    return String(raw).replace(/\s+/g, ' ').trim();
  }
  return '';
}

function formatDeniedSummary(entries = [], { maxItems = 3, maxEntryLen = 90 } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return '';
  const seen = new Set();
  const labels = [];
  for (const entry of entries) {
    const label = extractEntryLabel(entry);
    if (!label) continue;
    const clipped = label.length > maxEntryLen ? `${label.slice(0, maxEntryLen - 1)}…` : label;
    if (seen.has(clipped)) continue;
    seen.add(clipped);
    labels.push(clipped);
    if (labels.length >= maxItems) break;
  }
  return labels.join(', ');
}

function formatCrashDetail(result) {
  const err = String(result?.error || '').replace(/\s+/g, ' ').trim();
  if (err) return err.slice(0, 140);
  const sig = String(result?.signal || '').trim();
  if (sig) return `signal ${sig}`;
  const code = result?.code ?? 1;
  return `exit code ${code}`;
}

/**
 * Erlang/Temporal-style failure classifier.
 *
 * Evaluation order (hard invariants):
 * 1. User cancellation -> strictly non-retryable (`cancelled`)
 * 2. Clean success short-circuit -> `none` (0 retries; prevents false classification of prose or adapted denials)
 * 3. Non-retryable guards -> `ephemeral_ask`, `failure_triage`, `merge_action`, `quota_exhausted`,
 *    `auth_failure`, `human_rejected`, `headless_denied_action`
 * 4. Recoverable categories (max 1 bounded resume) -> `idle_stall`, `policy_denied_abort`,
 *    `transient_crash`, `empty_response`
 */
export function classifyTurnFailure({
  result = null,
  deniedPermissions = [],
  cancelled = false,
  isEphemeralAsk = false,
  action = '',
  isFailureTriage = false,
  ignoreDeniedActions = false,
  harness = '',
  model = '',
  randomFn = Math.random,
} = {}) {
  const allDeniedPermissions =
    Array.isArray(deniedPermissions) && deniedPermissions.length > 0
      ? deniedPermissions
      : Array.isArray(result?.deniedPermissions)
        ? result.deniedPermissions
        : [];
  const policyDeniedPermissions = allDeniedPermissions.filter(
    (d) => d && d.decidedBy === POLICY_DECIDED_BY
  );
  const humanDeniedPermissions = allDeniedPermissions.filter(
    (d) => d && Boolean(d.decidedBy) && d.decidedBy !== POLICY_DECIDED_BY
  );

  const mk = (recoverable, category, reason, extra = {}) => ({
    recoverable,
    category,
    reason,
    backoffMs: 0,
    deniedPermissions: allDeniedPermissions,
    policyDeniedPermissions,
    humanDeniedPermissions,
    quotaAlert: null,
    ...extra,
  });

  if (cancelled) {
    return mk(false, 'cancelled', 'cancelled');
  }

  if (!result || typeof result !== 'object') {
    return mk(false, 'none', 'no_result');
  }

  const hasResponse = Boolean(String(result.response || '').trim());
  const deniedActions = Array.isArray(result.deniedActions) ? result.deniedActions : [];

  // Clean-success short-circuit BEFORE quota/auth/human_rejected checks
  const isCleanSuccess =
    Boolean(result.ok) &&
    hasResponse &&
    !result.stalled &&
    result.stopReason !== 'error' &&
    !result.error &&
    (ignoreDeniedActions || deniedActions.length === 0);

  if (isCleanSuccess) {
    return mk(false, 'none', 'ok');
  }

  // Strictly non-retryable guards
  if (isEphemeralAsk) {
    return mk(false, 'ephemeral_ask', 'ephemeral_ask');
  }
  if (isFailureTriage) {
    return mk(false, 'failure_triage', 'failure_triage');
  }
  if (String(action || '').trim().toLowerCase() === 'merge') {
    return mk(false, 'merge_action', 'merge_action');
  }

  const errorScopedResponse = !result.ok || !hasResponse ? result.response : '';
  const quotaAlert = classifyQuotaError({
    error: result.error,
    stderr: result.stderr,
    response: errorScopedResponse,
    code: result.code,
    stopReason: result.stopReason,
    harness: harness || result.harness || '',
    model: model || result.model || '',
  });
  if (quotaAlert) {
    return mk(false, 'quota_exhausted', 'quota_exhausted', { quotaAlert });
  }

  if (
    isAuthFailure({
      error: result.error,
      stderr: result.stderr,
      response: errorScopedResponse,
    })
  ) {
    return mk(false, 'auth_failure', 'auth_failure');
  }

  // Explicit human rejection is strictly non-retryable (checked BEFORE policy_denied_abort)
  if (humanDeniedPermissions.length > 0) {
    return mk(false, 'human_rejected', 'human_rejected');
  }

  // Headless stream-json deniedActions without policy auto-denial remain non-retryable when enforced
  if (!ignoreDeniedActions && deniedActions.length > 0 && policyDeniedPermissions.length === 0) {
    return mk(false, 'headless_denied_action', 'headless_denied_action');
  }

  // Recoverable categories (at most 1 bounded resume via shared budget)
  if (result.stalled) {
    return mk(true, 'idle_stall', 'idle_stall');
  }

  if (
    policyDeniedPermissions.length > 0 &&
    (!hasResponse || !result.ok || result.stopReason === 'error' || Boolean(result.error))
  ) {
    return mk(true, 'policy_denied_abort', 'policy_denied_abort');
  }

  if (!result.ok && isTransientCrashResult(result)) {
    return mk(true, 'transient_crash', 'transient_crash', {
      backoffMs: computeTransientCrashDelayMs(randomFn),
    });
  }

  if (result.ok && !hasResponse) {
    return mk(true, 'empty_response', 'empty_response');
  }

  return mk(false, 'none', result.ok ? 'ok' : 'non_retryable_error');
}

/**
 * Enforce the single shared recovery budget (`<= 1` retry across all recoverable categories).
 * `idle_stall` additionally honors `maxStallRetries` (`Math.min(maxRecoveryRetries, maxStallRetries)`).
 */
export function evaluateTurnRecovery({
  classification,
  retriesUsed = 0,
  maxRecoveryRetries = DEFAULT_MAX_RECOVERY_RETRIES,
  maxStallRetries = DEFAULT_ACP_MAX_STALL_RETRIES,
} = {}) {
  const category = classification?.category || 'none';
  if (!classification || !classification.recoverable) {
    return {
      allowed: false,
      reason: classification?.reason || 'not_recoverable',
      category,
      backoffMs: 0,
      maxRetries: 0,
    };
  }

  const recoveryLimit = parseNonNegativeNumber(maxRecoveryRetries, DEFAULT_MAX_RECOVERY_RETRIES, {
    integer: true,
  });
  const effectiveLimit =
    category === 'idle_stall'
      ? Math.min(
          recoveryLimit,
          parseNonNegativeNumber(maxStallRetries, DEFAULT_ACP_MAX_STALL_RETRIES, {
            integer: true,
          })
        )
      : recoveryLimit;

  if (effectiveLimit <= 0) {
    return {
      allowed: false,
      reason: 'retries_disabled',
      category,
      backoffMs: 0,
      maxRetries: 0,
    };
  }

  if (Number(retriesUsed || 0) >= effectiveLimit) {
    return {
      allowed: false,
      reason: 'retry_limit_reached',
      category,
      backoffMs: 0,
      maxRetries: effectiveLimit,
    };
  }

  return {
    allowed: true,
    reason: 'eligible',
    category,
    backoffMs: Number(classification.backoffMs || 0),
    maxRetries: effectiveLimit,
  };
}

function getStageOutputGuidance({ stageKey = '', planScope = '', itemId = '' } = {}) {
  const key = String(stageKey || '').trim().toLowerCase();
  const targetLabel = itemId || 'this item';
  if (key.startsWith('stage-plan-review') || key.startsWith('stage-review')) {
    return 'Using the files and context you already inspected (and only `read_file` or simple whitelisted read-only commands if strictly necessary), immediately output your review starting with `VERDICT: APPROVE` or `VERDICT: CHANGES_REQUESTED` followed by concise bulleted findings.';
  }
  if (key.startsWith('stage-plan-revise')) {
    return planScope === 'agent'
      ? `Immediately output the complete revised Markdown Research & Plan and Proposed Ticket Breakdown for ${targetLabel} addressing the reviewer's blocking findings, using your already-inspected context.`
      : `Immediately output the complete revised Markdown implementation plan for ${targetLabel} addressing the reviewer's blocking findings, using your already-inspected context.`;
  }
  if (key.startsWith('stage-plan')) {
    return planScope === 'agent'
      ? `Immediately output the complete Markdown Research & Plan and Proposed Ticket Breakdown for ${targetLabel} using your already-inspected context (and strictly read-only file reads only if still needed).`
      : `Immediately output the complete, file-exact Markdown implementation plan for ${targetLabel} using your already-inspected context (and strictly read-only file reads only if still needed).`;
  }
  return '';
}

/**
 * Build a guided recovery prompt tailored to the classified failure category and stage context.
 */
export function buildGuidedRecoveryPrompt({
  category = 'empty_response',
  itemId = '',
  stageKey = '',
  stageRole = '',
  readOnly = false,
  planScope = '',
  hasResumeSession = false,
  originalPrompt = '',
  result = null,
  deniedPermissions = [],
  deniedActions = [],
} = {}) {
  if (category === 'idle_stall') {
    return buildStallRecoveryPrompt({
      itemId,
      stageRole,
      idleDurationMs: result?.idleDurationMs,
      lastToolCallTitle: result?.lastToolCallTitle,
      readOnly,
      hasResumeSession,
      originalPrompt,
    });
  }

  const contextLabel = stageRole
    ? `${stageRole}${itemId ? ` for ${itemId}` : ''}`
    : itemId
      ? `task ${itemId}`
      : 'this session';
  const stageHint = getStageOutputGuidance({ stageKey, planScope, itemId });
  const lines = [];

  if (category === 'policy_denied_abort') {
    const policyEntries = (Array.isArray(deniedPermissions) ? deniedPermissions : []).filter(
      (d) => d && (d.decidedBy === POLICY_DECIDED_BY || !d.decidedBy)
    );
    const listToCite = policyEntries.length > 0 ? policyEntries : deniedPermissions || [];

    lines.push(
      `Your previous turn on ${contextLabel} ended abruptly after Handoff's permission policy automatically denied one or more tool calls.`
    );
    if (listToCite.length > 0) {
      lines.push('Auto-denied tool call(s):');
      const seen = new Set();
      for (const entry of listToCite) {
        const label = extractEntryLabel(entry) || 'blocked tool call';
        const rule = String(entry?.policyRule || '').trim();
        const reason = String(entry?.reason || '').trim();
        const key = `${label}|${rule}|${reason}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const parts = [`- \`${label}\``];
        if (rule) parts.push(`policyRule=\`${rule}\``);
        if (reason) parts.push(`reason: ${reason}`);
        lines.push(parts.join(' — '));
        if (seen.size >= 4) break;
      }
    }
    lines.push(
      'Do NOT retry, rephrase, or attempt to bypass any blocked command or tool listed above.'
    );
    if (readOnly) {
      lines.push(
        stageHint ||
          'Continue using only allowed read-only tools (`read_file`, simple whitelisted read-only commands) and your already-inspected context, or stop cleanly and start a line with `NEEDS APPROVAL:` if a blocked operation is genuinely required.'
      );
    } else {
      lines.push(
        'Continue using allowed tools (inspect `git status` / `git diff` if needed to verify workspace state), or stop cleanly and start a line with `NEEDS APPROVAL:` explaining the exact blocked operation if it is genuinely required.'
      );
    }
  } else if (category === 'transient_crash') {
    const crashDetail = formatCrashDetail(result);
    lines.push(
      `Your previous turn on ${contextLabel} terminated unexpectedly (${crashDetail}) and was automatically resumed.`
    );
    if (readOnly) {
      lines.push(
        stageHint ||
          'Continue your read-only analysis/output from where you left off without repeating completed inspection.'
      );
    } else {
      lines.push(
        'First inspect the current git and repository state (`git status`, `git diff`, recent commits) to verify what is already on disk, then continue from where you left off without redoing completed work.'
      );
    }
  } else {
    // empty_response
    const allDenied = [
      ...(Array.isArray(deniedActions) ? deniedActions : []),
      ...(Array.isArray(deniedPermissions) ? deniedPermissions : []),
    ];
    const deniedSummary = formatDeniedSummary(allDenied);
    lines.push(
      `Your previous ${readOnly ? 'read-only ' : ''}${stageRole || 'agent'} turn${itemId ? ` for ${itemId}` : ''} ended with an empty response (for example, after a blocked or denied tool call or an interrupted parallel tool execution).`
    );
    if (deniedSummary) {
      lines.push(
        `Blocked command(s)/tool(s) from the previous turn: ${deniedSummary}. Do NOT re-run those blocked commands or complex compound shell chains.`
      );
    } else if (planScope === 'agent') {
      lines.push(
        'Do NOT run blocked, mutating, or Handoff triage/dispatch CLI commands (propose-create, propose-update, propose-dispatch, dispatch).'
      );
    } else {
      lines.push('Do NOT run blocked, mutating, or complex compound shell commands.');
    }
    lines.push(
      stageHint ||
        (readOnly
          ? 'Using your already-inspected context (and strictly read-only file reads only if still needed), immediately provide your complete response.'
          : 'Inspect `git status` / `git diff` if needed, then immediately provide your complete response or start a line with `NEEDS APPROVAL:` if blocked.')
    );
  }

  if (!hasResumeSession && originalPrompt && String(originalPrompt).trim()) {
    lines.push('', '---', '', 'Original task:', String(originalPrompt).trim());
  }

  return lines.join('\n');
}

/**
 * Build a system `status_change` event when bounded auto-recovery triggers.
 */
export function buildRecoveryStatusEvent({
  category = 'empty_response',
  attempt = 1,
  maxRetries = DEFAULT_MAX_RECOVERY_RETRIES,
  backoffMs = 0,
  result = null,
  deniedPermissions = [],
  externalSessionId = '',
  stageKey = '',
  stageRole = '',
  harness = '',
} = {}) {
  if (category === 'idle_stall') {
    const base = buildStallStatusEvent({
      attempt,
      maxRetries,
      idleDurationMs: result?.idleDurationMs,
      lastToolCallTitle: result?.lastToolCallTitle,
      externalSessionId,
      stageKey,
      stageRole,
      harness,
    });
    return {
      ...base,
      metadata: {
        ...base.metadata,
        turn_recovery: true,
        category: 'idle_stall',
      },
    };
  }

  const scopeLabel = stageRole ? `${stageRole} ` : '';
  const resumeLabel = externalSessionId
    ? `resuming session \`${externalSessionId}\``
    : 'starting a fresh recovery turn';
  const policyRules = Array.from(
    new Set(
      (Array.isArray(deniedPermissions) ? deniedPermissions : [])
        .map((d) => String(d?.policyRule || '').trim())
        .filter(Boolean)
    )
  );
  const deniedSummary = formatDeniedSummary(deniedPermissions);

  let content;
  if (category === 'policy_denied_abort') {
    const deniedClause = deniedSummary ? ` (\`${deniedSummary}\`)` : '';
    const ruleClause = policyRules.length ? ` [${policyRules.join(', ')}]` : '';
    content = `Permission policy auto-denied a tool call${deniedClause}${ruleClause} and the turn ended abruptly. Auto-recovering ${scopeLabel}(retry ${attempt}/${maxRetries}) with guided guidance by ${resumeLabel}.`;
  } else if (category === 'transient_crash') {
    const crashDetail = formatCrashDetail(result);
    const delayLabel = backoffMs > 0 ? ` after ${(backoffMs / 1000).toFixed(1)}s backoff` : '';
    content = `Agent turn crashed unexpectedly (${crashDetail}). Auto-recovering ${scopeLabel}(retry ${attempt}/${maxRetries})${delayLabel} by ${resumeLabel}.`;
  } else {
    const deniedClause = deniedSummary ? ` (blocked: \`${deniedSummary}\`)` : '';
    content = `Agent turn ${scopeLabel}returned empty output${deniedClause}. Auto-recovering (retry ${attempt}/${maxRetries}) by ${resumeLabel}.`;
  }

  return {
    type: 'message',
    senderType: 'system',
    senderName: 'runner',
    kind: 'status_change',
    content,
    metadata: {
      turn_recovery: true,
      category,
      attempt,
      max_retries: maxRetries,
      ...(backoffMs > 0 ? { backoff_ms: backoffMs } : {}),
      ...(policyRules.length ? { policy_rules: policyRules } : {}),
      ...(deniedSummary ? { denied_summary: deniedSummary } : {}),
      ...(externalSessionId ? { external_session_id: externalSessionId } : {}),
      ...(stageKey ? { stage: stageKey } : {}),
      ...(harness ? { harness } : {}),
    },
  };
}

/**
 * Build a system `status_change` event when bounded recovery is exhausted on transient crash or policy-denial abort.
 */
export function buildRecoveryExhaustedEvent({
  category = 'transient_crash',
  retriesUsed = 0,
  maxRetries = DEFAULT_MAX_RECOVERY_RETRIES,
  skipReason = '',
  errorMessage = '',
  stageKey = '',
  stageRole = '',
  harness = '',
  deniedPermissions = [],
} = {}) {
  const scopeLabel = stageRole ? `${stageRole} ` : '';
  const policyRules = Array.from(
    new Set(
      (Array.isArray(deniedPermissions) ? deniedPermissions : [])
        .map((d) => String(d?.policyRule || '').trim())
        .filter(Boolean)
    )
  );
  const content =
    errorMessage ||
    `Turn recovery exhausted for ${scopeLabel}(${category}, retries=${retriesUsed}/${maxRetries}).`;

  return {
    type: 'message',
    senderType: 'system',
    senderName: 'runner',
    kind: 'status_change',
    content,
    metadata: {
      turn_recovery: true,
      recovery_exhausted: true,
      category,
      retries: Number(retriesUsed || 0),
      max_retries: Number(maxRetries || 0),
      ...(skipReason ? { skip_reason: skipReason } : {}),
      ...(policyRules.length ? { policy_rules: policyRules } : {}),
      ...(stageKey ? { stage: stageKey } : {}),
      ...(harness ? { harness } : {}),
    },
  };
}

/**
 * Format an actionable failure diagnostic when a recoverable failure cannot be retried or exhausts its budget.
 */
export function formatRecoveryFailureMessage({
  category = 'empty_response',
  result = null,
  deniedPermissions = [],
  retriesUsed = 0,
  maxRetries = DEFAULT_MAX_RECOVERY_RETRIES,
  skipReason = '',
  stageKey = '',
  stageRole = '',
  harness = '',
} = {}) {
  if (category === 'idle_stall' || result?.stalled) {
    return formatStallFailureMessage({
      idleDurationMs: result?.idleDurationMs,
      lastToolCallTitle: result?.lastToolCallTitle,
      retriesUsed,
      maxRetries,
      skipReason,
      stageRole,
    });
  }

  const hasResponse = Boolean(String(result?.response || '').trim());
  const stopLabel = result?.stopReason || 'end_turn';
  const stagePrefix = stageKey
    ? `Stage ${stageKey}${harness ? ` (${harness})` : ''}`
    : stageRole
      ? `${stageRole} turn`
      : 'Agent turn';
  const deniedSummary = formatDeniedSummary(deniedPermissions);
  const retryPhrase =
    retriesUsed > 0
      ? ` after ${retriesUsed} automatic recovery ${retriesUsed === 1 ? 'attempt' : 'attempts'}`
      : '';

  if (category === 'policy_denied_abort') {
    const blockedClause = deniedSummary ? ` (policy auto-denied: ${deniedSummary})` : '';
    if (!hasResponse && stageKey) {
      return `${stagePrefix} returned empty output (stopReason=${stopLabel})${retryPhrase}${blockedClause}.`;
    }
    return `${stagePrefix} aborted after permission policy auto-denial${blockedClause}${retryPhrase}.`;
  }

  if (category === 'transient_crash') {
    const crashDetail = formatCrashDetail(result);
    return `${stagePrefix} crashed unexpectedly (${crashDetail})${retryPhrase}. Inspect repository state and runner logs before retrying.`;
  }

  // empty_response
  if (stageKey) {
    return `${stagePrefix} returned empty output (stopReason=${stopLabel})${retryPhrase}. Possible cause: blocked/denied tool call or interrupted ACP turn.`;
  }
  return `${stagePrefix} returned empty output (stopReason=${stopLabel})${retryPhrase}.`;
}

/**
 * Build structured `recovery` metadata persisted on session / orchestration completion records.
 */
export function buildRecoveryMeta({
  category = 'none',
  retriesUsed = 0,
  recovered = false,
  skipReason = '',
  backoffMs = 0,
  deniedPermissions = [],
  stageKey = '',
} = {}) {
  const policyDenials = (Array.isArray(deniedPermissions) ? deniedPermissions : [])
    .filter((d) => d && d.decidedBy === POLICY_DECIDED_BY)
    .map((d) => ({
      label: d.label || d.command || d.toolName || 'blocked tool call',
      ...(d.policyRule ? { policy_rule: d.policyRule } : {}),
      ...(d.decidedBy ? { decided_by: d.decidedBy } : {}),
      ...(d.reason ? { reason: d.reason } : {}),
    }));

  return {
    category: category || 'none',
    retries: Number(retriesUsed || 0),
    recovered: Boolean(recovered),
    ...(skipReason ? { reason: skipReason } : {}),
    ...(backoffMs > 0 ? { backoff_ms: backoffMs } : {}),
    ...(stageKey ? { stage: stageKey } : {}),
    ...(policyDenials.length > 0 ? { policy_denials: policyDenials } : {}),
  };
}

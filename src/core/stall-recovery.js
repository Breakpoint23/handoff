export const DEFAULT_ACP_IDLE_TIMEOUT_SECONDS = 600;
export const DEFAULT_ACP_MAX_STALL_RETRIES = 1;

/**
 * Parse a non-negative finite number while explicitly preserving 0.
 */
export function parseNonNegativeNumber(raw, fallback, { integer = false } = {}) {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return fallback;
  if (typeof raw === 'string' && raw.trim() === '') return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return integer ? Math.floor(num) : num;
}

/**
 * Sum token usage objects across multiple attempts or stages.
 */
export function mergeUsage(acc, next) {
  if (!next || typeof next !== 'object') return acc || null;
  if (!acc) {
    return {
      input_tokens: Number(next.input_tokens || 0),
      output_tokens: Number(next.output_tokens || 0),
      thinking_tokens: Number(next.thinking_tokens || 0),
      cache_read_tokens: Number(next.cache_read_tokens || 0),
      total_tokens: Number(next.total_tokens || 0),
    };
  }
  return {
    input_tokens: Number(acc.input_tokens || 0) + Number(next.input_tokens || 0),
    output_tokens: Number(acc.output_tokens || 0) + Number(next.output_tokens || 0),
    thinking_tokens: Number(acc.thinking_tokens || 0) + Number(next.thinking_tokens || 0),
    cache_read_tokens: Number(acc.cache_read_tokens || 0) + Number(next.cache_read_tokens || 0),
    total_tokens: Number(acc.total_tokens || 0) + Number(next.total_tokens || 0),
  };
}

/**
 * Aggregate a prior turn attempt result with a subsequent recovery attempt result,
 * preserving externalSessionId, usage, deniedActions, and ACP deniedPermissions.
 */
export function mergeRecoveryAttemptResults(prevRes, nextRes, { reason = '' } = {}) {
  if (!prevRes) return nextRes;
  if (!nextRes) return prevRes;

  const prevExtId = String(prevRes.externalSessionId || prevRes.conversationId || '').trim();
  const nextExtId = String(nextRes.externalSessionId || nextRes.conversationId || '').trim();
  const resolvedExtId = nextExtId || prevExtId;

  const totalDurationMs = Number(prevRes.durationMs || 0) + Number(nextRes.durationMs || 0);
  const totalTurns = Number(prevRes.numTurns || 0) + Number(nextRes.numTurns || 0);
  const prevDeniedActions = Array.isArray(prevRes.deniedActions) ? prevRes.deniedActions : [];
  const nextDeniedActions = Array.isArray(nextRes.deniedActions) ? nextRes.deniedActions : [];
  const prevDeniedPermissions = Array.isArray(prevRes.deniedPermissions)
    ? prevRes.deniedPermissions
    : [];
  const nextDeniedPermissions = Array.isArray(nextRes.deniedPermissions)
    ? nextRes.deniedPermissions
    : [];
  const nextResp = String(nextRes.response || '');
  const prevResp = String(prevRes.response || '');
  const prevRecoveryRetries = Number(prevRes.recoveryRetries || prevRes.stallRetries || 0);
  const prevStallRetries = Number(prevRes.stallRetries || 0);
  const isStallRetry = String(reason || '').trim().toLowerCase() === 'idle_stall';

  return {
    ...nextRes,
    externalSessionId: resolvedExtId,
    conversationId: resolvedExtId,
    model: String(nextRes.model || prevRes.model || '').trim(),
    reasoningEffort: String(nextRes.reasoningEffort || prevRes.reasoningEffort || '').trim(),
    usage: mergeUsage(prevRes.usage, nextRes.usage),
    numTurns: totalTurns,
    durationMs: totalDurationMs,
    durationSeconds: totalDurationMs / 1000,
    deniedActions: prevDeniedActions.concat(nextDeniedActions),
    deniedPermissions: prevDeniedPermissions.concat(nextDeniedPermissions),
    response: nextResp.trim() ? nextResp : prevResp,
    logFile: nextRes.logFile || prevRes.logFile || '',
    recoveryRetries: prevRecoveryRetries + 1,
    stallRetries: isStallRetry ? prevStallRetries + 1 : prevStallRetries,
  };
}

/**
 * Aggregate a stalled attempt result with a subsequent recovery attempt result,
 * preserving prior externalSessionId if the recovery attempt omitted one.
 */
export function mergeStallAttemptResults(prevRes, nextRes) {
  return mergeRecoveryAttemptResults(prevRes, nextRes, { reason: 'idle_stall' });
}

/**
 * Determine whether a stalled ACP turn is eligible for bounded auto-resume.
 */
export function canAutoResumeStall({
  result,
  cancelled = false,
  action = '',
  isEphemeralAsk = false,
  retriesUsed = 0,
  maxStallRetries = DEFAULT_ACP_MAX_STALL_RETRIES,
} = {}) {
  if (!result || !result.stalled) {
    return { allowed: false, reason: 'not_stalled' };
  }
  if (cancelled) {
    return { allowed: false, reason: 'cancelled' };
  }
  if (isEphemeralAsk) {
    return { allowed: false, reason: 'ephemeral_ask' };
  }
  if (String(action || '').trim().toLowerCase() === 'merge') {
    return { allowed: false, reason: 'merge_action' };
  }
  const limit = parseNonNegativeNumber(maxStallRetries, DEFAULT_ACP_MAX_STALL_RETRIES, {
    integer: true,
  });
  if (limit <= 0) {
    return { allowed: false, reason: 'retries_disabled' };
  }
  if (Number(retriesUsed || 0) >= limit) {
    return { allowed: false, reason: 'retry_limit_reached' };
  }
  return { allowed: true, reason: 'eligible' };
}

/**
 * Format an idle duration in ms into a compact human-readable label.
 */
export function formatIdleDuration(idleDurationMs) {
  const ms = Math.max(0, Number(idleDurationMs) || 0);
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

/**
 * Build a concise recovery prompt after an ACP idle-stall restart.
 */
export function buildStallRecoveryPrompt({
  itemId = '',
  stageRole = '',
  idleDurationMs = 0,
  lastToolCallTitle = '',
  readOnly = false,
  hasResumeSession = false,
  originalPrompt = '',
} = {}) {
  const dur = formatIdleDuration(idleDurationMs);
  const contextLabel = stageRole
    ? `${stageRole}${itemId ? ` for ${itemId}` : ''}`
    : itemId
      ? `task ${itemId}`
      : 'this session';
  const toolClause = lastToolCallTitle ? ` (last tool call: "${lastToolCallTitle}")` : '';

  const lines = [
    `Your previous ACP turn on ${contextLabel} stalled with no activity for ${dur}${toolClause} and was automatically restarted.`,
  ];

  if (readOnly) {
    lines.push(
      'Continue your read-only analysis/output from where you left off without redoing already completed inspection or hanging on long-running commands.'
    );
  } else {
    lines.push(
      'First inspect the current git and repository state (`git status`, `git diff`, recent commits) to see what is already done on disk, then continue from where you left off without redoing completed work or leaving commands hung.'
    );
  }

  if (!hasResumeSession && originalPrompt && String(originalPrompt).trim()) {
    lines.push('', 'Original task context:', String(originalPrompt).trim());
  }

  return lines.join('\n');
}

/**
 * Build a system `status_change` chat event when bounded auto-resume triggers.
 */
export function buildStallStatusEvent({
  attempt = 1,
  maxRetries = DEFAULT_ACP_MAX_STALL_RETRIES,
  idleDurationMs = 0,
  lastToolCallTitle = '',
  externalSessionId = '',
  stageKey = '',
  stageRole = '',
  harness = '',
} = {}) {
  const dur = formatIdleDuration(idleDurationMs);
  const scopeLabel = stageRole ? `${stageRole} ` : '';
  const toolLabel = lastToolCallTitle ? ` while running \`${lastToolCallTitle}\`` : '';
  const resumeLabel = externalSessionId
    ? `resuming session \`${externalSessionId}\``
    : 'starting a fresh recovery turn';
  const content = `ACP idle watchdog detected a stall (${dur} without updates${toolLabel}). Auto-recovering ${scopeLabel}(retry ${attempt}/${maxRetries}) by ${resumeLabel}.`;

  return {
    type: 'message',
    senderType: 'system',
    senderName: 'runner',
    kind: 'status_change',
    content,
    metadata: {
      stall_recovery: true,
      attempt,
      max_retries: maxRetries,
      idle_duration_ms: Math.max(0, Number(idleDurationMs) || 0),
      ...(lastToolCallTitle ? { last_tool_call: lastToolCallTitle } : {}),
      ...(externalSessionId ? { external_session_id: externalSessionId } : {}),
      ...(stageKey ? { stage: stageKey } : {}),
      ...(harness ? { harness } : {}),
    },
  };
}

/**
 * Format an actionable failure diagnostic when a stalled turn cannot be auto-recovered
 * or stalls again after bounded retries.
 */
export function formatStallFailureMessage({
  idleDurationMs = 0,
  lastToolCallTitle = '',
  retriesUsed = 0,
  maxRetries = DEFAULT_ACP_MAX_STALL_RETRIES,
  skipReason = '',
  stageRole = '',
} = {}) {
  const dur = formatIdleDuration(idleDurationMs);
  const scopeLabel = stageRole ? `${stageRole} ACP turn` : 'ACP turn';
  const toolClause = lastToolCallTitle ? ` (last tool call: "${lastToolCallTitle}")` : '';

  if (skipReason === 'merge_action') {
    return `${scopeLabel} stalled with no updates for ${dur}${toolClause}. Auto-retry is disabled for \`action=merge\` sessions so partial git push/PR/merge state can be verified manually before retrying.`;
  }
  if (skipReason === 'ephemeral_ask') {
    return `${scopeLabel} stalled with no updates for ${dur}${toolClause}. Ephemeral read-only ask sessions are not auto-retried.`;
  }
  if (retriesUsed > 0) {
    return `${scopeLabel} stalled again after ${retriesUsed} automatic recovery ${retriesUsed === 1 ? 'attempt' : 'attempts'} (no updates for ${dur}${toolClause}). Inspect repository state and runner logs before resuming manually.`;
  }
  if (skipReason === 'retries_disabled' || Number(maxRetries) <= 0) {
    return `${scopeLabel} stalled with no updates for ${dur}${toolClause} (auto-resume disabled: maxStallRetries=0). Inspect runner logs before resuming manually.`;
  }
  return `${scopeLabel} stalled with no updates for ${dur}${toolClause}. Inspect repository state and runner logs before resuming manually.`;
}

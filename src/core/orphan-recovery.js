/**
 * Bounded Auto-Resume (Max 1) for Strictly Read-Only Orphaned Sessions (FEAT-089).
 *
 * Invoked ONLY after `store.completeSession()` succeeds with `!closed.alreadyFinal`
 * from either the dead-runner watchdog (`session-watchdog.js`) or heartbeat
 * `bootChanged` orphan reconciliation (`routes/runner-api.js`).
 */

import { isEphemeralAskSession } from './agent-bus.js';

const READ_ONLY_RESUME_ACTIONS = new Set(['plan', 'message']);
const ACTIVE_SESSION_STATUSES = Object.freeze(['queued', 'running', 'waiting_approval']);
const MAX_ORPHAN_REQUEUE_COUNT = 1;

const STRIP_META_KEYS = new Set([
  'orphan_reconciled',
  'stale_runner',
  'stale_runner_id',
  'stale_runner_last_heartbeat_at',
  'orphan_requeue_count',
  'resumed_from_session_id',
  'orphan_resume_reason',
  'model_source',
  'explicit_model',
  'effort_source',
  'explicit_effort',
  'quota_alert',
  'delivery_policy',
  'deliveryPolicy',
]);

function normalizeMetadata(raw) {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function buildPreservedMetadata(meta) {
  const preserved = {};
  for (const [key, value] of Object.entries(meta)) {
    if (!STRIP_META_KEYS.has(key)) {
      preserved[key] = value;
    }
  }
  return preserved;
}

/**
 * Re-queue an orphaned strictly read-only session at most once (`orphan_requeue_count < 1`).
 * Fail-closed across all eligibility guards and error-isolated so recovery issues
 * never abort watchdog ticks or runner heartbeats.
 */
export async function maybeRequeueOrphanedReadOnlySession({
  store,
  hub = null,
  session,
  reason = 'orphan_reconciled',
  enabled = false,
  logger = console,
} = {}) {
  if (enabled !== true) {
    return { requeued: false, reason: 'disabled' };
  }
  if (
    !store ||
    typeof store.listSessions !== 'function' ||
    typeof store.enqueueSession !== 'function'
  ) {
    return { requeued: false, reason: 'store_unsupported' };
  }
  if (!session || typeof session !== 'object') {
    return { requeued: false, reason: 'invalid_session' };
  }
  if (!session.id || !session.item_id) {
    return { requeued: false, reason: 'missing_identifiers' };
  }
  if (session.parent_session_id) {
    return { requeued: false, reason: 'child_session' };
  }
  if (session.sandbox !== true) {
    return { requeued: false, reason: 'not_sandboxed' };
  }

  const action = String(session.action || '').trim().toLowerCase();
  if (!READ_ONLY_RESUME_ACTIONS.has(action)) {
    return { requeued: false, reason: 'action_not_read_only' };
  }
  if (session.cancel_requested) {
    return { requeued: false, reason: 'cancel_requested' };
  }
  if (isEphemeralAskSession(session)) {
    return { requeued: false, reason: 'ephemeral_ask' };
  }

  const meta = normalizeMetadata(session.metadata);
  if (String(meta.bus_kind || '').trim()) {
    return { requeued: false, reason: 'bus_session' };
  }
  if (meta.is_failure_triage) {
    return { requeued: false, reason: 'failure_triage' };
  }
  const qaMode = String(meta.qa_mode ?? meta.qaMode ?? '').trim().toLowerCase();
  if (qaMode === 'bug-hunt') {
    return { requeued: false, reason: 'qa_bug_hunt' };
  }

  const rawCount = meta.orphan_requeue_count;
  const requeueCount =
    rawCount === undefined || rawCount === null || rawCount === ''
      ? 0
      : typeof rawCount === 'boolean'
        ? Number.NaN
        : Number(rawCount);
  if (
    !Number.isFinite(requeueCount) ||
    requeueCount < 0 ||
    requeueCount >= MAX_ORPHAN_REQUEUE_COUNT
  ) {
    return { requeued: false, reason: 'retry_budget_exhausted' };
  }

  const normalizedReason = String(reason || 'orphan_reconciled').trim() || 'orphan_reconciled';

  try {
    const activeLists = await Promise.all(
      ACTIVE_SESSION_STATUSES.map((status) =>
        store.listSessions({
          itemId: session.item_id,
          status,
          parentOnly: true,
          limit: 5,
        })
      )
    );
    const hasNewerActive = activeLists.some(
      (list) =>
        Array.isArray(list) &&
        list.some((s) => s && String(s.id) !== String(session.id) && !s.parent_session_id)
    );
    if (hasNewerActive) {
      return { requeued: false, reason: 'active_session_exists' };
    }

    const preservedSafeMeta = buildPreservedMetadata(meta);
    const requeued = await store.enqueueSession({
      itemId: session.item_id,
      action,
      message: session.user_message || '',
      harness: session.harness || '',
      model: session.model || '',
      reasoningEffort: session.reasoning_effort || '',
      mode: session.mode || 'auto',
      targetRunnerId: session.target_runner_id || '',
      sandbox: true,
      skipUserMessage: true,
      skipSupersede: true,
      metadata: {
        ...preservedSafeMeta,
        orphan_requeue_count: requeueCount + 1,
        resumed_from_session_id: session.id,
        orphan_resume_reason: normalizedReason,
      },
    });

    if (!requeued || !requeued.session) {
      return { requeued: false, reason: 'enqueue_failed' };
    }

    const reasonLabel =
      normalizedReason === 'runner_restart'
        ? 'runner restart'
        : normalizedReason === 'stale_runner_watchdog'
          ? 'stale runner timeout'
          : 'runner interruption';
    const actionLabel = action === 'plan' ? 'Research & Plan' : 'read-only Advisor';
    const noticeText = `Auto-resuming interrupted ${actionLabel} turn after ${reasonLabel} (attempt 1 of ${MAX_ORPHAN_REQUEUE_COUNT}).`;

    const noticeMsg =
      typeof store.addMessage === 'function'
        ? await store.addMessage({
            itemId: session.item_id,
            sessionId: requeued.session.id,
            senderType: 'system',
            senderName: 'Handoff',
            kind: 'status_change',
            content: noticeText,
            metadata: {
              status: 'queued',
              orphan_auto_resumed: true,
              resumed_from_session_id: session.id,
              orphan_requeue_count: requeueCount + 1,
              reason: normalizedReason,
            },
            skipSupersede: true,
          })
        : null;

    if (noticeMsg) {
      hub?.emitItem(session.item_id, 'message', { message: noticeMsg });
    }
    hub?.emitItem(session.item_id, 'session_update', { session: requeued.session });
    hub?.emitGlobal('item_updated', { itemId: session.item_id });
    hub?.emitGlobal('runner_updated', {
      runnerId: session.runner_id || null,
      sessionId: requeued.session.id,
      resumedFromSessionId: session.id,
      reason: 'orphan_auto_resumed',
    });

    return {
      requeued: true,
      session: requeued.session,
      message: noticeMsg,
      reason: normalizedReason,
    };
  } catch (err) {
    logger?.error?.(
      `[orphan-recovery] Failed to auto-resume orphaned session ${session.id}: ${err?.message || String(err)}`
    );
    return {
      requeued: false,
      reason: 'error',
      error: err?.message || String(err),
    };
  }
}

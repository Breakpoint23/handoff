/**
 * Dead-Runner Orphan Session Watchdog (FEAT-087).
 *
 * Reconciles stuck top-level `running` / `waiting_approval` sessions whose
 * assigned runner stopped heartbeating beyond the stale threshold (default 180s,
 * strictly >= the 90s runner offline threshold). Invoked inside the existing
 * `runnerLivenessTimer` tick in `src/server.js` (no duplicate server interval).
 */

import { maybeRequeueOrphanedReadOnlySession } from './orphan-recovery.js';

const DEFAULT_STALE_RUNNER_SECONDS = 180;
const MIN_STALE_RUNNER_SECONDS = 90;

export function resolveStaleRunnerThresholdMs({
  env = process.env,
  staleRunnerSeconds = undefined,
} = {}) {
  const raw =
    staleRunnerSeconds !== undefined && staleRunnerSeconds !== null && String(staleRunnerSeconds).trim() !== ''
      ? staleRunnerSeconds
      : env?.HANDOFF_STALE_RUNNER_SECONDS;

  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed)) {
      return Math.max(MIN_STALE_RUNNER_SECONDS, parsed) * 1000;
    }
  }
  return DEFAULT_STALE_RUNNER_SECONDS * 1000;
}

export async function reconcileStaleRunnerSessions({
  store,
  hub = null,
  notifyPermissionWaiters = () => {},
  notifySessionWaiters = () => {},
  staleThresholdMs = DEFAULT_STALE_RUNNER_SECONDS * 1000,
  orphanAutoResumeEnabled = false,
  nowFn = () => Date.now(),
  logger = console,
} = {}) {
  const summary = { scanned: 0, reconciled: 0, skipped: 0, errors: 0 };
  if (
    !store ||
    typeof store.listStaleRunnerSessions !== 'function' ||
    typeof store.completeSession !== 'function'
  ) {
    return summary;
  }

  const parsedThreshold = Number(staleThresholdMs);
  const effectiveThresholdMs =
    Number.isFinite(parsedThreshold) && parsedThreshold > 0
      ? parsedThreshold
      : DEFAULT_STALE_RUNNER_SECONDS * 1000;
  const nowMs = Number(nowFn());
  if (!Number.isFinite(nowMs)) return summary;

  const staleBefore = new Date(nowMs - Math.max(1, effectiveThresholdMs)).toISOString();
  const staleSessions = await store.listStaleRunnerSessions({ staleBefore });
  if (!Array.isArray(staleSessions) || staleSessions.length === 0) {
    return summary;
  }

  summary.scanned = staleSessions.length;
  const staleSeconds = Math.max(1, Math.round(effectiveThresholdMs / 1000));

  for (const s of staleSessions) {
    // Defense-in-depth: strictly top-level running/waiting_approval sessions assigned to a runner
    if (
      !s ||
      s.parent_session_id ||
      !s.runner_id ||
      (s.status !== 'running' && s.status !== 'waiting_approval')
    ) {
      summary.skipped += 1;
      continue;
    }

    const finalStatus = s.cancel_requested ? 'cancelled' : 'failed';
    const exitCode = s.cancel_requested ? 0 : 1;
    const runnerLabel = s.runner_name || s.runner_id;
    const reasonText = s.cancel_requested
      ? `Orphaned session reconciled as cancelled (runner "${runnerLabel}" stopped heartbeating for over ${staleSeconds}s).`
      : `Session automatically closed after runner "${runnerLabel}" went silent (no heartbeat for over ${staleSeconds}s).`;

    try {
      const closed = await store.completeSession(s.id, {
        status: finalStatus,
        exitCode,
        metadata: {
          orphan_reconciled: true,
          stale_runner: true,
          stale_runner_id: s.runner_id,
          stale_runner_last_heartbeat_at: s.runner_last_heartbeat_at || null,
        },
      });
      if (!closed || closed.alreadyFinal) {
        summary.skipped += 1;
        continue;
      }

      notifyPermissionWaiters(null, s.id);
      notifySessionWaiters(s.id);

      const msg =
        typeof store.addMessage === 'function'
          ? await store.addMessage({
              itemId: s.item_id,
              sessionId: s.id,
              senderType: 'system',
              senderName: 'Handoff',
              kind: 'status_change',
              content: reasonText,
              metadata: {
                status: finalStatus,
                orphan_reconciled: true,
                stale_runner: true,
                runner_id: s.runner_id,
              },
            })
          : null;

      if (msg) hub?.emitItem(s.item_id, 'message', { message: msg });
      hub?.emitItem(s.item_id, 'session_update', { session: closed });
      hub?.emitGlobal('item_updated', { itemId: s.item_id });
      hub?.emitGlobal('runner_updated', {
        runnerId: s.runner_id,
        sessionId: s.id,
        reason: 'stale_runner_watchdog',
      });
      summary.reconciled += 1;

      await maybeRequeueOrphanedReadOnlySession({
        store,
        hub,
        session: {
          ...s,
          cancel_requested: Boolean(s.cancel_requested || closed.cancel_requested),
        },
        reason: 'stale_runner_watchdog',
        enabled: orphanAutoResumeEnabled === true,
        logger,
      });
    } catch (err) {
      summary.errors += 1;
      logger?.error?.(
        `[watchdog] Failed to reconcile stale-runner session ${s.id}: ${err?.message || String(err)}`
      );
    }
  }

  return summary;
}

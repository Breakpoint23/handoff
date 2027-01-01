import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_LOG_RETENTION_DAYS,
  DEFAULT_LOG_MAX_FILES,
  pruneOldRunnerLogs,
  listPrunableBranches,
} from './git-hygiene.js';
import { pruneOrphanedWorktrees } from './worktree-manager.js';
import { runDoctor } from './doctor.js';

/**
 * Deterministic Jittered Runner Utility Scheduler (FEAT-087).
 *
 * Zero-dependency background job scheduler for the Handoff host runner:
 * - Full-jitter intervals (AWS Builders' Library pattern) deterministic under injected `randomFn`
 * - Per-job single-flight `inFlight` overlap lock
 * - Isolated error handling so one failing job never crashes sibling jobs or the runner
 * - Clean `stop()` timer teardown with `.unref()` handles
 * - Structured status snapshots reported via heartbeat `capabilities.utilities`
 */

export const DEFAULT_DOCTOR_INTERVAL_MS = 30 * 60 * 1000;

const VALID_JOB_STATUSES = new Set(['ok', 'pass', 'warn', 'fail', 'error', 'skipped']);

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  if (n >= 1) return 1;
  return n;
}

function computeFullJitterDelayMs(intervalMs, minDelayMs, randomFn) {
  const safeInterval = Math.max(1, Math.floor(Number(intervalMs) || 1));
  const safeMin = Math.max(0, Math.min(safeInterval, Math.floor(Number(minDelayMs) || 0)));
  const span = safeInterval - safeMin;
  if (span <= 0) return safeMin;
  const r = clamp01(typeof randomFn === 'function' ? randomFn() : Math.random());
  return safeMin + Math.floor(r * span);
}

export function createUtilityScheduler({
  nowFn = () => Date.now(),
  randomFn = Math.random,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  logger = console,
} = {}) {
  const jobs = new Map();
  let running = false;

  function clearJobTimer(job) {
    if (job.timer !== null) {
      clearTimeoutFn(job.timer);
      job.timer = null;
    }
    job.nextRunAt = null;
  }

  function scheduleNext(job) {
    clearJobTimer(job);
    if (!running || !job.enabled) return null;
    const delayMs = computeFullJitterDelayMs(job.intervalMs, job.minDelayMs, randomFn);
    const nowMs = Number(nowFn());
    job.nextRunAt = Number.isFinite(nowMs) ? new Date(nowMs + delayMs).toISOString() : null;
    job.timer = setTimeoutFn(() => {
      job.timer = null;
      job.nextRunAt = null;
      void runJob(job.id, { reason: 'scheduled', reschedule: true });
    }, delayMs);
    if (job.timer && typeof job.timer.unref === 'function') {
      job.timer.unref();
    }
    return delayMs;
  }

  function registerJob({ id, intervalMs, minDelayMs = 0, run, enabled = true } = {}) {
    const cleanId = String(id || '').trim();
    if (!cleanId) {
      throw new Error('Utility job requires a non-empty string id.');
    }
    if (typeof run !== 'function') {
      throw new Error(`Utility job "${cleanId}" requires a run function.`);
    }
    const parsedInterval = Number(intervalMs);
    if (!Number.isFinite(parsedInterval) || parsedInterval <= 0) {
      throw new Error(`Utility job "${cleanId}" requires a positive intervalMs.`);
    }
    const safeIntervalMs = Math.max(1, Math.floor(parsedInterval));
    const safeMinDelayMs = Math.max(0, Math.min(safeIntervalMs, Math.floor(Number(minDelayMs) || 0)));

    const existing = jobs.get(cleanId);
    if (existing) {
      clearJobTimer(existing);
    }

    const job = {
      id: cleanId,
      intervalMs: safeIntervalMs,
      minDelayMs: safeMinDelayMs,
      run,
      enabled: Boolean(enabled),
      inFlight: false,
      timer: null,
      lastRunAt: null,
      lastDurationMs: null,
      lastStatus: 'idle',
      lastError: null,
      lastSummary: null,
      nextRunAt: null,
      runCount: 0,
      errorCount: 0,
    };
    jobs.set(cleanId, job);

    if (running && job.enabled) {
      scheduleNext(job);
    }
    return cleanId;
  }

  async function runJob(id, { reason = 'manual', reschedule = false } = {}) {
    const cleanId = String(id || '').trim();
    const job = jobs.get(cleanId);
    if (!job) {
      return { ok: false, skipped: true, reason: 'not_found' };
    }
    if (job.inFlight) {
      if (reschedule && running && job.enabled && job.timer === null) {
        scheduleNext(job);
      }
      return { ok: false, skipped: true, reason: 'in_flight' };
    }

    job.inFlight = true;
    const startMs = Number(nowFn());
    try {
      const result = await job.run({ id: job.id, reason, nowMs: startMs });
      const endMs = Number(nowFn());
      job.lastRunAt = Number.isFinite(endMs) ? new Date(endMs).toISOString() : new Date().toISOString();
      job.lastDurationMs =
        Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : 0;
      job.runCount += 1;

      const rawStatus =
        result && typeof result === 'object' ? String(result.status || '').trim().toLowerCase() : '';
      if (rawStatus && VALID_JOB_STATUSES.has(rawStatus)) {
        job.lastStatus = rawStatus === 'pass' ? 'ok' : rawStatus;
      } else if (result && typeof result === 'object' && result.ok === false) {
        job.lastStatus = 'error';
      } else {
        job.lastStatus = 'ok';
      }
      if (job.lastStatus === 'error') {
        job.errorCount += 1;
      }
      job.lastError =
        result && typeof result === 'object' && result.error ? String(result.error) : null;
      job.lastSummary =
        result && typeof result === 'object' && result.summary !== undefined
          ? result.summary
          : result ?? null;

      return {
        ok: job.lastStatus !== 'error',
        status: job.lastStatus,
        summary: job.lastSummary,
        durationMs: job.lastDurationMs,
      };
    } catch (err) {
      const endMs = Number(nowFn());
      const message = err?.message || String(err);
      job.lastRunAt = Number.isFinite(endMs) ? new Date(endMs).toISOString() : new Date().toISOString();
      job.lastDurationMs =
        Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : 0;
      job.runCount += 1;
      job.errorCount += 1;
      job.lastStatus = 'error';
      job.lastError = message;
      logger?.error?.(
        `[utility-scheduler] Job "${job.id}" failed (non-fatal): ${message}`
      );
      return {
        ok: false,
        status: 'error',
        error: message,
        durationMs: job.lastDurationMs,
      };
    } finally {
      job.inFlight = false;
      if (reschedule && running && job.enabled && job.timer === null) {
        scheduleNext(job);
      }
    }
  }

  function start() {
    if (running) return;
    running = true;
    for (const job of jobs.values()) {
      if (job.enabled) {
        scheduleNext(job);
      }
    }
  }

  function stop() {
    running = false;
    for (const job of jobs.values()) {
      clearJobTimer(job);
    }
  }

  function getSnapshot() {
    const nowMs = Number(nowFn());
    return {
      running,
      updatedAt: Number.isFinite(nowMs) ? new Date(nowMs).toISOString() : new Date().toISOString(),
      jobs: Array.from(jobs.values()).map((job) => ({
        id: job.id,
        intervalMs: job.intervalMs,
        enabled: job.enabled,
        inFlight: job.inFlight,
        lastRunAt: job.lastRunAt,
        lastDurationMs: job.lastDurationMs,
        lastStatus: job.lastStatus,
        lastError: job.lastError,
        lastSummary: job.lastSummary,
        nextRunAt: job.nextRunAt,
        runCount: job.runCount,
        errorCount: job.errorCount,
      })),
    };
  }

  return {
    registerJob,
    runJob,
    start,
    stop,
    getSnapshot,
  };
}

/**
 * Built-in zero-token utility job wrapping `src/core/git-hygiene.js` and
 * `src/core/worktree-manager.js`:
 * prunes old per-session runner logs (when `!dryRun`), performs a read-only
 * count of safely prunable merged branches across mapped local repositories,
 * and sweeps stale/orphaned managed worktrees when configured.
 */
export function createGitHygieneJob({
  logsDir,
  maxAgeDays = DEFAULT_LOG_RETENTION_DAYS,
  maxFiles = DEFAULT_LOG_MAX_FILES,
  worktreeRoot = '',
  getActiveSessionIds = () => [],
  getActiveBranches = () => [],
  getOpenItemBranches = () => [],
  getRepoEntries = () => [],
  dryRun = false,
  pruneLogsFn = pruneOldRunnerLogs,
  listPrunableBranchesFn = listPrunableBranches,
  pruneWorktreesFn = pruneOrphanedWorktrees,
  logger = console,
} = {}) {
  return async function runGitHygieneJob() {
    let logsDeleted = 0;
    let freedBytes = 0;
    let logsScanned = 0;

    const rawActiveIds = typeof getActiveSessionIds === 'function' ? getActiveSessionIds() : [];
    const activeIds = Array.isArray(rawActiveIds) ? rawActiveIds : [];

    if (!dryRun && typeof pruneLogsFn === 'function') {
      const res = await pruneLogsFn({
        logsDir,
        maxAgeDays,
        maxFiles,
        activeSessionIds: activeIds,
        apply: true,
      });
      logsDeleted = Array.isArray(res?.deleted) ? res.deleted.length : 0;
      freedBytes = Number(res?.freedBytes || 0);
      logsScanned = Number(res?.scanned || 0);
      if (logsDeleted > 0) {
        logger?.log?.(
          `[runner] Pruned ${logsDeleted} old runner log(s) from ${logsDir} (freed ${freedBytes} bytes)`
        );
      }
    }

    let reposChecked = 0;
    let prunableBranches = 0;
    let reposWithPrunableBranches = 0;
    let worktreeSwept = false;
    let worktreesRemoved = 0;
    let worktreesWouldRemove = 0;
    let worktreesSkippedDirty = 0;

    const rawEntries = typeof getRepoEntries === 'function' ? getRepoEntries() : [];
    const seenPaths = new Set();

    for (const entry of Array.isArray(rawEntries) ? rawEntries : []) {
      const cwd = String(entry?.cwd || '').trim();
      const slug = String(entry?.slug || '').trim();
      if (!cwd || slug === 'general' || seenPaths.has(cwd)) continue;
      seenPaths.add(cwd);

      if (typeof listPrunableBranchesFn === 'function') {
        // Skip spawning git on non-repo directories when using the default real git inspector
        if (listPrunableBranchesFn !== listPrunableBranches || fs.existsSync(path.join(cwd, '.git'))) {
          try {
            const branchRes = await listPrunableBranchesFn({
              cwd,
              targetBranch: entry?.targetBranch || '',
            });
            if (branchRes?.ok) {
              reposChecked += 1;
              const count = Array.isArray(branchRes.prunable) ? branchRes.prunable.length : 0;
              if (count > 0) {
                prunableBranches += count;
                reposWithPrunableBranches += 1;
              }
            }
          } catch {
            // Non-fatal read-only repo hygiene inspection
          }
        }
      }

      const effectiveWorktreeRoot = String(entry?.worktreeRoot || worktreeRoot || '').trim();
      const shouldSweepWorktrees =
        typeof pruneWorktreesFn === 'function' &&
        (Boolean(effectiveWorktreeRoot) || pruneWorktreesFn !== pruneOrphanedWorktrees);

      if (shouldSweepWorktrees) {
        if (pruneWorktreesFn !== pruneOrphanedWorktrees || fs.existsSync(path.join(cwd, '.git'))) {
          try {
            const rawActiveBranches =
              typeof getActiveBranches === 'function' ? getActiveBranches(entry) : [];
            const rawOpenBranches =
              typeof getOpenItemBranches === 'function' ? getOpenItemBranches(entry) : [];
            const wtRes = await pruneWorktreesFn({
              mainRepoCwd: cwd,
              worktreeRoot: effectiveWorktreeRoot,
              projectSlug: slug,
              targetBranch: entry?.targetBranch || '',
              activeSessionIds: activeIds,
              activeBranches: Array.isArray(rawActiveBranches) ? rawActiveBranches : [],
              openItemBranches: Array.isArray(rawOpenBranches) ? rawOpenBranches : [],
              dryRun: Boolean(dryRun),
            });
            worktreeSwept = true;
            const removedCount = Array.isArray(wtRes?.removed) ? wtRes.removed.length : 0;
            const wouldRemoveCount = Array.isArray(wtRes?.wouldRemove) ? wtRes.wouldRemove.length : 0;
            const dirtyCount = Array.isArray(wtRes?.skippedDirty) ? wtRes.skippedDirty.length : 0;
            worktreesRemoved += removedCount;
            worktreesWouldRemove += wouldRemoveCount;
            worktreesSkippedDirty += dirtyCount;
            if (removedCount > 0) {
              logger?.log?.(
                `[runner] Pruned ${removedCount} orphaned worktree(s) for ${slug || cwd}`
              );
            }
          } catch {
            // Non-fatal orphan worktree sweep
          }
        }
      }
    }

    const summary = {
      dryRun: Boolean(dryRun),
      logsScanned,
      logsDeleted,
      freedBytes,
      reposChecked,
      prunableBranches,
      reposWithPrunableBranches,
    };
    if (worktreeSwept) {
      summary.worktreesRemoved = worktreesRemoved;
      summary.worktreesWouldRemove = worktreesWouldRemove;
      summary.worktreesSkippedDirty = worktreesSkippedDirty;
    }

    return {
      ok: true,
      status: prunableBranches > 0 || worktreesSkippedDirty > 0 ? 'warn' : 'ok',
      summary,
    };
  };
}

/**
 * Built-in zero-token utility job directly reusing `runDoctor()` from `src/core/doctor.js`
 * with `skipSsh: true` and compact pass/warn/fail summary telemetry.
 */
export function createRunnerDoctorJob({
  getConfig,
  runDoctorFn = runDoctor,
  fetchFn = globalThis.fetch,
  logsDir = null,
  registry = null,
  timeoutMs = 5000,
} = {}) {
  return async function runRunnerDoctorJob() {
    const config = typeof getConfig === 'function' ? getConfig() : null;
    const report = await runDoctorFn({
      config,
      skipSsh: true,
      timeoutMs,
      fetchFn,
      logsDir,
      registry,
    });
    const checks = Array.isArray(report?.checks) ? report.checks : [];
    const pass = Number(report?.summary?.pass ?? checks.filter((c) => c.status === 'pass').length);
    const warn = Number(report?.summary?.warn ?? checks.filter((c) => c.status === 'warn').length);
    const fail = Number(report?.summary?.fail ?? checks.filter((c) => c.status === 'fail').length);
    const total = Number(report?.summary?.total ?? checks.length);
    const failingChecks = checks.filter((c) => c.status === 'fail').map((c) => c.id);
    const warningChecks = checks.filter((c) => c.status === 'warn').map((c) => c.id);
    const rawStatus = String(report?.status || (fail > 0 ? 'fail' : warn > 0 ? 'warn' : 'pass')).toLowerCase();
    const ok = fail === 0 && report?.ok !== false;

    return {
      ok,
      status: rawStatus === 'pass' ? 'ok' : rawStatus,
      summary: {
        ok,
        status: rawStatus,
        pass,
        warn,
        fail,
        total,
        failingChecks,
        warningChecks,
      },
    };
  };
}

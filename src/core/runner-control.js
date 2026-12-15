import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { TOOL_ROOT } from './config.js';

const execFileAsync = promisify(execFile);

export const RUNNER_CONTROL_SETTING_KEY = 'runner_control';
export const DEFAULT_COMMAND_TTL_MS = 5 * 60 * 1000; // 5 minutes for pending pickup
export const DEFAULT_RESTARTING_TTL_MS = 2 * 60 * 1000; // 2 minutes for process exit + boot back online
export const DEFAULT_DRAINING_TTL_MS = 30 * 60 * 1000; // 30 minutes max graceful drain
export const VALID_RESTART_MODES = ['graceful', 'force'];

export function normalizeRestartMode(mode) {
  const clean = String(mode || 'graceful').trim().toLowerCase();
  return VALID_RESTART_MODES.includes(clean) ? clean : 'graceful';
}

export function normalizeRunnerControlState(raw) {
  const byRunner = {};
  if (raw && typeof raw === 'object' && raw.byRunner && typeof raw.byRunner === 'object') {
    for (const [runnerId, cmd] of Object.entries(raw.byRunner)) {
      if (!runnerId || !cmd || typeof cmd !== 'object') continue;
      byRunner[runnerId] = { ...cmd };
    }
  }
  return { byRunner };
}

export function createRestartCommand({
  runnerId,
  mode = 'graceful',
  update = false,
  requestedBy = 'user',
  previousBootId = '',
  now = Date.now(),
} = {}) {
  const ts = new Date(now).toISOString();
  return {
    id: crypto.randomUUID(),
    runnerId: String(runnerId || '').trim(),
    action: 'restart',
    mode: normalizeRestartMode(mode),
    update: Boolean(update),
    requestedBy: String(requestedBy || 'user').trim() || 'user',
    requestedAt: ts,
    status: 'pending',
    previousBootId: String(previousBootId || ''),
    acknowledgedAt: null,
    completedAt: null,
    error: '',
    updatedAt: ts,
  };
}

export function isCommandExpired(cmd, now = Date.now(), ttlMs = DEFAULT_COMMAND_TTL_MS) {
  if (!cmd) return false;
  if (cmd.status === 'pending') {
    const reqMs = Date.parse(cmd.requestedAt || '');
    if (!Number.isFinite(reqMs)) return false;
    return now - reqMs > ttlMs;
  }
  if (cmd.status === 'restarting') {
    const refMs = Date.parse(cmd.updatedAt || cmd.acknowledgedAt || cmd.requestedAt || '');
    if (!Number.isFinite(refMs)) return false;
    const effectiveTtl = ttlMs !== DEFAULT_COMMAND_TTL_MS ? ttlMs : DEFAULT_RESTARTING_TTL_MS;
    return now - refMs > effectiveTtl;
  }
  if (cmd.status === 'draining') {
    const refMs = Date.parse(cmd.updatedAt || cmd.acknowledgedAt || cmd.requestedAt || '');
    if (!Number.isFinite(refMs)) return false;
    const effectiveTtl = ttlMs !== DEFAULT_COMMAND_TTL_MS ? ttlMs : DEFAULT_DRAINING_TTL_MS;
    return now - refMs > effectiveTtl;
  }
  return false;
}

export function getActivePendingCommand(state, runnerId, now = Date.now(), ttlMs = DEFAULT_COMMAND_TTL_MS) {
  const normalized = normalizeRunnerControlState(state);
  const cmd = normalized.byRunner[runnerId];
  if (!cmd || cmd.status !== 'pending') return null;
  if (isCommandExpired(cmd, now, ttlMs)) return null;
  return { ...cmd };
}

export function reconcileRunnerHeartbeatControl(
  state,
  runnerId,
  { bootId = '', status = 'online', commandAck = null } = {},
  now = Date.now(),
  ttlMs = DEFAULT_COMMAND_TTL_MS
) {
  const next = normalizeRunnerControlState(state);
  const existing = next.byRunner[runnerId];
  const nowIso = new Date(now).toISOString();
  let changed = false;

  if (existing && isCommandExpired(existing, now, ttlMs)) {
    const expiredMsg =
      existing.status === 'restarting'
        ? 'Runner did not come back online before restart timeout.'
        : existing.status === 'draining'
          ? 'Runner drain timed out before restart completed.'
          : 'Restart request expired before runner picked it up.';
    next.byRunner[runnerId] = {
      ...existing,
      status: 'expired',
      error: existing.error || expiredMsg,
      updatedAt: nowIso,
    };
    changed = true;
  }

  let current = next.byRunner[runnerId];

  // Explicit acknowledgement from the runner
  if (commandAck && typeof commandAck === 'object' && commandAck.id) {
    if (current && current.id === commandAck.id) {
      const ackStatus = String(commandAck.status || '').trim().toLowerCase();
      if (['draining', 'restarting', 'failed', 'completed'].includes(ackStatus)) {
        current = {
          ...current,
          status: ackStatus,
          acknowledgedAt: current.acknowledgedAt || nowIso,
          completedAt: ackStatus === 'completed' || ackStatus === 'failed' ? nowIso : current.completedAt,
          previousBootId: String(commandAck.bootId || current.previousBootId || ''),
          error: commandAck.error ? String(commandAck.error).slice(0, 500) : '',
          updatedAt: nowIso,
        };
        next.byRunner[runnerId] = current;
        changed = true;
      }
    }
  }

  // Auto-complete restart when a new runner process (different bootId) heartbeats online
  if (
    current &&
    (current.status === 'restarting' || current.status === 'draining') &&
    String(status || 'online').toLowerCase() === 'online'
  ) {
    const cleanBootId = String(bootId || '').trim();
    const prevBootId = String(current.previousBootId || '').trim();
    const ackMs = Date.parse(current.acknowledgedAt || current.updatedAt || '');
    let isFreshBoot = false;
    if (cleanBootId && prevBootId) {
      // Both bootIds known: ONLY complete if a genuinely new process booted
      isFreshBoot = cleanBootId !== prevBootId;
    } else if (cleanBootId && !prevBootId) {
      isFreshBoot = true;
    } else if (current.status === 'restarting' && Number.isFinite(ackMs) && now - ackMs >= 2000) {
      // Legacy fallback only when runner does not send bootId
      isFreshBoot = true;
    }
    if (isFreshBoot) {
      current = {
        ...current,
        status: 'completed',
        completedAt: nowIso,
        newBootId: cleanBootId || '',
        error: '',
        updatedAt: nowIso,
      };
      next.byRunner[runnerId] = current;
      changed = true;
    }
  }

  const pendingCommand =
    current && current.status === 'pending' && !isCommandExpired(current, now, ttlMs)
      ? { ...current }
      : null;

  return { state: next, changed, command: current ? { ...current } : null, pendingCommand };
}

export function getRunnerRestartView(
  state,
  runnerId,
  now = Date.now(),
  ttlMs = DEFAULT_COMMAND_TTL_MS,
  options = {}
) {
  const normalized = normalizeRunnerControlState(state);
  const cmd = normalized.byRunner[runnerId];
  if (!cmd) return null;
  const effectiveTtl = typeof ttlMs === 'number' ? ttlMs : DEFAULT_COMMAND_TTL_MS;
  const opts = typeof ttlMs === 'object' && ttlMs !== null ? ttlMs : options || {};
  if (isCommandExpired(cmd, now, effectiveTtl)) {
    const expiredMsg =
      cmd.status === 'restarting'
        ? 'Runner did not come back online after restart. Restart the service on the host.'
        : cmd.status === 'draining'
          ? 'Runner drain timed out before restart completed.'
          : 'Restart request expired before runner picked it up.';
    return { ...cmd, status: 'expired', error: cmd.error || expiredMsg };
  }
  if (cmd.status === 'draining' && opts.isOnline === false) {
    const refMs = Date.parse(cmd.updatedAt || cmd.acknowledgedAt || cmd.requestedAt || '');
    if (Number.isFinite(refMs) && now - refMs > DEFAULT_RESTARTING_TTL_MS) {
      return {
        ...cmd,
        status: 'expired',
        error: cmd.error || 'Runner went offline while draining before completing restart.',
      };
    }
  }
  return { ...cmd };
}

export function detectRunnerSupervisor(env = process.env) {
  if (env.INVOCATION_ID) return 'systemd';
  if (env.PM2_HOME || env.pm_id !== undefined) return 'pm2';
  if (env.LAUNCH_JOB_LABEL) return 'launchd';
  return 'manual';
}

/**
 * Safely fast-forward the runner's local git repository and refresh dependencies if needed.
 * Refuses to run if the working tree has uncommitted changes.
 */
export async function runSafeRunnerSelfUpdate({
  repoRoot = TOOL_ROOT,
  execFileFn = execFileAsync,
  logger = console,
} = {}) {
  const runGit = async (args) => {
    const res = await execFileFn('git', args, { cwd: repoRoot, timeout: 60000 });
    return String(res?.stdout || '').trim();
  };

  const statusOut = await runGit(['status', '--porcelain']);
  if (statusOut) {
    throw new Error('Cannot auto-update runner: local Handoff repository has uncommitted changes.');
  }

  const beforeSha = await runGit(['rev-parse', 'HEAD']);
  const branch = await runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  try {
    await runGit(['pull', '--ff-only']);
  } catch (err) {
    const msg = String(err?.stderr || err?.message || '');
    if (branch && branch !== 'HEAD' && /no tracking information|upstream/i.test(msg)) {
      await runGit(['pull', '--ff-only', 'origin', branch]);
    } else {
      throw err;
    }
  }
  const afterSha = await runGit(['rev-parse', 'HEAD']);

  let depsInstalled = false;
  if (beforeSha && afterSha && beforeSha !== afterSha) {
    const changedFiles = await runGit(['diff', '--name-only', `${beforeSha}..${afterSha}`]);
    const fileList = changedFiles.split('\n').map((s) => s.trim()).filter(Boolean);
    if (fileList.includes('package.json') || fileList.includes('package-lock.json')) {
      logger?.log?.('[runner] Dependencies changed; running npm ci --omit=dev…');
      await execFileFn('npm', ['ci', '--omit=dev'], { cwd: repoRoot, timeout: 120000 });
      depsInstalled = true;
    }
  }

  return {
    updated: beforeSha !== afterSha,
    branch,
    beforeSha: beforeSha.slice(0, 7),
    afterSha: afterSha.slice(0, 7),
    depsInstalled,
  };
}

/**
 * Pure Parallel Git Worktree Policy, Execution-Domain Claim Scheduler & Active Sibling Snapshot (FEAT-092).
 *
 * Shared by DbStore, MemoryDbStore, and runner.js to guarantee 100% parity without bloating stores.
 */

import { ITEM_AGENT_TYPE, ITEM_QA_AGENT_TYPE, isSystemChannelItem, slugify } from './markdown.js';

export const WORKTREE_SETTINGS_KEY = 'worktree_settings';

const MIN_MAX_PARALLEL = 1;
const MAX_MAX_PARALLEL = 4;
const DEFAULT_MAX_PARALLEL = 1;
const DEFAULT_PROJECT_MAX_PARALLEL = 2;
const MAX_ACTIVE_SIBLINGS = 10;
const MAX_SIBLING_TITLE_CHARS = 120;

const ACTIVE_SESSION_STATUSES = new Set(['running', 'waiting_approval']);
const WORKTREE_ELIGIBLE_ACTIONS = new Set(['orchestrate', 'work', 'plan', 'message']);
const WRITABLE_TICKET_ACTIONS = new Set(['orchestrate', 'work', 'message']);

function clampMaxParallel(raw, fallback = DEFAULT_MAX_PARALLEL) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(MIN_MAX_PARALLEL, Math.min(MAX_MAX_PARALLEL, Math.floor(parsed)));
}

function normalizeProjectPolicyEntry(raw, fallbackMaxParallel = DEFAULT_PROJECT_MAX_PARALLEL) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: src.enabled === true,
    maxParallel: clampMaxParallel(src.maxParallel ?? src.max_parallel, fallbackMaxParallel),
  };
}

/**
 * Normalize worktree settings persisted in `app_settings` (`worktree_settings`):
 * `{ defaultMaxParallel: 1, worktreeRoot: '', byProject: { [slug]: { enabled: false, maxParallel: 2 } } }`
 */
export function normalizeWorktreeSettings(raw = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const defaultMaxParallel = clampMaxParallel(
    src.defaultMaxParallel ?? src.default_max_parallel,
    DEFAULT_MAX_PARALLEL
  );
  const worktreeRoot = String(src.worktreeRoot ?? src.worktree_root ?? '').trim();
  const byProject = {};
  const rawByProject =
    src.byProject && typeof src.byProject === 'object'
      ? src.byProject
      : src.by_project && typeof src.by_project === 'object'
        ? src.by_project
        : {};

  for (const [rawSlug, entry] of Object.entries(rawByProject)) {
    const cleanSlug = slugify(rawSlug);
    if (!cleanSlug || cleanSlug === 'general') continue;
    byProject[cleanSlug] = normalizeProjectPolicyEntry(entry, DEFAULT_PROJECT_MAX_PARALLEL);
  }

  return {
    defaultMaxParallel,
    worktreeRoot,
    byProject,
  };
}

/**
 * Merge a partial update into existing worktree settings.
 * Supports top-level fields (`defaultMaxParallel`, `worktreeRoot`, `byProject`)
 * as well as single-project convenience patches (`{ project, enabled, maxParallel }`).
 */
export function mergeWorktreeSettings(current = null, patch = {}) {
  const base = normalizeWorktreeSettings(current);
  const src = patch && typeof patch === 'object' ? patch : {};
  const next = {
    defaultMaxParallel:
      src.defaultMaxParallel !== undefined || src.default_max_parallel !== undefined
        ? clampMaxParallel(
            src.defaultMaxParallel ?? src.default_max_parallel,
            base.defaultMaxParallel
          )
        : base.defaultMaxParallel,
    worktreeRoot:
      src.worktreeRoot !== undefined || src.worktree_root !== undefined
        ? String(src.worktreeRoot ?? src.worktree_root ?? '').trim()
        : base.worktreeRoot,
    byProject: { ...base.byProject },
  };

  const rawByProject =
    src.byProject && typeof src.byProject === 'object'
      ? src.byProject
      : src.by_project && typeof src.by_project === 'object'
        ? src.by_project
        : null;
  if (rawByProject) {
    for (const [rawSlug, entry] of Object.entries(rawByProject)) {
      const cleanSlug = slugify(rawSlug);
      if (!cleanSlug || cleanSlug === 'general') continue;
      if (entry === null) {
        delete next.byProject[cleanSlug];
        continue;
      }
      const prevEntry = next.byProject[cleanSlug] || {
        enabled: false,
        maxParallel: DEFAULT_PROJECT_MAX_PARALLEL,
      };
      next.byProject[cleanSlug] = normalizeProjectPolicyEntry(
        { ...prevEntry, ...(entry && typeof entry === 'object' ? entry : {}) },
        prevEntry.maxParallel
      );
    }
  }

  if (src.project) {
    const cleanSlug = slugify(src.project);
    if (cleanSlug && cleanSlug !== 'general') {
      if (src.reset === true || src.enabled === null) {
        delete next.byProject[cleanSlug];
      } else {
        const prevEntry = next.byProject[cleanSlug] || {
          enabled: false,
          maxParallel: DEFAULT_PROJECT_MAX_PARALLEL,
        };
        next.byProject[cleanSlug] = normalizeProjectPolicyEntry(
          {
            enabled: src.enabled !== undefined ? Boolean(src.enabled) : prevEntry.enabled,
            maxParallel:
              src.maxParallel !== undefined || src.max_parallel !== undefined
                ? src.maxParallel ?? src.max_parallel
                : prevEntry.maxParallel,
          },
          prevEntry.maxParallel
        );
      }
    }
  }

  return normalizeWorktreeSettings(next);
}

/**
 * Resolve effective per-project worktree policy.
 * Always defaults `enabled: false` per project (even in `standard` profile) unless explicitly opted in.
 */
export function resolveProjectWorktreePolicy(
  worktreeSettings,
  projectSlug,
  { parallelWorktreesEnabled = true } = {}
) {
  const normalized = normalizeWorktreeSettings(worktreeSettings);
  const cleanSlug = slugify(projectSlug || '');
  if (!parallelWorktreesEnabled || !cleanSlug || cleanSlug === 'general') {
    return {
      enabled: false,
      maxParallel: 1,
      worktreeRoot: normalized.worktreeRoot,
    };
  }
  const entry = normalized.byProject[cleanSlug];
  if (!entry || entry.enabled !== true) {
    return {
      enabled: false,
      maxParallel: 1,
      worktreeRoot: normalized.worktreeRoot,
    };
  }
  return {
    enabled: true,
    maxParallel: clampMaxParallel(entry.maxParallel, DEFAULT_PROJECT_MAX_PARALLEL),
    worktreeRoot: normalized.worktreeRoot,
  };
}

export function normalizeBranchKey(raw = '') {
  let branch = String(raw || '').trim();
  if (!branch) return '';
  if (branch.startsWith('refs/heads/')) {
    branch = branch.slice('refs/heads/'.length).trim();
  }
  return branch;
}

/**
 * Deterministic fallback feature/fix branch name for writable worktree tickets without a branch yet.
 */
export function deriveDefaultItemBranch(item = null) {
  const prefix = String(item?.type || '').trim().toLowerCase() === 'bug' ? 'fix' : 'feat';
  const idSlug = String(item?.id || 'ticket')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  return `${prefix}/${idSlug || 'ticket'}`;
}

function isFlagTrue(val) {
  return val === true || String(val || '').trim().toLowerCase() === 'true';
}

function isEphemeralAsk(session, item) {
  return Boolean(
    item?.type === ITEM_AGENT_TYPE &&
      Boolean(session?.sandbox) &&
      isFlagTrue(session?.metadata?.ephemeral)
  );
}

function isReadOnlyAgent(session, item) {
  return Boolean(item?.type === ITEM_AGENT_TYPE && Boolean(session?.sandbox));
}

function isReadOnlyQaAgent(session, item) {
  return Boolean(item?.type === ITEM_QA_AGENT_TYPE && session?.sandbox !== false);
}

function isReadOnlySystemChannel(session, item) {
  return isReadOnlyAgent(session, item) || isReadOnlyQaAgent(session, item);
}

function isNonSandboxAgent(session, item) {
  return Boolean(item?.type === ITEM_AGENT_TYPE && !session?.sandbox);
}

function isWorktreeDomainSession(session, item) {
  return Boolean(
    !isSystemChannelItem(item) &&
      String(session?.metadata?.worktree_mode || '').trim().toLowerCase() === 'worktree'
  );
}

function isDetachedWorktreeSession(session) {
  return isFlagTrue(session?.metadata?.worktree_detached);
}

function resolveSessionBranchKey(session, item = null) {
  if (isDetachedWorktreeSession(session)) return '';
  const meta = session?.metadata && typeof session.metadata === 'object' ? session.metadata : {};
  return normalizeBranchKey(meta.worktree_branch || meta.source_branch || item?.code_branch || '');
}

/**
 * Evaluate whether a queued candidate session is eligible to be claimed given currently active
 * (`running` / `waiting_approval`) parent sessions, per-project worktree policy, and feature flag.
 *
 * Returns `{ eligible, domain, reason, metadataPatch }`.
 */
export function evaluateClaimCandidate({
  candidate,
  item = null,
  project = null,
  activeSessions = [],
  worktreeSettings = null,
  parallelWorktreesEnabled = true,
} = {}) {
  if (!candidate) {
    return { eligible: false, domain: 'main', reason: 'missing_candidate', metadataPatch: null };
  }

  const candidateProject = String(candidate.project || candidate.project_slug || item?.project || '').trim();
  const candidateAction = String(candidate.action || 'message').trim().toLowerCase();
  const candidateIsEphemeral = isEphemeralAsk(candidate, item);
  const candidateIsReadOnlyAgent = isReadOnlyAgent(candidate, item);
  const candidateIsQaAgent = item?.type === ITEM_QA_AGENT_TYPE;
  const candidateIsReadOnlyQaAgent = isReadOnlyQaAgent(candidate, item);
  const candidateIsNonSandboxAgent = isNonSandboxAgent(candidate, item);
  const candidateIsSystemChannel = isSystemChannelItem(item);

  const sameProjectActive = (Array.isArray(activeSessions) ? activeSessions : []).filter((entry) => {
    const s = entry?.session || entry;
    if (!s || s.parent_session_id) return false;
    if (!ACTIVE_SESSION_STATUSES.has(String(s.status || '').trim())) return false;
    const sProj = String(s.project || s.project_slug || entry?.item?.project || '').trim();
    return sProj === candidateProject;
  });

  // 1. Per-item lock (always enforced; ephemeral read-only asks exempt bidirectionally)
  if (!candidateIsEphemeral) {
    const blockedSameItem = sameProjectActive.some((entry) => {
      const s = entry?.session || entry;
      const it = entry?.item || null;
      return s.item_id === candidate.item_id && !isEphemeralAsk(s, it);
    });
    if (blockedSameItem) {
      return { eligible: false, domain: 'main', reason: 'item_locked', metadataPatch: null };
    }
  }

  // 2. Read-only Project/Workspace Agent chats, ephemeral asks, and dedicated QA-<SLUG> sweeps
  //    run concurrently with project work (per-item lock already enforced in Step 1)
  if (candidateIsReadOnlyAgent) {
    return { eligible: true, domain: 'read_only_agent', reason: '', metadataPatch: null };
  }
  if (candidateIsReadOnlyQaAgent) {
    return { eligible: true, domain: 'read_only_qa_agent', reason: '', metadataPatch: null };
  }
  if (candidateIsQaAgent) {
    return {
      eligible: false,
      domain: 'read_only_qa_agent',
      reason: 'qa_agent_requires_sandbox',
      metadataPatch: null,
    };
  }

  const policy = resolveProjectWorktreePolicy(worktreeSettings, candidateProject, {
    parallelWorktreesEnabled,
  });
  const worktreeEnabled = Boolean(
    parallelWorktreesEnabled && policy.enabled && policy.maxParallel >= 2
  );

  // 3. `action === 'merge'` (main domain):
  //    Require 0 active main-domain non-ephemeral non-sandbox sessions AND
  //    0 active worktree-domain sessions on the same item_id or holding source_branch / target_branch.
  if (!candidateIsSystemChannel && candidateAction === 'merge') {
    const blockedByMainDomain = sameProjectActive.some((entry) => {
      const s = entry?.session || entry;
      const it = entry?.item || null;
      if (isReadOnlySystemChannel(s, it)) return false;
      return !isWorktreeDomainSession(s, it);
    });
    if (blockedByMainDomain) {
      return { eligible: false, domain: 'main', reason: 'main_domain_busy', metadataPatch: null };
    }

    const mergeSourceBranch = normalizeBranchKey(
      candidate.metadata?.source_branch || item?.code_branch || ''
    );
    const mergeTargetBranch = normalizeBranchKey(
      candidate.metadata?.target_branch || project?.default_branch || ''
    );

    const blockedByWorktreeConflict = sameProjectActive.some((entry) => {
      const s = entry?.session || entry;
      const it = entry?.item || null;
      if (!isWorktreeDomainSession(s, it)) return false;
      if (s.item_id === candidate.item_id) return true;
      if (isDetachedWorktreeSession(s)) return false;
      const activeBranch = resolveSessionBranchKey(s, it);
      if (!activeBranch) return false;
      return (
        (mergeSourceBranch && activeBranch === mergeSourceBranch) ||
        (mergeTargetBranch && activeBranch === mergeTargetBranch)
      );
    });
    if (blockedByWorktreeConflict) {
      return {
        eligible: false,
        domain: 'main',
        reason: 'merge_branch_conflict',
        metadataPatch: null,
      };
    }

    return { eligible: true, domain: 'main', reason: '', metadataPatch: null };
  }

  // 4. Non-sandbox agent (Hands-On) OR worktrees disabled OR non-worktree-eligible action -> main domain single-slot isolation
  if (
    candidateIsNonSandboxAgent ||
    candidateIsSystemChannel ||
    !worktreeEnabled ||
    !WORKTREE_ELIGIBLE_ACTIONS.has(candidateAction)
  ) {
    const blockedByProject = sameProjectActive.some((entry) => {
      const s = entry?.session || entry;
      const it = entry?.item || null;
      return !isReadOnlySystemChannel(s, it);
    });
    if (blockedByProject) {
      return { eligible: false, domain: 'main', reason: 'project_busy', metadataPatch: null };
    }
    return { eligible: true, domain: 'main', reason: '', metadataPatch: null };
  }

  // 5. `worktree` execution domain (non-ephemeral, non-agent orchestrate/work/plan/message when enabled & maxParallel >= 2)
  const hasActiveNonSandboxAgent = sameProjectActive.some((entry) =>
    isNonSandboxAgent(entry?.session || entry, entry?.item || null)
  );
  if (hasActiveNonSandboxAgent) {
    return {
      eligible: false,
      domain: 'worktree',
      reason: 'active_non_sandbox_agent',
      metadataPatch: null,
    };
  }

  const hasActiveMainWritableTicket = sameProjectActive.some((entry) => {
    const s = entry?.session || entry;
    const it = entry?.item || null;
    if (isSystemChannelItem(it)) return false;
    if (isWorktreeDomainSession(s, it)) return false;
    const aAction = String(s.action || 'message').trim().toLowerCase();
    return aAction !== 'merge' && WRITABLE_TICKET_ACTIONS.has(aAction);
  });
  if (hasActiveMainWritableTicket) {
    return {
      eligible: false,
      domain: 'worktree',
      reason: 'active_main_writable_ticket',
      metadataPatch: null,
    };
  }

  const activeWorktreeCount = sameProjectActive.filter((entry) =>
    isWorktreeDomainSession(entry?.session || entry, entry?.item || null)
  ).length;
  if (activeWorktreeCount >= policy.maxParallel) {
    return {
      eligible: false,
      domain: 'worktree',
      reason: 'max_parallel_reached',
      metadataPatch: null,
    };
  }

  // 5a. Detached read-only `plan` snapshot (does not hold or collide on named branch locks)
  if (candidateAction === 'plan') {
    const worktreeRef =
      normalizeBranchKey(
        candidate.metadata?.worktree_ref ||
          candidate.metadata?.source_branch ||
          item?.code_branch ||
          candidate.metadata?.target_branch ||
          project?.default_branch ||
          'main'
      ) || 'main';
    return {
      eligible: true,
      domain: 'worktree',
      reason: '',
      metadataPatch: {
        worktree_mode: 'worktree',
        worktree_detached: true,
        worktree_branch: '',
        worktree_ref: worktreeRef,
      },
    };
  }

  // 5b. Writable worktree ticket (`orchestrate`, `work`, `message`) — enforce per-branch lock
  const effectiveBranch =
    normalizeBranchKey(
      candidate.metadata?.worktree_branch ||
        candidate.metadata?.source_branch ||
        item?.code_branch ||
        ''
    ) || deriveDefaultItemBranch(item || { id: candidate.item_id, type: 'feature' });

  if (effectiveBranch) {
    const blockedByBranch = sameProjectActive.some((entry) => {
      const s = entry?.session || entry;
      const it = entry?.item || null;
      if (isReadOnlySystemChannel(s, it)) return false;
      if (isDetachedWorktreeSession(s)) return false;
      const aAction = String(s.action || 'message').trim().toLowerCase();
      if (aAction === 'plan') return false;
      const activeBranch = resolveSessionBranchKey(s, it);
      if (activeBranch && activeBranch === effectiveBranch) return true;
      if (aAction === 'merge') {
        const activeMergeTarget = normalizeBranchKey(
          s.metadata?.target_branch || project?.default_branch || ''
        );
        if (activeMergeTarget && activeMergeTarget === effectiveBranch) return true;
      }
      return false;
    });
    if (blockedByBranch) {
      return {
        eligible: false,
        domain: 'worktree',
        reason: 'branch_locked',
        metadataPatch: null,
      };
    }
  }

  return {
    eligible: true,
    domain: 'worktree',
    reason: '',
    metadataPatch: {
      worktree_mode: 'worktree',
      worktree_detached: false,
      worktree_branch: effectiveBranch,
      source_branch: effectiveBranch,
    },
  };
}

function truncateSiblingTitle(raw, maxLen = MAX_SIBLING_TITLE_CHARS) {
  const singleLine = String(raw || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxLen - 1))}…`;
}

/**
 * Build a bounded (<= 10 entries) snapshot of active (`running` / `waiting_approval`)
 * same-project non-ephemeral non-agent sibling sessions excluding the claimed item.
 */
export function buildActiveSiblingsSnapshot({
  activeSessions = [],
  claimedProject = '',
  claimedItemId = '',
  claimedIsAgent = false,
  claimedIsEphemeral = false,
} = {}) {
  if (claimedIsAgent || claimedIsEphemeral) return [];
  const projectKey = String(claimedProject || '').trim();
  const selfItemId = String(claimedItemId || '').trim();
  if (!projectKey) return [];

  const seenItems = new Set();
  const siblings = [];

  for (const entry of Array.isArray(activeSessions) ? activeSessions : []) {
    if (siblings.length >= MAX_ACTIVE_SIBLINGS) break;
    const s = entry?.session || entry;
    const it = entry?.item || null;
    if (!s || s.parent_session_id) continue;
    if (!ACTIVE_SESSION_STATUSES.has(String(s.status || '').trim())) continue;
    if (isFlagTrue(s.metadata?.ephemeral)) continue;
    if (isSystemChannelItem(it)) continue;

    const sProj = String(s.project || s.project_slug || it?.project || '').trim();
    if (sProj !== projectKey) continue;

    const itemId = String(s.item_id || '').trim();
    if (!itemId || itemId === selfItemId || seenItems.has(itemId)) continue;
    seenItems.add(itemId);

    siblings.push({
      itemId,
      title: truncateSiblingTitle(it?.title || itemId, MAX_SIBLING_TITLE_CHARS),
      action: String(s.action || 'message').trim().toLowerCase(),
      branch: resolveSessionBranchKey(s, it),
      worktreeMode: isWorktreeDomainSession(s, it) ? 'worktree' : 'main',
    });
  }

  return siblings;
}

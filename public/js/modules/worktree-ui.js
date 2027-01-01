/**
 * Parallel Git Worktree UI Helpers (FEAT-093).
 * Pure ESM helpers for runner concurrency aggregation, inline project config warnings,
 * and compact worktree session badges across Activity and Chat Workbench views.
 */

function defaultEscapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Compute the highest `max_concurrency` among currently online runners (0 when none are online).
 */
export function getOnlineMaxRunnerConcurrency(runners = []) {
  const online = (Array.isArray(runners) ? runners : []).filter((r) => Boolean(r?.is_online));
  if (online.length === 0) return 0;
  return Math.max(
    ...online.map((r) => {
      const n = Number(r?.max_concurrency);
      return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
    })
  );
}

/**
 * Compute a concise inline warning/note for a project's Parallel Worktrees configuration,
 * or return an empty string when no warning is needed.
 */
export function getWorktreeConfigWarning({
  enabled = false,
  maxParallel = 1,
  parallelWorktreesEnabled = true,
  securityProfile = 'standard',
  runners = [],
} = {}) {
  const mp = Math.max(1, Math.min(4, Math.floor(Number(maxParallel) || 1)));

  if (!parallelWorktreesEnabled) {
    if (String(securityProfile || '').trim().toLowerCase() === 'hardened') {
      return 'Parallel worktrees are disabled by server security profile (HANDOFF_PROFILE=hardened). Set HANDOFF_FEATURE_PARALLEL_WORKTREES=true to allow.';
    }
    return 'Parallel worktrees are disabled on the server (HANDOFF_FEATURE_PARALLEL_WORKTREES=false).';
  }

  if (!enabled) return '';

  if (mp < 2) {
    return 'Max Parallel = 1 stays on single-slot main-checkout execution. Set Max Parallel to 2–4 to run tickets concurrently in isolated worktrees.';
  }

  const maxRunnerConcurrency = getOnlineMaxRunnerConcurrency(runners);
  if (maxRunnerConcurrency === 0) {
    return `No online runner detected. Configure HANDOFF_CONCURRENCY or --concurrency >= ${mp} on your host runner to run ${mp} worktrees concurrently.`;
  }

  if (mp > maxRunnerConcurrency) {
    return `Online runner max concurrency is ${maxRunnerConcurrency} (< ${mp}). Set HANDOFF_CONCURRENCY or --concurrency >= ${mp} on your runner to reach full parallelism.`;
  }

  return '';
}

/**
 * Render a compact `worktree` badge (with branch/detached ref + path tooltip)
 * for sessions running in the isolated `worktree` execution domain.
 */
export function renderWorktreeSessionBadgeHtml(
  session = null,
  { escapeHtml = defaultEscapeHtml } = {}
) {
  const meta = session?.metadata && typeof session.metadata === 'object' ? session.metadata : null;
  if (!meta) return '';
  if (String(meta.worktree_mode || '').trim().toLowerCase() !== 'worktree') return '';

  const detached =
    meta.worktree_detached === true ||
    String(meta.worktree_detached || '').trim().toLowerCase() === 'true';
  const refLabel = detached
    ? meta.worktree_ref
      ? `detached @ ${String(meta.worktree_ref).trim()}`
      : 'detached'
    : String(meta.worktree_branch || meta.source_branch || '').trim();
  const wtPath = String(meta.worktree_path || '').trim();

  const titleParts = ['Isolated git worktree'];
  if (refLabel) titleParts.push(refLabel);
  if (wtPath) titleParts.push(wtPath);

  return `<span class="label-chip worktree-session-badge" title="${escapeHtml(titleParts.join(' · '))}">worktree</span>`;
}

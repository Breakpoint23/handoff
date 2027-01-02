/**
 * Actionable Approvals UI helpers (FEAT-027):
 * - Explicit side-effect action buttons per proposal mode
 * - Live Blockers (Needs You Now) vs Suggested Changes classification & grouping
 * - Stale card detection & Dismiss Stale toolbar support
 * - Resolved card status labels (superseded, dismissed, continued, note-only)
 *
 * Pure ESM with zero DOM dependencies so it stays directly unit-testable
 * and strictly CSP-compliant (zero inline on* handlers).
 */

import { escapeHtml } from './minimal-views.js';
import { renderIcon } from './icons.js';
import { highlightDiffCode } from '../markdown-preview.js';
import { computePlanDrift, renderLayeredChangeMapHtml } from './change-map-ui.js';
import {
  getSupportedEffortsForHarness,
  renderDispatchHarnessOptionsHtml,
  renderDispatchModelOptionsHtml,
  renderDispatchEffortOptionsHtml,
} from './harness-picker.js';

const DEFAULT_STALE_HOURS = 24;
const CLOSED_STATUSES = new Set(['done', 'wont_fix']);
const AUTO_SUPERSEDE_MODES = new Set(['plan', 'approval']);

export const VALID_PIPELINE_PROFILES = ['fast', 'standard', 'thorough'];
export const DEFAULT_PIPELINE_PROFILE = 'standard';

const PIPELINE_PROFILE_OPTIONS = [
  { value: 'fast', label: 'Fast' },
  { value: 'standard', label: 'Standard' },
  { value: 'thorough', label: 'Thorough' },
];

const PLAN_REVIEW_FOOTER_RE =
  /Plan\s+Review\s*\(\s*`?(UNREVIEWED|CHANGES_REQUESTED|APPROVE|APPROVED)`?(?:[^)\n]*)\)/gi;

export function normalizePipelineProfile(raw, fallback = DEFAULT_PIPELINE_PROFILE) {
  const clean = String(raw || '').trim().toLowerCase();
  if (VALID_PIPELINE_PROFILES.includes(clean)) return clean;
  return fallback;
}

export function isAgentTargetId(id) {
  return /^AGENT-/i.test(String(id || '').trim());
}

export function renderPipelineProfileOptionsHtml({
  selected = DEFAULT_PIPELINE_PROFILE,
  escapeHtml: esc = escapeHtml,
} = {}) {
  const active = normalizePipelineProfile(selected, DEFAULT_PIPELINE_PROFILE);
  return PIPELINE_PROFILE_OPTIONS.map(
    (opt) =>
      `<option value="${esc(opt.value)}"${opt.value === active ? ' selected' : ''}>${esc(opt.label)}</option>`
  ).join('');
}

export function getPlanReviewHealth(prop, msg = null) {
  if (!prop && !msg) {
    return { status: 'none', label: '', detail: '' };
  }
  const payload = prop?.payload || msg?.metadata?.payload || {};
  const orch = msg?.metadata?.orchestration || payload.orchestration || {};

  if (
    payload.unreviewed_plan === true ||
    payload.unreviewedPlan === true ||
    orch.unreviewedPlan === true ||
    orch.unreviewed_plan === true
  ) {
    return {
      status: 'unreviewed',
      label: 'UNREVIEWED',
      detail: 'Independent plan review did not complete — review carefully before approving.',
    };
  }

  const structuredVerdicts = [
    payload.plan_review_verdict,
    payload.planReviewVerdict,
    payload.reviewer_verdict,
    payload.reviewerVerdict,
    payload.review_status,
    payload.reviewStatus,
    orch.planReviewVerdict,
    orch.plan_review_verdict,
    orch.reviewerVerdict,
    orch.reviewer_verdict,
  ];
  for (const rawVerdict of structuredVerdicts) {
    const clean = String(rawVerdict || '').trim().toUpperCase();
    if (!clean) continue;
    if (clean === 'UNREVIEWED') {
      return {
        status: 'unreviewed',
        label: 'UNREVIEWED',
        detail: 'Independent plan review did not complete — review carefully before approving.',
      };
    }
    if (clean === 'CHANGES_REQUESTED') {
      return {
        status: 'changes_requested',
        label: 'CHANGES_REQUESTED',
        detail: 'Independent plan reviewer requested changes that remain unresolved.',
      };
    }
    if (clean === 'APPROVE' || clean === 'APPROVED') {
      return { status: 'approved', label: 'APPROVE', detail: '' };
    }
  }

  const seenCandidates = new Set();
  const candidates = [
    payload.plan,
    payload.append_note,
    payload.appendNote,
    payload.body,
    prop?.summary,
    msg?.content,
  ];
  let sawUnreviewed = false;
  let sawChangesRequested = false;
  let sawApproved = false;

  for (const raw of candidates) {
    const text = String(raw || '').trim();
    if (!text || seenCandidates.has(text)) continue;
    seenCandidates.add(text);
    PLAN_REVIEW_FOOTER_RE.lastIndex = 0;
    let match = null;
    let lastVerdict = '';
    while ((match = PLAN_REVIEW_FOOTER_RE.exec(text)) !== null) {
      lastVerdict = String(match[1] || '').toUpperCase();
    }
    if (lastVerdict === 'UNREVIEWED') sawUnreviewed = true;
    else if (lastVerdict === 'CHANGES_REQUESTED') sawChangesRequested = true;
    else if (lastVerdict === 'APPROVE' || lastVerdict === 'APPROVED') sawApproved = true;
  }

  if (sawUnreviewed) {
    return {
      status: 'unreviewed',
      label: 'UNREVIEWED',
      detail: 'Independent plan review did not complete — review carefully before approving.',
    };
  }
  if (sawChangesRequested) {
    return {
      status: 'changes_requested',
      label: 'CHANGES_REQUESTED',
      detail: 'Independent plan reviewer requested changes that remain unresolved.',
    };
  }
  if (sawApproved) {
    return { status: 'approved', label: 'APPROVE', detail: '' };
  }
  return { status: 'none', label: '', detail: '' };
}

export function renderPlanReviewWarningHtml(prop, msg = null, { compact = false } = {}) {
  const health = getPlanReviewHealth(prop, msg);
  if (health.status !== 'unreviewed' && health.status !== 'changes_requested') {
    return '';
  }
  const statusClass = health.status === 'unreviewed' ? 'is-unreviewed' : 'is-changes-requested';
  if (compact) {
    return `<span class="plan-review-pill ${statusClass}" title="${escapeHtml(health.detail)}">${renderIcon('alert-triangle', { size: 11 })} ${escapeHtml(health.label)}</span>`;
  }
  const heading =
    health.status === 'unreviewed' ? 'UNREVIEWED Plan' : 'Unresolved CHANGES_REQUESTED';
  return `<div class="plan-review-warning-banner ${statusClass}" role="alert"><span class="plan-review-warning-icon" aria-hidden="true">${renderIcon('alert-triangle', { size: 14 })}</span><div class="plan-review-warning-copy"><strong>${escapeHtml(heading)}</strong> <span>${escapeHtml(health.detail)}</span></div></div>`;
}

export function isAcpPermissionProposal(prop) {
  return prop?.payload?.kind === 'acp_permission';
}

export function isClarifyProposal(prop) {
  return Boolean(prop && prop.mode === 'approval' && prop.payload?.clarify === true);
}

export function isNoteUpdateProposal(prop) {
  return Boolean(prop && String(prop.mode || '').toLowerCase() === 'note_update');
}

export function getApprovalCardBadge(prop) {
  if (isAcpPermissionProposal(prop)) {
    return {
      key: 'acp_permission',
      iconName: 'lock',
      icon: renderIcon('lock', { size: 14 }),
      label: 'Permission',
      pillClass: 'is-blocker is-acp',
      isBlocker: true,
    };
  }
  if (isClarifyProposal(prop)) {
    return {
      key: 'clarify',
      iconName: 'clipboard-list',
      icon: renderIcon('clipboard-list', { size: 14 }),
      label: 'Clarify',
      pillClass: 'is-blocker is-clarify',
      isBlocker: true,
    };
  }
  const mode = String(prop?.mode || 'update').toLowerCase();
  if (mode === 'note_update') {
    return {
      key: 'note_update',
      iconName: 'pencil',
      icon: renderIcon('pencil', { size: 14 }),
      label: 'Note Update',
      pillClass: 'is-note-update',
      isBlocker: false,
    };
  }
  if (mode === 'merge') {
    return {
      key: 'merge',
      iconName: 'git-merge',
      icon: renderIcon('git-merge', { size: 14 }),
      label: 'Merge',
      pillClass: 'is-merge is-blocker',
      isBlocker: true,
    };
  }
  if (mode === 'dispatch') {
    return {
      key: 'dispatch',
      iconName: 'rocket',
      icon: renderIcon('rocket', { size: 14 }),
      label: 'Dispatch',
      pillClass: 'is-dispatch',
      isBlocker: false,
    };
  }
  if (mode === 'plan') {
    const isAgentPlan = isAgentPlanProposal(prop);
    const iconName = isAgentPlan ? 'map' : 'clipboard-list';
    return {
      key: 'plan',
      iconName,
      icon: renderIcon(iconName, { size: 14 }),
      label: isAgentPlan ? 'Agent Plan' : 'Ticket Plan',
      pillClass: isAgentPlan ? 'is-plan is-agent-plan' : 'is-plan',
      isBlocker: false,
    };
  }
  if (mode === 'create') {
    return {
      key: 'create',
      iconName: 'plus',
      icon: renderIcon('plus', { size: 14 }),
      label: 'New Ticket',
      pillClass: 'is-create',
      isBlocker: false,
    };
  }
  if (mode === 'approval') {
    return {
      key: 'approval',
      iconName: 'hand',
      icon: renderIcon('hand', { size: 14 }),
      label: 'Approval',
      pillClass: 'is-blocker is-approval',
      isBlocker: true,
    };
  }
  return {
    key: 'update',
    iconName: 'pencil',
    icon: renderIcon('pencil', { size: 14 }),
    label: 'Update',
    pillClass: 'is-update',
    isBlocker: false,
  };
}

export function renderNoteUpdateConflictBannerHtml(conflict, { notePath = '' } = {}) {
  if (!conflict) return '';
  const targetPath = String(conflict.note_path || notePath || '').trim();
  const expected = String(conflict.expected_rev_sha || '').trim();
  const current = String(conflict.current_rev_sha || '').trim();
  const rawMessage = String(conflict.message || conflict.error || '').trim();
  const revDetail =
    expected || current
      ? `<div class="note-update-conflict-shas"><span>Expected: <code>${escapeHtml(expected ? expected.slice(0, 12) : '(new)')}</code></span><span>Current: <code>${escapeHtml(current ? current.slice(0, 12) : '(missing)')}</code></span></div>`
      : '';
  const openBtn = targetPath
    ? `<button type="button" class="btn btn-ghost btn-xs" data-open-knowledge-note="${escapeHtml(targetPath)}">Inspect Latest Note</button>`
    : '';
  return `
    <div class="note-update-conflict-banner" role="alert">
      <div class="note-update-conflict-head">
        <span class="note-update-conflict-icon" aria-hidden="true">${renderIcon('alert-triangle', { size: 14 })}</span>
        <strong>409 Conflict — Note Revision Drifted</strong>
        ${openBtn}
      </div>
      <p class="note-update-conflict-copy">${escapeHtml(rawMessage || `The note${targetPath ? ` "${targetPath}"` : ''} changed since this proposal was generated. Dismiss this stale proposal or inspect the latest revision before re-proposing.`)}</p>
      ${revDetail}
    </div>
  `;
}

export function renderNoteUpdateProposalMetaHtml(prop, { conflictError = null } = {}) {
  if (!isNoteUpdateProposal(prop)) return '';
  const payload = prop.payload || {};
  const notePath = String(payload.note_path ?? payload.notePath ?? '').trim();
  const expectedSha = String(payload.expected_rev_sha ?? payload.expectedRevSha ?? '').trim();
  const diffSummary = String(payload.diff_summary ?? payload.diffSummary ?? '').trim();
  const patch = typeof payload.patch === 'string' ? payload.patch.trim() : '';
  const content = typeof payload.content === 'string' ? payload.content : '';
  const activeConflict = conflictError || payload.conflict || null;

  const pathPill = notePath
    ? `<button type="button" class="note-update-path-pill" data-open-knowledge-note="${escapeHtml(notePath)}" title="Open ${escapeHtml(notePath)} in Knowledge">${renderIcon('map', { size: 12 })} <code>${escapeHtml(notePath)}</code></button>`
    : '<span class="approval-meta-pill is-code">note_path missing</span>';
  const shaPill = expectedSha
    ? `<span class="approval-meta-pill is-code" title="Expected base revision SHA: ${escapeHtml(expectedSha)}">base: <code>${escapeHtml(expectedSha.slice(0, 8))}</code></span>`
    : '<span class="approval-meta-pill">new note</span>';
  const summaryHtml = diffSummary
    ? `<div class="note-update-diff-summary muted small">${escapeHtml(diffSummary)}</div>`
    : '';

  let previewHtml = '';
  if (patch) {
    const truncatedPatch =
      patch.length > 16_000 ? `${patch.slice(0, 16_000)}\n... (diff truncated)` : patch;
    previewHtml = `
      <div class="md-code-block is-diff note-update-diff-preview" data-lang="diff">
        <div class="md-code-header"><span class="md-code-lang">unified diff</span></div>
        <pre><code class="language-diff">${highlightDiffCode(truncatedPatch)}</code></pre>
      </div>
    `;
  } else if (content) {
    const truncatedContent =
      content.length > 8_000 ? `${content.slice(0, 8_000)}\n... (content truncated)` : content;
    previewHtml = `
      <div class="md-code-block note-update-content-preview" data-lang="markdown">
        <div class="md-code-header"><span class="md-code-lang">proposed note content</span></div>
        <pre><code class="language-markdown">${escapeHtml(truncatedContent)}</code></pre>
      </div>
    `;
  }

  const conflictHtml = activeConflict
    ? renderNoteUpdateConflictBannerHtml(activeConflict, { notePath })
    : `<div class="note-update-conflict-slot hidden" data-note-update-conflict="${escapeHtml(prop.id || '')}"></div>`;

  return `
    <div class="note-update-proposal-meta">
      <div class="note-update-proposal-pills">${pathPill}${shaPill}</div>
      ${summaryHtml}
      ${conflictHtml}
      ${previewHtml}
    </div>
  `;
}

export function isAgentPlanProposal(prop) {
  if (!prop || prop.mode !== 'plan') return false;
  const payload = prop.payload || {};
  const scope = String(payload.plan_scope ?? payload.planScope ?? '').trim().toLowerCase();
  if (scope === 'agent') return true;
  if (scope === 'ticket') return false;
  return /^AGENT-/i.test(String(prop.item_id || '').trim());
}

export function formatAcpOptionLabel(opt) {
  const rawName = String(opt?.name || '').trim();
  const kind = String(opt?.kind || '').toLowerCase();
  if (rawName) {
    if (/^allow\s+once$/i.test(rawName)) return 'Allow Once';
    if (/^(always\s+allow|allow\s+always)$/i.test(rawName)) return 'Allow Always';
    if (/^(reject|reject\s+once|deny)$/i.test(rawName)) return 'Deny';
    return rawName;
  }
  if (kind === 'allow_once') return 'Allow Once';
  if (kind === 'allow_always') return 'Allow Always';
  if (kind.startsWith('reject')) return 'Deny';
  return 'Allow Once';
}

export function formatDispatchActionName(action) {
  const key = String(action || 'orchestrate').toLowerCase();
  if (key === 'orchestrate') return 'Run Pipeline';
  if (key === 'plan') return 'Plan First';
  if (key === 'work') return 'Quick Work';
  if (key === 'merge') return 'Merge (Manual)';
  if (key === 'message') return 'Chat';
  return 'Run Pipeline';
}

export function getDispatchButtonLabel(action, targetId = '') {
  const actLabel = formatDispatchActionName(action);
  const cleanTarget = String(targetId || '').trim();
  const prefix = /^Run\s+/i.test(actLabel) ? actLabel : `Run ${actLabel}`;
  return cleanTarget ? `${prefix} on ${cleanTarget}` : prefix;
}

export function isProposalLiveBlocker(prop) {
  if (!prop) return false;
  if (isAcpPermissionProposal(prop) || isClarifyProposal(prop)) return true;
  return prop.mode === 'approval' || prop.mode === 'merge';
}

export function sanitizeExternalUrl(url) {
  const clean = String(url || '').trim();
  if (!clean) return '';
  if (/^https?:\/\//i.test(clean)) return clean;
  return '';
}

export function formatPrLinkLabel(prUrl) {
  const clean = String(prUrl || '').trim();
  const m = clean.match(/\/pull\/(\d+)/i) || clean.match(/\/merge_requests\/(\d+)/i);
  if (m) return `PR #${m[1]}`;
  return 'Open PR';
}

export function isNonMainBaseBranch(branch) {
  const clean = String(branch || '').trim();
  return Boolean(clean && clean.toLowerCase() !== 'main');
}

export function renderMergeProposalMetaHtml(prop, { planFlowFiles = null } = {}) {
  if (!prop || prop.mode !== 'merge') return '';
  const payload = prop.payload || {};
  const branch = String(payload.code_branch || payload.branch || '').trim();
  const target = String(payload.target_branch || payload.target || 'main').trim() || 'main';
  const nonMainTarget = isNonMainBaseBranch(target);
  const safePrUrl = sanitizeExternalUrl(payload.code_pr || payload.pr || '');
  const batchItems = Array.isArray(payload.batch_items) ? payload.batch_items.filter(Boolean) : [];
  const verification = String(payload.verification || '').trim();
  const changeMap = payload.change_map || payload.changeMap || null;
  const drift =
    changeMap && Array.isArray(planFlowFiles) && planFlowFiles.length > 0
      ? computePlanDrift(changeMap, planFlowFiles)
      : null;

  const branchPillClass = nonMainTarget ? 'merge-branch-pill is-non-main-target' : 'merge-branch-pill';
  const branchPill = `<span class="${branchPillClass}"><code>${escapeHtml(branch || 'feature-branch')}</code> <span class="merge-arrow" aria-hidden="true">→</span> <code>${escapeHtml(target)}</code></span>`;
  const prLink = safePrUrl
    ? `<a class="merge-pr-link" href="${escapeHtml(safePrUrl)}" target="_blank" rel="noopener noreferrer">↗ ${escapeHtml(formatPrLinkLabel(safePrUrl))}</a>`
    : '';
  const batchPill =
    batchItems.length > 1
      ? `<span class="merge-batch-pill" title="Tickets closed after merge">Batch: ${escapeHtml(batchItems.join(', '))}</span>`
      : '';
  const baseBranchCalloutHtml = nonMainTarget
    ? `<div class="merge-base-callout is-non-main" role="note"><span class="merge-base-callout-icon" aria-hidden="true">${renderIcon('alert-triangle', { size: 14 })}</span><span>Base branch: <code>${escapeHtml(target)}</code> — targeting non-main branch</span></div>`
    : '';
  const verificationHtml = verification
    ? `<div class="merge-verification-note">${renderIcon('check', { size: 13 })} ${escapeHtml(verification)}</div>`
    : '';
  const changeMapHtml = changeMap
    ? renderLayeredChangeMapHtml(changeMap, { drift, proposalId: prop.id || '' })
    : '';

  return `
    <div class="merge-proposal-meta">
      <div class="merge-proposal-pills">${branchPill}${prLink}${batchPill}</div>
      ${baseBranchCalloutHtml}
      ${verificationHtml}
      ${changeMapHtml}
    </div>
  `;
}

export function isProposalStale(
  prop,
  { itemMap = null, activeSessionIds = null, nowMs = Date.now(), staleHours = DEFAULT_STALE_HOURS } = {}
) {
  if (!prop || prop.status !== 'pending') return false;
  const isAcp = isAcpPermissionProposal(prop);
  const item = prop.item_id && itemMap ? itemMap.get(prop.item_id) || null : null;
  const itemClosed = Boolean(item && CLOSED_STATUSES.has(item.status));
  const hasActiveSessionSet = activeSessionIds instanceof Set;
  const sessionLive = Boolean(
    prop.session_id &&
      (hasActiveSessionSet
        ? activeSessionIds.has(prop.session_id)
        : item?.active_session?.id === prop.session_id &&
          ['running', 'waiting_approval'].includes(item.active_session?.status || ''))
  );

  if (isAcp) {
    if (prop.session_id && hasActiveSessionSet && !sessionLive) return true;
    if (itemClosed && !sessionLive) return true;
    return false;
  }

  if (prop.mode !== 'create' && itemClosed) return true;

  const createdMs = Date.parse(prop.created_at || '');
  if (AUTO_SUPERSEDE_MODES.has(prop.mode) && item && Number.isFinite(createdMs)) {
    const lastMsgMs = Date.parse(item.last_message?.created_at || '');
    if (
      item.last_message?.sender_type === 'user' &&
      item.last_message?.kind === 'text' &&
      Number.isFinite(lastMsgMs) &&
      lastMsgMs > createdMs
    ) {
      return true;
    }
    const activeSessMs = Date.parse(item.active_session?.created_at || item.active_session?.started_at || '');
    if (
      item.active_session &&
      item.active_session.id !== prop.session_id &&
      Number.isFinite(activeSessMs) &&
      activeSessMs > createdMs
    ) {
      return true;
    }
  }

  if (Number(staleHours) > 0 && Number.isFinite(createdMs)) {
    const thresholdMs = Number(staleHours) * 3600 * 1000;
    if (nowMs - createdMs >= thresholdMs) return true;
  }

  return false;
}

export function partitionProposals(
  proposals = [],
  { itemMap = null, activeSessionIds = null, nowMs = Date.now(), staleHours = DEFAULT_STALE_HOURS } = {}
) {
  const liveBlockers = [];
  const suggestedChanges = [];
  const staleProposals = [];

  for (const prop of proposals || []) {
    if (!prop) continue;
    const stale = isProposalStale(prop, { itemMap, activeSessionIds, nowMs, staleHours });
    if (stale) staleProposals.push(prop);
    if (isProposalLiveBlocker(prop) && !stale) {
      liveBlockers.push(prop);
    } else {
      suggestedChanges.push(prop);
    }
  }

  const byBlockerPriority = (a, b) => {
    const aAcp = isAcpPermissionProposal(a) ? 0 : 1;
    const bAcp = isAcpPermissionProposal(b) ? 0 : 1;
    if (aAcp !== bAcp) return aAcp - bAcp;
    return (Date.parse(b.created_at || '') || 0) - (Date.parse(a.created_at || '') || 0);
  };
  const byNewest = (a, b) =>
    (Date.parse(b.created_at || '') || 0) - (Date.parse(a.created_at || '') || 0);

  liveBlockers.sort(byBlockerPriority);
  suggestedChanges.sort(byNewest);

  return { liveBlockers, suggestedChanges, staleProposals };
}

export function classifyInboxItemAttention(item, proposalsByItem = new Map(), ctx = {}) {
  if (!item) return 'idle';
  const props = proposalsByItem.get(item.id) || [];
  const { liveBlockers, suggestedChanges } = partitionProposals(props, ctx);

  if (item.active_session?.status === 'waiting_approval' || liveBlockers.length > 0) {
    return 'blocker';
  }
  if (suggestedChanges.length > 0 || Number(item.pending_proposals_count || 0) > 0) {
    return 'suggestion';
  }
  if (item.active_session?.status === 'running' || item.active_session?.status === 'queued') {
    return 'live';
  }
  return 'idle';
}

export function renderProposalActionButtonsHtml(
  prop,
  { sizeClass = 'btn-xs', openItemId = '', showNoteInput = false, harnessesCatalog = null } = {}
) {
  if (!prop?.id) return '';
  const propId = escapeHtml(prop.id);
  const payload = prop.payload || {};
  const isAcpPerm = isAcpPermissionProposal(prop);
  const options = Array.isArray(payload.options) ? payload.options : [];
  const openBtn = openItemId
    ? `<button type="button" class="btn btn-ghost ${sizeClass}" data-open-item="${escapeHtml(openItemId)}">Open Chat</button>`
    : '';

  if (isAcpPerm) {
    if (options.length > 0) {
      const optBtns = options
        .map((opt) => {
          const kind = String(opt.kind || '').toLowerCase();
          const isReject = kind.startsWith('reject');
          const label = formatAcpOptionLabel(opt);
          const btnClass =
            kind === 'allow_once'
              ? 'btn-primary'
              : kind === 'allow_always'
                ? 'btn-secondary'
                : isReject
                  ? 'btn-danger-ghost'
                  : 'btn-ghost';
          const attr = isReject ? 'data-perm-reject' : 'data-perm-approve';
          return `<button type="button" class="btn ${btnClass} ${sizeClass}" ${attr}="${propId}" data-option-id="${escapeHtml(opt.optionId)}" data-option-name="${escapeHtml(label)}">${escapeHtml(label)}</button>`;
        })
        .join('');
      return `${optBtns}${openBtn}`;
    }
    return `<button type="button" class="btn btn-primary ${sizeClass}" data-perm-approve="${propId}" data-option-id="" data-option-name="Allow Once">Allow Once</button><button type="button" class="btn btn-danger-ghost ${sizeClass}" data-perm-reject="${propId}" data-option-id="" data-option-name="Deny">Deny</button>${openBtn}`;
  }

  if (prop.mode === 'dispatch') {
    const targetId = String(payload.target_item_id || '').trim();
    const isAgentTarget = isAgentTargetId(targetId);
    const reqAction = payload.action || 'orchestrate';
    const reqProfile = normalizePipelineProfile(
      payload.pipeline_profile ?? payload.pipelineProfile,
      DEFAULT_PIPELINE_PROFILE
    );
    const reqHarness = String(payload.harness || '').trim();
    const reqModel = String(payload.model || '').trim();
    const reqEffort = String(payload.effort || payload.reasoning_effort || '').trim();
    const primaryActions = [
      { value: 'orchestrate', label: '⚡ Run Pipeline' },
      { value: 'plan', label: '📋 Plan First' },
      { value: 'work', label: '▶ Quick Work' },
      { value: 'message', label: '✉ Chat' },
    ];
    const fallbackActions = [{ value: 'merge', label: '✓ Merge (Manual)' }];
    const selectHtml = `
      <select class="select-sm dispatch-override-select" data-dispatch-override="${propId}" data-dispatch-target="${escapeHtml(targetId)}" aria-label="Override dispatch action" title="Override dispatch action before running">
        ${primaryActions
          .map(
            (a) =>
              `<option value="${a.value}" ${a.value === reqAction ? 'selected' : ''}>${a.label}</option>`
          )
          .join('')}
        <optgroup label="Manual fallback">
          ${fallbackActions
            .map(
              (a) =>
                `<option value="${a.value}" ${a.value === reqAction ? 'selected' : ''}>${a.label}</option>`
            )
            .join('')}
        </optgroup>
      </select>
    `;
    const profileSelectHtml = isAgentTarget
      ? ''
      : `
      <select class="select-sm dispatch-override-select dispatch-profile-select" data-dispatch-profile="${propId}" aria-label="Override pipeline profile" title="Ticket pipeline profile (fast / standard / thorough)">
        ${renderPipelineProfileOptionsHtml({ selected: reqProfile, escapeHtml })}
      </select>
    `;
    const harnessSelectHtml = `
      <select class="select-sm dispatch-override-select dispatch-harness-select" data-dispatch-harness="${propId}" data-requested-harness="${escapeHtml(reqHarness)}" data-requested-model="${escapeHtml(reqModel)}" aria-label="Override dispatch harness" title="Override harness before running">
        ${renderDispatchHarnessOptionsHtml(harnessesCatalog, { selected: reqHarness, escapeHtml })}
      </select>
    `;
    const modelSelectHtml = `
      <select class="select-sm dispatch-override-select dispatch-model-select" data-dispatch-model="${propId}" aria-label="Override dispatch model" title="Override model before running">
        ${renderDispatchModelOptionsHtml(harnessesCatalog, reqHarness, { selected: reqModel, escapeHtml })}
      </select>
    `;
    const effortSelectHtml = `
      <select class="select-sm dispatch-override-select dispatch-effort-select" data-dispatch-effort="${propId}" aria-label="Override reasoning effort" title="Override reasoning effort before running">
        ${renderDispatchEffortOptionsHtml({
          selected: reqEffort,
          supportedEfforts: getSupportedEffortsForHarness(harnessesCatalog, reqHarness || harnessesCatalog?.defaultHarness || 'agy'),
          escapeHtml,
        })}
      </select>
    `;
    const runLabel = getDispatchButtonLabel(reqAction, targetId);
    const targetBtn = targetId
      ? `<button type="button" class="btn btn-ghost ${sizeClass}" data-open-item="${escapeHtml(targetId)}">Open ${escapeHtml(targetId)}</button>`
      : '';
    return `${selectHtml}${profileSelectHtml}${harnessSelectHtml}${modelSelectHtml}${effortSelectHtml}<button type="button" class="btn btn-primary ${sizeClass}" data-approve-dispatch="${propId}" data-dispatch-target="${escapeHtml(targetId)}">${escapeHtml(runLabel)}</button><button type="button" class="btn btn-danger-ghost ${sizeClass}" data-dismiss="${propId}">Dismiss</button>${targetBtn}`;
  }

  if (prop.mode === 'plan') {
    if (isAgentPlanProposal(prop)) {
      return `<button type="button" class="btn btn-primary ${sizeClass}" data-approve-create-tickets="${propId}">Create Tickets from Plan</button><button type="button" class="btn btn-ghost ${sizeClass}" data-approve="${propId}" data-approve-kind="agent_plan">Save Plan Only</button><button type="button" class="btn btn-danger-ghost ${sizeClass}" data-dismiss="${propId}">Dismiss</button>${openBtn}`;
    }
    return `<button type="button" class="btn btn-primary ${sizeClass}" data-approve-pipeline="${propId}">Approve &amp; Run Pipeline</button><button type="button" class="btn btn-ghost ${sizeClass}" data-approve="${propId}" data-approve-kind="plan">Save Plan Only</button><button type="button" class="btn btn-danger-ghost ${sizeClass}" data-dismiss="${propId}">Dismiss</button>${openBtn}`;
  }

  if (prop.mode === 'merge') {
    const noteInputHtml = showNoteInput
      ? `<input type="text" class="approval-note-input merge-feedback-input" data-approval-note="${propId}" placeholder="Feedback for Request Changes (or merge note)…" aria-label="Merge feedback note" />`
      : '';
    return `${noteInputHtml}<button type="button" class="btn btn-primary ${sizeClass}" data-approve-merge="${propId}">Approve &amp; Merge</button><button type="button" class="btn btn-danger-ghost ${sizeClass}" data-request-changes="${propId}">Request Changes</button>${openBtn}`;
  }

  if (isClarifyProposal(prop)) {
    const itemAttr = prop.item_id ? ` data-open-approval-item="${escapeHtml(prop.item_id)}"` : '';
    return `<button type="button" class="btn btn-primary ${sizeClass}" data-open-approval-detail="${propId}"${itemAttr}>Answer Questions</button><button type="button" class="btn btn-danger-ghost ${sizeClass}" data-dismiss="${propId}">Dismiss</button>${openBtn}`;
  }

  if (prop.mode === 'approval') {
    const noteInputHtml = showNoteInput
      ? `<input type="text" class="approval-note-input" data-approval-note="${propId}" placeholder="Optional answer or guidance for the agent…" aria-label="Optional approval note" />`
      : '';
    return `${noteInputHtml}<button type="button" class="btn btn-primary ${sizeClass}" data-approve-continue="${propId}">Approve &amp; Continue</button><button type="button" class="btn btn-ghost ${sizeClass}" data-approve-note-only="${propId}">Approve Note Only</button><button type="button" class="btn btn-danger-ghost ${sizeClass}" data-reject="${propId}">Reject</button>${openBtn}`;
  }

  if (prop.mode === 'note_update') {
    const notePath = String(payload.note_path ?? payload.notePath ?? '').trim();
    const noteBtn = notePath
      ? `<button type="button" class="btn btn-ghost ${sizeClass}" data-open-knowledge-note="${escapeHtml(notePath)}">Open Note</button>`
      : '';
    return `<button type="button" class="btn btn-primary ${sizeClass}" data-approve="${propId}" data-approve-kind="note_update">Apply Note Update</button><button type="button" class="btn btn-danger-ghost ${sizeClass}" data-dismiss="${propId}">Dismiss</button>${noteBtn}${openBtn}`;
  }

  if (prop.mode === 'create') {
    return `<button type="button" class="btn btn-primary ${sizeClass}" data-approve="${propId}" data-approve-kind="create">Create Ticket</button><button type="button" class="btn btn-danger-ghost ${sizeClass}" data-dismiss="${propId}">Dismiss</button>${openBtn}`;
  }

  return `<button type="button" class="btn btn-primary ${sizeClass}" data-approve="${propId}" data-approve-kind="update">Apply Changes</button><button type="button" class="btn btn-danger-ghost ${sizeClass}" data-dismiss="${propId}">Dismiss</button>${openBtn}`;
}

export function formatProposalStatusLabel(prop, msg = null) {
  const status = prop?.status || msg?.metadata?.status || 'pending';
  const mode = prop?.mode || msg?.metadata?.mode || 'update';
  const payload = prop?.payload || msg?.metadata?.payload || {};
  const resolution = payload.resolution || msg?.metadata?.resolution || null;

  if (status === 'pending') return 'pending';
  if (resolution?.outcome === 'superseded') {
    return resolution.reason ? `superseded · ${resolution.reason}` : 'superseded';
  }
  if (resolution?.outcome === 'dismissed') {
    return 'dismissed';
  }
  if (resolution?.outcome === 'merge_dispatched') {
    return 'approved · merge dispatched';
  }
  if (resolution?.outcome === 'changes_requested') {
    return 'changes requested';
  }
  if (resolution?.optionName) {
    return `${status} · ${resolution.optionName}`;
  }
  if (resolution?.outcome === 'tickets_requested') {
    return 'approved · creating tickets';
  }
  if (resolution?.outcome === 'pipeline_dispatched') {
    return 'approved · pipeline dispatched';
  }
  if (resolution?.outcome === 'work_dispatched') {
    return 'approved · work dispatched';
  }
  if (resolution?.plan_only) {
    return 'approved · plan saved';
  }
  if (resolution?.clarify) {
    return resolution.stop_clarifying
      ? `${status} · proceeded to plan`
      : `${status} · answers submitted`;
  }
  if (resolution?.continued) {
    return `${status} · continued`;
  }
  if (resolution?.note_only) {
    return `${status} · note only`;
  }
  if (mode === 'dispatch' && resolution?.action) {
    const parts = [status, resolution.action];
    if (resolution.pipeline_profile) parts.push(`profile:${resolution.pipeline_profile}`);
    if (resolution.harness) parts.push(resolution.harness);
    if (resolution.model) parts.push(resolution.model);
    if (resolution.effort) parts.push(`effort:${resolution.effort}`);
    return `${parts.join(' · ')}${resolution.overridden ? ' (overridden)' : ''}`;
  }
  if (resolution?.outcome === 'note_updated' || (mode === 'note_update' && resolution?.note_path)) {
    return resolution.note_path
      ? `approved · updated ${resolution.note_path}`
      : 'approved · note updated';
  }
  if (resolution?.created_item_id) {
    return `${status} · ${resolution.created_item_id}`;
  }
  return status;
}

export function getProposalCardStatusClass(prop, msg = null) {
  const status = prop?.status || msg?.metadata?.status || 'pending';
  const payload = prop?.payload || msg?.metadata?.payload || {};
  const resolution = payload.resolution || msg?.metadata?.resolution || null;
  if (status === 'rejected' && resolution?.outcome === 'superseded') return 'status-superseded';
  if (status === 'rejected' && resolution?.outcome === 'dismissed') return 'status-dismissed';
  return `status-${status}`;
}

export function renderApprovalsSectionsHtml({
  liveBlockers = [],
  suggestedChanges = [],
  staleProposals = [],
  renderCardHtml,
}) {
  const staleSet = new Set((staleProposals || []).map((p) => p.id));
  const dismissStaleBtn =
    staleProposals.length > 0
      ? `<button type="button" class="btn btn-ghost btn-sm" data-dismiss-stale="true">Dismiss Stale (${staleProposals.length})</button>`
      : '';

  const toolbarHtml = `
    <div class="approvals-toolbar">
      <div class="approvals-summary-pills">
        <span class="approvals-summary-pill ${liveBlockers.length > 0 ? 'is-blocker' : ''}">
          ${renderIcon('hand', { size: 14 })} Live Blockers <strong>${liveBlockers.length}</strong>
        </span>
        <span class="approvals-summary-pill is-suggestion">
          ${renderIcon('sparkles', { size: 14 })} Suggested Changes <strong>${suggestedChanges.length}</strong>
        </span>
      </div>
      <div class="approvals-toolbar-actions">
        ${dismissStaleBtn}
      </div>
    </div>
  `;

  let sectionsHtml = '';
  if (liveBlockers.length > 0) {
    sectionsHtml += `
      <section class="approvals-section is-blockers" aria-label="Live Blockers">
        <div class="approvals-section-header">
          <div class="approvals-section-title-group">
            <span class="approvals-section-title">${renderIcon('hand', { size: 15 })} Live Blockers (Needs You Now)</span>
            <span class="column-count is-blocker">${liveBlockers.length}</span>
          </div>
          <span class="muted small">Paused agents waiting for your permission or decision before continuing.</span>
        </div>
        <div class="proposals-list">
          ${liveBlockers.map((p) => renderCardHtml(p, { isBlocker: true, isStale: staleSet.has(p.id) })).join('')}
        </div>
      </section>
    `;
  }

  if (suggestedChanges.length > 0) {
    sectionsHtml += `
      <section class="approvals-section is-suggestions" aria-label="Suggested Changes">
        <div class="approvals-section-header">
          <div class="approvals-section-title-group">
            <span class="approvals-section-title">${renderIcon('sparkles', { size: 15 })} Suggested Changes</span>
            <span class="column-count">${suggestedChanges.length}</span>
          </div>
          <span class="muted small">Proposed plans, ticket edits, new items, and agent dispatches — nothing is blocked.</span>
        </div>
        <div class="proposals-list">
          ${suggestedChanges.map((p) => renderCardHtml(p, { isBlocker: false, isStale: staleSet.has(p.id) })).join('')}
        </div>
      </section>
    `;
  }

  return `<div class="approvals-view">${toolbarHtml}${sectionsHtml}</div>`;
}

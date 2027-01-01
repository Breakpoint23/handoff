/**
 * In-Chat Approvals UI helpers (FEAT-042):
 * - Compact 2-line pending inline approval cards & 1-line auto-collapsed resolved bars
 * - Slim pinned pending-approvals strip for the chat pane (hidden when count === 0)
 * - Approval Detail Modal markup renderers across all proposal modes (create, update,
 *   plan [agent & ticket], merge [with BUG-006 non-main base callout], dispatch,
 *   approval, and acp_permission)
 * - Deterministic 1-of-N queue state machine, render fingerprint & safe keyboard helpers
 *
 * Pure ESM with zero DOM dependencies so it stays directly unit-testable
 * and strictly CSP-compliant (zero inline on* handlers).
 */

import {
  DEFAULT_PIPELINE_PROFILE,
  normalizePipelineProfile,
  isAgentTargetId,
  getPlanReviewHealth,
  renderPlanReviewWarningHtml,
  isAcpPermissionProposal,
  isAgentPlanProposal,
  isClarifyProposal,
  isProposalLiveBlocker,
  isNonMainBaseBranch,
  formatAcpOptionLabel,
  formatDispatchActionName,
  formatPrLinkLabel,
  sanitizeExternalUrl,
  renderMergeProposalMetaHtml,
  renderProposalActionButtonsHtml,
  formatProposalStatusLabel,
  getProposalCardStatusClass,
  partitionProposals,
} from './approvals.js';
import { escapeHtml, stripMarkdownPreview } from './minimal-views.js';
import { renderIcon } from './icons.js';
import { renderCompactChangeMapPillsHtml } from './change-map-ui.js';
import {
  getClarifyRound,
  getClarifySpec,
  getOrInitClarifyDraft,
  renderClarifyCardBodyHtml,
  renderClarifyCardFooterHtml,
  renderClarifyResolvedAuditHtml,
} from './clarify-card-ui.js';

const EDITABLE_PAYLOAD_FIELDS = [
  'title',
  'project',
  'type',
  'status',
  'priority',
  'labels',
  'code_branch',
  'code_pr',
  'chat_id',
  'body',
  'append_note',
];

const DECISION_LEDGER_TAGS = [
  {
    key: 'userDecided',
    tag: 'USER-DECIDED',
    className: 'is-user-decided',
    title: 'Explicitly decided by the user',
  },
  {
    key: 'agentProposed',
    tag: 'AGENT-PROPOSED',
    className: 'is-agent-proposed',
    title: 'Proposed by the agent for review',
  },
  {
    key: 'unresolvedDefaulted',
    tag: 'UNRESOLVED-DEFAULTED',
    className: 'is-unresolved-defaulted',
    title: 'Unresolved decision using a default assumption',
  },
];

const DECISION_LEDGER_META_BY_TAG = new Map(DECISION_LEDGER_TAGS.map((t) => [t.tag, t]));

const DECISION_LEDGER_TOKEN_RE =
  /(?<![A-Za-z0-9_-])(USER-DECIDED|AGENT-PROPOSED|UNRESOLVED-DEFAULTED)(?![A-Za-z0-9_-])/g;

const DECISION_LEDGER_HTML_TOKENIZER_RE =
  /<pre\b[^>]*>[\s\S]*?<\/pre>|<code(?:\s[^>]*)?>\s*(USER-DECIDED|AGENT-PROPOSED|UNRESOLVED-DEFAULTED)\s*<\/code>|<code\b[^>]*>[\s\S]*?<\/code>|<[^>]+>|(?<![A-Za-z0-9_-])(USER-DECIDED|AGENT-PROPOSED|UNRESOLVED-DEFAULTED)(?![A-Za-z0-9_-])/gi;

export function getPlanMarkdownSource(prop, msg = null) {
  const payload = prop?.payload || msg?.metadata?.payload || {};
  const candidates = [
    payload.plan,
    payload.append_note,
    payload.appendNote,
    payload.body,
    msg?.content,
    prop?.summary,
  ];
  for (const candidate of candidates) {
    const clean = String(candidate || '').trim();
    if (clean) return clean;
  }
  return '';
}

export function extractDecisionLedgerCounts(text) {
  const counts = {
    userDecided: 0,
    agentProposed: 0,
    unresolvedDefaulted: 0,
    total: 0,
  };
  const source = String(text || '');
  if (!source) return counts;

  const lines = source.split(/\r?\n/);
  let openFenceChar = '';
  let openFenceLen = 0;

  for (const line of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      const fenceChar = marker[0];
      const trailing = fenceMatch[2] || '';
      if (!openFenceChar) {
        if (!(fenceChar === '`' && trailing.includes('`'))) {
          openFenceChar = fenceChar;
          openFenceLen = marker.length;
        }
        continue;
      }
      if (fenceChar === openFenceChar && marker.length >= openFenceLen && /^\s*$/.test(trailing)) {
        openFenceChar = '';
        openFenceLen = 0;
        continue;
      }
    }
    if (openFenceChar) continue;

    DECISION_LEDGER_TOKEN_RE.lastIndex = 0;
    let m = null;
    while ((m = DECISION_LEDGER_TOKEN_RE.exec(line)) !== null) {
      const meta = DECISION_LEDGER_META_BY_TAG.get(m[1]);
      if (meta) {
        counts[meta.key] += 1;
        counts.total += 1;
      }
    }
  }

  return counts;
}

export function renderDecisionLedgerSummaryPillsHtml(prop, msg = null) {
  const source = getPlanMarkdownSource(prop, msg);
  const counts = extractDecisionLedgerCounts(source);
  if (counts.total === 0) return '';
  return DECISION_LEDGER_TAGS.filter((t) => counts[t.key] > 0)
    .map(
      (t) =>
        `<span class="decision-ledger-pill ${t.className}" title="${escapeHtml(t.title)}">${escapeHtml(t.tag)} <strong>${counts[t.key]}</strong></span>`
    )
    .join('');
}

export function decorateDecisionLedgerHtml(html) {
  const input = String(html || '');
  if (!input) return '';
  return input.replace(DECISION_LEDGER_HTML_TOKENIZER_RE, (match, codeTag, bareTag) => {
    const rawTag = codeTag || bareTag;
    if (!rawTag) return match;
    const meta = DECISION_LEDGER_META_BY_TAG.get(rawTag);
    if (!meta) return match;
    return `<span class="decision-ledger-pill ${meta.className}" title="${escapeHtml(meta.title)}">${meta.tag}</span>`;
  });
}

function defaultMarkdownFallback(md) {
  const clean = String(md || '').trim();
  if (!clean) return '';
  return `<p>${escapeHtml(clean).replace(/\n/g, '<br />')}</p>`;
}

function truncateText(text, maxLen = 48) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function normalizeComparableText(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function formatDiffScalar(val) {
  if (val === null || val === undefined || val === '') return '—';
  if (Array.isArray(val)) return val.length ? val.join(', ') : '—';
  if (typeof val === 'object') {
    try {
      return JSON.stringify(val);
    } catch {
      return String(val);
    }
  }
  return String(val);
}

export function normalizeEffectiveProposal(prop, msg = null) {
  const propId = String(prop?.id || msg?.metadata?.proposal_id || '').trim();
  const mode = prop?.mode || msg?.metadata?.mode || 'update';
  const payload = prop?.payload || msg?.metadata?.payload || {};
  const status = prop?.status || msg?.metadata?.status || 'pending';
  return {
    id: propId,
    item_id: prop?.item_id || msg?.item_id || msg?.metadata?.item_id || '',
    session_id: prop?.session_id || msg?.session_id || null,
    message_id: prop?.message_id ?? (msg?.id != null ? Number(msg.id) : null),
    mode,
    title: prop?.title || msg?.metadata?.title || 'Proposal',
    summary: prop?.summary || '',
    author: prop?.author || msg?.sender_name || msg?.metadata?.author || 'agent',
    payload,
    status,
    decision_note: prop?.decision_note || '',
    itemDiffs: Array.isArray(prop?.itemDiffs) ? prop.itemDiffs : [],
    created_at: prop?.created_at || msg?.created_at || '',
    resolved_at: prop?.resolved_at || msg?.metadata?.resolved_at || '',
  };
}

export function getApprovalModeMeta(prop) {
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

export function buildCompactApprovalMetaPillsHtml(prop, msg = null) {
  if (!prop) return '';
  const payload = prop.payload || {};
  const pills = [];

  if (isAcpPermissionProposal(prop)) {
    const toolName = String(payload.toolName || '').trim();
    const snippet = String(payload.command || payload.filePath || '').trim();
    if (toolName) {
      pills.push(`<span class="approval-meta-pill is-code">${escapeHtml(toolName)}</span>`);
    }
    if (snippet) {
      pills.push(
        `<span class="approval-meta-pill is-snippet" title="${escapeHtml(snippet)}"><code>${escapeHtml(truncateText(snippet, 44))}</code></span>`
      );
    }
    return pills.join('');
  }

  const mode = String(prop.mode || 'update').toLowerCase();

  if (mode === 'merge') {
    const branch = String(payload.code_branch || payload.branch || '').trim();
    const target = String(payload.target_branch || payload.target || 'main').trim() || 'main';
    const nonMain = isNonMainBaseBranch(target);
    const branchPillClass = nonMain
      ? 'merge-branch-pill is-non-main-target approval-meta-pill'
      : 'merge-branch-pill approval-meta-pill';
    pills.push(
      `<span class="${branchPillClass}"${nonMain ? ` title="Base branch ${escapeHtml(target)} (non-main)"` : ''}>${nonMain ? `${renderIcon('alert-triangle', { size: 12 })} ` : ''}<code>${escapeHtml(branch || 'feature-branch')}</code> <span class="merge-arrow" aria-hidden="true">→</span> <code>${escapeHtml(target)}</code></span>`
    );
    const safePrUrl = sanitizeExternalUrl(payload.code_pr || payload.pr || '');
    if (safePrUrl) {
      pills.push(
        `<a class="merge-pr-link" href="${escapeHtml(safePrUrl)}" target="_blank" rel="noopener noreferrer">↗ ${escapeHtml(formatPrLinkLabel(safePrUrl))}</a>`
      );
    }
    const batchItems = Array.isArray(payload.batch_items) ? payload.batch_items.filter(Boolean) : [];
    if (batchItems.length > 1) {
      pills.push(
        `<span class="merge-batch-pill">Batch: ${escapeHtml(String(batchItems.length))}</span>`
      );
    }
    const changeMap = payload.change_map || payload.changeMap || null;
    if (changeMap) {
      const cmPills = renderCompactChangeMapPillsHtml(changeMap);
      if (cmPills) pills.push(cmPills);
    }
    return pills.join('');
  }

  if (mode === 'dispatch') {
    const targetId = String(payload.target_item_id || '').trim();
    const actionLabel = formatDispatchActionName(payload.action);
    const runtimeParts = [payload.harness, payload.model].filter(Boolean);
    const rawProfile = payload.pipeline_profile ?? payload.pipelineProfile ?? '';
    if (targetId) {
      pills.push(`<span class="approval-meta-pill is-id">${escapeHtml(targetId)}</span>`);
    }
    pills.push(`<span class="approval-meta-pill">${escapeHtml(actionLabel)}</span>`);
    if (rawProfile && !isAgentTargetId(targetId)) {
      pills.push(
        `<span class="approval-meta-pill is-profile">${escapeHtml(`profile:${normalizePipelineProfile(rawProfile, DEFAULT_PIPELINE_PROFILE)}`)}</span>`
      );
    }
    if (runtimeParts.length > 0) {
      pills.push(
        `<span class="approval-meta-pill is-code">${escapeHtml(runtimeParts.join(' · '))}</span>`
      );
    }
    return pills.join('');
  }

  if (mode === 'create') {
    const itemType = String(payload.type || 'bug').trim();
    const priority = String(payload.priority || '').trim();
    const project = String(payload.project || '').trim();
    pills.push(
      `<span class="approval-meta-pill type-${escapeHtml(itemType)}">${escapeHtml(itemType)}</span>`
    );
    if (priority) {
      pills.push(
        `<span class="priority-pill priority-${escapeHtml(priority)}">${escapeHtml(priority)}</span>`
      );
    }
    if (project) {
      pills.push(`<span class="approval-meta-pill">${escapeHtml(project)}</span>`);
    }
    return pills.join('');
  }

  if (mode === 'plan') {
    const isAgentPlan = isAgentPlanProposal(prop);
    pills.push(
      `<span class="approval-meta-pill">${isAgentPlan ? 'Agent Scope' : 'Ticket Scope'}</span>`
    );
    if (prop.item_id) {
      pills.push(`<span class="approval-meta-pill is-id">${escapeHtml(prop.item_id)}</span>`);
    }
    const warningPillHtml = renderPlanReviewWarningHtml(prop, msg, { compact: true });
    if (warningPillHtml) {
      pills.push(warningPillHtml);
    }
    const ledgerPillsHtml = renderDecisionLedgerSummaryPillsHtml(prop, msg);
    if (ledgerPillsHtml) {
      pills.push(ledgerPillsHtml);
    }
    return pills.join('');
  }

  if (mode === 'update') {
    const diffFields = (prop.itemDiffs || [])
      .flatMap((d) => (Array.isArray(d?.changes) ? d.changes.map((c) => c.field) : []))
      .filter(Boolean);
    const fallbackFields = EDITABLE_PAYLOAD_FIELDS.filter(
      (k) => payload[k] !== undefined && payload[k] !== null && payload[k] !== ''
    );
    const uniqueFields = Array.from(new Set(diffFields.length ? diffFields : fallbackFields));
    if (payload.status) {
      pills.push(
        `<span class="approval-meta-pill">status → ${escapeHtml(String(payload.status))}</span>`
      );
    }
    for (const field of uniqueFields.filter((f) => !(f === 'status' && payload.status)).slice(0, 3)) {
      pills.push(`<span class="approval-meta-pill is-code">${escapeHtml(field)}</span>`);
    }
    if (uniqueFields.length > 4) {
      pills.push(`<span class="approval-meta-pill">+${uniqueFields.length - 4}</span>`);
    }
    return pills.join('');
  }

  if (isClarifyProposal(prop)) {
    const round = getClarifyRound(prop);
    const spec = getClarifySpec(prop);
    const questions = Array.isArray(spec?.questions) ? spec.questions : [];
    const hasVisual = questions.some((q) => q?.kind === 'visual');
    pills.push(`<span class="approval-meta-pill is-code">Round ${round}</span>`);
    if (questions.length > 0) {
      pills.push(
        `<span class="approval-meta-pill">${questions.length} question${questions.length === 1 ? '' : 's'}</span>`
      );
    }
    if (hasVisual) {
      pills.push('<span class="approval-meta-pill">Visual choices</span>');
    }
    return pills.join('');
  }

  if (mode === 'approval') {
    if (payload.status) {
      pills.push(`<span class="approval-meta-pill">${escapeHtml(String(payload.status))}</span>`);
    }
    return pills.join('');
  }

  return '';
}

function getCompactPreviewText(prop, msg = null) {
  const payload = prop?.payload || {};
  if (isClarifyProposal(prop)) {
    const spec = getClarifySpec(prop);
    const firstPrompt = Array.isArray(spec?.questions) ? spec.questions[0]?.prompt || '' : '';
    const raw = firstPrompt || prop.summary || prop.title || '';
    return stripMarkdownPreview(raw, 135);
  }
  if (isAcpPermissionProposal(prop)) {
    const raw = payload.description || payload.command || payload.filePath || prop.summary || msg?.content || '';
    return stripMarkdownPreview(raw, 130);
  }
  if (prop?.mode === 'dispatch') {
    const raw = payload.instructions || payload.prompt || prop.summary || msg?.content || '';
    return stripMarkdownPreview(raw, 130);
  }
  const raw =
    prop?.summary ||
    msg?.content ||
    payload.plan ||
    payload.body ||
    payload.append_note ||
    payload.description ||
    prop?.title ||
    '';
  return stripMarkdownPreview(raw, 135);
}

function renderResolvedPostActionsHtml(effectiveProp, msg, { activeSession = null } = {}) {
  const status = effectiveProp.status;
  const payload = effectiveProp.payload || {};
  const resolution = payload.resolution || msg?.metadata?.resolution || null;
  const parts = [];

  if (
    (status === 'approved' || resolution?.outcome === 'changes_requested') &&
    resolution?.target_item_id
  ) {
    parts.push(
      `<button type="button" class="btn btn-ghost btn-xs" data-open-item="${escapeHtml(resolution.target_item_id)}">Open ${escapeHtml(resolution.target_item_id)}</button>`
    );
  } else if (status === 'approved' && resolution?.created_item_id) {
    parts.push(
      `<button type="button" class="btn btn-ghost btn-xs" data-open-item="${escapeHtml(resolution.created_item_id)}">Open ${escapeHtml(resolution.created_item_id)}</button>`
    );
  } else if (effectiveProp.mode === 'merge') {
    const safePrUrl = sanitizeExternalUrl(payload.code_pr || payload.pr || '');
    if (safePrUrl) {
      parts.push(
        `<a class="btn btn-ghost btn-xs" href="${escapeHtml(safePrUrl)}" target="_blank" rel="noopener noreferrer">Open ${escapeHtml(formatPrLinkLabel(safePrUrl))}</a>`
      );
    }
  } else if (effectiveProp.item_id && !resolution?.target_item_id && !resolution?.created_item_id) {
    parts.push(
      `<button type="button" class="btn btn-ghost btn-xs" data-open-item="${escapeHtml(effectiveProp.item_id)}">Open</button>`
    );
  }

  if (activeSession?.id) {
    parts.push(
      `<button type="button" class="btn btn-danger-ghost btn-xs" data-cancel-session="${escapeHtml(activeSession.id)}">${renderIcon('square', { size: 11 })} Stop Run</button>`
    );
  }

  return parts.join('');
}

export function renderCompactApprovalCardHtml(
  prop,
  msg = null,
  { harnessesCatalog = null, activeSession = null, formatRelative = () => '' } = {}
) {
  const effectiveProp = normalizeEffectiveProposal(prop, msg);
  const propId = effectiveProp.id;
  const msgId = msg?.id != null ? String(msg.id) : '';
  const anchorKey = propId || msgId;
  const status = effectiveProp.status;
  const mode = effectiveProp.mode;
  const isAcpPerm = isAcpPermissionProposal(effectiveProp);
  const isClarify = isClarifyProposal(effectiveProp);
  const isMerge = mode === 'merge';
  const isDispatch = mode === 'dispatch';
  const isBlocker = isProposalLiveBlocker(effectiveProp);
  const planHealth = mode === 'plan' ? getPlanReviewHealth(effectiveProp, msg) : { status: 'none' };
  const isPlanWarning =
    mode === 'plan' &&
    (planHealth.status === 'unreviewed' || planHealth.status === 'changes_requested');
  const meta = getApprovalModeMeta(effectiveProp);
  const statusLabel = formatProposalStatusLabel(prop || effectiveProp, msg);
  const statusClass = getProposalCardStatusClass(prop || effectiveProp, msg);
  const relTime = formatRelative(effectiveProp.created_at || msg?.created_at || '');

  const anchorAttrs = [
    anchorKey ? `data-approval-card="${escapeHtml(anchorKey)}"` : '',
    propId ? `data-proposal-id="${escapeHtml(propId)}"` : '',
    msgId ? `data-approval-msg-id="${escapeHtml(msgId)}"` : '',
  ]
    .filter(Boolean)
    .join(' ');

  const detailsBtn = `<button type="button" class="btn btn-ghost btn-xs chat-approval-details-btn" data-open-approval-detail="${escapeHtml(propId)}"${msgId ? ` data-approval-msg-id="${escapeHtml(msgId)}"` : ''}>Details</button>`;

  const baseClasses = [
    'chat-approval-card',
    'is-inspectable',
    statusClass,
    isAcpPerm ? 'is-acp-permission' : '',
    isClarify ? 'is-clarify-proposal' : '',
    isBlocker ? 'is-live-blocker' : '',
    isMerge ? 'is-merge-proposal' : '',
    isDispatch ? 'is-dispatch-proposal' : '',
    isPlanWarning ? 'is-plan-warning' : '',
    planHealth.status === 'unreviewed' ? 'is-plan-unreviewed' : '',
    planHealth.status === 'changes_requested' ? 'is-plan-changes-requested' : '',
  ]
    .filter(Boolean)
    .join(' ');

  if (status !== 'pending') {
    const postActions = renderResolvedPostActionsHtml(effectiveProp, msg, { activeSession });
    return `
      <div class="${escapeHtml(baseClasses)} is-resolved-bar" ${anchorAttrs}>
        <div class="chat-approval-resolved-main">
          <span class="chat-approval-icon" aria-hidden="true">${meta.icon}</span>
          <span class="type-pill ${escapeHtml(meta.pillClass)}">${escapeHtml(meta.label)}</span>
          <span class="chat-approval-resolved-title" title="${escapeHtml(effectiveProp.title)}">${escapeHtml(effectiveProp.title)}</span>
          <span class="chat-action-tag chat-approval-status-tag">${escapeHtml(statusLabel)}</span>
          ${relTime ? `<span class="chat-approval-time muted small">${escapeHtml(relTime)}</span>` : ''}
        </div>
        <div class="chat-approval-resolved-actions">
          ${postActions}
          ${detailsBtn}
        </div>
      </div>
    `;
  }

  const metaPillsHtml = buildCompactApprovalMetaPillsHtml(effectiveProp, msg);
  const planWarningBannerHtml = isPlanWarning
    ? renderPlanReviewWarningHtml(effectiveProp, msg)
    : '';
  const previewText = getCompactPreviewText(effectiveProp, msg);
  const actionButtonsHtml = propId
    ? renderProposalActionButtonsHtml(effectiveProp, {
        sizeClass: 'btn-xs',
        showNoteInput: false,
        harnessesCatalog,
      })
    : '';

  return `
    <div class="${escapeHtml(baseClasses)} is-compact" ${anchorAttrs}>
      <div class="chat-approval-compact-line1">
        <div class="chat-approval-compact-id">
          <span class="chat-approval-icon" aria-hidden="true">${meta.icon}</span>
          <span class="type-pill ${escapeHtml(meta.pillClass)}">${escapeHtml(meta.label)}</span>
          <strong class="chat-approval-compact-title" title="${escapeHtml(effectiveProp.title)}">${escapeHtml(effectiveProp.title)}</strong>
          ${metaPillsHtml ? `<span class="chat-approval-compact-pills">${metaPillsHtml}</span>` : ''}
        </div>
        <div class="chat-approval-compact-right">
          <span class="chat-action-tag">${escapeHtml(statusLabel)}</span>
          ${relTime ? `<span class="chat-approval-time muted small">${escapeHtml(relTime)}</span>` : ''}
        </div>
      </div>
      ${planWarningBannerHtml}
      <div class="chat-approval-compact-line2">
        <span class="chat-approval-compact-preview" title="${escapeHtml(previewText)}">${escapeHtml(previewText || effectiveProp.title)}</span>
        <div class="chat-approval-actions is-compact-actions">
          ${actionButtonsHtml}
          ${detailsBtn}
        </div>
      </div>
    </div>
  `;
}

// ---- Slim Pinned Pending-Approvals Strip ----

export function orderPendingProposals(proposals = [], ctx = {}) {
  const pending = (proposals || []).filter((p) => p && p.status === 'pending' && p.id);
  if (pending.length === 0) return [];
  const { liveBlockers, suggestedChanges } = partitionProposals(pending, ctx);
  return [...liveBlockers, ...suggestedChanges];
}

export function renderPendingApprovalsStripHtml(proposals = [], ctx = {}) {
  const ordered = orderPendingProposals(proposals, ctx);
  if (ordered.length === 0) return '';

  const blockerCount = ordered.filter((p) => isProposalLiveBlocker(p)).length;
  const countLabel = `${ordered.length} pending approval${ordered.length === 1 ? '' : 's'}`;
  const chipsHtml = ordered
    .map((p, idx) => {
      const meta = getApprovalModeMeta(p);
      const shortTitle = truncateText(p.title || meta.label, 28);
      return `
        <span class="pending-strip-chip${meta.isBlocker ? ' is-blocker' : ''}">
          <button
            type="button"
            class="pending-strip-chip-open"
            data-open-approval-detail="${escapeHtml(p.id)}"
            data-approval-queue-index="${idx}"
            title="Inspect: ${escapeHtml(p.title || meta.label)}"
          >
            <span class="pending-strip-chip-icon" aria-hidden="true">${meta.icon}</span>
            <span class="pending-strip-chip-label">${escapeHtml(shortTitle)}</span>
          </button>
          <button
            type="button"
            class="pending-strip-chip-jump"
            data-jump-approval="${escapeHtml(p.id)}"
            title="Jump to card in chat"
            aria-label="Jump to ${escapeHtml(p.title || meta.label)} in chat"
          >${renderIcon('arrow-down', { size: 12 })}</button>
        </span>
      `;
    })
    .join('');

  return `
    <div class="chat-pending-strip-inner${blockerCount > 0 ? ' has-blockers' : ''}">
      <div class="chat-pending-strip-badge${blockerCount > 0 ? ' is-blocker' : ''}">
        <span aria-hidden="true">${renderIcon(blockerCount > 0 ? 'hand' : 'sparkles', { size: 13 })}</span>
        <span>${escapeHtml(countLabel)}</span>
      </div>
      <div class="pending-strip-chips" role="list" aria-label="Open approval requests">
        ${chipsHtml}
      </div>
      <div class="chat-pending-strip-actions">
        <button type="button" class="btn btn-primary btn-xs pending-strip-review-btn" data-review-all-approvals="true">Review All (${ordered.length})</button>
      </div>
    </div>
  `;
}

// ---- Approval Detail Modal Renderers ----

export function renderProposalDiffTableHtml(prop, { renderMarkdown = defaultMarkdownFallback } = {}) {
  if (!prop) return '';
  const mdRender = typeof renderMarkdown === 'function' ? renderMarkdown : defaultMarkdownFallback;
  const changes = [];

  for (const diff of prop.itemDiffs || []) {
    if (Array.isArray(diff?.changes)) {
      for (const c of diff.changes) {
        if (c && c.field) {
          changes.push({ field: String(c.field), before: c.before, after: c.after });
        }
      }
    }
  }

  if (changes.length === 0) {
    const payload = prop.payload || {};
    for (const key of EDITABLE_PAYLOAD_FIELDS) {
      if (payload[key] !== undefined && payload[key] !== null && payload[key] !== '') {
        changes.push({ field: key, before: null, after: payload[key] });
      }
    }
  }

  if (changes.length === 0) return '';

  const rowsHtml = changes
    .map((c) => {
      const isMarkdownField = c.field === 'body' || c.field === 'append_note';
      const beforeHtml = isMarkdownField
        ? c.before
          ? `<div class="md-preview approval-diff-md">${mdRender(String(c.before))}</div>`
          : '<span class="muted">—</span>'
        : `<span class="diff-val-before">${escapeHtml(formatDiffScalar(c.before))}</span>`;

      const afterHtml = isMarkdownField
        ? c.after
          ? `<div class="md-preview approval-diff-md">${mdRender(String(c.after))}</div>`
          : '<span class="muted">—</span>'
        : `<span class="diff-val-after">${escapeHtml(formatDiffScalar(c.after))}</span>`;

      return `
        <tr>
          <th scope="row" class="approval-diff-field"><code>${escapeHtml(c.field)}</code></th>
          <td class="approval-diff-before">${beforeHtml}</td>
          <td class="approval-diff-after">${afterHtml}</td>
        </tr>
      `;
    })
    .join('');

  return `
    <section class="approval-detail-section" aria-label="Field changes">
      <div class="approval-detail-section-label">Proposed Field Changes</div>
      <div class="approval-diff-table-wrap">
        <table class="approval-diff-table">
          <thead>
            <tr>
              <th>Field</th>
              <th>Before</th>
              <th>After</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
      </div>
    </section>
  `;
}

export function renderAcpPermissionDetailHtml(prop) {
  if (!isAcpPermissionProposal(prop)) return '';
  const payload = prop.payload || {};
  const toolName = String(payload.toolName || '').trim();
  const toolKind = String(payload.toolKind || '').trim();
  const command = String(payload.command || '').trim();
  const filePath = String(payload.filePath || '').trim();
  const description = String(payload.description || '').trim();
  const rawInput = payload.rawInput && typeof payload.rawInput === 'object' ? payload.rawInput : null;
  const rawInputKeys = rawInput ? Object.keys(rawInput) : [];
  const options = Array.isArray(payload.options) ? payload.options : [];

  const metaPills = [
    toolName ? `<span class="approval-meta-pill is-code">Tool: ${escapeHtml(toolName)}</span>` : '',
    toolKind ? `<span class="approval-meta-pill">Kind: ${escapeHtml(toolKind)}</span>` : '',
  ]
    .filter(Boolean)
    .join('');

  const commandHtml = command
    ? `
      <div class="approval-acp-field">
        <span class="approval-detail-section-label">Command</span>
        <pre class="approval-code-block"><code>${escapeHtml(command)}</code></pre>
      </div>
    `
    : '';

  const filePathHtml = filePath
    ? `
      <div class="approval-acp-field">
        <span class="approval-detail-section-label">Target Path</span>
        <div class="approval-path-box"><code>${escapeHtml(filePath)}</code></div>
      </div>
    `
    : '';

  const descHtml = description
    ? `<div class="approval-acp-field"><span class="approval-detail-section-label">Details</span><p class="approval-acp-desc">${escapeHtml(description)}</p></div>`
    : '';

  let rawInputHtml = '';
  if (rawInputKeys.length > 0) {
    let serialized = '';
    try {
      serialized = JSON.stringify(rawInput, null, 2);
    } catch {
      serialized = String(rawInput);
    }
    rawInputHtml = `
      <div class="approval-acp-field">
        <span class="approval-detail-section-label">Raw Input</span>
        <pre class="approval-code-block"><code>${escapeHtml(serialized)}</code></pre>
      </div>
    `;
  }

  const optionsHtml =
    options.length > 0
      ? `
      <div class="approval-acp-field">
        <span class="approval-detail-section-label">Permission Options</span>
        <div class="approval-acp-options">
          ${options
            .map((opt) => {
              const label = formatAcpOptionLabel(opt);
              const kind = String(opt?.kind || '').trim();
              return `<span class="approval-meta-pill">${escapeHtml(label)}${kind ? ` <span class="muted">(${escapeHtml(kind)})</span>` : ''}</span>`;
            })
            .join('')}
        </div>
      </div>
    `
      : '';

  return `
    <section class="approval-detail-section approval-acp-detail" aria-label="Permission request details">
      ${metaPills ? `<div class="approval-acp-meta">${metaPills}</div>` : ''}
      ${commandHtml}
      ${filePathHtml}
      ${descHtml}
      ${rawInputHtml}
      ${optionsHtml}
    </section>
  `;
}

export function renderDispatchDetailHtml(prop, { renderMarkdown = defaultMarkdownFallback } = {}) {
  if (!prop || prop.mode !== 'dispatch') return '';
  const mdRender = typeof renderMarkdown === 'function' ? renderMarkdown : defaultMarkdownFallback;
  const payload = prop.payload || {};
  const targetId = String(payload.target_item_id || '').trim();
  const isAgentTarget = isAgentTargetId(targetId);
  const actionText = formatDispatchActionName(payload.action);
  const profileText = normalizePipelineProfile(
    payload.pipeline_profile ?? payload.pipelineProfile,
    DEFAULT_PIPELINE_PROFILE
  );
  const harnessText = String(payload.harness || '').trim() || 'Default';
  const modelText = String(payload.model || '').trim() || 'Auto';
  const effortText = String(payload.effort || payload.reasoning_effort || '').trim() || 'Default';
  const instructions = String(payload.instructions || payload.prompt || payload.message || '').trim();

  const targetHtml = targetId
    ? `<button type="button" class="btn btn-ghost btn-xs" data-open-item="${escapeHtml(targetId)}">Open ${escapeHtml(targetId)}</button>`
    : '<span class="muted">—</span>';

  const profileCellHtml = isAgentTarget
    ? ''
    : `
        <div class="approval-dispatch-cell">
          <span class="muted small">Profile</span>
          <div><code>${escapeHtml(profileText)}</code></div>
        </div>
      `;

  const instructionsHtml = instructions
    ? `
      <div class="approval-dispatch-instructions">
        <span class="approval-detail-section-label">Dispatch Instructions</span>
        <div class="md-preview">${mdRender(instructions)}</div>
      </div>
    `
    : '';

  return `
    <section class="approval-detail-section approval-dispatch-summary" aria-label="Dispatch payload summary">
      <div class="approval-detail-section-label">Dispatch Payload</div>
      <div class="approval-dispatch-grid">
        <div class="approval-dispatch-cell">
          <span class="muted small">Target</span>
          <div>${targetHtml}</div>
        </div>
        <div class="approval-dispatch-cell">
          <span class="muted small">Action</span>
          <div><strong>${escapeHtml(actionText)}</strong></div>
        </div>
        ${profileCellHtml}
        <div class="approval-dispatch-cell">
          <span class="muted small">Harness</span>
          <div><code>${escapeHtml(harnessText)}</code></div>
        </div>
        <div class="approval-dispatch-cell">
          <span class="muted small">Model</span>
          <div><code>${escapeHtml(modelText)}</code></div>
        </div>
        <div class="approval-dispatch-cell">
          <span class="muted small">Effort</span>
          <div><code>${escapeHtml(effortText)}</code></div>
        </div>
      </div>
      ${instructionsHtml}
    </section>
  `;
}

function getNoteInputPlaceholder(prop) {
  const mode = String(prop?.mode || 'update').toLowerCase();
  if (mode === 'merge') return 'Feedback for Request Changes (or merge note)…';
  if (mode === 'approval') return 'Optional answer or guidance for the agent…';
  return 'Optional note or feedback…';
}

export function renderApprovalDetailModalHtml({
  prop,
  msg = null,
  queueIndex = 0,
  queueTotal = 0,
  queueMode = false,
  harnessesCatalog = null,
  activeSession = null,
  planFlowFiles = null,
  theme = 'dark',
  formatRelative = () => '',
  renderMarkdown = defaultMarkdownFallback,
} = {}) {
  const mdRender = typeof renderMarkdown === 'function' ? renderMarkdown : defaultMarkdownFallback;
  const effectiveProp = normalizeEffectiveProposal(prop, msg);
  const propId = effectiveProp.id;
  const mode = effectiveProp.mode;
  const status = effectiveProp.status;
  const payload = effectiveProp.payload || {};
  const isAcpPerm = isAcpPermissionProposal(effectiveProp);
  const isClarify = isClarifyProposal(effectiveProp);
  const isMerge = mode === 'merge';
  const isDispatch = mode === 'dispatch';
  const meta = getApprovalModeMeta(effectiveProp);
  const statusLabel = formatProposalStatusLabel(prop || effectiveProp, msg);
  const statusClass = getProposalCardStatusClass(prop || effectiveProp, msg);
  const createdRel = formatRelative(effectiveProp.created_at || msg?.created_at || '');
  const resolvedRel = effectiveProp.resolved_at ? formatRelative(effectiveProp.resolved_at) : '';

  const headerHtml = `
    <div class="approval-detail-head-meta">
      <span class="chat-approval-icon" aria-hidden="true">${meta.icon}</span>
      <span class="type-pill ${escapeHtml(meta.pillClass)}">${escapeHtml(meta.label)}</span>
      <span class="chat-action-tag ${escapeHtml(statusClass)}">${escapeHtml(statusLabel)}</span>
      ${effectiveProp.item_id ? `<span class="item-id-chip">${escapeHtml(effectiveProp.item_id)}</span>` : ''}
    </div>
    <h2 class="approval-detail-title" id="approvalDetailTitle">${escapeHtml(effectiveProp.title)}</h2>
    <div class="approval-detail-subline muted small">
      <span>by ${escapeHtml(effectiveProp.author || 'agent')}</span>
      ${createdRel ? `<span>· ${escapeHtml(createdRel)}</span>` : ''}
      ${resolvedRel ? `<span>· resolved ${escapeHtml(resolvedRel)}</span>` : ''}
    </div>
  `;

  const showQueueNav = queueTotal > 1 || (queueMode && queueTotal > 0);
  const clampedIdx = queueTotal > 0 ? Math.min(Math.max(0, queueIndex), queueTotal - 1) : 0;
  const queueNavHtml = showQueueNav
    ? `
      <div class="approval-queue-nav-inner">
        <div class="approval-queue-nav-controls">
          <button
            type="button"
            class="btn btn-ghost btn-xs"
            data-approval-queue-step="-1"
            ${clampedIdx <= 0 ? 'disabled' : ''}
            aria-label="Previous pending approval"
          >← Prev</button>
          <span class="approval-queue-counter">${clampedIdx + 1} of ${queueTotal}</span>
          <button
            type="button"
            class="btn btn-ghost btn-xs"
            data-approval-queue-step="1"
            ${clampedIdx >= queueTotal - 1 ? 'disabled' : ''}
            aria-label="Next pending approval"
          >Next →</button>
        </div>
        <span class="approval-queue-hint muted small">← / → step · Esc close</span>
      </div>
    `
    : '';

  const closeBtnHtml = `<button type="button" class="btn btn-ghost btn-sm" data-close-approval-detail="true">Close</button>`;

  if (isClarify) {
    if (status === 'pending' && propId) {
      const draft = getOrInitClarifyDraft(effectiveProp);
      const bodyHtml = renderClarifyCardBodyHtml(effectiveProp, { draft, theme });
      const footerHtml = renderClarifyCardFooterHtml(effectiveProp, { draft });
      return { headerHtml, queueNavHtml, bodyHtml, footerHtml };
    }
    const bodyHtml = renderClarifyResolvedAuditHtml(effectiveProp);
    const postActionsHtml = renderResolvedPostActionsHtml(effectiveProp, msg, { activeSession });
    const footerHtml = `
      <div class="chat-approval-actions approval-detail-actions is-resolved-footer">
        <span class="chat-action-tag ${escapeHtml(statusClass)}">${escapeHtml(statusLabel)}</span>
        ${postActionsHtml}
        <div class="spacer"></div>
        ${closeBtnHtml}
      </div>
    `;
    return { headerHtml, queueNavHtml, bodyHtml, footerHtml };
  }

  const bodySections = [];

  if (isMerge) {
    bodySections.push(renderMergeProposalMetaHtml(effectiveProp, { planFlowFiles }));
  }

  if (isAcpPerm) {
    bodySections.push(renderAcpPermissionDetailHtml(effectiveProp));
  }

  if (isDispatch) {
    bodySections.push(renderDispatchDetailHtml(effectiveProp, { renderMarkdown: mdRender }));
  }

  // Deduplicated full Markdown content blocks (summary, message content, plan/body)
  const seenMarkdown = new Set();
  const pushMarkdownSection = (label, rawText, { decorateLedger = false } = {}) => {
    const clean = String(rawText || '').trim();
    if (!clean) return;
    const norm = normalizeComparableText(clean);
    if (!norm || seenMarkdown.has(norm)) return;
    seenMarkdown.add(norm);
    const rendered = mdRender(clean);
    const htmlBody = decorateLedger ? decorateDecisionLedgerHtml(rendered) : rendered;
    bodySections.push(`
      <section class="approval-detail-section">
        ${label ? `<div class="approval-detail-section-label">${escapeHtml(label)}</div>` : ''}
        <div class="approval-detail-markdown md-preview">${htmlBody}</div>
      </section>
    `);
  };

  if (isAcpPerm) {
    if (payload.description) {
      seenMarkdown.add(normalizeComparableText(payload.description));
    }
    pushMarkdownSection('Request Summary', effectiveProp.summary);
    pushMarkdownSection('Chat Message', msg?.content);
  } else if (mode === 'plan') {
    const isAgentPlan = isAgentPlanProposal(effectiveProp);
    const ledgerSummaryHtml = renderDecisionLedgerSummaryPillsHtml(effectiveProp, msg);
    const warningBannerHtml = renderPlanReviewWarningHtml(effectiveProp, msg);
    const primaryPlan = getPlanMarkdownSource(effectiveProp, msg);
    const primaryNorm = normalizeComparableText(primaryPlan);
    const isRedundantPlanSnippet = (rawText) => {
      const norm = normalizeComparableText(rawText);
      if (!norm) return true;
      return Boolean(primaryNorm && primaryNorm.includes(norm));
    };

    bodySections.push(
      `<div class="approval-plan-scope-bar"><span class="approval-meta-pill">${renderIcon(isAgentPlan ? 'map' : 'clipboard-list', { size: 13 })} ${isAgentPlan ? 'Agent Research &amp; Plan' : 'Ticket Implementation Plan'}</span>${ledgerSummaryHtml ? `<span class="approval-plan-ledger-pills">${ledgerSummaryHtml}</span>` : ''}</div>`
    );
    if (warningBannerHtml) {
      bodySections.push(warningBannerHtml);
    }
    pushMarkdownSection('Plan & Summary', primaryPlan, { decorateLedger: true });
    if (!isRedundantPlanSnippet(effectiveProp.summary)) {
      pushMarkdownSection('Summary', effectiveProp.summary, { decorateLedger: true });
    }
    if (!isRedundantPlanSnippet(msg?.content)) {
      pushMarkdownSection('Details', msg?.content, { decorateLedger: true });
    }
    if (!isRedundantPlanSnippet(payload.body)) {
      pushMarkdownSection('Proposed Body', payload.body, { decorateLedger: true });
    }
  } else if (mode === 'create' || mode === 'update') {
    pushMarkdownSection('Summary', effectiveProp.summary);
    pushMarkdownSection('Details', msg?.content);
    const diffHtml = renderProposalDiffTableHtml(effectiveProp, { renderMarkdown: mdRender });
    if (diffHtml) bodySections.push(diffHtml);
  } else if (isDispatch) {
    const instr = String(payload.instructions || payload.prompt || payload.message || '').trim();
    if (instr) seenMarkdown.add(normalizeComparableText(instr));
    pushMarkdownSection('Summary', effectiveProp.summary);
    pushMarkdownSection('Details', msg?.content);
  } else {
    // approval (non-ACP) or merge
    pushMarkdownSection('Details', msg?.content || effectiveProp.summary);
    pushMarkdownSection('Summary', effectiveProp.summary);
    pushMarkdownSection('Notes', payload.append_note || payload.body);
  }

  const decisionNote = String(effectiveProp.decision_note || '').trim();
  if (status !== 'pending' && decisionNote) {
    bodySections.push(`
      <section class="approval-detail-section approval-decision-note">
        <div class="approval-detail-section-label">Decision Note</div>
        <div class="md-preview">${mdRender(decisionNote)}</div>
      </section>
    `);
  }

  const bodyHtml =
    bodySections.filter(Boolean).join('') ||
    `<p class="muted">${escapeHtml(effectiveProp.title)}</p>`;

  let footerHtml = '';
  if (status === 'pending' && propId) {
    const noteInputHtml = !isAcpPerm
      ? `<div class="approval-detail-note-wrap"><input type="text" class="approval-note-input approval-detail-note-input" data-approval-note="${escapeHtml(propId)}" placeholder="${escapeHtml(getNoteInputPlaceholder(effectiveProp))}" aria-label="Optional note or feedback" /></div>`
      : '';
    const actionButtonsHtml = renderProposalActionButtonsHtml(effectiveProp, {
      sizeClass: 'btn-sm',
      showNoteInput: false,
      harnessesCatalog,
    });
    footerHtml = `
      <div class="chat-approval-actions approval-detail-actions">
        ${noteInputHtml}
        <div class="approval-detail-btn-row">
          ${actionButtonsHtml}
          <div class="spacer"></div>
          ${closeBtnHtml}
        </div>
      </div>
    `;
  } else {
    const postActionsHtml = renderResolvedPostActionsHtml(effectiveProp, msg, { activeSession });
    footerHtml = `
      <div class="chat-approval-actions approval-detail-actions is-resolved-footer">
        <span class="chat-action-tag ${escapeHtml(statusClass)}">${escapeHtml(statusLabel)}</span>
        ${postActionsHtml}
        <div class="spacer"></div>
        ${closeBtnHtml}
      </div>
    `;
  }

  return { headerHtml, queueNavHtml, bodyHtml, footerHtml };
}

// ---- Queue State Machine, Render Fingerprint & Safe Keyboard Helpers ----

export function createApprovalModalState() {
  return {
    open: false,
    queueMode: false,
    activeProposalId: '',
    activeMessageId: '',
    queueIds: [],
    index: 0,
    activeRenderKey: '',
  };
}

export function getApprovalRenderKey(prop, msg = null, activeSession = null) {
  const payload = prop?.payload || msg?.metadata?.payload || {};
  const resolution = payload.resolution || msg?.metadata?.resolution || null;
  let resolutionKey = '';
  if (resolution) {
    try {
      resolutionKey = JSON.stringify(resolution);
    } catch {
      resolutionKey = String(resolution);
    }
  }
  const effectiveMode = String(prop?.mode || msg?.metadata?.mode || '').toLowerCase();
  const isPlan = effectiveMode === 'plan';
  const planHealthStatus = isPlan ? getPlanReviewHealth(prop, msg).status : '';
  const planSource = isPlan ? getPlanMarkdownSource(prop, msg) : '';
  const ledgerCounts = planSource ? extractDecisionLedgerCounts(planSource) : null;
  const ledgerKey =
    ledgerCounts && ledgerCounts.total > 0
      ? `${ledgerCounts.userDecided}:${ledgerCounts.agentProposed}:${ledgerCounts.unresolvedDefaulted}`
      : '';
  const profileKey = String(payload.pipeline_profile ?? payload.pipelineProfile ?? '');
  return [
    String(prop?.id || ''),
    String(prop?.status || msg?.metadata?.status || ''),
    String(prop?.resolved_at || ''),
    String(prop?.summary || ''),
    String(prop?.decision_note || ''),
    resolutionKey,
    planHealthStatus,
    ledgerKey,
    profileKey,
    String(planSource.length),
    msg?.id != null ? String(msg.id) : '',
    String(msg?.content || ''),
    String(activeSession?.id || ''),
    String(activeSession?.status || ''),
  ].join('\u001f');
}

export function openApprovalModalState(
  _prevState,
  { proposalId = '', messageId = '', pendingIds = [], queueMode = false } = {}
) {
  const cleanPending = Array.isArray(pendingIds) ? pendingIds.map((id) => String(id || '')).filter(Boolean) : [];
  const cleanPropId = String(proposalId || '').trim();
  const cleanMsgId = String(messageId || '').trim();

  if (queueMode) {
    if (cleanPending.length === 0) {
      return createApprovalModalState();
    }
    const targetIdx = cleanPropId ? cleanPending.indexOf(cleanPropId) : 0;
    const index = targetIdx >= 0 ? targetIdx : 0;
    return {
      open: true,
      queueMode: true,
      activeProposalId: cleanPending[index],
      activeMessageId: '',
      queueIds: cleanPending,
      index,
      activeRenderKey: '',
    };
  }

  if (!cleanPropId && !cleanMsgId) {
    return createApprovalModalState();
  }

  const pendingIdx = cleanPropId ? cleanPending.indexOf(cleanPropId) : -1;
  return {
    open: true,
    queueMode: false,
    activeProposalId: cleanPropId,
    activeMessageId: cleanMsgId,
    queueIds: pendingIdx >= 0 ? cleanPending : [],
    index: pendingIdx >= 0 ? pendingIdx : 0,
    activeRenderKey: '',
  };
}

export function stepApprovalQueue(modalState, delta) {
  if (!modalState?.open || !Array.isArray(modalState.queueIds) || modalState.queueIds.length <= 1) {
    return modalState;
  }
  const step = Number(delta || 0);
  if (!Number.isFinite(step) || step === 0) return modalState;
  const nextIndex = Math.min(Math.max(0, modalState.index + step), modalState.queueIds.length - 1);
  if (nextIndex === modalState.index) return modalState;
  return {
    ...modalState,
    index: nextIndex,
    activeProposalId: modalState.queueIds[nextIndex],
    activeMessageId: '',
    activeRenderKey: '',
  };
}

export function syncApprovalModalAfterUpdate(modalState, proposals = [], ctx = {}) {
  if (!modalState?.open) {
    return { state: modalState || createApprovalModalState(), shouldClose: false, advanced: false };
  }

  const nextPendingIds = orderPendingProposals(proposals, ctx).map((p) => p.id);
  const currentId = modalState.activeProposalId;
  const currentPendingIdx = currentId ? nextPendingIds.indexOf(currentId) : -1;

  if (modalState.queueMode) {
    if (currentPendingIdx >= 0) {
      return {
        state: {
          ...modalState,
          queueIds: nextPendingIds,
          index: currentPendingIdx,
        },
        shouldClose: false,
        advanced: false,
      };
    }

    if (nextPendingIds.length === 0) {
      return {
        state: createApprovalModalState(),
        shouldClose: true,
        advanced: false,
      };
    }

    const nextIndex = Math.min(Math.max(0, modalState.index), nextPendingIds.length - 1);
    return {
      state: {
        ...modalState,
        queueIds: nextPendingIds,
        index: nextIndex,
        activeProposalId: nextPendingIds[nextIndex],
        activeMessageId: '',
        activeRenderKey: '',
      },
      shouldClose: false,
      advanced: true,
    };
  }

  // Single-card inspect mode: preserve active card even after resolution so user sees final status
  return {
    state: {
      ...modalState,
      queueIds: currentPendingIdx >= 0 ? nextPendingIds : [],
      index: currentPendingIdx >= 0 ? currentPendingIdx : 0,
    },
    shouldClose: false,
    advanced: false,
  };
}

function isEditableElement(el) {
  if (!el) return false;
  const tag = String(el.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  return false;
}

export function shouldInspectApprovalCardTarget(target) {
  if (!target || typeof target.closest !== 'function') return false;
  if (target.closest('button, a, input, select, textarea, label')) return false;
  return Boolean(target.closest('.chat-approval-card'));
}

export function shouldHandleApprovalModalKeydown(event, modalState, activeElement = null) {
  if (!modalState?.open || !event) return null;
  if (event.key === 'Escape') return 'close';

  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return null;
  if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return null;
  if (!Array.isArray(modalState.queueIds) || modalState.queueIds.length <= 1) return null;
  if (isEditableElement(event.target) || isEditableElement(activeElement)) return null;

  return event.key === 'ArrowLeft' ? 'prev' : 'next';
}

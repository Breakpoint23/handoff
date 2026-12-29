/**
 * UI Minimalism Phase 2 helpers (FEAT-026):
 * - Focused Inbox Live Now strip & minimal 2-line Inbox rows
 * - Cleaner Board cards & List view live indicators
 * - 1-line Runner summary rows with expandable Details panel
 * - Collapsible Runners panel accordions with refresh-safe state persistence
 *
 * Pure ESM helpers with zero DOM dependencies so they stay directly unit-testable
 * and strictly CSP-compliant (zero inline on* handlers).
 */

import { renderIcon } from './icons.js';

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeHexColor(color, fallback = '#6366f1') {
  const value = String(color || '').trim();
  return /^#[0-9a-f]{3,8}$/i.test(value) ? value : fallback;
}

export function stripMarkdownPreview(text, maxLen = 120) {
  if (!text) return '';
  const cleaned = String(text)
    .replace(/```[\s\S]*?```/g, '[code]')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_~>]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

export function defaultActionLabel(action, { isAgent = false } = {}) {
  if (isAgent) {
    if (action === 'plan') return 'Research & Plan';
    if (action === 'work') return 'Hands-On';
    return 'Advisor';
  }
  if (action === 'orchestrate') return 'Run Pipeline';
  if (action === 'plan') return 'Plan First';
  if (action === 'work') return 'Quick Work';
  if (action === 'merge') return 'Merge (Manual)';
  return 'Chat';
}

function isItemWaitingApproval(item) {
  return (
    Number(item?.pending_proposals_count || 0) > 0 ||
    item?.active_session?.status === 'waiting_approval'
  );
}

export function isItemLiveSession(item) {
  return item?.active_session?.status === 'running' || item?.active_session?.status === 'queued';
}

export function getItemLiveMeta(item, { actionLabel = defaultActionLabel } = {}) {
  const sessionStatus = item?.active_session?.status || '';
  const waiting = isItemWaitingApproval(item);
  const running = sessionStatus === 'running';
  const queued = sessionStatus === 'queued';

  if (waiting) {
    return {
      isLive: running || queued,
      isWaiting: true,
      isRunning: running,
      isQueued: queued,
      isActive: true,
      dotClass: 'is-waiting',
      actionText: 'Needs Approval',
      pillLabel: 'Approval',
    };
  }
  if (running) {
    const label = actionLabel(item.active_session?.action, { isAgent: item?.type === 'agent' });
    return {
      isLive: true,
      isWaiting: false,
      isRunning: true,
      isQueued: false,
      isActive: true,
      dotClass: 'is-live',
      actionText: label,
      pillLabel: label,
    };
  }
  if (queued) {
    return {
      isLive: true,
      isWaiting: false,
      isRunning: false,
      isQueued: true,
      isActive: true,
      dotClass: 'is-queued',
      actionText: 'Queued',
      pillLabel: 'Queued',
    };
  }

  const statusKey = String(item?.status || 'todo');
  return {
    isLive: false,
    isWaiting: false,
    isRunning: false,
    isQueued: false,
    isActive: false,
    dotClass: `status-${statusKey}`,
    actionText: '',
    pillLabel: '',
  };
}

// ---- Focused Inbox: Live Now Strip & 2-Line Rows ----

function liveEntryPriority(entry) {
  if (entry.isWaiting) return 0;
  if (entry.isRunning) return 1;
  return 2; // queued
}

export function collectLiveNowEntries({
  items = [],
  agents = [],
  activeProject = 'all',
  projMap = new Map(),
  actionLabel = defaultActionLabel,
  getActivityTime = () => 0,
} = {}) {
  const seen = new Set();
  const entries = [];

  const pushIfLive = (record, isAgent) => {
    if (!record?.id || seen.has(record.id)) return;
    const meta = getItemLiveMeta(record, { actionLabel });
    if (!meta.isActive) return;

    seen.add(record.id);
    const proj = projMap.get(record.project);
    const isWorkspace = isAgent && record.project === 'general';
    const session = record.active_session || null;
    const hasStoppableSession = Boolean(
      session?.id && ['running', 'queued', 'waiting_approval'].includes(session.status)
    );

    entries.push({
      id: record.id,
      title: record.title || record.id,
      isAgent,
      projectSlug: record.project || '',
      projectName: isWorkspace ? 'Workspace' : proj?.name || record.project || '',
      projectColor: sanitizeHexColor(proj?.color, isWorkspace ? '#6366f1' : '#6366f1'),
      dotClass: meta.dotClass,
      actionText: meta.actionText,
      isWaiting: meta.isWaiting,
      isRunning: meta.isRunning,
      isQueued: meta.isQueued,
      sessionId: hasStoppableSession ? session.id : '',
      cancelRequested: Boolean(session?.cancel_requested),
      activityTime: Number(getActivityTime(record) || 0),
    });
  };

  for (const agent of agents || []) {
    if (activeProject !== 'all' && agent.project !== activeProject) continue;
    pushIfLive(agent, true);
  }
  for (const item of items || []) {
    if (activeProject !== 'all' && item.project !== activeProject) continue;
    pushIfLive(item, false);
  }

  entries.sort((a, b) => {
    const priDiff = liveEntryPriority(a) - liveEntryPriority(b);
    if (priDiff !== 0) return priDiff;
    return b.activityTime - a.activityTime;
  });

  return entries;
}

export function renderLiveNowStripHtml(entries = []) {
  if (!Array.isArray(entries) || entries.length === 0) return '';

  const rowsHtml = entries
    .map((entry) => {
      const titleHtml = entry.isAgent
        ? `<span class="live-now-title">✦ ${escapeHtml(entry.title)}</span>`
        : `<span class="live-now-id">${escapeHtml(entry.id)}</span><span class="live-now-title">${escapeHtml(entry.title)}</span>`;

      const stopBtn = entry.sessionId
        ? `<button type="button" class="btn btn-danger-ghost btn-xs" data-cancel-session="${escapeHtml(entry.sessionId)}">${entry.cancelRequested ? 'Force Stop' : 'Stop'}</button>`
        : '';

      const rowStateClass = entry.isWaiting ? 'is-waiting' : entry.isRunning ? 'is-live' : 'is-queued';

      return `
        <div class="live-now-row ${rowStateClass}">
          <div class="live-now-main" data-inbox-item="${escapeHtml(entry.id)}" role="button" tabindex="0">
            <span class="status-dot ${escapeHtml(entry.dotClass)}" aria-hidden="true"></span>
            ${titleHtml}
            <span class="live-now-action ${rowStateClass}">${escapeHtml(entry.actionText)}</span>
            <span class="live-now-project" title="${escapeHtml(entry.projectName)}">
              <span class="project-dot" style="background:${sanitizeHexColor(entry.projectColor)}"></span>
              <span class="live-now-project-name">${escapeHtml(entry.projectName)}</span>
            </span>
          </div>
          <div class="live-now-actions">
            <button type="button" class="btn btn-ghost btn-xs" data-open-item="${escapeHtml(entry.id)}">Open</button>
            ${stopBtn}
          </div>
        </div>
      `;
    })
    .join('');

  return `
    <section class="inbox-live-now" id="inboxLiveNow" aria-label="Live Now">
      <div class="inbox-live-now-header">
        <span class="inbox-live-now-title">
          <span class="status-dot is-live" aria-hidden="true"></span>
          Live Now
        </span>
        <span class="column-count">${entries.length}</span>
      </div>
      <div class="live-now-list">${rowsHtml}</div>
    </section>
  `;
}

export function renderMinimalInboxRowHtml(
  item,
  {
    projMap = new Map(),
    activeProject = 'all',
    proposalsByItem = new Map(),
    renderProposalActions = null,
    formatRelative = () => '',
    getItemActivityIso = (i) => i.updated_at || i.created_at || '',
    actionLabel = defaultActionLabel,
    formatStatusLabel = (s) => s || '',
  } = {}
) {
  const proj = projMap.get(item.project);
  const projName = proj?.name || item.project || '';
  const projColor = sanitizeHexColor(proj?.color);
  const meta = getItemLiveMeta(item, { actionLabel });
  const pendingProps = proposalsByItem.get(item.id) || [];
  const firstProp = pendingProps[0] || null;

  const previewText = item.last_message?.content
    ? `${item.last_message.sender_name || item.last_message.sender_type}: ${stripMarkdownPreview(item.last_message.content, 130)}`
    : item.body
      ? stripMarkdownPreview(item.body, 120)
      : 'No messages yet';

  const statusTitle = meta.isActive ? meta.actionText : formatStatusLabel(item.status);
  const liveTagHtml = meta.isWaiting
    ? `<span class="inbox-row-live-tag is-waiting">Approval</span>`
    : meta.isLive
      ? `<span class="inbox-row-live-tag is-live">${escapeHtml(meta.actionText)}</span>`
      : '';

  // Secondary metadata tucked cleanly into hover-revealed tray (keeps default row strictly 2 lines)
  const secondaryParts = [];
  if (item.priority && item.priority !== 'medium') {
    secondaryParts.push(
      `<span class="priority-pill priority-${escapeHtml(item.priority)}">${escapeHtml(item.priority)}</span>`
    );
  }
  if (item.code_branch) {
    secondaryParts.push(`<span class="branch-chip">⎇ ${escapeHtml(item.code_branch)}</span>`);
  }
  if (Number(item.messages_count || 0) > 0) {
    secondaryParts.push(`<span class="label-chip">💬 ${Number(item.messages_count)}</span>`);
  }
  for (const label of (item.labels || []).slice(0, 2)) {
    secondaryParts.push(`<span class="label-chip">${escapeHtml(label)}</span>`);
  }
  const hoverMetaHtml = secondaryParts.length
    ? `<span class="inbox-row-hover-meta" aria-hidden="true">${secondaryParts.join('')}</span>`
    : '';

  const projectHtml = `
    <span class="inbox-row-project" title="${escapeHtml(projName)}">
      <span class="project-dot" style="background:${projColor}"></span>
      ${activeProject === 'all' ? `<span class="inbox-row-project-name">${escapeHtml(projName)}</span>` : ''}
    </span>
  `;

  const inlineActions =
    firstProp && typeof renderProposalActions === 'function'
      ? `
      <div class="inbox-card-actions">
        ${renderProposalActions(firstProp, { sizeClass: 'btn-xs', openItemId: item.id })}
      </div>
    `
      : '';

  const stateClass = meta.isWaiting ? 'is-waiting' : meta.isLive ? 'is-live' : '';

  return `
    <article class="inbox-card inbox-row ${stateClass}">
      <div class="inbox-row-main" data-inbox-item="${escapeHtml(item.id)}" role="button" tabindex="0">
        <div class="inbox-row-line1">
          <span class="status-dot ${escapeHtml(meta.dotClass)}" title="${escapeHtml(statusTitle)}" aria-hidden="true"></span>
          <span class="inbox-row-id">${escapeHtml(item.id)}</span>
          <span class="inbox-row-title">${escapeHtml(item.title)}</span>
          ${liveTagHtml}
          <span class="inbox-row-time">${escapeHtml(formatRelative(getItemActivityIso(item)))}</span>
        </div>
        <div class="inbox-row-line2">
          <span class="inbox-row-preview">${escapeHtml(previewText)}</span>
          <span class="inbox-row-line2-right">
            ${hoverMetaHtml}
            ${projectHtml}
          </span>
        </div>
      </div>
      ${inlineActions}
    </article>
  `;
}

// ---- Cleaner Board Cards & List View Indicators ----

export function renderQuickStatusSelectHtml(
  item,
  statusColumns = [],
  { className = 'card-status-select' } = {}
) {
  const hasWontFix = statusColumns.some((s) => s?.key === 'wont_fix');
  const options = [
    ...statusColumns.map(
      (s) =>
        `<option value="${escapeHtml(s.key)}"${item?.status === s.key ? ' selected' : ''}>${escapeHtml(s.label)}</option>`
    ),
    ...(hasWontFix
      ? []
      : [
          `<option value="wont_fix"${item?.status === 'wont_fix' ? ' selected' : ''}>Won't Fix</option>`,
        ]),
  ].join('');
  const id = escapeHtml(item?.id);
  const cls = escapeHtml(className);
  return `<select class="${cls}" data-quick-status="${id}" aria-label="Change status for ${id}">${options}</select>`;
}

export function renderQuickDetailsButtonHtml(
  item,
  { className = 'card-details-btn' } = {}
) {
  const id = escapeHtml(item?.id);
  const cls = escapeHtml(className);
  return `<button type="button" class="${cls}" data-open-details="${id}" title="Open Details" aria-label="Open details for ${id}">${renderIcon('panel-right', { size: 13 })}</button>`;
}

export function renderBoardCardHtml(
  item,
  {
    projMap = new Map(),
    activeProject = 'all',
    statusColumns = [],
    actionLabel = defaultActionLabel,
  } = {}
) {
  const proj = projMap.get(item.project);
  const meta = getItemLiveMeta(item, { actionLabel });
  const cardStateClass = meta.isWaiting ? 'is-waiting' : meta.isLive ? 'is-live' : '';

  const primaryMeta = [];
  if (meta.isWaiting) {
    primaryMeta.push(`<span class="card-live-pill is-waiting"><span class="status-dot is-waiting"></span>Approval</span>`);
  } else if (meta.isLive) {
    primaryMeta.push(
      `<span class="card-live-pill ${meta.isQueued ? 'is-queued' : 'is-live'}"><span class="status-dot ${escapeHtml(meta.dotClass)}"></span>${escapeHtml(meta.pillLabel)}</span>`
    );
  }
  if (item.priority === 'critical' || item.priority === 'high') {
    primaryMeta.push(
      `<span class="priority-pill priority-${escapeHtml(item.priority)}">${escapeHtml(item.priority)}</span>`
    );
  }
  if (activeProject === 'all') {
    primaryMeta.push(
      `<span class="project-tag"><span class="project-dot" style="background:${sanitizeHexColor(proj?.color)}"></span>${escapeHtml(proj?.name || item.project)}</span>`
    );
  }

  const secondaryMeta = [];
  if (item.code_branch) {
    secondaryMeta.push(`<span class="branch-chip">⎇ ${escapeHtml(item.code_branch)}</span>`);
  }
  if (Number(item.messages_count || 0) > 0) {
    secondaryMeta.push(`<span class="label-chip">💬 ${Number(item.messages_count)}</span>`);
  }
  for (const l of (item.labels || []).slice(0, 2)) {
    secondaryMeta.push(`<span class="label-chip">${escapeHtml(l)}</span>`);
  }

  const hasMeta = primaryMeta.length > 0 || secondaryMeta.length > 0;
  const metaHtml = hasMeta
    ? `
      <div class="card-meta">
        ${primaryMeta.join('')}
        ${secondaryMeta.length ? `<span class="card-meta-secondary">${secondaryMeta.join('')}</span>` : ''}
      </div>
    `
    : '';

  return `
    <article class="card ${cardStateClass}" draggable="true" data-item-id="${escapeHtml(item.id)}">
      <div class="card-top">
        <span class="card-id-group">
          ${meta.isActive ? `<span class="status-dot ${escapeHtml(meta.dotClass)}" aria-hidden="true"></span>` : ''}
          <span class="item-id-chip">${escapeHtml(item.id)}</span>
        </span>
        <div class="card-top-right">
          ${renderQuickStatusSelectHtml(item, statusColumns)}
          <span class="card-type-tag type-${escapeHtml(item.type)}">${escapeHtml(item.type)}</span>
          ${renderQuickDetailsButtonHtml(item)}
        </div>
      </div>
      <div class="card-title">${escapeHtml(item.title)}</div>
      ${metaHtml}
    </article>
  `;
}

export function renderListLiveIndicatorHtml(item, { actionLabel = defaultActionLabel } = {}) {
  const meta = getItemLiveMeta(item, { actionLabel });
  if (!meta.isActive) return '';
  const cls = meta.isWaiting ? 'is-waiting' : meta.isQueued ? 'is-queued' : 'is-live';
  return `<span class="card-live-pill ${cls}"><span class="status-dot ${escapeHtml(meta.dotClass)}"></span>${escapeHtml(meta.pillLabel)}</span>`;
}

// ---- Minimalist Runners & Runs Panel State & Renderers ----

export function createRunnersPanelState() {
  return {
    expandedRunnerIds: new Set(),
    accordionOverrides: {
      discover: null,
      mappings: null,
      recent: null,
      audit: null,
    },
  };
}

export function toggleRunnerExpanded(panelState, runnerId) {
  if (!panelState?.expandedRunnerIds || !runnerId) return false;
  if (panelState.expandedRunnerIds.has(runnerId)) {
    panelState.expandedRunnerIds.delete(runnerId);
    return false;
  }
  panelState.expandedRunnerIds.add(runnerId);
  return true;
}

export function hasAttentionProjectMapping(projects = [], getVpsStatus) {
  if (!Array.isArray(projects) || typeof getVpsStatus !== 'function') return false;
  for (const p of projects) {
    if (!p || p.slug === 'general') continue;
    const vps = getVpsStatus(p);
    if (vps?.state === 'provisioning' || vps?.state === 'failed') return true;
  }
  return false;
}

export function resolveRunnersAccordionOpen(
  section,
  { overrides = {}, hasAttentionMapping = false, hasUnmappedRepos = false } = {}
) {
  if (typeof overrides?.[section] === 'boolean') {
    return overrides[section];
  }
  if (section === 'discover') {
    return Boolean(hasUnmappedRepos);
  }
  if (section === 'mappings') {
    return Boolean(hasAttentionMapping);
  }
  return false;
}

export function toggleRunnersAccordion(
  panelState,
  section,
  { hasAttentionMapping = false, hasUnmappedRepos = false } = {}
) {
  if (!panelState?.accordionOverrides || !section) return false;
  const current = resolveRunnersAccordionOpen(section, {
    overrides: panelState.accordionOverrides,
    hasAttentionMapping,
    hasUnmappedRepos,
  });
  const next = !current;
  panelState.accordionOverrides[section] = next;
  return next;
}

export function getRunnerActiveCount(runnerId, activeSessions = []) {
  if (!runnerId || !Array.isArray(activeSessions)) return 0;
  return activeSessions.filter((s) => s?.runner_id === runnerId).length;
}

function renderHarnessQuotaChipHtml(h, quotaHarnesses) {
  const qSnap = quotaHarnesses?.[h.id];
  let qTag = '';
  if (qSnap) {
    const b5h = (qSnap.buckets || []).find((b) => b.window === '5h' && b.percentRemaining !== null);
    const bWk = (qSnap.buckets || []).find((b) => b.window === 'weekly' && b.percentRemaining !== null);
    if (b5h || bWk) {
      const parts = [];
      if (b5h) parts.push(`5h ${Math.round(b5h.percentRemaining)}%`);
      if (bWk) parts.push(`wk ${Math.round(bWk.percentRemaining)}%`);
      qTag = ` · ${parts.join(' · ')}`;
    } else if (qSnap.status && qSnap.status !== 'ok' && qSnap.status !== 'unknown') {
      qTag = ` · ${qSnap.status}`;
    } else if (qSnap.percentRemaining !== null && qSnap.percentRemaining !== undefined) {
      qTag = ` · ${Math.round(qSnap.percentRemaining)}% left`;
    }
  }
  const modelsCount = (h.models || []).length;
  const title = `${h.name || h.id} ${h.version || ''} · ${modelsCount} models${h.defaultModel ? ` · default: ${h.defaultModel}` : ''}${qSnap?.summary ? ` · ${qSnap.summary}` : ''}`;
  return `<span class="label-chip" title="${escapeHtml(title)}">${escapeHtml(h.id)}${h.authenticated ? ' ✓' : ''}${modelsCount ? ` (${modelsCount})` : ''}${escapeHtml(qTag)}</span>`;
}

export function renderRunnerSummaryRowHtml(
  runner,
  {
    activeSessions = [],
    isExpanded = false,
    formatRelative = () => '',
    nowMs = Date.now(),
    features = null,
  } = {}
) {
  const allowTerminal = features?.terminal !== false;
  const allowRestart = features?.remoteRestart !== false;
  const allowSelfUpdate = allowRestart && features?.runnerSelfUpdate !== false;
  const r = runner || {};
  const rs = r.restartState || null;
  const rsStatus = rs?.status || '';
  const isRestartBusy = ['pending', 'draining', 'restarting'].includes(rsStatus);
  const completedAgeMs =
    rsStatus === 'completed' && rs?.completedAt ? nowMs - Date.parse(rs.completedAt) : Infinity;
  const showRecentRestarted =
    rsStatus === 'completed' && Number.isFinite(completedAgeMs) && completedAgeMs < 60_000;

  const dotClass = !r.is_online
    ? rsStatus === 'restarting'
      ? 'warn'
      : 'offline'
    : isRestartBusy
      ? 'warn'
      : '';

  const statusText = !r.is_online
    ? rsStatus === 'restarting'
      ? 'Restarting…'
      : 'Offline'
    : rsStatus === 'restarting' || r.status === 'restarting'
      ? 'Restarting…'
      : rsStatus === 'draining' || r.status === 'draining'
        ? 'Draining…'
        : rsStatus === 'pending'
          ? 'Restart queued'
          : 'Online';

  const activeCount = getRunnerActiveCount(r.id, activeSessions);
  const maxConc = Math.max(1, Number(r.max_concurrency || 1));
  const seenText = r.last_heartbeat_at ? `seen ${formatRelative(r.last_heartbeat_at)}` : 'never seen';

  const restartInlineBadge =
    rsStatus === 'failed'
      ? `<span class="vps-status-chip failed" title="${escapeHtml(rs.error || 'Restart failed')}">Restart failed</span>`
      : rsStatus === 'expired'
        ? `<span class="vps-status-chip failed" title="${escapeHtml(rs.error || 'Restart timed out')}">Restart timed out</span>`
        : '';

  const restartDetailChip =
    rsStatus === 'pending' && r.is_online
      ? `<span class="vps-status-chip provisioning" title="${escapeHtml(rs.update ? 'Update & restart queued' : 'Restart queued')}">↻ ${rs.update ? 'Update &amp; restart queued…' : 'Restart queued…'}</span>`
      : rsStatus === 'draining' && r.is_online
        ? `<span class="vps-status-chip provisioning">⏳ Draining runs…</span>`
        : rsStatus === 'restarting'
          ? `<span class="vps-status-chip provisioning">${r.is_online ? '↻ Restarting…' : '↻ Waiting for runner to reconnect…'}</span>`
          : rsStatus === 'failed'
            ? `<span class="vps-status-chip failed" title="${escapeHtml(rs.error || 'Restart failed')}">Restart failed${rs.error ? `: ${escapeHtml(rs.error.slice(0, 80))}` : ''}</span>`
            : rsStatus === 'expired'
              ? `<span class="vps-status-chip failed" title="${escapeHtml(rs.error || 'Restart timed out')}">⚠ Restart timed out${rs.error ? `: ${escapeHtml(rs.error.slice(0, 70))}` : ''}</span>`
              : showRecentRestarted
                ? `<span class="vps-status-chip mapped">✓ Restarted ${escapeHtml(formatRelative(rs.completedAt))}</span>`
                : '';

  const harnessesHtml = (Array.isArray(r.capabilities?.harnesses) ? r.capabilities.harnesses : [])
    .filter((h) => h && h.installed)
    .map((h) => renderHarnessQuotaChipHtml(h, r.capabilities?.quota?.harnesses))
    .join('');

  const terminalChipHtml = r.capabilities?.terminalConnected
    ? `<span class="label-chip" title="Web Terminal outbound PTY relay connected">terminal ✓ (${Number(r.capabilities.terminalActiveSessions || 0)}/${Number(r.capabilities.terminalMaxSessions || 2)})</span>`
    : r.capabilities?.terminalEnabled
      ? `<span class="label-chip">terminal (connecting)</span>`
      : r.capabilities?.terminalBlockedReason === 'root_forbidden'
        ? `<span class="label-chip" title="Refused to run terminal as root">terminal blocked (root)</span>`
        : '';

  const mappedProjectPaths = r.capabilities?.projectPaths || {};
  const mappedProjectsHtml = (r.capabilities?.projects || [])
    .filter((slug) => slug !== 'general')
    .map((slug) => {
      const p = mappedProjectPaths[slug] || '';
      return `<span class="label-chip" title="${escapeHtml(p || slug)}">${escapeHtml(slug)}${p ? ` · ${escapeHtml(p)}` : ''}</span>`;
    })
    .join('');

  const workspaceRoots = Array.isArray(r.capabilities?.workspaceRoots)
    ? r.capabilities.workspaceRoots
    : r.capabilities?.projectsDir
      ? [r.capabilities.projectsDir]
      : [];
  const discoveredCount = Array.isArray(r.capabilities?.discoveredRepos)
    ? r.capabilities.discoveredRepos.length
    : 0;
  const workspaceRootsHtml = workspaceRoots
    .map((rt) => `<span class="label-chip" title="Scanned workspace root">📁 ${escapeHtml(rt)}</span>`)
    .join('');

  const summaryActions = `
    ${
      allowTerminal && r.capabilities?.terminalConnected
        ? `<button type="button" class="btn btn-ghost btn-xs runner-icon-btn" data-open-runner-terminal="${escapeHtml(r.id)}" title="Open Web Terminal" aria-label="Open Web Terminal for ${escapeHtml(r.name)}">&gt;_</button>`
        : ''
    }
    ${
      allowRestart && r.is_online
        ? `<button type="button" class="btn btn-ghost btn-xs runner-icon-btn" data-restart-runner="${escapeHtml(r.id)}" ${isRestartBusy ? 'disabled' : ''} title="Gracefully drain active runs and restart this runner" aria-label="Restart runner ${escapeHtml(r.name)}">↻</button>`
        : ''
    }
    ${
      allowRestart && r.is_online && (rsStatus === 'draining' || rsStatus === 'pending')
        ? `<button type="button" class="btn btn-danger-ghost btn-xs" data-force-restart-runner="${escapeHtml(r.id)}" data-force-restart-update="${rs?.update ? 'true' : 'false'}" title="Cancel active runs immediately and force restart">■ Force</button>`
        : ''
    }
    <button type="button" class="btn btn-ghost btn-xs runner-details-toggle" data-toggle-runner-details="${escapeHtml(r.id)}" aria-expanded="${isExpanded ? 'true' : 'false'}">${isExpanded ? '▴' : '▾'} Details</button>
  `;

  const detailActionButtons = [
    allowSelfUpdate && r.is_online
      ? `<button type="button" class="btn btn-ghost btn-xs" data-update-restart-runner="${escapeHtml(r.id)}" ${isRestartBusy ? 'disabled' : ''} title="Pull latest Handoff code (git pull --ff-only), refresh deps if changed, and restart runner">⬆ Update &amp; Restart</button>`
      : '',
    allowRestart && r.is_online && (rsStatus === 'draining' || rsStatus === 'pending')
      ? `<button type="button" class="btn btn-danger-ghost btn-xs" data-force-restart-runner="${escapeHtml(r.id)}" data-force-restart-update="${rs?.update ? 'true' : 'false'}" title="Cancel active runs immediately and force restart">■ Force Restart</button>`
      : '',
  ].filter(Boolean);

  const detailActions = detailActionButtons.length
    ? `
      <div class="runner-details-actions">
        ${detailActionButtons.join('\n        ')}
      </div>
    `
    : '';

  return `
    <div class="runner-card ${isExpanded ? 'is-expanded' : ''}" data-runner-id="${escapeHtml(r.id)}">
      <div class="runner-summary-row">
        <div class="runner-summary-main">
          <span class="dot ${dotClass} runner-status-dot" aria-hidden="true"></span>
          <strong class="runner-summary-name">${escapeHtml(r.name)}</strong>
          <span class="runner-summary-sep">·</span>
          <span class="runner-summary-status">${escapeHtml(statusText)}</span>
          <span class="runner-summary-sep">·</span>
          <span class="runner-summary-active ${activeCount > 0 ? 'has-active' : ''}">${activeCount}/${maxConc} active</span>
          <span class="runner-summary-sep">·</span>
          <span class="runner-summary-seen muted">${escapeHtml(seenText)}</span>
          ${restartInlineBadge}
        </div>
        <div class="runner-summary-actions">${summaryActions}</div>
      </div>
      <div class="runner-details-panel" ${isExpanded ? '' : 'hidden'}>
        <div class="runner-details-grid">
          <div class="runner-detail-group">
            <span class="runner-detail-label">Host &amp; Runtime</span>
            <div class="runner-detail-chips">
              ${r.hostname ? `<span class="label-chip" title="Hostname">${escapeHtml(r.hostname)}</span>` : ''}
              <span class="label-chip">concurrency: ${maxConc}</span>
              ${r.capabilities?.transport ? `<span class="label-chip">${escapeHtml(r.capabilities.transport)}</span>` : ''}
              ${
                r.capabilities?.managedBy
                  ? `<span class="label-chip" title="${escapeHtml(r.capabilities.startedAt ? `Started ${formatRelative(r.capabilities.startedAt)}` : 'Runner supervisor')}">${escapeHtml(r.capabilities.managedBy)}</span>`
                  : ''
              }
              ${r.capabilities?.hasGh ? `<span class="label-chip">gh CLI${r.capabilities.ghAuthenticated ? ' ✓' : ''}</span>` : ''}
              ${terminalChipHtml}
              ${restartDetailChip}
            </div>
          </div>
          ${
            harnessesHtml
              ? `
            <div class="runner-detail-group">
              <span class="runner-detail-label">Installed Harnesses</span>
              <div class="runner-detail-chips">${harnessesHtml}</div>
            </div>
          `
              : ''
          }
          ${
            workspaceRootsHtml || mappedProjectsHtml
              ? `
            <div class="runner-detail-group">
              <span class="runner-detail-label">Workspace Roots &amp; Owned Repos${discoveredCount ? ` (${discoveredCount} git repo${discoveredCount === 1 ? '' : 's'} scanned)` : ''}</span>
              <div class="runner-detail-chips">
                ${workspaceRootsHtml}
                ${mappedProjectsHtml}
              </div>
            </div>
          `
              : ''
          }
        </div>
        ${detailActions}
      </div>
    </div>
  `;
}

export function renderRunnersAccordionHtml({
  id,
  title,
  count = null,
  alertBadge = '',
  isOpen = false,
  bodyHtml = '',
} = {}) {
  const countHtml = count !== null && count !== undefined ? `<span class="column-count">${escapeHtml(String(count))}</span>` : '';
  return `
    <section class="watcher-section runners-accordion ${isOpen ? 'is-open' : ''}" data-accordion-section="${escapeHtml(id)}">
      <button
        type="button"
        class="runners-accordion-trigger"
        data-toggle-runners-accordion="${escapeHtml(id)}"
        aria-expanded="${isOpen ? 'true' : 'false'}"
      >
        <span class="runners-accordion-title-group">
          <span class="runners-accordion-chevron" aria-hidden="true">${isOpen ? '▾' : '▸'}</span>
          <span class="runners-accordion-title">${escapeHtml(title)}</span>
          ${countHtml}
          ${alertBadge}
        </span>
      </button>
      <div class="runners-accordion-body" ${isOpen ? '' : 'hidden'}>
        ${bodyHtml}
      </div>
    </section>
  `;
}

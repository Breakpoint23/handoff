import { escapeHtml, sanitizeHexColor } from './minimal-views.js';

/**
 * Easy Deployment Phase 2 — Multi-Runner Ownership, Auto-Routing & Local Git Repo Discovery UI (FEAT-021).
 * Pure ESM renderers with zero DOM dependencies so they stay directly unit-testable
 * and strictly CSP-compliant (zero inline event handlers, zero inline scripts).
 */

export function formatCompactRemote(remoteUrl) {
  const raw = String(remoteUrl || '').trim();
  if (!raw) return 'local only';
  const ssh = raw.match(/^(?:ssh:\/\/)?git@([^/:]+)[:/](.+)$/i);
  if (ssh) {
    return `${ssh[1]}/${ssh[2].replace(/\.git$/i, '')}`;
  }
  return raw.replace(/^https?:\/\//i, '').replace(/\.git$/i, '');
}

export function getProjectRunnerOwnership(project, runners = []) {
  const slug = project?.slug || '';
  const preferredRunnerId = String(project?.preferred_runner_id || '').trim();
  const owners = [];

  for (const r of Array.isArray(runners) ? runners : []) {
    if (!r || !r.id) continue;
    const mappedProjects = Array.isArray(r.capabilities?.projects) ? r.capabilities.projects : [];
    const mappedPaths = r.capabilities?.projectPaths || {};
    const localPath = mappedPaths[slug] || '';
    if (!mappedProjects.includes(slug) && !localPath) continue;
    owners.push({
      runnerId: r.id,
      runnerName: r.name || r.id,
      hostname: r.hostname || '',
      isOnline: Boolean(r.is_online),
      path: localPath,
      isPreferred: Boolean(preferredRunnerId && preferredRunnerId === r.id),
    });
  }

  owners.sort((a, b) => {
    if (a.isPreferred !== b.isPreferred) return a.isPreferred ? -1 : 1;
    if (a.isOnline !== b.isOnline) return a.isOnline ? -1 : 1;
    return String(a.runnerName).localeCompare(String(b.runnerName));
  });

  const preferredRunner = preferredRunnerId
    ? (runners || []).find((r) => r.id === preferredRunnerId) || null
    : null;

  let routingMode = 'unmapped';
  let routingLabel = 'Unmapped';
  let effectiveRunnerId = '';
  let effectiveRunnerName = '';

  if (preferredRunnerId) {
    routingMode = 'pinned';
    effectiveRunnerId = preferredRunnerId;
    effectiveRunnerName = preferredRunner?.name || preferredRunnerId;
    const preferredOnline = Boolean(preferredRunner?.is_online);
    routingLabel = preferredOnline
      ? `Pinned → ${effectiveRunnerName}`
      : `Pinned → ${effectiveRunnerName} (offline)`;
  } else if (owners.length === 1) {
    routingMode = 'auto_single';
    effectiveRunnerId = owners[0].runnerId;
    effectiveRunnerName = owners[0].runnerName;
    routingLabel = owners[0].isOnline
      ? `Auto → ${effectiveRunnerName}`
      : `Auto → ${effectiveRunnerName} (offline)`;
  } else if (owners.length > 1) {
    routingMode = 'auto_multi';
    const onlineOwners = owners.filter((o) => o.isOnline);
    const primary = onlineOwners[0] || owners[0];
    effectiveRunnerId = primary.runnerId;
    effectiveRunnerName = primary.runnerName;
    routingLabel =
      onlineOwners.length > 0
        ? `Auto (${onlineOwners.length}/${owners.length} online)`
        : `Auto (${owners.length} offline)`;
  }

  return {
    slug,
    preferredRunnerId,
    owners,
    routingMode,
    routingLabel,
    effectiveRunnerId,
    effectiveRunnerName,
    hasOnlineOwner: owners.some((o) => o.isOnline),
  };
}

export function renderRunnerSessionBadgeHtml(session, runners = []) {
  if (!session) return '';
  const runnerMap = new Map((runners || []).map((r) => [r.id, r]));
  const activeRunnerId = session.runner_id || '';
  const targetRunnerId = session.target_runner_id || '';

  if (activeRunnerId) {
    const r = runnerMap.get(activeRunnerId);
    const label = r?.name || activeRunnerId;
    return `<span class="label-chip runner-route-chip" title="Executed on runner ${escapeHtml(label)}">⚡ ${escapeHtml(label)}</span>`;
  }
  if (targetRunnerId) {
    const r = runnerMap.get(targetRunnerId);
    const label = r?.name || targetRunnerId;
    return `<span class="label-chip runner-route-chip is-pinned" title="Routed to runner ${escapeHtml(label)}">→ ${escapeHtml(label)}</span>`;
  }
  return '';
}

export function renderDiscoveredReposListHtml({
  unmapped = [],
  selectedKeys = new Set(),
  importing = false,
  compact = false,
  workspaceRootsByRunner = {},
} = {}) {
  const list = Array.isArray(unmapped) ? unmapped : [];
  const selectedCount = list.filter((r) => selectedKeys.has(r.key)).length;

  if (list.length === 0) {
    const allRoots = Object.values(workspaceRootsByRunner || {})
      .flat()
      .filter(Boolean);
    const uniqueRoots = [...new Set(allRoots)];
    const rootsHint = uniqueRoots.length
      ? `Scanned roots: ${uniqueRoots.map((rt) => `<code>${escapeHtml(rt)}</code>`).join(', ')}.`
      : 'Set <code>HANDOFF_WORKSPACE_ROOTS=~/github,~/code</code> on your host runner to scan additional folders.';
    return `
      <div class="discover-empty muted small">
        No unmapped local <code>.git</code> repositories found right now. ${rootsHint}
      </div>
    `;
  }

  const rowsHtml = list
    .map((repo) => {
      const checked = selectedKeys.has(repo.key);
      const dirtyCount = Number(repo.dirtyCount || 0);
      const dirtyChip = repo.dirty
        ? `<span class="discover-pill is-dirty" title="${dirtyCount} uncommitted change(s)">● ${dirtyCount} dirty</span>`
        : `<span class="discover-pill is-clean">✓ clean</span>`;
      const remoteText = formatCompactRemote(repo.remoteUrl);
      const existingTag = repo.existingProjectSlug
        ? `<span class="discover-pill is-existing" title="Will map this runner path to existing project ${escapeHtml(repo.existingProjectSlug)}">Map → ${escapeHtml(repo.existingProjectSlug)}</span>`
        : '';

      return `
        <label class="discover-repo-row ${checked ? 'is-selected' : ''}" data-discover-row="${escapeHtml(repo.key)}">
          <input
            type="checkbox"
            class="discover-repo-checkbox"
            data-discover-select="${escapeHtml(repo.key)}"
            ${checked ? 'checked' : ''}
            ${importing ? 'disabled' : ''}
          />
          <div class="discover-repo-main">
            <div class="discover-repo-line1">
              <strong class="discover-repo-name">${escapeHtml(repo.name)}</strong>
              <span class="runner-owner-badge ${repo.runnerOnline ? 'is-online' : 'is-offline'}">
                <span class="dot ${repo.runnerOnline ? '' : 'offline'}" aria-hidden="true"></span>
                ${escapeHtml(repo.runnerName)}
              </span>
              <span class="label-chip">⎇ ${escapeHtml(repo.defaultBranch || 'main')}</span>
              ${dirtyChip}
              ${existingTag}
            </div>
            <div class="discover-repo-line2 muted small">
              <code class="discover-repo-path">${escapeHtml(repo.path)}</code>
              <span class="discover-repo-sep">·</span>
              <span class="discover-repo-remote">${escapeHtml(remoteText)}</span>
            </div>
          </div>
        </label>
      `;
    })
    .join('');

  return `
    <div class="discover-toolbar ${compact ? 'is-compact' : ''}">
      <div class="discover-toolbar-left muted small">
        <strong>${list.length}</strong> unmapped local git repo${list.length === 1 ? '' : 's'} discovered
        ${selectedCount > 0 ? ` · <strong>${selectedCount}</strong> selected` : ''}
      </div>
      <div class="discover-toolbar-actions">
        <button type="button" class="btn btn-ghost btn-xs" data-discover-select-all="true" ${importing ? 'disabled' : ''}>Select All</button>
        <button type="button" class="btn btn-ghost btn-xs" data-discover-clear="true" ${selectedCount === 0 || importing ? 'disabled' : ''}>Clear</button>
        <button
          type="button"
          class="btn btn-primary btn-xs"
          data-discover-import="true"
          ${selectedCount === 0 || importing ? 'disabled' : ''}
        >${importing ? 'Importing…' : `Import Selected (${selectedCount})`}</button>
      </div>
    </div>
    <div class="discover-repos-list">
      ${rowsHtml}
    </div>
  `;
}

export function renderMultiRunnerOwnershipListHtml({
  projects = [],
  runners = [],
  getVpsStatus = null,
  allowProvision = true,
} = {}) {
  const nonGeneral = (Array.isArray(projects) ? projects : []).filter((p) => p && p.slug !== 'general');
  if (nonGeneral.length === 0) {
    return '<div class="muted small">No projects created yet. Import discovered local repos above or click <strong>+</strong> in Projects.</div>';
  }

  const allRunners = Array.isArray(runners) ? runners : [];

  return nonGeneral
    .map((p) => {
      const ownership = getProjectRunnerOwnership(p, allRunners);
      const vps = typeof getVpsStatus === 'function' ? getVpsStatus(p) : null;
      const provState = vps?.state || (ownership.owners.length > 0 ? 'mapped' : 'unmapped');
      const canProvision = allowProvision && (provState === 'unmapped' || provState === 'failed');

      const ownerChipsHtml =
        ownership.owners.length > 0
          ? ownership.owners
              .map(
                (o) => `
                <span class="runner-owner-chip ${o.isOnline ? 'is-online' : 'is-offline'} ${o.isPreferred ? 'is-preferred' : ''}" title="${escapeHtml(`${o.runnerName}${o.hostname ? ` (${o.hostname})` : ''} · ${o.path || 'mapped'}`)}">
                  <span class="dot ${o.isOnline ? '' : 'offline'}" aria-hidden="true"></span>
                  <strong>${escapeHtml(o.runnerName)}</strong>
                  ${o.path ? `<code class="runner-owner-path">${escapeHtml(o.path)}</code>` : ''}
                </span>
              `
              )
              .join('')
          : `<span class="vps-status-chip ${escapeHtml(provState)}">${escapeHtml(vps?.label || 'Unmapped')}</span>`;

      const routeClass =
        ownership.routingMode === 'pinned'
          ? 'is-pinned'
          : ownership.routingMode === 'unmapped'
            ? 'is-unmapped'
            : 'is-auto';

      const hasPreferredInRunners = Boolean(
        ownership.preferredRunnerId && allRunners.some((r) => r.id === ownership.preferredRunnerId)
      );
      const fallbackPreferredOpt =
        ownership.preferredRunnerId && !hasPreferredInRunners
          ? `<option value="${escapeHtml(ownership.preferredRunnerId)}" selected>Pin: ${escapeHtml(ownership.preferredRunnerId)} (offline / unknown)</option>`
          : '';
      const runnerOptions = [
        `<option value="" ${!ownership.preferredRunnerId ? 'selected' : ''}>Auto (${ownership.owners.length > 1 ? 'any mapped runner' : ownership.owners.length === 1 ? escapeHtml(ownership.owners[0].runnerName) : 'any runner'})</option>`,
        ...(fallbackPreferredOpt ? [fallbackPreferredOpt] : []),
        ...allRunners.map((r) => {
          const hasRepo = ownership.owners.some((o) => o.runnerId === r.id);
          const suffix = [r.is_online ? 'online' : 'offline', hasRepo ? 'owns repo' : 'no repo'].join(', ');
          return `<option value="${escapeHtml(r.id)}" ${ownership.preferredRunnerId === r.id ? 'selected' : ''}>Pin: ${escapeHtml(r.name || r.id)} (${suffix})</option>`;
        }),
      ].join('');

      const routingControlHtml =
        allRunners.length > 0 || ownership.preferredRunnerId
          ? `
            <select
              class="select-xs runner-routing-select"
              data-project-preferred-runner="${escapeHtml(p.slug)}"
              aria-label="Dispatch runner routing for ${escapeHtml(p.name)}"
              title="Choose automatic routing or pin dispatches to a specific runner"
            >
              ${runnerOptions}
            </select>
          `
          : '';

      return `
        <div class="ownership-row" data-ownership-project="${escapeHtml(p.slug)}">
          <div class="ownership-row-main">
            <div class="ownership-row-head">
              <span class="project-dot" style="background:${sanitizeHexColor(p.color)};display:inline-block;"></span>
              <strong>${escapeHtml(p.name)}</strong>
              <span class="muted small">(${escapeHtml(p.slug)})</span>
              <span class="routing-mode-pill ${routeClass}">${escapeHtml(ownership.routingLabel)}</span>
              ${provState === 'provisioning' ? `<span class="vps-status-chip provisioning">⏳ ${escapeHtml(vps?.label || 'Provisioning…')}</span>` : ''}
              ${provState === 'failed' ? `<span class="vps-status-chip failed" title="${escapeHtml(vps?.error || '')}">⚠ Failed</span>` : ''}
            </div>
            <div class="ownership-row-runners">
              ${ownerChipsHtml}
            </div>
            ${vps?.error ? `<div class="small ownership-row-error">${escapeHtml(vps.error)}</div>` : ''}
          </div>
          <div class="ownership-row-actions">
            ${routingControlHtml}
            ${
              canProvision
                ? `<button type="button" class="btn btn-primary btn-xs" data-provision-project="${escapeHtml(p.slug)}">⚡ ${provState === 'failed' ? 'Retry' : 'Provision'}</button>`
                : ''
            }
            <button type="button" class="btn btn-ghost btn-xs" data-edit-project-row="${escapeHtml(p.slug)}">Settings</button>
          </div>
        </div>
      `;
    })
    .join('');
}

export function buildChatRunnerRoutingInfo({
  project = null,
  runners = [],
  selectedTargetRunnerId = '',
} = {}) {
  const allRunners = Array.isArray(runners) ? runners : [];
  const ownership = project && project.slug !== 'general'
    ? getProjectRunnerOwnership(project, allRunners)
    : {
        slug: 'general',
        preferredRunnerId: String(project?.preferred_runner_id || '').trim(),
        owners: allRunners.map((r) => ({
          runnerId: r.id,
          runnerName: r.name || r.id,
          hostname: r.hostname || '',
          isOnline: Boolean(r.is_online),
          path: r.capabilities?.projectPaths?.general || r.capabilities?.projectsDir || '',
          isPreferred: Boolean(project?.preferred_runner_id && project.preferred_runner_id === r.id),
        })),
        routingMode: allRunners.length === 0 ? 'unmapped' : allRunners.length === 1 ? 'auto_single' : 'auto_multi',
        routingLabel: allRunners.length === 1 ? `Auto → ${allRunners[0].name || allRunners[0].id}` : `Auto (${allRunners.filter((r) => r.is_online).length} online)`,
      };

  const chosenId = String(selectedTargetRunnerId || '').trim();
  let hintText = '';
  if (chosenId && chosenId !== 'auto') {
    const target = allRunners.find((r) => r.id === chosenId);
    const ownerEntry = ownership.owners.find((o) => o.runnerId === chosenId);
    const name = target?.name || chosenId;
    hintText = ownerEntry?.path
      ? `Routing to ${name} (${ownerEntry.path})`
      : `Routing to ${name}${target && !target.is_online ? ' (currently offline)' : ''}`;
  } else if (ownership.routingMode === 'pinned' && chosenId !== 'auto') {
    const ownerEntry = ownership.owners.find((o) => o.runnerId === ownership.preferredRunnerId);
    hintText = `Project pinned → ${ownership.effectiveRunnerName}${ownerEntry?.path ? ` (${ownerEntry.path})` : ''}`;
  } else if (ownership.owners.length === 1) {
    const o = ownership.owners[0];
    hintText = `Auto-routed → ${o.runnerName}${o.path ? ` (${o.path})` : ''}${o.isOnline ? '' : ' · offline'}`;
  } else if (ownership.owners.length > 1) {
    hintText = `Auto-routed across ${ownership.owners.length} runners (${ownership.owners.map((o) => o.runnerName).join(', ')})`;
  } else if (allRunners.length === 0) {
    hintText = 'No host runners connected yet — pair a runner to execute dispatches.';
  } else {
    hintText = 'Project not mapped on any online runner yet.';
  }

  return {
    ownership,
    showSelector: allRunners.length > 1,
    hintText,
  };
}

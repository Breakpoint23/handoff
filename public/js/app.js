import { api, initApiMode, getApiMode, getServerHealth } from './api.js';
import { escapeHtml, renderMarkdown } from './markdown-preview.js';

const STATUS_COLUMNS = [
  { key: 'backlog', label: 'Backlog' },
  { key: 'todo', label: 'Todo' },
  { key: 'in_progress', label: 'In Progress' },
  { key: 'done', label: 'Done' },
];

const state = {
  view: 'board', // board | list | proposals | watcher
  project: 'all',
  type: 'all',
  priority: 'all',
  q: '',
  config: {},
  git: {},
  projects: [],
  items: [],
  proposals: [],
  proposalsCount: 0,
  watcher: null,
  activeLogId: null,
  activeItemId: null,
  dispatchAction: 'plan',
  previewMode: false,
  dragItemId: null,
};

const DISPATCH_PLACEHOLDERS = {
  plan: 'Optional guidance — agent will research and propose an implementation plan first without editing code...',
  work: 'Approved to implement (single agent)! Optional notes (e.g. follow the plan and run tests)...',
  orchestrate: 'Multi-agent pipeline: Explore (flash) → Implement → Independent Code Review (flash). Best for larger features...',
  merge: 'Optional merge note (e.g. merge branch into main, push, and mark done)...',
  message: 'Reply to an agent question or send follow-up instructions (resumes same chat session)...',
};

function dispatchActionLabel(action) {
  if (action === 'plan') return 'Plan First';
  if (action === 'orchestrate') return 'Orchestrate';
  if (action === 'merge') return 'Approve & Merge';
  if (action === 'message') return 'Message';
  return 'Start Work';
}

const $ = (id) => document.getElementById(id);

function showToast(message, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  $('toastContainer').appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

function getProjectMap() {
  const map = new Map();
  for (const p of state.projects) map.set(p.slug, p);
  return map;
}

function getFilteredItems() {
  return state.items.filter((item) => {
    if (state.project !== 'all' && item.project !== state.project) return false;
    if (state.type !== 'all' && item.type !== state.type) return false;
    if (state.priority !== 'all' && item.priority !== state.priority) return false;
    if (state.q) {
      const q = state.q.toLowerCase();
      const hay = `${item.id} ${item.title} ${item.body} ${(item.labels || []).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function formatRelative(iso) {
  if (!iso) return '';
  const diffSec = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

function renderSidebar() {
  const projectList = $('projectList');
  const openCount = (slug) =>
    state.items.filter(
      (i) => (slug === 'all' || i.project === slug) && i.status !== 'done' && i.status !== 'wont_fix'
    ).length;

  const allHtml = `
    <button class="project-item ${state.project === 'all' ? 'active' : ''}" data-project="all">
      <span class="project-dot" style="background: var(--accent)"></span>
      <span class="project-name">All Projects</span>
      <span class="project-count">${openCount('all')}</span>
    </button>
  `;

  const projectsHtml = state.projects
    .map(
      (p) => `
      <div class="project-item ${state.project === p.slug ? 'active' : ''}" data-project="${escapeHtml(p.slug)}" role="button" tabindex="0">
        <span class="project-dot" style="background: ${escapeHtml(p.color || '#6366f1')}"></span>
        <span class="project-name" title="${escapeHtml(p.description || p.name)}">${escapeHtml(p.name)}</span>
        <span class="project-count">${openCount(p.slug)}</span>
        <button class="project-edit-btn" data-edit-project="${escapeHtml(p.slug)}" title="Edit project">✎</button>
      </div>
    `
    )
    .join('');

  projectList.innerHTML = allHtml + projectsHtml;

  // Proposals badge & Watcher nav visibility (server mode only)
  const badge = $('proposalsBadge');
  if (state.proposalsCount > 0) {
    badge.textContent = String(state.proposalsCount);
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }

  const isServerMode = getApiMode() === 'local';
  $('navWatcher').classList.toggle('hidden', !isServerMode);
  const activeRunsCount = state.watcher?.active?.length || 0;
  const watcherBadge = $('watcherActiveBadge');
  if (isServerMode && activeRunsCount > 0) {
    watcherBadge.textContent = String(activeRunsCount);
    watcherBadge.classList.remove('hidden');
  } else {
    watcherBadge.classList.add('hidden');
  }

  // Nav active state
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === state.view);
  });

  // Git status pill
  const dot = $('gitStatusDot');
  const txt = $('gitStatusText');
  const repoSub = $('repoIndicator');
  const ghRepo = state.config.githubRepo || state.git.githubRepoDetected;
  repoSub.textContent = ghRepo || state.config.dataDir || 'Local Git Repo';
  repoSub.title = state.config.dataDir || '';

  dot.className = 'dot';
  if (getApiMode() === 'github') {
    const privacyTag = state.git.isPrivate === false ? 'public' : 'private';
    txt.textContent = `${state.git.branch || 'main'} · cloud (${privacyTag})`;
    $('btnSync').textContent = '↻ Refresh';
    $('btnSync').title = 'Refresh latest data from GitHub';
  } else if (!state.git.remoteUrl) {
    dot.classList.add('offline');
    txt.textContent = `${state.git.branch || 'main'} · local only`;
  } else if (state.git.ahead || state.git.behind) {
    dot.classList.add('warn');
    txt.textContent = `${state.git.branch || 'main'} ↑${state.git.ahead} ↓${state.git.behind}`;
  } else {
    txt.textContent = `${state.git.branch || 'main'} · synced`;
  }
}

function renderTopbar() {
  const projMap = getProjectMap();
  const titleEl = $('pageTitle');
  const countEl = $('itemCountPill');
  const searchWrap = $('searchWrap');
  const filterType = $('filterType');
  const filterPriority = $('filterPriority');

  if (state.view === 'proposals') {
    titleEl.textContent = 'Agent Proposals & Approvals';
    countEl.textContent = `${state.proposalsCount} pending`;
    searchWrap.classList.add('hidden');
    filterType.classList.add('hidden');
    filterPriority.classList.add('hidden');
  } else if (state.view === 'watcher') {
    titleEl.textContent = 'Watcher, Runs & Token Usage';
    const running = state.watcher?.daemon?.running;
    countEl.textContent = running ? `Daemon PID ${state.watcher.daemon.pid}` : 'Daemon stopped';
    searchWrap.classList.add('hidden');
    filterType.classList.add('hidden');
    filterPriority.classList.add('hidden');
  } else {
    const activeProj = state.project === 'all' ? null : projMap.get(state.project);
    titleEl.textContent = activeProj ? activeProj.name : 'All Projects';
    const items = getFilteredItems();
    countEl.textContent = `${items.length} ${items.length === 1 ? 'item' : 'items'}`;
    searchWrap.classList.remove('hidden');
    filterType.classList.remove('hidden');
    filterPriority.classList.remove('hidden');
  }
}

function renderBoardView() {
  const items = getFilteredItems();
  const projMap = getProjectMap();

  const columnsHtml = STATUS_COLUMNS.map((col) => {
    const colItems = items.filter((i) => i.status === col.key);
    const cardsHtml = colItems
      .map((item) => {
        const proj = projMap.get(item.project);
        const labelsHtml = (item.labels || [])
          .slice(0, 3)
          .map((l) => `<span class="label-chip">${escapeHtml(l)}</span>`)
          .join('');
        const dispatchHtml = item.dispatch_id
          ? `<span class="dispatch-pill" title="${escapeHtml(item.dispatch_message || dispatchActionLabel(item.dispatch_action))}">⚡ ${escapeHtml(item.dispatch_action || 'work')}</span>`
          : '';
        const branchHtml = item.code_branch
          ? `<span class="branch-chip" title="Branch: ${escapeHtml(item.code_branch)}">⎇ ${escapeHtml(item.code_branch)}</span>`
          : '';
        return `
          <article class="card" draggable="true" data-item-id="${escapeHtml(item.id)}">
            <div class="card-top">
              <span class="item-id-chip">${escapeHtml(item.id)}</span>
              <span class="type-pill type-${escapeHtml(item.type)}">${escapeHtml(item.type)}</span>
            </div>
            <div class="card-title">${escapeHtml(item.title)}</div>
            <div class="card-meta">
              <span class="priority-pill priority-${escapeHtml(item.priority)}">${escapeHtml(item.priority)}</span>
              ${dispatchHtml}
              ${
                state.project === 'all'
                  ? `<span class="project-tag"><span class="project-dot" style="background:${escapeHtml(proj?.color || '#6366f1')}"></span>${escapeHtml(proj?.name || item.project)}</span>`
                  : ''
              }
              ${branchHtml}
              ${labelsHtml}
            </div>
          </article>
        `;
      })
      .join('');

    return `
      <div class="column" data-status="${col.key}">
        <div class="column-header">
          <div class="column-title">${col.label}</div>
          <span class="column-count">${colItems.length}</span>
        </div>
        ${cardsHtml || '<div class="muted small" style="padding:10px 4px;opacity:0.6;">Drop items here</div>'}
      </div>
    `;
  }).join('');

  $('mainContent').innerHTML = `<div class="board">${columnsHtml}</div>`;
  bindBoardInteractions();
}

function renderListView() {
  const items = getFilteredItems();
  const projMap = getProjectMap();

  if (items.length === 0) {
    $('mainContent').innerHTML = `
      <div class="empty-state">
        <h3>No matching items yet</h3>
        <p>Press <strong>N</strong> or click <strong>+ New Item</strong> to log a bug or feature request.</p>
      </div>
    `;
    return;
  }

  const rowsHtml = items
    .map((item) => {
      const proj = projMap.get(item.project);
      return `
        <tr class="list-row" data-item-id="${escapeHtml(item.id)}">
          <td><span class="item-id-chip">${escapeHtml(item.id)}</span></td>
          <td><span class="type-pill type-${escapeHtml(item.type)}">${escapeHtml(item.type)}</span></td>
          <td>
            <strong>${escapeHtml(item.title)}</strong>
            ${
              item.dispatch_id
                ? ` <span class="dispatch-pill">⚡ ${escapeHtml(item.dispatch_action || 'work')}</span>`
                : ''
            }
          </td>
          <td>
            <span class="project-tag">
              <span class="project-dot" style="background:${escapeHtml(proj?.color || '#6366f1')}"></span>
              ${escapeHtml(proj?.name || item.project)}
            </span>
          </td>
          <td><span class="label-chip">${escapeHtml(item.status.replace('_', ' '))}</span></td>
          <td><span class="priority-pill priority-${escapeHtml(item.priority)}">${escapeHtml(item.priority)}</span></td>
          <td class="muted small">${escapeHtml(formatRelative(item.updated_at))}</td>
        </tr>
      `;
    })
    .join('');

  $('mainContent').innerHTML = `
    <table class="list-table">
      <thead>
        <tr>
          <th>ID</th>
          <th>Type</th>
          <th>Title</th>
          <th>Project</th>
          <th>Status</th>
          <th>Priority</th>
          <th>Updated</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  `;

  document.querySelectorAll('.list-row').forEach((row) => {
    row.addEventListener('click', () => openDrawer(row.dataset.itemId));
  });
}

function renderChangeValue(field, val, beforeVal = null) {
  if (val === null || val === undefined || val === '') return '<em>empty</em>';
  if (Array.isArray(val)) return escapeHtml(val.join(', ') || 'none');
  if (field === 'body') {
    const nextText = String(val);
    const prevText = typeof beforeVal === 'string' ? beforeVal.trim() : '';
    if (prevText && nextText.startsWith(prevText) && nextText.length > prevText.length) {
      const addedPart = nextText.slice(prevText.length).trim();
      if (addedPart) {
        return `
          <div class="diff-body-box md-preview">${renderMarkdown(addedPart)}</div>
          <details class="raw-diff-details" style="margin-top:6px;">
            <summary>Show previous description</summary>
            <div class="diff-body-box md-preview" style="margin-top:6px;opacity:0.85;">${renderMarkdown(prevText)}</div>
          </details>
        `;
      }
    }
    return `<div class="diff-body-box md-preview">${renderMarkdown(nextText)}</div>`;
  }
  return escapeHtml(String(val));
}

function renderProposalsView() {
  const headerBar = `
    <div class="proposals-header-bar">
      <div class="muted small">
        Review pending <strong>GitHub Pull Requests</strong> and local <code>proposal/*</code> branches submitted by AI agents.
      </div>
      <div style="display:flex;gap:8px;">
        <button class="btn btn-ghost btn-sm" id="btnSimulateFromProposals">✦ Simulate Agent Proposal</button>
        <button class="btn btn-ghost btn-sm" id="btnRefreshProposals">↻ Refresh</button>
      </div>
    </div>
  `;

  if (state.proposals.length === 0) {
    $('mainContent').innerHTML = `
      ${headerBar}
      <div class="empty-state">
        <h3>Inbox Zero — No Pending Proposals</h3>
        <p>When an AI agent proposes a new bug/feature or status update via a GitHub PR or <code>proposal/*</code> branch, it will show up here for one-click approval.</p>
      </div>
    `;
    bindProposalToolbar();
    return;
  }

  const cardsHtml = state.proposals
    .map((p, idx) => {
      if (p.source === 'error') {
        return `
          <div class="proposal-card" style="border-color: var(--danger);">
            <div class="proposal-title">⚠ ${escapeHtml(p.title)}</div>
            <div class="muted small">${escapeHtml(p.description)}</div>
          </div>
        `;
      }

      const sourceBadge =
        p.source === 'github_pr'
          ? `<a class="source-pill" href="${escapeHtml(p.htmlUrl)}" target="_blank" rel="noopener">GitHub PR #${p.prNumber} ↗</a>`
          : `<span class="source-pill">Branch: ${escapeHtml(p.branchName)}</span>`;

      const diffsHtml = (p.itemDiffs || [])
        .map((d) => {
          const rows = (d.changes || [])
            .map(
              (c) => `
              <div class="diff-row ${c.field === 'body' ? 'diff-row-body' : ''}">
                <span class="diff-field">${escapeHtml(c.field)}</span>
                <div>
                  ${c.before !== null && c.field !== 'body' ? `<span class="diff-before">${renderChangeValue(c.field, c.before)}</span>→ ` : ''}
                  <span class="${c.field === 'body' ? 'diff-after-body' : 'diff-after'}">${renderChangeValue(c.field, c.after, c.before)}</span>
                </div>
              </div>
            `
            )
            .join('');

          return `
            <div class="diff-card">
              <div class="diff-card-header">
                <span class="action-pill action-${escapeHtml(d.action)}">${escapeHtml(d.action)}</span>
                <span class="item-id-chip">${escapeHtml(d.item?.id || d.filePath)}</span>
                <strong>${escapeHtml(d.item?.title || '')}</strong>
                <span class="muted small">(${escapeHtml(d.filePath)})</span>
              </div>
              <div class="diff-rows">${rows || '<div class="muted small">Metadata change</div>'}</div>
            </div>
          `;
        })
        .join('');

      return `
        <article class="proposal-card" data-proposal-idx="${idx}">
          <div class="proposal-top">
            <div>
              <h3 class="proposal-title">${escapeHtml(p.title)}</h3>
              <div class="proposal-meta">
                ${sourceBadge}
                <span>by <strong>${escapeHtml(p.author || 'agent')}</strong></span>
                <span>· ${escapeHtml(formatRelative(p.updatedAt))}</span>
              </div>
            </div>
            <div class="proposal-actions">
              <button class="btn btn-danger-ghost btn-sm" data-reject-idx="${idx}">✕ Reject</button>
              <button class="btn btn-success btn-sm" data-approve-idx="${idx}">✓ Approve &amp; Merge</button>
            </div>
          </div>
          ${p.description ? `<div class="proposal-desc md-preview">${renderMarkdown(p.description)}</div>` : ''}
          ${diffsHtml || '<div class="muted small">Non-item repository changes (see raw diff below).</div>'}
          ${
            p.rawDiff
              ? `<details class="raw-diff-details"><summary>View raw git diff</summary><pre class="code-block">${escapeHtml(p.rawDiff)}</pre></details>`
              : ''
          }
        </article>
      `;
    })
    .join('');

  $('mainContent').innerHTML = `${headerBar}<div class="proposals-list">${cardsHtml}</div>`;
  bindProposalToolbar();

  document.querySelectorAll('[data-approve-idx]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const proposal = state.proposals[Number(btn.dataset.approveIdx)];
      btn.disabled = true;
      btn.textContent = 'Merging…';
      try {
        await api.approveProposal(proposal);
        showToast(`Approved and merged "${proposal.title}"`, 'success');
        await refreshAll(true);
      } catch (err) {
        showToast(err.message, 'error');
        btn.disabled = false;
        btn.textContent = '✓ Approve & Merge';
      }
    });
  });

  document.querySelectorAll('[data-reject-idx]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const proposal = state.proposals[Number(btn.dataset.rejectIdx)];
      const comment =
        proposal.source === 'github_pr'
          ? window.prompt('Optional feedback comment for the agent before closing PR:', '')
          : '';
      if (comment === null) return;
      btn.disabled = true;
      try {
        await api.rejectProposal({ ...proposal, comment });
        showToast(`Rejected "${proposal.title}"`, 'info');
        await refreshAll(true);
      } catch (err) {
        showToast(err.message, 'error');
        btn.disabled = false;
      }
    });
  });
}

function bindProposalToolbar() {
  const refreshBtn = $('btnRefreshProposals');
  if (refreshBtn) {
    refreshBtn.addEventListener('click', () => loadProposals());
  }
  const simBtn = $('btnSimulateFromProposals');
  if (simBtn) {
    simBtn.addEventListener('click', simulateAgentProposal);
  }
}

function bindBoardInteractions() {
  document.querySelectorAll('.card').forEach((card) => {
    card.addEventListener('click', () => openDrawer(card.dataset.itemId));
    card.addEventListener('dragstart', () => {
      state.dragItemId = card.dataset.itemId;
      card.classList.add('dragging');
    });
    card.addEventListener('dragend', () => {
      card.classList.remove('dragging');
      state.dragItemId = null;
    });
  });

  document.querySelectorAll('.column').forEach((col) => {
    col.addEventListener('dragover', (e) => {
      e.preventDefault();
      col.classList.add('drag-over');
    });
    col.addEventListener('dragleave', () => col.classList.remove('drag-over'));
    col.addEventListener('drop', async (e) => {
      e.preventDefault();
      col.classList.remove('drag-over');
      const id = state.dragItemId;
      const nextStatus = col.dataset.status;
      if (!id || !nextStatus) return;
      const item = state.items.find((i) => i.id === id);
      if (!item || item.status === nextStatus) return;

      item.status = nextStatus;
      render();
      try {
        await api.updateItem(id, { status: nextStatus });
        showToast(`Moved ${id} to ${nextStatus.replace('_', ' ')}`, 'success');
      } catch (err) {
        showToast(err.message, 'error');
        await refreshAll();
      }
    });
  });
}

function formatCompactTokens(num) {
  const n = Number(num || 0);
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(n));
}

function formatMsShort(ms) {
  const sec = Math.max(0, Math.round(Number(ms || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

function renderWatcherView() {
  const w = state.watcher;
  const headerBar = `
    <div class="proposals-header-bar">
      <div class="muted small">
        Live status of <code>handoff watch</code> on this server, recent agent runs, and AI Pro token telemetry.
      </div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button class="btn btn-ghost btn-sm" id="btnViewWatcherDaemonLog">📄 Daemon Log</button>
        <button class="btn btn-ghost btn-sm" id="btnRefreshWatcher">↻ Refresh</button>
      </div>
    </div>
  `;

  if (!w) {
    $('mainContent').innerHTML = `${headerBar}<div class="empty-state"><h3>Loading watcher status…</h3></div>`;
    return;
  }

  const daemonLabel = w.daemon?.running ? `Running (PID ${w.daemon.pid})` : 'Stopped';
  const daemonTone = w.daemon?.running ? 'var(--ok, #10b981)' : 'var(--danger)';

  const activeHtml =
    (w.active || []).length === 0
      ? '<div class="muted small">No active agent runs right now.</div>'
      : w.active
          .map(
            (a) => `
          <div class="watcher-run-row">
            <div>
              <strong>${escapeHtml(a.itemId)}</strong>
              <span class="label-chip">${escapeHtml(a.project)}</span>
              <span class="dispatch-pill">⚡ ${escapeHtml(a.action)}</span>
              <span class="muted small">elapsed ${escapeHtml(formatMsShort(a.elapsedMs))}</span>
            </div>
            <button class="btn btn-ghost btn-xs" data-view-log="${escapeHtml(a.dispatchId)}">View Log</button>
          </div>`
          )
          .join('');

  const pendingHtml =
    (w.pending || []).length === 0
      ? '<div class="muted small">Queue is empty.</div>'
      : w.pending
          .map(
            (p) => `
          <div class="watcher-run-row">
            <div>
              <strong>${escapeHtml(p.itemId)}</strong>
              <span class="label-chip">${escapeHtml(p.project)}</span>
              <span class="dispatch-pill">⚡ ${escapeHtml(p.action)}</span>
              <span class="muted small">${escapeHtml(p.message || '')}</span>
            </div>
            <span class="muted small">${escapeHtml(formatRelative(p.requestedAt))}</span>
          </div>`
          )
          .join('');

  const recentHtml =
    (w.recent || []).length === 0
      ? '<div class="muted small">No completed runs recorded yet.</div>'
      : w.recent
          .map((r) => {
            const tok = r.usage?.total_tokens ? `${formatCompactTokens(r.usage.total_tokens)} tok` : '—';
            return `
            <div class="watcher-run-row">
              <div>
                <strong>${escapeHtml(r.itemId)}</strong>
                <span class="label-chip">${escapeHtml(r.project)}</span>
                <span class="label-chip">${escapeHtml(r.action)}</span>
                <span class="action-pill ${r.status === 'completed' ? 'action-create' : 'action-delete'}">${escapeHtml(r.status)}</span>
                <span class="muted small">${escapeHtml(formatMsShort(r.durationMs))} · ${escapeHtml(tok)} · ${escapeHtml(formatRelative(r.finishedAt))}</span>
              </div>
              <button class="btn btn-ghost btn-xs" data-view-log="${escapeHtml(r.dispatchId)}">View Log</button>
            </div>`;
          })
          .join('');

  $('mainContent').innerHTML = `
    ${headerBar}
    <div class="watcher-stats-grid">
      <div class="watcher-stat-card">
        <div class="muted small">Watcher Daemon</div>
        <div class="watcher-stat-val" style="color:${daemonTone};">${escapeHtml(daemonLabel)}</div>
        <div class="muted small">Max concurrency: ${escapeHtml(String(w.maxConcurrency || 2))}</div>
      </div>
      <div class="watcher-stat-card">
        <div class="muted small">Active / Queued</div>
        <div class="watcher-stat-val">${(w.active || []).length} / ${(w.pending || []).length}</div>
        <div class="muted small">Per-repo parallel queue</div>
      </div>
      <div class="watcher-stat-card">
        <div class="muted small">Today's Token Burn</div>
        <div class="watcher-stat-val">${escapeHtml(formatCompactTokens(w.totals?.todayTokens || 0))}</div>
        <div class="muted small">${escapeHtml(String(w.totals?.todayRuns || 0))} run(s) today</div>
      </div>
      <div class="watcher-stat-card">
        <div class="muted small">All-Time Tokens</div>
        <div class="watcher-stat-val">${escapeHtml(formatCompactTokens(w.totals?.totalTokens || 0))}</div>
        <div class="muted small">${escapeHtml(formatCompactTokens(w.totals?.cacheReadTokens || 0))} cached · ${escapeHtml(String(w.totals?.runs || 0))} runs</div>
      </div>
    </div>
    <div class="watcher-section">
      <h3>Active Runs</h3>
      ${activeHtml}
    </div>
    <div class="watcher-section">
      <h3>Pending Queue</h3>
      ${pendingHtml}
    </div>
    <div class="watcher-section">
      <h3>Recent Runs</h3>
      ${recentHtml}
    </div>
  `;

  $('btnRefreshWatcher').addEventListener('click', loadWatcher);
  $('btnViewWatcherDaemonLog').addEventListener('click', () => openLogViewer('watcher'));
  document.querySelectorAll('[data-view-log]').forEach((btn) => {
    btn.addEventListener('click', () => openLogViewer(btn.dataset.viewLog));
  });
}

async function loadWatcher() {
  try {
    const { watcher } = await api.getWatcherStatus();
    state.watcher = watcher;
    render();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function openLogViewer(logId) {
  state.activeLogId = logId;
  $('logViewerTitle').textContent = logId === 'watcher' ? 'Watcher Daemon Log' : `Run Log: ${logId}`;
  $('logViewerMeta').textContent = 'Loading…';
  $('logViewerContent').textContent = 'Loading…';
  openModal('logViewerModal');
  try {
    const { log } = await api.getWatcherLog(logId);
    $('logViewerMeta').textContent = `${log.id}.log · ${formatCompactTokens(log.size)} bytes${log.truncated ? ' (showing tail)' : ''} · updated ${formatRelative(log.updatedAt)}`;
    $('logViewerContent').textContent = log.content || '(empty log)';
  } catch (err) {
    $('logViewerMeta').textContent = '';
    $('logViewerContent').textContent = `Error: ${err.message}`;
  }
}

function render() {
  renderSidebar();
  renderTopbar();
  if (state.view === 'board') renderBoardView();
  else if (state.view === 'list') renderListView();
  else if (state.view === 'watcher') renderWatcherView();
  else renderProposalsView();
}

function populateProjectSelect(selectEl, selectedSlug) {
  selectEl.innerHTML = state.projects
    .map(
      (p) =>
        `<option value="${escapeHtml(p.slug)}" ${p.slug === selectedSlug ? 'selected' : ''}>${escapeHtml(p.name)}</option>`
    )
    .join('');
}

function setDispatchActionUI(action) {
  state.dispatchAction = action || 'plan';
  document.querySelectorAll('#dispatchActionGroup .dispatch-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.dispatchAction === state.dispatchAction);
  });
  $('drawerDispatchMessage').placeholder =
    DISPATCH_PLACEHOLDERS[state.dispatchAction] || DISPATCH_PLACEHOLDERS.plan;
}

function updateChatIdCopyBtn(val) {
  const btn = $('btnCopyChatId');
  btn.classList.toggle('hidden', !String(val || '').trim());
}

function updateCodePrLink(val) {
  const link = $('drawerCodePrLink');
  const trimmed = String(val || '').trim();
  if (/^https?:\/\//i.test(trimmed)) {
    link.href = trimmed;
    link.classList.remove('hidden');
  } else {
    link.href = '#';
    link.classList.add('hidden');
  }
}

function renderDrawerDispatchState(item) {
  const badge = $('drawerDispatchBadge');
  const activeBox = $('drawerActiveDispatch');
  const activeText = $('drawerActiveDispatchText');

  if (item.dispatch_id) {
    const label = dispatchActionLabel(item.dispatch_action);
    const ago = item.dispatch_requested_at ? ` · ${formatRelative(item.dispatch_requested_at)}` : '';
    badge.textContent = `Queued: ${label}`;
    badge.classList.remove('hidden');
    activeBox.classList.remove('hidden');
    activeText.innerHTML = `<strong>${escapeHtml(label)}</strong>${escapeHtml(ago)}<br /><span class="muted">${escapeHtml(
      item.dispatch_message || 'Waiting for local handoff watcher…'
    )}</span>`;
  } else {
    badge.classList.add('hidden');
    activeBox.classList.add('hidden');
    activeText.textContent = '';
  }
}

/* Drawer */
function openDrawer(itemId) {
  const item = state.items.find((i) => i.id === itemId);
  if (!item) return;
  state.activeItemId = item.id;
  state.previewMode = false;

  $('drawerItemId').textContent = item.id;
  $('drawerAuthorMeta').textContent = `by ${item.author || 'user'} · updated ${formatRelative(item.updated_at)}`;
  $('drawerTitle').value = item.title;
  populateProjectSelect($('drawerProject'), item.project);
  $('drawerType').value = item.type;
  $('drawerStatus').value = item.status;
  $('drawerPriority').value = item.priority;
  $('drawerLabels').value = (item.labels || []).join(', ');
  $('drawerCodeBranch').value = item.code_branch || '';
  $('drawerCodePr').value = item.code_pr || '';
  updateCodePrLink(item.code_pr || '');
  $('drawerChatId').value = item.chat_id || '';
  updateChatIdCopyBtn(item.chat_id || '');
  $('drawerDispatchMessage').value = '';
  setDispatchActionUI(item.code_branch && item.status === 'done' ? 'merge' : 'plan');
  renderDrawerDispatchState(item);
  const hasBody = Boolean((item.body || '').trim());
  state.previewMode = hasBody;
  $('drawerBody').value = item.body || '';
  $('drawerBody').classList.toggle('hidden', state.previewMode);
  $('drawerBodyPreview').classList.toggle('hidden', !state.previewMode);
  $('btnTogglePreview').textContent = state.previewMode ? 'Edit' : 'Preview';
  if (state.previewMode) {
    $('drawerBodyPreview').innerHTML = renderMarkdown(item.body || '');
  }
  $('drawerFilePath').textContent = item.filePath || '';

  $('drawerBackdrop').classList.remove('hidden');
  $('itemDrawer').classList.remove('hidden');
  $('itemDrawer').setAttribute('aria-hidden', 'false');
}

function closeDrawer() {
  state.activeItemId = null;
  $('drawerBackdrop').classList.add('hidden');
  $('itemDrawer').classList.add('hidden');
  $('itemDrawer').setAttribute('aria-hidden', 'true');
}

/* Modals */
function openModal(id) {
  $(id).classList.remove('hidden');
}

function closeModal(id) {
  $(id).classList.add('hidden');
}

function closeAllModals() {
  ['itemModal', 'projectModal', 'settingsModal', 'agentModal', 'logViewerModal'].forEach(closeModal);
  closeDrawer();
}

function openCreateItemModal() {
  $('createItemForm').reset();
  $('createType').value = 'bug';
  document.querySelectorAll('#createTypeSegment .seg-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.type === 'bug');
  });
  const defaultProj = state.project === 'all' ? state.projects[0]?.slug || 'general' : state.project;
  populateProjectSelect($('createProject'), defaultProj);
  openModal('itemModal');
  setTimeout(() => $('createTitle').focus(), 20);
}

function openProjectModal(slug = null) {
  const proj = slug ? state.projects.find((p) => p.slug === slug) : null;
  $('projectModalTitle').textContent = proj ? `Edit ${proj.name}` : 'New Project';
  $('projectEditSlug').value = proj ? proj.slug : '';
  $('projectName').value = proj ? proj.name : '';
  $('projectDesc').value = proj ? proj.description || '' : '';
  $('projectRepo').value = proj ? proj.repo || '' : '';
  $('projectColor').value = proj ? proj.color || '#6366f1' : '#6366f1';
  $('btnDeleteProject').classList.toggle('hidden', !proj || proj.slug === 'general');
  openModal('projectModal');
  setTimeout(() => $('projectName').focus(), 20);
}

function openSettingsModal() {
  const isCloud = getApiMode() === 'github';
  $('cfgDataDirField').classList.toggle('hidden', isCloud);
  $('cfgDataDir').required = !isCloud;
  $('cfgAutoCommitRow').classList.toggle('hidden', isCloud);
  $('btnDisconnectGithub').classList.toggle('hidden', !isCloud);
  $('btnLogoutServer').classList.toggle('hidden', isCloud || !state.config.authEnabled);
  $('settingsInfoBanner').innerHTML = isCloud
    ? 'Running in <strong>Cloud Direct Mode</strong> — your browser commits directly to your private GitHub repository using your locally stored PAT.'
    : 'Point <strong>Data Repo Path</strong> to a local clone of your <strong>private GitHub repo</strong> to keep all logged bugs &amp; features private and synced.';

  $('cfgDataDir').value = state.config.dataDir || '';
  $('cfgGithubRepo').value = state.config.githubRepo || state.git.githubRepoDetected || '';
  $('cfgDefaultBranch').value = state.config.defaultBranch || 'main';
  $('cfgGithubToken').value = '';
  $('cfgTokenStatus').textContent = state.config.hasGithubToken
    ? `(saved: ${state.config.githubTokenPreview})`
    : '(not configured)';
  $('cfgAutoCommit').checked = state.config.autoCommit !== false;
  $('cfgAutoPush').checked = Boolean(state.config.autoPush);
  $('githubTestResult').textContent = '';
  openModal('settingsModal');
}

function showLoginScreen(username = 'admin') {
  $('loginScreen').classList.remove('hidden');
  $('unlockScreen').classList.add('hidden');
  $('appShell').classList.add('hidden');
  $('loginUsername').value = username || 'admin';
  $('loginPassword').value = '';
  $('loginError').textContent = '';
  setTimeout(() => $('loginPassword').focus(), 20);
}

function hideLoginScreen() {
  $('loginScreen').classList.add('hidden');
  $('appShell').classList.remove('hidden');
}

function showUnlockScreen() {
  $('unlockScreen').classList.remove('hidden');
  $('appShell').classList.add('hidden');
  $('unlockError').textContent = '';
  setTimeout(() => $('unlockRepo').focus(), 20);
}

function hideUnlockScreen() {
  $('unlockScreen').classList.add('hidden');
  $('appShell').classList.remove('hidden');
}

function closeMobileSidebar() {
  $('sidebar').classList.remove('open');
  $('sidebarBackdrop').classList.add('hidden');
}

async function openAgentModal() {
  openModal('agentModal');
  $('agentPromptText').textContent = 'Loading instructions...';
  try {
    const { prompt } = await api.getAgentPrompt();
    $('agentPromptText').textContent = prompt;
  } catch (err) {
    $('agentPromptText').textContent = `Error: ${err.message}`;
  }
}

async function simulateAgentProposal() {
  try {
    const targetProject = state.project === 'all' ? state.projects[0]?.slug || 'general' : state.project;
    if (state.items.length > 0 && Math.random() > 0.5) {
      const candidate = state.items.find((i) => i.status !== 'done') || state.items[0];
      await api.createProposal({
        mode: 'update',
        itemId: candidate.id,
        status: candidate.status === 'in_progress' ? 'done' : 'in_progress',
        appendNote: 'Agent analyzed codebase and proposed this status update for your review.',
        author: 'agent:demo',
      });
    } else {
      await api.createProposal({
        mode: 'create',
        project: targetProject,
        type: 'bug',
        title: 'Handle edge case on empty payload',
        priority: 'high',
        status: 'todo',
        labels: ['agent-detected', 'reliability'],
        body: 'Detected while scanning the repository.\n\n- Add guard clause for empty payload\n- Add regression unit test',
        author: 'agent:demo',
      });
    }
    showToast('Simulated AI agent proposal created!', 'success');
    state.view = 'proposals';
    await refreshAll(true);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function loadProposals() {
  try {
    const { proposals } = await api.listProposals();
    state.proposals = proposals;
    state.proposalsCount = proposals.filter((p) => p.source !== 'error').length;
    render();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function refreshAll(includeProposals = false) {
  if (getApiMode() === 'github' && !api.isConnected()) {
    showUnlockScreen();
    return;
  }
  if (getApiMode() === 'local') {
    const h = getServerHealth();
    if (h.authEnabled && !h.authenticated) {
      showLoginScreen(h.username);
      return;
    }
  }
  try {
    const data = await api.bootstrap();
    hideUnlockScreen();
    hideLoginScreen();
    state.config = data.config;
    state.git = data.git;
    state.projects = data.projects;
    state.items = data.items;
    state.proposalsCount = data.proposalsCount;
    if (includeProposals || state.view === 'proposals') {
      const { proposals } = await api.listProposals();
      state.proposals = proposals;
      state.proposalsCount = proposals.filter((p) => p.source !== 'error').length;
    }
    if (getApiMode() === 'local') {
      api
        .getWatcherStatus()
        .then(({ watcher }) => {
          state.watcher = watcher;
          if (state.view === 'watcher') render();
          else renderSidebar();
        })
        .catch(() => {});
    }
    render();
  } catch (err) {
    if (err.code === 'AUTH_REQUIRED' || (getApiMode() === 'local' && err.status === 401)) {
      showLoginScreen(getServerHealth().username);
      return;
    }
    if (err.code === 'UNAUTHENTICATED' || err.status === 401) {
      showUnlockScreen();
      $('unlockError').textContent = err.message;
      return;
    }
    showToast(err.message, 'error');
  }
}

/* Event Wiring */
function bindEvents() {
  // Navigation
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', async () => {
      state.view = btn.dataset.view;
      closeMobileSidebar();
      if (state.view === 'proposals') {
        await loadProposals();
      } else if (state.view === 'watcher') {
        await loadWatcher();
      } else {
        render();
      }
    });
  });

  // Mobile sidebar drawer
  $('btnMobileMenu').addEventListener('click', () => {
    $('sidebar').classList.toggle('open');
    $('sidebarBackdrop').classList.toggle('hidden', !$('sidebar').classList.contains('open'));
  });
  $('sidebarBackdrop').addEventListener('click', closeMobileSidebar);

  // Server Login screen (VPS / local auth mode)
  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const errEl = $('loginError');
    const btn = $('btnLoginSubmit');
    errEl.textContent = '';
    btn.disabled = true;
    btn.textContent = 'Signing in…';
    try {
      await api.login({
        username: $('loginUsername').value.trim(),
        password: $('loginPassword').value,
      });
      $('loginPassword').value = '';
      await initApiMode();
      hideLoginScreen();
      showToast('Signed in to Handoff server', 'success');
      await refreshAll();
    } catch (err) {
      errEl.textContent = err.message;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Sign In';
    }
  });

  $('btnLogoutServer').addEventListener('click', async () => {
    try {
      await api.logout();
      await initApiMode();
      closeModal('settingsModal');
      showLoginScreen(state.config.authUsername || 'admin');
      showToast('Signed out.', 'info');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btnRefreshLog').addEventListener('click', () => {
    if (state.activeLogId) openLogViewer(state.activeLogId);
  });

  // Unlock screen (Hosted GitHub Direct mode)
  $('unlockForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const repo = $('unlockRepo').value.trim();
    const branch = $('unlockBranch').value.trim() || 'main';
    const token = $('unlockToken').value.trim();
    const errEl = $('unlockError');
    const submitBtn = $('btnUnlockSubmit');
    errEl.textContent = '';
    submitBtn.disabled = true;
    submitBtn.textContent = 'Connecting…';
    try {
      const check = await api.testGithub({ githubRepo: repo, githubToken: token });
      const resolvedBranch = branch || check.repo.defaultBranch || 'main';
      await api.saveConfig({
        githubRepo: check.repo.fullName,
        defaultBranch: resolvedBranch,
        githubToken: token,
      });
      $('unlockToken').value = '';
      showToast(`Connected to ${check.repo.fullName}`, 'success');
      await refreshAll();
    } catch (err) {
      errEl.textContent = err.message;
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Unlock & Connect Private Repo';
    }
  });

  $('btnDisconnectGithub').addEventListener('click', () => {
    if (!window.confirm('Forget your GitHub token on this browser and lock the tracker?')) return;
    api.disconnect();
    closeModal('settingsModal');
    showUnlockScreen();
    showToast('Locked tracker and cleared token from this browser.', 'info');
  });

  // Project selection & edit via delegation
  $('projectList').addEventListener('click', (e) => {
    const editBtn = e.target.closest('[data-edit-project]');
    if (editBtn) {
      e.stopPropagation();
      openProjectModal(editBtn.dataset.editProject);
      return;
    }
    const projEl = e.target.closest('[data-project]');
    if (projEl) {
      state.project = projEl.dataset.project;
      if (state.view === 'proposals') state.view = 'board';
      closeMobileSidebar();
      render();
    }
  });

  // Filters
  $('searchInput').addEventListener('input', (e) => {
    state.q = e.target.value.trim();
    render();
  });
  $('filterType').addEventListener('change', (e) => {
    state.type = e.target.value;
    render();
  });
  $('filterPriority').addEventListener('change', (e) => {
    state.priority = e.target.value;
    render();
  });

  // Topbar & Sidebar buttons
  $('btnNewItem').addEventListener('click', openCreateItemModal);
  $('btnNewProject').addEventListener('click', () => openProjectModal(null));
  $('btnSettings').addEventListener('click', openSettingsModal);
  $('btnAgentPrompt').addEventListener('click', openAgentModal);

  $('btnSync').addEventListener('click', async () => {
    const btn = $('btnSync');
    const isCloud = getApiMode() === 'github';
    btn.disabled = true;
    btn.textContent = isCloud ? '↻ Refreshing…' : '↻ Syncing…';
    try {
      await api.syncGit();
      showToast(isCloud ? 'Refreshed from GitHub!' : 'Synced with GitHub!', 'success');
      await refreshAll(state.view === 'proposals');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = isCloud ? '↻ Refresh' : '↻ Sync';
    }
  });

  // Theme toggle
  const savedTheme = localStorage.getItem('handoff_theme') || 'dark';
  document.documentElement.setAttribute('data-theme', savedTheme);
  $('btnTheme').addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('handoff_theme', next);
  });

  // Close modals
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });
  document.querySelectorAll('.modal-backdrop').forEach((bg) => {
    bg.addEventListener('click', (e) => {
      if (e.target === bg) closeModal(bg.id);
    });
  });

  // Segmented Bug / Feature toggle
  document.querySelectorAll('#createTypeSegment .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('createType').value = btn.dataset.type;
      document.querySelectorAll('#createTypeSegment .seg-btn').forEach((b) =>
        b.classList.toggle('active', b === btn)
      );
    });
  });

  // Create item submit
  $('createItemForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const { item } = await api.createItem({
        type: $('createType').value,
        title: $('createTitle').value,
        project: $('createProject').value,
        priority: $('createPriority').value,
        status: $('createStatus').value,
        labels: $('createLabels').value,
        body: $('createBody').value,
      });
      closeModal('itemModal');
      showToast(`Created ${item.id}: ${item.title}`, 'success');
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Drawer interactions
  $('btnCloseDrawer').addEventListener('click', closeDrawer);
  $('drawerBackdrop').addEventListener('click', closeDrawer);

  $('btnTogglePreview').addEventListener('click', () => {
    state.previewMode = !state.previewMode;
    $('drawerBody').classList.toggle('hidden', state.previewMode);
    $('drawerBodyPreview').classList.toggle('hidden', !state.previewMode);
    $('btnTogglePreview').textContent = state.previewMode ? 'Edit' : 'Preview';
    if (state.previewMode) {
      $('drawerBodyPreview').innerHTML = renderMarkdown($('drawerBody').value);
    }
  });

  $('drawerCodePr').addEventListener('input', (e) => {
    updateCodePrLink(e.target.value);
  });

  $('drawerChatId').addEventListener('input', (e) => {
    updateChatIdCopyBtn(e.target.value);
  });

  $('btnCopyChatId').addEventListener('click', async () => {
    const cid = $('drawerChatId').value.trim();
    if (!cid) return;
    try {
      await navigator.clipboard.writeText(`agy --resume ${cid}`);
      showToast('Copied agy --resume command!', 'success');
    } catch {
      showToast(`agy --resume ${cid}`, 'info');
    }
  });

  document.querySelectorAll('#dispatchActionGroup .dispatch-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      setDispatchActionUI(btn.dataset.dispatchAction);
    });
  });

  $('drawerBodyPreview').addEventListener('dblclick', () => {
    if (!state.previewMode) return;
    $('btnTogglePreview').click();
    $('drawerBody').focus();
  });

  $('btnSendDispatch').addEventListener('click', async () => {
    if (!state.activeItemId) return;
    const btn = $('btnSendDispatch');
    const action = state.dispatchAction || 'plan';
    const message = $('drawerDispatchMessage').value.trim();
    const codeBranch = $('drawerCodeBranch').value.trim();
    const codePr = $('drawerCodePr').value.trim();
    const chatId = $('drawerChatId').value.trim();

    if (action === 'message' && !message) {
      showToast('Enter a message for the agent first.', 'error');
      $('drawerDispatchMessage').focus();
      return;
    }

    btn.disabled = true;
    btn.textContent = 'Sending…';
    try {
      const res = await api.dispatchItem(state.activeItemId, {
        action,
        message,
        codeBranch,
        codePr,
        chatId,
      });
      const { item, watcherWoken } = res;
      $('drawerDispatchMessage').value = '';
      $('drawerBody').value = item.body || '';
      if (state.previewMode) {
        $('drawerBodyPreview').innerHTML = renderMarkdown(item.body || '');
      }
      renderDrawerDispatchState(item);
      showToast(
        `Dispatched ${item.id} (${dispatchActionLabel(action)})${watcherWoken ? ' — watcher woken instantly!' : ' to agent!'}`,
        'success'
      );
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Send to Agent';
    }
  });

  $('btnClearDispatch').addEventListener('click', async () => {
    if (!state.activeItemId) return;
    try {
      const { item } = await api.dispatchItem(state.activeItemId, { clear: true });
      renderDrawerDispatchState(item);
      showToast(`Cleared agent dispatch on ${item.id}`, 'info');
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('drawerForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!state.activeItemId) return;
    try {
      await api.updateItem(state.activeItemId, {
        title: $('drawerTitle').value,
        project: $('drawerProject').value,
        type: $('drawerType').value,
        status: $('drawerStatus').value,
        priority: $('drawerPriority').value,
        labels: $('drawerLabels').value,
        code_branch: $('drawerCodeBranch').value,
        code_pr: $('drawerCodePr').value,
        chat_id: $('drawerChatId').value,
        body: $('drawerBody').value,
      });
      showToast(`Saved ${state.activeItemId}`, 'success');
      closeDrawer();
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btnDeleteItem').addEventListener('click', async () => {
    if (!state.activeItemId) return;
    if (!window.confirm(`Delete ${state.activeItemId}?`)) return;
    try {
      await api.deleteItem(state.activeItemId);
      showToast(`Deleted ${state.activeItemId}`, 'info');
      closeDrawer();
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Project form
  $('projectForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const editSlug = $('projectEditSlug').value;
    const payload = {
      name: $('projectName').value,
      description: $('projectDesc').value,
      repo: $('projectRepo').value,
      color: $('projectColor').value,
    };
    try {
      if (editSlug) {
        await api.updateProject(editSlug, payload);
        showToast(`Updated project "${payload.name}"`, 'success');
      } else {
        const { project } = await api.createProject(payload);
        state.project = project.slug;
        showToast(`Created project "${project.name}"`, 'success');
      }
      closeModal('projectModal');
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btnDeleteProject').addEventListener('click', async () => {
    const slug = $('projectEditSlug').value;
    if (!slug || !window.confirm(`Delete project "${slug}"?`)) return;
    try {
      await api.deleteProject(slug);
      if (state.project === slug) state.project = 'all';
      closeModal('projectModal');
      showToast(`Deleted project "${slug}"`, 'info');
      await refreshAll();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Settings form
  $('settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = {
      dataDir: $('cfgDataDir').value,
      githubRepo: $('cfgGithubRepo').value,
      defaultBranch: $('cfgDefaultBranch').value,
      autoCommit: $('cfgAutoCommit').checked,
      autoPush: $('cfgAutoPush').checked,
    };
    const tokenVal = $('cfgGithubToken').value.trim();
    if (tokenVal) payload.githubToken = tokenVal;
    try {
      await api.saveConfig(payload);
      closeModal('settingsModal');
      showToast('Settings saved', 'success');
      await refreshAll(true);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btnTestGithub').addEventListener('click', async () => {
    const out = $('githubTestResult');
    out.textContent = 'Testing…';
    try {
      const res = await api.testGithub({
        githubRepo: $('cfgGithubRepo').value.trim(),
        githubToken: $('cfgGithubToken').value.trim(),
      });
      out.textContent = `✓ Connected to ${res.repo.fullName} (${res.repo.private ? 'Private' : 'Public'})`;
    } catch (err) {
      out.textContent = `✕ ${err.message}`;
    }
  });

  // Agent modal buttons
  $('btnCopyPrompt').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('agentPromptText').textContent);
      showToast('Copied agent instructions!', 'success');
    } catch {
      showToast('Select and copy text manually.', 'info');
    }
  });
  $('btnSimulateProposal').addEventListener('click', async () => {
    closeModal('agentModal');
    await simulateAgentProposal();
  });

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toLowerCase();
    const typing = tag === 'input' || tag === 'textarea' || tag === 'select';
    if (e.key === 'Escape') {
      closeAllModals();
      return;
    }
    if (typing) return;
    if (e.key === 'n' || e.key === 'N') {
      e.preventDefault();
      openCreateItemModal();
    } else if (e.key === '/') {
      e.preventDefault();
      $('searchInput').focus();
    }
  });
}

bindEvents();
initApiMode().then(() => refreshAll());

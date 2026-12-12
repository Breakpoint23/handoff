import {
  api,
  initApi,
  getServerHealth,
  connectGlobalStream,
  connectItemStream,
} from './api.js';
import { escapeHtml, renderMarkdown } from './markdown-preview.js';

const STATUS_COLUMNS = [
  { key: 'backlog', label: 'Backlog' },
  { key: 'todo', label: 'Todo' },
  { key: 'in_progress', label: 'In Progress' },
  { key: 'done', label: 'Done' },
];

const CHAT_PLACEHOLDERS = {
  message: 'Message the agent or ask a follow-up (resumes linked conversation)…',
  plan: 'Ask the agent to explore read-only and propose a plan before editing code…',
  work: 'Approved to implement (single agent) on a feature branch…',
  orchestrate: 'Multi-agent pipeline: Explorer (flash) → Implement → Independent Reviewer (flash)…',
  merge: 'Verify tests, merge the code branch into main, and push…',
};

const state = {
  view: 'board', // board | list | proposals | runners
  project: 'all',
  type: 'all',
  priority: 'all',
  q: '',
  config: {},
  projects: [],
  items: [],
  proposals: [],
  proposalsCount: 0,
  runners: null,
  activeItemId: null,
  activeChat: { messages: [], sessions: [], proposals: [] },
  streamingText: '',
  chatAction: 'message',
  previewMode: false,
  dragItemId: null,
  mobilePane: 'chat',
};

let globalStream = null;
let itemStream = null;

const $ = (id) => document.getElementById(id);

function showToast(message, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = message;
  $('toastContainer').appendChild(el);
  setTimeout(() => el.remove(), 3400);
}

function formatRelative(iso) {
  if (!iso) return '';
  const diffSec = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

function formatCompact(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(v));
}

function formatDuration(ms) {
  const sec = Math.max(0, Math.round(Number(ms || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m}m ${s}s` : `${m}m`;
}

function actionLabel(action) {
  if (action === 'plan') return 'Plan First';
  if (action === 'work') return 'Start Work';
  if (action === 'orchestrate') return 'Orchestrate';
  if (action === 'merge') return 'Approve & Merge';
  return 'Chat';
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

// ---- Render Sidebar & Topbar ----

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

  const propBadge = $('proposalsBadge');
  propBadge.textContent = String(state.proposalsCount);
  propBadge.classList.toggle('hidden', state.proposalsCount <= 0);

  const activeCount = state.runners?.active?.length || 0;
  const runBadge = $('runnerActiveBadge');
  runBadge.textContent = String(activeCount);
  runBadge.classList.toggle('hidden', activeCount <= 0);

  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === state.view);
  });

  const online = state.runners?.onlineRunners || 0;
  const dot = $('runnerStatusDot');
  const txt = $('runnerStatusText');
  dot.className = 'dot';
  if (online > 0) {
    txt.textContent = `${online} runner${online === 1 ? '' : 's'} online`;
  } else {
    dot.classList.add('offline');
    txt.textContent = 'No runners online';
  }

  $('btnLogout').classList.toggle('hidden', !state.config.authEnabled);
}

function renderTopbar() {
  const projMap = getProjectMap();
  const titleEl = $('pageTitle');
  const countEl = $('itemCountPill');
  const showFilters = state.view === 'board' || state.view === 'list';

  $('searchWrap').classList.toggle('hidden', !showFilters);
  $('filterType').classList.toggle('hidden', !showFilters);
  $('filterPriority').classList.toggle('hidden', !showFilters);

  if (state.view === 'proposals') {
    titleEl.textContent = 'Pending Agent Approvals';
    countEl.textContent = `${state.proposalsCount} pending`;
  } else if (state.view === 'runners') {
    titleEl.textContent = 'Host Runners, Live Sessions & Telemetry';
    const online = state.runners?.onlineRunners || 0;
    countEl.textContent = `${online} online · ${state.runners?.active?.length || 0} running`;
  } else {
    const activeProj = state.project === 'all' ? null : projMap.get(state.project);
    titleEl.textContent = activeProj ? activeProj.name : 'All Projects';
    const items = getFilteredItems();
    countEl.textContent = `${items.length} ${items.length === 1 ? 'item' : 'items'}`;
  }
}

// ---- Board / List / Proposals / Runners Views ----

function renderItemCardBadges(item, projMap) {
  const proj = projMap.get(item.project);
  const labelsHtml = (item.labels || [])
    .slice(0, 3)
    .map((l) => `<span class="label-chip">${escapeHtml(l)}</span>`)
    .join('');
  const activeHtml = item.active_session
    ? `<span class="dispatch-pill">⚡ ${escapeHtml(item.active_session.status === 'running' ? item.active_session.action : item.active_session.status)}</span>`
    : '';
  const propHtml =
    item.pending_proposals_count > 0
      ? `<span class="dispatch-pill">✋ ${item.pending_proposals_count} approval</span>`
      : '';
  const chatHtml =
    item.messages_count > 0
      ? `<span class="label-chip">💬 ${item.messages_count}</span>`
      : '';
  const branchHtml = item.code_branch
    ? `<span class="branch-chip">⎇ ${escapeHtml(item.code_branch)}</span>`
    : '';
  const projHtml =
    state.project === 'all'
      ? `<span class="project-tag"><span class="project-dot" style="background:${escapeHtml(proj?.color || '#6366f1')}"></span>${escapeHtml(proj?.name || item.project)}</span>`
      : '';

  return `${activeHtml}${propHtml}${projHtml}${branchHtml}${chatHtml}${labelsHtml}`;
}

function renderBoardView() {
  const items = getFilteredItems();
  const projMap = getProjectMap();

  const colsHtml = STATUS_COLUMNS.map((col) => {
    const colItems = items.filter((i) => i.status === col.key);
    const cardsHtml = colItems
      .map(
        (item) => `
      <article class="card" draggable="true" data-item-id="${escapeHtml(item.id)}">
        <div class="card-top">
          <span class="item-id-chip">${escapeHtml(item.id)}</span>
          <span class="type-pill type-${escapeHtml(item.type)}">${escapeHtml(item.type)}</span>
        </div>
        <div class="card-title">${escapeHtml(item.title)}</div>
        <div class="card-meta">
          <span class="priority-pill priority-${escapeHtml(item.priority)}">${escapeHtml(item.priority)}</span>
          ${renderItemCardBadges(item, projMap)}
        </div>
      </article>
    `
      )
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

  $('mainContent').innerHTML = `<div class="board">${colsHtml}</div>`;
  attachCardListeners();
}

function renderListView() {
  const items = getFilteredItems();
  const projMap = getProjectMap();
  if (items.length === 0) {
    $('mainContent').innerHTML = `<div class="empty-state"><h3>No items match</h3><p class="muted">Create a bug or feature request to start chatting with your agents.</p></div>`;
    return;
  }

  const rows = items
    .map((item) => {
      const proj = projMap.get(item.project);
      return `
      <tr data-item-id="${escapeHtml(item.id)}" style="cursor:pointer;">
        <td><span class="item-id-chip">${escapeHtml(item.id)}</span></td>
        <td><span class="type-pill type-${escapeHtml(item.type)}">${escapeHtml(item.type)}</span></td>
        <td><strong>${escapeHtml(item.title)}</strong> ${item.active_session ? `<span class="dispatch-pill">⚡ ${escapeHtml(item.active_session.status)}</span>` : ''}</td>
        <td>${escapeHtml(proj?.name || item.project)}</td>
        <td>${escapeHtml(item.status)}</td>
        <td><span class="priority-pill priority-${escapeHtml(item.priority)}">${escapeHtml(item.priority)}</span></td>
        <td class="muted small">${item.messages_count || 0} msgs · ${formatRelative(item.updated_at)}</td>
      </tr>
    `;
    })
    .join('');

  $('mainContent').innerHTML = `
    <table class="list-table">
      <thead><tr><th>ID</th><th>Type</th><th>Title</th><th>Project</th><th>Status</th><th>Priority</th><th>Activity</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  `;
  $('mainContent').querySelectorAll('tr[data-item-id]').forEach((row) => {
    row.addEventListener('click', () => openItemDrawer(row.dataset.itemId));
  });
}

function renderProposalsView() {
  if (!state.proposals.length) {
    $('mainContent').innerHTML = `
      <div class="empty-state">
        <h3>All caught up</h3>
        <p class="muted">Pending agent plans, mid-run approvals, and item updates appear both here and inline in each item's chat.</p>
      </div>
    `;
    return;
  }

  const html = state.proposals
    .map((p) => {
      const diffsHtml = (p.itemDiffs || [])
        .map((d) => {
          const rows = (d.changes || [])
            .map((c) => {
              if (c.field === 'body') {
                return `<div class="diff-row"><span class="diff-field">body</span><div class="md-preview">${renderMarkdown(String(c.after || '').slice(-1500))}</div></div>`;
              }
              return `<div class="diff-row"><span class="diff-field">${escapeHtml(c.field)}</span> <span class="diff-before">${escapeHtml(String(c.before ?? '—'))}</span> → <span class="diff-after">${escapeHtml(String(c.after ?? '—'))}</span></div>`;
            })
            .join('');
          return `<div class="diff-card">${rows || '<div class="muted small">Plan / approval request</div>'}</div>`;
        })
        .join('');

      return `
        <article class="proposal-card" data-proposal-id="${escapeHtml(p.id)}">
          <div class="proposal-header">
            <div>
              <span class="item-id-chip">${escapeHtml(p.item_id || 'NEW')}</span>
              <span class="type-pill">${escapeHtml(p.mode)}</span>
              <strong>${escapeHtml(p.title)}</strong>
              <div class="muted small">by ${escapeHtml(p.author)} · ${formatRelative(p.created_at)}</div>
            </div>
            <div class="proposal-actions">
              ${p.item_id ? `<button class="btn btn-ghost btn-sm" data-open-item="${escapeHtml(p.item_id)}">Open Chat</button>` : ''}
              ${p.mode === 'plan' ? `<button class="btn btn-primary btn-sm" data-approve-work="${escapeHtml(p.id)}">Approve &amp; Start Work</button>` : ''}
              <button class="btn btn-primary btn-sm" data-approve="${escapeHtml(p.id)}">Approve</button>
              <button class="btn btn-danger-ghost btn-sm" data-reject="${escapeHtml(p.id)}">Reject</button>
            </div>
          </div>
          ${p.summary ? `<div class="md-preview">${renderMarkdown(p.summary)}</div>` : ''}
          ${diffsHtml}
        </article>
      `;
    })
    .join('');

  $('mainContent').innerHTML = `<div class="proposals-list">${html}</div>`;
  bindProposalActionButtons($('mainContent'));
}

function renderRunnersView() {
  const dash = state.runners;
  if (!dash) {
    $('mainContent').innerHTML = `<div class="empty-state"><h3>Loading runner status…</h3></div>`;
    return;
  }

  const runnersHtml = (dash.runners || [])
    .map(
      (r) => `
      <div class="watcher-run-row">
        <div>
          <span class="dot ${r.is_online ? '' : 'offline'}" style="display:inline-block;width:8px;height:8px;border-radius:50%;"></span>
          <strong>${escapeHtml(r.name)}</strong>
          <span class="muted small">(${escapeHtml(r.hostname)})</span>
          <span class="label-chip">concurrency: ${r.max_concurrency}</span>
          ${(r.capabilities?.projects || []).map((slug) => `<span class="label-chip">${escapeHtml(slug)}</span>`).join('')}
        </div>
        <div class="muted small">${r.is_online ? 'Online' : 'Offline'} · seen ${formatRelative(r.last_heartbeat_at)}</div>
      </div>
    `
    )
    .join('');

  const sessionRow = (s, allowCancel = false) => `
    <div class="watcher-run-row">
      <div>
        <span class="item-id-chip" style="cursor:pointer;" data-open-item="${escapeHtml(s.item_id)}">${escapeHtml(s.item_id)}</span>
        <span class="type-pill">${escapeHtml(s.action)}</span>
        <span class="label-chip">${escapeHtml(s.project)}</span>
        <span class="label-chip">${escapeHtml(s.status)}</span>
      </div>
      <div>
        <span class="muted small">${formatDuration(s.duration_ms)} · ${formatCompact(s.usage?.total_tokens || 0)} tok</span>
        <button class="btn btn-ghost btn-xs" data-open-item="${escapeHtml(s.item_id)}">Chat</button>
        ${allowCancel ? `<button class="btn btn-danger-ghost btn-xs" data-cancel-session="${escapeHtml(s.id)}">Stop</button>` : ''}
      </div>
    </div>
  `;

  $('mainContent').innerHTML = `
    <div class="watcher-stats-grid">
      <div class="watcher-stat-card"><span class="muted small">Online Runners</span><span class="watcher-stat-val">${dash.onlineRunners} / ${dash.runners.length}</span></div>
      <div class="watcher-stat-card"><span class="muted small">Active / Queued</span><span class="watcher-stat-val">${dash.active.length} / ${dash.queued.length}</span></div>
      <div class="watcher-stat-card"><span class="muted small">Tokens Today</span><span class="watcher-stat-val">${formatCompact(dash.totals.todayTokens)}</span><span class="muted small">${dash.totals.todayRuns} runs</span></div>
      <div class="watcher-stat-card"><span class="muted small">All-Time Tokens</span><span class="watcher-stat-val">${formatCompact(dash.totals.totalTokens)}</span><span class="muted small">${formatCompact(dash.totals.cacheReadTokens)} cached</span></div>
    </div>

    <div class="watcher-section">
      <h3>Connected Host Runners</h3>
      ${runnersHtml || '<div class="muted small">No host runners connected yet. Run <code>handoff runner</code> on your VPS or laptop.</div>'}
    </div>

    <div class="watcher-section">
      <h3>Active Sessions (${dash.active.length})</h3>
      ${dash.active.map((s) => sessionRow(s, true)).join('') || '<div class="muted small">No active agent runs.</div>'}
    </div>

    <div class="watcher-section">
      <h3>Queued Sessions (${dash.queued.length})</h3>
      ${dash.queued.map((s) => sessionRow(s, true)).join('') || '<div class="muted small">Queue is empty.</div>'}
    </div>

    <div class="watcher-section">
      <h3>Recent Completed Runs</h3>
      ${dash.recent.map((s) => sessionRow(s, false)).join('') || '<div class="muted small">No completed runs yet.</div>'}
    </div>
  `;

  $('mainContent').querySelectorAll('[data-open-item]').forEach((el) => {
    el.addEventListener('click', () => openItemDrawer(el.dataset.openItem));
  });
  $('mainContent').querySelectorAll('[data-cancel-session]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api.cancelSession(btn.dataset.cancelSession);
        showToast('Stop signal sent', 'info');
        await refreshRunners();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

function renderMain() {
  renderSidebar();
  renderTopbar();
  if (state.view === 'board') renderBoardView();
  else if (state.view === 'list') renderListView();
  else if (state.view === 'proposals') renderProposalsView();
  else if (state.view === 'runners') renderRunnersView();
}

function attachCardListeners() {
  document.querySelectorAll('.card').forEach((card) => {
    card.addEventListener('click', () => openItemDrawer(card.dataset.itemId));
    card.addEventListener('dragstart', () => {
      state.dragItemId = card.dataset.itemId;
      card.classList.add('dragging');
    });
    card.addEventListener('dragend', () => {
      state.dragItemId = null;
      card.classList.remove('dragging');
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
      if (!state.dragItemId) return;
      try {
        await api.updateItem(state.dragItemId, { status: col.dataset.status });
        await refreshData();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

function bindProposalActionButtons(container) {
  container.querySelectorAll('[data-open-item]').forEach((btn) => {
    btn.addEventListener('click', () => openItemDrawer(btn.dataset.openItem));
  });
  container.querySelectorAll('[data-approve]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api.approveProposal(btn.dataset.approve);
        showToast('Proposal approved', 'success');
        await refreshData();
        if (state.activeItemId) await loadItemChat(state.activeItemId);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
  container.querySelectorAll('[data-approve-work]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api.approveProposal(btn.dataset.approveWork, { startWork: true });
        showToast('Plan approved — Start Work dispatched!', 'success');
        await refreshData();
        if (state.activeItemId) await loadItemChat(state.activeItemId);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
  container.querySelectorAll('[data-reject]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const note = prompt('Optional rejection feedback for the agent:') ?? '';
      try {
        await api.rejectProposal(btn.dataset.reject, { note });
        showToast('Proposal rejected', 'info');
        await refreshData();
        if (state.activeItemId) await loadItemChat(state.activeItemId);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
}

// ---- Split Item Workbench + Live Agent Chat ----

function renderChatPane() {
  const { messages, sessions, proposals } = state.activeChat;
  const subagents = sessions.filter((s) => s.parent_session_id);
  const activeCoord = sessions.find(
    (s) => !s.parent_session_id && (s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval')
  );

  // Live session badge in drawer header + Stop button
  const pill = $('drawerSessionPill');
  const stopBtn = $('btnStopSession');
  if (activeCoord) {
    pill.textContent =
      activeCoord.status === 'running'
        ? `● Running · ${actionLabel(activeCoord.action)}`
        : activeCoord.status === 'queued'
          ? `⏳ Queued · ${actionLabel(activeCoord.action)}`
          : `✋ Waiting approval`;
    pill.className = `session-live-pill ${activeCoord.status === 'queued' ? 'queued' : activeCoord.status === 'waiting_approval' ? 'waiting' : ''}`;
    pill.classList.remove('hidden');
    stopBtn.classList.toggle(
      'hidden',
      activeCoord.status !== 'running' && activeCoord.status !== 'queued'
    );
    stopBtn.dataset.sessionId = activeCoord.id;
  } else {
    pill.classList.add('hidden');
    stopBtn.classList.add('hidden');
  }

  // Sub-Agents Roster Bar
  const subBar = $('chatSubagentsBar');
  if (subagents.length > 0) {
    subBar.classList.remove('hidden');
    $('chatSubagentsCount').textContent = `${subagents.length} spawned`;
    $('chatSubagentsList').innerHTML = subagents
      .map(
        (s) => `
      <span class="subagent-chip ${escapeHtml(s.status)}" title="${escapeHtml(s.metadata?.summary || s.role)}">
        <span class="dot-sm"></span>
        <strong>${escapeHtml(s.role)}</strong>
        ${s.model ? `<span class="muted">${escapeHtml(s.model)}</span>` : ''}
        <span class="muted">${escapeHtml(s.status)}</span>
      </span>
    `
      )
      .join('');
  } else {
    subBar.classList.add('hidden');
  }

  // Timeline messages
  const timeline = $('chatTimeline');
  const proposalMap = new Map(proposals.map((p) => [p.id, p]));

  if (!messages.length) {
    timeline.innerHTML = `
      <div class="chat-empty">
        <strong>Start a live agent session</strong>
        <p>Pick <b>Plan First</b>, <b>Start Work</b>, <b>Orchestrate</b> (with sub-agents), or send a direct message below.</p>
      </div>
    `;
  } else {
    timeline.innerHTML = messages
      .map((m) => {
        if (m.kind === 'tool_call' || m.kind === 'tool_result') {
          const icon = m.kind === 'tool_call' ? '🔧' : '↳';
          const label =
            m.kind === 'tool_call'
              ? `${icon} ${escapeHtml(m.sender_name || 'tool')}`
              : `${icon} tool output`;
          return `
            <details class="chat-tool-details">
              <summary>${label} <span class="muted">${formatRelative(m.created_at)}</span></summary>
              <pre>${escapeHtml(m.content)}</pre>
            </details>
          `;
        }

        if (m.kind === 'approval_request') {
          const propId = m.metadata?.proposal_id;
          const prop = propId ? proposalMap.get(propId) : null;
          const status = prop?.status || m.metadata?.status || 'pending';
          const mode = prop?.mode || m.metadata?.mode || 'update';
          return `
            <div class="chat-approval-card status-${escapeHtml(status)}">
              <div class="chat-msg-header">
                <span class="chat-sender">✋ ${escapeHtml(m.metadata?.title || 'Proposal')}</span>
                <span class="chat-action-tag">${escapeHtml(status)}</span>
              </div>
              <div class="chat-msg-body md-preview">${renderMarkdown(m.content || '')}</div>
              ${
                status === 'pending' && propId
                  ? `<div class="chat-approval-actions">
                      ${mode === 'plan' ? `<button type="button" class="btn btn-primary btn-xs" data-approve-work="${escapeHtml(propId)}">Approve &amp; Start Work</button>` : ''}
                      <button type="button" class="btn btn-primary btn-xs" data-approve="${escapeHtml(propId)}">Approve</button>
                      <button type="button" class="btn btn-danger-ghost btn-xs" data-reject="${escapeHtml(propId)}">Reject</button>
                    </div>`
                  : ''
              }
            </div>
          `;
        }

        const actionTag = m.metadata?.action
          ? `<span class="chat-action-tag">${escapeHtml(actionLabel(m.metadata.action))}</span>`
          : m.metadata?.model
            ? `<span class="chat-action-tag">${escapeHtml(m.metadata.model)}</span>`
            : '';

        const usage = m.metadata?.usage;
        const statsParts = [];
        if (usage?.total_tokens) statsParts.push(`${formatCompact(usage.total_tokens)} tokens`);
        if (m.metadata?.duration_ms) statsParts.push(formatDuration(m.metadata.duration_ms));
        if (m.metadata?.num_turns) statsParts.push(`${m.metadata.num_turns} turns`);
        const statsHtml = statsParts.length
          ? `<div class="chat-stats-foot">${statsParts.join(' · ')}</div>`
          : '';

        return `
          <div class="chat-msg sender-${escapeHtml(m.sender_type)}">
            <div class="chat-msg-header">
              <div><span class="chat-sender">${escapeHtml(m.sender_name || m.sender_type)}</span> ${actionTag}</div>
              <span>${formatRelative(m.created_at)}</span>
            </div>
            <div class="chat-msg-body md-preview">${renderMarkdown(m.content || '')}</div>
            ${statsHtml}
          </div>
        `;
      })
      .join('');

    bindProposalActionButtons(timeline);
  }

  // Live streaming bubble
  const streamBox = $('chatStreamingBubble');
  if (state.streamingText) {
    streamBox.classList.remove('hidden');
    $('chatStreamingContent').innerHTML = renderMarkdown(state.streamingText);
  } else {
    streamBox.classList.add('hidden');
  }

  timeline.scrollTop = timeline.scrollHeight;
}

function populateDrawerFields(item) {
  $('drawerItemId').textContent = item.id;
  $('drawerAuthorMeta').textContent = `by ${item.author}`;
  $('drawerTitle').value = item.title;
  $('drawerProject').innerHTML = state.projects
    .map((p) => `<option value="${escapeHtml(p.slug)}">${escapeHtml(p.name)}</option>`)
    .join('');
  $('drawerProject').value = item.project;
  $('drawerType').value = item.type;
  $('drawerStatus').value = item.status;
  $('drawerPriority').value = item.priority;
  $('drawerLabels').value = (item.labels || []).join(', ');
  $('drawerCodeBranch').value = item.code_branch || '';
  $('drawerCodePr').value = item.code_pr || '';
  const prLink = $('drawerCodePrLink');
  if (item.code_pr && /^https?:\/\//i.test(item.code_pr)) {
    prLink.href = item.code_pr;
    prLink.classList.remove('hidden');
  } else {
    prLink.classList.add('hidden');
  }
  $('drawerChatId').value = item.chat_id || '';
  $('btnCopyChatId').classList.toggle('hidden', !item.chat_id);
  $('drawerBody').value = item.body || '';
  $('drawerBodyPreview').innerHTML = renderMarkdown(item.body || '');
  $('drawerUpdatedMeta').textContent = `Updated ${formatRelative(item.updated_at)}`;
}

async function loadItemChat(itemId) {
  const data = await api.getItemChat(itemId);
  if (state.activeItemId !== itemId) return;
  state.activeChat = {
    messages: data.messages || [],
    sessions: data.sessions || [],
    proposals: data.proposals || [],
  };
  populateDrawerFields(data.item);
  renderChatPane();
}

function disconnectItemStream() {
  if (itemStream) {
    itemStream.close();
    itemStream = null;
  }
}

async function openItemDrawer(itemId) {
  disconnectItemStream();
  state.activeItemId = itemId;
  state.streamingText = '';
  state.previewMode = false;
  $('drawerBody').classList.remove('hidden');
  $('drawerBodyPreview').classList.add('hidden');

  $('drawerBackdrop').classList.remove('hidden');
  $('itemDrawer').classList.remove('hidden');
  $('itemDrawer').setAttribute('aria-hidden', 'false');

  const cached = state.items.find((i) => i.id === itemId);
  if (cached) populateDrawerFields(cached);

  try {
    await loadItemChat(itemId);
  } catch (err) {
    showToast(err.message, 'error');
    return;
  }

  itemStream = connectItemStream(itemId, {
    delta: (data) => {
      state.streamingText += data.text || '';
      const streamBox = $('chatStreamingBubble');
      streamBox.classList.remove('hidden');
      $('chatStreamingContent').innerHTML = renderMarkdown(state.streamingText);
      const tl = $('chatTimeline');
      tl.scrollTop = tl.scrollHeight;
    },
    message: (data) => {
      if (!data.message) return;
      if (data.message.sender_type === 'agent' && (data.message.kind === 'text' || data.message.kind === 'plan')) {
        state.streamingText = '';
      }
      if (!state.activeChat.messages.some((m) => m.id === data.message.id)) {
        state.activeChat.messages.push(data.message);
      }
      renderChatPane();
    },
    session_update: (data) => {
      if (!data.session) return;
      const idx = state.activeChat.sessions.findIndex((s) => s.id === data.session.id);
      if (idx >= 0) state.activeChat.sessions[idx] = data.session;
      else state.activeChat.sessions.unshift(data.session);
      if (
        data.session.status === 'completed' ||
        data.session.status === 'failed' ||
        data.session.status === 'cancelled'
      ) {
        state.streamingText = '';
      }
      renderChatPane();
    },
    subagent_update: (data) => {
      if (!data.session) return;
      const idx = state.activeChat.sessions.findIndex((s) => s.id === data.session.id);
      if (idx >= 0) state.activeChat.sessions[idx] = data.session;
      else state.activeChat.sessions.push(data.session);
      renderChatPane();
    },
    proposal_update: (data) => {
      if (!data.proposal) return;
      const idx = state.activeChat.proposals.findIndex((p) => p.id === data.proposal.id);
      if (idx >= 0) state.activeChat.proposals[idx] = data.proposal;
      else state.activeChat.proposals.unshift(data.proposal);
      renderChatPane();
    },
  });
}

function closeItemDrawer() {
  disconnectItemStream();
  state.activeItemId = null;
  state.streamingText = '';
  $('drawerBackdrop').classList.add('hidden');
  $('itemDrawer').classList.add('hidden');
  $('itemDrawer').setAttribute('aria-hidden', 'true');
}

// ---- Data Loading & Global SSE ----

async function refreshRunners() {
  const res = await api.getRunnerDashboard();
  state.runners = res.runners;
  renderSidebar();
  if (state.view === 'runners') {
    renderTopbar();
    renderRunnersView();
  }
}

async function refreshData() {
  const [boot, propRes] = await Promise.all([api.bootstrap(), api.listProposals('pending')]);
  state.config = boot.config || {};
  state.projects = boot.projects || [];
  state.items = boot.items || [];
  state.runners = boot.runners || null;
  state.proposals = propRes.proposals || [];
  state.proposalsCount = state.proposals.length;
  renderMain();
}

function startGlobalEvents() {
  if (globalStream) globalStream.close();
  globalStream = connectGlobalStream({
    item_updated: () => refreshData().catch(() => {}),
    item_deleted: () => refreshData().catch(() => {}),
    projects_updated: () => refreshData().catch(() => {}),
    proposal_updated: () => refreshData().catch(() => {}),
    runner_updated: () => refreshRunners().catch(() => {}),
  });
}

// ---- Modals & Event Bindings ----

function openModal(id) {
  $(id).classList.remove('hidden');
}
function closeModal(id) {
  $(id).classList.add('hidden');
}

function openCreateItemModal() {
  $('createProject').innerHTML = state.projects
    .map((p) => `<option value="${escapeHtml(p.slug)}">${escapeHtml(p.name)}</option>`)
    .join('');
  if (state.project !== 'all') $('createProject').value = state.project;
  $('createTitle').value = '';
  $('createLabels').value = '';
  $('createBody').value = '';
  openModal('itemModal');
  $('createTitle').focus();
}

function openProjectModal(slug = null) {
  const proj = slug ? state.projects.find((p) => p.slug === slug) : null;
  $('projectEditSlug').value = proj ? proj.slug : '';
  $('projectModalTitle').textContent = proj ? `Edit Project: ${proj.name}` : 'New Project';
  $('projectName').value = proj ? proj.name : '';
  $('projectDesc').value = proj ? proj.description : '';
  $('projectRepo').value = proj ? proj.repo : '';
  $('projectColor').value = proj ? proj.color || '#6366f1' : '#6366f1';
  $('btnDeleteProject').classList.toggle('hidden', !proj || proj.slug === 'general');
  openModal('projectModal');
}

function bindEvents() {
  // Navigation
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.view = btn.dataset.view;
      $('sidebar').classList.remove('open');
      $('sidebarBackdrop').classList.add('hidden');
      renderMain();
    });
  });

  // Project list clicks
  $('projectList').addEventListener('click', (e) => {
    const editBtn = e.target.closest('[data-edit-project]');
    if (editBtn) {
      e.stopPropagation();
      openProjectModal(editBtn.dataset.editProject);
      return;
    }
    const item = e.target.closest('[data-project]');
    if (item) {
      state.project = item.dataset.project;
      if (state.view !== 'board' && state.view !== 'list') state.view = 'board';
      $('sidebar').classList.remove('open');
      $('sidebarBackdrop').classList.add('hidden');
      renderMain();
    }
  });

  // Filters
  $('searchInput').addEventListener('input', (e) => {
    state.q = e.target.value;
    renderMain();
  });
  $('filterType').addEventListener('change', (e) => {
    state.type = e.target.value;
    renderMain();
  });
  $('filterPriority').addEventListener('change', (e) => {
    state.priority = e.target.value;
    renderMain();
  });

  // Mobile sidebar
  $('btnMobileMenu').addEventListener('click', () => {
    $('sidebar').classList.toggle('open');
    $('sidebarBackdrop').classList.toggle('hidden');
  });
  $('sidebarBackdrop').addEventListener('click', () => {
    $('sidebar').classList.remove('open');
    $('sidebarBackdrop').classList.add('hidden');
  });

  // Mobile drawer tabs
  $('drawerMobileTabs').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-pane]');
    if (!btn) return;
    state.mobilePane = btn.dataset.pane;
    $('drawerMobileTabs').querySelectorAll('button').forEach((b) => {
      b.classList.toggle('active', b.dataset.pane === state.mobilePane);
    });
    $('chatPane').classList.toggle('active-pane', state.mobilePane === 'chat');
    $('drawerForm').classList.toggle('active-pane', state.mobilePane === 'details');
  });

  // Theme toggle
  $('btnTheme').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('handoff_theme', next);
  });

  // Buttons
  $('btnNewItem').addEventListener('click', openCreateItemModal);
  $('btnNewProject').addEventListener('click', () => openProjectModal(null));
  $('btnRefresh').addEventListener('click', () => refreshData().then(() => showToast('Refreshed')));
  $('btnAgentPrompt').addEventListener('click', async () => {
    openModal('agentModal');
    try {
      const { prompt } = await api.getAgentPrompt();
      $('agentPromptText').textContent = prompt;
    } catch (err) {
      $('agentPromptText').textContent = err.message;
    }
  });
  $('btnCopyPrompt').addEventListener('click', async () => {
    await navigator.clipboard.writeText($('agentPromptText').textContent);
    showToast('Copied agent skill instructions', 'success');
  });
  $('btnLogout').addEventListener('click', async () => {
    await api.logout();
    window.location.reload();
  });

  // Modal close
  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
  });

  // Create item type segmented control
  $('createTypeSegment').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    $('createType').value = btn.dataset.type;
    $('createTypeSegment').querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
  });

  // Create Item Submit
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
      showToast(`Created ${item.id}`, 'success');
      await refreshData();
      openItemDrawer(item.id);
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Project Form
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
      if (editSlug) await api.updateProject(editSlug, payload);
      else await api.createProject(payload);
      closeModal('projectModal');
      showToast(editSlug ? 'Project updated' : 'Project created', 'success');
      await refreshData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btnDeleteProject').addEventListener('click', async () => {
    const slug = $('projectEditSlug').value;
    if (!slug || !confirm(`Delete project "${slug}"?`)) return;
    try {
      await api.deleteProject(slug);
      closeModal('projectModal');
      if (state.project === slug) state.project = 'all';
      showToast('Project deleted', 'info');
      await refreshData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Drawer Controls
  $('btnCloseDrawer').addEventListener('click', closeItemDrawer);
  $('drawerBackdrop').addEventListener('click', closeItemDrawer);

  $('btnTogglePreview').addEventListener('click', () => {
    state.previewMode = !state.previewMode;
    $('drawerBodyPreview').innerHTML = renderMarkdown($('drawerBody').value);
    $('drawerBody').classList.toggle('hidden', state.previewMode);
    $('drawerBodyPreview').classList.toggle('hidden', !state.previewMode);
    $('btnTogglePreview').textContent = state.previewMode ? 'Edit' : 'Preview';
  });

  $('btnCopyChatId').addEventListener('click', async () => {
    const id = $('drawerChatId').value.trim();
    if (!id) return;
    await navigator.clipboard.writeText(`agy --resume ${id}`);
    showToast('Copied agy --resume command', 'success');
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
      showToast('Item saved', 'success');
      await refreshData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  $('btnDeleteItem').addEventListener('click', async () => {
    if (!state.activeItemId || !confirm(`Delete ${state.activeItemId} and its chat history?`)) return;
    try {
      await api.deleteItem(state.activeItemId);
      closeItemDrawer();
      showToast('Item deleted', 'info');
      await refreshData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Chat Composer Action Tabs
  $('chatActionGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-chat-action]');
    if (!btn) return;
    state.chatAction = btn.dataset.chatAction;
    $('chatActionGroup').querySelectorAll('button').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    $('chatInput').placeholder = CHAT_PLACEHOLDERS[state.chatAction] || CHAT_PLACEHOLDERS.message;
  });

  const sendChatMessage = async () => {
    if (!state.activeItemId) return;
    const text = $('chatInput').value.trim();
    if (!text && state.chatAction === 'message') {
      showToast('Type a message or pick Plan / Work / Orchestrate', 'error');
      return;
    }
    const btn = $('btnSendChat');
    btn.disabled = true;
    try {
      await api.sendItemMessage(state.activeItemId, {
        action: state.chatAction,
        content: text,
        codeBranch: $('drawerCodeBranch').value.trim() || undefined,
        codePr: $('drawerCodePr').value.trim() || undefined,
        chatId: $('drawerChatId').value.trim() || undefined,
      });
      $('chatInput').value = '';
      showToast(`Dispatched (${actionLabel(state.chatAction)})`, 'success');
      await loadItemChat(state.activeItemId);
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  };

  $('btnSendChat').addEventListener('click', sendChatMessage);
  $('chatInput').addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      sendChatMessage();
    }
  });

  $('btnStopSession').addEventListener('click', async () => {
    const sid = $('btnStopSession').dataset.sessionId;
    if (!sid) return;
    try {
      await api.cancelSession(sid);
      showToast('Stop signal sent to runner', 'info');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Login Form
  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('loginError').textContent = '';
    try {
      await api.login({
        username: $('loginUsername').value,
        password: $('loginPassword').value,
      });
      $('loginScreen').classList.add('hidden');
      await bootWorkspace();
    } catch (err) {
      $('loginError').textContent = err.message;
    }
  });

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeItemDrawer();
      ['itemModal', 'projectModal', 'agentModal'].forEach(closeModal);
    }
    if (['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) return;
    if (e.key === 'n' || e.key === 'N') {
      e.preventDefault();
      openCreateItemModal();
    } else if (e.key === '/') {
      e.preventDefault();
      $('searchInput').focus();
    }
  });
}

async function bootWorkspace() {
  await refreshData();
  startGlobalEvents();
}

async function main() {
  const savedTheme = localStorage.getItem('handoff_theme');
  if (savedTheme) document.documentElement.dataset.theme = savedTheme;

  bindEvents();

  try {
    const health = await initApi();
    if (health.authEnabled && !health.authenticated) {
      $('loginUsername').value = health.username || 'admin';
      $('loginScreen').classList.remove('hidden');
      return;
    }
    await bootWorkspace();
  } catch (err) {
    showToast(`Could not connect to Handoff server: ${err.message}`, 'error');
  }
}

main();

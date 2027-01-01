/**
 * QA Workbench Controller Module (FEAT-096 / FEAT-108)
 *
 * Encapsulates QA Workbench state, single-path data refreshes, dedicated `QA-<SLUG>`
 * + active `stage-qa` live SSE streaming (strictly isolated from `AGENT-<SLUG>`),
 * 3-tab navigation, inline Ticket Generator state & submission, W3C APG focus
 * preservation, and delegated action handlers so `public/js/app.js` stays thin.
 */

import { getQaAgentItemId } from '../markdown-core.js';
import {
  isQaSession,
  computeQaNavBadgeCount,
  buildFunctionalityTreeViewModel,
  flattenVisibleTreeNodes,
  resolveTreeKeyAction,
  renderQaOverviewHtml,
  renderProjectQaWorkbenchHtml,
  bindQaWorkbenchEvents,
} from './qa-workbench.js';
import {
  classifyFindingSegment,
  filterQaFindings,
  computeDefaultTicketDraft,
} from './qa-findings-ui.js';

const LIVE_SESSION_STATUSES = new Set(['running', 'queued', 'waiting_approval']);
const ACTIVE_FINDING_STATUSES = new Set(['open', 'reverify_requested']);

export function createQaWorkbenchState() {
  return {
    overview: null,
    byProject: {},
    loading: false,
    error: '',
    activeTab: 'tree',
    tabInitForProject: '',
    findingsSegment: 'open',
    selectedFindingId: '',
    findingsRunFilter: '',
    ticketDraftsByFinding: {},
    agentScopeOpen: false,
    selectedNodeId: '',
    focusedNodeId: '',
    expandedIds: new Set(),
    expandedInitForProject: '',
    search: '',
    filter: 'all',
    surfaceFilter: 'all',
    viewMode: 'outline',
    blindSpotsOpen: false,
    composerModules: [],
    composerLenses: [],
    composerText: '',
    liveFeedByProject: {},
    seq: 0,
  };
}

/**
 * Compute deterministic sorted unique item IDs to subscribe to for a project's live QA feed:
 * subscribes strictly to the dedicated `QA-<SLUG>` channel plus any active `stage-qa`
 * ticket items for that project — never subscribing to `AGENT-<SLUG>`.
 */
export function resolveQaStreamItemIds({
  projectSlug,
  qaAgentItemId = '',
  activeSessions = [],
} = {}) {
  const slug = String(projectSlug || '').trim();
  if (!slug || slug === 'all' || slug === 'general') return [];

  const ids = new Set();
  const dedicatedQaId = String(qaAgentItemId || getQaAgentItemId(slug) || '')
    .trim()
    .toUpperCase();
  if (dedicatedQaId) ids.add(dedicatedQaId);

  for (const sess of Array.isArray(activeSessions) ? activeSessions : []) {
    if (!sess || !isQaSession(sess)) continue;
    if (!LIVE_SESSION_STATUSES.has(String(sess.status || ''))) continue;
    const sessProj = String(sess.project || '').trim();
    if (sessProj && sessProj !== slug) continue;
    const itemId = String(sess.item_id || '').trim().toUpperCase();
    if (!itemId || itemId.startsWith('AGENT-')) continue;
    ids.add(itemId);
  }

  return [...ids].sort();
}

function isStageQaTicketMessage({
  message,
  activeQaSessionIds = new Set(),
  activeSessions = [],
  knownRunSessionIds = new Set(),
}) {
  if (!message || typeof message !== 'object') return false;
  const meta = message.metadata && typeof message.metadata === 'object' ? message.metadata : {};
  const orch = meta.orchestration && typeof meta.orchestration === 'object' ? meta.orchestration : {};
  if (
    meta.qa_mode === 'bug-hunt' ||
    meta.qa_mode === 'stage-qa' ||
    meta.stage === 'qa' ||
    meta.reverify_finding_id ||
    orch.qaMode === 'bug_hunt' ||
    orch.qaMode === 'stage_qa' ||
    orch.mode === 'bug_hunt' ||
    orch.qaVerdict
  ) {
    return true;
  }

  const sessId = String(message.session_id || '').trim();
  if (!sessId) return false;
  if (activeQaSessionIds.has(sessId) || knownRunSessionIds.has(sessId)) return true;

  for (const sess of Array.isArray(activeSessions) ? activeSessions : []) {
    if (sess && String(sess.id || '').trim() === sessId && isQaSession(sess)) {
      return true;
    }
  }
  return false;
}

export function createQaWorkbenchController({
  api,
  connectMultiItemStream,
  getState,
  getContainer,
  onChromeChanged = () => {},
  onProjectSelected = () => {},
  onOpenItem = () => {},
  onDataChanged = () => Promise.resolve(),
  onRunnersChanged = () => Promise.resolve(),
  showToast = () => {},
} = {}) {
  let qaStream = null;
  let qaStreamKey = '';
  let lastRenderedLiveStateKey = '';
  const activeQaSessionIdsByProject = new Map(); // slug -> Set<sessionId>
  const seenInRunnersActiveIds = new Set();
  const terminalQaSessionIds = new Set();

  function getQaState() {
    return getState().qa;
  }

  function getDedicatedQaChannelId(slug) {
    const qa = getQaState();
    const fromPayload = qa.byProject[slug]?.qaAgentItemId;
    return String(fromPayload || getQaAgentItemId(slug) || '')
      .trim()
      .toUpperCase();
  }

  function trackQaSessionId(slug, sessionId, isActive) {
    const cleanSlug = String(slug || '').trim();
    const cleanId = String(sessionId || '').trim();
    if (!cleanSlug || !cleanId) return;
    let set = activeQaSessionIdsByProject.get(cleanSlug);
    if (!set) {
      set = new Set();
      activeQaSessionIdsByProject.set(cleanSlug, set);
    }
    if (isActive) {
      set.add(cleanId);
      terminalQaSessionIds.delete(cleanId);
    } else {
      set.delete(cleanId);
      terminalQaSessionIds.add(cleanId);
      if (terminalQaSessionIds.size > 100) {
        const oldest = terminalQaSessionIds.values().next().value;
        if (oldest !== undefined) terminalQaSessionIds.delete(oldest);
      }
    }
  }

  function isProjectQaLiveRunning(slug, appState = getState()) {
    const cleanSlug = String(slug || '').trim();
    if (!cleanSlug || cleanSlug === 'all' || cleanSlug === 'general') return false;
    const tracked = activeQaSessionIdsByProject.get(cleanSlug);
    if (tracked && tracked.size > 0) return true;
    const activeSessions = Array.isArray(appState?.runners?.active) ? appState.runners.active : [];
    return activeSessions.some((sess) => {
      if (!sess || !isQaSession(sess)) return false;
      if (!LIVE_SESSION_STATUSES.has(String(sess.status || ''))) return false;
      const sessProj = String(sess.project || '').trim();
      if (sessProj && sessProj !== cleanSlug) return false;
      const sessId = String(sess.id || '').trim();
      if (sessId && terminalQaSessionIds.has(sessId)) return false;
      return true;
    });
  }

  function getActiveQaSessionIdSet(slug) {
    const set = new Set(activeQaSessionIdsByProject.get(slug) || []);
    const activeSessions = getState().runners?.active || [];
    for (const sess of activeSessions) {
      if (!sess || !isQaSession(sess)) continue;
      if (sess.project && sess.project !== slug) continue;
      if (sess.id) set.add(String(sess.id));
    }
    return set;
  }

  function getKnownRunSessionIdSet(slug) {
    const set = new Set();
    const runs = getQaState().byProject[slug]?.runs || [];
    for (const run of runs) {
      if (run?.session_id) set.add(String(run.session_id));
    }
    return set;
  }

  function disconnectStream() {
    if (qaStream) {
      qaStream.close();
      qaStream = null;
    }
    qaStreamKey = '';
    lastRenderedLiveStateKey = '';
  }

  function reconnectStreamIfClosed() {
    if (qaStream?.isClosed?.()) {
      qaStream.reconnect();
    }
  }

  function resetProjectSelection() {
    const qa = getQaState();
    lastRenderedLiveStateKey = '';
    qa.tabInitForProject = '';
    qa.findingsSegment = 'open';
    qa.selectedFindingId = '';
    qa.findingsRunFilter = '';
    qa.agentScopeOpen = false;
    qa.selectedNodeId = '';
    qa.focusedNodeId = '';
    qa.expandedInitForProject = '';
    qa.search = '';
    qa.filter = 'all';
    qa.surfaceFilter = 'all';
    qa.blindSpotsOpen = false;
    qa.composerModules = [];
    qa.composerText = '';
  }

  function pushLiveFeedEntry(slug, entry) {
    if (!slug) return;
    const qa = getQaState();
    const list = qa.liveFeedByProject[slug] || [];
    const entryId = entry.id !== undefined && entry.id !== null ? String(entry.id) : '';
    if (entryId && list.some((e) => e.id && String(e.id) === entryId)) {
      return;
    }
    list.push({
      id: entryId || undefined,
      sender: entry.sender || 'QA Agent',
      kind: entry.kind || 'status',
      text: String(entry.text || '').slice(0, 600),
      at: entry.at || new Date().toISOString(),
    });
    if (list.length > 40) list.splice(0, list.length - 40);
    qa.liveFeedByProject[slug] = list;
  }

  function focusTreeNodeElement(container, nodeId) {
    if (!container || !nodeId) return;
    const items = container.querySelectorAll('[role="treeitem"][data-qa-node-id]') || [];
    for (const el of items) {
      if (el.dataset.qaNodeId === nodeId) {
        el.focus?.();
        break;
      }
    }
  }

  function syncStream({ syncRender = true } = {}) {
    const appState = getState();
    const slug = appState.project;
    if (appState.view !== 'qa' || !slug || slug === 'all' || slug === 'general') {
      disconnectStream();
      return;
    }

    // Reconcile tracked/terminal QA session sets against fresh runners.active snapshot
    const activeIds = new Set(
      (Array.isArray(appState.runners?.active) ? appState.runners.active : [])
        .map((s) => String(s?.id || '').trim())
        .filter(Boolean)
    );
    for (const id of activeIds) seenInRunnersActiveIds.add(id);
    for (const id of [...terminalQaSessionIds]) {
      if (!activeIds.has(id)) terminalQaSessionIds.delete(id);
    }
    const trackedForSlug = activeQaSessionIdsByProject.get(slug);
    if (trackedForSlug) {
      for (const id of [...trackedForSlug]) {
        if (seenInRunnersActiveIds.has(id) && !activeIds.has(id)) {
          trackedForSlug.delete(id);
          seenInRunnersActiveIds.delete(id);
        }
      }
    }
    if (seenInRunnersActiveIds.size > 200) {
      for (const id of [...seenInRunnersActiveIds]) {
        if (!activeIds.has(id)) seenInRunnersActiveIds.delete(id);
      }
    }

    const dedicatedQaId = getDedicatedQaChannelId(slug);
    const itemIds = resolveQaStreamItemIds({
      projectSlug: slug,
      qaAgentItemId: dedicatedQaId,
      activeSessions: appState.runners?.active || [],
    });
    const nextKey = `${slug}:${itemIds.join(',')}`;
    const streamNeedsConnect = qaStreamKey !== nextKey || !qaStream || Boolean(qaStream.isClosed?.());

    if (streamNeedsConnect) {
      if (qaStream) {
        qaStream.close();
        qaStream = null;
      }
      qaStreamKey = nextKey;
      qaStream = connectMultiItemStream(itemIds, {
        onReconnect: () => {
          const cur = getState();
          if (cur.view === 'qa' && cur.project === slug) {
            refreshView({ slug, silent: true }).catch(() => {});
          }
        },
        session_update: ({ session }) => {
          if (!session || !isQaSession(session)) return;
          const sessProj = String(session.project || '').trim();
          if (sessProj && sessProj !== slug) return;

          const isLive = LIVE_SESSION_STATUSES.has(String(session.status || ''));
          trackQaSessionId(slug, session.id, isLive);

          const meta = session.metadata && typeof session.metadata === 'object' ? session.metadata : {};
          const verdict = meta.orchestration?.qaVerdict ? ` (${meta.orchestration.qaVerdict})` : '';
          const modeTag =
            meta.qa_mode === 'stage-qa' || meta.stage === 'qa' || meta.orchestration?.qaMode === 'stage_qa'
              ? 'Stage QA'
              : 'QA Session';
          pushLiveFeedEntry(slug, {
            sender: modeTag,
            kind: session.status === 'failed' ? 'error' : 'status',
            text: `${session.item_id ? `[${session.item_id}] ` : ''}Session ${session.status}${verdict}${session.error ? `: ${session.error}` : ''}`,
            at: session.updated_at || new Date().toISOString(),
          });

          const cur = getState();
          if (cur.view === 'qa' && cur.project === slug) {
            const nextLiveKey = `${slug}:${isProjectQaLiveRunning(slug, cur) ? '1' : '0'}`;
            const liveStateChanged = Boolean(
              lastRenderedLiveStateKey && nextLiveKey !== lastRenderedLiveStateKey
            );
            if (cur.qa.activeTab === 'agent' || liveStateChanged) render();
            if (['completed', 'failed', 'cancelled'].includes(session.status)) {
              refreshView({ slug, silent: true }).catch(() => {});
              onRunnersChanged().catch(() => {});
            }
          }
        },
        message: ({ message }) => {
          if (!message) return;
          const rawContent = String(message.content || '').trim();
          if (!rawContent) return;
          const cur = getState();
          const curDedicatedId = getDedicatedQaChannelId(slug);
          const msgItemId = String(message.item_id || '').trim().toUpperCase();

          const isDedicatedChannelMsg = Boolean(curDedicatedId && msgItemId === curDedicatedId);
          if (!isDedicatedChannelMsg) {
            const allowedStageQa = isStageQaTicketMessage({
              message,
              activeQaSessionIds: getActiveQaSessionIdSet(slug),
              activeSessions: cur.runners?.active || [],
              knownRunSessionIds: getKnownRunSessionIdSet(slug),
            });
            if (!allowedStageQa) return;
          }

          pushLiveFeedEntry(slug, {
            id: message.id,
            sender: message.sender_name || message.sender_type || 'QA Agent',
            kind: message.kind || 'text',
            text: rawContent,
            at: message.created_at || new Date().toISOString(),
          });
          if (cur.view === 'qa' && cur.project === slug && cur.qa.activeTab === 'agent') {
            render();
          }
        },
      });
    }

    if (syncRender && lastRenderedLiveStateKey) {
      const nextLiveKey = `${slug}:${isProjectQaLiveRunning(slug, appState) ? '1' : '0'}`;
      if (nextLiveKey !== lastRenderedLiveStateKey) {
        render();
      }
    }
  }

  async function refreshOverview() {
    try {
      const res = await api.getQaOverview();
      getQaState().overview = res;
      onChromeChanged();
      const cur = getState();
      if (cur.view === 'qa' && (cur.project === 'all' || cur.project === 'general')) {
        render();
      }
      return res;
    } catch {
      return null;
    }
  }

  async function refreshView({ slug = getState().project, silent = false } = {}) {
    const qa = getQaState();
    const targetSlug = String(slug || 'all').trim() || 'all';
    const seq = ++qa.seq;
    const isAllScope = targetSlug === 'all' || targetSlug === 'general';
    const hasCached = isAllScope ? Boolean(qa.overview) : Boolean(qa.byProject[targetSlug]);

    qa.error = '';
    if (!silent && !hasCached) {
      qa.loading = true;
      if (getState().view === 'qa') render();
    }

    try {
      if (isAllScope) {
        const overview = await api.getQaOverview();
        if (seq !== qa.seq) return;
        qa.overview = overview;
        qa.loading = false;
        onChromeChanged();
        if (getState().view === 'qa') render();
        return;
      }

      const [projectQa, overview] = await Promise.all([
        api.getProjectQa(targetSlug),
        api.getQaOverview().catch(() => null),
      ]);
      if (seq !== qa.seq) return;
      qa.byProject[targetSlug] = projectQa;
      if (overview) qa.overview = overview;
      qa.loading = false;

      if (qa.tabInitForProject !== targetSlug) {
        const openCount = (Array.isArray(projectQa?.findings) ? projectQa.findings : []).filter(
          (f) => f && ACTIVE_FINDING_STATUSES.has(f.status)
        ).length;
        qa.activeTab = openCount > 0 ? 'findings' : 'tree';
        qa.tabInitForProject = targetSlug;
      }

      const mods = Array.isArray(projectQa?.state?.tree_snapshot?.modules)
        ? projectQa.state.tree_snapshot.modules
        : [];
      if (qa.expandedInitForProject !== targetSlug) {
        qa.expandedIds = new Set(mods.map((m) => m.nodeId || m.id).filter(Boolean));
        qa.expandedInitForProject = targetSlug;
        if (!qa.selectedNodeId && mods.length > 0) {
          const orderedFirst =
            buildFunctionalityTreeViewModel({
              treeSnapshot: projectQa?.state?.tree_snapshot || null,
            }).modules[0] || mods[0];
          const firstId = orderedFirst?.nodeId || orderedFirst?.id || '';
          if (firstId) {
            qa.selectedNodeId = firstId;
            qa.focusedNodeId = firstId;
          }
        }
      }

      onChromeChanged();
      const cur = getState();
      if (cur.view === 'qa' && cur.project === targetSlug) {
        render();
      }
    } catch (err) {
      if (seq !== qa.seq) return;
      qa.loading = false;
      qa.error = err?.message || 'Failed to load QA Workbench';
      if (getState().view === 'qa') render();
    }
  }

  function handleQaUpdated(ev) {
    const cur = getState();
    if (cur.view !== 'qa') {
      refreshOverview().catch(() => {});
      return;
    }
    const evSlug = String(ev?.projectSlug || '').trim();
    const isAll = cur.project === 'all' || cur.project === 'general';
    if (isAll || !evSlug || evSlug === cur.project) {
      refreshView({ slug: cur.project, silent: true }).catch(() => {});
    } else {
      refreshOverview().catch(() => {});
    }
  }

  function getNavBadgeCounts() {
    const appState = getState();
    return computeQaNavBadgeCount({
      overview: appState.qa.overview,
      activeProject: appState.project,
      activeSessions: appState.runners?.active || [],
    });
  }

  function render({ focusNodeId = '' } = {}) {
    const container = getContainer();
    if (!container) return;
    syncStream({ syncRender: false });

    const appState = getState();
    const qa = appState.qa;
    const doc = container.ownerDocument || (typeof document !== 'undefined' ? document : null);
    const activeEl = doc?.activeElement || null;

    let restoreSelector = '';
    let restoreStart = null;
    let restoreEnd = null;
    let restoreTreeNodeId = String(focusNodeId || '');

    const commentInputEl = container.querySelector?.('.qa-comment-input') || null;
    const preservedCommentDraft = commentInputEl ? commentInputEl.value : '';
    const preservedCommentNodeId =
      container.querySelector?.('.qa-comment-form input[name="nodeId"]')?.value ?? '';
    const filterPopoverWasOpen = Boolean(
      container.querySelector?.('[data-qa-filter-popover]')?.open
    );

    if (activeEl && container.contains?.(activeEl)) {
      if (!restoreTreeNodeId && activeEl.matches?.('[role="treeitem"][data-qa-node-id]')) {
        restoreTreeNodeId = activeEl.dataset?.qaNodeId || '';
      } else if (activeEl.matches?.('[data-qa-tree-search]')) {
        restoreSelector = '[data-qa-tree-search]';
      } else if (activeEl.matches?.('[data-qa-composer-input]')) {
        restoreSelector = '[data-qa-composer-input]';
      } else if (activeEl.matches?.('.qa-comment-input')) {
        restoreSelector = '.qa-comment-input';
      } else if (activeEl.matches?.('[data-qa-ticket-field]')) {
        const field = activeEl.dataset?.qaTicketField || '';
        if (field) restoreSelector = `[data-qa-ticket-field="${field}"]`;
      }
      if (restoreSelector) {
        restoreStart = activeEl.selectionStart ?? null;
        restoreEnd = activeEl.selectionEnd ?? null;
      }
    }

    const isAll = appState.project === 'all' || appState.project === 'general';
    const qaPluginsEnabled =
      qa.overview?.qaPluginsEnabled !== false && appState.config?.features?.qaPlugins !== false;

    if (isAll) {
      lastRenderedLiveStateKey = '';
      container.innerHTML = renderQaOverviewHtml({
        overview: qa.overview,
        runners: appState.runners,
        qaPluginsEnabled,
        loading: qa.loading,
        error: qa.error,
      });
    } else {
      const liveRunning = isProjectQaLiveRunning(appState.project, appState);
      lastRenderedLiveStateKey = `${appState.project}:${liveRunning ? '1' : '0'}`;
      const projectQa = qa.byProject[appState.project] || {
        project: (appState.projects || []).find((p) => p.slug === appState.project) || {
          slug: appState.project,
          name: appState.project,
        },
        qaPluginsEnabled,
        onboardingStatus: 'unconfigured',
        qaAgentItemId: getQaAgentItemId(appState.project),
        qaMessages: [],
        state: null,
        staleness: null,
        latestRun: null,
        runs: [],
        findings: [],
        comments: [],
      };
      container.innerHTML = renderProjectQaWorkbenchHtml({
        projectQa,
        uiState: {
          ...qa,
          projectSlug: appState.project,
          isLiveRunning: liveRunning,
        },
        runners: appState.runners,
        liveFeed: qa.liveFeedByProject[appState.project] || [],
        qaPluginsEnabled: projectQa.qaPluginsEnabled !== false && qaPluginsEnabled,
        loading: qa.loading,
        error: qa.error,
      });
    }

    if (filterPopoverWasOpen) {
      const nextPopover = container.querySelector?.('[data-qa-filter-popover]');
      if (nextPopover) nextPopover.open = true;
    }

    if (preservedCommentDraft) {
      const nextCommentInput = container.querySelector?.('.qa-comment-input');
      const nextCommentNodeId =
        container.querySelector?.('.qa-comment-form input[name="nodeId"]')?.value ?? '';
      if (nextCommentInput && !nextCommentInput.value && nextCommentNodeId === preservedCommentNodeId) {
        nextCommentInput.value = preservedCommentDraft;
      }
    }

    if (restoreTreeNodeId) {
      focusTreeNodeElement(container, restoreTreeNodeId);
    } else if (restoreSelector) {
      const nextActive = container.querySelector?.(restoreSelector);
      if (nextActive) {
        nextActive.focus?.();
        if (restoreStart !== null && restoreEnd !== null) {
          try {
            nextActive.setSelectionRange?.(restoreStart, restoreEnd);
          } catch {
            // Ignore selection error on non-text inputs (checkbox/select)
          }
        }
      }
    }

    bindQaWorkbenchEvents(container, {
      onMainTabChange: (tab) => {
        if (!['findings', 'tree', 'agent'].includes(tab)) return;
        qa.activeTab = tab;
        render();
      },
      onFindingsSegmentChange: (segment) => {
        qa.findingsSegment = segment || 'open';
        qa.selectedFindingId = '';
        render();
      },
      onSelectFinding: (findingId) => {
        qa.selectedFindingId = String(findingId || '');
        render();
      },
      onClearRunFilter: () => {
        qa.findingsRunFilter = '';
        qa.selectedFindingId = '';
        render();
      },
      onFilterRunFindings: (runId) => {
        const cleanRunId = String(runId || '').trim();
        qa.findingsRunFilter = cleanRunId;
        qa.activeTab = 'findings';
        const curSlug = getState().project;
        const allFindings = qa.byProject[curSlug]?.findings || [];
        let pickedSegment = 'open';
        for (const seg of ['open', 'ticketed', 'triaged']) {
          if (filterQaFindings(allFindings, { segment: seg, runId: cleanRunId }).length > 0) {
            pickedSegment = seg;
            break;
          }
        }
        qa.findingsSegment = pickedSegment;
        qa.selectedFindingId = '';
        render();
      },
      onFocusFinding: (findingId) => {
        const cleanId = String(findingId || '').trim();
        if (!cleanId) return;
        const curSlug = getState().project;
        const allFindings = qa.byProject[curSlug]?.findings || [];
        const match = allFindings.find((f) => f && f.id === cleanId);
        qa.findingsRunFilter = '';
        if (match) {
          qa.findingsSegment = classifyFindingSegment(match);
        }
        qa.selectedFindingId = cleanId;
        qa.activeTab = 'findings';
        render();
      },
      onTicketDraftChange: (findingId, field, value) => {
        const cleanId = String(findingId || '').trim();
        if (!cleanId || !field) return;
        const curSlug = getState().project;
        const allFindings = qa.byProject[curSlug]?.findings || [];
        const match = allFindings.find((f) => f && f.id === cleanId);
        const existing = qa.ticketDraftsByFinding[cleanId] || computeDefaultTicketDraft(match || {});
        qa.ticketDraftsByFinding[cleanId] = {
          ...existing,
          [field]: value,
        };
        if (field === 'dispatchNow') {
          render();
        }
      },
      onCreateFindingTicket: async ({
        findingId,
        title,
        priority,
        labels,
        note,
        dispatchNow,
        dispatchAction,
      }) => {
        const targetSlug = getState().project;
        if (!targetSlug || targetSlug === 'all' || targetSlug === 'general' || !findingId) return;
        try {
          const res = await api.triageQaFinding(targetSlug, findingId, {
            action: 'create_ticket',
            title,
            priority,
            labels,
            note,
            dispatchNow: Boolean(dispatchNow),
            dispatchAction: dispatchAction === 'plan' ? 'plan' : 'orchestrate',
          });
          delete qa.ticketDraftsByFinding[findingId];
          qa.findingsSegment = 'ticketed';
          qa.selectedFindingId = findingId;
          const itemId = res.item?.id || 'BUG';
          showToast(
            dispatchNow
              ? `Created & dispatched bug ticket ${itemId}`
              : `Created bug ticket ${itemId}`,
            'success'
          );
          const tasks = [
            onDataChanged().catch(() => {}),
            refreshView({ slug: targetSlug, silent: true }),
          ];
          if (dispatchNow) tasks.push(onRunnersChanged().catch(() => {}));
          await Promise.all(tasks);
        } catch (err) {
          showToast(err?.message || 'Failed to create bug ticket', 'error');
        }
      },
      onClearFilter: () => {
        qa.filter = 'all';
        render();
      },
      onClearSurfaceFilter: () => {
        qa.surfaceFilter = 'all';
        render();
      },
      onToggleAgentScope: () => {
        qa.agentScopeOpen = !qa.agentScopeOpen;
        render();
      },
      onRefresh: () => {
        refreshView({ silent: false })
          .then(() => showToast('QA Workbench refreshed'))
          .catch((err) => showToast(err?.message || 'QA refresh failed', 'error'));
      },
      onOpenProject: (slug) => {
        if (!slug) return;
        resetProjectSelection();
        onProjectSelected(slug);
      },
      onApplyTree: async (slug, mode) => {
        const targetSlug = slug || getState().project;
        if (!targetSlug || targetSlug === 'all' || targetSlug === 'general') return;
        try {
          const res = await api.applyQaTree(targetSlug, { mode });
          const refLabel = res.item?.id || res.proposal?.id || mode;
          showToast(`Queued QA tree ${mode} (${refLabel})`, 'success');
          await Promise.all([
            onDataChanged().catch(() => {}),
            refreshView({ slug: getState().project, silent: true }),
          ]);
        } catch (err) {
          showToast(err?.message || 'Failed to apply QA tree update', 'error');
        }
      },
      onHuntProject: async (slug) => {
        const targetSlug = slug || getState().project;
        if (!targetSlug || targetSlug === 'all' || targetSlug === 'general') return;
        try {
          const res = await api.triggerQaBugHunt(targetSlug, {});
          if (res.session?.id) trackQaSessionId(targetSlug, res.session.id, true);
          pushLiveFeedEntry(targetSlug, {
            id: res.message?.id,
            sender: 'You',
            kind: 'status',
            text: `Dispatched Bug Hunt sweep (${res.targetItemId || getQaAgentItemId(targetSlug) || 'QA'})`,
          });
          if (getState().project === targetSlug) getQaState().activeTab = 'agent';
          showToast(`Bug Hunt dispatched for ${targetSlug}`, 'success');
          render();
          onRunnersChanged().catch(() => {});
        } catch (err) {
          showToast(err?.message || 'Failed to dispatch Bug Hunt', 'error');
        }
      },
      onHuntModule: async (moduleId) => {
        const targetSlug = getState().project;
        if (!targetSlug || targetSlug === 'all' || targetSlug === 'general' || !moduleId) return;
        try {
          const res = await api.triggerQaBugHunt(targetSlug, {
            modules: [moduleId],
            lenses: getQaState().composerLenses,
          });
          if (res.session?.id) trackQaSessionId(targetSlug, res.session.id, true);
          pushLiveFeedEntry(targetSlug, {
            id: res.message?.id,
            sender: 'You',
            kind: 'status',
            text: `Dispatched module-scoped Bug Hunt for module "${moduleId}"`,
          });
          getQaState().activeTab = 'agent';
          showToast(`Hunting module "${moduleId}"`, 'success');
          render();
          onRunnersChanged().catch(() => {});
        } catch (err) {
          showToast(err?.message || 'Failed to dispatch module Bug Hunt', 'error');
        }
      },
      onHuntFeature: async (scopeNodeId) => {
        const targetSlug = getState().project;
        if (!targetSlug || targetSlug === 'all' || targetSlug === 'general' || !scopeNodeId) return;
        try {
          const res = await api.triggerQaBugHunt(targetSlug, {
            scopeNodeIds: [scopeNodeId],
            lenses: getQaState().composerLenses,
          });
          if (res.session?.id) trackQaSessionId(targetSlug, res.session.id, true);
          pushLiveFeedEntry(targetSlug, {
            id: res.message?.id,
            sender: 'You',
            kind: 'status',
            text: `Dispatched feature-scoped Bug Hunt for "${scopeNodeId}"`,
          });
          getQaState().activeTab = 'agent';
          showToast(`Hunting feature "${scopeNodeId}"`, 'success');
          render();
          onRunnersChanged().catch(() => {});
        } catch (err) {
          showToast(err?.message || 'Failed to dispatch feature Bug Hunt', 'error');
        }
      },
      onDeepenModule: async ({ moduleId = '', unmappedPaths = null, note = '' } = {}) => {
        const targetSlug = getState().project;
        if (!targetSlug || targetSlug === 'all' || targetSlug === 'general') return;
        const cleanMod = String(moduleId || '').trim();
        const cleanPaths = Array.isArray(unmappedPaths)
          ? [...new Set(unmappedPaths.map((p) => String(p || '').trim()).filter(Boolean))].slice(0, 40)
          : [];
        if (!cleanMod && cleanPaths.length === 0) return;
        try {
          const payload = {
            mode: 'deepen_module',
            ...(cleanMod ? { moduleId: cleanMod } : {}),
            ...(cleanPaths.length > 0 ? { unmappedPaths: cleanPaths } : {}),
            ...(note ? { note: String(note).slice(0, 500) } : {}),
          };
          const res = await api.applyQaTree(targetSlug, payload);
          const refLabel = res.item?.id || res.proposal?.id || cleanMod || cleanPaths[0];
          showToast(`Queued deepen_module PR (${refLabel})`, 'success');
          await Promise.all([
            onDataChanged().catch(() => {}),
            refreshView({ slug: getState().project, silent: true }),
          ]);
        } catch (err) {
          showToast(err?.message || 'Failed to queue deepen_module update', 'error');
        }
      },
      onToggleBlindSpots: () => {
        qa.blindSpotsOpen = !qa.blindSpotsOpen;
        render();
      },
      onCoverBlindSpots: async (slug) => {
        const targetSlug = slug || getState().project;
        if (!targetSlug || targetSlug === 'all' || targetSlug === 'general') return;
        const completeness = qa.byProject[targetSlug]?.state?.tree_snapshot?.completeness || null;
        const pathSet = new Set();
        const addPath = (raw) => {
          if (typeof raw !== 'string') return;
          const clean = raw.trim();
          if (
            !clean ||
            clean.includes('\0') ||
            /[\r\n]/.test(clean) ||
            clean.startsWith('/') ||
            clean.startsWith('\\') ||
            clean.startsWith('~') ||
            /^[A-Za-z]:/.test(clean)
          ) {
            return;
          }
          const parts = clean.replace(/\\/g, '/').split('/');
          if (parts.some((seg) => seg === '..')) return;
          const normalized = parts.filter((seg) => seg !== '' && seg !== '.').join('/');
          if (!normalized || normalized.length > 300) return;
          if (pathSet.size < 40) pathSet.add(normalized);
        };
        for (const p of Array.isArray(completeness?.unmappedFiles) ? completeness.unmappedFiles : []) addPath(p);
        for (const u of Array.isArray(completeness?.uncoveredUiSurfaces) ? completeness.uncoveredUiSurfaces : []) addPath(u?.file);
        for (const r of Array.isArray(completeness?.uncoveredRoutes) ? completeness.uncoveredRoutes : []) addPath(r?.file);
        for (const c of Array.isArray(completeness?.uncoveredCliAndMcp) ? completeness.uncoveredCliAndMcp : []) addPath(c?.file);
        const firstShallowMod = String(completeness?.shallowCatchAllModules?.[0]?.moduleId || '').trim();
        const unmappedPaths = [...pathSet];
        try {
          const payload =
            firstShallowMod || unmappedPaths.length > 0
              ? {
                  mode: 'deepen_module',
                  ...(firstShallowMod ? { moduleId: firstShallowMod } : {}),
                  ...(unmappedPaths.length > 0 ? { unmappedPaths } : {}),
                  note: `Cover ${Number(completeness?.blindSpotCount || unmappedPaths.length || 1)} behavioral blind spot(s) across UI, routes, CLI/MCP, and shallow modules.`,
                }
              : {
                  mode: 'refresh',
                  note: 'Cover remaining behavioral blind spots in .handoff/qa.json.',
                };
          const res = await api.applyQaTree(targetSlug, payload);
          const refLabel = res.item?.id || res.proposal?.id || payload.mode;
          showToast(`Queued blind-spot coverage PR (${refLabel})`, 'success');
          await Promise.all([
            onDataChanged().catch(() => {}),
            refreshView({ slug: getState().project, silent: true }),
          ]);
        } catch (err) {
          showToast(err?.message || 'Failed to queue blind-spot coverage PR', 'error');
        }
      },
      onPrefillComment: (text) => {
        qa.activeTab = 'tree';
        render();
        const inputEl = getContainer()?.querySelector?.('.qa-comment-input');
        if (inputEl) {
          inputEl.value = String(text || '');
          inputEl.focus?.();
        }
      },
      onViewModeChange: (mode) => {
        qa.viewMode = mode === 'visual-map' ? 'visual-map' : 'outline';
        render();
      },
      onSurfaceFilterChange: (surfaceId) => {
        qa.surfaceFilter = surfaceId || 'all';
        render();
      },
      onExpandAll: () => {
        const curSlug = getState().project;
        const mods = Array.isArray(qa.byProject[curSlug]?.state?.tree_snapshot?.modules)
          ? qa.byProject[curSlug].state.tree_snapshot.modules
          : [];
        const next = new Set();
        for (const mod of mods) {
          const modNodeId = mod.nodeId || mod.id;
          if (modNodeId) next.add(modNodeId);
          for (const feat of Array.isArray(mod.features) ? mod.features : []) {
            const featNodeId = feat.nodeId || (mod.id && feat.id ? `${mod.id}/${feat.id}` : '');
            if (featNodeId) next.add(featNodeId);
          }
        }
        qa.expandedIds = next;
        render();
      },
      onCollapseAll: () => {
        qa.expandedIds = new Set();
        render();
      },
      onSelectNode: (nodeId, { preserveFocus = false } = {}) => {
        qa.selectedNodeId = nodeId;
        qa.focusedNodeId = nodeId;
        render({ focusNodeId: preserveFocus ? nodeId : '' });
      },
      onToggleNode: (nodeId) => {
        if (qa.expandedIds.has(nodeId)) qa.expandedIds.delete(nodeId);
        else qa.expandedIds.add(nodeId);
        qa.focusedNodeId = nodeId;
        render();
      },
      onCommentNode: (nodeId) => {
        qa.selectedNodeId = nodeId;
        qa.focusedNodeId = nodeId;
        qa.activeTab = 'tree';
        render();
        getContainer()?.querySelector?.('.qa-comment-input')?.focus?.();
      },
      onSearchChange: (q) => {
        qa.search = q;
        render();
      },
      onFilterChange: (filterId) => {
        qa.filter = filterId || 'all';
        render();
      },
      onTreeKeydown: (nodeId, key) => {
        const curSlug = getState().project;
        const projectQa = qa.byProject[curSlug];
        if (!projectQa) return;
        const vm = buildFunctionalityTreeViewModel({
          treeSnapshot: projectQa.state?.tree_snapshot || null,
          staleness: projectQa.staleness,
          findings: projectQa.findings || [],
          comments: projectQa.comments || [],
          danglingCodePaths: projectQa.state?.dangling_code_paths || [],
          latestRun: projectQa.latestRun || null,
          runs: projectQa.runs || [],
          state: projectQa.state || null,
          query: qa.search,
          filter: qa.filter,
          surface: qa.surfaceFilter,
        });
        const visible = flattenVisibleTreeNodes(vm.modules, qa.expandedIds);
        const act = resolveTreeKeyAction(visible, nodeId, key);
        if (!act.handled) return;
        if (act.expandNodeId) qa.expandedIds.add(act.expandNodeId);
        if (act.collapseNodeId) qa.expandedIds.delete(act.collapseNodeId);
        if (Array.isArray(act.expandNodeIds)) {
          for (const id of act.expandNodeIds) qa.expandedIds.add(id);
        }
        if (act.focusNodeId) {
          qa.focusedNodeId = act.focusNodeId;
          qa.selectedNodeId = act.focusNodeId;
        }
        render({ focusNodeId: qa.focusedNodeId });
      },
      onJumpToNode: (nodeId) => {
        if (!nodeId) return;
        const parts = String(nodeId).split('/');
        if (parts.length >= 2) qa.expandedIds.add(parts[0]);
        if (parts.length >= 3) qa.expandedIds.add(`${parts[0]}/${parts[1]}`);
        qa.selectedNodeId = nodeId;
        qa.focusedNodeId = nodeId;
        qa.activeTab = 'tree';
        render({ focusNodeId: nodeId });
      },
      onOpenItem: (itemId) => {
        if (!itemId) return;
        onOpenItem(itemId);
      },
      onCreateComment: async ({ nodeId, nodePath, comment }) => {
        const targetSlug = getState().project;
        if (!targetSlug || targetSlug === 'all' || targetSlug === 'general') return;
        try {
          await api.createQaComment(targetSlug, { nodeId, nodePath, comment });
          const inputEl = getContainer()?.querySelector?.('.qa-comment-input');
          if (inputEl) inputEl.value = '';
          showToast('Tree comment pinned', 'success');
          await refreshView({ slug: targetSlug, silent: true });
        } catch (err) {
          showToast(err?.message || 'Failed to add comment', 'error');
        }
      },
      onDeleteComment: async (commentId) => {
        const targetSlug = getState().project;
        if (!targetSlug || !commentId) return;
        try {
          await api.deleteQaComment(targetSlug, commentId);
          showToast('Comment removed');
          await refreshView({ slug: targetSlug, silent: true });
        } catch (err) {
          showToast(err?.message || 'Failed to remove comment', 'error');
        }
      },
      onTriageFinding: async (findingId, action) => {
        const targetSlug = getState().project;
        if (!targetSlug || !findingId || !action) return;
        try {
          const res = await api.triageQaFinding(targetSlug, findingId, { action });
          if (res.session?.id) trackQaSessionId(targetSlug, res.session.id, true);
          if (action === 'create_ticket' && res.item?.id) {
            qa.findingsSegment = 'ticketed';
            qa.selectedFindingId = findingId;
            showToast(`Created bug ticket ${res.item.id}`, 'success');
          } else if (action === 'mark_intended_behavior') {
            qa.findingsSegment = 'triaged';
            qa.selectedFindingId = findingId;
            showToast('Marked as intended behavior & pinned tree comment', 'success');
          } else if (action === 'dismiss') {
            qa.findingsSegment = 'triaged';
            qa.selectedFindingId = findingId;
            showToast('Finding dismissed');
          } else if (action === 'reopen') {
            qa.findingsSegment = 'open';
            qa.selectedFindingId = findingId;
            showToast('Finding reopened');
          } else if (action === 'reverify') {
            qa.activeTab = 'agent';
            showToast('Queued module re-verification sweep', 'success');
          } else {
            showToast(`Finding updated (${action})`);
          }
          await Promise.all([
            onDataChanged().catch(() => {}),
            refreshView({ slug: targetSlug, silent: true }),
          ]);
        } catch (err) {
          showToast(err?.message || 'Finding triage failed', 'error');
        }
      },
      onToggleComposerModule: (moduleId) => {
        if (!moduleId) return;
        const set = new Set(qa.composerModules);
        if (set.has(moduleId)) set.delete(moduleId);
        else set.add(moduleId);
        qa.composerModules = [...set];
        render();
      },
      onToggleComposerLens: (lensId) => {
        if (!lensId) return;
        const set = new Set(qa.composerLenses);
        if (set.has(lensId)) set.delete(lensId);
        else set.add(lensId);
        qa.composerLenses = [...set];
        render();
      },
      onComposerInput: (text) => {
        qa.composerText = text;
      },
      onSubmitComposer: async ({ prompt }) => {
        const targetSlug = getState().project;
        if (!targetSlug || targetSlug === 'all' || targetSlug === 'general') return;
        try {
          const res = await api.triggerQaBugHunt(targetSlug, {
            modules: qa.composerModules,
            lenses: qa.composerLenses,
            prompt,
          });
          if (res.session?.id) trackQaSessionId(targetSlug, res.session.id, true);
          pushLiveFeedEntry(targetSlug, {
            id: res.message?.id,
            sender: 'You',
            kind: 'text',
            text: prompt || `Run QA sweep (${qa.composerModules.join(', ') || 'all modules'})`,
          });
          qa.composerText = '';
          showToast('QA check dispatched', 'success');
          render();
          onRunnersChanged().catch(() => {});
        } catch (err) {
          showToast(err?.message || 'Failed to dispatch QA check', 'error');
        }
      },
    });
  }

  return {
    render,
    refreshOverview,
    refreshView,
    syncStream,
    disconnectStream,
    reconnectStreamIfClosed,
    resetProjectSelection,
    handleQaUpdated,
    getNavBadgeCounts,
  };
}

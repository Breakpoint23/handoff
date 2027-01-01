/**
 * Reusable Split Chat Pane Controller (FEAT-067 — Chat-First Studio Part 3).
 *
 * Powers Pane 2 in side-by-side Split Chat using template#chatPaneTemplate
 * with data-pane-role selectors (zero duplicate DOM IDs, strict CSP).
 * Reuses chat-scroll.js, chat-activity.js, chat-picker.js, chat-workbench.js,
 * and chat-approvals-ui.js with fully injectable dependencies for unit testing.
 */

import { isDesktopChatSplit } from './chat-workspace.js';
import { escapeHtml, defaultActionLabel } from './minimal-views.js';
import { renderIcon } from './icons.js';
import { createChatPickerController } from './chat-picker.js';
import {
  createScrollController as defaultCreateScrollController,
  captureScrollAnchor,
  restoreScrollAnchor,
  patchTimelineChildren,
} from './chat-scroll.js';
import {
  createActivityExpandState,
  resetActivityExpandState,
  isActivityGroupExpanded,
  isActivityStepExpanded,
  isInterAgentMessage,
  extractLiveThoughtExcerpt,
  groupTimelineEntries,
  renderActivityGroupHtml,
  renderInterAgentMessageCardHtml,
  bindChatActivityEvents,
} from './chat-activity.js';
import {
  getDefaultChatAction,
  normalizeChatAction,
  getComposerModeMeta,
  getChatInputPlaceholder,
  renderModePopoverOptionsHtml,
  renderLiveSubagentsBarHtml,
  renderChatMessageMetaHtml,
  renderDrawerHeaderSummaryHtml,
} from './chat-workbench.js';
import {
  DEFAULT_PIPELINE_PROFILE,
  normalizePipelineProfile,
} from './approvals.js';
import {
  renderCompactApprovalCardHtml,
  renderPendingApprovalsStripHtml,
  getApprovalRenderKey,
  shouldInspectApprovalCardTarget,
} from './chat-approvals-ui.js';
import { extractCanvasArtifactFromBlock } from './canvas-sheet.js';

export const SPLIT_CANVAS_TUCK_BREAKPOINT_PX = 1500;

export function isSplitChatEligible({
  view,
  isCompactViewport,
  isDocked,
  hasActiveItem,
} = {}) {
  return (
    isDesktopChatSplit({ view, isCompactViewport }) &&
    Boolean(isDocked) &&
    Boolean(hasActiveItem)
  );
}

export function computeSplitCanvasMode({
  splitOpen = false,
  canvasOpen = false,
  viewportWidth = SPLIT_CANVAS_TUCK_BREAKPOINT_PX,
} = {}) {
  if (!splitOpen) {
    return { mode: 'single', tuckSplitPane: false };
  }
  const width = Number(viewportWidth);
  const narrowForThreePanes =
    Number.isFinite(width) && width > 0 && width < SPLIT_CANVAS_TUCK_BREAKPOINT_PX;
  if (canvasOpen && narrowForThreePanes) {
    return { mode: 'canvas-over-split', tuckSplitPane: true };
  }
  return { mode: 'side-by-side', tuckSplitPane: false };
}

export function resolveSidebarClickForSplit({
  clickedId = '',
  pane1Id = '',
  pane2Id = '',
  splitOpen = false,
} = {}) {
  const cleanClicked = String(clickedId || '').trim().toUpperCase();
  const cleanPane1 = String(pane1Id || '').trim().toUpperCase();
  const cleanPane2 = String(pane2Id || '').trim().toUpperCase();
  if (!splitOpen || !cleanClicked) {
    return { action: 'open-pane1' };
  }
  if (cleanPane2 && cleanClicked === cleanPane2) {
    return { action: 'focus-pane2' };
  }
  if (cleanPane1 && cleanClicked === cleanPane1) {
    return { action: 'focus-pane1' };
  }
  return { action: 'open-pane1' };
}

function isAgentItem(item, fallbackId = '') {
  if (item) return item.type === 'agent';
  return /^AGENT-/i.test(String(fallbackId || ''));
}

function mergeMessages(existing, fetched) {
  const map = new Map();
  const fetchedList = Array.isArray(fetched) ? fetched : [];
  let minFetchedId = Infinity;
  let maxFetchedId = -Infinity;
  for (const m of fetchedList) {
    const id = Number(m.id);
    if (id < minFetchedId) minFetchedId = id;
    if (id > maxFetchedId) maxFetchedId = id;
  }
  for (const m of existing || []) {
    const id = Number(m.id);
    if (!Number.isFinite(minFetchedId) || id < minFetchedId || id > maxFetchedId) {
      map.set(id, { ...m, id });
    }
  }
  for (const m of fetchedList) {
    const id = Number(m.id);
    map.set(id, { ...m, id });
  }
  return Array.from(map.values()).sort((a, b) => a.id - b.id);
}

function buildActivityGroupSig(entry, expandState) {
  const stepParts = (entry.steps || []).map((s) => {
    const status = s.status || '';
    const expanded = isActivityStepExpanded(expandState, s.id) ? '1' : '0';
    const subLen = s.kind === 'subagent' ? String(s.summary || '').length : '';
    return `${s.id}:${status}:${expanded}:${subLen}`;
  });
  const liveThought = entry.liveThought
    ? `${entry.liveThought.thoughtId || ''}:${String(entry.liveThought.text || '').length}`
    : '';
  return [
    entry.id || '',
    entry.isLive ? '1' : '0',
    isActivityGroupExpanded(expandState, entry.id) ? '1' : '0',
    entry.errorCount || 0,
    entry.durationMs || 0,
    entry.activeStep?.id || '',
    liveThought,
    stepParts.join('|'),
  ].join('\u001f');
}

function buildMessageSig(msg, { isAgent = false, liveDispatchSession = null } = {}) {
  const directDispatchRes = msg?.metadata?.direct_dispatch ? msg?.metadata?.resolution : null;
  return [
    msg?.id != null ? String(msg.id) : '',
    String(msg?.kind || ''),
    String(msg?.sender_type || ''),
    String(msg?.sender_name || ''),
    String(msg?.content || ''),
    String(msg?.metadata?.action || ''),
    String(msg?.metadata?.harness || ''),
    String(msg?.metadata?.model || ''),
    String(msg?.metadata?.duration_ms || ''),
    String(msg?.metadata?.usage?.total_tokens || ''),
    String(msg?.metadata?.bus_kind || ''),
    String(msg?.metadata?.source_item_id || ''),
    String(msg?.metadata?.target_item_id || ''),
    String(msg?.metadata?.hop_count ?? ''),
    String(msg?.metadata?.correlation_id || ''),
    directDispatchRes?.target_item_id || '',
    liveDispatchSession ? `${liveDispatchSession.id}:${liveDispatchSession.status}` : '',
    isAgent ? '1' : '0',
  ].join('\u001f');
}

function defaultFormatCompact(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(v));
}

function defaultFormatDuration(ms) {
  const numeric = Number(ms || 0);
  if (!Number.isFinite(numeric) || numeric <= 0) return '';
  if (numeric < 1000) return '<1s';
  const sec = Math.max(1, Math.round(numeric / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m}m ${s}s` : `${m}m`;
}

function defaultRenderMarkdown(md) {
  return `<p>${escapeHtml(String(md || '')).replace(/\n/g, '<br />')}</p>`;
}

function queryRole(root, role) {
  return root?.querySelector?.(`[data-pane-role="${role}"]`) || null;
}

/**
 * Create a self-contained Chat Pane controller backed by template#chatPaneTemplate.
 */
export function createChatPaneController({
  hostEl,
  templateEl,
  api,
  getWorkspaceContext,
  resolveEntryBeforeOpen = null,
  renderMarkdown = defaultRenderMarkdown,
  hydrateVisualPreviews = null,
  bindMarkdownEvents = null,
  bindProposalActions = null,
  onOpenApprovalDetail = null,
  onOpenArtifact = null,
  onOpenItem = null,
  onThreadChanged = null,
  onChatUpdated = null,
  onCloseSplit = null,
  showToast = () => {},
  formatRelative = () => '',
  formatDuration = defaultFormatDuration,
  formatCompact = defaultFormatCompact,
  actionLabel = defaultActionLabel,
  createScrollController = defaultCreateScrollController,
  parseHtml = null,
  doc = typeof document !== 'undefined' ? document : null,
} = {}) {
  let mounted = false;
  let openSeq = 0;
  let focusFlashTimer = null;
  let unbindScroll = null;
  let docClickHandler = null;
  let pickerController = null;

  const expandState = createActivityExpandState();
  const scrollController = createScrollController({
    nearBottomPx: 80,
    smoothTimeoutMs: 650,
  });

  const paneState = {
    itemId: null,
    item: null,
    pickerVisible: true,
    messages: [],
    sessions: [],
    proposals: [],
    hasMoreMessages: false,
    loadingEarlier: false,
    streamingText: '',
    streamingAfterTool: false,
    liveThought: null,
    chatAction: 'orchestrate',
    chatPipelineProfile: DEFAULT_PIPELINE_PROFILE,
    sending: false,
  };

  let els = {};

  const getCtx = () => (typeof getWorkspaceContext === 'function' ? getWorkspaceContext() || {} : {});

  const findCachedItem = (id) => {
    if (!id) return null;
    const ctx = getCtx();
    return (
      (ctx.items || []).find((i) => i.id === id) ||
      (ctx.agents || []).find((a) => a.id === id) ||
      null
    );
  };

  const findActiveSessionById = (sessionId) => {
    if (!sessionId) return null;
    const ctx = getCtx();
    const pool = [
      ...(paneState.sessions || []),
      ...(ctx.runners?.active || []),
      ...(ctx.runners?.queued || []),
    ];
    return (
      pool.find(
        (s) =>
          s &&
          s.id === sessionId &&
          (s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval')
      ) || null
    );
  };

  const findProposalActiveSession = (prop, msg = null) => {
    const payload = prop?.payload || msg?.metadata?.payload || {};
    const resolution = payload.resolution || msg?.metadata?.resolution || null;
    if (!resolution?.dispatched_session_id) return null;
    return findActiveSessionById(resolution.dispatched_session_id);
  };

  const setModePopoverOpen = (open) => {
    if (!els.modePopover || !els.modePill) return;
    const next = Boolean(open);
    els.modePopover.classList.toggle('hidden', !next);
    els.modePill.setAttribute('aria-expanded', next ? 'true' : 'false');
    els.modePill.classList.toggle('popover-open', next);
  };

  const syncProfileSelect = () => {
    const sel = els.profileSelect;
    const isAgent = isAgentItem(paneState.item, paneState.itemId);
    paneState.chatPipelineProfile = normalizePipelineProfile(
      paneState.chatPipelineProfile,
      DEFAULT_PIPELINE_PROFILE
    );
    if (!sel) return;
    sel.classList?.toggle?.('hidden', isAgent);
    if (!isAgent) {
      sel.value = paneState.chatPipelineProfile;
    }
  };

  const setChatAction = (action) => {
    const isAgent = isAgentItem(paneState.item, paneState.itemId);
    const allowHandsOn = getCtx().features?.handsOnAgents !== false;
    const next = normalizeChatAction(action, isAgent, { allowHandsOn });
    paneState.chatAction = next;
    if (els.modePopover) {
      els.modePopover.innerHTML = renderModePopoverOptionsHtml({
        isAgent,
        activeAction: next,
        allowHandsOn,
        escapeHtml,
      });
    }
    const meta = getComposerModeMeta(next, isAgent, { allowHandsOn });
    if (els.modePillIcon) {
      els.modePillIcon.innerHTML = meta.iconName
        ? renderIcon(meta.iconName, { size: 14 })
        : escapeHtml(meta.icon);
    }
    if (els.modePillLabel) {
      els.modePillLabel.textContent = meta.short;
    }
    if (els.modePill) {
      els.modePill.classList.toggle('mode-orchestrate', !isAgent && next === 'orchestrate');
      els.modePill.classList.toggle(
        'mode-active',
        next !== 'message' && !(!isAgent && next === 'orchestrate')
      );
      els.modePill.title = `Mode: ${meta.label} — click to switch`;
    }
    if (els.input) {
      els.input.placeholder = getChatInputPlaceholder({
        action: next,
        isAgent,
        isWorkspaceAgent: Boolean(isAgent && paneState.item?.project === 'general'),
        allowHandsOn,
      });
    }
    syncProfileSelect();
    setModePopoverOpen(false);
  };

  const renderHeader = () => {
    if (!mounted) return;
    const item = paneState.item;
    if (!paneState.itemId) {
      if (els.threadId) {
        els.threadId.textContent = 'Split';
        els.threadId.classList.add('is-picker-chip');
      }
      if (els.title) {
        els.title.textContent = 'Pick a second chat';
        els.title.title = 'Pick a second chat';
      }
      if (els.summary) els.summary.innerHTML = '';
      els.swapBtn?.classList.add('hidden');
      return;
    }

    const isAgent = isAgentItem(item, paneState.itemId);
    const ctx = getCtx();
    const proj = (ctx.projects || []).find((p) => p.slug === item?.project) || null;
    if (els.threadId) {
      els.threadId.classList.remove('is-picker-chip');
      if (isAgent) {
        els.threadId.innerHTML = `${renderIcon('sparkles', { size: 12 })} Agent`;
      } else {
        els.threadId.textContent = item?.id || paneState.itemId;
      }
    }
    if (els.title) {
      const label = item?.title || paneState.itemId;
      els.title.textContent = label;
      els.title.title = label;
    }
    els.swapBtn?.classList.remove('hidden');

    if (els.summary) {
      if (!item) {
        els.summary.innerHTML = '';
      } else {
        let activeRunsCount = 0;
        let openItemsCount = 0;
        let projectName = '';
        if (isAgent) {
          const isWs = item.project === 'general';
          projectName = proj?.name || item.project;
          const scopeItems = isWs
            ? ctx.items || []
            : (ctx.items || []).filter((i) => i.project === item.project);
          openItemsCount = scopeItems.filter(
            (i) => i.status !== 'done' && i.status !== 'wont_fix'
          ).length;
          activeRunsCount = [
            ...(ctx.runners?.active || []),
            ...(ctx.runners?.queued || []),
          ].filter((s) => s.item_id !== item.id && (isWs || s.project === item.project)).length;
        }
        els.summary.innerHTML = renderDrawerHeaderSummaryHtml({
          item,
          isAgent,
          activeRunsCount,
          openItemsCount,
          projectName,
          defaultBranch: proj?.default_branch || '',
          sessions: paneState.sessions || [],
          escapeHtml,
        });
      }
    }
  };

  const renderPendingStrip = () => {
    if (!els.pendingStrip) return;
    const ctx = getCtx();
    const html = renderPendingApprovalsStripHtml(
      paneState.proposals,
      ctx.partitionCtx || {}
    );
    if (!html) {
      els.pendingStrip.innerHTML = '';
      els.pendingStrip.classList.add('hidden');
      return;
    }
    els.pendingStrip.innerHTML = html;
    els.pendingStrip.classList.remove('hidden');
  };

  const syncViewVisibility = () => {
    if (!mounted) return;
    const showPickerView = Boolean(paneState.pickerVisible || !paneState.itemId);
    els.pickerView?.classList.toggle('hidden', !showPickerView);
    els.chatView?.classList.toggle('hidden', showPickerView);
    els.pickerCancelBtn?.classList.toggle('hidden', !paneState.itemId);
    if (els.swapBtn) {
      els.swapBtn.classList.toggle('active', showPickerView && Boolean(paneState.itemId));
      els.swapBtn.setAttribute('aria-expanded', showPickerView ? 'true' : 'false');
    }
  };

  const upsertMessage = (msg) => {
    if (!msg || msg.id == null) return;
    const msgId = Number(msg.id);
    const normalized = { ...msg, id: msgId };
    const idx = paneState.messages.findIndex((m) => Number(m.id) === msgId);
    if (idx >= 0) {
      paneState.messages[idx] = normalized;
    } else {
      paneState.messages.push(normalized);
      paneState.messages.sort((a, b) => Number(a.id) - Number(b.id));
    }
  };

  const hydrateNodes = async (nodes, renderItemId) => {
    if (typeof hydrateVisualPreviews !== 'function' || !els.timeline || !nodes.length) return;
    for (const node of nodes) {
      if (!mounted || paneState.itemId !== renderItemId) return;
      if (!node || node.isConnected === false) continue;
      const startGen = scrollController.getUserScrollGen();
      const prevHeight = Number(node.offsetHeight || 0);
      const isAboveOrStraddlingTop =
        Number(node.offsetTop || 0) < Number(els.timeline.scrollTop || 0);
      const anchor =
        !scrollController.isAutoScroll() &&
        scrollController.getSmoothIntent() !== 'jump' &&
        isAboveOrStraddlingTop
          ? captureScrollAnchor(els.timeline, { excludeEl: node })
          : null;
      try {
        await hydrateVisualPreviews(node);
      } catch {
        continue;
      }
      if (!mounted || paneState.itemId !== renderItemId) return;
      if (scrollController.isAutoScroll()) {
        scrollController.followIfLatched(els.timeline);
      } else if (
        scrollController.getSmoothIntent() !== 'jump' &&
        scrollController.getUserScrollGen() === startGen &&
        isAboveOrStraddlingTop
      ) {
        const heightDelta = Number(node.offsetHeight || 0) - prevHeight;
        if (anchor || heightDelta !== 0) {
          scrollController.withProgrammaticUpdate(els.timeline, () => {
            const restored = anchor ? restoreScrollAnchor(els.timeline, anchor) : false;
            if (!restored && heightDelta !== 0) {
              els.timeline.scrollTop = Math.max(
                0,
                Number(els.timeline.scrollTop || 0) + heightDelta
              );
            }
            scrollController.syncScrollButton(els.timeline, els.scrollBottomBtn);
          });
        }
      }
    }
  };

  const renderChat = ({ forceScroll = false, preserveScroll = false } = {}) => {
    if (!mounted || !els.timeline) return;
    const ctx = getCtx();
    const { messages, sessions, proposals, hasMoreMessages, loadingEarlier } = paneState;
    const isAgent = isAgentItem(paneState.item, paneState.itemId);
    const activeCoord = sessions.find(
      (s) =>
        s &&
        !s.parent_session_id &&
        (s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval')
    );

    if (els.stopBtn) {
      if (activeCoord) {
        els.stopBtn.classList.remove('hidden');
        els.stopBtn.innerHTML = `${renderIcon('square', { size: 11 })} ${activeCoord.cancel_requested ? 'Force Stop' : 'Stop'}`;
        els.stopBtn.title = activeCoord.cancel_requested
          ? 'Click again to force-stop an unresponsive/orphaned run immediately'
          : 'Stop active agent run';
        els.stopBtn.dataset.sessionId = activeCoord.id;
      } else {
        els.stopBtn.classList.add('hidden');
        delete els.stopBtn.dataset.sessionId;
      }
    }

    const shouldFollow = Boolean(
      forceScroll || (!preserveScroll && scrollController.isAutoScroll())
    );

    const proposalMap = new Map(proposals.map((p) => [p.id, p]));
    const renderedProposalIds = new Set();
    const pendingProposals = proposals.filter((p) => p && p.status === 'pending');
    const seenKeys = new Map();
    const entries = [];
    const pushEntry = (baseKey, sig, html, { noAnchor = false } = {}) => {
      const cleanBase = String(baseKey || `entry:${entries.length}`);
      const count = (seenKeys.get(cleanBase) || 0) + 1;
      seenKeys.set(cleanBase, count);
      const key = count === 1 ? cleanBase : `${cleanBase}#${count}`;
      entries.push({ key, sig: String(sig ?? ''), html, noAnchor });
    };

    if (!messages.length && !pendingProposals.length && !paneState.liveThought) {
      pushEntry(
        `empty:${paneState.itemId || 'none'}`,
        `${isAgent ? 'agent' : 'item'}|${paneState.item?.title || ''}`,
        `
          <div class="chat-empty">
            <strong>${isAgent ? `${renderIcon('sparkles', { size: 14 })} ${escapeHtml(paneState.item?.title || 'Agent')}` : 'Start a live agent session'}</strong>
            <p>${isAgent ? 'Send a prompt below to run this agent alongside Pane 1.' : 'Pick a mode and send a message below to work on this thread.'}</p>
          </div>
        `
      );
    } else {
      if (hasMoreMessages) {
        pushEntry(
          'load-more',
          `loading:${loadingEarlier ? '1' : '0'}`,
          `
            <div class="chat-load-more-wrap">
              <button type="button" class="btn btn-ghost btn-xs chat-load-more-btn" data-pane-load-more="true" ${loadingEarlier ? 'disabled' : ''}>
                ${loadingEarlier ? 'Loading earlier messages…' : `${renderIcon('arrow-up', { size: 12 })} Load earlier messages`}
              </button>
            </div>
          `,
          { noAnchor: true }
        );
      }

      const activeSessionIds = new Set(
        sessions
          .filter((s) => s.status === 'running' || s.status === 'waiting_approval')
          .map((s) => s.id)
      );
      const activeDispatchedSessionIds = new Set(
        [
          ...activeSessionIds,
          ...sessions.filter((s) => s.status === 'queued').map((s) => s.id),
          ...(ctx.runners?.active || []).map((s) => s.id),
          ...(ctx.runners?.queued || []).map((s) => s.id),
        ].filter(Boolean)
      );

      const timelineEntries = groupTimelineEntries(messages, {
        activeSessionIds,
        activeDispatchedSessionIds,
        hasActiveSession: Boolean(
          activeCoord &&
            (activeCoord.status === 'running' || activeCoord.status === 'waiting_approval')
        ),
        isStreamingText: Boolean(paneState.streamingText && paneState.streamingAfterTool),
        liveThought: paneState.liveThought,
        proposalMap,
        viewMode: ctx.chatTraceMode || 'clean',
      });

      for (const entry of timelineEntries) {
        if (entry.type === 'activity_group') {
          pushEntry(
            `grp:${entry.id}`,
            buildActivityGroupSig(entry, expandState),
            renderActivityGroupHtml(entry, {
              expandState,
              escapeHtml,
              formatRelative,
              formatDuration,
              renderMarkdown,
            })
          );
          continue;
        }

        const m = entry.message;

        if (m.kind === 'approval_request') {
          const propId = m.metadata?.proposal_id;
          if (propId) renderedProposalIds.add(propId);
          const prop = propId ? proposalMap.get(propId) : null;
          const activeSession = findProposalActiveSession(prop, m);
          pushEntry(
            propId ? `prop:${propId}` : `msg:${m.id}`,
            getApprovalRenderKey(prop, m, activeSession),
            renderCompactApprovalCardHtml(prop, m, {
              harnessesCatalog: ctx.harnesses,
              activeSession,
              formatRelative,
            })
          );
          continue;
        }

        if (isInterAgentMessage(m)) {
          const { headerStatsHtml, tooltipText } = renderChatMessageMetaHtml(m, {
            isAgent,
            actionLabel,
            formatCompact,
            formatDuration,
            escapeHtml,
          });
          pushEntry(
            `msg:${m.id}`,
            buildMessageSig(m, { isAgent }),
            renderInterAgentMessageCardHtml(m, {
              escapeHtml,
              formatRelative,
              renderMarkdown,
              headerStatsHtml,
              tooltipText,
            })
          );
          continue;
        }

        const { headerTagHtml, headerStatsHtml, tooltipText } = renderChatMessageMetaHtml(m, {
          isAgent,
          actionLabel,
          formatCompact,
          formatDuration,
          escapeHtml,
        });

        const directDispatchRes = m.metadata?.direct_dispatch ? m.metadata?.resolution : null;
        const liveSess = directDispatchRes?.target_item_id
          ? findActiveSessionById(directDispatchRes.dispatched_session_id)
          : null;
        const directDispatchActionsHtml = directDispatchRes?.target_item_id
          ? `
            <div class="chat-approval-actions split-dispatch-actions">
              <button type="button" class="btn btn-ghost btn-xs" data-open-item="${escapeHtml(directDispatchRes.target_item_id)}">Open ${escapeHtml(directDispatchRes.target_item_id)}</button>
              ${
                liveSess
                  ? `<button type="button" class="btn btn-danger-ghost btn-xs" data-cancel-session="${escapeHtml(liveSess.id)}">${renderIcon('square', { size: 11 })} Stop Override</button>`
                  : ''
              }
            </div>
          `
          : '';

        pushEntry(
          `msg:${m.id}`,
          buildMessageSig(m, { isAgent, liveDispatchSession: liveSess }),
          `
            <div class="chat-msg sender-${escapeHtml(m.sender_type)}">
              <div class="chat-msg-header">
                <div class="chat-msg-header-left">
                  <span class="chat-sender">${escapeHtml(m.sender_name || m.sender_type)}</span>
                  ${headerTagHtml}
                </div>
                <div class="chat-msg-header-right">
                  ${headerStatsHtml}
                  <span class="chat-msg-time"${tooltipText ? ` title="${escapeHtml(tooltipText)}"` : ''}>${escapeHtml(formatRelative(m.created_at))}</span>
                </div>
              </div>
              <div class="chat-msg-body md-preview">${renderMarkdown(m.content || '')}</div>
              ${directDispatchActionsHtml}
            </div>
          `
        );
      }

      const unrenderedPending = pendingProposals
        .filter((p) => p.id && !renderedProposalIds.has(p.id))
        .reverse();
      for (const p of unrenderedPending) {
        const activeSession = findProposalActiveSession(p, null);
        pushEntry(
          `prop:${p.id}`,
          getApprovalRenderKey(p, null, activeSession),
          renderCompactApprovalCardHtml(p, null, {
            harnessesCatalog: ctx.harnesses,
            activeSession,
            formatRelative,
          })
        );
      }
    }

    const isJumping = scrollController.getSmoothIntent() === 'jump';
    const anchor = !shouldFollow && !isJumping ? captureScrollAnchor(els.timeline) : null;
    let patchResult = { touched: [], total: 0, removed: 0 };

    scrollController.withProgrammaticUpdate(els.timeline, () => {
      if (els.subagentsBar && els.subagentsList) {
        const liveSubHtml = renderLiveSubagentsBarHtml(sessions, {
          activeParentId: activeCoord?.id || null,
          escapeHtml,
        });
        if (liveSubHtml) {
          els.subagentsList.innerHTML = liveSubHtml;
          els.subagentsBar.classList.remove('hidden');
        } else {
          els.subagentsList.innerHTML = '';
          els.subagentsBar.classList.add('hidden');
        }
      }

      renderPendingStrip();

      if (els.streamingSender) {
        const streamLabel =
          activeCoord?.harness ||
          paneState.item?.chat_pref_harness ||
          paneState.item?.chat_harness ||
          ctx.defaultHarness ||
          'agy';
        els.streamingSender.innerHTML = `${renderIcon('sparkles', { size: 13 })} ${escapeHtml(streamLabel)}`;
      }
      if (els.streamingBubble && els.streamingContent) {
        if (paneState.streamingText) {
          els.streamingBubble.classList.remove('hidden');
          els.streamingContent.innerHTML = renderMarkdown(paneState.streamingText);
        } else {
          els.streamingBubble.classList.add('hidden');
          els.streamingContent.innerHTML = '';
        }
      }

      patchResult = patchTimelineChildren(
        els.timeline,
        entries,
        parseHtml ? { parseHtml } : undefined
      );

      if (forceScroll) {
        scrollController.scrollToBottomInstant(els.timeline);
      } else if (shouldFollow) {
        scrollController.followIfLatched(els.timeline);
      } else {
        if (scrollController.getSmoothIntent() !== 'jump') {
          restoreScrollAnchor(els.timeline, anchor);
        }
        scrollController.syncScrollButton(els.timeline, els.scrollBottomBtn);
      }
    });

    const visualNodes = [];
    for (const node of patchResult.touched) {
      const loadMoreBtn = node.querySelector?.('[data-pane-load-more]');
      if (loadMoreBtn) {
        loadMoreBtn.addEventListener('click', loadEarlierMessages);
      }
      bindProposalActions?.(node);
      bindChatActivityEvents(node, {
        expandState,
        onCopy: (ok) =>
          showToast(ok ? 'Command copied' : 'Unable to copy command', ok ? 'info' : 'error'),
      });
      if (node.querySelector?.('.md-visual-block')) {
        visualNodes.push(node);
      }
    }
    if (visualNodes.length > 0) {
      hydrateNodes(visualNodes, paneState.itemId);
    }

    renderHeader();
  };

  const loadEarlierMessages = async () => {
    if (!paneState.itemId || paneState.loadingEarlier || !paneState.hasMoreMessages) return;
    if (typeof api?.getItemMessages !== 'function') return;
    const oldest = paneState.messages[0];
    if (!oldest?.id) return;
    const targetId = paneState.itemId;
    paneState.loadingEarlier = true;
    renderChat({ preserveScroll: true });
    try {
      const res = await api.getItemMessages(targetId, { before: oldest.id, limit: 200 });
      if (!mounted || paneState.itemId !== targetId) return;
      const older = res?.messages || [];
      paneState.messages = mergeMessages(older, paneState.messages);
      paneState.hasMoreMessages = Boolean(res?.hasMore);
    } catch (err) {
      showToast(err?.message || 'Failed to load earlier messages', 'error');
    } finally {
      if (paneState.itemId === targetId) {
        paneState.loadingEarlier = false;
        renderChat({ preserveScroll: true });
      }
    }
  };

  const reloadThread = async ({ preserveScroll = true, forceScroll = false } = {}) => {
    if (!mounted || !paneState.itemId || typeof api?.getItemChat !== 'function') return null;
    const targetId = paneState.itemId;
    const data = await api.getItemChat(targetId);
    if (!mounted || paneState.itemId !== targetId) return null;
    const mergedMessages = mergeMessages(paneState.messages, data.messages || []);
    const totalMessages = Math.max(
      Number(data.totalMessages || data.item?.messages_count || 0),
      mergedMessages.length
    );
    paneState.item = data.item || paneState.item;
    paneState.messages = mergedMessages;
    paneState.sessions = data.sessions || [];
    paneState.proposals = data.proposals || [];
    paneState.hasMoreMessages = totalMessages > mergedMessages.length;
    paneState.loadingEarlier = false;
    renderChat({ forceScroll, preserveScroll });
    onChatUpdated?.();
    return data;
  };

  const showPicker = ({ initialQuery = '' } = {}) => {
    if (!mounted) return;
    paneState.pickerVisible = true;
    setModePopoverOpen(false);
    syncViewVisibility();
    renderHeader();
    pickerController?.open({ initialQuery });
  };

  const openThread = async (nextItemId, { forceScroll = true } = {}) => {
    if (!mounted || !nextItemId) return false;
    const cleanId = String(nextItemId).trim();
    if (!cleanId) return false;

    const seq = ++openSeq;
    const snapshot = {
      itemId: paneState.itemId,
      item: paneState.item,
      pickerVisible: paneState.pickerVisible,
      messages: paneState.messages,
      sessions: paneState.sessions,
      proposals: paneState.proposals,
      hasMoreMessages: paneState.hasMoreMessages,
      chatAction: paneState.chatAction,
      chatPipelineProfile: paneState.chatPipelineProfile,
    };

    const cached = findCachedItem(cleanId);
    const nextIsAgent = isAgentItem(cached, cleanId);

    paneState.itemId = cleanId;
    paneState.item = cached;
    paneState.pickerVisible = false;
    paneState.messages = [];
    paneState.sessions = [];
    paneState.proposals = [];
    paneState.hasMoreMessages = false;
    paneState.loadingEarlier = false;
    paneState.streamingText = '';
    paneState.streamingAfterTool = false;
    paneState.liveThought = null;
    paneState.chatPipelineProfile = normalizePipelineProfile(
      cached?.pipeline_profile ?? cached?.pipelineProfile,
      DEFAULT_PIPELINE_PROFILE
    );
    resetActivityExpandState(expandState);

    if (els.timeline) {
      scrollController.withProgrammaticUpdate(els.timeline, () => {
        els.timeline.innerHTML = '';
        els.timeline.scrollTop = 0;
      });
    }
    scrollController.reset(els.timeline, els.scrollBottomBtn);
    setChatAction(getDefaultChatAction(nextIsAgent));
    syncViewVisibility();
    renderHeader();
    renderPendingStrip();

    // Notify parent so multiplexed SSE upgrades before initial fetch completes
    onThreadChanged?.(cleanId, cached);

    try {
      const data = await api.getItemChat(cleanId);
      if (!mounted || seq !== openSeq || paneState.itemId !== cleanId) return false;
      const mergedMessages = mergeMessages(paneState.messages, data.messages || []);
      const totalMessages = Math.max(
        Number(data.totalMessages || data.item?.messages_count || 0),
        mergedMessages.length
      );
      paneState.item = data.item || paneState.item;
      paneState.messages = mergedMessages;
      paneState.sessions = data.sessions || [];
      paneState.proposals = data.proposals || [];
      paneState.hasMoreMessages = totalMessages > mergedMessages.length;
      paneState.loadingEarlier = false;
      paneState.chatPipelineProfile = normalizePipelineProfile(
        paneState.item?.pipeline_profile ?? paneState.item?.pipelineProfile,
        paneState.chatPipelineProfile
      );
      setChatAction(getDefaultChatAction(isAgentItem(paneState.item, cleanId)));
      renderChat({ forceScroll });
      onChatUpdated?.();
      return true;
    } catch (err) {
      if (!mounted || seq !== openSeq) return false;
      // Roll back cleanly so Pane 1 SSE is never left severed
      paneState.itemId = snapshot.itemId;
      paneState.item = snapshot.item;
      paneState.messages = snapshot.messages;
      paneState.sessions = snapshot.sessions;
      paneState.proposals = snapshot.proposals;
      paneState.hasMoreMessages = snapshot.hasMoreMessages;
      paneState.chatAction = snapshot.chatAction;
      paneState.chatPipelineProfile = snapshot.chatPipelineProfile;
      paneState.streamingText = '';
      paneState.streamingAfterTool = false;
      paneState.liveThought = null;

      onThreadChanged?.(snapshot.itemId, snapshot.item);
      if (snapshot.itemId) {
        paneState.pickerVisible = false;
        syncViewVisibility();
        setChatAction(snapshot.chatAction);
        renderChat({ preserveScroll: true });
      } else {
        syncProfileSelect();
        showPicker();
      }
      showToast(err?.message || 'Unable to open split chat thread', 'error');
      return false;
    }
  };

  const handleStreamEvent = (eventType, data = {}) => {
    if (!mounted || !paneState.itemId) return false;
    if (data && data.itemId) {
      if (String(data.itemId).trim().toUpperCase() !== String(paneState.itemId).trim().toUpperCase()) {
        return false;
      }
    }

    if (eventType === 'thought_delta') {
      const chunk = data.text || '';
      if (!chunk) return true;
      const incomingId = String(data.thoughtId || '');
      const incomingSessionId = String(data.sessionId || '');
      if (
        !paneState.liveThought ||
        (incomingId && paneState.liveThought.thoughtId && paneState.liveThought.thoughtId !== incomingId) ||
        (incomingSessionId &&
          paneState.liveThought.sessionId &&
          paneState.liveThought.sessionId !== incomingSessionId)
      ) {
        paneState.liveThought = {
          sessionId: incomingSessionId,
          thoughtId: incomingId,
          text: chunk,
          startedAt: Date.now(),
        };
      } else {
        paneState.liveThought.text += chunk;
        if (incomingId && !paneState.liveThought.thoughtId) {
          paneState.liveThought.thoughtId = incomingId;
        }
      }
      paneState.streamingAfterTool = false;

      const previewEl = els.timeline?.querySelector?.('[data-live-thought-preview]');
      const bodyEl = els.timeline?.querySelector?.('[data-live-thought-body]');
      if (previewEl) {
        scrollController.withProgrammaticUpdate(els.timeline, () => {
          previewEl.textContent = extractLiveThoughtExcerpt(paneState.liveThought.text);
          if (bodyEl) bodyEl.textContent = paneState.liveThought.text;
          scrollController.followIfLatched(els.timeline);
        });
      } else {
        renderChat();
      }
      return true;
    }

    if (eventType === 'delta') {
      const hadLiveThought = Boolean(paneState.liveThought);
      const wasStreamingAfterTool = Boolean(paneState.streamingAfterTool);
      const chunk = data.text || '';
      paneState.streamingText += chunk;
      if (chunk) {
        paneState.liveThought = null;
        paneState.streamingAfterTool = true;
      }
      if (
        (hadLiveThought || !wasStreamingAfterTool) &&
        paneState.streamingAfterTool &&
        els.timeline?.querySelector?.('.chat-activity-drawer.is-live')
      ) {
        renderChat();
        return true;
      }
      if (els.streamingBubble && els.streamingContent && els.timeline) {
        const isJumping = scrollController.getSmoothIntent() === 'jump';
        const anchor =
          !scrollController.isAutoScroll() && !isJumping
            ? captureScrollAnchor(els.timeline)
            : null;
        scrollController.withProgrammaticUpdate(els.timeline, () => {
          els.streamingBubble.classList.remove('hidden');
          els.streamingContent.innerHTML = renderMarkdown(paneState.streamingText);
          if (scrollController.isAutoScroll()) {
            scrollController.followIfLatched(els.timeline);
          } else {
            if (scrollController.getSmoothIntent() !== 'jump') {
              restoreScrollAnchor(els.timeline, anchor);
            }
            scrollController.syncScrollButton(els.timeline, els.scrollBottomBtn);
          }
        });
      }
      return true;
    }

    if (eventType === 'message' && data.message) {
      const msg = data.message;
      if (msg.sender_type === 'agent' && (msg.kind === 'text' || msg.kind === 'plan')) {
        paneState.streamingText = '';
        paneState.streamingAfterTool = false;
        paneState.liveThought = null;
      } else if (
        msg.kind === 'tool_call' ||
        msg.kind === 'tool_result' ||
        msg.kind === 'thought' ||
        msg.kind === 'subagent_event'
      ) {
        paneState.streamingAfterTool = false;
        paneState.liveThought = null;
      }
      upsertMessage(msg);
      renderChat();
      if (msg.kind === 'approval_request') {
        onChatUpdated?.();
      }
      return true;
    }

    if (eventType === 'session_update' && data.session) {
      const idx = paneState.sessions.findIndex((s) => s.id === data.session.id);
      if (idx >= 0) paneState.sessions[idx] = data.session;
      else paneState.sessions.unshift(data.session);
      if (
        data.session.status === 'completed' ||
        data.session.status === 'failed' ||
        data.session.status === 'cancelled'
      ) {
        paneState.streamingText = '';
        paneState.streamingAfterTool = false;
        paneState.liveThought = null;
      }
      renderChat();
      return true;
    }

    if (eventType === 'subagent_update' && data.session) {
      const idx = paneState.sessions.findIndex((s) => s.id === data.session.id);
      if (idx >= 0) paneState.sessions[idx] = data.session;
      else paneState.sessions.push(data.session);
      renderChat();
      return true;
    }

    if (eventType === 'proposal_update' && data.proposal) {
      const idx = paneState.proposals.findIndex((p) => p.id === data.proposal.id);
      if (idx >= 0) paneState.proposals[idx] = data.proposal;
      else paneState.proposals.unshift(data.proposal);
      renderChat();
      onChatUpdated?.();
      return true;
    }

    if (eventType === 'quota_alert') {
      if (data?.alert?.title) {
        showToast(data.alert.title, 'error');
      }
      return true;
    }

    return false;
  };

  const sendMessage = async () => {
    if (!mounted || !paneState.itemId || paneState.sending) return;
    const isAgent = isAgentItem(paneState.item, paneState.itemId);
    const text = String(els.input?.value || '').trim();
    if (!text && (paneState.chatAction === 'message' || isAgent)) {
      showToast(
        isAgent
          ? 'Type a message for the agent'
          : 'Type a message or pick Run Pipeline / Plan First / Quick Work',
        'error'
      );
      return;
    }

    const ctx = getCtx();
    const harness =
      paneState.item?.chat_pref_harness ||
      paneState.item?.chat_harness ||
      ctx.defaultHarness ||
      'agy';
    const model = paneState.item?.chat_model || '';
    const effort = paneState.item?.chat_effort || '';
    const allowHandsOn = ctx.features?.handsOnAgents !== false;
    const normalizedAction = normalizeChatAction(paneState.chatAction, isAgent, { allowHandsOn });
    const pipelineProfile = !isAgent
      ? normalizePipelineProfile(
          els.profileSelect?.value || paneState.chatPipelineProfile,
          DEFAULT_PIPELINE_PROFILE
        )
      : '';
    if (!isAgent) {
      paneState.chatPipelineProfile = pipelineProfile;
    }
    const payload = isAgent
      ? {
          action: normalizedAction,
          content: text,
          sandbox: normalizedAction !== 'work',
          harness,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
        }
      : {
          action: normalizedAction,
          content: text,
          harness,
          pipelineProfile,
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
        };

    paneState.sending = true;
    if (els.sendBtn) els.sendBtn.disabled = true;
    setModePopoverOpen(false);
    const sentId = paneState.itemId;
    try {
      const res = await api.sendItemMessage(sentId, payload);
      if (els.input) {
        els.input.value = '';
      }
      scrollController.setAutoScroll(true);
      if (mounted && paneState.itemId === sentId) {
        if (res?.message) upsertMessage(res.message);
        if (res?.session) {
          const idx = paneState.sessions.findIndex((s) => s.id === res.session.id);
          if (idx >= 0) paneState.sessions[idx] = res.session;
          else paneState.sessions.unshift(res.session);
        }
        renderChat({ forceScroll: true });
      }
      showToast(
        isAgent
          ? `Sent to ${paneState.item?.title || sentId} (${actionLabel(normalizedAction, { isAgent: true })})`
          : `Dispatched (${actionLabel(normalizedAction)})`,
        'success'
      );
      await reloadThread({ preserveScroll: false, forceScroll: true });
    } catch (err) {
      showToast(err?.message || 'Failed to send message', 'error');
    } finally {
      paneState.sending = false;
      if (els.sendBtn) els.sendBtn.disabled = false;
    }
  };

  const jumpToApprovalCard = (propId) => {
    if (!propId || !els.timeline) return;
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(propId)
        : String(propId).replace(/"/g, '\\"');
    const card =
      els.timeline.querySelector?.(`[data-approval-card="${escaped}"]`) ||
      els.timeline.querySelector?.(`[data-proposal-id="${escaped}"]`);
    if (!card) {
      onOpenApprovalDetail?.({ proposalId: propId, queueMode: false });
      return;
    }
    scrollController.jumpToElement(els.timeline, card);
    card.classList?.remove('is-jump-highlight');
    void card.offsetWidth;
    card.classList?.add('is-jump-highlight');
    setTimeout(() => card.classList?.remove('is-jump-highlight'), 1600);
  };

  const mount = () => {
    if (mounted) return true;
    if (!hostEl || !templateEl) return false;
    hostEl.innerHTML = '';
    const fragment = templateEl.content?.cloneNode?.(true);
    if (!fragment) return false;
    hostEl.appendChild(fragment);

    const root = queryRole(hostEl, 'root') || hostEl.firstElementChild;
    if (!root) return false;

    els = {
      root,
      header: queryRole(root, 'header'),
      threadId: queryRole(root, 'threadId'),
      title: queryRole(root, 'title'),
      summary: queryRole(root, 'summary'),
      swapBtn: queryRole(root, 'swapBtn'),
      closeBtn: queryRole(root, 'closeBtn'),
      pickerView: queryRole(root, 'pickerView'),
      pickerInput: queryRole(root, 'pickerInput'),
      pickerList: queryRole(root, 'pickerList'),
      pickerCancelBtn: queryRole(root, 'pickerCancelBtn'),
      chatView: queryRole(root, 'chatView'),
      subagentsBar: queryRole(root, 'subagentsBar'),
      subagentsList: queryRole(root, 'subagentsList'),
      pendingStrip: queryRole(root, 'pendingStrip'),
      timeline: queryRole(root, 'timeline'),
      scrollBottomBtn: queryRole(root, 'scrollBottomBtn'),
      streamingBubble: queryRole(root, 'streamingBubble'),
      streamingSender: queryRole(root, 'streamingSender'),
      streamingContent: queryRole(root, 'streamingContent'),
      composer: queryRole(root, 'composer'),
      modePopover: queryRole(root, 'modePopover'),
      modePill: queryRole(root, 'modePill'),
      modePillIcon: queryRole(root, 'modePillIcon'),
      modePillLabel: queryRole(root, 'modePillLabel'),
      profileSelect: queryRole(root, 'profileSelect'),
      input: queryRole(root, 'input'),
      stopBtn: queryRole(root, 'stopBtn'),
      sendBtn: queryRole(root, 'sendBtn'),
    };

    mounted = true;
    unbindScroll = scrollController.bind(els.timeline, els.scrollBottomBtn);
    if (typeof bindMarkdownEvents === 'function' && els.timeline) {
      bindMarkdownEvents(els.timeline);
    }

    pickerController = createChatPickerController({
      inputEl: els.pickerInput,
      listEl: els.pickerList,
      getData: () => {
        const ctx = getCtx();
        return {
          projects: ctx.projects || [],
          items: ctx.items || [],
          agents: ctx.agents || [],
          proposalsByItem: ctx.proposalsByItem || new Map(),
          partitionCtx: ctx.partitionCtx || {},
          getActivityTime: ctx.getActivityTime,
          activeItemId: paneState.itemId,
          activeProject: ctx.activeProject || 'all',
          disabledItemIds: ctx.pane1ItemId ? [ctx.pane1ItemId] : [],
          disabledLabel: 'Open in Pane 1',
        };
      },
      onSelect: async (entry) => {
        if (!entry?.id || entry.isDisabled) return;
        let targetId = entry.id;
        if (typeof resolveEntryBeforeOpen === 'function') {
          try {
            targetId = (await resolveEntryBeforeOpen(entry)) || entry.id;
          } catch (err) {
            showToast(err?.message || 'Unable to prepare selected chat', 'error');
            return;
          }
        }
        await openThread(targetId, { forceScroll: true });
      },
      onClose: () => {
        if (paneState.itemId) {
          paneState.pickerVisible = false;
          syncViewVisibility();
          renderHeader();
          els.input?.focus?.();
        } else {
          onCloseSplit?.();
        }
      },
    });
    pickerController.bindEvents();

    els.swapBtn?.addEventListener?.('click', () => {
      if (paneState.pickerVisible && paneState.itemId) {
        paneState.pickerVisible = false;
        syncViewVisibility();
        renderHeader();
        els.input?.focus?.();
      } else {
        showPicker();
      }
    });

    els.pickerCancelBtn?.addEventListener?.('click', () => {
      if (!paneState.itemId) {
        onCloseSplit?.();
        return;
      }
      paneState.pickerVisible = false;
      syncViewVisibility();
      renderHeader();
      els.input?.focus?.();
    });

    els.closeBtn?.addEventListener?.('click', () => {
      onCloseSplit?.();
    });

    els.scrollBottomBtn?.addEventListener?.('click', () => {
      scrollController.jumpToBottom(els.timeline);
    });

    els.pendingStrip?.addEventListener?.('click', (e) => {
      if (e.target?.closest?.('[data-review-all-approvals]')) {
        onOpenApprovalDetail?.({ queueMode: true });
        return;
      }
      const openBtn = e.target?.closest?.('[data-open-approval-detail]');
      if (openBtn) {
        onOpenApprovalDetail?.({
          proposalId: openBtn.dataset?.openApprovalDetail || '',
          queueMode: false,
        });
        return;
      }
      const jumpBtn = e.target?.closest?.('[data-jump-approval]');
      if (jumpBtn) {
        jumpToApprovalCard(jumpBtn.dataset?.jumpApproval || '');
      }
    });

    els.timeline?.addEventListener?.('click', (e) => {
      if (typeof onOpenArtifact === 'function') {
        const expandBtn = e.target?.closest?.('[data-vp-action="expand"]');
        if (expandBtn) {
          const block = expandBtn.closest?.('.md-visual-block');
          if (block) {
            const artifact = extractCanvasArtifactFromBlock(block);
            if (artifact && onOpenArtifact(artifact)) {
              e.preventDefault?.();
              e.stopPropagation?.();
              return;
            }
          }
        }
        const codeHeader = e.target?.closest?.(
          '.md-code-block:not(.md-visual-block) .md-code-header'
        );
        if (codeHeader && !e.target?.closest?.('button, a')) {
          const block = codeHeader.closest?.('.md-code-block');
          const artifact = block ? extractCanvasArtifactFromBlock(block) : null;
          if (artifact && onOpenArtifact(artifact)) {
            e.preventDefault?.();
            e.stopPropagation?.();
            return;
          }
        }
      }

      const openItemBtn = e.target?.closest?.('[data-open-item]');
      if (openItemBtn) {
        const targetId = openItemBtn.dataset?.openItem || '';
        if (targetId && typeof onOpenItem === 'function') {
          onOpenItem(targetId);
          return;
        }
      }

      const detailBtn = e.target?.closest?.('[data-open-approval-detail]');
      if (detailBtn) {
        onOpenApprovalDetail?.({
          proposalId: detailBtn.dataset?.openApprovalDetail || '',
          messageId: detailBtn.dataset?.approvalMsgId || '',
          queueMode: false,
        });
        return;
      }

      if (shouldInspectApprovalCardTarget(e.target)) {
        const card = e.target?.closest?.('.chat-approval-card');
        if (card) {
          onOpenApprovalDetail?.({
            proposalId: card.dataset?.proposalId || '',
            messageId: card.dataset?.approvalMsgId || '',
            queueMode: false,
          });
        }
      }
    });

    els.modePill?.addEventListener?.('click', (e) => {
      e.stopPropagation?.();
      const hidden = els.modePopover?.classList?.contains('hidden');
      setModePopoverOpen(Boolean(hidden));
    });

    els.modePopover?.addEventListener?.('click', (e) => {
      const btn = e.target?.closest?.('[data-chat-action]');
      if (!btn) return;
      setChatAction(btn.dataset?.chatAction);
      els.input?.focus?.();
    });

    els.profileSelect?.addEventListener?.('change', (e) => {
      paneState.chatPipelineProfile = normalizePipelineProfile(
        e?.target?.value ?? els.profileSelect?.value,
        DEFAULT_PIPELINE_PROFILE
      );
    });

    els.sendBtn?.addEventListener?.('click', () => {
      sendMessage();
    });

    els.input?.addEventListener?.('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault?.();
        sendMessage();
      }
    });

    els.stopBtn?.addEventListener?.('click', async () => {
      const sid = els.stopBtn?.dataset?.sessionId;
      if (!sid || els.stopBtn.disabled || typeof api?.cancelSession !== 'function') return;
      els.stopBtn.disabled = true;
      try {
        const res = await api.cancelSession(sid);
        showToast(res?.forced ? 'Session force-stopped' : 'Stop signal sent to runner', 'info');
        reloadThread({ preserveScroll: true }).catch(() => {});
      } catch (err) {
        showToast(err?.message || 'Failed to stop session', 'error');
      } finally {
        if (els.stopBtn) els.stopBtn.disabled = false;
      }
    });

    if (doc?.addEventListener) {
      docClickHandler = (e) => {
        if (els.modePopover && !els.modePopover.classList.contains('hidden')) {
          if (
            !e.target?.closest?.('[data-pane-role="modePopover"]') &&
            !e.target?.closest?.('[data-pane-role="modePill"]')
          ) {
            setModePopoverOpen(false);
          }
        }
      };
      doc.addEventListener('click', docClickHandler);
    }

    syncProfileSelect();
    syncViewVisibility();
    renderHeader();
    return true;
  };

  const unmount = () => {
    openSeq += 1;
    if (focusFlashTimer) {
      clearTimeout(focusFlashTimer);
      focusFlashTimer = null;
    }
    if (unbindScroll) {
      unbindScroll();
      unbindScroll = null;
    }
    if (docClickHandler && doc?.removeEventListener) {
      doc.removeEventListener('click', docClickHandler);
      docClickHandler = null;
    }
    pickerController?.reset?.();
    pickerController = null;
    resetActivityExpandState(expandState);

    paneState.itemId = null;
    paneState.item = null;
    paneState.pickerVisible = true;
    paneState.messages = [];
    paneState.sessions = [];
    paneState.proposals = [];
    paneState.hasMoreMessages = false;
    paneState.loadingEarlier = false;
    paneState.streamingText = '';
    paneState.streamingAfterTool = false;
    paneState.liveThought = null;
    paneState.chatPipelineProfile = DEFAULT_PIPELINE_PROFILE;
    paneState.sending = false;
    els = {};
    mounted = false;
    if (hostEl) {
      hostEl.innerHTML = '';
    }
  };

  const syncItemMeta = (freshItem) => {
    if (!mounted || !paneState.itemId) return;
    if (freshItem && freshItem.id === paneState.itemId) {
      paneState.item = freshItem;
      renderHeader();
    }
  };

  const refreshPicker = () => {
    if (!mounted || !paneState.pickerVisible) return;
    pickerController?.render?.();
  };

  const focus = () => {
    if (!mounted) return;
    if (paneState.pickerVisible || !paneState.itemId) {
      els.pickerInput?.focus?.();
    } else {
      els.input?.focus?.();
    }
    if (els.root?.classList) {
      els.root.classList.remove('is-focused');
      els.root.classList.add('is-focused');
      if (focusFlashTimer) clearTimeout(focusFlashTimer);
      focusFlashTimer = setTimeout(() => {
        focusFlashTimer = null;
        els.root?.classList?.remove('is-focused');
      }, 900);
    }
  };

  return {
    mount,
    unmount,
    destroy: unmount,
    showPicker,
    openThread,
    reloadThread,
    handleStreamEvent,
    getChatState: () => ({
      itemId: paneState.itemId,
      item: paneState.item,
      messages: paneState.messages,
      sessions: paneState.sessions,
      proposals: paneState.proposals,
      hasMoreMessages: paneState.hasMoreMessages,
    }),
    syncItemMeta,
    refreshPicker,
    focus,
    getItemId: () => paneState.itemId,
    isPickerVisible: () => Boolean(paneState.pickerVisible || !paneState.itemId),
    isMounted: () => mounted,
  };
}

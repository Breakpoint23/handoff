import {
  api,
  initApi,
  getServerHealth,
  setUnauthorizedHandler,
  connectGlobalStream,
  connectItemStream,
  connectMultiItemStream,
} from './api.js';
import { isSystemChannelItem } from './markdown-core.js';
import { escapeHtml, renderMarkdown, bindMarkdownEvents } from './markdown-preview.js';
import { renderIcon } from './modules/icons.js';
import {
  hydrateVisualPreviews,
  rethemeVisualPreviews,
} from './modules/visual-preview.js';
import {
  getHarnessInfo,
  getFastModelForHarness,
  getDefaultModelForHarness,
  getSupportedEffortsForHarness,
  getSelectedModelCapabilityNote,
  renderEffortPillsHtml,
  buildResumeCommand,
  resolveInitialChatSelection,
  populateHarnessSelect,
  populateModelSelect,
  renderDispatchModelOptionsHtml,
} from './modules/harness-picker.js';
import {
  formatQuotaStatusMeta,
  getQuotaHealthBadgeCount,
  getFailoverCandidates,
  renderQuotaAlertCardHtml,
  renderComposerQuotaBannerHtml,
  renderQuotaDashboardHtml,
  bindQuotaDashboardEvents,
  bindChatQuotaAlertEvents,
} from './modules/quota-dashboard.js';
import { createSecuritySettingsController } from './modules/security-settings.js';
import {
  createModelSettingsController,
  resolveUiEffectiveModel,
  resolveUiEffectiveEffort,
} from './modules/model-settings.js';
import { createRunnerPairingController } from './modules/runner-pairing.js';
import {
  writeInspectorOpenPreference,
  resolveInitialInspectorOpen,
  normalizeChatTraceMode,
  readChatTraceModePreference,
  writeChatTraceModePreference,
  getDefaultChatAction,
  normalizeChatAction,
  getComposerModeMeta,
  getChatInputPlaceholder,
  renderModePopoverOptionsHtml,
  formatShortModelName,
  formatHarnessModelPill,
  formatUsageBreakdownTitle,
  summarizeChatSessionsTelemetry,
  renderSessionHistoryHtml,
  renderLiveSubagentsBarHtml,
  renderSubagentHistoryHtml,
  renderInspectorTelemetrySummaryHtml,
  renderChatMessageMetaHtml,
  renderDrawerHeaderSummaryHtml,
  shouldHandleInspectorShortcut,
  parseAgentOverviewBody,
  extractApprovedPlanMarkdown,
  renderApprovedPlansDisclosureHtml,
} from './modules/chat-workbench.js';
import {
  defaultActionLabel,
  getItemLiveMeta,
  collectLiveNowEntries,
  renderLiveNowStripHtml,
  renderMinimalInboxRowHtml,
  renderQuickStatusSelectHtml,
  renderQuickDetailsButtonHtml,
  renderBoardCardHtml,
  renderListLiveIndicatorHtml,
  createRunnersPanelState,
  toggleRunnerExpanded,
  hasAttentionProjectMapping,
  resolveRunnersAccordionOpen,
  toggleRunnersAccordion,
  renderRunnerSummaryRowHtml,
  renderRunnersAccordionHtml,
} from './modules/minimal-views.js';
import {
  createTerminalController,
  renderTerminalAuditHtml,
  isTerminalToggleShortcut,
} from './terminal.js';
import {
  DEFAULT_PIPELINE_PROFILE,
  normalizePipelineProfile,
  renderPlanReviewWarningHtml,
  isAcpPermissionProposal,
  isClarifyProposal,
  isNoteUpdateProposal,
  getDispatchButtonLabel,
  partitionProposals,
  classifyInboxItemAttention,
  renderMergeProposalMetaHtml,
  renderNoteUpdateProposalMetaHtml,
  renderNoteUpdateConflictBannerHtml,
  renderProposalActionButtonsHtml,
  renderApprovalsSectionsHtml,
} from './modules/approvals.js';
import {
  createKnowledgeState,
  createKnowledgeWorkbenchController,
} from './modules/knowledge-ui.js';
import { mountGraphExplorer } from './modules/graph-explorer.js';
import { createLinkedContextStripController } from './modules/linked-context-strip.js';
import {
  CLARIFY_OTHER_OPTION_ID,
  getClarifySpec,
  getOrInitClarifyDraft,
  clearClarifyDraft,
  applyClarifyOptionSelect,
  applyClarifyTextAnswer,
  applyClarifyNote,
  applyAcceptAllRecommended,
  toggleClarifyGroup,
  computeClarifyProgress,
  buildClarifySubmissionPayload,
  buildClarifyCanvasArtifact,
} from './modules/clarify-card-ui.js';
import {
  extractPlanFlowDiffFiles,
  bindChangeMapEvents,
  jumpToChangeMapFile,
} from './modules/change-map-ui.js';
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
} from './modules/chat-activity.js';
import {
  createScrollController,
  captureScrollAnchor,
  restoreScrollAnchor,
  patchTimelineChildren,
} from './modules/chat-scroll.js';
import {
  getProjectRunnerOwnership,
  renderRunnerSessionBadgeHtml,
  renderDiscoveredReposListHtml,
  renderMultiRunnerOwnershipListHtml,
  buildChatRunnerRoutingInfo,
} from './modules/multi-runner-ui.js';
import {
  getOnboardingState,
  renderOnboardingViewHtml,
} from './modules/onboarding.js';
import {
  renderDecisionLedgerSummaryPillsHtml,
  decorateDecisionLedgerHtml,
  renderCompactApprovalCardHtml,
  orderPendingProposals,
  renderPendingApprovalsStripHtml,
  renderApprovalDetailModalHtml,
  createApprovalModalState,
  getApprovalRenderKey,
  openApprovalModalState,
  stepApprovalQueue,
  syncApprovalModalAfterUpdate,
  shouldInspectApprovalCardTarget,
  shouldHandleApprovalModalKeydown,
} from './modules/chat-approvals-ui.js';
import {
  isScopedView,
  canonicalAgentIdForProject,
  filterProposalsByProject,
  computeProjectApprovalCounts,
  shouldShowGeneralProject,
  readSidebarCollapsedPreference,
  writeSidebarCollapsedPreference,
  summarizeActiveFilters,
  resolveNextTabIndex,
  formatThemeDisplayLabel,
  buildMobileProjectStripItems,
  groupInboxItemsByProject,
} from './modules/workspace-nav.js';
import {
  createCanvasSheetState,
  isCanvasSheetEligible,
  openCanvasSheetState,
  setCanvasSheetTabState,
  closeCanvasSheetState,
  extractCanvasArtifactFromBlock,
  renderCanvasArtifactHtml,
  syncCanvasSheetDom,
  undockCanvasSheet,
} from './modules/canvas-sheet.js';
import { createChatPickerController } from './modules/chat-picker.js';
import {
  SPLIT_CANVAS_TUCK_BREAKPOINT_PX,
  isSplitChatEligible,
  computeSplitCanvasMode,
  resolveSidebarClickForSplit,
  createChatPaneController,
} from './modules/chat-pane.js';
import { createSidebarMenuController } from './modules/sidebar-menu.js';
import {
  createTopbarMoreMenuController,
  resolvePrimaryTabRovingView,
} from './modules/topbar-more-menu.js';
import {
  THEME_STORAGE_KEY,
  resolveTheme,
  getNextToggleThemeId,
  renderThemePickerHtml,
  syncThemePickerSelection,
} from './modules/themes.js';
import {
  DEFAULT_VISIBLE_THREADS_PER_PROJECT,
  isDesktopChatSplit,
  normalizeSidebarChatFilter,
  readCollapsedProjectGroups,
  writeCollapsedProjectGroups,
  readLastThreadByScope,
  writeLastThreadForScope,
  groupSidebarChatsByProject,
  resolveDefaultChatThread,
  flattenVisibleSidebarThreadIds,
  resolveAdjacentThreadId,
  renderProjectGroupedSidebarHtml,
} from './modules/chat-workspace.js';
import {
  createQaWorkbenchState,
  createQaWorkbenchController,
} from './modules/qa-workbench-controller.js';
import {
  getWorktreeConfigWarning,
  renderWorktreeSessionBadgeHtml,
} from './modules/worktree-ui.js';

const ONBOARDING_DISMISSED_KEY = 'handoff.onboarding.dismissed';

function readOnboardingDismissedPreference() {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(ONBOARDING_DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

function writeOnboardingDismissedPreference(dismissed) {
  try {
    if (typeof localStorage !== 'undefined') {
      if (dismissed) localStorage.setItem(ONBOARDING_DISMISSED_KEY, '1');
      else localStorage.removeItem(ONBOARDING_DISMISSED_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

const STATUS_COLUMNS = [
  { key: 'backlog', label: 'Backlog' },
  { key: 'todo', label: 'Todo' },
  { key: 'in_progress', label: 'In Progress' },
  { key: 'done', label: 'Done' },
];

const STATUS_LABELS = {
  backlog: 'Backlog',
  todo: 'Todo',
  in_progress: 'In Progress',
  done: 'Done',
  wont_fix: "Won't Fix",
};

function isMobileViewport() {
  return typeof window !== 'undefined' && window.matchMedia('(max-width: 768px)').matches;
}

function isCompactWorkbenchViewport() {
  return typeof window !== 'undefined' && window.matchMedia('(max-width: 960px)').matches;
}

const AGENT_QUICK_PROMPTS = {
  workspace: [
    {
      label: '🌐 Cross-Project Briefing',
      prompt:
        'Give me a concise briefing across all projects: repo status, active runs, blockers, and the top 3 priorities.',
    },
    {
      label: '⚡ Active & Blocked Runs',
      prompt:
        'Check all currently running, queued, or waiting-approval sessions across projects and tell me if anything needs attention.',
    },
    {
      label: '🧹 Dirty Repos Check',
      prompt:
        'Check all mapped repositories for uncommitted changes, unpushed commits, or stale branches.',
    },
    {
      label: '🎯 Suggest Next Priorities',
      prompt:
        'Review open items across all projects and recommend what I should tackle next, with dispatch suggestions if appropriate.',
    },
  ],
  project: [
    {
      label: '📊 Repo & Board Status',
      prompt:
        'Give me a concise status update for this repository and its Handoff board (git state, open items, active runs, and blockers).',
    },
    {
      label: '🧹 Branches & Hygiene',
      prompt:
        'Inspect local git branches, recent commits, and uncommitted work, and flag anything stale or needing cleanup.',
    },
    {
      label: '🎯 Suggest Next Priority',
      prompt:
        'Review the open bugs and features for this project and recommend the highest-leverage next item to work on.',
    },
    {
      label: '📝 Triage & Organize',
      prompt:
        'Audit our open items for duplicates, missing priorities, or unclear descriptions and propose clean updates.',
    },
  ],
};

const state = {
  view: 'inbox', // inbox | board | list | proposals | runners | usage
  project: 'all',
  type: 'all',
  priority: 'all',
  q: '',
  inboxFilter: 'all', // all | attention | chats | open
  sidebarChatFilter: 'all', // all | needs_you | live
  sidebarChatQuery: '',
  collapsedProjectGroups: readCollapsedProjectGroups(),
  expandedOlderProjects: new Set(),
  lastThreadByScope: readLastThreadByScope(),
  mobileBoardStatus: 'todo',
  mobileFiltersOpen: false,
  sidebarCollapsed: readSidebarCollapsedPreference(),
  canvasSheet: createCanvasSheetState(),
  splitChat: {
    open: false,
    itemId: null,
    priorSidebarCollapsed: null,
    autoCollapsedSidebar: false,
  },
  returnOrigin: null,
  chatAutoScroll: true,
  config: {},
  projects: [],
  items: [],
  agents: [],
  agentPolicy: { defaultDispatchPolicy: 'approval', byProject: {} },
  harnessSettings: { defaultHarness: 'agy', defaultModel: '' },
  modelSettings: {
    defaultModel: '',
    byAction: { message: '', plan: '', work: '', orchestrate: '', merge: '', agent_chat: '' },
    byProject: {},
    researchModel: '',
    reviewModel: '',
    byHarness: {},
  },
  worktreeSettings: { defaultMaxParallel: 1, worktreeRoot: '', byProject: {} },
  harnesses: null,
  proposals: [],
  proposalsCount: 0,
  runners: null,
  discoveredRepos: { unmapped: [], repos: [], runnersScanned: 0, workspaceRootsByRunner: {} },
  selectedImportKeys: new Set(),
  importingRepos: false,
  onboardingDismissed: readOnboardingDismissedPreference(),
  quota: null,
  usageSummary: null,
  usageLoading: false,
  usageError: '',
  usageRangeDays: 7,
  usageProjectFilter: '',
  usageHarnessFilter: '',
  activeItemId: null,
  activeItem: null,
  activeChat: {
    messages: [],
    sessions: [],
    proposals: [],
    hasMoreMessages: false,
    loadingEarlier: false,
  },
  streamingText: '',
  streamingAfterTool: false,
  liveThought: null,
  chatAction: 'orchestrate',
  chatPipelineProfile: DEFAULT_PIPELINE_PROFILE,
  chatHarness: 'agy',
  chatModel: '',
  chatEffort: '',
  chatTargetRunnerId: '',
  chatSelectionInitializedFor: null,
  agentFastModel: false,
  previewMode: false,
  dragItemId: null,
  inspectorOpen: false,
  chatTraceMode: readChatTraceModePreference(),
  runnersPanel: createRunnersPanelState(),
  chatActivityExpandState: createActivityExpandState(),
  approvalModal: createApprovalModalState(),
  qa: createQaWorkbenchState(),
  knowledge: createKnowledgeState(),
};

let globalStream = null;
let itemStream = null;
let currentStreamKey = '';
let pane2Controller = null;
let terminalController = null;
let runnerPairingController = null;
let modelSettingsController = null;
let sidebarMenuController = null;
let topbarMoreMenuController = null;
let lastPrimaryTabView = 'inbox';
let liveSyncTimer = null;
let refreshRunnersInFlight = null;
let refreshRunnersQueued = false;
let refreshRunnersQueuedIncludeQuota = false;
let refreshRunnersSeq = 0;
let lastQuotaFetchAt = 0;
let lastMobileStripSignature = '';
const announcedRestartResults = new Set(); // `${runnerId}:${commandId}:${status}`

const chatScrollController = createScrollController({
  nearBottomPx: 80,
  smoothTimeoutMs: 650,
  onAutoScrollChange: (next) => {
    state.chatAutoScroll = next;
  },
});

const qaWorkbenchController = createQaWorkbenchController({
  api,
  connectMultiItemStream,
  getState: () => state,
  getContainer: () => $('mainContent'),
  onChromeChanged: () => {
    renderSidebar();
    renderTopbar();
  },
  onProjectSelected: (slug) => {
    state.project = slug;
    renderMain();
    qaWorkbenchController.refreshView({ slug }).catch(() => {});
  },
  onOpenItem: (itemId) => openItemFromView(itemId, { fromView: 'qa', initialPane: 'chat' }),
  onDataChanged: () => refreshData(),
  onRunnersChanged: () => refreshRunners(),
  showToast,
});

const knowledgeWorkbenchController = createKnowledgeWorkbenchController({
  api,
  getState: () => state,
  getContainer: () => $('mainContent'),
  getSwitcherRefs: () => ({
    modalEl: $('knowledgeSwitcherModal'),
    inputEl: $('knowledgeSwitcherInput'),
    listEl: $('knowledgeSwitcherList'),
  }),
  showToast,
  onOpenItem: (itemId) => openItemFromView(itemId, { fromView: 'knowledge', initialPane: 'chat' }),
  onSwitchToKnowledge: () => {
    if (state.view !== 'knowledge') {
      state.view = 'knowledge';
      state.returnOrigin = null;
      syncChatReturnOriginPill();
      closeMobileSidebar();
      closeModal('projectSheetModal');
      renderMain();
    }
  },
  onTopbarUpdate: () => {
    if (state.view === 'knowledge') renderTopbar();
  },
});

let activeCanvasGraphInstance = null;
let canvasGraphFetchSeq = 0;

function destroyCanvasGraphInstance() {
  canvasGraphFetchSeq += 1;
  if (activeCanvasGraphInstance) {
    try {
      activeCanvasGraphInstance.destroy?.();
    } catch {
      // Ignore cleanup error
    }
    activeCanvasGraphInstance = null;
  }
}

async function fetchCanvasKnowledgeGraphData(artifact, { depth = undefined } = {}) {
  const g = artifact?.graph;
  if (!g) return;
  const seq = ++canvasGraphFetchSeq;
  const nextDepth = Math.max(1, Math.min(3, Number(depth ?? g.depth) || 2));
  g.depth = nextDepth;
  g.loading = true;
  g.error = '';
  activeCanvasGraphInstance?.update?.({ loading: true, depth: nextDepth, error: '' });

  try {
    const queryOpts = g.seedId
      ? { seedIds: g.seedId, maxDepth: nextDepth, maxNodes: 120, maxEdges: 400 }
      : {
          project: g.project && g.project !== 'general' ? g.project : '',
          maxDepth: nextDepth,
          maxNodes: 140,
          maxEdges: 450,
          limit: 60,
        };
    const res = await api.queryKnowledge(queryOpts);
    if (seq !== canvasGraphFetchSeq) return;
    g.nodes = Array.isArray(res?.nodes) ? res.nodes : [];
    g.edges = Array.isArray(res?.edges) ? res.edges : [];
    g.loading = false;
    g.error = '';
    activeCanvasGraphInstance?.update?.({
      nodes: g.nodes,
      edges: g.edges,
      depth: nextDepth,
      loading: false,
      error: '',
    });
  } catch (err) {
    if (seq !== canvasGraphFetchSeq) return;
    g.loading = false;
    g.error = err?.message || 'Failed to load knowledge graph.';
    activeCanvasGraphInstance?.update?.({ loading: false, error: g.error });
  }
}

function mountCanvasKnowledgeGraphIn(container, artifact) {
  destroyCanvasGraphInstance();
  if (!container || artifact?.kind !== 'knowledge-graph' || !artifact.graph) return;
  const host = container.querySelector('[data-canvas-knowledge-graph]');
  if (!host) return;
  const g = artifact.graph;
  activeCanvasGraphInstance = mountGraphExplorer(host, {
    nodes: g.nodes || [],
    edges: g.edges || [],
    mode: g.mode || 'local',
    seedId: g.seedId || '',
    depth: g.depth || 2,
    loading: Boolean(g.loading),
    error: g.error || '',
    title: artifact.title || 'Knowledge Graph',
    compact: true,
    width: 480,
    height: 360,
    onDepthChange: (nextDepth) => {
      fetchCanvasKnowledgeGraphData(artifact, { depth: nextDepth });
    },
    onOpenNote: (notePath) => {
      closeClarifyExpandedOverlay();
      knowledgeWorkbenchController.openNote(notePath, { switchView: true }).catch(() => {});
    },
    onOpenItem: (targetItemId) => {
      closeClarifyExpandedOverlay();
      openItemDrawer(targetItemId, 'chat');
    },
    onSelectTag: (tag) => {
      closeClarifyExpandedOverlay();
      state.knowledge.tagFilter = String(tag || '').toLowerCase();
      if (state.view !== 'knowledge') {
        state.view = 'knowledge';
        renderMain();
      } else {
        knowledgeWorkbenchController.render();
      }
    },
  });
}

function openItemKnowledgeGraph(item) {
  if (!item || !item.id) return;
  const isAgent = isAgentChannel(item);
  const seedId = isAgent ? '' : `item:${String(item.id).toUpperCase()}`;
  const label = isAgent
    ? item.project === 'general'
      ? 'Workspace'
      : item.project || item.id
    : item.id;
  const artifact = {
    kind: 'knowledge-graph',
    title: `Knowledge Graph · ${label}`,
    graph: {
      mode: isAgent ? 'global' : 'local',
      seedId,
      seedLabel: label,
      project: item.project || '',
      depth: 2,
      nodes: [],
      edges: [],
      loading: true,
      error: '',
    },
  };

  const docked = isCanvasSheetEligibleNow() ? openCanvasArtifact(artifact) : false;
  if (!docked) {
    openClarifyExpandedOverlay(artifact);
  }
  const activeArt = docked && state.canvasSheet.artifact?.kind === 'knowledge-graph'
    ? state.canvasSheet.artifact
    : artifact;
  fetchCanvasKnowledgeGraphData(activeArt);
}

const linkedContextStripController = createLinkedContextStripController({
  api,
  getHostEl: () => $('chatLinkedContextStrip'),
  getKnowledgeNotes: () => state.knowledge?.notes || [],
  isKnowledgeDisabled: () => Boolean(state.knowledge?.featureDisabled),
  showToast,
  onOpenNote: (notePath) => {
    knowledgeWorkbenchController.openNote(notePath, { switchView: true }).catch(() => {});
  },
  onOpenGraph: (item) => openItemKnowledgeGraph(item),
  onNoteLinked: async () => {
    await knowledgeWorkbenchController.refreshView({ silent: true }).catch(() => {});
  },
});

let knowledgeNotesHydrationPromise = null;

function ensureKnowledgeNotesHydratedForContextStrip() {
  if (state.knowledge.featureDisabled) return Promise.resolve();
  if ((state.knowledge.notes || []).length > 0 || state.knowledge.loading) {
    return Promise.resolve();
  }
  if (knowledgeNotesHydrationPromise) return knowledgeNotesHydrationPromise;
  knowledgeNotesHydrationPromise = api
    .listKnowledgeNotes({ limit: 500 })
    .then((res) => {
      if (Array.isArray(res?.notes)) {
        state.knowledge.notes = res.notes;
        for (const n of res.notes) {
          if (n?.path) state.knowledge.noteCache.set(n.path, n);
        }
        linkedContextStripController.refresh().catch(() => {});
      }
    })
    .catch((err) => {
      if (err?.status === 403 && err?.code === 'FEATURE_DISABLED') {
        state.knowledge.featureDisabled = true;
        linkedContextStripController.render();
      }
    })
    .finally(() => {
      knowledgeNotesHydrationPromise = null;
    });
  return knowledgeNotesHydrationPromise;
}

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
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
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

function formatSessionDuration(s) {
  if (!s) return '0s';
  if ((s.status === 'running' || s.status === 'waiting_approval') && s.started_at && !s.finished_at) {
    const startMs = Date.parse(s.started_at);
    if (Number.isFinite(startMs)) {
      return formatDuration(Math.max(0, Date.now() - startMs));
    }
  }
  return formatDuration(s.duration_ms);
}

function actionLabel(action, opts = {}) {
  return defaultActionLabel(action, opts);
}

function getProjectMap() {
  const map = new Map();
  for (const p of state.projects) map.set(p.slug, p);
  return map;
}

function slugifyClient(str) {
  return String(str || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function getOnlineRunners() {
  return (state.runners?.runners || []).filter((r) => r.is_online);
}

function getPreferredRunnerProjectsDir() {
  const runners = state.runners?.runners || [];
  const onlineWithDir = runners.find((r) => r.is_online && r.capabilities?.projectsDir);
  if (onlineWithDir) return onlineWithDir.capabilities.projectsDir;
  const anyWithDir = runners.find((r) => r.capabilities?.projectsDir);
  return anyWithDir?.capabilities?.projectsDir || '';
}

function getProjectVpsStatus(project) {
  if (!project || project.slug === 'general') {
    return { state: 'mapped', label: 'Workspace', path: '', runnerName: '', error: '' };
  }
  const latest = project.latest_provision || null;
  if (latest && (latest.status === 'queued' || latest.status === 'running')) {
    return {
      state: 'provisioning',
      label: latest.status === 'running' ? 'Provisioning…' : 'Queued on VPS',
      path: latest.result_path || '',
      runnerName: latest.runner_id || '',
      error: '',
      provision: latest,
    };
  }

  const runners = state.runners?.runners || [];
  const ownership = getProjectRunnerOwnership(project, runners);
  if (ownership.owners.length > 0) {
    const primary = ownership.owners[0];
    const multiCount = ownership.owners.length;
    const label =
      multiCount > 1
        ? `Mapped (${multiCount} runners)`
        : primary.isOnline
          ? `Mapped · ${primary.runnerName}`
          : `Mapped · ${primary.runnerName} (offline)`;
    return {
      state: 'mapped',
      label,
      path: primary.path || latest?.result_path || '',
      runnerName: primary.runnerName,
      owners: ownership.owners,
      ownership,
      online: ownership.hasOnlineOwner,
      error: '',
      provision: latest,
    };
  }

  if (latest && latest.status === 'failed') {
    return {
      state: 'failed',
      label: 'Provision failed',
      path: '',
      runnerName: latest.runner_id || '',
      error: latest.error || 'Unknown error',
      provision: latest,
    };
  }

  return {
    state: 'unmapped',
    label: 'Unmapped on VPS',
    path: '',
    runnerName: '',
    error: '',
    provision: latest,
  };
}

function sanitizeHexColor(color, fallback = '#6366f1') {
  const value = String(color || '').trim();
  return /^#[0-9a-f]{3,8}$/i.test(value) ? value : fallback;
}

function stripMarkdownPreview(text, maxLen = 120) {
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

function getItemActivityTime(item) {
  const candidates = [item.last_message?.created_at, item.updated_at, item.created_at]
    .filter(Boolean)
    .map((iso) => new Date(iso).getTime())
    .filter((ts) => Number.isFinite(ts));
  return candidates.length ? Math.max(...candidates) : 0;
}

function getItemActivityIso(item) {
  const ts = getItemActivityTime(item);
  return ts ? new Date(ts).toISOString() : item.updated_at || item.created_at || '';
}

function isItemWaitingApproval(item) {
  return (item.pending_proposals_count || 0) > 0 || item.active_session?.status === 'waiting_approval';
}

function isItemLiveSession(item) {
  return item.active_session?.status === 'running' || item.active_session?.status === 'queued';
}

function isAgentChannel(item) {
  return Boolean(item && item.type === 'agent');
}

function getAgentForProject(slug) {
  const target = !slug || slug === 'all' ? 'general' : slug;
  return state.agents.find((a) => a.project === target) || null;
}

function getEffectiveDispatchPolicy(slug) {
  const target = !slug || slug === 'all' ? 'general' : slug;
  return state.agentPolicy?.byProject?.[target] || state.agentPolicy?.defaultDispatchPolicy || 'approval';
}

function findActiveSessionById(sessionId) {
  if (!sessionId) return null;
  const active = state.runners?.active || [];
  const queued = state.runners?.queued || [];
  return [...active, ...queued].find((s) => s.id === sessionId) || null;
}

function getAttentionCount(scope = 'all') {
  const filterScope = scope && scope !== 'all' ? scope : null;
  const itemCount = state.items.filter(
    (i) =>
      (!filterScope || i.project === filterScope) &&
      (isItemWaitingApproval(i) || isItemLiveSession(i))
  ).length;
  const agentCount = state.agents.filter(
    (a) =>
      (!filterScope || a.project === filterScope) &&
      (isItemWaitingApproval(a) || isItemLiveSession(a))
  ).length;
  return itemCount + agentCount;
}

function closeMobileSidebar() {
  sidebarMenuController?.close();
  topbarMoreMenuController?.close();
  $('sidebar')?.classList.remove('open');
  $('sidebarBackdrop')?.classList.add('hidden');
}

function syncThemePickers(activeId) {
  for (const mountId of ['sidebarThemePicker', 'mobileThemePicker']) {
    const mount = $(mountId);
    if (!mount) continue;
    if (!mount.querySelector('[data-theme-id]')) {
      mount.innerHTML = renderThemePickerHtml(activeId);
    } else {
      syncThemePickerSelection(mount, activeId);
    }
  }
}

function syncThemeIndicators(themeId = document.documentElement.dataset.theme || 'dark') {
  const theme = resolveTheme(themeId);
  const label = formatThemeDisplayLabel(theme.id);
  const sidebarThemeValue = $('sidebarThemeValue');
  if (sidebarThemeValue) sidebarThemeValue.textContent = label;
  const mobileThemeValue = $('mobileThemeValue');
  if (mobileThemeValue) mobileThemeValue.textContent = label;
  syncThemePickers(theme.id);
}

function applyTheme(themeId, { persist = true, syncSubsystems = true } = {}) {
  const theme = resolveTheme(themeId);
  document.documentElement.dataset.theme = theme.id;
  document.documentElement.dataset.themeMode = theme.polarity;
  const themeColorMeta = document.querySelector('meta[name="theme-color"]');
  if (themeColorMeta) themeColorMeta.setAttribute('content', theme.swatch.bg);
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme.id);
    } catch {
      // Ignore storage errors
    }
  }
  syncThemeIndicators(theme.id);
  if (syncSubsystems) {
    terminalController?.syncTheme();
    const previewRoots = [
      $('chatTimeline'),
      $('chatSplitHost'),
      $('approvalDetailBody'),
      $('chatCanvasArtifactSlot'),
      $('drawerBodyPreview'),
      document.getElementById('clarifyExpandOverlay'),
      ...(isChatDrawerDocked() ? [] : [$('mainContent')]),
    ].filter(Boolean);
    rethemeVisualPreviews(theme.id, previewRoots).catch(() => {});
  }
  return theme;
}

function toggleTheme() {
  applyTheme(getNextToggleThemeId(document.documentElement.dataset.theme));
}

async function performLogout() {
  sidebarMenuController?.close();
  closeModal('projectSheetModal');
  qaWorkbenchController.disconnectStream();
  try {
    await api.logout();
    window.location.reload();
  } catch (err) {
    showToast(err?.message || 'Sign out failed', 'error');
  }
}

function applySidebarCollapsedState() {
  sidebarMenuController?.close();
  const collapsed = Boolean(state.sidebarCollapsed);
  $('appShell')?.classList.toggle('sidebar-collapsed', collapsed);
  const toggleBtn = $('btnToggleSidebar');
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    const label = collapsed ? 'Expand sidebar' : 'Collapse sidebar';
    toggleBtn.title = label;
    toggleBtn.setAttribute('aria-label', label);
  }
}

async function openAgentSkillModal() {
  closeMobileSidebar();
  closeModal('projectSheetModal');
  openModal('agentModal');
  try {
    const { prompt } = await api.getAgentPrompt();
    $('agentPromptText').textContent = prompt;
  } catch (err) {
    $('agentPromptText').textContent = err.message;
  }
}

function formatStatusLabel(status) {
  return STATUS_LABELS[status] || status || '';
}

function isAnyModalOpen() {
  return Boolean(document.querySelector('.modal-backdrop:not(.hidden), #loginScreen:not(.hidden)'));
}

function isAnyPopoverOpen() {
  const modeOpen = Boolean($('chatModePopover') && !$('chatModePopover').classList.contains('hidden'));
  const harnessOpen = Boolean($('chatHarnessPopover') && !$('chatHarnessPopover').classList.contains('hidden'));
  return Boolean(
    modeOpen ||
      harnessOpen ||
      sidebarMenuController?.isOpen?.() ||
      topbarMoreMenuController?.isOpen?.() ||
      terminalController?.isSearchOpen?.() ||
      terminalController?.hasOpenPopover?.() ||
      state.mobileFiltersOpen
  );
}

function isCanvasSheetEligibleNow() {
  return isCanvasSheetEligible({
    view: state.view,
    isCompactViewport: isCompactWorkbenchViewport(),
    isDocked: isChatDrawerDocked(),
    hasActiveItem: Boolean(state.activeItemId),
  });
}

function isSplitChatEligibleNow() {
  return isSplitChatEligible({
    view: state.view,
    isCompactViewport: isCompactWorkbenchViewport(),
    isDocked: isChatDrawerDocked(),
    hasActiveItem: Boolean(state.activeItemId),
  });
}

function syncSplitCanvasCoordination() {
  const wbBody = $('workbenchBody');
  const splitBtn = $('btnToggleSplitChat');
  const eligible = isSplitChatEligibleNow();
  const splitOpen = Boolean(eligible && state.splitChat.open);
  const canvasOpen = Boolean(isCanvasSheetEligibleNow() && state.canvasSheet.open);
  const viewportWidth =
    typeof window !== 'undefined' && Number.isFinite(window.innerWidth)
      ? window.innerWidth
      : SPLIT_CANVAS_TUCK_BREAKPOINT_PX;
  const { tuckSplitPane } = computeSplitCanvasMode({
    splitOpen,
    canvasOpen,
    viewportWidth,
  });

  if (wbBody) {
    wbBody.classList.toggle('is-split-chat', splitOpen);
    wbBody.classList.toggle('is-canvas-over-split', tuckSplitPane);
  }
  if (splitBtn) {
    splitBtn.classList.toggle('hidden', !eligible);
    splitBtn.classList.toggle('active', splitOpen);
    splitBtn.setAttribute('aria-pressed', splitOpen ? 'true' : 'false');
    splitBtn.title = splitOpen ? 'Close split chat view' : 'Split chat side-by-side';
  }
}

function isFeatureEnabled(name) {
  return state.config?.features?.[name] !== false;
}

function syncFeatureGatedControls() {
  const terminalEnabled = isFeatureEnabled('terminal');
  const pairingEnabled = isFeatureEnabled('pairing');
  $('btnOpenTerminal')?.classList.toggle('hidden', !terminalEnabled);
  $('btnSheetTerminal')?.classList.toggle('hidden', !terminalEnabled);
  $('btnOpenPairFromAgentModal')?.classList.toggle('hidden', !pairingEnabled);
  if (!terminalEnabled) {
    terminalController?.close?.();
  }
}

function getPane2WorkspaceContext() {
  const proposalCtx = getProposalPartitionContext();
  return {
    projects: state.projects,
    items: state.items,
    agents: state.agents,
    proposals: state.proposals,
    runners: state.runners,
    harnesses: state.harnesses,
    quota: state.quota,
    features: state.config?.features || {},
    chatTraceMode: state.chatTraceMode,
    defaultHarness: state.harnessSettings?.defaultHarness || 'agy',
    activeProject: state.project,
    pane1ItemId: state.activeItemId,
    partitionCtx: proposalCtx,
    proposalsByItem: buildProposalsByItemMap(proposalCtx),
    getActivityTime: getItemActivityTime,
  };
}

function ensurePane2Controller() {
  if (pane2Controller) return pane2Controller;
  pane2Controller = createChatPaneController({
    hostEl: $('chatSplitHost'),
    templateEl: $('chatPaneTemplate'),
    api,
    getWorkspaceContext: getPane2WorkspaceContext,
    resolveEntryBeforeOpen: async (entry) => {
      if (entry?.isAgent && entry?.projectSlug) {
        const materialized = await ensureProjectAgentMaterialized(entry.projectSlug);
        if (materialized?.id) return materialized.id;
      }
      return entry?.id || '';
    },
    renderMarkdown,
    hydrateVisualPreviews,
    bindMarkdownEvents,
    bindProposalActions: (node) => bindProposalActionButtons(node),
    onOpenApprovalDetail: ({ proposalId = '', messageId = '', queueMode = false } = {}) => {
      openApprovalDetailModal({ proposalId, messageId, queueMode, sourcePane: 'pane2' });
    },
    onOpenArtifact: (artifact) => openCanvasArtifact(artifact),
    onOpenItem: (targetId) => {
      if (!targetId) return;
      openItemDrawer(targetId, 'chat');
    },
    onThreadChanged: (nextItemId) => {
      state.splitChat.itemId = nextItemId || null;
      if (
        state.approvalModal.open &&
        state.approvalModal.sourcePane === 'pane2'
      ) {
        closeApprovalDetailModal();
      }
      syncSidebarActiveThreadHighlight();
      syncActiveChatStream();
    },
    onChatUpdated: () => {
      if (state.approvalModal.open && state.approvalModal.sourcePane === 'pane2') {
        syncOpenApprovalModal();
      }
    },
    onCloseSplit: () => closeSplitChat({ restoreSidebar: true }),
    showToast,
    formatRelative,
    formatDuration,
    formatCompact,
    actionLabel,
  });
  return pane2Controller;
}

function openSplitChat() {
  if (!isSplitChatEligibleNow()) return false;
  if (state.splitChat.open) {
    pane2Controller?.focus();
    return true;
  }
  state.splitChat.priorSidebarCollapsed = Boolean(state.sidebarCollapsed);
  if (!state.sidebarCollapsed) {
    state.sidebarCollapsed = true;
    state.splitChat.autoCollapsedSidebar = true;
    applySidebarCollapsedState();
  } else {
    state.splitChat.autoCollapsedSidebar = false;
  }
  state.splitChat.open = true;
  state.splitChat.itemId = null;
  const host = $('chatSplitHost');
  if (host) {
    host.classList.remove('hidden');
    host.setAttribute('aria-hidden', 'false');
  }
  const ctrl = ensurePane2Controller();
  ctrl.mount();
  ctrl.showPicker();
  syncSplitCanvasCoordination();
  syncSidebarActiveThreadHighlight();
  return true;
}

function closeSplitChat({ restoreSidebar = true } = {}) {
  const wasOpen = Boolean(state.splitChat.open || pane2Controller?.isMounted?.());
  if (state.approvalModal.open && state.approvalModal.sourcePane === 'pane2') {
    closeApprovalDetailModal();
  }
  const shouldRestoreSidebar = Boolean(
    restoreSidebar &&
      state.splitChat.autoCollapsedSidebar &&
      state.splitChat.priorSidebarCollapsed === false
  );
  state.splitChat = {
    open: false,
    itemId: null,
    priorSidebarCollapsed: null,
    autoCollapsedSidebar: false,
  };
  pane2Controller?.unmount();
  const host = $('chatSplitHost');
  if (host) {
    host.classList.add('hidden');
    host.setAttribute('aria-hidden', 'true');
  }
  if (shouldRestoreSidebar) {
    state.sidebarCollapsed = false;
    applySidebarCollapsedState();
  }
  syncSplitCanvasCoordination();
  syncSidebarActiveThreadHighlight();
  if (wasOpen) {
    syncActiveChatStream();
  }
}

function isApprovalModalOverlayOpen() {
  return Boolean(
    state.approvalModal.open &&
      $('approvalDetailModal') &&
      !$('approvalDetailModal').classList.contains('hidden')
  );
}

function getCanvasSheetRefs() {
  return {
    sheetEl: $('chatCanvasSheet'),
    drawerEl: $('itemDrawer'),
    workbenchBodyEl: $('workbenchBody'),
    reviewSlotEl: $('chatCanvasReviewSlot'),
    artifactSlotEl: $('chatCanvasArtifactSlot'),
    detailsSlotEl: $('chatCanvasDetailsSlot'),
    approvalModalEl: $('approvalDetailModal'),
    approvalCardEl: $('approvalDetailCard'),
    inspectorEl: $('drawerInspector'),
    inspectorToggleBtnEl: $('btnToggleInspector'),
    tabButtons: $('chatCanvasSheet')?.querySelectorAll?.('[data-canvas-tab]') || [],
    reviewCountBadgeEl: $('canvasReviewCountBadge'),
    approvalOpen: Boolean(state.approvalModal.open),
    pendingCount: getActiveChatPendingProposals(
      state.approvalModal.open && state.approvalModal.sourcePane === 'pane2' ? 'pane2' : 'pane1'
    ).length,
    eligible: isCanvasSheetEligibleNow(),
    inspectorOpenFallback: Boolean(state.inspectorOpen),
  };
}

function renderCanvasArtifactSlot() {
  const slot = $('chatCanvasArtifactSlot');
  if (!slot) return;
  destroyCanvasGraphInstance();
  const artifact = state.canvasSheet.artifact;
  slot.innerHTML = renderCanvasArtifactHtml(artifact, { renderMarkdown });
  slot.scrollTop = 0;
  if (!artifact) return;

  if (artifact.kind === 'knowledge-graph') {
    mountCanvasKnowledgeGraphIn(slot, artifact);
    return;
  }

  const visualBlock = slot.querySelector('.md-visual-block');
  if (visualBlock) {
    if (artifact.kind === 'ui-preview') {
      visualBlock.dataset.vpViewport = artifact.viewport || 'desktop';
      if (artifact.uiTheme) {
        visualBlock.dataset.vpUiTheme = artifact.uiTheme;
        visualBlock.dataset.vpUiThemeManual = '1';
        visualBlock.querySelectorAll('[data-vp-action="ui-theme"]').forEach((btn) => {
          const active = btn.dataset.vpValue === artifact.uiTheme;
          btn.classList.toggle('active', active);
          btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
      }
      visualBlock.querySelectorAll('[data-vp-action="viewport"]').forEach((btn) => {
        const active = btn.dataset.vpValue === visualBlock.dataset.vpViewport;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    } else if (artifact.kind === 'flow-diff') {
      visualBlock.dataset.vpFlowMode = artifact.flowMode || 'diff';
      visualBlock.querySelectorAll('[data-vp-action="flow-mode"]').forEach((btn) => {
        const active = btn.dataset.vpValue === visualBlock.dataset.vpFlowMode;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    }
  }
  hydrateVisualPreviews(slot).catch(() => {});
}

function syncCanvasSheetUi() {
  const res = syncCanvasSheetDom(state.canvasSheet, getCanvasSheetRefs());
  if (isCanvasSheetEligibleNow()) {
    state.inspectorOpen = Boolean(res.detailsActive);
    const artifactSlot = $('chatCanvasArtifactSlot');
    if (
      state.canvasSheet.open &&
      state.canvasSheet.tab === 'artifact' &&
      artifactSlot &&
      !artifactSlot.firstElementChild
    ) {
      renderCanvasArtifactSlot();
    }
  }
  syncSplitCanvasCoordination();
  return res;
}

function openCanvasArtifact(artifact) {
  if (!artifact || !isCanvasSheetEligibleNow()) return false;
  state.canvasSheet = openCanvasSheetState(state.canvasSheet, {
    tab: 'artifact',
    artifact,
  });
  renderCanvasArtifactSlot();
  syncCanvasSheetUi();
  return true;
}

function closeCanvasSheet({ closeApproval = false, keepArtifact = false } = {}) {
  if (!keepArtifact) destroyCanvasGraphInstance();
  state.canvasSheet = closeCanvasSheetState(state.canvasSheet, { keepArtifact });
  if (closeApproval && state.approvalModal.open) {
    state.approvalModal = createApprovalModalState();
  }
  if (isCanvasSheetEligibleNow()) {
    syncCanvasSheetUi();
  } else {
    undockCanvasSheet({
      ...getCanvasSheetRefs(),
      inspectorOpen: Boolean(state.inspectorOpen),
    });
  }
}

function syncChatReturnOriginPill() {
  const btn = $('btnChatReturnOrigin');
  const labelEl = $('chatReturnOriginLabel');
  if (!btn) return;
  const show = Boolean(
    state.returnOrigin?.view && isChatDrawerDocked() && state.activeItemId
  );
  btn.classList.toggle('hidden', !show);
  if (show && labelEl) {
    labelEl.textContent = state.returnOrigin.label || 'Back';
  }
}

function setInspectorOpen(open, { persist = !isCompactWorkbenchViewport() } = {}) {
  const next = Boolean(open);
  if (isCanvasSheetEligibleNow()) {
    if (next) {
      state.canvasSheet = openCanvasSheetState(state.canvasSheet, { tab: 'details' });
    } else if (state.canvasSheet.open && state.canvasSheet.tab === 'details') {
      state.canvasSheet = closeCanvasSheetState(state.canvasSheet, { keepArtifact: true });
    }
    state.inspectorOpen = next;
    syncCanvasSheetUi();
    if (persist) {
      writeInspectorOpenPreference(next);
    }
    return;
  }
  state.inspectorOpen = next;
  const drawer = $('itemDrawer');
  const inspector = $('drawerInspector');
  const toggleBtn = $('btnToggleInspector');
  drawer?.classList.toggle('inspector-open', next);
  if (inspector) {
    inspector.setAttribute('aria-hidden', next ? 'false' : 'true');
    if ('inert' in inspector) inspector.inert = !next;
  }
  if (toggleBtn) {
    toggleBtn.classList.toggle('active', next);
    toggleBtn.setAttribute('aria-expanded', next ? 'true' : 'false');
  }
  if (persist) {
    writeInspectorOpenPreference(next);
  }
}

function toggleDrawerInspector() {
  if (isCanvasSheetEligibleNow()) {
    const detailsOpen = Boolean(state.canvasSheet.open && state.canvasSheet.tab === 'details');
    setInspectorOpen(!detailsOpen);
    return;
  }
  setInspectorOpen(!state.inspectorOpen);
}

function syncChatTraceModeToggle() {
  const bar = $('inspectorTraceModeBar');
  if (!bar) return;
  const mode = normalizeChatTraceMode(state.chatTraceMode);
  bar.querySelectorAll('[data-chat-trace-mode]').forEach((btn) => {
    const isActive = btn.dataset.chatTraceMode === mode;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-checked', isActive ? 'true' : 'false');
  });
}

function setChatTraceMode(mode, { persist = true, rerender = true } = {}) {
  const normalized = normalizeChatTraceMode(mode);
  const changed = state.chatTraceMode !== normalized;
  state.chatTraceMode = normalized;
  if (persist) {
    writeChatTraceModePreference(normalized);
  }
  syncChatTraceModeToggle();
  if (rerender && changed && state.activeItemId) {
    renderChatPane({ preserveScroll: true });
    if (state.splitChat.open && state.splitChat.itemId) {
      pane2Controller?.reloadThread({ preserveScroll: true }).catch(() => {});
    }
  }
}

function renderDrawerHeaderSummary(item = state.activeItem) {
  const summaryEl = $('drawerHeaderSummary');
  if (!summaryEl) return;
  if (!item) {
    summaryEl.innerHTML = '';
    return;
  }
  const isAgent = isAgentChannel(item);
  const proj = getProjectMap().get(item.project);
  let activeRunsCount = 0;
  let openItemsCount = 0;
  let projectName = '';
  if (isAgent) {
    const isWs = item.project === 'general';
    projectName = proj?.name || item.project;
    const scopeItems = isWs ? state.items : state.items.filter((i) => i.project === item.project);
    openItemsCount = scopeItems.filter((i) => i.status !== 'done' && i.status !== 'wont_fix').length;
    activeRunsCount = [
      ...(state.runners?.active || []),
      ...(state.runners?.queued || []),
    ].filter((s) => s.item_id !== item.id && (isWs || s.project === item.project)).length;
  }
  summaryEl.innerHTML = renderDrawerHeaderSummaryHtml({
    item,
    isAgent,
    activeRunsCount,
    openItemsCount,
    projectName,
    defaultBranch: proj?.default_branch || '',
    sessions: state.activeChat?.sessions || [],
    escapeHtml,
  });
}

function renderDrawerSessionHistory() {
  const listEl = $('drawerSessionHistoryList');
  const summaryEl = $('drawerSessionHistorySummary');
  const telemetryEl = $('drawerTelemetrySummary');
  const subSectionEl = $('drawerSubagentsHistorySection');
  const subCountEl = $('drawerSubagentsHistoryCount');
  const subListEl = $('drawerSubagentsHistoryList');
  if (!listEl) return;
  const sessions = state.activeChat?.sessions || [];
  const telemetry = summarizeChatSessionsTelemetry(sessions, state.activeItem);
  if (summaryEl) {
    const parts = [];
    if (telemetry.runsCount > 0) parts.push(`${telemetry.runsCount} run${telemetry.runsCount === 1 ? '' : 's'}`);
    if (telemetry.usage.total_tokens > 0) parts.push(`${formatCompact(telemetry.usage.total_tokens)} tok`);
    summaryEl.textContent = parts.join(' · ');
    summaryEl.title = formatUsageBreakdownTitle(telemetry.usage);
  }
  if (telemetryEl) {
    const telemetryHtml = renderInspectorTelemetrySummaryHtml(sessions, state.activeItem, {
      includeUsage: !summaryEl,
      escapeHtml,
    });
    telemetryEl.innerHTML = telemetryHtml;
    telemetryEl.classList.toggle('hidden', !telemetryHtml);
  }
  listEl.innerHTML = renderSessionHistoryHtml(sessions, {
    escapeHtml,
    formatRelative,
    formatDuration,
  });
  if (subSectionEl && subListEl) {
    const subagentsCount = sessions.filter((s) => s && s.parent_session_id).length;
    const subHistoryHtml = renderSubagentHistoryHtml(sessions, {
      escapeHtml,
      formatRelative,
      formatDuration,
    });
    if (subHistoryHtml) {
      subListEl.innerHTML = subHistoryHtml;
      if (subCountEl) subCountEl.textContent = `${subagentsCount}`;
      subSectionEl.classList.remove('hidden');
    } else {
      subListEl.innerHTML = '';
      if (subCountEl) subCountEl.textContent = '';
      subSectionEl.classList.add('hidden');
    }
  }
}

function setChatHarnessPopoverOpen(open) {
  const pop = $('chatHarnessPopover');
  const pill = $('btnChatHarnessPill');
  if (!pop || !pill) return;
  const next = Boolean(open);
  if (next) setChatModePopoverOpen(false);
  pop.classList.toggle('hidden', !next);
  pill.setAttribute('aria-expanded', next ? 'true' : 'false');
  pill.classList.toggle('popover-open', next);
}

function setChatModePopoverOpen(open) {
  const pop = $('chatModePopover');
  const pill = $('btnChatModePill');
  if (!pop || !pill) return;
  const next = Boolean(open);
  if (next) {
    const hPop = $('chatHarnessPopover');
    const hPill = $('btnChatHarnessPill');
    hPop?.classList.add('hidden');
    hPill?.setAttribute('aria-expanded', 'false');
    hPill?.classList.remove('popover-open');
  }
  pop.classList.toggle('hidden', !next);
  pill.setAttribute('aria-expanded', next ? 'true' : 'false');
  pill.classList.toggle('popover-open', next);
}

function closeComposerPopovers() {
  setChatModePopoverOpen(false);
  setChatHarnessPopoverOpen(false);
}

function syncChatPipelineProfileSelect({ resetFromItem = false } = {}) {
  const sel = $('chatPipelineProfileSelect');
  const isAgent = isAgentChannel(state.activeItem);
  if (resetFromItem) {
    state.chatPipelineProfile = normalizePipelineProfile(
      state.activeItem?.pipeline_profile ?? state.activeItem?.pipelineProfile,
      DEFAULT_PIPELINE_PROFILE
    );
  } else {
    state.chatPipelineProfile = normalizePipelineProfile(
      state.chatPipelineProfile,
      DEFAULT_PIPELINE_PROFILE
    );
  }
  if (!sel) return;
  sel.classList.toggle('hidden', isAgent);
  if (!isAgent) {
    sel.value = state.chatPipelineProfile;
  }
}

function setChatAction(action) {
  const isAgent = isAgentChannel(state.activeItem);
  const allowHandsOn = isFeatureEnabled('handsOnAgents');
  const next = normalizeChatAction(action, isAgent, { allowHandsOn });
  state.chatAction = next;
  const popover = $('chatModePopover');
  if (popover) {
    popover.innerHTML = renderModePopoverOptionsHtml({
      isAgent,
      activeAction: next,
      allowHandsOn,
      escapeHtml,
    });
  }
  const meta = getComposerModeMeta(next, isAgent, { allowHandsOn });
  const pillIcon = $('chatModePillIcon');
  const pillLabel = $('chatModePillLabel');
  if (pillIcon) {
    pillIcon.innerHTML = meta.iconName
      ? renderIcon(meta.iconName, { size: 14 })
      : escapeHtml(meta.icon);
  }
  if (pillLabel) pillLabel.textContent = meta.short;
  const pill = $('btnChatModePill');
  if (pill) {
    pill.classList.toggle('mode-orchestrate', !isAgent && next === 'orchestrate');
    pill.classList.toggle('mode-active', next !== 'message' && (!(!isAgent && next === 'orchestrate')));
    pill.title = `Mode: ${meta.label} — click to switch`;
  }
  const input = $('chatInput');
  if (input) {
    input.placeholder = getChatInputPlaceholder({
      action: next,
      isAgent,
      isWorkspaceAgent: Boolean(isAgent && state.activeItem?.project === 'general'),
      allowHandsOn,
    });
  }
  if (state.activeItemId) {
    syncChatHarnessPicker({ resetSelection: false });
  }
  syncChatPipelineProfileSelect();
  setChatModePopoverOpen(false);
}

function autoResizeChatInput() {
  const input = $('chatInput');
  if (!input) return;
  input.style.height = 'auto';
  const maxH = isMobileViewport() ? 120 : 140;
  input.style.height = `${Math.min(input.scrollHeight, maxH)}px`;
}

function updateChatScrollButton() {
  chatScrollController.syncScrollButton($('chatTimeline'), $('btnChatScrollBottom'));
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

let lastSidebarChatModel = null;
let chatPickerController = null;
let itemOpenSeq = 0;

function buildProposalsByItemMap(proposalCtx) {
  const proposalsByItem = new Map();
  for (const p of state.proposals || []) {
    if (!p.item_id) continue;
    if (!proposalsByItem.has(p.item_id)) proposalsByItem.set(p.item_id, []);
    proposalsByItem.get(p.item_id).push(p);
  }
  for (const [id, list] of proposalsByItem.entries()) {
    const { liveBlockers, suggestedChanges } = partitionProposals(list, proposalCtx);
    proposalsByItem.set(id, [...liveBlockers, ...suggestedChanges]);
  }
  return proposalsByItem;
}

function buildSidebarChatModel(proposalCtx, approvalCounts) {
  const proposalsByItem = buildProposalsByItemMap(proposalCtx);
  return groupSidebarChatsByProject({
    projects: state.projects,
    items: state.items,
    agents: state.agents,
    proposalsByItem,
    approvalCounts,
    activeProject: state.project,
    activeItemId: state.activeItemId,
    filter: state.sidebarChatFilter,
    query: state.sidebarChatQuery,
    collapsedProjects: state.collapsedProjectGroups,
    expandedOlderProjects: state.expandedOlderProjects,
    partitionCtx: proposalCtx,
    getActivityTime: getItemActivityTime,
    visibleLimit: DEFAULT_VISIBLE_THREADS_PER_PROJECT,
    getVpsStatus: getProjectVpsStatus,
  });
}

function syncSidebarActiveThreadHighlight() {
  const projectList = $('projectList');
  if (!projectList) return;
  const pane2Id = state.splitChat.open ? state.splitChat.itemId : null;
  projectList.querySelectorAll('[data-open-chat-thread]').forEach((btn) => {
    const id = btn.dataset.openChatThread;
    btn.classList.toggle('active', Boolean(state.activeItemId && id === state.activeItemId));
    btn.classList.toggle('active-pane2', Boolean(pane2Id && id === pane2Id));
  });
}

function isChatDrawerDocked() {
  const drawer = $('itemDrawer');
  const stage = $('chatWorkspaceStage');
  return Boolean(drawer && stage && drawer.classList.contains('is-docked') && stage.contains(drawer));
}

function renderChatStageEmptyHtml() {
  return `
    <div class="chat-stage-empty hidden" id="chatStageEmpty">
      <div class="chat-stage-empty-card">
        <div class="chat-stage-empty-icon" aria-hidden="true">${renderIcon('message-square', { size: 22 })}</div>
        <h3>Select a conversation</h3>
        <p class="muted small">Pick a project agent or ticket chat from the sidebar, or create a new item.</p>
        <div class="chat-stage-empty-actions">
          <button type="button" class="btn btn-agent btn-sm" data-stage-open-agent="1">${renderIcon('sparkles', { size: 13 })} Workspace Agent</button>
          <button type="button" class="btn btn-primary btn-sm" data-stage-new-item="1">+ New Item</button>
        </div>
      </div>
    </div>
  `;
}

function syncDockedChatStageVisibility() {
  if (!isChatDrawerDocked()) return;
  const hasActive = Boolean(state.activeItemId);
  const drawer = $('itemDrawer');
  const empty = $('chatStageEmpty');
  if (empty) empty.classList.toggle('hidden', hasActive);
  if (drawer) {
    drawer.classList.toggle('hidden', !hasActive);
    drawer.setAttribute('aria-hidden', hasActive ? 'false' : 'true');
  }
  $('drawerBackdrop')?.classList.add('hidden');
}

function dockItemDrawer() {
  const mainContent = $('mainContent');
  const drawer = $('itemDrawer');
  if (!mainContent || !drawer) return false;
  mainContent.classList.add('is-chat-split');
  let stage = $('chatWorkspaceStage');
  if (!stage || !mainContent.contains(stage)) {
    mainContent.innerHTML = `<div class="chat-workspace-stage" id="chatWorkspaceStage">${renderChatStageEmptyHtml()}</div>`;
    stage = $('chatWorkspaceStage');
    stage?.addEventListener('click', (e) => {
      if (e.target.closest('[data-stage-open-agent]')) {
        openProjectAgent(state.project === 'all' ? 'general' : state.project);
      } else if (e.target.closest('[data-stage-new-item]')) {
        openCreateItemModal();
      }
    });
  }
  if (stage && !stage.contains(drawer)) {
    stage.appendChild(drawer);
  }
  drawer.classList.add('is-docked');
  $('drawerBackdrop')?.classList.add('hidden');
  syncDockedChatStageVisibility();
  syncSplitCanvasCoordination();
  return true;
}

function undockItemDrawer({ closeIfDocked = true } = {}) {
  undockCanvasSheet({
    ...getCanvasSheetRefs(),
    inspectorOpen: closeIfDocked ? false : Boolean(state.inspectorOpen),
  });
  state.canvasSheet = closeCanvasSheetState(state.canvasSheet);
  closeSplitChat({ restoreSidebar: false });
  const mainContent = $('mainContent');
  const drawer = $('itemDrawer');
  const host = $('drawerOverlayHost');
  mainContent?.classList.remove('is-chat-split');
  const wasDocked = Boolean(
    drawer &&
      (drawer.classList.contains('is-docked') || (host && drawer.parentElement !== host))
  );
  if (!wasDocked) return false;
  drawer.classList.remove('is-docked');
  if (host && drawer.parentElement !== host) {
    host.appendChild(drawer);
  }
  if (closeIfDocked) {
    closeItemDrawer();
  }
  syncChatReturnOriginPill();
  return true;
}

function ensureDesktopChatSplit({ skipAutoOpen = false } = {}) {
  dockItemDrawer();
  if (skipAutoOpen) {
    syncDockedChatStageVisibility();
    syncChatReturnOriginPill();
    return;
  }
  const proposalCtx = getProposalPartitionContext();
  const approvalCounts = computeProjectApprovalCounts(
    state.proposals,
    proposalCtx.itemMap,
    proposalCtx
  );
  const model = lastSidebarChatModel || buildSidebarChatModel(proposalCtx, approvalCounts);
  const targetThreadId = resolveDefaultChatThread({
    groups: model.groups,
    activeProject: state.project,
    activeItemId: state.activeItemId,
    lastThreadByScope: state.lastThreadByScope,
    agents: state.agents,
  });

  if (targetThreadId && targetThreadId !== state.activeItemId) {
    openItemDrawer(targetThreadId, 'chat').catch(() => {});
  } else {
    syncDockedChatStageVisibility();
    syncChatReturnOriginPill();
  }
}

function renderSidebar() {
  applySidebarCollapsedState();
  const projectList = $('projectList');
  const openCount = (slug) =>
    state.items.filter(
      (i) =>
        !isSystemChannelItem(i) &&
        (slug === 'all' || i.project === slug) &&
        i.status !== 'done' &&
        i.status !== 'wont_fix'
    ).length;

  const proposalCtx = getProposalPartitionContext();
  const approvalCounts = computeProjectApprovalCounts(
    state.proposals,
    proposalCtx.itemMap,
    proposalCtx
  );

  // Update boxed All Projects global scope card above divider
  const allOpenCount = openCount('all');
  const globalScopeCard = $('sidebarGlobalScope');
  if (globalScopeCard) {
    globalScopeCard.classList.toggle('active', state.project === 'all');
  }
  const globalScopeCount = $('globalScopeCount');
  if (globalScopeCount) globalScopeCount.textContent = String(allOpenCount);
  const globalBlockerDot = $('globalScopeBlockerDot');
  if (globalBlockerDot) {
    const allBlockers = approvalCounts.all.blockers;
    globalBlockerDot.classList.toggle('hidden', allBlockers <= 0);
    globalBlockerDot.title =
      allBlockers > 0
        ? `${allBlockers} live blocker${allBlockers === 1 ? '' : 's'} across projects`
        : '';
  }

  // Render upgraded Project-Grouped Chat Sidebar into #projectList
  const sidebarModel = buildSidebarChatModel(proposalCtx, approvalCounts);
  lastSidebarChatModel = sidebarModel;
  projectList.innerHTML = renderProjectGroupedSidebarHtml(sidebarModel);

  // Sync sidebar filter pill active states
  document.querySelectorAll('[data-sidebar-chat-filter]').forEach((btn) => {
    const isActive = btn.dataset.sidebarChatFilter === state.sidebarChatFilter;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
  });

  // Preserve flat project list inside #mobileProjectList sheet
  const allHtml = `
    <button class="project-item ${state.project === 'all' ? 'active' : ''}" data-project="all">
      <span class="project-dot" style="background: var(--accent)"></span>
      <span class="project-name">All Projects</span>
      <span class="project-count">${allOpenCount}</span>
    </button>
  `;

  const visibleProjects = state.projects.filter((p) => {
    if (p.slug !== 'general') return true;
    return shouldShowGeneralProject({
      openCount: openCount('general'),
      pendingApprovals: approvalCounts.byProject.general?.total || 0,
      isActive: state.project === 'general',
    });
  });

  const mobileProjectsHtml = visibleProjects
    .map((p) => {
      const ag = getAgentForProject(p.slug);
      const agBusy = ag && (isItemWaitingApproval(ag) || isItemLiveSession(ag));
      const vps = getProjectVpsStatus(p);
      const vpsBadge =
        vps.state === 'provisioning'
          ? `<span class="project-vps-indicator is-provisioning" title="${escapeHtml(vps.label)}">${renderIcon('clock', { size: 13 })}</span>`
          : vps.state === 'failed'
            ? `<span class="project-vps-indicator is-failed" title="${escapeHtml(`Provision failed: ${vps.error}`)}">${renderIcon('alert-triangle', { size: 13 })}</span>`
            : '';
      const projApprovals = approvalCounts.byProject[p.slug] || { total: 0, blockers: 0, stale: 0 };
      const blockerDotHtml =
        projApprovals.blockers > 0
          ? `<span class="scope-blocker-dot" title="${escapeHtml(
              `${projApprovals.blockers} live blocker${projApprovals.blockers === 1 ? '' : 's'}`
            )}" aria-hidden="true"></span>`
          : '';
      const tipParts = [p.description || p.name];
      if (p.slug !== 'general') {
        tipParts.push(vps.path ? `${vps.label}: ${vps.path}` : vps.label);
      }
      if (projApprovals.total > 0) {
        tipParts.push(
          `${projApprovals.total} pending approval${projApprovals.total === 1 ? '' : 's'}`
        );
      }
      return `
      <div class="project-item ${state.project === p.slug ? 'active' : ''}" data-project="${escapeHtml(p.slug)}" role="button" tabindex="0" title="${escapeHtml(tipParts.join(' · '))}">
        <span class="project-dot" style="background: ${sanitizeHexColor(p.color)}"></span>
        <span class="project-name">${escapeHtml(p.name)}</span>
        ${vpsBadge}
        ${blockerDotHtml}
        <span class="project-count">${openCount(p.slug)}</span>
        <button type="button" class="project-agent-btn ${agBusy ? 'is-busy' : ''}" data-open-project-agent="${escapeHtml(p.slug)}" title="Chat with ${escapeHtml(p.slug === 'general' ? 'Workspace' : p.name)} Agent">${renderIcon('sparkles', { size: 13 })}</button>
        <button type="button" class="project-edit-btn" data-edit-project="${escapeHtml(p.slug)}" title="Edit project">${renderIcon('pencil', { size: 13 })}</button>
      </div>
    `;
    })
    .join('');

  const mobileProjectList = $('mobileProjectList');
  if (mobileProjectList) mobileProjectList.innerHTML = allHtml + mobileProjectsHtml;

  const wsAgent = getAgentForProject('general');
  const wsBadge = $('workspaceAgentBadge');
  if (wsBadge) {
    const wsWaiting = wsAgent && isItemWaitingApproval(wsAgent);
    const wsLive = wsAgent && isItemLiveSession(wsAgent);
    wsBadge.innerHTML = wsWaiting ? renderIcon('hand', { size: 11 }) : '●';
    wsBadge.classList.toggle('hidden', !wsWaiting && !wsLive);
  }

  const activeCount = state.runners?.active?.length || 0;
  const runBadge = $('runnerActiveBadge');
  if (runBadge) {
    runBadge.textContent = String(activeCount);
    runBadge.classList.toggle('hidden', activeCount <= 0);
  }

  const quotaAlerts = getQuotaHealthBadgeCount(state.quota);
  const quotaBadge = $('quotaAlertBadge');
  if (quotaBadge) {
    quotaBadge.textContent = String(quotaAlerts);
    quotaBadge.classList.toggle('hidden', quotaAlerts <= 0);
  }
  const qaCounts = qaWorkbenchController.getNavBadgeCounts();
  const qaAlertBadge = $('qaAlertBadge');
  if (qaAlertBadge) {
    qaAlertBadge.textContent = String(qaCounts.total);
    qaAlertBadge.classList.toggle('hidden', qaCounts.total <= 0);
    qaAlertBadge.classList.toggle('badge-warn', qaCounts.blockers > 0);
    qaAlertBadge.classList.toggle('badge-accent', qaCounts.blockers === 0);
  }
  if ($('navQa')) {
    $('navQa').title =
      qaCounts.blockers > 0
        ? `QA Workbench — ${qaCounts.blockers} open blocker${qaCounts.blockers === 1 ? '' : 's'}${qaCounts.liveRuns > 0 ? `, ${qaCounts.liveRuns} live run` : ''}`
        : qaCounts.liveRuns > 0
          ? `QA Workbench — ${qaCounts.liveRuns} live QA run${qaCounts.liveRuns === 1 ? '' : 's'}`
          : 'QA Workbench & Living Functionality Tree';
  }
  const quotaOverall = formatQuotaStatusMeta(state.quota?.overallStatus || 'unknown');
  const quotaStatusText = $('quotaStatusText');
  if (quotaStatusText) {
    quotaStatusText.textContent = state.quota ? quotaOverall.label : '—';
  }
  if ($('navUsage')) {
    $('navUsage').title = state.quota
      ? `Quota & Usage Dashboard — ${quotaOverall.label}`
      : 'Quota & Usage Dashboard';
  }

  // Sync mobile bottom nav badges (project-scoped for Inbox/Board/Approvals, global for Runners)
  const scopedAttention = getAttentionCount(state.project);
  const scopedOpenCount = openCount(state.project);
  const scopedApprovals =
    state.project === 'all'
      ? approvalCounts.all
      : approvalCounts.byProject[state.project] || { total: 0, blockers: 0, stale: 0 };

  const mobileInboxBadge = $('mobileInboxBadge');
  if (mobileInboxBadge) {
    mobileInboxBadge.textContent = String(scopedAttention);
    mobileInboxBadge.classList.toggle('hidden', scopedAttention <= 0);
  }
  const mobileBoardBadge = $('mobileBoardBadge');
  if (mobileBoardBadge) {
    mobileBoardBadge.textContent = String(scopedOpenCount);
    mobileBoardBadge.classList.toggle('hidden', scopedOpenCount <= 0);
  }
  const mobilePropBadge = $('mobileProposalsBadge');
  if (mobilePropBadge) {
    mobilePropBadge.textContent = String(scopedApprovals.total);
    mobilePropBadge.classList.toggle('hidden', scopedApprovals.total <= 0);
    mobilePropBadge.classList.toggle('is-blocker', scopedApprovals.blockers > 0);
  }
  const mobileRunBadge = $('mobileRunnerBadge');
  if (mobileRunBadge) {
    mobileRunBadge.textContent = String(activeCount);
    mobileRunBadge.classList.toggle('hidden', activeCount <= 0);
  }
  const mobileQaBadge = $('mobileQaBadge');
  if (mobileQaBadge) {
    mobileQaBadge.textContent = String(qaCounts.total);
    mobileQaBadge.classList.toggle('hidden', qaCounts.total <= 0);
    mobileQaBadge.classList.toggle('is-blocker', qaCounts.blockers > 0);
  }

  document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
    const isActive =
      btn.dataset.view === state.view ||
      (btn.dataset.view === 'board' && state.view === 'list');
    btn.classList.toggle('active', isActive);
  });
  document.querySelectorAll('.bottom-nav-item[data-view]').forEach((btn) => {
    const isActive =
      btn.dataset.view === state.view ||
      (btn.dataset.view === 'board' && state.view === 'list');
    btn.classList.toggle('active', isActive);
  });
  const moreBtn = $('btnMobileMore');
  if (moreBtn) moreBtn.classList.toggle('active', state.view === 'list' || state.view === 'usage');

  const runnersList = state.runners?.runners || [];
  const online = state.runners?.onlineRunners || 0;
  const restartingCount = runnersList.filter((r) =>
    ['pending', 'draining', 'restarting'].includes(r.restartState?.status)
  ).length;
  const dot = $('runnerStatusDot');
  const txt = $('runnerStatusText');
  const mDot = $('mobileRunnerStatusDot');
  const mTxt = $('mobileRunnerStatusText');
  if (dot) dot.className = 'dot';
  if (mDot) mDot.className = 'dot';
  if (restartingCount > 0 && online === 0) {
    dot?.classList.add('warn');
    if (mDot) mDot.classList.add('warn');
    const mobileLabel = `${restartingCount} runner${restartingCount === 1 ? '' : 's'} restarting…`;
    if (txt) txt.textContent = 'Restarting…';
    if (mTxt) mTxt.textContent = mobileLabel;
    if ($('navRunners')) $('navRunners').title = `Activity — ${mobileLabel}`;
  } else if (online > 0) {
    if (restartingCount > 0) {
      dot?.classList.add('warn');
      if (mDot) mDot.classList.add('warn');
    }
    const mobileLabel =
      restartingCount > 0
        ? `${online} online · restarting…`
        : `${online} runner${online === 1 ? '' : 's'} online`;
    if (txt) txt.textContent = restartingCount > 0 ? `${online} online · …` : `${online} online`;
    if (mTxt) mTxt.textContent = mobileLabel;
    if ($('navRunners')) $('navRunners').title = `Activity — ${mobileLabel}`;
  } else {
    dot?.classList.add('offline');
    if (mDot) mDot.classList.add('offline');
    if (txt) txt.textContent = 'Offline';
    if (mTxt) mTxt.textContent = 'No runners online';
    if ($('navRunners')) $('navRunners').title = 'Activity — No runners online';
  }

  const hideAuthControls = !state.config.authEnabled;
  $('btnLogout')?.classList.toggle('hidden', hideAuthControls);
  $('sidebarMenuLogoutDivider')?.classList.toggle('hidden', hideAuthControls);
  $('btnSheetLogout')?.classList.toggle('hidden', hideAuthControls);
  syncTopbarMoreMenu();
}

function syncTopbarMoreMenu() {
  if (!topbarMoreMenuController) return;
  const runnersList = state.runners?.runners || [];
  const runnerRestarting = runnersList.filter((r) =>
    ['pending', 'draining', 'restarting'].includes(r.restartState?.status)
  ).length;
  topbarMoreMenuController.syncState({
    activeView: state.view,
    runnerOnline: state.runners?.onlineRunners || 0,
    runnerRestarting,
    activeRunners: state.runners?.active?.length || 0,
    quotaAlerts: getQuotaHealthBadgeCount(state.quota),
  });
}

function renderTopbar() {
  const projMap = getProjectMap();
  const appShell = $('appShell');
  if (appShell) appShell.dataset.view = state.view;
  const titleEl = $('pageTitle');
  const countEl = $('itemCountPill');
  const scoped = isScopedView(state.view);
  const isDesktopChats = isDesktopChatSplit({
    view: state.view,
    isCompactViewport: isCompactWorkbenchViewport(),
  });
  const showFilters =
    (!isDesktopChats && state.view === 'inbox') || state.view === 'board' || state.view === 'list';
  if (!showFilters && state.mobileFiltersOpen) {
    state.mobileFiltersOpen = false;
  }

  const viewTabs = $('viewTabs');
  if (viewTabs) {
    const primaryTabs = Array.from(viewTabs.querySelectorAll('[role="tab"]'));
    const primaryViews = primaryTabs.map((tab) => tab.dataset.view).filter(Boolean);
    primaryTabs.forEach((tab) => {
      const isActive =
        tab.dataset.view === state.view ||
        (tab.dataset.view === 'board' && state.view === 'list');
      tab.classList.toggle('active', isActive);
      tab.setAttribute('aria-selected', isActive ? 'true' : 'false');
      if (isActive && tab.dataset.view) {
        lastPrimaryTabView = tab.dataset.view;
      }
    });
    const rovingView = resolvePrimaryTabRovingView({
      activeView: state.view,
      primaryViews,
      lastPrimaryView: lastPrimaryTabView,
    });
    primaryTabs.forEach((tab) => {
      tab.setAttribute('tabindex', tab.dataset.view === rovingView ? '0' : '-1');
    });
  }
  syncTopbarMoreMenu();

  const isTasksView = state.view === 'board' || state.view === 'list';
  $('tasksViewModeBar')?.classList.toggle('hidden', !isTasksView);
  const btnTasksBoard = $('btnTasksBoard');
  const navListBtn = $('navList');
  if (btnTasksBoard) {
    const activeBoard = state.view === 'board';
    btnTasksBoard.classList.toggle('active', activeBoard);
    btnTasksBoard.setAttribute('aria-pressed', activeBoard ? 'true' : 'false');
  }
  if (navListBtn) {
    const activeList = state.view === 'list';
    navListBtn.classList.toggle('active', activeList);
    navListBtn.setAttribute('aria-pressed', activeList ? 'true' : 'false');
  }

  const proposalCtx = getProposalPartitionContext();
  const approvalCounts = computeProjectApprovalCounts(
    state.proposals,
    proposalCtx.itemMap,
    proposalCtx
  );
  const scopedApprovals =
    state.project === 'all'
      ? approvalCounts.all
      : approvalCounts.byProject[state.project] || { total: 0, blockers: 0, stale: 0 };

  const scopedAttention = getAttentionCount(state.project);
  const inboxBadge = $('inboxBadge');
  if (inboxBadge) {
    inboxBadge.textContent = String(scopedAttention);
    inboxBadge.classList.toggle('hidden', scopedAttention <= 0);
  }

  const propBadge = $('proposalsBadge');
  if (propBadge) {
    propBadge.textContent = String(scopedApprovals.total);
    propBadge.classList.toggle('hidden', scopedApprovals.total <= 0);
    propBadge.classList.toggle('badge-warn', scopedApprovals.blockers > 0);
    propBadge.classList.toggle('badge-accent', scopedApprovals.blockers === 0);
  }

  const filterSummary = summarizeActiveFilters({
    q: state.q,
    type: state.type,
    priority: state.priority,
  });
  $('topbarFilterAnchor')?.classList.toggle('hidden', !showFilters);
  $('searchWrap')?.classList.toggle('hidden', !showFilters);
  $('filterType')?.classList.toggle('hidden', !showFilters);
  $('filterPriority')?.classList.toggle('hidden', !showFilters);
  $('btnMobileFilters')?.classList.toggle('hidden', !showFilters);
  $('btnMobileFilters')?.classList.toggle('has-active-filters', showFilters && filterSummary.hasActive);
  $('topbarFilters')?.classList.toggle('hidden', !showFilters);
  $('topbarFilters')?.classList.toggle('mobile-open', showFilters && state.mobileFiltersOpen);
  $('topbarFilters')?.classList.toggle('is-open', showFilters && state.mobileFiltersOpen);
  $('btnMobileFilters')?.setAttribute(
    'aria-expanded',
    showFilters && state.mobileFiltersOpen ? 'true' : 'false'
  );
  $('mobileFilterActiveDot')?.classList.toggle('hidden', !filterSummary.hasActive);
  const filterBtnLabel = $('filterBtnLabel');
  if (filterBtnLabel) {
    filterBtnLabel.textContent = filterSummary.hasActive
      ? `Filters (${filterSummary.activeCount})`
      : 'Filters';
  }
  if ($('btnMobileFilters')) {
    $('btnMobileFilters').title = filterSummary.hasActive
      ? `Search & filters: ${filterSummary.summary}`
      : 'Search & filters (/)';
  }
  $('btnClearFilters')?.classList.toggle('hidden', !filterSummary.hasActive);

  const activeProj = state.project === 'all' ? null : projMap.get(state.project);
  const scopeColor = activeProj ? sanitizeHexColor(activeProj.color) : 'var(--accent)';
  $('mobileProjectLabel').textContent = activeProj ? activeProj.name : 'All Projects';
  $('mobileProjectDot').style.background = scopeColor;
  $('btnMobileProjectSheet').classList.toggle('hidden', !scoped);
  $('topbarScopeDot')?.classList.toggle('hidden', !scoped);
  if ($('topbarScopeDot')) $('topbarScopeDot').style.background = scopeColor;
  $('topbarScopeIndicator')?.classList.toggle('mobile-hide-title', scoped);
  titleEl.classList.toggle('mobile-hide-title', scoped);

  const agentScope = !scoped || state.project === 'all' ? 'general' : state.project;
  const agentProj = agentScope === 'general' ? null : projMap.get(agentScope);
  const topbarAgent = getAgentForProject(agentScope);
  const topbarAgentLabel = $('topbarAgentLabel');
  const topbarAgentDot = $('topbarAgentDot');
  const topbarAgentBtn = $('btnOpenProjectAgent');
  const resolvedAgentTitle =
    !agentProj || agentProj.slug === 'general' ? 'Workspace Agent' : `${agentProj.name} Agent`;
  if (topbarAgentLabel) {
    topbarAgentLabel.textContent = resolvedAgentTitle;
  }
  if (topbarAgentBtn) {
    topbarAgentBtn.title = `Chat with ${resolvedAgentTitle}`;
    topbarAgentBtn.setAttribute('aria-label', `Open ${resolvedAgentTitle}`);
  }
  if (topbarAgentDot) {
    const busy = topbarAgent && (isItemWaitingApproval(topbarAgent) || isItemLiveSession(topbarAgent));
    topbarAgentDot.classList.toggle('hidden', !busy);
    topbarAgentDot.classList.toggle('waiting', Boolean(topbarAgent && isItemWaitingApproval(topbarAgent)));
  }

  renderMobileProjectStrip({ approvalCounts, proposalCtx, scoped });

  if (state.view === 'proposals') {
    titleEl.textContent = activeProj ? activeProj.name : 'All Projects';
    countEl.textContent = `${scopedApprovals.total} pending`;
  } else if (state.view === 'runners') {
    titleEl.textContent = 'Host Runners, Live Sessions & Telemetry';
    const online = state.runners?.onlineRunners || 0;
    countEl.textContent = `${online} online · ${state.runners?.active?.length || 0} running`;
  } else if (state.view === 'usage') {
    titleEl.textContent = 'Quota Monitoring & Usage Dashboard';
    const overall = formatQuotaStatusMeta(state.quota?.overallStatus || 'unknown');
    countEl.textContent = `${overall.icon} ${overall.label}`;
  } else if (state.view === 'qa') {
    titleEl.textContent = activeProj ? `${activeProj.name} · QA` : 'All Projects · QA';
    const qaCounts = qaWorkbenchController.getNavBadgeCounts();
    if (state.project === 'all' || state.project === 'general') {
      const projCount = state.qa.overview?.projects?.length || 0;
      countEl.textContent = `${projCount} project${projCount === 1 ? '' : 's'} · ${qaCounts.blockers} blocker${qaCounts.blockers === 1 ? '' : 's'}`;
    } else {
      const projQa = state.qa.byProject[state.project];
      const modCount = projQa?.state?.tree_snapshot?.modules?.length || 0;
      countEl.textContent = `${modCount} module${modCount === 1 ? '' : 's'} · ${qaCounts.blockers} blocker${qaCounts.blockers === 1 ? '' : 's'}`;
    }
  } else if (state.view === 'knowledge') {
    titleEl.textContent = activeProj ? `${activeProj.name} · Knowledge` : 'All Projects · Knowledge';
    const noteCount = state.knowledge?.notes?.length || 0;
    countEl.textContent = `${noteCount} ${noteCount === 1 ? 'note' : 'notes'}`;
  } else if (state.view === 'inbox') {
    titleEl.textContent = activeProj ? activeProj.name : 'All Projects';
    const items = getFilteredItems();
    countEl.textContent = `${items.length} ${items.length === 1 ? 'thread' : 'threads'}`;
  } else {
    titleEl.textContent = activeProj ? activeProj.name : 'All Projects';
    const items = getFilteredItems();
    countEl.textContent = `${items.length} ${items.length === 1 ? 'item' : 'items'}`;
  }
}

function renderMobileProjectStrip({ approvalCounts, proposalCtx, scoped }) {
  const strip = $('mobileProjectStrip');
  const track = $('mobileProjectStripTrack');
  if (!strip || !track) return;

  strip.classList.toggle('hidden', !scoped);
  if (!scoped) return;

  const chips = buildMobileProjectStripItems({
    projects: state.projects,
    items: state.items,
    proposals: state.proposals,
    agents: state.agents,
    activeProject: state.project,
    itemMap: proposalCtx.itemMap,
    partitionCtx: proposalCtx,
    approvalCounts,
  });

  const signature = chips
    .map(
      (c) =>
        `${c.slug}|${c.name}|${c.color}|${c.active ? 1 : 0}|${c.openCount}|${c.hasBlocker ? 1 : 0}|${c.hasLive ? 1 : 0}|${c.blockerCount}`
    )
    .join('\n');

  if (signature === lastMobileStripSignature && track.childElementCount > 0) {
    return;
  }

  const prevScrollLeft = track.scrollLeft;
  track.innerHTML = chips
    .map((chip) => {
      const dotHtml = chip.isAll
        ? `<span class="project-dot mobile-project-chip-dot is-all" aria-hidden="true"></span>`
        : `<span class="project-dot mobile-project-chip-dot" style="background:${sanitizeHexColor(chip.color)}" aria-hidden="true"></span>`;
      const indicatorHtml = chip.hasBlocker
        ? `<span class="mobile-chip-indicator is-blocker" title="Live blocker" aria-hidden="true"></span>`
        : chip.hasLive
          ? `<span class="mobile-chip-indicator is-live" title="Active run" aria-hidden="true"></span>`
          : '';
      const countHtml =
        chip.openCount > 0 ? `<span class="mobile-chip-count">${chip.openCount}</span>` : '';
      return `
        <button
          type="button"
          class="mobile-project-chip ${chip.active ? 'active' : ''} ${chip.hasBlocker ? 'has-blocker' : chip.hasLive ? 'has-live' : ''}"
          data-project="${escapeHtml(chip.slug)}"
          aria-pressed="${chip.active ? 'true' : 'false'}"
        >
          ${dotHtml}
          <span class="mobile-chip-name">${escapeHtml(chip.name)}</span>
          ${indicatorHtml}
          ${countHtml}
        </button>
      `;
    })
    .join('');
  lastMobileStripSignature = signature;
  track.scrollLeft = prevScrollLeft;
}

function scrollActiveMobileProjectChipIntoView() {
  const track = $('mobileProjectStripTrack');
  if (!track) return;
  const activeChip = track.querySelector('.mobile-project-chip.active');
  if (activeChip && typeof activeChip.scrollIntoView === 'function') {
    activeChip.scrollIntoView({ behavior: 'smooth', inline: 'nearest', block: 'nearest' });
  }
}

// ---- Board / List / Proposals / Runners Views ----

function getProposalPartitionContext() {
  const itemMap = new Map();
  for (const item of state.items || []) itemMap.set(item.id, item);
  for (const agent of state.agents || []) itemMap.set(agent.id, agent);
  const activeSessionIds = state.runners
    ? new Set((state.runners.active || []).map((s) => s.id))
    : null;
  return { itemMap, activeSessionIds };
}

function renderProposalActionButtons(
  prop,
  { sizeClass = 'btn-xs', openItemId = '', showNoteInput = false } = {}
) {
  return renderProposalActionButtonsHtml(prop, {
    sizeClass,
    openItemId,
    showNoteInput,
    harnessesCatalog: state.harnesses,
  });
}

function renderInboxCard(item, projMap, proposalsByItem) {
  return renderMinimalInboxRowHtml(item, {
    projMap,
    activeProject: state.project,
    proposalsByItem,
    renderProposalActions: renderProposalActionButtons,
    formatRelative,
    getItemActivityIso,
    actionLabel,
    formatStatusLabel,
  });
}

function renderAgentInboxStrip(projMap) {
  const relevantAgents = [];
  const wsAgent = getAgentForProject('general');
  if (state.project === 'all') {
    if (wsAgent) relevantAgents.push(wsAgent);
    for (const a of state.agents) {
      if (a.project === 'general') continue;
      if (isItemWaitingApproval(a) || isItemLiveSession(a) || (a.messages_count || 0) > 0) {
        relevantAgents.push(a);
      }
    }
    // If no project agents have messages yet, show up to 2 project agents for quick discovery
    if (relevantAgents.length <= 1) {
      for (const a of state.agents) {
        if (a.project !== 'general' && relevantAgents.length < 3) relevantAgents.push(a);
      }
    }
  } else {
    const projAgent = getAgentForProject(state.project);
    if (projAgent) relevantAgents.push(projAgent);
    if (wsAgent && wsAgent.id !== projAgent?.id) relevantAgents.push(wsAgent);
  }

  if (!relevantAgents.length) return '';

  const cards = relevantAgents
    .map((a) => {
      const proj = projMap.get(a.project);
      const isWs = a.project === 'general';
      const waiting = isItemWaitingApproval(a);
      const live = isItemLiveSession(a);
      const pill = waiting
        ? `<span class="inbox-state-pill waiting">${renderIcon('hand', { size: 12 })} Approval</span>`
        : live
          ? `<span class="inbox-state-pill live">● Live</span>`
          : `<span class="agent-scope-chip">${isWs ? 'All Projects' : escapeHtml(proj?.name || a.project)}</span>`;
      const preview = a.last_message?.content
        ? stripMarkdownPreview(a.last_message.content, 95)
        : isWs
          ? 'Cross-project status, triage & coordination'
          : `Repo status, branches & backlog for ${proj?.name || a.project}`;
      return `
        <button type="button" class="agent-strip-card ${waiting ? 'is-waiting' : live ? 'is-live' : ''}" data-open-agent-id="${escapeHtml(a.id)}">
          <div class="agent-strip-top">
            <span class="agent-strip-title">${renderIcon('sparkles', { size: 14 })} ${escapeHtml(a.title)}</span>
            ${pill}
          </div>
          <div class="agent-strip-preview">${escapeHtml(preview)}</div>
        </button>
      `;
    })
    .join('');

  return `
    <div class="inbox-agents-strip">
      <div class="inbox-section-title">${renderIcon('sparkles', { size: 13 })} General Agents</div>
      <div class="agent-strip-grid">${cards}</div>
    </div>
  `;
}

function renderMobilePinnedAgentCard(pinnedAgent, projMap) {
  if (!pinnedAgent) return '';
  const rec = pinnedAgent.record;
  const proj = projMap.get(pinnedAgent.project);
  const isWs = pinnedAgent.isWorkspace;
  const stateClass = pinnedAgent.isWaiting
    ? 'is-waiting'
    : pinnedAgent.isLive
      ? 'is-live'
      : '';
  const statusPill = pinnedAgent.isWaiting
    ? `<span class="inbox-state-pill waiting">${renderIcon('hand', { size: 12 })} Approval</span>`
    : pinnedAgent.isLive
      ? `<span class="inbox-state-pill live">● Live</span>`
      : `<span class="agent-scope-chip">${isWs ? 'All Projects' : escapeHtml(proj?.name || pinnedAgent.project)}</span>`;
  const preview = rec?.last_message?.content
    ? stripMarkdownPreview(rec.last_message.content, 95)
    : isWs
      ? 'Cross-project status, triage & repo briefings'
      : `Repo status, branches & backlog for ${proj?.name || pinnedAgent.project}`;
  const scopeDotColor = isWs ? 'var(--accent)' : sanitizeHexColor(proj?.color);

  return `
    <button
      type="button"
      class="mobile-pinned-agent-card ${stateClass}"
      id="mobilePinnedAgentCard"
      data-open-project-agent="${escapeHtml(pinnedAgent.project)}"
    >
      <div class="mobile-pinned-agent-top">
        <span class="mobile-pinned-agent-title">
          <span class="project-dot" style="background:${scopeDotColor}" aria-hidden="true"></span>
          <span class="mobile-pinned-agent-star" aria-hidden="true">${renderIcon('sparkles', { size: 14 })}</span>
          <span>${escapeHtml(pinnedAgent.title)}</span>
        </span>
        ${statusPill}
      </div>
      <div class="mobile-pinned-agent-preview">${escapeHtml(preview)}</div>
    </button>
  `;
}

function renderInboxView({ skipAutoOpenThread = false } = {}) {
  if (isDesktopChatSplit({ view: state.view, isCompactViewport: isCompactWorkbenchViewport() })) {
    ensureDesktopChatSplit({ skipAutoOpen: skipAutoOpenThread });
    return;
  }
  undockItemDrawer({ closeIfDocked: true });

  const allFiltered = getFilteredItems();
  const projMap = getProjectMap();
  const proposalCtx = getProposalPartitionContext();
  const proposalsByItem = buildProposalsByItemMap(proposalCtx);

  const liveNowEntries = collectLiveNowEntries({
    items: allFiltered,
    agents: state.agents,
    activeProject: state.project,
    projMap,
    actionLabel,
    getActivityTime: getItemActivityTime,
  });
  const liveNowHtml = renderLiveNowStripHtml(liveNowEntries);
  const mobile = isMobileViewport();
  const attentionById = new Map(
    allFiltered.map((i) => [i.id, classifyInboxItemAttention(i, proposalsByItem, proposalCtx)])
  );
  const blockerItems = allFiltered.filter((i) => attentionById.get(i.id) === 'blocker');
  const suggestionItems = allFiltered.filter((i) => attentionById.get(i.id) === 'suggestion');
  const attentionItems = allFiltered.filter((i) => isItemWaitingApproval(i) || isItemLiveSession(i));
  const chatItems = allFiltered.filter((i) => (i.messages_count || 0) > 0);
  const openItems = allFiltered.filter((i) => i.status !== 'done' && i.status !== 'wont_fix');

  let visible = allFiltered;
  if (state.inboxFilter === 'blockers') visible = blockerItems;
  else if (state.inboxFilter === 'suggestions') visible = suggestionItems;
  else if (state.inboxFilter === 'attention') visible = attentionItems;
  else if (state.inboxFilter === 'chats') visible = chatItems;
  else if (state.inboxFilter === 'open') visible = openItems;

  const filterBarHtml = `
    <div class="inbox-filter-bar" id="inboxFilterBar">
      <button type="button" class="inbox-filter-chip ${state.inboxFilter === 'all' ? 'active' : ''}" data-inbox-filter="all">All <span>${allFiltered.length}</span></button>
      <button type="button" class="inbox-filter-chip ${blockerItems.length > 0 ? 'is-blocker-chip' : ''} ${state.inboxFilter === 'blockers' ? 'active' : ''}" data-inbox-filter="blockers">${renderIcon('hand', { size: 13 })} Live Blockers <span>${blockerItems.length}</span></button>
      <button type="button" class="inbox-filter-chip ${state.inboxFilter === 'suggestions' ? 'active' : ''}" data-inbox-filter="suggestions">${renderIcon('sparkles', { size: 13 })} Suggested Changes <span>${suggestionItems.length}</span></button>
      <button type="button" class="inbox-filter-chip ${state.inboxFilter === 'attention' ? 'active' : ''}" data-inbox-filter="attention">Needs Action <span>${attentionItems.length}</span></button>
      <button type="button" class="inbox-filter-chip ${state.inboxFilter === 'chats' ? 'active' : ''}" data-inbox-filter="chats">With Chat <span>${chatItems.length}</span></button>
      <button type="button" class="inbox-filter-chip ${state.inboxFilter === 'open' ? 'active' : ''}" data-inbox-filter="open">Open <span>${openItems.length}</span></button>
    </div>
  `;

  if (mobile) {
    const mobileGrouped = groupInboxItemsByProject({
      items: visible,
      projects: state.projects,
      agents: state.agents,
      proposalsByItem,
      activeProject: state.project,
      partitionCtx: proposalCtx,
      getActivityTime: getItemActivityTime,
    });
    const pinnedAgentHtml = renderMobilePinnedAgentCard(mobileGrouped.pinnedAgent, projMap);

    if (!visible.length) {
      $('mainContent').innerHTML = `
        <div class="inbox-view is-mobile-inbox">
          ${liveNowHtml}
          ${pinnedAgentHtml}
          ${filterBarHtml}
          <div class="empty-state">
            <h3>Nothing here right now</h3>
            <p class="muted">Tap <strong>+</strong> to log a bug or feature, or start chatting with <strong>${escapeHtml(mobileGrouped.pinnedAgent?.title || 'Workspace Agent')}</strong> above.</p>
          </div>
        </div>
      `;
      bindInboxListeners($('mainContent').querySelector('.inbox-view'));
      return;
    }

    let mobileSectionsHtml = '';
    if (state.project === 'all') {
      mobileSectionsHtml = mobileGrouped.groups
        .map((group) => {
          const ag = group.agent;
          const stateIndicatorHtml = group.hasBlocker
            ? `<span class="inbox-group-state is-blocker" title="Live blocker">${renderIcon('hand', { size: 12 })}${group.blockerCount > 0 ? ` ${group.blockerCount}` : ''}</span>`
            : group.hasLive
              ? `<span class="inbox-group-state is-live" title="Active run">●</span>`
              : '';
          const rowsHtml = group.items
            .map((item) =>
              renderMinimalInboxRowHtml(item, {
                projMap,
                activeProject: group.slug,
                proposalsByItem,
                renderProposalActions: renderProposalActionButtons,
                formatRelative,
                getItemActivityIso,
                actionLabel,
                formatStatusLabel,
              })
            )
            .join('');
          return `
            <section class="inbox-section inbox-project-group ${group.hasBlocker ? 'is-blockers' : group.hasLive ? 'is-live-group' : ''}" data-project-group="${escapeHtml(group.slug)}">
              <div class="inbox-project-group-header">
                <button
                  type="button"
                  class="inbox-project-group-scope-btn"
                  data-scope-project="${escapeHtml(group.slug)}"
                  title="Filter to ${escapeHtml(group.name)}"
                >
                  <span class="project-dot" style="background:${sanitizeHexColor(group.color)}" aria-hidden="true"></span>
                  <span class="inbox-project-group-name">${escapeHtml(group.name)}</span>
                  <span class="column-count">${group.items.length}</span>
                  ${stateIndicatorHtml}
                </button>
                <button
                  type="button"
                  class="inbox-project-agent-btn ${ag.isWaiting ? 'is-waiting' : ag.isLive ? 'is-live' : ''}"
                  data-open-project-agent="${escapeHtml(group.slug)}"
                  title="Chat with ${escapeHtml(ag.title)}"
                  aria-label="Open ${escapeHtml(ag.title)}"
                >
                  <span aria-hidden="true">${renderIcon('sparkles', { size: 13 })}</span>
                  <span>Agent</span>
                </button>
              </div>
              <div class="inbox-list">${rowsHtml}</div>
            </section>
          `;
        })
        .join('');
    } else {
      const scopedItems = mobileGrouped.groups.flatMap((g) => g.items);
      mobileSectionsHtml = `<div class="inbox-list">${scopedItems
        .map((i) => renderInboxCard(i, projMap, proposalsByItem))
        .join('')}</div>`;
    }

    $('mainContent').innerHTML = `
      <div class="inbox-view is-mobile-inbox">
        ${liveNowHtml}
        ${pinnedAgentHtml}
        ${filterBarHtml}
        ${mobileSectionsHtml}
      </div>
    `;
    bindInboxListeners($('mainContent').querySelector('.inbox-view'));
    return;
  }

  const agentsStripHtml = renderAgentInboxStrip(projMap);

  if (!visible.length) {
    $('mainContent').innerHTML = `
      <div class="inbox-view">
        ${liveNowHtml}
        ${agentsStripHtml}
        ${filterBarHtml}
        <div class="empty-state">
          <h3>Nothing here right now</h3>
          <p class="muted">Create a bug or feature request with <strong>+</strong> to start an agent conversation, or open a General Agent above.</p>
        </div>
      </div>
    `;
    bindInboxListeners($('mainContent').querySelector('.inbox-view'));
    return;
  }

  const sortByRecent = (arr) => [...arr].sort((a, b) => getItemActivityTime(b) - getItemActivityTime(a));

  let sectionsHtml = '';
  if (state.inboxFilter === 'all' || state.inboxFilter === 'attention') {
    const liveBlockerList = sortByRecent(visible.filter((i) => attentionById.get(i.id) === 'blocker'));
    const suggestedList = sortByRecent(visible.filter((i) => attentionById.get(i.id) === 'suggestion'));
    const groupedIds = new Set([...liveBlockerList.map((i) => i.id), ...suggestedList.map((i) => i.id)]);
    const restList = sortByRecent(visible.filter((i) => !groupedIds.has(i.id)));

    if (liveBlockerList.length) {
      sectionsHtml += `
        <section class="inbox-section is-blockers">
          <div class="inbox-section-header">
            <span>${renderIcon('hand', { size: 14 })} Live Blockers (Needs You Now)</span>
            <span class="column-count is-blocker">${liveBlockerList.length}</span>
          </div>
          <div class="inbox-list">${liveBlockerList.map((i) => renderInboxCard(i, projMap, proposalsByItem)).join('')}</div>
        </section>
      `;
    }
    if (suggestedList.length) {
      sectionsHtml += `
        <section class="inbox-section is-suggestions">
          <div class="inbox-section-header">
            <span>${renderIcon('sparkles', { size: 14 })} Suggested Changes</span>
            <span class="column-count">${suggestedList.length}</span>
          </div>
          <div class="inbox-list">${suggestedList.map((i) => renderInboxCard(i, projMap, proposalsByItem)).join('')}</div>
        </section>
      `;
    }
    if (restList.length) {
      sectionsHtml += `
        <section class="inbox-section">
          <div class="inbox-section-header">
            <span>${state.inboxFilter === 'attention' ? 'Active Runs' : 'Conversations &amp; Items'}</span>
            <span class="column-count">${restList.length}</span>
          </div>
          <div class="inbox-list">${restList.map((i) => renderInboxCard(i, projMap, proposalsByItem)).join('')}</div>
        </section>
      `;
    }
  } else {
    const sorted = sortByRecent(visible);
    sectionsHtml = `<div class="inbox-list">${sorted.map((i) => renderInboxCard(i, projMap, proposalsByItem)).join('')}</div>`;
  }

  $('mainContent').innerHTML = `
    <div class="inbox-view">
      ${liveNowHtml}
      ${agentsStripHtml}
      ${filterBarHtml}
      ${sectionsHtml}
    </div>
  `;
  bindInboxListeners($('mainContent').querySelector('.inbox-view'));
}

function bindInboxListeners(container = $('mainContent')) {
  if (
    !container ||
    container.id === 'chatWorkspaceStage' ||
    container.closest?.('#chatWorkspaceStage') ||
    container.querySelector?.('#chatWorkspaceStage')
  ) {
    return;
  }
  container.querySelectorAll('[data-open-agent-id]').forEach((btn) => {
    btn.addEventListener('click', () => openItemDrawer(btn.dataset.openAgentId, 'chat'));
  });
  container.querySelectorAll('[data-open-project-agent]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openProjectAgent(btn.dataset.openProjectAgent);
    });
  });
  container.querySelectorAll('[data-scope-project]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const slug = btn.dataset.scopeProject;
      if (!slug) return;
      state.project = slug;
      renderMain();
      scrollActiveMobileProjectChipIntoView();
    });
  });
  container.querySelectorAll('[data-inbox-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.inboxFilter = btn.dataset.inboxFilter;
      renderInboxView();
    });
  });

  bindProposalActionButtons(container);

  container.querySelectorAll('[data-cancel-session]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        const res = await api.cancelSession(btn.dataset.cancelSession);
        showToast(res?.forced ? 'Session force-stopped' : 'Stop signal sent', 'info');
        await refreshRunners();
        await refreshData();
      } catch (err) {
        btn.disabled = false;
        showToast(err.message, 'error');
      }
    });
  });

  container.querySelectorAll('[data-inbox-item]').forEach((card) => {
    const open = (e) => {
      if (e.target.closest('button, a, select, input')) return;
      openItemDrawer(card.dataset.inboxItem, 'chat');
    };
    card.addEventListener('click', open);
    card.addEventListener('keydown', (e) => {
      if (e.target.closest('button, a, select, input')) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        open(e);
      }
    });
  });
}

function renderBoardView() {
  const items = getFilteredItems();
  const projMap = getProjectMap();

  const statusTabsHtml = STATUS_COLUMNS.map((col) => {
    const count = items.filter((i) => i.status === col.key).length;
    const active = state.mobileBoardStatus === col.key ? 'active' : '';
    return `<button type="button" class="mobile-board-tab ${active}" data-board-status="${col.key}">${col.label} <span>${count}</span></button>`;
  }).join('');

  const colsHtml = STATUS_COLUMNS.map((col) => {
    const colItems = items.filter((i) => i.status === col.key);
    const activeColClass = state.mobileBoardStatus === col.key ? 'mobile-col-active' : '';
    const cardsHtml = colItems
      .map((item) =>
        renderBoardCardHtml(item, {
          projMap,
          activeProject: state.project,
          statusColumns: STATUS_COLUMNS,
          actionLabel,
        })
      )
      .join('');

    return `
      <div class="column ${activeColClass}" data-status="${col.key}">
        <div class="column-header">
          <div class="column-title">${col.label}</div>
          <span class="column-count">${colItems.length}</span>
        </div>
        ${cardsHtml || '<div class="muted small column-empty-hint">No items in this column</div>'}
      </div>
    `;
  }).join('');

  $('mainContent').innerHTML = `
    <div class="mobile-board-tabs" id="mobileBoardTabs">${statusTabsHtml}</div>
    <div class="board">${colsHtml}</div>
  `;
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
      const meta = getItemLiveMeta(item, { actionLabel });
      const rowStateClass = meta.isWaiting ? 'is-waiting' : meta.isLive ? 'is-live' : '';
      const livePill = renderListLiveIndicatorHtml(item, { actionLabel });
      return `
      <tr class="list-row ${rowStateClass}" data-item-id="${escapeHtml(item.id)}">
        <td><span class="item-id-chip">${escapeHtml(item.id)}</span></td>
        <td><span class="card-type-tag type-${escapeHtml(item.type)}">${escapeHtml(item.type)}</span></td>
        <td>
          <div class="list-title-cell">
            <strong>${escapeHtml(item.title)}</strong>
            ${livePill}
          </div>
        </td>
        <td>
          <span class="project-tag"><span class="project-dot" style="background:${sanitizeHexColor(proj?.color)}"></span>${escapeHtml(proj?.name || item.project)}</span>
        </td>
        <td>${renderQuickStatusSelectHtml(item, STATUS_COLUMNS)}</td>
        <td>${item.priority === 'critical' || item.priority === 'high' ? `<span class="priority-pill priority-${escapeHtml(item.priority)}">${escapeHtml(item.priority)}</span>` : `<span class="muted small">${escapeHtml(item.priority)}</span>`}</td>
        <td class="muted small">${item.messages_count || 0} msgs · ${formatRelative(getItemActivityIso(item))}</td>
        <td>${renderQuickDetailsButtonHtml(item, { className: 'table-details-btn' })}</td>
      </tr>
    `;
    })
    .join('');

  const mobileCards = items
    .map((item) => {
      const proj = projMap.get(item.project);
      const meta = getItemLiveMeta(item, { actionLabel });
      const cardStateClass = meta.isWaiting ? 'is-waiting' : meta.isLive ? 'is-live' : '';
      const livePill = renderListLiveIndicatorHtml(item, { actionLabel });
      return `
      <article class="card mobile-list-card ${cardStateClass}" data-item-id="${escapeHtml(item.id)}">
        <div class="card-top">
          <span class="card-id-group">
            ${meta.isActive ? `<span class="status-dot ${escapeHtml(meta.dotClass)}" aria-hidden="true"></span>` : ''}
            <span class="item-id-chip">${escapeHtml(item.id)}</span>
          </span>
          <div class="card-top-right">
            ${renderQuickStatusSelectHtml(item, STATUS_COLUMNS)}
            <span class="card-type-tag type-${escapeHtml(item.type)}">${escapeHtml(item.type)}</span>
            ${renderQuickDetailsButtonHtml(item)}
          </div>
        </div>
        <div class="card-title">${escapeHtml(item.title)}</div>
        <div class="card-meta">
          ${livePill}
          ${item.priority === 'critical' || item.priority === 'high' ? `<span class="priority-pill priority-${escapeHtml(item.priority)}">${escapeHtml(item.priority)}</span>` : ''}
          ${state.project === 'all' ? `<span class="project-tag"><span class="project-dot" style="background:${sanitizeHexColor(proj?.color)}"></span>${escapeHtml(proj?.name || item.project)}</span>` : ''}
          <span class="muted small" style="margin-left:auto;">${formatRelative(getItemActivityIso(item))}</span>
        </div>
      </article>
    `;
    })
    .join('');

  $('mainContent').innerHTML = `
    <div class="list-table-wrap">
      <table class="list-table">
        <thead><tr><th>ID</th><th>Type</th><th>Title</th><th>Project</th><th>Status</th><th>Priority</th><th>Activity</th><th class="list-actions-col"></th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <div class="mobile-list-cards">${mobileCards}</div>
  `;
  bindQuickStatusSelects($('mainContent'));
  bindQuickDetailsButtons($('mainContent'), 'list');
  $('mainContent').querySelectorAll('[data-item-id]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('select, button, a')) return;
      openItemFromView(el.dataset.itemId, { fromView: 'list', initialPane: 'chat' });
    });
  });
}

function renderProposalsView() {
  const partitionCtx = getProposalPartitionContext();
  const scopedProposals = filterProposalsByProject(
    state.proposals,
    state.project,
    partitionCtx.itemMap
  );

  if (!scopedProposals.length) {
    const totalPendingAll = state.proposals.length;
    if (state.project !== 'all' && totalPendingAll > 0) {
      const activeProj = getProjectMap().get(state.project);
      const projLabel = activeProj ? activeProj.name : state.project;
      $('mainContent').innerHTML = `
        <div class="empty-state">
          <h3>No pending approvals in ${escapeHtml(projLabel)}</h3>
          <p class="muted">You're caught up in this project, while ${totalPendingAll} pending approval${totalPendingAll === 1 ? '' : 's'} remain across other projects.</p>
          <button type="button" class="btn btn-primary btn-sm scoped-empty-cta" data-switch-scope="all">
            View ${totalPendingAll} pending across All Projects
          </button>
        </div>
      `;
      $('mainContent')
        .querySelector('[data-switch-scope="all"]')
        ?.addEventListener('click', () => {
          state.project = 'all';
          renderMain();
        });
      return;
    }

    $('mainContent').innerHTML = `
      <div class="empty-state">
        <h3>All caught up</h3>
        <p class="muted">Live agent blockers, proposed plans, and suggested item updates appear both here and inline in each item's chat.</p>
      </div>
    `;
    return;
  }

  const { liveBlockers, suggestedChanges, staleProposals } = partitionProposals(
    scopedProposals,
    partitionCtx
  );

  const renderCardHtml = (p, { isBlocker = false, isStale = false } = {}) => {
    const isAcp = isAcpPermissionProposal(p);
    const isClarify = isClarifyProposal(p);
    const isMerge = p.mode === 'merge';
    const isNoteUpdate = isNoteUpdateProposal(p);
    const isPlan = p.mode === 'plan';
    const modeLabel = isAcp
      ? 'permission'
      : isClarify
        ? 'clarify'
        : isMerge
          ? 'merge approval'
          : isNoteUpdate
            ? 'note update'
            : p.mode;
    const mergeMetaHtml = isMerge ? renderMergeProposalMetaHtml(p) : '';
    const noteUpdateMetaHtml = isNoteUpdate ? renderNoteUpdateProposalMetaHtml(p) : '';
    const planWarningHtml = isPlan ? renderPlanReviewWarningHtml(p) : '';
    const planLedgerPillsHtml = isPlan ? renderDecisionLedgerSummaryPillsHtml(p) : '';
    const summaryRenderedHtml = p.summary
      ? isPlan
        ? decorateDecisionLedgerHtml(renderMarkdown(p.summary))
        : renderMarkdown(p.summary)
      : '';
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

    const targetThreadId =
      p.item_id ||
      canonicalAgentIdForProject(
        p.payload?.project || (state.project !== 'all' ? state.project : 'general')
      );

    return `
      <article class="proposal-card is-jumpable ${isBlocker ? 'is-blocker' : 'is-suggestion'} ${isMerge ? 'is-merge-proposal' : ''} ${planWarningHtml ? 'is-plan-warning' : ''} ${isStale ? 'is-stale' : ''}" data-proposal-id="${escapeHtml(p.id)}" data-review-target-item="${escapeHtml(targetThreadId)}">
        <div class="proposal-header">
          <div>
            <span class="item-id-chip">${escapeHtml(p.item_id || 'NEW')}</span>
            <span class="type-pill ${isBlocker ? 'is-blocker' : ''} ${isMerge ? 'is-merge' : ''}">${escapeHtml(modeLabel)}</span>
            ${isStale ? '<span class="stale-chip">Stale</span>' : ''}
            <strong>${escapeHtml(p.title)}</strong>
            ${planLedgerPillsHtml ? `<div class="proposal-plan-ledger-pills">${planLedgerPillsHtml}</div>` : ''}
            <div class="muted small">by ${escapeHtml(p.author)} · ${formatRelative(p.created_at)}</div>
          </div>
          <div class="proposal-actions">
            ${renderProposalActionButtons(p, {
              sizeClass: 'btn-sm',
              openItemId: p.item_id || '',
              showNoteInput: (p.mode === 'approval' || p.mode === 'merge') && !isAcp && !isClarify,
            })}
          </div>
        </div>
        ${planWarningHtml}
        ${mergeMetaHtml}
        ${noteUpdateMetaHtml}
        ${summaryRenderedHtml ? `<div class="md-preview">${summaryRenderedHtml}</div>` : ''}
        ${diffsHtml}
      </article>
    `;
  };

  $('mainContent').innerHTML = renderApprovalsSectionsHtml({
    liveBlockers,
    suggestedChanges,
    staleProposals,
    renderCardHtml,
  });
  bindProposalActionButtons($('mainContent'), {
    staleProposalIds: state.project !== 'all' ? staleProposals.map((p) => p.id) : null,
  });
  $('mainContent')
    .querySelectorAll('.proposal-card[data-review-target-item]')
    .forEach((card) => {
      card.addEventListener('click', (e) => {
        if (
          e.target.closest(
            'button, a, input, select, textarea, summary, details, .md-code-copy-btn, .md-file-pill, .md-item-pill, .vp-btn, .vp-seg-btn'
          )
        ) {
          return;
        }
        const targetId = card.dataset.reviewTargetItem;
        if (!targetId) return;
        openItemFromView(targetId, {
          fromView: 'proposals',
          initialPane: 'chat',
          openProposalId: card.dataset.proposalId || '',
        });
      });
    });
  hydrateVisualPreviews($('mainContent')).catch(() => {});
}

function pruneSelectedImportKeys() {
  const validKeys = new Set((state.discoveredRepos?.unmapped || []).map((r) => r.key));
  for (const k of Array.from(state.selectedImportKeys)) {
    if (!validKeys.has(k)) state.selectedImportKeys.delete(k);
  }
}

function bindDiscoveredReposActions(container, { onAfterChange = null } = {}) {
  if (!container) return;
  const unmapped = state.discoveredRepos?.unmapped || [];
  const rerender = () => {
    if (typeof onAfterChange === 'function') onAfterChange();
    else renderMain();
  };

  container.querySelectorAll('[data-discover-select]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const key = cb.dataset.discoverSelect;
      if (!key) return;
      if (cb.checked) state.selectedImportKeys.add(key);
      else state.selectedImportKeys.delete(key);
      rerender();
    });
  });

  container.querySelector('[data-discover-select-all]')?.addEventListener('click', () => {
    for (const r of unmapped) state.selectedImportKeys.add(r.key);
    rerender();
  });

  container.querySelector('[data-discover-clear]')?.addEventListener('click', () => {
    state.selectedImportKeys.clear();
    rerender();
  });

  container.querySelector('[data-discover-import]')?.addEventListener('click', async () => {
    const selected = unmapped.filter((r) => state.selectedImportKeys.has(r.key));
    if (selected.length === 0 || state.importingRepos) return;
    state.importingRepos = true;
    rerender();
    try {
      const res = await api.importDiscoveredRepos(
        selected.map((r) => ({
          runnerId: r.runnerId,
          path: r.path,
          name: r.name,
          slug: r.slug,
          remoteUrl: r.remoteUrl,
          defaultBranch: r.defaultBranch,
          existingProjectSlug: r.existingProjectSlug || '',
        }))
      );
      for (const r of selected) state.selectedImportKeys.delete(r.key);
      const count = Number(res?.count || res?.imported?.length || 0);
      const errCount = Array.isArray(res?.errors) ? res.errors.length : 0;
      if (count > 0) {
        showToast(
          `Imported ${count} local repo${count === 1 ? '' : 's'} — runner mapping queued${errCount ? ` (${errCount} failed)` : ''}`,
          errCount ? 'info' : 'success'
        );
      } else if (errCount > 0) {
        showToast(res.errors[0]?.error || 'Import failed', 'error');
      } else {
        showToast('Selected repositories were already mapped', 'info');
      }
      await refreshData();
    } catch (err) {
      showToast(err.message || 'Failed to import repositories', 'error');
    } finally {
      state.importingRepos = false;
      rerender();
    }
  });
}

function renderOnboardingView(onboardingState) {
  const unmapped = state.discoveredRepos?.unmapped || [];
  $('mainContent').innerHTML = renderOnboardingViewHtml({
    state: onboardingState,
    discoveredUnmapped: unmapped,
    selectedImportKeys: state.selectedImportKeys,
    importing: state.importingRepos,
    workspaceRootsByRunner: state.discoveredRepos?.workspaceRootsByRunner || {},
  });

  $('btnDismissOnboarding')?.addEventListener('click', () => {
    state.onboardingDismissed = true;
    writeOnboardingDismissedPreference(true);
    renderMain();
  });

  $('mainContent').querySelectorAll('[data-onboarding-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const action = btn.dataset.onboardingAction;
      if (action === 'pair-runner') {
        runnerPairingController?.open();
      } else if (action === 'view-runners') {
        state.view = 'runners';
        renderMain();
        refreshRunners({ includeQuota: true }).catch(() => {});
      } else if (action === 'new-project') {
        openProjectModal(null);
      } else if (action === 'new-item') {
        $('btnNewItem')?.click();
      } else if (action === 'workspace-agent') {
        openProjectAgent('general');
      }
    });
  });

  bindDiscoveredReposActions($('mainContent'), { onAfterChange: () => renderMain() });
}

function renderRunnersView() {
  const dash = state.runners;
  if (!dash) {
    $('mainContent').innerHTML = `<div class="empty-state"><h3>Loading runner status…</h3></div>`;
    return;
  }

  const activeSessions = dash.active || [];
  const queuedSessions = dash.queued || [];
  const recentSessions = dash.recent || [];
  const terminalSessions = dash.terminalSessions || [];
  const unmappedRepos = state.discoveredRepos?.unmapped || [];
  const hasUnmappedRepos = unmappedRepos.length > 0;

  const runnersHtml = (dash.runners || [])
    .map((r) =>
      renderRunnerSummaryRowHtml(r, {
        activeSessions,
        isExpanded: state.runnersPanel.expandedRunnerIds.has(r.id),
        formatRelative,
        features: state.config?.features || null,
      })
    )
    .join('');

  const nonGeneralProjects = state.projects.filter((p) => p.slug !== 'general');
  const hasAttentionMapping =
    hasAttentionProjectMapping(nonGeneralProjects, getProjectVpsStatus) ||
    (dash.runners || []).length > 1;
  const failedMappingsCount = nonGeneralProjects.filter((p) => getProjectVpsStatus(p).state === 'failed').length;
  const provisioningMappingsCount = nonGeneralProjects.filter(
    (p) => getProjectVpsStatus(p).state === 'provisioning'
  ).length;
  const mappingsAlertBadge = failedMappingsCount
    ? `<span class="vps-status-chip failed">${failedMappingsCount} failed</span>`
    : provisioningMappingsCount
      ? `<span class="vps-status-chip provisioning">${provisioningMappingsCount} provisioning…</span>`
      : '';

  const projectMappingsHtml = renderMultiRunnerOwnershipListHtml({
    projects: state.projects,
    runners: dash.runners || [],
    getVpsStatus: getProjectVpsStatus,
    allowProvision: isFeatureEnabled('provisioning'),
  });

  const sessionRow = (s, allowCancel = false) => {
    const dotClass =
      s.status === 'waiting_approval'
        ? 'is-waiting'
        : s.status === 'running'
          ? 'is-live'
          : s.status === 'queued'
            ? 'is-queued'
            : '';
    const runnerBadgeHtml = renderRunnerSessionBadgeHtml(s, dash.runners || []);
    const worktreeBadgeHtml = renderWorktreeSessionBadgeHtml(s, { escapeHtml });
    const effortChipHtml = s.reasoning_effort
      ? `<span class="effort-pill" title="Reasoning effort: ${escapeHtml(s.reasoning_effort)}">${escapeHtml(s.reasoning_effort)}</span>`
      : '';
    const usageTitle = formatUsageBreakdownTitle(s.usage);
    const thinkNote = s.usage?.thinking_tokens ? ` (${formatCompact(s.usage.thinking_tokens)} think)` : '';
    return `
      <div class="watcher-run-row">
        <div>
          ${dotClass ? `<span class="status-dot ${dotClass}" aria-hidden="true"></span>` : ''}
          <span class="item-id-chip" style="cursor:pointer;" data-open-item="${escapeHtml(s.item_id)}">${escapeHtml(s.item_id)}</span>
          <span class="type-pill">${escapeHtml(s.action)}</span>
          <span class="label-chip">${escapeHtml(s.project)}</span>
          ${runnerBadgeHtml}
          ${worktreeBadgeHtml}
          ${s.harness ? `<span class="label-chip">${escapeHtml(s.harness)}${s.model ? ` · ${escapeHtml(s.model)}` : ''}</span>` : ''}
          ${effortChipHtml}
          <span class="label-chip">${escapeHtml(s.status)}</span>
        </div>
        <div>
          <span class="muted small" title="${escapeHtml(usageTitle)}">${formatSessionDuration(s)} · ${formatCompact(s.usage?.total_tokens || 0)} tok${escapeHtml(thinkNote)}</span>
          <button type="button" class="btn btn-ghost btn-xs" data-open-item="${escapeHtml(s.item_id)}">Chat</button>
          ${allowCancel ? `<button type="button" class="btn btn-danger-ghost btn-xs" data-cancel-session="${escapeHtml(s.id)}">${s.cancel_requested ? 'Force Stop' : 'Stop'}</button>` : ''}
        </div>
      </div>
    `;
  };

  const activeAndQueuedRowsHtml = [
    ...activeSessions.map((s) => sessionRow(s, true)),
    ...queuedSessions.map((s) => sessionRow(s, true)),
  ].join('');

  const discoverOpen = resolveRunnersAccordionOpen('discover', {
    overrides: state.runnersPanel.accordionOverrides,
    hasUnmappedRepos,
  });
  const mappingsOpen = resolveRunnersAccordionOpen('mappings', {
    overrides: state.runnersPanel.accordionOverrides,
    hasAttentionMapping,
  });
  const recentOpen = resolveRunnersAccordionOpen('recent', {
    overrides: state.runnersPanel.accordionOverrides,
  });
  const auditOpen = resolveRunnersAccordionOpen('audit', {
    overrides: state.runnersPanel.accordionOverrides,
  });

  const discoverAccordionHtml = isFeatureEnabled('provisioning')
    ? renderRunnersAccordionHtml({
        id: 'discover',
        title: 'Discovered Local Git Repos (1-Click Import)',
        count: unmappedRepos.length,
        alertBadge: hasUnmappedRepos
          ? `<span class="vps-status-chip mapped">${unmappedRepos.length} ready to import</span>`
          : '',
        isOpen: discoverOpen,
        bodyHtml: renderDiscoveredReposListHtml({
          unmapped: unmappedRepos,
          selectedKeys: state.selectedImportKeys,
          importing: state.importingRepos,
          workspaceRootsByRunner: state.discoveredRepos?.workspaceRootsByRunner || {},
        }),
      })
    : '';

  const mappingsAccordionHtml = renderRunnersAccordionHtml({
    id: 'mappings',
    title: 'Project Repo Ownership & Routing',
    count: nonGeneralProjects.length,
    alertBadge: mappingsAlertBadge,
    isOpen: mappingsOpen,
    bodyHtml: projectMappingsHtml,
  });

  const recentAccordionHtml = renderRunnersAccordionHtml({
    id: 'recent',
    title: 'Recent Completed Runs',
    count: recentSessions.length,
    isOpen: recentOpen,
    bodyHtml:
      recentSessions.map((s) => sessionRow(s, false)).join('') ||
      '<div class="muted small">No completed runs yet.</div>',
  });

  const auditAccordionHtml = isFeatureEnabled('terminal')
    ? renderRunnersAccordionHtml({
        id: 'audit',
        title: 'Web Terminal Audit Log',
        count: terminalSessions.length,
        isOpen: auditOpen,
        bodyHtml: renderTerminalAuditHtml(terminalSessions),
      })
    : '';

  const pairBtnHiddenClass = isFeatureEnabled('pairing') ? '' : ' hidden';

  $('mainContent').innerHTML = `
    <div class="watcher-stats-grid">
      <div class="watcher-stat-card"><span class="muted small">Online Runners</span><span class="watcher-stat-val">${dash.onlineRunners} / ${dash.runners.length}</span></div>
      <div class="watcher-stat-card"><span class="muted small">Active / Queued</span><span class="watcher-stat-val">${activeSessions.length} / ${queuedSessions.length}</span></div>
      <div class="watcher-stat-card"><span class="muted small">Tokens Today</span><span class="watcher-stat-val">${formatCompact(dash.totals.todayTokens)}</span><span class="muted small">${dash.totals.todayRuns} runs</span></div>
      <div class="watcher-stat-card"><span class="muted small">All-Time Tokens</span><span class="watcher-stat-val">${formatCompact(dash.totals.totalTokens)}</span><span class="muted small">${formatCompact(dash.totals.cacheReadTokens)} cached</span></div>
    </div>

    <section class="watcher-section">
      <div class="watcher-section-head">
        <h3>Connected Runners</h3>
        <button type="button" class="btn btn-primary btn-xs${pairBtnHiddenClass}" id="btnPairRunnerInline">+ Pair Runner</button>
      </div>
      <div class="runners-list">
        ${runnersHtml || '<div class="muted small">No host runners connected yet. Click <strong>+ Pair Runner</strong> to generate a 1-line install command, or run <code>handoff setup</code> on your VPS.</div>'}
      </div>
    </section>

    ${discoverAccordionHtml}
    ${mappingsAccordionHtml}

    <section class="watcher-section">
      <div class="watcher-section-head">
        <h3>Active &amp; Queued Sessions</h3>
        <span class="column-count">${activeSessions.length + queuedSessions.length}</span>
      </div>
      ${activeAndQueuedRowsHtml || '<div class="muted small">No active or queued agent sessions.</div>'}
    </section>

    ${recentAccordionHtml}
    ${auditAccordionHtml}
  `;

  $('btnPairRunnerInline')?.addEventListener('click', () => {
    runnerPairingController?.open();
  });

  bindDiscoveredReposActions($('mainContent'), { onAfterChange: () => renderRunnersView() });

  $('mainContent').querySelectorAll('[data-project-preferred-runner]').forEach((sel) => {
    sel.addEventListener('change', async () => {
      const slug = sel.dataset.projectPreferredRunner;
      const nextRunnerId = sel.value || '';
      sel.disabled = true;
      try {
        await api.updateProject(slug, { preferred_runner_id: nextRunnerId });
        showToast(
          nextRunnerId
            ? `Pinned "${slug}" dispatches to runner ${nextRunnerId}`
            : `Set "${slug}" to automatic runner routing`,
          'success'
        );
        await refreshData();
      } catch (err) {
        showToast(err.message || 'Failed to update runner routing', 'error');
        sel.disabled = false;
      }
    });
  });

  $('mainContent').querySelectorAll('[data-toggle-runner-details]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const runnerId = btn.dataset.toggleRunnerDetails;
      const isOpen = toggleRunnerExpanded(state.runnersPanel, runnerId);
      const card = btn.closest('.runner-card');
      const panel = card?.querySelector('.runner-details-panel');
      card?.classList.toggle('is-expanded', isOpen);
      if (panel) panel.hidden = !isOpen;
      btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      btn.textContent = `${isOpen ? '▴' : '▾'} Details`;
    });
  });

  $('mainContent').querySelectorAll('[data-toggle-runners-accordion]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const sectionId = btn.dataset.toggleRunnersAccordion;
      const isOpen = toggleRunnersAccordion(state.runnersPanel, sectionId, {
        hasAttentionMapping,
        hasUnmappedRepos,
      });
      const section = btn.closest('.runners-accordion');
      const body = section?.querySelector('.runners-accordion-body');
      const chevron = btn.querySelector('.runners-accordion-chevron');
      section?.classList.toggle('is-open', isOpen);
      if (body) body.hidden = !isOpen;
      btn.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      if (chevron) chevron.textContent = isOpen ? '▾' : '▸';
    });
  });

  $('mainContent').querySelectorAll('[data-open-runner-terminal]').forEach((btn) => {
    btn.addEventListener('click', () => {
      terminalController?.open({ runnerId: btn.dataset.openRunnerTerminal });
    });
  });

  const triggerRunnerRestart = async (btn, runnerId, { mode = 'graceful', update = false } = {}) => {
    const runner = (dash.runners || []).find((r) => r.id === runnerId);
    const runnerLabel = runner?.name || runnerId;
    const activeOnRunner = (dash.active || []).filter((s) => s.runner_id === runnerId).length;
    const promptMsg =
      mode === 'force'
        ? `Force restart runner "${runnerLabel}" now? This will cancel ${activeOnRunner || 'any'} active run(s) immediately.`
        : update
          ? `Pull latest Handoff code (git pull --ff-only) and restart runner "${runnerLabel}"?${activeOnRunner ? ` It will wait for ${activeOnRunner} active run(s) to finish first.` : ''}`
          : activeOnRunner
            ? `Runner "${runnerLabel}" has ${activeOnRunner} active run(s). Drain gracefully and restart once they finish?`
            : `Restart runner "${runnerLabel}" now?`;
    if (!window.confirm(promptMsg)) return;
    btn.disabled = true;
    try {
      await api.restartRunner(runnerId, { mode, update });
      showToast(
        update
          ? `Update & restart requested for "${runnerLabel}"`
          : mode === 'force'
            ? `Force restart requested for "${runnerLabel}"`
            : `Restart requested for "${runnerLabel}"`,
        'info'
      );
      await refreshRunners();
    } catch (err) {
      showToast(err.message, 'error');
      btn.disabled = false;
    }
  };

  $('mainContent').querySelectorAll('[data-restart-runner]').forEach((btn) => {
    btn.addEventListener('click', () =>
      triggerRunnerRestart(btn, btn.dataset.restartRunner, { mode: 'graceful', update: false })
    );
  });
  $('mainContent').querySelectorAll('[data-update-restart-runner]').forEach((btn) => {
    btn.addEventListener('click', () =>
      triggerRunnerRestart(btn, btn.dataset.updateRestartRunner, { mode: 'graceful', update: true })
    );
  });
  $('mainContent').querySelectorAll('[data-force-restart-runner]').forEach((btn) => {
    btn.addEventListener('click', () =>
      triggerRunnerRestart(btn, btn.dataset.forceRestartRunner, {
        mode: 'force',
        update: btn.dataset.forceRestartUpdate === 'true',
      })
    );
  });

  $('mainContent').querySelectorAll('[data-open-item]').forEach((el) => {
    el.addEventListener('click', () =>
      openItemFromView(el.dataset.openItem, { fromView: state.view, initialPane: 'chat' })
    );
  });
  $('mainContent').querySelectorAll('[data-cancel-session]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        const res = await api.cancelSession(btn.dataset.cancelSession);
        showToast(res?.forced ? 'Session force-stopped' : 'Stop signal sent', 'info');
        await refreshRunners();
      } catch (err) {
        btn.disabled = false;
        showToast(err.message, 'error');
      }
    });
  });
  $('mainContent').querySelectorAll('[data-provision-project]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const slug = btn.dataset.provisionProject;
      const proj = state.projects.find((p) => p.slug === slug);
      btn.disabled = true;
      try {
        const hasRepo = Boolean(proj?.repo && proj.repo.trim());
        const hasGh = (state.runners?.runners || []).some((r) => r.is_online && r.capabilities?.hasGh);
        await api.provisionProject(slug, {
          repoUrl: proj?.repo || '',
          githubVisibility: hasRepo ? 'none' : hasGh ? 'private' : 'none',
        });
        showToast(`Queued VPS provisioning for ${slug}`, 'success');
        await refreshData();
      } catch (err) {
        showToast(err.message, 'error');
        btn.disabled = false;
      }
    });
  });
  $('mainContent').querySelectorAll('[data-edit-project-row]').forEach((btn) => {
    btn.addEventListener('click', () => openProjectModal(btn.dataset.editProjectRow));
  });
}

function renderUsageView() {
  if (!state.usageSummary && !state.quota) {
    if (state.usageError) {
      $('mainContent').innerHTML = `
        <div class="empty-state">
          <h3>Could not load quota &amp; usage telemetry</h3>
          <p class="muted small">${escapeHtml(state.usageError)}</p>
          <button type="button" class="btn btn-primary btn-sm" id="btnRetryUsageLoad">${renderIcon('refresh-cw', { size: 13 })} Retry</button>
        </div>
      `;
      $('btnRetryUsageLoad')?.addEventListener('click', () => {
        refreshQuotaAndUsage().catch(() => {});
      });
      return;
    }
    $('mainContent').innerHTML = `<div class="empty-state"><h3>Loading quota &amp; usage telemetry…</h3></div>`;
    return;
  }

  $('mainContent').innerHTML = renderQuotaDashboardHtml({
    quota: state.quota,
    usageSummary: state.usageSummary,
    projects: state.projects,
    rangeDays: state.usageRangeDays,
    filterProject: state.usageProjectFilter,
    filterHarness: state.usageHarnessFilter,
    escapeHtml,
    formatCompact,
    formatDuration,
    formatRelative,
  });

  bindQuotaDashboardEvents($('mainContent'), {
    onRangeChange: (days) => {
      state.usageRangeDays = days;
      refreshQuotaAndUsage().catch(() => {});
    },
    onProjectFilterChange: (slug) => {
      state.usageProjectFilter = slug;
      refreshQuotaAndUsage().catch(() => {});
    },
    onHarnessFilterChange: (harnessId) => {
      state.usageHarnessFilter = harnessId;
      refreshQuotaAndUsage().catch(() => {});
    },
    onRefresh: () => {
      refreshQuotaAndUsage()
        .then(() => showToast('Quota & usage refreshed'))
        .catch((err) => showToast(err.message, 'error'));
    },
    onSetDefaultHarness: (harnessId, modelId) => handleSetDefaultHarness(harnessId, modelId),
    onOpenItem: (itemId) => openItemFromView(itemId, { fromView: state.view, initialPane: 'chat' }),
  });
}

function renderMain({ skipAutoOpenThread = false } = {}) {
  renderSidebar();
  renderTopbar();
  const isDefaultWorkspaceView =
    state.view === 'board' || state.view === 'inbox' || state.view === 'list';
  if (isDefaultWorkspaceView && state.runners !== null) {
    const onboardingState = getOnboardingState({
      runners: state.runners?.runners || [],
      projects: state.projects || [],
      items: state.items || [],
      discoveredUnmapped: state.discoveredRepos?.unmapped || [],
      dismissed: state.onboardingDismissed,
    });
    if (onboardingState.shouldShow) {
      undockItemDrawer({ closeIfDocked: true });
      renderOnboardingView(onboardingState);
      return;
    }
  }
  if (!isDesktopChatSplit({ view: state.view, isCompactViewport: isCompactWorkbenchViewport() })) {
    undockItemDrawer({ closeIfDocked: true });
  }
  if (state.view !== 'qa') {
    qaWorkbenchController.disconnectStream();
  }
  if (state.view !== 'knowledge') {
    knowledgeWorkbenchController.destroyEditor();
  }
  if (state.view === 'inbox') renderInboxView({ skipAutoOpenThread });
  else if (state.view === 'board') renderBoardView();
  else if (state.view === 'list') renderListView();
  else if (state.view === 'proposals') renderProposalsView();
  else if (state.view === 'runners') renderRunnersView();
  else if (state.view === 'qa') qaWorkbenchController.render();
  else if (state.view === 'knowledge') knowledgeWorkbenchController.render();
  else if (state.view === 'usage') renderUsageView();
}

function bindQuickStatusSelects(container) {
  if (!container) return;
  container.querySelectorAll('[data-quick-status]').forEach((sel) => {
    let prevStatus = sel.value;
    sel.addEventListener('click', (e) => e.stopPropagation());
    sel.addEventListener('change', async (e) => {
      e.stopPropagation();
      if (sel.disabled) return;
      const itemId = sel.dataset.quickStatus;
      const nextStatus = sel.value;
      if (!itemId || nextStatus === prevStatus) return;
      sel.disabled = true;
      try {
        await api.updateItem(itemId, { status: nextStatus });
        prevStatus = nextStatus;
        showToast(`Moved ${itemId} to ${formatStatusLabel(nextStatus)}`, 'success');
        await refreshData();
      } catch (err) {
        sel.value = prevStatus;
        showToast(err.message, 'error');
      } finally {
        sel.disabled = false;
      }
    });
  });
}

function bindQuickDetailsButtons(container, fromView) {
  if (!container) return;
  container.querySelectorAll('[data-open-details]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const itemId = btn.dataset.openDetails;
      if (!itemId) return;
      openItemFromView(itemId, { fromView, initialPane: 'details' });
    });
  });
}

function attachCardListeners() {
  document.querySelectorAll('#mobileBoardTabs [data-board-status]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.mobileBoardStatus = btn.dataset.boardStatus;
      renderBoardView();
    });
  });

  bindQuickStatusSelects($('mainContent'));
  bindQuickDetailsButtons($('mainContent'), 'board');

  document.querySelectorAll('.card').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('select, button, a')) return;
      openItemFromView(card.dataset.itemId, { fromView: 'board', initialPane: 'chat' });
    });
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

async function reloadOpenChatsAfterMutation() {
  const tasks = [];
  if (state.activeItemId) {
    tasks.push(loadItemChat(state.activeItemId, { preserveScroll: true }));
  }
  if (state.splitChat.open && state.splitChat.itemId && pane2Controller) {
    tasks.push(pane2Controller.reloadThread({ preserveScroll: true }));
  }
  if (tasks.length > 0) {
    await Promise.all(tasks);
  }
}

function bindProposalActionButtons(container, { staleProposalIds = null } = {}) {
  const setGroupDisabled = (btn, disabled) => {
    const group = btn.closest('.chat-approval-actions, .inbox-card-actions, .proposal-actions');
    group?.querySelectorAll('button, select, input').forEach((el) => {
      el.disabled = disabled;
    });
  };
  const readApprovalNote = (propId) => {
    const noteEl = container.querySelector(`[data-approval-note="${CSS.escape(propId)}"]`);
    return noteEl ? String(noteEl.value || '').trim() : '';
  };

  container.querySelectorAll('[data-open-approval-detail]').forEach((btn) => {
    if (btn.closest('#chatPane, #chatSplitHost')) return;
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const propId = btn.dataset.openApprovalDetail || '';
      const cardEl = btn.closest('[data-review-target-item], [data-inbox-item], [data-item-id]');
      const propObj = (state.proposals || []).find((p) => p.id === propId) || null;
      const targetItemId =
        btn.dataset.openApprovalItem ||
        cardEl?.dataset?.reviewTargetItem ||
        cardEl?.dataset?.inboxItem ||
        cardEl?.dataset?.itemId ||
        propObj?.item_id ||
        '';
      if (targetItemId) {
        openItemFromView(targetItemId, {
          fromView: state.view,
          initialPane: 'chat',
          openProposalId: propId,
        });
      } else if (propId) {
        openApprovalDetailModal({ proposalId: propId, queueMode: false });
      }
    });
  });

  container.querySelectorAll('[data-open-item]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.view === 'proposals') {
        const propId = btn.closest('[data-proposal-id]')?.dataset?.proposalId || '';
        openItemFromView(btn.dataset.openItem, {
          fromView: 'proposals',
          initialPane: 'chat',
          openProposalId: propId,
        });
      } else {
        openItemDrawer(btn.dataset.openItem);
      }
    });
  });
  container.querySelectorAll('[data-dispatch-override]').forEach((selectEl) => {
    selectEl.addEventListener('change', () => {
      const propId = selectEl.dataset.dispatchOverride;
      const targetId = selectEl.dataset.dispatchTarget || '';
      const runBtn = container.querySelector(`[data-approve-dispatch="${CSS.escape(propId)}"]`);
      if (runBtn) {
        runBtn.textContent = getDispatchButtonLabel(selectEl.value, targetId);
      }
    });
  });
  container.querySelectorAll('[data-dispatch-harness]').forEach((harnessEl) => {
    harnessEl.addEventListener('change', () => {
      const propId = harnessEl.dataset.dispatchHarness;
      const modelEl = container.querySelector(`[data-dispatch-model="${CSS.escape(propId)}"]`);
      if (!modelEl) return;
      const nextHarness = harnessEl.value || '';
      const reqHarness = harnessEl.dataset.requestedHarness || '';
      const reqModel = harnessEl.dataset.requestedModel || '';
      const nextModel = nextHarness === reqHarness ? reqModel : '';
      modelEl.innerHTML = renderDispatchModelOptionsHtml(state.harnesses, nextHarness, {
        selected: nextModel,
        escapeHtml,
      });
      modelEl.value = nextModel;
    });
  });
  container.querySelectorAll('[data-open-knowledge-note]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const notePath = btn.dataset.openKnowledgeNote;
      if (!notePath) return;
      if (state.approvalModal?.open) closeApprovalDetailModal();
      knowledgeWorkbenchController.openNote(notePath, { switchView: true }).catch(() => {});
    });
  });
  container.querySelectorAll('[data-approve]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const propId = btn.dataset.approve;
      const note = readApprovalNote(propId);
      setGroupDisabled(btn, true);
      const kind = btn.dataset.approveKind || 'update';
      try {
        await api.approveProposal(propId, note ? { note } : undefined);
        const toastMsg =
          kind === 'create'
            ? 'Ticket created'
            : kind === 'agent_plan'
              ? 'Research plan saved'
              : kind === 'plan'
                ? 'Plan saved to ticket'
                : kind === 'note_update'
                  ? 'Note update applied'
                  : 'Changes applied';
        showToast(toastMsg, 'success');
        await refreshData();
        await reloadOpenChatsAfterMutation();
        if (kind === 'note_update') {
          knowledgeWorkbenchController.refreshView({ silent: true }).catch(() => {});
        }
      } catch (err) {
        setGroupDisabled(btn, false);
        if (kind === 'note_update' && (err?.status === 409 || err?.code === 'NOTE_REV_SHA_CONFLICT')) {
          const conflictHtml = renderNoteUpdateConflictBannerHtml({
            message: err.message,
            note_path: err.note_path || err.data?.note_path || '',
            expected_rev_sha: err.expected_rev_sha || err.data?.expected_rev_sha || '',
            current_rev_sha: err.current_rev_sha || err.data?.current_rev_sha || '',
          });
          document
            .querySelectorAll(`[data-note-update-conflict="${CSS.escape(propId)}"]`)
            .forEach((slot) => {
              slot.innerHTML = conflictHtml;
              slot.classList.remove('hidden');
              slot.querySelectorAll('[data-open-knowledge-note]').forEach((openBtn) => {
                openBtn.addEventListener('click', (ev) => {
                  ev.preventDefault();
                  ev.stopPropagation();
                  if (state.approvalModal?.open) closeApprovalDetailModal();
                  knowledgeWorkbenchController
                    .openNote(openBtn.dataset.openKnowledgeNote, { switchView: true })
                    .catch(() => {});
                });
              });
            });
          showToast(`409 Conflict: ${err.message}`, 'error');
        } else {
          showToast(err.message, 'error');
        }
      }
    });
  });
  container.querySelectorAll('[data-approve-merge]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const propId = btn.dataset.approveMerge;
      const note = readApprovalNote(propId);
      setGroupDisabled(btn, true);
      try {
        const opts = { note };
        if (state.activeItemId) {
          opts.harness = state.chatHarness || '';
          opts.model = state.chatModel || '';
          opts.effort = state.chatEffort || '';
        }
        const res = await api.approveProposal(propId, opts);
        const targetId = res?.targetItem?.id || res?.item?.id || 'item';
        showToast(`Merge approved — merge agent dispatched on ${targetId}!`, 'success');
        await refreshData();
        await reloadOpenChatsAfterMutation();
      } catch (err) {
        setGroupDisabled(btn, false);
        showToast(err.message, 'error');
      }
    });
  });
  container.querySelectorAll('[data-request-changes]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const propId = btn.dataset.requestChanges;
      const inlineNote = readApprovalNote(propId);
      let note = inlineNote;
      if (!note) {
        const prompted = prompt('Describe the changes you want the agent to make:');
        if (prompted === null) return;
        note = String(prompted).trim();
      }
      setGroupDisabled(btn, true);
      try {
        const opts = { requestChanges: true, note };
        if (state.activeItemId) {
          opts.harness = state.chatHarness || '';
          opts.model = state.chatModel || '';
          opts.effort = state.chatEffort || '';
        }
        const res = await api.rejectProposal(propId, opts);
        const targetId = res?.followUp?.item?.id || res?.proposal?.item_id || 'item';
        showToast(
          res?.followUp?.session
            ? `Changes requested — follow-up work dispatched on ${targetId}`
            : 'Changes requested',
          'info'
        );
        await refreshData();
        await reloadOpenChatsAfterMutation();
      } catch (err) {
        setGroupDisabled(btn, false);
        showToast(err.message, 'error');
      }
    });
  });
  container.querySelectorAll('[data-approve-continue]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const propId = btn.dataset.approveContinue;
      const note = readApprovalNote(propId);
      setGroupDisabled(btn, true);
      try {
        const opts = { continueAgent: true, note };
        if (state.activeItemId) {
          opts.harness = state.chatHarness || '';
          opts.model = state.chatModel || '';
          opts.effort = state.chatEffort || '';
        }
        await api.approveProposal(propId, opts);
        showToast('Approved — agent continuing!', 'success');
        await refreshData();
        await reloadOpenChatsAfterMutation();
      } catch (err) {
        setGroupDisabled(btn, false);
        showToast(err.message, 'error');
      }
    });
  });
  container.querySelectorAll('[data-approve-note-only]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const propId = btn.dataset.approveNoteOnly;
      const note = readApprovalNote(propId);
      setGroupDisabled(btn, true);
      try {
        await api.approveProposal(propId, { continueAgent: false, note });
        showToast('Approval note saved (agent not resumed)', 'info');
        await refreshData();
        await reloadOpenChatsAfterMutation();
      } catch (err) {
        setGroupDisabled(btn, false);
        showToast(err.message, 'error');
      }
    });
  });
  container.querySelectorAll('[data-approve-dispatch]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const propId = btn.dataset.approveDispatch;
      const note = readApprovalNote(propId);
      const selectEl = container.querySelector(`[data-dispatch-override="${CSS.escape(propId)}"]`);
      const profileEl = container.querySelector(`[data-dispatch-profile="${CSS.escape(propId)}"]`);
      const harnessEl = container.querySelector(`[data-dispatch-harness="${CSS.escape(propId)}"]`);
      const modelEl = container.querySelector(`[data-dispatch-model="${CSS.escape(propId)}"]`);
      const effortEl = container.querySelector(`[data-dispatch-effort="${CSS.escape(propId)}"]`);
      const overrideAction = selectEl ? selectEl.value : '';
      const approveOpts = { overrideAction };
      if (note) approveOpts.note = note;
      if (profileEl && profileEl.value) {
        approveOpts.pipelineProfile = normalizePipelineProfile(
          profileEl.value,
          DEFAULT_PIPELINE_PROFILE
        );
      }
      if (harnessEl) approveOpts.harness = harnessEl.value || '';
      if (modelEl) approveOpts.model = modelEl.value || '';
      if (effortEl) approveOpts.effort = effortEl.value || '';
      setGroupDisabled(btn, true);
      try {
        const res = await api.approveProposal(propId, approveOpts);
        const targetId = res?.targetItem?.id || 'item';
        const act = res?.dispatchedSession?.action || overrideAction || 'orchestrate';
        const dispProfile = res?.dispatchedSession?.metadata?.pipeline_profile || '';
        const dispHarness = res?.dispatchedSession?.harness || '';
        const dispModel = res?.dispatchedSession?.model || '';
        const dispEffort = res?.dispatchedSession?.reasoning_effort || '';
        const metaTag = [
          actionLabel(act),
          dispProfile ? `profile:${dispProfile}` : '',
          dispHarness,
          dispModel,
          dispEffort ? `effort:${dispEffort}` : '',
        ]
          .filter(Boolean)
          .join(' · ');
        showToast(`Dispatched ${targetId} (${metaTag})`, 'success');
        await refreshData();
        await reloadOpenChatsAfterMutation();
      } catch (err) {
        setGroupDisabled(btn, false);
        showToast(err.message, 'error');
      }
    });
  });
  container.querySelectorAll('[data-approve-create-tickets]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const propId = btn.dataset.approveCreateTickets;
      const note = readApprovalNote(propId);
      setGroupDisabled(btn, true);
      try {
        const opts = { createTickets: true };
        if (note) opts.note = note;
        if (state.activeItemId) {
          opts.harness = state.chatHarness || '';
          opts.model = state.chatModel || '';
          opts.effort = state.chatEffort || '';
        }
        await api.approveProposal(propId, opts);
        showToast('Plan approved — Advisor creating ticket proposals!', 'success');
        await refreshData();
        await reloadOpenChatsAfterMutation();
      } catch (err) {
        setGroupDisabled(btn, false);
        showToast(err.message, 'error');
      }
    });
  });
  container.querySelectorAll('[data-approve-pipeline], [data-approve-work]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const propId = btn.dataset.approvePipeline || btn.dataset.approveWork;
      const note = readApprovalNote(propId);
      setGroupDisabled(btn, true);
      try {
        const opts = {
          startWork: true,
          runPipeline: true,
          followUpAction: 'orchestrate',
          deliveryPolicy: 'pr_approval',
        };
        if (note) opts.note = note;
        if (state.activeItemId) {
          opts.harness = state.chatHarness || '';
          opts.model = state.chatModel || '';
          opts.effort = state.chatEffort || '';
          if (!isAgentChannel(state.activeItem)) {
            opts.pipelineProfile = normalizePipelineProfile(
              $('chatPipelineProfileSelect')?.value || state.chatPipelineProfile,
              DEFAULT_PIPELINE_PROFILE
            );
          }
        }
        await api.approveProposal(propId, opts);
        showToast('Plan approved — Run Pipeline dispatched!', 'success');
        await refreshData();
        await reloadOpenChatsAfterMutation();
      } catch (err) {
        setGroupDisabled(btn, false);
        showToast(err.message, 'error');
      }
    });
  });
  container.querySelectorAll('[data-perm-approve]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const propId = btn.dataset.permApprove;
      const optionId = btn.dataset.optionId || '';
      const optionName = btn.dataset.optionName || 'Allow Once';
      setGroupDisabled(btn, true);
      try {
        await api.approveProposal(propId, { optionId });
        showToast(`Sent "${optionName}" to agent`, 'success');
        await refreshData();
        await reloadOpenChatsAfterMutation();
      } catch (err) {
        setGroupDisabled(btn, false);
        showToast(err.message, 'error');
      }
    });
  });
  container.querySelectorAll('[data-perm-reject]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const propId = btn.dataset.permReject;
      const optionId = btn.dataset.optionId || '';
      const optionName = btn.dataset.optionName || 'Deny';
      setGroupDisabled(btn, true);
      try {
        await api.rejectProposal(propId, { optionId });
        showToast(`Sent "${optionName}" to agent`, 'info');
        await refreshData();
        await reloadOpenChatsAfterMutation();
      } catch (err) {
        setGroupDisabled(btn, false);
        showToast(err.message, 'error');
      }
    });
  });
  container.querySelectorAll('[data-dismiss]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const propId = btn.dataset.dismiss;
      const note = readApprovalNote(propId) || 'Dismissed';
      setGroupDisabled(btn, true);
      try {
        await api.rejectProposal(propId, { dismiss: true, note });
        clearClarifyDraft(propId);
        showToast('Proposal dismissed', 'info');
        await refreshData();
        await reloadOpenChatsAfterMutation();
      } catch (err) {
        setGroupDisabled(btn, false);
        showToast(err.message, 'error');
      }
    });
  });
  container.querySelectorAll('[data-dismiss-stale]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        const dismissPayload = Array.isArray(staleProposalIds)
          ? { proposalIds: staleProposalIds }
          : {};
        const res = await api.dismissStaleProposals(dismissPayload);
        const cnt = Number(res?.dismissedCount || 0);
        showToast(
          cnt > 0 ? `Dismissed ${cnt} stale proposal${cnt === 1 ? '' : 's'}` : 'No stale proposals to dismiss',
          'info'
        );
        await refreshData();
        await reloadOpenChatsAfterMutation();
      } catch (err) {
        btn.disabled = false;
        showToast(err.message, 'error');
      }
    });
  });
  container.querySelectorAll('[data-cancel-session]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await api.cancelSession(btn.dataset.cancelSession);
        showToast('Stop signal sent', 'info');
        await refreshRunners();
        await refreshData();
        await reloadOpenChatsAfterMutation();
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
  container.querySelectorAll('[data-reject]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const propId = btn.dataset.reject;
      const inlineNote = readApprovalNote(propId);
      const note = inlineNote || (prompt('Optional rejection feedback for the agent:') ?? '');
      setGroupDisabled(btn, true);
      try {
        await api.rejectProposal(propId, { note });
        showToast('Proposal rejected', 'info');
        await refreshData();
        await reloadOpenChatsAfterMutation();
      } catch (err) {
        setGroupDisabled(btn, false);
        showToast(err.message, 'error');
      }
    });
  });
}

// ---- Split Item Workbench + Live Agent Chat ----

function upsertChatMessage(msg) {
  if (!msg || msg.id == null) return;
  const msgId = Number(msg.id);
  const normalized = { ...msg, id: msgId };
  const idx = state.activeChat.messages.findIndex((m) => Number(m.id) === msgId);
  if (idx >= 0) {
    state.activeChat.messages[idx] = normalized;
  } else {
    state.activeChat.messages.push(normalized);
    state.activeChat.messages.sort((a, b) => Number(a.id) - Number(b.id));
  }
}

function mergeFetchedMessages(existing, fetched) {
  const map = new Map();
  const fetchedList = Array.isArray(fetched) ? fetched : [];
  let minFetchedId = Infinity;
  let maxFetchedId = -Infinity;
  for (const m of fetchedList) {
    const id = Number(m.id);
    if (id < minFetchedId) minFetchedId = id;
    if (id > maxFetchedId) maxFetchedId = id;
  }
  // Keep any earlier paginated messages (< minFetchedId) and any just-arrived SSE messages (> maxFetchedId)
  for (const m of existing || []) {
    const id = Number(m.id);
    if (!Number.isFinite(minFetchedId) || id < minFetchedId || id > maxFetchedId) {
      map.set(id, { ...m, id });
    }
  }
  // Fresh server data wins for everything inside the fetched range
  for (const m of fetchedList) {
    const id = Number(m.id);
    map.set(id, { ...m, id });
  }
  return Array.from(map.values()).sort((a, b) => a.id - b.id);
}

function findProposalActiveSession(prop, msg = null, extraSessions = null) {
  const payload = prop?.payload || msg?.metadata?.payload || {};
  const resolution = payload.resolution || msg?.metadata?.resolution || null;
  if (!resolution?.dispatched_session_id) return null;
  const live = findActiveSessionById(resolution.dispatched_session_id);
  if (live) return live;
  if (Array.isArray(extraSessions)) {
    return (
      extraSessions.find(
        (s) =>
          s &&
          s.id === resolution.dispatched_session_id &&
          (s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval')
      ) || null
    );
  }
  return null;
}

function getApprovalSourceChat(modalState = state.approvalModal) {
  if (modalState?.sourcePane === 'pane2' && state.splitChat.open && pane2Controller?.getItemId?.()) {
    return pane2Controller.getChatState();
  }
  return state.activeChat;
}

function renderApprovalCardHtml(prop, msg = null) {
  const activeSession = findProposalActiveSession(prop, msg);
  return renderCompactApprovalCardHtml(prop, msg, {
    harnessesCatalog: state.harnesses,
    activeSession,
    formatRelative,
  });
}

function getActiveChatPendingProposals(sourcePane = 'pane1') {
  const sourceChat = getApprovalSourceChat({ sourcePane });
  return orderPendingProposals(sourceChat.proposals || [], getProposalPartitionContext());
}

function renderChatPendingStrip() {
  const stripEl = $('chatPendingApprovalsStrip');
  const pendingCount = getActiveChatPendingProposals().length;
  const badge = $('canvasReviewCountBadge');
  if (badge) {
    badge.textContent = String(pendingCount);
    badge.classList.toggle('hidden', pendingCount === 0);
  }
  if (!stripEl) return;
  const html = renderPendingApprovalsStripHtml(
    state.activeChat.proposals,
    getProposalPartitionContext()
  );
  if (!html) {
    stripEl.innerHTML = '';
    stripEl.classList.add('hidden');
    if (isCanvasSheetEligibleNow() && state.canvasSheet.open && state.canvasSheet.tab === 'review' && !state.approvalModal.open) {
      syncCanvasSheetUi();
    }
    return;
  }
  stripEl.innerHTML = html;
  stripEl.classList.remove('hidden');
  if (isCanvasSheetEligibleNow() && state.canvasSheet.open && state.canvasSheet.tab === 'review' && !state.approvalModal.open) {
    syncCanvasSheetUi();
  }
}

function resolveModalProposalAndMessage(modalState) {
  const sourceChat = getApprovalSourceChat(modalState);
  const proposals = sourceChat.proposals || [];
  const messages = sourceChat.messages || [];
  let prop = modalState.activeProposalId
    ? proposals.find((p) => p.id === modalState.activeProposalId) || null
    : null;
  let msg = modalState.activeMessageId
    ? messages.find((m) => String(m.id) === String(modalState.activeMessageId)) || null
    : null;

  if (!prop && msg?.metadata?.proposal_id) {
    prop = proposals.find((p) => p.id === msg.metadata.proposal_id) || null;
  }
  if (!msg && prop?.id) {
    msg =
      messages.find(
        (m) => m.kind === 'approval_request' && m.metadata?.proposal_id === prop.id
      ) || null;
  }
  return { prop, msg };
}

function closeApprovalDetailModal() {
  state.approvalModal = createApprovalModalState();
  const backdrop = $('approvalDetailModal');
  if (backdrop) {
    backdrop.classList.add('hidden');
    backdrop.setAttribute('aria-hidden', 'true');
  }
  if (isCanvasSheetEligibleNow()) {
    if (state.canvasSheet.open && state.canvasSheet.tab === 'review') {
      state.canvasSheet = closeCanvasSheetState(state.canvasSheet, { keepArtifact: true });
    }
    syncCanvasSheetUi();
  } else {
    undockCanvasSheet({
      ...getCanvasSheetRefs(),
      inspectorOpen: Boolean(state.inspectorOpen),
    });
  }
}

function findClarifyProposalById(propId) {
  const id = String(propId || '').trim();
  if (!id) return null;
  if (state.approvalModal.open) {
    const { prop } = resolveModalProposalAndMessage(state.approvalModal);
    if (prop?.id === id) return prop;
  }
  const activeMatch = (state.activeChat.proposals || []).find((p) => p.id === id);
  if (activeMatch) return activeMatch;
  const pane2Proposals = pane2Controller?.getState?.()?.proposals || [];
  const pane2Match = pane2Proposals.find((p) => p.id === id);
  if (pane2Match) return pane2Match;
  return (state.proposals || []).find((p) => p.id === id) || null;
}

function syncClarifyCardDom(prop) {
  if (!prop || !isClarifyProposal(prop)) return;
  const bodyEl = $('approvalDetailBody');
  const footerEl = $('approvalDetailFooter');
  if (!bodyEl) return;
  const cardBody = bodyEl.querySelector('.clarify-card-body');
  if (!cardBody || cardBody.dataset.clarifyProposalId !== prop.id) return;

  const spec = getClarifySpec(prop);
  const draft = getOrInitClarifyDraft(prop);
  const progress = computeClarifyProgress(spec, draft);

  const progressEl = cardBody.querySelector('[data-clarify-progress]');
  if (progressEl) {
    progressEl.textContent = `Answered ${progress.answered} of ${progress.total}`;
  }

  cardBody.querySelectorAll('[data-clarify-group]').forEach((sectionEl) => {
    const grpKey = sectionEl.dataset.clarifyGroup || '';
    const isCollapsed = Boolean(draft.collapsedGroups?.[grpKey]);
    sectionEl.classList.toggle('is-collapsed', isCollapsed);
    const toggleBtn = sectionEl.querySelector('[data-clarify-group-toggle]');
    if (toggleBtn) {
      toggleBtn.setAttribute('aria-expanded', isCollapsed ? 'false' : 'true');
      const chevEl = toggleBtn.querySelector('.clarify-group-chevron');
      if (chevEl) {
        chevEl.innerHTML = renderIcon(isCollapsed ? 'chevron-right' : 'chevron-down', { size: 14 });
      }
    }
    const grpBody = sectionEl.querySelector('.clarify-group-body');
    if (grpBody) grpBody.classList.toggle('hidden', isCollapsed);
    const countEl = sectionEl.querySelector('[data-clarify-group-count]');
    const gProg = progress.byGroup[grpKey];
    if (countEl && gProg) {
      countEl.textContent = `${gProg.answered}/${gProg.total}`;
    }
  });

  const questions = Array.isArray(spec?.questions) ? spec.questions : [];
  const qById = new Map(questions.map((q) => [String(q.id), q]));

  cardBody
    .querySelectorAll('[data-clarify-select-option], [data-clarify-option-card]')
    .forEach((optEl) => {
      const qId = optEl.dataset.clarifyQuestionId || '';
      const optId = optEl.dataset.clarifyOptionId || '';
      const q = qById.get(qId);
      const entry = draft.answers?.[qId];
      const selected =
        q?.kind === 'multi'
          ? Boolean(Array.isArray(entry?.optionIds) && entry.optionIds.includes(optId))
          : String(entry?.optionId || '') === optId;
      optEl.classList.toggle('is-selected', selected);
      optEl.setAttribute('aria-checked', selected ? 'true' : 'false');
    });

  cardBody.querySelectorAll('[data-clarify-other-input]').forEach((inputEl) => {
    const qId = inputEl.dataset.clarifyQuestionId || '';
    const q = qById.get(qId);
    const entry = draft.answers?.[qId];
    const otherSelected =
      q?.kind === 'multi'
        ? Boolean(Array.isArray(entry?.optionIds) && entry.optionIds.includes(CLARIFY_OTHER_OPTION_ID))
        : String(entry?.optionId || '') === CLARIFY_OTHER_OPTION_ID;
    inputEl.classList.toggle('hidden', !otherSelected);
    if (document.activeElement !== inputEl) {
      inputEl.value = String(entry?.customText || '');
    }
  });

  cardBody.querySelectorAll('[data-clarify-text-input]').forEach((textareaEl) => {
    const qId = textareaEl.dataset.clarifyQuestionId || '';
    const entry = draft.answers?.[qId];
    if (document.activeElement !== textareaEl) {
      textareaEl.value = String(entry?.text || '');
    }
  });

  const submitBtn = footerEl?.querySelector('[data-clarify-submit]');
  if (submitBtn) {
    submitBtn.disabled = progress.answered === 0;
  }
  const acceptRecBtn = footerEl?.querySelector('[data-clarify-accept-recommended]');
  if (acceptRecBtn) {
    acceptRecBtn.disabled = !progress.hasRecommended;
  }
}

function isClarifyExpandedOverlayOpen() {
  const overlay = document.getElementById('clarifyExpandOverlay');
  return Boolean(overlay && !overlay.classList.contains('hidden'));
}

function closeClarifyExpandedOverlay() {
  const overlay = document.getElementById('clarifyExpandOverlay');
  if (!overlay) return;
  const body = overlay.querySelector('.vp-expand-body');
  if (body?.querySelector?.('[data-canvas-knowledge-graph]')) {
    destroyCanvasGraphInstance();
  }
  overlay.classList.add('hidden');
  overlay.setAttribute('aria-hidden', 'true');
  if (body) body.innerHTML = '';
}

function handleClarifyCanvasSelectOption(btn, { inOverlay = false } = {}) {
  const propId = btn?.dataset?.clarifyProposalId || '';
  const qId = btn?.dataset?.clarifyQuestionId || '';
  const optId = btn?.dataset?.clarifyOptionId || '';
  if (!propId || !qId || !optId) return;

  const prop = findClarifyProposalById(propId);
  if (!prop || prop.status !== 'pending') {
    if (inOverlay) closeClarifyExpandedOverlay();
    return;
  }

  applyClarifyOptionSelect(prop, qId, optId);
  syncClarifyCardDom(prop);

  if (inOverlay) {
    closeClarifyExpandedOverlay();
    return;
  }

  if (
    state.canvasSheet.artifact?.selectionMeta &&
    state.canvasSheet.artifact.selectionMeta.proposalId === propId &&
    state.canvasSheet.artifact.selectionMeta.questionId === qId &&
    state.canvasSheet.artifact.selectionMeta.optionId === optId
  ) {
    state.canvasSheet.artifact.selectionMeta.selected = true;
  }
  state.canvasSheet = setCanvasSheetTabState(state.canvasSheet, 'review');
  syncCanvasSheetUi();
}

function openClarifyExpandedOverlay(artifact) {
  if (!artifact || typeof document === 'undefined' || !document.body) return;
  let overlay = document.getElementById('clarifyExpandOverlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'clarifyExpandOverlay';
    overlay.className = 'vp-expand-overlay clarify-expand-overlay hidden';
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    overlay.setAttribute('aria-label', 'Expanded clarify option');
    overlay.innerHTML = `
      <div class="vp-expand-dialog">
        <div class="vp-expand-header">
          <span class="vp-expand-title">Visual Option</span>
          <button type="button" class="vp-btn vp-btn-close" data-clarify-close-expand="1" aria-label="Close expanded option">Close ×</button>
        </div>
        <div class="vp-expand-body"></div>
      </div>
    `;
    overlay.addEventListener('click', (ev) => {
      if (ev.target === overlay || ev.target?.closest?.('[data-clarify-close-expand]')) {
        closeClarifyExpandedOverlay();
        return;
      }
      const selectBtn = ev.target?.closest?.('[data-canvas-select-option]');
      if (selectBtn) {
        ev.preventDefault();
        handleClarifyCanvasSelectOption(selectBtn, { inOverlay: true });
      }
    });
    const overlayBody = overlay.querySelector('.vp-expand-body');
    if (overlayBody) {
      bindMarkdownEvents(overlayBody, {
        onOpenItem: (targetItemId) => openItemDrawer(targetItemId, 'chat'),
        onJumpToDiffFile: jumpFromFlowDiffToChangeMap,
        onCopy: (ok, info) =>
          showToast(
            ok
              ? info?.kind === 'file'
                ? 'File path copied'
                : 'Code copied'
              : 'Unable to copy',
            ok ? 'info' : 'error'
          ),
      });
    }
    document.body.appendChild(overlay);
  }

  const titleEl = overlay.querySelector('.vp-expand-title');
  const bodyEl = overlay.querySelector('.vp-expand-body');
  if (titleEl) titleEl.textContent = artifact.title || 'Visual Option';
  if (bodyEl) {
    bodyEl.innerHTML = renderCanvasArtifactHtml(artifact, { renderMarkdown });
    if (artifact.kind === 'knowledge-graph') {
      mountCanvasKnowledgeGraphIn(bodyEl, artifact);
    } else {
      hydrateVisualPreviews(bodyEl).catch(() => {});
    }
  }
  overlay.classList.remove('hidden');
  overlay.setAttribute('aria-hidden', 'false');
}

async function submitClarifyProposalAction(prop, triggerBtn, { stopClarifying = false } = {}) {
  if (!prop || !isClarifyProposal(prop)) return;
  const spec = getClarifySpec(prop);
  const draft = getOrInitClarifyDraft(prop);
  const clarifyAnswers = buildClarifySubmissionPayload(spec, draft);
  if (!stopClarifying && Object.keys(clarifyAnswers).length === 0) {
    showToast('Answer at least one question or click Proceed to Plan Now', 'error');
    return;
  }

  const group = triggerBtn?.closest?.('.chat-approval-actions');
  group?.querySelectorAll('button, select, input').forEach((el) => {
    el.disabled = true;
  });

  const noteInput = $('approvalDetailFooter')?.querySelector(
    `[data-approval-note="${CSS.escape(prop.id)}"]`
  );
  const note = String(noteInput?.value ?? draft.note ?? '').trim();

  try {
    const opts = {
      clarifyAnswers,
      stopClarifying: Boolean(stopClarifying),
    };
    if (note) opts.note = note;
    if (state.activeItemId) {
      opts.harness = state.chatHarness || '';
      opts.model = state.chatModel || '';
      opts.effort = state.chatEffort || '';
    }
    await api.approveProposal(prop.id, opts);
    clearClarifyDraft(prop.id);
    showToast(
      stopClarifying
        ? 'Proceeding to Research & Plan!'
        : 'Clarification answers submitted!',
      'success'
    );
    await refreshData();
    await reloadOpenChatsAfterMutation();
  } catch (err) {
    group?.querySelectorAll('button, select, input').forEach((el) => {
      el.disabled = false;
    });
    syncClarifyCardDom(prop);
    showToast(err.message, 'error');
  }
}

function renderApprovalDetailModal({ queueNavOnly = false } = {}) {
  const backdrop = $('approvalDetailModal');
  if (!backdrop) return;
  if (!state.approvalModal.open) {
    backdrop.classList.add('hidden');
    backdrop.setAttribute('aria-hidden', 'true');
    if (isCanvasSheetEligibleNow()) {
      syncCanvasSheetUi();
    }
    return;
  }

  const sourceChat = getApprovalSourceChat(state.approvalModal);
  const { prop, msg } = resolveModalProposalAndMessage(state.approvalModal);
  if (!prop && !msg) {
    closeApprovalDetailModal();
    return;
  }

  const activeSession = findProposalActiveSession(prop, msg, sourceChat.sessions);
  const planFlowFiles =
    prop?.mode === 'merge'
      ? extractPlanFlowDiffFiles(sourceChat.messages || [], sourceChat.proposals || [])
      : null;
  const { headerHtml, queueNavHtml, bodyHtml, footerHtml } = renderApprovalDetailModalHtml({
    prop,
    msg,
    queueIndex: state.approvalModal.index,
    queueTotal: state.approvalModal.queueIds.length,
    queueMode: state.approvalModal.queueMode,
    harnessesCatalog: state.harnesses,
    activeSession,
    planFlowFiles,
    theme: document.documentElement?.dataset?.themeMode || 'dark',
    formatRelative,
    renderMarkdown,
  });

  const queueNavEl = $('approvalDetailQueueNav');
  if (queueNavEl) {
    queueNavEl.innerHTML = queueNavHtml;
    queueNavEl.classList.toggle('hidden', !queueNavHtml);
  }

  // Reconcile Canvas dock vs overlay modal BEFORE queueNavOnly return so zero backdrop ever leaks
  if (isCanvasSheetEligibleNow()) {
    backdrop.classList.add('hidden');
    backdrop.setAttribute('aria-hidden', 'true');
    if (!queueNavOnly) {
      state.canvasSheet = openCanvasSheetState(state.canvasSheet, { tab: 'review' });
    }
    syncCanvasSheetUi();
  } else {
    undockCanvasSheet({
      ...getCanvasSheetRefs(),
      inspectorOpen: Boolean(state.inspectorOpen),
    });
    backdrop.classList.remove('hidden');
    backdrop.setAttribute('aria-hidden', 'false');
  }

  if (queueNavOnly) return;

  const headerEl = $('approvalDetailHeader');
  const bodyEl = $('approvalDetailBody');
  const footerEl = $('approvalDetailFooter');
  if (headerEl) headerEl.innerHTML = headerHtml;
  if (bodyEl) {
    bodyEl.innerHTML = bodyHtml;
    bodyEl.scrollTop = 0;
    hydrateVisualPreviews(bodyEl).catch(() => {});
  }
  if (footerEl) {
    footerEl.innerHTML = footerHtml;
    bindProposalActionButtons(footerEl);
  }
  state.approvalModal.activeRenderKey = getApprovalRenderKey(prop, msg, activeSession);
}

function openApprovalDetailModal({
  proposalId = '',
  messageId = '',
  queueMode = false,
  sourcePane = 'pane1',
} = {}) {
  const resolvedSourcePane = sourcePane === 'pane2' ? 'pane2' : 'pane1';
  const pendingIds = getActiveChatPendingProposals(resolvedSourcePane).map((p) => p.id);
  const next = openApprovalModalState(state.approvalModal, {
    proposalId,
    messageId,
    pendingIds,
    queueMode,
  });
  if (!next.open) {
    if (queueMode) showToast('No pending approvals to review', 'info');
    return;
  }
  state.approvalModal = { ...next, sourcePane: resolvedSourcePane };
  renderApprovalDetailModal({ queueNavOnly: false });
}

function syncOpenApprovalModal() {
  if (!state.approvalModal.open) return;
  const sourcePane = state.approvalModal.sourcePane === 'pane2' ? 'pane2' : 'pane1';
  const sourceChat = getApprovalSourceChat(state.approvalModal);
  const prevProposalId = state.approvalModal.activeProposalId;
  const prevRenderKey = state.approvalModal.activeRenderKey;
  const { state: nextState, shouldClose, advanced } = syncApprovalModalAfterUpdate(
    state.approvalModal,
    sourceChat.proposals || [],
    getProposalPartitionContext()
  );

  if (shouldClose) {
    if (prevProposalId) clearClarifyDraft(prevProposalId);
    closeApprovalDetailModal();
    showToast('All pending approvals reviewed', 'success');
    return;
  }

  state.approvalModal = { ...nextState, sourcePane };
  const { prop, msg } = resolveModalProposalAndMessage(state.approvalModal);
  if (prevProposalId) {
    const prevProp = (sourceChat.proposals || []).find((p) => p.id === prevProposalId);
    if (prevProp && prevProp.status !== 'pending') {
      clearClarifyDraft(prevProposalId);
    }
  }
  if (prop && prop.status !== 'pending') {
    clearClarifyDraft(prop.id);
  }
  const activeSession = findProposalActiveSession(prop, msg, sourceChat.sessions);
  const nextRenderKey = getApprovalRenderKey(prop, msg, activeSession);
  const activeChanged =
    advanced ||
    state.approvalModal.activeProposalId !== prevProposalId ||
    nextRenderKey !== prevRenderKey;

  renderApprovalDetailModal({ queueNavOnly: !activeChanged });
}

function jumpToApprovalCard(propId) {
  if (!propId) return;
  const timeline = $('chatTimeline');
  const escaped = CSS.escape(propId);
  const card =
    timeline?.querySelector(`[data-approval-card="${escaped}"]`) ||
    timeline?.querySelector(`[data-proposal-id="${escaped}"]`);
  if (!card) {
    openApprovalDetailModal({ proposalId: propId, queueMode: false });
    return;
  }
  chatScrollController.jumpToElement(timeline, card);
  card.classList.remove('is-jump-highlight');
  void card.offsetWidth;
  card.classList.add('is-jump-highlight');
  setTimeout(() => card.classList.remove('is-jump-highlight'), 1600);
}

function jumpFromFlowDiffToChangeMap(filePath) {
  const cleanPath = String(filePath || '').trim();
  if (!cleanPath) return;

  let alreadyShowingMerge = false;
  if (state.approvalModal.open) {
    const { prop } = resolveModalProposalAndMessage(state.approvalModal);
    if (prop?.mode === 'merge' && (prop.payload?.change_map || prop.payload?.changeMap)) {
      alreadyShowingMerge = true;
    }
  }

  if (!alreadyShowingMerge) {
    const candidates = (state.activeChat.proposals || [])
      .filter((p) => p && p.mode === 'merge' && (p.payload?.change_map || p.payload?.changeMap))
      .sort((a, b) => {
        const aPending = a.status === 'pending' ? 0 : 1;
        const bPending = b.status === 'pending' ? 0 : 1;
        if (aPending !== bPending) return aPending - bPending;
        return (Date.parse(b.created_at || '') || 0) - (Date.parse(a.created_at || '') || 0);
      });

    const targetMerge = candidates[0] || null;
    if (!targetMerge) {
      showToast('No Merge Change Map available yet for this item.', 'info');
      return;
    }
    openApprovalDetailModal({ proposalId: targetMerge.id, queueMode: false });
  }

  const found = jumpToChangeMapFile($('approvalDetailBody'), cleanPath);
  if (!found) {
    showToast(`${cleanPath} was not modified in this merge diff.`, 'info');
  }
}

async function loadEarlierMessages() {
  const itemId = state.activeItemId;
  if (!itemId || state.activeChat.loadingEarlier || !state.activeChat.hasMoreMessages) return;
  const oldest = state.activeChat.messages[0];
  if (!oldest || oldest.id == null) return;

  state.activeChat.loadingEarlier = true;
  chatScrollController.setAutoScroll(false);
  renderChatPane({ preserveScroll: true });

  try {
    const res = await api.getItemMessages(itemId, { before: oldest.id, limit: 200 });
    if (state.activeItemId !== itemId) return;
    const older = Array.isArray(res.messages) ? res.messages : [];
    state.activeChat.messages = mergeFetchedMessages(state.activeChat.messages, older);
    state.activeChat.hasMoreMessages = Boolean(res.hasMore && older.length > 0);
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    state.activeChat.loadingEarlier = false;
    if (state.activeItemId === itemId) {
      chatScrollController.setAutoScroll(false);
      renderChatPane({ preserveScroll: true });
    }
  }
}

function buildActivityGroupSig(entry, expandState) {
  const stepParts = (entry.steps || []).map((s) =>
    [
      s.id || '',
      s.category || '',
      s.status || '',
      s.isError ? '1' : '0',
      s.durationMs || 0,
      isActivityStepExpanded(expandState, s.id) ? '1' : '0',
      s.summary || '',
      String(s.output || '').length,
      s.approvalInfo?.statusLabel || '',
      s.subagentInfo?.subStatus || '',
      s.interAgentInfo
        ? `${s.interAgentInfo.kind}:${s.interAgentInfo.peerItemId}:${s.interAgentInfo.hopCount ?? ''}`
        : '',
    ].join(':')
  );
  const liveThought = entry.liveThought
    ? `${entry.liveThought.thoughtId || ''}:${String(entry.liveThought.output || '').length}:${entry.liveThought.thoughtExcerpt || ''}:${entry.liveThought.thoughtPreview || ''}`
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

function buildApprovalCardSig(prop, msg, activeSession) {
  const baseKey = getApprovalRenderKey(prop, msg, activeSession);
  const status = prop?.status || msg?.metadata?.status || '';
  const mode = prop?.mode || msg?.metadata?.mode || '';
  if (status === 'pending' && mode === 'dispatch') {
    const catalogKey = (state.harnesses?.harnesses || [])
      .map((h) => `${h.id}:${h.installed ? 1 : 0}:${(h.models || []).length}`)
      .join(',');
    return `${baseKey}\u001f${catalogKey}`;
  }
  return baseKey;
}

function buildQuotaAlertSig(msg) {
  const alert = msg?.metadata?.quota_alert || {};
  const failedHarness = alert.harness || msg?.metadata?.harness || 'agy';
  const liveOptions = getFailoverCandidates(state.quota, state.harnesses, failedHarness);
  const options =
    liveOptions.length > 0
      ? liveOptions
      : Array.isArray(msg?.metadata?.failover_options)
        ? msg.metadata.failover_options
        : [];
  const optionsSig = options
    .slice(0, 3)
    .map((o) => `${o.harness || ''}:${o.model || ''}:${o.status || ''}:${o.name || ''}`)
    .join(',');
  let alertJson = '';
  try {
    alertJson = JSON.stringify(alert);
  } catch {
    alertJson = String(alert.title || '');
  }
  return [msg?.id != null ? String(msg.id) : '', String(msg?.content || ''), alertJson, optionsSig].join('\u001f');
}

function buildChatMessageSig(msg, { isAgent = false, liveDispatchSession = null } = {}) {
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

async function hydrateTimelineVisualPreviews(timeline, nodes, renderItemId) {
  if (!timeline || !Array.isArray(nodes) || nodes.length === 0) return;
  for (const node of nodes) {
    if (state.activeItemId !== renderItemId) return;
    if (!node || !node.isConnected) continue;
    const startGen = chatScrollController.getUserScrollGen();
    const prevHeight = Number(node.offsetHeight || 0);
    const isAboveOrStraddlingTop = Number(node.offsetTop || 0) < Number(timeline.scrollTop || 0);
    const anchor =
      !chatScrollController.isAutoScroll() &&
      chatScrollController.getSmoothIntent() !== 'jump' &&
      isAboveOrStraddlingTop
        ? captureScrollAnchor(timeline, { excludeEl: node })
        : null;

    try {
      await hydrateVisualPreviews(node);
    } catch {
      continue;
    }

    if (state.activeItemId !== renderItemId) return;
    if (!node.isConnected) continue;

    if (chatScrollController.isAutoScroll()) {
      chatScrollController.followIfLatched(timeline);
    } else if (
      chatScrollController.getSmoothIntent() !== 'jump' &&
      chatScrollController.getUserScrollGen() === startGen &&
      isAboveOrStraddlingTop
    ) {
      const heightDelta = Number(node.offsetHeight || 0) - prevHeight;
      if (anchor || heightDelta !== 0) {
        chatScrollController.withProgrammaticUpdate(timeline, () => {
          const restored = anchor ? restoreScrollAnchor(timeline, anchor) : false;
          if (!restored && heightDelta !== 0) {
            timeline.scrollTop = Math.max(0, Number(timeline.scrollTop || 0) + heightDelta);
          }
          chatScrollController.syncScrollButton(timeline, $('btnChatScrollBottom'));
        });
      }
    }
  }
}

function renderChatPane({ forceScroll = false, preserveScroll = false } = {}) {
  const { messages, sessions, proposals, hasMoreMessages, loadingEarlier } = state.activeChat;
  const isAgent = isAgentChannel(state.activeItem);
  const activeCoord = sessions.find(
    (s) => !s.parent_session_id && (s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval')
  );

  // Quiet live status now renders in drawer header summary; keep legacy pill hidden
  const pill = $('drawerSessionPill');
  const stopBtn = $('btnStopSession');
  pill?.classList.add('hidden');
  if (activeCoord) {
    stopBtn.classList.toggle(
      'hidden',
      activeCoord.status !== 'running' &&
        activeCoord.status !== 'queued' &&
        activeCoord.status !== 'waiting_approval'
    );
    stopBtn.innerHTML = `${renderIcon('square', { size: 11 })} ${activeCoord.cancel_requested ? 'Force Stop' : 'Stop'}`;
    stopBtn.title = activeCoord.cancel_requested
      ? 'Click again to force-stop an unresponsive/orphaned run immediately'
      : 'Stop active agent run';
    stopBtn.dataset.sessionId = activeCoord.id;
  } else {
    stopBtn.classList.add('hidden');
  }

  const timeline = $('chatTimeline');
  if (!timeline) return;

  const shouldFollow = Boolean(forceScroll || (!preserveScroll && chatScrollController.isAutoScroll()));

  // Build keyed timeline entries before mutating DOM
  const proposalMap = new Map(proposals.map((p) => [p.id, p]));
  const renderedProposalIds = new Set();
  const pendingProposals = proposals.filter((p) => p.status === 'pending');
  const seenKeys = new Map();
  const entries = [];
  const pushEntry = (baseKey, sig, html, { noAnchor = false } = {}) => {
    const cleanBase = String(baseKey || `entry:${entries.length}`);
    const count = (seenKeys.get(cleanBase) || 0) + 1;
    seenKeys.set(cleanBase, count);
    const key = count === 1 ? cleanBase : `${cleanBase}#${count}`;
    entries.push({ key, sig: String(sig ?? ''), html, noAnchor });
  };

  if (!messages.length && !pendingProposals.length && !state.liveThought) {
    if (isAgent) {
      const isWs = state.activeItem.project === 'general';
      const chips = (isWs ? AGENT_QUICK_PROMPTS.workspace : AGENT_QUICK_PROMPTS.project)
        .map(
          (q) =>
            `<button type="button" class="agent-quick-chip" data-quick-prompt="${escapeHtml(q.prompt)}">${escapeHtml(q.label)}</button>`
        )
        .join('');
      pushEntry(
        `empty:agent:${state.activeItem.id || (isWs ? 'ws' : state.activeItem.project)}`,
        `${isWs ? 'ws' : 'proj'}|${state.activeItem.title || ''}`,
        `
          <div class="chat-empty chat-empty-agent">
            <strong>${renderIcon('sparkles', { size: 15 })} ${escapeHtml(state.activeItem.title)}</strong>
            <p>${
              isWs
                ? 'Ask about status across all your repositories, triage ideas into tickets, or coordinate active runs.'
                : 'Ask about this repository, branches, recent commits, backlog priorities, or dispatch tickets.'
            }</p>
            <div class="agent-quick-chips">${chips}</div>
          </div>
        `
      );
    } else {
      pushEntry(
        'empty:item',
        'empty',
        `
          <div class="chat-empty">
            <strong>Start a live agent session</strong>
            <p>Pick <b>Plan</b> (detailed plan first), <b>Work</b>, <b>Orchestrate</b>, or send a <b>Chat</b> message below.</p>
          </div>
        `
      );
    }
  } else {
    if (hasMoreMessages) {
      pushEntry(
        'load-more',
        `loading:${loadingEarlier ? '1' : '0'}`,
        `
          <div class="chat-load-more-wrap">
            <button type="button" class="btn btn-ghost btn-xs chat-load-more-btn" id="btnLoadEarlierMessages" ${loadingEarlier ? 'disabled' : ''}>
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
        ...(state.runners?.active || []).map((s) => s.id),
        ...(state.runners?.queued || []).map((s) => s.id),
      ].filter(Boolean)
    );
    const timelineEntries = groupTimelineEntries(messages, {
      activeSessionIds,
      activeDispatchedSessionIds,
      hasActiveSession: Boolean(
        activeCoord && (activeCoord.status === 'running' || activeCoord.status === 'waiting_approval')
      ),
      isStreamingText: Boolean(state.streamingText && state.streamingAfterTool),
      liveThought: state.liveThought,
      proposalMap,
      viewMode: state.chatTraceMode,
    });

    for (const entry of timelineEntries) {
      if (entry.type === 'activity_group') {
        pushEntry(
          `grp:${entry.id}`,
          buildActivityGroupSig(entry, state.chatActivityExpandState),
          renderActivityGroupHtml(entry, {
            expandState: state.chatActivityExpandState,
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
          buildApprovalCardSig(prop, m, activeSession),
          renderApprovalCardHtml(prop, m)
        );
        continue;
      }

      if (m.kind === 'quota_alert') {
        pushEntry(
          `msg:${m.id}`,
          buildQuotaAlertSig(m),
          renderQuotaAlertCardHtml(m, {
            quota: state.quota,
            harnessesCatalog: state.harnesses,
            escapeHtml,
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
          buildChatMessageSig(m, { isAgent }),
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
      let directDispatchActionsHtml = '';
      if (directDispatchRes?.target_item_id) {
        directDispatchActionsHtml = `
          <div class="chat-approval-actions" style="margin-top:8px;">
            <button type="button" class="btn btn-ghost btn-xs" data-open-item="${escapeHtml(directDispatchRes.target_item_id)}">Open ${escapeHtml(directDispatchRes.target_item_id)}</button>
            ${
              liveSess
                ? `<button type="button" class="btn btn-danger-ghost btn-xs" data-cancel-session="${escapeHtml(liveSess.id)}">${renderIcon('square', { size: 11 })} Stop Override</button>`
                : ''
            }
          </div>
        `;
      }

      pushEntry(
        `msg:${m.id}`,
        buildChatMessageSig(m, { isAgent, liveDispatchSession: liveSess }),
        `
          <div class="chat-msg sender-${escapeHtml(m.sender_type)}">
            <div class="chat-msg-header">
              <div class="chat-msg-header-left">
                <span class="chat-sender">${escapeHtml(m.sender_name || m.sender_type)}</span>
                ${headerTagHtml}
              </div>
              <div class="chat-msg-header-right">
                ${headerStatsHtml}
                <span class="chat-msg-time"${tooltipText ? ` title="${escapeHtml(tooltipText)}"` : ''}>${formatRelative(m.created_at)}</span>
              </div>
            </div>
            <div class="chat-msg-body md-preview">${renderMarkdown(m.content || '')}</div>
            ${directDispatchActionsHtml}
          </div>
        `
      );
    }

    // Fallback: ensure any pending proposals not yet rendered in messages remain visible & actionable
    const unrenderedPending = pendingProposals
      .filter((p) => p.id && !renderedProposalIds.has(p.id))
      .reverse();
    for (const p of unrenderedPending) {
      const activeSession = findProposalActiveSession(p, null);
      pushEntry(
        `prop:${p.id}`,
        buildApprovalCardSig(p, null, activeSession),
        renderApprovalCardHtml(p, null)
      );
    }
  }

  // Capture anchor before mutating flex siblings or timeline children
  const isJumping = chatScrollController.getSmoothIntent() === 'jump';
  const anchor = !shouldFollow && !isJumping ? captureScrollAnchor(timeline) : null;
  let patchResult = { touched: [], total: 0, removed: 0 };

  chatScrollController.withProgrammaticUpdate(timeline, () => {
    // Compact live-only Sub-Agents / Stage strip (0px hidden whenever idle)
    const subBar = $('chatSubagentsBar');
    const subList = $('chatSubagentsList');
    if (subBar && subList) {
      const liveSubHtml = renderLiveSubagentsBarHtml(sessions, {
        activeParentId: activeCoord?.id || null,
        escapeHtml,
      });
      if (liveSubHtml) {
        subList.innerHTML = liveSubHtml;
        subBar.classList.remove('hidden');
      } else {
        subList.innerHTML = '';
        subBar.classList.add('hidden');
      }
    }

    // Pinned pending-approvals strip (hidden when pending count is 0)
    renderChatPendingStrip();

    // Composer quota banner (scroll managed by this enclosing programmatic block)
    renderComposerQuotaBanner({ manageScroll: false });

    // Live streaming bubble
    const streamBox = $('chatStreamingBubble');
    const streamSender = $('chatStreamingSender');
    if (streamSender) {
      const streamLabel = activeCoord?.harness || state.chatHarness || 'agy';
      streamSender.innerHTML = `${renderIcon('sparkles', { size: 13 })} ${escapeHtml(streamLabel)}`;
    }
    if (state.streamingText) {
      streamBox.classList.remove('hidden');
      $('chatStreamingContent').innerHTML = renderMarkdown(state.streamingText);
    } else {
      streamBox.classList.add('hidden');
    }

    // Keyed child reconciliation (preserves untouched nodes in place)
    patchResult = patchTimelineChildren(timeline, entries);

    // Deterministic scroll follow or anchor restoration
    if (forceScroll) {
      chatScrollController.scrollToBottomInstant(timeline);
    } else if (shouldFollow) {
      chatScrollController.followIfLatched(timeline);
    } else {
      if (chatScrollController.getSmoothIntent() !== 'jump') {
        restoreScrollAnchor(timeline, anchor);
      }
      chatScrollController.syncScrollButton(timeline, $('btnChatScrollBottom'));
    }
  });

  // Bind interactive handlers & visual preview hydration strictly on newly inserted/replaced nodes
  const visualNodes = [];
  for (const node of patchResult.touched) {
    const loadMoreBtn = node.querySelector?.('#btnLoadEarlierMessages');
    if (loadMoreBtn) {
      loadMoreBtn.addEventListener('click', loadEarlierMessages);
    }
    node.querySelectorAll?.('[data-quick-prompt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        $('chatInput').value = btn.dataset.quickPrompt || '';
        autoResizeChatInput();
        $('btnSendChat').click();
      });
    });
    bindProposalActionButtons(node);
    bindChatActivityEvents(node, {
      expandState: state.chatActivityExpandState,
      onCopy: (ok) => showToast(ok ? 'Command copied' : 'Unable to copy command', ok ? 'info' : 'error'),
    });
    bindChatQuotaAlertEvents(node, {
      onFailover: (opts) => handleQuotaFailover(opts),
      onSetDefaultHarness: (h, m) => handleSetDefaultHarness(h, m),
      onOpenUsageView: () => openUsageViewFromDrawer(),
    });
    if (node.querySelector?.('.md-visual-block')) {
      visualNodes.push(node);
    }
  }
  if (visualNodes.length > 0) {
    hydrateTimelineVisualPreviews(timeline, visualNodes, state.activeItemId);
  }

  if (state.activeItem) {
    renderDrawerHeaderSummary(state.activeItem);
    if (isAgent) {
      renderAgentOverviewPane(state.activeItem);
    } else {
      renderDrawerSessionHistory();
    }
  }
}

function renderAgentOverviewPane(item) {
  const pane = $('agentOverviewPane');
  if (!pane || !item) return;
  const isWs = item.project === 'general';
  const projMap = getProjectMap();
  const proj = projMap.get(item.project);
  const scopeItems = isWs ? state.items : state.items.filter((i) => i.project === item.project);
  const openCount = scopeItems.filter((i) => i.status !== 'done' && i.status !== 'wont_fix').length;
  const inProgCount = scopeItems.filter((i) => i.status === 'in_progress').length;
  const todoCount = scopeItems.filter((i) => i.status === 'todo').length;
  const backlogCount = scopeItems.filter((i) => i.status === 'backlog').length;

  const activeRuns = [
    ...(state.runners?.active || []),
    ...(state.runners?.queued || []),
  ].filter((s) => s.item_id !== item.id && (isWs || s.project === item.project));

  const effectivePolicy = getEffectiveDispatchPolicy(item.project);
  const quickPrompts = isWs ? AGENT_QUICK_PROMPTS.workspace : AGENT_QUICK_PROMPTS.project;

  const projectsSummaryHtml = isWs
    ? `
      <div class="agent-ov-section">
        <div class="agent-ov-label">Projects (${state.projects.length})</div>
        <div class="agent-ov-projects">
          ${state.projects
            .map((p) => {
              const cnt = state.items.filter(
                (i) => i.project === p.slug && i.status !== 'done' && i.status !== 'wont_fix'
              ).length;
              return `
                <button type="button" class="agent-ov-proj-row" data-switch-agent-project="${escapeHtml(p.slug)}">
                  <span class="project-dot" style="background:${sanitizeHexColor(p.color)}"></span>
                  <span class="agent-ov-proj-name">${escapeHtml(p.name)}</span>
                  <span class="muted small">${cnt} open</span>
                </button>
              `;
            })
            .join('')}
        </div>
      </div>
    `
    : `
      <div class="agent-ov-section">
        <div class="agent-ov-label">Repository</div>
        <div class="agent-ov-meta-box">
          <div><strong>${escapeHtml(proj?.name || item.project)}</strong> <span class="muted small">(${escapeHtml(item.project)})</span></div>
          ${proj?.repo ? `<div class="muted small mono">${escapeHtml(proj.repo)}</div>` : '<div class="muted small">No repo URL configured</div>'}
          <div class="muted small">Default branch: <code>${escapeHtml(proj?.default_branch || 'main')}</code></div>
        </div>
      </div>
    `;

  const runsHtml =
    activeRuns.length > 0
      ? activeRuns
          .map(
            (s) => `
          <div class="agent-ov-run-row">
            <div>
              <button type="button" class="btn-link" data-open-item="${escapeHtml(s.item_id)}">${escapeHtml(s.item_id)}</button>
              <span class="muted small">· ${escapeHtml(s.action)} · ${escapeHtml(s.status)}</span>
            </div>
            <button type="button" class="btn btn-danger-ghost btn-xs" data-cancel-session="${escapeHtml(s.id)}">${renderIcon('square', { size: 11 })} Stop</button>
          </div>
        `
          )
          .join('')
      : '<div class="muted small">No other item sessions running right now.</div>';

  const agentSessions = state.activeChat?.sessions || [];
  const agentTelemetryHtml = renderInspectorTelemetrySummaryHtml(agentSessions, item, {
    escapeHtml,
  });
  const agentSubCount = agentSessions.filter((s) => s && s.parent_session_id).length;
  const agentSubHtml = renderSubagentHistoryHtml(agentSessions, {
    escapeHtml,
    formatRelative,
    formatDuration,
  });
  const approvedPlansHtml = renderApprovedPlansDisclosureHtml(
    state.activeChat?.proposals || [],
    {
      escapeHtml,
      formatRelative,
    }
  );

  pane.innerHTML = `
    <div class="agent-ov-header">
      <div class="agent-ov-title">${renderIcon('sparkles', { size: 15 })} ${escapeHtml(item.title)}</div>
      <div class="agent-ov-desc muted small">${escapeHtml(parseAgentOverviewBody(item.body))}</div>
    </div>

    <div class="agent-ov-stats">
      <div class="agent-ov-stat"><strong>${openCount}</strong><span>Open</span></div>
      <div class="agent-ov-stat"><strong>${inProgCount}</strong><span>In Progress</span></div>
      <div class="agent-ov-stat"><strong>${todoCount}</strong><span>Todo</span></div>
      <div class="agent-ov-stat"><strong>${backlogCount}</strong><span>Backlog</span></div>
    </div>

    ${projectsSummaryHtml}

    <div class="agent-ov-section">
      <div class="agent-ov-label">Active Runs (${activeRuns.length})</div>
      <div class="agent-ov-runs">${runsHtml}</div>
    </div>

    <div class="agent-ov-section">
      <label class="field">
        <span>Dispatch Policy</span>
        <select id="agentDispatchPolicySelect" data-policy-project="${escapeHtml(item.project)}" ${isFeatureEnabled('directDispatch') ? '' : 'disabled'}>
          <option value="approval" ${!isFeatureEnabled('directDispatch') || effectivePolicy === 'approval' ? 'selected' : ''}>Ask via Dispatch Card (Recommended)</option>
          ${
            isFeatureEnabled('directDispatch')
              ? `<option value="direct" ${effectivePolicy === 'direct' ? 'selected' : ''}>Direct Dispatch (Stop override in chat)</option>`
              : ''
          }
        </select>
      </label>
      <div class="muted small">${
        isFeatureEnabled('directDispatch')
          ? 'Applies in both <strong>Advisor</strong> and <strong>Hands-On</strong> modes. Controls whether this agent proposes a Dispatch Card or dispatches tickets directly.'
          : 'Approval-gated dispatch is enforced by the server security profile.'
      }</div>
    </div>

    <div class="agent-ov-section">
      <div class="agent-ov-label">Quick Actions</div>
      <div class="agent-quick-chips">
        ${quickPrompts
          .map(
            (q) =>
              `<button type="button" class="agent-quick-chip" data-quick-prompt="${escapeHtml(q.prompt)}">${escapeHtml(q.label)}</button>`
          )
          .join('')}
      </div>
    </div>

    <div class="agent-ov-section">
      <div class="agent-ov-label">Session History &amp; Token Usage</div>
      ${agentTelemetryHtml ? `<div class="drawer-telemetry-summary muted small">${agentTelemetryHtml}</div>` : ''}
      <div class="session-history-list">
        ${renderSessionHistoryHtml(agentSessions, {
          escapeHtml,
          formatRelative,
          formatDuration,
          limit: 6,
        })}
      </div>
    </div>

    ${
      agentSubHtml
        ? `
          <div class="agent-ov-section">
            <div class="agent-ov-label">Sub-Agents &amp; Stages (${agentSubCount})</div>
            <div class="session-history-list">${agentSubHtml}</div>
          </div>
        `
        : ''
    }

    ${
      approvedPlansHtml
        ? `
          <div class="agent-ov-section">
            ${approvedPlansHtml}
          </div>
        `
        : ''
    }

    <div class="agent-ov-section agent-ov-footer-tools">
      <div class="agent-ov-label">Conversation Context</div>
      <div class="agent-ov-context-row">
        <code class="small muted">${escapeHtml(item.chat_id ? `${item.chat_id.slice(0, 14)}…` : 'Fresh session')}</code>
        <div style="display:flex;gap:6px;">
          ${item.chat_id ? `<button type="button" class="btn btn-ghost btn-xs" id="btnAgentCopyResume">Copy Resume</button>` : ''}
          <button type="button" class="btn btn-ghost btn-xs" id="btnAgentOverviewReset">${renderIcon('refresh-cw', { size: 12 })} New Context</button>
        </div>
      </div>
    </div>
  `;

  pane.querySelectorAll('[data-open-item]').forEach((btn) => {
    btn.addEventListener('click', () => openItemDrawer(btn.dataset.openItem, 'chat'));
  });
  pane.querySelectorAll('[data-open-approved-plan]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const proposalId = btn.dataset.openApprovedPlan || '';
      if (!proposalId) return;
      const prop = (state.activeChat?.proposals || []).find((p) => p && p.id === proposalId);
      if (!prop) return;
      const title = String(prop.title || 'Approved Plan').trim() || 'Approved Plan';
      const markdown = extractApprovedPlanMarkdown(prop) || title;
      const opened = openCanvasArtifact({
        kind: 'markdown',
        title,
        lang: 'markdown',
        markdown,
      });
      if (!opened) {
        openApprovalDetailModal({ proposalId: prop.id, queueMode: false });
      }
    });
  });
  pane.querySelectorAll('[data-switch-agent-project]').forEach((btn) => {
    btn.addEventListener('click', () => openProjectAgent(btn.dataset.switchAgentProject));
  });
  pane.querySelectorAll('[data-cancel-session]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api.cancelSession(btn.dataset.cancelSession);
        showToast('Stop signal sent', 'info');
        await refreshRunners();
        await refreshData();
        if (state.activeItem) renderAgentOverviewPane(state.activeItem);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  });
  pane.querySelectorAll('[data-quick-prompt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      $('chatInput').value = btn.dataset.quickPrompt || '';
      autoResizeChatInput();
      if (isCompactWorkbenchViewport()) {
        setInspectorOpen(false, { persist: false });
      }
      $('btnSendChat').click();
    });
  });
  const policySel = pane.querySelector('#agentDispatchPolicySelect');
  if (policySel) {
    policySel.addEventListener('change', async () => {
      try {
        const res = await api.updateAgentPolicy({
          project: policySel.dataset.policyProject,
          dispatchPolicy: policySel.value,
        });
        state.agentPolicy = res.agentPolicy || state.agentPolicy;
        showToast(
          policySel.value === 'direct'
            ? 'Direct dispatch enabled (use Stop button to override)'
            : 'Approval-gated dispatch enabled',
          'success'
        );
      } catch (err) {
        showToast(err.message, 'error');
      }
    });
  }
  const copyBtn = pane.querySelector('#btnAgentCopyResume');
  if (copyBtn && item.chat_id) {
    copyBtn.addEventListener('click', async () => {
      const cmd = buildResumeCommand(item.chat_harness || 'agy', item.chat_id);
      await navigator.clipboard.writeText(cmd);
      showToast(`Copied ${cmd.split(' ')[0]} resume command`, 'success');
    });
  }
  const resetBtn = pane.querySelector('#btnAgentOverviewReset');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => handleResetActiveChat());
  }
}

function getChatAutoModelInfo() {
  const item = state.activeItem;
  const proj = item ? state.projects.find((p) => p.slug === item.project) || null : null;
  const isAgent = isAgentChannel(item);
  return resolveUiEffectiveModel({
    harness: state.chatHarness || 'agy',
    defaultHarness: state.harnessSettings?.defaultHarness || 'agy',
    action: state.chatAction || getDefaultChatAction(isAgent),
    isAgent,
    project: proj,
    modelSettings: state.modelSettings,
    harnessSettings: state.harnessSettings,
    harnessesCatalog: state.harnesses,
  });
}

function getChatAutoEffortInfo() {
  const item = state.activeItem;
  const proj = item ? state.projects.find((p) => p.slug === item.project) || null : null;
  const isAgent = isAgentChannel(item);
  return resolveUiEffectiveEffort({
    harness: state.chatHarness || 'agy',
    defaultHarness: state.harnessSettings?.defaultHarness || 'agy',
    action: state.chatAction || getDefaultChatAction(isAgent),
    isAgent,
    project: proj,
    modelSettings: state.modelSettings,
    harnessSettings: state.harnessSettings,
    harnessesCatalog: state.harnesses,
  });
}

function isActiveChatSticky() {
  const item = state.activeItem;
  if (!item) return false;
  return Boolean(
    item.chat_pref_harness || item.chat_model || item.chat_effort || state.chatModel || state.chatEffort
  );
}

async function persistActiveChatPreferences({ reset = false } = {}) {
  const itemId = state.activeItemId;
  if (!itemId) return;
  try {
    const payload = reset
      ? { reset: true }
      : {
          harness: state.chatHarness || 'agy',
          model: state.chatModel || '',
          effort: state.chatEffort || '',
        };
    const res = await api.updateItemChatPreferences(itemId, payload);
    if (res?.item && state.activeItemId === itemId) {
      state.activeItem = res.item;
      const listIdx = state.items.findIndex((i) => i.id === res.item.id);
      if (listIdx >= 0) state.items[listIdx] = res.item;
      const agentIdx = state.agents.findIndex((a) => a.id === res.item.id);
      if (agentIdx >= 0) state.agents[agentIdx] = res.item;
      renderDrawerHeaderSummary(res.item);
      if (isAgentChannel(res.item)) {
        renderAgentOverviewPane(res.item);
      } else {
        renderDrawerSessionHistory();
      }
    }
  } catch {
    // Non-fatal: selection will still be sent & persisted with the next message
  }
}

function syncChatModelCapabilityNote() {
  const noteEl = $('chatModelCapabilityNote');
  if (!noteEl) return;
  const autoInfo = getChatAutoModelInfo();
  const note = getSelectedModelCapabilityNote({
    harnessesCatalog: state.harnesses,
    harnessId: state.chatHarness || 'agy',
    selectedModelId: state.chatModel || '',
    autoModelId: autoInfo.model || '',
  });
  noteEl.textContent = note;
  noteEl.title = note;
  noteEl.classList.toggle('hidden', !note);
}

function syncChatEffortPills() {
  const fieldEl = $('chatEffortField');
  const pillsEl = $('chatEffortPills');
  if (!pillsEl) return;
  const supportedEfforts = getSupportedEffortsForHarness(state.harnesses, state.chatHarness || 'agy');
  if (supportedEfforts.length === 0 && !state.chatEffort) {
    pillsEl.innerHTML = '';
    fieldEl?.classList.add('hidden');
    return;
  }
  fieldEl?.classList.remove('hidden');
  const autoEffortInfo = getChatAutoEffortInfo();
  pillsEl.innerHTML = renderEffortPillsHtml({
    supportedEfforts,
    selected: state.chatEffort || '',
    defaultEffort: autoEffortInfo.effort || '',
    escapeHtml,
  });
}

function syncChatPopoverFooterMeta() {
  const metaEl = $('chatPopoverFootMeta');
  if (!metaEl) return;
  if (isActiveChatSticky()) {
    metaEl.textContent = 'Pinned to chat';
    return;
  }
  const runners = state.runners?.runners || [];
  if (runners.length === 0) {
    metaEl.textContent = 'No runner connected';
    return;
  }
  if (runners.length > 1) {
    const item = state.activeItem;
    const proj = item ? state.projects.find((p) => p.slug === item.project) || null : null;
    const info = buildChatRunnerRoutingInfo({
      project: proj,
      runners,
      selectedTargetRunnerId: state.chatTargetRunnerId,
    });
    metaEl.textContent = info.ownership?.routingLabel || '';
    return;
  }
  metaEl.textContent = 'Policy Auto';
}

function syncChatHarnessPill() {
  const labelEl = $('chatHarnessPillLabel');
  const pillBtn = $('btnChatHarnessPill');
  const dotEl = $('chatHarnessSwitchDot');
  const fastBtn = $('btnAgentFastModel');
  const resetPrefsBtn = $('btnResetChatPrefs');
  const item = state.activeItem;
  const switchingFrom = item?.chat_id ? item.chat_harness || 'agy' : '';
  const autoInfo = getChatAutoModelInfo();
  const autoEffortInfo = getChatAutoEffortInfo();
  const isSticky = isActiveChatSticky();
  const pillInfo = formatHarnessModelPill({
    harness: state.chatHarness || 'agy',
    model: state.chatModel || '',
    defaultModel: autoInfo.model || getDefaultModelForHarness(state.harnesses, state.chatHarness),
    effort: state.chatEffort || '',
    defaultEffort: autoEffortInfo.effort || '',
    isFast: state.agentFastModel,
    isSticky,
    switchingFrom,
  });
  if (labelEl) labelEl.textContent = pillInfo.label;
  if (pillBtn) {
    pillBtn.title = pillInfo.title;
    pillBtn.classList.toggle('is-sticky', pillInfo.isSticky);
  }
  if (dotEl) dotEl.classList.toggle('hidden', !pillInfo.isSwitching);
  if (resetPrefsBtn) {
    resetPrefsBtn.classList.toggle('hidden', !isSticky);
  }
  if (fastBtn) {
    const fastModel = getFastModelForHarness(state.harnesses, state.chatHarness) || 'gemini-helium';
    fastBtn.classList.toggle('active', state.agentFastModel);
    fastBtn.setAttribute('aria-pressed', state.agentFastModel ? 'true' : 'false');
    fastBtn.title = `Toggle fast model (${fastModel}) for ${state.chatHarness || 'agy'}`;
  }
  syncChatModelCapabilityNote();
  syncChatPopoverFooterMeta();
}

function syncChatHarnessSwitchHint() {
  const hintEl = $('chatHarnessSwitchHint');
  if (hintEl) {
    const item = state.activeItem;
    const currentChatHarness = item?.chat_id ? item.chat_harness || 'agy' : '';
    if (currentChatHarness && state.chatHarness && currentChatHarness !== state.chatHarness) {
      const info = getHarnessInfo(state.harnesses, state.chatHarness);
      hintEl.innerHTML = `${renderIcon('refresh-cw', { size: 12 })} Fresh ${escapeHtml(info?.name || state.chatHarness)} session (switching from ${escapeHtml(currentChatHarness)})`;
      hintEl.classList.remove('hidden');
    } else {
      hintEl.innerHTML = '';
      hintEl.classList.add('hidden');
    }
  }
  syncChatHarnessPill();
}

function renderComposerQuotaBanner({ manageScroll = true } = {}) {
  const slot = $('chatQuotaBanner');
  if (!slot) return;
  const selectedHarness = $('chatHarnessSelect')?.value || state.chatHarness || 'agy';
  const html = renderComposerQuotaBannerHtml(selectedHarness, {
    quota: state.quota,
    harnessesCatalog: state.harnesses,
    escapeHtml,
  });
  const prevHidden = slot.classList.contains('hidden');
  const nextHidden = !html;
  if (prevHidden === nextHidden && slot.innerHTML === html) {
    return;
  }

  const timeline = $('chatTimeline');
  const shouldManageScroll = Boolean(manageScroll && timeline && state.activeItemId);
  const isJumping = chatScrollController.getSmoothIntent() === 'jump';
  const anchor =
    shouldManageScroll && !chatScrollController.isAutoScroll() && !isJumping
      ? captureScrollAnchor(timeline)
      : null;

  const applyBanner = () => {
    if (!html) {
      slot.innerHTML = '';
      slot.classList.add('hidden');
    } else {
      slot.innerHTML = html;
      slot.classList.remove('hidden');
      bindChatQuotaAlertEvents(slot, {
        onFailover: (opts) => handleQuotaFailover(opts),
        onSetDefaultHarness: (h, m) => handleSetDefaultHarness(h, m),
        onOpenUsageView: () => openUsageViewFromDrawer(),
      });
    }
    if (shouldManageScroll) {
      if (chatScrollController.isAutoScroll()) {
        chatScrollController.followIfLatched(timeline);
      } else {
        if (chatScrollController.getSmoothIntent() !== 'jump') {
          restoreScrollAnchor(timeline, anchor);
        }
        chatScrollController.syncScrollButton(timeline, $('btnChatScrollBottom'));
      }
    }
  };

  if (shouldManageScroll) {
    chatScrollController.withProgrammaticUpdate(timeline, applyBanner);
  } else {
    applyBanner();
  }
}

function openUsageViewFromDrawer() {
  closeItemDrawer();
  state.view = 'usage';
  renderMain();
  refreshQuotaAndUsage().catch(() => {});
}

async function handleSetDefaultHarness(harnessId, modelId = '') {
  if (!harnessId) return;
  try {
    await api.updateHarnessSettings({
      defaultHarness: harnessId,
      defaultModel: modelId || '',
    });
    showToast(
      `Workspace default harness switched to ${harnessId}${modelId ? ` (${modelId})` : ''}`,
      'success'
    );
    await Promise.all([refreshData(), refreshQuotaAndUsage()]);
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function handleQuotaFailover({ harness, model = '', retry = false } = {}) {
  if (!harness) return;
  state.chatHarness = harness;
  state.chatModel = model || '';
  const fastModel = getFastModelForHarness(state.harnesses, harness);
  state.agentFastModel = Boolean(fastModel && state.chatModel === fastModel);
  $('btnAgentFastModel')?.classList.toggle('active', state.agentFastModel);
  syncChatHarnessPicker({ resetSelection: false });
  renderComposerQuotaBanner();

  if (!retry || !state.activeItemId) {
    showToast(`Switched chat harness to ${harness}${model ? ` (${model})` : ''}`, 'success');
    $('chatInput')?.focus();
    return;
  }

  // Find the most recent user message/action to retry on the failover harness
  const messages = state.activeChat?.messages || [];
  let lastUserMsg = null;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].sender_type === 'user' && messages[i].kind === 'text') {
      lastUserMsg = messages[i];
      break;
    }
  }
  const retryContent = lastUserMsg?.content || '';
  const isAgent = isAgentChannel(state.activeItem);
  const retryAction = lastUserMsg?.metadata?.action || state.chatAction || getDefaultChatAction(isAgent);

  if (!retryContent && (retryAction === 'message' || isAgent)) {
    showToast(`Switched to ${harness}. Type a message to continue.`, 'info');
    $('chatInput')?.focus();
    return;
  }

  try {
    const sentItemId = state.activeItemId;
    const normalizedAgentAction = normalizeChatAction(retryAction, true, {
      allowHandsOn: isFeatureEnabled('handsOnAgents'),
    });
    const payload = isAgent
      ? {
          action: normalizedAgentAction,
          content: retryContent,
          sandbox: normalizedAgentAction !== 'work',
          harness,
          model: state.chatModel,
          effort: state.chatEffort || '',
          persistPreferences: true,
        }
      : {
          action: retryAction,
          content: retryContent,
          harness,
          model: state.chatModel,
          effort: state.chatEffort || '',
          pipelineProfile: normalizePipelineProfile(
            $('chatPipelineProfileSelect')?.value || state.chatPipelineProfile,
            DEFAULT_PIPELINE_PROFILE
          ),
          persistPreferences: true,
          codeBranch: $('drawerCodeBranch')?.value?.trim() || undefined,
          codePr: $('drawerCodePr')?.value?.trim() || undefined,
        };
    await api.sendItemMessage(sentItemId, payload);
    showToast(`Failed over & retried on ${harness}${state.chatModel ? ` (${state.chatModel})` : ''}`, 'success');
    await loadItemChat(sentItemId, { forceScroll: true });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function syncChatRunnerRouting({ resetSelection = false } = {}) {
  const fieldEl = $('chatTargetRunnerField');
  const selEl = $('chatTargetRunnerSelect');
  if (!fieldEl || !selEl) return;

  const item = state.activeItem;
  const proj = item ? state.projects.find((p) => p.slug === item.project) || null : null;
  const runners = state.runners?.runners || [];

  if (resetSelection) {
    state.chatTargetRunnerId = '';
  }

  const info = buildChatRunnerRoutingInfo({
    project: proj,
    runners,
    selectedTargetRunnerId: state.chatTargetRunnerId,
  });

  if (info.showSelector && runners.length > 1) {
    const defaultLabel = info.ownership.preferredRunnerId
      ? `Project default (${info.ownership.effectiveRunnerName})`
      : info.ownership.owners.length === 1
        ? `Auto (${info.ownership.owners[0].runnerName})`
        : 'Auto (any mapped runner)';
    const opts = [
      `<option value="" ${state.chatTargetRunnerId === '' ? 'selected' : ''}>${escapeHtml(defaultLabel)}</option>`,
      ...(info.ownership.preferredRunnerId
        ? [`<option value="auto" ${state.chatTargetRunnerId === 'auto' ? 'selected' : ''}>Auto (any online runner)</option>`]
        : []),
      ...runners.map((r) => {
        const owns = info.ownership.owners.some((o) => o.runnerId === r.id);
        const meta = [r.is_online ? 'online' : 'offline', owns ? 'owns repo' : ''].filter(Boolean).join(', ');
        return `<option value="${escapeHtml(r.id)}" ${state.chatTargetRunnerId === r.id ? 'selected' : ''}>${escapeHtml(r.name || r.id)} (${escapeHtml(meta)})</option>`;
      }),
    ];
    selEl.innerHTML = opts.join('');
    selEl.value = state.chatTargetRunnerId || '';
    fieldEl.classList.remove('hidden');
  } else {
    selEl.innerHTML = '';
    fieldEl.classList.add('hidden');
  }
  syncChatPopoverFooterMeta();
}

function syncChatHarnessPicker({ resetSelection = false } = {}) {
  const harnessSel = $('chatHarnessSelect');
  const modelSel = $('chatModelSelect');
  if (!harnessSel || !modelSel) return;

  if (resetSelection && state.activeItem) {
    const proj = state.projects.find((p) => p.slug === state.activeItem.project) || null;
    const initial = resolveInitialChatSelection({
      item: state.activeItem,
      sessions: state.activeChat.sessions || [],
      project: proj,
      harnessSettings: state.harnessSettings,
      modelSettings: state.modelSettings,
      harnessesCatalog: state.harnesses,
    });
    state.chatHarness = initial.harness;
    state.chatModel = initial.model;
    state.chatEffort = initial.effort || '';
    const fastModel = getFastModelForHarness(state.harnesses, state.chatHarness);
    state.agentFastModel = Boolean(fastModel && state.chatModel === fastModel);
    $('btnAgentFastModel')?.classList.toggle('active', state.agentFastModel);
  }

  populateHarnessSelect(harnessSel, state.harnesses, {
    selected: state.chatHarness,
    hideUninstalled: true,
  });
  state.chatHarness = harnessSel.value || state.chatHarness || 'agy';
  const autoInfo = getChatAutoModelInfo();
  const autoLabel = autoInfo.model
    ? `Auto (${formatShortModelName(autoInfo.model)})`
    : 'Auto';
  populateModelSelect(modelSel, state.harnesses, state.chatHarness, {
    selected: state.chatModel,
    defaultLabel: autoLabel,
  });
  state.chatModel = modelSel.value || '';
  syncChatEffortPills();
  const fastModel = getFastModelForHarness(state.harnesses, state.chatHarness);
  state.agentFastModel = Boolean(fastModel && state.chatModel === fastModel);
  syncChatRunnerRouting({ resetSelection });
  syncChatHarnessSwitchHint();
  renderComposerQuotaBanner();
}

function populateDrawerFields(item) {
  state.activeItem = item;
  const isAgent = isAgentChannel(item);
  $('itemDrawer').classList.toggle('is-agent-drawer', isAgent);
  $('drawerForm').classList.toggle('hidden', isAgent);
  $('agentOverviewPane')?.classList.toggle('hidden', !isAgent);
  $('btnDeleteItem')?.classList.toggle('hidden', isAgent);

  const toggleLabel = $('btnToggleInspectorLabel');
  if (toggleLabel) toggleLabel.textContent = isAgent ? 'Overview' : 'Details';
  const toggleBtn = $('btnToggleInspector');
  if (toggleBtn) {
    toggleBtn.title = isAgent ? 'Toggle overview inspector (I)' : 'Toggle details inspector (I)';
  }

  $('drawerItemId').textContent = item.id;
  const hdrTitle = $('drawerHeaderTitle');
  if (hdrTitle) {
    hdrTitle.textContent = item.title || '';
    hdrTitle.title = item.title || '';
  }
  renderDrawerHeaderSummary(item);

  if (isAgent) {
    syncChatPipelineProfileSelect({ resetFromItem: state.chatSelectionInitializedFor !== item.id });
    setChatAction(state.chatAction);
    renderAgentOverviewPane(item);
    syncChatHarnessPicker({ resetSelection: state.chatSelectionInitializedFor !== item.id });
    return;
  }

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
  const harnessBadge = $('drawerChatHarnessBadge');
  if (harnessBadge) {
    if (item.chat_id) {
      harnessBadge.textContent = item.chat_harness || 'agy';
      harnessBadge.classList.remove('hidden');
    } else {
      harnessBadge.classList.add('hidden');
    }
  }
  $('drawerBody').value = item.body || '';
  $('drawerBodyPreview').innerHTML = renderMarkdown(item.body || '');
  hydrateVisualPreviews($('drawerBodyPreview')).catch(() => {});
  $('drawerUpdatedMeta').textContent = `Updated ${formatRelative(item.updated_at)}`;
  syncChatPipelineProfileSelect({ resetFromItem: state.chatSelectionInitializedFor !== item.id });
  setChatAction(state.chatAction);
  renderDrawerSessionHistory();
  syncChatHarnessPicker({ resetSelection: state.chatSelectionInitializedFor !== item.id });
}

async function handleResetActiveChat() {
  if (!state.activeItemId) return;
  try {
    const res = await api.resetItemChat(state.activeItemId);
    showToast('Started fresh agent conversation context', 'success');
    await refreshData();
    if (res?.item) populateDrawerFields(res.item);
    await loadItemChat(state.activeItemId, { forceScroll: true });
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function ensureProjectAgentMaterialized(slug) {
  const targetSlug = !slug || slug === 'all' ? 'general' : slug;
  const cached = getAgentForProject(targetSlug);
  if (cached) return cached;
  const data = await api.getProjectAgent(targetSlug);
  if (data?.item) {
    if (!state.agents.some((a) => a.id === data.item.id)) {
      state.agents.push(data.item);
    }
    return data.item;
  }
  return null;
}

async function openProjectAgent(slug, { fromView = state.view } = {}) {
  try {
    const agentItem = await ensureProjectAgentMaterialized(slug);
    if (agentItem?.id) {
      return openItemFromView(agentItem.id, { fromView, initialPane: 'chat' });
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function loadItemChat(itemId, { forceScroll = false, preserveScroll = false } = {}) {
  const data = await api.getItemChat(itemId);
  if (state.activeItemId !== itemId) return;
  const mergedMessages = mergeFetchedMessages(state.activeChat.messages, data.messages || []);
  const totalMessages = Math.max(
    Number(data.totalMessages || data.item?.messages_count || 0),
    mergedMessages.length
  );
  const hasMoreMessages = totalMessages > mergedMessages.length;

  state.activeChat = {
    messages: mergedMessages,
    sessions: data.sessions || [],
    proposals: data.proposals || [],
    hasMoreMessages,
    loadingEarlier: false,
  };
  const shouldInitSelection = state.chatSelectionInitializedFor !== itemId;
  if (shouldInitSelection) {
    state.chatSelectionInitializedFor = itemId;
  }
  populateDrawerFields(data.item);
  syncChatHarnessPicker({ resetSelection: shouldInitSelection });
  renderChatPane({ forceScroll, preserveScroll });
  syncOpenApprovalModal();
}

function disconnectItemStream() {
  currentStreamKey = '';
  if (itemStream) {
    itemStream.close();
    itemStream = null;
  }
}

function handlePane1StreamEvent(eventType, data) {
  const activeId = state.activeItemId;
  if (!activeId) return;
  if (
    data?.itemId &&
    String(data.itemId).trim().toUpperCase() !== String(activeId).trim().toUpperCase()
  ) {
    return;
  }

  if (eventType === 'thought_delta') {
    const chunk = data.text || '';
    if (!chunk) return;
    const incomingId = String(data.thoughtId || '');
    const incomingSessionId = String(data.sessionId || '');
    if (
      !state.liveThought ||
      (incomingId && state.liveThought.thoughtId && state.liveThought.thoughtId !== incomingId) ||
      (incomingSessionId &&
        state.liveThought.sessionId &&
        state.liveThought.sessionId !== incomingSessionId)
    ) {
      state.liveThought = {
        sessionId: incomingSessionId,
        thoughtId: incomingId,
        text: chunk,
        startedAt: Date.now(),
      };
    } else {
      state.liveThought.text += chunk;
      if (incomingId && !state.liveThought.thoughtId) state.liveThought.thoughtId = incomingId;
    }
    state.streamingAfterTool = false;

    const tl = $('chatTimeline');
    const previewEl = tl?.querySelector('[data-live-thought-preview]');
    const bodyEl = tl?.querySelector('[data-live-thought-body]');
    if (previewEl) {
      chatScrollController.withProgrammaticUpdate(tl, () => {
        previewEl.textContent = extractLiveThoughtExcerpt(state.liveThought.text);
        if (bodyEl) {
          bodyEl.textContent = state.liveThought.text;
        }
        chatScrollController.followIfLatched(tl);
      });
    } else {
      renderChatPane();
    }
    return;
  }

  if (eventType === 'delta') {
    const hadLiveThought = Boolean(state.liveThought);
    const wasStreamingAfterTool = Boolean(state.streamingAfterTool);
    const chunk = data.text || '';
    state.streamingText += chunk;
    if (chunk) {
      state.liveThought = null;
      state.streamingAfterTool = true;
    }
    if (
      (hadLiveThought || !wasStreamingAfterTool) &&
      state.streamingAfterTool &&
      $('chatTimeline')?.querySelector('.chat-activity-drawer.is-live')
    ) {
      renderChatPane();
      return;
    }
    const streamBox = $('chatStreamingBubble');
    const tl = $('chatTimeline');
    const isJumping = chatScrollController.getSmoothIntent() === 'jump';
    const anchor =
      !chatScrollController.isAutoScroll() && !isJumping ? captureScrollAnchor(tl) : null;
    chatScrollController.withProgrammaticUpdate(tl, () => {
      streamBox.classList.remove('hidden');
      $('chatStreamingContent').innerHTML = renderMarkdown(state.streamingText);
      if (chatScrollController.isAutoScroll()) {
        chatScrollController.followIfLatched(tl);
      } else {
        if (chatScrollController.getSmoothIntent() !== 'jump') {
          restoreScrollAnchor(tl, anchor);
        }
        chatScrollController.syncScrollButton(tl, $('btnChatScrollBottom'));
      }
    });
    return;
  }

  if (eventType === 'message') {
    if (!data.message) return;
    if (
      data.message.sender_type === 'agent' &&
      (data.message.kind === 'text' || data.message.kind === 'plan')
    ) {
      state.streamingText = '';
      state.streamingAfterTool = false;
      state.liveThought = null;
    } else if (
      data.message.kind === 'tool_call' ||
      data.message.kind === 'tool_result' ||
      data.message.kind === 'thought' ||
      data.message.kind === 'subagent_event'
    ) {
      state.streamingAfterTool = false;
      state.liveThought = null;
    }
    upsertChatMessage(data.message);
    renderChatPane();
    if (data.message.kind === 'approval_request') {
      syncOpenApprovalModal();
    }
    return;
  }

  if (eventType === 'session_update') {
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
      state.streamingAfterTool = false;
      state.liveThought = null;
    }
    renderChatPane();
    return;
  }

  if (eventType === 'subagent_update') {
    if (!data.session) return;
    const idx = state.activeChat.sessions.findIndex((s) => s.id === data.session.id);
    if (idx >= 0) state.activeChat.sessions[idx] = data.session;
    else state.activeChat.sessions.push(data.session);
    renderChatPane();
    return;
  }

  if (eventType === 'proposal_update') {
    if (!data.proposal) return;
    const idx = state.activeChat.proposals.findIndex((p) => p.id === data.proposal.id);
    if (idx >= 0) state.activeChat.proposals[idx] = data.proposal;
    else state.activeChat.proposals.unshift(data.proposal);
    renderChatPane();
    syncOpenApprovalModal();
    return;
  }

  if (eventType === 'quota_alert') {
    if (data?.alert?.title) {
      showToast(data.alert.title, 'error');
    }
    refreshQuotaAndUsage().catch(() => {});
  }
}

function syncActiveChatStream({ force = false, excludePane1 = false } = {}) {
  const rawIds = [
    excludePane1 ? null : state.activeItemId,
    state.splitChat.open ? state.splitChat.itemId : null,
  ];
  const ids = [];
  const seen = new Set();
  for (const id of rawIds) {
    const clean = String(id || '').trim().toUpperCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    ids.push(clean);
  }
  const nextKey = ids.join(',');
  if (!force && nextKey === currentStreamKey && itemStream && !itemStream.isClosed?.()) {
    return;
  }

  disconnectItemStream();
  if (ids.length === 0) return;

  currentStreamKey = nextKey;
  const dispatch = (eventType) => (data) => {
    handlePane1StreamEvent(eventType, data);
    if (state.splitChat.open && state.splitChat.itemId && pane2Controller) {
      pane2Controller.handleStreamEvent(eventType, data);
    }
  };
  const handlers = {
    onReconnect: () => {
      if (state.activeItemId) {
        loadItemChat(state.activeItemId).catch(() => {});
      }
      if (state.splitChat.open && state.splitChat.itemId && pane2Controller) {
        pane2Controller.reloadThread({ preserveScroll: true }).catch(() => {});
      }
    },
    thought_delta: dispatch('thought_delta'),
    delta: dispatch('delta'),
    message: dispatch('message'),
    session_update: dispatch('session_update'),
    subagent_update: dispatch('subagent_update'),
    proposal_update: dispatch('proposal_update'),
    quota_alert: (data) => {
      handlePane1StreamEvent('quota_alert', data);
      if (state.splitChat.open && state.splitChat.itemId && pane2Controller) {
        const isPane2Target =
          data?.itemId &&
          String(data.itemId).trim().toUpperCase() ===
            String(state.splitChat.itemId).trim().toUpperCase();
        if (isPane2Target) {
          pane2Controller.handleStreamEvent('quota_alert', data);
          refreshQuotaAndUsage().catch(() => {});
        }
      }
    },
  };

  if (ids.length === 1) {
    itemStream = connectItemStream(ids[0], handlers);
  } else {
    itemStream = connectMultiItemStream(ids, handlers);
  }
}

async function openItemFromView(
  itemId,
  { fromView = '', initialPane = 'chat', openProposalId = '' } = {}
) {
  if (!itemId) return;
  if (fromView === 'board' || fromView === 'list' || fromView === 'proposals') {
    state.returnOrigin = {
      view: fromView,
      label: fromView === 'proposals' ? 'Back to Reviews' : 'Back to Tasks',
    };
  } else {
    state.returnOrigin = null;
  }

  if (!isCompactWorkbenchViewport()) {
    const targetItem =
      state.items.find((i) => i.id === itemId) ||
      state.agents.find((a) => a.id === itemId);
    if (
      state.project !== 'all' &&
      targetItem?.project &&
      targetItem.project !== state.project
    ) {
      state.project = targetItem.project === 'general' ? 'all' : targetItem.project;
    }
    if (state.view !== 'inbox') {
      state.view = 'inbox';
    }
    renderMain({ skipAutoOpenThread: true });
  }

  await openItemDrawer(itemId, initialPane);
  syncChatReturnOriginPill();

  if (openProposalId && state.activeItemId === itemId) {
    openApprovalDetailModal({ proposalId: openProposalId, queueMode: false });
  }
}

async function jumpToThreadInChats(itemId, { projectSlug = '', isAgent = false } = {}) {
  if (!itemId) return;
  state.returnOrigin = null;
  if (state.project !== 'all' && projectSlug && state.project !== projectSlug) {
    state.project = projectSlug === 'general' ? 'all' : projectSlug;
  }
  if (!isCompactWorkbenchViewport() && state.view !== 'inbox') {
    state.view = 'inbox';
    renderMain({ skipAutoOpenThread: true });
  }
  if (isAgent && projectSlug) {
    await openProjectAgent(projectSlug, { fromView: '' });
  } else {
    await openItemDrawer(itemId, 'chat');
  }
  syncChatReturnOriginPill();
}

async function openItemDrawer(itemId, initialPane = 'chat') {
  const openSeq = ++itemOpenSeq;
  const prevPane1Id = state.activeItemId;
  const openingPane2Thread = Boolean(
    state.splitChat.open &&
      state.splitChat.itemId &&
      String(state.splitChat.itemId).trim().toUpperCase() ===
        String(itemId || '').trim().toUpperCase()
  );
  if (openingPane2Thread) {
    // Prevent duplicate dual-composer race: swap Pane 2 away from the incoming Pane 1 thread
    state.splitChat.itemId = null;
  }
  closeApprovalDetailModal();
  destroyCanvasGraphInstance();
  state.canvasSheet = closeCanvasSheetState(state.canvasSheet);
  const cached =
    state.items.find((i) => i.id === itemId) || state.agents.find((a) => a.id === itemId);
  const isInitiallyAgent = cached
    ? isAgentChannel(cached)
    : /^AGENT-/i.test(String(itemId || ''));
  state.activeItemId = itemId;
  if (
    isChatDrawerDocked() &&
    state.project !== 'all' &&
    cached?.project &&
    cached.project !== state.project
  ) {
    state.project = cached.project === 'general' ? 'all' : cached.project;
    renderSidebar();
    renderTopbar();
  }
  if (state.project === 'all' || !cached?.project || cached.project === state.project) {
    state.lastThreadByScope = writeLastThreadForScope(state.project, itemId);
  }
  if (cached?.project && cached.project !== 'general') {
    state.lastThreadByScope = writeLastThreadForScope(cached.project, itemId);
  }
  state.chatAction = getDefaultChatAction(isInitiallyAgent);
  state.chatPipelineProfile = normalizePipelineProfile(
    cached?.pipeline_profile ?? cached?.pipelineProfile,
    DEFAULT_PIPELINE_PROFILE
  );
  state.chatSelectionInitializedFor = null;
  state.activeChat = {
    messages: [],
    sessions: [],
    proposals: [],
    hasMoreMessages: false,
    loadingEarlier: false,
  };
  state.streamingText = '';
  state.streamingAfterTool = false;
  state.liveThought = null;
  state.previewMode = false;
  resetActivityExpandState(state.chatActivityExpandState);
  const tl = $('chatTimeline');
  if (tl) {
    chatScrollController.withProgrammaticUpdate(tl, () => {
      tl.innerHTML = '';
      tl.scrollTop = 0;
    });
  }
  chatScrollController.reset(tl, $('btnChatScrollBottom'));
  const initialInspectorOpen = resolveInitialInspectorOpen({
    initialPane,
    isCompactViewport: isCompactWorkbenchViewport(),
  });
  setInspectorOpen(initialInspectorOpen, { persist: false });
  if (isCanvasSheetEligibleNow()) {
    const slot = $('chatCanvasArtifactSlot');
    if (slot) slot.innerHTML = '';
    syncCanvasSheetUi();
  }
  closeComposerPopovers();
  $('chatSubagentsBar')?.classList.add('hidden');
  const subList = $('chatSubagentsList');
  if (subList) subList.innerHTML = '';
  $('drawerBody').classList.remove('hidden');
  $('drawerBodyPreview').classList.add('hidden');

  if (!isChatDrawerDocked()) {
    $('drawerBackdrop').classList.remove('hidden');
  } else {
    $('drawerBackdrop').classList.add('hidden');
    $('chatStageEmpty')?.classList.add('hidden');
  }
  $('itemDrawer').classList.remove('hidden');
  $('itemDrawer').setAttribute('aria-hidden', 'false');
  syncSplitCanvasCoordination();
  syncSidebarActiveThreadHighlight();
  syncChatReturnOriginPill();

  if (openingPane2Thread && pane2Controller) {
    if (
      prevPane1Id &&
      String(prevPane1Id).trim().toUpperCase() !== String(itemId || '').trim().toUpperCase()
    ) {
      pane2Controller.openThread(prevPane1Id, { forceScroll: true }).catch(() => {});
    } else {
      pane2Controller.showPicker();
    }
  } else if (state.splitChat.open) {
    pane2Controller?.refreshPicker();
  }

  if (cached) {
    populateDrawerFields(cached);
    linkedContextStripController.loadForItem(cached).catch(() => {});
    ensureKnowledgeNotesHydratedForContextStrip();
  } else {
    linkedContextStripController.clear();
  }

  // Connect SSE stream before fetching initial chat so events emitted mid-fetch are never missed
  syncActiveChatStream();

  try {
    await loadItemChat(itemId, { forceScroll: true });
    if (openSeq !== itemOpenSeq || state.activeItemId !== itemId) return;
    if (state.activeItem) {
      linkedContextStripController.loadForItem(state.activeItem).catch(() => {});
      ensureKnowledgeNotesHydratedForContextStrip();
    }
  } catch (err) {
    if (openSeq === itemOpenSeq && state.activeItemId === itemId) {
      syncActiveChatStream({ excludePane1: true });
      showToast(err.message, 'error');
    }
  }
}

function closeItemDrawer() {
  destroyCanvasGraphInstance();
  linkedContextStripController.clear();
  closeSplitChat({ restoreSidebar: true });
  closeApprovalDetailModal();
  destroyCanvasGraphInstance();
  state.canvasSheet = closeCanvasSheetState(state.canvasSheet);
  undockCanvasSheet({
    ...getCanvasSheetRefs(),
    inspectorOpen: false,
  });
  disconnectItemStream();
  state.activeItemId = null;
  state.activeItem = null;
  state.returnOrigin = null;
  state.chatSelectionInitializedFor = null;
  state.chatHarness = state.harnessSettings?.defaultHarness || 'agy';
  state.chatModel = '';
  state.chatEffort = '';
  state.chatTargetRunnerId = '';
  state.chatPipelineProfile = DEFAULT_PIPELINE_PROFILE;
  syncChatPipelineProfileSelect();
  state.streamingText = '';
  state.streamingAfterTool = false;
  state.liveThought = null;
  resetActivityExpandState(state.chatActivityExpandState);
  chatScrollController.reset($('chatTimeline'), $('btnChatScrollBottom'));
  closeComposerPopovers();
  $('drawerBackdrop').classList.add('hidden');
  $('itemDrawer').classList.add('hidden');
  $('itemDrawer').setAttribute('aria-hidden', 'true');
  if (isChatDrawerDocked()) {
    syncDockedChatStageVisibility();
  }
  syncSplitCanvasCoordination();
  syncChatReturnOriginPill();
  syncSidebarActiveThreadHighlight();
}

// ---- Data Loading & Global SSE ----

async function refreshQuotaAndUsage() {
  state.usageLoading = true;
  state.usageError = '';
  try {
    const [quotaResult, usageResult] = await Promise.allSettled([
      api.getQuota(),
      api.getUsageSummary({
        days: state.usageRangeDays,
        project: state.usageProjectFilter,
        harness: state.usageHarnessFilter,
      }),
    ]);
    if (quotaResult.status === 'fulfilled' && quotaResult.value) {
      state.quota = quotaResult.value;
    }
    if (usageResult.status === 'fulfilled' && usageResult.value) {
      state.usageSummary = usageResult.value;
    }
    if (quotaResult.status === 'rejected' && usageResult.status === 'rejected') {
      state.usageError =
        usageResult.reason?.message || quotaResult.reason?.message || 'Unable to fetch quota telemetry.';
    }
  } finally {
    state.usageLoading = false;
  }
  renderSidebar();
  if (state.view === 'usage') {
    renderTopbar();
    renderUsageView();
  }
  if (state.activeItemId) {
    renderComposerQuotaBanner();
  }
}

async function refreshRunners({ includeQuota = true } = {}) {
  if (refreshRunnersInFlight) {
    refreshRunnersQueued = true;
    refreshRunnersQueuedIncludeQuota = refreshRunnersQueuedIncludeQuota || Boolean(includeQuota);
    return refreshRunnersInFlight;
  }
  const runOnce = async () => {
    const seq = ++refreshRunnersSeq;
    const prevById = new Map(
      (state.runners?.runners || []).map((r) => [r.id, r.restartState?.status || ''])
    );
    const shouldFetchQuota = includeQuota && Date.now() - lastQuotaFetchAt > 8000;
    const [res, harnessRes, quotaRes] = await Promise.all([
      api.getRunnerDashboard(),
      includeQuota ? api.getHarnesses().catch(() => null) : Promise.resolve(null),
      shouldFetchQuota ? api.getQuota().catch(() => null) : Promise.resolve(null),
    ]);
    if (seq !== refreshRunnersSeq) return;
    if (quotaRes) lastQuotaFetchAt = Date.now();
    state.runners = res.runners;
    if (res.discoveredRepos) {
      state.discoveredRepos = res.discoveredRepos;
      pruneSelectedImportKeys();
    }
    for (const r of state.runners?.runners || []) {
      const prevStatus = prevById.get(r.id);
      const nextStatus = r.restartState?.status || '';
      const announceKey = `${r.id}:${r.restartState?.id || ''}:${nextStatus}`;
      if (
        ['pending', 'draining', 'restarting'].includes(prevStatus) &&
        nextStatus === 'completed' &&
        r.is_online &&
        !announcedRestartResults.has(announceKey)
      ) {
        announcedRestartResults.add(announceKey);
        showToast(`Runner "${r.name}" restarted and is back online!`, 'success');
      } else if (
        ['pending', 'draining', 'restarting'].includes(prevStatus) &&
        (nextStatus === 'failed' || nextStatus === 'expired') &&
        !announcedRestartResults.has(announceKey)
      ) {
        announcedRestartResults.add(announceKey);
        showToast(
          nextStatus === 'expired'
            ? `Runner "${r.name}" restart timed out${r.restartState?.error ? `: ${r.restartState.error}` : ''}`
            : `Runner "${r.name}" restart failed${r.restartState?.error ? `: ${r.restartState.error}` : ''}`,
          'error'
        );
      }
    }
    if (harnessRes) {
      state.harnesses = harnessRes;
      if (harnessRes.harnessSettings) state.harnessSettings = harnessRes.harnessSettings;
      if (state.activeItemId) syncChatHarnessPicker({ resetSelection: false });
    }
    if (quotaRes) {
      state.quota = quotaRes;
      if (state.activeItemId) renderComposerQuotaBanner();
    }
    renderSidebar();
    renderTopbar();
    if (isFeatureEnabled('terminal')) {
      terminalController?.syncRunners();
    }
    if (state.activeItem && isAgentChannel(state.activeItem)) {
      renderDrawerHeaderSummary(state.activeItem);
      renderAgentOverviewPane(state.activeItem);
    }
    if (state.view === 'runners') {
      renderRunnersView();
    } else if (state.view === 'qa') {
      qaWorkbenchController.syncStream();
    } else if (state.view === 'usage' && includeQuota) {
      refreshQuotaAndUsage().catch(() => {});
    } else if ($('firstRunOnboarding')) {
      renderMain();
    }
    if (state.activeItemId) {
      syncChatRunnerRouting({ resetSelection: false });
    }
  };

  refreshRunnersInFlight = runOnce().finally(() => {
    refreshRunnersInFlight = null;
    if (refreshRunnersQueued) {
      const nextIncludeQuota = refreshRunnersQueuedIncludeQuota;
      refreshRunnersQueued = false;
      refreshRunnersQueuedIncludeQuota = false;
      refreshRunners({ includeQuota: nextIncludeQuota }).catch(() => {});
    }
  });
  return refreshRunnersInFlight;
}

async function refreshData() {
  const [boot, propRes] = await Promise.all([api.bootstrap(), api.listProposals('pending')]);
  state.config = boot.config || {};
  syncFeatureGatedControls();
  state.projects = boot.projects || [];
  state.items = boot.items || [];
  state.agents = boot.agents || [];
  state.agentPolicy = boot.agentPolicy || { defaultDispatchPolicy: 'approval', byProject: {} };
  state.harnessSettings = boot.harnessSettings || { defaultHarness: 'agy', defaultModel: '' };
  if (boot.modelSettings) state.modelSettings = boot.modelSettings;
  if (boot.worktreeSettings) state.worktreeSettings = boot.worktreeSettings;
  state.harnesses = boot.harnesses || state.harnesses;
  state.quota = boot.quota || state.quota;
  state.runners = boot.runners || null;
  state.discoveredRepos = boot.discoveredRepos || {
    unmapped: [],
    repos: [],
    runnersScanned: 0,
    workspaceRootsByRunner: {},
  };
  pruneSelectedImportKeys();
  state.proposals = propRes.proposals || [];
  state.proposalsCount = state.proposals.length;
  renderMain();
  if (isFeatureEnabled('terminal')) {
    terminalController?.syncRunners();
  }
  if (state.view === 'usage') {
    refreshQuotaAndUsage().catch(() => {});
  } else if (state.view === 'qa') {
    qaWorkbenchController.refreshView({ silent: true }).catch(() => {});
  } else if (state.view === 'knowledge') {
    knowledgeWorkbenchController.refreshView({ silent: true }).catch(() => {});
  } else {
    qaWorkbenchController.refreshOverview().catch(() => {});
  }
  if (state.activeItemId) {
    syncChatHarnessPicker({ resetSelection: false });
  }
  modelSettingsController?.syncFromState();
  if (state.activeItem) {
    if (isAgentChannel(state.activeItem)) {
      const fresh = state.agents.find((a) => a.id === state.activeItem.id) || state.activeItem;
      state.activeItem = fresh;
      renderAgentOverviewPane(fresh);
      renderDrawerHeaderSummary(fresh);
    } else {
      const fresh = state.items.find((i) => i.id === state.activeItem.id) || state.activeItem;
      state.activeItem = fresh;
      renderDrawerHeaderSummary(fresh);
      renderDrawerSessionHistory();
    }
  }
  if (state.splitChat.open && pane2Controller) {
    if (state.splitChat.itemId) {
      const p2Id = state.splitChat.itemId;
      const freshP2 =
        state.agents.find((a) => a.id === p2Id) ||
        state.items.find((i) => i.id === p2Id) ||
        null;
      if (!freshP2) {
        state.splitChat.itemId = null;
        if (state.approvalModal.open && state.approvalModal.sourcePane === 'pane2') {
          closeApprovalDetailModal();
        }
        pane2Controller.showPicker();
        syncActiveChatStream();
        syncSidebarActiveThreadHighlight();
      } else {
        pane2Controller.syncItemMeta(freshP2);
      }
    }
    pane2Controller.refreshPicker();
  }
}

function startGlobalEvents() {
  if (globalStream) globalStream.close();
  globalStream = connectGlobalStream({
    onReconnect: () => {
      refreshData().catch(() => {});
      if (state.activeItemId) loadItemChat(state.activeItemId).catch(() => {});
      if (state.splitChat.open && state.splitChat.itemId) {
        pane2Controller?.reloadThread({ preserveScroll: true }).catch(() => {});
      }
    },
    item_updated: () => refreshData().catch(() => {}),
    item_deleted: () => refreshData().catch(() => {}),
    projects_updated: () => refreshData().catch(() => {}),
    proposal_updated: () => refreshData().catch(() => {}),
    settings_updated: () => refreshData().catch(() => {}),
    runner_updated: () => refreshRunners().catch(() => {}),
    terminal_updated: () => refreshRunners().catch(() => {}),
    quota_updated: () => refreshQuotaAndUsage().catch(() => {}),
    qa_updated: (ev) => qaWorkbenchController.handleQaUpdated(ev),
    knowledge_updated: () => {
      knowledgeWorkbenchController.handleKnowledgeUpdated();
      if (state.activeItem) {
        linkedContextStripController.refresh().catch(() => {});
      }
    },
  });
}

// ---- Modals & Event Bindings ----

function openModal(id) {
  sidebarMenuController?.close();
  topbarMoreMenuController?.close();
  $(id).classList.remove('hidden');
}
function closeModal(id) {
  const el = $(id);
  if (!el) return;
  el.classList.add('hidden');
  if (id === 'chatSwitcherModal') {
    el.setAttribute('aria-hidden', 'true');
    chatPickerController?.reset();
  } else if (id === 'knowledgeSwitcherModal') {
    el.setAttribute('aria-hidden', 'true');
    state.knowledge.switcherOpen = false;
  }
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

function updateProjectModalProvisionPreview() {
  const isEdit = Boolean($('projectEditSlug').value);
  const repoVal = ($('projectRepo')?.value || '').trim();
  if (isEdit) {
    const visSelect = $('projectExistingGithubVisibility');
    if (visSelect) visSelect.classList.toggle('hidden', Boolean(repoVal));
    return;
  }
  const enabled = $('projectProvisionEnabled')?.checked;
  const controls = $('projectProvisionControls');
  const preview = $('projectProvisionPreview');
  const slug = slugifyClient($('projectName')?.value || '') || '<project-slug>';
  const rootDir = getPreferredRunnerProjectsDir();
  const targetPath = rootDir ? `${rootDir.replace(/\/+$/, '')}/${slug}` : `<handoff-sibling>/${slug}`;

  if (controls) controls.classList.toggle('hidden', !enabled);
  if (preview) {
    const onlineCount = getOnlineRunners().length;
    if (!enabled) {
      preview.textContent = 'Only registers the project in Handoff (you can provision or map it later).';
    } else if (onlineCount === 0) {
      preview.textContent = `Will queue for ${targetPath} as soon as a VPS host runner comes online.`;
    } else {
      preview.innerHTML = `Target VPS path: <code>${escapeHtml(targetPath)}</code>`;
    }
  }
  const hasRemoteRepo = Boolean(repoVal);
  $('projectGithubVisField')?.classList.toggle('hidden', hasRemoteRepo);
  $('projectCloneHint')?.classList.toggle('hidden', !hasRemoteRepo);
}

function updateProjectWorktreeControls() {
  const enabledEl = $('projectWorktreeEnabled');
  const maxSel = $('projectWorktreeMaxParallel');
  const warnEl = $('projectWorktreeWarning');
  if (!enabledEl || !maxSel || !warnEl) return;
  const enabled = Boolean(enabledEl.checked);
  maxSel.disabled = !enabled;
  const maxParallel = Math.max(1, Math.min(4, Number(maxSel.value) || 1));
  const warning = getWorktreeConfigWarning({
    enabled,
    maxParallel,
    parallelWorktreesEnabled: isFeatureEnabled('parallelWorktrees'),
    securityProfile: state.config?.profile || 'standard',
    runners: state.runners?.runners || [],
  });
  warnEl.textContent = warning;
  warnEl.classList.toggle('hidden', !warning);
}

function openProjectModal(slug = null) {
  const proj = slug ? state.projects.find((p) => p.slug === slug) : null;
  $('projectEditSlug').value = proj ? proj.slug : '';
  $('projectModalTitle').textContent = proj ? `Edit Project: ${proj.name}` : 'New Project';
  $('projectName').value = proj ? proj.name : '';
  $('projectDesc').value = proj ? proj.description : '';
  $('projectRepo').value = proj ? proj.repo : '';
  if ($('projectDefaultBranch')) {
    $('projectDefaultBranch').value = proj ? proj.default_branch || 'main' : 'main';
  }
  $('projectColor').value = proj ? proj.color || '#6366f1' : '#6366f1';
  const projHarnessSel = $('projectDefaultHarness');
  const projModelSel = $('projectDefaultModel');
  if (projHarnessSel && projModelSel) {
    const defHarness = proj?.default_harness || '';
    const defModel = proj?.default_model || '';
    populateHarnessSelect(projHarnessSel, state.harnesses, {
      selected: defHarness,
      includeInherit: true,
      inheritLabel: `Workspace default (${state.harnessSettings?.defaultHarness || 'agy'})`,
    });
    populateModelSelect(
      projModelSel,
      state.harnesses,
      defHarness || state.harnessSettings?.defaultHarness || 'agy',
      { selected: defModel, defaultLabel: 'Harness default' }
    );
  }
  $('btnDeleteProject').classList.toggle('hidden', !proj || proj.slug === 'general');

  const createBox = $('projectProvisionCreateBox');
  const statusBox = $('projectVpsStatusBox');
  const worktreeBox = $('projectWorktreeBox');
  const runners = state.runners?.runners || [];
  const onlineRunners = getOnlineRunners();
  const runnerHasGh = onlineRunners.some((r) => r.capabilities?.hasGh);

  if (!proj) {
    const allowProvision = isFeatureEnabled('provisioning');
    createBox?.classList.toggle('hidden', !allowProvision);
    statusBox?.classList.add('hidden');
    worktreeBox?.classList.add('hidden');
    if ($('projectProvisionEnabled')) {
      $('projectProvisionEnabled').checked = allowProvision && onlineRunners.length > 0;
    }
    if ($('projectGithubVisibility')) {
      $('projectGithubVisibility').value = runnerHasGh ? 'private' : 'none';
    }
    const targetSel = $('projectTargetRunner');
    const targetField = $('projectTargetRunnerField');
    if (targetSel && targetField) {
      if (runners.length > 1) {
        targetSel.innerHTML =
          `<option value="">Any online runner</option>` +
          runners
            .map(
              (r) =>
                `<option value="${escapeHtml(r.id)}">${escapeHtml(r.name)} (${r.is_online ? 'online' : 'offline'})</option>`
            )
            .join('');
        targetField.classList.remove('hidden');
      } else {
        targetSel.innerHTML = '';
        targetField.classList.add('hidden');
      }
    }
    updateProjectModalProvisionPreview();
  } else {
    createBox?.classList.add('hidden');
    if (proj.slug === 'general') {
      statusBox?.classList.add('hidden');
      worktreeBox?.classList.add('hidden');
    } else {
      statusBox?.classList.remove('hidden');
      if (worktreeBox) {
        worktreeBox.classList.remove('hidden');
        const wtEntry = state.worktreeSettings?.byProject?.[proj.slug] || null;
        const wtEnabled = Boolean(wtEntry?.enabled);
        const wtMaxParallel = wtEntry
          ? Math.max(1, Math.min(4, Number(wtEntry.maxParallel) || 1))
          : 1;
        worktreeBox.dataset.initialEnabled = wtEnabled ? '1' : '0';
        worktreeBox.dataset.initialMaxParallel = String(wtMaxParallel);
        if ($('projectWorktreeEnabled')) $('projectWorktreeEnabled').checked = wtEnabled;
        if ($('projectWorktreeMaxParallel')) {
          $('projectWorktreeMaxParallel').value = String(wtMaxParallel);
        }
        updateProjectWorktreeControls();
      }
      const vps = getProjectVpsStatus(proj);
      const badge = $('projectVpsStatusBadge');
      const detail = $('projectVpsStatusDetail');
      const actions = $('projectExistingProvisionActions');
      const visSelect = $('projectExistingGithubVisibility');
      if (badge) {
        badge.className = `vps-status-chip ${vps.state}`;
        badge.textContent = vps.label;
      }
      if (detail) {
        if (vps.state === 'mapped') {
          const owners = Array.isArray(vps.owners) && vps.owners.length > 0
            ? vps.owners
            : [{ runnerName: vps.runnerName, path: vps.path, isOnline: vps.online !== false }];
          detail.innerHTML = owners
            .map(
              (o) =>
                `<div><strong>${escapeHtml(o.runnerName)}</strong> (${o.isOnline ? 'online' : 'offline'})${o.path ? ` · <code>${escapeHtml(o.path)}</code>` : ''}</div>`
            )
            .join('');
        } else if (vps.state === 'provisioning') {
          detail.textContent = 'Host runner is setting up the directory & mapping in real time…';
        } else if (vps.state === 'failed') {
          detail.textContent = `Last attempt failed: ${vps.error}`;
        } else {
          const rootDir = getPreferredRunnerProjectsDir();
          detail.innerHTML = rootDir
            ? `Not mapped yet. Provisioning will create/clone into <code>${escapeHtml(rootDir.replace(/\/+$/, '') + '/' + proj.slug)}</code>.`
            : 'Not mapped on any online runner yet.';
        }
      }
      const prefField = $('projectPreferredRunnerField');
      const prefSel = $('projectPreferredRunner');
      if (prefField && prefSel) {
        const prefVal = String(proj.preferred_runner_id || '').trim();
        if (runners.length > 0 || prefVal) {
          const ownership = getProjectRunnerOwnership(proj, runners);
          const hasPrefInRunners = Boolean(prefVal && runners.some((r) => r.id === prefVal));
          const fallbackOpt =
            prefVal && !hasPrefInRunners
              ? `<option value="${escapeHtml(prefVal)}" selected>Pin: ${escapeHtml(prefVal)} (offline / not connected)</option>`
              : '';
          prefSel.innerHTML =
            `<option value="" ${!prefVal ? 'selected' : ''}>Auto (route to runner owning repo)</option>` +
            fallbackOpt +
            runners
              .map((r) => {
                const owns = ownership.owners.some((o) => o.runnerId === r.id);
                const info = [r.is_online ? 'online' : 'offline', owns ? 'owns repo' : 'no repo'].join(', ');
                return `<option value="${escapeHtml(r.id)}" ${prefVal === r.id ? 'selected' : ''}>Pin: ${escapeHtml(r.name || r.id)} (${info})</option>`;
              })
              .join('');
          prefSel.value = prefVal;
          prefField.classList.remove('hidden');
        } else {
          prefSel.innerHTML = '';
          prefField.classList.add('hidden');
        }
      }
      const canProvision =
        isFeatureEnabled('provisioning') && (vps.state === 'unmapped' || vps.state === 'failed');
      actions?.classList.toggle('hidden', !canProvision);
      if (visSelect) {
        const hasRepo = Boolean(proj.repo && proj.repo.trim());
        visSelect.classList.toggle('hidden', hasRepo);
        visSelect.value = runnerHasGh ? 'private' : 'none';
      }
    }
  }

  openModal('projectModal');
}

function openChatSwitcher() {
  const loginVisible = $('loginScreen') && !$('loginScreen').classList.contains('hidden');
  if (loginVisible) return;
  sidebarMenuController?.close();
  topbarMoreMenuController?.close();
  closeComposerPopovers();
  openModal('chatSwitcherModal');
  $('chatSwitcherModal')?.setAttribute('aria-hidden', 'false');
  chatPickerController?.open();
}

function closeChatSwitcher() {
  closeModal('chatSwitcherModal');
  $('chatSwitcherModal')?.setAttribute('aria-hidden', 'true');
  chatPickerController?.reset();
}

function bindEvents() {
  const mdEventOpts = {
    onOpenItem: (targetItemId) => openItemDrawer(targetItemId, 'chat'),
    onJumpToDiffFile: jumpFromFlowDiffToChangeMap,
    onCopy: (ok, info) =>
      showToast(
        ok ? (info?.kind === 'file' ? 'File path copied' : 'Code copied') : 'Unable to copy',
        ok ? 'info' : 'error'
      ),
  };
  bindMarkdownEvents($('chatTimeline'), mdEventOpts);
  bindMarkdownEvents($('chatStreamingContent'), mdEventOpts);
  bindMarkdownEvents($('drawerBodyPreview'), mdEventOpts);
  bindMarkdownEvents($('mainContent'), mdEventOpts);
  bindMarkdownEvents($('chatCanvasArtifactSlot'), mdEventOpts);
  $('chatCanvasArtifactSlot')?.addEventListener('click', (e) => {
    const selectBtn = e.target.closest('[data-canvas-select-option]');
    if (!selectBtn) return;
    e.preventDefault();
    handleClarifyCanvasSelectOption(selectBtn, { inOverlay: false });
  });
  bindChangeMapEvents($('mainContent'));
  bindChangeMapEvents($('approvalDetailBody'));
  bindChangeMapEvents($('chatCanvasArtifactSlot'));

  const switchView = (view) => {
    state.view = view;
    state.returnOrigin = null;
    syncChatReturnOriginPill();
    closeMobileSidebar();
    closeModal('projectSheetModal');
    renderMain();
    if (view === 'runners') {
      refreshRunners({ includeQuota: true }).catch(() => {});
    } else if (view === 'usage') {
      refreshQuotaAndUsage().catch(() => {});
    } else if (view === 'qa') {
      qaWorkbenchController.refreshView().catch(() => {});
    } else if (view === 'knowledge') {
      knowledgeWorkbenchController.refreshView().catch(() => {});
    }
    $('mainContent').scrollTop = 0;
  };

  // Cmd/Ctrl+K Quick Chat Switcher (FEAT-066)
  chatPickerController = createChatPickerController({
    inputEl: $('chatSwitcherInput'),
    listEl: $('chatSwitcherList'),
    getData: () => {
      const proposalCtx = getProposalPartitionContext();
      return {
        projects: state.projects,
        items: state.items,
        agents: state.agents,
        proposalsByItem: buildProposalsByItemMap(proposalCtx),
        partitionCtx: proposalCtx,
        getActivityTime: getItemActivityTime,
        activeItemId: state.activeItemId,
        secondaryItemId: state.splitChat.open ? state.splitChat.itemId : null,
        activeProject: state.project,
      };
    },
    onSelect: (entry) => {
      closeChatSwitcher();
      if (!entry?.id) return;
      jumpToThreadInChats(entry.id, {
        projectSlug: entry.projectSlug || '',
        isAgent: Boolean(entry.isAgent),
      });
    },
    onClose: () => closeChatSwitcher(),
  });
  chatPickerController.bindEvents();
  $('btnQuickChatSwitcher')?.addEventListener('click', () => openChatSwitcher());
  $('btnSidebarQuickSwitcher')?.addEventListener('click', (e) => {
    e.stopPropagation();
    openChatSwitcher();
  });
  $('chatSwitcherModal')?.addEventListener('click', (e) => {
    if (e.target === $('chatSwitcherModal')) closeChatSwitcher();
  });
  $('btnChatReturnOrigin')?.addEventListener('click', () => {
    const targetView = state.returnOrigin?.view;
    state.returnOrigin = null;
    syncChatReturnOriginPill();
    if (targetView) {
      switchView(targetView);
    }
  });

  // Sidebar Settings & Tools Disclosure Popover (FEAT-056)
  sidebarMenuController = createSidebarMenuController({
    triggerEl: $('btnSidebarMenu'),
    popoverEl: $('sidebarMenuPopover'),
    sidebarEl: $('sidebar'),
    backdropEl: $('sidebarBackdrop'),
    isCollapsed: () => Boolean(state.sidebarCollapsed),
    onCloseSidebar: () => {
      $('sidebar')?.classList.remove('open');
      $('sidebarBackdrop')?.classList.add('hidden');
    },
  });
  sidebarMenuController.bindEvents();

  // Topbar More ▾ Secondary Views Dropdown (Activity & Usage — BUG-025)
  topbarMoreMenuController = createTopbarMoreMenuController({
    triggerEl: $('btnTopbarMore'),
    menuEl: $('topbarMoreMenu'),
    labelEl: $('topbarMoreLabel'),
    statusDotEl: $('topbarMoreStatusDot'),
    badgeEl: $('topbarMoreBadge'),
  });
  topbarMoreMenuController.bindEvents();
  syncTopbarMoreMenu();

  // Navigation (desktop sidebar + topbar tabs + mobile bottom bar)
  applySidebarCollapsedState();
  $('btnToggleSidebar')?.addEventListener('click', () => {
    state.splitChat.autoCollapsedSidebar = false;
    state.sidebarCollapsed = !state.sidebarCollapsed;
    writeSidebarCollapsedPreference(state.sidebarCollapsed);
    applySidebarCollapsedState();
  });

  $('btnWorkspaceAgent')?.addEventListener('click', (e) => {
    e.stopPropagation();
    $('sidebar').classList.remove('open');
    $('sidebarBackdrop').classList.add('hidden');
    openProjectAgent('general');
  });
  $('btnSheetWorkspaceAgent')?.addEventListener('click', () => {
    closeModal('projectSheetModal');
    openProjectAgent('general');
  });
  $('btnOpenProjectAgent')?.addEventListener('click', () => {
    const agentScope =
      !isScopedView(state.view) || state.project === 'all' ? 'general' : state.project;
    openProjectAgent(agentScope);
  });
  document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });
  document.querySelectorAll('#tasksViewModeBar [data-view]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });
  $('sidebarChatSearch')?.addEventListener('input', (e) => {
    state.sidebarChatQuery = e.target.value || '';
    renderSidebar();
  });
  document.querySelectorAll('[data-sidebar-chat-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.sidebarChatFilter = normalizeSidebarChatFilter(btn.dataset.sidebarChatFilter);
      renderSidebar();
    });
  });
  $('viewTabs')?.addEventListener('keydown', (e) => {
    const tabs = Array.from(document.querySelectorAll('#viewTabs [role="tab"]'));
    const activeTab = e.target.closest('[role="tab"]');
    if (!activeTab || tabs.length === 0) return;
    const nextIndex = resolveNextTabIndex(tabs.indexOf(activeTab), e.key, tabs.length);
    if (nextIndex < 0) return;
    e.preventDefault();
    const nextTab = tabs[nextIndex];
    if (nextTab?.dataset?.view) {
      switchView(nextTab.dataset.view);
      nextTab.focus();
    }
  });
  document.querySelectorAll('.bottom-nav-item[data-view]').forEach((btn) => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });

  // Project list clicks (shared for sidebar, global scope card & mobile project sheet)
  const handleProjectListClick = (e) => {
    const toggleGroupBtn = e.target.closest('[data-toggle-project-group]');
    if (toggleGroupBtn) {
      e.stopPropagation();
      const slug = toggleGroupBtn.dataset.toggleProjectGroup;
      if (slug) {
        if (state.collapsedProjectGroups.has(slug)) {
          state.collapsedProjectGroups.delete(slug);
        } else {
          state.collapsedProjectGroups.add(slug);
        }
        writeCollapsedProjectGroups(state.collapsedProjectGroups);
        renderSidebar();
      }
      return;
    }
    const olderBtn = e.target.closest('[data-toggle-older-chats]');
    if (olderBtn) {
      e.stopPropagation();
      const slug = olderBtn.dataset.toggleOlderChats;
      if (slug) {
        if (state.expandedOlderProjects.has(slug)) {
          state.expandedOlderProjects.delete(slug);
        } else {
          state.expandedOlderProjects.add(slug);
        }
        renderSidebar();
      }
      return;
    }
    const tasksBtn = e.target.closest('[data-project-tasks]');
    if (tasksBtn) {
      e.stopPropagation();
      const slug = tasksBtn.dataset.projectTasks;
      if (slug) {
        state.project = slug;
        switchView('board');
      }
      return;
    }
    const newItemBtn = e.target.closest('[data-project-new-item]');
    if (newItemBtn) {
      e.stopPropagation();
      const slug = newItemBtn.dataset.projectNewItem;
      if (slug) state.project = slug;
      closeMobileSidebar();
      closeModal('projectSheetModal');
      openCreateItemModal();
      return;
    }
    const threadBtn = e.target.closest('[data-open-chat-thread]');
    if (threadBtn) {
      e.stopPropagation();
      const threadId = threadBtn.dataset.openChatThread;
      const threadProject = threadBtn.dataset.projectSlug || '';
      if (!threadId) return;
      closeMobileSidebar();
      closeModal('projectSheetModal');
      const splitDecision = resolveSidebarClickForSplit({
        clickedId: threadId,
        pane1Id: state.activeItemId,
        pane2Id: state.splitChat.itemId,
        splitOpen: state.splitChat.open,
      });
      if (splitDecision.action === 'focus-pane2') {
        pane2Controller?.focus();
        return;
      }
      if (splitDecision.action === 'focus-pane1') {
        $('chatInput')?.focus();
        return;
      }
      jumpToThreadInChats(threadId, { projectSlug: threadProject });
      return;
    }
    const agentBtn = e.target.closest('[data-open-project-agent]');
    if (agentBtn) {
      e.stopPropagation();
      $('sidebar').classList.remove('open');
      $('sidebarBackdrop').classList.add('hidden');
      closeModal('projectSheetModal');
      const agentSlug = agentBtn.dataset.openProjectAgent;
      const expectedAgentId =
        getAgentForProject(agentSlug)?.id || canonicalAgentIdForProject(agentSlug);
      const splitDecision = resolveSidebarClickForSplit({
        clickedId: expectedAgentId,
        pane1Id: state.activeItemId,
        pane2Id: state.splitChat.itemId,
        splitOpen: state.splitChat.open,
      });
      if (splitDecision.action === 'focus-pane2') {
        pane2Controller?.focus();
        return;
      }
      if (splitDecision.action === 'focus-pane1') {
        $('chatInput')?.focus();
        return;
      }
      openProjectAgent(agentSlug);
      return;
    }
    const editBtn = e.target.closest('[data-edit-project]');
    if (editBtn) {
      e.stopPropagation();
      closeModal('projectSheetModal');
      openProjectModal(editBtn.dataset.editProject);
      return;
    }
    const item = e.target.closest('[data-project]');
    if (item) {
      state.project = item.dataset.project;
      if (!isScopedView(state.view)) {
        state.view = 'inbox';
      }
      if (state.view === 'qa') {
        qaWorkbenchController.resetProjectSelection();
      }
      $('sidebar').classList.remove('open');
      $('sidebarBackdrop').classList.add('hidden');
      closeModal('projectSheetModal');
      renderMain();
      if (state.view === 'qa') {
        qaWorkbenchController.refreshView().catch(() => {});
      } else if (state.view === 'knowledge') {
        knowledgeWorkbenchController.render();
      }
      scrollActiveMobileProjectChipIntoView();
    }
  };
  const handleProjectListKeydown = (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.target.closest('button')) return;
    const item = e.target.closest('[data-project]');
    if (!item) return;
    e.preventDefault();
    item.click();
  };
  $('sidebarGlobalScope')?.addEventListener('click', handleProjectListClick);
  $('sidebarGlobalScope')?.addEventListener('keydown', handleProjectListKeydown);
  $('projectList').addEventListener('click', handleProjectListClick);
  $('projectList').addEventListener('keydown', handleProjectListKeydown);
  $('mobileProjectList').addEventListener('click', handleProjectListClick);
  $('mobileProjectList').addEventListener('keydown', handleProjectListKeydown);
  $('mobileProjectStrip')?.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-project]');
    if (!chip) return;
    const nextProject = chip.dataset.project;
    if (!nextProject) return;
    state.project = nextProject;
    if (!isScopedView(state.view)) {
      state.view = 'inbox';
    }
    closeModal('projectSheetModal');
    if (state.view === 'qa') {
      qaWorkbenchController.resetProjectSelection();
    }
    renderMain();
    if (state.view === 'qa') {
      qaWorkbenchController.refreshView().catch(() => {});
    } else if (state.view === 'knowledge') {
      knowledgeWorkbenchController.render();
    }
    scrollActiveMobileProjectChipIntoView();
  });

  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    const mobileMql = window.matchMedia('(max-width: 768px)');
    const onMobileBreakpointChange = () => {
      if (state.view === 'inbox') {
        renderInboxView();
      }
    };
    if (typeof mobileMql.addEventListener === 'function') {
      mobileMql.addEventListener('change', onMobileBreakpointChange);
    } else if (typeof mobileMql.addListener === 'function') {
      mobileMql.addListener(onMobileBreakpointChange);
    }

    const compactMql = window.matchMedia('(max-width: 960px)');
    const onCompactBreakpointChange = () => {
      if (isCompactWorkbenchViewport()) {
        const hadOpenApproval = Boolean(state.approvalModal.open);
        const hadActiveItem = Boolean(state.activeItemId);
        closeSplitChat({ restoreSidebar: false });
        undockCanvasSheet({
          ...getCanvasSheetRefs(),
          inspectorOpen: false,
        });
        state.canvasSheet = closeCanvasSheetState(state.canvasSheet);
        undockItemDrawer({ closeIfDocked: !hadActiveItem });
        if (hadActiveItem && state.activeItemId) {
          $('drawerBackdrop')?.classList.remove('hidden');
          $('itemDrawer')?.classList.remove('hidden');
          $('itemDrawer')?.setAttribute('aria-hidden', 'false');
        }
        if (hadOpenApproval) {
          closeApprovalDetailModal();
        }
      } else if (state.view === 'inbox') {
        renderMain();
        if (state.approvalModal.open) {
          renderApprovalDetailModal({ queueNavOnly: false });
        } else {
          syncCanvasSheetUi();
        }
        syncSplitCanvasCoordination();
        return;
      }
      if (state.view === 'inbox') {
        renderMain();
      }
      syncSplitCanvasCoordination();
    };
    if (typeof compactMql.addEventListener === 'function') {
      compactMql.addEventListener('change', onCompactBreakpointChange);
    } else if (typeof compactMql.addListener === 'function') {
      compactMql.addListener(onCompactBreakpointChange);
    }

    const wideSplitMql = window.matchMedia('(max-width: 1499px)');
    const onWideSplitBreakpointChange = () => {
      syncSplitCanvasCoordination();
    };
    if (typeof wideSplitMql.addEventListener === 'function') {
      wideSplitMql.addEventListener('change', onWideSplitBreakpointChange);
    } else if (typeof wideSplitMql.addListener === 'function') {
      wideSplitMql.addListener(onWideSplitBreakpointChange);
    }
  }

  // Mobile project/workspace bottom sheet & filter toggle
  $('btnMobileProjectSheet').addEventListener('click', () => openModal('projectSheetModal'));
  $('btnMobileMore').addEventListener('click', () => openModal('projectSheetModal'));
  $('projectSheetModal').addEventListener('click', (e) => {
    if (e.target === $('projectSheetModal')) closeModal('projectSheetModal');
  });
  $('btnSheetQaView')?.addEventListener('click', () => switchView('qa'));
  $('btnSheetKnowledgeView')?.addEventListener('click', () => switchView('knowledge'));
  $('btnSheetUsageView')?.addEventListener('click', () => switchView('usage'));
  $('btnSheetListView').addEventListener('click', () => switchView('list'));
  $('mobileRunnerStatusPill')?.addEventListener('click', () => switchView('runners'));
  if ($('mobileRunnerStatusPill')) $('mobileRunnerStatusPill').style.cursor = 'pointer';

  $('btnSheetRefresh').addEventListener('click', () => {
    closeModal('projectSheetModal');
    refreshData()
      .then(() => showToast('Refreshed'))
      .catch((err) => showToast(err.message || 'Refresh failed', 'error'));
  });
  const securitySettings = createSecuritySettingsController({
    api,
    showToast,
    openModal,
    closeModal,
    onTerminalGraceChanged: (res) => terminalController?.syncGraceState?.(res),
  });
  securitySettings.bindEvents();

  modelSettingsController = createModelSettingsController({
    api,
    getState: () => state,
    onSettingsUpdated: ({ modelSettings, harnesses }) => {
      if (modelSettings) state.modelSettings = modelSettings;
      if (harnesses) state.harnesses = harnesses;
      if (state.activeItemId) {
        syncChatHarnessPicker({ resetSelection: false });
      }
    },
    openModal,
    closeModal,
    showToast,
  });
  modelSettingsController.bind();

  runnerPairingController = createRunnerPairingController({
    api,
    showToast,
    openModal,
    formatRelative,
  });
  runnerPairingController.bindEvents();

  $('btnOpenPairFromAgentModal')?.addEventListener('click', () => {
    if (!isFeatureEnabled('pairing')) return;
    closeModal('agentModal');
    runnerPairingController?.open();
  });

  terminalController = createTerminalController({
    api,
    getState: () => state,
    showToast,
    openModal,
    closeModal,
    onOpenSecuritySettings: () => securitySettings.open(),
  });
  terminalController.bindEvents();

  $('btnOpenTerminal')?.addEventListener('click', () => {
    if (!isFeatureEnabled('terminal')) return;
    closeMobileSidebar();
    terminalController.open({ project: state.project !== 'all' ? state.project : '' });
  });
  $('btnSheetTerminal')?.addEventListener('click', () => {
    if (!isFeatureEnabled('terminal')) return;
    closeModal('projectSheetModal');
    terminalController.open({ project: state.project !== 'all' ? state.project : '' });
  });

  $('btnSheetAgentPrompt').addEventListener('click', () => {
    openAgentSkillModal();
  });
  $('btnSheetModelSettings')?.addEventListener('click', () => {
    closeModal('projectSheetModal');
    modelSettingsController?.open();
  });
  $('btnModelSettings')?.addEventListener('click', () => {
    closeMobileSidebar();
    modelSettingsController?.open();
  });
  $('btnOpenModelPolicy')?.addEventListener('click', () => {
    setChatHarnessPopoverOpen(false);
    modelSettingsController?.open({ harness: state.chatHarness || '' });
  });
  $('btnSheetSecuritySettings')?.addEventListener('click', () => {
    closeModal('projectSheetModal');
    securitySettings.open();
  });
  $('btnSecuritySettings')?.addEventListener('click', () => {
    closeMobileSidebar();
    securitySettings.open();
  });
  $('btnSheetLogout').addEventListener('click', () => {
    performLogout();
  });
  $('btnSheetNewProject').addEventListener('click', () => {
    closeModal('projectSheetModal');
    openProjectModal(null);
  });

  $('btnMobileFilters').addEventListener('click', (e) => {
    e.stopPropagation();
    topbarMoreMenuController?.close();
    state.mobileFiltersOpen = !state.mobileFiltersOpen;
    renderTopbar();
    if (state.mobileFiltersOpen) $('searchInput')?.focus();
  });
  $('btnClearFilters')?.addEventListener('click', () => {
    state.q = '';
    state.type = 'all';
    state.priority = 'all';
    if ($('searchInput')) $('searchInput').value = '';
    if ($('filterType')) $('filterType').value = 'all';
    if ($('filterPriority')) $('filterPriority').value = 'all';
    renderMain();
  });
  document.addEventListener('click', (e) => {
    if (!state.mobileFiltersOpen) return;
    if (e.target.closest('#topbarFilterAnchor')) return;
    state.mobileFiltersOpen = false;
    renderTopbar();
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
    sidebarMenuController?.close();
    $('sidebar').classList.toggle('open');
    $('sidebarBackdrop').classList.toggle('hidden');
  });
  $('sidebarBackdrop').addEventListener('click', () => {
    closeMobileSidebar();
  });

  // Collapsible Drawer Inspector Toggle (desktop side-panel / mobile pane switch)
  $('btnToggleInspector')?.addEventListener('click', toggleDrawerInspector);
  $('inspectorTraceModeBar')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-chat-trace-mode]');
    if (!btn) return;
    setChatTraceMode(btn.dataset.chatTraceMode);
  });

  // Theme toggle & inline swatch radiogroup (sidebar disclosure popover + mobile bottom sheet)
  $('btnTheme')?.addEventListener('click', () => toggleTheme());
  $('btnSheetTheme')?.addEventListener('click', () => toggleTheme());
  for (const slotId of ['sidebarThemeSlot', 'mobileThemeSlot']) {
    const slot = $(slotId);
    if (!slot) continue;
    slot.addEventListener('click', (e) => {
      const swatchBtn = e.target?.closest?.('[data-theme-id]');
      if (!swatchBtn) return;
      applyTheme(swatchBtn.dataset.themeId);
    });
    slot.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const swatchBtn = e.target?.closest?.('[data-theme-id]');
      if (!swatchBtn) return;
      const buttons = Array.from(slot.querySelectorAll('[data-theme-id]'));
      const currentIdx = buttons.indexOf(swatchBtn);
      if (currentIdx < 0 || buttons.length === 0) return;
      e.preventDefault();
      const delta = e.key === 'ArrowRight' ? 1 : -1;
      const nextBtn = buttons[(currentIdx + delta + buttons.length) % buttons.length];
      if (!nextBtn) return;
      applyTheme(nextBtn.dataset.themeId);
      nextBtn.focus();
    });
  }

  // Buttons
  $('btnNewItem').addEventListener('click', openCreateItemModal);
  $('btnNewProject').addEventListener('click', () => openProjectModal(null));
  $('btnRefresh').addEventListener('click', () =>
    refreshData()
      .then(() => showToast('Refreshed'))
      .catch((err) => showToast(err.message || 'Refresh failed', 'error'))
  );
  $('btnAgentPrompt').addEventListener('click', () => {
    openAgentSkillModal();
  });
  $('btnCopyPrompt').addEventListener('click', async () => {
    await navigator.clipboard.writeText($('agentPromptText').textContent);
    showToast('Copied agent skill instructions', 'success');
  });
  $('btnLogout').addEventListener('click', () => {
    performLogout();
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
      await openItemFromView(item.id, { fromView: state.view, initialPane: 'chat' });
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  // Project Form
  $('projectName')?.addEventListener('input', updateProjectModalProvisionPreview);
  $('projectRepo')?.addEventListener('input', updateProjectModalProvisionPreview);
  $('projectProvisionEnabled')?.addEventListener('change', updateProjectModalProvisionPreview);
  $('projectWorktreeEnabled')?.addEventListener('change', () => {
    const enabledEl = $('projectWorktreeEnabled');
    const maxSel = $('projectWorktreeMaxParallel');
    if (enabledEl?.checked && maxSel && Number(maxSel.value) < 2) {
      maxSel.value = '2';
    }
    updateProjectWorktreeControls();
  });
  $('projectWorktreeMaxParallel')?.addEventListener('change', updateProjectWorktreeControls);

  $('projectForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const editSlug = $('projectEditSlug').value;
    const repoVal = $('projectRepo').value.trim();
    const defaultBranch = ($('projectDefaultBranch')?.value || 'main').trim() || 'main';
    const payload = {
      name: $('projectName').value,
      description: $('projectDesc').value,
      repo: repoVal,
      default_branch: defaultBranch,
      color: $('projectColor').value,
      default_harness: $('projectDefaultHarness')?.value ?? '',
      default_model: $('projectDefaultModel')?.value ?? '',
      ...(editSlug &&
      $('projectPreferredRunner') &&
      !$('projectPreferredRunnerField')?.classList.contains('hidden')
        ? { preferred_runner_id: $('projectPreferredRunner').value || '' }
        : {}),
    };
    if (isFeatureEnabled('provisioning') && !editSlug && $('projectProvisionEnabled')?.checked) {
      payload.provision = {
        githubVisibility: repoVal ? 'none' : $('projectGithubVisibility')?.value || 'none',
        targetRunnerId: $('projectTargetRunner')?.value || '',
        repoUrl: repoVal,
        defaultBranch,
      };
    }
    let projectUpdated = false;
    try {
      if (editSlug) {
        await api.updateProject(editSlug, payload);
        projectUpdated = true;
        const wtBox = $('projectWorktreeBox');
        if (editSlug !== 'general' && wtBox && !wtBox.classList.contains('hidden')) {
          const wtEnabled = Boolean($('projectWorktreeEnabled')?.checked);
          const wtMaxParallel = Math.max(
            1,
            Math.min(4, Number($('projectWorktreeMaxParallel')?.value) || 1)
          );
          const prevEnabled = wtBox.dataset.initialEnabled === '1';
          const prevMax = Number(wtBox.dataset.initialMaxParallel) || 1;
          if (wtEnabled !== prevEnabled || wtMaxParallel !== prevMax) {
            const wtRes = await api.updateWorktreeSettings({
              project: editSlug,
              enabled: wtEnabled,
              maxParallel: wtMaxParallel,
            });
            if (wtRes?.worktreeSettings) {
              state.worktreeSettings = wtRes.worktreeSettings;
            }
          }
        }
        showToast('Project updated', 'success');
      } else {
        const res = await api.createProject(payload);
        showToast(
          res.provision ? 'Project created — provisioning on VPS runner…' : 'Project created',
          'success'
        );
      }
      closeModal('projectModal');
      await refreshData();
    } catch (err) {
      if (projectUpdated) {
        await refreshData().catch(() => {});
      }
      showToast(err.message, 'error');
    }
  });

  $('btnProvisionExistingProject')?.addEventListener('click', async () => {
    const slug = $('projectEditSlug').value;
    if (!slug) return;
    const btn = $('btnProvisionExistingProject');
    const repoVal = $('projectRepo').value.trim();
    const defaultBranch = ($('projectDefaultBranch')?.value || 'main').trim() || 'main';
    btn.disabled = true;
    try {
      await api.provisionProject(slug, {
        repoUrl: repoVal,
        defaultBranch,
        githubVisibility: repoVal ? 'none' : $('projectExistingGithubVisibility')?.value || 'none',
      });
      showToast(`Queued VPS provisioning for ${slug}`, 'success');
      closeModal('projectModal');
      await refreshData();
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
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
  $('btnToggleSplitChat')?.addEventListener('click', () => {
    if (state.splitChat.open) {
      closeSplitChat({ restoreSidebar: true });
    } else {
      openSplitChat();
    }
  });
  $('btnCloseDrawer').addEventListener('click', closeItemDrawer);
  $('btnDrawerBack').addEventListener('click', closeItemDrawer);
  $('drawerBackdrop').addEventListener('click', closeItemDrawer);

  $('btnTogglePreview').addEventListener('click', () => {
    state.previewMode = !state.previewMode;
    $('drawerBodyPreview').innerHTML = renderMarkdown($('drawerBody').value);
    $('drawerBody').classList.toggle('hidden', state.previewMode);
    $('drawerBodyPreview').classList.toggle('hidden', !state.previewMode);
    $('btnTogglePreview').textContent = state.previewMode ? 'Edit' : 'Preview';
    if (state.previewMode) {
      hydrateVisualPreviews($('drawerBodyPreview')).catch(() => {});
    }
  });

  $('btnCopyChatId').addEventListener('click', async () => {
    const id = $('drawerChatId').value.trim();
    if (!id) return;
    const h = state.activeItem?.chat_harness || state.chatHarness || 'agy';
    const cmd = buildResumeCommand(h, id);
    await navigator.clipboard.writeText(cmd);
    showToast(`Copied ${cmd.split(' ')[0]} resume command`, 'success');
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
      const hdrTitle = $('drawerHeaderTitle');
      if (hdrTitle) {
        hdrTitle.textContent = $('drawerTitle').value;
        hdrTitle.title = $('drawerTitle').value;
      }
      if (state.activeItem) {
        state.activeItem = {
          ...state.activeItem,
          title: $('drawerTitle').value,
          status: $('drawerStatus').value,
          priority: $('drawerPriority').value,
          code_branch: $('drawerCodeBranch').value,
          code_pr: $('drawerCodePr').value,
        };
        renderDrawerHeaderSummary(state.activeItem);
      }
      await refreshData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  const handleDeleteActiveItem = async () => {
    if (!state.activeItemId || !confirm(`Delete ${state.activeItemId} and its chat history?`)) return;
    const deletedId = state.activeItemId;
    const wasDocked = isChatDrawerDocked();
    try {
      await api.deleteItem(deletedId);
      closeItemDrawer();
      if (wasDocked) {
        syncDockedChatStageVisibility();
      }
      showToast('Item deleted', 'info');
      await refreshData();
    } catch (err) {
      showToast(err.message, 'error');
    }
  };
  $('btnDeleteItem').addEventListener('click', handleDeleteActiveItem);
  $('btnDeleteItemMobile').addEventListener('click', handleDeleteActiveItem);

  $('projectDefaultHarness')?.addEventListener('change', (e) => {
    const chosen = e.target.value || state.harnessSettings?.defaultHarness || 'agy';
    populateModelSelect($('projectDefaultModel'), state.harnesses, chosen, {
      selected: '',
      defaultLabel: 'Harness default',
    });
  });

  $('chatTargetRunnerSelect')?.addEventListener('change', (e) => {
    state.chatTargetRunnerId = e.target.value || '';
    syncChatRunnerRouting({ resetSelection: false });
  });

  $('chatPipelineProfileSelect')?.addEventListener('change', (e) => {
    state.chatPipelineProfile = normalizePipelineProfile(
      e.target.value,
      DEFAULT_PIPELINE_PROFILE
    );
  });

  $('chatHarnessSelect')?.addEventListener('change', (e) => {
    state.chatHarness = e.target.value || 'agy';
    state.chatModel = '';
    const supported = getSupportedEffortsForHarness(state.harnesses, state.chatHarness);
    if (state.chatEffort && !supported.includes(state.chatEffort)) {
      state.chatEffort = '';
    }
    const fastModel = getFastModelForHarness(state.harnesses, state.chatHarness);
    state.agentFastModel = Boolean(fastModel && state.chatModel === fastModel);
    const autoInfo = getChatAutoModelInfo();
    const autoLabel = autoInfo.model
      ? `Auto (${formatShortModelName(autoInfo.model)})`
      : 'Auto';
    populateModelSelect($('chatModelSelect'), state.harnesses, state.chatHarness, {
      selected: state.chatModel,
      defaultLabel: autoLabel,
    });
    syncChatEffortPills();
    syncChatHarnessSwitchHint();
    renderComposerQuotaBanner();
    persistActiveChatPreferences();
  });

  $('chatModelSelect')?.addEventListener('change', (e) => {
    state.chatModel = e.target.value || '';
    const fastModel = getFastModelForHarness(state.harnesses, state.chatHarness);
    state.agentFastModel = Boolean(fastModel && state.chatModel === fastModel);
    syncChatHarnessPill();
    persistActiveChatPreferences();
  });

  $('chatEffortPills')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-chat-effort]');
    if (!btn) return;
    state.chatEffort = btn.dataset.chatEffort || '';
    syncChatEffortPills();
    syncChatHarnessPill();
    persistActiveChatPreferences();
  });

  $('btnResetChatPrefs')?.addEventListener('click', async () => {
    state.chatModel = '';
    state.chatEffort = '';
    state.agentFastModel = false;
    await persistActiveChatPreferences({ reset: true });
    syncChatHarnessPicker({ resetSelection: true });
    showToast('Reset chat model & effort to Policy Auto', 'info');
  });

  $('btnAgentFastModel')?.addEventListener('click', () => {
    const fastModel = getFastModelForHarness(state.harnesses, state.chatHarness) || 'gemini-helium';
    state.agentFastModel = !state.agentFastModel;
    state.chatModel = state.agentFastModel ? fastModel : '';
    const autoInfo = getChatAutoModelInfo();
    const autoLabel = autoInfo.model
      ? `Auto (${formatShortModelName(autoInfo.model)})`
      : 'Auto';
    populateModelSelect($('chatModelSelect'), state.harnesses, state.chatHarness, {
      selected: state.chatModel,
      defaultLabel: autoLabel,
    });
    syncChatHarnessPill();
    persistActiveChatPreferences();
    showToast(
      state.agentFastModel
        ? `Fast model (${fastModel}) enabled for ${state.chatHarness}`
        : `Using default model for ${state.chatHarness}`,
      'info'
    );
  });
  $('btnAgentResetChat')?.addEventListener('click', handleResetActiveChat);

  // Unified Composer Popovers (Mode + Harness/Model)
  $('btnChatModePill')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const isHidden = $('chatModePopover')?.classList.contains('hidden');
    setChatModePopoverOpen(Boolean(isHidden));
  });
  $('chatModePopover')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-chat-action]');
    if (!btn) return;
    setChatAction(btn.dataset.chatAction);
    $('chatInput')?.focus();
  });
  $('btnChatHarnessPill')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const isHidden = $('chatHarnessPopover')?.classList.contains('hidden');
    setChatHarnessPopoverOpen(Boolean(isHidden));
  });
  document.addEventListener('click', (e) => {
    if ($('chatModePopover') && !$('chatModePopover').classList.contains('hidden')) {
      if (!e.target.closest('#chatModePopover') && !e.target.closest('#btnChatModePill')) {
        setChatModePopoverOpen(false);
      }
    }
    if ($('chatHarnessPopover') && !$('chatHarnessPopover').classList.contains('hidden')) {
      if (!e.target.closest('#chatHarnessPopover') && !e.target.closest('#btnChatHarnessPill')) {
        setChatHarnessPopoverOpen(false);
      }
    }
  });

  // Chat timeline scroll tracking + Jump to latest
  chatScrollController.bind($('chatTimeline'), $('btnChatScrollBottom'));
  $('btnChatScrollBottom').addEventListener('click', () => {
    chatScrollController.jumpToBottom($('chatTimeline'));
  });

  // Capture-phase hook on #chatTimeline to open visual previews & code/diff blocks in Canvas Artifact tab on desktop
  $('chatTimeline')?.addEventListener(
    'click',
    (e) => {
      if (!isCanvasSheetEligibleNow()) return;
      const expandBtn = e.target.closest('[data-vp-action="expand"]');
      if (expandBtn) {
        const block = expandBtn.closest('.md-visual-block');
        if (block && !block.closest('#chatStreamingBubble')) {
          const artifact = extractCanvasArtifactFromBlock(block);
          if (artifact) {
            e.preventDefault();
            e.stopPropagation();
            openCanvasArtifact(artifact);
            return;
          }
        }
      }
      const codeHeader = e.target.closest('.md-code-block:not(.md-visual-block) .md-code-header');
      if (codeHeader && !e.target.closest('.md-code-copy-btn')) {
        const block = codeHeader.closest('.md-code-block');
        if (block && !block.closest('#chatStreamingBubble')) {
          const artifact = extractCanvasArtifactFromBlock(block);
          if (artifact) {
            e.preventDefault();
            e.stopPropagation();
            openCanvasArtifact(artifact);
          }
        }
      }
    },
    true
  );

  // Canvas Side-Sheet tab switching & close (FEAT-066)
  $('chatCanvasSheet')?.addEventListener('click', (e) => {
    if (e.target.closest('[data-close-canvas-sheet]')) {
      closeCanvasSheet({ closeApproval: true });
      return;
    }
    const reviewQueueBtn = e.target.closest('[data-canvas-open-review-queue]');
    if (reviewQueueBtn) {
      openApprovalDetailModal({ queueMode: true });
      return;
    }
    const tabBtn = e.target.closest('[data-canvas-tab]');
    if (!tabBtn) return;
    const nextTab = tabBtn.dataset.canvasTab;
    if (!nextTab) return;
    if (nextTab === 'review' && !state.approvalModal.open && getActiveChatPendingProposals().length > 0) {
      openApprovalDetailModal({ queueMode: true });
      return;
    }
    state.canvasSheet = setCanvasSheetTabState(state.canvasSheet, nextTab);
    if (nextTab === 'artifact') {
      renderCanvasArtifactSlot();
    }
    syncCanvasSheetUi();
  });

  // Delegated listeners for compact in-chat approval cards, pending strip & detail modal (bound once)
  $('chatPane')?.addEventListener('click', (e) => {
    const reviewAllBtn = e.target.closest('[data-review-all-approvals]');
    if (reviewAllBtn) {
      openApprovalDetailModal({ queueMode: true });
      return;
    }
    const jumpBtn = e.target.closest('[data-jump-approval]');
    if (jumpBtn) {
      jumpToApprovalCard(jumpBtn.dataset.jumpApproval);
      return;
    }
    const detailBtn = e.target.closest('[data-open-approval-detail]');
    if (detailBtn) {
      openApprovalDetailModal({
        proposalId: detailBtn.dataset.openApprovalDetail || '',
        messageId: detailBtn.dataset.approvalMsgId || '',
        queueMode: false,
      });
      return;
    }
    if (shouldInspectApprovalCardTarget(e.target)) {
      const card = e.target.closest('.chat-approval-card');
      const propId = card?.dataset?.proposalId || '';
      const msgId = card?.dataset?.approvalMsgId || '';
      if (propId || msgId) {
        openApprovalDetailModal({
          proposalId: propId,
          messageId: msgId,
          queueMode: false,
        });
      }
    }
  });

  // Backdrop-only close stays on #approvalDetailModal; card delegation lives on #approvalDetailCard
  // so moving #approvalDetailCard intact into #chatCanvasReviewSlot preserves all handlers.
  $('approvalDetailModal')?.addEventListener('click', (e) => {
    if (e.target === $('approvalDetailModal')) {
      closeApprovalDetailModal();
    }
  });

  $('approvalDetailCard')?.addEventListener('click', (e) => {
    if (e.target.closest('[data-close-approval-detail]')) {
      closeApprovalDetailModal();
      return;
    }
    const stepBtn = e.target.closest('[data-approval-queue-step]');
    if (stepBtn && !stepBtn.disabled) {
      const delta = Number(stepBtn.dataset.approvalQueueStep || 0);
      const next = stepApprovalQueue(state.approvalModal, delta);
      if (next !== state.approvalModal) {
        state.approvalModal = next;
        renderApprovalDetailModal({ queueNavOnly: false });
      }
      return;
    }

    // Clarify card interactive handlers (delegated on #approvalDetailCard so Canvas docking preserves bindings)
    const expandOptBtn = e.target.closest('[data-clarify-expand-option]');
    if (expandOptBtn) {
      e.preventDefault();
      e.stopPropagation();
      const prop = findClarifyProposalById(expandOptBtn.dataset.clarifyProposalId);
      if (!prop) return;
      const artifact = buildClarifyCanvasArtifact(
        prop,
        expandOptBtn.dataset.clarifyQuestionId,
        expandOptBtn.dataset.clarifyOptionId,
        { theme: document.documentElement?.dataset?.themeMode || 'dark' }
      );
      if (!artifact) return;
      if (isCanvasSheetEligibleNow()) {
        openCanvasArtifact(artifact);
      } else {
        openClarifyExpandedOverlay(artifact);
      }
      return;
    }

    const groupToggleBtn = e.target.closest('[data-clarify-group-toggle]');
    if (groupToggleBtn) {
      const prop = findClarifyProposalById(groupToggleBtn.dataset.clarifyProposalId);
      if (!prop) return;
      toggleClarifyGroup(prop, groupToggleBtn.dataset.clarifyGroupToggle);
      syncClarifyCardDom(prop);
      return;
    }

    const selectOptEl =
      e.target.closest('[data-clarify-select-option]') ||
      e.target.closest('[data-clarify-option-card]');
    if (selectOptEl && !e.target.closest('input, textarea, a, [data-clarify-expand-option]')) {
      const propId = selectOptEl.dataset.clarifyProposalId || '';
      const qId = selectOptEl.dataset.clarifyQuestionId || '';
      const optId = selectOptEl.dataset.clarifyOptionId || '';
      const prop = findClarifyProposalById(propId);
      if (prop && qId && optId) {
        applyClarifyOptionSelect(prop, qId, optId);
        syncClarifyCardDom(prop);
        if (optId === CLARIFY_OTHER_OPTION_ID) {
          const otherInput = $('approvalDetailBody')?.querySelector(
            `[data-clarify-other-input][data-clarify-question-id="${CSS.escape(qId)}"]`
          );
          if (otherInput && !otherInput.classList.contains('hidden')) {
            otherInput.focus();
          }
        }
      }
      return;
    }

    const acceptRecBtn = e.target.closest('[data-clarify-accept-recommended]');
    if (acceptRecBtn && !acceptRecBtn.disabled) {
      const prop = findClarifyProposalById(acceptRecBtn.dataset.clarifyAcceptRecommended);
      if (prop) {
        applyAcceptAllRecommended(prop);
        syncClarifyCardDom(prop);
        showToast('Recommended defaults selected', 'info');
      }
      return;
    }

    const proceedPlanBtn = e.target.closest('[data-clarify-proceed-plan]');
    if (proceedPlanBtn && !proceedPlanBtn.disabled) {
      const prop = findClarifyProposalById(proceedPlanBtn.dataset.clarifyProceedPlan);
      if (prop) {
        submitClarifyProposalAction(prop, proceedPlanBtn, { stopClarifying: true });
      }
      return;
    }

    const submitClarifyBtn = e.target.closest('[data-clarify-submit]');
    if (submitClarifyBtn && !submitClarifyBtn.disabled) {
      const prop = findClarifyProposalById(submitClarifyBtn.dataset.clarifySubmit);
      if (prop) {
        submitClarifyProposalAction(prop, submitClarifyBtn, { stopClarifying: false });
      }
      return;
    }

    const openItemBtn = e.target.closest('#approvalDetailBody [data-open-item]');
    if (openItemBtn) {
      openItemDrawer(openItemBtn.dataset.openItem, 'chat');
      return;
    }
    const openKnNoteBtn = e.target.closest('[data-open-knowledge-note]');
    if (openKnNoteBtn) {
      const notePath = openKnNoteBtn.dataset.openKnowledgeNote;
      if (notePath) {
        closeApprovalDetailModal();
        knowledgeWorkbenchController.openNote(notePath, { switchView: true }).catch(() => {});
      }
    }
  });

  $('approvalDetailCard')?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const cardEl = e.target.closest('[data-clarify-option-card]');
    if (!cardEl || e.target !== cardEl) return;
    e.preventDefault();
    const prop = findClarifyProposalById(cardEl.dataset.clarifyProposalId);
    if (!prop) return;
    applyClarifyOptionSelect(prop, cardEl.dataset.clarifyQuestionId, cardEl.dataset.clarifyOptionId);
    syncClarifyCardDom(prop);
  });

  $('approvalDetailCard')?.addEventListener('input', (e) => {
    const otherInput = e.target.closest('[data-clarify-other-input]');
    if (otherInput) {
      const prop = findClarifyProposalById(otherInput.dataset.clarifyProposalId);
      if (prop) {
        applyClarifyTextAnswer(prop, otherInput.dataset.clarifyQuestionId, {
          customText: otherInput.value,
        });
        syncClarifyCardDom(prop);
      }
      return;
    }
    const textInput = e.target.closest('[data-clarify-text-input]');
    if (textInput) {
      const prop = findClarifyProposalById(textInput.dataset.clarifyProposalId);
      if (prop) {
        applyClarifyTextAnswer(prop, textInput.dataset.clarifyQuestionId, {
          text: textInput.value,
        });
        syncClarifyCardDom(prop);
      }
      return;
    }
    const noteInput = e.target.closest('[data-clarify-note-input]');
    if (noteInput) {
      const prop = findClarifyProposalById(noteInput.dataset.clarifyNoteInput);
      if (prop) {
        applyClarifyNote(prop, noteInput.value);
      }
    }
  });

  if ($('approvalDetailBody')) {
    bindMarkdownEvents($('approvalDetailBody'), {
      onOpenItem: (targetItemId) => openItemDrawer(targetItemId, 'chat'),
      onJumpToDiffFile: jumpFromFlowDiffToChangeMap,
      onCopy: (ok, info) =>
        showToast(
          ok
            ? info?.kind === 'file'
              ? 'File path copied'
              : 'Code copied'
            : 'Unable to copy',
          ok ? 'info' : 'error'
        ),
    });
  }

  const sendChatMessage = async () => {
    if (!state.activeItemId) return;
    const isAgent = isAgentChannel(state.activeItem);
    const text = $('chatInput').value.trim();
    if (!text && (state.chatAction === 'message' || isAgent)) {
      showToast(
        isAgent
          ? 'Type a message or click a Quick Action chip'
          : 'Type a message or pick Run Pipeline / Plan First / Quick Work',
        'error'
      );
      return;
    }
    const btn = $('btnSendChat');
    btn.disabled = true;
    closeComposerPopovers();
    try {
      const selectedHarness = $('chatHarnessSelect')?.value || state.chatHarness || 'agy';
      const selectedModel =
        $('chatModelSelect')?.value ?? (state.agentFastModel ? getFastModelForHarness(state.harnesses, selectedHarness) : state.chatModel || '');
      const selectedEffort = state.chatEffort || '';
      const selectedTargetRunner = $('chatTargetRunnerSelect')?.value || state.chatTargetRunnerId || '';
      const selectedPipelineProfile = !isAgent
        ? normalizePipelineProfile(
            $('chatPipelineProfileSelect')?.value || state.chatPipelineProfile,
            DEFAULT_PIPELINE_PROFILE
          )
        : '';
      if (!isAgent) {
        state.chatPipelineProfile = selectedPipelineProfile;
      }
      const drawerChatVal = $('drawerChatId')?.value?.trim() || '';
      const chatIdOverride =
        drawerChatVal !== (state.activeItem?.chat_id || '') ? drawerChatVal : undefined;
      const shouldPersistPrefs = Boolean(
        selectedModel || selectedEffort || state.activeItem?.chat_model || state.activeItem?.chat_effort
      );
      const normalizedAgentAction = normalizeChatAction(state.chatAction, true, {
        allowHandsOn: isFeatureEnabled('handsOnAgents'),
      });
      const payload = isAgent
        ? {
            action: normalizedAgentAction,
            content: text,
            sandbox: normalizedAgentAction !== 'work',
            harness: selectedHarness,
            model: selectedModel,
            effort: selectedEffort,
            ...(shouldPersistPrefs ? { persistPreferences: true } : {}),
            ...(selectedTargetRunner ? { targetRunnerId: selectedTargetRunner } : {}),
          }
        : {
            action: state.chatAction,
            content: text,
            harness: selectedHarness,
            model: selectedModel,
            effort: selectedEffort,
            pipelineProfile: selectedPipelineProfile,
            ...(shouldPersistPrefs ? { persistPreferences: true } : {}),
            ...(selectedTargetRunner ? { targetRunnerId: selectedTargetRunner } : {}),
            codeBranch: $('drawerCodeBranch').value.trim() || undefined,
            codePr: $('drawerCodePr').value.trim() || undefined,
            chatId: chatIdOverride,
          };
      const sentItemId = state.activeItemId;
      const res = await api.sendItemMessage(sentItemId, payload);
      $('chatInput').value = '';
      $('chatInput').style.height = '';
      chatScrollController.setAutoScroll(true);
      if (state.activeItemId === sentItemId) {
        if (res?.message) upsertChatMessage(res.message);
        if (res?.session) {
          const idx = state.activeChat.sessions.findIndex((s) => s.id === res.session.id);
          if (idx >= 0) state.activeChat.sessions[idx] = res.session;
          else state.activeChat.sessions.unshift(res.session);
        }
        renderChatPane({ forceScroll: true });
      }
      showToast(
        isAgent
          ? `Sent to ${state.activeItem.title} (${actionLabel(payload.action, { isAgent: true })}${payload.model ? ` · ${payload.model}` : ''})`
          : `Dispatched (${actionLabel(state.chatAction)})`,
        'success'
      );
      await loadItemChat(sentItemId, { forceScroll: true });
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  };

  $('btnSendChat').addEventListener('click', sendChatMessage);
  $('chatInput').addEventListener('input', autoResizeChatInput);
  $('chatInput').addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      sendChatMessage();
    }
  });

  $('btnStopSession').addEventListener('click', async () => {
    const stopBtn = $('btnStopSession');
    const sid = stopBtn.dataset.sessionId;
    if (!sid || stopBtn.disabled) return;
    stopBtn.disabled = true;
    try {
      const res = await api.cancelSession(sid);
      showToast(res?.forced ? 'Session force-stopped' : 'Stop signal sent to runner', 'info');
      if (state.activeItemId) loadItemChat(state.activeItemId).catch(() => {});
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      stopBtn.disabled = false;
    }
  });

  // Login Form (supports optional TOTP 2FA / recovery code challenge)
  $('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('loginError').textContent = '';
    const totpField = $('loginTotpField');
    const totpInput = $('loginTotpCode');
    const rawSecondFactor = String(totpInput?.value || '').trim();
    const payload = {
      username: $('loginUsername').value,
      password: $('loginPassword').value,
    };
    if (rawSecondFactor) {
      const compact = rawSecondFactor.replace(/[\s-]+/g, '');
      if (/^\d{6}$/.test(compact)) {
        payload.totpCode = compact;
      } else {
        payload.recoveryCode = rawSecondFactor;
      }
    }
    try {
      await api.login(payload);
      $('loginScreen').classList.add('hidden');
      if (totpInput) totpInput.value = '';
      if (totpField) totpField.classList.add('hidden');
      await bootWorkspace();
    } catch (err) {
      if (err.code === 'TOTP_REQUIRED' && totpField) {
        totpField.classList.remove('hidden');
        totpInput?.focus();
      }
      $('loginError').textContent = err.message;
    }
  });

  // Re-sync board, streams, and active chat when returning to the tab or regaining network
  const syncOnResume = () => {
    if (globalStream?.isClosed?.()) {
      globalStream.reconnect();
    }
    if (itemStream?.isClosed?.()) {
      itemStream.reconnect();
    }
    qaWorkbenchController.reconnectStreamIfClosed();
    refreshData().catch(() => {});
    if (state.activeItemId) {
      loadItemChat(state.activeItemId).catch(() => {});
    }
    if (state.splitChat.open && state.splitChat.itemId) {
      pane2Controller?.reloadThread({ preserveScroll: true }).catch(() => {});
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) syncOnResume();
  });
  window.addEventListener('online', syncOnResume);

  // Keyboard shortcuts
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && !e.altKey && String(e.key || '').toLowerCase() === 'o') {
      const loginVisible = $('loginScreen') && !$('loginScreen').classList.contains('hidden');
      if (!loginVisible && isFeatureEnabled('knowledgeVault')) {
        e.preventDefault();
        if (state.knowledge?.switcherOpen) {
          knowledgeWorkbenchController.closeQuickSwitcher();
        } else {
          knowledgeWorkbenchController.openQuickSwitcher();
        }
      }
      return;
    }
    if ((e.metaKey || e.ctrlKey) && !e.altKey && String(e.key || '').toLowerCase() === 'k') {
      const loginVisible = $('loginScreen') && !$('loginScreen').classList.contains('hidden');
      if (!loginVisible) {
        e.preventDefault();
        if ($('chatSwitcherModal') && !$('chatSwitcherModal').classList.contains('hidden')) {
          closeChatSwitcher();
        } else {
          openChatSwitcher();
        }
      }
      return;
    }
    if (e.key === 'Escape' && isClarifyExpandedOverlayOpen()) {
      e.preventDefault();
      closeClarifyExpandedOverlay();
      return;
    }
    if (isApprovalModalOverlayOpen()) {
      const approvalModalAction = shouldHandleApprovalModalKeydown(
        e,
        state.approvalModal,
        document.activeElement
      );
      if (approvalModalAction === 'close') {
        e.preventDefault();
        closeApprovalDetailModal();
        return;
      }
      if (approvalModalAction === 'prev' || approvalModalAction === 'next') {
        e.preventDefault();
        const next = stepApprovalQueue(
          state.approvalModal,
          approvalModalAction === 'next' ? 1 : -1
        );
        if (next !== state.approvalModal) {
          state.approvalModal = next;
          renderApprovalDetailModal({ queueNavOnly: false });
        }
        return;
      }
    }
    if (isTerminalToggleShortcut(e)) {
      if (!isFeatureEnabled('terminal')) return;
      const loginVisible = $('loginScreen') && !$('loginScreen').classList.contains('hidden');
      if (!loginVisible && !isAnyModalOpen()) {
        e.preventDefault();
        sidebarMenuController?.close();
        topbarMoreMenuController?.close();
        terminalController?.toggle({ project: state.project !== 'all' ? state.project : '' });
      }
      return;
    }
    if (e.key === 'Escape') {
      if (terminalController?.isSearchOpen?.()) {
        terminalController.closeSearch();
        return;
      }
      if (terminalController?.hasOpenPopover?.()) {
        terminalController.closePopovers();
        return;
      }
      if (document.activeElement?.closest?.('#terminalDrawer')) {
        return;
      }
      const modeOpen = $('chatModePopover') && !$('chatModePopover').classList.contains('hidden');
      const harnessOpen = $('chatHarnessPopover') && !$('chatHarnessPopover').classList.contains('hidden');
      if (modeOpen || harnessOpen) {
        closeComposerPopovers();
        return;
      }
      if (sidebarMenuController?.isOpen?.()) {
        sidebarMenuController.close({ returnFocus: true });
        return;
      }
      if (topbarMoreMenuController?.isOpen?.()) {
        topbarMoreMenuController.close({ returnFocus: true });
        return;
      }
      if (state.mobileFiltersOpen) {
        const wasInsideFilters = Boolean(document.activeElement?.closest?.('#topbarFilterAnchor'));
        state.mobileFiltersOpen = false;
        renderTopbar();
        if (wasInsideFilters) $('btnMobileFilters')?.focus();
        return;
      }
      if (isAnyModalOpen()) {
        closeChatSwitcher();
        ['itemModal', 'projectModal', 'agentModal', 'pairRunnerModal', 'settingsModal', 'modelSettingsModal', 'projectSheetModal'].forEach(
          closeModal
        );
        return;
      }
      if (state.canvasSheet.open) {
        closeCanvasSheet({ closeApproval: true });
        return;
      }
      if (state.activeItemId && state.inspectorOpen) {
        setInspectorOpen(false);
        return;
      }
      if (state.activeItemId && !isChatDrawerDocked()) {
        closeItemDrawer();
        return;
      }
      if (
        !e.defaultPrevented &&
        state.view === 'knowledge' &&
        knowledgeWorkbenchController?.handleEscape?.({ overlayOnly: true })
      ) {
        e.preventDefault();
      }
      return;
    }
    if (
      !isAnyModalOpen() &&
      !isAnyPopoverOpen() &&
      !document.activeElement?.closest?.('#terminalDrawer') &&
      state.canvasSheet.open &&
      state.canvasSheet.tab === 'review' &&
      state.approvalModal.open
    ) {
      const canvasStepAction = shouldHandleApprovalModalKeydown(
        e,
        state.approvalModal,
        document.activeElement
      );
      if (canvasStepAction === 'prev' || canvasStepAction === 'next') {
        e.preventDefault();
        const next = stepApprovalQueue(
          state.approvalModal,
          canvasStepAction === 'next' ? 1 : -1
        );
        if (next !== state.approvalModal) {
          state.approvalModal = next;
          renderApprovalDetailModal({ queueNavOnly: false });
        }
        return;
      }
    }
    if (
      shouldHandleInspectorShortcut(e, {
        drawerOpen: Boolean(state.activeItemId),
        modalOpen: isAnyModalOpen(),
        activeElement: document.activeElement,
      })
    ) {
      e.preventDefault();
      toggleDrawerInspector();
      return;
    }
    if (
      e.metaKey ||
      e.ctrlKey ||
      e.altKey ||
      ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName) ||
      document.activeElement?.isContentEditable
    ) {
      return;
    }
    if (e.key === '[' && !isAnyModalOpen()) {
      e.preventDefault();
      state.splitChat.autoCollapsedSidebar = false;
      state.sidebarCollapsed = !state.sidebarCollapsed;
      writeSidebarCollapsedPreference(state.sidebarCollapsed);
      applySidebarCollapsedState();
    } else if ((e.key === 'j' || e.key === 'J' || e.key === 'k' || e.key === 'K') && !isAnyModalOpen() && state.view === 'inbox') {
      const model = lastSidebarChatModel;
      const visibleIds = flattenVisibleSidebarThreadIds(model?.groups || [], {
        includeWorkspaceAgent: state.project === 'all',
      });
      const nextId = resolveAdjacentThreadId(
        visibleIds,
        state.activeItemId,
        e.key.toLowerCase() === 'j' ? 'next' : 'prev'
      );
      if (nextId && nextId !== state.activeItemId) {
        e.preventDefault();
        openItemDrawer(nextId, 'chat');
      }
    } else if (e.key === 'n' || e.key === 'N') {
      e.preventDefault();
      openCreateItemModal();
    } else if (e.key === '/') {
      if (isDesktopChatSplit({ view: state.view, isCompactViewport: isCompactWorkbenchViewport() })) {
        e.preventDefault();
        const sidebarSearch = $('sidebarChatSearch');
        if (!state.sidebarCollapsed && sidebarSearch) {
          sidebarSearch.focus();
        } else {
          openChatSwitcher();
        }
        return;
      }
      const showFilters = state.view === 'inbox' || state.view === 'board' || state.view === 'list';
      if (!showFilters) return;
      e.preventDefault();
      if (!state.mobileFiltersOpen) {
        state.mobileFiltersOpen = true;
        renderTopbar();
      }
      $('searchInput')?.focus();
    }
  });
}

function startLiveSyncLoop() {
  if (liveSyncTimer) clearInterval(liveSyncTimer);
  liveSyncTimer = setInterval(() => {
    if (document.hidden) return;
    const runners = state.runners?.runners || [];
    const hasBusyRestart = runners.some((r) =>
      ['pending', 'draining', 'restarting'].includes(r.restartState?.status)
    );
    const hasActiveSessions = (state.runners?.active || []).length > 0;
    if (state.view === 'runners' || hasBusyRestart || hasActiveSessions) {
      refreshRunners({ includeQuota: false }).catch(() => {});
    }
  }, 15_000);
}

async function bootWorkspace() {
  const prevActiveId = state.activeItemId;
  await refreshData();
  startGlobalEvents();
  startLiveSyncLoop();
  if (prevActiveId && !isChatDrawerDocked()) {
    openItemDrawer(prevActiveId, state.inspectorOpen ? 'details' : 'chat').catch(() => {});
  }
}

async function main() {
  const savedTheme = localStorage.getItem('handoff_theme');
  applyTheme(savedTheme || document.documentElement.dataset.theme || 'dark', { persist: false, syncSubsystems: false });
  syncThemeIndicators(document.documentElement.dataset.theme);

  setUnauthorizedHandler(() => {
    if (globalStream) globalStream.close();
    disconnectItemStream();
    qaWorkbenchController.disconnectStream();
    if (liveSyncTimer) {
      clearInterval(liveSyncTimer);
      liveSyncTimer = null;
    }
    if ($('loginScreen')?.classList.contains('hidden')) {
      $('loginScreen').classList.remove('hidden');
      showToast('Session expired — please sign in again.', 'error');
    }
  });

  bindEvents();
  syncChatTraceModeToggle();
  setChatAction(state.chatAction);
  syncChatHarnessPill();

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

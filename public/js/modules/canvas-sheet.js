/**
 * ChatGPT Canvas-Style Side-Sheet controller (FEAT-066):
 * - Pure-ESM state machine for Review | Artifact | Details tabs
 * - Artifact extraction & CSP-safe rendering for ui-preview, mermaid, flow-diff, diffs & code blocks
 * - Intact DOM node dock/undock orchestration for #approvalDetailCard and #drawerInspector
 *   between desktop > 960px #chatCanvasSheet and <= 960px modal/drawer fallback
 * - Zero backdrop leakage: #approvalDetailModal stays hidden + aria-hidden="true" while docked
 */

import { isDesktopChatSplit } from './chat-workspace.js';
import { escapeHtml } from './minimal-views.js';
import { renderIcon } from './icons.js';
import { renderBreadboardHtml } from './clarify-card-ui.js';
import { renderGraphExplorerHtml } from './graph-explorer.js';

export const CANVAS_SHEET_TABS = Object.freeze(['review', 'artifact', 'details']);

const VALID_TABS = new Set(CANVAS_SHEET_TABS);
export const VALID_ARTIFACT_KINDS = new Set([
  'ui-preview',
  'mermaid',
  'flow-diff',
  'breadboard',
  'knowledge-graph',
  'diff',
  'code',
  'markdown',
]);
const VALID_VIEWPORTS = new Set(['desktop', 'tablet', 'mobile']);
const VALID_FLOW_MODES = new Set(['diff', 'before', 'after']);

export function createCanvasSheetState() {
  return {
    open: false,
    tab: 'review',
    artifact: null,
  };
}

export function normalizeCanvasSheetTab(tab) {
  const clean = String(tab || 'review').trim().toLowerCase();
  return VALID_TABS.has(clean) ? clean : 'review';
}

export function isCanvasSheetEligible({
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

export function normalizeCanvasArtifact(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const rawKind = String(raw.kind || 'code').trim().toLowerCase();
  const kind = VALID_ARTIFACT_KINDS.has(rawKind) ? rawKind : 'code';
  let source = typeof raw.source === 'string' ? raw.source : '';
  const markdown = typeof raw.markdown === 'string' ? raw.markdown : '';
  let breadboard = null;
  let graph = null;

  if (kind === 'breadboard') {
    if (raw.breadboard && typeof raw.breadboard === 'object' && Array.isArray(raw.breadboard.places)) {
      breadboard = raw.breadboard;
      if (!source.trim()) {
        try {
          source = JSON.stringify(breadboard, null, 2);
        } catch {
          source = '';
        }
      }
    } else if (source.trim()) {
      try {
        const parsed = JSON.parse(source.trim());
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.places)) {
          breadboard = parsed;
        }
      } catch {
        // Leave breadboard null; renderer falls back to JSON code block
      }
    }
  } else if (kind === 'knowledge-graph') {
    const rawGraph = raw.graph && typeof raw.graph === 'object' ? raw.graph : null;
    if (rawGraph) {
      graph = {
        mode: rawGraph.mode === 'global' ? 'global' : 'local',
        seedId: String(rawGraph.seedId || '').trim(),
        seedLabel: String(rawGraph.seedLabel || '').trim(),
        project: String(rawGraph.project || '').trim(),
        depth: Math.max(1, Math.min(3, Number(rawGraph.depth) || 2)),
        nodes: Array.isArray(rawGraph.nodes) ? rawGraph.nodes : [],
        edges: Array.isArray(rawGraph.edges) ? rawGraph.edges : [],
        loading: Boolean(rawGraph.loading),
        error: String(rawGraph.error || ''),
      };
    } else if (source.trim()) {
      try {
        const parsed = JSON.parse(source.trim());
        if (parsed && typeof parsed === 'object') {
          graph = {
            mode: parsed.mode === 'global' ? 'global' : 'local',
            seedId: String(parsed.seedId || '').trim(),
            seedLabel: String(parsed.seedLabel || '').trim(),
            project: String(parsed.project || '').trim(),
            depth: Math.max(1, Math.min(3, Number(parsed.depth) || 2)),
            nodes: Array.isArray(parsed.nodes) ? parsed.nodes : [],
            edges: Array.isArray(parsed.edges) ? parsed.edges : [],
            loading: false,
            error: '',
          };
        }
      } catch {
        // Leave graph null
      }
    }
  }

  if (!source.trim() && !markdown.trim() && !breadboard && !graph) return null;

  const lang = String(raw.lang || (kind === 'diff' ? 'diff' : kind))
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_+-]/g, '') || 'text';
  const defaultTitle =
    kind === 'ui-preview'
      ? 'UI Preview'
      : kind === 'mermaid'
        ? 'Mermaid Diagram'
        : kind === 'flow-diff'
          ? 'Flow Diff'
          : kind === 'breadboard'
            ? 'Breadboard'
            : kind === 'knowledge-graph'
              ? graph?.seedLabel
                ? `Knowledge Graph · ${graph.seedLabel}`
                : 'Knowledge Graph'
              : kind === 'diff'
                ? 'Diff Preview'
                : kind === 'markdown'
                  ? 'Document Preview'
                  : lang && lang !== 'text'
                    ? `Code (${lang})`
                    : 'Code Snippet';
  const title = String(raw.title || defaultTitle).trim().slice(0, 140) || defaultTitle;
  const viewport = VALID_VIEWPORTS.has(String(raw.viewport || '')) ? String(raw.viewport) : 'desktop';
  const flowMode = VALID_FLOW_MODES.has(String(raw.flowMode || '')) ? String(raw.flowMode) : 'diff';
  const uiTheme =
    raw.uiTheme === 'light' || raw.uiTheme === 'dark' ? raw.uiTheme : '';

  let selectionMeta = null;
  if (raw.selectionMeta && typeof raw.selectionMeta === 'object') {
    const proposalId = String(raw.selectionMeta.proposalId || '').trim();
    const questionId = String(raw.selectionMeta.questionId || '').trim();
    const optionId = String(raw.selectionMeta.optionId || '').trim();
    if (proposalId && questionId && optionId) {
      selectionMeta = {
        proposalId,
        questionId,
        optionId,
        optionLabel: String(raw.selectionMeta.optionLabel || '').trim().slice(0, 140),
        selected: Boolean(raw.selectionMeta.selected),
      };
    }
  }

  return {
    kind,
    title,
    lang,
    source,
    markdown,
    viewport,
    flowMode,
    uiTheme,
    ...(breadboard ? { breadboard } : {}),
    ...(graph ? { graph } : {}),
    ...(selectionMeta ? { selectionMeta } : {}),
  };
}

export function openCanvasSheetState(prev, { tab = 'review', artifact = undefined } = {}) {
  const base = prev || createCanvasSheetState();
  const nextTab = normalizeCanvasSheetTab(tab);
  const nextArtifact =
    artifact === undefined ? base.artifact : normalizeCanvasArtifact(artifact);
  return {
    open: true,
    tab: nextTab,
    artifact: nextArtifact,
  };
}

export function setCanvasSheetTabState(prev, tab) {
  const base = prev || createCanvasSheetState();
  return {
    ...base,
    open: true,
    tab: normalizeCanvasSheetTab(tab),
  };
}

export function closeCanvasSheetState(prev, { keepArtifact = false } = {}) {
  const base = prev || createCanvasSheetState();
  return {
    open: false,
    tab: normalizeCanvasSheetTab(base.tab),
    artifact: keepArtifact ? base.artifact : null,
  };
}

function tryExtractFlowDiffTitle(source) {
  if (!source || typeof source !== 'string') return '';
  try {
    const parsed = JSON.parse(source.trim());
    if (parsed && typeof parsed.title === 'string' && parsed.title.trim()) {
      return parsed.title.trim().slice(0, 140);
    }
  } catch {
    // Ignore malformed JSON; renderer shows fallback banner
  }
  return '';
}

/**
 * Extract a structured Canvas artifact payload from a rendered markdown code or visual preview block.
 */
export function extractCanvasArtifactFromBlock(blockEl) {
  if (!blockEl || typeof blockEl.querySelector !== 'function') return null;
  const vpKind = String(blockEl.dataset?.vpKind || '').trim().toLowerCase();
  const sourceNode =
    blockEl.querySelector('.md-visual-source code') || blockEl.querySelector('code');
  const source = String(sourceNode?.textContent ?? '');
  if (!source.trim()) return null;

  const rawLang = String(
    blockEl.dataset?.lang ||
      blockEl.querySelector('.md-code-lang')?.textContent ||
      vpKind ||
      'text'
  )
    .trim()
    .toLowerCase();

  let kind = 'code';
  if (vpKind === 'ui-preview' || vpKind === 'mermaid' || vpKind === 'flow-diff') {
    kind = vpKind;
  } else if (
    blockEl.classList?.contains('is-diff') ||
    rawLang === 'diff' ||
    rawLang === 'patch' ||
    rawLang === 'udiff'
  ) {
    kind = 'diff';
  }

  let title = '';
  if (kind === 'flow-diff') {
    title = tryExtractFlowDiffTitle(source) || 'Flow Diff';
  } else if (kind === 'ui-preview') {
    title = 'UI Preview';
  } else if (kind === 'mermaid') {
    title = 'Mermaid Diagram';
  } else if (kind === 'diff') {
    title = 'Diff Preview';
  } else {
    title = rawLang && rawLang !== 'text' ? `Code (${rawLang})` : 'Code Snippet';
  }

  return normalizeCanvasArtifact({
    kind,
    title,
    lang: rawLang || (kind === 'diff' ? 'diff' : 'text'),
    source,
    viewport: blockEl.dataset?.vpViewport || 'desktop',
    flowMode: blockEl.dataset?.vpFlowMode || 'diff',
    uiTheme:
      blockEl.dataset?.vpUiThemeManual === '1' && blockEl.dataset?.vpUiTheme
        ? blockEl.dataset.vpUiTheme
        : '',
  });
}

function buildSafeCodeFence(lang, source) {
  const cleanSource = String(source ?? '').replace(/\r\n/g, '\n');
  const runs = cleanSource.match(/`{3,}/g) || [];
  let fenceLen = 3;
  for (const run of runs) {
    if (run.length >= fenceLen) fenceLen = run.length + 1;
  }
  const fence = '`'.repeat(fenceLen);
  const safeLang = String(lang || '').replace(/[^a-z0-9_+-]/gi, '');
  return `${fence}${safeLang}\n${cleanSource}\n${fence}`;
}

export function renderCanvasEmptySlotHtml(tab, { pendingCount = 0 } = {}) {
  const cleanTab = normalizeCanvasSheetTab(tab);
  if (cleanTab === 'review') {
    const count = Math.max(0, Number(pendingCount) || 0);
    const actionHtml =
      count > 0
        ? `<button type="button" class="btn btn-primary btn-xs" data-canvas-open-review-queue="true">Review ${count} pending</button>`
        : '';
    return `
      <div class="chat-canvas-empty" data-canvas-empty="review">
        <div class="chat-canvas-empty-icon" aria-hidden="true">${renderIcon('clipboard-list', { size: 18 })}</div>
        <div class="chat-canvas-empty-title">No review open</div>
        <p class="muted small">Click any inline Plan, Merge Diff, or Permission card in chat to inspect and approve side-by-side.</p>
        ${actionHtml}
      </div>
    `;
  }
  if (cleanTab === 'artifact') {
    return `
      <div class="chat-canvas-empty" data-canvas-empty="artifact">
        <div class="chat-canvas-empty-icon" aria-hidden="true">${renderIcon('maximize-2', { size: 18 })}</div>
        <div class="chat-canvas-empty-title">No artifact pinned</div>
        <p class="muted small">Click Expand on any UI preview, diagram, flow diff, or code header in chat to inspect it here while chatting.</p>
      </div>
    `;
  }
  return `
    <div class="chat-canvas-empty" data-canvas-empty="details">
      <div class="chat-canvas-empty-icon" aria-hidden="true">${renderIcon('panel-right', { size: 18 })}</div>
      <div class="chat-canvas-empty-title">Thread details</div>
      <p class="muted small">Select a conversation to view ticket fields, session history, and trace settings.</p>
    </div>
  `;
}

function formatArtifactKindLabel(kind) {
  switch (kind) {
    case 'ui-preview':
      return 'UI Preview';
    case 'mermaid':
      return 'Diagram';
    case 'flow-diff':
      return 'Flow Diff';
    case 'breadboard':
      return 'Breadboard';
    case 'knowledge-graph':
      return 'Knowledge Graph';
    case 'diff':
      return 'Diff';
    case 'markdown':
      return 'Document';
    default:
      return 'Code';
  }
}

export function renderCanvasArtifactHtml(
  artifact,
  { renderMarkdown, renderBreadboard } = {}
) {
  const normalized = normalizeCanvasArtifact(artifact);
  if (!normalized) {
    return renderCanvasEmptySlotHtml('artifact');
  }
  const mdRender =
    typeof renderMarkdown === 'function'
      ? renderMarkdown
      : (raw) => `<pre><code>${escapeHtml(raw)}</code></pre>`;
  const bbRender =
    typeof renderBreadboard === 'function' ? renderBreadboard : renderBreadboardHtml;

  let bodyHtml = '';
  if (normalized.kind === 'breadboard' && normalized.breadboard) {
    bodyHtml = bbRender(normalized.breadboard);
  } else if (normalized.kind === 'knowledge-graph' && normalized.graph) {
    const g = normalized.graph;
    bodyHtml = `<div class="canvas-knowledge-graph-host" data-canvas-knowledge-graph="1" data-graph-seed-id="${escapeHtml(g.seedId)}">${renderGraphExplorerHtml({
      nodes: g.nodes,
      edges: g.edges,
      mode: g.mode,
      seedId: g.seedId,
      depth: g.depth,
      loading: g.loading,
      error: g.error,
      title: normalized.title,
      compact: true,
    })}</div>`;
  } else if (normalized.kind === 'markdown') {
    bodyHtml = mdRender(normalized.markdown || normalized.source);
  } else {
    bodyHtml = mdRender(
      buildSafeCodeFence(
        normalized.kind === 'breadboard' ? 'json' : normalized.lang,
        normalized.source
      )
    );
  }

  const kindLabel = formatArtifactKindLabel(normalized.kind);
  const showLangPill =
    normalized.lang &&
    normalized.lang !== normalized.kind &&
    normalized.lang !== 'text';

  const sel = normalized.selectionMeta || null;
  const selectActionHtml = sel
    ? `
      <div class="chat-artifact-actions">
        <button
          type="button"
          class="btn ${sel.selected ? 'btn-secondary is-selected' : 'btn-primary'} btn-xs chat-artifact-select-btn"
          data-canvas-select-option="true"
          data-clarify-proposal-id="${escapeHtml(sel.proposalId)}"
          data-clarify-question-id="${escapeHtml(sel.questionId)}"
          data-clarify-option-id="${escapeHtml(sel.optionId)}"
        >${sel.selected ? 'Selected ✓' : 'Select this option'}</button>
      </div>
    `
    : '';

  return `
    <div class="chat-artifact-head">
      <div class="chat-artifact-meta">
        <span class="type-pill">${escapeHtml(kindLabel)}</span>
        ${showLangPill ? `<span class="approval-meta-pill is-code">${escapeHtml(normalized.lang)}</span>` : ''}
        <strong class="chat-artifact-title" title="${escapeHtml(normalized.title)}">${escapeHtml(normalized.title)}</strong>
      </div>
      ${selectActionHtml}
    </div>
    <div class="chat-artifact-content md-preview">${bodyHtml}</div>
  `;
}

function removeEmptyPlaceholder(container) {
  const placeholder = container?.querySelector?.('[data-canvas-empty]');
  if (placeholder && typeof placeholder.remove === 'function') {
    placeholder.remove();
  }
}

function restoreInspectorNode(inspectorEl, workbenchBodyEl, sheetEl) {
  if (!inspectorEl || !workbenchBodyEl) return false;
  if (inspectorEl.parentElement === workbenchBodyEl) return false;
  if (sheetEl && sheetEl.parentElement === workbenchBodyEl && typeof workbenchBodyEl.insertBefore === 'function') {
    workbenchBodyEl.insertBefore(inspectorEl, sheetEl);
  } else {
    workbenchBodyEl.appendChild(inspectorEl);
  }
  return true;
}

function setInspectorAccessibility(inspectorEl, toggleBtnEl, open) {
  const isOpen = Boolean(open);
  if (inspectorEl) {
    inspectorEl.setAttribute('aria-hidden', isOpen ? 'false' : 'true');
    if ('inert' in inspectorEl) inspectorEl.inert = !isOpen;
  }
  if (toggleBtnEl) {
    toggleBtnEl.classList.toggle('active', isOpen);
    toggleBtnEl.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
  }
}

/**
 * Unconditionally restore BOTH #approvalDetailCard back into #approvalDetailModal and
 * #drawerInspector back into #workbenchBody before view switches, onboarding, or <= 960px resize.
 */
export function undockCanvasSheet(refs = {}) {
  const {
    sheetEl = null,
    drawerEl = null,
    workbenchBodyEl = null,
    reviewSlotEl = null,
    artifactSlotEl = null,
    detailsSlotEl = null,
    approvalModalEl = null,
    approvalCardEl = null,
    inspectorEl = null,
    inspectorToggleBtnEl = null,
    inspectorOpen = false,
  } = refs;

  let restoredApproval = false;
  if (approvalCardEl && approvalModalEl && approvalCardEl.parentElement !== approvalModalEl) {
    approvalModalEl.appendChild(approvalCardEl);
    restoredApproval = true;
  }
  approvalCardEl?.classList?.remove('is-canvas-docked');

  const restoredInspector = restoreInspectorNode(inspectorEl, workbenchBodyEl, sheetEl);

  if (sheetEl) {
    sheetEl.classList.add('hidden');
    sheetEl.classList.remove('is-open');
    sheetEl.setAttribute('aria-hidden', 'true');
  }
  reviewSlotEl?.classList?.add('hidden');
  artifactSlotEl?.classList?.add('hidden');
  detailsSlotEl?.classList?.add('hidden');

  if (drawerEl) {
    drawerEl.classList.toggle('inspector-open', Boolean(inspectorOpen));
  }
  setInspectorAccessibility(inspectorEl, inspectorToggleBtnEl, Boolean(inspectorOpen));

  return {
    restoredApproval,
    restoredInspector,
    undocked: restoredApproval || restoredInspector,
  };
}

/**
 * Reconcile #chatCanvasSheet, #approvalDetailCard, #approvalDetailModal, and #drawerInspector
 * with the current Canvas state on desktop > 960px docked Chat.
 */
export function syncCanvasSheetDom(sheetState, refs = {}) {
  const {
    sheetEl = null,
    drawerEl = null,
    workbenchBodyEl = null,
    reviewSlotEl = null,
    artifactSlotEl = null,
    detailsSlotEl = null,
    approvalModalEl = null,
    approvalCardEl = null,
    inspectorEl = null,
    inspectorToggleBtnEl = null,
    tabButtons = [],
    reviewCountBadgeEl = null,
    approvalOpen = false,
    pendingCount = 0,
    eligible = false,
    inspectorOpenFallback = false,
  } = refs;

  if (!sheetEl) {
    return {
      open: false,
      tab: 'review',
      dockedApproval: false,
      dockedInspector: false,
      detailsActive: false,
    };
  }

  if (!eligible) {
    undockCanvasSheet({
      ...refs,
      inspectorOpen: inspectorOpenFallback,
    });
    return {
      open: false,
      tab: normalizeCanvasSheetTab(sheetState?.tab),
      dockedApproval: false,
      dockedInspector: false,
      detailsActive: false,
    };
  }

  // Always clear legacy .inspector-open on #itemDrawer in Canvas mode so specificity never collides
  drawerEl?.classList?.remove('inspector-open');

  const isOpen = Boolean(sheetState?.open);
  const activeTab = normalizeCanvasSheetTab(sheetState?.tab);

  sheetEl.classList.toggle('hidden', !isOpen);
  sheetEl.classList.toggle('is-open', isOpen);
  sheetEl.setAttribute('aria-hidden', isOpen ? 'false' : 'true');

  if (tabButtons) {
    for (const btn of tabButtons) {
      const btnTab = btn?.dataset?.canvasTab;
      if (!btnTab) continue;
      const selected = isOpen && btnTab === activeTab;
      btn.classList.toggle('active', selected);
      btn.setAttribute('aria-selected', selected ? 'true' : 'false');
    }
  }

  if (reviewCountBadgeEl) {
    const count = Math.max(0, Number(pendingCount) || 0);
    reviewCountBadgeEl.textContent = String(count);
    reviewCountBadgeEl.classList.toggle('hidden', count === 0);
  }

  reviewSlotEl?.classList?.toggle('hidden', !isOpen || activeTab !== 'review');
  artifactSlotEl?.classList?.toggle('hidden', !isOpen || activeTab !== 'artifact');
  detailsSlotEl?.classList?.toggle('hidden', !isOpen || activeTab !== 'details');

  // 1. Approval card docking with zero backdrop leakage
  let dockedApproval = false;
  if (approvalOpen && approvalCardEl && reviewSlotEl) {
    removeEmptyPlaceholder(reviewSlotEl);
    if (approvalCardEl.parentElement !== reviewSlotEl) {
      reviewSlotEl.appendChild(approvalCardEl);
    }
    approvalCardEl.classList.add('is-canvas-docked');
    if (approvalModalEl) {
      approvalModalEl.classList.add('hidden');
      approvalModalEl.setAttribute('aria-hidden', 'true');
    }
    dockedApproval = true;
  } else {
    if (approvalCardEl && approvalModalEl && approvalCardEl.parentElement !== approvalModalEl) {
      approvalModalEl.appendChild(approvalCardEl);
    }
    approvalCardEl?.classList?.remove('is-canvas-docked');
    if (approvalModalEl) {
      approvalModalEl.classList.add('hidden');
      approvalModalEl.setAttribute('aria-hidden', 'true');
    }
    if (reviewSlotEl && (!approvalCardEl || approvalCardEl.parentElement !== reviewSlotEl)) {
      reviewSlotEl.innerHTML = renderCanvasEmptySlotHtml('review', { pendingCount });
    }
  }

  // 2. Inspector docking & inert/aria-hidden sync
  const detailsActive = isOpen && activeTab === 'details';
  let dockedInspector = false;
  if (detailsActive && inspectorEl && detailsSlotEl) {
    if (inspectorEl.parentElement !== detailsSlotEl) {
      detailsSlotEl.appendChild(inspectorEl);
    }
    setInspectorAccessibility(inspectorEl, inspectorToggleBtnEl, true);
    dockedInspector = true;
  } else {
    restoreInspectorNode(inspectorEl, workbenchBodyEl, sheetEl);
    setInspectorAccessibility(inspectorEl, inspectorToggleBtnEl, false);
  }

  return {
    open: isOpen,
    tab: activeTab,
    dockedApproval,
    dockedInspector,
    detailsActive,
  };
}

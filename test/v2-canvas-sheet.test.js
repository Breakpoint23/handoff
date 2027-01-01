import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CANVAS_SHEET_TABS,
  VALID_ARTIFACT_KINDS,
  createCanvasSheetState,
  normalizeCanvasSheetTab,
  isCanvasSheetEligible,
  normalizeCanvasArtifact,
  openCanvasSheetState,
  setCanvasSheetTabState,
  closeCanvasSheetState,
  extractCanvasArtifactFromBlock,
  renderCanvasArtifactHtml,
  renderCanvasEmptySlotHtml,
  syncCanvasSheetDom,
  undockCanvasSheet,
} from '../public/js/modules/canvas-sheet.js';
import {
  fuzzyMatchScore,
  buildChatPickerEntries,
  filterAndGroupChatPickerEntries,
  renderChatPickerListHtml,
  createChatPickerController,
} from '../public/js/modules/chat-picker.js';
import {
  shouldInspectApprovalCardTarget,
  renderCompactApprovalCardHtml,
} from '../public/js/modules/chat-approvals-ui.js';
import { renderMarkdown } from '../public/js/markdown-preview.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...names) {
      for (const n of names) if (n) set.add(n);
    },
    remove(...names) {
      for (const n of names) set.delete(n);
    },
    toggle(name, force) {
      if (force === undefined) {
        if (set.has(name)) {
          set.delete(name);
          return false;
        }
        set.add(name);
        return true;
      }
      if (force) set.add(name);
      else set.delete(name);
      return Boolean(force);
    },
    contains(name) {
      return set.has(name);
    },
    toArray() {
      return Array.from(set);
    },
  };
}

function makeFakeElement(id = '', { classes = [], dataset = {}, attrs = {} } = {}) {
  const listeners = new Map();
  const attrMap = new Map(Object.entries(attrs));
  const el = {
    id,
    dataset: { ...dataset },
    classList: makeClassList(classes),
    parentElement: null,
    children: [],
    innerHTML: '',
    textContent: '',
    value: '',
    inert: false,
    focused: false,
    selected: false,
    setAttribute(k, v) {
      attrMap.set(k, String(v));
    },
    getAttribute(k) {
      return attrMap.has(k) ? attrMap.get(k) : null;
    },
    appendChild(child) {
      if (!child) return child;
      if (child.parentElement && child.parentElement !== this) {
        const idx = child.parentElement.children.indexOf(child);
        if (idx >= 0) child.parentElement.children.splice(idx, 1);
      }
      if (!this.children.includes(child)) this.children.push(child);
      child.parentElement = this;
      return child;
    },
    insertBefore(child, refNode) {
      if (!child) return child;
      if (child.parentElement) {
        const prevIdx = child.parentElement.children.indexOf(child);
        if (prevIdx >= 0) child.parentElement.children.splice(prevIdx, 1);
      }
      const refIdx = refNode ? this.children.indexOf(refNode) : -1;
      if (refIdx >= 0) {
        this.children.splice(refIdx, 0, child);
      } else {
        this.children.push(child);
      }
      child.parentElement = this;
      return child;
    },
    contains(node) {
      if (!node) return false;
      if (node === this) return true;
      return this.children.some((c) => c === node || c.contains?.(node));
    },
    querySelector(sel) {
      if (sel === '[data-canvas-empty]' && this.innerHTML.includes('data-canvas-empty')) {
        return {
          remove: () => {
            this.innerHTML = '';
          },
        };
      }
      return null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, event = {}) {
      for (const fn of listeners.get(type) || []) {
        fn(event);
      }
    },
    focus() {
      this.focused = true;
    },
    select() {
      this.selected = true;
    },
  };
  return el;
}

test('canvas-sheet state machine & desktop eligibility predicate', () => {
  assert.deepEqual(CANVAS_SHEET_TABS, ['review', 'artifact', 'details']);
  assert.equal(normalizeCanvasSheetTab('review'), 'review');
  assert.equal(normalizeCanvasSheetTab('ARTIFACT'), 'artifact');
  assert.equal(normalizeCanvasSheetTab('details'), 'details');
  assert.equal(normalizeCanvasSheetTab('unknown'), 'review');

  assert.equal(
    isCanvasSheetEligible({
      view: 'inbox',
      isCompactViewport: false,
      isDocked: true,
      hasActiveItem: true,
    }),
    true
  );
  assert.equal(
    isCanvasSheetEligible({
      view: 'inbox',
      isCompactViewport: true,
      isDocked: true,
      hasActiveItem: true,
    }),
    false
  );
  assert.equal(
    isCanvasSheetEligible({
      view: 'board',
      isCompactViewport: false,
      isDocked: true,
      hasActiveItem: true,
    }),
    false
  );
  assert.equal(
    isCanvasSheetEligible({
      view: 'inbox',
      isCompactViewport: false,
      isDocked: false,
      hasActiveItem: true,
    }),
    false
  );
  assert.equal(
    isCanvasSheetEligible({
      view: 'inbox',
      isCompactViewport: false,
      isDocked: true,
      hasActiveItem: false,
    }),
    false
  );

  let st = createCanvasSheetState();
  assert.deepEqual(st, { open: false, tab: 'review', artifact: null });

  st = openCanvasSheetState(st, {
    tab: 'artifact',
    artifact: { kind: 'ui-preview', lang: 'ui-preview', source: '<div>Hi</div>' },
  });
  assert.equal(st.open, true);
  assert.equal(st.tab, 'artifact');
  assert.equal(st.artifact.kind, 'ui-preview');
  assert.equal(st.artifact.title, 'UI Preview');

  st = setCanvasSheetTabState(st, 'details');
  assert.equal(st.open, true);
  assert.equal(st.tab, 'details');
  assert.equal(st.artifact.kind, 'ui-preview');

  const closedKeep = closeCanvasSheetState(st, { keepArtifact: true });
  assert.equal(closedKeep.open, false);
  assert.equal(closedKeep.artifact.kind, 'ui-preview');

  const closedClear = closeCanvasSheetState(st);
  assert.equal(closedClear.open, false);
  assert.equal(closedClear.artifact, null);
});

test('canvas-sheet artifact extraction, nested backtick fence safety, and strict CSP rendering', () => {
  assert.equal(normalizeCanvasArtifact(null), null);
  assert.equal(normalizeCanvasArtifact({ kind: 'code', source: '   ' }), null);

  const flowBlock = {
    dataset: { vpKind: 'flow-diff', lang: 'flow-diff', vpFlowMode: 'after' },
    classList: makeClassList(['md-code-block', 'md-visual-block']),
    querySelector(sel) {
      if (sel === '.md-visual-source code') {
        return { textContent: JSON.stringify({ title: 'Auth Flow', nodes: [{ id: 'a', label: 'A' }] }) };
      }
      return null;
    },
  };
  const flowArt = extractCanvasArtifactFromBlock(flowBlock);
  assert.equal(flowArt.kind, 'flow-diff');
  assert.equal(flowArt.title, 'Auth Flow');
  assert.equal(flowArt.flowMode, 'after');

  const uiBlock = {
    dataset: {
      vpKind: 'ui-preview',
      lang: 'ui-preview',
      vpViewport: 'mobile',
      vpUiThemeManual: '1',
      vpUiTheme: 'light',
    },
    classList: makeClassList(['md-code-block', 'md-visual-block']),
    querySelector(sel) {
      if (sel === '.md-visual-source code') return { textContent: '<button>Go</button>' };
      return null;
    },
  };
  const uiArt = extractCanvasArtifactFromBlock(uiBlock);
  assert.equal(uiArt.kind, 'ui-preview');
  assert.equal(uiArt.viewport, 'mobile');
  assert.equal(uiArt.uiTheme, 'light');

  const diffBlock = {
    dataset: { lang: 'diff' },
    classList: makeClassList(['md-code-block', 'is-diff']),
    querySelector(sel) {
      if (sel === 'code') return { textContent: '+const a = 1;\n-const a = 2;' };
      return null;
    },
  };
  const diffArt = extractCanvasArtifactFromBlock(diffBlock);
  assert.equal(diffArt.kind, 'diff');
  assert.equal(diffArt.title, 'Diff Preview');

  // Render artifact with XSS payload in title and embedded triple backticks
  const rendered = renderCanvasArtifactHtml(
    {
      kind: 'code',
      title: '<img src=x onerror=alert(1)> Snippet',
      lang: 'js',
      source: 'const x = "```nested```";',
    },
    { renderMarkdown }
  );
  assert.ok(rendered.includes('chat-artifact-head'));
  assert.ok(rendered.includes('&lt;img src=x onerror=alert(1)&gt; Snippet'));
  assert.ok(!rendered.includes('<img '));
  const strippedVals = rendered.replace(/"[^"]*"/g, '""');
  assert.ok(!/<[a-z][^>]*\son[a-z]+\s*=/i.test(strippedVals));
  assert.ok(!/<[a-z][^>]*\sstyle\s*=/i.test(strippedVals));

  // Empty slot templates (review with pending CTA, artifact, details)
  const emptyReview = renderCanvasEmptySlotHtml('review', { pendingCount: 3 });
  assert.ok(emptyReview.includes('data-canvas-open-review-queue="true"'));
  assert.ok(emptyReview.includes('Review 3 pending'));
  assert.ok(renderCanvasEmptySlotHtml('artifact').includes('No artifact pinned'));
  assert.ok(renderCanvasEmptySlotHtml('details').includes('Thread details'));
});

test('canvas-sheet accepts breadboard in VALID_ARTIFACT_KINDS and renders selectionMeta cleanly', () => {
  assert.equal(VALID_ARTIFACT_KINDS.has('breadboard'), true);

  // 1. Direct breadboard object with selectionMeta (unselected)
  const bbArtifact = normalizeCanvasArtifact({
    kind: 'breadboard',
    title: 'Option A — Navigation Flow',
    breadboard: {
      places: [
        {
          name: 'Clarify Card',
          inputs: ['Choice click'],
          outputs: ['Answered count'],
          actions: [{ label: 'Expand in Canvas', to: 'Artifact Tab' }],
        },
      ],
    },
    selectionMeta: {
      proposalId: 'prop-123',
      questionId: 'q_nav',
      optionId: 'opt_a',
      optionLabel: 'Option A',
      selected: false,
    },
  });
  assert.equal(bbArtifact.kind, 'breadboard');
  assert.ok(bbArtifact.breadboard);
  assert.ok(bbArtifact.source.includes('Clarify Card'));
  assert.equal(bbArtifact.selectionMeta.proposalId, 'prop-123');
  assert.equal(bbArtifact.selectionMeta.selected, false);

  const bbHtml = renderCanvasArtifactHtml(bbArtifact, { renderMarkdown });
  assert.ok(bbHtml.includes('Breadboard'));
  assert.ok(bbHtml.includes('breadboard-diagram'));
  assert.ok(bbHtml.includes('Clarify Card'));
  assert.ok(bbHtml.includes('Artifact Tab'));
  assert.ok(bbHtml.includes('data-canvas-select-option="true"'));
  assert.ok(bbHtml.includes('data-clarify-proposal-id="prop-123"'));
  assert.ok(bbHtml.includes('data-clarify-question-id="q_nav"'));
  assert.ok(bbHtml.includes('data-clarify-option-id="opt_a"'));
  assert.ok(bbHtml.includes('Select this option'));

  // Strict CSP check on breadboard + selectionMeta output
  const strippedVals = bbHtml.replace(/"[^"]*"/g, '""');
  assert.equal(/<[a-z][^>]*\son[a-z]+\s*=/i.test(strippedVals), false);
  assert.equal(/<[a-z][^>]*\sstyle\s*=/i.test(strippedVals), false);

  // 2. JSON source fallback for breadboard + selected state
  const bbFromSource = normalizeCanvasArtifact({
    kind: 'breadboard',
    source: JSON.stringify({
      places: [{ name: 'Home', inputs: [], outputs: ['List'], actions: [] }],
    }),
    selectionMeta: {
      proposalId: 'prop-123',
      questionId: 'q_nav',
      optionId: 'opt_b',
      selected: true,
    },
  });
  assert.equal(bbFromSource.kind, 'breadboard');
  assert.equal(bbFromSource.breadboard.places[0].name, 'Home');
  const selectedHtml = renderCanvasArtifactHtml(bbFromSource, { renderMarkdown });
  assert.ok(selectedHtml.includes('Selected ✓'));
  assert.ok(selectedHtml.includes('is-selected'));
});

test('syncCanvasSheetDom and undockCanvasSheet preserve zero backdrop leakage and restore both DOM nodes', () => {
  const drawerEl = makeFakeElement('itemDrawer', { classes: ['drawer-workbench', 'is-docked', 'inspector-open'] });
  const workbenchBodyEl = makeFakeElement('workbenchBody');
  const chatPaneEl = makeFakeElement('chatPane');
  const inspectorEl = makeFakeElement('drawerInspector', { attrs: { 'aria-hidden': 'true' } });
  inspectorEl.inert = true;
  const sheetEl = makeFakeElement('chatCanvasSheet', { classes: ['chat-canvas-sheet', 'hidden'], attrs: { 'aria-hidden': 'true' } });
  const reviewSlotEl = makeFakeElement('chatCanvasReviewSlot', { classes: ['hidden'] });
  const artifactSlotEl = makeFakeElement('chatCanvasArtifactSlot', { classes: ['hidden'] });
  const detailsSlotEl = makeFakeElement('chatCanvasDetailsSlot', { classes: ['hidden'] });
  const approvalModalEl = makeFakeElement('approvalDetailModal', { classes: ['modal-backdrop', 'hidden'], attrs: { 'aria-hidden': 'true' } });
  const approvalCardEl = makeFakeElement('approvalDetailCard', { classes: ['approval-detail-modal'] });
  const inspectorToggleBtnEl = makeFakeElement('btnToggleInspector');
  const reviewCountBadgeEl = makeFakeElement('canvasReviewCountBadge', { classes: ['hidden'] });
  const tabReview = makeFakeElement('btnCanvasTabReview', { dataset: { canvasTab: 'review' } });
  const tabArtifact = makeFakeElement('btnCanvasTabArtifact', { dataset: { canvasTab: 'artifact' } });
  const tabDetails = makeFakeElement('btnCanvasTabDetails', { dataset: { canvasTab: 'details' } });

  workbenchBodyEl.appendChild(chatPaneEl);
  workbenchBodyEl.appendChild(inspectorEl);
  workbenchBodyEl.appendChild(sheetEl);
  approvalModalEl.appendChild(approvalCardEl);

  const baseRefs = {
    sheetEl,
    drawerEl,
    workbenchBodyEl,
    reviewSlotEl,
    artifactSlotEl,
    detailsSlotEl,
    approvalModalEl,
    approvalCardEl,
    inspectorEl,
    inspectorToggleBtnEl,
    tabButtons: [tabReview, tabArtifact, tabDetails],
    reviewCountBadgeEl,
    pendingCount: 2,
    eligible: true,
  };

  // 1. Open on Review tab with active approval -> docks #approvalDetailCard, keeps #approvalDetailModal HIDDEN
  const reviewRes = syncCanvasSheetDom(
    { open: true, tab: 'review', artifact: null },
    { ...baseRefs, approvalOpen: true }
  );
  assert.equal(reviewRes.dockedApproval, true);
  assert.equal(reviewRes.detailsActive, false);
  assert.equal(approvalCardEl.parentElement, reviewSlotEl);
  assert.equal(approvalCardEl.classList.contains('is-canvas-docked'), true);
  assert.equal(approvalModalEl.classList.contains('hidden'), true, 'Backdrop must stay hidden when docked');
  assert.equal(approvalModalEl.getAttribute('aria-hidden'), 'true', 'Backdrop aria-hidden must stay true');
  assert.equal(sheetEl.classList.contains('is-open'), true);
  assert.equal(sheetEl.classList.contains('hidden'), false);
  assert.equal(drawerEl.classList.contains('inspector-open'), false, 'Legacy .inspector-open must be cleared');
  assert.equal(inspectorEl.inert, true);
  assert.equal(inspectorEl.getAttribute('aria-hidden'), 'true');
  assert.equal(tabReview.getAttribute('aria-selected'), 'true');
  assert.equal(reviewCountBadgeEl.textContent, '2');
  assert.equal(reviewCountBadgeEl.classList.contains('hidden'), false);

  // 2. Switch to Details tab -> docks #drawerInspector, clears inert & aria-hidden, activates toggle btn
  const detailsRes = syncCanvasSheetDom(
    { open: true, tab: 'details', artifact: null },
    { ...baseRefs, approvalOpen: true }
  );
  assert.equal(detailsRes.dockedInspector, true);
  assert.equal(detailsRes.detailsActive, true);
  assert.equal(inspectorEl.parentElement, detailsSlotEl);
  assert.equal(inspectorEl.inert, false);
  assert.equal(inspectorEl.getAttribute('aria-hidden'), 'false');
  assert.equal(inspectorToggleBtnEl.classList.contains('active'), true);
  assert.equal(inspectorToggleBtnEl.getAttribute('aria-expanded'), 'true');
  assert.equal(tabDetails.getAttribute('aria-selected'), 'true');
  assert.equal(tabReview.getAttribute('aria-selected'), 'false');

  // 3. Switch to Artifact tab -> restores #drawerInspector before #chatCanvasSheet and re-enables inert
  const artifactRes = syncCanvasSheetDom(
    { open: true, tab: 'artifact', artifact: null },
    { ...baseRefs, approvalOpen: true }
  );
  assert.equal(artifactRes.detailsActive, false);
  assert.equal(inspectorEl.parentElement, workbenchBodyEl);
  assert.equal(workbenchBodyEl.children.indexOf(inspectorEl) < workbenchBodyEl.children.indexOf(sheetEl), true);
  assert.equal(inspectorEl.inert, true);
  assert.equal(inspectorToggleBtnEl.classList.contains('active'), false);

  // 4. Dock inspector again, then call undockCanvasSheet() -> restores BOTH nodes back to fallback parents
  syncCanvasSheetDom({ open: true, tab: 'details', artifact: null }, { ...baseRefs, approvalOpen: true });
  assert.equal(approvalCardEl.parentElement, reviewSlotEl);
  assert.equal(inspectorEl.parentElement, detailsSlotEl);

  const undockRes = undockCanvasSheet({ ...baseRefs, inspectorOpen: false });
  assert.equal(undockRes.restoredApproval, true);
  assert.equal(undockRes.restoredInspector, true);
  assert.equal(undockRes.undocked, true);
  assert.equal(approvalCardEl.parentElement, approvalModalEl);
  assert.equal(approvalCardEl.classList.contains('is-canvas-docked'), false);
  assert.equal(inspectorEl.parentElement, workbenchBodyEl);
  assert.equal(sheetEl.classList.contains('hidden'), true);
  assert.equal(sheetEl.classList.contains('is-open'), false);
  assert.equal(inspectorEl.inert, true);
});

test('chat-picker fuzzy matcher, project grouping, ranking, CSP rendering, and keyboard isolation', () => {
  // O(n) fuzzyMatchScore ordering
  assert.equal(fuzzyMatchScore('', 'anything'), 1);
  assert.equal(fuzzyMatchScore('xyz', 'handoff'), 0);
  const exact = fuzzyMatchScore('handoff', 'handoff');
  const prefix = fuzzyMatchScore('hand', 'handoff');
  const wordStart = fuzzyMatchScore('studio', 'Chat-First Studio');
  const substr = fuzzyMatchScore('ndof', 'handoff');
  const subseq = fuzzyMatchScore('hndf', 'handoff');
  assert.ok(exact > prefix);
  assert.ok(prefix > wordStart);
  assert.ok(wordStart > substr);
  assert.ok(substr > subseq);
  assert.ok(subseq > 0);

  const projects = [
    { slug: 'handoff', name: 'Handoff', color: '#5b5ef0' },
    { slug: 'alpha', name: 'Alpha API', color: '#10b981' },
  ];
  const agents = [
    { id: 'AGENT-WORKSPACE', project: 'general', type: 'agent', title: 'Workspace Agent', updated_at: '2026-12-28T06:00:00Z' },
    { id: 'AGENT-HANDOFF', project: 'handoff', type: 'agent', title: 'Handoff Agent', updated_at: '2026-12-28T07:00:00Z' },
  ];
  const items = [
    {
      id: 'FEAT-066',
      project: 'handoff',
      type: 'feature',
      status: 'in_progress',
      title: 'Canvas Side-Sheet & Switcher',
      pending_proposals_count: 1,
      active_session: { status: 'waiting_approval' },
      updated_at: '2026-12-28T07:20:00Z',
    },
    {
      id: 'BUG-012',
      project: 'alpha',
      type: 'bug',
      status: 'in_progress',
      title: 'Fix <script>xss</script> token refresh',
      active_session: { status: 'running', action: 'work' },
      updated_at: '2026-12-28T07:10:00Z',
    },
  ];
  const proposalsByItem = new Map([
    ['FEAT-066', [{ id: 'p1', item_id: 'FEAT-066', mode: 'merge', status: 'pending' }]],
  ]);

  const entries = buildChatPickerEntries({
    projects,
    items,
    agents,
    proposalsByItem,
    activeItemId: 'AGENT-HANDOFF',
  });
  // Workspace Agent + 2 Project Agents + 2 tickets = 5 entries
  assert.equal(entries.length, 5);

  // Unfiltered grouping: Workspace first, then activeProject ('handoff'), blocker ranked ahead of agent
  const grouped = filterAndGroupChatPickerEntries(entries, {
    query: '',
    activeProject: 'handoff',
  });
  assert.equal(grouped.groups[0].slug, 'general');
  assert.equal(grouped.groups[1].slug, 'handoff');
  assert.equal(grouped.groups[1].entries[0].id, 'FEAT-066', 'Blocker thread should rank first within group');

  // Multi-token fuzzy filter
  const filtered = filterAndGroupChatPickerEntries(entries, {
    query: 'handoff canvas',
    activeProject: 'all',
  });
  assert.equal(filtered.flatEntries.length, 1);
  assert.equal(filtered.flatEntries[0].id, 'FEAT-066');

  // Strict CSP & XSS escaping in rendered listbox HTML
  const html = renderChatPickerListHtml({
    groups: grouped.groups,
    flatEntries: grouped.flatEntries,
    selectedIndex: 1,
    query: '',
  });
  assert.ok(html.includes('role="option"'));
  assert.ok(html.includes('aria-selected="true"'));
  assert.ok(html.includes('data-picker-select-thread="FEAT-066"'));
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;xss&lt;/script&gt;'));
  const stripped = html.replace(/"[^"]*"/g, '""');
  assert.ok(!/<[a-z][^>]*\son[a-z]+\s*=/i.test(stripped));
  assert.ok(!/<[a-z][^>]*\sstyle\s*=/i.test(stripped));

  // Controller keyboard navigation & Escape isolation
  const inputEl = makeFakeElement('chatSwitcherInput');
  const listEl = makeFakeElement('chatSwitcherList');
  let selected = null;
  let closedCount = 0;

  const controller = createChatPickerController({
    inputEl,
    listEl,
    getData: () => ({ projects, items, agents, proposalsByItem, activeProject: 'handoff' }),
    onSelect: (entry) => {
      selected = entry;
    },
    onClose: () => {
      closedCount += 1;
    },
  });
  controller.open();
  assert.equal(inputEl.focused, true);
  assert.equal(controller.getState().selectedIndex, 0);

  let prevented = false;
  let stopped = false;
  inputEl.dispatch('keydown', {
    key: 'ArrowDown',
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  assert.equal(controller.getState().selectedIndex, 1);

  inputEl.dispatch('keydown', {
    key: 'Enter',
    preventDefault: () => {},
  });
  assert.equal(selected?.id, 'FEAT-066');

  inputEl.dispatch('keydown', {
    key: 'Escape',
    preventDefault: () => {
      prevented = true;
    },
    stopPropagation: () => {
      stopped = true;
    },
  });
  assert.equal(stopped, true, 'Escape inside switcher input must stopPropagation so Canvas stays untouched');
  assert.equal(closedCount, 1);
});

test('shouldInspectApprovalCardTarget ignores interactive controls and accepts card body clicks', () => {
  const interactiveTarget = {
    closest(sel) {
      if (sel.includes('button')) return {};
      return {};
    },
  };
  assert.equal(shouldInspectApprovalCardTarget(interactiveTarget), false);

  const cardBodyTarget = {
    closest(sel) {
      if (sel === '.chat-approval-card') return {};
      return null;
    },
  };
  assert.equal(shouldInspectApprovalCardTarget(cardBodyTarget), true);
  assert.equal(shouldInspectApprovalCardTarget(null), false);

  const compactCard = renderCompactApprovalCardHtml({
    id: 'p-inspect',
    mode: 'plan',
    title: 'Plan FEAT-066',
    status: 'pending',
    payload: {},
  });
  assert.ok(compactCard.includes('chat-approval-card is-inspectable'));
});

test('FEAT-066 static invariants across index.html, app.js, styles.css, and new modules', () => {
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  const css = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
  const canvasMod = fs.readFileSync(path.join(ROOT, 'public/js/modules/canvas-sheet.js'), 'utf8');
  const pickerMod = fs.readFileSync(path.join(ROOT, 'public/js/modules/chat-picker.js'), 'utf8');

  // 1. Approval delegation & DOM ID invariants
  assert.match(
    indexHtml,
    /id="approvalDetailModal"[\s\S]*?<div[^>]*class="[^"]*approval-detail-modal[^"]*"[^>]*id="approvalDetailCard"/
  );
  assert.ok(!indexHtml.includes('data-close-modal="approvalDetailModal"'));
  assert.match(appJs, /\$\('approvalDetailCard'\)\?\.addEventListener\('click'/);
  const modalClickMatch = /\$\('approvalDetailModal'\)\?\.addEventListener\('click',\s*\(e\)\s*=>\s*\{([\s\S]*?)\}\);/.exec(appJs);
  assert.ok(modalClickMatch, 'Expected #approvalDetailModal click listener');
  assert.equal(
    modalClickMatch[1].includes('data-approval-queue-step'),
    false,
    'Queue step delegation must live on #approvalDetailCard, not #approvalDetailModal'
  );

  // 2. Canvas Side-Sheet DOM structure & Switcher modal & Return pill
  for (const id of [
    'chatCanvasSheet',
    'btnCanvasTabReview',
    'canvasReviewCountBadge',
    'btnCanvasTabArtifact',
    'btnCanvasTabDetails',
    'btnCloseCanvasSheet',
    'chatCanvasReviewSlot',
    'chatCanvasArtifactSlot',
    'chatCanvasDetailsSlot',
    'chatSwitcherModal',
    'chatSwitcherInput',
    'chatSwitcherList',
    'btnQuickChatSwitcher',
    'btnSidebarQuickSwitcher',
    'btnChatReturnOrigin',
    'chatReturnOriginLabel',
  ]) {
    assert.ok(indexHtml.includes(`id="${id}"`), `Missing id="${id}" in public/index.html`);
  }

  // 3. Explicit .chat-canvas-sheet.is-open .workbench-inspector visibility rules
  assert.match(
    css,
    /\.chat-canvas-sheet\.is-open\s+\.workbench-inspector\s*\{[^}]*flex:\s*1\s+1\s+auto;[^}]*width:\s*100%;[^}]*opacity:\s*1;[^}]*border-left:\s*none;[^}]*pointer-events:\s*auto;/s
  );
  assert.match(css, /\.chat-canvas-sheet\.is-open\s+\.inspector-trace-mode-bar/);
  assert.match(css, /\.chat-canvas-sheet\.is-open\s+\.workbench-details/);
  assert.match(css, /\.chat-canvas-sheet\.is-open\s+\.workbench-agent-overview/);
  assert.match(css, /min\(520px,\s*46%\)/);

  // 4. undockCanvasSheet(), race-free openItemFromView(), non-blocking keyboard gating
  assert.match(appJs, /function undockItemDrawer[\s\S]{0,220}undockCanvasSheet\(/);
  assert.match(appJs, /function openItemFromView\s*\(/);
  assert.match(appJs, /skipAutoOpenThread/);
  assert.match(appJs, /isApprovalModalOverlayOpen\s*\(/);
  assert.match(appJs, /state\.canvasSheet\.open/);
  assert.match(appJs, /openChatSwitcher\s*\(/);

  // 5. Strict CSP (zero inline style= or on*= in new modules and index.html)
  assert.equal(/\son[a-z]+\s*=/i.test(indexHtml), false);
  for (const [name, src] of [
    ['canvas-sheet.js', canvasMod],
    ['chat-picker.js', pickerMod],
  ]) {
    assert.equal(/<[^>]*\son[a-z]+\s*=\s*['"]/i.test(src), false, `${name} must have zero inline on*=`);
    assert.equal(/<[^>]*\sstyle\s*=\s*['"]/i.test(src), false, `${name} must have zero inline style=`);
  }

  // 6. DESIGN.md [data-theme-mode="light"] parity (no [data-theme="light"] .chat-canvas* or .chat-switcher*)
  assert.match(css, /\[data-theme-mode="light"\]\s+\.chat-canvas-sheet/);
  assert.match(css, /\[data-theme-mode="light"\]\s+\.chat-switcher-modal/);
  assert.equal(/\[data-theme="light"\]\s+\.chat-(canvas|switcher|picker|return)/.test(css), false);
});

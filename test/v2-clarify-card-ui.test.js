import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CLARIFY_GROUP_COLLAPSE_THRESHOLD,
  CLARIFY_OTHER_OPTION_ID,
  clarifyDraftsByProposalId,
  isClarifyProposal,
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
  renderBreadboardHtml,
  renderClarifyVisualOptionHtml,
  renderClarifyCardBodyHtml,
  renderClarifyCardFooterHtml,
  renderClarifyResolvedAuditHtml,
} from '../public/js/modules/clarify-card-ui.js';
import {
  getApprovalModeMeta,
  buildCompactApprovalMetaPillsHtml,
  renderCompactApprovalCardHtml,
  renderApprovalDetailModalHtml,
  getApprovalRenderKey,
} from '../public/js/modules/chat-approvals-ui.js';
import {
  createCanvasSheetState,
  openCanvasSheetState,
  setCanvasSheetTabState,
  renderCanvasArtifactHtml,
} from '../public/js/modules/canvas-sheet.js';
import { UI_PREVIEW_CSP } from '../public/js/modules/visual-preview.js';
import { api } from '../public/js/api.js';
import { validateClarifyAnswers } from '../src/core/clarify-contract.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function makeClarifyProposal({ id = 'prop-clarify-1', questions = [], round = 1, status = 'pending', resolution = null, decision_note = '' } = {}) {
  return {
    id,
    item_id: 'AGENT-HANDOFF',
    mode: 'approval',
    status,
    title: 'Clarify Planning Decisions',
    summary: 'Please answer a few questions before drafting the plan.',
    author: 'agent:agy',
    decision_note,
    payload: {
      clarify: true,
      clarify_round: round,
      clarify_spec: {
        round,
        questions,
      },
      ...(resolution ? { resolution } : {}),
    },
    created_at: '2026-12-30T10:00:00Z',
  };
}

function assertStrictCspAndNoInlineHandlers(html, label = 'html') {
  const withoutQuotedVals = String(html || '').replace(/"[^"]*"/g, '""');
  assert.equal(
    /<[a-z][^>]*\son[a-z]+\s*=/i.test(withoutQuotedVals),
    false,
    `${label} must have zero inline on* handlers`
  );
  assert.equal(
    /<[a-z][^>]*\sstyle\s*=/i.test(withoutQuotedVals),
    false,
    `${label} must have zero inline style= attributes`
  );
}

test('clarify-card-ui renders all 4 question kinds and all 3 visual formats CSP-safely with 150px pointer-events:none ui-preview iframes', () => {
  const prop = makeClarifyProposal({
    id: 'prop-all-kinds',
    questions: [
      {
        id: 'q_single',
        group: 'Architecture',
        kind: 'single',
        prompt: 'Which persistence layer <img src=x onerror=alert(1)>?',
        why: 'Determines migration footprint.',
        recommended: 'pg',
        allowCustom: true,
        options: [
          { id: 'pg', label: 'PostgreSQL', description: 'Use existing pg pool' },
          { id: 'mem', label: 'In-memory', description: 'Ephemeral only' },
        ],
      },
      {
        id: 'q_multi',
        group: 'Features',
        kind: 'multi',
        prompt: 'Which surfaces should display progress?',
        why: '',
        recommended: ['canvas'],
        allowCustom: true,
        options: [
          { id: 'canvas', label: 'Canvas Sheet', description: 'Desktop side panel' },
          { id: 'modal', label: 'Detail Modal', description: 'Narrow fallback' },
        ],
      },
      {
        id: 'q_visual',
        group: 'UX',
        kind: 'visual',
        prompt: 'Pick the workflow visual layout',
        why: 'Side-by-side comparison',
        recommended: 'opt_bb',
        allowCustom: false,
        options: [
          {
            id: 'opt_bb',
            label: 'Breadboard Flow',
            description: 'Structured places and affordances',
            visual: {
              format: 'breadboard',
              places: [
                {
                  name: 'Clarify Card',
                  inputs: ['Selected option'],
                  outputs: ['Progress pill'],
                  actions: [{ label: 'Expand in Canvas', to: 'Artifact Tab' }],
                },
              ],
            },
          },
          {
            id: 'opt_ui',
            label: 'UI Micro-Mockup',
            description: 'Sandboxed HTML preview',
            visual: {
              format: 'ui-preview',
              html: '<div class="card"><h3>Mockup</h3><script>alert(1)</script></div>',
            },
          },
          {
            id: 'opt_mmd',
            label: 'Mermaid Diagram',
            description: 'Sequence flow',
            visual: {
              format: 'mermaid',
              code: 'flowchart LR\n  A[Clarify] --> B[Plan]',
            },
          },
          {
            id: 'opt_down',
            label: 'Downgraded Fallback',
            description: 'Safe text card',
            visual: null,
            downgraded: true,
            downgradeReason: 'ui-preview exceeded budget',
          },
        ],
      },
      {
        id: 'q_text',
        group: 'Notes',
        kind: 'text',
        prompt: 'Any rollout constraints?',
        why: '',
        recommended: '',
        allowCustom: true,
        options: [],
      },
    ],
  });

  try {
    assert.equal(isClarifyProposal(prop), true);
    const { headerHtml, bodyHtml, footerHtml } = renderApprovalDetailModalHtml({ prop });

    // All 4 question kinds present
    assert.ok(bodyHtml.includes('data-clarify-kind="single"'));
    assert.ok(bodyHtml.includes('data-clarify-kind="multi"'));
    assert.ok(bodyHtml.includes('data-clarify-kind="visual"'));
    assert.ok(bodyHtml.includes('data-clarify-kind="text"'));

    // XSS escaping in prompt
    assert.ok(bodyHtml.includes('&lt;img src=x onerror=alert(1)&gt;'));
    assert.ok(!bodyHtml.includes('<img src=x'));

    // Breadboard format
    assert.ok(bodyHtml.includes('breadboard-diagram'));
    assert.ok(bodyHtml.includes('Clarify Card'));
    assert.ok(bodyHtml.includes('Expand in Canvas'));
    assert.ok(bodyHtml.includes('Artifact Tab'));

    // ui-preview format: sandbox="", referrerpolicy="no-referrer", UI_PREVIEW_CSP, stripped <script>
    assert.ok(bodyHtml.includes('class="clarify-ui-preview-iframe"'));
    assert.ok(bodyHtml.includes('sandbox=""'));
    assert.ok(bodyHtml.includes('referrerpolicy="no-referrer"'));
    assert.ok(bodyHtml.includes(UI_PREVIEW_CSP.replace(/'/g, '&#39;')));
    assert.ok(!bodyHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

    // Mermaid format hydrated via .md-visual-block.md-mermaid-block
    assert.ok(bodyHtml.includes('clarify-mermaid-thumb md-visual-block md-mermaid-block'));
    assert.ok(bodyHtml.includes('data-vp-kind="mermaid"'));
    assert.ok(bodyHtml.includes('A[Clarify] --&gt; B[Plan]'));

    // Downgraded option fallback
    assert.ok(bodyHtml.includes('clarify-visual-downgraded'));
    assert.ok(bodyHtml.includes('ui-preview exceeded budget'));

    // Expand in Canvas triggers on visual options (3 visual options, not the downgraded one)
    const expandMatches = bodyHtml.match(/data-clarify-expand-option="true"/g) || [];
    assert.equal(expandMatches.length, 3);

    // Other... input rendered when allowCustom !== false, omitted when allowCustom === false
    assert.ok(bodyHtml.includes('data-clarify-question-id="q_single"'));
    assert.ok(!bodyHtml.includes('data-clarify-other-input="true"\n        data-clarify-proposal-id="prop-all-kinds"\n        data-clarify-question-id="q_visual"'));

    // Recommended pre-selection counted in Answered X of N (3 of 4 preselected)
    assert.ok(bodyHtml.includes('Answered 3 of 4'));

    // Strict CSP compliance across header, body, footer
    assertStrictCspAndNoInlineHandlers(headerHtml, 'headerHtml');
    assertStrictCspAndNoInlineHandlers(bodyHtml, 'bodyHtml');
    assertStrictCspAndNoInlineHandlers(footerHtml, 'footerHtml');

    // CSS invariant: 150px height + pointer-events: none on .clarify-ui-preview-iframe
    const css = fs.readFileSync(path.join(ROOT, 'public/styles.css'), 'utf8');
    assert.match(
      css,
      /\.clarify-ui-preview-iframe\s*\{[^}]*height:\s*150px;[^}]*pointer-events:\s*none;/s
    );
  } finally {
    clearClarifyDraft(prop.id);
  }
});

test('6+ grouped questions render collapsible group sections, Answered X of N progress, and sticky footer controls', () => {
  assert.equal(CLARIFY_GROUP_COLLAPSE_THRESHOLD, 6);
  const questions = [
    { id: 'q1', group: 'Scope', kind: 'single', prompt: 'Q1?', recommended: '', allowCustom: true, options: [{ id: 'a', label: 'A' }] },
    { id: 'q2', group: 'Scope', kind: 'single', prompt: 'Q2?', recommended: '', allowCustom: true, options: [{ id: 'a', label: 'A' }] },
    { id: 'q3', group: 'UX', kind: 'single', prompt: 'Q3?', recommended: '', allowCustom: true, options: [{ id: 'a', label: 'A' }] },
    { id: 'q4', group: 'UX', kind: 'single', prompt: 'Q4?', recommended: '', allowCustom: true, options: [{ id: 'a', label: 'A' }] },
    { id: 'q5', group: 'Security', kind: 'text', prompt: 'Q5?', recommended: '', allowCustom: true, options: [] },
    { id: 'q6', group: 'Security', kind: 'single', prompt: 'Q6?', recommended: 'a', allowCustom: true, options: [{ id: 'a', label: 'A' }] },
  ];
  const prop = makeClarifyProposal({ id: 'prop-grouped-6', questions });

  try {
    const draft = getOrInitClarifyDraft(prop);
    // First group open, subsequent groups collapsed
    assert.equal(draft.collapsedGroups.scope, false);
    assert.equal(draft.collapsedGroups.ux, true);
    assert.equal(draft.collapsedGroups.security, true);

    const bodyHtml = renderClarifyCardBodyHtml(prop, { draft });
    const footerHtml = renderClarifyCardFooterHtml(prop, { draft });

    // Collapsible sections + progress
    assert.ok(bodyHtml.includes('data-clarify-group="scope"'));
    assert.ok(bodyHtml.includes('data-clarify-group="ux"'));
    assert.ok(bodyHtml.includes('data-clarify-group="security"'));
    assert.ok(bodyHtml.includes('aria-expanded="true"'));
    assert.ok(bodyHtml.includes('aria-expanded="false"'));
    assert.ok(bodyHtml.includes('Answered 1 of 6'));

    // Toggle UX group open
    const toggled = toggleClarifyGroup(prop, 'ux');
    assert.equal(toggled.collapsed, false);
    assert.equal(draft.collapsedGroups.ux, false);

    // Sticky footer has chat-approval-actions + all 4 buttons
    assert.ok(footerHtml.includes('clarify-sticky-footer chat-approval-actions'));
    assert.ok(footerHtml.includes('data-dismiss="prop-grouped-6"'));
    assert.ok(footerHtml.includes('Dismiss'));
    assert.ok(footerHtml.includes('data-clarify-accept-recommended="prop-grouped-6"'));
    assert.ok(footerHtml.includes('Accept All Recommended'));
    assert.ok(footerHtml.includes('data-clarify-proceed-plan="prop-grouped-6"'));
    assert.ok(footerHtml.includes('Proceed to Plan Now'));
    assert.ok(footerHtml.includes('data-clarify-submit="prop-grouped-6"'));
    assert.ok(footerHtml.includes('Submit Answers'));

    // When 0 answers are selected, Submit Answers MUST be disabled
    const zeroProp = makeClarifyProposal({
      id: 'prop-zero-answered',
      questions: [{ id: 'q1', group: '', kind: 'text', prompt: 'Open Q?', recommended: '', options: [] }],
    });
    try {
      const zeroFooter = renderClarifyCardFooterHtml(zeroProp);
      assert.match(zeroFooter, /data-clarify-submit="prop-zero-answered"[^>]*disabled/);
    } finally {
      clearClarifyDraft(zeroProp.id);
    }
  } finally {
    clearClarifyDraft(prop.id);
  }
});

test('draft state strips __other__ sentinel, counts empty __other__ as unanswered, and round-trips through validateClarifyAnswers()', () => {
  const prop = makeClarifyProposal({
    id: 'prop-validation-parity',
    questions: [
      {
        id: 'q1',
        group: '',
        kind: 'single',
        prompt: 'Single choice',
        recommended: '',
        allowCustom: true,
        options: [
          { id: 'opt1', label: 'Option 1' },
          { id: 'opt2', label: 'Option 2' },
        ],
      },
      {
        id: 'q2',
        group: '',
        kind: 'multi',
        prompt: 'Multi choice',
        recommended: [],
        allowCustom: true,
        options: [
          { id: 'm1', label: 'M1' },
          { id: 'm2', label: 'M2' },
        ],
      },
      {
        id: 'q3',
        group: '',
        kind: 'text',
        prompt: 'Freeform note',
        recommended: 'Default text',
        allowCustom: true,
        options: [],
      },
    ],
  });

  try {
    const spec = prop.payload.clarify_spec;
    // Clear prefilled text for zero-answered check
    applyClarifyTextAnswer(prop, 'q3', { text: '' });
    // Select __other__ on q1 with empty text -> must NOT count as answered
    applyClarifyOptionSelect(prop, 'q1', CLARIFY_OTHER_OPTION_ID);
    let draft = getOrInitClarifyDraft(prop);
    let progress = computeClarifyProgress(spec, draft);
    assert.equal(progress.answered, 0);
    assert.deepEqual(buildClarifySubmissionPayload(spec, draft), {});

    // Now type custom text on q1, select m1 + __other__ with custom text on q2, and text on q3
    applyClarifyTextAnswer(prop, 'q1', { customText: 'Custom single answer' });
    applyClarifyOptionSelect(prop, 'q2', 'm1');
    applyClarifyOptionSelect(prop, 'q2', CLARIFY_OTHER_OPTION_ID);
    applyClarifyTextAnswer(prop, 'q2', { customText: 'Extra multi item' });
    applyClarifyTextAnswer(prop, 'q3', { text: 'Ship on v2 branch' });

    draft = getOrInitClarifyDraft(prop);
    progress = computeClarifyProgress(spec, draft);
    assert.equal(progress.answered, 3);

    const payload = buildClarifySubmissionPayload(spec, draft);
    assert.deepEqual(payload, {
      q1: { customText: 'Custom single answer' },
      q2: { optionIds: ['m1'], customText: 'Extra multi item' },
      q3: { text: 'Ship on v2 branch' },
    });
    assert.equal(JSON.stringify(payload).includes(CLARIFY_OTHER_OPTION_ID), false);

    // Must pass real backend validator!
    const validated = validateClarifyAnswers(spec, payload);
    assert.equal(validated.ok, true, validated.error || '');
    assert.equal(validated.normalized.q1.customText, 'Custom single answer');
    assert.deepEqual(validated.normalized.q2.optionIds, ['m1']);
    assert.equal(validated.normalized.q2.customText, 'Extra multi item');
    assert.equal(validated.normalized.q3.text, 'Ship on v2 branch');

    // Accept All Recommended sets q3 back to recommended text
    applyAcceptAllRecommended(prop);
    assert.equal(getOrInitClarifyDraft(prop).answers.q3.text, 'Default text');
  } finally {
    clearClarifyDraft(prop.id);
  }
});

test('clarifyDraftsByProposalId survives Canvas Review <-> Artifact tab switches and SSE getApprovalRenderKey() stays stable across local draft edits', () => {
  const prop = makeClarifyProposal({
    id: 'prop-draft-survival',
    questions: [
      {
        id: 'q_vis',
        group: 'Layout',
        kind: 'visual',
        prompt: 'Choose layout',
        recommended: '',
        allowCustom: true,
        options: [
          {
            id: 'opt_a',
            label: 'Option A',
            visual: {
              format: 'breadboard',
              places: [{ name: 'Screen A', inputs: [], outputs: [], actions: [{ label: 'Go', to: 'Screen B' }] }],
            },
          },
          {
            id: 'opt_b',
            label: 'Option B',
            visual: {
              format: 'ui-preview',
              html: '<section>Option B</section>',
            },
          },
        ],
      },
      {
        id: 'q_note',
        group: 'Layout',
        kind: 'text',
        prompt: 'Additional context',
        recommended: '',
        allowCustom: true,
        options: [],
      },
    ],
  });

  try {
    const keyBefore = getApprovalRenderKey(prop, null, null);

    // User enters unsaved answers + note
    applyClarifyOptionSelect(prop, 'q_vis', 'opt_a');
    applyClarifyTextAnswer(prop, 'q_note', { text: 'Unsaved WIP draft' });
    applyClarifyNote(prop, 'Keep it fast');

    // Render key must NOT change due to local draft edits (prevents SSE re-renders from wiping focus/draft)
    const keyAfter = getApprovalRenderKey(prop, null, null);
    assert.equal(keyAfter, keyBefore);

    // User expands Option B in Canvas Artifact tab and switches Review -> Artifact -> Review
    const artifact = buildClarifyCanvasArtifact(prop, 'q_vis', 'opt_b');
    assert.equal(artifact.kind, 'ui-preview');
    assert.equal(artifact.selectionMeta.proposalId, 'prop-draft-survival');
    assert.equal(artifact.selectionMeta.questionId, 'q_vis');
    assert.equal(artifact.selectionMeta.optionId, 'opt_b');
    assert.equal(artifact.selectionMeta.selected, false);

    let sheetState = createCanvasSheetState();
    sheetState = openCanvasSheetState(sheetState, { tab: 'review' });
    sheetState = openCanvasSheetState(sheetState, { tab: 'artifact', artifact });
    const artifactHtml = renderCanvasArtifactHtml(sheetState.artifact);
    assert.ok(artifactHtml.includes('data-canvas-select-option="true"'));
    assert.ok(artifactHtml.includes('Select this option'));

    // Switch back to Review tab and verify unsaved draft survived intact
    sheetState = setCanvasSheetTabState(sheetState, 'review');
    assert.equal(sheetState.tab, 'review');
    assert.equal(clarifyDraftsByProposalId.has(prop.id), true);

    const reRendered = renderApprovalDetailModalHtml({ prop });
    assert.ok(reRendered.bodyHtml.includes('Unsaved WIP draft'));
    assert.ok(reRendered.bodyHtml.includes('Answered 2 of 2'));
    assert.ok(reRendered.footerHtml.includes('Keep it fast'));

    // Draft cleared only on explicit clearClarifyDraft (resolution/dismissal)
    clearClarifyDraft(prop.id);
    assert.equal(clarifyDraftsByProposalId.has(prop.id), false);
  } finally {
    clearClarifyDraft(prop.id);
  }
});

test('clarify resolved audit view and compact card metadata render accurately', () => {
  const pendingProp = makeClarifyProposal({
    id: 'prop-meta',
    round: 2,
    questions: [
      {
        id: 'q1',
        group: 'UX',
        kind: 'visual',
        prompt: 'Pick visual flow',
        options: [{ id: 'a', label: 'Flow A', visual: { format: 'mermaid', code: 'graph TD; A-->B' } }],
      },
    ],
  });

  const meta = getApprovalModeMeta(pendingProp);
  assert.equal(meta.key, 'clarify');
  assert.equal(meta.label, 'Clarify');
  assert.equal(meta.isBlocker, true);

  const pills = buildCompactApprovalMetaPillsHtml(pendingProp);
  assert.ok(pills.includes('Round 2'));
  assert.ok(pills.includes('1 question'));
  assert.ok(pills.includes('Visual choices'));

  const compactCard = renderCompactApprovalCardHtml(pendingProp);
  assert.ok(compactCard.includes('is-clarify-proposal'));
  assert.ok(compactCard.includes('Answer Questions'));
  assert.ok(compactCard.includes('Pick visual flow'));

  // Approved resolved audit view (answers submitted)
  const resolvedApproved = makeClarifyProposal({
    id: 'prop-audit-approved',
    status: 'approved',
    round: 2,
    decision_note: 'Looks great',
    questions: [
      { id: 'q1', group: 'UX', kind: 'single', prompt: 'Layout?', options: [{ id: 'split', label: 'Split Pane' }] },
      { id: 'q2', group: 'UX', kind: 'text', prompt: 'Edge cases?', options: [] },
    ],
    resolution: {
      clarify: true,
      clarify_round: 2,
      stop_clarifying: false,
      continued: true,
      clarify_answers: {
        q1: { kind: 'single', optionId: 'split' },
      },
    },
  });
  const auditApprovedHtml = renderClarifyResolvedAuditHtml(resolvedApproved);
  assert.ok(auditApprovedHtml.includes('Round 2'));
  assert.ok(auditApprovedHtml.includes('Answers Submitted'));
  assert.ok(auditApprovedHtml.includes('Split Pane (split)'));
  assert.ok(auditApprovedHtml.includes('Skipped / Unanswered'));
  assert.ok(auditApprovedHtml.includes('Looks great'));
  assertStrictCspAndNoInlineHandlers(auditApprovedHtml, 'auditApprovedHtml');

  // Approved with Proceed to Plan Now (stop_clarifying: true)
  const resolvedProceed = makeClarifyProposal({
    id: 'prop-audit-proceed',
    status: 'approved',
    questions: [{ id: 'q1', kind: 'text', prompt: 'Q?', options: [] }],
    resolution: {
      clarify: true,
      stop_clarifying: true,
      continued: true,
      clarify_answers: {},
    },
  });
  const modalResolved = renderApprovalDetailModalHtml({ prop: resolvedProceed });
  assert.ok(modalResolved.bodyHtml.includes('Proceeded to Plan Now'));
  assert.ok(modalResolved.headerHtml.includes('approved · proceeded to plan'));

  // Breadboard empty fallback
  assert.ok(renderBreadboardHtml({ places: [] }).includes('No breadboard places defined'));
  // Visual option helper direct check
  const optHtml = renderClarifyVisualOptionHtml(
    'p1',
    { id: 'q1', recommended: 'o1' },
    { id: 'o1', label: 'Mock', visual: { format: 'ui-preview', html: '<p>Hi</p>' } },
    { selected: true, theme: 'light' }
  );
  assert.ok(optHtml.includes('is-selected'));
  assert.ok(optHtml.includes('Recommended'));
});

test('api.approveProposal forwards clarifyAnswers and stopClarifying: true cleanly', async () => {
  const originalFetch = globalThis.fetch;
  const captured = [];
  globalThis.fetch = async (url, init) => {
    captured.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    return {
      ok: true,
      status: 200,
      async json() {
        return { ok: true, proposal: { id: 'p-clarify', status: 'approved' } };
      },
    };
  };

  try {
    await api.approveProposal('p-clarify', {
      clarifyAnswers: { q1: { optionId: 'a' } },
      stopClarifying: true,
      note: 'Proceed right away',
    });

    assert.equal(captured.length, 1);
    assert.equal(captured[0].url, './api/proposals/p-clarify/approve');
    assert.equal(captured[0].init.method, 'POST');
    assert.deepEqual(captured[0].body, {
      clarifyAnswers: { q1: { optionId: 'a' } },
      stopClarifying: true,
      note: 'Proceed right away',
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('FEAT-111 static invariants across clarify-card-ui.js and app.js', () => {
  const clarifyMod = fs.readFileSync(
    path.join(ROOT, 'public/js/modules/clarify-card-ui.js'),
    'utf8'
  );
  const appJs = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');

  assert.equal(/<[^>]*\son[a-z]+\s*=\s*['"]/i.test(clarifyMod), false);
  assert.equal(/<[^>]*\sstyle\s*=\s*['"]/i.test(clarifyMod), false);
  assert.match(appJs, /data-clarify-expand-option/);
  assert.match(appJs, /data-clarify-accept-recommended/);
  assert.match(appJs, /data-clarify-proceed-plan/);
  assert.match(appJs, /data-clarify-submit/);
  assert.match(appJs, /data-canvas-select-option/);
  assert.match(appJs, /isClarifyExpandedOverlayOpen\(\)[\s\S]{0,200}isApprovalModalOverlayOpen\(\)/);
});

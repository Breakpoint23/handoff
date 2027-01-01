/**
 * Interactive Adaptive Clarify Card & Visual Choice UI (FEAT-111):
 * - Pure-ESM, DOM-free HTML builders + externalized draft state helpers
 * - Supports single, multi, visual (breadboard, ui-preview, mermaid), text, and optional "Other…" custom answers
 * - Auto-collapses grouped questions at 6+ questions with Answered X of N progress
 * - Sticky footer with Dismiss, Accept All Recommended, Proceed to Plan Now, and Submit Answers
 * - Resolved Q&A audit view for approved/rejected clarify proposals
 * - 100% CSP-safe (zero inline on* handlers, zero inline style=, all text escaped via escapeHtml)
 */

import { escapeHtml } from './minimal-views.js';
import { renderIcon } from './icons.js';
import { buildUiPreviewSrcdoc } from './visual-preview.js';

export const CLARIFY_GROUP_COLLAPSE_THRESHOLD = 6;
export const CLARIFY_OTHER_OPTION_ID = '__other__';

/**
 * Externalized draft map keyed by proposal ID.
 * Cleared ONLY on proposal resolution/dismissal so unsaved answers survive
 * Canvas Review <-> Artifact tab switches and SSE re-renders.
 */
export const clarifyDraftsByProposalId = new Map();

export function isClarifyProposal(prop) {
  return Boolean(prop && prop.mode === 'approval' && prop.payload?.clarify === true);
}

export function getClarifySpec(prop) {
  const payload = prop?.payload || {};
  const spec = payload.clarify_spec || payload.clarifySpec || null;
  return spec && typeof spec === 'object' ? spec : null;
}

export function getClarifyRound(prop) {
  const payload = prop?.payload || {};
  const spec = getClarifySpec(prop);
  const raw = payload.clarify_round ?? payload.clarifyRound ?? spec?.round ?? 1;
  return Math.max(1, Math.floor(Number(raw) || 1));
}

function getQuestionsList(spec) {
  return Array.isArray(spec?.questions) ? spec.questions.filter((q) => q && q.id) : [];
}

function getValidOptionIdSet(question) {
  const opts = Array.isArray(question?.options) ? question.options : [];
  return new Set(opts.map((o) => String(o?.id || '')).filter(Boolean));
}

function groupClarifyQuestions(questions = []) {
  const list = Array.isArray(questions) ? questions : [];
  const byKey = new Map();
  const groups = [];

  for (const q of list) {
    if (!q) continue;
    const label = String(q.group || '').trim() || 'General';
    const key = label.toLowerCase();
    let grp = byKey.get(key);
    if (!grp) {
      grp = { key, label, questions: [] };
      byKey.set(key, grp);
      groups.push(grp);
    }
    grp.questions.push(q);
  }

  return groups;
}

function createInitialAnswerForQuestion(q) {
  const validIds = getValidOptionIdSet(q);
  if (q.kind === 'multi') {
    const recs = Array.isArray(q.recommended)
      ? q.recommended.map((v) => String(v || '').trim()).filter((id) => validIds.has(id))
      : typeof q.recommended === 'string' && validIds.has(q.recommended.trim())
        ? [q.recommended.trim()]
        : [];
    return { optionIds: [...new Set(recs)], customText: '' };
  }
  if (q.kind === 'single' || q.kind === 'visual') {
    const rec = typeof q.recommended === 'string' ? q.recommended.trim() : '';
    return { optionId: validIds.has(rec) ? rec : '', customText: '' };
  }
  const recText = typeof q.recommended === 'string' ? q.recommended.trim() : '';
  return { text: recText };
}

function createFreshDraft(propId, spec) {
  const questions = getQuestionsList(spec);
  const answers = {};
  for (const q of questions) {
    answers[String(q.id)] = createInitialAnswerForQuestion(q);
  }

  const collapsedGroups = {};
  if (questions.length >= CLARIFY_GROUP_COLLAPSE_THRESHOLD) {
    const groups = groupClarifyQuestions(questions);
    groups.forEach((grp, idx) => {
      collapsedGroups[grp.key] = idx > 0;
    });
  }

  return {
    proposalId: propId,
    answers,
    note: '',
    collapsedGroups,
  };
}

function ensureDraftShape(draft, spec) {
  const questions = getQuestionsList(spec);
  if (!draft.answers || typeof draft.answers !== 'object') {
    draft.answers = {};
  }
  if (!draft.collapsedGroups || typeof draft.collapsedGroups !== 'object') {
    draft.collapsedGroups = {};
  }
  if (typeof draft.note !== 'string') {
    draft.note = '';
  }
  for (const q of questions) {
    const qId = String(q.id);
    if (!draft.answers[qId]) {
      draft.answers[qId] = createInitialAnswerForQuestion(q);
    }
  }
  return draft;
}

export function getOrInitClarifyDraft(prop) {
  const propId = String(prop?.id || '').trim();
  const spec = getClarifySpec(prop);
  if (!propId) {
    return createFreshDraft('', spec);
  }
  const existing = clarifyDraftsByProposalId.get(propId);
  if (existing) {
    return ensureDraftShape(existing, spec);
  }
  const fresh = createFreshDraft(propId, spec);
  clarifyDraftsByProposalId.set(propId, fresh);
  return fresh;
}

export function clearClarifyDraft(proposalId) {
  const id = String(proposalId || '').trim();
  if (id) {
    clarifyDraftsByProposalId.delete(id);
  }
}

export function applyClarifyOptionSelect(prop, qId, optId) {
  const draft = getOrInitClarifyDraft(prop);
  const spec = getClarifySpec(prop);
  const questions = getQuestionsList(spec);
  const cleanQId = String(qId || '').trim();
  const cleanOptId = String(optId || '').trim();
  const q = questions.find((item) => String(item.id) === cleanQId);
  if (!q || !cleanOptId) return draft;

  const validIds = getValidOptionIdSet(q);
  const isOther = cleanOptId === CLARIFY_OTHER_OPTION_ID && q.allowCustom !== false;
  if (!isOther && !validIds.has(cleanOptId)) return draft;

  const entry = draft.answers[cleanQId] || createInitialAnswerForQuestion(q);

  if (q.kind === 'multi') {
    const current = Array.isArray(entry.optionIds) ? [...entry.optionIds] : [];
    const idx = current.indexOf(cleanOptId);
    if (idx >= 0) {
      current.splice(idx, 1);
    } else {
      current.push(cleanOptId);
    }
    draft.answers[cleanQId] = {
      optionIds: current,
      customText: typeof entry.customText === 'string' ? entry.customText : '',
    };
  } else if (q.kind === 'single' || q.kind === 'visual') {
    draft.answers[cleanQId] = {
      optionId: cleanOptId,
      customText: typeof entry.customText === 'string' ? entry.customText : '',
    };
  }

  return draft;
}

export function applyClarifyTextAnswer(prop, qId, { text, customText } = {}) {
  const draft = getOrInitClarifyDraft(prop);
  const spec = getClarifySpec(prop);
  const questions = getQuestionsList(spec);
  const cleanQId = String(qId || '').trim();
  const q = questions.find((item) => String(item.id) === cleanQId);
  if (!q) return draft;

  const entry = draft.answers[cleanQId] || createInitialAnswerForQuestion(q);

  if (q.kind === 'text') {
    if (text !== undefined) {
      draft.answers[cleanQId] = { text: String(text ?? '') };
    }
    return draft;
  }

  if (customText !== undefined && q.allowCustom !== false) {
    const nextCustom = String(customText ?? '');
    if (q.kind === 'multi') {
      const ids = Array.isArray(entry.optionIds) ? [...entry.optionIds] : [];
      if (nextCustom.trim() && !ids.includes(CLARIFY_OTHER_OPTION_ID)) {
        ids.push(CLARIFY_OTHER_OPTION_ID);
      }
      draft.answers[cleanQId] = { optionIds: ids, customText: nextCustom };
    } else {
      draft.answers[cleanQId] = {
        optionId: nextCustom.trim() ? CLARIFY_OTHER_OPTION_ID : entry.optionId || '',
        customText: nextCustom,
      };
    }
  }

  return draft;
}

export function applyClarifyNote(prop, note) {
  const draft = getOrInitClarifyDraft(prop);
  draft.note = String(note ?? '');
  return draft;
}

export function applyAcceptAllRecommended(prop) {
  const draft = getOrInitClarifyDraft(prop);
  const spec = getClarifySpec(prop);
  const questions = getQuestionsList(spec);

  for (const q of questions) {
    const qId = String(q.id);
    const validIds = getValidOptionIdSet(q);
    if (q.kind === 'single' || q.kind === 'visual') {
      const rec = typeof q.recommended === 'string' ? q.recommended.trim() : '';
      if (rec && validIds.has(rec)) {
        draft.answers[qId] = { optionId: rec, customText: '' };
      }
    } else if (q.kind === 'multi') {
      const recs = Array.isArray(q.recommended)
        ? q.recommended.map((v) => String(v || '').trim()).filter((id) => validIds.has(id))
        : typeof q.recommended === 'string' && validIds.has(q.recommended.trim())
          ? [q.recommended.trim()]
          : [];
      if (recs.length > 0) {
        draft.answers[qId] = { optionIds: [...new Set(recs)], customText: '' };
      }
    } else if (q.kind === 'text') {
      const recText = typeof q.recommended === 'string' ? q.recommended.trim() : '';
      if (recText) {
        draft.answers[qId] = { text: recText };
      }
    }
  }

  return draft;
}

export function toggleClarifyGroup(prop, groupKey) {
  const draft = getOrInitClarifyDraft(prop);
  const key = String(groupKey || '').trim().toLowerCase();
  if (!key) return { draft, collapsed: false };
  const nextCollapsed = !Boolean(draft.collapsedGroups[key]);
  draft.collapsedGroups[key] = nextCollapsed;
  return { draft, collapsed: nextCollapsed };
}

function hasValidRecommended(q) {
  const validIds = getValidOptionIdSet(q);
  if (q.kind === 'multi') {
    if (Array.isArray(q.recommended)) {
      return q.recommended.some((id) => validIds.has(String(id || '').trim()));
    }
    return typeof q.recommended === 'string' && validIds.has(q.recommended.trim());
  }
  if (q.kind === 'single' || q.kind === 'visual') {
    return typeof q.recommended === 'string' && validIds.has(q.recommended.trim());
  }
  return typeof q.recommended === 'string' && Boolean(q.recommended.trim());
}

function isClarifyQuestionAnswered(q, entry) {
  if (!q || !entry) return false;
  const validIds = getValidOptionIdSet(q);

  if (q.kind === 'single' || q.kind === 'visual') {
    const optId = String(entry.optionId || '').trim();
    if (optId === CLARIFY_OTHER_OPTION_ID) {
      return Boolean(q.allowCustom !== false && String(entry.customText || '').trim());
    }
    return Boolean(optId && validIds.has(optId));
  }

  if (q.kind === 'multi') {
    const ids = Array.isArray(entry.optionIds) ? entry.optionIds : [];
    const hasValidOpt = ids.some(
      (id) => id !== CLARIFY_OTHER_OPTION_ID && validIds.has(String(id || '').trim())
    );
    const hasOtherText = Boolean(
      ids.includes(CLARIFY_OTHER_OPTION_ID) &&
        q.allowCustom !== false &&
        String(entry.customText || '').trim()
    );
    return hasValidOpt || hasOtherText;
  }

  return Boolean(String(entry.text || '').trim());
}

export function computeClarifyProgress(spec, draft) {
  const questions = getQuestionsList(spec);
  const answers = draft?.answers || {};
  const byGroup = {};
  let answered = 0;
  let hasRecommended = false;

  for (const q of questions) {
    if (hasValidRecommended(q)) hasRecommended = true;
    const grpLabel = String(q.group || '').trim() || 'General';
    const grpKey = grpLabel.toLowerCase();
    if (!byGroup[grpKey]) {
      byGroup[grpKey] = { answered: 0, total: 0 };
    }
    byGroup[grpKey].total += 1;
    if (isClarifyQuestionAnswered(q, answers[String(q.id)])) {
      answered += 1;
      byGroup[grpKey].answered += 1;
    }
  }

  return {
    answered,
    total: questions.length,
    hasRecommended,
    byGroup,
  };
}

/**
 * Build a backend-compatible clarifyAnswers object strictly matching validateClarifyAnswers().
 * Never emits '__other__' sentinel in optionId or optionIds, and omits unanswered questions.
 */
export function buildClarifySubmissionPayload(spec, draft) {
  const questions = getQuestionsList(spec);
  const answers = draft?.answers || {};
  const out = {};

  for (const q of questions) {
    const qId = String(q.id);
    const entry = answers[qId];
    if (!entry) continue;
    const validIds = getValidOptionIdSet(q);

    if (q.kind === 'single' || q.kind === 'visual') {
      const optId = String(entry.optionId || '').trim();
      const customText = String(entry.customText || '').trim();
      if (optId === CLARIFY_OTHER_OPTION_ID) {
        if (customText && q.allowCustom !== false) {
          out[qId] = { customText };
        }
      } else if (optId && validIds.has(optId)) {
        out[qId] = { optionId: optId };
      }
    } else if (q.kind === 'multi') {
      const rawIds = Array.isArray(entry.optionIds) ? entry.optionIds : [];
      const optionIds = [];
      for (const rawId of rawIds) {
        const clean = String(rawId || '').trim();
        if (!clean || clean === CLARIFY_OTHER_OPTION_ID) continue;
        if (validIds.has(clean) && !optionIds.includes(clean)) {
          optionIds.push(clean);
        }
      }
      const includeOther = rawIds.includes(CLARIFY_OTHER_OPTION_ID) && q.allowCustom !== false;
      const customText = includeOther ? String(entry.customText || '').trim() : '';
      if (optionIds.length > 0 || customText) {
        out[qId] = {
          optionIds,
          ...(customText ? { customText } : {}),
        };
      }
    } else {
      const text = String(entry.text || '').trim();
      if (text) {
        out[qId] = { text };
      }
    }
  }

  return out;
}

export function buildClarifyCanvasArtifact(prop, qId, optId, { draft = null, theme = '' } = {}) {
  const spec = getClarifySpec(prop);
  const questions = getQuestionsList(spec);
  const cleanQId = String(qId || '').trim();
  const cleanOptId = String(optId || '').trim();
  const q = questions.find((item) => String(item.id) === cleanQId);
  if (!q) return null;
  const opt = (Array.isArray(q.options) ? q.options : []).find(
    (item) => String(item?.id || '') === cleanOptId
  );
  if (!opt || !opt.visual || opt.downgraded) return null;

  const propId = String(prop?.id || '').trim();
  const activeDraft = draft || (propId ? clarifyDraftsByProposalId.get(propId) : null) || null;
  const entry = activeDraft?.answers?.[cleanQId] || null;
  const selected =
    q.kind === 'multi'
      ? Boolean(Array.isArray(entry?.optionIds) && entry.optionIds.includes(cleanOptId))
      : String(entry?.optionId || '') === cleanOptId;

  const selectionMeta = propId
    ? {
        proposalId: propId,
        questionId: cleanQId,
        optionId: cleanOptId,
        optionLabel: String(opt.label || cleanOptId),
        selected,
      }
    : null;

  const titleBase = opt.label ? `${opt.label} — ${q.prompt}` : q.prompt || 'Visual Option';
  const title = titleBase.slice(0, 140);
  const format = String(opt.visual.format || '').trim().toLowerCase();

  if (format === 'breadboard') {
    let source = '';
    try {
      source = JSON.stringify(opt.visual, null, 2);
    } catch {
      source = '';
    }
    return {
      kind: 'breadboard',
      title,
      lang: 'breadboard',
      breadboard: opt.visual,
      source,
      selectionMeta,
    };
  }

  if (format === 'ui-preview') {
    return {
      kind: 'ui-preview',
      title,
      lang: 'ui-preview',
      source: String(opt.visual.html || ''),
      uiTheme: theme === 'light' || theme === 'dark' ? theme : '',
      selectionMeta,
    };
  }

  if (format === 'mermaid') {
    return {
      kind: 'mermaid',
      title,
      lang: 'mermaid',
      source: String(opt.visual.code || ''),
      selectionMeta,
    };
  }

  return null;
}

/* ---------------- HTML Renderers ---------------- */

export function renderBreadboardHtml(breadboard) {
  const places = Array.isArray(breadboard)
    ? breadboard
    : Array.isArray(breadboard?.places)
      ? breadboard.places
      : Array.isArray(breadboard?.data?.places)
        ? breadboard.data.places
        : [];

  if (places.length === 0) {
    return '<div class="breadboard-empty muted small">No breadboard places defined.</div>';
  }

  const placeCardsHtml = places
    .map((place) => {
      const name = String(place?.name || 'Place').trim() || 'Place';
      const inputs = Array.isArray(place?.inputs) ? place.inputs.filter(Boolean) : [];
      const outputs = Array.isArray(place?.outputs) ? place.outputs.filter(Boolean) : [];
      const actions = Array.isArray(place?.actions) ? place.actions.filter((a) => a?.label) : [];

      const inputsHtml =
        inputs.length > 0
          ? `
            <div class="breadboard-section is-inputs">
              <div class="breadboard-section-label">Inputs</div>
              <ul class="breadboard-list">
                ${inputs.map((inp) => `<li class="breadboard-chip is-input">${escapeHtml(inp)}</li>`).join('')}
              </ul>
            </div>
          `
          : '';

      const outputsHtml =
        outputs.length > 0
          ? `
            <div class="breadboard-section is-outputs">
              <div class="breadboard-section-label">Outputs</div>
              <ul class="breadboard-list">
                ${outputs.map((out) => `<li class="breadboard-chip is-output">${escapeHtml(out)}</li>`).join('')}
              </ul>
            </div>
          `
          : '';

      const actionsHtml =
        actions.length > 0
          ? `
            <div class="breadboard-section is-actions">
              <div class="breadboard-section-label">Actions</div>
              <ul class="breadboard-actions-list">
                ${actions
                  .map((act) => {
                    const label = String(act.label || '').trim();
                    const to = String(act.to || '').trim();
                    return `
                      <li class="breadboard-action-row">
                        <span class="breadboard-action-label">${escapeHtml(label)}</span>
                        ${to ? `<span class="breadboard-arrow" aria-hidden="true">→</span><span class="breadboard-target">${escapeHtml(to)}</span>` : ''}
                      </li>
                    `;
                  })
                  .join('')}
              </ul>
            </div>
          `
          : '';

      return `
        <div class="breadboard-place">
          <div class="breadboard-place-header">
            <span class="breadboard-place-name">${escapeHtml(name)}</span>
          </div>
          <div class="breadboard-place-body">
            ${inputsHtml}
            ${outputsHtml}
            ${actionsHtml}
          </div>
        </div>
      `;
    })
    .join('');

  return `<div class="breadboard-diagram" role="region" aria-label="Breadboard flow">${placeCardsHtml}</div>`;
}

export function renderClarifyVisualOptionHtml(
  propId,
  q,
  opt,
  { selected = false, theme = 'dark' } = {}
) {
  const safePropId = escapeHtml(propId);
  const safeQId = escapeHtml(q?.id || '');
  const safeOptId = escapeHtml(opt?.id || '');
  const isRecommended = typeof q?.recommended === 'string' && q.recommended === opt?.id;
  const visual = opt?.visual || null;
  const format = String(visual?.format || '').trim().toLowerCase();
  const hasVisual = Boolean(visual && !opt?.downgraded);

  let previewHtml = '';
  if (hasVisual && format === 'breadboard') {
    previewHtml = `<div class="clarify-breadboard-thumb">${renderBreadboardHtml(visual)}</div>`;
  } else if (hasVisual && format === 'ui-preview') {
    const built = buildUiPreviewSrcdoc(visual.html || '', { theme });
    if (built.ok) {
      previewHtml = `
        <div class="clarify-ui-preview-wrap">
          <iframe
            class="clarify-ui-preview-iframe"
            sandbox=""
            referrerpolicy="no-referrer"
            title="${escapeHtml(`UI preview: ${opt.label || opt.id}`)}"
            srcdoc="${escapeHtml(built.srcdoc)}"
          ></iframe>
        </div>
      `;
    } else {
      previewHtml = `<div class="vp-error-banner" role="alert"><strong>Preview fallback:</strong> ${escapeHtml(built.error || 'Invalid UI preview payload.')}</div>`;
    }
  } else if (hasVisual && format === 'mermaid') {
    previewHtml = `
      <div class="clarify-mermaid-thumb md-visual-block md-mermaid-block" data-lang="mermaid" data-vp-kind="mermaid" data-vp-view="preview">
        <div class="md-visual-stage-wrap">
          <div class="md-visual-stage"><div class="vp-placeholder">Rendering diagram…</div></div>
        </div>
        <pre class="md-visual-source hidden"><code class="language-mermaid">${escapeHtml(visual.code || '')}</code></pre>
      </div>
    `;
  } else {
    const reason = opt?.downgradeReason
      ? `Visual preview unavailable: ${opt.downgradeReason}`
      : 'Text option';
    previewHtml = `<div class="clarify-visual-downgraded muted small">${escapeHtml(reason)}</div>`;
  }

  const expandBtnHtml = hasVisual
    ? `
      <button
        type="button"
        class="btn btn-ghost btn-xs clarify-expand-btn"
        data-clarify-expand-option="true"
        data-clarify-proposal-id="${safePropId}"
        data-clarify-question-id="${safeQId}"
        data-clarify-option-id="${safeOptId}"
        title="Expand in Canvas"
      >${renderIcon('maximize-2', { size: 12 })} <span>Expand in Canvas</span></button>
    `
    : '';

  const formatBadgeHtml = hasVisual
    ? `<span class="clarify-format-pill">${escapeHtml(format === 'ui-preview' ? 'UI Preview' : format === 'breadboard' ? 'Breadboard' : 'Mermaid')}</span>`
    : '';

  const recBadgeHtml = isRecommended
    ? '<span class="clarify-rec-pill">Recommended</span>'
    : '';

  const descHtml = opt?.description
    ? `<div class="clarify-option-desc">${escapeHtml(opt.description)}</div>`
    : '';

  return `
    <div
      class="clarify-visual-option${selected ? ' is-selected' : ''}"
      role="radio"
      tabindex="0"
      aria-checked="${selected ? 'true' : 'false'}"
      data-clarify-option-card="true"
      data-clarify-proposal-id="${safePropId}"
      data-clarify-question-id="${safeQId}"
      data-clarify-option-id="${safeOptId}"
    >
      <div class="clarify-visual-option-head">
        <div class="clarify-visual-option-title-wrap">
          <span class="clarify-choice-indicator is-radio" aria-hidden="true"></span>
          <strong class="clarify-option-label">${escapeHtml(opt?.label || opt?.id || '')}</strong>
          ${formatBadgeHtml}
          ${recBadgeHtml}
        </div>
        ${expandBtnHtml}
      </div>
      <div class="clarify-visual-preview">${previewHtml}</div>
      ${descHtml}
    </div>
  `;
}

function renderClarifyOtherOptionHtml(propId, q, entry, { isMulti = false } = {}) {
  if (q?.allowCustom === false) return '';
  const safePropId = escapeHtml(propId);
  const safeQId = escapeHtml(q.id);
  const otherSelected = isMulti
    ? Boolean(Array.isArray(entry?.optionIds) && entry.optionIds.includes(CLARIFY_OTHER_OPTION_ID))
    : String(entry?.optionId || '') === CLARIFY_OTHER_OPTION_ID;
  const customValue = String(entry?.customText || '');

  return `
    <div class="clarify-other-wrap">
      <button
        type="button"
        class="clarify-choice-option clarify-other-toggle${isMulti ? ' is-multi' : ''}${otherSelected ? ' is-selected' : ''}"
        role="${isMulti ? 'checkbox' : 'radio'}"
        aria-checked="${otherSelected ? 'true' : 'false'}"
        data-clarify-select-option="true"
        data-clarify-proposal-id="${safePropId}"
        data-clarify-question-id="${safeQId}"
        data-clarify-option-id="${CLARIFY_OTHER_OPTION_ID}"
      >
        <span class="clarify-choice-indicator ${isMulti ? 'is-checkbox' : 'is-radio'}" aria-hidden="true"></span>
        <span class="clarify-choice-content">
          <span class="clarify-option-label">Other…</span>
        </span>
      </button>
      <input
        type="text"
        class="clarify-other-input${otherSelected ? '' : ' hidden'}"
        data-clarify-other-input="true"
        data-clarify-proposal-id="${safePropId}"
        data-clarify-question-id="${safeQId}"
        value="${escapeHtml(customValue)}"
        placeholder="Type a custom answer…"
        aria-label="${escapeHtml(`Custom answer for ${q.prompt || q.id}`)}"
      />
    </div>
  `;
}

function renderClarifyQuestionHtml(propId, q, { entry, theme = 'dark', index = 0, showGroupTag = false } = {}) {
  const safePropId = escapeHtml(propId);
  const safeQId = escapeHtml(q.id);
  const kind = q.kind || 'text';
  const options = Array.isArray(q.options) ? q.options : [];
  const recSet = new Set(
    Array.isArray(q.recommended)
      ? q.recommended.map((v) => String(v || ''))
      : q.recommended
        ? [String(q.recommended)]
        : []
  );

  let controlsHtml = '';

  if (kind === 'visual') {
    const cardsHtml = options
      .map((opt) =>
        renderClarifyVisualOptionHtml(propId, q, opt, {
          selected: String(entry?.optionId || '') === String(opt.id),
          theme,
        })
      )
      .join('');
    controlsHtml = `
      <div class="clarify-visual-grid" role="radiogroup" aria-label="${escapeHtml(q.prompt)}">
        ${cardsHtml}
      </div>
      ${renderClarifyOtherOptionHtml(propId, q, entry, { isMulti: false })}
    `;
  } else if (kind === 'single' || kind === 'multi') {
    const isMulti = kind === 'multi';
    const selectedIds = new Set(
      isMulti
        ? Array.isArray(entry?.optionIds)
          ? entry.optionIds
          : []
        : entry?.optionId
          ? [entry.optionId]
          : []
    );

    const optBtnsHtml = options
      .map((opt) => {
        const isSelected = selectedIds.has(String(opt.id));
        const isRec = recSet.has(String(opt.id));
        return `
          <button
            type="button"
            class="clarify-choice-option${isMulti ? ' is-multi' : ''}${isSelected ? ' is-selected' : ''}"
            role="${isMulti ? 'checkbox' : 'radio'}"
            aria-checked="${isSelected ? 'true' : 'false'}"
            data-clarify-select-option="true"
            data-clarify-proposal-id="${safePropId}"
            data-clarify-question-id="${safeQId}"
            data-clarify-option-id="${escapeHtml(opt.id)}"
          >
            <span class="clarify-choice-indicator ${isMulti ? 'is-checkbox' : 'is-radio'}" aria-hidden="true"></span>
            <span class="clarify-choice-content">
              <span class="clarify-choice-label-row">
                <span class="clarify-option-label">${escapeHtml(opt.label || opt.id)}</span>
                ${isRec ? '<span class="clarify-rec-pill">Recommended</span>' : ''}
              </span>
              ${opt.description ? `<span class="clarify-option-desc">${escapeHtml(opt.description)}</span>` : ''}
            </span>
          </button>
        `;
      })
      .join('');

    controlsHtml = `
      <div class="clarify-options-list" role="${isMulti ? 'group' : 'radiogroup'}" aria-label="${escapeHtml(q.prompt)}">
        ${optBtnsHtml}
      </div>
      ${renderClarifyOtherOptionHtml(propId, q, entry, { isMulti })}
    `;
  } else {
    const placeholder = q.recommended
      ? `Recommended: ${q.recommended}`
      : 'Type your answer…';
    controlsHtml = `
      <textarea
        class="clarify-text-input"
        rows="3"
        data-clarify-text-input="true"
        data-clarify-proposal-id="${safePropId}"
        data-clarify-question-id="${safeQId}"
        placeholder="${escapeHtml(placeholder)}"
        aria-label="${escapeHtml(q.prompt)}"
      >${escapeHtml(entry?.text || '')}</textarea>
    `;
  }

  const groupTagHtml =
    showGroupTag && q.group
      ? `<span class="clarify-question-group-tag">${escapeHtml(q.group)}</span>`
      : '';
  const kindTagHtml =
    kind === 'multi'
      ? '<span class="clarify-kind-hint">Select all that apply</span>'
      : kind === 'visual'
        ? '<span class="clarify-kind-hint">Visual choice</span>'
        : '';

  return `
    <div class="clarify-question" data-clarify-question="${safeQId}" data-clarify-kind="${escapeHtml(kind)}">
      <div class="clarify-question-head">
        <span class="clarify-question-num">Q${index + 1}</span>
        <div class="clarify-question-prompt-wrap">
          <div class="clarify-question-prompt">${escapeHtml(q.prompt)}</div>
          ${q.why ? `<div class="clarify-question-why">${escapeHtml(q.why)}</div>` : ''}
        </div>
        ${groupTagHtml}
        ${kindTagHtml}
      </div>
      <div class="clarify-question-controls">${controlsHtml}</div>
    </div>
  `;
}

export function renderClarifyCardBodyHtml(prop, { draft = null, theme = 'dark' } = {}) {
  const propId = String(prop?.id || '').trim();
  const spec = getClarifySpec(prop);
  const questions = getQuestionsList(spec);
  const round = getClarifyRound(prop);
  const activeDraft = draft || getOrInitClarifyDraft(prop);
  const progress = computeClarifyProgress(spec, activeDraft);
  const useCollapsibleGroups = questions.length >= CLARIFY_GROUP_COLLAPSE_THRESHOLD;

  const topBarHtml = `
    <div class="clarify-card-header-bar">
      <div class="clarify-card-header-pills">
        <span class="approval-meta-pill is-code">Round ${round}</span>
        <span class="clarify-progress-pill" data-clarify-progress="${escapeHtml(propId)}">Answered ${progress.answered} of ${progress.total}</span>
      </div>
      ${
        useCollapsibleGroups
          ? '<span class="muted small">Grouped into collapsible sections</span>'
          : ''
      }
    </div>
  `;

  if (questions.length === 0) {
    return `
      <div class="clarify-card-body" data-clarify-proposal-id="${escapeHtml(propId)}">
        ${topBarHtml}
        <p class="muted small">No structured clarification questions found. You can proceed directly to planning or leave a note below.</p>
      </div>
    `;
  }

  let contentHtml = '';
  if (useCollapsibleGroups) {
    const groups = groupClarifyQuestions(questions);
    let qIdx = 0;
    contentHtml = groups
      .map((grp) => {
        const isCollapsed = Boolean(activeDraft.collapsedGroups?.[grp.key]);
        const gProg = progress.byGroup[grp.key] || { answered: 0, total: grp.questions.length };
        const qItemsHtml = grp.questions
          .map((q) => {
            const html = renderClarifyQuestionHtml(propId, q, {
              entry: activeDraft.answers?.[String(q.id)],
              theme,
              index: qIdx,
              showGroupTag: false,
            });
            qIdx += 1;
            return html;
          })
          .join('');

        return `
          <section class="clarify-group${isCollapsed ? ' is-collapsed' : ''}" data-clarify-group="${escapeHtml(grp.key)}">
            <button
              type="button"
              class="clarify-group-toggle"
              data-clarify-group-toggle="${escapeHtml(grp.key)}"
              data-clarify-proposal-id="${escapeHtml(propId)}"
              aria-expanded="${isCollapsed ? 'false' : 'true'}"
            >
              <span class="clarify-group-chevron" aria-hidden="true">${renderIcon(isCollapsed ? 'chevron-right' : 'chevron-down', { size: 14 })}</span>
              <span class="clarify-group-label">${escapeHtml(grp.label)}</span>
              <span class="clarify-group-count" data-clarify-group-count="${escapeHtml(grp.key)}">${gProg.answered}/${gProg.total}</span>
            </button>
            <div class="clarify-group-body${isCollapsed ? ' hidden' : ''}">
              ${qItemsHtml}
            </div>
          </section>
        `;
      })
      .join('');
  } else {
    contentHtml = `
      <div class="clarify-questions-list">
        ${questions
          .map((q, idx) =>
            renderClarifyQuestionHtml(propId, q, {
              entry: activeDraft.answers?.[String(q.id)],
              theme,
              index: idx,
              showGroupTag: true,
            })
          )
          .join('')}
      </div>
    `;
  }

  return `
    <div class="clarify-card-body" data-clarify-proposal-id="${escapeHtml(propId)}">
      ${topBarHtml}
      ${contentHtml}
    </div>
  `;
}

export function renderClarifyCardFooterHtml(prop, { draft = null } = {}) {
  const propId = String(prop?.id || '').trim();
  const safePropId = escapeHtml(propId);
  const spec = getClarifySpec(prop);
  const activeDraft = draft || getOrInitClarifyDraft(prop);
  const progress = computeClarifyProgress(spec, activeDraft);
  const submitDisabled = progress.answered === 0;
  const recDisabled = !progress.hasRecommended;

  return `
    <div class="clarify-sticky-footer chat-approval-actions approval-detail-actions" data-clarify-footer="${safePropId}">
      <div class="approval-detail-note-wrap">
        <input
          type="text"
          class="approval-note-input approval-detail-note-input"
          data-approval-note="${safePropId}"
          data-clarify-note-input="${safePropId}"
          value="${escapeHtml(activeDraft.note || '')}"
          placeholder="Optional extra guidance or context…"
          aria-label="Optional clarification note"
        />
      </div>
      <div class="approval-detail-btn-row clarify-footer-actions">
        <button type="button" class="btn btn-danger-ghost btn-sm" data-dismiss="${safePropId}">Dismiss</button>
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          data-clarify-accept-recommended="${safePropId}"
          ${recDisabled ? 'disabled' : ''}
          title="${recDisabled ? 'No recommended defaults provided' : 'Select all recommended defaults'}"
        >Accept All Recommended</button>
        <button type="button" class="btn btn-secondary btn-sm" data-clarify-proceed-plan="${safePropId}">Proceed to Plan Now</button>
        <button
          type="button"
          class="btn btn-primary btn-sm"
          data-clarify-submit="${safePropId}"
          ${submitDisabled ? 'disabled' : ''}
        >Submit Answers</button>
        <div class="spacer"></div>
        <button type="button" class="btn btn-ghost btn-sm" data-close-approval-detail="true">Close</button>
      </div>
    </div>
  `;
}

function formatAuditAnswerText(q, ans) {
  if (!ans) return '';
  const optMap = new Map(
    (Array.isArray(q?.options) ? q.options : []).map((o) => [String(o.id), o])
  );
  if (typeof ans === 'string') {
    const opt = optMap.get(ans);
    return opt ? `${opt.label} (${ans})` : ans;
  }
  if (ans.kind === 'text' || typeof ans.text === 'string') {
    return String(ans.text || '').trim();
  }
  if (ans.kind === 'multi' || Array.isArray(ans.optionIds)) {
    const parts = (ans.optionIds || []).map((id) => {
      const opt = optMap.get(String(id));
      return opt ? `${opt.label} (${id})` : String(id);
    });
    if (ans.customText) parts.push(`Other: ${ans.customText}`);
    return parts.join('; ');
  }
  const parts = [];
  if (ans.optionId) {
    const opt = optMap.get(String(ans.optionId));
    parts.push(opt ? `${opt.label} (${ans.optionId})` : String(ans.optionId));
  }
  if (ans.customText) {
    parts.push(parts.length > 0 ? `Other: ${ans.customText}` : String(ans.customText));
  }
  return parts.join(' — ');
}

export function renderClarifyResolvedAuditHtml(prop) {
  const spec = getClarifySpec(prop);
  const questions = getQuestionsList(spec);
  const round = getClarifyRound(prop);
  const status = String(prop?.status || 'approved').toLowerCase();
  const resolution = prop?.payload?.resolution || {};
  const answers =
    resolution.clarify_answers && typeof resolution.clarify_answers === 'object'
      ? resolution.clarify_answers
      : {};
  const stopClarifying = Boolean(resolution.stop_clarifying);

  let outcomeLabel = 'Answers Submitted';
  let outcomeClass = 'is-submitted';
  if (status === 'rejected') {
    if (resolution.outcome === 'superseded') {
      outcomeLabel = 'Superseded';
      outcomeClass = 'is-superseded';
    } else if (resolution.outcome === 'dismissed') {
      outcomeLabel = 'Dismissed';
      outcomeClass = 'is-dismissed';
    } else {
      outcomeLabel = 'Rejected';
      outcomeClass = 'is-dismissed';
    }
  } else if (stopClarifying) {
    outcomeLabel = 'Proceeded to Plan Now';
    outcomeClass = 'is-proceeded';
  }

  const rowsHtml = [];
  if (questions.length > 0) {
    questions.forEach((q, idx) => {
      const ansText = formatAuditAnswerText(q, answers[String(q.id)]);
      rowsHtml.push(`
        <div class="clarify-audit-item">
          <div class="clarify-audit-q">
            <span class="clarify-question-num">Q${idx + 1}</span>
            ${q.group ? `<span class="clarify-question-group-tag">${escapeHtml(q.group)}</span>` : ''}
            <span class="clarify-audit-prompt">${escapeHtml(q.prompt)}</span>
          </div>
          <div class="clarify-audit-a">
            ${
              ansText
                ? `<span class="clarify-audit-answer-text">${escapeHtml(ansText)}</span>`
                : '<span class="muted small">Skipped / Unanswered</span>'
            }
          </div>
        </div>
      `);
    });
  } else {
    for (const [qId, rawAns] of Object.entries(answers)) {
      const ansText = formatAuditAnswerText(null, rawAns);
      if (!ansText) continue;
      rowsHtml.push(`
        <div class="clarify-audit-item">
          <div class="clarify-audit-q">
            <span class="clarify-question-num">${escapeHtml(qId)}</span>
          </div>
          <div class="clarify-audit-a">
            <span class="clarify-audit-answer-text">${escapeHtml(ansText)}</span>
          </div>
        </div>
      `);
    }
  }

  const decisionNote = String(prop?.decision_note || '').trim();
  const noteHtml = decisionNote
    ? `
      <div class="clarify-audit-note">
        <div class="approval-detail-section-label">Note</div>
        <p>${escapeHtml(decisionNote)}</p>
      </div>
    `
    : '';

  return `
    <div class="clarify-audit-view">
      <div class="clarify-audit-header">
        <span class="approval-meta-pill is-code">Round ${round}</span>
        <span class="clarify-audit-outcome ${escapeHtml(outcomeClass)}">${escapeHtml(outcomeLabel)}</span>
      </div>
      ${
        rowsHtml.length > 0
          ? `<div class="clarify-audit-list">${rowsHtml.join('')}</div>`
          : '<p class="muted small">No answers recorded for this clarification round.</p>'
      }
      ${noteHtml}
    </div>
  `;
}

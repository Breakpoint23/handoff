import { escapeHtml } from '../markdown-preview.js';
import {
  REASONING_EFFORT_OPTIONS,
  REASONING_EFFORT_LABELS,
  normalizeUiEffort,
  getHarnessList,
  getHarnessInfo,
  getModelsForHarness,
  getDefaultModelForHarness,
  getFastModelForHarness,
} from './harness-picker.js';

/**
 * Model Policy & Defaults Settings UI Module (FEAT-008).
 * Strictly CSP-compliant: zero inline event handlers, safe HTML escaping,
 * and zero-restart multi-harness model policy editing backed by Postgres `app_settings`.
 */

export const MODEL_ACTION_ITEMS = [
  { key: 'message', label: 'Chat / Message', hint: 'Standard ticket replies' },
  { key: 'plan', label: 'Plan', hint: 'Investigation & architecture plans' },
  { key: 'work', label: 'Work', hint: 'Direct implementation runs' },
  { key: 'orchestrate', label: 'Orchestrate', hint: 'Multi-agent coordinator runs' },
  { key: 'merge', label: 'Merge', hint: 'Verification, merge & push runs' },
  { key: 'agent_chat', label: 'Agent Chat', hint: 'Project & Workspace Agents' },
];

export function createEmptyHarnessPolicy() {
  return {
    defaultModel: '',
    byAction: {
      message: '',
      plan: '',
      work: '',
      orchestrate: '',
      merge: '',
      agent_chat: '',
    },
    byProject: {},
    researchModel: '',
    reviewModel: '',
    defaultEffort: '',
    effortByAction: {
      message: '',
      plan: '',
      work: '',
      orchestrate: '',
      merge: '',
      agent_chat: '',
    },
    effortByProject: {},
  };
}

export function getHarnessModelPolicy(modelSettings, harnessId, defaultHarness = 'agy') {
  const cleanHarness = String(harnessId || defaultHarness || 'agy').trim().toLowerCase() || 'agy';
  const cleanDefault = String(defaultHarness || 'agy').trim().toLowerCase() || 'agy';
  const base = createEmptyHarnessPolicy();
  if (!modelSettings || typeof modelSettings !== 'object') return base;

  const direct = modelSettings.byHarness?.[cleanHarness];
  const primaryHarness = String(modelSettings.primaryHarness || cleanDefault).trim().toLowerCase();
  const src = direct || (cleanHarness === primaryHarness ? modelSettings : null);
  if (!src || typeof src !== 'object') return base;

  const byAction = { ...base.byAction };
  if (src.byAction && typeof src.byAction === 'object') {
    for (const item of MODEL_ACTION_ITEMS) {
      byAction[item.key] = String(src.byAction[item.key] || '').trim();
    }
  }
  const byProject = {};
  if (src.byProject && typeof src.byProject === 'object') {
    for (const [slug, val] of Object.entries(src.byProject)) {
      const cleanVal = String(val || '').trim();
      if (slug && cleanVal) byProject[slug] = cleanVal;
    }
  }

  const effortByAction = { ...base.effortByAction };
  if (src.effortByAction && typeof src.effortByAction === 'object') {
    for (const item of MODEL_ACTION_ITEMS) {
      effortByAction[item.key] = normalizeUiEffort(src.effortByAction[item.key] || '');
    }
  }
  const effortByProject = {};
  if (src.effortByProject && typeof src.effortByProject === 'object') {
    for (const [slug, val] of Object.entries(src.effortByProject)) {
      const cleanVal = normalizeUiEffort(val || '');
      if (slug && cleanVal) effortByProject[slug] = cleanVal;
    }
  }

  return {
    defaultModel: String(src.defaultModel || '').trim(),
    byAction,
    byProject,
    researchModel: String(src.researchModel || '').trim(),
    reviewModel: String(src.reviewModel || '').trim(),
    defaultEffort: normalizeUiEffort(src.defaultEffort || ''),
    effortByAction,
    effortByProject,
  };
}

export function countHarnessPolicyOverrides(policy) {
  if (!policy || typeof policy !== 'object') return 0;
  let count = 0;
  if (policy.defaultModel) count += 1;
  if (policy.researchModel) count += 1;
  if (policy.reviewModel) count += 1;
  if (policy.defaultEffort) count += 1;
  for (const val of Object.values(policy.byAction || {})) {
    if (val) count += 1;
  }
  for (const val of Object.values(policy.effortByAction || {})) {
    if (val) count += 1;
  }
  count += Object.values(policy.byProject || {}).filter(Boolean).length;
  count += Object.values(policy.effortByProject || {}).filter(Boolean).length;
  return count;
}

/**
 * Mirror backend hierarchical model resolution in the UI so Auto labels & hints
 * accurately show what an unset chat model will resolve to.
 */
export function resolveUiEffectiveModel({
  harness = 'agy',
  defaultHarness = 'agy',
  action = 'message',
  isAgent = false,
  project = null,
  modelSettings = null,
  harnessSettings = null,
  harnessesCatalog = null,
} = {}) {
  const cleanDefault = String(
    defaultHarness || harnessSettings?.defaultHarness || harnessesCatalog?.defaultHarness || 'agy'
  )
    .trim()
    .toLowerCase();
  const effectiveHarness = String(harness || cleanDefault || 'agy').trim().toLowerCase();
  const policy = getHarnessModelPolicy(modelSettings, effectiveHarness, cleanDefault);
  const slug = String(project?.slug || '').trim().toLowerCase();

  // 1. Per-project override
  if (slug && policy.byProject?.[slug]) {
    return { model: policy.byProject[slug], source: 'project' };
  }
  const projHarness = String(project?.default_harness || '').trim().toLowerCase();
  const projModel = String(project?.default_model || '').trim();
  if (projModel && (projHarness ? projHarness === effectiveHarness : effectiveHarness === cleanDefault)) {
    return { model: projModel, source: 'project' };
  }

  // 2. Per-action default
  const cleanAction = String(action || 'message').trim().toLowerCase();
  const actionKeys = isAgent
    ? cleanAction === 'message' || cleanAction === 'agent_chat'
      ? ['agent_chat']
      : [cleanAction, 'agent_chat']
    : [cleanAction || 'message'];
  for (const key of actionKeys) {
    if (policy.byAction?.[key]) {
      return { model: policy.byAction[key], source: `action:${key}` };
    }
  }

  // 3. Global default
  if (policy.defaultModel) {
    return { model: policy.defaultModel, source: 'global' };
  }
  if (
    harnessSettings?.defaultModel &&
    String(harnessSettings.defaultHarness || cleanDefault).toLowerCase() === effectiveHarness
  ) {
    return { model: String(harnessSettings.defaultModel).trim(), source: 'global' };
  }

  // 4. Connected runner default
  const runnerDef = getDefaultModelForHarness(harnessesCatalog, effectiveHarness);
  return { model: runnerDef || '', source: 'runner' };
}

/**
 * Mirror backend hierarchical reasoning effort resolution in the UI.
 */
export function resolveUiEffectiveEffort({
  harness = 'agy',
  defaultHarness = 'agy',
  action = 'message',
  isAgent = false,
  project = null,
  modelSettings = null,
  harnessSettings = null,
  harnessesCatalog = null,
} = {}) {
  const cleanDefault = String(
    defaultHarness || harnessSettings?.defaultHarness || harnessesCatalog?.defaultHarness || 'agy'
  )
    .trim()
    .toLowerCase();
  const effectiveHarness = String(harness || cleanDefault || 'agy').trim().toLowerCase();
  const policy = getHarnessModelPolicy(modelSettings, effectiveHarness, cleanDefault);
  const slug = String(project?.slug || '').trim().toLowerCase();

  if (slug && policy.effortByProject?.[slug]) {
    return { effort: policy.effortByProject[slug], source: 'project' };
  }

  const cleanAction = String(action || 'message').trim().toLowerCase();
  const actionKeys = isAgent
    ? cleanAction === 'message' || cleanAction === 'agent_chat'
      ? ['agent_chat']
      : [cleanAction, 'agent_chat']
    : [cleanAction || 'message'];
  for (const key of actionKeys) {
    if (policy.effortByAction?.[key]) {
      return { effort: policy.effortByAction[key], source: `action:${key}` };
    }
  }

  if (policy.defaultEffort) {
    return { effort: policy.defaultEffort, source: 'global' };
  }

  return { effort: '', source: 'runner' };
}

export function renderEffortOptionsHtml({
  selected = '',
  inheritLabel = 'Auto (runner default)',
} = {}) {
  const cleanSelected = normalizeUiEffort(selected);
  const opts = [
    `<option value="" ${!cleanSelected ? 'selected' : ''}>${escapeHtml(inheritLabel)}</option>`,
  ];
  for (const opt of REASONING_EFFORT_OPTIONS) {
    const isSel = cleanSelected === opt.id;
    opts.push(
      `<option value="${escapeHtml(opt.id)}" ${isSel ? 'selected' : ''}>${escapeHtml(`${opt.label} (${opt.id})`)}</option>`
    );
  }
  return opts.join('');
}

function formatShortId(modelId) {
  const raw = String(modelId || '').trim();
  if (!raw) return '';
  const idx = raw.lastIndexOf('/');
  return idx >= 0 && idx < raw.length - 1 ? raw.slice(idx + 1) : raw;
}

export function renderModelOptionsHtml(
  models = [],
  { selected = '', inheritLabel = 'Auto (runner default)', extraOptions = [] } = {}
) {
  const cleanSelected = String(selected || '').trim();
  const opts = [
    `<option value="" ${!cleanSelected ? 'selected' : ''}>${escapeHtml(inheritLabel)}</option>`,
  ];
  const seen = new Set(['']);
  let matched = !cleanSelected;

  for (const extra of extraOptions) {
    if (!extra || !extra.id || seen.has(extra.id)) continue;
    seen.add(extra.id);
    const isSel = cleanSelected === extra.id;
    if (isSel) matched = true;
    opts.push(
      `<option value="${escapeHtml(extra.id)}" ${isSel ? 'selected' : ''}>${escapeHtml(extra.label || extra.id)}</option>`
    );
  }

  for (const m of Array.isArray(models) ? models : []) {
    const id = String(m?.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const isSel = cleanSelected === id;
    if (isSel) matched = true;
    const label = m.name && m.name !== id ? `${m.name} (${id})` : id;
    opts.push(
      `<option value="${escapeHtml(id)}" ${isSel ? 'selected' : ''}>${escapeHtml(label)}</option>`
    );
  }

  if (cleanSelected && !matched) {
    opts.push(
      `<option value="${escapeHtml(cleanSelected)}" selected>${escapeHtml(`${cleanSelected} (custom)`)}</option>`
    );
  }
  return opts.join('');
}

export function renderRunnerDefaultsBannerHtml(
  harnessesCatalog,
  selectedHarnessId = 'agy',
  defaultHarness = 'agy'
) {
  const list = getHarnessList(harnessesCatalog);
  const selectedInfo = getHarnessInfo(harnessesCatalog, selectedHarnessId);
  const agyInfo = list.find((h) => h.id === 'agy') || null;
  const installedCount = list.filter((h) => h.installed).length;

  const formatDiscovery = (info) => {
    const src = String(info?.modelDiscoverySource || 'static');
    if (src === 'cli') return 'live CLI probe';
    if (src === 'config') return 'host config';
    return 'static fallback';
  };

  const selectedDef = getDefaultModelForHarness(harnessesCatalog, selectedInfo?.id || selectedHarnessId);
  const agyDef = agyInfo ? getDefaultModelForHarness(harnessesCatalog, 'agy') : '';
  const selectedConnected = Boolean(selectedInfo?.installed);
  const badgeClass = selectedConnected ? 'sec-pill sec-pill-ok' : 'sec-pill sec-pill-muted';
  const badgeText = selectedConnected
    ? `${selectedInfo.availableRunners?.length || 1} runner${(selectedInfo.availableRunners?.length || 1) === 1 ? '' : 's'} connected`
    : 'Not detected on runner';

  const agySummaryChip =
    agyInfo && selectedInfo?.id !== 'agy'
      ? `<div class="model-banner-metric">
           <span class="muted small">Connected agy default</span>
           <strong><code>${escapeHtml(agyDef || 'runner default')}</code></strong>
           <span class="muted small">${escapeHtml(agyInfo.installed ? formatDiscovery(agyInfo) : 'offline')}</span>
         </div>`
      : '';

  return `
    <div class="sec-card model-banner">
      <div class="sec-status-header">
        <div>
          <div class="sec-section-title">Connected Runner Defaults</div>
          <div class="muted small">
            Changes save to Postgres and take effect on the next claimed session without restarting runners.
          </div>
        </div>
        <span class="${badgeClass}">${escapeHtml(badgeText)}</span>
      </div>
      <div class="model-banner-grid">
        <div class="model-banner-metric">
          <span class="muted small">${escapeHtml(selectedInfo?.name || selectedHarnessId)} runner default</span>
          <strong><code>${escapeHtml(selectedDef || 'runner CLI default')}</code></strong>
          <span class="muted small">${escapeHtml(formatDiscovery(selectedInfo))}</span>
        </div>
        ${agySummaryChip}
        <div class="model-banner-metric">
          <span class="muted small">Workspace default harness</span>
          <strong><code>${escapeHtml(defaultHarness || 'agy')}</code></strong>
          <span class="muted small">${escapeHtml(`${installedCount} harness${installedCount === 1 ? '' : 'es'} detected`)}</span>
        </div>
      </div>
      <div class="model-precedence-bar muted small">
        <strong>Precedence:</strong>
        Per-dispatch override → Sticky per-chat preference → Per-project override → Per-action default → Global default → Runner default
      </div>
    </div>
  `;
}

export function renderHarnessTabsHtml(
  harnessesCatalog,
  draftByHarness = {},
  selectedHarnessId = 'agy',
  defaultHarness = 'agy'
) {
  const list = getHarnessList(harnessesCatalog);
  return list
    .map((h) => {
      const id = String(h.id || '').trim();
      if (!id) return '';
      const active = id === selectedHarnessId;
      const policy = draftByHarness[id] || createEmptyHarnessPolicy();
      const count = countHarnessPolicyOverrides(policy);
      const dot = h.installed ? '●' : '○';
      const defaultTag = id === defaultHarness ? ' ★' : '';
      const badge = count > 0 ? `<span class="model-tab-badge">${count}</span>` : '';
      return `
        <button
          type="button"
          class="model-harness-tab ${active ? 'active' : ''} ${h.installed ? 'is-installed' : ''}"
          data-model-harness="${escapeHtml(id)}"
          role="tab"
          aria-selected="${active ? 'true' : 'false'}"
        >
          <span class="model-tab-dot" aria-hidden="true">${dot}</span>
          <span>${escapeHtml(h.name || id)}${escapeHtml(defaultTag)}</span>
          ${badge}
        </button>
      `;
    })
    .join('');
}

export function renderModelSettingsFormHtml({
  harnessesCatalog,
  policy,
  projects = [],
  selectedHarnessId = 'agy',
  defaultHarness = 'agy',
} = {}) {
  const cleanDefault = String(defaultHarness || 'agy').trim().toLowerCase();
  const cleanHarness = String(selectedHarnessId || cleanDefault || 'agy').trim().toLowerCase();
  const effectivePolicy = policy || createEmptyHarnessPolicy();
  const harnessInfo = getHarnessInfo(harnessesCatalog, cleanHarness);
  const models = getModelsForHarness(harnessesCatalog, cleanHarness);
  const runnerDefault = getDefaultModelForHarness(harnessesCatalog, cleanHarness);
  const fastDefault = getFastModelForHarness(harnessesCatalog, cleanHarness) || (cleanHarness === 'agy' ? 'flash' : '');

  const globalInheritLabel = runnerDefault
    ? `Auto (runner default: ${formatShortId(runnerDefault)})`
    : 'Auto (runner default)';
  const effectiveGlobalShort = formatShortId(effectivePolicy.defaultModel || runnerDefault);
  const actionInheritLabel = effectiveGlobalShort
    ? `Inherit (${effectiveGlobalShort})`
    : 'Inherit (global / runner default)';

  const subagentExtraOptions =
    cleanHarness === 'agy'
      ? [
          { id: 'flash_lite', label: 'Flash Lite (flash_lite)' },
          { id: 'flash', label: 'Flash (flash)' },
          { id: 'pro', label: 'Pro (pro)' },
          { id: 'inherit', label: 'Inherit coordinator model (inherit)' },
        ]
      : [];
  const subagentInheritLabel =
    cleanHarness === 'agy'
      ? 'Auto (runner config / flash)'
      : fastDefault
        ? `Auto (fast: ${formatShortId(fastDefault)})`
        : 'Auto (harness fast default)';

  const actionEffortInheritLabel = effectivePolicy.defaultEffort
    ? `Effort: Inherit (${REASONING_EFFORT_LABELS[effectivePolicy.defaultEffort] || effectivePolicy.defaultEffort})`
    : 'Effort: Inherit (default)';

  const actionControlsHtml = MODEL_ACTION_ITEMS.map((item) => {
    const val = effectivePolicy.byAction?.[item.key] || '';
    const effortVal = effectivePolicy.effortByAction?.[item.key] || '';
    return `
      <div class="field model-action-field">
        <span class="model-field-head">
          <span>${escapeHtml(item.label)}</span>
          <span class="muted small">${escapeHtml(item.hint)}</span>
        </span>
        <div class="model-action-control-pair">
          <select class="select-sm" data-model-action="${escapeHtml(item.key)}" aria-label="${escapeHtml(`${item.label} model for ${cleanHarness}`)}">
            ${renderModelOptionsHtml(models, { selected: val, inheritLabel: actionInheritLabel })}
          </select>
          <select class="select-sm model-effort-select" data-effort-action="${escapeHtml(item.key)}" aria-label="${escapeHtml(`${item.label} reasoning effort for ${cleanHarness}`)}">
            ${renderEffortOptionsHtml({ selected: effortVal, inheritLabel: actionEffortInheritLabel })}
          </select>
        </div>
      </div>
    `;
  }).join('');

  const sortedProjects = [...(Array.isArray(projects) ? projects : [])].sort((a, b) => {
    if (a.slug === 'general') return 1;
    if (b.slug === 'general') return -1;
    return String(a.name || a.slug).localeCompare(String(b.name || b.slug));
  });

  const projectRowsHtml =
    sortedProjects.length === 0
      ? '<p class="muted small">No projects configured yet.</p>'
      : sortedProjects
          .map((proj) => {
            const slug = String(proj.slug || '').trim();
            if (!slug) return '';
            const val = effectivePolicy.byProject?.[slug] || '';
            const effortVal = effectivePolicy.effortByProject?.[slug] || '';
            const projLegacyHarness = String(proj.default_harness || '').trim().toLowerCase();
            const projLegacyModel =
              proj.default_model &&
              (projLegacyHarness
                ? projLegacyHarness === cleanHarness
                : cleanHarness === cleanDefault)
                ? proj.default_model
                : '';
            const inheritLabel = projLegacyModel
              ? `Inherit (project default: ${formatShortId(projLegacyModel)})`
              : 'Inherit (per-action / global)';
            return `
              <div class="model-project-row">
                <div class="model-project-info">
                  <span class="model-project-name">${escapeHtml(proj.name || slug)}</span>
                  <span class="muted small"><code>${escapeHtml(slug)}</code></span>
                </div>
                <div class="model-project-controls">
                  <select
                    class="select-sm model-project-select"
                    data-model-project="${escapeHtml(slug)}"
                    aria-label="${escapeHtml(`Model override for project ${proj.name || slug}`)}"
                  >
                    ${renderModelOptionsHtml(models, { selected: val, inheritLabel })}
                  </select>
                  <select
                    class="select-sm model-effort-select"
                    data-effort-project="${escapeHtml(slug)}"
                    aria-label="${escapeHtml(`Reasoning effort override for project ${proj.name || slug}`)}"
                  >
                    ${renderEffortOptionsHtml({ selected: effortVal, inheritLabel: 'Effort: Inherit' })}
                  </select>
                </div>
              </div>
            `;
          })
          .join('');

  return `
    <div class="sec-card">
      <div class="sec-card-title">Global Default Model &amp; Reasoning Effort · ${escapeHtml(harnessInfo?.name || cleanHarness)}</div>
      <p class="muted small">
        Used whenever no per-dispatch, sticky per-chat, per-project, or per-action override is set for <code>${escapeHtml(cleanHarness)}</code>.
      </p>
      <div class="model-action-grid">
        <label class="field">
          <span>Global Default Model</span>
          <select id="modelPolicyDefaultSelect" class="select-sm" aria-label="Global default model">
            ${renderModelOptionsHtml(models, {
              selected: effectivePolicy.defaultModel,
              inheritLabel: globalInheritLabel,
            })}
          </select>
        </label>
        <label class="field">
          <span>Global Default Reasoning Effort</span>
          <select id="modelPolicyDefaultEffortSelect" class="select-sm" aria-label="Global default reasoning effort">
            ${renderEffortOptionsHtml({
              selected: effectivePolicy.defaultEffort,
              inheritLabel: 'Auto (runner default)',
            })}
          </select>
        </label>
      </div>
    </div>

    <div class="sec-card">
      <div class="sec-card-title">Per-Action Defaults</div>
      <p class="muted small">
        Assign fast models to lightweight turns (e.g. Plan / Agent Chat) and stronger models to Work or Orchestrate.
      </p>
      <div class="model-action-grid">
        ${actionControlsHtml}
      </div>
    </div>

    <div class="sec-card">
      <div class="sec-card-title">Orchestrator Sub-Agent Models (Zero-Restart)</div>
      <p class="muted small">
        Delivered to host runners on every session claim for Stage 1 Exploration and Stage 3 Independent Code Review.
      </p>
      <div class="model-action-grid">
        <label class="field model-action-field">
          <span class="model-field-head">
            <span>Research / Explore Model</span>
            <span class="muted small">Stage 1 read-only explorer</span>
          </span>
          <select id="modelPolicyResearchSelect" class="select-sm" aria-label="Orchestrator research sub-agent model">
            ${renderModelOptionsHtml(models, {
              selected: effectivePolicy.researchModel,
              inheritLabel: subagentInheritLabel,
              extraOptions: subagentExtraOptions,
            })}
          </select>
        </label>
        <label class="field model-action-field">
          <span class="model-field-head">
            <span>Review Sub-Agent Model</span>
            <span class="muted small">Stage 3 independent reviewer</span>
          </span>
          <select id="modelPolicyReviewSelect" class="select-sm" aria-label="Orchestrator review sub-agent model">
            ${renderModelOptionsHtml(models, {
              selected: effectivePolicy.reviewModel,
              inheritLabel: subagentInheritLabel,
              extraOptions: subagentExtraOptions,
            })}
          </select>
        </label>
      </div>
    </div>

    <div class="sec-card">
      <div class="sec-card-title">Per-Project Model Overrides (Optional)</div>
      <p class="muted small">
        Override per-action and global defaults for specific repositories on <code>${escapeHtml(cleanHarness)}</code>.
      </p>
      <div class="model-project-list">
        ${projectRowsHtml}
      </div>
    </div>
  `;
}

export function createModelSettingsController({
  api,
  getState,
  onSettingsUpdated,
  openModal,
  closeModal,
  showToast,
}) {
  let selectedHarness = 'agy';
  let draftByHarness = {};
  let dirty = false;
  let saving = false;

  const el = (id) => document.getElementById(id);

  const getDefaultHarness = () => {
    const st = getState();
    return st.harnessSettings?.defaultHarness || st.harnesses?.defaultHarness || 'agy';
  };

  const hydrateDraftFromState = () => {
    const st = getState();
    const defHarness = getDefaultHarness();
    const list = getHarnessList(st.harnesses);
    const next = {};
    for (const h of list) {
      if (!h?.id) continue;
      next[h.id] = getHarnessModelPolicy(st.modelSettings, h.id, defHarness);
    }
    for (const hid of Object.keys(st.modelSettings?.byHarness || {})) {
      if (!next[hid]) {
        next[hid] = getHarnessModelPolicy(st.modelSettings, hid, defHarness);
      }
    }
    draftByHarness = next;
    dirty = false;
  };

  const captureCurrentFormIntoDraft = () => {
    const formBody = el('modelSettingsFormBody');
    if (!formBody || !selectedHarness) return;
    const next = createEmptyHarnessPolicy();

    const defaultSel = el('modelPolicyDefaultSelect');
    if (defaultSel) next.defaultModel = String(defaultSel.value || '').trim();

    const defaultEffortSel = el('modelPolicyDefaultEffortSelect');
    if (defaultEffortSel) next.defaultEffort = normalizeUiEffort(defaultEffortSel.value || '');

    const researchSel = el('modelPolicyResearchSelect');
    if (researchSel) next.researchModel = String(researchSel.value || '').trim();

    const reviewSel = el('modelPolicyReviewSelect');
    if (reviewSel) next.reviewModel = String(reviewSel.value || '').trim();

    for (const sel of formBody.querySelectorAll('select[data-model-action]')) {
      const actionKey = sel.dataset.modelAction;
      if (actionKey && Object.prototype.hasOwnProperty.call(next.byAction, actionKey)) {
        next.byAction[actionKey] = String(sel.value || '').trim();
      }
    }

    for (const sel of formBody.querySelectorAll('select[data-effort-action]')) {
      const actionKey = sel.dataset.effortAction;
      if (actionKey && Object.prototype.hasOwnProperty.call(next.effortByAction, actionKey)) {
        next.effortByAction[actionKey] = normalizeUiEffort(sel.value || '');
      }
    }

    for (const sel of formBody.querySelectorAll('select[data-model-project]')) {
      const slug = sel.dataset.modelProject;
      const val = String(sel.value || '').trim();
      if (slug && val) next.byProject[slug] = val;
    }

    for (const sel of formBody.querySelectorAll('select[data-effort-project]')) {
      const slug = sel.dataset.effortProject;
      const val = normalizeUiEffort(sel.value || '');
      if (slug && val) next.effortByProject[slug] = val;
    }

    draftByHarness[selectedHarness] = next;
  };

  const setStatus = (text = '', isError = false) => {
    const statusEl = el('modelSettingsStatus');
    if (!statusEl) return;
    statusEl.textContent = text;
    statusEl.classList.toggle('is-error', Boolean(isError));
  };

  const render = () => {
    const st = getState();
    const defHarness = getDefaultHarness();
    const bannerSlot = el('modelRunnerDefaultsBanner');
    const tabsSlot = el('modelSettingsHarnessTabs');
    const formSlot = el('modelSettingsFormBody');
    if (!bannerSlot || !tabsSlot || !formSlot) return;

    const list = getHarnessList(st.harnesses);
    if (!list.some((h) => h.id === selectedHarness)) {
      selectedHarness = defHarness;
    }

    bannerSlot.innerHTML = renderRunnerDefaultsBannerHtml(
      st.harnesses,
      selectedHarness,
      defHarness
    );
    tabsSlot.innerHTML = renderHarnessTabsHtml(
      st.harnesses,
      draftByHarness,
      selectedHarness,
      defHarness
    );
    formSlot.innerHTML = renderModelSettingsFormHtml({
      harnessesCatalog: st.harnesses,
      policy: draftByHarness[selectedHarness] || createEmptyHarnessPolicy(),
      projects: st.projects || [],
      selectedHarnessId: selectedHarness,
      defaultHarness: defHarness,
    });
  };

  const open = async ({ harness = '' } = {}) => {
    setStatus('');
    const defHarness = getDefaultHarness();
    selectedHarness = String(harness || defHarness || 'agy').trim().toLowerCase() || 'agy';
    hydrateDraftFromState();
    render();
    openModal('modelSettingsModal');

    try {
      const res = await api.getModelSettings();
      if (res?.modelSettings) {
        onSettingsUpdated?.({
          modelSettings: res.modelSettings,
          harnesses: res.harnesses || null,
        });
        if (!dirty) {
          hydrateDraftFromState();
          render();
        }
      }
    } catch (err) {
      setStatus(err.message || 'Could not refresh live model settings.', true);
    }
  };

  const syncFromState = () => {
    const modal = el('modelSettingsModal');
    if (!modal || modal.classList.contains('hidden')) return;
    if (!dirty && !saving) {
      hydrateDraftFromState();
      render();
    }
  };

  const handleSave = async () => {
    if (saving) return;
    captureCurrentFormIntoDraft();
    saving = true;
    setStatus('Saving model policy…');
    const saveBtn = el('btnSaveModelSettings');
    if (saveBtn) saveBtn.disabled = true;

    try {
      const payload = {
        byHarness: draftByHarness,
        replaceByProject: true,
      };
      const res = await api.updateModelSettings(payload);
      if (res?.modelSettings) {
        onSettingsUpdated?.({ modelSettings: res.modelSettings });
      }
      dirty = false;
      hydrateDraftFromState();
      render();
      setStatus('Saved. Active immediately on next session claim.');
      showToast('Model policy saved', 'success');
    } catch (err) {
      setStatus(err.message || 'Failed to save model policy.', true);
      showToast(err.message || 'Failed to save model policy', 'error');
    } finally {
      saving = false;
      if (saveBtn) saveBtn.disabled = false;
    }
  };

  const bind = () => {
    el('modelSettingsHarnessTabs')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-model-harness]');
      if (!btn) return;
      const nextHarness = btn.dataset.modelHarness;
      if (!nextHarness || nextHarness === selectedHarness) return;
      captureCurrentFormIntoDraft();
      selectedHarness = nextHarness;
      setStatus('');
      render();
    });

    el('modelSettingsFormBody')?.addEventListener('change', (e) => {
      if (e.target.tagName !== 'SELECT') return;
      captureCurrentFormIntoDraft();
      dirty = true;
      setStatus('Unsaved changes');
      // Re-render tabs so override count pill updates live; also re-render action inherit labels if global defaults changed
      if (e.target.id === 'modelPolicyDefaultSelect' || e.target.id === 'modelPolicyDefaultEffortSelect') {
        render();
      } else {
        const st = getState();
        const tabsSlot = el('modelSettingsHarnessTabs');
        if (tabsSlot) {
          tabsSlot.innerHTML = renderHarnessTabsHtml(
            st.harnesses,
            draftByHarness,
            selectedHarness,
            getDefaultHarness()
          );
        }
      }
    });

    el('btnResetModelHarness')?.addEventListener('click', () => {
      draftByHarness[selectedHarness] = createEmptyHarnessPolicy();
      dirty = true;
      setStatus(`Cleared overrides for ${selectedHarness} — click Save Model Policy to apply.`);
      render();
    });

    el('btnSaveModelSettings')?.addEventListener('click', () => {
      handleSave();
    });

    el('modelSettingsModal')?.addEventListener('click', (e) => {
      if (e.target === el('modelSettingsModal')) {
        closeModal('modelSettingsModal');
      }
    });
  };

  return {
    open,
    syncFromState,
    bind,
  };
}

/**
 * Harness & Model Picker Helpers for Handoff v2 Web UI.
 * Keeps harness catalog lookup, fallback defaults, resume commands,
 * and select rendering modular outside public/js/app.js.
 */

export const FALLBACK_HARNESSES = [
  {
    id: 'agy',
    name: 'Antigravity (agy)',
    installed: false,
    authenticated: false,
    defaultModel: 'pro',
    fastModel: 'flash',
    models: [
      { id: 'pro', name: 'Pro (High)', tier: 'pro', isDefault: true },
      { id: 'flash', name: 'Flash (Fast)', tier: 'fast', isFast: true },
      { id: 'flash_lite', name: 'Flash Lite', tier: 'fast', isFast: true },
    ],
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    installed: false,
    authenticated: false,
    defaultModel: 'google/gemini-2.5-pro',
    fastModel: 'google/gemini-2.5-flash',
    models: [
      { id: 'google/gemini-2.5-pro', name: 'Gemini 2.5 Pro (Google)', tier: 'pro', isDefault: true },
      { id: 'google/gemini-2.5-flash', name: 'Gemini 2.5 Flash (Google)', tier: 'fast', isFast: true },
      { id: 'google/gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash Lite (Google)', tier: 'fast', isFast: true },
    ],
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    installed: false,
    authenticated: false,
    defaultModel: 'gemini-2.5-pro',
    fastModel: 'gemini-2.5-flash',
    models: [
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', tier: 'pro', isDefault: true },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', tier: 'fast', isFast: true },
      { id: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash Lite', tier: 'fast', isFast: true },
    ],
  },
  {
    id: 'claude',
    name: 'Claude Code',
    installed: false,
    authenticated: false,
    defaultModel: 'claude-sonnet-4-5',
    fastModel: 'claude-haiku-4-5',
    models: [
      { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', tier: 'pro', isDefault: true },
      { id: 'claude-opus-4-1', name: 'Claude Opus 4.1', tier: 'pro' },
      { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', tier: 'fast', isFast: true },
    ],
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    installed: false,
    authenticated: false,
    defaultModel: 'gpt-5.3-codex',
    fastModel: 'gpt-5.1-codex-mini',
    models: [
      { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex', tier: 'pro', isDefault: true },
      { id: 'gpt-5.2-codex', name: 'GPT-5.2 Codex', tier: 'pro' },
      { id: 'gpt-5.1-codex-mini', name: 'GPT-5.1 Codex Mini', tier: 'fast', isFast: true },
      { id: 'o4-mini', name: 'o4-mini', tier: 'fast', isFast: true },
    ],
  },
];

export function getHarnessList(harnessesCatalog) {
  const list = harnessesCatalog?.harnesses;
  return Array.isArray(list) && list.length > 0 ? list : FALLBACK_HARNESSES;
}

export function getHarnessInfo(harnessesCatalog, harnessId) {
  const target = String(harnessId || '').trim().toLowerCase();
  const list = getHarnessList(harnessesCatalog);
  return list.find((h) => h.id === target) || list[0];
}

export function getModelsForHarness(harnessesCatalog, harnessId) {
  const info = getHarnessInfo(harnessesCatalog, harnessId);
  return Array.isArray(info?.models) ? info.models : [];
}

export function getFastModelForHarness(harnessesCatalog, harnessId) {
  const info = getHarnessInfo(harnessesCatalog, harnessId);
  if (info?.fastModel) return info.fastModel;
  const models = getModelsForHarness(harnessesCatalog, harnessId);
  const fast = models.find(
    (m) =>
      m.isFast ||
      m.tier === 'fast' ||
      /(?:^|[-_/])(flash|lite|mini|haiku)(?:$|[-_/\d])/i.test(m.id)
  );
  return fast?.id || (info?.id === 'agy' ? 'flash' : '');
}

export function getDefaultModelForHarness(harnessesCatalog, harnessId) {
  const info = getHarnessInfo(harnessesCatalog, harnessId);
  if (info?.defaultModel) return String(info.defaultModel).trim();
  const models = getModelsForHarness(harnessesCatalog, harnessId);
  const def = models.find((m) => m.isDefault);
  return def?.id || '';
}

export const REASONING_EFFORT_OPTIONS = [
  { id: 'none', label: 'None', short: 'none' },
  { id: 'low', label: 'Low', short: 'low' },
  { id: 'medium', label: 'Medium', short: 'med' },
  { id: 'high', label: 'High', short: 'high' },
  { id: 'xhigh', label: 'Extra High', short: 'xhigh' },
  { id: 'max', label: 'Max', short: 'max' },
];

export const REASONING_EFFORT_LABELS = Object.fromEntries(
  REASONING_EFFORT_OPTIONS.map((o) => [o.id, o.label])
);

export function normalizeUiEffort(value) {
  const clean = String(value || '').trim().toLowerCase();
  if (!clean || clean === 'auto' || clean === 'default' || clean === 'inherit') return '';
  if (clean === 'extra-high' || clean === 'extra_high' || clean === 'extrahigh') return 'xhigh';
  return REASONING_EFFORT_OPTIONS.some((o) => o.id === clean) ? clean : '';
}

export function formatEffortBadge(effort) {
  const clean = normalizeUiEffort(effort);
  if (!clean) return '';
  return clean;
}

export function formatAutoEffortLabel(effectiveEffort = '', prefix = 'Auto') {
  const clean = normalizeUiEffort(effectiveEffort);
  if (clean) {
    return `${prefix} (${REASONING_EFFORT_LABELS[clean] || clean})`;
  }
  return `${prefix} (default)`;
}

export function renderDispatchEffortOptionsHtml({
  selected = '',
  defaultEffort = '',
  escapeHtml = defaultEscapeHtml,
} = {}) {
  const cleanSelected = normalizeUiEffort(selected);
  const autoLabel = formatAutoEffortLabel(defaultEffort, 'Effort: Auto');
  const opts = [
    `<option value="" ${!cleanSelected ? 'selected' : ''}>${escapeHtml(autoLabel)}</option>`,
  ];
  for (const opt of REASONING_EFFORT_OPTIONS) {
    const isSel = cleanSelected === opt.id;
    opts.push(
      `<option value="${escapeHtml(opt.id)}" ${isSel ? 'selected' : ''}>${escapeHtml(`Effort: ${opt.label}`)}</option>`
    );
  }
  return opts.join('');
}

export function populateEffortSelect(
  selectEl,
  { selected = '', defaultLabel = 'Auto (default)' } = {}
) {
  if (!selectEl) return;
  const cleanSelected = normalizeUiEffort(selected);
  const frag = document.createDocumentFragment();
  const defOpt = document.createElement('option');
  defOpt.value = '';
  defOpt.textContent = defaultLabel;
  frag.appendChild(defOpt);

  for (const opt of REASONING_EFFORT_OPTIONS) {
    const el = document.createElement('option');
    el.value = opt.id;
    el.textContent = `${opt.label} (${opt.id})`;
    frag.appendChild(el);
  }
  selectEl.innerHTML = '';
  selectEl.appendChild(frag);
  selectEl.value = cleanSelected || '';
}

export function formatAutoModelLabel(harnessesCatalog, harnessId, prefix = 'Auto') {
  const defModel = getDefaultModelForHarness(harnessesCatalog, harnessId);
  if (defModel) {
    const slashIdx = defModel.lastIndexOf('/');
    const shortName =
      slashIdx >= 0 && slashIdx < defModel.length - 1 ? defModel.slice(slashIdx + 1) : defModel;
    return `${prefix} (${shortName})`;
  }
  return `${prefix} (runner default)`;
}

function defaultEscapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Pure HTML builder for inline Dispatch Approval harness <option> list (strictly CSP-safe, zero DOM deps).
 */
export function renderDispatchHarnessOptionsHtml(
  harnessesCatalog,
  { selected = '', escapeHtml = defaultEscapeHtml } = {}
) {
  const list = getHarnessList(harnessesCatalog);
  const cleanSelected = String(selected || '').trim();
  const defaultHarness = String(harnessesCatalog?.defaultHarness || list[0]?.id || 'agy').trim();
  const opts = [
    `<option value="" ${!cleanSelected ? 'selected' : ''}>${escapeHtml(`Auto (${defaultHarness})`)}</option>`,
  ];
  let matched = !cleanSelected;
  for (const h of list) {
    const id = String(h.id || '').trim();
    if (!id) continue;
    const isSel = cleanSelected && id.toLowerCase() === cleanSelected.toLowerCase();
    if (isSel) matched = true;
    const dot = h.installed ? '● ' : '○ ';
    const label = `${dot}${h.name || id}`;
    opts.push(
      `<option value="${escapeHtml(id)}" ${isSel ? 'selected' : ''}>${escapeHtml(label)}</option>`
    );
  }
  if (cleanSelected && !matched) {
    opts.push(
      `<option value="${escapeHtml(cleanSelected)}" selected>${escapeHtml(cleanSelected)}</option>`
    );
  }
  return opts.join('');
}

/**
 * Pure HTML builder for inline Dispatch Approval model <option> list (strictly CSP-safe, zero DOM deps).
 */
export function renderDispatchModelOptionsHtml(
  harnessesCatalog,
  harnessId = '',
  { selected = '', escapeHtml = defaultEscapeHtml } = {}
) {
  const effectiveHarness = String(harnessId || harnessesCatalog?.defaultHarness || 'agy').trim();
  const models = getModelsForHarness(harnessesCatalog, effectiveHarness);
  const cleanSelected = String(selected || '').trim();
  const autoLabel = formatAutoModelLabel(harnessesCatalog, effectiveHarness, 'Auto');
  const opts = [
    `<option value="" ${!cleanSelected ? 'selected' : ''}>${escapeHtml(autoLabel)}</option>`,
  ];
  let matched = !cleanSelected;
  for (const m of models) {
    const id = String(m.id || '').trim();
    if (!id) continue;
    const isSel = cleanSelected && id === cleanSelected;
    if (isSel) matched = true;
    const label = m.name && m.name !== id ? `${m.name} (${id})` : id;
    opts.push(
      `<option value="${escapeHtml(id)}" ${isSel ? 'selected' : ''}>${escapeHtml(label)}</option>`
    );
  }
  if (cleanSelected && !matched) {
    opts.push(
      `<option value="${escapeHtml(cleanSelected)}" selected>${escapeHtml(cleanSelected)}</option>`
    );
  }
  return opts.join('');
}

export function buildResumeCommand(harnessId, sessionId) {
  const id = String(sessionId || '').trim();
  if (!id) return '';
  const h = String(harnessId || 'agy').trim().toLowerCase();
  if (h === 'opencode') return `opencode -s ${id}`;
  if (h === 'gemini') return `gemini --resume ${id}`;
  if (h === 'claude') return `claude --resume ${id}`;
  if (h === 'codex') return `codex resume ${id}`;
  if (h === 'agy') return `agy --resume ${id}`;
  return `${h} --resume ${id}`;
}

/**
 * Determine initial harness + model + reasoning effort selection when opening an item or project agent drawer.
 * Honors sticky per-chat/agent channel preferences (`chat_pref_harness`, `chat_model`, `chat_effort`) first.
 */
export function resolveInitialChatSelection({
  item = null,
  sessions = [],
  project = null,
  harnessSettings = null,
  modelSettings = null,
  harnessesCatalog = null,
} = {}) {
  const latestCoord = (Array.isArray(sessions) ? sessions : []).find((s) => !s.parent_session_id);
  const stickyHarness = String(item?.chat_pref_harness || '').trim().toLowerCase();
  const stickyModel = String(item?.chat_model || '').trim();
  const stickyEffort = normalizeUiEffort(item?.chat_effort || '');

  const harness =
    stickyHarness ||
    latestCoord?.harness ||
    item?.chat_harness ||
    project?.default_harness ||
    harnessSettings?.defaultHarness ||
    harnessesCatalog?.defaultHarness ||
    'agy';

  const stickyMatchesHarness = !stickyHarness || stickyHarness === harness;
  let model = '';
  const latestWasExplicit =
    latestCoord &&
    latestCoord.harness === harness &&
    latestCoord.model &&
    (!latestCoord.metadata?.model_source || latestCoord.metadata.model_source === 'dispatch');
  if (stickyModel && stickyMatchesHarness) {
    model = stickyModel;
  } else if (latestWasExplicit) {
    model = latestCoord.model;
  } else if (
    !modelSettings &&
    project?.default_model &&
    (!project.default_harness || project.default_harness === harness)
  ) {
    model = project.default_model;
  } else if (
    !modelSettings &&
    harnessSettings?.defaultModel &&
    (!harnessSettings.defaultHarness || harnessSettings.defaultHarness === harness)
  ) {
    model = harnessSettings.defaultModel;
  }

  let effort = '';
  const latestEffortExplicit =
    latestCoord &&
    latestCoord.harness === harness &&
    normalizeUiEffort(latestCoord.reasoning_effort) &&
    latestCoord.metadata?.effort_source === 'dispatch';
  if (stickyEffort && stickyMatchesHarness) {
    effort = stickyEffort;
  } else if (latestEffortExplicit) {
    effort = normalizeUiEffort(latestCoord.reasoning_effort);
  }

  const isSticky = Boolean((stickyModel || stickyEffort) && stickyMatchesHarness);
  return {
    harness,
    model,
    ...(effort ? { effort } : {}),
    ...(isSticky ? { isSticky: true } : {}),
  };
}

/**
 * Populate a <select> with available harnesses.
 */
export function populateHarnessSelect(
  selectEl,
  harnessesCatalog,
  { selected = '', includeInherit = false, inheritLabel = 'Workspace default' } = {}
) {
  if (!selectEl) return;
  const list = getHarnessList(harnessesCatalog);
  const frag = document.createDocumentFragment();

  if (includeInherit) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = inheritLabel;
    frag.appendChild(opt);
  }

  for (const h of list) {
    const opt = document.createElement('option');
    opt.value = h.id;
    const statusDot = h.installed ? '● ' : '○ ';
    const suffix = h.installed ? (h.authenticated ? '' : ' (auth needed)') : ' (not detected)';
    opt.textContent = `${statusDot}${h.name || h.id}${suffix}`;
    frag.appendChild(opt);
  }

  selectEl.innerHTML = '';
  selectEl.appendChild(frag);
  if (selected && list.some((h) => h.id === selected)) {
    selectEl.value = selected;
  } else if (includeInherit && !selected) {
    selectEl.value = '';
  } else if (list.length > 0) {
    selectEl.value = list[0].id;
  }
}

/**
 * Populate a <select> with models for a given harness.
 */
export function populateModelSelect(
  selectEl,
  harnessesCatalog,
  harnessId,
  { selected = '', defaultLabel = 'Auto' } = {}
) {
  if (!selectEl) return;
  const effectiveHarness = harnessId || harnessesCatalog?.defaultHarness || 'agy';
  const models = getModelsForHarness(harnessesCatalog, effectiveHarness);
  const frag = document.createDocumentFragment();

  const defOpt = document.createElement('option');
  defOpt.value = '';
  const shouldEnrichDefault =
    defaultLabel === 'Auto' ||
    defaultLabel === 'Harness default' ||
    defaultLabel === 'Default model';
  defOpt.textContent = shouldEnrichDefault
    ? formatAutoModelLabel(harnessesCatalog, effectiveHarness, defaultLabel === 'Default model' ? 'Default' : 'Auto')
    : defaultLabel;
  frag.appendChild(defOpt);

  let foundSelected = !selected;
  for (const m of models) {
    const opt = document.createElement('option');
    opt.value = m.id;
    opt.textContent = m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id;
    if (m.id === selected) foundSelected = true;
    frag.appendChild(opt);
  }

  if (selected && !foundSelected) {
    const customOpt = document.createElement('option');
    customOpt.value = selected;
    customOpt.textContent = selected;
    frag.appendChild(customOpt);
  }

  selectEl.innerHTML = '';
  selectEl.appendChild(frag);
  selectEl.value = selected || '';
}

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
    defaultModel: 'gemini-4-neon',
    fastModel: 'gemini-helium',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
    models: [
      {
        id: 'gemini-4-neon',
        name: 'Gemini Neon',
        tier: 'pro',
        hint: 'Flagship balanced',
        description: 'Balanced flagship for coding, planning, and everyday work',
        isDefault: true,
      },
      {
        id: 'gemini-4-carbon',
        name: 'Gemini Carbon',
        tier: 'pro',
        hint: 'Deep reasoning',
        description: 'Deep reasoning for complex architecture, debugging, and hard problems',
      },
      {
        id: 'gemini-helium',
        name: 'Gemini Helium',
        tier: 'fast',
        hint: 'Fast workhorse',
        description: 'Fast workhorse for quick edits, research, and reviews',
        isFast: true,
      },
      {
        id: 'gemini-4-hydrogen',
        name: 'Gemini Hydrogen',
        tier: 'fast',
        hint: 'Fast light',
        description: 'Lightweight, ultra-fast model for simple lookups and summaries',
        isFast: true,
      },
      {
        id: 'gemini-pro-orchestrator-neon',
        name: 'Orchestrator (Neon)',
        tier: 'pro',
        hint: 'Planner + executor',
        description: 'Multi-step planning and execution on Gemini Neon',
      },
      {
        id: 'gemini-pro-orchestrator',
        name: 'Orchestrator (Carbon)',
        tier: 'pro',
        hint: 'Planner + executor',
        description: 'Multi-step planning and deep execution on Gemini Carbon',
      },
      {
        id: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
        tier: 'pro',
        hint: 'Deep reasoning',
        description: 'Deep reasoning for complex refactors, design, and critical reviews',
      },
      {
        id: 'claude-sonnet-5-5',
        name: 'Claude Sonnet 5.5',
        tier: 'pro',
        hint: 'Balanced coding',
        description: 'Balanced everyday software engineering, debugging, and iteration',
      },
    ],
  },
  {
    id: 'opencode',
    name: 'OpenCode',
    installed: false,
    authenticated: false,
    defaultModel: 'google/gemini-2.5-pro',
    fastModel: 'google/gemini-2.5-flash',
    supportedEfforts: ['low', 'medium', 'high'],
    models: [
      {
        id: 'google/gemini-2.5-pro',
        name: 'Gemini 2.5 Pro (Google)',
        tier: 'pro',
        hint: 'Deep reasoning',
        description: 'High-capability Gemini Pro for coding, planning, and long context',
        isDefault: true,
      },
      {
        id: 'google/gemini-2.5-flash',
        name: 'Gemini 2.5 Flash (Google)',
        tier: 'fast',
        hint: 'Fast workhorse',
        description: 'Fast, efficient model for quick turns, research, and reviews',
        isFast: true,
      },
      {
        id: 'google/gemini-2.5-flash-lite',
        name: 'Gemini 2.5 Flash Lite (Google)',
        tier: 'fast',
        hint: 'Fast light',
        description: 'Ultra-fast lightweight model for simple lookups and summaries',
        isFast: true,
      },
    ],
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    installed: false,
    authenticated: false,
    defaultModel: 'gemini-2.5-pro',
    fastModel: 'gemini-2.5-flash',
    supportedEfforts: ['low', 'medium', 'high'],
    models: [
      {
        id: 'gemini-2.5-pro',
        name: 'Gemini 2.5 Pro',
        tier: 'pro',
        hint: 'Deep reasoning',
        description: 'High-capability Gemini Pro for coding, planning, and long context',
        isDefault: true,
      },
      {
        id: 'gemini-2.5-flash',
        name: 'Gemini 2.5 Flash',
        tier: 'fast',
        hint: 'Fast workhorse',
        description: 'Fast, efficient model for quick turns, research, and reviews',
        isFast: true,
      },
      {
        id: 'gemini-2.5-flash-lite',
        name: 'Gemini 2.5 Flash Lite',
        tier: 'fast',
        hint: 'Fast light',
        description: 'Ultra-fast lightweight model for simple lookups and summaries',
        isFast: true,
      },
    ],
  },
  {
    id: 'claude',
    name: 'Claude Code',
    installed: false,
    authenticated: false,
    defaultModel: 'claude-sonnet-4-5',
    fastModel: 'claude-haiku-4-5',
    supportedEfforts: ['low', 'medium', 'high', 'max'],
    models: [
      {
        id: 'claude-sonnet-4-5',
        name: 'Claude Sonnet 4.5',
        tier: 'pro',
        hint: 'Balanced coding',
        description: 'Balanced everyday software engineering and multi-file edits',
        isDefault: true,
      },
      {
        id: 'claude-opus-4-1',
        name: 'Claude Opus 4.1',
        tier: 'pro',
        hint: 'Deep reasoning',
        description: 'Deep reasoning for complex refactors, design, and critical reviews',
      },
      {
        id: 'claude-haiku-4-5',
        name: 'Claude Haiku 4.5',
        tier: 'fast',
        hint: 'Fast light',
        description: 'Fast, low-latency model for quick edits and lookups',
        isFast: true,
      },
    ],
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    installed: false,
    authenticated: false,
    defaultModel: 'gpt-5.3-codex',
    fastModel: 'gpt-5.1-codex-mini',
    supportedEfforts: ['none', 'low', 'medium', 'high', 'xhigh'],
    models: [
      {
        id: 'gpt-5.3-codex',
        name: 'GPT-5.3 Codex',
        tier: 'pro',
        hint: 'Heavy coding',
        description: 'Heavy-duty autonomous coding, refactoring, and verification',
        isDefault: true,
      },
      {
        id: 'gpt-5.2-codex',
        name: 'GPT-5.2 Codex',
        tier: 'pro',
        hint: 'Heavy coding',
        description: 'Heavy-duty autonomous coding, refactoring, and verification',
      },
      {
        id: 'gpt-5.1-codex-mini',
        name: 'GPT-5.1 Codex Mini',
        tier: 'fast',
        hint: 'Fast coding',
        description: 'Fast, lightweight Codex model for routine edits and tests',
        isFast: true,
      },
      {
        id: 'o4-mini',
        name: 'o4-mini',
        tier: 'fast',
        hint: 'Fast reasoning',
        description: 'Fast reasoning model for targeted analysis and reviews',
        isFast: true,
      },
    ],
  },
];

const KNOWN_UI_MODEL_CAPABILITIES = {
  'gemini-4-neon': {
    displayName: 'Gemini Neon',
    hint: 'Flagship balanced',
    description: 'Balanced flagship for coding, planning, and everyday work',
  },
  'gemini-4-carbon': {
    displayName: 'Gemini Carbon',
    hint: 'Deep reasoning',
    description: 'Deep reasoning for complex architecture, debugging, and hard problems',
  },
  'gemini-helium': {
    displayName: 'Gemini Helium',
    hint: 'Fast workhorse',
    description: 'Fast workhorse for quick edits, research, and reviews',
  },
  'gemini-4-hydrogen': {
    displayName: 'Gemini Hydrogen',
    hint: 'Fast light',
    description: 'Lightweight, ultra-fast model for simple lookups and summaries',
  },
  'gemini-pro-orchestrator-neon': {
    displayName: 'Orchestrator (Neon)',
    hint: 'Planner + executor',
    description: 'Multi-step planning and execution on Gemini Neon',
  },
  'gemini-pro-orchestrator': {
    displayName: 'Orchestrator (Carbon)',
    hint: 'Planner + executor',
    description: 'Multi-step planning and deep execution on Gemini Carbon',
  },
  'claude-opus-5-5': {
    displayName: 'Claude Opus 5.5',
    hint: 'Deep reasoning',
    description: 'Deep reasoning for complex refactors, design, and critical reviews',
  },
  'claude-sonnet-5-5': {
    displayName: 'Claude Sonnet 5.5',
    hint: 'Balanced coding',
    description: 'Balanced everyday software engineering, debugging, and iteration',
  },
  pro: {
    displayName: 'Pro',
    hint: 'Flagship balanced',
    description: 'High-capability flagship model for coding and planning',
  },
  flash: {
    displayName: 'Flash',
    hint: 'Fast workhorse',
    description: 'Fast, cost-effective model for quick turns and exploration',
  },
  flash_lite: {
    displayName: 'Flash Lite',
    hint: 'Fast light',
    description: 'Lightweight, ultra-fast model for simple lookups and summaries',
  },
};

const UI_MODEL_CAPABILITY_PATTERNS = [
  {
    match: /(?:^|[-_/\s])orchestrator(?:$|[-_/\s])/i,
    hint: 'Planner + executor',
    description: 'Multi-step planning and autonomous execution',
  },
  {
    match: /(?:^|[-_/\s])carbon(?:$|[-_/\s])/i,
    hint: 'Deep reasoning',
    description: 'Deep reasoning for complex architecture and debugging',
  },
  {
    match: /(?:^|[-_/\s])neon(?:$|[-_/\s])/i,
    hint: 'Flagship balanced',
    description: 'Balanced flagship for coding, planning, and everyday work',
  },
  {
    match: /(?:^|[-_/\s])helium(?:$|[-_/\s])/i,
    hint: 'Fast workhorse',
    description: 'Fast workhorse for quick edits, research, and reviews',
  },
  {
    match: /(?:^|[-_/\s])hydrogen(?:$|[-_/\s])/i,
    hint: 'Fast light',
    description: 'Lightweight, ultra-fast model for simple lookups and summaries',
  },
  {
    match: /(?:^|[-_/\s])opus(?:$|[-_/\s\d])/i,
    hint: 'Deep reasoning',
    description: 'Deep reasoning for complex refactors, design, and critical reviews',
  },
  {
    match: /(?:^|[-_/\s])sonnet(?:$|[-_/\s\d])/i,
    hint: 'Balanced coding',
    description: 'Balanced everyday software engineering and multi-file edits',
  },
  {
    match: /(?:^|[-_/\s])haiku(?:$|[-_/\s\d])/i,
    hint: 'Fast light',
    description: 'Fast, low-latency model for quick edits and lookups',
  },
  {
    match: /codex[-_\s]?mini/i,
    hint: 'Fast coding',
    description: 'Fast, lightweight Codex model for routine edits and tests',
  },
  {
    match: /(?:^|[-_/\s])codex(?:$|[-_/\s\d])/i,
    hint: 'Heavy coding',
    description: 'Heavy-duty autonomous coding, refactoring, and verification',
  },
  {
    match: /(?:^|[-_/\s])o[34]-mini(?:$|[-_/\s])/i,
    hint: 'Fast reasoning',
    description: 'Fast reasoning model for targeted analysis and reviews',
  },
  {
    match: /(?:^|[-_/\s])o[134](?:$|[-_/\s])/i,
    hint: 'Deep reasoning',
    description: 'Deep multi-step reasoning for complex engineering problems',
  },
  {
    match: /flash[-_\s]?lite/i,
    hint: 'Fast light',
    description: 'Ultra-fast lightweight model for simple lookups and summaries',
  },
  {
    match: /(?:^|[-_/\s])flash(?:$|[-_/\s\d])/i,
    hint: 'Fast workhorse',
    description: 'Fast, efficient model for quick turns, research, and reviews',
  },
  {
    match: /gemini[-_.\s\d]*pro/i,
    hint: 'Deep reasoning',
    description: 'High-capability Gemini Pro for coding, planning, and long context',
  },
  {
    match: /(?:^|[-_/\s])gpt-(?:5|4\.1|4o)(?:$|[-_/\s])/i,
    hint: 'Balanced coding',
    description: 'General-purpose coding, planning, and explanation',
  },
];

/**
 * Resolve concise 2-3 word role hint and 1-line description for a model descriptor or slug.
 */
export function getModelCapabilityHint(modelOrId) {
  const isObj = modelOrId && typeof modelOrId === 'object';
  const rawId = String(isObj ? modelOrId.id || '' : modelOrId || '').trim();
  const rawName = String(isObj ? modelOrId.name || '' : '').trim();
  const explicitHint = String(isObj ? modelOrId.hint || '' : '').trim();
  const explicitDesc = String(isObj ? modelOrId.description || '' : '').trim();

  const lowerId = rawId.toLowerCase();
  const shortId = lowerId.includes('/') ? lowerId.slice(lowerId.lastIndexOf('/') + 1) : lowerId;
  const exact = KNOWN_UI_MODEL_CAPABILITIES[lowerId] || KNOWN_UI_MODEL_CAPABILITIES[shortId] || null;
  if (exact) {
    return {
      displayName: exact.displayName || '',
      hint: explicitHint || exact.hint || '',
      description: explicitDesc || exact.description || '',
    };
  }

  const probe = `${shortId} ${rawName.toLowerCase()}`.trim();
  for (const rule of UI_MODEL_CAPABILITY_PATTERNS) {
    if (rule.match.test(probe)) {
      return {
        displayName: '',
        hint: explicitHint || rule.hint,
        description: explicitDesc || rule.description,
      };
    }
  }
  return {
    displayName: '',
    hint: explicitHint,
    description: explicitDesc,
  };
}

/**
 * Clean human-readable display name for a model without duplicate raw ID suffixes.
 */
export function getModelDisplayName(modelOrId) {
  const isObj = modelOrId && typeof modelOrId === 'object';
  const id = String(isObj ? modelOrId.id || '' : modelOrId || '').trim();
  const rawName = String(isObj ? modelOrId.name || '' : '').trim();
  const cap = getModelCapabilityHint(modelOrId);

  if (rawName && rawName.toLowerCase() !== id.toLowerCase()) {
    // Strip trailing duplicate raw slug like "Gemini Neon (gemini-4-neon)"
    if (id) {
      const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const stripped = rawName.replace(new RegExp(`\\s*\\(${escapedId}\\)$`, 'i'), '').trim();
      if (stripped) return stripped;
    }
    return rawName;
  }
  if (cap.displayName) return cap.displayName;
  return id;
}

/**
 * Format a clean <option> label with an unobtrusive 2-3 word capability hint and no duplicate raw slug.
 */
export function formatModelOptionLabel(modelOrId, { includeHint = true } = {}) {
  const displayName = getModelDisplayName(modelOrId);
  if (!displayName) return '';
  if (!includeHint) return displayName;
  const { hint } = getModelCapabilityHint(modelOrId);
  if (!hint) return displayName;
  if (displayName.toLowerCase().includes(hint.toLowerCase())) return displayName;
  return `${displayName} — ${hint}`;
}

/**
 * Build a single muted 1-line capability description for the selected (or effective Auto) model.
 */
export function getSelectedModelCapabilityNote({
  harnessesCatalog = null,
  harnessId = 'agy',
  selectedModelId = '',
  autoModelId = '',
} = {}) {
  const models = getModelsForHarness(harnessesCatalog, harnessId);
  const cleanSelected = String(selectedModelId || '').trim();
  const targetId = cleanSelected || String(autoModelId || getDefaultModelForHarness(harnessesCatalog, harnessId) || '').trim();
  if (!targetId) return '';

  const matched =
    models.find((m) => String(m.id || '').toLowerCase() === targetId.toLowerCase()) || { id: targetId };
  const cap = getModelCapabilityHint(matched);
  const desc = cap.description || cap.hint || '';
  if (!desc) return '';
  if (!cleanSelected) {
    const label = getModelDisplayName(matched);
    return `${label} · ${desc}`;
  }
  return desc;
}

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
      /(?:^|[-_/])(flash|lite|mini|haiku|helium|hydrogen)(?:$|[-_/\d])/i.test(m.id)
  );
  return fast?.id || (info?.id === 'agy' ? 'gemini-helium' : '');
}

export function getDefaultModelForHarness(harnessesCatalog, harnessId) {
  const info = getHarnessInfo(harnessesCatalog, harnessId);
  if (info?.defaultModel) return String(info.defaultModel).trim();
  const models = getModelsForHarness(harnessesCatalog, harnessId);
  const def = models.find((m) => m.isDefault);
  return def?.id || '';
}

export const REASONING_EFFORT_OPTIONS = [
  { id: 'none', label: 'None', short: 'none', pill: 'None' },
  { id: 'low', label: 'Low', short: 'low', pill: 'Low' },
  { id: 'medium', label: 'Medium', short: 'med', pill: 'Med' },
  { id: 'high', label: 'High', short: 'high', pill: 'High' },
  { id: 'xhigh', label: 'Extra High', short: 'xhigh', pill: 'Extra' },
  { id: 'max', label: 'Max', short: 'max', pill: 'Max' },
];

export const REASONING_EFFORT_LABELS = Object.fromEntries(
  REASONING_EFFORT_OPTIONS.map((o) => [o.id, o.label])
);

export const EFFORT_PILL_LABELS = {
  '': 'Auto',
  ...Object.fromEntries(REASONING_EFFORT_OPTIONS.map((o) => [o.id, o.pill])),
};

export function normalizeUiEffort(value) {
  const clean = String(value || '').trim().toLowerCase();
  if (!clean || clean === 'auto' || clean === 'default' || clean === 'inherit') return '';
  if (clean === 'extra-high' || clean === 'extra_high' || clean === 'extrahigh' || clean === 'extra') {
    return 'xhigh';
  }
  return REASONING_EFFORT_OPTIONS.some((o) => o.id === clean) ? clean : '';
}

/**
 * Return the ordered reasoning effort levels supported by a harness (using live ACP/runner metadata
 * when available, falling back to built-in per-harness defaults).
 */
export function getSupportedEffortsForHarness(harnessesCatalog, harnessId) {
  const info = getHarnessInfo(harnessesCatalog, harnessId);
  const fallbackInfo =
    FALLBACK_HARNESSES.find((h) => h.id === String(harnessId || info?.id || '').toLowerCase()) || null;
  const raw =
    Array.isArray(info?.supportedEfforts) && info.supportedEfforts.length > 0
      ? info.supportedEfforts
      : Array.isArray(fallbackInfo?.supportedEfforts)
        ? fallbackInfo.supportedEfforts
        : ['low', 'medium', 'high'];
  const allowed = new Set(raw.map((v) => normalizeUiEffort(v)).filter(Boolean));
  return REASONING_EFFORT_OPTIONS.filter((o) => allowed.has(o.id)).map((o) => o.id);
}

/**
 * Render compact inline Effort pill buttons (strictly CSP-safe, zero inline event handlers)
 * scoped to the harness's supported effort levels (e.g. Auto / Low / Med / High / Extra for agy).
 */
export function renderEffortPillsHtml({
  supportedEfforts = null,
  selected = '',
  defaultEffort = '',
  escapeHtml = defaultEscapeHtml,
} = {}) {
  const cleanSelected = normalizeUiEffort(selected);
  const cleanDefault = normalizeUiEffort(defaultEffort);
  const levels = Array.isArray(supportedEfforts)
    ? REASONING_EFFORT_OPTIONS.filter((o) => supportedEfforts.includes(o.id)).map((o) => o.id)
    : REASONING_EFFORT_OPTIONS.map((o) => o.id);

  const ordered = ['', ...levels];
  if (cleanSelected && !ordered.includes(cleanSelected)) {
    ordered.push(cleanSelected);
  }

  return ordered
    .map((id) => {
      const isSelected = cleanSelected === id;
      const label = EFFORT_PILL_LABELS[id] || id;
      const title =
        id === ''
          ? cleanDefault
            ? `Auto (${REASONING_EFFORT_LABELS[cleanDefault] || cleanDefault})`
            : 'Auto (harness / policy default)'
          : REASONING_EFFORT_LABELS[id] || label;
      return `<button type="button" class="chat-effort-pill${isSelected ? ' active' : ''}" data-chat-effort="${escapeHtml(id)}" role="radio" aria-checked="${isSelected ? 'true' : 'false'}" title="${escapeHtml(title)}">${escapeHtml(label)}</button>`;
    })
    .join('');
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
  supportedEfforts = null,
  escapeHtml = defaultEscapeHtml,
} = {}) {
  const cleanSelected = normalizeUiEffort(selected);
  const autoLabel = formatAutoEffortLabel(defaultEffort, 'Effort: Auto');
  const opts = [
    `<option value="" ${!cleanSelected ? 'selected' : ''}>${escapeHtml(autoLabel)}</option>`,
  ];
  const allowed =
    Array.isArray(supportedEfforts) && supportedEfforts.length > 0
      ? new Set(supportedEfforts.map((v) => normalizeUiEffort(v)).filter(Boolean))
      : null;
  for (const opt of REASONING_EFFORT_OPTIONS) {
    if (allowed && !allowed.has(opt.id) && cleanSelected !== opt.id) continue;
    const isSel = cleanSelected === opt.id;
    opts.push(
      `<option value="${escapeHtml(opt.id)}" ${isSel ? 'selected' : ''}>${escapeHtml(`Effort: ${opt.label}`)}</option>`
    );
  }
  return opts.join('');
}

export function populateEffortSelect(
  selectEl,
  { selected = '', defaultLabel = 'Auto (default)', supportedEfforts = null } = {}
) {
  if (!selectEl) return;
  const cleanSelected = normalizeUiEffort(selected);
  const frag = document.createDocumentFragment();
  const defOpt = document.createElement('option');
  defOpt.value = '';
  defOpt.textContent = defaultLabel;
  frag.appendChild(defOpt);

  const allowed =
    Array.isArray(supportedEfforts) && supportedEfforts.length > 0
      ? new Set(supportedEfforts.map((v) => normalizeUiEffort(v)).filter(Boolean))
      : null;
  for (const opt of REASONING_EFFORT_OPTIONS) {
    if (allowed && !allowed.has(opt.id) && cleanSelected !== opt.id) continue;
    const el = document.createElement('option');
    el.value = opt.id;
    el.textContent = opt.label;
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
    const label = formatModelOptionLabel(m);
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
 * Filter harness list for compact composer UIs: hide uninstalled harnesses whenever at least
 * one harness is detected on a connected runner (always preserving an explicitly selected harness).
 */
export function getVisibleHarnessesForPicker(harnessesCatalog, { selected = '', hideUninstalled = false } = {}) {
  const list = getHarnessList(harnessesCatalog);
  if (!hideUninstalled) return list;
  const installed = list.filter((h) => h.installed);
  if (installed.length === 0) return list;
  const cleanSelected = String(selected || '').trim().toLowerCase();
  if (cleanSelected && !installed.some((h) => String(h.id || '').toLowerCase() === cleanSelected)) {
    const selectedEntry = list.find((h) => String(h.id || '').toLowerCase() === cleanSelected);
    if (selectedEntry) return [...installed, selectedEntry];
  }
  return installed;
}

/**
 * Populate a <select> with available harnesses.
 */
export function populateHarnessSelect(
  selectEl,
  harnessesCatalog,
  { selected = '', includeInherit = false, inheritLabel = 'Workspace default', hideUninstalled = false } = {}
) {
  if (!selectEl) return;
  const list = getVisibleHarnessesForPicker(harnessesCatalog, { selected, hideUninstalled });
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
    if (hideUninstalled && h.installed) {
      const suffix = h.authenticated ? '' : ' (auth needed)';
      opt.textContent = `${h.name || h.id}${suffix}`;
    } else {
      const statusDot = h.installed ? '● ' : '○ ';
      const suffix = h.installed ? (h.authenticated ? '' : ' (auth needed)') : ' (not detected)';
      opt.textContent = `${statusDot}${h.name || h.id}${suffix}`;
    }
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
    opt.textContent = formatModelOptionLabel(m);
    if (m.id === selected) foundSelected = true;
    frag.appendChild(opt);
  }

  if (selected && !foundSelected) {
    const customOpt = document.createElement('option');
    customOpt.value = selected;
    customOpt.textContent = formatModelOptionLabel(selected);
    frag.appendChild(customOpt);
  }

  selectEl.innerHTML = '';
  selectEl.appendChild(frag);
  selectEl.value = selected || '';
}

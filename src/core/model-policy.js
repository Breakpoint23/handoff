import { DEFAULT_HARNESS_ID, normalizeHarnessId } from './harnesses/base.js';

export const MODEL_ACTION_KEYS = [
  'message',
  'plan',
  'work',
  'orchestrate',
  'merge',
  'agent_chat',
];

export const MODEL_ACTION_LABELS = {
  message: 'Chat / Message',
  plan: 'Plan',
  work: 'Work',
  orchestrate: 'Orchestrate',
  merge: 'Merge',
  agent_chat: 'Agent Chat',
};

export const REASONING_EFFORT_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

export const REASONING_EFFORT_LABELS = {
  none: 'None',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
};

const EFFORT_ALIASES = {
  off: 'none',
  disabled: 'none',
  minimal: 'low',
  med: 'medium',
  normal: 'medium',
  extra_high: 'xhigh',
  'extra-high': 'xhigh',
  extrahigh: 'xhigh',
  very_high: 'xhigh',
  'very-high': 'xhigh',
  maximum: 'max',
};

const MAX_MODEL_ID_LEN = 160;

function cleanSlug(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function cleanModelId(value, { treatInheritAsEmpty = false } = {}) {
  if (value === null || value === undefined) return '';
  const trimmed = String(value).trim();
  if (!trimmed) return '';
  if (treatInheritAsEmpty && trimmed.toLowerCase() === 'inherit') return '';
  // Reject control characters that could break CLI argv or headers
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error('Model ID cannot contain control characters.');
  }
  if (trimmed.length > MAX_MODEL_ID_LEN) {
    throw new Error(`Model ID exceeds maximum length of ${MAX_MODEL_ID_LEN} characters.`);
  }
  return trimmed;
}

export function cleanReasoningEffort(value, { strict = false, allowInherit = true } = {}) {
  if (value === null || value === undefined) return '';
  const trimmed = String(value).trim();
  if (!trimmed) return '';
  if (/[\r\n\0]/.test(trimmed)) {
    if (strict) throw new Error('Reasoning effort cannot contain control characters.');
    return '';
  }
  const lower = trimmed.toLowerCase();
  if (allowInherit && (lower === 'auto' || lower === 'default' || lower === 'inherit')) {
    return '';
  }
  const canonical = EFFORT_ALIASES[lower] || lower;
  if (REASONING_EFFORT_LEVELS.includes(canonical)) {
    return canonical;
  }
  if (strict) {
    throw new Error(
      `Invalid reasoning effort "${value}". Valid levels: ${REASONING_EFFORT_LEVELS.join(', ')}`
    );
  }
  return '';
}

export function createEmptyActionMap() {
  return {
    message: '',
    plan: '',
    work: '',
    orchestrate: '',
    merge: '',
    agent_chat: '',
  };
}

function normalizeActionMap(raw, { strict = false } = {}) {
  const out = createEmptyActionMap();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim().toLowerCase();
    if (!MODEL_ACTION_KEYS.includes(key)) {
      if (strict) {
        throw new Error(
          `Invalid model policy action "${k}". Valid actions: ${MODEL_ACTION_KEYS.join(', ')}`
        );
      }
      continue;
    }
    out[key] = cleanModelId(v);
  }
  return out;
}

function normalizeProjectMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [slug, val] of Object.entries(raw)) {
    const clean = cleanSlug(slug);
    if (!clean) continue;
    const model = cleanModelId(val, { treatInheritAsEmpty: true });
    if (model) out[clean] = model;
  }
  return out;
}

function normalizeEffortActionMap(raw, { strict = false } = {}) {
  const out = createEmptyActionMap();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim().toLowerCase();
    if (!MODEL_ACTION_KEYS.includes(key)) {
      if (strict) {
        throw new Error(
          `Invalid model policy action "${k}". Valid actions: ${MODEL_ACTION_KEYS.join(', ')}`
        );
      }
      continue;
    }
    out[key] = cleanReasoningEffort(v, { strict });
  }
  return out;
}

function normalizeEffortProjectMap(raw, { strict = false } = {}) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [slug, val] of Object.entries(raw)) {
    const clean = cleanSlug(slug);
    if (!clean) continue;
    const effort = cleanReasoningEffort(val, { strict });
    if (effort) out[clean] = effort;
  }
  return out;
}

function normalizeHarnessPolicyEntry(raw = null, { strict = false } = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const orch = src.orchestrator && typeof src.orchestrator === 'object' ? src.orchestrator : {};
  const researchRaw =
    src.researchModel !== undefined
      ? src.researchModel
      : src.research_model !== undefined
        ? src.research_model
        : orch.researchModel !== undefined
          ? orch.researchModel
          : orch.research_model;
  const reviewRaw =
    src.reviewModel !== undefined
      ? src.reviewModel
      : src.review_model !== undefined
        ? src.review_model
        : orch.reviewModel !== undefined
          ? orch.reviewModel
          : orch.review_model;

  return {
    defaultModel: cleanModelId(src.defaultModel ?? src.default_model ?? ''),
    byAction: normalizeActionMap(src.byAction ?? src.by_action, { strict }),
    byProject: normalizeProjectMap(src.byProject ?? src.by_project),
    researchModel: cleanModelId(researchRaw ?? ''),
    reviewModel: cleanModelId(reviewRaw ?? ''),
    defaultEffort: cleanReasoningEffort(src.defaultEffort ?? src.default_effort ?? '', { strict }),
    effortByAction: normalizeEffortActionMap(src.effortByAction ?? src.effort_by_action, { strict }),
    effortByProject: normalizeEffortProjectMap(src.effortByProject ?? src.effort_by_project, { strict }),
  };
}

function isHarnessPolicyEmpty(entry) {
  if (!entry) return true;
  if (entry.defaultModel || entry.researchModel || entry.reviewModel || entry.defaultEffort) return false;
  if (Object.values(entry.byAction || {}).some(Boolean)) return false;
  if (Object.keys(entry.byProject || {}).length > 0) return false;
  if (Object.values(entry.effortByAction || {}).some(Boolean)) return false;
  if (Object.keys(entry.effortByProject || {}).length > 0) return false;
  return true;
}

export function createDefaultModelSettings() {
  return {
    defaultModel: '',
    byAction: createEmptyActionMap(),
    byProject: {},
    researchModel: '',
    reviewModel: '',
    defaultEffort: '',
    effortByAction: createEmptyActionMap(),
    effortByProject: {},
    byHarness: {},
  };
}

/**
 * Normalize persisted or incoming `model_settings` JSON into a canonical structure.
 */
export function normalizeModelSettings(raw = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return createDefaultModelSettings();
  }
  const top = normalizeHarnessPolicyEntry(raw);
  const byHarness = {};
  const rawByHarness = raw.byHarness ?? raw.by_harness;
  if (rawByHarness && typeof rawByHarness === 'object' && !Array.isArray(rawByHarness)) {
    for (const [hKey, hVal] of Object.entries(rawByHarness)) {
      const hid = normalizeHarnessId(hKey);
      if (!hid) continue;
      const norm = normalizeHarnessPolicyEntry(hVal);
      if (!isHarnessPolicyEmpty(norm)) {
        byHarness[hid] = norm;
      }
    }
  }
  const primaryHarness = normalizeHarnessId(raw.primaryHarness ?? raw.primary_harness ?? '');
  return {
    defaultModel: top.defaultModel,
    byAction: top.byAction,
    byProject: top.byProject,
    researchModel: top.researchModel,
    reviewModel: top.reviewModel,
    defaultEffort: top.defaultEffort,
    effortByAction: top.effortByAction,
    effortByProject: top.effortByProject,
    byHarness,
    ...(primaryHarness ? { primaryHarness } : {}),
  };
}

function mergeHarnessPolicyPatch(baseEntry, patch = {}, { replaceByProject = false } = {}) {
  const base = normalizeHarnessPolicyEntry(baseEntry);
  const next = {
    defaultModel: base.defaultModel,
    byAction: { ...base.byAction },
    byProject: { ...base.byProject },
    researchModel: base.researchModel,
    reviewModel: base.reviewModel,
    defaultEffort: base.defaultEffort,
    effortByAction: { ...base.effortByAction },
    effortByProject: { ...base.effortByProject },
  };

  if (patch.reset === true) {
    return normalizeHarnessPolicyEntry({});
  }

  const rawDefault =
    patch.defaultModel !== undefined
      ? patch.defaultModel
      : patch.default_model !== undefined
        ? patch.default_model
        : undefined;
  if (rawDefault !== undefined) {
    next.defaultModel = cleanModelId(rawDefault);
  }

  const rawDefaultEffort =
    patch.defaultEffort !== undefined
      ? patch.defaultEffort
      : patch.default_effort !== undefined
        ? patch.default_effort
        : undefined;
  if (rawDefaultEffort !== undefined) {
    next.defaultEffort = cleanReasoningEffort(rawDefaultEffort, { strict: true });
  }

  const rawByAction =
    patch.byAction !== undefined
      ? patch.byAction
      : patch.by_action !== undefined
        ? patch.by_action
        : undefined;
  if (rawByAction !== undefined) {
    if (!rawByAction || typeof rawByAction !== 'object' || Array.isArray(rawByAction)) {
      throw new Error('byAction must be an object mapping action keys to model IDs.');
    }
    for (const [k, v] of Object.entries(rawByAction)) {
      const key = String(k || '').trim().toLowerCase();
      if (!MODEL_ACTION_KEYS.includes(key)) {
        throw new Error(
          `Invalid model policy action "${k}". Valid actions: ${MODEL_ACTION_KEYS.join(', ')}`
        );
      }
      next.byAction[key] = cleanModelId(v);
    }
  }

  const rawEffortByAction =
    patch.effortByAction !== undefined
      ? patch.effortByAction
      : patch.effort_by_action !== undefined
        ? patch.effort_by_action
        : undefined;
  if (rawEffortByAction !== undefined) {
    if (!rawEffortByAction || typeof rawEffortByAction !== 'object' || Array.isArray(rawEffortByAction)) {
      throw new Error('effortByAction must be an object mapping action keys to reasoning effort levels.');
    }
    for (const [k, v] of Object.entries(rawEffortByAction)) {
      const key = String(k || '').trim().toLowerCase();
      if (!MODEL_ACTION_KEYS.includes(key)) {
        throw new Error(
          `Invalid model policy action "${k}". Valid actions: ${MODEL_ACTION_KEYS.join(', ')}`
        );
      }
      next.effortByAction[key] = cleanReasoningEffort(v, { strict: true });
    }
  }

  // Single-action convenience patch: { action: 'plan', model: 'flash', effort: 'low' }
  if (patch.action !== undefined && !patch.project) {
    const key = String(patch.action || '').trim().toLowerCase();
    if (!MODEL_ACTION_KEYS.includes(key)) {
      throw new Error(
        `Invalid model policy action "${patch.action}". Valid actions: ${MODEL_ACTION_KEYS.join(', ')}`
      );
    }
    if (patch.model !== undefined) {
      next.byAction[key] = cleanModelId(patch.model ?? '');
    }
    if (patch.effort !== undefined) {
      next.effortByAction[key] = cleanReasoningEffort(patch.effort ?? '', { strict: true });
    }
  }

  const rawByProject =
    patch.byProject !== undefined
      ? patch.byProject
      : patch.by_project !== undefined
        ? patch.by_project
        : undefined;
  if (rawByProject !== undefined) {
    if (!rawByProject || typeof rawByProject !== 'object' || Array.isArray(rawByProject)) {
      throw new Error('byProject must be an object mapping project slugs to model IDs.');
    }
    if (replaceByProject) {
      next.byProject = normalizeProjectMap(rawByProject);
    } else {
      for (const [slug, val] of Object.entries(rawByProject)) {
        const clean = cleanSlug(slug);
        if (!clean) continue;
        const model = cleanModelId(val, { treatInheritAsEmpty: true });
        if (!model) delete next.byProject[clean];
        else next.byProject[clean] = model;
      }
    }
  }

  const rawEffortByProject =
    patch.effortByProject !== undefined
      ? patch.effortByProject
      : patch.effort_by_project !== undefined
        ? patch.effort_by_project
        : undefined;
  if (rawEffortByProject !== undefined) {
    if (
      !rawEffortByProject ||
      typeof rawEffortByProject !== 'object' ||
      Array.isArray(rawEffortByProject)
    ) {
      throw new Error('effortByProject must be an object mapping project slugs to reasoning effort levels.');
    }
    if (replaceByProject) {
      next.effortByProject = normalizeEffortProjectMap(rawEffortByProject, { strict: true });
    } else {
      for (const [slug, val] of Object.entries(rawEffortByProject)) {
        const clean = cleanSlug(slug);
        if (!clean) continue;
        const effort = cleanReasoningEffort(val, { strict: true });
        if (!effort) delete next.effortByProject[clean];
        else next.effortByProject[clean] = effort;
      }
    }
  }

  // Single-project convenience patch: { project: 'handoff', model: 'pro', effort: 'high' }
  if (patch.project !== undefined) {
    const clean = cleanSlug(patch.project);
    if (!clean) throw new Error('Invalid project slug for model policy override.');
    if (patch.model !== undefined) {
      const model = cleanModelId(patch.model ?? '', { treatInheritAsEmpty: true });
      if (!model) delete next.byProject[clean];
      else next.byProject[clean] = model;
    }
    if (patch.effort !== undefined) {
      const effort = cleanReasoningEffort(patch.effort ?? '', { strict: true });
      if (!effort) delete next.effortByProject[clean];
      else next.effortByProject[clean] = effort;
    }
  }

  const orch = patch.orchestrator && typeof patch.orchestrator === 'object' ? patch.orchestrator : null;
  const rawResearch =
    patch.researchModel !== undefined
      ? patch.researchModel
      : patch.research_model !== undefined
        ? patch.research_model
        : orch && orch.researchModel !== undefined
          ? orch.researchModel
          : orch && orch.research_model !== undefined
            ? orch.research_model
            : undefined;
  if (rawResearch !== undefined) {
    next.researchModel = cleanModelId(rawResearch);
  }

  const rawReview =
    patch.reviewModel !== undefined
      ? patch.reviewModel
      : patch.review_model !== undefined
        ? patch.review_model
        : orch && orch.reviewModel !== undefined
          ? orch.reviewModel
          : orch && orch.review_model !== undefined
            ? orch.review_model
            : undefined;
  if (rawReview !== undefined) {
    next.reviewModel = cleanModelId(rawReview);
  }

  return next;
}

/**
 * Merge a partial or full update payload into persisted `model_settings`.
 * Keeps top-level fields synced with `byHarness[defaultHarness]` so single-harness
 * and multi-harness callers stay 100% consistent.
 */
export function applyModelSettingsUpdate(
  currentRaw = null,
  patch = {},
  { defaultHarness = DEFAULT_HARNESS_ID } = {}
) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('Model settings update payload must be an object.');
  }

  const cleanDefaultHarness = normalizeHarnessId(defaultHarness, DEFAULT_HARNESS_ID);
  const current = normalizeModelSettings(currentRaw);
  const byHarness = {};
  for (const [hid, entry] of Object.entries(current.byHarness || {})) {
    byHarness[hid] = normalizeHarnessPolicyEntry(entry);
  }

  // Seed primary harness entry from top-level if not yet in byHarness
  const seedHarness = current.primaryHarness || cleanDefaultHarness;
  if (!byHarness[seedHarness] && !isHarnessPolicyEmpty(current)) {
    byHarness[seedHarness] = normalizeHarnessPolicyEntry(current);
  }

  const replaceByProject = Boolean(patch.replaceByProject ?? patch.replace_by_project);

  // 1. Apply any explicit `byHarness` map updates
  const rawByHarness = patch.byHarness ?? patch.by_harness;
  if (rawByHarness !== undefined) {
    if (!rawByHarness || typeof rawByHarness !== 'object' || Array.isArray(rawByHarness)) {
      throw new Error('byHarness must be an object mapping harness IDs to model policy objects.');
    }
    for (const [hKey, hPatch] of Object.entries(rawByHarness)) {
      const hid = normalizeHarnessId(hKey);
      if (!hid) continue;
      if (hPatch === null) {
        delete byHarness[hid];
        continue;
      }
      const merged = mergeHarnessPolicyPatch(byHarness[hid], hPatch, {
        replaceByProject: replaceByProject || Boolean(hPatch?.replaceByProject),
      });
      if (isHarnessPolicyEmpty(merged)) delete byHarness[hid];
      else byHarness[hid] = merged;
    }
  }

  // 2. Apply harness-scoped or top-level field updates
  const hasScopedFields =
    patch.defaultModel !== undefined ||
    patch.default_model !== undefined ||
    patch.byAction !== undefined ||
    patch.by_action !== undefined ||
    patch.byProject !== undefined ||
    patch.by_project !== undefined ||
    patch.researchModel !== undefined ||
    patch.research_model !== undefined ||
    patch.reviewModel !== undefined ||
    patch.review_model !== undefined ||
    patch.defaultEffort !== undefined ||
    patch.default_effort !== undefined ||
    patch.effortByAction !== undefined ||
    patch.effort_by_action !== undefined ||
    patch.effortByProject !== undefined ||
    patch.effort_by_project !== undefined ||
    patch.orchestrator !== undefined ||
    patch.project !== undefined ||
    patch.action !== undefined ||
    patch.reset === true;

  const targetHarness = patch.harness !== undefined && String(patch.harness).trim()
    ? normalizeHarnessId(patch.harness)
    : cleanDefaultHarness;
  if (patch.harness !== undefined && String(patch.harness).trim() && !targetHarness) {
    throw new Error(`Invalid harness ID "${patch.harness}".`);
  }

  if (hasScopedFields) {
    const mergedTarget = mergeHarnessPolicyPatch(byHarness[targetHarness], patch, {
      replaceByProject,
    });
    if (isHarnessPolicyEmpty(mergedTarget)) delete byHarness[targetHarness];
    else byHarness[targetHarness] = mergedTarget;
  }

  // 3. Mirror defaultHarness policy into top-level fields for clean flat access
  const primaryPolicy = normalizeHarnessPolicyEntry(byHarness[cleanDefaultHarness]);

  return {
    defaultModel: primaryPolicy.defaultModel,
    byAction: primaryPolicy.byAction,
    byProject: primaryPolicy.byProject,
    researchModel: primaryPolicy.researchModel,
    reviewModel: primaryPolicy.reviewModel,
    defaultEffort: primaryPolicy.defaultEffort,
    effortByAction: primaryPolicy.effortByAction,
    effortByProject: primaryPolicy.effortByProject,
    byHarness,
    primaryHarness: cleanDefaultHarness,
  };
}

/**
 * Resolve which action key(s) to consult for per-action model defaults.
 */
export function resolveModelActionKeys(action = 'message', { isAgent = false } = {}) {
  const clean = String(action || 'message').trim().toLowerCase();
  const normalized = MODEL_ACTION_KEYS.includes(clean) ? clean : 'message';
  if (isAgent) {
    if (normalized === 'message' || normalized === 'agent_chat') {
      return ['agent_chat'];
    }
    return [normalized, 'agent_chat'];
  }
  return [normalized];
}

function getPolicyForHarness(modelSettings, effectiveHarness, defaultHarness) {
  const norm = normalizeModelSettings(modelSettings);
  const direct = norm.byHarness?.[effectiveHarness] || null;
  if (direct) return direct;

  // Fall back to top-level fields only when harness matches primaryHarness (or defaultHarness when unset)
  const topHarness = norm.primaryHarness || defaultHarness;
  if (effectiveHarness === topHarness) {
    return {
      defaultModel: norm.defaultModel,
      byAction: norm.byAction,
      byProject: norm.byProject,
      researchModel: norm.researchModel,
      reviewModel: norm.reviewModel,
      defaultEffort: norm.defaultEffort,
      effortByAction: norm.effortByAction,
      effortByProject: norm.effortByProject,
    };
  }
  return normalizeHarnessPolicyEntry({});
}

/**
 * Hierarchical zero-restart model resolution across all harnesses:
 *   1. per-dispatch override (`explicitModel`)
 *   2. sticky per-chat/agent channel preference (`stickyModel`, scoped to `stickyHarness`)
 *   3. per-project override (`model_settings.byHarness[h].byProject[slug]` -> `project.default_model`)
 *   4. per-action default (`message`, `plan`, `work`, `orchestrate`, `merge`, `agent_chat`)
 *   5. global default (`model_settings.byHarness[h].defaultModel` -> `harness_settings.defaultModel`)
 *   6. runner default (`runnerDefaultModel` or `''` so the runner applies its own CLI default)
 */
export function resolveEffectiveModel({
  explicitModel = '',
  stickyModel = '',
  stickyHarness = '',
  harness = DEFAULT_HARNESS_ID,
  defaultHarness = DEFAULT_HARNESS_ID,
  action = 'message',
  isAgent = false,
  project = null,
  projectSlug = '',
  modelSettings = null,
  harnessSettings = null,
  runnerDefaultModel = '',
} = {}) {
  const cleanDefaultHarness = normalizeHarnessId(
    defaultHarness || harnessSettings?.defaultHarness || DEFAULT_HARNESS_ID,
    DEFAULT_HARNESS_ID
  );
  const effectiveHarness = normalizeHarnessId(harness, cleanDefaultHarness);
  const actionKeys = resolveModelActionKeys(action, { isAgent });
  const primaryActionKey = actionKeys[0];

  // 1. Per-dispatch override
  const cleanExplicit = cleanModelId(explicitModel);
  if (cleanExplicit) {
    return {
      model: cleanExplicit,
      source: 'dispatch',
      actionKey: primaryActionKey,
      harness: effectiveHarness,
    };
  }

  // 2. Sticky per-chat/agent preference (guard against cross-harness model leakage)
  const cleanSticky = cleanModelId(stickyModel, { treatInheritAsEmpty: true });
  const cleanStickyHarness = normalizeHarnessId(stickyHarness);
  if (
    cleanSticky &&
    (cleanStickyHarness ? cleanStickyHarness === effectiveHarness : effectiveHarness === cleanDefaultHarness)
  ) {
    return {
      model: cleanSticky,
      source: 'sticky',
      actionKey: primaryActionKey,
      harness: effectiveHarness,
    };
  }

  const policy = getPolicyForHarness(modelSettings, effectiveHarness, cleanDefaultHarness);
  const slug = cleanSlug(projectSlug || project?.slug || '');

  // 2. Per-project override
  if (slug && policy.byProject?.[slug]) {
    return {
      model: policy.byProject[slug],
      source: 'project',
      actionKey: primaryActionKey,
      harness: effectiveHarness,
    };
  }
  const projectDefaultHarness = normalizeHarnessId(project?.default_harness || '');
  const projectDefaultModel = cleanModelId(project?.default_model || '');
  if (
    projectDefaultModel &&
    (projectDefaultHarness
      ? projectDefaultHarness === effectiveHarness
      : effectiveHarness === cleanDefaultHarness)
  ) {
    return {
      model: projectDefaultModel,
      source: 'project',
      actionKey: primaryActionKey,
      harness: effectiveHarness,
    };
  }

  // 3. Per-action default
  for (const key of actionKeys) {
    const actionModel = cleanModelId(policy.byAction?.[key] || '');
    if (actionModel) {
      return {
        model: actionModel,
        source: 'action',
        actionKey: key,
        harness: effectiveHarness,
      };
    }
  }

  // 4. Global default
  if (policy.defaultModel) {
    return {
      model: policy.defaultModel,
      source: 'global',
      actionKey: primaryActionKey,
      harness: effectiveHarness,
    };
  }
  const harnessSettingsDefaultHarness = normalizeHarnessId(
    harnessSettings?.defaultHarness || cleanDefaultHarness,
    cleanDefaultHarness
  );
  const harnessSettingsDefaultModel = cleanModelId(harnessSettings?.defaultModel || '');
  if (harnessSettingsDefaultModel && harnessSettingsDefaultHarness === effectiveHarness) {
    return {
      model: harnessSettingsDefaultModel,
      source: 'global',
      actionKey: primaryActionKey,
      harness: effectiveHarness,
    };
  }

  // 6. Runner default
  return {
    model: cleanModelId(runnerDefaultModel),
    source: 'runner',
    actionKey: primaryActionKey,
    harness: effectiveHarness,
  };
}

/**
 * Hierarchical zero-restart reasoning effort resolution across all harnesses:
 *   1. per-dispatch override (`explicitEffort`)
 *   2. sticky per-chat/agent channel preference (`stickyEffort`, scoped to `stickyHarness`)
 *   3. per-project override (`model_settings.byHarness[h].effortByProject[slug]`)
 *   4. per-action default (`effortByAction[actionKey]`)
 *   5. global default (`model_settings.byHarness[h].defaultEffort`)
 *   6. runner default (`runnerDefaultEffort` or `''` so the CLI uses its own default)
 */
export function resolveEffectiveEffort({
  explicitEffort = '',
  stickyEffort = '',
  stickyHarness = '',
  harness = DEFAULT_HARNESS_ID,
  defaultHarness = DEFAULT_HARNESS_ID,
  action = 'message',
  isAgent = false,
  project = null,
  projectSlug = '',
  modelSettings = null,
  harnessSettings = null,
  runnerDefaultEffort = '',
} = {}) {
  const cleanDefaultHarness = normalizeHarnessId(
    defaultHarness || harnessSettings?.defaultHarness || DEFAULT_HARNESS_ID,
    DEFAULT_HARNESS_ID
  );
  const effectiveHarness = normalizeHarnessId(harness, cleanDefaultHarness);
  const actionKeys = resolveModelActionKeys(action, { isAgent });
  const primaryActionKey = actionKeys[0];

  // 1. Per-dispatch override
  const cleanExplicit = cleanReasoningEffort(explicitEffort);
  if (cleanExplicit) {
    return {
      effort: cleanExplicit,
      source: 'dispatch',
      actionKey: primaryActionKey,
      harness: effectiveHarness,
    };
  }

  // 2. Sticky per-chat/agent preference (guard against cross-harness leakage)
  const cleanSticky = cleanReasoningEffort(stickyEffort);
  const cleanStickyHarness = normalizeHarnessId(stickyHarness);
  if (
    cleanSticky &&
    (cleanStickyHarness ? cleanStickyHarness === effectiveHarness : effectiveHarness === cleanDefaultHarness)
  ) {
    return {
      effort: cleanSticky,
      source: 'sticky',
      actionKey: primaryActionKey,
      harness: effectiveHarness,
    };
  }

  const policy = getPolicyForHarness(modelSettings, effectiveHarness, cleanDefaultHarness);
  const slug = cleanSlug(projectSlug || project?.slug || '');

  // 3. Per-project override
  if (slug && policy.effortByProject?.[slug]) {
    return {
      effort: policy.effortByProject[slug],
      source: 'project',
      actionKey: primaryActionKey,
      harness: effectiveHarness,
    };
  }

  // 4. Per-action default
  for (const key of actionKeys) {
    const actionEffort = cleanReasoningEffort(policy.effortByAction?.[key] || '');
    if (actionEffort) {
      return {
        effort: actionEffort,
        source: 'action',
        actionKey: key,
        harness: effectiveHarness,
      };
    }
  }

  // 5. Global default
  if (policy.defaultEffort) {
    return {
      effort: policy.defaultEffort,
      source: 'global',
      actionKey: primaryActionKey,
      harness: effectiveHarness,
    };
  }

  // 6. Runner default
  return {
    effort: cleanReasoningEffort(runnerDefaultEffort),
    source: 'runner',
    actionKey: primaryActionKey,
    harness: effectiveHarness,
  };
}

/**
 * Resolve DB-backed orchestrator sub-agent models (`researchModel`, `reviewModel`)
 * for any harness, falling back cleanly to runner config (`agy`) or harness fastModel.
 */
export function resolveOrchestratorSubagentModels({
  harness = DEFAULT_HARNESS_ID,
  defaultHarness = DEFAULT_HARNESS_ID,
  modelSettings = null,
  runnerConfig = null,
  detectedHarnessInfo = null,
  adapter = null,
  harnessOverride = null,
} = {}) {
  const cleanDefaultHarness = normalizeHarnessId(defaultHarness, DEFAULT_HARNESS_ID);
  const effectiveHarness = normalizeHarnessId(harness, cleanDefaultHarness);
  const policy = getPolicyForHarness(modelSettings, effectiveHarness, cleanDefaultHarness);

  const resolveRole = (role) => {
    const fromDb = cleanModelId(policy?.[role] || '');
    if (fromDb) {
      return { model: fromDb, source: 'model_settings' };
    }
    if (effectiveHarness === DEFAULT_HARNESS_ID) {
      const fromRunnerCfg = cleanModelId(runnerConfig?.[role] || '');
      if (fromRunnerCfg) {
        return { model: fromRunnerCfg, source: 'runner_config' };
      }
      return { model: 'flash', source: 'default' };
    }
    const fastFallback = cleanModelId(
      detectedHarnessInfo?.fastModel ||
        adapter?.getFastModel?.(detectedHarnessInfo?.models) ||
        harnessOverride?.model ||
        ''
    );
    return { model: fastFallback, source: 'runner_default' };
  };

  const research = resolveRole('researchModel');
  const review = resolveRole('reviewModel');

  return {
    harness: effectiveHarness,
    researchModel: research.model,
    reviewModel: review.model,
    sources: {
      researchModel: research.source,
      reviewModel: review.source,
    },
  };
}

/**
 * Extract per-harness connected runner default models from a built harness catalog.
 */
export function extractRunnerModelDefaults(harnessesCatalog = null) {
  const harnesses = Array.isArray(harnessesCatalog?.harnesses) ? harnessesCatalog.harnesses : [];
  const defaults = {};
  for (const h of harnesses) {
    if (!h || !h.id) continue;
    defaults[h.id] = {
      id: h.id,
      name: h.name || h.id,
      installed: Boolean(h.installed),
      defaultModel: String(h.defaultModel || '').trim(),
      fastModel: String(h.fastModel || '').trim(),
      supportedEfforts: Array.isArray(h.supportedEfforts) ? [...h.supportedEfforts] : [],
      modelDiscoverySource: String(h.modelDiscoverySource || 'static'),
      availableRunners: Array.isArray(h.availableRunners) ? [...h.availableRunners] : [],
    };
  }
  return defaults;
}

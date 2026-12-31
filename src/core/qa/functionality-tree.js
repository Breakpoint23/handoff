import fs from 'node:fs';
import path from 'node:path';
import { QA_CRITICAL_JOURNEY_SEVERITIES } from './coverage.js';

/**
 * Living Functionality Tree Schema v2, Compiler, Legacy Projection & TIA Staleness Engine (FEAT-094).
 *
 * Hierarchy: L1 Module -> L2 Feature -> L3 Behavior.
 * Pure ESM module with zero external dependencies and strict fail-closed validation.
 */

export const QA_TREE_LIMITS = Object.freeze({
  maxModules: 40,
  maxFeaturesPerModule: 30,
  maxBehaviorsPerFeature: 30,
  maxCodePathsPerNode: 64,
  maxRoutesPerNode: 64,
  maxStepsPerNode: 8,
  maxStepLength: 220,
  maxExpectedLength: 300,
  maxTestRefsPerNode: 32,
  maxNameLength: 160,
  maxDescriptionLength: 400,
  maxTextLength: 300,
});

export const QA_TREE_SURFACES = Object.freeze([
  'ui',
  'api',
  'cli',
  'mcp',
  'engine',
  'security',
]);

export const QA_BEHAVIOR_KINDS = Object.freeze([
  'assertion',
  'intended_behavior',
  'stubbed',
  'not_testable',
]);

export const QA_CTM_PARTITIONS = Object.freeze([
  'happy',
  'boundary',
  'auth',
  'error',
  'empty',
]);

export const QA_RISK_LEVELS = Object.freeze(['high', 'medium', 'low']);

export const QA_TREE_LENS_IDS = Object.freeze([
  'ui-theme-console-csp',
  'api-auth-sse-fuzzer',
  'fresh-first-run-explorer',
]);

const SLUG_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ROUTE_UNSAFE_RE = /[\s\0\r\n]|(?:^|\/)\.\.(?:\/|$)|:\/\//;
const MAX_ASSERTIONS_PER_PROJECTED_JOURNEY = 12;

const BEHAVIOR_KIND_SET = new Set(QA_BEHAVIOR_KINDS);
const CTM_PARTITION_SET = new Set(QA_CTM_PARTITIONS);
const RISK_LEVEL_SET = new Set(QA_RISK_LEVELS);
const SEVERITY_SET = new Set(QA_CRITICAL_JOURNEY_SEVERITIES);
const LENS_ID_SET = new Set(QA_TREE_LENS_IDS);
const TREE_SURFACE_SET = new Set(QA_TREE_SURFACES);

const FORBIDDEN_HOOK_KEYS = new Set([
  'command',
  'commands',
  'shell',
  'script',
  'scripts',
  'hooks',
  'beforeStart',
  'afterStart',
  'preStart',
  'postStart',
  'setup',
  'teardown',
  'exec',
  'eval',
  'cmd',
  'bash',
  'sh',
  'args',
]);

const TREE_ALLOWED_KEYS = new Set(['modules']);

const MODULE_ALLOWED_KEYS = new Set([
  'id',
  'name',
  'description',
  'domain',
  'surface',
  'risk',
  'codePaths',
  'routes',
  'lenses',
  'features',
]);

const FEATURE_ALLOWED_KEYS = new Set([
  'id',
  'name',
  'description',
  'surface',
  'route',
  'routes',
  'codePaths',
  'steps',
  'expected',
  'testRefs',
  'risk',
  'behaviors',
]);

const BEHAVIOR_ALLOWED_KEYS = new Set([
  'id',
  'title',
  'description',
  'surface',
  'kind',
  'partition',
  'severity',
  'risk',
  'route',
  'lenses',
  'steps',
  'expected',
  'testRefs',
]);

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isInsideDir(realRoot, targetPath) {
  return targetPath === realRoot || targetPath.startsWith(realRoot + path.sep);
}

function checkKeys(obj, allowedKeys, contextLabel, errors) {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_HOOK_KEYS.has(key)) {
      errors.push(
        `Arbitrary shell/hook key "${contextLabel}.${key}" is forbidden in .handoff/qa.json.`
      );
      continue;
    }
    if (!allowedKeys.has(key)) {
      errors.push(`Unknown key "${contextLabel}.${key}" in .handoff/qa.json.`);
    }
  }
}

function checkForbiddenHooksInValue(val, contextLabel, errors) {
  if (!isPlainObject(val)) return;
  for (const key of Object.keys(val)) {
    if (FORBIDDEN_HOOK_KEYS.has(key)) {
      errors.push(
        `Arbitrary shell/hook key "${contextLabel}.${key}" is forbidden in .handoff/qa.json.`
      );
    }
  }
}

function validateSingleLineText(raw, label, { required = false, maxLength = 300 } = {}, errors) {
  if (raw === undefined || raw === null) {
    if (required) errors.push(`${label} is required and must be a non-empty string.`);
    return '';
  }
  if (typeof raw !== 'string') {
    checkForbiddenHooksInValue(raw, label, errors);
    errors.push(`${label} must be a single-line string.`);
    return '';
  }
  if (raw.includes('\0') || /[\r\n]/.test(raw)) {
    errors.push(`${label} must not contain NUL or newline control characters.`);
    return '';
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    if (required) errors.push(`${label} must be a non-empty string.`);
    return '';
  }
  if (trimmed.length > maxLength) {
    errors.push(`${label} exceeds maximum length of ${maxLength} characters (got ${trimmed.length}).`);
    return '';
  }
  return trimmed;
}

function validateSlugId(raw, label, errors) {
  if (typeof raw !== 'string' || !SLUG_ID_RE.test(raw.trim())) {
    errors.push(`${label} must match ${SLUG_ID_RE.source} (got ${JSON.stringify(raw)}).`);
    return '';
  }
  return raw.trim();
}

function validateOptionalSlugId(raw, label, errors) {
  if (raw === undefined || raw === null || raw === '') return '';
  return validateSlugId(raw, label, errors);
}

function validateOptionalSurface(raw, label, errors) {
  return validateEnumField(raw, TREE_SURFACE_SET, QA_TREE_SURFACES, '', label, errors);
}

function validateStepsArray(raw, label, errors) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    checkForbiddenHooksInValue(raw, label, errors);
    errors.push(`${label} must be an array of concise Given/When/Then step strings.`);
    return [];
  }
  if (raw.length > QA_TREE_LIMITS.maxStepsPerNode) {
    errors.push(
      `${label} exceeds maximum of ${QA_TREE_LIMITS.maxStepsPerNode} steps (got ${raw.length}).`
    );
  }
  const out = [];
  const limit = Math.min(raw.length, QA_TREE_LIMITS.maxStepsPerNode + 5);
  for (let i = 0; i < limit; i++) {
    const clean = validateSingleLineText(
      raw[i],
      `${label}[${i}]`,
      { required: true, maxLength: QA_TREE_LIMITS.maxStepLength },
      errors
    );
    if (clean) out.push(clean);
  }
  return out;
}

function validateTestRefsArray(raw, label, errors) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    checkForbiddenHooksInValue(raw, label, errors);
    errors.push(`${label} must be an array of repo-relative test file paths.`);
    return [];
  }
  if (raw.length > QA_TREE_LIMITS.maxTestRefsPerNode) {
    errors.push(
      `${label} exceeds maximum of ${QA_TREE_LIMITS.maxTestRefsPerNode} testRefs (got ${raw.length}).`
    );
  }
  const out = [];
  const seen = new Set();
  const limit = Math.min(raw.length, QA_TREE_LIMITS.maxTestRefsPerNode + 10);
  for (let i = 0; i < limit; i++) {
    const item = raw[i];
    if (isPlainObject(item)) {
      checkForbiddenHooksInValue(item, `${label}[${i}]`, errors);
    }
    const res = normalizeTreeCodePath(item, `${label}[${i}]`);
    if (!res.ok) {
      errors.push(res.error);
      continue;
    }
    if (res.value === '.') {
      errors.push(`${label}[${i}] must reference a specific test file, not ".".`);
      continue;
    }
    if (!seen.has(res.value)) {
      seen.add(res.value);
      out.push(res.value);
    }
  }
  return out;
}

function validateEnumField(raw, allowedSet, allowedList, defaultVal, label, errors) {
  if (raw === undefined || raw === '') return defaultVal;
  if (typeof raw !== 'string' || !allowedSet.has(raw.trim())) {
    errors.push(`${label} must be one of: ${allowedList.join(', ')} (got ${JSON.stringify(raw)}).`);
    return defaultVal;
  }
  return raw.trim();
}

function validateRouteString(raw, label, errors) {
  if (typeof raw !== 'string' || !raw.startsWith('/') || ROUTE_UNSAFE_RE.test(raw)) {
    errors.push(`${label} must start with "/" and contain no whitespace, control chars, or traversal.`);
    return '';
  }
  return raw;
}

function validateRoutesArray(raw, label, errors) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    checkForbiddenHooksInValue(raw, label, errors);
    errors.push(`${label} must be an array of route paths starting with "/".`);
    return [];
  }
  if (raw.length > QA_TREE_LIMITS.maxRoutesPerNode) {
    errors.push(
      `${label} exceeds maximum of ${QA_TREE_LIMITS.maxRoutesPerNode} routes (got ${raw.length}).`
    );
  }
  const out = [];
  const seen = new Set();
  const limit = Math.min(raw.length, QA_TREE_LIMITS.maxRoutesPerNode + 10);
  for (let i = 0; i < limit; i++) {
    const val = raw[i];
    const clean = validateRouteString(val, `${label}[${i}]`, errors);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function validateLensesArray(raw, label, errors) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    checkForbiddenHooksInValue(raw, label, errors);
    errors.push(`${label} must be an array of lens IDs.`);
    return [];
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < raw.length; i++) {
    const val = raw[i];
    if (typeof val !== 'string' || !LENS_ID_SET.has(val.trim())) {
      errors.push(
        `${label}[${i}] must be one of: ${QA_TREE_LENS_IDS.join(', ')} (got ${JSON.stringify(val)}).`
      );
      continue;
    }
    const clean = val.trim();
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/**
 * Validate and normalize a repo-relative POSIX codePath (rejecting traversal,
 * absolute paths, home expansion, drive letters, and NUL/newline control chars).
 */
export function normalizeTreeCodePath(rawPath, label = 'codePath') {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, error: `${label} must be a non-empty repo-relative path.` };
  }
  const raw = rawPath.trim();
  if (raw.includes('\0') || /[\r\n]/.test(raw)) {
    return { ok: false, error: `${label} contains invalid control characters.` };
  }
  if (
    raw.startsWith('~') ||
    path.isAbsolute(raw) ||
    raw.startsWith('/') ||
    raw.startsWith('\\') ||
    /^[A-Za-z]:/.test(raw)
  ) {
    return { ok: false, error: `${label} must be a repo-relative path (got "${raw}").` };
  }

  const posixRaw = raw.replace(/\\/g, '/');
  const rawParts = posixRaw.split('/');
  if (rawParts.some((seg) => seg === '..')) {
    return { ok: false, error: `${label} must not traverse outside repository root ("${raw}").` };
  }

  const cleanedParts = rawParts.filter((seg) => seg !== '' && seg !== '.');
  if (cleanedParts.length === 0) {
    if (posixRaw === '.' || posixRaw === './') {
      return { ok: true, value: '.' };
    }
    return { ok: false, error: `${label} must be a non-empty repo-relative path.` };
  }
  return { ok: true, value: cleanedParts.join('/') };
}

function validateCodePathsArray(raw, label, errors) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    checkForbiddenHooksInValue(raw, label, errors);
    errors.push(`${label} must be an array of repo-relative paths.`);
    return [];
  }
  if (raw.length > QA_TREE_LIMITS.maxCodePathsPerNode) {
    errors.push(
      `${label} exceeds maximum of ${QA_TREE_LIMITS.maxCodePathsPerNode} codePaths (got ${raw.length}).`
    );
  }
  const out = [];
  const seen = new Set();
  const limit = Math.min(raw.length, QA_TREE_LIMITS.maxCodePathsPerNode + 10);
  for (let i = 0; i < limit; i++) {
    const item = raw[i];
    if (isPlainObject(item)) {
      checkForbiddenHooksInValue(item, `${label}[${i}]`, errors);
    }
    const res = normalizeTreeCodePath(item, `${label}[${i}]`);
    if (!res.ok) {
      errors.push(res.error);
      continue;
    }
    if (!seen.has(res.value)) {
      seen.add(res.value);
      out.push(res.value);
    }
  }
  return out;
}

function validateBehavior(rawBehavior, label, seenIds, errors) {
  if (!isPlainObject(rawBehavior)) {
    errors.push(`${label} must be an object.`);
    return null;
  }
  checkKeys(rawBehavior, BEHAVIOR_ALLOWED_KEYS, label, errors);

  const id = validateSlugId(rawBehavior.id, `${label}.id`, errors);
  if (id) {
    if (seenIds.has(id)) {
      errors.push(`${label}.id "${id}" is duplicated within this feature.`);
    } else {
      seenIds.add(id);
    }
  }

  const title = validateSingleLineText(
    rawBehavior.title,
    `${label}.title`,
    { required: true, maxLength: QA_TREE_LIMITS.maxTextLength },
    errors
  );
  const description = validateSingleLineText(
    rawBehavior.description,
    `${label}.description`,
    { required: false, maxLength: QA_TREE_LIMITS.maxDescriptionLength },
    errors
  );
  const kind = validateEnumField(
    rawBehavior.kind,
    BEHAVIOR_KIND_SET,
    QA_BEHAVIOR_KINDS,
    'assertion',
    `${label}.kind`,
    errors
  );
  const partition = validateEnumField(
    rawBehavior.partition,
    CTM_PARTITION_SET,
    QA_CTM_PARTITIONS,
    'happy',
    `${label}.partition`,
    errors
  );
  const severity = validateEnumField(
    rawBehavior.severity,
    SEVERITY_SET,
    QA_CRITICAL_JOURNEY_SEVERITIES,
    'blocker',
    `${label}.severity`,
    errors
  );
  const risk = validateEnumField(
    rawBehavior.risk,
    RISK_LEVEL_SET,
    QA_RISK_LEVELS,
    'medium',
    `${label}.risk`,
    errors
  );

  let route = '';
  if (rawBehavior.route !== undefined && rawBehavior.route !== '') {
    route = validateRouteString(rawBehavior.route, `${label}.route`, errors);
  }
  const lenses = validateLensesArray(rawBehavior.lenses, `${label}.lenses`, errors);
  const surface = validateOptionalSurface(rawBehavior.surface, `${label}.surface`, errors);
  const steps = validateStepsArray(rawBehavior.steps, `${label}.steps`, errors);
  const expected = validateSingleLineText(
    rawBehavior.expected,
    `${label}.expected`,
    { required: false, maxLength: QA_TREE_LIMITS.maxExpectedLength },
    errors
  );
  const testRefs = validateTestRefsArray(rawBehavior.testRefs, `${label}.testRefs`, errors);

  return {
    id,
    title,
    ...(description ? { description } : {}),
    ...(surface ? { surface } : {}),
    kind,
    partition,
    severity,
    risk,
    ...(route ? { route } : {}),
    ...(lenses.length > 0 ? { lenses } : {}),
    ...(steps.length > 0 ? { steps } : {}),
    ...(expected ? { expected } : {}),
    ...(testRefs.length > 0 ? { testRefs } : {}),
  };
}

function validateFeature(rawFeature, label, seenIds, errors) {
  if (!isPlainObject(rawFeature)) {
    errors.push(`${label} must be an object.`);
    return null;
  }
  checkKeys(rawFeature, FEATURE_ALLOWED_KEYS, label, errors);

  const id = validateSlugId(rawFeature.id, `${label}.id`, errors);
  if (id) {
    if (seenIds.has(id)) {
      errors.push(`${label}.id "${id}" is duplicated within this module.`);
    } else {
      seenIds.add(id);
    }
  }

  const name = validateSingleLineText(
    rawFeature.name,
    `${label}.name`,
    { required: true, maxLength: QA_TREE_LIMITS.maxNameLength },
    errors
  );
  const description = validateSingleLineText(
    rawFeature.description,
    `${label}.description`,
    { required: false, maxLength: QA_TREE_LIMITS.maxDescriptionLength },
    errors
  );
  const risk = validateEnumField(
    rawFeature.risk,
    RISK_LEVEL_SET,
    QA_RISK_LEVELS,
    'medium',
    `${label}.risk`,
    errors
  );

  let route = '';
  if (rawFeature.route !== undefined && rawFeature.route !== '') {
    route = validateRouteString(rawFeature.route, `${label}.route`, errors);
  }
  const routes = validateRoutesArray(rawFeature.routes, `${label}.routes`, errors);
  const codePaths = validateCodePathsArray(rawFeature.codePaths, `${label}.codePaths`, errors);
  const surface = validateOptionalSurface(rawFeature.surface, `${label}.surface`, errors);
  const steps = validateStepsArray(rawFeature.steps, `${label}.steps`, errors);
  const expected = validateSingleLineText(
    rawFeature.expected,
    `${label}.expected`,
    { required: false, maxLength: QA_TREE_LIMITS.maxExpectedLength },
    errors
  );
  const testRefs = validateTestRefsArray(rawFeature.testRefs, `${label}.testRefs`, errors);

  const behaviors = [];
  if (rawFeature.behaviors !== undefined) {
    if (!Array.isArray(rawFeature.behaviors)) {
      checkForbiddenHooksInValue(rawFeature.behaviors, `${label}.behaviors`, errors);
      errors.push(`${label}.behaviors must be an array.`);
    } else {
      if (rawFeature.behaviors.length > QA_TREE_LIMITS.maxBehaviorsPerFeature) {
        errors.push(
          `${label}.behaviors exceeds maximum of ${QA_TREE_LIMITS.maxBehaviorsPerFeature} behaviors per feature (got ${rawFeature.behaviors.length}).`
        );
      }
      const seenBehaviorIds = new Set();
      const limit = Math.min(rawFeature.behaviors.length, QA_TREE_LIMITS.maxBehaviorsPerFeature + 5);
      for (let i = 0; i < limit; i++) {
        const b = validateBehavior(
          rawFeature.behaviors[i],
          `${label}.behaviors[${i}]`,
          seenBehaviorIds,
          errors
        );
        if (b) behaviors.push(b);
      }
    }
  }

  return {
    id,
    name,
    ...(description ? { description } : {}),
    ...(surface ? { surface } : {}),
    ...(route ? { route } : {}),
    ...(routes.length > 0 ? { routes } : {}),
    ...(codePaths.length > 0 ? { codePaths } : {}),
    ...(steps.length > 0 ? { steps } : {}),
    ...(expected ? { expected } : {}),
    ...(testRefs.length > 0 ? { testRefs } : {}),
    risk,
    behaviors,
  };
}

function validateModule(rawMod, label, seenIds, errors) {
  if (!isPlainObject(rawMod)) {
    errors.push(`${label} must be an object.`);
    return null;
  }
  checkKeys(rawMod, MODULE_ALLOWED_KEYS, label, errors);

  const id = validateSlugId(rawMod.id, `${label}.id`, errors);
  if (id) {
    if (seenIds.has(id)) {
      errors.push(`${label}.id "${id}" is duplicated across tree.modules.`);
    } else {
      seenIds.add(id);
    }
  }

  const name = validateSingleLineText(
    rawMod.name,
    `${label}.name`,
    { required: true, maxLength: QA_TREE_LIMITS.maxNameLength },
    errors
  );
  const description = validateSingleLineText(
    rawMod.description,
    `${label}.description`,
    { required: false, maxLength: QA_TREE_LIMITS.maxDescriptionLength },
    errors
  );
  const risk = validateEnumField(
    rawMod.risk,
    RISK_LEVEL_SET,
    QA_RISK_LEVELS,
    'medium',
    `${label}.risk`,
    errors
  );

  const codePaths = validateCodePathsArray(rawMod.codePaths, `${label}.codePaths`, errors);
  const routes = validateRoutesArray(rawMod.routes, `${label}.routes`, errors);
  const lenses = validateLensesArray(rawMod.lenses, `${label}.lenses`, errors);
  const domain = validateOptionalSlugId(rawMod.domain, `${label}.domain`, errors);
  const surface = validateOptionalSurface(rawMod.surface, `${label}.surface`, errors);

  const features = [];
  if (rawMod.features !== undefined) {
    if (!Array.isArray(rawMod.features)) {
      checkForbiddenHooksInValue(rawMod.features, `${label}.features`, errors);
      errors.push(`${label}.features must be an array.`);
    } else {
      if (rawMod.features.length > QA_TREE_LIMITS.maxFeaturesPerModule) {
        errors.push(
          `${label}.features exceeds maximum of ${QA_TREE_LIMITS.maxFeaturesPerModule} features per module (got ${rawMod.features.length}).`
        );
      }
      const seenFeatureIds = new Set();
      const limit = Math.min(rawMod.features.length, QA_TREE_LIMITS.maxFeaturesPerModule + 5);
      for (let i = 0; i < limit; i++) {
        const f = validateFeature(
          rawMod.features[i],
          `${label}.features[${i}]`,
          seenFeatureIds,
          errors
        );
        if (f) features.push(f);
      }
    }
  }

  return {
    id,
    name,
    ...(description ? { description } : {}),
    ...(domain ? { domain } : {}),
    ...(surface ? { surface } : {}),
    risk,
    codePaths,
    routes,
    lenses,
    features,
  };
}

/**
 * Validate and normalize `.handoff/qa.json` schema v2 `tree` block fail-closed.
 * Accepts optional `{ errors }` array to append validation errors into.
 */
export function validateFunctionalityTree(rawTree, { errors: externalErrors = null } = {}) {
  const localErrors = [];
  const pushErrors = () => {
    if (Array.isArray(externalErrors)) {
      externalErrors.push(...localErrors);
    }
  };

  if (!isPlainObject(rawTree)) {
    localErrors.push('tree must be an object containing a "modules" array.');
    pushErrors();
    return { ok: false, tree: { modules: [] }, errors: localErrors };
  }

  checkKeys(rawTree, TREE_ALLOWED_KEYS, 'tree', localErrors);

  if (!Array.isArray(rawTree.modules)) {
    checkForbiddenHooksInValue(rawTree.modules, 'tree.modules', localErrors);
    localErrors.push('tree.modules must be an array.');
    pushErrors();
    return { ok: false, tree: { modules: [] }, errors: localErrors };
  }

  if (rawTree.modules.length > QA_TREE_LIMITS.maxModules) {
    localErrors.push(
      `tree.modules exceeds maximum of ${QA_TREE_LIMITS.maxModules} modules (got ${rawTree.modules.length}).`
    );
  }

  const modules = [];
  const seenModuleIds = new Set();
  const limit = Math.min(rawTree.modules.length, QA_TREE_LIMITS.maxModules + 5);
  for (let i = 0; i < limit; i++) {
    const mod = validateModule(rawTree.modules[i], `tree.modules[${i}]`, seenModuleIds, localErrors);
    if (mod) modules.push(mod);
  }

  pushErrors();
  return {
    ok: localErrors.length === 0,
    tree: { modules },
    errors: localErrors,
  };
}

function slugifySynthetic(prefix, text, idx) {
  const base = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 44);
  const candidate = base ? `${prefix}-${base}` : `${prefix}-${idx + 1}`;
  return SLUG_ID_RE.test(candidate) ? candidate : `${prefix}-${idx + 1}`;
}

function uniqueSlug(baseSlug, usedSet) {
  let slug = baseSlug.slice(0, 64);
  let counter = 2;
  while (usedSet.has(slug)) {
    const suffix = `-${counter}`;
    slug = `${baseSlug.slice(0, 64 - suffix.length)}${suffix}`;
    counter += 1;
  }
  usedSet.add(slug);
  return slug;
}

function synthesizeV1Modules(manifest) {
  const surfaces = manifest?.surfaces || {};
  const uiRoutes = Array.isArray(surfaces.uiRoutes)
    ? surfaces.uiRoutes.filter((r) => typeof r === 'string' && r.startsWith('/'))
    : [];
  const journeys = Array.isArray(surfaces.criticalJourneys) ? surfaces.criticalJourneys : [];
  const intended = Array.isArray(surfaces.intendedBehaviors) ? surfaces.intendedBehaviors : [];
  const stubbed = Array.isArray(surfaces.stubbedCapabilities) ? surfaces.stubbedCapabilities : [];
  const notTestable = Array.isArray(surfaces.notTestable) ? surfaces.notTestable : [];

  const features = [];
  const usedFeatureIds = new Set();

  for (let i = 0; i < journeys.length; i++) {
    const j = journeys[i];
    const isStr = typeof j === 'string';
    const name = isStr ? j.trim() : typeof j?.name === 'string' ? j.name.trim() : '';
    if (!name) continue;
    const featId = uniqueSlug(slugifySynthetic('journey', name, i), usedFeatureIds);
    const severity = !isStr && j?.severity === 'inconvenience' ? 'inconvenience' : 'blocker';
    const route = !isStr && typeof j?.route === 'string' ? j.route : '';
    const description = !isStr && typeof j?.description === 'string' ? j.description : '';
    const rawAssertions = !isStr && Array.isArray(j?.assertions) ? j.assertions : [];

    const behaviors = [];
    const usedBehaviorIds = new Set();
    if (rawAssertions.length > 0) {
      for (let k = 0; k < rawAssertions.length; k++) {
        const a = typeof rawAssertions[k] === 'string' ? rawAssertions[k].trim() : '';
        if (!a) continue;
        behaviors.push({
          id: uniqueSlug(slugifySynthetic('assert', a, k), usedBehaviorIds),
          title: a,
          kind: 'assertion',
          partition: 'happy',
          severity,
          risk: severity === 'blocker' ? 'high' : 'low',
          ...(route ? { route } : {}),
        });
      }
    } else {
      behaviors.push({
        id: uniqueSlug('assert-1', usedBehaviorIds),
        title: name,
        kind: 'assertion',
        partition: 'happy',
        severity,
        risk: severity === 'blocker' ? 'high' : 'low',
        ...(route ? { route } : {}),
      });
    }

    features.push({
      id: featId,
      name,
      ...(description ? { description } : {}),
      ...(route ? { route } : {}),
      risk: severity === 'blocker' ? 'high' : 'low',
      behaviors,
    });
  }

  const pushGuardrailFeature = (id, name, list, kind) => {
    const clean = list.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim());
    if (clean.length === 0) return;
    const featId = uniqueSlug(id, usedFeatureIds);
    const usedBehaviorIds = new Set();
    features.push({
      id: featId,
      name,
      risk: 'low',
      behaviors: clean.map((text, idx) => ({
        id: uniqueSlug(slugifySynthetic(kind.replace('_', '-'), text, idx), usedBehaviorIds),
        title: text,
        kind,
        partition: 'happy',
        severity: 'inconvenience',
        risk: 'low',
      })),
    });
  };

  pushGuardrailFeature('intended-behaviors', 'Declared Intended Behaviors', intended, 'intended_behavior');
  pushGuardrailFeature('stubbed-capabilities', 'Sandbox Stubbed Capabilities', stubbed, 'stubbed');
  pushGuardrailFeature('not-testable', 'Declared Not-Testable Blind Spots', notTestable, 'not_testable');

  return [
    {
      id: 'default',
      name: 'Default Application Surface',
      description: 'Synthesized L1 module from legacy v1 .handoff/qa.json surfaces.',
      risk: 'medium',
      codePaths: [],
      routes: uiRoutes,
      lenses: [...QA_TREE_LENS_IDS],
      features,
    },
  ];
}

function checkCodePathOnDisk(realRoot, codePath, fsImpl) {
  const norm = normalizeTreeCodePath(codePath, 'codePath');
  if (!norm.ok) {
    return { ok: false, reason: 'invalid_path', detail: norm.error };
  }
  if (norm.value === '.') {
    return { ok: true };
  }

  const candidate = path.resolve(realRoot, norm.value);
  if (!isInsideDir(realRoot, candidate)) {
    return { ok: false, reason: 'path_escape', detail: `Escapes repository root: "${norm.value}"` };
  }

  const segments = norm.value.split('/').filter(Boolean);
  let current = realRoot;
  for (const seg of segments) {
    current = path.join(current, seg);
    let lstat;
    try {
      lstat = fsImpl.lstatSync(current);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { ok: false, reason: 'missing', detail: `Path does not exist on disk: "${norm.value}"` };
      }
      return { ok: false, reason: 'unreadable', detail: err.message || 'Cannot inspect path' };
    }

    if (lstat.isSymbolicLink()) {
      let realCurrent;
      try {
        realCurrent = fsImpl.realpathSync(current);
      } catch {
        return {
          ok: false,
          reason: 'unresolvable_symlink',
          detail: `Unresolvable symlink: "${norm.value}"`,
        };
      }
      if (!isInsideDir(realRoot, realCurrent)) {
        return {
          ok: false,
          reason: 'symlink_escape',
          detail: `Symlink escapes repository root: "${norm.value}"`,
        };
      }
    }
  }

  try {
    const realTarget = fsImpl.realpathSync(candidate);
    if (!isInsideDir(realRoot, realTarget)) {
      return {
        ok: false,
        reason: 'symlink_escape',
        detail: `Symlink escapes repository root: "${norm.value}"`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      reason: err && err.code === 'ENOENT' ? 'missing' : 'unreadable',
      detail: err?.message || `Path cannot be resolved: "${norm.value}"`,
    };
  }

  return { ok: true };
}

function checkTestRefOnDisk(realRoot, testRef, fsImpl) {
  const norm = normalizeTreeCodePath(testRef, 'testRef');
  if (!norm.ok) {
    return { ok: false, reason: 'invalid_path', detail: norm.error };
  }
  if (norm.value === '.') {
    return { ok: false, reason: 'not_a_file', detail: 'Test ref must reference a file, not ".".' };
  }
  const baseCheck = checkCodePathOnDisk(realRoot, norm.value, fsImpl);
  if (!baseCheck.ok) return baseCheck;

  try {
    const realTarget = fsImpl.realpathSync(path.resolve(realRoot, norm.value));
    const st = fsImpl.statSync(realTarget);
    if (!st.isFile()) {
      return {
        ok: false,
        reason: 'not_a_file',
        detail: `Test ref is not a regular file: "${norm.value}"`,
      };
    }
  } catch (err) {
    return {
      ok: false,
      reason: err && err.code === 'ENOENT' ? 'missing' : 'unreadable',
      detail: err?.message || `Test ref cannot be inspected: "${norm.value}"`,
    };
  }
  return { ok: true };
}

function buildCompiledArtifacts(rawModules, { synthesized = false, schemaVersion = 2 } = {}) {
  const byNodeId = {};
  const counts = {
    modules: 0,
    features: 0,
    behaviors: 0,
    assertions: 0,
    intendedBehaviors: 0,
    stubbed: 0,
    notTestable: 0,
  };

  const compiledModules = [];
  for (const mod of rawModules) {
    const modNodeId = mod.id;
    const modRoutes = Array.isArray(mod.routes) ? [...mod.routes] : [];
    const modCodePaths = Array.isArray(mod.codePaths) ? [...mod.codePaths] : [];
    const modLenses = Array.isArray(mod.lenses) ? [...mod.lenses] : [];

    const compiledFeatures = [];
    for (const feat of Array.isArray(mod.features) ? mod.features : []) {
      const featNodeId = `${mod.id}/${feat.id}`;
      const featRoutes = [];
      const seenFeatRoutes = new Set();
      if (feat.route) {
        seenFeatRoutes.add(feat.route);
        featRoutes.push(feat.route);
      }
      for (const r of Array.isArray(feat.routes) ? feat.routes : []) {
        if (r && !seenFeatRoutes.has(r)) {
          seenFeatRoutes.add(r);
          featRoutes.push(r);
        }
      }
      const featCodePaths = Array.isArray(feat.codePaths) ? [...feat.codePaths] : [];
      const featSurface = feat.surface || mod.surface || '';

      const compiledBehaviors = [];
      for (const beh of Array.isArray(feat.behaviors) ? feat.behaviors : []) {
        const behNodeId = `${mod.id}/${feat.id}/${beh.id}`;
        const kind = beh.kind || 'assertion';
        const effectiveRoute = beh.route || featRoutes[0] || modRoutes[0] || '';
        const effectiveSurface = beh.surface || featSurface || '';
        const compiledBeh = {
          ...beh,
          ...(Array.isArray(beh.steps) ? { steps: [...beh.steps] } : {}),
          ...(Array.isArray(beh.testRefs) ? { testRefs: [...beh.testRefs] } : {}),
          kind,
          partition: beh.partition || 'happy',
          severity: beh.severity || 'blocker',
          risk: beh.risk || 'medium',
          nodeId: behNodeId,
          level: 3,
          moduleId: mod.id,
          featureId: feat.id,
          behaviorId: beh.id,
          ...(effectiveRoute ? { effectiveRoute } : {}),
          ...(effectiveSurface ? { effectiveSurface } : {}),
        };
        compiledBehaviors.push(compiledBeh);
        byNodeId[behNodeId] = compiledBeh;

        counts.behaviors += 1;
        if (kind === 'assertion') counts.assertions += 1;
        else if (kind === 'intended_behavior') counts.intendedBehaviors += 1;
        else if (kind === 'stubbed') counts.stubbed += 1;
        else if (kind === 'not_testable') counts.notTestable += 1;
      }

      const compiledFeat = {
        ...feat,
        ...(Array.isArray(feat.steps) ? { steps: [...feat.steps] } : {}),
        ...(Array.isArray(feat.testRefs) ? { testRefs: [...feat.testRefs] } : {}),
        risk: feat.risk || 'medium',
        routes: featRoutes,
        codePaths: featCodePaths,
        nodeId: featNodeId,
        level: 2,
        moduleId: mod.id,
        featureId: feat.id,
        ...(featSurface ? { effectiveSurface: featSurface } : {}),
        behaviors: compiledBehaviors,
      };
      compiledFeatures.push(compiledFeat);
      byNodeId[featNodeId] = compiledFeat;
      counts.features += 1;
    }

    const compiledMod = {
      ...mod,
      risk: mod.risk || 'medium',
      codePaths: modCodePaths,
      routes: modRoutes,
      lenses: modLenses,
      nodeId: modNodeId,
      level: 1,
      moduleId: mod.id,
      ...(synthesized ? { synthesized: true } : {}),
      features: compiledFeatures,
    };
    compiledModules.push(compiledMod);
    byNodeId[modNodeId] = compiledMod;
    counts.modules += 1;
  }

  return {
    schemaVersion,
    synthesized,
    modules: compiledModules,
    byNodeId,
    counts,
  };
}

/**
 * Compile a v1 or v2 `.handoff/qa.json` manifest into a normalized Functionality Tree
 * with deterministic `nodeId`s, counts, `byNodeId` lookup, and optional disk `codePaths`
 * verification producing explicit `danglingCodePaths` warnings.
 */
export function compileFunctionalityTree(
  manifest,
  { repoRoot = null, verifyCodePaths = false, fsImpl = fs } = {}
) {
  const hasExplicitTree =
    manifest &&
    typeof manifest === 'object' &&
    isPlainObject(manifest.tree) &&
    Array.isArray(manifest.tree.modules);

  const synthesized = !hasExplicitTree;
  const schemaVersion = hasExplicitTree ? manifest.schemaVersion || 2 : manifest?.schemaVersion || 1;
  const rawModules = hasExplicitTree ? manifest.tree.modules : synthesizeV1Modules(manifest);

  const compiled = buildCompiledArtifacts(rawModules, { synthesized, schemaVersion });
  const danglingCodePaths = [];
  const danglingTestRefs = [];

  if (verifyCodePaths && repoRoot) {
    let realRoot = null;
    try {
      realRoot = fsImpl.realpathSync(path.resolve(repoRoot));
    } catch (err) {
      danglingCodePaths.push({
        nodeId: '',
        moduleId: '',
        codePath: '.',
        reason: 'invalid_repo_root',
        detail: `Repository root cannot be resolved: ${err.message}`,
      });
    }

    if (realRoot) {
      for (const mod of compiled.modules) {
        for (const cp of mod.codePaths || []) {
          const check = checkCodePathOnDisk(realRoot, cp, fsImpl);
          if (!check.ok) {
            danglingCodePaths.push({
              nodeId: mod.nodeId,
              moduleId: mod.id,
              codePath: cp,
              reason: check.reason,
              detail: check.detail,
            });
          }
        }
        for (const feat of mod.features || []) {
          for (const cp of feat.codePaths || []) {
            const check = checkCodePathOnDisk(realRoot, cp, fsImpl);
            if (!check.ok) {
              danglingCodePaths.push({
                nodeId: feat.nodeId,
                moduleId: mod.id,
                featureId: feat.id,
                codePath: cp,
                reason: check.reason,
                detail: check.detail,
              });
            }
          }
          for (const tr of feat.testRefs || []) {
            const check = checkTestRefOnDisk(realRoot, tr, fsImpl);
            if (!check.ok) {
              danglingTestRefs.push({
                nodeId: feat.nodeId,
                moduleId: mod.id,
                featureId: feat.id,
                testRef: tr,
                reason: check.reason,
                detail: check.detail,
              });
            }
          }
          for (const beh of feat.behaviors || []) {
            for (const tr of beh.testRefs || []) {
              const check = checkTestRefOnDisk(realRoot, tr, fsImpl);
              if (!check.ok) {
                danglingTestRefs.push({
                  nodeId: beh.nodeId,
                  moduleId: mod.id,
                  featureId: feat.id,
                  behaviorId: beh.id,
                  testRef: tr,
                  reason: check.reason,
                  detail: check.detail,
                });
              }
            }
          }
        }
      }
    }
  }

  return {
    ...compiled,
    danglingCodePaths,
    danglingTestRefs,
  };
}

/**
 * Project a v2 Functionality Tree down into legacy v1 `surfaces` shape
 * (`{ uiRoutes, apiSpecPath, criticalJourneys, intendedBehaviors, stubbedCapabilities, notTestable }`)
 * so `coverage.js` and `prompts.js` consume v2 trees with zero duplicate oracle logic.
 * Idempotent when re-run against already-projected surfaces.
 */
export function projectTreeToLegacySurfaces(tree, existingSurfaces = null) {
  const base = isPlainObject(existingSurfaces) ? existingSurfaces : {};
  const modules = Array.isArray(tree?.modules) ? tree.modules : [];

  const uiRoutes = [];
  const seenRoutes = new Set();
  const addRoute = (r) => {
    if (typeof r !== 'string') return;
    const clean = r.trim();
    if (!clean || !clean.startsWith('/') || ROUTE_UNSAFE_RE.test(clean)) return;
    if (!seenRoutes.has(clean)) {
      seenRoutes.add(clean);
      uiRoutes.push(clean);
    }
  };

  for (const r of Array.isArray(base.uiRoutes) ? base.uiRoutes : []) addRoute(r);

  const criticalJourneys = [];
  const seenJourneyNames = new Set();
  for (const j of Array.isArray(base.criticalJourneys) ? base.criticalJourneys : []) {
    const key = (typeof j === 'string' ? j : j?.name || '').trim().toLowerCase();
    if (!key || seenJourneyNames.has(key)) continue;
    seenJourneyNames.add(key);
    criticalJourneys.push(typeof j === 'string' ? j.trim() : { ...j });
  }

  const pushUniqueString = (target, seen, val) => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    target.push(trimmed);
  };

  const intendedBehaviors = [];
  const seenIntended = new Set();
  for (const item of Array.isArray(base.intendedBehaviors) ? base.intendedBehaviors : []) {
    pushUniqueString(intendedBehaviors, seenIntended, item);
  }

  const stubbedCapabilities = [];
  const seenStubbed = new Set();
  for (const item of Array.isArray(base.stubbedCapabilities) ? base.stubbedCapabilities : []) {
    pushUniqueString(stubbedCapabilities, seenStubbed, item);
  }

  const notTestable = [];
  const seenNotTestable = new Set();
  for (const item of Array.isArray(base.notTestable) ? base.notTestable : []) {
    pushUniqueString(notTestable, seenNotTestable, item);
  }

  for (const mod of modules) {
    const modRoutes = Array.isArray(mod.routes) ? mod.routes : [];
    for (const r of modRoutes) addRoute(r);

    for (const feat of Array.isArray(mod.features) ? mod.features : []) {
      const featRoutes = [];
      if (feat.route) {
        addRoute(feat.route);
        featRoutes.push(feat.route);
      }
      for (const r of Array.isArray(feat.routes) ? feat.routes : []) {
        addRoute(r);
        if (!featRoutes.includes(r)) featRoutes.push(r);
      }

      const assertionTitles = [];
      const seenAssertions = new Set();
      let hasBlockerAssertion = false;
      let firstAssertionRoute = '';

      for (const beh of Array.isArray(feat.behaviors) ? feat.behaviors : []) {
        if (beh.route) addRoute(beh.route);
        const kind = beh.kind || 'assertion';
        const title = typeof beh.title === 'string' ? beh.title.trim() : '';
        if (!title) continue;

        if (kind === 'assertion') {
          if (!firstAssertionRoute && beh.route) firstAssertionRoute = beh.route;
          if ((beh.severity || 'blocker') === 'blocker') hasBlockerAssertion = true;
          const aKey = title.toLowerCase();
          if (!seenAssertions.has(aKey)) {
            seenAssertions.add(aKey);
            assertionTitles.push(title);
          }
        } else if (kind === 'intended_behavior') {
          pushUniqueString(intendedBehaviors, seenIntended, title);
        } else if (kind === 'stubbed') {
          pushUniqueString(stubbedCapabilities, seenStubbed, title);
        } else if (kind === 'not_testable') {
          pushUniqueString(notTestable, seenNotTestable, title);
        }
      }

      if (assertionTitles.length > 0) {
        const baseName = `${mod.name}: ${feat.name}`;
        const primaryRoute = featRoutes[0] || firstAssertionRoute || modRoutes[0] || '';
        const severity = hasBlockerAssertion ? 'blocker' : 'inconvenience';

        // Chunk assertions into <=12 per projected journey so v1 journey validation invariants stay idempotent
        for (let offset = 0; offset < assertionTitles.length; offset += MAX_ASSERTIONS_PER_PROJECTED_JOURNEY) {
          const chunk = assertionTitles.slice(offset, offset + MAX_ASSERTIONS_PER_PROJECTED_JOURNEY);
          const partIndex = Math.floor(offset / MAX_ASSERTIONS_PER_PROJECTED_JOURNEY) + 1;
          const journeyName =
            assertionTitles.length > MAX_ASSERTIONS_PER_PROJECTED_JOURNEY
              ? `${baseName} (part ${partIndex})`
              : baseName;
          const key = journeyName.toLowerCase();
          if (seenJourneyNames.has(key)) continue;
          seenJourneyNames.add(key);

          criticalJourneys.push({
            name: journeyName,
            ...(primaryRoute ? { route: primaryRoute } : {}),
            ...(typeof feat.description === 'string' && feat.description.trim()
              ? { description: feat.description.trim() }
              : {}),
            severity,
            assertions: chunk,
          });
        }
      }
    }
  }

  return {
    uiRoutes,
    apiSpecPath: typeof base.apiSpecPath === 'string' ? base.apiSpecPath : '',
    criticalJourneys,
    intendedBehaviors,
    stubbedCapabilities,
    notTestable,
  };
}

/**
 * Match repo-relative diff paths against a Functionality Tree's module & feature `codePaths`.
 */
export function matchDiffPathsToTreeModules(tree, diffPaths = []) {
  const modules = Array.isArray(tree?.modules) ? tree.modules : [];
  const cleanDiffPaths = [];
  const seenDiff = new Set();
  for (const p of Array.isArray(diffPaths) ? diffPaths : []) {
    const norm = normalizeTreeCodePath(p, 'diffPath');
    if (norm.ok && !seenDiff.has(norm.value)) {
      seenDiff.add(norm.value);
      cleanDiffPaths.push(norm.value);
    }
  }

  const changedPathsByModule = {};
  const matchedModuleIds = [];
  const matchedFileSet = new Set();

  for (const mod of modules) {
    const effectiveCodePaths = [];
    const seenCp = new Set();
    const addCp = (cp) => {
      const norm = normalizeTreeCodePath(cp, 'codePath');
      if (norm.ok && !seenCp.has(norm.value)) {
        seenCp.add(norm.value);
        effectiveCodePaths.push(norm.value);
      }
    };
    for (const cp of Array.isArray(mod.codePaths) ? mod.codePaths : []) addCp(cp);
    for (const feat of Array.isArray(mod.features) ? mod.features : []) {
      for (const cp of Array.isArray(feat.codePaths) ? feat.codePaths : []) addCp(cp);
    }

    const hits = [];
    for (const filePath of cleanDiffPaths) {
      const matched = effectiveCodePaths.some(
        (cp) => cp === '.' || filePath === cp || filePath.startsWith(`${cp}/`)
      );
      if (matched) {
        hits.push(filePath);
        matchedFileSet.add(filePath);
      }
    }

    changedPathsByModule[mod.id] = hits;
    if (hits.length > 0) {
      matchedModuleIds.push(mod.id);
    }
  }

  const unmatchedPaths = cleanDiffPaths.filter((p) => !matchedFileSet.has(p));

  return {
    changedPathsByModule,
    matchedModuleIds,
    unmatchedPaths,
  };
}

/**
 * Per-module Test Impact Analysis (TIA) staleness engine.
 * Classifies each module as `'fresh' | 'stale' | 'stale_unknown_base'`.
 */
export function computeTreeStaleness({
  tree,
  changedPathsByModule = {},
  staleUnknownBase = false,
} = {}) {
  const modules = Array.isArray(tree?.modules) ? tree.modules : [];
  const isMap = changedPathsByModule instanceof Map;
  const unknownBase = Boolean(staleUnknownBase);

  const modulesById = {};
  const staleModuleIds = [];
  const freshModuleIds = [];

  for (const mod of modules) {
    const rawList = isMap
      ? changedPathsByModule.get(mod.id)
      : isPlainObject(changedPathsByModule)
        ? changedPathsByModule[mod.id]
        : [];
    const changedPaths = [];
    const seen = new Set();
    for (const item of Array.isArray(rawList) ? rawList : []) {
      if (typeof item !== 'string') continue;
      const clean = item.trim().replace(/\\/g, '/').replace(/^\.\//, '');
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        changedPaths.push(clean);
      }
    }

    const status = unknownBase
      ? 'stale_unknown_base'
      : changedPaths.length > 0
        ? 'stale'
        : 'fresh';
    const stale = status !== 'fresh';

    modulesById[mod.id] = {
      moduleId: mod.id,
      name: mod.name || mod.id,
      risk: mod.risk || 'medium',
      status,
      stale,
      changedPaths,
    };

    if (stale) staleModuleIds.push(mod.id);
    else freshModuleIds.push(mod.id);
  }

  return {
    staleUnknownBase: unknownBase,
    staleModuleIds,
    freshModuleIds,
    modulesById,
    summary: {
      total: modules.length,
      stale: staleModuleIds.length,
      fresh: freshModuleIds.length,
      staleUnknownBase: unknownBase,
    },
  };
}

/**
 * Filter a raw or compiled Functionality Tree down to a requested subset of L1 `moduleId`
 * and/or L2 `moduleId/featureId` scopes for focused QA runs and targeted bug hunts.
 */
export function filterTreeByScopes(tree, scopes = []) {
  const requested = [];
  const requestedSet = new Set();
  const iterable = scopes instanceof Set ? [...scopes] : Array.isArray(scopes) ? scopes : [];
  for (const rawScope of iterable) {
    if (typeof rawScope !== 'string') continue;
    const clean = rawScope.trim();
    if (clean && !requestedSet.has(clean)) {
      requestedSet.add(clean);
      requested.push(clean);
    }
  }

  const wholeModules = new Set();
  const featuresByModule = new Map();
  for (const scope of requested) {
    if (!scope.includes('/')) {
      wholeModules.add(scope);
      continue;
    }
    const parts = scope.split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) continue;
    const [modId, featId] = parts;
    if (!featuresByModule.has(modId)) {
      featuresByModule.set(modId, new Set());
    }
    featuresByModule.get(modId).add(featId);
  }

  const allModules = Array.isArray(tree?.modules) ? tree.modules : [];
  const filteredModules = [];
  const matchedScopes = new Set();
  const matchedModuleSet = new Set();

  for (const mod of allModules) {
    const modFeats = Array.isArray(mod.features) ? mod.features : [];
    const reqFeatSet = featuresByModule.get(mod.id);

    if (wholeModules.has(mod.id)) {
      filteredModules.push(mod);
      matchedScopes.add(mod.id);
      matchedModuleSet.add(mod.id);
      if (reqFeatSet) {
        for (const feat of modFeats) {
          if (reqFeatSet.has(feat.id)) {
            matchedScopes.add(`${mod.id}/${feat.id}`);
          }
        }
      }
      continue;
    }

    if (reqFeatSet && reqFeatSet.size > 0) {
      const matchedFeats = modFeats.filter((f) => reqFeatSet.has(f.id));
      if (matchedFeats.length > 0) {
        for (const feat of matchedFeats) {
          matchedScopes.add(`${mod.id}/${feat.id}`);
        }
        filteredModules.push({
          ...mod,
          features: matchedFeats,
        });
        matchedModuleSet.add(mod.id);
      }
    }
  }

  const filteredScopes = requested.filter((s) => matchedScopes.has(s));
  const missingScopes = requested.filter((s) => !matchedScopes.has(s));
  const filteredModuleIds = filteredModules.map((m) => m.id);
  const missingModuleIds = requested.filter((s) => !s.includes('/') && !matchedScopes.has(s));

  const isCompiled =
    isPlainObject(tree) && (isPlainObject(tree.byNodeId) || isPlainObject(tree.counts));

  if (!isCompiled) {
    return {
      modules: filteredModules,
      filteredScopes,
      missingScopes,
      filteredModuleIds,
      missingModuleIds,
    };
  }

  const recomputed = buildCompiledArtifacts(filteredModules, {
    synthesized: Boolean(tree.synthesized),
    schemaVersion: tree.schemaVersion || 2,
  });

  const keepDangling = (d) => {
    if (!d.moduleId) return true;
    if (d.nodeId && recomputed.byNodeId[d.nodeId]) return true;
    return !d.featureId && matchedModuleSet.has(d.moduleId);
  };

  const danglingCodePaths = Array.isArray(tree.danglingCodePaths)
    ? tree.danglingCodePaths.filter(keepDangling)
    : [];
  const danglingTestRefs = Array.isArray(tree.danglingTestRefs)
    ? tree.danglingTestRefs.filter(keepDangling)
    : [];

  return {
    ...recomputed,
    danglingCodePaths,
    danglingTestRefs,
    filteredScopes,
    missingScopes,
    filteredModuleIds,
    missingModuleIds,
  };
}

/**
 * Filter a raw or compiled Functionality Tree down to a requested subset of L1 `moduleIds`
 * for module-scoped bug hunts and focused QA runs.
 * Backwards-compatible wrapper around `filterTreeByScopes()`.
 */
export function filterTreeByModuleIds(tree, moduleIds = []) {
  const res = filterTreeByScopes(tree, moduleIds);
  const { filteredScopes: _fs, missingScopes: _ms, ...compat } = res;
  return compat;
}

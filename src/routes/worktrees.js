import path from 'node:path';
import { slugify } from '../core/markdown.js';
import { normalizeWorktreeSettings } from '../core/worktree-policy.js';
import { requireOperatorSession } from '../core/security.js';
import { resolveSecurityProfile, isFeatureEnabled } from '../core/hardening.js';

const MIN_MAX_PARALLEL = 1;
const MAX_MAX_PARALLEL = 4;
const TRAVERSAL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:$|[\\/])/;
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function createValidationError(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

function validateProjectSlug(raw, label = 'project') {
  if (typeof raw !== 'string') {
    throw createValidationError(`Invalid ${label}: must be a non-empty project slug string.`);
  }
  if (
    !raw ||
    raw === 'general' ||
    FORBIDDEN_OBJECT_KEYS.has(raw) ||
    raw.includes('\0') ||
    raw.includes('/') ||
    raw.includes('\\') ||
    raw.includes('..') ||
    raw !== slugify(raw)
  ) {
    throw createValidationError(`Invalid ${label} slug "${raw}".`);
  }
  return raw;
}

function validateWorktreeRoot(raw, label = 'worktreeRoot') {
  if (typeof raw !== 'string') {
    throw createValidationError(`Invalid ${label}: must be a string path (or empty string to reset).`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (trimmed.includes('\0')) {
    throw createValidationError(`Invalid ${label}: NUL bytes are not allowed.`);
  }
  if (trimmed.startsWith('~')) {
    throw createValidationError(`Invalid ${label}: home-relative "~" paths are not allowed; use an absolute path.`);
  }
  if (TRAVERSAL_SEGMENT_RE.test(trimmed)) {
    throw createValidationError(`Invalid ${label}: path traversal ("..") is not allowed.`);
  }
  if (!path.isAbsolute(trimmed)) {
    throw createValidationError(`Invalid ${label}: must be an absolute path.`);
  }
  return trimmed;
}

function validateAndClampMaxParallel(raw, label = 'maxParallel') {
  if (raw === null || raw === undefined || typeof raw === 'boolean') {
    throw createValidationError(`Invalid ${label}: must be a finite number between ${MIN_MAX_PARALLEL} and ${MAX_MAX_PARALLEL}.`);
  }
  if (typeof raw === 'string' && raw.trim() === '') {
    throw createValidationError(`Invalid ${label}: must be a finite number between ${MIN_MAX_PARALLEL} and ${MAX_MAX_PARALLEL}.`);
  }
  if (typeof raw !== 'number' && typeof raw !== 'string') {
    throw createValidationError(`Invalid ${label}: must be a finite number between ${MIN_MAX_PARALLEL} and ${MAX_MAX_PARALLEL}.`);
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw createValidationError(`Invalid ${label}: must be a finite number.`);
  }
  return Math.max(MIN_MAX_PARALLEL, Math.min(MAX_MAX_PARALLEL, Math.floor(parsed)));
}

function validateWorktreeSettingsPatch(body) {
  if (!isPlainObject(body)) {
    throw createValidationError('Request body must be a JSON object.');
  }

  const patch = {};

  const hasDefaultCamel = hasOwn(body, 'defaultMaxParallel');
  const hasDefaultSnake = hasOwn(body, 'default_max_parallel');
  if (hasDefaultCamel || hasDefaultSnake) {
    let val;
    if (hasDefaultSnake) {
      val = validateAndClampMaxParallel(body.default_max_parallel, 'default_max_parallel');
    }
    if (hasDefaultCamel) {
      val = validateAndClampMaxParallel(body.defaultMaxParallel, 'defaultMaxParallel');
    }
    patch.defaultMaxParallel = val;
  }

  const hasRootCamel = hasOwn(body, 'worktreeRoot');
  const hasRootSnake = hasOwn(body, 'worktree_root');
  if (hasRootCamel || hasRootSnake) {
    let val;
    if (hasRootSnake) {
      val = validateWorktreeRoot(body.worktree_root, 'worktree_root');
    }
    if (hasRootCamel) {
      val = validateWorktreeRoot(body.worktreeRoot, 'worktreeRoot');
    }
    patch.worktreeRoot = val;
  }

  const hasByProjectCamel = hasOwn(body, 'byProject');
  const hasByProjectSnake = hasOwn(body, 'by_project');
  if (hasByProjectCamel || hasByProjectSnake) {
    const mergedByProject = {};
    const applyMap = (rawMap, label) => {
      if (!isPlainObject(rawMap)) {
        throw createValidationError(`Invalid ${label}: must be a plain object keyed by project slug.`);
      }
      for (const [slugKey, entry] of Object.entries(rawMap)) {
        const cleanSlug = validateProjectSlug(slugKey, `${label} key`);
        if (entry === null) {
          mergedByProject[cleanSlug] = null;
          continue;
        }
        if (!isPlainObject(entry)) {
          throw createValidationError(`Invalid ${label}["${cleanSlug}"]: must be an object or null.`);
        }
        const cleanEntry = {};
        if (hasOwn(entry, 'enabled')) {
          if (typeof entry.enabled !== 'boolean') {
            throw createValidationError(`Invalid ${label}["${cleanSlug}"].enabled: must be a boolean.`);
          }
          cleanEntry.enabled = entry.enabled;
        }
        const hasMpCamel = hasOwn(entry, 'maxParallel');
        const hasMpSnake = hasOwn(entry, 'max_parallel');
        if (hasMpCamel || hasMpSnake) {
          let clamped;
          if (hasMpSnake) {
            clamped = validateAndClampMaxParallel(entry.max_parallel, `${label}["${cleanSlug}"].max_parallel`);
          }
          if (hasMpCamel) {
            clamped = validateAndClampMaxParallel(entry.maxParallel, `${label}["${cleanSlug}"].maxParallel`);
          }
          cleanEntry.maxParallel = clamped;
        }
        mergedByProject[cleanSlug] = cleanEntry;
      }
    };
    if (hasByProjectSnake) applyMap(body.by_project, 'by_project');
    if (hasByProjectCamel) applyMap(body.byProject, 'byProject');
    patch.byProject = mergedByProject;
  }

  const hasProject = hasOwn(body, 'project');
  const hasEnabled = hasOwn(body, 'enabled');
  const hasReset = hasOwn(body, 'reset');
  const hasMpCamel = hasOwn(body, 'maxParallel');
  const hasMpSnake = hasOwn(body, 'max_parallel');

  if (hasProject) {
    patch.project = validateProjectSlug(body.project, 'project');
    if (hasReset) {
      if (typeof body.reset !== 'boolean') {
        throw createValidationError('Invalid reset: must be a boolean.');
      }
      patch.reset = body.reset;
    }
    if (hasEnabled) {
      if (body.enabled !== null && typeof body.enabled !== 'boolean') {
        throw createValidationError('Invalid enabled: must be a boolean or null.');
      }
      patch.enabled = body.enabled;
    }
    if (hasMpCamel || hasMpSnake) {
      let clamped;
      if (hasMpSnake) {
        clamped = validateAndClampMaxParallel(body.max_parallel, 'max_parallel');
      }
      if (hasMpCamel) {
        clamped = validateAndClampMaxParallel(body.maxParallel, 'maxParallel');
      }
      patch.maxParallel = clamped;
    }
  } else if (hasEnabled || hasReset || hasMpCamel || hasMpSnake) {
    throw createValidationError('Field "project" is required when setting enabled, maxParallel, or reset.');
  }

  return patch;
}

async function buildWorktreeSettingsResponse(store, effectiveCfg, preloadedSettings = null) {
  const [worktreeSettings, dashboard] = await Promise.all([
    preloadedSettings
      ? Promise.resolve(preloadedSettings)
      : typeof store.getWorktreeSettings === 'function'
        ? store.getWorktreeSettings()
        : Promise.resolve(normalizeWorktreeSettings({})),
    typeof store.getRunnerDashboard === 'function'
      ? store.getRunnerDashboard()
      : Promise.resolve({ runners: [] }),
  ]);

  const security = resolveSecurityProfile(effectiveCfg);
  const parallelWorktreesEnabled = isFeatureEnabled(effectiveCfg, 'parallelWorktrees');
  const onlineRunners = (dashboard?.runners || []).filter((r) => Boolean(r?.is_online));
  const maxRunnerConcurrency =
    onlineRunners.length > 0
      ? Math.max(
          ...onlineRunners.map((r) => {
            const parsed = Number(r?.max_concurrency);
            return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1;
          })
        )
      : 0;

  return {
    worktreeSettings,
    parallelWorktreesEnabled,
    securityProfile: security.profile,
    maxRunnerConcurrency,
    onlineRunnerCount: onlineRunners.length,
  };
}

/**
 * Parallel Git Worktrees Settings HTTP routes (FEAT-093).
 * Extracted from src/server.js to keep server routing modular and cohesive.
 */
export function createWorktreeHandlers({
  store,
  hub = null,
  sendJson,
  readJsonBody,
  resolveConfig = null,
  getAuthState = null,
}) {
  async function handleWorktreeRoutes(req, res, { method, pathname, cfg, authState }) {
    if (pathname !== '/api/settings/worktrees') return false;

    const effectiveCfg = cfg ?? (typeof resolveConfig === 'function' ? resolveConfig() : {});
    const effectiveAuth =
      authState ??
      (typeof getAuthState === 'function'
        ? await getAuthState(req, effectiveCfg)
        : { username: 'user' });

    if (method === 'GET') {
      const payload = await buildWorktreeSettingsResponse(store, effectiveCfg);
      sendJson(res, 200, payload);
      return true;
    }

    if (method === 'PUT' || method === 'PATCH') {
      if (
        !requireOperatorSession(effectiveAuth, res, {
          sendJson,
          message: 'Runner bearer tokens cannot modify worktree settings.',
        })
      ) {
        return true;
      }

      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err?.status || 400, { error: err?.message || 'Invalid JSON request body.' });
        return true;
      }

      let validatedPatch;
      try {
        validatedPatch = validateWorktreeSettingsPatch(body);
      } catch (err) {
        sendJson(res, err?.status || 400, { error: err?.message || 'Invalid worktree settings payload.' });
        return true;
      }

      const worktreeSettings = await store.saveWorktreeSettings(validatedPatch);
      hub?.emitGlobal('settings_updated', { worktreeSettings });
      const payload = await buildWorktreeSettingsResponse(store, effectiveCfg, worktreeSettings);
      sendJson(res, 200, payload);
      return true;
    }

    return false;
  }

  return { handleWorktreeRoutes };
}

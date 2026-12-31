import fs from 'node:fs';
import path from 'node:path';
import { QA_CRITICAL_JOURNEY_SEVERITIES } from './coverage.js';
import {
  QA_TREE_LIMITS,
  validateFunctionalityTree,
  projectTreeToLegacySurfaces,
} from './functionality-tree.js';

export const QA_MANIFEST_REL_PATH = '.handoff/qa.json';

export const QA_ORACLE_LIMITS = Object.freeze({
  maxAssertionsPerJourney: 12,
  maxAssertionLength: 300,
  maxIntendedBehaviors: 20,
  maxStubbedCapabilities: 20,
  maxNotTestable: 20,
  maxDeclarationLength: 300,
});

const CRITICAL_JOURNEY_SEVERITY_SET = new Set(QA_CRITICAL_JOURNEY_SEVERITIES);

export const SUPPORTED_QA_ADAPTERS = Object.freeze([
  'node-http',
  'python-uvicorn',
  'python-module',
  'mcp-stdio',
  'static-dir',
]);

const ADAPTER_SET = new Set(SUPPORTED_QA_ADAPTERS);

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

const TOP_LEVEL_ALLOWED_KEYS = new Set([
  'schemaVersion',
  'runtime',
  'readiness',
  'isolation',
  'surfaces',
  'tree',
  'mcpServers',
  'plugins',
  'env',
  'tempDataEnvVar',
  'ttlMs',
]);

const RUNTIME_ALLOWED_KEYS = new Set([
  'adapter',
  'entry',
  'dir',
  'module',
  'factory',
  'portEnvVar',
  'hostEnvVar',
  'tempDataEnvVar',
  'env',
]);

const READINESS_ALLOWED_KEYS = new Set([
  'method',
  'path',
  'expectedStatus',
  'timeoutMs',
  'intervalMs',
]);

const ISOLATION_ALLOWED_KEYS = new Set(['tempDataEnvVar']);

const SURFACES_ALLOWED_KEYS = new Set([
  'uiRoutes',
  'apiSpecPath',
  'criticalJourneys',
  'intendedBehaviors',
  'stubbedCapabilities',
  'notTestable',
]);

const CRITICAL_JOURNEY_ALLOWED_KEYS = new Set([
  'name',
  'route',
  'description',
  'assertions',
  'severity',
]);

const MCP_SERVER_ALLOWED_KEYS = new Set(['name', 'runtime', 'entry', 'module', 'env']);

const RESERVED_SANDBOX_ENV_KEYS = new Set([
  'HOST',
  'PORT',
  'TMPDIR',
  'TMP',
  'TEMP',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
]);

const DENIED_ENV_EXACT = new Set([
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'LD_AUDIT',
  'NODE_OPTIONS',
  'NODE_PATH',
  'PYTHONPATH',
  'PYTHONHOME',
  'PYTHONSTARTUP',
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'IFS',
  'ENV',
  'BASH_ENV',
  'DATABASE_URL',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CODEX_API_KEY',
  'NPM_TOKEN',
  'DOCKER_HOST',
  'SSH_AUTH_SOCK',
  'KUBECONFIG',
]);

const DENIED_ENV_PREFIXES = ['DYLD_', 'LD_', 'HANDOFF_', 'AWS_'];

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const PYTHON_MODULE_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/;
const UVICORN_ENTRY_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*:[A-Za-z_][A-Za-z0-9_]*$/;
const PLUGIN_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const NODE_ENTRY_EXT_RE = /\.(?:js|mjs|cjs)$/i;
const PYTHON_ENTRY_EXT_RE = /\.py$/i;
const MCP_ENTRY_EXT_RE = /\.(?:js|mjs|cjs|py)$/i;
const ROUTE_UNSAFE_RE = /[\s\0\r\n]|(?:^|\/)\.\.(?:\/|$)|:\/\//;

const MIN_TTL_MS = 1000;
const MAX_TTL_MS = 300000;

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isInsideDir(realRoot, targetPath) {
  return targetPath === realRoot || targetPath.startsWith(realRoot + path.sep);
}

/**
 * Returns true if an environment variable name is blocked by the QA sandbox denylist.
 */
export function isDeniedQaEnvVar(name) {
  const key = String(name || '').trim().toUpperCase();
  if (!key) return true;
  if (DENIED_ENV_EXACT.has(key)) return true;
  return DENIED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix));
}

function validateRelativePathSyntax(relPath, label = 'path') {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    return { ok: false, error: `${label} must be a non-empty relative path.` };
  }
  const raw = relPath.trim();
  if (raw.includes('\0') || /[\r\n]/.test(raw)) {
    return { ok: false, error: `${label} contains invalid control characters.` };
  }
  if (raw.startsWith('~') || path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith('\\')) {
    return { ok: false, error: `${label} must be a repo-relative path (got "${raw}").` };
  }
  const parts = raw.split(/[\\/]+/);
  if (parts.some((seg) => seg === '..')) {
    return { ok: false, error: `${label} must not traverse outside repository root ("${raw}").` };
  }
  return { ok: true, value: raw };
}

/**
 * Resolve a repo-relative path with strict fs.realpathSync confinement inside repoRoot.
 * Blocks absolute paths, ".." traversal, symlink escapes (including symlinked ancestor dirs),
 * and dangling symlinks.
 */
export function resolveConfinedPath(
  repoRoot,
  relPath,
  {
    mustExist = false,
    allowDirectory = false,
    allowFile = true,
    label = 'path',
    fsImpl = fs,
  } = {}
) {
  if (!repoRoot || typeof repoRoot !== 'string') {
    return { ok: false, error: `${label}: repository root is required.` };
  }
  const syntax = validateRelativePathSyntax(relPath, label);
  if (!syntax.ok) return syntax;

  let realRoot;
  try {
    realRoot = fsImpl.realpathSync(path.resolve(repoRoot));
  } catch (err) {
    return { ok: false, error: `${label}: repository root cannot be resolved (${err.message}).` };
  }

  const candidate = path.resolve(realRoot, syntax.value);
  if (!isInsideDir(realRoot, candidate)) {
    return { ok: false, error: `${label} escapes repository root: "${syntax.value}".` };
  }

  const relNormalized = path.relative(realRoot, candidate);
  const segments = relNormalized ? relNormalized.split(path.sep).filter(Boolean) : [];
  let current = realRoot;
  let exists = true;

  for (const seg of segments) {
    current = path.join(current, seg);
    let lstat;
    try {
      lstat = fsImpl.lstatSync(current);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        exists = false;
        break;
      }
      return { ok: false, error: `${label} cannot be inspected (${err.message}).` };
    }

    if (lstat.isSymbolicLink()) {
      let realCurrent;
      try {
        realCurrent = fsImpl.realpathSync(current);
      } catch {
        return {
          ok: false,
          error: `${label} contains an unresolvable symlink: "${syntax.value}".`,
        };
      }
      if (!isInsideDir(realRoot, realCurrent)) {
        return {
          ok: false,
          error: `${label} escapes repository root via symlink: "${syntax.value}".`,
        };
      }
    }
  }

  if (!exists) {
    if (mustExist) {
      return { ok: false, error: `${label} does not exist: "${syntax.value}".` };
    }
    return {
      ok: true,
      exists: false,
      repoRoot: realRoot,
      relativePath: relNormalized || '.',
      resolvedPath: candidate,
    };
  }

  let realTarget;
  let stat;
  try {
    realTarget = fsImpl.realpathSync(candidate);
    stat = fsImpl.statSync(realTarget);
  } catch (err) {
    return { ok: false, error: `${label} cannot be resolved (${err.message}).` };
  }

  if (!isInsideDir(realRoot, realTarget)) {
    return {
      ok: false,
      error: `${label} escapes repository root via symlink: "${syntax.value}".`,
    };
  }

  if (stat.isDirectory() && !allowDirectory) {
    return { ok: false, error: `${label} must be a file, not a directory: "${syntax.value}".` };
  }
  if (!stat.isDirectory() && !allowFile) {
    return { ok: false, error: `${label} must be a directory: "${syntax.value}".` };
  }

  return {
    ok: true,
    exists: true,
    repoRoot: realRoot,
    relativePath: path.relative(realRoot, realTarget) || '.',
    resolvedPath: realTarget,
  };
}

function checkObjectKeys(obj, allowedKeys, contextLabel, errors) {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_HOOK_KEYS.has(key)) {
      errors.push(
        `Arbitrary shell/hook key "${contextLabel ? `${contextLabel}.` : ''}${key}" is forbidden in ${QA_MANIFEST_REL_PATH}.`
      );
      continue;
    }
    if (!allowedKeys.has(key)) {
      errors.push(
        `Unknown key "${contextLabel ? `${contextLabel}.` : ''}${key}" in ${QA_MANIFEST_REL_PATH}.`
      );
    }
  }
}

function validateEnvMap(rawEnv, contextLabel, errors, extraReservedKeys = null) {
  const out = {};
  if (rawEnv === undefined) return out;
  if (!isPlainObject(rawEnv)) {
    errors.push(`${contextLabel} must be an object of string key/value pairs.`);
    return out;
  }
  for (const [k, v] of Object.entries(rawEnv)) {
    if (!ENV_KEY_RE.test(k)) {
      errors.push(`${contextLabel}.${k}: invalid environment variable name.`);
      continue;
    }
    const upper = k.toUpperCase();
    if (isDeniedQaEnvVar(k)) {
      errors.push(`${contextLabel}.${k}: environment variable "${k}" is denied by QA sandbox policy.`);
      continue;
    }
    if (RESERVED_SANDBOX_ENV_KEYS.has(upper) || (extraReservedKeys && extraReservedKeys.has(upper))) {
      errors.push(
        `${contextLabel}.${k}: environment variable "${k}" is reserved for QA sandbox binding/isolation and cannot be overridden.`
      );
      continue;
    }
    if (typeof v !== 'string') {
      errors.push(`${contextLabel}.${k}: environment variable value must be a string.`);
      continue;
    }
    if (v.includes('\0') || v.length > 2048) {
      errors.push(`${contextLabel}.${k}: environment variable value is invalid or exceeds 2048 chars.`);
      continue;
    }
    out[k] = v;
  }
  return out;
}

function validateEnvVarNameField(rawName, fieldLabel, errors) {
  if (rawName === undefined || rawName === '') return '';
  if (typeof rawName !== 'string') {
    errors.push(`${fieldLabel} must be a string.`);
    return '';
  }
  const key = rawName.trim();
  if (!ENV_KEY_RE.test(key)) {
    errors.push(`${fieldLabel} "${key}" is not a valid environment variable name.`);
    return '';
  }
  if (isDeniedQaEnvVar(key)) {
    errors.push(`${fieldLabel} "${key}" is denied by QA sandbox policy.`);
    return '';
  }
  return key;
}

function validateRepoPathField(rawPath, { repoRoot, checkFilesExist, allowDirectory, allowFile, label, extRegex, fsImpl = fs, errors }) {
  const syntax = validateRelativePathSyntax(rawPath, label);
  if (!syntax.ok) {
    errors.push(syntax.error);
    return { relativePath: '', resolvedPath: '' };
  }
  if (extRegex && !extRegex.test(syntax.value)) {
    errors.push(`${label} "${syntax.value}" has an unsupported file extension.`);
    return { relativePath: '', resolvedPath: '' };
  }
  if (repoRoot) {
    const confined = resolveConfinedPath(repoRoot, syntax.value, {
      mustExist: checkFilesExist,
      allowDirectory,
      allowFile,
      label,
      fsImpl,
    });
    if (!confined.ok) {
      errors.push(confined.error);
      return { relativePath: '', resolvedPath: '' };
    }
    return {
      relativePath: confined.relativePath,
      resolvedPath: confined.resolvedPath,
    };
  }
  return { relativePath: syntax.value, resolvedPath: '' };
}

function validateReadiness(rawReadiness, adapter, errors) {
  if (adapter === 'mcp-stdio') {
    if (rawReadiness === undefined || rawReadiness === null) return null;
    errors.push('readiness is not applicable for adapter "mcp-stdio".');
    return null;
  }
  if (rawReadiness === undefined) {
    return {
      method: 'GET',
      path: adapter === 'static-dir' ? '/' : '/healthz',
      expectedStatus: [200],
      timeoutMs: 15000,
      intervalMs: 150,
    };
  }
  if (!isPlainObject(rawReadiness)) {
    errors.push('readiness must be an object.');
    return null;
  }
  checkObjectKeys(rawReadiness, READINESS_ALLOWED_KEYS, 'readiness', errors);

  const method = rawReadiness.method === undefined ? 'GET' : String(rawReadiness.method).toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    errors.push(`readiness.method must be "GET" or "HEAD" (got "${rawReadiness.method}").`);
  }

  const rawPath = rawReadiness.path;
  let cleanPath = '/healthz';
  if (typeof rawPath !== 'string' || !rawPath.startsWith('/') || ROUTE_UNSAFE_RE.test(rawPath)) {
    errors.push('readiness.path must be a URL path starting with "/" without whitespace or traversal.');
  } else {
    cleanPath = rawPath;
  }

  let expectedStatus = [200];
  if (rawReadiness.expectedStatus !== undefined) {
    const list = Array.isArray(rawReadiness.expectedStatus)
      ? rawReadiness.expectedStatus
      : [rawReadiness.expectedStatus];
    if (
      list.length === 0 ||
      list.some((s) => !Number.isInteger(s) || s < 100 || s > 599)
    ) {
      errors.push('readiness.expectedStatus must be an HTTP status integer (100-599) or array of integers.');
    } else {
      expectedStatus = [...new Set(list)];
    }
  }

  let timeoutMs = 15000;
  if (rawReadiness.timeoutMs !== undefined) {
    if (!Number.isInteger(rawReadiness.timeoutMs) || rawReadiness.timeoutMs < 200 || rawReadiness.timeoutMs > 120000) {
      errors.push('readiness.timeoutMs must be an integer between 200 and 120000.');
    } else {
      timeoutMs = rawReadiness.timeoutMs;
    }
  }

  let intervalMs = 150;
  if (rawReadiness.intervalMs !== undefined) {
    if (!Number.isInteger(rawReadiness.intervalMs) || rawReadiness.intervalMs < 25 || rawReadiness.intervalMs > 10000) {
      errors.push('readiness.intervalMs must be an integer between 25 and 10000.');
    } else {
      intervalMs = rawReadiness.intervalMs;
    }
  }

  return { method, path: cleanPath, expectedStatus, timeoutMs, intervalMs };
}

function checkForbiddenHookKeys(obj, contextLabel, errors) {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_HOOK_KEYS.has(key)) {
      errors.push(
        `Arbitrary shell/hook key "${contextLabel ? `${contextLabel}.` : ''}${key}" is forbidden in ${QA_MANIFEST_REL_PATH}.`
      );
    }
  }
}

function validateBoundedStringArray(raw, label, { maxItems, maxLength }, errors) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    if (isPlainObject(raw)) {
      checkForbiddenHookKeys(raw, label, errors);
    }
    errors.push(`${label} must be an array of non-empty strings.`);
    return [];
  }
  if (raw.length > maxItems) {
    errors.push(`${label} exceeds maximum of ${maxItems} items (got ${raw.length}).`);
  }

  const out = [];
  const seen = new Set();
  const limit = Math.min(raw.length, maxItems + 10);
  for (let i = 0; i < limit; i++) {
    const item = raw[i];
    if (isPlainObject(item)) {
      checkForbiddenHookKeys(item, `${label}[${i}]`, errors);
      errors.push(`${label}[${i}] must be a non-empty string.`);
      continue;
    }
    if (typeof item !== 'string') {
      errors.push(`${label}[${i}] must be a non-empty string.`);
      continue;
    }
    if (item.includes('\0') || /[\r\n]/.test(item)) {
      errors.push(`${label}[${i}] must not contain NUL or newline control characters.`);
      continue;
    }
    const trimmed = item.trim();
    if (!trimmed) {
      errors.push(`${label}[${i}] must be a non-empty string.`);
      continue;
    }
    if (trimmed.length > maxLength) {
      errors.push(
        `${label}[${i}] exceeds maximum length of ${maxLength} characters (got ${trimmed.length}).`
      );
      continue;
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function emptySurfaces() {
  return {
    uiRoutes: [],
    apiSpecPath: '',
    criticalJourneys: [],
    intendedBehaviors: [],
    stubbedCapabilities: [],
    notTestable: [],
  };
}

function validateSurfaces(
  rawSurfaces,
  { repoRoot, checkFilesExist, fsImpl = fs, errors, relaxedProjectedLimits = false }
) {
  if (rawSurfaces === undefined) {
    return emptySurfaces();
  }
  if (!isPlainObject(rawSurfaces)) {
    errors.push('surfaces must be an object.');
    return emptySurfaces();
  }
  checkObjectKeys(rawSurfaces, SURFACES_ALLOWED_KEYS, 'surfaces', errors);

  const uiRoutes = [];
  if (rawSurfaces.uiRoutes !== undefined) {
    if (!Array.isArray(rawSurfaces.uiRoutes)) {
      errors.push('surfaces.uiRoutes must be an array of route paths starting with "/".');
    } else {
      for (let i = 0; i < rawSurfaces.uiRoutes.length; i++) {
        const route = rawSurfaces.uiRoutes[i];
        if (typeof route !== 'string' || !route.startsWith('/') || ROUTE_UNSAFE_RE.test(route)) {
          errors.push(`surfaces.uiRoutes[${i}] must start with "/" and contain no whitespace or traversal.`);
        } else if (!uiRoutes.includes(route)) {
          uiRoutes.push(route);
        }
      }
    }
  }

  let apiSpecPath = '';
  if (rawSurfaces.apiSpecPath !== undefined && rawSurfaces.apiSpecPath !== '') {
    const res = validateRepoPathField(rawSurfaces.apiSpecPath, {
      repoRoot,
      checkFilesExist,
      allowDirectory: false,
      allowFile: true,
      label: 'surfaces.apiSpecPath',
      fsImpl,
      errors,
    });
    apiSpecPath = res.relativePath;
  }

  const criticalJourneys = [];
  if (rawSurfaces.criticalJourneys !== undefined) {
    if (!Array.isArray(rawSurfaces.criticalJourneys)) {
      errors.push('surfaces.criticalJourneys must be an array.');
    } else {
      for (let i = 0; i < rawSurfaces.criticalJourneys.length; i++) {
        const j = rawSurfaces.criticalJourneys[i];
        const jLabel = `surfaces.criticalJourneys[${i}]`;
        if (typeof j === 'string') {
          if (j.includes('\0') || /[\r\n]/.test(j)) {
            errors.push(`${jLabel} must not contain NUL or newline control characters.`);
          } else if (j.trim()) {
            criticalJourneys.push(j.trim());
          } else {
            errors.push(`${jLabel} must be a non-empty string or object with a "name" string.`);
          }
        } else if (isPlainObject(j)) {
          const errCountBefore = errors.length;
          checkObjectKeys(j, CRITICAL_JOURNEY_ALLOWED_KEYS, jLabel, errors);

          const hasValidName =
            typeof j.name === 'string' &&
            j.name.trim().length > 0 &&
            !j.name.includes('\0') &&
            !/[\r\n]/.test(j.name);
          if (!hasValidName) {
            errors.push(`${jLabel} must be a non-empty string or object with a "name" string.`);
          }

          if (
            j.route !== undefined &&
            (typeof j.route !== 'string' || !j.route.startsWith('/') || ROUTE_UNSAFE_RE.test(j.route))
          ) {
            errors.push(`${jLabel}.route must start with "/".`);
          }

          if (
            j.description !== undefined &&
            (typeof j.description !== 'string' || j.description.includes('\0') || /[\r\n]/.test(j.description))
          ) {
            errors.push(`${jLabel}.description must be a single-line string.`);
          }

          let severity = 'blocker';
          if (j.severity !== undefined) {
            if (typeof j.severity !== 'string' || !CRITICAL_JOURNEY_SEVERITY_SET.has(j.severity)) {
              errors.push(
                `${jLabel}.severity must be one of: ${QA_CRITICAL_JOURNEY_SEVERITIES.join(', ')}.`
              );
            } else {
              severity = j.severity;
            }
          }

          const assertions = validateBoundedStringArray(
            j.assertions,
            `${jLabel}.assertions`,
            {
              maxItems: QA_ORACLE_LIMITS.maxAssertionsPerJourney,
              maxLength: QA_ORACLE_LIMITS.maxAssertionLength,
            },
            errors
          );

          if (errors.length === errCountBefore) {
            criticalJourneys.push({
              name: j.name.trim(),
              ...(j.route ? { route: j.route } : {}),
              ...(typeof j.description === 'string' && j.description.trim()
                ? { description: j.description.trim() }
                : {}),
              severity,
              ...(j.assertions !== undefined ? { assertions } : {}),
            });
          }
        } else {
          errors.push(`${jLabel} must be a non-empty string or object with a "name" string.`);
        }
      }
    }
  }

  const maxProjectedItems =
    QA_TREE_LIMITS.maxModules *
    QA_TREE_LIMITS.maxFeaturesPerModule *
    QA_TREE_LIMITS.maxBehaviorsPerFeature;

  const intendedBehaviors = validateBoundedStringArray(
    rawSurfaces.intendedBehaviors,
    'surfaces.intendedBehaviors',
    {
      maxItems: relaxedProjectedLimits ? maxProjectedItems : QA_ORACLE_LIMITS.maxIntendedBehaviors,
      maxLength: QA_ORACLE_LIMITS.maxDeclarationLength,
    },
    errors
  );

  const stubbedCapabilities = validateBoundedStringArray(
    rawSurfaces.stubbedCapabilities,
    'surfaces.stubbedCapabilities',
    {
      maxItems: relaxedProjectedLimits ? maxProjectedItems : QA_ORACLE_LIMITS.maxStubbedCapabilities,
      maxLength: QA_ORACLE_LIMITS.maxDeclarationLength,
    },
    errors
  );

  const notTestable = validateBoundedStringArray(
    rawSurfaces.notTestable,
    'surfaces.notTestable',
    {
      maxItems: relaxedProjectedLimits ? maxProjectedItems : QA_ORACLE_LIMITS.maxNotTestable,
      maxLength: QA_ORACLE_LIMITS.maxDeclarationLength,
    },
    errors
  );

  return {
    uiRoutes,
    apiSpecPath,
    criticalJourneys,
    intendedBehaviors,
    stubbedCapabilities,
    notTestable,
  };
}

function validateMcpServers(rawServers, { repoRoot, checkFilesExist, fsImpl = fs, errors }) {
  if (rawServers === undefined) return [];
  if (!Array.isArray(rawServers)) {
    errors.push('mcpServers must be an array.');
    return [];
  }
  const seenNames = new Set();
  const out = [];
  for (let i = 0; i < rawServers.length; i++) {
    const srv = rawServers[i];
    const label = `mcpServers[${i}]`;
    if (!isPlainObject(srv)) {
      errors.push(`${label} must be an object.`);
      continue;
    }
    checkObjectKeys(srv, MCP_SERVER_ALLOWED_KEYS, label, errors);

    const name = typeof srv.name === 'string' ? srv.name.trim() : '';
    if (!PLUGIN_NAME_RE.test(name)) {
      errors.push(`${label}.name must match ${PLUGIN_NAME_RE.source}.`);
    } else if (seenNames.has(name)) {
      errors.push(`${label}.name "${name}" is duplicated.`);
    } else {
      seenNames.add(name);
    }

    const srvRuntime = srv.runtime === undefined ? '' : String(srv.runtime).trim();
    if (srvRuntime && !['node', 'python', 'python-module'].includes(srvRuntime)) {
      errors.push(`${label}.runtime must be "node", "python", or "python-module".`);
    }

    const hasEntry = srv.entry !== undefined && srv.entry !== '';
    const hasModule = srv.module !== undefined && srv.module !== '';
    if (!hasEntry && !hasModule) {
      errors.push(`${label} must define either "entry" or "module".`);
    } else if (hasEntry && hasModule) {
      errors.push(`${label} must not define both "entry" and "module".`);
    }

    let entry = '';
    let mod = '';
    if (hasModule) {
      if (srvRuntime && srvRuntime !== 'python-module') {
        errors.push(`${label}.module requires runtime "python-module".`);
      }
      if (typeof srv.module !== 'string' || srv.module.length > 160 || !PYTHON_MODULE_RE.test(srv.module)) {
        errors.push(`${label}.module must be a valid dotted Python module name.`);
      } else {
        mod = srv.module;
      }
    } else if (hasEntry) {
      if (srvRuntime === 'python-module') {
        if (typeof srv.entry !== 'string' || srv.entry.length > 160 || !PYTHON_MODULE_RE.test(srv.entry)) {
          errors.push(`${label}.entry must be a valid dotted Python module name for runtime "python-module".`);
        } else {
          mod = srv.entry;
        }
      } else {
        const extRegex =
          srvRuntime === 'node'
            ? NODE_ENTRY_EXT_RE
            : srvRuntime === 'python'
              ? PYTHON_ENTRY_EXT_RE
              : MCP_ENTRY_EXT_RE;
        const res = validateRepoPathField(srv.entry, {
          repoRoot,
          checkFilesExist,
          allowDirectory: false,
          allowFile: true,
          label: `${label}.entry`,
          extRegex,
          fsImpl,
          errors,
        });
        entry = res.relativePath;
      }
    }

    const env = validateEnvMap(srv.env, `${label}.env`, errors);
    out.push({
      name,
      runtime: srvRuntime || (mod ? 'python-module' : PYTHON_ENTRY_EXT_RE.test(entry) ? 'python' : 'node'),
      ...(entry ? { entry } : {}),
      ...(mod ? { module: mod } : {}),
      env,
    });
  }
  return out;
}

/**
 * Validate a parsed `.handoff/qa.json` manifest fail-closed.
 * Returns `{ ok: true, manifest }` or `{ ok: false, errors }`.
 */
export function validateQaManifest(raw, { repoRoot = null, checkFilesExist = false, fsImpl = fs } = {}) {
  const errors = [];
  if (!isPlainObject(raw)) {
    return { ok: false, errors: [`${QA_MANIFEST_REL_PATH} must contain a JSON object.`] };
  }

  checkObjectKeys(raw, TOP_LEVEL_ALLOWED_KEYS, '', errors);

  const isV1 = raw.schemaVersion === 1;
  const isV2 = raw.schemaVersion === 2;
  if (!isV1 && !isV2) {
    errors.push(`schemaVersion must be 1 or 2 (got ${JSON.stringify(raw.schemaVersion)}).`);
  }

  if (raw.tree !== undefined && !isV2) {
    errors.push('tree is only supported when schemaVersion is 2.');
  }

  if (!isPlainObject(raw.runtime)) {
    errors.push('runtime must be an object specifying an allowlisted adapter.');
    return { ok: false, errors };
  }
  checkObjectKeys(raw.runtime, RUNTIME_ALLOWED_KEYS, 'runtime', errors);

  const adapter = typeof raw.runtime.adapter === 'string' ? raw.runtime.adapter.trim() : '';
  if (!ADAPTER_SET.has(adapter)) {
    errors.push(
      `runtime.adapter "${adapter || '(missing)'}" is not allowlisted. Supported: ${SUPPORTED_QA_ADAPTERS.join(', ')}.`
    );
  }

  if (raw.runtime.factory !== undefined) {
    if (typeof raw.runtime.factory !== 'boolean') {
      errors.push('runtime.factory must be a boolean.');
    } else if (raw.runtime.factory === true && adapter && adapter !== 'python-uvicorn') {
      errors.push('runtime.factory is only supported for adapter "python-uvicorn".');
    }
  }

  const normalizedRuntime = {
    adapter,
    ...(adapter === 'python-uvicorn' ? { factory: Boolean(raw.runtime.factory) } : {}),
    portEnvVar: validateEnvVarNameField(raw.runtime.portEnvVar, 'runtime.portEnvVar', errors) || 'PORT',
    hostEnvVar: validateEnvVarNameField(raw.runtime.hostEnvVar, 'runtime.hostEnvVar', errors) || 'HOST',
  };

  if (adapter === 'node-http') {
    if (raw.runtime.dir !== undefined) errors.push('runtime.dir is not used by adapter "node-http".');
    if (raw.runtime.module !== undefined) errors.push('runtime.module is not used by adapter "node-http".');
    const res = validateRepoPathField(raw.runtime.entry, {
      repoRoot,
      checkFilesExist,
      allowDirectory: false,
      allowFile: true,
      label: 'runtime.entry',
      extRegex: NODE_ENTRY_EXT_RE,
      fsImpl,
      errors,
    });
    normalizedRuntime.entry = res.relativePath;
  } else if (adapter === 'python-uvicorn') {
    if (raw.runtime.dir !== undefined) errors.push('runtime.dir is not used by adapter "python-uvicorn".');
    if (raw.runtime.module !== undefined) errors.push('runtime.module is not used by adapter "python-uvicorn".');
    const entry = typeof raw.runtime.entry === 'string' ? raw.runtime.entry.trim() : '';
    if (!entry || entry.length > 200 || !UVICORN_ENTRY_RE.test(entry)) {
      errors.push(
        'runtime.entry for "python-uvicorn" must match "<module.path>:<attr>" (e.g. "appeng_agent.server.app:create_app").'
      );
    } else {
      normalizedRuntime.entry = entry;
    }
  } else if (adapter === 'python-module') {
    if (raw.runtime.dir !== undefined) errors.push('runtime.dir is not used by adapter "python-module".');
    const modVal = raw.runtime.entry !== undefined ? raw.runtime.entry : raw.runtime.module;
    const mod = typeof modVal === 'string' ? modVal.trim() : '';
    if (!mod || mod.length > 160 || !PYTHON_MODULE_RE.test(mod)) {
      errors.push(
        'runtime.entry for "python-module" must be a valid dotted Python module name (e.g. "my_app.server").'
      );
    } else {
      normalizedRuntime.entry = mod;
    }
  } else if (adapter === 'mcp-stdio') {
    if (raw.runtime.dir !== undefined) errors.push('runtime.dir is not used by adapter "mcp-stdio".');
    const hasEntry = raw.runtime.entry !== undefined && raw.runtime.entry !== '';
    const hasModule = raw.runtime.module !== undefined && raw.runtime.module !== '';
    if (!hasEntry && !hasModule) {
      errors.push('runtime for "mcp-stdio" must specify either "entry" (script path) or "module" (Python module).');
    } else if (hasEntry && hasModule) {
      errors.push('runtime for "mcp-stdio" must not specify both "entry" and "module".');
    } else if (hasModule) {
      const mod = typeof raw.runtime.module === 'string' ? raw.runtime.module.trim() : '';
      if (!mod || mod.length > 160 || !PYTHON_MODULE_RE.test(mod)) {
        errors.push('runtime.module for "mcp-stdio" must be a valid dotted Python module name.');
      } else {
        normalizedRuntime.module = mod;
      }
    } else {
      const res = validateRepoPathField(raw.runtime.entry, {
        repoRoot,
        checkFilesExist,
        allowDirectory: false,
        allowFile: true,
        label: 'runtime.entry',
        extRegex: MCP_ENTRY_EXT_RE,
        fsImpl,
        errors,
      });
      normalizedRuntime.entry = res.relativePath;
    }
  } else if (adapter === 'static-dir') {
    if (raw.runtime.module !== undefined) errors.push('runtime.module is not used by adapter "static-dir".');
    const dirTarget = raw.runtime.dir !== undefined ? raw.runtime.dir : raw.runtime.entry;
    const res = validateRepoPathField(dirTarget, {
      repoRoot,
      checkFilesExist,
      allowDirectory: true,
      allowFile: false,
      label: 'runtime.dir',
      fsImpl,
      errors,
    });
    normalizedRuntime.dir = res.relativePath;
  }

  // Isolation tempDataEnvVar (accept flat, isolation.tempDataEnvVar, or runtime.tempDataEnvVar)
  if (raw.isolation !== undefined) {
    if (!isPlainObject(raw.isolation)) {
      errors.push('isolation must be an object.');
    } else {
      checkObjectKeys(raw.isolation, ISOLATION_ALLOWED_KEYS, 'isolation', errors);
    }
  }
  const tempCandidates = [
    validateEnvVarNameField(raw.tempDataEnvVar, 'tempDataEnvVar', errors),
    validateEnvVarNameField(raw.isolation?.tempDataEnvVar, 'isolation.tempDataEnvVar', errors),
    validateEnvVarNameField(raw.runtime.tempDataEnvVar, 'runtime.tempDataEnvVar', errors),
  ].filter(Boolean);
  const uniqueTempVars = [...new Set(tempCandidates)];
  if (uniqueTempVars.length > 1) {
    errors.push(`Conflicting tempDataEnvVar declarations: ${uniqueTempVars.join(', ')}.`);
  }
  const tempDataEnvVar = uniqueTempVars[0] || '';

  // Environment variables (merge top-level env + runtime.env; block overriding sandbox-enforced vars)
  const extraReserved = new Set(
    [normalizedRuntime.portEnvVar, normalizedRuntime.hostEnvVar, tempDataEnvVar]
      .filter(Boolean)
      .map((k) => k.toUpperCase())
  );
  const topEnv = validateEnvMap(raw.env, 'env', errors, extraReserved);
  const runtimeEnv = validateEnvMap(raw.runtime.env, 'runtime.env', errors, extraReserved);
  const mergedEnv = { ...topEnv, ...runtimeEnv };

  const hasV2Tree = isV2 && raw.tree !== undefined;
  const readiness = validateReadiness(raw.readiness, adapter, errors);
  const rawValidatedSurfaces = validateSurfaces(raw.surfaces, {
    repoRoot,
    checkFilesExist,
    fsImpl,
    errors,
    relaxedProjectedLimits: hasV2Tree,
  });

  let validatedTree = null;
  if (hasV2Tree) {
    const treeRes = validateFunctionalityTree(raw.tree, { errors });
    if (treeRes.ok) {
      validatedTree = treeRes.tree;
    }
  }

  const surfaces = validatedTree
    ? projectTreeToLegacySurfaces(validatedTree, rawValidatedSurfaces)
    : rawValidatedSurfaces;
  const mcpServers = validateMcpServers(raw.mcpServers, { repoRoot, checkFilesExist, fsImpl, errors });

  const plugins = [];
  if (raw.plugins !== undefined) {
    if (!Array.isArray(raw.plugins)) {
      errors.push('plugins must be an array of plugin identifiers.');
    } else {
      for (let i = 0; i < raw.plugins.length; i++) {
        const p = raw.plugins[i];
        if (typeof p !== 'string' || !PLUGIN_NAME_RE.test(p)) {
          errors.push(`plugins[${i}] must match ${PLUGIN_NAME_RE.source}.`);
        } else if (!plugins.includes(p)) {
          plugins.push(p);
        }
      }
    }
  }

  let ttlMs = null;
  if (raw.ttlMs !== undefined) {
    if (!Number.isInteger(raw.ttlMs) || raw.ttlMs < MIN_TTL_MS || raw.ttlMs > MAX_TTL_MS) {
      errors.push(`ttlMs must be an integer between ${MIN_TTL_MS} and ${MAX_TTL_MS}.`);
    } else {
      ttlMs = raw.ttlMs;
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    manifest: {
      schemaVersion: isV2 ? 2 : 1,
      runtime: normalizedRuntime,
      readiness,
      tempDataEnvVar,
      env: mergedEnv,
      surfaces,
      ...(validatedTree ? { tree: validatedTree } : {}),
      mcpServers,
      plugins,
      ...(ttlMs !== null ? { ttlMs } : {}),
    },
  };
}

/**
 * Load and validate `.handoff/qa.json` from a repository root with strict symlink confinement.
 */
export function loadQaManifest(repoRoot, { checkFilesExist = false, fsImpl = fs } = {}) {
  if (!repoRoot || typeof repoRoot !== 'string' || !fsImpl.existsSync(repoRoot)) {
    return {
      ok: false,
      exists: false,
      path: repoRoot ? path.join(repoRoot, QA_MANIFEST_REL_PATH) : QA_MANIFEST_REL_PATH,
      errors: ['Repository root does not exist.'],
    };
  }

  const confined = resolveConfinedPath(repoRoot, QA_MANIFEST_REL_PATH, {
    mustExist: false,
    allowDirectory: false,
    allowFile: true,
    label: QA_MANIFEST_REL_PATH,
    fsImpl,
  });

  if (!confined.ok) {
    return {
      ok: false,
      exists: true,
      path: path.join(path.resolve(repoRoot), QA_MANIFEST_REL_PATH),
      errors: [confined.error],
    };
  }

  if (!confined.exists) {
    return {
      ok: false,
      exists: false,
      path: confined.resolvedPath,
      errors: [`${QA_MANIFEST_REL_PATH} not found.`],
    };
  }

  let parsed;
  try {
    const rawText = fsImpl.readFileSync(confined.resolvedPath, 'utf8');
    parsed = JSON.parse(rawText);
  } catch (err) {
    return {
      ok: false,
      exists: true,
      path: confined.resolvedPath,
      errors: [`Failed to parse ${QA_MANIFEST_REL_PATH}: ${err.message}`],
    };
  }

  const validated = validateQaManifest(parsed, {
    repoRoot: confined.repoRoot,
    checkFilesExist,
    fsImpl,
  });
  if (!validated.ok) {
    return {
      ok: false,
      exists: true,
      path: confined.resolvedPath,
      errors: validated.errors,
    };
  }

  return {
    ok: true,
    exists: true,
    path: confined.resolvedPath,
    manifest: validated.manifest,
  };
}

export function detectStarterManifest(repoRoot, { fsImpl = fs } = {}) {
  const pkgPath = path.join(repoRoot, 'package.json');
  if (fsImpl.existsSync(pkgPath)) {
    for (const candidate of ['src/server.js', 'server.js', 'src/index.js', 'index.js']) {
      const full = path.join(repoRoot, candidate);
      if (fsImpl.existsSync(full) && fsImpl.statSync(full).isFile()) {
        let healthPath = '/healthz';
        try {
          const content = fsImpl.readFileSync(full, 'utf8');
          if (content.includes('/api/health')) healthPath = '/api/health';
        } catch {
          // ignore read error
        }
        return {
          schemaVersion: 1,
          runtime: {
            adapter: 'node-http',
            entry: candidate,
          },
          readiness: {
            method: 'GET',
            path: healthPath,
            expectedStatus: [200],
          },
          tempDataEnvVar: 'APP_DATA_DIR',
          surfaces: {
            uiRoutes: ['/'],
          },
          plugins: ['smoke'],
        };
      }
    }
  }

  const pyprojectPath = path.join(repoRoot, 'pyproject.toml');
  const requirementsPath = path.join(repoRoot, 'requirements.txt');
  const pyMeta = [pyprojectPath, requirementsPath]
    .filter((p) => fsImpl.existsSync(p))
    .map((p) => {
      try {
        return fsImpl.readFileSync(p, 'utf8');
      } catch {
        return '';
      }
    })
    .join('\n');

  if (pyMeta && /\b(uvicorn|fastapi)\b/i.test(pyMeta)) {
    let entry = 'main:app';
    let factory = false;
    for (const candidate of ['app.py', 'main.py', 'server.py']) {
      const full = path.join(repoRoot, candidate);
      if (fsImpl.existsSync(full) && fsImpl.statSync(full).isFile()) {
        const modName = path.basename(candidate, '.py');
        try {
          const src = fsImpl.readFileSync(full, 'utf8');
          if (/def\s+create_app\s*\(/.test(src)) {
            entry = `${modName}:create_app`;
            factory = true;
          } else {
            entry = `${modName}:app`;
          }
        } catch {
          entry = `${modName}:app`;
        }
        break;
      }
    }
    return {
      schemaVersion: 1,
      runtime: {
        adapter: 'python-uvicorn',
        entry,
        ...(factory ? { factory: true } : {}),
      },
      readiness: {
        method: 'GET',
        path: '/healthz',
        expectedStatus: [200],
      },
      tempDataEnvVar: 'APP_DATA_DIR',
      surfaces: {
        uiRoutes: ['/'],
      },
      plugins: ['smoke'],
    };
  }

  for (const staticCandidate of ['public', 'dist', '.']) {
    const idxFile = path.join(repoRoot, staticCandidate, 'index.html');
    if (fsImpl.existsSync(idxFile)) {
      return {
        schemaVersion: 1,
        runtime: {
          adapter: 'static-dir',
          dir: staticCandidate,
        },
        readiness: {
          method: 'GET',
          path: '/',
          expectedStatus: [200],
        },
        surfaces: {
          uiRoutes: ['/'],
        },
        plugins: ['smoke'],
      };
    }
  }

  // Safe default for newly provisioned or generic repositories
  return {
    schemaVersion: 1,
    runtime: {
      adapter: 'static-dir',
      dir: '.',
    },
    readiness: {
      method: 'GET',
      path: '/',
      expectedStatus: [200],
    },
    surfaces: {
      uiRoutes: ['/'],
    },
    plugins: ['smoke'],
  };
}

/**
 * Scaffold a valid `.handoff/qa.json` inside `repoRoot` non-destructively (unless `force: true`).
 */
export function scaffoldQaManifest(
  repoRoot,
  { adapter = '', entry = '', dir = '', module = '', factory = false, force = false } = {}
) {
  if (!repoRoot || !fs.existsSync(repoRoot) || !fs.statSync(repoRoot).isDirectory()) {
    throw new Error(`Target repository directory does not exist: ${repoRoot}`);
  }

  const confined = resolveConfinedPath(repoRoot, QA_MANIFEST_REL_PATH, {
    mustExist: false,
    allowDirectory: false,
    allowFile: true,
    label: QA_MANIFEST_REL_PATH,
  });
  if (!confined.ok) {
    throw new Error(confined.error);
  }

  if (confined.exists && !force) {
    const existing = loadQaManifest(repoRoot, { checkFilesExist: false });
    return {
      created: false,
      skipped: true,
      reason: 'exists',
      path: confined.resolvedPath,
      valid: existing.ok,
      manifest: existing.manifest || null,
      errors: existing.errors || [],
    };
  }

  let draft;
  const cleanAdapter = String(adapter || '').trim();
  if (cleanAdapter) {
    if (cleanAdapter === 'node-http') {
      draft = {
        schemaVersion: 1,
        runtime: { adapter: 'node-http', entry: String(entry || 'src/server.js').trim() },
        readiness: { method: 'GET', path: '/healthz', expectedStatus: [200] },
        tempDataEnvVar: 'APP_DATA_DIR',
        surfaces: { uiRoutes: ['/'] },
        plugins: ['smoke'],
      };
    } else if (cleanAdapter === 'python-uvicorn') {
      draft = {
        schemaVersion: 1,
        runtime: {
          adapter: 'python-uvicorn',
          entry: String(entry || 'main:app').trim(),
          ...(factory ? { factory: true } : {}),
        },
        readiness: { method: 'GET', path: '/healthz', expectedStatus: [200] },
        tempDataEnvVar: 'APP_DATA_DIR',
        surfaces: { uiRoutes: ['/'] },
        plugins: ['smoke'],
      };
    } else if (cleanAdapter === 'python-module') {
      draft = {
        schemaVersion: 1,
        runtime: { adapter: 'python-module', entry: String(entry || module || 'app').trim() },
        readiness: { method: 'GET', path: '/healthz', expectedStatus: [200] },
        tempDataEnvVar: 'APP_DATA_DIR',
        surfaces: { uiRoutes: ['/'] },
        plugins: ['smoke'],
      };
    } else if (cleanAdapter === 'mcp-stdio') {
      const runtimeObj = { adapter: 'mcp-stdio' };
      if (module) runtimeObj.module = String(module).trim();
      else runtimeObj.entry = String(entry || 'bin/mcp-server.js').trim();
      draft = {
        schemaVersion: 1,
        runtime: runtimeObj,
        plugins: ['mcp-contract'],
      };
    } else if (cleanAdapter === 'static-dir') {
      draft = {
        schemaVersion: 1,
        runtime: { adapter: 'static-dir', dir: String(dir || entry || 'public').trim() },
        readiness: { method: 'GET', path: '/', expectedStatus: [200] },
        surfaces: { uiRoutes: ['/'] },
        plugins: ['smoke'],
      };
    } else {
      throw new Error(
        `Unsupported QA adapter "${cleanAdapter}". Supported: ${SUPPORTED_QA_ADAPTERS.join(', ')}.`
      );
    }
  } else {
    draft = detectStarterManifest(confined.repoRoot);
  }

  const validated = validateQaManifest(draft, {
    repoRoot: confined.repoRoot,
    checkFilesExist: false,
  });
  if (!validated.ok) {
    throw new Error(`Refusing to write invalid ${QA_MANIFEST_REL_PATH}: ${validated.errors.join('; ')}`);
  }

  fs.mkdirSync(path.dirname(confined.resolvedPath), { recursive: true });
  fs.writeFileSync(confined.resolvedPath, `${JSON.stringify(draft, null, 2)}\n`, 'utf8');

  return {
    created: true,
    skipped: false,
    overwritten: confined.exists,
    path: confined.resolvedPath,
    valid: true,
    manifest: validated.manifest,
    errors: [],
  };
}

/**
 * Compact 1-line QA capability summary for Project Agent / Workspace Agent snapshots.
 * Read-only and never throws.
 */
export function summarizeProjectQa(repoRoot) {
  if (!repoRoot || typeof repoRoot !== 'string' || !fs.existsSync(repoRoot)) {
    return {
      configured: false,
      valid: false,
      adapter: '',
      plugins: [],
      summary: 'QA: not configured (no local repo)',
    };
  }

  const loaded = loadQaManifest(repoRoot, { checkFilesExist: false });
  if (!loaded.exists) {
    return {
      configured: false,
      valid: false,
      adapter: '',
      plugins: [],
      summary: 'QA: not configured (`handoff init-qa`)',
    };
  }
  if (!loaded.ok) {
    const firstErr = (loaded.errors && loaded.errors[0]) || 'invalid manifest';
    return {
      configured: true,
      valid: false,
      adapter: '',
      plugins: [],
      errors: loaded.errors || [],
      summary: `QA: invalid .handoff/qa.json (${firstErr.slice(0, 90)})`,
    };
  }

  const m = loaded.manifest;
  const parts = [`adapter=${m.runtime.adapter}`];
  if (m.runtime.adapter === 'python-uvicorn' && m.runtime.factory) {
    parts.push('factory=true');
  }
  if (m.readiness) {
    parts.push(`readiness=${m.readiness.method} ${m.readiness.path}`);
  } else if (m.runtime.adapter === 'mcp-stdio') {
    parts.push(`target=${m.runtime.entry || m.runtime.module}`);
  }
  if (m.plugins.length > 0) {
    parts.push(`plugins=${m.plugins.join(',')}`);
  }
  if (m.mcpServers.length > 0) {
    parts.push(`mcp=${m.mcpServers.length}`);
  }
  return {
    configured: true,
    valid: true,
    adapter: m.runtime.adapter,
    plugins: m.plugins,
    summary: `QA: ${parts.join(', ')}`,
  };
}

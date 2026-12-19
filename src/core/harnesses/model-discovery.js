import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  defaultExecCommand,
  normalizeHarnessId,
  normalizeModelEntry,
  normalizeSupportedEfforts,
} from './base.js';

export const MODEL_CACHE_FILENAME = 'model-cache.json';

export function getModelCachePath(logsDir) {
  if (!logsDir) return '';
  return path.join(String(logsDir), MODEL_CACHE_FILENAME);
}

function safeReadText(filePath, fsImpl = fs) {
  if (!filePath || !fsImpl) return '';
  if (typeof fsImpl.existsSync !== 'function' || typeof fsImpl.readFileSync !== 'function') {
    return '';
  }
  try {
    if (!fsImpl.existsSync(filePath)) return '';
    return String(fsImpl.readFileSync(filePath, 'utf8') || '');
  } catch {
    return '';
  }
}

function safeReadJson(filePath, fsImpl = fs) {
  const raw = safeReadText(filePath, fsImpl);
  if (!raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function resolveHome(env = {}) {
  const merged = { ...process.env, ...env };
  return merged.HOME || merged.USERPROFILE || os.homedir();
}

/**
 * Deduplicate models (case-insensitive on id), ensure `defaultModel` is present and flagged `isDefault: true`,
 * and resolve the effective `defaultModel` string.
 */
export function applyDefaultModelFlag(
  models = [],
  defaultModel = '',
  { fallbackProvider = '', fallbackModels = [] } = {}
) {
  const seen = new Set();
  const list = [];

  const pushNormalized = (raw) => {
    const entry = normalizeModelEntry(raw, fallbackProvider);
    if (!entry) return;
    const key = entry.id.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    list.push({ ...entry });
  };

  for (const m of Array.isArray(models) ? models : []) {
    pushNormalized(m);
  }
  if (list.length === 0) {
    for (const m of Array.isArray(fallbackModels) ? fallbackModels : []) {
      pushNormalized(m);
    }
  }

  const cleanDefault = String(defaultModel || '').trim();
  if (cleanDefault) {
    const defKey = cleanDefault.toLowerCase();
    let matched = false;
    for (const m of list) {
      if (m.id.toLowerCase() === defKey) {
        m.isDefault = true;
        matched = true;
      } else {
        m.isDefault = false;
      }
    }
    if (!matched) {
      const added = normalizeModelEntry(
        { id: cleanDefault, name: cleanDefault, provider: fallbackProvider, isDefault: true },
        fallbackProvider
      );
      if (added) {
        list.unshift({ ...added, isDefault: true });
      }
    }
    return {
      models: list,
      defaultModel: list.find((m) => m.isDefault)?.id || cleanDefault,
    };
  }

  const existingDefault = list.find((m) => m.isDefault);
  if (existingDefault) {
    return { models: list, defaultModel: existingDefault.id };
  }
  if (list.length > 0) {
    list[0].isDefault = true;
    return { models: list, defaultModel: list[0].id };
  }
  return { models: [], defaultModel: '' };
}

/**
 * Parse stdout from `agy models` (supports JSON payloads as well as bullet/table/plain-line formats).
 */
export function parseAgyModelsOutput(stdout = '') {
  const raw = String(stdout || '').trim();
  if (!raw) return { models: [], defaultModel: '' };

  // 1. JSON array or object payload
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      const explicitDefault =
        !Array.isArray(parsed) && parsed && typeof parsed === 'object'
          ? String(
              parsed.defaultModel ||
                parsed.default_model ||
                parsed.currentModelId ||
                parsed.current_model_id ||
                parsed.default ||
                ''
            ).trim()
          : '';
      const arr = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.models)
          ? parsed.models
          : Array.isArray(parsed?.availableModels)
            ? parsed.availableModels
            : Array.isArray(parsed?.data)
              ? parsed.data
              : [];
      const entries = [];
      let detectedDefault = explicitDefault;
      for (const item of arr) {
        if (typeof item === 'string') {
          const e = normalizeModelEntry(item, 'antigravity');
          if (e) entries.push(e);
        } else if (item && typeof item === 'object') {
          const isDef = Boolean(item.isDefault || item.default || item.current || item.selected);
          const e = normalizeModelEntry(
            {
              id: item.id || item.modelId || item.model_id || item.slug || item.value || '',
              name: item.name || item.displayName || item.display_name || item.label || '',
              provider: item.provider || 'antigravity',
              tier: item.tier,
              isDefault: isDef,
              isFast: item.isFast,
            },
            'antigravity'
          );
          if (e) {
            entries.push(e);
            if (isDef && !detectedDefault) detectedDefault = e.id;
          }
        }
      }
      if (entries.length > 0) {
        return applyDefaultModelFlag(entries, detectedDefault, { fallbackProvider: 'antigravity' });
      }
    } catch {
      // Fall through to text parser
    }
  }

  // 2. Plain text / table / bullet list parser
  // Strip ANSI escape codes and terminal spinner carriage-return prefixes (e.g. "\r⠋ Fetching...\rgemini-4-neon-high")
  const cleanedRaw = raw.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
  const seen = new Set();
  const entries = [];
  let detectedDefault = '';
  const lines = cleanedRaw.split('\n');

  for (const rawLine of lines) {
    const afterSpinner = rawLine.includes('\r') ? rawLine.split('\r').pop() || '' : rawLine;
    let line = afterSpinner.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^[-=_─━\s|+]+$/.test(line)) continue;
    if (/^(?:available\s+models|models|id\s+name|model\s+name|model\s+id|usage:|flags:)/i.test(line)) {
      continue;
    }

    let isDefault = false;
    if (/^[*>●✓✔]\s+/.test(line)) {
      isDefault = true;
      line = line.replace(/^[*>●✓✔]\s+/, '').trim();
    } else if (/^[-•]\s+/.test(line)) {
      line = line.replace(/^[-•]\s+/, '').trim();
    }

    if (/(?:\(default\)|\[default\]|\(current\)|\[current\]|\(active\)|\[active\]|\*default\*)/i.test(line)) {
      isDefault = true;
      line = line
        .replace(/(?:\(default\)|\[default\]|\(current\)|\[current\]|\(active\)|\[active\]|\*default\*)/gi, '')
        .trim();
    }

    // Split into ID + optional display name/description
    let id = '';
    let name = '';
    if (/\s+[—–-]\s+/.test(line)) {
      const parts = line.split(/\s+[—–-]\s+/);
      id = parts[0].trim();
      name = parts.slice(1).join(' — ').trim();
    } else if (/\t|\s{2,}|\s*\|\s*/.test(line)) {
      const parts = line.split(/\t+|\s{2,}|\s*\|\s*/).map((p) => p.trim()).filter(Boolean);
      id = parts[0] || '';
      if (parts.length > 1) {
        const rest = parts.slice(1).filter((p) => {
          if (/^(?:default|current|active)$/i.test(p)) {
            isDefault = true;
            return false;
          }
          return true;
        });
        name = rest[0] || '';
      }
    } else {
      const tokens = line.split(/\s+/);
      id = tokens[0] || '';
      if (tokens.length > 1) {
        const rest = tokens.slice(1).filter((t) => {
          if (/^(?:default|current|active|\(default\)|\[default\])$/i.test(t)) {
            isDefault = true;
            return false;
          }
          return true;
        });
        // Avoid treating arbitrary error sentences ("Error: not logged in") as model IDs
        if (rest.length > 4) continue;
        name = rest.join(' ');
      }
    }

    id = id.replace(/^['"`]|['"`,:]$/g, '').trim();
    if (!id || !/^[a-z0-9][a-z0-9._:/-]{0,120}$/i.test(id)) continue;
    if (/^(?:error|warn|warning|info|note|run|try|use|see|http|https)$/i.test(id)) continue;

    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const entry = normalizeModelEntry(
      {
        id,
        name: name || id,
        provider: id.includes('/') ? id.split('/')[0] : 'antigravity',
        isDefault,
      },
      'antigravity'
    );
    if (entry) {
      entries.push(entry);
      if (isDefault && !detectedDefault) detectedDefault = entry.id;
    }
  }

  if (entries.length === 0) return { models: [], defaultModel: '', supportedEfforts: [] };

  // Collapse effort-suffixed sibling variants (e.g. gemini-4-neon-low/medium/high/xhigh -> gemini-4-neon)
  // only when a base model has >=2 effort variants so standalone slugs remain untouched.
  const EFFORT_SUFFIX_RE = /-(none|low|medium|high|xhigh|max)$/i;
  const EFFORT_NAME_SUFFIX_RE = /\s*\((?:none|low|medium|high|xhigh|extra\s*high|extra|max)\)\s*$/i;
  const variantGroups = new Map();
  for (const entry of entries) {
    const m = entry.id.match(EFFORT_SUFFIX_RE);
    if (!m) continue;
    const baseId = entry.id.slice(0, entry.id.length - m[0].length);
    const effort = m[1].toLowerCase();
    if (!baseId) continue;
    const key = baseId.toLowerCase();
    if (!variantGroups.has(key)) variantGroups.set(key, { baseId, items: [], efforts: new Set() });
    const grp = variantGroups.get(key);
    grp.items.push(entry);
    grp.efforts.add(effort);
  }

  const collapsed = [];
  const emittedBaseKeys = new Set();
  const discoveredEfforts = new Set();
  let collapsedDefault = detectedDefault;

  for (const entry of entries) {
    const m = entry.id.match(EFFORT_SUFFIX_RE);
    if (m) {
      const baseId = entry.id.slice(0, entry.id.length - m[0].length);
      const key = baseId.toLowerCase();
      const grp = variantGroups.get(key);
      if (grp && grp.efforts.size >= 2) {
        for (const eff of grp.efforts) discoveredEfforts.add(eff);
        if (emittedBaseKeys.has(key)) continue;
        emittedBaseKeys.add(key);
        const anyDefault = grp.items.some((it) => it.isDefault);
        if (anyDefault) collapsedDefault = grp.baseId;
        const cleanName = String(grp.items[0].name || '')
          .replace(EFFORT_NAME_SUFFIX_RE, '')
          .trim();
        const baseEntry = normalizeModelEntry(
          {
            id: grp.baseId,
            name: cleanName || grp.baseId,
            provider: grp.items[0].provider || 'antigravity',
            isDefault: anyDefault,
          },
          'antigravity'
        );
        if (baseEntry) collapsed.push(baseEntry);
        continue;
      }
    }
    collapsed.push(entry);
  }

  const applied = applyDefaultModelFlag(collapsed, collapsedDefault, { fallbackProvider: 'antigravity' });
  return {
    ...applied,
    supportedEfforts: normalizeSupportedEfforts(Array.from(discoveredEfforts)),
  };
}

export function readAgyConfiguredDefaultModel({ env = {}, fsImpl = fs } = {}) {
  const mergedEnv = { ...process.env, ...env };
  const envModel = String(mergedEnv.AGY_MODEL || mergedEnv.HANDOFF_AGY_MODEL || '').trim();
  if (envModel) return envModel;

  const home = resolveHome(env);
  const candidates = [
    path.join(home, '.gemini', 'antigravity-cli', 'settings.json'),
    path.join(home, '.gemini', 'config', 'settings.json'),
  ];
  for (const filePath of candidates) {
    const json = safeReadJson(filePath, fsImpl);
    if (!json) continue;
    const rawModel =
      typeof json.model === 'string'
        ? json.model
        : json.model?.name ||
          json.model?.id ||
          json.defaultModel ||
          json.default_model ||
          json.selectedModel ||
          '';
    const clean = String(rawModel || '').trim();
    if (clean) return clean;
  }
  return '';
}

export async function probeAgyModels({
  command = 'agy',
  execFn = defaultExecCommand,
  env = {},
  fsImpl = fs,
  defaultModels = [],
  installed = true,
  modelCachePath = '',
} = {}) {
  const configuredDefault = readAgyConfiguredDefaultModel({ env, fsImpl });
  const cachedEntry = modelCachePath ? readAcpModelCache(modelCachePath, { fsImpl }).harnesses?.agy : null;
  const cachedEfforts = Array.isArray(cachedEntry?.supportedEfforts) ? cachedEntry.supportedEfforts : [];

  // Prefer live passively-captured ACP models from .handoff-logs/model-cache.json when available
  if (cachedEntry && Array.isArray(cachedEntry.models) && cachedEntry.models.length > 0) {
    const cacheDefault = configuredDefault || cachedEntry.defaultModel || '';
    const merged = applyDefaultModelFlag(cachedEntry.models, cacheDefault, {
      fallbackProvider: 'antigravity',
      fallbackModels: defaultModels,
    });
    return {
      models: merged.models.slice(0, 80),
      defaultModel: merged.defaultModel,
      supportedEfforts: cachedEfforts,
      source: 'acp',
    };
  }

  let discovered = { models: [], defaultModel: '', supportedEfforts: [] };

  if (installed && typeof execFn === 'function') {
    try {
      const res = await execFn(command, ['models'], { timeoutMs: 8000, env });
      if (res?.ok && res.stdout) {
        discovered = parseAgyModelsOutput(res.stdout);
      }
    } catch {
      // Fallback gracefully to static defaults
    }
  }

  const effectiveDefault = configuredDefault || discovered.defaultModel || '';
  const effectiveEfforts =
    Array.isArray(discovered.supportedEfforts) && discovered.supportedEfforts.length > 0
      ? discovered.supportedEfforts
      : cachedEfforts;

  if (discovered.models.length > 0) {
    const merged = applyDefaultModelFlag(discovered.models, effectiveDefault, {
      fallbackProvider: 'antigravity',
      fallbackModels: defaultModels,
    });
    return {
      models: merged.models.slice(0, 80),
      defaultModel: merged.defaultModel,
      supportedEfforts: effectiveEfforts,
      source: 'cli',
    };
  }

  const fallback = applyDefaultModelFlag(defaultModels, effectiveDefault, {
    fallbackProvider: 'antigravity',
  });
  return {
    models: fallback.models,
    defaultModel: fallback.defaultModel,
    supportedEfforts: cachedEfforts,
    source: configuredDefault ? 'config' : 'static',
  };
}

/**
 * Extract top-level `model = "..."` from a Codex `config.toml` file.
 */
export function parseCodexConfigDefaultModel(tomlText = '') {
  const lines = String(tomlText || '').split(/\r?\n/);
  let inSection = false;
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      inSection = true;
      continue;
    }
    if (inSection) continue;
    const match = line.match(/^model\s*=\s*["']([^"']+)["']/i);
    if (match && match[1].trim()) {
      return match[1].trim();
    }
  }
  return '';
}

/**
 * Parse Codex CLI's local `~/.codex/models_cache.json` payload.
 */
export function parseCodexModelsCache(rawJson) {
  const parsed =
    typeof rawJson === 'string'
      ? (() => {
          try {
            return JSON.parse(rawJson);
          } catch {
            return null;
          }
        })()
      : rawJson;
  if (!parsed || typeof parsed !== 'object') return [];
  const arr = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed.models)
      ? parsed.models
      : Array.isArray(parsed.data)
        ? parsed.data
        : [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    if (!item) continue;
    if (typeof item === 'object' && item.visibility === 'hide') continue;
    const id =
      typeof item === 'string'
        ? item.trim()
        : String(item.slug || item.id || item.model || '').trim();
    if (!id) continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const name =
      typeof item === 'object'
        ? String(item.display_name || item.displayName || item.name || id).trim()
        : id;
    const entry = normalizeModelEntry(
      { id, name, provider: 'openai', isDefault: Boolean(item.isDefault || item.default) },
      'openai'
    );
    if (entry) out.push(entry);
  }
  return out;
}

export async function probeCodexModels({
  env = {},
  fsImpl = fs,
  defaultModels = [],
} = {}) {
  const mergedEnv = { ...process.env, ...env };
  const home = resolveHome(env);

  let configuredDefault = String(mergedEnv.CODEX_MODEL || mergedEnv.OPENAI_MODEL || '').trim();
  if (!configuredDefault) {
    const configPaths = [
      path.join(home, '.codex', 'config.toml'),
      path.join(home, '.config', 'codex', 'config.toml'),
    ];
    for (const p of configPaths) {
      const content = safeReadText(p, fsImpl);
      const found = parseCodexConfigDefaultModel(content);
      if (found) {
        configuredDefault = found;
        break;
      }
    }
  }

  let cachedModels = [];
  const cachePaths = [
    path.join(home, '.codex', 'models_cache.json'),
    path.join(home, '.config', 'codex', 'models_cache.json'),
  ];
  for (const p of cachePaths) {
    const json = safeReadJson(p, fsImpl);
    if (!json) continue;
    const parsed = parseCodexModelsCache(json);
    if (parsed.length > 0) {
      cachedModels = parsed;
      break;
    }
  }

  const combined = cachedModels.length > 0 ? [...cachedModels, ...defaultModels] : defaultModels;
  const merged = applyDefaultModelFlag(combined, configuredDefault, {
    fallbackProvider: 'openai',
    fallbackModels: defaultModels,
  });

  return {
    models: merged.models.slice(0, 80),
    defaultModel: merged.defaultModel,
    source: cachedModels.length > 0 ? 'cache' : configuredDefault ? 'config' : 'static',
  };
}

export async function probeClaudeModels({
  env = {},
  fsImpl = fs,
  defaultModels = [],
} = {}) {
  const mergedEnv = { ...process.env, ...env };
  const home = resolveHome(env);

  let configuredDefault = String(mergedEnv.ANTHROPIC_MODEL || mergedEnv.CLAUDE_MODEL || '').trim();
  const extraModels = [];
  const settingsPaths = [
    path.join(home, '.claude', 'settings.json'),
    path.join(home, '.claude.json'),
  ];

  for (const p of settingsPaths) {
    const json = safeReadJson(p, fsImpl);
    if (!json) continue;
    if (!configuredDefault) {
      const m =
        (typeof json.model === 'string' && json.model) ||
        (typeof json.defaultModel === 'string' && json.defaultModel) ||
        (typeof json.env?.ANTHROPIC_MODEL === 'string' && json.env.ANTHROPIC_MODEL) ||
        '';
      if (String(m).trim()) configuredDefault = String(m).trim();
    }
    const envTierModels = [
      json.env?.ANTHROPIC_DEFAULT_SONNET_MODEL,
      json.env?.ANTHROPIC_DEFAULT_OPUS_MODEL,
      json.env?.ANTHROPIC_DEFAULT_HAIKU_MODEL,
    ];
    for (const tm of envTierModels) {
      if (typeof tm === 'string' && tm.trim()) {
        extraModels.push(tm.trim());
      }
    }
    if (Array.isArray(json.availableModels)) {
      for (const am of json.availableModels) {
        if (am) extraModels.push(am);
      }
    }
  }

  const combined = extraModels.length > 0 ? [...extraModels, ...defaultModels] : defaultModels;
  const merged = applyDefaultModelFlag(combined, configuredDefault, {
    fallbackProvider: 'anthropic',
    fallbackModels: defaultModels,
  });

  return {
    models: merged.models.slice(0, 80),
    defaultModel: merged.defaultModel,
    source: configuredDefault || extraModels.length > 0 ? 'config' : 'static',
  };
}

export async function probeGeminiModels({
  env = {},
  fsImpl = fs,
  defaultModels = [],
} = {}) {
  const mergedEnv = { ...process.env, ...env };
  const home = resolveHome(env);

  let configuredDefault = String(mergedEnv.GEMINI_MODEL || '').trim();
  if (!configuredDefault) {
    const json = safeReadJson(path.join(home, '.gemini', 'settings.json'), fsImpl);
    if (json) {
      const m =
        typeof json.model === 'string'
          ? json.model
          : json.model?.name || json.defaultModel || '';
      if (String(m).trim()) configuredDefault = String(m).trim();
    }
  }

  const merged = applyDefaultModelFlag(defaultModels, configuredDefault, {
    fallbackProvider: 'google',
    fallbackModels: defaultModels,
  });

  return {
    models: merged.models.slice(0, 80),
    defaultModel: merged.defaultModel,
    source: configuredDefault ? 'config' : 'static',
  };
}

export function probeOpenCodeDefaultModel({ env = {}, fsImpl = fs } = {}) {
  const mergedEnv = { ...process.env, ...env };
  const envModel = String(mergedEnv.OPENCODE_MODEL || '').trim();
  if (envModel) return envModel;

  const home = resolveHome(env);
  const paths = [
    path.join(home, '.config', 'opencode', 'opencode.json'),
    path.join(home, '.local', 'share', 'opencode', 'opencode.json'),
  ];
  for (const p of paths) {
    const json = safeReadJson(p, fsImpl);
    if (!json) continue;
    const m = typeof json.model === 'string' ? json.model.trim() : '';
    if (m) return m;
  }
  return '';
}

function defaultProviderForHarness(harnessId) {
  const id = normalizeHarnessId(harnessId);
  if (id === 'agy') return 'antigravity';
  if (id === 'claude') return 'anthropic';
  if (id === 'codex') return 'openai';
  if (id === 'gemini') return 'google';
  return '';
}

/**
 * Read passively captured ACP model & thought_level cache from `.handoff-logs/model-cache.json`.
 */
export function readAcpModelCache(cachePath, { fsImpl = fs } = {}) {
  const empty = { version: 1, updatedAt: null, harnesses: {} };
  if (!cachePath) return empty;
  const parsed = safeReadJson(cachePath, fsImpl);
  if (!parsed || typeof parsed !== 'object') return empty;
  const rawHarnesses = parsed.harnesses && typeof parsed.harnesses === 'object' ? parsed.harnesses : {};
  const harnesses = {};
  for (const [rawId, entry] of Object.entries(rawHarnesses)) {
    const id = normalizeHarnessId(rawId);
    if (!id || !entry || typeof entry !== 'object') continue;
    const provider = defaultProviderForHarness(id);
    const models = (Array.isArray(entry.models) ? entry.models : [])
      .map((m) => normalizeModelEntry(m, provider))
      .filter(Boolean)
      .slice(0, 80);
    const supportedEfforts = normalizeSupportedEfforts(entry.supportedEfforts || []);
    const defaultModel = String(entry.defaultModel || '').trim();
    const defaultEffort = String(entry.defaultEffort || '').trim().toLowerCase();
    if (models.length === 0 && supportedEfforts.length === 0 && !defaultModel) continue;
    const applied =
      models.length > 0
        ? applyDefaultModelFlag(models, defaultModel, { fallbackProvider: provider })
        : { models: [], defaultModel };
    harnesses[id] = {
      models: applied.models,
      defaultModel: applied.defaultModel || defaultModel,
      supportedEfforts,
      defaultEffort,
      capturedAt: String(entry.capturedAt || parsed.updatedAt || ''),
      source: 'acp',
    };
  }
  return {
    version: 1,
    updatedAt: parsed.updatedAt || null,
    harnesses,
  };
}

/**
 * Persist passively captured ACP model & thought_level cache to `.handoff-logs/model-cache.json`.
 */
export function writeAcpModelCache(cachePath, cacheData, { fsImpl = fs } = {}) {
  if (!cachePath || !fsImpl) return false;
  if (typeof fsImpl.writeFileSync !== 'function') return false;
  try {
    if (typeof fsImpl.mkdirSync === 'function') {
      fsImpl.mkdirSync(path.dirname(cachePath), { recursive: true });
    }
    const payload = {
      version: 1,
      updatedAt: new Date().toISOString(),
      harnesses: cacheData?.harnesses && typeof cacheData.harnesses === 'object' ? cacheData.harnesses : {},
    };
    const tmpPath = `${cachePath}.tmp-${process.pid}`;
    if (typeof fsImpl.renameSync === 'function') {
      fsImpl.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
      fsImpl.renameSync(tmpPath, cachePath);
    } else {
      fsImpl.writeFileSync(cachePath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Merge newly captured ACP `configOptions` (models + thought_level + currentValue) into the local cache file.
 */
export function mergeAcpDiscoveredIntoCache(cachePath, harnessId, discovered = {}, { fsImpl = fs } = {}) {
  const id = normalizeHarnessId(harnessId);
  if (!id || !discovered || typeof discovered !== 'object') return null;

  const provider = defaultProviderForHarness(id);
  const existingCache = cachePath ? readAcpModelCache(cachePath, { fsImpl }) : { version: 1, harnesses: {} };
  const prev = existingCache.harnesses[id] || {
    models: [],
    defaultModel: '',
    supportedEfforts: [],
    defaultEffort: '',
  };

  const incomingModels = (Array.isArray(discovered.models) ? discovered.models : [])
    .map((m) => normalizeModelEntry(m, provider))
    .filter(Boolean)
    .slice(0, 80);
  const incomingEfforts = normalizeSupportedEfforts(discovered.supportedEfforts || []);
  const incomingDefaultModel = String(discovered.defaultModel || '').trim();
  const incomingDefaultEffort = String(discovered.defaultEffort || '').trim().toLowerCase();

  if (
    incomingModels.length === 0 &&
    incomingEfforts.length === 0 &&
    !incomingDefaultModel &&
    !incomingDefaultEffort
  ) {
    return null;
  }

  const baseModels = incomingModels.length > 0 ? incomingModels : prev.models;
  const effectiveDefaultModel = incomingDefaultModel || prev.defaultModel || '';
  const applied =
    baseModels.length > 0
      ? applyDefaultModelFlag(baseModels, effectiveDefaultModel, { fallbackProvider: provider })
      : { models: [], defaultModel: effectiveDefaultModel };

  const mergedEntry = {
    models: applied.models,
    defaultModel: applied.defaultModel || effectiveDefaultModel,
    supportedEfforts: incomingEfforts.length > 0 ? incomingEfforts : prev.supportedEfforts || [],
    defaultEffort: incomingDefaultEffort || prev.defaultEffort || '',
    capturedAt: new Date().toISOString(),
    source: 'acp',
  };

  existingCache.harnesses[id] = mergedEntry;
  if (cachePath) {
    writeAcpModelCache(cachePath, existingCache, { fsImpl });
  }
  return mergedEntry;
}

function findFastModelId(models = [], fallback = '') {
  const fast = (Array.isArray(models) ? models : []).find((m) => m?.isFast || m?.tier === 'fast');
  return fast?.id || fallback || '';
}

/**
 * Overlay cached/live ACP models & supportedEfforts onto a runner's harnessDetectionCache object.
 * Returns `{ detection, changed }` without mutating callers unexpectedly.
 */
export function applyCachedAcpModelsToDetection(detection, cacheData) {
  if (!detection || typeof detection !== 'object') {
    return { detection, changed: false };
  }
  const cacheHarnesses = cacheData?.harnesses && typeof cacheData.harnesses === 'object' ? cacheData.harnesses : {};
  const list = Array.isArray(detection.harnesses) ? detection.harnesses : [];
  let changed = false;

  const nextHarnesses = list.map((h) => {
    if (!h || !h.id) return h;
    const id = normalizeHarnessId(h.id);
    const cached = cacheHarnesses[id];
    if (!cached) return h;

    const provider = defaultProviderForHarness(id);
    const hasCachedModels = Array.isArray(cached.models) && cached.models.length > 0;
    const hasCachedEfforts = Array.isArray(cached.supportedEfforts) && cached.supportedEfforts.length > 0;

    let nextModels = Array.isArray(h.models) ? h.models : [];
    let nextDefaultModel = String(h.defaultModel || '').trim();
    let nextSource = String(h.modelDiscoverySource || 'static');

    if (hasCachedModels) {
      const targetDef = cached.defaultModel || nextDefaultModel;
      const applied = applyDefaultModelFlag(cached.models, targetDef, { fallbackProvider: provider });
      nextModels = applied.models;
      nextDefaultModel = applied.defaultModel || targetDef;
      nextSource = 'acp';
    } else if (cached.defaultModel && cached.defaultModel !== nextDefaultModel) {
      const applied = applyDefaultModelFlag(nextModels, cached.defaultModel, { fallbackProvider: provider });
      nextModels = applied.models;
      nextDefaultModel = applied.defaultModel || cached.defaultModel;
      nextSource = 'acp';
    }

    const nextEfforts = hasCachedEfforts
      ? normalizeSupportedEfforts(cached.supportedEfforts)
      : normalizeSupportedEfforts(h.supportedEfforts || []);
    const nextFastModel = findFastModelId(nextModels, h.fastModel || '');

    const prevSig = JSON.stringify({
      m: (h.models || []).map((m) => [m.id, m.name, m.hint || '', Boolean(m.isDefault)]),
      d: h.defaultModel || '',
      e: h.supportedEfforts || [],
      s: h.modelDiscoverySource || '',
    });
    const nextSig = JSON.stringify({
      m: nextModels.map((m) => [m.id, m.name, m.hint || '', Boolean(m.isDefault)]),
      d: nextDefaultModel || '',
      e: nextEfforts,
      s: nextSource,
    });
    if (prevSig !== nextSig) {
      changed = true;
    }

    return {
      ...h,
      models: nextModels,
      defaultModel: nextDefaultModel,
      fastModel: nextFastModel,
      supportedEfforts: nextEfforts,
      modelDiscoverySource: nextSource,
    };
  });

  const defaultHarnessId = normalizeHarnessId(detection.defaultHarness);
  const defEntry = nextHarnesses.find((h) => normalizeHarnessId(h.id) === defaultHarnessId) || nextHarnesses[0];
  const nextTopDefaultModel =
    defEntry?.defaultModel ||
    defEntry?.models?.find((m) => m.isDefault)?.id ||
    detection.defaultModel ||
    '';
  if (nextTopDefaultModel !== (detection.defaultModel || '')) {
    changed = true;
  }

  return {
    detection: {
      ...detection,
      defaultModel: nextTopDefaultModel,
      harnesses: nextHarnesses,
      probedAt: changed ? new Date().toISOString() : detection.probedAt,
    },
    changed,
  };
}

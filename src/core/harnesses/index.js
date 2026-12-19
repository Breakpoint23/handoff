import { BUILTIN_HARNESS_IDS, DEFAULT_HARNESS_ID, normalizeHarnessId } from './base.js';
import { AgyAdapter } from './agy.js';
import { OpenCodeAdapter } from './opencode.js';
import { GeminiCliAdapter } from './gemini.js';
import { ClaudeCodeAdapter } from './claude.js';
import { CodexCliAdapter } from './codex.js';
import {
  CustomHarnessAdapter,
  createCustomHarnessAdapter,
  isCustomHarnessConfig,
} from './custom.js';

export {
  HarnessAdapter,
  DEFAULT_HARNESS_ID,
  BUILTIN_HARNESS_IDS,
  SUPPORTED_EFFORT_ORDER,
  KNOWN_MODEL_CAPABILITIES,
  normalizeHarnessId,
  normalizeModelEntry,
  normalizeSupportedEfforts,
  inferModelCapability,
  normalizeTurnResult,
  probeBinary,
  defaultExecCommand,
} from './base.js';
export { spawnStreamingAgent } from './stream-exec.js';
export {
  AgyAdapter,
  AGY_DEFAULT_MODELS,
  AGY_DEFAULT_SUPPORTED_EFFORTS,
  buildAgyStreamArgs,
} from './agy.js';
export {
  OpenCodeAdapter,
  OPENCODE_DEFAULT_MODELS,
  buildOpenCodeAcpArgs,
  buildOpenCodeStreamArgs,
  parseOpenCodeModelsOutput,
} from './opencode.js';
export {
  GeminiCliAdapter,
  GEMINI_CLI_DEFAULT_MODELS,
  buildGeminiAcpArgs,
  buildGeminiStreamArgs,
} from './gemini.js';
export {
  ClaudeCodeAdapter,
  CLAUDE_DEFAULT_MODELS,
  buildClaudeStreamArgs,
  mapClaudeReasoningEffort,
} from './claude.js';
export {
  CodexCliAdapter,
  CODEX_DEFAULT_MODELS,
  buildCodexStreamArgs,
  mapCodexReasoningEffort,
} from './codex.js';
export {
  CustomHarnessAdapter,
  PlainTextOutputParser,
  CUSTOM_HARNESS_TEMPLATES,
  interpolateArgTemplate,
  buildCustomArgs,
  createCustomHarnessAdapter,
  isCustomHarnessConfig,
} from './custom.js';
export {
  HANDOFF_SKILL_START_MARKER,
  HANDOFF_SKILL_END_MARKER,
  renderHandoffSkillContent,
  buildAgentsMdBlock,
  upsertManagedMarkdownBlock,
  syncHarnessSkills,
} from './skill-sync.js';
export {
  MODEL_CACHE_FILENAME,
  getModelCachePath,
  readAcpModelCache,
  writeAcpModelCache,
  mergeAcpDiscoveredIntoCache,
  applyCachedAcpModelsToDetection,
  applyDefaultModelFlag,
  parseAgyModelsOutput,
  readAgyConfiguredDefaultModel,
  probeAgyModels,
  parseCodexConfigDefaultModel,
  parseCodexModelsCache,
  probeCodexModels,
  probeClaudeModels,
  probeGeminiModels,
  probeOpenCodeDefaultModel,
} from './model-discovery.js';

export class HarnessRegistry {
  constructor(adapters = []) {
    this._adapters = new Map();
    for (const adapter of adapters) {
      this.register(adapter);
    }
  }

  register(adapter) {
    if (!adapter || !adapter.id) {
      throw new Error('Cannot register invalid harness adapter.');
    }
    this._adapters.set(normalizeHarnessId(adapter.id), adapter);
    return this;
  }

  get(id) {
    const key = normalizeHarnessId(id);
    return key ? this._adapters.get(key) || null : null;
  }

  has(id) {
    return Boolean(this.get(id));
  }

  list() {
    return Array.from(this._adapters.values());
  }

  ids() {
    return Array.from(this._adapters.keys());
  }

  getStaticCatalog() {
    return this.list().map((adapter) => ({
      id: adapter.id,
      name: adapter.name,
      command: adapter.defaultCommand,
      installed: false,
      authenticated: false,
      version: '',
      transports: [...adapter.transports],
      defaultTransport: adapter.defaultTransport,
      interactivePermissions: adapter.defaultTransport === 'acp',
      defaultModel: adapter.getDefaultModel(),
      fastModel: adapter.getFastModel(),
      supportedEfforts: [...adapter.supportedEfforts],
      modelDiscoverySource: 'static',
      models: adapter.defaultModels.map((m) => ({ ...m })),
      availableRunners: [],
    }));
  }

  async detectAll({
    overrides = {},
    execFn,
    env = {},
    fsImpl,
    defaultHarness = DEFAULT_HARNESS_ID,
    modelCachePath = '',
  } = {}) {
    const adapters = this.list();
    const detected = await Promise.all(
      adapters.map(async (adapter) => {
        const override = overrides?.[adapter.id] || {};
        try {
          const info = await adapter.detect({
            command: override.command,
            execFn,
            env,
            fsImpl,
            modelCachePath,
          });
          return {
            ...info,
            supportedEfforts: Array.isArray(info.supportedEfforts)
              ? info.supportedEfforts
              : [...adapter.supportedEfforts],
            defaultTransport: override.transport || info.defaultTransport || adapter.defaultTransport,
          };
        } catch (err) {
          return {
            id: adapter.id,
            name: adapter.name,
            command: adapter.getCommand(override.command),
            installed: false,
            authenticated: false,
            version: '',
            transports: [...adapter.transports],
            defaultTransport: override.transport || adapter.defaultTransport,
            interactivePermissions: (override.transport || adapter.defaultTransport) === 'acp',
            defaultModel: adapter.getDefaultModel(),
            fastModel: adapter.getFastModel(),
            supportedEfforts: [...adapter.supportedEfforts],
            modelDiscoverySource: 'static',
            models: adapter.defaultModels.map((m) => ({ ...m })),
            error: err?.message || String(err),
          };
        }
      })
    );

    const installedIds = detected.filter((h) => h.installed).map((h) => h.id);
    const preferred = normalizeHarnessId(defaultHarness, DEFAULT_HARNESS_ID);
    const resolvedDefault = installedIds.includes(preferred)
      ? preferred
      : installedIds[0] || preferred;

    const defaultEntry = detected.find((h) => h.id === resolvedDefault) || detected[0] || null;
    const defaultModel =
      defaultEntry?.defaultModel ||
      defaultEntry?.models?.find((m) => m.isDefault)?.id ||
      defaultEntry?.models?.[0]?.id ||
      '';

    return {
      defaultHarness: resolvedDefault,
      defaultModel,
      harnesses: detected,
      installedIds,
      probedAt: new Date().toISOString(),
    };
  }
}

export function createDefaultHarnessRegistry(options = {}) {
  const overrides = options.overrides || {};
  const registry = new HarnessRegistry([
    new AgyAdapter(overrides.agy || {}),
    new OpenCodeAdapter(overrides.opencode || {}),
    new GeminiCliAdapter(overrides.gemini || {}),
    new ClaudeCodeAdapter(overrides.claude || {}),
    new CodexCliAdapter(overrides.codex || {}),
  ]);

  // Register custom CLI/ACP harnesses declared in overrides (e.g. runner.harnesses.aider / goose / amp / custom)
  for (const [rawId, spec] of Object.entries(overrides)) {
    const id = normalizeHarnessId(rawId);
    if (!id || BUILTIN_HARNESS_IDS.includes(id)) continue;
    if (isCustomHarnessConfig(id, spec)) {
      registry.register(createCustomHarnessAdapter(id, spec));
    }
  }

  // Also support explicit `customHarnesses` array or map
  if (Array.isArray(options.customHarnesses)) {
    for (const spec of options.customHarnesses) {
      if (spec instanceof CustomHarnessAdapter) {
        registry.register(spec);
      } else if (spec && typeof spec === 'object' && (spec.id || spec.template)) {
        registry.register(createCustomHarnessAdapter(spec.id || spec.template, spec));
      }
    }
  } else if (options.customHarnesses && typeof options.customHarnesses === 'object') {
    for (const [rawId, spec] of Object.entries(options.customHarnesses)) {
      const id = normalizeHarnessId(rawId);
      if (!id) continue;
      registry.register(createCustomHarnessAdapter(id, spec));
    }
  }

  return registry;
}

import { DEFAULT_HARNESS_ID, normalizeHarnessId } from './base.js';
import { AgyAdapter } from './agy.js';
import { OpenCodeAdapter } from './opencode.js';
import { GeminiCliAdapter } from './gemini.js';

export {
  HarnessAdapter,
  DEFAULT_HARNESS_ID,
  BUILTIN_HARNESS_IDS,
  normalizeHarnessId,
  normalizeModelEntry,
  normalizeTurnResult,
  probeBinary,
  defaultExecCommand,
} from './base.js';
export { spawnStreamingAgent } from './stream-exec.js';
export { AgyAdapter, AGY_DEFAULT_MODELS, buildAgyStreamArgs } from './agy.js';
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
      fastModel: adapter.getFastModel(),
      models: adapter.defaultModels.map((m) => ({ ...m })),
      availableRunners: [],
    }));
  }

  async detectAll({ overrides = {}, execFn, env = {}, fsImpl, defaultHarness = DEFAULT_HARNESS_ID } = {}) {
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
          });
          return {
            ...info,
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
            fastModel: adapter.getFastModel(),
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

    return {
      defaultHarness: resolvedDefault,
      harnesses: detected,
      installedIds,
    };
  }
}

export function createDefaultHarnessRegistry(options = {}) {
  const overrides = options.overrides || {};
  return new HarnessRegistry([
    new AgyAdapter(overrides.agy || {}),
    new OpenCodeAdapter(overrides.opencode || {}),
    new GeminiCliAdapter(overrides.gemini || {}),
  ]);
}

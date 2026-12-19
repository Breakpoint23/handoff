import {
  createDefaultHarnessRegistry,
  normalizeHarnessId,
  normalizeModelEntry,
  normalizeSupportedEfforts,
  DEFAULT_HARNESS_ID,
} from './index.js';

/**
 * Aggregate harness capabilities advertised by online runners with the built-in static catalog.
 * Backwards-compatible with older runners that only advertise `capabilities.agent`.
 */
export function buildHarnessCatalog(runners = [], { defaultHarness = DEFAULT_HARNESS_ID } = {}) {
  const registry = createDefaultHarnessRegistry();
  const byId = new Map();

  for (const entry of registry.getStaticCatalog()) {
    byId.set(entry.id, {
      ...entry,
      supportedEfforts: Array.isArray(entry.supportedEfforts) ? [...entry.supportedEfforts] : [],
      models: entry.models.map((m) => ({ ...m })),
      availableRunners: [],
    });
  }

  const onlineRunners = (Array.isArray(runners) ? runners : []).filter(
    (r) => r && r.is_online !== false && r.status !== 'offline'
  );

  for (const runner of onlineRunners) {
    const caps = runner.capabilities || {};
    const advertised = Array.isArray(caps.harnesses) ? caps.harnesses : [];

    if (advertised.length === 0 && caps.agent) {
      // Backwards compatibility for legacy runners that only advertise `agent: "agy"`
      const legacyId = normalizeHarnessId(caps.agent, DEFAULT_HARNESS_ID);
      const target = byId.get(legacyId) || {
        id: legacyId,
        name: legacyId,
        command: String(caps.agent),
        installed: true,
        authenticated: true,
        version: '',
        transports: [caps.transport || 'acp'],
        defaultTransport: caps.transport || 'acp',
        interactivePermissions: Boolean(caps.interactivePermissions),
        fastModel: legacyId === 'agy' ? 'flash' : '',
        models: [],
        availableRunners: [],
      };
      target.installed = true;
      target.authenticated = true;
      if (!target.availableRunners.includes(runner.id)) {
        target.availableRunners.push(runner.id);
      }
      byId.set(legacyId, target);
      continue;
    }

    for (const raw of advertised) {
      if (!raw || typeof raw !== 'object') continue;
      const id = normalizeHarnessId(raw.id);
      if (!id) continue;

      const existing = byId.get(id) || {
        id,
        name: raw.name || id,
        command: raw.command || id,
        installed: false,
        authenticated: false,
        version: '',
        transports: Array.isArray(raw.transports) ? [...raw.transports] : ['stream-json'],
        defaultTransport: raw.defaultTransport || 'stream-json',
        interactivePermissions: Boolean(raw.interactivePermissions),
        defaultModel: raw.defaultModel || '',
        fastModel: raw.fastModel || '',
        supportedEfforts: normalizeSupportedEfforts(raw.supportedEfforts || []),
        modelDiscoverySource: raw.modelDiscoverySource || 'static',
        models: [],
        availableRunners: [],
      };

      if (raw.installed) {
        existing.installed = true;
        if (!existing.availableRunners.includes(runner.id)) {
          existing.availableRunners.push(runner.id);
        }
      }
      if (raw.authenticated) existing.authenticated = true;
      if (raw.version && !existing.version) existing.version = String(raw.version);
      if (raw.fastModel) existing.fastModel = String(raw.fastModel);
      if (raw.interactivePermissions) existing.interactivePermissions = true;
      if (raw.installed && raw.defaultModel) {
        existing.defaultModel = String(raw.defaultModel).trim();
      }
      if (raw.installed && Array.isArray(raw.supportedEfforts) && raw.supportedEfforts.length > 0) {
        const liveEfforts = normalizeSupportedEfforts(raw.supportedEfforts);
        if (liveEfforts.length > 0) {
          existing.supportedEfforts =
            existing.availableRunners.length === 1
              ? liveEfforts
              : normalizeSupportedEfforts([...(existing.supportedEfforts || []), ...liveEfforts]);
        }
      }
      if (raw.installed && raw.modelDiscoverySource) {
        existing.modelDiscoverySource = String(raw.modelDiscoverySource);
      }

      // Merge runner-reported models when the harness is installed on this runner
      if (raw.installed && Array.isArray(raw.models) && raw.models.length > 0) {
        const normalized = raw.models.map((m) => normalizeModelEntry(m)).filter(Boolean);
        if (existing.availableRunners.length === 1) {
          // Replace static fallback list with live models from first installed runner
          existing.models = normalized;
        } else {
          const seen = new Set(existing.models.map((m) => m.id.toLowerCase()));
          for (const m of normalized) {
            if (!seen.has(m.id.toLowerCase())) {
              seen.add(m.id.toLowerCase());
              existing.models.push(m);
            }
          }
        }
      }

      if (existing.defaultModel && Array.isArray(existing.models) && existing.models.length > 0) {
        const defLower = existing.defaultModel.toLowerCase();
        if (existing.models.some((m) => m.id.toLowerCase() === defLower)) {
          existing.models = existing.models.map((m) => ({
            ...m,
            isDefault: m.id.toLowerCase() === defLower,
          }));
        }
      }

      byId.set(id, existing);
    }
  }

  const harnesses = Array.from(byId.values());
  const installedIds = harnesses.filter((h) => h.installed).map((h) => h.id);

  return {
    defaultHarness: normalizeHarnessId(defaultHarness, DEFAULT_HARNESS_ID),
    installedIds,
    harnesses,
  };
}

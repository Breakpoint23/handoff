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

      const rawSource = String(raw.modelDiscoverySource || '').trim().toLowerCase();
      const isLegacyAgyStaticList =
        id === 'agy' &&
        (!rawSource || rawSource === 'static') &&
        Array.isArray(raw.models) &&
        raw.models.length > 0 &&
        raw.models.every((m) => {
          const slug = String(typeof m === 'string' ? m : m?.id || m?.modelId || '').trim().toLowerCase();
          return slug === 'pro' || slug === 'flash' || slug === 'flash_lite';
        });
      const isStaleStaticFallback =
        existing.models.length > 0 && (rawSource === 'static' || isLegacyAgyStaticList);
      const isLiveModels = !isStaleStaticFallback;
      const hadLiveModels = Boolean(existing._appliedRunnerModels);

      if (raw.installed) {
        existing.installed = true;
        if (!existing.availableRunners.includes(runner.id)) {
          existing.availableRunners.push(runner.id);
        }
      }
      if (raw.authenticated) existing.authenticated = true;
      if (raw.version && !existing.version) existing.version = String(raw.version);
      if (raw.fastModel && (isLiveModels || !existing.fastModel)) {
        existing.fastModel = String(raw.fastModel);
      }
      if (raw.interactivePermissions) existing.interactivePermissions = true;
      if (raw.installed && raw.defaultModel && (isLiveModels || !existing.defaultModel)) {
        existing.defaultModel = String(raw.defaultModel).trim();
      }
      if (raw.installed && Array.isArray(raw.supportedEfforts) && raw.supportedEfforts.length > 0) {
        const liveEfforts = normalizeSupportedEfforts(raw.supportedEfforts);
        if (liveEfforts.length > 0) {
          existing.supportedEfforts =
            !hadLiveModels
              ? liveEfforts
              : normalizeSupportedEfforts([...(existing.supportedEfforts || []), ...liveEfforts]);
        }
      }
      if (raw.installed && rawSource && (isLiveModels || !existing.modelDiscoverySource)) {
        existing.modelDiscoverySource = rawSource;
      }

      // Merge runner-reported models when the harness is installed on this runner.
      // Never let an un-restarted runner's stale static fallback overwrite the server's built-in catalog.
      if (raw.installed && Array.isArray(raw.models) && raw.models.length > 0 && isLiveModels) {
        const normalized = raw.models.map((m) => normalizeModelEntry(m)).filter(Boolean);
        if (!hadLiveModels) {
          // Replace static fallback list with live models from first live-reporting runner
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
        existing._appliedRunnerModels = true;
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

  const harnesses = Array.from(byId.values()).map(({ _appliedRunnerModels, ...clean }) => clean);
  const installedIds = harnesses.filter((h) => h.installed).map((h) => h.id);

  return {
    defaultHarness: normalizeHarnessId(defaultHarness, DEFAULT_HARNESS_ID),
    installedIds,
    harnesses,
  };
}

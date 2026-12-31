import path from 'node:path';
import {
  DEFAULT_HARNESS_ID,
  normalizeHarnessId,
  normalizeTurnResult,
} from '../harnesses/base.js';
import { resolveOrchestratorSubagentModels } from '../model-policy.js';
import { isFeatureEnabled } from '../hardening.js';
import { loadQaManifest } from './manifest.js';
import { bootQaSandbox } from './sandbox.js';
import { discoverQaBrowser } from './browser-setup.js';
import {
  buildQaCoverageMatrix,
  buildQaCoverageSummary,
  formatQaCoverageMarkdown,
} from './coverage.js';
import {
  QA_LENSES,
  recordObservedQaTools,
  buildBugHuntPrompt,
  parseQaVerdict,
} from './prompts.js';

const PREFERRED_ACP_HARNESS_ORDER = ['agy', 'opencode', 'gemini'];

function isAcpCapableAdapter(adapter) {
  return Boolean(
    adapter &&
      Array.isArray(adapter.transports) &&
      adapter.transports.some((t) => String(t || '').trim().toLowerCase() === 'acp')
  );
}

function resolveInstalledSetFromCache(harnessDetectionCache) {
  if (!harnessDetectionCache || typeof harnessDetectionCache !== 'object') {
    return null;
  }
  if (Array.isArray(harnessDetectionCache.installedIds)) {
    return new Set(
      harnessDetectionCache.installedIds
        .map((id) => normalizeHarnessId(id))
        .filter(Boolean)
    );
  }
  if (
    Array.isArray(harnessDetectionCache.harnesses) &&
    harnessDetectionCache.harnesses.length > 0
  ) {
    return new Set(
      harnessDetectionCache.harnesses
        .filter((h) => h && h.installed === true)
        .map((h) => normalizeHarnessId(h.id))
        .filter(Boolean)
    );
  }
  return null;
}

/**
 * Resolve an installed ACP-capable harness for `stage-qa` or `bug-hunt` and
 * explicitly force `transport: 'acp'` (even for `gemini` whose defaultTransport is `stream-json`).
 *
 * Invariants:
 * - Only selects adapters whose `transports` includes `'acp'` (`agy`, `opencode`, `gemini`, or custom ACP).
 * - When `harnessDetectionCache` provides explicit installation info (`installedIds` array—even `[]`—or
 *   `harnesses` entries), strictly filters to installed harnesses regardless of `allowUninstalled`.
 * - When no ACP-capable harness is available, returns `{ available: false, target: null, skippedReason }`
 *   so callers skip `stage-qa` or fail fast on `bug-hunt` instead of running a toolless QA turn.
 */
export function resolveAcpQaTarget({
  requestedHarness = '',
  requestedModel = '',
  registry = null,
  harnessDetectionCache = null,
  harnessOverrides = {},
  configuredDefaultHarness = DEFAULT_HARNESS_ID,
  effectiveModel = '',
  agentCommand = 'agy',
  allowUninstalled = false,
  config = {},
  harnessSettings = null,
  modelSettings = null,
} = {}) {
  const normalizedRequested = normalizeHarnessId(requestedHarness || '');
  const detectedHarnesses = Array.isArray(harnessDetectionCache?.harnesses)
    ? harnessDetectionCache.harnesses
    : [];
  const installedSet = resolveInstalledSetFromCache(harnessDetectionCache);

  const getAdapter = (id) => {
    if (!id || !registry) return null;
    if (typeof registry.has === 'function' && !registry.has(id)) return null;
    if (typeof registry.get !== 'function') return null;
    return registry.get(id) || null;
  };

  const isEligible = (id) => {
    const adapter = getAdapter(id);
    if (!isAcpCapableAdapter(adapter)) return false;
    if (installedSet !== null) {
      return installedSet.has(id);
    }
    return Boolean(allowUninstalled || !harnessDetectionCache || installedSet === null);
  };

  const candidates = [];
  const seen = new Set();
  const pushCandidate = (id) => {
    const norm = normalizeHarnessId(id);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    candidates.push(norm);
  };

  if (normalizedRequested) pushCandidate(normalizedRequested);
  for (const id of PREFERRED_ACP_HARNESS_ORDER) pushCandidate(id);
  if (typeof registry?.list === 'function') {
    for (const adapter of registry.list()) {
      if (isAcpCapableAdapter(adapter)) {
        pushCandidate(adapter.id);
      }
    }
  }

  let resolvedHarness = '';
  for (const candidate of candidates) {
    if (isEligible(candidate)) {
      resolvedHarness = candidate;
      break;
    }
  }

  if (!resolvedHarness) {
    const installedNote =
      installedSet !== null
        ? installedSet.size > 0
          ? ` (installed: ${[...installedSet].join(', ')})`
          : ' (installed: none)'
        : '';
    return {
      available: false,
      target: null,
      skippedReason: `No ACP-capable harness (agy, opencode, gemini, or custom ACP) is installed on this runner${installedNote}; QA requires ACP transport to attach the handoff-qa MCP server.`,
    };
  }

  const adapter = getAdapter(resolvedHarness);
  const detectedInfo = detectedHarnesses.find((h) => normalizeHarnessId(h?.id) === resolvedHarness) || null;
  const override = harnessOverrides?.[resolvedHarness] || {};
  const workspaceDefaultHarness = normalizeHarnessId(
    harnessSettings?.defaultHarness || configuredDefaultHarness,
    DEFAULT_HARNESS_ID
  );

  let fallbackReason = '';
  if (normalizedRequested && normalizedRequested !== resolvedHarness) {
    const reqAdapter = getAdapter(normalizedRequested);
    const reqLacksAcp = Boolean(reqAdapter && !isAcpCapableAdapter(reqAdapter));
    fallbackReason = reqLacksAcp
      ? `Requested QA harness "${normalizedRequested}" does not support ACP; fell back to "${resolvedHarness}" with forced transport "acp".`
      : `Requested QA harness "${normalizedRequested}" is unavailable on this runner; fell back to "${resolvedHarness}" with forced transport "acp".`;
  }

  let resolvedModel = '';
  if (!fallbackReason && String(requestedModel || '').trim()) {
    resolvedModel = String(requestedModel).trim();
  } else if (override.model) {
    resolvedModel = String(override.model).trim();
  } else {
    const subagentModels = resolveOrchestratorSubagentModels({
      harness: resolvedHarness,
      defaultHarness: workspaceDefaultHarness,
      modelSettings,
      runnerConfig: config?.runner,
      detectedHarnessInfo: detectedInfo,
      adapter,
      harnessOverride: override,
    });
    resolvedModel =
      subagentModels.reviewModel ||
      (resolvedHarness === configuredDefaultHarness ? String(effectiveModel || '').trim() : '') ||
      '';
  }

  const command =
    override.command ||
    (resolvedHarness === DEFAULT_HARNESS_ID ? agentCommand : '') ||
    adapter?.defaultCommand ||
    resolvedHarness;

  return {
    available: true,
    skippedReason: '',
    target: {
      stage: 'qa',
      enabled: true,
      harness: resolvedHarness,
      requestedHarness: normalizedRequested || resolvedHarness,
      model: resolvedModel,
      reasoningEffort: '',
      transport: 'acp',
      command,
      adapter,
      fallbackReason,
    },
  };
}

function resolveEffectiveQaEnv(env = {}) {
  return {
    ...process.env,
    ...(env && typeof env === 'object' ? env : {}),
  };
}

/**
 * Execute a dedicated read-only `bug-hunt` QA sweep targeting `AGENT-<SLUG>`.
 *
 * Hard invariants:
 * - Enforces the `qaPlugins` kill-switch (hardened profile / server features).
 * - Resolves a forced-ACP harness via `resolveAcpQaTarget()` or fails fast.
 * - Loads `.handoff/qa.json` and boots/tears down the ephemeral QA sandbox in `finally`.
 * - Forwards `stageSandbox: true`, `stageReadOnly: true`, and `stageMeta: { qaSandbox, qaMode: 'bug-hunt' }`
 *   to `buildMcpServersForTurn()`, and forwards `{ ...(opts || {}), stageSandbox: true, qaMode: 'bug-hunt' }`
 *   to `onPermissionRequest()` so `opts.qaMcpEnabled` from `acp-client.js` remains authoritative.
 * - Runs fresh (`resumeSessionId: ''`) and returns empty `externalSessionId`/`conversationId`
 *   so `AGENT-<SLUG>`'s conversational `chat_id` is never overwritten.
 */
export async function runBugHuntSession({
  session,
  item,
  project,
  cwd,
  logsDir,
  env = {},
  liveCfg = null,
  serverFeatures = null,
  config = {},
  harnessSettings = null,
  modelSettings = null,
  registry = null,
  harnessDetectionCache = null,
  harnessOverrides = {},
  configuredDefaultHarness = DEFAULT_HARNESS_ID,
  effectiveModel = '',
  agentCommand = 'agy',
  allowUninstalled = false,
  timeoutSeconds = 0,
  idleTimeoutSeconds = 0,
  onSpawn,
  onEvents,
  onPermissionRequest,
  onDiscoveredConfig,
  buildMcpServersForTurn = null,
  isCancelled = () => false,
  acpSpawnFn,
  streamSpawnFn,
  bootQaSandboxFn = bootQaSandbox,
  loadQaManifestFn = loadQaManifest,
  discoverQaBrowserFn = discoverQaBrowser,
  logger = console,
} = {}) {
  const startedAt = Date.now();
  const sessionHarness = normalizeHarnessId(
    session?.harness || configuredDefaultHarness,
    DEFAULT_HARNESS_ID
  );
  const effectiveQaEnv = resolveEffectiveQaEnv(env);
  const qaPluginsEnabled =
    serverFeatures?.qaPlugins !== false &&
    isFeatureEnabled(liveCfg || config || {}, 'qaPlugins', effectiveQaEnv);

  const failFast = (errorMsg, extraMeta = {}) => ({
    ...normalizeTurnResult(
      {
        ok: false,
        code: 1,
        error: errorMsg,
        stderr: '',
        response: '',
        externalSessionId: '',
        conversationId: '',
        durationMs: Date.now() - startedAt,
        logFile: logsDir ? path.join(logsDir, `${session?.id || 'bug-hunt'}.log`) : '',
      },
      sessionHarness
    ),
    externalSessionId: '',
    conversationId: '',
    orchestrationMeta: {
      engine: 'runner',
      mode: 'bug_hunt',
      ...extraMeta,
    },
  });

  if (!qaPluginsEnabled) {
    return failFast(
      'Bug-Hunt QA sweep is disabled because qaPlugins is disabled by server security profile or runner configuration.',
      { disabled: true }
    );
  }

  const acpResolution = resolveAcpQaTarget({
    requestedHarness: session?.harness || '',
    requestedModel: session?.model || '',
    registry,
    harnessDetectionCache,
    harnessOverrides,
    configuredDefaultHarness,
    effectiveModel,
    agentCommand,
    allowUninstalled,
    config: liveCfg || config,
    harnessSettings,
    modelSettings,
  });

  if (!acpResolution.available || !acpResolution.target) {
    return failFast(acpResolution.skippedReason, {
      skippedReason: acpResolution.skippedReason,
    });
  }

  const target = acpResolution.target;
  if (target.fallbackReason) {
    logger.log(`[runner][bug-hunt] ${target.fallbackReason}`);
  }

  const loaded = loadQaManifestFn(cwd);
  if (!loaded || !loaded.ok || !loaded.manifest) {
    const reason = Array.isArray(loaded?.errors) && loaded.errors.length > 0
      ? loaded.errors.join('; ')
      : 'No valid .handoff/qa.json manifest found.';
    return failFast(
      `Bug-Hunt QA sweep requires a valid .handoff/qa.json manifest in ${cwd}: ${reason}`,
      { manifestError: reason }
    );
  }

  const manifest = loaded.manifest;
  const browser = discoverQaBrowserFn({ env: effectiveQaEnv });

  let sandbox = null;
  try {
    sandbox = await bootQaSandboxFn({
      repoRoot: cwd,
      manifest,
    });
  } catch (err) {
    return failFast(
      `Bug-Hunt QA sandbox failed to boot: ${err?.message || String(err)}`,
      { qaHarness: target.harness, qaTransport: 'acp' }
    );
  }

  const observedQaTools = new Set();
  const logFile = logsDir
    ? path.join(logsDir, `${session?.id || 'bug-hunt'}-bug-hunt.log`)
    : '';

  try {
    const prompt = buildBugHuntPrompt({
      project,
      session,
      manifest,
      sandbox,
      browser,
      userMessage: session?.user_message || '',
    });

    const mcpServers =
      typeof buildMcpServersForTurn === 'function'
        ? buildMcpServersForTurn({
            transport: 'acp',
            adapter: target.adapter,
            stageKey: '',
            stageMode: 'plan',
            stageSandbox: true,
            stageReadOnly: true,
            stageMeta: {
              qaSandbox: sandbox,
              qaMode: 'bug-hunt',
            },
          })
        : [];

    const bugHuntPermissionHandler =
      typeof onPermissionRequest === 'function'
        ? (reqInfo, opts) =>
            onPermissionRequest(reqInfo, {
              ...(opts || {}),
              stageSandbox: true,
              qaMode: 'bug-hunt',
            })
        : undefined;

    const bugHuntEventsHandler = (evList) => {
      const list = Array.isArray(evList) ? evList : [];
      recordObservedQaTools(list, observedQaTools);
      if (typeof onEvents === 'function') {
        // Ephemeral bug-hunt sessions must never mutate AGENT-<SLUG>'s sticky chat_id/model/effort
        const filtered = list.filter(
          (ev) =>
            ev &&
            ev.type !== 'conversation_id' &&
            ev.type !== 'model_resolved' &&
            ev.type !== 'effort_resolved'
        );
        if (filtered.length > 0) {
          onEvents(filtered);
        }
      }
    };

    logger.log(
      `[runner][bug-hunt] Running adversarial sweep for ${item?.id || project?.slug || 'project'} -> ${target.harness}/acp${target.model ? ` · ${target.model}` : ''} (${sandbox.url || sandbox.adapter})`
    );

    let rawRes;
    try {
      rawRes = await target.adapter.runTurn({
        command: target.command,
        transport: 'acp',
        cwd,
        logFile,
        env: {
          ...env,
          HANDOFF_QA_MODE: 'bug-hunt',
        },
        prompt,
        mode: 'plan',
        model: target.model,
        reasoningEffort: '',
        effort: '',
        resumeSessionId: '',
        resumeChatId: '',
        mcpServers: Array.isArray(mcpServers) ? mcpServers : [],
        sandbox: true,
        timeoutSeconds,
        idleTimeoutSeconds,
        onSpawn,
        onEvents: bugHuntEventsHandler,
        onPermissionRequest: bugHuntPermissionHandler,
        onDiscoveredConfig,
        acpSpawnFn,
        streamSpawnFn,
      });
    } catch (err) {
      rawRes = {
        ok: false,
        code: 1,
        error: err?.message || 'Bug-Hunt ACP turn threw an error',
        response: '',
        stderr: '',
        durationMs: Date.now() - startedAt,
      };
    }

    const turnRes = normalizeTurnResult(rawRes, target.harness);
    const cancelledNow = Boolean(isCancelled());
    const parsed = parseQaVerdict(turnRes.response || '', {
      intendedBehaviors: manifest.surfaces?.intendedBehaviors || [],
      observedQaTools,
    });

    const coverageMatrix = buildQaCoverageMatrix({
      manifest,
      browser,
      activePlugins: manifest.plugins,
      executedTools: [...observedQaTools],
      executedJourneys: parsed.executedJourneys,
    });
    const coverageSummary = buildQaCoverageSummary(coverageMatrix);
    const coverageMarkdown = formatQaCoverageMarkdown(coverageMatrix);

    let finalResponse = '';
    if (!cancelledNow && turnRes.ok) {
      const lines = [
        `### Bug-Hunt QA Sweep Summary (${project?.name || project?.slug || item?.project || 'project'})`,
        '',
        `- **Verdict:** \`${parsed.verdict}\``,
        `- **QA Harness:** \`${target.harness}\` / \`acp\`${target.model ? ` (\`${target.model}\`)` : ''}`,
        `- **Observed QA Tools:** ${observedQaTools.size > 0 ? [...observedQaTools].map((t) => `\`${t}\``).join(', ') : '_None observed_'}`,
        `- **Verified Findings:** ${parsed.counts.blockers} blocker(s), ${parsed.counts.inconveniences} non-blocking \`ux-friction\` note(s), ${parsed.counts.silenced} silenced/dropped`,
        `- **Coverage:** ${coverageSummary.summary}`,
      ];
      if (parsed.blockers.length > 0) {
        lines.push('', '#### Verified Blockers');
        for (const b of parsed.blockers) {
          const f = b.finding || {};
          lines.push(`- **${f.title || 'Blocker'}** (\`${f.tool || 'qa'}\`): ${f.evidence || ''}`);
        }
      }
      if (parsed.inconveniences.length > 0) {
        lines.push('', '#### Non-Blocking UX Friction Notes (`ux-friction`)');
        for (const n of parsed.inconveniences) {
          const f = n.finding || {};
          lines.push(`- **${f.title || 'UX friction'}** (\`${f.tool || 'qa'}\`): ${f.evidence || ''}`);
        }
      }
      if (turnRes.response && turnRes.response.trim()) {
        lines.push('', '#### Sweep Report', turnRes.response.trim());
      }
      lines.push('', coverageMarkdown);
      finalResponse = lines.join('\n');
    } else if (!cancelledNow) {
      finalResponse = turnRes.response || '';
    }

    return {
      ...turnRes,
      ok: Boolean(!cancelledNow && turnRes.ok),
      code: cancelledNow ? turnRes.code : turnRes.ok ? 0 : turnRes.code || 1,
      model: turnRes.model || target.model || '',
      reasoningEffort: '',
      externalSessionId: '',
      conversationId: '',
      response: finalResponse,
      durationMs: Date.now() - startedAt,
      logFile,
      orchestrationMeta: {
        engine: 'runner',
        mode: 'bug_hunt',
        qaVerdict: parsed.verdict,
        qaCounts: parsed.counts,
        qaObservedTools: [...observedQaTools],
        qaBlockers: parsed.blockers.map((b) => ({
          title: b.finding?.title || '',
          tool: b.finding?.tool || '',
          route: b.finding?.route || '',
          evidence: b.finding?.evidence || '',
        })),
        qaInconveniences: parsed.inconveniences.map((n) => ({
          title: n.finding?.title || '',
          tool: n.finding?.tool || '',
          route: n.finding?.route || '',
          evidence: n.finding?.evidence || '',
          proposalCategory: 'ux-friction',
        })),
        qaCoverage: {
          summary: coverageSummary,
          matrix: coverageMatrix,
        },
        qaHarness: target.harness,
        qaTransport: 'acp',
        qaLenses: QA_LENSES.map((l) => l.id),
        ...(target.fallbackReason ? { fallbackReason: target.fallbackReason } : {}),
      },
    };
  } finally {
    if (sandbox && typeof sandbox.teardown === 'function') {
      await sandbox.teardown().catch((err) => {
        logger.error(
          `[runner][bug-hunt] QA sandbox teardown error (non-fatal): ${err?.message || String(err)}`
        );
      });
    }
  }
}

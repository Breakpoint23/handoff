import path from 'node:path';
import {
  DEFAULT_HARNESS_ID,
  normalizeHarnessId,
  normalizeTurnResult,
} from './harnesses/base.js';
import {
  DEFAULT_DELIVERY_POLICY,
  normalizeDeliveryPolicy,
  normalizeBatchItems,
} from './markdown.js';
import {
  hasExistingPlan,
  normalizeOrchestrationConfig,
  parseReviewVerdict,
  buildOrchestratePlanStagePrompt,
  buildImplementStagePrompt,
  buildReviewStagePrompt,
  buildReviewFixStagePrompt,
  buildDeliveryStagePrompt,
  buildPlanReviewStagePrompt,
  buildPlanRevisionStagePrompt,
} from './orchestrator.js';
import {
  extractPrUrlFromText,
  inspectGitAndPrState,
  checkPrMergeReadiness,
  verifyCompletedMerge,
  parseRepoOwnerSlug,
  buildGitChangeMap,
  normalizeChangeMap,
} from './git-delivery.js';
import { isProtectedBranchName } from './permissions/delivery-validators.js';
import { formatCompactNumber, formatDuration } from './stream-parser.js';
import { classifyQuotaError } from './quota.js';
import {
  resolveEffectiveModel,
  resolveEffectiveEffort,
  resolveOrchestratorSubagentModels,
} from './model-policy.js';
import {
  DEFAULT_ACP_IDLE_TIMEOUT_SECONDS,
  DEFAULT_ACP_MAX_STALL_RETRIES,
  parseNonNegativeNumber,
  mergeUsage,
  mergeStallAttemptResults,
  canAutoResumeStall,
  buildStallRecoveryPrompt,
  buildStallStatusEvent,
  formatStallFailureMessage,
} from './stall-recovery.js';

export {
  extractPrUrlFromText,
  inspectGitAndPrState,
  checkPrMergeReadiness,
  verifyCompletedMerge,
  parseRepoOwnerSlug,
  buildGitChangeMap,
  normalizeChangeMap,
};

function mergeOrchestrationLayers(...layers) {
  let merged = normalizeOrchestrationConfig({});
  for (const raw of layers) {
    if (!raw || typeof raw !== 'object') continue;
    const norm = normalizeOrchestrationConfig(raw);
    const hasEngine = raw.engine !== undefined && raw.engine !== '';
    const hasCycles = raw.maxReviewCycles !== undefined || raw.max_review_cycles !== undefined;
    const rawStages = raw.stages && typeof raw.stages === 'object' ? raw.stages : {};

    merged = {
      engine: hasEngine ? norm.engine : merged.engine,
      maxReviewCycles: hasCycles ? norm.maxReviewCycles : merged.maxReviewCycles,
      stages: {
        explore: mergeStageLayer(merged.stages.explore, rawStages.explore || raw.explore),
        implement: mergeStageLayer(merged.stages.implement, rawStages.implement || raw.implement),
        review: mergeStageLayer(merged.stages.review, rawStages.review || raw.review),
      },
    };
  }
  return merged;
}

function mergeStageLayer(base, raw) {
  if (!raw || typeof raw !== 'object') return { ...base };
  return {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : base.enabled,
    harness:
      raw.harness !== undefined && String(raw.harness).trim()
        ? normalizeHarnessId(raw.harness)
        : base.harness,
    model:
      raw.model !== undefined && String(raw.model).trim()
        ? String(raw.model).trim()
        : base.model,
    ...(raw.force !== undefined
      ? { force: Boolean(raw.force) }
      : base.force !== undefined
        ? { force: base.force }
        : {}),
  };
}

/**
 * Resolve concrete harnesses, models, transports, and commands for each orchestration stage
 * (Plan -> Implement -> Independent Review), gracefully falling back if a requested stage
 * harness is unavailable on this runner.
 */
export function resolveOrchestrationPipeline({
  session,
  item,
  project = null,
  recentMessages = [],
  config = {},
  harnessSettings = null,
  modelSettings = null,
  registry,
  harnessDetectionCache = null,
  harnessOverrides = {},
  configuredDefaultHarness = DEFAULT_HARNESS_ID,
  effectiveTransport = 'acp',
  effectiveModel = '',
  agentCommand = 'agy',
  allowUninstalled = false,
} = {}) {
  const sessionOrch = session?.metadata?.orchestration || session?.metadata?.pipeline || null;
  const workspaceOrch = harnessSettings?.orchestration || null;
  const runnerOrch = config?.runner?.orchestration || null;

  const merged = mergeOrchestrationLayers(runnerOrch, workspaceOrch, sessionOrch);
  const workspaceDefaultHarness = normalizeHarnessId(
    harnessSettings?.defaultHarness || configuredDefaultHarness,
    DEFAULT_HARNESS_ID
  );
  const sessionHarness = normalizeHarnessId(
    session?.harness || configuredDefaultHarness,
    DEFAULT_HARNESS_ID
  );
  const installedIds = Array.isArray(harnessDetectionCache?.installedIds)
    ? harnessDetectionCache.installedIds
    : [];
  const detectedHarnesses = Array.isArray(harnessDetectionCache?.harnesses)
    ? harnessDetectionCache.harnesses
    : [];

  const isHarnessUsable = (id) => {
    if (!id || !registry?.has?.(id)) return false;
    if (allowUninstalled || installedIds.length === 0) return true;
    return installedIds.includes(id);
  };

  const resolveStageTarget = (
    stageName,
    stageSpec,
    { fallbackHarness, preferFastModel = false, explicitSessionModel = '' }
  ) => {
    const requestedHarness = normalizeHarnessId(stageSpec?.harness || '') || fallbackHarness;
    let resolvedHarness = requestedHarness;
    let fallbackReason = '';

    if (!isHarnessUsable(resolvedHarness)) {
      if (isHarnessUsable(fallbackHarness)) {
        fallbackReason = `Requested ${stageName} harness "${requestedHarness}" is unavailable on this runner; fell back to "${fallbackHarness}".`;
        resolvedHarness = fallbackHarness;
      } else if (isHarnessUsable(sessionHarness)) {
        fallbackReason = `Requested ${stageName} harness "${requestedHarness}" is unavailable on this runner; fell back to "${sessionHarness}".`;
        resolvedHarness = sessionHarness;
      }
    }

    const adapter = registry?.get?.(resolvedHarness) || null;
    const detectedInfo = detectedHarnesses.find((h) => h.id === resolvedHarness) || null;
    const override = harnessOverrides?.[resolvedHarness] || {};

    let resolvedModel = '';
    if (!fallbackReason && stageSpec?.model) {
      resolvedModel = stageSpec.model;
    } else if (stageName === 'implement') {
      const stageRunnerDefault =
        override.model || (resolvedHarness === configuredDefaultHarness ? effectiveModel : '');
      const resolvedImpl = resolveEffectiveModel({
        explicitModel: resolvedHarness === sessionHarness ? explicitSessionModel : '',
        harness: resolvedHarness,
        defaultHarness: workspaceDefaultHarness,
        action: 'orchestrate',
        isAgent: false,
        project,
        projectSlug: item?.project || session?.project || '',
        modelSettings,
        harnessSettings,
        runnerDefaultModel: stageRunnerDefault,
      });
      resolvedModel = resolvedImpl.model;
    } else if (preferFastModel) {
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
        stageName === 'explore' ? subagentModels.researchModel : subagentModels.reviewModel;
    }

    const resolvedStageEffort =
      stageName === 'implement'
        ? resolveEffectiveEffort({
            explicitEffort:
              resolvedHarness === sessionHarness ? String(session?.reasoning_effort || '').trim() : '',
            stickyEffort: item?.chat_effort || '',
            stickyHarness: item?.chat_pref_harness || '',
            harness: resolvedHarness,
            defaultHarness: workspaceDefaultHarness,
            action: 'orchestrate',
            isAgent: false,
            project,
            projectSlug: item?.project || session?.project || '',
            modelSettings,
            harnessSettings,
          }).effort
        : '';

    const transport =
      override.transport ||
      (resolvedHarness === DEFAULT_HARNESS_ID ? effectiveTransport : '') ||
      detectedInfo?.defaultTransport ||
      adapter?.defaultTransport ||
      'stream-json';
    const command =
      override.command ||
      (resolvedHarness === DEFAULT_HARNESS_ID ? agentCommand : '') ||
      adapter?.defaultCommand ||
      resolvedHarness;

    return {
      stage: stageName,
      enabled: stageSpec?.enabled !== false,
      harness: resolvedHarness,
      requestedHarness,
      model: resolvedModel,
      reasoningEffort: resolvedStageEffort,
      transport,
      command,
      adapter,
      fallbackReason,
    };
  };

  const implement = resolveStageTarget('implement', merged.stages.implement, {
    fallbackHarness: sessionHarness,
    preferFastModel: false,
    explicitSessionModel: String(session?.model || '').trim(),
  });

  const planExists = hasExistingPlan(item?.body, recentMessages);
  const exploreRaw = resolveStageTarget('explore', merged.stages.explore, {
    fallbackHarness: implement.harness,
    preferFastModel: true,
  });
  const exploreSkippedForPlan = Boolean(planExists && !merged.stages.explore?.force);
  const explore = {
    ...exploreRaw,
    enabled: Boolean(exploreRaw.enabled && !exploreSkippedForPlan),
    skippedReason: exploreSkippedForPlan ? 'Existing approved plan found in item history/chat' : '',
  };

  // Stage 1 Plan defaults to the Implementer's primary harness/model (matching standalone action=plan),
  // while honoring stages.explore.enabled === false as an opt-out.
  const plan = {
    ...implement,
    stage: 'plan',
    enabled: Boolean(exploreRaw.enabled && !exploreSkippedForPlan),
    skippedReason: explore.skippedReason,
  };

  const useSessionHarnessFallback = session?.action === 'plan' || session?.action === 'work';
  const review = resolveStageTarget('review', merged.stages.review, {
    fallbackHarness: useSessionHarnessFallback ? sessionHarness : implement.harness,
    preferFastModel: true,
  });

  return {
    engine: merged.engine,
    maxReviewCycles: merged.maxReviewCycles,
    stages: {
      plan,
      explore,
      implement,
      review,
    },
  };
}

function createStageExecutor({
  session,
  item = null,
  cwd,
  logsDir,
  env = {},
  timeoutSeconds = 0,
  idleTimeoutSeconds = DEFAULT_ACP_IDLE_TIMEOUT_SECONDS,
  maxStallRetries = DEFAULT_ACP_MAX_STALL_RETRIES,
  sessionHarness,
  primaryStageKeys,
  logPrefix = '[runner][orchestrate]',
  onSpawn,
  onEvents,
  onPermissionRequest,
  onDiscoveredConfig,
  buildStageMcpServers = null,
  isCancelled = () => false,
  acpSpawnFn,
  streamSpawnFn,
  logger = console,
}) {
  const effectiveMaxStallRetries = parseNonNegativeNumber(
    maxStallRetries,
    DEFAULT_ACP_MAX_STALL_RETRIES,
    { integer: true }
  );
  const state = {
    stageRecords: [],
    totalUsage: null,
    totalTurns: 0,
    allDeniedActions: [],
    quotaAlert: null,
    quotaHarness: '',
  };

  const emitEvents = (events) => {
    if (typeof onEvents === 'function' && Array.isArray(events) && events.length > 0) {
      onEvents(events);
    }
  };

  const runStage = async ({
    stageKey,
    role,
    target,
    prompt,
    stageMode,
    stageSandbox,
    stageResumeId = '',
    stageAddDir = '',
    stageAddDirs = [],
    stageMeta = null,
    suppressQuotaPropagation = false,
    ignoreDeniedActions = false,
    requireNonEmptyResponse = false,
  }) => {
    if (!target?.adapter) {
      const errorMsg = `Harness adapter "${target?.harness || 'unknown'}" not available on this runner.`;
      state.stageRecords.push({
        stage: stageKey,
        role,
        harness: target?.harness || 'unknown',
        model: target?.model || '',
        reasoningEffort: target?.reasoningEffort || '',
        transport: target?.transport || '',
        status: 'failed',
        durationMs: 0,
        tokens: 0,
        externalSessionId: '',
        fallbackReason: target?.fallbackReason || '',
      });
      return {
        ok: false,
        code: 1,
        error: errorMsg,
        stderr: '',
        response: '',
        usage: null,
        numTurns: 0,
        durationMs: 0,
        deniedActions: [],
        deniedPermissions: [],
        externalSessionId: '',
        stageStatus: 'failed',
        stageQuota: null,
      };
    }

    if (target.fallbackReason) {
      logger.log(`${logPrefix} ${target.fallbackReason}`);
    }

    logger.log(
      `${logPrefix} Stage ${stageKey} (${role}) -> ${target.harness}/${target.transport}${target.model ? ` · ${target.model}` : ''}${stageSandbox ? ' [read-only]' : ''}`
    );

    emitEvents([
      {
        type: 'subagent',
        subagentKey: stageKey,
        role,
        harness: target.harness,
        model: target.model || '',
        status: 'running',
        prompt: `${role} running on ${target.harness}${target.model ? ` (${target.model})` : ''}${target.fallbackReason ? ` — ${target.fallbackReason}` : ''}`,
        postMessage: true,
      },
    ]);

    const stageLogFile = path.join(logsDir, `${session.id}-${stageKey}.log`);
    let stageDeniedPermissions = [];
    const stagePermissionHandler =
      typeof onPermissionRequest === 'function'
        ? async (reqInfo, opts) => {
            const decision = await onPermissionRequest(reqInfo, {
              ...(opts || {}),
              ...(stageMeta && typeof stageMeta === 'object' ? stageMeta : {}),
              stageSandbox,
              stageKey,
            });
            const outcome = String(decision?.outcome || '').toLowerCase();
            const optionKind = String(decision?.optionKind || '').toLowerCase();
            const optionId = String(decision?.optionId || '').toLowerCase();
            const isDenied =
              !decision ||
              outcome === 'cancelled' ||
              optionKind.startsWith('reject') ||
              optionKind.startsWith('deny') ||
              optionId.startsWith('reject') ||
              optionId.startsWith('deny');
            if (isDenied) {
              const cmd = String(
                reqInfo?.command ||
                  reqInfo?.rawInput?.CommandLine ||
                  reqInfo?.rawInput?.command ||
                  ''
              ).trim();
              const label =
                cmd ||
                String(reqInfo?.title || reqInfo?.toolName || '').trim() ||
                'blocked tool call';
              stageDeniedPermissions.push({
                toolName: String(reqInfo?.toolName || '').trim(),
                title: String(reqInfo?.title || '').trim(),
                command: cmd,
                label,
                reason: String(decision?.reason || '').trim(),
              });
            }
            return decision;
          }
        : undefined;

    const stageMcpServers =
      typeof buildStageMcpServers === 'function'
        ? buildStageMcpServers({ target, stageKey, role, stageMode, stageSandbox })
        : [];

    let attemptPrompt = prompt;
    let attemptResumeId = stageResumeId;
    let retriesUsed = 0;
    let res = null;

    while (true) {
      stageDeniedPermissions = [];
      let rawRes;
      try {
        rawRes = await target.adapter.runTurn({
          command: target.command,
          transport: target.transport,
          cwd,
          logFile: stageLogFile,
          env: {
            ...env,
            HANDOFF_ORCHESTRATE_STAGE: stageKey,
          },
          prompt: attemptPrompt,
          mode: stageMode,
          model: target.model,
          reasoningEffort: target.reasoningEffort || '',
          effort: target.reasoningEffort || '',
          resumeSessionId: attemptResumeId,
          resumeChatId: attemptResumeId,
          addDir: stageAddDir,
          addDirs: stageAddDirs,
          mcpServers: Array.isArray(stageMcpServers) ? stageMcpServers : [],
          sandbox: stageSandbox,
          timeoutSeconds,
          idleTimeoutSeconds,
          onSpawn,
          onEvents: (evList) => {
            // Tag streamed deltas with subagentKey so the UI distinguishes stage output cleanly
            const tagged = (Array.isArray(evList) ? evList : [])
              .map((ev) => {
                if (ev.type === 'delta' || ev.type === 'thought_delta') {
                  return { ...ev, subagentKey: stageKey, senderName: `${role} (${target.harness})` };
                }
                if (
                  ev.type === 'conversation_id' ||
                  ev.type === 'model_resolved' ||
                  ev.type === 'effort_resolved'
                ) {
                  if (primaryStageKeys.has(stageKey) && target.harness === sessionHarness) {
                    return ev;
                  }
                  return null;
                }
                return ev;
              })
              .filter(Boolean);
            if (tagged.length > 0) emitEvents(tagged);
          },
          onPermissionRequest: stagePermissionHandler,
          onDiscoveredConfig,
          acpSpawnFn,
          streamSpawnFn,
        });
      } catch (err) {
        rawRes = {
          ok: false,
          code: 1,
          error: err?.message || `Stage ${stageKey} threw an error`,
          response: '',
          stderr: '',
          durationMs: 0,
        };
      }

      const attemptRes = normalizeTurnResult(rawRes, target.harness);
      res = res ? mergeStallAttemptResults(res, attemptRes) : attemptRes;

      const cancelledNowCheck = Boolean(isCancelled());
      const stallCheck = canAutoResumeStall({
        result: attemptRes,
        cancelled: cancelledNowCheck,
        action: session?.action || '',
        isEphemeralAsk: false,
        retriesUsed,
        maxStallRetries: effectiveMaxStallRetries,
      });

      if (!stallCheck.allowed) {
        if (attemptRes.stalled && !cancelledNowCheck) {
          res = {
            ...res,
            ok: false,
            code: res.code || 1,
            stalled: true,
            error: formatStallFailureMessage({
              idleDurationMs: attemptRes.idleDurationMs,
              lastToolCallTitle: attemptRes.lastToolCallTitle,
              retriesUsed,
              maxRetries: effectiveMaxStallRetries,
              skipReason: stallCheck.reason,
              stageRole: role,
            }),
          };
        }
        break;
      }

      retriesUsed += 1;
      const resumeExternalId = String(
        res.externalSessionId || attemptRes.externalSessionId || attemptResumeId || ''
      ).trim();
      const statusEv = buildStallStatusEvent({
        attempt: retriesUsed,
        maxRetries: effectiveMaxStallRetries,
        idleDurationMs: attemptRes.idleDurationMs,
        lastToolCallTitle: attemptRes.lastToolCallTitle,
        externalSessionId: resumeExternalId,
        stageKey,
        stageRole: role,
        harness: target.harness,
      });
      logger.log(`${logPrefix} ${statusEv.content}`);
      emitEvents([statusEv]);

      attemptResumeId = resumeExternalId;
      attemptPrompt = buildStallRecoveryPrompt({
        itemId: item?.id || session?.item_id || '',
        stageRole: role,
        idleDurationMs: attemptRes.idleDurationMs,
        lastToolCallTitle: attemptRes.lastToolCallTitle,
        readOnly: Boolean(stageSandbox || String(stageMode || '').toLowerCase() === 'plan'),
        hasResumeSession: Boolean(resumeExternalId),
        originalPrompt: prompt,
      });
    }

    state.totalUsage = mergeUsage(state.totalUsage, res.usage);
    state.totalTurns += Number(res.numTurns || 0);
    if (!ignoreDeniedActions && Array.isArray(res.deniedActions) && res.deniedActions.length > 0) {
      state.allDeniedActions = state.allDeniedActions.concat(res.deniedActions);
    }

    const cancelledNow = Boolean(isCancelled());
    const hasRealResp = Boolean(res.response && res.response.trim());
    const stageQuota =
      !cancelledNow && (!res.ok || res.stopReason === 'error' || Boolean(res.error) || !hasRealResp)
        ? classifyQuotaError({
            error: res.error,
            stderr: res.stderr,
            response: !res.ok || !hasRealResp ? res.response : '',
            code: res.code,
            stopReason: res.stopReason,
            harness: target.harness,
            model: target.model,
          })
        : null;

    if (stageQuota && !suppressQuotaPropagation) {
      state.quotaAlert = stageQuota;
      state.quotaHarness = target.harness;
    }

    const emptyRequiredResponse = Boolean(
      requireNonEmptyResponse && !cancelledNow && !stageQuota && res.ok && !hasRealResp
    );
    const effectiveError =
      res.error ||
      (emptyRequiredResponse
        ? `Stage ${stageKey} (${target.harness}) returned empty output (stopReason=${res.stopReason || 'end_turn'}). Possible cause: blocked/denied tool call or interrupted ACP turn.`
        : '');

    const stageStatus = cancelledNow
      ? 'cancelled'
      : stageQuota || !res.ok || emptyRequiredResponse
        ? 'failed'
        : 'completed';

    const resolvedStageModel = res.model || target.model || '';
    const resolvedStageEffort = res.reasoningEffort || target.reasoningEffort || '';
    state.stageRecords.push({
      stage: stageKey,
      role,
      harness: target.harness,
      model: resolvedStageModel,
      reasoningEffort: resolvedStageEffort,
      transport: target.transport,
      status: stageStatus,
      durationMs: res.durationMs || 0,
      tokens: res.usage?.total_tokens || 0,
      externalSessionId: res.externalSessionId || '',
      fallbackReason: target.fallbackReason || '',
      ...(retriesUsed > 0 ? { stallRetries: retriesUsed } : {}),
      ...(res.stalled ? { stalled: true } : {}),
    });

    emitEvents([
      {
        type: 'subagent',
        subagentKey: stageKey,
        role,
        harness: target.harness,
        model: resolvedStageModel,
        status: stageStatus,
        conversationId: res.externalSessionId || '',
        externalSessionId: res.externalSessionId || '',
        summary: (res.response || effectiveError || '').slice(0, 1200),
        usage: res.usage || null,
        durationMs: res.durationMs || 0,
        postMessage: Boolean(res.response || effectiveError),
      },
    ]);

    return {
      ...res,
      ok: Boolean(res.ok && !emptyRequiredResponse),
      code: emptyRequiredResponse ? res.code || 1 : res.code,
      error: effectiveError,
      deniedPermissions: stageDeniedPermissions,
      stageStatus,
      stageQuota,
    };
  };

  return { state, runStage };
}

function extractDeniedEntryLabel(entry) {
  if (!entry) return '';
  if (typeof entry === 'string') return entry.replace(/\s+/g, ' ').trim();
  if (typeof entry === 'object') {
    const raw =
      entry.command ||
      entry.label ||
      entry.tool_input?.command ||
      entry.tool_input?.CommandLine ||
      entry.rawInput?.CommandLine ||
      entry.rawInput?.command ||
      entry.title ||
      entry.tool_name ||
      entry.toolName ||
      '';
    return String(raw).replace(/\s+/g, ' ').trim();
  }
  return '';
}

function collectDeniedEntries(...results) {
  const combined = [];
  for (const r of results) {
    if (!r || typeof r !== 'object') continue;
    if (Array.isArray(r.deniedActions) && r.deniedActions.length > 0) {
      combined.push(...r.deniedActions);
    }
    if (Array.isArray(r.deniedPermissions) && r.deniedPermissions.length > 0) {
      combined.push(...r.deniedPermissions);
    }
  }
  return combined;
}

function formatDeniedActionsSummary(deniedList = [], { maxItems = 3, maxEntryLen = 90 } = {}) {
  if (!Array.isArray(deniedList) || deniedList.length === 0) return '';
  const seen = new Set();
  const labels = [];
  for (const entry of deniedList) {
    const label = extractDeniedEntryLabel(entry);
    if (!label) continue;
    const clipped = label.length > maxEntryLen ? `${label.slice(0, maxEntryLen - 1)}…` : label;
    if (seen.has(clipped)) continue;
    seen.add(clipped);
    labels.push(clipped);
    if (labels.length >= maxItems) break;
  }
  return labels.join(', ');
}

function formatSkippedDiagnosticReason({
  res,
  text = '',
  retried = false,
  deniedSummary = '',
  emptyLabel = 'empty reviewer output',
}) {
  let raw = '';
  if (res?.stageQuota?.message) {
    raw = res.stageQuota.message;
  } else if (!text) {
    if (retried) {
      const hasNonEmptyCrash = Boolean(res?.error && !/returned empty output/i.test(res.error));
      if (hasNonEmptyCrash) {
        raw = deniedSummary ? `${res.error}; denied: ${deniedSummary}` : res.error;
      } else {
        raw = deniedSummary
          ? `${emptyLabel} after 1 retry; denied: ${deniedSummary}`
          : `${emptyLabel} after 1 retry (stopReason=${res?.stopReason || 'end_turn'})`;
      }
    } else if (res?.error) {
      raw = res.error;
    } else {
      raw = deniedSummary ? `${emptyLabel}; denied: ${deniedSummary}` : emptyLabel;
    }
  } else {
    raw = res?.error || `exit code ${res?.code ?? 1}`;
  }
  return String(raw).replace(/\s+/g, ' ').trim().slice(0, 180);
}

function buildEmptyReviewRetryPrompt({
  item,
  role = 'Independent Reviewer',
  originalPrompt = '',
  resuming = false,
  deniedActions = [],
}) {
  const itemId = item?.id || 'this item';
  const deniedSummary = formatDeniedActionsSummary(deniedActions);
  const sections = [
    `Your previous read-only ${role} turn for ${itemId} ended with an empty response (for example, after a permission denial or aborted parallel tool call).`,
  ];
  if (deniedSummary) {
    sections.push(
      `Blocked command(s)/tool(s) from the previous turn: ${deniedSummary}. Do NOT re-run those blocked commands or complex compound shell chains.`
    );
  } else {
    sections.push('Do NOT run blocked, mutating, or complex compound shell commands.');
  }
  sections.push(
    'Using the files and context you already inspected (and only `read_file` or simple whitelisted read-only commands if strictly necessary), immediately output your review starting with `VERDICT: APPROVE` or `VERDICT: CHANGES_REQUESTED` followed by concise bulleted findings.'
  );
  if (!resuming && originalPrompt && String(originalPrompt).trim()) {
    sections.push('', '---', '', 'Original review task:', String(originalPrompt).trim());
  }
  return sections.join('\n');
}

function buildEmptyRevisionRetryPrompt({
  item,
  originalPrompt = '',
  resuming = false,
  deniedActions = [],
  planScope = 'ticket',
}) {
  const itemId = item?.id || 'this item';
  const isAgentPlan = planScope === 'agent';
  const deniedSummary = formatDeniedActionsSummary(deniedActions);
  const sections = [
    `Your previous read-only Plan Revision turn for ${itemId} ended with an empty response (for example, after a permission denial or aborted parallel tool call).`,
  ];
  if (deniedSummary) {
    sections.push(
      `Blocked command(s)/tool(s) from the previous turn: ${deniedSummary}. Do NOT re-run those blocked commands or complex compound shell chains.`
    );
  } else {
    sections.push(
      isAgentPlan
        ? 'Do NOT run blocked, mutating, or Handoff triage/dispatch CLI commands (propose-create, propose-update, propose-dispatch, dispatch).'
        : 'Do NOT run blocked, mutating, or complex compound shell commands.'
    );
  }
  sections.push(
    isAgentPlan
      ? `Immediately output the complete revised Markdown Research & Plan and Proposed Ticket Breakdown for ${itemId} addressing the reviewer's blocking findings, using your already-inspected context.`
      : `Immediately output the complete revised Markdown implementation plan for ${itemId} addressing the reviewer's blocking findings, using your already-inspected context.`
  );
  if (!resuming && originalPrompt && String(originalPrompt).trim()) {
    sections.push('', '---', '', 'Original revision task:', String(originalPrompt).trim());
  }
  return sections.join('\n');
}

async function runStageWithEmptyRetry({
  runStage,
  stageOptions,
  buildRetryPrompt,
  isCancelled = () => false,
  logger = console,
  logPrefix = '[runner][orchestrate]',
}) {
  const initialRes = await runStage(stageOptions);
  const initialText = (initialRes.response || '').trim();
  const initialDenied = collectDeniedEntries(initialRes);

  const shouldRetry =
    !isCancelled() && !initialRes.stageQuota && initialRes.ok && !initialText;

  if (!shouldRetry) {
    return {
      res: initialRes,
      text: initialText,
      retried: false,
      deniedSummary: formatDeniedActionsSummary(initialDenied),
    };
  }

  const retryResumeId = String(
    initialRes.externalSessionId || stageOptions.stageResumeId || ''
  ).trim();
  const initialDeniedSummary = formatDeniedActionsSummary(initialDenied);
  logger.log(
    `${logPrefix} Stage ${stageOptions.stageKey} (${stageOptions.target?.harness || 'unknown'}) returned empty output (stopReason=${initialRes.stopReason || 'end_turn'}${initialDeniedSummary ? `; denied: ${initialDeniedSummary}` : ''}); running 1 bounded recovery turn${retryResumeId ? ` (resuming ${retryResumeId})` : ''}.`
  );

  const retryPrompt = buildRetryPrompt({
    originalPrompt: stageOptions.prompt,
    resuming: Boolean(retryResumeId),
    deniedActions: initialDenied,
  });

  const retryRes = await runStage({
    ...stageOptions,
    stageKey: `${stageOptions.stageKey}-retry`,
    role: `${stageOptions.role} (Retry)`,
    prompt: retryPrompt,
    stageResumeId: retryResumeId,
    requireNonEmptyResponse: true,
  });

  const retryText = (retryRes.response || '').trim();
  const combinedDenied = collectDeniedEntries(initialRes, retryRes);
  const mergedExternalSessionId =
    retryRes.externalSessionId || initialRes.externalSessionId || '';

  return {
    res: {
      ...retryRes,
      externalSessionId: mergedExternalSessionId,
    },
    text: retryText,
    retried: true,
    deniedSummary: formatDeniedActionsSummary(combinedDenied),
  };
}

function buildEmptyPlanRetryPrompt({
  item,
  originalPrompt = '',
  resuming = false,
  planScope = 'ticket',
}) {
  const itemId = item?.id || 'this item';
  const isAgentPlan = planScope === 'agent';
  const sections = [
    `Your previous Stage 1 ${isAgentPlan ? 'Research & Plan' : 'planning'} turn for ${itemId} ended with an empty response (for example, after a blocked or denied tool call or an interrupted parallel tool execution).`,
    isAgentPlan
      ? 'Do NOT run blocked, mutating, or Handoff triage/dispatch CLI commands (propose-create, propose-update, propose-dispatch, dispatch).'
      : 'Do NOT run blocked, mutating, or non-read-only commands.',
    isAgentPlan
      ? `Immediately output the complete Markdown Research & Plan and Proposed Ticket Breakdown for ${itemId} using your already-inspected context (and strictly read-only file reads only if still needed).`
      : `Immediately output the complete, file-exact Markdown implementation plan for ${itemId} using your already-inspected context (and strictly read-only file reads only if still needed).`,
  ];
  if (!resuming && originalPrompt && String(originalPrompt).trim()) {
    sections.push('', '---', '', 'Original planning task:', String(originalPrompt).trim());
  }
  return sections.join('\n');
}

/**
 * Shared internal helper executing Stage 1 Plan -> Stage 1b/2 Independent Plan Reviewer
 * (fresh read-only) -> optional 1-cycle Plan Revision (resuming Stage 1 Planner session).
 * Reused by both standalone `runPlanWithReview` and unified `runCrossHarnessOrchestration`.
 */
async function executePlanAndReviewStages({
  runStage,
  plannerTarget,
  reviewTarget,
  planPrompt,
  planScope = '',
  item,
  project,
  session,
  stageMode = 'plan',
  stageSandbox = true,
  resumeChatId = '',
  addDir = '',
  addDirs = [],
  isCancelled = () => false,
  logger = console,
  logPrefix = '[runner][plan-review]',
}) {
  const effectivePlanScope =
    planScope === 'agent' || (planScope !== 'ticket' && item?.type === 'agent')
      ? 'agent'
      : 'ticket';
  const isAgentPlan = effectivePlanScope === 'agent';
  const effectiveStageMode = isAgentPlan ? 'plan' : stageMode;
  const effectiveStageSandbox = isAgentPlan ? true : stageSandbox;

  let stage1Plan = '';
  let finalPlanText = '';
  let plannerExternalSessionId = '';
  let lastExitCode = 0;
  let lastError = '';
  let lastStderr = '';
  let planReviewOutput = '';
  let planReviewVerdict = 'SKIPPED';
  let reviewAttempted = false;
  let revised = false;
  let reviewSkippedReason = '';
  let revisionSkippedReason = '';

  const effectivePlanPrompt = planPrompt || session?.user_message || item?.body || '';
  const planRes = await runStage({
    stageKey: 'stage-plan',
    role: isAgentPlan ? 'Deep Researcher & Planner' : 'Planner',
    target: plannerTarget,
    prompt: effectivePlanPrompt,
    stageMode: effectiveStageMode,
    stageSandbox: effectiveStageSandbox,
    stageResumeId: resumeChatId,
    stageAddDir: addDir,
    stageAddDirs: addDirs,
  });

  let effectivePlanRes = planRes;
  let retriedEmptyPlan = false;
  stage1Plan = (planRes.response || '').trim();
  finalPlanText = stage1Plan;
  plannerExternalSessionId = planRes.externalSessionId || '';
  lastExitCode = planRes.code;
  lastError = planRes.error || '';
  lastStderr = planRes.stderr || '';

  const initialHasDenied = Boolean(planRes.deniedActions && planRes.deniedActions.length > 0);
  const canRetryEmptyPlan =
    !isCancelled() && !planRes.stageQuota && planRes.ok && !stage1Plan && !initialHasDenied;

  if (canRetryEmptyPlan) {
    retriedEmptyPlan = true;
    const retryResumeId = plannerExternalSessionId || resumeChatId || '';
    logger.log(
      `${logPrefix} Stage 1 Planner (${plannerTarget?.harness || 'unknown'}) returned empty output (stopReason=${planRes.stopReason || 'end_turn'}); running 1 bounded recovery turn${retryResumeId ? ` (resuming ${retryResumeId})` : ''}.`
    );
    const retryRes = await runStage({
      stageKey: 'stage-plan-retry',
      role: isAgentPlan ? 'Deep Researcher & Planner (Retry)' : 'Planner (Retry)',
      target: plannerTarget,
      prompt: buildEmptyPlanRetryPrompt({
        item,
        originalPrompt: effectivePlanPrompt,
        resuming: Boolean(retryResumeId),
        planScope: effectivePlanScope,
      }),
      stageMode: effectiveStageMode,
      stageSandbox: effectiveStageSandbox,
      stageResumeId: retryResumeId,
      stageAddDir: addDir,
      stageAddDirs: addDirs,
      requireNonEmptyResponse: true,
    });

    effectivePlanRes = retryRes;
    stage1Plan = (retryRes.response || '').trim();
    finalPlanText = stage1Plan;
    if (retryRes.externalSessionId) {
      plannerExternalSessionId = retryRes.externalSessionId;
    }
    lastExitCode = retryRes.code;
    lastError = retryRes.error || '';
    lastStderr = retryRes.stderr || '';
  }

  const hasDenied = Boolean(
    initialHasDenied ||
      (effectivePlanRes.deniedActions && effectivePlanRes.deniedActions.length > 0)
  );

  if (
    isCancelled() ||
    effectivePlanRes.stageQuota ||
    !effectivePlanRes.ok ||
    !stage1Plan ||
    hasDenied
  ) {
    if (!isCancelled() && !effectivePlanRes.stageQuota && !hasDenied) {
      if (!lastError) {
        const harnessLabel = plannerTarget?.harness || 'unknown';
        const stopLabel = effectivePlanRes.stopReason || 'end_turn';
        lastError = retriedEmptyPlan
          ? `Stage 1 Planner (${harnessLabel}) returned empty output after 1 recovery retry turn (stopReason=${stopLabel}). Possible cause: blocked/denied tool call or interrupted ACP turn.`
          : `Stage 1 Planner (${harnessLabel}) failed to produce a plan (stopReason=${stopLabel}, exit code ${lastExitCode || 1}).`;
      }
      lastExitCode = lastExitCode || 1;
    }
    return {
      ok: false,
      planRes: effectivePlanRes,
      stage1Plan,
      finalPlanText,
      plannerExternalSessionId,
      lastExitCode,
      lastError,
      lastStderr,
      planReviewOutput,
      planReviewVerdict,
      reviewAttempted,
      revised,
      reviewSkippedReason,
      revisionSkippedReason,
    };
  }

  // Stage 1b / 2: Independent Plan Reviewer (fresh read-only session)
  if (reviewTarget && reviewTarget.enabled !== false && !isCancelled()) {
    reviewAttempted = true;
    const reviewPrompt = buildPlanReviewStagePrompt({
      item,
      project,
      session,
      proposedPlan: stage1Plan,
      planScope: effectivePlanScope,
    });
    const {
      res: reviewRes,
      text: reviewerText,
      retried: reviewRetried,
      deniedSummary: reviewDeniedSummary,
    } = await runStageWithEmptyRetry({
      runStage,
      stageOptions: {
        stageKey: 'stage-plan-review',
        role: 'Independent Plan Reviewer',
        target: reviewTarget,
        prompt: reviewPrompt,
        stageMode: 'plan',
        stageSandbox: true,
        stageResumeId: '',
        stageAddDir: addDir,
        stageAddDirs: addDirs,
        suppressQuotaPropagation: true,
        ignoreDeniedActions: true,
      },
      buildRetryPrompt: ({ originalPrompt, resuming, deniedActions }) =>
        buildEmptyReviewRetryPrompt({
          item,
          role: 'Independent Plan Reviewer',
          originalPrompt,
          resuming,
          deniedActions,
        }),
      isCancelled,
      logger,
      logPrefix,
    });

    if (isCancelled()) {
      return {
        ok: false,
        planRes: effectivePlanRes,
        stage1Plan,
        finalPlanText,
        plannerExternalSessionId,
        lastExitCode,
        lastError,
        lastStderr,
        planReviewOutput,
        planReviewVerdict,
        reviewAttempted,
        revised,
        reviewSkippedReason,
        revisionSkippedReason,
      };
    }

    if (reviewRes.stageQuota || !reviewRes.ok || !reviewerText) {
      planReviewVerdict = 'SKIPPED';
      reviewSkippedReason = formatSkippedDiagnosticReason({
        res: reviewRes,
        text: reviewerText,
        retried: reviewRetried,
        deniedSummary: reviewDeniedSummary,
        emptyLabel: 'empty reviewer output',
      });
      logger.log(
        `${logPrefix} Plan Reviewer unavailable for ${item.id} (${reviewSkippedReason}); falling back to Stage 1 plan.`
      );
      return {
        ok: true,
        planRes: effectivePlanRes,
        stage1Plan,
        finalPlanText,
        plannerExternalSessionId,
        lastExitCode: 0,
        lastError: '',
        lastStderr: '',
        planReviewOutput,
        planReviewVerdict,
        reviewAttempted,
        revised,
        reviewSkippedReason,
        revisionSkippedReason,
      };
    }

    planReviewOutput = reviewerText;
    planReviewVerdict = parseReviewVerdict(planReviewOutput);

    // Optional 1-cycle Plan Revision (resumes Stage 1 session)
    if (planReviewVerdict === 'CHANGES_REQUESTED' && !isCancelled()) {
      const revisionPrompt = buildPlanRevisionStagePrompt({
        item,
        project,
        session,
        proposedPlan: stage1Plan,
        planReviewOutput,
        resumeChatId: plannerExternalSessionId,
        planScope: effectivePlanScope,
      });
      const {
        res: revRes,
        text: revisedText,
        retried: revRetried,
        deniedSummary: revDeniedSummary,
      } = await runStageWithEmptyRetry({
        runStage,
        stageOptions: {
          stageKey: 'stage-plan-revise',
          role: 'Plan Reviser',
          target: plannerTarget,
          prompt: revisionPrompt,
          stageMode: effectiveStageMode,
          stageSandbox: effectiveStageSandbox,
          stageResumeId: plannerExternalSessionId,
          stageAddDir: addDir,
          stageAddDirs: addDirs,
          suppressQuotaPropagation: true,
          ignoreDeniedActions: true,
        },
        buildRetryPrompt: ({ originalPrompt, resuming, deniedActions }) =>
          buildEmptyRevisionRetryPrompt({
            item,
            originalPrompt,
            resuming,
            deniedActions,
            planScope: effectivePlanScope,
          }),
        isCancelled,
        logger,
        logPrefix,
      });

      if (isCancelled()) {
        return {
          ok: false,
          planRes: effectivePlanRes,
          stage1Plan,
          finalPlanText,
          plannerExternalSessionId,
          lastExitCode,
          lastError,
          lastStderr,
          planReviewOutput,
          planReviewVerdict,
          reviewAttempted,
          revised,
          reviewSkippedReason,
          revisionSkippedReason,
        };
      }

      if (revRes.ok && !revRes.stageQuota && revisedText) {
        finalPlanText = revisedText;
        revised = true;
        if (revRes.externalSessionId) {
          plannerExternalSessionId = revRes.externalSessionId;
        }
      } else {
        revisionSkippedReason = formatSkippedDiagnosticReason({
          res: revRes,
          text: revisedText,
          retried: revRetried,
          deniedSummary: revDeniedSummary,
          emptyLabel: 'empty revision output',
        });
        logger.log(
          `${logPrefix} Plan Revision failed for ${item.id} (${revisionSkippedReason}); delivering Stage 1 plan.`
        );
      }
    }
  }

  return {
    ok: true,
    planRes: effectivePlanRes,
    stage1Plan,
    finalPlanText,
    plannerExternalSessionId,
    lastExitCode: 0,
    lastError: '',
    lastStderr: '',
    planReviewOutput,
    planReviewVerdict,
    reviewAttempted,
    revised,
    reviewSkippedReason,
    revisionSkippedReason,
  };
}

function formatPlanReviewFooter({
  verdict,
  reviewerHarness,
  reviewerModel,
  revised = false,
  reviewSkippedReason = '',
  revisionSkippedReason = '',
}) {
  const reviewerLabel = reviewerModel ? `${reviewerHarness} / ${reviewerModel}` : reviewerHarness;
  if (verdict === 'SKIPPED') {
    const reasonText = reviewSkippedReason ? ` (${reviewSkippedReason})` : '';
    return `> **Plan Review (\`SKIPPED\`):** Independent plan review on \`${reviewerLabel}\` could not complete${reasonText}; delivering Stage 1 plan.`;
  }
  if (verdict === 'APPROVE') {
    return `> **Plan Review (\`APPROVE\`):** Verified read-only by \`${reviewerLabel}\`. No blocking design issues found.`;
  }
  if (verdict === 'CHANGES_REQUESTED' && revised) {
    return `> **Plan Review (\`CHANGES_REQUESTED\` → Revised):** Reviewed read-only by \`${reviewerLabel}\`; blocking findings addressed in a 1-cycle plan revision.`;
  }
  if (verdict === 'CHANGES_REQUESTED') {
    const reasonText = revisionSkippedReason ? ` (${revisionSkippedReason})` : '';
    return `> **Plan Review (\`CHANGES_REQUESTED\` — Revision Skipped):** Reviewed read-only by \`${reviewerLabel}\`; revision could not complete${reasonText}; delivering Stage 1 plan.`;
  }
  return `> **Plan Review (\`${verdict || 'UNKNOWN'}\`):** Reviewed read-only by \`${reviewerLabel}\`.`;
}

/**
 * Execute a ticket or Workspace/Project Agent action=plan pipeline with an Independent Plan Reviewer:
 * Stage 1 (Planner / Deep Researcher & Planner) -> Stage 2 (Independent Plan Reviewer, fresh read-only)
 * -> Optional Stage 2b (Plan Revision, hard-capped at 1 cycle, resuming Stage 1 externalSessionId).
 */
export async function runPlanWithReview({
  pipeline = null,
  plannerTarget = null,
  reviewTarget = null,
  planPrompt = '',
  planScope = '',
  session,
  item,
  project,
  cwd,
  logsDir,
  env = {},
  mode = 'auto',
  sandbox = false,
  timeoutSeconds = 0,
  idleTimeoutSeconds = DEFAULT_ACP_IDLE_TIMEOUT_SECONDS,
  maxStallRetries = DEFAULT_ACP_MAX_STALL_RETRIES,
  resumeChatId = '',
  addDir = '',
  addDirs = [],
  onSpawn,
  onEvents,
  onPermissionRequest,
  onDiscoveredConfig,
  buildStageMcpServers = null,
  isCancelled = () => false,
  acpSpawnFn,
  streamSpawnFn,
  logger = console,
}) {
  const startedAt = Date.now();
  const effectivePlanScope =
    planScope === 'agent' || (planScope !== 'ticket' && item?.type === 'agent')
      ? 'agent'
      : 'ticket';
  const isAgentPlan = effectivePlanScope === 'agent';
  const effectiveMode = isAgentPlan ? 'plan' : mode;
  const effectiveSandbox = isAgentPlan ? true : sandbox;
  const sessionHarness = normalizeHarnessId(
    session?.harness || plannerTarget?.harness,
    DEFAULT_HARNESS_ID
  );
  const resolvedPlanner = plannerTarget || pipeline?.stages?.implement || null;
  const resolvedReview = reviewTarget || pipeline?.stages?.review || null;

  const { state, runStage } = createStageExecutor({
    session,
    item,
    cwd,
    logsDir,
    env,
    timeoutSeconds,
    idleTimeoutSeconds,
    maxStallRetries,
    sessionHarness,
    primaryStageKeys: new Set([
      'stage-plan',
      'stage-plan-retry',
      'stage-plan-revise',
      'stage-plan-revise-retry',
    ]),
    logPrefix: isAgentPlan ? '[runner][agent-plan-review]' : '[runner][plan-review]',
    onSpawn,
    onEvents,
    onPermissionRequest,
    onDiscoveredConfig,
    buildStageMcpServers,
    isCancelled,
    acpSpawnFn,
    streamSpawnFn,
    logger,
  });

  const planRun = await executePlanAndReviewStages({
    runStage,
    plannerTarget: resolvedPlanner,
    reviewTarget: resolvedReview,
    planPrompt,
    planScope: effectivePlanScope,
    item,
    project,
    session,
    stageMode: effectiveMode,
    stageSandbox: effectiveSandbox,
    resumeChatId,
    addDir,
    addDirs,
    isCancelled,
    logger,
    logPrefix: isAgentPlan ? '[runner][agent-plan-review]' : '[runner][plan-review]',
  });

  const lastExternalSessionId =
    resolvedPlanner?.harness === sessionHarness ? planRun.plannerExternalSessionId || '' : '';
  const durationMs = Date.now() - startedAt;
  const cancelledNow = Boolean(isCancelled());
  const overallOk =
    !cancelledNow &&
    !state.quotaAlert &&
    Boolean(planRun.ok) &&
    planRun.lastExitCode === 0 &&
    Boolean(planRun.finalPlanText);

  const reviewRecord =
    [...state.stageRecords]
      .reverse()
      .find(
        (s) =>
          (s.stage === 'stage-plan-review' || s.stage === 'stage-plan-review-retry') &&
          s.model
      ) ||
    state.stageRecords.find(
      (s) => s.stage === 'stage-plan-review' || s.stage === 'stage-plan-review-retry'
    ) ||
    null;
  let response = '';
  if (!cancelledNow && !state.quotaAlert && planRun.finalPlanText) {
    if (planRun.reviewAttempted) {
      const footer = formatPlanReviewFooter({
        verdict: planRun.planReviewVerdict,
        reviewerHarness: reviewRecord?.harness || resolvedReview?.harness || 'reviewer',
        reviewerModel: reviewRecord?.model || resolvedReview?.model || '',
        revised: planRun.revised,
        reviewSkippedReason: planRun.reviewSkippedReason,
        revisionSkippedReason: planRun.revisionSkippedReason,
      });
      response = `${planRun.finalPlanText}\n\n---\n\n${footer}`;
    } else {
      response = planRun.finalPlanText;
    }
  }

  const plannerRecord =
    [...state.stageRecords]
      .reverse()
      .find(
        (s) =>
          (s.stage === 'stage-plan' ||
            s.stage === 'stage-plan-retry' ||
            s.stage === 'stage-plan-revise' ||
            s.stage === 'stage-plan-revise-retry') &&
          s.model
      ) || null;

  return {
    ...normalizeTurnResult(
      {
        ok: overallOk,
        code: overallOk ? 0 : planRun.lastExitCode || 1,
        error: overallOk
          ? ''
          : planRun.lastError ||
            state.quotaAlert?.message ||
            (cancelledNow ? '' : 'Stage 1 Planner failed to produce a plan.'),
        stderr: overallOk ? '' : planRun.lastStderr,
        model: plannerRecord?.model || resolvedPlanner?.model || '',
        reasoningEffort:
          plannerRecord?.reasoningEffort || resolvedPlanner?.reasoningEffort || '',
        externalSessionId: lastExternalSessionId,
        conversationId: lastExternalSessionId,
        response,
        usage: state.totalUsage,
        numTurns: state.totalTurns,
        durationMs,
        deniedActions: state.allDeniedActions,
        logFile: path.join(logsDir, `${session.id}-stage-plan.log`),
      },
      sessionHarness
    ),
    quotaAlert: state.quotaAlert,
    quotaHarness: state.quotaHarness || sessionHarness,
    orchestrationMeta: {
      engine: 'runner',
      mode: 'plan_review',
      planScope: effectivePlanScope,
      reviewerVerdict: planRun.planReviewVerdict,
      revised: planRun.revised,
      ...(planRun.reviewSkippedReason ? { reviewSkippedReason: planRun.reviewSkippedReason } : {}),
      ...(planRun.revisionSkippedReason
        ? { revisionSkippedReason: planRun.revisionSkippedReason }
        : {}),
      stages: state.stageRecords,
    },
  };
}

/**
 * Execute Quick Work (`ticket action=work`) with Independent Code Review:
 * Stage 1 (Implement: local feature-branch commit only; never pushes/opens PR/raises Merge Card)
 * -> Stage 2 (Independent Code Reviewer, fresh read-only; graceful quota/error fallback)
 * -> Optional Stage 2b (Review Fix, hard-capped at 1 cycle, local commit only)
 * -> Stop & hand back to user for manual git push / PR / merge.
 */
export async function runQuickWorkWithReview({
  pipeline = null,
  implementTarget = null,
  reviewTarget = null,
  implementPrompt = '',
  maxReviewCycles = 1,
  session,
  item,
  project,
  cwd,
  logsDir,
  env = {},
  cliPath,
  mode = 'auto',
  sandbox = false,
  timeoutSeconds = 0,
  idleTimeoutSeconds = DEFAULT_ACP_IDLE_TIMEOUT_SECONDS,
  maxStallRetries = DEFAULT_ACP_MAX_STALL_RETRIES,
  resumeChatId = '',
  addDir = '',
  addDirs = [],
  onSpawn,
  onEvents,
  onPermissionRequest,
  onDiscoveredConfig,
  buildStageMcpServers = null,
  inspectRepoStateFn = null,
  isCancelled = () => false,
  acpSpawnFn,
  streamSpawnFn,
  logger = console,
}) {
  const startedAt = Date.now();
  const targetBranch =
    String(session?.metadata?.target_branch || project?.default_branch || 'main').trim() || 'main';
  const sessionHarness = normalizeHarnessId(
    session?.harness || implementTarget?.harness,
    DEFAULT_HARNESS_ID
  );
  const resolvedImplement = implementTarget || pipeline?.stages?.implement || null;
  const resolvedReview = reviewTarget || pipeline?.stages?.review || null;
  const rawMax = Number(maxReviewCycles ?? pipeline?.maxReviewCycles ?? 1);
  // Quick Work is hard-capped at 1 blocking fix cycle (or 0 if explicitly disabled)
  const effectiveMaxFixCycles = Number.isFinite(rawMax) ? Math.max(0, Math.min(1, Math.floor(rawMax))) : 1;

  const { state, runStage } = createStageExecutor({
    session,
    item,
    cwd,
    logsDir,
    env,
    timeoutSeconds,
    idleTimeoutSeconds,
    maxStallRetries,
    sessionHarness,
    primaryStageKeys: new Set(['stage-implement', 'stage-implement-fix-1']),
    logPrefix: '[runner][quick-work]',
    onSpawn,
    onEvents,
    onPermissionRequest,
    onDiscoveredConfig,
    buildStageMcpServers,
    isCancelled,
    acpSpawnFn,
    streamSpawnFn,
    logger,
  });

  let implementSummary = '';
  let implementExternalSessionId = '';
  let lastExternalSessionId = '';
  let lastExitCode = 0;
  let lastError = '';
  let lastStderr = '';
  let reviewOutput = '';
  let reviewVerdict = 'SKIPPED';
  let reviewSkippedReason = '';
  let fixSummary = '';
  let fixCyclesCompleted = 0;
  let stoppedForApproval = false;

  // ---- Stage 1: Implement (local feature-branch commit only) ----
  const implRes = await runStage({
    stageKey: 'stage-implement',
    role: 'Implementer',
    target: resolvedImplement,
    prompt: implementPrompt || session?.user_message || item?.body || '',
    stageMode: mode,
    stageSandbox: sandbox,
    stageResumeId: resumeChatId,
    stageAddDir: addDir,
    stageAddDirs: addDirs,
  });

  implementSummary = implRes.response || '';
  implementExternalSessionId = implRes.externalSessionId || '';
  if (resolvedImplement?.harness === sessionHarness && implementExternalSessionId) {
    lastExternalSessionId = implementExternalSessionId;
  }
  lastExitCode = implRes.code;
  lastError = implRes.error || '';
  lastStderr = implRes.stderr || '';

  if (
    isCancelled() ||
    implRes.stageQuota ||
    !implRes.ok ||
    (implRes.deniedActions && implRes.deniedActions.length > 0)
  ) {
    return buildQuickWorkResult();
  }

  if (/(?:^|\n)NEEDS APPROVAL:/i.test(implementSummary)) {
    stoppedForApproval = true;
    return buildQuickWorkResult();
  }

  // ---- Stage 2: Independent Code Review (fresh read-only, graceful fallback) ----
  if (resolvedReview && resolvedReview.enabled !== false && !isCancelled()) {
    const reviewPrompt = buildReviewStagePrompt({
      item,
      project,
      session,
      implementSummary,
      targetBranch,
    });
    const {
      res: reviewRes,
      text: reviewerText,
      retried: reviewRetried,
      deniedSummary: reviewDeniedSummary,
    } = await runStageWithEmptyRetry({
      runStage,
      stageOptions: {
        stageKey: 'stage-review',
        role: 'Independent Code Reviewer',
        target: resolvedReview,
        prompt: reviewPrompt,
        stageMode: 'plan',
        stageSandbox: true,
        stageResumeId: '',
        suppressQuotaPropagation: true,
        ignoreDeniedActions: true,
      },
      buildRetryPrompt: ({ originalPrompt, resuming, deniedActions }) =>
        buildEmptyReviewRetryPrompt({
          item,
          role: 'Independent Code Reviewer',
          originalPrompt,
          resuming,
          deniedActions,
        }),
      isCancelled,
      logger,
      logPrefix: '[runner][quick-work]',
    });

    if (isCancelled()) return buildQuickWorkResult();

    if (reviewRes.stageQuota || !reviewRes.ok || !reviewerText) {
      reviewVerdict = 'SKIPPED';
      reviewSkippedReason = formatSkippedDiagnosticReason({
        res: reviewRes,
        text: reviewerText,
        retried: reviewRetried,
        deniedSummary: reviewDeniedSummary,
        emptyLabel: 'empty reviewer output',
      });
      logger.log(
        `[runner][quick-work] Independent Code Reviewer unavailable for ${item.id} (${reviewSkippedReason}); handing back local commits.`
      );
      return buildQuickWorkResult();
    }

    reviewOutput = reviewerText;
    reviewVerdict = parseReviewVerdict(reviewOutput);

    // ---- Stage 2b: Optional 1-Cycle Local Blocking Fix ----
    if (reviewVerdict === 'CHANGES_REQUESTED' && effectiveMaxFixCycles >= 1 && !isCancelled()) {
      const fixPrompt = buildReviewFixStagePrompt({
        item,
        project,
        session,
        reviewOutput,
        cliPath,
        harnessId: resolvedImplement?.harness || sessionHarness,
        resumeChatId: implementExternalSessionId,
        localOnly: true,
      });
      const fixRes = await runStage({
        stageKey: 'stage-implement-fix-1',
        role: 'Review Fixer',
        target: resolvedImplement,
        prompt: fixPrompt,
        stageMode: mode,
        stageSandbox: sandbox,
        stageResumeId: implementExternalSessionId,
        stageAddDir: addDir,
        stageAddDirs: addDirs,
      });

      fixSummary = fixRes.response || '';
      if (fixRes.externalSessionId) {
        implementExternalSessionId = fixRes.externalSessionId;
        if (resolvedImplement?.harness === sessionHarness) {
          lastExternalSessionId = fixRes.externalSessionId;
        }
      }
      lastExitCode = fixRes.code;
      lastError = fixRes.error || '';
      lastStderr = fixRes.stderr || '';

      if (
        isCancelled() ||
        fixRes.stageQuota ||
        !fixRes.ok ||
        (fixRes.deniedActions && fixRes.deniedActions.length > 0)
      ) {
        return buildQuickWorkResult();
      }

      if (/(?:^|\n)NEEDS APPROVAL:/i.test(fixSummary)) {
        stoppedForApproval = true;
        return buildQuickWorkResult();
      }

      fixCyclesCompleted = 1;
    }
  }

  return buildQuickWorkResult();

  function buildQuickWorkResult() {
    const durationMs = Date.now() - startedAt;
    const cancelledNow = Boolean(isCancelled());
    const failedPrimary = state.stageRecords.find(
      (s) =>
        s.status === 'failed' &&
        s.stage !== 'stage-review' &&
        s.stage !== 'stage-review-retry'
    );
    const overallOk = !cancelledNow && !state.quotaAlert && !failedPrimary && lastExitCode === 0;

    let response = '';
    if (stoppedForApproval) {
      response = fixSummary || implementSummary;
    } else if (!cancelledNow && !state.quotaAlert && overallOk) {
      const repoInfo =
        typeof inspectRepoStateFn === 'function'
          ? null
          : inspectGitAndPrState({ cwd, targetBranch, item, session, implementSummary, fixSummary });
      const lines = ['### Quick Work Summary (Local Commit — Manual Delivery)', ''];
      for (const s of state.stageRecords) {
        const modelTag = s.model ? ` / \`${s.model}\`` : '';
        const durTag = s.durationMs ? ` · ${formatDuration(s.durationMs)}` : '';
        const tokTag = s.tokens ? ` · ${formatCompactNumber(s.tokens)} tok` : '';
        lines.push(`- **${s.role}** (\`${s.harness}\`${modelTag}): **${s.status}**${durTag}${tokTag}`);
      }
      const verdictSuffix = reviewSkippedReason ? ` (${reviewSkippedReason})` : '';
      lines.push(`- **Reviewer Verdict:** \`${reviewVerdict}\`${verdictSuffix}`);
      if (repoInfo?.branch) {
        lines.push(
          `- **Local Branch:** \`${repoInfo.branch}\`${repoInfo.headSha ? ` (\`${repoInfo.headSha}\`)` : ''}`
        );
      }
      if (implementSummary) {
        lines.push('', '#### Implementation', implementSummary.trim());
      }
      if (reviewOutput) {
        lines.push('', '#### Independent Code Review', reviewOutput.trim());
      }
      if (fixSummary) {
        lines.push('', '#### Review Fixes', fixSummary.trim());
      }
      lines.push(
        '',
        '#### Manual Delivery Next Steps',
        'Quick Work committed locally and did **not** push, open a PR, or submit a Merge Approval Card. Inspect your local commits, then run `git push`, open a PR, and merge when ready.'
      );
      response = lines.join('\n');
    }

    const implRecord =
      [...state.stageRecords]
        .reverse()
        .find((s) => s.stage.startsWith('stage-implement') && s.model) || null;
    return {
      ...normalizeTurnResult(
        {
          ok: overallOk,
          code: overallOk ? 0 : lastExitCode || 1,
          error: lastError,
          stderr: lastStderr,
          model: implRecord?.model || resolvedImplement?.model || '',
          reasoningEffort:
            implRecord?.reasoningEffort || resolvedImplement?.reasoningEffort || '',
          externalSessionId: lastExternalSessionId,
          conversationId: lastExternalSessionId,
          response,
          usage: state.totalUsage,
          numTurns: state.totalTurns,
          durationMs,
          deniedActions: state.allDeniedActions,
          logFile: path.join(logsDir, `${session.id}-stage-implement.log`),
        },
        sessionHarness
      ),
      quotaAlert: state.quotaAlert,
      quotaHarness: state.quotaHarness || sessionHarness,
      orchestrationMeta: {
        engine: 'runner',
        mode: 'quick_work',
        reviewerVerdict: reviewVerdict,
        reviewCycles: fixCyclesCompleted,
        ...(reviewSkippedReason ? { reviewSkippedReason } : {}),
        mergeProposalSubmitted: false,
        stages: state.stageRecords,
      },
    };
  }
}

/**
 * Execute the unified runner-driven multi-stage orchestration pipeline:
 * Stage 1 (Plan + Stage 1b Independent Plan Reviewer + optional 1-cycle Plan Revision;
 *   skipped automatically when `hasExistingPlan()` is true)
 * -> Stage 2 (Implement: local feature-branch commit only)
 * -> Stage 3 (Independent Code Review, fresh read-only)
 * -> Optional Stage 3b (Review Fix Cycle, bounded loop up to maxReviewCycles, local commits)
 * -> Stage 4 (Delivery: scoped non-force feature-branch push + PR create/edit or branch_only checkpoint)
 * -> Deterministic PR/Merge Readiness Check -> Merge Approval Card (on `pr_approval` only).
 */
export async function runCrossHarnessOrchestration({
  pipeline,
  session,
  item,
  project,
  recentMessages = [],
  unreadAgentNotes = [],
  cwd,
  logsDir,
  env = {},
  cliPath,
  mode = 'auto',
  timeoutSeconds = 0,
  idleTimeoutSeconds = DEFAULT_ACP_IDLE_TIMEOUT_SECONDS,
  maxStallRetries = DEFAULT_ACP_MAX_STALL_RETRIES,
  resumeChatId = '',
  addDir = '',
  addDirs = [],
  ghAvailable = true,
  onSpawn,
  onEvents,
  onPermissionRequest,
  onDiscoveredConfig,
  buildStageMcpServers = null,
  onSubmitMergeProposal = null,
  inspectRepoStateFn = null,
  checkReadinessFn = null,
  buildChangeMapFn = null,
  isCancelled = () => false,
  acpSpawnFn,
  streamSpawnFn,
  logger = console,
}) {
  const startedAt = Date.now();
  const targetBranch =
    String(session?.metadata?.target_branch || project?.default_branch || 'main').trim() || 'main';
  const deliveryPolicy = normalizeDeliveryPolicy(
    session?.metadata?.delivery_policy,
    DEFAULT_DELIVERY_POLICY
  );
  const batchItems = normalizeBatchItems(session?.metadata?.batch_items);
  const sessionHarness = normalizeHarnessId(session?.harness, DEFAULT_HARNESS_ID);

  const { state, runStage } = createStageExecutor({
    session,
    item,
    cwd,
    logsDir,
    env,
    timeoutSeconds,
    idleTimeoutSeconds,
    maxStallRetries,
    sessionHarness,
    primaryStageKeys: new Set([
      'stage-implement',
      'stage-implement-fix-1',
      'stage-implement-fix-2',
      'stage-deliver',
    ]),
    logPrefix: '[runner][orchestrate]',
    onSpawn,
    onEvents,
    onPermissionRequest,
    onDiscoveredConfig,
    buildStageMcpServers,
    isCancelled,
    acpSpawnFn,
    streamSpawnFn,
    logger,
  });

  let lastExternalSessionId = '';
  let lastExitCode = 0;
  let lastError = '';
  let lastStderr = '';
  let planBrief = '';
  let planReviewVerdict = 'SKIPPED';
  let planRevised = false;
  let planReviewSkippedReason = '';
  let planRevisionSkippedReason = '';
  let implementSummary = '';
  let implementExternalSessionId = '';
  let reviewOutput = '';
  let reviewVerdict = 'SKIPPED';
  let fixSummary = '';
  let fixCyclesCompleted = 0;
  let deliverySummary = '';
  let stoppedForApproval = false;
  let readinessFailureMessage = '';
  let readinessCheck = null;
  let mergeProposalSubmitted = false;
  let mergeProposalId = '';

  const { explore, implement, review } = pipeline.stages;
  const planStageSpec = pipeline.stages.plan || {
    ...implement,
    stage: 'plan',
    enabled: Boolean(explore?.enabled),
    skippedReason: explore?.skippedReason || '',
  };

  // ---- Stage 1: Plan + Independent Plan Reviewer (skipped if approved plan exists or opted out) ----
  const planExists = hasExistingPlan(item?.body, recentMessages);
  const shouldRunPlanStage = Boolean(planStageSpec.enabled && !planExists);

  if (shouldRunPlanStage && !isCancelled()) {
    const planPrompt = buildOrchestratePlanStagePrompt({
      item,
      project,
      session,
      recentMessages,
      unreadAgentNotes,
      cliPath,
    });
    const planRun = await executePlanAndReviewStages({
      runStage,
      plannerTarget: planStageSpec.adapter ? planStageSpec : implement,
      reviewTarget: review,
      planPrompt,
      item,
      project,
      session,
      stageMode: 'plan',
      stageSandbox: true,
      resumeChatId: '',
      isCancelled,
      logger,
      logPrefix: '[runner][orchestrate]',
    });

    planReviewVerdict = planRun.planReviewVerdict;
    planRevised = planRun.revised;
    planReviewSkippedReason = planRun.reviewSkippedReason || '';
    planRevisionSkippedReason = planRun.revisionSkippedReason || '';

    if (!planRun.ok || isCancelled() || state.quotaAlert) {
      lastExitCode = planRun.lastExitCode || 1;
      lastError =
        planRun.lastError ||
        state.quotaAlert?.message ||
        (isCancelled() ? '' : 'Stage 1 Planner failed to produce an implementation plan.');
      lastStderr = planRun.lastStderr || '';
      return buildFinalResult();
    }

    planBrief = planRun.finalPlanText;
  } else if (planStageSpec.skippedReason || planExists) {
    state.stageRecords.push({
      stage: 'stage-plan',
      role: 'Planner',
      harness: planStageSpec.harness || implement.harness,
      model: planStageSpec.model || implement.model || '',
      transport: planStageSpec.transport || implement.transport,
      status: 'skipped',
      durationMs: 0,
      tokens: 0,
      externalSessionId: '',
      skippedReason: planStageSpec.skippedReason || 'Existing approved plan found in item history/chat',
    });
  }

  if (isCancelled()) return buildFinalResult();

  // ---- Stage 2: Implement (local feature-branch commit only) ----
  const canResumeImplement = Boolean(resumeChatId && implement.harness === sessionHarness);
  const implementPrompt = buildImplementStagePrompt({
    item,
    project,
    session,
    recentMessages,
    unreadAgentNotes,
    planBrief,
    cliPath,
    harnessId: implement.harness,
    resumeChatId: canResumeImplement ? resumeChatId : '',
    hasReviewStage: Boolean(review.enabled),
    hasDeliveryStage: true,
  });
  const implRes = await runStage({
    stageKey: 'stage-implement',
    role: 'Implementer',
    target: implement,
    prompt: implementPrompt,
    stageMode: mode,
    stageSandbox: false,
    stageResumeId: canResumeImplement ? resumeChatId : '',
    stageAddDir: addDir,
    stageAddDirs: addDirs,
  });

  implementSummary = implRes.response || '';
  implementExternalSessionId = implRes.externalSessionId || '';
  if (implement.harness === sessionHarness && implementExternalSessionId) {
    lastExternalSessionId = implementExternalSessionId;
  }
  lastExitCode = implRes.code;
  lastError = implRes.error || '';
  lastStderr = implRes.stderr || '';

  if (
    isCancelled() ||
    implRes.stageQuota ||
    !implRes.ok ||
    (implRes.deniedActions && implRes.deniedActions.length > 0)
  ) {
    return buildFinalResult();
  }

  if (/(?:^|\n)NEEDS APPROVAL:/i.test(implementSummary)) {
    stoppedForApproval = true;
    return buildFinalResult();
  }

  // ---- Stage 3: Independent Code Review + Bounded Stage 3b Local Fix Loop ----
  const rawMaxCycles = Number(pipeline.maxReviewCycles ?? 1);
  const maxCycles = Number.isFinite(rawMaxCycles)
    ? Math.max(0, Math.min(2, Math.floor(rawMaxCycles)))
    : 1;
  const reviewPasses = Math.max(1, maxCycles);
  if (review.enabled && !isCancelled()) {
    for (let cycle = 1; cycle <= reviewPasses && !isCancelled(); cycle += 1) {
      const reviewStageKey = cycle === 1 ? 'stage-review' : `stage-review-${cycle}`;
      const reviewRole =
        cycle === 1 ? 'Independent Code Reviewer' : `Independent Code Reviewer (Cycle ${cycle})`;
      const reviewPrompt = buildReviewStagePrompt({
        item,
        project,
        session,
        implementSummary: fixSummary || implementSummary,
        targetBranch,
      });
      const {
        res: reviewRes,
        text: reviewerText,
        retried: reviewRetried,
        deniedSummary: reviewDeniedSummary,
      } = await runStageWithEmptyRetry({
        runStage,
        stageOptions: {
          stageKey: reviewStageKey,
          role: reviewRole,
          target: review,
          prompt: reviewPrompt,
          stageMode: 'plan',
          stageSandbox: true,
          ignoreDeniedActions: true,
        },
        buildRetryPrompt: ({ originalPrompt, resuming, deniedActions }) =>
          buildEmptyReviewRetryPrompt({
            item,
            role: reviewRole,
            originalPrompt,
            resuming,
            deniedActions,
          }),
        isCancelled,
        logger,
        logPrefix: '[runner][orchestrate]',
      });

      if (reviewRes.stageQuota || isCancelled()) {
        lastExitCode = reviewRes.code;
        lastError = reviewRes.error || reviewRes.stageQuota?.message || '';
        lastStderr = reviewRes.stderr || '';
        return buildFinalResult();
      }

      reviewOutput = reviewerText;
      if (!reviewRes.ok || !reviewerText) {
        reviewVerdict = 'ERROR';
        lastExitCode = reviewRes.code || 1;
        lastError = !reviewerText
          ? `Review stage ${reviewStageKey} (${review.harness}) ${formatSkippedDiagnosticReason({
              res: reviewRes,
              text: reviewerText,
              retried: reviewRetried,
              deniedSummary: reviewDeniedSummary,
              emptyLabel: 'returned empty output',
            })}`
          : reviewRes.error || `Review stage ${reviewStageKey} failed`;
        lastStderr = reviewRes.stderr || '';
        return buildFinalResult();
      }

      reviewVerdict = parseReviewVerdict(reviewOutput);

      if (reviewVerdict !== 'CHANGES_REQUESTED' || cycle > maxCycles) {
        break;
      }

      // ---- Stage 3b: Local Review Fix Cycle ----
      const fixPrompt = buildReviewFixStagePrompt({
        item,
        project,
        session,
        reviewOutput,
        cliPath,
        harnessId: implement.harness,
        resumeChatId: implementExternalSessionId,
        localOnly: true,
      });
      const fixRes = await runStage({
        stageKey: `stage-implement-fix-${cycle}`,
        role: cycle === 1 ? 'Review Fixer' : `Review Fixer (Cycle ${cycle})`,
        target: implement,
        prompt: fixPrompt,
        stageMode: mode,
        stageSandbox: false,
        stageResumeId: implementExternalSessionId,
        stageAddDir: addDir,
        stageAddDirs: addDirs,
      });

      fixSummary = fixRes.response || '';
      if (fixRes.externalSessionId) {
        implementExternalSessionId = fixRes.externalSessionId;
        if (implement.harness === sessionHarness) {
          lastExternalSessionId = fixRes.externalSessionId;
        }
      }
      lastExitCode = fixRes.code;
      lastError = fixRes.error || '';
      lastStderr = fixRes.stderr || '';

      if (
        isCancelled() ||
        fixRes.stageQuota ||
        !fixRes.ok ||
        (fixRes.deniedActions && fixRes.deniedActions.length > 0)
      ) {
        return buildFinalResult();
      }

      if (/(?:^|\n)NEEDS APPROVAL:/i.test(fixSummary)) {
        stoppedForApproval = true;
        return buildFinalResult();
      }

      fixCyclesCompleted = cycle;
    }
  }

  // ---- Stage 4: Delivery (Push Feature Branch & Open/Update PR, AFTER Review Completes) ----
  const reviewApprovedOrFixed =
    !review.enabled ||
    reviewVerdict === 'APPROVE' ||
    reviewVerdict === 'UNKNOWN' ||
    (reviewVerdict === 'CHANGES_REQUESTED' && fixCyclesCompleted > 0);

  const shouldDeliver =
    !stoppedForApproval &&
    !isCancelled() &&
    !state.quotaAlert &&
    lastExitCode === 0 &&
    reviewApprovedOrFixed;

  if (shouldDeliver) {
    // Resolve checked-out feature branch right before stage-deliver (critical on fresh ticket runs
    // where item.code_branch / session.metadata.source_branch start empty).
    const preDeliverRepoState =
      typeof inspectRepoStateFn === 'function'
        ? await inspectRepoStateFn({
            cwd,
            targetBranch,
            item,
            session,
            implementSummary,
            fixSummary,
          })
        : inspectGitAndPrState({
            cwd,
            targetBranch,
            item,
            session,
            implementSummary,
            fixSummary,
          });

    const rawPreBranch = String(
      preDeliverRepoState?.branch || session?.metadata?.source_branch || item?.code_branch || ''
    ).trim();
    const deliveryBranch =
      rawPreBranch && !isProtectedBranchName(rawPreBranch, targetBranch) ? rawPreBranch : '';
    const deliveryPr = String(
      preDeliverRepoState?.prUrl || session?.metadata?.code_pr || item?.code_pr || ''
    ).trim();

    const deliveryPrompt = buildDeliveryStagePrompt({
      item,
      project,
      session,
      sourceBranch: deliveryBranch,
      codePr: deliveryPr,
      reviewVerdict,
      fixCyclesCompleted,
      cliPath,
      harnessId: implement.harness,
      resumeChatId: implementExternalSessionId,
    });

    const deliverRes = await runStage({
      stageKey: 'stage-deliver',
      role: 'Delivery',
      target: implement,
      prompt: deliveryPrompt,
      stageMode: mode,
      stageSandbox: false,
      stageResumeId: implementExternalSessionId,
      stageAddDir: addDir,
      stageAddDirs: addDirs,
      stageMeta: {
        deliveryBranch,
        deliveryPr,
      },
    });

    deliverySummary = deliverRes.response || '';
    if (deliverRes.externalSessionId) {
      implementExternalSessionId = deliverRes.externalSessionId;
      if (implement.harness === sessionHarness) {
        lastExternalSessionId = deliverRes.externalSessionId;
      }
    }
    lastExitCode = deliverRes.code;
    lastError = deliverRes.error || '';
    lastStderr = deliverRes.stderr || '';

    if (
      isCancelled() ||
      deliverRes.stageQuota ||
      !deliverRes.ok ||
      (deliverRes.deniedActions && deliverRes.deniedActions.length > 0)
    ) {
      return buildFinalResult();
    }

    if (/(?:^|\n)NEEDS APPROVAL:/i.test(deliverySummary)) {
      stoppedForApproval = true;
      return buildFinalResult();
    }

    // ---- Deterministic PR/Merge Readiness Check & Merge Approval Card (`pr_approval` only) ----
    if (deliveryPolicy === 'pr_approval' && typeof onSubmitMergeProposal === 'function') {
      const detectedPrFromText =
        extractPrUrlFromText(deliverySummary) ||
        extractPrUrlFromText(fixSummary) ||
        extractPrUrlFromText(implementSummary) ||
        deliveryPr;

      if (typeof checkReadinessFn === 'function') {
        readinessCheck = await checkReadinessFn({
          cwd,
          targetBranch,
          sourceBranch: deliveryBranch,
          prUrl: detectedPrFromText,
          reviewerVerdict: reviewVerdict,
          reviewEnabled: Boolean(review.enabled),
          fixCyclesCompleted,
          ghAvailable,
          implementSummary,
          fixSummary,
          deliverySummary,
        });
      } else if (typeof inspectRepoStateFn === 'function') {
        const postRepo = await inspectRepoStateFn({
          cwd,
          targetBranch,
          item,
          session,
          implementSummary,
          fixSummary,
          deliverySummary,
        });
        const finalBranch = String(postRepo?.branch || deliveryBranch || '').trim();
        const finalHeadSha = String(postRepo?.headSha || '').trim();
        const finalPrUrl = String(postRepo?.prUrl || detectedPrFromText || '').trim();
        const failures = [];
        if (postRepo?.dirty === true) failures.push('Working tree is not clean.');
        if (!finalBranch || isProtectedBranchName(finalBranch, targetBranch)) {
          failures.push(`Invalid or protected branch "${finalBranch || '(none)'}".`);
        }
        if (postRepo?.remoteSynced === false) {
          failures.push(`Branch "${finalBranch}" HEAD does not match origin/${finalBranch}.`);
        }
        if (postRepo?.prState && String(postRepo.prState).toUpperCase() !== 'OPEN') {
          failures.push(`Pull Request is ${postRepo.prState}, expected OPEN.`);
        }
        if (
          postRepo?.mergeable &&
          String(postRepo.mergeable).toUpperCase() === 'CONFLICTING'
        ) {
          failures.push('Pull Request has merge conflicts.');
        }
        readinessCheck = {
          ready: failures.length === 0,
          failures,
          branch: finalBranch,
          headSha: finalHeadSha,
          prUrl: finalPrUrl,
          summary:
            failures.length === 0
              ? `Readiness OK: ${finalBranch}${finalHeadSha ? `@${finalHeadSha}` : ''}`
              : `Readiness FAILED: ${failures.join(' ')}`,
        };
      } else {
        readinessCheck = await checkPrMergeReadiness({
          cwd,
          targetBranch,
          sourceBranch: deliveryBranch,
          prUrl: detectedPrFromText,
          reviewerVerdict: reviewVerdict,
          reviewEnabled: Boolean(review.enabled),
          fixCyclesCompleted,
          ghAvailable,
        });
      }

      if (!readinessCheck?.ready) {
        const reasonList = Array.isArray(readinessCheck?.failures) && readinessCheck.failures.length
          ? readinessCheck.failures.join(' ')
          : readinessCheck?.summary || 'Unknown readiness failure.';
        stoppedForApproval = true;
        readinessFailureMessage = `NEEDS APPROVAL: PR/Merge Readiness Check failed before Merge Approval Card submission — ${reasonList}`;
        logger.log(
          `[runner][orchestrate] Blocked Merge Approval Card for ${item.id}: ${reasonList}`
        );
        return buildFinalResult();
      }

      const finalBranch = String(
        readinessCheck.branch || deliveryBranch || session?.metadata?.source_branch || item?.code_branch || ''
      ).trim();
      const finalHeadSha = String(readinessCheck.headSha || '').trim();
      const finalPrUrl = String(
        readinessCheck.prUrl || detectedPrFromText || session?.metadata?.code_pr || item?.code_pr || ''
      ).trim();
      const verdictLabel =
        reviewVerdict === 'APPROVE' && fixCyclesCompleted > 0
          ? `APPROVE (after ${fixCyclesCompleted} fix cycle${fixCyclesCompleted > 1 ? 's' : ''})`
          : reviewVerdict === 'CHANGES_REQUESTED' && fixCyclesCompleted > 0
            ? `CHANGES_REQUESTED (fixed in ${fixCyclesCompleted} cycle${fixCyclesCompleted > 1 ? 's' : ''})`
            : reviewVerdict;

      let changeMap = normalizeChangeMap(
        readinessCheck?.changeMap ?? readinessCheck?.change_map
      );
      if (!changeMap && (typeof buildChangeMapFn === 'function' || cwd)) {
        try {
          const rawMap =
            typeof buildChangeMapFn === 'function'
              ? await buildChangeMapFn({ cwd, targetBranch, branch: finalBranch })
              : buildGitChangeMap({ cwd, targetBranch });
          changeMap = normalizeChangeMap(rawMap);
        } catch {
          changeMap = null;
        }
      }

      const mergePayload = {
        mode: 'merge',
        itemId: item.id,
        sessionId: session.id,
        codeBranch: finalBranch || undefined,
        targetBranch,
        codePr: finalPrUrl || undefined,
        headSha: finalHeadSha || undefined,
        batchItems: batchItems.length > 0 ? batchItems : undefined,
        verification: `Reviewer Verdict: ${verdictLabel}${readinessCheck.summary ? `; ${readinessCheck.summary}` : ''}`,
        reviewerVerdict: reviewVerdict,
        chatId: lastExternalSessionId || undefined,
        ...(changeMap ? { changeMap } : {}),
        summary: `Orchestrated run completed on branch ${finalBranch || '(current)'}${finalHeadSha ? ` (${finalHeadSha})` : ''} targeting ${targetBranch}.${finalPrUrl ? ` PR: ${finalPrUrl}.` : ''} Reviewer Verdict: ${verdictLabel}.`,
        author: `agent:${sessionHarness}-orchestrator`,
      };

      try {
        const submitted = await onSubmitMergeProposal(mergePayload);
        mergeProposalSubmitted = true;
        mergeProposalId = submitted?.proposal?.id || submitted?.id || '';
      } catch (err) {
        logger.error(
          `[runner][orchestrate] Failed to submit post-review merge proposal for ${item.id}: ${err.message}`
        );
      }
    }
  }

  return buildFinalResult();

  function buildFinalResult() {
    const durationMs = Date.now() - startedAt;
    const cancelledNow = Boolean(isCancelled());
    const failedStage = state.stageRecords.find(
      (s) =>
        s.status === 'failed' &&
        s.stage !== 'stage-plan-review' &&
        s.stage !== 'stage-plan-review-retry' &&
        s.stage !== 'stage-plan-revise' &&
        s.stage !== 'stage-plan-revise-retry'
    );
    const overallOk = !cancelledNow && !state.quotaAlert && !failedStage && lastExitCode === 0;

    let response = '';
    if (readinessFailureMessage) {
      response = readinessFailureMessage;
    } else if (stoppedForApproval) {
      response = deliverySummary || fixSummary || implementSummary;
    } else if (!cancelledNow && !state.quotaAlert) {
      const lines = ['### Cross-Harness Orchestration Summary', ''];
      for (const s of state.stageRecords) {
        const modelTag = s.model ? ` / \`${s.model}\`` : '';
        const durTag = s.durationMs ? ` · ${formatDuration(s.durationMs)}` : '';
        const tokTag = s.tokens ? ` · ${formatCompactNumber(s.tokens)} tok` : '';
        const extra = s.skippedReason ? ` (${s.skippedReason})` : '';
        lines.push(`- **${s.role}** (\`${s.harness}\`${modelTag}): **${s.status}**${durTag}${tokTag}${extra}`);
      }
      if (planReviewVerdict !== 'SKIPPED') {
        lines.push(`- **Plan Review Verdict:** \`${planReviewVerdict}\`${planRevised ? ' (revised)' : ''}`);
      }
      if (reviewVerdict !== 'SKIPPED') {
        lines.push(`- **Reviewer Verdict:** \`${reviewVerdict}\``);
      }
      if (readinessCheck?.summary) {
        lines.push(`- **Readiness Check:** ${readinessCheck.summary}`);
      }
      if (implementSummary) {
        lines.push('', '#### Implementation', implementSummary.trim());
      }
      if (reviewOutput) {
        lines.push('', '#### Independent Review', reviewOutput.trim());
      }
      if (fixSummary) {
        lines.push('', '#### Review Fixes', fixSummary.trim());
      }
      if (deliverySummary) {
        lines.push('', '#### Delivery', deliverySummary.trim());
      }
      if (!overallOk && lastError) {
        lines.push('', `> **Error:** ${lastError}`);
      }
      response = lines.join('\n');
    }

    const implStageRecord =
      [...state.stageRecords]
        .reverse()
        .find((s) => (s.stage.startsWith('stage-implement') || s.stage === 'stage-deliver') && s.model) ||
      null;
    return {
      ...normalizeTurnResult(
        {
          ok: overallOk,
          code: overallOk ? 0 : lastExitCode || 1,
          error: lastError,
          stderr: lastStderr,
          model: implStageRecord?.model || implement.model || '',
          reasoningEffort: implStageRecord?.reasoningEffort || implement.reasoningEffort || '',
          externalSessionId: lastExternalSessionId,
          conversationId: lastExternalSessionId,
          response,
          usage: state.totalUsage,
          numTurns: state.totalTurns,
          durationMs,
          deniedActions: state.allDeniedActions,
          logFile: path.join(logsDir, `${session.id}-stage-implement.log`),
        },
        sessionHarness
      ),
      quotaAlert: state.quotaAlert,
      quotaHarness: state.quotaHarness || sessionHarness,
      orchestrationMeta: {
        engine: 'runner',
        planReviewVerdict,
        planRevised,
        ...(planReviewSkippedReason ? { planReviewSkippedReason } : {}),
        ...(planRevisionSkippedReason ? { planRevisionSkippedReason } : {}),
        reviewerVerdict: reviewVerdict,
        reviewCycles: fixCyclesCompleted,
        ...(readinessCheck ? { readinessCheck } : {}),
        mergeProposalSubmitted,
        ...(mergeProposalId ? { mergeProposalId } : {}),
        stages: state.stageRecords,
      },
    };
  }
}

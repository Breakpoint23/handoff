import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_HARNESS_ID,
  normalizeHarnessId,
  normalizeTurnResult,
} from './harnesses/base.js';
import { isFeatureEnabled } from './hardening.js';
import { QA_MANIFEST_REL_PATH, loadQaManifest } from './qa/manifest.js';
import { bootQaSandbox } from './qa/sandbox.js';
import { discoverQaBrowser } from './qa/browser-setup.js';
import {
  QA_VERDICTS,
  buildQaCoverageMatrix,
  buildQaCoverageSummary,
  formatQaCoverageMarkdown,
} from './qa/coverage.js';
import {
  recordObservedQaTools,
  collectGitDiffPaths,
  scopeQaDiffToSurfaces,
  buildStageQaPrompt,
  buildStageQaFixPrompt,
  parseQaVerdict,
} from './qa/prompts.js';
import { resolveAcpQaTarget } from './qa/bug-hunt-runner.js';
import { serializeQaFindingTelemetry } from './qa/workbench.js';
import {
  ITEM_AGENT_TYPE,
  DEFAULT_DELIVERY_POLICY,
  normalizeDeliveryPolicy,
  normalizeBatchItems,
} from './markdown.js';
import {
  formatActiveSiblingsBlock,
  formatWorktreeBranchGuard,
} from './agent-bus.js';
import {
  DEFAULT_PIPELINE_PROFILE,
  PIPELINE_PROFILE_PRESETS,
  normalizePipelineProfile,
  normalizeOrchestrationConfig,
  shouldSkipTicketPlanStage,
  parseReviewVerdict,
  truncateHeadTail,
  buildOrchestratePlanStagePrompt,
  buildImplementStagePrompt,
  buildReviewStagePrompt,
  buildReviewFixStagePrompt,
  buildVerificationFixStagePrompt,
  buildDeliveryStagePrompt,
  buildPlanReviewStagePrompt,
  buildPlanRevisionStagePrompt,
} from './orchestrator.js';
import { runVerificationGate } from './verification-gate.js';
import {
  validatePlanContract,
  buildPlanContractRetryPrompt,
} from './plan-contract.js';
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
import { isEphemeralAskSession } from './agent-bus.js';
import { MAX_ROUNDS_SAFETY, detectAndParseClarify } from './clarify-contract.js';
import {
  DEFAULT_ACP_IDLE_TIMEOUT_SECONDS,
  DEFAULT_ACP_MAX_STALL_RETRIES,
  parseNonNegativeNumber,
  mergeUsage,
  mergeRecoveryAttemptResults,
} from './stall-recovery.js';
import {
  DEFAULT_MAX_RECOVERY_RETRIES,
  recordDeniedPermission,
  defaultSleep,
  formatDeniedSummary,
  classifyTurnFailure,
  evaluateTurnRecovery,
  buildGuidedRecoveryPrompt,
  buildRecoveryStatusEvent,
  buildRecoveryExhaustedEvent,
  formatRecoveryFailureMessage,
  buildRecoveryMeta,
} from './turn-recovery.js';

export {
  extractPrUrlFromText,
  inspectGitAndPrState,
  checkPrMergeReadiness,
  verifyCompletedMerge,
  parseRepoOwnerSlug,
  buildGitChangeMap,
  normalizeChangeMap,
};

const NEEDS_APPROVAL_OR_SPLIT_RE = /(?:^|\n)NEEDS (?:APPROVAL|SPLIT):/i;

function buildApprovalPauseMeta(summaryText) {
  const summary = String(summaryText || '').trim();
  return {
    reason: /(?:^|\n)NEEDS SPLIT:/i.test(summary) ? 'needs_split' : 'needs_approval',
    summary,
  };
}

function mergeRawStagePair(baseRaw, overrideRaw) {
  const hasBase = baseRaw && typeof baseRaw === 'object';
  const hasOverride = overrideRaw && typeof overrideRaw === 'object';
  if (!hasBase && !hasOverride) return null;
  if (!hasOverride) return baseRaw;
  if (!hasBase) return overrideRaw;
  return { ...baseRaw, ...overrideRaw };
}

function hasExplicitAllowUnreviewedPlan(raw) {
  if (!raw || typeof raw !== 'object') return false;
  const camel = raw.allowUnreviewedPlan;
  const snake = raw.allow_unreviewed_plan;
  return (
    (camel !== undefined && camel !== null && camel !== '') ||
    (snake !== undefined && snake !== null && snake !== '')
  );
}

function resolveAllowUnreviewedPlan(pipeline, session) {
  if (hasExplicitAllowUnreviewedPlan(pipeline)) {
    return normalizeOrchestrationConfig(pipeline).allowUnreviewedPlan;
  }
  const sessionMeta =
    session?.metadata && typeof session.metadata === 'object' ? session.metadata : null;
  const sessionOrch = sessionMeta?.orchestration || sessionMeta?.pipeline || null;
  if (hasExplicitAllowUnreviewedPlan(sessionOrch)) {
    return normalizeOrchestrationConfig(sessionOrch).allowUnreviewedPlan;
  }
  if (hasExplicitAllowUnreviewedPlan(sessionMeta)) {
    return normalizeOrchestrationConfig(sessionMeta).allowUnreviewedPlan;
  }
  return false;
}

function buildVerdictRetryPrompt({ priorOutput = '', reviewPrompt = '', hasResumeSession = false } = {}) {
  const lines = [
    'Your previous review response did not contain a parseable verdict (`VERDICT: APPROVE` or `VERDICT: CHANGES_REQUESTED`).',
    'Stay strictly READ-ONLY. Start your response on line 1 with an explicit verdict line:',
    '`VERDICT: APPROVE` or `VERDICT: CHANGES_REQUESTED`',
    'Follow immediately with your concise bulleted findings.',
  ];
  if (!hasResumeSession) {
    const trimmedPrior = String(priorOutput || '').trim();
    const trimmedReviewPrompt = String(reviewPrompt || '').trim();
    if (trimmedPrior) {
      lines.push(
        '',
        '### Your Prior Unparsed Review Output',
        truncateHeadTail(trimmedPrior, 8000)
      );
    }
    if (trimmedReviewPrompt) {
      lines.push(
        '',
        '### Original Review Context',
        truncateHeadTail(trimmedReviewPrompt, 12000)
      );
    }
  }
  return lines.join('\n');
}

function mergeOrchestrationLayers(...layers) {
  let merged = normalizeOrchestrationConfig({});
  for (const raw of layers) {
    if (!raw || typeof raw !== 'object') continue;
    const norm = normalizeOrchestrationConfig(raw);
    const hasEngine = raw.engine !== undefined && raw.engine !== '';
    const hasCycles = raw.maxReviewCycles !== undefined || raw.max_review_cycles !== undefined;
    const hasAllowUnreviewed = hasExplicitAllowUnreviewedPlan(raw);
    const explicitProfile = normalizePipelineProfile(
      raw.pipelineProfile ?? raw.pipeline_profile,
      ''
    );
    const rawStages = raw.stages && typeof raw.stages === 'object' ? raw.stages : {};

    let nextExplore = mergeStageLayer(merged.stages.explore, rawStages.explore || raw.explore);
    nextExplore = mergeStageLayer(nextExplore, rawStages.plan || raw.plan);

    merged = {
      engine: hasEngine ? norm.engine : merged.engine,
      pipelineProfile: explicitProfile || merged.pipelineProfile,
      maxReviewCycles: hasCycles ? norm.maxReviewCycles : merged.maxReviewCycles,
      allowUnreviewedPlan: hasAllowUnreviewed
        ? norm.allowUnreviewedPlan
        : merged.allowUnreviewedPlan,
      stages: {
        explore: nextExplore,
        implement: mergeStageLayer(merged.stages.implement, rawStages.implement || raw.implement),
        review: mergeStageLayer(merged.stages.review, rawStages.review || raw.review),
        qa: mergeStageLayer(merged.stages.qa, rawStages.qa || raw.qa),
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
  const sessionMeta =
    session?.metadata && typeof session.metadata === 'object' ? session.metadata : null;
  const sessionOrch = sessionMeta?.orchestration || sessionMeta?.pipeline || null;
  const sessionTopLevelAllowLayer =
    sessionMeta && hasExplicitAllowUnreviewedPlan(sessionMeta)
      ? {
          ...(sessionMeta.allowUnreviewedPlan !== undefined
            ? { allowUnreviewedPlan: sessionMeta.allowUnreviewedPlan }
            : {}),
          ...(sessionMeta.allow_unreviewed_plan !== undefined
            ? { allow_unreviewed_plan: sessionMeta.allow_unreviewed_plan }
            : {}),
        }
      : null;
  const workspaceOrch = harnessSettings?.orchestration || null;
  const runnerOrch = config?.runner?.orchestration || null;

  const sessionProfile = normalizePipelineProfile(
    sessionMeta?.pipeline_profile ??
      sessionMeta?.pipelineProfile ??
      sessionOrch?.pipelineProfile ??
      sessionOrch?.pipeline_profile,
    ''
  );
  const workspaceProfile = normalizePipelineProfile(
    workspaceOrch?.pipelineProfile ?? workspaceOrch?.pipeline_profile,
    ''
  );
  const runnerProfile = normalizePipelineProfile(
    runnerOrch?.pipelineProfile ?? runnerOrch?.pipeline_profile,
    ''
  );
  const pipelineProfile =
    sessionProfile || workspaceProfile || runnerProfile || DEFAULT_PIPELINE_PROFILE;
  const profilePreset =
    pipelineProfile !== DEFAULT_PIPELINE_PROFILE || Boolean(sessionProfile)
      ? PIPELINE_PROFILE_PRESETS[pipelineProfile]
      : null;

  const merged = mergeOrchestrationLayers(
    runnerOrch,
    workspaceOrch,
    profilePreset,
    sessionTopLevelAllowLayer,
    sessionOrch
  );
  const rawSessionPlanStage = mergeRawStagePair(
    sessionOrch?.stages?.explore || sessionOrch?.explore,
    sessionOrch?.stages?.plan || sessionOrch?.plan
  );
  const skipProfile =
    (pipelineProfile === 'fast' && rawSessionPlanStage?.enabled === true) ||
    (pipelineProfile === 'thorough' && rawSessionPlanStage?.force === false)
      ? DEFAULT_PIPELINE_PROFILE
      : pipelineProfile;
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

  const planForce = Boolean(merged.stages.explore?.force);
  const planSkip = shouldSkipTicketPlanStage({
    profile: skipProfile,
    body: item?.body,
    recentMessages,
    forcePlan: planForce,
  });
  const exploreRaw = resolveStageTarget('explore', merged.stages.explore, {
    fallbackHarness: implement.harness,
    preferFastModel: true,
  });
  const exploreSkipped = Boolean(planSkip.skip);
  const explore = {
    ...exploreRaw,
    force: planForce,
    skipProfile,
    enabled: Boolean(exploreRaw.enabled && !exploreSkipped),
    skippedReason: exploreSkipped ? planSkip.reason : '',
  };

  // Stage 1 Plan defaults to the Implementer's primary harness/model (matching standalone action=plan),
  // while honoring stages.explore.enabled === false as an opt-out and stages.explore.force as a force-run override.
  const plan = {
    ...implement,
    stage: 'plan',
    force: planForce,
    skipProfile,
    enabled: Boolean(exploreRaw.enabled && !exploreSkipped),
    skippedReason: explore.skippedReason,
  };

  const useSessionHarnessFallback = session?.action === 'plan' || session?.action === 'work';
  const review = resolveStageTarget('review', merged.stages.review, {
    fallbackHarness: useSessionHarnessFallback ? sessionHarness : implement.harness,
    preferFastModel: true,
  });

  const qaSpec = merged.stages.qa || { enabled: true, harness: '', model: '' };
  let qa;
  if (qaSpec.enabled === false) {
    qa = {
      stage: 'qa',
      enabled: false,
      harness: '',
      requestedHarness: qaSpec.harness || '',
      model: '',
      reasoningEffort: '',
      transport: 'acp',
      command: '',
      adapter: null,
      fallbackReason: '',
      skippedReason: 'QA stage disabled in orchestration config',
    };
  } else {
    const qaResolution = resolveAcpQaTarget({
      requestedHarness: qaSpec.harness || '',
      requestedModel: qaSpec.model || '',
      registry,
      harnessDetectionCache,
      harnessOverrides,
      configuredDefaultHarness,
      effectiveModel,
      agentCommand,
      allowUninstalled,
      config,
      harnessSettings,
      modelSettings,
    });
    qa = qaResolution.available
      ? { ...qaResolution.target, enabled: true, skippedReason: '' }
      : {
          stage: 'qa',
          enabled: true,
          harness: '',
          requestedHarness: qaSpec.harness || '',
          model: '',
          reasoningEffort: '',
          transport: 'acp',
          command: '',
          adapter: null,
          fallbackReason: '',
          skippedReason: qaResolution.skippedReason,
        };
  }

  return {
    engine: merged.engine,
    pipelineProfile,
    maxReviewCycles: merged.maxReviewCycles,
    allowUnreviewedPlan: Boolean(merged.allowUnreviewedPlan),
    stages: {
      plan,
      explore,
      implement,
      review,
      qa,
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
  maxRecoveryRetries = DEFAULT_MAX_RECOVERY_RETRIES,
  sleepFn = defaultSleep,
  randomFn = Math.random,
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
  const effectiveMaxRecoveryRetries = parseNonNegativeNumber(
    maxRecoveryRetries,
    DEFAULT_MAX_RECOVERY_RETRIES,
    { integer: true }
  );
  const isEphemeralAsk = isEphemeralAskSession(session);
  const isFailureTriage = Boolean(session?.metadata?.is_failure_triage);
  const state = {
    stageRecords: [],
    totalUsage: null,
    totalTurns: 0,
    allDeniedActions: [],
    allDeniedPermissions: [],
    recoveryStages: [],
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
    retryStageKey = '',
    retryRole = '',
    planScope = '',
    onStageEvents = null,
    maxRecoveryRetriesOverride = null,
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
        retried: false,
        recoveryRetries: 0,
        recoveryMeta: null,
      };
    }

    if (target.fallbackReason) {
      logger.log(`${logPrefix} ${target.fallbackReason}`);
    }

    logger.log(
      `${logPrefix} Stage ${stageKey} (${role}) -> ${target.harness}/${target.transport}${target.model ? ` · ${target.model}` : ''}${stageSandbox ? ' [read-only]' : ''}`
    );

    const emitStageRunning = (key, stageRoleLabel) => {
      emitEvents([
        {
          type: 'subagent',
          subagentKey: key,
          role: stageRoleLabel,
          harness: target.harness,
          model: target.model || '',
          status: 'running',
          prompt: `${stageRoleLabel} running on ${target.harness}${target.model ? ` (${target.model})` : ''}${target.fallbackReason ? ` — ${target.fallbackReason}` : ''}`,
          postMessage: true,
        },
      ]);
    };

    let activeStageKey = stageKey;
    let activeRole = role;
    emitStageRunning(activeStageKey, activeRole);

    let currentAttemptDeniedPermissions = [];
    const stagePermissionHandler =
      typeof onPermissionRequest === 'function'
        ? async (reqInfo, opts) => {
            const decision = await onPermissionRequest(reqInfo, {
              ...(stageMeta && typeof stageMeta === 'object' ? stageMeta : {}),
              ...(opts || {}),
              stageSandbox,
              stageKey: activeStageKey,
            });
            recordDeniedPermission(currentAttemptDeniedPermissions, reqInfo, decision);
            return decision;
          }
        : undefined;

    const stageMcpServers =
      typeof buildStageMcpServers === 'function'
        ? buildStageMcpServers({ target, stageKey, role, stageMode, stageSandbox, stageMeta })
        : [];

    let attemptPrompt = prompt;
    let attemptResumeId = stageResumeId;
    let retriesUsed = 0;
    let lastRecoveryCategory = '';
    let lastBackoffMs = 0;
    let stageRecoveryMeta = null;
    let lastAttemptRes = null;
    let splitStageRecord = false;
    let res = null;

    while (true) {
      currentAttemptDeniedPermissions = [];
      const stageLogFile = path.join(logsDir, `${session.id}-${activeStageKey}.log`);
      let rawRes;
      try {
        rawRes = await target.adapter.runTurn({
          command: target.command,
          transport: target.transport,
          cwd,
          logFile: stageLogFile,
          env: {
            ...env,
            HANDOFF_ORCHESTRATE_STAGE: activeStageKey,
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
            if (typeof onStageEvents === 'function') {
              onStageEvents(evList);
            }
            // Tag streamed deltas with subagentKey so the UI distinguishes stage output cleanly
            const tagged = (Array.isArray(evList) ? evList : [])
              .map((ev) => {
                if (ev.type === 'delta' || ev.type === 'thought_delta') {
                  return {
                    ...ev,
                    subagentKey: activeStageKey,
                    senderName: `${activeRole} (${target.harness})`,
                  };
                }
                if (
                  ev.type === 'conversation_id' ||
                  ev.type === 'model_resolved' ||
                  ev.type === 'effort_resolved'
                ) {
                  if (primaryStageKeys.has(activeStageKey) && target.harness === sessionHarness) {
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
          error: err?.message || `Stage ${activeStageKey} threw an error`,
          response: '',
          stderr: '',
          durationMs: 0,
        };
      }

      const attemptRes = normalizeTurnResult(rawRes, target.harness);
      const rawDeniedPermissions = Array.isArray(rawRes?.deniedPermissions)
        ? rawRes.deniedPermissions
        : [];
      attemptRes.deniedPermissions =
        currentAttemptDeniedPermissions.length > 0 && rawDeniedPermissions.length > 0
          ? currentAttemptDeniedPermissions.concat(rawDeniedPermissions)
          : currentAttemptDeniedPermissions.length > 0
            ? currentAttemptDeniedPermissions
            : rawDeniedPermissions;
      lastAttemptRes = attemptRes;
      res = res
        ? mergeRecoveryAttemptResults(res, attemptRes, { reason: lastRecoveryCategory })
        : attemptRes;

      const stageMaxRecoveryRetries =
        maxRecoveryRetriesOverride !== null && maxRecoveryRetriesOverride !== undefined
          ? parseNonNegativeNumber(maxRecoveryRetriesOverride, 0, { integer: true })
          : effectiveMaxRecoveryRetries;
      const stageMaxStallRetries =
        maxRecoveryRetriesOverride !== null && maxRecoveryRetriesOverride !== undefined
          ? Math.min(effectiveMaxStallRetries, stageMaxRecoveryRetries)
          : effectiveMaxStallRetries;

      const cancelledNowCheck = Boolean(isCancelled());
      const classification = classifyTurnFailure({
        result: attemptRes,
        deniedPermissions: attemptRes.deniedPermissions,
        cancelled: cancelledNowCheck,
        isEphemeralAsk,
        action: session?.action || '',
        isFailureTriage,
        ignoreDeniedActions,
        harness: target.harness,
        model: target.model,
        randomFn,
      });
      const recoveryDecision = evaluateTurnRecovery({
        classification,
        retriesUsed,
        maxRecoveryRetries: stageMaxRecoveryRetries,
        maxStallRetries: stageMaxStallRetries,
      });

      if (!recoveryDecision.allowed) {
        const shouldFailOnExhaustion =
          !cancelledNowCheck && (classification.recoverable || Boolean(attemptRes.stalled));
        if (shouldFailOnExhaustion) {
          const failCategory = attemptRes.stalled ? 'idle_stall' : classification.category;
          const failErr = formatRecoveryFailureMessage({
            category: failCategory,
            result: attemptRes,
            deniedPermissions: res.deniedPermissions,
            retriesUsed,
            maxRetries:
              failCategory === 'idle_stall'
                ? Math.min(effectiveMaxRecoveryRetries, effectiveMaxStallRetries)
                : effectiveMaxRecoveryRetries,
            skipReason: recoveryDecision.reason,
            stageKey: activeStageKey,
            stageRole: activeRole,
            harness: target.harness,
          });
          res = {
            ...res,
            ok: false,
            code: res.code || 1,
            ...(attemptRes.stalled ? { stalled: true } : {}),
            error: failErr,
          };
          stageRecoveryMeta = buildRecoveryMeta({
            category: failCategory,
            retriesUsed,
            recovered: false,
            skipReason: recoveryDecision.reason,
            backoffMs: lastBackoffMs,
            deniedPermissions: res.deniedPermissions,
            stageKey: activeStageKey,
          });
          if (failCategory === 'transient_crash' || failCategory === 'policy_denied_abort') {
            const exhaustedEv = buildRecoveryExhaustedEvent({
              category: failCategory,
              retriesUsed,
              maxRetries: effectiveMaxRecoveryRetries,
              skipReason: recoveryDecision.reason,
              errorMessage: failErr,
              stageKey: activeStageKey,
              stageRole: activeRole,
              harness: target.harness,
              deniedPermissions: res.deniedPermissions,
            });
            logger.log(`${logPrefix} ${exhaustedEv.content}`);
            emitEvents([exhaustedEv]);
          }
        } else if (
          !cancelledNowCheck &&
          classification.category === 'human_rejected' &&
          !String(attemptRes.response || '').trim()
        ) {
          res = {
            ...res,
            ok: false,
            code: res.code || 1,
            response: '',
            error:
              res.error ||
              `Stage ${activeStageKey} (${target.harness}) aborted after interactive permission rejection by user.`,
          };
          stageRecoveryMeta = buildRecoveryMeta({
            category: 'human_rejected',
            retriesUsed,
            recovered: false,
            skipReason: 'human_rejected',
            backoffMs: lastBackoffMs,
            deniedPermissions: res.deniedPermissions,
            stageKey: activeStageKey,
          });
        } else if (retriesUsed > 0) {
          const didRecover = Boolean(
            res.ok &&
              String(attemptRes.response || '').trim() &&
              classification.category === 'none'
          );
          stageRecoveryMeta = buildRecoveryMeta({
            category: lastRecoveryCategory,
            retriesUsed,
            recovered: didRecover,
            skipReason: didRecover ? '' : classification.reason,
            backoffMs: lastBackoffMs,
            deniedPermissions: res.deniedPermissions,
            stageKey: activeStageKey,
          });
        }
        break;
      }

      retriesUsed += 1;
      lastRecoveryCategory = recoveryDecision.category;
      lastBackoffMs = recoveryDecision.backoffMs;
      const resumeExternalId = String(
        res.externalSessionId || attemptRes.externalSessionId || attemptResumeId || ''
      ).trim();

      if (retryStageKey && activeStageKey !== retryStageKey) {
        splitStageRecord = true;
        const attemptModel = attemptRes.model || target.model || '';
        const attemptEffort = attemptRes.reasoningEffort || target.reasoningEffort || '';
        state.stageRecords.push({
          stage: activeStageKey,
          role: activeRole,
          harness: target.harness,
          model: attemptModel,
          reasoningEffort: attemptEffort,
          transport: target.transport,
          status: 'retrying',
          durationMs: attemptRes.durationMs || 0,
          tokens: attemptRes.usage?.total_tokens || 0,
          externalSessionId: attemptRes.externalSessionId || '',
          fallbackReason: target.fallbackReason || '',
          recoveryCategory: recoveryDecision.category,
        });
        emitEvents([
          {
            type: 'subagent',
            subagentKey: activeStageKey,
            role: activeRole,
            harness: target.harness,
            model: attemptModel,
            status: 'retrying',
            conversationId: attemptRes.externalSessionId || '',
            externalSessionId: attemptRes.externalSessionId || '',
            summary: `Auto-recovering (${recoveryDecision.category}) via ${retryStageKey}`,
            usage: attemptRes.usage || null,
            durationMs: attemptRes.durationMs || 0,
            postMessage: false,
          },
        ]);
        activeStageKey = retryStageKey;
        activeRole = retryRole || `${role} (Retry)`;
        emitStageRunning(activeStageKey, activeRole);
      }

      const statusEv = buildRecoveryStatusEvent({
        category: recoveryDecision.category,
        attempt: retriesUsed,
        maxRetries: recoveryDecision.maxRetries,
        backoffMs: recoveryDecision.backoffMs,
        result: attemptRes,
        deniedPermissions: res.deniedPermissions,
        externalSessionId: resumeExternalId,
        stageKey: activeStageKey,
        stageRole: role,
        harness: target.harness,
      });
      logger.log(`${logPrefix} ${statusEv.content}`);
      emitEvents([statusEv]);

      if (recoveryDecision.backoffMs > 0) {
        if (isCancelled()) break;
        await sleepFn(recoveryDecision.backoffMs, isCancelled);
        if (isCancelled()) break;
      }

      attemptResumeId = resumeExternalId;
      attemptPrompt = buildGuidedRecoveryPrompt({
        category: recoveryDecision.category,
        itemId: item?.id || session?.item_id || '',
        stageKey,
        stageRole: role,
        readOnly: Boolean(stageSandbox || String(stageMode || '').toLowerCase() === 'plan'),
        planScope,
        hasResumeSession: Boolean(resumeExternalId),
        originalPrompt: prompt,
        result: attemptRes,
        deniedPermissions: res.deniedPermissions,
        deniedActions: res.deniedActions,
      });
    }

    state.totalUsage = mergeUsage(state.totalUsage, res.usage);
    state.totalTurns += Number(res.numTurns || 0);
    if (!ignoreDeniedActions && Array.isArray(res.deniedActions) && res.deniedActions.length > 0) {
      state.allDeniedActions = state.allDeniedActions.concat(res.deniedActions);
    }
    const mergedDeniedPermissions = Array.isArray(res.deniedPermissions)
      ? res.deniedPermissions
      : [];
    if (mergedDeniedPermissions.length > 0) {
      state.allDeniedPermissions = state.allDeniedPermissions.concat(mergedDeniedPermissions);
    }
    if (stageRecoveryMeta) {
      state.recoveryStages.push(stageRecoveryMeta);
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
        ? `Stage ${activeStageKey} (${target.harness}) returned empty output (stopReason=${res.stopReason || 'end_turn'}). Possible cause: blocked/denied tool call or interrupted ACP turn.`
        : '');

    const stageStatus = cancelledNow
      ? 'cancelled'
      : stageQuota || !res.ok || emptyRequiredResponse
        ? 'failed'
        : 'completed';

    const resolvedStageModel = res.model || target.model || '';
    const resolvedStageEffort = res.reasoningEffort || target.reasoningEffort || '';
    const recordDurationMs = splitStageRecord
      ? lastAttemptRes?.durationMs || 0
      : res.durationMs || 0;
    const recordTokens = splitStageRecord
      ? lastAttemptRes?.usage?.total_tokens || 0
      : res.usage?.total_tokens || 0;
    const stallRetriesCount = Number(res.stallRetries || 0);

    state.stageRecords.push({
      stage: activeStageKey,
      role: activeRole,
      harness: target.harness,
      model: resolvedStageModel,
      reasoningEffort: resolvedStageEffort,
      transport: target.transport,
      status: stageStatus,
      durationMs: recordDurationMs,
      tokens: recordTokens,
      externalSessionId: res.externalSessionId || '',
      fallbackReason: target.fallbackReason || '',
      ...(stallRetriesCount > 0 ? { stallRetries: stallRetriesCount } : {}),
      ...(retriesUsed > 0 ? { recoveryRetries: retriesUsed } : {}),
      ...(stageRecoveryMeta ? { recoveryCategory: stageRecoveryMeta.category } : {}),
      ...(res.stalled ? { stalled: true } : {}),
    });

    emitEvents([
      {
        type: 'subagent',
        subagentKey: activeStageKey,
        role: activeRole,
        harness: target.harness,
        model: resolvedStageModel,
        status: stageStatus,
        conversationId: res.externalSessionId || '',
        externalSessionId: res.externalSessionId || '',
        summary: (res.response || effectiveError || '').slice(0, 1200),
        usage: splitStageRecord ? lastAttemptRes?.usage || null : res.usage || null,
        durationMs: recordDurationMs,
        postMessage: Boolean(res.response || effectiveError),
      },
    ]);

    return {
      ...res,
      ok: Boolean(res.ok && !emptyRequiredResponse),
      code: emptyRequiredResponse ? res.code || 1 : res.code,
      error: effectiveError,
      deniedPermissions: mergedDeniedPermissions,
      stageStatus,
      stageQuota,
      retried: retriesUsed > 0,
      recoveryRetries: retriesUsed,
      recoveryMeta: stageRecoveryMeta,
    };
  };

  return { state, runStage };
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
  let clarify = null;
  let clarifyForceRetried = false;

  const effectivePlanPrompt = planPrompt || session?.user_message || item?.body || '';
  const planRes = await runStage({
    stageKey: 'stage-plan',
    role: isAgentPlan ? 'Deep Researcher & Planner' : 'Planner',
    retryStageKey: 'stage-plan-retry',
    retryRole: isAgentPlan ? 'Deep Researcher & Planner (Retry)' : 'Planner (Retry)',
    planScope: effectivePlanScope,
    target: plannerTarget,
    prompt: effectivePlanPrompt,
    stageMode: effectiveStageMode,
    stageSandbox: effectiveStageSandbox,
    stageResumeId: resumeChatId,
    stageAddDir: addDir,
    stageAddDirs: addDirs,
    requireNonEmptyResponse: true,
  });

  stage1Plan = (planRes.response || '').trim();
  finalPlanText = stage1Plan;
  plannerExternalSessionId = planRes.externalSessionId || '';
  lastExitCode = planRes.code;
  lastError = planRes.error || '';
  lastStderr = planRes.stderr || '';

  const hasDenied = Boolean(planRes.deniedActions && planRes.deniedActions.length > 0);

  if (
    isCancelled() ||
    planRes.stageQuota ||
    !planRes.ok ||
    !stage1Plan ||
    hasDenied
  ) {
    if (!isCancelled() && !planRes.stageQuota && !hasDenied) {
      if (!lastError) {
        const harnessLabel = plannerTarget?.harness || 'unknown';
        const stopLabel = planRes.stopReason || 'end_turn';
        lastError = planRes.retried
          ? `Stage 1 Planner (${harnessLabel}) returned empty output after 1 recovery retry turn (stopReason=${stopLabel}). Possible cause: blocked/denied tool call or interrupted ACP turn.`
          : `Stage 1 Planner (${harnessLabel}) failed to produce a plan (stopReason=${stopLabel}, exit code ${lastExitCode || 1}).`;
      }
      lastExitCode = lastExitCode || 1;
    }
    return {
      ok: false,
      planRes,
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
      clarify: null,
      clarifyForceRetried,
    };
  }

  let activePlanDeniedActions = Array.isArray(planRes.deniedActions) ? planRes.deniedActions : [];
  let activePlanDeniedPermissions = Array.isArray(planRes.deniedPermissions)
    ? planRes.deniedPermissions
    : [];

  // Adaptive Clarify detection for Workspace/Project Agent Research & Plan sessions
  if (isAgentPlan && !isCancelled()) {
    const sessionMeta =
      session?.metadata && typeof session.metadata === 'object' ? session.metadata : {};
    const clarifyRound = Math.max(1, Math.floor(Number(sessionMeta.clarify_round || 1) || 1));
    const forcePlan =
      Boolean(sessionMeta.clarify_force_plan) || clarifyRound >= MAX_ROUNDS_SAFETY;
    const clarifyOriginalRequest = String(
      sessionMeta.clarify_original_request || session?.user_message || item?.body || ''
    ).trim();
    const clarifyPriorQa = String(sessionMeta.clarify_prior_qa || '').trim();
    const parsedClarify = detectAndParseClarify(stage1Plan, { round: clarifyRound });

    if (parsedClarify?.detected && !forcePlan && parsedClarify.valid && parsedClarify.spec) {
      clarify = {
        round: parsedClarify.round,
        spec: parsedClarify.spec,
        originalRequest: clarifyOriginalRequest,
        priorQa: clarifyPriorQa,
        fallback: Boolean(parsedClarify.fallback),
        warnings: parsedClarify.warnings || [],
      };
      return {
        ok: true,
        planRes,
        stage1Plan,
        finalPlanText: stage1Plan,
        plannerExternalSessionId,
        lastExitCode: 0,
        lastError: '',
        lastStderr: '',
        planReviewOutput: '',
        planReviewVerdict: 'SKIPPED',
        reviewAttempted: false,
        revised: false,
        reviewSkippedReason: '',
        revisionSkippedReason: '',
        clarify,
        clarifyForceRetried,
      };
    }

    if (parsedClarify?.detected && (forcePlan || !parsedClarify.valid)) {
      clarifyForceRetried = true;
      const forceReason = !parsedClarify.valid
        ? 'Clarification questions were rejected because in-band clarify cards cannot solicit secrets/credentials or empty prompts.'
        : Boolean(sessionMeta.clarify_force_plan)
          ? 'The user selected "Proceed to Plan Now" (clarify_force_plan=true).'
          : `Clarification round safety ceiling (${MAX_ROUNDS_SAFETY}) was reached.`;
      logger.log(
        `${logPrefix} Stage 1 emitted NEEDS CLARIFICATION for ${item.id} while forced-plan active (${forceReason}); running 1 recovery retry.`
      );
      const forcePrompt = [
        `${forceReason} Do NOT emit \`NEEDS CLARIFICATION:\` or another \`clarify\` block.`,
        'Emit the complete Markdown Research & Plan now using all context and user clarifications provided so far.',
        'For any remaining unresolved choices, make sensible explicit defaults and record them as `UNRESOLVED-DEFAULTED` rows in the Section 0 Decision Ledger.',
        '',
        'Task context:',
        effectivePlanPrompt,
      ].join('\n');
      const forceRes = await runStage({
        stageKey: 'stage-plan-force',
        role: 'Deep Researcher & Planner (Forced Plan)',
        retryStageKey: 'stage-plan-force-retry',
        retryRole: 'Deep Researcher & Planner (Forced Plan Retry)',
        planScope: effectivePlanScope,
        target: plannerTarget,
        prompt: forcePrompt,
        stageMode: effectiveStageMode,
        stageSandbox: effectiveStageSandbox,
        stageResumeId: plannerExternalSessionId,
        stageAddDir: addDir,
        stageAddDirs: addDirs,
        requireNonEmptyResponse: true,
      });

      if (isCancelled()) {
        return {
          ok: false,
          planRes,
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
          clarify: null,
          clarifyForceRetried,
        };
      }

      const forcedText = (forceRes.response || '').trim();
      if (forceRes.ok && !forceRes.stageQuota && forcedText) {
        stage1Plan = forcedText;
        finalPlanText = forcedText;
        activePlanDeniedActions = Array.isArray(forceRes.deniedActions) ? forceRes.deniedActions : [];
        activePlanDeniedPermissions = Array.isArray(forceRes.deniedPermissions)
          ? forceRes.deniedPermissions
          : [];
        if (forceRes.externalSessionId) {
          plannerExternalSessionId = forceRes.externalSessionId;
        }
      } else {
        logger.log(
          `${logPrefix} Forced-plan recovery retry did not yield replacement output for ${item.id}; continuing with Stage 1 output.`
        );
      }
    }
  }

  // Blocker/Split pause short-circuit strictly BEFORE validatePlanContract() and stage-plan-review
  if (NEEDS_APPROVAL_OR_SPLIT_RE.test(stage1Plan)) {
    return {
      ok: true,
      planRes,
      stage1Plan,
      finalPlanText: stage1Plan,
      plannerExternalSessionId,
      lastExitCode: 0,
      lastError: '',
      lastStderr: '',
      planReviewOutput: '',
      planReviewVerdict: 'SKIPPED',
      reviewAttempted: false,
      revised: false,
      reviewSkippedReason: '',
      revisionSkippedReason: '',
      clarify: null,
      clarifyForceRetried,
    };
  }

  // G1: Enforce plan contract unconditionally (even when stages.review.enabled === false)
  let contractValidation = validatePlanContract({
    text: stage1Plan,
    planScope: effectivePlanScope,
    deniedActions: activePlanDeniedActions,
    deniedPermissions: activePlanDeniedPermissions,
  });
  if (!contractValidation.ok && !isCancelled()) {
    logger.log(
      `${logPrefix} Stage 1 plan for ${item.id} failed contract validation (${contractValidation.reasons.join(' ')}); running 1 recovery retry.`
    );
    const contractRetryPrompt = buildPlanContractRetryPrompt({
      originalPrompt: effectivePlanPrompt,
      planScope: effectivePlanScope,
      validation: contractValidation,
    });
    const contractRetryRes = await runStage({
      stageKey: 'stage-plan-contract-retry',
      role: isAgentPlan
        ? 'Deep Researcher & Planner (Contract Retry)'
        : 'Planner (Contract Retry)',
      planScope: effectivePlanScope,
      target: plannerTarget,
      prompt: contractRetryPrompt,
      stageMode: effectiveStageMode,
      stageSandbox: effectiveStageSandbox,
      stageResumeId: plannerExternalSessionId,
      stageAddDir: addDir,
      stageAddDirs: addDirs,
      requireNonEmptyResponse: true,
      maxRecoveryRetriesOverride: 0,
    });

    if (isCancelled() || contractRetryRes.stageQuota) {
      return {
        ok: false,
        planRes,
        stage1Plan,
        finalPlanText: '',
        plannerExternalSessionId,
        lastExitCode: contractRetryRes.code || 1,
        lastError: contractRetryRes.error || contractRetryRes.stageQuota?.message || '',
        lastStderr: contractRetryRes.stderr || '',
        planReviewOutput,
        planReviewVerdict,
        reviewAttempted,
        revised,
        reviewSkippedReason,
        revisionSkippedReason,
        clarify: null,
        clarifyForceRetried,
      };
    }

    const retryPlanText = (contractRetryRes.response || '').trim();
    if (contractRetryRes.externalSessionId) {
      plannerExternalSessionId = contractRetryRes.externalSessionId;
    }

    // If recovery retry explicitly emitted a blocker/split pause, honor it cleanly
    if (contractRetryRes.ok && retryPlanText && NEEDS_APPROVAL_OR_SPLIT_RE.test(retryPlanText)) {
      stage1Plan = retryPlanText;
      finalPlanText = retryPlanText;
      return {
        ok: true,
        planRes,
        stage1Plan,
        finalPlanText: stage1Plan,
        plannerExternalSessionId,
        lastExitCode: 0,
        lastError: '',
        lastStderr: '',
        planReviewOutput: '',
        planReviewVerdict: 'SKIPPED',
        reviewAttempted: false,
        revised: false,
        reviewSkippedReason: '',
        revisionSkippedReason: '',
        clarify: null,
        clarifyForceRetried,
      };
    }

    const retryDeniedActions = Array.isArray(contractRetryRes.deniedActions)
      ? contractRetryRes.deniedActions
      : [];
    const retryDeniedPermissions = Array.isArray(contractRetryRes.deniedPermissions)
      ? contractRetryRes.deniedPermissions
      : [];
    const retryValidation = contractRetryRes.ok
      ? validatePlanContract({
          text: retryPlanText,
          planScope: effectivePlanScope,
          deniedActions: retryDeniedActions,
          deniedPermissions: retryDeniedPermissions,
        })
      : {
          ok: false,
          reasons: [
            contractRetryRes.error ||
              `Stage 1 contract retry failed with exit code ${contractRetryRes.code || 1}.`,
          ],
          missingSections: contractValidation.missingSections,
          deniedCount: retryDeniedActions.length + retryDeniedPermissions.length,
        };

    if (!retryValidation.ok) {
      const failureSummary = retryValidation.reasons.join(' ');
      return {
        ok: false,
        planRes,
        stage1Plan,
        finalPlanText: '',
        plannerExternalSessionId,
        lastExitCode: contractRetryRes.code || 1,
        lastError: `Stage 1 plan failed contract validation after 1 recovery retry: ${failureSummary}`,
        lastStderr: contractRetryRes.stderr || lastStderr,
        planReviewOutput,
        planReviewVerdict,
        reviewAttempted,
        revised,
        reviewSkippedReason,
        revisionSkippedReason,
        clarify: null,
        clarifyForceRetried,
      };
    }

    stage1Plan = retryPlanText;
    finalPlanText = retryPlanText;
    contractValidation = retryValidation;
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
    const reviewRes = await runStage({
      stageKey: 'stage-plan-review',
      role: 'Independent Plan Reviewer',
      retryStageKey: 'stage-plan-review-retry',
      retryRole: 'Independent Plan Reviewer (Retry)',
      planScope: effectivePlanScope,
      target: reviewTarget,
      prompt: reviewPrompt,
      stageMode: 'plan',
      stageSandbox: true,
      stageResumeId: '',
      stageAddDir: addDir,
      stageAddDirs: addDirs,
      suppressQuotaPropagation: true,
      ignoreDeniedActions: true,
      requireNonEmptyResponse: true,
    });
    const reviewerText = (reviewRes.response || '').trim();
    const reviewDeniedSummary = formatDeniedSummary(collectDeniedEntries(reviewRes));

    if (isCancelled()) {
      return {
        ok: false,
        planRes,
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
        clarify: null,
        clarifyForceRetried,
      };
    }

    if (reviewRes.stageQuota || !reviewRes.ok || !reviewerText) {
      planReviewVerdict = 'UNREVIEWED';
      reviewSkippedReason = formatSkippedDiagnosticReason({
        res: reviewRes,
        text: reviewerText,
        retried: Boolean(reviewRes.retried),
        deniedSummary: reviewDeniedSummary,
        emptyLabel: 'empty reviewer output',
      });
      logger.log(
        `${logPrefix} Plan Reviewer unavailable for ${item.id} (${reviewSkippedReason}); marking plan UNREVIEWED.`
      );
      return {
        ok: true,
        planRes,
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
        clarify: null,
        clarifyForceRetried,
      };
    }

    planReviewOutput = reviewerText;
    planReviewVerdict = parseReviewVerdict(planReviewOutput);

    if (planReviewVerdict === 'UNKNOWN' && !isCancelled()) {
      const verdictRetryPrompt = buildVerdictRetryPrompt({
        priorOutput: planReviewOutput,
        reviewPrompt,
        hasResumeSession: Boolean(reviewRes.externalSessionId),
      });
      const verdictRetryRes = await runStage({
        stageKey: 'stage-plan-review-verdict-retry',
        role: 'Independent Plan Reviewer (Verdict Retry)',
        planScope: effectivePlanScope,
        target: reviewTarget,
        prompt: verdictRetryPrompt,
        stageMode: 'plan',
        stageSandbox: true,
        stageResumeId: reviewRes.externalSessionId || '',
        stageAddDir: addDir,
        stageAddDirs: addDirs,
        suppressQuotaPropagation: true,
        ignoreDeniedActions: true,
        requireNonEmptyResponse: true,
        maxRecoveryRetriesOverride: 0,
      });

      if (isCancelled()) {
        return {
          ok: false,
          planRes,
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
          clarify: null,
          clarifyForceRetried,
        };
      }

      const retryText = (verdictRetryRes.response || '').trim();
      const retryDeniedSummary = formatDeniedSummary(collectDeniedEntries(verdictRetryRes));
      if (verdictRetryRes.ok && !verdictRetryRes.stageQuota && retryText) {
        const retryVerdict = parseReviewVerdict(retryText);
        if (retryVerdict !== 'UNKNOWN') {
          planReviewOutput = retryText;
          planReviewVerdict = retryVerdict;
        } else {
          planReviewVerdict = 'UNREVIEWED';
          reviewSkippedReason =
            'plan reviewer returned unparseable verdict (UNKNOWN) after 1 retry';
        }
      } else {
        planReviewVerdict = 'UNREVIEWED';
        reviewSkippedReason = formatSkippedDiagnosticReason({
          res: verdictRetryRes,
          text: retryText,
          retried: true,
          deniedSummary: retryDeniedSummary,
          emptyLabel: 'empty verdict retry output',
        });
      }
    }

    // Optional 1-cycle Plan Revision (resumes Stage 1 session) + 1x Post-Revision Re-Review (G4)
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
      const revRes = await runStage({
        stageKey: 'stage-plan-revise',
        role: 'Plan Reviser',
        retryStageKey: 'stage-plan-revise-retry',
        retryRole: 'Plan Reviser (Retry)',
        planScope: effectivePlanScope,
        target: plannerTarget,
        prompt: revisionPrompt,
        stageMode: effectiveStageMode,
        stageSandbox: effectiveStageSandbox,
        stageResumeId: plannerExternalSessionId,
        stageAddDir: addDir,
        stageAddDirs: addDirs,
        suppressQuotaPropagation: true,
        ignoreDeniedActions: true,
        requireNonEmptyResponse: true,
      });
      const revisedText = (revRes.response || '').trim();
      const revDeniedSummary = formatDeniedSummary(collectDeniedEntries(revRes));

      if (isCancelled()) {
        return {
          ok: false,
          planRes,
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
          clarify: null,
          clarifyForceRetried,
        };
      }

      if (revRes.ok && !revRes.stageQuota && revisedText) {
        finalPlanText = revisedText;
        revised = true;
        if (revRes.externalSessionId) {
          plannerExternalSessionId = revRes.externalSessionId;
        }

        // G4: Run 1x fresh read-only post-revision plan re-review (never triggers a 2nd revision)
        if (!isCancelled()) {
          const reReviewPrompt = buildPlanReviewStagePrompt({
            item,
            project,
            session,
            proposedPlan: finalPlanText,
            planScope: effectivePlanScope,
          });
          const reReviewRes = await runStage({
            stageKey: 'stage-plan-review-2',
            role: 'Independent Plan Reviewer (Post-Revision)',
            retryStageKey: 'stage-plan-review-2-retry',
            retryRole: 'Independent Plan Reviewer (Post-Revision Retry)',
            planScope: effectivePlanScope,
            target: reviewTarget,
            prompt: reReviewPrompt,
            stageMode: 'plan',
            stageSandbox: true,
            stageResumeId: '',
            stageAddDir: addDir,
            stageAddDirs: addDirs,
            suppressQuotaPropagation: true,
            ignoreDeniedActions: true,
            requireNonEmptyResponse: true,
          });

          if (isCancelled()) {
            return {
              ok: false,
              planRes,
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
              clarify: null,
              clarifyForceRetried,
            };
          }

          const reReviewText = (reReviewRes.response || '').trim();
          const reReviewDeniedSummary = formatDeniedSummary(collectDeniedEntries(reReviewRes));
          if (reReviewRes.stageQuota || !reReviewRes.ok || !reReviewText) {
            planReviewVerdict = 'UNREVIEWED';
            reviewSkippedReason = formatSkippedDiagnosticReason({
              res: reReviewRes,
              text: reReviewText,
              retried: Boolean(reReviewRes.retried),
              deniedSummary: reReviewDeniedSummary,
              emptyLabel: 'empty post-revision reviewer output',
            });
          } else {
            planReviewOutput = reReviewText;
            planReviewVerdict = parseReviewVerdict(planReviewOutput);

            if (planReviewVerdict === 'UNKNOWN' && !isCancelled()) {
              const reVerdictRetryPrompt = buildVerdictRetryPrompt({
                priorOutput: planReviewOutput,
                reviewPrompt: reReviewPrompt,
                hasResumeSession: Boolean(reReviewRes.externalSessionId),
              });
              const reVerdictRetryRes = await runStage({
                stageKey: 'stage-plan-review-2-verdict-retry',
                role: 'Independent Plan Reviewer (Post-Revision Verdict Retry)',
                planScope: effectivePlanScope,
                target: reviewTarget,
                prompt: reVerdictRetryPrompt,
                stageMode: 'plan',
                stageSandbox: true,
                stageResumeId: reReviewRes.externalSessionId || '',
                stageAddDir: addDir,
                stageAddDirs: addDirs,
                suppressQuotaPropagation: true,
                ignoreDeniedActions: true,
                requireNonEmptyResponse: true,
                maxRecoveryRetriesOverride: 0,
              });

              if (isCancelled()) {
                return {
                  ok: false,
                  planRes,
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
                  clarify: null,
                  clarifyForceRetried,
                };
              }

              const reRetryText = (reVerdictRetryRes.response || '').trim();
              const reRetryDeniedSummary = formatDeniedSummary(
                collectDeniedEntries(reVerdictRetryRes)
              );
              if (reVerdictRetryRes.ok && !reVerdictRetryRes.stageQuota && reRetryText) {
                const reRetryVerdict = parseReviewVerdict(reRetryText);
                if (reRetryVerdict !== 'UNKNOWN') {
                  planReviewOutput = reRetryText;
                  planReviewVerdict = reRetryVerdict;
                } else {
                  planReviewVerdict = 'UNREVIEWED';
                  reviewSkippedReason =
                    'post-revision plan reviewer returned unparseable verdict (UNKNOWN) after 1 retry';
                }
              } else {
                planReviewVerdict = 'UNREVIEWED';
                reviewSkippedReason = formatSkippedDiagnosticReason({
                  res: reVerdictRetryRes,
                  text: reRetryText,
                  retried: true,
                  deniedSummary: reRetryDeniedSummary,
                  emptyLabel: 'empty post-revision verdict retry output',
                });
              }
            }
          }
        }
      } else {
        revisionSkippedReason = formatSkippedDiagnosticReason({
          res: revRes,
          text: revisedText,
          retried: Boolean(revRes.retried),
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
    planRes,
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
    clarify,
    clarifyForceRetried,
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
  if (verdict === 'UNREVIEWED') {
    const reasonText = reviewSkippedReason ? ` (${reviewSkippedReason})` : '';
    return `> **Plan Review (\`UNREVIEWED\`):** Warning — independent plan review on \`${reviewerLabel}\` could not complete${reasonText}; this plan is **UNREVIEWED**.`;
  }
  if (verdict === 'SKIPPED') {
    const reasonText = reviewSkippedReason ? ` (${reviewSkippedReason})` : '';
    return `> **Plan Review (\`SKIPPED\`):** Independent plan review on \`${reviewerLabel}\` was skipped${reasonText}; delivering Stage 1 plan.`;
  }
  if (verdict === 'APPROVE' && revised) {
    return `> **Plan Review (\`APPROVE\` after revision):** Verified read-only by \`${reviewerLabel}\` after 1-cycle plan revision.`;
  }
  if (verdict === 'APPROVE') {
    return `> **Plan Review (\`APPROVE\`):** Verified read-only by \`${reviewerLabel}\`. No blocking design issues found.`;
  }
  if (verdict === 'CHANGES_REQUESTED' && revised) {
    return `> **Plan Review (\`CHANGES_REQUESTED\` after revision):** Post-revision re-review by \`${reviewerLabel}\` still noted remaining items after 1 revision cycle.`;
  }
  if (verdict === 'CHANGES_REQUESTED') {
    const reasonText = revisionSkippedReason ? ` (${revisionSkippedReason})` : '';
    return `> **Plan Review (\`CHANGES_REQUESTED\` — Revision Skipped):** Reviewed read-only by \`${reviewerLabel}\`; revision could not complete${reasonText}; delivering Stage 1 plan.`;
  }
  return `> **Plan Review (\`${verdict || 'UNKNOWN'}\`):** Reviewed read-only by \`${reviewerLabel}\`.`;
}

function appendWorkerWorktreeContext(
  basePrompt,
  { item, session, activeSiblings = [], cliPath = '' } = {}
) {
  let out = String(basePrompt || '');
  if (item?.type === ITEM_AGENT_TYPE) return out;
  const resolvedCli = String(cliPath || '').trim() || 'bin/handoff.js';
  const cliRef = /\s/.test(resolvedCli) ? `"${resolvedCli}"` : resolvedCli;

  const siblingsText = formatActiveSiblingsBlock(activeSiblings, {
    projectSlug: item?.project,
    cliRef,
  });
  if (siblingsText && !out.includes('## Active Parallel Siblings')) {
    out = out ? `${out}\n\n${siblingsText}` : siblingsText;
  }

  const guardText = formatWorktreeBranchGuard(session);
  if (guardText && !out.includes('## Worktree Branch Guard')) {
    out = out ? `${out}\n\n${guardText}` : guardText;
  }

  return out;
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
  activeSiblings = [],
  cliPath = '',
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
  maxRecoveryRetries = DEFAULT_MAX_RECOVERY_RETRIES,
  sleepFn = defaultSleep,
  randomFn = Math.random,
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
    maxRecoveryRetries,
    sleepFn,
    randomFn,
    sessionHarness,
    primaryStageKeys: new Set([
      'stage-plan',
      'stage-plan-retry',
      'stage-plan-contract-retry',
      'stage-plan-force',
      'stage-plan-force-retry',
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

  const effectivePlanPrompt = isAgentPlan
    ? planPrompt
    : appendWorkerWorktreeContext(planPrompt, { item, session, activeSiblings, cliPath });

  const planRun = await executePlanAndReviewStages({
    runStage,
    plannerTarget: resolvedPlanner,
    reviewTarget: resolvedReview,
    planPrompt: effectivePlanPrompt,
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
      .find((s) => s.stage.startsWith('stage-plan-review') && s.model) ||
    [...state.stageRecords]
      .reverse()
      .find((s) => s.stage.startsWith('stage-plan-review')) ||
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
            s.stage === 'stage-plan-contract-retry' ||
            s.stage === 'stage-plan-force' ||
            s.stage === 'stage-plan-force-retry' ||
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
    deniedPermissions: state.allDeniedPermissions,
    ...(state.recoveryStages.length > 0
      ? { recoveryMeta: state.recoveryStages[state.recoveryStages.length - 1] }
      : {}),
    quotaAlert: state.quotaAlert,
    quotaHarness: state.quotaHarness || sessionHarness,
    orchestrationMeta: {
      engine: 'runner',
      mode: 'plan_review',
      planScope: effectivePlanScope,
      reviewerVerdict: planRun.planReviewVerdict,
      unreviewedPlan: planRun.planReviewVerdict === 'UNREVIEWED',
      revised: planRun.revised,
      ...(planRun.clarify ? { clarify: planRun.clarify } : {}),
      ...(planRun.clarifyForceRetried ? { clarifyForcePlanRetried: true } : {}),
      ...(planRun.reviewSkippedReason ? { reviewSkippedReason: planRun.reviewSkippedReason } : {}),
      ...(planRun.revisionSkippedReason
        ? { revisionSkippedReason: planRun.revisionSkippedReason }
        : {}),
      ...(state.recoveryStages.length > 0
        ? {
            recovery: {
              retries: state.recoveryStages.reduce((sum, s) => sum + Number(s.retries || 0), 0),
              stages: state.recoveryStages,
            },
          }
        : {}),
      stages: state.stageRecords,
    },
  };
}

/**
 * Run the Runner-Executed Verification Gate (FEAT-114) and trigger at most 1 bounded
 * fix turn (`stage-verify-fix-1`) when a target-branch verification check fails.
 */
async function executeVerificationGateWithFix({
  stageKey = 'stage-verify',
  recheckStageKey = 'stage-verify-recheck',
  verificationGateEnabled = true,
  runVerificationGateFn = runVerificationGate,
  verificationState,
  cwd,
  targetBranch,
  item,
  project,
  session,
  cliPath,
  mode = 'auto',
  sandbox = false,
  addDir = '',
  addDirs = [],
  implementTarget,
  sessionHarness,
  getImplementSessionId,
  setImplementSessionId,
  runStage,
  state,
  isCancelled,
  logger = console,
  logPrefix = '[runner][orchestrate]',
  localOnly = true,
}) {
  if (isCancelled()) return { stopped: true, reason: 'cancelled' };

  if (!verificationGateEnabled) {
    if (!verificationState.skippedLogged) {
      verificationState.skippedLogged = true;
      const skippedReason =
        'Verification gate disabled by security profile or configuration (verificationGate=false).';
      verificationState.lastResult = {
        status: 'skipped',
        ok: true,
        passed: false,
        skipped: true,
        skippedReason,
        targetBranch,
        manifestRef: '',
        durationMs: 0,
        results: [],
        matchedAcceptanceIds: [],
        unmatchedAcceptanceIds: [],
        evidenceMarkdown: '',
      };
      logger.log(`${logPrefix} Skipping verification gate for ${item?.id || 'item'}: ${skippedReason}`);
    }
    return { stopped: false };
  }

  const gateRes = await runVerificationGateFn({
    cwd,
    targetBranch,
    itemBody: item?.body || '',
    enabled: true,
  });
  verificationState.lastResult = gateRes;

  if (!gateRes || gateRes.skipped || gateRes.status === 'skipped') {
    if (!verificationState.skippedLogged) {
      verificationState.skippedLogged = true;
      const skippedReason = gateRes?.skippedReason || 'Verification gate skipped.';
      logger.log(`${logPrefix} Skipping verification gate for ${item?.id || 'item'}: ${skippedReason}`);
    }
    return { stopped: false };
  }

  verificationState.runs += 1;
  verificationState.evidenceMarkdown = gateRes.evidenceMarkdown || '';
  state.stageRecords.push({
    stage: stageKey,
    role: 'Verification Gate',
    harness: 'runner',
    model: '',
    transport: 'execFile',
    status: gateRes.passed ? 'completed' : 'failed',
    durationMs: Number(gateRes.durationMs || 0),
    tokens: 0,
    externalSessionId: '',
  });

  if (gateRes.passed || verificationState.fixTurnsUsed >= 1 || isCancelled()) {
    return { stopped: Boolean(isCancelled()) };
  }

  // Trigger at most 1 bounded fix turn on failing runner verification.
  verificationState.fixTurnsUsed += 1;
  logger.log(
    `${logPrefix} Verification gate failed for ${item?.id || 'item'}; triggering bounded fix turn 1/1.`
  );

  const fixPrompt = buildVerificationFixStagePrompt({
    item,
    project,
    session,
    verificationEvidence: verificationState.evidenceMarkdown,
    cliPath,
    harnessId: implementTarget?.harness || sessionHarness,
    resumeChatId: getImplementSessionId(),
    localOnly,
  });
  const fixRes = await runStage({
    stageKey: 'stage-verify-fix-1',
    role: 'Verification Fixer',
    target: implementTarget,
    prompt: fixPrompt,
    stageMode: mode,
    stageSandbox: sandbox,
    stageResumeId: getImplementSessionId(),
    stageAddDir: addDir,
    stageAddDirs: addDirs,
  });

  verificationState.fixSummary = fixRes.response || '';
  if (fixRes.externalSessionId) {
    setImplementSessionId(fixRes.externalSessionId);
  }

  if (
    isCancelled() ||
    fixRes.stageQuota ||
    !fixRes.ok ||
    (fixRes.deniedActions && fixRes.deniedActions.length > 0)
  ) {
    return { stopped: true, fixRes };
  }

  if (NEEDS_APPROVAL_OR_SPLIT_RE.test(verificationState.fixSummary)) {
    return {
      stopped: true,
      fixRes,
      approvalPause: buildApprovalPauseMeta(verificationState.fixSummary),
      approvalPauseSummary: verificationState.fixSummary,
    };
  }

  // Re-run verification gate once after the fix turn to attach fresh evidence to Stage 3 review.
  const recheckRes = await runVerificationGateFn({
    cwd,
    targetBranch,
    itemBody: item?.body || '',
    enabled: true,
  });
  verificationState.lastResult = recheckRes;
  if (recheckRes && !recheckRes.skipped && recheckRes.status !== 'skipped') {
    verificationState.runs += 1;
    verificationState.evidenceMarkdown = recheckRes.evidenceMarkdown || '';
    state.stageRecords.push({
      stage: recheckStageKey,
      role: 'Verification Gate (Recheck)',
      harness: 'runner',
      model: '',
      transport: 'execFile',
      status: recheckRes.passed ? 'completed' : 'failed',
      durationMs: Number(recheckRes.durationMs || 0),
      tokens: 0,
      externalSessionId: '',
    });
  }

  return { stopped: Boolean(isCancelled()), fixRes };
}

function serializeVerificationGateMeta(verificationState) {
  const last = verificationState?.lastResult;
  if (!last) return null;
  return {
    status: last.status,
    passed: Boolean(last.passed),
    skipped: Boolean(last.skipped),
    ...(last.skippedReason ? { skippedReason: last.skippedReason } : {}),
    manifestRef: last.manifestRef || '',
    runs: Number(verificationState.runs || 0),
    fixTurnsUsed: Number(verificationState.fixTurnsUsed || 0),
    matchedAcceptanceIds: Array.isArray(last.matchedAcceptanceIds) ? last.matchedAcceptanceIds : [],
    unmatchedAcceptanceIds: Array.isArray(last.unmatchedAcceptanceIds)
      ? last.unmatchedAcceptanceIds
      : [],
    commands: Array.isArray(last.results)
      ? last.results.map((r) => ({
          id: r.id,
          ok: Boolean(r.ok),
          code: Number(r.code ?? (r.ok ? 0 : 1)),
          timedOut: Boolean(r.timedOut),
          durationMs: Number(r.durationMs || 0),
          matchedAcceptance: Boolean(r.matchedAcceptance),
        }))
      : [],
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
  activeSiblings = [],
  maxReviewCycles = 1,
  session,
  item,
  project,
  cwd,
  logsDir,
  env = {},
  liveCfg = null,
  serverFeatures = null,
  cliPath,
  mode = 'auto',
  sandbox = false,
  timeoutSeconds = 0,
  idleTimeoutSeconds = DEFAULT_ACP_IDLE_TIMEOUT_SECONDS,
  maxStallRetries = DEFAULT_ACP_MAX_STALL_RETRIES,
  maxRecoveryRetries = DEFAULT_MAX_RECOVERY_RETRIES,
  sleepFn = defaultSleep,
  randomFn = Math.random,
  resumeChatId = '',
  addDir = '',
  addDirs = [],
  onSpawn,
  onEvents,
  onPermissionRequest,
  onDiscoveredConfig,
  buildStageMcpServers = null,
  inspectRepoStateFn = null,
  runVerificationGateFn = runVerificationGate,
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
    maxRecoveryRetries,
    sleepFn,
    randomFn,
    sessionHarness,
    primaryStageKeys: new Set(['stage-implement', 'stage-verify-fix-1', 'stage-implement-fix-1']),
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
  let approvalPauseSummary = '';
  let approvalPause = null;
  const effectiveVerifyEnv = {
    ...process.env,
    ...(env && typeof env === 'object' ? env : {}),
  };
  const verificationGateEnabled =
    serverFeatures?.verificationGate !== false &&
    isFeatureEnabled(liveCfg || {}, 'verificationGate', effectiveVerifyEnv);
  const verificationState = {
    runs: 0,
    fixTurnsUsed: 0,
    skippedLogged: false,
    lastResult: null,
    evidenceMarkdown: '',
    fixSummary: '',
  };

  // ---- Stage 1: Implement (local feature-branch commit only) ----
  const effectiveImplementPrompt = appendWorkerWorktreeContext(
    implementPrompt || session?.user_message || item?.body || '',
    { item, session, activeSiblings, cliPath }
  );
  const implRes = await runStage({
    stageKey: 'stage-implement',
    role: 'Implementer',
    target: resolvedImplement,
    prompt: effectiveImplementPrompt,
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

  if (NEEDS_APPROVAL_OR_SPLIT_RE.test(implementSummary)) {
    stoppedForApproval = true;
    approvalPauseSummary = implementSummary;
    approvalPause = buildApprovalPauseMeta(implementSummary);
    return buildQuickWorkResult();
  }

  // ---- Runner-Executed Verification Gate (post-implement, max 1 fix turn) ----
  const postImplVerify = await executeVerificationGateWithFix({
    stageKey: 'stage-verify',
    recheckStageKey: 'stage-verify-recheck',
    verificationGateEnabled,
    runVerificationGateFn,
    verificationState,
    cwd,
    targetBranch,
    item,
    project,
    session,
    cliPath,
    mode,
    sandbox,
    addDir,
    addDirs,
    implementTarget: resolvedImplement,
    sessionHarness,
    getImplementSessionId: () => implementExternalSessionId,
    setImplementSessionId: (nextId) => {
      implementExternalSessionId = nextId;
      if (resolvedImplement?.harness === sessionHarness) {
        lastExternalSessionId = nextId;
      }
    },
    runStage,
    state,
    isCancelled,
    logger,
    logPrefix: '[runner][quick-work]',
    localOnly: true,
  });
  if (postImplVerify.fixRes) {
    lastExitCode = postImplVerify.fixRes.code;
    lastError = postImplVerify.fixRes.error || '';
    lastStderr = postImplVerify.fixRes.stderr || '';
  }
  if (postImplVerify.approvalPause) {
    stoppedForApproval = true;
    approvalPauseSummary = postImplVerify.approvalPauseSummary;
    approvalPause = postImplVerify.approvalPause;
    return buildQuickWorkResult();
  }
  if (postImplVerify.stopped) {
    return buildQuickWorkResult();
  }

  // ---- Stage 2: Independent Code Review (fresh read-only, graceful fallback) ----
  if (resolvedReview && resolvedReview.enabled !== false && !isCancelled()) {
    const reviewPrompt = buildReviewStagePrompt({
      item,
      project,
      session,
      implementSummary: verificationState.fixSummary || implementSummary,
      targetBranch,
      verificationEvidence: verificationState.evidenceMarkdown,
    });
    const reviewRes = await runStage({
      stageKey: 'stage-review',
      role: 'Independent Code Reviewer',
      retryStageKey: 'stage-review-retry',
      retryRole: 'Independent Code Reviewer (Retry)',
      target: resolvedReview,
      prompt: reviewPrompt,
      stageMode: 'plan',
      stageSandbox: true,
      stageResumeId: '',
      suppressQuotaPropagation: true,
      ignoreDeniedActions: true,
      requireNonEmptyResponse: true,
    });
    const reviewerText = (reviewRes.response || '').trim();
    const reviewDeniedSummary = formatDeniedSummary(collectDeniedEntries(reviewRes));

    if (isCancelled()) return buildQuickWorkResult();

    if (reviewRes.stageQuota || !reviewRes.ok || !reviewerText) {
      reviewVerdict = 'SKIPPED';
      reviewSkippedReason = formatSkippedDiagnosticReason({
        res: reviewRes,
        text: reviewerText,
        retried: Boolean(reviewRes.retried),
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

      if (NEEDS_APPROVAL_OR_SPLIT_RE.test(fixSummary)) {
        stoppedForApproval = true;
        approvalPauseSummary = fixSummary;
        approvalPause = buildApprovalPauseMeta(fixSummary);
        return buildQuickWorkResult();
      }

      fixCyclesCompleted = 1;

      const postFixVerify = await executeVerificationGateWithFix({
        stageKey: 'stage-verify-after-fix-1',
        recheckStageKey: 'stage-verify-recheck-after-fix-1',
        verificationGateEnabled,
        runVerificationGateFn,
        verificationState,
        cwd,
        targetBranch,
        item,
        project,
        session,
        cliPath,
        mode,
        sandbox,
        addDir,
        addDirs,
        implementTarget: resolvedImplement,
        sessionHarness,
        getImplementSessionId: () => implementExternalSessionId,
        setImplementSessionId: (nextId) => {
          implementExternalSessionId = nextId;
          if (resolvedImplement?.harness === sessionHarness) {
            lastExternalSessionId = nextId;
          }
        },
        runStage,
        state,
        isCancelled,
        logger,
        logPrefix: '[runner][quick-work]',
        localOnly: true,
      });
      if (postFixVerify.fixRes) {
        lastExitCode = postFixVerify.fixRes.code;
        lastError = postFixVerify.fixRes.error || '';
        lastStderr = postFixVerify.fixRes.stderr || '';
      }
      if (postFixVerify.approvalPause) {
        stoppedForApproval = true;
        approvalPauseSummary = postFixVerify.approvalPauseSummary;
        approvalPause = postFixVerify.approvalPause;
        return buildQuickWorkResult();
      }
      if (postFixVerify.stopped) {
        return buildQuickWorkResult();
      }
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
        s.stage !== 'stage-review-retry' &&
        !(s.stage.startsWith('stage-verify') && !s.stage.startsWith('stage-verify-fix'))
    );
    const overallOk = !cancelledNow && !state.quotaAlert && !failedPrimary && lastExitCode === 0;

    let response = '';
    if (stoppedForApproval) {
      response = approvalPauseSummary || fixSummary || implementSummary;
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
      deniedPermissions: state.allDeniedPermissions,
      ...(state.recoveryStages.length > 0
        ? { recoveryMeta: state.recoveryStages[state.recoveryStages.length - 1] }
        : {}),
      quotaAlert: state.quotaAlert,
      quotaHarness: state.quotaHarness || sessionHarness,
      orchestrationMeta: {
        engine: 'runner',
        mode: 'quick_work',
        ...(approvalPause ? { approvalPause } : {}),
        reviewerVerdict: reviewVerdict,
        reviewCycles: fixCyclesCompleted,
        ...(reviewSkippedReason ? { reviewSkippedReason } : {}),
        ...(serializeVerificationGateMeta(verificationState)
          ? { verificationGate: serializeVerificationGateMeta(verificationState) }
          : {}),
        ...(state.recoveryStages.length > 0
          ? {
              recovery: {
                retries: state.recoveryStages.reduce((sum, s) => sum + Number(s.retries || 0), 0),
                stages: state.recoveryStages,
              },
            }
          : {}),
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
  activeSiblings = [],
  cwd,
  logsDir,
  env = {},
  liveCfg = null,
  serverFeatures = null,
  cliPath,
  mode = 'auto',
  timeoutSeconds = 0,
  idleTimeoutSeconds = DEFAULT_ACP_IDLE_TIMEOUT_SECONDS,
  maxStallRetries = DEFAULT_ACP_MAX_STALL_RETRIES,
  maxRecoveryRetries = DEFAULT_MAX_RECOVERY_RETRIES,
  sleepFn = defaultSleep,
  randomFn = Math.random,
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
  bootQaSandboxFn = bootQaSandbox,
  loadQaManifestFn = null,
  discoverQaBrowserFn = discoverQaBrowser,
  collectGitDiffPathsFn = collectGitDiffPaths,
  runVerificationGateFn = runVerificationGate,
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
    maxRecoveryRetries,
    sleepFn,
    randomFn,
    sessionHarness,
    primaryStageKeys: new Set([
      'stage-implement',
      'stage-verify-fix-1',
      'stage-implement-fix-1',
      'stage-implement-fix-2',
      'stage-qa-fix-1',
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
  let qaAttempted = false;
  let qaOutput = '';
  let qaVerdict = 'SKIPPED';
  let qaSkippedReason = '';
  let qaParsed = null;
  let qaFixSummary = '';
  let qaFixCyclesCompleted = 0;
  let qaCoverageMatrix = null;
  let qaCoverageSummary = null;
  let qaCoverageMarkdown = '';
  let qaObservedTools = [];
  let qaScope = null;
  let qaHeadSha = '';
  let qaBranch = '';
  let deliverySummary = '';
  let stoppedForApproval = false;
  let approvalPauseSummary = '';
  let approvalPause = null;
  let readinessFailureMessage = '';
  let readinessCheck = null;
  let mergeProposalSubmitted = false;
  let mergeProposalId = '';
  const allowUnreviewedPlan = resolveAllowUnreviewedPlan(pipeline, session);
  const effectiveVerifyEnv = {
    ...process.env,
    ...(env && typeof env === 'object' ? env : {}),
  };
  const verificationGateEnabled =
    serverFeatures?.verificationGate !== false &&
    isFeatureEnabled(liveCfg || {}, 'verificationGate', effectiveVerifyEnv);
  const verificationState = {
    runs: 0,
    fixTurnsUsed: 0,
    skippedLogged: false,
    lastResult: null,
    evidenceMarkdown: '',
    fixSummary: '',
  };

  const { explore, implement, review } = pipeline.stages;
  const planStageSpec = pipeline.stages.plan || {
    ...implement,
    stage: 'plan',
    force: Boolean(explore?.force),
    skipProfile: explore?.skipProfile || '',
    enabled: Boolean(explore?.enabled),
    skippedReason: explore?.skippedReason || '',
  };

  // ---- Stage 1: Plan + Independent Plan Reviewer (profile- and brief-aware) ----
  const effectivePlanProfile = normalizePipelineProfile(
    planStageSpec.skipProfile ||
      pipeline.pipelineProfile ||
      session?.metadata?.pipeline_profile ||
      session?.metadata?.pipelineProfile,
    DEFAULT_PIPELINE_PROFILE
  );
  const planSkip = shouldSkipTicketPlanStage({
    profile: effectivePlanProfile,
    body: item?.body,
    recentMessages,
    forcePlan: Boolean(planStageSpec.force),
  });
  const shouldRunPlanStage = Boolean(planStageSpec.enabled && !planSkip.skip);

  if (shouldRunPlanStage && !isCancelled()) {
    const planPrompt = buildOrchestratePlanStagePrompt({
      item,
      project,
      session,
      recentMessages,
      unreadAgentNotes,
      activeSiblings,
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

    if (NEEDS_APPROVAL_OR_SPLIT_RE.test(planBrief)) {
      stoppedForApproval = true;
      approvalPauseSummary = planBrief;
      approvalPause = buildApprovalPauseMeta(planBrief);
      return buildFinalResult();
    }

    if (planReviewVerdict === 'UNREVIEWED' && !allowUnreviewedPlan) {
      stoppedForApproval = true;
      const reasonDetail = planReviewSkippedReason ? ` (${planReviewSkippedReason})` : '';
      approvalPauseSummary = `NEEDS APPROVAL: Independent Plan Review could not complete${reasonDetail}; the Stage 1 plan is **UNREVIEWED**. Review the plan below and approve (or re-run with \`allowUnreviewedPlan: true\`) before implementation begins.\n\n${planBrief}`;
      approvalPause = {
        reason: 'unreviewed_plan',
        summary: approvalPauseSummary,
      };
      return buildFinalResult();
    }
  } else if (planStageSpec.skippedReason || planSkip.skip) {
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
      skippedReason: planStageSpec.skippedReason || planSkip.reason,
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
    activeSiblings,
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

  if (NEEDS_APPROVAL_OR_SPLIT_RE.test(implementSummary)) {
    stoppedForApproval = true;
    approvalPauseSummary = implementSummary;
    approvalPause = buildApprovalPauseMeta(implementSummary);
    return buildFinalResult();
  }

  // ---- Runner-Executed Verification Gate (post-implement, max 1 fix turn) ----
  const postImplVerify = await executeVerificationGateWithFix({
    stageKey: 'stage-verify',
    recheckStageKey: 'stage-verify-recheck',
    verificationGateEnabled,
    runVerificationGateFn,
    verificationState,
    cwd,
    targetBranch,
    item,
    project,
    session,
    cliPath,
    mode,
    sandbox: false,
    addDir,
    addDirs,
    implementTarget: implement,
    sessionHarness,
    getImplementSessionId: () => implementExternalSessionId,
    setImplementSessionId: (nextId) => {
      implementExternalSessionId = nextId;
      if (implement.harness === sessionHarness) {
        lastExternalSessionId = nextId;
      }
    },
    runStage,
    state,
    isCancelled,
    logger,
    logPrefix: '[runner][orchestrate]',
    localOnly: true,
  });
  if (postImplVerify.fixRes) {
    lastExitCode = postImplVerify.fixRes.code;
    lastError = postImplVerify.fixRes.error || '';
    lastStderr = postImplVerify.fixRes.stderr || '';
  }
  if (postImplVerify.approvalPause) {
    stoppedForApproval = true;
    approvalPauseSummary = postImplVerify.approvalPauseSummary;
    approvalPause = postImplVerify.approvalPause;
    return buildFinalResult();
  }
  if (postImplVerify.stopped) {
    return buildFinalResult();
  }

  // ---- Stage 3: Independent Code Review + Bounded Stage 3b Local Fix Loop ----
  const rawMaxCycles = Number(pipeline.maxReviewCycles ?? 1);
  const maxCycles = Number.isFinite(rawMaxCycles)
    ? Math.max(0, Math.min(2, Math.floor(rawMaxCycles)))
    : 1;
  const reviewPasses = maxCycles + 1;
  if (review.enabled && !isCancelled()) {
    for (let cycle = 1; cycle <= reviewPasses && !isCancelled(); cycle += 1) {
      const reviewStageKey = cycle === 1 ? 'stage-review' : `stage-review-${cycle}`;
      const reviewRole =
        cycle === 1 ? 'Independent Code Reviewer' : `Independent Code Reviewer (Cycle ${cycle})`;
      const reviewPrompt = buildReviewStagePrompt({
        item,
        project,
        session,
        implementSummary: fixSummary || verificationState.fixSummary || implementSummary,
        targetBranch,
        verificationEvidence: verificationState.evidenceMarkdown,
      });
      const reviewRes = await runStage({
        stageKey: reviewStageKey,
        role: reviewRole,
        retryStageKey: `${reviewStageKey}-retry`,
        retryRole: `${reviewRole} (Retry)`,
        target: review,
        prompt: reviewPrompt,
        stageMode: 'plan',
        stageSandbox: true,
        ignoreDeniedActions: true,
        requireNonEmptyResponse: true,
      });
      const reviewerText = (reviewRes.response || '').trim();
      const reviewDeniedSummary = formatDeniedSummary(collectDeniedEntries(reviewRes));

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
              retried: Boolean(reviewRes.retried),
              deniedSummary: reviewDeniedSummary,
              emptyLabel: 'returned empty output',
            })}`
          : reviewRes.error || `Review stage ${reviewStageKey} failed`;
        lastStderr = reviewRes.stderr || '';
        return buildFinalResult();
      }

      reviewVerdict = parseReviewVerdict(reviewOutput);

      if (reviewVerdict === 'UNKNOWN' && !isCancelled()) {
        const verdictRetryPrompt = buildVerdictRetryPrompt({
          priorOutput: reviewOutput,
          reviewPrompt,
          hasResumeSession: Boolean(reviewRes.externalSessionId),
        });
        const verdictRetryRes = await runStage({
          stageKey: `${reviewStageKey}-verdict-retry`,
          role: `${reviewRole} (Verdict Retry)`,
          target: review,
          prompt: verdictRetryPrompt,
          stageMode: 'plan',
          stageSandbox: true,
          stageResumeId: reviewRes.externalSessionId || '',
          ignoreDeniedActions: true,
          requireNonEmptyResponse: true,
          maxRecoveryRetriesOverride: 0,
        });

        if (verdictRetryRes.stageQuota || isCancelled()) {
          lastExitCode = verdictRetryRes.code;
          lastError = verdictRetryRes.error || verdictRetryRes.stageQuota?.message || '';
          lastStderr = verdictRetryRes.stderr || '';
          return buildFinalResult();
        }

        const retryText = (verdictRetryRes.response || '').trim();
        if (!verdictRetryRes.ok || !retryText) {
          reviewVerdict = 'ERROR';
          lastExitCode = verdictRetryRes.code || 1;
          lastError =
            verdictRetryRes.error ||
            `Review stage ${reviewStageKey}-verdict-retry (${review.harness}) failed to return a valid verdict.`;
          lastStderr = verdictRetryRes.stderr || '';
          return buildFinalResult();
        }

        reviewOutput = retryText;
        reviewVerdict = parseReviewVerdict(reviewOutput);

        if (reviewVerdict === 'UNKNOWN') {
          lastExitCode = 1;
          lastError = `Review stage ${reviewStageKey} (${review.harness}) returned unparseable verdict (UNKNOWN) after 1 verdict retry; blocking delivery.`;
          return buildFinalResult();
        }
      }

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

      if (NEEDS_APPROVAL_OR_SPLIT_RE.test(fixSummary)) {
        stoppedForApproval = true;
        approvalPauseSummary = fixSummary;
        approvalPause = buildApprovalPauseMeta(fixSummary);
        return buildFinalResult();
      }

      fixCyclesCompleted = cycle;

      // Re-run verification gate after each review fix cycle (fix turn only if fixTurnsUsed == 0).
      const postFixVerify = await executeVerificationGateWithFix({
        stageKey: `stage-verify-after-fix-${cycle}`,
        recheckStageKey: `stage-verify-recheck-after-fix-${cycle}`,
        verificationGateEnabled,
        runVerificationGateFn,
        verificationState,
        cwd,
        targetBranch,
        item,
        project,
        session,
        cliPath,
        mode,
        sandbox: false,
        addDir,
        addDirs,
        implementTarget: implement,
        sessionHarness,
        getImplementSessionId: () => implementExternalSessionId,
        setImplementSessionId: (nextId) => {
          implementExternalSessionId = nextId;
          if (implement.harness === sessionHarness) {
            lastExternalSessionId = nextId;
          }
        },
        runStage,
        state,
        isCancelled,
        logger,
        logPrefix: '[runner][orchestrate]',
        localOnly: true,
      });
      if (postFixVerify.fixRes) {
        lastExitCode = postFixVerify.fixRes.code;
        lastError = postFixVerify.fixRes.error || '';
        lastStderr = postFixVerify.fixRes.stderr || '';
      }
      if (postFixVerify.approvalPause) {
        stoppedForApproval = true;
        approvalPauseSummary = postFixVerify.approvalPauseSummary;
        approvalPause = postFixVerify.approvalPause;
        return buildFinalResult();
      }
      if (postFixVerify.stopped) {
        return buildFinalResult();
      }
    }
  }

  // ---- Stage 3.5: Opt-In Diff-Scoped Adversarial QA (stage-qa + max-1 stage-qa-fix-1) ----
  const reviewApprovedOrFixed =
    !review.enabled ||
    reviewVerdict === 'APPROVE' ||
    (reviewVerdict === 'CHANGES_REQUESTED' && fixCyclesCompleted > 0);

  const qaStage = pipeline.stages?.qa || null;
  const effectiveQaEnv = {
    ...process.env,
    ...(env && typeof env === 'object' ? env : {}),
  };
  const qaPluginsEnabled =
    serverFeatures?.qaPlugins !== false &&
    isFeatureEnabled(liveCfg || {}, 'qaPlugins', effectiveQaEnv);

  if (
    reviewApprovedOrFixed &&
    !stoppedForApproval &&
    !isCancelled() &&
    !state.quotaAlert &&
    lastExitCode === 0 &&
    qaPluginsEnabled &&
    (!qaStage || qaStage.enabled !== false)
  ) {
    let loadedQa = null;
    if (typeof loadQaManifestFn === 'function') {
      loadedQa = loadQaManifestFn(cwd);
    } else if (cwd && fs.existsSync(path.join(cwd, QA_MANIFEST_REL_PATH))) {
      loadedQa = loadQaManifest(cwd);
    }

    if (loadedQa && loadedQa.exists !== false) {
      if (!loadedQa.ok || !loadedQa.manifest) {
        qaSkippedReason =
          Array.isArray(loadedQa.errors) && loadedQa.errors.length > 0
            ? `Invalid ${QA_MANIFEST_REL_PATH}: ${loadedQa.errors.join('; ')}`
            : `Invalid ${QA_MANIFEST_REL_PATH}`;
        qaVerdict = 'SKIPPED';
        state.stageRecords.push({
          stage: 'stage-qa',
          role: 'Adversarial QA Verifier',
          harness: qaStage?.harness || 'none',
          model: qaStage?.model || '',
          transport: 'acp',
          status: 'skipped',
          durationMs: 0,
          tokens: 0,
          externalSessionId: '',
          skippedReason: qaSkippedReason,
        });
      } else if (!qaStage?.adapter) {
        qaSkippedReason =
          qaStage?.skippedReason ||
          'No ACP-capable harness installed on this runner; skipping stage-qa.';
        qaVerdict = 'SKIPPED';
        logger.log(`[runner][orchestrate] Skipping stage-qa for ${item.id}: ${qaSkippedReason}`);
        state.stageRecords.push({
          stage: 'stage-qa',
          role: 'Adversarial QA Verifier',
          harness: 'none',
          model: '',
          transport: 'acp',
          status: 'skipped',
          durationMs: 0,
          tokens: 0,
          externalSessionId: '',
          skippedReason: qaSkippedReason,
        });
      } else {
        qaAttempted = true;
        const manifest = loadedQa.manifest;
        // Capture git HEAD SHA & branch immediately when stage-qa runs (before stage-qa-fix-1 or stage-deliver mutates commits)
        const qaRepoState =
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
        qaHeadSha = String(qaRepoState?.headSha || '').trim();
        qaBranch = String(
          qaRepoState?.branch || session?.metadata?.source_branch || item?.code_branch || ''
        ).trim();
        const diffRes =
          typeof collectGitDiffPathsFn === 'function'
            ? collectGitDiffPathsFn({ cwd, targetBranch })
            : { ok: false, paths: [] };
        qaScope = scopeQaDiffToSurfaces({
          diffPaths: diffRes?.paths || [],
          manifest,
        });
        const browser =
          typeof discoverQaBrowserFn === 'function'
            ? discoverQaBrowserFn({ env: effectiveQaEnv })
            : null;

        let qaSandbox = null;
        let qaStageFailedEarly = false;
        try {
          try {
            qaSandbox = await bootQaSandboxFn({
              repoRoot: cwd,
              manifest,
            });
          } catch (bootErr) {
            qaVerdict = 'ERROR';
            lastExitCode = 1;
            lastError = `QA sandbox failed to boot for stage-qa: ${bootErr?.message || String(bootErr)}`;
            state.stageRecords.push({
              stage: 'stage-qa',
              role: 'Adversarial QA Verifier',
              harness: qaStage.harness,
              model: qaStage.model || '',
              transport: 'acp',
              status: 'failed',
              durationMs: 0,
              tokens: 0,
              externalSessionId: '',
              fallbackReason: qaStage.fallbackReason || '',
            });
            qaStageFailedEarly = true;
          }

          if (!qaStageFailedEarly && !isCancelled()) {
            const observedSet = new Set();
            const qaPrompt = buildStageQaPrompt({
              item,
              project,
              session,
              manifest,
              sandbox: qaSandbox,
              scope: qaScope,
              browser,
              targetBranch,
            });

            // Preserve activeStageKey === 'stage-qa' across any recovery retry (no retryStageKey)
            // so permission-policy.js and buildQaMcpServerForStage() remain authorized.
            const qaRes = await runStage({
              stageKey: 'stage-qa',
              role: 'Adversarial QA Verifier',
              target: qaStage,
              prompt: qaPrompt,
              stageMode: 'plan',
              stageSandbox: true,
              stageResumeId: '',
              stageMeta: {
                qaSandbox,
                qaMode: 'stage-qa',
              },
              ignoreDeniedActions: true,
              requireNonEmptyResponse: true,
              onStageEvents: (evList) => recordObservedQaTools(evList, observedSet),
            });

            qaObservedTools = [...observedSet];
            const qaText = (qaRes.response || '').trim();
            const qaDeniedSummary = formatDeniedSummary(collectDeniedEntries(qaRes));

            if (qaRes.stageQuota || isCancelled()) {
              lastExitCode = qaRes.code;
              lastError = qaRes.error || qaRes.stageQuota?.message || '';
              lastStderr = qaRes.stderr || '';
              qaStageFailedEarly = true;
            } else if (!qaRes.ok || !qaText) {
              qaVerdict = 'ERROR';
              lastExitCode = qaRes.code || 1;
              lastError = !qaText
                ? `QA stage stage-qa (${qaStage.harness}) ${formatSkippedDiagnosticReason({
                    res: qaRes,
                    text: qaText,
                    retried: Boolean(qaRes.retried),
                    deniedSummary: qaDeniedSummary,
                    emptyLabel: 'returned empty output',
                  })}`
                : qaRes.error || 'QA stage stage-qa failed';
              lastStderr = qaRes.stderr || '';
              qaStageFailedEarly = true;
            } else {
              qaOutput = qaText;
              qaParsed = parseQaVerdict(qaOutput, {
                intendedBehaviors: manifest.surfaces?.intendedBehaviors || [],
                observedQaTools: observedSet,
              });
              qaVerdict = qaParsed.verdict;
              qaCoverageMatrix = buildQaCoverageMatrix({
                manifest,
                browser,
                activePlugins: qaScope.activePlugins,
                executedTools: qaObservedTools,
                executedJourneys: qaParsed.executedJourneys,
                diffScopedOut: qaScope.diffScopedOut,
              });
              if (
                Array.isArray(qaParsed.executedBehaviors) &&
                qaParsed.executedBehaviors.length > 0
              ) {
                qaCoverageMatrix.executedBehaviors = qaParsed.executedBehaviors;
              }
              qaCoverageSummary = buildQaCoverageSummary(qaCoverageMatrix);
              qaCoverageMarkdown = formatQaCoverageMarkdown(qaCoverageMatrix);
            }
          }
        } finally {
          if (qaSandbox && typeof qaSandbox.teardown === 'function') {
            await qaSandbox.teardown().catch((err) => {
              logger.error(
                `[runner][orchestrate] QA sandbox teardown error for ${item.id} (non-fatal): ${err?.message || String(err)}`
              );
            });
          }
        }

        if (qaStageFailedEarly || isCancelled()) {
          return buildFinalResult();
        }

        // Max-1 stage-qa-fix-1 cycle strictly on verified blocking FAIL findings
        if (
          qaVerdict === QA_VERDICTS.FAIL &&
          Array.isArray(qaParsed?.blockers) &&
          qaParsed.blockers.length > 0 &&
          !isCancelled()
        ) {
          const qaFixPrompt = buildStageQaFixPrompt({
            item,
            project,
            session,
            qaVerdict: qaParsed,
            qaOutput,
            cliPath,
            harnessId: implement.harness,
            resumeChatId: implementExternalSessionId,
          });
          const qaFixRes = await runStage({
            stageKey: 'stage-qa-fix-1',
            role: 'QA Fixer',
            target: implement,
            prompt: qaFixPrompt,
            stageMode: mode,
            stageSandbox: false,
            stageResumeId: implementExternalSessionId,
            stageAddDir: addDir,
            stageAddDirs: addDirs,
          });

          qaFixSummary = qaFixRes.response || '';
          if (qaFixRes.externalSessionId) {
            implementExternalSessionId = qaFixRes.externalSessionId;
            if (implement.harness === sessionHarness) {
              lastExternalSessionId = qaFixRes.externalSessionId;
            }
          }
          lastExitCode = qaFixRes.code;
          lastError = qaFixRes.error || '';
          lastStderr = qaFixRes.stderr || '';

          if (
            isCancelled() ||
            qaFixRes.stageQuota ||
            !qaFixRes.ok ||
            (qaFixRes.deniedActions && qaFixRes.deniedActions.length > 0)
          ) {
            return buildFinalResult();
          }

          if (NEEDS_APPROVAL_OR_SPLIT_RE.test(qaFixSummary)) {
            stoppedForApproval = true;
            approvalPauseSummary = qaFixSummary;
            approvalPause = buildApprovalPauseMeta(qaFixSummary);
            return buildFinalResult();
          }

          qaFixCyclesCompleted = 1;
        }
      }
    }
  }

  // ---- Stage 4: Delivery (Push Feature Branch & Open/Update PR, AFTER Review & QA Complete) ----
  const qaPassedOrFixed =
    !qaAttempted ||
    qaVerdict === 'SKIPPED' ||
    qaVerdict === QA_VERDICTS.PASS ||
    qaVerdict === QA_VERDICTS.PASS_WITH_NOTES ||
    (qaVerdict === QA_VERDICTS.FAIL && qaFixCyclesCompleted > 0);

  const shouldDeliver =
    !stoppedForApproval &&
    !isCancelled() &&
    !state.quotaAlert &&
    lastExitCode === 0 &&
    reviewApprovedOrFixed &&
    qaPassedOrFixed;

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

    if (NEEDS_APPROVAL_OR_SPLIT_RE.test(deliverySummary)) {
      stoppedForApproval = true;
      approvalPauseSummary = deliverySummary;
      approvalPause = buildApprovalPauseMeta(deliverySummary);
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

      const qaVerdictLabel =
        qaVerdict === QA_VERDICTS.FAIL && qaFixCyclesCompleted > 0
          ? `FAIL (fixed in ${qaFixCyclesCompleted} cycle)`
          : qaSkippedReason
            ? `SKIPPED (${qaSkippedReason})`
            : qaVerdict;
      const qaNotesList = Array.isArray(qaParsed?.inconveniences)
        ? qaParsed.inconveniences
            .map((entry) => {
              const f = entry?.finding || {};
              return f.title || f.summary || '';
            })
            .filter(Boolean)
        : [];
      const qaVerificationPart =
        qaAttempted || qaSkippedReason
          ? `; QA Verdict: ${qaVerdictLabel}${qaCoverageSummary ? `; QA Coverage: ${qaCoverageSummary.summary}` : ''}${qaNotesList.length > 0 ? `; UX Notes: ${qaNotesList.join('; ')}` : ''}`
          : '';
      const qaSummaryLines = [];
      if (qaAttempted || qaSkippedReason) {
        qaSummaryLines.push(`QA Verdict: ${qaVerdictLabel}.`);
      }
      if (qaNotesList.length > 0) {
        qaSummaryLines.push(
          `Non-blocking UX Notes (PASS_WITH_NOTES): ${qaNotesList.map((t) => `- ${t}`).join(' ')}`
        );
      }
      if (qaCoverageMarkdown) {
        qaSummaryLines.push('', qaCoverageMarkdown);
      }
      const qaSummarySuffix = qaSummaryLines.length > 0 ? `\n\n${qaSummaryLines.join('\n')}` : '';

      const mergePayload = {
        mode: 'merge',
        itemId: item.id,
        sessionId: session.id,
        codeBranch: finalBranch || undefined,
        targetBranch,
        codePr: finalPrUrl || undefined,
        headSha: finalHeadSha || undefined,
        batchItems: batchItems.length > 0 ? batchItems : undefined,
        verification: `Reviewer Verdict: ${verdictLabel}${qaVerificationPart}${readinessCheck.summary ? `; ${readinessCheck.summary}` : ''}`,
        reviewerVerdict: reviewVerdict,
        ...(qaAttempted || qaSkippedReason ? { qaVerdict } : {}),
        chatId: lastExternalSessionId || undefined,
        ...(changeMap ? { changeMap } : {}),
        summary: `Orchestrated run completed on branch ${finalBranch || '(current)'}${finalHeadSha ? ` (${finalHeadSha})` : ''} targeting ${targetBranch}.${finalPrUrl ? ` PR: ${finalPrUrl}.` : ''} Reviewer Verdict: ${verdictLabel}.${qaSummarySuffix}`,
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
        !s.stage.startsWith('stage-plan-review') &&
        !s.stage.startsWith('stage-plan-revise') &&
        !(s.stage.startsWith('stage-verify') && !s.stage.startsWith('stage-verify-fix'))
    );
    const overallOk = !cancelledNow && !state.quotaAlert && !failedStage && lastExitCode === 0;

    let response = '';
    if (readinessFailureMessage) {
      response = readinessFailureMessage;
    } else if (stoppedForApproval) {
      response =
        approvalPauseSummary ||
        deliverySummary ||
        qaFixSummary ||
        fixSummary ||
        implementSummary ||
        planBrief;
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
      if (qaAttempted || qaSkippedReason) {
        const qaSuffix = qaSkippedReason
          ? ` (${qaSkippedReason})`
          : qaFixCyclesCompleted > 0
            ? ` (fixed in ${qaFixCyclesCompleted} cycle)`
            : '';
        lines.push(`- **QA Verdict:** \`${qaVerdict}\`${qaSuffix}`);
      }
      if (qaCoverageSummary?.summary) {
        lines.push(`- **QA Coverage:** ${qaCoverageSummary.summary}`);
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
      if (qaParsed?.inconveniences?.length > 0) {
        lines.push('', '#### Non-Blocking QA Notes (`PASS_WITH_NOTES`)');
        for (const entry of qaParsed.inconveniences) {
          const f = entry?.finding || {};
          lines.push(`- **${f.title || 'UX friction'}** (\`${f.tool || 'qa'}\`): ${f.evidence || ''}`);
        }
      }
      if (qaFixSummary) {
        lines.push('', '#### QA Fixes', qaFixSummary.trim());
      }
      if (qaCoverageMarkdown) {
        lines.push('', qaCoverageMarkdown);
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
        .find(
          (s) =>
            (s.stage.startsWith('stage-implement') ||
              s.stage === 'stage-qa-fix-1' ||
              s.stage === 'stage-deliver') &&
            s.model
        ) || null;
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
      deniedPermissions: state.allDeniedPermissions,
      ...(state.recoveryStages.length > 0
        ? { recoveryMeta: state.recoveryStages[state.recoveryStages.length - 1] }
        : {}),
      quotaAlert: state.quotaAlert,
      quotaHarness: state.quotaHarness || sessionHarness,
      orchestrationMeta: {
        engine: 'runner',
        pipelineProfile:
          pipeline.pipelineProfile ||
          normalizePipelineProfile(
            session?.metadata?.pipeline_profile ?? session?.metadata?.pipelineProfile,
            DEFAULT_PIPELINE_PROFILE
          ),
        planReviewVerdict,
        planRevised,
        ...(planReviewSkippedReason ? { planReviewSkippedReason } : {}),
        ...(planRevisionSkippedReason ? { planRevisionSkippedReason } : {}),
        ...(approvalPause ? { approvalPause } : {}),
        reviewerVerdict: reviewVerdict,
        reviewCycles: fixCyclesCompleted,
        ...(serializeVerificationGateMeta(verificationState)
          ? { verificationGate: serializeVerificationGateMeta(verificationState) }
          : {}),
        ...(qaAttempted || qaSkippedReason
          ? {
              qaMode: 'stage_qa',
              qaVerdict,
              qaSummary: qaParsed?.summary || '',
              qaFixCycles: qaFixCyclesCompleted,
              ...(qaSkippedReason ? { qaSkippedReason } : {}),
              qaHeadSha,
              qaBranch,
              qaScopeModuleIds: Array.isArray(qaScope?.moduleIds) ? qaScope.moduleIds : [],
              qaLenses: Array.isArray(qaScope?.lenses) ? qaScope.lenses.map((l) => l.id) : [],
              ...(qaParsed ? { qaCounts: qaParsed.counts } : {}),
              qaBlockers: Array.isArray(qaParsed?.blockers)
                ? qaParsed.blockers.map((b) => serializeQaFindingTelemetry(b))
                : [],
              qaInconveniences: Array.isArray(qaParsed?.inconveniences)
                ? qaParsed.inconveniences.map((n) => serializeQaFindingTelemetry(n))
                : [],
              qaObservedTools,
              qaExecutedBehaviors: Array.isArray(qaParsed?.executedBehaviors)
                ? qaParsed.executedBehaviors
                : [],
              ...(qaCoverageMatrix
                ? { qaCoverage: { summary: qaCoverageSummary, matrix: qaCoverageMatrix } }
                : {}),
            }
          : {}),
        ...(readinessCheck ? { readinessCheck } : {}),
        ...(state.recoveryStages.length > 0
          ? {
              recovery: {
                retries: state.recoveryStages.reduce((sum, s) => sum + Number(s.retries || 0), 0),
                stages: state.recoveryStages,
              },
            }
          : {}),
        mergeProposalSubmitted,
        ...(mergeProposalId ? { mergeProposalId } : {}),
        stages: state.stageRecords,
      },
    };
  }
}

import path from 'node:path';
import { execFileSync } from 'node:child_process';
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
  buildExploreStagePrompt,
  buildImplementStagePrompt,
  buildReviewStagePrompt,
  buildReviewFixStagePrompt,
  buildPlanReviewStagePrompt,
  buildPlanRevisionStagePrompt,
} from './orchestrator.js';
import { formatCompactNumber, formatDuration } from './stream-parser.js';
import { classifyQuotaError } from './quota.js';
import {
  resolveEffectiveModel,
  resolveEffectiveEffort,
  resolveOrchestratorSubagentModels,
} from './model-policy.js';

function runReadOnlyCommand(cmd, args, cwd, timeoutMs = 3000) {
  if (!cwd) return '';
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

export function extractPrUrlFromText(text = '') {
  const matches = String(text || '').match(
    /https?:\/\/[^\s)>"'`]+\/(?:pull|merge_requests|pull-requests)\/\d+/gi
  );
  if (!matches || matches.length === 0) return '';
  return matches[matches.length - 1].replace(/[.,;]+$/, '');
}

/**
 * Collect final git branch, HEAD short SHA, and PR URL using read-only commands
 * and stage summaries. Never mutates git state and never throws.
 */
export function inspectGitAndPrState({
  cwd = '',
  targetBranch = 'main',
  item = null,
  session = null,
  implementSummary = '',
  fixSummary = '',
} = {}) {
  const gitBranch = runReadOnlyCommand('git', ['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
  const branch =
    (gitBranch && gitBranch !== 'HEAD' ? gitBranch : '') ||
    String(session?.metadata?.source_branch || item?.code_branch || '').trim();
  const headSha = runReadOnlyCommand('git', ['rev-parse', '--short', 'HEAD'], cwd);

  let prUrl =
    extractPrUrlFromText(fixSummary) ||
    extractPrUrlFromText(implementSummary) ||
    String(session?.metadata?.code_pr || item?.code_pr || '').trim();

  if (!prUrl && cwd && branch && branch !== targetBranch) {
    const ghUrl = runReadOnlyCommand(
      'gh',
      ['pr', 'view', branch, '--json', 'url', '-q', '.url'],
      cwd,
      4000
    );
    if (/^https?:\/\//i.test(ghUrl)) {
      prUrl = ghUrl;
    }
  }

  return { branch, headSha, prUrl };
}

function mergeUsage(acc, next) {
  if (!next || typeof next !== 'object') return acc;
  if (!acc) {
    return {
      input_tokens: Number(next.input_tokens || 0),
      output_tokens: Number(next.output_tokens || 0),
      thinking_tokens: Number(next.thinking_tokens || 0),
      cache_read_tokens: Number(next.cache_read_tokens || 0),
      total_tokens: Number(next.total_tokens || 0),
    };
  }
  return {
    input_tokens: acc.input_tokens + Number(next.input_tokens || 0),
    output_tokens: acc.output_tokens + Number(next.output_tokens || 0),
    thinking_tokens: acc.thinking_tokens + Number(next.thinking_tokens || 0),
    cache_read_tokens: acc.cache_read_tokens + Number(next.cache_read_tokens || 0),
    total_tokens: acc.total_tokens + Number(next.total_tokens || 0),
  };
}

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
    ...(raw.force !== undefined ? { force: Boolean(raw.force) } : base.force !== undefined ? { force: base.force } : {}),
  };
}

/**
 * Resolve concrete harnesses, models, transports, and commands for each orchestration stage
 * (Explore -> Implement -> Independent Review), gracefully falling back if a requested stage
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

  const resolveStageTarget = (stageName, stageSpec, { fallbackHarness, preferFastModel = false, explicitSessionModel = '' }) => {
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
            explicitEffort: resolvedHarness === sessionHarness ? String(session?.reasoning_effort || '').trim() : '',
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

  const isPlanAction = session?.action === 'plan';
  const review = resolveStageTarget('review', merged.stages.review, {
    fallbackHarness: isPlanAction ? sessionHarness : implement.harness,
    preferFastModel: true,
  });

  return {
    engine: merged.engine,
    maxReviewCycles: merged.maxReviewCycles,
    stages: {
      explore,
      implement,
      review,
    },
  };
}

function createStageExecutor({
  session,
  cwd,
  logsDir,
  env = {},
  timeoutSeconds = 0,
  sessionHarness,
  primaryStageKeys,
  logPrefix = '[runner][orchestrate]',
  onSpawn,
  onEvents,
  onPermissionRequest,
  onDiscoveredConfig,
  isCancelled = () => false,
  acpSpawnFn,
  streamSpawnFn,
  logger = console,
}) {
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
    suppressQuotaPropagation = false,
    ignoreDeniedActions = false,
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
    const stagePermissionHandler =
      typeof onPermissionRequest === 'function'
        ? (reqInfo, opts) =>
            onPermissionRequest(reqInfo, { ...(opts || {}), stageSandbox, stageKey })
        : undefined;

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
        prompt,
        mode: stageMode,
        model: target.model,
        reasoningEffort: target.reasoningEffort || '',
        effort: target.reasoningEffort || '',
        resumeSessionId: stageResumeId,
        resumeChatId: stageResumeId,
        addDir: stageAddDir,
        addDirs: stageAddDirs,
        sandbox: stageSandbox,
        timeoutSeconds,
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
                // Only propagate coordinator conversation_id/model/effort from primary stages matching the session harness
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

    const res = normalizeTurnResult(rawRes, target.harness);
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

    const stageStatus = cancelledNow
      ? 'cancelled'
      : stageQuota || !res.ok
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
        summary: (res.response || res.error || '').slice(0, 1200),
        usage: res.usage || null,
        durationMs: res.durationMs || 0,
        postMessage: Boolean(res.response || res.error),
      },
    ]);

    return { ...res, stageStatus, stageQuota };
  };

  return { state, runStage };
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
 * Execute a ticket action=plan pipeline with an Independent Plan Reviewer:
 * Stage 1 (Planner) -> Stage 2 (Independent Plan Reviewer, fresh read-only)
 * -> Optional Stage 2b (Plan Revision, hard-capped at 1 cycle, resuming Stage 1 externalSessionId).
 *
 * Gracefully falls back to delivering the Stage 1 plan if the Plan Reviewer fails or hits quota.
 */
export async function runPlanWithReview({
  pipeline = null,
  plannerTarget = null,
  reviewTarget = null,
  planPrompt = '',
  session,
  item,
  project,
  cwd,
  logsDir,
  env = {},
  mode = 'auto',
  sandbox = false,
  timeoutSeconds = 0,
  resumeChatId = '',
  addDir = '',
  addDirs = [],
  onSpawn,
  onEvents,
  onPermissionRequest,
  onDiscoveredConfig,
  isCancelled = () => false,
  acpSpawnFn,
  streamSpawnFn,
  logger = console,
}) {
  const startedAt = Date.now();
  const sessionHarness = normalizeHarnessId(
    session?.harness || plannerTarget?.harness,
    DEFAULT_HARNESS_ID
  );
  const resolvedPlanner = plannerTarget || pipeline?.stages?.implement || null;
  const resolvedReview = reviewTarget || pipeline?.stages?.review || null;

  const { state, runStage } = createStageExecutor({
    session,
    cwd,
    logsDir,
    env,
    timeoutSeconds,
    sessionHarness,
    primaryStageKeys: new Set(['stage-plan', 'stage-plan-revise']),
    logPrefix: '[runner][plan-review]',
    onSpawn,
    onEvents,
    onPermissionRequest,
    onDiscoveredConfig,
    isCancelled,
    acpSpawnFn,
    streamSpawnFn,
    logger,
  });

  let stage1Plan = '';
  let finalPlanText = '';
  let plannerExternalSessionId = '';
  let lastExternalSessionId = '';
  let lastExitCode = 0;
  let lastError = '';
  let lastStderr = '';
  let planReviewOutput = '';
  let planReviewVerdict = 'SKIPPED';
  let reviewAttempted = false;
  let revised = false;
  let reviewSkippedReason = '';
  let revisionSkippedReason = '';

  // ---- Stage 1: Planner ----
  const planRes = await runStage({
    stageKey: 'stage-plan',
    role: 'Planner',
    target: resolvedPlanner,
    prompt: planPrompt || session?.user_message || item?.body || '',
    stageMode: mode,
    stageSandbox: sandbox,
    stageResumeId: resumeChatId,
    stageAddDir: addDir,
    stageAddDirs: addDirs,
  });

  stage1Plan = (planRes.response || '').trim();
  finalPlanText = stage1Plan;
  plannerExternalSessionId = planRes.externalSessionId || '';
  if (resolvedPlanner?.harness === sessionHarness && plannerExternalSessionId) {
    lastExternalSessionId = plannerExternalSessionId;
  }
  lastExitCode = planRes.code;
  lastError = planRes.error || '';
  lastStderr = planRes.stderr || '';

  if (
    isCancelled() ||
    planRes.stageQuota ||
    !planRes.ok ||
    !stage1Plan ||
    (planRes.deniedActions && planRes.deniedActions.length > 0)
  ) {
    return buildPlanResult();
  }

  // ---- Stage 2: Independent Plan Reviewer (fresh read-only session) ----
  if (resolvedReview && resolvedReview.enabled !== false && !isCancelled()) {
    reviewAttempted = true;
    const reviewPrompt = buildPlanReviewStagePrompt({
      item,
      project,
      session,
      proposedPlan: stage1Plan,
    });
    const reviewRes = await runStage({
      stageKey: 'stage-plan-review',
      role: 'Independent Plan Reviewer',
      target: resolvedReview,
      prompt: reviewPrompt,
      stageMode: 'plan',
      stageSandbox: true,
      stageResumeId: '',
      suppressQuotaPropagation: true,
      ignoreDeniedActions: true,
    });

    if (isCancelled()) {
      return buildPlanResult();
    }

    const reviewerText = (reviewRes.response || '').trim();
    if (reviewRes.stageQuota || !reviewRes.ok || !reviewerText) {
      // Graceful fallback: deliver Stage 1 plan with a review-skipped note instead of discarding it
      planReviewVerdict = 'SKIPPED';
      reviewSkippedReason = String(
        reviewRes.stageQuota?.message ||
          reviewRes.error ||
          (!reviewerText ? 'empty reviewer output' : `exit code ${reviewRes.code}`)
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 180);
      logger.log(
        `[runner][plan-review] Stage 2 Plan Reviewer unavailable for ${item.id} (${reviewSkippedReason}); falling back to Stage 1 plan.`
      );
      return buildPlanResult();
    }

    planReviewOutput = reviewerText;
    planReviewVerdict = parseReviewVerdict(planReviewOutput);

    // ---- Stage 2b: Optional Plan Revision (hard-capped at 1 cycle, resumes Stage 1 session) ----
    if (planReviewVerdict === 'CHANGES_REQUESTED' && !isCancelled()) {
      const revisionPrompt = buildPlanRevisionStagePrompt({
        item,
        project,
        session,
        proposedPlan: stage1Plan,
        planReviewOutput,
        resumeChatId: plannerExternalSessionId,
      });
      const revRes = await runStage({
        stageKey: 'stage-plan-revise',
        role: 'Plan Reviser',
        target: resolvedPlanner,
        prompt: revisionPrompt,
        stageMode: mode,
        stageSandbox: sandbox,
        stageResumeId: plannerExternalSessionId,
        stageAddDir: addDir,
        stageAddDirs: addDirs,
        suppressQuotaPropagation: true,
        ignoreDeniedActions: true,
      });

      if (isCancelled()) {
        return buildPlanResult();
      }

      const revisedText = (revRes.response || '').trim();
      if (revRes.ok && !revRes.stageQuota && revisedText) {
        finalPlanText = revisedText;
        revised = true;
        if (resolvedPlanner?.harness === sessionHarness && revRes.externalSessionId) {
          lastExternalSessionId = revRes.externalSessionId;
        }
      } else {
        revisionSkippedReason = String(
          revRes.stageQuota?.message ||
            revRes.error ||
            (!revisedText ? 'empty revision output' : `exit code ${revRes.code}`)
        )
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 180);
        logger.log(
          `[runner][plan-review] Stage 2b Plan Revision failed for ${item.id} (${revisionSkippedReason}); delivering Stage 1 plan.`
        );
      }
    }
  }

  return buildPlanResult();

  function buildPlanResult() {
    const durationMs = Date.now() - startedAt;
    const cancelledNow = Boolean(isCancelled());
    const stage1Record = state.stageRecords.find((s) => s.stage === 'stage-plan') || null;
    const overallOk =
      !cancelledNow &&
      !state.quotaAlert &&
      stage1Record?.status === 'completed' &&
      lastExitCode === 0 &&
      Boolean(finalPlanText);

    const reviewRecord = state.stageRecords.find((s) => s.stage === 'stage-plan-review') || null;
    let response = '';
    if (!cancelledNow && !state.quotaAlert && finalPlanText) {
      if (reviewAttempted) {
        const footer = formatPlanReviewFooter({
          verdict: planReviewVerdict,
          reviewerHarness: reviewRecord?.harness || resolvedReview?.harness || 'reviewer',
          reviewerModel: reviewRecord?.model || resolvedReview?.model || '',
          revised,
          reviewSkippedReason,
          revisionSkippedReason,
        });
        response = `${finalPlanText}\n\n---\n\n${footer}`;
      } else {
        response = finalPlanText;
      }
    }

    const plannerRecord =
      [...state.stageRecords]
        .reverse()
        .find((s) => (s.stage === 'stage-plan' || s.stage === 'stage-plan-revise') && s.model) ||
      null;

    return {
      ...normalizeTurnResult(
        {
          ok: overallOk,
          code: overallOk ? 0 : lastExitCode || 1,
          error: overallOk ? '' : lastError,
          stderr: overallOk ? '' : lastStderr,
          model: plannerRecord?.model || resolvedPlanner?.model || '',
          reasoningEffort: plannerRecord?.reasoningEffort || resolvedPlanner?.reasoningEffort || '',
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
        reviewerVerdict: planReviewVerdict,
        revised,
        ...(reviewSkippedReason ? { reviewSkippedReason } : {}),
        ...(revisionSkippedReason ? { revisionSkippedReason } : {}),
        stages: state.stageRecords,
      },
    };
  }
}

/**
 * Execute a runner-driven multi-stage cross-harness orchestration pipeline:
 * Stage 1 (Explore, read-only) -> Stage 2 (Implement) -> Stage 3 (Independent Review, read-only)
 * -> Optional Stage 3b (Review Fix Cycle, bounded loop up to maxReviewCycles, default 1, supports 2).
 *
 * When review.enabled is true and deliveryPolicy is pr_approval, submits the Merge Approval card
 * deterministically via onSubmitMergeProposal after Stage 3 / Stage 3b completes.
 */
export async function runCrossHarnessOrchestration({
  pipeline,
  session,
  item,
  project,
  recentMessages = [],
  cwd,
  logsDir,
  env = {},
  cliPath,
  mode = 'auto',
  timeoutSeconds = 0,
  resumeChatId = '',
  addDir = '',
  addDirs = [],
  onSpawn,
  onEvents,
  onPermissionRequest,
  onDiscoveredConfig,
  onSubmitMergeProposal = null,
  inspectRepoStateFn = null,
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
    cwd,
    logsDir,
    env,
    timeoutSeconds,
    sessionHarness,
    primaryStageKeys: new Set(['stage-implement']),
    logPrefix: '[runner][orchestrate]',
    onSpawn,
    onEvents,
    onPermissionRequest,
    onDiscoveredConfig,
    isCancelled,
    acpSpawnFn,
    streamSpawnFn,
    logger,
  });

  let lastExternalSessionId = '';
  let lastExitCode = 0;
  let lastError = '';
  let lastStderr = '';
  let implementSummary = '';
  let implementExternalSessionId = '';
  let reviewOutput = '';
  let reviewVerdict = 'SKIPPED';
  let exploreBrief = '';
  let fixSummary = '';
  let fixCyclesCompleted = 0;
  let stoppedForApproval = false;
  let mergeProposalSubmitted = false;
  let mergeProposalId = '';

  // ---- Stage 1: Explore (read-only, skipped if plan already exists or disabled) ----
  const { explore, implement, review } = pipeline.stages;
  if (explore.enabled && !isCancelled()) {
    const explorePrompt = buildExploreStagePrompt({ item, project, session, recentMessages });
    const exploreRes = await runStage({
      stageKey: 'stage-explore',
      role: 'Codebase Explorer',
      target: explore,
      prompt: explorePrompt,
      stageMode: 'plan',
      stageSandbox: true,
    });

    if (exploreRes.stageQuota || isCancelled()) {
      lastExitCode = exploreRes.code;
      lastError = exploreRes.error || exploreRes.stageQuota?.message || '';
      lastStderr = exploreRes.stderr || '';
      return buildFinalResult();
    }

    if (exploreRes.ok && exploreRes.response) {
      exploreBrief = exploreRes.response;
    }
  } else if (explore.skippedReason) {
    state.stageRecords.push({
      stage: 'stage-explore',
      role: 'Codebase Explorer',
      harness: explore.harness,
      model: explore.model || '',
      transport: explore.transport,
      status: 'skipped',
      durationMs: 0,
      tokens: 0,
      externalSessionId: '',
      skippedReason: explore.skippedReason,
    });
  }

  if (isCancelled()) return buildFinalResult();

  // ---- Stage 2: Implement ----
  const canResumeImplement = Boolean(resumeChatId && implement.harness === sessionHarness);
  const implementPrompt = buildImplementStagePrompt({
    item,
    project,
    session,
    recentMessages,
    exploreBrief,
    cliPath,
    harnessId: implement.harness,
    resumeChatId: canResumeImplement ? resumeChatId : '',
    hasReviewStage: Boolean(review.enabled),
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

  // ---- Stage 3: Independent Code Review + Bounded Stage 3b Fix Loop ----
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
      const reviewRes = await runStage({
        stageKey: reviewStageKey,
        role: reviewRole,
        target: review,
        prompt: reviewPrompt,
        stageMode: 'plan',
        stageSandbox: true,
      });

      if (reviewRes.stageQuota || isCancelled()) {
        lastExitCode = reviewRes.code;
        lastError = reviewRes.error || reviewRes.stageQuota?.message || '';
        lastStderr = reviewRes.stderr || '';
        return buildFinalResult();
      }

      reviewOutput = reviewRes.response || '';
      reviewVerdict = reviewRes.ok ? parseReviewVerdict(reviewOutput) : 'ERROR';

      if (!reviewRes.ok) {
        lastExitCode = reviewRes.code || 1;
        lastError = reviewRes.error || `Review stage ${reviewStageKey} failed`;
        lastStderr = reviewRes.stderr || '';
        return buildFinalResult();
      }

      if (reviewVerdict !== 'CHANGES_REQUESTED' || cycle > maxCycles) {
        break;
      }

      // ---- Stage 3b: Review Fix Cycle ----
      const fixPrompt = buildReviewFixStagePrompt({
        item,
        project,
        session,
        reviewOutput,
        cliPath,
        harnessId: implement.harness,
        resumeChatId: implementExternalSessionId,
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

    // ---- Post-Review Merge Approval Gate (deterministic runner submission) ----
    const reviewApprovedOrFixed =
      reviewVerdict === 'APPROVE' ||
      reviewVerdict === 'UNKNOWN' ||
      (reviewVerdict === 'CHANGES_REQUESTED' && fixCyclesCompleted > 0);
    const shouldSubmitMergeProposal =
      typeof onSubmitMergeProposal === 'function' &&
      deliveryPolicy === 'pr_approval' &&
      !stoppedForApproval &&
      !isCancelled() &&
      !state.quotaAlert &&
      lastExitCode === 0 &&
      reviewApprovedOrFixed;

    if (shouldSubmitMergeProposal) {
      const repoState =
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

      const finalBranch = String(
        repoState?.branch || session?.metadata?.source_branch || item?.code_branch || ''
      ).trim();
      const finalHeadSha = String(repoState?.headSha || '').trim();
      const finalPrUrl = String(
        repoState?.prUrl || session?.metadata?.code_pr || item?.code_pr || ''
      ).trim();
      const verdictLabel =
        reviewVerdict === 'APPROVE' && fixCyclesCompleted > 0
          ? `APPROVE (after ${fixCyclesCompleted} fix cycle${fixCyclesCompleted > 1 ? 's' : ''})`
          : reviewVerdict === 'CHANGES_REQUESTED' && fixCyclesCompleted > 0
            ? `CHANGES_REQUESTED (fixed in ${fixCyclesCompleted} cycle${fixCyclesCompleted > 1 ? 's' : ''})`
            : reviewVerdict;

      const mergePayload = {
        mode: 'merge',
        itemId: item.id,
        sessionId: session.id,
        codeBranch: finalBranch || undefined,
        targetBranch,
        codePr: finalPrUrl || undefined,
        headSha: finalHeadSha || undefined,
        batchItems: batchItems.length > 0 ? batchItems : undefined,
        verification: `Reviewer Verdict: ${verdictLabel}`,
        reviewerVerdict: reviewVerdict,
        chatId: lastExternalSessionId || undefined,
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
      (s) => s.status === 'failed' && s.stage !== 'stage-explore'
    );
    const overallOk = !cancelledNow && !state.quotaAlert && !failedStage && lastExitCode === 0;

    let response = '';
    if (stoppedForApproval) {
      response = fixSummary || implementSummary;
    } else if (!cancelledNow && !state.quotaAlert) {
      const lines = ['### Cross-Harness Orchestration Summary', ''];
      for (const s of state.stageRecords) {
        const modelTag = s.model ? ` / \`${s.model}\`` : '';
        const durTag = s.durationMs ? ` · ${formatDuration(s.durationMs)}` : '';
        const tokTag = s.tokens ? ` · ${formatCompactNumber(s.tokens)} tok` : '';
        const extra = s.skippedReason ? ` (${s.skippedReason})` : '';
        lines.push(`- **${s.role}** (\`${s.harness}\`${modelTag}): **${s.status}**${durTag}${tokTag}${extra}`);
      }
      if (reviewVerdict !== 'SKIPPED') {
        lines.push(`- **Reviewer Verdict:** \`${reviewVerdict}\``);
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
      response = lines.join('\n');
    }

    const implStageRecord =
      [...state.stageRecords].reverse().find((s) => s.stage.startsWith('stage-implement') && s.model) ||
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
        reviewerVerdict: reviewVerdict,
        reviewCycles: fixCyclesCompleted,
        mergeProposalSubmitted,
        ...(mergeProposalId ? { mergeProposalId } : {}),
        stages: state.stageRecords,
      },
    };
  }
}

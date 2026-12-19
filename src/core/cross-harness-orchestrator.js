import path from 'node:path';
import {
  DEFAULT_HARNESS_ID,
  normalizeHarnessId,
  normalizeTurnResult,
} from './harnesses/base.js';
import {
  hasExistingPlan,
  normalizeOrchestrationConfig,
  parseReviewVerdict,
  buildExploreStagePrompt,
  buildImplementStagePrompt,
  buildReviewStagePrompt,
  buildReviewFixStagePrompt,
} from './orchestrator.js';
import { formatCompactNumber, formatDuration } from './stream-parser.js';
import { classifyQuotaError } from './quota.js';
import {
  resolveEffectiveModel,
  resolveEffectiveEffort,
  resolveOrchestratorSubagentModels,
} from './model-policy.js';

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

  const review = resolveStageTarget('review', merged.stages.review, {
    fallbackHarness: implement.harness,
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

/**
 * Execute a runner-driven multi-stage cross-harness orchestration pipeline:
 * Stage 1 (Explore, read-only) -> Stage 2 (Implement) -> Stage 3 (Independent Review, read-only)
 * -> Optional Stage 3b (Review Fix Cycle, max 1-2 cycles).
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
  isCancelled = () => false,
  acpSpawnFn,
  streamSpawnFn,
  logger = console,
}) {
  const startedAt = Date.now();
  const stageRecords = [];
  let totalUsage = null;
  let totalTurns = 0;
  let allDeniedActions = [];
  let lastExternalSessionId = '';
  let lastExitCode = 0;
  let lastError = '';
  let lastStderr = '';
  let quotaAlert = null;
  let quotaHarness = '';
  let implementSummary = '';
  let implementExternalSessionId = '';
  let reviewOutput = '';
  let reviewVerdict = 'SKIPPED';
  let exploreBrief = '';
  let fixSummary = '';
  let stoppedForApproval = false;

  const targetBranch =
    String(session?.metadata?.target_branch || project?.default_branch || 'main').trim() || 'main';
  const sessionHarness = normalizeHarnessId(session?.harness, DEFAULT_HARNESS_ID);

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
  }) => {
    if (!target?.adapter) {
      return {
        ok: false,
        code: 1,
        error: `Harness adapter "${target?.harness || 'unknown'}" not available on this runner.`,
        stderr: '',
        response: '',
        usage: null,
        numTurns: 0,
        durationMs: 0,
        deniedActions: [],
        externalSessionId: '',
      };
    }

    if (target.fallbackReason) {
      logger.log(`[runner][orchestrate] ${target.fallbackReason}`);
    }

    logger.log(
      `[runner][orchestrate] Stage ${stageKey} (${role}) -> ${target.harness}/${target.transport}${target.model ? ` · ${target.model}` : ''}${stageSandbox ? ' [read-only]' : ''}`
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
          const tagged = (Array.isArray(evList) ? evList : []).map((ev) => {
            if (ev.type === 'delta' || ev.type === 'thought_delta') {
              return { ...ev, subagentKey: stageKey, senderName: `${role} (${target.harness})` };
            }
            if (ev.type === 'conversation_id' || ev.type === 'model_resolved' || ev.type === 'effort_resolved') {
              // Only propagate coordinator conversation_id/model/effort from the implement stage when it matches the session harness
              if (stageKey === 'stage-implement' && target.harness === sessionHarness) {
                return ev;
              }
              return null;
            }
            return ev;
          }).filter(Boolean);
          if (tagged.length > 0) emitEvents(tagged);
        },
        onPermissionRequest,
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
    totalUsage = mergeUsage(totalUsage, res.usage);
    totalTurns += Number(res.numTurns || 0);
    if (Array.isArray(res.deniedActions) && res.deniedActions.length > 0) {
      allDeniedActions = allDeniedActions.concat(res.deniedActions);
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

    if (stageQuota) {
      quotaAlert = stageQuota;
      quotaHarness = target.harness;
    }

    const stageStatus = cancelledNow
      ? 'cancelled'
      : stageQuota || !res.ok
        ? 'failed'
        : 'completed';

    const resolvedStageModel = res.model || target.model || '';
    const resolvedStageEffort = res.reasoningEffort || target.reasoningEffort || '';
    stageRecords.push({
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
    stageRecords.push({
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

  // ---- Stage 3: Independent Code Review (read-only, fresh session) ----
  if (review.enabled && !isCancelled()) {
    const reviewPrompt = buildReviewStagePrompt({
      item,
      project,
      session,
      implementSummary,
      targetBranch,
    });
    const reviewRes = await runStage({
      stageKey: 'stage-review',
      role: 'Independent Code Reviewer',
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

    // ---- Stage 3b: Optional Review Fix Cycle (capped by maxReviewCycles, default 1) ----
    if (reviewVerdict === 'CHANGES_REQUESTED' && pipeline.maxReviewCycles > 0 && !isCancelled()) {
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
        stageKey: 'stage-implement-fix-1',
        role: 'Review Fixer',
        target: implement,
        prompt: fixPrompt,
        stageMode: mode,
        stageSandbox: false,
        stageResumeId: implementExternalSessionId,
        stageAddDir: addDir,
        stageAddDirs: addDirs,
      });

      fixSummary = fixRes.response || '';
      if (implement.harness === sessionHarness && fixRes.externalSessionId) {
        lastExternalSessionId = fixRes.externalSessionId;
      }
      lastExitCode = fixRes.code;
      lastError = fixRes.error || '';
      lastStderr = fixRes.stderr || '';
    }
  }

  return buildFinalResult();

  function buildFinalResult() {
    const durationMs = Date.now() - startedAt;
    const cancelledNow = Boolean(isCancelled());
    const failedStage = stageRecords.find(
      (s) => s.status === 'failed' && s.stage !== 'stage-explore'
    );
    const overallOk = !cancelledNow && !quotaAlert && !failedStage && lastExitCode === 0;

    let response = '';
    if (stoppedForApproval) {
      response = implementSummary;
    } else if (!cancelledNow && !quotaAlert) {
      const lines = ['### Cross-Harness Orchestration Summary', ''];
      for (const s of stageRecords) {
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
      [...stageRecords].reverse().find((s) => s.stage.startsWith('stage-implement') && s.model) ||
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
          usage: totalUsage,
          numTurns: totalTurns,
          durationMs,
          deniedActions: allDeniedActions,
          logFile: path.join(logsDir, `${session.id}-stage-implement.log`),
        },
        sessionHarness
      ),
      quotaAlert,
      quotaHarness: quotaHarness || sessionHarness,
      orchestrationMeta: {
        engine: 'runner',
        reviewerVerdict: reviewVerdict,
        stages: stageRecords,
      },
    };
  }
}

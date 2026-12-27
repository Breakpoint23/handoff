import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { TOOL_ROOT, expandHome, loadConfig, getDefaultProjectsDir, getWorkspaceRoots } from './config.js';
import { scanWorkspaceRootsForGitRepos } from './repo-discovery.js';
import {
  slugify,
  ITEM_AGENT_TYPE,
  DEFAULT_DELIVERY_POLICY,
  normalizeDeliveryPolicy,
  normalizeBatchItems,
} from './markdown.js';
import { buildOrchestratorPrompt, buildQuickWorkImplementPrompt } from './orchestrator.js';
import { getDesignRubric } from './design-rubric.js';
import {
  resolveOrchestrationPipeline,
  runCrossHarnessOrchestration,
  runPlanWithReview,
  runQuickWorkWithReview,
} from './cross-harness-orchestrator.js';
import { verifyCompletedMerge, parseRepoOwnerSlug } from './git-delivery.js';
import {
  buildProjectAgentPrompt,
  collectLocalGitSnapshot,
  collectWorkspaceGitSnapshots,
  findCommonWorkspaceRoot,
} from './project-agent.js';
import { detectGhCli, provisionLocalProject } from './project-provisioner.js';
import { formatCompactNumber, formatDuration } from './stream-parser.js';
import { spawnAcpAgent, buildAgyAcpArgs } from './acp-client.js';
import {
  DEFAULT_HARNESS_ID,
  normalizeHarnessId,
  createDefaultHarnessRegistry,
  buildAgyStreamArgs,
  spawnStreamingAgent,
  getModelCachePath,
  readAcpModelCache,
  mergeAcpDiscoveredIntoCache,
  applyCachedAcpModelsToDetection,
} from './harnesses/index.js';
import {
  DEFAULT_QUOTA_PROBE_INTERVAL_MS,
  probeAllHarnessQuotas,
  classifyQuotaError,
} from './quota.js';
import { createRunnerTerminalClient } from './runner-terminal-client.js';
import { detectRunnerSupervisor, runSafeRunnerSelfUpdate } from './runner-control.js';
import { evaluatePermissionRequest, selectPermissionOption } from './permission-policy.js';
import {
  isEphemeralAskSession,
  truncateBusAnswer,
  MAX_BUS_ANSWER_CHARS,
  formatUnreadAgentNotesBlock,
  formatInterAgentBusGuidance,
} from './agent-bus.js';
import {
  resolveEffectiveModel,
  resolveEffectiveEffort,
  resolveOrchestratorSubagentModels,
} from './model-policy.js';
import {
  DEFAULT_ACP_IDLE_TIMEOUT_SECONDS,
  DEFAULT_ACP_MAX_STALL_RETRIES,
  parseNonNegativeNumber,
  mergeStallAttemptResults,
  canAutoResumeStall,
  buildStallRecoveryPrompt,
  buildStallStatusEvent,
  formatStallFailureMessage,
} from './stall-recovery.js';

export { buildAgyAcpArgs, spawnAcpAgent, buildAgyStreamArgs, spawnStreamingAgent };

export function getDefaultRunnerLogsDir() {
  return path.join(TOOL_ROOT, '.handoff-logs');
}

function extractRepoDirName(repoUrl) {
  if (!repoUrl) return '';
  const cleaned = String(repoUrl).trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  const parts = cleaned.split(/[/:]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/**
 * Resolve a Handoff project slug to a local working directory on this host machine.
 */
export function resolveProjectPath(projectSlug, projectMeta, config = {}, searchRoot = null) {
  const mapped = config.projectPaths && config.projectPaths[projectSlug];
  if (mapped) {
    const resolved = path.resolve(expandHome(mapped));
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return { path: resolved, source: 'config' };
    }
  }

  if (projectMeta && projectMeta.repo && !/^https?:\/\/|^git@/i.test(projectMeta.repo)) {
    const resolvedRepo = path.resolve(expandHome(projectMeta.repo));
    if (fs.existsSync(resolvedRepo) && fs.statSync(resolvedRepo).isDirectory()) {
      return { path: resolvedRepo, source: 'project_repo' };
    }
  }

  const scanRoots = getWorkspaceRoots(config, { searchRoot });
  const repoHint = extractRepoDirName(projectMeta?.repo || '');
  const targetSlugs = new Set([slugify(projectSlug)]);
  if (repoHint) targetSlugs.add(slugify(repoHint));
  if (projectMeta?.name) targetSlugs.add(slugify(projectMeta.name));

  for (const parentDir of scanRoots) {
    if (!fs.existsSync(parentDir)) continue;
    try {
      const entries = fs.readdirSync(parentDir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        if (targetSlugs.has(slugify(entry.name))) {
          return { path: path.join(parentDir, entry.name), source: 'auto_sibling' };
        }
      }
    } catch {
      // Ignore unreadable parent directory
    }
  }

  return null;
}

export function buildRunnerPrompt({
  item,
  project,
  session,
  recentMessages = [],
  unreadAgentNotes = [],
  projectContext = null,
  gitSnapshot = null,
  workspaceSnapshots = [],
  dispatchPolicy = 'approval',
  cliPath,
  researchModel = 'flash',
  reviewModel = 'flash',
  resumeChatId,
}) {
  if (item?.type === ITEM_AGENT_TYPE) {
    return buildProjectAgentPrompt({
      item,
      project,
      session,
      recentMessages,
      unreadAgentNotes,
      projectContext,
      gitSnapshot,
      workspaceSnapshots,
      dispatchPolicy,
      cliPath,
      resumeChatId,
    });
  }

  const action = session?.action || 'message';
  if (action === 'orchestrate') {
    return buildOrchestratorPrompt({
      item,
      project,
      session,
      recentMessages,
      unreadAgentNotes,
      cliPath,
      researchModel,
      reviewModel,
      resumeChatId,
    });
  }
  if (action === 'work') {
    const harnessName = normalizeHarnessId(session?.harness, DEFAULT_HARNESS_ID);
    const effectiveChatId =
      resumeChatId !== undefined ? String(resumeChatId || '').trim() : String(item.chat_id || '').trim();
    return buildQuickWorkImplementPrompt({
      item,
      project,
      session,
      recentMessages,
      unreadAgentNotes,
      cliPath,
      harnessId: harnessName,
      resumeChatId: effectiveChatId,
      hasReviewStage: true,
    });
  }

  const resolvedCli = cliPath || path.join(TOOL_ROOT, 'bin/handoff.js');
  const cliRef = /\s/.test(resolvedCli) ? `"${resolvedCli}"` : resolvedCli;
  const harnessName = normalizeHarnessId(session?.harness, DEFAULT_HARNESS_ID);
  const authorTag = `agent:${harnessName}`;
  const effectiveChatId =
    resumeChatId !== undefined ? String(resumeChatId || '').trim() : String(item.chat_id || '').trim();
  const targetBranch =
    String(session?.metadata?.target_branch || project?.default_branch || 'main').trim() || 'main';
  const deliveryPolicy = normalizeDeliveryPolicy(
    session?.metadata?.delivery_policy,
    DEFAULT_DELIVERY_POLICY
  );
  const batchItems = normalizeBatchItems(session?.metadata?.batch_items);
  const sourceBranch = String(session?.metadata?.source_branch || item.code_branch || '').trim();
  const effectivePr = String(session?.metadata?.code_pr || item.code_pr || '').trim();
  const branchInfo = sourceBranch ? `\n- Code branch: ${sourceBranch}` : '';
  const prInfo = effectivePr ? `\n- Code PR: ${effectivePr}` : '';
  const chatInfo = effectiveChatId ? `\n- Linked Chat ID: ${effectiveChatId}` : '';
  const repoInfo = project?.repo ? `\n- Project repo: ${project.repo}` : '';
  const defaultBranchInfo = `\n- Default branch: ${targetBranch}`;
  const deliveryInfo =
    ['work', 'orchestrate', 'merge'].includes(action) || session?.metadata?.delivery_policy
      ? `\n- Delivery policy: ${deliveryPolicy}`
      : '';
  const batchInfo = batchItems.length > 0 ? `\n- Batch items: ${batchItems.join(', ')}` : '';
  const userMsg =
    session?.user_message ||
    (action === 'plan'
      ? 'Investigate this item and propose an implementation plan before editing code.'
      : action === 'merge'
        ? `Approved by user in Handoff — please verify tests and merge into ${targetBranch}.`
        : 'Approved to start working on this item.');

  const chatIdFlag = effectiveChatId ? `--chat-id ${effectiveChatId}` : '';
  const blockerRule = `If you run into an ambiguity, risky/destructive choice, or anything requiring user approval before proceeding:
- STOP cleanly without guessing.
- Submit an interactive approval card into the Handoff chat:
  node ${cliRef} propose-update ${item.id} --mode approval --status in_progress${chatIdFlag ? ` ${chatIdFlag}` : ''} --append-note 'NEEDS APPROVAL: <exact question, trade-offs, and recommended option>' --author ${authorTag}`;

  let actionInstructions = '';
  if (action === 'plan') {
    actionInstructions = `Action requested: PLAN FIRST (READ-ONLY — OUTPUT A DETAILED PLAN, DO NOT EDIT FILES)
The user wants a clear, file-exact micro implementation plan and options for approval before any code is modified:
1. Explore the relevant files, components, git history, and architecture freely using inspection commands and file reads.
2. **Macro-to-Micro Baseline:** Treat any approved parent Agent Research & Plan context in the ticket body/history as your macro baseline and verify file-exact live branch code. Stay zero-call by default (no mandatory planning ping-pong with parent agents; pull-on-ambiguity via Inter-Agent Bus once available, or list ambiguities directly in your plan).
3. **Targeted External Verification (Opt-In):** For Tier 2/3 tickets touching external APIs, protocols, RFCs, or libraries, optionally verify exact specs/versions via auto-allowed read-only web search (skip for Tier 1 local fixes; disclose honestly if web tools are unavailable and never fabricate URLs).
4. Do NOT call write_file or edit_file, and do NOT modify files, create branches, or commit anything in this repository.
5. Do NOT run mutating/proposal/dispatch handoff CLI commands yourself (read-only \`handoff ask\` is allowed only on genuine ambiguity) — the Handoff runner will stream your plan directly into the item chat with an Approve & Run Pipeline button.
6. Output a clear, well-structured Markdown plan with:
   - What you found in the live branch codebase (citing exact file paths and alignment with any parent Agent baseline)
   - 2-3 concrete options with pros/cons and your recommendation
   - A concise, file-exact step-by-step implementation plan
   - Optional Visual Plan Previews (Tier 2/3 only — omit for trivial Tier 1 fixes): for non-trivial backend/data-flow or UI changes, optionally include \`flow-diff\` JSON (\`nodes\` + \`edges\`), \`mermaid\`, or static zero-JS \`ui-preview\` HTML+CSS blocks
   - Any open questions needing the user's approval before starting work (include them directly inside your plan instead of submitting a separate approval card).

${getDesignRubric('plan')}`;
  } else if (action === 'merge') {
    const mergeBranchLabel = sourceBranch || 'check git branch / chat history';
    const itemsToClose = batchItems.length > 0 ? batchItems : [item.id];
    const itemsLabel =
      itemsToClose.length > 1 ? `all batch items (${itemsToClose.join(', ')})` : item.id;
    actionInstructions = `Action requested: APPROVE & MERGE CODE
1. Inspect git status, fetch origin, and check out the source branch (${mergeBranchLabel})${effectivePr ? ` for PR ${effectivePr}` : ''}.
2. Ensure the branch is up to date with origin/${targetBranch} and resolve any merge conflicts cleanly if needed.
3. Verify all tests, syntax checks, and builds pass with no unintended uncommitted changes.
4. Merge the approved branch/PR into \`${targetBranch}\` (e.g. via \`gh pr merge\` when a PR exists, or \`git merge\` into \`${targetBranch}\` and push to \`origin/${targetBranch}\`; NEVER force-push \`${targetBranch}\` or \`main\`).
5. Ensure the git working tree is clean (\`git status --porcelain\` empty) after the merge completes. Do **NOT** call \`propose-update --status done\` — once your run exits cleanly and the Handoff runner verifies the merge into \`${targetBranch}\` with clean git state, Handoff will automatically mark ${itemsLabel} \`done\` with a completion note. If you hit unresolved conflicts, failing tests, or blockers, STOP cleanly and report \`NEEDS APPROVAL: <details>\`.`;
  } else if (action === 'message') {
    actionInstructions = `Action requested: CHAT MESSAGE / FOLLOW-UP
Respond directly to the user's message below. If you make code changes or want to update item status/branch, submit a proposal via:
   node ${cliRef} propose-update ${item.id}${chatIdFlag ? ` ${chatIdFlag}` : ''}${sourceBranch ? ` --branch ${sourceBranch}` : ''} --append-note '<concise summary>' --author ${authorTag}`;
  } else {
    actionInstructions = `Action requested: START WORK (LOCAL FEATURE-BRANCH COMMIT ONLY)
Implement the bug fix or feature described in this Handoff item on a feature/fix branch off \`${targetBranch}\` and commit locally.

${getDesignRubric('implement')}`;
  }

  // Include recent chat context if starting a fresh conversation without --resume (or after switching harnesses)
  const hasResumeContext = resumeChatId !== undefined ? Boolean(resumeChatId) : Boolean(item.chat_id);
  let historyBlock = '';
  if (!hasResumeContext && Array.isArray(recentMessages) && recentMessages.length > 1) {
    const lines = recentMessages
      .slice(-8)
      .filter((m) => m.kind === 'text' || m.kind === 'plan' || m.kind === 'approval_request')
      .map((m) => `[${m.sender_name || m.sender_type}]: ${String(m.content || '').slice(0, 600)}`);
    if (lines.length > 0) {
      historyBlock = `\n\nRecent Item Chat History:\n${lines.join('\n\n')}`;
    }
  }

  const unreadNotesText = formatUnreadAgentNotesBlock(unreadAgentNotes);
  const unreadNotesBlock = unreadNotesText ? `\n\n${unreadNotesText}` : '';
  const busGuidanceBlock =
    action === 'merge'
      ? ''
      : `\n\n${formatInterAgentBusGuidance({
          cliRef,
          role: action === 'plan' ? 'ticket_plan' : 'ticket_work',
        })}`;

  return `You were dispatched by Handoff (session: ${session?.id || 'local'}) for item ${item.id}.

Item Summary:
- ID: ${item.id}
- Project: ${project?.name || item.project} (${item.project})${repoInfo}${defaultBranchInfo}
- Type: ${item.type} | Status: ${item.status} | Priority: ${item.priority}
- Title: ${item.title}${branchInfo}${prInfo}${chatInfo}${deliveryInfo}${batchInfo}

User Message:
${userMsg}

Item Description:
${item.body || '(no description)'}${historyBlock}${unreadNotesBlock}

${actionInstructions}${busGuidanceBlock}${action === 'plan' ? '' : `\n\n${blockerRule}`}`;
}

export class HandoffApiClient {
  constructor({ serverUrl, runnerToken = '', fetchImpl = fetch }) {
    this.serverUrl = String(serverUrl || 'http://127.0.0.1:3456').replace(/\/+$/, '');
    this.runnerToken = String(runnerToken || '').trim();
    this.fetch = fetchImpl;
  }

  async request(apiPath, { method = 'GET', body = null, signal = undefined } = {}) {
    const headers = {};
    if (this.runnerToken) headers.Authorization = `Bearer ${this.runnerToken}`;
    if (body !== null) headers['Content-Type'] = 'application/json';

    const res = await this.fetch(`${this.serverUrl}${apiPath}`, {
      method,
      headers,
      body: body !== null ? JSON.stringify(body) : undefined,
      signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `HTTP ${res.status} on ${method} ${apiPath}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }
}

export function isTransientRequestError(err) {
  if (!err) return false;
  const status = Number(err.status || 0);
  if ([408, 429, 502, 503, 504].includes(status)) return true;
  if (!status) {
    const msg = String(err.message || err.cause?.code || '').toLowerCase();
    if (
      msg.includes('fetch failed') ||
      msg.includes('econnreset') ||
      msg.includes('econnrefused') ||
      msg.includes('etimedout') ||
      msg.includes('eai_again') ||
      msg.includes('socket') ||
      msg.includes('network')
    ) {
      return true;
    }
  }
  return false;
}

export async function requestWithRetry(
  fn,
  {
    maxAttempts = 12,
    baseDelayMs = 1500,
    maxDelayMs = 8000,
    sleepFn = (ms) =>
      new Promise((resolve) => {
        const t = setTimeout(resolve, ms);
        if (t.unref) t.unref();
      }),
    onRetry = null,
  } = {}
) {
  const attempts = Math.max(1, Number(maxAttempts) || 1);
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt >= attempts || !isTransientRequestError(err)) {
        throw err;
      }
      const delayMs = Math.min(maxDelayMs, Math.round(baseDelayMs * Math.pow(1.5, attempt - 1)));
      if (typeof onRetry === 'function') {
        onRetry({ attempt, maxAttempts: attempts, delayMs, error: err });
      }
      await sleepFn(delayMs);
    }
  }
  throw lastErr;
}

export async function startRunnerLoop({
  config,
  reloadConfig = false,
  once = false,
  dryRun = false,
  maxConcurrency,
  maxAskConcurrency,
  pollIntervalMs,
  harness,
  transport,
  mode,
  model,
  timeoutSeconds,
  idleTimeoutSeconds,
  maxStallRetries,
  permissionWaitMs = 20000,
  agentCommand = 'agy',
  harnessRegistry = null,
  detectHarnessesFn = null,
  harnessProbeIntervalMs,
  probeQuotasFn = null,
  quotaProbeIntervalMs,
  discoverReposFn = null,
  repoScanIntervalMs,
  logsDir = getDefaultRunnerLogsDir(),
  searchRoot = null,
  spawnFn,
  acpSpawnFn = spawnAcpAgent,
  provisionProjectFn = provisionLocalProject,
  detectGhFn = detectGhCli,
  saveProvisionMapping = true,
  enableTerminal = undefined,
  terminalClientOptions = {},
  bootId = crypto.randomUUID(),
  supervisor = detectRunnerSupervisor(),
  updateRunnerFn = runSafeRunnerSelfUpdate,
  onRestartFn = null,
  completeRetryOptions = {},
  forceDrainTimeoutMs = 5000,
  inspectRepoStateFn = null,
  checkReadinessFn = null,
  verifyMergeFn = null,
  fetchImpl = fetch,
  logger = console,
}) {
  const client = new HandoffApiClient({
    serverUrl: config.serverUrl,
    runnerToken: config.runnerToken,
    fetchImpl,
  });

  const runnerId = config.runnerId || os.hostname();
  const runnerName = config.runnerName || runnerId;
  const concurrency = Math.max(1, Number(maxConcurrency || config.runner?.maxConcurrency || 2));
  const effectiveMaxAskConcurrency = Math.max(
    1,
    Number(maxAskConcurrency || config.runner?.maxAskConcurrency || 2)
  );
  const pollMs = Math.max(1000, Number(pollIntervalMs || config.runner?.pollIntervalMs || 2500));
  const heartbeatMs = Math.max(5000, Number(config.runner?.heartbeatIntervalMs || 20000));
  const quotaIntervalMs = Math.max(
    1000,
    Number(quotaProbeIntervalMs || config.runner?.quotaProbeIntervalMs || DEFAULT_QUOTA_PROBE_INTERVAL_MS)
  );
  const harnessRefreshMs = Math.max(
    1000,
    Number(
      harnessProbeIntervalMs ||
        config.runner?.harnessProbeIntervalMs ||
        process.env.HANDOFF_HARNESS_PROBE_MS ||
        5 * 60 * 1000
    )
  );
  const scanReposIntervalMs = Math.max(
    5000,
    Number(
      repoScanIntervalMs ||
        config.runner?.repoScanIntervalMs ||
        process.env.HANDOFF_REPO_SCAN_MS ||
        60000
    )
  );
  const configuredDefaultHarness = normalizeHarnessId(
    harness || config.runner?.harness,
    DEFAULT_HARNESS_ID
  );
  const configuredTransport = String(transport || config.runner?.transport || 'acp').toLowerCase();
  const effectiveTransport =
    spawnFn && !transport ? 'stream-json' : configuredTransport === 'stream-json' ? 'stream-json' : 'acp';
  const effectiveSpawnFn = spawnFn || spawnStreamingAgent;
  const effectiveMode = mode || config.runner?.mode || 'auto';
  const effectiveModel = model !== undefined ? model : config.runner?.model || '';
  const effectiveTimeout =
    timeoutSeconds !== undefined ? timeoutSeconds : config.runner?.timeoutSeconds || 0;
  const effectiveIdleTimeout = parseNonNegativeNumber(
    idleTimeoutSeconds !== undefined ? idleTimeoutSeconds : config.runner?.idleTimeoutSeconds,
    DEFAULT_ACP_IDLE_TIMEOUT_SECONDS
  );
  const effectiveMaxStallRetries = parseNonNegativeNumber(
    maxStallRetries !== undefined ? maxStallRetries : config.runner?.maxStallRetries,
    DEFAULT_ACP_MAX_STALL_RETRIES,
    { integer: true }
  );

  const explicitTransportArg = transport ? String(transport).trim().toLowerCase() : '';
  const harnessOverrides = {
    ...(config.runner?.harnesses || {}),
    agy: {
      ...(config.runner?.harnesses?.agy || {}),
      command: agentCommand || config.runner?.harnesses?.agy?.command || 'agy',
      transport: effectiveTransport,
    },
  };
  if (explicitTransportArg && configuredDefaultHarness !== DEFAULT_HARNESS_ID) {
    harnessOverrides[configuredDefaultHarness] = {
      ...(harnessOverrides[configuredDefaultHarness] || {}),
      transport: explicitTransportArg === 'stream-json' ? 'stream-json' : 'acp',
    };
  }
  const registry = harnessRegistry || createDefaultHarnessRegistry({ overrides: harnessOverrides });

  const liveProjectPaths = { ...(config.projectPaths || {}) };
  const provisionedPaths = {};
  const startedAt = new Date().toISOString();
  let latestCwdByProject = { ...liveProjectPaths };
  let latestProjectsDir = searchRoot || getDefaultProjectsDir(config);
  let runnerStatus = 'online';
  let restartInProgress = null;
  let restartPromise = null;
  let triggerLoopExit = null;
  let forceDrainTrigger = null;
  const completingSessionIds = new Set();
  const claimedSessionIds = new Set();
  let pollingBusy = false;
  const terminalEnabledOpt =
    enableTerminal !== undefined ? Boolean(enableTerminal) : Boolean(config.terminal?.enabled);
  const terminalClient = createRunnerTerminalClient({
    serverUrl: config.serverUrl,
    runnerId,
    token: config.runnerToken || '',
    enabled: terminalEnabledOpt,
    maxSessions: config.terminal?.maxSessions,
    idleTimeoutMs: config.terminal?.idleTimeoutMs,
    maxDurationMs: config.terminal?.maxDurationMs,
    getCwdContext: () => ({
      cwdByProject: latestCwdByProject,
      projectsDir: latestProjectsDir,
    }),
    logger,
    ...terminalClientOptions,
  });
  let ghStatusCache = { installed: false, authenticated: false, version: '' };
  const modelCachePath = getModelCachePath(logsDir);
  let harnessDetectionCache = {
    defaultHarness: configuredDefaultHarness,
    defaultModel: '',
    harnesses: registry.getStaticCatalog(),
    installedIds: [],
    probedAt: null,
  };
  const runtimeQuotaSignals = new Map(); // harnessId -> latest quotaAlert
  let quotaProbeCache = null;
  let discoveredReposCache = { roots: [], repos: [], scannedAt: null };
  let provisioningBusy = false;
  let pendingDiscoveryHeartbeat = null;

  async function refreshHarnessDetection() {
    try {
      const detected = detectHarnessesFn
        ? await detectHarnessesFn({
            registry,
            overrides: harnessOverrides,
            defaultHarness: configuredDefaultHarness,
            modelCachePath,
          })
        : await registry.detectAll({
            overrides: harnessOverrides,
            defaultHarness: configuredDefaultHarness,
            modelCachePath,
          });
      const harnessesList = Array.isArray(detected?.harnesses)
        ? detected.harnesses
        : registry.getStaticCatalog();
      const resolvedDefault = detected?.defaultHarness || configuredDefaultHarness;
      const defaultEntry =
        harnessesList.find((h) => h.id === resolvedDefault) || harnessesList[0] || null;
      const resolvedDefaultModel =
        detected?.defaultModel ||
        defaultEntry?.defaultModel ||
        defaultEntry?.models?.find((m) => m.isDefault)?.id ||
        defaultEntry?.models?.[0]?.id ||
        '';
      harnessDetectionCache = {
        defaultHarness: resolvedDefault,
        defaultModel: resolvedDefaultModel,
        harnesses: harnessesList,
        installedIds: Array.isArray(detected?.installedIds)
          ? detected.installedIds
          : harnessesList.filter((h) => h.installed).map((h) => h.id),
        probedAt: detected?.probedAt || new Date().toISOString(),
      };
    } catch {
      const fallbackList = harnessDetectionCache.harnesses?.length
        ? harnessDetectionCache.harnesses
        : registry.getStaticCatalog();
      harnessDetectionCache = {
        defaultHarness: harnessDetectionCache.defaultHarness || configuredDefaultHarness,
        defaultModel: harnessDetectionCache.defaultModel || '',
        harnesses: fallbackList,
        installedIds: harnessDetectionCache.installedIds || [],
        probedAt: harnessDetectionCache.probedAt || new Date().toISOString(),
      };
    }
    const cachedAcp = readAcpModelCache(modelCachePath);
    if (Object.keys(cachedAcp.harnesses || {}).length > 0) {
      const overlaid = applyCachedAcpModelsToDetection(harnessDetectionCache, cachedAcp);
      harnessDetectionCache = overlaid.detection;
    }
    return harnessDetectionCache;
  }

  function handleDiscoveredConfig(discovered) {
    if (!discovered || typeof discovered !== 'object') return;
    const targetHarness = normalizeHarnessId(discovered.harness, configuredDefaultHarness);
    if (!targetHarness) return;
    const mergedEntry = mergeAcpDiscoveredIntoCache(modelCachePath, targetHarness, discovered);
    if (!mergedEntry) return;
    const overlaid = applyCachedAcpModelsToDetection(harnessDetectionCache, {
      harnesses: { [targetHarness]: mergedEntry },
    });
    harnessDetectionCache = overlaid.detection;
    if (overlaid.changed) {
      logger.log(
        `[runner] Passively captured ${mergedEntry.models.length} live ACP model(s) for ${targetHarness}${mergedEntry.defaultModel ? ` (default: ${mergedEntry.defaultModel})` : ''}`
      );
      const hb = sendHeartbeat(latestCwdByProject, getLiveConfig()).catch(() => {});
      pendingDiscoveryHeartbeat = hb;
      hb.finally(() => {
        if (pendingDiscoveryHeartbeat === hb) pendingDiscoveryHeartbeat = null;
      });
    }
  }

  async function refreshDiscoveredRepos(cwdByProject = latestCwdByProject, liveCfg = null) {
    const effectiveCfg = liveCfg || getLiveConfig();
    const roots = getWorkspaceRoots(effectiveCfg, { searchRoot });
    try {
      const scanRes = discoverReposFn
        ? await discoverReposFn({ roots, mappedPaths: cwdByProject, config: effectiveCfg })
        : await scanWorkspaceRootsForGitRepos({ roots, mappedPaths: cwdByProject });
      discoveredReposCache = {
        roots: Array.isArray(scanRes?.roots) ? scanRes.roots : roots,
        repos: Array.isArray(scanRes?.repos) ? scanRes.repos : [],
        scannedAt: scanRes?.scannedAt || new Date().toISOString(),
      };
    } catch (err) {
      logger.error(`[runner] Local git repo scan failed: ${err.message}`);
      discoveredReposCache = {
        roots,
        repos: discoveredReposCache.repos || [],
        scannedAt: discoveredReposCache.scannedAt,
      };
    }
    return discoveredReposCache;
  }

  async function refreshQuotaProbes() {
    try {
      const args = {
        harnesses: harnessDetectionCache.harnesses || [],
        overrides: harnessOverrides,
        runtimeSignals: runtimeQuotaSignals,
        intervalMs: quotaIntervalMs,
      };
      quotaProbeCache = probeQuotasFn
        ? await probeQuotasFn(args)
        : await probeAllHarnessQuotas(args);
    } catch (err) {
      logger.error(`[runner] Quota probe failed: ${err.message}`);
    }
    return quotaProbeCache;
  }

  const getClaimableHarnesses = () => {
    // If tests injected mock spawnFn / acpSpawnFn without live binaries, ensure configured default is claimable
    const ids = new Set(harnessDetectionCache.installedIds || []);
    if (ids.size === 0 || spawnFn || acpSpawnFn !== spawnAcpAgent) {
      ids.add(configuredDefaultHarness);
    }
    return Array.from(ids);
  };

  const getLiveConfig = () => {
    if (!reloadConfig) {
      return {
        ...config,
        projectsDir: searchRoot || getDefaultProjectsDir(config),
        projectPaths: { ...liveProjectPaths, ...provisionedPaths },
      };
    }
    try {
      const fresh = loadConfig();
      return {
        ...config,
        projectsDir: searchRoot || getDefaultProjectsDir(fresh),
        workspaceRoots:
          Array.isArray(fresh.workspaceRoots) && fresh.workspaceRoots.length > 0
            ? fresh.workspaceRoots
            : config.workspaceRoots || [],
        projectPaths: {
          ...(fresh.projectPaths || {}),
          ...provisionedPaths,
        },
      };
    } catch {
      return {
        ...config,
        projectsDir: searchRoot || getDefaultProjectsDir(config),
        projectPaths: { ...liveProjectPaths, ...provisionedPaths },
      };
    }
  };

  const activeChildren = new Map(); // sessionId -> { child, cancelled, cancel }
  const inFlightPromises = new Set();
  const askInFlightPromises = new Set();
  const getAllInFlightPromises = () => [
    ...Array.from(inFlightPromises),
    ...Array.from(askInFlightPromises),
  ];

  const cancelActiveEntry = (sessionId, { signal = 'SIGTERM' } = {}) => {
    const entry = activeChildren.get(sessionId);
    if (!entry) return;
    if (signal === 'SIGKILL') {
      entry.cancelled = true;
      try {
        entry.child?.kill?.('SIGKILL');
      } catch {
        // Ignore
      }
      return;
    }
    if (!entry.cancelled) {
      entry.cancelled = true;
      try {
        if (typeof entry.cancel === 'function') {
          entry.cancel();
        } else {
          entry.child?.kill?.('SIGTERM');
        }
      } catch {
        // Ignore
      }
    }
  };

  async function discoverMappedProjects() {
    const liveCfg = getLiveConfig();
    const { projects } = await client.request('/api/projects');
    const cwdByProject = {};
    for (const p of projects || []) {
      const resolved = resolveProjectPath(p.slug, p, liveCfg, searchRoot);
      if (resolved) cwdByProject[p.slug] = resolved.path;
    }
    // Always register 'general' (Workspace Agent) so cross-project coordination is claimable
    if (!cwdByProject.general) {
      cwdByProject.general = findCommonWorkspaceRoot(cwdByProject, TOOL_ROOT);
    }
    latestCwdByProject = { ...cwdByProject };
    latestProjectsDir = liveCfg.projectsDir;
    return { projects: projects || [], cwdByProject, liveCfg };
  }

  async function sendHeartbeat(cwdByProject, liveCfg = null, { commandAck = null, retry = false } = {}) {
    const effectiveCfg = liveCfg || getLiveConfig();
    try {
      const activeSessionIds = Array.from(
        new Set([...claimedSessionIds, ...activeChildren.keys(), ...completingSessionIds])
      );
      const payload = {
        id: runnerId,
        name: runnerName,
        hostname: os.hostname(),
        maxConcurrency: concurrency,
        status: runnerStatus,
        activeSessionIds,
        capabilities: {
          projects: Object.keys(cwdByProject),
          projectPaths: cwdByProject,
          projectsDir: effectiveCfg.projectsDir,
          workspaceRoots:
            discoveredReposCache.roots?.length > 0
              ? discoveredReposCache.roots
              : getWorkspaceRoots(effectiveCfg, { searchRoot }),
          discoveredRepos: discoveredReposCache.repos || [],
          discoveredAt: discoveredReposCache.scannedAt || null,
          agent: agentCommand,
          defaultHarness: harnessDetectionCache.defaultHarness || configuredDefaultHarness,
          defaultModel: harnessDetectionCache.defaultModel || '',
          modelsProbedAt: harnessDetectionCache.probedAt || null,
          harnesses: harnessDetectionCache.harnesses || [],
          installedHarnesses: harnessDetectionCache.installedIds || [],
          quota: quotaProbeCache || null,
          transport: effectiveTransport,
          interactivePermissions: effectiveTransport === 'acp',
          hasGh: Boolean(ghStatusCache.installed),
          ghAuthenticated: Boolean(ghStatusCache.authenticated),
          bootId,
          pid: process.pid,
          startedAt,
          managedBy: supervisor,
          canRestart: true,
          activeSessionIds,
          ...terminalClient.getCapabilities(),
        },
      };
      if (commandAck) payload.commandAck = commandAck;
      const doHeartbeat = () =>
        client.request('/api/runner/heartbeat', {
          method: 'POST',
          body: payload,
        });
      const res = retry
        ? await requestWithRetry(doHeartbeat, {
            maxAttempts: 3,
            baseDelayMs: 300,
            maxDelayMs: 1500,
          })
        : await doHeartbeat();
      // Honor any cancellation requests immediately (and reconcile orphaned sessions no longer running here)
      for (const sid of res.cancelSessionIds || []) {
        const entry = activeChildren.get(sid);
        if (entry) {
          if (!entry.cancelled) {
            logger.log(`[runner] Cancelling active session ${sid} as requested by user.`);
            cancelActiveEntry(sid);
          }
        } else if (claimedSessionIds.has(sid)) {
          // Session was just claimed and is still spawning; wait for onSpawn before cancelling/reconciling
          logger.log(`[runner] Deferring cancel for newly claimed session ${sid} until spawn completes.`);
        } else if (!completingSessionIds.has(sid)) {
          logger.log(`[runner] Reconciling orphaned cancelled session ${sid} (no active process on runner).`);
          completingSessionIds.add(sid);
          client
            .request(`/api/runner/sessions/${sid}/complete`, {
              method: 'POST',
              body: {
                status: 'cancelled',
                exitCode: 0,
                finalMessage: 'Orphaned session reconciled as cancelled (runner process already exited).',
              },
            })
            .catch((err) => {
              logger.error(`[runner] Failed to reconcile orphaned session ${sid}: ${err.message}`);
            })
            .finally(() => {
              completingSessionIds.delete(sid);
            });
        }
      }
      if (!commandAck && res.pendingCommand && res.pendingCommand.action === 'restart') {
        if (
          restartInProgress &&
          res.pendingCommand.mode === 'force' &&
          restartInProgress.mode !== 'force'
        ) {
          logger.log('[runner] Upgrading draining restart to force-restart; cancelling active sessions.');
          const mergedUpdate = Boolean(res.pendingCommand.update || restartInProgress.update);
          restartInProgress = { ...res.pendingCommand, update: mergedUpdate };
          for (const [sid, entry] of activeChildren.entries()) {
            if (entry && !entry.cancelled) cancelActiveEntry(sid);
          }
          // ACK the new force-restart command immediately so the server stops re-delivering it as pending
          sendHeartbeat(cwdByProject, effectiveCfg, {
            commandAck: { id: restartInProgress.id, status: 'draining', bootId },
          }).catch(() => {});
          if (typeof forceDrainTrigger === 'function') {
            forceDrainTrigger();
          }
        } else if (!restartInProgress) {
          handleRestartCommand(res.pendingCommand, cwdByProject, effectiveCfg).catch((err) => {
            logger.error(`[runner] Restart handler error: ${err.message}`);
          });
        }
      }
      return res;
    } catch (err) {
      logger.error(`[runner] Heartbeat failed: ${err.message}`);
      return null;
    }
  }

  function handleRestartCommand(command, cwdByProject = latestCwdByProject, liveCfg = null) {
    if (!command || restartInProgress) return restartPromise || Promise.resolve();
    restartInProgress = { ...command };
    restartPromise = (async () => {
      const initialMode = command.mode === 'force' ? 'force' : 'graceful';
      logger.log(
        `[runner] Remote restart requested (id=${command.id.slice(0, 8)}, mode=${initialMode}, update=${Boolean(command.update)}, by=${command.requestedBy || 'user'}).`
      );

      if (initialMode === 'force' && activeChildren.size > 0) {
        for (const [sid, entry] of activeChildren.entries()) {
          if (entry && !entry.cancelled) {
            logger.log(`[runner] Force-cancelling active session ${sid} for restart.`);
            cancelActiveEntry(sid);
          }
        }
      }

      const activeCount = inFlightPromises.size + askInFlightPromises.size;
      if (activeCount > 0) {
        runnerStatus = 'draining';
        await sendHeartbeat(cwdByProject, liveCfg, {
          commandAck: { id: command.id, status: 'draining', bootId },
        });
        logger.log(`[runner] Draining ${activeCount} active session(s) before restart…`);

        // Wait for active sessions (both normal and overflow ask pools) to settle
        const allSettled = Promise.allSettled(getAllInFlightPromises());
        const waitWithForceDeadline = new Promise((resolve) => {
          let done = false;
          let killTimer = null;
          let graceTimer = null;
          const finish = () => {
            if (done) return;
            done = true;
            if (killTimer) clearTimeout(killTimer);
            if (graceTimer) clearTimeout(graceTimer);
            forceDrainTrigger = null;
            resolve();
          };
          const armForceTimeout = () => {
            if (done || killTimer) return;
            const deadlineMs = Math.max(200, Number(forceDrainTimeoutMs || 5000));
            killTimer = setTimeout(() => {
              if (done) return;
              if (activeChildren.size > 0) {
                logger.error(
                  `[runner] Force-drain timeout (${deadlineMs}ms) reached; sending SIGKILL to ${activeChildren.size} stubborn child process(es).`
                );
                for (const sid of activeChildren.keys()) {
                  cancelActiveEntry(sid, { signal: 'SIGKILL' });
                }
              }
              graceTimer = setTimeout(finish, 400);
              if (graceTimer.unref) graceTimer.unref();
            }, deadlineMs);
            if (killTimer.unref) killTimer.unref();
          };
          forceDrainTrigger = armForceTimeout;
          allSettled.then(finish);
          if ((restartInProgress || command).mode === 'force') {
            armForceTimeout();
          }
        });
        await waitWithForceDeadline;
      }

      const activeCmd = restartInProgress || command;
      const shouldUpdate = Boolean(activeCmd.update);

      if (shouldUpdate && !dryRun) {
        try {
          logger.log('[runner] Pulling latest Handoff code before restart…');
          const upd = await updateRunnerFn({ repoRoot: TOOL_ROOT, logger });
          logger.log(
            `[runner] Update check complete: ${upd?.updated ? `${upd.beforeSha} -> ${upd.afterSha}` : 'already up to date'}${upd?.depsInstalled ? ' (deps updated)' : ''}.`
          );
        } catch (err) {
          logger.error(`[runner] Auto-update failed; aborting restart: ${err.message}`);
          runnerStatus = 'online';
          restartInProgress = null;
          restartPromise = null;
          await sendHeartbeat(cwdByProject, liveCfg, {
            commandAck: { id: activeCmd.id, status: 'failed', bootId, error: err.message },
            retry: true,
          });
          return;
        }
      }

      runnerStatus = 'restarting';
      await sendHeartbeat(cwdByProject, liveCfg, {
        commandAck: { id: activeCmd.id, status: 'restarting', bootId },
        retry: true,
      });
      terminalClient.stop('runner_restarting');

      try {
        if (typeof onRestartFn === 'function') {
          await onRestartFn({ command: activeCmd, bootId, supervisor });
        } else if (!once && !dryRun && supervisor === 'manual') {
          try {
            logger.log('[runner] Spawning detached replacement runner process…');
            const replacement = nodeSpawn(process.execPath, process.argv.slice(1), {
              cwd: process.cwd(),
              env: process.env,
              detached: true,
              stdio: 'ignore',
            });
            replacement.on('error', (err) => {
              logger.error(`[runner] Detached replacement runner failed to spawn: ${err.message}`);
            });
            replacement.unref();
          } catch (err) {
            logger.error(`[runner] Failed to spawn replacement process: ${err.message}`);
          }
        } else {
          logger.log(`[runner] Exiting cleanly so ${supervisor} restarts the runner…`);
        }
      } catch (err) {
        logger.error(`[runner] Restart hook error: ${err.message}`);
      } finally {
        if (typeof triggerLoopExit === 'function') {
          triggerLoopExit({ restarted: true, command: activeCmd });
        }
      }
    })();
    return restartPromise;
  }

  async function pollProjectProvisions() {
    if (provisioningBusy || dryRun) return false;
    let processedAny = false;
    provisioningBusy = true;
    try {
      while (true) {
        let claimRes;
        try {
          claimRes = await client.request('/api/runner/projects/claim', {
            method: 'POST',
            body: { runnerId },
          });
        } catch (err) {
          // Gracefully ignore if connected to an older server without this endpoint
          if (err.status !== 404) {
            logger.error(`[runner] Project provision claim failed: ${err.message}`);
          }
          break;
        }
        if (!claimRes?.claimed) break;
        processedAny = true;

        const { provision, project } = claimRes.claimed;
        const liveCfg = getLiveConfig();
        logger.log(
          `[runner] Provisioning project "${provision.project_slug}" (action=${provision.action}, github=${provision.github_visibility})…`
        );

        try {
          const result = await provisionProjectFn({
            slug: provision.project_slug,
            name: project?.name || provision.project_slug,
            description: project?.description || '',
            repo: provision.repo_url || project?.repo || '',
            defaultBranch: provision.default_branch || project?.default_branch || 'main',
            localPath: provision.local_path || '',
            projectsDir: liveCfg.projectsDir,
            action: provision.action,
            githubVisibility: provision.github_visibility || 'none',
            githubOwner: provision.options?.githubOwner || '',
            initReadme: provision.options?.initReadme !== false,
            skipGit: Boolean(provision.options?.skipGit),
            saveMapping: saveProvisionMapping,
            logger,
          });

          if (result?.path) {
            liveProjectPaths[provision.project_slug] = result.path;
            if (!saveProvisionMapping) {
              provisionedPaths[provision.project_slug] = result.path;
            }
          }

          await client.request(`/api/runner/projects/${provision.id}/complete`, {
            method: 'POST',
            body: {
              status: 'completed',
              resultPath: result?.path || '',
              resultRepoUrl: result?.repoUrl || '',
              defaultBranch: result?.defaultBranch || '',
              log: result?.log || '',
            },
          });

          logger.log(
            `[runner] Provisioned "${provision.project_slug}" -> ${result?.path || '(done)'}${result?.repoUrl ? ` (${result.repoUrl})` : ''}`
          );

          // Immediately advertise the newly mapped project & refreshed discovery in heartbeat
          try {
            const { cwdByProject, liveCfg: refreshedCfg } = await discoverMappedProjects();
            await refreshDiscoveredRepos(cwdByProject, refreshedCfg);
            await sendHeartbeat(cwdByProject, refreshedCfg);
          } catch {
            // Best-effort immediate heartbeat
          }
        } catch (err) {
          logger.error(
            `[runner] Project provision failed for "${provision.project_slug}": ${err.message}`
          );
          await client
            .request(`/api/runner/projects/${provision.id}/complete`, {
              method: 'POST',
              body: {
                status: 'failed',
                error: err.message || 'Provisioning failed',
              },
            })
            .catch(() => {});
        }
      }
    } finally {
      provisioningBusy = false;
    }
    return processedAny;
  }

  async function executeClaimedSession(claimed, cwdByProject = {}) {
    const {
      session,
      item,
      project,
      recentMessages,
      unreadAgentNotes = [],
      projectContext = null,
      dispatchPolicy = 'approval',
      harnessSettings = null,
      modelSettings = null,
      resolvedModels = null,
    } = claimed;
    const isAgent = item?.type === ITEM_AGENT_TYPE;
    const isWorkspaceAgent = isAgent && item.project === 'general';
    const isEphemeralAsk = isEphemeralAskSession(session);
    const isPlan = !isEphemeralAsk && session.action === 'plan';
    const isAgentReadOnly = isAgent && (Boolean(session.sandbox) || isPlan || isEphemeralAsk);
    // Ticket Plan mode is prompt-driven (same execution permissions as Work/Orchestrate, differing in prompt & Plan card output);
    // hard read-only sandboxing applies to Project/Workspace Agent Advisor mode, ephemeral asks, or explicitly sandboxed runs.
    const isReadOnlySession = isAgentReadOnly || Boolean(session.sandbox) || isEphemeralAsk;
    const cliPath = path.join(TOOL_ROOT, 'bin/handoff.js');
    const liveCfg = getLiveConfig();
    const cwd =
      session.cwd ||
      cwdByProject[item.project] ||
      resolveProjectPath(item.project, project, liveCfg, searchRoot)?.path ||
      (isWorkspaceAgent ? findCommonWorkspaceRoot(cwdByProject, TOOL_ROOT) : process.cwd());

    const gitSnapshot = isAgent && !isWorkspaceAgent ? collectLocalGitSnapshot(cwd) : null;
    const workspaceSnapshots = isWorkspaceAgent ? collectWorkspaceGitSnapshots(cwdByProject) : [];

    const sessionHarness = normalizeHarnessId(
      session.harness || configuredDefaultHarness,
      DEFAULT_HARNESS_ID
    );
    const adapter = registry.get(sessionHarness);
    const detectedHarnessInfo = (harnessDetectionCache.harnesses || []).find(
      (h) => h.id === sessionHarness
    );
    const harnessOverride = harnessOverrides[sessionHarness] || {};

    // Per-harness resume safety: ephemeral asks ALWAYS start with an empty resumeChatId
    const itemChatHarness = normalizeHarnessId(
      item.chat_harness || (item.chat_id ? DEFAULT_HARNESS_ID : '')
    );
    const resumeChatId = isEphemeralAsk
      ? ''
      : session.external_session_id ||
        (sessionHarness === DEFAULT_HARNESS_ID ? session.agy_conversation_id : '') ||
        (item.chat_id && itemChatHarness === sessionHarness ? item.chat_id : '') ||
        '';
    const effectiveUnreadNotes = isEphemeralAsk
      ? []
      : Array.isArray(unreadAgentNotes)
        ? unreadAgentNotes
        : [];

    const workspaceDefaultHarness = normalizeHarnessId(
      harnessSettings?.defaultHarness || configuredDefaultHarness,
      DEFAULT_HARNESS_ID
    );
    const runnerModelFallback =
      harnessOverride.model ||
      (sessionHarness === configuredDefaultHarness ? effectiveModel : '');
    const effectiveSessionModelInfo = resolveEffectiveModel({
      explicitModel: session.model || resolvedModels?.model || '',
      stickyModel: item?.chat_model || '',
      stickyHarness: item?.chat_pref_harness || '',
      harness: sessionHarness,
      defaultHarness: workspaceDefaultHarness,
      action: session.action,
      isAgent,
      project,
      projectSlug: item?.project || session.project || '',
      modelSettings,
      harnessSettings,
      runnerDefaultModel: runnerModelFallback,
    });
    const sessionModel = effectiveSessionModelInfo.model;

    const effectiveSessionEffortInfo = resolveEffectiveEffort({
      explicitEffort: session.reasoning_effort || resolvedModels?.effort || '',
      stickyEffort: item?.chat_effort || '',
      stickyHarness: item?.chat_pref_harness || '',
      harness: sessionHarness,
      defaultHarness: workspaceDefaultHarness,
      action: session.action,
      isAgent,
      project,
      projectSlug: item?.project || session.project || '',
      modelSettings,
      harnessSettings,
    });
    const sessionEffort = effectiveSessionEffortInfo.effort;

    const resolvedSubagentModels = resolveOrchestratorSubagentModels({
      harness: sessionHarness,
      defaultHarness: workspaceDefaultHarness,
      modelSettings,
      runnerConfig: liveCfg.runner || config.runner,
      detectedHarnessInfo,
      adapter,
      harnessOverride,
    });
    const effectiveResearchModel =
      resolvedSubagentModels.sources.researchModel === 'model_settings'
        ? resolvedSubagentModels.researchModel
        : resolvedModels?.researchModelSource === 'model_settings' && resolvedModels?.researchModel
          ? resolvedModels.researchModel
          : resolvedSubagentModels.researchModel || config.runner?.researchModel || 'flash';
    const effectiveReviewModel =
      resolvedSubagentModels.sources.reviewModel === 'model_settings'
        ? resolvedSubagentModels.reviewModel
        : resolvedModels?.reviewModelSource === 'model_settings' && resolvedModels?.reviewModel
          ? resolvedModels.reviewModel
          : resolvedSubagentModels.reviewModel || config.runner?.reviewModel || 'flash';

    const prompt = buildRunnerPrompt({
      item,
      project,
      session,
      recentMessages,
      unreadAgentNotes: effectiveUnreadNotes,
      projectContext,
      gitSnapshot,
      workspaceSnapshots,
      dispatchPolicy,
      cliPath,
      researchModel: effectiveResearchModel,
      reviewModel: effectiveReviewModel,
      resumeChatId,
    });

    const sessionMode = isAgentReadOnly ? 'plan' : session.mode || effectiveMode;
    const sessionAddDir = isPlan && !isAgent ? '' : TOOL_ROOT;
    const sessionAddDirs = isWorkspaceAgent
      ? Object.entries(cwdByProject)
          .filter(([slug, dir]) => slug !== 'general' && dir && dir !== cwd)
          .map(([, dir]) => dir)
      : [];
    const sessionSandbox = isAgentReadOnly || Boolean(session.sandbox);
    const sessionTransport =
      harnessOverride.transport ||
      (sessionHarness === DEFAULT_HARNESS_ID ? effectiveTransport : '') ||
      detectedHarnessInfo?.defaultTransport ||
      adapter?.defaultTransport ||
      'stream-json';
    const sessionCommand =
      harnessOverride.command ||
      (sessionHarness === DEFAULT_HARNESS_ID ? agentCommand : '') ||
      adapter?.defaultCommand ||
      sessionHarness;

    const logFile = path.join(logsDir, `${session.id}.log`);
    logger.log(
      `[runner] Executing ${item.id} (${item.project} · ${session.action} · ${sessionHarness}/${sessionTransport}${sessionModel ? ` · ${sessionModel}` : ''}${sessionEffort ? ` · effort=${sessionEffort}` : ''}${sessionSandbox ? ', sandbox' : ''}) in ${cwd}`
    );

    if (dryRun) {
      logger.log(`[runner][dry-run] Would execute: ${sessionCommand} (${sessionHarness}) in ${cwd}`);
      return;
    }

    if (!adapter) {
      await client.request(`/api/runner/sessions/${session.id}/complete`, {
        method: 'POST',
        body: {
          status: 'failed',
          exitCode: 1,
          harness: sessionHarness,
          finalMessage: `Unsupported harness "${sessionHarness}" on runner "${runnerName}".`,
          author: sessionHarness,
        },
      });
      return;
    }

    // Batch streaming events so deltas flow smoothly (~250ms) without hammering Postgres
    let pendingEvents = [];
    let flushInFlight = null;
    const drainEvents = async () => {
      while (pendingEvents.length > 0) {
        const batch = pendingEvents;
        pendingEvents = [];
        // Coalesce consecutive text or thought deltas in the same batch
        const coalesced = [];
        for (const ev of batch) {
          const prev = coalesced[coalesced.length - 1];
          if (ev.type === 'delta' && prev && prev.type === 'delta' && !ev.subagentKey && !prev.subagentKey) {
            prev.text += ev.text;
          } else if (
            ev.type === 'thought_delta' &&
            prev &&
            prev.type === 'thought_delta' &&
            ev.thoughtId === prev.thoughtId
          ) {
            prev.text += ev.text;
          } else {
            coalesced.push(ev);
          }
        }
        try {
          const res = await client.request(`/api/runner/sessions/${session.id}/events`, {
            method: 'POST',
            body: { events: coalesced },
          });
          if (res.cancel_requested) {
            cancelActiveEntry(session.id);
          }
        } catch (err) {
          logger.error(`[runner] Event push error (${session.id}): ${err.message}`);
        }
      }
    };
    const flushEvents = async () => {
      while (flushInFlight || pendingEvents.length > 0) {
        if (flushInFlight) {
          await flushInFlight;
        } else if (pendingEvents.length > 0) {
          flushInFlight = drainEvents().finally(() => {
            flushInFlight = null;
          });
          await flushInFlight;
        }
      }
    };

    const flushTimer = setInterval(flushEvents, 250);
    if (flushTimer.unref) flushTimer.unref();

    const runEnv = {
      HANDOFF_SERVER_URL: config.serverUrl,
      HANDOFF_RUNNER_TOKEN: config.runnerToken || '',
      HANDOFF_SESSION_ID: session.id,
      HANDOFF_ITEM_ID: item.id,
      HANDOFF_DEFAULT_BRANCH: project?.default_branch || 'main',
      HANDOFF_DELIVERY_POLICY: normalizeDeliveryPolicy(
        session?.metadata?.delivery_policy,
        DEFAULT_DELIVERY_POLICY
      ),
    };

    const handleSpawn = (child, controller = null) => {
      const prev = activeChildren.get(session.id);
      const alreadyCancelled = Boolean(prev?.cancelled);
      activeChildren.set(session.id, {
        child,
        cancelled: alreadyCancelled,
        cancel: controller?.cancel || null,
      });
      if (alreadyCancelled) {
        try {
          if (typeof controller?.cancel === 'function') controller.cancel();
          else child?.kill?.('SIGTERM');
        } catch {
          // Ignore
        }
      }
      client
        .request(`/api/runner/sessions/${session.id}/runtime`, {
          method: 'POST',
          body: { pid: child?.pid ?? null, cwd },
        })
        .catch(() => {});
    };

    let resolvedSessionModel = String(sessionModel || '').trim();
    let resolvedSessionEffort = String(sessionEffort || '').trim();
    const handleEvents = (events) => {
      for (const ev of events || []) {
        if (ev && ev.type === 'model_resolved' && ev.model && String(ev.model).trim()) {
          resolvedSessionModel = String(ev.model).trim();
          if (ev.effort && String(ev.effort).trim()) {
            resolvedSessionEffort = String(ev.effort).trim();
          }
        } else if (ev && ev.type === 'effort_resolved' && ev.effort && String(ev.effort).trim()) {
          resolvedSessionEffort = String(ev.effort).trim();
        }
      }
      pendingEvents.push(...events);
      if (events.some((e) => e.type !== 'delta' && e.type !== 'thought_delta')) {
        flushEvents();
      }
    };

    const mergeTargetBranch =
      String(session?.metadata?.target_branch || project?.default_branch || 'main').trim() || 'main';
    const mergeSourceBranch = String(
      session?.metadata?.source_branch || item?.code_branch || ''
    ).trim();
    const mergeCodePr = String(session?.metadata?.code_pr || item?.code_pr || '').trim();
    const sessionMergeContext =
      session.action === 'merge' && !isAgent
        ? {
            approved: true,
            mergeProposalId: String(session?.metadata?.merge_proposal_id || '').trim(),
            targetBranch: mergeTargetBranch,
            sourceBranch: mergeSourceBranch,
            codePr: mergeCodePr,
          }
        : null;

    const handlePermissionRequest = async (
      reqInfo,
      { signal, stageSandbox = false, stageKey = '', deliveryBranch = '', deliveryPr = '' } = {}
    ) => {
      const effectiveStageSandbox = Boolean(stageSandbox || sessionSandbox);
      const effectiveStageReadOnly = Boolean(stageSandbox || isReadOnlySession);
      const sessionDeliveryContext =
        !isAgent &&
        session.action === 'orchestrate' &&
        !effectiveStageReadOnly &&
        stageKey === 'stage-deliver'
          ? {
              approved: true,
              stageKey,
              deliveryPolicy: normalizeDeliveryPolicy(
                session?.metadata?.delivery_policy,
                DEFAULT_DELIVERY_POLICY
              ),
              targetBranch: mergeTargetBranch,
              sourceBranch: String(deliveryBranch || mergeSourceBranch || '').trim(),
              codePr: String(deliveryPr || mergeCodePr || '').trim(),
              repoOwnerSlug: parseRepoOwnerSlug(project?.repo || ''),
            }
          : null;
      const policyDecision = evaluatePermissionRequest(reqInfo, {
        isAgent,
        isEphemeralAsk,
        action: session.action,
        sandbox: effectiveStageSandbox,
        readOnly: effectiveStageReadOnly,
        stageKey,
        mergeContext: sessionMergeContext,
        deliveryContext: sessionDeliveryContext,
        dispatchPolicy,
        cliPath,
        cwd,
      });

      if (policyDecision.decision === 'allow') {
        logger.log(
          `[runner] Auto-allowed permission on ${item.id} (${reqInfo.title || reqInfo.toolName}): ${policyDecision.reason}`
        );
        return policyDecision.resolution;
      }

      if (policyDecision.decision === 'deny' || (isEphemeralAsk && policyDecision.decision === 'ask')) {
        const denyReason =
          policyDecision.decision === 'deny'
            ? policyDecision.reason
            : `Blocked in ephemeral read-only ask session (non-interactive fail-closed): ${policyDecision.reason}`;
        const denyRule =
          policyDecision.decision === 'deny' ? policyDecision.rule : 'ephemeral_ask_fail_closed';
        const denyResolution =
          policyDecision.decision === 'deny'
            ? policyDecision.resolution
            : selectPermissionOption(reqInfo?.options, 'deny', { reason: denyReason });
        logger.log(
          `[runner] Auto-denied permission on ${item.id} (${reqInfo.title || reqInfo.toolName}): ${denyReason}`
        );
        handleEvents([
          {
            type: 'message',
            senderType: 'agent',
            senderName: 'permission gate',
            kind: 'tool_result',
            content: denyReason,
            metadata: {
              call_id: reqInfo.toolCallId || undefined,
              is_error: true,
              auto_denied: true,
              policy_rule: denyRule,
            },
          },
        ]);
        return denyResolution;
      }

      await flushEvents();
      const permAuthor =
        session.action === 'orchestrate'
          ? `agent:${sessionHarness}-orchestrator`
          : `agent:${sessionHarness}`;
      const created = await client.request(
        `/api/runner/sessions/${session.id}/permission-request`,
        {
          method: 'POST',
          body: {
            ...reqInfo,
            author: permAuthor,
          },
          signal,
        }
      );
      const proposalId = created?.proposal?.id;
      if (!proposalId) {
        return { outcome: 'cancelled' };
      }

      logger.log(
        `[runner] Waiting for Handoff approval on ${item.id} (${reqInfo.title || reqInfo.toolName}, proposal ${proposalId.slice(0, 8)})`
      );

      while (!signal?.aborted && !activeChildren.get(session.id)?.cancelled) {
        try {
          const poll = await client.request(
            `/api/runner/sessions/${session.id}/permissions/${encodeURIComponent(proposalId)}?waitMs=${Math.max(100, Number(permissionWaitMs || 20000))}`,
            { signal }
          );
          if (poll.cancel_requested) {
            cancelActiveEntry(session.id);
            return { outcome: 'cancelled' };
          }
          if (poll.status === 'approved' || poll.status === 'rejected') {
            logger.log(
              `[runner] Permission ${poll.status} on ${item.id}: ${poll.resolution?.optionName || poll.resolution?.outcome || poll.status}`
            );
            return poll.resolution || { outcome: 'cancelled' };
          }
        } catch (err) {
          if (signal?.aborted || activeChildren.get(session.id)?.cancelled) {
            return { outcome: 'cancelled' };
          }
          logger.error(`[runner] Permission poll error (${session.id}): ${err.message}`);
          await new Promise((r) => {
            const t = setTimeout(r, 1500);
            if (t.unref) t.unref();
            signal?.addEventListener?.('abort', () => {
              clearTimeout(t);
              r();
            }, { once: true });
          });
        }
      }
      return { outcome: 'cancelled' };
    };

    const useCrossHarnessOrchestrator =
      session.action === 'orchestrate' && !isAgent;
    const isTicketPlan = isPlan && !isAgent;
    const isAgentPlan = isPlan && isAgent;
    const isTicketWork = session.action === 'work' && !isAgent;
    const orchestrationPipeline =
      useCrossHarnessOrchestrator || isTicketPlan || isAgentPlan || isTicketWork
        ? resolveOrchestrationPipeline({
            session,
            item,
            project,
            recentMessages,
            config: liveCfg,
            harnessSettings,
            modelSettings,
            registry,
            harnessDetectionCache,
            harnessOverrides,
            configuredDefaultHarness,
            effectiveTransport,
            effectiveModel,
            agentCommand,
            allowUninstalled: Boolean(spawnFn || acpSpawnFn !== spawnAcpAgent),
          })
        : null;

    const submitMergeProposal = async (proposalBody) =>
      requestWithRetry(
        () =>
          client.request('/api/proposals', {
            method: 'POST',
            body: proposalBody,
          }),
        completeRetryOptions
      );

    const sessionIdleTimeout = parseNonNegativeNumber(
      idleTimeoutSeconds !== undefined
        ? idleTimeoutSeconds
        : liveCfg?.runner?.idleTimeoutSeconds ?? effectiveIdleTimeout,
      DEFAULT_ACP_IDLE_TIMEOUT_SECONDS
    );
    const sessionMaxStallRetries = parseNonNegativeNumber(
      maxStallRetries !== undefined
        ? maxStallRetries
        : liveCfg?.runner?.maxStallRetries ?? effectiveMaxStallRetries,
      DEFAULT_ACP_MAX_STALL_RETRIES,
      { integer: true }
    );

    let runRes;
    let wasCancelled = false;
    let stallRecoveryMeta = null;
    try {
      try {
        if (
          useCrossHarnessOrchestrator &&
          orchestrationPipeline &&
          orchestrationPipeline.engine === 'runner'
        ) {
          runRes = await runCrossHarnessOrchestration({
            pipeline: orchestrationPipeline,
            session,
            item,
            project,
            recentMessages,
            unreadAgentNotes: effectiveUnreadNotes,
            cwd,
            logsDir,
            env: runEnv,
            cliPath,
            mode: sessionMode,
            timeoutSeconds: effectiveTimeout,
            idleTimeoutSeconds: sessionIdleTimeout,
            maxStallRetries: sessionMaxStallRetries,
            resumeChatId,
            addDir: sessionAddDir,
            addDirs: sessionAddDirs,
            ghAvailable: Boolean(ghStatusCache.authenticated),
            onSpawn: handleSpawn,
            onEvents: handleEvents,
            onPermissionRequest: handlePermissionRequest,
            onDiscoveredConfig: handleDiscoveredConfig,
            onSubmitMergeProposal: submitMergeProposal,
            inspectRepoStateFn,
            checkReadinessFn,
            isCancelled: () => Boolean(activeChildren.get(session.id)?.cancelled),
            acpSpawnFn,
            streamSpawnFn: effectiveSpawnFn,
            logger,
          });
        } else if ((isTicketPlan || isAgentPlan) && orchestrationPipeline?.stages?.review?.enabled) {
          runRes = await runPlanWithReview({
            plannerTarget: {
              stage: 'plan',
              enabled: true,
              harness: sessionHarness,
              requestedHarness: sessionHarness,
              model: sessionModel,
              reasoningEffort: sessionEffort,
              transport: sessionTransport,
              command: sessionCommand,
              adapter,
              fallbackReason: '',
            },
            reviewTarget: orchestrationPipeline.stages.review,
            planPrompt: prompt,
            planScope: isAgentPlan ? 'agent' : 'ticket',
            session,
            item,
            project,
            cwd,
            logsDir,
            env: runEnv,
            mode: isAgentPlan ? 'plan' : sessionMode,
            sandbox: isAgentPlan ? true : sessionSandbox,
            timeoutSeconds: effectiveTimeout,
            idleTimeoutSeconds: sessionIdleTimeout,
            maxStallRetries: sessionMaxStallRetries,
            resumeChatId,
            addDir: sessionAddDir,
            addDirs: sessionAddDirs,
            onSpawn: handleSpawn,
            onEvents: handleEvents,
            onPermissionRequest: handlePermissionRequest,
            onDiscoveredConfig: handleDiscoveredConfig,
            isCancelled: () => Boolean(activeChildren.get(session.id)?.cancelled),
            acpSpawnFn,
            streamSpawnFn: effectiveSpawnFn,
            logger,
          });
        } else if (isTicketWork && orchestrationPipeline?.stages?.review?.enabled) {
          runRes = await runQuickWorkWithReview({
            implementTarget: {
              stage: 'implement',
              enabled: true,
              harness: sessionHarness,
              requestedHarness: sessionHarness,
              model: sessionModel,
              reasoningEffort: sessionEffort,
              transport: sessionTransport,
              command: sessionCommand,
              adapter,
              fallbackReason: '',
            },
            reviewTarget: orchestrationPipeline.stages.review,
            implementPrompt: prompt,
            maxReviewCycles: orchestrationPipeline.maxReviewCycles,
            session,
            item,
            project,
            cwd,
            logsDir,
            env: runEnv,
            cliPath,
            mode: sessionMode,
            sandbox: sessionSandbox,
            timeoutSeconds: effectiveTimeout,
            idleTimeoutSeconds: sessionIdleTimeout,
            maxStallRetries: sessionMaxStallRetries,
            resumeChatId,
            addDir: sessionAddDir,
            addDirs: sessionAddDirs,
            onSpawn: handleSpawn,
            onEvents: handleEvents,
            onPermissionRequest: handlePermissionRequest,
            onDiscoveredConfig: handleDiscoveredConfig,
            inspectRepoStateFn,
            isCancelled: () => Boolean(activeChildren.get(session.id)?.cancelled),
            acpSpawnFn,
            streamSpawnFn: effectiveSpawnFn,
            logger,
          });
        } else {
          let attemptPrompt = prompt;
          let attemptResumeId = resumeChatId;
          let stallRetriesUsed = 0;

          while (true) {
            const attemptRes = await adapter.runTurn({
              command: sessionCommand,
              transport: sessionTransport,
              cwd,
              logFile,
              env: runEnv,
              prompt: attemptPrompt,
              mode: sessionMode,
              model: sessionModel,
              reasoningEffort: sessionEffort,
              effort: sessionEffort,
              resumeSessionId: attemptResumeId,
              resumeChatId: attemptResumeId,
              addDir: sessionAddDir,
              addDirs: sessionAddDirs,
              sandbox: sessionSandbox,
              timeoutSeconds: effectiveTimeout,
              idleTimeoutSeconds: sessionIdleTimeout,
              onSpawn: handleSpawn,
              onEvents: handleEvents,
              onPermissionRequest: handlePermissionRequest,
              onDiscoveredConfig: handleDiscoveredConfig,
              acpSpawnFn,
              streamSpawnFn: effectiveSpawnFn,
            });
            if (attemptRes?.discoveredConfig) {
              handleDiscoveredConfig({ harness: sessionHarness, ...attemptRes.discoveredConfig });
            }
            runRes = runRes ? mergeStallAttemptResults(runRes, attemptRes) : attemptRes;

            const cancelledNow = Boolean(activeChildren.get(session.id)?.cancelled);
            const stallDecision = canAutoResumeStall({
              result: attemptRes,
              cancelled: cancelledNow,
              action: session.action,
              isEphemeralAsk,
              retriesUsed: stallRetriesUsed,
              maxStallRetries: sessionMaxStallRetries,
            });

            if (!stallDecision.allowed) {
              if (attemptRes?.stalled && !cancelledNow) {
                const stallErr = formatStallFailureMessage({
                  idleDurationMs: attemptRes.idleDurationMs,
                  lastToolCallTitle: attemptRes.lastToolCallTitle,
                  retriesUsed: stallRetriesUsed,
                  maxRetries: sessionMaxStallRetries,
                  skipReason: stallDecision.reason,
                });
                runRes = {
                  ...runRes,
                  ok: false,
                  code: runRes.code || 1,
                  stalled: true,
                  error: stallErr,
                };
                stallRecoveryMeta = {
                  stalled: true,
                  retries: stallRetriesUsed,
                  recovered: false,
                  reason: stallDecision.reason,
                  idle_duration_ms: Number(attemptRes.idleDurationMs || 0),
                  ...(attemptRes.lastToolCallTitle
                    ? { last_tool_call: attemptRes.lastToolCallTitle }
                    : {}),
                };
              } else if (stallRetriesUsed > 0) {
                stallRecoveryMeta = {
                  stalled: false,
                  retries: stallRetriesUsed,
                  recovered: Boolean(runRes.ok),
                };
              }
              break;
            }

            stallRetriesUsed += 1;
            const resumeExtId = String(
              runRes.externalSessionId ||
                runRes.conversationId ||
                attemptRes.externalSessionId ||
                attemptRes.conversationId ||
                attemptResumeId ||
                ''
            ).trim();
            const statusEv = buildStallStatusEvent({
              attempt: stallRetriesUsed,
              maxRetries: sessionMaxStallRetries,
              idleDurationMs: attemptRes.idleDurationMs,
              lastToolCallTitle: attemptRes.lastToolCallTitle,
              externalSessionId: resumeExtId,
              harness: sessionHarness,
            });
            logger.log(`[runner] ${statusEv.content}`);
            handleEvents([statusEv]);
            await flushEvents();

            attemptResumeId = resumeExtId;
            attemptPrompt = buildStallRecoveryPrompt({
              itemId: item.id,
              idleDurationMs: attemptRes.idleDurationMs,
              lastToolCallTitle: attemptRes.lastToolCallTitle,
              readOnly: Boolean(
                sessionSandbox || isReadOnlySession || String(sessionMode || '').toLowerCase() === 'plan'
              ),
              hasResumeSession: Boolean(resumeExtId),
              originalPrompt: prompt,
            });
          }
        }
      } catch (err) {
        logger.error(`[runner] Adapter runTurn threw for ${item.id} (${session.id.slice(0, 8)}): ${err.message}`);
        runRes = {
          ok: false,
          code: 1,
          error: err.message || 'Runner execution error',
          response: '',
          stderr: '',
          durationMs: 0,
        };
      } finally {
        clearInterval(flushTimer);
        await flushEvents();
        wasCancelled = Boolean(activeChildren.get(session.id)?.cancelled);
        completingSessionIds.add(session.id);
        activeChildren.delete(session.id);
      }

    const deniedList = Array.isArray(runRes.deniedActions) ? runRes.deniedActions : [];
    const deniedNames = deniedList.map((d) => d.display_name || d.action || 'action').join(', ');
    const stderrNote = runRes.stderr
      ? `\n\n> **Runner stderr:**\n> \`\`\`\n> ${runRes.stderr.slice(0, 600)}\n> \`\`\``
      : '';

    const hasRealResponse = Boolean(runRes.response && runRes.response.trim());
    const shouldInspectQuota =
      !wasCancelled &&
      (!runRes.ok || runRes.stopReason === 'error' || Boolean(runRes.error) || !hasRealResponse);
    const quotaAlert =
      runRes.quotaAlert ||
      (shouldInspectQuota
        ? classifyQuotaError({
            error: runRes.error,
            stderr: runRes.stderr,
            response: !runRes.ok || !hasRealResponse ? runRes.response : '',
            code: runRes.code,
            stopReason: runRes.stopReason,
            harness: runRes.quotaHarness || sessionHarness,
            model: sessionModel,
          })
        : null);
    const quotaAlertHarness = runRes.quotaHarness || sessionHarness;

    if (quotaAlert) {
      runtimeQuotaSignals.set(quotaAlertHarness, quotaAlert);
      await refreshQuotaProbes();
      try {
        await sendHeartbeat(cwdByProject, liveCfg);
      } catch {
        // Non-fatal heartbeat refresh after quota alert
      }
    } else if (runRes.ok && runtimeQuotaSignals.has(sessionHarness)) {
      runtimeQuotaSignals.delete(sessionHarness);
      await refreshQuotaProbes();
      try {
        await sendHeartbeat(cwdByProject, liveCfg);
      } catch {
        // Non-fatal heartbeat refresh after recovery
      }
    }

    let responseText = runRes.response || '';
    let messageKind = isEphemeralAsk ? 'agent_answer' : isPlan ? 'plan' : 'text';
    if (!hasRealResponse) {
      if (wasCancelled) {
        responseText = 'Run stopped by user.';
      } else if (quotaAlert) {
        responseText = quotaAlert.message;
        if (!isEphemeralAsk) messageKind = 'quota_alert';
      } else if (deniedList.length > 0) {
        responseText = `**Blocked by headless permission check:** \`${deniedNames}\` was auto-denied by \`agy\` before the agent could finish.${stderrNote}`;
      } else if (!runRes.ok) {
        responseText = `Agent exited with code ${runRes.code}${runRes.error ? `: ${runRes.error}` : ''}.${stderrNote}`;
      } else {
        responseText = `(Agent completed without a final text message — inspect \`${logFile}\`.)${stderrNote}`;
      }
    } else if (quotaAlert && !runRes.ok) {
      // If response is just an echo of the raw error line (e.g. stream-json "Error: 429..."), replace with structured quota alert
      const trimmedResp = responseText.trim();
      if (/^error\s*:/i.test(trimmedResp) && trimmedResp.length <= 500) {
        responseText = quotaAlert.message;
        if (!isEphemeralAsk) messageKind = 'quota_alert';
      }
    } else if (deniedList.length > 0) {
      responseText += `\n\n> **Blocked Actions:** \`${deniedNames}\` was denied during headless execution.`;
    }
    if (hasRealResponse && !wasCancelled && !quotaAlert && !runRes.ok && runRes.stalled && runRes.error) {
      if (!responseText.includes(runRes.error)) {
        responseText += `\n\n> **ACP Stall Error:** ${runRes.error}`;
      }
    }
    if (isEphemeralAsk) {
      messageKind = 'agent_answer';
      responseText = truncateBusAnswer(responseText, MAX_BUS_ANSWER_CHARS);
    }

    const finalStatus = wasCancelled
      ? 'cancelled'
      : !quotaAlert && runRes.ok && (hasRealResponse || deniedList.length === 0)
        ? 'completed'
        : 'failed';

    const needsApproval =
      !quotaAlert && (deniedList.length > 0 || /(?:^|\n)NEEDS APPROVAL:/i.test(responseText));

    const agentSenderName = isAgent
      ? isWorkspaceAgent
        ? 'Workspace Agent'
        : `${project?.name || item.project} Agent`
      : session.action === 'orchestrate'
        ? `${sessionHarness}-orchestrator`
        : sessionHarness;
    const agentAuthorTag =
      session.action === 'orchestrate'
        ? `agent:${sessionHarness}-orchestrator`
        : `agent:${sessionHarness}`;

    const resolvedExternalSessionId = runRes.externalSessionId || runRes.conversationId || '';
    const resolvedAgyConversationId =
      sessionHarness === DEFAULT_HARNESS_ID ? resolvedExternalSessionId : '';

    let createProposal = null;
    let autoClose = null;
    let mergeVerification = null;

    if (
      session.action === 'merge' &&
      !isAgent &&
      finalStatus === 'completed' &&
      !needsApproval &&
      !wasCancelled &&
      !quotaAlert
    ) {
      mergeVerification =
        typeof verifyMergeFn === 'function'
          ? await verifyMergeFn({
              cwd,
              targetBranch: mergeTargetBranch,
              sourceBranch: mergeSourceBranch,
              codePr: mergeCodePr,
              ghAvailable: Boolean(ghStatusCache.authenticated),
              item,
              session,
            })
          : verifyCompletedMerge({
              cwd,
              targetBranch: mergeTargetBranch,
              sourceBranch: mergeSourceBranch,
              codePr: mergeCodePr,
              ghAvailable: Boolean(ghStatusCache.authenticated),
            });

      if (mergeVerification?.verified) {
        const shaTag = mergeVerification.mergeCommitSha
          ? ` (${mergeVerification.mergeCommitSha})`
          : '';
        const prTag = mergeVerification.prUrl ? ` · PR: ${mergeVerification.prUrl}` : '';
        autoClose = {
          verified: true,
          sourceBranch: mergeSourceBranch,
          targetBranch: mergeTargetBranch,
          codePr: mergeVerification.prUrl || mergeCodePr,
          mergeCommitSha: mergeVerification.mergeCommitSha || '',
          summary: mergeVerification.summary || '',
          note: `Merged ${mergeSourceBranch || item.id} into ${mergeTargetBranch}${shaTag}${prTag}. Auto-closed after verified merge completion.`,
          author: agentAuthorTag,
        };
      } else {
        const reasonText =
          Array.isArray(mergeVerification?.failures) && mergeVerification.failures.length
            ? mergeVerification.failures.join(' ')
            : mergeVerification?.summary || 'Post-merge verification did not pass.';
        responseText += `\n\n> **Merge Verification Failed (Ticket NOT auto-closed):** ${reasonText}`;
        createProposal = {
          mode: 'approval',
          title: `Merge Verification Failed on ${item.id}`,
          summary: `Automatic ticket closure paused because post-merge verification failed: ${reasonText}`,
          author: agentAuthorTag,
          payload: {
            status: 'in_progress',
            chat_id: resolvedExternalSessionId || undefined,
          },
          postChatMessage: true,
        };
      }
    }

    if (isEphemeralAsk) {
      // Strictly suppress auto-proposals on ephemeral read-only ask sessions
      createProposal = null;
    } else if (isPlan && runRes.ok && hasRealResponse && deniedList.length === 0 && !wasCancelled) {
      const planTitle = isAgentPlan
        ? isWorkspaceAgent
          ? 'Workspace Research & Plan'
          : `Research & Plan for ${project?.name || item.project}`
        : `Proposed Plan for ${item.id}`;
      const planHeading = isAgentPlan ? '#### Research & Plan' : '#### Proposed Plan';
      createProposal = {
        mode: 'plan',
        title: planTitle,
        summary: responseText.slice(0, 800),
        author: agentAuthorTag,
        payload: {
          ...(isAgentPlan ? { plan_scope: 'agent' } : {}),
          append_note: `${planHeading}\n\n${responseText}`,
          chat_id: resolvedExternalSessionId || undefined,
        },
        postChatMessage: true,
      };
    } else if (!createProposal && needsApproval && !wasCancelled) {
      createProposal = {
        mode: 'approval',
        title: `Approval Needed on ${item.id}`,
        summary: deniedNames
          ? `Headless permission denied for: ${deniedNames}. Fix Ubuntu AppArmor userns (\`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0\`) or allow rules in \`settings.json\`.`
          : responseText.slice(0, 600),
        author: agentAuthorTag,
        payload: {
          status: 'in_progress',
          chat_id: resolvedExternalSessionId || undefined,
        },
        postChatMessage: true,
      };
    }

    await requestWithRetry(
      () =>
        client.request(`/api/runner/sessions/${session.id}/complete`, {
          method: 'POST',
          body: {
            status: finalStatus,
            exitCode: runRes.code,
            harness: sessionHarness,
            model: String(runRes.model || resolvedSessionModel || '').trim(),
            reasoningEffort: String(runRes.reasoningEffort || resolvedSessionEffort || '').trim(),
            externalSessionId: resolvedExternalSessionId,
            agyConversationId: resolvedAgyConversationId,
            usage: runRes.usage || null,
            numTurns: runRes.numTurns || 0,
            durationMs: runRes.durationMs || 0,
            deniedActions: deniedList,
            quotaAlert: quotaAlert || null,
            metadata: {
              ...(quotaAlert ? { quota_alert: quotaAlert } : {}),
              ...(runRes.orchestrationMeta ? { orchestration: runRes.orchestrationMeta } : {}),
              ...(mergeVerification ? { merge_verification: mergeVerification } : {}),
              ...(stallRecoveryMeta ? { stall_recovery: stallRecoveryMeta } : {}),
            },
            finalMessage: responseText,
            messageKind,
            author: agentSenderName,
            createProposal,
            ...(autoClose ? { autoClose } : {}),
          },
        }),
      {
        ...completeRetryOptions,
        onRetry: ({ attempt, maxAttempts, delayMs, error }) => {
          logger.error(
            `[runner] Session complete retry ${attempt}/${maxAttempts} for ${item.id} (${session.id.slice(0, 8)}) in ${delayMs}ms: ${error.message}`
          );
        },
      }
    );

    const tokStr = runRes.usage?.total_tokens
      ? `, ${formatCompactNumber(runRes.usage.total_tokens)} tokens`
      : '';
    logger.log(
      `[runner] Finished ${item.id} (${session.id.slice(0, 8)}): ${finalStatus} (${formatDuration(runRes.durationMs)}${tokStr})`
    );
    } finally {
      completingSessionIds.delete(session.id);
      claimedSessionIds.delete(session.id);
    }
  }

  async function pollOnce() {
    if (pollingBusy) return;
    pollingBusy = true;
    try {
      if (restartInProgress) {
        // While gracefully draining, send a heartbeat on poll ticks so a Force Restart upgrade is picked up within ~2.5s
        if (runnerStatus === 'draining' && restartInProgress.mode !== 'force') {
          await sendHeartbeat(latestCwdByProject);
        }
        return;
      }
      await pollProjectProvisions();

      if (
        restartInProgress ||
        (inFlightPromises.size >= concurrency && askInFlightPromises.size >= effectiveMaxAskConcurrency)
      ) {
        return;
      }
      let cwdByProject;
      try {
        const mapped = await discoverMappedProjects();
        cwdByProject = mapped.cwdByProject;
      } catch (err) {
        logger.error(`[runner] Cannot reach ${config.serverUrl}: ${err.message}`);
        return;
      }

      const mappedSlugs = Object.keys(cwdByProject);
      if (mappedSlugs.length === 0) return;

      const claimPool = async (targetPool, limit, claimFlags) => {
        while (!restartInProgress && targetPool.size < limit) {
          let claimRes;
          try {
            claimRes = await client.request('/api/runner/claim', {
              method: 'POST',
              body: {
                runnerId,
                projects: mappedSlugs,
                harnesses: getClaimableHarnesses(),
                cwdByProject,
                ...claimFlags,
              },
            });
          } catch (err) {
            logger.error(`[runner] Claim failed: ${err.message}`);
            break;
          }

          if (claimRes?.pendingCommand && claimRes.pendingCommand.action === 'restart') {
            handleRestartCommand(claimRes.pendingCommand, cwdByProject).catch((err) => {
              logger.error(`[runner] Restart handler error: ${err.message}`);
            });
            break;
          }

          if (!claimRes.claimed) break;

          const claimedSid = claimRes.claimed?.session?.id;
          if (claimedSid) claimedSessionIds.add(claimedSid);

          const p = executeClaimedSession(claimRes.claimed, cwdByProject)
            .catch((err) => {
              logger.error(`[runner] Session execution error: ${err.message}`);
            })
            .finally(() => {
              if (claimedSid) claimedSessionIds.delete(claimedSid);
              targetPool.delete(p);
            });
          targetPool.add(p);

          if (restartInProgress) break;
        }
      };

      // Strict pool split: normal sessions -> inFlightPromises (excludeAsk),
      // ephemeral read-only asks -> overflow askInFlightPromises (askOnly) to prevent maxConcurrency=1 deadlocks.
      await claimPool(inFlightPromises, concurrency, { excludeAsk: true });
      await claimPool(askInFlightPromises, effectiveMaxAskConcurrency, { askOnly: true });
    } finally {
      pollingBusy = false;
    }
  }

  logger.log(
    `[runner] Starting Handoff v2 runner "${runnerName}" -> ${config.serverUrl} (transport=${effectiveTransport}, concurrency=${concurrency}, poll=${pollMs}ms)`
  );

  try {
    ghStatusCache = await detectGhFn();
  } catch {
    ghStatusCache = { installed: false, authenticated: false, version: '' };
  }

  await refreshHarnessDetection();

  await refreshQuotaProbes();

  // Initial heartbeat + poll
  try {
    const { cwdByProject, liveCfg } = await discoverMappedProjects();
    await refreshDiscoveredRepos(cwdByProject, liveCfg);
    const harnessSummary = (harnessDetectionCache.harnesses || [])
      .map(
        (h) =>
          `${h.id} (${h.installed ? `${h.authenticated ? 'ready' : 'installed'}, ${h.defaultTransport}, ${(h.models || []).length} models` : 'not found'})`
      )
      .join(', ');
    logger.log(
      `[runner] Projects root: ${liveCfg.projectsDir} | gh CLI: ${ghStatusCache.installed ? (ghStatusCache.authenticated ? 'ready' : 'installed (unauthenticated)') : 'not found'}`
    );
    logger.log(`[runner] Harnesses: ${harnessSummary || configuredDefaultHarness}`);
    logger.log(
      `[runner] Mapped local projects (${Object.keys(cwdByProject).length}): ${Object.keys(cwdByProject).join(', ') || '(none — run handoff map-project <slug> <path>)'}`
    );
    await sendHeartbeat(cwdByProject, liveCfg);
  } catch (err) {
    logger.error(`[runner] Initial server connection failed: ${err.message}`);
  }

  if (!once && !dryRun && terminalEnabledOpt) {
    terminalClient.start();
  }

  await pollOnce();

  if (once) {
    while (inFlightPromises.size > 0 || askInFlightPromises.size > 0) {
      await Promise.allSettled(getAllInFlightPromises());
    }
    if (pendingDiscoveryHeartbeat) {
      await pendingDiscoveryHeartbeat;
    }
    if (restartPromise) {
      await restartPromise;
    }
    return { restarted: Boolean(restartInProgress) };
  }

  if (restartPromise) {
    await restartPromise;
    if (restartInProgress) {
      return { restarted: true, command: restartInProgress };
    }
  }

  const pollTimer = setInterval(pollOnce, pollMs);
  const hbTimer = setInterval(async () => {
    if (runnerStatus === 'restarting') return;
    try {
      const { cwdByProject, liveCfg } = await discoverMappedProjects();
      await sendHeartbeat(cwdByProject, liveCfg);
    } catch {
      // Handled in heartbeat
    }
  }, heartbeatMs);
  const quotaTimer = setInterval(async () => {
    if (restartInProgress || runnerStatus === 'restarting') return;
    try {
      await refreshQuotaProbes();
      if (restartInProgress || runnerStatus === 'restarting') return;
      const { cwdByProject, liveCfg } = await discoverMappedProjects();
      if (restartInProgress || runnerStatus === 'restarting') return;
      await sendHeartbeat(cwdByProject, liveCfg);
    } catch {
      // Handled in quota probe/heartbeat
    }
  }, quotaIntervalMs);
  const repoScanTimer = setInterval(async () => {
    if (restartInProgress || runnerStatus === 'restarting') return;
    try {
      const { cwdByProject, liveCfg } = await discoverMappedProjects();
      if (restartInProgress || runnerStatus === 'restarting') return;
      await refreshDiscoveredRepos(cwdByProject, liveCfg);
      if (restartInProgress || runnerStatus === 'restarting') return;
      await sendHeartbeat(cwdByProject, liveCfg);
    } catch {
      // Handled in repo scan/heartbeat
    }
  }, scanReposIntervalMs);
  const harnessProbeTimer = setInterval(async () => {
    if (restartInProgress || runnerStatus === 'restarting') return;
    try {
      await refreshHarnessDetection();
      if (restartInProgress || runnerStatus === 'restarting') return;
      const { cwdByProject, liveCfg } = await discoverMappedProjects();
      if (restartInProgress || runnerStatus === 'restarting') return;
      await sendHeartbeat(cwdByProject, liveCfg);
    } catch {
      // Handled in harness probe/heartbeat
    }
  }, harnessRefreshMs);

  return await new Promise((resolve) => {
    let settled = false;
    const cleanupAndResolve = (result = { restarted: false }) => {
      if (settled) return;
      settled = true;
      clearInterval(pollTimer);
      clearInterval(hbTimer);
      clearInterval(quotaTimer);
      clearInterval(repoScanTimer);
      clearInterval(harnessProbeTimer);
      process.removeListener('SIGINT', shutdown);
      process.removeListener('SIGTERM', shutdown);
      resolve(result);
    };
    triggerLoopExit = (result) => {
      cleanupAndResolve(result);
    };
    const shutdown = async () => {
      clearInterval(pollTimer);
      clearInterval(hbTimer);
      clearInterval(quotaTimer);
      clearInterval(repoScanTimer);
      clearInterval(harnessProbeTimer);
      terminalClient.stop('runner_shutdown');
      logger.log('\n[runner] Stopping…');
      while (inFlightPromises.size > 0 || askInFlightPromises.size > 0) {
        const remainingCount = inFlightPromises.size + askInFlightPromises.size;
        logger.log(`[runner] Waiting for ${remainingCount} active session(s) to finish…`);
        await Promise.allSettled(getAllInFlightPromises());
      }
      logger.log('[runner] Stopped.');
      cleanupAndResolve({ restarted: false });
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { TOOL_ROOT, loadConfig, getDefaultProjectsDir, getWorkspaceRoots } from './config.js';
import { HandoffApiClient, isTransientRequestError, requestWithRetry } from './api-client.js';
import { scanWorkspaceRootsForGitRepos, resolveProjectPath } from './repo-discovery.js';
import {
  ITEM_AGENT_TYPE,
  ITEM_QA_AGENT_TYPE,
  DEFAULT_DELIVERY_POLICY,
  normalizeDeliveryPolicy,
} from './markdown.js';
import {
  resolveOrchestrationPipeline,
  runCrossHarnessOrchestration,
  runPlanWithReview,
  runQuickWorkWithReview,
} from './cross-harness-orchestrator.js';
import { verifyCompletedMerge, parseRepoOwnerSlug } from './git-delivery.js';
import {
  DEFAULT_LOG_RETENTION_DAYS,
  DEFAULT_LOG_MAX_FILES,
  DEFAULT_HYGIENE_INTERVAL_MS,
  cleanupMergedSourceBranch,
  listPrunableBranches,
  pruneOldRunnerLogs,
} from './git-hygiene.js';
import {
  prepareTicketWorktree,
  removeDetachedWorktree,
  releaseBranchWorktreeForMerge,
} from './worktree-manager.js';
import { runDoctor } from './doctor.js';
import {
  DEFAULT_DOCTOR_INTERVAL_MS,
  createUtilityScheduler,
  createGitHygieneJob,
  createRunnerDoctorJob,
} from './utility-scheduler.js';
import {
  DEFAULT_VAULT_SYNC_INTERVAL_MS,
  VAULT_SYNC_JOB_ID,
  createKnowledgeVaultSyncJob,
} from './knowledge/vault-sync.js';
import {
  collectLocalGitSnapshot,
  collectWorkspaceGitSnapshots,
  findCommonWorkspaceRoot,
} from './project-agent.js';
import { buildRunnerPrompt, formatHandoffToolGuidance } from './agent-tools-prompt.js';
import { detectGhCli, provisionLocalProject } from './project-provisioner.js';
import { formatCompactNumber, formatDuration } from './stream-parser.js';
import { spawnAcpAgent, buildAgyAcpArgs } from './acp-client.js';
import { buildHandoffMcpServerConfig } from './acp-session.js';
import { buildQaMcpServerForStage } from './qa/mcp-server.js';
import { loadQaManifest } from './qa/manifest.js';
import { bootQaSandbox } from './qa/sandbox.js';
import { discoverQaBrowser } from './qa/browser-setup.js';
import { runBugHuntSession } from './qa/bug-hunt-runner.js';
import { createQaSnapshotSyncer } from './qa/snapshot-sync.js';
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
  mergeRecoveryAttemptResults,
} from './stall-recovery.js';
import {
  DEFAULT_MAX_RECOVERY_RETRIES,
  POLICY_DECIDED_BY,
  recordDeniedPermission,
  defaultSleep,
  classifyTurnFailure,
  evaluateTurnRecovery,
  buildGuidedRecoveryPrompt,
  buildRecoveryStatusEvent,
  buildRecoveryExhaustedEvent,
  formatRecoveryFailureMessage,
  buildRecoveryMeta,
} from './turn-recovery.js';
import {
  DEFAULT_TRIAGE_COOLDOWN_MS,
  createTriageCooldownTracker,
  runFailureTriage,
} from './failure-triage.js';

export {
  buildRunnerPrompt,
  formatHandoffToolGuidance,
  buildAgyAcpArgs,
  spawnAcpAgent,
  buildAgyStreamArgs,
  spawnStreamingAgent,
  HandoffApiClient,
  isTransientRequestError,
  requestWithRetry,
  resolveProjectPath,
};

export function getDefaultRunnerLogsDir() {
  return path.join(TOOL_ROOT, '.handoff-logs');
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
  maxRecoveryRetries,
  sleepFn = defaultSleep,
  randomFn = Math.random,
  logRetentionDays,
  logMaxFiles,
  hygieneIntervalMs,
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
  cleanupMergedBranchFn = cleanupMergedSourceBranch,
  prepareWorktreeFn = prepareTicketWorktree,
  removeDetachedWorktreeFn = removeDetachedWorktree,
  releaseBranchWorktreeFn = releaseBranchWorktreeForMerge,
  pruneLogsFn = pruneOldRunnerLogs,
  listPrunableBranchesFn = listPrunableBranches,
  runDoctorFn = runDoctor,
  doctorIntervalMs,
  vaultDir = null,
  vaultSyncIntervalMs,
  utilityJobs = [],
  autoTriageCooldownMs,
  nowFn = () => Date.now(),
  collectGitSnapshotFn = collectLocalGitSnapshot,
  runFailureTriageFn = runFailureTriage,
  bootQaSandboxFn = bootQaSandbox,
  loadQaManifestFn = null,
  discoverQaBrowserFn = discoverQaBrowser,
  runBugHuntSessionFn = runBugHuntSession,
  syncQaSnapshotsFn = null,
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
  const effectiveMaxRecoveryRetries = parseNonNegativeNumber(
    maxRecoveryRetries !== undefined ? maxRecoveryRetries : config.runner?.maxRecoveryRetries,
    DEFAULT_MAX_RECOVERY_RETRIES,
    { integer: true }
  );
  const effectiveLogRetentionDays = parseNonNegativeNumber(
    logRetentionDays !== undefined ? logRetentionDays : config.runner?.logRetentionDays,
    DEFAULT_LOG_RETENTION_DAYS
  );
  const effectiveLogMaxFiles = parseNonNegativeNumber(
    logMaxFiles !== undefined ? logMaxFiles : config.runner?.logMaxFiles,
    DEFAULT_LOG_MAX_FILES,
    { integer: true }
  );
  const effectiveHygieneIntervalMs = Math.max(
    1000,
    Number(
      hygieneIntervalMs ||
        config.runner?.hygieneIntervalMs ||
        process.env.HANDOFF_HYGIENE_INTERVAL_MS ||
        DEFAULT_HYGIENE_INTERVAL_MS
    )
  );
  const effectiveDoctorIntervalMs = Math.max(
    1000,
    Number(
      doctorIntervalMs ||
        config.runner?.doctorIntervalMs ||
        process.env.HANDOFF_DOCTOR_INTERVAL_MS ||
        DEFAULT_DOCTOR_INTERVAL_MS
    )
  );
  const rawVaultSyncIntervalMs = Number(
    vaultSyncIntervalMs ??
      config.runner?.vaultSyncIntervalMs ??
      process.env.HANDOFF_VAULT_SYNC_INTERVAL_MS
  );
  const effectiveVaultSyncIntervalMs =
    Number.isFinite(rawVaultSyncIntervalMs) && rawVaultSyncIntervalMs > 0
      ? Math.max(1000, Math.floor(rawVaultSyncIntervalMs))
      : DEFAULT_VAULT_SYNC_INTERVAL_MS;
  const effectiveAutoTriageCooldownMs = parseNonNegativeNumber(
    autoTriageCooldownMs !== undefined
      ? autoTriageCooldownMs
      : config.runner?.autoTriageCooldownMs,
    DEFAULT_TRIAGE_COOLDOWN_MS
  );
  const triageCooldownTracker = createTriageCooldownTracker({
    cooldownMs: effectiveAutoTriageCooldownMs,
    nowFn,
  });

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
  let latestProjects = [];
  let serverProfile = 'standard';
  let serverFeatures = null;
  let terminalDisabledByServer = false;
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

  const qaSnapshotSyncer = createQaSnapshotSyncer({
    client,
    runnerId,
    getCwdByProject: () => latestCwdByProject,
    getProjects: () => latestProjects,
    logger,
  });
  async function syncQaSnapshots(opts = {}) {
    if (dryRun) return { ok: true, synced: 0, skipped: 0, snapshots: [] };
    if (typeof syncQaSnapshotsFn === 'function') {
      return syncQaSnapshotsFn({
        ...opts,
        runnerId,
        cwdByProject: latestCwdByProject,
        projects: latestProjects,
        client,
      });
    }
    return qaSnapshotSyncer.sync(opts);
  }

  const utilityScheduler = createUtilityScheduler({ randomFn, logger });
  const guardUtilityRun = (fn) => async (ctx) => {
    if (restartInProgress || runnerStatus === 'restarting') {
      return { ok: true, status: 'skipped', summary: { reason: 'restarting' } };
    }
    return fn(ctx);
  };
  const baseGitHygieneJob = createGitHygieneJob({
    logsDir,
    maxAgeDays: effectiveLogRetentionDays,
    maxFiles: effectiveLogMaxFiles,
    getActiveSessionIds: () => Array.from(new Set([...claimedSessionIds, ...completingSessionIds])),
    getRepoEntries: () =>
      Object.entries(latestCwdByProject)
        .filter(([slug, cwd]) => slug && slug !== 'general' && cwd)
        .map(([slug, cwd]) => ({ slug, cwd })),
    dryRun,
    pruneLogsFn,
    listPrunableBranchesFn,
    logger,
  });
  utilityScheduler.registerJob({
    id: 'git-hygiene',
    intervalMs: effectiveHygieneIntervalMs,
    minDelayMs: Math.min(5000, Math.floor(effectiveHygieneIntervalMs * 0.1)),
    run: guardUtilityRun(async (ctx) => {
      const res = await baseGitHygieneJob(ctx);
      if (!dryRun && ctx?.reason !== 'startup') {
        try {
          const syncRes = await syncQaSnapshots({ force: false });
          if (res && typeof res === 'object' && res.summary && typeof res.summary === 'object') {
            res.summary.qaSnapshotsSynced = Number(syncRes?.synced || 0);
          }
        } catch {
          // Non-fatal QA snapshot sync during hygiene
        }
      }
      return res;
    }),
  });
  utilityScheduler.registerJob({
    id: 'runner-doctor',
    intervalMs: effectiveDoctorIntervalMs,
    minDelayMs: Math.min(5000, Math.floor(effectiveDoctorIntervalMs * 0.1)),
    run: guardUtilityRun(
      createRunnerDoctorJob({
        getConfig: () => ({ ...getLiveConfig(), projectPaths: { ...latestCwdByProject } }),
        runDoctorFn,
        fetchFn: fetchImpl,
        logsDir,
        registry,
        timeoutMs: 5000,
      })
    ),
  });
  utilityScheduler.registerJob({
    id: VAULT_SYNC_JOB_ID,
    intervalMs: effectiveVaultSyncIntervalMs,
    minDelayMs: Math.min(5000, Math.floor(effectiveVaultSyncIntervalMs * 0.1)),
    run: guardUtilityRun(
      createKnowledgeVaultSyncJob({
        client,
        runnerId,
        getVaultDir: () =>
          String(
            vaultDir ||
              getLiveConfig()?.runner?.vaultPath ||
              process.env.HANDOFF_VAULT_PATH ||
              ''
          ).trim(),
        getCwdByProject: () => ({ ...latestCwdByProject }),
        getProjects: () => latestProjects,
        isEnabled: () => !dryRun && serverFeatures?.knowledgeVault !== false,
        nowFn,
        logger,
      })
    ),
  });
  if (Array.isArray(utilityJobs)) {
    for (const jobDef of utilityJobs) {
      if (jobDef && typeof jobDef === 'object' && jobDef.id && typeof jobDef.run === 'function') {
        utilityScheduler.registerJob({ ...jobDef, run: guardUtilityRun(jobDef.run) });
      }
    }
  }

  const isMockedAgentTransport = Boolean(spawnFn || acpSpawnFn !== spawnAcpAgent);

  async function refreshHarnessDetection() {
    try {
      let detected;
      if (detectHarnessesFn) {
        detected = await detectHarnessesFn({
          registry,
          overrides: harnessOverrides,
          defaultHarness: configuredDefaultHarness,
          modelCachePath,
        });
      } else if (!harnessRegistry && isMockedAgentTransport) {
        // Test harnesses injecting mocked spawnFn / acpSpawnFn without detectHarnessesFn
        // must not spawn live external harness CLIs (e.g. `agy`, `claude`, `codex`), which
        // can add 5+ seconds of startup latency and time out short test polling loops.
        const staticCatalog = registry.getStaticCatalog().map((h) =>
          h.id === configuredDefaultHarness
            ? { ...h, installed: true, authenticated: true }
            : h
        );
        detected = {
          defaultHarness: configuredDefaultHarness,
          harnesses: staticCatalog,
          installedIds: [configuredDefaultHarness],
          probedAt: new Date().toISOString(),
        };
      } else {
        detected = await registry.detectAll({
          overrides: harnessOverrides,
          defaultHarness: configuredDefaultHarness,
          modelCachePath,
        });
      }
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
      if (probeQuotasFn) {
        quotaProbeCache = await probeQuotasFn(args);
      } else if (isMockedAgentTransport) {
        // Test harnesses injecting mocked spawnFn / acpSpawnFn without probeQuotasFn
        // must not execute live external quota CLI/HTTP probes (e.g. `agy usage --json`).
        quotaProbeCache = {
          checkedAt: new Date().toISOString(),
          intervalMs: quotaIntervalMs,
          harnesses: {},
        };
      } else {
        quotaProbeCache = await probeAllHarnessQuotas(args);
      }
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
  const activeTriageCancels = new Set();
  const inFlightPromises = new Set();
  const askInFlightPromises = new Set();
  const getAllInFlightPromises = () => [
    ...Array.from(inFlightPromises),
    ...Array.from(askInFlightPromises),
  ];

  const cancelActiveTriageRuns = (signal = 'SIGTERM') => {
    for (const cancelFn of Array.from(activeTriageCancels)) {
      try {
        cancelFn(signal);
      } catch {
        // Ignore
      }
    }
  };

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
    latestProjects = Array.isArray(projects) ? projects : [];
    latestCwdByProject = { ...cwdByProject };
    latestProjectsDir = liveCfg.projectsDir;
    return { projects: latestProjects, cwdByProject, liveCfg };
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
          utilities: utilityScheduler.getSnapshot(),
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
      if (res && typeof res.serverProfile === 'string' && res.serverProfile.trim()) {
        serverProfile = res.serverProfile.trim().toLowerCase();
      }
      if (res && res.serverFeatures && typeof res.serverFeatures === 'object') {
        serverFeatures = { ...res.serverFeatures };
        if (serverFeatures.terminal === false && !terminalDisabledByServer) {
          terminalDisabledByServer = true;
          terminalClient.stop('disabled_by_server');
          logger.log('[runner] Server security policy disabled Web Terminal; terminal relay stopped.');
        }
      }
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
          cancelActiveTriageRuns('SIGTERM');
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
      if (serverFeatures?.remoteRestart === false) {
        logger.log(
          '[runner] Ignoring remote restart command (disabled by server security policy).'
        );
        runnerStatus = 'online';
        restartInProgress = null;
        restartPromise = null;
        await sendHeartbeat(cwdByProject, liveCfg, {
          commandAck: {
            id: command.id,
            status: 'failed',
            bootId,
            error: 'Remote restart is disabled by server security policy.',
          },
          retry: true,
        });
        return;
      }
      const initialMode = command.mode === 'force' ? 'force' : 'graceful';
      logger.log(
        `[runner] Remote restart requested (id=${command.id.slice(0, 8)}, mode=${initialMode}, update=${Boolean(command.update)}, by=${command.requestedBy || 'user'}).`
      );

      if (initialMode === 'force') {
        if (activeChildren.size > 0) {
          for (const [sid, entry] of activeChildren.entries()) {
            if (entry && !entry.cancelled) {
              logger.log(`[runner] Force-cancelling active session ${sid} for restart.`);
              cancelActiveEntry(sid);
            }
          }
        }
        cancelActiveTriageRuns('SIGTERM');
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
              cancelActiveTriageRuns('SIGKILL');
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

      if (shouldUpdate && serverFeatures?.runnerSelfUpdate === false) {
        logger.log(
          '[runner] Skipping runner self-update before restart (disabled by server security policy).'
        );
      } else if (shouldUpdate && !dryRun) {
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
      utilityScheduler.stop();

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
    if (provisioningBusy || dryRun || serverFeatures?.provisioning === false) return false;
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
        if (claimRes?.disabled === true) {
          serverFeatures = { ...(serverFeatures || {}), provisioning: false };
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
      activeSiblings = [],
      worktreeSettings = null,
      projectContext = null,
      dispatchPolicy = 'approval',
      harnessSettings = null,
      modelSettings = null,
      resolvedModels = null,
    } = claimed;
    const isAgent = item?.type === ITEM_AGENT_TYPE;
    const isQaAgent = item?.type === ITEM_QA_AGENT_TYPE;
    const isWorkspaceAgent = isAgent && item.project === 'general';
    const isEphemeralAsk = isEphemeralAskSession(session);
    const isFailureTriage = Boolean(session?.metadata?.is_failure_triage);
    const sessionQaMode = String(session?.metadata?.qa_mode ?? session?.metadata?.qaMode ?? '')
      .trim()
      .toLowerCase();
    const isBugHunt = isQaAgent || (isAgent && sessionQaMode === 'bug-hunt');
    const isPlan = !isEphemeralAsk && !isBugHunt && !isQaAgent && session.action === 'plan';
    const isAgentReadOnly =
      isQaAgent ||
      (isAgent && (Boolean(session.sandbox) || isPlan || isEphemeralAsk || isBugHunt));
    // Ticket Plan mode is prompt-driven (same execution permissions as Work/Orchestrate, differing in prompt & Plan card output);
    // hard read-only sandboxing applies to Project/Workspace Agent Advisor mode, dedicated QA Agents, ephemeral asks, or explicitly sandboxed runs.
    const isReadOnlySession = isAgentReadOnly || isQaAgent || Boolean(session.sandbox) || isEphemeralAsk;
    const isWorktreeSession =
      !isAgent &&
      !isQaAgent &&
      !isEphemeralAsk &&
      String(session?.metadata?.worktree_mode || '').trim().toLowerCase() === 'worktree';
    const isDetachedWorktree =
      isWorktreeSession &&
      (session?.metadata?.worktree_detached === true ||
        String(session?.metadata?.worktree_detached || '').trim().toLowerCase() === 'true' ||
        session.action === 'plan');
    const isMergeSession = !isAgent && !isQaAgent && session.action === 'merge';
    const cliPath = path.join(TOOL_ROOT, 'bin/handoff.js');
    const liveCfg = getLiveConfig();
    const mainRepoCwd =
      cwdByProject[item.project] ||
      resolveProjectPath(item.project, project, liveCfg, searchRoot)?.path ||
      (isWorkspaceAgent ? findCommonWorkspaceRoot(cwdByProject, TOOL_ROOT) : '');
    const effectiveWorktreeRoot = String(
      worktreeSettings?.worktreeRoot ||
        liveCfg?.runner?.worktreeRoot ||
        config?.runner?.worktreeRoot ||
        ''
    ).trim();
    const isHardenedProfile =
      serverProfile === 'hardened' ||
      String(liveCfg?.profile || '').trim().toLowerCase() === 'hardened' ||
      String(process.env.HANDOFF_PROFILE || '').trim().toLowerCase() === 'hardened';

    let cwd = isMergeSession
      ? mainRepoCwd || session.cwd || process.cwd()
      : isWorktreeSession
        ? ''
        : session.cwd || mainRepoCwd || process.cwd();
    let preparedWorktree = null;

    const sessionHarness = normalizeHarnessId(
      session.harness || configuredDefaultHarness,
      DEFAULT_HARNESS_ID
    );
    const adapter = registry.get(sessionHarness);
    const detectedHarnessInfo = (harnessDetectionCache.harnesses || []).find(
      (h) => h.id === sessionHarness
    );
    const harnessOverride = harnessOverrides[sessionHarness] || {};

    // Per-harness resume safety: ephemeral asks and bug-hunt sweeps ALWAYS start fresh with empty resumeChatId
    const itemChatHarness = normalizeHarnessId(
      item.chat_harness || (item.chat_id ? DEFAULT_HARNESS_ID : '')
    );
    const resumeChatId = isEphemeralAsk || isBugHunt || isQaAgent
      ? ''
      : session.external_session_id ||
        (sessionHarness === DEFAULT_HARNESS_ID ? session.agy_conversation_id : '') ||
        (item.chat_id && itemChatHarness === sessionHarness ? item.chat_id : '') ||
        '';
    const effectiveUnreadNotes = isEphemeralAsk || isQaAgent
      ? []
      : Array.isArray(unreadAgentNotes)
        ? unreadAgentNotes
        : [];
    const effectiveActiveSiblings =
      isAgent || isQaAgent || isEphemeralAsk
        ? []
        : Array.isArray(activeSiblings)
          ? activeSiblings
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

    const sessionMode = isAgentReadOnly || isQaAgent ? 'plan' : session.mode || effectiveMode;
    const sessionAddDir = isPlan && !isAgent ? '' : TOOL_ROOT;
    const sessionAddDirs = isWorkspaceAgent
      ? Object.entries(cwdByProject)
          .filter(([slug, dir]) => slug !== 'general' && dir && dir !== cwd)
          .map(([, dir]) => dir)
      : [];
    const sessionSandbox = isAgentReadOnly || isQaAgent || Boolean(session.sandbox);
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

    const isAcpTarget = (transport, targetAdapter) =>
      String(transport || '').toLowerCase() === 'acp' &&
      (!targetAdapter ||
        !Array.isArray(targetAdapter.transports) ||
        targetAdapter.transports.includes('acp'));
    const sessionUsesAcp = isAcpTarget(sessionTransport, adapter);

    if (dryRun) {
      logger.log(
        `[runner][dry-run] Would execute: ${sessionCommand} (${sessionHarness}) in ${cwd || mainRepoCwd || process.cwd()}`
      );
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

    const mergeTargetBranch =
      String(session?.metadata?.target_branch || project?.default_branch || 'main').trim() || 'main';
    const mergeSourceBranch = String(
      session?.metadata?.source_branch || item?.code_branch || ''
    ).trim();
    const mergeCodePr = String(session?.metadata?.code_pr || item?.code_pr || '').trim();

    try {
    if (isWorktreeSession) {
      try {
        if (!mainRepoCwd) {
          const missingErr = new Error(
            `Cannot prepare worktree for ${item.id}: mainRepoCwd is not mapped for project "${item.project}".`
          );
          missingErr.code = 'WORKTREE_INVALID_MAIN_REPO';
          throw missingErr;
        }
        const wtBranch = isDetachedWorktree
          ? String(
              session?.metadata?.worktree_ref ||
                session?.metadata?.source_branch ||
                item?.code_branch ||
                ''
            ).trim()
          : String(
              session?.metadata?.worktree_branch ||
                session?.metadata?.source_branch ||
                item?.code_branch ||
                ''
            ).trim();
        preparedWorktree = await prepareWorktreeFn({
          mainRepoCwd,
          projectsDir: liveCfg.projectsDir,
          worktreeRoot: effectiveWorktreeRoot,
          projectSlug: item.project,
          itemId: item.id,
          sessionId: session.id,
          branch: wtBranch,
          baseBranch: mergeTargetBranch,
          detached: isDetachedWorktree,
          hardenedProfile: isHardenedProfile,
        });
        if (!preparedWorktree?.worktreePath) {
          const emptyErr = new Error(
            `Worktree manager did not return a valid worktreePath for ${item.id}.`
          );
          emptyErr.code = 'WORKTREE_PREPARE_FAILED';
          throw emptyErr;
        }
        cwd = preparedWorktree.worktreePath;
        const resolvedWorktreeBranch = isDetachedWorktree
          ? ''
          : String(preparedWorktree.branch || wtBranch).trim();
        const resolvedMainRepoCwd = preparedWorktree.mainRepoCwd || mainRepoCwd;
        session.cwd = cwd;
        session.metadata = {
          ...(session.metadata && typeof session.metadata === 'object' ? session.metadata : {}),
          worktree_path: cwd,
          worktree_branch: resolvedWorktreeBranch,
          main_repo_cwd: resolvedMainRepoCwd,
        };
        await client.request(`/api/runner/sessions/${session.id}/runtime`, {
          method: 'POST',
          body: {
            cwd,
            metadata: {
              worktree_path: cwd,
              worktree_branch: resolvedWorktreeBranch,
              main_repo_cwd: resolvedMainRepoCwd,
            },
          },
        });
      } catch (err) {
        logger.error(
          `[runner] Worktree preparation failed for ${item.id} (${session.id.slice(0, 8)}): ${err?.message || String(err)}`
        );
        await requestWithRetry(
          () =>
            client.request(`/api/runner/sessions/${session.id}/complete`, {
              method: 'POST',
              body: {
                status: 'failed',
                exitCode: 1,
                harness: sessionHarness,
                finalMessage: `Worktree preparation failed (no fallback to main repository): ${err?.message || String(err)}${err?.code ? ` [${err.code}]` : ''}`,
                metadata: {
                  worktree_error: {
                    code: err?.code || 'WORKTREE_PREPARE_FAILED',
                    message: err?.message || String(err),
                  },
                },
                author: sessionHarness,
              },
            }),
          completeRetryOptions
        );
        return;
      }
    } else if (
      isMergeSession &&
      mergeSourceBranch &&
      mainRepoCwd &&
      typeof releaseBranchWorktreeFn === 'function' &&
      (releaseBranchWorktreeFn !== releaseBranchWorktreeForMerge ||
        fs.existsSync(path.join(mainRepoCwd, '.git')))
    ) {
      try {
        const releaseRes = await releaseBranchWorktreeFn({
          mainRepoCwd,
          branch: mergeSourceBranch,
          projectsDir: liveCfg.projectsDir,
          worktreeRoot: effectiveWorktreeRoot,
        });
        if (releaseRes?.released) {
          logger.log(
            `[runner] Released linked worktree for merge branch "${mergeSourceBranch}" (${releaseRes.worktreePath || 'pruned'}) before checkout in ${mainRepoCwd}`
          );
        }
      } catch (err) {
        logger.error(
          `[runner] Pre-merge worktree release failed for ${item.id} (${mergeSourceBranch}): ${err?.message || String(err)}`
        );
        await requestWithRetry(
          () =>
            client.request(`/api/runner/sessions/${session.id}/complete`, {
              method: 'POST',
              body: {
                status: 'failed',
                exitCode: 1,
                harness: sessionHarness,
                finalMessage: `Pre-merge worktree release failed for branch "${mergeSourceBranch}": ${err?.message || String(err)}${err?.code ? ` [${err.code}]` : ''}`,
                metadata: {
                  worktree_error: {
                    code: err?.code || 'WORKTREE_MERGE_RELEASE_FAILED',
                    message: err?.message || String(err),
                    branch: mergeSourceBranch,
                  },
                },
                author: sessionHarness,
              },
            }),
          completeRetryOptions
        );
        return;
      }
    }

    const gitSnapshot = isAgent && !isWorkspaceAgent ? collectLocalGitSnapshot(cwd) : null;
    const workspaceSnapshots = isWorkspaceAgent ? collectWorkspaceGitSnapshots(cwdByProject) : [];

    const prompt =
      isQaAgent || isBugHunt
        ? ''
        : buildRunnerPrompt({
            item,
            project,
            session,
            recentMessages,
            unreadAgentNotes: effectiveUnreadNotes,
            activeSiblings: effectiveActiveSiblings,
            projectContext,
            gitSnapshot,
            workspaceSnapshots,
            dispatchPolicy,
            cliPath,
            researchModel: effectiveResearchModel,
            reviewModel: effectiveReviewModel,
            resumeChatId,
            mcpEnabled: sessionUsesAcp,
          });

    const logFile = path.join(logsDir, `${session.id}.log`);
    logger.log(
      `[runner] Executing ${item.id} (${item.project} · ${session.action} · ${sessionHarness}/${sessionTransport}${sessionModel ? ` · ${sessionModel}` : ''}${sessionEffort ? ` · effort=${sessionEffort}` : ''}${sessionSandbox ? ', sandbox' : ''}) in ${cwd}`
    );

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

    const mcpScriptPath = path.join(TOOL_ROOT, 'bin/handoff-mcp.js');
    const qaMcpScriptPath = path.join(TOOL_ROOT, 'bin/handoff-qa-mcp.js');
    const buildMcpServersForTurn = ({
      transport = sessionTransport,
      adapter: turnAdapter = adapter,
      stageKey = '',
      stageMode = sessionMode,
      stageSandbox: effectiveSandbox = sessionSandbox,
      stageReadOnly: effectiveReadOnly = isReadOnlySession,
      stageMeta = null,
    } = {}) => {
      if (!isAcpTarget(transport, turnAdapter)) return [];
      const normalizedStageKey = String(stageKey || '').trim().toLowerCase();
      const effectiveStageQaMode = String(
        stageMeta?.qaMode ?? stageMeta?.qa_mode ?? (isQaAgent || isBugHunt ? 'bug-hunt' : '')
      )
        .trim()
        .toLowerCase();
      const mcpEnv = {
        ...runEnv,
        HANDOFF_MCP_IS_AGENT: isAgent ? '1' : '0',
        HANDOFF_MCP_IS_QA_AGENT: isQaAgent ? '1' : '0',
        HANDOFF_MCP_QA_MODE: effectiveStageQaMode,
        HANDOFF_MCP_STAGE_KEY: normalizedStageKey,
        HANDOFF_MCP_ACTION: String(session.action || 'message').trim().toLowerCase(),
        HANDOFF_MCP_MODE: String(stageMode || 'auto').trim().toLowerCase(),
        HANDOFF_MCP_SANDBOX: effectiveSandbox ? '1' : '0',
        HANDOFF_MCP_READ_ONLY: effectiveReadOnly ? '1' : '0',
        HANDOFF_MCP_EPHEMERAL_ASK: isEphemeralAsk ? '1' : '0',
        HANDOFF_MCP_DISPATCH_POLICY:
          String(dispatchPolicy || 'approval').trim().toLowerCase() === 'direct'
            ? 'direct'
            : 'approval',
      };
      const servers = [
        buildHandoffMcpServerConfig({
          execPath: process.execPath,
          mcpScriptPath,
          env: mcpEnv,
        }),
      ];

      const qaServer = buildQaMcpServerForStage({
        stageKey,
        stageMeta,
        liveCfg,
        serverFeatures,
        cwd,
        env: process.env,
        execPath: process.execPath,
        qaMcpScriptPath,
      });
      if (qaServer) {
        servers.push(qaServer);
      }

      return servers;
    };
    const buildStageMcpServers = ({ target, stageKey, stageMode, stageSandbox, stageMeta }) =>
      buildMcpServersForTurn({
        transport: target?.transport,
        adapter: target?.adapter,
        stageKey,
        stageMode,
        stageSandbox: Boolean(stageSandbox || sessionSandbox),
        stageReadOnly: Boolean(stageSandbox || isReadOnlySession),
        stageMeta,
      });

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

    const sessionMergeContext =
      session.action === 'merge' && !isAgent && !isQaAgent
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
      {
        signal,
        stageSandbox = false,
        stageKey = '',
        deliveryBranch = '',
        deliveryPr = '',
        handoffMcpEnabled = false,
        qaMcpEnabled = false,
        qaMode = '',
      } = {}
    ) => {
      const effectiveStageSandbox = Boolean(stageSandbox || sessionSandbox);
      const effectiveStageReadOnly = Boolean(stageSandbox || isReadOnlySession);
      const effectiveQaMode = String(qaMode || (isQaAgent || isBugHunt ? 'bug-hunt' : ''))
        .trim()
        .toLowerCase();
      const sessionDeliveryContext =
        !isAgent &&
        !isQaAgent &&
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
        isQaAgent,
        isEphemeralAsk,
        action: session.action,
        sandbox: effectiveStageSandbox,
        readOnly: effectiveStageReadOnly,
        stageKey,
        mergeContext: sessionMergeContext,
        deliveryContext: sessionDeliveryContext,
        dispatchPolicy,
        handoffMcpEnabled: Boolean(handoffMcpEnabled),
        qaMcpEnabled: Boolean(qaMcpEnabled),
        qaMode: effectiveQaMode,
        cliPath,
        cwd,
      });

      if (policyDecision.decision === 'allow') {
        logger.log(
          `[runner] Auto-allowed permission on ${item.id} (${reqInfo.title || reqInfo.toolName}) [rule=${policyDecision.rule}${stageKey ? `, stage=${stageKey}` : ''}]: ${policyDecision.reason}`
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
        const baseDenyResolution =
          policyDecision.decision === 'deny'
            ? policyDecision.resolution
            : selectPermissionOption(reqInfo?.options, 'deny', {
                reason: denyReason,
                policyRule: denyRule,
              });
        const denyResolution = {
          ...(baseDenyResolution || { outcome: 'cancelled', optionKind: 'cancelled' }),
          decidedBy: baseDenyResolution?.decidedBy || POLICY_DECIDED_BY,
          policyRule: baseDenyResolution?.policyRule || denyRule,
          reason: baseDenyResolution?.reason || denyReason,
        };
        const denyDiag = `rule=${denyRule}${stageKey ? `, stage=${stageKey}` : ''}, ro=${effectiveStageReadOnly ? 1 : 0}${isAgent ? ', agent=1' : ''}${isQaAgent ? ', qa_agent=1' : ''}`;
        logger.log(
          `[runner] Auto-denied permission on ${item.id} (${reqInfo.title || reqInfo.toolName}) [${denyDiag}]: ${denyReason}`
        );
        handleEvents([
          {
            type: 'message',
            senderType: 'agent',
            senderName: 'permission gate',
            kind: 'tool_result',
            content: `${denyReason} [policy rule: ${denyRule}]`,
            metadata: {
              call_id: reqInfo.toolCallId || undefined,
              is_error: true,
              auto_denied: true,
              policy_rule: denyRule,
              stage_key: stageKey || undefined,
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
            if (poll.status === 'rejected') {
              return {
                ...(poll.resolution || { outcome: 'cancelled', optionKind: 'cancelled' }),
                decidedBy: poll.resolution?.decidedBy || 'user',
              };
            }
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
      !isQaAgent && !isBugHunt && session.action === 'orchestrate' && !isAgent;
    const isTicketPlan = !isQaAgent && !isBugHunt && isPlan && !isAgent;
    const isAgentPlan = !isQaAgent && !isBugHunt && isPlan && isAgent;
    const isTicketWork = !isQaAgent && !isBugHunt && session.action === 'work' && !isAgent;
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
    const sessionMaxRecoveryRetries = parseNonNegativeNumber(
      maxRecoveryRetries !== undefined
        ? maxRecoveryRetries
        : liveCfg?.runner?.maxRecoveryRetries ?? effectiveMaxRecoveryRetries,
      DEFAULT_MAX_RECOVERY_RETRIES,
      { integer: true }
    );

    let runRes;
    let wasCancelled = false;
    let stallRecoveryMeta = null;
    let recoveryMeta = null;
      try {
        if (isQaAgent || isBugHunt) {
          runRes = await runBugHuntSessionFn({
            session,
            item,
            project,
            cwd,
            logsDir,
            env: runEnv,
            liveCfg,
            serverFeatures,
            config,
            harnessSettings,
            modelSettings,
            registry,
            harnessDetectionCache,
            harnessOverrides,
            configuredDefaultHarness,
            effectiveModel,
            agentCommand,
            allowUninstalled: Boolean(spawnFn || acpSpawnFn !== spawnAcpAgent),
            timeoutSeconds: effectiveTimeout,
            idleTimeoutSeconds: sessionIdleTimeout,
            onSpawn: handleSpawn,
            onEvents: handleEvents,
            onPermissionRequest: handlePermissionRequest,
            onDiscoveredConfig: handleDiscoveredConfig,
            buildMcpServersForTurn,
            isCancelled: () => Boolean(activeChildren.get(session.id)?.cancelled),
            acpSpawnFn,
            streamSpawnFn: effectiveSpawnFn,
            bootQaSandboxFn,
            loadQaManifestFn: loadQaManifestFn || loadQaManifest,
            discoverQaBrowserFn,
            logger,
          });
        } else if (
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
            activeSiblings: effectiveActiveSiblings,
            cwd,
            logsDir,
            env: runEnv,
            liveCfg,
            serverFeatures,
            cliPath,
            mode: sessionMode,
            timeoutSeconds: effectiveTimeout,
            idleTimeoutSeconds: sessionIdleTimeout,
            maxStallRetries: sessionMaxStallRetries,
            maxRecoveryRetries: sessionMaxRecoveryRetries,
            sleepFn,
            randomFn,
            resumeChatId,
            addDir: sessionAddDir,
            addDirs: sessionAddDirs,
            ghAvailable: Boolean(ghStatusCache.authenticated),
            onSpawn: handleSpawn,
            onEvents: handleEvents,
            onPermissionRequest: handlePermissionRequest,
            onDiscoveredConfig: handleDiscoveredConfig,
            buildStageMcpServers,
            onSubmitMergeProposal: submitMergeProposal,
            inspectRepoStateFn,
            checkReadinessFn,
            bootQaSandboxFn,
            loadQaManifestFn,
            discoverQaBrowserFn,
            isCancelled: () => Boolean(activeChildren.get(session.id)?.cancelled),
            acpSpawnFn,
            streamSpawnFn: effectiveSpawnFn,
            logger,
          });
        } else if (isTicketPlan || isAgentPlan) {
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
            reviewTarget: orchestrationPipeline?.stages?.review || { enabled: false },
            planPrompt: prompt,
            planScope: isAgentPlan ? 'agent' : 'ticket',
            activeSiblings: isAgentPlan ? [] : effectiveActiveSiblings,
            cliPath,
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
            maxRecoveryRetries: sessionMaxRecoveryRetries,
            sleepFn,
            randomFn,
            resumeChatId,
            addDir: sessionAddDir,
            addDirs: sessionAddDirs,
            onSpawn: handleSpawn,
            onEvents: handleEvents,
            onPermissionRequest: handlePermissionRequest,
            onDiscoveredConfig: handleDiscoveredConfig,
            buildStageMcpServers,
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
            activeSiblings: effectiveActiveSiblings,
            maxReviewCycles: orchestrationPipeline.maxReviewCycles,
            session,
            item,
            project,
            cwd,
            logsDir,
            env: runEnv,
            liveCfg,
            serverFeatures,
            cliPath,
            mode: sessionMode,
            sandbox: sessionSandbox,
            timeoutSeconds: effectiveTimeout,
            idleTimeoutSeconds: sessionIdleTimeout,
            maxStallRetries: sessionMaxStallRetries,
            maxRecoveryRetries: sessionMaxRecoveryRetries,
            sleepFn,
            randomFn,
            resumeChatId,
            addDir: sessionAddDir,
            addDirs: sessionAddDirs,
            onSpawn: handleSpawn,
            onEvents: handleEvents,
            onPermissionRequest: handlePermissionRequest,
            onDiscoveredConfig: handleDiscoveredConfig,
            buildStageMcpServers,
            inspectRepoStateFn,
            isCancelled: () => Boolean(activeChildren.get(session.id)?.cancelled),
            acpSpawnFn,
            streamSpawnFn: effectiveSpawnFn,
            logger,
          });
        } else {
          let attemptPrompt = prompt;
          let attemptResumeId = resumeChatId;
          let retriesUsed = 0;
          let lastRecoveryCategory = '';
          let lastBackoffMs = 0;
          const isReadOnlyTurn = Boolean(
            sessionSandbox || isReadOnlySession || String(sessionMode || '').toLowerCase() === 'plan'
          );
          const isSessionCancelled = () => Boolean(activeChildren.get(session.id)?.cancelled);

          while (true) {
            const attemptDeniedPermissions = [];
            const attemptPermissionHandler = async (reqInfo, opts) => {
              const decision = await handlePermissionRequest(reqInfo, opts);
              recordDeniedPermission(attemptDeniedPermissions, reqInfo, decision);
              return decision;
            };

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
              mcpServers: buildMcpServersForTurn(),
              sandbox: sessionSandbox,
              timeoutSeconds: effectiveTimeout,
              idleTimeoutSeconds: sessionIdleTimeout,
              onSpawn: handleSpawn,
              onEvents: handleEvents,
              onPermissionRequest: attemptPermissionHandler,
              onDiscoveredConfig: handleDiscoveredConfig,
              acpSpawnFn,
              streamSpawnFn: effectiveSpawnFn,
            });
            if (attemptRes?.discoveredConfig) {
              handleDiscoveredConfig({ harness: sessionHarness, ...attemptRes.discoveredConfig });
            }
            const attemptWithDenials = {
              ...attemptRes,
              deniedPermissions: attemptDeniedPermissions,
            };
            runRes = runRes
              ? mergeRecoveryAttemptResults(runRes, attemptWithDenials, {
                  reason: lastRecoveryCategory,
                })
              : attemptWithDenials;

            const cancelledNow = isSessionCancelled();
            const classification = classifyTurnFailure({
              result: attemptWithDenials,
              deniedPermissions: attemptDeniedPermissions,
              cancelled: cancelledNow,
              isEphemeralAsk,
              action: session.action,
              isFailureTriage,
              harness: sessionHarness,
              model: sessionModel,
              randomFn,
            });
            const recoveryDecision = evaluateTurnRecovery({
              classification,
              retriesUsed,
              maxRecoveryRetries: sessionMaxRecoveryRetries,
              maxStallRetries: sessionMaxStallRetries,
            });

            if (!recoveryDecision.allowed) {
              const shouldFailOnExhaustion =
                !cancelledNow &&
                (classification.recoverable || Boolean(attemptWithDenials.stalled));
              if (shouldFailOnExhaustion) {
                const failCategory = attemptWithDenials.stalled
                  ? 'idle_stall'
                  : classification.category;
                const failErr = formatRecoveryFailureMessage({
                  category: failCategory,
                  result: attemptWithDenials,
                  deniedPermissions: runRes.deniedPermissions,
                  retriesUsed,
                  maxRetries:
                    failCategory === 'idle_stall'
                      ? Math.min(sessionMaxRecoveryRetries, sessionMaxStallRetries)
                      : sessionMaxRecoveryRetries,
                  skipReason: recoveryDecision.reason,
                  harness: sessionHarness,
                });
                runRes = {
                  ...runRes,
                  ok: false,
                  code: runRes.code || 1,
                  ...(attemptWithDenials.stalled ? { stalled: true } : {}),
                  error: failErr,
                };
                recoveryMeta = buildRecoveryMeta({
                  category: failCategory,
                  retriesUsed,
                  recovered: false,
                  skipReason: recoveryDecision.reason,
                  backoffMs: lastBackoffMs,
                  deniedPermissions: runRes.deniedPermissions,
                });
                if (failCategory === 'idle_stall') {
                  stallRecoveryMeta = {
                    stalled: true,
                    retries: Number(runRes.stallRetries || retriesUsed || 0),
                    recovered: false,
                    reason: recoveryDecision.reason,
                    idle_duration_ms: Number(attemptWithDenials.idleDurationMs || 0),
                    ...(attemptWithDenials.lastToolCallTitle
                      ? { last_tool_call: attemptWithDenials.lastToolCallTitle }
                      : {}),
                  };
                }
                if (
                  failCategory === 'transient_crash' ||
                  failCategory === 'policy_denied_abort'
                ) {
                  const exhaustedEv = buildRecoveryExhaustedEvent({
                    category: failCategory,
                    retriesUsed,
                    maxRetries: sessionMaxRecoveryRetries,
                    skipReason: recoveryDecision.reason,
                    errorMessage: failErr,
                    harness: sessionHarness,
                    deniedPermissions: runRes.deniedPermissions,
                  });
                  logger.log(`[runner] ${exhaustedEv.content}`);
                  handleEvents([exhaustedEv]);
                  await flushEvents();
                }
              } else if (
                !cancelledNow &&
                classification.category === 'human_rejected' &&
                !String(attemptWithDenials.response || '').trim()
              ) {
                runRes = {
                  ...runRes,
                  ok: false,
                  code: runRes.code || 1,
                  response: '',
                  error:
                    runRes.error || 'Turn aborted after interactive permission rejection by user.',
                };
                recoveryMeta = buildRecoveryMeta({
                  category: 'human_rejected',
                  retriesUsed,
                  recovered: false,
                  skipReason: 'human_rejected',
                  backoffMs: lastBackoffMs,
                  deniedPermissions: runRes.deniedPermissions,
                });
                if (lastRecoveryCategory === 'idle_stall') {
                  stallRecoveryMeta = {
                    stalled: false,
                    retries: Number(runRes.stallRetries || retriesUsed || 0),
                    recovered: false,
                  };
                }
              } else if (retriesUsed > 0) {
                const didRecover = Boolean(
                  runRes.ok &&
                    String(attemptWithDenials.response || '').trim() &&
                    classification.category === 'none'
                );
                recoveryMeta = buildRecoveryMeta({
                  category: lastRecoveryCategory,
                  retriesUsed,
                  recovered: didRecover,
                  skipReason: didRecover ? '' : classification.reason,
                  backoffMs: lastBackoffMs,
                  deniedPermissions: runRes.deniedPermissions,
                });
                if (lastRecoveryCategory === 'idle_stall') {
                  stallRecoveryMeta = {
                    stalled: false,
                    retries: Number(runRes.stallRetries || retriesUsed || 0),
                    recovered: didRecover,
                  };
                }
              }
              break;
            }

            retriesUsed += 1;
            lastRecoveryCategory = recoveryDecision.category;
            lastBackoffMs = recoveryDecision.backoffMs;
            const resumeExtId = String(
              runRes.externalSessionId ||
                runRes.conversationId ||
                attemptWithDenials.externalSessionId ||
                attemptWithDenials.conversationId ||
                attemptResumeId ||
                ''
            ).trim();
            const statusEv = buildRecoveryStatusEvent({
              category: recoveryDecision.category,
              attempt: retriesUsed,
              maxRetries: recoveryDecision.maxRetries,
              backoffMs: recoveryDecision.backoffMs,
              result: attemptWithDenials,
              deniedPermissions: runRes.deniedPermissions,
              externalSessionId: resumeExtId,
              harness: sessionHarness,
            });
            logger.log(`[runner] ${statusEv.content}`);
            handleEvents([statusEv]);
            await flushEvents();

            if (recoveryDecision.backoffMs > 0) {
              if (isSessionCancelled()) break;
              await sleepFn(recoveryDecision.backoffMs, isSessionCancelled);
              if (isSessionCancelled()) break;
            }

            attemptResumeId = resumeExtId;
            attemptPrompt = buildGuidedRecoveryPrompt({
              category: recoveryDecision.category,
              itemId: item.id,
              readOnly: isReadOnlyTurn,
              hasResumeSession: Boolean(resumeExtId),
              originalPrompt: prompt,
              result: attemptWithDenials,
              deniedPermissions: runRes.deniedPermissions,
              deniedActions: runRes.deniedActions,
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

    const clarifyMeta = runRes?.orchestrationMeta?.clarify || null;
    const approvalPauseMeta = runRes?.orchestrationMeta?.approvalPause || null;
    let responseText = runRes.response || '';
    let messageKind = isEphemeralAsk ? 'agent_answer' : isPlan && !clarifyMeta ? 'plan' : 'text';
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
      !quotaAlert &&
      (deniedList.length > 0 ||
        Boolean(approvalPauseMeta) ||
        /(?:^|\n)NEEDS (?:APPROVAL|SPLIT):/i.test(responseText));

    if (!isEphemeralAsk && (needsApproval || !runRes.ok) && messageKind === 'plan') {
      messageKind = 'text';
    }

    const agentSenderName = isQaAgent
      ? `${project?.name || item.project} QA Agent`
      : isAgent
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
      !isQaAgent &&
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
        if (
          mergeSourceBranch &&
          mainRepoCwd &&
          typeof releaseBranchWorktreeFn === 'function' &&
          (releaseBranchWorktreeFn !== releaseBranchWorktreeForMerge ||
            fs.existsSync(path.join(mainRepoCwd, '.git')))
        ) {
          try {
            await releaseBranchWorktreeFn({
              mainRepoCwd,
              branch: mergeSourceBranch,
              projectsDir: liveCfg.projectsDir,
              worktreeRoot: effectiveWorktreeRoot,
            });
          } catch (err) {
            logger.error(
              `[runner] Post-merge worktree release failed for "${mergeSourceBranch}" (non-fatal): ${err?.message || String(err)}`
            );
          }
        }
        if (typeof cleanupMergedBranchFn === 'function' && mergeSourceBranch) {
          try {
            const cleanupRes = await cleanupMergedBranchFn({
              cwd,
              sourceBranch: mergeSourceBranch,
              targetBranch: mergeTargetBranch,
              item,
              session,
            });
            if (cleanupRes?.deleted) {
              logger.log(
                `[runner] Cleaned up merged local branch "${mergeSourceBranch}" in ${cwd}`
              );
            }
          } catch (err) {
            logger.error(
              `[runner] Post-merge branch cleanup failed for "${mergeSourceBranch}" (non-fatal): ${err?.message || String(err)}`
            );
          }
        }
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

    if (isEphemeralAsk || isQaAgent || isBugHunt) {
      // Strictly suppress auto-proposals on ephemeral ask and QA / bug-hunt sessions
      createProposal = null;
    } else if (
      clarifyMeta &&
      !wasCancelled &&
      !quotaAlert &&
      runRes.ok &&
      hasRealResponse &&
      deniedList.length === 0
    ) {
      const clarifyRound = Number(clarifyMeta.round || 1);
      const clarifyTitle = isWorkspaceAgent
        ? `Clarification Needed (Round ${clarifyRound})`
        : `Clarification Needed for ${project?.name || item.project} (Round ${clarifyRound})`;
      createProposal = {
        mode: 'approval',
        title: clarifyTitle,
        summary: responseText.slice(0, 600),
        author: agentAuthorTag,
        payload: {
          clarify: true,
          clarify_round: clarifyRound,
          clarify_spec: clarifyMeta.spec,
          clarify_original_request:
            clarifyMeta.originalRequest || session.user_message || '',
          ...(clarifyMeta.priorQa ? { clarify_prior_qa: clarifyMeta.priorQa } : {}),
          chat_id: resolvedExternalSessionId || undefined,
        },
        postChatMessage: true,
      };
    } else if (!createProposal && needsApproval && !wasCancelled) {
      const pauseSummary = String(approvalPauseMeta?.summary || responseText || '').trim();
      const pauseReason =
        approvalPauseMeta?.reason ||
        (/(?:^|\n)NEEDS SPLIT:/i.test(pauseSummary) ? 'needs_split' : '');
      createProposal = {
        mode: 'approval',
        title:
          pauseReason === 'unreviewed_plan'
            ? `Unreviewed Plan Approval Needed on ${item.id}`
            : pauseReason === 'needs_split'
              ? `Ticket Split Needed on ${item.id}`
              : `Approval Needed on ${item.id}`,
        summary: deniedNames
          ? `Headless permission denied for: ${deniedNames}. Fix Ubuntu AppArmor userns (\`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0\`) or allow rules in \`settings.json\`.`
          : pauseSummary.slice(0, 600),
        author: agentAuthorTag,
        payload: {
          status: 'in_progress',
          ...(pauseReason ? { pause_reason: pauseReason } : {}),
          chat_id: resolvedExternalSessionId || undefined,
        },
        postChatMessage: true,
      };
    } else if (isPlan && runRes.ok && hasRealResponse && deniedList.length === 0 && !wasCancelled) {
      const planTitle = isAgentPlan
        ? isWorkspaceAgent
          ? 'Workspace Research & Plan'
          : `Research & Plan for ${project?.name || item.project}`
        : `Proposed Plan for ${item.id}`;
      const planHeading = isAgentPlan ? '#### Research & Plan' : '#### Proposed Plan';
      const isUnreviewedPlan = runRes?.orchestrationMeta?.reviewerVerdict === 'UNREVIEWED';
      createProposal = {
        mode: 'plan',
        title: planTitle,
        summary: responseText.slice(0, 800),
        author: agentAuthorTag,
        payload: {
          ...(isAgentPlan ? { plan_scope: 'agent' } : {}),
          ...(isUnreviewedPlan ? { unreviewed_plan: true } : {}),
          append_note: `${planHeading}\n\n${responseText}`,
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
              ...(recoveryMeta || runRes.recoveryMeta
                ? { recovery: recoveryMeta || runRes.recoveryMeta }
                : {}),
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
    completingSessionIds.delete(session.id);
    claimedSessionIds.delete(session.id);

    // Refresh QA snapshot for the project after QA or merge completion (change-gated / forced)
    if (
      item?.project &&
      item.project !== 'general' &&
      (isBugHunt || session.action === 'merge' || Boolean(runRes?.orchestrationMeta?.qaVerdict))
    ) {
      try {
        await syncQaSnapshots({ projectSlugs: [item.project], force: true });
      } catch {
        // Non-fatal post-QA/merge snapshot refresh
      }
    }

    if (
      finalStatus === 'failed' &&
      !wasCancelled &&
      !isEphemeralAsk &&
      !isFailureTriage &&
      !restartInProgress &&
      typeof runFailureTriageFn === 'function'
    ) {
      let triageCancelFn = null;
      const triageOnSpawn = (child, controller = null) => {
        const cancelTriage = (signal = 'SIGTERM') => {
          try {
            if (signal !== 'SIGKILL' && typeof controller?.cancel === 'function') {
              controller.cancel();
            } else {
              child?.kill?.(signal);
            }
          } catch {
            // Ignore
          }
        };
        if (triageCancelFn) activeTriageCancels.delete(triageCancelFn);
        triageCancelFn = cancelTriage;
        activeTriageCancels.add(cancelTriage);
        if (restartInProgress) {
          cancelTriage('SIGTERM');
        }
      };
      try {
        await runFailureTriageFn({
          config: liveCfg,
          serverFeatures,
          restarting: Boolean(restartInProgress),
          session,
          item,
          finalStatus,
          wasCancelled,
          isEphemeralAsk,
          runRes,
          quotaAlert,
          recoveryMeta: recoveryMeta || runRes.recoveryMeta || null,
          cooldownTracker: triageCooldownTracker,
          cwd,
          logsDir,
          primaryLogFile: logFile,
          cliPath,
          harness: sessionHarness,
          defaultHarness: workspaceDefaultHarness,
          transport: sessionTransport,
          command: sessionCommand,
          adapter,
          modelSettings,
          detectedHarnessInfo,
          harnessOverride,
          acpSpawnFn,
          streamSpawnFn: effectiveSpawnFn,
          collectGitSnapshotFn,
          onSpawn: triageOnSpawn,
          postTriageMessageFn: async (event) => {
            await client.request(`/api/runner/sessions/${session.id}/events`, {
              method: 'POST',
              body: { events: [event] },
            });
          },
          logger,
        });
      } catch (err) {
        logger.error(
          `[runner] Failure triage hook error for ${item.id} (${session.id.slice(0, 8)}) (non-fatal): ${err?.message || String(err)}`
        );
      } finally {
        if (triageCancelFn) {
          activeTriageCancels.delete(triageCancelFn);
        }
      }
    }
    } finally {
      if (isDetachedWorktree && preparedWorktree?.worktreePath && typeof removeDetachedWorktreeFn === 'function') {
        try {
          await removeDetachedWorktreeFn({
            mainRepoCwd: preparedWorktree.mainRepoCwd || mainRepoCwd,
            worktreePath: preparedWorktree.worktreePath,
            projectsDir: liveCfg.projectsDir,
            worktreeRoot: effectiveWorktreeRoot,
          });
          logger.log(
            `[runner] Removed detached plan worktree for ${item.id}: ${preparedWorktree.worktreePath}`
          );
        } catch (err) {
          logger.error(
            `[runner] Failed to remove detached plan worktree for ${item.id} (${preparedWorktree.worktreePath}): ${err?.message || String(err)}`
          );
        }
      }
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

  if (!dryRun) {
    await utilityScheduler.runJob('git-hygiene', { reason: 'startup' });
  }

  if (detectGhFn === detectGhCli && isMockedAgentTransport) {
    ghStatusCache = { installed: false, authenticated: false, version: '' };
  } else {
    try {
      ghStatusCache = await detectGhFn();
    } catch {
      ghStatusCache = { installed: false, authenticated: false, version: '' };
    }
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
    if (!dryRun) {
      await syncQaSnapshots({ force: false }).catch(() => {});
    }
  } catch (err) {
    logger.error(`[runner] Initial server connection failed: ${err.message}`);
  }

  if (!once && !dryRun && terminalEnabledOpt && serverFeatures?.terminal !== false) {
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
  utilityScheduler.start();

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
      utilityScheduler.stop();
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
      utilityScheduler.stop();
      terminalClient.stop('runner_shutdown');
      cancelActiveTriageRuns('SIGTERM');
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

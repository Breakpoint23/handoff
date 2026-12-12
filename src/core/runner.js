import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { TOOL_ROOT, expandHome, loadConfig, getDefaultProjectsDir } from './config.js';
import { slugify, ITEM_AGENT_TYPE } from './markdown.js';
import { buildOrchestratorPrompt } from './orchestrator.js';
import {
  buildProjectAgentPrompt,
  collectLocalGitSnapshot,
  collectWorkspaceGitSnapshots,
  findCommonWorkspaceRoot,
} from './project-agent.js';
import { detectGhCli, provisionLocalProject } from './project-provisioner.js';
import { AgyStreamParser, formatCompactNumber, formatDuration } from './stream-parser.js';
import { spawnAcpAgent, buildAgyAcpArgs } from './acp-client.js';

export { buildAgyAcpArgs, spawnAcpAgent };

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

  const parentDir = searchRoot || getDefaultProjectsDir(config);
  if (fs.existsSync(parentDir)) {
    const repoHint = extractRepoDirName(projectMeta?.repo || '');
    const targetSlugs = new Set([slugify(projectSlug)]);
    if (repoHint) targetSlugs.add(slugify(repoHint));
    if (projectMeta?.name) targetSlugs.add(slugify(projectMeta.name));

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
  projectContext = null,
  gitSnapshot = null,
  workspaceSnapshots = [],
  dispatchPolicy = 'approval',
  cliPath,
  researchModel = 'flash',
  reviewModel = 'flash',
}) {
  if (item?.type === ITEM_AGENT_TYPE) {
    return buildProjectAgentPrompt({
      item,
      project,
      session,
      recentMessages,
      projectContext,
      gitSnapshot,
      workspaceSnapshots,
      dispatchPolicy,
      cliPath,
    });
  }

  const action = session?.action || 'message';
  if (action === 'orchestrate') {
    return buildOrchestratorPrompt({
      item,
      project,
      session,
      recentMessages,
      cliPath,
      researchModel,
      reviewModel,
    });
  }

  const resolvedCli = cliPath || path.join(TOOL_ROOT, 'bin/handoff.js');
  const cliRef = /\s/.test(resolvedCli) ? `"${resolvedCli}"` : resolvedCli;
  const branchInfo = item.code_branch ? `\n- Code branch: ${item.code_branch}` : '';
  const prInfo = item.code_pr ? `\n- Code PR: ${item.code_pr}` : '';
  const chatInfo = item.chat_id ? `\n- Linked Chat ID: ${item.chat_id}` : '';
  const repoInfo = project?.repo ? `\n- Project repo: ${project.repo}` : '';
  const userMsg =
    session?.user_message ||
    (action === 'plan'
      ? 'Investigate this item and propose an implementation plan before editing code.'
      : action === 'merge'
        ? 'Approved by user in Handoff — please verify and merge this branch.'
        : 'Approved to start working on this item.');

  const chatIdFlag = item.chat_id ? `--chat-id ${item.chat_id}` : '';
  const blockerRule = `If you run into an ambiguity, risky/destructive choice, or anything requiring user approval before proceeding:
- STOP cleanly without guessing.
- Submit an interactive approval card into the Handoff chat:
  node ${cliRef} propose-update ${item.id} --mode approval --status in_progress${chatIdFlag ? ` ${chatIdFlag}` : ''} --append-note 'NEEDS APPROVAL: <exact question, trade-offs, and recommended option>' --author agent:agy`;

  let actionInstructions = '';
  if (action === 'plan') {
    actionInstructions = `Action requested: PLAN FIRST (READ-ONLY — DO NOT EDIT FILES)
The user wants a clear plan and options for approval before you modify any code:
1. Explore the relevant files, components, and architecture using read-only commands and file reads.
2. Do NOT call write_file or edit_file, and do NOT modify or commit anything in this repository.
3. Do NOT run the handoff CLI yourself — the Handoff runner will stream your plan directly into the item chat with an Approve & Start Work button.
4. Output a clear, well-structured Markdown response with:
   - What you found in the codebase (citing exact file paths)
   - 2-3 concrete options with pros/cons and your recommendation
   - A concise step-by-step implementation plan
   - Any open questions needing the user's approval before starting work.`;
  } else if (action === 'merge') {
    actionInstructions = `Action requested: APPROVE & MERGE CODE
1. Inspect git status, current branch, and the target branch (${item.code_branch || 'check git branch / chat history'}).
2. Verify tests pass and there are no unintended uncommitted changes.
3. Merge the approved branch into the repository's default branch (never force-push main) and push to origin.
4. Submit completion to Handoff (use single quotes around --append-note, avoid backticks/shell expansions):
   node ${cliRef} propose-update ${item.id} --status done${chatIdFlag ? ` ${chatIdFlag}` : ''} --append-note 'Merged ${item.code_branch || 'branch'} into default branch (commit <sha>) and pushed. Verified with <tests>.' --author agent:agy`;
  } else if (action === 'message') {
    actionInstructions = `Action requested: CHAT MESSAGE / FOLLOW-UP
Respond directly to the user's message below. If you make code changes or want to update item status/branch, submit a proposal via:
   node ${cliRef} propose-update ${item.id}${chatIdFlag ? ` ${chatIdFlag}` : ''}${item.code_branch ? ` --branch ${item.code_branch}` : ''} --append-note '<concise summary>' --author agent:agy`;
  } else {
    actionInstructions = `Action requested: START WORK (APPROVED TO IMPLEMENT)
Implement the bug fix or feature described in this Handoff item (following any approved plan in the chat history):
1. Implement a clean solution on an appropriate feature/fix branch.
2. Run relevant tests/checks to verify your changes.
3. Commit your work and push the feature/fix branch (do NOT force-push main).
4. Submit completion back to Handoff (use single quotes around --append-note, avoid backticks/shell expansions):
   node ${cliRef} propose-update ${item.id} --status done --branch <your-branch>${chatIdFlag ? ` ${chatIdFlag}` : ''} --append-note 'Implemented in commit <sha> on branch <branch>. Verified with <tests>.' --author agent:agy`;
  }

  // Include recent chat context if starting a fresh conversation without --resume
  let historyBlock = '';
  if (!item.chat_id && Array.isArray(recentMessages) && recentMessages.length > 1) {
    const lines = recentMessages
      .slice(-8)
      .filter((m) => m.kind === 'text' || m.kind === 'plan' || m.kind === 'approval_request')
      .map((m) => `[${m.sender_name || m.sender_type}]: ${String(m.content || '').slice(0, 600)}`);
    if (lines.length > 0) {
      historyBlock = `\n\nRecent Item Chat History:\n${lines.join('\n\n')}`;
    }
  }

  return `You were dispatched by Handoff (session: ${session?.id || 'local'}) for item ${item.id}.

Item Summary:
- ID: ${item.id}
- Project: ${project?.name || item.project} (${item.project})${repoInfo}
- Type: ${item.type} | Status: ${item.status} | Priority: ${item.priority}
- Title: ${item.title}${branchInfo}${prInfo}${chatInfo}

User Message:
${userMsg}

Item Description:
${item.body || '(no description)'}${historyBlock}

${actionInstructions}

${blockerRule}`;
}

export function buildAgyStreamArgs({
  prompt,
  mode = 'auto',
  model = '',
  timeoutSeconds = 0,
  addDir = TOOL_ROOT,
  addDirs = [],
  resumeChatId = '',
  sandbox = false,
}) {
  const args = ['-p', prompt];
  if (resumeChatId) args.push('--resume', resumeChatId);
  if (mode) args.push('--mode', mode);
  if (sandbox) args.push('--sandbox');
  if (model) args.push('--model', model);
  args.push('--output-format', 'stream-json');
  if (timeoutSeconds && Number(timeoutSeconds) > 0) {
    args.push('--print-timeout', `${Number(timeoutSeconds)}s`);
  }
  const dirs = [];
  if (addDir) dirs.push(addDir);
  if (Array.isArray(addDirs)) {
    for (const d of addDirs) {
      if (d && !dirs.includes(d)) dirs.push(d);
    }
  }
  for (const dir of dirs) {
    args.push('--add-dir', dir);
  }
  return args;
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

export function spawnStreamingAgent({
  command = 'agy',
  args,
  cwd,
  env = {},
  logFile,
  onSpawn,
  onEvents,
}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const stream = fs.createWriteStream(logFile, { flags: 'a' });
    stream.write(
      `# Handoff v2 Runner Session\n# Time: ${new Date(startedAt).toISOString()}\n# CWD: ${cwd}\n# Command: ${command}\n\n`
    );

    const parser = new AgyStreamParser();
    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    if (onSpawn) {
      try {
        onSpawn(child);
      } catch {
        // Ignore callback errors
      }
    }

    child.stdout.on('data', (chunk) => {
      stream.write(chunk);
      const events = parser.pushChunk(chunk.toString('utf8'));
      if (events.length > 0 && onEvents) {
        onEvents(events);
      }
    });

    let stderrBuf = '';
    child.stderr.on('data', (chunk) => {
      stream.write(chunk);
      if (stderrBuf.length < 16 * 1024) stderrBuf += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      stream.write(`\n[runner error] ${err.message}\n`);
      stream.end();
      const summary = parser.getSummary();
      resolve({
        ok: false,
        code: -1,
        error: err.message,
        stderr: stderrBuf.trim(),
        ...summary,
        durationMs: Date.now() - startedAt,
        logFile,
      });
    });

    child.on('close', (code, signal) => {
      const tailEvents = parser.flush();
      if (tailEvents.length > 0 && onEvents) {
        onEvents(tailEvents);
      }
      const durationMs = Date.now() - startedAt;
      const summary = parser.getSummary();
      stream.write(
        `\n# Exit code: ${code ?? -1}${signal ? ` (signal: ${signal})` : ''} (${durationMs}ms)${summary.conversationId ? ` | chat_id: ${summary.conversationId}` : ''}\n`
      );
      stream.end();
      resolve({
        ok: code === 0 && !signal,
        code: code ?? -1,
        signal: signal || null,
        stderr: stderrBuf.trim(),
        ...summary,
        durationMs,
        logFile,
      });
    });
  });
}

export async function startRunnerLoop({
  config,
  reloadConfig = false,
  once = false,
  dryRun = false,
  maxConcurrency,
  pollIntervalMs,
  transport,
  mode,
  model,
  timeoutSeconds,
  permissionWaitMs = 20000,
  agentCommand = 'agy',
  logsDir = getDefaultRunnerLogsDir(),
  searchRoot = null,
  spawnFn,
  acpSpawnFn = spawnAcpAgent,
  provisionProjectFn = provisionLocalProject,
  detectGhFn = detectGhCli,
  saveProvisionMapping = true,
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
  const pollMs = Math.max(1000, Number(pollIntervalMs || config.runner?.pollIntervalMs || 2500));
  const heartbeatMs = Math.max(5000, Number(config.runner?.heartbeatIntervalMs || 20000));
  const configuredTransport = String(transport || config.runner?.transport || 'acp').toLowerCase();
  const effectiveTransport =
    spawnFn && !transport ? 'stream-json' : configuredTransport === 'stream-json' ? 'stream-json' : 'acp';
  const effectiveSpawnFn = spawnFn || spawnStreamingAgent;
  const effectiveMode = mode || config.runner?.mode || 'auto';
  const effectiveModel = model !== undefined ? model : config.runner?.model || '';
  const effectiveTimeout =
    timeoutSeconds !== undefined ? timeoutSeconds : config.runner?.timeoutSeconds || 0;

  const liveProjectPaths = { ...(config.projectPaths || {}) };
  const provisionedPaths = {};
  let ghStatusCache = { installed: false, authenticated: false, version: '' };
  let provisioningBusy = false;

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

  const cancelActiveEntry = (sessionId) => {
    const entry = activeChildren.get(sessionId);
    if (entry && !entry.cancelled) {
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
    return { projects: projects || [], cwdByProject, liveCfg };
  }

  async function sendHeartbeat(cwdByProject, liveCfg = null) {
    const effectiveCfg = liveCfg || getLiveConfig();
    try {
      const res = await client.request('/api/runner/heartbeat', {
        method: 'POST',
        body: {
          id: runnerId,
          name: runnerName,
          hostname: os.hostname(),
          maxConcurrency: concurrency,
          status: 'online',
          capabilities: {
            projects: Object.keys(cwdByProject),
            projectPaths: cwdByProject,
            projectsDir: effectiveCfg.projectsDir,
            agent: agentCommand,
            transport: effectiveTransport,
            interactivePermissions: effectiveTransport === 'acp',
            hasGh: Boolean(ghStatusCache.installed),
            ghAuthenticated: Boolean(ghStatusCache.authenticated),
          },
        },
      });
      // Honor any cancellation requests immediately
      for (const sid of res.cancelSessionIds || []) {
        const entry = activeChildren.get(sid);
        if (entry && !entry.cancelled) {
          logger.log(`[runner] Cancelling active session ${sid} as requested by user.`);
          cancelActiveEntry(sid);
        }
      }
    } catch (err) {
      logger.error(`[runner] Heartbeat failed: ${err.message}`);
    }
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

          // Immediately advertise the newly mapped project in heartbeat
          try {
            const { cwdByProject, liveCfg: refreshedCfg } = await discoverMappedProjects();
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
      projectContext = null,
      dispatchPolicy = 'approval',
    } = claimed;
    const isAgent = item?.type === ITEM_AGENT_TYPE;
    const isWorkspaceAgent = isAgent && item.project === 'general';
    const isPlan = session.action === 'plan';
    const isAgentReadOnly = isAgent && (Boolean(session.sandbox) || isPlan);
    const liveCfg = getLiveConfig();
    const cwd =
      session.cwd ||
      cwdByProject[item.project] ||
      resolveProjectPath(item.project, project, liveCfg, searchRoot)?.path ||
      (isWorkspaceAgent ? findCommonWorkspaceRoot(cwdByProject, TOOL_ROOT) : process.cwd());

    const gitSnapshot = isAgent && !isWorkspaceAgent ? collectLocalGitSnapshot(cwd) : null;
    const workspaceSnapshots = isWorkspaceAgent ? collectWorkspaceGitSnapshots(cwdByProject) : [];

    const prompt = buildRunnerPrompt({
      item,
      project,
      session,
      recentMessages,
      projectContext,
      gitSnapshot,
      workspaceSnapshots,
      dispatchPolicy,
      cliPath: path.join(TOOL_ROOT, 'bin/handoff.js'),
      researchModel: config.runner?.researchModel || 'flash',
      reviewModel: config.runner?.reviewModel || 'flash',
    });

    const sessionMode = isPlan || isAgentReadOnly ? 'plan' : session.mode || effectiveMode;
    const sessionModel = session.model || effectiveModel;
    const sessionAddDir = isPlan && !isAgent ? '' : TOOL_ROOT;
    const sessionAddDirs = isWorkspaceAgent
      ? Object.entries(cwdByProject)
          .filter(([slug, dir]) => slug !== 'general' && dir && dir !== cwd)
          .map(([, dir]) => dir)
      : [];
    const resumeChatId = session.agy_conversation_id || item.chat_id || '';
    const sessionSandbox = isPlan || Boolean(session.sandbox);
    const useAcp = effectiveTransport === 'acp';

    const args = useAcp
      ? buildAgyAcpArgs({
          addDir: sessionAddDir,
          addDirs: sessionAddDirs,
          sandbox: sessionSandbox,
        })
      : buildAgyStreamArgs({
          prompt,
          mode: sessionMode,
          model: sessionModel,
          timeoutSeconds: effectiveTimeout,
          addDir: sessionAddDir,
          addDirs: sessionAddDirs,
          resumeChatId,
          sandbox: sessionSandbox,
        });

    const logFile = path.join(logsDir, `${session.id}.log`);
    logger.log(
      `[runner] Executing ${item.id} (${item.project} · ${session.action} · ${effectiveTransport}${sessionSandbox ? ', sandbox' : ''}) in ${cwd}`
    );

    if (dryRun) {
      logger.log(`[runner][dry-run] Would execute: ${agentCommand} in ${cwd}`);
      return;
    }

    // Batch streaming events so deltas flow smoothly (~250ms) without hammering Postgres
    let pendingEvents = [];
    let flushInFlight = null;
    const drainEvents = async () => {
      while (pendingEvents.length > 0) {
        const batch = pendingEvents;
        pendingEvents = [];
        // Coalesce consecutive deltas in the same batch
        const coalesced = [];
        for (const ev of batch) {
          const prev = coalesced[coalesced.length - 1];
          if (ev.type === 'delta' && prev && prev.type === 'delta' && !ev.subagentKey && !prev.subagentKey) {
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
      if (flushInFlight) {
        await flushInFlight;
        if (pendingEvents.length === 0) return;
      }
      if (pendingEvents.length === 0) return;
      flushInFlight = drainEvents().finally(() => {
        flushInFlight = null;
      });
      await flushInFlight;
    };

    const flushTimer = setInterval(flushEvents, 250);
    if (flushTimer.unref) flushTimer.unref();

    const runEnv = {
      HANDOFF_SERVER_URL: config.serverUrl,
      HANDOFF_RUNNER_TOKEN: config.runnerToken || '',
      HANDOFF_SESSION_ID: session.id,
      HANDOFF_ITEM_ID: item.id,
    };

    const handleSpawn = (child, controller = null) => {
      activeChildren.set(session.id, {
        child,
        cancelled: false,
        cancel: controller?.cancel || null,
      });
      client
        .request(`/api/runner/sessions/${session.id}/runtime`, {
          method: 'POST',
          body: { pid: child?.pid ?? null, cwd },
        })
        .catch(() => {});
    };

    const handleEvents = (events) => {
      pendingEvents.push(...events);
      if (events.some((e) => e.type !== 'delta')) {
        flushEvents();
      }
    };

    const handlePermissionRequest = async (reqInfo, { signal } = {}) => {
      await flushEvents();
      const permAuthor =
        session.action === 'orchestrate' ? 'agent:agy-orchestrator' : 'agent:agy';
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

    const runRes = useAcp
      ? await acpSpawnFn({
          command: agentCommand,
          args,
          cwd,
          logFile,
          env: runEnv,
          prompt,
          mode: sessionMode,
          model: sessionModel,
          resumeChatId,
          addDir: sessionAddDir,
          addDirs: sessionAddDirs,
          sandbox: sessionSandbox,
          timeoutSeconds: effectiveTimeout,
          onSpawn: handleSpawn,
          onEvents: handleEvents,
          onPermissionRequest: handlePermissionRequest,
        })
      : await effectiveSpawnFn({
          command: agentCommand,
          args,
          cwd,
          logFile,
          env: runEnv,
          onSpawn: handleSpawn,
          onEvents: handleEvents,
        });

    clearInterval(flushTimer);
    await flushEvents();

    const wasCancelled = Boolean(activeChildren.get(session.id)?.cancelled);
    activeChildren.delete(session.id);

    const deniedList = Array.isArray(runRes.deniedActions) ? runRes.deniedActions : [];
    const deniedNames = deniedList.map((d) => d.display_name || d.action || 'action').join(', ');
    const stderrNote = runRes.stderr
      ? `\n\n> **Runner stderr:**\n> \`\`\`\n> ${runRes.stderr.slice(0, 600)}\n> \`\`\``
      : '';

    const hasRealResponse = Boolean(runRes.response && runRes.response.trim());
    let responseText = runRes.response || '';
    if (!hasRealResponse) {
      if (wasCancelled) {
        responseText = 'Run stopped by user.';
      } else if (deniedList.length > 0) {
        responseText = `**Blocked by headless permission check:** \`${deniedNames}\` was auto-denied by \`agy\` before the agent could finish.${stderrNote}`;
      } else if (!runRes.ok) {
        responseText = `Agent exited with code ${runRes.code}${runRes.error ? `: ${runRes.error}` : ''}.${stderrNote}`;
      } else {
        responseText = `(Agent completed without a final text message — inspect \`${logFile}\`.)${stderrNote}`;
      }
    } else if (deniedList.length > 0) {
      responseText += `\n\n> **Blocked Actions:** \`${deniedNames}\` was denied during headless execution.`;
    }

    const finalStatus = wasCancelled
      ? 'cancelled'
      : runRes.ok && (hasRealResponse || deniedList.length === 0)
        ? 'completed'
        : 'failed';

    const needsApproval =
      deniedList.length > 0 || /(?:^|\n)NEEDS APPROVAL:/i.test(responseText);

    const agentSenderName = isAgent
      ? isWorkspaceAgent
        ? 'Workspace Agent'
        : `${project?.name || item.project} Agent`
      : session.action === 'orchestrate'
        ? 'agy-orchestrator'
        : 'agy';

    let createProposal = null;
    if (isPlan && !isAgent && runRes.ok && hasRealResponse && deniedList.length === 0 && !wasCancelled) {
      createProposal = {
        mode: 'plan',
        title: `Proposed Plan for ${item.id}`,
        summary: responseText.slice(0, 800),
        author: 'agent:agy',
        payload: {
          append_note: `#### Proposed Plan\n\n${responseText}`,
          chat_id: runRes.conversationId || undefined,
        },
        postChatMessage: true,
      };
    } else if (needsApproval && !wasCancelled) {
      createProposal = {
        mode: 'approval',
        title: `Approval Needed on ${item.id}`,
        summary: deniedNames
          ? `Headless permission denied for: ${deniedNames}. Fix Ubuntu AppArmor userns (\`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0\`) or allow rules in \`settings.json\`.`
          : responseText.slice(0, 600),
        author: session.action === 'orchestrate' ? 'agent:agy-orchestrator' : 'agent:agy',
        payload: {
          status: 'in_progress',
          chat_id: runRes.conversationId || undefined,
        },
        postChatMessage: true,
      };
    }

    await client.request(`/api/runner/sessions/${session.id}/complete`, {
      method: 'POST',
      body: {
        status: finalStatus,
        exitCode: runRes.code,
        agyConversationId: runRes.conversationId || '',
        usage: runRes.usage || null,
        numTurns: runRes.numTurns || 0,
        durationMs: runRes.durationMs || 0,
        deniedActions: deniedList,
        finalMessage: responseText,
        messageKind: isPlan && !isAgent ? 'plan' : 'text',
        author: agentSenderName,
        createProposal,
      },
    });

    const tokStr = runRes.usage?.total_tokens
      ? `, ${formatCompactNumber(runRes.usage.total_tokens)} tokens`
      : '';
    logger.log(
      `[runner] Finished ${item.id} (${session.id.slice(0, 8)}): ${finalStatus} (${formatDuration(runRes.durationMs)}${tokStr})`
    );
  }

  async function pollOnce() {
    await pollProjectProvisions();

    if (inFlightPromises.size >= concurrency) return;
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

    while (inFlightPromises.size < concurrency) {
      let claimRes;
      try {
        claimRes = await client.request('/api/runner/claim', {
          method: 'POST',
          body: {
            runnerId,
            projects: mappedSlugs,
            cwdByProject,
          },
        });
      } catch (err) {
        logger.error(`[runner] Claim failed: ${err.message}`);
        break;
      }

      if (!claimRes.claimed) break;

      const p = executeClaimedSession(claimRes.claimed, cwdByProject)
        .catch((err) => {
          logger.error(`[runner] Session execution error: ${err.message}`);
        })
        .finally(() => {
          inFlightPromises.delete(p);
        });
      inFlightPromises.add(p);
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

  // Initial heartbeat + poll
  try {
    const { cwdByProject, liveCfg } = await discoverMappedProjects();
    logger.log(
      `[runner] Projects root: ${liveCfg.projectsDir} | gh CLI: ${ghStatusCache.installed ? (ghStatusCache.authenticated ? 'ready' : 'installed (unauthenticated)') : 'not found'}`
    );
    logger.log(
      `[runner] Mapped local projects (${Object.keys(cwdByProject).length}): ${Object.keys(cwdByProject).join(', ') || '(none — run handoff map-project <slug> <path>)'}`
    );
    await sendHeartbeat(cwdByProject, liveCfg);
  } catch (err) {
    logger.error(`[runner] Initial server connection failed: ${err.message}`);
  }

  await pollOnce();

  if (once) {
    if (inFlightPromises.size > 0) {
      await Promise.allSettled(Array.from(inFlightPromises));
    }
    return;
  }

  const pollTimer = setInterval(pollOnce, pollMs);
  const hbTimer = setInterval(async () => {
    try {
      const { cwdByProject, liveCfg } = await discoverMappedProjects();
      await sendHeartbeat(cwdByProject, liveCfg);
    } catch {
      // Handled in heartbeat
    }
  }, heartbeatMs);

  await new Promise((resolve) => {
    const shutdown = async () => {
      clearInterval(pollTimer);
      clearInterval(hbTimer);
      logger.log('\n[runner] Stopping…');
      if (inFlightPromises.size > 0) {
        logger.log(`[runner] Waiting for ${inFlightPromises.size} active session(s) to finish…`);
        await Promise.allSettled(Array.from(inFlightPromises));
      }
      logger.log('[runner] Stopped.');
      resolve();
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}

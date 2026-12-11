import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { TOOL_ROOT, expandHome } from './config.js';
import { slugify } from './markdown.js';
import { getGitStatus, syncWithRemote } from './git.js';
import { buildOrchestratorPrompt } from './orchestrator.js';

export function getDefaultWatcherStatePath() {
  return path.join(TOOL_ROOT, '.handoff-watcher-state.json');
}

export function getDefaultWatcherLogsDir() {
  return path.join(TOOL_ROOT, '.handoff-logs');
}

export function getDefaultWatcherPidPath() {
  return path.join(TOOL_ROOT, '.handoff-watcher.pid');
}

export function isProcessAlive(pid) {
  if (!pid || !Number.isInteger(Number(pid)) || Number(pid) <= 0) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function createAsyncMutex() {
  let chain = Promise.resolve();
  return function runExclusive(fn) {
    const next = chain.then(fn, fn);
    chain = next.catch(() => {});
    return next;
  };
}

export function loadWatcherState(statePath = getDefaultWatcherStatePath()) {
  if (!fs.existsSync(statePath)) {
    return { processed: {}, itemChats: {}, active: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return {
      processed: parsed && typeof parsed.processed === 'object' ? parsed.processed : {},
      itemChats: parsed && typeof parsed.itemChats === 'object' ? parsed.itemChats : {},
      active: parsed && typeof parsed.active === 'object' ? parsed.active : {},
    };
  } catch {
    return { processed: {}, itemChats: {}, active: {} };
  }
}

export function saveWatcherState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const normalized = {
    processed: state.processed || {},
    itemChats: state.itemChats || {},
    active: state.active || {},
  };
  fs.writeFileSync(statePath, JSON.stringify(normalized, null, 2) + '\n', { mode: 0o600 });
}

/**
 * Remove stale entries from state.active whose watcher/agent PID is no longer alive.
 */
export function cleanupStaleActiveRuns(statePath = getDefaultWatcherStatePath(), pidCheckFn = isProcessAlive) {
  const state = loadWatcherState(statePath);
  const activeEntries = Object.entries(state.active || {});
  if (activeEntries.length === 0) return [];

  const cleaned = [];
  let changed = false;
  for (const [dispatchId, info] of activeEntries) {
    const ownerPid = info?.watcherPid || info?.pid;
    if (!ownerPid || !pidCheckFn(ownerPid)) {
      delete state.active[dispatchId];
      cleaned.push(dispatchId);
      changed = true;
    }
  }
  if (changed) saveWatcherState(statePath, state);
  return cleaned;
}

export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const inputTokens = Number(raw.input_tokens ?? raw.inputTokens ?? 0) || 0;
  const outputTokens = Number(raw.output_tokens ?? raw.outputTokens ?? 0) || 0;
  const thinkingTokens = Number(raw.thinking_tokens ?? raw.thinkingTokens ?? 0) || 0;
  const cacheReadTokens = Number(raw.cache_read_tokens ?? raw.cacheReadTokens ?? 0) || 0;
  const totalTokens =
    Number(raw.total_tokens ?? raw.totalTokens ?? 0) || inputTokens + outputTokens;

  if (!inputTokens && !outputTokens && !cacheReadTokens && !totalTokens) return null;
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    thinking_tokens: thinkingTokens,
    cache_read_tokens: cacheReadTokens,
    total_tokens: totalTokens,
  };
}

export function formatCompactNumber(num) {
  const n = Number(num || 0);
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(n));
}

export function formatDuration(ms) {
  const totalSec = Math.max(0, Math.round(Number(ms || 0) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

export function formatRunStatsLine({ usage, durationMs, numTurns }) {
  const parts = [];
  if (usage && usage.total_tokens > 0) {
    const breakdown = [];
    if (usage.input_tokens) breakdown.push(`${formatCompactNumber(usage.input_tokens)} in`);
    if (usage.output_tokens) breakdown.push(`${formatCompactNumber(usage.output_tokens)} out`);
    if (usage.cache_read_tokens) {
      breakdown.push(`${formatCompactNumber(usage.cache_read_tokens)} cached`);
    }
    parts.push(
      `${formatCompactNumber(usage.total_tokens)} tokens${breakdown.length ? ` (${breakdown.join(' · ')})` : ''}`
    );
  }
  if (durationMs && durationMs > 0) {
    parts.push(formatDuration(durationMs));
  }
  if (numTurns && numTurns > 0) {
    parts.push(`${numTurns} ${numTurns === 1 ? 'turn' : 'turns'}`);
  }
  if (parts.length === 0) return '';
  return `> _Run stats: ${parts.join(' · ')}_`;
}

export function parseAgyJsonOutput(outputText) {
  const empty = {
    chatId: '',
    response: '',
    status: '',
    deniedActions: [],
    numTurns: 0,
    durationSeconds: 0,
    usage: null,
  };
  if (!outputText) return empty;
  const trimmed = String(outputText).trim();
  const candidates = [trimmed];
  const lines = trimmed
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].startsWith('{') && lines[i].endsWith('}')) {
      candidates.push(lines[i]);
    }
  }
  for (const raw of candidates) {
    try {
      const obj = JSON.parse(raw);
      if (!obj || typeof obj !== 'object') continue;
      const chatId =
        obj.conversation_id ||
        obj.conversationId ||
        obj.session_id ||
        obj.sessionId ||
        obj.conversation?.id ||
        '';
      const response =
        typeof obj.response === 'string'
          ? obj.response
          : typeof obj.result === 'string'
            ? obj.result
            : '';
      const deniedActions = Array.isArray(obj.denied_actions) ? obj.denied_actions : [];
      const usage = normalizeUsage(obj.usage);
      if (chatId || response || deniedActions.length > 0 || obj.status || usage) {
        return {
          chatId: typeof chatId === 'string' ? chatId.trim() : '',
          response: response.trim(),
          status: typeof obj.status === 'string' ? obj.status : '',
          deniedActions,
          numTurns: Number(obj.num_turns || 0),
          durationSeconds: Number(obj.duration_seconds || 0),
          usage,
        };
      }
    } catch {
      // Not valid JSON
    }
  }
  return { ...empty, response: trimmed };
}

export function extractChatIdFromOutput(outputText) {
  return parseAgyJsonOutput(outputText).chatId;
}

function extractRepoDirName(repoUrl) {
  if (!repoUrl) return '';
  const cleaned = String(repoUrl).trim().replace(/\/+$/, '').replace(/\.git$/i, '');
  const parts = cleaned.split(/[/:]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

/**
 * Resolve a Handoff project slug to a local working directory on this machine.
 * Precedence:
 * 1. Explicit mapping in config.projectPaths[slug]
 * 2. project.repo if it is already an existing local directory
 * 3. Sibling directory under parent of TOOL_ROOT (e.g. ~/Documents/Github/<repo>)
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

  const parentDir = searchRoot || path.dirname(TOOL_ROOT);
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

export function findPendingDispatches(items, watcherState, inFlightIds = null) {
  const processed = (watcherState && watcherState.processed) || {};
  return items
    .filter(
      (item) =>
        item.dispatch_id &&
        item.dispatch_action &&
        !processed[item.dispatch_id] &&
        !(inFlightIds && inFlightIds.has(item.dispatch_id))
    )
    .sort((a, b) => {
      const ta = new Date(a.dispatch_requested_at || a.updated_at || 0).getTime();
      const tb = new Date(b.dispatch_requested_at || b.updated_at || 0).getTime();
      return ta - tb;
    });
}

export function buildDispatchPrompt({
  item,
  project,
  cliPath,
  researchModel = 'flash',
  reviewModel = 'flash',
}) {
  if (item.dispatch_action === 'orchestrate') {
    return buildOrchestratorPrompt({
      item,
      project,
      cliPath,
      researchModel,
      reviewModel,
    });
  }
  const resolvedCli = cliPath || path.join(TOOL_ROOT, 'bin/handoff.js');
  const branchInfo = item.code_branch ? `\n- Code branch: ${item.code_branch}` : '';
  const prInfo = item.code_pr ? `\n- Code PR: ${item.code_pr}` : '';
  const chatInfo = item.chat_id ? `\n- Linked Chat ID: ${item.chat_id}` : '';
  const repoInfo = project?.repo ? `\n- Project repo: ${project.repo}` : '';
  const userMsg = item.dispatch_message
    ? item.dispatch_message
    : item.dispatch_action === 'plan'
      ? 'Investigate this item and propose an implementation plan before editing code.'
      : item.dispatch_action === 'merge'
        ? 'Approved by user in Handoff — please verify and merge this branch.'
        : 'Approved to start working on this item.';

  const chatIdFlag = '--chat-id "${ANTIGRAVITY_CONVERSATION_ID:-}"';
  const blockerRule = `If you run into an ambiguity, risky/destructive choice, or anything requiring user approval before proceeding:
   - STOP cleanly without guessing.
   - Propose a status update back to Handoff so the user can review and reply on their phone:
     node "${resolvedCli}" propose-update ${item.id} --status in_progress ${chatIdFlag} --clear-dispatch --append-note "NEEDS APPROVAL: <describe the exact question, trade-offs, and recommended option>" --author "agent:agy" --push --pr`;

  let actionInstructions = '';
  if (item.dispatch_action === 'plan') {
    actionInstructions = `Action requested: PLAN FIRST (READ-ONLY — DO NOT EDIT FILES)
The user wants a clear plan and options for approval before you modify any code:
1. Explore the relevant files, components, and architecture using read-only commands and file reads.
2. Do NOT call write_file or edit_file, and do NOT modify or commit anything in this repository.
3. Do NOT run the handoff CLI yourself — the Handoff watcher will automatically submit your final response as a Handoff proposal PR for the user to review on their phone.
4. Output a clear, well-structured Markdown response with:
   - What you found in the codebase (citing exact file paths)
   - 2-3 concrete options with pros/cons and your recommendation
   - A concise step-by-step implementation plan
   - Any open questions needing the user's approval before starting work.`;
  } else if (item.dispatch_action === 'merge') {
    actionInstructions = `Action requested: APPROVE & MERGE CODE
The user approved this work from Handoff and wants you to finalize/merge it in this local repository:
1. Inspect git status, current branch, and the target branch (${item.code_branch || 'check git branch / item notes'}).
2. Verify tests pass and there are no unintended uncommitted changes.
3. Merge the approved branch into the repository's main/default branch (fast-forward or clean merge commit, never force-push main) and push to origin using local git/SSH.
4. Report completion back to Handoff by running:
   node "${resolvedCli}" propose-update ${item.id} --status done ${chatIdFlag} --clear-dispatch --append-note "Merged ${item.code_branch || 'branch'} into main (commit <sha>) and pushed. Verified with <tests>." --author "agent:agy" --push --pr`;
  } else if (item.dispatch_action === 'message') {
    actionInstructions = `Action requested: USER MESSAGE / FOLLOW-UP INSTRUCTION
Carry out the user's instruction below (or answer their question) in this repository, run relevant verification/tests if code changed, and report back to Handoff by running:
   node "${resolvedCli}" propose-update ${item.id} ${chatIdFlag} --clear-dispatch${item.code_branch ? ` --branch "${item.code_branch}"` : ''} --append-note "<summary of what you did, answers, and test results>" --author "agent:agy" --push --pr`;
  } else {
    actionInstructions = `Action requested: START WORK (APPROVED TO IMPLEMENT)
Implement the bug fix or feature described in this Handoff item (following any approved plan in the item history):
1. Implement a clean solution on an appropriate branch.
2. Run relevant tests/checks to verify your changes.
3. Commit your work (and push the feature/fix branch if appropriate — do NOT force-push main).
4. Report your progress/completion back to Handoff by running:
   node "${resolvedCli}" propose-update ${item.id} --status done --branch "<your-branch>" ${chatIdFlag} --clear-dispatch --append-note "Fixed/implemented in commit <sha> on branch <branch>. Verified with <tests>." --author "agent:agy" --push --pr`;
  }

  return `You were dispatched by Handoff (dispatch_id: ${item.dispatch_id}) for item ${item.id}.

Item Summary:
- ID: ${item.id}
- Project: ${project?.name || item.project} (${item.project})${repoInfo}
- Type: ${item.type} | Status: ${item.status} | Priority: ${item.priority}
- Title: ${item.title}${branchInfo}${prInfo}${chatInfo}

User Instruction:
${userMsg}

Full Item Description & History:
${item.body || '(no description)'}

${actionInstructions}

${blockerRule}

Rules:
- Never write directly to main in the Handoff data repo; always use \`propose-update ... --push --pr\`.
- Always pass \`${chatIdFlag}\` and \`--clear-dispatch\` in your Handoff \`propose-update\` so the chat session stays linked and approving your PR clears the dispatch badge.`;
}

export function buildAgyArgs({
  prompt,
  mode = 'auto',
  model = '',
  timeoutSeconds = 0,
  addDir = TOOL_ROOT,
  resumeChatId = '',
  outputFormat = 'json',
  sandbox = false,
}) {
  const args = ['-p', prompt];
  if (resumeChatId) args.push('--resume', resumeChatId);
  if (mode) args.push('--mode', mode);
  if (sandbox) args.push('--sandbox');
  if (model) args.push('--model', model);
  if (outputFormat) args.push('--output-format', outputFormat);
  if (timeoutSeconds && Number(timeoutSeconds) > 0) {
    args.push('--print-timeout', `${Number(timeoutSeconds)}s`);
  }
  if (addDir) args.push('--add-dir', addDir);
  return args;
}

export function spawnAgentRun({ command = 'agy', args, cwd, logFile, onSpawn }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const stream = fs.createWriteStream(logFile, { flags: 'a' });
    stream.write(
      `# Handoff Watcher Run\n# Time: ${new Date(startedAt).toISOString()}\n# CWD: ${cwd}\n# Command: ${command}\n\n`
    );

    const child = spawn(command, args, {
      cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    if (onSpawn && child.pid) {
      try {
        onSpawn(child.pid);
      } catch {
        // Ignore callback errors
      }
    }

    let stdoutBuf = '';
    child.stdout.on('data', (chunk) => {
      stream.write(chunk);
      if (stdoutBuf.length < 512 * 1024) stdoutBuf += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => stream.write(chunk));

    child.on('error', (err) => {
      stream.write(`\n[watcher error] ${err.message}\n`);
      stream.end();
      resolve({
        ok: false,
        code: -1,
        error: err.message,
        chatId: '',
        response: '',
        deniedActions: [],
        usage: null,
        numTurns: 0,
        logFile,
        durationMs: Date.now() - startedAt,
      });
    });

    child.on('close', (code) => {
      const durationMs = Date.now() - startedAt;
      const parsed = parseAgyJsonOutput(stdoutBuf);
      const stats = formatRunStatsLine({
        usage: parsed.usage,
        durationMs,
        numTurns: parsed.numTurns,
      });
      stream.write(
        `\n# Exit code: ${code} (${durationMs}ms)${parsed.chatId ? ` | chat_id: ${parsed.chatId}` : ''}${stats ? ` | ${stats}` : ''}\n`
      );
      stream.end();
      resolve({
        ok: code === 0,
        code: code ?? -1,
        chatId: parsed.chatId,
        response: parsed.response,
        deniedActions: parsed.deniedActions,
        usage: parsed.usage,
        numTurns: parsed.numTurns,
        logFile,
        durationMs,
      });
    });
  });
}

/**
 * Parallel per-project dispatcher:
 * - Different projects run concurrently up to `maxConcurrency`.
 * - Two dispatches targeting the same project are serialized so they never corrupt the same git checkout.
 * - All mutations on Handoff's `trackr-data` repo and `.handoff-watcher-state.json` are serialized via mutexes.
 */
export function createDispatchRuntime({
  maxConcurrency = 2,
  dataRepoMutex = createAsyncMutex(),
  stateMutex = createAsyncMutex(),
} = {}) {
  return {
    maxConcurrency: Math.max(1, Number(maxConcurrency) || 2),
    activeProjects: new Set(),
    inFlightDispatches: new Set(),
    inFlightPromises: new Set(),
    dataRepoMutex,
    stateMutex,
  };
}

export async function executeSingleDispatch({
  item,
  projectMeta,
  resolved,
  config,
  store,
  statePath,
  logsDir,
  skipSync,
  mode,
  model,
  timeoutSeconds,
  agentCommand,
  spawnFn,
  logger,
  runtime,
}) {
  const isPlan = item.dispatch_action === 'plan';
  const isOrchestrate = item.dispatch_action === 'orchestrate';
  const actionMode = mode;
  const useSandbox = isPlan;
  const logFile = path.join(logsDir, `${item.dispatch_id}.log`);

  const resumeChatId = await runtime.stateMutex(async () => {
    const st = loadWatcherState(statePath);
    return item.chat_id || st.itemChats?.[item.id] || '';
  });

  const prompt = buildDispatchPrompt({
    item,
    project: projectMeta,
    cliPath: path.join(TOOL_ROOT, 'bin/handoff.js'),
    researchModel: config.watcher?.researchModel || 'flash',
    reviewModel: config.watcher?.reviewModel || 'flash',
  });
  const args = buildAgyArgs({
    prompt,
    mode: actionMode,
    model,
    timeoutSeconds,
    addDir: isPlan ? '' : TOOL_ROOT,
    resumeChatId,
    sandbox: useSandbox,
  });

  const startedAt = new Date().toISOString();
  logger.log(
    `[watcher] Executing ${item.id} (${item.project} · ${item.dispatch_action}, mode=${actionMode}${useSandbox ? ', sandbox' : ''}${resumeChatId ? `, resume=${resumeChatId}` : ''}) in ${resolved.path} -> log: ${logFile}`
  );

  // Record active in-flight run for `handoff status`
  await runtime.stateMutex(async () => {
    const st = loadWatcherState(statePath);
    st.active[item.dispatch_id] = {
      itemId: item.id,
      project: item.project,
      action: item.dispatch_action,
      mode: actionMode,
      cwd: resolved.path,
      logFile,
      startedAt,
      watcherPid: process.pid,
      agentPid: null,
    };
    saveWatcherState(statePath, st);
  });

  // Snapshot existing proposals before the run (serialized on dataRepoMutex)
  const proposalsBefore = await runtime.dataRepoMutex(async () => {
    const list = await store.listProposals().catch(() => []);
    return new Set(list.filter((p) => p.source !== 'error').map((p) => p.id));
  });

  const runRes = await spawnFn({
    command: agentCommand,
    args,
    cwd: resolved.path,
    logFile,
    item,
    prompt,
    resumeChatId,
    onSpawn: (agentPid) => {
      runtime.stateMutex(async () => {
        const st = loadWatcherState(statePath);
        if (st.active[item.dispatch_id]) {
          st.active[item.dispatch_id].agentPid = agentPid;
          saveWatcherState(statePath, st);
        }
      });
    },
  });

  const finalChatId = runRes.chatId || resumeChatId || '';
  const usage = normalizeUsage(runRes.usage);
  const statsLine = formatRunStatsLine({
    usage,
    durationMs: runRes.durationMs,
    numTurns: runRes.numTurns,
  });

  // Auto-submit proposal PR (serialized on dataRepoMutex so parallel repos never clash on data/.git)
  let autoProposal = null;
  try {
    await runtime.dataRepoMutex(async () => {
      const proposalsAfter = await store.listProposals().catch(() => []);
      const agentOpenedProposal = proposalsAfter.some(
        (p) =>
          p.source !== 'error' &&
          !proposalsBefore.has(p.id) &&
          (p.itemDiffs || []).some((d) => d.item?.id === item.id)
      );

      if (isPlan || !agentOpenedProposal) {
        const deniedList = Array.isArray(runRes.deniedActions) ? runRes.deniedActions : [];
        const noteParts = [];
        if (isPlan) noteParts.push('#### Proposed Plan');
        else if (isOrchestrate) noteParts.push('#### Orchestrated Run Summary');
        if (runRes.response) {
          noteParts.push(runRes.response);
        } else if (!runRes.ok) {
          noteParts.push(
            `Agent exited with code ${runRes.code}${runRes.error ? `: ${runRes.error}` : ''}.`
          );
        } else {
          noteParts.push('(Agent completed with no text response — inspect local watcher log.)');
        }
        if (deniedList.length > 0) {
          const names = deniedList.map((d) => d.display_name || d.action || 'action').join(', ');
          noteParts.push(
            `> **NEEDS APPROVAL / Blocked Actions:** \`${names}\` was denied during headless execution.`
          );
        }
        if (statsLine) {
          noteParts.push(statsLine);
        }

        const gitStatus = await getGitStatus(config.dataDir);
        const canPush = !skipSync && Boolean(gitStatus.remoteUrl);
        const canOpenPr =
          canPush &&
          Boolean(config.githubRepo || gitStatus.githubRepoDetected) &&
          Boolean(config.githubToken);

        autoProposal = await store.createProposal({
          mode: 'update',
          itemId: item.id,
          chatId: finalChatId || undefined,
          clearDispatch: true,
          appendNote: noteParts.join('\n\n'),
          author: isOrchestrate ? 'agent:agy-orchestrator' : 'agent:agy',
          push: canPush,
          openPr: canOpenPr,
        });
        logger.log(
          `[watcher] Submitted Handoff proposal for ${item.id}: ${autoProposal.prUrl || autoProposal.branchName}`
        );
      }
    });
  } catch (propErr) {
    logger.error(`[watcher] Could not auto-submit proposal for ${item.id}: ${propErr.message}`);
  }

  const record = {
    itemId: item.id,
    project: item.project,
    action: item.dispatch_action,
    orchestrated: isOrchestrate,
    mode: actionMode,
    sandbox: useSandbox,
    chatId: finalChatId,
    prUrl: autoProposal?.prUrl || null,
    branchName: autoProposal?.branchName || null,
    cwd: resolved.path,
    status: runRes.ok ? 'completed' : 'failed',
    exitCode: runRes.code,
    deniedActions: runRes.deniedActions || [],
    usage,
    numTurns: Number(runRes.numTurns || 0),
    logFile: runRes.logFile || logFile,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: runRes.durationMs || 0,
  };

  await runtime.stateMutex(async () => {
    const st = loadWatcherState(statePath);
    delete st.active[item.dispatch_id];
    if (finalChatId) st.itemChats[item.id] = finalChatId;
    st.processed[item.dispatch_id] = record;
    saveWatcherState(statePath, st);
  });

  const tokenSummary = usage ? `, ${formatCompactNumber(usage.total_tokens)} tokens` : '';
  logger.log(
    `[watcher] Finished ${item.id} (${item.dispatch_id}): ${record.status} (exit ${record.exitCode}, ${formatDuration(record.durationMs)}${tokenSummary}${finalChatId ? `, chat_id=${finalChatId}` : ''})`
  );
  return { ...record, dispatchId: item.dispatch_id };
}

export async function runWatchCycle({
  config,
  store,
  statePath = getDefaultWatcherStatePath(),
  logsDir = getDefaultWatcherLogsDir(),
  dryRun = false,
  skipSync = false,
  mode,
  model,
  timeoutSeconds,
  maxConcurrency,
  waitForCompletion = true,
  runtime = null,
  agentCommand = 'agy',
  searchRoot = null,
  syncFn = syncWithRemote,
  spawnFn = spawnAgentRun,
  logger = console,
}) {
  const effectiveConcurrency = Math.max(
    1,
    Number(maxConcurrency || config.watcher?.maxConcurrency || 2)
  );
  const rt = runtime || createDispatchRuntime({ maxConcurrency: effectiveConcurrency });
  rt.maxConcurrency = effectiveConcurrency;

  if (!skipSync) {
    await rt.dataRepoMutex(async () => {
      const gitStatus = await getGitStatus(config.dataDir);
      if (gitStatus.remoteUrl) {
        const syncRes = await syncFn(config.dataDir, config.defaultBranch || 'main');
        if (!syncRes.ok) {
          logger.error(`[watcher] Sync warning: ${syncRes.error}`);
        }
      }
    });
  }

  const projects = store.getProjects();
  const projectMap = new Map(projects.map((p) => [p.slug, p]));
  const items = store.listItems();
  const watcherState = loadWatcherState(statePath);
  const pending = findPendingDispatches(items, watcherState, rt.inFlightDispatches);

  if (pending.length === 0) {
    return { checked: items.length, pending: 0, executed: [] };
  }

  const effectiveMode = mode || config.watcher?.mode || 'auto';
  const effectiveModel = model !== undefined ? model : config.watcher?.model || '';
  const effectiveTimeout =
    timeoutSeconds !== undefined ? timeoutSeconds : config.watcher?.timeoutSeconds || 0;

  if (dryRun) {
    const executed = [];
    for (const item of pending) {
      const projectMeta = projectMap.get(item.project) || { slug: item.project, name: item.project };
      const resolved = resolveProjectPath(item.project, projectMeta, config, searchRoot);
      if (!resolved) {
        logger.warn(
          `[watcher] Skipping ${item.id} (${item.dispatch_id}): no local directory mapped for project "${item.project}". Run: node bin/handoff.js map-project ${item.project} /path/to/repo`
        );
        executed.push({ itemId: item.id, dispatchId: item.dispatch_id, status: 'unmapped' });
        continue;
      }
      const isPlan = item.dispatch_action === 'plan';
      const resumeChatId = item.chat_id || watcherState.itemChats?.[item.id] || '';
      const prompt = buildDispatchPrompt({
        item,
        project: projectMeta,
        cliPath: path.join(TOOL_ROOT, 'bin/handoff.js'),
        researchModel: config.watcher?.researchModel || 'flash',
        reviewModel: config.watcher?.reviewModel || 'flash',
      });
      logger.log(
        `[watcher][dry-run] Would dispatch ${item.id} (${item.project} · ${item.dispatch_action}, mode=${effectiveMode}${isPlan ? ', sandbox' : ''}${resumeChatId ? `, resume=${resumeChatId}` : ''}) in ${resolved.path} [${resolved.source}]`
      );
      executed.push({
        itemId: item.id,
        dispatchId: item.dispatch_id,
        action: item.dispatch_action,
        mode: effectiveMode,
        sandbox: isPlan,
        resumeChatId,
        cwd: resolved.path,
        status: 'dry_run',
        prompt,
      });
    }
    return { checked: items.length, pending: pending.length, executed };
  }

  // Schedule pending dispatches:
  // - In waitForCompletion=true mode (CLI `--once` / tests): drain all runnable dispatches
  //   with per-project serialization & up to `maxConcurrency` parallel projects.
  // - In waitForCompletion=false mode (continuous daemon ticks): launch up to available slots
  //   immediately without blocking the poll loop for other repos!
  const remaining = [...pending];
  const executed = [];
  const skippedUnmapped = new Set();

  const tryLaunchNext = () => {
    let launchedAny = false;
    for (let i = 0; i < remaining.length; ) {
      if (rt.inFlightDispatches.size >= rt.maxConcurrency) break;
      const item = remaining[i];
      if (rt.activeProjects.has(item.project)) {
        i++;
        continue;
      }

      const projectMeta = projectMap.get(item.project) || { slug: item.project, name: item.project };
      const resolved = resolveProjectPath(item.project, projectMeta, config, searchRoot);
      if (!resolved) {
        remaining.splice(i, 1);
        if (!skippedUnmapped.has(item.dispatch_id)) {
          skippedUnmapped.add(item.dispatch_id);
          logger.warn(
            `[watcher] Skipping ${item.id} (${item.dispatch_id}): no local directory mapped for project "${item.project}". Run: node bin/handoff.js map-project ${item.project} /path/to/repo`
          );
          executed.push({ itemId: item.id, dispatchId: item.dispatch_id, status: 'unmapped' });
        }
        continue;
      }

      remaining.splice(i, 1);
      rt.activeProjects.add(item.project);
      rt.inFlightDispatches.add(item.dispatch_id);
      launchedAny = true;

      const taskPromise = executeSingleDispatch({
        item,
        projectMeta,
        resolved,
        config,
        store,
        statePath,
        logsDir,
        skipSync,
        mode: effectiveMode,
        model: effectiveModel,
        timeoutSeconds: effectiveTimeout,
        agentCommand,
        spawnFn,
        logger,
        runtime: rt,
      })
        .then((res) => {
          executed.push(res);
          return res;
        })
        .finally(() => {
          rt.activeProjects.delete(item.project);
          rt.inFlightDispatches.delete(item.dispatch_id);
          rt.inFlightPromises.delete(taskPromise);
        });

      rt.inFlightPromises.add(taskPromise);
    }
    return launchedAny;
  };

  tryLaunchNext();

  if (waitForCompletion) {
    while (rt.inFlightPromises.size > 0 || remaining.length > 0) {
      if (rt.inFlightPromises.size > 0) {
        await Promise.race(rt.inFlightPromises);
      }
      const startedMore = tryLaunchNext();
      if (!startedMore && rt.inFlightPromises.size === 0) {
        break;
      }
    }
  }

  return {
    checked: items.length,
    pending: pending.length,
    executed,
  };
}

export function getWatcherStatus({
  config,
  store,
  statePath = getDefaultWatcherStatePath(),
  pidPath = getDefaultWatcherPidPath(),
  pidCheckFn = isProcessAlive,
}) {
  let daemonPid = null;
  let daemonRunning = false;
  if (fs.existsSync(pidPath)) {
    const rawPid = Number(fs.readFileSync(pidPath, 'utf8').trim());
    if (Number.isInteger(rawPid) && rawPid > 0) {
      daemonPid = rawPid;
      daemonRunning = pidCheckFn(rawPid);
    }
  }

  cleanupStaleActiveRuns(statePath, pidCheckFn);
  const state = loadWatcherState(statePath);
  const items = store.listItems();
  const active = Object.entries(state.active || {}).map(([dispatchId, info]) => ({
    dispatchId,
    ...info,
    elapsedMs: info.startedAt ? Math.max(0, Date.now() - new Date(info.startedAt).getTime()) : 0,
  }));
  const activeIds = new Set(active.map((a) => a.dispatchId));
  const pending = findPendingDispatches(items, state, activeIds).map((i) => ({
    itemId: i.id,
    project: i.project,
    action: i.dispatch_action,
    dispatchId: i.dispatch_id,
    requestedAt: i.dispatch_requested_at,
    message: i.dispatch_message,
  }));

  const processedList = Object.entries(state.processed || {})
    .map(([dispatchId, rec]) => ({ dispatchId, ...rec }))
    .sort((a, b) => new Date(b.finishedAt || 0).getTime() - new Date(a.finishedAt || 0).getTime());

  const todayPrefix = new Date().toISOString().slice(0, 10);
  const totals = {
    runs: processedList.length,
    todayRuns: 0,
    totalTokens: 0,
    todayTokens: 0,
    cacheReadTokens: 0,
  };
  for (const rec of processedList) {
    const tok = rec.usage?.total_tokens || 0;
    const cache = rec.usage?.cache_read_tokens || 0;
    totals.totalTokens += tok;
    totals.cacheReadTokens += cache;
    if ((rec.finishedAt || rec.startedAt || '').startsWith(todayPrefix)) {
      totals.todayRuns += 1;
      totals.todayTokens += tok;
    }
  }

  return {
    daemon: { running: daemonRunning, pid: daemonPid },
    maxConcurrency: Number(config.watcher?.maxConcurrency || 2),
    active,
    pending,
    recent: processedList.slice(0, 8),
    totals,
  };
}

/**
 * Safely read the tail of a watcher or dispatch log file (strictly sanitized against path traversal).
 */
export function readWatcherLog(
  logId,
  logsDir = getDefaultWatcherLogsDir(),
  maxBytes = 64 * 1024
) {
  const safeId = String(logId || '').trim();
  if (!safeId || !/^[A-Za-z0-9_-]+$/.test(safeId)) {
    const err = new Error('Invalid log identifier.');
    err.status = 400;
    throw err;
  }
  const fileName = `${safeId}.log`;
  const resolvedDir = path.resolve(logsDir);
  const fullPath = path.resolve(resolvedDir, fileName);
  if (!fullPath.startsWith(resolvedDir + path.sep)) {
    const err = new Error('Invalid log path.');
    err.status = 400;
    throw err;
  }
  if (!fs.existsSync(fullPath)) {
    const err = new Error(`Log "${safeId}" not found.`);
    err.status = 404;
    throw err;
  }
  const stat = fs.statSync(fullPath);
  const start = Math.max(0, stat.size - maxBytes);
  const length = stat.size - start;
  const fd = fs.openSync(fullPath, 'r');
  try {
    const buf = Buffer.alloc(length);
    if (length > 0) fs.readSync(fd, buf, 0, length, start);
    return {
      id: safeId,
      size: stat.size,
      truncated: start > 0,
      updatedAt: stat.mtime.toISOString(),
      content: buf.toString('utf8'),
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Send SIGUSR1 to a co-located handoff watch daemon so it wakes up immediately on new dispatch.
 */
export function signalWatcherWakeup(pidPath = getDefaultWatcherPidPath()) {
  if (!fs.existsSync(pidPath)) return false;
  const rawPid = Number(fs.readFileSync(pidPath, 'utf8').trim());
  if (!Number.isInteger(rawPid) || rawPid <= 0 || !isProcessAlive(rawPid)) return false;
  try {
    process.kill(rawPid, 'SIGUSR1');
    return true;
  } catch {
    return false;
  }
}

export async function startWatcherLoop(options) {
  const intervalSec = Math.max(
    5,
    Number(options.intervalSeconds || options.config?.watcher?.intervalSeconds || 30)
  );
  const maxConcurrency = Math.max(
    1,
    Number(options.maxConcurrency || options.config?.watcher?.maxConcurrency || 2)
  );
  const statePath = options.statePath || getDefaultWatcherStatePath();
  const pidPath = options.pidPath || getDefaultWatcherPidPath();
  const logger = options.logger || console;

  const cleaned = cleanupStaleActiveRuns(statePath);
  if (cleaned.length > 0) {
    logger.log(`[watcher] Cleared ${cleaned.length} stale in-flight entry/entries from previous run.`);
  }

  logger.log(
    `[watcher] Starting Handoff watcher (interval: ${intervalSec}s, maxConcurrency: ${maxConcurrency}, mode: ${options.mode || options.config?.watcher?.mode || 'auto'}${options.dryRun ? ', DRY-RUN' : ''})`
  );
  logger.log(`[watcher] Data repo: ${options.config.dataDir}`);

  if (!options.once) {
    try {
      fs.writeFileSync(pidPath, `${process.pid}\n`);
    } catch {
      // Ignore pid write failures in read-only contexts
    }
  }

  const runtime = createDispatchRuntime({ maxConcurrency });
  let polling = false;
  let queuedWakeup = false;

  const tick = async () => {
    if (polling) {
      queuedWakeup = true;
      return;
    }
    polling = true;
    try {
      await runWatchCycle({
        ...options,
        statePath,
        maxConcurrency,
        runtime,
        waitForCompletion: Boolean(options.once),
      });
    } catch (err) {
      logger.error(`[watcher] Cycle error: ${err.message}`);
    } finally {
      polling = false;
      if (queuedWakeup && !options.once) {
        queuedWakeup = false;
        setImmediate(tick);
      }
    }
  };

  await tick();
  if (options.once) return;

  const timer = setInterval(tick, intervalSec * 1000);
  const onWakeup = () => {
    logger.log('[watcher] Received instant wakeup signal — checking for dispatches now.');
    tick();
  };
  process.on('SIGUSR1', onWakeup);

  await new Promise((resolve) => {
    const shutdown = async () => {
      clearInterval(timer);
      process.off('SIGUSR1', onWakeup);
      logger.log('\n[watcher] Stopping…');
      if (runtime.inFlightPromises.size > 0) {
        logger.log(`[watcher] Waiting for ${runtime.inFlightPromises.size} active run(s) to finish…`);
        await Promise.allSettled(Array.from(runtime.inFlightPromises));
      }
      try {
        if (fs.existsSync(pidPath) && Number(fs.readFileSync(pidPath, 'utf8').trim()) === process.pid) {
          fs.unlinkSync(pidPath);
        }
      } catch {
        // Ignore cleanup errors
      }
      logger.log('[watcher] Stopped.');
      resolve();
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}

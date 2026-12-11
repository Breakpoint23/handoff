import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { TOOL_ROOT, expandHome } from './config.js';
import { slugify } from './markdown.js';
import { getGitStatus, syncWithRemote } from './git.js';

export function getDefaultWatcherStatePath() {
  return path.join(TOOL_ROOT, '.handoff-watcher-state.json');
}

export function getDefaultWatcherLogsDir() {
  return path.join(TOOL_ROOT, '.handoff-logs');
}

export function loadWatcherState(statePath = getDefaultWatcherStatePath()) {
  if (!fs.existsSync(statePath)) {
    return { processed: {}, itemChats: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return {
      processed: parsed && typeof parsed.processed === 'object' ? parsed.processed : {},
      itemChats: parsed && typeof parsed.itemChats === 'object' ? parsed.itemChats : {},
    };
  } catch {
    return { processed: {}, itemChats: {} };
  }
}

export function parseAgyJsonOutput(outputText) {
  const empty = {
    chatId: '',
    response: '',
    status: '',
    deniedActions: [],
    numTurns: 0,
  };
  if (!outputText) return empty;
  const trimmed = String(outputText).trim();
  const candidates = [trimmed];
  const lines = trimmed.split('\n').map((l) => l.trim()).filter(Boolean);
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
      if (chatId || response || deniedActions.length > 0 || obj.status) {
        return {
          chatId: typeof chatId === 'string' ? chatId.trim() : '',
          response: response.trim(),
          status: typeof obj.status === 'string' ? obj.status : '',
          deniedActions,
          numTurns: Number(obj.num_turns || 0),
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

export function saveWatcherState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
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

export function findPendingDispatches(items, watcherState) {
  const processed = (watcherState && watcherState.processed) || {};
  return items
    .filter((item) => item.dispatch_id && item.dispatch_action && !processed[item.dispatch_id])
    .sort((a, b) => {
      const ta = new Date(a.dispatch_requested_at || a.updated_at || 0).getTime();
      const tb = new Date(b.dispatch_requested_at || b.updated_at || 0).getTime();
      return ta - tb;
    });
}

export function buildDispatchPrompt({ item, project, cliPath }) {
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

export function spawnAgentRun({ command = 'agy', args, cwd, logFile }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const stream = fs.createWriteStream(logFile, { flags: 'a' });
    stream.write(`# Handoff Watcher Run\n# Time: ${new Date(startedAt).toISOString()}\n# CWD: ${cwd}\n# Command: ${command}\n\n`);

    const child = spawn(command, args, {
      cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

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
        logFile,
        durationMs: Date.now() - startedAt,
      });
    });

    child.on('close', (code) => {
      const durationMs = Date.now() - startedAt;
      const parsed = parseAgyJsonOutput(stdoutBuf);
      stream.write(
        `\n# Exit code: ${code} (${durationMs}ms)${parsed.chatId ? ` | chat_id: ${parsed.chatId}` : ''}\n`
      );
      stream.end();
      resolve({
        ok: code === 0,
        code: code ?? -1,
        chatId: parsed.chatId,
        response: parsed.response,
        deniedActions: parsed.deniedActions,
        logFile,
        durationMs,
      });
    });
  });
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
  agentCommand = 'agy',
  searchRoot = null,
  syncFn = syncWithRemote,
  spawnFn = spawnAgentRun,
  logger = console,
}) {
  if (!skipSync) {
    const gitStatus = await getGitStatus(config.dataDir);
    if (gitStatus.remoteUrl) {
      const syncRes = await syncFn(config.dataDir, config.defaultBranch || 'main');
      if (!syncRes.ok) {
        logger.error(`[watcher] Sync warning: ${syncRes.error}`);
      }
    }
  }

  const projects = store.getProjects();
  const projectMap = new Map(projects.map((p) => [p.slug, p]));
  const items = store.listItems();
  const watcherState = loadWatcherState(statePath);
  const pending = findPendingDispatches(items, watcherState);

  if (pending.length === 0) {
    return { checked: items.length, pending: 0, executed: [] };
  }

  const effectiveMode = mode || config.watcher?.mode || 'auto';
  const effectiveModel = model !== undefined ? model : config.watcher?.model || '';
  const effectiveTimeout =
    timeoutSeconds !== undefined ? timeoutSeconds : config.watcher?.timeoutSeconds || 0;

  const executed = [];
  for (const item of pending) {
    const projectMeta = projectMap.get(item.project) || { slug: item.project, name: item.project };
    const resolved = resolveProjectPath(item.project, projectMeta, config, searchRoot);

    if (!resolved) {
      logger.warn(
        `[watcher] Skipping ${item.id} (${item.dispatch_id}): no local directory mapped for project "${item.project}". Run: node bin/handoff.js map-project ${item.project} /path/to/repo`
      );
      executed.push({
        itemId: item.id,
        dispatchId: item.dispatch_id,
        status: 'unmapped',
      });
      continue;
    }

    const resumeChatId = item.chat_id || watcherState.itemChats?.[item.id] || '';
    const isPlan = item.dispatch_action === 'plan';
    // Use --mode auto --sandbox for plan runs so agy can run read-only shell inspection (ls/rg/git)
    // without hitting plan-mode's hard Bash denial, while staying isolated from network/external writes.
    const actionMode = effectiveMode;
    const useSandbox = isPlan;
    const prompt = buildDispatchPrompt({
      item,
      project: projectMeta,
      cliPath: path.join(TOOL_ROOT, 'bin/handoff.js'),
    });
    const args = buildAgyArgs({
      prompt,
      mode: actionMode,
      model: effectiveModel,
      timeoutSeconds: effectiveTimeout,
      addDir: isPlan ? '' : TOOL_ROOT,
      resumeChatId,
      sandbox: useSandbox,
    });
    const logFile = path.join(logsDir, `${item.dispatch_id}.log`);

    if (dryRun) {
      logger.log(
        `[watcher][dry-run] Would dispatch ${item.id} (${item.dispatch_action}, mode=${actionMode}${useSandbox ? ', sandbox' : ''}${resumeChatId ? `, resume=${resumeChatId}` : ''}) in ${resolved.path} [${resolved.source}]`
      );
      logger.log(`[watcher][dry-run] Command: ${agentCommand} -p <prompt:${prompt.length} chars> --mode ${actionMode}`);
      executed.push({
        itemId: item.id,
        dispatchId: item.dispatch_id,
        action: item.dispatch_action,
        mode: actionMode,
        sandbox: useSandbox,
        resumeChatId,
        cwd: resolved.path,
        status: 'dry_run',
        prompt,
      });
      continue;
    }

    const startedAt = new Date().toISOString();
    logger.log(
      `[watcher] Executing ${item.id} (${item.dispatch_action}, mode=${actionMode}${useSandbox ? ', sandbox' : ''}${resumeChatId ? `, resume=${resumeChatId}` : ''}) in ${resolved.path} -> log: ${logFile}`
    );

    // Snapshot existing proposals for this item before the run so we know if agy opened one itself
    const proposalsBefore = new Set(
      (await store.listProposals().catch(() => []))
        .filter((p) => p.source !== 'error')
        .map((p) => p.id)
    );

    const runRes = await spawnFn({
      command: agentCommand,
      args,
      cwd: resolved.path,
      logFile,
      item,
      prompt,
      resumeChatId,
    });

    const finalChatId = runRes.chatId || resumeChatId || '';
    if (finalChatId) {
      if (!watcherState.itemChats) watcherState.itemChats = {};
      watcherState.itemChats[item.id] = finalChatId;
    }

    // Automatically post the agent's plan/reply back to Handoff as a PR whenever:
    // - action is 'plan' (agy stays strictly read-only and never touches trackr-data), OR
    // - agy did not open a new proposal PR itself (e.g. answered a message, hit denied_actions, or errored).
    let autoProposal = null;
    try {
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
        if (runRes.response) {
          noteParts.push(runRes.response);
        } else if (!runRes.ok) {
          noteParts.push(`Agent exited with code ${runRes.code}${runRes.error ? `: ${runRes.error}` : ''}.`);
        } else {
          noteParts.push('(Agent completed with no text response — inspect local watcher log.)');
        }
        if (deniedList.length > 0) {
          const names = deniedList.map((d) => d.display_name || d.action || 'action').join(', ');
          noteParts.push(`> **NEEDS APPROVAL / Blocked Actions:** \`${names}\` was denied during headless execution.`);
        }

        const gitStatus = await getGitStatus(config.dataDir);
        const canPush = !skipSync && Boolean(gitStatus.remoteUrl);
        const canOpenPr = canPush && Boolean(config.githubRepo || gitStatus.githubRepoDetected) && Boolean(config.githubToken);

        autoProposal = await store.createProposal({
          mode: 'update',
          itemId: item.id,
          chatId: finalChatId || undefined,
          clearDispatch: true,
          appendNote: noteParts.join('\n\n'),
          author: 'agent:agy',
          push: canPush,
          openPr: canOpenPr,
        });
        logger.log(
          `[watcher] Submitted Handoff proposal for ${item.id}: ${autoProposal.prUrl || autoProposal.branchName}`
        );
      }
    } catch (propErr) {
      logger.error(`[watcher] Could not auto-submit proposal for ${item.id}: ${propErr.message}`);
    }

    const record = {
      itemId: item.id,
      project: item.project,
      action: item.dispatch_action,
      mode: actionMode,
      sandbox: useSandbox,
      chatId: finalChatId,
      prUrl: autoProposal?.prUrl || null,
      branchName: autoProposal?.branchName || null,
      cwd: resolved.path,
      status: runRes.ok ? 'completed' : 'failed',
      exitCode: runRes.code,
      deniedActions: runRes.deniedActions || [],
      logFile: runRes.logFile || logFile,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: runRes.durationMs || 0,
    };

    watcherState.processed[item.dispatch_id] = record;
    saveWatcherState(statePath, watcherState);

    logger.log(
      `[watcher] Finished ${item.id} (${item.dispatch_id}): ${record.status} (exit ${record.exitCode}, ${record.durationMs}ms${finalChatId ? `, chat_id=${finalChatId}` : ''})`
    );
    executed.push({ ...record, dispatchId: item.dispatch_id });
  }

  return {
    checked: items.length,
    pending: pending.length,
    executed,
  };
}

export async function startWatcherLoop(options) {
  const intervalSec = Math.max(5, Number(options.intervalSeconds || options.config?.watcher?.intervalSeconds || 30));
  const logger = options.logger || console;

  logger.log(
    `[watcher] Starting Handoff watcher (interval: ${intervalSec}s, mode: ${options.mode || options.config?.watcher?.mode || 'auto'}${options.dryRun ? ', DRY-RUN' : ''})`
  );
  logger.log(`[watcher] Data repo: ${options.config.dataDir}`);

  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      await runWatchCycle(options);
    } catch (err) {
      logger.error(`[watcher] Cycle error: ${err.message}`);
    } finally {
      busy = false;
    }
  };

  await tick();
  if (options.once) return;

  const timer = setInterval(tick, intervalSec * 1000);
  await new Promise((resolve) => {
    const shutdown = () => {
      clearInterval(timer);
      logger.log('\n[watcher] Stopped.');
      resolve();
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}

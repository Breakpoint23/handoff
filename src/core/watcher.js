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
    return { processed: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return {
      processed: parsed && typeof parsed.processed === 'object' ? parsed.processed : {},
    };
  } catch {
    return { processed: {} };
  }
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
  const repoInfo = project?.repo ? `\n- Project repo: ${project.repo}` : '';
  const userMsg = item.dispatch_message
    ? item.dispatch_message
    : item.dispatch_action === 'merge'
      ? 'Approved by user in Handoff — please verify and merge this branch.'
      : 'Start working on this item.';

  let actionInstructions = '';
  if (item.dispatch_action === 'merge') {
    actionInstructions = `Action requested: APPROVE & MERGE CODE
The user approved this work from Handoff and wants you to finalize/merge it in this local repository:
1. Inspect git status, current branch, and the target branch (${item.code_branch || 'check git branch / item notes'}).
2. Verify tests pass and there are no unintended uncommitted changes.
3. Merge the approved branch into the repository's main/default branch (fast-forward or clean merge commit, never force-push main) and push to origin using local git/SSH.
4. Report completion back to Handoff by running:
   node "${resolvedCli}" propose-update ${item.id} --status done --clear-dispatch --append-note "Merged ${item.code_branch || 'branch'} into main (commit <sha>) and pushed. Verified with <tests>." --author "agent:agy" --push --pr`;
  } else if (item.dispatch_action === 'message') {
    actionInstructions = `Action requested: USER MESSAGE / FOLLOW-UP INSTRUCTION
Carry out the user's instruction below in this repository, run relevant verification/tests, and report back to Handoff by running:
   node "${resolvedCli}" propose-update ${item.id} --clear-dispatch${item.code_branch ? ` --branch "${item.code_branch}"` : ''} --append-note "<summary of what you did and test results>" --author "agent:agy" --push --pr`;
  } else {
    actionInstructions = `Action requested: START WORK
Implement the bug fix or feature described in this Handoff item:
1. Investigate the codebase and implement a clean solution on an appropriate branch.
2. Run relevant tests/checks to verify your changes.
3. Commit your work (and push the feature/fix branch if appropriate — do NOT force-push main).
4. Report your progress/completion back to Handoff by running:
   node "${resolvedCli}" propose-update ${item.id} --status done --branch "<your-branch>" --clear-dispatch --append-note "Fixed/implemented in commit <sha> on branch <branch>. Verified with <tests>." --author "agent:agy" --push --pr`;
  }

  return `You were dispatched by Handoff (dispatch_id: ${item.dispatch_id}) for item ${item.id}.

Item Summary:
- ID: ${item.id}
- Project: ${project?.name || item.project} (${item.project})${repoInfo}
- Type: ${item.type} | Status: ${item.status} | Priority: ${item.priority}
- Title: ${item.title}${branchInfo}${prInfo}

User Instruction:
${userMsg}

Full Item Description & History:
${item.body || '(no description)'}

${actionInstructions}

Rules:
- Never write directly to main in the Handoff data repo; always use \`propose-update ... --push --pr\`.
- Always include \`--clear-dispatch\` in your Handoff \`propose-update\` so approving your PR clears the dispatch badge.`;
}

export function buildAgyArgs({ prompt, mode = 'auto', model = '', timeoutSeconds = 0, addDir = TOOL_ROOT }) {
  const args = ['-p', prompt];
  if (mode) args.push('--mode', mode);
  if (model) args.push('--model', model);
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

    child.stdout.on('data', (chunk) => stream.write(chunk));
    child.stderr.on('data', (chunk) => stream.write(chunk));

    child.on('error', (err) => {
      stream.write(`\n[watcher error] ${err.message}\n`);
      stream.end();
      resolve({
        ok: false,
        code: -1,
        error: err.message,
        logFile,
        durationMs: Date.now() - startedAt,
      });
    });

    child.on('close', (code) => {
      const durationMs = Date.now() - startedAt;
      stream.write(`\n# Exit code: ${code} (${durationMs}ms)\n`);
      stream.end();
      resolve({
        ok: code === 0,
        code: code ?? -1,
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

    const prompt = buildDispatchPrompt({
      item,
      project: projectMeta,
      cliPath: path.join(TOOL_ROOT, 'bin/handoff.js'),
    });
    const args = buildAgyArgs({
      prompt,
      mode: effectiveMode,
      model: effectiveModel,
      timeoutSeconds: effectiveTimeout,
      addDir: TOOL_ROOT,
    });
    const logFile = path.join(logsDir, `${item.dispatch_id}.log`);

    if (dryRun) {
      logger.log(`[watcher][dry-run] Would dispatch ${item.id} (${item.dispatch_action}) in ${resolved.path} [${resolved.source}]`);
      logger.log(`[watcher][dry-run] Command: ${agentCommand} -p <prompt:${prompt.length} chars> --mode ${effectiveMode}`);
      executed.push({
        itemId: item.id,
        dispatchId: item.dispatch_id,
        action: item.dispatch_action,
        cwd: resolved.path,
        status: 'dry_run',
        prompt,
      });
      continue;
    }

    const startedAt = new Date().toISOString();
    logger.log(
      `[watcher] Executing ${item.id} (${item.dispatch_action}) in ${resolved.path} -> log: ${logFile}`
    );

    const runRes = await spawnFn({
      command: agentCommand,
      args,
      cwd: resolved.path,
      logFile,
      item,
      prompt,
    });

    const record = {
      itemId: item.id,
      project: item.project,
      action: item.dispatch_action,
      cwd: resolved.path,
      status: runRes.ok ? 'completed' : 'failed',
      exitCode: runRes.code,
      logFile: runRes.logFile || logFile,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: runRes.durationMs || 0,
    };

    watcherState.processed[item.dispatch_id] = record;
    saveWatcherState(statePath, watcherState);

    logger.log(
      `[watcher] Finished ${item.id} (${item.dispatch_id}): ${record.status} (exit ${record.exitCode}, ${record.durationMs}ms)`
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

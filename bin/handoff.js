#!/usr/bin/env node
import path from 'node:path';
import readline from 'node:readline';
import { loadConfig, saveConfig, expandHome } from '../src/core/config.js';
import { hashPassword, generateSessionSecret } from '../src/core/auth.js';
import { TrackerStore, slugify } from '../src/core/store.js';
import { syncWithRemote } from '../src/core/git.js';
import {
  startWatcherLoop,
  resolveProjectPath,
  getWatcherStatus,
  formatCompactNumber,
  formatDuration,
} from '../src/core/watcher.js';

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { command: positionals[0] || 'help', args: positionals.slice(1), flags };
}

function printHelp() {
  console.log(`Handoff — CLI for humans & AI agents

Usage:
  handoff list [--project <slug>] [--type bug|feature] [--status <status>] [--priority <p>] [--q <search>] [--json]
  handoff show <ID> [--json]
  handoff projects [--json]
  handoff proposals [--json]
  handoff sync
  handoff dispatch <ID> [--action plan|work|orchestrate|merge|message] [--message "<msg>"] [--branch "<branch>"] [--code-pr "<url>"] [--chat-id "<id>"] [--clear]
  handoff map-project [<slug> <local-path>]
  handoff status [--json]
  handoff set-password [--user admin] [--password "<pw>"] [--disable]
  handoff watch [--once] [--dry-run] [--interval 30] [--concurrency 2] [--mode auto] [--model <m>] [--timeout 0]

Propose changes for user approval (creates a proposal/* branch and optionally pushes + opens a GitHub PR):
  handoff propose-create --project <slug> --type <bug|feature> --title "<title>" [--priority medium] [--status todo] [--labels a,b] [--branch "<branch>"] [--code-pr "<url>"] [--chat-id "<id>"] [--body "<md>"] [--author agent] [--push] [--pr]
  handoff propose-update <ID> [--status <status>] [--priority <p>] [--title "<title>"] [--labels a,b] [--branch "<branch>"] [--code-pr "<url>"] [--chat-id "<id>"] [--clear-dispatch] [--body "<md>"] [--append-note "<note>"] [--author agent] [--push] [--pr]

Environment overrides:
  HANDOFF_DATA_DIR      Path to private tracker git repo
  HANDOFF_GITHUB_REPO   owner/repo for GitHub PR creation
  HANDOFF_GITHUB_TOKEN  Fine-grained PAT for opening PRs`);
}

async function main() {
  const { command, args, flags } = parseArgs(process.argv.slice(2));
  if (command === 'help' || flags.help) {
    printHelp();
    return;
  }

  const cfg = loadConfig();
  const store = new TrackerStore(cfg);
  await store.ensureInitialized();

  switch (command) {
    case 'projects': {
      const projects = store.getProjects();
      if (flags.json) {
        console.log(JSON.stringify(projects, null, 2));
      } else {
        for (const p of projects) {
          console.log(`${p.slug.padEnd(18)} ${p.name}${p.repo ? `  (${p.repo})` : ''}`);
        }
      }
      return;
    }

    case 'list': {
      const items = store.listItems({
        project: flags.project,
        type: flags.type,
        status: flags.status,
        priority: flags.priority,
        q: flags.q,
      });
      if (flags.json) {
        console.log(JSON.stringify(items, null, 2));
      } else if (items.length === 0) {
        console.log('No matching items found.');
      } else {
        for (const item of items) {
          console.log(
            `${item.id.padEnd(10)} [${item.type.padEnd(7)}] [${item.status.padEnd(11)}] [${item.priority.padEnd(8)}] (${item.project}) ${item.title}`
          );
        }
      }
      return;
    }

    case 'show': {
      const id = args[0];
      if (!id) throw new Error('Usage: handoff show <ID>');
      const item = store.getItem(id);
      if (!item) throw new Error(`Item "${id}" not found.`);
      if (flags.json) {
        console.log(JSON.stringify(item, null, 2));
      } else {
        console.log(`${item.id} — ${item.title}`);
        console.log(`Project: ${item.project} | Type: ${item.type} | Status: ${item.status} | Priority: ${item.priority}`);
        if (item.labels.length) console.log(`Labels: ${item.labels.join(', ')}`);
        if (item.code_branch || item.code_pr) {
          console.log(`Code: ${[item.code_branch && `branch=${item.code_branch}`, item.code_pr && `pr=${item.code_pr}`].filter(Boolean).join(' | ')}`);
        }
        if (item.chat_id) {
          console.log(`Chat ID: ${item.chat_id}  (agy --resume ${item.chat_id})`);
        }
        if (item.dispatch_id) {
          console.log(`Dispatch: ${item.dispatch_action} (${item.dispatch_id}) — ${item.dispatch_message || '(no message)'}`);
        }
        console.log(`Author: ${item.author} | Updated: ${item.updated_at}`);
        console.log('---');
        console.log(item.body || '(no description)');
      }
      return;
    }

    case 'proposals': {
      const proposals = await store.listProposals();
      if (flags.json) {
        console.log(JSON.stringify(proposals, null, 2));
      } else if (proposals.length === 0) {
        console.log('No pending proposals.');
      } else {
        for (const p of proposals) {
          const tag =
            p.source === 'github_pr'
              ? `PR #${p.prNumber}`
              : p.source === 'error'
                ? 'error'
                : p.branchName;
          console.log(`[${tag}] ${p.title} (${p.itemDiffs.length} item change(s))`);
        }
      }
      return;
    }

    case 'sync': {
      const res = await syncWithRemote(cfg.dataDir, cfg.defaultBranch || 'main');
      if (!res.ok) throw new Error(res.error);
      console.log('Synced tracker data repo with origin.');
      return;
    }

    case 'dispatch': {
      const id = args[0];
      if (!id) throw new Error('Usage: handoff dispatch <ID> [--action plan|work|orchestrate|merge|message] [--message "..."] [--clear]');
      const updated = await store.dispatchItem(id, {
        action: flags.action || 'plan',
        message: flags.message || '',
        codeBranch: flags.branch,
        codePr: flags['code-pr'],
        chatId: flags['chat-id'],
        clear: Boolean(flags.clear),
      });
      if (flags.json) {
        console.log(JSON.stringify(updated, null, 2));
      } else if (flags.clear) {
        console.log(`Cleared dispatch on ${updated.id}.`);
      } else {
        console.log(`Dispatched ${updated.id} (${updated.dispatch_action}, id=${updated.dispatch_id}).`);
      }
      return;
    }

    case 'map-project': {
      const slugArg = args[0];
      const pathArg = args[1];
      if (!slugArg) {
        const projects = store.getProjects();
        for (const p of projects) {
          const resolved = resolveProjectPath(p.slug, p, cfg);
          const display = resolved ? `${resolved.path} (${resolved.source})` : '(unmapped)';
          console.log(`${p.slug.padEnd(18)} ${display}`);
        }
        return;
      }
      if (!pathArg) throw new Error('Usage: handoff map-project <slug> <local-path>');
      const slug = slugify(slugArg);
      const resolvedPath = path.resolve(expandHome(pathArg));
      const nextPaths = { ...(cfg.projectPaths || {}), [slug]: resolvedPath };
      saveConfig({ projectPaths: nextPaths });
      console.log(`Mapped project "${slug}" -> ${resolvedPath}`);
      return;
    }

    case 'set-password': {
      if (flags.disable) {
        saveConfig({ auth: { passwordHash: '' } });
        console.log('Disabled server login authentication.');
        return;
      }
      const username = String(flags.user || cfg.auth?.username || 'admin').trim() || 'admin';
      let password = typeof flags.password === 'string' ? flags.password : '';
      if (!password) {
        password = await new Promise((resolve) => {
          const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
          });
          rl.question(`Enter password for Handoff server user "${username}" (min 8 chars): `, (ans) => {
            rl.close();
            resolve(ans.trim());
          });
        });
      }
      const passwordHash = hashPassword(password);
      const sessionSecret = cfg.auth?.sessionSecret || generateSessionSecret();
      saveConfig({
        auth: {
          username,
          passwordHash,
          sessionSecret,
        },
      });
      console.log(`Enabled Handoff server login auth for user "${username}".`);
      return;
    }

    case 'status': {
      const st = getWatcherStatus({ config: cfg, store });
      if (flags.json) {
        console.log(JSON.stringify(st, null, 2));
        return;
      }
      const daemonStr = st.daemon.running
        ? `RUNNING (PID ${st.daemon.pid})`
        : st.daemon.pid
          ? `STOPPED (stale PID ${st.daemon.pid})`
          : 'STOPPED';
      console.log(`Watcher Daemon: ${daemonStr} | Max Concurrency: ${st.maxConcurrency}`);
      console.log(
        `Token Usage:    Today ${formatCompactNumber(st.totals.todayTokens)} (${st.totals.todayRuns} runs) | All-time ${formatCompactNumber(st.totals.totalTokens)} (${st.totals.runs} runs, ${formatCompactNumber(st.totals.cacheReadTokens)} cached)`
      );
      if (st.active.length > 0) {
        console.log(`\nActive Runs (${st.active.length}):`);
        for (const a of st.active) {
          console.log(
            `  • ${a.itemId} (${a.project}) [${a.action}] elapsed ${formatDuration(a.elapsedMs)}${a.agentPid ? ` (PID ${a.agentPid})` : ''} -> ${a.logFile}`
          );
        }
      } else {
        console.log('\nActive Runs: none');
      }
      if (st.pending.length > 0) {
        console.log(`\nPending Dispatches (${st.pending.length}):`);
        for (const p of st.pending) {
          console.log(`  • ${p.itemId} (${p.project}) [${p.action}] ${p.message || ''}`);
        }
      }
      if (st.recent.length > 0) {
        console.log(`\nRecent Runs (last ${Math.min(5, st.recent.length)}):`);
        for (const r of st.recent.slice(0, 5)) {
          const tok = r.usage?.total_tokens ? `${formatCompactNumber(r.usage.total_tokens)} tok` : 'n/a';
          console.log(
            `  • ${r.itemId} (${r.project}) [${r.action}] ${r.status} · ${formatDuration(r.durationMs)} · ${tok}${r.chatId ? ` · chat=${r.chatId.slice(0, 8)}` : ''}`
          );
        }
      }
      return;
    }

    case 'watch': {
      await startWatcherLoop({
        config: cfg,
        store,
        once: Boolean(flags.once),
        dryRun: Boolean(flags['dry-run']),
        skipSync: Boolean(flags['no-sync']),
        intervalSeconds: flags.interval ? Number(flags.interval) : cfg.watcher?.intervalSeconds || 30,
        maxConcurrency: flags.concurrency ? Number(flags.concurrency) : cfg.watcher?.maxConcurrency || 2,
        mode: flags.mode || cfg.watcher?.mode || 'auto',
        model: flags.model !== undefined ? String(flags.model) : cfg.watcher?.model || '',
        timeoutSeconds: flags.timeout !== undefined ? Number(flags.timeout) : cfg.watcher?.timeoutSeconds || 0,
      });
      return;
    }

    case 'propose-create': {
      if (!flags.title) throw new Error('--title is required for propose-create.');
      const result = await store.createProposal({
        mode: 'create',
        project: flags.project || 'general',
        type: flags.type || 'bug',
        title: flags.title,
        status: flags.status || 'todo',
        priority: flags.priority || 'medium',
        labels: flags.labels || '',
        codeBranch: flags.branch,
        codePr: flags['code-pr'],
        chatId: flags['chat-id'],
        body: flags.body || '',
        author: flags.author || 'agent',
        push: Boolean(flags.push || flags.pr),
        openPr: Boolean(flags.pr),
      });
      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(`Created proposal branch: ${result.branchName}`);
        console.log(`Proposed item: ${result.item.id} (${result.item.title})`);
        if (result.prUrl) console.log(`Opened GitHub PR: ${result.prUrl}`);
        else if (result.pushed) console.log('Pushed branch to origin.');
        else console.log('Ready for review in local Web UI -> Proposals tab.');
      }
      return;
    }

    case 'propose-update': {
      const id = args[0];
      if (!id) throw new Error('Usage: handoff propose-update <ID> [--status ...] [--append-note ...]');
      const result = await store.createProposal({
        mode: 'update',
        itemId: id,
        project: flags.project,
        type: flags.type,
        title: flags.title,
        status: flags.status,
        priority: flags.priority,
        labels: flags.labels,
        codeBranch: flags.branch,
        codePr: flags['code-pr'],
        chatId: flags['chat-id'],
        clearDispatch: Boolean(flags['clear-dispatch']),
        body: flags.body,
        appendNote: flags['append-note'],
        author: flags.author || 'agent',
        push: Boolean(flags.push || flags.pr),
        openPr: Boolean(flags.pr),
      });
      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(`Created proposal branch: ${result.branchName}`);
        console.log(`Updated item: ${result.item.id} (${result.item.status})`);
        if (result.prUrl) console.log(`Opened GitHub PR: ${result.prUrl}`);
        else if (result.pushed) console.log('Pushed branch to origin.');
        else console.log('Ready for review in local Web UI -> Proposals tab.');
      }
      return;
    }

    default:
      throw new Error(`Unknown command "${command}". Run "handoff help" for usage.`);
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});

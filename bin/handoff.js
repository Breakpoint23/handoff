#!/usr/bin/env node
import { loadConfig } from '../src/core/config.js';
import { TrackerStore } from '../src/core/store.js';
import { syncWithRemote } from '../src/core/git.js';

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

Propose changes for user approval (creates a proposal/* branch and optionally pushes + opens a GitHub PR):
  handoff propose-create --project <slug> --type <bug|feature> --title "<title>" [--priority medium] [--status todo] [--labels a,b] [--body "<md>"] [--author agent] [--push] [--pr]
  handoff propose-update <ID> [--status <status>] [--priority <p>] [--title "<title>"] [--labels a,b] [--body "<md>"] [--append-note "<note>"] [--author agent] [--push] [--pr]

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
          const tag = p.source === 'github_pr' ? `PR #${p.prNumber}` : p.branchName;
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

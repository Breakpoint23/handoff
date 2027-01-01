#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import {
  loadConfig,
  saveConfig,
  expandHome,
  getDefaultProjectsDir,
  getWorkspaceRoots,
  parseWorkspaceRootsInput,
} from '../src/core/config.js';
import { HandoffApiClient } from '../src/core/api-client.js';
import {
  listProjects,
  listItems,
  getItemChat,
  getStatus,
  listProposals,
  proposeCreate,
  proposeUpdate,
  proposeDispatch,
  proposeMerge,
  dispatchItem,
  dispatchBugHunt,
} from '../src/core/handoff-ops.js';
import {
  runBusNotifyCli,
  runBusAskCli,
  runBusDelegateCli,
  DEFAULT_ASK_TIMEOUT_SECONDS,
} from '../src/core/agent-bus.js';

const MULTI_VALUE_FLAGS = new Set(['module', 'node', 'lens']);

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  const setFlag = (key, val) => {
    if (MULTI_VALUE_FLAGS.has(key)) {
      if (!Array.isArray(flags[key])) flags[key] = [];
      if (typeof val === 'string' && val.trim()) flags[key].push(val);
    } else {
      flags[key] = val;
    }
  };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq !== -1) {
        setFlag(token.slice(2, eq), token.slice(eq + 1));
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('--')) {
          setFlag(key, next);
          i++;
        } else {
          setFlag(key, true);
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { command: positionals[0] || 'help', args: positionals.slice(1), flags };
}

function parseListFlagValues(raw) {
  const items = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const out = [];
  const seen = new Set();
  for (const entry of items) {
    for (const part of String(entry || '').split(',')) {
      const clean = part.trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        out.push(clean);
      }
    }
  }
  return out;
}

function printHelp() {
  console.log(`Handoff v2 — CLI for humans, AI agents, and host runners

Usage:
  handoff projects [--json]
  handoff list [--project <slug>] [--type bug|feature] [--status <status>] [--priority <p>] [--q <search>] [--json]
  handoff show <ID> [--json]
  handoff proposals [--status pending|all] [--json]
  handoff message <ID> "<text>" [--action message|plan|work|orchestrate|merge] [--delivery-policy pr_approval|branch_only] [--profile fast|standard|thorough] [--harness agy|opencode|gemini|claude|codex|<custom>] [--model <m>] [--runner <runner-id>]
  handoff dispatch <ID> [--action plan|work|orchestrate|merge|message] [--delivery-policy pr_approval|branch_only] [--profile fast|standard|thorough] [--message "<msg>"] [--harness agy|opencode|gemini|claude|codex|<custom>] [--model <m>] [--runner <runner-id>] [--branch "<branch>"] [--code-pr "<url>"]
  handoff bug-hunt <project-slug> [--module <id>...] [--node <moduleId/featureId>...] [--lens <id>...] [--propose] [--message "<msg>"] [--harness agy|opencode|gemini|<custom>] [--model <m>] [--effort <e>] [--runner <runner-id>] [--json]
  handoff status [--json]

Propose changes for user review (saved in PostgreSQL & posted inline in chat):
  handoff propose-create --project <slug> --type <bug|feature> --title "<title>" [--priority medium] [--status todo] [--labels a,b] [--body "<md>"] [--from-item <ID>] [--author agent]
  handoff propose-update <ID> [--mode update|plan|approval|merge] [--status <status>] [--priority <p>] [--title "<title>"] [--labels a,b] [--branch "<branch>"] [--code-pr "<url>"] [--chat-id "<id>"] [--append-note "<note>"] [--author agent]
  handoff propose-merge <ITEM-ID> --branch <branch> --target <target> [--pr <url>] [--batch-items <ID1,ID2>] [--verification "<verdict>"] --summary "<text>" [--author agent]
  handoff propose-dispatch <TARGET-ID> [--action plan|work|orchestrate|merge|message] [--delivery-policy pr_approval|branch_only] [--profile fast|standard|thorough] [--message "<msg>"] [--harness agy|opencode|gemini|claude|codex|<custom>] [--model "<m>"] [--runner <runner-id>] [--from-item <AGENT-ID>] [--author agent:project]

Inter-Agent Bus (requires active agent session via HANDOFF_SESSION_ID):
  handoff notify <TARGET-ID> "<note>" [--json]
  handoff ask <AGENT-ID> "<question>" [--timeout 90] [--json]
  handoff delegate <AGENT-ID> "<goal>" [--json]

Host Runner & Setup:
  handoff setup [--mode all-in-one|connect-runner] [--tls caddy|tailscale|local] [--domain <host>] [--url <url>] [--pair <token>] [--name <runner-name>] [--install-service] [--start] [--non-interactive] [--json]
  handoff pair <pairing-token> --url <server-url> [--name <runner-name>] [--projects-dir <dir>] [--install-service] [--no-sync-skills] [--json]
  handoff doctor [--security|--qa [--path <dir>]] [--skip-ssh] [--json]
  handoff qa-seed [--path <dir>] [--json]
  handoff init-qa [--path <dir>] [--adapter node-http|python-uvicorn|python-module|mcp-stdio|static-dir] [--entry <path|module>] [--module <mod>] [--dir <dir>] [--factory] [--force] [--json]
  handoff setup-qa-browser [--with-deps] [--dir <path>] [--json]
  handoff prune-branches [--path <dir>|--project <slug>] [--target <branch>] [--apply] [--remote] [--include-squashed] [--json]
  handoff configure [--url https://handoff.example.com] [--token <runner-token>] [--name <runner-name>] [--projects-dir <dir>] [--workspace-roots <dir1,dir2>]
  handoff discover [--roots <dir1,dir2>] [--json]
  handoff sync-skills [--all] [--home <dir>] [--agents-md <path1,path2>] [--no-agents-md] [--json]
  handoff init-project [<name>] [--name "<Name>"] [--slug <slug>] [--repo <owner/repo|url>] [--private|--public|--local-only] [--owner <org>] [--path <dir>] [--branch main] [--description "<desc>"] [--color "#6366f1"] [--no-qa] [--remote] [--runner <id>] [--existing] [--json]
  handoff provision-project <slug> [--repo <owner/repo|url>] [--private|--public|--local-only] [--path <dir>] [--branch main] [--runner <id>] [--json]
  handoff map-project [<slug> <local-path> [--create] | --unmap <slug>]
  handoff runner [--once] [--dry-run] [--harness agy|opencode|gemini] [--transport acp|stream-json] [--concurrency 2] [--poll-ms 2500] [--mode auto] [--model <m>] [--timeout 0]
  handoff migrate                           Run PostgreSQL schema migrations (uses DATABASE_URL)
  handoff import-markdown [./data]          Import legacy Markdown tracker repo into PostgreSQL
  handoff set-password [--user admin] [--password "<pw>"]

Environment variables:
  HANDOFF_SERVER_URL    Coolify / local Handoff URL (default: http://127.0.0.1:3456)
  HANDOFF_RUNNER_TOKEN  Shared Bearer token authenticating CLI & host runner
  HANDOFF_PROJECTS_DIR     Default parent directory for new projects (default: sibling to handoff)
  HANDOFF_WORKSPACE_ROOTS  Comma-separated workspace roots to scan for local .git repos (e.g. ~/github,~/code)
  HANDOFF_LOG_RETENTION_DAYS  Max age in days for per-session runner logs (default: 14, 0 disables)
  HANDOFF_LOG_MAX_FILES       Max number of per-session runner log files to keep (default: 200, 0 disables)
  DATABASE_URL          PostgreSQL connection string (for migrate / import-markdown)`);
}

async function main() {
  const { command, args, flags } = parseArgs(process.argv.slice(2));
  if (command === 'help' || flags.help) {
    printHelp();
    return;
  }

  const cfg = loadConfig();
  const api = new HandoffApiClient({
    serverUrl: cfg.serverUrl,
    runnerToken: cfg.runnerToken,
  });

  switch (command) {
    case 'setup': {
      const { runSetupWizard } = await import('../src/core/setup-wizard.js');
      const result = await runSetupWizard({ flags });
      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      if (result.mode === 'all-in-one') {
        console.log(`\nHandoff v2 All-in-One Setup Complete (${result.tlsMode} mode)`);
        console.log(`  Server URL:       ${result.serverUrl}`);
        console.log(`  Admin Username:   ${result.authUser}${result.authEnabled ? '' : ' (auth disabled)'}`);
        if (result.generatedAdminPassword) {
          console.log(`  Admin Password:   ${result.generatedAdminPassword}  (save this — shown once!)`);
        }
        console.log(`  Generated Files:  ${result.generatedFiles.join(', ')}`);
        console.log(`  Detected Harness: ${result.detectedHarnesses.join(', ') || 'none'} (default=${result.defaultHarness})`);
        if (result.localRunnerConfigured) {
          console.log(`  Local Runner:     configured (${result.skillsSynced} harness skill(s) synced)`);
        }
        if (result.service) {
          console.log(
            `  Systemd Service:  ${result.service.unitPath} (${result.service.started ? 'active' : 'written'})`
          );
          for (const w of result.service.warnings || []) console.warn(`  Warning: ${w}`);
        }
        if (result.dockerWarning) {
          console.warn(`  Docker Warning:   ${result.dockerWarning}`);
        }
        console.log('\nNext steps:');
        for (const step of result.nextSteps || []) {
          console.log(`  • ${step}`);
        }
      } else {
        console.log(`\nHandoff v2 Host Runner Connected${result.pairedViaToken ? ' (via one-time pairing token)' : ''}`);
        console.log(`  Server URL:       ${result.serverUrl}`);
        console.log(`  Runner Name:      ${result.runnerName}`);
        console.log(`  Projects Dir:     ${result.projectsDir}`);
        console.log(`  Detected Harness: ${result.detectedHarnesses.join(', ') || 'none'} (default=${result.defaultHarness})`);
        console.log(`  Skills Synced:    ${result.skillsSynced}`);
        if (result.service) {
          console.log(
            `  Systemd Service:  ${result.service.unitPath} (${result.service.started ? 'active' : 'written'})`
          );
          for (const w of result.service.warnings || []) console.warn(`  Warning: ${w}`);
        }
        console.log('\nNext steps:');
        for (const step of result.nextSteps || []) {
          console.log(`  • ${step}`);
        }
      }
      return;
    }

    case 'pair': {
      const { runPairCommand } = await import('../src/core/setup-wizard.js');
      const tokenArg = args[0] || (typeof flags.token === 'string' ? flags.token : '');
      const serverUrlArg =
        typeof flags.url === 'string' && flags.url.trim() ? flags.url.trim() : args[1] || '';
      const result = await runPairCommand({
        token: tokenArg,
        serverUrl: serverUrlArg,
        runnerName: typeof flags.name === 'string' ? flags.name : '',
        runnerId: typeof flags.id === 'string' ? flags.id : '',
        projectsDir: typeof flags['projects-dir'] === 'string' ? flags['projects-dir'] : '',
        concurrency: flags.concurrency ? Number(flags.concurrency) : undefined,
        pollMs: flags['poll-ms'] ? Number(flags['poll-ms']) : undefined,
        installService: Boolean(flags['install-service']),
        syncSkills: !flags['no-sync-skills'],
      });
      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      console.log(`Paired host runner "${result.runnerName}" with ${result.serverUrl}`);
      console.log(`  Projects Dir:     ${result.projectsDir}`);
      console.log(`  Detected Harness: ${result.detectedHarnesses.join(', ') || 'none'} (default=${result.defaultHarness})`);
      console.log(`  Skills Synced:    ${result.skillsSynced}`);
      if (result.service) {
        console.log(
          `  Systemd Service:  ${result.service.unitPath} (${result.service.started ? 'active' : 'written'})`
        );
        for (const w of result.service.warnings || []) console.warn(`  Warning: ${w}`);
      }
      return;
    }

    case 'doctor': {
      const {
        runDoctor,
        formatDoctorReport,
        runSecurityDoctor,
        formatSecurityDoctorReport,
        runQaDoctor,
        formatQaDoctorReport,
      } = await import('../src/core/doctor.js');
      if (flags.qa) {
        const targetCwd =
          typeof flags.path === 'string' && flags.path.trim()
            ? path.resolve(expandHome(flags.path.trim()))
            : process.cwd();
        const report = await runQaDoctor({
          cwd: targetCwd,
          env: process.env,
        });
        if (flags.json) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(formatQaDoctorReport(report));
        }
        if (!report.ok) {
          process.exitCode = 1;
        }
        return;
      }
      if (flags.security) {
        const report = runSecurityDoctor({
          config: cfg,
          env: process.env,
        });
        if (flags.json) {
          console.log(JSON.stringify(report, null, 2));
        } else {
          console.log(formatSecurityDoctorReport(report));
        }
        if (!report.ok) {
          process.exitCode = 1;
        }
        return;
      }
      const report = await runDoctor({
        config: cfg,
        skipSsh: Boolean(flags['skip-ssh']),
      });
      if (flags.json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatDoctorReport(report));
      }
      if (!report.ok) {
        process.exitCode = 1;
      }
      return;
    }

    case 'qa-seed': {
      const { discoverRepoFunctionalitySeed } = await import('../src/core/qa/tree-discovery.js');
      const targetCwd =
        typeof flags.path === 'string' && flags.path.trim()
          ? path.resolve(expandHome(flags.path.trim()))
          : process.cwd();
      const seed = discoverRepoFunctionalitySeed(targetCwd);
      if (flags.json) {
        console.log(JSON.stringify(seed, null, 2));
        return;
      }
      console.log(`Handoff v2 QA Seed Discovery (${seed.repoRoot})`);
      console.log(`  Adapter:           ${seed.stack.adapter}`);
      console.log(`  Languages:         ${seed.stack.languages.join(', ') || '(none)'}`);
      console.log(`  Frameworks:        ${seed.stack.frameworks.join(', ') || '(none)'}`);
      console.log(`  HTTP Routes:       ${seed.httpRoutes.length} across ${seed.routeFiles.length} file(s)`);
      console.log(`  OpenAPI Specs:     ${seed.openApiSpecs.join(', ') || '(none)'}`);
      console.log(`  UI Views:          ${seed.uiViews.length}`);
      console.log(`  CLI Binaries:      ${seed.cliBinaries.map((b) => b.file).join(', ') || '(none)'}`);
      console.log(`  MCP Entries:       ${seed.mcpEntries.map((m) => m.file).join(', ') || '(none)'}`);
      console.log(`  Test Suites:       ${seed.testSuites.length}`);
      console.log(
        `  Existing qa.json:  ${
          seed.existingQaManifest.exists
            ? seed.existingQaManifest.valid
              ? `valid (schema v${seed.existingQaManifest.schemaVersion}, adapter=${seed.existingQaManifest.adapter})`
              : `invalid (${seed.existingQaManifest.errors.join('; ')})`
            : 'none'
        }`
      );
      if (seed.suggestedModules.length > 0) {
        console.log(`  Suggested Modules (${seed.suggestedModules.length}):`);
        for (const mod of seed.suggestedModules) {
          console.log(
            `    • ${mod.id} (${mod.name}) — paths=[${mod.codePaths.join(', ')}] routes=[${mod.routes.join(', ')}]`
          );
        }
      }
      return;
    }

    case 'init-qa': {
      const { scaffoldQaManifest } = await import('../src/core/qa/manifest.js');
      const targetCwd =
        typeof flags.path === 'string' && flags.path.trim()
          ? path.resolve(expandHome(flags.path.trim()))
          : process.cwd();
      const result = scaffoldQaManifest(targetCwd, {
        adapter: typeof flags.adapter === 'string' ? flags.adapter.trim() : '',
        entry: typeof flags.entry === 'string' ? flags.entry.trim() : '',
        dir: typeof flags.dir === 'string' ? flags.dir.trim() : '',
        module: typeof flags.module === 'string' ? flags.module.trim() : '',
        factory: Boolean(flags.factory),
        force: Boolean(flags.force),
      });
      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      if (result.created) {
        console.log(
          `${result.overwritten ? 'Overwrote' : 'Created'} ${result.path} (adapter=${result.manifest.runtime.adapter}).`
        );
      } else {
        console.log(
          `Skipped ${result.path} (already exists). Pass --force to overwrite.`
        );
      }
      return;
    }

    case 'setup-qa-browser': {
      const { setupQaBrowser } = await import('../src/core/qa/browser-setup.js');
      const result = await setupQaBrowser({
        dir: typeof flags.dir === 'string' ? flags.dir.trim() : '',
        withDeps: Boolean(flags['with-deps']),
      });
      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
        return;
      }
      console.log(`Host QA browser runtime installed in ${result.dir}`);
      console.log(`  Browsers Path: ${result.browsersPath}`);
      console.log(`  System Deps:   ${result.withDeps ? 'installed (--with-deps)' : 'skipped'}`);
      return;
    }

    case 'prune-branches': {
      const { pruneMergedBranches } = await import('../src/core/git-hygiene.js');
      const projectSlug =
        typeof flags.project === 'string' && flags.project.trim() ? flags.project.trim() : '';
      let targetCwd =
        typeof flags.path === 'string' && flags.path.trim()
          ? path.resolve(expandHome(flags.path.trim()))
          : '';
      let targetBranch =
        typeof flags.target === 'string' && flags.target.trim() ? flags.target.trim() : '';

      if (!targetCwd && projectSlug) {
        const { resolveProjectPath } = await import('../src/core/repo-discovery.js');
        let projectObj = null;
        try {
          const { projects } = await listProjects(api);
          projectObj = (projects || []).find((p) => p.slug === projectSlug) || null;
        } catch {
          // Offline fallback to local config projectPaths
        }
        const resolved = resolveProjectPath(projectSlug, projectObj, cfg);
        if (!resolved?.path) {
          throw new Error(
            `Project "${projectSlug}" is not mapped locally. Pass --path <dir> or run "handoff map-project ${projectSlug} <dir>".`
          );
        }
        targetCwd = resolved.path;
        if (!targetBranch && projectObj?.default_branch) {
          targetBranch = projectObj.default_branch;
        }
      }

      if (!targetCwd) {
        targetCwd = process.cwd();
      }

      // Best-effort lookup of branches attached to active in_progress items so we never prune them
      const activeBranches = [];
      try {
        const { items } = await listItems(api, {
          status: 'in_progress',
          ...(projectSlug ? { project: projectSlug } : {}),
        });
        for (const it of items || []) {
          if (it?.code_branch && String(it.code_branch).trim()) {
            activeBranches.push(String(it.code_branch).trim());
          }
        }
      } catch {
        // Non-fatal: CLI still works offline without server reachability
      }

      const apply = Boolean(flags.apply);
      const remote = Boolean(flags.remote);
      const includeSquashed = Boolean(flags['include-squashed']);

      const result = await pruneMergedBranches({
        cwd: targetCwd,
        targetBranch,
        apply,
        remote,
        includeSquashed,
        activeBranches,
      });

      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
        if (!result.ok) process.exitCode = 1;
        return;
      }

      if (!result.ok) {
        throw new Error(result.error || `Unable to inspect merged branches in ${targetCwd}`);
      }

      const modeLabel = result.dryRun ? 'DRY-RUN' : 'APPLIED';
      console.log(
        `[${modeLabel}] Git Branch Hygiene — ${result.cwd} (target=${result.targetBranch}, HEAD=${result.currentBranch || 'detached'})`
      );
      if (result.warning) {
        console.warn(`  Warning: ${result.warning}`);
      }

      if (result.dryRun) {
        if (result.prunable.length === 0) {
          console.log('  No prunable merged branches found.');
        } else {
          console.log(`  Prunable merged branches (${result.prunable.length}):`);
          for (const b of result.prunable) {
            console.log(`    • ${b.name} (${b.source})`);
          }
          console.log(
            `\n  Re-run with --apply${remote ? ' --remote' : ''} to delete these branches using strictly non-force git branch -d.`
          );
        }
      } else {
        console.log(`  Deleted local (${result.deleted.length}): ${result.deleted.join(', ') || '(none)'}`);
        if (remote) {
          console.log(
            `  Deleted remote (${result.remoteDeleted.length}): ${result.remoteDeleted.join(', ') || '(none)'}`
          );
        }
        console.log(`  git fetch --prune origin: ${result.fetchedPrune ? 'ok' : 'skipped/failed'}`);
        if (result.failed.length > 0) {
          console.log(`  Declined/failed (${result.failed.length}):`);
          for (const f of result.failed) {
            console.log(`    • [${f.scope}] ${f.name}: ${f.reason}`);
          }
        }
      }

      if (result.skipped.length > 0) {
        console.log(
          `  Protected/skipped (${result.skipped.length}): ${result.skipped.map((s) => `${s.name}(${s.reason})`).join(', ')}`
        );
      }
      return;
    }

    case 'configure': {
      const updates = {};
      if (flags.url) updates.serverUrl = String(flags.url).trim().replace(/\/+$/, '');
      if (flags.token !== undefined) updates.runnerToken = String(flags.token).trim();
      if (flags.name) updates.runnerName = String(flags.name).trim();
      if (flags.id) updates.runnerId = String(flags.id).trim();
      if (flags['projects-dir']) updates.projectsDir = String(flags['projects-dir']).trim();
      if (flags['workspace-roots'] !== undefined) {
        updates.workspaceRoots = parseWorkspaceRootsInput(String(flags['workspace-roots'] || ''));
      }
      const saved = saveConfig(updates);
      console.log(`Configured Handoff CLI/Runner:`);
      console.log(`  Server URL:      ${saved.serverUrl}`);
      console.log(`  Runner Name:     ${saved.runnerName}`);
      console.log(`  Projects Dir:    ${saved.projectsDir}`);
      if (saved.workspaceRoots?.length) {
        console.log(`  Workspace Roots: ${saved.workspaceRoots.join(', ')}`);
      }
      console.log(`  Runner Token:    ${saved.runnerToken ? '(set)' : '(empty)'}`);
      return;
    }

    case 'discover': {
      const { scanWorkspaceRootsForGitRepos } = await import('../src/core/repo-discovery.js');
      const roots =
        typeof flags.roots === 'string' && flags.roots.trim()
          ? parseWorkspaceRootsInput(flags.roots)
          : getWorkspaceRoots(cfg, { includeCommonDefaults: !cfg.workspaceRoots?.length });
      const scan = await scanWorkspaceRootsForGitRepos({
        roots,
        mappedPaths: cfg.projectPaths || {},
      });
      if (flags.json) {
        console.log(JSON.stringify(scan, null, 2));
        return;
      }
      console.log(`Scanned roots: ${scan.roots.join(', ') || '(none)'}`);
      if (scan.repos.length === 0) {
        console.log('No local .git repositories found.');
        return;
      }
      for (const r of scan.repos) {
        const mappedTag = r.mappedProjectSlug ? `mapped:${r.mappedProjectSlug}` : 'unmapped';
        const dirtyTag = r.dirty ? `dirty(${r.dirtyCount})` : 'clean';
        console.log(
          `${r.name.padEnd(24)} [${mappedTag.padEnd(18)}] [${r.defaultBranch}] [${dirtyTag}] ${r.path}${r.remoteUrl ? ` -> ${r.remoteUrl}` : ''}`
        );
      }
      return;
    }

    case 'migrate': {
      const [{ createPool }, { runMigrations }] = await Promise.all([
        import('../src/db/pool.js'),
        import('../src/db/migrate.js'),
      ]);
      const pool = createPool(cfg.databaseUrl);
      try {
        const applied = await runMigrations(pool);
        console.log(
          applied.length > 0
            ? `Applied ${applied.length} migration(s): ${applied.join(', ')}`
            : 'Database schema is already up to date.'
        );
      } finally {
        await pool.end();
      }
      return;
    }

    case 'import-markdown': {
      const [{ createPool }, { runMigrations }, { DbStore }, { importMarkdownDataDir }] =
        await Promise.all([
          import('../src/db/pool.js'),
          import('../src/db/migrate.js'),
          import('../src/core/db-store.js'),
          import('../src/core/import-markdown.js'),
        ]);
      const dir = args[0] || './data';
      const pool = createPool(cfg.databaseUrl);
      try {
        await runMigrations(pool);
        const store = new DbStore(pool);
        await importMarkdownDataDir(dir, store);
      } finally {
        await pool.end();
      }
      return;
    }

    case 'set-password': {
      const [{ default: readline }, { hashPassword, generateSessionSecret }] = await Promise.all([
        import('node:readline'),
        import('../src/core/auth.js'),
      ]);
      const username = String(flags.user || cfg.auth?.username || 'admin').trim() || 'admin';
      let password = typeof flags.password === 'string' ? flags.password : '';
      if (!password) {
        password = await new Promise((resolve) => {
          const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
          rl.question(`Enter password for "${username}" (min 8 chars): `, (ans) => {
            rl.close();
            resolve(ans.trim());
          });
        });
      }
      const passwordHash = hashPassword(password);
      const sessionSecret = cfg.auth?.sessionSecret || generateSessionSecret();
      saveConfig({ auth: { username, passwordHash, sessionSecret } });
      console.log(`Saved password hash locally. For Coolify env vars:`);
      console.log(`HANDOFF_AUTH_USER=${username}`);
      console.log(`HANDOFF_AUTH_PASSWORD_HASH=${passwordHash}`);
      console.log(`HANDOFF_SESSION_SECRET=${sessionSecret}`);
      return;
    }

    case 'projects': {
      const { projects } = await listProjects(api);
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
      const { items } = await listItems(api, {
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
          const active = item.active_session ? ` [⚡${item.active_session.status}]` : '';
          console.log(
            `${item.id.padEnd(10)} [${item.type.padEnd(7)}] [${item.status.padEnd(11)}] [${item.priority.padEnd(8)}] (${item.project}) ${item.title}${active}`
          );
        }
      }
      return;
    }

    case 'show': {
      const id = args[0];
      if (!id) throw new Error('Usage: handoff show <ID>');
      const data = await getItemChat(api, id);
      if (flags.json) {
        console.log(JSON.stringify(data, null, 2));
      } else {
        const { item, messages } = data;
        console.log(`${item.id} — ${item.title}`);
        console.log(
          `Project: ${item.project} | Type: ${item.type} | Status: ${item.status} | Priority: ${item.priority}`
        );
        if (item.labels.length) console.log(`Labels: ${item.labels.join(', ')}`);
        if (item.code_branch || item.code_pr) {
          console.log(
            `Code: ${[item.code_branch && `branch=${item.code_branch}`, item.code_pr && `pr=${item.code_pr}`].filter(Boolean).join(' | ')}`
          );
        }
        if (item.chat_id) {
          console.log(
            `Session ID: ${item.chat_id}${item.chat_harness ? ` (${item.chat_harness})` : ''}`
          );
        }
        console.log('---');
        console.log(item.body || '(no description)');
        if (messages && messages.length > 0) {
          console.log(`\n--- Recent Chat (${messages.length} messages) ---`);
          for (const m of messages.slice(-10)) {
            console.log(`[${m.sender_name || m.sender_type} · ${m.kind}] ${m.content.slice(0, 240)}`);
          }
        }
      }
      return;
    }

    case 'proposals': {
      const status = flags.status || 'pending';
      const { proposals } = await listProposals(api, { status });
      if (flags.json) {
        console.log(JSON.stringify(proposals, null, 2));
      } else if (proposals.length === 0) {
        console.log('No matching proposals.');
      } else {
        for (const p of proposals) {
          console.log(`[${p.status}] (${p.mode}) ${p.item_id || 'new'} — ${p.title} (${p.id})`);
        }
      }
      return;
    }

    case 'message':
    case 'dispatch': {
      const id = args[0];
      if (!id) {
        throw new Error('Usage: handoff dispatch <ID> [--action plan|work|orchestrate|merge|message] [--message "..."]');
      }
      const text = flags.message || args.slice(1).join(' ') || '';
      const action = flags.action || (command === 'message' ? 'message' : 'plan');
      const fromItemId = flags['from-item'] || process.env.HANDOFF_ITEM_ID || '';
      const pipelineProfile =
        typeof flags.profile === 'string'
          ? flags.profile.trim()
          : typeof flags['pipeline-profile'] === 'string'
            ? flags['pipeline-profile'].trim()
            : undefined;
      const res = await dispatchItem(api, {
        itemId: id,
        action,
        message: text,
        codeBranch: flags.branch,
        codePr: flags['code-pr'],
        chatId: flags['chat-id'],
        harness: flags.harness || '',
        model: flags.model || '',
        effort: typeof flags.effort === 'string' ? flags.effort.trim() : '',
        targetRunnerId: typeof flags.runner === 'string' ? flags.runner.trim() : undefined,
        deliveryPolicy: flags['delivery-policy'] || undefined,
        pipelineProfile: pipelineProfile || undefined,
        author: flags.author || undefined,
        fromItemId,
        sessionId: process.env.HANDOFF_SESSION_ID || null,
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`Queued ${action} session ${res.session.id} for ${res.item.id}.`);
      }
      return;
    }

    case 'notify': {
      const targetId = args[0];
      const note =
        typeof flags.note === 'string'
          ? flags.note
          : typeof flags.message === 'string'
            ? flags.message
            : args.slice(1).join(' ');
      const res = await runBusNotifyCli({
        api,
        targetItemId: targetId,
        note,
        sourceSessionId: process.env.HANDOFF_SESSION_ID || '',
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `Sent peer note (#${res.message.id}) to ${res.provenance.target_item_id} (correlation=${res.provenance.correlation_id}).`
        );
      }
      return;
    }

    case 'ask': {
      const targetId = args[0];
      const question =
        typeof flags.question === 'string'
          ? flags.question
          : typeof flags.message === 'string'
            ? flags.message
            : args.slice(1).join(' ');
      const timeoutSec =
        flags.timeout !== undefined ? flags.timeout : DEFAULT_ASK_TIMEOUT_SECONDS;
      const res = await runBusAskCli({
        api,
        targetItemId: targetId,
        question,
        sourceSessionId: process.env.HANDOFF_SESSION_ID || '',
        timeoutSeconds: timeoutSec,
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(res.answer || '(No answer returned.)');
      }
      return;
    }

    case 'delegate': {
      const targetId = args[0];
      const goal =
        typeof flags.goal === 'string'
          ? flags.goal
          : typeof flags.message === 'string'
            ? flags.message
            : args.slice(1).join(' ');
      const res = await runBusDelegateCli({
        api,
        targetItemId: targetId,
        goal,
        sourceSessionId: process.env.HANDOFF_SESSION_ID || '',
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.mode === 'direct') {
        console.log(
          `Delegated to ${res.provenance.target_item_id} (Advisor session ${res.session.id}, hop=${res.provenance.hop_count}).`
        );
      } else {
        console.log(
          `Submitted delegation approval card (${res.proposal.id}) for ${res.provenance.target_item_id} (policy=${res.policy.caller}∩${res.policy.target} -> ${res.policy.effective}).`
        );
      }
      return;
    }

    case 'propose-create': {
      if (!flags.title) throw new Error('--title is required for propose-create.');
      const res = await proposeCreate(api, {
        itemId: flags['from-item'] || process.env.HANDOFF_ITEM_ID || null,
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
        sessionId: process.env.HANDOFF_SESSION_ID || null,
      });
      if (flags.json) console.log(JSON.stringify(res, null, 2));
      else console.log(`Submitted create proposal ${res.proposal.id}: ${res.proposal.title}`);
      return;
    }

    case 'propose-dispatch': {
      const targetId = args[0];
      if (!targetId) {
        throw new Error(
          'Usage: handoff propose-dispatch <TARGET-ID> [--action plan|work|orchestrate|merge|message] [--message "..."]'
        );
      }
      const action = flags.action || 'plan';
      const message = flags.message || args.slice(1).join(' ') || '';
      const fromItemId = flags['from-item'] || process.env.HANDOFF_ITEM_ID || targetId;
      const pipelineProfile =
        typeof flags.profile === 'string'
          ? flags.profile.trim()
          : typeof flags['pipeline-profile'] === 'string'
            ? flags['pipeline-profile'].trim()
            : undefined;
      const res = await proposeDispatch(api, {
        fromItemId,
        targetItemId: targetId,
        action,
        message,
        harness: flags.harness || '',
        model: flags.model || '',
        effort: typeof flags.effort === 'string' ? flags.effort.trim() : '',
        targetRunnerId: typeof flags.runner === 'string' ? flags.runner.trim() : undefined,
        deliveryPolicy: flags['delivery-policy'] || undefined,
        pipelineProfile: pipelineProfile || undefined,
        batchItems: flags['batch-items'] || undefined,
        summary: flags.summary || '',
        author: flags.author || 'agent:project',
        sessionId: process.env.HANDOFF_SESSION_ID || null,
      });
      if (flags.json) console.log(JSON.stringify(res, null, 2));
      else
        console.log(
          `Submitted dispatch proposal ${res.proposal.id} for ${targetId} (${action}) in ${fromItemId}.`
        );
      return;
    }

    case 'bug-hunt': {
      const projectSlug = args[0];
      if (!projectSlug) {
        throw new Error(
          'Usage: handoff bug-hunt <project-slug> [--module <id>...] [--node <moduleId/featureId>...] [--lens <id>...] [--propose] [--message "..."] [--harness <h>] [--model <m>] [--runner <id>] [--json]'
        );
      }
      const message = typeof flags.message === 'string' ? flags.message : args.slice(1).join(' ');
      const modules = parseListFlagValues(flags.module);
      const nodes = parseListFlagValues(flags.node);
      const lenses = parseListFlagValues(flags.lens);
      const res = await dispatchBugHunt(api, {
        projectSlug,
        message,
        modules,
        nodes,
        lenses,
        propose: Boolean(flags.propose),
        harness: typeof flags.harness === 'string' ? flags.harness : '',
        model: typeof flags.model === 'string' ? flags.model : '',
        effort: typeof flags.effort === 'string' ? flags.effort : '',
        targetRunnerId: typeof flags.runner === 'string' ? flags.runner.trim() : undefined,
        fromItemId: typeof flags['from-item'] === 'string' ? flags['from-item'] : '',
        author: typeof flags.author === 'string' ? flags.author : 'user',
        sessionId: process.env.HANDOFF_SESSION_ID || null,
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.mode === 'proposal') {
        const reasonNote = res.fallbackReason ? ` (${res.fallbackReason})` : '';
        console.log(
          `Submitted Bug-Hunt dispatch proposal ${res.proposal.id} for ${res.targetItemId}${reasonNote}.`
        );
      } else {
        console.log(
          `Dispatched read-only Bug-Hunt QA sweep (${res.session.id}) on ${res.targetItemId}.`
        );
      }
      return;
    }

    case 'propose-update': {
      const id = args[0];
      if (!id) throw new Error('Usage: handoff propose-update <ID> [--status ...] [--append-note ...]');
      const res = await proposeUpdate(api, {
        mode: flags.mode || 'update',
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
        body: flags.body,
        appendNote: flags['append-note'],
        author: flags.author || 'agent',
        sessionId: process.env.HANDOFF_SESSION_ID || null,
      });
      if (flags.json) console.log(JSON.stringify(res, null, 2));
      else console.log(`Submitted update proposal ${res.proposal.id} for ${id}.`);
      return;
    }

    case 'propose-merge': {
      const id = args[0];
      if (!id) {
        throw new Error(
          'Usage: handoff propose-merge <ITEM-ID> --branch <branch> --target <target> [--pr <url>] [--batch-items <ID1,ID2>] [--verification "<verdict>"] --summary "<text>"'
        );
      }
      const strFlag = (v) => (typeof v === 'string' ? v.trim() : '');
      const branch = strFlag(flags.branch) || strFlag(flags['code-branch']);
      const target = strFlag(flags.target) || strFlag(flags['target-branch']);
      const pr = strFlag(flags.pr) || strFlag(flags['code-pr']);
      const summary = strFlag(flags.summary) || strFlag(flags['append-note']);
      const verification = strFlag(flags.verification) || strFlag(flags.verdict);
      let changeMap = null;
      try {
        const { buildGitChangeMap } = await import('../src/core/git-delivery.js');
        changeMap = buildGitChangeMap({
          cwd: process.cwd(),
          targetBranch: target || 'main',
        });
      } catch {
        changeMap = null;
      }
      const res = await proposeMerge(api, {
        itemId: id,
        title: strFlag(flags.title),
        summary,
        codeBranch: branch || undefined,
        targetBranch: target || undefined,
        codePr: pr || undefined,
        batchItems: strFlag(flags['batch-items']) || undefined,
        verification: verification || undefined,
        chatId: strFlag(flags['chat-id']) || undefined,
        changeMap,
        author: strFlag(flags.author) || 'agent',
        sessionId: process.env.HANDOFF_SESSION_ID || null,
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        const p = res.proposal;
        const resolvedBranch = p?.payload?.code_branch || branch || '(branch)';
        const resolvedTarget = p?.payload?.target_branch || target || 'main';
        console.log(
          `Submitted merge approval proposal ${p.id} for ${id} (${resolvedBranch} -> ${resolvedTarget}).`
        );
      }
      return;
    }

    case 'init-project':
    case 'new-project':
    case 'create-project':
    case 'start-project': {
      const [{ slugify }, { detectGhCli, provisionLocalProject }] = await Promise.all([
        import('../src/core/markdown.js'),
        import('../src/core/project-provisioner.js'),
      ]);
      const nameArg =
        (typeof flags.name === 'string' && flags.name.trim()) || args.join(' ').trim();
      if (!nameArg && !flags.slug) {
        throw new Error(
          'Usage: handoff init-project <name> [--slug <slug>] [--repo <owner/repo|url>] [--private|--public|--local-only] [--path <dir>] [--remote] [--json]'
        );
      }
      const slug = slugify(flags.slug || nameArg);
      if (!slug || slug === 'general') {
        throw new Error('Project slug cannot be empty or "general".');
      }
      const projectName = nameArg || slug;
      const description = typeof flags.description === 'string' ? flags.description.trim() : '';
      const color = typeof flags.color === 'string' ? flags.color.trim() : '#6366f1';
      const defaultBranch = typeof flags.branch === 'string' && flags.branch.trim() ? flags.branch.trim() : 'main';
      const repoInput = typeof flags.repo === 'string' ? flags.repo.trim() : '';
      const localPath = typeof flags.path === 'string' ? flags.path.trim() : '';
      const githubOwner = typeof flags.owner === 'string' ? flags.owner.trim() : '';
      const skipGit = Boolean(flags['no-git']);
      const useRemote = Boolean(flags.remote);
      const allowExisting = Boolean(flags.existing);
      const targetRunnerId = typeof flags.runner === 'string' ? flags.runner.trim() : '';

      const resolveGithubVisibility = async () => {
        if (repoInput || flags['local-only'] || flags['no-github'] || skipGit) return 'none';
        if (flags.public) return 'public';
        if (flags.internal) return 'internal';
        if (flags.private) return 'private';
        if (typeof flags.github === 'string') {
          const v = flags.github.trim().toLowerCase();
          if (['none', 'private', 'public', 'internal'].includes(v)) return v;
          throw new Error(`Invalid --github visibility "${flags.github}". Use: private, public, internal, none`);
        }
        if (flags.github === true) return 'private';
        if (useRemote) return 'private';
        // Default: use gh CLI to create a private GitHub repo if installed & authenticated
        const gh = await detectGhCli();
        return gh.installed && gh.authenticated ? 'private' : 'none';
      };

      const githubVisibility = await resolveGithubVisibility();

      if (useRemote) {
        let project;
        let provision;
        if (allowExisting) {
          const { projects } = await api.request('/api/projects');
          const exists = (projects || []).some((p) => p.slug === slug);
          if (!exists) {
            const res = await api.request('/api/projects', {
              method: 'POST',
              body: {
                name: projectName,
                slug,
                description,
                repo: repoInput,
                default_branch: defaultBranch,
                color,
                provision: {
                  targetRunnerId,
                  githubVisibility,
                  repoUrl: repoInput,
                  localPath,
                  defaultBranch,
                  githubOwner,
                  skipGit,
                },
              },
            });
            project = res.project;
            provision = res.provision;
          } else {
            const res = await api.request(`/api/projects/${encodeURIComponent(slug)}/provision`, {
              method: 'POST',
              body: {
                targetRunnerId,
                githubVisibility,
                repoUrl: repoInput,
                localPath,
                defaultBranch,
                githubOwner,
                skipGit,
              },
            });
            project = res.project;
            provision = res.provision;
          }
        } else {
          const res = await api.request('/api/projects', {
            method: 'POST',
            body: {
              name: projectName,
              slug,
              description,
              repo: repoInput,
              default_branch: defaultBranch,
              color,
              provision: {
                targetRunnerId,
                githubVisibility,
                repoUrl: repoInput,
                localPath,
                defaultBranch,
                githubOwner,
                skipGit,
              },
            },
          });
          project = res.project;
          provision = res.provision;
        }

        if (flags.json) {
          console.log(JSON.stringify({ mode: 'remote', project, provision }, null, 2));
        } else {
          console.log(
            `Queued VPS provisioning (${provision.id}) for project "${project.slug}" (github=${provision.github_visibility}).`
          );
        }
        return;
      }

      // Check Handoff server first so we never create an orphaned GitHub repo if slug collides
      const { projects: existingProjects } = await api.request('/api/projects');
      const existingProject = (existingProjects || []).find((p) => p.slug === slug) || null;
      if (existingProject && !allowExisting) {
        throw new Error(
          `Project "${slug}" already exists in Handoff. Pass --existing to provision/map it without recreating.`
        );
      }

      const provResult = await provisionLocalProject({
        slug,
        name: projectName,
        description,
        repo: repoInput || existingProject?.repo || '',
        defaultBranch,
        localPath,
        projectsDir: cfg.projectsDir,
        githubVisibility,
        githubOwner,
        initQa: !flags['no-qa'],
        skipGit,
        saveMapping: true,
        logger: flags.json ? null : console,
      });

      let project;
      if (existingProject) {
        const res = await api.request(`/api/projects/${encodeURIComponent(slug)}`, {
          method: 'PATCH',
          body: {
            ...(provResult.repoUrl ? { repo: provResult.repoUrl } : {}),
            ...(provResult.defaultBranch ? { default_branch: provResult.defaultBranch } : {}),
            ...(description ? { description } : {}),
          },
        });
        project = res.project;
      } else {
        const res = await api.request('/api/projects', {
          method: 'POST',
          body: {
            name: projectName,
            slug,
            description,
            repo: provResult.repoUrl || repoInput,
            default_branch: provResult.defaultBranch || defaultBranch,
            color,
          },
        });
        project = res.project;
      }

      if (flags.json) {
        console.log(JSON.stringify({ mode: 'local', project, provision: provResult }, null, 2));
      } else {
        console.log(`Project "${project.name}" (${project.slug}) is ready!`);
        console.log(`  VPS Path:   ${provResult.path}`);
        console.log(`  Branch:     ${provResult.defaultBranch}`);
        if (project.repo) console.log(`  Repository: ${project.repo}`);
        console.log(`  Mapped:     yes (active host runner will hot-reload automatically)`);
      }
      return;
    }

    case 'provision-project': {
      const { slugify } = await import('../src/core/markdown.js');
      const slugArg = args[0];
      if (!slugArg) {
        throw new Error(
          'Usage: handoff provision-project <slug> [--repo <owner/repo|url>] [--private|--public|--local-only] [--path <dir>] [--branch main] [--runner <id>] [--json]'
        );
      }
      const slug = slugify(slugArg);
      const repoUrl = typeof flags.repo === 'string' ? flags.repo.trim() : '';
      let githubVisibility = 'none';
      if (!repoUrl && !flags['local-only'] && !flags['no-github']) {
        if (flags.public) githubVisibility = 'public';
        else if (flags.internal) githubVisibility = 'internal';
        else if (flags.private || flags.github === true) githubVisibility = 'private';
        else if (typeof flags.github === 'string') githubVisibility = flags.github.trim().toLowerCase();
      }
      const res = await api.request(`/api/projects/${encodeURIComponent(slug)}/provision`, {
        method: 'POST',
        body: {
          targetRunnerId: typeof flags.runner === 'string' ? flags.runner.trim() : '',
          action: typeof flags.action === 'string' ? flags.action.trim() : '',
          githubVisibility,
          repoUrl,
          localPath: typeof flags.path === 'string' ? flags.path.trim() : '',
          defaultBranch: typeof flags.branch === 'string' ? flags.branch.trim() : '',
          githubOwner: typeof flags.owner === 'string' ? flags.owner.trim() : '',
          skipGit: Boolean(flags['no-git']),
        },
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `${res.reused ? 'Reused active' : 'Queued'} VPS provision ${res.provision.id} for "${slug}" (${res.provision.status}).`
        );
      }
      return;
    }

    case 'map-project': {
      const [{ slugify }, { resolveProjectPath }] = await Promise.all([
        import('../src/core/markdown.js'),
        import('../src/core/repo-discovery.js'),
      ]);
      if (flags.unmap) {
        const unmapSlug = slugify(typeof flags.unmap === 'string' ? flags.unmap : args[0] || '');
        if (!unmapSlug) throw new Error('Usage: handoff map-project --unmap <slug>');
        const nextPaths = { ...(cfg.projectPaths || {}) };
        delete nextPaths[unmapSlug];
        saveConfig({ projectPaths: nextPaths });
        console.log(`Unmapped project "${unmapSlug}" from local config.`);
        return;
      }

      const slugArg = args[0];
      const pathArg = args[1];
      if (!slugArg) {
        let projects = [];
        try {
          const res = await api.request('/api/projects');
          projects = res.projects || [];
        } catch {
          projects = Object.keys(cfg.projectPaths || {}).map((s) => ({ slug: s, name: s }));
        }
        console.log(`Projects Root: ${getDefaultProjectsDir(cfg)}`);
        for (const p of projects) {
          if (p.slug === 'general') continue;
          const resolved = resolveProjectPath(p.slug, p, cfg);
          const display = resolved ? `${resolved.path} (${resolved.source})` : '(unmapped)';
          console.log(`${p.slug.padEnd(18)} ${display}`);
        }
        return;
      }
      if (!pathArg) throw new Error('Usage: handoff map-project <slug> <local-path> [--create]');
      const slug = slugify(slugArg);
      const resolvedPath = path.resolve(expandHome(pathArg));
      if (!fs.existsSync(resolvedPath)) {
        if (flags.create) {
          fs.mkdirSync(resolvedPath, { recursive: true });
        } else {
          throw new Error(
            `Directory does not exist: ${resolvedPath}. Pass --create to create it, or use "handoff init-project".`
          );
        }
      } else if (!fs.statSync(resolvedPath).isDirectory()) {
        throw new Error(`Path is not a directory: ${resolvedPath}`);
      }
      const nextPaths = { ...(cfg.projectPaths || {}), [slug]: resolvedPath };
      saveConfig({ projectPaths: nextPaths });
      console.log(`Mapped project "${slug}" -> ${resolvedPath}`);
      return;
    }

    case 'sync-skills': {
      const { createDefaultHarnessRegistry, syncHarnessSkills } = await import(
        '../src/core/harnesses/index.js'
      );
      const registry = createDefaultHarnessRegistry({
        overrides: cfg.runner?.harnesses || {},
      });
      const extraAgentsMd =
        typeof flags['agents-md'] === 'string'
          ? flags['agents-md']
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      const result = await syncHarnessSkills({
        registry,
        overrides: cfg.runner?.harnesses || {},
        homeDir: typeof flags.home === 'string' && flags.home.trim() ? flags.home.trim() : undefined,
        includeAll: Boolean(flags.all),
        syncAgentsMd: !flags['no-agents-md'],
        agentsMdPaths: extraAgentsMd,
      });
      if (flags.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        if (result.installed.length === 0) {
          console.log('No harnesses detected. Pass --all to install skills for every registered harness.');
        } else {
          for (const item of result.installed) {
            console.log(`Synced skill for ${item.harness} -> ${item.path} (${item.reason})`);
          }
        }
        for (const doc of result.agentsMd) {
          console.log(`Synced AGENTS.md (${doc.action}) -> ${doc.path}`);
        }
        for (const err of result.errors) {
          console.error(`Warning (${err.harness}): ${err.error}`);
        }
      }
      return;
    }

    case 'status': {
      const { runners } = await getStatus(api);
      if (flags.json) {
        console.log(JSON.stringify(runners, null, 2));
        return;
      }
      const { formatCompactNumber, formatDuration } = await import('../src/core/stream-parser.js');
      console.log(
        `Online Runners: ${runners.onlineRunners}/${runners.runners.length} | Active: ${runners.active.length} | Queued: ${runners.queued.length}`
      );
      console.log(
        `Token Usage:    Today ${formatCompactNumber(runners.totals.todayTokens)} (${runners.totals.todayRuns} runs) | All-time ${formatCompactNumber(runners.totals.totalTokens)} (${runners.totals.runs} runs, ${formatCompactNumber(runners.totals.cacheReadTokens)} cached)`
      );
      for (const r of runners.runners) {
        const harnesses = Array.isArray(r.capabilities?.harnesses)
          ? r.capabilities.harnesses
              .filter((h) => h.installed)
              .map((h) => h.id)
              .join(',')
          : r.capabilities?.agent || 'agy';
        console.log(
          `  • Runner ${r.name} (${r.hostname}) [${r.status}] harnesses=${harnesses || 'none'} projects=${(r.capabilities?.projects || []).join(',') || 'none'}`
        );
      }
      if (runners.active.length > 0) {
        console.log('\nActive Sessions:');
        for (const s of runners.active) {
          console.log(`  • ${s.item_id} (${s.project}) [${s.action}] ${s.status}`);
        }
      }
      if (runners.recent.length > 0) {
        console.log('\nRecent Sessions:');
        for (const s of runners.recent.slice(0, 6)) {
          console.log(
            `  • ${s.item_id} (${s.project}) [${s.action}] ${s.status} · ${formatDuration(s.duration_ms)} · ${formatCompactNumber(s.usage?.total_tokens || 0)} tok`
          );
        }
      }
      return;
    }

    case 'runner':
    case 'watch': {
      const { startRunnerLoop } = await import('../src/core/runner.js');
      const loopResult = await startRunnerLoop({
        config: cfg,
        reloadConfig: true,
        once: Boolean(flags.once),
        dryRun: Boolean(flags['dry-run']),
        harness: flags.harness || cfg.runner?.harness || 'agy',
        transport: flags.transport || cfg.runner?.transport || 'acp',
        maxConcurrency: flags.concurrency ? Number(flags.concurrency) : cfg.runner?.maxConcurrency,
        pollIntervalMs: flags['poll-ms'] ? Number(flags['poll-ms']) : cfg.runner?.pollIntervalMs,
        mode: flags.mode || cfg.runner?.mode || 'auto',
        model: flags.model !== undefined ? String(flags.model) : cfg.runner?.model || '',
        timeoutSeconds:
          flags.timeout !== undefined ? Number(flags.timeout) : cfg.runner?.timeoutSeconds || 0,
      });
      // Always exit explicitly once the daemon loop terminates (e.g. remote restart or SIGTERM)
      // so lingering keep-alive HTTP/WebSocket handles cannot turn the runner into a zombie under systemd.
      if (!flags.once || loopResult?.restarted) {
        process.exit(0);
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

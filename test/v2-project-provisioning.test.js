import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadConfig, saveConfig, TOOL_ROOT } from '../src/core/config.js';
import {
  classifyRepoInput,
  resolveTargetProjectDir,
  detectGhCli,
  provisionLocalProject,
} from '../src/core/project-provisioner.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

const execFileAsync = promisify(execFile);

test('classifyRepoInput and resolveTargetProjectDir handle GitHub shorthands, URLs, and sibling paths', () => {
  assert.equal(classifyRepoInput('').kind, 'none');
  assert.equal(classifyRepoInput('Breakpoint23/new-app').kind, 'github_shorthand');
  assert.equal(classifyRepoInput('https://github.com/Breakpoint23/new-app').kind, 'github_url');
  assert.equal(classifyRepoInput('git@github.com:Breakpoint23/new-app.git').kind, 'github_url');
  assert.equal(classifyRepoInput('https://gitlab.com/team/repo.git').kind, 'git_url');
  assert.equal(classifyRepoInput('/tmp/existing-repo').kind, 'local_path');

  const tmpRoot = path.join(os.tmpdir(), 'handoff-projects-root-test');
  const resolved = resolveTargetProjectDir({ slug: 'My Cool App!', projectsDir: tmpRoot });
  assert.equal(resolved, path.join(tmpRoot, 'my-cool-app'));

  assert.throws(() => resolveTargetProjectDir({ slug: 'general', projectsDir: tmpRoot }));
});

test('provisionLocalProject creates local git repo with initial commit and maps it in config', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-prov-local-'));
  const projectsDir = path.join(tmpBase, 'github');
  const cfgPath = path.join(tmpBase, '.handoff-config.json');
  const prevCfgEnv = process.env.HANDOFF_CONFIG_PATH;
  process.env.HANDOFF_CONFIG_PATH = cfgPath;

  try {
    const res = await provisionLocalProject({
      slug: 'alpha-service',
      name: 'Alpha Service',
      description: 'Test microservice',
      projectsDir,
      githubVisibility: 'none',
      saveMapping: true,
    });

    assert.equal(res.slug, 'alpha-service');
    assert.equal(res.path, path.join(projectsDir, 'alpha-service'));
    assert.equal(res.mapped, true);
    assert.equal(res.createdGithubRepo, false);
    assert.ok(fs.existsSync(path.join(res.path, '.git')));
    assert.ok(fs.existsSync(path.join(res.path, 'README.md')));
    assert.match(fs.readFileSync(path.join(res.path, 'README.md'), 'utf8'), /# Alpha Service/);

    // Verify initial commit exists
    const logRes = await execFileAsync('git', ['log', '--oneline', '-n', '1'], { cwd: res.path });
    assert.match(logRes.stdout, /Initial commit/);

    // Verify mapping saved in config
    const cfg = loadConfig();
    assert.equal(cfg.projectPaths['alpha-service'], res.path);
  } finally {
    if (prevCfgEnv === undefined) delete process.env.HANDOFF_CONFIG_PATH;
    else process.env.HANDOFF_CONFIG_PATH = prevCfgEnv;
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('provisionLocalProject uses gh CLI to create private GitHub repo and clone existing owner/repo', async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-prov-gh-'));
  const projectsDir = path.join(tmpBase, 'github');
  fs.mkdirSync(projectsDir, { recursive: true });

  const ghCalls = [];
  const fakeExec = async (cmd, args, opts) => {
    if (cmd === 'gh') {
      ghCalls.push({ args, cwd: opts?.cwd });
      if (args[0] === '--version') return { stdout: 'gh version 2.65.0\n', stderr: '' };
      if (args[0] === 'auth') return { stdout: 'Logged in to github.com\n', stderr: '' };
      if (args[0] === 'repo' && args[1] === 'create') {
        const repoName = args[2];
        return { stdout: `https://github.com/Breakpoint23/${repoName}\n`, stderr: '' };
      }
      if (args[0] === 'repo' && args[1] === 'clone') {
        const target = args[3];
        fs.mkdirSync(target, { recursive: true });
        await execFileAsync('git', ['init', '-b', 'main'], { cwd: target });
        await execFileAsync('git', ['remote', 'add', 'origin', `https://github.com/${args[2]}.git`], {
          cwd: target,
        });
        return { stdout: '', stderr: '' };
      }
    }
    return execFileAsync(cmd, args, opts);
  };

  try {
    const gh = await detectGhCli({ execFileFn: fakeExec });
    assert.equal(gh.installed, true);
    assert.equal(gh.authenticated, true);

    // 1. Create new private GitHub repo via gh
    const created = await provisionLocalProject({
      slug: 'gh-new-app',
      name: 'GH New App',
      description: 'Created via gh CLI',
      projectsDir,
      githubVisibility: 'private',
      saveMapping: false,
      execFileFn: fakeExec,
    });
    assert.equal(created.createdGithubRepo, true);
    assert.equal(created.repoUrl, 'https://github.com/Breakpoint23/gh-new-app');
    const createCall = ghCalls.find((c) => c.args[0] === 'repo' && c.args[1] === 'create');
    assert.ok(createCall);
    assert.ok(createCall.args.includes('--private'));
    assert.ok(createCall.args.includes('--push'));
    assert.ok(createCall.args.includes('--description'));

    // 2. Clone existing owner/repo via gh repo clone
    const cloned = await provisionLocalProject({
      slug: 'existing-app',
      name: 'Existing App',
      repo: 'Breakpoint23/existing-app',
      projectsDir,
      saveMapping: false,
      execFileFn: fakeExec,
    });
    assert.equal(cloned.cloned, true);
    assert.equal(cloned.repoUrl, 'https://github.com/Breakpoint23/existing-app.git');
    const cloneCall = ghCalls.find((c) => c.args[0] === 'repo' && c.args[1] === 'clone');
    assert.ok(cloneCall);
    assert.equal(cloneCall.args[2], 'Breakpoint23/existing-app');
    assert.equal(cloneCall.args[3], path.join(projectsDir, 'existing-app'));
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('End-to-end Web UI -> Runner remote VPS auto-provisioning, hot mapping, and session claim', async () => {
  const store = new MemoryDbStore();
  const runnerToken = 'test-provision-token-123';
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: { password: '', passwordHash: '' },
  });
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-e2e-prov-'));
  const projectsDir = path.join(tmpBase, 'github');
  fs.mkdirSync(projectsDir, { recursive: true });

  try {
    // 1. User creates a new project via Web UI API with provision enabled
    const createProjRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${runnerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Nova SaaS',
        description: 'New SaaS project',
        provision: { githubVisibility: 'private' },
      }),
    });
    assert.equal(createProjRes.status, 201);
    const { project, provision } = await createProjRes.json();
    assert.equal(project.slug, 'nova-saas');
    assert.equal(provision.status, 'queued');
    assert.equal(provision.github_visibility, 'private');

    // Also queue an item in that brand-new project before runner has ever mapped it!
    const itemRes = await fetch(`${baseUrl}/api/items`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${runnerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: 'nova-saas',
        type: 'feature',
        title: 'Bootstrap app scaffold',
      }),
    });
    const { item } = await itemRes.json();
    await fetch(`${baseUrl}/api/items/${item.id}/dispatch`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${runnerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'work', message: 'Build initial scaffold' }),
    });

    // 2. Run host runner once: it claims & provisions nova-saas, maps it live, updates project.repo,
    //    sends heartbeat with nova-saas mapped, AND claims the queued item session in the same cycle!
    let executedCwd = '';
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'vps-host-1',
        runnerName: 'Hostinger VPS',
        projectsDir,
        projectPaths: {},
        runner: { maxConcurrency: 2, mode: 'auto', transport: 'stream-json' },
      },
      once: true,
      saveProvisionMapping: false,
      detectGhFn: async () => ({ installed: true, authenticated: true, version: 'gh 2.65' }),
      provisionProjectFn: async ({ slug, projectsDir: root }) => {
        const dir = path.join(root, slug);
        fs.mkdirSync(dir, { recursive: true });
        return {
          slug,
          path: dir,
          repoUrl: `https://github.com/Breakpoint23/${slug}`,
          defaultBranch: 'main',
          createdGithubRepo: true,
          cloned: false,
          existed: false,
          mapped: true,
          log: 'Provisioned via mocked gh CLI',
        };
      },
      spawnFn: async ({ cwd, onSpawn }) => {
        executedCwd = cwd;
        onSpawn({ pid: 4242, kill() {} });
        return { ok: true, code: 0, response: 'Scaffolded!', durationMs: 200, deniedActions: [] };
      },
      logger: { log() {}, error() {}, warn() {} },
    });

    // Verify project was provisioned, repo URL backfilled, heartbeat updated, and agent ran in new dir
    const updatedProj = await store.getProject('nova-saas');
    assert.equal(updatedProj.repo, 'https://github.com/Breakpoint23/nova-saas');
    assert.equal(updatedProj.latest_provision.status, 'completed');
    assert.equal(updatedProj.latest_provision.result_path, path.join(projectsDir, 'nova-saas'));
    assert.equal(executedCwd, path.join(projectsDir, 'nova-saas'));

    const runnerRecord = store.runners.get('vps-host-1');
    assert.ok(runnerRecord.capabilities.projects.includes('nova-saas'));
    assert.equal(runnerRecord.capabilities.projectPaths['nova-saas'], path.join(projectsDir, 'nova-saas'));
    assert.equal(runnerRecord.capabilities.hasGh, true);
    assert.equal(runnerRecord.capabilities.projectsDir, projectsDir);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Runner hot-reloads .handoff-config.json projectPaths without restart', async () => {
  const store = new MemoryDbStore();
  const runnerToken = 'test-hotreload-token';
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: { password: '', passwordHash: '' },
  });
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-hotreload-'));
  const cfgPath = path.join(tmpBase, '.handoff-config.json');
  const dynamicProjDir = path.join(tmpBase, 'custom-location', 'hot-app');
  fs.mkdirSync(dynamicProjDir, { recursive: true });

  const prevCfgEnv = process.env.HANDOFF_CONFIG_PATH;
  process.env.HANDOFF_CONFIG_PATH = cfgPath;

  try {
    await store.createProject({ name: 'Hot App', slug: 'hot-app' });
    // Simulate another process (e.g. `handoff map-project` or `handoff init-project`) updating config on disk
    saveConfig({
      serverUrl: baseUrl,
      runnerToken,
      projectPaths: { 'hot-app': dynamicProjDir },
    });

    // Runner starts with EMPTY initial config.projectPaths, but reloadConfig: true picks up disk config immediately!
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'vps-hot',
        runnerName: 'VPS Hot',
        projectPaths: {},
        runner: { maxConcurrency: 1, transport: 'stream-json' },
      },
      reloadConfig: true,
      once: true,
      detectGhFn: async () => ({ installed: true, authenticated: true, version: 'gh' }),
      logger: { log() {}, error() {}, warn() {} },
    });

    const runnerRec = store.runners.get('vps-hot');
    assert.ok(runnerRec.capabilities.projects.includes('hot-app'));
    assert.equal(runnerRec.capabilities.projectPaths['hot-app'], dynamicProjDir);
  } finally {
    if (prevCfgEnv === undefined) delete process.env.HANDOFF_CONFIG_PATH;
    else process.env.HANDOFF_CONFIG_PATH = prevCfgEnv;
    fs.rmSync(tmpBase, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

test('CLI init-project (local & remote) and map-project (--create, --unmap) work end-to-end', async () => {
  const store = new MemoryDbStore();
  const runnerToken = 'test-cli-token-456';
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: { password: '', passwordHash: '' },
  });
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cli-proj-'));
  const projectsDir = path.join(tmpBase, 'github');
  const cfgPath = path.join(tmpBase, '.handoff-config.json');
  const cliPath = path.join(TOOL_ROOT, 'bin/handoff.js');

  const cliEnv = {
    ...process.env,
    HANDOFF_CONFIG_PATH: cfgPath,
    HANDOFF_SERVER_URL: baseUrl,
    HANDOFF_RUNNER_TOKEN: runnerToken,
    HANDOFF_PROJECTS_DIR: projectsDir,
  };

  try {
    // 1. Local one-command init-project
    const initRes = await execFileAsync(
      process.execPath,
      [cliPath, 'init-project', '--name', 'CLI Starter', '--description', 'Started by agent', '--local-only', '--json'],
      { env: cliEnv }
    );
    const initJson = JSON.parse(initRes.stdout);
    assert.equal(initJson.mode, 'local');
    assert.equal(initJson.project.slug, 'cli-starter');
    assert.equal(initJson.provision.path, path.join(projectsDir, 'cli-starter'));
    assert.ok(fs.existsSync(path.join(projectsDir, 'cli-starter', '.git')));

    // 2. Remote --remote init-project queues VPS provisioning
    const remoteRes = await execFileAsync(
      process.execPath,
      [cliPath, 'init-project', '--name', 'Remote SaaS', '--private', '--remote', '--json'],
      { env: cliEnv }
    );
    const remoteJson = JSON.parse(remoteRes.stdout);
    assert.equal(remoteJson.mode, 'remote');
    assert.equal(remoteJson.project.slug, 'remote-saas');
    assert.equal(remoteJson.provision.status, 'queued');
    assert.equal(remoteJson.provision.github_visibility, 'private');

    // 3. map-project rejects missing directory without --create, succeeds with --create, and supports --unmap
    const customDir = path.join(tmpBase, 'custom-dir');
    await assert.rejects(
      execFileAsync(process.execPath, [cliPath, 'map-project', 'manual-proj', customDir], { env: cliEnv })
    );
    await execFileAsync(
      process.execPath,
      [cliPath, 'map-project', 'manual-proj', customDir, '--create'],
      { env: cliEnv }
    );
    assert.ok(fs.existsSync(customDir));
    const savedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(savedCfg.projectPaths['manual-proj'], customDir);

    await execFileAsync(
      process.execPath,
      [cliPath, 'map-project', '--unmap', 'manual-proj'],
      { env: cliEnv }
    );
    const afterUnmap = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(afterUnmap.projectPaths['manual-proj'], undefined);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

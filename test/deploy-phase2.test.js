import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DbStore } from '../src/core/db-store.js';
import { getWorkspaceRoots, parseWorkspaceRootsInput } from '../src/core/config.js';
import {
  sanitizeGitRemoteUrl,
  normalizeRepoIdentity,
  scanWorkspaceRootsForGitRepos,
  computeProjectOwnership,
  computeDiscoveredReposCatalog,
} from '../src/core/repo-discovery.js';
import { startRunnerLoop, resolveProjectPath } from '../src/core/runner.js';
import {
  formatCompactRemote,
  getProjectRunnerOwnership,
  renderRunnerSessionBadgeHtml,
  renderDiscoveredReposListHtml,
  renderMultiRunnerOwnershipListHtml,
  buildChatRunnerRoutingInfo,
} from '../public/js/modules/multi-runner-ui.js';
import {
  getOnboardingState,
  renderOnboardingViewHtml,
} from '../public/js/modules/onboarding.js';
import {
  resolveRunnersAccordionOpen,
  renderRunnerSummaryRowHtml,
} from '../public/js/modules/minimal-views.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'handoff-feat021-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function initGitRepo(dir, { branch = 'main', remoteUrl = '', dirty = false } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  await execFileAsync('git', ['init', '-b', branch], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), `# ${path.basename(dir)}\n`, 'utf8');
  await execFileAsync('git', ['add', '-A'], { cwd: dir });
  await execFileAsync(
    'git',
    ['-c', 'user.name=Test', '-c', 'user.email=test@local', 'commit', '-m', 'init'],
    { cwd: dir }
  );
  if (remoteUrl) {
    await execFileAsync('git', ['remote', 'add', 'origin', remoteUrl], { cwd: dir });
  }
  if (dirty) {
    fs.writeFileSync(path.join(dir, 'dirty.txt'), 'uncommitted change\n', 'utf8');
  }
}

test('Migration 007_multi_runner_routing.sql is idempotent and defines multi-runner routing columns', () => {
  const sql = fs.readFileSync(
    path.join(REPO_ROOT, 'src/db/migrations/007_multi_runner_routing.sql'),
    'utf8'
  );
  assert.match(sql, /ALTER TABLE projects[\s\S]*ADD COLUMN IF NOT EXISTS preferred_runner_id TEXT NOT NULL DEFAULT ''/i);
  assert.match(sql, /ALTER TABLE agent_sessions[\s\S]*ADD COLUMN IF NOT EXISTS target_runner_id TEXT NOT NULL DEFAULT ''/i);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_agent_sessions_target_runner/i);
});

test('DbStore and MemoryDbStore maintain parity for preferred_runner_id and target_runner_id routing', async () => {
  const sqlCalls = [];
  let projectInserted = false;
  const fakeClient = {
    async query(sql, params = []) {
      sqlCalls.push({ sql, params });
      if (/BEGIN|COMMIT|ROLLBACK/i.test(sql)) return { rows: [] };
      if (/SELECT \* FROM projects WHERE slug = \$1/i.test(sql)) {
        return projectInserted
          ? {
              rows: [
                {
                  slug: 'alpha',
                  name: 'Alpha',
                  preferred_runner_id: 'runner-laptop',
                  created_at: new Date(),
                  updated_at: new Date(),
                },
              ],
            }
          : { rows: [] };
      }
      if (/INSERT INTO projects/i.test(sql)) {
        projectInserted = true;
        return {
          rows: [
            {
              slug: params[0],
              name: params[1],
              description: params[2],
              repo: params[3],
              default_branch: params[4],
              color: params[5],
              default_harness: params[6],
              default_model: params[7],
              preferred_runner_id: params[8],
              created_at: new Date(),
              updated_at: new Date(),
            },
          ],
        };
      }
      if (/SELECT \* FROM items WHERE LOWER\(id\) = LOWER\(\$1\)/i.test(sql)) {
        return {
          rows: [
            {
              id: 'FEAT-100',
              project_slug: 'alpha',
              type: 'feature',
              title: 'Test item',
              status: 'todo',
              priority: 'medium',
              labels: [],
              body: '',
              chat_id: '',
              chat_harness: '',
              created_at: new Date(),
              updated_at: new Date(),
            },
          ],
        };
      }
      if (/SELECT default_harness, default_model, preferred_runner_id FROM projects/i.test(sql)) {
        return { rows: [{ default_harness: '', default_model: '', preferred_runner_id: 'runner-laptop' }] };
      }
      if (/SELECT value FROM app_settings/i.test(sql)) return { rows: [] };
      if (/INSERT INTO agent_sessions/i.test(sql)) {
        return {
          rows: [
            {
              id: params[0],
              item_id: params[1],
              project_slug: params[2],
              harness: params[3],
              model: params[6],
              action: params[7],
              target_runner_id: params[12],
              status: 'queued',
              created_at: new Date(),
              updated_at: new Date(),
            },
          ],
        };
      }
      if (/INSERT INTO messages/i.test(sql)) {
        return { rows: [{ id: 1, item_id: params[0], sender_type: 'user', kind: 'text', content: params[5], metadata: {}, created_at: new Date() }] };
      }
      if (/SELECT i\.\*/i.test(sql)) {
        return {
          rows: [
            {
              id: 'FEAT-100',
              project_slug: 'alpha',
              type: 'feature',
              title: 'Test item',
              status: 'todo',
              priority: 'medium',
              labels: [],
              body: '',
              active_session_id: 's1',
              active_session_action: 'work',
              active_session_status: 'queued',
              active_session_harness: 'agy',
              active_session_target_runner_id: 'runner-laptop',
              created_at: new Date(),
              updated_at: new Date(),
            },
          ],
        };
      }
      if (/FROM agent_sessions s[\s\S]*FOR UPDATE OF s SKIP LOCKED/i.test(sql)) {
        return { rows: [] };
      }
      if (/SELECT p\.\*/i.test(sql)) {
        return { rows: [{ slug: 'alpha', name: 'Alpha', preferred_runner_id: 'runner-laptop', created_at: new Date(), updated_at: new Date() }] };
      }
      if (/SELECT \* FROM items WHERE project_slug = \$1 AND type = 'agent'/i.test(sql)) {
        return { rows: [{ id: 'AGENT-ALPHA', project_slug: 'alpha', type: 'agent', title: 'Alpha Agent', status: 'in_progress', priority: 'medium', labels: ['agent'], created_at: new Date(), updated_at: new Date() }] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const fakePool = {
    query: fakeClient.query,
    async connect() {
      return fakeClient;
    },
  };

  const dbStore = new DbStore(fakePool);
  const created = await dbStore.createProject({ name: 'Alpha', preferred_runner_id: 'runner-laptop' });
  assert.equal(created.preferred_runner_id, 'runner-laptop');

  const enq = await dbStore.enqueueSession({ itemId: 'FEAT-100', action: 'work', message: 'go' });
  assert.equal(enq.session.target_runner_id, 'runner-laptop');
  assert.equal(enq.item.active_session.target_runner_id, 'runner-laptop');

  await dbStore.claimNextSession({ runnerId: 'runner-vps', projects: ['alpha'], harnesses: ['agy'] });
  const claimCall = sqlCalls.find((c) => /FOR UPDATE OF s SKIP LOCKED/i.test(c.sql));
  assert.ok(claimCall, 'Expected claimNextSession SQL query');
  assert.match(claimCall.sql, /s\.target_runner_id = '' OR s\.target_runner_id = \$\d+/i);
  assert.ok(claimCall.params.includes('runner-vps'));

  // MemoryDbStore exact parity check
  const mem = new MemoryDbStore();
  const memProj = await mem.createProject({ name: 'Alpha', preferred_runner_id: 'runner-laptop' });
  assert.equal(memProj.preferred_runner_id, 'runner-laptop');
  const item = await mem.createItem({ project: 'alpha', type: 'feature', title: 'Route me' });

  // Inherits project preferred_runner_id
  const s1 = await mem.enqueueSession({ itemId: item.id, action: 'work', message: 'run on laptop' });
  assert.equal(s1.session.target_runner_id, 'runner-laptop');

  // Wrong runner cannot claim a session targeted to runner-laptop
  const wrongClaim = await mem.claimNextSession({
    runnerId: 'runner-vps',
    projects: ['alpha'],
    harnesses: ['agy'],
  });
  assert.equal(wrongClaim, null);

  // Target runner claims it cleanly
  const rightClaim = await mem.claimNextSession({
    runnerId: 'runner-laptop',
    projects: ['alpha'],
    harnesses: ['agy'],
    cwdByProject: { alpha: '/Users/dev/github/alpha' },
  });
  assert.ok(rightClaim);
  assert.equal(rightClaim.session.runner_id, 'runner-laptop');
  assert.equal(rightClaim.session.cwd, '/Users/dev/github/alpha');
  await mem.completeSession(rightClaim.session.id, { status: 'completed' });

  // Explicit 'auto' override clears target_runner_id so any owning runner can claim
  const s2 = await mem.enqueueSession({
    itemId: item.id,
    action: 'plan',
    message: 'run anywhere',
    targetRunnerId: 'auto',
  });
  assert.equal(s2.session.target_runner_id, '');
  const autoClaim = await mem.claimNextSession({
    runnerId: 'runner-vps',
    projects: ['alpha'],
    harnesses: ['agy'],
  });
  assert.ok(autoClaim);
  assert.equal(autoClaim.session.runner_id, 'runner-vps');

  // Concurrent provisions on different runners for the same project do not collide
  const p1 = await mem.createProjectProvision({
    projectSlug: 'alpha',
    targetRunnerId: 'runner-vps',
    action: 'map',
    localPath: '/srv/code/alpha',
  });
  const p2 = await mem.createProjectProvision({
    projectSlug: 'alpha',
    targetRunnerId: 'runner-laptop',
    action: 'map',
    localPath: '/Users/dev/github/alpha',
  });
  assert.equal(p1.reused, false);
  assert.equal(p2.reused, false);
  assert.notEqual(p1.provision.id, p2.provision.id);
});

test('Local git repo auto-discovery scans workspace roots, sanitizes credentials, and detects dirty/branch/mapped state', async () => {
  const root1 = makeTempDir('handoff-root1-');
  const root2 = makeTempDir('handoff-root2-');
  try {
    const repoClean = path.join(root1, 'web-app');
    const repoDirty = path.join(root1, 'org', 'api-service');
    const repoMapped = path.join(root2, 'already-mapped');
    const skippedNodeModules = path.join(root1, 'node_modules', 'fake-pkg');
    const skippedHidden = path.join(root1, '.hidden-repo');

    await initGitRepo(repoClean, {
      branch: 'main',
      remoteUrl: 'https://alice:ghp_secretToken123@github.com/acme/web-app.git',
      dirty: false,
    });
    await initGitRepo(repoDirty, {
      branch: 'v2',
      remoteUrl: 'git@github.com:acme/api-service.git',
      dirty: true,
    });
    await initGitRepo(repoMapped, {
      branch: 'develop',
      remoteUrl: 'https://github.com/acme/already-mapped',
      dirty: false,
    });
    await initGitRepo(skippedNodeModules, { branch: 'main' });
    await initGitRepo(skippedHidden, { branch: 'main' });

    assert.equal(
      sanitizeGitRemoteUrl('https://alice:secret@github.com/acme/web-app.git'),
      'https://github.com/acme/web-app.git'
    );
    assert.equal(
      normalizeRepoIdentity('git@github.com:Acme/API-Service.git'),
      'github.com/acme/api-service'
    );
    assert.equal(
      normalizeRepoIdentity('https://github.com/acme/api-service'),
      'github.com/acme/api-service'
    );

    const parsedRoots = parseWorkspaceRootsInput(`${root1}, ${root2}, ${root1}`);
    assert.equal(parsedRoots.length, 2);
    const resolvedRoots = getWorkspaceRoots({ projectsDir: root2, workspaceRoots: [root1] });
    assert.deepEqual(resolvedRoots, [path.resolve(root1), path.resolve(root2)]);

    const scan = await scanWorkspaceRootsForGitRepos({
      roots: [root1, root2],
      mappedPaths: { 'already-mapped': repoMapped },
    });

    const byName = new Map(scan.repos.map((r) => [r.name, r]));
    assert.equal(scan.repos.length, 3, 'Should find 3 repos and skip node_modules & hidden dirs');

    const web = byName.get('web-app');
    assert.ok(web);
    assert.equal(web.remoteUrl, 'https://github.com/acme/web-app.git');
    assert.doesNotMatch(web.remoteUrl, /secretToken123/);
    assert.equal(web.defaultBranch, 'main');
    assert.equal(web.dirty, false);
    assert.equal(web.dirtyCount, 0);
    assert.equal(web.mappedProjectSlug, '');

    const api = byName.get('api-service');
    assert.ok(api);
    assert.equal(api.remoteUrl, 'git@github.com:acme/api-service.git');
    assert.equal(api.defaultBranch, 'v2');
    assert.equal(api.dirty, true);
    assert.equal(api.dirtyCount, 1);

    const mapped = byName.get('already-mapped');
    assert.ok(mapped);
    assert.equal(mapped.mappedProjectSlug, 'already-mapped');

    // resolveProjectPath also searches configured workspaceRoots
    const found = resolveProjectPath('web-app', { name: 'Web App' }, {
      projectsDir: root2,
      workspaceRoots: [root1],
    });
    assert.ok(found);
    assert.equal(found.path, path.resolve(repoClean));
  } finally {
    fs.rmSync(root1, { recursive: true, force: true });
    fs.rmSync(root2, { recursive: true, force: true });
  }
});

test('End-to-end runner auto-discovery, /api/repos/discovered, 1-click /api/repos/import & multi-runner routing', async () => {
  const store = new MemoryDbStore();
  const { server, baseUrl } = await startTestServer(store, {
    auth: { username: 'admin', password: '', passwordHash: '' },
    runnerToken: '',
  });
  const vpsRoot = makeTempDir('handoff-vps-');
  const laptopRoot = makeTempDir('handoff-laptop-');

  try {
    const vpsApp = path.join(vpsRoot, 'billing-api');
    const vpsShared = path.join(vpsRoot, 'shared-lib');
    const laptopShared = path.join(laptopRoot, 'shared-lib');
    await initGitRepo(vpsApp, {
      branch: 'main',
      remoteUrl: 'https://github.com/acme/billing-api.git',
      dirty: true,
    });
    await initGitRepo(vpsShared, {
      branch: 'v2',
      remoteUrl: 'https://github.com/acme/shared-lib.git',
    });
    await initGitRepo(laptopShared, {
      branch: 'v2',
      remoteUrl: 'git@github.com:acme/shared-lib.git',
    });

    // Runner 1 (VPS) connects and advertises discovered local git repos
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerId: 'vps-prod',
        runnerName: 'VPS Prod',
        projectsDir: vpsRoot,
        workspaceRoots: [vpsRoot],
        projectPaths: {},
      },
      once: true,
      searchRoot: vpsRoot,
      saveProvisionMapping: false,
      detectHarnessesFn: async () => ({ defaultHarness: 'agy', harnesses: [], installedIds: ['agy'] }),
      probeQuotasFn: async () => null,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      logger: { log() {}, error() {} },
    });

    // Runner 2 (Laptop) connects and advertises its clone of shared-lib
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerId: 'macbook-dev',
        runnerName: 'MacBook Pro',
        projectsDir: laptopRoot,
        workspaceRoots: [laptopRoot],
        projectPaths: {},
      },
      once: true,
      searchRoot: laptopRoot,
      saveProvisionMapping: false,
      detectHarnessesFn: async () => ({ defaultHarness: 'agy', harnesses: [], installedIds: ['agy'] }),
      probeQuotasFn: async () => null,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      logger: { log() {}, error() {} },
    });

    // Check /api/repos/discovered lists all 3 unmapped repos across both runners
    const discRes = await fetch(`${baseUrl}/api/repos/discovered`);
    assert.equal(discRes.status, 200);
    const discData = await discRes.json();
    assert.equal(discData.runnersScanned, 2);
    assert.equal(discData.unmapped.length, 3);

    // Bootstrap also includes discoveredRepos
    const bootRes = await fetch(`${baseUrl}/api/bootstrap`);
    assert.equal(bootRes.status, 200);
    const bootData = await bootRes.json();
    assert.equal(bootData.discoveredRepos.unmapped.length, 3);

    // 1-Click checkbox import of billing-api (VPS) + shared-lib (VPS & Laptop)
    const importRes = await fetch(`${baseUrl}/api/repos/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repos: discData.unmapped.map((r) => ({
          runnerId: r.runnerId,
          path: r.path,
          name: r.name,
          slug: r.slug,
          remoteUrl: r.remoteUrl,
          defaultBranch: r.defaultBranch,
        })),
      }),
    });
    assert.equal(importRes.status, 201);
    const importData = await importRes.json();
    assert.equal(importData.ok, true);
    assert.equal(importData.count, 3);

    // Verify shared-lib was NOT duplicated — only 2 user projects created (billing-api + shared-lib)
    const projRes = await fetch(`${baseUrl}/api/projects`);
    const { projects } = await projRes.json();
    const slugs = projects.map((p) => p.slug).sort();
    assert.deepEqual(slugs, ['billing-api', 'general', 'shared-lib']);

    // Both runners pick up their targeted 'map' provisions and update heartbeats
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerId: 'vps-prod',
        runnerName: 'VPS Prod',
        projectsDir: vpsRoot,
        workspaceRoots: [vpsRoot],
        projectPaths: {},
      },
      once: true,
      searchRoot: vpsRoot,
      saveProvisionMapping: false,
      detectHarnessesFn: async () => ({ defaultHarness: 'agy', harnesses: [], installedIds: ['agy'] }),
      probeQuotasFn: async () => null,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      logger: { log() {}, error() {} },
    });
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerId: 'macbook-dev',
        runnerName: 'MacBook Pro',
        projectsDir: laptopRoot,
        workspaceRoots: [laptopRoot],
        projectPaths: {},
      },
      once: true,
      searchRoot: laptopRoot,
      saveProvisionMapping: false,
      detectHarnessesFn: async () => ({ defaultHarness: 'agy', harnesses: [], installedIds: ['agy'] }),
      probeQuotasFn: async () => null,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      logger: { log() {}, error() {} },
    });

    // After mapping, unmapped count drops to 0
    const discAfter = await (await fetch(`${baseUrl}/api/repos/discovered`)).json();
    assert.equal(discAfter.unmapped.length, 0);

    // Ownership check: shared-lib is owned by BOTH vps-prod and macbook-dev; billing-api only by vps-prod
    const dashData = await (await fetch(`${baseUrl}/api/runners/dashboard`)).json();
    const runners = dashData.runners.runners;
    const sharedProj = projects.find((p) => p.slug === 'shared-lib');
    const billingProj = projects.find((p) => p.slug === 'billing-api');
    const sharedOwn = computeProjectOwnership(sharedProj, runners);
    const billingOwn = computeProjectOwnership(billingProj, runners);
    assert.equal(sharedOwn.owners.length, 2);
    assert.equal(sharedOwn.routingMode, 'auto_multi');
    assert.equal(billingOwn.owners.length, 1);
    assert.equal(billingOwn.routingMode, 'auto_single');
    assert.equal(billingOwn.effectiveRunnerId, 'vps-prod');

    // Pin shared-lib to macbook-dev and verify HTTP dispatch routes exclusively to macbook-dev
    const patchRes = await fetch(`${baseUrl}/api/projects/shared-lib`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preferred_runner_id: 'macbook-dev' }),
    });
    assert.equal(patchRes.status, 200);

    const itemRes = await fetch(`${baseUrl}/api/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: 'shared-lib', type: 'feature', title: 'Test routing' }),
    });
    const { item } = await itemRes.json();

    const dispRes = await fetch(`${baseUrl}/api/items/${item.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'plan', message: 'Check repo' }),
    });
    assert.equal(dispRes.status, 201);
    const dispData = await dispRes.json();
    assert.equal(dispData.session.target_runner_id, 'macbook-dev');

    // vps-prod tries to claim -> gets null because pinned to macbook-dev
    const vpsClaim = await (
      await fetch(`${baseUrl}/api/runner/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ runnerId: 'vps-prod', projects: ['shared-lib'], harnesses: ['agy'] }),
      })
    ).json();
    assert.equal(vpsClaim.claimed, null);

    // macbook-dev claims -> succeeds!
    const macClaim = await (
      await fetch(`${baseUrl}/api/runner/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          runnerId: 'macbook-dev',
          projects: ['shared-lib'],
          harnesses: ['agy'],
          cwdByProject: { 'shared-lib': laptopShared },
        }),
      })
    ).json();
    assert.ok(macClaim.claimed);
    assert.equal(macClaim.claimed.session.runner_id, 'macbook-dev');

    // Dispatch proposal with explicit targetRunnerId preserves runner routing upon approval
    const propRes = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'dispatch',
        targetItemId: item.id,
        action: 'plan',
        message: 'Run specifically on vps-prod',
        targetRunnerId: 'vps-prod',
      }),
    });
    assert.equal(propRes.status, 201);
    const { proposal } = await propRes.json();
    assert.equal(proposal.payload.target_runner_id, 'vps-prod');

    const appRes = await fetch(`${baseUrl}/api/proposals/${proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(appRes.status, 200);
    const appData = await appRes.json();
    assert.equal(appData.dispatchedSession.target_runner_id, 'vps-prod');
  } finally {
    server.close();
    fs.rmSync(vpsRoot, { recursive: true, force: true });
    fs.rmSync(laptopRoot, { recursive: true, force: true });
  }
});

test('GHCR Docker publish workflow, Dockerfile OCI labels, and docker-compose prebuilt image support are valid', () => {
  const wfPath = path.join(REPO_ROOT, '.github/workflows/docker-publish.yml');
  assert.ok(fs.existsSync(wfPath), 'docker-publish.yml workflow must exist');
  const wf = fs.readFileSync(wfPath, 'utf8');
  assert.match(wf, /REGISTRY:\s*ghcr\.io/);
  assert.match(wf, /packages:\s*write/);
  assert.match(wf, /contents:\s*read/);
  assert.match(wf, /branches:\s*\["v2"\]/);
  assert.match(wf, /tags:\s*\["v\*\.\*\.\*"\]/);
  assert.match(wf, /workflow_dispatch:/);
  assert.match(wf, /linux\/amd64,linux\/arm64/);
  assert.match(wf, /docker\/build-push-action@v6/);

  const dockerfile = fs.readFileSync(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /org\.opencontainers\.image\.source/);

  const compose = fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /image:\s*\$\{HANDOFF_IMAGE:-ghcr\.io\/.+\}/);
  assert.match(compose, /dockerfile:\s*Dockerfile/);
});

test('Multi-runner UI & First-run Onboarding modules render safely, handle states, and stay strictly CSP-compliant', () => {
  const runners = [
    {
      id: 'vps-prod',
      name: 'VPS <script>alert(1)</script>',
      hostname: 'vps-1',
      is_online: true,
      max_concurrency: 2,
      capabilities: {
        projects: ['general', 'app-one', 'shared'],
        projectPaths: { 'app-one': '/srv/code/app-one', shared: '/srv/code/shared' },
        workspaceRoots: ['/srv/code'],
        discoveredRepos: [{ name: 'new-repo', path: '/srv/code/new-repo' }],
      },
    },
    {
      id: 'laptop-1',
      name: 'Laptop',
      hostname: 'macbook',
      is_online: false,
      max_concurrency: 2,
      capabilities: {
        projects: ['general', 'shared'],
        projectPaths: { shared: '/Users/dev/github/shared' },
        workspaceRoots: ['/Users/dev/github'],
        discoveredRepos: [],
      },
    },
  ];
  const projects = [
    { slug: 'general', name: 'General', color: '#6366f1' },
    { slug: 'app-one', name: 'App One', color: '#10b981', preferred_runner_id: '' },
    { slug: 'shared', name: 'Shared Lib', color: '#f59e0b', preferred_runner_id: 'laptop-1' },
  ];

  assert.equal(formatCompactRemote('git@github.com:org/repo.git'), 'github.com/org/repo');
  assert.equal(formatCompactRemote(''), 'local only');

  const ownApp = getProjectRunnerOwnership(projects[1], runners);
  assert.equal(ownApp.routingMode, 'auto_single');
  assert.equal(ownApp.effectiveRunnerId, 'vps-prod');

  const ownShared = getProjectRunnerOwnership(projects[2], runners);
  assert.equal(ownShared.routingMode, 'pinned');
  assert.equal(ownShared.owners.length, 2);

  const catalog = computeDiscoveredReposCatalog({
    runners: [
      {
        ...runners[0],
        capabilities: {
          ...runners[0].capabilities,
          discoveredRepos: [
            {
              name: 'new-repo',
              slug: 'new-repo',
              path: '/srv/code/new-repo',
              remoteUrl: 'https://github.com/acme/new-repo.git',
              defaultBranch: 'main',
              dirty: true,
              dirtyCount: 2,
            },
          ],
        },
      },
    ],
    projects,
  });
  assert.equal(catalog.unmapped.length, 1);

  const discoverHtml = renderDiscoveredReposListHtml({
    unmapped: catalog.unmapped,
    selectedKeys: new Set([catalog.unmapped[0].key]),
  });
  assert.match(discoverHtml, /Import Selected \(1\)/);
  assert.match(discoverHtml, /2 dirty/);
  assert.doesNotMatch(discoverHtml, /<script>/i);
  assert.doesNotMatch(discoverHtml, /\son[a-z]+\s*=/i);

  const ownershipHtml = renderMultiRunnerOwnershipListHtml({ projects, runners });
  assert.match(ownershipHtml, /\/srv\/code\/app-one/);
  assert.match(ownershipHtml, /\/Users\/dev\/github\/shared/);
  assert.match(ownershipHtml, /Pinned → Laptop/);
  assert.match(ownershipHtml, /data-project-preferred-runner="shared"/);
  assert.doesNotMatch(ownershipHtml, /<script>/i);
  assert.doesNotMatch(ownershipHtml, /\son[a-z]+\s*=/i);

  // Unknown/disconnected pinned runner preserves its option in ownership dropdown
  const orphanPinHtml = renderMultiRunnerOwnershipListHtml({
    projects: [{ slug: 'legacy', name: 'Legacy', color: '#6366f1', preferred_runner_id: 'retired-vps' }],
    runners: [],
  });
  assert.match(orphanPinHtml, /value="retired-vps" selected/);

  const sessionBadge = renderRunnerSessionBadgeHtml({ target_runner_id: 'laptop-1' }, runners);
  assert.match(sessionBadge, /→ Laptop/);

  const chatRouting = buildChatRunnerRoutingInfo({ project: projects[2], runners });
  assert.equal(chatRouting.showSelector, true);
  assert.match(chatRouting.hintText, /Project pinned → Laptop/);

  // Runner accordion auto-opens discover when unmapped repos exist
  assert.equal(resolveRunnersAccordionOpen('discover', { hasUnmappedRepos: true }), true);
  assert.equal(resolveRunnersAccordionOpen('discover', { hasUnmappedRepos: false }), false);

  const runnerCardHtml = renderRunnerSummaryRowHtml(runners[0], { isExpanded: true });
  assert.match(runnerCardHtml, /Workspace Roots &amp; Owned Repos/);
  assert.match(runnerCardHtml, /\/srv\/code/);
  assert.doesNotMatch(runnerCardHtml, /<script>/i);

  // Onboarding state transitions
  const freshState = getOnboardingState({ runners: [], projects: [{ slug: 'general' }], items: [] });
  assert.equal(freshState.shouldShow, true);
  assert.equal(freshState.completedSteps, 0);

  const withRunnerState = getOnboardingState({
    runners: [runners[0]],
    projects: [{ slug: 'general' }],
    items: [],
    discoveredUnmapped: catalog.unmapped,
  });
  assert.equal(withRunnerState.shouldShow, true);
  assert.equal(withRunnerState.completedSteps, 1);

  const onboardingHtml = renderOnboardingViewHtml({
    state: withRunnerState,
    discoveredUnmapped: catalog.unmapped,
    selectedImportKeys: new Set([catalog.unmapped[0].key]),
  });
  assert.match(onboardingHtml, /Welcome to Handoff v2/);
  assert.match(onboardingHtml, /data-onboarding-action="pair-runner"/);
  assert.match(onboardingHtml, /Import Selected \(1\)/);
  assert.doesNotMatch(onboardingHtml, /<script>/i);
  assert.doesNotMatch(onboardingHtml, /\son[a-z]+\s*=/i);

  const dismissedState = getOnboardingState({
    runners: [],
    projects: [{ slug: 'general' }],
    items: [],
    dismissed: true,
  });
  assert.equal(dismissedState.shouldShow, false);

  const readyState = getOnboardingState({
    runners: [runners[0]],
    projects,
    items: [{ id: 'FEAT-001' }],
  });
  assert.equal(readyState.shouldShow, false);
});

test('CLI handoff discover --roots --json lists discovered local git repos', async () => {
  const root = makeTempDir('handoff-cli-discover-');
  try {
    await initGitRepo(path.join(root, 'demo-service'), {
      branch: 'main',
      remoteUrl: 'https://github.com/acme/demo-service.git',
      dirty: true,
    });

    const { stdout } = await execFileAsync(
      process.execPath,
      [path.join(REPO_ROOT, 'bin/handoff.js'), 'discover', '--roots', root, '--json'],
      { env: { ...process.env, HANDOFF_CONFIG_PATH: path.join(root, 'cfg.json') } }
    );
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.repos.length, 1);
    assert.equal(parsed.repos[0].name, 'demo-service');
    assert.equal(parsed.repos[0].dirty, true);
    assert.equal(parsed.repos[0].remoteUrl, 'https://github.com/acme/demo-service.git');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

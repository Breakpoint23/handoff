import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { MemoryDbStore as CoreMemoryDbStore } from '../src/core/memory-db-store.js';
import { MemoryDbStore as HelperMemoryDbStore } from './helpers/memory-db-store.js';
import { getConfigPath, TOOL_ROOT } from '../src/core/config.js';
import {
  SANDBOX_DEMO_AUTH,
  assertQaSandboxEnv,
  isolateSandboxEnv,
  startQaSandboxServer,
} from '../src/core/qa/sandbox-entry.js';
import { bootQaSandbox } from '../src/core/qa/sandbox.js';
import { loadQaManifest } from '../src/core/qa/manifest.js';
import {
  compileFunctionalityTree,
  matchDiffPathsToTreeModules,
} from '../src/core/qa/functionality-tree.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SANDBOX_ENTRY_PATH = path.join(REPO_ROOT, 'src/core/qa/sandbox-entry.js');

function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = 'no response';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`);
      if (res.status === 200) return res;
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = err?.message || String(err);
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/api/health (${lastErr})`);
}

test('FEAT-097: pure MemoryDbStore extraction has zero server.js import and preserves helper re-export', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src/core/memory-db-store.js'), 'utf8');
  assert.doesNotMatch(src, /server\.js/);
  assert.doesNotMatch(src, /\bcreateAppServer\b/);
  assert.equal(HelperMemoryDbStore, CoreMemoryDbStore);
});

test('FEAT-097: assertQaSandboxEnv and CLI entrypoint fail closed without HANDOFF_QA_SANDBOX=1 or on non-loopback HOST', () => {
  assert.throws(() => assertQaSandboxEnv({}), /HANDOFF_QA_SANDBOX=1/);
  assert.throws(() => assertQaSandboxEnv({ HANDOFF_QA_SANDBOX: '0' }), /HANDOFF_QA_SANDBOX=1/);
  assert.throws(
    () => assertQaSandboxEnv({ HANDOFF_QA_SANDBOX: '1', HOST: '0.0.0.0' }),
    /non-loopback/i
  );
  assert.throws(
    () => assertQaSandboxEnv({ HANDOFF_QA_SANDBOX: '1', HOST: '192.168.1.50' }),
    /non-loopback/i
  );
  assert.throws(
    () => assertQaSandboxEnv({ HANDOFF_QA_SANDBOX: '1', HOST: '127.0.0.1', PORT: '70000' }),
    /PORT/
  );
  assert.deepEqual(assertQaSandboxEnv({ HANDOFF_QA_SANDBOX: '1', HOST: '[::1]', PORT: '0' }), {
    host: '::1',
    port: 0,
  });

  const noFlagRes = spawnSync(process.execPath, [SANDBOX_ENTRY_PATH], {
    cwd: REPO_ROOT,
    env: { PATH: process.env.PATH, HOST: '127.0.0.1', PORT: '0' },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.notEqual(noFlagRes.status, 0);
  assert.match(noFlagRes.stderr, /HANDOFF_QA_SANDBOX=1/);

  const nonLoopbackRes = spawnSync(process.execPath, [SANDBOX_ENTRY_PATH], {
    cwd: REPO_ROOT,
    env: {
      PATH: process.env.PATH,
      HANDOFF_QA_SANDBOX: '1',
      HOST: '0.0.0.0',
      PORT: '0',
    },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.notEqual(nonLoopbackRes.status, 0);
  assert.match(nonLoopbackRes.stderr, /non-loopback/i);
});

test('FEAT-097: isolateSandboxEnv and in-process startQaSandboxServer isolate config path and restore process.env', async () => {
  const tempTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-qa-iso-unit-'));
  try {
    const syntheticEnv = {
      HANDOFF_QA_SANDBOX: '1',
      DATABASE_URL: 'postgres://user:pass@localhost/prod',
      HANDOFF_RUNNER_TOKEN: 'real-host-runner-token',
      HANDOFF_PROFILE: 'hardened',
    };
    const { configPath } = isolateSandboxEnv(syntheticEnv, { tmpDir: tempTmp });
    assert.equal(syntheticEnv.DATABASE_URL, undefined);
    assert.equal(syntheticEnv.HANDOFF_RUNNER_TOKEN, undefined);
    assert.equal(syntheticEnv.HANDOFF_PROFILE, undefined);
    assert.equal(syntheticEnv.HANDOFF_QA_SANDBOX, '1');
    assert.equal(syntheticEnv.HANDOFF_CONFIG_PATH, configPath);
    assert.ok(configPath.startsWith(tempTmp + path.sep));
    assert.equal(fs.existsSync(configPath), false);

    // Verify in-process server isolates process.env while running and restores on close
    const prevConfigPath = process.env.HANDOFF_CONFIG_PATH;
    const prevQaFlag = process.env.HANDOFF_QA_SANDBOX;
    const started = await startQaSandboxServer({
      env: {
        HANDOFF_QA_SANDBOX: '1',
        HOST: '127.0.0.1',
        PORT: '0',
        TMPDIR: tempTmp,
      },
    });
    try {
      const activeCfgPath = getConfigPath();
      assert.equal(activeCfgPath, started.configPath);
      assert.notEqual(activeCfgPath, path.join(TOOL_ROOT, '.handoff-config.json'));
      const healthRes = await fetch(`${started.baseUrl}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = await healthRes.json();
      assert.equal(health.ok, true);
      assert.equal(health.authEnabled, true);
    } finally {
      await new Promise((resolve) => started.server.close(resolve));
    }
    assert.equal(process.env.HANDOFF_CONFIG_PATH, prevConfigPath);
    assert.equal(process.env.HANDOFF_QA_SANDBOX, prevQaFlag);
  } finally {
    fs.rmSync(tempTmp, { recursive: true, force: true });
  }
});

test('FEAT-097: sandbox-entry completely ignores a decoy .handoff-config.json with sentinel secrets', async () => {
  const decoyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-qa-decoy-'));
  const decoyTmp = path.join(decoyDir, 'tmp');
  fs.mkdirSync(decoyTmp, { recursive: true });

  const sentinelToken = 'sentinel-decoy-runner-token-must-never-work';
  const sentinelSecret = 'sentinel-decoy-session-secret-0123456789abcdef';
  const decoyConfigPath = path.join(decoyDir, '.handoff-config.json');
  fs.writeFileSync(
    decoyConfigPath,
    JSON.stringify({
      profile: 'hardened',
      databaseUrl: 'postgres://sentinel:secret@127.0.0.1:5432/sentinel',
      runnerToken: sentinelToken,
      auth: {
        username: 'sentinel-admin',
        password: 'sentinel-password',
        sessionSecret: sentinelSecret,
        requireCsrfHeaders: true,
      },
    }),
    'utf8'
  );

  const port = await allocateLoopbackPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SANDBOX_ENTRY_PATH], {
    cwd: decoyDir,
    env: {
      PATH: process.env.PATH,
      HANDOFF_QA_SANDBOX: '1',
      HOST: '127.0.0.1',
      PORT: String(port),
      TMPDIR: decoyTmp,
      // Explicitly inject hostile config & env pointers that must be stripped before createAppServer()
      HANDOFF_CONFIG_PATH: decoyConfigPath,
      HANDOFF_PROFILE: 'hardened',
      HANDOFF_RUNNER_TOKEN: sentinelToken,
      DATABASE_URL: 'postgres://sentinel:secret@127.0.0.1:5432/sentinel',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const healthRes = await waitForHealth(baseUrl);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.authEnabled, true);

    // Decoy sentinel runner token MUST be rejected
    const badRunnerRes = await fetch(`${baseUrl}/api/runner/ping`, {
      headers: { Authorization: `Bearer ${sentinelToken}` },
    });
    assert.equal(badRunnerRes.status, 401);

    // Synthetic demo runner token MUST succeed
    const goodRunnerRes = await fetch(`${baseUrl}/api/runner/ping`, {
      headers: { Authorization: `Bearer ${SANDBOX_DEMO_AUTH.runnerToken}` },
    });
    assert.equal(goodRunnerRes.status, 200);

    // Decoy credentials MUST fail; synthetic demo credentials MUST succeed
    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'sentinel-admin', password: 'sentinel-password' }),
    });
    assert.equal(badLogin.status, 401);

    const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: SANDBOX_DEMO_AUTH.username,
        password: SANDBOX_DEMO_AUTH.password,
      }),
    });
    assert.equal(goodLogin.status, 200);
    const setCookie = goodLogin.headers.get('set-cookie') || '';
    assert.match(setCookie, /HttpOnly/i);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 2000);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
    fs.rmSync(decoyDir, { recursive: true, force: true });
  }
});

test('FEAT-097: bootQaSandbox boots Handoff v2 .handoff/qa.json end-to-end with synthetic auth & operator/runner boundaries', async () => {
  const sandbox = await bootQaSandbox({
    repoRoot: REPO_ROOT,
    ttlMs: 30_000,
    readinessTimeoutMs: 10_000,
    hostEnv: {
      PATH: process.env.PATH,
      LANG: process.env.LANG || 'C.UTF-8',
      TZ: 'UTC',
    },
  });

  try {
    // 1. Readiness & health
    const healthRes = await fetch(`${sandbox.url}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.authEnabled, true);
    assert.equal(health.authenticated, false);

    // 2. Public /api/auth/me reports unauthenticated state; protected routes return 401 AUTH_REQUIRED
    const authMeUnauthRes = await fetch(`${sandbox.url}/api/auth/me`);
    assert.equal(authMeUnauthRes.status, 200);
    const authMeUnauth = await authMeUnauthRes.json();
    assert.equal(authMeUnauth.authEnabled, true);
    assert.equal(authMeUnauth.authenticated, false);
    assert.equal(authMeUnauth.username, null);

    const unauthRes = await fetch(`${sandbox.url}/api/bootstrap`);
    assert.equal(unauthRes.status, 401);
    const unauth2faRes = await fetch(`${sandbox.url}/api/auth/2fa/status`);
    assert.equal(unauth2faRes.status, 401);
    const unauth2faBody = await unauth2faRes.json();
    assert.equal(unauth2faBody.code, 'AUTH_REQUIRED');

    // 3. Synthetic demo login issues HttpOnly session cookie
    const loginRes = await fetch(`${sandbox.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: SANDBOX_DEMO_AUTH.username,
        password: SANDBOX_DEMO_AUTH.password,
      }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie') || '';
    assert.match(setCookie, /handoff_session=/);
    assert.match(setCookie, /HttpOnly/i);
    const cookieHeader = setCookie.split(';')[0];

    // 4. Authenticated operator sees seeded fixtures in /api/bootstrap and /api/qa/overview
    const bootRes = await fetch(`${sandbox.url}/api/bootstrap`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(bootRes.status, 200);
    const bootData = await bootRes.json();
    assert.ok(bootData.projects.some((p) => p.slug === 'demo-app'));
    assert.ok(bootData.items.some((i) => i.project === 'demo-app'));
    assert.ok(bootData.proposalsCount >= 1);

    const proposalsRes = await fetch(`${sandbox.url}/api/proposals?status=pending`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(proposalsRes.status, 200);
    const proposalsData = await proposalsRes.json();
    assert.ok(Array.isArray(proposalsData.proposals) && proposalsData.proposals.length >= 1);

    const qaRes = await fetch(`${sandbox.url}/api/qa/overview`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(qaRes.status, 200);
    const qaData = await qaRes.json();
    assert.equal(qaData.ok, true);
    assert.ok(qaData.projects.some((p) => p.project?.slug === 'demo-app'));

    // Unknown item chat returns 404 (matching .handoff/qa.json contract)
    const missingChatRes = await fetch(`${sandbox.url}/api/items/DOES-NOT-EXIST/chat`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(missingChatRes.status, 404);

    // 5. Config endpoint redacts secrets
    const cfgRes = await fetch(`${sandbox.url}/api/config`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(cfgRes.status, 200);
    const cfgText = await cfgRes.text();
    assert.ok(!cfgText.includes(SANDBOX_DEMO_AUTH.password));
    assert.ok(!cfgText.includes(SANDBOX_DEMO_AUTH.sessionSecret));
    assert.ok(!cfgText.includes(SANDBOX_DEMO_AUTH.runnerToken));

    // 6. Operator-vs-runner-token separation
    const runnerPingRes = await fetch(`${sandbox.url}/api/runner/ping`, {
      headers: { Authorization: `Bearer ${SANDBOX_DEMO_AUTH.runnerToken}` },
    });
    assert.equal(runnerPingRes.status, 200);

    const runnerOnQaRes = await fetch(`${sandbox.url}/api/qa/overview`, {
      headers: { Authorization: `Bearer ${SANDBOX_DEMO_AUTH.runnerToken}` },
    });
    assert.equal(runnerOnQaRes.status, 403);

    const runnerOnDismissRes = await fetch(`${sandbox.url}/api/proposals/dismiss-stale`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SANDBOX_DEMO_AUTH.runnerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({}),
    });
    assert.equal(runnerOnDismissRes.status, 403);

    // 7. Repo discovery & import contract parity (FEAT-098)
    const discoveredRes = await fetch(`${sandbox.url}/api/repos/discovered`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(discoveredRes.status, 200);
    const discoveredData = await discoveredRes.json();
    assert.ok(Array.isArray(discoveredData.repos));

    const runnerOnImportRes = await fetch(`${sandbox.url}/api/repos/import`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SANDBOX_DEMO_AUTH.runnerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ repos: [] }),
    });
    assert.equal(runnerOnImportRes.status, 403);

    const emptyImportRes = await fetch(`${sandbox.url}/api/repos/import`, {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ repos: [] }),
    });
    assert.equal(emptyImportRes.status, 400);

    // 8. Runner pairing contract parity (FEAT-098)
    const pairingListRes = await fetch(`${sandbox.url}/api/pairing-tokens`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(pairingListRes.status, 200);
    const pairingListData = await pairingListRes.json();
    assert.ok(Array.isArray(pairingListData.tokens));

    const pairingMintRes = await fetch(`${sandbox.url}/api/pairing-tokens`, {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ label: 'qa-sandbox-check' }),
    });
    assert.equal(pairingMintRes.status, 201);
    const pairingMintData = await pairingMintRes.json();
    assert.ok(typeof pairingMintData.token === 'string' && pairingMintData.token.length > 0);
    assert.ok(pairingMintData.pairing?.id);

    const runnerOnPairingRes = await fetch(`${sandbox.url}/api/pairing-tokens`, {
      headers: { Authorization: `Bearer ${SANDBOX_DEMO_AUTH.runnerToken}` },
    });
    assert.equal(runnerOnPairingRes.status, 403);

    const missingExchangeRes = await fetch(`${sandbox.url}/api/pairing-tokens/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(missingExchangeRes.status, 400);
    const missingExchangeData = await missingExchangeRes.json();
    assert.equal(missingExchangeData.code, 'PAIRING_TOKEN_REQUIRED');

    const invalidExchangeRes = await fetch(`${sandbox.url}/api/pairing-tokens/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'hpt_invalid_qa_sandbox_token' }),
    });
    assert.equal(invalidExchangeRes.status, 401);
    const invalidExchangeData = await invalidExchangeRes.json();
    assert.equal(invalidExchangeData.code, 'PAIRING_TOKEN_INVALID');

    // 9. Harnesses, quota, usage & settings policy contract parity (FEAT-100)
    const harnessesRes = await fetch(`${sandbox.url}/api/harnesses`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(harnessesRes.status, 200);
    const harnessesData = await harnessesRes.json();
    assert.ok(harnessesData.harnessSettings);
    assert.ok(harnessesData.modelSettings);

    const quotaRes = await fetch(`${sandbox.url}/api/quota`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(quotaRes.status, 200);
    const quotaData = await quotaRes.json();
    assert.ok(quotaData.harnessSettings);

    const usageRes = await fetch(`${sandbox.url}/api/usage/summary`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(usageRes.status, 200);

    for (const settingsPath of [
      '/api/settings/models',
      '/api/settings/harness',
      '/api/settings/agent-policy',
    ]) {
      const getSettingsRes = await fetch(`${sandbox.url}${settingsPath}`, {
        headers: { Cookie: cookieHeader },
      });
      assert.equal(getSettingsRes.status, 200, `Expected 200 on GET ${settingsPath}`);

      const runnerPutRes = await fetch(`${sandbox.url}${settingsPath}`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${SANDBOX_DEMO_AUTH.runnerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      assert.equal(runnerPutRes.status, 403, `Expected 403 for runner Bearer on PUT ${settingsPath}`);
    }

    // 10. Project agent, sessions, item creation guardrails & chat SSE boundaries (FEAT-100)
    const projectAgentRes = await fetch(`${sandbox.url}/api/projects/demo-app/agent`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(projectAgentRes.status, 200);
    const projectAgentData = await projectAgentRes.json();
    assert.equal(projectAgentData.item?.id, 'AGENT-DEMO-APP');
    assert.equal(projectAgentData.item?.type, 'agent');

    const sessionsRes = await fetch(`${sandbox.url}/api/sessions`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(sessionsRes.status, 200);
    const sessionsData = await sessionsRes.json();
    assert.ok(Array.isArray(sessionsData.sessions));

    const runnerCreateItemRes = await fetch(`${sandbox.url}/api/items`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SANDBOX_DEMO_AUTH.runnerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ project: 'demo-app', title: 'Should fail for runner token' }),
    });
    assert.equal(runnerCreateItemRes.status, 403);

    const multiStreamNoIdsRes = await fetch(`${sandbox.url}/api/items/stream`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(multiStreamNoIdsRes.status, 400);

    const demoItemId = bootData.items[0].id;
    const runnerChatPrefsRes = await fetch(
      `${sandbox.url}/api/items/${encodeURIComponent(demoItemId)}/chat-preferences`,
      {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${SANDBOX_DEMO_AUTH.runnerToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ harness: 'codex' }),
      }
    );
    assert.equal(runnerChatPrefsRes.status, 403);
  } finally {
    await sandbox.teardown();
  }
  assert.equal(fs.existsSync(sandbox.tempDir), false);
});

test('FEAT-097: Handoff v2 .handoff/qa.json validates as schema v2 with zero dangling codePaths', () => {
  const loaded = loadQaManifest(REPO_ROOT, { checkFilesExist: true });
  assert.equal(loaded.exists, true);
  assert.equal(loaded.ok, true, `Manifest errors: ${(loaded.errors || []).join('; ')}`);
  assert.equal(loaded.manifest.schemaVersion, 2);
  assert.equal(loaded.manifest.runtime.adapter, 'node-http');
  assert.equal(loaded.manifest.runtime.entry, 'src/core/qa/sandbox-entry.js');

  const compiled = compileFunctionalityTree(loaded.manifest, {
    repoRoot: REPO_ROOT,
    verifyCodePaths: true,
  });
  assert.equal(compiled.synthesized, false);
  assert.deepEqual(compiled.danglingCodePaths, []);
  assert.equal(compiled.counts.modules, 9);
  const moduleIds = compiled.modules.map((m) => m.id);
  for (const expectedId of [
    'auth-2fa',
    'board-proposals',
    'harnesses-settings',
    'chat-sse',
    'runners-activity',
    'web-terminal',
    'security-hardening',
    'agent-bus',
    'qa-workbench',
  ]) {
    assert.ok(moduleIds.includes(expectedId), `Expected module "${expectedId}" in .handoff/qa.json`);
  }

  const boardModule = compiled.modules.find((m) => m.id === 'board-proposals');
  assert.ok(boardModule.features.some((f) => f.id === 'project-item-lifecycle'));
  assert.ok(boardModule.features.some((f) => f.id === 'repo-discovery-import'));
  assert.ok(boardModule.codePaths.includes('public/index.html'));
  assert.ok(boardModule.codePaths.includes('src/routes/repos.js'));
  assert.ok(boardModule.codePaths.includes('src/db'));

  const harnessesModule = compiled.modules.find((m) => m.id === 'harnesses-settings');
  assert.ok(harnessesModule.features.some((f) => f.id === 'harnesses-and-quota'));
  assert.ok(harnessesModule.features.some((f) => f.id === 'settings-policy-controls'));
  assert.ok(harnessesModule.codePaths.includes('src/core/harnesses'));
  assert.ok(harnessesModule.codePaths.includes('src/core/quota.js'));
  assert.ok(harnessesModule.codePaths.includes('src/core/model-policy.js'));

  const runnersModule = compiled.modules.find((m) => m.id === 'runners-activity');
  assert.ok(runnersModule.features.some((f) => f.id === 'runner-pairing'));
  assert.ok(runnersModule.codePaths.includes('src/routes/pairing.js'));
  assert.ok(runnersModule.codePaths.includes('bin/handoff.js'));

  const qaModule = compiled.modules.find((m) => m.id === 'qa-workbench');
  assert.ok(qaModule.codePaths.includes('src/core/qa/tree-discovery.js'));
  assert.ok(qaModule.codePaths.includes('src/core/qa/qa-db-store.js'));
  assert.ok(qaModule.codePaths.includes('src/core/qa/plugins'));

  // FEAT-100: Deterministic TIA mapping across newly reconciled source, UI, and CLI paths
  const representativePaths = [
    ['src/core/qr-svg.js', 'auth-2fa'],
    ['src/db/migrate.js', 'board-proposals'],
    ['src/core/project-agent.js', 'board-proposals'],
    ['public/js/modules/themes.js', 'board-proposals'],
    ['public/vendor/mermaid/mermaid.esm.min.mjs', 'board-proposals'],
    ['src/core/harnesses/catalog.js', 'harnesses-settings'],
    ['src/core/quota.js', 'harnesses-settings'],
    ['public/js/modules/harness-picker.js', 'harnesses-settings'],
    ['public/js/modules/chat-pane.js', 'chat-sse'],
    ['src/core/acp-client.js', 'runners-activity'],
    ['bin/handoff.js', 'runners-activity'],
    ['src/core/pty-bridge.js', 'web-terminal'],
    ['public/vendor/xterm.mjs', 'web-terminal'],
    ['src/core/permissions/shell-parser.js', 'security-hardening'],
    ['src/core/mcp-server.js', 'agent-bus'],
    ['bin/handoff-mcp.js', 'agent-bus'],
    ['src/core/qa/plugins/http-fuzzer.js', 'qa-workbench'],
    ['bin/handoff-qa-mcp.js', 'qa-workbench'],
  ];
  const tia = matchDiffPathsToTreeModules(
    loaded.manifest.tree,
    representativePaths.map(([filePath]) => filePath)
  );
  assert.deepEqual(tia.unmatchedPaths, []);
  for (const [filePath, expectedModuleId] of representativePaths) {
    assert.ok(
      (tia.changedPathsByModule[expectedModuleId] || []).includes(filePath),
      `Expected TIA to map "${filePath}" to module "${expectedModuleId}"`
    );
  }
});

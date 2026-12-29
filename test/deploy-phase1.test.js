import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { DbStore } from '../src/core/db-store.js';
import { hashPassword } from '../src/core/auth.js';
import {
  PAIRING_TOKEN_PREFIX,
  generatePairingToken,
  hashPairingToken,
  buildPairingCommands,
  renderRunnerInstallScript,
  shellSingleQuote,
} from '../src/core/pairing.js';
import {
  renderEnvFile,
  renderCaddyfile,
  renderCaddyComposeOverlay,
  renderTailscaleComposeOverlay,
  renderSystemdUnit,
  runSetupWizard,
  runPairCommand,
} from '../src/core/setup-wizard.js';
import { runDoctor, formatDoctorReport } from '../src/core/doctor.js';
import {
  renderPairingResultHtml,
  renderPairingTokensListHtml,
  formatExpiresIn,
} from '../public/js/modules/runner-pairing.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'handoff-feat020-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function loginCookie(baseUrl, { username = 'admin', password }) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200);
  const rawCookie = res.headers.get('set-cookie') || '';
  return rawCookie.split(';')[0];
}

test('Migration 006_runner_pairing_tokens.sql is idempotent and defines pairing schema', () => {
  const sql = fs.readFileSync(
    path.join(REPO_ROOT, 'src/db/migrations/006_runner_pairing_tokens.sql'),
    'utf8'
  );
  assert.match(sql, /CREATE TABLE IF NOT EXISTS runner_pairing_tokens/i);
  assert.match(sql, /token_hash TEXT NOT NULL UNIQUE/i);
  assert.match(sql, /expires_at TIMESTAMPTZ NOT NULL/i);
  assert.match(sql, /used_at TIMESTAMPTZ/i);
  assert.match(sql, /revoked_at TIMESTAMPTZ/i);
  assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_runner_pairing_tokens_created/i);
});

test('DbStore and MemoryDbStore maintain parity for runner pairing token lifecycle', async () => {
  const calls = [];
  const fakePool = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (/INSERT INTO runner_pairing_tokens/i.test(sql)) {
        return {
          rows: [
            {
              id: params[0],
              token_hash: params[1],
              token_prefix: params[2],
              label: params[3],
              created_by: params[4],
              created_at: new Date('2026-12-16T12:00:00Z'),
              expires_at: new Date(params[6]),
              used_at: null,
              revoked_at: null,
              redeemed_by_runner_id: '',
              redeemed_by_name: '',
              redeemed_ip: '',
            },
          ],
        };
      }
      if (/SELECT \*[\s\S]*FROM runner_pairing_tokens/i.test(sql)) {
        return {
          rows: [
            {
              id: 'pt-1',
              token_hash: 'secret-hash-must-not-leak',
              token_prefix: 'hpt_12345678',
              label: 'vps-a',
              created_by: 'admin',
              created_at: new Date('2026-12-16T12:00:00Z'),
              expires_at: new Date('2026-12-16T12:15:00Z'),
              used_at: null,
              revoked_at: null,
              redeemed_by_runner_id: '',
              redeemed_by_name: '',
              redeemed_ip: '',
            },
          ],
        };
      }
      if (/UPDATE runner_pairing_tokens[\s\S]*SET used_at/i.test(sql)) {
        return {
          rows: [
            {
              id: 'pt-1',
              token_hash: params[0],
              token_prefix: 'hpt_12345678',
              label: 'vps-a',
              created_by: 'admin',
              created_at: new Date('2026-12-16T12:00:00Z'),
              expires_at: new Date('2026-12-16T12:15:00Z'),
              used_at: new Date('2026-12-16T12:05:00Z'),
              revoked_at: null,
              redeemed_by_runner_id: params[1],
              redeemed_by_name: params[2],
              redeemed_ip: params[3],
            },
          ],
        };
      }
      if (/UPDATE runner_pairing_tokens[\s\S]*SET revoked_at/i.test(sql)) {
        return {
          rows: [
            {
              id: params[0],
              token_hash: 'secret-hash-must-not-leak',
              token_prefix: 'hpt_12345678',
              label: 'vps-a',
              created_by: 'admin',
              created_at: new Date('2026-12-16T12:00:00Z'),
              expires_at: new Date('2026-12-16T12:15:00Z'),
              used_at: null,
              revoked_at: new Date('2026-12-16T12:04:00Z'),
              redeemed_by_runner_id: '',
              redeemed_by_name: '',
              redeemed_ip: '',
            },
          ],
        };
      }
      return { rows: [] };
    },
  };

  const dbStore = new DbStore(fakePool);
  const created = await dbStore.createRunnerPairingToken({
    id: 'pt-1',
    tokenHash: 'abc123hash',
    tokenPrefix: 'hpt_12345678',
    label: 'vps-a',
    createdBy: 'admin',
    expiresAt: '2026-12-16T12:15:00.000Z',
  });
  assert.equal(created.id, 'pt-1');
  assert.equal(created.token_hash, undefined);

  const listed = await dbStore.listRunnerPairingTokens({ limit: 10 });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].token_hash, undefined);

  const consumed = await dbStore.consumeRunnerPairingToken('abc123hash', {
    runnerId: 'runner-1',
    runnerName: 'VPS Alpha',
    ip: '10.0.0.5',
    now: '2026-12-16T12:05:00.000Z',
  });
  assert.equal(consumed.redeemed_by_runner_id, 'runner-1');
  assert.equal(consumed.token_hash, undefined);
  assert.match(calls[2].sql, /used_at IS NULL[\s\S]*revoked_at IS NULL[\s\S]*expires_at >/i);

  const revoked = await dbStore.revokeRunnerPairingToken('pt-1', {
    now: '2026-12-16T12:04:00.000Z',
  });
  assert.ok(revoked.revoked_at);

  // Mirror checks in MemoryDbStore
  const mem = new MemoryDbStore();
  const { token, tokenHash, tokenPrefix } = generatePairingToken();
  assert.ok(token.startsWith(PAIRING_TOKEN_PREFIX));
  assert.equal(hashPairingToken(token), tokenHash);

  const mCreated = await mem.createRunnerPairingToken({
    id: 'm-1',
    tokenHash,
    tokenPrefix,
    label: 'mem-vps',
    createdBy: 'admin',
    createdAt: '2026-12-16T12:00:00.000Z',
    expiresAt: '2026-12-16T12:15:00.000Z',
  });
  assert.equal(mCreated.token_hash, undefined);

  // Expired attempt fails
  const expiredTry = await mem.consumeRunnerPairingToken(tokenHash, {
    runnerId: 'r-late',
    now: '2026-12-16T12:20:00.000Z',
  });
  assert.equal(expiredTry, null);

  // Valid consume succeeds once, replay fails
  const validTry = await mem.consumeRunnerPairingToken(tokenHash, {
    runnerId: 'r-1',
    runnerName: 'Runner 1',
    ip: '127.0.0.1',
    now: '2026-12-16T12:05:00.000Z',
  });
  assert.ok(validTry);
  assert.equal(validTry.redeemed_by_name, 'Runner 1');

  const replayTry = await mem.consumeRunnerPairingToken(tokenHash, {
    runnerId: 'r-2',
    now: '2026-12-16T12:06:00.000Z',
  });
  assert.equal(replayTry, null);

  // Revoke blocks consumption
  const gen2 = generatePairingToken();
  await mem.createRunnerPairingToken({
    id: 'm-2',
    tokenHash: gen2.tokenHash,
    tokenPrefix: gen2.tokenPrefix,
    label: 'revoked-vps',
    createdAt: '2026-12-16T12:00:00.000Z',
    expiresAt: '2026-12-16T12:15:00.000Z',
  });
  const mRevoked = await mem.revokeRunnerPairingToken('m-2', { now: '2026-12-16T12:01:00.000Z' });
  assert.ok(mRevoked?.revoked_at);
  assert.equal(
    await mem.consumeRunnerPairingToken(gen2.tokenHash, { now: '2026-12-16T12:02:00.000Z' }),
    null
  );
});

test('Pairing HTTP API enforces auth, single-use exchange, revocation, install.sh, and rate limiting', async () => {
  let fakeNow = Date.parse('2026-12-16T12:00:00.000Z');
  const store = new MemoryDbStore();
  const adminPassword = 'StrongPassword123!';
  const runnerToken = 'super-secret-runner-token-xyz';
  const { server, baseUrl } = await startTestServer(
    store,
    {
      runnerToken,
      auth: {
        username: 'admin',
        passwordHash: hashPassword(adminPassword),
        sessionSecret: 'a'.repeat(64),
      },
    },
    { nowFn: () => fakeNow }
  );

  try {
    // 1. Public install.sh script is served cleanly without auth
    const scriptRes = await fetch(`${baseUrl}/api/pairing/install.sh`);
    assert.equal(scriptRes.status, 200);
    assert.match(scriptRes.headers.get('content-type') || '', /shellscript/i);
    const scriptText = await scriptRes.text();
    assert.match(scriptText, /#!\/usr\/bin\/env bash/);
    assert.match(scriptText, /NODE_MAJOR.*22/);
    assert.match(scriptText, /pair/);

    // 2. Protected routes reject anonymous (401) and runner Bearer token (403)
    const anonRes = await fetch(`${baseUrl}/api/pairing-tokens`, { method: 'POST', body: '{}' });
    assert.equal(anonRes.status, 401);

    const runnerScopeRes = await fetch(`${baseUrl}/api/pairing-tokens`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${runnerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ label: 'sneaky' }),
    });
    assert.equal(runnerScopeRes.status, 403);

    // 3. Authenticated operator mints a pairing token
    const cookie = await loginCookie(baseUrl, { password: adminPassword });
    const createRes = await fetch(`${baseUrl}/api/pairing-tokens`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: "prod's vps", ttlMinutes: 15, installService: true }),
    });
    assert.equal(createRes.status, 201);
    const created = await createRes.json();
    assert.ok(created.token.startsWith(PAIRING_TOKEN_PREFIX));
    assert.equal(created.ttlMinutes, 15);
    assert.equal(created.pairing.status, 'active');
    assert.equal(created.pairing.token_hash, undefined);
    assert.match(created.commands.oneLineInstall, /curl -fsSL/);
    assert.match(created.commands.oneLineInstall, /\/api\/pairing\/install\.sh/);
    assert.match(created.commands.oneLineInstall, /prod'\\''s vps/); // Safe shell single-quoting

    // 4. List tokens never exposes raw token or hash
    const listRes = await fetch(`${baseUrl}/api/pairing-tokens`, { headers: { Cookie: cookie } });
    assert.equal(listRes.status, 200);
    const listData = await listRes.json();
    assert.equal(listData.tokens.length, 1);
    assert.equal(listData.tokens[0].token, undefined);
    assert.equal(listData.tokens[0].token_hash, undefined);

    // 5. Public exchange succeeds ONCE and returns runnerToken
    const exchRes = await fetch(`${baseUrl}/api/pairing-tokens/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: created.token, runnerId: 'vps-01', runnerName: 'Prod VPS' }),
    });
    assert.equal(exchRes.status, 200);
    const exchData = await exchRes.json();
    assert.equal(exchData.ok, true);
    assert.equal(exchData.runnerToken, runnerToken);
    assert.equal(exchData.openMode, false);

    // 5b. Malformed JSON on public exchange returns 400 (not 500)
    const badJsonRes = await fetch(`${baseUrl}/api/pairing-tokens/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not-valid-json',
    });
    assert.equal(badJsonRes.status, 400);

    // 6. Replay fails immediately with 401
    const replayRes = await fetch(`${baseUrl}/api/pairing-tokens/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: created.token, runnerId: 'attacker' }),
    });
    assert.equal(replayRes.status, 401);

    // 7. Revoke an unused token -> exchange fails
    const create2 = await fetch(`${baseUrl}/api/pairing-tokens`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'to-revoke', ttlMinutes: 10 }),
    });
    const created2 = await create2.json();
    const revRes = await fetch(`${baseUrl}/api/pairing-tokens/${created2.pairing.id}/revoke`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-Handoff-CSRF': '1' },
    });
    assert.equal(revRes.status, 200);
    const revExch = await fetch(`${baseUrl}/api/pairing-tokens/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: created2.token }),
    });
    assert.equal(revExch.status, 401);

    // 8. Expiry check
    const create3 = await fetch(`${baseUrl}/api/pairing-tokens`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'short', ttlMinutes: 5 }),
    });
    const created3 = await create3.json();
    fakeNow += 6 * 60_000;
    const expExch = await fetch(`${baseUrl}/api/pairing-tokens/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: created3.token }),
    });
    assert.equal(expExch.status, 401);

    // 9. Rate limiter triggers 429 after repeated invalid attempts
    let saw429 = false;
    for (let i = 0; i < 12; i++) {
      const r = await fetch(`${baseUrl}/api/pairing-tokens/exchange`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: `hpt_invalid_${i}` }),
      });
      if (r.status === 429) {
        saw429 = true;
        break;
      }
    }
    assert.equal(saw429, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Setup wizard generates strong secrets, Caddy/Tailscale overlays, and pairs runners end-to-end', async () => {
  // Pure template assertions
  const envOut = renderEnvFile({
    postgresPassword: 'pg$strong#password 123',
    authUser: 'admin',
    authPasswordHash: 'scrypt$salt123$hash456',
    sessionSecret: 's'.repeat(64),
    runnerToken: 'r'.repeat(64),
    port: 3456,
    domain: 'handoff.example.com',
    runnerName: 'My VPS #1',
  });
  assert.match(envOut, /POSTGRES_PASSWORD='pg\$strong#password 123'/);
  assert.match(envOut, /HANDOFF_RUNNER_NAME='My VPS #1'/);
  assert.match(envOut, /HANDOFF_AUTH_PASSWORD_HASH='scrypt\$salt123\$hash456'/);
  assert.match(envOut, /HANDOFF_SESSION_SECRET=s{64}/);
  assert.match(envOut, /HANDOFF_RUNNER_TOKEN=r{64}/);

  const caddyfile = renderCaddyfile({ domain: 'https://Handoff.Example.com/' });
  assert.match(caddyfile, /^# Generated[\s\S]*handoff\.example\.com \{/m);
  assert.match(caddyfile, /flush_interval -1/);
  assert.throws(() => renderCaddyfile({ domain: 'bad domain { inject }' }), /Invalid domain/i);
  assert.match(renderCaddyComposeOverlay(), /caddy:2-alpine/);
  assert.match(renderTailscaleComposeOverlay({ port: 4000 }), /\$\{HANDOFF_PORT:-4000\}:3456/);
  assert.match(renderSystemdUnit({ toolRoot: '/opt/handoff', concurrency: 3 }), /--concurrency 3/);
  assert.equal(shellSingleQuote("a'b"), "'a'\\''b'");

  // All-in-One Caddy mode in isolated temp directory
  const tmpRoot = makeTempDir('handoff-setup-caddy-');
  const tmpHome = makeTempDir('handoff-home-');
  let savedLocalCfg = null;
  const mockExec = async (cmd, args) => {
    if (cmd === 'codex' && args[0] === '--version') return { code: 0, stdout: 'codex-cli 0.30.0', stderr: '' };
    if (cmd === 'claude' && args[0] === '--version') return { code: 0, stdout: '1.0.50 (Claude Code)', stderr: '' };
    return { code: 1, stdout: '', stderr: 'not found' };
  };

  try {
    const caddyRes = await runSetupWizard({
      flags: {
        mode: 'all-in-one',
        tls: 'caddy',
        domain: 'handoff.myvps.dev',
        'non-interactive': true,
      },
      interactive: false,
      toolRoot: tmpRoot,
      homeDir: tmpHome,
      execFn: mockExec,
      env: { OPENAI_API_KEY: 'sk-test', ANTHROPIC_API_KEY: 'sk-ant-test' },
      loadConfigFn: () => ({ runner: { harness: 'agy', harnesses: {} }, auth: {} }),
      saveConfigFn: (patch) => {
        savedLocalCfg = { serverUrl: patch.serverUrl, runnerToken: patch.runnerToken, runner: patch.runner, projectsDir: patch.projectsDir };
        return savedLocalCfg;
      },
      syncSkillsFn: async () => ({ installed: [{ harness: 'claude' }, { harness: 'codex' }], agentsMd: [], errors: [] }),
    });

    assert.equal(caddyRes.ok, true);
    assert.equal(caddyRes.mode, 'all-in-one');
    assert.equal(caddyRes.tlsMode, 'caddy');
    assert.equal(caddyRes.serverUrl, 'https://handoff.myvps.dev');
    assert.ok(caddyRes.generatedAdminPassword.length >= 16);
    assert.ok(fs.existsSync(path.join(tmpRoot, '.env')));
    assert.ok(fs.existsSync(path.join(tmpRoot, 'Caddyfile')));
    assert.ok(fs.existsSync(path.join(tmpRoot, 'docker-compose.caddy.yml')));
    const envText = fs.readFileSync(path.join(tmpRoot, '.env'), 'utf8');
    assert.match(envText, /POSTGRES_PASSWORD=[A-Za-z0-9_-]{20,}/);
    assert.match(envText, /HANDOFF_SESSION_SECRET=[a-f0-9]{64}/);
    assert.match(envText, /HANDOFF_RUNNER_TOKEN=[a-f0-9]{64}/);
    assert.match(envText, /HANDOFF_AUTH_PASSWORD_HASH='scrypt\$/);
    assert.ok(caddyRes.detectedHarnesses.includes('codex'));
    assert.ok(caddyRes.detectedHarnesses.includes('claude'));
    assert.equal(caddyRes.skillsSynced, 2);
    assert.ok(savedLocalCfg?.runnerToken);

    // All-in-One Tailscale mode
    const tsRoot = makeTempDir('handoff-setup-ts-');
    try {
      const tsRes = await runSetupWizard({
        flags: {
          mode: 'all-in-one',
          tls: 'tailscale',
          port: '4567',
          'server-only': true,
          'no-auth': true,
          'non-interactive': true,
        },
        interactive: false,
        toolRoot: tsRoot,
        homeDir: tmpHome,
        execFn: mockExec,
        env: {},
        loadConfigFn: () => ({ runner: { harness: 'agy', harnesses: {} }, auth: {} }),
        saveConfigFn: (p) => p,
      });
      assert.equal(tsRes.tlsMode, 'tailscale');
      assert.equal(tsRes.authEnabled, false);
      assert.ok(fs.existsSync(path.join(tsRoot, 'docker-compose.tailscale.yml')));
      assert.ok(tsRes.nextSteps.some((s) => s.includes('tailscale serve --bg http://127.0.0.1:4567')));
    } finally {
      fs.rmSync(tsRoot, { recursive: true, force: true });
    }

    // Connect-Runner mode + runPairCommand against live test server
    const store = new MemoryDbStore();
    const { server, baseUrl } = await startTestServer(store, {
      runnerToken: 'paired-runner-token-999',
      auth: { username: 'admin', password: '', passwordHash: '' },
    });
    const systemdCalls = [];
    const pairExec = async (cmd, args) => {
      if (cmd === 'systemctl') {
        systemdCalls.push(args.join(' '));
        return { code: 0, stdout: '', stderr: '' };
      }
      if (cmd === 'which') return { code: 1, stdout: '', stderr: '' };
      if (cmd === 'codex' && args[0] === '--version') return { code: 0, stdout: 'codex-cli 0.30.0', stderr: '' };
      if (cmd === 'claude' && args[0] === '--version') return { code: 0, stdout: '1.0.50 (Claude Code)', stderr: '' };
      return { code: 1, stdout: '', stderr: '' };
    };
    try {
      const mintRes = await fetch(`${baseUrl}/api/pairing-tokens`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: 'remote-devbox' }),
      });
      assert.equal(mintRes.status, 201);
      const minted = await mintRes.json();

      let savedPairCfg = null;
      const pairResult = await runPairCommand({
        token: minted.token,
        serverUrl: baseUrl,
        runnerName: 'remote-devbox',
        installService: true,
        syncSkills: true,
        toolRoot: tmpRoot,
        homeDir: tmpHome,
        execFn: pairExec,
        env: { OPENAI_API_KEY: 'sk-test', ANTHROPIC_API_KEY: 'sk-ant-test' },
        loadConfigFn: () => ({ runner: { harness: 'agy', harnesses: {} }, projectsDir: tmpRoot }),
        saveConfigFn: (patch) => {
          savedPairCfg = {
            serverUrl: patch.serverUrl,
            runnerToken: patch.runnerToken,
            runnerId: patch.runnerId,
            runnerName: patch.runnerName,
            projectsDir: patch.projectsDir || tmpRoot,
            runner: patch.runner,
          };
          return savedPairCfg;
        },
        syncSkillsFn: async () => ({ installed: [{ harness: 'claude' }, { harness: 'codex' }], agentsMd: [], errors: [] }),
      });

      assert.equal(pairResult.ok, true);
      assert.equal(savedPairCfg.runnerToken, 'paired-runner-token-999');
      assert.equal(savedPairCfg.serverUrl, baseUrl);
      assert.equal(savedPairCfg.runnerId, 'remote-devbox');
      assert.equal(savedPairCfg.runnerName, 'remote-devbox');
      assert.ok(pairResult.detectedHarnesses.includes('codex'));
      assert.ok(pairResult.detectedHarnesses.includes('claude'));
      assert.equal(pairResult.service.started, true);
      assert.ok(fs.existsSync(pairResult.service.unitPath));
      assert.ok(systemdCalls.some((c) => c.includes('daemon-reload')));
      assert.ok(systemdCalls.some((c) => c.includes('enable handoff-runner.service')));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('handoff doctor verifies Node, server/DB, runner auth, git/SSH/gh, all harnesses (including Codex & Claude Code), and mapped repos', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo App', slug: 'demo-app', repo: 'https://github.com/org/demo-app' });
  await store.createProject({ name: 'Unmapped App', slug: 'unmapped-app' });

  const runnerToken = 'doctor-test-token-123';
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: {
      username: 'admin',
      passwordHash: hashPassword('DoctorPass123!'),
      sessionSecret: 'b'.repeat(64),
    },
  });

  const tmpDir = makeTempDir('handoff-doctor-');
  const repoDir = path.join(tmpDir, 'demo-app');
  const cfgPath = path.join(tmpDir, '.handoff-config.json');
  const sshDir = path.join(tmpDir, '.ssh');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(sshDir, { recursive: true });
  fs.writeFileSync(path.join(sshDir, 'id_ed25519'), 'fake-key', { mode: 0o600 });
  fs.writeFileSync(cfgPath, '{}', { mode: 0o600 });

  const healthyExec = async (cmd, args) => {
    if (cmd === 'git') {
      if (args[0] === '--version') return { code: 0, stdout: 'git version 2.45.0', stderr: '' };
      if (args[0] === 'config' && args[2] === 'user.name') return { code: 0, stdout: 'Dev User\n', stderr: '' };
      if (args[0] === 'config' && args[2] === 'user.email') return { code: 0, stdout: 'dev@example.com\n', stderr: '' };
      if (args[0] === '-C' && args[2] === 'rev-parse' && args[3] === '--is-inside-work-tree') {
        return { code: 0, stdout: 'true\n', stderr: '' };
      }
      if (args[0] === '-C' && args[2] === 'rev-parse' && args[3] === '--abbrev-ref') {
        return { code: 0, stdout: 'main\n', stderr: '' };
      }
      if (args[0] === '-C' && args[2] === 'status') return { code: 0, stdout: '', stderr: '' };
      if (args[0] === '-C' && args[2] === 'remote') {
        return { code: 0, stdout: 'git@github.com:org/demo-app.git\n', stderr: '' };
      }
    }
    if (cmd === 'ssh') {
      return { code: 1, stdout: '', stderr: 'Hi devuser! You have successfully authenticated, but GitHub does not provide shell access.' };
    }
    if (cmd === 'gh') {
      if (args[0] === '--version') return { code: 0, stdout: 'gh version 2.60.0', stderr: '' };
      if (args[0] === 'auth') return { code: 0, stdout: 'Logged in to github.com', stderr: '' };
    }
    if (cmd === 'claude' && args[0] === '--version') return { code: 0, stdout: '1.0.50 (Claude Code)', stderr: '' };
    if (cmd === 'codex' && args[0] === '--version') return { code: 0, stdout: 'codex-cli 0.30.0', stderr: '' };
    if (cmd === 'agy' && args[0] === '--version') return { code: 0, stdout: 'agy 1.2.3', stderr: '' };
    return { code: 1, stdout: '', stderr: 'not found' };
  };

  try {
    // Healthy diagnostic pass
    const report = await runDoctor({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        databaseUrl: 'postgresql://handoff:pw@127.0.0.1:5432/handoff',
        projectPaths: { 'demo-app': repoDir },
        runner: { harness: 'codex', harnesses: {} },
      },
      configPath: cfgPath,
      nodeVersion: '22.14.0',
      execFn: healthyExec,
      homeDir: tmpDir,
      env: {
        OPENAI_API_KEY: 'sk-codex-test',
        ANTHROPIC_API_KEY: 'sk-claude-test',
      },
      dbCheckFn: async () => ({ ok: true }),
    });

    assert.equal(report.ok, true);
    const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
    assert.equal(byId.node.status, 'pass');
    assert.equal(byId.config.status, 'pass');
    assert.equal(byId.server.status, 'pass');
    assert.equal(byId.database.status, 'pass');
    assert.equal(byId.runner_auth.status, 'pass');
    assert.equal(byId.git.status, 'pass');
    assert.equal(byId.ssh.status, 'pass');
    assert.equal(byId.gh.status, 'pass');
    assert.equal(byId.harnesses.status, 'pass');
    assert.equal(byId.repos.status, 'warn'); // unmapped-app warns

    // Verify Codex and Claude Code are both surfaced in doctor harnesses list
    const codex = report.harnesses.find((h) => h.id === 'codex');
    const claude = report.harnesses.find((h) => h.id === 'claude');
    assert.ok(codex && codex.installed && codex.authenticated);
    assert.ok(claude && claude.installed && claude.authenticated);
    assert.equal(report.repos.find((r) => r.slug === 'demo-app')?.status, 'pass');
    assert.equal(report.repos.find((r) => r.slug === 'unmapped-app')?.status, 'warn');

    const formatted = formatDoctorReport(report);
    assert.match(formatted, /Handoff v2 Doctor/);
    assert.match(formatted, /codex/);
    assert.match(formatted, /claude/);
    assert.match(formatted, /demo-app/);

    // Failure case: old Node, bad token, missing repo dir, unauthenticated Codex & Claude Code
    const badReport = await runDoctor({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'wrong-token',
        projectPaths: { broken: path.join(tmpDir, 'does-not-exist') },
        runner: { harness: 'codex', harnesses: {} },
      },
      configPath: cfgPath,
      nodeVersion: '20.11.0',
      execFn: async (cmd, args) => {
        if (cmd === 'codex' && args[0] === '--version') return { code: 0, stdout: 'codex-cli 0.30.0', stderr: '' };
        if (cmd === 'claude' && args[0] === '--version') return { code: 0, stdout: '1.0.50 (Claude Code)', stderr: '' };
        return { code: 1, stdout: '', stderr: '' };
      },
      homeDir: tmpDir,
      env: { HOME: tmpDir },
      skipSsh: true,
    });

    assert.equal(badReport.ok, false);
    const badById = Object.fromEntries(badReport.checks.map((c) => [c.id, c]));
    assert.equal(badById.node.status, 'fail');
    assert.equal(badById.runner_auth.status, 'fail');
    assert.equal(badById.repos.status, 'fail');
    assert.equal(badById.harnesses.status, 'warn');
    assert.match(badReport.harnesses.find((h) => h.id === 'codex')?.hint || '', /codex login|OPENAI_API_KEY/);
    assert.match(badReport.harnesses.find((h) => h.id === 'claude')?.hint || '', /claude|ANTHROPIC_API_KEY/);

    // Verify doctor rejects invalid runnerToken even when web auth is disabled (via /api/runner/ping)
    const openServer = await startTestServer(store, {
      runnerToken: 'strict-runner-secret',
      auth: { username: 'admin', password: '', passwordHash: '' },
    });
    try {
      const openBadTokenReport = await runDoctor({
        config: {
          serverUrl: openServer.baseUrl,
          runnerToken: 'wrong-runner-secret',
          projectPaths: {},
          runner: { harness: 'codex', harnesses: {} },
        },
        configPath: cfgPath,
        nodeVersion: '22.14.0',
        execFn: healthyExec,
        homeDir: tmpDir,
        env: { OPENAI_API_KEY: 'sk-test' },
        skipSsh: true,
      });
      assert.equal(
        openBadTokenReport.checks.find((c) => c.id === 'runner_auth')?.status,
        'fail'
      );
    } finally {
      await new Promise((resolve) => openServer.server.close(resolve));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Pairing Web UI helpers render safe copyable commands and stay strictly CSP-compliant', () => {
  const cmds = buildPairingCommands({
    serverUrl: 'https://handoff.example.com/',
    token: 'hpt_testtoken123',
    runnerName: 'vps-prod',
    installService: true,
  });
  const resultHtml = renderPairingResultHtml({
    token: 'hpt_testtoken123',
    ttlMinutes: 15,
    hasRunnerToken: true,
    pairing: { expires_at: '2026-12-16T12:15:00.000Z' },
    commands: cmds,
  });

  assert.match(resultHtml, /Copy 1-Line Install/);
  assert.match(resultHtml, /data-pair-copy="oneLine"/);
  assert.match(resultHtml, /data-pair-copy="existing"/);
  assert.match(resultHtml, /\/api\/pairing\/install\.sh/);
  assert.doesNotMatch(resultHtml, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(resultHtml, /<style/i);

  const nowMs = Date.parse('2026-12-16T12:00:00.000Z');
  assert.equal(formatExpiresIn('2026-12-16T12:15:00.000Z', nowMs), 'in 15m');
  assert.equal(formatExpiresIn('2026-12-16T11:59:00.000Z', nowMs), 'expired');

  const listHtml = renderPairingTokensListHtml(
    [
      {
        id: 'pt-xss',
        token_prefix: 'hpt_1234',
        label: '<script>alert(1)</script>',
        status: 'active',
        created_at: '2026-12-16T11:59:00.000Z',
        expires_at: '2026-12-16T12:14:00.000Z',
      },
      {
        id: 'pt-used',
        token_prefix: 'hpt_5678',
        label: 'vps-2',
        status: 'used',
        redeemed_by_name: 'hetzner-02',
        created_at: '2026-12-16T11:00:00.000Z',
      },
    ],
    { formatRelative: () => '1m ago', nowMs }
  );
  assert.doesNotMatch(listHtml, /<script>/i);
  assert.match(listHtml, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(listHtml, /expires in 14m/);
  assert.match(listHtml, /paired by hetzner-02/);
  assert.match(listHtml, /data-revoke-pairing="pt-xss"/);
  assert.doesNotMatch(listHtml, /\son[a-z]+\s*=/i);

  // Verify index.html modal & module files stay CSP-safe
  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'public/index.html'), 'utf8');
  assert.match(indexHtml, /id="pairRunnerModal"/);
  assert.match(indexHtml, /id="formCreatePairingToken"/);
  assert.doesNotMatch(indexHtml, /\son[a-z]+\s*=/i);
  assert.doesNotMatch(indexHtml, /<style/i);
});

test('CLI handoff doctor --json runs end-to-end against live server', async () => {
  const store = new MemoryDbStore();
  const { server, baseUrl } = await startTestServer(store, { runnerToken: 'cli-doc-token' });
  const tmpDir = makeTempDir('handoff-cli-doctor-');
  const cfgPath = path.join(tmpDir, 'handoff.json');
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({ serverUrl: baseUrl, runnerToken: 'cli-doc-token', projectPaths: {} }),
    { mode: 0o600 }
  );

  try {
    let stdout = '';
    try {
      const res = await execFileAsync(
        process.execPath,
        [path.join(REPO_ROOT, 'bin/handoff.js'), 'doctor', '--json', '--skip-ssh'],
        {
          env: {
            ...process.env,
            HANDOFF_CONFIG_PATH: cfgPath,
            HANDOFF_SERVER_URL: baseUrl,
            HANDOFF_RUNNER_TOKEN: 'cli-doc-token',
          },
          timeout: 15_000,
        }
      );
      stdout = res.stdout;
    } catch (err) {
      // Doctor may exit 1 if no AI harnesses are installed in minimal CI containers — stdout must still be valid JSON
      stdout = err.stdout || '';
    }
    const parsed = JSON.parse(stdout);
    assert.ok(Array.isArray(parsed.checks));
    assert.ok(Array.isArray(parsed.harnesses));
    assert.ok(parsed.harnesses.some((h) => h.id === 'codex'));
    assert.ok(parsed.harnesses.some((h) => h.id === 'claude'));
    assert.equal(parsed.checks.find((c) => c.id === 'server')?.status, 'pass');
    assert.equal(parsed.checks.find((c) => c.id === 'runner_auth')?.status, 'pass');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

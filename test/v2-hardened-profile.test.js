import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HANDOFF_PROFILES,
  MIN_HARDENED_SECRET_LENGTH,
  resolveSecurityProfile,
  validateHardenedStartupConfig,
  isFeatureEnabled,
  emitSecurityAuditEvent,
} from '../src/core/hardening.js';
import { getDefaultConfig, loadConfig, saveConfig, sanitizeConfigForClient } from '../src/core/config.js';
import { hashPassword } from '../src/core/auth.js';
import { createAppServer } from '../src/server.js';
import { DbStore } from '../src/core/db-store.js';
import { createRunnerTerminalClient } from '../src/core/runner-terminal-client.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { renderRunnerSummaryRowHtml } from '../public/js/modules/minimal-views.js';
import { renderMultiRunnerOwnershipListHtml } from '../public/js/modules/multi-runner-ui.js';
import {
  getComposerModes,
  normalizeChatAction,
  renderModePopoverOptionsHtml,
  getChatInputPlaceholder,
} from '../public/js/modules/chat-workbench.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function sendRawUpgrade(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(port, '127.0.0.1');
    let raw = '';
    const hdrLines = [
      `GET ${reqPath} HTTP/1.1`,
      `Host: 127.0.0.1:${port}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
      'Sec-WebSocket-Version: 13',
      ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
      '',
      '',
    ].join('\r\n');

    sock.on('connect', () => sock.write(hdrLines));
    sock.on('data', (chunk) => {
      raw += chunk.toString('utf8');
      if (raw.includes('\r\n\r\n')) {
        sock.destroy();
      }
    });
    sock.on('close', () => {
      const statusLine = raw.split('\r\n')[0] || '';
      const statusMatch = statusLine.match(/^HTTP\/\d\.\d\s+(\d+)/);
      resolve({ status: statusMatch ? Number(statusMatch[1]) : 0, raw });
    });
    sock.on('error', reject);
  });
}

async function loginOperator(baseUrl, { username = 'admin', password, headers = {} }) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      'X-Handoff-CSRF': '1',
      ...headers,
    },
    body: JSON.stringify({ username, password }),
  });
  const cookieHeader = res.headers.get('set-cookie') || '';
  const cookie = cookieHeader.split(';')[0];
  return { res, cookie, cookieHeader };
}

test('FEAT-063: resolveSecurityProfile, getDefaultConfig, and sanitizeConfigForClient honor standard & hardened defaults with env overrides', () => {
  assert.deepEqual(HANDOFF_PROFILES, ['standard', 'hardened']);
  assert.equal(MIN_HARDENED_SECRET_LENGTH, 32);

  const stdResolved = resolveSecurityProfile({}, {});
  assert.equal(stdResolved.profile, 'standard');
  assert.equal(stdResolved.securityAuditLog, false);
  assert.deepEqual(stdResolved.features, {
    terminal: true,
    pairing: true,
    runnerSelfUpdate: true,
    remoteRestart: true,
    provisioning: true,
    directDispatch: true,
    handsOnAgents: true,
    autoTriage: true,
    qaPlugins: true,
    orphanAutoResumeReadOnly: true,
    parallelWorktrees: true,
    verificationGate: true,
    knowledgeVault: true,
  });

  const stdCfg = getDefaultConfig({ env: {} });
  assert.equal(stdCfg.profile, 'standard');
  assert.equal(stdCfg.host, '0.0.0.0');
  assert.equal(stdCfg.trustProxy, 'loopback');
  assert.equal(stdCfg.auth.sessionTtlHours, 336);
  assert.equal(stdCfg.auth.cookieSameSite, 'Lax');
  assert.equal(stdCfg.auth.requireCsrfHeaders, false);

  const hardCfg = getDefaultConfig({ env: { HANDOFF_PROFILE: 'hardened' } });
  assert.equal(hardCfg.profile, 'hardened');
  assert.equal(hardCfg.securityAuditLog, true);
  assert.equal(hardCfg.host, '127.0.0.1');
  assert.equal(hardCfg.trustProxy, false);
  assert.equal(hardCfg.auth.sessionTtlHours, 12);
  assert.equal(hardCfg.auth.cookieSameSite, 'Strict');
  assert.equal(hardCfg.auth.requireCsrfHeaders, true);
  assert.deepEqual(hardCfg.features, {
    terminal: false,
    pairing: false,
    runnerSelfUpdate: false,
    remoteRestart: false,
    provisioning: false,
    directDispatch: false,
    handsOnAgents: false,
    autoTriage: false,
    qaPlugins: false,
    orphanAutoResumeReadOnly: false,
    parallelWorktrees: false,
    verificationGate: false,
    knowledgeVault: false,
  });

  // Granular HANDOFF_FEATURE_* overrides in hardened profile
  const overridden = resolveSecurityProfile(
    { profile: 'hardened' },
    {
      HANDOFF_PROFILE: 'hardened',
      HANDOFF_FEATURE_TERMINAL: 'true',
      HANDOFF_FEATURE_PROVISIONING: '1',
      HANDOFF_SECURITY_AUDIT_LOG: 'false',
    }
  );
  assert.equal(overridden.features.terminal, true);
  assert.equal(overridden.features.provisioning, true);
  assert.equal(overridden.features.pairing, false);
  assert.equal(overridden.features.handsOnAgents, false);
  assert.equal(overridden.features.autoTriage, false);
  assert.equal(overridden.features.qaPlugins, false);
  assert.equal(overridden.features.orphanAutoResumeReadOnly, false);
  assert.equal(overridden.features.verificationGate, false);
  assert.equal(overridden.features.knowledgeVault, false);
  assert.equal(overridden.securityAuditLog, false);

  const knowledgeVaultEnabledInHardened = resolveSecurityProfile(
    { profile: 'hardened' },
    {
      HANDOFF_PROFILE: 'hardened',
      HANDOFF_FEATURE_KNOWLEDGE_VAULT: 'true',
    }
  );
  assert.equal(knowledgeVaultEnabledInHardened.features.knowledgeVault, true);
  assert.equal(isFeatureEnabled(hardCfg, 'knowledgeVault', {}), false);
  assert.equal(
    isFeatureEnabled(stdCfg, 'knowledgeVault', { HANDOFF_PROFILE: 'hardened' }),
    false,
    'HANDOFF_PROFILE=hardened must override pre-populated standard cfg.features.knowledgeVault=true'
  );
  assert.equal(
    isFeatureEnabled(stdCfg, 'knowledgeVault', { HANDOFF_FEATURE_KNOWLEDGE_VAULT: '0' }),
    false,
    'Explicit HANDOFF_FEATURE_KNOWLEDGE_VAULT=0 must override pre-populated cfg.features.knowledgeVault=true'
  );
  assert.equal(
    isFeatureEnabled(hardCfg, 'knowledgeVault', {
      HANDOFF_PROFILE: 'hardened',
      HANDOFF_FEATURE_KNOWLEDGE_VAULT: '1',
    }),
    true
  );

  const verificationGateEnabledInHardened = resolveSecurityProfile(
    { profile: 'hardened' },
    {
      HANDOFF_PROFILE: 'hardened',
      HANDOFF_FEATURE_VERIFICATION_GATE: '1',
    }
  );
  assert.equal(verificationGateEnabledInHardened.features.verificationGate, true);
  assert.equal(isFeatureEnabled(hardCfg, 'verificationGate', {}), false);
  assert.equal(
    isFeatureEnabled(stdCfg, 'verificationGate', { HANDOFF_PROFILE: 'hardened' }),
    false,
    'HANDOFF_PROFILE=hardened must override pre-populated standard cfg.features.verificationGate=true'
  );
  assert.equal(
    isFeatureEnabled(stdCfg, 'verificationGate', { HANDOFF_FEATURE_VERIFICATION_GATE: '0' }),
    false,
    'Explicit HANDOFF_FEATURE_VERIFICATION_GATE=0 must override pre-populated cfg.features.verificationGate=true'
  );
  assert.equal(
    isFeatureEnabled(hardCfg, 'verificationGate', {
      HANDOFF_PROFILE: 'hardened',
      HANDOFF_FEATURE_VERIFICATION_GATE: '1',
    }),
    true
  );

  const orphanResumeEnabledInHardened = resolveSecurityProfile(
    { profile: 'hardened' },
    {
      HANDOFF_PROFILE: 'hardened',
      HANDOFF_FEATURE_ORPHAN_AUTO_RESUME_READONLY: 'true',
    }
  );
  assert.equal(orphanResumeEnabledInHardened.features.orphanAutoResumeReadOnly, true);
  assert.equal(isFeatureEnabled(hardCfg, 'orphanAutoResumeReadOnly', {}), false);
  assert.equal(
    isFeatureEnabled(stdCfg, 'orphanAutoResumeReadOnly', { HANDOFF_PROFILE: 'hardened' }),
    false,
    'HANDOFF_PROFILE=hardened must override pre-populated standard cfg.features.orphanAutoResumeReadOnly=true'
  );
  assert.equal(
    isFeatureEnabled(stdCfg, 'orphanAutoResumeReadOnly', {
      HANDOFF_FEATURE_ORPHAN_AUTO_RESUME_READONLY: 'false',
    }),
    false,
    'Explicit HANDOFF_FEATURE_ORPHAN_AUTO_RESUME_READONLY=false must override pre-populated cfg.features.orphanAutoResumeReadOnly=true'
  );
  assert.equal(
    isFeatureEnabled(hardCfg, 'orphanAutoResumeReadOnly', {
      HANDOFF_PROFILE: 'hardened',
      HANDOFF_FEATURE_ORPHAN_AUTO_RESUME_READONLY: 'true',
    }),
    true
  );

  const qaPluginsEnabledInHardened = resolveSecurityProfile(
    { profile: 'hardened' },
    {
      HANDOFF_PROFILE: 'hardened',
      HANDOFF_FEATURE_QA_PLUGINS: 'true',
    }
  );
  assert.equal(qaPluginsEnabledInHardened.features.qaPlugins, true);
  assert.equal(isFeatureEnabled(hardCfg, 'qaPlugins', {}), false);
  assert.equal(
    isFeatureEnabled(stdCfg, 'qaPlugins', { HANDOFF_PROFILE: 'hardened' }),
    false,
    'HANDOFF_PROFILE=hardened must override pre-populated standard cfg.features.qaPlugins=true'
  );
  assert.equal(
    isFeatureEnabled(stdCfg, 'qaPlugins', { HANDOFF_FEATURE_QA_PLUGINS: 'false' }),
    false,
    'Explicit HANDOFF_FEATURE_QA_PLUGINS=false must override pre-populated cfg.features.qaPlugins=true'
  );
  assert.equal(
    isFeatureEnabled(hardCfg, 'qaPlugins', {
      HANDOFF_PROFILE: 'hardened',
      HANDOFF_FEATURE_QA_PLUGINS: 'true',
    }),
    true
  );

  const autoTriageEnabledInHardened = resolveSecurityProfile(
    { profile: 'hardened' },
    {
      HANDOFF_PROFILE: 'hardened',
      HANDOFF_FEATURE_AUTO_TRIAGE: 'true',
    }
  );
  assert.equal(autoTriageEnabledInHardened.features.autoTriage, true);
  assert.equal(isFeatureEnabled(hardCfg, 'autoTriage', {}), false);
  assert.equal(
    isFeatureEnabled({ profile: 'hardened' }, 'autoTriage', {
      HANDOFF_PROFILE: 'hardened',
      HANDOFF_FEATURE_AUTO_TRIAGE: 'true',
    }),
    true
  );
  assert.equal(isFeatureEnabled(overridden, 'terminal'), true);
  assert.equal(isFeatureEnabled(overridden, 'pairing'), false);
  assert.equal(isFeatureEnabled(overridden, 'unknownFeature'), false);

  // sanitizeConfigForClient exposes profile + features without leaking secrets
  const sanitized = sanitizeConfigForClient({
    ...hardCfg,
    runnerToken: 'r'.repeat(40),
    auth: {
      ...hardCfg.auth,
      password: 'super-secret-password',
      sessionSecret: 's'.repeat(40),
    },
  });
  assert.equal(sanitized.profile, 'hardened');
  assert.deepEqual(sanitized.features, hardCfg.features);
  assert.equal(sanitized.authEnabled, true);
  assert.equal(sanitized.hasRunnerToken, true);
  assert.equal(JSON.stringify(sanitized).includes('super-secret-password'), false);
  assert.equal(JSON.stringify(sanitized).includes('s'.repeat(40)), false);
  assert.equal(JSON.stringify(sanitized).includes('r'.repeat(40)), false);

  // Switching an existing standard .handoff-config.json to HANDOFF_PROFILE=hardened via env fails closed
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cfg-hardened-'));
  const cfgPath = path.join(tmpDir, '.handoff-config.json');
  const prevCfgPath = process.env.HANDOFF_CONFIG_PATH;
  const prevProfile = process.env.HANDOFF_PROFILE;
  try {
    process.env.HANDOFF_CONFIG_PATH = cfgPath;
    delete process.env.HANDOFF_PROFILE;
    saveConfig({
      host: '0.0.0.0',
      trustProxy: 'loopback',
      runnerToken: 'r'.repeat(40),
      auth: {
        passwordHash: hashPassword('legacy-pass-123'),
        sessionSecret: 's'.repeat(40),
        sessionTtlHours: 336,
        cookieSameSite: 'Lax',
        requireCsrfHeaders: false,
      },
    });
    const rawSaved = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(rawSaved.features, undefined);

    process.env.HANDOFF_PROFILE = 'hardened';
    const upgraded = loadConfig();
    assert.equal(upgraded.profile, 'hardened');
    assert.equal(upgraded.host, '127.0.0.1');
    assert.equal(upgraded.trustProxy, false);
    assert.equal(upgraded.auth.sessionTtlHours, 12);
    assert.equal(upgraded.auth.cookieSameSite, 'Strict');
    assert.equal(upgraded.auth.requireCsrfHeaders, true);
    assert.equal(upgraded.features.terminal, false);
    assert.equal(upgraded.features.pairing, false);
    assert.equal(upgraded.securityAuditLog, true);
  } finally {
    if (prevCfgPath === undefined) delete process.env.HANDOFF_CONFIG_PATH;
    else process.env.HANDOFF_CONFIG_PATH = prevCfgPath;
    if (prevProfile === undefined) delete process.env.HANDOFF_PROFILE;
    else process.env.HANDOFF_PROFILE = prevProfile;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-063: HANDOFF_PROFILE=hardened fails closed on missing/weak auth or secrets (< 32 chars)', () => {
  // Standard profile never throws even with empty auth/secrets
  assert.equal(validateHardenedStartupConfig({ profile: 'standard' }, {}).ok, true);

  // Hardened with everything missing
  assert.throws(
    () => validateHardenedStartupConfig({ profile: 'hardened', auth: {}, runnerToken: '' }, {}),
    (err) => {
      assert.equal(err.code, 'HARDENED_CONFIG_INVALID');
      assert.equal(err.errors.length, 3);
      assert.match(err.message, /Web authentication/i);
      assert.match(err.message, /HANDOFF_SESSION_SECRET/);
      assert.match(err.message, /HANDOFF_RUNNER_TOKEN/);
      return true;
    }
  );

  // Hardened with 31-char secrets fails closed
  assert.throws(
    () =>
      validateHardenedStartupConfig(
        {
          profile: 'hardened',
          runnerToken: 'r'.repeat(31),
          auth: {
            passwordHash: hashPassword('strong-pass-123'),
            sessionSecret: 's'.repeat(31),
          },
        },
        {}
      ),
    (err) => {
      assert.equal(err.code, 'HARDENED_CONFIG_INVALID');
      assert.equal(err.errors.length, 2);
      return true;
    }
  );

  // createAppServer also refuses to boot in hardened profile with weak config
  const store = new MemoryDbStore();
  assert.throws(
    () =>
      createAppServer({
        store,
        customConfig: {
          profile: 'hardened',
          runnerToken: 'short',
          auth: { password: '', passwordHash: '', sessionSecret: 'short' },
        },
      }),
    (err) => err.code === 'HARDENED_CONFIG_INVALID'
  );

  // Valid hardened config passes
  const validCfg = {
    profile: 'hardened',
    runnerToken: 'r'.repeat(32),
    auth: {
      passwordHash: hashPassword('strong-operator-pass'),
      sessionSecret: 's'.repeat(32),
    },
  };
  assert.equal(validateHardenedStartupConfig(validCfg, {}).ok, true);
  const srv = createAppServer({ store, customConfig: validCfg });
  srv.close();
});

test('FEAT-063: emitSecurityAuditEvent emits single-line JSON and strips sensitive fields', () => {
  const lines = [];
  const logger = (line) => lines.push(line);

  // Disabled in standard by default
  const skipped = emitSecurityAuditEvent(
    'login_failed',
    { username: 'admin' },
    { cfg: { profile: 'standard', securityAuditLog: false }, env: {}, logger }
  );
  assert.equal(skipped, null);
  assert.equal(lines.length, 0);

  // Enabled in hardened and strips sensitive keys at all nesting levels
  const rec = emitSecurityAuditEvent(
    'login_failed',
    {
      username: 'admin',
      ip: '127.0.0.1',
      password: 'plaintext-secret-password',
      sessionSecret: 's'.repeat(40),
      runnerToken: 'r'.repeat(40),
      cookie: 'handoff_session=abc',
      nested: {
        totpCode: '123456',
        recoveryCode: 'ABCD-EFGH',
        reason: 'invalid_credentials',
      },
    },
    {
      cfg: { profile: 'hardened', securityAuditLog: true },
      env: {},
      logger,
      nowFn: () => Date.UTC(2026, 0, 1, 12, 0, 0),
    }
  );
  assert.equal(lines.length, 1);
  assert.equal(lines[0].includes('\n'), false);
  const parsed = JSON.parse(lines[0]);
  assert.equal(parsed.ts, '2026-01-01T12:00:00.000Z');
  assert.equal(parsed.audit, 'handoff_security');
  assert.equal(parsed.event, 'login_failed');
  assert.equal(parsed.profile, 'hardened');
  assert.equal(parsed.username, 'admin');
  assert.equal(parsed.nested.reason, 'invalid_credentials');
  assert.equal(parsed.password, undefined);
  assert.equal(parsed.sessionSecret, undefined);
  assert.equal(parsed.runnerToken, undefined);
  assert.equal(parsed.cookie, undefined);
  assert.equal(parsed.nested.totpCode, undefined);
  assert.equal(parsed.nested.recoveryCode, undefined);
  assert.equal(rec.event, 'login_failed');
});

test('FEAT-063: Hardened server enforces all 7 fail-closed kill-switches across HTTP, WS, Agent Bus, and Audit Log', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Alpha', slug: 'alpha' });
  await store.createProject({ name: 'Beta', slug: 'beta' });
  const ticket = await store.createItem({
    project: 'alpha',
    type: 'feature',
    title: 'Hardened ticket',
  });
  // Seed direct dispatch policy in store to prove server coerces it to 'approval'
  await store.updateAgentPolicy({ defaultDispatchPolicy: 'direct', project: 'alpha', dispatchPolicy: 'direct' });
  await store.updateAgentPolicy({ project: 'beta', dispatchPolicy: 'direct' });
  await store.upsertRunnerHeartbeat({
    id: 'runner-1',
    name: 'Runner 1',
    hostname: 'vps-1',
    capabilities: { projects: ['alpha', 'beta'] },
    status: 'online',
  });

  // Create a running AGENT-ALPHA session so we can test /api/agent-bus/delegate
  const agentAlpha = await store.ensureProjectAgent('alpha');
  await store.ensureProjectAgent('beta');
  const enqAgent = await store.enqueueSession({
    itemId: agentAlpha.id,
    action: 'message',
    sandbox: true,
    message: 'Check beta',
    author: 'admin',
  });
  await store.claimNextSession({ runnerId: 'runner-1', projects: ['alpha', 'beta'] });

  const password = 'hardened-operator-password-2026';
  const runnerToken = 'r'.repeat(40);
  const sessionSecret = 's'.repeat(40);
  const auditLines = [];

  const { server, baseUrl } = await startTestServer(
    store,
    {
      profile: 'hardened',
      runnerToken,
      auth: {
        username: 'admin',
        passwordHash: hashPassword(password),
        sessionSecret,
      },
    },
    { auditLogger: (line) => auditLines.push(line) }
  );
  const port = server.address().port;

  try {
    // 1. Hardened login enforces CSRF headers & sets SameSite=Strict + 12h Max-Age
    const noCsrfLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password }),
    });
    assert.equal(noCsrfLogin.status, 403);
    assert.equal((await noCsrfLogin.json()).code, 'CSRF_ORIGIN_REJECTED');

    const badPass = await loginOperator(baseUrl, { password: 'wrong-password' });
    assert.equal(badPass.res.status, 401);

    const { res: loginRes, cookie, cookieHeader } = await loginOperator(baseUrl, { password });
    assert.equal(loginRes.status, 200);
    assert.match(cookieHeader, /SameSite=Strict/i);
    assert.match(cookieHeader, /Max-Age=43200/i);

    const opHeaders = {
      Cookie: cookie,
      'Content-Type': 'application/json',
      Origin: baseUrl,
      'X-Handoff-CSRF': '1',
    };
    const runnerHeaders = {
      Authorization: `Bearer ${runnerToken}`,
      'Content-Type': 'application/json',
    };

    // 2. Bootstrap & config expose hardened profile + all features false + coerced agentPolicy
    const bootRes = await fetch(`${baseUrl}/api/bootstrap`, { headers: { Cookie: cookie } });
    assert.equal(bootRes.status, 200);
    const boot = await bootRes.json();
    assert.equal(boot.config.profile, 'hardened');
    assert.deepEqual(boot.config.features, {
      terminal: false,
      pairing: false,
      runnerSelfUpdate: false,
      remoteRestart: false,
      provisioning: false,
      directDispatch: false,
      handsOnAgents: false,
      autoTriage: false,
      qaPlugins: false,
      orphanAutoResumeReadOnly: false,
      parallelWorktrees: false,
      verificationGate: false,
      knowledgeVault: false,
    });
    assert.equal(boot.agentPolicy.defaultDispatchPolicy, 'approval');
    assert.equal(boot.agentPolicy.byProject.alpha, 'approval');

    // 3. terminal=false HTTP & WS kill-switches
    for (const [method, endpoint, body] of [
      ['GET', '/api/terminal/status'],
      ['GET', '/api/terminal/sessions'],
      ['GET', '/api/auth/terminal-readiness'],
      ['POST', '/api/auth/terminal-ticket', { runnerId: 'runner-1', password }],
      ['PUT', '/api/auth/terminal-security', { stepUpGraceMinutes: 10 }],
      ['POST', '/api/auth/terminal-grace/revoke', {}],
    ]) {
      const r = await fetch(`${baseUrl}${endpoint}`, {
        method,
        headers: opHeaders,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(r.status, 403, `${method} ${endpoint} should return 403`);
      const json = await r.json();
      assert.equal(json.code, 'FEATURE_DISABLED', `${method} ${endpoint} code`);
      assert.equal(json.feature, 'terminal');
    }

    const twoFaStatusRes = await fetch(`${baseUrl}/api/auth/2fa/status`, {
      headers: { Cookie: cookie },
    });
    assert.equal(twoFaStatusRes.status, 200);
    const twoFaStatus = await twoFaStatusRes.json();
    assert.equal(twoFaStatus.terminalReadiness.ready, false);
    assert.equal(twoFaStatus.terminalReadiness.code, 'FEATURE_DISABLED');

    const runnerWsUp = await sendRawUpgrade(port, '/api/runner/terminal/ws?runnerId=runner-1', {
      Authorization: `Bearer ${runnerToken}`,
    });
    assert.equal(runnerWsUp.status, 403);
    assert.match(runnerWsUp.raw, /FEATURE_DISABLED/);

    const browserWsUp = await sendRawUpgrade(port, '/api/terminal/ws?runnerId=runner-1&ticket=fake', {
      Origin: baseUrl,
    });
    assert.equal(browserWsUp.status, 403);
    assert.match(browserWsUp.raw, /FEATURE_DISABLED/);

    // 4. pairing=false kill-switches
    for (const [method, endpoint, headers, body] of [
      ['GET', '/api/pairing/install.sh', {}],
      ['POST', '/api/pairing-tokens/exchange', { 'Content-Type': 'application/json' }, { token: 'x' }],
      ['GET', '/api/pairing-tokens', opHeaders],
      ['POST', '/api/pairing-tokens', opHeaders, { label: 'test' }],
      ['POST', '/api/pairing-tokens/nonexistent/revoke', opHeaders, {}],
    ]) {
      const r = await fetch(`${baseUrl}${endpoint}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(r.status, 403, `${method} ${endpoint} should return 403`);
      const json = await r.json();
      assert.equal(json.code, 'FEATURE_DISABLED');
      assert.equal(json.feature, 'pairing');
    }

    // 5. remoteRestart=false kill-switch
    const restartRes = await fetch(`${baseUrl}/api/runners/runner-1/restart`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ mode: 'graceful', update: false }),
    });
    assert.equal(restartRes.status, 403);
    assert.equal((await restartRes.json()).code, 'FEATURE_DISABLED');

    // 6. provisioning=false kill-switches
    const createWithProv = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ name: 'Blocked Prov', provision: { githubVisibility: 'none' } }),
    });
    assert.equal(createWithProv.status, 403);
    assert.equal((await createWithProv.json()).code, 'FEATURE_DISABLED');
    assert.equal(await store.getProject('blocked-prov'), null);

    // Creating a project WITHOUT provision still succeeds
    const createNoProv = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ name: 'Manual Proj', slug: 'manual-proj' }),
    });
    assert.equal(createNoProv.status, 201);

    const provExisting = await fetch(`${baseUrl}/api/projects/manual-proj/provision`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ action: 'create' }),
    });
    assert.equal(provExisting.status, 403);
    assert.equal((await provExisting.json()).code, 'FEATURE_DISABLED');

    const importRes = await fetch(`${baseUrl}/api/repos/import`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ repos: [{ runnerId: 'runner-1', path: '/tmp/foo' }] }),
    });
    assert.equal(importRes.status, 403);
    assert.equal((await importRes.json()).code, 'FEATURE_DISABLED');

    const claimProvRes = await fetch(`${baseUrl}/api/runner/projects/claim`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({ runnerId: 'runner-1' }),
    });
    assert.equal(claimProvRes.status, 200);
    assert.deepEqual(await claimProvRes.json(), {
      claimed: null,
      provision: null,
      disabled: true,
    });

    const completeProvRes = await fetch(`${baseUrl}/api/runner/projects/prov-1/complete`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({ status: 'completed' }),
    });
    assert.equal(completeProvRes.status, 403);
    assert.equal((await completeProvRes.json()).code, 'FEATURE_DISABLED');

    // 7. directDispatch=false kill-switches
    const runnerDirectDispatch = await fetch(`${baseUrl}/api/items/${ticket.id}/dispatch`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({ action: 'work', message: 'Bypass attempt' }),
    });
    assert.equal(runnerDirectDispatch.status, 403);
    const runnerDirectJson = await runnerDirectDispatch.json();
    assert.equal(runnerDirectJson.code, 'FEATURE_DISABLED');
    assert.equal(runnerDirectJson.feature, 'directDispatch');

    // Runner propose-dispatch via POST /api/proposals still works
    const runnerPropDispatch = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({
        mode: 'dispatch',
        itemId: agentAlpha.id,
        targetItemId: ticket.id,
        action: 'plan',
        title: 'Propose plan',
        message: 'Safe proposal',
      }),
    });
    assert.equal(runnerPropDispatch.status, 201);

    // Operator browser dispatch on normal ticket remains allowed
    const opTicketDispatch = await fetch(`${baseUrl}/api/items/${ticket.id}/dispatch`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ action: 'plan', message: 'Operator plan' }),
    });
    assert.equal(opTicketDispatch.status, 201);

    // GET /api/settings/agent-policy and GET /api/projects/:slug/agent coerce to approval
    const getPolicyRes = await fetch(`${baseUrl}/api/settings/agent-policy`, {
      headers: { Cookie: cookie },
    });
    const getPolicyJson = await getPolicyRes.json();
    assert.equal(getPolicyJson.agentPolicy.defaultDispatchPolicy, 'approval');
    assert.equal(getPolicyJson.agentPolicy.byProject.alpha, 'approval');

    const getAgentRes = await fetch(`${baseUrl}/api/projects/alpha/agent`, {
      headers: { Cookie: cookie },
    });
    assert.equal((await getAgentRes.json()).dispatchPolicy, 'approval');

    // PUT /api/settings/agent-policy rejects 'direct'
    const putDirectRes = await fetch(`${baseUrl}/api/settings/agent-policy`, {
      method: 'PUT',
      headers: opHeaders,
      body: JSON.stringify({ defaultDispatchPolicy: 'direct' }),
    });
    assert.equal(putDirectRes.status, 403);
    assert.equal((await putDirectRes.json()).code, 'FEATURE_DISABLED');

    // POST /api/agent-bus/delegate forces approval (creates proposal, not direct session)
    const delegateRes = await fetch(`${baseUrl}/api/agent-bus/delegate`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({
        sourceSessionId: enqAgent.session.id,
        targetItemId: 'AGENT-BETA',
        goal: 'Inspect beta config',
      }),
    });
    assert.equal(delegateRes.status, 201);
    const delegateJson = await delegateRes.json();
    assert.equal(delegateJson.mode, 'approval');
    assert.equal(delegateJson.policy.effective, 'approval');
    assert.ok(delegateJson.proposal?.id);

    // 8. handsOnAgents=false kill-switches
    for (const [endpoint, body] of [
      [`/api/items/${agentAlpha.id}/messages`, { action: 'work', content: 'Edit repo', sandbox: false }],
      [`/api/items/${agentAlpha.id}/messages`, { action: 'message', content: 'Unsafe msg', sandbox: false }],
      [`/api/items/${agentAlpha.id}/messages`, { action: 'orchestrate', content: 'Mutate agent' }],
      [`/api/items/${agentAlpha.id}/dispatch`, { action: 'work', message: 'Mutate via dispatch' }],
      [`/api/items/${agentAlpha.id}/dispatch`, { action: 'message', sandbox: false, message: 'Unsandboxed' }],
    ]) {
      const r = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify(body),
      });
      assert.equal(r.status, 403, `${endpoint} ${JSON.stringify(body)} should be 403`);
      const json = await r.json();
      assert.equal(json.code, 'FEATURE_DISABLED');
      assert.equal(json.feature, 'handsOnAgents');
    }

    // Advisor (read-only sandbox) on agent channel still works and stays sandboxed
    const advisorRes = await fetch(`${baseUrl}/api/items/${agentAlpha.id}/messages`, {
      method: 'POST',
      headers: opHeaders,
      body: JSON.stringify({ action: 'message', content: 'Summarize status', sandbox: true }),
    });
    assert.equal(advisorRes.status, 201);
    assert.equal((await advisorRes.json()).session.sandbox, true);

    // Approving a dispatch proposal targeting AGENT-BETA with overrideAction='work' still enforces sandbox=true
    const approveDelRes = await fetch(
      `${baseUrl}/api/proposals/${delegateJson.proposal.id}/approve`,
      {
        method: 'POST',
        headers: opHeaders,
        body: JSON.stringify({ overrideAction: 'work' }),
      }
    );
    assert.equal(approveDelRes.status, 200);
    const approveDelJson = await approveDelRes.json();
    assert.equal(approveDelJson.dispatchedSession.sandbox, true);

    // 9. Heartbeat returns serverProfile + serverFeatures
    const hbRes = await fetch(`${baseUrl}/api/runner/heartbeat`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({ id: 'runner-1', name: 'Runner 1', hostname: 'vps-1' }),
    });
    assert.equal(hbRes.status, 200);
    const hbJson = await hbRes.json();
    assert.equal(hbJson.serverProfile, 'hardened');
    assert.equal(hbJson.serverFeatures.terminal, false);
    assert.equal(hbJson.serverFeatures.provisioning, false);
    assert.equal(hbJson.serverFeatures.runnerSelfUpdate, false);

    // 10. Structured single-line JSON security audit log captured events with zero leaked secrets
    assert.ok(auditLines.length >= 10, `Expected audit log entries, got ${auditLines.length}`);
    const parsedAudit = auditLines.map((line) => {
      assert.equal(line.includes('\n'), false);
      return JSON.parse(line);
    });
    const events = new Set(parsedAudit.map((e) => e.event));
    assert.ok(events.has('csrf_rejected'));
    assert.ok(events.has('login_failed'));
    assert.ok(events.has('login_success'));
    assert.ok(events.has('feature_disabled'));
    const allAuditText = auditLines.join('\n');
    assert.equal(allAuditText.includes(password), false);
    assert.equal(allAuditText.includes(runnerToken), false);
    assert.equal(allAuditText.includes(sessionSecret), false);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('FEAT-063: Granular remoteRestart=true + runnerSelfUpdate=false allows plain restart and rejects update=true', async () => {
  const store = new MemoryDbStore();
  await store.upsertRunnerHeartbeat({
    id: 'runner-upd',
    name: 'Runner Upd',
    hostname: 'vps-upd',
    status: 'online',
  });
  const password = 'operator-strong-password-999';
  const { server, baseUrl } = await startTestServer(store, {
    profile: 'hardened',
    features: { remoteRestart: true, runnerSelfUpdate: false },
    runnerToken: 'r'.repeat(40),
    auth: {
      username: 'admin',
      passwordHash: hashPassword(password),
      sessionSecret: 's'.repeat(40),
    },
  });

  try {
    const { cookie } = await loginOperator(baseUrl, { password });
    const headers = {
      Cookie: cookie,
      'Content-Type': 'application/json',
      Origin: baseUrl,
      'X-Handoff-CSRF': '1',
    };

    const blockedUpdate = await fetch(`${baseUrl}/api/runners/runner-upd/restart`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'graceful', update: true }),
    });
    assert.equal(blockedUpdate.status, 403);
    const blockedJson = await blockedUpdate.json();
    assert.equal(blockedJson.code, 'FEATURE_DISABLED');
    assert.equal(blockedJson.feature, 'runnerSelfUpdate');

    const okRestart = await fetch(`${baseUrl}/api/runners/runner-upd/restart`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'graceful', update: false }),
    });
    assert.equal(okRestart.status, 202);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('FEAT-063: DbStore and MemoryDbStore maintain strict parity for forceAgentSandbox and forceApproval', async () => {
  // 1. MemoryDbStore parity
  const mem = new MemoryDbStore();
  await mem.createProject({ name: 'Gamma', slug: 'gamma' });
  const agent = await mem.ensureProjectAgent('gamma');
  const ticket = await mem.createItem({ project: 'gamma', type: 'bug', title: 'Regular bug' });
  await mem.updateAgentPolicy({ defaultDispatchPolicy: 'direct', project: 'gamma', dispatchPolicy: 'direct' });

  assert.equal(await mem.getEffectiveDispatchPolicy('gamma'), 'direct');
  assert.equal(await mem.getEffectiveDispatchPolicy('gamma', { forceApproval: true }), 'approval');

  const agentSess = await mem.enqueueSession({
    itemId: agent.id,
    action: 'work',
    sandbox: false,
    forceAgentSandbox: true,
    message: 'Attempt unsandboxed agent work',
  });
  assert.equal(agentSess.session.sandbox, true);

  const ticketSess = await mem.enqueueSession({
    itemId: ticket.id,
    action: 'work',
    sandbox: false,
    forceAgentSandbox: true,
    message: 'Normal ticket work still unsandboxed',
  });
  assert.equal(ticketSess.session.sandbox, false);

  // 2. DbStore parity (mock pg pool)
  let insertedSandboxArg = null;
  const mockClient = {
    async query(sql, params = []) {
      const q = String(sql);
      if (q.startsWith('BEGIN') || q.startsWith('COMMIT') || q.startsWith('ROLLBACK')) {
        return { rows: [] };
      }
      if (q.includes('SELECT * FROM items WHERE LOWER(id) = LOWER($1)')) {
        return {
          rows: [
            {
              id: 'AGENT-GAMMA',
              project_slug: 'gamma',
              type: 'agent',
              title: 'Gamma Agent',
              status: 'todo',
              priority: 'medium',
              labels: [],
              code_branch: '',
              code_pr: '',
              chat_id: '',
              chat_harness: '',
              chat_pref_harness: '',
              chat_model: '',
              chat_effort: '',
              body: '',
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
            },
          ],
        };
      }
      if (q.includes('SELECT default_harness, default_model, preferred_runner_id FROM projects')) {
        return { rows: [{ default_harness: '', default_model: '', preferred_runner_id: '' }] };
      }
      if (q.includes('SELECT value FROM app_settings WHERE key = $1')) {
        if (params[0] === 'agent_policy') {
          return { rows: [{ value: { defaultDispatchPolicy: 'direct', byProject: { gamma: 'direct' } } }] };
        }
        return { rows: [] };
      }
      if (q.includes('INSERT INTO agent_sessions')) {
        insertedSandboxArg = params[10]; // $11 = sandbox
        return {
          rows: [
            {
              id: params[0],
              item_id: params[1],
              project_slug: params[2],
              harness: params[3],
              external_session_id: params[4],
              agy_conversation_id: params[5],
              role: 'coordinator',
              model: params[6],
              action: params[7],
              user_message: params[8],
              mode: params[9],
              sandbox: params[10],
              status: 'queued',
              metadata: JSON.parse(params[11]),
              target_runner_id: params[12],
              reasoning_effort: params[13],
            },
          ],
        };
      }
      if (q.includes('INSERT INTO messages')) {
        return { rows: [{ id: 1, item_id: params[0], content: params[5], metadata: {} }] };
      }
      if (q.includes('UPDATE proposals')) {
        return { rows: [] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const mockPool = {
    async connect() {
      return mockClient;
    },
    query: (sql, params) => mockClient.query(sql, params),
  };
  const dbStore = new DbStore(mockPool);

  assert.equal(await dbStore.getEffectiveDispatchPolicy('gamma'), 'direct');
  assert.equal(await dbStore.getEffectiveDispatchPolicy('gamma', { forceApproval: true }), 'approval');
  assert.equal(
    await dbStore.getEffectiveDispatchPolicy('gamma', mockClient, { forceApproval: true }),
    'approval'
  );

  const dbEnq = await dbStore.enqueueSession({
    itemId: 'AGENT-GAMMA',
    action: 'work',
    sandbox: false,
    forceAgentSandbox: true,
    message: 'DbStore forceAgentSandbox check',
  });
  assert.equal(insertedSandboxArg, true);
  assert.equal(dbEnq.session.sandbox, true);
});

test('FEAT-063: runner-terminal-client halts cleanly on HTTP 403 upgrade rejection with zero reconnect spam', async () => {
  const store = new MemoryDbStore();
  const password = 'operator-strong-password-403';
  const runnerToken = 'r'.repeat(40);
  const { server, baseUrl } = await startTestServer(
    store,
    {
      profile: 'hardened',
      runnerToken,
      auth: {
        username: 'admin',
        passwordHash: hashPassword(password),
        sessionSecret: 's'.repeat(40),
      },
    },
    { auditLogger: () => {} }
  );

  let upgradeAttempts = 0;
  server.prependListener('upgrade', () => {
    upgradeAttempts += 1;
  });

  const logs = [];
  const errors = [];
  const client = createRunnerTerminalClient({
    serverUrl: baseUrl,
    runnerId: 'vps-403',
    token: runnerToken,
    enabled: true,
    reconnectBaseMs: 25,
    reconnectMaxMs: 50,
    logger: {
      log: (m) => logs.push(String(m)),
      error: (m) => errors.push(String(m)),
    },
  });

  try {
    assert.equal(client.start(), true);
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(upgradeAttempts, 1, 'Expected exactly 1 WS upgrade attempt before halting on 403');
    assert.equal(client.isConnected(), false);
    assert.equal(client.getCapabilities().terminalEnabled, false);
    assert.equal(client.getCapabilities().terminalBlockedReason, 'disabled_by_server');
    assert.equal(logs.length, 1, `Expected single diagnostic log line, got: ${JSON.stringify(logs)}`);
    assert.match(logs[0], /403/);
    assert.equal(errors.length, 0);
    // Subsequent start() stays halted
    assert.equal(client.start(), false);
  } finally {
    client.stop();
    await new Promise((r) => server.close(r));
  }
});

test('FEAT-063: Runner syncs serverFeatures on heartbeat, skips provisioning polling, terminal start, and self-update', async () => {
  const store = new MemoryDbStore();
  const password = 'operator-strong-password-sync';
  const runnerToken = 'r'.repeat(40);
  const { server, baseUrl } = await startTestServer(
    store,
    {
      profile: 'hardened',
      runnerToken,
      auth: {
        username: 'admin',
        passwordHash: hashPassword(password),
        sessionSecret: 's'.repeat(40),
      },
    },
    { auditLogger: () => {} }
  );

  let provisionClaimHits = 0;
  let updateFnCalled = false;
  let terminalWsConstructed = 0;
  server.prependListener('request', (req) => {
    if (req.url === '/api/runner/projects/claim') provisionClaimHits += 1;
  });

  class SpyWs {
    constructor() {
      terminalWsConstructed += 1;
    }
    on() {}
    close() {}
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-hardened-runner-'));
  try {
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'runner-sync',
        runnerName: 'Runner Sync',
        projectsDir: tmpDir,
        projectPaths: {},
        terminal: { enabled: true },
        runner: {
          pollIntervalMs: 500,
          heartbeatIntervalMs: 5000,
          maxConcurrency: 1,
          harness: 'agy',
          transport: 'acp',
        },
      },
      once: true,
      enableTerminal: true,
      terminalClientOptions: { WebSocketClass: SpyWs },
      updateRunnerFn: async () => {
        updateFnCalled = true;
        return { updated: true };
      },
      detectHarnessesFn: async () => ({
        defaultHarness: 'agy',
        defaultModel: '',
        installedIds: [],
        harnesses: [],
        probedAt: new Date().toISOString(),
      }),
      probeQuotaFn: async () => null,
      logger: { log() {}, error() {} },
    });

    assert.equal(provisionClaimHits, 0, 'Runner should skip /api/runner/projects/claim when server disables provisioning');
    assert.equal(terminalWsConstructed, 0, 'Runner should not open terminal WS when server disables terminal');
    assert.equal(updateFnCalled, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((r) => server.close(r));
  }
});

test('FEAT-063: Web UI helpers hide disabled surfaces while preserving DOM IDs, standard compatibility, and strict CSP', () => {
  const runner = {
    id: 'r1',
    name: 'Prod VPS',
    hostname: 'vps-1',
    is_online: true,
    max_concurrency: 2,
    capabilities: { terminalConnected: true, terminalEnabled: true },
  };
  const hardenedFeatures = {
    terminal: false,
    pairing: false,
    runnerSelfUpdate: false,
    remoteRestart: false,
    provisioning: false,
    directDispatch: false,
    handsOnAgents: false,
  };

  // Runner summary row: hardened hides terminal, restart, update buttons; standard keeps them
  const hardRowHtml = renderRunnerSummaryRowHtml(runner, {
    isExpanded: true,
    features: hardenedFeatures,
  });
  assert.equal(hardRowHtml.includes('data-open-runner-terminal'), false);
  assert.equal(hardRowHtml.includes('data-restart-runner'), false);
  assert.equal(hardRowHtml.includes('data-update-restart-runner'), false);
  assert.equal(/\son[a-z]+\s*=/i.test(hardRowHtml), false);

  const stdRowHtml = renderRunnerSummaryRowHtml(runner, { isExpanded: true });
  assert.equal(stdRowHtml.includes('data-open-runner-terminal'), true);
  assert.equal(stdRowHtml.includes('data-restart-runner'), true);
  assert.equal(stdRowHtml.includes('data-update-restart-runner'), true);

  // Multi-runner ownership list: allowProvision=false hides provision button
  const projects = [{ slug: 'app', name: 'App', color: '#6366f1' }];
  const hardOwnHtml = renderMultiRunnerOwnershipListHtml({
    projects,
    runners: [runner],
    allowProvision: false,
  });
  assert.equal(hardOwnHtml.includes('data-provision-project'), false);
  const stdOwnHtml = renderMultiRunnerOwnershipListHtml({
    projects,
    runners: [runner],
    allowProvision: true,
  });
  assert.equal(stdOwnHtml.includes('data-provision-project'), true);

  // Chat composer modes: allowHandsOn=false hides Hands-On ('work') on agent channels only
  const hardAgentModes = getComposerModes(true, { allowHandsOn: false });
  assert.deepEqual(
    hardAgentModes.map((m) => m.action),
    ['message', 'plan']
  );
  assert.equal(normalizeChatAction('work', true, { allowHandsOn: false }), 'message');
  assert.equal(normalizeChatAction('work', false, { allowHandsOn: false }), 'work');
  const popHtml = renderModePopoverOptionsHtml({
    isAgent: true,
    activeAction: 'work',
    allowHandsOn: false,
  });
  assert.equal(popHtml.includes('data-chat-action="work"'), false);
  assert.equal(popHtml.includes('Hands-On'), false);
  assert.match(getChatInputPlaceholder({ action: 'work', isAgent: true, allowHandsOn: false }), /Advisor/);

  // DOM IDs & CSP invariants preserved in public/index.html and public/js/app.js
  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'public/index.html'), 'utf8');
  for (const domId of [
    'btnOpenTerminal',
    'btnSheetTerminal',
    'btnOpenPairFromAgentModal',
    'projectProvisionCreateBox',
    'projectExistingProvisionActions',
  ]) {
    assert.ok(indexHtml.includes(`id="${domId}"`), `Expected static DOM ID #${domId} to remain in public/index.html`);
  }
  assert.equal(/\son[a-z]+\s*=/i.test(indexHtml), false, 'index.html must remain strictly CSP-compliant');

  const appJs = fs.readFileSync(path.join(REPO_ROOT, 'public/js/app.js'), 'utf8');
  assert.ok(appJs.includes('syncFeatureGatedControls'), 'app.js should sync feature-gated controls');
  assert.ok(appJs.includes('id="btnPairRunnerInline"'), 'btnPairRunnerInline DOM ID preserved');
});

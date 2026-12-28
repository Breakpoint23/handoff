import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  hashPassword,
  signSessionToken,
  verifySessionToken,
  isTrustedProxyRequest,
  getClientIp,
  isRequestHttps,
  createRevokedNonceStore,
} from '../src/core/auth.js';
import {
  getExpectedRequestOrigin,
  validateRestCsrfOrigin,
  validateWebSocketOrigin,
  checkTerminalReadiness,
} from '../src/core/security.js';
import { getDefaultConfig, loadConfig } from '../src/core/config.js';
import { generateTotp } from '../src/core/totp.js';
import { HandoffApiClient } from '../src/core/api-client.js';
import { runBusAskCli } from '../src/core/agent-bus.js';
import { DbStore } from '../src/core/db-store.js';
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
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ username, password }),
  });
  const cookieHeader = res.headers.get('set-cookie') || '';
  const cookie = cookieHeader.split(';')[0];
  return { res, cookie, cookieHeader };
}

test('BUG-011 C1: Operator-only routes reject HANDOFF_RUNNER_TOKEN with 403 FORBIDDEN_RUNNER_SCOPE while CLI/MCP/runner & owned ask cancel succeed', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Alpha', slug: 'alpha' });
  await store.createProject({ name: 'Beta', slug: 'beta' });
  const item = await store.createItem({
    project: 'alpha',
    type: 'bug',
    title: 'Operator protected item',
  });
  const propRes = await store.createProposal({
    mode: 'update',
    itemId: item.id,
    title: 'Propose update',
    summary: 'Waiting for operator approval',
    author: 'agent:agy',
    payload: { status: 'done' },
  });
  const normalEnq = await store.enqueueSession({
    itemId: item.id,
    action: 'work',
    message: 'Normal ticket run',
    author: 'admin',
  });
  await store.claimNextSession({ runnerId: 'vps-1', projects: ['alpha', 'beta'] });

  // Register an online runner mapping beta so agent-bus ask can target AGENT-BETA
  await store.upsertRunnerHeartbeat({
    id: 'vps-1',
    name: 'VPS 1',
    hostname: 'vps-1',
    capabilities: { projects: ['alpha', 'beta'] },
    status: 'online',
  });

  const password = 'operator-strong-password-123';
  const runnerToken = 'runner-token-c1-audit-secret';
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: {
      username: 'admin',
      passwordHash: hashPassword(password),
      sessionSecret: 'a'.repeat(64),
    },
  });

  const runnerHeaders = {
    Authorization: `Bearer ${runnerToken}`,
    'Content-Type': 'application/json',
  };

  try {
    const forbiddenCases = [
      ['POST', `/api/proposals/${propRes.proposal.id}/approve`, {}],
      ['POST', `/api/proposals/${propRes.proposal.id}/reject`, { note: 'nope' }],
      ['POST', '/api/proposals/dismiss-stale', {}],
      ['PUT', '/api/settings/agent-policy', { defaultDispatchPolicy: 'direct' }],
      ['PATCH', '/api/settings/agent-policy', { defaultDispatchPolicy: 'direct' }],
      ['PUT', '/api/settings/models', { defaults: {} }],
      ['PATCH', '/api/settings/models', { defaults: {} }],
      ['PUT', '/api/settings/harness', { defaultHarness: 'agy' }],
      ['PATCH', '/api/settings/harness', { defaultHarness: 'agy' }],
      ['PATCH', '/api/projects/alpha', { description: 'hijacked' }],
      ['DELETE', '/api/projects/beta', null],
      ['POST', '/api/items', { project: 'alpha', type: 'bug', title: 'direct create' }],
      ['PATCH', `/api/items/${item.id}`, { status: 'done' }],
      ['DELETE', `/api/items/${item.id}`, null],
      ['POST', `/api/items/${item.id}/messages`, { content: 'spoofed user msg' }],
      ['PUT', `/api/items/${item.id}/chat-preferences`, { harness: 'agy' }],
      ['PATCH', `/api/items/${item.id}/chat-preferences`, { harness: 'agy' }],
      ['POST', `/api/items/${item.id}/reset-chat`, {}],
      ['POST', '/api/repos/import', { repos: [{ runnerId: 'vps-1', path: '/tmp/repo' }] }],
      ['GET', '/api/terminal/status', null],
      ['GET', '/api/terminal/sessions', null],
      ['GET', '/api/auth/terminal-readiness', null],
      ['GET', '/api/auth/2fa/status', null],
      ['POST', '/api/auth/logout', { allSessions: true }],
      ['POST', `/api/sessions/${normalEnq.session.id}/cancel`, { force: true }],
      ['POST', '/api/sessions/00000000-0000-0000-0000-000000000000/cancel', {}],
    ];

    for (const [method, endpoint, body] of forbiddenCases) {
      const res = await fetch(`${baseUrl}${endpoint}`, {
        method,
        headers: runnerHeaders,
        body: body !== null ? JSON.stringify(body) : undefined,
      });
      const data = await res.json();
      assert.equal(res.status, 403, `${method} ${endpoint} must return 403 for runner token`);
      assert.equal(
        data.code,
        'FORBIDDEN_RUNNER_SCOPE',
        `${method} ${endpoint} must return FORBIDDEN_RUNNER_SCOPE (got ${data.code})`
      );
    }

    // Legitimate CLI / MCP / runner workflows continue working with runner token
    const projectsRes = await fetch(`${baseUrl}/api/projects`, { headers: runnerHeaders });
    assert.equal(projectsRes.status, 200);

    const createProjRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({ name: 'Gamma', slug: 'gamma' }),
    });
    assert.equal(createProjRes.status, 201);

    const createPropRes = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({
        mode: 'update',
        itemId: item.id,
        summary: 'Runner proposal allowed',
        payload: { append_note: 'ok' },
      }),
    });
    assert.equal(createPropRes.status, 201);

    const pingRes = await fetch(`${baseUrl}/api/runner/ping`, { headers: runnerHeaders });
    assert.equal(pingRes.status, 200);

    // Scoped Ask-Only Cancellation on POST /api/sessions/:id/cancel
    await store.ensureProjectAgent('beta');
    const askCreate = await fetch(`${baseUrl}/api/agent-bus/ask`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({
        sourceSessionId: normalEnq.session.id,
        targetItemId: 'AGENT-BETA',
        question: 'What is the API schema?',
      }),
    });
    assert.equal(askCreate.status, 201);
    const { session: askSession } = await askCreate.json();

    // Claim ask session so it is running (lets us verify force: false vs force: true!)
    await store.claimNextSession({ runnerId: 'vps-1', projects: ['beta'], askOnly: true });

    // Missing sourceSessionId -> 403 FORBIDDEN_RUNNER_SCOPE
    const cancelNoOwner = await fetch(`${baseUrl}/api/sessions/${askSession.id}/cancel`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({ force: false }),
    });
    assert.equal(cancelNoOwner.status, 403);
    assert.equal((await cancelNoOwner.json()).code, 'FORBIDDEN_RUNNER_SCOPE');

    // Wrong sourceSessionId -> 403 FORBIDDEN_RUNNER_SCOPE
    const cancelWrongOwner = await fetch(`${baseUrl}/api/sessions/${askSession.id}/cancel`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({ sourceSessionId: 'wrong-session-id', force: false }),
    });
    assert.equal(cancelWrongOwner.status, 403);
    assert.equal((await cancelWrongOwner.json()).code, 'FORBIDDEN_RUNNER_SCOPE');

    // Matching sourceSessionId (even if runner asks force: true) -> 200 & forced to force: false (soft cancel!)
    const cancelOwned = await fetch(`${baseUrl}/api/sessions/${askSession.id}/cancel`, {
      method: 'POST',
      headers: runnerHeaders,
      body: JSON.stringify({ sourceSessionId: normalEnq.session.id, force: true }),
    });
    assert.equal(cancelOwned.status, 200);
    const cancelOwnedData = await cancelOwned.json();
    assert.equal(cancelOwnedData.session.cancel_requested, true);
    assert.equal(
      cancelOwnedData.session.status,
      'running',
      'Runner-owned ask cancel must force force:false (soft cancel on running session)'
    );

    // End-to-end runBusAskCli timeout cancel succeeds via HandoffApiClient with runnerToken
    const cliClient = new HandoffApiClient({ serverUrl: baseUrl, runnerToken });
    let timedOutAskSid = '';
    await assert.rejects(
      () =>
        runBusAskCli({
          api: cliClient,
          targetItemId: 'AGENT-BETA',
          question: 'Timeout cancel test under authEnabled',
          sourceSessionId: normalEnq.session.id,
          timeoutSeconds: 0.12,
          pollWaitMs: 60,
        }),
      (err) => {
        assert.equal(err.code, 'BUS_ASK_TIMEOUT');
        timedOutAskSid = err.sessionId;
        return true;
      }
    );
    assert.ok(timedOutAskSid);
    const timedOutRec = await store.getSession(timedOutAskSid);
    assert.equal(timedOutRec.status, 'cancelled');

    // Operator cookie session CAN access human-only routes
    const { cookie } = await loginOperator(baseUrl, { password });
    const termStatus = await fetch(`${baseUrl}/api/terminal/status`, {
      headers: { Cookie: cookie },
    });
    assert.equal(termStatus.status, 200);

    const approveRes = await fetch(`${baseUrl}/api/proposals/${propRes.proposal.id}/approve`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(approveRes.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('BUG-011 H1: Trusted proxy guard blocks untrusted X-Forwarded-* spoofing and supports loopback, private, and CIDR modes', async () => {
  // Unit checks across all trust modes
  const reqFrom = (remoteAddress, headers = {}, encrypted = false) => ({
    socket: { remoteAddress, encrypted },
    headers,
  });

  // Missing remoteAddress fails closed even under trustProxy = 'all'
  assert.equal(isTrustedProxyRequest({ headers: {}, socket: {} }, 'all'), false);
  assert.equal(
    isRequestHttps({ headers: { 'x-forwarded-proto': 'https' }, socket: {} }, { trustProxy: 'all' }),
    false
  );

  // trustProxy: false rejects even loopback
  assert.equal(isTrustedProxyRequest(reqFrom('127.0.0.1'), false), false);
  assert.equal(isTrustedProxyRequest(reqFrom('127.0.0.1'), 'false'), false);

  // trustProxy: 'loopback' (default)
  assert.equal(isTrustedProxyRequest(reqFrom('127.0.0.1'), 'loopback'), true);
  assert.equal(isTrustedProxyRequest(reqFrom('::1'), 'loopback'), true);
  assert.equal(isTrustedProxyRequest(reqFrom('::ffff:127.0.0.1'), 'loopback'), true);
  assert.equal(isTrustedProxyRequest(reqFrom('172.18.0.2'), 'loopback'), false);
  assert.equal(isTrustedProxyRequest(reqFrom('203.0.113.5'), 'loopback'), false);

  // trustProxy: 'private' (Docker/Coolify/Traefik RFC1918 + ULA + link-local)
  assert.equal(isTrustedProxyRequest(reqFrom('172.18.0.2'), 'private'), true);
  assert.equal(isTrustedProxyRequest(reqFrom('::ffff:10.0.1.5'), 'private'), true);
  assert.equal(isTrustedProxyRequest(reqFrom('192.168.1.25'), 'private'), true);
  assert.equal(isTrustedProxyRequest(reqFrom('fc00::1'), 'private'), true);
  assert.equal(isTrustedProxyRequest(reqFrom('fe80::1%eth0'), 'private'), true);
  assert.equal(isTrustedProxyRequest(reqFrom('203.0.113.5'), 'private'), false);

  // Custom IP/CIDR allowlist
  assert.equal(isTrustedProxyRequest(reqFrom('10.20.5.9'), '10.20.0.0/16, 2001:db8::/32'), true);
  assert.equal(isTrustedProxyRequest(reqFrom('2001:db8::abcd'), '10.20.0.0/16, 2001:db8::/32'), true);
  assert.equal(isTrustedProxyRequest(reqFrom('10.21.5.9'), '10.20.0.0/16, 2001:db8::/32'), false);

  // Right-most untrusted hop in X-Forwarded-For prevents left-most spoofing
  const multiHopReq = reqFrom('172.17.0.3', {
    'x-forwarded-for': '1.2.3.4, 203.0.113.77, 10.0.0.8',
  });
  assert.equal(getClientIp(multiHopReq, { trustProxy: 'private' }), '203.0.113.77');
  // Untrusted peer ignores X-Forwarded-For completely
  assert.equal(
    getClientIp(
      reqFrom('198.51.100.9', { 'x-forwarded-for': '1.2.3.4' }),
      { trustProxy: 'private' }
    ),
    '198.51.100.9'
  );

  // X-Forwarded-Host / Proto gated by trustProxy
  const spoofHostReq = reqFrom('203.0.113.9', {
    host: 'real.example.com',
    'x-forwarded-host': 'evil.example.com',
    'x-forwarded-proto': 'https',
  });
  assert.equal(
    getExpectedRequestOrigin(spoofHostReq, { trustProxy: 'private' }),
    'http://real.example.com'
  );
  assert.equal(
    getExpectedRequestOrigin(
      reqFrom('172.17.0.2', {
        host: 'internal:3456',
        'x-forwarded-host': 'handoff.example.com',
        'x-forwarded-proto': 'https',
      }),
      { trustProxy: 'private' }
    ),
    'https://handoff.example.com'
  );

  // Direct TLS socket is always HTTPS even when trustProxy = false
  assert.equal(isRequestHttps(reqFrom('203.0.113.9', {}, true), { trustProxy: false }), true);

  // End-to-end server check with trustProxy: false: spoofed X-Forwarded-* cannot bypass rate limiter, HSTS, or HTTPS readiness
  const store = new MemoryDbStore();
  const password = 'proxy-guard-password-123';
  const { server, baseUrl } = await startTestServer(
    store,
    {
      trustProxy: false,
      auth: {
        username: 'admin',
        passwordHash: hashPassword(password),
        sessionSecret: 'b'.repeat(64),
      },
    },
    { nodeEnv: 'production' }
  );

  try {
    // Spoofed X-Forwarded-Proto: https must NOT produce HSTS when proxy is untrusted
    const healthRes = await fetch(`${baseUrl}/api/health`, {
      headers: { 'X-Forwarded-Proto': 'https' },
    });
    assert.equal(healthRes.headers.get('strict-transport-security'), null);

    // Rotating spoofed X-Forwarded-For must NOT bypass login rate limit (maxAttempts=10)
    for (let i = 0; i < 10; i++) {
      const fail = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Forwarded-For': `198.51.100.${i + 1}`,
        },
        body: JSON.stringify({ username: 'admin', password: 'wrong-password' }),
      });
      assert.equal(fail.status, 401);
    }
    const rateLimited = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Forwarded-For': '203.0.113.250',
      },
      body: JSON.stringify({ username: 'admin', password }),
    });
    assert.equal(rateLimited.status, 429);

    // Untrusted X-Forwarded-Proto: https cannot satisfy production WS upgrade HTTPS requirement
    const wsRes = await sendRawUpgrade(server.address().port, '/api/terminal/ws?runnerId=vps-1', {
      Origin: baseUrl,
      'X-Forwarded-Proto': 'https',
    });
    assert.equal(wsRes.status, 403);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // Config defaults & docker-compose.yml private default
  const prevTrust = process.env.HANDOFF_TRUST_PROXY;
  delete process.env.HANDOFF_TRUST_PROXY;
  try {
    assert.equal(getDefaultConfig().trustProxy, 'loopback');
  } finally {
    if (prevTrust !== undefined) process.env.HANDOFF_TRUST_PROXY = prevTrust;
  }
  const composeText = fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
  assert.match(composeText, /HANDOFF_TRUST_PROXY:\s*\$\{HANDOFF_TRUST_PROXY:-private\}/);
});

test('BUG-011 H2: REST CSRF / Origin validation blocks cross-origin, same-site sibling, form CSRF, cookie+Bearer, and enforces requireCsrfHeaders', async () => {
  // Unit checks for validateRestCsrfOrigin
  const makeReq = (method, headers = {}, remoteAddress = '127.0.0.1') => ({
    method,
    headers: { host: 'handoff.corp.example.com', ...headers },
    socket: { remoteAddress, encrypted: true },
  });

  // Safe methods always pass
  assert.equal(validateRestCsrfOrigin(makeReq('GET', { origin: 'https://evil.test' })).ok, true);
  assert.equal(validateRestCsrfOrigin(makeReq('HEAD', { 'sec-fetch-site': 'cross-site' })).ok, true);
  assert.equal(validateRestCsrfOrigin(makeReq('OPTIONS', { origin: 'null' })).ok, true);

  // Origin checks
  assert.equal(
    validateRestCsrfOrigin(makeReq('POST', { origin: 'https://evil.test' })).code,
    'CSRF_ORIGIN_REJECTED'
  );
  assert.equal(
    validateRestCsrfOrigin(makeReq('POST', { origin: 'null' })).code,
    'CSRF_ORIGIN_REJECTED'
  );
  assert.equal(
    validateRestCsrfOrigin(makeReq('POST', { origin: '' })).code,
    'CSRF_ORIGIN_REJECTED'
  );

  // Sec-Fetch-Site checks
  assert.equal(
    validateRestCsrfOrigin(
      makeReq('POST', {
        origin: 'https://handoff.corp.example.com',
        'sec-fetch-site': 'cross-site',
      })
    ).code,
    'CSRF_ORIGIN_REJECTED'
  );
  assert.equal(
    validateRestCsrfOrigin(makeReq('POST', { 'sec-fetch-site': 'same-site' })).code,
    'CSRF_ORIGIN_REJECTED'
  );
  assert.equal(
    validateRestCsrfOrigin(
      makeReq('POST', {
        origin: 'https://sibling.corp.example.com',
        'sec-fetch-site': 'same-site',
      })
    ).code,
    'CSRF_ORIGIN_REJECTED'
  );
  assert.equal(
    validateRestCsrfOrigin(
      makeReq('POST', {
        origin: 'https://handoff.corp.example.com',
        'sec-fetch-site': 'same-site',
      })
    ).ok,
    true
  );
  assert.equal(
    validateRestCsrfOrigin(makeReq('POST', { 'sec-fetch-site': 'none' })).code,
    'CSRF_ORIGIN_REJECTED'
  );
  assert.equal(
    validateRestCsrfOrigin(makeReq('POST', { 'sec-fetch-site': 'same-origin' })).ok,
    true
  );

  // Fallback Rule (d): standard mode vs requireCsrfHeaders
  assert.equal(
    validateRestCsrfOrigin(
      makeReq('POST', { 'content-type': 'application/x-www-form-urlencoded' })
    ).code,
    'CSRF_ORIGIN_REJECTED'
  );
  assert.equal(
    validateRestCsrfOrigin(makeReq('POST', { 'content-type': 'text/plain' })).code,
    'CSRF_ORIGIN_REJECTED'
  );
  assert.equal(
    validateRestCsrfOrigin(makeReq('POST', { 'content-type': 'application/json' })).ok,
    true
  );
  assert.equal(
    validateRestCsrfOrigin(makeReq('POST', { 'content-type': 'application/json' }), {
      requireCsrfHeaders: true,
    }).code,
    'CSRF_ORIGIN_REJECTED'
  );
  assert.equal(
    validateRestCsrfOrigin(
      makeReq('POST', { 'content-type': 'application/json', 'x-handoff-csrf': '1' }),
      { requireCsrfHeaders: true }
    ).ok,
    true
  );

  // End-to-end server test (standard mode + requireCsrfHeaders mode)
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo', slug: 'demo' });
  const password = 'csrf-password-12345';
  const runnerToken = 'csrf-runner-token-123';
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: {
      username: 'admin',
      passwordHash: hashPassword(password),
      sessionSecret: 'c'.repeat(64),
      requireCsrfHeaders: false,
    },
  });

  try {
    // Login CSRF: cross-origin rejected with 403 CSRF_ORIGIN_REJECTED
    const evilLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        Origin: 'https://evil.attacker.test',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ username: 'admin', password }),
    });
    assert.equal(evilLogin.status, 403);
    assert.equal((await evilLogin.json()).code, 'CSRF_ORIGIN_REJECTED');

    // Form-encoded login CSRF without Origin rejected
    const formLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `username=admin&password=${encodeURIComponent(password)}`,
    });
    assert.equal(formLogin.status, 403);
    assert.equal((await formLogin.json()).code, 'CSRF_ORIGIN_REJECTED');

    // Valid operator login
    const { res: okLogin, cookie } = await loginOperator(baseUrl, { password });
    assert.equal(okLogin.status, 200);

    // Cookie-authenticated mutation with cross-origin -> 403 CSRF_ORIGIN_REJECTED
    const crossOriginCreate = await fetch(`${baseUrl}/api/items`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: 'https://evil.attacker.test',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ project: 'demo', type: 'bug', title: 'csrf bug' }),
    });
    assert.equal(crossOriginCreate.status, 403);
    assert.equal((await crossOriginCreate.json()).code, 'CSRF_ORIGIN_REJECTED');

    // Cookie + Bearer combo MUST NOT bypass CSRF validation
    const cookiePlusBearer = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Authorization: `Bearer ${runnerToken}`,
        Origin: 'https://evil.attacker.test',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'Blocked', slug: 'blocked' }),
    });
    assert.equal(cookiePlusBearer.status, 403);
    assert.equal((await cookiePlusBearer.json()).code, 'CSRF_ORIGIN_REJECTED');

    // Cookie-less Bearer token IS exempted from CSRF checks
    const bearerOnly = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${runnerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: 'BearerOk', slug: 'bearer-ok' }),
    });
    assert.equal(bearerOnly.status, 201);

    // X-Handoff-CSRF: 1 allows bodyless cookie-authenticated POST
    const createdItem = await store.createItem({
      project: 'demo',
      type: 'bug',
      title: 'Resettable item',
    });
    const resetNoCsrf = await fetch(`${baseUrl}/api/items/${createdItem.id}/reset-chat`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    assert.equal(resetNoCsrf.status, 403);
    assert.equal((await resetNoCsrf.json()).code, 'CSRF_ORIGIN_REJECTED');

    const resetWithCsrf = await fetch(`${baseUrl}/api/items/${createdItem.id}/reset-chat`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-Handoff-CSRF': '1' },
    });
    assert.equal(resetWithCsrf.status, 200);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // Strict requireCsrfHeaders: true mode
  const strictStore = new MemoryDbStore();
  const { server: strictSrv, baseUrl: strictUrl } = await startTestServer(strictStore, {
    auth: {
      username: 'admin',
      passwordHash: hashPassword(password),
      sessionSecret: 'd'.repeat(64),
      requireCsrfHeaders: true,
    },
  });
  try {
    const bareJsonLogin = await fetch(`${strictUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password }),
    });
    assert.equal(bareJsonLogin.status, 403);
    assert.equal((await bareJsonLogin.json()).code, 'CSRF_ORIGIN_REJECTED');

    const csrfHeaderLogin = await loginOperator(strictUrl, {
      password,
      headers: { 'X-Handoff-CSRF': '1' },
    });
    assert.equal(csrfHeaderLogin.res.status, 200);
  } finally {
    await new Promise((resolve) => strictSrv.close(resolve));
  }

  // Verify public/js/api.js sends X-Handoff-CSRF: 1 on mutating requests
  const apiJs = fs.readFileSync(path.join(REPO_ROOT, 'public/js/api.js'), 'utf8');
  assert.match(apiJs, /['"]X-Handoff-CSRF['"]\s*\]\s*=\s*['"]1['"]/);
});

test('BUG-011 H3 & M1: Revocable sessions (single logout, allSessions epoch, 2FA disable), TTL/SameSite, DbStore parity, and health username redaction', async () => {
  // 1. Bounded createRevokedNonceStore pruning & FIFO eviction
  let unitNow = 1_700_000_000_000;
  const nonceStore = createRevokedNonceStore({ maxEntries: 2, nowFn: () => unitNow });
  nonceStore.revoke('n1', unitNow + 5_000);
  nonceStore.revoke('n2', unitNow + 10_000);
  assert.equal(nonceStore.isRevoked('n1'), true);
  assert.equal(nonceStore.isRevoked('n2'), true);
  // Adding n3 evicts oldest (n1)
  nonceStore.revoke('n3', unitNow + 15_000);
  assert.equal(nonceStore.isRevoked('n1'), false);
  assert.equal(nonceStore.isRevoked('n2'), true);
  assert.equal(nonceStore.isRevoked('n3'), true);
  // Expiry prunes n2
  unitNow += 11_000;
  assert.equal(nonceStore.isRevoked('n2'), false);
  assert.equal(nonceStore.isRevoked('n3'), true);

  // 2. signSessionToken / verifySessionToken epoch, nonce, and nowFn checks
  const secret = 'e'.repeat(64);
  const tok = signSessionToken(secret, {
    username: 'admin',
    ttlMs: 3600_000,
    epoch: 3,
    nowFn: () => unitNow,
  });
  const parsed = verifySessionToken(tok, secret, { expectedEpoch: 3, nowFn: () => unitNow });
  assert.equal(parsed.ep, 3);
  assert.ok(parsed.n);
  assert.equal(
    verifySessionToken(tok, secret, { expectedEpoch: 4, nowFn: () => unitNow }),
    null
  );
  assert.equal(
    verifySessionToken(tok, secret, {
      expectedEpoch: 3,
      nowFn: () => unitNow,
      isNonceRevoked: (n) => n === parsed.n,
    }),
    null
  );
  assert.equal(
    verifySessionToken(tok, secret, { expectedEpoch: 3, nowFn: () => unitNow + 3600_001 }),
    null
  );

  // 3. DbStore SQL contract parity with MemoryDbStore for auth_session_epoch
  const memStore = new MemoryDbStore();
  assert.equal(await memStore.getAuthSessionEpoch(), 1);
  assert.equal(await memStore.bumpAuthSessionEpoch(), 2);
  assert.equal(await memStore.getAuthSessionEpoch(), 2);

  let fakeRow = null;
  const sqlCalls = [];
  const fakeClient = {
    async query(sql, params = []) {
      sqlCalls.push({ sql, params });
      if (/BEGIN|COMMIT|ROLLBACK/i.test(sql)) return { rows: [] };
      if (/INSERT INTO app_settings[\s\S]*ON CONFLICT \(key\) DO NOTHING/i.test(sql)) {
        if (!fakeRow) fakeRow = { epoch: 1 };
        return { rows: [] };
      }
      if (/SELECT value FROM app_settings WHERE key = 'auth_session_epoch' FOR UPDATE/i.test(sql)) {
        return { rows: fakeRow ? [{ value: fakeRow }] : [] };
      }
      if (/SELECT value FROM app_settings WHERE key = \$1/i.test(sql)) {
        return { rows: fakeRow ? [{ value: fakeRow }] : [] };
      }
      if (/INSERT INTO app_settings[\s\S]*ON CONFLICT \(key\) DO UPDATE/i.test(sql)) {
        fakeRow = JSON.parse(params[1]);
        return { rows: [] };
      }
      return { rows: [] };
    },
    release() {},
  };
  const fakePool = {
    query: fakeClient.query,
    connect: async () => fakeClient,
  };
  const dbStore = new DbStore(fakePool);
  assert.equal(await dbStore.getAuthSessionEpoch(), 1);
  assert.equal(await dbStore.bumpAuthSessionEpoch(), 2);
  assert.equal(await dbStore.getAuthSessionEpoch(), 2);
  assert.ok(sqlCalls.some((c) => /FOR UPDATE/i.test(c.sql)));

  // 4. End-to-end server checks: M1 health redaction, TTL/SameSite, single logout, allSessions, 2FA disable
  let fakeNow = Date.UTC(2026, 11, 20, 10, 0, 0);
  const store = new MemoryDbStore();
  const password = 'session-revoke-password-123';
  const runnerToken = 'runner-revoke-test-token';
  const { server, baseUrl } = await startTestServer(
    store,
    {
      runnerToken,
      auth: {
        username: 'secret-operator-name',
        passwordHash: hashPassword(password),
        sessionSecret: 'f'.repeat(64),
        sessionTtlHours: 2,
        cookieSameSite: 'Strict',
      },
    },
    { nodeEnv: 'development', nowFn: () => fakeNow }
  );

  try {
    // M1: Unauthenticated GET /api/health MUST omit username
    const unauthHealth = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(unauthHealth.ok, true);
    assert.equal(unauthHealth.authEnabled, true);
    assert.equal(unauthHealth.authenticated, false);
    assert.equal(
      Object.prototype.hasOwnProperty.call(unauthHealth, 'username'),
      false,
      'Unauthenticated /api/health must omit username'
    );

    // Login two independent operator sessions (A and B)
    const loginA = await loginOperator(baseUrl, {
      username: 'secret-operator-name',
      password,
    });
    assert.equal(loginA.res.status, 200);
    assert.match(loginA.cookieHeader, /SameSite=Strict/);
    assert.match(loginA.cookieHeader, /Max-Age=7200/);

    const loginB = await loginOperator(baseUrl, {
      username: 'secret-operator-name',
      password,
    });
    assert.equal(loginB.res.status, 200);

    // M1: Authenticated GET /api/health includes username
    const authHealth = await (
      await fetch(`${baseUrl}/api/health`, { headers: { Cookie: loginA.cookie } })
    ).json();
    assert.equal(authHealth.authenticated, true);
    assert.equal(authHealth.username, 'secret-operator-name');

    // Single-session logout revokes cookieA immediately while keeping cookieB valid
    const logoutA = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: loginA.cookie, 'X-Handoff-CSRF': '1' },
    });
    assert.equal(logoutA.status, 200);
    assert.match(logoutA.headers.get('set-cookie') || '', /SameSite=Strict/);

    const replayA = await fetch(`${baseUrl}/api/items`, { headers: { Cookie: loginA.cookie } });
    assert.equal(replayA.status, 401);

    const stillValidB = await fetch(`${baseUrl}/api/items`, { headers: { Cookie: loginB.cookie } });
    assert.equal(stillValidB.status, 200);

    // Unauthenticated allSessions logout -> 401 AUTH_REQUIRED & does NOT bump epoch
    const epochBefore = await store.getAuthSessionEpoch();
    const unauthAll = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allSessions: true }),
    });
    assert.equal(unauthAll.status, 401);
    assert.equal(await store.getAuthSessionEpoch(), epochBefore);

    // Runner token allSessions logout -> 403 FORBIDDEN_RUNNER_SCOPE & does NOT bump epoch
    const runnerAll = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${runnerToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ allSessions: true }),
    });
    assert.equal(runnerAll.status, 403);
    assert.equal((await runnerAll.json()).code, 'FORBIDDEN_RUNNER_SCOPE');
    assert.equal(await store.getAuthSessionEpoch(), epochBefore);

    // Login session C and mint a terminal ticket, then revoke all sessions from session B
    const loginC = await loginOperator(baseUrl, {
      username: 'secret-operator-name',
      password,
    });
    const ticketRes = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: {
        Cookie: loginC.cookie,
        Origin: baseUrl,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ runnerId: 'vps-1', password }),
    });
    assert.equal(ticketRes.status, 201);
    const { ticket: issuedTicket } = await ticketRes.json();

    const logoutAll = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Cookie: loginB.cookie,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ allSessions: true }),
    });
    assert.equal(logoutAll.status, 200);
    assert.equal(await store.getAuthSessionEpoch(), epochBefore + 1);

    // Both B and C are immediately invalidated AND minted terminal tickets are cleared
    assert.equal(
      (await fetch(`${baseUrl}/api/items`, { headers: { Cookie: loginB.cookie } })).status,
      401
    );
    assert.equal(
      (await fetch(`${baseUrl}/api/items`, { headers: { Cookie: loginC.cookie } })).status,
      401
    );
    const ticketCheck = server.terminalTickets.consume(issuedTicket, {
      runnerId: 'vps-1',
      origin: baseUrl,
    });
    assert.equal(ticketCheck.ok, false);

    // 2FA disable bumps epoch and clears active tickets, invalidating prior sessions
    const loginD = await loginOperator(baseUrl, {
      username: 'secret-operator-name',
      password,
    });
    const enroll = await (
      await fetch(`${baseUrl}/api/auth/2fa/enroll`, {
        method: 'POST',
        headers: { Cookie: loginD.cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      })
    ).json();
    const enrollCode = generateTotp(enroll.secret, { timestampMs: fakeNow });
    const verified = await fetch(`${baseUrl}/api/auth/2fa/verify-enrollment`, {
      method: 'POST',
      headers: { Cookie: loginD.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: enrollCode }),
    });
    assert.equal(verified.status, 200);

    fakeNow += 30_000;
    const ticket2Code = generateTotp(enroll.secret, { timestampMs: fakeNow });
    const t2Res = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: {
        Cookie: loginD.cookie,
        Origin: baseUrl,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ runnerId: 'vps-1', totpCode: ticket2Code }),
    });
    assert.equal(t2Res.status, 201);
    const { ticket: ticketBeforeDisable } = await t2Res.json();

    fakeNow += 30_000;
    const disableCode = generateTotp(enroll.secret, { timestampMs: fakeNow });
    const epochBeforeDisable = await store.getAuthSessionEpoch();
    const disableRes = await fetch(`${baseUrl}/api/auth/2fa/disable`, {
      method: 'POST',
      headers: { Cookie: loginD.cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password, totpCode: disableCode }),
    });
    assert.equal(disableRes.status, 200);
    assert.equal(await store.getAuthSessionEpoch(), epochBeforeDisable + 1);
    assert.equal(
      (await fetch(`${baseUrl}/api/items`, { headers: { Cookie: loginD.cookie } })).status,
      401
    );
    assert.equal(
      server.terminalTickets.consume(ticketBeforeDisable, {
        runnerId: 'vps-1',
        origin: baseUrl,
      }).ok,
      false
    );

    // Session TTL expiration via nowFn (2 hours)
    const loginE = await loginOperator(baseUrl, {
      username: 'secret-operator-name',
      password,
    });
    assert.equal(
      (await fetch(`${baseUrl}/api/items`, { headers: { Cookie: loginE.cookie } })).status,
      200
    );
    fakeNow += 2 * 3600 * 1000 + 1000;
    assert.equal(
      (await fetch(`${baseUrl}/api/items`, { headers: { Cookie: loginE.cookie } })).status,
      401
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // Env override verification for loadConfig()
  const savedEnv = {
    HANDOFF_TRUST_PROXY: process.env.HANDOFF_TRUST_PROXY,
    HANDOFF_SESSION_TTL_HOURS: process.env.HANDOFF_SESSION_TTL_HOURS,
    HANDOFF_COOKIE_SAMESITE: process.env.HANDOFF_COOKIE_SAMESITE,
    HANDOFF_REQUIRE_CSRF_HEADERS: process.env.HANDOFF_REQUIRE_CSRF_HEADERS,
  };
  try {
    process.env.HANDOFF_TRUST_PROXY = 'private';
    process.env.HANDOFF_SESSION_TTL_HOURS = '24';
    process.env.HANDOFF_COOKIE_SAMESITE = 'strict';
    process.env.HANDOFF_REQUIRE_CSRF_HEADERS = 'true';
    const loaded = loadConfig();
    assert.equal(loaded.trustProxy, 'private');
    assert.equal(loaded.auth.sessionTtlHours, 24);
    assert.equal(loaded.auth.cookieSameSite, 'Strict');
    assert.equal(loaded.auth.requireCsrfHeaders, true);
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

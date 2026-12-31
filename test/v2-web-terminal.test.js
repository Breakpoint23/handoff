import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { WebSocketServer } from 'ws';
import { hashPassword } from '../src/core/auth.js';
import {
  buildSafeTerminalEnv,
  resolveSafeTerminalCwd,
  spawnPtySession,
  createPtySessionManager,
} from '../src/core/pty-bridge.js';
import { validateBrowserTerminalFrame } from '../src/core/terminal-relay.js';
import { createRunnerTerminalClient } from '../src/core/runner-terminal-client.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';
import {
  createTerminalController,
  MOBILE_TERMINAL_KEYS,
  encodeTerminalKeySequence,
  buildTerminalWsUrl,
  clampTerminalDrawerHeight,
  detectActiveProjectAgents,
  renderTerminalBusyBannerHtml,
  renderTerminalAuditHtml,
} from '../public/js/terminal.js';
import {
  TERMINAL_QUICK_SNIPPETS,
  TERMINAL_RIGHT_DOCK_MIN_VIEWPORT,
  clampTerminalFontSize,
  readTerminalFontSize,
  writeTerminalFontSize,
  clampTerminalDrawerWidth,
  normalizeTerminalDock,
  readTerminalDock,
  writeTerminalDock,
  resolveEffectiveTerminalDock,
  readTerminalDrawerWidth,
  writeTerminalDrawerWidth,
  shouldAutoShowKeybar,
  isTerminalToggleShortcut,
  isTerminalSearchShortcut,
  formatSearchMatchCount,
  sanitizeExternalHttpUrl,
  openSafeTerminalLink,
  buildSafeCdCommand,
  chunkTerminalPaste,
  shouldAutoConnectNewTab,
  hasActiveTerminalTab,
  computeGraceExpiresAtMs,
  formatTerminalGracePill,
  formatGraceConnectStatusLine,
  formatTargetPillLabel,
  renderTerminalTabsHtml,
  renderTargetPopoverHtml,
  renderQuickSnippetsHtml,
} from '../public/js/modules/terminal-ui.js';

function waitFor(predicate, { timeoutMs = 5000, intervalMs = 20 } = {}) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = async () => {
      try {
        const res = await predicate();
        if (res) return resolve(res);
      } catch (err) {
        return reject(err);
      }
      if (Date.now() - start > timeoutMs) {
        return reject(new Error('Timed out waiting for condition'));
      }
      setTimeout(check, intervalMs);
    };
    check();
  });
}

test('Migration 005_terminal_audit.sql is idempotent and defines terminal_sessions audit schema', () => {
  const sql = fs.readFileSync(
    path.resolve('src/db/migrations/005_terminal_audit.sql'),
    'utf8'
  );
  assert.match(sql, /CREATE TABLE IF NOT EXISTS terminal_sessions/i);
  for (const col of [
    'username',
    'ip',
    'runner_id',
    'cwd',
    'started_at',
    'ended_at',
    'close_reason',
  ]) {
    assert.match(sql, new RegExp(`\\b${col}\\b`, 'i'), `Missing column ${col}`);
  }
  assert.match(sql, /CREATE INDEX IF NOT EXISTS idx_terminal_sessions_started_at/i);
});

test('PTY bridge scrubs Handoff secrets, refuses root, supports live TIOCSWINSZ resize & Ctrl+C', async () => {
  // 1. Secret scrubbing unit check
  const safeEnv = buildSafeTerminalEnv({
    PATH: '/usr/bin:/bin',
    HOME: '/home/dev',
    HANDOFF_RUNNER_TOKEN: 'secret-runner-tok',
    DATABASE_URL: 'postgres://user:pass@host/db',
    HANDOFF_SESSION_SECRET: 'secret-session-key',
    HANDOFF_AUTH_PASSWORD: 'secret-password',
    HANDOFF_AUTH_PASSWORD_HASH: 'scrypt$salt$hash',
    PGPASSWORD: 'pg-secret',
    NORMAL_VAR: 'keep-me',
  });
  assert.equal(safeEnv.HANDOFF_RUNNER_TOKEN, undefined);
  assert.equal(safeEnv.DATABASE_URL, undefined);
  assert.equal(safeEnv.HANDOFF_SESSION_SECRET, undefined);
  assert.equal(safeEnv.HANDOFF_AUTH_PASSWORD, undefined);
  assert.equal(safeEnv.HANDOFF_AUTH_PASSWORD_HASH, undefined);
  assert.equal(safeEnv.PGPASSWORD, undefined);
  assert.equal(safeEnv.NORMAL_VAR, 'keep-me');
  assert.equal(safeEnv.TERM, 'xterm-256color');

  // 2. Root refusal
  assert.throws(
    () => spawnPtySession({ getUidFn: () => 0, getEuidFn: () => 0 }),
    (err) => err.code === 'ROOT_FORBIDDEN'
  );

  // 3. Safe CWD resolution rejects unmapped paths outside allowed roots
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-term-cwd-'));
  try {
    const resolvedMapped = resolveSafeTerminalCwd({
      project: 'demo',
      cwdByProject: { demo: tmpDir },
      projectsDir: tmpDir,
    });
    assert.equal(resolvedMapped, path.resolve(tmpDir));

    const blockedEtc = resolveSafeTerminalCwd({
      project: '',
      requestedCwd: '/etc',
      cwdByProject: { general: tmpDir },
      projectsDir: tmpDir,
    });
    assert.equal(blockedEtc, path.resolve(tmpDir));

    // 4. Real interactive python3 PTY test (TIOCSWINSZ + Ctrl+C + secret scrub)
    let readyInfo = null;
    let output = '';
    let exitInfo = null;

    const pty = spawnPtySession({
      cwd: tmpDir,
      cols: 90,
      rows: 25,
      env: {
        ...process.env,
        HANDOFF_RUNNER_TOKEN: 'SHOULD_NOT_LEAK_TOKEN',
        DATABASE_URL: 'SHOULD_NOT_LEAK_DB',
        HANDOFF_SESSION_SECRET: 'SHOULD_NOT_LEAK_SECRET',
      },
      onReady: (info) => {
        readyInfo = info;
      },
      onOutput: (chunk) => {
        output += chunk;
      },
      onExit: (info) => {
        exitInfo = info;
      },
    });

    await waitFor(() => Boolean(readyInfo));
    assert.equal(readyInfo.cols, 90);
    assert.equal(readyInfo.rows, 25);

    // Resize via TIOCSWINSZ and check stty size + scrubbed env + Ctrl+C on sleep
    pty.resize(132, 41);
    pty.write('sleep 30\n');
    await new Promise((r) => setTimeout(r, 120));
    pty.write('\x03'); // Ctrl+C interrupts sleep without killing shell
    pty.write('stty size\n');
    pty.write('printf "LEAK=%s|%s|%s:DONE\\n" "$HANDOFF_RUNNER_TOKEN" "$DATABASE_URL" "$HANDOFF_SESSION_SECRET"\n');
    pty.write('exit 0\n');

    await waitFor(() => Boolean(exitInfo), { timeoutMs: 5000 });
    assert.match(output, /41 132/, `Expected resized stty output "41 132", got: ${output}`);
    assert.ok(output.includes('LEAK=||:DONE'), `Expected scrubbed env marker, got: ${output}`);
    assert.ok(!output.includes('SHOULD_NOT_LEAK_TOKEN'));
    assert.ok(!output.includes('SHOULD_NOT_LEAK_DB'));
    assert.ok(!output.includes('SHOULD_NOT_LEAK_SECRET'));
    assert.equal(exitInfo.code, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PTY session manager enforces opt-in, max 2 concurrent sessions, idle timeout, and hard max duration', async () => {
  // Disabled by default
  const disabledMgr = createPtySessionManager({ enabled: false });
  assert.throws(
    () => disabledMgr.openSession({ sessionId: 's1', cwd: process.cwd() }),
    (err) => err.code === 'TERMINAL_DISABLED'
  );

  // Mock PTY factory for deterministic concurrency + timeout tests
  const createMockPty = ({ cwd, onReady, onExit }) => {
    let closed = false;
    setImmediate(() => onReady?.({ cwd, cols: 80, rows: 24, pid: 1234 }));
    return {
      cwd,
      write: () => !closed,
      resize: () => !closed,
      close(reason) {
        if (closed) return;
        closed = true;
        onExit?.({ code: 0, signal: '', reason });
      },
    };
  };

  // Max 2 concurrent sessions
  const exits = new Map();
  const mgr = createPtySessionManager({
    enabled: true,
    maxSessions: 2,
    idleTimeoutMs: 120,
    maxDurationMs: 260,
    ptySpawnFn: createMockPty,
    getUidFn: () => 1000,
    getEuidFn: () => 1000,
  });

  mgr.openSession({
    sessionId: 's1',
    cwd: '/tmp',
    onExit: (info) => exits.set('s1', info),
  });
  mgr.openSession({
    sessionId: 's2',
    cwd: '/tmp',
    onExit: (info) => exits.set('s2', info),
  });
  assert.equal(mgr.activeCount(), 2);

  assert.throws(
    () => mgr.openSession({ sessionId: 's3', cwd: '/tmp' }),
    (err) => err.code === 'MAX_SESSIONS_REACHED'
  );

  // Keep s2 busy past s1's idle timeout so s1 hits idle_timeout while s2 hits max_duration_exceeded
  const keepAlive = setInterval(() => {
    if (mgr.hasSession('s2')) mgr.writeInput('s2', 'a');
  }, 50);

  try {
    await waitFor(() => exits.has('s1'), { timeoutMs: 2000 });
    assert.equal(exits.get('s1').reason, 'idle_timeout');

    await waitFor(() => exits.has('s2'), { timeoutMs: 2000 });
    assert.equal(exits.get('s2').reason, 'max_duration_exceeded');
    assert.equal(mgr.activeCount(), 0);
  } finally {
    clearInterval(keepAlive);
  }
});

test('Structured browser terminal JSON frame validation enforces schema and size limits', () => {
  assert.equal(validateBrowserTerminalFrame('not-json').code, 'INVALID_JSON');
  assert.equal(validateBrowserTerminalFrame('{"type":"exec"}').code, 'UNKNOWN_FRAME_TYPE');
  assert.equal(validateBrowserTerminalFrame('{"type":"input","data":123}').code, 'INVALID_INPUT');
  assert.equal(validateBrowserTerminalFrame('{"type":"resize","cols":"bad"}').code, 'INVALID_RESIZE');
  assert.equal(
    validateBrowserTerminalFrame(JSON.stringify({ type: 'input', data: 'x'.repeat(20) }), {
      maxInputBytes: 10,
    }).code,
    'FRAME_TOO_LARGE'
  );

  const okResize = validateBrowserTerminalFrame('{"type":"resize","cols":999,"rows":1}');
  assert.equal(okResize.ok, true);
  assert.equal(okResize.frame.cols, 400);
  assert.equal(okResize.frame.rows, 5);
});

test('End-to-end outbound WS relay, Node 22 runner client, step-up ticket, rate limits, concurrency cap & audit log', async () => {
  const store = new MemoryDbStore();
  const password = 'terminal-strong-password-123';
  const runnerToken = 'runner-secret-token-xyz';
  const tmpProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-term-e2e-'));

  await store.createProject({ name: 'Demo App', slug: 'demo-app' });
  await store.upsertRunnerHeartbeat({
    id: 'vps-prod',
    name: 'VPS Prod',
    hostname: 'vps.local',
    capabilities: {
      projects: ['general', 'demo-app'],
      projectPaths: { general: tmpProjectDir, 'demo-app': tmpProjectDir },
      terminalEnabled: true,
    },
  });

  const { server, baseUrl } = await startTestServer(
    store,
    {
      runnerToken,
      auth: {
        username: 'admin',
        passwordHash: hashPassword(password),
        sessionSecret: 'a'.repeat(64),
      },
    },
    {
      nodeEnv: 'development',
      terminalRelayOptions: {
        maxInputMsgsPerSec: 10,
        maxInputBytes: 1024,
        maxSessionsPerRunner: 2,
      },
    }
  );

  const wsBaseUrl = baseUrl.replace(/^http:/, 'ws:');

  // 1. Runner tunnel must reject invalid/missing Bearer token
  const badRunnerWs = new WebSocket(`${wsBaseUrl}/api/runner/terminal/ws?runnerId=vps-prod`, {
    headers: { Authorization: 'Bearer wrong-token' },
  });
  await new Promise((resolve) => {
    badRunnerWs.addEventListener('error', () => resolve());
    badRunnerWs.addEventListener('close', () => resolve());
  });
  assert.equal(server.terminalRelay.getConnectedRunnerIds().length, 0);

  // 2. Start outbound Runner Terminal Client (Node 22 built-in WebSocket)
  const runnerClient = createRunnerTerminalClient({
    serverUrl: baseUrl,
    runnerId: 'vps-prod',
    token: runnerToken,
    enabled: true,
    getCwdContext: () => ({
      cwdByProject: { general: tmpProjectDir, 'demo-app': tmpProjectDir },
      projectsDir: tmpProjectDir,
    }),
    ptyOptions: {
      env: {
        ...process.env,
        HANDOFF_RUNNER_TOKEN: runnerToken,
        DATABASE_URL: 'postgres://leaked:no@db/handoff',
        HANDOFF_SESSION_SECRET: 'super-secret-session',
      },
    },
    logger: { log() {}, error() {} },
  });
  assert.equal(runnerClient.start(), true);

  try {
    await waitFor(() => runnerClient.isConnected() && server.terminalRelay.getConnectedRunnerIds().includes('vps-prod'));

    // 3. Login as browser operator
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];

    // Check /api/terminal/status reports runner connected
    const statusRes = await fetch(`${baseUrl}/api/terminal/status`, {
      headers: { Cookie: cookie },
    });
    assert.equal(statusRes.status, 200);
    const statusData = await statusRes.json();
    assert.equal(statusData.readiness.ready, true);
    const prodRunner = statusData.runners.find((r) => r.id === 'vps-prod');
    assert.equal(prodRunner.terminalConnected, true);

    // Helper to mint a step-up ticket
    const mintTicket = async () => {
      const tRes = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: baseUrl,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ runnerId: 'vps-prod', project: 'demo-app', password }),
      });
      assert.equal(tRes.status, 201);
      return (await tRes.json()).ticket;
    };

    // 4. Open Browser Terminal WebSocket #1
    const ticket1 = await mintTicket();
    const b1Messages = [];
    const b1Output = [];
    const b1 = new WebSocket(
      `${wsBaseUrl}/api/terminal/ws?runnerId=vps-prod&project=demo-app&cols=100&rows=28&ticket=${encodeURIComponent(ticket1)}`,
      { headers: { Origin: baseUrl } }
    );
    b1.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      b1Messages.push(msg);
      if (msg.type === 'output') b1Output.push(msg.data);
    });

    await waitFor(() => b1Messages.some((m) => m.type === 'ready'));
    const readyMsg = b1Messages.find((m) => m.type === 'ready');
    assert.equal(readyMsg.runnerId, 'vps-prod');
    assert.equal(readyMsg.cwd, path.resolve(tmpProjectDir));

    // Ping/pong works
    b1.send(JSON.stringify({ type: 'ping', ts: 12345 }));
    await waitFor(() => b1Messages.some((m) => m.type === 'pong' && m.ts === 12345));

    // Execute command via live PTY over WS relay and confirm scrubbed env + cwd
    b1.send(JSON.stringify({ type: 'resize', cols: 115, rows: 35 }));
    b1.send(
      JSON.stringify({
        type: 'input',
        data: 'pwd && stty size && printf "SEC=%s:%s\\n" "$HANDOFF_RUNNER_TOKEN" "$DATABASE_URL"\n',
      })
    );
    await waitFor(() => b1Output.join('').includes('SEC=:'), { timeoutMs: 5000 });
    const joined = b1Output.join('');
    assert.ok(joined.includes(path.resolve(tmpProjectDir)));
    assert.ok(joined.includes('35 115'));
    assert.ok(!joined.includes(runnerToken));
    assert.ok(!joined.includes('postgres://leaked'));

    // 5. Open Browser Terminal WebSocket #2 (allowed: max 2)
    const ticket2 = await mintTicket();
    const b2Messages = [];
    const b2 = new WebSocket(
      `${wsBaseUrl}/api/terminal/ws?runnerId=vps-prod&project=demo-app&ticket=${encodeURIComponent(ticket2)}`,
      { headers: { Origin: baseUrl } }
    );
    b2.addEventListener('message', (ev) => b2Messages.push(JSON.parse(ev.data)));
    await waitFor(() => b2Messages.some((m) => m.type === 'ready'));

    // 6. Browser Terminal WebSocket #3 must be rejected (max 2 concurrent sessions)
    const ticket3 = await mintTicket();
    const b3Messages = [];
    let b3ClosedCode = null;
    const b3 = new WebSocket(
      `${wsBaseUrl}/api/terminal/ws?runnerId=vps-prod&project=demo-app&ticket=${encodeURIComponent(ticket3)}`,
      { headers: { Origin: baseUrl } }
    );
    b3.addEventListener('message', (ev) => b3Messages.push(JSON.parse(ev.data)));
    b3.addEventListener('close', (ev) => {
      b3ClosedCode = ev.code;
    });
    await waitFor(() => b3ClosedCode !== null);
    assert.equal(b3ClosedCode, 4429);
    assert.ok(b3Messages.some((m) => m.type === 'error' && m.code === 'MAX_SESSIONS_REACHED'));

    // 7. Rate limit enforcement on b2 (>10 input msgs/sec)
    for (let i = 0; i < 14; i++) {
      b2.send(JSON.stringify({ type: 'input', data: 'a' }));
    }
    await waitFor(() => b2Messages.some((m) => m.type === 'error' && m.code === 'RATE_LIMITED'));

    // 8. Clean close of b1 and verify audit log records started_at, ended_at, close_reason
    b1.send(JSON.stringify({ type: 'close', reason: 'operator_done' }));
    await waitFor(() => b1.readyState === 3);

    b2.close(1000, 'test_end');
    await waitFor(() => b2.readyState === 3);

    await waitFor(async () => {
      const list = await store.listTerminalSessions({ limit: 10 });
      return list.length >= 2 && list.every((s) => s.status === 'closed' && s.ended_at);
    });

    const auditRes = await fetch(`${baseUrl}/api/terminal/sessions?limit=10`, {
      headers: { Cookie: cookie },
    });
    assert.equal(auditRes.status, 200);
    const auditData = await auditRes.json();
    assert.equal(auditData.sessions.length, 2);
    const s1Audit = auditData.sessions.find((s) => s.id === readyMsg.sessionId);
    assert.ok(s1Audit);
    assert.equal(s1Audit.username, 'admin');
    assert.equal(s1Audit.runner_id, 'vps-prod');
    assert.equal(s1Audit.cwd, path.resolve(tmpProjectDir));
    assert.ok(s1Audit.started_at);
    assert.ok(s1Audit.ended_at);
    assert.equal(s1Audit.close_reason, 'operator_done');
  } finally {
    runnerClient.stop('test_cleanup');
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpProjectDir, { recursive: true, force: true });
  }
});

test('Host runner advertises terminalEnabled=false by default and blocks root opt-in in heartbeat capabilities', async () => {
  const store = new MemoryDbStore();
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken: '',
    auth: { password: '', passwordHash: '' },
  });
  try {
    // Default (opt-out)
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerId: 'runner-default',
        runnerName: 'Default Runner',
        projectPaths: {},
        terminal: { enabled: false },
        runner: {},
      },
      once: true,
      dryRun: true,
      reloadConfig: false,
      detectHarnessesFn: async () => ({ defaultHarness: 'agy', harnesses: [], installedIds: [] }),
      probeQuotasFn: async () => null,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      logger: { log() {}, error() {} },
    });

    // Root opt-in must refuse
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerId: 'runner-root',
        runnerName: 'Root Runner',
        projectPaths: {},
        terminal: { enabled: true },
        runner: {},
      },
      once: true,
      dryRun: true,
      reloadConfig: false,
      terminalClientOptions: { getUidFn: () => 0, getEuidFn: () => 0 },
      detectHarnessesFn: async () => ({ defaultHarness: 'agy', harnesses: [], installedIds: [] }),
      probeQuotasFn: async () => null,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      logger: { log() {}, error() {} },
    });

    const dash = await store.getRunnerDashboard();
    const defRunner = dash.runners.find((r) => r.id === 'runner-default');
    const rootRunner = dash.runners.find((r) => r.id === 'runner-root');
    assert.equal(defRunner.capabilities.terminalEnabled, false);
    assert.equal(rootRunner.capabilities.terminalEnabled, false);
    assert.equal(rootRunner.capabilities.terminalBlockedReason, 'root_forbidden');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Vendored xterm.js assets are served locally with strict CSP and UI terminal helpers work safely', async () => {
  // Verify zero external CDN links in index.html + draggable resize handle present
  const indexHtml = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  assert.ok(indexHtml.includes('./vendor/xterm.css'));
  assert.ok(indexHtml.includes('id="terminalResizeHandle"'));
  assert.ok(!/https?:\/\/[^\s"']*(cdn|unpkg|jsdelivr|cloudflare)/i.test(indexHtml));
  assert.equal(clampTerminalDrawerHeight(100, 1000), 200);
  assert.equal(clampTerminalDrawerHeight(600, 1000), 600);
  assert.equal(clampTerminalDrawerHeight(1500, 1000), 920);

  // Verify static server serves vendored ESM modules + CSS with strict CSP
  const store = new MemoryDbStore();
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken: '',
    auth: { password: '', passwordHash: '' },
  });
  try {
    for (const [asset, expectedType] of [
      ['/vendor/xterm.mjs', 'application/javascript'],
      ['/vendor/addon-fit.mjs', 'application/javascript'],
      ['/vendor/addon-search.mjs', 'application/javascript'],
      ['/vendor/addon-web-links.mjs', 'application/javascript'],
      ['/vendor/xterm.css', 'text/css'],
    ]) {
      const res = await fetch(`${baseUrl}${asset}`);
      assert.equal(res.status, 200, `Expected 200 for ${asset}`);
      assert.ok(res.headers.get('content-type').includes(expectedType));
      assert.ok(res.headers.get('content-security-policy').includes("script-src 'self'"));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  // Pure UI helper checks
  assert.ok(MOBILE_TERMINAL_KEYS.length >= 7);
  assert.equal(encodeTerminalKeySequence('ctrl_c'), '\x03');
  assert.equal(encodeTerminalKeySequence('tab'), '\t');
  assert.equal(encodeTerminalKeySequence('esc'), '\x1b');
  assert.equal(encodeTerminalKeySequence('up'), '\x1b[A');
  assert.equal(encodeTerminalKeySequence('down'), '\x1b[B');
  assert.equal(encodeTerminalKeySequence('left'), '\x1b[D');
  assert.equal(encodeTerminalKeySequence('right'), '\x1b[C');

  const wsUrl = buildTerminalWsUrl(
    { protocol: 'https:', host: 'handoff.example.com' },
    { runnerId: 'vps-1', ticket: 'tok-abc', project: 'handoff', cols: 120, rows: 36 }
  );
  assert.ok(wsUrl.startsWith('wss://handoff.example.com/api/terminal/ws?'));
  assert.ok(wsUrl.includes('runnerId=vps-1'));
  assert.ok(wsUrl.includes('ticket=tok-abc'));

  const busy = detectActiveProjectAgents(
    {
      active: [
        { id: 's1', item_id: 'FEAT-022', project: 'handoff', action: 'orchestrate', harness: 'agy', status: 'running' },
        { id: 's2', item_id: 'BUG-001', project: 'other', action: 'implement', harness: 'agy', status: 'running' },
      ],
    },
    'handoff'
  );
  assert.equal(busy.length, 1);
  const bannerHtml = renderTerminalBusyBannerHtml(busy, '<script>x</script>');
  assert.ok(bannerHtml.includes('FEAT-022'));
  assert.ok(!bannerHtml.includes('<script>x</script>'));

  const auditHtml = renderTerminalAuditHtml([
    {
      id: 'ts-1',
      username: '<img src=x onerror=1>',
      ip: '203.0.113.5',
      runner_id: 'vps-1',
      cwd: '/home/dev/github/handoff',
      status: 'closed',
      started_at: '2026-12-14T18:00:00Z',
      ended_at: '2026-12-14T18:05:00Z',
      close_reason: 'client_closed',
      exit_code: 0,
    },
  ]);
  assert.ok(auditHtml.includes('203.0.113.5'));
  assert.ok(auditHtml.includes('client_closed'));
  assert.ok(!auditHtml.includes('<img src=x onerror=1>'));
});

test('Web Terminal Phase 1 UI helpers: 1-line header, live cd quoting, desktop keybar toggle, font size, Ctrl+Backtick, multi-tab cap, quick snippets & strict CSP', () => {
  const indexHtml = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  // Strict CSP: zero inline on* event handlers anywhere in public/index.html
  assert.ok(!/\son[a-z]+\s*=/i.test(indexHtml), 'Found forbidden inline event handler in index.html');
  for (const id of [
    'btnTerminalTargetPill',
    'terminalTargetPopover',
    'terminalTabList',
    'btnTerminalSnippets',
    'terminalSnippetsPopover',
    'btnTerminalKeybarToggle',
    'btnTerminalOverflow',
    'terminalOverflowPopover',
    'btnTerminalFontDec',
    'btnTerminalFontInc',
    'btnTerminalCopy',
    'btnTerminalPaste',
    'btnTerminalClear',
    'settingsTerminalGraceSelect',
    'btnRevokeTerminalGrace',
  ]) {
    assert.ok(indexHtml.includes(`id="${id}"`), `Missing expected terminal Phase 1 element #${id}`);
  }
  assert.ok(
    indexHtml.includes('class="term-keybar hidden" id="terminalKeyBar"'),
    'Keybar should start hidden by default on desktop'
  );

  // Live cd POSIX-safe quoting & control-char injection rejection
  assert.equal(buildSafeCdCommand('/home/dev/github/handoff'), "cd -- '/home/dev/github/handoff'\n");
  assert.equal(
    buildSafeCdCommand("/home/dev/bob's repo"),
    "cd -- '/home/dev/bob'\\''s repo'\n"
  );
  assert.equal(buildSafeCdCommand('/tmp/ok\nrm -rf /'), '');
  assert.equal(buildSafeCdCommand('/tmp/ok\rwhoami'), '');
  assert.equal(buildSafeCdCommand('/tmp/ok\0bad'), '');
  assert.equal(buildSafeCdCommand(''), '');

  // Target pill & popover hide runner picker when <= 1 runner exists
  const singleRunner = [
    {
      id: 'vps-1',
      name: 'prod-vps',
      isOnline: true,
      terminalConnected: true,
      terminalEnabled: true,
      activeSessions: 1,
      maxSessions: 2,
      projectPaths: { handoff: '/home/dev/github/handoff', general: '/home/dev/github' },
      projectsDir: '/home/dev/github',
    },
  ];
  assert.equal(
    formatTargetPillLabel({ runner: singleRunner[0], project: 'handoff', showRunner: false }),
    'handoff'
  );
  assert.equal(
    formatTargetPillLabel({ runner: singleRunner[0], project: 'handoff', showRunner: true }),
    'prod-vps · handoff'
  );

  const singlePopoverHtml = renderTargetPopoverHtml({
    runners: singleRunner,
    selectedRunnerId: 'vps-1',
    selectedProject: 'handoff',
    connected: true,
    cwd: '/home/dev/github/handoff',
  });
  assert.ok(!singlePopoverHtml.includes('data-term-pick-runner'));
  assert.ok(singlePopoverHtml.includes('click to live cd'));
  assert.ok(singlePopoverHtml.includes('term-cd-badge'));
  assert.ok(!/\son[a-z]+\s*=/i.test(singlePopoverHtml));

  const multiPopoverHtml = renderTargetPopoverHtml({
    runners: [
      singleRunner[0],
      { ...singleRunner[0], id: 'vps-2', name: 'staging-vps', activeSessions: 0 },
    ],
    selectedRunnerId: 'vps-1',
    selectedProject: 'handoff',
    connected: false,
  });
  assert.ok(multiPopoverHtml.includes('data-term-pick-runner="vps-1"'));
  assert.ok(multiPopoverHtml.includes('data-term-pick-runner="vps-2"'));

  // Desktop-hidden keybar with mobile/touch auto-show and user override
  assert.equal(shouldAutoShowKeybar({ isTouch: false, viewportWidth: 1440 }), false);
  assert.equal(shouldAutoShowKeybar({ isTouch: true, viewportWidth: 1440 }), true);
  assert.equal(shouldAutoShowKeybar({ isTouch: false, viewportWidth: 640 }), true);
  assert.equal(shouldAutoShowKeybar({ isTouch: false, viewportWidth: 1440, userOverride: true }), true);
  assert.equal(shouldAutoShowKeybar({ isTouch: true, viewportWidth: 390, userOverride: false }), false);

  // Font size clamping & localStorage persistence
  const mem = new Map();
  const mockStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
  };
  assert.equal(clampTerminalFontSize(6), 10);
  assert.equal(clampTerminalFontSize(30), 22);
  assert.equal(readTerminalFontSize({ storage: mockStorage, viewportWidth: 1280 }), 13);
  writeTerminalFontSize(16, mockStorage);
  assert.equal(readTerminalFontSize({ storage: mockStorage, viewportWidth: 1280 }), 16);

  // Ctrl+Backtick shortcut matching
  assert.equal(isTerminalToggleShortcut({ ctrlKey: true, code: 'Backquote', key: '`' }), true);
  assert.equal(isTerminalToggleShortcut({ ctrlKey: true, key: '`' }), true);
  assert.equal(isTerminalToggleShortcut({ metaKey: true, code: 'Backquote', key: '`' }), false);
  assert.equal(isTerminalToggleShortcut({ ctrlKey: false, code: 'Backquote', key: '`' }), false);
  assert.equal(isTerminalToggleShortcut({ ctrlKey: true, shiftKey: true, code: 'Backquote', key: '~' }), false);

  // Multi-tab strip up to maxSessions=2
  const oneTabHtml = renderTerminalTabsHtml(
    [{ id: 't1', label: 'Shell 1', project: 'handoff', connected: true }],
    't1',
    { maxSessions: 2 }
  );
  assert.ok(oneTabHtml.includes('Shell 1'));
  assert.ok(oneTabHtml.includes('id="btnTerminalNewTab"'));
  assert.ok(!oneTabHtml.includes('disabled'));

  const twoTabsHtml = renderTerminalTabsHtml(
    [
      { id: 't1', label: 'Shell 1', project: 'handoff', connected: true },
      { id: 't2', label: 'Shell 2', project: 'general', connected: false },
    ],
    't2',
    { maxSessions: 2 }
  );
  assert.ok(twoTabsHtml.includes('Shell 1'));
  assert.ok(twoTabsHtml.includes('Shell 2'));
  assert.ok(twoTabsHtml.includes('disabled'));

  // Quick snippets popover escaping & coverage
  assert.ok(TERMINAL_QUICK_SNIPPETS.some((s) => s.command.includes('git status')));
  assert.ok(TERMINAL_QUICK_SNIPPETS.some((s) => s.command.includes('npm test')));
  assert.ok(TERMINAL_QUICK_SNIPPETS.some((s) => s.command.includes('journalctl')));
  assert.ok(TERMINAL_QUICK_SNIPPETS.some((s) => s.command.includes('systemctl')));
  const safeSnippetsHtml = renderQuickSnippetsHtml(TERMINAL_QUICK_SNIPPETS, { connected: true });
  assert.ok(safeSnippetsHtml.includes('data-snippet-run="git_status"'));
  assert.ok(safeSnippetsHtml.includes('data-snippet-insert="git_status"'));
  assert.ok(!/\son[a-z]+\s*=/i.test(safeSnippetsHtml));

  const xssSnippetsHtml = renderQuickSnippetsHtml(
    [{ id: 'xss', label: '<b>bad</b>', command: '<img src=x onerror=1>' }],
    { connected: true }
  );
  assert.ok(!xssSnippetsHtml.includes('<img src=x onerror=1>'));
  assert.ok(xssSnippetsHtml.includes('&lt;img src=x onerror=1&gt;'));
  assert.ok(!xssSnippetsHtml.includes('<b>bad</b>'));

  // Large clipboard paste chunking stays under relay frame limit
  const big = '🚀'.repeat(400); // 1600 bytes
  const chunks = chunkTerminalPaste(big, 500);
  assert.ok(chunks.length >= 4);
  assert.equal(chunks.join(''), big);
  for (const c of chunks) {
    assert.ok(Buffer.byteLength(c, 'utf8') <= 500);
  }
});

test('Web Terminal Phase 2: Bottom/Right split dock helpers, mobile fallback, vendored search/web-links addons & strict CSP', async () => {
  const indexHtml = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  // Strict CSP: zero inline on* handlers and zero external CDN links
  assert.ok(!/\son[a-z]+\s*=/i.test(indexHtml), 'Found forbidden inline event handler in index.html');
  assert.ok(!/https?:\/\/[^\s"']*(cdn|unpkg|jsdelivr|cloudflare)/i.test(indexHtml));
  for (const id of [
    'btnTerminalSearch',
    'btnTerminalDockToggle',
    'terminalSearchBar',
    'terminalSearchInput',
    'terminalSearchCount',
    'btnTerminalSearchCase',
    'btnTerminalSearchPrev',
    'btnTerminalSearchNext',
    'btnTerminalSearchClose',
  ]) {
    assert.ok(indexHtml.includes(`id="${id}"`), `Missing expected terminal Phase 2 element #${id}`);
  }

  // Self-hosted vendored addon ESM imports & strict CSP hygiene
  const [searchMod, webLinksMod] = await Promise.all([
    import('../public/vendor/addon-search.mjs'),
    import('../public/vendor/addon-web-links.mjs'),
  ]);
  assert.equal(typeof searchMod.SearchAddon, 'function');
  assert.equal(typeof webLinksMod.WebLinksAddon, 'function');

  for (const vendorFile of ['public/vendor/addon-search.mjs', 'public/vendor/addon-web-links.mjs']) {
    const src = fs.readFileSync(path.resolve(vendorFile), 'utf8');
    assert.ok(!/\beval\s*\(|new\s+Function\s*\(/.test(src), `Unsafe dynamic eval found in ${vendorFile}`);
    assert.ok(!/https?:\/\/[^\s"']*(cdn|unpkg|jsdelivr|cloudflare)/i.test(src));
  }

  // Dock preference normalization, persistence & narrow-viewport fallback
  const mem = new Map();
  const mockStorage = {
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };

  assert.equal(normalizeTerminalDock('right'), 'right');
  assert.equal(normalizeTerminalDock('RIGHT'), 'right');
  assert.equal(normalizeTerminalDock('bottom'), 'bottom');
  assert.equal(normalizeTerminalDock('left'), 'bottom');
  assert.equal(normalizeTerminalDock(''), 'bottom');

  assert.equal(readTerminalDock({ storage: mockStorage }), 'bottom');
  assert.equal(writeTerminalDock('right', mockStorage), 'right');
  assert.equal(readTerminalDock({ storage: mockStorage }), 'right');

  assert.equal(resolveEffectiveTerminalDock('right', TERMINAL_RIGHT_DOCK_MIN_VIEWPORT), 'right');
  assert.equal(resolveEffectiveTerminalDock('right', 1440), 'right');
  assert.equal(resolveEffectiveTerminalDock('right', TERMINAL_RIGHT_DOCK_MIN_VIEWPORT - 1), 'bottom');
  assert.equal(resolveEffectiveTerminalDock('right', 390), 'bottom');
  assert.equal(resolveEffectiveTerminalDock('bottom', 1440), 'bottom');

  // Right-dock width clamping, persistence & reset
  assert.equal(clampTerminalDrawerWidth(200, 1440), 340);
  assert.equal(clampTerminalDrawerWidth(520, 1440), 520);
  assert.equal(clampTerminalDrawerWidth(1400, 1440), 1080);
  const defaultWidth = clampTerminalDrawerWidth(null, 1440);
  assert.ok(defaultWidth >= 340 && defaultWidth <= 540);

  assert.equal(readTerminalDrawerWidth({ storage: mockStorage, viewportWidth: 1440 }), null);
  assert.equal(writeTerminalDrawerWidth(610, { storage: mockStorage, viewportWidth: 1440 }), 610);
  assert.equal(readTerminalDrawerWidth({ storage: mockStorage, viewportWidth: 1440 }), 610);
  assert.equal(writeTerminalDrawerWidth(null, { storage: mockStorage, viewportWidth: 1440 }), null);
  assert.equal(readTerminalDrawerWidth({ storage: mockStorage, viewportWidth: 1440 }), null);

  // Ctrl+F / Cmd+F shortcut matching & match count formatting
  assert.equal(isTerminalSearchShortcut({ ctrlKey: true, key: 'f' }), true);
  assert.equal(isTerminalSearchShortcut({ metaKey: true, code: 'KeyF', key: 'f' }), true);
  assert.equal(isTerminalSearchShortcut({ ctrlKey: true, shiftKey: true, key: 'F' }), false);
  assert.equal(isTerminalSearchShortcut({ ctrlKey: true, altKey: true, key: 'f' }), false);
  assert.equal(isTerminalSearchShortcut({ key: 'f' }), false);

  assert.equal(formatSearchMatchCount(-1, 0, ''), '');
  assert.equal(formatSearchMatchCount(-1, 0, 'err'), 'No matches');
  assert.equal(formatSearchMatchCount(0, 5, 'err'), '1 / 5');
  assert.equal(formatSearchMatchCount(2, 12, 'err'), '3 / 12');
  assert.equal(formatSearchMatchCount(-1, 1, 'err'), '1 match');
  assert.equal(formatSearchMatchCount(-1, 4, 'err'), '4 matches');

  // Safe external http/https web-links sanitization & noopener noreferrer opening
  assert.equal(
    sanitizeExternalHttpUrl('https://github.com/Breakpoint23/handoff/pull/3?tab=files#diff'),
    'https://github.com/Breakpoint23/handoff/pull/3?tab=files#diff'
  );
  assert.equal(sanitizeExternalHttpUrl('http://127.0.0.1:3456/health'), 'http://127.0.0.1:3456/health');
  assert.equal(sanitizeExternalHttpUrl('javascript:alert(1)'), '');
  assert.equal(sanitizeExternalHttpUrl('data:text/html,<script>alert(1)</script>'), '');
  assert.equal(sanitizeExternalHttpUrl('file:///etc/passwd'), '');
  assert.equal(sanitizeExternalHttpUrl('https://example.com/\nfoo'), '');
  assert.equal(sanitizeExternalHttpUrl('not a url'), '');

  const createdAnchors = [];
  const mockDoc = {
    createElement(tag) {
      const node = { tag, href: '', target: '', rel: '', clicked: false, click() { this.clicked = true; } };
      createdAnchors.push(node);
      return node;
    },
  };
  assert.equal(openSafeTerminalLink('https://example.com/docs', { documentRef: mockDoc }), true);
  assert.equal(createdAnchors.length, 1);
  assert.equal(createdAnchors[0].tag, 'a');
  assert.equal(createdAnchors[0].href, 'https://example.com/docs');
  assert.equal(createdAnchors[0].target, '_blank');
  assert.equal(createdAnchors[0].rel, 'noopener noreferrer');
  assert.equal(createdAnchors[0].clicked, true);

  assert.equal(openSafeTerminalLink('javascript:alert(1)', { documentRef: mockDoc }), false);
  assert.equal(createdAnchors.length, 1);
});

test('BUG-004: Web Terminal grace helpers, + tab auto-connect guard, header lock pill & strict CSP', () => {
  const indexHtml = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  assert.ok(!/\son[a-z]+\s*=/i.test(indexHtml), 'Found forbidden inline event handler in index.html');
  assert.ok(indexHtml.includes('id="btnTerminalGraceLock"'), 'Missing #btnTerminalGraceLock in index.html');
  assert.ok(indexHtml.includes('id="terminalGraceLabel"'), 'Missing #terminalGraceLabel in index.html');
  assert.ok(
    indexHtml.includes('class="term-grace-pill hidden"'),
    'Header grace lock pill should start hidden by default'
  );
  assert.ok(!/id="btnTerminalGraceLock"[^>]*style=/i.test(indexHtml), 'Inline style forbidden on lock pill');

  const onlineRunner = { id: 'vps-1', isOnline: true, terminalConnected: true };
  const offlineRunner = { id: 'vps-1', isOnline: false, terminalConnected: false };

  // + tab auto-connect guard
  assert.equal(shouldAutoConnectNewTab([], onlineRunner), false);
  assert.equal(shouldAutoConnectNewTab([{ id: 't1', connected: false, connecting: false }], onlineRunner), false);
  assert.equal(shouldAutoConnectNewTab([{ id: 't1', connected: false, connecting: true }], onlineRunner), false);
  assert.equal(shouldAutoConnectNewTab([{ id: 't1', connected: true, connecting: false }], offlineRunner), false);
  assert.equal(shouldAutoConnectNewTab([{ id: 't1', connected: true, connecting: false }], onlineRunner), true);

  // Active tab detection
  assert.equal(hasActiveTerminalTab([{ id: 't1', connected: false, connecting: false }]), false);
  assert.equal(hasActiveTerminalTab([{ id: 't1', connected: true, connecting: false }]), true);
  assert.equal(hasActiveTerminalTab([{ id: 't1', connected: false, connecting: true }]), true);
  assert.equal(hasActiveTerminalTab([{ id: 't1', connected: true, connecting: false }], 't1'), false);

  // Clock-skew-safe grace expiry computation
  const now = 1_700_000_000_000;
  assert.equal(computeGraceExpiresAtMs(null, now), 0);
  assert.equal(computeGraceExpiresAtMs({ stepUpGraceActive: false, stepUpGraceRemainingSeconds: 600 }, now), 0);
  assert.equal(
    computeGraceExpiresAtMs({ stepUpGraceActive: true, stepUpGraceRemainingSeconds: 1140 }, now),
    now + 1140 * 1000
  );
  assert.equal(
    computeGraceExpiresAtMs({ active: true, expiresAt: new Date(now + 300_000).toISOString() }, now),
    now + 300_000
  );

  // Header lock pill formatting
  const hiddenPill = formatTerminalGracePill({ expiresAtMs: now - 1000, nowMs: now });
  assert.equal(hiddenPill.visible, false);
  assert.equal(hiddenPill.label, '');

  const activePill = formatTerminalGracePill({ expiresAtMs: now + 18 * 60_000 + 5_000, nowMs: now });
  assert.equal(activePill.visible, true);
  assert.equal(activePill.label, '19m');
  assert.match(activePill.title, /19m left/i);
  assert.match(activePill.title, /click to lock now/i);

  const subMinPill = formatTerminalGracePill({ expiresAtMs: now + 42_000, nowMs: now });
  assert.equal(subMinPill.visible, true);
  assert.equal(subMinPill.label, '<1m');

  // xterm grace connection notice
  const line18m = formatGraceConnectStatusLine(18 * 60);
  assert.match(line18m, /verified step-up grace session/i);
  assert.match(line18m, /18m left/i);
  const lineSubMin = formatGraceConnectStatusLine(35);
  assert.match(lineSubMin, /<1m left/i);
});

test('BUG-004: Controller revokes grace on last disconnect/close, guards + tab, renders lock pill & prints xterm grace line', async () => {
  const store = new MemoryDbStore();
  const password = 'terminal-grace-password-456';
  let fakeNow = Date.parse('2026-12-16T06:00:00Z');
  const { server, baseUrl } = await startTestServer(
    store,
    {
      runnerToken: 'runner-tok-grace',
      auth: {
        username: 'admin',
        passwordHash: hashPassword(password),
        sessionSecret: 'b'.repeat(64),
      },
    },
    {
      nodeEnv: 'development',
      nowFn: () => fakeNow,
    }
  );

  function createMockEl(id) {
    const classes = new Set();
    const attrs = new Map();
    const listeners = new Map();
    return {
      id,
      innerHTML: '',
      textContent: '',
      value: '',
      title: '',
      disabled: false,
      required: false,
      dataset: {},
      style: { setProperty() {} },
      children: [],
      classList: {
        add(...cs) {
          cs.forEach((c) => classes.add(c));
        },
        remove(...cs) {
          cs.forEach((c) => classes.delete(c));
        },
        toggle(c, force) {
          if (force === undefined) {
            if (classes.has(c)) classes.delete(c);
            else classes.add(c);
          } else if (force) {
            classes.add(c);
          } else {
            classes.delete(c);
          }
        },
        contains(c) {
          return classes.has(c);
        },
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.get(k) ?? null;
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      remove() {},
      focus() {},
      select() {},
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, event = {}) {
        for (const fn of listeners.get(type) || []) {
          fn(event);
        }
      },
    };
  }

  const elements = new Map();
  for (const id of [
    'terminalDrawer',
    'terminalViewport',
    'terminalTabList',
    'terminalTargetDot',
    'terminalTargetLabel',
    'btnTerminalTargetPill',
    'btnTerminalConnect',
    'btnTerminalGraceLock',
    'terminalGraceLabel',
    'terminalBusyBanner',
    'terminalKeyBar',
    'btnTerminalKeybarToggle',
    'terminalSearchBar',
    'terminalSearchInput',
    'terminalSearchCount',
    'btnTerminalSearch',
    'btnTerminalSearchCase',
    'btnTerminalDockToggle',
    'btnTerminalCollapse',
    'btnTerminalMaximize',
    'btnTerminalDisconnect',
    'terminalOverflowDisconnectDivider',
    'terminalFontSizeValue',
    'btnTerminalFontDec',
    'btnTerminalFontInc',
    'terminalStepUpError',
    'terminalStepUpBlocked',
    'terminalStepUpForm',
    'terminalStepUpMeta',
    'terminalStepUpNote',
    'terminalStepUpPasswordField',
    'terminalStepUpTotpField',
    'terminalStepUpPassword',
    'terminalStepUpTotp',
    'btnTerminalStepUpSubmit',
  ]) {
    elements.set(id, createMockEl(id));
  }
  elements.get('btnTerminalGraceLock').classList.add('hidden');

  const mockDocument = {
    documentElement: { dataset: { theme: 'dark' }, style: { setProperty() {} } },
    body: createMockEl('body'),
    getElementById: (id) => elements.get(id) || null,
    createElement: (tag) => createMockEl(tag),
    addEventListener() {},
  };
  const mockWindow = {
    innerWidth: 1440,
    innerHeight: 900,
    location: new URL(baseUrl),
    addEventListener() {},
  };

  const createdTerms = [];
  const fakeLoadXterm = async () => ({
    Terminal: class FakeTerminal {
      constructor() {
        this.cols = 100;
        this.rows = 30;
        this.options = {};
        this.events = [];
        createdTerms.push(this);
      }
      loadAddon() {}
      open() {}
      attachCustomKeyEventHandler() {}
      onData() {}
      reset() {
        this.events.push({ type: 'reset' });
      }
      writeln(line) {
        this.events.push({ type: 'writeln', line });
      }
      write(data) {
        this.events.push({ type: 'write', data });
      }
      focus() {}
      dispose() {}
    },
    FitAddon: class {
      fit() {}
    },
    SearchAddon: class {
      onDidChangeResults() {
        return { dispose() {} };
      }
      clearDecorations() {}
      dispose() {}
    },
    WebLinksAddon: class {
      dispose() {}
    },
  });

  const createdSockets = [];
  class FakeWebSocket {
    static OPEN = 1;
    static CLOSED = 3;
    constructor(url) {
      this.url = url;
      this.readyState = FakeWebSocket.OPEN;
      this.sent = [];
      this.listeners = new Map();
      createdSockets.push(this);
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    emit(type, ev = {}) {
      for (const fn of this.listeners.get(type) || []) {
        fn(ev);
      }
    }
    send(payload) {
      this.sent.push(payload);
    }
    close() {
      this.readyState = FakeWebSocket.CLOSED;
    }
  }

  try {
    // 1. Login to real server to obtain browser session cookie
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];

    let revokeCalls = 0;
    let ticketCalls = 0;
    let readinessCalls = 0;
    let openedModals = [];
    let toasts = [];
    let delayNextRevoke = null;

    const api = {
      async getTerminalReadiness() {
        readinessCalls += 1;
        const r = await fetch(`${baseUrl}/api/auth/terminal-readiness`, {
          headers: { Cookie: cookie },
        });
        return r.json();
      },
      async requestTerminalTicket(body) {
        ticketCalls += 1;
        const r = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
          method: 'POST',
          headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await r.json();
        if (!r.ok) {
          const err = new Error(data.error || 'Failed');
          err.status = r.status;
          throw err;
        }
        return data;
      },
      async revokeTerminalGrace() {
        revokeCalls += 1;
        if (delayNextRevoke) {
          const waiter = delayNextRevoke;
          delayNextRevoke = null;
          await waiter;
        }
        const r = await fetch(`${baseUrl}/api/auth/terminal-grace/revoke`, {
          method: 'POST',
          headers: { Cookie: cookie, 'X-Handoff-CSRF': '1' },
        });
        return r.json();
      },
    };

    const state = {
      project: 'handoff',
      projects: [{ slug: 'handoff', name: 'Handoff' }],
      runners: {
        runners: [
          {
            id: 'vps-1',
            name: 'VPS 1',
            is_online: true,
            capabilities: {
              terminalEnabled: true,
              terminalConnected: true,
              terminalMaxSessions: 3,
              projects: ['handoff'],
              projectPaths: { handoff: '/home/dev/github/handoff' },
              projectsDir: '/home/dev/github',
            },
          },
        ],
        active: [],
      },
    };

    const ctrl = createTerminalController({
      api,
      getState: () => state,
      showToast: (msg, kind) => toasts.push({ msg, kind }),
      openModal: (id) => openedModals.push(id),
      closeModal: () => {},
      loadXtermFn: fakeLoadXterm,
      WebSocketClass: FakeWebSocket,
      documentRef: mockDocument,
      windowRef: mockWindow,
      nowFn: () => fakeNow,
    });
    ctrl.bindEvents();

    const lockPill = elements.get('btnTerminalGraceLock');
    const lockLabel = elements.get('terminalGraceLabel');

    // 2. Open drawer while no grace is active -> pill stays hidden
    await ctrl.open({ project: 'handoff' });
    await waitFor(() => readinessCalls >= 1);
    assert.equal(lockPill.classList.contains('hidden'), true);

    // 3. Clicking + while Tab 1 is disconnected opens an idle tab without minting a ticket or opening a WS
    const ticketsBeforeIdlePlus = ticketCalls;
    const socketsBeforeIdlePlus = createdSockets.length;
    await ctrl.addNewTab();
    assert.equal(ctrl.getTabCount(), 2);
    assert.equal(ticketCalls, ticketsBeforeIdlePlus);
    assert.equal(createdSockets.length, socketsBeforeIdlePlus);

    // Close extra idle tab so we start cleanly with 1 tab
    await ctrl.closeTab('term-tab-2');
    assert.equal(ctrl.getTabCount(), 1);

    // 4. Connect Tab 1 via password step-up -> activates 20m grace and shows header lock pill
    await ctrl.startConnectFlow();
    assert.equal(openedModals.at(-1), 'terminalStepUpModal');
    elements.get('terminalStepUpPassword').value = password;
    elements.get('terminalStepUpForm').dispatch('submit', { preventDefault() {} });
    await waitFor(() => createdSockets.length === 1);
    const ws1 = createdSockets[0];
    ws1.emit('open');
    ws1.emit('message', {
      data: JSON.stringify({ type: 'ready', cwd: '/home/dev/github/handoff' }),
    });
    assert.equal(ctrl.isConnected(), true);
    assert.equal(ctrl.isGraceActive(), true);
    assert.equal(lockPill.classList.contains('hidden'), false);
    assert.equal(lockLabel.textContent, '20m');

    // 5. Clicking + while Tab 1 IS connected auto-connects Tab 2 via grace and prints xterm notice AFTER reset()
    fakeNow += 2 * 60_000; // 18m remaining
    await ctrl.addNewTab();
    await waitFor(() => createdSockets.length === 2);
    const ws2 = createdSockets[1];
    ws2.emit('open');
    ws2.emit('message', {
      data: JSON.stringify({ type: 'ready', cwd: '/home/dev/github/handoff' }),
    });
    assert.equal(ctrl.getTabCount(), 2);
    const tab2Term = createdTerms.at(-1);
    const resetIdx = tab2Term.events.findIndex((e) => e.type === 'reset');
    const graceLineIdx = tab2Term.events.findIndex(
      (e) => e.type === 'writeln' && /verified step-up grace session/i.test(e.line)
    );
    assert.ok(resetIdx >= 0, 'Expected term.reset() on ready');
    assert.ok(graceLineIdx > resetIdx, 'Grace status line must be printed AFTER term.reset()');
    assert.match(tab2Term.events[graceLineIdx].line, /18m left/);

    // 6. Disconnecting Tab 2 while Tab 1 is still connected MUST keep 20m grace active
    const revokesBeforeFirstDisc = revokeCalls;
    ctrl.disconnect('user_disconnected');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(revokeCalls, revokesBeforeFirstDisc);
    assert.equal(ctrl.isGraceActive(), true);
    assert.equal(lockPill.classList.contains('hidden'), false);
    const readyStillActive = await api.getTerminalReadiness();
    assert.equal(readyStillActive.stepUpGraceActive, true);

    // 7. Closing Tab 2 (idle) and disconnecting Tab 1 (last connected tab) MUST revoke grace on server
    await ctrl.closeTab('term-tab-3');
    // Test race protection: delay the revoke response and immediately call startConnectFlow()
    let releaseRevoke;
    delayNextRevoke = new Promise((resolve) => {
      releaseRevoke = resolve;
    });
    ctrl.disconnect('user_disconnected');
    assert.equal(ctrl.isGraceActive(), false);
    assert.equal(lockPill.classList.contains('hidden'), true);

    openedModals = [];
    const reconnectPromise = ctrl.startConnectFlow();
    releaseRevoke();
    await reconnectPromise;
    assert.equal(revokeCalls, revokesBeforeFirstDisc + 1);
    assert.equal(openedModals.at(-1), 'terminalStepUpModal', 'Reconnect after last disconnect must prompt step-up');
    const readyAfterLastDisc = await api.getTerminalReadiness();
    assert.equal(readyAfterLastDisc.stepUpGraceActive, false);

    // 8. Even if grace is somehow active on server while all tabs are disconnected, + MUST NOT silently auto-connect
    const manualGraceRes = await api.requestTerminalTicket({
      runnerId: 'vps-1',
      project: 'handoff',
      password,
    });
    assert.equal(manualGraceRes.stepUpGraceActive, true);
    const ticketsBeforeGuardedPlus = ticketCalls;
    const socketsBeforeGuardedPlus = createdSockets.length;
    await ctrl.addNewTab();
    assert.equal(ticketCalls, ticketsBeforeGuardedPlus, '+ must not mint ticket when no tab is connected');
    assert.equal(createdSockets.length, socketsBeforeGuardedPlus, '+ must not open WS when no tab is connected');

    // 9. Clicking header lock pill immediately locks grace while keeping live shell connected
    // Connect the active tab (uses the active server grace explicitly via Connect)
    await ctrl.startConnectFlow();
    await waitFor(() => createdSockets.length === socketsBeforeGuardedPlus + 1);
    const ws3 = createdSockets.at(-1);
    ws3.emit('open');
    ws3.emit('message', { data: JSON.stringify({ type: 'ready', cwd: '/home/dev/github/handoff' }) });
    assert.equal(ctrl.isConnected(), true);
    assert.equal(lockPill.classList.contains('hidden'), false);

    const revokesBeforePillClick = revokeCalls;
    lockPill.dispatch('click');
    await waitFor(() => revokeCalls === revokesBeforePillClick + 1);
    assert.equal(ctrl.isGraceActive(), false);
    assert.equal(lockPill.classList.contains('hidden'), true);
    assert.equal(ctrl.isConnected(), true, 'Clicking lock pill must keep live shell connected');
    assert.equal((await api.getTerminalReadiness()).stepUpGraceActive, false);
    assert.ok(toasts.some((t) => /step-up session locked/i.test(t.msg)));

    // 10. Closing the drawer via X (close()) revokes active grace on the server
    await api.requestTerminalTicket({ runnerId: 'vps-1', project: 'handoff', password });
    ctrl.syncGraceState({ stepUpGraceActive: true, stepUpGraceRemainingSeconds: 1200 });
    assert.equal(lockPill.classList.contains('hidden'), false);
    const revokesBeforeClose = revokeCalls;
    ctrl.close();
    await waitFor(() => revokeCalls === revokesBeforeClose + 1);
    assert.equal(ctrl.isOpen(), false);
    assert.equal(ctrl.isGraceActive(), false);
    assert.equal(lockPill.classList.contains('hidden'), true);
    assert.equal((await api.getTerminalReadiness()).stepUpGraceActive, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('BUG-020: real-ws runner terminal client survives HTTP 502/503/500 upgrade rejections and reconnects on 101', async () => {
  const wss = new WebSocketServer({ noServer: true });
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  const scriptedStatuses = [
    { code: 502, reason: 'Bad Gateway' },
    { code: 503, reason: 'Service Unavailable' },
    { code: 500, reason: 'Internal Server Error' },
  ];
  let upgradeAttempts = 0;
  let helloMsg = null;
  const acceptedSockets = new Set();

  server.on('upgrade', (req, socket, head) => {
    if (!req.url?.startsWith('/api/runner/terminal/ws')) {
      socket.destroy();
      return;
    }
    const idx = upgradeAttempts;
    upgradeAttempts += 1;
    if (idx < scriptedStatuses.length) {
      const { code, reason } = scriptedStatuses[idx];
      socket.write(`HTTP/1.1 ${code} ${reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      socket.end();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      acceptedSockets.add(ws);
      ws.on('close', () => acceptedSockets.delete(ws));
      ws.on('message', (raw) => {
        try {
          const parsed = JSON.parse(String(raw));
          if (parsed?.type === 'hello') helloMsg = parsed;
        } catch {
          // Ignore
        }
      });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const logs = [];
  const errors = [];
  const client = createRunnerTerminalClient({
    serverUrl: baseUrl,
    runnerId: 'vps-502-recovery',
    token: 'runner-token-502',
    enabled: true,
    reconnectBaseMs: 20,
    reconnectMaxMs: 40,
    randomFn: () => 0.5,
    logger: {
      log: (m) => logs.push(String(m)),
      error: (m) => errors.push(String(m)),
    },
  });

  try {
    assert.equal(client.start(), true);
    await waitFor(() => client.isConnected() && helloMsg !== null, { timeoutMs: 5000 });
    assert.equal(upgradeAttempts, 4);
    assert.equal(errors.length, 1, `Expected single error log on first rejection, got: ${JSON.stringify(errors)}`);
    assert.match(errors[0], /HTTP 502/);
    assert.equal(client.isConnected(), true);
    assert.equal(helloMsg.type, 'hello');
    assert.equal(helloMsg.runnerId, 'vps-502-recovery');
  } finally {
    client.stop('test_cleanup');
    for (const ws of acceptedSockets) {
      ws.terminate();
    }
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => server.close(resolve));
  }
});

test('BUG-020: HTTP 403 permanent halt, stop() during CONNECTING, and res stream error sink emit zero unhandled errors', async () => {
  // 1. Real-ws HTTP 403 permanent halt
  const server403 = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  let attempts403 = 0;
  server403.on('upgrade', (_req, socket) => {
    attempts403 += 1;
    socket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
    socket.end();
  });
  await new Promise((resolve) => server403.listen(0, '127.0.0.1', resolve));
  const baseUrl403 = `http://127.0.0.1:${server403.address().port}`;

  const logs403 = [];
  const errors403 = [];
  const client403 = createRunnerTerminalClient({
    serverUrl: baseUrl403,
    runnerId: 'vps-403-bug020',
    token: 'runner-token-403',
    enabled: true,
    reconnectBaseMs: 15,
    reconnectMaxMs: 30,
    randomFn: () => 0.5,
    logger: {
      log: (m) => logs403.push(String(m)),
      error: (m) => errors403.push(String(m)),
    },
  });

  try {
    assert.equal(client403.start(), true);
    await waitFor(() => client403.getCapabilities().terminalBlockedReason === 'disabled_by_server');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(attempts403, 1);
    assert.equal(client403.isConnected(), false);
    assert.equal(client403.getCapabilities().terminalEnabled, false);
    assert.equal(client403.getCapabilities().terminalBlockedReason, 'disabled_by_server');
    assert.equal(errors403.length, 0);
    assert.equal(logs403.length, 1);
    assert.equal(client403.start(), false);
  } finally {
    client403.stop('test_cleanup');
    await new Promise((resolve) => server403.close(resolve));
  }

  // 2. Real-ws stop() while handshake is held open (readyState === CONNECTING)
  const serverHang = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  const pendingSockets = new Set();
  let upgradeSeen = false;
  serverHang.on('upgrade', (_req, socket) => {
    upgradeSeen = true;
    pendingSockets.add(socket);
    socket.on('close', () => pendingSockets.delete(socket));
    // Intentionally hold handshake open without writing HTTP response
  });
  await new Promise((resolve) => serverHang.listen(0, '127.0.0.1', resolve));
  const baseUrlHang = `http://127.0.0.1:${serverHang.address().port}`;

  const clientHang = createRunnerTerminalClient({
    serverUrl: baseUrlHang,
    runnerId: 'vps-connecting-stop',
    token: 'runner-token-hang',
    enabled: true,
    reconnectBaseMs: 20,
    reconnectMaxMs: 40,
    logger: { log() {}, error() {} },
  });

  try {
    assert.equal(clientHang.start(), true);
    await waitFor(() => upgradeSeen);
    clientHang.stop('runner_shutdown');
    // Allow nextTick abortHandshake error + close to settle cleanly
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(clientHang.isConnected(), false);
  } finally {
    for (const sock of pendingSockets) {
      sock.destroy();
    }
    await new Promise((resolve) => serverHang.close(resolve));
  }

  // 3. Response stream error sink absorbs synchronous/async 'error' emitted during res.destroy()
  const createdSockets = [];
  class MockEmitterWs extends EventEmitter {
    constructor() {
      super();
      this.readyState = 0;
      this.terminated = false;
      createdSockets.push(this);
    }
    terminate() {
      this.terminated = true;
      this.readyState = 3;
      this.emit('error', new Error('WebSocket was closed before the connection was established'));
    }
    close() {
      this.readyState = 3;
    }
    send() {}
  }

  const scheduled = [];
  const clientResErr = createRunnerTerminalClient({
    serverUrl: 'http://127.0.0.1:3456',
    runnerId: 'vps-res-error',
    enabled: true,
    WebSocketClass: MockEmitterWs,
    randomFn: () => 0.5,
    setTimeoutFn: (fn, delay) => {
      const handle = { fn, delay, cleared: false, unref() {} };
      scheduled.push(handle);
      return handle;
    },
    clearTimeoutFn: (handle) => {
      if (handle) handle.cleared = true;
    },
    logger: { log() {}, error() {} },
  });

  clientResErr.start();
  assert.equal(createdSockets.length, 1);
  const mockRes = new EventEmitter();
  mockRes.statusCode = 502;
  mockRes.resume = () => {};
  mockRes.destroy = () => {
    mockRes.emit('error', new Error('ECONNRESET during proxy teardown'));
  };

  // Must not throw unhandled 'error' from either mockRes or mockSocket.terminate()
  createdSockets[0].emit('unexpected-response', {}, mockRes);
  assert.equal(createdSockets[0].terminated, true);
  assert.equal(createdSockets[0].listenerCount('error'), 1);
  assert.equal(mockRes.listenerCount('error'), 1);
  assert.equal(scheduled.length, 1);

  clientResErr.stop();
  assert.equal(scheduled[0].cleared, true);
});

test('BUG-020: scheduleReconnect applies deterministic bounded equal jitter under injected randomFn and resets after open', () => {
  const runSequence = (randomFn, count = 7) => {
    const sockets = [];
    const delays = [];
    let pendingTimer = null;

    class MockWs extends EventEmitter {
      constructor() {
        super();
        this.readyState = 0;
        sockets.push(this);
      }
      terminate() {
        this.readyState = 3;
        this.emit('error', new Error('closed before established'));
      }
      close() {
        this.readyState = 3;
        this.emit('close', 1001, '');
      }
      send() {}
    }

    const client = createRunnerTerminalClient({
      serverUrl: 'http://127.0.0.1:3456',
      runnerId: 'vps-jitter',
      enabled: true,
      reconnectBaseMs: 1000,
      reconnectMaxMs: 30_000,
      WebSocketClass: MockWs,
      randomFn,
      setTimeoutFn: (fn, delay) => {
        const handle = { fn, delay, cleared: false, unref() {} };
        pendingTimer = handle;
        delays.push(delay);
        return handle;
      },
      clearTimeoutFn: (handle) => {
        if (handle) handle.cleared = true;
      },
      logger: { log() {}, error() {} },
    });

    client.start();
    for (let i = 0; i < count; i++) {
      const sock = sockets.at(-1);
      sock.emit('unexpected-response', {}, { statusCode: 502, on() {}, resume() {}, destroy() {} });
      assert.ok(pendingTimer && !pendingTimer.cleared);
      const next = pendingTimer.fn;
      pendingTimer = null;
      next();
    }

    return { client, sockets, delays, getPending: () => pendingTimer };
  };

  // Lower bound (randomFn = 0): 50% of capped exponential delay
  const low = runSequence(() => 0, 7);
  assert.deepEqual(low.delays, [500, 1000, 2000, 4000, 8000, 15000, 15000]);

  // Verify reconnectAttempts resets to 0 after 'open' followed by 'close'
  const openedSock = low.sockets.at(-1);
  openedSock.readyState = 1;
  openedSock.emit('open');
  openedSock.readyState = 3;
  openedSock.emit('close', 1006, '');
  assert.equal(low.delays.at(-1), 500);
  low.client.stop();

  // Midpoint (randomFn = 0.5): 75% of capped exponential delay
  const mid = runSequence(() => 0.5, 7);
  assert.deepEqual(mid.delays, [750, 1500, 3000, 6000, 12000, 22500, 22500]);
  mid.client.stop();

  // Upper bound (randomFn = 1): 100% of capped exponential delay
  const high = runSequence(() => 1, 7);
  assert.deepEqual(high.delays, [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  high.client.stop();

  // Out-of-range random values are clamped to [0, 1]
  const invalidValues = [Number.NaN, -5, 99];
  let idx = 0;
  const clamped = runSequence(() => invalidValues[idx++], 3);
  assert.deepEqual(clamped.delays, [500, 1000, 4000]);
  clamped.client.stop();

  // Verify stop() clears fallback killTimer when socket emits 'close'
  const timers = [];
  class CloseableMockWs extends EventEmitter {
    constructor() {
      super();
      this.readyState = 1;
    }
    close() {
      this.readyState = 2;
    }
    terminate() {
      this.readyState = 3;
    }
    send() {}
  }
  let createdWs = null;
  const stopClient = createRunnerTerminalClient({
    serverUrl: 'http://127.0.0.1:3456',
    runnerId: 'vps-stop-killtimer',
    enabled: true,
    WebSocketClass: class extends CloseableMockWs {
      constructor() {
        super();
        createdWs = this;
      }
    },
    setTimeoutFn: (fn, delay) => {
      const handle = { fn, delay, cleared: false, unrefCalled: false, unref() { this.unrefCalled = true; } };
      timers.push(handle);
      return handle;
    },
    clearTimeoutFn: (handle) => {
      if (handle) handle.cleared = true;
    },
    logger: { log() {}, error() {} },
  });
  stopClient.start();
  stopClient.stop('runner_shutdown');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 250);
  assert.equal(timers[0].unrefCalled, true);
  assert.equal(timers[0].cleared, false);
  createdWs.emit('close', 1001, '');
  assert.equal(timers[0].cleared, true);
});

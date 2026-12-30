import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  QA_MCP_TOOLS,
  DEFAULT_QA_SESSION_LIMITS,
  createHandoffQaMcpServer,
  buildQaMcpServerForStage,
} from '../src/core/qa/mcp-server.js';
import {
  MAX_QA_OUTPUT_BYTES,
  parsePinnedBaseUrl,
  resolvePinnedPath,
  redactAndBoundText,
  runHttpProbe,
  runHttpFuzz,
} from '../src/core/qa/plugins/http-fuzzer.js';
import { runSseProbe } from '../src/core/qa/plugins/sse-breaker.js';
import { runMcpProbe } from '../src/core/qa/plugins/mcp-probe.js';
import {
  QA_VIEWPORT_PRESETS,
  createQaBrowserBridge,
} from '../src/core/qa/plugins/browser-bridge.js';
import {
  HANDOFF_QA_MCP_SERVER_NAME,
  buildHandoffQaMcpServerConfig,
  hasHandoffQaMcpServer,
  redactJsonRpcForLog,
  spawnAcpAgent,
} from '../src/core/acp-client.js';
import { evaluatePermissionRequest } from '../src/core/permission-policy.js';
import {
  resolveOrchestrationPipeline,
  runCrossHarnessOrchestration,
} from '../src/core/cross-harness-orchestrator.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { createAppServer } from '../src/server.js';
import { MemoryDbStore } from './helpers/memory-db-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const QA_MCP_BIN = path.join(REPO_ROOT, 'bin/handoff-qa-mcp.js');

function startLoopbackServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((r) => {
            if (typeof server.closeAllConnections === 'function') {
              server.closeAllConnections();
            }
            server.close(() => r());
          }),
      });
    });
  });
}

function parseToolResult(rpcResponse) {
  assert.ok(rpcResponse && rpcResponse.result, 'Expected JSON-RPC result');
  const text = rpcResponse.result.content?.[0]?.text || '';
  return {
    isError: Boolean(rpcResponse.result.isError),
    text,
    json: rpcResponse.result.isError ? null : JSON.parse(text),
  };
}

test('FEAT-083: bin/handoff-qa-mcp.js stdio framing, ToolAnnotations, and zero stdout pollution', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-qa-mcp-smoke-'));
  const logFile = path.join(tmpDir, 'sandbox.log');
  fs.writeFileSync(
    logFile,
    'boot ok\nAuthorization: Bearer super-secret-token-12345\n{"password":"my-secret-password"}\n',
    'utf8'
  );

  const srv = await startLoopbackServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  try {
    const child = spawn(process.execPath, [QA_MCP_BIN], {
      env: {
        PATH: process.env.PATH,
        HANDOFF_QA_BASE_URL: srv.baseUrl,
        HANDOFF_QA_TEMP_DIR: tmpDir,
        HANDOFF_QA_LOG_FILE: logFile,
        HANDOFF_QA_READINESS_PATH: '/healthz',
        HANDOFF_QA_MCP_DEBUG: '1',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdoutRaw = '';
    let stderrRaw = '';
    child.stdout.on('data', (d) => {
      stdoutRaw += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      stderrRaw += d.toString('utf8');
    });

    const frames = [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25', capabilities: {} },
      }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
      '{bad-json',
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'qa_sandbox_logs', arguments: { checkReadiness: true } },
      }),
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping', params: {} }),
    ];

    child.stdin.write(`${frames.join('\n')}\n`, 'utf8');
    child.stdin.end();

    const exitCode = await new Promise((resolve) => child.once('close', resolve));
    assert.equal(exitCode, 0);

    const lines = stdoutRaw.split('\n').filter((l) => l.length > 0);
    assert.equal(lines.length, 5, 'Notifications produce zero responses; expected 5 JSON-RPC responses');

    const responses = lines.map((line) => {
      assert.equal(line.includes('\r'), false);
      return JSON.parse(line);
    });

    const init = responses.find((r) => r.id === 1);
    assert.equal(init.result.protocolVersion, '2025-11-25');
    assert.equal(init.result.serverInfo.name, 'handoff-qa');

    const list = responses.find((r) => r.id === 2);
    assert.equal(list.result.tools.length, QA_MCP_TOOLS.length);
    for (const tool of list.result.tools) {
      assert.equal(tool.annotations?.openWorldHint, false, `${tool.name} must emit openWorldHint: false`);
      assert.equal(tool.annotations?.readOnlyHint, true);
    }

    const parseErr = responses.find((r) => r.id === null);
    assert.equal(parseErr.error.code, -32700);

    const logsRes = parseToolResult(responses.find((r) => r.id === 3));
    assert.equal(logsRes.isError, false);
    assert.equal(logsRes.json.logExists, true);
    assert.equal(logsRes.json.readiness.ok, true);
    assert.equal(logsRes.json.readiness.status, 200);
    assert.equal(logsRes.json.logs.includes('super-secret-token-12345'), false);
    assert.equal(logsRes.json.logs.includes('my-secret-password'), false);
    assert.match(logsRes.json.logs, /\[REDACTED\]/);

    const ping = responses.find((r) => r.id === 4);
    assert.deepEqual(ping.result, {});
    assert.match(stderrRaw, /\[handoff-qa-mcp\]/);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-083: HTTP probe/fuzz rejects off-origin URLs, blocks cross-origin redirects, enforces caps & redaction', async () => {
  // 1. Strict baseUrl validation
  assert.throws(() => parsePinnedBaseUrl('https://127.0.0.1:3000'), /http:\/\//);
  assert.throws(() => parsePinnedBaseUrl('http://localhost:3000'), /127\.0\.0\.1/);
  assert.throws(() => parsePinnedBaseUrl('http://169.254.169.254:80'), /127\.0\.0\.1/);
  assert.throws(() => parsePinnedBaseUrl('http://user:pass@127.0.0.1:3000'), /credentials/);
  assert.throws(() => parsePinnedBaseUrl('http://127.0.0.1:3000/api'), /origin only/);
  assert.equal(parsePinnedBaseUrl('http://127.0.0.1:4123').origin, 'http://127.0.0.1:4123');

  // 2. Relative-path-only enforcement
  for (const bad of [
    'http://127.0.0.1:4123/ok',
    'https://evil.example/steal',
    '//evil.example/steal',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'relative/no-slash',
    '/bad path',
    '/bad\\path',
  ]) {
    assert.throws(() => resolvePinnedPath('http://127.0.0.1:4123', bad), `Should reject "${bad}"`);
  }

  // 3. Redaction + 8 KB UTF-8 byte cap
  const bigSecret = `Bearer abcdef123456\n${'x'.repeat(20_000)}`;
  const bounded = redactAndBoundText(bigSecret, MAX_QA_OUTPUT_BYTES);
  assert.equal(bounded.truncated, true);
  assert.ok(Buffer.byteLength(bounded.text, 'utf8') <= MAX_QA_OUTPUT_BYTES);
  assert.equal(bounded.text.includes('abcdef123456'), false);

  // 4. Live loopback server tests for probe, redirect blocking, Host stripping, fuzzing, and budget cap
  let seenHostHeader = '';
  const srv = await startLoopbackServer((req, res) => {
    seenHostHeader = String(req.headers.host || '');
    if (req.url === '/redirect-evil') {
      res.writeHead(302, { Location: 'https://evil.example/phish' });
      res.end();
      return;
    }
    if (req.url === '/openapi.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ paths: { '/api/items/{id}': {} } }));
      return;
    }
    if (req.url === '/secret-leak') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Set-Cookie': 'session=top-secret-cookie',
        Authorization: 'Bearer leaked-header-token',
      });
      res.end(JSON.stringify({ api_key: 'sk-1234567890abcdef1234567890', body: 'ok' }));
      return;
    }
    if (req.url === '/api/items/qa-test-id') {
      const origin = req.headers.origin;
      if (origin === 'https://evil.example') {
        res.writeHead(200, {
          'Access-Control-Allow-Origin': 'https://evil.example',
          'Access-Control-Allow-Credentials': 'true',
        });
        res.end('cors-misconfigured');
        return;
      }
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('TypeError: boom\n    at handler (/app/server.js:12:4)');
      return;
    }
    res.writeHead(200);
    res.end('ok');
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-qa-http-'));
  try {
    const server = createHandoffQaMcpServer({
      env: {
        HANDOFF_QA_BASE_URL: srv.baseUrl,
        HANDOFF_QA_TEMP_DIR: tmpDir,
        HANDOFF_QA_LOG_FILE: path.join(tmpDir, 'sandbox.log'),
      },
      limits: { maxHttpProbes: 6 },
    });

    // Reject absolute URL via tools/call
    const badCall = parseToolResult(
      await server.handleMessage({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'qa_http_probe', arguments: { path: 'https://evil.example/x' } },
      })
    );
    assert.equal(badCall.isError, true);

    // Cross-origin redirect is NOT followed and is flagged
    const redirCall = parseToolResult(
      await server.handleMessage({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'qa_http_probe',
          arguments: { path: '/redirect-evil', headers: { Host: 'evil.example' } },
        },
      })
    );
    assert.equal(redirCall.isError, false);
    assert.equal(redirCall.json.status, 302);
    assert.equal(redirCall.json.crossOriginRedirect, true);
    assert.equal(seenHostHeader, `127.0.0.1:${srv.port}`, 'Caller Host header must be stripped');

    // Secret redaction in response headers and body
    const secretCall = parseToolResult(
      await server.handleMessage({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'qa_http_probe', arguments: { path: '/secret-leak' } },
      })
    );
    assert.equal(secretCall.isError, false);
    assert.equal(secretCall.json.headers['set-cookie'], '[REDACTED]');
    assert.equal(secretCall.json.headers.authorization, '[REDACTED]');
    assert.equal(secretCall.json.body.includes('sk-1234567890abcdef1234567890'), false);

    // Fuzz consumes remaining shared HTTP budget (4 remaining out of 6) & detects anomalies
    const fuzzCall = parseToolResult(
      await server.handleMessage({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'qa_http_fuzz', arguments: { maxRequests: 10 } },
      })
    );
    assert.equal(fuzzCall.isError, false);
    assert.deepEqual(fuzzCall.json.discoveredRoutes, ['/api/items/qa-test-id']);
    assert.equal(fuzzCall.json.probedCount, 4, 'Shared HTTP budget must cap total requests');
    assert.equal(fuzzCall.json.budgetExhausted, true);
    assert.ok(fuzzCall.json.anomalies.some((a) => a.flags.includes('server_5xx')));
    assert.ok(fuzzCall.json.anomalies.some((a) => a.flags.includes('stack_trace_leak')));
    assert.ok(fuzzCall.json.anomalies.some((a) => a.flags.includes('permissive_cors_origin')));

    // Next HTTP probe must fail cleanly due to exhausted budget
    const overBudget = parseToolResult(
      await server.handleMessage({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'qa_http_probe', arguments: { path: '/' } },
      })
    );
    assert.equal(overBudget.isError, true);
    assert.match(overBudget.text, /budget exceeded/i);

    // Log file outside HANDOFF_QA_TEMP_DIR is rejected fail-closed
    const outsideLogServer = createHandoffQaMcpServer({
      env: {
        HANDOFF_QA_BASE_URL: srv.baseUrl,
        HANDOFF_QA_TEMP_DIR: tmpDir,
        HANDOFF_QA_LOG_FILE: '/etc/hosts',
      },
    });
    const escapeLog = parseToolResult(
      await outsideLogServer.handleMessage({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'qa_sandbox_logs', arguments: {} },
      })
    );
    assert.equal(escapeLog.isError, true);
    assert.match(escapeLog.text, /HANDOFF_QA_TEMP_DIR/);

    await server.close();
    await outsideLogServer.close();
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-083: SSE breaker verifies framing, mid-stream abort, and Last-Event-ID reconnect resilience', async () => {
  let connectCount = 0;
  let reconnectLastEventId = '';

  const srv = await startLoopbackServer((req, res) => {
    if (req.url === '/events') {
      connectCount += 1;
      if (connectCount === 2) {
        reconnectLastEventId = String(req.headers['last-event-id'] || '');
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
      });
      res.write('id: evt-1\nevent: update\ndata: {"token":"secret-abc"}\n\n');
      res.write('id: evt-2\ndata: hello\n\n');
      const keepAlive = setInterval(() => {
        if (!res.writableEnded) res.write(': ping\n\n');
      }, 50);
      req.on('close', () => clearInterval(keepAlive));
      return;
    }
    res.writeHead(302, { Location: 'https://evil.example/sse' });
    res.end();
  });

  try {
    const res = await runSseProbe({
      baseUrl: srv.baseUrl,
      path: '/events',
      maxEvents: 2,
      timeoutMs: 2000,
    });
    assert.equal(res.ok, true);
    assert.equal(res.isEventStream, true);
    assert.equal(res.framesReceived, 2);
    assert.equal(res.abortedMidStream, true);
    assert.equal(res.reconnect.attempted, true);
    assert.equal(res.reconnect.ok, true);
    assert.equal(reconnectLastEventId, 'evt-2');
    assert.equal(JSON.stringify(res.sampleFrames).includes('secret-abc'), false);

    // Redirect on SSE is blocked without following
    const redir = await runSseProbe({
      baseUrl: srv.baseUrl,
      path: '/redir',
      timeoutMs: 1000,
    });
    assert.equal(redir.ok, false);
    assert.equal(redir.crossOriginRedirect, true);
  } finally {
    await srv.close();
  }
});

test('FEAT-083: MCP probe tests manifest-declared mcpServers[] via buildAdapterLaunchSpec and detects stdout pollution', async () => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-qa-mcp-probe-repo-'));
  try {
    fs.mkdirSync(path.join(repoDir, '.handoff'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'scripts'), { recursive: true });

    const cleanMcpScript = path.join(repoDir, 'scripts/clean-mcp.mjs');
    fs.writeFileSync(
      cleanMcpScript,
      `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (typeof msg.method !== 'string') {
    if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'Invalid Request' } });
    return;
  }
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'clean-target', version: '1.0.0' } } });
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'demo_tool', inputSchema: { type: 'object' } }] } });
  } else if (msg.method === 'ping') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`,
      'utf8'
    );

    const pollutedMcpScript = path.join(repoDir, 'scripts/polluted-mcp.mjs');
    fs.writeFileSync(
      pollutedMcpScript,
      `
console.log('BOOT BANNER ON STDOUT POLLUTION');
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: { name: 'polluted', version: '1.0' } } });
  else if (msg.method === 'tools/list') send({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } });
  else if (msg.method === 'ping') send({ jsonrpc: '2.0', id: msg.id, result: {} });
});
`,
      'utf8'
    );

    fs.writeFileSync(
      path.join(repoDir, '.handoff/qa.json'),
      JSON.stringify(
        {
          schemaVersion: 1,
          runtime: { adapter: 'static-dir', dir: 'scripts' },
          mcpServers: [
            { name: 'clean-mcp', runtime: 'node', entry: 'scripts/clean-mcp.mjs', env: { DEMO_FLAG: '1' } },
            { name: 'polluted-mcp', runtime: 'node', entry: 'scripts/polluted-mcp.mjs' },
          ],
        },
        null,
        2
      ),
      'utf8'
    );

    const cleanRes = await runMcpProbe({ repoRoot: repoDir, targetName: 'clean-mcp', timeoutMs: 3000 });
    assert.equal(cleanRes.ok, true);
    assert.equal(cleanRes.initializeOk, true);
    assert.equal(cleanRes.toolsListOk, true);
    assert.deepEqual(cleanRes.toolNames, ['demo_tool']);
    assert.equal(cleanRes.malformedJsonParseErrorCode, -32700);
    assert.equal(cleanRes.invalidRpcErrorCode, -32600);
    assert.equal(cleanRes.pingAfterMalformedOk, true);
    assert.equal(cleanRes.stdoutPollutionCount, 0);

    const pollutedRes = await runMcpProbe({ repoRoot: repoDir, targetName: 'polluted-mcp', timeoutMs: 3000 });
    assert.equal(pollutedRes.ok, false);
    assert.equal(pollutedRes.stdoutPollutionCount, 1);
    assert.match(pollutedRes.stdoutPollution[0], /BOOT BANNER/);

    await assert.rejects(
      () => runMcpProbe({ repoRoot: repoDir, targetName: 'undeclared-evil' }),
      /not declared/
    );
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('FEAT-083: browser-bridge offline tests cover discovery modes, origin-pinned routing, ARIA snapshots, telemetry, screenshots, and fallback', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-qa-browser-'));

  function makeMockPlaywright() {
    const calls = {
      connect: [],
      launch: [],
      routeHandlers: [],
      goto: [],
      ariaSnapshots: [],
      clicks: [],
      screenshots: [],
      viewports: [],
      media: [],
      closed: [],
    };
    const listeners = { console: [], pageerror: [], response: [] };
    let currentUrl = 'about:blank';
    let cspQueue = [];

    const mockPage = {
      on(ev, fn) {
        if (listeners[ev]) listeners[ev].push(fn);
      },
      url: () => currentUrl,
      title: async () => 'Mock QA Page',
      setViewportSize: async (vp) => {
        calls.viewports.push(vp);
      },
      emulateMedia: async (m) => {
        calls.media.push(m);
      },
      goto: async (url) => {
        calls.goto.push(url);
        currentUrl = url;
        return { status: () => 200 };
      },
      locator: (selector) => ({
        ariaSnapshot: async () => {
          calls.ariaSnapshots.push(selector);
          return `- main:\n  - heading "Dashboard"\n  - text "Authorization: Bearer leak-token-999"`;
        },
        click: async () => {
          calls.clicks.push(selector);
        },
      }),
      evaluate: async () => {
        const out = cspQueue.splice(0);
        return out;
      },
      screenshot: async (opts) => {
        calls.screenshots.push(opts);
        fs.writeFileSync(opts.path, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      },
      close: async () => {
        calls.closed.push('page');
      },
    };

    const mockContext = {
      route: async (pattern, handler) => {
        calls.routeHandlers.push({ pattern, handler });
      },
      addInitScript: async () => {},
      newPage: async () => mockPage,
      close: async () => {
        calls.closed.push('context');
      },
    };

    const mockBrowser = {
      newContext: async () => mockContext,
      close: async () => {
        calls.closed.push('browser');
      },
    };

    const pw = {
      chromium: {
        connect: async (ws) => {
          calls.connect.push(ws);
          return mockBrowser;
        },
        launch: async (opts) => {
          calls.launch.push(opts);
          return mockBrowser;
        },
      },
    };

    return {
      pw,
      calls,
      emitConsole: (type, text) => listeners.console.forEach((fn) => fn({ type: () => type, text: () => text })),
      emitPageError: (err) => listeners.pageerror.forEach((fn) => fn(err)),
      emitResponse: (status, url) => listeners.response.forEach((fn) => fn({ status: () => status, url: () => url })),
      pushCsp: (v) => cspQueue.push(v),
    };
  }

  try {
    // 1. Managed-dir launch uses PLAYWRIGHT_BROWSERS_PATH (never passes dir as executablePath)
    const mock1 = makeMockPlaywright();
    let actionCount = 0;
    let shotCount = 0;
    const budget = {
      consume(kind) {
        if (kind === 'browserAction') {
          if (actionCount >= 2) {
            const err = new Error('QA session budget exceeded for "browserAction"');
            err.code = 'QA_BUDGET_EXCEEDED';
            throw err;
          }
          actionCount += 1;
          return 2 - actionCount;
        }
        if (kind === 'screenshot') {
          if (shotCount >= 2) {
            const err = new Error('QA session budget exceeded for "screenshot"');
            err.code = 'QA_BUDGET_EXCEEDED';
            throw err;
          }
          shotCount += 1;
          return 2 - shotCount;
        }
        return 10;
      },
    };

    const bridge = createQaBrowserBridge({
      baseUrl: 'http://127.0.0.1:4555',
      tempDir,
      budget,
      discoverBrowserFn: () => ({
        available: true,
        source: 'managed-dir',
        browserDir: '/home/dev/.handoff/qa-browser',
        playwrightCorePath: '/home/dev/.handoff/qa-browser/node_modules/playwright-core',
        chromiumPath: '/home/dev/.handoff/qa-browser/browsers/chromium-1200',
        browsersPath: '/home/dev/.handoff/qa-browser/browsers',
      }),
      loadPlaywrightFn: async () => mock1.pw,
    });

    // Reject absolute URL before touching Playwright
    await assert.rejects(() => bridge.navigate({ path: 'https://evil.example/x' }), /absolute\/scheme/);

    const navRes = await bridge.navigate({ path: '/dashboard' });
    assert.equal(navRes.available, true);
    assert.equal(navRes.status, 200);
    assert.equal(mock1.calls.launch.length, 1);
    assert.equal(mock1.calls.launch[0].executablePath, undefined, 'managed-dir must NOT pass dir as executablePath');
    assert.equal(mock1.calls.launch[0].env.PLAYWRIGHT_BROWSERS_PATH, '/home/dev/.handoff/qa-browser/browsers');
    assert.equal(mock1.calls.routeHandlers.length, 1);
    assert.equal(mock1.calls.routeHandlers[0].pattern, '**/*');

    // Exercise context.route interceptor directly:
    const routeHandler = mock1.calls.routeHandlers[0].handler;
    // (a) Off-origin request -> hard abort
    const abortedOffOrigin = [];
    await routeHandler({
      request: () => ({ url: () => 'https://cdn.evil.example/lib.js', headers: () => ({}) }),
      abort: async (reason) => abortedOffOrigin.push(reason),
      continue: async () => assert.fail('Must not continue off-origin request'),
    });
    assert.deepEqual(abortedOffOrigin, ['blockedbyclient']);

    // (b) Same-origin 302 redirecting off-origin -> hard abort via route.fetch({ maxRedirects: 0 })
    const abortedRedir = [];
    let fetchOptsSeen = null;
    await routeHandler({
      request: () => ({ url: () => 'http://127.0.0.1:4555/bounce', headers: () => ({}) }),
      fetch: async (opts) => {
        fetchOptsSeen = opts;
        return { status: () => 302, headers: () => ({ location: 'https://evil.example/steal' }) };
      },
      abort: async (reason) => abortedRedir.push(reason),
      fulfill: async () => assert.fail('Must not fulfill cross-origin redirect'),
    });
    assert.deepEqual(fetchOptsSeen, { maxRedirects: 0 });
    assert.deepEqual(abortedRedir, ['blockedbyclient']);

    // (c) Same-origin safe 200 -> fulfill
    let fulfilled = false;
    await routeHandler({
      request: () => ({ url: () => 'http://127.0.0.1:4555/app.js', headers: () => ({}) }),
      fetch: async () => ({ status: () => 200, headers: () => ({}) }),
      fulfill: async () => {
        fulfilled = true;
      },
    });
    assert.equal(fulfilled, true);

    // (d) Same-origin SSE -> continue (never buffers via route.fetch)
    let sseContinued = false;
    await routeHandler({
      request: () => ({
        url: () => 'http://127.0.0.1:4555/api/events',
        headers: () => ({ accept: 'text/event-stream' }),
      }),
      fetch: async () => assert.fail('SSE must not call route.fetch'),
      continue: async () => {
        sseContinued = true;
      },
    });
    assert.equal(sseContinued, true);

    // Emit passive telemetry & capture ARIA snapshot
    mock1.emitConsole('error', 'Unhandled API failure Bearer secret-123456');
    mock1.emitPageError(new Error('ReferenceError: x is not defined'));
    mock1.emitResponse(500, 'http://127.0.0.1:4555/api/broken');
    mock1.pushCsp({ violatedDirective: 'script-src', blockedURI: 'https://evil.example/x.js' });

    const snap = await bridge.snapshot({ selector: '#app' });
    assert.equal(snap.ok, true);
    assert.deepEqual(mock1.calls.ariaSnapshots, ['#app']);
    assert.equal(snap.snapshot.includes('leak-token-999'), false);
    assert.equal(snap.telemetry.consoleErrors.length, 1);
    assert.equal(snap.telemetry.consoleErrors[0].includes('secret-123456'), false);
    assert.equal(snap.telemetry.pageErrors.length, 1);
    assert.equal(snap.telemetry.failedResponses.length, 1);
    assert.equal(snap.telemetry.cspViolations.length, 1);
    assert.equal(snap.telemetry.blockedRequests.length, 2);

    // Allowlisted actions & budget cap
    await bridge.action({ type: 'click', selector: 'button#submit' });
    await bridge.action({ type: 'set_viewport', viewport: 'mobile' });
    await assert.rejects(() => bridge.action({ type: 'click', selector: 'button#submit' }), /budget exceeded/i);
    await assert.rejects(() => bridge.action({ type: 'evaluate', value: 'alert(1)' }), /Unsupported browser action/);

    // Screenshots: traversal rejected, presets applied, tempDir confined, cap enforced
    await assert.rejects(() => bridge.screenshot({ name: '../escape.png' }), /traversal|forbidden/i);
    const shot1 = await bridge.screenshot({ name: 'home', viewport: 'tablet', colorScheme: 'dark' });
    assert.equal(shot1.ok, true);
    assert.ok(shot1.path.startsWith(fs.realpathSync(tempDir)));
    assert.deepEqual(shot1.dimensions, QA_VIEWPORT_PRESETS.tablet);
    assert.equal(shot1.colorScheme, 'dark');
    assert.equal(fs.existsSync(shot1.path), true);

    await bridge.screenshot({ name: 'home-light', viewport: 'desktop', colorScheme: 'light' });
    await assert.rejects(() => bridge.screenshot({ name: 'third' }), /budget exceeded/i);

    // Clean teardown closes page -> context -> browser
    await bridge.close();
    assert.deepEqual(mock1.calls.closed, ['page', 'context', 'browser']);

    // 2. ws-endpoint uses chromium.connect and falls back to browserDir/node_modules/playwright-core
    const mock2 = makeMockPlaywright();
    let seenPwPath = '';
    const wsBridge = createQaBrowserBridge({
      baseUrl: 'http://127.0.0.1:4555',
      tempDir,
      discoverBrowserFn: () => ({
        available: true,
        source: 'ws-endpoint',
        wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/1',
        browserDir: '/custom/qa-browser',
        playwrightCorePath: '',
      }),
      loadPlaywrightFn: async (pwPath) => {
        seenPwPath = pwPath;
        return mock2.pw;
      },
    });
    const wsNav = await wsBridge.navigate({ path: '/' });
    assert.equal(wsNav.available, true);
    assert.equal(seenPwPath, '/custom/qa-browser/node_modules/playwright-core');
    assert.deepEqual(mock2.calls.connect, ['ws://127.0.0.1:9222/devtools/browser/1']);
    await wsBridge.close();

    // 3. custom-chromium passes executablePath
    const mock3 = makeMockPlaywright();
    const customBridge = createQaBrowserBridge({
      baseUrl: 'http://127.0.0.1:4555',
      tempDir,
      discoverBrowserFn: () => ({
        available: true,
        source: 'custom-chromium',
        browserDir: '/custom/qa-browser',
        playwrightCorePath: '/custom/qa-browser/node_modules/playwright-core',
        chromiumPath: '/usr/bin/chromium',
      }),
      loadPlaywrightFn: async () => mock3.pw,
    });
    await customBridge.navigate({ path: '/' });
    assert.equal(mock3.calls.launch[0].executablePath, '/usr/bin/chromium');
    await customBridge.close();

    // 4. Graceful capability notice when Chromium is absent
    const missingBridge = createQaBrowserBridge({
      baseUrl: 'http://127.0.0.1:4555',
      tempDir,
      discoverBrowserFn: () => ({
        available: false,
        source: 'none',
        detail: 'No host QA Chromium runtime found',
        hint: 'Run `handoff setup-qa-browser`.',
      }),
    });
    const unavailableRes = await missingBridge.navigate({ path: '/' });
    assert.equal(unavailableRes.available, false);
    assert.match(unavailableRes.reason, /No host QA Chromium/i);
    assert.match(unavailableRes.hint, /setup-qa-browser/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('FEAT-083: End-to-end Sandbox -> Orchestrator -> Runner -> ACP -> Permission Gate plumbing', async () => {
  // 1. Unit assertions for ACP session helpers + redaction
  const qaCfg = buildHandoffQaMcpServerConfig({
    env: { HANDOFF_QA_BASE_URL: 'http://127.0.0.1:4123', HANDOFF_QA_TEMP_DIR: '/tmp/qa' },
  });
  assert.equal(qaCfg.name, HANDOFF_QA_MCP_SERVER_NAME);
  assert.equal(hasHandoffQaMcpServer([qaCfg]), true);
  assert.equal(hasHandoffQaMcpServer([]), false);
  const redactedRpc = redactJsonRpcForLog({
    jsonrpc: '2.0',
    id: 1,
    method: 'session/new',
    params: { mcpServers: [qaCfg] },
  });
  assert.equal(redactedRpc.params.mcpServers[0].env[0].value, '[REDACTED]');

  // 2. End-to-end ACP mock script verifying:
  //    - stageMeta.qaSandbox (using bootQaSandbox's `url` field) reaches buildStageMcpServers -> handoff-qa injected
  //    - handoff-qa env is least-privilege (no HANDOFF_RUNNER_TOKEN / HANDOFF_SERVER_URL)
  //    - acp-client sets qaMcpActive=true -> onPermissionRequest receives qaMcpEnabled=true
  //    - permission-policy allows handoff-qa/*, denies foreign spoof (qa_mcp_spoof_denied),
  //      and denies edit_file + arbitrary shell during QA
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-qa-e2e-'));
  const mockAcpScript = path.join(tmpDir, 'mock-qa-acp.mjs');
  fs.writeFileSync(
    mockAcpScript,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const steps = JSON.parse(process.env.MOCK_QA_STEPS || '[]');
const rejectMcp = process.env.MOCK_REJECT_MCP === '1';
let sessionId = 'qa-acp-1';
let promptId = null;
let idx = 0;
let pendingRpc = null;
const outcomes = [];
let seenMcpServers = [];

function nextStep() {
  if (idx >= steps.length) {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify({ seenMcpServers, outcomes }) },
        },
      },
    });
    send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
    return;
  }
  const st = steps[idx];
  const tcId = 'tc-' + idx;
  send({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId: tcId,
        name: st.toolName,
        title: st.toolName,
        kind: st.kind || 'other',
        rawInput: st.rawInput || (st.command ? { CommandLine: st.command } : {}),
      },
    },
  });
  pendingRpc = 500 + idx;
  send({
    jsonrpc: '2.0',
    id: pendingRpc,
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall: { toolCallId: tcId, title: st.toolName, kind: st.kind || 'other' },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
      ],
    },
  });
}

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && msg.method === undefined) {
    if (msg.id === pendingRpc) {
      outcomes.push({ step: idx, ...(msg.result?.outcome || {}) });
      pendingRpc = null;
      idx += 1;
      nextStep();
    }
    return;
  }
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    if (rejectMcp && Array.isArray(msg.params?.mcpServers) && msg.params.mcpServers.length > 0) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'mcpServers not supported' } });
      return;
    }
    seenMcpServers = msg.params?.mcpServers || [];
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId } });
  } else if (msg.method === 'session/prompt') {
    promptId = msg.id;
    nextStep();
  }
});
`,
    'utf8'
  );

  try {
    const qaSteps = [
      { toolName: 'handoff-qa/qa_http_probe', kind: 'other' },
      {
        toolName: 'call_mcp_tool',
        kind: 'other',
        rawInput: { ServerName: 'handoff-qa', ToolName: 'qa_browser_snapshot' },
      },
      { toolName: 'evil/qa_http_probe', kind: 'other' },
      { toolName: 'edit_file', kind: 'edit', rawInput: { Path: 'src/server.js' } },
      { toolName: 'run_command', kind: 'execute', command: 'rm -rf /tmp/should-not-run' },
    ];

    const capturedDecisions = [];
    const buildStageMcpServers = ({ stageKey, stageMeta }) => {
      const qaServer = buildQaMcpServerForStage({
        stageKey,
        stageMeta,
        liveCfg: { profile: 'standard' },
        serverFeatures: null,
        cwd: tmpDir,
        env: { HANDOFF_RUNNER_TOKEN: 'must-never-leak', HANDOFF_SERVER_URL: 'http://internal:3456' },
      });
      return qaServer ? [qaServer] : [];
    };

    // Verify buildQaMcpServerForStage supports url, baseUrl, mcp-stdio, and enforces hardened/serverFeatures kill-switches
    assert.ok(
      buildQaMcpServerForStage({
        stageKey: '',
        stageMeta: { qaMode: 'bug-hunt', qaSandbox: { baseUrl: 'http://127.0.0.1:4322', tempDir: tmpDir } },
        liveCfg: { profile: 'standard' },
        cwd: tmpDir,
        env: {},
      }),
      'bug-hunt with baseUrl should attach handoff-qa'
    );
    assert.ok(
      buildQaMcpServerForStage({
        stageKey: 'stage-qa',
        stageMeta: { qaSandbox: { adapter: 'mcp-stdio', tempDir: tmpDir } },
        liveCfg: { profile: 'standard' },
        cwd: tmpDir,
        env: {},
      }),
      'mcp-stdio-only sandbox with tempDir should attach handoff-qa'
    );
    assert.equal(
      buildQaMcpServerForStage({
        stageKey: 'stage-qa',
        stageMeta: { qaSandbox: { url: 'http://127.0.0.1:4321', tempDir: tmpDir } },
        liveCfg: { profile: 'standard', features: { qaPlugins: true } },
        cwd: tmpDir,
        env: { HANDOFF_PROFILE: 'hardened' },
      }),
      null,
      'HANDOFF_PROFILE=hardened must suppress handoff-qa even when liveCfg.features.qaPlugins is true'
    );
    assert.ok(
      buildQaMcpServerForStage({
        stageKey: 'stage-qa',
        stageMeta: { qaSandbox: { url: 'http://127.0.0.1:4321', tempDir: tmpDir } },
        liveCfg: { profile: 'hardened', features: { qaPlugins: false } },
        cwd: tmpDir,
        env: { HANDOFF_PROFILE: 'hardened', HANDOFF_FEATURE_QA_PLUGINS: 'true' },
      }),
      'HANDOFF_FEATURE_QA_PLUGINS=true must re-enable handoff-qa in hardened profile'
    );
    assert.equal(
      buildQaMcpServerForStage({
        stageKey: 'stage-qa',
        stageMeta: { qaSandbox: { url: 'http://127.0.0.1:4321', tempDir: tmpDir } },
        liveCfg: { profile: 'standard' },
        serverFeatures: { qaPlugins: false },
        cwd: tmpDir,
        env: {},
      }),
      null,
      'serverFeatures.qaPlugins === false must suppress handoff-qa'
    );
    assert.equal(
      buildQaMcpServerForStage({
        stageKey: 'stage-review',
        stageMeta: { qaSandbox: { url: 'http://127.0.0.1:4321', tempDir: tmpDir } },
        liveCfg: { profile: 'standard' },
        cwd: tmpDir,
        env: {},
      }),
      null,
      'non-QA stages must never attach handoff-qa'
    );

    const qaStageMeta = {
      qaMode: 'bug-hunt',
      qaSandbox: {
        url: 'http://127.0.0.1:4321',
        tempDir: tmpDir,
        logFile: path.join(tmpDir, 'sandbox.log'),
      },
    };

    const fakeAdapter = {
      transports: ['acp'],
      runTurn: (opts) =>
        spawnAcpAgent({
          ...opts,
          command: process.execPath,
          args: [mockAcpScript],
          env: { ...opts.env, MOCK_QA_STEPS: JSON.stringify(qaSteps) },
        }),
    };

    // Exercise orchestrator's stageMeta -> buildStageMcpServers & permission handler precedence directly via spawnAcpAgent
    const stageMcpServers = buildStageMcpServers({
      stageKey: 'stage-qa',
      stageMeta: qaStageMeta,
    });
    assert.equal(stageMcpServers.length, 1);
    assert.equal(stageMcpServers[0].name, 'handoff-qa');
    assert.equal(
      stageMcpServers[0].env.some((e) => e.name === 'HANDOFF_RUNNER_TOKEN' || e.name === 'HANDOFF_SERVER_URL'),
      false,
      'handoff-qa env must not receive runner tokens or server URLs'
    );

    const turnRes = await fakeAdapter.runTurn({
      cwd: tmpDir,
      logFile: path.join(tmpDir, 'acp-qa.log'),
      prompt: 'Run QA checks',
      mcpServers: stageMcpServers,
      sandbox: true,
      onPermissionRequest: async (reqInfo, opts) => {
        // Mirror orchestrator spread order: stageMeta first, ACP-verified opts second
        const merged = { ...qaStageMeta, ...(opts || {}), stageSandbox: true, stageKey: 'stage-qa' };
        const verdict = evaluatePermissionRequest(reqInfo, {
          action: 'orchestrate',
          sandbox: merged.stageSandbox,
          readOnly: merged.stageSandbox,
          stageKey: merged.stageKey,
          qaMode: merged.qaMode,
          qaMcpEnabled: Boolean(merged.qaMcpEnabled),
        });
        capturedDecisions.push({ tool: reqInfo.toolName, decision: verdict.decision, rule: verdict.rule });
        return verdict.resolution || { outcome: 'cancelled' };
      },
    });

    assert.equal(turnRes.ok, true);
    const parsedOut = JSON.parse(turnRes.response);
    assert.equal(parsedOut.seenMcpServers.length, 1);
    assert.equal(parsedOut.seenMcpServers[0].name, 'handoff-qa');
    assert.deepEqual(
      capturedDecisions.map((d) => [d.decision, d.rule]),
      [
        ['allow', 'qa_mcp_allowed'],
        ['allow', 'qa_mcp_allowed'],
        ['deny', 'qa_mcp_spoof_denied'],
        ['deny', 'readonly_deny_file_edit'],
        ['deny', 'shell_denied_mutating_file'],
      ]
    );
    assert.deepEqual(
      parsedOut.outcomes.map((o) => o.optionId),
      ['allow_once', 'allow_once', 'reject_once', 'reject_once', 'reject_once']
    );

    // Verify ACP -32602 rejection sets qaMcpActive=false, and stageMeta cannot spoof qaMcpEnabled=true!
    const rejectedDecisions = [];
    const rejectedRes = await spawnAcpAgent({
      command: process.execPath,
      args: [mockAcpScript],
      cwd: tmpDir,
      logFile: path.join(tmpDir, 'acp-qa-rejected.log'),
      prompt: 'Run QA checks without MCP',
      mcpServers: stageMcpServers,
      env: {
        MOCK_QA_STEPS: JSON.stringify([{ toolName: 'handoff-qa/qa_http_probe', kind: 'other' }]),
        MOCK_REJECT_MCP: '1',
      },
      onPermissionRequest: async (reqInfo, opts) => {
        // Even if stageMeta tried to set qaMcpEnabled: true, opts.qaMcpEnabled (false) wins!
        const merged = { ...qaStageMeta, qaMcpEnabled: true, ...(opts || {}), stageSandbox: true, stageKey: 'stage-qa' };
        const verdict = evaluatePermissionRequest(reqInfo, {
          action: 'orchestrate',
          sandbox: true,
          readOnly: true,
          stageKey: 'stage-qa',
          qaMcpEnabled: Boolean(merged.qaMcpEnabled),
        });
        rejectedDecisions.push(verdict);
        return verdict.resolution || { outcome: 'cancelled' };
      },
    });
    assert.equal(rejectedRes.ok, true);
    assert.equal(rejectedDecisions.length, 1);
    assert.equal(rejectedDecisions[0].decision, 'ask');
    assert.equal(rejectedDecisions[0].rule, 'qa_mcp_not_enabled');

    // 3. Verify runner.js buildStageMcpServers suppresses handoff-qa when qaPlugins is disabled (hardened)
    const projectDir = path.join(tmpDir, 'demo-proj');
    fs.mkdirSync(projectDir, { recursive: true });
    const store = new MemoryDbStore();
    await store.createProject({ name: 'Demo', slug: 'demo-proj' });
    await store.updateHarnessSettings({
      orchestration: { stages: { explore: { enabled: false }, review: { enabled: false } } },
    });
    const item = await store.createItem({ project: 'demo-proj', type: 'feature', title: 'QA hardening check' });

    const runnerToken = 'r'.repeat(40);
    const server = createAppServer({
      store,
      customConfig: {
        runnerToken,
        features: { qaPlugins: false },
        auth: { password: '', passwordHash: '' },
      },
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const apiBaseUrl = `http://127.0.0.1:${server.address().port}`;
    try {
      await fetch(`${apiBaseUrl}/api/items/${item.id}/dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'orchestrate', message: 'Check QA suppression' }),
      });

      const seenServerNames = [];
      await startRunnerLoop({
        config: {
          serverUrl: apiBaseUrl,
          runnerToken,
          runnerId: 'qa-hardened-runner',
          projectPaths: { 'demo-proj': projectDir },
          runner: { maxConcurrency: 1, mode: 'auto', transport: 'acp' },
        },
        once: true,
        transport: 'acp',
        logsDir: path.join(tmpDir, 'runner-logs'),
        acpSpawnFn: (opts) => {
          for (const s of opts.mcpServers || []) seenServerNames.push(s.name);
          return spawnAcpAgent({
            ...opts,
            command: process.execPath,
            args: [mockAcpScript],
            env: { ...opts.env, MOCK_QA_STEPS: '[]' },
          });
        },
        logger: { log() {}, error() {} },
      });

      assert.ok(seenServerNames.includes('handoff'), 'Native handoff MCP should still be attached');
      assert.equal(
        seenServerNames.includes('handoff-qa'),
        false,
        'handoff-qa must not be attached when qaPlugins is disabled or outside QA stages'
      );
    } finally {
      await new Promise((r) => server.close(r));
    }

    // 4. Verify runCrossHarnessOrchestration passes stageMeta into buildStageMcpServers (even for non-QA stages)
    let capturedBuildMcpArgs = null;
    const mockRegistry = {
      get: () => ({
        id: 'agy',
        transports: ['acp'],
        defaultTransport: 'acp',
        defaultCommand: process.execPath,
        runTurn: async () => ({ ok: true, code: 0, response: 'DONE', usage: null }),
      }),
    };
    const mockDetected = { agy: { installed: true, defaultTransport: 'acp' } };
    const mockHarnessSettings = {
      defaultHarness: 'agy',
      orchestration: {
        stages: {
          explore: { enabled: false },
          implement: { enabled: true },
          review: { enabled: false },
        },
      },
    };
    const mockPipeline = resolveOrchestrationPipeline({
      harnessSettings: mockHarnessSettings,
      sessionHarness: 'agy',
      detectedById: mockDetected,
      registry: mockRegistry,
      config: {},
    });
    await runCrossHarnessOrchestration({
      session: { id: 'sess-qa-orch', action: 'orchestrate', metadata: { delivery_policy: 'branch_only' } },
      item: { id: 'FEAT-083', project: 'handoff', type: 'feature', title: 'Test', body: '## Plan\nExisting plan' },
      project: { slug: 'handoff', default_branch: 'v2' },
      pipeline: mockPipeline,
      cwd: tmpDir,
      logsDir: tmpDir,
      cliPath: path.join(REPO_ROOT, 'bin/handoff.js'),
      env: {},
      registry: mockRegistry,
      detectedById: mockDetected,
      harnessSettings: mockHarnessSettings,
      buildStageMcpServers: (args) => {
        capturedBuildMcpArgs = args;
        return [];
      },
      emitEvents: () => {},
      logger: { log() {}, error() {} },
    });
    assert.ok(capturedBuildMcpArgs, 'Orchestrator must invoke buildStageMcpServers');
    assert.equal(Object.hasOwn(capturedBuildMcpArgs, 'stageMeta'), true, 'buildStageMcpServers must receive stageMeta');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-083: DEFAULT_QA_SESSION_LIMITS exposes expected caps and zero new prod dependencies in package.json', () => {
  assert.equal(DEFAULT_QA_SESSION_LIMITS.maxHttpProbes, 60);
  assert.equal(DEFAULT_QA_SESSION_LIMITS.maxBrowserActions, 25);
  assert.equal(DEFAULT_QA_SESSION_LIMITS.maxScreenshots, 6);

  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(Object.keys(pkg.dependencies || {}).sort(), ['pg', 'ws']);
  assert.equal(pkg.bin['handoff-qa-mcp'], './bin/handoff-qa-mcp.js');
});

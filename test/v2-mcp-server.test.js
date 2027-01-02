import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { TOOL_ROOT } from '../src/core/config.js';
import {
  MCP_TOOLS,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  DEFAULT_MCP_PROTOCOL_VERSION,
  parseMcpSessionContext,
  filterMcpToolsForContext,
  createHandoffMcpServer,
} from '../src/core/mcp-server.js';
import {
  HANDOFF_MCP_SERVER_NAME,
  buildHandoffMcpServerConfig,
  hasHandoffMcpServer,
  redactJsonRpcForLog,
  establishAcpSession,
} from '../src/core/acp-session.js';
import { spawnAcpAgent } from '../src/core/acp-client.js';
import { AgyAdapter } from '../src/core/harnesses/agy.js';
import { OpenCodeAdapter } from '../src/core/harnesses/opencode.js';
import { GeminiCliAdapter } from '../src/core/harnesses/gemini.js';
import { CustomHarnessAdapter } from '../src/core/harnesses/custom.js';
import { createAppServer } from '../src/server.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { runQuickWorkWithReview } from '../src/core/cross-harness-orchestrator.js';
import { MemoryDbStore } from './helpers/memory-db-store.js';

function createMockApi(handler) {
  const calls = [];
  return {
    calls,
    async request(apiPath, opts = {}) {
      calls.push({ apiPath, method: opts.method || 'GET', body: opts.body ?? null, signal: opts.signal });
      return handler(apiPath, opts);
    },
  };
}

function createFakeAcpChild({
  sessionId = 'acp-sess-1',
  onSessionResume = null,
  onSessionLoad = null,
  onSessionNew = null,
  onPrompt = null,
} = {}) {
  const child = new EventEmitter();
  child.pid = 42424;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    process.nextTick(() => child.emit('close', 0, null));
    return true;
  };

  const received = [];
  const send = (obj) => {
    child.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  let buf = '';
  child.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      received.push(msg);

      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              sessionCapabilities: { resume: {}, load: {} },
            },
          },
        });
      } else if (msg.method === 'session/resume') {
        if (onSessionResume) {
          onSessionResume(msg, send);
        } else {
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId || sessionId } });
        }
      } else if (msg.method === 'session/load') {
        if (onSessionLoad) {
          onSessionLoad(msg, send);
        } else {
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: msg.params.sessionId || sessionId } });
        }
      } else if (msg.method === 'session/new') {
        if (onSessionNew) {
          onSessionNew(msg, send);
        } else {
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId } });
        }
      } else if (msg.method === 'session/prompt') {
        if (onPrompt) {
          onPrompt(msg, send);
        } else {
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }
      }
    }
  });

  child.stdin.on('end', () => {
    if (!child.killed) {
      child.killed = true;
      process.nextTick(() => child.emit('close', 0, null));
    }
  });

  return { child, received, send };
}

test('FEAT-049: MCP stdio framing enforces UTF-8 NDJSON, zero embedded newlines, stderr-only logs, and JSON-RPC 2.0 semantics', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const stdoutChunks = [];
  const stderrChunks = [];
  stdout.on('data', (c) => stdoutChunks.push(c.toString('utf8')));
  stderr.on('data', (c) => stderrChunks.push(c.toString('utf8')));

  const api = createMockApi(async (apiPath) => {
    if (apiPath === '/api/items/FEAT-049/chat') {
      return {
        item: {
          id: 'FEAT-049',
          title: 'Multiline\nTitle\r\nWith Breaks',
          body: 'Line 1\nLine 2\nLine 3',
        },
        messages: [],
      };
    }
    return { projects: [] };
  });

  const server = createHandoffMcpServer({
    api,
    env: { HANDOFF_SESSION_ID: 'sess-frame-1' },
    stdin,
    stdout,
    stderr,
    debug: true,
  });
  server.start();

  // Send initialize (supported version), notification (no response), ping, malformed JSON, unknown method, unknown tool, multiline tool result
  stdin.write(
    [
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-11-25' },
      }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'initialize',
        params: { protocolVersion: '1999-01-01' },
      }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
      '{bad json line',
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'nonexistent/method' }),
      JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'handoff_nope' } }),
      JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'handoff_show', arguments: { itemId: 'FEAT-049' } },
      }),
    ].join('\n') + '\n'
  );

  // Wait briefly for async tool calls to flush
  await new Promise((r) => setTimeout(r, 40));
  await server.close();

  const rawStdout = stdoutChunks.join('');
  const lines = rawStdout.split('\n').filter((l) => l.length > 0);
  // 7 responses total (notification MUST NOT emit a response)
  assert.equal(lines.length, 7);

  // Every single stdout line must be valid standalone JSON-RPC 2.0 (proves zero embedded literal newlines)
  const parsed = lines.map((line) => JSON.parse(line));
  const byId = new Map(parsed.map((msg) => [msg.id, msg]));

  assert.equal(byId.get(1).result.protocolVersion, '2025-11-25');
  assert.equal(byId.get(1).result.serverInfo.name, 'handoff');
  assert.ok(SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(byId.get(1).result.protocolVersion));

  assert.equal(byId.get(2).result.protocolVersion, DEFAULT_MCP_PROTOCOL_VERSION);

  assert.deepEqual(byId.get(3).result, {});

  assert.equal(byId.get(null).error.code, -32700);

  assert.equal(byId.get(4).error.code, -32601);

  assert.equal(byId.get(5).error.code, -32602);

  assert.equal(byId.get(6).result.isError, false);
  const decodedPayload = JSON.parse(byId.get(6).result.content[0].text);
  assert.equal(decodedPayload.item.body, 'Line 1\nLine 2\nLine 3');

  // Debug diagnostics go strictly to stderr, never stdout
  const rawStderr = stderrChunks.join('');
  assert.match(rawStderr, /\[handoff-mcp\] started stdio transport/);
  assert.match(rawStderr, /\[handoff-mcp\] notification: notifications\/initialized/);
});

test('FEAT-049: all 13 MCP tools dispatch via handoff-ops & agent-bus, lock sessionId provenance to env, and return isError=true on logical failures', async () => {
  const api = createMockApi(async (apiPath, opts) => {
    if (apiPath === '/api/projects') return { projects: [{ slug: 'handoff' }] };
    if (apiPath.startsWith('/api/items?')) return { items: [{ id: 'FEAT-049' }] };
    if (apiPath === '/api/items/FEAT-049/chat') return { item: { id: 'FEAT-049' }, messages: [] };
    if (apiPath === '/api/runners/dashboard') return { runners: [] };
    if (apiPath.startsWith('/api/proposals?')) return { proposals: [] };
    if (apiPath === '/api/proposals' && opts.method === 'POST') {
      return { proposal: { id: 'prop-1', mode: opts.body.mode, sessionId: opts.body.sessionId } };
    }
    if (apiPath === '/api/items/FEAT-049/dispatch' && opts.method === 'POST') {
      return { session: { id: 'disp-1' }, receivedSessionId: opts.body.sessionId };
    }
    if (apiPath === '/api/agent-bus/notify') {
      return { ok: true, sourceSessionId: opts.body.sourceSessionId };
    }
    if (apiPath === '/api/agent-bus/ask' && opts.method === 'POST') {
      return { session: { id: 'ask-sess-9' }, provenance: { sourceSessionId: opts.body.sourceSessionId } };
    }
    if (apiPath.startsWith('/api/agent-bus/ask/ask-sess-9')) {
      return { done: true, status: 'completed', item_id: 'AGENT-ALPHA', answer: 'Port 3456' };
    }
    if (apiPath === '/api/agent-bus/delegate') {
      return { ok: true, mode: 'direct', sourceSessionId: opts.body.sourceSessionId };
    }
    if (apiPath === '/api/items/MISSING/chat') {
      const err = new Error('Item MISSING not found');
      err.status = 404;
      throw err;
    }
    throw new Error(`Unexpected API call: ${opts.method || 'GET'} ${apiPath}`);
  });

  const server = createHandoffMcpServer({
    api,
    env: {
      HANDOFF_SESSION_ID: 'sess-real-123',
      HANDOFF_ITEM_ID: 'AGENT-HANDOFF',
      HANDOFF_DEFAULT_BRANCH: 'v2',
      HANDOFF_MCP_IS_AGENT: '1',
      HANDOFF_MCP_DISPATCH_POLICY: 'direct',
    },
    pollWaitMs: 50,
  });

  const callTool = async (name, args = {}) => {
    const res = await server.handleMessage({
      jsonrpc: '2.0',
      id: name,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    assert.ok(res && !res.error, `Unexpected RPC error for ${name}: ${JSON.stringify(res)}`);
    return res.result;
  };

  assert.equal(MCP_TOOLS.length, 17);

  const rProjects = await callTool('handoff_projects');
  assert.equal(rProjects.isError, false);
  assert.deepEqual(JSON.parse(rProjects.content[0].text), { projects: [{ slug: 'handoff' }] });

  const rList = await callTool('handoff_list', { project: 'handoff', status: 'todo', priority: 'high' });
  assert.equal(rList.isError, false);
  assert.ok(api.calls.some((c) => c.apiPath === '/api/items?project=handoff&status=todo&priority=high'));

  const rShow = await callTool('handoff_show', { itemId: 'FEAT-049' });
  assert.equal(rShow.isError, false);

  const rStatus = await callTool('handoff_status');
  assert.equal(rStatus.isError, false);

  const rProposals = await callTool('handoff_proposals', { status: 'all' });
  assert.equal(rProposals.isError, false);
  assert.ok(api.calls.some((c) => c.apiPath === '/api/proposals?status=all'));

  // All mutating & bus tools: inject spoofed sessionId/sourceSessionId in args and verify env wins
  await callTool('handoff_propose_create', {
    title: 'New Bug',
    project: 'handoff',
    type: 'bug',
    sessionId: 'spoofed-sess',
  });
  await callTool('handoff_propose_update', {
    itemId: 'FEAT-049',
    status: 'in_progress',
    appendNote: 'Working on it',
    sessionId: 'spoofed-sess',
  });
  await callTool('handoff_propose_dispatch', {
    targetItemId: 'FEAT-049',
    action: 'orchestrate',
    message: 'Run pipeline',
    sessionId: 'spoofed-sess',
  });
  await callTool('handoff_propose_merge', {
    itemId: 'FEAT-049',
    codeBranch: 'feat/feat-049',
    summary: 'Ready',
    sessionId: 'spoofed-sess',
  });
  await callTool('handoff_dispatch', {
    itemId: 'FEAT-049',
    action: 'orchestrate',
    message: 'Go',
    sessionId: 'spoofed-sess',
  });
  await callTool('handoff_notify', {
    targetItemId: 'AGENT-ALPHA',
    note: 'Heads up',
    sourceSessionId: 'spoofed-sess',
  });
  const rAsk = await callTool('handoff_ask', {
    targetItemId: 'AGENT-ALPHA',
    question: 'What port?',
    timeoutSeconds: 10,
    sourceSessionId: 'spoofed-sess',
  });
  assert.equal(rAsk.isError, false);
  assert.equal(JSON.parse(rAsk.content[0].text).answer, 'Port 3456');

  await callTool('handoff_delegate', {
    targetItemId: 'AGENT-ALPHA',
    goal: 'Audit deps',
    sourceSessionId: 'spoofed-sess',
  });

  // Verify every POST call carried authoritative env HANDOFF_SESSION_ID and never spoofed-sess
  const postCalls = api.calls.filter((c) => c.method === 'POST');
  assert.equal(postCalls.length, 8);
  for (const call of postCalls) {
    const sentSession = call.body.sessionId ?? call.body.sourceSessionId;
    assert.equal(sentSession, 'sess-real-123', `Provenance mismatch on ${call.apiPath}`);
  }
  const mergeCall = postCalls.find((c) => c.apiPath === '/api/proposals' && c.body.mode === 'merge');
  assert.equal(mergeCall.body.targetBranch, 'v2');

  // Logical failures (validation & HTTP 404) return isError: true, NOT JSON-RPC error
  const missingTitle = await callTool('handoff_propose_create', {});
  assert.equal(missingTitle.isError, true);
  assert.match(missingTitle.content[0].text, /title is required/i);

  const missingItem = await callTool('handoff_show', { itemId: 'MISSING' });
  assert.equal(missingItem.isError, true);
  assert.match(missingItem.content[0].text, /not found/i);
});

test('FEAT-049: tools/list mode filtering & defense-in-depth tools/call blocking across all session modes', async () => {
  const READ_ONLY_PLUS_ASK = [
    'handoff_projects',
    'handoff_list',
    'handoff_show',
    'handoff_status',
    'handoff_proposals',
    'handoff_ask',
    'handoff_graph_query',
    'handoff_note_read',
    'handoff_graph_impact',
  ];

  const cases = [
    {
      label: 'Agent Advisor (approval)',
      env: { HANDOFF_MCP_IS_AGENT: '1', HANDOFF_MCP_ACTION: 'message', HANDOFF_MCP_SANDBOX: '1', HANDOFF_MCP_DISPATCH_POLICY: 'approval' },
      expectedCount: 16,
      mustExclude: ['handoff_dispatch'],
      mustInclude: ['handoff_propose_create', 'handoff_propose_note_update', 'handoff_propose_dispatch', 'handoff_delegate', 'handoff_notify', 'handoff_ask', 'handoff_graph_query', 'handoff_note_read', 'handoff_graph_impact'],
    },
    {
      label: 'Agent Advisor/Hands-On (direct)',
      env: { HANDOFF_MCP_IS_AGENT: '1', HANDOFF_MCP_ACTION: 'message', HANDOFF_MCP_SANDBOX: '0', HANDOFF_MCP_DISPATCH_POLICY: 'direct' },
      expectedCount: 17,
      mustExclude: [],
      mustInclude: ['handoff_dispatch', 'handoff_delegate', 'handoff_propose_note_update', 'handoff_graph_query'],
    },
    {
      label: 'Agent Research & Plan (even with direct dispatchPolicy)',
      env: { HANDOFF_MCP_IS_AGENT: '1', HANDOFF_MCP_ACTION: 'plan', HANDOFF_MCP_SANDBOX: '1', HANDOFF_MCP_DISPATCH_POLICY: 'direct' },
      expectedExact: READ_ONLY_PLUS_ASK,
    },
    {
      label: 'Ephemeral Ask (even with direct dispatchPolicy)',
      env: { HANDOFF_MCP_IS_AGENT: '1', HANDOFF_MCP_EPHEMERAL_ASK: '1', HANDOFF_MCP_DISPATCH_POLICY: 'direct' },
      expectedExact: READ_ONLY_PLUS_ASK,
    },
    {
      label: 'Ticket Read-Only / Plan sandbox',
      env: { HANDOFF_MCP_IS_AGENT: '0', HANDOFF_MCP_ACTION: 'plan', HANDOFF_MCP_SANDBOX: '1', HANDOFF_MCP_READ_ONLY: '1' },
      expectedExact: READ_ONLY_PLUS_ASK,
    },
    {
      label: 'Ticket Writable (keeps ask-gated proposal/dispatch tools, strips handoff_delegate)',
      env: { HANDOFF_MCP_IS_AGENT: '0', HANDOFF_MCP_ACTION: 'work', HANDOFF_MCP_SANDBOX: '0', HANDOFF_MCP_READ_ONLY: '0' },
      expectedCount: 16,
      mustExclude: ['handoff_delegate'],
      mustInclude: ['handoff_propose_create', 'handoff_propose_update', 'handoff_propose_note_update', 'handoff_propose_merge', 'handoff_dispatch', 'handoff_notify', 'handoff_ask', 'handoff_graph_query', 'handoff_note_read', 'handoff_graph_impact'],
    },
  ];

  for (const tc of cases) {
    const ctx = parseMcpSessionContext(tc.env);
    const names = filterMcpToolsForContext(ctx).map((t) => t.name);
    if (tc.expectedExact) {
      assert.deepEqual(names, tc.expectedExact, `Exact tool list mismatch for ${tc.label}`);
    } else {
      assert.equal(names.length, tc.expectedCount, `Tool count mismatch for ${tc.label}`);
      for (const inc of tc.mustInclude || []) {
        assert.ok(names.includes(inc), `Expected ${inc} in ${tc.label}`);
      }
      for (const exc of tc.mustExclude || []) {
        assert.ok(!names.includes(exc), `Did not expect ${exc} in ${tc.label}`);
      }
    }
  }

  // Defense-in-depth: direct tools/call on a blocked tool returns isError: true and makes ZERO API calls
  const api = createMockApi(async () => {
    throw new Error('Should not reach API for blocked tool');
  });
  const ticketServer = createHandoffMcpServer({
    api,
    env: { HANDOFF_MCP_IS_AGENT: '0', HANDOFF_MCP_ACTION: 'work', HANDOFF_MCP_SANDBOX: '0' },
  });
  const blockedRes = await ticketServer.handleMessage({
    jsonrpc: '2.0',
    id: 99,
    method: 'tools/call',
    params: { name: 'handoff_delegate', arguments: { targetItemId: 'AGENT-ALPHA', goal: 'do it' } },
  });
  assert.equal(blockedRes.result.isError, true);
  assert.match(blockedRes.result.content[0].text, /restricted to Workspace\/Project Agent/i);
  assert.equal(api.calls.length, 0);
});

test('FEAT-049: stdin EOF aborts in-flight handoff_ask cleanly without adding process listeners', async () => {
  const beforeSigint = process.listenerCount('SIGINT');
  const beforeSigterm = process.listenerCount('SIGTERM');

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  let cancelCalled = false;

  const api = createMockApi(async (apiPath, opts) => {
    if (apiPath === '/api/agent-bus/ask' && opts.method === 'POST') {
      return { session: { id: 'ask-abort-1' } };
    }
    if (apiPath.startsWith('/api/agent-bus/ask/ask-abort-1')) {
      return new Promise((_, reject) => {
        opts.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      });
    }
    if (apiPath === '/api/sessions/ask-abort-1/cancel') {
      cancelCalled = true;
      return { ok: true };
    }
    return {};
  });

  const server = createHandoffMcpServer({
    api,
    env: { HANDOFF_SESSION_ID: 'sess-caller-1', HANDOFF_MCP_IS_AGENT: '1' },
    stdin,
    stdout,
    pollWaitMs: 5000,
  });
  server.start();

  stdin.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'handoff_ask', arguments: { targetItemId: 'AGENT-ALPHA', question: 'Slow?', timeoutSeconds: 30 } },
    })}\n`
  );

  // Allow POST /api/agent-bus/ask to start polling
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(process.listenerCount('SIGINT'), beforeSigint);
  assert.equal(process.listenerCount('SIGTERM'), beforeSigterm);

  // Simulate host harness closing MCP stdin
  stdin.end();
  await new Promise((r) => setTimeout(r, 60));
  await server.close();

  assert.equal(cancelCalled, true, 'Expected remote ask session cancel on stdin EOF');
});

test('FEAT-049: spawned bin/handoff-mcp.js smoke test communicates cleanly over real stdio with mock HTTP server', async () => {
  const receivedRequests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');
      const body = bodyStr ? JSON.parse(bodyStr) : null;
      receivedRequests.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization || '',
        body,
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/api/projects') {
        res.end(JSON.stringify({ projects: [{ slug: 'handoff', name: 'Handoff' }] }));
        return;
      }
      if (req.url === '/api/proposals' && req.method === 'POST') {
        res.end(JSON.stringify({ proposal: { id: 'prop-smoke-1', title: body.title } }));
        return;
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const child = spawn(process.execPath, [path.join(TOOL_ROOT, 'bin/handoff-mcp.js')], {
      env: {
        ...process.env,
        HANDOFF_SERVER_URL: `http://127.0.0.1:${port}`,
        HANDOFF_RUNNER_TOKEN: 'smoke-secret-token',
        HANDOFF_SESSION_ID: 'sess-smoke-42',
        HANDOFF_ITEM_ID: 'AGENT-HANDOFF',
        HANDOFF_MCP_IS_AGENT: '1',
        HANDOFF_MCP_DISPATCH_POLICY: 'approval',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutLines = [];
    let stderrText = '';
    let buf = '';
    const waitForCount = (count) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${count} MCP lines (got ${stdoutLines.length})`)), 5000);
        const check = () => {
          if (stdoutLines.length >= count) {
            clearTimeout(timer);
            resolve();
          }
        };
        child.stdout.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          let nl;
          while ((nl = buf.indexOf('\n')) !== -1) {
            const line = buf.slice(0, nl);
            buf = buf.slice(nl + 1);
            if (line.trim()) stdoutLines.push(line);
          }
          check();
        });
        check();
      });

    child.stderr.on('data', (c) => {
      stderrText += c.toString('utf8');
    });

    const waitFour = waitForCount(4);
    child.stdin.write(
      [
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'handoff_projects', arguments: {} } }),
        JSON.stringify({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: {
            name: 'handoff_propose_create',
            arguments: { title: 'Smoke Ticket', project: 'handoff', sessionId: 'evil-spoof' },
          },
        }),
      ].join('\n') + '\n'
    );

    await waitFour;
    child.stdin.end();
    const exitCode = await new Promise((resolve) => child.once('close', (code) => resolve(code)));
    assert.equal(exitCode, 0, `Expected clean exit 0, stderr: ${stderrText}`);

    const responses = stdoutLines.map((l) => JSON.parse(l));
    assert.equal(responses[0].result.protocolVersion, '2025-06-18');
    // Approval mode agent exposes 16 tools (excludes handoff_dispatch)
    const listedNames = responses[1].result.tools.map((t) => t.name);
    assert.equal(listedNames.length, 16);
    assert.ok(!listedNames.includes('handoff_dispatch'));

    assert.equal(responses[2].result.isError, false);
    assert.equal(responses[3].result.isError, false);

    assert.equal(receivedRequests.length, 2);
    assert.equal(receivedRequests[0].auth, 'Bearer smoke-secret-token');
    assert.equal(receivedRequests[1].body.sessionId, 'sess-smoke-42');
    assert.equal(receivedRequests[1].body.itemId, 'AGENT-HANDOFF');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('FEAT-049: buildHandoffMcpServerConfig uses ACP EnvVariable array & redactJsonRpcForLog scrubs secrets in .log files', async () => {
  const cfg = buildHandoffMcpServerConfig({
    env: {
      HANDOFF_SERVER_URL: 'http://127.0.0.1:3456',
      HANDOFF_RUNNER_TOKEN: 'super-secret-runner-token',
      HANDOFF_SESSION_ID: 'sess-1',
    },
  });

  assert.equal(cfg.name, HANDOFF_MCP_SERVER_NAME);
  assert.equal(path.isAbsolute(cfg.command), true);
  assert.equal(cfg.command, path.resolve(process.execPath));
  assert.equal(cfg.args.length, 1);
  assert.equal(path.isAbsolute(cfg.args[0]), true);
  assert.ok(cfg.args[0].endsWith(path.join('bin', 'handoff-mcp.js')));
  assert.ok(Array.isArray(cfg.env));
  assert.deepEqual(cfg.env, [
    { name: 'HANDOFF_SERVER_URL', value: 'http://127.0.0.1:3456' },
    { name: 'HANDOFF_RUNNER_TOKEN', value: 'super-secret-runner-token' },
    { name: 'HANDOFF_SESSION_ID', value: 'sess-1' },
  ]);
  assert.equal(hasHandoffMcpServer([cfg]), true);
  assert.equal(hasHandoffMcpServer([]), false);

  // Unit check for redactJsonRpcForLog (env & headers)
  const sampleRpc = {
    jsonrpc: '2.0',
    id: 2,
    method: 'session/new',
    params: {
      cwd: '/tmp/repo',
      mcpServers: [
        cfg,
        {
          type: 'http',
          name: 'ext',
          url: 'https://example.com/mcp',
          headers: [{ name: 'Authorization', value: 'Bearer secret-hdr' }],
        },
      ],
    },
  };
  const redacted = redactJsonRpcForLog(sampleRpc);
  assert.notEqual(redacted, sampleRpc);
  // Original untouched
  assert.equal(sampleRpc.params.mcpServers[0].env[1].value, 'super-secret-runner-token');
  assert.equal(redacted.params.mcpServers[0].env[1].value, '[REDACTED]');
  assert.equal(redacted.params.mcpServers[1].headers[0].value, '[REDACTED]');

  // End-to-end spawnAcpAgent check: real token goes to child stdin, NEVER to logFile
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-mcp-redact-'));
  const logFile = path.join(tmpDir, 'acp.log');
  const mock = createFakeAcpChild({ sessionId: 'redact-sess' });

  try {
    const res = await spawnAcpAgent({
      harness: 'agy',
      command: 'agy',
      cwd: tmpDir,
      logFile,
      prompt: 'hi',
      mcpServers: [cfg],
      spawnProcess: () => mock.child,
    });
    assert.equal(res.ok, true);
    assert.equal(res.mcpServersAccepted, true);

    const sentNew = mock.received.find((m) => m.method === 'session/new');
    assert.equal(
      sentNew.params.mcpServers[0].env.find((e) => e.name === 'HANDOFF_RUNNER_TOKEN').value,
      'super-secret-runner-token'
    );

    const logContent = fs.readFileSync(logFile, 'utf8');
    assert.equal(logContent.includes('super-secret-runner-token'), false, 'Runner token MUST be redacted from ACP log file');
    assert.ok(logContent.includes('[REDACTED]'), 'Expected [REDACTED] marker in ACP log file');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-049: establishAcpSession non-poisoning -32602 fallback across session/new, session/resume, and session/load', async () => {
  const mcpServer = buildHandoffMcpServerConfig({ env: { HANDOFF_SESSION_ID: 's1' } });
  const baseSessionParams = { cwd: '/tmp/repo', mcpServers: [mcpServer] };

  // 1. session/new rejects mcpServers with -32602 -> retries with [] and succeeds with mcpServersAccepted=false
  {
    const calls = [];
    const res = await establishAcpSession({
      sendRequest: async (method, params) => {
        calls.push({ method, mcpCount: params.mcpServers.length });
        if (params.mcpServers.length > 0) {
          const err = new Error('Invalid params: mcpServers unsupported');
          err.code = -32602;
          throw err;
        }
        return { sessionId: 'new-fallback-1' };
      },
      baseSessionParams,
    });
    assert.equal(res.method, 'session/new');
    assert.equal(res.mcpServersAccepted, false);
    assert.deepEqual(calls, [
      { method: 'session/new', mcpCount: 1 },
      { method: 'session/new', mcpCount: 0 },
    ]);
  }

  // 2. session/resume rejects mcpServers with -32602 -> retries session/resume with [] and succeeds
  {
    const calls = [];
    const res = await establishAcpSession({
      sendRequest: async (method, params) => {
        calls.push({ method, mcpCount: params.mcpServers.length });
        if (method === 'session/resume' && params.mcpServers.length > 0) {
          const err = new Error('Invalid params');
          err.code = -32602;
          throw err;
        }
        return { sessionId: params.sessionId };
      },
      baseSessionParams,
      agentCapabilities: { sessionCapabilities: { resume: {} } },
      resumeSessionId: 'res-1',
    });
    assert.equal(res.method, 'session/resume');
    assert.equal(res.mcpServersAccepted, false);
    assert.deepEqual(calls, [
      { method: 'session/resume', mcpCount: 1 },
      { method: 'session/resume', mcpCount: 0 },
    ]);
  }

  // 3. session/load rejects mcpServers with -32602 -> retries within same suppressUpdates=true block
  {
    const calls = [];
    const suppressTrace = [];
    const res = await establishAcpSession({
      sendRequest: async (method, params) => {
        calls.push({ method, mcpCount: params.mcpServers.length });
        if (method === 'session/load' && params.mcpServers.length > 0) {
          const err = new Error('Invalid params');
          err.code = -32602;
          throw err;
        }
        return { sessionId: params.sessionId };
      },
      baseSessionParams,
      agentCapabilities: { loadSession: true },
      resumeSessionId: 'load-1',
      onSuppressUpdates: (v) => suppressTrace.push(v),
    });
    assert.equal(res.method, 'session/load');
    assert.equal(res.mcpServersAccepted, false);
    assert.deepEqual(suppressTrace, [true, false]);
    assert.deepEqual(calls, [
      { method: 'session/load', mcpCount: 1 },
      { method: 'session/load', mcpCount: 0 },
    ]);
  }

  // 4. NON-POISONING stale resumeSessionId: session/resume fails with -32602 on BOTH attempts;
  //    fallback to session/new MUST STILL send mcpServers and return mcpServersAccepted=true!
  {
    const calls = [];
    const res = await establishAcpSession({
      sendRequest: async (method, params) => {
        calls.push({ method, mcpCount: params.mcpServers.length });
        if (method === 'session/resume') {
          const err = new Error('Invalid params: unknown sessionId');
          err.code = -32602;
          throw err;
        }
        return { sessionId: 'fresh-with-mcp' };
      },
      baseSessionParams,
      agentCapabilities: { sessionCapabilities: { resume: {} } },
      resumeSessionId: 'stale-id',
    });
    assert.equal(res.method, 'session/new');
    assert.equal(res.sessionResult.sessionId, 'fresh-with-mcp');
    assert.equal(res.mcpServersAccepted, true);
    assert.deepEqual(calls, [
      { method: 'session/resume', mcpCount: 1 },
      { method: 'session/resume', mcpCount: 0 },
      { method: 'session/new', mcpCount: 1 },
    ]);
  }
});

test('FEAT-049: spawnAcpAgent propagates handoffMcpEnabled=true when accepted and false after -32602 fallback', async () => {
  const cfg = buildHandoffMcpServerConfig({ env: { HANDOFF_SESSION_ID: 's-perm' } });

  const runWithRejection = async (rejectMcp) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-acp-perm-flag-'));
    const logFile = path.join(tmpDir, 'acp.log');
    const seenMcpFlags = [];
    const mock = createFakeAcpChild({
      onSessionNew: (msg, send) => {
        if (rejectMcp && msg.params.mcpServers.length > 0) {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32602, message: 'mcpServers not supported' },
          });
          return;
        }
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-perm' } });
      },
      onPrompt: (msg, send) => {
        // Trigger a permission request mid-turn
        send({
          jsonrpc: '2.0',
          id: 777,
          method: 'session/request_permission',
          params: {
            sessionId: 'sess-perm',
            toolCall: { toolCallId: 'tc-1', title: 'handoff__handoff_list', kind: 'read' },
            options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
          },
        });
        // Complete turn shortly after permission response arrives
        setTimeout(() => {
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }, 25);
      },
    });

    try {
      const res = await spawnAcpAgent({
        harness: 'agy',
        command: 'agy',
        cwd: tmpDir,
        logFile,
        prompt: 'check',
        mcpServers: [cfg],
        spawnProcess: () => mock.child,
        onPermissionRequest: async (_reqInfo, opts) => {
          seenMcpFlags.push(opts?.handoffMcpEnabled);
          return { outcome: 'selected', optionId: 'allow_once' };
        },
      });
      return { res, seenMcpFlags };
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  };

  const accepted = await runWithRejection(false);
  assert.equal(accepted.res.ok, true);
  assert.equal(accepted.res.mcpServersAccepted, true);
  assert.deepEqual(accepted.seenMcpFlags, [true]);

  const rejected = await runWithRejection(true);
  assert.equal(rejected.res.ok, true);
  assert.equal(rejected.res.mcpServersAccepted, false);
  assert.deepEqual(rejected.seenMcpFlags, [false]);
});

test('FEAT-049: ACP harness adapters forward mcpServers to acpSpawnFn and runner injects MCP only on ACP sessions', async () => {
  const sampleMcp = [buildHandoffMcpServerConfig({ env: { HANDOFF_SESSION_ID: 's-adapt' } })];

  // 1. All 4 ACP-capable adapters forward mcpServers to acpSpawnFn
  for (const adapter of [
    new AgyAdapter(),
    new OpenCodeAdapter(),
    new GeminiCliAdapter({ transport: 'acp' }),
    new CustomHarnessAdapter({ id: 'goose', template: 'goose' }),
  ]) {
    let seenMcp = null;
    await adapter.runTurn({
      cwd: process.cwd(),
      logFile: '/tmp/unused.log',
      prompt: 'test',
      transport: 'acp',
      mcpServers: sampleMcp,
      acpSpawnFn: async (opts) => {
        seenMcp = opts.mcpServers;
        return { ok: true, code: 0, response: 'done' };
      },
    });
    assert.deepEqual(seenMcp, sampleMcp, `Adapter ${adapter.id} must forward mcpServers to acpSpawnFn`);
  }

  // 2. Runner integration: ACP session injects handoff MCP server + MCP prompt; stream-json session uses CLI-only
  const store = new MemoryDbStore();
  const project = await store.createProject({ name: 'Handoff', slug: 'handoff', default_branch: 'v2' });
  const item = await store.createItem({
    project: project.slug,
    type: 'feature',
    title: 'Test MCP injection',
    body: 'Check runner injection.',
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-runner-mcp-'));
  const runnerToken = 'runner-tok-123';
  const server = createAppServer({
    store,
    customConfig: {
      runnerToken,
      auth: { username: 'admin', password: '', passwordHash: '' },
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const serverUrl = `http://127.0.0.1:${port}`;

  try {
    // 2a. ACP session (agy/acp)
    const dispatchAcp = await fetch(`${serverUrl}/api/items/${item.id}/dispatch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${runnerToken}`,
      },
      body: JSON.stringify({
        action: 'message',
        harness: 'agy',
        message: 'Check status',
      }),
    });
    assert.equal(dispatchAcp.status, 201);

    const acpCalls = [];
    await startRunnerLoop({
      config: {
        serverUrl,
        runnerToken,
        runnerId: 'test-runner-acp',
        runnerName: 'test-runner-acp',
        projectPaths: { [project.slug]: tmpDir },
        runner: { harness: 'agy', transport: 'acp', maxConcurrency: 1 },
      },
      once: true,
      logsDir: path.join(tmpDir, 'logs'),
      detectHarnessesFn: async () => ({
        installedIds: ['agy', 'claude'],
        harnesses: [
          { id: 'agy', installed: true, defaultTransport: 'acp', transports: ['acp', 'stream-json'] },
          { id: 'claude', installed: true, defaultTransport: 'stream-json', transports: ['stream-json'] },
        ],
      }),
      acpSpawnFn: async (opts) => {
        acpCalls.push(opts);
        return { ok: true, code: 0, response: 'ACP done', mcpServersAccepted: true };
      },
      logger: { log() {}, warn() {}, error() {} },
    });

    assert.equal(acpCalls.length, 1);
    assert.equal(acpCalls[0].mcpServers.length, 1);
    assert.equal(acpCalls[0].mcpServers[0].name, 'handoff');
    assert.equal(acpCalls[0].mcpServers[0].command, path.resolve(process.execPath));
    assert.ok(acpCalls[0].mcpServers[0].args[0].endsWith(path.join('bin', 'handoff-mcp.js')));
    assert.ok(Array.isArray(acpCalls[0].mcpServers[0].env));
    assert.equal(
      acpCalls[0].mcpServers[0].env.find((e) => e.name === 'HANDOFF_RUNNER_TOKEN').value,
      runnerToken
    );
    assert.match(acpCalls[0].prompt, /MCP Preferred, CLI Fallback/);
    assert.match(acpCalls[0].prompt, /handoff_propose_update/);

    // 2b. Stream-JSON session (claude/stream-json) -> NO mcpServers, CLI-only prompt
    const dispatchCli = await fetch(`${serverUrl}/api/items/${item.id}/dispatch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${runnerToken}`,
      },
      body: JSON.stringify({
        action: 'message',
        harness: 'claude',
        message: 'Check via CLI',
      }),
    });
    assert.equal(dispatchCli.status, 201);

    const streamCalls = [];
    await startRunnerLoop({
      config: {
        serverUrl,
        runnerToken,
        runnerId: 'test-runner-cli',
        runnerName: 'test-runner-cli',
        projectPaths: { [project.slug]: tmpDir },
        runner: { harness: 'claude', transport: 'stream-json', maxConcurrency: 1 },
      },
      once: true,
      logsDir: path.join(tmpDir, 'logs'),
      detectHarnessesFn: async () => ({
        installedIds: ['agy', 'claude'],
        harnesses: [
          { id: 'agy', installed: true, defaultTransport: 'acp', transports: ['acp', 'stream-json'] },
          { id: 'claude', installed: true, defaultTransport: 'stream-json', transports: ['stream-json'] },
        ],
      }),
      spawnFn: async (opts) => {
        streamCalls.push(opts);
        return { ok: true, code: 0, response: 'CLI done' };
      },
      logger: { log() {}, warn() {}, error() {} },
    });

    assert.equal(streamCalls.length, 1);
    assert.equal(streamCalls[0].mcpServers, undefined);
    const cliPromptArg = streamCalls[0].args[streamCalls[0].args.indexOf('-p') + 1];
    assert.doesNotMatch(cliPromptArg, /MCP Preferred, CLI Fallback/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-049: cross-harness orchestrator passes stage-scoped mcpServers reflecting stageSandbox and transport', async () => {
  const seenStages = [];
  const makeStubAdapter = (id, transport) => ({
    id,
    defaultTransport: transport,
    transports: [transport],
    async runTurn(opts) {
      seenStages.push({
        id,
        transport: opts.transport,
        sandbox: opts.sandbox,
        mcpServers: opts.mcpServers,
      });
      return {
        ok: true,
        code: 0,
        response: id === 'reviewer' ? 'VERDICT: APPROVE' : 'Implemented locally.',
      };
    },
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-orch-mcp-'));
  try {
    const res = await runQuickWorkWithReview({
      implementTarget: {
        stage: 'implement',
        enabled: true,
        harness: 'agy',
        transport: 'acp',
        command: 'agy',
        adapter: makeStubAdapter('impl', 'acp'),
      },
      reviewTarget: {
        stage: 'review',
        enabled: true,
        harness: 'opencode',
        transport: 'acp',
        command: 'opencode',
        adapter: makeStubAdapter('reviewer', 'acp'),
      },
      session: { id: 'sess-orch-1', action: 'work', harness: 'agy' },
      item: { id: 'FEAT-049', project: 'handoff', type: 'feature', title: 'Test' },
      project: { slug: 'handoff', default_branch: 'v2' },
      cwd: tmpDir,
      logsDir: tmpDir,
      buildStageMcpServers: ({ target, stageSandbox }) =>
        target.transport === 'acp'
          ? [
              buildHandoffMcpServerConfig({
                env: {
                  HANDOFF_SESSION_ID: 'sess-orch-1',
                  HANDOFF_MCP_SANDBOX: stageSandbox ? '1' : '0',
                  HANDOFF_MCP_READ_ONLY: stageSandbox ? '1' : '0',
                },
              }),
            ]
          : [],
      inspectRepoStateFn: async () => ({ branch: 'feat/feat-049', headSha: 'abc1234' }),
      logger: { log() {}, warn() {}, error() {} },
    });

    assert.equal(res.ok, true);
    assert.equal(seenStages.length, 2);

    // Stage 1 Implement: writable ACP stage
    assert.equal(seenStages[0].mcpServers.length, 1);
    assert.equal(
      seenStages[0].mcpServers[0].env.find((e) => e.name === 'HANDOFF_MCP_READ_ONLY').value,
      '0'
    );

    // Stage 2 Independent Code Reviewer: read-only sandboxed ACP stage
    assert.equal(seenStages[1].sandbox, true);
    assert.equal(seenStages[1].mcpServers.length, 1);
    assert.equal(
      seenStages[1].mcpServers[0].env.find((e) => e.name === 'HANDOFF_MCP_READ_ONLY').value,
      '1'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-112: MCP handoff_dispatch and handoff_propose_dispatch schemas & handlers forward pipelineProfile', async () => {
  const dispatchTool = MCP_TOOLS.find((t) => t.name === 'handoff_dispatch');
  const proposeDispatchTool = MCP_TOOLS.find((t) => t.name === 'handoff_propose_dispatch');
  assert.deepEqual(dispatchTool.inputSchema.properties.pipelineProfile.enum, [
    'fast',
    'standard',
    'thorough',
  ]);
  assert.deepEqual(proposeDispatchTool.inputSchema.properties.pipelineProfile.enum, [
    'fast',
    'standard',
    'thorough',
  ]);

  const api = createMockApi(async (apiPath, opts) => ({
    ok: true,
    apiPath,
    pipelineProfile: opts.body?.pipelineProfile,
  }));
  const server = createHandoffMcpServer({
    api,
    env: {
      HANDOFF_SESSION_ID: 'sess-mcp-112',
      HANDOFF_ITEM_ID: 'AGENT-HANDOFF',
      HANDOFF_MCP_IS_AGENT: '1',
      HANDOFF_MCP_DISPATCH_POLICY: 'direct',
    },
  });

  const dispRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 'd1',
    method: 'tools/call',
    params: {
      name: 'handoff_dispatch',
      arguments: { itemId: 'FEAT-112', action: 'orchestrate', pipelineProfile: 'fast' },
    },
  });
  assert.equal(dispRes.result.isError, false);
  assert.equal(api.calls.at(-1).apiPath, '/api/items/FEAT-112/dispatch');
  assert.equal(api.calls.at(-1).body.pipelineProfile, 'fast');

  const propRes = await server.handleMessage({
    jsonrpc: '2.0',
    id: 'p1',
    method: 'tools/call',
    params: {
      name: 'handoff_propose_dispatch',
      arguments: { targetItemId: 'FEAT-112', action: 'orchestrate', pipelineProfile: 'thorough' },
    },
  });
  assert.equal(propRes.result.isError, false);
  assert.equal(api.calls.at(-1).apiPath, '/api/proposals');
  assert.equal(api.calls.at(-1).body.mode, 'dispatch');
  assert.equal(api.calls.at(-1).body.pipelineProfile, 'thorough');
});

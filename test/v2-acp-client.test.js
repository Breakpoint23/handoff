import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  spawnAcpAgent,
  normalizeAcpMcpServers,
  buildAcpSessionParams,
  establishAcpSession,
} from '../src/core/acp-client.js';
import {
  normalizeAcpMcpServers as directNormalizeAcpMcpServers,
  buildAcpSessionParams as directBuildAcpSessionParams,
  establishAcpSession as directEstablishAcpSession,
} from '../src/core/acp-session.js';
import {
  getDefaultConfig,
  loadConfig,
  sanitizeConfigForClient,
} from '../src/core/config.js';
import {
  DEFAULT_ACP_IDLE_TIMEOUT_SECONDS,
  DEFAULT_ACP_MAX_STALL_RETRIES,
} from '../src/core/stall-recovery.js';

/**
 * Deterministic fake clock & timer controller for zero-sleep unit tests.
 */
function createFakeClock(startMs = 1_700_000_000_000) {
  let nowMs = startMs;
  let nextId = 1;
  const timers = new Map(); // id -> { id, dueAt, fn, unref }

  const setTimeoutFn = (fn, delayMs = 0) => {
    const id = nextId++;
    const entry = {
      id,
      dueAt: nowMs + Math.max(0, Number(delayMs) || 0),
      fn,
      unref() {
        return this;
      },
    };
    timers.set(id, entry);
    return entry;
  };

  const clearTimeoutFn = (handle) => {
    if (!handle) return;
    const id = typeof handle === 'object' ? handle.id : handle;
    timers.delete(id);
  };

  const flushMicrotasks = async (rounds = 8) => {
    for (let i = 0; i < rounds; i += 1) {
      await Promise.resolve();
    }
  };

  const advance = async (deltaMs) => {
    const target = nowMs + Math.max(0, Number(deltaMs) || 0);
    while (true) {
      let earliest = null;
      for (const entry of timers.values()) {
        if (entry.dueAt <= target) {
          if (!earliest || entry.dueAt < earliest.dueAt || (entry.dueAt === earliest.dueAt && entry.id < earliest.id)) {
            earliest = entry;
          }
        }
      }
      if (!earliest) break;
      timers.delete(earliest.id);
      nowMs = earliest.dueAt;
      earliest.fn();
      await flushMicrotasks();
    }
    nowMs = target;
    await flushMicrotasks();
  };

  return {
    nowFn: () => nowMs,
    setTimeoutFn,
    clearTimeoutFn,
    advance,
    flushMicrotasks,
    activeCount: () => timers.size,
  };
}

/**
 * Create a mock ACP child process speaking JSON-RPC 2.0 over PassThrough stdio streams.
 */
function createMockAcpProcess({
  sessionId = 'acp-test-session',
  capabilities = { sessionCapabilities: { close: {} } },
  onPrompt = null,
  onCancel = null,
  closeOnStdinEnd = true,
  exitOnKillSignal = ['SIGTERM', 'SIGKILL'],
} = {}) {
  const child = new EventEmitter();
  child.pid = 42424;
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();

  const received = [];
  const killSignals = [];
  let stdinBuf = '';
  let closed = false;
  let promptRpcId = null;

  const sendToClient = (obj) => {
    if (closed) return;
    child.stdout.write(JSON.stringify(obj) + '\n');
  };

  const emitClose = (code = 0, signal = null) => {
    if (closed) return;
    closed = true;
    child.stdout.end();
    child.stderr.end();
    child.emit('close', code, signal);
  };

  child.kill = (sig = 'SIGTERM') => {
    killSignals.push(sig);
    if (exitOnKillSignal.includes(sig)) {
      emitClose(null, sig);
    }
    return true;
  };

  const handleClientMsg = (msg) => {
    received.push(msg);
    if (msg.method === 'initialize') {
      sendToClient({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: capabilities,
        },
      });
      return;
    }
    if (msg.method === 'session/new' || msg.method === 'session/resume' || msg.method === 'session/load') {
      sendToClient({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId,
          modes: { currentModeId: 'auto', availableModes: [{ id: 'auto', name: 'Auto' }] },
        },
      });
      return;
    }
    if (msg.method === 'session/set_mode' || msg.method === 'session/set_config_option') {
      sendToClient({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    if (msg.method === 'session/close') {
      sendToClient({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }
    if (msg.method === 'session/prompt') {
      promptRpcId = msg.id;
      if (typeof onPrompt === 'function') {
        onPrompt({
          rpcId: msg.id,
          params: msg.params,
          sendToClient,
          resolvePrompt: (result = { stopReason: 'end_turn' }) => {
            if (promptRpcId !== null) {
              const id = promptRpcId;
              promptRpcId = null;
              sendToClient({ jsonrpc: '2.0', id, result });
            }
          },
        });
      }
      return;
    }
    if (msg.method === 'session/cancel') {
      if (typeof onCancel === 'function') {
        onCancel({
          params: msg.params,
          sendToClient,
          resolvePrompt: (result = { stopReason: 'cancelled' }) => {
            if (promptRpcId !== null) {
              const id = promptRpcId;
              promptRpcId = null;
              sendToClient({ jsonrpc: '2.0', id, result });
            }
          },
          emitClose,
        });
      }
    }
  };

  child.stdin.on('data', (chunk) => {
    stdinBuf += chunk.toString('utf8');
    let idx;
    while ((idx = stdinBuf.indexOf('\n')) !== -1) {
      const line = stdinBuf.slice(0, idx).trim();
      stdinBuf = stdinBuf.slice(idx + 1);
      if (!line) continue;
      try {
        handleClientMsg(JSON.parse(line));
      } catch {
        // Ignore malformed lines
      }
    }
  });

  child.stdin.on('finish', () => {
    if (closeOnStdinEnd && !closed) {
      emitClose(0, null);
    }
  });

  return {
    child,
    received,
    killSignals,
    sendToClient,
    emitClose,
    resolvePrompt: (result = { stopReason: 'end_turn' }) => {
      if (promptRpcId !== null) {
        const id = promptRpcId;
        promptRpcId = null;
        sendToClient({ jsonrpc: '2.0', id, result });
      }
    },
  };
}

test('ACP idle watchdog: live session/update events (text, usage_update, tool_call, in-progress tool_call_update) reset timer', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-acp-wd-alive-'));
  const clock = createFakeClock();
  const mock = createMockAcpProcess({ sessionId: 'acp-alive-1' });
  const kills = [];

  try {
    const runPromise = spawnAcpAgent({
      cwd: tmpDir,
      logFile: path.join(tmpDir, 'acp.log'),
      prompt: 'Do live work',
      idleTimeoutSeconds: 10,
      spawnProcess: () => mock.child,
      nowFn: clock.nowFn,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      killProcessFn: (proc, sig) => {
        kills.push(sig);
        proc.kill(sig);
      },
    });

    await clock.flushMicrotasks();

    // 6s -> text chunk
    await clock.advance(6000);
    mock.sendToClient({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Working...' } } },
    });
    await clock.flushMicrotasks();

    // +6s (12s total, 6s idle) -> usage_update (translator emits [] but watchdog MUST still reset!)
    await clock.advance(6000);
    mock.sendToClient({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'usage_update', usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 } } },
    });
    await clock.flushMicrotasks();

    // +6s (18s total, 6s idle) -> tool_call
    await clock.advance(6000);
    mock.sendToClient({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: 'Run unit tests', rawInput: { cmd: 'npm test' } } },
    });
    await clock.flushMicrotasks();

    // +6s (24s total, 6s idle) -> in-progress tool_call_update (translator emits []!)
    await clock.advance(6000);
    mock.sendToClient({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', status: 'in_progress' } },
    });
    await clock.flushMicrotasks();

    // +6s (30s total, 6s idle) -> complete prompt cleanly
    await clock.advance(6000);
    mock.resolvePrompt({ stopReason: 'end_turn' });

    const res = await runPromise;
    assert.equal(res.ok, true);
    assert.equal(res.code, 0);
    assert.equal(res.stalled, false);
    assert.equal(res.idleDurationMs, 0);
    assert.equal(res.lastToolCallTitle, 'Run unit tests');
    assert.equal(res.externalSessionId, 'acp-alive-1');
    assert.equal(res.response, 'Working...');
    assert.equal(res.usage.total_tokens, 150);
    assert.deepEqual(kills, []);
    assert.equal(mock.received.some((m) => m.method === 'session/cancel'), false);
    assert.equal(clock.activeCount(), 0, 'All timers must be cleaned up');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ACP idle watchdog: pauses while pendingPermissionCount > 0 (including 2 concurrent permissions) and resumes after all resolve', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-acp-wd-perm-'));
  const clock = createFakeClock();
  const mock = createMockAcpProcess({ sessionId: 'acp-perm-1' });
  const kills = [];
  const pendingResolvers = [];

  try {
    const runPromise = spawnAcpAgent({
      cwd: tmpDir,
      logFile: path.join(tmpDir, 'acp.log'),
      prompt: 'Wait for human approval',
      idleTimeoutSeconds: 10,
      onPermissionRequest: () =>
        new Promise((resolve) => {
          pendingResolvers.push(resolve);
        }),
      spawnProcess: () => mock.child,
      nowFn: clock.nowFn,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      killProcessFn: (proc, sig) => {
        kills.push(sig);
        proc.kill(sig);
      },
    });

    await clock.flushMicrotasks();

    // 4s idle, then 1st interactive permission prompt arrives
    await clock.advance(4000);
    mock.sendToClient({
      jsonrpc: '2.0',
      id: 901,
      method: 'session/request_permission',
      params: {
        sessionId: 'acp-perm-1',
        toolCall: { toolCallId: 'p1', title: 'Run git push' },
        options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      },
    });
    await clock.flushMicrotasks();
    assert.equal(pendingResolvers.length, 1);

    // Wait 30s (3x idle timeout) while human reviews 1st permission -> must NOT stall
    await clock.advance(30000);
    assert.equal(mock.received.some((m) => m.method === 'session/cancel'), false);

    // 2nd concurrent permission arrives
    mock.sendToClient({
      jsonrpc: '2.0',
      id: 902,
      method: 'session/request_permission',
      params: {
        sessionId: 'acp-perm-1',
        toolCall: { toolCallId: 'p2', title: 'Run npm publish' },
        options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
      },
    });
    await clock.flushMicrotasks();
    assert.equal(pendingResolvers.length, 2);

    // Resolve 1st permission, keep 2nd pending -> pendingPermissionCount = 1, watchdog MUST stay paused
    pendingResolvers[0]({ outcome: 'selected', optionId: 'allow_once' });
    await clock.flushMicrotasks();
    await clock.advance(30000);
    assert.equal(mock.received.some((m) => m.method === 'session/cancel'), false);

    // Resolve 2nd permission -> pendingPermissionCount = 0, watchdog resumes with fresh activity timestamp
    pendingResolvers[1]({ outcome: 'selected', optionId: 'allow_once' });
    await clock.flushMicrotasks();

    // 5s after approval (< 10s), agent finishes normally
    await clock.advance(5000);
    mock.sendToClient({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Approved and done.' } } },
    });
    mock.resolvePrompt({ stopReason: 'end_turn' });

    const res = await runPromise;
    assert.equal(res.ok, true);
    assert.equal(res.stalled, false);
    assert.equal(res.response, 'Approved and done.');
    assert.deepEqual(kills, []);
    assert.equal(clock.activeCount(), 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ACP idle watchdog: silent stall escalates session/cancel -> SIGTERM -> SIGKILL and returns structured stall result', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-acp-wd-kill-'));
  const clock = createFakeClock();
  // Child ignores session/cancel and SIGTERM, only exits on SIGKILL
  const mock = createMockAcpProcess({
    sessionId: 'acp-hung-1',
    closeOnStdinEnd: false,
    exitOnKillSignal: ['SIGKILL'],
  });
  const kills = [];

  try {
    const runPromise = spawnAcpAgent({
      cwd: tmpDir,
      logFile: path.join(tmpDir, 'acp.log'),
      prompt: 'Hang silently',
      idleTimeoutSeconds: 10,
      stallCancelGraceMs: 2000,
      stallSigkillGraceMs: 2000,
      spawnProcess: () => mock.child,
      nowFn: clock.nowFn,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      killProcessFn: (proc, sig) => {
        kills.push(sig);
        proc.kill(sig);
      },
    });

    await clock.flushMicrotasks();

    // Emit one tool_call then go silent
    mock.sendToClient({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { update: { sessionUpdate: 'tool_call', toolCallId: 'tc-hang', title: 'Run background server' } },
    });
    await clock.flushMicrotasks();

    // At 9.9s: still alive, no cancel
    await clock.advance(9900);
    assert.equal(mock.received.some((m) => m.method === 'session/cancel'), false);
    assert.deepEqual(kills, []);

    // Cross 10s threshold -> session/cancel sent, no SIGTERM yet
    await clock.advance(100);
    assert.equal(mock.received.some((m) => m.method === 'session/cancel' && m.params?.sessionId === 'acp-hung-1'), true);
    assert.deepEqual(kills, []);

    // Advance cancel grace (2s) -> SIGTERM sent, no SIGKILL yet
    await clock.advance(2000);
    assert.deepEqual(kills, ['SIGTERM']);

    // Advance SIGTERM grace (2s) -> SIGKILL sent, process closes
    await clock.advance(2000);
    assert.deepEqual(kills, ['SIGTERM', 'SIGKILL']);

    const res = await runPromise;
    assert.equal(res.ok, false);
    assert.notEqual(res.code, 0);
    assert.equal(res.stalled, true);
    assert.equal(res.idleDurationMs, 10000);
    assert.equal(res.lastToolCallTitle, 'Run background server');
    assert.equal(res.externalSessionId, 'acp-hung-1');
    assert.match(res.error, /stalled/i);
    assert.equal(mock.received.some((m) => m.method === 'session/close'), false, 'session/close must be skipped on stall');
    assert.equal(clock.activeCount(), 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ACP idle watchdog: graceful exit code 0 after session/cancel on stall still returns ok: false, code: 1, stalled: true', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-acp-wd-grace-'));
  const clock = createFakeClock();
  const mock = createMockAcpProcess({
    sessionId: 'acp-grace-1',
    onCancel: ({ resolvePrompt }) => {
      resolvePrompt({ stopReason: 'cancelled' });
    },
  });
  const kills = [];

  try {
    const runPromise = spawnAcpAgent({
      cwd: tmpDir,
      logFile: path.join(tmpDir, 'acp.log'),
      prompt: 'Graceful cancel on stall',
      idleTimeoutSeconds: 5,
      stallCancelGraceMs: 2000,
      stallSigkillGraceMs: 2000,
      spawnProcess: () => mock.child,
      nowFn: clock.nowFn,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      killProcessFn: (proc, sig) => {
        kills.push(sig);
        proc.kill(sig);
      },
    });

    await clock.flushMicrotasks();
    await clock.advance(5000);

    const res = await runPromise;
    assert.equal(res.ok, false);
    assert.equal(res.code, 1, 'Non-ok stalled exit must normalize code 0 to 1');
    assert.equal(res.stalled, true);
    assert.equal(res.idleDurationMs, 5000);
    assert.equal(res.externalSessionId, 'acp-grace-1');
    assert.deepEqual(kills, [], 'Graceful session/cancel + stdin EOF should not need SIGTERM');
    assert.equal(mock.received.some((m) => m.method === 'session/close'), false);
    assert.equal(clock.activeCount(), 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ACP idle watchdog: user cancelTurn() clears idle timer and never transitions to stalled: true', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-acp-wd-cancel-'));
  const clock = createFakeClock();
  const mock = createMockAcpProcess({
    sessionId: 'acp-cancel-1',
    closeOnStdinEnd: false,
    exitOnKillSignal: ['SIGTERM'],
  });
  let cancelHandle = null;

  try {
    const runPromise = spawnAcpAgent({
      cwd: tmpDir,
      logFile: path.join(tmpDir, 'acp.log'),
      prompt: 'Cancel me',
      idleTimeoutSeconds: 10,
      onSpawn: (_child, ctrl) => {
        cancelHandle = ctrl.cancel;
      },
      spawnProcess: () => mock.child,
      nowFn: clock.nowFn,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      killProcessFn: (proc, sig) => proc.kill(sig),
    });

    await clock.flushMicrotasks();
    await clock.advance(4000);
    assert.equal(typeof cancelHandle, 'function');
    cancelHandle();

    // Advance well past both cancelKillTimer (3s) and idleTimeoutSeconds (10s)
    await clock.advance(15000);

    const res = await runPromise;
    assert.equal(res.ok, false);
    assert.equal(res.stalled, false, 'User-cancelled turn must never report stalled: true');
    assert.notEqual(res.code, 0);
    assert.equal(clock.activeCount(), 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ACP idle watchdog: idleTimeoutSeconds: 0 disables watchdog completely', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-acp-wd-disabled-'));
  const clock = createFakeClock();
  const mock = createMockAcpProcess({ sessionId: 'acp-disabled-1' });
  const kills = [];

  try {
    const runPromise = spawnAcpAgent({
      cwd: tmpDir,
      logFile: path.join(tmpDir, 'acp.log'),
      prompt: 'Long silent turn with watchdog disabled',
      idleTimeoutSeconds: 0,
      spawnProcess: () => mock.child,
      nowFn: clock.nowFn,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
      killProcessFn: (proc, sig) => {
        kills.push(sig);
        proc.kill(sig);
      },
    });

    await clock.flushMicrotasks();
    // Advance 1 hour with zero updates
    await clock.advance(3_600_000);
    mock.resolvePrompt({ stopReason: 'end_turn' });

    const res = await runPromise;
    assert.equal(res.ok, true);
    assert.equal(res.stalled, false);
    assert.deepEqual(kills, []);
    assert.equal(clock.activeCount(), 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('config.js: idleTimeoutSeconds and maxStallRetries honor defaults, env overrides, and preserve 0 through sanitizeConfigForClient()', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cfg-watchdog-'));
  const cfgPath = path.join(tmpDir, '.handoff-config.json');
  const savedEnv = {
    HANDOFF_CONFIG_PATH: process.env.HANDOFF_CONFIG_PATH,
    HANDOFF_ACP_IDLE_TIMEOUT_SECONDS: process.env.HANDOFF_ACP_IDLE_TIMEOUT_SECONDS,
    HANDOFF_ACP_MAX_STALL_RETRIES: process.env.HANDOFF_ACP_MAX_STALL_RETRIES,
  };

  try {
    process.env.HANDOFF_CONFIG_PATH = cfgPath;
    delete process.env.HANDOFF_ACP_IDLE_TIMEOUT_SECONDS;
    delete process.env.HANDOFF_ACP_MAX_STALL_RETRIES;

    const defaults = getDefaultConfig();
    assert.equal(defaults.runner.idleTimeoutSeconds, DEFAULT_ACP_IDLE_TIMEOUT_SECONDS);
    assert.equal(defaults.runner.maxStallRetries, DEFAULT_ACP_MAX_STALL_RETRIES);

    // Explicitly setting 0 in env must NOT fall back to defaults
    process.env.HANDOFF_ACP_IDLE_TIMEOUT_SECONDS = '0';
    process.env.HANDOFF_ACP_MAX_STALL_RETRIES = '0';
    const zeroCfg = loadConfig();
    assert.equal(zeroCfg.runner.idleTimeoutSeconds, 0);
    assert.equal(zeroCfg.runner.maxStallRetries, 0);

    const sanitizedZero = sanitizeConfigForClient(zeroCfg);
    assert.equal(sanitizedZero.runner.idleTimeoutSeconds, 0);
    assert.equal(sanitizedZero.runner.maxStallRetries, 0);

    // Custom positive values
    process.env.HANDOFF_ACP_IDLE_TIMEOUT_SECONDS = '180';
    process.env.HANDOFF_ACP_MAX_STALL_RETRIES = '2';
    const customCfg = loadConfig();
    assert.equal(customCfg.runner.idleTimeoutSeconds, 180);
    assert.equal(customCfg.runner.maxStallRetries, 2);

    // File config 0 preserved when env unset
    delete process.env.HANDOFF_ACP_IDLE_TIMEOUT_SECONDS;
    delete process.env.HANDOFF_ACP_MAX_STALL_RETRIES;
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ runner: { idleTimeoutSeconds: 0, maxStallRetries: 0 } }),
      'utf8'
    );
    const fileZeroCfg = loadConfig();
    assert.equal(fileZeroCfg.runner.idleTimeoutSeconds, 0);
    assert.equal(fileZeroCfg.runner.maxStallRetries, 0);

    // Negative / invalid env values safely fall back to defaults
    process.env.HANDOFF_ACP_IDLE_TIMEOUT_SECONDS = '-10';
    process.env.HANDOFF_ACP_MAX_STALL_RETRIES = 'not-a-number';
    const fallbackCfg = loadConfig();
    assert.equal(fallbackCfg.runner.idleTimeoutSeconds, DEFAULT_ACP_IDLE_TIMEOUT_SECONDS);
    assert.equal(fallbackCfg.runner.maxStallRetries, DEFAULT_ACP_MAX_STALL_RETRIES);
  } finally {
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-059: acp-session normalizes MCP servers (EnvVariable schema), builds session params, and negotiates resume -> load -> new', async () => {
  assert.equal(normalizeAcpMcpServers, directNormalizeAcpMcpServers);
  assert.equal(buildAcpSessionParams, directBuildAcpSessionParams);
  assert.equal(establishAcpSession, directEstablishAcpSession);

  // 1. normalizeAcpMcpServers enforces ACP EnvVariable { name, value }[] schema
  const normalized = normalizeAcpMcpServers([
    {
      name: 'handoff',
      command: 'node',
      args: ['bin/handoff-mcp.js', 42, null, undefined],
      env: {
        HANDOFF_SERVER_URL: 'http://127.0.0.1:3456',
        PORT: 3456,
        EMPTY_SKIP: null,
        UNDEF_SKIP: undefined,
        '   ': 'ignored',
      },
    },
    {
      name: 'handoff-arr',
      command: 'node',
      args: ['server.js'],
      env: [
        { name: 'TOKEN', value: 'abc' },
        { name: '', value: 'skip' },
        { name: 'NULL_VAL', value: null },
      ],
    },
    {
      type: 'http',
      name: 'remote-http',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer tok', Ignored: undefined },
    },
    {
      type: 'sse',
      name: 'remote-sse',
      url: 'https://example.com/sse',
      headers: [{ name: 'X-Key', value: 'v1' }],
    },
    { name: 'invalid-no-cmd' },
    { command: 'node' },
    null,
  ]);

  assert.deepEqual(normalized, [
    {
      name: 'handoff',
      command: 'node',
      args: ['bin/handoff-mcp.js', '42'],
      env: [
        { name: 'HANDOFF_SERVER_URL', value: 'http://127.0.0.1:3456' },
        { name: 'PORT', value: '3456' },
      ],
    },
    {
      name: 'handoff-arr',
      command: 'node',
      args: ['server.js'],
      env: [{ name: 'TOKEN', value: 'abc' }],
    },
    {
      type: 'http',
      name: 'remote-http',
      url: 'https://example.com/mcp',
      headers: [{ name: 'Authorization', value: 'Bearer tok' }],
    },
    {
      type: 'sse',
      name: 'remote-sse',
      url: 'https://example.com/sse',
      headers: [{ name: 'X-Key', value: 'v1' }],
    },
  ]);

  // 2. buildAcpSessionParams deduplicates dirs, skips cwd, and gates additionalDirectories
  const cwd = '/tmp/proj-main';
  const paramsWithoutCap = buildAcpSessionParams({
    cwd,
    addDir: '/tmp/proj-extra',
    addDirs: [cwd, '/tmp/proj-extra', '/tmp/proj-other'],
    mcpServers: [{ name: 'handoff', command: 'node', args: ['mcp.js'], env: { A: '1' } }],
    agentCapabilities: { sessionCapabilities: {} },
  });
  assert.deepEqual(paramsWithoutCap, {
    cwd,
    mcpServers: [{ name: 'handoff', command: 'node', args: ['mcp.js'], env: [{ name: 'A', value: '1' }] }],
  });

  const paramsWithCap = buildAcpSessionParams({
    cwd,
    addDir: '/tmp/proj-extra',
    addDirs: [cwd, '/tmp/proj-extra', '/tmp/proj-other'],
    mcpServers: [],
    agentCapabilities: { sessionCapabilities: { additionalDirectories: true } },
  });
  assert.deepEqual(paramsWithCap, {
    cwd,
    mcpServers: [],
    additionalDirectories: ['/tmp/proj-extra', '/tmp/proj-other'],
  });

  // 3. establishAcpSession fallback chain: resume -> load (with suppressUpdates) -> new
  const calls = [];
  const suppressTrace = [];
  const logs = [];
  const baseSessionParams = { cwd, mcpServers: [] };

  const fallbackRes = await establishAcpSession({
    sendRequest: async (method, params) => {
      calls.push({ method, params });
      if (method === 'session/resume') throw new Error('resume unsupported');
      if (method === 'session/load') throw new Error('load failed');
      return { sessionId: 'fresh-123' };
    },
    baseSessionParams,
    agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, load: {} } },
    resumeSessionId: 'old-sess-1',
    onSuppressUpdates: (v) => suppressTrace.push(v),
    log: (line) => logs.push(line),
  });

  assert.equal(fallbackRes.method, 'session/new');
  assert.equal(fallbackRes.sessionResult.sessionId, 'fresh-123');
  assert.deepEqual(
    calls.map((c) => c.method),
    ['session/resume', 'session/load', 'session/new']
  );
  assert.deepEqual(suppressTrace, [true, false]);
  assert.equal(logs.length, 2);

  // Successful session/load populates sessionId fallback and resets suppressUpdates
  const loadSuppressTrace = [];
  const loadRes = await establishAcpSession({
    sendRequest: async (method) => {
      if (method === 'session/load') return {};
      throw new Error('unexpected ' + method);
    },
    baseSessionParams,
    agentCapabilities: { load_session: true },
    resumeSessionId: 'loaded-sess-2',
    onSuppressUpdates: (v) => loadSuppressTrace.push(v),
  });
  assert.equal(loadRes.method, 'session/load');
  assert.equal(loadRes.sessionResult.sessionId, 'loaded-sess-2');
  assert.deepEqual(loadSuppressTrace, [true, false]);
});

test('FEAT-059: spawnAcpAgent forwards normalized mcpServers in session/new params', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-acp-mcp-'));
  const logFile = path.join(tmpDir, 'acp.log');
  const clock = createFakeClock();
  const mock = createMockAcpProcess({
    sessionId: 'acp-mcp-session',
    onPrompt: ({ resolvePrompt }) => resolvePrompt({ stopReason: 'end_turn' }),
  });

  try {
    const res = await spawnAcpAgent({
      harness: 'agy',
      command: 'agy',
      cwd: tmpDir,
      logFile,
      prompt: 'List issues',
      mcpServers: [
        {
          name: 'handoff',
          command: process.execPath,
          args: ['/path/to/mcp-server.js'],
          env: {
            HANDOFF_SERVER_URL: 'http://127.0.0.1:3456',
            HANDOFF_SESSION_ID: 'sess-1',
          },
        },
      ],
      spawnProcess: () => mock.child,
      nowFn: clock.nowFn,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });

    assert.equal(res.ok, true);
    const sessionNewReq = mock.received.find((m) => m.method === 'session/new');
    assert.ok(sessionNewReq, 'Expected session/new JSON-RPC request');
    assert.deepEqual(sessionNewReq.params.mcpServers, [
      {
        name: 'handoff',
        command: process.execPath,
        args: ['/path/to/mcp-server.js'],
        env: [
          { name: 'HANDOFF_SERVER_URL', value: 'http://127.0.0.1:3456' },
          { name: 'HANDOFF_SESSION_ID', value: 'sess-1' },
        ],
      },
    ]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

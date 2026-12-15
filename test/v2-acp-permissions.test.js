import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAppServer } from '../src/server.js';
import { resolveAcpPermissionOption } from '../src/core/db-store.js';
import { startRunnerLoop } from '../src/core/runner.js';
import {
  buildAgyAcpArgs,
  normalizePermissionRequest,
  selectAcpModeUpdate,
  selectAcpModelUpdate,
  AcpUpdateTranslator,
  spawnAcpAgent,
} from '../src/core/acp-client.js';
import { MemoryDbStore } from './helpers/memory-db-store.js';

/**
 * Write a fake `agy acp` Node script to a temp path to exercise real stdio JSON-RPC framing.
 */
function createMockAcpScript(dir) {
  const scriptPath = path.join(dir, 'mock-acp-server.mjs');
  const code = `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
let activeSessionId = 'acp-conv-12345';
let pendingPermId = null;
let pendingPromptId = null;
const modeFlag = process.env.MOCK_ACP_BEHAVIOR || 'permission';
const receivedMethods = [];

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  // Response from client to our session/request_permission
  if (msg.id !== undefined && msg.method === undefined) {
    if (msg.id === pendingPermId && pendingPromptId !== null) {
      pendingPermId = null;
      const outcome = msg.result?.outcome || {};
      if (outcome.outcome === 'selected' && String(outcome.optionId || '').startsWith('allow')) {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: activeSessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tc-push-1',
              status: 'completed',
              content: [{ type: 'content', content: { type: 'text', text: 'Pushed branch successfully' } }],
            },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: activeSessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Executed command after approval (' + outcome.optionId + ').' },
            },
          },
        });
        send({
          jsonrpc: '2.0',
          id: pendingPromptId,
          result: {
            stopReason: 'end_turn',
            usage: { inputTokens: 1200, outputTokens: 300, thoughtTokens: 50, cachedReadTokens: 400, totalTokens: 1500 },
          },
        });
      } else if (outcome.outcome === 'selected') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: activeSessionId,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'tc-push-1',
              status: 'failed',
              rawOutput: 'Permission rejected by user',
            },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: activeSessionId,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Understood, skipped command (' + outcome.optionId + ').' },
            },
          },
        });
        send({
          jsonrpc: '2.0',
          id: pendingPromptId,
          result: { stopReason: 'end_turn' },
        });
      } else {
        send({
          jsonrpc: '2.0',
          id: pendingPromptId,
          result: { stopReason: 'cancelled' },
        });
      }
      pendingPromptId = null;
    }
    return;
  }

  receivedMethods.push(msg.method);

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {}, close: {}, additionalDirectories: {} },
        },
        agentInfo: { name: 'Mock ACP', version: '1.0.0' },
      },
    });
    return;
  }

  if (msg.method === 'session/resume' || msg.method === 'session/load') {
    if (modeFlag === 'resume_fail') {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Session not found' } });
      return;
    }
    activeSessionId = msg.params?.sessionId || activeSessionId;
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: activeSessionId,
        modes: { currentModeId: 'request-review', availableModes: [{ id: 'auto', name: 'Auto' }, { id: 'plan', name: 'Plan' }] },
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    activeSessionId = 'acp-new-session-99';
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: activeSessionId,
        modes: { currentModeId: 'request-review', availableModes: [{ id: 'auto', name: 'Auto' }, { id: 'plan', name: 'Plan' }] },
      },
    });
    return;
  }

  if (msg.method === 'session/set_mode' || msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/cancel') {
    if (pendingPromptId !== null) {
      send({ jsonrpc: '2.0', id: pendingPromptId, result: { stopReason: 'cancelled' } });
      pendingPromptId = null;
    }
    return;
  }

  if (msg.method === 'session/prompt') {
    pendingPromptId = msg.id;
    if (modeFlag === 'simple_resume' || modeFlag === 'resume_fail') {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'Resumed ok; methods=' + receivedMethods.join(',') },
          },
        },
      });
      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      pendingPromptId = null;
      return;
    }

    // Stream a tool_call then pause and ask for permission
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-push-1',
          name: 'run_command',
          title: 'Run shell command',
          kind: 'execute',
          rawInput: { CommandLine: 'git push origin feat/feat-002' },
        },
      },
    });

    pendingPermId = 999;
    send({
      jsonrpc: '2.0',
      id: pendingPermId,
      method: 'session/request_permission',
      params: {
        sessionId: activeSessionId,
        toolCall: { toolCallId: 'tc-push-1', title: 'Run shell command', kind: 'execute' },
        options: [
          { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
          { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
        ],
      },
    });
  }
});
`;
  fs.writeFileSync(scriptPath, code, 'utf8');
  return scriptPath;
}

test('ACP helpers build args, normalize permission requests, match modes/models, and translate updates', () => {
  const args = buildAgyAcpArgs({ addDir: '/repo/handoff', sandbox: true });
  assert.deepEqual(args, ['acp', '--stdio', '--sandbox', '--add-dir', '/repo/handoff']);

  const translator = new AcpUpdateTranslator();
  const tcEvents = translator.handleUpdate({
    sessionId: 's1',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-1',
      name: 'run_command',
      title: 'Run command',
      kind: 'execute',
      rawInput: { CommandLine: 'npm run deploy' },
    },
  });
  assert.equal(tcEvents.length, 1);
  assert.equal(tcEvents[0].kind, 'tool_call');
  assert.match(tcEvents[0].content, /npm run deploy/);

  // Permission request referencing tc-1 without repeating rawInput should inherit tracked CommandLine
  const perm = normalizePermissionRequest(
    {
      sessionId: 's1',
      toolCall: { toolCallId: 'tc-1', title: 'Run command', kind: 'execute' },
      options: [
        { optionId: 'opt-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'opt-always', name: 'Always allow', kind: 'allow_always' },
        { optionId: 'opt-deny', name: 'Reject', kind: 'reject_once' },
      ],
    },
    translator.toolCalls
  );
  assert.equal(perm.command, 'npm run deploy');
  assert.match(perm.summary, /```bash\nnpm run deploy\n```/);
  assert.equal(perm.options.length, 3);

  // Thoughts stream as thought_delta without polluting accumulatedText, then flush before message chunks
  const thoughtEvs = translator.handleUpdate({
    update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'secret reasoning' } },
  });
  assert.equal(thoughtEvs.length, 1);
  assert.equal(thoughtEvs[0].type, 'thought_delta');
  assert.equal(thoughtEvs[0].text, 'secret reasoning');
  assert.equal(translator.accumulatedText, '');

  const deltaEvs = translator.handleUpdate({
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } },
  });
  assert.equal(deltaEvs.length, 2);
  assert.equal(deltaEvs[0].type, 'message');
  assert.equal(deltaEvs[0].kind, 'thought');
  assert.equal(deltaEvs[0].content, 'secret reasoning');
  assert.equal(deltaEvs[1].type, 'delta');
  assert.equal(deltaEvs[1].text, 'Done!');
  assert.equal(translator.accumulatedText, 'Done!');

  // Mode & model matching
  const modeUpd = selectAcpModeUpdate(
    {
      configOptions: [
        {
          id: 'mode',
          category: 'mode',
          currentValue: 'request-review',
          options: [
            { value: 'request-review', name: 'Ask' },
            { value: 'auto', name: 'Auto' },
          ],
        },
      ],
    },
    'auto'
  );
  assert.deepEqual(modeUpd, {
    method: 'session/set_config_option',
    params: { configId: 'mode', value: 'auto' },
    modeId: 'auto',
  });

  const modelUpd = selectAcpModelUpdate(
    {
      models: {
        currentModelId: 'pro',
        availableModels: [{ modelId: 'flash', name: 'Gemini Flash' }],
      },
    },
    'flash'
  );
  assert.deepEqual(modelUpd, {
    method: 'session/set_model',
    params: { modelId: 'flash' },
    modelId: 'flash',
  });

  // Permission option resolution helper
  const resolvedDefault = resolveAcpPermissionOption(
    { options: perm.options },
    { decision: 'approved' }
  );
  assert.equal(resolvedDefault.outcome, 'selected');
  assert.equal(resolvedDefault.optionId, 'opt-once');

  const resolvedAlways = resolveAcpPermissionOption(
    { options: perm.options },
    { decision: 'approved', optionId: 'opt-always' }
  );
  assert.equal(resolvedAlways.optionId, 'opt-always');
  assert.equal(resolvedAlways.optionName, 'Always allow');

  const resolvedReject = resolveAcpPermissionOption(
    { options: perm.options },
    { decision: 'rejected' }
  );
  assert.equal(resolvedReject.outcome, 'selected');
  assert.equal(resolvedReject.optionId, 'opt-deny');
});

test('End-to-end ACP runner pauses on session/request_permission and resumes immediately when user approves in Handoff', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-acp-e2e-'));
  const projectDir = path.join(tmpDir, 'demo-app');
  fs.mkdirSync(projectDir, { recursive: true });
  const mockScript = createMockAcpScript(tmpDir);

  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo App', slug: 'demo-app' });
  const item = await store.createItem({
    project: 'demo-app',
    type: 'feature',
    title: 'Test live ACP permission',
    body: 'Push branch after user approves',
  });

  const runnerToken = 'acp-secret-token';
  const server = createAppServer({
    store,
    customConfig: { runnerToken, auth: { password: '', passwordHash: '' } },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Enqueue a work session
    const dispatchRes = await fetch(`${baseUrl}/api/items/${item.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'work', message: 'Push the branch' }),
    });
    assert.equal(dispatchRes.status, 201);
    const { session } = await dispatchRes.json();

    // 2. Start runner in ACP mode using our mock ACP server script
    const runnerPromise = startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'acp-test-runner',
        runnerName: 'ACP Test Runner',
        projectPaths: { 'demo-app': projectDir },
        runner: { maxConcurrency: 1, mode: 'auto', transport: 'acp' },
      },
      once: true,
      transport: 'acp',
      permissionWaitMs: 5000,
      logsDir: path.join(tmpDir, 'logs'),
      acpSpawnFn: (opts) =>
        spawnAcpAgent({
          ...opts,
          command: process.execPath,
          args: [mockScript],
          env: { ...opts.env, MOCK_ACP_BEHAVIOR: 'permission' },
        }),
      logger: { log() {}, error() {} },
    });

    // 3. Wait until the pending ACP permission proposal appears and session is waiting_approval
    let pendingPerm = null;
    for (let i = 0; i < 60; i++) {
      const pRes = await fetch(`${baseUrl}/api/proposals?status=pending`);
      const { proposals } = await pRes.json();
      pendingPerm = proposals.find((p) => p.payload?.kind === 'acp_permission');
      if (pendingPerm) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(pendingPerm, 'Runner should have created a live acp_permission proposal');
    assert.equal(pendingPerm.payload.command, 'git push origin feat/feat-002');
    assert.equal(pendingPerm.payload.options.length, 3);

    const waitingSess = await store.getSession(session.id);
    assert.equal(waitingSess.status, 'waiting_approval');

    // 4. User clicks "Always allow" in Handoff UI
    const approveRes = await fetch(`${baseUrl}/api/proposals/${pendingPerm.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ optionId: 'allow_always' }),
    });
    assert.equal(approveRes.status, 200);
    const approvedData = await approveRes.json();
    assert.equal(approvedData.proposal.status, 'approved');
    assert.equal(approvedData.proposal.payload.resolution.optionId, 'allow_always');

    // 5. Runner should finish the exact same turn without looping!
    await runnerPromise;

    const finalChatRes = await fetch(`${baseUrl}/api/items/${item.id}/chat`);
    const finalChat = await finalChatRes.json();
    const finalSess = finalChat.sessions.find((s) => s.id === session.id);
    assert.equal(finalSess.status, 'completed');
    assert.equal(finalSess.agy_conversation_id, 'acp-new-session-99');
    assert.equal(finalChat.item.chat_id, 'acp-new-session-99');
    assert.equal(finalSess.usage.total_tokens, 1500);
    assert.ok(
      finalChat.messages.some((m) =>
        m.content.includes('Executed command after approval (allow_always).')
      ),
      'Agent should have continued mid-turn with the exact selected optionId'
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ACP runner relays user rejection and session cancellation cleanly mid-turn', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-acp-reject-'));
  const projectDir = path.join(tmpDir, 'demo-app');
  fs.mkdirSync(projectDir, { recursive: true });
  const mockScript = createMockAcpScript(tmpDir);

  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo App', slug: 'demo-app' });
  const item1 = await store.createItem({ project: 'demo-app', title: 'Reject flow' });
  const item2 = await store.createItem({ project: 'demo-app', title: 'Cancel while waiting flow' });

  const runnerToken = 'acp-secret-token';
  const server = createAppServer({
    store,
    customConfig: { runnerToken, auth: { password: '', passwordHash: '' } },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // --- Case 1: User rejects the permission request ---
    const d1 = await fetch(`${baseUrl}/api/items/${item1.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'work', message: 'Try pushing' }),
    });
    const { session: s1 } = await d1.json();

    const r1 = startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'acp-test-runner',
        projectPaths: { 'demo-app': projectDir },
        runner: { maxConcurrency: 1, transport: 'acp' },
      },
      once: true,
      transport: 'acp',
      permissionWaitMs: 5000,
      logsDir: path.join(tmpDir, 'logs'),
      acpSpawnFn: (opts) =>
        spawnAcpAgent({ ...opts, command: process.execPath, args: [mockScript] }),
      logger: { log() {}, error() {} },
    });

    let perm1 = null;
    for (let i = 0; i < 60; i++) {
      const { proposals } = await (await fetch(`${baseUrl}/api/proposals?status=pending`)).json();
      perm1 = proposals.find((p) => p.session_id === s1.id);
      if (perm1) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(perm1);

    const rejRes = await fetch(`${baseUrl}/api/proposals/${perm1.id}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ optionId: 'reject_once' }),
    });
    assert.equal(rejRes.status, 200);
    await r1;

    const chat1 = await (await fetch(`${baseUrl}/api/items/${item1.id}/chat`)).json();
    assert.equal(chat1.sessions.find((s) => s.id === s1.id).status, 'completed');
    assert.ok(chat1.messages.some((m) => m.content.includes('skipped command (reject_once)')));

    // --- Case 2: User clicks Stop while session is waiting_approval ---
    const d2 = await fetch(`${baseUrl}/api/items/${item2.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'work', message: 'Wait then stop' }),
    });
    const { session: s2 } = await d2.json();

    const r2 = startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'acp-test-runner',
        projectPaths: { 'demo-app': projectDir },
        runner: { maxConcurrency: 1, transport: 'acp' },
      },
      once: true,
      transport: 'acp',
      permissionWaitMs: 5000,
      logsDir: path.join(tmpDir, 'logs'),
      acpSpawnFn: (opts) =>
        spawnAcpAgent({ ...opts, command: process.execPath, args: [mockScript] }),
      logger: { log() {}, error() {} },
    });

    let perm2 = null;
    for (let i = 0; i < 60; i++) {
      const { proposals } = await (await fetch(`${baseUrl}/api/proposals?status=pending`)).json();
      perm2 = proposals.find((p) => p.session_id === s2.id);
      if (perm2) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(perm2);

    const cancelRes = await fetch(`${baseUrl}/api/sessions/${s2.id}/cancel`, { method: 'POST' });
    assert.equal(cancelRes.status, 200);
    await r2;

    const s2Final = await store.getSession(s2.id);
    assert.equal(s2Final.status, 'cancelled');
    const perm2Final = await store.getProposal(perm2.id);
    assert.equal(perm2Final.status, 'rejected');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('spawnAcpAgent uses session/resume for existing chat_id and falls back to session/new on error', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-acp-resume-'));
  const mockScript = createMockAcpScript(tmpDir);
  try {
    const res1 = await spawnAcpAgent({
      command: process.execPath,
      args: [mockScript],
      cwd: tmpDir,
      env: { MOCK_ACP_BEHAVIOR: 'simple_resume' },
      logFile: path.join(tmpDir, 'resume-ok.log'),
      prompt: 'Follow up',
      resumeChatId: 'existing-conv-77',
    });
    assert.equal(res1.ok, true);
    assert.equal(res1.conversationId, 'existing-conv-77');
    assert.match(res1.response, /session\/resume/);

    const res2 = await spawnAcpAgent({
      command: process.execPath,
      args: [mockScript],
      cwd: tmpDir,
      env: { MOCK_ACP_BEHAVIOR: 'resume_fail' },
      logFile: path.join(tmpDir, 'resume-fallback.log'),
      prompt: 'Follow up after expired session',
      resumeChatId: 'expired-conv-88',
    });
    assert.equal(res2.ok, true);
    assert.equal(res2.conversationId, 'acp-new-session-99');
    assert.match(res2.response, /session\/resume,session\/load,session\/new/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Concurrent ACP permission requests preserve waiting_approval until all are decided', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Demo App', slug: 'demo-app' });
  const item = await store.createItem({ project: 'demo-app', title: 'Concurrent perms' });
  const runnerToken = 'concurrent-token';
  const server = createAppServer({
    store,
    customConfig: { runnerToken, auth: { password: '', passwordHash: '' } },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const runnerHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${runnerToken}`,
  };

  try {
    const { session } = await store.enqueueSession({ itemId: item.id, action: 'work' });
    await store.claimNextSession({ runnerId: 'r1', projects: ['demo-app'] });

    const p1 = await (
      await fetch(`${baseUrl}/api/runner/sessions/${session.id}/permission-request`, {
        method: 'POST',
        headers: runnerHeaders,
        body: JSON.stringify({
          toolCallId: 'tc-a',
          toolName: 'run_command',
          title: 'Cmd A',
          command: 'cmd-a',
          options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
        }),
      })
    ).json();
    const p2 = await (
      await fetch(`${baseUrl}/api/runner/sessions/${session.id}/permission-request`, {
        method: 'POST',
        headers: runnerHeaders,
        body: JSON.stringify({
          toolCallId: 'tc-b',
          toolName: 'run_command',
          title: 'Cmd B',
          command: 'cmd-b',
          options: [{ optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' }],
        }),
      })
    ).json();

    assert.equal((await store.getSession(session.id)).status, 'waiting_approval');

    // Approve first permission -> session must stay waiting_approval because p2 is still pending
    await fetch(`${baseUrl}/api/proposals/${p1.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ optionId: 'allow_once' }),
    });
    assert.equal((await store.getSession(session.id)).status, 'waiting_approval');

    // Approve second permission -> session resumes to running
    await fetch(`${baseUrl}/api/proposals/${p2.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ optionId: 'allow_once' }),
    });
    assert.equal((await store.getSession(session.id)).status, 'running');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

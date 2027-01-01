import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { hashPassword } from '../src/core/auth.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { importMarkdownDataDir } from '../src/core/import-markdown.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

test('End-to-end auth, runner token gating, live SSE streaming, sub-agent tracking, and proposal approval', async () => {
  const store = new MemoryDbStore();
  const runnerToken = 'test-runner-secret-token-xyz';
  const passwordHash = hashPassword('super-secret-123');
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: { username: 'admin', passwordHash, sessionSecret: 'a'.repeat(64) },
  });

  try {
    // 1. Unauthenticated browser request is blocked
    const unauth = await fetch(`${baseUrl}/api/bootstrap`);
    assert.equal(unauth.status, 401);

    // 2. Runner endpoint rejects missing/wrong token
    const badRunner = await fetch(`${baseUrl}/api/runner/claim`, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(badRunner.status, 401);

    // 3. Login with valid credentials sets HttpOnly cookie
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'super-secret-123' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];

    // 4. Create project & item via authenticated UI API
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-v2-repo-'));
    await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Demo App', slug: 'demo-app' }),
    });

    const createRes = await fetch(`${baseUrl}/api/items`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: 'demo-app',
        type: 'feature',
        title: 'Add streaming chat',
        body: 'Stream agent responses in real time',
      }),
    });
    assert.equal(createRes.status, 201);
    const { item } = await createRes.json();
    assert.equal(item.id, 'FEAT-001');

    // 5. Subscribe to SSE stream for FEAT-001 before dispatching
    const sseController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/items/${item.id}/stream`, {
      headers: { Cookie: cookie },
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    const sseChunks = [];
    const reader = sseRes.body.getReader();
    const readLoop = (async () => {
      const dec = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseChunks.push(dec.decode(value));
        }
      } catch {
        // Aborted on cleanup
      }
    })();

    // 6. Send Plan First message from chat UI
    const msgRes = await fetch(`${baseUrl}/api/items/${item.id}/messages`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'plan', content: 'Inspect repo and propose a plan' }),
    });
    assert.equal(msgRes.status, 201);

    // 7. Run streaming host runner once with a mock streaming agy process
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'test-vps',
        runnerName: 'Test VPS',
        projectPaths: { 'demo-app': tmpRepo },
        runner: { maxConcurrency: 2, mode: 'auto' },
      },
      once: true,
      logger: { log() {}, error() {}, warn() {} },
      spawnFn: async ({ env, onSpawn, onEvents }) => {
        if (env?.HANDOFF_ORCHESTRATE_STAGE === 'stage-plan-review') {
          return {
            ok: true,
            code: 0,
            response: 'VERDICT: APPROVE\n- Plan verified.',
            usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
            numTurns: 1,
            durationMs: 20,
            deniedActions: [],
          };
        }
        onSpawn({ pid: 99999, kill() {} });
        onEvents([
          { type: 'conversation_id', conversationId: 'conv-live-001' },
          { type: 'delta', text: 'Exploring files... ' },
          {
            type: 'subagent',
            subagentKey: 'sub-1',
            role: 'Codebase Explorer',
            model: 'flash',
            status: 'running',
            prompt: 'Locate server routes',
          },
          {
            type: 'subagent',
            subagentKey: 'sub-1',
            role: 'Codebase Explorer',
            model: 'flash',
            status: 'completed',
            conversationId: 'conv-sub-1',
            summary: 'Found routes in src/server.js',
          },
          { type: 'delta', text: 'Plan ready!' },
        ]);
        await new Promise((r) => setTimeout(r, 30));
        return {
          ok: true,
          code: 0,
          conversationId: 'conv-live-001',
          response:
            '### Implementation Plan\n1. Add DB pool in `src/db/pool.js` and `src/core/db-store.js`.\n2. Add SSE hub in `src/core/sse-hub.js`.\n3. Verification: run `npm test` and syntax checks.',
          usage: { input_tokens: 1000, output_tokens: 300, cache_read_tokens: 500, total_tokens: 1300 },
          numTurns: 2,
          durationMs: 1200,
          deniedActions: [],
        };
      },
    });

    // Wait briefly for SSE chunks then close stream
    await new Promise((r) => setTimeout(r, 60));
    sseController.abort();
    await readLoop;

    const sseText = sseChunks.join('');
    assert.match(sseText, /event: delta/);
    assert.match(sseText, /event: subagent_update/);
    assert.match(sseText, /event: proposal_update/);
    assert.match(sseText, /event: session_update/);

    // 8. Verify full chat state: user msg, subagent msg, final plan msg, approval card, subagent session
    const chatRes = await fetch(`${baseUrl}/api/items/${item.id}/chat`, {
      headers: { Cookie: cookie },
    });
    const chat = await chatRes.json();
    assert.equal(chat.item.chat_id, 'conv-live-001');
    assert.equal(chat.proposals.length, 1);
    assert.equal(chat.proposals[0].mode, 'plan');
    assert.ok(chat.sessions.some((s) => s.parent_session_id && s.role === 'Codebase Explorer'));

    // 8b. Verify bootstrap & items include last_message preview (ignoring tool_call/tool_result)
    await store.addMessage({
      itemId: item.id,
      senderType: 'agent',
      senderName: 'tool',
      kind: 'tool_call',
      content: '{"cmd":"ls"}',
    });
    const bootRes = await fetch(`${baseUrl}/api/bootstrap`, {
      headers: { Cookie: cookie },
    });
    assert.equal(bootRes.status, 200);
    const bootData = await bootRes.json();
    const bootItem = bootData.items.find((i) => i.id === item.id);
    assert.ok(bootItem.last_message, 'bootstrap item should include last_message');
    assert.notEqual(bootItem.last_message.kind, 'tool_call');
    assert.ok(bootItem.last_message.content.length > 0);

    // 9. Approve plan with startWork=true -> updates item body & queues unified 'orchestrate' session!
    const approveRes = await fetch(`${baseUrl}/api/proposals/${chat.proposals[0].id}/approve`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ startWork: true, note: 'Looks solid!' }),
    });
    assert.equal(approveRes.status, 200);
    const approved = await approveRes.json();
    assert.equal(approved.proposal.status, 'approved');
    assert.equal(approved.followUp.session.action, 'orchestrate');
    assert.equal(approved.followUp.session.status, 'queued');

    // 10. Verify global /api/events SSE fires item_updated on non-dispatch messages and session cancel
    const globalSseController = new AbortController();
    const globalSseRes = await fetch(`${baseUrl}/api/events`, {
      headers: { Cookie: cookie },
      signal: globalSseController.signal,
    });
    assert.equal(globalSseRes.status, 200);
    const globalChunks = [];
    const globalReader = globalSseRes.body.getReader();
    const globalReadLoop = (async () => {
      const dec = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await globalReader.read();
          if (done) break;
          globalChunks.push(dec.decode(value));
        }
      } catch {
        // Aborted on cleanup
      }
    })();

    const noteMsgRes = await fetch(`${baseUrl}/api/items/${item.id}/messages`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ dispatch: false, content: 'Quick note without dispatch' }),
    });
    assert.equal(noteMsgRes.status, 201);

    const cancelRes = await fetch(`${baseUrl}/api/sessions/${approved.followUp.session.id}/cancel`, {
      method: 'POST',
      headers: { Cookie: cookie, 'X-Handoff-CSRF': '1' },
    });
    assert.equal(cancelRes.status, 200);

    await new Promise((r) => setTimeout(r, 60));
    globalSseController.abort();
    await globalReadLoop;

    const globalSseText = globalChunks.join('');
    const itemUpdatedMatches = globalSseText.match(/event: item_updated/g) || [];
    assert.ok(
      itemUpdatedMatches.length >= 2,
      `Expected >=2 global item_updated events (note + cancel), got ${itemUpdatedMatches.length}`
    );

    fs.rmSync(tmpRepo, { recursive: true, force: true });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('importMarkdownDataDir migrates legacy Markdown projects and items idempotently', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-import-'));
  fs.mkdirSync(path.join(tmpData, 'items', 'myapp'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpData, 'projects.json'),
    JSON.stringify({ projects: [{ slug: 'myapp', name: 'My App', repo: 'https://github.com/a/b' }] })
  );
  fs.writeFileSync(
    path.join(tmpData, 'items', 'myapp', 'BUG-042.md'),
    `---\nid: BUG-042\nproject: myapp\ntype: bug\ntitle: Crash on login\nstatus: todo\npriority: high\nlabels: [auth]\n---\n\nSteps to reproduce.\n`
  );

  const store = new MemoryDbStore();
  const first = await importMarkdownDataDir(tmpData, store, null);
  assert.equal(first.importedProjects, 1);
  assert.equal(first.importedItems, 1);
  assert.equal(first.skippedItems, 0);

  const second = await importMarkdownDataDir(tmpData, store, null);
  assert.equal(second.importedItems, 0);
  assert.equal(second.skippedItems, 1);

  const item = await store.getItem('BUG-042');
  assert.equal(item.title, 'Crash on login');
  assert.equal(item.project, 'myapp');

  fs.rmSync(tmpData, { recursive: true, force: true });
});

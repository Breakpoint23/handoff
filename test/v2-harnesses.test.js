import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AgyAdapter,
  OpenCodeAdapter,
  GeminiCliAdapter,
  createDefaultHarnessRegistry,
  buildAgyStreamArgs,
  buildOpenCodeAcpArgs,
  buildOpenCodeStreamArgs,
  parseOpenCodeModelsOutput,
  buildGeminiAcpArgs,
  buildGeminiStreamArgs,
  normalizeHarnessId,
} from '../src/core/harnesses/index.js';
import { buildHarnessCatalog } from '../src/core/harnesses/catalog.js';
import { NdjsonStreamParser } from '../src/core/stream-parser.js';
import { selectAcpModelUpdate } from '../src/core/acp-client.js';
import { startRunnerLoop } from '../src/core/runner.js';
import {
  resolveInitialChatSelection,
  getFastModelForHarness,
  buildResumeCommand,
} from '../public/js/modules/harness-picker.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('Migration 004_harness_independence.sql is idempotent and backfills legacy agy columns', () => {
  const migPath = path.join(REPO_ROOT, 'src/db/migrations/004_harness_independence.sql');
  assert.ok(fs.existsSync(migPath), '004_harness_independence.sql must exist');
  const sql = fs.readFileSync(migPath, 'utf8');
  assert.match(sql, /ADD COLUMN IF NOT EXISTS harness TEXT NOT NULL DEFAULT 'agy'/i);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS external_session_id TEXT NOT NULL DEFAULT ''/i);
  assert.match(sql, /SET external_session_id = agy_conversation_id/i);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS chat_harness TEXT NOT NULL DEFAULT ''/i);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS default_harness TEXT NOT NULL DEFAULT ''/i);
  assert.match(sql, /ADD COLUMN IF NOT EXISTS default_model TEXT NOT NULL DEFAULT ''/i);
});

test('Harness CLI arg builders, model parsing, detection, and skill installation work across agy/opencode/gemini', async () => {
  assert.equal(normalizeHarnessId('Antigravity'), 'agy');
  assert.equal(normalizeHarnessId('Open-Code'), 'opencode');
  assert.equal(normalizeHarnessId('gemini-cli'), 'gemini');

  const agyStream = buildAgyStreamArgs({
    prompt: 'Fix bug',
    mode: 'auto',
    model: 'flash',
    resumeSessionId: 'agy-1',
    sandbox: true,
    addDir: '/repo/handoff',
  });
  assert.deepEqual(agyStream.slice(0, 8), [
    '-p',
    'Fix bug',
    '--resume',
    'agy-1',
    '--mode',
    'auto',
    '--sandbox',
    '--model',
  ]);
  assert.ok(agyStream.includes('flash'));
  assert.ok(agyStream.includes('stream-json'));

  assert.deepEqual(buildOpenCodeAcpArgs({ cwd: '/work/app' }), ['acp', '--cwd', '/work/app']);
  const ocStream = buildOpenCodeStreamArgs({
    prompt: 'Analyze repo',
    model: 'google/gemini-2.5-pro',
    resumeSessionId: 'ses_oc_99',
    mode: 'plan',
  });
  assert.deepEqual(ocStream, [
    'run',
    '--format',
    'json',
    '-m',
    'google/gemini-2.5-pro',
    '-s',
    'ses_oc_99',
    '--agent',
    'plan',
    'Analyze repo',
  ]);

  const parsedModels = parseOpenCodeModelsOutput(`
    # comment line
    openai/gpt-4.1-mini
    google/gemini-2.5-flash
    google/gemini-2.5-pro
    google/gemini-2.5-pro
    not a model line
    anthropic/claude-sonnet-4-5
  `);
  assert.equal(parsedModels.length, 4);
  // Google/Gemini models sorted first
  assert.equal(parsedModels[0].provider, 'google');
  assert.equal(parsedModels[1].provider, 'google');

  assert.deepEqual(buildGeminiAcpArgs({ model: 'gemini-2.5-pro', sandbox: true, mode: 'plan' }), [
    '--experimental-acp',
    '-m',
    'gemini-2.5-pro',
    '-s',
    '--approval-mode',
    'plan',
  ]);
  assert.deepEqual(
    buildGeminiStreamArgs({
      prompt: 'Check status',
      model: 'gemini-2.5-flash',
      resumeSessionId: 'gem-123',
      mode: 'auto',
      sandbox: false,
    }),
    [
      '-p',
      'Check status',
      '--output-format',
      'stream-json',
      '-m',
      'gemini-2.5-flash',
      '--resume',
      'gem-123',
      '--approval-mode',
      'yolo',
    ]
  );

  // Registry detection with mocked execFn & fsImpl
  const registry = createDefaultHarnessRegistry();
  const mockExec = async (cmd, args) => {
    if (cmd === 'agy' && args[0] === '--version') {
      return { ok: true, code: 0, enoent: false, stdout: 'agy 2.4.1', stderr: '' };
    }
    if (cmd === 'opencode' && args[0] === '--version') {
      return { ok: true, code: 0, enoent: false, stdout: 'opencode 1.2.3', stderr: '' };
    }
    if (cmd === 'opencode' && args[0] === 'models') {
      return {
        ok: true,
        code: 0,
        enoent: false,
        stdout: 'google/gemini-2.5-pro\ngoogle/gemini-2.5-flash\nanthropic/claude-sonnet-4-5\n',
        stderr: '',
      };
    }
    if (cmd === 'gemini' && args[0] === '--version') {
      return { ok: false, code: -1, enoent: true, stdout: '', stderr: 'ENOENT' };
    }
    return { ok: false, code: 1, enoent: false, stdout: '', stderr: '' };
  };
  const mockFs = {
    existsSync: (p) => String(p).includes('.gemini/antigravity-cli') || String(p).includes('opencode'),
  };

  const detected = await registry.detectAll({ execFn: mockExec, fsImpl: mockFs });
  assert.deepEqual(detected.installedIds, ['agy', 'opencode']);
  assert.equal(detected.defaultHarness, 'agy');
  const oc = detected.harnesses.find((h) => h.id === 'opencode');
  assert.equal(oc.installed, true);
  assert.equal(oc.authenticated, true);
  assert.equal(oc.version, '1.2.3');
  assert.equal(oc.models.length, 3);
  assert.equal(oc.models[0].id, 'google/gemini-2.5-flash');
  const gem = detected.harnesses.find((h) => h.id === 'gemini');
  assert.equal(gem.installed, false);

  // installSkill writes SKILL.md into target directories
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-skill-test-'));
  try {
    const agyRes = await new AgyAdapter().installSkill({
      targetDir: path.join(tmpDir, 'agy'),
      content: '# Handoff Skill\n',
    });
    const ocRes = await new OpenCodeAdapter().installSkill({
      targetDir: path.join(tmpDir, 'opencode'),
      content: '# Handoff Skill\n',
    });
    const gemRes = await new GeminiCliAdapter().installSkill({
      targetDir: path.join(tmpDir, 'gemini'),
      content: '# Handoff Skill\n',
    });
    assert.equal(agyRes.installed, true);
    assert.equal(ocRes.installed, true);
    assert.equal(gemRes.installed, true);
    assert.equal(fs.readFileSync(ocRes.path, 'utf8'), '# Handoff Skill\n');
    assert.equal(fs.readFileSync(gemRes.path, 'utf8'), '# Handoff Skill\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('NdjsonStreamParser parses OpenCode JSON and Gemini CLI stream-json envelopes cleanly', () => {
  // 1. OpenCode NDJSON
  const ocParser = new NdjsonStreamParser();
  const ocLines = [
    JSON.stringify({
      type: 'step_start',
      sessionID: 'ses_opencode_abc',
      part: { type: 'step-start' },
    }),
    JSON.stringify({
      type: 'tool_use',
      sessionID: 'ses_opencode_abc',
      part: {
        type: 'tool',
        tool: 'bash',
        callID: 'oc-call-1',
        state: {
          status: 'completed',
          input: { command: 'npm test' },
          output: '23 passing',
        },
      },
    }),
    JSON.stringify({
      type: 'text',
      sessionID: 'ses_opencode_abc',
      part: { type: 'text', text: 'All tests pass ' },
    }),
    JSON.stringify({
      type: 'text',
      sessionID: 'ses_opencode_abc',
      part: { type: 'text', text: 'on OpenCode!' },
    }),
    JSON.stringify({
      type: 'step_finish',
      sessionID: 'ses_opencode_abc',
      part: {
        type: 'step-finish',
        tokens: { input: 4000, output: 300, reasoning: 120, cache: { read: 1500 } },
      },
    }),
  ];
  const ocEvents = ocParser.pushChunk(ocLines.join('\n') + '\n');
  assert.ok(ocEvents.some((e) => e.type === 'conversation_id' && e.externalSessionId === 'ses_opencode_abc'));
  assert.ok(ocEvents.some((e) => e.type === 'message' && e.kind === 'tool_call' && /bash/.test(e.content)));
  assert.ok(ocEvents.some((e) => e.type === 'message' && e.kind === 'tool_result' && /23 passing/.test(e.content)));
  const ocSummary = ocParser.getSummary();
  assert.equal(ocSummary.externalSessionId, 'ses_opencode_abc');
  assert.equal(ocSummary.response, 'All tests pass on OpenCode!');
  assert.equal(ocSummary.usage.input_tokens, 4000);
  assert.equal(ocSummary.usage.thinking_tokens, 120);
  assert.equal(ocSummary.usage.cache_read_tokens, 1500);
  assert.equal(ocSummary.numTurns, 1);

  // 2. Gemini CLI stream-json
  const gemParser = new NdjsonStreamParser();
  const gemLines = [
    JSON.stringify({ type: 'init', session_id: 'gem-sess-77', model: 'gemini-2.5-pro' }),
    JSON.stringify({ type: 'message', role: 'user', content: 'Hello' }),
    JSON.stringify({
      type: 'tool_use',
      tool_name: 'read_file',
      tool_id: 'g-tc-1',
      parameters: { Path: '/repo/src/server.js' },
    }),
    JSON.stringify({
      type: 'tool_result',
      tool_id: 'g-tc-1',
      status: 'success',
      output: 'const server = ...',
    }),
    JSON.stringify({ type: 'message', role: 'assistant', content: 'Gemini ', delta: true }),
    JSON.stringify({ type: 'message', role: 'assistant', content: 'response ready.', delta: true }),
    JSON.stringify({
      type: 'result',
      status: 'success',
      stats: { input_tokens: 2100, output_tokens: 180, cached: 900, total_tokens: 2280, duration_ms: 4200 },
    }),
  ];
  const gemEvents = gemParser.pushChunk(gemLines.join('\n') + '\n');
  assert.ok(gemEvents.some((e) => e.type === 'conversation_id' && e.externalSessionId === 'gem-sess-77'));
  assert.ok(gemEvents.some((e) => e.type === 'message' && e.kind === 'tool_call' && /read_file/.test(e.content)));
  assert.ok(gemEvents.some((e) => e.type === 'message' && e.kind === 'tool_result' && /const server/.test(e.content)));
  const gemSummary = gemParser.getSummary();
  assert.equal(gemSummary.externalSessionId, 'gem-sess-77');
  assert.equal(gemSummary.response, 'Gemini response ready.');
  assert.equal(gemSummary.usage.total_tokens, 2280);
  assert.equal(gemSummary.usage.cache_read_tokens, 900);
  assert.equal(gemSummary.durationSeconds, 4.2);

  // 3. Generalized ACP model selector matches both full provider/model and short model name
  const mUpdate = selectAcpModelUpdate(
    {
      models: {
        currentModelId: 'google/gemini-2.5-flash',
        availableModels: [
          { modelId: 'google/gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
          { modelId: 'google/gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
        ],
      },
    },
    'gemini-2.5-pro'
  );
  assert.equal(mUpdate.modelId, 'google/gemini-2.5-pro');
});

test('Per-harness resume safety prevents leaking incompatible session IDs when switching harnesses mid-thread', async () => {
  const store = new MemoryDbStore();
  await store.createProject({
    name: 'Demo',
    slug: 'demo',
    default_harness: 'agy',
    default_model: 'pro',
  });
  const item = await store.createItem({
    project: 'demo',
    type: 'feature',
    title: 'Multi-harness feature',
  });

  // Turn 1: inherits project default (agy / pro)
  const t1 = await store.enqueueSession({ itemId: item.id, action: 'message', message: 'Start on agy' });
  assert.equal(t1.session.harness, 'agy');
  assert.equal(t1.session.model, 'pro');
  assert.equal(t1.session.external_session_id, '');
  await store.completeSession(t1.session.id, {
    status: 'completed',
    externalSessionId: 'agy-conv-101',
    agyConversationId: 'agy-conv-101',
  });

  // Turn 2: stays on agy -> resumes agy-conv-101
  const t2 = await store.enqueueSession({
    itemId: item.id,
    action: 'message',
    message: 'Follow-up on agy',
    harness: 'agy',
  });
  assert.equal(t2.session.external_session_id, 'agy-conv-101');
  assert.equal(t2.session.agy_conversation_id, 'agy-conv-101');
  await store.completeSession(t2.session.id, { status: 'completed', externalSessionId: 'agy-conv-101' });

  // Turn 3: switches to opencode mid-thread (even if stale chatId is echoed) -> fresh session!
  const t3 = await store.enqueueSession({
    itemId: item.id,
    action: 'message',
    message: 'Switch to OpenCode Gemini Ultra',
    harness: 'opencode',
    model: 'google/gemini-2.5-pro',
    chatId: 'agy-conv-101', // echoed stale value must NOT leak!
  });
  assert.equal(t3.session.harness, 'opencode');
  assert.equal(t3.session.model, 'google/gemini-2.5-pro');
  assert.equal(t3.session.external_session_id, '');
  assert.equal(t3.session.agy_conversation_id, '');
  await store.completeSession(t3.session.id, {
    status: 'completed',
    externalSessionId: 'ses_oc_202',
  });

  const itemAfterOc = await store.getItem(item.id);
  assert.equal(itemAfterOc.chat_id, 'ses_oc_202');
  assert.equal(itemAfterOc.chat_harness, 'opencode');
  const s3 = await store.getSession(t3.session.id);
  assert.equal(s3.external_session_id, 'ses_oc_202');
  assert.equal(s3.agy_conversation_id, '');

  // Turn 4: stays on opencode -> resumes ses_oc_202
  const t4 = await store.enqueueSession({
    itemId: item.id,
    action: 'message',
    message: 'Continue on OpenCode',
    harness: 'opencode',
  });
  assert.equal(t4.session.external_session_id, 'ses_oc_202');
  assert.equal(t4.session.agy_conversation_id, '');
  await store.completeSession(t4.session.id, { status: 'completed', externalSessionId: 'ses_oc_202' });

  // Turn 5: switches to gemini -> starts fresh cleanly
  const t5 = await store.enqueueSession({
    itemId: item.id,
    action: 'message',
    message: 'Now try Gemini CLI',
    harness: 'gemini',
    model: 'gemini-2.5-flash',
  });
  assert.equal(t5.session.harness, 'gemini');
  assert.equal(t5.session.external_session_id, '');
  assert.equal(t5.session.agy_conversation_id, '');

  // Reset chat clears both chat_id and chat_harness
  const resetRes = await store.resetItemChat(item.id);
  assert.equal(resetRes.item.chat_id, '');
  assert.equal(resetRes.item.chat_harness, '');

  // Manually clearing chat_id via updateItem also clears chat_harness
  await store.updateItem(item.id, { chat_id: 'ses_manual', chat_harness: 'opencode' });
  assert.equal((await store.getItem(item.id)).chat_harness, 'opencode');
  await store.updateItem(item.id, { chat_id: '' });
  assert.equal((await store.getItem(item.id)).chat_harness, '');
});

test('End-to-end API, runner heartbeat capabilities, harness claim routing, and multi-harness execution', async () => {
  const store = new MemoryDbStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-harness-e2e-'));
  const repoDir = path.join(tmpRoot, 'demo');
  fs.mkdirSync(repoDir, { recursive: true });

  const { server, baseUrl } = await startTestServer(store, {
    runnerToken: 'tok-harness',
    auth: { username: 'admin', password: '', passwordHash: '', sessionSecret: 'test-secret' },
  });
  try {
    // 1. Create project with default_harness = 'opencode' & default_model = 'google/gemini-2.5-pro'
    const projRes = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Demo',
        slug: 'demo',
        default_harness: 'opencode',
        default_model: 'google/gemini-2.5-pro',
      }),
    });
    assert.equal(projRes.status, 201);
    const { project } = await projRes.json();
    assert.equal(project.default_harness, 'opencode');
    assert.equal(project.default_model, 'google/gemini-2.5-pro');

    // 2. Create item and queue an OpenCode message (inheriting project default)
    const itemRes = await fetch(`${baseUrl}/api/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project: 'demo', type: 'feature', title: 'Test OpenCode & Gemini' }),
    });
    const { item } = await itemRes.json();

    const msgRes = await fetch(`${baseUrl}/api/items/${item.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'message', content: 'Run on OpenCode first' }),
    });
    assert.equal(msgRes.status, 201);
    const { session: ocSess } = await msgRes.json();
    assert.equal(ocSess.harness, 'opencode');
    assert.equal(ocSess.model, 'google/gemini-2.5-pro');

    // 3. A runner advertising ONLY ['agy'] must NOT claim the queued opencode session
    const agyOnlyClaim = await fetch(`${baseUrl}/api/runner/claim`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok-harness',
      },
      body: JSON.stringify({
        runnerId: 'runner-agy-only',
        projects: ['demo'],
        harnesses: ['agy'],
        cwdByProject: { demo: repoDir },
      }),
    });
    assert.equal((await agyOnlyClaim.json()).claimed, null);

    // 4. Start a multi-harness runner with mocked detection + ACP/stream execution
    const observedRuns = [];
    const mockDetectHarnesses = async () => ({
      defaultHarness: 'agy',
      installedIds: ['agy', 'opencode', 'gemini'],
      harnesses: [
        {
          id: 'agy',
          name: 'Antigravity (agy)',
          command: 'agy',
          installed: true,
          authenticated: true,
          version: '2.5.0',
          transports: ['acp', 'stream-json'],
          defaultTransport: 'acp',
          interactivePermissions: true,
          fastModel: 'flash',
          models: [
            { id: 'pro', name: 'Pro', tier: 'pro' },
            { id: 'flash', name: 'Flash', tier: 'fast', isFast: true },
          ],
        },
        {
          id: 'opencode',
          name: 'OpenCode',
          command: 'opencode',
          installed: true,
          authenticated: true,
          version: '1.3.0',
          transports: ['acp', 'stream-json'],
          defaultTransport: 'acp',
          interactivePermissions: true,
          fastModel: 'google/gemini-2.5-flash',
          models: [
            { id: 'google/gemini-2.5-pro', name: 'Gemini 2.5 Pro', provider: 'google', tier: 'pro' },
            { id: 'google/gemini-2.5-flash', name: 'Gemini 2.5 Flash', provider: 'google', tier: 'fast', isFast: true },
          ],
        },
        {
          id: 'gemini',
          name: 'Gemini CLI',
          command: 'gemini',
          installed: true,
          authenticated: true,
          version: '0.9.0',
          transports: ['stream-json', 'acp'],
          defaultTransport: 'stream-json',
          interactivePermissions: false,
          fastModel: 'gemini-2.5-flash',
          models: [
            { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', provider: 'google', tier: 'pro' },
            { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', provider: 'google', tier: 'fast', isFast: true },
          ],
        },
      ],
    });

    const mockAcpSpawn = async (opts) => {
      observedRuns.push({
        transport: 'acp',
        harness: opts.harness,
        command: opts.command,
        args: opts.args,
        model: opts.model,
        resumeSessionId: opts.resumeSessionId,
        prompt: opts.prompt,
      });
      opts.onEvents?.([
        { type: 'conversation_id', conversationId: 'ses_oc_live_1', externalSessionId: 'ses_oc_live_1' },
        { type: 'delta', text: 'Hello from OpenCode ACP!' },
      ]);
      return {
        ok: true,
        code: 0,
        externalSessionId: 'ses_oc_live_1',
        conversationId: 'ses_oc_live_1',
        response: 'Hello from OpenCode ACP!',
        usage: { input_tokens: 500, output_tokens: 100, total_tokens: 600 },
        numTurns: 1,
        durationMs: 120,
      };
    };

    const mockStreamSpawn = async (opts) => {
      observedRuns.push({
        transport: 'stream-json',
        harness: opts.harness,
        command: opts.command,
        args: opts.args,
      });
      opts.onEvents?.([
        { type: 'conversation_id', conversationId: 'gem_live_9', externalSessionId: 'gem_live_9' },
        { type: 'delta', text: 'Hello from Gemini CLI!' },
      ]);
      return {
        ok: true,
        code: 0,
        externalSessionId: 'gem_live_9',
        conversationId: 'gem_live_9',
        response: 'Hello from Gemini CLI!',
        usage: { input_tokens: 300, output_tokens: 80, total_tokens: 380 },
        numTurns: 1,
        durationMs: 90,
      };
    };

    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'tok-harness',
        runnerId: 'runner-multi',
        runnerName: 'Multi-Harness Runner',
        projectPaths: { demo: repoDir },
        runner: { maxConcurrency: 1, transport: 'acp' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs'),
      detectHarnessesFn: mockDetectHarnesses,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      acpSpawnFn: mockAcpSpawn,
      spawnFn: mockStreamSpawn,
      transport: 'acp',
      logger: { log() {}, error() {} },
    });

    assert.equal(observedRuns.length, 1);
    assert.equal(observedRuns[0].harness, 'opencode');
    assert.equal(observedRuns[0].transport, 'acp');
    assert.equal(observedRuns[0].command, 'opencode');
    assert.equal(observedRuns[0].model, 'google/gemini-2.5-pro');
    assert.equal(observedRuns[0].resumeSessionId, '');

    // Verify /api/harnesses & /api/bootstrap reflect live heartbeat capabilities
    const harnessesRes = await fetch(`${baseUrl}/api/harnesses`);
    assert.equal(harnessesRes.status, 200);
    const catalog = await harnessesRes.json();
    assert.deepEqual(catalog.installedIds.sort(), ['agy', 'gemini', 'opencode']);
    const ocCat = catalog.harnesses.find((h) => h.id === 'opencode');
    assert.deepEqual(ocCat.availableRunners, ['runner-multi']);
    assert.equal(ocCat.models.length, 2);

    // 5. Switch the same item mid-thread to Gemini CLI and execute a second runner pass
    const gemMsgRes = await fetch(`${baseUrl}/api/items/${item.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'message',
        harness: 'gemini',
        model: 'gemini-2.5-flash',
        content: 'Continue on Gemini CLI',
      }),
    });
    assert.equal(gemMsgRes.status, 201);
    const { session: gemSess } = await gemMsgRes.json();
    assert.equal(gemSess.harness, 'gemini');
    assert.equal(gemSess.external_session_id, '', 'Must NOT pass opencode session ID to gemini');

    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'tok-harness',
        runnerId: 'runner-multi',
        runnerName: 'Multi-Harness Runner',
        projectPaths: { demo: repoDir },
        runner: { maxConcurrency: 1, transport: 'acp' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs'),
      detectHarnessesFn: mockDetectHarnesses,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      acpSpawnFn: mockAcpSpawn,
      spawnFn: mockStreamSpawn,
      transport: 'acp',
      logger: { log() {}, error() {} },
    });

    assert.equal(observedRuns.length, 2);
    assert.equal(observedRuns[1].harness, 'gemini');
    assert.equal(observedRuns[1].transport, 'stream-json');
    assert.equal(observedRuns[1].command, 'gemini');
    assert.ok(observedRuns[1].args.includes('gemini-2.5-flash'));
    assert.ok(!observedRuns[1].args.includes('--resume'), 'Fresh Gemini session should not pass --resume');
    // Prompt passed to Gemini should include Recent Item Chat History since we switched harnesses,
    // and must NOT leak the previous OpenCode session ID or hardcoded agent:agy author
    const gemPromptArg = observedRuns[1].args[1];
    assert.match(gemPromptArg, /Recent Item Chat History/);
    assert.match(gemPromptArg, /Hello from OpenCode ACP!/);
    assert.doesNotMatch(gemPromptArg, /ses_oc_live_1/);
    assert.match(gemPromptArg, /--author agent:gemini/);

    // Verify runner default model ('flash' for agy) does NOT leak to opencode when session.model is empty,
    // and explicit runner --harness gemini --transport acp honors ACP transport
    const gemAcpMsg = await fetch(`${baseUrl}/api/items/${item.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'message',
        harness: 'gemini',
        model: '',
        content: 'Run gemini via ACP override',
      }),
    });
    assert.equal(gemAcpMsg.status, 201);

    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'tok-harness',
        runnerId: 'runner-gem-acp',
        runnerName: 'Gemini ACP Runner',
        projectPaths: { demo: repoDir },
        runner: { maxConcurrency: 1, harness: 'gemini', model: 'flash' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs'),
      detectHarnessesFn: mockDetectHarnesses,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      acpSpawnFn: mockAcpSpawn,
      spawnFn: mockStreamSpawn,
      harness: 'gemini',
      transport: 'acp',
      model: '',
      logger: { log() {}, error() {} },
    });
    assert.equal(observedRuns.length, 3);
    assert.equal(observedRuns[2].harness, 'gemini');
    assert.equal(observedRuns[2].transport, 'acp');
    assert.equal(observedRuns[2].model, '');
    assert.ok(observedRuns[2].args.includes('--experimental-acp'));

    // Verify /api/settings/harness updates global + project defaults
    const setRes = await fetch(`${baseUrl}/api/settings/harness`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        defaultHarness: 'opencode',
        defaultModel: 'google/gemini-2.5-flash',
        project: 'demo',
        harness: 'gemini',
        model: 'gemini-2.5-pro',
      }),
    });
    assert.equal(setRes.status, 200);
    const { harnessSettings } = await setRes.json();
    assert.equal(harnessSettings.defaultHarness, 'opencode');
    assert.equal(harnessSettings.defaultModel, 'google/gemini-2.5-flash');
    const updatedProj = await store.getProject('demo');
    assert.equal(updatedProj.default_harness, 'gemini');
    assert.equal(updatedProj.default_model, 'gemini-2.5-pro');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Harness catalog aggregation supports legacy runners and UI picker helpers resolve defaults cleanly', () => {
  // Legacy runner without capabilities.harnesses still marks agy installed
  const legacyCat = buildHarnessCatalog([
    { id: 'old-runner', is_online: true, capabilities: { agent: 'agy', transport: 'acp' } },
  ]);
  assert.ok(legacyCat.installedIds.includes('agy'));

  // UI picker helpers
  assert.equal(buildResumeCommand('agy', 'conv-1'), 'agy --resume conv-1');
  assert.equal(buildResumeCommand('opencode', 'ses_1'), 'opencode -s ses_1');
  assert.equal(buildResumeCommand('gemini', 'gem-1'), 'gemini --resume gem-1');
  assert.equal(getFastModelForHarness(legacyCat, 'opencode'), 'google/gemini-2.5-flash');
  assert.equal(getFastModelForHarness(legacyCat, 'gemini'), 'gemini-2.5-flash');

  const initSel = resolveInitialChatSelection({
    item: { id: 'FEAT-1', project: 'demo', chat_id: '', chat_harness: '' },
    sessions: [],
    project: { slug: 'demo', default_harness: 'opencode', default_model: 'google/gemini-2.5-pro' },
    harnessSettings: { defaultHarness: 'agy', defaultModel: '' },
    harnessesCatalog: legacyCat,
  });
  assert.deepEqual(initSel, { harness: 'opencode', model: 'google/gemini-2.5-pro' });
});

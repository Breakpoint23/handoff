import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AgyAdapter,
  ClaudeCodeAdapter,
  CodexCliAdapter,
  GeminiCliAdapter,
  OpenCodeAdapter,
  parseAgyModelsOutput,
  parseCodexConfigDefaultModel,
  parseCodexModelsCache,
  createDefaultHarnessRegistry,
} from '../src/core/harnesses/index.js';
import { buildHarnessCatalog } from '../src/core/harnesses/catalog.js';
import {
  extractAcpCurrentModel,
  AcpUpdateTranslator,
  spawnAcpAgent,
} from '../src/core/acp-client.js';
import { NdjsonStreamParser } from '../src/core/stream-parser.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { DbStore } from '../src/core/db-store.js';
import {
  getDefaultModelForHarness,
  formatAutoModelLabel,
  renderDispatchHarnessOptionsHtml,
  renderDispatchModelOptionsHtml,
} from '../public/js/modules/harness-picker.js';
import {
  renderProposalActionButtonsHtml,
  formatProposalStatusLabel,
} from '../public/js/modules/approvals.js';
import { formatHarnessModelPill } from '../public/js/modules/chat-workbench.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeMemFs(fileMap = {}) {
  const normalized = new Map(Object.entries(fileMap).map(([k, v]) => [path.resolve(k), v]));
  return {
    existsSync(p) {
      return normalized.has(path.resolve(p));
    },
    readFileSync(p) {
      const key = path.resolve(p);
      if (!normalized.has(key)) throw new Error(`ENOENT: ${key}`);
      return normalized.get(key);
    },
  };
}

test('Live runner model discovery probes agy, Codex, Claude Code, Gemini, and OpenCode defaults cleanly', async () => {
  // 1. parseAgyModelsOutput handles both text/table and JSON outputs
  const textParsed = parseAgyModelsOutput(`
    Available models:
    * gemini-3-pro-high   Gemini 3 Pro (High) (default)
      gemini-3-flash      Gemini 3 Flash
    - flash_lite — Flash Lite
    Error: ignore prose lines with many extra words here
  `);
  assert.equal(textParsed.defaultModel, 'gemini-3-pro-high');
  assert.deepEqual(
    textParsed.models.map((m) => m.id),
    ['gemini-3-pro-high', 'gemini-3-flash', 'flash_lite']
  );
  assert.equal(textParsed.models[0].isDefault, true);
  assert.equal(textParsed.models[1].isFast, true);

  const jsonParsed = parseAgyModelsOutput(
    JSON.stringify({
      defaultModel: 'pro',
      models: [
        { id: 'pro', name: 'Pro High' },
        { id: 'flash', name: 'Flash Fast' },
      ],
    })
  );
  assert.equal(jsonParsed.defaultModel, 'pro');
  assert.equal(jsonParsed.models.length, 2);
  assert.equal(jsonParsed.models[0].isDefault, true);

  // 2. AgyAdapter.detect probes `agy models` and respects settings.json default override
  const fakeHome = '/tmp/handoff-feat006-home';
  const agyFs = makeMemFs({
    [`${fakeHome}/.gemini/antigravity-cli/settings.json`]: JSON.stringify({
      model: 'gemini-3-flash',
    }),
  });
  const agyAdapter = new AgyAdapter();
  const agyInfo = await agyAdapter.detect({
    env: { HOME: fakeHome },
    fsImpl: agyFs,
    execFn: async (_cmd, args) => {
      if (args[0] === '--version') return { ok: true, stdout: 'agy 0.9.4', stderr: '' };
      if (args[0] === 'models') {
        return {
          ok: true,
          stdout: '* gemini-3-pro   Gemini 3 Pro\n  gemini-3-flash   Gemini 3 Flash\n',
          stderr: '',
        };
      }
      return { ok: false, stdout: '', stderr: 'unsupported' };
    },
  });
  assert.equal(agyInfo.installed, true);
  assert.equal(agyInfo.defaultModel, 'gemini-3-flash');
  assert.equal(agyInfo.modelDiscoverySource, 'cli');
  assert.equal(agyInfo.models.find((m) => m.id === 'gemini-3-flash')?.isDefault, true);

  // 3. CodexCliAdapter reads ~/.codex/config.toml & ~/.codex/models_cache.json
  assert.equal(
    parseCodexConfigDefaultModel('# comment\nmodel = "gpt-5.4-codex"\n[profiles.fast]\nmodel = "o4-mini"\n'),
    'gpt-5.4-codex'
  );
  const cachedCodex = parseCodexModelsCache({
    models: [
      { slug: 'gpt-5.4-codex', display_name: 'GPT-5.4 Codex', visibility: 'list' },
      { slug: 'internal-hidden', display_name: 'Hidden', visibility: 'hide' },
    ],
  });
  assert.deepEqual(
    cachedCodex.map((m) => m.id),
    ['gpt-5.4-codex']
  );

  const codexFs = makeMemFs({
    [`${fakeHome}/.codex/config.toml`]: 'model = "gpt-5.4-codex"\napproval_policy = "on-request"\n',
    [`${fakeHome}/.codex/models_cache.json`]: JSON.stringify({
      models: [
        { slug: 'gpt-5.4-codex', display_name: 'GPT-5.4 Codex' },
        { slug: 'gpt-5.3-codex-mini', display_name: 'GPT-5.3 Codex Mini' },
      ],
    }),
  });
  const codexInfo = await new CodexCliAdapter().detect({
    env: { HOME: fakeHome, CODEX_MODEL: '', OPENAI_MODEL: '' },
    fsImpl: codexFs,
    execFn: async () => ({ ok: true, stdout: 'codex-cli 0.48.0', stderr: '' }),
  });
  assert.equal(codexInfo.installed, true);
  assert.equal(codexInfo.defaultModel, 'gpt-5.4-codex');
  assert.equal(codexInfo.modelDiscoverySource, 'cache');
  assert.ok(codexInfo.models.some((m) => m.id === 'gpt-5.4-codex' && m.isDefault));
  assert.ok(codexInfo.models.some((m) => m.id === 'gpt-5.3-codex-mini'));

  // 4. ClaudeCodeAdapter reads ~/.claude/settings.json default & tier models
  const claudeFs = makeMemFs({
    [`${fakeHome}/.claude/settings.json`]: JSON.stringify({
      model: 'claude-opus-4-6',
      env: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-6' },
    }),
    [`${fakeHome}/.claude/.credentials.json`]: '{}',
  });
  const claudeInfo = await new ClaudeCodeAdapter().detect({
    env: { HOME: fakeHome, ANTHROPIC_MODEL: '', CLAUDE_MODEL: '' },
    fsImpl: claudeFs,
    execFn: async () => ({ ok: true, stdout: '2.1.0 (Claude Code)', stderr: '' }),
  });
  assert.equal(claudeInfo.defaultModel, 'claude-opus-4-6');
  assert.equal(claudeInfo.modelDiscoverySource, 'config');
  assert.ok(claudeInfo.models.some((m) => m.id === 'claude-opus-4-6' && m.isDefault));
  assert.ok(claudeInfo.models.some((m) => m.id === 'claude-sonnet-4-6'));

  // 5. GeminiCliAdapter reads ~/.gemini/settings.json default model
  const geminiFs = makeMemFs({
    [`${fakeHome}/.gemini/settings.json`]: JSON.stringify({ model: { name: 'gemini-2.5-flash' } }),
    [`${fakeHome}/.gemini/oauth_creds.json`]: '{}',
  });
  const geminiInfo = await new GeminiCliAdapter().detect({
    env: { HOME: fakeHome, GEMINI_MODEL: '' },
    fsImpl: geminiFs,
    execFn: async () => ({ ok: true, stdout: '0.18.0', stderr: '' }),
  });
  assert.equal(geminiInfo.defaultModel, 'gemini-2.5-flash');
  assert.equal(geminiInfo.modelDiscoverySource, 'config');

  // 6. OpenCodeAdapter combines `opencode models` with ~/.config/opencode/opencode.json default
  const ocFs = makeMemFs({
    [`${fakeHome}/.config/opencode/opencode.json`]: JSON.stringify({
      model: 'anthropic/claude-sonnet-4-5',
    }),
  });
  const ocInfo = await new OpenCodeAdapter().detect({
    env: { HOME: fakeHome, OPENCODE_MODEL: '' },
    fsImpl: ocFs,
    execFn: async (_cmd, args) => {
      if (args[0] === '--version') return { ok: true, stdout: 'opencode 1.2.0', stderr: '' };
      if (args[0] === 'models') {
        return {
          ok: true,
          stdout: 'google/gemini-2.5-pro\nanthropic/claude-sonnet-4-5\n',
          stderr: '',
        };
      }
      return { ok: false, stdout: '', stderr: '' };
    },
  });
  assert.equal(ocInfo.defaultModel, 'anthropic/claude-sonnet-4-5');
  assert.equal(ocInfo.modelDiscoverySource, 'cli');

  // 7. buildHarnessCatalog preserves live defaultModel & modelDiscoverySource from runner capabilities
  const catalog = buildHarnessCatalog([
    {
      id: 'vps-live',
      is_online: true,
      capabilities: {
        harnesses: [agyInfo, codexInfo, claudeInfo],
      },
    },
  ]);
  const catCodex = catalog.harnesses.find((h) => h.id === 'codex');
  assert.equal(catCodex.defaultModel, 'gpt-5.4-codex');
  assert.equal(catCodex.modelDiscoverySource, 'cache');
  assert.equal(catCodex.models.find((m) => m.id === 'gpt-5.4-codex')?.isDefault, true);
  const catAgy = catalog.harnesses.find((h) => h.id === 'agy');
  assert.equal(catAgy.defaultModel, 'gemini-3-flash');
});

test('ACP & NDJSON stream parsers capture resolved model IDs across all harnesses without polluting parent with subagent models', async () => {
  // ACP helpers
  assert.equal(
    extractAcpCurrentModel({
      configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-3-pro' }],
    }),
    'gemini-3-pro'
  );
  assert.equal(
    extractAcpCurrentModel({
      models: { currentModelId: 'google/gemini-2.5-pro', availableModels: [] },
    }),
    'google/gemini-2.5-pro'
  );

  const translator = new AcpUpdateTranslator();
  const placeholderEvs = translator.handleUpdate({
    update: { sessionUpdate: 'agent_message_chunk', _meta: { model: 'auto' }, content: { type: 'text', text: 'hi' } },
  });
  assert.equal(translator.resolvedModel, '');
  assert.ok(!placeholderEvs.some((e) => e.type === 'model_resolved'));

  const updateEvs = translator.handleUpdate({
    update: { sessionUpdate: 'current_model_update', currentModelId: 'gemini-3-flash' },
  });
  assert.equal(translator.resolvedModel, 'gemini-3-flash');
  assert.deepEqual(updateEvs, [{ type: 'model_resolved', model: 'gemini-3-flash' }]);

  // Live spawnAcpAgent with blank requested model captures session/new currentModelId
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-acp-model-'));
  const fakeAcpScript = path.join(tmpDir, 'mock-acp.mjs');
  fs.writeFileSync(
    fakeAcpScript,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
  } else if (msg.method === 'session/new') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'acp-sess-model-1',
        models: {
          currentModelId: 'gemini-3-pro-high',
          availableModels: [{ modelId: 'gemini-3-pro-high', name: 'Gemini 3 Pro High' }],
        },
      },
    });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp-sess-model-1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done!' } },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    'utf8'
  );

  try {
    const emitted = [];
    const acpRes = await spawnAcpAgent({
      harness: 'agy',
      command: process.execPath,
      args: [fakeAcpScript],
      cwd: tmpDir,
      logFile: path.join(tmpDir, 'acp.log'),
      prompt: 'Hello',
      model: '', // Blank requested model -> must capture runner default returned by ACP!
      onEvents: (evs) => emitted.push(...evs),
    });
    assert.equal(acpRes.ok, true);
    assert.equal(acpRes.model, 'gemini-3-pro-high');
    assert.ok(emitted.some((e) => e.type === 'model_resolved' && e.model === 'gemini-3-pro-high'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // NDJSON parser: Claude Code system/assistant envelopes (including sidechain/child subagent turns)
  const claudeParser = new NdjsonStreamParser();
  const cEvs = claudeParser.pushChunk(
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-1', model: 'claude-sonnet-4-5-20250929' }) +
      '\n' +
      JSON.stringify({
        type: 'subagent_start',
        subagent_id: 'sub-1',
        role: 'Explorer',
        model: 'claude-haiku-4-5',
      }) +
      '\n' +
      JSON.stringify({
        type: 'assistant',
        parent_tool_use_id: 'toolu_sub_1',
        isSidechain: true,
        message: { role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: 'sub brief' }] },
      }) +
      '\n' +
      JSON.stringify({ type: 'result', result: 'All set.' }) +
      '\n'
  );
  assert.ok(cEvs.some((e) => e.type === 'model_resolved' && e.model === 'claude-sonnet-4-5-20250929'));
  assert.ok(!cEvs.some((e) => e.type === 'model_resolved' && e.model === 'claude-haiku-4-5'));
  assert.equal(
    claudeParser.getSummary().model,
    'claude-sonnet-4-5-20250929',
    'subagent and sidechain assistant models must not overwrite coordinator model'
  );

  // NDJSON parser: Codex thread.started / turn.completed
  const codexParser = new NdjsonStreamParser();
  codexParser.pushChunk(
    JSON.stringify({ type: 'thread.started', thread_id: 'th-1', model: 'gpt-5.3-codex' }) +
      '\n' +
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'm1', type: 'agent_message', text: 'Implemented.' },
      }) +
      '\n'
  );
  assert.equal(codexParser.getSummary().model, 'gpt-5.3-codex');

  // NDJSON parser: OpenCode part.providerID + part.modelID
  const ocParser = new NdjsonStreamParser();
  ocParser.pushChunk(
    JSON.stringify({
      type: 'text',
      sessionID: 'ses_oc_1',
      part: { type: 'text', text: 'Hi', providerID: 'google', modelID: 'gemini-2.5-pro' },
    }) + '\n'
  );
  assert.equal(ocParser.getSummary().model, 'google/gemini-2.5-pro');

  // NDJSON parser: Gemini CLI result.stats.models fallback
  const gemParser = new NdjsonStreamParser();
  gemParser.pushChunk(
    JSON.stringify({
      type: 'result',
      session_id: 'gem-1',
      response: 'Verified.',
      stats: { models: { 'gemini-2.5-flash': { api: { totalRequests: 1 } } } },
    }) + '\n'
  );
  assert.equal(gemParser.getSummary().model, 'gemini-2.5-flash');
});

test('End-to-end runner heartbeat model discovery, resolved model persistence on blank session.model, and dispatch approval harness/model overrides', async () => {
  const store = new MemoryDbStore();
  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: 'tok-feat006',
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-runner-feat006-'));

  try {
    await store.createProject({ name: 'Handoff', slug: 'handoff', defaultBranch: 'v2' });
    const item = await store.createItem({
      project: 'handoff',
      type: 'feature',
      title: 'Test resolved model telemetry',
      status: 'todo',
    });

    // Enqueue with blank model ('') so runner default is used and resolved model must be captured
    const { session } = await store.enqueueSession({
      itemId: item.id,
      action: 'work',
      harness: 'codex',
      model: '',
      message: 'Implement feature',
    });
    assert.equal(session.model, '');

    const registry = createDefaultHarnessRegistry();
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerId: 'runner-model-test',
        runnerName: 'Model Test Runner',
        runnerToken: 'tok-feat006',
        projectPaths: { handoff: tmpDir },
      },
      once: true,
      logsDir: path.join(tmpDir, 'logs'),
      harnessRegistry: registry,
      detectHarnessesFn: async () => ({
        defaultHarness: 'agy',
        defaultModel: 'gemini-3-pro-high',
        installedIds: ['agy', 'codex', 'claude'],
        probedAt: '2026-12-16T13:00:00.000Z',
        harnesses: [
          {
            id: 'agy',
            name: 'Antigravity (agy)',
            installed: true,
            authenticated: true,
            defaultTransport: 'acp',
            defaultModel: 'gemini-3-pro-high',
            fastModel: 'gemini-3-flash',
            modelDiscoverySource: 'cli',
            models: [
              { id: 'gemini-3-pro-high', name: 'Gemini 3 Pro High', isDefault: true, tier: 'pro' },
              { id: 'gemini-3-flash', name: 'Gemini 3 Flash', isFast: true, tier: 'fast' },
            ],
          },
          {
            id: 'codex',
            name: 'Codex CLI',
            installed: true,
            authenticated: true,
            defaultTransport: 'stream-json',
            defaultModel: 'gpt-5.4-codex',
            fastModel: 'gpt-5.1-codex-mini',
            modelDiscoverySource: 'cache',
            models: [
              { id: 'gpt-5.4-codex', name: 'GPT-5.4 Codex', isDefault: true, tier: 'pro' },
              { id: 'gpt-5.1-codex-mini', name: 'GPT-5.1 Codex Mini', isFast: true, tier: 'fast' },
            ],
          },
        ],
      }),
      discoverReposFn: async () => ({ roots: [tmpDir], repos: [], scannedAt: new Date().toISOString() }),
      probeQuotasFn: async () => ({ checkedAt: new Date().toISOString(), harnesses: {} }),
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      spawnFn: async ({ onEvents }) => {
        onEvents?.([
          { type: 'conversation_id', externalSessionId: 'codex-thread-99', conversationId: 'codex-thread-99' },
          { type: 'model_resolved', model: 'gpt-5.4-codex' },
        ]);
        return {
          ok: true,
          code: 0,
          harness: 'codex',
          model: 'gpt-5.4-codex',
          externalSessionId: 'codex-thread-99',
          conversationId: 'codex-thread-99',
          response: 'All tests passed.',
          usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
          numTurns: 1,
          durationMs: 1200,
        };
      },
      logger: { log() {}, error() {} },
    });

    // 1. Heartbeat capabilities include defaultModel, modelsProbedAt, and live per-harness models
    const runnerRow = store.runners.get('runner-model-test');
    assert.ok(runnerRow);
    assert.equal(runnerRow.capabilities.defaultModel, 'gemini-3-pro-high');
    assert.equal(runnerRow.capabilities.modelsProbedAt, '2026-12-16T13:00:00.000Z');
    const harnessesRes = await (await fetch(`${baseUrl}/api/harnesses`)).json();
    const codexCat = harnessesRes.harnesses.find((h) => h.id === 'codex');
    assert.equal(codexCat.defaultModel, 'gpt-5.4-codex');
    assert.equal(codexCat.modelDiscoverySource, 'cache');

    // 2. Resolved model saved on agent_sessions.model AND final assistant message metadata
    const completedSession = await store.getSession(session.id);
    assert.equal(completedSession.status, 'completed');
    assert.equal(completedSession.model, 'gpt-5.4-codex');
    const msgs = await store.listMessages(item.id);
    const finalAgentMsg = [...msgs].reverse().find((m) => m.sender_type === 'agent');
    assert.equal(finalAgentMsg?.metadata?.model, 'gpt-5.4-codex');

    // 3. Dispatch proposal approval honors inline harness/model overrides AND explicit Auto ('') reset
    const prop1 = await store.createProposal({
      mode: 'dispatch',
      itemId: 'AGENT-HANDOFF',
      title: 'Dispatch work on item',
      payload: {
        target_item_id: item.id,
        action: 'plan',
        harness: 'agy',
        model: 'pro',
        message: 'Plan it',
      },
    });
    const approveRes1 = await fetch(`${baseUrl}/api/proposals/${prop1.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        overrideAction: 'work',
        harness: 'codex',
        model: 'gpt-5.4-codex',
      }),
    });
    assert.equal(approveRes1.status, 200);
    const body1 = await approveRes1.json();
    assert.equal(body1.dispatchedSession.action, 'work');
    assert.equal(body1.dispatchedSession.harness, 'codex');
    assert.equal(body1.dispatchedSession.model, 'gpt-5.4-codex');
    assert.equal(body1.proposal.payload.resolution.overridden, true);
    assert.equal(body1.proposal.payload.resolution.harness, 'codex');
    assert.equal(body1.proposal.payload.resolution.model, 'gpt-5.4-codex');

    // Explicit empty model ('') overrides proposed model back to Auto (runner default)
    const prop2 = await store.createProposal({
      mode: 'dispatch',
      itemId: 'AGENT-HANDOFF',
      title: 'Dispatch with explicit auto model',
      payload: {
        target_item_id: item.id,
        action: 'work',
        harness: 'agy',
        model: 'pro',
        message: 'Run with auto model',
      },
    });
    const approveRes2 = await fetch(`${baseUrl}/api/proposals/${prop2.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        overrideAction: 'work',
        harness: 'agy',
        model: '',
      }),
    });
    assert.equal(approveRes2.status, 200);
    const body2 = await approveRes2.json();
    assert.equal(body2.dispatchedSession.harness, 'agy');
    assert.equal(body2.dispatchedSession.model, '');
    assert.equal(body2.proposal.payload.resolution.overridden, true);

    // Legacy caller omitting harness/model preserves payload defaults
    const prop3 = await store.createProposal({
      mode: 'dispatch',
      itemId: 'AGENT-HANDOFF',
      title: 'Dispatch legacy caller',
      payload: {
        target_item_id: item.id,
        action: 'plan',
        harness: 'claude',
        model: 'claude-sonnet-4-5',
        message: 'Plan with claude',
      },
    });
    const approveRes3 = await fetch(`${baseUrl}/api/proposals/${prop3.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ overrideAction: 'plan' }),
    });
    assert.equal(approveRes3.status, 200);
    const body3 = await approveRes3.json();
    assert.equal(body3.dispatchedSession.harness, 'claude');
    assert.equal(body3.dispatchedSession.model, 'claude-sonnet-4-5');
    assert.equal(body3.proposal.payload.resolution.overridden, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((r) => server.close(r));
  }
});

test('DbStore SQL contract maintains parity with MemoryDbStore for resolved session.model and dispatch harness/model overrides', async () => {
  const queries = [];
  const fakePool = {
    async query(sql, params) {
      queries.push({ sql, params });
      if (/SELECT \* FROM agent_sessions WHERE id = \$1/i.test(sql)) {
        return {
          rows: [
            {
              id: 'sess-sql-1',
              item_id: 'FEAT-006',
              project: 'handoff',
              harness: 'codex',
              model: '',
              status: 'running',
              metadata: {},
            },
          ],
        };
      }
      if (/UPDATE agent_sessions/i.test(sql)) {
        return {
          rows: [
            {
              id: 'sess-sql-1',
              item_id: 'FEAT-006',
              project: 'handoff',
              harness: 'codex',
              model: params[params.length - 1] || '',
              status: 'running',
              metadata: {},
            },
          ],
        };
      }
      return { rows: [] };
    },
    async connect() {
      return {
        async query(sql, params) {
          queries.push({ sql, params });
          if (/SELECT \* FROM agent_sessions WHERE id = \$1 FOR UPDATE/i.test(sql)) {
            return {
              rows: [
                {
                  id: 'sess-sql-1',
                  item_id: 'FEAT-006',
                  project: 'handoff',
                  harness: 'codex',
                  model: '',
                  status: 'running',
                  input_tokens: 0,
                  output_tokens: 0,
                  thinking_tokens: 0,
                  cache_read_tokens: 0,
                  total_tokens: 0,
                  num_turns: 0,
                  duration_ms: 0,
                  metadata: {},
                },
              ],
            };
          }
          if (/UPDATE agent_sessions/i.test(sql) && /finished_at/i.test(sql)) {
            return {
              rows: [
                {
                  id: 'sess-sql-1',
                  item_id: 'FEAT-006',
                  project: 'handoff',
                  harness: 'codex',
                  model: params[13],
                  status: 'completed',
                  metadata: {},
                },
              ],
            };
          }
          return { rows: [] };
        },
        release() {},
      };
    },
  };

  const dbStore = new DbStore(fakePool);
  const updated = await dbStore.updateSessionRuntime('sess-sql-1', {
    model: 'gpt-5.4-codex',
  });
  assert.equal(updated.model, 'gpt-5.4-codex');
  const runtimeUpdateQ = queries.find((q) => /UPDATE agent_sessions/i.test(q.sql) && /SET pid/i.test(q.sql));
  assert.match(runtimeUpdateQ.sql, /model = CASE WHEN \$7 <> '' THEN \$7 ELSE model END/i);
  assert.equal(runtimeUpdateQ.params[6], 'gpt-5.4-codex');

  const completed = await dbStore.completeSession('sess-sql-1', {
    status: 'completed',
    model: 'gpt-5.4-codex',
  });
  assert.equal(completed.model, 'gpt-5.4-codex');
  const completeUpdateQ = queries.find((q) => /UPDATE agent_sessions/i.test(q.sql) && /finished_at/i.test(q.sql));
  assert.match(completeUpdateQ.sql, /model = CASE WHEN \$14 <> '' THEN \$14 ELSE model END/i);
  assert.equal(completeUpdateQ.params[13], 'gpt-5.4-codex');
});

test('Dispatch Approval cards render inline harness/model pickers with probed defaults, XSS safety, and strict CSP compliance', () => {
  const catalog = {
    defaultHarness: 'agy',
    harnesses: [
      {
        id: 'agy',
        name: 'Antigravity (agy)',
        installed: true,
        defaultModel: 'gemini-3-pro',
        models: [
          { id: 'gemini-3-pro', name: 'Gemini 3 Pro', isDefault: true },
          { id: 'gemini-3-flash', name: 'Gemini 3 Flash', isFast: true },
        ],
      },
      {
        id: 'codex',
        name: 'Codex CLI',
        installed: true,
        defaultModel: 'gpt-5.4-codex',
        models: [
          { id: 'gpt-5.4-codex', name: 'GPT-5.4 Codex', isDefault: true },
          { id: 'gpt-5.1-codex-mini', name: 'GPT-5.1 Codex Mini', isFast: true },
        ],
      },
    ],
  };

  assert.equal(getDefaultModelForHarness(catalog, 'codex'), 'gpt-5.4-codex');
  assert.equal(formatAutoModelLabel(catalog, 'codex'), 'Auto (gpt-5.4-codex)');

  const pillWithDefault = formatHarnessModelPill({
    harness: 'codex',
    model: '',
    defaultModel: 'gpt-5.4-codex',
  });
  assert.equal(pillWithDefault.label, 'codex · default');
  assert.ok(pillWithDefault.title.includes('auto (gpt-5.4-codex)'));

  const html = renderProposalActionButtonsHtml(
    {
      id: 'prop-disp-1',
      mode: 'dispatch',
      payload: {
        target_item_id: 'FEAT-006',
        action: 'work',
        harness: 'codex',
        model: 'gpt-5.4-codex',
      },
    },
    { harnessesCatalog: catalog }
  );
  assert.ok(html.includes('data-dispatch-override="prop-disp-1"'));
  assert.ok(html.includes('data-dispatch-harness="prop-disp-1"'));
  assert.ok(html.includes('data-dispatch-model="prop-disp-1"'));
  assert.ok(html.includes('Auto (gpt-5.4-codex)'));
  assert.ok(html.includes('value="codex" selected'));
  assert.ok(html.includes('value="gpt-5.4-codex" selected'));
  assert.ok(!/\son[a-z]+\s*=/i.test(html), 'Rendered dispatch card HTML must not contain inline handlers');

  // XSS escaping in custom harness/model values
  const xssHtml =
    renderDispatchHarnessOptionsHtml(catalog, { selected: '<script>alert(1)</script>' }) +
    renderDispatchModelOptionsHtml(catalog, 'codex', { selected: '"><img src=x onerror=alert(1)>' });
  assert.ok(!xssHtml.includes('<script>'));
  assert.ok(!xssHtml.includes('<img '));

  // Resolved dispatch proposal status label includes harness & model
  assert.equal(
    formatProposalStatusLabel({
      status: 'approved',
      mode: 'dispatch',
      payload: {
        resolution: {
          action: 'work',
          harness: 'codex',
          model: 'gpt-5.4-codex',
          overridden: true,
        },
      },
    }),
    'approved · work · codex · gpt-5.4-codex (overridden)'
  );

  // Strict CSP scan across touched frontend files
  for (const rel of [
    'public/js/modules/harness-picker.js',
    'public/js/modules/approvals.js',
    'public/js/modules/chat-workbench.js',
    'public/js/modules/minimal-views.js',
  ]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(
      !/\son(?:click|change|input|submit|keydown|error|load)\s*=/i.test(src),
      `${rel} must remain strictly CSP-compliant (zero inline handlers)`
    );
  }
});

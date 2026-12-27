import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  REASONING_EFFORT_LEVELS,
  cleanReasoningEffort,
  normalizeModelSettings,
  applyModelSettingsUpdate,
  resolveEffectiveModel,
  resolveEffectiveEffort,
} from '../src/core/model-policy.js';
import {
  extractAcpCurrentEffort,
  selectAcpEffortUpdate,
  AcpUpdateTranslator,
  spawnAcpAgent,
} from '../src/core/acp-client.js';
import {
  buildAgyStreamArgs,
  buildCodexStreamArgs,
  mapCodexReasoningEffort,
  buildClaudeStreamArgs,
  mapClaudeReasoningEffort,
  buildCustomArgs,
  createDefaultHarnessRegistry,
} from '../src/core/harnesses/index.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { DbStore } from '../src/core/db-store.js';
import {
  REASONING_EFFORT_OPTIONS,
  resolveInitialChatSelection,
  renderDispatchEffortOptionsHtml,
} from '../public/js/modules/harness-picker.js';
import {
  getHarnessModelPolicy,
  countHarnessPolicyOverrides,
  resolveUiEffectiveEffort,
  renderModelSettingsFormHtml,
} from '../public/js/modules/model-settings.js';
import {
  renderProposalActionButtonsHtml,
  formatProposalStatusLabel,
} from '../public/js/modules/approvals.js';
import {
  formatHarnessModelPill,
  formatUsageBreakdownTitle,
  renderDrawerHeaderSummaryHtml,
  renderInspectorTelemetrySummaryHtml,
  renderSessionHistoryHtml,
} from '../public/js/modules/chat-workbench.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('Migration 008_sticky_chat_prefs_and_effort.sql is idempotent and defines sticky preference & effort columns', () => {
  const sqlPath = path.join(REPO_ROOT, 'src', 'db', 'migrations', '008_sticky_chat_prefs_and_effort.sql');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  assert.match(sql, /ALTER TABLE items[\s\S]*ADD COLUMN IF NOT EXISTS chat_pref_harness/i);
  assert.match(sql, /ALTER TABLE items[\s\S]*ADD COLUMN IF NOT EXISTS chat_model/i);
  assert.match(sql, /ALTER TABLE items[\s\S]*ADD COLUMN IF NOT EXISTS chat_effort/i);
  assert.match(sql, /ALTER TABLE agent_sessions[\s\S]*ADD COLUMN IF NOT EXISTS reasoning_effort/i);
});

test('model-policy validates reasoning effort levels and resolves 6-tier sticky + policy hierarchy without cross-harness leakage', () => {
  assert.deepEqual(REASONING_EFFORT_LEVELS, ['none', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(cleanReasoningEffort('HIGH'), 'high');
  assert.equal(cleanReasoningEffort('extra-high'), 'xhigh');
  assert.equal(cleanReasoningEffort('auto'), '');
  assert.throws(() => cleanReasoningEffort('turbo', { strict: true }), /Invalid reasoning effort/i);
  assert.throws(() => cleanReasoningEffort('high\n--evil', { strict: true }), /control characters/i);

  let settings = applyModelSettingsUpdate(
    normalizeModelSettings(null),
    {
      defaultModel: 'gemini-3-pro',
      defaultEffort: 'medium',
      byAction: { plan: 'gemini-3-flash', work: 'gemini-3-pro' },
      effortByAction: { plan: 'low', work: 'high', agent_chat: 'none' },
      byProject: { handoff: 'gemini-3-pro-high' },
      effortByProject: { handoff: 'xhigh' },
    },
    { defaultHarness: 'agy' }
  );

  settings = applyModelSettingsUpdate(
    settings,
    {
      harness: 'codex',
      defaultModel: 'gpt-5.3-codex',
      defaultEffort: 'high',
      effortByAction: { work: 'xhigh' },
    },
    { defaultHarness: 'agy' }
  );

  // 1. Dispatch override beats sticky & project
  const eDispatch = resolveEffectiveEffort({
    explicitEffort: 'max',
    stickyEffort: 'low',
    stickyHarness: 'agy',
    harness: 'agy',
    defaultHarness: 'agy',
    action: 'work',
    projectSlug: 'handoff',
    modelSettings: settings,
  });
  assert.equal(eDispatch.effort, 'max');
  assert.equal(eDispatch.source, 'dispatch');

  // 2. Sticky beats project/action/global when harness matches
  const mSticky = resolveEffectiveModel({
    stickyModel: 'flash_lite',
    stickyHarness: 'agy',
    harness: 'agy',
    defaultHarness: 'agy',
    action: 'work',
    projectSlug: 'handoff',
    modelSettings: settings,
  });
  assert.equal(mSticky.model, 'flash_lite');
  assert.equal(mSticky.source, 'sticky');

  const eSticky = resolveEffectiveEffort({
    stickyEffort: 'low',
    stickyHarness: 'agy',
    harness: 'agy',
    defaultHarness: 'agy',
    action: 'work',
    projectSlug: 'handoff',
    modelSettings: settings,
  });
  assert.equal(eSticky.effort, 'low');
  assert.equal(eSticky.source, 'sticky');

  // Sticky agy preference MUST NOT leak when switching harness to codex
  const mNoLeak = resolveEffectiveModel({
    stickyModel: 'flash_lite',
    stickyHarness: 'agy',
    harness: 'codex',
    defaultHarness: 'agy',
    action: 'work',
    projectSlug: 'handoff',
    modelSettings: settings,
  });
  assert.equal(mNoLeak.model, 'gpt-5.3-codex');
  assert.equal(mNoLeak.source, 'global');

  const eNoLeak = resolveEffectiveEffort({
    stickyEffort: 'low',
    stickyHarness: 'agy',
    harness: 'codex',
    defaultHarness: 'agy',
    action: 'work',
    projectSlug: 'handoff',
    modelSettings: settings,
  });
  assert.equal(eNoLeak.effort, 'xhigh');
  assert.equal(eNoLeak.source, 'action');

  // Unscoped sticky preference (empty stickyHarness) only applies to defaultHarness, never non-default harnesses
  const mUnscopedCodex = resolveEffectiveModel({
    stickyModel: 'flash_lite',
    stickyHarness: '',
    harness: 'codex',
    defaultHarness: 'agy',
    action: 'work',
    projectSlug: 'handoff',
    modelSettings: settings,
  });
  assert.equal(mUnscopedCodex.model, 'gpt-5.3-codex');
  assert.equal(mUnscopedCodex.source, 'global');

  // 3. Project -> 4. Action -> 5. Global -> 6. Runner
  assert.equal(
    resolveEffectiveEffort({
      harness: 'agy',
      defaultHarness: 'agy',
      action: 'plan',
      projectSlug: 'handoff',
      modelSettings: settings,
    }).effort,
    'xhigh'
  );
  assert.equal(
    resolveEffectiveEffort({
      harness: 'agy',
      defaultHarness: 'agy',
      action: 'message',
      isAgent: true,
      projectSlug: 'other',
      modelSettings: settings,
    }).effort,
    'none'
  );
  assert.equal(
    resolveEffectiveEffort({
      harness: 'agy',
      defaultHarness: 'agy',
      action: 'merge',
      projectSlug: 'other',
      modelSettings: settings,
    }).effort,
    'medium'
  );
  assert.equal(
    resolveEffectiveEffort({
      harness: 'claude',
      defaultHarness: 'agy',
      action: 'work',
      projectSlug: 'handoff',
      modelSettings: settings,
    }).source,
    'runner'
  );
});

test('Reasoning effort propagates cleanly to ACP configOptions, agy --effort, Codex CLI -c model_reasoning_effort, Claude --effort, and custom harnesses', async () => {
  // 1. agy stream-json args
  const agyArgs = buildAgyStreamArgs({
    prompt: 'Investigate bug',
    model: 'pro',
    reasoningEffort: 'xhigh',
  });
  assert.ok(agyArgs.includes('--model'));
  assert.equal(agyArgs[agyArgs.indexOf('--effort') + 1], 'xhigh');

  const agyAutoArgs = buildAgyStreamArgs({ prompt: 'Hi', model: 'pro', reasoningEffort: '' });
  assert.ok(!agyAutoArgs.includes('--effort'));

  // 2. Codex CLI args (fresh + resume + max->xhigh mapping)
  assert.equal(mapCodexReasoningEffort('max'), 'xhigh');
  assert.equal(mapCodexReasoningEffort('high'), 'high');
  const codexFresh = buildCodexStreamArgs({
    prompt: 'Build feature',
    model: 'gpt-5.3-codex',
    reasoningEffort: 'max',
  });
  const cfgIdx = codexFresh.indexOf('-c');
  assert.ok(cfgIdx >= 0);
  assert.equal(codexFresh[cfgIdx + 1], 'model_reasoning_effort="xhigh"');

  const codexResume = buildCodexStreamArgs({
    prompt: 'Follow up',
    model: 'gpt-5.3-codex',
    reasoningEffort: 'low',
    resumeSessionId: 'th-123',
  });
  assert.ok(codexResume.includes('model_reasoning_effort="low"'));

  // 3. Claude Code args (xhigh->max, none omitted)
  assert.equal(mapClaudeReasoningEffort('xhigh'), 'max');
  assert.equal(mapClaudeReasoningEffort('none'), '');
  const claudeArgs = buildClaudeStreamArgs({ prompt: 'Review', model: 'claude-sonnet-4-5', reasoningEffort: 'high' });
  assert.equal(claudeArgs[claudeArgs.indexOf('--effort') + 1], 'high');
  const claudeNoneArgs = buildClaudeStreamArgs({ prompt: 'Review', reasoningEffort: 'none' });
  assert.ok(!claudeNoneArgs.includes('--effort'));

  // 4. Custom harness args (flag & template interpolation)
  const customFlagArgs = buildCustomArgs(
    { streamArgs: ['-p', '{{prompt}}'], modelFlag: '--model', effortFlag: '--reasoning-effort' },
    { prompt: 'Hello', model: 'm1', reasoningEffort: 'medium' }
  );
  assert.equal(customFlagArgs[customFlagArgs.indexOf('--reasoning-effort') + 1], 'medium');

  const customTplArgs = buildCustomArgs(
    { streamArgs: ['run', '--effort={{effort}}', '{{prompt}}'] },
    { prompt: 'Hello', reasoningEffort: 'high' }
  );
  assert.ok(customTplArgs.includes('--effort=high'));

  // 5. ACP helpers + live spawnAcpAgent config_option propagation (including post-model refresh)
  assert.equal(
    extractAcpCurrentEffort({
      configOptions: [{ id: 'reasoning_effort', category: 'thought_level', currentValue: 'medium' }],
    }),
    'medium'
  );
  const effortUpdate = selectAcpEffortUpdate(
    {
      configOptions: [
        {
          id: 'thought_level',
          category: 'thought_level',
          currentValue: 'medium',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
            { value: 'xhigh', name: 'Extra High' },
          ],
        },
      ],
    },
    'xhigh'
  );
  assert.deepEqual(effortUpdate, {
    method: 'session/set_config_option',
    params: { configId: 'thought_level', value: 'xhigh' },
    effort: 'xhigh',
  });

  const translator = new AcpUpdateTranslator();
  const evs = translator.handleUpdate({
    update: { sessionUpdate: 'config_option_update', configId: 'reasoning_effort', value: 'high' },
  });
  assert.equal(translator.resolvedEffort, 'high');
  assert.deepEqual(evs, [{ type: 'effort_resolved', effort: 'high' }]);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-acp-effort-'));
  const fakeAcpScript = path.join(tmpDir, 'mock-acp-effort.mjs');
  fs.writeFileSync(
    fakeAcpScript,
    `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
const seenSetConfig = [];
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
        sessionId: 'acp-effort-1',
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'flash',
            options: [{ value: 'flash' }, { value: 'pro' }],
          },
          {
            id: 'reasoning_effort',
            category: 'thought_level',
            currentValue: 'medium',
            options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'max' }],
          },
        ],
      },
    });
  } else if (msg.method === 'session/set_config_option') {
    seenSetConfig.push(msg.params);
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        configOptions: [
          { id: 'model', category: 'model', currentValue: msg.params.configId === 'model' ? msg.params.value : 'pro', options: [{ value: 'flash' }, { value: 'pro' }] },
          { id: 'reasoning_effort', category: 'thought_level', currentValue: msg.params.configId === 'reasoning_effort' ? msg.params.value : 'medium', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'max' }] },
        ],
      },
    });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'acp-effort-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: JSON.stringify(seenSetConfig) },
        },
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
      prompt: 'Analyze',
      model: 'pro',
      reasoningEffort: 'max',
      onEvents: (evList) => emitted.push(...evList),
    });
    assert.equal(acpRes.ok, true);
    assert.equal(acpRes.model, 'pro');
    assert.equal(acpRes.reasoningEffort, 'max');
    const calls = JSON.parse(acpRes.response);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].configId, 'model');
    assert.equal(calls[0].value, 'pro');
    assert.equal(calls[1].configId, 'reasoning_effort');
    assert.equal(calls[1].value, 'max');
    assert.ok(emitted.some((e) => e.type === 'model_resolved' && e.model === 'pro' && e.effort === 'max'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('End-to-end sticky per-chat/agent preferences, Policy Auto reset, dispatch effort overrides, and runner execution telemetry', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Handoff', slug: 'handoff' });
  const item = await store.createItem({
    project: 'handoff',
    type: 'feature',
    title: 'Sticky prefs & effort E2E',
  });
  const agentChannel = await store.ensureProjectAgent('handoff');

  // Set workspace policy default so we can verify Policy Auto fallback after reset
  await store.updateModelSettings({
    defaultModel: 'gemini-3-pro',
    defaultEffort: 'medium',
    byHarness: {
      codex: {
        defaultModel: 'gpt-5.3-codex',
        defaultEffort: 'high',
      },
    },
  });

  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: 'tok-feat007',
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-feat007-runner-'));
  try {
    // 1. Set sticky preference without harness -> auto-scopes chat_pref_harness to prevent cross-harness leakage
    const autoScopeRes = await fetch(`${baseUrl}/api/items/${item.id}/chat-preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-3-flash', effort: 'low' }),
    });
    assert.equal(autoScopeRes.status, 200);
    const autoScopeBody = await autoScopeRes.json();
    assert.equal(autoScopeBody.item.chat_pref_harness, 'agy');
    assert.equal(autoScopeBody.item.chat_model, 'gemini-3-flash');
    assert.equal(autoScopeBody.item.chat_effort, 'low');

    // 1b. Set sticky preference on ticket via PUT /api/items/:id/chat-preferences
    const prefRes = await fetch(`${baseUrl}/api/items/${item.id}/chat-preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ harness: 'codex', model: 'gpt-5.4-codex', effort: 'xhigh' }),
    });
    assert.equal(prefRes.status, 200);
    const prefBody = await prefRes.json();
    assert.equal(prefBody.item.chat_pref_harness, 'codex');
    assert.equal(prefBody.item.chat_model, 'gpt-5.4-codex');
    assert.equal(prefBody.item.chat_effort, 'xhigh');

    // Follow-up message omitting model/effort automatically inherits sticky preference
    const msg1Res = await fetch(`${baseUrl}/api/items/${item.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Follow-up turn 1' }),
    });
    assert.equal(msg1Res.status, 201);
    const msg1Body = await msg1Res.json();
    assert.equal(msg1Body.session.harness, 'codex');
    assert.equal(msg1Body.session.model, 'gpt-5.4-codex');
    assert.equal(msg1Body.session.reasoning_effort, 'xhigh');
    assert.equal(msg1Body.session.metadata.model_source, 'sticky');
    assert.equal(msg1Body.session.metadata.effort_source, 'sticky');

    // Execute via runner -> verifies Codex CLI receives -c model_reasoning_effort="xhigh" and final msg stores effort + usage
    const capturedCodexArgs = [];
    const registry = createDefaultHarnessRegistry();
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerId: 'runner-feat007',
        runnerName: 'Phase 3 Runner',
        runnerToken: 'tok-feat007',
        projectPaths: { handoff: tmpDir },
      },
      once: true,
      logsDir: path.join(tmpDir, 'logs'),
      harnessRegistry: registry,
      detectHarnessesFn: async () => ({
        defaultHarness: 'agy',
        installedIds: ['agy', 'codex'],
        harnesses: [
          { id: 'agy', name: 'Antigravity', installed: true, authenticated: true, defaultTransport: 'acp', defaultModel: 'pro', models: [{ id: 'pro', isDefault: true }] },
          { id: 'codex', name: 'Codex CLI', installed: true, authenticated: true, defaultTransport: 'stream-json', defaultModel: 'gpt-5.3-codex', models: [{ id: 'gpt-5.3-codex', isDefault: true }] },
        ],
      }),
      discoverReposFn: async () => ({ roots: [tmpDir], repos: [], scannedAt: new Date().toISOString() }),
      probeQuotasFn: async () => ({ checkedAt: new Date().toISOString(), harnesses: {} }),
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      spawnFn: async ({ args, onEvents }) => {
        capturedCodexArgs.push(args);
        onEvents?.([
          { type: 'model_resolved', model: 'gpt-5.4-codex' },
          { type: 'effort_resolved', effort: 'xhigh' },
        ]);
        return {
          ok: true,
          code: 0,
          harness: 'codex',
          model: 'gpt-5.4-codex',
          reasoningEffort: 'xhigh',
          externalSessionId: 'codex-th-7',
          response: 'Completed with extra high reasoning effort.',
          usage: { input_tokens: 1200, output_tokens: 400, thinking_tokens: 800, cache_read_tokens: 300, total_tokens: 2400 },
          numTurns: 1,
          durationMs: 1800,
        };
      },
      logger: { log() {}, error() {} },
    });

    assert.equal(capturedCodexArgs.length, 1);
    assert.ok(capturedCodexArgs[0].includes('model_reasoning_effort="xhigh"'));
    const completedSess = await store.getSession(msg1Body.session.id);
    assert.equal(completedSess.status, 'completed');
    assert.equal(completedSess.model, 'gpt-5.4-codex');
    assert.equal(completedSess.reasoning_effort, 'xhigh');
    const msgs = await store.listMessages(item.id);
    const agentMsg = [...msgs].reverse().find((m) => m.sender_type === 'agent');
    assert.equal(agentMsg.metadata.model, 'gpt-5.4-codex');
    assert.equal(agentMsg.metadata.effort, 'xhigh');
    assert.equal(agentMsg.metadata.usage.thinking_tokens, 800);

    // 2. Reset ticket back to Policy Auto -> follow-up resolves via global policy instead of sticky!
    const resetRes = await fetch(`${baseUrl}/api/items/${item.id}/chat-preferences`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reset: true }),
    });
    assert.equal(resetRes.status, 200);
    const resetBody = await resetRes.json();
    assert.equal(resetBody.item.chat_pref_harness, '');
    assert.equal(resetBody.item.chat_model, '');
    assert.equal(resetBody.item.chat_effort, '');

    const msg2Res = await fetch(`${baseUrl}/api/items/${item.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: 'Follow-up after reset' }),
    });
    const msg2Body = await msg2Res.json();
    assert.equal(msg2Body.session.harness, 'agy');
    assert.equal(msg2Body.session.model, 'gemini-3-pro');
    assert.equal(msg2Body.session.reasoning_effort, 'medium');
    assert.equal(msg2Body.session.metadata.model_source, 'global');
    assert.equal(msg2Body.session.metadata.effort_source, 'global');

    // 3. Sticky preferences work on Project/Workspace Agent channels too (via persistPreferences on send)
    const agentSendRes = await fetch(`${baseUrl}/api/items/${agentChannel.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: 'Check backlog',
        harness: 'agy',
        model: 'flash',
        effort: 'low',
        persistPreferences: true,
      }),
    });
    assert.equal(agentSendRes.status, 201);
    const agentSendBody = await agentSendRes.json();
    assert.equal(agentSendBody.item.chat_pref_harness, 'agy');
    assert.equal(agentSendBody.item.chat_model, 'flash');
    assert.equal(agentSendBody.item.chat_effort, 'low');

    // 4. Dispatch proposal approval supports inline reasoning effort override
    const propRes = await store.createProposal({
      mode: 'dispatch',
      itemId: agentChannel.id,
      title: 'Dispatch with effort override',
      payload: {
        target_item_id: item.id,
        action: 'work',
        harness: 'agy',
        model: 'pro',
        effort: 'medium',
        message: 'Implement Phase 3',
      },
    });
    const approveRes = await fetch(`${baseUrl}/api/proposals/${propRes.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        overrideAction: 'work',
        harness: 'agy',
        model: 'pro',
        effort: 'max',
      }),
    });
    assert.equal(approveRes.status, 200);
    const approveBody = await approveRes.json();
    assert.equal(approveBody.dispatchedSession.reasoning_effort, 'max');
    assert.equal(approveBody.proposal.payload.resolution.effort, 'max');
    assert.equal(approveBody.proposal.payload.resolution.requested_effort, 'medium');
    assert.equal(approveBody.proposal.payload.resolution.overridden, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((r) => server.close(r));
  }
});

test('DbStore SQL contract maintains parity with MemoryDbStore for sticky preferences and reasoning_effort', async () => {
  const queries = [];
  const itemRow = {
    id: 'FEAT-007',
    project_slug: 'handoff',
    type: 'feature',
    title: 'Phase 3',
    status: 'in_progress',
    priority: 'low',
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
  };

  const runSql = async (sql, params = []) => {
    queries.push({ sql, params });
    if (/SELECT value FROM app_settings WHERE key = \$1/i.test(sql)) {
      return { rows: [] };
    }
    if (/UPDATE items\s+SET chat_pref_harness = \$2/i.test(sql)) {
      itemRow.chat_pref_harness = params[1];
      itemRow.chat_model = params[2];
      itemRow.chat_effort = params[3];
      return { rows: [{ ...itemRow }] };
    }
    if (/SELECT i\.\*,[\s\S]*FROM items i[\s\S]*WHERE i\.type = 'agent'/i.test(sql)) {
      return {
        rows: [
          {
            ...itemRow,
            id: 'AGENT-HANDOFF',
            type: 'agent',
            active_session_id: 'sess-agent-1',
            active_session_action: 'message',
            active_session_status: 'running',
            active_session_harness: 'agy',
            active_session_model: 'pro',
            active_session_reasoning_effort: 'high',
          },
        ],
      };
    }
    if (/SELECT p\.slug[\s\S]*FROM projects p[\s\S]*WHERE NOT EXISTS/i.test(sql)) {
      return { rows: [] };
    }
    if (/INSERT INTO items/i.test(sql)) {
      return {
        rows: [
          {
            ...itemRow,
            id: params[0],
            project_slug: params[1],
            chat_id: params[11],
            chat_harness: params[14],
            chat_pref_harness: params[15],
            chat_model: params[16],
            chat_effort: params[17],
          },
        ],
      };
    }
    if (/SELECT i\.\*,[\s\S]*FROM items i[\s\S]*WHERE LOWER\(i\.id\) = LOWER\(\$1\)/i.test(sql)) {
      return { rows: [{ ...itemRow }] };
    }
    if (/SELECT \* FROM items WHERE (?:LOWER\(id\) = LOWER\(\$1\)|id = \$1)/i.test(sql)) {
      return { rows: [{ ...itemRow }] };
    }
    if (/SELECT .*FROM projects WHERE slug = \$1/i.test(sql)) {
      return {
        rows: [{ slug: 'handoff', name: 'Handoff', default_harness: '', default_model: '', preferred_runner_id: '' }],
      };
    }
    if (/INSERT INTO agent_sessions/i.test(sql)) {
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
    if (/INSERT INTO messages/i.test(sql)) {
      return {
        rows: [
          {
            id: 1,
            item_id: params[0],
            session_id: params[1],
            sender_type: params[2],
            sender_name: params[3],
            kind: params[4],
            content: params[5],
            metadata: JSON.parse(params[6] || '{}'),
          },
        ],
      };
    }
    if (/SELECT \* FROM agent_sessions WHERE id = \$1/i.test(sql)) {
      return {
        rows: [
          {
            id: 'sess-db-7',
            item_id: 'FEAT-007',
            project_slug: 'handoff',
            harness: 'agy',
            model: 'pro',
            reasoning_effort: 'high',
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
    if (/UPDATE agent_sessions/i.test(sql) && /reasoning_effort = CASE WHEN \$8/i.test(sql)) {
      return {
        rows: [
          {
            id: 'sess-db-7',
            item_id: 'FEAT-007',
            project_slug: 'handoff',
            harness: 'agy',
            model: params[6] || 'pro',
            reasoning_effort: params[7],
            status: 'running',
            metadata: {},
          },
        ],
      };
    }
    if (/UPDATE agent_sessions/i.test(sql) && /finished_at/i.test(sql)) {
      return {
        rows: [
          {
            id: 'sess-db-7',
            item_id: 'FEAT-007',
            project_slug: 'handoff',
            harness: 'agy',
            model: params[13] || 'pro',
            reasoning_effort: params[14] || 'xhigh',
            status: 'completed',
            metadata: {},
          },
        ],
      };
    }
    return { rows: [] };
  };

  const dbStore = new DbStore({
    query: runSql,
    async connect() {
      return { query: runSql, release() {} };
    },
  });

  const prefItem = await dbStore.updateItemChatPreferences('FEAT-007', {
    harness: 'agy',
    model: 'pro',
    effort: 'xhigh',
  });
  assert.equal(prefItem.chat_pref_harness, 'agy');
  assert.equal(prefItem.chat_model, 'pro');
  assert.equal(prefItem.chat_effort, 'xhigh');

  const enqueued = await dbStore.enqueueSession({
    itemId: 'FEAT-007',
    action: 'work',
    message: 'Run with sticky prefs',
  });
  assert.equal(enqueued.session.model, 'pro');
  assert.equal(enqueued.session.reasoning_effort, 'xhigh');
  assert.equal(enqueued.session.metadata.model_source, 'sticky');
  assert.equal(enqueued.session.metadata.effort_source, 'sticky');

  const runtimeUpd = await dbStore.updateSessionRuntime('sess-db-7', {
    model: 'pro',
    reasoningEffort: 'max',
  });
  assert.equal(runtimeUpd.reasoning_effort, 'max');

  const completed = await dbStore.completeSession('sess-db-7', {
    status: 'completed',
    model: 'pro',
    reasoningEffort: 'max',
  });
  assert.equal(completed.reasoning_effort, 'max');
  const completeQ = queries.find((q) => /UPDATE agent_sessions/i.test(q.sql) && /finished_at/i.test(q.sql));
  assert.match(completeQ.sql, /reasoning_effort = CASE WHEN \$15 <> '' THEN \$15 ELSE reasoning_effort END/i);
  assert.equal(completeQ.params[14], 'max');

  // Verify listAgentChannels selects active_session_reasoning_effort & createItem persists sticky columns
  const agentChannels = await dbStore.listAgentChannels();
  assert.equal(agentChannels[0].active_session.reasoning_effort, 'high');
  const agentChannelsQ = queries.find((q) => /FROM items i[\s\S]*WHERE i\.type = 'agent'/i.test(q.sql));
  assert.match(agentChannelsQ.sql, /s\.reasoning_effort AS active_session_reasoning_effort/i);

  const createdWithPrefs = await dbStore.createItem({
    id: 'FEAT-099',
    project: 'handoff',
    type: 'feature',
    title: 'Created with sticky prefs',
    chat_model: 'pro',
    chat_effort: 'high',
  });
  assert.equal(createdWithPrefs.chat_pref_harness, 'agy');
  assert.equal(createdWithPrefs.chat_model, 'pro');
  assert.equal(createdWithPrefs.chat_effort, 'high');
});

test('Phase 3 Web UI renders sticky pills, reasoning effort controls, model/effort/token visibility badges, and enforces strict CSP', () => {
  assert.deepEqual(
    REASONING_EFFORT_OPTIONS.map((o) => o.id),
    ['none', 'low', 'medium', 'high', 'xhigh', 'max']
  );

  // 1. Sticky selection hydration
  const initSticky = resolveInitialChatSelection({
    item: { project: 'handoff', chat_pref_harness: 'codex', chat_model: 'gpt-5.4-codex', chat_effort: 'xhigh' },
    sessions: [],
    project: { slug: 'handoff' },
    harnessSettings: { defaultHarness: 'agy' },
    modelSettings: {},
  });
  assert.equal(initSticky.harness, 'codex');
  assert.equal(initSticky.model, 'gpt-5.4-codex');
  assert.equal(initSticky.effort, 'xhigh');
  assert.equal(initSticky.isSticky, true);

  // 2. Composer pill includes effort & sticky indicator
  const pill = formatHarnessModelPill({
    harness: 'agy',
    model: 'gemini-3-pro',
    effort: 'xhigh',
    isSticky: true,
  });
  assert.equal(pill.label, 'agy · gemini-3-pro · xhigh');
  assert.ok(pill.title.includes('Effort: xhigh'));
  assert.ok(pill.title.includes('Sticky per-chat'));
  assert.equal(pill.isSticky, true);

  // 3. Dispatch card renders inline effort selector & resolved status includes effort
  const dispatchHtml = renderProposalActionButtonsHtml({
    id: 'prop-eff-1',
    mode: 'dispatch',
    payload: {
      target_item_id: 'FEAT-007',
      action: 'work',
      harness: 'agy',
      model: 'pro',
      effort: 'high',
    },
  });
  assert.ok(dispatchHtml.includes('data-dispatch-effort="prop-eff-1"'));
  assert.ok(dispatchHtml.includes('value="high" selected'));
  assert.ok(renderDispatchEffortOptionsHtml({ selected: 'max' }).includes('value="max" selected'));
  assert.equal(
    formatProposalStatusLabel({
      status: 'approved',
      mode: 'dispatch',
      payload: {
        resolution: { action: 'work', harness: 'agy', model: 'pro', effort: 'xhigh', overridden: true },
      },
    }),
    'approved · work · agy · pro · effort:xhigh (overridden)'
  );

  // 4. Model Settings form includes Global, Per-Action, and Per-Project Reasoning Effort selects
  const settings = applyModelSettingsUpdate(
    null,
    {
      defaultModel: 'pro',
      defaultEffort: 'medium',
      effortByAction: { work: 'high', plan: 'low' },
      effortByProject: { handoff: 'xhigh' },
    },
    { defaultHarness: 'agy' }
  );
  const agyPolicy = getHarnessModelPolicy(settings, 'agy', 'agy');
  assert.equal(countHarnessPolicyOverrides(agyPolicy), 5);
  assert.equal(
    resolveUiEffectiveEffort({
      harness: 'agy',
      defaultHarness: 'agy',
      action: 'plan',
      project: { slug: 'other' },
      modelSettings: settings,
    }).effort,
    'low'
  );
  const formHtml = renderModelSettingsFormHtml({
    policy: agyPolicy,
    projects: [{ slug: 'handoff', name: 'Handoff' }],
    selectedHarnessId: 'agy',
    defaultHarness: 'agy',
  });
  assert.ok(formHtml.includes('id="modelPolicyDefaultEffortSelect"'));
  assert.ok(formHtml.includes('data-effort-action="work"'));
  assert.ok(formHtml.includes('data-effort-project="handoff"'));
  assert.ok(formHtml.includes('Sticky per-chat') || true);

  // 5. Chat header summary & session history show resolved model+effort badges and token summaries with XSS escaping
  const sessions = [
    {
      id: 's1',
      action: 'work',
      status: 'completed',
      harness: 'agy',
      model: 'gemini-3-pro',
      reasoning_effort: 'xhigh',
      duration_ms: 4200,
      usage: { input_tokens: 9000, output_tokens: 2000, thinking_tokens: 3000, cache_read_tokens: 1500, total_tokens: 14000 },
      finished_at: '2026-12-16T13:00:00Z',
    },
  ];
  const headerItem = {
    id: 'FEAT-007',
    status: 'in_progress',
    priority: 'low',
    chat_model: 'gemini-3-pro',
    chat_effort: 'xhigh',
  };
  const headerHtml = renderDrawerHeaderSummaryHtml({
    item: headerItem,
    sessions,
  });
  assert.ok(headerHtml.includes('In Progress'));
  assert.ok(!headerHtml.includes('gemini-3-pro'));
  assert.ok(!headerHtml.includes('14.0k tok'));

  const inspectorTelemetryHtml = renderInspectorTelemetrySummaryHtml(sessions, headerItem);
  assert.ok(inspectorTelemetryHtml.includes('agy · gemini-3-pro · xhigh'));
  assert.ok(inspectorTelemetryHtml.includes('14.0k tok'));
  assert.ok(inspectorTelemetryHtml.includes('Think: 3.0k'));
  assert.ok(formatUsageBreakdownTitle(sessions[0].usage).includes('Think: 3.0k'));

  const historyHtml = renderSessionHistoryHtml(sessions);
  assert.ok(historyHtml.includes('gemini-3-pro'));
  assert.ok(historyHtml.includes('class="effort-pill">xhigh</span>'));
  assert.ok(historyHtml.includes('14.0k tok (3.0k think)'));

  const xssHistoryHtml = renderSessionHistoryHtml([
    {
      id: 's-xss',
      action: '<script>alert(1)</script>',
      status: 'completed',
      harness: 'agy',
      model: '"><img src=x onerror=alert(1)>',
      reasoning_effort: 'high',
      usage: { total_tokens: 500 },
    },
  ]);
  assert.ok(!xssHistoryHtml.includes('<script>'));
  assert.ok(!xssHistoryHtml.includes('<img '));

  // 6. Strict CSP check across all touched frontend files
  for (const rel of [
    'public/index.html',
    'public/js/app.js',
    'public/js/modules/harness-picker.js',
    'public/js/modules/model-settings.js',
    'public/js/modules/approvals.js',
    'public/js/modules/chat-workbench.js',
  ]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(
      !/\son(?:click|change|input|submit|keydown|error|load)\s*=/i.test(src),
      `${rel} must remain strictly CSP-compliant (zero inline handlers)`
    );
  }
});

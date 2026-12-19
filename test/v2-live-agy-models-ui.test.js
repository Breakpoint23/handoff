import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGY_DEFAULT_MODELS,
  AGY_DEFAULT_SUPPORTED_EFFORTS,
  AgyAdapter,
  createDefaultHarnessRegistry,
  normalizeModelEntry,
  parseAgyModelsOutput,
  probeAgyModels,
  getModelCachePath,
  readAcpModelCache,
  mergeAcpDiscoveredIntoCache,
  applyCachedAcpModelsToDetection,
} from '../src/core/harnesses/index.js';
import { buildHarnessCatalog } from '../src/core/harnesses/catalog.js';
import { extractRunnerModelDefaults, applyModelSettingsUpdate } from '../src/core/model-policy.js';
import { extractAcpDiscoveredConfig, spawnAcpAgent } from '../src/core/acp-client.js';
import { startRunnerLoop } from '../src/core/runner.js';
import {
  FALLBACK_HARNESSES,
  getModelCapabilityHint,
  formatModelOptionLabel,
  getSelectedModelCapabilityNote,
  getSupportedEffortsForHarness,
  renderEffortPillsHtml,
  getVisibleHarnessesForPicker,
  renderDispatchModelOptionsHtml,
} from '../public/js/modules/harness-picker.js';
import {
  getHarnessModelPolicy,
  countActionPolicyOverrides,
  countProjectPolicyOverrides,
  renderRunnerDefaultsBannerHtml,
  renderModelSettingsFormHtml,
  renderModelOptionsHtml,
} from '../public/js/modules/model-settings.js';
import { buildChatRunnerRoutingInfo } from '../public/js/modules/multi-runner-ui.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const EXPECTED_AGY_SLUGS = [
  'gemini-4-neon',
  'gemini-4-carbon',
  'gemini-helium',
  'gemini-4-hydrogen',
  'gemini-pro-orchestrator-neon',
  'gemini-pro-orchestrator',
  'claude-opus-5-5',
  'claude-sonnet-5-5',
];

test('FEAT-035: Antigravity default models and per-harness supportedEfforts propagate across adapters, catalog, and UI fallback', () => {
  assert.deepEqual(
    AGY_DEFAULT_MODELS.map((m) => m.id),
    EXPECTED_AGY_SLUGS
  );
  assert.deepEqual(AGY_DEFAULT_SUPPORTED_EFFORTS, ['low', 'medium', 'high', 'xhigh']);

  const uiAgy = FALLBACK_HARNESSES.find((h) => h.id === 'agy');
  assert.ok(uiAgy);
  assert.deepEqual(
    uiAgy.models.map((m) => m.id),
    EXPECTED_AGY_SLUGS
  );
  assert.equal(uiAgy.defaultModel, 'gemini-4-neon');
  assert.equal(uiAgy.fastModel, 'gemini-helium');
  assert.deepEqual(uiAgy.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);

  const registry = createDefaultHarnessRegistry();
  const staticCatalog = registry.getStaticCatalog();
  const agyStatic = staticCatalog.find((h) => h.id === 'agy');
  const codexStatic = staticCatalog.find((h) => h.id === 'codex');
  const claudeStatic = staticCatalog.find((h) => h.id === 'claude');
  assert.deepEqual(agyStatic.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(codexStatic.supportedEfforts, ['none', 'low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(claudeStatic.supportedEfforts, ['low', 'medium', 'high', 'max']);

  const built = buildHarnessCatalog([
    {
      id: 'runner-1',
      is_online: true,
      capabilities: {
        harnesses: [
          {
            id: 'agy',
            name: 'Antigravity (agy)',
            installed: true,
            authenticated: true,
            defaultModel: 'gemini-4-carbon',
            modelDiscoverySource: 'acp',
            supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
            models: [
              { id: 'gemini-4-carbon', name: 'Gemini Carbon', isDefault: true },
              { id: 'gemini-helium', name: 'Gemini Helium', isFast: true },
            ],
          },
        ],
      },
    },
  ]);
  const agyCat = built.harnesses.find((h) => h.id === 'agy');
  assert.equal(agyCat.defaultModel, 'gemini-4-carbon');
  assert.equal(agyCat.modelDiscoverySource, 'acp');
  assert.deepEqual(agyCat.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);

  const defaults = extractRunnerModelDefaults(built);
  assert.deepEqual(defaults.agy.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(defaults.agy.modelDiscoverySource, 'acp');
});

test('FEAT-035: extractAcpDiscoveredConfig & spawnAcpAgent passively capture models and thought_level with zero dummy sessions', async () => {
  // Unit test grouped + flat configOptions extraction
  const parsed = extractAcpDiscoveredConfig(
    {
      sessionId: 'sess-live-1',
      configOptions: [
        {
          id: 'model',
          category: 'model',
          currentValue: 'gemini-4-neon',
          options: [
            {
              group: 'Gemini',
              options: [
                { value: 'gemini-4-neon', name: 'Gemini Neon' },
                { value: 'gemini-4-carbon', name: 'Gemini Carbon' },
                { value: 'gemini-helium', name: 'Gemini Helium' },
              ],
            },
            {
              group: 'Claude',
              options: [{ value: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
            },
          ],
        },
        {
          id: 'thought_level',
          category: 'thought_level',
          currentValue: 'high',
          options: [
            { value: 'low', name: 'Low' },
            { value: 'medium', name: 'Medium' },
            { value: 'high', name: 'High' },
            { value: 'extra_high', name: 'Extra High' },
          ],
        },
      ],
    },
    { harness: 'agy' }
  );
  assert.ok(parsed);
  assert.equal(parsed.defaultModel, 'gemini-4-neon');
  assert.equal(parsed.defaultEffort, 'high');
  assert.deepEqual(parsed.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(
    parsed.models.map((m) => m.id),
    ['gemini-4-neon', 'gemini-4-carbon', 'gemini-helium', 'claude-opus-5-5']
  );
  assert.equal(parsed.models[0].isDefault, true);
  assert.equal(parsed.models[0].hint, 'Flagship balanced');
  assert.equal(parsed.models[1].hint, 'Deep reasoning');
  assert.equal(parsed.models[2].isFast, true);

  // Live spawnAcpAgent test: session/resume captures configOptions with ZERO session/new calls
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-feat035-acp-'));
  const mockAcp = path.join(tmpDir, 'mock-acp.mjs');
  const methodCountsPath = path.join(tmpDir, 'methods.json');
  fs.writeFileSync(
    mockAcp,
    `
import fs from 'node:fs';
import readline from 'node:readline';
const counts = {};
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  counts[msg.method] = (counts[msg.method] || 0) + 1;
  fs.writeFileSync(${JSON.stringify(methodCountsPath)}, JSON.stringify(counts));
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } },
    });
  } else if (msg.method === 'session/resume') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: msg.params.sessionId,
        configOptions: [
          {
            id: 'model',
            category: 'model',
            currentValue: 'gemini-4-carbon',
            options: [
              { value: 'gemini-4-neon', name: 'Gemini Neon' },
              { value: 'gemini-4-carbon', name: 'Gemini Carbon' },
              { value: 'gemini-helium', name: 'Gemini Helium' },
            ],
          },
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
    });
  } else if (msg.method === 'session/prompt') {
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: msg.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Resumed ok' } },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
  }
});
`,
    'utf8'
  );

  try {
    const capturedCallbacks = [];
    const res = await spawnAcpAgent({
      harness: 'agy',
      command: process.execPath,
      args: [mockAcp],
      cwd: tmpDir,
      logFile: path.join(tmpDir, 'acp.log'),
      prompt: 'Check status',
      resumeSessionId: 'existing-sess-42',
      onDiscoveredConfig: (cfg) => capturedCallbacks.push(cfg),
    });
    assert.equal(res.ok, true);
    assert.equal(capturedCallbacks.length, 1);
    assert.equal(capturedCallbacks[0].defaultModel, 'gemini-4-carbon');
    assert.deepEqual(capturedCallbacks[0].supportedEfforts, ['low', 'medium', 'high', 'xhigh']);
    assert.ok(res.discoveredConfig);
    assert.equal(res.discoveredConfig.models.length, 3);

    const methodCounts = JSON.parse(fs.readFileSync(methodCountsPath, 'utf8'));
    assert.equal(methodCounts['session/resume'], 1);
    assert.equal(methodCounts['session/new'] || 0, 0, 'Must never spawn dummy session/new calls');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-035: Runner persists passive ACP models to .handoff-logs/model-cache.json, triggers heartbeat, and retains cache on restart without dummy sessions', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Handoff', slug: 'handoff', defaultBranch: 'v2' });
  const item = await store.createItem({
    project: 'handoff',
    type: 'feature',
    title: 'Passive ACP model discovery',
  });
  await store.enqueueSession({
    itemId: item.id,
    action: 'message',
    harness: 'agy',
    model: '',
    message: 'Run a real turn',
  });

  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: 'tok-feat035',
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-feat035-runner-'));
  const logsDir = path.join(tmpDir, '.handoff-logs');

  try {
    // 1. First runner loop executes 1 real turn and passively captures ACP configOptions
    let acpInvocations = 0;
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerId: 'runner-acp-cache',
        runnerName: 'ACP Cache Runner',
        runnerToken: 'tok-feat035',
        projectPaths: { handoff: tmpDir },
      },
      once: true,
      logsDir,
      detectHarnessesFn: async () => ({
        defaultHarness: 'agy',
        defaultModel: 'gemini-4-neon',
        installedIds: ['agy'],
        harnesses: [
          {
            id: 'agy',
            name: 'Antigravity (agy)',
            installed: true,
            authenticated: true,
            defaultTransport: 'acp',
            defaultModel: 'gemini-4-neon',
            fastModel: 'gemini-helium',
            supportedEfforts: ['low', 'medium', 'high'],
            modelDiscoverySource: 'static',
            models: [{ id: 'gemini-4-neon', name: 'Gemini Neon', isDefault: true }],
          },
        ],
      }),
      discoverReposFn: async () => ({ roots: [tmpDir], repos: [], scannedAt: new Date().toISOString() }),
      probeQuotasFn: async () => ({ checkedAt: new Date().toISOString(), harnesses: {} }),
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      acpSpawnFn: async ({ onDiscoveredConfig, onEvents }) => {
        acpInvocations += 1;
        onDiscoveredConfig?.({
          harness: 'agy',
          defaultModel: 'gemini-4-carbon',
          defaultEffort: 'high',
          supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
          models: [
            { id: 'gemini-4-carbon', name: 'Gemini Carbon', isDefault: true },
            { id: 'gemini-4-neon', name: 'Gemini Neon' },
            { id: 'gemini-helium', name: 'Gemini Helium', isFast: true },
            { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          ],
        });
        onEvents?.([{ type: 'model_resolved', model: 'gemini-4-carbon', effort: 'high' }]);
        return {
          ok: true,
          code: 0,
          harness: 'agy',
          model: 'gemini-4-carbon',
          reasoningEffort: 'high',
          externalSessionId: 'agy-live-1',
          response: 'Turn completed.',
          numTurns: 1,
          durationMs: 250,
        };
      },
      logger: { log() {}, error() {} },
    });

    assert.equal(acpInvocations, 1);

    // Cache file persisted to .handoff-logs/model-cache.json
    const cachePath = getModelCachePath(logsDir);
    assert.equal(fs.existsSync(cachePath), true);
    const cached = readAcpModelCache(cachePath);
    assert.equal(cached.harnesses.agy.defaultModel, 'gemini-4-carbon');
    assert.deepEqual(cached.harnesses.agy.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);
    assert.equal(cached.harnesses.agy.models.length, 4);

    // Immediate heartbeat updated server catalog with live ACP models & supportedEfforts
    const res1 = await (await fetch(`${baseUrl}/api/harnesses`)).json();
    const agy1 = res1.harnesses.find((h) => h.id === 'agy');
    assert.equal(agy1.modelDiscoverySource, 'acp');
    assert.equal(agy1.defaultModel, 'gemini-4-carbon');
    assert.deepEqual(agy1.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);
    assert.ok(agy1.models.some((m) => m.id === 'claude-opus-5-5' && m.hint === 'Deep reasoning'));

    // 2. Simulate runner restart with NO queued sessions: retains cached live models with ZERO ACP calls!
    let restartAcpInvocations = 0;
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerId: 'runner-acp-cache',
        runnerName: 'ACP Cache Runner',
        runnerToken: 'tok-feat035',
        projectPaths: { handoff: tmpDir },
      },
      once: true,
      logsDir,
      detectHarnessesFn: async () => ({
        defaultHarness: 'agy',
        defaultModel: 'gemini-4-neon',
        installedIds: ['agy'],
        harnesses: [
          {
            id: 'agy',
            name: 'Antigravity (agy)',
            installed: true,
            authenticated: true,
            defaultTransport: 'acp',
            defaultModel: 'gemini-4-neon',
            fastModel: 'gemini-helium',
            supportedEfforts: ['low', 'medium', 'high'],
            modelDiscoverySource: 'static',
            models: [{ id: 'gemini-4-neon', name: 'Gemini Neon', isDefault: true }],
          },
        ],
      }),
      discoverReposFn: async () => ({ roots: [tmpDir], repos: [], scannedAt: new Date().toISOString() }),
      probeQuotasFn: async () => ({ checkedAt: new Date().toISOString(), harnesses: {} }),
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      acpSpawnFn: async () => {
        restartAcpInvocations += 1;
        throw new Error('Must not spawn dummy ACP sessions on restart');
      },
      logger: { log() {}, error() {} },
    });

    assert.equal(restartAcpInvocations, 0, 'Restart must retain cached ACP models with zero dummy sessions');
    const res2 = await (await fetch(`${baseUrl}/api/harnesses`)).json();
    const agy2 = res2.harnesses.find((h) => h.id === 'agy');
    assert.equal(agy2.modelDiscoverySource, 'acp');
    assert.equal(agy2.defaultModel, 'gemini-4-carbon');
    assert.equal(agy2.models.length, 4);

    // AgyAdapter.detect also reads cached ACP models when CLI `agy models` fails
    const adapterDetected = await new AgyAdapter().detect({
      modelCachePath: cachePath,
      execFn: async (_cmd, args) => {
        if (args[0] === '--version') return { ok: true, stdout: 'agy 1.2.0', stderr: '' };
        return { ok: false, stdout: '', stderr: 'unknown subcommand models' };
      },
    });
    assert.equal(adapterDetected.modelDiscoverySource, 'acp');
    assert.equal(adapterDetected.defaultModel, 'gemini-4-carbon');
    assert.deepEqual(adapterDetected.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);

    // Direct helper sanity check for mergeAcpDiscoveredIntoCache & applyCachedAcpModelsToDetection
    const merged = mergeAcpDiscoveredIntoCache(cachePath, 'opencode', {
      defaultModel: 'google/gemini-2.5-pro',
      supportedEfforts: ['low', 'high'],
      models: [{ id: 'google/gemini-2.5-pro', name: 'Gemini 2.5 Pro' }],
    });
    assert.equal(merged.defaultModel, 'google/gemini-2.5-pro');
    const overlaid = applyCachedAcpModelsToDetection(
      { defaultHarness: 'opencode', harnesses: [{ id: 'opencode', models: [] }] },
      readAcpModelCache(cachePath)
    );
    assert.equal(overlaid.changed, true);
    assert.deepEqual(overlaid.detection.harnesses[0].supportedEfforts, ['low', 'high']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((r) => server.close(r));
  }
});

test('FEAT-035: Capability hints attach crisp 2-3 word hints without duplicate raw slugs across all harnesses', () => {
  const cases = [
    ['gemini-4-carbon', 'Gemini Carbon', 'Deep reasoning'],
    ['gemini-4-neon', 'Gemini Neon', 'Flagship balanced'],
    ['gemini-helium', 'Gemini Helium', 'Fast workhorse'],
    ['gemini-4-hydrogen', 'Gemini Hydrogen', 'Fast light'],
    ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)', 'Planner + executor'],
    ['gemini-pro-orchestrator', 'Orchestrator (Carbon)', 'Planner + executor'],
    ['claude-opus-5-5', 'Claude Opus 5.5', 'Deep reasoning'],
    ['claude-sonnet-5-5', 'Claude Sonnet 5.5', 'Balanced coding'],
    ['gpt-5.3-codex', 'GPT-5.3 Codex', 'Heavy coding'],
    ['google/gemini-2.5-flash', 'Gemini 2.5 Flash (Google)', 'Fast workhorse'],
    ['claude-haiku-4-5', 'Claude Haiku 4.5', 'Fast light'],
  ];

  for (const [id, name, expectedHint] of cases) {
    const serverNorm = normalizeModelEntry({ id, name });
    assert.equal(serverNorm.hint, expectedHint, `Server hint mismatch for ${id}`);
    assert.ok(serverNorm.description, `Server description missing for ${id}`);

    const uiHint = getModelCapabilityHint({ id, name });
    assert.equal(uiHint.hint, expectedHint, `UI hint mismatch for ${id}`);

    const label = formatModelOptionLabel({ id, name });
    assert.ok(label.includes(expectedHint), `Option label for ${id} should include hint: ${label}`);
    assert.ok(!label.includes(`(${id})`), `Option label for ${id} must not append duplicate raw slug: ${label}`);
  }

  // Strip duplicate raw slug even when upstream returns "Gemini Neon (gemini-4-neon)"
  assert.equal(
    formatModelOptionLabel({ id: 'gemini-4-neon', name: 'Gemini Neon (gemini-4-neon)' }),
    'Gemini Neon — Flagship balanced'
  );

  // Dispatch & Model Settings option HTML have clean hints and zero raw slug suffixes
  const dispHtml = renderDispatchModelOptionsHtml(null, 'agy', { selected: 'gemini-4-carbon' });
  assert.ok(dispHtml.includes('Gemini Carbon — Deep reasoning'));
  assert.ok(!dispHtml.includes('(gemini-4-carbon)'));

  const policyOptsHtml = renderModelOptionsHtml(FALLBACK_HARNESSES[0].models, { selected: 'gemini-4-neon' });
  assert.ok(policyOptsHtml.includes('Gemini Neon — Flagship balanced'));
  assert.ok(!policyOptsHtml.includes('(gemini-4-neon)'));

  // 1-line capability note for selected model and Auto mode
  const explicitNote = getSelectedModelCapabilityNote({
    harnessesCatalog: null,
    harnessId: 'agy',
    selectedModelId: 'gemini-4-carbon',
  });
  assert.match(explicitNote, /Deep reasoning/i);
  assert.ok(!explicitNote.includes('\n'));

  const autoNote = getSelectedModelCapabilityNote({
    harnessesCatalog: null,
    harnessId: 'agy',
    selectedModelId: '',
    autoModelId: 'gemini-4-neon',
  });
  assert.match(autoNote, /Gemini Neon ·/);
});

test('FEAT-035: Minimalist Composer Popover & Model Policy UI enforce Effort pills, hidden uninstalled/single-runner, 1-line banner, collapsed accordions, and strict CSP', () => {
  // 1. Inline Effort pills scoped per harness
  assert.deepEqual(getSupportedEffortsForHarness(null, 'agy'), ['low', 'medium', 'high', 'xhigh']);
  const agyPillsHtml = renderEffortPillsHtml({
    supportedEfforts: getSupportedEffortsForHarness(null, 'agy'),
    selected: 'xhigh',
    defaultEffort: 'medium',
  });
  assert.ok(agyPillsHtml.includes('>Auto<'));
  assert.ok(agyPillsHtml.includes('>Low<'));
  assert.ok(agyPillsHtml.includes('>Med<'));
  assert.ok(agyPillsHtml.includes('>High<'));
  assert.ok(agyPillsHtml.includes('>Extra<'));
  assert.ok(!agyPillsHtml.includes('>None<'));
  assert.ok(!agyPillsHtml.includes('>Max<'));
  assert.ok(agyPillsHtml.includes('data-chat-effort="xhigh" role="radio" aria-checked="true"'));
  assert.ok(!/\son[a-z]+\s*=/i.test(agyPillsHtml));

  const claudePillsHtml = renderEffortPillsHtml({
    supportedEfforts: getSupportedEffortsForHarness(null, 'claude'),
    selected: '',
  });
  assert.ok(claudePillsHtml.includes('>Max<'));
  assert.ok(!claudePillsHtml.includes('>Extra<'));

  // 2. Hide uninstalled harnesses when >=1 is installed; preserve selected harness; fallback when 0 installed
  const mixedCatalog = {
    defaultHarness: 'agy',
    harnesses: [
      { id: 'agy', name: 'Antigravity (agy)', installed: true, authenticated: true },
      { id: 'codex', name: 'Codex CLI', installed: true, authenticated: true },
      { id: 'claude', name: 'Claude Code', installed: false, authenticated: false },
      { id: 'gemini', name: 'Gemini CLI', installed: false, authenticated: false },
    ],
  };
  assert.deepEqual(
    getVisibleHarnessesForPicker(mixedCatalog, { selected: 'agy', hideUninstalled: true }).map((h) => h.id),
    ['agy', 'codex']
  );
  assert.deepEqual(
    getVisibleHarnessesForPicker(mixedCatalog, { selected: 'claude', hideUninstalled: true }).map((h) => h.id),
    ['agy', 'codex', 'claude']
  );
  assert.equal(
    getVisibleHarnessesForPicker({ harnesses: FALLBACK_HARNESSES }, { hideUninstalled: true }).length,
    FALLBACK_HARNESSES.length
  );

  // 3. Hide single-runner selector (even when project has preferred_runner_id)
  const singleRunner = [{ id: 'vps-1', name: 'VPS', is_online: true, capabilities: { projects: ['handoff'] } }];
  assert.equal(
    buildChatRunnerRoutingInfo({
      project: { slug: 'handoff', preferred_runner_id: 'vps-1' },
      runners: singleRunner,
    }).showSelector,
    false
  );
  assert.equal(
    buildChatRunnerRoutingInfo({
      project: { slug: 'handoff' },
      runners: [...singleRunner, { id: 'vps-2', name: 'Laptop', is_online: true, capabilities: { projects: ['handoff'] } }],
    }).showSelector,
    true
  );

  // 4. Model Policy modal: 1-line banner + collapsed Per-Action & Per-Project accordions with count badges
  const settings = applyModelSettingsUpdate(
    null,
    {
      defaultModel: 'gemini-4-neon',
      byAction: { plan: 'gemini-helium', work: 'gemini-4-carbon' },
      effortByAction: { work: 'high' },
      byProject: { handoff: 'gemini-4-carbon' },
      researchModel: 'gemini-helium',
      reviewModel: 'gemini-4-neon',
    },
    { defaultHarness: 'agy' }
  );
  const agyPolicy = getHarnessModelPolicy(settings, 'agy', 'agy');
  assert.equal(countActionPolicyOverrides(agyPolicy), 3);
  assert.equal(countProjectPolicyOverrides(agyPolicy), 1);

  const bannerHtml = renderRunnerDefaultsBannerHtml(
    {
      defaultHarness: 'agy',
      harnesses: [
        {
          id: 'agy',
          name: 'Antigravity (agy)',
          installed: true,
          defaultModel: 'gemini-4-neon',
          modelDiscoverySource: 'acp',
          availableRunners: ['vps-1'],
          models: FALLBACK_HARNESSES[0].models,
        },
      ],
    },
    'agy',
    'agy'
  );
  assert.ok(bannerHtml.includes('model-banner-inline'));
  assert.ok(bannerHtml.includes('live ACP'));
  assert.ok(!bannerHtml.includes('model-banner-grid'));

  const formHtml = renderModelSettingsFormHtml({
    policy: agyPolicy,
    projects: [{ slug: 'handoff', name: 'Handoff' }],
    selectedHarnessId: 'agy',
    defaultHarness: 'agy',
  });
  // Global Default and Orchestrator Sub-Agents expanded by default
  assert.ok(formHtml.includes('Global Default'));
  assert.ok(formHtml.includes('Orchestrator Sub-Agents'));
  // Per-Action and Per-Project tucked into collapsed <details> accordions with count badges
  assert.ok(formHtml.includes('<details class="sec-card model-accordion" data-model-accordion="actions">'));
  assert.ok(formHtml.includes('<details class="sec-card model-accordion" data-model-accordion="projects">'));
  assert.ok(formHtml.includes('data-accordion-badge="actions">3<'));
  assert.ok(formHtml.includes('data-accordion-badge="projects">1<'));

  // Honors expandedAccordions when user expands an accordion
  const expandedHtml = renderModelSettingsFormHtml({
    policy: agyPolicy,
    projects: [{ slug: 'handoff', name: 'Handoff' }],
    selectedHarnessId: 'agy',
    defaultHarness: 'agy',
    expandedAccordions: new Set(['actions']),
  });
  assert.ok(expandedHtml.includes('<details class="sec-card model-accordion" data-model-accordion="actions" open>'));
  assert.ok(expandedHtml.includes('<details class="sec-card model-accordion" data-model-accordion="projects">'));

  // 5. public/index.html & touched frontend modules enforce strict CSP and minimalist composer structure
  const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'public', 'index.html'), 'utf8');
  assert.ok(indexHtml.includes('id="chatEffortPills"'));
  assert.ok(!indexHtml.includes('id="chatEffortSelect"'));
  assert.ok(indexHtml.includes('id="chatModelCapabilityNote"'));
  assert.ok(indexHtml.includes('id="chatPopoverFootMeta"'));

  for (const rel of [
    'public/index.html',
    'public/js/app.js',
    'public/js/modules/harness-picker.js',
    'public/js/modules/model-settings.js',
    'public/js/modules/approvals.js',
    'public/js/modules/multi-runner-ui.js',
  ]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(
      !/\son(?:click|change|input|submit|keydown|error|load)\s*=/i.test(src),
      `${rel} must remain strictly CSP-compliant (zero inline handlers)`
    );
  }
});

test('FEAT-035 regression: stale static runner never downgrades server catalog, and real agy models spinner/effort output collapses cleanly', async () => {
  // 1. Stale un-restarted runner sending legacy static models (pro/flash/flash_lite) must NOT overwrite server's 8 Antigravity models
  const staleBuilt = buildHarnessCatalog([
    {
      id: 'old-runner',
      is_online: true,
      capabilities: {
        harnesses: [
          {
            id: 'agy',
            name: 'Antigravity (agy)',
            installed: true,
            authenticated: true,
            fastModel: 'flash',
            // legacy runner omits modelDiscoverySource or sends 'static'
            models: [
              { id: 'pro', name: 'Pro (High)', tier: 'pro' },
              { id: 'flash', name: 'Flash (Fast)', tier: 'fast', isFast: true },
              { id: 'flash_lite', name: 'Flash Lite', tier: 'fast', isFast: true },
            ],
          },
        ],
      },
    },
  ]);
  const staleAgy = staleBuilt.harnesses.find((h) => h.id === 'agy');
  assert.equal(staleAgy.installed, true);
  assert.equal(staleAgy.defaultModel, 'gemini-4-neon');
  assert.equal(staleAgy.fastModel, 'gemini-helium');
  assert.deepEqual(
    staleAgy.models.map((m) => m.id),
    EXPECTED_AGY_SLUGS
  );

  // 2. Real `agy models` stdout with \r spinner frames and 22 effort-suffixed variants collapses into 8 base models + supportedEfforts
  const realAgyStdout = [
    '\r⠋ Fetching available models...\r⠙ Fetching available models...\rgemini-4-neon-high            Gemini Neon (High)',
    'gemini-4-neon-xhigh           Gemini Neon (XHigh)',
    'gemini-4-neon-medium          Gemini Neon (Medium)',
    'gemini-4-neon-low             Gemini Neon (Low)',
    'gemini-4-carbon-medium        Gemini Carbon (Medium)',
    'gemini-4-carbon-high          Gemini Carbon (High)',
    'gemini-4-carbon-low           Gemini Carbon (Low)',
    'gemini-helium-high            Gemini Helium (High)',
    'gemini-helium-xhigh           Gemini Helium (XHigh)',
    'gemini-helium-medium          Gemini Helium (Medium)',
    'gemini-helium-low             Gemini Helium (Low)',
    'gemini-4-hydrogen-high        Gemini Hydrogen (High)',
    'gemini-4-hydrogen-xhigh       Gemini Hydrogen (XHigh)',
    'gemini-4-hydrogen-medium      Gemini Hydrogen (Medium)',
    'gemini-4-hydrogen-low         Gemini Hydrogen (Low)',
    'gemini-pro-orchestrator-neon  Orchestrator (Neon)',
    'gemini-pro-orchestrator       Orchestrator (Carbon)',
    'claude-opus-5-5-low           Claude Opus 5.5 (Low)',
    'claude-opus-5-5-medium        Claude Opus 5.5 (Medium)',
    'claude-opus-5-5-high          Claude Opus 5.5 (High)',
    'claude-sonnet-5-5-low         Claude Sonnet 5.5 (Low)',
    'claude-sonnet-5-5-medium      Claude Sonnet 5.5 (Medium)',
    'claude-sonnet-5-5-high        Claude Sonnet 5.5 (High)',
  ].join('\n');

  const parsed = parseAgyModelsOutput(realAgyStdout);
  assert.deepEqual(
    parsed.models.map((m) => m.id),
    EXPECTED_AGY_SLUGS
  );
  assert.equal(parsed.models[0].name, 'Gemini Neon');
  assert.equal(parsed.models[1].name, 'Gemini Carbon');
  assert.equal(parsed.models[6].name, 'Claude Opus 5.5');
  assert.deepEqual(parsed.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);

  // 3. probeAgyModels prefers cached ACP models over spawning `agy models` CLI
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-feat035-pref-'));
  try {
    const cachePath = getModelCachePath(tmpDir);
    mergeAcpDiscoveredIntoCache(cachePath, 'agy', {
      defaultModel: 'gemini-4-carbon',
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      models: [
        { id: 'gemini-4-neon', name: 'Gemini Neon' },
        { id: 'gemini-4-carbon', name: 'Gemini Carbon', isDefault: true },
      ],
    });
    let cliCalled = false;
    const probed = await probeAgyModels({
      modelCachePath: cachePath,
      installed: true,
      execFn: async () => {
        cliCalled = true;
        return { ok: true, stdout: realAgyStdout };
      },
    });
    assert.equal(cliCalled, false, 'Should use live ACP cache directly without invoking CLI');
    assert.equal(probed.source, 'acp');
    assert.equal(probed.defaultModel, 'gemini-4-carbon');
    assert.deepEqual(probed.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

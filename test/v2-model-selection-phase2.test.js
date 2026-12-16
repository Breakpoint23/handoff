import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MODEL_ACTION_KEYS,
  normalizeModelSettings,
  applyModelSettingsUpdate,
  resolveEffectiveModel,
  resolveOrchestratorSubagentModels,
} from '../src/core/model-policy.js';
import { createDefaultHarnessRegistry } from '../src/core/harnesses/index.js';
import { resolveOrchestrationPipeline } from '../src/core/cross-harness-orchestrator.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { DbStore } from '../src/core/db-store.js';
import {
  MODEL_ACTION_ITEMS,
  getHarnessModelPolicy,
  countHarnessPolicyOverrides,
  resolveUiEffectiveModel,
  renderRunnerDefaultsBannerHtml,
  renderHarnessTabsHtml,
  renderModelSettingsFormHtml,
} from '../public/js/modules/model-settings.js';
import { resolveInitialChatSelection } from '../public/js/modules/harness-picker.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('model-policy normalizes, merges, validates, and resolves 5-tier hierarchy across all harnesses', () => {
  const empty = normalizeModelSettings(null);
  assert.equal(empty.defaultModel, '');
  assert.equal(empty.researchModel, '');
  assert.equal(empty.reviewModel, '');
  assert.deepEqual(Object.keys(empty.byAction), MODEL_ACTION_KEYS);
  assert.deepEqual(empty.byProject, {});
  assert.deepEqual(empty.byHarness, {});

  // Multi-harness update: top-level syncs with defaultHarness (agy), codex stays isolated
  let policy = applyModelSettingsUpdate(
    empty,
    {
      defaultModel: 'gemini-3-pro',
      byAction: {
        message: 'gemini-3-flash',
        plan: 'gemini-3-flash',
        work: 'gemini-3-pro',
        orchestrate: 'pro',
        merge: 'flash',
        agent_chat: 'flash_lite',
      },
      byProject: {
        handoff: 'gemini-3-pro-high',
      },
      researchModel: 'flash_lite',
      reviewModel: 'pro',
    },
    { defaultHarness: 'agy' }
  );

  policy = applyModelSettingsUpdate(
    policy,
    {
      harness: 'codex',
      defaultModel: 'gpt-5.3-codex',
      byAction: { work: 'gpt-5.4-codex', plan: 'gpt-5.1-codex-mini' },
      byProject: { handoff: 'gpt-5.4-codex' },
      researchModel: 'gpt-5.1-codex-mini',
      reviewModel: 'o4-mini',
    },
    { defaultHarness: 'agy' }
  );

  assert.equal(policy.defaultModel, 'gemini-3-pro');
  assert.equal(policy.byHarness.agy.defaultModel, 'gemini-3-pro');
  assert.equal(policy.byHarness.codex.defaultModel, 'gpt-5.3-codex');
  assert.equal(policy.byHarness.codex.researchModel, 'gpt-5.1-codex-mini');
  assert.equal(policy.researchModel, 'flash_lite');
  assert.equal(policy.reviewModel, 'pro');

  // 1. Per-dispatch override beats everything
  const tier1 = resolveEffectiveModel({
    explicitModel: 'custom-override',
    harness: 'agy',
    defaultHarness: 'agy',
    action: 'plan',
    project: { slug: 'handoff', default_model: 'legacy-proj-model' },
    modelSettings: policy,
    runnerDefaultModel: 'runner-def',
  });
  assert.equal(tier1.model, 'custom-override');
  assert.equal(tier1.source, 'dispatch');

  // 2. Per-project override beats per-action & global & legacy project.default_model
  const tier2 = resolveEffectiveModel({
    harness: 'agy',
    defaultHarness: 'agy',
    action: 'plan',
    project: { slug: 'handoff', default_model: 'legacy-proj-model' },
    modelSettings: policy,
    runnerDefaultModel: 'runner-def',
  });
  assert.equal(tier2.model, 'gemini-3-pro-high');
  assert.equal(tier2.source, 'project');

  // Legacy project.default_model fallback when project isn't in model_settings.byProject
  const tier2Legacy = resolveEffectiveModel({
    harness: 'agy',
    defaultHarness: 'agy',
    action: 'plan',
    project: { slug: 'other-proj', default_model: 'legacy-proj-model' },
    modelSettings: policy,
    runnerDefaultModel: 'runner-def',
  });
  assert.equal(tier2Legacy.model, 'legacy-proj-model');
  assert.equal(tier2Legacy.source, 'project');

  // 3. Per-action default beats global default
  const tier3Plan = resolveEffectiveModel({
    harness: 'agy',
    defaultHarness: 'agy',
    action: 'plan',
    project: { slug: 'clean-proj' },
    modelSettings: policy,
    runnerDefaultModel: 'runner-def',
  });
  assert.equal(tier3Plan.model, 'gemini-3-flash');
  assert.equal(tier3Plan.source, 'action');
  assert.equal(tier3Plan.actionKey, 'plan');

  // Agent chat channel resolves `agent_chat` action key
  const tier3Agent = resolveEffectiveModel({
    harness: 'agy',
    defaultHarness: 'agy',
    action: 'message',
    isAgent: true,
    project: { slug: 'clean-proj' },
    modelSettings: policy,
    runnerDefaultModel: 'runner-def',
  });
  assert.equal(tier3Agent.model, 'flash_lite');
  assert.equal(tier3Agent.source, 'action');
  assert.equal(tier3Agent.actionKey, 'agent_chat');

  // 4. Global default beats runner default when action & project are unset
  const tier4Codex = resolveEffectiveModel({
    harness: 'codex',
    defaultHarness: 'agy',
    action: 'merge',
    project: { slug: 'clean-proj' },
    modelSettings: policy,
    runnerDefaultModel: 'runner-codex-def',
  });
  assert.equal(tier4Codex.model, 'gpt-5.3-codex');
  assert.equal(tier4Codex.source, 'global');

  // 5. Runner default when no DB policy applies for that harness (zero cross-harness leakage!)
  const tier5Claude = resolveEffectiveModel({
    harness: 'claude',
    defaultHarness: 'agy',
    action: 'work',
    project: { slug: 'handoff', default_harness: 'agy', default_model: 'gemini-3-pro' },
    modelSettings: policy,
    runnerDefaultModel: 'claude-sonnet-4-5',
  });
  assert.equal(tier5Claude.model, 'claude-sonnet-4-5');
  assert.equal(tier5Claude.source, 'runner');

  // Switching workspace defaultHarness to claude must NOT leak agy top-level models onto claude
  const tierNoLeak = resolveEffectiveModel({
    harness: 'claude',
    defaultHarness: 'claude',
    action: 'work',
    project: { slug: 'handoff' },
    modelSettings: policy,
    runnerDefaultModel: 'claude-sonnet-4-5',
  });
  assert.equal(tierNoLeak.model, 'claude-sonnet-4-5');
  assert.equal(tierNoLeak.source, 'runner');

  // Preserves `inherit` for agy subagent researchModel, clears byProject on `inherit`
  const subInherit = applyModelSettingsUpdate(
    policy,
    { project: 'handoff', model: 'inherit', researchModel: 'inherit' },
    { defaultHarness: 'agy' }
  );
  assert.equal(subInherit.byProject.handoff, undefined);
  assert.equal(subInherit.researchModel, 'inherit');

  // Validation rejects unknown action keys and control characters
  assert.throws(
    () => applyModelSettingsUpdate(policy, { byAction: { invalid_action: 'pro' } }),
    /Invalid model policy action/i
  );
  assert.throws(
    () => applyModelSettingsUpdate(policy, { defaultModel: 'pro\n--evil' }),
    /control characters/i
  );
});

test('GET/PUT /api/settings/models, /api/bootstrap, SSE settings_updated, and zero-restart claim resolution', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ name: 'Handoff', slug: 'handoff' });
  await store.createProject({ name: 'Alpha', slug: 'alpha' });
  const itemA = await store.createItem({ project: 'handoff', type: 'feature', title: 'Item A' });
  const itemB = await store.createItem({ project: 'alpha', type: 'feature', title: 'Item B' });

  // Register an online runner advertising probed agy + codex default models
  await store.upsertRunnerHeartbeat({
    runnerId: 'vps-models',
    name: 'VPS Models',
    hostname: 'vps.local',
    capabilities: {
      projects: ['handoff', 'alpha'],
      defaultHarness: 'agy',
      defaultModel: 'gemini-3-pro-high',
      harnesses: [
        {
          id: 'agy',
          name: 'Antigravity (agy)',
          installed: true,
          authenticated: true,
          defaultModel: 'gemini-3-pro-high',
          fastModel: 'gemini-3-flash',
          modelDiscoverySource: 'cli',
          models: [
            { id: 'gemini-3-pro-high', name: 'Gemini 3 Pro High', isDefault: true },
            { id: 'gemini-3-flash', name: 'Gemini 3 Flash', isFast: true },
          ],
        },
        {
          id: 'codex',
          name: 'Codex CLI',
          installed: true,
          authenticated: true,
          defaultModel: 'gpt-5.4-codex',
          fastModel: 'gpt-5.1-codex-mini',
          modelDiscoverySource: 'config',
          models: [
            { id: 'gpt-5.4-codex', name: 'GPT-5.4 Codex', isDefault: true },
            { id: 'gpt-5.1-codex-mini', name: 'GPT-5.1 Codex Mini', isFast: true },
          ],
        },
      ],
    },
  });

  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: '',
  });
  try {
    // 1. /api/bootstrap includes modelSettings
    const bootRes = await fetch(`${baseUrl}/api/bootstrap`);
    assert.equal(bootRes.status, 200);
    const boot = await bootRes.json();
    assert.ok(boot.modelSettings);
    assert.equal(boot.modelSettings.defaultModel, '');

    // 2. GET /api/settings/models returns runnerDefaults for connected harnesses
    const getRes = await fetch(`${baseUrl}/api/settings/models`);
    assert.equal(getRes.status, 200);
    const getBody = await getRes.json();
    assert.equal(getBody.runnerDefaults.agy.defaultModel, 'gemini-3-pro-high');
    assert.equal(getBody.runnerDefaults.codex.defaultModel, 'gpt-5.4-codex');

    // 3. Subscribe to global SSE and verify PUT /api/settings/models emits settings_updated
    const sseAbort = new AbortController();
    const ssePromise = (async () => {
      const res = await fetch(`${baseUrl}/api/events`, { signal: sseAbort.signal });
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        if (buf.includes('event: settings_updated') && buf.includes('flash_lite')) {
          sseAbort.abort();
          return buf;
        }
      }
      return buf;
    })().catch((err) => {
      if (err.name === 'AbortError') return 'ABORTED';
      throw err;
    });

    // Small tick for SSE subscription registration
    await new Promise((r) => setTimeout(r, 40));

    const putRes = await fetch(`${baseUrl}/api/settings/models`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        defaultModel: 'gemini-3-pro-high',
        byAction: { plan: 'gemini-3-flash', work: 'gemini-3-pro-high' },
        researchModel: 'flash_lite',
        reviewModel: 'pro',
      }),
    });
    assert.equal(putRes.status, 200);
    const putBody = await putRes.json();
    assert.equal(putBody.modelSettings.byAction.plan, 'gemini-3-flash');
    assert.equal(putBody.modelSettings.researchModel, 'flash_lite');
    assert.equal(putBody.modelSettings.reviewModel, 'pro');

    const sseText = await Promise.race([
      ssePromise,
      new Promise((r) => setTimeout(() => { sseAbort.abort(); r('TIMEOUT'); }, 1500)),
    ]);
    assert.notEqual(sseText, 'TIMEOUT', 'Expected settings_updated SSE event');

    // 4. Invalid action key returns HTTP 400
    const badRes = await fetch(`${baseUrl}/api/settings/models`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ byAction: { bogus: 'pro' } }),
    });
    assert.equal(badRes.status, 400);

    // 5. Zero-restart queued session re-resolution on claim:
    // Queue itemA (plan, no explicit model) -> initially resolves to gemini-3-flash
    const dispA = await store.enqueueSession({
      itemId: itemA.id,
      action: 'plan',
      message: 'Plan feature A',
      harness: 'agy',
      model: '',
    });
    assert.equal(dispA.session.model, 'gemini-3-flash');
    assert.equal(dispA.session.metadata.model_source, 'action');

    // Queue itemB (plan, explicit per-dispatch override)
    const dispB = await store.enqueueSession({
      itemId: itemB.id,
      action: 'plan',
      message: 'Plan feature B',
      harness: 'agy',
      model: 'flash_lite',
    });
    assert.equal(dispB.session.model, 'flash_lite');
    assert.equal(dispB.session.metadata.model_source, 'dispatch');

    // Update model_settings BEFORE runner claims: set per-project override for handoff + new reviewModel
    await fetch(`${baseUrl}/api/settings/models`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: 'handoff',
        model: 'pro',
        reviewModel: 'flash_lite',
      }),
    });

    // Claim itemA -> re-resolved live to per-project 'pro', and resolvedModels carries DB researchModel/reviewModel
    const claimResA = await fetch(`${baseUrl}/api/runner/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-models', projects: ['handoff', 'alpha'] }),
    });
    const { claimed: claimedA } = await claimResA.json();
    assert.equal(claimedA.session.id, dispA.session.id);
    assert.equal(claimedA.session.model, 'pro');
    assert.equal(claimedA.session.metadata.model_source, 'project');
    assert.equal(claimedA.modelSettings.reviewModel, 'flash_lite');
    assert.equal(claimedA.resolvedModels.researchModel, 'flash_lite');
    assert.equal(claimedA.resolvedModels.reviewModel, 'flash_lite');
    assert.equal(claimedA.resolvedModels.researchModelSource, 'model_settings');

    // Claim itemB -> explicit per-dispatch override remains pinned to 'flash_lite'
    const claimResB = await fetch(`${baseUrl}/api/runner/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-models', projects: ['handoff', 'alpha'] }),
    });
    const { claimed: claimedB } = await claimResB.json();
    assert.equal(claimedB.session.id, dispB.session.id);
    assert.equal(claimedB.session.model, 'flash_lite');
    assert.equal(claimedB.session.metadata.model_source, 'dispatch');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('Runner and Cross-Harness Orchestrator apply DB model_settings and subagent models with zero restart', async () => {
  const store = new MemoryDbStore();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-feat008-'));
  const repoDir = path.join(tmpDir, 'handoff');
  fs.mkdirSync(repoDir, { recursive: true });

  await store.createProject({ name: 'Handoff', slug: 'handoff' });
  const item = await store.createItem({
    project: 'handoff',
    type: 'feature',
    title: 'Zero-restart orchestrator models',
  });

  // Set native orchestration engine so buildRunnerPrompt -> buildOrchestratorPrompt runs
  await store.updateHarnessSettings({
    defaultHarness: 'agy',
    orchestration: { engine: 'native' },
  });
  await store.updateModelSettings({
    byAction: { orchestrate: 'gemini-3-pro-high' },
    researchModel: 'flash_lite',
    reviewModel: 'pro',
  });

  await store.enqueueSession({
    itemId: item.id,
    action: 'orchestrate',
    message: 'Run orchestrated implementation',
    harness: 'agy',
    model: '',
  });

  const { server, baseUrl } = await startTestServer(store, {
    auth: { passwordHash: '', password: '' },
    runnerToken: '',
  });
  const capturedAcpCalls = [];
  try {
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerId: 'zero-restart-runner',
        runnerName: 'Zero Restart Runner',
        runnerToken: '',
        projectPaths: { handoff: repoDir },
        runner: {
          harness: 'agy',
          transport: 'acp',
          researchModel: 'flash',
          reviewModel: 'flash',
        },
      },
      once: true,
      pollIntervalMs: 50,
      logsDir: path.join(tmpDir, 'logs'),
      detectHarnessesFn: async () => ({
        defaultHarness: 'agy',
        installedIds: ['agy'],
        harnesses: [
          {
            id: 'agy',
            name: 'Antigravity (agy)',
            installed: true,
            authenticated: true,
            defaultTransport: 'acp',
            defaultModel: 'pro',
            fastModel: 'flash',
            models: [{ id: 'pro', isDefault: true }, { id: 'flash', isFast: true }],
          },
        ],
      }),
      acpSpawnFn: async (opts) => {
        capturedAcpCalls.push({ model: opts.model, prompt: opts.prompt });
        opts.onEvents?.([{ type: 'model_resolved', model: opts.model || 'pro' }]);
        return {
          exitCode: 0,
          finalMessage: 'Orchestrated run completed.',
          conversationId: 'conv-feat008-1',
          resolvedModel: opts.model || 'pro',
        };
      },
      logger: { log() {}, error() {} },
    });

    assert.equal(capturedAcpCalls.length, 1);
    assert.equal(capturedAcpCalls[0].model, 'gemini-3-pro-high');
    assert.match(capturedAcpCalls[0].prompt, /Model: "flash_lite"/);
    assert.match(capturedAcpCalls[0].prompt, /Model: "pro"/);
    assert.ok(
      !capturedAcpCalls[0].prompt.includes('Model: "flash"'),
      'DB researchModel/reviewModel must override host config default flash without runner restart'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await new Promise((r) => server.close(r));
  }

  // Also test runner-driven cross-harness orchestrator pipeline across codex, claude, and agy
  const registry = createDefaultHarnessRegistry();
  const crossPolicy = applyModelSettingsUpdate(
    null,
    {
      byHarness: {
        codex: {
          defaultModel: 'gpt-5.3-codex',
          researchModel: 'o4-mini',
        },
        claude: {
          byAction: { orchestrate: 'claude-opus-4-1' },
        },
        agy: {
          reviewModel: 'pro',
        },
      },
    },
    { defaultHarness: 'agy' }
  );

  const pipeline = resolveOrchestrationPipeline({
    session: { id: 's-cross', harness: 'claude', model: '', action: 'orchestrate', project: 'handoff' },
    item: { id: 'FEAT-008', project: 'handoff', body: 'No existing plan' },
    project: { slug: 'handoff' },
    config: { runner: { researchModel: 'flash', reviewModel: 'flash' } },
    harnessSettings: {
      defaultHarness: 'agy',
      orchestration: {
        engine: 'runner',
        stages: {
          explore: { enabled: true, harness: 'codex', model: '' },
          implement: { enabled: true, harness: 'claude', model: '' },
          review: { enabled: true, harness: 'agy', model: '' },
        },
      },
    },
    modelSettings: crossPolicy,
    registry,
    allowUninstalled: true,
  });

  assert.equal(pipeline.stages.explore.harness, 'codex');
  assert.equal(pipeline.stages.explore.model, 'o4-mini');
  assert.equal(pipeline.stages.implement.harness, 'claude');
  assert.equal(pipeline.stages.implement.model, 'claude-opus-4-1');
  assert.equal(pipeline.stages.review.harness, 'agy');
  assert.equal(pipeline.stages.review.model, 'pro');
});

test('DbStore SQL contract maintains parity with MemoryDbStore for model_settings, dispatch, and claim', async () => {
  const settingsMap = new Map();
  const queries = [];

  const runSql = async (sql, params = []) => {
    queries.push({ sql, params });
    if (/SELECT value FROM app_settings WHERE key = \$1/i.test(sql)) {
      const key = params[0];
      return { rows: settingsMap.has(key) ? [{ value: settingsMap.get(key) }] : [] };
    }
    if (/INSERT INTO app_settings/i.test(sql)) {
      settingsMap.set(params[0], JSON.parse(params[1]));
      return { rows: [] };
    }
    if (/SELECT \* FROM items WHERE (?:LOWER\(id\) = LOWER\(\$1\)|id = \$1)/i.test(sql)) {
      return {
        rows: [
          {
            id: 'FEAT-008',
            project_slug: 'handoff',
            type: 'feature',
            title: 'Model Policy',
            status: 'in_progress',
            priority: 'medium',
            labels: [],
            code_branch: '',
            code_pr: '',
            chat_id: '',
            chat_harness: '',
            body: '',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ],
      };
    }
    if (/SELECT .*FROM projects WHERE slug = \$1/i.test(sql)) {
      return {
        rows: [
          {
            slug: 'handoff',
            name: 'Handoff',
            default_harness: '',
            default_model: '',
            preferred_runner_id: '',
          },
        ],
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
    if (/SELECT s\.\*\s+FROM agent_sessions s/i.test(sql)) {
      return {
        rows: [
          {
            id: 'sess-db-claim-1',
            item_id: 'FEAT-008',
            project_slug: 'handoff',
            harness: 'agy',
            model: 'gemini-3-flash',
            action: 'plan',
            status: 'queued',
            sandbox: false,
            metadata: { model_source: 'action' },
          },
        ],
      };
    }
    if (/UPDATE agent_sessions\s+SET status = 'running'/i.test(sql)) {
      return {
        rows: [
          {
            id: params[0],
            item_id: 'FEAT-008',
            project_slug: 'handoff',
            harness: 'agy',
            model: 'gemini-3-flash',
            action: 'plan',
            status: 'running',
            runner_id: params[1],
            cwd: params[2],
            metadata: { model_source: 'action' },
          },
        ],
      };
    }
    if (/UPDATE agent_sessions\s+SET model = \$2,\s+metadata = \$3::jsonb/i.test(sql)) {
      return {
        rows: [
          {
            id: params[0],
            item_id: 'FEAT-008',
            project_slug: 'handoff',
            harness: 'agy',
            model: params[1],
            action: 'plan',
            status: 'running',
            metadata: JSON.parse(params[2]),
          },
        ],
      };
    }
    return { rows: [] };
  };

  const fakePool = {
    query: runSql,
    async connect() {
      return { query: runSql, release() {} };
    },
  };

  const dbStore = new DbStore(fakePool);
  const updated = await dbStore.updateModelSettings({
    byAction: { plan: 'gemini-3-flash' },
    researchModel: 'flash_lite',
    reviewModel: 'pro',
  });
  assert.equal(updated.byAction.plan, 'gemini-3-flash');
  assert.equal(updated.researchModel, 'flash_lite');

  const dispatched = await dbStore.enqueueSession({
    itemId: 'FEAT-008',
    action: 'plan',
    message: 'Check SQL parity',
    harness: 'agy',
    model: '',
  });
  assert.equal(dispatched.session.model, 'gemini-3-flash');
  assert.equal(dispatched.session.metadata.model_source, 'action');

  // Update policy before claim -> DbStore.claimNextSession updates model & delivers resolvedModels
  await dbStore.updateModelSettings({ byAction: { plan: 'pro' } });
  const claimed = await dbStore.claimNextSession({
    runnerId: 'vps-sql',
    projects: ['handoff'],
    cwdByProject: { handoff: '/srv/handoff' },
  });
  assert.equal(claimed.session.model, 'pro');
  assert.equal(claimed.modelSettings.byAction.plan, 'pro');
  assert.equal(claimed.resolvedModels.model, 'pro');
  assert.equal(claimed.resolvedModels.researchModel, 'flash_lite');
  assert.equal(claimed.resolvedModels.reviewModel, 'pro');
});

test('Model Settings UI renders runner defaults, per-action, sub-agent & per-project overrides safely with strict CSP', () => {
  const catalog = {
    defaultHarness: 'agy',
    harnesses: [
      {
        id: 'agy',
        name: 'Antigravity (agy)',
        installed: true,
        defaultModel: 'gemini-3-pro-high',
        fastModel: 'gemini-3-flash',
        modelDiscoverySource: 'cli',
        availableRunners: ['vps-1'],
        models: [
          { id: 'gemini-3-pro-high', name: 'Gemini 3 Pro (High)', isDefault: true },
          { id: 'gemini-3-flash', name: 'Gemini 3 Flash', isFast: true },
        ],
      },
      {
        id: 'codex',
        name: 'Codex CLI',
        installed: true,
        defaultModel: 'gpt-5.4-codex',
        fastModel: 'gpt-5.1-codex-mini',
        modelDiscoverySource: 'config',
        availableRunners: ['vps-1'],
        models: [
          { id: 'gpt-5.4-codex', name: 'GPT-5.4 Codex', isDefault: true },
          { id: 'gpt-5.1-codex-mini', name: 'GPT-5.1 Codex Mini', isFast: true },
        ],
      },
    ],
  };

  const settings = applyModelSettingsUpdate(
    null,
    {
      defaultModel: 'gemini-3-pro-high',
      byAction: { plan: 'gemini-3-flash', agent_chat: 'gemini-3-flash' },
      byProject: { handoff: 'gemini-3-pro-high' },
      researchModel: 'flash_lite',
      reviewModel: 'pro',
    },
    { defaultHarness: 'agy' }
  );

  const agyPolicy = getHarnessModelPolicy(settings, 'agy', 'agy');
  assert.equal(countHarnessPolicyOverrides(agyPolicy), 6);

  // UI effective model resolution mirrors backend
  const uiResolved = resolveUiEffectiveModel({
    harness: 'agy',
    defaultHarness: 'agy',
    action: 'plan',
    project: { slug: 'other' },
    modelSettings: settings,
    harnessesCatalog: catalog,
  });
  assert.equal(uiResolved.model, 'gemini-3-flash');
  assert.equal(uiResolved.source, 'action:plan');

  // resolveInitialChatSelection leaves model blank (Auto) when last session was policy-resolved
  const initAuto = resolveInitialChatSelection({
    item: { project: 'handoff', chat_harness: 'agy' },
    sessions: [{ harness: 'agy', model: 'gemini-3-flash', metadata: { model_source: 'action' } }],
    project: { slug: 'handoff', default_model: '' },
    harnessSettings: { defaultHarness: 'agy', defaultModel: '' },
    modelSettings: settings,
    harnessesCatalog: catalog,
  });
  assert.equal(initAuto.harness, 'agy');
  assert.equal(initAuto.model, '');

  const bannerHtml = renderRunnerDefaultsBannerHtml(catalog, 'codex', 'agy');
  assert.ok(bannerHtml.includes('gpt-5.4-codex'));
  assert.ok(bannerHtml.includes('gemini-3-pro-high'));
  assert.ok(bannerHtml.includes('Connected agy default'));
  assert.ok(bannerHtml.includes('Per-dispatch override'));

  const tabsHtml = renderHarnessTabsHtml(catalog, { agy: agyPolicy }, 'agy', 'agy');
  assert.ok(tabsHtml.includes('data-model-harness="agy"'));
  assert.ok(tabsHtml.includes('data-model-harness="codex"'));
  assert.ok(tabsHtml.includes('>6<'));

  const formHtml = renderModelSettingsFormHtml({
    harnessesCatalog: catalog,
    policy: agyPolicy,
    projects: [
      { slug: 'handoff', name: 'Handoff' },
      { slug: 'xss-proj', name: '<script>alert(1)</script>' },
    ],
    selectedHarnessId: 'agy',
    defaultHarness: 'agy',
  });
  assert.ok(formHtml.includes('id="modelPolicyDefaultSelect"'));
  assert.ok(formHtml.includes('id="modelPolicyResearchSelect"'));
  assert.ok(formHtml.includes('id="modelPolicyReviewSelect"'));
  for (const act of MODEL_ACTION_ITEMS) {
    assert.ok(formHtml.includes(`data-model-action="${act.key}"`), `Missing action select ${act.key}`);
  }
  assert.ok(formHtml.includes('data-model-project="handoff"'));
  assert.ok(!formHtml.includes('<script>alert(1)</script>'), 'Must escape project names');
  assert.ok(!/\son[a-z]+\s*=/i.test(bannerHtml + tabsHtml + formHtml), 'Zero inline event handlers');

  // Strict CSP scan across touched frontend files & index.html
  for (const rel of [
    'public/js/modules/model-settings.js',
    'public/js/modules/harness-picker.js',
    'public/js/app.js',
    'public/index.html',
  ]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.ok(
      !/\son(?:click|change|input|submit|keydown|error|load)\s*=/i.test(src),
      `${rel} must remain strictly CSP-compliant (zero inline event handlers)`
    );
  }
});

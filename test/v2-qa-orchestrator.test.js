import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  normalizeOrchestrationConfig,
} from '../src/core/orchestrator.js';
import {
  resolveOrchestrationPipeline,
  runCrossHarnessOrchestration,
} from '../src/core/cross-harness-orchestrator.js';
import {
  QA_LENSES,
  recordObservedQaTools,
  scopeQaDiffToSurfaces,
  buildStageQaPrompt,
  buildBugHuntPrompt,
  parseQaVerdict,
} from '../src/core/qa/prompts.js';
import {
  resolveAcpQaTarget,
  runBugHuntSession,
} from '../src/core/qa/bug-hunt-runner.js';
import { buildQaMcpServerForStage } from '../src/core/qa/mcp-server.js';
import { QA_VERDICTS } from '../src/core/qa/coverage.js';
import { createDefaultHarnessRegistry } from '../src/core/harnesses/index.js';
import { dispatchBugHunt } from '../src/core/handoff-ops.js';
import { createAppServer } from '../src/server.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { MemoryDbStore } from './helpers/memory-db-store.js';

function makeValidManifest(overrides = {}) {
  return {
    schemaVersion: 1,
    runtime: {
      adapter: 'node-http',
      entry: 'src/server.js',
      portEnvVar: 'PORT',
      hostEnvVar: 'HOST',
      tempDataEnvVar: 'DATA_DIR',
      env: {},
    },
    readiness: {
      method: 'GET',
      path: '/healthz',
      expectedStatus: [200],
      timeoutMs: 5000,
      intervalMs: 100,
    },
    surfaces: {
      uiRoutes: ['/', '/board'],
      apiSpecPath: 'docs/openapi.json',
      criticalJourneys: [
        {
          name: 'Create ticket flow',
          route: '/board',
          severity: 'blocker',
          assertions: ['POST /api/items returns HTTP 201', 'New ticket renders in board'],
        },
        {
          name: 'Compact mobile header spacing',
          route: '/',
          severity: 'inconvenience',
          assertions: ['Header buttons do not overlap at 390px'],
        },
      ],
      intendedBehaviors: [
        'GET /api/items returns HTTP 401 when unauthenticated',
      ],
      stubbedCapabilities: ['External email alerts stubbed in QA sandbox'],
      notTestable: ['Stripe live card webhooks'],
    },
    mcpServers: [{ name: 'handoff', runtime: 'node', entry: 'bin/handoff-mcp.js', env: {} }],
    plugins: ['http-fuzzer', 'sse-breaker', 'browser-bridge', 'mcp-probe'],
    env: {},
    ttlMs: 60000,
    ...overrides,
  };
}

function makeFakeRegistry(handlers = {}) {
  const registry = createDefaultHarnessRegistry();
  for (const adapter of registry.list()) {
    const customRun = handlers[adapter.id];
    adapter.runTurn =
      customRun ||
      (async () => ({
        ok: true,
        code: 0,
        response: 'DONE',
        externalSessionId: `ext-${adapter.id}-1`,
        usage: { total_tokens: 100 },
      }));
  }
  return registry;
}

test('FEAT-084: resolveAcpQaTarget forces transport=acp on claude/codex -> gemini fallback and injects handoff-qa', () => {
  const registry = makeFakeRegistry();
  assert.equal(registry.get('gemini').defaultTransport, 'stream-json');

  const res = resolveAcpQaTarget({
    requestedHarness: 'claude',
    registry,
    harnessDetectionCache: { installedIds: ['claude', 'codex', 'gemini'] },
  });

  assert.equal(res.available, true);
  assert.equal(res.target.harness, 'gemini');
  assert.equal(res.target.transport, 'acp');
  assert.match(res.target.fallbackReason, /does not support ACP/i);

  // Confirm buildQaMcpServerForStage attaches handoff-qa when stageKey === 'stage-qa'
  const qaServer = buildQaMcpServerForStage({
    stageKey: 'stage-qa',
    stageMeta: {
      qaMode: 'stage-qa',
      qaSandbox: { url: 'http://127.0.0.1:41234', tempDir: '/tmp/qa-test', adapter: 'node-http' },
    },
    liveCfg: { profile: 'standard' },
    serverFeatures: { qaPlugins: true },
    cwd: '/tmp',
  });
  assert.ok(qaServer);
  assert.equal(qaServer.name, 'handoff-qa');
});

test('FEAT-084: resolveAcpQaTarget respects explicit harnessDetectionCache even with allowUninstalled=true', () => {
  const registry = makeFakeRegistry();

  const noAcpInstalled = resolveAcpQaTarget({
    requestedHarness: 'codex',
    registry,
    harnessDetectionCache: { installedIds: ['claude', 'codex'] },
    allowUninstalled: true,
  });
  assert.equal(noAcpInstalled.available, false);
  assert.equal(noAcpInstalled.target, null);
  assert.match(noAcpInstalled.skippedReason, /No ACP-capable harness/i);

  const emptyInstalled = resolveAcpQaTarget({
    registry,
    harnessDetectionCache: { installedIds: [] },
    allowUninstalled: true,
  });
  assert.equal(emptyInstalled.available, false);
  assert.equal(emptyInstalled.target, null);
  assert.match(emptyInstalled.skippedReason, /installed: none/i);

  const pipeline = resolveOrchestrationPipeline({
    session: { id: 's-1', action: 'orchestrate', harness: 'claude' },
    item: { id: 'FEAT-084', project: 'handoff', body: '## Proposed Plan\nDone' },
    registry,
    harnessDetectionCache: { installedIds: ['claude', 'codex'] },
    allowUninstalled: true,
  });
  assert.equal(pipeline.stages.qa.adapter, null);
  assert.match(pipeline.stages.qa.skippedReason, /No ACP-capable harness/i);

  const normalized = normalizeOrchestrationConfig({ stages: { qa: { enabled: false, harness: 'gemini' } } });
  assert.equal(normalized.stages.qa.enabled, false);
  assert.equal(normalized.stages.qa.harness, 'gemini');
});

test('FEAT-084: recordObservedQaTools extracts direct and lazy call_mcp_tool qa_* invocations', () => {
  const observed = new Set();
  const recorded = recordObservedQaTools(
    [
      {
        type: 'message',
        kind: 'tool_call',
        senderName: 'handoff-qa__qa_http_probe',
        metadata: { tool: 'handoff-qa__qa_http_probe', input: { path: '/healthz' } },
      },
      {
        type: 'message',
        kind: 'tool_call',
        senderName: 'default_api:call_mcp_tool',
        metadata: {
          tool: 'default_api:call_mcp_tool',
          input: { ServerName: 'handoff-qa', ToolName: 'qa_http_fuzz', Arguments: {} },
        },
      },
      {
        type: 'message',
        kind: 'tool_call',
        senderName: 'mcp(handoff-qa/qa_sandbox_logs)',
        metadata: { tool: 'mcp(handoff-qa/qa_sandbox_logs)', input: {} },
      },
      {
        type: 'message',
        kind: 'tool_call',
        senderName: 'mcp:handoff-qa__qa_http_probe', // spoofed namespace
        metadata: { tool: 'mcp:handoff-qa__qa_http_probe', input: {} },
      },
      {
        type: 'message',
        kind: 'tool_call',
        senderName: 'handoff__handoff_list',
        metadata: { tool: 'handoff__handoff_list', input: {} },
      },
    ],
    observed
  );

  assert.deepEqual(recorded.sort(), ['qa_http_fuzz', 'qa_http_probe', 'qa_sandbox_logs']);
  assert.deepEqual([...observed].sort(), ['qa_http_fuzz', 'qa_http_probe', 'qa_sandbox_logs']);
});

test('FEAT-084 + FEAT-090: parseQaVerdict enforces Proof-or-Silence, 3-tier rubric, and intendedBehaviors', () => {
  const intendedBehaviors = ['GET /api/items returns HTTP 401 when unauthenticated'];

  // 1. Zero observed qa_* tools silences everything (even a claimed FAIL blocker)
  const zeroToolsOut = `\`\`\`qa-verdict
  {
    "verdict": "FAIL",
    "findings": [
      {
        "title": "Dashboard crashes on load",
        "tier": "blocker",
        "tool": "qa_http_probe",
        "evidence": "GET / returned HTTP 500 Internal Server Error"
      }
    ]
  }
  \`\`\``;
  const zeroRes = parseQaVerdict(zeroToolsOut, { intendedBehaviors, observedQaTools: [] });
  assert.equal(zeroRes.verdict, QA_VERDICTS.PASS);
  assert.equal(zeroRes.counts.blockers, 0);
  assert.equal(zeroRes.counts.silenced, 1);

  // 2. Evidence-free finding and declared intendedBehavior are silenced; verified inconvenience -> PASS_WITH_NOTES
  const mixedOut = `\`\`\`qa-verdict
  {
    "verdict": "FAIL",
    "executedJourneys": ["Create ticket flow"],
    "findings": [
      {
        "title": "Speculative memory leak",
        "tier": "blocker",
        "tool": "qa_http_probe",
        "evidence": ""
      },
      {
        "title": "GET /api/items returns HTTP 401 when unauthenticated",
        "tier": "blocker",
        "tool": "qa_http_probe",
        "evidence": "qa_http_probe GET /api/items returned 401 Unauthorized"
      },
      {
        "title": "Mobile header buttons slightly cramped",
        "tier": "inconvenience",
        "tool": "qa_browser_snapshot",
        "route": "/",
        "evidence": "qa_browser_snapshot showed 2px overlap on 390px viewport"
      }
    ]
  }
  \`\`\``;
  const notesRes = parseQaVerdict(mixedOut, {
    intendedBehaviors,
    observedQaTools: new Set(['qa_http_probe', 'qa_browser_snapshot']),
  });
  assert.equal(notesRes.verdict, QA_VERDICTS.PASS_WITH_NOTES);
  assert.equal(notesRes.counts.blockers, 0);
  assert.equal(notesRes.counts.inconveniences, 1);
  assert.equal(notesRes.counts.silenced, 2);
  assert.deepEqual(notesRes.executedJourneys, ['Create ticket flow']);

  // 3. Real HTTP 500 blocker with observed tool evidence is NOT silenced by 401 intendedBehavior
  const blockerOut = `\`\`\`qa-verdict
  {
    "verdict": "FAIL",
    "findings": [
      {
        "title": "GET /api/items crashes with HTTP 500",
        "tier": "blocker",
        "tool": "qa_http_probe",
        "route": "/api/items",
        "evidence": "qa_http_probe GET /api/items returned HTTP 500 TypeError in handler"
      }
    ]
  }
  \`\`\``;
  const failRes = parseQaVerdict(blockerOut, {
    intendedBehaviors,
    observedQaTools: new Set(['qa_http_probe']),
  });
  assert.equal(failRes.verdict, QA_VERDICTS.FAIL);
  assert.equal(failRes.counts.blockers, 1);
});

test('FEAT-084 + FEAT-090: scopeQaDiffToSurfaces and prompts wire extended Oracle fields cleanly', () => {
  const manifest = makeValidManifest();
  const uiOnlyScope = scopeQaDiffToSurfaces({
    diffPaths: ['public/styles.css', 'public/js/app.js'],
    manifest,
  });
  assert.deepEqual(uiOnlyScope.uiRoutes, ['/', '/board']);
  assert.equal(uiOnlyScope.apiSpecPath, '');
  assert.ok(uiOnlyScope.diffScopedOut.some((d) => /API surface/i.test(d.area)));
  assert.ok(uiOnlyScope.diffScopedOut.some((d) => /MCP servers/i.test(d.area)));

  const qaPrompt = buildStageQaPrompt({
    item: { id: 'FEAT-084', project: 'handoff', title: 'QA pipeline' },
    project: { name: 'Handoff', slug: 'handoff' },
    session: { id: 'sess-1' },
    manifest,
    sandbox: { url: 'http://127.0.0.1:41234', adapter: 'node-http' },
    scope: uiOnlyScope,
    browser: { available: false, detail: 'No Chromium installed' },
    targetBranch: 'v2',
  });
  assert.match(qaPrompt, /POST \/api\/items returns HTTP 201/);
  assert.match(qaPrompt, /GET \/api\/items returns HTTP 401 when unauthenticated/);
  assert.match(qaPrompt, /External email alerts stubbed/);
  assert.match(qaPrompt, /Stripe live card webhooks/);
  assert.match(qaPrompt, /PASS_WITH_NOTES/);

  const bhPrompt = buildBugHuntPrompt({
    project: { name: 'Handoff', slug: 'handoff' },
    session: { id: 'sess-bh' },
    manifest,
    sandbox: { url: 'http://127.0.0.1:41234', adapter: 'node-http' },
    browser: { available: true, source: 'managed-dir' },
  });
  assert.match(bhPrompt, /handoff_list/);
  assert.doesNotMatch(bhPrompt, /handoff_propose_create/);
  assert.match(bhPrompt, /qa-verdict/);
  assert.equal(QA_LENSES.length, 3);
});

test('FEAT-084: stage-qa is strictly opt-in with zero overhead when .handoff/qa.json is absent or qaPlugins disabled', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-qa-optin-'));
  try {
    let bootCalled = 0;
    const registry = makeFakeRegistry({
      agy: async () => ({
        ok: true,
        code: 0,
        response: 'VERDICT: APPROVE\nAll good.',
        externalSessionId: 'impl-ext-1',
      }),
    });
    const pipeline = resolveOrchestrationPipeline({
      session: { id: 's-optin', action: 'orchestrate', harness: 'agy' },
      item: { id: 'FEAT-084', project: 'handoff', body: '## Proposed Plan\nReady' },
      registry,
      harnessDetectionCache: { installedIds: ['agy'] },
    });

    // Case 1: no .handoff/qa.json in tmpDir
    const res1 = await runCrossHarnessOrchestration({
      pipeline,
      session: {
        id: 's-optin-1',
        action: 'orchestrate',
        harness: 'agy',
        metadata: { delivery_policy: 'branch_only' },
      },
      item: { id: 'FEAT-084', project: 'handoff', title: 'Opt-in test', body: '## Proposed Plan\nReady' },
      project: { slug: 'handoff', default_branch: 'v2' },
      cwd: tmpDir,
      logsDir: tmpDir,
      bootQaSandboxFn: async () => {
        bootCalled += 1;
        return { url: 'http://127.0.0.1:49999', teardown: async () => {} };
      },
      inspectRepoStateFn: async () => ({ branch: 'feat/test', headSha: 'abc1234', prUrl: '' }),
      logger: { log() {}, error() {} },
    });
    assert.equal(res1.ok, true);
    assert.equal(bootCalled, 0);
    assert.equal(res1.orchestrationMeta.stages.some((s) => s.stage === 'stage-qa'), false);

    // Case 2: .handoff/qa.json present, but serverFeatures.qaPlugins === false
    const res2 = await runCrossHarnessOrchestration({
      pipeline,
      session: {
        id: 's-optin-2',
        action: 'orchestrate',
        harness: 'agy',
        metadata: { delivery_policy: 'branch_only' },
      },
      item: { id: 'FEAT-084', project: 'handoff', title: 'Disabled test', body: '## Proposed Plan\nReady' },
      project: { slug: 'handoff', default_branch: 'v2' },
      cwd: tmpDir,
      logsDir: tmpDir,
      serverFeatures: { qaPlugins: false },
      loadQaManifestFn: () => ({ ok: true, manifest: makeValidManifest() }),
      bootQaSandboxFn: async () => {
        bootCalled += 1;
        return { url: 'http://127.0.0.1:49999', teardown: async () => {} };
      },
      inspectRepoStateFn: async () => ({ branch: 'feat/test', headSha: 'abc1234', prUrl: '' }),
      logger: { log() {}, error() {} },
    });
    assert.equal(res2.ok, true);
    assert.equal(bootCalled, 0);
    assert.equal(res2.orchestrationMeta.stages.some((s) => s.stage === 'stage-qa'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-084: stage-qa skips cleanly with skippedReason when no ACP harness is installed', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-qa-skip-'));
  try {
    let bootCalled = 0;
    const registry = makeFakeRegistry({
      claude: async () => ({
        ok: true,
        code: 0,
        response: 'VERDICT: APPROVE\nImplemented cleanly.',
        externalSessionId: 'claude-ext-1',
      }),
    });
    const pipeline = resolveOrchestrationPipeline({
      session: { id: 's-skip', action: 'orchestrate', harness: 'claude' },
      item: { id: 'FEAT-084', project: 'handoff', body: '## Proposed Plan\nReady' },
      registry,
      harnessDetectionCache: { installedIds: ['claude', 'codex'] },
      allowUninstalled: true,
    });
    const res = await runCrossHarnessOrchestration({
      pipeline,
      session: {
        id: 's-skip',
        action: 'orchestrate',
        harness: 'claude',
        metadata: { delivery_policy: 'branch_only' },
      },
      item: { id: 'FEAT-084', project: 'handoff', title: 'Skip QA', body: '## Proposed Plan\nReady' },
      project: { slug: 'handoff', default_branch: 'v2' },
      cwd: tmpDir,
      logsDir: tmpDir,
      loadQaManifestFn: () => ({ ok: true, manifest: makeValidManifest() }),
      bootQaSandboxFn: async () => {
        bootCalled += 1;
        return { url: 'http://127.0.0.1:49999', teardown: async () => {} };
      },
      inspectRepoStateFn: async () => ({ branch: 'feat/test', headSha: 'abc1234', prUrl: '' }),
      logger: { log() {}, error() {} },
    });

    assert.equal(res.ok, true);
    assert.equal(bootCalled, 0);
    const qaRec = res.orchestrationMeta.stages.find((s) => s.stage === 'stage-qa');
    assert.ok(qaRec);
    assert.equal(qaRec.status, 'skipped');
    assert.match(qaRec.skippedReason, /No ACP-capable harness/i);
    assert.equal(res.orchestrationMeta.qaVerdict, 'SKIPPED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-084 + FEAT-090: stage-qa triggers max-1 stage-qa-fix-1 on verified blocker, surfaces PASS_WITH_NOTES + coverage on Merge Card, preserves stageKey across retry, and tears down sandbox in finally', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-qa-full-'));
  try {
    // Subcase A: Verified blocker -> max-1 stage-qa-fix-1 (resuming implementExternalSessionId) -> Merge Card
    const seenStages = [];
    const seenStageMeta = [];
    let qaFixResumeId = '';
    let qaAttempts = 0;
    let qaRetryStageKeys = [];
    let teardownCount = 0;
    let submittedMerge = null;

    const registry = makeFakeRegistry({
      claude: async ({ env, resumeSessionId }) => {
        const stage = env.HANDOFF_ORCHESTRATE_STAGE;
        seenStages.push(stage);
        if (stage === 'stage-implement') {
          return { ok: true, code: 0, response: 'Implemented.', externalSessionId: 'impl-sess-99' };
        }
        if (stage === 'stage-review') {
          return { ok: true, code: 0, response: 'VERDICT: APPROVE\nClean.' };
        }
        if (stage === 'stage-qa-fix-1') {
          qaFixResumeId = resumeSessionId;
          return { ok: true, code: 0, response: 'Fixed HTTP 500 bug.', externalSessionId: 'impl-sess-99' };
        }
        if (stage === 'stage-deliver') {
          return { ok: true, code: 0, response: 'Pushed PR https://github.com/org/repo/pull/99' };
        }
        return { ok: true, code: 0, response: 'OK' };
      },
      gemini: async ({ env, transport, sandbox, mode, onEvents }) => {
        qaAttempts += 1;
        qaRetryStageKeys.push(env.HANDOFF_ORCHESTRATE_STAGE);
        assert.equal(transport, 'acp', 'gemini QA target MUST force transport=acp');
        assert.equal(sandbox, true);
        assert.equal(mode, 'plan');
        // First attempt triggers transient retry to verify activeStageKey stays 'stage-qa'
        if (qaAttempts === 1) {
          return { ok: false, code: 1, error: 'ECONNRESET transient socket error', response: '' };
        }
        onEvents([
          {
            type: 'message',
            kind: 'tool_call',
            senderName: 'handoff-qa__qa_http_probe',
            metadata: { tool: 'handoff-qa__qa_http_probe', input: { path: '/api/items' } },
          },
          {
            type: 'message',
            kind: 'tool_call',
            senderName: 'default_api:call_mcp_tool',
            metadata: {
              tool: 'default_api:call_mcp_tool',
              input: { ServerName: 'handoff-qa', ToolName: 'qa_browser_snapshot', Arguments: {} },
            },
          },
        ]);
        return {
          ok: true,
          code: 0,
          response: `\`\`\`qa-verdict
{
  "verdict": "FAIL",
  "executedJourneys": ["Create ticket flow"],
  "findings": [
    {
      "title": "POST /api/items crashes with HTTP 500",
      "tier": "blocker",
      "tool": "qa_http_probe",
      "route": "/api/items",
      "evidence": "qa_http_probe POST /api/items returned HTTP 500 TypeError",
      "repro": "POST /api/items with empty body"
    },
    {
      "title": "Header padding slightly tight on mobile",
      "tier": "inconvenience",
      "tool": "qa_browser_snapshot",
      "route": "/",
      "evidence": "qa_browser_snapshot showed 2px overlap on 390px viewport"
    }
  ]
}
\`\`\``,
          externalSessionId: 'qa-ext-should-not-overwrite',
        };
      },
    });

    const pipeline = resolveOrchestrationPipeline({
      session: { id: 's-qa-full', action: 'orchestrate', harness: 'claude' },
      item: { id: 'FEAT-084', project: 'handoff', body: '## Proposed Plan\nReady' },
      registry,
      harnessDetectionCache: { installedIds: ['claude', 'gemini'] },
    });
    assert.equal(pipeline.stages.qa.harness, 'gemini');
    assert.equal(pipeline.stages.qa.transport, 'acp');

    const res = await runCrossHarnessOrchestration({
      pipeline,
      session: {
        id: 's-qa-full',
        action: 'orchestrate',
        harness: 'claude',
        metadata: { delivery_policy: 'pr_approval' },
      },
      item: { id: 'FEAT-084', project: 'handoff', title: 'QA Full', body: '## Proposed Plan\nReady' },
      project: { slug: 'handoff', default_branch: 'v2' },
      cwd: tmpDir,
      logsDir: tmpDir,
      sleepFn: async () => {},
      loadQaManifestFn: () => ({ ok: true, manifest: makeValidManifest() }),
      discoverQaBrowserFn: () => ({ available: true, source: 'managed-dir', detail: 'Chromium ready' }),
      collectGitDiffPathsFn: () => ({ ok: true, paths: ['src/routes/board.js', 'public/js/app.js'] }),
      bootQaSandboxFn: async () => ({
        adapter: 'node-http',
        url: 'http://127.0.0.1:45678',
        tempDir: tmpDir,
        logFile: path.join(tmpDir, 'sandbox.log'),
        teardown: async () => {
          teardownCount += 1;
        },
      }),
      buildStageMcpServers: ({ stageKey, stageMeta, target }) => {
        if (stageKey === 'stage-qa') {
          seenStageMeta.push({ stageKey, stageMeta, transport: target.transport });
        }
        return [];
      },
      inspectRepoStateFn: async () => ({ branch: 'feat/qa-full', headSha: 'def5678', prUrl: '' }),
      checkReadinessFn: async () => ({
        ready: true,
        failures: [],
        branch: 'feat/qa-full',
        headSha: 'def5678',
        prUrl: 'https://github.com/org/repo/pull/99',
        summary: 'Readiness OK',
      }),
      onSubmitMergeProposal: async (payload) => {
        submittedMerge = payload;
        return { proposal: { id: 'merge-prop-1' } };
      },
      logger: { log() {}, error() {} },
    });

    assert.equal(res.ok, true);
    assert.equal(teardownCount, 1, 'Sandbox must be torn down exactly once in finally');
    assert.deepEqual(qaRetryStageKeys, ['stage-qa', 'stage-qa'], 'Retry must preserve stageKey === stage-qa');
    assert.equal(seenStageMeta.length, 1);
    assert.equal(seenStageMeta[0].stageMeta.qaMode, 'stage-qa');
    assert.equal(seenStageMeta[0].transport, 'acp');
    assert.equal(qaFixResumeId, 'impl-sess-99', 'stage-qa-fix-1 must resume implementExternalSessionId');
    assert.equal(res.externalSessionId, 'impl-sess-99', 'stage-qa must not overwrite primary externalSessionId');
    assert.equal(seenStages.filter((s) => s === 'stage-qa-fix-1').length, 1, 'Max 1 stage-qa-fix-1 cycle');
    assert.ok(submittedMerge, 'Merge Approval Card must be submitted after QA fix');
    assert.match(submittedMerge.verification, /QA Verdict: FAIL \(fixed in 1 cycle\)/);
    assert.match(submittedMerge.verification, /UX Notes: Header padding slightly tight on mobile/);
    assert.match(submittedMerge.summary, /### QA Coverage Matrix/);
    assert.match(submittedMerge.summary, /Non-blocking UX Notes/);

    // Subcase B: stage-qa error/stall -> sandbox still torn down in finally & stage-deliver blocked
    let errTeardownCount = 0;
    let deliverCalled = false;
    const errRegistry = makeFakeRegistry({
      claude: async ({ env }) => {
        if (env.HANDOFF_ORCHESTRATE_STAGE === 'stage-deliver') deliverCalled = true;
        if (env.HANDOFF_ORCHESTRATE_STAGE === 'stage-review') {
          return { ok: true, code: 0, response: 'VERDICT: APPROVE' };
        }
        return { ok: true, code: 0, response: 'Done', externalSessionId: 'impl-err-1' };
      },
      gemini: async () => {
        throw new Error('QA harness crashed unexpectedly');
      },
    });
    const errPipeline = resolveOrchestrationPipeline({
      session: { id: 's-qa-err', action: 'orchestrate', harness: 'claude' },
      item: { id: 'FEAT-084', project: 'handoff', body: '## Proposed Plan\nReady' },
      registry: errRegistry,
      harnessDetectionCache: { installedIds: ['claude', 'gemini'] },
    });
    const errRes = await runCrossHarnessOrchestration({
      pipeline: errPipeline,
      session: {
        id: 's-qa-err',
        action: 'orchestrate',
        harness: 'claude',
        metadata: { delivery_policy: 'pr_approval' },
      },
      item: { id: 'FEAT-084', project: 'handoff', title: 'QA Err', body: '## Proposed Plan\nReady' },
      project: { slug: 'handoff', default_branch: 'v2' },
      cwd: tmpDir,
      logsDir: tmpDir,
      maxRecoveryRetries: 0,
      loadQaManifestFn: () => ({ ok: true, manifest: makeValidManifest() }),
      bootQaSandboxFn: async () => ({
        adapter: 'node-http',
        url: 'http://127.0.0.1:45679',
        tempDir: tmpDir,
        teardown: async () => {
          errTeardownCount += 1;
        },
      }),
      logger: { log() {}, error() {} },
    });

    assert.equal(errRes.ok, false);
    assert.equal(errTeardownCount, 1, 'Sandbox must tear down in finally even when stage-qa throws');
    assert.equal(deliverCalled, false, 'stage-deliver must be gated when stage-qa errors');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-084: stage-qa PASS_WITH_NOTES and unreproduced findings never trigger stage-qa-fix-1', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-qa-notes-'));
  try {
    let qaFixCalled = false;
    let submittedMerge = null;
    const registry = makeFakeRegistry({
      agy: async ({ env, onEvents }) => {
        const st = env.HANDOFF_ORCHESTRATE_STAGE;
        if (st === 'stage-qa-fix-1') qaFixCalled = true;
        if (st === 'stage-review') return { ok: true, code: 0, response: 'VERDICT: APPROVE' };
        if (st === 'stage-qa') {
          onEvents([
            {
              type: 'message',
              kind: 'tool_call',
              senderName: 'handoff-qa__qa_browser_snapshot',
              metadata: { tool: 'handoff-qa__qa_browser_snapshot', input: {} },
            },
          ]);
          return {
            ok: true,
            code: 0,
            response: `\`\`\`qa-verdict
{
  "verdict": "FAIL",
  "findings": [
    {
      "title": "Unreproduced theory about DB pool",
      "tier": "blocker",
      "tool": "qa_http_probe",
      "evidence": "Probably leaks under load"
    },
    {
      "title": "Minor focus outline contrast",
      "tier": "inconvenience",
      "tool": "qa_browser_snapshot",
      "evidence": "qa_browser_snapshot shows low-contrast focus ring on secondary button"
    }
  ]
}
\`\`\``,
          };
        }
        return { ok: true, code: 0, response: 'Done', externalSessionId: 'agy-1' };
      },
    });
    const pipeline = resolveOrchestrationPipeline({
      session: { id: 's-notes', action: 'orchestrate', harness: 'agy' },
      item: { id: 'FEAT-084', project: 'handoff', body: '## Proposed Plan\nReady' },
      registry,
      harnessDetectionCache: { installedIds: ['agy'] },
    });
    const res = await runCrossHarnessOrchestration({
      pipeline,
      session: {
        id: 's-notes',
        action: 'orchestrate',
        harness: 'agy',
        metadata: { delivery_policy: 'pr_approval' },
      },
      item: { id: 'FEAT-084', project: 'handoff', title: 'Notes test', body: '## Proposed Plan\nReady' },
      project: { slug: 'handoff', default_branch: 'v2' },
      cwd: tmpDir,
      logsDir: tmpDir,
      loadQaManifestFn: () => ({ ok: true, manifest: makeValidManifest() }),
      bootQaSandboxFn: async () => ({
        adapter: 'node-http',
        url: 'http://127.0.0.1:45680',
        tempDir: tmpDir,
        teardown: async () => {},
      }),
      inspectRepoStateFn: async () => ({ branch: 'feat/notes', headSha: '111aaaa', prUrl: '' }),
      checkReadinessFn: async () => ({
        ready: true,
        failures: [],
        branch: 'feat/notes',
        headSha: '111aaaa',
        prUrl: 'https://github.com/org/repo/pull/101',
        summary: 'Readiness OK',
      }),
      onSubmitMergeProposal: async (payload) => {
        submittedMerge = payload;
        return { proposal: { id: 'merge-notes-1' } };
      },
      logger: { log() {}, error() {} },
    });

    assert.equal(res.ok, true);
    assert.equal(qaFixCalled, false, 'Unreproduced blocker & inconvenience must NOT trigger stage-qa-fix-1');
    assert.equal(res.orchestrationMeta.qaVerdict, QA_VERDICTS.PASS_WITH_NOTES);
    assert.equal(res.orchestrationMeta.qaCounts.silenced, 1);
    assert.equal(res.orchestrationMeta.qaCounts.inconveniences, 1);
    assert.match(submittedMerge.verification, /QA Verdict: PASS_WITH_NOTES/);
    assert.match(submittedMerge.verification, /Minor focus outline contrast/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-084: bug-hunt CLI 403 fallback, proposal approval sandbox/metadata parity, and runner isBugHunt execution', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ slug: 'handoff', name: 'Handoff', defaultBranch: 'v2' });
  const agentItem = await store.getItem('AGENT-HANDOFF');
  assert.ok(agentItem);
  // Seed an existing conversational chat_id on AGENT-HANDOFF to verify bug-hunt never overwrites it
  await store.updateItem('AGENT-HANDOFF', { chat_id: 'existing-agent-chat-42' });

  // 1. Test dispatchBugHunt 403 fallback against a hardened HTTP server (directDispatch=false)
  const runnerToken = 'r'.repeat(40);
  const sessionSecret = 's'.repeat(40);
  const server = createAppServer({
    store,
    customConfig: {
      profile: 'hardened',
      features: { directDispatch: false, qaPlugins: true, handsOnAgents: false },
      runnerToken,
      auth: { username: 'admin', password: 'secret-password', sessionSecret },
    },
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // Use HandoffApiClient via runner bearer token -> POST /dispatch returns 403 -> auto-falls back to proposeDispatch
    const { HandoffApiClient } = await import('../src/core/api-client.js');
    const api = new HandoffApiClient({ serverUrl: baseUrl, runnerToken });
    const bhRes = await dispatchBugHunt(api, {
      projectSlug: 'handoff',
      message: 'Sweep UI and API',
      harness: 'claude',
    });

    assert.equal(bhRes.mode, 'proposal', '403 from directDispatch=false must auto-fall back to proposeDispatch');
    assert.equal(bhRes.targetItemId, 'QA-HANDOFF');
    assert.equal(bhRes.proposal.mode, 'dispatch');
    assert.equal(bhRes.proposal.payload.sandbox, true);
    assert.deepEqual(bhRes.proposal.payload.metadata, { qa_mode: 'bug-hunt' });

    // 2. Approve the proposal in MemoryDbStore -> verify sandbox=true & metadata.qa_mode='bug-hunt' preserved on session
    const approved = await store.approveProposal(bhRes.proposal.id, { author: 'admin' });
    assert.ok(approved.dispatchedSession);
    assert.equal(approved.dispatchedSession.sandbox, true);
    assert.equal(approved.dispatchedSession.metadata.qa_mode, 'bug-hunt');

    // Verify interAgent bus provenance cannot be spoofed by payload.metadata
    const spoofProp = await store.createProposal({
      mode: 'dispatch',
      itemId: 'AGENT-HANDOFF',
      payload: {
        target_item_id: 'AGENT-HANDOFF',
        action: 'message',
        sandbox: false,
        metadata: { bus_kind: 'spoofed', qa_mode: 'bug-hunt' },
        inter_agent: {
          source_item_id: 'AGENT-WORKSPACE',
          source_session_id: 'src-1',
          correlation_id: 'corr-1',
          hop_count: 1,
        },
      },
    });
    const spoofApproved = await store.approveProposal(spoofProp.proposal.id, { author: 'admin' });
    assert.equal(spoofApproved.dispatchedSession.metadata.bus_kind, 'agent_delegate');
    assert.equal(spoofApproved.dispatchedSession.sandbox, true);

    // Mark the spoof session cancelled so the runner claims our real bug-hunt session
    store.sessions.get(spoofApproved.dispatchedSession.id).status = 'cancelled';

    // 3. Execute the claimed bug-hunt session end-to-end through startRunnerLoop
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-qa-bughunt-'));
    let teardownCalled = 0;
    let capturedPermContext = null;
    let capturedMcpServers = null;

    const registry = makeFakeRegistry({
      gemini: async ({
        transport,
        sandbox,
        mode,
        resumeSessionId,
        mcpServers,
        onEvents,
        onPermissionRequest,
      }) => {
        assert.equal(transport, 'acp', 'Bug-hunt must force transport=acp on gemini');
        assert.equal(sandbox, true);
        assert.equal(mode, 'plan');
        assert.equal(resumeSessionId, '', 'Bug-hunt must run fresh without resuming chat_id');
        capturedMcpServers = mcpServers;

        // Verify permission request forwards stageSandbox + qaMode while keeping opts.qaMcpEnabled authoritative
        capturedPermContext = await onPermissionRequest(
          {
            toolName: 'handoff-qa__qa_http_probe',
            title: 'handoff-qa__qa_http_probe',
            kind: 'other',
            options: [
              { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
              { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
            ],
          },
          { qaMcpEnabled: true, handoffMcpEnabled: true }
        );

        onEvents([
          { type: 'conversation_id', conversationId: 'ephemeral-bughunt-conv-id' },
          {
            type: 'message',
            kind: 'tool_call',
            senderName: 'handoff-qa__qa_http_probe',
            metadata: { tool: 'handoff-qa__qa_http_probe', input: { path: '/healthz' } },
          },
        ]);
        return {
          ok: true,
          code: 0,
          externalSessionId: 'ephemeral-bughunt-conv-id',
          response: `\`\`\`qa-verdict
{
  "verdict": "PASS_WITH_NOTES",
  "summary": "Found one minor UX friction issue.",
  "findings": [
    {
      "title": "Slow empty-state render hint",
      "tier": "inconvenience",
      "tool": "qa_http_probe",
      "evidence": "qa_http_probe /healthz OK; /board missing skeleton hint"
    }
  ]
}
\`\`\``,
        };
      },
    });

    try {
      await startRunnerLoop({
        config: {
          serverUrl: baseUrl,
          runnerToken,
          runnerId: 'qa-test-runner',
          runnerName: 'qa-test-runner',
          profile: 'hardened',
          features: { qaPlugins: true },
          projects: { handoff: tmpDir },
        },
        once: true,
        logsDir: tmpDir,
        harnessRegistry: registry,
        detectHarnessesFn: async () => ({
          harnesses: [
            { id: 'claude', installed: true, defaultTransport: 'stream-json' },
            { id: 'gemini', installed: true, defaultTransport: 'stream-json' },
          ],
          installedIds: ['claude', 'gemini'],
        }),
        discoverReposFn: async () => [],
        probeQuotasFn: async () => ({}),
        detectGhFn: async () => ({ installed: false, authenticated: false }),
        loadQaManifestFn: () => ({ ok: true, manifest: makeValidManifest() }),
        discoverQaBrowserFn: () => ({ available: false, detail: 'Headless Chromium unavailable' }),
        bootQaSandboxFn: async () => ({
          adapter: 'node-http',
          url: 'http://127.0.0.1:45681',
          tempDir: tmpDir,
          logFile: path.join(tmpDir, 'sandbox.log'),
          teardown: async () => {
            teardownCalled += 1;
          },
        }),
        logger: { log() {}, error() {} },
      });

      assert.equal(teardownCalled, 1, 'Bug-hunt sandbox must be torn down in finally');
      assert.ok(
        Array.isArray(capturedMcpServers) && capturedMcpServers.some((s) => s.name === 'handoff-qa'),
        'Bug-hunt must inject handoff-qa MCP server'
      );
      assert.equal(
        capturedPermContext?.optionKind,
        'allow_once',
        'Bug-hunt QA MCP tool must be auto-allowed via qa_mcp_allowed'
      );

      const completedSession = store.sessions.get(approved.dispatchedSession.id);
      assert.equal(completedSession.status, 'completed');
      assert.equal(completedSession.external_session_id, '', 'Bug-hunt must not persist external_session_id');
      assert.equal(completedSession.metadata.orchestration.mode, 'bug_hunt');
      assert.equal(completedSession.metadata.orchestration.qaVerdict, QA_VERDICTS.PASS_WITH_NOTES);
      assert.equal(completedSession.metadata.orchestration.qaHarness, 'gemini');
      assert.equal(completedSession.metadata.orchestration.qaTransport, 'acp');

      const afterAgentItem = await store.getItem('AGENT-HANDOFF');
      assert.equal(
        afterAgentItem.chat_id,
        'existing-agent-chat-42',
        'Bug-hunt must NEVER overwrite AGENT-<SLUG> conversational chat_id'
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('FEAT-084: runBugHuntSession fails fast when qaPlugins disabled or no ACP harness installed', async () => {
  const registry = makeFakeRegistry();

  const disabledRes = await runBugHuntSession({
    session: { id: 'bh-disabled', harness: 'agy' },
    item: { id: 'AGENT-HANDOFF', project: 'handoff' },
    project: { slug: 'handoff' },
    cwd: '/tmp',
    serverFeatures: { qaPlugins: false },
    registry,
    harnessDetectionCache: { installedIds: ['agy'] },
    logger: { log() {}, error() {} },
  });
  assert.equal(disabledRes.ok, false);
  assert.match(disabledRes.error, /qaPlugins is disabled/i);

  const noAcpRes = await runBugHuntSession({
    session: { id: 'bh-noacp', harness: 'claude' },
    item: { id: 'AGENT-HANDOFF', project: 'handoff' },
    project: { slug: 'handoff' },
    cwd: '/tmp',
    liveCfg: { profile: 'standard' },
    registry,
    harnessDetectionCache: { installedIds: ['claude', 'codex'] },
    allowUninstalled: true,
    logger: { log() {}, error() {} },
  });
  assert.equal(noAcpRes.ok, false);
  assert.match(noAcpRes.error, /No ACP-capable harness/i);
});

test('FEAT-102: parseQaVerdict Proof-or-Silence gating for executedBehaviors & v2 tree steps/expected/surface in prompts', async () => {
  const verdictWithBehaviors = `Verification complete.
\`\`\`qa-verdict
{
  "verdict": "PASS",
  "summary": "Probed login behavior.",
  "executedJourneys": ["Auth: Login"],
  "executedBehaviors": [
    { "nodeId": "auth/login/valid-login", "status": "pass", "tool": "qa_http_probe" },
    { "nodeId": "auth/login/valid-login", "status": "fail", "tool": "qa_http_probe" },
    { "nodeId": "auth/login/empty-body", "status": "fail", "tool": "handoff-qa__qa_http_probe" },
    { "nodeId": "auth/login/oauth", "status": "skipped", "tool": "" },
    { "nodeId": "auth/login/spoofed-browser", "status": "pass", "tool": "qa_browser_navigate" },
    { "nodeId": "auth/login/missing-tool", "status": "pass", "tool": "" },
    { "nodeId": "auth/login/non-qa-tool", "status": "pass", "tool": "bash" },
    { "nodeId": "auth/login/bad-status", "status": "maybe", "tool": "qa_http_probe" },
    { "nodeId": "auth/login/bad\\nline", "status": "pass", "tool": "qa_http_probe" }
  ],
  "findings": []
}
\`\`\``;

  // 1. Toolless run (empty observedQaTools or omitted) MUST return executedBehaviors: []
  const zeroRes = parseQaVerdict(verdictWithBehaviors, { observedQaTools: [] });
  assert.deepEqual(zeroRes.executedBehaviors, []);
  const omittedRes = parseQaVerdict(verdictWithBehaviors);
  assert.deepEqual(omittedRes.executedBehaviors, []);

  // 2. Observed qa_http_probe keeps only valid, deduplicated, observed-tool entries (rejects spoofed qa_browser_navigate)
  const verifiedRes = parseQaVerdict(verdictWithBehaviors, {
    observedQaTools: new Set(['qa_http_probe']),
  });
  assert.deepEqual(verifiedRes.executedBehaviors, [
    { nodeId: 'auth/login/valid-login', status: 'pass', tool: 'qa_http_probe' },
    { nodeId: 'auth/login/empty-body', status: 'fail', tool: 'qa_http_probe' },
    { nodeId: 'auth/login/oauth', status: 'skipped', tool: '' },
  ]);

  // 3. Stage-QA and Bug-Hunt prompts include steps[], expected, surface, nodeId, and executedBehaviors rubric
  const v2TreeManifest = makeValidManifest({
    schemaVersion: 2,
    tree: {
      modules: [
        {
          id: 'auth',
          name: 'Authentication',
          surface: 'api',
          codePaths: ['src/auth'],
          routes: ['/login'],
          lenses: ['api-auth-sse-fuzzer'],
          features: [
            {
              id: 'login',
              name: 'Login',
              surface: 'ui',
              route: '/login',
              steps: ['Open /login form'],
              expected: 'Login form renders with CSRF token',
              behaviors: [
                {
                  id: 'valid-login',
                  nodeId: 'auth/login/valid-login',
                  title: 'Valid credentials create a session cookie',
                  surface: 'api',
                  kind: 'assertion',
                  partition: 'happy',
                  severity: 'blocker',
                  route: '/login',
                  steps: ['POST /login with valid credentials', 'Inspect Set-Cookie header'],
                  expected: 'HTTP 200 with HttpOnly session cookie',
                },
              ],
            },
          ],
        },
      ],
    },
  });

  const stageScope = scopeQaDiffToSurfaces({ diffPaths: ['src/auth/login.js'], manifest: v2TreeManifest });
  const stagePrompt = buildStageQaPrompt({
    item: { id: 'FEAT-102', title: 'Telemetry', project: 'handoff' },
    project: { slug: 'handoff', name: 'Handoff' },
    session: { id: 'sess-stage-qa' },
    manifest: v2TreeManifest,
    sandbox: { url: 'http://127.0.0.1:4111', adapter: 'node-http' },
    scope: stageScope,
    targetBranch: 'v2',
  });
  assert.match(stagePrompt, /"executedBehaviors"/);
  assert.match(stagePrompt, /`auth\/login\/valid-login`/);
  assert.match(stagePrompt, /surface: `api`/);
  assert.match(stagePrompt, /POST \/login with valid credentials/);
  assert.match(stagePrompt, /HTTP 200 with HttpOnly session cookie/);

  // 4. runCrossHarnessOrchestration persists executedBehaviors into qaCoverage.matrix & qaExecutedBehaviors
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-feat102-stageqa-'));
  try {
    const registry = makeFakeRegistry({
      agy: async (opts) => {
        if (opts.prompt.includes('Adversarial QA Verifier')) {
          opts.onEvents?.([
            {
              type: 'message',
              kind: 'tool_call',
              senderName: 'handoff-qa__qa_http_probe',
              metadata: { tool: 'handoff-qa__qa_http_probe', input: { path: '/login' } },
            },
          ]);
          return {
            ok: true,
            code: 0,
            response: verdictWithBehaviors,
          };
        }
        if (opts.prompt.includes('Independent Code Reviewer')) {
          return { ok: true, code: 0, response: 'LGTM\nVerdict: APPROVE' };
        }
        return { ok: true, code: 0, response: 'Done.' };
      },
    });

    const pipeline = resolveOrchestrationPipeline({
      session: { id: 'sess-orch-102', action: 'orchestrate', harness: 'agy' },
      item: { id: 'FEAT-102', project: 'handoff', body: '## Proposed Plan\nReady' },
      orchestrationConfig: normalizeOrchestrationConfig({
        plan: { enabled: false },
        review: { enabled: true, maxCycles: 0 },
        qa: { enabled: true },
      }),
      registry,
      harnessDetectionCache: { installedIds: ['agy'] },
    });

    const orchRes = await runCrossHarnessOrchestration({
      pipeline,
      session: {
        id: 'sess-orch-102',
        action: 'orchestrate',
        harness: 'agy',
        metadata: { delivery_policy: 'branch_only' },
      },
      item: {
        id: 'FEAT-102',
        title: 'Telemetry',
        project: 'handoff',
        code_branch: 'feat/test',
        body: '## Proposed Plan\nReady',
      },
      project: { slug: 'handoff', name: 'Handoff', default_branch: 'v2' },
      cwd: tmpDir,
      logsDir: tmpDir,
      sleepFn: async () => {},
      loadQaManifestFn: () => ({ ok: true, exists: true, manifest: v2TreeManifest }),
      discoverQaBrowserFn: () => ({ available: false, detail: 'test' }),
      bootQaSandboxFn: async () => ({
        adapter: 'node-http',
        url: 'http://127.0.0.1:45689',
        tempDir: tmpDir,
        teardown: async () => {},
      }),
      collectGitDiffPathsFn: () => ({ ok: true, paths: ['src/auth/login.js'] }),
      inspectRepoStateFn: async () => ({
        branch: 'feat/test',
        headSha: 'abc1234',
        dirty: false,
        remoteSynced: true,
        prUrl: '',
      }),
      logger: { log() {}, error() {} },
    });

    assert.equal(orchRes.ok, true);
    assert.deepEqual(orchRes.orchestrationMeta.qaExecutedBehaviors, [
      { nodeId: 'auth/login/valid-login', status: 'pass', tool: 'qa_http_probe' },
      { nodeId: 'auth/login/empty-body', status: 'fail', tool: 'qa_http_probe' },
      { nodeId: 'auth/login/oauth', status: 'skipped', tool: '' },
    ]);
    assert.deepEqual(
      orchRes.orchestrationMeta.qaCoverage.matrix.executedBehaviors,
      orchRes.orchestrationMeta.qaExecutedBehaviors
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

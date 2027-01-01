import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createAppServer } from '../src/server.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { createDefaultHarnessRegistry } from '../src/core/harnesses/index.js';
import {
  resolveOrchestrationPipeline,
  runCrossHarnessOrchestration,
  runPlanWithReview,
  runQuickWorkWithReview,
  inspectGitAndPrState,
  checkPrMergeReadiness,
  extractPrUrlFromText,
} from '../src/core/cross-harness-orchestrator.js';
import {
  buildPlanReviewStagePrompt,
  buildReviewStagePrompt,
} from '../src/core/orchestrator.js';
import { MemoryDbStore } from './helpers/memory-db-store.js';

function makeMockAdapter(harnessId, handler) {
  return {
    id: harnessId,
    defaultTransport: 'stream-json',
    defaultCommand: harnessId,
    runTurn: async (opts) => handler(opts),
  };
}

function makeBaseTargets({ plannerHandler, reviewHandler, exploreHandler = null, implementHandler = null } = {}) {
  const plannerTarget = {
    stage: 'plan',
    enabled: true,
    harness: 'claude',
    requestedHarness: 'claude',
    model: 'claude-sonnet-4-5',
    reasoningEffort: 'high',
    transport: 'stream-json',
    command: 'claude',
    adapter: makeMockAdapter('claude', plannerHandler || implementHandler),
    fallbackReason: '',
  };
  const reviewTarget = {
    stage: 'review',
    enabled: true,
    harness: 'codex',
    requestedHarness: 'codex',
    model: 'gpt-5.1-codex-mini',
    reasoningEffort: '',
    transport: 'stream-json',
    command: 'codex',
    adapter: makeMockAdapter('codex', reviewHandler),
    fallbackReason: '',
  };
  const exploreTarget = {
    stage: 'explore',
    enabled: Boolean(exploreHandler),
    harness: 'gemini',
    requestedHarness: 'gemini',
    model: 'gemini-2.5-flash',
    reasoningEffort: '',
    transport: 'stream-json',
    command: 'gemini',
    adapter: exploreHandler ? makeMockAdapter('gemini', exploreHandler) : null,
    fallbackReason: '',
  };
  return { plannerTarget, reviewTarget, exploreTarget };
}

const sampleItem = {
  id: 'FEAT-037',
  project: 'handoff',
  type: 'feature',
  status: 'todo',
  priority: 'high',
  title: 'Independent Plan Reviewer & Post-Review Merge Gate',
  body: 'Add plan review and post-review merge approval.',
};

const sampleProject = {
  slug: 'handoff',
  name: 'Handoff',
  default_branch: 'v2',
  repo: 'https://github.com/Breakpoint23/handoff',
};

async function startTestServer(store, customConfig = {}) {
  const server = createAppServer({ store, customConfig });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test('runPlanWithReview: Stage 1 Planner -> Stage 2 Independent Plan Reviewer APPROVE returns primary plan with compact verdict footer', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-plan-approve-'));
  const calls = [];
  const emittedEvents = [];

  try {
    const { plannerTarget, reviewTarget } = makeBaseTargets({
      plannerHandler: async (opts) => {
        calls.push({ stage: opts.env.HANDOFF_ORCHESTRATE_STAGE, harness: 'claude', sandbox: opts.sandbox, mode: opts.mode, resume: opts.resumeSessionId });
        opts.onEvents?.([{ type: 'conversation_id', conversationId: 'plan-sess-1' }]);
        return {
          ok: true,
          code: 0,
          externalSessionId: 'plan-sess-1',
          model: 'claude-sonnet-4-5',
          response:
            '### Implementation Plan\n1. Reuse `parseReviewVerdict` in `src/core/orchestrator.js` and preserve existing stage contracts.\n2. Add unit tests in `test/orchestrator.test.js` and verify with `npm test`.',
          usage: { input_tokens: 1000, output_tokens: 250, total_tokens: 1250 },
          numTurns: 1,
          durationMs: 120,
        };
      },
      reviewHandler: async (opts) => {
        calls.push({ stage: opts.env.HANDOFF_ORCHESTRATE_STAGE, harness: 'codex', sandbox: opts.sandbox, mode: opts.mode, resume: opts.resumeSessionId, prompt: opts.prompt });
        // Reviewer's conversation_id must NOT overwrite Stage 1's conversation_id
        opts.onEvents?.([{ type: 'conversation_id', conversationId: 'reviewer-sess-should-not-leak' }]);
        return {
          ok: true,
          code: 0,
          externalSessionId: 'rev-plan-1',
          model: 'gpt-5.1-codex-mini',
          response: 'VERDICT: APPROVE\n- Verified file paths and helper reuse.',
          usage: { input_tokens: 500, output_tokens: 80, total_tokens: 580 },
          numTurns: 1,
          durationMs: 90,
        };
      },
    });

    const res = await runPlanWithReview({
      plannerTarget,
      reviewTarget,
      planPrompt: 'Draft a plan for FEAT-037',
      session: { id: 'sess-plan-1', harness: 'claude', action: 'plan', user_message: 'Plan FEAT-037' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      mode: 'auto',
      sandbox: false,
      onEvents: (evs) => emittedEvents.push(...evs),
      logger: { log() {}, error() {} },
    });

    assert.equal(res.ok, true);
    assert.equal(res.externalSessionId, 'plan-sess-1');
    assert.equal(res.usage.total_tokens, 1830);
    assert.equal(res.orchestrationMeta.mode, 'plan_review');
    assert.equal(res.orchestrationMeta.reviewerVerdict, 'APPROVE');
    assert.equal(res.orchestrationMeta.revised, false);
    assert.deepEqual(
      calls.map((c) => `${c.stage}:${c.harness}:sandbox=${c.sandbox}:mode=${c.mode}:resume=${c.resume}`),
      [
        'stage-plan:claude:sandbox=false:mode=auto:resume=',
        'stage-plan-review:codex:sandbox=true:mode=plan:resume=',
      ]
    );
    assert.match(calls[1].prompt, /Reuse `parseReviewVerdict`/);
    assert.ok(res.response.startsWith('### Implementation Plan'));
    assert.match(res.response, /Plan Review \(`APPROVE`\)/);
    assert.match(res.response, /codex \/ gpt-5\.1-codex-mini/);

    // Verify reviewer conversation_id was filtered out of top-level events
    const convEvents = emittedEvents.filter((e) => e.type === 'conversation_id');
    assert.deepEqual(convEvents.map((e) => e.conversationId), ['plan-sess-1']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runPlanWithReview: CHANGES_REQUESTED triggers exactly 1 Stage 2b Plan Revision resuming Stage 1 externalSessionId', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-plan-revise-'));
  const calls = [];

  try {
    const { plannerTarget, reviewTarget } = makeBaseTargets({
      plannerHandler: async (opts) => {
        const stage = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        calls.push({ stage, harness: 'claude', resume: opts.resumeSessionId, prompt: opts.prompt });
        if (stage === 'stage-plan') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'planner-ext-42',
            response:
              '### Draft Plan v1\n1. Edit `src/core/orchestrator.js` to add plan revision helpers.\n2. Verification: run `npm test` to validate orchestration tests.',
            usage: { input_tokens: 800, output_tokens: 200, total_tokens: 1000 },
            numTurns: 1,
            durationMs: 100,
          };
        }
        if (stage === 'stage-plan-revise') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'planner-ext-42',
            response:
              '### Finalized Plan v2\n1. Edit `src/core/orchestrator.js`.\n2. Handle reviewer quota fallback cleanly.\n3. Add full unit tests and verify with `npm test`.',
            usage: { input_tokens: 600, output_tokens: 250, total_tokens: 850 },
            numTurns: 1,
            durationMs: 110,
          };
        }
        throw new Error(`Unexpected planner stage: ${stage}`);
      },
      reviewHandler: async (opts) => {
        const stage = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        calls.push({ stage, harness: 'codex', resume: opts.resumeSessionId });
        if (stage === 'stage-plan-review-2') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'plan-rev-100',
            response: 'VERDICT: APPROVE\n- Revised plan covers quota fallback cleanly.',
            usage: { input_tokens: 300, output_tokens: 50, total_tokens: 350 },
            numTurns: 1,
            durationMs: 60,
          };
        }
        return {
          ok: true,
          code: 0,
          externalSessionId: 'plan-rev-99',
          response: 'VERDICT: CHANGES_REQUESTED\n- Missing graceful fallback when reviewer hits quota.',
          usage: { input_tokens: 400, output_tokens: 100, total_tokens: 500 },
          numTurns: 1,
          durationMs: 80,
        };
      },
    });

    const res = await runPlanWithReview({
      plannerTarget,
      reviewTarget,
      planPrompt: 'Create plan',
      session: { id: 'sess-plan-2', harness: 'claude', action: 'plan', user_message: 'Plan it' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      logger: { log() {}, error() {} },
    });

    assert.equal(res.ok, true);
    assert.equal(res.externalSessionId, 'planner-ext-42');
    assert.equal(res.orchestrationMeta.reviewerVerdict, 'APPROVE');
    assert.equal(res.orchestrationMeta.revised, true);
    assert.equal(res.usage.total_tokens, 2700);

    // Strictly 4 stages: Planner -> Plan Reviewer -> 1x Plan Reviser -> 1x Post-Revision Plan Re-Review (G4)
    assert.deepEqual(
      calls.map((c) => `${c.stage}:${c.harness}:resume=${c.resume}`),
      [
        'stage-plan:claude:resume=',
        'stage-plan-review:codex:resume=',
        'stage-plan-revise:claude:resume=planner-ext-42',
        'stage-plan-review-2:codex:resume=',
      ]
    );
    assert.match(calls[2].prompt, /Missing graceful fallback when reviewer hits quota/);
    assert.ok(res.response.startsWith('### Finalized Plan v2'), 'Revised plan must be the primary body');
    assert.doesNotMatch(res.response, /Draft Plan v1/);
    assert.match(res.response, /Plan Review \(`APPROVE` after revision\)/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runPlanWithReview: gracefully falls back to Stage 1 plan when Plan Reviewer fails or hits quota', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-plan-fallback-'));

  try {
    // Case A: Reviewer hits HTTP 429 / quota exhausted
    const quotaTargets = makeBaseTargets({
      plannerHandler: async () => ({
        ok: true,
        code: 0,
        externalSessionId: 'plan-quota-1',
        response:
          '### Solid Stage 1 Plan\n1. Update `src/core/cross-harness-orchestrator.js` with fallback telemetry.\n2. Verification: run `npm test` and syntax checks.',
        usage: { input_tokens: 700, output_tokens: 150, total_tokens: 850 },
        numTurns: 1,
        durationMs: 90,
      }),
      reviewHandler: async () => ({
        ok: false,
        code: 1,
        error: 'HTTP 429 rate limit exceeded: weekly quota exhausted',
        stderr: '429 Too Many Requests',
        response: '',
        durationMs: 40,
      }),
    });

    const quotaRes = await runPlanWithReview({
      plannerTarget: quotaTargets.plannerTarget,
      reviewTarget: quotaTargets.reviewTarget,
      planPrompt: 'Plan with fallback',
      session: { id: 'sess-plan-quota', harness: 'claude', action: 'plan' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      logger: { log() {}, error() {} },
    });

    assert.equal(quotaRes.ok, true, 'Plan run must succeed despite reviewer quota error');
    assert.equal(quotaRes.quotaAlert, null, 'Reviewer quota must NOT fail or poison overall plan session');
    assert.equal(quotaRes.externalSessionId, 'plan-quota-1');
    assert.equal(quotaRes.orchestrationMeta.reviewerVerdict, 'UNREVIEWED');
    assert.equal(quotaRes.orchestrationMeta.unreviewedPlan, true);
    assert.ok(quotaRes.response.startsWith('### Solid Stage 1 Plan'));
    assert.match(quotaRes.response, /Plan Review \(`UNREVIEWED`\)/);
    assert.match(quotaRes.response, /UNREVIEWED/i);

    // Case B: Reviewer throws / exits non-zero
    const crashTargets = makeBaseTargets({
      plannerHandler: async () => ({
        ok: true,
        code: 0,
        externalSessionId: 'plan-crash-1',
        response:
          '### Stage 1 Plan Surviving Reviewer Crash\n1. Modify `src/core/orchestrator.js` for resilient parsing.\n2. Verification: run `npm test` to confirm pass.',
        numTurns: 1,
        durationMs: 70,
      }),
      reviewHandler: async () => {
        throw new Error('spawn codex ENOENT');
      },
    });

    const crashRes = await runPlanWithReview({
      plannerTarget: crashTargets.plannerTarget,
      reviewTarget: crashTargets.reviewTarget,
      planPrompt: 'Plan with crash fallback',
      session: { id: 'sess-plan-crash', harness: 'claude', action: 'plan' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      logger: { log() {}, error() {} },
    });

    assert.equal(crashRes.ok, true);
    assert.equal(crashRes.quotaAlert, null);
    assert.equal(crashRes.orchestrationMeta.reviewerVerdict, 'UNREVIEWED');
    assert.equal(crashRes.orchestrationMeta.unreviewedPlan, true);
    assert.match(crashRes.orchestrationMeta.reviewSkippedReason, /spawn codex ENOENT/);
    assert.ok(crashRes.response.startsWith('### Stage 1 Plan Surviving Reviewer Crash'));
    assert.match(crashRes.response, /Plan Review \(`UNREVIEWED`\)/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Runner integration: ticket plan routes through runPlanWithReview when review.enabled=true, skips when review.enabled=false, and never runs on Agent Advisor chat', async () => {
  const store = new MemoryDbStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-runner-plan-rev-'));
  const repoDir = path.join(tmpRoot, 'handoff');
  fs.mkdirSync(repoDir, { recursive: true });

  const { server, baseUrl } = await startTestServer(store, {
    runnerToken: 'tok-plan-rev',
    auth: { username: 'admin', password: '', passwordHash: '', sessionSecret: 'test-secret' },
  });

  const mockDetect = async () => ({
    defaultHarness: 'claude',
    installedIds: ['agy', 'claude', 'codex', 'gemini'],
    harnesses: createDefaultHarnessRegistry()
      .getStaticCatalog()
      .map((h) => ({ ...h, installed: true, authenticated: true })),
  });

  try {
    await store.createProject({
      name: 'Handoff',
      slug: 'handoff',
      default_branch: 'v2',
      default_harness: 'claude',
      default_model: 'claude-sonnet-4-5',
    });

    // Configure review.enabled = true on codex
    await store.updateHarnessSettings({
      defaultHarness: 'claude',
      defaultModel: 'claude-sonnet-4-5',
      orchestration: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          explore: { enabled: true, harness: 'gemini', model: 'gemini-2.5-flash' },
          implement: { enabled: true, harness: 'claude', model: 'claude-sonnet-4-5' },
          review: { enabled: true, harness: 'codex', model: 'gpt-5.1-codex-mini' },
        },
      },
    });

    // 1. Ticket action=plan with stages.review.enabled=true -> Stage 1 -> Stage 2 -> Stage 2b
    const item1 = await store.createItem({
      project: 'handoff',
      type: 'feature',
      title: 'Reviewed Plan Ticket',
      body: 'Need reviewed plan.',
    });
    const disp1 = await fetch(`${baseUrl}/api/items/${item1.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'plan', message: 'Design this cleanly' }),
    });
    assert.equal(disp1.status, 201);
    const { session: sess1 } = await disp1.json();

    const calls1 = [];
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'tok-plan-rev',
        runnerId: 'runner-plan-1',
        projectPaths: { handoff: repoDir },
        runner: { maxConcurrency: 1, harness: 'claude' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs-1'),
      detectHarnessesFn: mockDetect,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      spawnFn: async (opts) => {
        const stage = opts.env?.HANDOFF_ORCHESTRATE_STAGE || 'single-turn';
        calls1.push(`${stage}:${opts.harness}`);
        if (stage === 'stage-plan') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'c-plan-1',
            response:
              '### Initial Plan\n- Update `src/core/orchestrator.js` to handle plan review.\n- Verification: run `npm test` and syntax checks.',
            numTurns: 1,
            durationMs: 50,
          };
        }
        if (stage === 'stage-plan-review') {
          return { ok: true, code: 0, externalSessionId: 'x-rev-1', response: 'VERDICT: CHANGES_REQUESTED\n- Add tests.', numTurns: 1, durationMs: 40 };
        }
        if (stage === 'stage-plan-revise') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'c-plan-1',
            response:
              '### Final Plan\n- Update `src/core/orchestrator.js`.\n- Add unit tests in `test/orchestrator.test.js` and run `npm test`.',
            numTurns: 1,
            durationMs: 50,
          };
        }
        if (stage === 'stage-plan-review-2') {
          return { ok: true, code: 0, externalSessionId: 'x-rev-2', response: 'VERDICT: APPROVE\n- Unit tests included.', numTurns: 1, durationMs: 35 };
        }
        throw new Error(`Unexpected stage ${stage}`);
      },
      logger: { log() {}, error() {} },
    });

    assert.deepEqual(calls1, [
      'stage-plan:claude',
      'stage-plan-review:codex',
      'stage-plan-revise:claude',
      'stage-plan-review-2:codex',
    ]);
    const completed1 = await store.getSession(sess1.id);
    assert.equal(completed1.status, 'completed');
    assert.equal(completed1.metadata.orchestration.mode, 'plan_review');
    assert.equal(completed1.metadata.orchestration.revised, true);
    const props1 = await store.listProposals({ itemId: item1.id, status: 'pending' });
    assert.equal(props1.length, 1);
    assert.equal(props1[0].mode, 'plan');
    assert.match(props1[0].payload.append_note, /#### Proposed Plan\n\n### Final Plan/);
    assert.match(props1[0].payload.append_note, /Plan Review \(`APPROVE` after revision\)/);

    // 2. Project Agent Advisor chat (action='message') stays single-turn with zero extra overhead,
    //    while Project Agent Research & Plan (action='plan') runs Stage 1 -> Stage 2 -> Stage 2b with plan_scope='agent'
    const agentItem = await store.ensureProjectAgent('handoff');
    const dispAdvisor = await fetch(`${baseUrl}/api/items/${agentItem.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'message', content: 'Advise on backlog', sandbox: true }),
    });
    assert.equal(dispAdvisor.status, 201);

    const callsAdvisor = [];
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'tok-plan-rev',
        runnerId: 'runner-plan-agent-advisor',
        projectPaths: { handoff: repoDir },
        runner: { maxConcurrency: 1, harness: 'claude' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs-agent-advisor'),
      detectHarnessesFn: mockDetect,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      spawnFn: async (opts) => {
        callsAdvisor.push(`${opts.env?.HANDOFF_ORCHESTRATE_STAGE || 'single-turn'}:${opts.harness}`);
        return { ok: true, code: 0, externalSessionId: 'agent-chat-1', response: 'Advisor advice only.', numTurns: 1, durationMs: 30 };
      },
      logger: { log() {}, error() {} },
    });
    assert.deepEqual(callsAdvisor, ['single-turn:claude']);
    assert.equal(
      (await store.listProposals({ itemId: agentItem.id, status: 'pending' })).length,
      0,
      'Advisor action=message must not create a plan proposal'
    );

    const dispAgentPlan = await fetch(`${baseUrl}/api/items/${agentItem.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'plan', content: 'Research auth architecture and propose tickets' }),
    });
    assert.equal(dispAgentPlan.status, 201);
    const { session: agentPlanSess } = await dispAgentPlan.json();
    assert.equal(agentPlanSess.sandbox, true, 'Agent action=plan must be strictly sandboxed');

    const callsAgentPlan = [];
    const agentPlanStageArgs = [];
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'tok-plan-rev',
        runnerId: 'runner-plan-agent',
        projectPaths: { handoff: repoDir },
        runner: { maxConcurrency: 1, harness: 'claude' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs-agent'),
      detectHarnessesFn: mockDetect,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      spawnFn: async (opts) => {
        const stage = opts.env?.HANDOFF_ORCHESTRATE_STAGE || 'single-turn';
        const args = Array.isArray(opts.args) ? opts.args : [];
        const joinedArgs = args.join(' ');
        callsAgentPlan.push(`${stage}:${opts.harness}`);
        agentPlanStageArgs.push({ stage, harness: opts.harness, args, joinedArgs });
        if (stage === 'stage-plan') {
          assert.match(joinedArgs, /RESEARCH & PLAN \(STRICTLY READ-ONLY/);
          assert.match(joinedArgs, /Proposed Ticket Breakdown/);
          assert.match(joinedArgs, /--permission-mode plan/);
          return {
            ok: true,
            code: 0,
            externalSessionId: 'agent-plan-1',
            response: [
              '## 0. Intent & Interaction Brief',
              '- Daily workflow: Admin triggers auth plan review.',
              '## 1. External Research & Synthesis',
              '- Reviewed OAuth 2.1 and RFC 9700 security guidelines.',
              '## 2. Architecture & Analysis',
              '- Reuse `src/core/auth.js` and `src/server.js` middleware.',
              '## 3. Options & Trade-offs',
              '- Option A (Recommended): Cookie sessions with CSRF token.',
              '## 4. Risks, Failure Modes & Verification',
              '- Verify with `npm test` and syntax checks.',
              '## 5. Proposed Ticket Breakdown',
              '1. Ticket A: Auth middleware hardening',
            ].join('\n'),
            numTurns: 1,
            durationMs: 40,
          };
        }
        if (stage === 'stage-plan-review') {
          assert.match(joinedArgs, /Objective Agent Research & Plan Review Rubric/);
          assert.match(joinedArgs, /read-only/);
          return {
            ok: true,
            code: 0,
            externalSessionId: 'agent-rev-1',
            response: 'VERDICT: CHANGES_REQUESTED\n- Add dependency order between Ticket A and Ticket B.',
            numTurns: 1,
            durationMs: 30,
          };
        }
        if (stage === 'stage-plan-revise') {
          assert.match(joinedArgs, /--resume agent-plan-1/);
          assert.match(joinedArgs, /--permission-mode plan/);
          return {
            ok: true,
            code: 0,
            externalSessionId: 'agent-plan-1',
            response:
              '### Finalized Research & Plan\n### Proposed Ticket Breakdown\n1. Ticket A (branch_only)\n2. Ticket B (depends on #1, pr_approval)',
            numTurns: 1,
            durationMs: 35,
          };
        }
        if (stage === 'stage-plan-review-2') {
          assert.match(joinedArgs, /Objective Agent Research & Plan Review Rubric/);
          assert.match(joinedArgs, /read-only/);
          return {
            ok: true,
            code: 0,
            externalSessionId: 'agent-rev-2',
            response: 'VERDICT: APPROVE\n- Ticket ordering is clear.',
            numTurns: 1,
            durationMs: 25,
          };
        }
        throw new Error(`Unexpected agent plan stage ${stage}`);
      },
      logger: { log() {}, error() {} },
    });
    assert.deepEqual(callsAgentPlan, [
      'stage-plan:claude',
      'stage-plan-review:codex',
      'stage-plan-revise:claude',
      'stage-plan-review-2:codex',
    ]);
    assert.equal(agentPlanStageArgs.length, 4);
    const completedAgentPlan = await store.getSession(agentPlanSess.id);
    assert.equal(completedAgentPlan.status, 'completed');
    assert.equal(completedAgentPlan.metadata.orchestration.planScope, 'agent');
    assert.equal(completedAgentPlan.metadata.orchestration.revised, true);
    const agentPlanProps = await store.listProposals({ itemId: agentItem.id, status: 'pending' });
    assert.equal(agentPlanProps.length, 1);
    assert.equal(agentPlanProps[0].mode, 'plan');
    assert.equal(agentPlanProps[0].payload.plan_scope, 'agent');
    assert.match(agentPlanProps[0].title, /Research & Plan for Handoff/);
    assert.match(agentPlanProps[0].payload.append_note, /Finalized Research & Plan/);
    assert.match(agentPlanProps[0].payload.append_note, /Plan Review \(`APPROVE` after revision\)/);

    // 3. Ticket action=plan with stages.review.enabled=false -> single-turn adapter.runTurn
    await store.updateHarnessSettings({
      defaultHarness: 'claude',
      defaultModel: 'claude-sonnet-4-5',
      orchestration: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          explore: { enabled: true, harness: 'gemini', model: 'gemini-2.5-flash' },
          implement: { enabled: true, harness: 'claude', model: 'claude-sonnet-4-5' },
          review: { enabled: false, harness: 'codex', model: 'gpt-5.1-codex-mini' },
        },
      },
    });
    const item2 = await store.createItem({
      project: 'handoff',
      type: 'feature',
      title: 'Unreviewed Plan Ticket',
      body: 'Review disabled.',
    });
    await fetch(`${baseUrl}/api/items/${item2.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'plan', message: 'Draft quick plan' }),
    });

    const calls2 = [];
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'tok-plan-rev',
        runnerId: 'runner-plan-2',
        projectPaths: { handoff: repoDir },
        runner: { maxConcurrency: 1, harness: 'claude' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs-2'),
      detectHarnessesFn: mockDetect,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      spawnFn: async (opts) => {
        calls2.push(`${opts.env?.HANDOFF_ORCHESTRATE_STAGE || 'single-turn'}:${opts.harness}`);
        return {
          ok: true,
          code: 0,
          externalSessionId: 'c-plan-2',
          response:
            '### Direct Plan\n- Update `src/core/orchestrator.js` directly with minimal diff.\n- Verification: run `npm test` and syntax checks.',
          numTurns: 1,
          durationMs: 30,
        };
      },
      logger: { log() {}, error() {} },
    });

    // FEAT-110: action=plan runs unconditionally through runPlanWithReview even when review is disabled,
    // executing Stage 1 (`stage-plan`) without invoking Stage 2 Plan Review or appending a Plan Review footer.
    assert.deepEqual(calls2, ['stage-plan:claude']);
    const props2 = await store.listProposals({ itemId: item2.id, status: 'pending' });
    assert.equal(props2.length, 1);
    assert.equal(props2[0].mode, 'plan');
    assert.doesNotMatch(props2[0].payload.append_note, /Plan Review/);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('runCrossHarnessOrchestration: post-review delivery & merge proposal fire only AFTER Stage 3 / Stage 3b completes with final branch, SHA, PR URL, and verdict', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-merge-gate-'));
  const timeline = [];
  const mergeSubmissions = [];

  try {
    const { plannerTarget: implementTarget, reviewTarget, exploreTarget } = makeBaseTargets({
      implementHandler: async (opts) => {
        const stage = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        timeline.push(stage);
        if (stage === 'stage-implement') {
          assert.match(opts.prompt, /Do NOT run `git push`, `gh pr create`, or `propose-merge`/i);
          assert.equal(mergeSubmissions.length, 0, 'Merge proposal must NOT be submitted before Stage 3 review');
          return {
            ok: true,
            code: 0,
            externalSessionId: 'impl-sess-1',
            response: 'Committed locally on feat/feat-037.',
            numTurns: 2,
            durationMs: 120,
          };
        }
        if (stage === 'stage-implement-fix-1') {
          assert.equal(mergeSubmissions.length, 0, 'Merge proposal must NOT be submitted before Stage 3b finishes');
          return {
            ok: true,
            code: 0,
            externalSessionId: 'impl-sess-1',
            response: 'Fixed review issue locally on feat/feat-037.',
            numTurns: 1,
            durationMs: 90,
          };
        }
        if (stage === 'stage-deliver') {
          assert.equal(opts.resumeSessionId, 'impl-sess-1');
          assert.equal(mergeSubmissions.length, 0, 'Merge proposal must NOT be submitted before Stage 4 delivery finishes');
          return {
            ok: true,
            code: 0,
            externalSessionId: 'impl-sess-1',
            response: 'Pushed feat/feat-037 and opened PR https://github.com/Breakpoint23/handoff/pull/10',
            numTurns: 1,
            durationMs: 60,
          };
        }
        throw new Error(`Unexpected implement stage: ${stage}`);
      },
      reviewHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        timeline.push(st);
        if (st === 'stage-review-2') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'rev-sess-2',
            response: 'VERDICT: APPROVE\n- Missing PR URL guard verified.',
            numTurns: 1,
            durationMs: 60,
          };
        }
        return {
          ok: true,
          code: 0,
          externalSessionId: 'rev-sess-1',
          response: 'VERDICT: CHANGES_REQUESTED\n- Guard missing PR URL.',
          numTurns: 1,
          durationMs: 70,
        };
      },
    });

    const res = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          explore: { ...exploreTarget, enabled: false },
          implement: implementTarget,
          review: reviewTarget,
        },
      },
      session: {
        id: 'sess-merge-gate',
        harness: 'claude',
        action: 'orchestrate',
        metadata: {
          delivery_policy: 'pr_approval',
          target_branch: 'v2',
          batch_items: ['FEAT-036', 'FEAT-037'],
        },
      },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      inspectRepoStateFn: async () => ({
        branch: 'feat/feat-037-plan-reviewer-merge-gate',
        headSha: 'abc1234',
        prUrl: 'https://github.com/Breakpoint23/handoff/pull/10',
      }),
      onSubmitMergeProposal: async (payload) => {
        timeline.push('submit-merge-proposal');
        mergeSubmissions.push(payload);
        return { proposal: { id: 'prop-merge-1' } };
      },
      logger: { log() {}, error() {} },
    });

    assert.equal(res.ok, true);
    assert.deepEqual(timeline, [
      'stage-implement',
      'stage-review',
      'stage-implement-fix-1',
      'stage-review-2',
      'stage-deliver',
      'submit-merge-proposal',
    ]);
    assert.equal(mergeSubmissions.length, 1);
    const sub = mergeSubmissions[0];
    assert.equal(sub.mode, 'merge');
    assert.equal(sub.itemId, 'FEAT-037');
    assert.equal(sub.codeBranch, 'feat/feat-037-plan-reviewer-merge-gate');
    assert.equal(sub.targetBranch, 'v2');
    assert.equal(sub.headSha, 'abc1234');
    assert.equal(sub.codePr, 'https://github.com/Breakpoint23/handoff/pull/10');
    assert.deepEqual(sub.batchItems, ['FEAT-036', 'FEAT-037']);
    assert.equal(sub.reviewerVerdict, 'APPROVE');
    assert.match(sub.verification, /APPROVE \(after 1 fix cycle\)/);
    assert.match(sub.summary, /abc1234/);
    assert.equal(res.orchestrationMeta.mergeProposalSubmitted, true);
    assert.equal(res.orchestrationMeta.mergeProposalId, 'prop-merge-1');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runCrossHarnessOrchestration: never submits merge proposal on NEEDS APPROVAL, branch_only, or Stage 3 failure', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-no-merge-'));

  try {
    // Case 1: NEEDS APPROVAL short-circuit in Stage 2
    let mergeCalls = 0;
    const t1 = makeBaseTargets({
      implementHandler: async () => ({
        ok: true,
        code: 0,
        response: 'NEEDS APPROVAL: Should we drop column legacy_x?',
        durationMs: 30,
      }),
      reviewHandler: async () => {
        throw new Error('Review must not run after NEEDS APPROVAL');
      },
    });
    const r1 = await runCrossHarnessOrchestration({
      pipeline: { engine: 'runner', maxReviewCycles: 1, stages: { explore: { ...t1.exploreTarget, enabled: false }, implement: t1.plannerTarget, review: t1.reviewTarget } },
      session: { id: 's-na', harness: 'claude', action: 'orchestrate', metadata: { delivery_policy: 'pr_approval' } },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      onSubmitMergeProposal: async () => { mergeCalls += 1; },
      logger: { log() {}, error() {} },
    });
    assert.equal(r1.ok, true);
    assert.match(r1.response, /NEEDS APPROVAL:/);
    assert.equal(mergeCalls, 0);
    assert.equal(r1.orchestrationMeta.mergeProposalSubmitted, false);

    // Case 2: branch_only delivery policy
    const t2 = makeBaseTargets({
      implementHandler: async () => ({
        ok: true,
        code: 0,
        response: 'Pushed checkpoint branch.',
        durationMs: 30,
      }),
      reviewHandler: async () => ({
        ok: true,
        code: 0,
        response: 'VERDICT: APPROVE\n- Clean checkpoint.',
        durationMs: 25,
      }),
    });
    const r2 = await runCrossHarnessOrchestration({
      pipeline: { engine: 'runner', maxReviewCycles: 1, stages: { explore: { ...t2.exploreTarget, enabled: false }, implement: t2.plannerTarget, review: t2.reviewTarget } },
      session: { id: 's-br', harness: 'claude', action: 'orchestrate', metadata: { delivery_policy: 'branch_only' } },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      onSubmitMergeProposal: async () => { mergeCalls += 1; },
      logger: { log() {}, error() {} },
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.orchestrationMeta.reviewerVerdict, 'APPROVE');
    assert.equal(mergeCalls, 0, 'branch_only must never submit merge proposal');

    // Case 3: Stage 3 review fails (non-zero exit)
    const t3 = makeBaseTargets({
      implementHandler: async () => ({ ok: true, code: 0, response: 'Implemented.', durationMs: 30 }),
      reviewHandler: async () => ({ ok: false, code: 1, error: 'Reviewer crashed', response: '', durationMs: 20 }),
    });
    const r3 = await runCrossHarnessOrchestration({
      pipeline: { engine: 'runner', maxReviewCycles: 1, stages: { explore: { ...t3.exploreTarget, enabled: false }, implement: t3.plannerTarget, review: t3.reviewTarget } },
      session: { id: 's-fail', harness: 'claude', action: 'orchestrate', metadata: { delivery_policy: 'pr_approval' } },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      onSubmitMergeProposal: async () => { mergeCalls += 1; },
      logger: { log() {}, error() {} },
    });
    assert.equal(r3.ok, false);
    assert.equal(mergeCalls, 0, 'Failed Stage 3 must never submit merge proposal');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runCrossHarnessOrchestration: maxReviewCycles bounded loop supports 2 cycles (re-review -> APPROVE and 2-cycle cap) and 0 cycles', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-max-cycles-'));

  try {
    // Case A: maxReviewCycles=2, Cycle 1 CHANGES_REQUESTED -> Fix 1 -> Cycle 2 APPROVE
    const stagesA = [];
    const mergeA = [];
    const tA = makeBaseTargets({
      implementHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        stagesA.push(st);
        return { ok: true, code: 0, externalSessionId: 'impl-loop-a', response: `Done ${st}`, durationMs: 30 };
      },
      reviewHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        stagesA.push(st);
        if (st === 'stage-review') {
          return { ok: true, code: 0, response: 'VERDICT: CHANGES_REQUESTED\n- Fix edge case 1.', durationMs: 25 };
        }
        if (st === 'stage-review-2') {
          return { ok: true, code: 0, response: 'VERDICT: APPROVE\n- Edge case fixed cleanly.', durationMs: 25 };
        }
        throw new Error(`Unexpected review stage: ${st}`);
      },
    });

    const resA = await runCrossHarnessOrchestration({
      pipeline: { engine: 'runner', maxReviewCycles: 2, stages: { explore: { ...tA.exploreTarget, enabled: false }, implement: tA.plannerTarget, review: tA.reviewTarget } },
      session: { id: 's-loop-a', harness: 'claude', action: 'orchestrate', metadata: { delivery_policy: 'pr_approval', target_branch: 'v2' } },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      inspectRepoStateFn: async () => ({ branch: 'feat/loop-a', headSha: '111aaaa', prUrl: 'https://github.com/o/r/pull/11' }),
      onSubmitMergeProposal: async (p) => { mergeA.push(p); return { proposal: { id: 'pm-a' } }; },
      logger: { log() {}, error() {} },
    });

    assert.equal(resA.ok, true);
    assert.deepEqual(stagesA, ['stage-implement', 'stage-review', 'stage-implement-fix-1', 'stage-review-2', 'stage-deliver']);
    assert.equal(resA.orchestrationMeta.reviewerVerdict, 'APPROVE');
    assert.equal(resA.orchestrationMeta.reviewCycles, 1);
    assert.equal(mergeA.length, 1);
    assert.match(mergeA[0].verification, /APPROVE \(after 1 fix cycle\)/);

    // Case B: maxReviewCycles=2, both cycles return CHANGES_REQUESTED -> capped at 2 fix cycles
    const stagesB = [];
    const mergeB = [];
    const tB = makeBaseTargets({
      implementHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        stagesB.push(st);
        return { ok: true, code: 0, externalSessionId: 'impl-loop-b', response: `Done ${st}`, durationMs: 30 };
      },
      reviewHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        stagesB.push(st);
        return { ok: true, code: 0, response: `VERDICT: CHANGES_REQUESTED\n- Issue on ${st}`, durationMs: 25 };
      },
    });

    const resB = await runCrossHarnessOrchestration({
      pipeline: { engine: 'runner', maxReviewCycles: 2, stages: { explore: { ...tB.exploreTarget, enabled: false }, implement: tB.plannerTarget, review: tB.reviewTarget } },
      session: { id: 's-loop-b', harness: 'claude', action: 'orchestrate', metadata: { delivery_policy: 'pr_approval', target_branch: 'v2' } },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      inspectRepoStateFn: async () => ({ branch: 'feat/loop-b', headSha: '222bbbb', prUrl: 'https://github.com/o/r/pull/12' }),
      onSubmitMergeProposal: async (p) => { mergeB.push(p); return { proposal: { id: 'pm-b' } }; },
      logger: { log() {}, error() {} },
    });

    assert.equal(resB.ok, true);
    assert.deepEqual(stagesB, [
      'stage-implement',
      'stage-review',
      'stage-implement-fix-1',
      'stage-review-2',
      'stage-implement-fix-2',
      'stage-review-3',
      'stage-deliver',
    ]);
    assert.equal(resB.orchestrationMeta.reviewerVerdict, 'CHANGES_REQUESTED');
    assert.equal(resB.orchestrationMeta.reviewCycles, 2);
    assert.equal(mergeB.length, 1);
    assert.match(mergeB[0].verification, /CHANGES_REQUESTED \(fixed in 2 cycles\)/);

    // Case C: maxReviewCycles=0 -> 1 review, 0 fixes, no merge proposal if CHANGES_REQUESTED
    const stagesC = [];
    let mergeCCount = 0;
    const tC = makeBaseTargets({
      implementHandler: async (opts) => {
        stagesC.push(opts.env.HANDOFF_ORCHESTRATE_STAGE);
        return { ok: true, code: 0, response: 'Done', durationMs: 20 };
      },
      reviewHandler: async (opts) => {
        stagesC.push(opts.env.HANDOFF_ORCHESTRATE_STAGE);
        return { ok: true, code: 0, response: 'VERDICT: CHANGES_REQUESTED\n- Unfixed issue.', durationMs: 20 };
      },
    });
    const resC = await runCrossHarnessOrchestration({
      pipeline: { engine: 'runner', maxReviewCycles: 0, stages: { explore: { ...tC.exploreTarget, enabled: false }, implement: tC.plannerTarget, review: tC.reviewTarget } },
      session: { id: 's-loop-c', harness: 'claude', action: 'orchestrate', metadata: { delivery_policy: 'pr_approval' } },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      onSubmitMergeProposal: async () => { mergeCCount += 1; },
      logger: { log() {}, error() {} },
    });
    assert.equal(resC.ok, true);
    assert.deepEqual(stagesC, ['stage-implement', 'stage-review']);
    assert.equal(resC.orchestrationMeta.reviewCycles, 0);
    assert.equal(mergeCCount, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Runner integration: orchestrate with pr_approval submits real POST /api/proposals mode=merge AFTER Stage 3 review', async () => {
  const store = new MemoryDbStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-runner-merge-e2e-'));
  const repoDir = path.join(tmpRoot, 'handoff');
  fs.mkdirSync(repoDir, { recursive: true });

  const { server, baseUrl } = await startTestServer(store, {
    runnerToken: 'tok-merge-e2e',
    auth: { username: 'admin', password: '', passwordHash: '', sessionSecret: 'test-secret' },
  });

  try {
    await store.createProject({
      name: 'Handoff',
      slug: 'handoff',
      default_branch: 'v2',
      default_harness: 'claude',
      default_model: 'claude-sonnet-4-5',
    });
    await store.updateHarnessSettings({
      defaultHarness: 'claude',
      defaultModel: 'claude-sonnet-4-5',
      orchestration: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          explore: { enabled: false },
          implement: { enabled: true, harness: 'claude', model: 'claude-sonnet-4-5' },
          review: { enabled: true, harness: 'codex', model: 'gpt-5.1-codex-mini' },
        },
      },
    });
    const item = await store.createItem({
      project: 'handoff',
      type: 'feature',
      title: 'Post-review merge proposal E2E',
      body: 'Verify merge proposal timing via live server API.',
    });

    const disp = await fetch(`${baseUrl}/api/items/${item.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'orchestrate',
        deliveryPolicy: 'pr_approval',
        message: 'Implement and review',
      }),
    });
    assert.equal(disp.status, 201);

    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'tok-merge-e2e',
        runnerId: 'runner-merge-e2e',
        projectPaths: { handoff: repoDir },
        runner: { maxConcurrency: 1, harness: 'claude' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs'),
      detectHarnessesFn: async () => ({
        defaultHarness: 'claude',
        installedIds: ['claude', 'codex'],
        harnesses: createDefaultHarnessRegistry()
          .getStaticCatalog()
          .map((h) => ({ ...h, installed: true, authenticated: true })),
      }),
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      inspectRepoStateFn: async () => ({
        branch: 'feat/feat-037-e2e',
        headSha: '9f8e7d6',
        prUrl: 'https://github.com/Breakpoint23/handoff/pull/99',
      }),
      spawnFn: async (opts) => {
        const st = opts.env?.HANDOFF_ORCHESTRATE_STAGE;
        if (st === 'stage-implement') {
          // Confirm NO merge proposal exists yet during Stage 2
          const midProps = await store.listProposals({ itemId: item.id, status: 'pending' });
          assert.equal(midProps.length, 0);
          return { ok: true, code: 0, externalSessionId: 'impl-e2e-1', response: 'Opened PR #99.', numTurns: 1, durationMs: 40 };
        }
        if (st === 'stage-review') {
          // Confirm STILL no merge proposal exists during Stage 3
          const revProps = await store.listProposals({ itemId: item.id, status: 'pending' });
          assert.equal(revProps.length, 0);
          return { ok: true, code: 0, externalSessionId: 'rev-e2e-1', response: 'VERDICT: APPROVE\n- Looks great.', numTurns: 1, durationMs: 30 };
        }
        if (st === 'stage-deliver') {
          // Confirm STILL no merge proposal exists before Stage 4 delivery finishes
          const delProps = await store.listProposals({ itemId: item.id, status: 'pending' });
          assert.equal(delProps.length, 0);
          return { ok: true, code: 0, externalSessionId: 'impl-e2e-1', response: 'Pushed feat/feat-037-e2e and opened PR https://github.com/Breakpoint23/handoff/pull/99.', numTurns: 1, durationMs: 25 };
        }
        throw new Error(`Unexpected stage ${st}`);
      },
      logger: { log() {}, error() {} },
    });

    const finalProps = await store.listProposals({ itemId: item.id, status: 'pending' });
    assert.equal(finalProps.length, 1);
    assert.equal(finalProps[0].mode, 'merge');
    assert.equal(finalProps[0].payload.code_branch, 'feat/feat-037-e2e');
    assert.equal(finalProps[0].payload.target_branch, 'v2');
    assert.equal(finalProps[0].payload.code_pr, 'https://github.com/Breakpoint23/handoff/pull/99');
    assert.match(finalProps[0].payload.verification, /Reviewer Verdict: APPROVE/);
    assert.match(finalProps[0].summary, /9f8e7d6/);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('inspectGitAndPrState and extractPrUrlFromText collect branch, HEAD SHA, and PR URL safely', () => {
  assert.equal(
    extractPrUrlFromText('Opened PR https://github.com/Breakpoint23/handoff/pull/42. Ready!'),
    'https://github.com/Breakpoint23/handoff/pull/42'
  );
  assert.equal(extractPrUrlFromText('No PR here'), '');

  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-git-inspect-'));
  try {
    execFileSync('git', ['init', '-b', 'feat/inspect-test'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpRepo, 'hello.txt'), 'world\n');
    execFileSync('git', ['add', 'hello.txt'], { cwd: tmpRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpRepo, stdio: 'ignore' });

    const info = inspectGitAndPrState({
      cwd: tmpRepo,
      targetBranch: 'v2',
      implementSummary: 'Created https://github.com/Breakpoint23/handoff/pull/101',
      fixSummary: 'Updated https://github.com/Breakpoint23/handoff/pull/102',
    });
    assert.equal(info.branch, 'feat/inspect-test');
    assert.match(info.headSha, /^[0-9a-f]{7,}$/i);
    assert.equal(info.prUrl, 'https://github.com/Breakpoint23/handoff/pull/102');

    // Non-git directory does not throw and falls back to item metadata
    const nonGit = inspectGitAndPrState({
      cwd: os.tmpdir(),
      targetBranch: 'v2',
      item: { code_branch: 'feat/fallback', code_pr: 'https://github.com/o/r/pull/7' },
    });
    assert.equal(nonGit.branch, 'feat/fallback');
    assert.equal(nonGit.prUrl, 'https://github.com/o/r/pull/7');
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});

test('resolveOrchestrationPipeline falls back review harness to planner sessionHarness on plan runs', () => {
  const registry = createDefaultHarnessRegistry();
  const pipeline = resolveOrchestrationPipeline({
    session: {
      id: 's-plan-fb',
      harness: 'claude',
      action: 'plan',
      metadata: {
        orchestration: {
          stages: {
            implement: { harness: 'codex', enabled: true },
            review: { harness: 'nonexistent-cli', enabled: true },
          },
        },
      },
    },
    item: sampleItem,
    registry,
    harnessDetectionCache: {
      installedIds: ['claude', 'codex'],
      harnesses: registry.getStaticCatalog(),
    },
    allowUninstalled: false,
  });

  assert.equal(pipeline.stages.review.harness, 'claude');
  assert.match(pipeline.stages.review.fallbackReason, /fell back to "claude"/);
});

test('FEAT-040: unified orchestrate runs Stage 1 Plan -> Stage 1b Plan Review -> optional Plan Revision when no plan exists, and skips straight to Stage 2 when plan exists', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-unified-orch-'));

  try {
    // Case A: No existing plan -> Plan -> Plan Review (CHANGES_REQUESTED) -> Plan Revise -> Implement -> Code Review -> Deliver -> Merge Card
    const stagesNoPlan = [];
    let capturedImplPrompt = '';
    const mergesA = [];
    const tA = makeBaseTargets({
      implementHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        stagesNoPlan.push(`${st}:sandbox=${opts.sandbox}`);
        if (st === 'stage-plan') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'plan-1',
            response:
              '### Draft Plan\n1. Update `src/core/git-delivery.js` and `src/core/cross-harness-orchestrator.js`.\n2. Verification: run `npm test`.',
            durationMs: 20,
          };
        }
        if (st === 'stage-plan-revise') {
          assert.equal(opts.resumeSessionId, 'plan-1');
          return {
            ok: true,
            code: 0,
            externalSessionId: 'plan-1',
            response:
              '### Revised Final Plan\n1. Reuse `src/core/git-delivery.js`.\n2. Add tests in `test/cross-harness-orchestrator.test.js` and run `npm test`.',
            durationMs: 20,
          };
        }
        if (st === 'stage-implement') {
          capturedImplPrompt = opts.prompt;
          return { ok: true, code: 0, externalSessionId: 'impl-1', response: 'Committed locally on feat/feat-040.', durationMs: 30 };
        }
        if (st === 'stage-deliver') {
          assert.equal(opts.resumeSessionId, 'impl-1');
          return { ok: true, code: 0, externalSessionId: 'impl-1', response: 'Pushed & opened https://github.com/Breakpoint23/handoff/pull/40', durationMs: 20 };
        }
        throw new Error(`Unexpected implement/planner stage: ${st}`);
      },
      reviewHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        stagesNoPlan.push(`${st}:sandbox=${opts.sandbox}`);
        if (st === 'stage-plan-review') {
          return { ok: true, code: 0, response: 'VERDICT: CHANGES_REQUESTED\n- Reuse git-delivery.js.', durationMs: 15 };
        }
        if (st === 'stage-plan-review-2') {
          return { ok: true, code: 0, response: 'VERDICT: APPROVE\n- Revised plan reuses git-delivery.js.', durationMs: 15 };
        }
        if (st === 'stage-review') {
          return { ok: true, code: 0, response: 'VERDICT: APPROVE\n- Clean diff.', durationMs: 15 };
        }
        throw new Error(`Unexpected review stage: ${st}`);
      },
    });

    const resA = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          plan: { ...tA.plannerTarget, enabled: true },
          explore: { ...tA.exploreTarget, enabled: true },
          implement: tA.plannerTarget,
          review: tA.reviewTarget,
        },
      },
      session: { id: 's-uni-a', harness: 'claude', action: 'orchestrate', metadata: { delivery_policy: 'pr_approval', target_branch: 'v2' } },
      item: sampleItem,
      project: sampleProject,
      recentMessages: [],
      cwd: tmpDir,
      logsDir: tmpDir,
      inspectRepoStateFn: async () => ({
        branch: 'feat/feat-040',
        headSha: 'abc4040',
        prUrl: 'https://github.com/Breakpoint23/handoff/pull/40',
      }),
      onSubmitMergeProposal: async (p) => { mergesA.push(p); return { proposal: { id: 'pm-40' } }; },
      logger: { log() {}, error() {} },
    });

    assert.equal(resA.ok, true);
    assert.deepEqual(stagesNoPlan, [
      'stage-plan:sandbox=true',
      'stage-plan-review:sandbox=true',
      'stage-plan-revise:sandbox=true',
      'stage-plan-review-2:sandbox=true',
      'stage-implement:sandbox=false',
      'stage-review:sandbox=true',
      'stage-deliver:sandbox=false',
    ]);
    assert.match(capturedImplPrompt, /Reuse `src\/core\/git-delivery\.js`/);
    assert.equal(resA.orchestrationMeta.planReviewVerdict, 'APPROVE');
    assert.equal(resA.orchestrationMeta.planRevised, true);
    assert.equal(resA.orchestrationMeta.reviewerVerdict, 'APPROVE');
    assert.equal(mergesA.length, 1);

    // Case B: Approved plan already exists -> skips Stage 1 Plan & Plan Reviewer straight to Stage 2 Implement
    const stagesWithPlan = [];
    const tB = makeBaseTargets({
      implementHandler: async (opts) => {
        stagesWithPlan.push(opts.env.HANDOFF_ORCHESTRATE_STAGE);
        return { ok: true, code: 0, externalSessionId: 'impl-b', response: `Done ${opts.env.HANDOFF_ORCHESTRATE_STAGE}`, durationMs: 20 };
      },
      reviewHandler: async (opts) => {
        stagesWithPlan.push(opts.env.HANDOFF_ORCHESTRATE_STAGE);
        return { ok: true, code: 0, response: 'VERDICT: APPROVE\n- Looks solid.', durationMs: 15 };
      },
    });
    const resB = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          plan: { ...tB.plannerTarget, enabled: true },
          explore: { ...tB.exploreTarget, enabled: true },
          implement: tB.plannerTarget,
          review: tB.reviewTarget,
        },
      },
      session: { id: 's-uni-b', harness: 'claude', action: 'orchestrate', metadata: { delivery_policy: 'pr_approval', target_branch: 'v2' } },
      item: { ...sampleItem, body: '### Proposed Plan\n1. Already approved step.' },
      project: sampleProject,
      recentMessages: [],
      cwd: tmpDir,
      logsDir: tmpDir,
      inspectRepoStateFn: async () => ({
        branch: 'feat/feat-040-b',
        headSha: 'def4040',
        prUrl: 'https://github.com/Breakpoint23/handoff/pull/41',
      }),
      onSubmitMergeProposal: async () => ({ proposal: { id: 'pm-41' } }),
      logger: { log() {}, error() {} },
    });
    assert.equal(resB.ok, true);
    assert.deepEqual(stagesWithPlan, ['stage-implement', 'stage-review', 'stage-deliver']);
    assert.equal(resB.orchestrationMeta.stages[0].stage, 'stage-plan');
    assert.equal(resB.orchestrationMeta.stages[0].status, 'skipped');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-040: deterministic PR/Merge Readiness Check blocks Merge Approval Card on dirty tree, unpushed HEAD, or conflicting PR', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-readiness-'));
  const bareOrigin = path.join(tmpDir, 'origin.git');
  const workRepo = path.join(tmpDir, 'work');

  try {
    execFileSync('git', ['init', '--bare', bareOrigin], { stdio: 'ignore' });
    execFileSync('git', ['init', '-b', 'v2', workRepo], { stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: workRepo, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', bareOrigin], { cwd: workRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(workRepo, 'README.md'), 'base\n');
    execFileSync('git', ['add', 'README.md'], { cwd: workRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: workRepo, stdio: 'ignore' });
    execFileSync('git', ['push', '-u', 'origin', 'v2'], { cwd: workRepo, stdio: 'ignore' });

    // Create feature branch and local commit (not pushed yet)
    execFileSync('git', ['checkout', '-b', 'feat/feat-040-ready'], { cwd: workRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(workRepo, 'feature.js'), 'export const ok = true;\n');
    execFileSync('git', ['add', 'feature.js'], { cwd: workRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'feat'], { cwd: workRepo, stdio: 'ignore' });

    // 1. Fails when unpushed
    const unpushed = await checkPrMergeReadiness({
      cwd: workRepo,
      targetBranch: 'v2',
      reviewerVerdict: 'APPROVE',
      ghAvailable: false,
    });
    assert.equal(unpushed.ready, false);
    assert.ok(unpushed.failures.some((f) => /not been pushed/i.test(f)));

    // 2. Push feature branch -> git-only readiness passes when gh unavailable
    execFileSync('git', ['push', '-u', 'origin', 'feat/feat-040-ready'], { cwd: workRepo, stdio: 'ignore' });
    const gitOnlyOk = await checkPrMergeReadiness({
      cwd: workRepo,
      targetBranch: 'v2',
      reviewerVerdict: 'APPROVE',
      ghAvailable: false,
    });
    assert.equal(gitOnlyOk.ready, true);
    assert.equal(gitOnlyOk.checks.prOpenAndMergeable, 'skipped_no_gh');

    // 3. With ghAvailable=true & conflicting PR -> fails
    const headOid = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workRepo, encoding: 'utf8' }).trim();
    const conflictCheck = await checkPrMergeReadiness({
      cwd: workRepo,
      targetBranch: 'v2',
      reviewerVerdict: 'APPROVE',
      ghAvailable: true,
      execFn: (cmd, args, cwd) => {
        if (cmd === 'gh') {
          return {
            ok: true,
            stdout: JSON.stringify({
              url: 'https://github.com/Breakpoint23/handoff/pull/40',
              state: 'OPEN',
              mergeable: 'CONFLICTING',
              mergeStateStatus: 'DIRTY',
              headRefName: 'feat/feat-040-ready',
              baseRefName: 'v2',
              headRefOid: headOid,
            }),
            stderr: '',
          };
        }
        return {
          ok: true,
          stdout: execFileSync(cmd, args, { cwd, encoding: 'utf8' }).trim(),
          stderr: '',
        };
      },
    });
    assert.equal(conflictCheck.ready, false);
    assert.ok(conflictCheck.failures.some((f) => /merge conflicts/i.test(f)));

    // 4. With ghAvailable=true & UNKNOWN -> retry -> MERGEABLE -> passes
    let ghCalls = 0;
    const retryOk = await checkPrMergeReadiness({
      cwd: workRepo,
      targetBranch: 'v2',
      reviewerVerdict: 'APPROVE',
      ghAvailable: true,
      retryDelayMs: 1,
      sleepFn: async () => {},
      execFn: (cmd, args, cwd) => {
        if (cmd === 'gh') {
          ghCalls += 1;
          return {
            ok: true,
            stdout: JSON.stringify({
              url: 'https://github.com/Breakpoint23/handoff/pull/40',
              state: 'OPEN',
              mergeable: ghCalls === 1 ? 'UNKNOWN' : 'MERGEABLE',
              mergeStateStatus: 'CLEAN',
              headRefName: 'feat/feat-040-ready',
              baseRefName: 'v2',
              headRefOid: headOid,
            }),
            stderr: '',
          };
        }
        return {
          ok: true,
          stdout: execFileSync(cmd, args, { cwd, encoding: 'utf8' }).trim(),
          stderr: '',
        };
      },
    });
    assert.equal(retryOk.ready, true);
    assert.equal(ghCalls, 2);

    // 5. Dirty working tree blocks Merge Approval Card inside runCrossHarnessOrchestration
    fs.writeFileSync(path.join(workRepo, 'untracked.tmp'), 'dirty\n');
    let mergeSubmitted = 0;
    const tDirty = makeBaseTargets({
      implementHandler: async (opts) => ({
        ok: true,
        code: 0,
        externalSessionId: 'impl-dirty',
        response: `Done ${opts.env.HANDOFF_ORCHESTRATE_STAGE}`,
        durationMs: 20,
      }),
      reviewHandler: async () => ({
        ok: true,
        code: 0,
        response: 'VERDICT: APPROVE\n- Good.',
        durationMs: 15,
      }),
    });
    const resDirty = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          plan: { ...tDirty.plannerTarget, enabled: false },
          explore: { ...tDirty.exploreTarget, enabled: false },
          implement: tDirty.plannerTarget,
          review: tDirty.reviewTarget,
        },
      },
      session: { id: 's-dirty', harness: 'claude', action: 'orchestrate', metadata: { delivery_policy: 'pr_approval', target_branch: 'v2' } },
      item: sampleItem,
      project: sampleProject,
      cwd: workRepo,
      logsDir: tmpDir,
      ghAvailable: false,
      onSubmitMergeProposal: async () => { mergeSubmitted += 1; },
      logger: { log() {}, error() {} },
    });
    assert.equal(mergeSubmitted, 0, 'Dirty tree must block Merge Approval Card');
    assert.match(resDirty.response, /^NEEDS APPROVAL: PR\/Merge Readiness Check failed/);
    assert.match(resDirty.response, /Working tree is not clean/i);
    assert.equal(resDirty.orchestrationMeta.mergeProposalSubmitted, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-040: Quick Work (ticket action=work) routes through Implement -> Independent Code Review -> optional 1-cycle local fix -> manual delivery (never pushes/PRs/Merge Card)', async () => {
  const store = new MemoryDbStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-quick-work-'));
  const repoDir = path.join(tmpRoot, 'handoff');
  fs.mkdirSync(repoDir, { recursive: true });

  const { server, baseUrl } = await startTestServer(store, {
    runnerToken: 'tok-qw',
    auth: { username: 'admin', password: '', passwordHash: '', sessionSecret: 'test-secret' },
  });

  try {
    await store.createProject({
      name: 'Handoff',
      slug: 'handoff',
      default_branch: 'v2',
      default_harness: 'claude',
      default_model: 'claude-sonnet-4-5',
    });
    await store.updateHarnessSettings({
      defaultHarness: 'claude',
      defaultModel: 'claude-sonnet-4-5',
      orchestration: {
        engine: 'runner',
        maxReviewCycles: 2, // Quick Work must still cap at 1 fix cycle!
        stages: {
          explore: { enabled: true },
          implement: { enabled: true, harness: 'claude', model: 'claude-sonnet-4-5' },
          review: { enabled: true, harness: 'codex', model: 'gpt-5.1-codex-mini' },
        },
      },
    });

    const item = await store.createItem({
      project: 'handoff',
      type: 'bug',
      title: 'Fix null pointer locally',
      body: 'Fix bug locally without pushing.',
    });

    const disp = await fetch(`${baseUrl}/api/items/${item.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'work', message: 'Quick local fix' }),
    });
    assert.equal(disp.status, 201);
    const { session: qwSess } = await disp.json();

    const stages = [];
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'tok-qw',
        runnerId: 'runner-qw',
        projectPaths: { handoff: repoDir },
        runner: { maxConcurrency: 1, harness: 'claude' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs'),
      detectHarnessesFn: async () => ({
        defaultHarness: 'claude',
        installedIds: ['claude', 'codex'],
        harnesses: createDefaultHarnessRegistry()
          .getStaticCatalog()
          .map((h) => ({ ...h, installed: true, authenticated: true })),
      }),
      detectGhFn: async () => ({ installed: true, authenticated: true, version: '2.50' }),
      spawnFn: async (opts) => {
        const st = opts.env?.HANDOFF_ORCHESTRATE_STAGE || 'single-turn';
        stages.push(`${st}:${opts.harness}`);
        if (st === 'stage-implement') {
          assert.match(opts.args[1], /LOCAL FEATURE-BRANCH COMMIT ONLY/i);
          return { ok: true, code: 0, externalSessionId: 'qw-impl-1', response: 'Committed locally on fix/bug-001.', numTurns: 1, durationMs: 30 };
        }
        if (st === 'stage-review') {
          assert.ok(opts.args.includes('read-only'), 'Quick Work review must be read-only');
          return { ok: true, code: 0, externalSessionId: 'qw-rev-1', response: 'VERDICT: CHANGES_REQUESTED\n- Add null guard.', numTurns: 1, durationMs: 25 };
        }
        if (st === 'stage-implement-fix-1') {
          assert.ok(opts.args.includes('--resume'));
          assert.ok(opts.args.includes('qw-impl-1'));
          assert.match(opts.args[1], /Commit your fixes \*\*locally\*\*/i);
          return { ok: true, code: 0, externalSessionId: 'qw-impl-1', response: 'Added null guard locally.', numTurns: 1, durationMs: 25 };
        }
        throw new Error(`Unexpected Quick Work stage: ${st}`);
      },
      logger: { log() {}, error() {} },
    });

    assert.deepEqual(stages, [
      'stage-implement:claude',
      'stage-review:codex',
      'stage-implement-fix-1:claude',
    ]);
    const completed = await store.getSession(qwSess.id);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.metadata.orchestration.mode, 'quick_work');
    assert.equal(completed.metadata.orchestration.reviewCycles, 1);
    assert.equal(completed.metadata.orchestration.mergeProposalSubmitted, false);

    // Quick Work must NEVER submit a Merge Approval Card
    const proposals = await store.listProposals({ itemId: item.id, status: 'all' });
    assert.equal(proposals.length, 0);

    // Direct unit check: Quick Work gracefully falls back when reviewer hits quota
    const { plannerTarget: implTarget, reviewTarget } = makeBaseTargets({
      implementHandler: async () => ({
        ok: true,
        code: 0,
        externalSessionId: 'qw-fb-1',
        response: 'Committed locally.',
        durationMs: 20,
      }),
      reviewHandler: async () => ({
        ok: false,
        code: 1,
        error: 'HTTP 429 rate limit exceeded',
        stderr: '429 Too Many Requests',
        response: '',
        durationMs: 15,
      }),
    });
    const fbRes = await runQuickWorkWithReview({
      implementTarget: implTarget,
      reviewTarget,
      implementPrompt: 'Fix locally',
      session: { id: 's-qw-fb', harness: 'claude', action: 'work' },
      item,
      project: sampleProject,
      cwd: repoDir,
      logsDir: tmpRoot,
      logger: { log() {}, error() {} },
    });
    assert.equal(fbRes.ok, true, 'Quick Work must still succeed when reviewer hits quota');
    assert.equal(fbRes.quotaAlert, null);
    assert.equal(fbRes.orchestrationMeta.reviewerVerdict, 'SKIPPED');
    assert.match(fbRes.response, /Manual Delivery Next Steps/);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('BUG-005: empty ok stage-plan triggers 1 bounded stage-plan-retry and recovers full orchestrate pipeline', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-bug005-recover-'));
  const calls = [];
  const merges = [];

  try {
    const targets = makeBaseTargets({
      implementHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        calls.push({
          stage: st,
          sandbox: opts.sandbox,
          mode: opts.mode,
          resume: opts.resumeSessionId,
          prompt: opts.prompt,
        });
        if (st === 'stage-plan') {
          return {
            ok: true,
            code: 0,
            stopReason: 'end_turn',
            externalSessionId: 'plan-acp-1',
            response: '   ',
            durationMs: 25,
          };
        }
        if (st === 'stage-plan-retry') {
          return {
            ok: true,
            code: 0,
            stopReason: 'end_turn',
            externalSessionId: 'plan-acp-1',
            response:
              '### Recovered Plan\n1. Update `src/core/permissions/command-validators.js` and `src/core/cross-harness-orchestrator.js`.\n2. Verification: add retry recovery tests and run `npm test`.',
            durationMs: 30,
          };
        }
        if (st === 'stage-implement') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'impl-acp-1',
            response: 'Implemented and committed locally.',
            durationMs: 40,
          };
        }
        if (st === 'stage-deliver') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'impl-acp-1',
            response: 'Opened PR https://github.com/Breakpoint23/handoff/pull/55',
            durationMs: 20,
          };
        }
        throw new Error(`Unexpected implement/planner stage: ${st}`);
      },
      reviewHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        calls.push({ stage: st, sandbox: opts.sandbox, mode: opts.mode, resume: opts.resumeSessionId });
        return {
          ok: true,
          code: 0,
          response: 'VERDICT: APPROVE\n- Looks solid.',
          durationMs: 15,
        };
      },
    });

    const res = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          plan: { ...targets.plannerTarget, enabled: true },
          explore: { ...targets.exploreTarget, enabled: true },
          implement: targets.plannerTarget,
          review: targets.reviewTarget,
        },
      },
      session: {
        id: 's-bug005-recover',
        harness: 'claude',
        action: 'orchestrate',
        metadata: { delivery_policy: 'pr_approval', target_branch: 'v2' },
      },
      item: sampleItem,
      project: sampleProject,
      recentMessages: [],
      cwd: tmpDir,
      logsDir: tmpDir,
      inspectRepoStateFn: async () => ({
        branch: 'fix/bug-005-stage-plan-verify-recovery',
        headSha: 'b005abc',
        prUrl: 'https://github.com/Breakpoint23/handoff/pull/55',
      }),
      onSubmitMergeProposal: async (p) => {
        merges.push(p);
        return { proposal: { id: 'pm-bug005' } };
      },
      logger: { log() {}, error() {} },
    });

    assert.equal(res.ok, true);
    assert.equal(res.code, 0);
    assert.equal(res.error, '');
    assert.deepEqual(
      calls.map((c) => c.stage),
      [
        'stage-plan',
        'stage-plan-retry',
        'stage-plan-review',
        'stage-implement',
        'stage-review',
        'stage-deliver',
      ]
    );

    const retryCall = calls.find((c) => c.stage === 'stage-plan-retry');
    assert.equal(retryCall.resume, 'plan-acp-1');
    assert.equal(retryCall.sandbox, true);
    assert.equal(retryCall.mode, 'plan');
    assert.match(retryCall.prompt, /empty response/i);
    assert.match(retryCall.prompt, /Do NOT run blocked/i);

    const implCall = calls.find((c) => c.stage === 'stage-implement');
    assert.match(implCall.prompt, /Recovered Plan/);
    assert.equal(merges.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-005: double-empty stage-plan stops after 1 retry with diagnostic error and never runs implement or merge', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-bug005-double-empty-'));
  const stagesRun = [];
  const emittedEvents = [];
  let mergeCalled = false;

  try {
    const targets = makeBaseTargets({
      implementHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        stagesRun.push(st);
        return {
          ok: true,
          code: 0,
          stopReason: 'end_turn',
          externalSessionId: 'plan-empty-1',
          response: '',
          durationMs: 20,
        };
      },
      reviewHandler: async (opts) => {
        stagesRun.push(opts.env.HANDOFF_ORCHESTRATE_STAGE);
        return { ok: true, code: 0, response: 'VERDICT: APPROVE', durationMs: 10 };
      },
    });

    const res = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          plan: { ...targets.plannerTarget, enabled: true },
          explore: { ...targets.exploreTarget, enabled: true },
          implement: targets.plannerTarget,
          review: targets.reviewTarget,
        },
      },
      session: {
        id: 's-bug005-double-empty',
        harness: 'claude',
        action: 'orchestrate',
        metadata: { delivery_policy: 'pr_approval', target_branch: 'v2' },
      },
      item: sampleItem,
      project: sampleProject,
      recentMessages: [],
      cwd: tmpDir,
      logsDir: tmpDir,
      onEvents: (evs) => emittedEvents.push(...evs),
      onSubmitMergeProposal: async () => {
        mergeCalled = true;
        return { proposal: { id: 'pm-should-not-run' } };
      },
      logger: { log() {}, error() {} },
    });

    assert.equal(res.ok, false);
    assert.equal(res.code, 1);
    assert.deepEqual(stagesRun, ['stage-plan', 'stage-plan-retry']);
    assert.equal(mergeCalled, false);
    assert.ok(res.error && res.error.trim().length > 0, 'Must return a non-empty diagnostic error');
    assert.match(res.error, /stage-plan-retry.*empty output/i);
    assert.match(res.error, /stopReason=end_turn/);
    assert.match(res.response, /> \*\*Error:\*\* /);
    assert.match(res.response, /stage-plan-retry.*empty output/i);

    const retryRecord = res.orchestrationMeta.stages.find((s) => s.stage === 'stage-plan-retry');
    assert.equal(retryRecord?.status, 'failed');

    const failedRetryEvent = emittedEvents.find(
      (e) => e.type === 'subagent' && e.subagentKey === 'stage-plan-retry' && e.status === 'failed'
    );
    assert.ok(failedRetryEvent, 'Should emit failed subagent event for stage-plan-retry');
    assert.match(failedRetryEvent.summary, /empty output/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-005: empty stage-plan does NOT retry on quota error, cancellation, or deniedActions', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-bug005-no-retry-'));

  try {
    // Case 1: Quota 429 error -> no retry
    const quotaStages = [];
    const quotaTargets = makeBaseTargets({
      implementHandler: async (opts) => {
        quotaStages.push(opts.env.HANDOFF_ORCHESTRATE_STAGE);
        return {
          ok: false,
          code: 1,
          error: 'HTTP 429 rate limit exceeded: weekly quota exhausted',
          stderr: '429 Too Many Requests',
          response: '',
          durationMs: 15,
        };
      },
      reviewHandler: async () => ({ ok: true, code: 0, response: 'VERDICT: APPROVE', durationMs: 10 }),
    });
    const quotaRes = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          plan: { ...quotaTargets.plannerTarget, enabled: true },
          explore: { ...quotaTargets.exploreTarget, enabled: true },
          implement: quotaTargets.plannerTarget,
          review: quotaTargets.reviewTarget,
        },
      },
      session: { id: 's-bug005-quota', harness: 'claude', action: 'orchestrate' },
      item: sampleItem,
      project: sampleProject,
      recentMessages: [],
      cwd: tmpDir,
      logsDir: tmpDir,
      logger: { log() {}, error() {} },
    });
    assert.equal(quotaRes.ok, false);
    assert.ok(quotaRes.quotaAlert);
    assert.deepEqual(quotaStages, ['stage-plan']);

    // Case 2: Cancelled during stage-plan -> no retry
    let cancelled = false;
    const cancelStages = [];
    const cancelTargets = makeBaseTargets({
      implementHandler: async (opts) => {
        cancelStages.push(opts.env.HANDOFF_ORCHESTRATE_STAGE);
        cancelled = true;
        return { ok: true, code: 0, stopReason: 'end_turn', response: '', durationMs: 10 };
      },
      reviewHandler: async () => ({ ok: true, code: 0, response: 'VERDICT: APPROVE', durationMs: 10 }),
    });
    const cancelRes = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          plan: { ...cancelTargets.plannerTarget, enabled: true },
          explore: { ...cancelTargets.exploreTarget, enabled: true },
          implement: cancelTargets.plannerTarget,
          review: cancelTargets.reviewTarget,
        },
      },
      session: { id: 's-bug005-cancel', harness: 'claude', action: 'orchestrate' },
      item: sampleItem,
      project: sampleProject,
      recentMessages: [],
      cwd: tmpDir,
      logsDir: tmpDir,
      isCancelled: () => cancelled,
      logger: { log() {}, error() {} },
    });
    assert.equal(cancelRes.ok, false);
    assert.deepEqual(cancelStages, ['stage-plan']);

    // Case 3: deniedActions returned on stage-plan -> no retry
    const deniedStages = [];
    const deniedTargets = makeBaseTargets({
      implementHandler: async (opts) => {
        deniedStages.push(opts.env.HANDOFF_ORCHESTRATE_STAGE);
        return {
          ok: true,
          code: 0,
          stopReason: 'end_turn',
          response: '',
          deniedActions: [{ display_name: 'Bash', action: 'npm test' }],
          durationMs: 10,
        };
      },
      reviewHandler: async () => ({ ok: true, code: 0, response: 'VERDICT: APPROVE', durationMs: 10 }),
    });
    const deniedRes = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          plan: { ...deniedTargets.plannerTarget, enabled: true },
          explore: { ...deniedTargets.exploreTarget, enabled: true },
          implement: deniedTargets.plannerTarget,
          review: deniedTargets.reviewTarget,
        },
      },
      session: { id: 's-bug005-denied', harness: 'claude', action: 'orchestrate' },
      item: sampleItem,
      project: sampleProject,
      recentMessages: [],
      cwd: tmpDir,
      logsDir: tmpDir,
      logger: { log() {}, error() {} },
    });
    assert.equal(deniedRes.ok, false);
    assert.deepEqual(deniedStages, ['stage-plan']);
    assert.equal(deniedRes.deniedActions.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-005: runPlanWithReview retries empty stage-plan without externalSessionId (preserving original planPrompt) and fails diagnostically on double-empty', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-bug005-plan-review-'));

  try {
    // Case A: Empty stage-plan without externalSessionId -> retry includes original planPrompt & recovers
    const callsA = [];
    const targetsA = makeBaseTargets({
      plannerHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        callsA.push({ stage: st, resume: opts.resumeSessionId, prompt: opts.prompt });
        if (st === 'stage-plan') {
          return { ok: true, code: 0, stopReason: 'end_turn', externalSessionId: '', response: '', durationMs: 20 };
        }
        if (st === 'stage-plan-retry') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'plan-retry-sess-1',
            model: 'claude-sonnet-4-5',
            response:
              '### Fresh Retry Plan\n1. Fix `stage-plan` allowlist in `src/core/permissions/command-validators.js`.\n2. Verification: run `npm test` and syntax checks.',
            durationMs: 25,
          };
        }
        throw new Error(`Unexpected planner stage: ${st}`);
      },
      reviewHandler: async () => ({
        ok: true,
        code: 0,
        response: 'VERDICT: APPROVE\n- Verified.',
        durationMs: 15,
      }),
    });

    const resA = await runPlanWithReview({
      plannerTarget: targetsA.plannerTarget,
      reviewTarget: targetsA.reviewTarget,
      planPrompt: 'UNIQUE_ORIGINAL_PLAN_PROMPT_CONTEXT_BUG005',
      session: { id: 's-bug005-pr-a', harness: 'claude', action: 'plan' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      logger: { log() {}, error() {} },
    });

    assert.equal(resA.ok, true);
    assert.equal(resA.code, 0);
    assert.equal(resA.error, '');
    assert.equal(resA.externalSessionId, 'plan-retry-sess-1');
    assert.deepEqual(
      callsA.map((c) => c.stage),
      ['stage-plan', 'stage-plan-retry']
    );
    assert.equal(callsA[1].resume, '');
    assert.match(callsA[1].prompt, /UNIQUE_ORIGINAL_PLAN_PROMPT_CONTEXT_BUG005/);
    assert.ok(resA.response.startsWith('### Fresh Retry Plan'));
    assert.match(resA.response, /Plan Review \(`APPROVE`\)/);

    // Case B: Double-empty in runPlanWithReview -> fails cleanly with non-empty diagnostic error
    const callsB = [];
    const targetsB = makeBaseTargets({
      plannerHandler: async (opts) => {
        callsB.push(opts.env.HANDOFF_ORCHESTRATE_STAGE);
        return { ok: true, code: 0, stopReason: 'end_turn', externalSessionId: '', response: '', durationMs: 15 };
      },
      reviewHandler: async () => ({ ok: true, code: 0, response: 'VERDICT: APPROVE', durationMs: 10 }),
    });

    const resB = await runPlanWithReview({
      plannerTarget: targetsB.plannerTarget,
      reviewTarget: targetsB.reviewTarget,
      planPrompt: 'Plan BUG-005',
      session: { id: 's-bug005-pr-b', harness: 'claude', action: 'plan' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      logger: { log() {}, error() {} },
    });

    assert.equal(resB.ok, false);
    assert.equal(resB.code, 1);
    assert.deepEqual(callsB, ['stage-plan', 'stage-plan-retry']);
    assert.ok(resB.error && resB.error.trim().length > 0);
    assert.match(resB.error, /stage-plan-retry.*empty output/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runPlanWithReview(planScope=agent): forwards Workspace addDirs to Stage 1 & Stage 2 Reviewer, enforces read-only, and falls back gracefully to SKIPPED on reviewer quota error', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-agent-plan-review-'));
  const repoA = path.join(tmpDir, 'alpha');
  const repoB = path.join(tmpDir, 'beta');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });

  const wsItem = {
    id: 'AGENT-WORKSPACE',
    project: 'general',
    type: 'agent',
    title: 'Workspace Agent',
    status: 'in_progress',
    priority: 'medium',
    body: '',
  };
  const wsProject = { slug: 'general', name: 'General', default_branch: 'main' };

  try {
    // 1. Cross-repo addDirs forwarded to both Stage 1 Deep Researcher & Planner and Stage 2 Independent Plan Reviewer,
    //    and reviewer quota error falls back cleanly to SKIPPED delivering Stage 1 Research & Plan
    const captured = [];
    const targetsQuota = makeBaseTargets({
      plannerHandler: async (opts) => {
        captured.push({
          stage: opts.env.HANDOFF_ORCHESTRATE_STAGE,
          mode: opts.mode,
          sandbox: opts.sandbox,
          addDirs: [...(opts.addDirs || [])],
          prompt: opts.prompt,
        });
        return {
          ok: true,
          code: 0,
          externalSessionId: 'ws-plan-1',
          response: [
            '## 0. Intent & Interaction Brief',
            '- Workflow: Coordinate cross-repo API changes between alpha and beta.',
            '## 1. External Research & Synthesis',
            '- Reviewed OpenAPI 3.1 contract testing best practices.',
            '## 2. Architecture & Cross-Repo Analysis',
            '- Alpha + Beta shared contract in `alpha/api.js` and `beta/client.js`.',
            '## 3. Options & Trade-offs',
            '- Option A (Recommended): Versioned JSON contract.',
            '## 4. Risks, Failure Modes & Verification',
            '- Verify with `npm test` in both repos.',
            '## 5. Proposed Ticket Breakdown',
            '1. Alpha API (`branch_only`)',
          ].join('\n'),
          durationMs: 40,
        };
      },
      reviewHandler: async (opts) => {
        captured.push({
          stage: opts.env.HANDOFF_ORCHESTRATE_STAGE,
          mode: opts.mode,
          sandbox: opts.sandbox,
          addDirs: [...(opts.addDirs || [])],
          prompt: opts.prompt,
        });
        return {
          ok: false,
          code: 1,
          error: '429 Too Many Requests: quota exceeded',
          stderr: 'rate limit exceeded',
          response: '',
          durationMs: 10,
        };
      },
    });

    const resSkipped = await runPlanWithReview({
      plannerTarget: targetsQuota.plannerTarget,
      reviewTarget: targetsQuota.reviewTarget,
      planPrompt: 'Research cross-repo API contract between alpha and beta',
      planScope: 'agent',
      session: { id: 's-ws-plan-skip', harness: 'claude', action: 'plan' },
      item: wsItem,
      project: wsProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      mode: 'auto',
      sandbox: false,
      addDirs: [repoA, repoB],
      logger: { log() {}, error() {} },
    });

    assert.equal(resSkipped.ok, true);
    assert.equal(resSkipped.quotaAlert, null, 'Reviewer quota failure must not fail the session');
    assert.equal(resSkipped.orchestrationMeta.planScope, 'agent');
    assert.equal(resSkipped.orchestrationMeta.reviewerVerdict, 'UNREVIEWED');
    assert.equal(resSkipped.orchestrationMeta.unreviewedPlan, true);
    assert.equal(resSkipped.orchestrationMeta.revised, false);
    assert.match(resSkipped.response, /Cross-Repo Analysis/);
    assert.match(resSkipped.response, /Plan Review \(`UNREVIEWED`\)/);
    assert.equal(captured.length, 2);
    assert.equal(captured[0].stage, 'stage-plan');
    assert.equal(captured[0].mode, 'plan');
    assert.equal(captured[0].sandbox, true);
    assert.deepEqual(captured[0].addDirs, [repoA, repoB]);
    assert.equal(captured[1].stage, 'stage-plan-review');
    assert.equal(captured[1].mode, 'plan');
    assert.equal(captured[1].sandbox, true);
    assert.deepEqual(
      captured[1].addDirs,
      [repoA, repoB],
      'Independent Plan Reviewer must receive mapped workspace addDirs for cross-repo verification'
    );
    assert.match(captured[1].prompt, /Objective Agent Research & Plan Review Rubric/);
    assert.match(captured[1].prompt, /do NOT.*propose-create/i);

    // 2. Stage 2 CHANGES_REQUESTED triggers at most 1 Stage 2b revision cycle resuming Stage 1 session + 1x stage-plan-review-2
    let reviseCount = 0;
    const reviewStages = [];
    const targetsRev = makeBaseTargets({
      plannerHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        assert.equal(opts.mode, 'plan');
        assert.equal(opts.sandbox, true);
        if (st === 'stage-plan') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'ws-plan-2',
            response: [
              'Internal-only: no user-facing or operational UX surface.',
              '## 1. External Research & Synthesis',
              '- Reviewed rollout choreography patterns.',
              '## 2. Architecture & Analysis',
              '- Grounded in alpha and beta repositories.',
              '## 3. Options & Trade-offs',
              '- Option A (Recommended): Ordered rollout.',
              '## 4. Risks, Failure Modes & Verification',
              '- Verify with `npm test`.',
              '## 5. Proposed Ticket Breakdown',
              '1. Ticket 1',
            ].join('\n'),
            durationMs: 30,
          };
        }
        if (st === 'stage-plan-revise') {
          reviseCount++;
          assert.equal(opts.resumeSessionId, 'ws-plan-2');
          assert.deepEqual(opts.addDirs, [repoA, repoB]);
          assert.match(opts.prompt, /Agent Plan Card/);
          return {
            ok: true,
            code: 0,
            externalSessionId: 'ws-plan-2',
            response: '### Revised Cross-Repo Plan\n1. Ticket 1 (branch_only)\n2. Ticket 2 (pr_approval)',
            durationMs: 35,
          };
        }
        throw new Error(`Unexpected stage ${st}`);
      },
      reviewHandler: async (opts) => {
        reviewStages.push(opts.env.HANDOFF_ORCHESTRATE_STAGE);
        return {
          ok: true,
          code: 0,
          response: 'VERDICT: CHANGES_REQUESTED\n- Split into 2 ordered tickets.',
          durationMs: 20,
        };
      },
    });

    const resRev = await runPlanWithReview({
      plannerTarget: targetsRev.plannerTarget,
      reviewTarget: targetsRev.reviewTarget,
      planPrompt: 'Plan cross-repo rollout',
      planScope: 'agent',
      session: { id: 's-ws-plan-rev', harness: 'claude', action: 'plan' },
      item: wsItem,
      project: wsProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      addDirs: [repoA, repoB],
      logger: { log() {}, error() {} },
    });

    assert.equal(resRev.ok, true);
    assert.equal(reviseCount, 1, 'Plan revision must be hard-capped at 1 cycle');
    assert.deepEqual(reviewStages, ['stage-plan-review', 'stage-plan-review-2']);
    assert.equal(resRev.orchestrationMeta.planScope, 'agent');
    assert.equal(resRev.orchestrationMeta.reviewerVerdict, 'CHANGES_REQUESTED');
    assert.equal(resRev.orchestrationMeta.revised, true);
    assert.equal(resRev.orchestrationMeta.stages[0].role, 'Deep Researcher & Planner');
    assert.match(resRev.response, /Revised Cross-Repo Plan/);
    assert.match(resRev.response, /Plan Review \(`CHANGES_REQUESTED` after revision\)/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-052 orchestrator stage stall: auto-resumes once with externalSessionId, emits status_change, and aggregates usage', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-orch-stall-recover-'));
  const implCalls = [];
  const emittedEvents = [];

  try {
    const { plannerTarget: implTarget, reviewTarget } = makeBaseTargets({
      implementHandler: async (opts) => {
        implCalls.push({
          stage: opts.env.HANDOFF_ORCHESTRATE_STAGE,
          resume: opts.resumeSessionId,
          prompt: opts.prompt,
          idleTimeoutSeconds: opts.idleTimeoutSeconds,
        });
        if (implCalls.length === 1) {
          return {
            ok: false,
            code: 1,
            stalled: true,
            idleDurationMs: 600_000,
            lastToolCallTitle: 'Run npm test',
            externalSessionId: 'impl-stall-sess-1',
            error: 'ACP session stalled after 10m without updates (last tool: Run npm test)',
            response: '',
            usage: { input_tokens: 400, output_tokens: 100, total_tokens: 500 },
            numTurns: 1,
            durationMs: 600_000,
          };
        }
        return {
          ok: true,
          code: 0,
          stalled: false,
          externalSessionId: 'impl-stall-sess-1',
          response: 'Recovered and completed local commits cleanly.',
          usage: { input_tokens: 200, output_tokens: 100, total_tokens: 300 },
          numTurns: 1,
          durationMs: 4_000,
        };
      },
      reviewHandler: async () => ({
        ok: true,
        code: 0,
        externalSessionId: 'rev-ok-1',
        response: 'VERDICT: APPROVE\n- All checks verified.',
        usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 },
        numTurns: 1,
        durationMs: 1_000,
      }),
    });

    const res = await runQuickWorkWithReview({
      implementTarget: implTarget,
      reviewTarget,
      implementPrompt: 'Implement FEAT-052',
      session: { id: 'sess-orch-stall-1', harness: 'claude', action: 'work' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      idleTimeoutSeconds: 45,
      maxStallRetries: 1,
      onEvents: (evs) => emittedEvents.push(...evs),
      inspectRepoStateFn: () => ({ branch: 'feat/feat-052', headSha: 'abc1234' }),
      logger: { log() {}, error() {} },
    });

    assert.equal(res.ok, true);
    assert.equal(res.code, 0);
    assert.equal(implCalls.length, 2, 'Stalled stage must auto-resume exactly once');
    assert.equal(implCalls[0].idleTimeoutSeconds, 45);
    assert.equal(implCalls[1].resume, 'impl-stall-sess-1');
    assert.match(implCalls[1].prompt, /git status/i);
    assert.match(implCalls[1].prompt, /Run npm test/);
    assert.equal(res.usage.total_tokens, 950, 'Usage must aggregate initial stalled attempt + retry + review');
    assert.equal(res.orchestrationMeta.stages[0].stallRetries, 1);

    const statusEvents = emittedEvents.filter((e) => e.type === 'message' && e.kind === 'status_change');
    assert.equal(statusEvents.length, 1);
    assert.equal(statusEvents[0].senderType, 'system');
    assert.equal(statusEvents[0].metadata.stall_recovery, true);
    assert.equal(statusEvents[0].metadata.attempt, 1);
    assert.equal(statusEvents[0].metadata.external_session_id, 'impl-stall-sess-1');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-052 orchestrator stage stall: 2nd consecutive stall fails cleanly with actionable error and never loops', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-orch-stall-twice-'));
  let attempts = 0;
  const emittedEvents = [];

  try {
    const { plannerTarget: implTarget, reviewTarget } = makeBaseTargets({
      implementHandler: async () => {
        attempts += 1;
        return {
          ok: false,
          code: 1,
          stalled: true,
          idleDurationMs: 600_000,
          lastToolCallTitle: 'Run integration suite',
          externalSessionId: 'impl-stall-twice',
          error: 'ACP session stalled',
          response: '',
          usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
          numTurns: 1,
          durationMs: 600_000,
        };
      },
      reviewHandler: async () => {
        throw new Error('Reviewer must not run when implementer fails');
      },
    });

    const res = await runQuickWorkWithReview({
      implementTarget: implTarget,
      reviewTarget,
      implementPrompt: 'Implement FEAT-052',
      session: { id: 'sess-orch-stall-2', harness: 'claude', action: 'work' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      maxStallRetries: 1,
      onEvents: (evs) => emittedEvents.push(...evs),
      inspectRepoStateFn: () => ({ branch: 'feat/feat-052', headSha: 'abc1234' }),
      logger: { log() {}, error() {} },
    });

    assert.equal(res.ok, false);
    assert.notEqual(res.code, 0);
    assert.equal(attempts, 2, 'Must stop after 1 initial attempt + 1 bounded retry');
    assert.match(res.error, /stalled again after 1 automatic recovery attempt/i);
    assert.match(res.error, /Run integration suite/);
    const statusEvents = emittedEvents.filter((e) => e.type === 'message' && e.kind === 'status_change');
    assert.equal(statusEvents.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-052 runner single-turn stall recovery: auto-resumes once with externalSessionId and enforces merge/ephemeral-ask/cancelled safety guards', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-runner-stall-guards-'));
  const store = new MemoryDbStore();
  await store.createProject({ slug: 'handoff', name: 'Handoff', default_branch: 'v2' });
  const featItem = await store.createItem({
    project: 'handoff',
    type: 'feature',
    status: 'todo',
    priority: 'high',
    title: 'ACP Idle-Stall Watchdog',
    body: 'Verify runner stall recovery and safety guards.',
  });

  const runnerToken = 'test-stall-token';
  const { server, baseUrl } = await startTestServer(store, { runnerToken });

  const mockDetect = async () => ({
    defaultHarness: 'agy',
    installedIds: ['agy'],
    harnesses: createDefaultHarnessRegistry()
      .getStaticCatalog()
      .map((h) => ({ ...h, installed: h.id === 'agy', authenticated: h.id === 'agy' })),
  });
  const mockGh = async () => ({ installed: false, authenticated: false, version: '' });
  const baseRunnerOpts = {
    config: {
      serverUrl: baseUrl,
      runnerToken,
      runnerId: 'runner-stall-test',
      runnerName: 'runner-stall-test',
      projectPaths: { handoff: tmpDir },
      runner: { harness: 'agy', transport: 'acp', idleTimeoutSeconds: 30, maxStallRetries: 1 },
    },
    once: true,
    enableTerminal: false,
    detectHarnessesFn: mockDetect,
    detectGhFn: mockGh,
    probeQuotasFn: async () => [],
    discoverReposFn: async () => [],
    logsDir: tmpDir,
    logger: { log() {}, error() {} },
  };

  try {
    // 1. Direct non-merge, non-ephemeral run (`action: 'message'`) stalls once -> auto-resumes with externalSessionId and succeeds
    const recoverCalls = [];
    const { session: sRecover } = await store.enqueueSession({
      itemId: 'AGENT-HANDOFF',
      action: 'message',
      harness: 'agy',
      message: 'Check repo health',
    });

    await startRunnerLoop({
      ...baseRunnerOpts,
      acpSpawnFn: async (opts) => {
        recoverCalls.push({
          resume: opts.resumeSessionId,
          prompt: opts.prompt,
          idleTimeoutSeconds: opts.idleTimeoutSeconds,
        });
        if (recoverCalls.length === 1) {
          return {
            ok: false,
            code: 1,
            stalled: true,
            idleDurationMs: 30_000,
            lastToolCallTitle: 'Inspect git status',
            externalSessionId: 'direct-ext-42',
            error: 'ACP session stalled after 30s',
            response: '',
            usage: { input_tokens: 100, output_tokens: 40, total_tokens: 140 },
            numTurns: 1,
            durationMs: 30_000,
          };
        }
        return {
          ok: true,
          code: 0,
          stalled: false,
          externalSessionId: 'direct-ext-42',
          response: 'Repo health verified after auto-resume.',
          usage: { input_tokens: 80, output_tokens: 20, total_tokens: 100 },
          numTurns: 1,
          durationMs: 2_000,
        };
      },
    });

    assert.equal(recoverCalls.length, 2);
    assert.equal(recoverCalls[0].idleTimeoutSeconds, 30);
    assert.equal(recoverCalls[1].resume, 'direct-ext-42');
    assert.match(recoverCalls[1].prompt, /Inspect git status/);
    const doneRecover = await store.getSession(sRecover.id);
    assert.equal(doneRecover.status, 'completed');
    assert.equal(doneRecover.external_session_id, 'direct-ext-42');
    assert.equal(doneRecover.usage.total_tokens, 240);
    const recoverMsgs = await store.listMessages('AGENT-HANDOFF');
    assert.ok(
      recoverMsgs.some((m) => m.kind === 'status_change' && /Auto-recovering/i.test(m.content)),
      'Chat must record a status_change notice when auto-resume triggers'
    );

    // 2. action=merge with partial output before stall: NEVER auto-retried, fails cleanly with diagnostic in finalMessage
    let mergeAttempts = 0;
    const { session: sMerge } = await store.enqueueSession({
      itemId: featItem.id,
      action: 'merge',
      harness: 'agy',
      message: 'Merge PR #99',
      metadata: { source_branch: 'feat/feat-052', target_branch: 'v2' },
    });

    await startRunnerLoop({
      ...baseRunnerOpts,
      acpSpawnFn: async () => {
        mergeAttempts += 1;
        return {
          ok: false,
          code: 1,
          stalled: true,
          idleDurationMs: 600_000,
          lastToolCallTitle: 'gh pr merge',
          externalSessionId: 'merge-ext-99',
          error: 'ACP session stalled after 10m',
          response: 'Started merging branch feat/feat-052...',
          durationMs: 600_000,
        };
      },
    });

    assert.equal(mergeAttempts, 1, 'action=merge MUST NEVER auto-retry on stall');
    const doneMerge = await store.getSession(sMerge.id);
    assert.equal(doneMerge.status, 'failed');
    const featMsgs = await store.listMessages(featItem.id);
    assert.equal(
      featMsgs.some((m) => m.kind === 'status_change' && /Auto-recovering/i.test(m.content)),
      false,
      'action=merge must not emit auto-recovery status_change'
    );
    const mergeFinalMsg = featMsgs.filter((m) => m.sender_type === 'agent').pop();
    assert.ok(mergeFinalMsg, 'Merge stall must post final diagnostic message');
    assert.match(mergeFinalMsg.content, /Started merging branch feat\/feat-052/);
    assert.match(mergeFinalMsg.content, /Auto-retry is disabled for `action=merge`/);

    // 3. Ephemeral ask session: NEVER auto-retried on stall
    let askAttempts = 0;
    const { session: sAsk } = await store.enqueueSession({
      itemId: 'AGENT-HANDOFF',
      action: 'message',
      harness: 'agy',
      message: 'Quick read-only question',
      metadata: { ephemeral: true },
    });

    await startRunnerLoop({
      ...baseRunnerOpts,
      acpSpawnFn: async () => {
        askAttempts += 1;
        return {
          ok: false,
          code: 1,
          stalled: true,
          idleDurationMs: 600_000,
          lastToolCallTitle: 'read_file',
          externalSessionId: 'ask-ext-7',
          error: 'ACP session stalled after 10m',
          response: '',
          durationMs: 600_000,
        };
      },
    });

    assert.equal(askAttempts, 1, 'Ephemeral ask sessions MUST NEVER auto-retry on stall');
    const doneAsk = await store.getSession(sAsk.id);
    assert.equal(doneAsk.status, 'failed');

    // 4. User-cancelled session: NEVER auto-retried even if adapter returned stalled: true
    let cancelAttempts = 0;
    const { session: sCancel } = await store.enqueueSession({
      itemId: 'AGENT-HANDOFF',
      action: 'message',
      harness: 'agy',
      message: 'Cancel mid-flight',
    });

    await startRunnerLoop({
      ...baseRunnerOpts,
      acpSpawnFn: async (opts) => {
        cancelAttempts += 1;
        opts.onSpawn?.({ pid: 999, kill() {} }, { cancel() {} });
        await store.requestCancelSession(sCancel.id);
        // Trigger event flush so runner observes cancel_requested = true
        opts.onEvents?.([
          { type: 'message', senderType: 'agent', senderName: 'tool', kind: 'tool_call', content: 'working' },
        ]);
        await new Promise((r) => setTimeout(r, 50));
        return {
          ok: false,
          code: 1,
          stalled: true,
          idleDurationMs: 30_000,
          externalSessionId: 'cancel-ext-1',
          response: '',
          durationMs: 50,
        };
      },
    });

    assert.equal(cancelAttempts, 1, 'User-cancelled sessions MUST NEVER auto-retry');
    const doneCancel = await store.getSession(sCancel.id);
    assert.equal(doneCancel.status, 'cancelled');
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-015: runPlanWithReview recovers empty stage-plan-review (with and without deniedActions/ACP denials) via 1 resumed retry turn and falls back to SKIPPED with diagnostics on double-empty', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-bug015-plan-review-'));

  try {
    // Case A: Empty stage-plan-review WITHOUT deniedActions -> resumes externalSessionId and recovers
    const callsA = [];
    const targetsA = makeBaseTargets({
      plannerHandler: async () => ({
        ok: true,
        code: 0,
        externalSessionId: 'plan-a-1',
        response:
          '### Stage 1 Plan A\n1. Update helper functions in `src/core/orchestrator.js` to preserve clean review state.\n2. Verification: run `npm test` and syntax checks to confirm pass.',
        durationMs: 20,
      }),
      reviewHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        callsA.push({ stage: st, resume: opts.resumeSessionId, prompt: opts.prompt });
        if (st === 'stage-plan-review') {
          return {
            ok: true,
            code: 0,
            stopReason: 'end_turn',
            externalSessionId: 'rev-a-sess-1',
            response: '',
            durationMs: 20,
          };
        }
        if (st === 'stage-plan-review-retry') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'rev-a-sess-1',
            model: 'gpt-5.1-codex-mini',
            response: 'VERDICT: APPROVE\n- Recovered plan review cleanly.',
            durationMs: 25,
          };
        }
        throw new Error(`Unexpected review stage: ${st}`);
      },
    });

    const resA = await runPlanWithReview({
      plannerTarget: targetsA.plannerTarget,
      reviewTarget: targetsA.reviewTarget,
      planPrompt: 'Plan BUG-015 A',
      session: { id: 's-bug015-pr-a', harness: 'claude', action: 'plan' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      logger: { log() {}, error() {} },
    });

    assert.equal(resA.ok, true);
    assert.equal(resA.orchestrationMeta.reviewerVerdict, 'APPROVE');
    assert.deepEqual(
      callsA.map((c) => `${c.stage}:${c.resume}`),
      ['stage-plan-review:', 'stage-plan-review-retry:rev-a-sess-1']
    );
    assert.match(callsA[1].prompt, /VERDICT: APPROVE/);
    assert.match(resA.response, /Plan Review \(`APPROVE`\)/);

    // Case B: Empty stage-plan-review WITH deniedActions + ACP onPermissionRequest denial -> names blocked commands and recovers without polluting deniedActions
    const callsB = [];
    const targetsB = makeBaseTargets({
      plannerHandler: async () => ({
        ok: true,
        code: 0,
        externalSessionId: 'plan-b-1',
        response:
          '### Stage 1 Plan B\n1. Add `du` validator in `src/core/permissions/command-validators.js` with strict flag checks.\n2. Verification: run `npm test` and syntax checks.',
        durationMs: 20,
      }),
      reviewHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        callsB.push({ stage: st, resume: opts.resumeSessionId, prompt: opts.prompt });
        if (st === 'stage-plan-review') {
          await opts.onPermissionRequest?.(
            {
              toolName: 'run_command',
              title: 'Run shell',
              command: 'python3 -c "print(1)"',
              options: [{ optionId: 'reject_once', kind: 'reject_once' }],
            },
            {}
          );
          return {
            ok: true,
            code: 0,
            stopReason: 'end_turn',
            externalSessionId: 'rev-b-sess-2',
            deniedActions: [{ command: 'du -sh data/public_docs' }],
            response: '',
            durationMs: 25,
          };
        }
        if (st === 'stage-plan-review-retry') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'rev-b-sess-2',
            response: 'VERDICT: APPROVE\n- Verified without blocked shell calls.',
            durationMs: 20,
          };
        }
        throw new Error(`Unexpected review stage: ${st}`);
      },
    });

    const resB = await runPlanWithReview({
      plannerTarget: targetsB.plannerTarget,
      reviewTarget: targetsB.reviewTarget,
      planPrompt: 'Plan BUG-015 B',
      session: { id: 's-bug015-pr-b', harness: 'claude', action: 'plan' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      onPermissionRequest: async () => ({
        outcome: 'selected',
        optionId: 'reject_once',
        optionKind: 'reject_once',
        reason: 'Blocked in read-only sandbox mode',
      }),
      logger: { log() {}, error() {} },
    });

    assert.equal(resB.ok, true);
    assert.equal(resB.orchestrationMeta.reviewerVerdict, 'APPROVE');
    assert.deepEqual(resB.deniedActions, []);
    assert.equal(callsB.length, 2);
    assert.equal(callsB[1].stage, 'stage-plan-review-retry');
    assert.equal(callsB[1].resume, 'rev-b-sess-2');
    assert.match(callsB[1].prompt, /du -sh data\/public_docs/);
    assert.match(callsB[1].prompt, /python3 -c "print\(1\)"/);

    // Case C: Double-empty stage-plan-review -> falls back to SKIPPED with diagnostic denied-command reason
    const callsC = [];
    const targetsC = makeBaseTargets({
      plannerHandler: async () => ({
        ok: true,
        code: 0,
        externalSessionId: 'plan-c-1',
        response:
          '### Stage 1 Plan C\n1. Keep safe fallback in `src/core/cross-harness-orchestrator.js` with explicit diagnostics.\n2. Verification: run `npm test` and syntax checks to verify behavior.',
        durationMs: 20,
      }),
      reviewHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        callsC.push({ stage: st, resume: opts.resumeSessionId, prompt: opts.prompt });
        return {
          ok: true,
          code: 0,
          stopReason: 'end_turn',
          externalSessionId: '',
          deniedActions: st === 'stage-plan-review' ? [{ command: 'curl https://example.com' }] : [],
          response: '',
          durationMs: 15,
        };
      },
    });

    const resC = await runPlanWithReview({
      plannerTarget: targetsC.plannerTarget,
      reviewTarget: targetsC.reviewTarget,
      planPrompt: 'Plan BUG-015 C',
      session: { id: 's-bug015-pr-c', harness: 'claude', action: 'plan' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      logger: { log() {}, error() {} },
    });

    assert.equal(resC.ok, true);
    assert.equal(resC.orchestrationMeta.reviewerVerdict, 'UNREVIEWED');
    assert.equal(resC.orchestrationMeta.unreviewedPlan, true);
    assert.deepEqual(
      callsC.map((c) => c.stage),
      ['stage-plan-review', 'stage-plan-review-retry']
    );
    // Without externalSessionId, retry must inline the original review prompt
    assert.match(callsC[1].prompt, /Stage 1 Plan C/);
    assert.match(resC.orchestrationMeta.reviewSkippedReason, /empty reviewer output after 1 retry/i);
    assert.match(resC.orchestrationMeta.reviewSkippedReason, /curl https:\/\/example\.com/);
    assert.ok(resC.response.startsWith('### Stage 1 Plan C'));
    assert.match(resC.response, /Plan Review \(`UNREVIEWED`\)/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-015: stage-plan-revise recovers empty output via stage-plan-revise-retry and falls back cleanly on double-empty', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-bug015-plan-revise-'));

  try {
    // Case A: Empty stage-plan-revise recovers via stage-plan-revise-retry
    const plannerCallsA = [];
    const targetsA = makeBaseTargets({
      plannerHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        plannerCallsA.push({ stage: st, resume: opts.resumeSessionId, prompt: opts.prompt });
        if (st === 'stage-plan') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'planner-rev-1',
            response:
              '### Stage 1 Draft\n1. Update `src/core/orchestrator.js` with initial step and stage handling.\n2. Verification: run `npm test` and syntax checks.',
            durationMs: 20,
          };
        }
        if (st === 'stage-plan-revise') {
          return {
            ok: true,
            code: 0,
            stopReason: 'end_turn',
            externalSessionId: 'planner-rev-1',
            deniedActions: [{ command: 'python3 -c "check()"' }],
            response: '',
            durationMs: 15,
          };
        }
        if (st === 'stage-plan-revise-retry') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'planner-rev-1',
            model: 'claude-sonnet-4-5',
            response: '### Revised Plan After Retry\n1. Initial step.\n2. Address review finding.',
            durationMs: 25,
          };
        }
        throw new Error(`Unexpected planner stage: ${st}`);
      },
      reviewHandler: async (opts) => ({
        ok: true,
        code: 0,
        response:
          opts.env.HANDOFF_ORCHESTRATE_STAGE === 'stage-plan-review-2'
            ? 'VERDICT: APPROVE\n- Finding #2 addressed.'
            : 'VERDICT: CHANGES_REQUESTED\n- Add finding #2.',
        durationMs: 15,
      }),
    });

    const resA = await runPlanWithReview({
      plannerTarget: targetsA.plannerTarget,
      reviewTarget: targetsA.reviewTarget,
      planPrompt: 'Plan revision retry',
      session: { id: 's-bug015-rev-a', harness: 'claude', action: 'plan' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      logger: { log() {}, error() {} },
    });

    assert.equal(resA.ok, true);
    assert.equal(resA.externalSessionId, 'planner-rev-1');
    assert.equal(resA.orchestrationMeta.reviewerVerdict, 'APPROVE');
    assert.equal(resA.orchestrationMeta.revised, true);
    assert.deepEqual(
      plannerCallsA.map((c) => `${c.stage}:${c.resume}`),
      [
        'stage-plan:',
        'stage-plan-revise:planner-rev-1',
        'stage-plan-revise-retry:planner-rev-1',
      ]
    );
    assert.match(plannerCallsA[2].prompt, /python3 -c "check\(\)"/);
    assert.ok(resA.response.startsWith('### Revised Plan After Retry'));
    assert.match(resA.response, /Plan Review \(`APPROVE` after revision\)/);

    // Case B: Double-empty stage-plan-revise falls back to Stage 1 plan with diagnostic revisionSkippedReason
    const plannerCallsB = [];
    const targetsB = makeBaseTargets({
      plannerHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        plannerCallsB.push(st);
        if (st === 'stage-plan') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'planner-rev-2',
            response:
              '### Stage 1 Fallback Plan\n1. Safe baseline implementation in `src/core/orchestrator.js` and tests.\n2. Verification: run `npm test` and syntax checks.',
            durationMs: 20,
          };
        }
        return {
          ok: true,
          code: 0,
          stopReason: 'end_turn',
          externalSessionId: 'planner-rev-2',
          deniedActions: st === 'stage-plan-revise' ? [{ command: 'wget https://example.com' }] : [],
          response: '',
          durationMs: 15,
        };
      },
      reviewHandler: async () => ({
        ok: true,
        code: 0,
        response: 'VERDICT: CHANGES_REQUESTED\n- Missing detail.',
        durationMs: 15,
      }),
    });

    const resB = await runPlanWithReview({
      plannerTarget: targetsB.plannerTarget,
      reviewTarget: targetsB.reviewTarget,
      planPrompt: 'Plan revision double empty',
      session: { id: 's-bug015-rev-b', harness: 'claude', action: 'plan' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      logger: { log() {}, error() {} },
    });

    assert.equal(resB.ok, true);
    assert.equal(resB.orchestrationMeta.reviewerVerdict, 'CHANGES_REQUESTED');
    assert.equal(resB.orchestrationMeta.revised, false);
    assert.deepEqual(plannerCallsB, ['stage-plan', 'stage-plan-revise', 'stage-plan-revise-retry']);
    assert.match(resB.orchestrationMeta.revisionSkippedReason, /empty revision output after 1 retry/i);
    assert.match(resB.orchestrationMeta.revisionSkippedReason, /wget https:\/\/example\.com/);
    assert.ok(resB.response.startsWith('### Stage 1 Fallback Plan'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-015: runQuickWorkWithReview recovers empty stage-review via stage-review-retry and falls back to SKIPPED with ok:true on double-empty', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-bug015-quick-work-'));

  try {
    // Case A: Empty stage-review recovers via resumed stage-review-retry
    const reviewCallsA = [];
    const targetsA = makeBaseTargets({
      implementHandler: async () => ({
        ok: true,
        code: 0,
        externalSessionId: 'qw-impl-1',
        response: 'Committed local changes on fix/bug-015.',
        durationMs: 25,
      }),
      reviewHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        reviewCallsA.push({ stage: st, resume: opts.resumeSessionId, prompt: opts.prompt });
        if (st === 'stage-review') {
          return {
            ok: true,
            code: 0,
            stopReason: 'end_turn',
            externalSessionId: 'qw-rev-1',
            deniedActions: [{ command: 'python3 -m json.tool package.json' }],
            response: '',
            durationMs: 15,
          };
        }
        if (st === 'stage-review-retry') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'qw-rev-1',
            response: 'VERDICT: APPROVE\n- Quick work diff verified cleanly.',
            durationMs: 20,
          };
        }
        throw new Error(`Unexpected review stage: ${st}`);
      },
    });

    const resA = await runQuickWorkWithReview({
      implementTarget: targetsA.plannerTarget,
      reviewTarget: targetsA.reviewTarget,
      implementPrompt: 'Quick fix',
      session: { id: 's-bug015-qw-a', harness: 'claude', action: 'work' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      inspectRepoStateFn: () => ({ branch: 'fix/bug-015', headSha: 'abc015' }),
      logger: { log() {}, error() {} },
    });

    assert.equal(resA.ok, true);
    assert.equal(resA.orchestrationMeta.reviewerVerdict, 'APPROVE');
    assert.deepEqual(resA.deniedActions, []);
    assert.deepEqual(
      reviewCallsA.map((c) => `${c.stage}:${c.resume}`),
      ['stage-review:', 'stage-review-retry:qw-rev-1']
    );
    assert.match(reviewCallsA[1].prompt, /python3 -m json\.tool package\.json/);

    // Case B: Double-empty stage-review -> SKIPPED with ok:true (stage-review-retry excluded from failedPrimary)
    const reviewCallsB = [];
    const targetsB = makeBaseTargets({
      implementHandler: async () => ({
        ok: true,
        code: 0,
        externalSessionId: 'qw-impl-2',
        response: 'Committed local changes on fix/bug-015.',
        durationMs: 25,
      }),
      reviewHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        reviewCallsB.push(st);
        return {
          ok: true,
          code: 0,
          stopReason: 'end_turn',
          externalSessionId: 'qw-rev-2',
          deniedActions: st === 'stage-review' ? [{ command: 'du --files0-from=list.txt' }] : [],
          response: '',
          durationMs: 15,
        };
      },
    });

    const resB = await runQuickWorkWithReview({
      implementTarget: targetsB.plannerTarget,
      reviewTarget: targetsB.reviewTarget,
      implementPrompt: 'Quick fix double empty',
      session: { id: 's-bug015-qw-b', harness: 'claude', action: 'work' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      inspectRepoStateFn: () => ({ branch: 'fix/bug-015', headSha: 'def015' }),
      logger: { log() {}, error() {} },
    });

    assert.equal(resB.ok, true, 'Quick Work must still succeed when optional Code Reviewer falls back to SKIPPED');
    assert.equal(resB.orchestrationMeta.reviewerVerdict, 'SKIPPED');
    assert.deepEqual(reviewCallsB, ['stage-review', 'stage-review-retry']);
    assert.match(resB.orchestrationMeta.reviewSkippedReason, /empty reviewer output after 1 retry/i);
    assert.match(resB.orchestrationMeta.reviewSkippedReason, /du --files0-from=list\.txt/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-015: runCrossHarnessOrchestration recovers empty stage-review, blocks Stage 4 Delivery on double-empty instead of UNKNOWN bypass, and survives double-empty stage-plan-review', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-bug015-orch-'));

  try {
    // Case A: Empty stage-review with deniedActions recovers via stage-review-retry -> proceeds to Stage 4 Delivery & Merge Card
    const stagesA = [];
    const mergesA = [];
    let retryPromptA = '';
    const tA = makeBaseTargets({
      implementHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        stagesA.push(st);
        if (st === 'stage-implement') {
          return { ok: true, code: 0, externalSessionId: 'impl-a', response: 'Committed locally.', durationMs: 20 };
        }
        if (st === 'stage-deliver') {
          return { ok: true, code: 0, externalSessionId: 'impl-a', response: 'Opened https://github.com/Breakpoint23/handoff/pull/150', durationMs: 20 };
        }
        throw new Error(`Unexpected implement stage: ${st}`);
      },
      reviewHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        stagesA.push(st);
        if (st === 'stage-review') {
          return {
            ok: true,
            code: 0,
            stopReason: 'end_turn',
            externalSessionId: 'orch-rev-a',
            deniedActions: [{ command: 'awk "{print $1}" src/server.js' }],
            response: '',
            durationMs: 15,
          };
        }
        if (st === 'stage-review-retry') {
          assert.equal(opts.resumeSessionId, 'orch-rev-a');
          retryPromptA = opts.prompt;
          return { ok: true, code: 0, externalSessionId: 'orch-rev-a', response: 'VERDICT: APPROVE\n- Clean diff.', durationMs: 20 };
        }
        throw new Error(`Unexpected review stage: ${st}`);
      },
    });

    const resA = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          plan: { ...tA.plannerTarget, enabled: false },
          explore: { ...tA.exploreTarget, enabled: false },
          implement: tA.plannerTarget,
          review: tA.reviewTarget,
        },
      },
      session: { id: 's-bug015-orch-a', harness: 'claude', action: 'orchestrate', metadata: { delivery_policy: 'pr_approval', target_branch: 'v2' } },
      item: { ...sampleItem, body: '### Proposed Plan\n1. Ready.' },
      project: sampleProject,
      recentMessages: [],
      cwd: tmpDir,
      logsDir: tmpDir,
      inspectRepoStateFn: async () => ({
        branch: 'fix/bug-015-reviewer-empty-retry',
        headSha: 'abc015a',
        prUrl: 'https://github.com/Breakpoint23/handoff/pull/150',
      }),
      onSubmitMergeProposal: async (p) => { mergesA.push(p); return { proposal: { id: 'pm-150' } }; },
      logger: { log() {}, error() {} },
    });

    assert.equal(resA.ok, true);
    assert.equal(resA.orchestrationMeta.reviewerVerdict, 'APPROVE');
    assert.deepEqual(resA.deniedActions, [], 'Recovered read-only reviewer denials must not trigger needsApproval');
    assert.deepEqual(stagesA, ['stage-implement', 'stage-review', 'stage-review-retry', 'stage-deliver']);
    assert.match(retryPromptA, /awk "\{print \$1\}" src\/server\.js/);
    assert.equal(mergesA.length, 1);

    // Case B: Double-empty stage-review MUST fail with reviewerVerdict='ERROR' and block Stage 4 Delivery (no UNKNOWN bypass!)
    const stagesB = [];
    const mergesB = [];
    const tB = makeBaseTargets({
      implementHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        stagesB.push(st);
        if (st === 'stage-implement') {
          return { ok: true, code: 0, externalSessionId: 'impl-b', response: 'Committed locally.', durationMs: 20 };
        }
        throw new Error(`Stage ${st} must NOT run after empty Code Review retry failure`);
      },
      reviewHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        stagesB.push(st);
        return {
          ok: true,
          code: 0,
          stopReason: 'end_turn',
          externalSessionId: 'orch-rev-b',
          deniedActions: st === 'stage-review' ? [{ command: 'python3 -c "bad()"' }] : [],
          response: '',
          durationMs: 15,
        };
      },
    });

    const resB = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          plan: { ...tB.plannerTarget, enabled: false },
          explore: { ...tB.exploreTarget, enabled: false },
          implement: tB.plannerTarget,
          review: tB.reviewTarget,
        },
      },
      session: { id: 's-bug015-orch-b', harness: 'claude', action: 'orchestrate', metadata: { delivery_policy: 'pr_approval', target_branch: 'v2' } },
      item: { ...sampleItem, body: '### Proposed Plan\n1. Ready.' },
      project: sampleProject,
      recentMessages: [],
      cwd: tmpDir,
      logsDir: tmpDir,
      inspectRepoStateFn: async () => ({
        branch: 'fix/bug-015-reviewer-empty-retry',
        headSha: 'abc015b',
        prUrl: 'https://github.com/Breakpoint23/handoff/pull/151',
      }),
      onSubmitMergeProposal: async (p) => { mergesB.push(p); return { proposal: { id: 'pm-151' } }; },
      logger: { log() {}, error() {} },
    });

    assert.equal(resB.ok, false);
    assert.equal(resB.code, 1);
    assert.equal(resB.orchestrationMeta.reviewerVerdict, 'ERROR');
    assert.equal(resB.orchestrationMeta.mergeProposalSubmitted, false);
    assert.equal(mergesB.length, 0);
    assert.deepEqual(stagesB, ['stage-implement', 'stage-review', 'stage-review-retry']);
    assert.match(resB.error, /Review stage stage-review.*returned empty output after 1 retry/i);
    assert.match(resB.error, /python3 -c "bad\(\)"/);

    // Case C: Double-empty stage-plan-review in runCrossHarnessOrchestration marks UNREVIEWED (pauses by default, proceeds when allowUnreviewedPlan=true)
    const stagesC = [];
    const tC = makeBaseTargets({
      implementHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        stagesC.push(st);
        if (st === 'stage-plan') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'plan-c',
            response:
              '### Stage 1 Plan\n1. Update `src/core/cross-harness-orchestrator.js` with plan-review fallback handling.\n2. Verification: run `npm test` and syntax checks.',
            durationMs: 20,
          };
        }
        if (st === 'stage-implement') {
          return { ok: true, code: 0, externalSessionId: 'impl-c', response: 'Committed locally.', durationMs: 20 };
        }
        if (st === 'stage-deliver') {
          return { ok: true, code: 0, externalSessionId: 'impl-c', response: 'Opened https://github.com/Breakpoint23/handoff/pull/152', durationMs: 20 };
        }
        throw new Error(`Unexpected implement stage: ${st}`);
      },
      reviewHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        stagesC.push(st);
        if (st === 'stage-plan-review' || st === 'stage-plan-review-retry') {
          return { ok: true, code: 0, stopReason: 'end_turn', externalSessionId: 'pr-c', response: '', durationMs: 10 };
        }
        if (st === 'stage-review') {
          return { ok: true, code: 0, response: 'VERDICT: APPROVE\n- LGTM.', durationMs: 15 };
        }
        throw new Error(`Unexpected review stage: ${st}`);
      },
    });

    const resC = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 1,
        allowUnreviewedPlan: true,
        stages: {
          plan: { ...tC.plannerTarget, enabled: true },
          explore: { ...tC.exploreTarget, enabled: true },
          implement: tC.plannerTarget,
          review: tC.reviewTarget,
        },
      },
      session: { id: 's-bug015-orch-c', harness: 'claude', action: 'orchestrate', metadata: { delivery_policy: 'pr_approval', target_branch: 'v2' } },
      item: sampleItem,
      project: sampleProject,
      recentMessages: [],
      cwd: tmpDir,
      logsDir: tmpDir,
      inspectRepoStateFn: async () => ({
        branch: 'fix/bug-015-reviewer-empty-retry',
        headSha: 'abc015c',
        prUrl: 'https://github.com/Breakpoint23/handoff/pull/152',
      }),
      onSubmitMergeProposal: async () => ({ proposal: { id: 'pm-152' } }),
      logger: { log() {}, error() {} },
    });

    assert.equal(resC.ok, true, 'Double-empty stage-plan-review with allowUnreviewedPlan=true must proceed cleanly');
    assert.equal(resC.orchestrationMeta.planReviewVerdict, 'UNREVIEWED');
    assert.match(resC.orchestrationMeta.planReviewSkippedReason, /empty reviewer output after 1 retry/i);
    assert.equal(resC.orchestrationMeta.reviewerVerdict, 'APPROVE');
    assert.deepEqual(stagesC, [
      'stage-plan',
      'stage-plan-review',
      'stage-plan-review-retry',
      'stage-implement',
      'stage-review',
      'stage-deliver',
    ]);

    // Case D: Reviewer prompts include concise read-only tool hygiene note
    const codeReviewPrompt = buildReviewStagePrompt({
      item: sampleItem,
      project: sampleProject,
      session: { id: 's-prompt-1' },
      implementSummary: 'Done.',
      targetBranch: 'v2',
    });
    const ticketPlanReviewPrompt = buildPlanReviewStagePrompt({
      item: sampleItem,
      project: sampleProject,
      session: { id: 's-prompt-2' },
      proposedPlan: '### Plan\n1. Step',
      planScope: 'ticket',
    });
    const agentPlanReviewPrompt = buildPlanReviewStagePrompt({
      item: { ...sampleItem, id: 'AGENT-HANDOFF', type: 'agent' },
      project: sampleProject,
      session: { id: 's-prompt-3' },
      proposedPlan: '### Research\n1. Step',
      planScope: 'agent',
    });
    for (const p of [codeReviewPrompt, ticketPlanReviewPrompt, agentPlanReviewPrompt]) {
      assert.match(p, /read_file.*simple whitelisted read-only commands/i);
      assert.match(p, /complex compound shell chains/i);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-086: zero double-retry invariant (stall on attempt 0 + empty on attempt 1 stops strictly at 1 total retry)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-feat086-no-double-retry-'));
  const planCalls = [];

  try {
    const targets = makeBaseTargets({
      plannerHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        planCalls.push({ stage: st, resume: opts.resumeSessionId });
        if (planCalls.length === 1) {
          return {
            ok: false,
            code: 1,
            stalled: true,
            idleDurationMs: 600_000,
            lastToolCallTitle: 'grep_search',
            externalSessionId: 'plan-stall-empty-1',
            error: 'ACP session stalled',
            response: '',
            durationMs: 600_000,
          };
        }
        return {
          ok: true,
          code: 0,
          stopReason: 'end_turn',
          externalSessionId: 'plan-stall-empty-1',
          response: '',
          durationMs: 100,
        };
      },
      reviewHandler: async () => {
        throw new Error('Reviewer must not run when Stage 1 Plan fails');
      },
    });

    const res = await runPlanWithReview({
      plannerTarget: targets.plannerTarget,
      reviewTarget: targets.reviewTarget,
      planPrompt: 'Plan FEAT-086',
      session: { id: 's-feat086-single-budget', harness: 'claude', action: 'plan' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      logger: { log() {}, error() {} },
    });

    assert.equal(res.ok, false);
    assert.equal(planCalls.length, 2, 'Must execute strictly 1 initial + 1 retry (zero double-retry)');
    assert.deepEqual(
      planCalls.map((c) => c.stage),
      ['stage-plan', 'stage-plan-retry']
    );
    assert.match(res.error, /stage-plan-retry.*returned empty output/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-086: ACP policy_denied_abort guided recovery across runCrossHarnessOrchestration, runPlanWithReview, and runQuickWorkWithReview preserves attempt-0 deniedPermissions', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-feat086-policy-orch-'));

  const policyDenyHandler = async (reqInfo) => ({
    outcome: 'selected',
    optionId: 'reject_once',
    optionKind: 'reject_once',
    decidedBy: 'runner:permission-policy',
    policyRule: 'readonly_deny_shell',
    reason: `Blocked by policy: ${reqInfo.command || reqInfo.title}`,
  });

  try {
    // 1. runCrossHarnessOrchestration: stage-implement aborts with non-zero exit after policy denial -> 1 guided recovery -> succeeds
    const orchImplCalls = [];
    const orchTargets = makeBaseTargets({
      implementHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        if (st === 'stage-implement') {
          orchImplCalls.push({ prompt: opts.prompt, resume: opts.resumeSessionId });
          if (orchImplCalls.length === 1) {
            await opts.onPermissionRequest?.(
              {
                toolName: 'run_command',
                command: 'git push --force origin v2',
                options: [{ optionId: 'reject_once', kind: 'reject_once' }],
              },
              {}
            );
            return {
              ok: false,
              code: 1,
              error: 'aborted after tool denial',
              externalSessionId: 'orch-impl-pol-1',
              response: '',
              durationMs: 25,
            };
          }
          return {
            ok: true,
            code: 0,
            externalSessionId: 'orch-impl-pol-1',
            response: 'Adapted without force-push and committed locally.',
            durationMs: 30,
          };
        }
        if (st === 'stage-deliver') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'orch-impl-pol-1',
            response: 'Opened https://github.com/Breakpoint23/handoff/pull/186',
            durationMs: 20,
          };
        }
        throw new Error(`Unexpected implement stage: ${st}`);
      },
      reviewHandler: async () => ({
        ok: true,
        code: 0,
        response: 'VERDICT: APPROVE\n- Clean.',
        durationMs: 15,
      }),
    });

    const orchRes = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          plan: { ...orchTargets.plannerTarget, enabled: false },
          explore: { ...orchTargets.exploreTarget, enabled: false },
          implement: orchTargets.plannerTarget,
          review: orchTargets.reviewTarget,
        },
      },
      session: {
        id: 's-feat086-orch',
        harness: 'claude',
        action: 'orchestrate',
        metadata: { delivery_policy: 'branch_only', target_branch: 'v2' },
      },
      item: { ...sampleItem, body: '### Proposed Plan\n1. Ship FEAT-086.' },
      project: sampleProject,
      recentMessages: [],
      cwd: tmpDir,
      logsDir: tmpDir,
      onPermissionRequest: policyDenyHandler,
      inspectRepoStateFn: async () => ({ branch: 'feat/feat-086', headSha: 'abc086' }),
      logger: { log() {}, error() {} },
    });

    assert.equal(orchRes.ok, true);
    assert.equal(orchImplCalls.length, 2);
    assert.equal(orchImplCalls[1].resume, 'orch-impl-pol-1');
    assert.match(orchImplCalls[1].prompt, /git push --force origin v2/);
    assert.match(orchImplCalls[1].prompt, /readonly_deny_shell/);
    assert.match(orchImplCalls[1].prompt, /Do NOT retry, rephrase, or attempt to bypass/i);
    assert.equal(orchRes.deniedPermissions.length, 1, 'Attempt-0 deniedPermissions must survive merge');
    assert.equal(orchRes.deniedPermissions[0].decidedBy, 'runner:permission-policy');
    assert.equal(orchRes.orchestrationMeta.recovery.retries, 1);
    assert.equal(orchRes.orchestrationMeta.recovery.stages[0].category, 'policy_denied_abort');
    assert.equal(orchRes.orchestrationMeta.recovery.stages[0].recovered, true);

    // 2. runQuickWorkWithReview (action=work): stage-implement aborts after policy denial -> 1 guided recovery -> succeeds
    const qwCalls = [];
    const qwTargets = makeBaseTargets({
      implementHandler: async (opts) => {
        qwCalls.push({ prompt: opts.prompt, resume: opts.resumeSessionId });
        if (qwCalls.length === 1) {
          await opts.onPermissionRequest?.(
            { toolName: 'run_command', command: 'curl https://evil.test' },
            {}
          );
          return {
            ok: true,
            code: 0,
            stopReason: 'end_turn',
            externalSessionId: 'qw-pol-1',
            response: '',
            durationMs: 20,
          };
        }
        return {
          ok: true,
          code: 0,
          externalSessionId: 'qw-pol-1',
          response: 'Quick Work recovered without blocked curl.',
          durationMs: 25,
        };
      },
      reviewHandler: async () => ({
        ok: true,
        code: 0,
        response: 'VERDICT: APPROVE\n- Looks good.',
        durationMs: 15,
      }),
    });

    const qwRes = await runQuickWorkWithReview({
      implementTarget: qwTargets.plannerTarget,
      reviewTarget: qwTargets.reviewTarget,
      implementPrompt: 'Quick Work FEAT-086',
      session: { id: 's-feat086-qw', harness: 'claude', action: 'work' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      onPermissionRequest: policyDenyHandler,
      inspectRepoStateFn: () => ({ branch: 'feat/feat-086', headSha: 'abc086' }),
      logger: { log() {}, error() {} },
    });

    assert.equal(qwRes.ok, true);
    assert.equal(qwCalls.length, 2);
    assert.match(qwCalls[1].prompt, /curl https:\/\/evil\.test/);
    assert.match(qwCalls[1].prompt, /readonly_deny_shell/);
    assert.equal(qwRes.deniedPermissions.length, 1);
    assert.equal(qwRes.orchestrationMeta.recovery.retries, 1);

    // 3. runPlanWithReview: human rejection on stage-plan performs strictly 0 retries
    let humanPlanCalls = 0;
    const humanTargets = makeBaseTargets({
      plannerHandler: async (opts) => {
        humanPlanCalls += 1;
        await opts.onPermissionRequest?.(
          { toolName: 'run_command', command: 'rm -rf tmp' },
          {}
        );
        return { ok: true, code: 0, stopReason: 'end_turn', response: '', durationMs: 15 };
      },
      reviewHandler: async () => ({ ok: true, code: 0, response: 'VERDICT: APPROVE', durationMs: 10 }),
    });

    const humanRes = await runPlanWithReview({
      plannerTarget: humanTargets.plannerTarget,
      reviewTarget: humanTargets.reviewTarget,
      planPrompt: 'Plan with human rejection',
      session: { id: 's-feat086-human', harness: 'claude', action: 'plan' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      onPermissionRequest: async () => ({
        outcome: 'selected',
        optionId: 'reject_once',
        optionKind: 'reject_once',
        decidedBy: 'user',
        reason: 'User explicitly rejected',
      }),
      logger: { log() {}, error() {} },
    });

    assert.equal(humanRes.ok, false);
    assert.equal(humanPlanCalls, 1, 'Explicit human rejection must strictly perform 0 retries');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-086: transient ACP crash auto-resumes once with jittered sleepFn + git status prompt, and exhausted crash emits recovery metadata & notice', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-feat086-crash-'));

  try {
    // Case A: Transient EPIPE crash recovers on attempt 1 with injectable sleepFn (1000-3000ms)
    const sleepCallsA = [];
    const implCallsA = [];
    const emittedA = [];
    const tA = makeBaseTargets({
      implementHandler: async (opts) => {
        implCallsA.push({ prompt: opts.prompt, resume: opts.resumeSessionId });
        if (implCallsA.length === 1) {
          return {
            ok: false,
            code: 1,
            error: 'write EPIPE: ACP process exited unexpectedly',
            externalSessionId: 'crash-ext-1',
            response: '',
            durationMs: 40,
          };
        }
        return {
          ok: true,
          code: 0,
          externalSessionId: 'crash-ext-1',
          response: 'Checked git status and finished local commits.',
          durationMs: 30,
        };
      },
      reviewHandler: async () => ({
        ok: true,
        code: 0,
        response: 'VERDICT: APPROVE\n- Verified.',
        durationMs: 15,
      }),
    });

    const resA = await runQuickWorkWithReview({
      implementTarget: tA.plannerTarget,
      reviewTarget: tA.reviewTarget,
      implementPrompt: 'Fix transient crash',
      session: { id: 's-feat086-crash-ok', harness: 'claude', action: 'work' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      randomFn: () => 0.5,
      sleepFn: async (ms) => {
        sleepCallsA.push(ms);
      },
      onEvents: (evs) => emittedA.push(...evs),
      inspectRepoStateFn: () => ({ branch: 'feat/feat-086', headSha: 'abc086' }),
      logger: { log() {}, error() {} },
    });

    assert.equal(resA.ok, true);
    assert.equal(implCallsA.length, 2);
    assert.deepEqual(sleepCallsA, [2000]);
    assert.equal(implCallsA[1].resume, 'crash-ext-1');
    assert.match(implCallsA[1].prompt, /git status/i);
    assert.match(implCallsA[1].prompt, /git diff/i);
    assert.equal(resA.orchestrationMeta.recovery.retries, 1);
    assert.equal(resA.orchestrationMeta.recovery.stages[0].category, 'transient_crash');
    assert.equal(resA.orchestrationMeta.recovery.stages[0].recovered, true);
    assert.equal(resA.orchestrationMeta.recovery.stages[0].backoff_ms, 2000);

    // Case B: Consecutive transient crashes exhaust budget -> fails cleanly, emits recovery_exhausted status_change + structured recovery meta
    const sleepCallsB = [];
    const emittedB = [];
    let crashAttemptsB = 0;
    const tB = makeBaseTargets({
      implementHandler: async () => {
        crashAttemptsB += 1;
        return {
          ok: false,
          code: 139,
          signal: 'SIGSEGV',
          error: 'ACP process exited unexpectedly (SIGSEGV)',
          externalSessionId: 'crash-ext-2',
          response: '',
          durationMs: 25,
        };
      },
      reviewHandler: async () => {
        throw new Error('Reviewer must not run after exhausted crash');
      },
    });

    const resB = await runQuickWorkWithReview({
      implementTarget: tB.plannerTarget,
      reviewTarget: tB.reviewTarget,
      implementPrompt: 'Fix double crash',
      session: { id: 's-feat086-crash-exhaust', harness: 'claude', action: 'work' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      randomFn: () => 0.25,
      sleepFn: async (ms) => {
        sleepCallsB.push(ms);
      },
      onEvents: (evs) => emittedB.push(...evs),
      inspectRepoStateFn: () => ({ branch: 'feat/feat-086', headSha: 'abc086' }),
      logger: { log() {}, error() {} },
    });

    assert.equal(resB.ok, false);
    assert.equal(crashAttemptsB, 2);
    assert.deepEqual(sleepCallsB, [1500]);
    assert.equal(resB.recoveryMeta.category, 'transient_crash');
    assert.equal(resB.recoveryMeta.retries, 1);
    assert.equal(resB.recoveryMeta.recovered, false);
    assert.equal(resB.recoveryMeta.reason, 'retry_limit_reached');
    const exhaustedNotice = emittedB.find(
      (e) => e.type === 'message' && e.kind === 'status_change' && e.metadata?.recovery_exhausted === true
    );
    assert.ok(exhaustedNotice, 'Exhausted transient crash must emit a system status_change notice');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-086 runner single-turn recovery: policy_denied_abort recovery, exhausted fail-closed (never silent completed), transient crash backoff, and non-retryable failure_triage/auth guards', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-feat086-runner-single-'));
  const store = new MemoryDbStore();
  await store.createProject({ slug: 'handoff', name: 'Handoff', default_branch: 'v2' });

  const runnerToken = 'test-feat086-token';
  const { server, baseUrl } = await startTestServer(store, { runnerToken });

  const mockDetect = async () => ({
    defaultHarness: 'agy',
    installedIds: ['agy'],
    harnesses: createDefaultHarnessRegistry()
      .getStaticCatalog()
      .map((h) => ({ ...h, installed: h.id === 'agy', authenticated: h.id === 'agy' })),
  });
  const mockGh = async () => ({ installed: false, authenticated: false, version: '' });
  const sleepCalls = [];
  const baseRunnerOpts = {
    config: {
      serverUrl: baseUrl,
      runnerToken,
      runnerId: 'runner-feat086-test',
      runnerName: 'runner-feat086-test',
      projectPaths: { handoff: tmpDir },
      runner: { harness: 'agy', transport: 'acp', maxRecoveryRetries: 1 },
    },
    once: true,
    enableTerminal: false,
    detectHarnessesFn: mockDetect,
    detectGhFn: mockGh,
    probeQuotasFn: async () => [],
    discoverReposFn: async () => [],
    randomFn: () => 0.5,
    sleepFn: async (ms) => {
      sleepCalls.push(ms);
    },
    logsDir: tmpDir,
    logger: { log() {}, error() {} },
  };

  try {
    // 1. Single-turn Agent Advisor (read-only) hits ACP policy denial + empty abort -> 1 guided recovery -> succeeds
    const polCalls = [];
    const { session: sPolRecover } = await store.enqueueSession({
      itemId: 'AGENT-HANDOFF',
      action: 'message',
      harness: 'agy',
      sandbox: true,
      message: 'Check repo status',
    });

    await startRunnerLoop({
      ...baseRunnerOpts,
      acpSpawnFn: async (opts) => {
        polCalls.push({ prompt: opts.prompt, resume: opts.resumeSessionId });
        if (polCalls.length === 1) {
          await opts.onPermissionRequest?.({
            toolName: 'run_command',
            kind: 'execute',
            command: 'rm -rf tmp_dir',
            options: [{ optionId: 'reject_once', kind: 'reject_once' }],
          });
          return {
            ok: true,
            code: 0,
            stopReason: 'end_turn',
            externalSessionId: 'single-pol-1',
            response: '',
            durationMs: 25,
          };
        }
        return {
          ok: true,
          code: 0,
          externalSessionId: 'single-pol-1',
          response: 'Recovered cleanly after read-only policy denial.',
          durationMs: 20,
        };
      },
    });

    assert.equal(polCalls.length, 2);
    assert.equal(polCalls[1].resume, 'single-pol-1');
    assert.match(polCalls[1].prompt, /rm -rf tmp_dir/);
    assert.match(polCalls[1].prompt, /Do NOT retry, rephrase, or attempt to bypass/i);
    const donePolRecover = await store.getSession(sPolRecover.id);
    assert.equal(donePolRecover.status, 'completed');
    assert.equal(donePolRecover.metadata?.recovery?.category, 'policy_denied_abort');
    assert.equal(donePolRecover.metadata?.recovery?.retries, 1);
    assert.equal(donePolRecover.metadata?.recovery?.recovered, true);
    assert.equal(donePolRecover.metadata?.recovery?.policy_denials?.length, 1);

    // 2. Single-turn exhausted empty policy_denied_abort MUST mark session failed (NEVER silent completed!)
    let exhaustedPolCalls = 0;
    const { session: sPolExhaust } = await store.enqueueSession({
      itemId: 'AGENT-HANDOFF',
      action: 'message',
      harness: 'agy',
      sandbox: true,
      message: 'Keep hitting denied command',
    });

    await startRunnerLoop({
      ...baseRunnerOpts,
      acpSpawnFn: async (opts) => {
        exhaustedPolCalls += 1;
        await opts.onPermissionRequest?.({
          toolName: 'run_command',
          kind: 'execute',
          command: 'rm -rf forbidden',
          options: [{ optionId: 'reject_once', kind: 'reject_once' }],
        });
        return {
          ok: true,
          code: 0,
          stopReason: 'end_turn',
          externalSessionId: 'single-pol-2',
          response: '',
          durationMs: 20,
        };
      },
    });

    assert.equal(exhaustedPolCalls, 2);
    const donePolExhaust = await store.getSession(sPolExhaust.id);
    assert.equal(donePolExhaust.status, 'failed', 'Exhausted empty policy-denial turn must NEVER complete silently');
    assert.equal(donePolExhaust.metadata?.recovery?.category, 'policy_denied_abort');
    assert.equal(donePolExhaust.metadata?.recovery?.recovered, false);
    const agentMsgs = await store.listMessages('AGENT-HANDOFF');
    assert.ok(
      agentMsgs.some((m) => m.kind === 'status_change' && m.metadata?.recovery_exhausted === true),
      'Exhausted policy-denial recovery must emit system status_change notice'
    );

    // 3. Single-turn transient crash auto-resumes once with backoff
    let crashSingleCalls = 0;
    const { session: sCrash } = await store.enqueueSession({
      itemId: 'AGENT-HANDOFF',
      action: 'message',
      harness: 'agy',
      message: 'Run health check',
    });
    await startRunnerLoop({
      ...baseRunnerOpts,
      acpSpawnFn: async (opts) => {
        crashSingleCalls += 1;
        if (crashSingleCalls === 1) {
          return {
            ok: false,
            code: 1,
            error: 'write EPIPE: broken pipe',
            externalSessionId: 'single-crash-1',
            response: '',
            durationMs: 20,
          };
        }
        return {
          ok: true,
          code: 0,
          externalSessionId: 'single-crash-1',
          response: 'Health check completed after transient crash resume.',
          durationMs: 20,
        };
      },
    });
    assert.equal(crashSingleCalls, 2);
    assert.deepEqual(sleepCalls, [2000]);
    const doneCrash = await store.getSession(sCrash.id);
    assert.equal(doneCrash.status, 'completed');
    assert.equal(doneCrash.metadata?.recovery?.category, 'transient_crash');
    assert.equal(doneCrash.metadata?.recovery?.recovered, true);

    // 4. Non-retryable is_failure_triage -> 0 retries even on transient crash
    let triageCalls = 0;
    const { session: sTriage } = await store.enqueueSession({
      itemId: 'AGENT-HANDOFF',
      action: 'message',
      harness: 'agy',
      message: 'Triage failure',
      metadata: { is_failure_triage: true },
    });
    await startRunnerLoop({
      ...baseRunnerOpts,
      acpSpawnFn: async () => {
        triageCalls += 1;
        return {
          ok: false,
          code: 1,
          error: 'write EPIPE',
          response: '',
          durationMs: 15,
        };
      },
    });
    assert.equal(triageCalls, 1, 'is_failure_triage sessions must strictly perform 0 retries');
    const doneTriage = await store.getSession(sTriage.id);
    assert.equal(doneTriage.status, 'failed');

    // 5. Non-retryable auth_failure -> 0 retries
    let authCalls = 0;
    const { session: sAuth } = await store.enqueueSession({
      itemId: 'AGENT-HANDOFF',
      action: 'message',
      harness: 'agy',
      message: 'Auth error turn',
    });
    await startRunnerLoop({
      ...baseRunnerOpts,
      acpSpawnFn: async () => {
        authCalls += 1;
        return {
          ok: false,
          code: 1,
          error: 'HTTP 401 Unauthorized: invalid API key',
          response: '',
          durationMs: 15,
        };
      },
    });
    assert.equal(authCalls, 1, 'Auth/credential failures must strictly perform 0 retries');
    const doneAuth = await store.getSession(sAuth.id);
    assert.equal(doneAuth.status, 'failed');
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-086 regression: attempt-0 recovery (with and without partial text) followed by attempt-1 human_rejected empty abort fails closed in both orchestrator and single-turn runner', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-feat086-retry-human-rej-'));

  try {
    // 1. Orchestrator writable stage-implement: attempt 0 transient_crash (no partial text) -> attempt 1 human_rejected empty ok:true
    for (const partialText of ['', 'Partial work before crash...']) {
      let implCalls = 0;
      let reviewCalled = false;
      const targets = makeBaseTargets({
        implementHandler: async (opts) => {
          implCalls += 1;
          if (implCalls === 1) {
            return {
              ok: false,
              code: 1,
              error: 'write EPIPE: ACP process exited unexpectedly',
              externalSessionId: 'retry-human-orch-1',
              response: partialText,
              durationMs: 25,
            };
          }
          await opts.onPermissionRequest?.(
            {
              toolName: 'run_command',
              command: 'rm -rf tmp_build',
              options: [{ optionId: 'reject_once', kind: 'reject_once' }],
            },
            {}
          );
          return {
            ok: true,
            code: 0,
            stopReason: 'end_turn',
            externalSessionId: 'retry-human-orch-1',
            response: '',
            durationMs: 20,
          };
        },
        reviewHandler: async () => {
          reviewCalled = true;
          return { ok: true, code: 0, response: 'VERDICT: APPROVE', durationMs: 10 };
        },
      });

      const res = await runQuickWorkWithReview({
        implementTarget: targets.plannerTarget,
        reviewTarget: targets.reviewTarget,
        implementPrompt: 'Implement with retry then human rejection',
        session: { id: `s-retry-human-${partialText ? 'partial' : 'empty'}`, harness: 'claude', action: 'work' },
        item: sampleItem,
        project: sampleProject,
        cwd: tmpDir,
        logsDir: tmpDir,
        sleepFn: async () => {},
        onPermissionRequest: async () => ({
          outcome: 'selected',
          optionId: 'reject_once',
          optionKind: 'reject_once',
          decidedBy: 'user',
          reason: 'Rejected by user',
        }),
        inspectRepoStateFn: () => ({ branch: 'feat/feat-086', headSha: 'abc086' }),
        logger: { log() {}, error() {} },
      });

      assert.equal(implCalls, 2);
      assert.equal(res.ok, false, 'Attempt-1 human_rejected empty abort must fail closed even after retry');
      assert.equal(reviewCalled, false, 'Subsequent stages must NOT run after attempt-1 human_rejected abort');
      assert.equal(res.orchestrationMeta.stages[0].status, 'failed');
      assert.equal(res.recoveryMeta.category, 'human_rejected');
      assert.equal(res.recoveryMeta.retries, 1);
      assert.equal(res.recoveryMeta.recovered, false);
      assert.equal(res.response, '');
      assert.match(res.error, /interactive permission rejection by user/i);
    }

    // 2. Single-turn runner: attempt 0 transient_crash (with partial text) -> attempt 1 interactive human rejection + empty ok:true -> session MUST fail closed
    const store = new MemoryDbStore();
    await store.createProject({ slug: 'handoff', name: 'Handoff', default_branch: 'v2' });
    const runnerToken = 'test-retry-human-token';
    const { server, baseUrl } = await startTestServer(store, {
      runnerToken,
      auth: { password: '', passwordHash: '' },
    });

    try {
      const { session: sSingle } = await store.enqueueSession({
        itemId: 'AGENT-HANDOFF',
        action: 'message',
        harness: 'agy',
        sandbox: false,
        message: 'Edit a file after recovering from crash',
      });

      let singleCalls = 0;
      const runnerPromise = startRunnerLoop({
        config: {
          serverUrl: baseUrl,
          runnerToken,
          runnerId: 'runner-retry-human',
          runnerName: 'runner-retry-human',
          projectPaths: { handoff: tmpDir },
          runner: { harness: 'agy', transport: 'acp', maxRecoveryRetries: 1 },
        },
        once: true,
        permissionWaitMs: 5000,
        enableTerminal: false,
        detectHarnessesFn: async () => ({
          defaultHarness: 'agy',
          installedIds: ['agy'],
          harnesses: createDefaultHarnessRegistry()
            .getStaticCatalog()
            .map((h) => ({ ...h, installed: h.id === 'agy', authenticated: h.id === 'agy' })),
        }),
        detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
        probeQuotasFn: async () => [],
        discoverReposFn: async () => [],
        sleepFn: async () => {},
        logsDir: tmpDir,
        acpSpawnFn: async (opts) => {
          singleCalls += 1;
          if (singleCalls === 1) {
            return {
              ok: false,
              code: 1,
              error: 'write EPIPE: broken pipe',
              externalSessionId: 'single-retry-human-1',
              response: 'Partial output before EPIPE...',
              durationMs: 25,
            };
          }
          await opts.onPermissionRequest?.({
            toolName: 'edit_file',
            kind: 'edit',
            filePath: 'README.md',
            title: 'Edit README.md',
            options: [
              { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
            ],
          });
          return {
            ok: true,
            code: 0,
            stopReason: 'end_turn',
            externalSessionId: 'single-retry-human-1',
            response: '',
            durationMs: 20,
          };
        },
        logger: { log() {}, error() {} },
      });

      // Wait for interactive permission proposal on attempt 1, then reject it as user
      let permProposal = null;
      for (let i = 0; i < 60; i++) {
        const { proposals } = await (await fetch(`${baseUrl}/api/proposals?status=pending`)).json();
        permProposal = proposals.find((p) => p.session_id === sSingle.id);
        if (permProposal) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(permProposal, 'Expected interactive permission card on attempt 1');

      const rejRes = await fetch(`${baseUrl}/api/proposals/${permProposal.id}/reject`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ optionId: 'reject_once' }),
      });
      assert.equal(rejRes.status, 200);
      await runnerPromise;

      assert.equal(singleCalls, 2);
      const doneSingle = await store.getSession(sSingle.id);
      assert.equal(doneSingle.status, 'failed', 'Single-turn runner must fail closed on attempt-1 human_rejected empty abort');
      assert.equal(doneSingle.metadata?.recovery?.category, 'human_rejected');
      assert.equal(doneSingle.metadata?.recovery?.retries, 1);
      assert.equal(doneSingle.metadata?.recovery?.recovered, false);
      const msgs = await store.listMessages('AGENT-HANDOFF');
      const finalAgentMsg = msgs.filter((m) => m.sender_type === 'agent' && m.kind === 'text').pop();
      assert.ok(finalAgentMsg, 'Expected failure diagnostic agent message');
      assert.doesNotMatch(finalAgentMsg.content, /Partial output before EPIPE/);
      assert.match(finalAgentMsg.content, /interactive permission rejection by user/i);
    } finally {
      server.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-024 G1: 2-line narration Stage 1 abort (with deniedPermissions and with review disabled) fails after 1 contract retry and emits NO plan card', async () => {
  const store = new MemoryDbStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-bug024-g1-'));
  const repoDir = path.join(tmpRoot, 'handoff');
  fs.mkdirSync(repoDir, { recursive: true });

  const { server, baseUrl } = await startTestServer(store, {
    runnerToken: 'tok-bug024-g1',
    auth: { username: 'admin', password: '', passwordHash: '', sessionSecret: 'test-secret' },
  });

  const mockDetect = async () => ({
    defaultHarness: 'claude',
    installedIds: ['claude', 'codex'],
    harnesses: createDefaultHarnessRegistry()
      .getStaticCatalog()
      .map((h) => ({ ...h, installed: true, authenticated: true })),
  });

  try {
    await store.createProject({ name: 'Handoff', slug: 'handoff', default_branch: 'v2' });
    await store.updateHarnessSettings({
      defaultHarness: 'claude',
      orchestration: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          review: { enabled: false, harness: 'codex', model: 'gpt-5.1-codex-mini' },
        },
      },
    });

    // 1. Runner integration with review.enabled=false: 2-line narration abort with deniedPermissions fails after 1 retry & creates NO plan card
    const item = await store.createItem({
      project: 'handoff',
      type: 'bug',
      title: 'G1 Narration Abort Guard',
      body: 'Prevent stub plans from creating plan approval cards.',
    });
    const { session: planSess } = await store.enqueueSession({
      itemId: item.id,
      action: 'plan',
      harness: 'claude',
      message: 'Plan BUG-024',
    });

    const stageHistory = [];
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'tok-bug024-g1',
        runnerId: 'runner-g1',
        projectPaths: { handoff: repoDir },
        runner: { maxConcurrency: 1, harness: 'claude' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs'),
      detectHarnessesFn: mockDetect,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      spawnFn: async (opts) => {
        const st = opts.env?.HANDOFF_ORCHESTRATE_STAGE || 'single';
        stageHistory.push(st);
        return {
          ok: true,
          code: 0,
          externalSessionId: 'g1-ext-1',
          deniedPermissions: [{ toolName: 'run_command', command: 'cat /etc/shadow', decidedBy: 'runner:permission-policy' }],
          response: 'I tried inspecting the repo.\nPermission denied while checking files.',
          numTurns: 1,
          durationMs: 20,
        };
      },
      logger: { log() {}, error() {} },
    });

    assert.deepEqual(stageHistory, ['stage-plan', 'stage-plan-contract-retry']);
    const failedSess = await store.getSession(planSess.id);
    assert.equal(failedSess.status, 'failed');
    const proposals = await store.listProposals({ itemId: item.id, status: 'all' });
    assert.equal(proposals.length, 0, 'Failed plan contract MUST NOT create any plan approval card');

    // 2. Unit recovery: if stage-plan-contract-retry returns a valid plan, runPlanWithReview succeeds cleanly
    const retryStages = [];
    const targets = makeBaseTargets({
      plannerHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        retryStages.push({ stage: st, resume: opts.resumeSessionId, prompt: opts.prompt });
        if (st === 'stage-plan') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'g1-rec-1',
            deniedPermissions: [{ command: 'rm -rf /tmp/x', decidedBy: 'runner:permission-policy' }],
            response: 'Let me inspect the repo.\nPermission denied.',
            durationMs: 15,
          };
        }
        return {
          ok: true,
          code: 0,
          externalSessionId: 'g1-rec-1',
          response:
            '### Implementation Plan\n1. Create `src/core/plan-contract.js` with strict contract checks.\n2. Verification: run `npm test` and `node --check`.',
          durationMs: 20,
        };
      },
      reviewHandler: async () => ({
        ok: true,
        code: 0,
        response: 'VERDICT: APPROVE\n- Plan contract satisfied.',
        durationMs: 15,
      }),
    });

    const recRes = await runPlanWithReview({
      plannerTarget: targets.plannerTarget,
      reviewTarget: targets.reviewTarget,
      planPrompt: 'Plan G1 recovery',
      session: { id: 's-g1-rec', harness: 'claude', action: 'plan' },
      item: sampleItem,
      project: sampleProject,
      cwd: tmpRoot,
      logsDir: tmpRoot,
      logger: { log() {}, error() {} },
    });
    assert.equal(recRes.ok, true);
    assert.deepEqual(
      retryStages.map((s) => `${s.stage}:${s.resume}`),
      ['stage-plan:', 'stage-plan-contract-retry:g1-rec-1']
    );
    assert.match(retryStages[1].prompt, /1 tool\/permission request/i);
    assert.equal(recRes.orchestrationMeta.reviewerVerdict, 'APPROVE');
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('BUG-024 G2 & Pre-Implement Pause Propagation: allowUnreviewedPlan layering, UNREVIEWED pause -> mode=approval card before isPlan, and NEEDS SPLIT bypass before contract/review', async () => {
  const registry = createDefaultHarnessRegistry();
  // 1. allowUnreviewedPlan explicit precedence across runner < workspace < session top-level < session.orchestration (including true -> false override)
  const pipeWorkspaceTrue = resolveOrchestrationPipeline({
    session: { id: 's-allow-1', harness: 'claude', action: 'orchestrate', metadata: {} },
    item: sampleItem,
    config: { runner: { orchestration: { allowUnreviewedPlan: false } } },
    harnessSettings: { orchestration: { allowUnreviewedPlan: true } },
    registry,
    allowUninstalled: true,
  });
  assert.equal(pipeWorkspaceTrue.allowUnreviewedPlan, true);

  const pipeSessionTopFalse = resolveOrchestrationPipeline({
    session: {
      id: 's-allow-2',
      harness: 'claude',
      action: 'orchestrate',
      metadata: { allow_unreviewed_plan: false },
    },
    item: sampleItem,
    harnessSettings: { orchestration: { allowUnreviewedPlan: true } },
    registry,
    allowUninstalled: true,
  });
  assert.equal(
    pipeSessionTopFalse.allowUnreviewedPlan,
    false,
    'session.metadata.allow_unreviewed_plan=false must override workspace true'
  );

  const pipeSessionOrchOverride = resolveOrchestrationPipeline({
    session: {
      id: 's-allow-3',
      harness: 'claude',
      action: 'orchestrate',
      metadata: {
        allow_unreviewed_plan: true,
        orchestration: { allowUnreviewedPlan: false },
      },
    },
    item: sampleItem,
    harnessSettings: { orchestration: { allowUnreviewedPlan: true } },
    registry,
    allowUninstalled: true,
  });
  assert.equal(
    pipeSessionOrchOverride.allowUnreviewedPlan,
    false,
    'session.metadata.orchestration.allowUnreviewedPlan=false must override top-level true'
  );

  const store = new MemoryDbStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-bug024-g2-'));
  const repoDir = path.join(tmpRoot, 'handoff');
  fs.mkdirSync(repoDir, { recursive: true });

  const { server, baseUrl } = await startTestServer(store, {
    runnerToken: 'tok-bug024-g2',
    auth: { username: 'admin', password: '', passwordHash: '', sessionSecret: 'test-secret' },
  });
  const mockDetect = async () => ({
    defaultHarness: 'claude',
    installedIds: ['claude', 'codex'],
    harnesses: registry.getStaticCatalog().map((h) => ({ ...h, installed: true, authenticated: true })),
  });

  try {
    await store.createProject({ name: 'Handoff', slug: 'handoff', default_branch: 'v2' });
    await store.updateHarnessSettings({
      defaultHarness: 'claude',
      orchestration: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          explore: { enabled: true, harness: 'claude' },
          implement: { enabled: true, harness: 'claude' },
          review: { enabled: true, harness: 'codex' },
        },
      },
    });

    // 2. Ticket orchestrate: failed plan review -> UNREVIEWED -> pauses BEFORE stage-implement with approvalPause + mode='approval' card
    const orchItem = await store.createItem({
      project: 'handoff',
      type: 'feature',
      title: 'Unreviewed Plan Pause',
      body: 'Need reviewed plan before implementing.',
    });
    const { session: orchSess } = await store.enqueueSession({
      itemId: orchItem.id,
      action: 'orchestrate',
      harness: 'claude',
      message: 'Orchestrate safely',
      metadata: { delivery_policy: 'branch_only', target_branch: 'v2' },
    });

    const orchStages = [];
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'tok-bug024-g2',
        runnerId: 'runner-g2',
        projectPaths: { handoff: repoDir },
        runner: { maxConcurrency: 1, harness: 'claude' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs-orch'),
      detectHarnessesFn: mockDetect,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      spawnFn: async (opts) => {
        const st = opts.env?.HANDOFF_ORCHESTRATE_STAGE || 'single';
        orchStages.push(st);
        if (st === 'stage-plan') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'g2-plan-1',
            response:
              '### Implementation Plan\n1. Update `src/core/runner.js` approval pause routing.\n2. Verification: run `npm test` and syntax checks.',
            numTurns: 1,
            durationMs: 20,
          };
        }
        if (st === 'stage-plan-review') {
          return {
            ok: false,
            code: 1,
            error: 'HTTP 429 rate limit exceeded',
            response: '',
            numTurns: 1,
            durationMs: 10,
          };
        }
        throw new Error(`Stage ${st} must NOT run after UNREVIEWED pause`);
      },
      logger: { log() {}, error() {} },
    });

    assert.deepEqual(orchStages, ['stage-plan', 'stage-plan-review']);
    const doneOrch = await store.getSession(orchSess.id);
    assert.equal(doneOrch.status, 'completed');
    assert.equal(doneOrch.metadata.orchestration.planReviewVerdict, 'UNREVIEWED');
    assert.equal(doneOrch.metadata.orchestration.approvalPause?.reason, 'unreviewed_plan');
    assert.ok(doneOrch.metadata.orchestration.approvalPause?.summary.length > 0);
    const orchProps = await store.listProposals({ itemId: orchItem.id, status: 'pending' });
    assert.equal(orchProps.length, 1);
    assert.equal(orchProps[0].mode, 'approval', 'Pre-implement UNREVIEWED pause must emit mode=approval card');
    assert.match(orchProps[0].summary, /UNREVIEWED/);
    assert.equal(orchProps[0].payload.pause_reason, 'unreviewed_plan');

    // 3. Action=plan emitting NEEDS SPLIT: bypasses validatePlanContract() & stage-plan-review, and runner emits mode='approval' (BEFORE isPlan!)
    const splitItem = await store.createItem({
      project: 'handoff',
      type: 'feature',
      title: 'Oversized Split Ticket',
      body: 'Huge scope.',
    });
    const { session: splitSess } = await store.enqueueSession({
      itemId: splitItem.id,
      action: 'plan',
      harness: 'claude',
      message: 'Plan huge ticket',
    });

    const splitStages = [];
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'tok-bug024-g2',
        runnerId: 'runner-g2-split',
        projectPaths: { handoff: repoDir },
        runner: { maxConcurrency: 1, harness: 'claude' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs-split'),
      detectHarnessesFn: mockDetect,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      spawnFn: async (opts) => {
        const st = opts.env?.HANDOFF_ORCHESTRATE_STAGE || 'single';
        splitStages.push(st);
        return {
          ok: true,
          code: 0,
          externalSessionId: 'g2-split-1',
          response: 'NEEDS SPLIT: This ticket touches 4 unrelated subsystems and should be split into 2 tickets.',
          numTurns: 1,
          durationMs: 15,
        };
      },
      logger: { log() {}, error() {} },
    });

    assert.deepEqual(splitStages, ['stage-plan'], 'NEEDS SPLIT must bypass contract retry and plan review');
    const doneSplit = await store.getSession(splitSess.id);
    assert.equal(doneSplit.status, 'completed');
    const splitProps = await store.listProposals({ itemId: splitItem.id, status: 'pending' });
    assert.equal(splitProps.length, 1);
    assert.equal(splitProps[0].mode, 'approval', 'NEEDS SPLIT on action=plan must emit mode=approval BEFORE isPlan');
    const splitMsgs = await store.listMessages(splitItem.id);
    const agentSplitMsg = splitMsgs.find((m) => m.sender_type === 'agent' && /NEEDS SPLIT:/.test(m.content));
    assert.ok(agentSplitMsg);
    assert.equal(agentSplitMsg.kind, 'text', 'Approval pause messageKind must be text, not plan');

    // 4. Agent plan with failed reviewer emits mode='plan' with unreviewed_plan=true metadata & UNREVIEWED warning footer
    const agentItem = await store.ensureProjectAgent('handoff');
    const { session: agentSess } = await store.enqueueSession({
      itemId: agentItem.id,
      action: 'plan',
      harness: 'claude',
      message: 'Research & plan',
    });
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'tok-bug024-g2',
        runnerId: 'runner-g2-agent',
        projectPaths: { handoff: repoDir },
        runner: { maxConcurrency: 1, harness: 'claude' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs-agent'),
      detectHarnessesFn: mockDetect,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      spawnFn: async (opts) => {
        const st = opts.env?.HANDOFF_ORCHESTRATE_STAGE || 'single';
        if (st === 'stage-plan') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'g2-agent-1',
            response: [
              'Internal-only: no user-facing or operational UX surface.',
              '## 1. External Research & Synthesis',
              '- Reviewed current Node 22 ESM patterns.',
              '## 2. Architecture & Analysis',
              '- Grounded in `src/core/cross-harness-orchestrator.js`.',
              '## 3. Options & Trade-offs',
              '- Option A (Recommended): Surface UNREVIEWED warning cleanly.',
              '## 4. Risks, Failure Modes & Verification',
              '- Verify with `npm test`.',
              '## 5. Proposed Ticket Breakdown',
              '- #1 (`pr_approval`): Add warning metadata.',
            ].join('\n'),
            numTurns: 1,
            durationMs: 20,
          };
        }
        return { ok: false, code: 1, error: 'Reviewer unavailable', response: '', numTurns: 1, durationMs: 10 };
      },
      logger: { log() {}, error() {} },
    });

    const doneAgent = await store.getSession(agentSess.id);
    assert.equal(doneAgent.status, 'completed');
    assert.equal(doneAgent.metadata.orchestration.reviewerVerdict, 'UNREVIEWED');
    assert.equal(doneAgent.metadata.orchestration.unreviewedPlan, true);
    const agentProps = await store.listProposals({ itemId: agentItem.id, status: 'pending' });
    assert.equal(agentProps.length, 1);
    assert.equal(agentProps[0].mode, 'plan');
    assert.equal(agentProps[0].payload.unreviewed_plan, true);
    assert.match(agentProps[0].payload.append_note, /Plan Review \(`UNREVIEWED`\)/);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('BUG-024 G5: UNKNOWN code review verdict triggers 1x stateless/stateful verdict retry, fails closed on double-UNKNOWN (blocking delivery & merge readiness), and enforces post-fix stage-review-2', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-bug024-g5-'));

  try {
    // 1. Stateless UNKNOWN verdict (no externalSessionId) -> 1x stage-review-verdict-retry with inlined prior output + review context -> recovers to APPROVE
    const stagesA = [];
    let verdictRetryPromptA = '';
    const tA = makeBaseTargets({
      implementHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        stagesA.push(st);
        return { ok: true, code: 0, externalSessionId: 'g5-impl-a', response: `Done ${st}`, durationMs: 20 };
      },
      reviewHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        stagesA.push(st);
        if (st === 'stage-review') {
          return {
            ok: true,
            code: 0,
            externalSessionId: '', // stateless stream-json harness
            response: 'I looked at the diff and everything seems reasonable overall.',
            durationMs: 20,
          };
        }
        if (st === 'stage-review-verdict-retry') {
          verdictRetryPromptA = opts.prompt;
          return {
            ok: true,
            code: 0,
            externalSessionId: '',
            response: 'VERDICT: APPROVE\n- All checks verified cleanly.',
            durationMs: 15,
          };
        }
        throw new Error(`Unexpected review stage: ${st}`);
      },
    });

    const resA = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          plan: { ...tA.plannerTarget, enabled: false },
          explore: { ...tA.exploreTarget, enabled: false },
          implement: tA.plannerTarget,
          review: tA.reviewTarget,
        },
      },
      session: { id: 's-g5-a', harness: 'claude', action: 'orchestrate', metadata: { delivery_policy: 'branch_only', target_branch: 'v2' } },
      item: { ...sampleItem, body: '### Proposed Plan\n1. Ready.' },
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      inspectRepoStateFn: async () => ({ branch: 'feat/g5-a', headSha: 'aaa1111' }),
      logger: { log() {}, error() {} },
    });
    assert.equal(resA.ok, true);
    assert.equal(resA.orchestrationMeta.reviewerVerdict, 'APPROVE');
    assert.deepEqual(stagesA, ['stage-implement', 'stage-review', 'stage-review-verdict-retry', 'stage-deliver']);
    assert.match(verdictRetryPromptA, /Your Prior Unparsed Review Output/);
    assert.match(verdictRetryPromptA, /everything seems reasonable overall/);
    assert.match(verdictRetryPromptA, /Original Review Context/);

    // 2. Double-UNKNOWN verdict MUST fail closed (ok: false) and NEVER reach stage-deliver or merge proposal
    const stagesB = [];
    let mergeCalledB = false;
    const tB = makeBaseTargets({
      implementHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        stagesB.push(st);
        if (st === 'stage-implement') {
          return { ok: true, code: 0, externalSessionId: 'g5-impl-b', response: 'Committed locally.', durationMs: 20 };
        }
        throw new Error(`Stage ${st} must NOT run after double-UNKNOWN verdict`);
      },
      reviewHandler: async (opts) => {
        stagesB.push(opts.env.HANDOFF_ORCHESTRATE_STAGE);
        return {
          ok: true,
          code: 0,
          externalSessionId: 'g5-rev-b',
          response: 'No explicit verdict marker emitted here.',
          durationMs: 15,
        };
      },
    });

    const resB = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          plan: { ...tB.plannerTarget, enabled: false },
          explore: { ...tB.exploreTarget, enabled: false },
          implement: tB.plannerTarget,
          review: tB.reviewTarget,
        },
      },
      session: { id: 's-g5-b', harness: 'claude', action: 'orchestrate', metadata: { delivery_policy: 'pr_approval', target_branch: 'v2' } },
      item: { ...sampleItem, body: '### Proposed Plan\n1. Ready.' },
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      onSubmitMergeProposal: async () => {
        mergeCalledB = true;
        return { proposal: { id: 'should-not-submit' } };
      },
      logger: { log() {}, error() {} },
    });
    assert.equal(resB.ok, false);
    assert.equal(resB.code, 1);
    assert.equal(resB.orchestrationMeta.reviewerVerdict, 'UNKNOWN');
    assert.equal(mergeCalledB, false);
    assert.deepEqual(stagesB, ['stage-implement', 'stage-review', 'stage-review-verdict-retry']);
    assert.match(resB.error, /unparseable verdict \(UNKNOWN\)/i);

    // 3. checkPrMergeReadiness rejects UNKNOWN verdict directly
    const readinessUnknown = await checkPrMergeReadiness({
      cwd: tmpDir,
      targetBranch: 'v2',
      reviewerVerdict: 'UNKNOWN',
      reviewEnabled: true,
      ghAvailable: false,
      execFn: (cmd, args) => {
        if (args[0] === 'status') return { ok: true, stdout: '', stderr: '' };
        if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { ok: true, stdout: 'feat/g5-test', stderr: '' };
        if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { ok: true, stdout: '1234567890abcdef', stderr: '' };
        if (args[0] === 'ls-remote') return { ok: true, stdout: '1234567890abcdef\trefs/heads/feat/g5-test', stderr: '' };
        return { ok: true, stdout: '', stderr: '' };
      },
    });
    assert.equal(readinessUnknown.ready, false);
    assert.equal(readinessUnknown.checks.reviewerVerdict, false);
    assert.ok(readinessUnknown.failures.some((f) => /UNKNOWN/.test(f)));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('FEAT-112: Ticket pipeline profiles (fast/standard/thorough), layer precedence, force propagation, and NEEDS SPLIT/APPROVAL halts', async () => {
  const registry = createDefaultHarnessRegistry();
  const briefBody = [
    '## Macro Baseline & Approved Decisions',
    '- Small vertical slice for ticket profiles.',
    '',
    '```acceptance',
    'test: unit tests pass',
    '```',
  ].join('\n');
  const standaloneItem = { ...sampleItem, body: 'Standalone ticket with no brief and no plan.' };
  const briefItem = { ...sampleItem, body: briefBody };
  const plannedItem = { ...sampleItem, body: '### Implementation Plan\n1. Step one' };

  const baseResolveOpts = {
    project: sampleProject,
    registry,
    allowUninstalled: true,
    configuredDefaultHarness: 'claude',
  };

  // 1. fast profile skips Stage 1 Plan, Plan Review, and Stage QA; workspace explore.force=true MUST NOT leak
  const fastPipe = resolveOrchestrationPipeline({
    ...baseResolveOpts,
    item: standaloneItem,
    session: { id: 's-f112-fast', harness: 'claude', action: 'orchestrate', metadata: { pipeline_profile: 'fast' } },
    config: { runner: { orchestration: { stages: { explore: { enabled: true, force: true }, qa: { enabled: true } } } } },
    harnessSettings: {
      defaultHarness: 'claude',
      orchestration: { stages: { explore: { enabled: true, force: true }, qa: { enabled: true } } },
    },
  });
  assert.equal(fastPipe.pipelineProfile, 'fast');
  assert.equal(fastPipe.stages.plan.enabled, false);
  assert.equal(fastPipe.stages.plan.force, false);
  assert.equal(fastPipe.stages.explore.enabled, false);
  assert.equal(fastPipe.stages.explore.force, false);
  assert.equal(fastPipe.stages.qa.enabled, false);

  // 2. standard skips Stage 1 on Brief+acceptance or existing plan, runs on standalone; explicit standard clears workspace fast/force
  const stdBriefPipe = resolveOrchestrationPipeline({
    ...baseResolveOpts,
    item: briefItem,
    session: { id: 's-f112-std-b', harness: 'claude', action: 'orchestrate', metadata: { pipeline_profile: 'standard' } },
    harnessSettings: {
      defaultHarness: 'claude',
      orchestration: { pipelineProfile: 'fast', stages: { explore: { enabled: false, force: true }, qa: { enabled: false } } },
    },
  });
  assert.equal(stdBriefPipe.pipelineProfile, 'standard');
  assert.equal(stdBriefPipe.stages.plan.enabled, false);
  assert.equal(stdBriefPipe.stages.plan.force, false);
  assert.match(stdBriefPipe.stages.plan.skippedReason, /Approved Agent Brief/i);
  assert.equal(stdBriefPipe.stages.qa.enabled, true);

  const stdStandalonePipe = resolveOrchestrationPipeline({
    ...baseResolveOpts,
    item: standaloneItem,
    session: { id: 's-f112-std-s', harness: 'claude', action: 'orchestrate', metadata: { pipeline_profile: 'standard' } },
    harnessSettings: {
      defaultHarness: 'claude',
      orchestration: { pipelineProfile: 'fast', stages: { explore: { enabled: false }, qa: { enabled: false } } },
    },
  });
  assert.equal(stdStandalonePipe.pipelineProfile, 'standard');
  assert.equal(stdStandalonePipe.stages.plan.enabled, true);
  assert.equal(stdStandalonePipe.stages.plan.force, false);
  assert.equal(stdStandalonePipe.stages.qa.enabled, true);

  // 3. thorough sets force=true on stages.plan and runs Stage 1 even when plan or brief exists (overriding workspace explore.enabled=false)
  const thoroughPipe = resolveOrchestrationPipeline({
    ...baseResolveOpts,
    item: plannedItem,
    recentMessages: [{ kind: 'plan', content: '### Proposed Plan\n1. Existing' }],
    session: { id: 's-f112-thor', harness: 'claude', action: 'orchestrate', metadata: { pipeline_profile: 'thorough' } },
    harnessSettings: {
      defaultHarness: 'claude',
      orchestration: { stages: { explore: { enabled: false, force: false } } },
    },
  });
  assert.equal(thoroughPipe.pipelineProfile, 'thorough');
  assert.equal(thoroughPipe.stages.plan.enabled, true);
  assert.equal(thoroughPipe.stages.plan.force, true);
  assert.equal(thoroughPipe.stages.explore.force, true);

  // 4. Explicit sessionOrch overrides survive profilePreset in both resolveOrchestrationPipeline() and runCrossHarnessOrchestration()
  const fastWithSessionPlan = resolveOrchestrationPipeline({
    ...baseResolveOpts,
    item: standaloneItem,
    session: {
      id: 's-f112-fast-ovr',
      harness: 'claude',
      action: 'orchestrate',
      metadata: {
        pipeline_profile: 'fast',
        orchestration: { stages: { explore: { enabled: true } } },
      },
    },
  });
  assert.equal(fastWithSessionPlan.pipelineProfile, 'fast');
  assert.equal(fastWithSessionPlan.stages.plan.enabled, true);
  assert.equal(fastWithSessionPlan.stages.qa.enabled, false);

  const thoroughWithSessionForceFalse = resolveOrchestrationPipeline({
    ...baseResolveOpts,
    item: briefItem,
    session: {
      id: 's-f112-thor-ovr',
      harness: 'claude',
      action: 'orchestrate',
      metadata: {
        pipeline_profile: 'thorough',
        orchestration: { stages: { plan: { force: false } } },
      },
    },
  });
  assert.equal(thoroughWithSessionForceFalse.pipelineProfile, 'thorough');
  assert.equal(thoroughWithSessionForceFalse.stages.plan.force, false);
  assert.equal(thoroughWithSessionForceFalse.stages.plan.enabled, false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-feat112-orch-'));
  try {
    // 5. Execution check: thorough runs Stage 1 Plan + Plan Review even when brief + existing plan exist
    const thoroughStages = [];
    const tThor = makeBaseTargets({
      plannerHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        thoroughStages.push(st);
        if (st === 'stage-plan') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'thor-plan-1',
            response:
              '### Micro Implementation Plan\n1. Update `src/core/orchestrator.js` and `src/core/cross-harness-orchestrator.js` to propagate `force`.\n2. Run `npm test` and syntax checks to verify all profile combinations.',
            durationMs: 15,
          };
        }
        if (st === 'stage-implement') {
          return { ok: true, code: 0, externalSessionId: 'thor-impl-1', response: 'Committed locally.', durationMs: 20 };
        }
        if (st === 'stage-deliver') {
          return { ok: true, code: 0, externalSessionId: 'thor-impl-1', response: 'Pushed branch.', durationMs: 15 };
        }
        throw new Error(`Unexpected planner/implement stage: ${st}`);
      },
      reviewHandler: async (opts) => {
        thoroughStages.push(opts.env.HANDOFF_ORCHESTRATE_STAGE);
        return { ok: true, code: 0, externalSessionId: 'thor-rev-1', response: 'VERDICT: APPROVE\n- Looks solid.', durationMs: 10 };
      },
    });
    const resThor = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        pipelineProfile: 'thorough',
        maxReviewCycles: 1,
        stages: {
          plan: { ...tThor.plannerTarget, enabled: true, force: true, skipProfile: 'thorough' },
          explore: { ...tThor.exploreTarget, enabled: true, force: true, skipProfile: 'thorough' },
          implement: tThor.plannerTarget,
          review: tThor.reviewTarget,
          qa: { stage: 'qa', enabled: false },
        },
      },
      session: {
        id: 's-f112-exec-thor',
        harness: 'claude',
        action: 'orchestrate',
        metadata: { delivery_policy: 'branch_only', pipeline_profile: 'thorough', target_branch: 'v2' },
      },
      item: plannedItem,
      recentMessages: [{ kind: 'plan', content: '### Proposed Plan\n1. Existing' }],
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      inspectRepoStateFn: () => ({ branch: 'feat/feat-112', headSha: 'abc112' }),
      logger: { log() {}, error() {} },
    });
    assert.equal(resThor.ok, true);
    assert.equal(resThor.orchestrationMeta.pipelineProfile, 'thorough');
    assert.deepEqual(thoroughStages, [
      'stage-plan',
      'stage-plan-review',
      'stage-implement',
      'stage-review',
      'stage-deliver',
    ]);

    // 6. Execution check: fast + explicit sessionOrch.stages.explore.enabled=true runs Stage 1 on standalone ticket
    const fastOvrStages = [];
    const tFastOvr = makeBaseTargets({
      plannerHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        fastOvrStages.push(st);
        if (st === 'stage-plan') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'fo-plan-1',
            response:
              '### Micro Implementation Plan\n1. Edit `src/core/orchestrator.js` to handle explicit session overrides cleanly.\n2. Run `npm test` and verify all assertions pass.',
            durationMs: 10,
          };
        }
        return { ok: true, code: 0, externalSessionId: 'fo-impl-1', response: 'Done.', durationMs: 10 };
      },
      reviewHandler: async (opts) => {
        fastOvrStages.push(opts.env.HANDOFF_ORCHESTRATE_STAGE);
        return { ok: true, code: 0, response: 'VERDICT: APPROVE\n- Good.', durationMs: 10 };
      },
    });
    const resFastOvr = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        pipelineProfile: 'fast',
        maxReviewCycles: 1,
        stages: {
          plan: { ...tFastOvr.plannerTarget, enabled: true, force: false, skipProfile: 'standard' },
          explore: { ...tFastOvr.exploreTarget, enabled: true, force: false, skipProfile: 'standard' },
          implement: tFastOvr.plannerTarget,
          review: tFastOvr.reviewTarget,
          qa: { stage: 'qa', enabled: false },
        },
      },
      session: {
        id: 's-f112-exec-fast-ovr',
        harness: 'claude',
        action: 'orchestrate',
        metadata: {
          delivery_policy: 'branch_only',
          pipeline_profile: 'fast',
          orchestration: { stages: { explore: { enabled: true } } },
          target_branch: 'v2',
        },
      },
      item: standaloneItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      inspectRepoStateFn: () => ({ branch: 'feat/feat-112', headSha: 'def112' }),
      logger: { log() {}, error() {} },
    });
    assert.equal(resFastOvr.ok, true);
    assert.equal(fastOvrStages[0], 'stage-plan');
    assert.equal(fastOvrStages[1], 'stage-plan-review');

    // 7. Execution check: Stage 1 NEEDS SPLIT: halts before stage-implement and populates approvalPause
    const splitStages = [];
    const tSplit = makeBaseTargets({
      plannerHandler: async (opts) => {
        const st = opts.env.HANDOFF_ORCHESTRATE_STAGE;
        splitStages.push(st);
        if (st === 'stage-plan') {
          return {
            ok: true,
            code: 0,
            externalSessionId: 'split-plan-1',
            response: 'NEEDS SPLIT: Ticket touches 5 unrelated subsystems; split into FEAT-112A and FEAT-112B.',
            durationMs: 10,
          };
        }
        throw new Error(`Stage ${st} must NOT run after Stage 1 NEEDS SPLIT:`);
      },
      reviewHandler: async () => {
        throw new Error('Plan Reviewer must NOT run after Stage 1 NEEDS SPLIT:');
      },
    });
    const resSplit = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        pipelineProfile: 'standard',
        maxReviewCycles: 1,
        stages: {
          plan: { ...tSplit.plannerTarget, enabled: true, force: false, skipProfile: 'standard' },
          explore: { ...tSplit.exploreTarget, enabled: true, force: false, skipProfile: 'standard' },
          implement: tSplit.plannerTarget,
          review: tSplit.reviewTarget,
          qa: { stage: 'qa', enabled: false },
        },
      },
      session: {
        id: 's-f112-split',
        harness: 'claude',
        action: 'orchestrate',
        metadata: { delivery_policy: 'branch_only', target_branch: 'v2' },
      },
      item: standaloneItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      logger: { log() {}, error() {} },
    });
    assert.equal(resSplit.ok, true);
    assert.deepEqual(splitStages, ['stage-plan']);
    assert.equal(resSplit.orchestrationMeta.approvalPause.reason, 'needs_split');
    assert.match(resSplit.orchestrationMeta.approvalPause.summary, /NEEDS SPLIT:/);
    assert.match(resSplit.response, /NEEDS SPLIT:/);

    // 8. Stage 2 Implement NEEDS SPLIT: halts before review/delivery with approvalPause.reason === 'needs_split'
    const implSplitStages = [];
    const tImplSplit = makeBaseTargets({
      implementHandler: async (opts) => {
        implSplitStages.push(opts.env.HANDOFF_ORCHESTRATE_STAGE);
        return {
          ok: true,
          code: 0,
          response: 'NEEDS SPLIT: Implementation requires splitting backend and frontend into separate slices.',
          durationMs: 10,
        };
      },
      reviewHandler: async () => {
        throw new Error('Code Reviewer must NOT run after Implementer NEEDS SPLIT:');
      },
    });
    const resImplSplit = await runCrossHarnessOrchestration({
      pipeline: {
        engine: 'runner',
        pipelineProfile: 'fast',
        maxReviewCycles: 1,
        stages: {
          plan: { ...tImplSplit.plannerTarget, enabled: false, force: false, skipProfile: 'fast' },
          explore: { ...tImplSplit.exploreTarget, enabled: false, force: false, skipProfile: 'fast' },
          implement: tImplSplit.plannerTarget,
          review: tImplSplit.reviewTarget,
          qa: { stage: 'qa', enabled: false },
        },
      },
      session: {
        id: 's-f112-impl-split',
        harness: 'claude',
        action: 'orchestrate',
        metadata: { delivery_policy: 'branch_only', pipeline_profile: 'fast', target_branch: 'v2' },
      },
      item: standaloneItem,
      project: sampleProject,
      cwd: tmpDir,
      logsDir: tmpDir,
      logger: { log() {}, error() {} },
    });
    assert.equal(resImplSplit.ok, true);
    assert.deepEqual(implSplitStages, ['stage-implement']);
    assert.equal(resImplSplit.orchestrationMeta.approvalPause.reason, 'needs_split');
    assert.match(resImplSplit.response, /NEEDS SPLIT:/);

    // 9. Runner integration: orchestrate Stage 1 NEEDS SPLIT: halts before stage-implement and emits non-empty mode='approval' card with pause_reason='needs_split'
    const store = new MemoryDbStore();
    await store.createProject({ name: 'Handoff', slug: 'handoff', default_branch: 'v2' });
    await store.updateHarnessSettings({
      defaultHarness: 'claude',
      orchestration: {
        engine: 'runner',
        maxReviewCycles: 1,
        stages: {
          explore: { enabled: true, harness: 'claude' },
          implement: { enabled: true, harness: 'claude' },
          review: { enabled: true, harness: 'codex' },
        },
      },
    });
    const runnerItem = await store.createItem({
      project: 'handoff',
      type: 'feature',
      title: 'Oversized Orchestrate Ticket',
      body: 'Standalone ticket exceeding a single vertical slice.',
    });
    const { session: runnerSess } = await store.enqueueSession({
      itemId: runnerItem.id,
      action: 'orchestrate',
      harness: 'claude',
      message: 'Implement oversized ticket',
      metadata: { delivery_policy: 'branch_only', target_branch: 'v2' },
    });
    const { server: runnerServer, baseUrl: runnerBaseUrl } = await startTestServer(store, {
      runnerToken: 'tok-feat112-split',
      auth: { username: 'admin', password: '', passwordHash: '', sessionSecret: 'test-secret' },
    });
    const runnerStages = [];
    try {
      await startRunnerLoop({
        config: {
          serverUrl: runnerBaseUrl,
          runnerToken: 'tok-feat112-split',
          runnerId: 'r-feat112-split',
          projectPaths: { handoff: tmpDir },
          runner: {
            harness: 'claude',
            maxConcurrency: 1,
          },
        },
        once: true,
        logsDir: tmpDir,
        detectHarnessesFn: async () => ({
          defaultHarness: 'claude',
          installedIds: ['claude', 'codex'],
          harnesses: registry
            .getStaticCatalog()
            .map((h) => ({ ...h, installed: true, authenticated: true })),
        }),
        detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
        spawnFn: async (opts) => {
          const st = opts.env?.HANDOFF_ORCHESTRATE_STAGE || 'single';
          runnerStages.push(st);
          if (st === 'stage-plan') {
            return {
              ok: true,
              code: 0,
              externalSessionId: 'r-split-1',
              response: 'NEEDS SPLIT: Scope touches 4 independent modules; split into 2 vertical slices.',
              numTurns: 1,
              durationMs: 15,
            };
          }
          throw new Error(`Runner must NOT execute ${st} after Stage 1 NEEDS SPLIT:`);
        },
        logger: { log() {}, error() {} },
      });

      assert.deepEqual(runnerStages, ['stage-plan']);
      const doneRunnerSess = await store.getSession(runnerSess.id);
      assert.equal(doneRunnerSess.status, 'completed');
      assert.equal(doneRunnerSess.metadata?.orchestration?.approvalPause?.reason, 'needs_split');
      const props = await store.listProposals({ itemId: runnerItem.id, status: 'pending' });
      assert.equal(props.length, 1);
      assert.equal(props[0].mode, 'approval');
      assert.equal(props[0].title, `Ticket Split Needed on ${runnerItem.id}`);
      assert.equal(props[0].payload?.pause_reason, 'needs_split');
      assert.match(props[0].summary, /NEEDS SPLIT:/);
    } finally {
      await new Promise((r) => runnerServer.close(r));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

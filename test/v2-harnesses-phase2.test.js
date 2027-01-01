import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BUILTIN_HARNESS_IDS,
  ClaudeCodeAdapter,
  CodexCliAdapter,
  CustomHarnessAdapter,
  PlainTextOutputParser,
  CUSTOM_HARNESS_TEMPLATES,
  buildClaudeStreamArgs,
  buildCodexStreamArgs,
  buildCustomArgs,
  interpolateArgTemplate,
  createDefaultHarnessRegistry,
  normalizeHarnessId,
  syncHarnessSkills,
  upsertManagedMarkdownBlock,
  HANDOFF_SKILL_START_MARKER,
  HANDOFF_SKILL_END_MARKER,
} from '../src/core/harnesses/index.js';
import { NdjsonStreamParser } from '../src/core/stream-parser.js';
import {
  normalizeOrchestrationConfig,
  parseReviewVerdict,
} from '../src/core/orchestrator.js';
import {
  resolveOrchestrationPipeline,
  runCrossHarnessOrchestration,
} from '../src/core/cross-harness-orchestrator.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { DbStore } from '../src/core/db-store.js';
import { probeAllHarnessQuotas } from '../src/core/quota.js';
import {
  FALLBACK_HARNESSES,
  buildResumeCommand,
  getFastModelForHarness,
} from '../public/js/modules/harness-picker.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('Claude Code & Codex CLI adapters build accurate CLI args, detect auth, and normalize aliases', async () => {
  assert.deepEqual(BUILTIN_HARNESS_IDS, ['agy', 'opencode', 'gemini', 'claude', 'codex']);
  assert.equal(normalizeHarnessId('claude-code'), 'claude');
  assert.equal(normalizeHarnessId('OpenAI-Codex'), 'codex');
  assert.equal(normalizeHarnessId('codex-cli'), 'codex');

  // Claude Code CLI args
  const claudeFresh = buildClaudeStreamArgs({
    prompt: 'Implement auth',
    model: 'claude-sonnet-4-5',
    mode: 'auto',
    addDir: '/repo/handoff',
  });
  assert.deepEqual(claudeFresh, [
    '-p',
    'Implement auth',
    '--output-format',
    'stream-json',
    '--verbose',
    '--model',
    'claude-sonnet-4-5',
    '--permission-mode',
    'bypassPermissions',
    '--add-dir',
    '/repo/handoff',
  ]);

  const claudeResumePlan = buildClaudeStreamArgs({
    prompt: 'Review diff',
    model: 'claude-haiku-4-5',
    resumeSessionId: 'cl_sess_42',
    mode: 'plan',
    sandbox: true,
  });
  assert.deepEqual(claudeResumePlan, [
    '-p',
    'Review diff',
    '--output-format',
    'stream-json',
    '--verbose',
    '--resume',
    'cl_sess_42',
    '--model',
    'claude-haiku-4-5',
    '--permission-mode',
    'plan',
  ]);

  // Codex CLI fresh & resume args
  const codexFresh = buildCodexStreamArgs({
    prompt: 'Write unit tests',
    model: 'gpt-5.3-codex',
    mode: 'auto',
    addDir: '/repo/handoff',
  });
  assert.deepEqual(codexFresh, [
    'exec',
    '--json',
    '-m',
    'gpt-5.3-codex',
    '--full-auto',
    '--add-dir',
    '/repo/handoff',
    'Write unit tests',
  ]);

  const codexReadOnly = buildCodexStreamArgs({
    prompt: 'Inspect git diff',
    model: 'gpt-5.1-codex-mini',
    mode: 'plan',
    sandbox: true,
  });
  assert.deepEqual(codexReadOnly, [
    'exec',
    '--json',
    '-m',
    'gpt-5.1-codex-mini',
    '--sandbox',
    'read-only',
    'Inspect git diff',
  ]);

  const codexResume = buildCodexStreamArgs({
    prompt: 'Address review comments',
    model: 'gpt-5.3-codex',
    resumeSessionId: '0199a213-codex-thread',
    mode: 'auto',
  });
  assert.deepEqual(codexResume, [
    'exec',
    'resume',
    '--json',
    '-m',
    'gpt-5.3-codex',
    '--full-auto',
    '0199a213-codex-thread',
    'Address review comments',
  ]);

  // Detection & resume command hints
  const claudeAdapter = new ClaudeCodeAdapter();
  const codexAdapter = new CodexCliAdapter();
  assert.equal(claudeAdapter.getResumeCommandHint('cl_1'), 'claude --resume cl_1');
  assert.equal(codexAdapter.getResumeCommandHint('th_9'), 'codex resume th_9');
  assert.equal(claudeAdapter.getFastModel(), 'claude-haiku-4-5');
  assert.equal(codexAdapter.getFastModel(), 'gpt-5.1-codex-mini');

  const mockExec = async (cmd) => {
    if (cmd === 'claude') return { ok: true, code: 0, enoent: false, stdout: '2.1.4 (Claude Code)', stderr: '' };
    if (cmd === 'codex') return { ok: true, code: 0, enoent: false, stdout: 'codex-cli 0.42.0', stderr: '' };
    return { ok: false, code: -1, enoent: true, stdout: '', stderr: 'ENOENT' };
  };
  const mockFs = {
    existsSync: (p) => String(p).includes('.claude/.credentials.json') || String(p).includes('.codex/auth.json'),
  };

  const claudeInfo = await claudeAdapter.detect({ execFn: mockExec, fsImpl: mockFs, env: { HOME: '/home/tester' } });
  const codexInfo = await codexAdapter.detect({ execFn: mockExec, fsImpl: mockFs, env: { HOME: '/home/tester' } });
  assert.equal(claudeInfo.installed, true);
  assert.equal(claudeInfo.authenticated, true);
  assert.equal(claudeInfo.version, '2.1.4');
  assert.equal(codexInfo.installed, true);
  assert.equal(codexInfo.authenticated, true);
  assert.equal(codexInfo.version, '0.42.0');

  // UI picker helpers & quota display
  assert.ok(FALLBACK_HARNESSES.some((h) => h.id === 'claude'));
  assert.ok(FALLBACK_HARNESSES.some((h) => h.id === 'codex'));
  assert.equal(buildResumeCommand('claude', 'cl-9'), 'claude --resume cl-9');
  assert.equal(buildResumeCommand('codex', 'cx-9'), 'codex resume cx-9');
  assert.equal(getFastModelForHarness(null, 'claude'), 'claude-haiku-4-5');
  assert.equal(getFastModelForHarness(null, 'codex'), 'gpt-5.1-codex-mini');

  const quotaSnap = await probeAllHarnessQuotas({
    harnesses: [claudeInfo, codexInfo],
    execFn: mockExec,
    fsImpl: mockFs,
  });
  assert.equal(quotaSnap.harnesses.claude.status, 'ok');
  assert.equal(quotaSnap.harnesses.codex.status, 'ok');
});

test('NdjsonStreamParser parses Claude Code stream-json and Codex CLI JSONL streams accurately', () => {
  // 1. Claude Code NDJSON
  const claudeParser = new NdjsonStreamParser();
  const claudeLines = [
    JSON.stringify({
      type: 'system',
      subtype: 'init',
      session_id: 'claude-sess-88',
      permissionMode: 'bypassPermissions',
    }),
    JSON.stringify({
      type: 'assistant',
      session_id: 'claude-sess-88',
      message: {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'npm test' } },
        ],
      },
    }),
    JSON.stringify({
      type: 'user',
      session_id: 'claude-sess-88',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu-1', content: 'All 120 tests passed', is_error: false },
        ],
      },
    }),
    JSON.stringify({
      type: 'assistant',
      session_id: 'claude-sess-88',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Implemented feature cleanly.' }],
      },
    }),
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      session_id: 'claude-sess-88',
      num_turns: 3,
      duration_ms: 5400,
      result: 'Implemented feature cleanly.',
      usage: { input_tokens: 3200, output_tokens: 450, cache_read_input_tokens: 1800 },
    }),
  ];
  const claudeEvents = claudeParser.pushChunk(claudeLines.join('\n') + '\n');
  assert.ok(claudeEvents.some((e) => e.type === 'conversation_id' && e.externalSessionId === 'claude-sess-88'));
  assert.ok(claudeEvents.some((e) => e.kind === 'tool_call' && /Bash/.test(e.content) && /npm test/.test(e.content)));
  assert.ok(claudeEvents.some((e) => e.kind === 'tool_result' && /120 tests passed/.test(e.content)));
  const claudeSummary = claudeParser.getSummary();
  assert.equal(claudeSummary.externalSessionId, 'claude-sess-88');
  assert.equal(claudeSummary.permissionMode, 'bypassPermissions');
  assert.equal(claudeSummary.response, 'Implemented feature cleanly.');
  assert.equal(claudeSummary.usage.input_tokens, 3200);
  assert.equal(claudeSummary.usage.cache_read_tokens, 1800);
  assert.equal(claudeSummary.numTurns, 3);
  assert.equal(claudeSummary.durationSeconds, 5.4);

  // 2. Codex CLI JSONL
  const codexParser = new NdjsonStreamParser();
  const codexLines = [
    JSON.stringify({ type: 'thread.started', thread_id: '0199-codex-thr-1' }),
    JSON.stringify({ type: 'turn.started' }),
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'it-0', type: 'reasoning', text: 'Checking test suite first.' },
    }),
    JSON.stringify({
      type: 'item.started',
      item: { id: 'it-1', type: 'command_execution', command: 'git diff --stat', status: 'in_progress' },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'it-1',
        type: 'command_execution',
        command: 'git diff --stat',
        aggregated_output: '2 files changed, 40 insertions(+)',
        exit_code: 0,
        status: 'completed',
      },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: {
        id: 'it-2',
        type: 'file_change',
        changes: [{ path: 'src/core/harnesses/codex.js', kind: 'add' }],
        status: 'completed',
      },
    }),
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'it-3', type: 'agent_message', text: 'VERDICT: APPROVE\n- Looks solid.' },
    }),
    JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 9000, cached_input_tokens: 7200, output_tokens: 210 },
    }),
  ];
  const codexEvents = codexParser.pushChunk(codexLines.join('\n') + '\n');
  assert.ok(codexEvents.some((e) => e.type === 'conversation_id' && e.externalSessionId === '0199-codex-thr-1'));
  assert.ok(codexEvents.some((e) => e.kind === 'thought' && /Checking test suite/.test(e.content)));
  assert.ok(codexEvents.some((e) => e.kind === 'tool_call' && /command_execution/.test(e.content)));
  assert.ok(codexEvents.some((e) => e.kind === 'tool_result' && /2 files changed/.test(e.content)));
  assert.ok(codexEvents.some((e) => e.kind === 'tool_call' && /file_change/.test(e.content)));
  const codexSummary = codexParser.getSummary();
  assert.equal(codexSummary.externalSessionId, '0199-codex-thr-1');
  assert.equal(codexSummary.response, 'VERDICT: APPROVE\n- Looks solid.');
  assert.equal(codexSummary.usage.input_tokens, 9000);
  assert.equal(codexSummary.usage.cache_read_tokens, 7200);
  assert.equal(codexSummary.usage.output_tokens, 210);
  assert.equal(codexSummary.numTurns, 1);
});

test('CustomHarnessAdapter supports Aider, Goose, Amp templates and arbitrary custom CLI/ACP configs safely', async () => {
  // Safe array interpolation (no shell eval)
  const interpolated = interpolateArgTemplate(['--msg', '{{prompt}}', '--dir', '{{cwd}}'], {
    prompt: 'Fix $(whoami) && rm -rf /',
    cwd: '/work/demo',
  });
  assert.deepEqual(interpolated, ['--msg', 'Fix $(whoami) && rm -rf /', '--dir', '/work/demo']);

  assert.ok(CUSTOM_HARNESS_TEMPLATES.aider);
  assert.ok(CUSTOM_HARNESS_TEMPLATES.goose);
  assert.ok(CUSTOM_HARNESS_TEMPLATES.amp);

  // PlainTextOutputParser for Aider-style plain stdout CLIs
  const textParser = new PlainTextOutputParser();
  const evs = textParser.pushChunk('Edited src/app.js\nDone.');
  assert.equal(evs[0].type, 'delta');
  assert.equal(textParser.getSummary().response, 'Edited src/app.js\nDone.');

  // Registry auto-registration from overrides
  const registry = createDefaultHarnessRegistry({
    overrides: {
      aider: { template: 'aider' },
      goose: { template: 'goose' },
      amp: { template: 'amp' },
      mybot: {
        custom: true,
        name: 'My Custom Bot',
        command: '/opt/bin/mybot',
        transport: 'stream-json',
        streamArgs: ['run', '--prompt', '{{prompt}}', '--json'],
        modelFlag: '--model',
        resumeFlag: '--session',
        models: [{ id: 'my-fast', name: 'My Fast', tier: 'fast', isFast: true }],
      },
    },
  });

  assert.ok(registry.has('aider'));
  assert.ok(registry.has('goose'));
  assert.ok(registry.has('amp'));
  assert.ok(registry.has('mybot'));

  // Verify Aider stream args (read-only sandbox uses --chat-mode ask)
  const aiderAdapter = registry.get('aider');
  assert.ok(aiderAdapter instanceof CustomHarnessAdapter);
  const aiderArgs = buildCustomArgs(aiderAdapter.spec, {
    transport: 'stream-json',
    prompt: 'Explain auth',
    model: 'sonnet',
    mode: 'plan',
    sandbox: true,
  });
  assert.deepEqual(aiderArgs, [
    '--message',
    'Explain auth',
    '--yes-always',
    '--no-auto-commits',
    '--model',
    'sonnet',
    '--chat-mode',
    'ask',
  ]);

  // Verify Goose runs over ACP by default and passes acpArgs
  const gooseAdapter = registry.get('goose');
  let capturedAcp = null;
  const gooseRes = await gooseAdapter.runTurn({
    cwd: '/tmp',
    logFile: '/tmp/goose.log',
    prompt: 'Plan migration',
    model: 'claude-sonnet-4-5',
    acpSpawnFn: async (opts) => {
      capturedAcp = opts;
      return { ok: true, code: 0, externalSessionId: 'goose-1', response: 'Planned!' };
    },
  });
  assert.equal(capturedAcp.command, 'goose');
  assert.deepEqual(capturedAcp.args, ['acp']);
  assert.equal(gooseRes.externalSessionId, 'goose-1');
  assert.equal(gooseAdapter.getResumeCommandHint('goose-1'), 'goose session --resume --name goose-1');

  // Verify custom CLI runs via streamSpawnFn with expected args & parserFactory
  const mybot = registry.get('mybot');
  let capturedStream = null;
  const mybotRes = await mybot.runTurn({
    cwd: '/tmp',
    logFile: '/tmp/mybot.log',
    prompt: 'Hello bot',
    model: 'my-fast',
    resumeSessionId: 'mb-77',
    streamSpawnFn: async (opts) => {
      capturedStream = opts;
      return { ok: true, code: 0, externalSessionId: 'mb-77', response: 'Bot ok' };
    },
  });
  assert.equal(capturedStream.command, '/opt/bin/mybot');
  assert.deepEqual(capturedStream.args, [
    'run',
    '--prompt',
    'Hello bot',
    '--json',
    '--model',
    'my-fast',
    '--session',
    'mb-77',
  ]);
  assert.equal(mybotRes.response, 'Bot ok');
});

test('Runner-driven cross-harness orchestration executes Explore (gemini) -> Implement (claude) -> Review (codex) + Fix cycle', async () => {
  assert.equal(parseReviewVerdict('VERDICT: APPROVE\n- Clean implementation'), 'APPROVE');
  assert.equal(parseReviewVerdict('VERDICT: CHANGES_REQUESTED\n- Missing null check'), 'CHANGES_REQUESTED');
  assert.equal(parseReviewVerdict('**CHANGES_REQUESTED**\n- Bug in parser'), 'CHANGES_REQUESTED');
  assert.equal(parseReviewVerdict('Looks good, APPROVE'), 'APPROVE');

  const store = new MemoryDbStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-cross-orch-'));
  const repoDir = path.join(tmpRoot, 'demo');
  fs.mkdirSync(repoDir, { recursive: true });

  const { server, baseUrl } = await startTestServer(store, {
    runnerToken: 'tok-orch',
    auth: { username: 'admin', password: '', passwordHash: '', sessionSecret: 'test-secret' },
  });

  try {
    // 1. Create project & configure cross-harness orchestration via /api/settings/harness
    await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Demo',
        slug: 'demo',
        default_branch: 'v2',
        default_harness: 'claude',
        default_model: 'claude-sonnet-4-5',
      }),
    });

    const settingsRes = await fetch(`${baseUrl}/api/settings/harness`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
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
      }),
    });
    assert.equal(settingsRes.status, 200);
    const { harnessSettings } = await settingsRes.json();
    assert.equal(harnessSettings.orchestration.engine, 'runner');
    assert.equal(harnessSettings.orchestration.stages.explore.harness, 'gemini');
    assert.equal(harnessSettings.orchestration.stages.review.harness, 'codex');

    // 2. Create item and dispatch action='orchestrate'
    const itemRes = await fetch(`${baseUrl}/api/items`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: 'demo',
        type: 'feature',
        title: 'Cross-harness pipeline feature',
        body: 'Add validation and unit tests.',
      }),
    });
    const { item } = await itemRes.json();

    const dispatchRes = await fetch(`${baseUrl}/api/items/${item.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'orchestrate',
        deliveryPolicy: 'branch_only',
        message: 'Implement with cross-harness pipeline',
      }),
    });
    assert.equal(dispatchRes.status, 201);
    const { session: orchSession } = await dispatchRes.json();
    assert.equal(orchSession.harness, 'claude');
    assert.equal(orchSession.action, 'orchestrate');

    // 3. Run the host runner once with mocked stream spawns tracking each stage
    const stageCalls = [];
    const mockDetect = async () => ({
      defaultHarness: 'claude',
      installedIds: ['agy', 'gemini', 'claude', 'codex'],
      harnesses: createDefaultHarnessRegistry()
        .getStaticCatalog()
        .map((h) => ({ ...h, installed: true, authenticated: true })),
    });

    const mockStreamSpawn = async (opts) => {
      stageCalls.push({
        harness: opts.harness,
        command: opts.command,
        args: opts.args,
        stageEnv: opts.env?.HANDOFF_ORCHESTRATE_STAGE || '',
      });

      const stage = opts.env?.HANDOFF_ORCHESTRATE_STAGE;
      if (stage === 'stage-plan') {
        assert.equal(opts.harness, 'claude');
        assert.ok(opts.args.includes('claude-sonnet-4-5'));
        return {
          ok: true,
          code: 0,
          externalSessionId: 'claude-plan-1',
          response:
            '### Implementation Plan\n- Target file: src/validator.js (add empty-string and schema guards).\n- Update test/validator.test.js with edge-case coverage.\n- Verification: run `npm test` and syntax checks.',
          usage: { input_tokens: 500, output_tokens: 100, total_tokens: 600 },
          numTurns: 1,
          durationMs: 100,
        };
      }
      if (stage === 'stage-plan-review') {
        assert.equal(opts.harness, 'codex');
        assert.ok(opts.args.includes('read-only'), 'Plan review stage must run read-only sandbox');
        return {
          ok: true,
          code: 0,
          externalSessionId: 'codex-plan-rev-1',
          response: 'VERDICT: APPROVE\n- Plan looks solid.',
          usage: { input_tokens: 200, output_tokens: 50, total_tokens: 250 },
          numTurns: 1,
          durationMs: 60,
        };
      }
      if (stage === 'stage-implement') {
        assert.equal(opts.harness, 'claude');
        assert.ok(opts.args.includes('claude-sonnet-4-5'));
        assert.match(opts.args[1], /Target file: src\/validator\.js/);
        return {
          ok: true,
          code: 0,
          externalSessionId: 'claude-impl-99',
          response: 'Implemented validation locally on feat/demo branch and ran npm test.',
          usage: { input_tokens: 2000, output_tokens: 500, total_tokens: 2500 },
          numTurns: 2,
          durationMs: 300,
        };
      }
      if (stage === 'stage-review') {
        assert.equal(opts.harness, 'codex');
        assert.ok(opts.args.includes('gpt-5.1-codex-mini'));
        assert.ok(opts.args.includes('read-only'), 'Review stage must run read-only sandbox');
        return {
          ok: true,
          code: 0,
          externalSessionId: 'codex-rev-1',
          response: 'VERDICT: CHANGES_REQUESTED\n- src/validator.js: handle empty string input.',
          usage: { input_tokens: 800, output_tokens: 150, total_tokens: 950 },
          numTurns: 1,
          durationMs: 120,
        };
      }
      if (stage === 'stage-implement-fix-1') {
        assert.equal(opts.harness, 'claude');
        assert.ok(opts.args.includes('--resume'));
        assert.ok(opts.args.includes('claude-impl-99'), 'Fix stage should resume implement session');
        return {
          ok: true,
          code: 0,
          externalSessionId: 'claude-impl-99',
          response: 'Added empty string guard in src/validator.js and re-ran npm test (pass).',
          usage: { input_tokens: 1000, output_tokens: 200, total_tokens: 1200 },
          numTurns: 1,
          durationMs: 150,
        };
      }
      if (stage === 'stage-review-2') {
        assert.equal(opts.harness, 'codex');
        assert.ok(opts.args.includes('read-only'), 'Post-fix re-review stage must run read-only sandbox');
        return {
          ok: true,
          code: 0,
          externalSessionId: 'codex-rev-2',
          response: 'VERDICT: APPROVE\n- Empty string guard verified in src/validator.js.',
          usage: { input_tokens: 300, output_tokens: 100, total_tokens: 400 },
          numTurns: 1,
          durationMs: 90,
        };
      }
      if (stage === 'stage-deliver') {
        assert.equal(opts.harness, 'claude');
        assert.ok(opts.args.includes('--resume'));
        assert.ok(opts.args.includes('claude-impl-99'), 'Delivery stage should resume implement session');
        return {
          ok: true,
          code: 0,
          externalSessionId: 'claude-impl-99',
          response: 'Pushed feat/demo checkpoint to origin.',
          usage: { input_tokens: 300, output_tokens: 100, total_tokens: 400 },
          numTurns: 1,
          durationMs: 80,
        };
      }
      throw new Error(`Unexpected stage: ${stage}`);
    };

    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'tok-orch',
        runnerId: 'runner-cross',
        runnerName: 'Cross-Harness Runner',
        projectPaths: { demo: repoDir },
        runner: { maxConcurrency: 1, harness: 'claude' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs'),
      detectHarnessesFn: mockDetect,
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      spawnFn: mockStreamSpawn,
      logger: { log() {}, error() {} },
    });

    // Verify all 7 unified pipeline stages (including post-fix stage-review-2) executed in order across harnesses!
    assert.deepEqual(
      stageCalls.map((c) => `${c.stageEnv}:${c.harness}`),
      [
        'stage-plan:claude',
        'stage-plan-review:codex',
        'stage-implement:claude',
        'stage-review:codex',
        'stage-implement-fix-1:claude',
        'stage-review-2:codex',
        'stage-deliver:claude',
      ]
    );

    const completed = await store.getSession(orchSession.id);
    assert.equal(completed.status, 'completed');
    assert.equal(completed.external_session_id, 'claude-impl-99');
    // Total tokens aggregated across all 7 stages (600 + 250 + 2500 + 950 + 1200 + 400 + 400 = 6300)
    assert.equal(completed.usage.total_tokens, 6300);
    assert.equal(completed.metadata.orchestration.reviewerVerdict, 'APPROVE');
    assert.equal(completed.metadata.orchestration.stages.length, 7);

    // Subagent child sessions recorded per stage with distinct harnesses
    const childSessions = (await store.listSessions({ itemId: item.id })).filter(
      (s) => s.parent_session_id === orchSession.id
    );
    assert.equal(childSessions.length, 7);
    assert.ok(childSessions.some((s) => s.harness === 'claude' && s.role === 'Planner'));
    assert.ok(childSessions.some((s) => s.harness === 'codex' && s.role === 'Independent Plan Reviewer'));
    assert.ok(childSessions.some((s) => s.harness === 'claude' && s.role === 'Implementer'));
    assert.ok(childSessions.some((s) => s.harness === 'codex' && s.role === 'Independent Code Reviewer'));
    assert.ok(childSessions.some((s) => s.harness === 'claude' && s.role === 'Review Fixer'));
    assert.ok(childSessions.some((s) => s.harness === 'codex' && s.role === 'Independent Code Reviewer (Cycle 2)'));
    assert.ok(childSessions.some((s) => s.harness === 'claude' && s.role === 'Delivery'));
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Cross-harness orchestration skips Explore when plan exists, falls back on unavailable harness, and stops on NEEDS APPROVAL', async () => {
  const registry = createDefaultHarnessRegistry();
  const pipeline = resolveOrchestrationPipeline({
    session: {
      id: 's-plan',
      harness: 'codex',
      model: 'gpt-5.3-codex',
      action: 'orchestrate',
      metadata: {
        orchestration: {
          stages: {
            explore: { harness: 'nonexistent-cli', enabled: true },
            review: { harness: 'claude', enabled: true },
          },
        },
      },
    },
    item: { id: 'FEAT-99', project: 'demo', title: 'Test', body: '#### Approved Architecture Plan\n1. Do X' },
    recentMessages: [],
    registry,
    harnessDetectionCache: {
      installedIds: ['codex'], // claude & nonexistent-cli NOT installed
      harnesses: registry.getStaticCatalog(),
    },
    allowUninstalled: false,
  });

  // Plan exists -> explore skipped automatically
  assert.equal(pipeline.stages.explore.enabled, false);
  assert.match(pipeline.stages.explore.skippedReason, /Existing approved plan/i);
  // Unavailable review harness ('claude') gracefully falls back to implement harness ('codex') + codex fast model
  assert.equal(pipeline.stages.review.harness, 'codex');
  assert.equal(pipeline.stages.review.model, 'gpt-5.1-codex-mini');
  assert.match(pipeline.stages.review.fallbackReason, /fell back to "codex"/);

  // NEEDS APPROVAL stops before Review stage
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-orch-blocker-'));
  try {
    const executedStages = [];
    const res = await runCrossHarnessOrchestration({
      pipeline,
      session: { id: 's-blocker', harness: 'codex', action: 'orchestrate', metadata: {} },
      item: { id: 'FEAT-99', project: 'demo', type: 'feature', status: 'todo', priority: 'medium', title: 'Test', body: '' },
      project: { name: 'Demo', default_branch: 'v2' },
      cwd: tmpDir,
      logsDir: tmpDir,
      streamSpawnFn: async (opts) => {
        executedStages.push(opts.env?.HANDOFF_ORCHESTRATE_STAGE);
        return {
          ok: true,
          code: 0,
          response: 'NEEDS APPROVAL: Should we drop legacy table X?',
          durationMs: 50,
        };
      },
      logger: { log() {}, error() {} },
    });
    assert.deepEqual(executedStages, ['stage-implement']);
    assert.match(res.response, /NEEDS APPROVAL:/);
    assert.equal(res.orchestrationMeta.reviewerVerdict, 'SKIPPED');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('DbStore and MemoryDbStore maintain parity for harness orchestration settings', async () => {
  // MemoryDbStore round-trip
  const mem = new MemoryDbStore();
  const initialMem = await mem.getHarnessSettings();
  assert.equal(initialMem.orchestration.engine, 'runner');
  assert.equal(initialMem.orchestration.maxReviewCycles, 1);

  const updatedMem = await mem.updateHarnessSettings({
    defaultHarness: 'codex',
    defaultModel: 'gpt-5.3-codex',
    orchestration: {
      engine: 'runner',
      maxReviewCycles: 2,
      stages: {
        explore: { harness: 'gemini', model: 'gemini-2.5-flash' },
        review: { harness: 'claude', model: 'claude-haiku-4-5' },
      },
    },
  });
  assert.equal(updatedMem.defaultHarness, 'codex');
  assert.equal(updatedMem.orchestration.maxReviewCycles, 2);
  assert.equal(updatedMem.orchestration.stages.explore.harness, 'gemini');
  assert.equal(updatedMem.orchestration.stages.review.harness, 'claude');

  // DbStore SQL contract check via mock pool
  const savedSettings = new Map();
  const mockPool = {
    async query(sql, params = []) {
      if (/SELECT value FROM app_settings/i.test(sql)) {
        const val = savedSettings.get(params[0]);
        return { rows: val !== undefined ? [{ value: val }] : [] };
      }
      if (/INSERT INTO app_settings/i.test(sql)) {
        savedSettings.set(params[0], JSON.parse(params[1]));
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
  const db = new DbStore(mockPool);
  const updatedDb = await db.updateHarnessSettings({
    defaultHarness: 'codex',
    defaultModel: 'gpt-5.3-codex',
    orchestration: {
      engine: 'runner',
      maxReviewCycles: 2,
      stages: {
        explore: { harness: 'gemini', model: 'gemini-2.5-flash' },
        review: { harness: 'claude', model: 'claude-haiku-4-5' },
      },
    },
  });
  assert.deepEqual(updatedDb, updatedMem);
  assert.deepEqual(await db.getHarnessSettings(), await mem.getHarnessSettings());

  // normalizeOrchestrationConfig clamps cycles and supports native opt-in
  const nativeCfg = normalizeOrchestrationConfig({ engine: 'native', maxReviewCycles: 99 });
  assert.equal(nativeCfg.engine, 'native');
  assert.equal(nativeCfg.maxReviewCycles, 2);
});

test('Universal skill sync installs skills for all detected harnesses, idempotently updates AGENTS.md, and VPS installer uses sync-skills', async () => {
  const skillTemplate = path.join(REPO_ROOT, 'skills/handoff/SKILL.md');
  assert.ok(fs.existsSync(skillTemplate), 'Canonical skills/handoff/SKILL.md must exist');

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-sync-home-'));
  const extraAgentsMd = path.join(tmpHome, 'workspace', 'AGENTS.md');
  fs.mkdirSync(path.dirname(extraAgentsMd), { recursive: true });
  fs.writeFileSync(extraAgentsMd, '# My Custom Repo Guide\n\nKeep this intact.\n', 'utf8');

  try {
    const registry = createDefaultHarnessRegistry({
      overrides: {
        goose: { template: 'goose' },
      },
    });
    const mockExec = async (cmd) => {
      if (['agy', 'claude', 'codex', 'opencode', 'gemini', 'goose'].includes(cmd)) {
        return { ok: true, code: 0, enoent: false, stdout: `${cmd} 1.0.0`, stderr: '' };
      }
      return { ok: false, code: -1, enoent: true, stdout: '', stderr: 'ENOENT' };
    };

    const res = await syncHarnessSkills({
      registry,
      homeDir: tmpHome,
      cliPath: '/srv/handoff/bin/handoff.js',
      agentsMdPaths: [extraAgentsMd],
      execFn: mockExec,
    });

    assert.equal(res.errors.length, 0);
    const syncedIds = res.installed.map((i) => i.harness).sort();
    assert.deepEqual(syncedIds, ['agy', 'claude', 'codex', 'gemini', 'goose', 'opencode']);

    // Check every expected skill path exists and contains rendered CLI path + author tag
    const expectedPaths = [
      [path.join(tmpHome, '.gemini', 'config', 'skills', 'handoff', 'SKILL.md'), 'agent:agy'],
      [path.join(tmpHome, '.gemini', 'skills', 'handoff', 'SKILL.md'), 'agent:gemini'],
      [path.join(tmpHome, '.claude', 'skills', 'handoff', 'SKILL.md'), 'agent:claude'],
      [path.join(tmpHome, '.codex', 'skills', 'handoff', 'SKILL.md'), 'agent:codex'],
      [path.join(tmpHome, '.config', 'opencode', 'skills', 'handoff', 'SKILL.md'), 'agent:opencode'],
      [path.join(tmpHome, '.config', 'goose', 'skills', 'handoff', 'SKILL.md'), 'agent:goose'],
    ];
    for (const [p, authorTag] of expectedPaths) {
      assert.ok(fs.existsSync(p), `Expected skill at ${p}`);
      const content = fs.readFileSync(p, 'utf8');
      assert.match(content, /node \/srv\/handoff\/bin\/handoff\.js/);
      assert.ok(content.includes(authorTag), `Expected ${authorTag} in ${p}`);
    }

    // AGENTS.md files updated idempotently without clobbering existing content
    assert.ok(fs.existsSync(path.join(tmpHome, '.codex', 'AGENTS.md')));
    assert.ok(fs.existsSync(path.join(tmpHome, '.config', 'opencode', 'AGENTS.md')));
    const wsAgentsFirst = fs.readFileSync(extraAgentsMd, 'utf8');
    assert.match(wsAgentsFirst, /# My Custom Repo Guide/);
    assert.match(wsAgentsFirst, /Keep this intact\./);
    assert.ok(wsAgentsFirst.includes(HANDOFF_SKILL_START_MARKER));
    assert.ok(wsAgentsFirst.includes(HANDOFF_SKILL_END_MARKER));

    // Re-running upsert updates in-place without duplicating block
    const secondUpsert = upsertManagedMarkdownBlock({
      targetPath: extraAgentsMd,
      block: `${HANDOFF_SKILL_START_MARKER}\nUpdated block\n${HANDOFF_SKILL_END_MARKER}`,
    });
    assert.equal(secondUpsert.action, 'updated');
    const wsAgentsSecond = fs.readFileSync(extraAgentsMd, 'utf8');
    assert.equal(wsAgentsSecond.split(HANDOFF_SKILL_START_MARKER).length - 1, 1);
    assert.match(wsAgentsSecond, /Keep this intact\./);
    assert.match(wsAgentsSecond, /Updated block/);

    // Verify scripts/install-vps-service.sh uses universal sync-skills instead of agy-only heredoc
    const vpsScript = fs.readFileSync(path.join(REPO_ROOT, 'scripts/install-vps-service.sh'), 'utf8');
    assert.match(vpsScript, /bin\/handoff\.js"\s+sync-skills/);
    assert.match(vpsScript, /claude codex/);
    assert.doesNotMatch(vpsScript, /Installed global agy skill/);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

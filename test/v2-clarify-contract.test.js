import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  MAX_QUESTIONS_SAFETY,
  MAX_ROUNDS_SAFETY,
  MAX_OPTIONS_SAFETY,
  MAX_VISUAL_OPTIONS_SAFETY,
  MAX_UI_PREVIEW_BYTES,
  MAX_CARD_UI_PREVIEW_BYTES,
  MAX_MERMAID_BYTES,
  MAX_BREADBOARD_PLACES,
  MAX_CLARIFY_USER_MESSAGE_BYTES,
  RESERVED_CLARIFY_PROPOSAL_KEYS,
  stripReservedProposalKeys,
  stripUnsafeUiTags,
  detectAndParseClarify,
  validateClarifyAnswers,
  formatClarifyFollowUpMessage,
} from '../src/core/clarify-contract.js';
import { DbStore } from '../src/core/db-store.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { createDefaultHarnessRegistry } from '../src/core/harnesses/index.js';
import { runPlanWithReview } from '../src/core/cross-harness-orchestrator.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

const TEST_AUTH_DISABLED = {
  username: 'admin',
  password: '',
  passwordHash: '',
  sessionSecret: 'test-secret',
};

function makeMockDetect() {
  return async () => ({
    defaultHarness: 'claude',
    installedIds: ['agy', 'claude', 'codex', 'gemini'],
    harnesses: createDefaultHarnessRegistry()
      .getStaticCatalog()
      .map((h) => ({ ...h, installed: true, authenticated: true })),
  });
}

function makeClarifyText(specObj, prefix = 'NEEDS CLARIFICATION: Please confirm these product details.') {
  return `${prefix}\n\n\`\`\`clarify\n${JSON.stringify(specObj, null, 2)}\n\`\`\``;
}

function createMockDbPoolForClarify({
  proposalRow,
  itemRow,
  originSessionRow,
  projectRow = { slug: 'handoff', default_harness: 'claude', default_model: '', preferred_runner_id: '' },
} = {}) {
  const queries = [];
  let updatedItemCalled = false;
  let insertedSessionParams = null;
  let updatedProposalPayload = null;

  const client = {
    async query(sql, params = []) {
      const normalized = String(sql || '').replace(/\s+/g, ' ').trim();
      queries.push({ sql: normalized, params: Array.isArray(params) ? [...params] : [] });

      if (normalized === 'BEGIN' || normalized === 'COMMIT' || normalized === 'ROLLBACK') {
        return { rows: [] };
      }
      if (/^SELECT \* FROM proposals WHERE id = \$1 FOR UPDATE$/i.test(normalized)) {
        return { rows: proposalRow ? [{ ...proposalRow }] : [] };
      }
      if (/^SELECT \* FROM items WHERE (?:LOWER\(id\) = LOWER\(\$1\)|id = \$1)$/i.test(normalized)) {
        return { rows: itemRow ? [{ ...itemRow }] : [] };
      }
      if (/^SELECT i\.\*,/i.test(normalized) && /FROM items i/i.test(normalized)) {
        return { rows: itemRow ? [{ ...itemRow }] : [] };
      }
      if (/^SELECT id, action, sandbox, user_message, metadata FROM agent_sessions WHERE id = \$1$/i.test(normalized)) {
        return { rows: originSessionRow ? [{ ...originSessionRow }] : [] };
      }
      if (/^SELECT default_harness, default_model, preferred_runner_id FROM projects WHERE slug = \$1$/i.test(normalized)) {
        return { rows: [projectRow] };
      }
      if (/^SELECT value FROM app_settings WHERE key = \$1$/i.test(normalized)) {
        return { rows: [] };
      }
      if (/^UPDATE items SET updated_at = NOW\(\) WHERE id = \$1$/i.test(normalized)) {
        return { rows: [] };
      }
      if (/^UPDATE items SET/i.test(normalized)) {
        // Track any field mutation on items (note: _enqueueSessionWithClient updates updated_at/chat_id if changed)
        if (/title\s*=|status\s*=|body\s*=|priority\s*=/i.test(normalized)) {
          updatedItemCalled = true;
        }
        return { rows: itemRow ? [{ ...itemRow }] : [] };
      }
      if (/^INSERT INTO agent_sessions/i.test(normalized)) {
        insertedSessionParams = [...params];
        return {
          rows: [
            {
              id: params[0],
              item_id: params[1],
              project_slug: params[2],
              parent_session_id: null,
              runner_id: null,
              harness: params[3],
              external_session_id: params[4] || '',
              agy_conversation_id: params[5] || '',
              role: 'coordinator',
              model: params[6] || '',
              action: params[7],
              user_message: params[8],
              mode: params[9],
              sandbox: params[10],
              status: 'queued',
              cancel_requested: false,
              cwd: '',
              pid: null,
              exit_code: null,
              usage: {},
              num_turns: 0,
              duration_ms: 0,
              metadata: JSON.parse(params[11] || '{}'),
              target_runner_id: params[12] || '',
              reasoning_effort: params[13] || '',
              created_at: new Date('2027-01-01T00:00:00Z'),
              updated_at: new Date('2027-01-01T00:00:00Z'),
            },
          ],
        };
      }
      if (/^UPDATE proposals SET status = 'rejected'/i.test(normalized)) {
        return { rows: [] };
      }
      if (/^INSERT INTO messages/i.test(normalized)) {
        return {
          rows: [
            {
              id: 101,
              item_id: params[0],
              session_id: params[1],
              sender_type: params[2],
              sender_name: params[3],
              kind: params[4],
              content: params[5],
              metadata: JSON.parse(params[6] || '{}'),
              created_at: new Date('2027-01-01T00:00:00Z'),
            },
          ],
        };
      }
      if (/^INSERT INTO proposals/i.test(normalized)) {
        return {
          rows: [
            {
              id: params[0],
              item_id: params[1],
              session_id: params[2],
              message_id: params[3],
              mode: params[4],
              title: params[5],
              summary: params[6],
              author: params[7],
              payload: JSON.parse(params[8] || '{}'),
              status: 'pending',
              decision_note: '',
              created_at: new Date('2027-01-01T00:00:00Z'),
              resolved_at: null,
            },
          ],
        };
      }
      if (/^UPDATE proposals SET status = 'approved'/i.test(normalized)) {
        updatedProposalPayload = JSON.parse(params[2] || '{}');
        return {
          rows: [
            {
              ...proposalRow,
              status: 'approved',
              payload: updatedProposalPayload,
              decision_note: params[3],
              resolved_at: new Date('2027-01-01T00:00:00Z'),
            },
          ],
        };
      }
      if (/^UPDATE messages SET metadata = metadata \|\| \$2::jsonb WHERE id = \$1$/i.test(normalized)) {
        return { rows: [] };
      }
      if (/^UPDATE agent_sessions SET status = 'waiting_approval'/i.test(normalized)) {
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL in clarify mock pool: ${normalized}`);
    },
    release() {},
  };

  return {
    queries,
    get updatedItemCalled() {
      return updatedItemCalled;
    },
    get insertedSessionParams() {
      return insertedSessionParams;
    },
    get updatedProposalPayload() {
      return updatedProposalPayload;
    },
    pool: {
      async connect() {
        return client;
      },
      query: client.query,
    },
  };
}

test('clarify-contract: validates 16 grouped questions across single, multi, visual (breadboard, ui-preview, mermaid), and text', () => {
  const questions = [
    {
      id: 'q1',
      group: 'Core Workflow',
      kind: 'single',
      prompt: 'How should users open the clarify drawer?',
      why: 'Determines primary entry trigger',
      recommended: 'inline',
      allowCustom: true,
      options: [
        { id: 'inline', label: 'Inline chat card', description: 'Renders directly in chat' },
        { id: 'modal', label: 'Modal dialog', description: 'Opens focused overlay' },
      ],
    },
    {
      id: 'q2',
      group: 'Core Workflow',
      kind: 'multi',
      prompt: 'Which visual formats should be enabled?',
      recommended: ['bb', 'ui'],
      options: [
        { id: 'bb', label: 'Breadboard' },
        { id: 'ui', label: 'UI Preview' },
        { id: 'mm', label: 'Mermaid' },
      ],
    },
    {
      id: 'q3',
      group: 'Visual Concepts',
      kind: 'visual',
      prompt: 'Choose the preferred navigation flow',
      recommended: 'v_bb',
      options: [
        {
          id: 'v_bb',
          label: 'Breadboard Flow',
          description: 'Places and affordances',
          visual: {
            format: 'breadboard',
            places: [
              {
                name: 'Clarify Card',
                inputs: ['Answers'],
                outputs: ['Round badge'],
                actions: [{ label: 'Submit', to: 'Plan Session' }],
              },
              {
                name: 'Plan Session',
                inputs: ['Q&A'],
                outputs: ['Research Plan'],
                actions: [{ label: 'Approve', to: 'Tickets' }],
              },
            ],
          },
        },
        {
          id: 'v_ui',
          label: 'UI Preview Card',
          visual: {
            format: 'ui-preview',
            html: '<base href="https://evil.test"><meta http-equiv="Content-Security-Policy" content="default-src *"><script>alert(1)</script><div class="card">Hello</div>',
          },
        },
        {
          id: 'v_mm',
          label: 'Mermaid Sequence',
          visual: {
            format: 'mermaid',
            code: 'flowchart LR\n  A[Clarify] --> B[Plan]',
          },
        },
      ],
    },
    {
      id: 'q4',
      group: 'Constraints',
      kind: 'text',
      prompt: 'Any existing naming conventions to preserve?',
      why: 'Avoid breaking docs',
    },
  ];
  // Scale to 16 grouped questions (no low hard cap!)
  for (let i = 5; i <= 16; i += 1) {
    questions.push({
      id: `q${i}`,
      group: i <= 10 ? 'Product Details' : 'Rollout & Ops',
      kind: i % 2 === 0 ? 'single' : 'text',
      prompt: `Discovery question ${i}?`,
      ...(i % 2 === 0
        ? {
            options: [
              { id: 'a', label: 'Option A' },
              { id: 'b', label: 'Option B' },
            ],
          }
        : {}),
    });
  }

  const parsed = detectAndParseClarify(makeClarifyText({ round: 1, questions }), { round: 1 });
  assert.ok(parsed?.detected && parsed.valid);
  assert.equal(parsed.fallback, false);
  assert.equal(parsed.spec.questions.length, 16);
  assert.equal(parsed.spec.questions[0].group, 'Core Workflow');
  assert.equal(parsed.spec.questions[1].kind, 'multi');
  assert.deepEqual(parsed.spec.questions[1].recommended, ['bb', 'ui']);

  const visualOpts = parsed.spec.questions[2].options;
  assert.equal(visualOpts.length, 3);
  assert.equal(visualOpts[0].visual.format, 'breadboard');
  assert.equal(visualOpts[0].visual.places.length, 2);
  assert.equal(visualOpts[1].visual.format, 'ui-preview');
  assert.doesNotMatch(visualOpts[1].visual.html, /<script|<base|content-security-policy/i);
  assert.match(visualOpts[1].visual.html, /<div class="card">Hello<\/div>/);
  assert.equal(visualOpts[2].visual.format, 'mermaid');
  assert.match(visualOpts[2].visual.code, /flowchart LR/);
});

test('clarify-contract: enforces high safety ceilings, downgrades bad/oversized visual options individually, rejects secret prompts, and falls back on malformed JSON', () => {
  // 1) Question ceiling (25), option ceiling (12), visual option ceiling (6), and individual visual downgrades
  const manyQuestions = [];
  for (let i = 1; i <= 30; i += 1) {
    manyQuestions.push({
      id: `q${i}`,
      kind: 'text',
      prompt: `Question ${i}`,
    });
  }
  manyQuestions[0] = {
    id: 'q_many_opts',
    kind: 'single',
    prompt: 'Pick one option',
    options: Array.from({ length: 16 }, (_, idx) => ({ id: `o${idx}`, label: `Opt ${idx}` })),
  };
  manyQuestions[1] = {
    id: 'q_visual_caps',
    kind: 'visual',
    prompt: 'Compare visual layouts',
    options: [
      {
        id: 'good_ui',
        label: 'Valid UI',
        visual: { format: 'ui-preview', html: '<div>Compact</div>' },
      },
      {
        id: 'huge_ui',
        label: 'Oversized UI',
        visual: { format: 'ui-preview', html: `<div>${'x'.repeat(MAX_UI_PREVIEW_BYTES + 200)}</div>` },
      },
      {
        id: 'huge_mm',
        label: 'Oversized Mermaid',
        visual: { format: 'mermaid', code: `graph TD\n${'A-->B\n'.repeat(1500)}` },
      },
      {
        id: 'huge_bb',
        label: 'Oversized Breadboard',
        visual: {
          format: 'breadboard',
          places: Array.from({ length: MAX_BREADBOARD_PLACES + 1 }, (_, i) => ({
            name: `Place ${i + 1}`,
          })),
        },
      },
      {
        id: 'bad_fmt',
        label: 'Unknown format',
        visual: { format: 'iframe-js', html: '<b>no</b>' },
      },
      {
        id: 'good_mm',
        label: 'Valid Mermaid',
        visual: { format: 'mermaid', code: 'graph LR\n  A --> B' },
      },
      {
        id: 'seventh_opt',
        label: 'Truncated seventh visual option',
        visual: { format: 'mermaid', code: 'graph LR\n  X --> Y' },
      },
    ],
  };

  const parsedCaps = detectAndParseClarify(makeClarifyText({ questions: manyQuestions }));
  assert.equal(parsedCaps.valid, true);
  assert.equal(parsedCaps.spec.questions.length, MAX_QUESTIONS_SAFETY);
  assert.equal(parsedCaps.spec.questions[0].options.length, MAX_OPTIONS_SAFETY);
  const visOpts = parsedCaps.spec.questions[1].options;
  assert.equal(visOpts.length, MAX_VISUAL_OPTIONS_SAFETY);
  assert.equal(visOpts[0].visual.format, 'ui-preview');
  assert.equal(visOpts[1].visual, null);
  assert.equal(visOpts[1].downgraded, true);
  assert.equal(visOpts[2].visual, null);
  assert.equal(visOpts[2].downgraded, true);
  assert.equal(visOpts[3].visual, null);
  assert.equal(visOpts[3].downgraded, true);
  assert.equal(visOpts[4].visual, null);
  assert.equal(visOpts[4].downgraded, true);
  assert.equal(visOpts[5].visual.format, 'mermaid');

  // 2) Card-wide 96 KB ui-preview ceiling across multiple visual questions
  const chunk15k = `<div>${'a'.repeat(15000)}</div>`;
  const cardBudgetQuestions = Array.from({ length: 8 }, (_, idx) => ({
    id: `ui_q${idx + 1}`,
    kind: 'visual',
    prompt: `Layout ${idx + 1}`,
    options: [{ id: 'opt1', label: 'Preview', visual: { format: 'ui-preview', html: chunk15k } }],
  }));
  const parsedBudget = detectAndParseClarify(makeClarifyText({ questions: cardBudgetQuestions }));
  const totalBytes = parsedBudget.spec.questions.reduce(
    (sum, q) => sum + (q.options[0].visual?.bytes || 0),
    0
  );
  assert.ok(totalBytes <= MAX_CARD_UI_PREVIEW_BYTES);
  // First 6 fit (6 * ~15011 = ~90066 <= 98304); 7th & 8th downgrade cleanly
  assert.equal(parsedBudget.spec.questions[5].options[0].visual.format, 'ui-preview');
  assert.equal(parsedBudget.spec.questions[6].options[0].visual, null);
  assert.equal(parsedBudget.spec.questions[6].options[0].downgraded, true);

  // 3) Secret solicitation rejection (while allowing architectural auth questions)
  const secretSpec = {
    questions: [
      { id: 's1', kind: 'text', prompt: 'Please paste your OpenAI API key so we can test it.' },
      { id: 's2', kind: 'text', prompt: 'What is the production database password?' },
      {
        id: 'ok1',
        kind: 'single',
        prompt: 'Which authentication mechanism should we design for?',
        options: [
          { id: 'oauth', label: 'OAuth 2.0' },
          { id: 'apikey', label: 'API Key Header' },
        ],
      },
    ],
  };
  const parsedSecret = detectAndParseClarify(makeClarifyText(secretSpec));
  assert.equal(parsedSecret.valid, true);
  assert.equal(parsedSecret.spec.questions.length, 1);
  assert.equal(parsedSecret.spec.questions[0].id, 'ok1');

  const allSecret = detectAndParseClarify(
    makeClarifyText({
      questions: [{ id: 's1', kind: 'text', prompt: 'Enter your GitHub personal access token' }],
    })
  );
  assert.equal(allSecret.detected, true);
  assert.equal(allSecret.valid, false);
  assert.equal(allSecret.reason, 'secret_solicitation');

  // 4) Malformed JSON falls back to numbered/bulleted text questions (still filtering secrets)
  const malformedText = [
    'NEEDS CLARIFICATION: A few details are needed:',
    '',
    '1. Should notifications be sent by email or webhook?',
    '2. Paste your Stripe secret key here',
    '- What retention period should apply to logs?',
    '',
    '```clarify',
    '{ "round": 1, "questions": [ BROKEN JSON',
    '```',
  ].join('\n');
  const parsedFallback = detectAndParseClarify(malformedText, { round: 2 });
  assert.equal(parsedFallback.valid, true);
  assert.equal(parsedFallback.fallback, true);
  assert.equal(parsedFallback.round, 2);
  assert.equal(parsedFallback.spec.questions.length, 2);
  assert.equal(parsedFallback.spec.questions[0].kind, 'text');
  assert.match(parsedFallback.spec.questions[0].prompt, /email or webhook/);
  assert.match(parsedFallback.spec.questions[1].prompt, /retention period/);

  // 5) stripUnsafeUiTags sanity check
  assert.equal(
    stripUnsafeUiTags('<SCRIPT src="x.js"></SCRIPT><meta http-equiv="Content-Security-Policy" content="x"><base href="/"><p>Safe</p>'),
    '<p>Safe</p>'
  );
});

test('clarify-contract: validateClarifyAnswers and formatClarifyFollowUpMessage preserve multi-round Q&A without header duplication and stay <= 32 KB', () => {
  const spec = {
    round: 1,
    questions: [
      {
        id: 'q1',
        group: 'UX',
        kind: 'single',
        prompt: 'Preferred layout?',
        allowCustom: false,
        options: [
          { id: 'split', label: 'Split View' },
          { id: 'tabs', label: 'Tabbed View' },
        ],
      },
      {
        id: 'q2',
        kind: 'multi',
        prompt: 'Target platforms?',
        allowCustom: true,
        options: [
          { id: 'web', label: 'Web' },
          { id: 'cli', label: 'CLI' },
        ],
      },
      { id: 'q3', kind: 'text', prompt: 'Additional constraints?' },
    ],
  };

  assert.equal(validateClarifyAnswers(spec, 'bad').ok, false);
  assert.equal(validateClarifyAnswers(spec, { bogus: 'x' }).ok, false);
  assert.equal(validateClarifyAnswers(spec, { q1: 'not_an_option' }).ok, false);
  assert.equal(validateClarifyAnswers(spec, { q1: { optionId: 'split', customText: 'nope' } }).ok, false);
  assert.equal(validateClarifyAnswers(spec, { q2: ['web', 'invalid'] }).ok, false);
  assert.equal(validateClarifyAnswers(spec, {}).ok, false);
  assert.equal(validateClarifyAnswers(spec, {}, { allowEmpty: true }).ok, true);

  const valid = validateClarifyAnswers(spec, {
    q1: 'split',
    q2: { optionIds: ['web', 'cli'], customText: 'Mobile PWA later' },
    q3: 'Must preserve zero SQL migrations and full MemoryDbStore parity.',
  });
  assert.equal(valid.ok, true);

  const round1 = formatClarifyFollowUpMessage({
    originalRequest: 'Design an adaptive visual clarify flow for Handoff.',
    priorQa: '',
    round: 1,
    spec,
    answers: valid.normalized,
  });
  const round2 = formatClarifyFollowUpMessage({
    originalRequest: 'Design an adaptive visual clarify flow for Handoff.',
    priorQa: round1.qaHistory,
    round: 2,
    spec: {
      round: 2,
      questions: [{ id: 'q4', kind: 'text', prompt: 'Keyboard shortcut preference?' }],
    },
    answers: { q4: { kind: 'text', text: 'Cmd+Enter to submit' } },
    stopClarifying: true,
  });

  // Headers appear exactly once even across multiple rounds
  assert.equal((round2.message.match(/## Original User Request/g) || []).length, 1);
  assert.equal((round2.message.match(/## Clarifications Provided/g) || []).length, 1);
  assert.match(round2.message, /### Clarification Round 1/);
  assert.match(round2.message, /### Clarification Round 2/);
  assert.match(round2.message, /Split View \(split\)/);
  assert.match(round2.message, /Cmd\+Enter to submit/);
  assert.match(round2.message, /clarify_force_plan=true/);

  // Hard <= 32 KB UTF-8 cap with multi-byte characters
  const huge = formatClarifyFollowUpMessage({
    originalRequest: `Vision: ${'🚀'.repeat(4000)}`,
    priorQa: `### Clarification Round 1\n${'日本語テスト '.repeat(6000)}`,
    round: 2,
    spec: { round: 2, questions: [{ id: 'q_big', kind: 'text', prompt: 'Details?' }] },
    answers: { q_big: { kind: 'text', text: 'Keep recent round intact.' } },
  });
  assert.ok(Buffer.byteLength(huge.message, 'utf8') <= MAX_CLARIFY_USER_MESSAGE_BYTES);
  assert.match(huge.message, /Keep recent round intact/);
});

test('runner & orchestrator: clarify detection works on Agent plan even when stages.review.enabled === false and emits mode="approval" (never swallowed as mode="plan")', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ slug: 'handoff', name: 'Handoff', default_branch: 'v2' });
  const agentItem = await store.getItem('AGENT-HANDOFF');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-clarify-runner-'));
  const repoDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });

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

  const { server, baseUrl } = await startTestServer(store, {
    runnerToken: 'tok-clarify-1',
    auth: TEST_AUTH_DISABLED,
  });
  try {
    const dispatchRes = await fetch(`${baseUrl}/api/items/${agentItem.id}/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'plan',
        message: 'Build a visual clarify workflow for Workspace Agent planning.',
      }),
    });
    assert.equal(dispatchRes.status, 201);

    const stagesCalled = [];
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'tok-clarify-1',
        runnerId: 'runner-clarify-1',
        projectPaths: { handoff: repoDir },
        runner: { maxConcurrency: 1, harness: 'claude' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs'),
      detectHarnessesFn: makeMockDetect(),
      detectGhFn: async () => ({ installed: false, authenticated: false, version: '' }),
      spawnFn: async (opts) => {
        stagesCalled.push(opts.env?.HANDOFF_ORCHESTRATE_STAGE || 'single-turn');
        return {
          ok: true,
          code: 0,
          externalSessionId: 'agent-plan-ext-1',
          response: makeClarifyText({
            round: 1,
            questions: [
              {
                id: 'q1',
                group: 'UX',
                kind: 'single',
                prompt: 'How should users dismiss clarify cards?',
                options: [
                  { id: 'proceed', label: 'Proceed to Plan Now button' },
                  { id: 'reject', label: 'Dismiss button only' },
                ],
              },
            ],
          }),
          numTurns: 1,
          durationMs: 40,
        };
      },
      logger: { log() {}, error() {} },
    });

    // Ran through runPlanWithReview Stage 1 even with review.enabled=false, and skipped Stage 2 review
    assert.deepEqual(stagesCalled, ['stage-plan']);

    const proposals = await store.listProposals({ itemId: agentItem.id, status: 'pending' });
    assert.equal(proposals.length, 1);
    const prop = proposals[0];
    assert.equal(prop.mode, 'approval', 'clarify must emit mode="approval", never swallowed as mode="plan"');
    assert.equal(prop.payload.clarify, true);
    assert.equal(prop.payload.clarify_round, 1);
    assert.equal(prop.payload.clarify_spec.questions.length, 1);
    assert.match(prop.payload.clarify_original_request, /Build a visual clarify workflow/);
    assert.deepEqual(prop.itemDiffs, []);

    const msgs = await store.listMessages(agentItem.id);
    const agentTextMsg = msgs.find((m) => m.sender_type === 'agent' && m.kind === 'text');
    assert.ok(agentTextMsg, 'Clarify response should be stored as kind="text", not kind="plan"');
    assert.equal(msgs.some((m) => m.kind === 'plan'), false);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('orchestrator: clarify_force_plan=true and MAX_ROUNDS_SAFETY each trigger 1 recovery retry (stage-plan-force) if Stage 1 emits NEEDS CLARIFICATION again', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-clarify-force-'));
  try {
    const makeMockAdapter = (handler) => ({
      id: 'claude',
      runTurn: async (opts) => handler(opts),
    });

    // Case 1: clarify_force_plan=true
    const forceStages = [];
    let forcePromptSeen = '';
    const res1 = await runPlanWithReview({
      plannerTarget: {
        stage: 'plan',
        enabled: true,
        harness: 'claude',
        model: 'claude-sonnet-4',
        transport: 'stream-json',
        command: 'claude',
        adapter: makeMockAdapter(async (opts) => {
          const st = opts.env?.HANDOFF_ORCHESTRATE_STAGE || 'unknown';
          forceStages.push(st);
          if (st === 'stage-plan') {
            return {
              ok: true,
              code: 0,
              externalSessionId: 'ext-force-1',
              response: makeClarifyText({
                round: 2,
                questions: [{ id: 'q1', kind: 'text', prompt: 'One more question?' }],
              }),
              numTurns: 1,
              durationMs: 20,
            };
          }
          forcePromptSeen = opts.prompt;
          return {
            ok: true,
            code: 0,
            externalSessionId: 'ext-force-1',
            response: [
              '## 0. Intent & Interaction Brief',
              '- Decision Ledger: UNRESOLVED-DEFAULTED row for remaining defaults.',
              '## 1. External Research & Synthesis',
              '- Reviewed Node 22 ESM and contract patterns from official docs.',
              '## 2. Architecture & Analysis',
              '- Reuse `src/core/clarify-contract.js` and `src/core/cross-harness-orchestrator.js`.',
              '## 3. Options & Trade-offs',
              '- Option A (Recommended): Bounded forced-plan retry with defaults.',
              '## 4. Risks, Failure Modes & Verification',
              '- Verify with `npm test` and syntax checks.',
              '## 5. Proposed Ticket Breakdown',
              '- #1 (`branch_only`): Wire forced-plan contract enforcement.',
            ].join('\n'),
            numTurns: 1,
            durationMs: 25,
          };
        }),
      },
      reviewTarget: { enabled: false },
      planPrompt: 'Continue Research & Plan.',
      planScope: 'agent',
      item: { id: 'AGENT-HANDOFF', type: 'agent', project: 'handoff', title: 'Handoff Agent' },
      project: { slug: 'handoff', name: 'Handoff' },
      session: {
        id: 'sess-force-1',
        harness: 'claude',
        action: 'plan',
        user_message: 'Continue Research & Plan.',
        metadata: { clarify_round: 2, clarify_force_plan: true },
      },
      cwd: tmpDir,
      logsDir: tmpDir,
      logger: { log() {}, error() {} },
    });

    assert.equal(res1.ok, true);
    assert.deepEqual(forceStages, ['stage-plan', 'stage-plan-force']);
    assert.match(forcePromptSeen, /UNRESOLVED-DEFAULTED/);
    assert.equal(res1.orchestrationMeta.clarify, undefined);
    assert.equal(res1.orchestrationMeta.clarifyForcePlanRetried, true);
    assert.match(res1.response, /Intent & Interaction Brief/);

    // Case 2: clarify_round >= MAX_ROUNDS_SAFETY
    const maxRoundStages = [];
    const res2 = await runPlanWithReview({
      plannerTarget: {
        stage: 'plan',
        enabled: true,
        harness: 'claude',
        model: 'claude-sonnet-4',
        transport: 'stream-json',
        command: 'claude',
        adapter: makeMockAdapter(async (opts) => {
          const st = opts.env?.HANDOFF_ORCHESTRATE_STAGE || 'unknown';
          maxRoundStages.push(st);
          if (st === 'stage-plan') {
            return {
              ok: true,
              code: 0,
              externalSessionId: 'ext-max-1',
              response: makeClarifyText({
                round: MAX_ROUNDS_SAFETY,
                questions: [{ id: 'q1', kind: 'text', prompt: 'Infinite loop question?' }],
              }),
              numTurns: 1,
              durationMs: 20,
            };
          }
          return {
            ok: true,
            code: 0,
            externalSessionId: 'ext-max-1',
            response: [
              'Internal-only: no user-facing or operational UX surface.',
              '## 1. External Research & Synthesis',
              '- Reviewed bounded clarify loop safeguards and Node 22 conventions.',
              '## 2. Architecture & Analysis',
              '- Grounded in `src/core/cross-harness-orchestrator.js` and `src/core/clarify-contract.js`.',
              '## 3. Options & Trade-offs',
              '- Option A (Recommended): Enforce MAX_ROUNDS_SAFETY ceiling with UNRESOLVED-DEFAULTED.',
              '## 4. Risks, Failure Modes & Verification',
              '- Defaulted open choices via UNRESOLVED-DEFAULTED; verify with `npm test`.',
              '## 5. Proposed Ticket Breakdown',
              '- #1 (`pr_approval`): Add ceiling recovery test coverage.',
            ].join('\n'),
            numTurns: 1,
            durationMs: 25,
          };
        }),
      },
      reviewTarget: { enabled: false },
      planPrompt: 'Produce plan.',
      planScope: 'agent',
      item: { id: 'AGENT-HANDOFF', type: 'agent', project: 'handoff', title: 'Handoff Agent' },
      project: { slug: 'handoff', name: 'Handoff' },
      session: {
        id: 'sess-max-1',
        harness: 'claude',
        action: 'plan',
        user_message: 'Produce plan.',
        metadata: { clarify_round: MAX_ROUNDS_SAFETY },
      },
      cwd: tmpDir,
      logsDir: tmpDir,
      logger: { log() {}, error() {} },
    });

    assert.equal(res2.ok, true);
    assert.deepEqual(maxRoundStages, ['stage-plan', 'stage-plan-force']);
    assert.equal(res2.orchestrationMeta.clarify, undefined);
    assert.equal(res2.orchestrationMeta.clarifyForcePlanRetried, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('security guards: reserved clarify keys & follow_up_action are stripped on POST /api/proposals, direct createProposal(), and non-plan runner-api completions', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ slug: 'handoff', name: 'Handoff', default_branch: 'v2' });
  const agentItem = await store.getItem('AGENT-HANDOFF');
  const ticketItem = await store.createItem({
    project: 'handoff',
    type: 'feature',
    title: 'Normal ticket',
    body: 'Body',
  });

  // 1) stripReservedProposalKeys helper
  const forgedPayload = {
    clarify: true,
    clarify_round: 1,
    clarifyRound: 2,
    clarify_spec: { round: 1, questions: [{ id: 'q1', kind: 'text', prompt: 'Hi' }] },
    clarifySpec: {},
    clarify_original_request: 'req',
    clarifyOriginalRequest: 'req',
    clarify_prior_qa: 'qa',
    clarifyPriorQa: 'qa',
    clarify_answers: { q1: 'x' },
    clarifyAnswers: { q1: 'x' },
    clarify_force_plan: true,
    clarifyForcePlan: true,
    follow_up_action: 'work',
    followUpAction: 'orchestrate',
    status: 'in_progress',
    metadata: { clarify_force_plan: true, safe_key: 'keep' },
  };
  const stripped = stripReservedProposalKeys(forgedPayload);
  for (const key of RESERVED_CLARIFY_PROPOSAL_KEYS) {
    assert.equal(Object.prototype.hasOwnProperty.call(stripped, key), false, `expected ${key} stripped`);
  }
  assert.equal(stripped.status, 'in_progress');
  assert.equal(stripped.metadata.safe_key, 'keep');
  assert.equal(stripped.metadata.clarify_force_plan, undefined);

  // 2) Direct MemoryDbStore.createProposal strips reserved keys unless allowInternalClarify=true on Agent approval
  const directRes = await store.createProposal({
    mode: 'approval',
    itemId: agentItem.id,
    title: 'Forged direct',
    payload: forgedPayload,
  });
  assert.equal(directRes.proposal.payload.clarify, undefined);
  assert.equal(directRes.proposal.payload.follow_up_action, undefined);

  // Even with allowInternalClarify=true on a ticket item (non-agent), reserved keys are stripped
  const ticketInternalRes = await store.createProposal({
    mode: 'approval',
    itemId: ticketItem.id,
    title: 'Ticket cannot be clarify',
    payload: forgedPayload,
    allowInternalClarify: true,
  });
  assert.equal(ticketInternalRes.proposal.payload.clarify, undefined);

  // Direct DbStore.createProposal strips reserved keys by default and preserves only allowed clarify keys when internal on Agent approval
  const mockDb1 = createMockDbPoolForClarify({
    itemRow: {
      id: agentItem.id,
      project_slug: 'handoff',
      type: 'agent',
      title: 'Handoff Agent',
      status: 'in_progress',
      priority: 'medium',
      labels: [],
      body: '',
      created_at: new Date(),
      updated_at: new Date(),
    },
  });
  const dbStore1 = new DbStore(mockDb1.pool);
  const dbForged = await dbStore1.createProposal({
    mode: 'approval',
    itemId: agentItem.id,
    title: 'DB Forged',
    payload: forgedPayload,
    postChatMessage: false,
  });
  assert.equal(dbForged.proposal.payload.clarify, undefined);
  assert.equal(dbForged.proposal.payload.follow_up_action, undefined);

  const dbInternal = await dbStore1.createProposal({
    mode: 'approval',
    itemId: agentItem.id,
    title: 'DB Internal Clarify',
    payload: forgedPayload,
    postChatMessage: false,
    allowInternalClarify: true,
  });
  assert.equal(dbInternal.proposal.payload.clarify, true);
  assert.equal(dbInternal.proposal.payload.clarify_round, 1);
  assert.equal(dbInternal.proposal.payload.follow_up_action, undefined);
  assert.equal(dbInternal.proposal.payload.clarify_force_plan, undefined);
  assert.deepEqual(dbInternal.proposal.itemDiffs, []);

  // 3) HTTP POST /api/proposals & POST /api/runner/sessions/:id/complete trust boundary
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken: 'tok-sec-1',
    auth: TEST_AUTH_DISABLED,
  });
  try {
    const httpForgedRes = await fetch(`${baseUrl}/api/proposals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'approval',
        itemId: agentItem.id,
        title: 'HTTP Forged Clarify',
        payload: forgedPayload,
      }),
    });
    assert.equal(httpForgedRes.status, 201);
    const httpForgedBody = await httpForgedRes.json();
    assert.equal(httpForgedBody.proposal.payload.clarify, undefined);
    assert.equal(httpForgedBody.proposal.payload.follow_up_action, undefined);

    // Runner completion on action='message' (NOT 'plan') MUST NOT get allowInternalClarify=true
    const msgEnq = await store.enqueueSession({
      itemId: agentItem.id,
      action: 'message',
      message: 'Status check',
    });
    const compMsgRes = await fetch(`${baseUrl}/api/runner/sessions/${msgEnq.session.id}/complete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok-sec-1',
      },
      body: JSON.stringify({
        status: 'completed',
        exitCode: 0,
        createProposal: {
          mode: 'approval',
          title: 'Non-plan clarify attempt',
          payload: { clarify: true, clarify_round: 1, clarify_spec: { round: 1, questions: [] } },
        },
      }),
    });
    assert.equal(compMsgRes.status, 200);
    const compMsgBody = await compMsgRes.json();
    assert.equal(compMsgBody.proposal.payload.clarify, undefined);

    // Runner completion on action='plan' + Agent item DOES get allowInternalClarify=true
    const planEnq = await store.enqueueSession({
      itemId: agentItem.id,
      action: 'plan',
      message: 'Original user architecture vision',
    });
    const compPlanRes = await fetch(`${baseUrl}/api/runner/sessions/${planEnq.session.id}/complete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer tok-sec-1',
      },
      body: JSON.stringify({
        status: 'completed',
        exitCode: 0,
        createProposal: {
          mode: 'approval',
          title: 'Clarification Needed (Round 1)',
          payload: {
            clarify: true,
            clarify_round: 1,
            clarify_spec: {
              round: 1,
              questions: [{ id: 'q1', kind: 'text', prompt: 'Scope preference?' }],
            },
            clarify_original_request: 'Original user architecture vision',
            follow_up_action: 'work',
          },
        },
      }),
    });
    assert.equal(compPlanRes.status, 200);
    const compPlanBody = await compPlanRes.json();
    assert.equal(compPlanBody.proposal.payload.clarify, true);
    assert.equal(compPlanBody.proposal.payload.clarify_round, 1);
    assert.equal(compPlanBody.proposal.payload.follow_up_action, undefined);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('POST /api/proposals/:id/approve and MemoryDbStore + DbStore enforce 400 validation, clarify-first action="plan" + sandbox=true, no item mutation, <=32KB verbatim Q&A, and 403 fail-closed', async () => {
  const store = new MemoryDbStore();
  await store.createProject({ slug: 'handoff', name: 'Handoff', default_branch: 'v2' });
  const agentItem = await store.getItem('AGENT-HANDOFF');
  const origAgentSnapshot = {
    title: agentItem.title,
    status: agentItem.status,
    body: agentItem.body,
  };

  const planEnq = await store.enqueueSession({
    itemId: agentItem.id,
    action: 'plan',
    message: 'Original greenfield request with detailed goals.',
  });
  const clarifySpec = {
    round: 1,
    questions: [
      {
        id: 'q1',
        group: 'Architecture',
        kind: 'single',
        prompt: 'Choose storage backend',
        allowCustom: false,
        options: [
          { id: 'pg', label: 'PostgreSQL' },
          { id: 'sqlite', label: 'SQLite' },
        ],
      },
      {
        id: 'q2',
        group: 'Architecture',
        kind: 'text',
        prompt: 'Describe exact SLA and deployment notes',
      },
    ],
  };
  const created = await store.createProposal({
    mode: 'approval',
    itemId: agentItem.id,
    sessionId: planEnq.session.id,
    title: 'Clarification Needed (Round 1)',
    payload: {
      clarify: true,
      clarify_round: 1,
      clarify_spec: clarifySpec,
      clarify_original_request: 'Original greenfield request with detailed goals.',
      status: 'done', // Must NEVER mutate agent item even if present in payload!
      title: 'MUTATED TITLE',
    },
    allowInternalClarify: true,
  });

  const { server, baseUrl } = await startTestServer(store, { auth: TEST_AUTH_DISABLED });
  try {
    // 1) Invalid clarifyAnswers -> HTTP 400
    const badRes1 = await fetch(`${baseUrl}/api/proposals/${created.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clarifyAnswers: 'not-an-object' }),
    });
    assert.equal(badRes1.status, 400);

    const badRes2 = await fetch(`${baseUrl}/api/proposals/${created.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clarifyAnswers: { q1: 'invalid_opt' } }),
    });
    assert.equal(badRes2.status, 400);

    const badRes3 = await fetch(`${baseUrl}/api/proposals/${created.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clarifyAnswers: {} }),
    });
    assert.equal(badRes3.status, 400);

    // 2) Valid approval even when caller passes followUpAction='work' & stopClarifying=true
    // Verbatim answer > 600 chars to prove it bypasses recentMessages's 600-char trim
    const longVerbatimAnswer = `Verbatim deployment details: ${'alpha-beta-gamma '.repeat(55)}end.`;
    assert.ok(longVerbatimAnswer.length > 800);

    const okRes = await fetch(`${baseUrl}/api/proposals/${created.proposal.id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        followUpAction: 'work',
        overrideAction: 'orchestrate',
        clarifyAnswers: { q1: 'pg', q2: longVerbatimAnswer },
        stopClarifying: true,
      }),
    });
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();

    assert.equal(okBody.proposal.status, 'approved');
    assert.equal(okBody.proposal.payload.resolution.clarify, true);
    assert.equal(okBody.proposal.payload.resolution.action, 'plan');
    assert.equal(okBody.proposal.payload.resolution.sandbox, true);
    assert.equal(okBody.proposal.payload.resolution.stop_clarifying, true);
    assert.deepEqual(okBody.proposal.payload.resolution.clarify_answers.q1, {
      kind: 'single',
      optionId: 'pg',
    });

    // Enqueued follow-up session strictly forces action='plan' + sandbox=true
    assert.ok(okBody.followUp?.session);
    assert.equal(okBody.followUp.session.action, 'plan');
    assert.equal(okBody.followUp.session.sandbox, true);
    assert.equal(okBody.followUp.session.metadata.clarify_round, 2);
    assert.equal(okBody.followUp.session.metadata.clarify_proposal_id, created.proposal.id);
    assert.equal(okBody.followUp.session.metadata.clarify_force_plan, true);
    assert.equal(
      okBody.followUp.session.metadata.clarify_original_request,
      'Original greenfield request with detailed goals.'
    );
    assert.ok(
      Buffer.byteLength(okBody.followUp.session.user_message, 'utf8') <=
        MAX_CLARIFY_USER_MESSAGE_BYTES
    );
    assert.ok(okBody.followUp.session.user_message.includes(longVerbatimAnswer));
    assert.ok(okBody.followUp.session.user_message.includes('Original greenfield request'));

    // Agent item fields were NEVER mutated
    const refreshedAgent = await store.getItem(agentItem.id);
    assert.equal(refreshedAgent.title, origAgentSnapshot.title);
    assert.equal(refreshedAgent.status, origAgentSnapshot.status);
    assert.equal(refreshedAgent.body, origAgentSnapshot.body);

    // 3) MemoryDbStore fail-closed 403 when originating session is NOT action='plan'
    const nonPlanSess = await store.enqueueSession({
      itemId: agentItem.id,
      action: 'message',
      message: 'Not a plan session',
    });
    const badOriginProp = await store.createProposal({
      mode: 'approval',
      itemId: agentItem.id,
      sessionId: nonPlanSess.session.id,
      title: 'Corrupted origin clarify',
      payload: { clarify: true, clarify_round: 1, clarify_spec: clarifySpec },
      allowInternalClarify: true,
    });
    await assert.rejects(
      () => store.approveProposal(badOriginProp.proposal.id, { stopClarifying: true }),
      (err) => err.status === 403 && err.code === 'CLARIFY_PLAN_SESSION_REQUIRED'
    );
  } finally {
    await new Promise((r) => server.close(r));
  }

  // 4) DbStore SQL contract parity for approveProposal()
  const mockDb = createMockDbPoolForClarify({
    proposalRow: {
      id: 'prop-db-clarify-1',
      item_id: 'AGENT-HANDOFF',
      session_id: 'sess-db-plan-1',
      message_id: 42,
      mode: 'approval',
      title: 'Clarification Needed (Round 1)',
      summary: 'Need details',
      author: 'agent:claude',
      payload: {
        clarify: true,
        clarify_round: 1,
        clarify_spec: clarifySpec,
        clarify_original_request: 'DB original request',
        status: 'done',
      },
      status: 'pending',
      decision_note: '',
      created_at: new Date('2027-01-01T00:00:00Z'),
      resolved_at: null,
    },
    itemRow: {
      id: 'AGENT-HANDOFF',
      project_slug: 'handoff',
      type: 'agent',
      title: 'Handoff Agent',
      status: 'in_progress',
      priority: 'medium',
      labels: [],
      body: 'Agent channel',
      chat_id: '',
      chat_harness: 'claude',
      chat_model: '',
      chat_effort: '',
      chat_pref_harness: '',
      created_at: new Date('2027-01-01T00:00:00Z'),
      updated_at: new Date('2027-01-01T00:00:00Z'),
    },
    originSessionRow: {
      id: 'sess-db-plan-1',
      action: 'plan',
      sandbox: true,
      user_message: 'DB original request',
      metadata: { clarify_round: 1 },
    },
  });
  const dbStore = new DbStore(mockDb.pool);
  const dbApprove = await dbStore.approveProposal('prop-db-clarify-1', {
    author: 'operator',
    followUpAction: 'work',
    forceAgentSandbox: false,
    clarifyAnswers: { q1: 'pg', q2: 'Keep zero migrations' },
    stopClarifying: true,
  });

  assert.equal(mockDb.updatedItemCalled, false, 'DbStore must not mutate agent item fields on clarify approval');
  assert.ok(dbApprove.followUp?.session);
  assert.equal(dbApprove.followUp.session.action, 'plan');
  assert.equal(dbApprove.followUp.session.sandbox, true);
  assert.equal(dbApprove.followUp.session.metadata.clarify_round, 2);
  assert.equal(dbApprove.followUp.session.metadata.clarify_proposal_id, 'prop-db-clarify-1');
  assert.equal(dbApprove.followUp.session.metadata.clarify_force_plan, true);
  assert.equal(mockDb.updatedProposalPayload.resolution.clarify_answers.q1.optionId, 'pg');
  assert.equal(mockDb.updatedProposalPayload.resolution.action, 'plan');
  assert.equal(mockDb.updatedProposalPayload.resolution.sandbox, true);
  assert.match(dbApprove.followUp.session.user_message, /DB original request/);
  assert.match(dbApprove.followUp.session.user_message, /PostgreSQL \(pg\)/);

  // 5) DbStore fail-closed 403 when originating session action !== 'plan'
  const mockDbForbidden = createMockDbPoolForClarify({
    proposalRow: {
      id: 'prop-db-clarify-bad',
      item_id: 'AGENT-HANDOFF',
      session_id: 'sess-db-work-1',
      message_id: null,
      mode: 'approval',
      title: 'Forged DB clarify',
      summary: '',
      author: 'agent:claude',
      payload: { clarify: true, clarify_round: 1, clarify_spec: clarifySpec },
      status: 'pending',
      decision_note: '',
      created_at: new Date(),
      resolved_at: null,
    },
    itemRow: {
      id: 'AGENT-HANDOFF',
      project_slug: 'handoff',
      type: 'agent',
      title: 'Handoff Agent',
      status: 'in_progress',
      priority: 'medium',
      labels: [],
      body: '',
      created_at: new Date(),
      updated_at: new Date(),
    },
    originSessionRow: {
      id: 'sess-db-work-1',
      action: 'work',
      sandbox: false,
      user_message: 'Work turn',
      metadata: {},
    },
  });
  const dbStoreForbidden = new DbStore(mockDbForbidden.pool);
  await assert.rejects(
    () => dbStoreForbidden.approveProposal('prop-db-clarify-bad', { stopClarifying: true }),
    (err) => err.status === 403 && err.code === 'CLARIFY_PLAN_SESSION_REQUIRED'
  );
});

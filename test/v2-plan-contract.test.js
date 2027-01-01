import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validatePlanContract,
  buildPlanContractRetryPrompt,
} from '../src/core/plan-contract.js';

const VALID_AGENT_PLAN = [
  '## 0. Intent & Interaction Brief',
  '- Daily Workflow: User opens Workspace Agent and runs Research & Plan before creating stacked tickets.',
  '- Operational I/O: Inputs are user prompt and repo state; output is a reviewed Agent Plan Card.',
  '- Key States: Empty, clarifying, reviewed, and unreviewed warning banner.',
  '- Decision Ledger: `USER-DECIDED` zero migrations.',
  '',
  '## 1. External Research & State-of-the-Art Synthesis',
  '- Reviewed RFC 9110 and current Node 22 ESM patterns (2026) via official docs; no extra runtime dependencies required.',
  '',
  '## 2. Architecture & Analysis',
  '- Reuses `src/core/orchestrator.js` (`truncateHeadTail`) and `src/core/cross-harness-orchestrator.js`.',
  '- Preserves MemoryDbStore parity and read-only sandboxing invariants.',
  '',
  '## 3. Options & Trade-offs',
  '| Option | Pros | Cons |',
  '| --- | --- | --- |',
  '| A (Recommended) | Dedicated `src/core/plan-contract.js` | Small new module |',
  '| B | Inline in orchestrator | Bloats god-file |',
  '',
  '## 4. Risks, Failure Modes & Verification Strategy',
  '- Risk: False negatives on internal-only opt-out. Verify with `npm test` and syntax checks.',
  '',
  '## 5. Proposed Ticket Breakdown',
  '1. Ticket #1 (`branch_only`): Implement `src/core/plan-contract.js` and unit tests.',
  '2. Ticket #2 (`pr_approval`): Wire into runner and open consolidated PR.',
].join('\n');

const VALID_AGENT_INTERNAL_ONLY_PLAN = [
  'Internal-only: no user-facing or operational UX surface.',
  '',
  '## 1. External Research & Synthesis',
  '- Audited Node.js 22 test runner and ESM module loading patterns (no external dependencies).',
  '',
  '## 2. Architecture & Analysis',
  '- Extract plan validation into `src/core/plan-contract.js` and call from `src/core/cross-harness-orchestrator.js`.',
  '',
  '## 3. Options & Trade-offs',
  '- Option A (Recommended): Focused module with pure functions.',
  '- Option B: Ad-hoc regexes inside runner.js.',
  '',
  '## 4. Risks, Failure Modes & Verification',
  '- Guard against narration stubs and denied permissions. Verify with `npm test`.',
  '',
  '## 5. Ticket Breakdown',
  '1. BUG-024 (`branch_only`): Add contract validation and quality gates.',
].join('\n');

const VALID_TICKET_PLAN = [
  '### Implementation Plan',
  '1. Create `src/core/plan-contract.js` exporting `validatePlanContract` and `buildPlanContractRetryPrompt`.',
  '2. Wire contract validation into `src/core/cross-harness-orchestrator.js` and update `src/core/runner.js`.',
  '3. Verification: run `npm test` and `find src bin public/js test -name "*.js" -print0 | xargs -0 -n1 node --check`.',
].join('\n');

test('BUG-024 G1: validatePlanContract accepts complete Agent Research & Plan with Sections 0-5 and internal-only opt-out', () => {
  const fullRes = validatePlanContract({
    text: VALID_AGENT_PLAN,
    planScope: 'agent',
  });
  assert.equal(fullRes.ok, true, `Unexpected failures: ${fullRes.reasons.join('; ')}`);
  assert.deepEqual(fullRes.missingSections, []);
  assert.equal(fullRes.deniedCount, 0);

  const internalRes = validatePlanContract({
    text: VALID_AGENT_INTERNAL_ONLY_PLAN,
    planScope: 'agent',
  });
  assert.equal(internalRes.ok, true, `Unexpected failures: ${internalRes.reasons.join('; ')}`);
  assert.deepEqual(internalRes.missingSections, []);
});

test('BUG-024 G1: validatePlanContract rejects missing Agent sections, empty text, and 2-line narration aborts', () => {
  const emptyRes = validatePlanContract({ text: '   ', planScope: 'agent' });
  assert.equal(emptyRes.ok, false);
  assert.match(emptyRes.reasons[0], /empty/i);

  const stubRes = validatePlanContract({
    text: 'I will start by inspecting the repository.\nPermission was denied when reading files.',
    planScope: 'agent',
  });
  assert.equal(stubRes.ok, false);
  assert.ok(stubRes.missingSections.length >= 5);

  const partialAgent = [
    '## 1. External Research & Synthesis',
    '- Reviewed official docs and benchmarks for the storage layer in detail.',
    '## 2. Architecture & Analysis',
    '- Analyzed `src/core/db-store.js` and `test/helpers/memory-db-store.js` parity constraints.',
    '## 4. Risks & Verification',
    '- Run `npm test` to confirm all unit and integration suites pass cleanly.',
  ].join('\n');
  const partialRes = validatePlanContract({ text: partialAgent, planScope: 'agent' });
  assert.equal(partialRes.ok, false);
  assert.ok(partialRes.missingSections.some((s) => /Section 0/i.test(s)));
  assert.ok(partialRes.missingSections.some((s) => /Section 3/i.test(s)));
  assert.ok(partialRes.missingSections.some((s) => /Section 5/i.test(s)));
});

test('BUG-024 G1: validatePlanContract validates ticket plans (paths + verification) and rejects URLs/stubs', () => {
  const validRes = validatePlanContract({ text: VALID_TICKET_PLAN, planScope: 'ticket' });
  assert.equal(validRes.ok, true, `Unexpected failures: ${validRes.reasons.join('; ')}`);
  assert.deepEqual(validRes.missingSections, []);

  // 2-line narration abort
  const twoLineAbort = validatePlanContract({
    text: 'Let me inspect the repository first.\nUnable to proceed because a read command was blocked.',
    planScope: 'ticket',
  });
  assert.equal(twoLineAbort.ok, false);
  assert.ok(twoLineAbort.reasons.length >= 2);

  // Missing concrete file path (URL alone must NOT spoof a file path)
  const noPaths = validatePlanContract({
    text: [
      '### Implementation Plan',
      '- Follow documentation at https://example.com/docs/guide for the refactor.',
      '- Refactor the validation helper and update callers cleanly.',
      '- Verification: run `npm test` after finishing.',
    ].join('\n'),
    planScope: 'ticket',
  });
  assert.equal(noPaths.ok, false);
  assert.ok(noPaths.missingSections.some((s) => /file path/i.test(s)));

  // Missing verification steps
  const noVerify = validatePlanContract({
    text: [
      '### Implementation Plan',
      '- Update `src/core/orchestrator.js` to preserve the configuration option across layers.',
      '- Refactor `src/core/cross-harness-orchestrator.js` to propagate pause metadata.',
      '- Keep changes small and cohesive.',
    ].join('\n'),
    planScope: 'ticket',
  });
  assert.equal(noVerify.ok, false);
  assert.ok(noVerify.missingSections.some((s) => /verification/i.test(s)));
});

test('BUG-024 G1: validatePlanContract counts both deniedActions and deniedPermissions and blocks permission-aborted turns', () => {
  const deniedPermAbort = validatePlanContract({
    text: 'I tried inspecting src/server.js.\nPermission denied by sandbox policy, cannot continue.',
    planScope: 'ticket',
    deniedActions: [{ command: 'cat /etc/hosts' }],
    deniedPermissions: [
      { toolName: 'run_command', command: 'rm -rf tmp', decidedBy: 'runner:permission-policy' },
    ],
  });
  assert.equal(deniedPermAbort.ok, false);
  assert.equal(deniedPermAbort.deniedCount, 2);
  assert.ok(deniedPermAbort.reasons.some((r) => /2 permission\/tool denial/i.test(r)));

  // Even if refusal prose happens to mention a file path and npm test, deniedPermissions + refusal fails
  const sneakyRefusal = validatePlanContract({
    text: [
      '### Plan Blocked',
      '- I tried checking `src/core/runner.js` and `npm test` but tool call was denied by policy.',
      '- Unable to complete planning without additional permissions.',
    ].join('\n'),
    planScope: 'ticket',
    deniedPermissions: [{ command: 'git status && echo ok', decidedBy: 'runner:permission-policy' }],
  });
  assert.equal(sneakyRefusal.ok, false);
  assert.equal(sneakyRefusal.deniedCount, 1);

  // Full recovery prompt lists missing sections and denial guidance
  const retryPrompt = buildPlanContractRetryPrompt({
    originalPrompt: 'Draft plan for BUG-024',
    planScope: 'agent',
    validation: {
      ok: false,
      reasons: ['Missing Section 0', 'Plan turn had 1 permission/tool denial(s)'],
      missingSections: ['Section 0: Intent & Interaction Brief (or internal-only opt-out)'],
      deniedCount: 1,
    },
  });
  assert.match(retryPrompt, /failed plan-contract validation/i);
  assert.match(retryPrompt, /1 tool\/permission request/i);
  assert.match(retryPrompt, /Section 0: Intent & Interaction Brief/);
  assert.match(retryPrompt, /Draft plan for BUG-024/);
});

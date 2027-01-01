import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VALID_PIPELINE_PROFILES,
  hasExistingPlan,
  hasApprovedAgentBrief,
  shouldSkipTicketPlanStage,
  normalizeOrchestrationConfig,
  parsePipelineProfileInput,
  validatePipelineProfileCandidates,
  buildOrchestratorPrompt,
  buildOrchestratePlanStagePrompt,
  buildExploreStagePrompt,
  buildImplementStagePrompt,
  buildQuickWorkImplementPrompt,
  buildReviewStagePrompt,
  buildReviewFixStagePrompt,
  buildDeliveryStagePrompt,
  buildPlanReviewStagePrompt,
  buildPlanRevisionStagePrompt,
  truncateHeadTail,
} from '../src/core/orchestrator.js';
import { buildRunnerPrompt } from '../src/core/runner.js';
import {
  buildProjectAgentPrompt,
  buildCreateTicketsFromPlanPrompt,
} from '../src/core/project-agent.js';
import { hasApprovedAgentBrief as planContractHasApprovedAgentBrief } from '../src/core/plan-contract.js';
import { getDesignRubric } from '../src/core/design-rubric.js';

const sampleItem = {
  id: 'FEAT-036',
  project: 'handoff',
  type: 'feature',
  status: 'todo',
  priority: 'high',
  title: 'Solution Design Skill & Rubrics',
  body: 'Prevent slop engineering across Handoff harnesses.',
};

const sampleProject = {
  slug: 'handoff',
  name: 'Handoff',
  default_branch: 'v2',
  repo: 'https://github.com/Breakpoint23/handoff',
};

test('native buildOrchestratorPrompt embeds unified Plan + Plan Reviewer when no plan exists, skips when plan exists, and runs readiness check after review', () => {
  const freshPrompt = buildOrchestratorPrompt({
    item: sampleItem,
    project: sampleProject,
    session: { id: 'sess-fresh', action: 'orchestrate', user_message: 'Implement FEAT-036' },
    recentMessages: [],
  });

  assert.ok(freshPrompt.includes(getDesignRubric('plan')), 'fresh native orchestrator includes plan rubric');
  assert.ok(freshPrompt.includes(getDesignRubric('plan_review')), 'fresh native orchestrator includes plan_review rubric');
  assert.match(freshPrompt, /Independent Plan Reviewer/);
  assert.match(freshPrompt, /PR\/Merge Readiness Check/);
  assert.ok(freshPrompt.includes(getDesignRubric('implement')), 'fresh native orchestrator includes implement rubric');
  assert.ok(freshPrompt.includes(getDesignRubric('review')), 'fresh native orchestrator includes review rubric');
  assert.ok(freshPrompt.includes(getDesignRubric('review_fix')), 'fresh native orchestrator includes review_fix rubric');

  const plannedPrompt = buildOrchestratorPrompt({
    item: sampleItem,
    project: sampleProject,
    session: { id: 'sess-planned', action: 'orchestrate', user_message: 'Implement approved plan' },
    recentMessages: [{ kind: 'plan', content: '### Proposed Plan\n1. Step one' }],
  });

  assert.match(plannedPrompt, /SKIP REDUNDANT PLANNING/);
  assert.equal(
    plannedPrompt.includes(getDesignRubric('plan_review')),
    false,
    'planned native orchestrator omits plan_review rubric when skipping Stage 1'
  );
  assert.ok(plannedPrompt.includes(getDesignRubric('implement')));
  assert.ok(plannedPrompt.includes(getDesignRubric('review')));
  assert.ok(plannedPrompt.includes(getDesignRubric('review_fix')));
});

test('runner-driven cross-harness stage prompts embed their respective stage rubrics', () => {
  const session = { id: 'sess-cross', action: 'orchestrate', user_message: 'Run pipeline' };

  const explorePrompt = buildExploreStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session,
  });
  assert.ok(explorePrompt.includes(getDesignRubric('explore')));
  assert.equal(explorePrompt.includes(getDesignRubric('review')), false);

  const implementPrompt = buildImplementStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session,
    exploreBrief: '- Target: src/core/design-rubric.js',
  });
  assert.ok(implementPrompt.includes(getDesignRubric('implement')));
  assert.equal(implementPrompt.includes(getDesignRubric('review')), false);

  const reviewPrompt = buildReviewStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session,
    implementSummary: 'Created rubric module and tests.',
    targetBranch: 'v2',
  });
  assert.ok(reviewPrompt.includes(getDesignRubric('review')));
  assert.equal(reviewPrompt.includes(getDesignRubric('implement')), false);

  const reviewFixPrompt = buildReviewFixStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session,
    reviewOutput: 'VERDICT: CHANGES_REQUESTED\n- Fix missing edge case.',
  });
  assert.ok(reviewFixPrompt.includes(getDesignRubric('review_fix')));
  assert.equal(reviewFixPrompt.includes(getDesignRubric('plan')), false);
});

test('buildRunnerPrompt wires plan rubric and work pre-commit audit without bloating merge or message actions', () => {
  const planPrompt = buildRunnerPrompt({
    item: sampleItem,
    project: sampleProject,
    session: { id: 's-plan', action: 'plan', user_message: 'Design the solution' },
  });
  assert.ok(planPrompt.includes(getDesignRubric('plan')));
  assert.equal(planPrompt.includes('NEEDS APPROVAL:'), false);
  assert.match(planPrompt, /flow-diff/);
  assert.match(planPrompt, /ui-preview/);

  const workPrPrompt = buildRunnerPrompt({
    item: sampleItem,
    project: sampleProject,
    session: {
      id: 's-work-pr',
      action: 'work',
      metadata: { delivery_policy: 'pr_approval' },
    },
  });
  assert.ok(workPrPrompt.includes(getDesignRubric('implement')));

  const workBranchPrompt = buildRunnerPrompt({
    item: sampleItem,
    project: sampleProject,
    session: {
      id: 's-work-branch',
      action: 'work',
      metadata: { delivery_policy: 'branch_only' },
    },
  });
  assert.ok(workBranchPrompt.includes(getDesignRubric('implement')));

  const mergePrompt = buildRunnerPrompt({
    item: sampleItem,
    project: sampleProject,
    session: { id: 's-merge', action: 'merge', metadata: { source_branch: 'feat/feat-036' } },
  });
  assert.equal(mergePrompt.includes(getDesignRubric('implement')), false);
  assert.equal(mergePrompt.includes(getDesignRubric('plan')), false);
  assert.equal(mergePrompt.includes('flow-diff'), false);

  const msgPrompt = buildRunnerPrompt({
    item: sampleItem,
    project: sampleProject,
    session: { id: 's-msg', action: 'message', user_message: 'Quick question' },
  });
  assert.equal(msgPrompt.includes(getDesignRubric('implement')), false);
  assert.equal(msgPrompt.includes(getDesignRubric('plan')), false);
  assert.equal(msgPrompt.includes('flow-diff'), false);
});

test('buildProjectAgentPrompt embeds compact project_agent design lens and opt-in visual preview conventions for Advisor and Research & Plan', () => {
  const projPrompt = buildProjectAgentPrompt({
    item: { id: 'AGENT-HANDOFF', project: 'handoff', type: 'agent', title: 'Handoff Agent' },
    project: sampleProject,
    session: { id: 's-pa', action: 'message', sandbox: true, user_message: 'Triage backlog' },
  });
  assert.ok(projPrompt.includes(getDesignRubric('project_agent')));
  assert.match(projPrompt, /flow-diff/);
  assert.match(projPrompt, /ui-preview/);

  const projPlanPrompt = buildProjectAgentPrompt({
    item: { id: 'AGENT-HANDOFF', project: 'handoff', type: 'agent', title: 'Handoff Agent' },
    project: sampleProject,
    session: { id: 's-pa-plan', action: 'plan', sandbox: true, user_message: 'Plan feature' },
  });
  assert.ok(projPlanPrompt.includes(getDesignRubric('agent_research_plan')));
  assert.match(projPlanPrompt, /flow-diff/);
  assert.match(projPlanPrompt, /mermaid/);
  assert.match(projPlanPrompt, /ui-preview/);

  const wsPrompt = buildProjectAgentPrompt({
    item: { id: 'AGENT-WORKSPACE', project: 'general', type: 'agent', title: 'Workspace Agent' },
    project: { slug: 'general', name: 'General' },
    session: { id: 's-wa', action: 'work', sandbox: false, user_message: 'Review priorities' },
  });
  assert.ok(wsPrompt.includes(getDesignRubric('project_agent')));
});

test('buildPlanReviewStagePrompt and buildPlanRevisionStagePrompt embed plan_review and plan_revision rubrics', () => {
  const session = { id: 'sess-plan-rev', action: 'plan', user_message: 'Design FEAT-037' };

  const reviewPrompt = buildPlanReviewStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session,
    proposedPlan: '### Proposed Plan\n1. Update src/core/orchestrator.js\n2. Add unit tests.',
  });
  assert.match(reviewPrompt, /Independent Plan Reviewer/);
  assert.match(reviewPrompt, /READ-ONLY/);
  assert.match(reviewPrompt, /VERDICT: APPROVE/);
  assert.match(reviewPrompt, /VERDICT: CHANGES_REQUESTED/);
  assert.match(reviewPrompt, /Update src\/core\/orchestrator\.js/);
  assert.ok(reviewPrompt.includes(getDesignRubric('plan_review')));
  assert.equal(reviewPrompt.includes(getDesignRubric('plan_revision')), false);

  const revisionWithResume = buildPlanRevisionStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session,
    proposedPlan: '### Original Plan\n1. Draft',
    planReviewOutput: 'VERDICT: CHANGES_REQUESTED\n- Missing fallback for reviewer quota errors.',
    resumeChatId: 'planner-session-1',
  });
  assert.match(revisionWithResume, /Plan Reviser/);
  assert.match(revisionWithResume, /READ-ONLY/);
  assert.match(revisionWithResume, /Missing fallback for reviewer quota errors/);
  assert.match(revisionWithResume, /complete, finalized Markdown implementation plan/i);
  assert.equal(revisionWithResume.includes('Original Stage 1 Proposed Plan'), false);
  assert.ok(revisionWithResume.includes(getDesignRubric('plan_revision')));

  const revisionWithoutResume = buildPlanRevisionStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session,
    proposedPlan: '### Original Plan\n1. Draft step',
    planReviewOutput: 'VERDICT: CHANGES_REQUESTED\n- Add parity test.',
    resumeChatId: '',
  });
  assert.match(revisionWithoutResume, /Original Stage 1 Proposed Plan/);
  assert.match(revisionWithoutResume, /1\. Draft step/);
  assert.ok(revisionWithoutResume.includes(getDesignRubric('plan_revision')));
});

test('buildImplementStagePrompt and buildReviewFixStagePrompt stay local-only before Stage 4 Delivery, and new FEAT-040 stage prompts enforce delivery/manual boundaries', () => {
  const sessionPr = {
    id: 'sess-pr',
    action: 'orchestrate',
    metadata: { delivery_policy: 'pr_approval' },
  };
  const sessionBranch = {
    id: 'sess-br',
    action: 'orchestrate',
    metadata: { delivery_policy: 'branch_only' },
  };

  // Stage 1 unified orchestrate Plan prompt is strictly read-only with plan rubric & visual conventions
  const planStage = buildOrchestratePlanStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session: sessionPr,
  });
  assert.match(planStage, /READ-ONLY/);
  assert.match(planStage, /Independent Plan Reviewer/);
  assert.ok(planStage.includes(getDesignRubric('plan')));
  assert.match(planStage, /flow-diff/);
  assert.match(planStage, /ui-preview/);

  // Stage 2 Implement with default hasDeliveryStage=true: local commit only (no git push, gh pr create, or propose-merge)
  const withDelivery = buildImplementStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session: sessionPr,
    planBrief: '### Reviewed Plan\n1. Edit src/core/orchestrator.js',
    hasReviewStage: true,
    hasDeliveryStage: true,
  });
  assert.match(withDelivery, /Stage 1 Reviewed Implementation Plan/);
  assert.match(withDelivery, /Commit your verified changes \*\*locally\*\*/i);
  assert.match(withDelivery, /Do NOT run `git push`, `gh pr create`, or `propose-merge` in this stage/i);
  assert.doesNotMatch(withDelivery, /node .* propose-merge FEAT-036/);

  // Explicit legacy fallback (hasDeliveryStage=false, hasReviewStage=false): Stage 2 submits propose-merge itself
  const withoutDelivery = buildImplementStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session: sessionPr,
    hasReviewStage: false,
    hasDeliveryStage: false,
  });
  assert.match(withoutDelivery, /propose-merge FEAT-036 --branch <your-branch> --target v2/);

  // Review Fix prompt defaults to localOnly=true (no push/PR/propose-merge during Stage 3b)
  const fixLocal = buildReviewFixStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session: sessionPr,
    reviewOutput: 'VERDICT: CHANGES_REQUESTED\n- Fix null guard.',
  });
  assert.match(fixLocal, /Commit your fixes \*\*locally\*\*/i);
  assert.match(fixLocal, /Do NOT run `git push`, `gh pr create`, or `propose-merge`/i);

  // Stage 4 Delivery prompt: pr_approval pushes + opens PR and lets runner submit Merge Card after Readiness Check
  const deliverPr = buildDeliveryStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session: sessionPr,
    sourceBranch: 'feat/feat-036',
    reviewVerdict: 'APPROVE',
  });
  assert.match(deliverPr, /Stage 4 — Delivery/);
  assert.match(deliverPr, /git push -u origin feat\/feat-036/);
  assert.match(deliverPr, /gh pr create --base v2 --head feat\/feat-036/);
  assert.match(deliverPr, /separate standalone commands/i);
  assert.match(deliverPr, /never chain with `&&` when `--body` is multiline/i);
  assert.match(deliverPr, /prefer single-quoted `--body '\.\.\.'`/i);
  assert.match(deliverPr, /avoid `--body-file` or heredocs \(`<<EOF`\)/i);
  assert.match(deliverPr, /PR\/Merge Readiness Check/);
  assert.match(deliverPr, /do NOT call `propose-merge`/i);

  // Stage 4 Delivery prompt: pr_approval with existing PR uses gh pr edit and keeps standalone/quoting guidance
  const deliverPrEdit = buildDeliveryStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session: sessionPr,
    sourceBranch: 'feat/feat-036',
    codePr: 'https://github.com/org/repo/pull/42',
    reviewVerdict: 'APPROVE',
  });
  assert.match(deliverPrEdit, /gh pr edit/);
  assert.match(deliverPrEdit, /separate standalone commands/i);
  assert.match(deliverPrEdit, /prefer single-quoted `--body '\.\.\.'`/i);
  assert.match(deliverPrEdit, /avoid `--body-file` or heredocs \(`<<EOF`\)/i);

  // Stage 4 Delivery prompt: branch_only pushes feature branch + checkpoint, never opens PR or Merge Card
  const deliverBranch = buildDeliveryStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session: sessionBranch,
    sourceBranch: 'feat/feat-036',
    reviewVerdict: 'APPROVE',
  });
  assert.match(deliverBranch, /git push -u origin feat\/feat-036/);
  assert.match(deliverBranch, /do NOT open a Pull Request/i);
  assert.match(deliverBranch, /propose-update FEAT-036 --status in_progress --branch feat\/feat-036/);
  assert.doesNotMatch(deliverBranch, /gh pr create/);
  assert.doesNotMatch(deliverBranch, /gh pr edit/);
  assert.doesNotMatch(deliverBranch, /--body-file/);

  // Quick Work prompt: local feature-branch commit only; explicitly forbids push, PR, and propose-merge
  const quickWork = buildQuickWorkImplementPrompt({
    item: sampleItem,
    project: sampleProject,
    session: { id: 'sess-qw', action: 'work', user_message: 'Quick local fix' },
  });
  assert.match(quickWork, /QUICK WORK \(LOCAL FEATURE-BRANCH COMMIT ONLY — MANUAL DELIVERY\)/);
  assert.match(quickWork, /Do NOT run `git push`, do NOT open a Pull Request/i);
  assert.match(quickWork, /Independent Code Reviewer/);
  assert.ok(quickWork.includes(getDesignRubric('implement')));
  assert.doesNotMatch(quickWork, /node .* propose-merge/);
});

test('truncateHeadTail preserves leading and trailing sections within exact maxChars budget', () => {
  assert.equal(truncateHeadTail('short plan', 100), 'short plan');
  assert.equal(truncateHeadTail('exact', 5), 'exact');
  assert.equal(truncateHeadTail('anything', 0), '');
  assert.equal(truncateHeadTail('small budget fallback text', 12), 'small budget');

  const head = 'HEAD-START: External Research & Citations\n';
  const middle = 'M'.repeat(4000);
  const tail = '\nTAIL-END: Proposed Ticket Breakdown (#1, #2, #3)';
  const combined = `${head}${middle}${tail}`;

  const truncated = truncateHeadTail(combined, 600);
  assert.ok(truncated.length <= 600, `Expected <= 600 chars, got ${truncated.length}`);
  assert.ok(truncated.includes('HEAD-START: External Research & Citations'));
  assert.ok(truncated.includes('TAIL-END: Proposed Ticket Breakdown (#1, #2, #3)'));
  assert.match(truncated, /chars omitted/);
});

test('Agent Plan review & revision prompts audit external citations and preserve trailing Proposed Ticket Breakdown on long plans', () => {
  const agentItem = {
    id: 'AGENT-WORKSPACE',
    project: 'general',
    type: 'agent',
    status: 'todo',
    priority: 'high',
    title: 'Workspace Agent',
    body: '',
  };
  const session = {
    id: 'sess-agent-plan',
    action: 'plan',
    user_message: 'Research state-of-the-art eval frameworks and propose tickets',
  };

  const leadingSection =
    '## 1. External Research & State-of-the-Art Synthesis\n- Paper: RFC 9999 (2026) https://example.org/rfc9999\n';
  const middleHeading = '\n## 3. Options & Trade-offs\n### Option B: Hybrid Streaming Gate\n';
  const trailingSection =
    '\n## 5. Proposed Ticket Breakdown\n1. Ticket #1 (branch_only): Core rubric\n2. Ticket #2 (pr_approval): Integration tests\n';
  const longPlan = `${leadingSection}${'Detailed citation & benchmark analysis line.\n'.repeat(650)}${middleHeading}${'Deep trade-off analysis line.\n'.repeat(800)}${trailingSection}`;
  assert.ok(longPlan.length > 52000);

  // Stage 2: Agent Plan Review (48,000 char head+tail budget + middle heading outline)
  const reviewPrompt = buildPlanReviewStagePrompt({
    item: agentItem,
    project: { slug: 'general', name: 'General' },
    session,
    proposedPlan: longPlan,
    planScope: 'agent',
  });
  assert.match(reviewPrompt, /Audit external research claims, citations/i);
  assert.match(reviewPrompt, /available read-only web search to verify contested external claims/i);
  assert.match(reviewPrompt, /methodology fit/i);
  assert.ok(reviewPrompt.includes(getDesignRubric('agent_plan_review')));
  assert.ok(reviewPrompt.includes('External Research & State-of-the-Art Synthesis'));
  assert.ok(reviewPrompt.includes('https://example.org/rfc9999'));
  assert.ok(reviewPrompt.includes('Full Plan Heading Outline'));
  assert.ok(reviewPrompt.includes('### Option B: Hybrid Streaming Gate'));
  assert.ok(reviewPrompt.includes('Proposed Ticket Breakdown'));
  assert.ok(reviewPrompt.includes('Ticket #2 (pr_approval): Integration tests'));
  assert.match(reviewPrompt, /chars omitted/);

  // Extract plan snippet to confirm 48,000-char cap (G6)
  const reviewStart = reviewPrompt.indexOf('### Stage 1 Research & Plan Proposal\n') + '### Stage 1 Research & Plan Proposal\n'.length;
  const reviewEnd = reviewPrompt.indexOf('\n\n---\n\n### Agent Plan Review Instructions');
  const reviewSnippet = reviewPrompt.slice(reviewStart, reviewEnd);
  assert.ok(reviewSnippet.length <= 48000, `Review snippet ${reviewSnippet.length} exceeded 48000`);
  assert.ok(reviewSnippet.length > 42000, `Review snippet ${reviewSnippet.length} should use raised 48000 budget`);

  // Stage 2b: Agent Plan Revision without resumeChatId (16,000 char head+tail budget)
  const revisionPrompt = buildPlanRevisionStagePrompt({
    item: agentItem,
    project: { slug: 'general', name: 'General' },
    session,
    proposedPlan: longPlan,
    planReviewOutput: 'VERDICT: CHANGES_REQUESTED\n- Verify RFC 9999 date and tighten Ticket #2 scope.',
    resumeChatId: '',
    planScope: 'agent',
  });
  assert.match(revisionPrompt, /Preserve and strengthen verified external citations/i);
  assert.match(revisionPrompt, /removing or replacing any stale, inaccurate, or unverified citations/i);
  assert.ok(revisionPrompt.includes('External Research & State-of-the-Art Synthesis'));
  assert.ok(revisionPrompt.includes('Proposed Ticket Breakdown'));
  assert.ok(revisionPrompt.includes('Ticket #2 (pr_approval): Integration tests'));
  assert.match(revisionPrompt, /chars omitted/);

  const revStart = revisionPrompt.indexOf('### Original Stage 1 Proposed Plan\n') + '### Original Stage 1 Proposed Plan\n'.length;
  const revEnd = revisionPrompt.indexOf('\n\n---\n\n### Revision Instructions');
  const revSnippet = revisionPrompt.slice(revStart, revEnd);
  assert.ok(revSnippet.length <= 16000, `Revision snippet ${revSnippet.length} exceeded 16000`);
  assert.ok(revSnippet.length > 12000, `Revision snippet ${revSnippet.length} should use raised 16000 budget`);
});

test('FEAT-048: Scoped Two-Level Planning embeds Macro-to-Micro handoff, targeted external verification, and hasExistingPlan skip semantics', () => {
  const macroTicket = {
    ...sampleItem,
    id: 'FEAT-048',
    title: 'Scoped Two-Level Planning',
    body: 'Approved Research & Plan Spec: Update rubrics and prompts for two-level planning. Acceptance Criteria: npm test passes.',
  };

  // 1. hasExistingPlan() does NOT falsely skip Stage 1 on macro spec prose without finalized plan headings
  assert.equal(hasExistingPlan(macroTicket.body, []), false);
  assert.equal(
    hasExistingPlan(macroTicket.body, [{ kind: 'text', content: 'Approved macro baseline context.' }]),
    false
  );
  assert.equal(hasExistingPlan('### Implementation Plan\n1. Edit file', []), true);
  assert.equal(hasExistingPlan('#### Proposed Plan\n1. Step', []), true);
  assert.equal(hasExistingPlan('## Approved Architecture Plan\n1. Step', []), true);
  assert.equal(hasExistingPlan(macroTicket.body, [{ kind: 'plan', content: 'Finalized plan' }]), true);

  // 2. Stage 1 orchestrate plan prompt includes Macro-to-Micro baseline + targeted external verification
  const orchestratePlan = buildOrchestratePlanStagePrompt({
    item: macroTicket,
    project: sampleProject,
    session: { id: 'sess-f48-plan', action: 'orchestrate', user_message: 'Plan FEAT-048' },
  });
  assert.match(orchestratePlan, /Macro-to-Micro Baseline/i);
  assert.match(orchestratePlan, /parent Agent Research & Plan/i);
  assert.match(orchestratePlan, /live branch state/i);
  assert.match(orchestratePlan, /zero-call by default/i);
  assert.match(orchestratePlan, /pull-on-ambiguity.*Inter-Agent Bus/i);
  assert.match(orchestratePlan, /Targeted External Verification/i);
  assert.match(orchestratePlan, /read-only web search/i);
  assert.match(orchestratePlan, /skip for Tier 1/i);
  assert.match(orchestratePlan, /never fabricate URLs/i);
  assert.equal(orchestratePlan.includes('NEEDS APPROVAL:'), false);

  // 3. Native orchestrator prompt Stage 1 non-skipped branch includes Macro-to-Micro baseline
  const nativeOrch = buildOrchestratorPrompt({
    item: macroTicket,
    project: sampleProject,
    session: { id: 'sess-f48-native', action: 'orchestrate', user_message: 'Orchestrate FEAT-048' },
    recentMessages: [],
  });
  assert.match(nativeOrch, /parent Agent Research & Plan/i);
  assert.match(nativeOrch, /zero-call by default/i);
  assert.match(nativeOrch, /Inter-Agent Bus/i);
  assert.match(nativeOrch, /read-only web search/i);

  // 4. Ticket action=plan runner prompt includes Macro-to-Micro baseline + targeted external verification without NEEDS APPROVAL
  const runnerPlan = buildRunnerPrompt({
    item: macroTicket,
    project: sampleProject,
    session: { id: 'sess-f48-rplan', action: 'plan', user_message: 'Draft plan' },
  });
  assert.match(runnerPlan, /Macro-to-Micro Baseline/i);
  assert.match(runnerPlan, /parent Agent Research & Plan/i);
  assert.match(runnerPlan, /live branch code/i);
  assert.match(runnerPlan, /zero-call by default/i);
  assert.match(runnerPlan, /pull-on-ambiguity.*Inter-Agent Bus/i);
  assert.match(runnerPlan, /Targeted External Verification/i);
  assert.match(runnerPlan, /read-only web search/i);
  assert.match(runnerPlan, /skip for Tier 1/i);
  assert.equal(runnerPlan.includes('NEEDS APPROVAL:'), false);

  // 5. Ticket-scope Stage 1b/2 Plan Review checks live branch alignment + contested external claims/URLs
  const ticketPlanReview = buildPlanReviewStagePrompt({
    item: macroTicket,
    project: sampleProject,
    session: { id: 'sess-f48-rev', action: 'plan', user_message: 'Review plan' },
    proposedPlan: '### Proposed Plan\n1. Update src/core/design-rubric.js',
    planScope: 'ticket',
  });
  assert.match(ticketPlanReview, /live branch codebase/i);
  assert.match(ticketPlanReview, /parent Agent Research & Plan baseline/i);
  assert.match(ticketPlanReview, /contested external API\/protocol\/RFC\/library claims or URLs/i);
  assert.match(ticketPlanReview, /read-only web search/i);
  assert.match(ticketPlanReview, /unavailability disclosures/i);

  // 6. Project/Workspace Agent prompts & Create Tickets from Plan helper clarify two-level ownership & hasExistingPlan() guard
  const agentAdvisor = buildProjectAgentPrompt({
    item: { id: 'AGENT-HANDOFF', project: 'handoff', type: 'agent', title: 'Handoff Agent' },
    project: sampleProject,
    session: { id: 's-pa-adv', action: 'message', sandbox: true, user_message: 'Check workflow' },
  });
  assert.match(agentAdvisor, /Two-Level Planning/i);
  assert.match(agentAdvisor, /hasExistingPlan\(\)/);
  assert.match(agentAdvisor, /### Implementation Plan/);

  const agentPlan = buildProjectAgentPrompt({
    item: { id: 'AGENT-HANDOFF', project: 'handoff', type: 'agent', title: 'Handoff Agent' },
    project: sampleProject,
    session: { id: 's-pa-rp', action: 'plan', sandbox: true, user_message: 'Plan epic' },
  });
  assert.match(agentPlan, /macro architecture and ticket decomposition/i);
  assert.match(agentPlan, /file-exact micro planning grounded in live branch state/i);
  assert.match(agentPlan, /hasExistingPlan\(\)/);

  const createTicketsPrompt = buildCreateTicketsFromPlanPrompt({
    title: 'Two-Level Planning Architecture',
    itemId: 'AGENT-HANDOFF',
    note: 'Start with ticket 1',
  });
  assert.match(createTicketsPrompt, /propose-create --from-item AGENT-HANDOFF/);
  assert.match(createTicketsPrompt, /Macro-to-Micro baseline/i);
  assert.match(createTicketsPrompt, /zero-call by default/i);
  assert.match(createTicketsPrompt, /### Implementation Plan/);
  assert.match(createTicketsPrompt, /hasExistingPlan\(\)/);
  assert.match(createTicketsPrompt, /User note: Start with ticket 1/);
});

test('BUG-024: normalizeOrchestrationConfig preserves allowUnreviewedPlan, G3 uses >=12000 char head/tail findings budget, and G6 keeps 35k plans intact', () => {
  // 1. allowUnreviewedPlan normalization
  assert.equal(normalizeOrchestrationConfig({}).allowUnreviewedPlan, false);
  assert.equal(normalizeOrchestrationConfig({ allowUnreviewedPlan: true }).allowUnreviewedPlan, true);
  assert.equal(normalizeOrchestrationConfig({ allow_unreviewed_plan: true }).allowUnreviewedPlan, true);
  assert.equal(normalizeOrchestrationConfig({ allow_unreviewed_plan: 'true' }).allowUnreviewedPlan, true);
  assert.equal(normalizeOrchestrationConfig({ allowUnreviewedPlan: 'false' }).allowUnreviewedPlan, false);

  // 2. G3: Findings > 4,000 chars (up to 12,000 chars) reach both plan reviser and code fix prompts intact,
  //    and > 12,000 chars preserve both leading and trailing blocking findings via head/tail truncation
  const midFindings = `VERDICT: CHANGES_REQUESTED\n- Leading blocking item #1\n${'x'.repeat(8500)}\n- Trailing blocking item #99 (must not be clipped at 4000 chars)`;
  assert.ok(midFindings.length > 8500 && midFindings.length < 12000);

  const ticketRevMid = buildPlanRevisionStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session: { id: 's-g3-t', action: 'plan' },
    planReviewOutput: midFindings,
    planScope: 'ticket',
  });
  assert.ok(ticketRevMid.includes('Leading blocking item #1'));
  assert.ok(ticketRevMid.includes('Trailing blocking item #99'));

  const agentRevMid = buildPlanRevisionStagePrompt({
    item: { ...sampleItem, id: 'AGENT-HANDOFF', type: 'agent' },
    project: sampleProject,
    session: { id: 's-g3-a', action: 'plan' },
    planReviewOutput: midFindings,
    planScope: 'agent',
  });
  assert.ok(agentRevMid.includes('Leading blocking item #1'));
  assert.ok(agentRevMid.includes('Trailing blocking item #99'));

  const codeFixMid = buildReviewFixStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session: { id: 's-g3-c', action: 'orchestrate' },
    reviewOutput: midFindings,
  });
  assert.ok(codeFixMid.includes('Leading blocking item #1'));
  assert.ok(codeFixMid.includes('Trailing blocking item #99'));

  const hugeFindings = `VERDICT: CHANGES_REQUESTED\n- FIRST_BLOCKER\n${'z'.repeat(16000)}\n- LAST_BLOCKER_TAIL`;
  const ticketRevHuge = buildPlanRevisionStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session: { id: 's-g3-th', action: 'plan' },
    planReviewOutput: hugeFindings,
    planScope: 'ticket',
  });
  assert.ok(ticketRevHuge.includes('FIRST_BLOCKER'));
  assert.ok(ticketRevHuge.includes('LAST_BLOCKER_TAIL'));
  assert.match(ticketRevHuge, /chars omitted/);

  const codeFixHuge = buildReviewFixStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session: { id: 's-g3-ch', action: 'orchestrate' },
    reviewOutput: hugeFindings,
  });
  assert.ok(codeFixHuge.includes('FIRST_BLOCKER'));
  assert.ok(codeFixHuge.includes('LAST_BLOCKER_TAIL'));
  assert.match(codeFixHuge, /chars omitted/);

  // 3. G6: 35,000-char plan passes completely intact without mid-plan truncation
  const plan35k = `## 0. Intent\n${'Middle plan content line.\n'.repeat(1300)}## 5. Ticket Breakdown\n- Final ticket`;
  assert.ok(plan35k.length > 30000 && plan35k.length < 48000);
  const prompt35k = buildPlanReviewStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session: { id: 's-g6-35k', action: 'plan' },
    proposedPlan: plan35k,
    planScope: 'ticket',
  });
  assert.ok(prompt35k.includes(plan35k));
  assert.doesNotMatch(prompt35k, /chars omitted/);
});

test('FEAT-112: vertical-slice prompts, hasApprovedAgentBrief, strict hasExistingPlan, shouldSkipTicketPlanStage, and native profile handling', () => {
  // 1. Re-export identity between plan-contract.js and orchestrator.js
  assert.equal(hasApprovedAgentBrief, planContractHasApprovedAgentBrief);

  // 2. buildCreateTicketsFromPlanPrompt & buildProjectAgentPrompt enforce vertical-slice + Brief/acceptance carry-forward while banning finalized plan headings
  const createTickets = buildCreateTicketsFromPlanPrompt({
    title: 'Planning Pipeline',
    itemId: 'AGENT-HANDOFF',
    note: 'Keep slices tiny',
  });
  assert.match(createTickets, /small vertical-slice tickets/i);
  assert.match(createTickets, /Brief \/ Macro Baseline/i);
  assert.match(createTickets, /```acceptance```/);
  assert.match(createTickets, /verbatim/i);
  assert.match(createTickets, /Do NOT add `### Implementation Plan`, `### Proposed Plan`, or `### Approved Architecture Plan`/);
  assert.match(createTickets, /hasExistingPlan\(\)/);

  const agentPlanPrompt = buildProjectAgentPrompt({
    item: { id: 'AGENT-HANDOFF', project: 'handoff', type: 'agent', title: 'Handoff Agent' },
    project: sampleProject,
    session: { id: 's-f112-agent', action: 'plan', sandbox: true, user_message: 'Plan feature' },
  });
  assert.match(agentPlanPrompt, /small vertical slice/i);
  assert.match(agentPlanPrompt, /```acceptance```/);

  // 3. NEEDS SPLIT: stop-signal guidance without leaking NEEDS APPROVAL: into standalone plan prompts
  const stage1PlanPrompt = buildOrchestratePlanStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session: { id: 's-f112-p1', action: 'orchestrate', user_message: 'Plan FEAT-112' },
  });
  assert.match(stage1PlanPrompt, /NEEDS SPLIT:/);
  assert.equal(stage1PlanPrompt.includes('NEEDS APPROVAL:'), false);

  const standaloneRunnerPlan = buildRunnerPrompt({
    item: sampleItem,
    project: sampleProject,
    session: { id: 's-f112-rp', action: 'plan', user_message: 'Plan FEAT-112' },
  });
  assert.match(standaloneRunnerPlan, /NEEDS SPLIT:/);
  assert.equal(standaloneRunnerPlan.includes('NEEDS APPROVAL:'), false);

  const implPrompt = buildImplementStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session: { id: 's-f112-impl', action: 'orchestrate' },
  });
  assert.match(implPrompt, /NEEDS SPLIT:/);

  const qwPrompt = buildQuickWorkImplementPrompt({
    item: sampleItem,
    project: sampleProject,
    session: { id: 's-f112-qw', action: 'work' },
  });
  assert.match(qwPrompt, /NEEDS SPLIT:/);

  // 4. hasApprovedAgentBrief() matches Brief/Macro Baseline + closed non-empty fenced acceptance block (LF/CRLF, ``` or ~~~)
  const validBriefBacktick = [
    '## Macro Baseline & Approved Decisions',
    '- Small vertical slice.',
    '',
    '```acceptance',
    'test: unit tests pass',
    'cmd: syntax-check',
    '```',
  ].join('\n');
  assert.equal(hasApprovedAgentBrief(validBriefBacktick), true);
  // Critical invariant: hasExistingPlan() MUST remain strictly false for Brief + acceptance bodies
  assert.equal(hasExistingPlan(validBriefBacktick, []), false);

  const validBriefTildeCrlf =
    '## 0. Intent & Interaction Brief\r\nWorkflow notes.\r\n\r\n~~~acceptance\r\ntest: crlf works\r\n~~~\r\n';
  assert.equal(hasApprovedAgentBrief(validBriefTildeCrlf), true);
  assert.equal(hasExistingPlan(validBriefTildeCrlf, []), false);

  assert.equal(
    hasApprovedAgentBrief('### Approved Agent Brief\nNotes\n```acceptance\ntest: ok\n```'),
    true
  );
  assert.equal(
    hasApprovedAgentBrief('## Brief & Macro Baseline\nNotes\n```acceptance\ntest: ok\n```'),
    true
  );

  // Negative cases for hasApprovedAgentBrief()
  assert.equal(hasApprovedAgentBrief(''), false);
  assert.equal(hasApprovedAgentBrief('## Macro Baseline\nNo acceptance fence.'), false);
  assert.equal(hasApprovedAgentBrief('```acceptance\ntest: no brief heading\n```'), false);
  assert.equal(hasApprovedAgentBrief('## Macro Baseline\n```acceptance\n   \n```'), false); // empty acceptance fence
  assert.equal(hasApprovedAgentBrief('## Macro Baseline\n```acceptance\ntest: unclosed'), false); // unclosed fence
  assert.equal(
    hasApprovedAgentBrief('```md\n## Macro Baseline\n```\n```acceptance\ntest: fenced heading\n```'),
    false
  ); // brief heading inside fence
  assert.equal(
    hasApprovedAgentBrief('## Macro Baseline\n````md\n```acceptance\ntest: nested\n```\n````'),
    false
  ); // acceptance inside outer 4-backtick fence

  // 5. normalizeOrchestrationConfig preserves pipelineProfile and folds stages.plan into stages.explore
  const normDefault = normalizeOrchestrationConfig({});
  assert.equal(normDefault.pipelineProfile, 'standard');

  const normPlanFold = normalizeOrchestrationConfig({
    pipeline_profile: 'thorough',
    stages: {
      explore: { enabled: true, harness: 'codex', model: 'm1', force: false },
      plan: { force: true, model: 'm2' },
    },
  });
  assert.equal(normPlanFold.pipelineProfile, 'thorough');
  assert.equal(normPlanFold.stages.explore.force, true);
  assert.equal(normPlanFold.stages.explore.harness, 'codex');
  assert.equal(normPlanFold.stages.explore.model, 'm2');

  // Validation helpers
  assert.deepEqual(VALID_PIPELINE_PROFILES, ['fast', 'standard', 'thorough']);
  assert.deepEqual(parsePipelineProfileInput(undefined), { ok: true, value: '' });
  assert.deepEqual(parsePipelineProfileInput(''), { ok: true, value: '' });
  assert.deepEqual(parsePipelineProfileInput('  FAST '), { ok: true, value: 'fast' });
  assert.equal(parsePipelineProfileInput('auto').ok, false);
  assert.equal(parsePipelineProfileInput(42).ok, false);
  assert.equal(validatePipelineProfileCandidates('fast', 'bogus').ok, false);
  assert.deepEqual(validatePipelineProfileCandidates('', 'thorough'), {
    ok: true,
    value: 'thorough',
  });

  // 6. shouldSkipTicketPlanStage covers fast / standard / thorough / forcePlan
  assert.equal(shouldSkipTicketPlanStage({ profile: 'fast', body: 'Standalone ticket' }).skip, true);
  assert.equal(
    shouldSkipTicketPlanStage({ profile: 'fast', body: 'Standalone ticket', forcePlan: true }).skip,
    false
  );
  assert.equal(
    shouldSkipTicketPlanStage({ profile: 'standard', body: 'Standalone ticket without brief' }).skip,
    false
  );
  const stdBriefSkip = shouldSkipTicketPlanStage({
    profile: 'standard',
    body: validBriefBacktick,
  });
  assert.equal(stdBriefSkip.skip, true);
  assert.match(stdBriefSkip.reason, /Approved Agent Brief/i);

  const stdPlanSkip = shouldSkipTicketPlanStage({
    profile: 'standard',
    body: '### Implementation Plan\n1. Step',
  });
  assert.equal(stdPlanSkip.skip, true);
  assert.match(stdPlanSkip.reason, /Existing approved plan/i);

  assert.equal(
    shouldSkipTicketPlanStage({
      profile: 'thorough',
      body: validBriefBacktick,
      recentMessages: [{ kind: 'plan', content: '### Proposed Plan\n1. Step' }],
    }).skip,
    false
  );

  // 7. Native buildOrchestratorPrompt respects fast / standard / thorough profiles
  const nativeFastStandalone = buildOrchestratorPrompt({
    item: sampleItem,
    project: sampleProject,
    session: { id: 's-nat-fast', action: 'orchestrate', metadata: { pipeline_profile: 'fast' } },
    recentMessages: [],
  });
  assert.match(nativeFastStandalone, /SKIP REDUNDANT PLANNING/);
  assert.match(nativeFastStandalone, /NEEDS SPLIT:/);

  const nativeStdBrief = buildOrchestratorPrompt({
    item: { ...sampleItem, body: validBriefBacktick },
    project: sampleProject,
    session: { id: 's-nat-std-brief', action: 'orchestrate', metadata: { pipeline_profile: 'standard' } },
    recentMessages: [],
  });
  assert.match(nativeStdBrief, /SKIP REDUNDANT PLANNING/);

  const nativeThoroughBrief = buildOrchestratorPrompt({
    item: { ...sampleItem, body: validBriefBacktick },
    project: sampleProject,
    session: { id: 's-nat-thor', action: 'orchestrate', metadata: { pipeline_profile: 'thorough' } },
    recentMessages: [{ kind: 'plan', content: '### Proposed Plan\n1. Done' }],
  });
  assert.doesNotMatch(nativeThoroughBrief, /SKIP REDUNDANT PLANNING/);
  assert.match(nativeThoroughBrief, /Independent Plan Reviewer/);
});

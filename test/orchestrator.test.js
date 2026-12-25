import test from 'node:test';
import assert from 'node:assert/strict';
import {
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
} from '../src/core/orchestrator.js';
import { buildRunnerPrompt } from '../src/core/runner.js';
import { buildProjectAgentPrompt } from '../src/core/project-agent.js';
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

  const msgPrompt = buildRunnerPrompt({
    item: sampleItem,
    project: sampleProject,
    session: { id: 's-msg', action: 'message', user_message: 'Quick question' },
  });
  assert.equal(msgPrompt.includes(getDesignRubric('implement')), false);
  assert.equal(msgPrompt.includes(getDesignRubric('plan')), false);
});

test('buildProjectAgentPrompt embeds compact project_agent design lens for project and workspace agents', () => {
  const projPrompt = buildProjectAgentPrompt({
    item: { id: 'AGENT-HANDOFF', project: 'handoff', type: 'agent', title: 'Handoff Agent' },
    project: sampleProject,
    session: { id: 's-pa', action: 'message', sandbox: true, user_message: 'Triage backlog' },
  });
  assert.ok(projPrompt.includes(getDesignRubric('project_agent')));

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

  // Stage 1 unified orchestrate Plan prompt is strictly read-only with plan rubric
  const planStage = buildOrchestratePlanStagePrompt({
    item: sampleItem,
    project: sampleProject,
    session: sessionPr,
  });
  assert.match(planStage, /READ-ONLY/);
  assert.match(planStage, /Independent Plan Reviewer/);
  assert.ok(planStage.includes(getDesignRubric('plan')));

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
  assert.match(deliverPr, /PR\/Merge Readiness Check/);
  assert.match(deliverPr, /do NOT call `propose-merge`/i);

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

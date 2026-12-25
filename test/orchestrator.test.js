import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildOrchestratorPrompt,
  buildExploreStagePrompt,
  buildImplementStagePrompt,
  buildReviewStagePrompt,
  buildReviewFixStagePrompt,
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

test('native buildOrchestratorPrompt embeds stage-tailored rubrics and skips explore rubric when plan exists', () => {
  const freshPrompt = buildOrchestratorPrompt({
    item: sampleItem,
    project: sampleProject,
    session: { id: 'sess-fresh', action: 'orchestrate', user_message: 'Implement FEAT-036' },
    recentMessages: [],
  });

  assert.ok(freshPrompt.includes(getDesignRubric('explore')), 'fresh native orchestrator includes explore rubric');
  assert.ok(freshPrompt.includes(getDesignRubric('implement')), 'fresh native orchestrator includes implement rubric');
  assert.ok(freshPrompt.includes(getDesignRubric('review')), 'fresh native orchestrator includes review rubric');
  assert.ok(freshPrompt.includes(getDesignRubric('review_fix')), 'fresh native orchestrator includes review_fix rubric');

  const plannedPrompt = buildOrchestratorPrompt({
    item: sampleItem,
    project: sampleProject,
    session: { id: 'sess-planned', action: 'orchestrate', user_message: 'Implement approved plan' },
    recentMessages: [{ kind: 'plan', content: '### Proposed Plan\n1. Step one' }],
  });

  assert.match(plannedPrompt, /SKIP REDUNDANT EXPLORATION/);
  assert.equal(
    plannedPrompt.includes(getDesignRubric('explore')),
    false,
    'planned native orchestrator omits explore rubric when skipping Stage 1'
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

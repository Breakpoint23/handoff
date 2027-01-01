import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOOL_ROOT } from '../src/core/config.js';
import {
  DESIGN_RUBRIC_STAGES,
  DESIGN_RUBRIC_BLOCKS,
  hasDesignRubricStage,
  getDesignRubric,
} from '../src/core/design-rubric.js';
import { createDefaultHarnessRegistry } from '../src/core/harnesses/index.js';
import { syncHarnessSkills } from '../src/core/harnesses/skill-sync.js';

const EXPECTED_STAGES = [
  'plan',
  'explore',
  'implement',
  'review',
  'review_fix',
  'plan_review',
  'agent_research_plan',
  'agent_plan_review',
  'plan_revision',
  'project_agent',
  'product_ux',
];

function estimateTokens(text) {
  // Approximate BPE token count conservatively (~4 chars/token)
  return Math.ceil(String(text || '').length / 4);
}

test('design-rubric exports all 11 concise, sandbox-safe stage blocks', () => {
  assert.deepEqual([...DESIGN_RUBRIC_STAGES], EXPECTED_STAGES);

  for (const stage of EXPECTED_STAGES) {
    assert.equal(hasDesignRubricStage(stage), true);
    assert.equal(hasDesignRubricStage(` ${stage.toUpperCase()} `), true);

    const block = getDesignRubric(stage);
    assert.equal(block, DESIGN_RUBRIC_BLOCKS[stage]);
    assert.ok(block.length > 100, `${stage} rubric should not be empty`);

    // Concise token budget (~150-250 tokens; project_agent compact cue even smaller)
    const approxTokens = estimateTokens(block);
    const maxTokens = stage === 'project_agent' ? 160 : 270;
    const minTokens = stage === 'project_agent' ? 75 : 120;
    assert.ok(
      approxTokens >= minTokens && approxTokens <= maxTokens,
      `${stage} rubric approx tokens (${approxTokens}) should be within [${minTokens}, ${maxTokens}]`
    );

    // Sandbox safety: zero host filesystem paths or external SKILL.md read dependencies
    assert.doesNotMatch(block, /\/home\/|skills\/solution-design|SKILL\.md/i);
  }

  // Safe fallback on unknown or empty stage keys
  assert.equal(hasDesignRubricStage('unknown_stage'), false);
  assert.equal(hasDesignRubricStage(''), false);
  assert.equal(hasDesignRubricStage(null), false);
  assert.equal(getDesignRubric('unknown_stage'), '');
  assert.equal(getDesignRubric(''), '');
  assert.equal(getDesignRubric(undefined), '');
});

test('plan and plan_revision rubrics include complexity tiers, 6-point lens, and non-mutating empirical probe guardrails', () => {
  const plan = getDesignRubric('plan');
  assert.match(plan, /Tier 1/i);
  assert.match(plan, /Tier 2/i);
  assert.match(plan, /Tier 3/i);
  assert.match(plan, /reuse/i);
  assert.match(plan, /invariants/i);
  assert.match(plan, /O\(n\^2\)|N\+1/i);
  assert.match(plan, /AGENTS\.md/);
  assert.match(plan, /YAGNI/i);
  assert.match(plan, /Failure modes/i);
  // Empirical probe guardrails
  assert.match(plan, /non-mutating/i);
  assert.match(plan, /synthetic data/i);
  assert.match(plan, /git status/i);
  assert.match(plan, /never mutate/i);
  assert.match(plan, /never install/i);
  assert.match(plan, /options table/i);
  // Targeted opt-in external doc/API/RFC verification (FEAT-048)
  assert.match(plan, /External Docs/i);
  assert.match(plan, /Tier 2\/3.*APIs\/protocols\/RFCs\/libs/i);
  assert.match(plan, /read-only web search/i);
  assert.match(plan, /skip Tier 1/i);
  assert.match(plan, /unavailable/i);
  assert.match(plan, /never fabricate URLs/i);
  // Opt-in visual planning conventions
  assert.match(plan, /flow-diff/);
  assert.match(plan, /mermaid/);
  assert.match(plan, /ui-preview/);
  assert.match(plan, /omit for trivial Tier 1/i);
  // Must not trigger NEEDS APPROVAL marker in plan prompts
  assert.equal(plan.includes('NEEDS APPROVAL:'), false);

  const planRev = getDesignRubric('plan_revision');
  assert.match(planRev, /non-mutating/i);
  assert.match(planRev, /git status/i);
  assert.match(planRev, /options table/i);
  assert.match(planRev, /false-positive/i);
});

test('review, plan_review, and review_fix rubrics enforce two-bucket objectivity and false-positive pushback', () => {
  const review = getDesignRubric('review');
  assert.match(review, /Blocking.*CHANGES_REQUESTED/i);
  assert.match(review, /Non-blocking.*APPROVE/i);
  assert.match(review, /O\(n\^2\)/);
  assert.match(review, /N\+1/);
  assert.match(review, /hand-rolled crypto/i);
  assert.match(review, /God-file bloat/i);
  assert.match(review, /parity/i);
  assert.match(review, /micro-optimizations/i);
  assert.match(review, /style nits/i);

  const planReview = getDesignRubric('plan_review');
  assert.match(planReview, /Blocking.*CHANGES_REQUESTED/i);
  assert.match(planReview, /Non-blocking.*APPROVE/i);
  assert.match(planReview, /empirical probe/i);
  assert.match(planReview, /external API\/doc\/RFC citations or URLs/i);
  assert.match(planReview, /read-only web search/i);
  assert.match(planReview, /unavailability disclosure/i);
  assert.match(planReview, /Product\/UX gaps/i);
  assert.match(planReview, /operational I\/O/i);
  assert.match(planReview, /unasked product assumptions/i);
  assert.match(planReview, /user-vision drift/i);
  assert.match(planReview, /Decision Ledger/i);
  assert.match(planReview, /internal-only/i);
  assert.equal(planReview.includes('NEEDS APPROVAL:'), false);

  const agentResearchPlan = getDesignRubric('agent_research_plan');
  assert.match(agentResearchPlan, /External Research & Solution Design Rubric/);
  assert.match(agentResearchPlan, /papers/i);
  assert.match(agentResearchPlan, /RFCs|specs/i);
  assert.match(agentResearchPlan, /official docs/i);
  assert.match(agentResearchPlan, /benchmarks/i);
  assert.match(agentResearchPlan, /dates.*versions.*URLs/i);
  assert.match(agentResearchPlan, /unavailable/i);
  assert.match(agentResearchPlan, /never fabricate/i);
  assert.match(agentResearchPlan, /Tier 1/i);
  assert.match(agentResearchPlan, /Tier 2/i);
  assert.match(agentResearchPlan, /Tier 3/i);
  assert.match(agentResearchPlan, /Reuse/i);
  assert.match(agentResearchPlan, /invariants/i);
  assert.match(agentResearchPlan, /O\(n\^2\)|N\+1/i);
  assert.match(agentResearchPlan, /AGENTS\.md/);
  assert.match(agentResearchPlan, /YAGNI/i);
  assert.match(agentResearchPlan, /failure modes/i);
  assert.match(agentResearchPlan, /non-mutating empirical probes/i);
  assert.match(agentResearchPlan, /flow-diff/);
  assert.match(agentResearchPlan, /mermaid/);
  assert.match(agentResearchPlan, /ui-preview/);
  assert.equal(agentResearchPlan.includes('NEEDS APPROVAL:'), false);

  const projectAgent = getDesignRubric('project_agent');
  assert.match(projectAgent, /flow-diff/);
  assert.match(projectAgent, /mermaid/);
  assert.match(projectAgent, /ui-preview/);
  assert.match(projectAgent, /omit for trivial Tier 1/i);
  assert.match(projectAgent, /downstream callers and validators/i);
  assert.match(projectAgent, /security, parser, or schema/i);
  assert.match(projectAgent, /Research & Plan/i);
  assert.equal(projectAgent.includes('NEEDS APPROVAL:'), false);

  const agentPlanReview = getDesignRubric('agent_plan_review');
  assert.match(agentPlanReview, /Blocking.*CHANGES_REQUESTED/i);
  assert.match(agentPlanReview, /Non-blocking.*APPROVE/i);
  assert.match(agentPlanReview, /external citations/i);
  assert.match(agentPlanReview, /versions\/recency|recency/i);
  assert.match(agentPlanReview, /methodology fit/i);
  assert.match(agentPlanReview, /cross-repo/i);
  assert.match(agentPlanReview, /ticket boundaries/i);
  assert.match(agentPlanReview, /branch_only/i);
  assert.match(agentPlanReview, /pr_approval/i);
  assert.match(agentPlanReview, /AGENTS\.md/);
  assert.match(agentPlanReview, /YAGNI/i);
  assert.match(agentPlanReview, /empirical probe/i);
  assert.match(agentPlanReview, /Product\/UX gaps/i);
  assert.match(agentPlanReview, /Section 0/i);
  assert.match(agentPlanReview, /operational I\/O/i);
  assert.match(agentPlanReview, /unasked product assumptions/i);
  assert.match(agentPlanReview, /user-vision drift/i);
  assert.match(agentPlanReview, /Decision Ledger/i);
  assert.match(agentPlanReview, /internal-only/i);
  assert.equal(agentPlanReview.includes('NEEDS APPROVAL:'), false);

  const productUx = getDesignRubric('product_ux');
  assert.match(productUx, /Product & UX Clarity Rubric/);
  assert.match(productUx, /Workflow & Trigger/i);
  assert.match(productUx, /Operational I\/O/i);
  assert.match(productUx, /empty, loading, active, and error\/fallback/i);
  assert.match(productUx, /User Vision Fidelity/i);
  assert.match(productUx, /Decision Ledger/i);
  assert.match(productUx, /USER-DECIDED/);
  assert.match(productUx, /AGENT-PROPOSED/);
  assert.match(productUx, /UNRESOLVED-DEFAULTED/);
  assert.match(productUx, /Internal-Only Opt-Out/i);
  assert.equal(productUx.includes('NEEDS APPROVAL:'), false);

  const reviewFix = getDesignRubric('review_fix');
  assert.match(reviewFix, /False-positive pushback/i);
  assert.match(reviewFix, /file\/line evidence/i);
  assert.match(reviewFix, /AGENTS\.md/);
});

test('standalone skills/solution-design/SKILL.md exists and is NOT globally synced by skill-sync.js', async () => {
  const skillPath = path.join(TOOL_ROOT, 'skills', 'solution-design', 'SKILL.md');
  assert.equal(fs.existsSync(skillPath), true, 'skills/solution-design/SKILL.md must exist');

  const content = fs.readFileSync(skillPath, 'utf8');
  assert.match(content, /^---\s*\nname:\s*solution-design\b/);
  assert.match(content, /Tier 1/i);
  assert.match(content, /Tier 2/i);
  assert.match(content, /Tier 3/i);
  assert.match(content, /Codebase Reuse First/i);
  assert.match(content, /Data Structures & State Invariants/i);
  assert.match(content, /Algorithms, Complexity & I\/O/i);
  assert.match(content, /AGENTS\.md/);
  assert.match(content, /YAGNI/i);
  assert.match(content, /Failure Modes & Testability/i);
  assert.match(content, /Empirical Plan Probes/i);
  assert.match(content, /CHANGES_REQUESTED/);
  assert.match(content, /APPROVE/);

  // Verify syncHarnessSkills does NOT bleed solution-design into ~/.gemini, ~/.claude, ~/.codex, or ~/.config/opencode
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-skill-isolation-'));
  try {
    const registry = createDefaultHarnessRegistry();
    const res = await syncHarnessSkills({
      registry,
      homeDir: tmpHome,
      includeAll: true,
      execFn: async () => ({ ok: false, code: 127, stdout: '', stderr: '' }),
    });
    assert.ok(res.installed.length > 0);
    for (const entry of res.installed) {
      assert.doesNotMatch(entry.path, /solution-design/i);
    }

    const walk = (dir) => {
      const found = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) found.push(...walk(full));
        else found.push(full);
      }
      return found;
    };
    const allSyncedFiles = walk(tmpHome);
    assert.equal(
      allSyncedFiles.some((p) => p.includes('solution-design')),
      false,
      'solution-design must never be globally synced into harness home directories'
    );
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

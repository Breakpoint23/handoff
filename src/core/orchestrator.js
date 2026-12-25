import path from 'node:path';
import { TOOL_ROOT } from './config.js';
import {
  DEFAULT_DELIVERY_POLICY,
  normalizeDeliveryPolicy,
  normalizeBatchItems,
} from './markdown.js';
import { normalizeHarnessId } from './harnesses/base.js';
import { getDesignRubric } from './design-rubric.js';

export const DEFAULT_ORCHESTRATION_CONFIG = {
  engine: 'runner',
  maxReviewCycles: 1,
  stages: {
    explore: { enabled: true, harness: '', model: '' },
    implement: { enabled: true, harness: '', model: '' },
    review: { enabled: true, harness: '', model: '' },
  },
};

function normalizeStageSpec(raw, fallbackEnabled = true) {
  if (!raw || typeof raw !== 'object') {
    return { enabled: fallbackEnabled, harness: '', model: '' };
  }
  return {
    enabled: raw.enabled !== undefined ? Boolean(raw.enabled) : fallbackEnabled,
    harness: normalizeHarnessId(raw.harness || ''),
    model: String(raw.model || '').trim(),
    ...(raw.force !== undefined ? { force: Boolean(raw.force) } : {}),
  };
}

/**
 * Normalize orchestration configuration from workspace settings, runner config, or session metadata.
 */
export function normalizeOrchestrationConfig(raw = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawEngine = String(src.engine || '').trim().toLowerCase();
  const engine = rawEngine === 'native' || rawEngine === 'runner' ? rawEngine : 'runner';
  const rawCycles = src.maxReviewCycles ?? src.max_review_cycles;
  const parsedCycles =
    rawCycles !== undefined && rawCycles !== '' && rawCycles !== null ? Number(rawCycles) : 1;
  const maxReviewCycles = Number.isFinite(parsedCycles)
    ? Math.max(0, Math.min(2, Math.floor(parsedCycles)))
    : 1;
  const stages = src.stages && typeof src.stages === 'object' ? src.stages : {};

  return {
    engine,
    maxReviewCycles,
    stages: {
      explore: normalizeStageSpec(stages.explore || src.explore, true),
      implement: normalizeStageSpec(stages.implement || src.implement, true),
      review: normalizeStageSpec(stages.review || src.review, true),
    },
  };
}

/**
 * Parse an Independent Code Reviewer response for `APPROVE` vs `CHANGES_REQUESTED`.
 */
export function parseReviewVerdict(text = '') {
  const raw = String(text || '');
  if (!raw.trim()) return 'UNKNOWN';

  // Prefer explicit verdict line (e.g. "VERDICT: CHANGES_REQUESTED", "**APPROVE**")
  const explicitMatch = raw.match(
    /(?:^|\n)\s*(?:#{1,4}\s*)?(?:verdict\s*:\s*)?[*`_]*\b(CHANGES_REQUESTED|APPROVE)\b[*`_]*/i
  );
  if (explicitMatch) {
    return explicitMatch[1].toUpperCase();
  }

  const hasChanges = /\bCHANGES_REQUESTED\b/i.test(raw);
  const hasApprove = /\bAPPROVE(?:D)?\b/i.test(raw);
  if (hasChanges) return 'CHANGES_REQUESTED';
  if (hasApprove) return 'APPROVE';
  return 'UNKNOWN';
}

export function hasExistingPlan(body, recentMessages = []) {
  const regex = /(?:^|\n)#{2,4}\s+(?:Proposed Plan|Approved Architecture Plan|Implementation Plan)/i;
  if (regex.test(String(body || ''))) return true;
  return (recentMessages || []).some(
    (m) => m.kind === 'plan' || regex.test(String(m.content || ''))
  );
}

/**
 * Build a quota-aware multi-agent orchestration prompt for `agy` (Handoff v2 DB/Chat).
 * Uses `agy`'s native `invoke_subagent` / `run_workflow` primitives with cheap model tiers
 * (`flash` / `flash_lite`) for exploration & independent code review.
 */
export function buildOrchestratorPrompt({
  item,
  project,
  session,
  recentMessages = [],
  cliPath,
  researchModel = 'flash',
  reviewModel = 'flash',
  resumeChatId,
}) {
  const resolvedCli = cliPath || path.join(TOOL_ROOT, 'bin/handoff.js');
  const cliRef = /\s/.test(resolvedCli) ? `"${resolvedCli}"` : resolvedCli;
  const harnessName = String(session?.harness || 'agy').trim().toLowerCase() || 'agy';
  const authorTag = `agent:${harnessName}-orchestrator`;
  const effectiveChatId =
    resumeChatId !== undefined ? String(resumeChatId || '').trim() : String(item.chat_id || '').trim();
  const targetBranch =
    String(session?.metadata?.target_branch || project?.default_branch || 'main').trim() || 'main';
  const deliveryPolicy = normalizeDeliveryPolicy(
    session?.metadata?.delivery_policy,
    DEFAULT_DELIVERY_POLICY
  );
  const batchItems = normalizeBatchItems(session?.metadata?.batch_items);
  const sourceBranch = String(session?.metadata?.source_branch || item.code_branch || '').trim();
  const effectivePr = String(session?.metadata?.code_pr || item.code_pr || '').trim();
  const branchInfo = sourceBranch ? `\n- Code branch: ${sourceBranch}` : '';
  const prInfo = effectivePr ? `\n- Code PR: ${effectivePr}` : '';
  const chatInfo = effectiveChatId ? `\n- Linked Chat ID: ${effectiveChatId}` : '';
  const repoInfo = project?.repo ? `\n- Project repo: ${project.repo}` : '';
  const defaultBranchInfo = `\n- Default branch: ${targetBranch}`;
  const deliveryInfo = `\n- Delivery policy: ${deliveryPolicy}`;
  const batchInfo = batchItems.length > 0 ? `\n- Batch items: ${batchItems.join(', ')}` : '';
  const userMsg =
    session?.user_message ||
    item.dispatch_message ||
    'Orchestrate end-to-end implementation with independent code review.';
  const planAlreadyPresent = hasExistingPlan(item.body, recentMessages);
  const chatIdFlag = effectiveChatId ? ` --chat-id ${effectiveChatId}` : '';
  const batchFlag = batchItems.length > 0 ? ` --batch-items ${batchItems.join(',')}` : '';

  const stage1Instructions = planAlreadyPresent
    ? `### Stage 1 — Plan Check (SKIP REDUNDANT EXPLORATION)
An approved plan already exists in the item history/chat. Do NOT burn tokens spawning an explorer sub-agent unless a specific referenced file has moved; go directly to Stage 2.`
    : `### Stage 1 — Lightweight Codebase Exploration (Cheap \`${researchModel}\` Sub-Agent)
Before editing code, spawn ONE read-only \`research\` sub-agent via \`invoke_subagent\`:
- \`TypeName: "research"\`, \`Model: "${researchModel}"\`, \`Role: "Codebase Explorer"\`
- Ask it to locate the exact files, symbols, existing patterns, and test commands relevant to ${item.id} and return a concise brief (under 25 lines).

${getDesignRubric('explore')}`;

  const stage4Instructions =
    deliveryPolicy === 'branch_only'
      ? `### Stage 4 — Commit, Push Feature Branch & Report Batch Checkpoint to Handoff
1. Commit your verified changes on the feature/fix branch and push that branch to \`origin\` (NEVER force-push \`${targetBranch}\` or \`main\`; do NOT open a PR yet — this is an intermediate batched run).
2. Keep ${item.id} in \`in_progress\` (do NOT mark \`done\` until the final batch PR is merged) and submit a structured checkpoint proposal to Handoff (use single quotes around --append-note and avoid backticks/shell expansions so CLI allowlists match cleanly):
   node ${cliRef} propose-update ${item.id} --status in_progress --branch <your-branch>${chatIdFlag} --append-note 'Orchestrated Batch Checkpoint: Branch <branch> (<sha>), Sub-Agents Used: <roles/models>, Reviewer Verdict: <verdict>, Verification: <commands & results>' --author ${authorTag}`
      : `### Stage 4 — Commit, Push, Open PR & Raise Merge Approval Card
1. Commit your verified changes on the feature/fix branch and push that branch to \`origin\` (NEVER force-push \`${targetBranch}\` or \`main\`).
2. When \`gh\` is authenticated, open (or update) a Pull Request targeting \`${targetBranch}\` via \`gh pr create --base ${targetBranch} --head <your-branch> --title '<title>' --body '<concise summary & verification>'\` and record the PR URL (if a PR already exists for this branch, reuse its URL; if \`gh\` is not authenticated, omit \`--pr\`).
3. Keep ${item.id} in \`in_progress\` (do NOT mark it \`done\` yet — it will be marked \`done\` only after Merge Approval dispatches the merge agent and the merge succeeds) and submit a **Merge Approval Card** to Handoff (use single quotes around text flags and avoid backticks/shell expansions so CLI allowlists match cleanly):
   node ${cliRef} propose-merge ${item.id} --branch <your-branch> --target ${targetBranch} --pr <pr-url>${batchFlag}${chatIdFlag} --verification 'Reviewer: <verdict>; Verification: <commands & results>' --summary 'Orchestrated Run Summary: Branch <branch> (<sha>), Sub-Agents Used: <roles/models>, Reviewer Verdict: <verdict>, Verification: <commands & results>' --author ${authorTag}`;

  return `You are the **Handoff Orchestrator** (session: ${session?.id || 'local'}) for item ${item.id}.
Your job is to deliver a verified, independently reviewed solution while staying **quota-conscious** (use \`${researchModel}\` / \`${reviewModel}\` for read-only sub-agents; avoid redundant sub-agents).

Item Summary:
- ID: ${item.id}
- Project: ${project?.name || item.project} (${item.project})${repoInfo}${defaultBranchInfo}
- Type: ${item.type} | Status: ${item.status} | Priority: ${item.priority}
- Title: ${item.title}${branchInfo}${prInfo}${chatInfo}${deliveryInfo}${batchInfo}

User Instruction:
${userMsg}

Item Description:
${item.body || '(no description)'}

---

## Orchestration Pipeline

${stage1Instructions}

### Stage 2 — Implementation (Branch-Isolated)
1. Create or switch to a clean feature/fix branch off \`${targetBranch}\` (e.g. \`${sourceBranch || `${item.type === 'bug' ? 'fix' : 'feat'}/${item.id.toLowerCase()}`}\`). Never commit directly to \`${targetBranch}\` or \`main\` unless explicitly requested.
2. Implement the solution cleanly:
   - If the task is cohesive, implement it directly in this coordinator session to maximize prompt-cache reuse.
   - Only fan out parallel \`self\` sub-agents (\`invoke_subagent\` with \`Workspace: "branch"\` or \`run_workflow\`) if the work genuinely splits into independent modules, then integrate their results cleanly on your feature branch.
3. Run the repository's relevant tests, typechecks, and build checks and confirm they pass.

${getDesignRubric('implement')}

### Stage 3 — Independent Code Review (Fresh \`${reviewModel}\` Reviewer Sub-Agent)
Before committing and reporting completion, spawn ONE independent read-only reviewer via \`invoke_subagent\`:
- \`TypeName: "research"\`, \`Model: "${reviewModel}"\`, \`Role: "Independent Code Reviewer"\`
- Instruct it to inspect \`git diff\` and changed files against ${item.id}'s acceptance criteria and the Objective Two-Bucket Review Rubric below.
- Require it to return either **\`APPROVE\`** or **\`CHANGES_REQUESTED\`** with a concise bulleted list of concrete findings.
- If **\`CHANGES_REQUESTED\`** identifies real bugs or regressions, run Stage 3b below (maximum **1 review-fix cycle** to protect quota) and re-run verification tests.

${getDesignRubric('review')}

${getDesignRubric('review_fix')}

${stage4Instructions}

### Mid-Run Blocker / Approval Rule
If you hit an ambiguity, destructive action, or design choice requiring user approval before continuing:
- STOP cleanly without guessing.
- Submit an approval card directly into the item chat:
  node ${cliRef} propose-update ${item.id} --mode approval --status in_progress${chatIdFlag} --append-note 'NEEDS APPROVAL: <exact question, trade-offs, and recommended option>' --author ${authorTag}`;
}

function buildSharedItemContext({ item, project, session, resumeChatId = '' }) {
  const targetBranch =
    String(session?.metadata?.target_branch || project?.default_branch || 'main').trim() || 'main';
  const deliveryPolicy = normalizeDeliveryPolicy(
    session?.metadata?.delivery_policy,
    DEFAULT_DELIVERY_POLICY
  );
  const batchItems = normalizeBatchItems(session?.metadata?.batch_items);
  const sourceBranch = String(session?.metadata?.source_branch || item.code_branch || '').trim();
  const effectivePr = String(session?.metadata?.code_pr || item.code_pr || '').trim();
  const effectiveChatId = String(resumeChatId || '').trim();
  const userMsg =
    session?.user_message ||
    item.dispatch_message ||
    'Orchestrate end-to-end implementation with independent code review.';

  const lines = [
    `Item Summary:`,
    `- ID: ${item.id}`,
    `- Project: ${project?.name || item.project} (${item.project})`,
    ...(project?.repo ? [`- Project repo: ${project.repo}`] : []),
    `- Default branch: ${targetBranch}`,
    `- Type: ${item.type} | Status: ${item.status} | Priority: ${item.priority}`,
    `- Title: ${item.title}`,
    ...(sourceBranch ? [`- Code branch: ${sourceBranch}`] : []),
    ...(effectivePr ? [`- Code PR: ${effectivePr}`] : []),
    ...(effectiveChatId ? [`- Linked Chat ID: ${effectiveChatId}`] : []),
    `- Delivery policy: ${deliveryPolicy}`,
    ...(batchItems.length > 0 ? [`- Batch items: ${batchItems.join(', ')}`] : []),
  ];

  return {
    targetBranch,
    deliveryPolicy,
    batchItems,
    sourceBranch,
    effectivePr,
    effectiveChatId,
    userMsg,
    summaryBlock: lines.join('\n'),
  };
}

/**
 * Stage 1 (Explore) prompt for runner-driven cross-harness orchestration.
 * Runs read-only on a fast/cheap harness & model.
 */
export function buildExploreStagePrompt({ item, project, session, recentMessages = [] }) {
  const ctx = buildSharedItemContext({ item, project, session });
  const historyLines = (Array.isArray(recentMessages) ? recentMessages : [])
    .slice(-6)
    .filter((m) => m.kind === 'text' || m.kind === 'plan' || m.kind === 'approval_request')
    .map((m) => `[${m.sender_name || m.sender_type}]: ${String(m.content || '').slice(0, 400)}`);
  const historyBlock = historyLines.length
    ? `\n\nRecent Item Chat History:\n${historyLines.join('\n\n')}`
    : '';

  return `You are the **Codebase Explorer** (Stage 1 of Handoff Cross-Harness Orchestration, session: ${session?.id || 'local'}) for item ${item.id}.
This stage is strictly **READ-ONLY** — do NOT edit files, create branches, or run destructive commands.

${ctx.summaryBlock}

User Instruction:
${ctx.userMsg}

Item Description:
${item.body || '(no description)'}${historyBlock}

---

### Your Task
Inspect the repository to prepare a concise technical brief for the Implementer stage (keep your response under 25 bullet lines):
1. Exact file paths and key symbols relevant to ${item.id}.
2. Existing conventions, architecture patterns, and DB/store parity requirements.
3. Exact verification/test/lint commands to run after implementation.
4. Any edge cases or gotchas the Implementer must watch for.

${getDesignRubric('explore')}`;
}

/**
 * Stage 2 (Implement) prompt for runner-driven cross-harness orchestration.
 */
export function buildImplementStagePrompt({
  item,
  project,
  session,
  recentMessages = [],
  exploreBrief = '',
  cliPath,
  harnessId = 'agy',
  resumeChatId = '',
  hasReviewStage = true,
}) {
  const resolvedCli = cliPath || path.join(TOOL_ROOT, 'bin/handoff.js');
  const cliRef = /\s/.test(resolvedCli) ? `"${resolvedCli}"` : resolvedCli;
  const authorTag = `agent:${normalizeHarnessId(harnessId, 'agy')}-orchestrator`;
  const ctx = buildSharedItemContext({ item, project, session, resumeChatId });
  const chatIdFlag = ctx.effectiveChatId ? ` --chat-id ${ctx.effectiveChatId}` : '';
  const batchFlag = ctx.batchItems.length > 0 ? ` --batch-items ${ctx.batchItems.join(',')}` : '';
  const suggestedBranch =
    ctx.sourceBranch || `${item.type === 'bug' ? 'fix' : 'feat'}/${item.id.toLowerCase()}`;

  let historyBlock = '';
  if (!ctx.effectiveChatId && Array.isArray(recentMessages) && recentMessages.length > 1) {
    const lines = recentMessages
      .slice(-8)
      .filter((m) => m.kind === 'text' || m.kind === 'plan' || m.kind === 'approval_request')
      .map((m) => `[${m.sender_name || m.sender_type}]: ${String(m.content || '').slice(0, 600)}`);
    if (lines.length > 0) {
      historyBlock = `\n\nRecent Item Chat History:\n${lines.join('\n\n')}`;
    }
  }

  const exploreSection = exploreBrief
    ? `\n\n---\n\n### Stage 1 Codebase Explorer Brief\n${String(exploreBrief).trim()}`
    : '';

  const deliverySteps =
    ctx.deliveryPolicy === 'branch_only'
      ? `4. Commit your verified changes on the feature/fix branch and push to \`origin\` (NEVER force-push \`${ctx.targetBranch}\` or \`main\`; do NOT open a PR yet).
5. Keep ${item.id} in \`in_progress\` and submit a batch checkpoint proposal (use single quotes, avoid backticks/shell expansions):
   node ${cliRef} propose-update ${item.id} --status in_progress --branch <your-branch>${chatIdFlag} --append-note 'Orchestrated Batch Checkpoint: Branch <branch> (<sha>), Verification: <commands & results>' --author ${authorTag}`
      : hasReviewStage
        ? `4. Commit your verified changes on the feature/fix branch and push to \`origin\` (NEVER force-push \`${ctx.targetBranch}\` or \`main\`).
5. When \`gh\` is authenticated, open or update a Pull Request targeting \`${ctx.targetBranch}\` via \`gh pr create --base ${ctx.targetBranch} --head <your-branch> --title '<title>' --body '<summary & verification>'\` (include the PR URL in your final summary; if a PR already exists for this branch, reuse its URL).
6. Keep ${item.id} in \`in_progress\` and do NOT call \`propose-merge\` yet — the Handoff runner will submit the Merge Approval card automatically after the Independent Code Reviewer stage (and any follow-up fix turn) completes with the final branch, HEAD SHA, PR URL, and Reviewer Verdict.`
        : `4. Commit your verified changes on the feature/fix branch and push to \`origin\` (NEVER force-push \`${ctx.targetBranch}\` or \`main\`).
5. When \`gh\` is authenticated, open or update a Pull Request targeting \`${ctx.targetBranch}\` via \`gh pr create --base ${ctx.targetBranch} --head <your-branch> --title '<title>' --body '<summary & verification>'\`.
6. Keep ${item.id} in \`in_progress\` and submit a Merge Approval card to Handoff (use single quotes, avoid backticks/shell expansions):
   node ${cliRef} propose-merge ${item.id} --branch <your-branch> --target ${ctx.targetBranch} --pr <pr-url>${batchFlag}${chatIdFlag} --verification '<tests & checks passed>' --summary 'Implemented in commit <sha> on branch <branch>. Verified with <tests>.' --author ${authorTag}`;

  const reviewNotice = hasReviewStage
    ? `\nNote: Immediately after your turn, the Handoff runner will execute an **Independent Code Reviewer** stage (read-only) against your git diff/commits. If it returns \`CHANGES_REQUESTED\`, you will automatically receive a follow-up fix turn.`
    : '';

  return `You are the **Implementer** (Stage 2 of Handoff Cross-Harness Orchestration, session: ${session?.id || 'local'}) for item ${item.id}.

${ctx.summaryBlock}

User Instruction:
${ctx.userMsg}

Item Description:
${item.body || '(no description)'}${historyBlock}${exploreSection}

---

### Implementation Instructions
1. Create or switch to a clean feature/fix branch off \`${ctx.targetBranch}\` (e.g. \`${suggestedBranch}\`). Never commit directly to \`${ctx.targetBranch}\` or \`main\` unless explicitly requested.
2. Implement the solution cleanly, keeping modules small and cohesive, and add/update tests.
3. Run the repository's tests, syntax checks, and builds and confirm they pass.
${deliverySteps}${reviewNotice}

${getDesignRubric('implement')}

### Mid-Run Blocker / Approval Rule
If you hit an ambiguity, destructive action, or design choice requiring user approval before continuing:
- STOP cleanly without guessing and begin a line with \`NEEDS APPROVAL:\` explaining the exact question, trade-offs, and recommended option.
- Submit an approval card into the item chat:
  node ${cliRef} propose-update ${item.id} --mode approval --status in_progress${chatIdFlag} --append-note 'NEEDS APPROVAL: <exact question, trade-offs, and recommended option>' --author ${authorTag}`;
}

/**
 * Stage 3 (Independent Review) prompt for runner-driven cross-harness orchestration.
 * Runs read-only in a fresh session (often on a different harness/model than the Implementer).
 */
export function buildReviewStagePrompt({
  item,
  project,
  session,
  implementSummary = '',
  targetBranch = '',
}) {
  const ctx = buildSharedItemContext({ item, project, session });
  const baseBranch = targetBranch || ctx.targetBranch;
  const implSnippet = implementSummary
    ? `\n\n### Implementer Summary\n${String(implementSummary).slice(0, 2400)}`
    : '';

  return `You are the **Independent Code Reviewer** (Stage 3 of Handoff Cross-Harness Orchestration, session: ${session?.id || 'local'}) for item ${item.id}.
This stage is strictly **READ-ONLY** — do NOT edit files or modify git state.

${ctx.summaryBlock}

User Instruction:
${ctx.userMsg}

Item Description:
${item.body || '(no description)'}${implSnippet}

---

### Review Instructions
1. Inspect the actual workspace changes using read-only commands (e.g. \`git status\`, \`git diff\`, \`git diff ${baseBranch}...HEAD\`, \`git log -n 5 --oneline\`) and read changed files as needed.
2. Verify against ${item.id}'s acceptance criteria and the Objective Two-Bucket Review Rubric below.
3. Start your final response with a single explicit verdict line:
   \`VERDICT: APPROVE\` or \`VERDICT: CHANGES_REQUESTED\`
4. Follow with a concise bulleted list of concrete findings (file + line + issue).

${getDesignRubric('review')}`;
}

/**
 * Stage 3b (Review Fix Cycle) prompt when Independent Review returns CHANGES_REQUESTED.
 */
export function buildReviewFixStagePrompt({
  item,
  project,
  session,
  reviewOutput = '',
  cliPath,
  harnessId = 'agy',
  resumeChatId = '',
}) {
  const resolvedCli = cliPath || path.join(TOOL_ROOT, 'bin/handoff.js');
  const cliRef = /\s/.test(resolvedCli) ? `"${resolvedCli}"` : resolvedCli;
  const authorTag = `agent:${normalizeHarnessId(harnessId, 'agy')}-orchestrator`;
  const ctx = buildSharedItemContext({ item, project, session, resumeChatId });
  const chatIdFlag = ctx.effectiveChatId ? ` --chat-id ${ctx.effectiveChatId}` : '';

  const postFixStep =
    ctx.deliveryPolicy === 'branch_only'
      ? `4. If you already submitted a Handoff proposal, you may leave a concise update note via:
   node ${cliRef} propose-update ${item.id} --status in_progress${ctx.sourceBranch ? ` --branch ${ctx.sourceBranch}` : ''}${chatIdFlag} --append-note 'Addressed independent code review findings in commit <sha>. Verification: <tests passed>.' --author ${authorTag}`
      : `4. Do NOT call \`propose-merge\` yourself — after your fix turn finishes, the Handoff runner will automatically submit the Merge Approval card with the final branch, HEAD SHA, PR URL, and Reviewer Verdict.`;

  return `You are the **Review Fixer** (Stage 3b of Handoff Cross-Harness Orchestration, session: ${session?.id || 'local'}) for item ${item.id}.

The Independent Code Reviewer returned **CHANGES_REQUESTED** with the following findings:

${String(reviewOutput || '(no review output)').slice(0, 3500)}

---

### Fix Instructions
1. Address every verified blocking bug, regression, security issue, complexity/I/O defect, or missing test identified above.
2. Re-run the repository's tests and verification checks and confirm everything passes.
3. Commit your fixes to the feature branch and push to \`origin\` (NEVER force-push \`${ctx.targetBranch}\` or \`main\`).
${postFixStep}
5. Summarize the exact fixes, any declined false positives with evidence, and test results in your final response.

${getDesignRubric('review_fix')}`;
}

/**
 * Stage 2 (Independent Plan Review) prompt for ticket action=plan runs.
 * Runs read-only in a fresh session on the configured review harness/model.
 */
export function buildPlanReviewStagePrompt({
  item,
  project,
  session,
  proposedPlan = '',
}) {
  const ctx = buildSharedItemContext({ item, project, session });
  const planSnippet = String(proposedPlan || '(no plan output)').slice(0, 12000);

  return `You are the **Independent Plan Reviewer** (Stage 2 of Handoff Plan Review, session: ${session?.id || 'local'}) for item ${item.id}.
This stage is strictly **READ-ONLY** — do NOT edit files, create branches, or modify git state.

${ctx.summaryBlock}

User Instruction:
${ctx.userMsg}

Item Description:
${item.body || '(no description)'}

---

### Stage 1 Proposed Plan
${planSnippet}

---

### Plan Review Instructions
1. Fact-check the proposed plan against the actual codebase using read-only commands and file reads: verify cited file paths, symbols, existing helpers/modules to reuse, schema/store/test parity points, and repo \`AGENTS.md\` constraints.
2. Evaluate solution optimality, YAGNI discipline, state invariants, failure modes, and testability against ${item.id}'s requirements and the Objective Plan Review Rubric below.
3. Start your final response with a single explicit verdict line:
   \`VERDICT: APPROVE\` or \`VERDICT: CHANGES_REQUESTED\`
4. Follow with a concise bulleted list of concrete findings (exact file paths, symbols, or missing plan steps).

${getDesignRubric('plan_review')}`;
}

/**
 * Stage 2b (Plan Revision) prompt when Independent Plan Reviewer returns CHANGES_REQUESTED.
 * Runs read-only (capped at 1 cycle), resuming Stage 1 Planner's session when available.
 */
export function buildPlanRevisionStagePrompt({
  item,
  project,
  session,
  proposedPlan = '',
  planReviewOutput = '',
  resumeChatId = '',
}) {
  const ctx = buildSharedItemContext({ item, project, session, resumeChatId });
  const originalPlanSection =
    !ctx.effectiveChatId && proposedPlan
      ? `\n\n### Original Stage 1 Proposed Plan\n${String(proposedPlan).slice(0, 8000)}`
      : '';

  return `You are the **Plan Reviser** (Stage 2b of Handoff Plan Review, session: ${session?.id || 'local'}) for item ${item.id}.
This stage remains strictly **READ-ONLY** — do NOT edit files, create branches, commit changes, or run the handoff CLI.

The Independent Plan Reviewer returned **CHANGES_REQUESTED** with the following findings:

${String(planReviewOutput || '(no review output)').slice(0, 4000)}${originalPlanSection}

---

### Revision Instructions
1. Address every verified blocking finding above while keeping the design surgical and YAGNI-aligned.
2. Output the **complete, finalized Markdown implementation plan** (not just a diff or delta) so it can be presented directly to the user as the Proposed Plan card.
3. If you decline any false-positive or speculative finding, include a concise note with file/line evidence explaining why.

${getDesignRubric('plan_revision')}`;
}

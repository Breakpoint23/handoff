import path from 'node:path';
import { TOOL_ROOT } from './config.js';
import {
  DEFAULT_DELIVERY_POLICY,
  normalizeDeliveryPolicy,
  normalizeBatchItems,
} from './markdown.js';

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
- Ask it to locate the exact files, symbols, existing patterns, and test commands relevant to ${item.id} and return a concise brief (under 25 lines).`;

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

### Stage 3 — Independent Code Review (Fresh \`${reviewModel}\` Reviewer Sub-Agent)
Before committing and reporting completion, spawn ONE independent read-only reviewer via \`invoke_subagent\`:
- \`TypeName: "research"\`, \`Model: "${reviewModel}"\`, \`Role: "Independent Code Reviewer"\`
- Instruct it to inspect \`git diff\` and changed files against ${item.id}'s acceptance criteria, checking for bugs, edge cases, regressions, security issues, and missing tests.
- Require it to return either **\`APPROVE\`** or **\`CHANGES_REQUESTED\`** with a concise bulleted list of concrete findings.
- If **\`CHANGES_REQUESTED\`** identifies real bugs or regressions, fix them and re-run verification tests (maximum **1 review-fix cycle** to protect quota).

${stage4Instructions}

### Mid-Run Blocker / Approval Rule
If you hit an ambiguity, destructive action, or design choice requiring user approval before continuing:
- STOP cleanly without guessing.
- Submit an approval card directly into the item chat:
  node ${cliRef} propose-update ${item.id} --mode approval --status in_progress${chatIdFlag} --append-note 'NEEDS APPROVAL: <exact question, trade-offs, and recommended option>' --author ${authorTag}`;
}

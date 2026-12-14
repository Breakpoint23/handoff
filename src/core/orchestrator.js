import path from 'node:path';
import { TOOL_ROOT } from './config.js';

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
  const branchInfo = item.code_branch ? `\n- Code branch: ${item.code_branch}` : '';
  const prInfo = item.code_pr ? `\n- Code PR: ${item.code_pr}` : '';
  const chatInfo = effectiveChatId ? `\n- Linked Chat ID: ${effectiveChatId}` : '';
  const repoInfo = project?.repo ? `\n- Project repo: ${project.repo}` : '';
  const userMsg =
    session?.user_message ||
    item.dispatch_message ||
    'Orchestrate end-to-end implementation with independent code review.';
  const planAlreadyPresent = hasExistingPlan(item.body, recentMessages);
  const chatIdFlag = effectiveChatId ? ` --chat-id ${effectiveChatId}` : '';

  const stage1Instructions = planAlreadyPresent
    ? `### Stage 1 — Plan Check (SKIP REDUNDANT EXPLORATION)
An approved plan already exists in the item history/chat. Do NOT burn tokens spawning an explorer sub-agent unless a specific referenced file has moved; go directly to Stage 2.`
    : `### Stage 1 — Lightweight Codebase Exploration (Cheap \`${researchModel}\` Sub-Agent)
Before editing code, spawn ONE read-only \`research\` sub-agent via \`invoke_subagent\`:
- \`TypeName: "research"\`, \`Model: "${researchModel}"\`, \`Role: "Codebase Explorer"\`
- Ask it to locate the exact files, symbols, existing patterns, and test commands relevant to ${item.id} and return a concise brief (under 25 lines).`;

  return `You are the **Handoff Orchestrator** (session: ${session?.id || 'local'}) for item ${item.id}.
Your job is to deliver a verified, independently reviewed solution while staying **quota-conscious** (use \`${researchModel}\` / \`${reviewModel}\` for read-only sub-agents; avoid redundant sub-agents).

Item Summary:
- ID: ${item.id}
- Project: ${project?.name || item.project} (${item.project})${repoInfo}
- Type: ${item.type} | Status: ${item.status} | Priority: ${item.priority}
- Title: ${item.title}${branchInfo}${prInfo}${chatInfo}

User Instruction:
${userMsg}

Item Description:
${item.body || '(no description)'}

---

## Orchestration Pipeline

${stage1Instructions}

### Stage 2 — Implementation (Branch-Isolated)
1. Create or switch to a clean feature/fix branch (e.g. \`${item.code_branch || `${item.type === 'bug' ? 'fix' : 'feat'}/${item.id.toLowerCase()}`}\`). Never commit directly to \`main\` unless explicitly requested.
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

### Stage 4 — Commit, Push Feature Branch & Report Back to Handoff
1. Commit your verified changes on the feature/fix branch and push that branch to \`origin\` (NEVER force-push \`main\`).
2. Submit a structured completion proposal to Handoff (use single quotes around --append-note and avoid backticks/shell expansions so CLI allowlists match cleanly):
   node ${cliRef} propose-update ${item.id} --status done --branch <your-branch>${chatIdFlag} --append-note 'Orchestrated Run Summary: Branch <branch> (<sha>), Sub-Agents Used: <roles/models>, Reviewer Verdict: <verdict>, Verification: <commands & results>' --author ${authorTag}

### Mid-Run Blocker / Approval Rule
If you hit an ambiguity, destructive action, or design choice requiring user approval before continuing:
- STOP cleanly without guessing.
- Submit an approval card directly into the item chat:
  node ${cliRef} propose-update ${item.id} --mode approval --status in_progress${chatIdFlag} --append-note 'NEEDS APPROVAL: <exact question, trade-offs, and recommended option>' --author ${authorTag}`;
}

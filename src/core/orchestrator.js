import path from 'node:path';
import { TOOL_ROOT } from './config.js';
import {
  DEFAULT_DELIVERY_POLICY,
  normalizeDeliveryPolicy,
  normalizeBatchItems,
} from './markdown.js';
import { normalizeHarnessId } from './harnesses/base.js';
import { getDesignRubric } from './design-rubric.js';
import { hasApprovedAgentBrief } from './plan-contract.js';
import {
  formatUnreadAgentNotesBlock,
  formatInterAgentBusGuidance,
  formatActiveSiblingsBlock,
  formatWorktreeBranchGuard,
  isBusMessageKind,
} from './agent-bus.js';

export { hasApprovedAgentBrief };

export const VALID_PIPELINE_PROFILES = Object.freeze(['fast', 'standard', 'thorough']);
export const DEFAULT_PIPELINE_PROFILE = 'standard';

export const PIPELINE_PROFILE_PRESETS = Object.freeze({
  fast: Object.freeze({
    pipelineProfile: 'fast',
    stages: Object.freeze({
      explore: Object.freeze({ enabled: false, force: false }),
      qa: Object.freeze({ enabled: false }),
    }),
  }),
  standard: Object.freeze({
    pipelineProfile: 'standard',
    stages: Object.freeze({
      explore: Object.freeze({ enabled: true, force: false }),
      qa: Object.freeze({ enabled: true }),
    }),
  }),
  thorough: Object.freeze({
    pipelineProfile: 'thorough',
    stages: Object.freeze({
      explore: Object.freeze({ enabled: true, force: true }),
    }),
  }),
});

export function normalizePipelineProfile(raw, fallback = '') {
  if (typeof raw !== 'string') return fallback;
  const norm = raw.trim().toLowerCase();
  if (!norm) return fallback;
  return VALID_PIPELINE_PROFILES.includes(norm) ? norm : fallback;
}

export function parsePipelineProfileInput(raw) {
  if (raw === undefined || raw === null) {
    return { ok: true, value: '' };
  }
  if (typeof raw !== 'string') {
    return {
      ok: false,
      value: '',
      error: `Invalid pipelineProfile: expected one of ${VALID_PIPELINE_PROFILES.join(', ')}.`,
    };
  }
  const norm = raw.trim().toLowerCase();
  if (!norm) {
    return { ok: true, value: '' };
  }
  if (!VALID_PIPELINE_PROFILES.includes(norm)) {
    return {
      ok: false,
      value: '',
      error: `Invalid pipelineProfile "${raw.trim()}". Use: ${VALID_PIPELINE_PROFILES.join(', ')}.`,
    };
  }
  return { ok: true, value: norm };
}

/**
 * Validate a priority-ordered list of candidate `pipelineProfile` inputs.
 * Rejects if ANY candidate is non-empty and invalid; otherwise returns the first non-empty valid value.
 */
export function validatePipelineProfileCandidates(...candidates) {
  let resolved = '';
  for (const raw of candidates) {
    const parsed = parsePipelineProfileInput(raw);
    if (!parsed.ok) return parsed;
    if (!resolved && parsed.value) {
      resolved = parsed.value;
    }
  }
  return { ok: true, value: resolved };
}

function mergeRawStagePair(baseRaw, overrideRaw) {
  const hasBase = baseRaw && typeof baseRaw === 'object';
  const hasOverride = overrideRaw && typeof overrideRaw === 'object';
  if (!hasBase && !hasOverride) return null;
  if (!hasOverride) return baseRaw;
  if (!hasBase) return overrideRaw;
  return { ...baseRaw, ...overrideRaw };
}

function getWritableWorktreeBranch(session) {
  const meta = session?.metadata && typeof session.metadata === 'object' ? session.metadata : {};
  if (String(meta.worktree_mode || '').trim().toLowerCase() !== 'worktree') return '';
  if (
    meta.worktree_detached === true ||
    String(meta.worktree_detached || '').trim().toLowerCase() === 'true'
  ) {
    return '';
  }
  return String(meta.worktree_branch || meta.source_branch || '').trim();
}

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

function parseBooleanFlag(value, fallback = false) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const norm = value.trim().toLowerCase();
    if (norm === 'true' || norm === '1' || norm === 'yes') return true;
    if (norm === 'false' || norm === '0' || norm === 'no') return false;
  }
  if (typeof value === 'number') return value !== 0;
  return fallback;
}

/**
 * Normalize orchestration configuration from workspace settings, runner config, or session metadata.
 */
export function normalizeOrchestrationConfig(raw = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawEngine = String(src.engine || '').trim().toLowerCase();
  const engine = rawEngine === 'native' || rawEngine === 'runner' ? rawEngine : 'runner';
  const pipelineProfile = normalizePipelineProfile(
    src.pipelineProfile ?? src.pipeline_profile,
    DEFAULT_PIPELINE_PROFILE
  );
  const rawCycles = src.maxReviewCycles ?? src.max_review_cycles;
  const parsedCycles =
    rawCycles !== undefined && rawCycles !== '' && rawCycles !== null ? Number(rawCycles) : 1;
  const maxReviewCycles = Number.isFinite(parsedCycles)
    ? Math.max(0, Math.min(2, Math.floor(parsedCycles)))
    : 1;
  const rawAllowUnreviewed = src.allowUnreviewedPlan ?? src.allow_unreviewed_plan;
  const allowUnreviewedPlan =
    rawAllowUnreviewed !== undefined && rawAllowUnreviewed !== null && rawAllowUnreviewed !== ''
      ? parseBooleanFlag(rawAllowUnreviewed, false)
      : false;
  const stages = src.stages && typeof src.stages === 'object' ? src.stages : {};
  const rawExplore = mergeRawStagePair(stages.explore || src.explore, stages.plan || src.plan);

  return {
    engine,
    pipelineProfile,
    maxReviewCycles,
    allowUnreviewedPlan,
    stages: {
      explore: normalizeStageSpec(rawExplore, true),
      implement: normalizeStageSpec(stages.implement || src.implement, true),
      review: normalizeStageSpec(stages.review || src.review, true),
      qa: normalizeStageSpec(stages.qa || src.qa, true),
    },
  };
}

/**
 * Parse an Independent Code/Plan Reviewer response for `APPROVE` vs `CHANGES_REQUESTED`.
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
  return (recentMessages || []).some((m) => {
    if (!m || isBusMessageKind(m.kind)) return false;
    return m.kind === 'plan' || regex.test(String(m.content || ''));
  });
}

/**
 * Shared decision helper determining whether Stage 1 (Plan + Independent Plan Review)
 * should be skipped for a ticket orchestration run.
 *
 * Used across `resolveOrchestrationPipeline()`, `runCrossHarnessOrchestration()`,
 * and native `buildOrchestratorPrompt()`.
 */
export function shouldSkipTicketPlanStage({
  profile = DEFAULT_PIPELINE_PROFILE,
  body = '',
  recentMessages = [],
  forcePlan = false,
} = {}) {
  const effectiveProfile = normalizePipelineProfile(profile, DEFAULT_PIPELINE_PROFILE);
  if (forcePlan === true) {
    return { skip: false, reason: '' };
  }
  if (effectiveProfile === 'thorough') {
    return { skip: false, reason: '' };
  }
  if (effectiveProfile === 'fast') {
    return {
      skip: true,
      reason: 'Ticket pipeline profile "fast" skips Stage 1 Plan & Plan Review',
    };
  }
  if (hasExistingPlan(body, recentMessages)) {
    return {
      skip: true,
      reason: 'Existing approved plan found in item history/chat',
    };
  }
  if (hasApprovedAgentBrief(body)) {
    return {
      skip: true,
      reason:
        'Approved Agent Brief + acceptance criteria present (standard profile skips Stage 1 Plan & Plan Review)',
    };
  }
  return { skip: false, reason: '' };
}

/**
 * Build a quota-aware multi-agent orchestration prompt for `agy` (native engine).
 * Unified pipeline:
 * Stage 1 Plan + Stage 1b Independent Plan Reviewer (skipped when approved plan exists)
 * -> Stage 2 Implement (local feature-branch commit only)
 * -> Stage 3 Independent Code Review (+ max 1 Stage 3b fix cycle)
 * -> Stage 4 Push & PR + PR/Merge Readiness Check -> Merge Approval Card (or branch_only checkpoint).
 */
export function buildOrchestratorPrompt({
  item,
  project,
  session,
  recentMessages = [],
  unreadAgentNotes = [],
  activeSiblings = [],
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
    'Orchestrate end-to-end implementation with independent plan and code review.';
  const sessionMeta =
    session?.metadata && typeof session.metadata === 'object' ? session.metadata : {};
  const sessionOrch =
    sessionMeta.orchestration && typeof sessionMeta.orchestration === 'object'
      ? sessionMeta.orchestration
      : sessionMeta.pipeline && typeof sessionMeta.pipeline === 'object'
        ? sessionMeta.pipeline
        : null;
  const pipelineProfile = normalizePipelineProfile(
    sessionMeta.pipeline_profile ??
      sessionMeta.pipelineProfile ??
      sessionOrch?.pipelineProfile ??
      sessionOrch?.pipeline_profile,
    DEFAULT_PIPELINE_PROFILE
  );
  const rawPlanStage = mergeRawStagePair(
    sessionOrch?.stages?.explore || sessionOrch?.explore,
    sessionOrch?.stages?.plan || sessionOrch?.plan
  );
  const forcePlan =
    rawPlanStage?.force !== undefined
      ? Boolean(rawPlanStage.force)
      : pipelineProfile === 'thorough';
  const effectiveSkipProfile =
    (pipelineProfile === 'fast' && rawPlanStage?.enabled === true) ||
    (pipelineProfile === 'thorough' && rawPlanStage?.force === false)
      ? DEFAULT_PIPELINE_PROFILE
      : pipelineProfile;
  const planSkip = shouldSkipTicketPlanStage({
    profile: effectiveSkipProfile,
    body: item.body,
    recentMessages,
    forcePlan,
  });
  const skipStage1 = planSkip.skip || rawPlanStage?.enabled === false;
  const skipStage1Reason =
    planSkip.reason || 'Plan stage disabled in orchestration config';
  const unreadNotesText = formatUnreadAgentNotesBlock(unreadAgentNotes);
  const unreadNotesBlock = unreadNotesText ? `\n\n${unreadNotesText}` : '';
  const activeSiblingsText = formatActiveSiblingsBlock(activeSiblings, {
    projectSlug: item?.project,
    cliRef,
  });
  const activeSiblingsBlock = activeSiblingsText ? `\n\n${activeSiblingsText}` : '';
  const worktreeGuardText = formatWorktreeBranchGuard(session);
  const worktreeGuardBlock = worktreeGuardText ? `\n\n${worktreeGuardText}` : '';
  const writableWorktreeBranch = getWritableWorktreeBranch(session);
  const stage2BranchStep = writableWorktreeBranch
    ? `1. Stay on your pre-checked-out isolated worktree branch \`${writableWorktreeBranch}\` off \`${targetBranch}\` (do NOT switch branches or run \`git checkout -b\`). Never commit directly to \`${targetBranch}\`, \`main\`, or \`master\`.`
    : `1. Create or switch to a clean feature/fix branch off \`${targetBranch}\` (e.g. \`${sourceBranch || `${item.type === 'bug' ? 'fix' : 'feat'}/${item.id.toLowerCase()}`}\`). Never commit directly to \`${targetBranch}\`, \`main\`, or \`master\`.`;
  const chatIdFlag = effectiveChatId ? ` --chat-id ${effectiveChatId}` : '';
  const batchFlag = batchItems.length > 0 ? ` --batch-items ${batchItems.join(',')}` : '';

  const stage1Instructions = skipStage1
    ? `### Stage 1 — Plan Check (SKIP REDUNDANT PLANNING)
${skipStage1Reason}. Do NOT burn tokens re-planning or spawning a plan reviewer; go directly to Stage 2.`
    : `### Stage 1 — Implementation Plan & Stage 1b Independent Plan Reviewer
Before editing any files:
1. Inspect the relevant files read-only and draft a concise, file-exact micro implementation plan for ${item.id} (treat any approved parent Agent Research & Plan context in the ticket body/history as your macro baseline, verify live branch state, stay zero-call by default — pull-on-ambiguity via Inter-Agent Bus once available rather than mandatory planning ping-pong — and for Tier 2/3 external APIs/protocols/RFCs/libraries optionally verify exact specs via auto-allowed read-only web search; skip for Tier 1 local fixes and disclose if web tools are unavailable; for non-trivial Tier 2/3 execution flows or UI changes, optionally include \`flow-diff\` JSON, \`mermaid\`, or static zero-JS \`ui-preview\` HTML+CSS blocks; omit for trivial Tier 1 fixes).
2. Spawn ONE fresh read-only \`Independent Plan Reviewer\` via \`invoke_subagent\`:
   - \`TypeName: "research"\`, \`Model: "${researchModel}"\`, \`Role: "Independent Plan Reviewer"\`
   - Ask it to fact-check your plan against the codebase and return \`VERDICT: APPROVE\` or \`VERDICT: CHANGES_REQUESTED\`.
3. If it returns \`CHANGES_REQUESTED\`, revise the plan once (max **1 plan revision cycle**) before proceeding to Stage 2.

${getDesignRubric('plan')}

${getDesignRubric('plan_review')}`;

  const stage4Instructions =
    deliveryPolicy === 'branch_only'
      ? `### Stage 4 — Push Feature Branch & Report Batch Checkpoint (After Stage 3 Review)
1. Confirm working tree is clean (\`git status --porcelain\` empty) on your feature/fix branch and push that branch to \`origin\` via \`git push -u origin <your-branch>\` (NEVER force-push; NEVER push \`${targetBranch}\`, \`main\`, or \`master\`; do NOT open a PR yet).
2. Keep ${item.id} in \`in_progress\` (do NOT mark \`done\` until the final batch PR is merged) and submit a structured checkpoint proposal to Handoff (use single quotes around --append-note and avoid backticks/shell expansions):
   node ${cliRef} propose-update ${item.id} --status in_progress --branch <your-branch>${chatIdFlag} --append-note 'Orchestrated Batch Checkpoint: Branch <branch> (<sha>), Sub-Agents Used: <roles/models>, Reviewer Verdict: <verdict>, Verification: <commands & results>' --author ${authorTag}`
      : `### Stage 4 — Push, Open PR, PR/Merge Readiness Check & Merge Approval Card (After Stage 3 Review)
1. Confirm working tree is clean (\`git status --porcelain\` empty) on your feature/fix branch, then push to \`origin\` via \`git push -u origin <your-branch>\` (NEVER force-push; NEVER push \`${targetBranch}\`, \`main\`, or \`master\`).
2. When \`gh\` is authenticated, open (or update) a Pull Request targeting \`${targetBranch}\` via \`gh pr create --base ${targetBranch} --head <your-branch> --title '<title>' --body '<concise summary, reviewer verdict & verification>'\` (reuse/update an existing PR URL if one already exists; omit \`--pr\` if \`gh\` is not authenticated).
3. Run a **PR/Merge Readiness Check** before raising the Merge Approval Card: verify (a) clean working tree, (b) feature branch pushed and local \`HEAD\` matches \`origin/<your-branch>\`, (c) PR is \`OPEN\` and mergeable with no conflicts against \`${targetBranch}\`, and (d) Independent Code Reviewer verdict is recorded.
4. Keep ${item.id} in \`in_progress\` (do NOT mark \`done\` yet — Handoff will auto-close it after verified merge completion) and submit a **Merge Approval Card** to Handoff (use single quotes around text flags and avoid backticks/shell expansions):
   node ${cliRef} propose-merge ${item.id} --branch <your-branch> --target ${targetBranch} --pr <pr-url>${batchFlag}${chatIdFlag} --verification 'Reviewer: <verdict>; Readiness: clean/pushed/mergeable; Verification: <commands & results>' --summary 'Orchestrated Run Summary: Branch <branch> (<sha>), Sub-Agents Used: <roles/models>, Reviewer Verdict: <verdict>, Verification: <commands & results>' --author ${authorTag}`;

  return `You are the **Handoff Orchestrator** (session: ${session?.id || 'local'}) for item ${item.id}.
Your job is to deliver a verified, independently reviewed solution while staying **quota-conscious** (use \`${researchModel}\` / \`${reviewModel}\` for read-only reviewers; avoid redundant sub-agents).

Item Summary:
- ID: ${item.id}
- Project: ${project?.name || item.project} (${item.project})${repoInfo}${defaultBranchInfo}
- Type: ${item.type} | Status: ${item.status} | Priority: ${item.priority}
- Title: ${item.title}${branchInfo}${prInfo}${chatInfo}${deliveryInfo}${batchInfo}

User Instruction:
${userMsg}

Item Description:
${item.body || '(no description)'}${unreadNotesBlock}${activeSiblingsBlock}${worktreeGuardBlock}

---

## Unified Orchestration Pipeline

${stage1Instructions}

### Stage 2 — Implementation (Branch-Isolated, Local Commit Only)
${stage2BranchStep}
2. Implement the solution cleanly:
   - If the task is cohesive, implement it directly in this coordinator session to maximize prompt-cache reuse.
   - Only fan out parallel \`self\` sub-agents (\`invoke_subagent\` with \`Workspace: "branch"\` or \`run_workflow\`) if the work genuinely splits into independent modules, then integrate their results cleanly on your feature branch.
3. Run the repository's relevant tests, syntax/type checks, and builds and confirm they pass.
4. Commit your verified changes **locally** on the feature branch (do NOT run \`git push\`, \`gh pr create\`, or \`propose-merge\` yet — wait until Stage 3 Review completes).

${getDesignRubric('implement')}

### Stage 3 — Independent Code Review (Fresh \`${reviewModel}\` Reviewer Sub-Agent)
Before pushing or opening a PR, spawn ONE independent read-only reviewer via \`invoke_subagent\`:
- \`TypeName: "research"\`, \`Model: "${reviewModel}"\`, \`Role: "Independent Code Reviewer"\`
- Instruct it to inspect \`git diff ${targetBranch}...HEAD\` and changed files against ${item.id}'s acceptance criteria and the Objective Two-Bucket Review Rubric below.
- Require it to return either **\`VERDICT: APPROVE\`** or **\`VERDICT: CHANGES_REQUESTED\`** with a concise bulleted list of concrete findings.
- If **\`CHANGES_REQUESTED\`** identifies real bugs or regressions, run Stage 3b below (maximum **1 review-fix cycle** to protect quota), re-run verification tests, and commit fixes locally before Stage 4.

${getDesignRubric('review')}

${getDesignRubric('review_fix')}

${stage4Instructions}

${formatInterAgentBusGuidance({ cliRef, role: 'ticket_work' })}

### Mid-Run Blocker / Approval Rule
If you hit an ambiguity, destructive action, or design choice requiring user approval before continuing:
- STOP cleanly without guessing.
- If the ticket turns out to be oversized for a single clean vertical slice, STOP cleanly before editing/committing and begin a line with \`NEEDS SPLIT:\` proposing smaller, dependency-ordered vertical-slice tickets.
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
 * Stage 1 (Plan) prompt for unified runner-driven orchestrate when no approved plan exists.
 * Runs strictly read-only and feeds into Stage 1b Independent Plan Reviewer -> Stage 2 Implement.
 */
export function buildOrchestratePlanStagePrompt({
  item,
  project,
  session,
  recentMessages = [],
  unreadAgentNotes = [],
  activeSiblings = [],
  cliPath,
}) {
  const resolvedCli = cliPath || path.join(TOOL_ROOT, 'bin/handoff.js');
  const cliRef = /\s/.test(resolvedCli) ? `"${resolvedCli}"` : resolvedCli;
  const ctx = buildSharedItemContext({ item, project, session });
  const historyLines = (Array.isArray(recentMessages) ? recentMessages : [])
    .slice(-6)
    .filter((m) => m.kind === 'text' || m.kind === 'plan' || m.kind === 'approval_request')
    .map((m) => `[${m.sender_name || m.sender_type}]: ${String(m.content || '').slice(0, 400)}`);
  const historyBlock = historyLines.length
    ? `\n\nRecent Item Chat History:\n${historyLines.join('\n\n')}`
    : '';
  const unreadNotesText = formatUnreadAgentNotesBlock(unreadAgentNotes);
  const unreadNotesBlock = unreadNotesText ? `\n\n${unreadNotesText}` : '';
  const activeSiblingsText = formatActiveSiblingsBlock(activeSiblings, {
    projectSlug: item?.project,
    cliRef,
  });
  const activeSiblingsBlock = activeSiblingsText ? `\n\n${activeSiblingsText}` : '';
  const worktreeGuardText = formatWorktreeBranchGuard(session);
  const worktreeGuardBlock = worktreeGuardText ? `\n\n${worktreeGuardText}` : '';

  return `You are the **Implementation Planner** (Stage 1 of Handoff Unified Orchestration, session: ${session?.id || 'local'}) for item ${item.id}.
This stage is strictly **READ-ONLY** — do NOT edit files, create branches, commit changes, or run mutating/proposal/dispatch handoff CLI commands (read-only \`handoff ask\` is allowed only on genuine ambiguity).

${ctx.summaryBlock}

User Instruction:
${ctx.userMsg}

Item Description:
${item.body || '(no description)'}${historyBlock}${unreadNotesBlock}${activeSiblingsBlock}${worktreeGuardBlock}

---

### Your Task
Explore the relevant files read-only and output a concise, file-exact Markdown micro implementation plan (under ~6,000 characters) for the Stage 2 Implementer:
1. **Macro-to-Micro Baseline:** Treat any approved parent Agent Research & Plan context in the ticket body/history as your macro baseline; ground the micro plan in file-exact live branch state. Stay zero-call by default (no mandatory planning ping-pong with parent agents; pull-on-ambiguity via Inter-Agent Bus once available, or surface unresolved ambiguities explicitly).
2. **Codebase Grounding:** Exact file paths, symbols, and existing helpers/modules to reuse.
3. **Invariants & Failure Modes:** Core state invariants, schema/store/test parity requirements, and failure modes.
4. **Execution & Verification:** Step-by-step file-exact implementation plan and exact verification commands.
5. **Targeted External Verification (Opt-In):** For Tier 2/3 tickets touching external APIs, protocols, RFCs, or libraries, optionally verify exact specs/versions via auto-allowed read-only web search (skip for Tier 1 local fixes; disclose honestly if web tools are unavailable and never fabricate URLs).
6. **Optional Visual Plan Previews (Tier 2/3 only — omit for trivial Tier 1 fixes):** when illustrating backend/data-flow changes or UI changes, optionally include \`flow-diff\` JSON (\`nodes\` + \`edges\`), \`mermaid\`, or static zero-JS \`ui-preview\` HTML+CSS blocks.
7. **Oversized Ticket Stop Signal:** If inspecting live files reveals this ticket is too large for a single focused vertical slice, STOP without guessing and begin a line with \`NEEDS SPLIT:\` proposing smaller, dependency-ordered vertical-slice tickets.

Note: Immediately after your turn, an Independent Plan Reviewer will fact-check this plan read-only before Stage 2 Implement begins.

${formatInterAgentBusGuidance({ cliRef, role: 'ticket_plan' })}

${getDesignRubric('plan')}`;
}

/**
 * Legacy Stage 1 (Explore) prompt retained for backward compatibility with direct callers.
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
 * Commits locally on a feature/fix branch only; push & PR happen in Stage 4 (`stage-deliver`)
 * AFTER Stage 3 Independent Code Review (+ bounded Stage 3b fix loop) completes.
 */
export function buildImplementStagePrompt({
  item,
  project,
  session,
  recentMessages = [],
  unreadAgentNotes = [],
  activeSiblings = [],
  planBrief = '',
  exploreBrief = '',
  cliPath,
  harnessId = 'agy',
  resumeChatId = '',
  hasReviewStage = true,
  hasDeliveryStage = true,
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

  const effectiveBrief = String(planBrief || exploreBrief || '').trim();
  const briefHeading = planBrief
    ? '### Stage 1 Reviewed Implementation Plan'
    : '### Stage 1 Codebase Explorer Brief';
  const briefSection = effectiveBrief ? `\n\n---\n\n${briefHeading}\n${effectiveBrief}` : '';
  const unreadNotesText = formatUnreadAgentNotesBlock(unreadAgentNotes);
  const unreadNotesBlock = unreadNotesText ? `\n\n${unreadNotesText}` : '';
  const activeSiblingsText = formatActiveSiblingsBlock(activeSiblings, {
    projectSlug: item?.project,
    cliRef,
  });
  const activeSiblingsBlock = activeSiblingsText ? `\n\n${activeSiblingsText}` : '';
  const worktreeGuardText = formatWorktreeBranchGuard(session);
  const worktreeGuardBlock = worktreeGuardText ? `\n\n${worktreeGuardText}` : '';
  const writableWorktreeBranch = getWritableWorktreeBranch(session);
  const branchStep1 = writableWorktreeBranch
    ? `1. Stay on your pre-checked-out isolated worktree branch \`${writableWorktreeBranch}\` off \`${ctx.targetBranch}\` (do NOT switch branches or run \`git checkout -b\`). Never commit directly to \`${ctx.targetBranch}\`, \`main\`, or \`master\`.`
    : `1. Create or switch to a clean feature/fix branch off \`${ctx.targetBranch}\` (e.g. \`${suggestedBranch}\`). Never commit directly to \`${ctx.targetBranch}\`, \`main\`, or \`master\`.`;

  let deliverySteps = '';
  if (hasDeliveryStage) {
    deliverySteps = `4. Commit your verified changes **locally** on the feature/fix branch and leave the working tree clean (\`git status --porcelain\` empty).
5. Do NOT run \`git push\`, \`gh pr create\`, or \`propose-merge\` in this stage — the Handoff runner will execute ${hasReviewStage ? 'an **Independent Code Reviewer** stage (and any follow-up fix turn) first, then ' : ''}a dedicated **Delivery** stage to push the feature branch${ctx.deliveryPolicy === 'branch_only' ? ' and record the batch checkpoint' : ', open/update the PR, run the deterministic PR/Merge Readiness Check, and submit the Merge Approval Card'}.`;
  } else if (ctx.deliveryPolicy === 'branch_only') {
    deliverySteps = `4. Commit your verified changes on the feature/fix branch and push to \`origin\` (NEVER force-push \`${ctx.targetBranch}\` or \`main\`; do NOT open a PR yet).
5. Keep ${item.id} in \`in_progress\` and submit a batch checkpoint proposal (use single quotes, avoid backticks/shell expansions):
   node ${cliRef} propose-update ${item.id} --status in_progress --branch <your-branch>${chatIdFlag} --append-note 'Orchestrated Batch Checkpoint: Branch <branch> (<sha>), Verification: <commands & results>' --author ${authorTag}`;
  } else {
    deliverySteps = `4. Commit your verified changes on the feature/fix branch and push to \`origin\` (NEVER force-push \`${ctx.targetBranch}\` or \`main\`).
5. When \`gh\` is authenticated, open or update a Pull Request targeting \`${ctx.targetBranch}\` via \`gh pr create --base ${ctx.targetBranch} --head <your-branch> --title '<title>' --body '<summary & verification>'\`.
6. Keep ${item.id} in \`in_progress\` and submit a Merge Approval card to Handoff (use single quotes, avoid backticks/shell expansions):
   node ${cliRef} propose-merge ${item.id} --branch <your-branch> --target ${ctx.targetBranch} --pr <pr-url>${batchFlag}${chatIdFlag} --verification '<tests & checks passed>' --summary 'Implemented in commit <sha> on branch <branch>. Verified with <tests>.' --author ${authorTag}`;
  }

  const reviewNotice = hasReviewStage
    ? `\nNote: Immediately after your turn, the Handoff runner will execute an **Independent Code Reviewer** stage (read-only) against your local git commits. If it returns \`CHANGES_REQUESTED\`, you will automatically receive a follow-up fix turn before push/PR delivery.`
    : '';

  return `You are the **Implementer** (Stage 2 of Handoff Cross-Harness Orchestration, session: ${session?.id || 'local'}) for item ${item.id}.

${ctx.summaryBlock}

User Instruction:
${ctx.userMsg}

Item Description:
${item.body || '(no description)'}${historyBlock}${unreadNotesBlock}${activeSiblingsBlock}${worktreeGuardBlock}${briefSection}

---

### Implementation Instructions
${branchStep1}
2. Implement the solution cleanly, keeping modules small and cohesive, and add/update tests.
3. Run the repository's tests, syntax checks, and builds and confirm they pass.
${deliverySteps}${reviewNotice}

${getDesignRubric('implement')}

${formatInterAgentBusGuidance({ cliRef, role: 'ticket_work' })}

### Mid-Run Blocker / Approval Rule
If you hit an ambiguity, destructive action, or design choice requiring user approval before continuing:
- STOP cleanly without guessing and begin a line with \`NEEDS APPROVAL:\` explaining the exact question, trade-offs, and recommended option.
- If the ticket turns out to be oversized for a single clean vertical slice, STOP cleanly before committing and begin a line with \`NEEDS SPLIT:\` proposing smaller, dependency-ordered vertical-slice tickets.
- Submit an approval card into the item chat:
  node ${cliRef} propose-update ${item.id} --mode approval --status in_progress${chatIdFlag} --append-note 'NEEDS APPROVAL: <exact question, trade-offs, and recommended option>' --author ${authorTag}`;
}

/**
 * Quick Work (`ticket action=work`) Implement prompt:
 * Commits locally on a feature/fix branch only; never auto-pushes, never opens a PR,
 * and never raises a Merge Approval Card. Hands back to user for manual delivery after
 * Independent Code Review (+ optional 1-cycle blocking fix).
 */
export function buildQuickWorkImplementPrompt({
  item,
  project,
  session,
  recentMessages = [],
  unreadAgentNotes = [],
  activeSiblings = [],
  cliPath,
  harnessId = 'agy',
  resumeChatId = '',
  hasReviewStage = true,
}) {
  const resolvedCli = cliPath || path.join(TOOL_ROOT, 'bin/handoff.js');
  const cliRef = /\s/.test(resolvedCli) ? `"${resolvedCli}"` : resolvedCli;
  const authorTag = `agent:${normalizeHarnessId(harnessId, 'agy')}`;
  const ctx = buildSharedItemContext({ item, project, session, resumeChatId });
  const chatIdFlag = ctx.effectiveChatId ? ` --chat-id ${ctx.effectiveChatId}` : '';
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

  const reviewStep = hasReviewStage
    ? `\nNote: Immediately after your local commit, the Handoff runner will run a fresh read-only **Independent Code Reviewer** (and at most 1 local fix cycle for verified blocking bugs) before handing back to the user for manual \`git push\` / PR / merge.`
    : '';
  const unreadNotesText = formatUnreadAgentNotesBlock(unreadAgentNotes);
  const unreadNotesBlock = unreadNotesText ? `\n\n${unreadNotesText}` : '';
  const activeSiblingsText = formatActiveSiblingsBlock(activeSiblings, {
    projectSlug: item?.project,
    cliRef,
  });
  const activeSiblingsBlock = activeSiblingsText ? `\n\n${activeSiblingsText}` : '';
  const worktreeGuardText = formatWorktreeBranchGuard(session);
  const worktreeGuardBlock = worktreeGuardText ? `\n\n${worktreeGuardText}` : '';
  const writableWorktreeBranch = getWritableWorktreeBranch(session);
  const branchStep1 = writableWorktreeBranch
    ? `1. Stay on your pre-checked-out isolated worktree branch \`${writableWorktreeBranch}\` off \`${ctx.targetBranch}\` (do NOT switch branches or run \`git checkout -b\`). Never commit directly to \`${ctx.targetBranch}\`, \`main\`, or \`master\`.`
    : `1. Create or switch to a clean feature/fix branch off \`${ctx.targetBranch}\` (e.g. \`${suggestedBranch}\`). Never commit directly to \`${ctx.targetBranch}\`, \`main\`, or \`master\`.`;

  return `You were dispatched by Handoff (session: ${session?.id || 'local'}) for item ${item.id}.

${ctx.summaryBlock}

User Message:
${ctx.userMsg}

Item Description:
${item.body || '(no description)'}${historyBlock}${unreadNotesBlock}${activeSiblingsBlock}${worktreeGuardBlock}

Action requested: QUICK WORK (LOCAL FEATURE-BRANCH COMMIT ONLY — MANUAL DELIVERY)
Implement the bug fix or feature described in this Handoff item (following any approved plan in the chat history):
${branchStep1}
2. Implement the solution cleanly and run relevant tests, syntax checks, and builds to verify your changes.
3. Commit your verified changes **locally** on your feature/fix branch and leave the working tree clean (\`git status --porcelain\` empty).
4. **Do NOT run \`git push\`, do NOT open a Pull Request (\`gh pr create\`), and do NOT call \`propose-merge\`.** Quick Work keeps remote delivery manual — stop after your local commit and report the branch name, commit SHA, and test results.${reviewStep}

${getDesignRubric('implement')}

${formatInterAgentBusGuidance({ cliRef, role: 'ticket_work' })}

If you run into an ambiguity, risky/destructive choice, or anything requiring user approval before proceeding:
- STOP cleanly without guessing and begin a line with \`NEEDS APPROVAL:\` explaining the exact question, trade-offs, and recommended option.
- If the ticket turns out to be oversized for a single clean vertical slice, STOP cleanly before committing and begin a line with \`NEEDS SPLIT:\` proposing smaller, dependency-ordered vertical-slice tickets.
- Submit an interactive approval card into the Handoff chat:
  node ${cliRef} propose-update ${item.id} --mode approval --status in_progress${chatIdFlag} --append-note 'NEEDS APPROVAL: <exact question, trade-offs, and recommended option>' --author ${authorTag}`;
}

/**
 * Stage 3 (Independent Review) prompt for runner-driven orchestration & Quick Work.
 * Runs read-only in a fresh session (often on a different harness/model than the Implementer).
 */
export function buildReviewStagePrompt({
  item,
  project,
  session,
  implementSummary = '',
  targetBranch = '',
  verificationEvidence = '',
}) {
  const ctx = buildSharedItemContext({ item, project, session });
  const baseBranch = targetBranch || ctx.targetBranch;
  const implSnippet = implementSummary
    ? `\n\n### Implementer Summary\n${String(implementSummary).slice(0, 2400)}`
    : '';
  const trimmedEvidence = String(verificationEvidence || '').trim();
  const boundedEvidence = trimmedEvidence ? truncateHeadTail(trimmedEvidence, 8000) : '';
  const evidenceBlock = boundedEvidence
    ? /^#{1,4}\s+Runner-Executed Verification Evidence\b/i.test(boundedEvidence)
      ? `\n\n${boundedEvidence}`
      : `\n\n### Runner-Executed Verification Evidence\n${boundedEvidence}`
    : '';
  const evidenceGuidance = evidenceBlock
    ? `\n5. Rely on the **Runner-Executed Verification Evidence** above as external ground truth for test/check results rather than unverified self-reported logs; if any required verification check failed, return \`VERDICT: CHANGES_REQUESTED\`.`
    : '';

  return `You are the **Independent Code Reviewer** (Stage 3 of Handoff Code Review, session: ${session?.id || 'local'}) for item ${item.id}.
This stage is strictly **READ-ONLY** — do NOT edit files or modify git state.
Prefer \`read_file\` and simple whitelisted read-only commands (e.g. \`git status\`, \`git diff\`, \`rg\`, \`ls\`, \`du -sh\`) over complex compound shell chains so tool calls are not denied.

${ctx.summaryBlock}

User Instruction:
${ctx.userMsg}

Item Description:
${item.body || '(no description)'}${implSnippet}${evidenceBlock}

---

### Review Instructions
1. Inspect the actual workspace changes using read-only commands (e.g. \`git status\`, \`git diff\`, \`git diff ${baseBranch}...HEAD\`, \`git log -n 5 --oneline\`) and read changed files as needed.
2. Verify against ${item.id}'s acceptance criteria and the Objective Two-Bucket Review Rubric below.
3. Start your final response with a single explicit verdict line:
   \`VERDICT: APPROVE\` or \`VERDICT: CHANGES_REQUESTED\`
4. Follow with a concise bulleted list of concrete findings (file + line + issue).${evidenceGuidance}

${getDesignRubric('review')}`;
}

/**
 * Bounded single-turn fix prompt when the Runner-Executed Verification Gate fails
 * after implementation or review fixes (FEAT-114).
 */
export function buildVerificationFixStagePrompt({
  item,
  project,
  session,
  verificationEvidence = '',
  cliPath,
  harnessId = 'agy',
  resumeChatId = '',
  localOnly = true,
}) {
  const resolvedCli = cliPath || path.join(TOOL_ROOT, 'bin/handoff.js');
  const cliRef = /\s/.test(resolvedCli) ? `"${resolvedCli}"` : resolvedCli;
  const ctx = buildSharedItemContext({ item, project, session, resumeChatId });
  const commitStep = localOnly
    ? `3. Commit your fixes **locally** to the feature branch and leave the working tree clean (\`git status --porcelain\` empty). Do NOT run \`git push\`, \`gh pr create\`, or \`propose-merge\` in this stage.`
    : `3. Commit your fixes to the feature branch and leave the working tree clean.`;

  return `You are the **Verification Fixer** (Runner-Executed Verification Gate Fix Turn, session: ${session?.id || 'local'}) for item ${item.id}.

The Handoff runner executed the target branch's deterministic verification commands (\`.handoff/verify.json\`) and observed failure(s):

${truncateHeadTail(verificationEvidence || '(no verification output)', 10000)}

---

### Fix Instructions
1. Diagnose and fix the root cause of every failing verification command above (do NOT weaken tests or bypass checks, and do NOT modify \`.handoff/verify.json\` expecting it to alter target-branch verification).
2. Re-run the failing verification commands locally and confirm they pass cleanly.
${commitStep}
4. Summarize the root cause, exact fix, and verification results in your final response. (Handoff CLI reference if needed for read-only context: \`${cliRef}\`, harness: \`${normalizeHarnessId(harnessId, 'agy')}\`, target branch: \`${ctx.targetBranch}\`.)

${getDesignRubric('review_fix')}`;
}

/**
 * Stage 3b (Review Fix Cycle) prompt when Independent Review returns CHANGES_REQUESTED.
 * Defaults to `localOnly = true` (commit fixes locally; push/PR run in Stage 4 Delivery for
 * `orchestrate`, or stay manual for Quick Work).
 */
export function buildReviewFixStagePrompt({
  item,
  project,
  session,
  reviewOutput = '',
  cliPath,
  harnessId = 'agy',
  resumeChatId = '',
  localOnly = true,
}) {
  const resolvedCli = cliPath || path.join(TOOL_ROOT, 'bin/handoff.js');
  const cliRef = /\s/.test(resolvedCli) ? `"${resolvedCli}"` : resolvedCli;
  const authorTag = `agent:${normalizeHarnessId(harnessId, 'agy')}-orchestrator`;
  const ctx = buildSharedItemContext({ item, project, session, resumeChatId });
  const chatIdFlag = ctx.effectiveChatId ? ` --chat-id ${ctx.effectiveChatId}` : '';

  const commitStep = localOnly
    ? `3. Commit your fixes **locally** to the feature branch and leave the working tree clean (\`git status --porcelain\` empty). Do NOT run \`git push\`, \`gh pr create\`, or \`propose-merge\` in this stage.`
    : `3. Commit your fixes to the feature branch and push to \`origin\` (NEVER force-push \`${ctx.targetBranch}\` or \`main\`).`;

  const postFixStep = localOnly
    ? session?.action === 'work'
      ? `4. Stop cleanly after your local commit so the user can manually push, open a PR, and merge.`
      : `4. Do NOT call \`propose-merge\` yourself — after review completes, the Handoff runner will execute the Delivery stage, run the PR/Merge Readiness Check, and submit the Merge Approval Card automatically.`
    : ctx.deliveryPolicy === 'branch_only'
      ? `4. If you already submitted a Handoff proposal, you may leave a concise update note via:
   node ${cliRef} propose-update ${item.id} --status in_progress${ctx.sourceBranch ? ` --branch ${ctx.sourceBranch}` : ''}${chatIdFlag} --append-note 'Addressed independent code review findings in commit <sha>. Verification: <tests passed>.' --author ${authorTag}`
      : `4. Do NOT call \`propose-merge\` yourself — after your fix turn finishes, the Handoff runner will automatically submit the Merge Approval card with the final branch, HEAD SHA, PR URL, and Reviewer Verdict.`;

  return `You are the **Review Fixer** (Stage 3b of Handoff Code Review, session: ${session?.id || 'local'}) for item ${item.id}.

The Independent Code Reviewer returned **CHANGES_REQUESTED** with the following findings:

${truncateHeadTail(reviewOutput || '(no review output)', 12000)}

---

### Fix Instructions
1. Address every verified blocking bug, regression, security issue, complexity/I/O defect, or missing test identified above.
2. Re-run the repository's tests and verification checks and confirm everything passes.
${commitStep}
${postFixStep}
5. Summarize the exact fixes, any declined false positives with evidence, and test results in your final response.

${getDesignRubric('review_fix')}`;
}

/**
 * Stage 4 (Delivery) prompt for runner-driven `orchestrate`, executed strictly AFTER
 * Stage 3 Independent Code Review (+ bounded Stage 3b fix loop) completes.
 */
export function buildDeliveryStagePrompt({
  item,
  project,
  session,
  sourceBranch = '',
  codePr = '',
  reviewVerdict = '',
  fixCyclesCompleted = 0,
  cliPath,
  harnessId = 'agy',
  resumeChatId = '',
}) {
  const resolvedCli = cliPath || path.join(TOOL_ROOT, 'bin/handoff.js');
  const cliRef = /\s/.test(resolvedCli) ? `"${resolvedCli}"` : resolvedCli;
  const authorTag = `agent:${normalizeHarnessId(harnessId, 'agy')}-orchestrator`;
  const ctx = buildSharedItemContext({ item, project, session, resumeChatId });
  const chatIdFlag = ctx.effectiveChatId ? ` --chat-id ${ctx.effectiveChatId}` : '';
  const activeBranch = String(sourceBranch || ctx.sourceBranch || '<your-branch>').trim();
  const activePr = String(codePr || ctx.effectivePr || '').trim();
  const verdictText = reviewVerdict
    ? `${reviewVerdict}${fixCyclesCompleted > 0 ? ` (after ${fixCyclesCompleted} fix cycle${fixCyclesCompleted > 1 ? 's' : ''})` : ''}`
    : 'SKIPPED';

  const deliveryInstructions =
    ctx.deliveryPolicy === 'branch_only'
      ? `1. Verify the working tree is clean (\`git status --porcelain\` empty) on feature branch \`${activeBranch}\` (NEVER commit to or push \`${ctx.targetBranch}\`, \`main\`, or \`master\`).
2. Push your verified feature branch to \`origin\` via \`git push -u origin ${activeBranch}\` (non-force only; do NOT open a Pull Request — \`delivery_policy\` is \`branch_only\`).
3. Keep ${item.id} in \`in_progress\` (do NOT mark \`done\`) and submit a batch checkpoint proposal (use single quotes, avoid backticks/shell expansions):
   node ${cliRef} propose-update ${item.id} --status in_progress --branch ${activeBranch}${chatIdFlag} --append-note 'Orchestrated Batch Checkpoint: Branch ${activeBranch} (<sha>), Reviewer Verdict: ${verdictText}, Verification: <commands & results>' --author ${authorTag}
4. Report the pushed branch name and final HEAD SHA in your response.`
      : `1. Verify the working tree is clean (\`git status --porcelain\` empty) on feature branch \`${activeBranch}\` (NEVER push \`${ctx.targetBranch}\`, \`main\`, or \`master\`).
2. Push your verified feature branch to \`origin\` via \`git push -u origin ${activeBranch}\` (non-force only).
3. When \`gh\` is authenticated, ${activePr ? `update existing Pull Request ${activePr} via \`gh pr edit\` (or verify it targets \`${ctx.targetBranch}\`)` : `open (or update) a Pull Request targeting \`${ctx.targetBranch}\` via \`gh pr create --base ${ctx.targetBranch} --head ${activeBranch} --title '<title>' --body '<concise summary, Reviewer Verdict: ${verdictText}, and verification results>'\``} and include the exact PR URL in your final response. Run \`git push\` and \`gh pr create\` / \`gh pr edit\` as separate standalone commands (never chain with \`&&\` when \`--body\` is multiline), prefer single-quoted \`--body '...'\`, and avoid \`--body-file\` or heredocs (\`<<EOF\`).
4. Keep ${item.id} in \`in_progress\` and do NOT call \`propose-merge\` — immediately after this stage finishes, the Handoff runner will execute a deterministic **PR/Merge Readiness Check** (clean tree, remote HEAD match, open mergeable PR, reviewer verdict) and submit the Merge Approval Card automatically.`;

  return `You are in **Stage 4 — Delivery** (Handoff Unified Orchestration, session: ${session?.id || 'local'}) for item ${item.id}.
Implementation and Independent Code Review (Verdict: \`${verdictText}\`) are complete.

${ctx.summaryBlock}
- Active feature branch: ${activeBranch}${activePr ? `\n- Existing PR: ${activePr}` : ''}

---

### Delivery Instructions
${deliveryInstructions}`;
}

/**
 * Truncate long plan text while preserving both the leading context (e.g. External Research)
 * and the trailing section (e.g. Proposed Ticket Breakdown). Output never exceeds `maxChars`.
 */
export function truncateHeadTail(text, maxChars, { tailRatio = 0.35 } = {}) {
  const raw = String(text ?? '');
  const limit = Math.max(0, Math.floor(Number(maxChars) || 0));
  if (limit === 0) return '';
  if (raw.length <= limit) return raw;

  const ratio = Number.isFinite(tailRatio) ? Math.min(0.8, Math.max(0.1, tailRatio)) : 0.35;
  const formatMarker = (omitted) => `\n\n...[${omitted} chars omitted]...\n\n`;
  const maxMarkerLen = formatMarker(raw.length).length;
  if (limit <= maxMarkerLen + 16) {
    return raw.slice(0, limit);
  }

  const budget = limit - maxMarkerLen;
  const tailChars = Math.max(1, Math.floor(budget * ratio));
  const headChars = Math.max(1, budget - tailChars);
  const omitted = Math.max(0, raw.length - headChars - tailChars);
  const marker = formatMarker(omitted);
  return `${raw.slice(0, headChars)}${marker}${raw.slice(raw.length - tailChars)}`;
}

const PLAN_REVIEW_MAX_CHARS = 48000;

function extractMarkdownHeadingOutline(text, { maxHeadings = 80, maxChars = 4000 } = {}) {
  const lines = String(text ?? '').split(/\r?\n/);
  const headings = [];
  let inFence = false;
  for (const line of lines) {
    if (/^\s*(`{3,}|~{3,})/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = line.match(/^\s*(#{1,4})\s+(.+?)\s*$/);
    if (match) {
      const level = match[1].length;
      const indent = '  '.repeat(Math.max(0, level - 1));
      headings.push(`${indent}- ${match[1]} ${match[2]}`);
      if (headings.length >= maxHeadings) break;
    }
  }
  if (headings.length === 0) return '';
  const joined = headings.join('\n');
  return joined.length > maxChars ? `${joined.slice(0, maxChars - 1)}…` : joined;
}

/**
 * Stage 2 (Independent Plan Review) prompt for ticket action=plan, orchestrate Stage 1b,
 * and Workspace/Project Agent Research & Plan (planScope='agent').
 * Runs read-only in a fresh session on the configured review harness/model.
 */
export function buildPlanReviewStagePrompt({
  item,
  project,
  session,
  proposedPlan = '',
  planScope = '',
}) {
  const ctx = buildSharedItemContext({ item, project, session });
  const isAgentPlan = planScope ? planScope === 'agent' : item?.type === 'agent';
  const rawPlan = String(proposedPlan || '(no plan output)');
  let planSnippet = rawPlan;
  if (rawPlan.length > PLAN_REVIEW_MAX_CHARS) {
    const outline = extractMarkdownHeadingOutline(rawPlan);
    const outlineBlock = outline
      ? `#### Full Plan Heading Outline (Middle-Section Visibility)\n${outline}\n\n`
      : '';
    const bodyBudget = Math.max(1000, PLAN_REVIEW_MAX_CHARS - outlineBlock.length);
    planSnippet = `${outlineBlock}${truncateHeadTail(rawPlan, bodyBudget, { tailRatio: 0.4 })}`;
  }

  if (isAgentPlan) {
    return `You are the **Independent Plan Reviewer** (Stage 2 of Handoff Agent Research & Plan Review, session: ${session?.id || 'local'}) for ${item.id}.
This stage is strictly **READ-ONLY** — do NOT edit files, create branches, modify git state, or call Handoff triage/dispatch CLI commands (\`propose-create\`, \`propose-update\`, \`propose-dispatch\`, \`dispatch\`).
Prefer \`read_file\` and simple whitelisted read-only commands (e.g. \`ls\`, \`rg\`, \`find\`, \`du -sh\`, \`git log\`) over complex compound shell chains so tool calls are not denied.

${ctx.summaryBlock}

User Instruction:
${ctx.userMsg}

---

### Stage 1 Research & Plan Proposal
${planSnippet}

---

### Agent Plan Review Instructions
1. Audit external research claims, citations (dates, versions, verifiable URLs), recency/version accuracy, and methodology fit for our stack — use available read-only web search to verify contested external claims, and flag any unverified/fabricated citations or missing unavailability disclosures.
2. Fact-check the architecture plan across the actual repository (and any mapped workspace repositories) using strictly read-only commands and file reads: verify cited file paths, symbols, existing helpers/modules to reuse, cross-repo impacts, state/schema invariants, and repo \`AGENTS.md\` constraints.
3. Audit the **Proposed Ticket Breakdown**: check ticket boundaries, overlaps, dependency ordering, project/type/priority accuracy, and \`branch_only\` vs \`pr_approval\` delivery ordering against the Objective Agent Research & Plan Review Rubric below.
4. Start your final response with a single explicit verdict line:
   \`VERDICT: APPROVE\` or \`VERDICT: CHANGES_REQUESTED\`
5. Follow with a concise bulleted list of concrete findings (external claim/citation flaws, exact repos/file paths, symbols, cross-repo impacts, or ticket breakdown flaws).

${getDesignRubric('agent_plan_review')}`;
  }

  return `You are the **Independent Plan Reviewer** (Stage 1b/2 of Handoff Plan Review, session: ${session?.id || 'local'}) for item ${item.id}.
This stage is strictly **READ-ONLY** — do NOT edit files, create branches, or modify git state.
Prefer \`read_file\` and simple whitelisted read-only commands (e.g. \`ls\`, \`rg\`, \`find\`, \`du -sh\`, \`git log\`) over complex compound shell chains so tool calls are not denied.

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
1. Fact-check the proposed plan against the live branch codebase (and any approved parent Agent Research & Plan baseline context in the ticket) using read-only commands and file reads: verify cited file paths, symbols, existing helpers/modules to reuse, schema/store/test parity points, and repo \`AGENTS.md\` constraints.
2. Verify any contested external API/protocol/RFC/library claims or URLs via available read-only web search; flag unverified/fabricated citations or missing web-tool unavailability disclosures.
3. Evaluate solution optimality, YAGNI discipline, state invariants, failure modes, and testability against ${item.id}'s requirements and the Objective Plan Review Rubric below.
4. Start your final response with a single explicit verdict line:
   \`VERDICT: APPROVE\` or \`VERDICT: CHANGES_REQUESTED\`
5. Follow with a concise bulleted list of concrete findings (exact file paths, symbols, external citation flaws, or missing plan steps).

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
  planScope = '',
}) {
  const ctx = buildSharedItemContext({ item, project, session, resumeChatId });
  const isAgentPlan = planScope ? planScope === 'agent' : item?.type === 'agent';
  const originalPlanSection =
    !ctx.effectiveChatId && proposedPlan
      ? `\n\n### Original Stage 1 Proposed Plan\n${truncateHeadTail(proposedPlan, 16000)}`
      : '';

  if (isAgentPlan) {
    return `You are the **Plan Reviser** (Stage 2b of Handoff Agent Research & Plan Review, session: ${session?.id || 'local'}) for ${item.id}.
This stage remains strictly **READ-ONLY** — do NOT edit files, create branches, commit changes, or call Handoff triage/dispatch CLI commands (\`propose-create\`, \`propose-update\`, \`propose-dispatch\`, \`dispatch\`).

The Independent Plan Reviewer returned **CHANGES_REQUESTED** with the following findings:

${truncateHeadTail(planReviewOutput || '(no review output)', 12000)}${originalPlanSection}

---

### Revision Instructions
1. Address every verified blocking finding above while keeping the architecture and ticket breakdown surgical and YAGNI-aligned.
2. Preserve and strengthen verified external citations (dates, versions, verifiable URLs), removing or replacing any stale, inaccurate, or unverified citations flagged by the reviewer (or disclosing honestly when web tools were unavailable).
3. Output the **complete, finalized Markdown Research & Plan and Proposed Ticket Breakdown** (not just a diff or delta) so it can be presented directly to the user on the Agent Plan Card.
4. If you decline any false-positive or speculative finding, include a concise note with file/line or source evidence explaining why.

${getDesignRubric('plan_revision')}`;
  }

  return `You are the **Plan Reviser** (Stage 2b of Handoff Plan Review, session: ${session?.id || 'local'}) for item ${item.id}.
This stage remains strictly **READ-ONLY** — do NOT edit files, create branches, commit changes, or run the handoff CLI.

The Independent Plan Reviewer returned **CHANGES_REQUESTED** with the following findings:

${truncateHeadTail(planReviewOutput || '(no review output)', 12000)}${originalPlanSection}

---

### Revision Instructions
1. Address every verified blocking finding above while keeping the design surgical and YAGNI-aligned.
2. Output the **complete, finalized Markdown implementation plan** (not just a diff or delta) so it can be presented directly to the user or passed to Stage 2 Implementer.
3. If you decline any false-positive or speculative finding, include a concise note with file/line evidence explaining why.

${getDesignRubric('plan_revision')}`;
}

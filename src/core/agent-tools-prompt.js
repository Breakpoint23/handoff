import path from 'node:path';
import { TOOL_ROOT } from './config.js';
import {
  ITEM_AGENT_TYPE,
  ITEM_QA_AGENT_TYPE,
  DEFAULT_DELIVERY_POLICY,
  normalizeDeliveryPolicy,
  normalizeBatchItems,
} from './markdown.js';
import { DEFAULT_HARNESS_ID, normalizeHarnessId } from './harnesses/index.js';
import { buildOrchestratorPrompt, buildQuickWorkImplementPrompt } from './orchestrator.js';
import { getDesignRubric } from './design-rubric.js';
import { buildProjectAgentPrompt } from './project-agent.js';
import {
  formatUnreadAgentNotesBlock,
  formatInterAgentBusGuidance,
  formatActiveSiblingsBlock,
  formatWorktreeBranchGuard,
} from './agent-bus.js';

function resolveCliRef(cliRef) {
  const raw = String(cliRef || '').trim();
  if (!raw) {
    const fallback = path.join(TOOL_ROOT, 'bin/handoff.js');
    return /\s/.test(fallback) ? `"${fallback}"` : fallback;
  }
  if (/^".*"$/.test(raw) || /^'.*'$/.test(raw)) return raw;
  return /\s/.test(raw) ? `"${raw}"` : raw;
}

const TICKET_MODES_GUIDE = `   - **Unified 4-Mode Ticket Workflow & Two-Level Planning (standard defaults: \`orchestrate\` or \`plan\`):**
     - **Two-Level Planning:** Workspace/Project Agent **Research & Plan** owns macro architecture and ordered ticket decomposition; downstream Ticket \`plan\` / \`orchestrate\` Stage 1 owns file-exact micro implementation planning grounded in live branch state (zero-call by default using the macro baseline, pull-on-ambiguity via Inter-Agent Bus once available).
     - \`orchestrate\` (**Run Pipeline**, default for implementation): Stage 1 micro Plan (skipped automatically by \`hasExistingPlan()\` only when a finalized \`### Implementation Plan\` / \`### Proposed Plan\` / \`### Approved Architecture Plan\` heading or plan message already exists) → Implement → Independent Code Review → Push/PR → PR/Merge Readiness Check → Merge Approval Gate.
     - \`plan\` (**Plan First**): Investigate live branch state and propose a reviewed file-exact micro plan card before editing code; approving the plan card continues directly into \`orchestrate\` (\`delivery_policy=pr_approval\`).
     - \`work\` (**Quick Work**): Implement + Independent Code Review on a local branch with manual push/PR (use only when local-only work without PR delivery is explicitly wanted).
     - \`message\` (**Chat**): Follow-up discussion in the linked ticket thread.
     - \`merge\` (**Merge (Manual)**, secondary fallback): Normally triggered automatically by approving a Merge Approval card.`;

function formatParallelVsStackedGuidance({ cliRef, mcpEnabled }) {
  const askRef = mcpEnabled
    ? `\`handoff_ask\` (CLI fallback: \`node ${cliRef} ask <AGENT-ID> '<question>'\`)`
    : `\`node ${cliRef} ask <AGENT-ID> '<question>'\``;
  const prPolicy = mcpEnabled ? '`deliveryPolicy: "pr_approval"`' : '`--delivery-policy pr_approval`';
  const branchPolicy = mcpEnabled ? '`deliveryPolicy: "branch_only"`' : '`--delivery-policy branch_only`';
  return `   - **Parallel Worktrees vs. Stacked Single-Branch Batches:**
     - **Parallel Worktrees** (when opted in on the project): use separate branches with ${prPolicy} for unrelated tickets touching disjoint files and without competing \`src/db/migrations/NNN_*.sql\` numbers; escalate any sibling contract/file clash hub-and-spoke via ${askRef}.
     - **Stacked Single-Branch Batches:** use one shared \`code_branch\` with ${branchPolicy} on intermediate tickets and \`pr_approval\` (plus \`--batch-items\`) on the final ticket for dependent tickets, overlapping files, shared contracts, or ordered SQL migrations.`;
}

function formatTicketBlockerRule({ cliRef, mcpEnabled, itemId, chatIdFlag, authorTag }) {
  const cliCmd = `node ${cliRef} propose-update ${itemId} --mode approval --status in_progress${chatIdFlag ? ` ${chatIdFlag}` : ''} --append-note 'NEEDS APPROVAL: <exact question, trade-offs, and recommended option>' --author ${authorTag}`;
  if (mcpEnabled) {
    return `If you run into an ambiguity, risky/destructive choice, or anything requiring user approval before proceeding:
- STOP cleanly without guessing.
- Submit an interactive approval card into the Handoff chat via \`handoff_propose_update\` (\`itemId: "${itemId}"\`, \`mode: "approval"\`, \`status: "in_progress"\`, \`appendNote: "NEEDS APPROVAL: <exact question, trade-offs, and recommended option>"\`, \`author: "${authorTag}"\`) — CLI fallback:
  ${cliCmd}`;
  }
  return `If you run into an ambiguity, risky/destructive choice, or anything requiring user approval before proceeding:
- STOP cleanly without guessing.
- Submit an interactive approval card into the Handoff chat:
  ${cliCmd}`;
}

/**
 * Unified Handoff tool & Inter-Agent Bus guidance builder consumed by both
 * Project/Workspace Agents and Runner ticket sessions.
 *
 * Roles:
 * - 'advisor': Workspace/Project Agent (dispatchPolicy = 'approval' by default)
 * - 'direct':  Workspace/Project Agent with direct dispatch enabled
 * - 'plan':    Read-only Workspace/Project Agent Research & Plan
 * - 'ticket':  Item/ticket sessions (action: 'plan' | 'work' | 'message' | 'merge')
 *
 * When `mcpEnabled` is false (default), renders CLI-first guidance preserving
 * backward compatibility. When `mcpEnabled` is true, prefers native `handoff_*`
 * MCP tools with `node ${cliRef} ...` CLI fallback.
 */
export function formatHandoffToolGuidance({
  cliRef,
  mcpEnabled = false,
  role = 'advisor',
  dispatchPolicy = 'approval',
  item = null,
  action = '',
  chatId = '',
  sourceBranch = '',
  authorTag = '',
} = {}) {
  const ref = resolveCliRef(cliRef);
  const normalizedRole = String(role || 'advisor').trim().toLowerCase();
  const effectiveDispatchPolicy =
    normalizedRole === 'direct'
      ? 'direct'
      : String(dispatchPolicy || 'approval').trim().toLowerCase() === 'direct'
        ? 'direct'
        : 'approval';
  const itemId = String(item?.id || '<ITEM-ID>').trim() || '<ITEM-ID>';
  const projectSlug = String(item?.project || '<project-slug>').trim() || '<project-slug>';
  const isWorkspace =
    projectSlug === 'general' || itemId.toUpperCase() === 'AGENT-WORKSPACE';
  const normalizedAction = String(action || '').trim().toLowerCase();
  const effectiveChatId = String(chatId || '').trim();
  const chatIdFlag = effectiveChatId ? `--chat-id ${effectiveChatId}` : '';
  const effectiveSourceBranch = String(sourceBranch || '').trim();
  const effectiveAuthorTag =
    String(authorTag || `agent:${DEFAULT_HARNESS_ID}`).trim() || `agent:${DEFAULT_HARNESS_ID}`;

  if (normalizedRole === 'plan') {
    if (mcpEnabled) {
      return `## Available Read-Only Handoff Tools (MCP Preferred, CLI Fallback)
Prefer native Handoff MCP tools (\`handoff_*\`) when available; fall back to \`node ${ref} ...\` only if an MCP tool is unavailable.

1. **Inspect any item, project, or status (read-only):**
   - MCP: \`handoff_projects\`, \`handoff_list\`${isWorkspace ? '' : ` (project: \`${projectSlug}\`)`}, \`handoff_show\`, \`handoff_status\`, \`handoff_proposals\`
   - Knowledge Graph (read-only): \`handoff_graph_query\` (FTS + 2-hop PPR context pack before broad repo scans), \`handoff_note_read\` (read vault note + frontmatter/backlinks), \`handoff_graph_impact\` (blast-radius from item ID or code path across imports, QA features & ADRs)
   - CLI fallback:
     - node ${ref} list ${isWorkspace ? '' : `--project ${projectSlug} `}--json
     - node ${ref} show <ITEM-ID>
     - node ${ref} status
2. **No Premature Ticket Creation or Dispatch:**
   - Do NOT call \`handoff_propose_create\`, \`handoff_propose_update\`, \`handoff_propose_note_update\`, \`handoff_propose_dispatch\`, \`handoff_propose_merge\`, or \`handoff_dispatch\` (or CLI \`propose-create\`, \`propose-update\`, \`propose-dispatch\`, \`dispatch\`) during Research & Plan. Those commands are blocked until Independent Plan Review completes and the user approves **Create Tickets from Plan** on the Agent Plan Card.

### Inter-Agent Bus (Read-Only Planning — MCP Preferred, CLI Fallback)
- **ask (pull-on-ambiguity Q&A):** Stay zero-call when local context suffices; use \`handoff_ask\` (CLI fallback: \`node ${ref} ask <AGENT-ID> '<question>' [--timeout 90]\`) only when a cross-project fact is unclear.
- \`handoff_notify\` / \`notify\` and \`handoff_delegate\` / \`delegate\` are blocked during Research & Plan.`;
    }

    const commandsSection = `## Available Read-Only Handoff Inspection Commands
1. **Inspect any item, project, or status (read-only):**
   - node ${ref} list ${isWorkspace ? '' : `--project ${projectSlug} `}--json
   - node ${ref} show <ITEM-ID>
   - node ${ref} status
2. **No Premature Ticket Creation or Dispatch:**
   - Do NOT call \`propose-create\`, \`propose-update\`, \`propose-dispatch\`, or \`dispatch\` during Research & Plan. Those commands are blocked until Independent Plan Review completes and the user approves **Create Tickets from Plan** on the Agent Plan Card.`;
    const busGuidanceBlock = formatInterAgentBusGuidance({
      cliRef: ref,
      role: 'agent_plan',
    });
    return `${commandsSection}\n\n${busGuidanceBlock}`;
  }

  if (normalizedRole === 'ticket') {
    const blockerRule = formatTicketBlockerRule({
      cliRef: ref,
      mcpEnabled: Boolean(mcpEnabled),
      itemId,
      chatIdFlag,
      authorTag: effectiveAuthorTag,
    });

    if (normalizedAction === 'plan') {
      if (mcpEnabled) {
        return `### Handoff Tools & Inter-Agent Bus (Read-Only Planning — MCP Preferred, CLI Fallback)
Prefer native Handoff MCP read-only tools when available; fall back to \`node ${ref} ...\` only if an MCP tool is unavailable:
- **Inspect:** \`handoff_projects\`, \`handoff_list\`, \`handoff_show\`, \`handoff_status\`, \`handoff_proposals\` (CLI fallback: \`node ${ref} list|show|status|proposals\`).
- **Knowledge Graph (read-only):** \`handoff_graph_query\` (FTS + 2-hop PPR context pack before broad scans), \`handoff_note_read\` (read note + frontmatter/backlinks), \`handoff_graph_impact\` (blast-radius from item ID or code path across imports, QA features & ADRs).
- **ask (pull-on-ambiguity Q&A):** Stay zero-call by default; use \`handoff_ask\` (CLI fallback: \`node ${ref} ask <AGENT-ID> '<question>' [--timeout 90]\`) only to resolve genuine cross-project or parent-plan ambiguity.
- Mutating, proposal, dispatch, and bus-write tools (\`handoff_propose_create\`, \`handoff_propose_update\`, \`handoff_propose_note_update\`, \`handoff_propose_dispatch\`, \`handoff_propose_merge\`, \`handoff_dispatch\`, \`handoff_notify\`, \`handoff_delegate\`) and their CLI equivalents are blocked during read-only planning.`;
      }
      return formatInterAgentBusGuidance({
        cliRef: ref,
        role: 'ticket_plan',
      });
    }

    if (normalizedAction === 'merge') {
      return blockerRule;
    }

    if (mcpEnabled) {
      const proposeUpdateCli = `node ${ref} propose-update ${itemId}${chatIdFlag ? ` ${chatIdFlag}` : ''}${effectiveSourceBranch ? ` --branch ${effectiveSourceBranch}` : ''} --append-note '<concise summary>' --author ${effectiveAuthorTag}`;
      return `### Handoff Tools & Inter-Agent Bus (MCP Preferred, CLI Fallback)
Prefer native Handoff MCP tools (\`handoff_*\`) when available; fall back to \`node ${ref} ...\` only if an MCP tool is unavailable:
- **Inspect:** \`handoff_projects\`, \`handoff_list\`, \`handoff_show\`, \`handoff_status\`, \`handoff_proposals\` (CLI fallback: \`node ${ref} list|show|status|proposals\`).
- **Knowledge Graph:** \`handoff_graph_query\` (FTS + 2-hop PPR context pack before broad scans), \`handoff_note_read\` (read note + frontmatter/backlinks), \`handoff_graph_impact\` (blast-radius from item ID or code path across imports, QA features & ADRs), and \`handoff_propose_note_update\` (submit approval-gated \`mode="note_update"\` edits for human notes in \`projects/\`, \`_shared/\`, or \`_daily/\` — never \`_handoff/\` or \`_agent/\`).
- **Propose updates / merge cards:** \`handoff_propose_update\` (\`itemId: "${itemId}"\`${effectiveSourceBranch ? `, branch: "${effectiveSourceBranch}"` : ''}), \`handoff_propose_merge\` (CLI fallback: \`${proposeUpdateCli}\`).
- **notify (async default):** Leave a non-blocking peer note without waking target agents via \`handoff_notify\` (CLI fallback: \`node ${ref} notify <TARGET-ID> '<note>'\`).
- **ask (pull-on-ambiguity Q&A):** Query an \`AGENT-*\` channel read-only only when cross-project details are unclear via \`handoff_ask\` (CLI fallback: \`node ${ref} ask <AGENT-ID> '<question>' [--timeout 90]\`).
- \`handoff_delegate\` / \`delegate\` is reserved for Workspace/Project \`AGENT-*\` channels.

${blockerRule}`;
    }

    const busGuidanceBlock = formatInterAgentBusGuidance({
      cliRef: ref,
      role: 'ticket_work',
    });
    return `${busGuidanceBlock}\n\n${blockerRule}`;
  }

  // Workspace / Project Agent coordinator roles ('advisor' or 'direct')
  const workspaceInitSection = isWorkspace
    ? `\n4. **Start & map a new project on the VPS (uses \`gh\` CLI, places repo sibling to Handoff, registers in DB, and hot-maps on the runner):**
   - New project with private GitHub repo: node ${ref} init-project --name '<Project Name>' --description '<short description>' --private --json
   - Clone existing GitHub repo: node ${ref} init-project --name '<Project Name>' --repo '<owner/repo>' --json
   - Local git repo only: node ${ref} init-project --name '<Project Name>' --local-only --json
   - Queue provisioning on the VPS runner remotely: node ${ref} init-project --name '<Project Name>' --private --remote --json`
    : '';

  const parallelVsStackedGuide = formatParallelVsStackedGuidance({
    cliRef: ref,
    mcpEnabled: Boolean(mcpEnabled),
  });

  if (mcpEnabled) {
    const mcpDispatchInstructions =
      effectiveDispatchPolicy === 'direct'
        ? `3. **Dispatching Item Agents (Direct Dispatch Enabled — User Can Override/Stop Anytime):**
${TICKET_MODES_GUIDE}
${parallelVsStackedGuide}
   - Default to \`action: "orchestrate"\` (\`--action orchestrate\`, Run Pipeline) for implementation or \`action: "plan"\` (\`--action plan\`, Plan First) when upfront design alignment is needed:
     - MCP: \`handoff_dispatch\` (\`itemId\`, \`action: "orchestrate"|"plan"|"work"|"message"|"merge"\`, optional \`deliveryPolicy: "pr_approval"|"branch_only"\`, \`message\`)
     - CLI fallback: \`node ${ref} dispatch <ITEM-ID> --action orchestrate|plan|work|message|merge [--delivery-policy pr_approval|branch_only] --message '<clear instructions>'\`
   - For multi-ticket batches on a shared/stacked branch, pass \`deliveryPolicy: "branch_only"\` (\`--delivery-policy branch_only\`) on intermediate tickets and keep the default \`pr_approval\` on the final ticket so a single PR and Merge Approval card is raised at batch completion.
   - For risky, expensive, or ambiguous dispatches (like \`merge\` or unrequested implementation), prefer proposing a Dispatch Card via \`handoff_propose_dispatch\` (CLI fallback: \`node ${ref} propose-dispatch <ITEM-ID> --action orchestrate|plan|work|message|merge [--delivery-policy pr_approval|branch_only] --from-item ${itemId} --message '<why & instructions>' --author agent:project\`).`
        : `3. **Dispatching Item Agents (Ask via Dispatch Card — Default):**
${TICKET_MODES_GUIDE}
${parallelVsStackedGuide}
   - You have dispatching power via **Dispatch Cards** that appear right in this chat so the user can approve, override the action (e.g., switch between \`orchestrate\` Run Pipeline and \`plan\` Plan First), or dismiss before anything runs. Default to \`action: "orchestrate"\` (\`--action orchestrate\`, Run Pipeline) or \`action: "plan"\` (\`--action plan\`, Plan First) rather than legacy unreviewed \`work\`:
     - MCP: \`handoff_propose_dispatch\` (\`targetItemId\`, \`action: "orchestrate"|"plan"|"work"|"message"|"merge"\`, optional \`deliveryPolicy: "pr_approval"|"branch_only"\`, \`fromItemId: "${itemId}"\`, \`message\`, \`author: "agent:project"\`)
     - CLI fallback: \`node ${ref} propose-dispatch <ITEM-ID> --action orchestrate|plan|work|message|merge [--delivery-policy pr_approval|branch_only] --from-item ${itemId} --message '<concise rationale & instructions>' --author agent:project\`
   - For multi-ticket batches on a shared/stacked branch, pass \`deliveryPolicy: "branch_only"\` (\`--delivery-policy branch_only\`) on intermediate tickets and keep the default \`pr_approval\` on the final ticket so a single PR and Merge Approval card is raised at batch completion.
   - Do NOT call \`handoff_dispatch\` or \`handoff dispatch\` directly unless the user enables Direct Dispatch in this agent's Dispatch Policy (direct dispatch is automatically blocked while Ask via Dispatch Card is active).`;

    return `## Available Handoff Coordinator Tools (MCP Preferred, CLI Fallback)
Prefer native Handoff MCP tools (\`handoff_*\`) when available; fall back to \`node ${ref} ...\` only if an MCP tool is unavailable (when using CLI fallback, use single quotes around text flags and avoid backticks or shell expansions inside single-quoted values; single-quoted multiline Markdown is allowed on standalone \`propose-*\` and \`dispatch\` commands; never chain/pipe multiline commands or use double-quoted newlines):

1. **Inspect any item or project in detail:**
   - MCP: \`handoff_projects\`, \`handoff_list\`${isWorkspace ? '' : ` (project: \`${projectSlug}\`)`}, \`handoff_show\`, \`handoff_status\`, \`handoff_proposals\`
   - Knowledge Graph (read-only): \`handoff_graph_query\` (FTS + 2-hop PPR context pack before broad scans), \`handoff_note_read\` (read note + frontmatter/backlinks), \`handoff_graph_impact\` (blast-radius from item ID or code path across imports, QA features & ADRs)
   - CLI fallback:
     - node ${ref} list ${isWorkspace ? '' : `--project ${projectSlug} `}--json
     - node ${ref} show <ITEM-ID>
     - node ${ref} status
2. **Triage ideas into new Bugs/Features & propose updates (posts inline approval card in this chat):**
   - MCP: \`handoff_propose_create\` (\`project: "${isWorkspace ? '<project-slug>' : projectSlug}"\`, \`fromItemId: "${itemId}"\`, \`author: "agent:project"\`), \`handoff_propose_update\`, \`handoff_propose_note_update\` (propose human-zone note edits in \`projects/\`, \`_shared/\`, or \`_daily/\`), \`handoff_propose_merge\`
   - CLI fallback:
     - node ${ref} propose-create --project ${isWorkspace ? '<project-slug>' : projectSlug} --type bug|feature --title '<short title>' --priority low|medium|high|critical --status todo --from-item ${itemId} --body '<clear description>' --author agent:project
     - node ${ref} propose-update <ITEM-ID> --status <status> --priority <priority> --append-note '<note>' --author agent:project
${mcpDispatchInstructions}${workspaceInitSection}

### Inter-Agent Bus (Cross-Project Coordination — MCP Preferred, CLI Fallback)
- **notify (async default):** Leave a non-blocking peer note on any item/agent without waking it via \`handoff_notify\` (CLI fallback: \`node ${ref} notify <TARGET-ID> '<note>'\`).
- **ask (pull-on-ambiguity Q&A):** Query another \`AGENT-*\` channel read-only only when cross-project facts are unclear (stay zero-call when local context suffices) via \`handoff_ask\` (CLI fallback: \`node ${ref} ask <AGENT-ID> '<question>' [--timeout 90]\`).
- **delegate (Workspace/Project coordination):** Hand off a goal to another \`AGENT-*\` channel via \`handoff_delegate\` (CLI fallback: \`node ${ref} delegate <AGENT-ID> '<goal>'\`; respects caller∩target dispatch policy; runs target in Advisor sandbox without escalation, or raises a Dispatch Card when either side requires approval).`;
  }

  const dispatchInstructions =
    effectiveDispatchPolicy === 'direct'
      ? `3. **Dispatching Item Agents (Direct Dispatch Enabled — User Can Override/Stop Anytime):**
${TICKET_MODES_GUIDE}
${parallelVsStackedGuide}
   - Default to \`--action orchestrate\` (Run Pipeline) for implementation or \`--action plan\` (Plan First) when upfront design alignment is needed:
     node ${ref} dispatch <ITEM-ID> --action orchestrate|plan|work|message|merge [--delivery-policy pr_approval|branch_only] --message '<clear instructions>'
   - For multi-ticket batches on a shared/stacked branch, pass \`--delivery-policy branch_only\` on intermediate tickets and keep the default \`pr_approval\` on the final ticket so a single PR and Merge Approval card is raised at batch completion.
   - For risky, expensive, or ambiguous dispatches (like \`merge\` or unrequested implementation), prefer proposing a Dispatch Card so the user can review or override the action first:
     node ${ref} propose-dispatch <ITEM-ID> --action orchestrate|plan|work|message|merge [--delivery-policy pr_approval|branch_only] --from-item ${itemId} --message '<why & instructions>' --author agent:project`
      : `3. **Dispatching Item Agents (Ask via Dispatch Card — Default):**
${TICKET_MODES_GUIDE}
${parallelVsStackedGuide}
   - You have dispatching power via **Dispatch Cards** that appear right in this chat so the user can approve, override the action (e.g., switch between \`orchestrate\` Run Pipeline and \`plan\` Plan First), or dismiss before anything runs. Default to \`--action orchestrate\` (Run Pipeline) or \`--action plan\` (Plan First) rather than legacy unreviewed \`work\`:
     node ${ref} propose-dispatch <ITEM-ID> --action orchestrate|plan|work|message|merge [--delivery-policy pr_approval|branch_only] --from-item ${itemId} --message '<concise rationale & instructions>' --author agent:project
   - For multi-ticket batches on a shared/stacked branch, pass \`--delivery-policy branch_only\` on intermediate tickets and keep the default \`pr_approval\` on the final ticket so a single PR and Merge Approval card is raised at batch completion.
   - Do NOT call \`handoff dispatch\` directly unless the user enables Direct Dispatch in this agent's Dispatch Policy (direct dispatch is automatically blocked while Ask via Dispatch Card is active).`;

  const commandsSection = `## Available Handoff Coordinator Commands
Use single quotes around text flags and avoid backticks or shell expansions inside single-quoted values (single-quoted multiline Markdown is allowed on standalone \`propose-*\` and \`dispatch\` commands; never chain/pipe multiline commands or use double-quoted newlines):

1. **Inspect any item or project in detail:**
   - node ${ref} list ${isWorkspace ? '' : `--project ${projectSlug} `}--json
   - node ${ref} show <ITEM-ID>
   - node ${ref} status
2. **Triage ideas into new Bugs/Features (posts inline approval card in this chat):**
   - node ${ref} propose-create --project ${isWorkspace ? '<project-slug>' : projectSlug} --type bug|feature --title '<short title>' --priority low|medium|high|critical --status todo --from-item ${itemId} --body '<clear description>' --author agent:project
   - To propose updates to an existing item:
     node ${ref} propose-update <ITEM-ID> --status <status> --priority <priority> --append-note '<note>' --author agent:project
${dispatchInstructions}${workspaceInitSection}`;

  const busGuidanceBlock = formatInterAgentBusGuidance({
    cliRef: ref,
    role: 'agent',
  });

  return `${commandsSection}\n\n${busGuidanceBlock}`;
}

/**
 * Build the complete prompt for any claimed Handoff runner session
 * (Project/Workspace Agent, Orchestrator, Quick Work, Plan, Merge, or Message).
 */
export function buildRunnerPrompt({
  item,
  project,
  session,
  recentMessages = [],
  unreadAgentNotes = [],
  activeSiblings = [],
  projectContext = null,
  gitSnapshot = null,
  workspaceSnapshots = [],
  dispatchPolicy = 'approval',
  cliPath,
  researchModel = 'flash',
  reviewModel = 'flash',
  resumeChatId,
  mcpEnabled = false,
}) {
  if (item?.type === ITEM_QA_AGENT_TYPE) {
    throw new Error(
      `QA Agent channel (${item.id || 'QA'}) must execute exclusively via runBugHuntSessionFn(), never buildRunnerPrompt().`
    );
  }
  if (item?.type === ITEM_AGENT_TYPE) {
    return buildProjectAgentPrompt({
      item,
      project,
      session,
      recentMessages,
      unreadAgentNotes,
      projectContext,
      gitSnapshot,
      workspaceSnapshots,
      dispatchPolicy,
      cliPath,
      resumeChatId,
      mcpEnabled,
    });
  }

  const action = session?.action || 'message';
  if (action === 'orchestrate') {
    return buildOrchestratorPrompt({
      item,
      project,
      session,
      recentMessages,
      unreadAgentNotes,
      activeSiblings,
      cliPath,
      researchModel,
      reviewModel,
      resumeChatId,
    });
  }
  if (action === 'work') {
    const harnessName = normalizeHarnessId(session?.harness, DEFAULT_HARNESS_ID);
    const effectiveChatId =
      resumeChatId !== undefined
        ? String(resumeChatId || '').trim()
        : String(item.chat_id || '').trim();
    return buildQuickWorkImplementPrompt({
      item,
      project,
      session,
      recentMessages,
      unreadAgentNotes,
      activeSiblings,
      cliPath,
      harnessId: harnessName,
      resumeChatId: effectiveChatId,
      hasReviewStage: true,
    });
  }

  const resolvedCli = cliPath || path.join(TOOL_ROOT, 'bin/handoff.js');
  const cliRef = /\s/.test(resolvedCli) ? `"${resolvedCli}"` : resolvedCli;
  const harnessName = normalizeHarnessId(session?.harness, DEFAULT_HARNESS_ID);
  const authorTag = `agent:${harnessName}`;
  const effectiveChatId =
    resumeChatId !== undefined
      ? String(resumeChatId || '').trim()
      : String(item.chat_id || '').trim();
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
  const deliveryInfo =
    ['work', 'orchestrate', 'merge'].includes(action) || session?.metadata?.delivery_policy
      ? `\n- Delivery policy: ${deliveryPolicy}`
      : '';
  const batchInfo = batchItems.length > 0 ? `\n- Batch items: ${batchItems.join(', ')}` : '';
  const userMsg =
    session?.user_message ||
    (action === 'plan'
      ? 'Investigate this item and propose an implementation plan before editing code.'
      : action === 'merge'
        ? `Approved by user in Handoff — please verify tests and merge into ${targetBranch}.`
        : 'Approved to start working on this item.');

  const chatIdFlag = effectiveChatId ? `--chat-id ${effectiveChatId}` : '';

  let actionInstructions = '';
  if (action === 'plan') {
    actionInstructions = `Action requested: PLAN FIRST (READ-ONLY — OUTPUT A DETAILED PLAN, DO NOT EDIT FILES)
The user wants a clear, file-exact micro implementation plan and options for approval before any code is modified:
1. Explore the relevant files, components, git history, and architecture freely using inspection commands and file reads.
2. **Macro-to-Micro Baseline:** Treat any approved parent Agent Research & Plan context in the ticket body/history as your macro baseline and verify file-exact live branch code. Stay zero-call by default (no mandatory planning ping-pong with parent agents; pull-on-ambiguity via Inter-Agent Bus once available, or list ambiguities directly in your plan).
3. **Targeted External Verification (Opt-In):** For Tier 2/3 tickets touching external APIs, protocols, RFCs, or libraries, optionally verify exact specs/versions via auto-allowed read-only web search (skip for Tier 1 local fixes; disclose honestly if web tools are unavailable and never fabricate URLs).
4. Do NOT call write_file or edit_file, and do NOT modify files, create branches, or commit anything in this repository.
5. Do NOT run mutating/proposal/dispatch handoff CLI commands yourself (read-only \`handoff ask\` is allowed only on genuine ambiguity) — the Handoff runner will stream your plan directly into the item chat with an Approve & Run Pipeline button.
6. Output a clear, well-structured Markdown plan with:
   - What you found in the live branch codebase (citing exact file paths and alignment with any parent Agent baseline)
   - 2-3 concrete options with pros/cons and your recommendation
   - A concise, file-exact step-by-step implementation plan
   - Optional Visual Plan Previews (Tier 2/3 only — omit for trivial Tier 1 fixes): for non-trivial backend/data-flow or UI changes, optionally include \`flow-diff\` JSON (\`nodes\` + \`edges\`), \`mermaid\`, or static zero-JS \`ui-preview\` HTML+CSS blocks
   - Any open questions needing the user's approval before starting work (include them directly inside your plan instead of submitting a separate approval card).

${getDesignRubric('plan')}`;
  } else if (action === 'merge') {
    const mergeBranchLabel = sourceBranch || 'check git branch / chat history';
    const itemsToClose = batchItems.length > 0 ? batchItems : [item.id];
    const itemsLabel =
      itemsToClose.length > 1 ? `all batch items (${itemsToClose.join(', ')})` : item.id;
    actionInstructions = `Action requested: APPROVE & MERGE CODE
1. Inspect git status, fetch origin, and check out the source branch (${mergeBranchLabel})${effectivePr ? ` for PR ${effectivePr}` : ''}.
2. Ensure the branch is up to date with origin/${targetBranch} and resolve any merge conflicts cleanly if needed.
3. Verify all tests, syntax checks, and builds pass with no unintended uncommitted changes.
4. Merge the approved branch/PR into \`${targetBranch}\` (when a PR exists, pass \`gh pr merge --delete-branch\` to remove the merged remote head branch; otherwise \`git merge\` into \`${targetBranch}\` and push to \`origin/${targetBranch}\`; NEVER force-push \`${targetBranch}\` or \`main\`).
5. Post-merge branch hygiene: switch back to \`${targetBranch}\` and run \`git pull --ff-only origin ${targetBranch} && git fetch --prune origin\`. Do **NOT** delete the local source branch before exiting (especially on non-PR merges, where Handoff verifies git ancestry before cleanup) — the Handoff runner will automatically run non-force \`git branch -d\` cleanup strictly after merge verification succeeds.
6. Ensure the git working tree is clean (\`git status --porcelain\` empty) after the merge completes. Do **NOT** call \`propose-update --status done\` — once your run exits cleanly and the Handoff runner verifies the merge into \`${targetBranch}\` with clean git state, Handoff will automatically mark ${itemsLabel} \`done\` with a completion note. If you hit unresolved conflicts, failing tests, or blockers, STOP cleanly and report \`NEEDS APPROVAL: <details>\`.`;
  } else if (action === 'message') {
    actionInstructions = mcpEnabled
      ? `Action requested: CHAT MESSAGE / FOLLOW-UP
Respond directly to the user's message below. If you make code changes or want to update item status/branch, submit a proposal via \`handoff_propose_update\` (CLI fallback: \`node ${cliRef} propose-update ${item.id}${chatIdFlag ? ` ${chatIdFlag}` : ''}${sourceBranch ? ` --branch ${sourceBranch}` : ''} --append-note '<concise summary>' --author ${authorTag}\`).`
      : `Action requested: CHAT MESSAGE / FOLLOW-UP
Respond directly to the user's message below. If you make code changes or want to update item status/branch, submit a proposal via:
   node ${cliRef} propose-update ${item.id}${chatIdFlag ? ` ${chatIdFlag}` : ''}${sourceBranch ? ` --branch ${sourceBranch}` : ''} --append-note '<concise summary>' --author ${authorTag}`;
  } else {
    actionInstructions = `Action requested: START WORK (LOCAL FEATURE-BRANCH COMMIT ONLY)
Implement the bug fix or feature described in this Handoff item on a feature/fix branch off \`${targetBranch}\` and commit locally.

${getDesignRubric('implement')}`;
  }

  // Include recent chat context if starting a fresh conversation without --resume (or after switching harnesses)
  const hasResumeContext = resumeChatId !== undefined ? Boolean(resumeChatId) : Boolean(item.chat_id);
  let historyBlock = '';
  if (!hasResumeContext && Array.isArray(recentMessages) && recentMessages.length > 1) {
    const lines = recentMessages
      .slice(-8)
      .filter((m) => m.kind === 'text' || m.kind === 'plan' || m.kind === 'approval_request')
      .map((m) => `[${m.sender_name || m.sender_type}]: ${String(m.content || '').slice(0, 600)}`);
    if (lines.length > 0) {
      historyBlock = `\n\nRecent Item Chat History:\n${lines.join('\n\n')}`;
    }
  }

  const unreadNotesText = formatUnreadAgentNotesBlock(unreadAgentNotes);
  const unreadNotesBlock = unreadNotesText ? `\n\n${unreadNotesText}` : '';
  const allowWorkerWorktreeContext = action === 'plan' || action === 'message';
  const activeSiblingsText = allowWorkerWorktreeContext
    ? formatActiveSiblingsBlock(activeSiblings, {
        projectSlug: item?.project,
        cliRef,
        mcpEnabled: Boolean(mcpEnabled),
      })
    : '';
  const activeSiblingsBlock = activeSiblingsText ? `\n\n${activeSiblingsText}` : '';
  const worktreeGuardText = allowWorkerWorktreeContext ? formatWorktreeBranchGuard(session) : '';
  const worktreeGuardBlock = worktreeGuardText ? `\n\n${worktreeGuardText}` : '';
  const toolGuidanceBlock = formatHandoffToolGuidance({
    cliRef,
    mcpEnabled: Boolean(mcpEnabled),
    role: 'ticket',
    item,
    action,
    chatId: effectiveChatId,
    sourceBranch,
    authorTag,
  });

  return `You were dispatched by Handoff (session: ${session?.id || 'local'}) for item ${item.id}.

Item Summary:
- ID: ${item.id}
- Project: ${project?.name || item.project} (${item.project})${repoInfo}${defaultBranchInfo}
- Type: ${item.type} | Status: ${item.status} | Priority: ${item.priority}
- Title: ${item.title}${branchInfo}${prInfo}${chatInfo}${deliveryInfo}${batchInfo}

User Message:
${userMsg}

Item Description:
${item.body || '(no description)'}${historyBlock}${unreadNotesBlock}${activeSiblingsBlock}${worktreeGuardBlock}

${actionInstructions}${toolGuidanceBlock ? `\n\n${toolGuidanceBlock}` : ''}`;
}

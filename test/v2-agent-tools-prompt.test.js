import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatHandoffToolGuidance,
  buildRunnerPrompt,
} from '../src/core/agent-tools-prompt.js';
import {
  buildRunnerPrompt as buildRunnerPromptFromRunner,
  formatHandoffToolGuidance as formatHandoffToolGuidanceFromRunner,
} from '../src/core/runner.js';
import { buildProjectAgentPrompt } from '../src/core/project-agent.js';
import { createBoardHandlers } from '../src/routes/board.js';
import { createProposalHandlers } from '../src/routes/proposals.js';
import { createRunnerApiHandlers } from '../src/routes/runner-api.js';

const CLI_REF = '/opt/handoff/bin/handoff.js';
const ALPHA_AGENT = { id: 'AGENT-ALPHA', project: 'alpha', type: 'agent', title: 'Alpha Agent' };
const WS_AGENT = { id: 'AGENT-WORKSPACE', project: 'general', type: 'agent', title: 'Workspace Agent' };
const TICKET_ITEM = {
  id: 'FEAT-060',
  project: 'handoff',
  type: 'feature',
  status: 'todo',
  priority: 'medium',
  title: 'Modularize routes & prompt builders',
  body: 'Extract route factories and unify prompt builders.',
  code_branch: 'feat/pre-mcp-modularization',
};

test('FEAT-060: runner.js preserves buildRunnerPrompt and formatHandoffToolGuidance as named re-exports', () => {
  assert.strictEqual(buildRunnerPromptFromRunner, buildRunnerPrompt);
  assert.strictEqual(formatHandoffToolGuidanceFromRunner, formatHandoffToolGuidance);
});

test('FEAT-060: formatHandoffToolGuidance covers advisor role for mcpEnabled=false and mcpEnabled=true (project vs workspace)', () => {
  const cliProject = formatHandoffToolGuidance({
    cliRef: CLI_REF,
    mcpEnabled: false,
    role: 'advisor',
    dispatchPolicy: 'approval',
    item: ALPHA_AGENT,
  });
  assert.match(cliProject, /## Available Handoff Coordinator Commands/);
  assert.match(cliProject, /node \/opt\/handoff\/bin\/handoff\.js list --project alpha --json/);
  assert.match(cliProject, /Ask via Dispatch Card/);
  assert.match(cliProject, /propose-dispatch/);
  assert.match(cliProject, /Do NOT call `handoff dispatch` directly/);
  assert.match(cliProject, /Unified 4-Mode Ticket Workflow/);
  assert.match(cliProject, /Parallel Worktrees vs\. Stacked Single-Branch Batches/);
  assert.match(cliProject, /### Inter-Agent Bus \(Cross-Project Coordination\)/);
  assert.doesNotMatch(cliProject, /handoff_projects/);
  assert.doesNotMatch(cliProject, /init-project --name/);

  const mcpProject = formatHandoffToolGuidance({
    cliRef: CLI_REF,
    mcpEnabled: true,
    role: 'advisor',
    dispatchPolicy: 'approval',
    item: ALPHA_AGENT,
  });
  assert.match(mcpProject, /MCP Preferred, CLI Fallback/);
  assert.match(mcpProject, /`handoff_projects`/);
  assert.match(mcpProject, /`handoff_list`/);
  assert.match(mcpProject, /`handoff_show`/);
  assert.match(mcpProject, /`handoff_status`/);
  assert.match(mcpProject, /`handoff_proposals`/);
  assert.match(mcpProject, /`handoff_graph_query`/);
  assert.match(mcpProject, /`handoff_note_read`/);
  assert.match(mcpProject, /`handoff_graph_impact`/);
  assert.match(mcpProject, /`handoff_propose_create`/);
  assert.match(mcpProject, /`handoff_propose_update`/);
  assert.match(mcpProject, /`handoff_propose_note_update`/);
  assert.match(mcpProject, /`handoff_propose_dispatch`/);
  assert.match(mcpProject, /`handoff_notify`/);
  assert.match(mcpProject, /`handoff_ask`/);
  assert.match(mcpProject, /Parallel Worktrees vs\. Stacked Single-Branch Batches/);
  assert.match(mcpProject, /`handoff_delegate`/);
  assert.match(mcpProject, /Do NOT call `handoff_dispatch` or `handoff dispatch` directly/);
  assert.match(mcpProject, /node \/opt\/handoff\/bin\/handoff\.js propose-dispatch/);
  assert.doesNotMatch(mcpProject, /init-project --name/);

  const mcpWorkspace = formatHandoffToolGuidance({
    cliRef: CLI_REF,
    mcpEnabled: true,
    role: 'advisor',
    dispatchPolicy: 'approval',
    item: WS_AGENT,
  });
  assert.match(mcpWorkspace, /init-project --name/);
  assert.match(mcpWorkspace, /node \/opt\/handoff\/bin\/handoff\.js list --json/);
});

test('FEAT-060: formatHandoffToolGuidance covers direct role for mcpEnabled=false and mcpEnabled=true', () => {
  const cliDirect = formatHandoffToolGuidance({
    cliRef: CLI_REF,
    mcpEnabled: false,
    role: 'direct',
    dispatchPolicy: 'direct',
    item: WS_AGENT,
  });
  assert.match(cliDirect, /Direct Dispatch Enabled/);
  assert.match(cliDirect, /node \/opt\/handoff\/bin\/handoff\.js dispatch <ITEM-ID> --action orchestrate/);
  assert.match(cliDirect, /propose-dispatch/);
  assert.match(cliDirect, /init-project --name/);
  assert.doesNotMatch(cliDirect, /handoff_dispatch/);

  const mcpDirect = formatHandoffToolGuidance({
    cliRef: CLI_REF,
    mcpEnabled: true,
    role: 'direct',
    dispatchPolicy: 'direct',
    item: ALPHA_AGENT,
  });
  assert.match(mcpDirect, /Direct Dispatch Enabled/);
  assert.match(mcpDirect, /`handoff_dispatch`/);
  assert.match(mcpDirect, /Parallel Worktrees vs\. Stacked Single-Branch Batches/);
  assert.match(mcpDirect, /`handoff_propose_dispatch`/);
  assert.match(mcpDirect, /CLI fallback: `node \/opt\/handoff\/bin\/handoff\.js dispatch/);
});

test('FEAT-060: formatHandoffToolGuidance enforces read-only restrictions on plan role for both mcpEnabled=false and mcpEnabled=true', () => {
  const cliPlan = formatHandoffToolGuidance({
    cliRef: CLI_REF,
    mcpEnabled: false,
    role: 'plan',
    dispatchPolicy: 'direct',
    item: WS_AGENT,
  });
  assert.match(cliPlan, /Available Read-Only Handoff Inspection Commands/);
  assert.match(cliPlan, /Do NOT call `propose-create`/);
  assert.match(cliPlan, /`notify` and `delegate` are blocked during Research & Plan/);
  assert.doesNotMatch(cliPlan, /Direct Dispatch Enabled/);
  assert.doesNotMatch(cliPlan, /init-project --name/);
  assert.doesNotMatch(cliPlan, /handoff_projects/);

  const mcpPlan = formatHandoffToolGuidance({
    cliRef: CLI_REF,
    mcpEnabled: true,
    role: 'plan',
    dispatchPolicy: 'direct',
    item: ALPHA_AGENT,
  });
  assert.match(mcpPlan, /Available Read-Only Handoff Tools \(MCP Preferred, CLI Fallback\)/);
  assert.match(mcpPlan, /`handoff_projects`/);
  assert.match(mcpPlan, /`handoff_list` \(project: `alpha`\)/);
  assert.match(mcpPlan, /`handoff_show`/);
  assert.match(mcpPlan, /`handoff_status`/);
  assert.match(mcpPlan, /`handoff_proposals`/);
  assert.match(mcpPlan, /`handoff_graph_query`/);
  assert.match(mcpPlan, /`handoff_note_read`/);
  assert.match(mcpPlan, /`handoff_graph_impact`/);
  assert.match(mcpPlan, /`handoff_ask`/);
  assert.match(mcpPlan, /Do NOT call `handoff_propose_create`/);
  assert.match(mcpPlan, /`handoff_propose_note_update`/);
  assert.match(mcpPlan, /`handoff_notify` \/ `notify` and `handoff_delegate` \/ `delegate` are blocked/);
  assert.doesNotMatch(mcpPlan, /Direct Dispatch Enabled/);
  assert.doesNotMatch(mcpPlan, /init-project --name/);
});

test('FEAT-060: formatHandoffToolGuidance covers ticket role (work, plan, merge) for mcpEnabled=false and mcpEnabled=true', () => {
  // Writable ticket
  const cliTicket = formatHandoffToolGuidance({
    cliRef: CLI_REF,
    mcpEnabled: false,
    role: 'ticket',
    item: TICKET_ITEM,
    action: 'message',
    chatId: 'chat-42',
    sourceBranch: 'feat/pre-mcp-modularization',
    authorTag: 'agent:claude',
  });
  assert.match(cliTicket, /### Inter-Agent Bus/);
  assert.match(cliTicket, /node \/opt\/handoff\/bin\/handoff\.js notify <TARGET-ID>/);
  assert.match(cliTicket, /node \/opt\/handoff\/bin\/handoff\.js ask <AGENT-ID>/);
  assert.match(cliTicket, /propose-update FEAT-060 --mode approval --status in_progress --chat-id chat-42/);
  assert.match(cliTicket, /--author agent:claude/);
  assert.doesNotMatch(cliTicket, /handoff_propose_update/);

  const mcpTicket = formatHandoffToolGuidance({
    cliRef: CLI_REF,
    mcpEnabled: true,
    role: 'ticket',
    item: TICKET_ITEM,
    action: 'work',
    chatId: 'chat-42',
    sourceBranch: 'feat/pre-mcp-modularization',
    authorTag: 'agent:claude',
  });
  assert.match(mcpTicket, /`handoff_projects`/);
  assert.match(mcpTicket, /`handoff_proposals`/);
  assert.match(mcpTicket, /`handoff_graph_query`/);
  assert.match(mcpTicket, /`handoff_note_read`/);
  assert.match(mcpTicket, /`handoff_graph_impact`/);
  assert.match(mcpTicket, /`handoff_propose_note_update`/);
  assert.match(mcpTicket, /`handoff_propose_update`/);
  assert.match(mcpTicket, /`handoff_propose_merge`/);
  assert.match(mcpTicket, /`handoff_notify`/);
  assert.match(mcpTicket, /`handoff_ask`/);
  assert.match(mcpTicket, /`handoff_delegate` \/ `delegate` is reserved for Workspace\/Project/);
  assert.match(mcpTicket, /NEEDS APPROVAL:/);
  assert.match(mcpTicket, /CLI fallback:/);

  // Ticket read-only plan
  const cliTicketPlan = formatHandoffToolGuidance({
    cliRef: CLI_REF,
    mcpEnabled: false,
    role: 'ticket',
    item: TICKET_ITEM,
    action: 'plan',
  });
  assert.match(cliTicketPlan, /Read-Only Planning/);
  assert.equal(cliTicketPlan.includes('NEEDS APPROVAL:'), false);

  const mcpTicketPlan = formatHandoffToolGuidance({
    cliRef: CLI_REF,
    mcpEnabled: true,
    role: 'ticket',
    item: TICKET_ITEM,
    action: 'plan',
  });
  assert.match(mcpTicketPlan, /Read-Only Planning — MCP Preferred, CLI Fallback/);
  assert.match(mcpTicketPlan, /`handoff_graph_query`/);
  assert.match(mcpTicketPlan, /`handoff_note_read`/);
  assert.match(mcpTicketPlan, /`handoff_graph_impact`/);
  assert.match(mcpTicketPlan, /`handoff_propose_note_update`/);
  assert.match(mcpTicketPlan, /`handoff_ask`/);
  assert.match(mcpTicketPlan, /blocked during read-only planning/);
  assert.equal(mcpTicketPlan.includes('NEEDS APPROVAL:'), false);

  // Ticket merge
  const mcpTicketMerge = formatHandoffToolGuidance({
    cliRef: CLI_REF,
    mcpEnabled: true,
    role: 'ticket',
    item: TICKET_ITEM,
    action: 'merge',
    authorTag: 'agent:codex',
  });
  assert.match(mcpTicketMerge, /`handoff_propose_update`/);
  assert.match(mcpTicketMerge, /NEEDS APPROVAL:/);
  assert.doesNotMatch(mcpTicketMerge, /handoff_notify/);

  // Path with spaces is safely quoted once
  const spacedPath = formatHandoffToolGuidance({
    cliRef: '/tmp/my handoff/bin/handoff.js',
    mcpEnabled: false,
    role: 'plan',
    item: ALPHA_AGENT,
  });
  assert.match(spacedPath, /node "\/tmp\/my handoff\/bin\/handoff\.js" list/);
});

test('FEAT-060: mcpEnabled propagates cleanly through buildProjectAgentPrompt and buildRunnerPrompt', () => {
  const agentPromptMcp = buildRunnerPrompt({
    item: ALPHA_AGENT,
    project: { slug: 'alpha', name: 'Alpha' },
    session: { id: 's1', action: 'message', sandbox: true, user_message: 'Check backlog' },
    dispatchPolicy: 'approval',
    cliPath: CLI_REF,
    mcpEnabled: true,
  });
  assert.match(agentPromptMcp, /`handoff_propose_dispatch`/);
  assert.match(agentPromptMcp, /MCP Preferred, CLI Fallback/);

  const ephemeralAskMcp = buildProjectAgentPrompt({
    item: ALPHA_AGENT,
    project: { slug: 'alpha', name: 'Alpha' },
    session: {
      id: 's-ask',
      action: 'message',
      sandbox: true,
      user_message: 'What port does alpha use?',
      metadata: { ephemeral: true, bus_kind: 'agent_ask', source_item_id: 'FEAT-060', source_project: 'handoff', hop_count: 1 },
    },
    cliPath: CLI_REF,
    mcpEnabled: true,
  });
  assert.match(ephemeralAskMcp, /`handoff_projects`/);
  assert.match(ephemeralAskMcp, /`handoff_proposals`/);
  assert.match(ephemeralAskMcp, /`handoff_graph_query`/);
  assert.match(ephemeralAskMcp, /`handoff_note_read`/);
  assert.match(ephemeralAskMcp, /`handoff_graph_impact`/);
  assert.match(ephemeralAskMcp, /EPHEMERAL READ-ONLY INTER-AGENT Q&A/);

  const ticketMsgMcp = buildRunnerPrompt({
    item: TICKET_ITEM,
    project: { slug: 'handoff', name: 'Handoff', default_branch: 'v2' },
    session: { id: 's2', action: 'message', harness: 'agy', user_message: 'Summarize changes' },
    cliPath: CLI_REF,
    mcpEnabled: true,
  });
  assert.match(ticketMsgMcp, /submit a proposal via `handoff_propose_update`/);
  assert.match(ticketMsgMcp, /`handoff_propose_merge`/);
  assert.match(ticketMsgMcp, /`handoff_notify`/);
});

test('FEAT-060: route factory modules expose create*Handlers returning handle*Routes that return false when unmatched', async () => {
  const noop = () => {};
  const board = createBoardHandlers({ store: {}, sendJson: noop, readJsonBody: async () => ({}), resolveQuotaContext: async () => ({}) });
  const proposals = createProposalHandlers({ store: {}, sendJson: noop, readJsonBody: async () => ({}) });
  const runnerApi = createRunnerApiHandlers({
    store: {},
    sendJson: noop,
    readJsonBody: async () => ({}),
    createPermissionWaiter: () => ({ wait: async () => {}, cancel: noop }),
    resolveQuotaContext: async () => ({}),
  });

  const ctx = {
    method: 'GET',
    pathname: '/api/nonexistent-route',
    urlObj: new URL('http://localhost/api/nonexistent-route'),
    cfg: {},
    authState: { username: 'admin' },
  };
  assert.equal(await board.handleBoardRoutes({}, {}, ctx), false);
  assert.equal(await proposals.handleProposalRoutes({}, {}, ctx), false);
  assert.equal(await runnerApi.handleRunnerApiRoutes({}, {}, ctx), false);
});

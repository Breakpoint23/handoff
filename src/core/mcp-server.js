/**
 * Zero-dependency Handoff Stdio MCP Server (FEAT-049).
 *
 * Implements the MCP 2025-2026 stdio transport specification:
 * - UTF-8 newline-delimited JSON-RPC 2.0 over stdin/stdout (zero embedded literal newlines)
 * - Strictly stderr-only diagnostics (zero console.log / stdout pollution)
 * - `initialize`, `notifications/initialized` (and other notifications silently ignored),
 *   `ping`, `tools/list` (mode-filtered defense-in-depth), and `tools/call`
 * - Logical/validation/API failures returned inside `{ content: [{ type: 'text', text }], isError: true }`
 * - Server-side DB provenance parity: `sessionId` / `sourceSessionId` ALWAYS derived from
 *   injected `env.HANDOFF_SESSION_ID` (never from LLM tool arguments).
 *
 * Invariants:
 * - Zero runner, harness, ACP, git, stream-parser, or database imports.
 */

import { EventEmitter } from 'node:events';
import {
  listProjects,
  listItems,
  getItemChat,
  getStatus,
  listProposals,
  proposeCreate,
  proposeUpdate,
  proposeDispatch,
  proposeMerge,
  dispatchItem,
  queryKnowledgeGraph,
  readKnowledgeNote,
  getKnowledgeImpact,
  proposeNoteUpdate,
} from './handoff-ops.js';
import {
  runBusNotifyCli,
  runBusAskCli,
  runBusDelegateCli,
  DEFAULT_ASK_TIMEOUT_SECONDS,
  MAX_ASK_TIMEOUT_SECONDS,
} from './agent-bus.js';
import {
  HANDOFF_MCP_TOOL_OPERATIONS,
  evaluateHandoffOperationPolicy,
  isMcpToolPermittedInContext,
} from './permissions/handoff-policy.js';

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = Object.freeze([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);

export const DEFAULT_MCP_PROTOCOL_VERSION = '2025-06-18';

function parseEnvBool(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const s = String(raw).trim().toLowerCase();
  if (s === '1' || s === 'true' || s === 'yes') return true;
  if (s === '0' || s === 'false' || s === 'no') return false;
  return undefined;
}

/**
 * Parse Handoff session-mode policy context from injected environment variables
 * for MCP `tools/list` & `tools/call` defense-in-depth filtering.
 */
export function parseMcpSessionContext(env = {}) {
  const src = env && typeof env === 'object' ? env : {};
  const rawMode = String(src.HANDOFF_MCP_MODE || '').trim().toLowerCase();
  const action = String(src.HANDOFF_MCP_ACTION || '').trim().toLowerCase() || 'message';

  const isAgent = parseEnvBool(src.HANDOFF_MCP_IS_AGENT) ?? false;
  const isQaAgent = parseEnvBool(src.HANDOFF_MCP_IS_QA_AGENT) ?? false;
  const qaMode = String(src.HANDOFF_MCP_QA_MODE || '').trim().toLowerCase();
  const stageKey = String(src.HANDOFF_MCP_STAGE_KEY || '').trim().toLowerCase();
  const isQaContext = isQaAgent || qaMode === 'bug-hunt' || stageKey === 'stage-qa';
  const isEphemeralAsk =
    parseEnvBool(src.HANDOFF_MCP_EPHEMERAL_ASK) ??
    (rawMode === 'ask' || rawMode === 'ephemeral_ask' || rawMode === 'ephemeral-ask');
  const isAgentPlan =
    parseEnvBool(src.HANDOFF_MCP_IS_AGENT_PLAN) ?? (isAgent && action === 'plan');
  const explicitSandbox = parseEnvBool(src.HANDOFF_MCP_SANDBOX);
  const explicitReadOnly = parseEnvBool(src.HANDOFF_MCP_READ_ONLY);
  const modeImpliesReadOnly =
    rawMode === 'plan' || rawMode === 'read-only' || rawMode === 'readonly';

  const sandbox =
    isEphemeralAsk ||
    isAgentPlan ||
    isQaContext ||
    explicitSandbox === true ||
    (explicitSandbox === undefined && modeImpliesReadOnly);
  const isReadOnly =
    isEphemeralAsk ||
    isAgentPlan ||
    isQaContext ||
    (explicitReadOnly !== undefined ? explicitReadOnly : sandbox || modeImpliesReadOnly);

  const dispatchPolicy =
    String(src.HANDOFF_MCP_DISPATCH_POLICY || 'approval').trim().toLowerCase() === 'direct'
      ? 'direct'
      : 'approval';

  return {
    isAgent,
    isQaAgent,
    qaMode,
    stageKey,
    isEphemeralAsk,
    isAgentPlan,
    action,
    sandbox,
    isReadOnly,
    readOnly: isReadOnly,
    dispatchPolicy,
  };
}

export const MCP_TOOLS = Object.freeze([
  Object.freeze({
    name: 'handoff_projects',
    description: 'List all projects configured in the Handoff workbench (read-only).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'handoff_list',
    description: 'List Handoff board items (bugs and features) with optional filters (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Optional project slug filter.' },
        type: { type: 'string', enum: ['bug', 'feature'], description: 'Filter by item type.' },
        status: {
          type: 'string',
          enum: ['backlog', 'todo', 'in_progress', 'done'],
          description: 'Filter by item status.',
        },
        priority: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'critical'],
          description: 'Filter by item priority.',
        },
        q: { type: 'string', description: 'Optional free-text search query.' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'handoff_show',
    description: 'Fetch full item details, chat messages, and recent sessions for a Handoff item (read-only).',
    inputSchema: {
      type: 'object',
      required: ['itemId'],
      properties: {
        itemId: { type: 'string', description: 'Handoff item ID (e.g., FEAT-049, BUG-010, AGENT-HANDOFF).' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'handoff_status',
    description: 'Inspect connected runners, active sessions, and harness status in Handoff (read-only).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'handoff_proposals',
    description: 'List Handoff proposals (pending approvals by default) (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          type: 'string',
          enum: ['pending', 'approved', 'rejected', 'all'],
          description: 'Proposal status filter (default: pending).',
        },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'handoff_propose_create',
    description: 'Submit an inline approval card proposing creation of a new Handoff bug or feature item.',
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        title: { type: 'string', description: 'Short descriptive title for the new item.' },
        project: { type: 'string', description: 'Target project slug (default: general).' },
        type: { type: 'string', enum: ['bug', 'feature'], description: 'Item type (default: bug).' },
        status: {
          type: 'string',
          enum: ['backlog', 'todo', 'in_progress', 'done'],
          description: 'Initial status (default: todo).',
        },
        priority: {
          type: 'string',
          enum: ['low', 'medium', 'high', 'critical'],
          description: 'Item priority (default: medium).',
        },
        labels: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Optional comma-separated string or array of labels.',
        },
        codeBranch: { type: 'string', description: 'Optional associated git branch.' },
        codePr: { type: 'string', description: 'Optional associated PR URL.' },
        chatId: { type: 'string', description: 'Optional external chat ID.' },
        body: { type: 'string', description: 'Markdown description / scope / acceptance criteria.' },
        fromItemId: { type: 'string', description: 'Source agent/item ID where the approval card appears.' },
        itemId: { type: 'string', description: 'Alias for fromItemId.' },
        author: { type: 'string', description: 'Author label (default: agent).' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'handoff_propose_update',
    description:
      'Submit an inline update, plan, approval, or merge proposal card for an existing Handoff item.',
    inputSchema: {
      type: 'object',
      required: ['itemId'],
      properties: {
        itemId: { type: 'string', description: 'Target Handoff item ID.' },
        mode: {
          type: 'string',
          enum: ['update', 'plan', 'approval', 'merge'],
          description: 'Proposal mode (default: update).',
        },
        project: { type: 'string' },
        type: { type: 'string', enum: ['bug', 'feature'] },
        title: { type: 'string' },
        status: { type: 'string', enum: ['backlog', 'todo', 'in_progress', 'done'] },
        priority: { type: 'string', enum: ['low', 'medium', 'high', 'critical'] },
        labels: { oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
        codeBranch: { type: 'string', description: 'Git feature/fix branch name.' },
        branch: { type: 'string', description: 'Alias for codeBranch.' },
        codePr: { type: 'string', description: 'Pull request URL.' },
        chatId: { type: 'string', description: 'Linked external chat ID.' },
        body: { type: 'string', description: 'Updated full item Markdown body.' },
        appendNote: { type: 'string', description: 'Note to append to the item thread/body.' },
        author: { type: 'string', description: 'Author label (default: agent).' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'handoff_propose_dispatch',
    description:
      'Submit an inline Dispatch Card proposing a runner session dispatch for a target Handoff item.',
    inputSchema: {
      type: 'object',
      required: ['targetItemId'],
      properties: {
        targetItemId: { type: 'string', description: 'Target Handoff item ID to dispatch.' },
        fromItemId: { type: 'string', description: 'Caller channel/item ID where the card is posted.' },
        action: {
          type: 'string',
          enum: ['orchestrate', 'plan', 'work', 'message', 'merge'],
          description: 'Action to dispatch (default: plan).',
        },
        message: { type: 'string', description: 'Instructions / rationale for the dispatched session.' },
        harness: { type: 'string', description: 'Optional harness ID override.' },
        model: { type: 'string', description: 'Optional model override.' },
        effort: { type: 'string', description: 'Optional reasoning effort override.' },
        targetRunnerId: { type: 'string', description: 'Optional target runner ID.' },
        deliveryPolicy: {
          type: 'string',
          enum: ['pr_approval', 'branch_only'],
          description: 'Delivery policy for orchestrated runs.',
        },
        pipelineProfile: {
          type: 'string',
          enum: ['fast', 'standard', 'thorough'],
          description: 'Optional ticket pipeline profile (fast, standard, or thorough).',
        },
        batchItems: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Optional batch item IDs.',
        },
        summary: { type: 'string', description: 'Optional short summary for the dispatch card.' },
        author: { type: 'string', description: 'Author label (default: agent:project).' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'handoff_propose_merge',
    description: 'Submit an inline Merge Approval Card for an item whose branch/PR is ready to merge.',
    inputSchema: {
      type: 'object',
      required: ['itemId'],
      properties: {
        itemId: { type: 'string', description: 'Target Handoff item ID.' },
        title: { type: 'string', description: 'Optional card title.' },
        summary: { type: 'string', description: 'Concise summary of the verified run.' },
        codeBranch: { type: 'string', description: 'Feature/fix branch name.' },
        branch: { type: 'string', description: 'Alias for codeBranch.' },
        targetBranch: { type: 'string', description: 'Target base branch (e.g., v2 or main).' },
        target: { type: 'string', description: 'Alias for targetBranch.' },
        codePr: { type: 'string', description: 'Pull Request URL.' },
        pr: { type: 'string', description: 'Alias for codePr.' },
        batchItems: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Optional batch item IDs covered by the PR.',
        },
        verification: { type: 'string', description: 'Reviewer verdict and verification summary.' },
        chatId: { type: 'string', description: 'Linked external chat ID.' },
        changeMap: { type: 'object', description: 'Optional structured git change map.' },
        author: { type: 'string', description: 'Author label (default: agent).' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'handoff_dispatch',
    description:
      'Directly dispatch a Handoff runner session for a target item (requires direct dispatch policy or approval).',
    inputSchema: {
      type: 'object',
      required: ['itemId'],
      properties: {
        itemId: { type: 'string', description: 'Target Handoff item ID to dispatch.' },
        fromItemId: { type: 'string', description: 'Optional originating item/agent ID.' },
        action: {
          type: 'string',
          enum: ['orchestrate', 'plan', 'work', 'message', 'merge'],
          description: 'Action to execute (default: plan).',
        },
        message: { type: 'string', description: 'Instructions for the dispatched agent.' },
        codeBranch: { type: 'string' },
        codePr: { type: 'string' },
        chatId: { type: 'string' },
        harness: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        targetRunnerId: { type: 'string' },
        deliveryPolicy: { type: 'string', enum: ['pr_approval', 'branch_only'] },
        pipelineProfile: {
          type: 'string',
          enum: ['fast', 'standard', 'thorough'],
          description: 'Optional ticket pipeline profile (fast, standard, or thorough).',
        },
        author: { type: 'string' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'handoff_notify',
    description:
      'Send an asynchronous, non-blocking Inter-Agent Bus peer note to another Handoff item or AGENT-* channel without waking it.',
    inputSchema: {
      type: 'object',
      required: ['targetItemId', 'note'],
      properties: {
        targetItemId: { type: 'string', description: 'Recipient item ID or AGENT-* channel ID.' },
        note: { type: 'string', description: 'Concise peer note text (max 2000 characters).' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'handoff_ask',
    description:
      'Ask a strictly read-only, bounded Inter-Agent Bus question to a target AGENT-* channel and wait for the answer.',
    inputSchema: {
      type: 'object',
      required: ['targetItemId', 'question'],
      properties: {
        targetItemId: { type: 'string', description: 'Target AGENT-* channel ID.' },
        question: { type: 'string', description: 'Concise read-only question (max 2000 characters).' },
        timeoutSeconds: {
          type: 'number',
          description: `Optional wait timeout in seconds (default ${DEFAULT_ASK_TIMEOUT_SECONDS}, max ${MAX_ASK_TIMEOUT_SECONDS}).`,
        },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'handoff_delegate',
    description:
      'Delegate a cross-project goal from a Workspace/Project AGENT-* channel to another AGENT-* channel via the Inter-Agent Bus.',
    inputSchema: {
      type: 'object',
      required: ['targetItemId', 'goal'],
      properties: {
        targetItemId: { type: 'string', description: 'Target AGENT-* channel ID.' },
        goal: { type: 'string', description: 'Goal description to delegate (max 2000 characters).' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'handoff_graph_query',
    description:
      'Query the unified Knowledge Graph using FTS + 2-hop Personalized PageRank and return a token-budgeted context pack (default <= 6 KB, max 8 KB) (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', description: 'Free-text search query to seed FTS + PPR ranking.' },
        query: { type: 'string', description: 'Alias for q.' },
        project: { type: 'string', description: 'Optional project slug filter.' },
        kind: {
          type: 'string',
          enum: ['note', 'item', 'tag', 'code', 'project', 'unresolved'],
          description: 'Optional graph node kind filter.',
        },
        seedIds: {
          oneOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }],
          description: 'Optional explicit seed node IDs (e.g., note:..., item:FEAT-117, code:handoff:src/server.js).',
        },
        maxDepth: {
          type: 'number',
          description: 'Bounded k-hop depth (default 2, max 3).',
        },
        maxBytes: {
          type: 'number',
          description: 'Packed context budget in UTF-8 bytes (default 6144, max 8192).',
        },
        limit: {
          type: 'number',
          description: 'Max ranked nodes to return (default 20, max 100).',
        },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'handoff_note_read',
    description:
      'Read a specific Knowledge Vault note including YAML frontmatter, revision SHA, inbound backlinks, and outbound links (read-only).',
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: {
          type: 'string',
          description: 'Vault-relative note path (e.g., projects/handoff/adr-001.md or _agent/handoff/repo-map.md).',
        },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'handoff_graph_impact',
    description:
      'Inspect blast-radius impact from a Handoff item ID (FEAT-*/BUG-*) or repository code path across imports, QA features, and ADR notes (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        target: {
          type: 'string',
          description: 'Target item ID (e.g., FEAT-117), repository code path (e.g., src/server.js), note path, or node ID.',
        },
        itemId: { type: 'string', description: 'Alias for target (Handoff item ID).' },
        item_id: { type: 'string', description: 'Alias for target (Handoff item ID).' },
        codePath: { type: 'string', description: 'Alias for target (repository code path).' },
        code_path: { type: 'string', description: 'Alias for target (repository code path).' },
        project: { type: 'string', description: 'Optional project slug to scope code path lookup.' },
        maxDepth: { type: 'number', description: 'Traversal depth (default 2, max 3).' },
        maxNodes: { type: 'number', description: 'Max nodes in impact subgraph (max 500).' },
        maxEdges: { type: 'number', description: 'Max edges in impact subgraph (max 2000).' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'handoff_propose_note_update',
    description:
      'Submit an approval-gated mode="note_update" Approval Card proposing a create or edit to a human-zone Knowledge Vault note (projects/, _shared/, _daily/). Rejects _handoff/, _agent/, path traversal, and raw secrets.',
    inputSchema: {
      type: 'object',
      required: ['notePath'],
      properties: {
        notePath: {
          type: 'string',
          description: 'Vault-relative human-zone note path (e.g., projects/handoff/decisions.md).',
        },
        expectedRevSha: {
          type: 'string',
          description: 'Expected current rev_sha for optimistic concurrency (empty string for new notes).',
        },
        content: {
          type: 'string',
          description: 'Full replacement Markdown note content (mutually exclusive with patch).',
        },
        patch: {
          type: 'string',
          description: 'Unified diff patch to apply against the current note content.',
        },
        diffSummary: {
          type: 'string',
          description: 'Concise summary of the proposed note change.',
        },
        title: { type: 'string', description: 'Optional approval card title.' },
        project: { type: 'string', description: 'Optional project slug override.' },
        fromItemId: { type: 'string', description: 'Optional Handoff item/agent ID where the card is posted.' },
        itemId: { type: 'string', description: 'Alias for fromItemId.' },
        author: { type: 'string', description: 'Author label (default: agent).' },
      },
      additionalProperties: false,
    },
  }),
]);

const MCP_TOOLS_BY_NAME = new Map(MCP_TOOLS.map((t) => [t.name, t]));

/**
 * Filter the MCP tool catalog by the effective session mode context (defense-in-depth).
 * Allows read-only tools plus any tool whose policy verdict is not `'deny'` (`allow` or `ask`).
 */
export function filterMcpToolsForContext(sessionContext = {}) {
  return MCP_TOOLS.filter((tool) => isMcpToolPermittedInContext(tool.name, sessionContext));
}

function serializeJsonRpcLine(obj) {
  // JSON.stringify escapes all embedded newlines/CRs as \n / \r, guaranteeing zero literal
  // embedded newlines per the MCP 2025-2026 stdio NDJSON specification.
  return `${JSON.stringify(obj)}\n`;
}

function buildTextToolResult(data, isError = false) {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  return {
    content: [{ type: 'text', text }],
    isError: Boolean(isError),
  };
}

/**
 * Create a zero-dependency Handoff stdio MCP server instance.
 * Supports both direct in-process `handleMessage(msg)` invocation and NDJSON stdio streams.
 */
export function createHandoffMcpServer({
  api,
  env = process.env,
  sessionContext = null,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  pollWaitMs = 20000,
  nowFn = () => Date.now(),
  debug = false,
} = {}) {
  if (!api || typeof api.request !== 'function') {
    throw new Error('createHandoffMcpServer requires an api client with a request() method.');
  }

  const runtimeEnv = env && typeof env === 'object' ? { ...env } : {};
  const effectiveContext =
    sessionContext && typeof sessionContext === 'object'
      ? { ...sessionContext }
      : parseMcpSessionContext(runtimeEnv);

  // Authoritative session provenance strictly from injected runner env (NEVER from LLM args)
  const injectedSessionId = String(runtimeEnv.HANDOFF_SESSION_ID || '').trim() || null;
  const injectedItemId = String(runtimeEnv.HANDOFF_ITEM_ID || '').trim();
  const injectedDefaultBranch = String(runtimeEnv.HANDOFF_DEFAULT_BRANCH || '').trim();

  // Internal abort emitter avoids adding listeners to global `process`
  const abortEmitter = new EventEmitter();
  abortEmitter.setMaxListeners(50);

  let closed = false;
  let started = false;
  let readBuf = '';
  const inFlight = new Set();

  const logStderr = (msg) => {
    if (!debug) return;
    try {
      stderr?.write?.(`[handoff-mcp] ${msg}\n`);
    } catch {
      // Ignore stderr write errors
    }
  };

  const writeResponse = (obj) => {
    if (closed || !stdout || stdout.destroyed || stdout.writableEnded) return false;
    try {
      stdout.write(serializeJsonRpcLine(obj), 'utf8');
      return true;
    } catch {
      return false;
    }
  };

  const executeTool = async (name, rawArgs) => {
    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};

    switch (name) {
      case 'handoff_projects':
        return listProjects(api);

      case 'handoff_list':
        return listItems(api, {
          project: args.project,
          type: args.type,
          status: args.status,
          priority: args.priority,
          q: args.q,
        });

      case 'handoff_show':
        return getItemChat(api, args.itemId ?? args.id);

      case 'handoff_status':
        return getStatus(api);

      case 'handoff_proposals':
        return listProposals(api, { status: args.status || 'pending' });

      case 'handoff_propose_create':
        return proposeCreate(api, {
          title: args.title,
          project: args.project,
          type: args.type,
          status: args.status,
          priority: args.priority,
          labels: args.labels,
          codeBranch: args.codeBranch,
          codePr: args.codePr,
          chatId: args.chatId,
          body: args.body,
          fromItemId: args.fromItemId || args.itemId || injectedItemId || null,
          author: args.author || 'agent',
          sessionId: injectedSessionId,
        });

      case 'handoff_propose_update':
        return proposeUpdate(api, {
          mode: args.mode || 'update',
          itemId: args.itemId ?? args.id ?? injectedItemId,
          project: args.project,
          type: args.type,
          title: args.title,
          status: args.status,
          priority: args.priority,
          labels: args.labels,
          codeBranch: args.codeBranch ?? args.branch,
          codePr: args.codePr,
          chatId: args.chatId,
          body: args.body,
          appendNote: args.appendNote,
          author: args.author || 'agent',
          sessionId: injectedSessionId,
        });

      case 'handoff_propose_dispatch':
        return proposeDispatch(api, {
          targetItemId: args.targetItemId ?? args.itemId,
          fromItemId: args.fromItemId || injectedItemId || undefined,
          action: args.action,
          message: args.message,
          harness: args.harness,
          model: args.model,
          effort: args.effort,
          targetRunnerId: args.targetRunnerId,
          deliveryPolicy: args.deliveryPolicy,
          pipelineProfile: args.pipelineProfile ?? args.pipeline_profile,
          batchItems: args.batchItems,
          summary: args.summary,
          author: args.author || 'agent:project',
          sessionId: injectedSessionId,
        });

      case 'handoff_propose_merge':
        return proposeMerge(api, {
          itemId: args.itemId ?? args.id ?? injectedItemId,
          title: args.title,
          summary: args.summary,
          codeBranch: args.codeBranch ?? args.branch,
          targetBranch: args.targetBranch ?? args.target ?? (injectedDefaultBranch || undefined),
          codePr: args.codePr ?? args.pr,
          batchItems: args.batchItems,
          verification: args.verification,
          chatId: args.chatId,
          changeMap: args.changeMap,
          author: args.author || 'agent',
          sessionId: injectedSessionId,
        });

      case 'handoff_dispatch':
        return dispatchItem(api, {
          itemId: args.itemId ?? args.id,
          fromItemId: args.fromItemId || injectedItemId || undefined,
          action: args.action,
          message: args.message,
          codeBranch: args.codeBranch,
          codePr: args.codePr,
          chatId: args.chatId,
          harness: args.harness,
          model: args.model,
          effort: args.effort,
          targetRunnerId: args.targetRunnerId,
          deliveryPolicy: args.deliveryPolicy,
          pipelineProfile: args.pipelineProfile ?? args.pipeline_profile,
          author: args.author,
          sessionId: injectedSessionId,
        });

      case 'handoff_notify':
        return runBusNotifyCli({
          api,
          targetItemId: args.targetItemId ?? args.itemId,
          note: args.note ?? args.message,
          sourceSessionId: injectedSessionId || '',
        });

      case 'handoff_ask':
        return runBusAskCli({
          api,
          targetItemId: args.targetItemId ?? args.itemId,
          question: args.question,
          sourceSessionId: injectedSessionId || '',
          timeoutSeconds: args.timeoutSeconds ?? args.timeout ?? DEFAULT_ASK_TIMEOUT_SECONDS,
          pollWaitMs,
          signalTarget: abortEmitter,
          nowFn,
        });

      case 'handoff_delegate':
        return runBusDelegateCli({
          api,
          targetItemId: args.targetItemId ?? args.itemId,
          goal: args.goal,
          sourceSessionId: injectedSessionId || '',
        });

      case 'handoff_graph_query':
        return queryKnowledgeGraph(api, {
          q: args.q ?? args.query,
          project: args.project,
          kind: args.kind,
          seedIds: args.seedIds ?? args.seed_ids,
          maxDepth: args.maxDepth ?? args.max_depth,
          maxBytes: args.maxBytes ?? args.max_bytes,
          limit: args.limit,
        });

      case 'handoff_note_read':
        return readKnowledgeNote(api, {
          path: args.path ?? args.notePath ?? args.note_path,
        });

      case 'handoff_graph_impact':
        return getKnowledgeImpact(api, {
          target: args.target,
          itemId: args.itemId ?? args.item_id,
          codePath: args.codePath ?? args.code_path,
          project: args.project,
          maxDepth: args.maxDepth ?? args.max_depth,
          maxNodes: args.maxNodes ?? args.max_nodes,
          maxEdges: args.maxEdges ?? args.max_edges,
        });

      case 'handoff_propose_note_update':
        return proposeNoteUpdate(api, {
          notePath: args.notePath ?? args.note_path ?? args.path,
          expectedRevSha: args.expectedRevSha ?? args.expected_rev_sha,
          content: args.content,
          patch: args.patch,
          diffSummary: args.diffSummary ?? args.diff_summary ?? args.summary,
          title: args.title,
          project: args.project,
          fromItemId: args.fromItemId || args.itemId || injectedItemId || null,
          author: args.author || 'agent',
          sessionId: injectedSessionId,
        });

      default:
        throw new Error(`Unknown Handoff MCP tool "${name}".`);
    }
  };

  /**
   * Handle a single parsed JSON-RPC 2.0 request/notification object.
   * Returns a JSON-RPC 2.0 response object, or `null` for notifications (no `id`).
   */
  const handleMessage = async (msg) => {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
    const id = hasId ? msg.id : undefined;

    if (typeof msg.method !== 'string' || !msg.method.trim()) {
      if (!hasId) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid Request: missing method' },
      };
    }

    // Notifications (no id) MUST NOT receive any response per JSON-RPC 2.0 & MCP spec
    if (!hasId) {
      logStderr(`notification: ${msg.method}`);
      return null;
    }

    const method = msg.method.trim();
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    if (method === 'initialize') {
      const requestedVersion = String(params.protocolVersion || '').trim();
      const protocolVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : DEFAULT_MCP_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: 'handoff',
            version: '2.0.0',
          },
        },
      };
    }

    if (method === 'ping') {
      return {
        jsonrpc: '2.0',
        id,
        result: {},
      };
    }

    if (method === 'tools/list') {
      const tools = filterMcpToolsForContext(effectiveContext).map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      }));
      return {
        jsonrpc: '2.0',
        id,
        result: { tools },
      };
    }

    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name.trim() : '';
      if (!toolName || !MCP_TOOLS_BY_NAME.has(toolName)) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: toolName ? `Unknown tool: ${toolName}` : 'Invalid params: missing tool name',
          },
        };
      }

      if (!isMcpToolPermittedInContext(toolName, effectiveContext)) {
        const op = HANDOFF_MCP_TOOL_OPERATIONS[toolName];
        const verdict = op ? evaluateHandoffOperationPolicy(op, effectiveContext) : null;
        const reason =
          verdict?.reason || `Tool "${toolName}" is not permitted in the current session mode.`;
        return {
          jsonrpc: '2.0',
          id,
          result: buildTextToolResult(reason, true),
        };
      }

      try {
        const data = await executeTool(toolName, params.arguments);
        return {
          jsonrpc: '2.0',
          id,
          result: buildTextToolResult(data, false),
        };
      } catch (err) {
        const message = err?.message || String(err);
        logStderr(`tool ${toolName} error: ${message}`);
        return {
          jsonrpc: '2.0',
          id,
          result: buildTextToolResult(message, true),
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Method not found: ${method}`,
      },
    };
  };

  const processLine = (rawLine) => {
    const line = String(rawLine || '').replace(/\r$/, '');
    if (!line.trim()) return;

    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    const p = Promise.resolve()
      .then(() => handleMessage(parsed))
      .then((response) => {
        if (response !== null && response !== undefined) {
          writeResponse(response);
        }
      })
      .catch((err) => {
        logStderr(`unhandled error: ${err?.message || err}`);
        if (parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'id') && parsed.id !== undefined) {
          writeResponse({
            jsonrpc: '2.0',
            id: parsed.id,
            error: { code: -32603, message: 'Internal error' },
          });
        }
      })
      .finally(() => {
        inFlight.delete(p);
      });
    inFlight.add(p);
  };

  const onStdinData = (chunk) => {
    readBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let nl;
    while ((nl = readBuf.indexOf('\n')) !== -1) {
      const line = readBuf.slice(0, nl);
      readBuf = readBuf.slice(nl + 1);
      processLine(line);
    }
  };

  const onStdinEnd = () => {
    if (readBuf.trim()) {
      const trailing = readBuf;
      readBuf = '';
      processLine(trailing);
    }
    abortEmitter.emit('SIGTERM');
  };

  const onStdinClose = () => {
    abortEmitter.emit('SIGTERM');
  };

  const start = () => {
    if (started || closed) return;
    started = true;
    stdout?.on?.('error', () => {});
    stdin?.on?.('data', onStdinData);
    stdin?.once?.('end', onStdinEnd);
    stdin?.once?.('close', onStdinClose);
    if (typeof stdin?.resume === 'function') {
      stdin.resume();
    }
    logStderr('started stdio transport');
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    stdin?.removeListener?.('data', onStdinData);
    stdin?.removeListener?.('end', onStdinEnd);
    stdin?.removeListener?.('close', onStdinClose);
    abortEmitter.emit('SIGTERM');
    if (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
    }
  };

  return {
    handleMessage,
    start,
    close,
    getContext: () => ({ ...effectiveContext }),
  };
}

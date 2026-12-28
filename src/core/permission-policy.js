import {
  MAX_COMMAND_LENGTH,
  MAX_COMMAND_SEGMENTS,
  tokenizeShellCommand,
  tokenizeShellPipeline,
} from './permissions/shell-parser.js';
import {
  READ_ONLY_SHELL_COMMANDS,
  READ_ONLY_GIT_SUBCOMMANDS,
  READ_ONLY_HANDOFF_SUBCOMMANDS,
  AGENT_TRIAGE_HANDOFF_SUBCOMMANDS,
  BUS_HANDOFF_SUBCOMMANDS,
  VERIFICATION_ELIGIBLE_STAGE_PREFIXES,
  DENIED_SHELL_COMMANDS,
  isVerificationStage,
  parsePrIdentity,
  isProtectedBranchName,
  validateSingleSegment,
  classifyShellCommand,
} from './permissions/command-validators.js';
import {
  HANDOFF_OPERATION_CATEGORIES,
  HANDOFF_MCP_TOOL_OPERATIONS,
  buildReadOnlyDenyReason,
  evaluateHandoffOperationPolicy,
  isMcpToolPermittedInContext,
} from './permissions/handoff-policy.js';

export {
  MAX_COMMAND_LENGTH,
  MAX_COMMAND_SEGMENTS,
  tokenizeShellCommand,
  tokenizeShellPipeline,
  READ_ONLY_SHELL_COMMANDS,
  READ_ONLY_GIT_SUBCOMMANDS,
  READ_ONLY_HANDOFF_SUBCOMMANDS,
  AGENT_TRIAGE_HANDOFF_SUBCOMMANDS,
  BUS_HANDOFF_SUBCOMMANDS,
  VERIFICATION_ELIGIBLE_STAGE_PREFIXES,
  DENIED_SHELL_COMMANDS,
  isVerificationStage,
  parsePrIdentity,
  isProtectedBranchName,
  validateSingleSegment,
  classifyShellCommand,
  HANDOFF_OPERATION_CATEGORIES,
  HANDOFF_MCP_TOOL_OPERATIONS,
  evaluateHandoffOperationPolicy,
  isMcpToolPermittedInContext,
};

const SHELL_TOOL_NAMES = new Set([
  'run_command',
  'bash',
  'shell',
  'exec',
  'execute',
  'execute_command',
  'run_shell_command',
  'run_terminal_cmd',
  'terminal',
  'cmd',
  'sh',
  'zsh',
  'powershell',
]);

const MUTATING_FILE_KINDS = new Set(['edit', 'write', 'delete', 'move']);
const READ_ONLY_TOOL_KINDS = new Set(['read', 'search', 'think']);

const MUTATING_FILE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'write',
  'edit',
  'create_file',
  'delete_file',
  'remove_file',
  'move_file',
  'rename_file',
  'patch_file',
  'apply_patch',
  'replace_file_content',
  'multi_replace_file_content',
  'write_to_file',
  'notebook_edit',
  'str_replace_editor',
  'str_replace_based_edit_tool',
  'insert_edit',
  'save_file',
  'file_write',
  'file_edit',
  'mkdir',
  'create_directory',
]);

const READ_ONLY_TOOL_NAMES = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'list_dir',
  'list_files',
  'find_by_name',
  'grep_search',
  'glob',
  'search_files',
  'read',
  'ls',
  'cat',
  'grep',
  'ripgrep',
  'search_web',
  'web_search',
  'google_web_search',
  'websearch',
]);

// Fail-closed SSRF boundary: arbitrary URL-fetch tools must always ask interactively,
// even if a harness tags them with kind='read' or kind='search'.
const FETCH_TOOL_NAMES = new Set([
  'web_fetch',
  'fetch_url',
  'read_url_content',
  'webfetch',
]);

const HANDOFF_MCP_NAMESPACE_RE = /^(?:mcp__)?handoff__/i;
const QUALIFIED_HANDOFF_MCP_TOOL_RE = /^(?:mcp__)?handoff__([a-z0-9_]+)$/i;

function isHandoffMcpNamespace(rawToolName = '') {
  return HANDOFF_MCP_NAMESPACE_RE.test(String(rawToolName || '').trim());
}

/**
 * Match a raw ACP tool name against the exact qualified native Handoff MCP namespace
 * (`handoff__<tool>` or `mcp__handoff__<tool>`) BEFORE `stripToolNamespace()`.
 * Returns `{ rawToolName, toolName, operation }` or `null`.
 */
export function matchQualifiedHandoffMcpTool(rawToolName = '') {
  const raw = String(rawToolName || '').trim();
  const match = QUALIFIED_HANDOFF_MCP_TOOL_RE.exec(raw);
  if (!match) return null;
  const toolName = match[1].toLowerCase();
  if (!Object.hasOwn(HANDOFF_MCP_TOOL_OPERATIONS, toolName)) return null;
  return {
    rawToolName: raw,
    toolName,
    operation: HANDOFF_MCP_TOOL_OPERATIONS[toolName],
  };
}

function stripToolNamespace(toolName = '') {
  const raw = String(toolName || '').trim().toLowerCase();
  if (!raw) return '';
  if (raw.includes('__')) return raw.slice(raw.lastIndexOf('__') + 2);
  if (raw.includes(':')) return raw.slice(raw.lastIndexOf(':') + 1);
  if (raw.includes('/')) return raw.slice(raw.lastIndexOf('/') + 1);
  return raw;
}

function isMutatingFileToolName(shortName = '') {
  if (!shortName) return false;
  if (MUTATING_FILE_TOOL_NAMES.has(shortName)) return true;
  return /^(write|edit|delete|remove|create|patch|apply|replace|modify|rename|move|save)_(file|files|dir|directory|content|patch|notebook)/i.test(
    shortName
  );
}

function normalizeMergeContext(context, { action, isReadOnly, isAgent }) {
  if (action !== 'merge' || isReadOnly || isAgent) return null;
  if (context.mergeContext === false) return null;
  const raw =
    context.mergeContext && typeof context.mergeContext === 'object' ? context.mergeContext : {};
  if (raw.approved === false) return null;
  return {
    approved: true,
    mergeProposalId: String(raw.mergeProposalId || context.mergeProposalId || '').trim(),
    targetBranch: String(raw.targetBranch ?? context.targetBranch ?? '').trim(),
    sourceBranch: String(raw.sourceBranch ?? context.sourceBranch ?? '').trim(),
    codePr: String(raw.codePr ?? context.codePr ?? '').trim(),
  };
}

function normalizeDeliveryContext(context, { action, isReadOnly, isAgent, stageKey }) {
  if (action !== 'orchestrate' || isReadOnly || isAgent || stageKey !== 'stage-deliver') {
    return null;
  }
  if (!context.deliveryContext || context.deliveryContext === false) return null;
  const raw = typeof context.deliveryContext === 'object' ? context.deliveryContext : {};
  if (raw.approved === false || raw.enabled === false) return null;
  const deliveryPolicy = String(raw.deliveryPolicy ?? context.deliveryPolicy ?? 'pr_approval')
    .trim()
    .toLowerCase();
  return {
    approved: true,
    stageKey,
    deliveryPolicy: deliveryPolicy === 'branch_only' ? 'branch_only' : 'pr_approval',
    targetBranch: String(raw.targetBranch ?? context.targetBranch ?? '').trim(),
    sourceBranch: String(raw.sourceBranch ?? context.sourceBranch ?? '').trim(),
    codePr: String(raw.codePr ?? context.codePr ?? '').trim(),
    repoOwnerSlug: String(raw.repoOwnerSlug ?? context.repoOwnerSlug ?? '').trim().toLowerCase(),
  };
}

/**
 * Classify an ACP normalized permission request into tool categories.
 */
export function classifyToolRequest(reqInfo = {}) {
  const rawToolName = String(reqInfo.toolName || reqInfo.title || '').trim();
  const toolName = stripToolNamespace(rawToolName);
  const kind = String(reqInfo.kind || '').trim().toLowerCase();
  const rawInput = reqInfo.rawInput && typeof reqInfo.rawInput === 'object' ? reqInfo.rawInput : {};
  const command = String(
    reqInfo.command || rawInput.CommandLine || rawInput.command || rawInput.cmd || ''
  ).trim();

  // Fail closed: any command payload or execute kind/shell tool is evaluated as a shell command
  if (command || kind === 'execute' || SHELL_TOOL_NAMES.has(toolName)) {
    return { category: 'shell', toolName, rawToolName, kind, command };
  }

  if (MUTATING_FILE_KINDS.has(kind) || isMutatingFileToolName(toolName)) {
    return { category: 'mutating_file', toolName, rawToolName, kind, command: '' };
  }

  if (FETCH_TOOL_NAMES.has(toolName)) {
    return { category: 'other', toolName, rawToolName, kind, command: '' };
  }

  if (READ_ONLY_TOOL_NAMES.has(toolName)) {
    return { category: 'read_only', toolName, rawToolName, kind, command: '' };
  }

  if (kind === 'fetch') {
    return { category: 'other', toolName, rawToolName, kind, command: '' };
  }

  if (READ_ONLY_TOOL_KINDS.has(kind)) {
    return { category: 'read_only', toolName, rawToolName, kind, command: '' };
  }

  return { category: 'other', toolName, rawToolName, kind, command: '' };
}

/**
 * Pick a safe ACP option from `reqInfo.options`.
 * For auto-allow, strictly prefers single-use `allow_once` (never auto-selects `allow_always`
 * unless `allowPersistent` is explicitly true) so future mutating invocations remain gated.
 */
export function selectPermissionOption(
  options = [],
  decision = 'allow',
  { allowPersistent = false, author = 'runner:permission-policy', reason = '' } = {}
) {
  const list = Array.isArray(options) ? options.filter((o) => o && typeof o === 'object') : [];
  const decidedAt = new Date().toISOString();

  if (decision === 'allow') {
    const isPersistent = (o) => {
      const k = String(o.kind || '').toLowerCase();
      const id = String(o.optionId || '').toLowerCase();
      const name = String(o.name || '').toLowerCase();
      return k.includes('always') || id.includes('always') || /\balways\b/.test(name);
    };
    const isAllow = (o) => {
      const k = String(o.kind || '').toLowerCase();
      const id = String(o.optionId || '').toLowerCase();
      const name = String(o.name || '').toLowerCase();
      return (
        k.startsWith('allow') ||
        id.startsWith('allow') ||
        /^(allow|approve|yes)\b/.test(name)
      );
    };

    let chosen =
      list.find((o) => String(o.kind || '').toLowerCase() === 'allow_once') ||
      list.find((o) => String(o.optionId || '').toLowerCase() === 'allow_once') ||
      list.find((o) => isAllow(o) && !isPersistent(o)) ||
      (allowPersistent ? list.find((o) => isAllow(o)) : null) ||
      null;

    if (!chosen || !chosen.optionId) return null;
    return {
      outcome: 'selected',
      optionId: String(chosen.optionId),
      optionName: String(chosen.name || 'Allow once'),
      optionKind: String(chosen.kind || 'allow_once'),
      decidedBy: author,
      decidedAt,
      ...(reason ? { reason } : {}),
    };
  }

  // Deny
  const isReject = (o) => {
    const k = String(o.kind || '').toLowerCase();
    const id = String(o.optionId || '').toLowerCase();
    const name = String(o.name || '').toLowerCase();
    return (
      k.startsWith('reject') ||
      k.startsWith('deny') ||
      id.startsWith('reject') ||
      id.startsWith('deny') ||
      /^(reject|deny|no)\b/.test(name)
    );
  };

  const chosen =
    list.find((o) => String(o.kind || '').toLowerCase() === 'reject_once') ||
    list.find((o) => String(o.optionId || '').toLowerCase() === 'reject_once') ||
    list.find((o) => isReject(o)) ||
    null;

  if (!chosen || !chosen.optionId) {
    return {
      outcome: 'cancelled',
      optionId: '',
      optionName: 'Denied',
      optionKind: 'cancelled',
      decidedBy: author,
      decidedAt,
      ...(reason ? { reason } : {}),
    };
  }

  return {
    outcome: 'selected',
    optionId: String(chosen.optionId),
    optionName: String(chosen.name || 'Reject'),
    optionKind: String(chosen.kind || 'reject_once'),
    decidedBy: author,
    decidedAt,
    ...(reason ? { reason } : {}),
  };
}

function allowOnceOrAsk(options, rule, reason, { isEphemeralAsk = false } = {}) {
  const resolution = selectPermissionOption(options, 'allow', {
    allowPersistent: false,
    reason,
  });
  if (!resolution) {
    if (isEphemeralAsk) {
      const denyReason =
        'Blocked in ephemeral read-only ask session (non-interactive): harness offered no single-use allow_once option.';
      return {
        decision: 'deny',
        rule: 'ephemeral_ask_no_single_use_allow_option',
        reason: denyReason,
        resolution: selectPermissionOption(options, 'deny', { reason: denyReason }),
      };
    }
    return {
      decision: 'ask',
      rule: 'no_single_use_allow_option',
      reason: 'No single-use allow_once option offered by harness; falling back to user prompt',
    };
  }
  return {
    decision: 'allow',
    rule,
    reason,
    resolution,
  };
}

/**
 * Evaluate an incoming ACP `session/request_permission` payload against Handoff's
 * Hardened Denylist-Backed Read-Only Permission Gate, Stage Verification rules,
 * Scoped Merge-Session Auto-Approval, and Project Agent Dispatch Policy.
 *
 * Returns:
 * - `{ decision: 'allow', rule, reason, resolution }` — silently auto-approve via `allow_once`
 * - `{ decision: 'deny', rule, reason, resolution }`  — cleanly auto-deny via `reject_once`
 * - `{ decision: 'ask', rule, reason }`               — fall through to interactive Handoff approval card
 */
export function evaluatePermissionRequest(reqInfo = {}, context = {}) {
  const isAgent = Boolean(context.isAgent);
  const isEphemeralAsk = Boolean(context.isEphemeralAsk);
  const action = String(context.action || 'message').trim().toLowerCase();
  const isAgentPlan = isAgent && action === 'plan';
  const isReadOnly = isEphemeralAsk
    ? true
    : context.readOnly !== undefined
      ? Boolean(context.readOnly)
      : Boolean(context.sandbox) || isAgentPlan;
  const dispatchPolicy =
    String(context.dispatchPolicy || 'approval').trim().toLowerCase() === 'direct'
      ? 'direct'
      : 'approval';
  const stageKey = String(context.stageKey || '').trim().toLowerCase();
  const mergeContext = normalizeMergeContext(context, { action, isReadOnly, isAgent });
  const deliveryContext = normalizeDeliveryContext(context, {
    action,
    isReadOnly,
    isAgent,
    stageKey,
  });
  const options = Array.isArray(reqInfo?.options) ? reqInfo.options : [];

  const classified = classifyToolRequest(reqInfo);

  // 0. Native Handoff MCP qualified-namespace gate & anti-spoofing guard
  //    Evaluated BEFORE Step 1 read_only so spoofed or unverified tools cannot bypass via kind='read'.
  //    Skipped when classified as a shell/command payload so shell commands ALWAYS go through Step 3.
  if (classified.category !== 'shell' && !classified.command) {
    const rawTool = classified.rawToolName;
    const isHandoffNs = isHandoffMcpNamespace(rawTool);
    const matched = matchQualifiedHandoffMcpTool(rawTool);

    // Case A: Verified qualified Handoff MCP tool with native Handoff MCP enabled for this session
    if (matched && context.handoffMcpEnabled === true) {
      if (matched.operation.category === 'read_only') {
        const reason = `Auto-approved Handoff MCP read-only tool (${matched.toolName})`;
        return allowOnceOrAsk(options, 'handoff_mcp_readonly', reason, { isEphemeralAsk });
      }
      const mcpVerdict = evaluateHandoffOperationPolicy(
        {
          category: matched.operation.category,
          subcommand: matched.operation.subcommand,
          reason: `Handoff MCP tool (${matched.toolName}) requires user approval`,
        },
        {
          isAgent,
          isAgentPlan,
          isEphemeralAsk,
          isReadOnly,
          dispatchPolicy,
          action,
        }
      );
      if (mcpVerdict) {
        if (mcpVerdict.decision === 'allow') {
          return allowOnceOrAsk(options, mcpVerdict.rule, mcpVerdict.reason, { isEphemeralAsk });
        }
        if (mcpVerdict.decision === 'deny') {
          return {
            decision: 'deny',
            rule: mcpVerdict.rule,
            reason: mcpVerdict.reason,
            resolution: selectPermissionOption(options, 'deny', { reason: mcpVerdict.reason }),
          };
        }
        return mcpVerdict;
      }
    }

    // Case B: Handoff MCP namespace used for an unknown tool OR when Handoff MCP is not enabled
    if (isHandoffNs) {
      if (isEphemeralAsk) {
        const reason = `Blocked in ephemeral read-only ask session (non-interactive): Handoff MCP tool "${rawTool}" is denied.`;
        return {
          decision: 'deny',
          rule: 'ephemeral_ask_deny_other_tool',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      if (!matched) {
        return {
          decision: 'ask',
          rule: 'handoff_mcp_unknown_tool',
          reason: `Unknown Handoff MCP tool "${rawTool}" requires user approval`,
        };
      }
      return {
        decision: 'ask',
        rule: 'handoff_mcp_not_enabled',
        reason: `Handoff MCP tool "${rawTool}" requested while native Handoff MCP is not enabled for this session`,
      };
    }

    // Case C: Foreign namespace or bare spoof attempting to impersonate a canonical Handoff MCP tool
    if (Object.hasOwn(HANDOFF_MCP_TOOL_OPERATIONS, classified.toolName)) {
      const reason = `Blocked spoofed Handoff MCP tool "${rawTool || classified.toolName}": Handoff MCP tools must originate from the verified \`handoff\` MCP server namespace.`;
      return {
        decision: 'deny',
        rule: 'handoff_mcp_spoof_denied',
        reason,
        resolution: selectPermissionOption(options, 'deny', { reason }),
      };
    }
  }

  // 1. Read-only non-shell tools (read_file, grep_search, list_dir, kind='read'|'search')
  if (classified.category === 'read_only') {
    const reason = `Auto-approved read-only tool (${classified.toolName || classified.kind || 'read'})`;
    return allowOnceOrAsk(options, 'readonly_tool', reason, { isEphemeralAsk });
  }

  // 2. File edit/write/delete tools
  if (classified.category === 'mutating_file') {
    if (isReadOnly) {
      const label = reqInfo.toolName || reqInfo.title || classified.toolName || 'file edit';
      const targetSuffix = reqInfo.filePath ? ` on ${reqInfo.filePath}` : '';
      const reason = buildReadOnlyDenyReason({
        isAgent,
        isAgentPlan,
        isEphemeralAsk,
        detail: `file edit (${label}${targetSuffix}) is disabled`,
      });
      const resolution = selectPermissionOption(options, 'deny', { reason });
      return { decision: 'deny', rule: 'readonly_deny_file_edit', reason, resolution };
    }
    return {
      decision: 'ask',
      rule: 'writable_ask_file_edit',
      reason: `File edit (${classified.toolName || 'edit'}) requires user approval in writable mode`,
    };
  }

  // 3. Shell / command execution tools
  if (classified.category === 'shell') {
    if (!classified.command) {
      if (isReadOnly) {
        const reason = buildReadOnlyDenyReason({
          isAgent,
          isAgentPlan,
          isEphemeralAsk,
          detail: 'empty or uninspectable shell command cannot be verified as read-only',
        });
        return {
          decision: 'deny',
          rule: 'readonly_deny_empty_shell',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      return {
        decision: 'ask',
        rule: 'writable_ask_empty_shell',
        reason: 'Uninspectable shell command requires user approval',
      };
    }

    const shell = classifyShellCommand(classified.command, {
      cliPath: context.cliPath,
      cwd: context.cwd,
      mergeContext,
      deliveryContext,
    });

    if (shell.category === 'read_only') {
      return allowOnceOrAsk(options, shell.rule, shell.reason, { isEphemeralAsk });
    }

    if (shell.category === 'read_only_verify') {
      const verifyAllowed =
        !isEphemeralAsk &&
        ((!isAgent && isVerificationStage(stageKey)) || Boolean(mergeContext?.approved));
      if (verifyAllowed) {
        return allowOnceOrAsk(options, shell.rule, shell.reason, { isEphemeralAsk });
      }
      if (isReadOnly) {
        const reason = buildReadOnlyDenyReason({
          isAgent,
          isAgentPlan,
          isEphemeralAsk,
          detail: `${shell.reason} is only auto-allowed in plan/explore/review verification stages`,
        });
        return {
          decision: 'deny',
          rule: 'readonly_deny_verify',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      return {
        decision: 'ask',
        rule: 'writable_ask_verify',
        reason: shell.reason,
      };
    }

    if (shell.category === 'merge_allowed') {
      if (mergeContext?.approved) {
        return allowOnceOrAsk(options, shell.rule, shell.reason);
      }
      if (isReadOnly) {
        const reason = buildReadOnlyDenyReason({
          isAgent,
          detail: shell.reason,
        });
        return {
          decision: 'deny',
          rule: shell.rule || 'readonly_deny_shell',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      return {
        decision: 'ask',
        rule: 'writable_ask_merge_command',
        reason: shell.reason,
      };
    }

    if (
      shell.category === 'merge_denied_force_push' ||
      shell.category === 'merge_denied_branch_delete'
    ) {
      const reason = isReadOnly
        ? buildReadOnlyDenyReason({ isAgent, detail: shell.reason })
        : shell.category === 'merge_denied_branch_delete'
          ? `Blocked in merge session: ${shell.reason}. Never force-delete (-D) or delete protected branches.`
          : `Blocked in merge session: ${shell.reason}. Never force-push or delete protected target branches.`;
      return {
        decision: 'deny',
        rule:
          shell.rule ||
          (shell.category === 'merge_denied_branch_delete'
            ? 'merge_deny_branch_delete'
            : 'merge_deny_force_push'),
        reason,
        resolution: selectPermissionOption(options, 'deny', { reason }),
      };
    }

    if (shell.category === 'delivery_allowed') {
      if (deliveryContext?.approved) {
        return allowOnceOrAsk(options, shell.rule, shell.reason);
      }
      if (isReadOnly) {
        const reason = buildReadOnlyDenyReason({ isAgent, detail: shell.reason });
        return {
          decision: 'deny',
          rule: shell.rule || 'readonly_deny_shell',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      return {
        decision: 'ask',
        rule: 'writable_ask_delivery_command',
        reason: shell.reason,
      };
    }

    if (
      shell.category === 'delivery_denied_force_push' ||
      shell.category === 'delivery_denied_protected_branch'
    ) {
      const reason = isReadOnly
        ? buildReadOnlyDenyReason({ isAgent, detail: shell.reason })
        : `Blocked in orchestrate delivery stage: ${shell.reason}.`;
      return {
        decision: 'deny',
        rule:
          shell.rule ||
          (shell.category === 'delivery_denied_force_push'
            ? 'delivery_deny_force_push'
            : 'delivery_deny_protected_branch'),
        reason,
        resolution: selectPermissionOption(options, 'deny', { reason }),
      };
    }

    const handoffVerdict = evaluateHandoffOperationPolicy(
      {
        category: shell.category,
        subcommand: shell.subcommand,
        reason: shell.reason,
      },
      {
        isAgent,
        isAgentPlan,
        isEphemeralAsk,
        isReadOnly,
        dispatchPolicy,
        action,
      }
    );
    if (handoffVerdict) {
      if (handoffVerdict.decision === 'allow') {
        return allowOnceOrAsk(options, handoffVerdict.rule, handoffVerdict.reason, {
          isEphemeralAsk,
        });
      }
      if (handoffVerdict.decision === 'deny') {
        return {
          decision: 'deny',
          rule: handoffVerdict.rule,
          reason: handoffVerdict.reason,
          resolution: selectPermissionOption(options, 'deny', {
            reason: handoffVerdict.reason,
          }),
        };
      }
      return handoffVerdict;
    }

    // Mutating or unsafe shell command (denied binary, unknown binary, dangerous flag, unsafe syntax)
    if (isReadOnly) {
      const reason = buildReadOnlyDenyReason({
        isAgent,
        isAgentPlan,
        isEphemeralAsk,
        detail: shell.reason,
      });
      return {
        decision: 'deny',
        rule: shell.rule || 'readonly_deny_shell',
        reason,
        resolution: selectPermissionOption(options, 'deny', { reason }),
      };
    }

    return {
      decision: 'ask',
      rule: shell.rule || 'writable_ask_shell',
      reason: shell.reason,
    };
  }

  // 4. Other tools (e.g. fetch, browser, unknown MCP tools)
  if (isEphemeralAsk) {
    const reason = `Blocked in ephemeral read-only ask session (non-interactive): tool "${reqInfo.toolName || reqInfo.title || 'tool'}" is denied.`;
    return {
      decision: 'deny',
      rule: 'ephemeral_ask_deny_other_tool',
      reason,
      resolution: selectPermissionOption(options, 'deny', { reason }),
    };
  }
  return {
    decision: 'ask',
    rule: 'default_ask',
    reason: `Tool "${reqInfo.toolName || reqInfo.title || 'tool'}" requires user approval`,
  };
}

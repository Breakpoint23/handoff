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
  const toolName = stripToolNamespace(reqInfo.toolName || reqInfo.title || '');
  const kind = String(reqInfo.kind || '').trim().toLowerCase();
  const rawInput = reqInfo.rawInput && typeof reqInfo.rawInput === 'object' ? reqInfo.rawInput : {};
  const command = String(
    reqInfo.command || rawInput.CommandLine || rawInput.command || rawInput.cmd || ''
  ).trim();

  // Fail closed: any command payload or execute kind/shell tool is evaluated as a shell command
  if (command || kind === 'execute' || SHELL_TOOL_NAMES.has(toolName)) {
    return { category: 'shell', toolName, kind, command };
  }

  if (MUTATING_FILE_KINDS.has(kind) || isMutatingFileToolName(toolName)) {
    return { category: 'mutating_file', toolName, kind, command: '' };
  }

  if (FETCH_TOOL_NAMES.has(toolName)) {
    return { category: 'other', toolName, kind, command: '' };
  }

  if (READ_ONLY_TOOL_NAMES.has(toolName)) {
    return { category: 'read_only', toolName, kind, command: '' };
  }

  if (kind === 'fetch') {
    return { category: 'other', toolName, kind, command: '' };
  }

  if (READ_ONLY_TOOL_KINDS.has(kind)) {
    return { category: 'read_only', toolName, kind, command: '' };
  }

  return { category: 'other', toolName, kind, command: '' };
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

function buildReadOnlyDenyReason({ isAgent, isAgentPlan = false, isEphemeralAsk = false, detail }) {
  if (isEphemeralAsk) {
    return `Blocked in ephemeral read-only ask session: ${detail}. Inter-Agent Bus ask sessions are strictly read-only and non-interactive.`;
  }
  if (isAgentPlan) {
    return `Blocked in Research & Plan (read-only) mode: ${detail}. Wait for Independent Plan Review to finish, then approve Create Tickets from Plan or switch to Advisor/Hands-On mode.`;
  }
  if (isAgent) {
    return `Blocked in Advisor (read-only) mode: ${detail}. Switch to Hands-On mode or dispatch a dedicated ticket to make repository changes.`;
  }
  return `Blocked in read-only sandbox mode: ${detail}. Switch to an unsandboxed Work session to modify files or run mutating commands.`;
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

    if (shell.category === 'merge_denied_force_push') {
      const reason = isReadOnly
        ? buildReadOnlyDenyReason({ isAgent, detail: shell.reason })
        : `Blocked in merge session: ${shell.reason}. Never force-push or delete protected target branches.`;
      return {
        decision: 'deny',
        rule: shell.rule || 'merge_deny_force_push',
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

    if (shell.category === 'handoff_triage') {
      if (isEphemeralAsk) {
        const reason = `Blocked in ephemeral read-only ask session: confused-deputy guard denies \`handoff ${shell.subcommand}\` during inter-agent Q&A.`;
        return {
          decision: 'deny',
          rule: 'ephemeral_ask_deny_handoff_triage',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      if (isAgentPlan) {
        const reason = `Blocked in Research & Plan (read-only) mode: do not call \`handoff ${shell.subcommand}\` during Research & Plan stages. Output your Proposed Ticket Breakdown in Markdown first so Independent Plan Review can verify it before ticket creation.`;
        return {
          decision: 'deny',
          rule: 'agent_plan_deny_handoff_triage',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      if (isAgent) {
        const reason = `Allowed Project Agent Handoff triage command (handoff ${shell.subcommand})`;
        return allowOnceOrAsk(options, 'agent_handoff_triage', reason, { isEphemeralAsk });
      }
      if (isReadOnly) {
        const reason =
          'Blocked in read-only sandbox mode: do not invoke Handoff proposal CLI during read-only runs — output your response directly.';
        return {
          decision: 'deny',
          rule: 'plan_deny_handoff_cli',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      return {
        decision: 'ask',
        rule: 'writable_ask_handoff_cli',
        reason: shell.reason,
      };
    }

    if (shell.category === 'handoff_dispatch') {
      if (isEphemeralAsk) {
        const reason =
          'Blocked in ephemeral read-only ask session: confused-deputy guard denies `handoff dispatch` during inter-agent Q&A even on direct-dispatch projects.';
        return {
          decision: 'deny',
          rule: 'ephemeral_ask_deny_handoff_dispatch',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      if (isAgentPlan) {
        const reason =
          'Blocked in Research & Plan (read-only) mode: direct `handoff dispatch` is disabled during Research & Plan stages. Output your Proposed Ticket Breakdown in Markdown first.';
        return {
          decision: 'deny',
          rule: 'agent_plan_deny_handoff_dispatch',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      if (isAgent) {
        if (dispatchPolicy === 'direct') {
          const reason = 'Allowed Project Agent direct dispatch (Dispatch Policy = Direct Dispatch)';
          return allowOnceOrAsk(options, 'agent_direct_dispatch', reason, { isEphemeralAsk });
        }
        const reason =
          'Blocked by Dispatch Policy (Ask via Dispatch Card): direct `handoff dispatch` is disabled. Use `handoff propose-dispatch` instead so the user can approve or override via a Dispatch Card.';
        return {
          decision: 'deny',
          rule: 'agent_dispatch_policy_approval',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      if (isReadOnly) {
        const reason = buildReadOnlyDenyReason({
          isAgent: false,
          detail: 'direct `handoff dispatch` is not allowed',
        });
        return {
          decision: 'deny',
          rule: 'readonly_deny_dispatch',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      return {
        decision: 'ask',
        rule: 'writable_ask_dispatch',
        reason: shell.reason,
      };
    }

    if (shell.category === 'handoff_bus_delegate') {
      if (isEphemeralAsk) {
        const reason =
          'Blocked in ephemeral read-only ask session: confused-deputy guard denies `handoff delegate` during inter-agent Q&A even on direct-dispatch projects.';
        return {
          decision: 'deny',
          rule: 'ephemeral_ask_deny_bus_delegate',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      if (isAgentPlan) {
        const reason =
          'Blocked in Research & Plan (read-only) mode: `handoff delegate` is disabled during Research & Plan stages.';
        return {
          decision: 'deny',
          rule: 'agent_plan_deny_bus_delegate',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      if (!isAgent) {
        const reason =
          'Blocked for ticket sessions: `handoff delegate` is restricted to Workspace/Project Agent (`AGENT-*`) channels. Use `handoff notify` or `handoff ask` instead.';
        return {
          decision: 'deny',
          rule: 'ticket_deny_bus_delegate',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      return allowOnceOrAsk(
        options,
        'agent_bus_delegate_allowed',
        'Allowed Inter-Agent Bus delegation (handoff delegate); server enforces caller∩target dispatch policy',
        { isEphemeralAsk }
      );
    }

    if (shell.category === 'handoff_bus_notify') {
      if (isEphemeralAsk) {
        const reason =
          'Blocked in ephemeral read-only ask session: `handoff notify` is disabled during inter-agent Q&A.';
        return {
          decision: 'deny',
          rule: 'ephemeral_ask_deny_bus_notify',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      if (isAgentPlan) {
        const reason =
          'Blocked in Research & Plan (read-only) mode: `handoff notify` is disabled during Research & Plan stages.';
        return {
          decision: 'deny',
          rule: 'agent_plan_deny_bus_notify',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      if (!isAgent && isReadOnly) {
        const reason = buildReadOnlyDenyReason({
          isAgent: false,
          detail: '`handoff notify` is disabled during read-only ticket runs',
        });
        return {
          decision: 'deny',
          rule: 'readonly_deny_bus_notify',
          reason,
          resolution: selectPermissionOption(options, 'deny', { reason }),
        };
      }
      return allowOnceOrAsk(
        options,
        'handoff_bus_notify_allowed',
        'Allowed Inter-Agent Bus async peer note (handoff notify)',
        { isEphemeralAsk }
      );
    }

    if (shell.category === 'handoff_bus_ask') {
      return allowOnceOrAsk(
        options,
        'handoff_bus_ask_allowed',
        'Allowed Inter-Agent Bus read-only query (handoff ask)',
        { isEphemeralAsk }
      );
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

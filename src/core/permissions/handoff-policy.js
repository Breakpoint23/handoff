/**
 * Shared Handoff operation permission policy evaluator used by both the shell-CLI
 * permission gate (`src/core/permission-policy.js`) and native MCP tool authorization (FEAT-049).
 */

export const HANDOFF_OPERATION_CATEGORIES = Object.freeze([
  'handoff_triage',
  'handoff_dispatch',
  'handoff_bus_delegate',
  'handoff_bus_notify',
  'handoff_bus_ask',
]);

export function buildReadOnlyDenyReason({
  isAgent,
  isAgentPlan = false,
  isEphemeralAsk = false,
  detail,
}) {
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

/**
 * Evaluate permission policy for a classified Handoff operation (`handoff_*`).
 *
 * Returns `{ decision: 'allow'|'deny'|'ask', rule, reason }`, or `null` if
 * `operation.category` is not a recognized Handoff operation category.
 */
export function evaluateHandoffOperationPolicy(operation = {}, context = {}) {
  const category = String(operation?.category || '').trim();
  if (!HANDOFF_OPERATION_CATEGORIES.includes(category)) {
    return null;
  }

  const subcommand = String(operation?.subcommand || '').trim();
  const opReason = String(operation?.reason || '').trim();

  const isAgent = Boolean(context.isAgent);
  const isEphemeralAsk = Boolean(context.isEphemeralAsk);
  const action = String(context.action || 'message').trim().toLowerCase();
  const isAgentPlan =
    context.isAgentPlan !== undefined ? Boolean(context.isAgentPlan) : isAgent && action === 'plan';
  const isReadOnly = isEphemeralAsk
    ? true
    : context.isReadOnly !== undefined
      ? Boolean(context.isReadOnly)
      : context.readOnly !== undefined
        ? Boolean(context.readOnly)
        : Boolean(context.sandbox) || isAgentPlan;
  const dispatchPolicy =
    String(context.dispatchPolicy || 'approval').trim().toLowerCase() === 'direct'
      ? 'direct'
      : 'approval';

  if (category === 'handoff_triage') {
    if (isEphemeralAsk) {
      return {
        decision: 'deny',
        rule: 'ephemeral_ask_deny_handoff_triage',
        reason: `Blocked in ephemeral read-only ask session: confused-deputy guard denies \`handoff ${subcommand}\` during inter-agent Q&A.`,
      };
    }
    if (isAgentPlan) {
      return {
        decision: 'deny',
        rule: 'agent_plan_deny_handoff_triage',
        reason: `Blocked in Research & Plan (read-only) mode: do not call \`handoff ${subcommand}\` during Research & Plan stages. Output your Proposed Ticket Breakdown in Markdown first so Independent Plan Review can verify it before ticket creation.`,
      };
    }
    if (isAgent) {
      return {
        decision: 'allow',
        rule: 'agent_handoff_triage',
        reason: `Allowed Project Agent Handoff triage command (handoff ${subcommand})`,
      };
    }
    if (isReadOnly) {
      return {
        decision: 'deny',
        rule: 'plan_deny_handoff_cli',
        reason:
          'Blocked in read-only sandbox mode: do not invoke Handoff proposal CLI during read-only runs — output your response directly.',
      };
    }
    return {
      decision: 'ask',
      rule: 'writable_ask_handoff_cli',
      reason: opReason || `Handoff triage command (${subcommand || 'triage'}) requires user approval`,
    };
  }

  if (category === 'handoff_dispatch') {
    if (isEphemeralAsk) {
      return {
        decision: 'deny',
        rule: 'ephemeral_ask_deny_handoff_dispatch',
        reason:
          'Blocked in ephemeral read-only ask session: confused-deputy guard denies `handoff dispatch` during inter-agent Q&A even on direct-dispatch projects.',
      };
    }
    if (isAgentPlan) {
      return {
        decision: 'deny',
        rule: 'agent_plan_deny_handoff_dispatch',
        reason:
          'Blocked in Research & Plan (read-only) mode: direct `handoff dispatch` is disabled during Research & Plan stages. Output your Proposed Ticket Breakdown in Markdown first.',
      };
    }
    if (isAgent) {
      if (dispatchPolicy === 'direct') {
        return {
          decision: 'allow',
          rule: 'agent_direct_dispatch',
          reason: 'Allowed Project Agent direct dispatch (Dispatch Policy = Direct Dispatch)',
        };
      }
      return {
        decision: 'deny',
        rule: 'agent_dispatch_policy_approval',
        reason:
          'Blocked by Dispatch Policy (Ask via Dispatch Card): direct `handoff dispatch` is disabled. Use `handoff propose-dispatch` instead so the user can approve or override via a Dispatch Card.',
      };
    }
    if (isReadOnly) {
      return {
        decision: 'deny',
        rule: 'readonly_deny_dispatch',
        reason: buildReadOnlyDenyReason({
          isAgent: false,
          detail: 'direct `handoff dispatch` is not allowed',
        }),
      };
    }
    return {
      decision: 'ask',
      rule: 'writable_ask_dispatch',
      reason: opReason || 'Direct Handoff dispatch requires user approval',
    };
  }

  if (category === 'handoff_bus_delegate') {
    if (isEphemeralAsk) {
      return {
        decision: 'deny',
        rule: 'ephemeral_ask_deny_bus_delegate',
        reason:
          'Blocked in ephemeral read-only ask session: confused-deputy guard denies `handoff delegate` during inter-agent Q&A even on direct-dispatch projects.',
      };
    }
    if (isAgentPlan) {
      return {
        decision: 'deny',
        rule: 'agent_plan_deny_bus_delegate',
        reason:
          'Blocked in Research & Plan (read-only) mode: `handoff delegate` is disabled during Research & Plan stages.',
      };
    }
    if (!isAgent) {
      return {
        decision: 'deny',
        rule: 'ticket_deny_bus_delegate',
        reason:
          'Blocked for ticket sessions: `handoff delegate` is restricted to Workspace/Project Agent (`AGENT-*`) channels. Use `handoff notify` or `handoff ask` instead.',
      };
    }
    return {
      decision: 'allow',
      rule: 'agent_bus_delegate_allowed',
      reason:
        'Allowed Inter-Agent Bus delegation (handoff delegate); server enforces caller∩target dispatch policy',
    };
  }

  if (category === 'handoff_bus_notify') {
    if (isEphemeralAsk) {
      return {
        decision: 'deny',
        rule: 'ephemeral_ask_deny_bus_notify',
        reason:
          'Blocked in ephemeral read-only ask session: `handoff notify` is disabled during inter-agent Q&A.',
      };
    }
    if (isAgentPlan) {
      return {
        decision: 'deny',
        rule: 'agent_plan_deny_bus_notify',
        reason:
          'Blocked in Research & Plan (read-only) mode: `handoff notify` is disabled during Research & Plan stages.',
      };
    }
    if (!isAgent && isReadOnly) {
      return {
        decision: 'deny',
        rule: 'readonly_deny_bus_notify',
        reason: buildReadOnlyDenyReason({
          isAgent: false,
          detail: '`handoff notify` is disabled during read-only ticket runs',
        }),
      };
    }
    return {
      decision: 'allow',
      rule: 'handoff_bus_notify_allowed',
      reason: 'Allowed Inter-Agent Bus async peer note (handoff notify)',
    };
  }

  // category === 'handoff_bus_ask'
  return {
    decision: 'allow',
    rule: 'handoff_bus_ask_allowed',
    reason: 'Allowed Inter-Agent Bus read-only query (handoff ask)',
  };
}

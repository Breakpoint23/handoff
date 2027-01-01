import { requireOperatorSession } from '../core/security.js';
import { isFeatureEnabled } from '../core/hardening.js';
import { isEphemeralAskSession } from '../core/agent-bus.js';
import { ITEM_AGENT_TYPE, ITEM_QA_AGENT_TYPE } from '../core/markdown.js';
import {
  stripReservedProposalKeys,
  validateClarifyAnswers,
} from '../core/clarify-contract.js';
import { validatePipelineProfileCandidates } from '../core/orchestrator.js';

function collectProposalSessionIds(body, headers) {
  const sessionIds = new Set();
  const addCandidate = (value) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (trimmed) sessionIds.add(trimmed);
  };

  addCandidate(body?.sessionId);
  addCandidate(body?.session_id);

  const rawHeader = headers?.['x-handoff-session-id'];
  const headerValues = Array.isArray(rawHeader) ? rawHeader : [rawHeader];
  for (const entry of headerValues) {
    if (typeof entry !== 'string') continue;
    for (const part of entry.split(',')) {
      addCandidate(part);
    }
  }
  return sessionIds;
}

async function checkProposalSessionGuard({ store, body, headers }) {
  if (typeof store?.getSession !== 'function') return null;
  const candidateSessionIds = collectProposalSessionIds(body, headers);
  if (candidateSessionIds.size === 0) return null;

  const requestedMode = body?.mode || 'update';

  for (const sid of candidateSessionIds) {
    let session = null;
    try {
      session = await store.getSession(sid);
    } catch (err) {
      if (err?.code !== '22P02') throw err;
    }
    if (!session) continue;

    if (isEphemeralAskSession(session)) {
      return {
        status: 403,
        body: {
          error:
            'Proposal creation is blocked inside ephemeral read-only ask sessions (confused-deputy guard).',
          code: 'BUS_ASK_PROPOSAL_BLOCKED',
        },
      };
    }

    const sourceItem =
      session.item_id && typeof store.getItem === 'function'
        ? await store.getItem(session.item_id)
        : null;
    const sessionQaMode = String(session.metadata?.qa_mode ?? session.metadata?.qaMode ?? '')
      .trim()
      .toLowerCase();
    if (sourceItem?.type === ITEM_QA_AGENT_TYPE || sessionQaMode === 'bug-hunt') {
      return {
        status: 403,
        body: {
          error:
            'Proposal creation is blocked inside read-only QA Agent and bug-hunt sessions. Report verified findings in the structured qa-verdict JSON block instead.',
          code: 'QA_SESSION_PROPOSAL_BLOCKED',
        },
      };
    }

    const sessionAction = String(session.action || '').trim().toLowerCase();
    if (sessionAction === 'plan' && requestedMode !== 'plan') {
      if (sourceItem?.type === ITEM_AGENT_TYPE) {
        return {
          status: 403,
          body: {
            error:
              'Non-plan proposal creation is blocked during Research & Plan (read-only) mode. Output your plan in Markdown first.',
            code: 'BUS_PLAN_PROPOSAL_BLOCKED',
          },
        };
      }
    }
  }

  return null;
}

/**
 * DB-Native Proposals HTTP routes (list, create, dismiss-stale, approve, reject).
 * Extracted from src/server.js to keep server routing modular and cohesive.
 */
export function createProposalHandlers({
  store,
  hub = null,
  sendJson,
  readJsonBody,
  resolveConfig = null,
  getAuthState = null,
  notifyPermissionWaiters = () => {},
}) {
  async function handleProposalRoutes(req, res, { method, pathname, urlObj, cfg, authState }) {
    const effectiveCfg = cfg ?? (typeof resolveConfig === 'function' ? resolveConfig() : {});
    const effectiveAuth =
      authState ??
      (typeof getAuthState === 'function'
        ? await getAuthState(req, effectiveCfg)
        : { username: 'user' });

    if (method === 'GET' && pathname === '/api/proposals') {
      const status = urlObj.searchParams.get('status') || 'pending';
      const itemId = urlObj.searchParams.get('itemId') || null;
      const proposals = await store.listProposals({ status, itemId });
      sendJson(res, 200, { proposals });
      return true;
    }

    if (
      method === 'POST' &&
      (pathname === '/api/proposals' || pathname === '/api/proposals/create')
    ) {
      const body = await readJsonBody(req);
      const guardRejection = await checkProposalSessionGuard({
        store,
        body,
        headers: req.headers,
      });
      if (guardRejection) {
        sendJson(res, guardRejection.status, guardRejection.body);
        return true;
      }
      const profileCheck = validatePipelineProfileCandidates(
        body.pipelineProfile,
        body.pipeline_profile,
        body.payload?.pipelineProfile,
        body.payload?.pipeline_profile,
        body.metadata?.pipelineProfile,
        body.metadata?.pipeline_profile,
        body.payload?.metadata?.pipelineProfile,
        body.payload?.metadata?.pipeline_profile,
        body.metadata?.orchestration?.pipelineProfile,
        body.metadata?.orchestration?.pipeline_profile,
        body.payload?.metadata?.orchestration?.pipelineProfile,
        body.payload?.metadata?.orchestration?.pipeline_profile
      );
      if (!profileCheck.ok) {
        sendJson(res, 400, {
          error: profileCheck.error,
          code: 'INVALID_PIPELINE_PROFILE',
        });
        return true;
      }
      const topLevelProfileCheck = validatePipelineProfileCandidates(
        body.pipelineProfile,
        body.pipeline_profile
      );
      let rawPayload;
      if (body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)) {
        rawPayload = { ...body.payload };
        if (topLevelProfileCheck.value) {
          rawPayload.pipeline_profile = topLevelProfileCheck.value;
          delete rawPayload.pipelineProfile;
        }
      } else {
        rawPayload = {
          project: body.project,
          type: body.type,
          title: body.title,
          status: body.status,
          priority: body.priority,
          labels: body.labels,
          code_branch: body.codeBranch ?? body.code_branch ?? body.branch,
          target_branch: body.targetBranch ?? body.target_branch ?? body.target,
          code_pr: body.codePr ?? body.code_pr ?? body.pr,
          chat_id: body.chatId ?? body.chat_id,
          body: body.body,
          append_note: body.appendNote ?? body.append_note,
          target_item_id: body.targetItemId ?? body.target_item_id,
          action: body.action,
          message: body.message,
          harness: body.harness,
          model: body.model,
          effort: body.effort ?? body.reasoningEffort ?? body.reasoning_effort,
          target_runner_id: body.targetRunnerId ?? body.target_runner_id,
          batch_items: body.batchItems ?? body.batch_items,
          verification: body.verification ?? body.verdict,
          delivery_policy: body.deliveryPolicy ?? body.delivery_policy,
          ...(profileCheck.value ? { pipeline_profile: profileCheck.value } : {}),
          change_map: body.changeMap ?? body.change_map,
          ...(body.notePath !== undefined || body.note_path !== undefined
            ? { note_path: body.notePath ?? body.note_path }
            : {}),
          ...(body.expectedRevSha !== undefined || body.expected_rev_sha !== undefined
            ? { expected_rev_sha: body.expectedRevSha ?? body.expected_rev_sha }
            : {}),
          ...(body.content !== undefined ? { content: body.content } : {}),
          ...(body.patch !== undefined ? { patch: body.patch } : {}),
          ...(body.diffSummary !== undefined || body.diff_summary !== undefined
            ? { diff_summary: body.diffSummary ?? body.diff_summary }
            : {}),
          ...(typeof body.sandbox === 'boolean' ? { sandbox: body.sandbox } : {}),
          ...(body.metadata && typeof body.metadata === 'object' && !Array.isArray(body.metadata)
            ? { metadata: body.metadata }
            : {}),
        };
      }
      const payload = stripReservedProposalKeys(rawPayload);
      const result = await store.createProposal({
        mode: body.mode || 'update',
        itemId: body.itemId || body.item_id || body.fromItemId || body.from_item_id || null,
        sessionId: body.sessionId || body.session_id || null,
        title: body.proposalTitle || body.title || '',
        summary: body.summary || body.appendNote || body.append_note || '',
        author: body.author || 'agent',
        payload,
        postChatMessage: body.postChatMessage !== false,
      });
      if (result.proposal.item_id) {
        hub?.emitItem(result.proposal.item_id, 'proposal_update', {
          proposal: result.proposal,
        });
        if (result.message) {
          hub?.emitItem(result.proposal.item_id, 'message', { message: result.message });
        }
        if (result.session) {
          hub?.emitItem(result.proposal.item_id, 'session_update', { session: result.session });
        }
        hub?.emitGlobal(
          'item_updated',
          result.item ? { item: result.item } : { itemId: result.proposal.item_id }
        );
      }
      hub?.emitGlobal('proposal_updated', { proposal: result.proposal });
      sendJson(res, 201, result);
      return true;
    }

    if (method === 'POST' && pathname === '/api/proposals/dismiss-stale') {
      if (
        !requireOperatorSession(effectiveAuth, res, {
          sendJson,
          message: 'Runner bearer tokens cannot dismiss proposals. Approve or dismiss from the Web UI.',
        })
      ) {
        return true;
      }
      const body = await readJsonBody(req);
      const rawProposalIds =
        body.proposalIds !== undefined
          ? body.proposalIds
          : body.proposal_ids !== undefined
            ? body.proposal_ids
            : undefined;
      let proposalIds = null;
      if (rawProposalIds !== undefined && rawProposalIds !== null) {
        if (!Array.isArray(rawProposalIds)) {
          sendJson(res, 400, {
            error: 'proposalIds must be an array of proposal ID strings',
          });
          return true;
        }
        const normalizedIds = [];
        for (const rawId of rawProposalIds) {
          if (typeof rawId !== 'string' || !rawId.trim()) {
            sendJson(res, 400, {
              error: 'proposalIds must contain only non-empty strings',
            });
            return true;
          }
          normalizedIds.push(rawId.trim());
        }
        proposalIds = normalizedIds;
      }
      const result = await store.dismissStaleProposals({
        itemId: body.itemId || body.item_id || null,
        proposalIds,
        staleHours: body.staleHours ?? body.stale_hours ?? 24,
        author: effectiveAuth.username || 'user',
      });
      const touchedItems = new Set();
      for (const sp of result.proposals || []) {
        if (sp.item_id) {
          touchedItems.add(sp.item_id);
          hub?.emitItem(sp.item_id, 'proposal_update', { proposal: sp });
        }
        hub?.emitGlobal('proposal_updated', { proposal: sp });
      }
      for (const touchedItemId of touchedItems) {
        hub?.emitGlobal('item_updated', { itemId: touchedItemId });
      }
      sendJson(res, 200, result);
      return true;
    }

    const approveMatch = pathname.match(/^\/api\/proposals\/([^/]+)\/approve$/);
    if (approveMatch && method === 'POST') {
      if (
        !requireOperatorSession(effectiveAuth, res, {
          sendJson,
          message: 'Runner bearer tokens cannot approve proposals. Sign in to the Web UI as an operator.',
        })
      ) {
        return true;
      }
      const body = await readJsonBody(req);
      const approveProfileCheck = validatePipelineProfileCandidates(
        body.pipelineProfile,
        body.pipeline_profile
      );
      if (!approveProfileCheck.ok) {
        sendJson(res, 400, {
          error: approveProfileCheck.error,
          code: 'INVALID_PIPELINE_PROFILE',
        });
        return true;
      }
      const continueAgent =
        body.continueAgent !== undefined
          ? Boolean(body.continueAgent)
          : body.continue_agent !== undefined
            ? Boolean(body.continue_agent)
            : undefined;
      const startWork = Boolean(body.startWork ?? body.start_work);
      const runPipeline = Boolean(body.runPipeline ?? body.run_pipeline);
      const createTickets = Boolean(body.createTickets ?? body.create_tickets);
      const rawFollowUpAction = body.followUpAction ?? body.follow_up_action ?? '';
      const rawDeliveryPolicy = body.deliveryPolicy ?? body.delivery_policy ?? '';
      const hasClarifyAnswers =
        body.clarifyAnswers !== undefined || body.clarify_answers !== undefined;
      const clarifyAnswers =
        body.clarifyAnswers !== undefined ? body.clarifyAnswers : body.clarify_answers;
      const stopClarifying = Boolean(body.stopClarifying ?? body.stop_clarifying);
      const trimmedApproveNote = String(body.note || '').trim();
      if (typeof store.getProposal === 'function') {
        const existingProp = await store.getProposal(approveMatch[1]);
        if (existingProp?.mode === 'approval' && existingProp?.payload?.clarify === true) {
          const allowEmpty =
            stopClarifying || (!hasClarifyAnswers && Boolean(trimmedApproveNote));
          const validation = validateClarifyAnswers(
            existingProp.payload.clarify_spec,
            clarifyAnswers,
            { allowEmpty }
          );
          if (!validation.ok) {
            sendJson(res, 400, {
              error: validation.error || 'Invalid clarifyAnswers payload.',
              code: 'INVALID_CLARIFY_ANSWERS',
            });
            return true;
          }
        } else if (
          hasClarifyAnswers &&
          clarifyAnswers !== null &&
          (typeof clarifyAnswers !== 'object' || Array.isArray(clarifyAnswers))
        ) {
          sendJson(res, 400, {
            error: 'clarifyAnswers must be a JSON object keyed by question id.',
            code: 'INVALID_CLARIFY_ANSWERS',
          });
          return true;
        }
      }
      const forceAgentSandbox = !isFeatureEnabled(effectiveCfg, 'handsOnAgents');
      const result = await store.approveProposal(approveMatch[1], {
        note: body.note || '',
        author: effectiveAuth.username || 'user',
        optionId: body.optionId ?? body.option_id ?? '',
        overrideAction: body.overrideAction ?? body.override_action ?? '',
        overrideMessage: body.overrideMessage ?? body.override_message,
        continueAgent,
        startWork,
        runPipeline,
        createTickets,
        followUpAction: rawFollowUpAction,
        deliveryPolicy: rawDeliveryPolicy,
        pipelineProfile: approveProfileCheck.value || undefined,
        forceAgentSandbox,
        clarifyAnswers,
        stopClarifying,
        harness: body.harness !== undefined ? String(body.harness || '') : undefined,
        model: body.model !== undefined ? String(body.model || '') : undefined,
        effort:
          body.effort !== undefined
            ? String(body.effort || '')
            : body.reasoningEffort !== undefined
              ? String(body.reasoningEffort || '')
              : body.reasoning_effort !== undefined
                ? String(body.reasoning_effort || '')
                : undefined,
      });
      notifyPermissionWaiters(result.proposal.id, result.proposal.session_id);
      let followUp = result.followUp || null;
      const isAgentPlanProp =
        result.proposal?.mode === 'plan' &&
        (result.proposal?.payload?.plan_scope === 'agent' ||
          result.item?.type === 'agent' ||
          result.sourceItem?.type === 'agent');
      if (followUp && followUp.item && followUp.session) {
        if (followUp.message) {
          hub?.emitItem(followUp.item.id, 'message', { message: followUp.message });
        }
        hub?.emitItem(followUp.item.id, 'session_update', { session: followUp.session });
        hub?.emitGlobal('runner_updated', { sessionId: followUp.session.id });
      } else if (
        continueAgent !== false &&
        (startWork || runPipeline) &&
        result.item &&
        !result.dispatchedSession &&
        !isAgentPlanProp &&
        result.proposal?.mode !== 'note_update'
      ) {
        followUp = await store.enqueueSession({
          itemId: result.item.id,
          action: rawFollowUpAction || 'orchestrate',
          message: body.note || 'Plan approved! Proceed with implementation.',
          harness: body.harness || '',
          model: body.model || '',
          reasoningEffort: body.reasoningEffort ?? body.reasoning_effort ?? body.effort ?? '',
          deliveryPolicy: rawDeliveryPolicy || 'pr_approval',
          pipelineProfile: approveProfileCheck.value || undefined,
          forceAgentSandbox,
          author: effectiveAuth.username || 'user',
        });
        hub?.emitItem(result.item.id, 'message', { message: followUp.message });
        hub?.emitItem(result.item.id, 'session_update', { session: followUp.session });
        for (const sp of followUp.supersededProposals || []) {
          if (sp.item_id) hub?.emitItem(sp.item_id, 'proposal_update', { proposal: sp });
          hub?.emitGlobal('proposal_updated', { proposal: sp });
        }
        hub?.emitGlobal('runner_updated', { sessionId: followUp.session.id });
      }
      for (const sp of result.supersededProposals || []) {
        if (sp.item_id) hub?.emitItem(sp.item_id, 'proposal_update', { proposal: sp });
        hub?.emitGlobal('proposal_updated', { proposal: sp });
      }
      const notifyChannelItem = result.sourceItem || result.item;
      if (notifyChannelItem) {
        hub?.emitItem(notifyChannelItem.id, 'proposal_update', { proposal: result.proposal });
        if (result.message) {
          hub?.emitItem(notifyChannelItem.id, 'message', { message: result.message });
        }
        if (result.session) {
          hub?.emitItem(notifyChannelItem.id, 'session_update', { session: result.session });
        }
        hub?.emitGlobal('item_updated', { item: notifyChannelItem });
      }
      if (result.item && (!notifyChannelItem || result.item.id !== notifyChannelItem.id)) {
        hub?.emitGlobal('item_updated', { item: result.item });
      }
      if (result.targetItem && result.dispatchedSession) {
        if (result.dispatchedMessage) {
          hub?.emitItem(result.targetItem.id, 'message', { message: result.dispatchedMessage });
        }
        hub?.emitItem(result.targetItem.id, 'session_update', {
          session: result.dispatchedSession,
        });
        hub?.emitGlobal('item_updated', { item: result.targetItem });
        hub?.emitGlobal('runner_updated', { sessionId: result.dispatchedSession.id });
      }
      if (result.session) {
        hub?.emitGlobal('runner_updated', { sessionId: result.session.id });
      }
      hub?.emitGlobal('proposal_updated', { proposal: result.proposal });
      sendJson(res, 200, { ...result, followUp });
      return true;
    }

    const rejectMatch = pathname.match(/^\/api\/proposals\/([^/]+)\/reject$/);
    if (rejectMatch && method === 'POST') {
      if (
        !requireOperatorSession(effectiveAuth, res, {
          sendJson,
          message: 'Runner bearer tokens cannot reject proposals. Sign in to the Web UI as an operator.',
        })
      ) {
        return true;
      }
      const body = await readJsonBody(req);
      const result = await store.rejectProposal(rejectMatch[1], {
        note: body.note || body.comment || '',
        author: effectiveAuth.username || 'user',
        optionId: body.optionId ?? body.option_id ?? '',
        dismiss: Boolean(body.dismiss),
        requestChanges: Boolean(body.requestChanges ?? body.request_changes),
        followUpAction: body.followUpAction ?? body.follow_up_action ?? '',
        harness: body.harness || '',
        model: body.model || '',
        effort: body.effort ?? body.reasoningEffort ?? body.reasoning_effort ?? '',
      });
      notifyPermissionWaiters(result.proposal.id, result.proposal.session_id);
      for (const sp of result.supersededProposals || []) {
        if (sp.item_id) hub?.emitItem(sp.item_id, 'proposal_update', { proposal: sp });
        hub?.emitGlobal('proposal_updated', { proposal: sp });
      }
      if (result.followUp && result.followUp.item && result.followUp.session) {
        if (result.followUp.message) {
          hub?.emitItem(result.followUp.item.id, 'message', { message: result.followUp.message });
        }
        hub?.emitItem(result.followUp.item.id, 'session_update', {
          session: result.followUp.session,
        });
        hub?.emitGlobal('item_updated', { item: result.followUp.item });
        hub?.emitGlobal('runner_updated', { sessionId: result.followUp.session.id });
      }
      if (result.proposal.item_id) {
        hub?.emitItem(result.proposal.item_id, 'proposal_update', {
          proposal: result.proposal,
        });
        if (result.message) {
          hub?.emitItem(result.proposal.item_id, 'message', { message: result.message });
        }
        if (result.session) {
          hub?.emitItem(result.proposal.item_id, 'session_update', { session: result.session });
        }
        hub?.emitGlobal('item_updated', { itemId: result.proposal.item_id });
      }
      if (result.session) {
        hub?.emitGlobal('runner_updated', { sessionId: result.session.id });
      }
      hub?.emitGlobal('proposal_updated', { proposal: result.proposal });
      sendJson(res, 200, result);
      return true;
    }

    return false;
  }

  return {
    handleProposalRoutes,
  };
}

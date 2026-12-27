import { ITEM_AGENT_TYPE } from '../core/markdown.js';
import {
  MAX_BUS_ASKS_PER_SESSION,
  MAX_BUS_NOTIFIES_PER_SESSION,
  MAX_BUS_ANSWER_CHARS,
  TERMINAL_SESSION_STATUSES,
  resolveMaxInterAgentHops,
  isEphemeralAskSession,
  truncateBusAnswer,
  deriveCallerProvenance,
  findOnlineRunnerForProject,
  validateBusTextInput,
} from '../core/agent-bus.js';

/**
 * Inter-Agent Bus HTTP routes (FEAT-050):
 * - POST /api/agent-bus/notify         (async peer note without waking/superseding)
 * - POST /api/agent-bus/ask            (ephemeral read-only Q&A against canonical AGENT-* channels)
 * - GET  /api/agent-bus/ask/:sessionId (long-polling result retrieval for ephemeral ask)
 */
export function createAgentBusHandlers({
  store,
  hub = null,
  sendJson,
  readJsonBody,
  createSessionWaiter,
  env = process.env,
}) {
  async function handleAgentBusRoutes(req, res, { method, pathname, urlObj }) {
    if (method === 'POST' && pathname === '/api/agent-bus/notify') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const status = /too large/i.test(err?.message || '') ? 413 : 400;
        sendJson(res, status, { error: err?.message || 'Invalid JSON request body.' });
        return true;
      }

      const sourceSessionId =
        body?.sourceSessionId ?? body?.source_session_id ?? req.headers?.['x-handoff-session-id'] ?? '';
      const provenance = await deriveCallerProvenance({ store, sourceSessionId });

      if (provenance.sourceIsAgentPlan) {
        sendJson(res, 403, {
          error: 'handoff notify is blocked in Research & Plan (read-only) mode.',
          code: 'BUS_NOTIFY_BLOCKED_IN_PLAN',
        });
        return true;
      }
      if (provenance.sourceIsEphemeral) {
        sendJson(res, 403, {
          error: 'handoff notify is blocked inside ephemeral read-only ask sessions.',
          code: 'BUS_NOTIFY_BLOCKED_IN_ASK',
        });
        return true;
      }
      if (provenance.sourceItemType !== ITEM_AGENT_TYPE && provenance.sourceSandbox) {
        sendJson(res, 403, {
          error: 'handoff notify is blocked during read-only ticket runs.',
          code: 'BUS_NOTIFY_BLOCKED_IN_READONLY',
        });
        return true;
      }

      const rawTargetId = String(body?.targetItemId ?? body?.target_item_id ?? '').trim();
      if (!rawTargetId) {
        sendJson(res, 400, { error: 'targetItemId is required.' });
        return true;
      }
      const noteText = validateBusTextInput(body?.note ?? body?.content ?? body?.message, 'note');

      const targetItem = await store.getItem(rawTargetId);
      if (!targetItem) {
        sendJson(res, 404, { error: `Target item "${rawTargetId}" not found.` });
        return true;
      }

      if (targetItem.id.toLowerCase() === provenance.sourceItemId.toLowerCase()) {
        sendJson(res, 400, {
          error: `Cannot notify self (${targetItem.id}).`,
          code: 'BUS_SELF_TARGET',
        });
        return true;
      }

      const counts =
        typeof store.countBusEventsForSession === 'function'
          ? await store.countBusEventsForSession(provenance.sourceSessionId)
          : { asks: 0, notifies: 0 };
      if (counts.notifies >= MAX_BUS_NOTIFIES_PER_SESSION) {
        sendJson(res, 429, {
          error: `Per-session notify limit exceeded (${counts.notifies}/${MAX_BUS_NOTIFIES_PER_SESSION}).`,
          code: 'BUS_NOTIFY_CAP_EXCEEDED',
        });
        return true;
      }

      const message = await store.addMessage({
        itemId: targetItem.id,
        sessionId: null,
        senderType: 'agent',
        senderName: provenance.senderName,
        kind: 'agent_note',
        content: noteText,
        metadata: {
          bus_kind: 'agent_note',
          correlation_id: provenance.correlationId,
          source_session_id: provenance.sourceSessionId,
          source_item_id: provenance.sourceItemId,
          source_project: provenance.sourceProject,
          source_item_type: provenance.sourceItemType,
          source_action: provenance.sourceAction,
          hop_count: provenance.hopCount,
        },
        skipSupersede: true,
      });

      hub?.emitItem(targetItem.id, 'message', { message });
      hub?.emitGlobal('item_updated', { itemId: targetItem.id });

      sendJson(res, 201, {
        ok: true,
        message,
        provenance: {
          correlation_id: provenance.correlationId,
          source_session_id: provenance.sourceSessionId,
          source_item_id: provenance.sourceItemId,
          source_project: provenance.sourceProject,
          source_item_type: provenance.sourceItemType,
          source_action: provenance.sourceAction,
          target_item_id: targetItem.id,
          hop_count: provenance.hopCount,
        },
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/agent-bus/ask') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const status = /too large/i.test(err?.message || '') ? 413 : 400;
        sendJson(res, status, { error: err?.message || 'Invalid JSON request body.' });
        return true;
      }

      const sourceSessionId =
        body?.sourceSessionId ?? body?.source_session_id ?? req.headers?.['x-handoff-session-id'] ?? '';
      const provenance = await deriveCallerProvenance({ store, sourceSessionId });

      const rawTargetId = String(body?.targetItemId ?? body?.target_item_id ?? '').trim();
      if (!rawTargetId) {
        sendJson(res, 400, { error: 'targetItemId is required.' });
        return true;
      }
      const question = validateBusTextInput(body?.question ?? body?.content ?? body?.message, 'question');

      const targetItem = await store.getItem(rawTargetId);
      if (!targetItem) {
        sendJson(res, 404, { error: `Target agent channel "${rawTargetId}" not found.` });
        return true;
      }

      if (targetItem.id.toLowerCase() === provenance.sourceItemId.toLowerCase()) {
        sendJson(res, 400, {
          error: `Cannot ask self (${targetItem.id}).`,
          code: 'BUS_SELF_TARGET',
        });
        return true;
      }

      if (targetItem.type !== ITEM_AGENT_TYPE) {
        sendJson(res, 400, {
          error: `handoff ask can only target canonical AGENT-* channels (got "${targetItem.id}" of type "${targetItem.type}").`,
          code: 'BUS_ASK_NON_AGENT_TARGET',
        });
        return true;
      }

      if (
        provenance.visitedItems.some(
          (visitedId) => String(visitedId || '').toLowerCase() === targetItem.id.toLowerCase()
        )
      ) {
        sendJson(res, 409, {
          error: `Inter-agent ask cycle detected: "${targetItem.id}" is already in visited_items [${provenance.visitedItems.join(' -> ')}].`,
          code: 'BUS_CYCLE_DETECTED',
        });
        return true;
      }

      const maxHops = resolveMaxInterAgentHops(env);
      if (provenance.hopCount >= maxHops) {
        sendJson(res, 429, {
          error: `Inter-agent hop limit exceeded (${provenance.hopCount}/${maxHops}).`,
          code: 'BUS_HOP_LIMIT_EXCEEDED',
        });
        return true;
      }

      const counts =
        typeof store.countBusEventsForSession === 'function'
          ? await store.countBusEventsForSession(provenance.sourceSessionId)
          : { asks: 0, notifies: 0 };
      if (counts.asks >= MAX_BUS_ASKS_PER_SESSION) {
        sendJson(res, 429, {
          error: `Per-session ask limit exceeded (${counts.asks}/${MAX_BUS_ASKS_PER_SESSION}).`,
          code: 'BUS_ASK_CAP_EXCEEDED',
        });
        return true;
      }

      const [targetProject, runners] = await Promise.all([
        typeof store.getProject === 'function' ? store.getProject(targetItem.project) : null,
        typeof store.listRunners === 'function' ? store.listRunners() : [],
      ]);
      const onlineRunner = findOnlineRunnerForProject({
        runners,
        projectSlug: targetItem.project,
        preferredRunnerId: targetProject?.preferred_runner_id || '',
      });
      if (!onlineRunner) {
        sendJson(res, 503, {
          error: `No online runner available for target project "${targetItem.project}".`,
          code: 'BUS_TARGET_RUNNER_OFFLINE',
        });
        return true;
      }

      const nextHop = provenance.hopCount + 1;
      const nextVisited = [...provenance.visitedItems, targetItem.id];

      const enqueued = await store.enqueueSession({
        itemId: targetItem.id,
        action: 'message',
        message: question,
        sandbox: true,
        mode: 'plan',
        author: provenance.senderName,
        metadata: {
          ephemeral: true,
          bus_kind: 'agent_ask',
          correlation_id: provenance.correlationId,
          source_session_id: provenance.sourceSessionId,
          source_item_id: provenance.sourceItemId,
          source_project: provenance.sourceProject,
          source_item_type: provenance.sourceItemType,
          source_action: provenance.sourceAction,
          hop_count: nextHop,
          visited_items: nextVisited,
        },
      });

      hub?.emitItem(enqueued.item.id, 'message', { message: enqueued.message });
      hub?.emitItem(enqueued.item.id, 'session_update', { session: enqueued.session });
      hub?.emitGlobal('runner_updated', { sessionId: enqueued.session.id });

      sendJson(res, 201, {
        ok: true,
        session: enqueued.session,
        message: enqueued.message,
        provenance: {
          correlation_id: provenance.correlationId,
          source_session_id: provenance.sourceSessionId,
          source_item_id: provenance.sourceItemId,
          source_project: provenance.sourceProject,
          target_item_id: targetItem.id,
          hop_count: nextHop,
          visited_items: nextVisited,
        },
      });
      return true;
    }

    const askGetMatch = pathname.match(/^\/api\/agent-bus\/ask\/([^/]+)$/);
    if (askGetMatch && method === 'GET') {
      const sessionId = askGetMatch[1];
      const waitMs = Number(urlObj.searchParams.get('waitMs') || 0);
      const callerSid = String(
        req.headers?.['x-handoff-session-id'] || urlObj.searchParams.get('sourceSessionId') || ''
      ).trim();

      // Register waiter BEFORE reading state to prevent missed-wakeup TOCTOU races
      const waiter = createSessionWaiter(sessionId, waitMs, req);
      let session;
      try {
        try {
          session = await store.getSession(sessionId);
        } catch (err) {
          if (err?.code === '22P02') {
            sendJson(res, 404, { error: 'Ask session not found.' });
            return true;
          }
          throw err;
        }
        if (!session) {
          sendJson(res, 404, { error: 'Ask session not found.' });
          return true;
        }
        if (!isEphemeralAskSession(session)) {
          sendJson(res, 400, { error: `Session "${sessionId}" is not an inter-agent ask session.` });
          return true;
        }
        if (
          callerSid &&
          session.metadata?.source_session_id &&
          callerSid !== String(session.metadata.source_session_id)
        ) {
          sendJson(res, 403, { error: 'Ask session does not belong to the calling session.' });
          return true;
        }

        if (!TERMINAL_SESSION_STATUSES.includes(session.status) && waitMs > 0) {
          await waiter.wait();
          session = await store.getSession(sessionId);
        }
      } finally {
        waiter.cancel();
      }

      if (!session) {
        sendJson(res, 404, { error: 'Ask session not found.' });
        return true;
      }

      const done = TERMINAL_SESSION_STATUSES.includes(session.status);
      let answerMessage = null;
      let answer = '';
      if (done) {
        if (typeof store.getSessionAnswerMessage === 'function') {
          answerMessage = await store.getSessionAnswerMessage(session.id);
        }
        const rawAnswer =
          answerMessage?.content ||
          (typeof session.metadata?.bus_answer === 'string' ? session.metadata.bus_answer : '');
        if (rawAnswer) {
          answer = truncateBusAnswer(rawAnswer, MAX_BUS_ANSWER_CHARS);
        }
      }

      sendJson(res, 200, {
        ok: true,
        sessionId: session.id,
        item_id: session.item_id,
        status: session.status,
        done,
        answer,
        message: answerMessage,
        provenance: {
          correlation_id: session.metadata?.correlation_id || '',
          source_session_id: session.metadata?.source_session_id || '',
          source_item_id: session.metadata?.source_item_id || '',
          source_project: session.metadata?.source_project || '',
          hop_count: Number(session.metadata?.hop_count || 0),
          visited_items: Array.isArray(session.metadata?.visited_items)
            ? session.metadata.visited_items
            : [],
        },
      });
      return true;
    }

    return false;
  }

  return {
    handleAgentBusRoutes,
  };
}

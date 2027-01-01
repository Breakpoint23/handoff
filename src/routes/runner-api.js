import { DEFAULT_HARNESS_ID } from '../core/harnesses/base.js';
import { ITEM_AGENT_TYPE, ITEM_QA_AGENT_TYPE } from '../core/markdown.js';
import { recommendFailoverHarnesses } from '../core/quota.js';
import {
  isEphemeralAskSession,
  truncateBusAnswer,
  MAX_BUS_ANSWER_CHARS,
} from '../core/agent-bus.js';
import { computeDiscoveredReposCatalog as defaultComputeDiscoveredReposCatalog } from '../core/repo-discovery.js';
import { requireOperatorSession } from '../core/security.js';
import { getClientIp } from '../core/auth.js';
import {
  resolveSecurityProfile,
  isFeatureEnabled,
  sendFeatureDisabled,
} from '../core/hardening.js';
import { maybeRequeueOrphanedReadOnlySession } from '../core/orphan-recovery.js';

/**
 * Runners Dashboard & Host Runner Protocol HTTP routes.
 * Extracted from src/server.js to keep server routing modular and cohesive.
 */
export function createRunnerApiHandlers({
  store,
  hub = null,
  sendJson,
  readJsonBody,
  resolveConfig = null,
  getAuthState = null,
  notifyPermissionWaiters = () => {},
  createPermissionWaiter,
  notifySessionWaiters = () => {},
  runnerBootIds = new Map(),
  terminalRelay = null,
  computeDiscoveredReposCatalog = defaultComputeDiscoveredReposCatalog,
  resolveQuotaContext,
  auditLogger = console.log,
  nowFn = () => Date.now(),
}) {
  async function handleRunnerApiRoutes(req, res, { method, pathname, urlObj, cfg, authState }) {
    const effectiveCfg = cfg ?? (typeof resolveConfig === 'function' ? resolveConfig() : {});
    const effectiveAuth =
      authState ??
      (typeof getAuthState === 'function'
        ? await getAuthState(req, effectiveCfg)
        : { username: 'user' });

    // Lightweight runner token verification endpoint (used by `handoff doctor`)
    if (method === 'GET' && pathname === '/api/runner/ping') {
      sendJson(res, 200, {
        ok: true,
        runnerTokenConfigured: Boolean(effectiveCfg.runnerToken),
      });
      return true;
    }

    // ---- Runner QA Baselines & Snapshot Sync (FEAT-095) ----
    if (method === 'GET' && pathname === '/api/runner/qa-baselines') {
      const baselines =
        typeof store.getQaProjectBaselines === 'function'
          ? await store.getQaProjectBaselines()
          : {};
      sendJson(res, 200, { ok: true, baselines });
      return true;
    }

    if (method === 'POST' && pathname === '/api/runner/qa-snapshots') {
      let body;
      try {
        body = await readJsonBody(req, 2 * 1024 * 1024);
      } catch (err) {
        const isTooLarge = err?.status === 413 || /too large/i.test(String(err?.message || ''));
        sendJson(
          res,
          isTooLarge ? 413 : 400,
          {
            error: isTooLarge
              ? 'QA snapshot payload exceeds 2 MB limit.'
              : err?.message || 'Invalid JSON body.',
          },
          isTooLarge ? { Connection: 'close' } : {}
        );
        return true;
      }
      if (!Array.isArray(body.snapshots)) {
        sendJson(res, 400, { error: 'snapshots array is required.' });
        return true;
      }
      if (body.snapshots.length > 100) {
        sendJson(res, 400, { error: 'snapshots batch exceeds maximum of 100 projects.' });
        return true;
      }
      if (typeof store.upsertQaProjectSnapshots !== 'function') {
        sendJson(res, 501, { error: 'QA snapshot persistence is not supported by this store.' });
        return true;
      }
      const runnerId = String(body.runnerId ?? body.runner_id ?? '').trim();
      const { updated = [] } = await store.upsertQaProjectSnapshots(runnerId, body.snapshots);
      for (const state of updated) {
        hub?.emitGlobal('qa_updated', {
          projectSlug: state.project_slug,
          runnerId,
          reason: 'snapshot_sync',
        });
      }
      sendJson(res, 200, { ok: true, updatedCount: updated.length, updated });
      return true;
    }

    // ---- Runners Dashboard & Runner Protocol ----
    if (method === 'GET' && pathname === '/api/runners/dashboard') {
      const [dashboard, terminalSessions, projects] = await Promise.all([
        store.getRunnerDashboard(),
        typeof store.listTerminalSessions === 'function'
          ? store.listTerminalSessions({ limit: 20 })
          : Promise.resolve([]),
        store.getProjects(),
      ]);
      const enriched = {
        ...dashboard,
        runners: (dashboard?.runners || []).map((r) => {
          const liveTerm = terminalRelay
            ? terminalRelay.getRunnerTerminalStatus(r.id)
            : { connected: false, activeSessions: 0, terminalEnabled: false };
          const utilities = r.capabilities?.utilities || null;
          return {
            ...r,
            utilities,
            capabilities: {
              ...(r.capabilities || {}),
              terminalConnected: liveTerm.connected,
              terminalActiveSessions: liveTerm.activeSessions,
              ...(liveTerm.connected ? { terminalEnabled: liveTerm.terminalEnabled } : {}),
            },
          };
        }),
        terminalRelay: terminalRelay ? terminalRelay.getStats() : null,
        terminalSessions,
      };
      const discoveredRepos = computeDiscoveredReposCatalog({
        runners: enriched.runners,
        projects,
      });
      sendJson(res, 200, { runners: enriched, discoveredRepos });
      return true;
    }

    const runnerRestartMatch = pathname.match(/^\/api\/runners\/([^/]+)\/restart$/);
    if (runnerRestartMatch && method === 'POST') {
      if (!isFeatureEnabled(effectiveCfg, 'remoteRestart')) {
        return sendFeatureDisabled(res, sendJson, 'remoteRestart', {
          cfg: effectiveCfg,
          req,
          authState: effectiveAuth,
          pathname,
          ip: getClientIp(req, { trustProxy: effectiveCfg?.trustProxy }),
          logger: auditLogger,
          nowFn,
          message: 'Remote runner restart is disabled by server security profile.',
        });
      }
      if (
        !requireOperatorSession(effectiveAuth, res, {
          sendJson,
          message: 'Runner restart requires an authenticated web session.',
        })
      ) {
        return true;
      }
      if (typeof store.requestRunnerRestart !== 'function') {
        sendJson(res, 501, { error: 'Runner restart is not supported by this store.' });
        return true;
      }
      const targetRunnerId = runnerRestartMatch[1];
      const body = await readJsonBody(req);
      if (Boolean(body.update) && !isFeatureEnabled(effectiveCfg, 'runnerSelfUpdate')) {
        return sendFeatureDisabled(res, sendJson, 'runnerSelfUpdate', {
          cfg: effectiveCfg,
          req,
          authState: effectiveAuth,
          pathname,
          ip: getClientIp(req, { trustProxy: effectiveCfg?.trustProxy }),
          logger: auditLogger,
          nowFn,
          message: 'Runner self-update is disabled by server security profile.',
        });
      }
      const { runner, command } = await store.requestRunnerRestart(targetRunnerId, {
        mode: body.mode || 'graceful',
        update: Boolean(body.update),
        requestedBy: effectiveAuth.username || 'user',
      });
      hub?.emitGlobal('runner_updated', {
        runnerId: runner.id,
        action: 'restart_requested',
        command,
      });
      sendJson(res, 202, { ok: true, runnerId: runner.id, command });
      return true;
    }

    if (method === 'POST' && pathname === '/api/runner/heartbeat') {
      const body = await readJsonBody(req);
      const runnerLookupId = String(body.id || body.hostname || 'default-runner').trim();
      const prevRunner =
        typeof store.getRunner === 'function' ? await store.getRunner(runnerLookupId) : null;
      const prevBootId =
        String(prevRunner?.capabilities?.bootId || '').trim() ||
        runnerBootIds.get(runnerLookupId) ||
        '';
      const runner = await store.upsertRunnerHeartbeat({
        id: body.id,
        name: body.name,
        hostname: body.hostname,
        capabilities: body.capabilities || {},
        maxConcurrency: body.maxConcurrency || 2,
        status: body.status || 'online',
      });
      const currBootId = String(body.capabilities?.bootId || '').trim();
      const bootChanged = Boolean(prevBootId && currBootId && prevBootId !== currBootId);
      if (currBootId) runnerBootIds.set(runner.id, currBootId);

      const [running, waiting, controlRes] = await Promise.all([
        store.listSessions({ status: 'running', runnerId: runner.id, parentOnly: true, limit: 100 }),
        store.listSessions({
          status: 'waiting_approval',
          runnerId: runner.id,
          parentOnly: true,
          limit: 100,
        }),
        typeof store.reconcileRunnerControlOnHeartbeat === 'function'
          ? store.reconcileRunnerControlOnHeartbeat(runner.id, {
              bootId: currBootId,
              status: body.status || 'online',
              commandAck: body.commandAck || null,
            })
          : Promise.resolve({ command: null, pendingCommand: null }),
      ]);

      const reportedActiveIds = Array.isArray(body.activeSessionIds)
        ? new Set(body.activeSessionIds.map((id) => String(id)))
        : Array.isArray(body.capabilities?.activeSessionIds)
          ? new Set(body.capabilities.activeSessionIds.map((id) => String(id)))
          : null;

      const reconciledIds = new Set();
      if (reportedActiveIds && typeof store.completeSession === 'function') {
        const nowMs = Date.now();
        for (const s of [...running, ...waiting]) {
          if (s.parent_session_id || s.runner_id !== runner.id) continue;
          if (reportedActiveIds.has(String(s.id))) continue;
          const startedMs = Date.parse(s.started_at || s.created_at || '');
          const ageMs = Number.isFinite(startedMs) ? nowMs - startedMs : 0;
          if (s.cancel_requested || bootChanged || ageMs > 60_000) {
            const finalStatus = s.cancel_requested ? 'cancelled' : 'failed';
            const reasonText = s.cancel_requested
              ? 'Orphaned session reconciled as cancelled (no active runner process).'
              : bootChanged
                ? 'Session orphaned after runner restart and automatically closed.'
                : 'Orphaned session reconciled (runner reported no active process for this run).';
            try {
              const closed = await store.completeSession(s.id, {
                status: finalStatus,
                exitCode: s.cancel_requested ? 0 : 1,
                metadata: { orphan_reconciled: true },
              });
              reconciledIds.add(s.id);
              if (!closed || closed.alreadyFinal) continue;
              notifyPermissionWaiters(null, s.id);
              notifySessionWaiters(s.id);
              const msg = await store.addMessage({
                itemId: s.item_id,
                sessionId: s.id,
                senderType: 'system',
                senderName: 'Handoff',
                kind: 'status_change',
                content: reasonText,
                metadata: { status: finalStatus, orphan_reconciled: true },
              });
              hub?.emitItem(s.item_id, 'message', { message: msg });
              hub?.emitItem(s.item_id, 'session_update', { session: closed });
              hub?.emitGlobal('item_updated', { itemId: s.item_id });
              if (bootChanged) {
                await maybeRequeueOrphanedReadOnlySession({
                  store,
                  hub,
                  session: {
                    ...s,
                    cancel_requested: Boolean(s.cancel_requested || closed.cancel_requested),
                  },
                  reason: 'runner_restart',
                  enabled: isFeatureEnabled(effectiveCfg, 'orphanAutoResumeReadOnly'),
                });
              }
            } catch {
              // Never fail heartbeat on orphan cleanup error
            }
          }
        }
      }

      const cancelSessionIdSet = new Set(
        [...running, ...waiting]
          .filter((s) => s.runner_id === runner.id && s.cancel_requested && !reconciledIds.has(s.id))
          .map((s) => s.id)
      );
      // Defense-in-depth: if the runner still reports an active child for a session that was
      // already force-cancelled in DB, include it in cancelSessionIds so the runner kills it
      // and frees its concurrency/ask slot.
      if (reportedActiveIds && reportedActiveIds.size > 0 && typeof store.getSession === 'function') {
        const activeDbIds = new Set([...running, ...waiting].map((s) => String(s.id)));
        for (const activeId of reportedActiveIds) {
          if (activeDbIds.has(activeId) || reconciledIds.has(activeId)) continue;
          try {
            const activeSess = await store.getSession(activeId);
            if (
              activeSess &&
              activeSess.runner_id === runner.id &&
              (activeSess.status === 'cancelled' || activeSess.cancel_requested)
            ) {
              cancelSessionIdSet.add(activeSess.id);
            }
          } catch {
            // Ignore unknown or malformed activeId
          }
        }
      }
      const cancelSessionIds = Array.from(cancelSessionIdSet);
      hub?.emitGlobal('runner_updated', {
        runnerId: runner.id,
        restartState: controlRes?.command || null,
      });
      if (body.capabilities?.quota) {
        hub?.emitGlobal('quota_updated', {
          runnerId: runner.id,
          checkedAt: body.capabilities.quota.checkedAt || new Date().toISOString(),
        });
      }
      const security =
        effectiveCfg?.profile && effectiveCfg?.features && typeof effectiveCfg.features === 'object'
          ? { profile: effectiveCfg.profile, features: { ...effectiveCfg.features } }
          : resolveSecurityProfile(effectiveCfg || {});
      sendJson(res, 200, {
        ok: true,
        runner,
        cancelSessionIds,
        pendingCommand: controlRes?.pendingCommand || null,
        serverProfile: security.profile,
        serverFeatures: security.features,
      });
      return true;
    }

    if (method === 'POST' && pathname === '/api/runner/claim') {
      const body = await readJsonBody(req);
      if (body.runnerId) {
        if (typeof store.getActiveRunnerCommand === 'function') {
          const { pendingCommand, restartState } = await store.getActiveRunnerCommand(body.runnerId);
          if (
            restartState &&
            restartState.action === 'restart' &&
            ['pending', 'draining', 'restarting'].includes(restartState.status)
          ) {
            sendJson(res, 200, {
              claimed: null,
              pendingCommand: pendingCommand || null,
            });
            return true;
          }
        } else if (typeof store.getPendingRunnerCommand === 'function') {
          const pendingCommand = await store.getPendingRunnerCommand(body.runnerId);
          if (pendingCommand && pendingCommand.action === 'restart') {
            sendJson(res, 200, { claimed: null, pendingCommand });
            return true;
          }
        }
      }
      const claimed = await store.claimNextSession({
        runnerId: body.runnerId,
        projects: Array.isArray(body.projects) ? body.projects : null,
        harnesses: Array.isArray(body.harnesses) ? body.harnesses : null,
        cwdByProject: body.cwdByProject || {},
        askOnly: Boolean(body.askOnly),
        excludeAsk: Boolean(body.excludeAsk),
        forceApproval: !isFeatureEnabled(effectiveCfg, 'directDispatch'),
        parallelWorktreesEnabled: isFeatureEnabled(effectiveCfg, 'parallelWorktrees'),
      });
      if (!claimed) {
        sendJson(res, 200, { claimed: null });
        return true;
      }
      hub?.emitItem(claimed.item.id, 'session_update', { session: claimed.session });
      hub?.emitGlobal('item_updated', { item: claimed.item });
      hub?.emitGlobal('runner_updated', { sessionId: claimed.session.id });
      sendJson(res, 200, { claimed });
      return true;
    }

    if (method === 'POST' && pathname === '/api/runner/projects/claim') {
      if (!isFeatureEnabled(effectiveCfg, 'provisioning')) {
        sendJson(res, 200, { claimed: null, provision: null, disabled: true });
        return true;
      }
      if (typeof store.claimNextProjectProvision !== 'function') {
        sendJson(res, 200, { claimed: null });
        return true;
      }
      const body = await readJsonBody(req);
      const claimed = await store.claimNextProjectProvision({
        runnerId: body.runnerId,
      });
      if (!claimed) {
        sendJson(res, 200, { claimed: null });
        return true;
      }
      hub?.emitGlobal('projects_updated', {
        project: claimed.project,
        provision: claimed.provision,
      });
      hub?.emitGlobal('runner_updated', {
        provisionId: claimed.provision.id,
        project: claimed.provision.project_slug,
      });
      sendJson(res, 200, { claimed });
      return true;
    }

    const runnerProjCompleteMatch = pathname.match(/^\/api\/runner\/projects\/([^/]+)\/complete$/);
    if (runnerProjCompleteMatch && method === 'POST') {
      if (!isFeatureEnabled(effectiveCfg, 'provisioning')) {
        return sendFeatureDisabled(res, sendJson, 'provisioning', {
          cfg: effectiveCfg,
          req,
          authState: effectiveAuth,
          pathname,
          ip: getClientIp(req, { trustProxy: effectiveCfg?.trustProxy }),
          logger: auditLogger,
          nowFn,
          message: 'Project provisioning is disabled by server security profile.',
        });
      }
      const provisionId = runnerProjCompleteMatch[1];
      const body = await readJsonBody(req);
      const result = await store.completeProjectProvision(provisionId, {
        status: body.status || 'completed',
        resultPath: body.resultPath ?? body.result_path ?? '',
        resultRepoUrl: body.resultRepoUrl ?? body.result_repo_url ?? '',
        defaultBranch: body.defaultBranch ?? body.default_branch ?? '',
        log: body.log || '',
        error: body.error || '',
      });
      hub?.emitGlobal('projects_updated', {
        project: result.project,
        provision: result.provision,
      });
      hub?.emitGlobal('runner_updated', {
        provisionId: result.provision.id,
        project: result.provision.project_slug,
      });
      sendJson(res, 200, { ok: true, ...result });
      return true;
    }

    const runnerRuntimeMatch = pathname.match(/^\/api\/runner\/sessions\/([^/]+)\/runtime$/);
    if (runnerRuntimeMatch && method === 'POST') {
      const body = await readJsonBody(req);
      const session = await store.updateSessionRuntime(runnerRuntimeMatch[1], {
        pid: body.pid,
        externalSessionId: body.externalSessionId ?? body.external_session_id,
        agyConversationId: body.agyConversationId,
        model: body.model || '',
        cwd: body.cwd,
        metadata: body.metadata,
      });
      hub?.emitItem(session.item_id, 'session_update', { session });
      if (
        body.externalSessionId ||
        body.external_session_id ||
        body.agyConversationId ||
        String(body.metadata?.worktree_branch || '').trim()
      ) {
        hub?.emitGlobal('item_updated', { itemId: session.item_id });
      }
      sendJson(res, 200, { session });
      return true;
    }

    const runnerStatusMatch = pathname.match(/^\/api\/runner\/sessions\/([^/]+)\/status$/);
    if (runnerStatusMatch && method === 'GET') {
      const session = await store.getSession(runnerStatusMatch[1]);
      if (!session) {
        sendJson(res, 404, { error: 'Session not found.' });
        return true;
      }
      sendJson(res, 200, {
        id: session.id,
        status: session.status,
        cancel_requested: session.cancel_requested,
      });
      return true;
    }

    const runnerEventsMatch = pathname.match(/^\/api\/runner\/sessions\/([^/]+)\/events$/);
    if (runnerEventsMatch && method === 'POST') {
      const sessionId = runnerEventsMatch[1];
      const session = await store.getSession(sessionId);
      if (!session) {
        sendJson(res, 404, { error: 'Session not found.' });
        return true;
      }

      const body = await readJsonBody(req);
      const events = Array.isArray(body.events) ? body.events : [body];
      const savedMessages = [];
      const subagentSessions = [];

      for (const ev of events) {
        if (!ev || typeof ev !== 'object') continue;

        // Ephemeral live streaming delta (broadcast over SSE only; not persisted per token)
        if (ev.type === 'delta') {
          hub?.emitItem(session.item_id, 'delta', {
            sessionId,
            senderName: ev.senderName || session.role,
            subagentKey: ev.subagentKey || null,
            text: String(ev.text || ''),
          });
          continue;
        }

        // Ephemeral live streaming thinking delta (broadcast over SSE only)
        if (ev.type === 'thought_delta') {
          hub?.emitItem(session.item_id, 'thought_delta', {
            sessionId,
            senderName: ev.senderName || 'thinking',
            thoughtId: ev.thoughtId || null,
            text: String(ev.text || ''),
          });
          continue;
        }

        if (ev.type === 'conversation_id' && (ev.externalSessionId || ev.conversationId)) {
          const extId = ev.externalSessionId || ev.conversationId;
          const updated = await store.updateSessionRuntime(sessionId, {
            externalSessionId: extId,
            agyConversationId: session.harness === DEFAULT_HARNESS_ID ? extId : '',
          });
          hub?.emitItem(session.item_id, 'session_update', { session: updated });
          hub?.emitGlobal('item_updated', { itemId: session.item_id });
          continue;
        }

        if (ev.type === 'model_resolved' && ev.model) {
          const resolvedModel = String(ev.model).trim();
          const resolvedEffort = String(ev.effort || ev.reasoningEffort || '').trim();
          if (resolvedModel || resolvedEffort) {
            const updated = await store.updateSessionRuntime(sessionId, {
              model: resolvedModel,
              ...(resolvedEffort ? { reasoningEffort: resolvedEffort } : {}),
            });
            hub?.emitItem(session.item_id, 'session_update', { session: updated });
            hub?.emitGlobal('runner_updated', { sessionId });
          }
          continue;
        }

        if (ev.type === 'effort_resolved' && (ev.effort || ev.reasoningEffort)) {
          const resolvedEffort = String(ev.effort || ev.reasoningEffort || '').trim();
          if (resolvedEffort) {
            const updated = await store.updateSessionRuntime(sessionId, {
              reasoningEffort: resolvedEffort,
            });
            hub?.emitItem(session.item_id, 'session_update', { session: updated });
            hub?.emitGlobal('runner_updated', { sessionId });
          }
          continue;
        }

        if (ev.type === 'subagent') {
          const sub = await store.upsertSubagentSession({
            parentSessionId: sessionId,
            subagentKey: ev.subagentKey || ev.role || `sub-${Date.now()}`,
            role: ev.role || 'subagent',
            harness: ev.harness || session.harness || DEFAULT_HARNESS_ID,
            model: ev.model || '',
            status: ev.status || 'running',
            externalSessionId: ev.externalSessionId || ev.conversationId || '',
            agyConversationId:
              (ev.harness || session.harness || DEFAULT_HARNESS_ID) === DEFAULT_HARNESS_ID
                ? ev.conversationId || ''
                : '',
            summary: ev.summary || '',
            usage: ev.usage || null,
            durationMs: ev.durationMs || 0,
          });
          subagentSessions.push(sub);
          hub?.emitItem(session.item_id, 'subagent_update', { session: sub });
          if (ev.postMessage !== false && (ev.summary || ev.prompt)) {
            const msg = await store.addMessage({
              itemId: session.item_id,
              sessionId: sub.id,
              senderType: 'subagent',
              senderName: ev.role || 'Sub-Agent',
              kind: 'subagent_event',
              content: ev.summary || ev.prompt || '',
              metadata: {
                parent_session_id: sessionId,
                subagent_key: ev.subagentKey,
                harness: sub.harness || ev.harness || session.harness || DEFAULT_HARNESS_ID,
                model: ev.model || '',
                status: sub.status,
              },
            });
            savedMessages.push(msg);
            hub?.emitItem(session.item_id, 'message', { message: msg });
          }
          continue;
        }

        if (ev.type === 'message') {
          const msg = await store.addMessage({
            itemId: session.item_id,
            sessionId: ev.subagentSessionId || sessionId,
            senderType: ev.senderType || 'agent',
            senderName: ev.senderName || session.harness || DEFAULT_HARNESS_ID,
            kind: ev.kind || 'text',
            content: ev.content || '',
            metadata: ev.metadata || {},
          });
          savedMessages.push(msg);
          hub?.emitItem(session.item_id, 'message', { message: msg });
        }
      }

      if (
        savedMessages.some(
          (m) => m.kind !== 'tool_call' && m.kind !== 'tool_result' && m.kind !== 'thought'
        )
      ) {
        hub?.emitGlobal('item_updated', { itemId: session.item_id });
      }

      sendJson(res, 200, {
        ok: true,
        cancel_requested: session.cancel_requested,
        messagesCount: savedMessages.length,
        subagentsCount: subagentSessions.length,
      });
      return true;
    }

    const runnerPermCreateMatch = pathname.match(
      /^\/api\/runner\/sessions\/([^/]+)\/permission-request$/
    );
    if (runnerPermCreateMatch && method === 'POST') {
      const sessionId = runnerPermCreateMatch[1];
      const session = await store.getSession(sessionId);
      if (!session) {
        sendJson(res, 404, { error: 'Session not found.' });
        return true;
      }
      if (isEphemeralAskSession(session)) {
        sendJson(res, 403, {
          error: 'Interactive permission requests are forbidden for ephemeral read-only ask sessions.',
          code: 'BUS_ASK_NON_INTERACTIVE',
        });
        return true;
      }

      const body = await readJsonBody(req);
      const options = Array.isArray(body.options) ? body.options : [];
      const title = String(body.title || body.toolName || 'Permission Required').trim();
      const summary = String(body.summary || body.description || title).trim();
      const result = await store.createProposal({
        mode: 'approval',
        itemId: session.item_id,
        sessionId: session.id,
        title: `Permission: ${title}`,
        summary,
        author:
          body.author ||
          (session.action === 'orchestrate'
            ? `agent:${session.harness || DEFAULT_HARNESS_ID}-orchestrator`
            : `agent:${session.harness || DEFAULT_HARNESS_ID}`),
        payload: {
          kind: 'acp_permission',
          toolCallId: String(body.toolCallId || ''),
          toolName: String(body.toolName || title),
          toolKind: String(body.kind || ''),
          command: String(body.command || ''),
          filePath: String(body.filePath || ''),
          description: String(body.description || ''),
          rawInput: body.rawInput && typeof body.rawInput === 'object' ? body.rawInput : {},
          options,
        },
        postChatMessage: true,
      });

      hub?.emitItem(session.item_id, 'proposal_update', { proposal: result.proposal });
      if (result.message) {
        hub?.emitItem(session.item_id, 'message', { message: result.message });
      }
      if (result.session) {
        hub?.emitItem(session.item_id, 'session_update', { session: result.session });
      }
      hub?.emitGlobal('proposal_updated', { proposal: result.proposal });
      hub?.emitGlobal('item_updated', { itemId: session.item_id });
      hub?.emitGlobal('runner_updated', { sessionId: session.id });
      sendJson(res, 201, result);
      return true;
    }

    const runnerPermWaitMatch = pathname.match(
      /^\/api\/runner\/sessions\/([^/]+)\/permissions\/([^/]+)$/
    );
    if (runnerPermWaitMatch && method === 'GET') {
      const sessionId = runnerPermWaitMatch[1];
      const proposalId = runnerPermWaitMatch[2];
      const waitMs = Number(urlObj.searchParams.get('waitMs') || 0);

      const loadState = async () => {
        const [proposal, session] = await Promise.all([
          store.getProposal(proposalId),
          store.getSession(sessionId),
        ]);
        return { proposal, session };
      };

      // Register waiter BEFORE loading state to eliminate missed-wakeup TOCTOU races
      const waiter = createPermissionWaiter(proposalId, sessionId, waitMs, req);
      let proposal;
      let session;
      try {
        ({ proposal, session } = await loadState());
        if (!session) {
          sendJson(res, 404, { error: 'Session not found.' });
          return true;
        }
        if (!proposal || proposal.session_id !== sessionId) {
          sendJson(res, 404, { error: 'Permission request not found for session.' });
          return true;
        }

        if (
          proposal.status === 'pending' &&
          !session.cancel_requested &&
          session.status !== 'cancelled' &&
          waitMs > 0
        ) {
          await waiter.wait();
          ({ proposal, session } = await loadState());
        }
      } finally {
        waiter.cancel();
      }

      sendJson(res, 200, {
        proposalId: proposal.id,
        status: proposal.status,
        cancel_requested: Boolean(session?.cancel_requested || session?.status === 'cancelled'),
        resolution: proposal.payload?.resolution || null,
      });
      return true;
    }

    const runnerCompleteMatch = pathname.match(/^\/api\/runner\/sessions\/([^/]+)\/complete$/);
    if (runnerCompleteMatch && method === 'POST') {
      const sessionId = runnerCompleteMatch[1];
      const body = await readJsonBody(req);
      const quotaAlert =
        body.quotaAlert && typeof body.quotaAlert === 'object'
          ? body.quotaAlert
          : body.metadata?.quota_alert && typeof body.metadata.quota_alert === 'object'
            ? body.metadata.quota_alert
            : null;
      const completeMeta = {
        ...(body.metadata || {}),
        ...(quotaAlert ? { quota_alert: quotaAlert } : {}),
      };
      const session = await store.completeSession(sessionId, {
        status: body.status || 'completed',
        exitCode: body.exitCode ?? 0,
        externalSessionId: body.externalSessionId ?? body.external_session_id ?? '',
        agyConversationId: body.agyConversationId || '',
        model: body.model || '',
        reasoningEffort: body.reasoningEffort ?? body.reasoning_effort ?? body.effort ?? '',
        usage: body.usage || null,
        numTurns: body.numTurns || 0,
        durationMs: body.durationMs || 0,
        metadata: completeMeta,
        busAnswer: typeof body.finalMessage === 'string' ? body.finalMessage : '',
      });
      if (!session) {
        sendJson(res, 404, { error: 'Session not found.' });
        return true;
      }

      // Idempotent retry / late completion guard: never duplicate final messages or proposals
      if (session.alreadyFinal) {
        notifyPermissionWaiters(null, session.id);
        notifySessionWaiters(session.id);
        hub?.emitItem(session.item_id, 'session_update', { session });
        hub?.emitGlobal('runner_updated', { sessionId: session.id });
        sendJson(res, 200, { ok: true, session, proposal: null, alreadyFinal: true });
        return true;
      }

      const isEphemeralAsk = isEphemeralAskSession(session);
      const harnessLabel = session.harness || DEFAULT_HARNESS_ID;
      let failoverOptions = [];
      if (quotaAlert) {
        try {
          const { quota } = await resolveQuotaContext(effectiveCfg);
          failoverOptions = recommendFailoverHarnesses(quota.harnesses, harnessLabel);
        } catch {
          failoverOptions = [];
        }
      }

      // Persist final assistant message if provided and not already posted
      let quotaAlertMessagePosted = false;
      if (body.finalMessage && String(body.finalMessage).trim()) {
        const isAgentAnswer = isEphemeralAsk || body.messageKind === 'agent_answer';
        const isQuotaAlertMsg =
          !isAgentAnswer && Boolean(quotaAlert && body.messageKind === 'quota_alert');
        const finalContent = isAgentAnswer
          ? truncateBusAnswer(body.finalMessage, MAX_BUS_ANSWER_CHARS)
          : String(body.finalMessage).trim();
        const msg = await store.addMessage({
          itemId: session.item_id,
          sessionId: session.id,
          senderType: isQuotaAlertMsg ? 'system' : 'agent',
          senderName:
            body.author ||
            (session.action === 'orchestrate' ? `${harnessLabel}-orchestrator` : harnessLabel),
          kind: isAgentAnswer
            ? 'agent_answer'
            : body.messageKind || (session.action === 'plan' ? 'plan' : 'text'),
          content: finalContent,
          metadata: {
            action: session.action,
            harness: harnessLabel,
            model: session.model || undefined,
            effort: session.reasoning_effort || undefined,
            usage: session.usage,
            duration_ms: session.duration_ms,
            num_turns: session.num_turns,
            denied_actions: body.deniedActions || [],
            ...(isAgentAnswer
              ? {
                  ephemeral: isEphemeralAsk || undefined,
                  bus_kind: 'agent_answer',
                  correlation_id: session.metadata?.correlation_id || undefined,
                  source_session_id: session.metadata?.source_session_id || undefined,
                  source_item_id: session.metadata?.source_item_id || undefined,
                  source_project: session.metadata?.source_project || undefined,
                  hop_count: session.metadata?.hop_count,
                }
              : {}),
            ...(isQuotaAlertMsg
              ? {
                  quota_alert: quotaAlert,
                  failover_options: failoverOptions,
                }
              : {}),
          },
          skipSupersede: isAgentAnswer,
        });
        if (isQuotaAlertMsg) quotaAlertMessagePosted = true;
        hub?.emitItem(session.item_id, 'message', { message: msg });
      }

      if (quotaAlert && !quotaAlertMessagePosted && !isEphemeralAsk) {
        const alertMsg = await store.addMessage({
          itemId: session.item_id,
          sessionId: session.id,
          senderType: 'system',
          senderName: 'Handoff Quota Monitor',
          kind: 'quota_alert',
          content: quotaAlert.message || quotaAlert.title || 'Harness quota/rate limit reached.',
          metadata: {
            action: session.action,
            harness: harnessLabel,
            model: session.model || undefined,
            effort: session.reasoning_effort || undefined,
            quota_alert: quotaAlert,
            failover_options: failoverOptions,
          },
        });
        hub?.emitItem(session.item_id, 'message', { message: alertMsg });
      }

      if (quotaAlert) {
        hub?.emitItem(session.item_id, 'quota_alert', {
          sessionId: session.id,
          alert: quotaAlert,
          failoverOptions,
        });
        hub?.emitGlobal('quota_updated', {
          harness: harnessLabel,
          sessionId: session.id,
          alert: quotaAlert,
        });
      }

      let item = await store.getItem(session.item_id);
      const sessionQaMode = String(session.metadata?.qa_mode ?? session.metadata?.qaMode ?? '')
        .trim()
        .toLowerCase();
      const isQaSession = item?.type === ITEM_QA_AGENT_TYPE || sessionQaMode === 'bug-hunt';

      // Optionally auto-create a DB proposal (strictly suppressed on ephemeral ask and QA / bug-hunt sessions)
      let proposal = null;
      if (body.createProposal && !isEphemeralAsk && !isQaSession) {
        const requestedMode = body.createProposal.mode || 'plan';
        const allowInternalClarify =
          session.action === 'plan' &&
          item?.type === ITEM_AGENT_TYPE &&
          requestedMode === 'approval' &&
          body.createProposal.payload?.clarify === true;
        const pRes = await store.createProposal({
          mode: requestedMode,
          itemId: session.item_id,
          sessionId: session.id,
          title: body.createProposal.title || '',
          summary: body.createProposal.summary || '',
          author: body.createProposal.author || 'agent:agy',
          payload: body.createProposal.payload || {},
          postChatMessage: body.createProposal.postChatMessage !== false,
          allowInternalClarify,
        });
        proposal = pRes.proposal;
        hub?.emitItem(session.item_id, 'proposal_update', { proposal });
        if (pRes.message) {
          hub?.emitItem(session.item_id, 'message', { message: pRes.message });
        }
        hub?.emitGlobal('proposal_updated', { proposal });
      }

      // Deterministic auto-close for verified action=merge completion (single ticket + batch_items)
      let autoClosedItems = [];
      if (
        session.action === 'merge' &&
        session.status === 'completed' &&
        body.autoClose?.verified === true &&
        typeof store.autoCloseMergedItems === 'function'
      ) {
        const closeRes = await store.autoCloseMergedItems({
          sessionId: session.id,
          note: body.autoClose.note || '',
          codeBranch: body.autoClose.sourceBranch || '',
          codePr: body.autoClose.codePr || '',
          author: body.autoClose.author || `agent:${harnessLabel}`,
          verification: completeMeta.merge_verification || null,
        });
        autoClosedItems = closeRes.closedItems || [];
        for (const msg of closeRes.messages || []) {
          if (msg?.item_id) hub?.emitItem(msg.item_id, 'message', { message: msg });
        }
        for (const sp of closeRes.supersededProposals || []) {
          if (sp?.item_id) hub?.emitItem(sp.item_id, 'proposal_update', { proposal: sp });
          hub?.emitGlobal('proposal_updated', { proposal: sp });
        }
        for (const closed of autoClosedItems) {
          if (closed?.id && closed.id !== session.item_id) {
            hub?.emitGlobal('item_updated', { item: closed });
          }
        }
      }

      if (autoClosedItems.length > 0 || proposal) {
        item = await store.getItem(session.item_id);
      }

      // Persist unified QA run & fingerprint-deduplicated findings (both bug_hunt & stage_qa)
      let qaRun = null;
      if (
        completeMeta.orchestration &&
        typeof completeMeta.orchestration === 'object' &&
        typeof store.recordQaRunFromSession === 'function'
      ) {
        try {
          const qaRes = await store.recordQaRunFromSession({
            session,
            item,
            orchestration: completeMeta.orchestration,
          });
          if (qaRes?.run) {
            qaRun = qaRes.run;
            hub?.emitGlobal('qa_updated', {
              projectSlug: qaRes.run.project_slug,
              runId: qaRes.run.id,
              mode: qaRes.run.mode,
              verdict: qaRes.run.verdict,
              reason: 'qa_run_completed',
            });
          }
        } catch (err) {
          auditLogger?.(
            `[runner-api] Failed to persist QA run for session ${session.id}: ${err?.message || String(err)}`
          );
        }
      }

      if (autoClosedItems.length > 0) {
        const closedProjects = new Set(
          autoClosedItems.map((c) => c?.project).filter((s) => s && s !== 'general')
        );
        for (const projectSlug of closedProjects) {
          hub?.emitGlobal('qa_updated', {
            projectSlug,
            reason: 'item_auto_closed',
          });
        }
        // Optionally accelerate `_agent/` wiki refresh on the vault-owner runner after verified merge
        if (
          closedProjects.size > 0 &&
          isFeatureEnabled(effectiveCfg, 'knowledgeVault') &&
          typeof store.getKnowledgeSyncState === 'function' &&
          typeof store.updateKnowledgeSyncState === 'function'
        ) {
          try {
            const syncState = await store.getKnowledgeSyncState('default');
            const prevAgentRefresh =
              syncState?.repo_head_shas?._agent_refresh &&
              typeof syncState.repo_head_shas._agent_refresh === 'object' &&
              !Array.isArray(syncState.repo_head_shas._agent_refresh)
                ? syncState.repo_head_shas._agent_refresh
                : {};
            const requestedProjects = {
              ...(prevAgentRefresh.requestedProjects &&
              typeof prevAgentRefresh.requestedProjects === 'object'
                ? prevAgentRefresh.requestedProjects
                : {}),
            };
            const requestedAt = new Date(nowFn()).toISOString();
            const mergeCommitSha = String(body.autoClose?.mergeCommitSha || '').trim();
            for (const projectSlug of closedProjects) {
              requestedProjects[projectSlug] = {
                requestedAt,
                mergeCommitSha,
                reason: 'verified_merge',
              };
            }
            await store.updateKnowledgeSyncState({
              vaultId: 'default',
              repoHeadShas: {
                _agent_refresh: {
                  ...prevAgentRefresh,
                  requestedProjects,
                },
              },
            });
          } catch (err) {
            auditLogger?.(
              `[runner-api] Failed to flag _agent/ wiki refresh after verified merge (non-fatal): ${err?.message || String(err)}`
            );
          }
        }
      }

      notifyPermissionWaiters(null, session.id);
      notifySessionWaiters(session.id);
      for (const pid of session.cancelledProposalIds || []) {
        notifyPermissionWaiters(pid, session.id);
        const prop = await store.getProposal(pid);
        if (prop) {
          hub?.emitItem(session.item_id, 'proposal_update', { proposal: prop });
          hub?.emitGlobal('proposal_updated', { proposal: prop });
        }
      }
      hub?.emitItem(session.item_id, 'session_update', { session });
      hub?.emitGlobal('item_updated', { item });
      hub?.emitGlobal('runner_updated', { sessionId: session.id });
      sendJson(res, 200, { ok: true, session, proposal, autoClosedItems, qaRun });
      return true;
    }

    return false;
  }

  return {
    handleRunnerApiRoutes,
  };
}

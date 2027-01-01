import { sanitizeConfigForClient } from '../core/config.js';
import { buildHarnessCatalog } from '../core/harnesses/catalog.js';
import { DEFAULT_HARNESS_ID } from '../core/harnesses/base.js';
import { computeDiscoveredReposCatalog as defaultComputeDiscoveredReposCatalog } from '../core/repo-discovery.js';
import {
  normalizeModelSettings,
  extractRunnerModelDefaults,
} from '../core/model-policy.js';
import { normalizeWorktreeSettings } from '../core/worktree-policy.js';
import { requireOperatorSession } from '../core/security.js';
import { getClientIp } from '../core/auth.js';
import { isFeatureEnabled, sendFeatureDisabled } from '../core/hardening.js';
import { isEphemeralAskSession } from '../core/agent-bus.js';
import { ITEM_AGENT_TYPE, ITEM_QA_AGENT_TYPE } from '../core/markdown.js';
import { validatePipelineProfileCandidates } from '../core/orchestrator.js';

function coerceAgentPolicy(policy, directDispatchEnabled) {
  const base = policy || { defaultDispatchPolicy: 'approval', byProject: {} };
  if (directDispatchEnabled) return base;
  const coercedByProject = {};
  for (const slug of Object.keys(base.byProject || {})) {
    coercedByProject[slug] = 'approval';
  }
  return {
    defaultDispatchPolicy: 'approval',
    byProject: coercedByProject,
  };
}

/**
 * Board, Settings, Projects, Items, Chat, and Sessions HTTP routes.
 * Extracted from src/server.js to keep server routing modular and cohesive.
 */
export function createBoardHandlers({
  store,
  hub = null,
  sendJson,
  readJsonBody,
  resolveConfig = null,
  getAuthState = null,
  notifyPermissionWaiters = () => {},
  notifySessionWaiters = () => {},
  terminalRelay = null,
  computeDiscoveredReposCatalog = defaultComputeDiscoveredReposCatalog,
  resolveQuotaContext,
  auditLogger = console.log,
  nowFn = () => Date.now(),
}) {
  async function handleBoardRoutes(req, res, { method, pathname, urlObj, cfg, authState }) {
    const effectiveCfg = cfg ?? (typeof resolveConfig === 'function' ? resolveConfig() : {});
    const effectiveAuth =
      authState ??
      (typeof getAuthState === 'function'
        ? await getAuthState(req, effectiveCfg)
        : { username: 'user' });

    // ---- Bootstrap ----
    if (method === 'GET' && pathname === '/api/bootstrap') {
      const [
        projects,
        items,
        agents,
        agentPolicy,
        harnessSettings,
        modelSettings,
        worktreeSettings,
        proposals,
        dashboard,
      ] = await Promise.all([
        store.getProjects(),
        store.listItems(),
        typeof store.listAgentChannels === 'function' ? store.listAgentChannels() : [],
        typeof store.getAgentPolicy === 'function'
          ? store.getAgentPolicy()
          : { defaultDispatchPolicy: 'approval', byProject: {} },
        typeof store.getHarnessSettings === 'function'
          ? store.getHarnessSettings()
          : { defaultHarness: effectiveCfg.runner?.harness || DEFAULT_HARNESS_ID, defaultModel: '' },
        typeof store.getModelSettings === 'function'
          ? store.getModelSettings()
          : normalizeModelSettings({}),
        typeof store.getWorktreeSettings === 'function'
          ? store.getWorktreeSettings()
          : normalizeWorktreeSettings({}),
        store.listProposals({ status: 'pending' }),
        store.getRunnerDashboard(),
      ]);
      const { harnesses, quota } = await resolveQuotaContext(
        effectiveCfg,
        dashboard,
        harnessSettings
      );
      const terminalSessions =
        typeof store.listTerminalSessions === 'function'
          ? await store.listTerminalSessions({ limit: 20 })
          : [];
      const enrichedDashboard = {
        ...dashboard,
        runners: (dashboard?.runners || []).map((r) => {
          const liveTerm = terminalRelay
            ? terminalRelay.getRunnerTerminalStatus(r.id)
            : { connected: false, activeSessions: 0, terminalEnabled: false };
          return {
            ...r,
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
        runners: enrichedDashboard.runners,
        projects,
      });
      sendJson(res, 200, {
        mode: 'db',
        config: sanitizeConfigForClient(effectiveCfg),
        projects,
        items,
        agents,
        agentPolicy: coerceAgentPolicy(agentPolicy, isFeatureEnabled(effectiveCfg, 'directDispatch')),
        harnessSettings,
        modelSettings,
        worktreeSettings,
        harnesses,
        quota,
        proposalsCount: proposals.length,
        runners: enrichedDashboard,
        discoveredRepos,
      });
      return true;
    }

    // ---- Quota & Usage Aggregation ----
    if (method === 'GET' && pathname === '/api/quota') {
      const { quota, harnessSettings } = await resolveQuotaContext(effectiveCfg);
      sendJson(res, 200, { ...quota, harnessSettings });
      return true;
    }

    if (method === 'GET' && pathname === '/api/usage/summary') {
      const rangeParam = String(urlObj.searchParams.get('range') || '').trim().toLowerCase();
      const daysParam = urlObj.searchParams.get('days');
      let days = 7;
      if (daysParam !== null && daysParam !== '') {
        days = Number(daysParam) || 7;
      } else if (rangeParam === 'today' || rangeParam === '1d') {
        days = 1;
      } else if (rangeParam === '30d' || rangeParam === 'month') {
        days = 30;
      } else if (rangeParam === '14d') {
        days = 14;
      }
      const summary =
        typeof store.getUsageSummary === 'function'
          ? await store.getUsageSummary({
              days,
              project: urlObj.searchParams.get('project') || '',
              harness: urlObj.searchParams.get('harness') || '',
              includeSubagents: urlObj.searchParams.get('includeSubagents') === 'true',
            })
          : null;
      sendJson(res, 200, summary || {});
      return true;
    }

    // ---- Harnesses & Model Catalog ----
    if (method === 'GET' && pathname === '/api/harnesses') {
      const [dashboard, harnessSettings, modelSettings] = await Promise.all([
        store.getRunnerDashboard(),
        typeof store.getHarnessSettings === 'function'
          ? store.getHarnessSettings()
          : { defaultHarness: effectiveCfg.runner?.harness || DEFAULT_HARNESS_ID, defaultModel: '' },
        typeof store.getModelSettings === 'function'
          ? store.getModelSettings()
          : normalizeModelSettings({}),
      ]);
      const catalog = buildHarnessCatalog(dashboard?.runners || [], {
        defaultHarness:
          harnessSettings.defaultHarness || effectiveCfg.runner?.harness || DEFAULT_HARNESS_ID,
      });
      sendJson(res, 200, { ...catalog, harnessSettings, modelSettings });
      return true;
    }

    // ---- Model Policy Settings ----
    if (pathname === '/api/settings/models') {
      if (method === 'GET') {
        const [modelSettings, harnessSettings, dashboard] = await Promise.all([
          typeof store.getModelSettings === 'function'
            ? store.getModelSettings()
            : normalizeModelSettings({}),
          typeof store.getHarnessSettings === 'function'
            ? store.getHarnessSettings()
            : { defaultHarness: effectiveCfg.runner?.harness || DEFAULT_HARNESS_ID, defaultModel: '' },
          store.getRunnerDashboard(),
        ]);
        const defaultHarness =
          harnessSettings.defaultHarness || effectiveCfg.runner?.harness || DEFAULT_HARNESS_ID;
        const harnesses = buildHarnessCatalog(dashboard?.runners || [], { defaultHarness });
        sendJson(res, 200, {
          modelSettings,
          defaultHarness,
          runnerDefaults: extractRunnerModelDefaults(harnesses),
          harnesses,
        });
        return true;
      }
      if (method === 'PUT' || method === 'PATCH') {
        if (
          !requireOperatorSession(effectiveAuth, res, {
            sendJson,
            message: 'Runner bearer tokens cannot modify model settings.',
          })
        ) {
          return true;
        }
        const body = await readJsonBody(req);
        const modelSettings = await store.updateModelSettings(body);
        hub?.emitGlobal('settings_updated', { modelSettings });
        sendJson(res, 200, { modelSettings });
        return true;
      }
    }

    // ---- Harness Settings ----
    if (pathname === '/api/settings/harness') {
      if (method === 'GET') {
        const harnessSettings =
          typeof store.getHarnessSettings === 'function'
            ? await store.getHarnessSettings()
            : { defaultHarness: effectiveCfg.runner?.harness || DEFAULT_HARNESS_ID, defaultModel: '' };
        sendJson(res, 200, { harnessSettings });
        return true;
      }
      if (method === 'PUT' || method === 'PATCH') {
        if (
          !requireOperatorSession(effectiveAuth, res, {
            sendJson,
            message: 'Runner bearer tokens cannot modify harness settings.',
          })
        ) {
          return true;
        }
        const body = await readJsonBody(req);
        const orchProfileCheck = validatePipelineProfileCandidates(
          body.orchestration?.pipelineProfile,
          body.orchestration?.pipeline_profile
        );
        if (!orchProfileCheck.ok) {
          sendJson(res, 400, {
            error: orchProfileCheck.error,
            code: 'INVALID_PIPELINE_PROFILE',
          });
          return true;
        }
        const harnessSettings = await store.updateHarnessSettings({
          defaultHarness: body.defaultHarness ?? body.default_harness,
          defaultModel: body.defaultModel ?? body.default_model,
          orchestration: body.orchestration,
          project: body.project,
          harness: body.harness,
          model: body.model,
        });
        hub?.emitGlobal('settings_updated', { harnessSettings });
        if (body.project) {
          const project = await store.getProject(body.project);
          if (project) hub?.emitGlobal('projects_updated', { project });
        }
        sendJson(res, 200, { harnessSettings });
        return true;
      }
    }

    // ---- Agent Policy Settings ----
    if (pathname === '/api/settings/agent-policy') {
      const directDispatchEnabled = isFeatureEnabled(effectiveCfg, 'directDispatch');
      if (method === 'GET') {
        const agentPolicy = coerceAgentPolicy(await store.getAgentPolicy(), directDispatchEnabled);
        sendJson(res, 200, { agentPolicy });
        return true;
      }
      if (method === 'PUT' || method === 'PATCH') {
        if (
          !requireOperatorSession(effectiveAuth, res, {
            sendJson,
            message: 'Runner bearer tokens cannot modify agent dispatch policy.',
          })
        ) {
          return true;
        }
        const body = await readJsonBody(req);
        if (
          !directDispatchEnabled &&
          (String(body.defaultDispatchPolicy || '').trim() === 'direct' ||
            String(body.dispatchPolicy || '').trim() === 'direct')
        ) {
          return sendFeatureDisabled(res, sendJson, 'directDispatch', {
            cfg: effectiveCfg,
            req,
            authState: effectiveAuth,
            pathname,
            ip: getClientIp(req, { trustProxy: effectiveCfg?.trustProxy }),
            logger: auditLogger,
            nowFn,
            message: 'Direct dispatch policy is disabled by server security profile.',
          });
        }
        const agentPolicy = coerceAgentPolicy(
          await store.updateAgentPolicy({
            defaultDispatchPolicy: body.defaultDispatchPolicy,
            project: body.project,
            dispatchPolicy: body.dispatchPolicy,
          }),
          directDispatchEnabled
        );
        hub?.emitGlobal('settings_updated', { agentPolicy });
        sendJson(res, 200, { agentPolicy });
        return true;
      }
    }

    // ---- Projects ----
    if (method === 'GET' && pathname === '/api/projects') {
      sendJson(res, 200, { projects: await store.getProjects() });
      return true;
    }
    if (method === 'POST' && pathname === '/api/projects') {
      const body = await readJsonBody(req);
      if (body.provision && !isFeatureEnabled(effectiveCfg, 'provisioning')) {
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
      let project = await store.createProject(body);
      let provision = null;
      if (body.provision && typeof store.createProjectProvision === 'function') {
        const provOpts = typeof body.provision === 'object' ? body.provision : {};
        const pRes = await store.createProjectProvision({
          projectSlug: project.slug,
          targetRunnerId: provOpts.targetRunnerId ?? body.targetRunnerId ?? '',
          action: provOpts.action ?? body.provisionAction ?? '',
          githubVisibility:
            provOpts.githubVisibility ??
            provOpts.github_visibility ??
            body.githubVisibility ??
            body.github_visibility ??
            'none',
          repoUrl: provOpts.repoUrl ?? body.repo ?? '',
          localPath: provOpts.localPath ?? body.localPath ?? '',
          defaultBranch: provOpts.defaultBranch ?? body.default_branch ?? project.default_branch,
          options: {
            githubOwner: provOpts.githubOwner || body.githubOwner || '',
            initReadme: provOpts.initReadme !== false,
            skipGit: Boolean(provOpts.skipGit),
          },
          requestedBy: effectiveAuth.username || 'user',
        });
        provision = pRes.provision;
        project = pRes.project || project;
        hub?.emitGlobal('runner_updated', { provisionId: provision.id, project: project.slug });
      }
      hub?.emitGlobal('projects_updated', { project, provision });
      sendJson(res, 201, provision ? { project, provision } : { project });
      return true;
    }

    const projectProvisionMatch = pathname.match(/^\/api\/projects\/([^/]+)\/provision$/);
    if (projectProvisionMatch && method === 'POST') {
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
      const slug = decodeURIComponent(projectProvisionMatch[1]);
      const body = await readJsonBody(req);
      const result = await store.createProjectProvision({
        projectSlug: slug,
        targetRunnerId: body.targetRunnerId ?? body.target_runner_id ?? '',
        action: body.action || '',
        githubVisibility: body.githubVisibility ?? body.github_visibility ?? 'none',
        repoUrl: body.repoUrl ?? body.repo ?? '',
        localPath: body.localPath ?? body.local_path ?? '',
        defaultBranch: body.defaultBranch ?? body.default_branch ?? '',
        options: {
          githubOwner: body.githubOwner || '',
          initReadme: body.initReadme !== false,
          skipGit: Boolean(body.skipGit),
        },
        requestedBy: effectiveAuth.username || 'user',
      });
      hub?.emitGlobal('projects_updated', {
        project: result.project,
        provision: result.provision,
      });
      hub?.emitGlobal('runner_updated', {
        provisionId: result.provision.id,
        project: result.project.slug,
      });
      sendJson(res, result.reused ? 200 : 201, result);
      return true;
    }

    const projectProvisionsListMatch = pathname.match(/^\/api\/projects\/([^/]+)\/provisions$/);
    if (projectProvisionsListMatch && method === 'GET') {
      const slug = decodeURIComponent(projectProvisionsListMatch[1]);
      const provisions = await store.listProjectProvisions({ projectSlug: slug, limit: 20 });
      sendJson(res, 200, { provisions });
      return true;
    }

    const projectAgentMatch = pathname.match(/^\/api\/projects\/([^/]+)\/agent$/);
    if (projectAgentMatch && method === 'GET') {
      const rawSlug = decodeURIComponent(projectAgentMatch[1]);
      const slug = rawSlug === 'workspace' || rawSlug === 'all' ? 'general' : rawSlug;
      const item = await store.ensureProjectAgent(slug);
      if (!item) {
        sendJson(res, 404, { error: `Project "${slug}" not found.` });
        return true;
      }
      const limitParam = urlObj.searchParams.get('limit');
      const msgLimit = limitParam ? Math.min(1000, Math.max(1, Number(limitParam) || 300)) : 300;
      const forceApproval = !isFeatureEnabled(effectiveCfg, 'directDispatch');
      const [messages, sessions, proposals, rawDispatchPolicy] = await Promise.all([
        store.listMessages(item.id, { limit: msgLimit }),
        store.listSessions({ itemId: item.id, limit: 100 }),
        store.listProposals({ status: 'all', itemId: item.id }),
        typeof store.getEffectiveDispatchPolicy === 'function'
          ? store.getEffectiveDispatchPolicy(slug, { forceApproval })
          : 'approval',
      ]);
      const dispatchPolicy = forceApproval ? 'approval' : rawDispatchPolicy;
      const totalMessages = Math.max(Number(item.messages_count || 0), messages.length);
      const hasMoreMessages = totalMessages > messages.length;
      sendJson(res, 200, {
        item,
        messages,
        sessions,
        proposals,
        dispatchPolicy,
        hasMoreMessages,
        totalMessages,
      });
      return true;
    }

    const projectMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
    if (projectMatch) {
      const slug = projectMatch[1];
      if (method === 'PATCH') {
        if (
          !requireOperatorSession(effectiveAuth, res, {
            sendJson,
            message: 'Runner bearer tokens cannot modify project settings.',
          })
        ) {
          return true;
        }
        const body = await readJsonBody(req);
        const project = await store.updateProject(slug, body);
        hub?.emitGlobal('projects_updated', { project });
        sendJson(res, 200, { project });
        return true;
      }
      if (method === 'DELETE') {
        if (
          !requireOperatorSession(effectiveAuth, res, {
            sendJson,
            message: 'Runner bearer tokens cannot delete projects.',
          })
        ) {
          return true;
        }
        const result = await store.deleteProject(slug);
        hub?.emitGlobal('projects_updated', result);
        sendJson(res, 200, result);
        return true;
      }
    }

    // ---- Items ----
    if (method === 'GET' && pathname === '/api/items') {
      const filters = {
        project: urlObj.searchParams.get('project') || undefined,
        type: urlObj.searchParams.get('type') || undefined,
        status: urlObj.searchParams.get('status') || undefined,
        priority: urlObj.searchParams.get('priority') || undefined,
        q: urlObj.searchParams.get('q') || undefined,
        includeAgents: urlObj.searchParams.get('includeAgents') === 'true',
      };
      sendJson(res, 200, { items: await store.listItems(filters) });
      return true;
    }
    if (method === 'POST' && pathname === '/api/items') {
      if (
        !requireOperatorSession(effectiveAuth, res, {
          sendJson,
          message: 'Runner bearer tokens cannot directly create items. Use POST /api/proposals instead.',
        })
      ) {
        return true;
      }
      const body = await readJsonBody(req);
      const item = await store.createItem(body);
      hub?.emitGlobal('item_updated', { item });
      sendJson(res, 201, { item });
      return true;
    }

    // ---- Item Chat & Live Stream ----
    const MAX_MULTI_STREAM_ITEMS = 8;
    if (method === 'GET' && pathname === '/api/items/stream') {
      const rawIds = String(urlObj.searchParams.get('ids') || '');
      const seenIds = new Set();
      const requestedIds = [];
      for (const part of rawIds.split(',')) {
        const clean = part.trim().toUpperCase();
        if (!clean || seenIds.has(clean)) continue;
        seenIds.add(clean);
        requestedIds.push(clean);
      }
      if (requestedIds.length === 0) {
        sendJson(res, 400, {
          error: 'At least one item id is required in the "ids" query parameter.',
        });
        return true;
      }
      if (requestedIds.length > MAX_MULTI_STREAM_ITEMS) {
        sendJson(res, 400, {
          error: `At most ${MAX_MULTI_STREAM_ITEMS} item ids may be streamed at once.`,
        });
        return true;
      }
      const foundItems = await Promise.all(requestedIds.map((id) => store.getItem(id)));
      const missingIds = requestedIds.filter((_, idx) => !foundItems[idx]);
      if (missingIds.length > 0) {
        sendJson(res, 404, {
          error: `Item(s) not found: ${missingIds.join(', ')}`,
          missingIds,
        });
        return true;
      }
      hub.subscribeItems(
        foundItems.map((it) => it.id),
        req,
        res
      );
      return true;
    }

    const itemStreamMatch = pathname.match(/^\/api\/items\/([^/]+)\/stream$/);
    if (itemStreamMatch && method === 'GET') {
      const itemId = itemStreamMatch[1];
      const item = await store.getItem(itemId);
      if (!item) {
        sendJson(res, 404, { error: `Item "${itemId}" not found.` });
        return true;
      }
      hub.subscribeItem(item.id, req, res);
      return true;
    }

    const itemChatMatch = pathname.match(/^\/api\/items\/([^/]+)\/chat$/);
    if (itemChatMatch && method === 'GET') {
      const itemId = itemChatMatch[1];
      const item = await store.getItem(itemId);
      if (!item) {
        sendJson(res, 404, { error: `Item "${itemId}" not found.` });
        return true;
      }
      const limitParam = urlObj.searchParams.get('limit');
      const msgLimit = limitParam ? Math.min(1000, Math.max(1, Number(limitParam) || 300)) : 300;
      const [messages, sessions, proposals] = await Promise.all([
        store.listMessages(item.id, { limit: msgLimit }),
        store.listSessions({ itemId: item.id, limit: 100 }),
        store.listProposals({ status: 'all', itemId: item.id }),
      ]);
      const totalMessages = Math.max(Number(item.messages_count || 0), messages.length);
      const hasMoreMessages = totalMessages > messages.length;
      sendJson(res, 200, {
        item,
        messages,
        sessions,
        proposals,
        hasMoreMessages,
        totalMessages,
      });
      return true;
    }

    const itemMessagesMatch = pathname.match(/^\/api\/items\/([^/]+)\/messages$/);
    if (itemMessagesMatch) {
      const itemId = itemMessagesMatch[1];
      if (method === 'GET') {
        const afterId = Number(urlObj.searchParams.get('after') || 0);
        const beforeId = Number(urlObj.searchParams.get('before') || 0);
        const reqLimit = Math.min(1000, Math.max(1, Number(urlObj.searchParams.get('limit') || 300)));
        const fetched = await store.listMessages(itemId, {
          afterId,
          beforeId,
          limit: reqLimit + 1,
        });
        let hasMore = false;
        let messages = fetched;
        if (fetched.length > reqLimit) {
          hasMore = true;
          messages =
            afterId > 0 ? fetched.slice(0, reqLimit) : fetched.slice(fetched.length - reqLimit);
        }
        sendJson(res, 200, { messages, hasMore });
        return true;
      }
      if (method === 'POST') {
        if (
          !requireOperatorSession(effectiveAuth, res, {
            sendJson,
            message: 'Runner bearer tokens cannot directly post operator messages. Use proposals or inter-agent bus.',
          })
        ) {
          return true;
        }
        const body = await readJsonBody(req);
        const profileCheck = validatePipelineProfileCandidates(
          body.pipelineProfile,
          body.pipeline_profile,
          body.metadata?.pipelineProfile,
          body.metadata?.pipeline_profile,
          body.orchestration?.pipelineProfile,
          body.orchestration?.pipeline_profile
        );
        if (!profileCheck.ok) {
          sendJson(res, 400, {
            error: profileCheck.error,
            code: 'INVALID_PIPELINE_PROFILE',
          });
          return true;
        }
        const dispatch = body.dispatch !== false;
        if (dispatch) {
          const forceAgentSandbox = !isFeatureEnabled(effectiveCfg, 'handsOnAgents');
          const targetItem = await store.getItem(itemId);
          const reqAction = String(body.action || 'message').trim().toLowerCase();
          if (targetItem?.type === ITEM_QA_AGENT_TYPE) {
            if (!isFeatureEnabled(effectiveCfg, 'qaPlugins')) {
              return sendFeatureDisabled(res, sendJson, 'qaPlugins', {
                cfg: effectiveCfg,
                req,
                authState: effectiveAuth,
                pathname,
                ip: getClientIp(req, { trustProxy: effectiveCfg?.trustProxy }),
                logger: auditLogger,
                nowFn,
                message:
                  'QA Agent sessions are disabled because qaPlugins is disabled by server security profile.',
              });
            }
            if (reqAction !== 'message' || body.sandbox === false) {
              sendJson(res, 400, {
                error:
                  'QA Agent channels (QA-<SLUG>) only support read-only sandboxed bug-hunt message sessions.',
                code: 'QA_AGENT_READONLY_ONLY',
              });
              return true;
            }
          }
          if (
            forceAgentSandbox &&
            targetItem?.type === ITEM_AGENT_TYPE &&
            (body.sandbox === false || ['work', 'orchestrate', 'merge'].includes(reqAction))
          ) {
            return sendFeatureDisabled(res, sendJson, 'handsOnAgents', {
              cfg: effectiveCfg,
              req,
              authState: effectiveAuth,
              pathname,
              ip: getClientIp(req, { trustProxy: effectiveCfg?.trustProxy }),
              logger: auditLogger,
              nowFn,
              message: 'Hands-on / mutating agent sessions are disabled by server security profile.',
            });
          }
          const result = await store.enqueueSession({
            itemId,
            action: body.action || 'message',
            message: body.content ?? body.message ?? '',
            codeBranch: body.codeBranch ?? body.code_branch,
            codePr: body.codePr ?? body.code_pr,
            chatId: body.chatId ?? body.chat_id,
            harness: body.harness || '',
            model: body.model || '',
            reasoningEffort: body.reasoningEffort ?? body.reasoning_effort ?? body.effort ?? '',
            persistPreferences: Boolean(
              body.persistPreferences ?? body.persist_preferences ?? body.stickyPreferences
            ),
            targetRunnerId: body.targetRunnerId ?? body.target_runner_id,
            mode: body.mode || effectiveCfg.runner?.mode || 'auto',
            sandbox: body.sandbox,
            forceAgentSandbox,
            deliveryPolicy: body.deliveryPolicy ?? body.delivery_policy,
            pipelineProfile: profileCheck.value || undefined,
            metadata:
              body.metadata || body.orchestration
                ? {
                    ...(body.metadata && typeof body.metadata === 'object' ? body.metadata : {}),
                    ...(body.orchestration && typeof body.orchestration === 'object'
                      ? { orchestration: body.orchestration }
                      : {}),
                  }
                : undefined,
            author: effectiveAuth.username || 'user',
          });
          hub?.emitItem(result.item.id, 'message', { message: result.message });
          hub?.emitItem(result.item.id, 'session_update', { session: result.session });
          for (const sp of result.supersededProposals || []) {
            if (sp.item_id) hub?.emitItem(sp.item_id, 'proposal_update', { proposal: sp });
            hub?.emitGlobal('proposal_updated', { proposal: sp });
          }
          hub?.emitGlobal('item_updated', { item: result.item });
          hub?.emitGlobal('runner_updated', { sessionId: result.session.id });
          sendJson(res, 201, result);
          return true;
        }
        const item = await store.getItem(itemId);
        if (!item) {
          sendJson(res, 404, { error: `Item "${itemId}" not found.` });
          return true;
        }
        const supersededProposals = [];
        const msg = await store.addMessage({
          itemId: item.id,
          senderType: 'user',
          senderName: effectiveAuth.username || 'user',
          kind: 'text',
          content: String(body.content ?? body.message ?? '').trim(),
          supersededOut: supersededProposals,
        });
        hub?.emitItem(item.id, 'message', { message: msg });
        for (const sp of supersededProposals) {
          if (sp.item_id) hub?.emitItem(sp.item_id, 'proposal_update', { proposal: sp });
          hub?.emitGlobal('proposal_updated', { proposal: sp });
        }
        hub?.emitGlobal('item_updated', { itemId: item.id });
        sendJson(res, 201, { item, message: msg, supersededProposals });
        return true;
      }
    }

    const chatPrefsMatch = pathname.match(/^\/api\/items\/([^/]+)\/chat-preferences$/);
    if (chatPrefsMatch && (method === 'PUT' || method === 'PATCH')) {
      if (
        !requireOperatorSession(effectiveAuth, res, {
          sendJson,
          message: 'Runner bearer tokens cannot update chat preferences.',
        })
      ) {
        return true;
      }
      const itemId = chatPrefsMatch[1];
      const body = await readJsonBody(req);
      const item = await store.updateItemChatPreferences(itemId, {
        harness: body.harness ?? body.chat_pref_harness ?? body.chatPrefHarness,
        model: body.model ?? body.chat_model ?? body.chatModel,
        effort: body.effort ?? body.chat_effort ?? body.chatEffort,
        reasoningEffort: body.reasoningEffort ?? body.reasoning_effort,
        reset: Boolean(body.reset),
      });
      hub?.emitGlobal('item_updated', { item });
      sendJson(res, 200, { item });
      return true;
    }

    const resetChatMatch = pathname.match(/^\/api\/items\/([^/]+)\/reset-chat$/);
    if (resetChatMatch && method === 'POST') {
      if (
        !requireOperatorSession(effectiveAuth, res, {
          sendJson,
          message: 'Runner bearer tokens cannot reset chat threads.',
        })
      ) {
        return true;
      }
      const itemId = resetChatMatch[1];
      const result = await store.resetItemChat(itemId, {
        author: effectiveAuth.username || 'user',
      });
      hub?.emitItem(result.item.id, 'message', { message: result.message });
      hub?.emitGlobal('item_updated', { item: result.item });
      sendJson(res, 200, result);
      return true;
    }

    const dispatchMatch = pathname.match(/^\/api\/items\/([^/]+)\/dispatch$/);
    if (dispatchMatch && method === 'POST') {
      const isRunnerCaller = Boolean(
        effectiveAuth.isRunnerToken || (effectiveAuth.authEnabled && effectiveAuth.isRunner)
      );
      if (!isFeatureEnabled(effectiveCfg, 'directDispatch') && isRunnerCaller) {
        return sendFeatureDisabled(res, sendJson, 'directDispatch', {
          cfg: effectiveCfg,
          req,
          authState: effectiveAuth,
          pathname,
          ip: getClientIp(req, { trustProxy: effectiveCfg?.trustProxy }),
          logger: auditLogger,
          nowFn,
          message:
            'Direct runner dispatch is disabled by server security profile. Use POST /api/proposals (propose-dispatch) instead.',
        });
      }
      const itemId = dispatchMatch[1];
      const body = await readJsonBody(req);
      const profileCheck = validatePipelineProfileCandidates(
        body.pipelineProfile,
        body.pipeline_profile,
        body.metadata?.pipelineProfile,
        body.metadata?.pipeline_profile,
        body.orchestration?.pipelineProfile,
        body.orchestration?.pipeline_profile
      );
      if (!profileCheck.ok) {
        sendJson(res, 400, {
          error: profileCheck.error,
          code: 'INVALID_PIPELINE_PROFILE',
        });
        return true;
      }
      const forceAgentSandbox = !isFeatureEnabled(effectiveCfg, 'handsOnAgents');
      const targetItem = await store.getItem(itemId);
      const reqAction = String(body.action || 'plan').trim().toLowerCase();
      if (targetItem?.type === ITEM_QA_AGENT_TYPE) {
        if (!isFeatureEnabled(effectiveCfg, 'qaPlugins')) {
          return sendFeatureDisabled(res, sendJson, 'qaPlugins', {
            cfg: effectiveCfg,
            req,
            authState: effectiveAuth,
            pathname,
            ip: getClientIp(req, { trustProxy: effectiveCfg?.trustProxy }),
            logger: auditLogger,
            nowFn,
            message:
              'QA Agent sessions are disabled because qaPlugins is disabled by server security profile.',
          });
        }
        if (reqAction !== 'message' || body.sandbox === false) {
          sendJson(res, 400, {
            error:
              'QA Agent channels (QA-<SLUG>) only support read-only sandboxed bug-hunt message sessions.',
            code: 'QA_AGENT_READONLY_ONLY',
          });
          return true;
        }
      }
      if (
        forceAgentSandbox &&
        targetItem?.type === ITEM_AGENT_TYPE &&
        (body.sandbox === false || ['work', 'orchestrate', 'merge'].includes(reqAction))
      ) {
        return sendFeatureDisabled(res, sendJson, 'handsOnAgents', {
          cfg: effectiveCfg,
          req,
          authState: effectiveAuth,
          pathname,
          ip: getClientIp(req, { trustProxy: effectiveCfg?.trustProxy }),
          logger: auditLogger,
          nowFn,
          message: 'Hands-on / mutating agent sessions are disabled by server security profile.',
        });
      }
      const result = await store.enqueueSession({
        itemId,
        action: body.action || 'plan',
        message: body.message ?? body.content ?? '',
        codeBranch: body.codeBranch ?? body.code_branch,
        codePr: body.codePr ?? body.code_pr,
        chatId: body.chatId ?? body.chat_id,
        harness: body.harness || '',
        model: body.model || '',
        reasoningEffort: body.reasoningEffort ?? body.reasoning_effort ?? body.effort ?? '',
        persistPreferences: Boolean(body.persistPreferences ?? body.persist_preferences),
        targetRunnerId: body.targetRunnerId ?? body.target_runner_id,
        mode: body.mode || effectiveCfg.runner?.mode || 'auto',
        sandbox: body.sandbox,
        forceAgentSandbox,
        deliveryPolicy: body.deliveryPolicy ?? body.delivery_policy,
        pipelineProfile: profileCheck.value || undefined,
        metadata:
          body.metadata || body.orchestration
            ? {
                ...(body.metadata && typeof body.metadata === 'object' ? body.metadata : {}),
                ...(body.orchestration && typeof body.orchestration === 'object'
                  ? { orchestration: body.orchestration }
                  : {}),
              }
            : undefined,
        author: body.author || effectiveAuth.username || 'user',
      });
      hub?.emitItem(result.item.id, 'message', { message: result.message });
      hub?.emitItem(result.item.id, 'session_update', { session: result.session });
      for (const sp of result.supersededProposals || []) {
        if (sp.item_id) hub?.emitItem(sp.item_id, 'proposal_update', { proposal: sp });
        hub?.emitGlobal('proposal_updated', { proposal: sp });
      }
      hub?.emitGlobal('item_updated', { item: result.item });
      hub?.emitGlobal('runner_updated', { sessionId: result.session.id });

      // If dispatched by a Project/Workspace Agent, post a live status/override card in the calling thread
      const fromItemId = String(body.fromItemId ?? body.from_item_id ?? '').trim();
      if (fromItemId && fromItemId.toLowerCase() !== result.item.id.toLowerCase()) {
        try {
          const sourceItem = await store.getItem(fromItemId);
          if (sourceItem) {
            const notice = await store.addMessage({
              itemId: sourceItem.id,
              sessionId: body.sessionId || body.session_id || null,
              senderType: 'system',
              senderName: body.author || 'agent:project',
              kind: 'status_change',
              content: `Dispatched **${result.item.id}** (${result.session.action}): ${result.item.title}`,
              metadata: {
                direct_dispatch: true,
                resolution: {
                  target_item_id: result.item.id,
                  action: result.session.action,
                  dispatched_session_id: result.session.id,
                },
              },
            });
            hub?.emitItem(sourceItem.id, 'message', { message: notice });
            hub?.emitGlobal('item_updated', { itemId: sourceItem.id });
          }
        } catch {
          // Ignore non-existent fromItemId
        }
      }

      sendJson(res, 201, result);
      return true;
    }

    const itemMatch = pathname.match(/^\/api\/items\/([^/]+)$/);
    if (itemMatch) {
      const id = itemMatch[1];
      if (method === 'GET') {
        const item = await store.getItem(id);
        if (!item) {
          sendJson(res, 404, { error: `Item "${id}" not found.` });
          return true;
        }
        sendJson(res, 200, { item });
        return true;
      }
      if (method === 'PATCH') {
        if (
          !requireOperatorSession(effectiveAuth, res, {
            sendJson,
            message: 'Runner bearer tokens cannot directly modify items. Use POST /api/proposals instead.',
          })
        ) {
          return true;
        }
        const body = await readJsonBody(req);
        const supersededProposals = [];
        const item = await store.updateItem(id, body, null, {
          supersededOut: supersededProposals,
        });
        for (const sp of supersededProposals) {
          if (sp.item_id) hub?.emitItem(sp.item_id, 'proposal_update', { proposal: sp });
          hub?.emitGlobal('proposal_updated', { proposal: sp });
        }
        hub?.emitGlobal('item_updated', { item });
        sendJson(res, 200, { item, supersededProposals });
        return true;
      }
      if (method === 'DELETE') {
        if (
          !requireOperatorSession(effectiveAuth, res, {
            sendJson,
            message: 'Runner bearer tokens cannot delete items.',
          })
        ) {
          return true;
        }
        const result = await store.deleteItem(id);
        hub?.emitGlobal('item_deleted', result);
        sendJson(res, 200, result);
        return true;
      }
    }

    // ---- Sessions ----
    if (method === 'GET' && pathname === '/api/sessions') {
      const sessions = await store.listSessions({
        itemId: urlObj.searchParams.get('itemId') || undefined,
        status: urlObj.searchParams.get('status') || undefined,
        limit: Number(urlObj.searchParams.get('limit') || 50),
      });
      sendJson(res, 200, { sessions });
      return true;
    }
    const sessionCancelMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/cancel$/);
    if (sessionCancelMatch && method === 'POST') {
      const body = await readJsonBody(req);
      let force = Boolean(body?.force);
      if (effectiveAuth?.authEnabled && (effectiveAuth?.isRunnerToken || effectiveAuth?.isRunner)) {
        const callerSid = String(
          body?.sourceSessionId ??
            body?.source_session_id ??
            req.headers?.['x-handoff-session-id'] ??
            ''
        ).trim();
        let target = null;
        try {
          target = await store.getSession(sessionCancelMatch[1]);
        } catch (err) {
          if (err?.code !== '22P02') throw err;
        }
        const isOwnedAsk =
          Boolean(target) &&
          isEphemeralAskSession(target) &&
          target.metadata?.bus_kind === 'agent_ask' &&
          Boolean(callerSid) &&
          String(target.metadata?.source_session_id || '').trim() === callerSid;
        if (!isOwnedAsk) {
          sendJson(res, 403, {
            error:
              'Runner bearer tokens may only cancel owned ephemeral inter-agent ask sessions.',
            code: 'FORBIDDEN_RUNNER_SCOPE',
          });
          return true;
        }
        force = false;
      }
      const result = await store.requestCancelSession(sessionCancelMatch[1], {
        force,
      });
      notifyPermissionWaiters(null, result.session.id);
      notifySessionWaiters(result.session.id);
      for (const pid of result.cancelledProposalIds || []) {
        notifyPermissionWaiters(pid, result.session.id);
        const prop = await store.getProposal(pid);
        if (prop) {
          hub?.emitItem(result.session.item_id, 'proposal_update', { proposal: prop });
          hub?.emitGlobal('proposal_updated', { proposal: prop });
        }
      }
      hub?.emitItem(result.session.item_id, 'session_update', { session: result.session });
      if (result.message) {
        hub?.emitItem(result.session.item_id, 'message', { message: result.message });
      }
      hub?.emitGlobal('item_updated', { itemId: result.session.item_id });
      hub?.emitGlobal('runner_updated', { sessionId: result.session.id });
      sendJson(res, 200, result);
      return true;
    }
    const sessionMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
    if (sessionMatch && method === 'GET') {
      const session = await store.getSession(sessionMatch[1]);
      if (!session) {
        sendJson(res, 404, { error: 'Session not found.' });
        return true;
      }
      sendJson(res, 200, { session });
      return true;
    }

    return false;
  }

  return {
    handleBoardRoutes,
  };
}

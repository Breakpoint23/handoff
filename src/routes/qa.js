import { getQaAgentItemId, slugify } from '../core/markdown.js';
import { requireOperatorSession } from '../core/security.js';
import { getClientIp } from '../core/auth.js';
import { isFeatureEnabled, sendFeatureDisabled } from '../core/hardening.js';
import { computeTreeStaleness } from '../core/qa/functionality-tree.js';
import { QA_LENSES } from '../core/qa/prompts.js';
import {
  QA_SLUG_ID_RE,
  computeProjectQaOnboardingStatus,
} from '../core/qa/workbench.js';

/**
 * Docker-safe, DB-only QA Workbench HTTP routes (FEAT-095).
 *
 * Security & Architecture Invariants:
 * - Zero filesystem (`fs`) or subprocess imports — reads/writes strictly via `store`.
 * - Every route requires an authenticated operator web session (`requireOperatorSession`),
 *   blocking runner bearer tokens with HTTP 403.
 * - `bug-hunt` and `reverify` enforce the `qaPlugins` kill-switch (`403 FEATURE_DISABLED`).
 */

const VALID_LENS_IDS = new Set(QA_LENSES.map((l) => l.id));

function parseStringList(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const clean = String(item || '').trim();
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function createQaHandlers({
  store,
  hub = null,
  sendJson,
  readJsonBody,
  resolveConfig = null,
  getAuthState = null,
  auditLogger = console.log,
  nowFn = () => Date.now(),
}) {
  async function findProject(slug) {
    const clean = slugify(slug || '');
    if (!clean) return null;
    if (typeof store.getProject === 'function') {
      const found = await store.getProject(clean);
      if (found) return found;
    }
    const projects = await store.getProjects();
    return (projects || []).find((p) => p.slug === clean) || null;
  }

  async function handleQaRoutes(req, res, { method, pathname, urlObj, cfg, authState }) {
    const effectiveCfg = cfg ?? (typeof resolveConfig === 'function' ? resolveConfig() : {});
    const effectiveAuth =
      authState ??
      (typeof getAuthState === 'function'
        ? await getAuthState(req, effectiveCfg)
        : { username: 'user' });

    const qaPluginsEnabled = isFeatureEnabled(effectiveCfg, 'qaPlugins');

    // ---- GET /api/qa/overview ----
    if (method === 'GET' && pathname === '/api/qa/overview') {
      if (
        !requireOperatorSession(effectiveAuth, res, {
          sendJson,
          message: 'QA Workbench overview requires an authenticated web session.',
        })
      ) {
        return true;
      }
      const projects =
        typeof store.listQaOverview === 'function' ? await store.listQaOverview() : [];
      sendJson(res, 200, {
        ok: true,
        qaPluginsEnabled,
        projects,
      });
      return true;
    }

    // ---- GET /api/projects/:slug/qa ----
    const projQaMatch = pathname.match(/^\/api\/projects\/([^/]+)\/qa$/);
    if (projQaMatch && method === 'GET') {
      if (
        !requireOperatorSession(effectiveAuth, res, {
          sendJson,
          message: 'Project QA Workbench requires an authenticated web session.',
        })
      ) {
        return true;
      }
      const slug = slugify(projQaMatch[1]);
      const project = await findProject(slug);
      if (!project) {
        sendJson(res, 404, { error: `Project "${slug}" not found.` });
        return true;
      }
      const runsLimit = Number(urlObj.searchParams.get('runsLimit') || 20);
      const findingsLimit = Number(urlObj.searchParams.get('findingsLimit') || 100);
      const qaMessagesLimit = Math.max(
        1,
        Math.min(200, Math.floor(Number(urlObj.searchParams.get('qaMessagesLimit') || 50) || 50))
      );
      const findingStatus = urlObj.searchParams.get('status') || '';
      const findingTier = urlObj.searchParams.get('tier') || '';
      const findingModuleId = urlObj.searchParams.get('moduleId') || '';

      const loadQaAgentFeed = async () => {
        if (!slug || slug === 'general') {
          return { qaAgentItemId: null, qaMessages: [] };
        }
        const qaAgent =
          typeof store.ensureProjectQaAgent === 'function'
            ? await store.ensureProjectQaAgent(slug)
            : null;
        const qaAgentItemId = qaAgent?.id || getQaAgentItemId(slug) || null;
        if (!qaAgentItemId || typeof store.listMessages !== 'function') {
          return { qaAgentItemId, qaMessages: [] };
        }
        try {
          const qaMessages = await store.listMessages(qaAgentItemId, { limit: qaMessagesLimit });
          return {
            qaAgentItemId,
            qaMessages: Array.isArray(qaMessages) ? qaMessages : [],
          };
        } catch {
          return { qaAgentItemId, qaMessages: [] };
        }
      };

      const [state, runs, findings, comments, qaFeed] = await Promise.all([
        typeof store.getQaProjectState === 'function' ? store.getQaProjectState(slug) : null,
        typeof store.listQaRuns === 'function' ? store.listQaRuns(slug, { limit: runsLimit }) : [],
        typeof store.listQaFindings === 'function'
          ? store.listQaFindings(slug, {
              status: findingStatus,
              tier: findingTier,
              moduleId: findingModuleId,
              limit: findingsLimit,
            })
          : [],
        typeof store.listQaTreeComments === 'function' ? store.listQaTreeComments(slug) : [],
        loadQaAgentFeed(),
      ]);

      const staleness = state?.tree_snapshot?.modules
        ? computeTreeStaleness({
            tree: state.tree_snapshot,
            changedPathsByModule: state.changed_paths_by_module,
            staleUnknownBase: state.stale_unknown_base,
          })
        : {
            staleUnknownBase: Boolean(state?.stale_unknown_base),
            staleModuleIds: [],
            freshModuleIds: [],
            modulesById: {},
            summary: {
              total: 0,
              stale: 0,
              fresh: 0,
              staleUnknownBase: Boolean(state?.stale_unknown_base),
            },
          };

      sendJson(res, 200, {
        ok: true,
        project,
        qaPluginsEnabled,
        onboardingStatus: computeProjectQaOnboardingStatus(state),
        qaAgentItemId: qaFeed.qaAgentItemId,
        qaMessages: qaFeed.qaMessages,
        state,
        staleness,
        latestRun: runs[0] || null,
        runs,
        findings,
        comments,
      });
      return true;
    }

    // ---- POST /api/projects/:slug/qa/bug-hunt ----
    const bugHuntMatch = pathname.match(/^\/api\/projects\/([^/]+)\/qa\/bug-hunt$/);
    if (bugHuntMatch && method === 'POST') {
      if (
        !requireOperatorSession(effectiveAuth, res, {
          sendJson,
          message: 'Triggering a QA bug-hunt requires an authenticated web session.',
        })
      ) {
        return true;
      }
      if (!qaPluginsEnabled) {
        return sendFeatureDisabled(res, sendJson, 'qaPlugins', {
          cfg: effectiveCfg,
          req,
          authState: effectiveAuth,
          pathname,
          ip: getClientIp(req, { trustProxy: effectiveCfg?.trustProxy }),
          logger: auditLogger,
          nowFn,
          message: 'QA bug-hunt sweeps are disabled because qaPlugins is disabled by server security profile.',
        });
      }
      const slug = slugify(bugHuntMatch[1]);
      if (!slug || slug === 'general') {
        sendJson(res, 400, { error: 'Bug-hunt requires a concrete project slug (not "general").' });
        return true;
      }
      const project = await findProject(slug);
      if (!project) {
        sendJson(res, 404, { error: `Project "${slug}" not found.` });
        return true;
      }

      const body = await readJsonBody(req);
      const scopeNodeIds = parseStringList([
        ...parseStringList(body.scopeNodeIds ?? body.scope_node_ids ?? body.nodes),
        ...parseStringList(body.modules ?? body.moduleIds ?? body.module_ids),
      ]);
      const invalidScopes = scopeNodeIds.filter((s) => {
        if (!s || /[\s\0\r\n]/.test(s) || s.includes('..') || s.startsWith('/') || s.endsWith('/')) {
          return true;
        }
        const parts = s.split('/');
        if (parts.length > 2) return true;
        return parts.some((p) => !p || !QA_SLUG_ID_RE.test(p));
      });
      if (invalidScopes.length > 0) {
        sendJson(res, 400, {
          error: `Malformed QA scope target(s): ${invalidScopes.join(', ')}. Use <moduleId> or <moduleId>/<featureId>.`,
        });
        return true;
      }

      const lenses = parseStringList(body.lenses);
      const invalidLenses = lenses.filter((l) => !VALID_LENS_IDS.has(l));
      if (invalidLenses.length > 0) {
        sendJson(res, 400, {
          error: `Unknown QA lens ID(s): ${invalidLenses.join(', ')}. Supported: ${[...VALID_LENS_IDS].join(', ')}.`,
        });
        return true;
      }

      const hasFeatureScopes = scopeNodeIds.some((s) => s.includes('/'));
      const userPrompt = String(body.message ?? body.prompt ?? '').trim();
      const scopeDesc = [
        scopeNodeIds.length > 0
          ? `${hasFeatureScopes ? 'targets' : 'modules'} [${scopeNodeIds.join(', ')}]`
          : 'all configured surfaces',
        lenses.length > 0 ? `lenses [${lenses.join(', ')}]` : '',
      ]
        .filter(Boolean)
        .join(' with ');
      const sweepMessage =
        userPrompt ||
        `Run an adversarial Bug-Hunt QA sweep for project "${slug}" across ${scopeDesc} and report verified findings.`;

      const qaAgent =
        typeof store.ensureProjectQaAgent === 'function'
          ? await store.ensureProjectQaAgent(slug)
          : null;
      const targetItemId = qaAgent?.id || getQaAgentItemId(slug);
      const dispatched = await store.enqueueSession({
        itemId: targetItemId,
        action: 'message',
        sandbox: true,
        message: sweepMessage,
        harness: String(body.harness || '').trim(),
        model: String(body.model || '').trim(),
        reasoningEffort: String(body.reasoningEffort ?? body.reasoning_effort ?? body.effort ?? '').trim(),
        targetRunnerId:
          body.targetRunnerId !== undefined
            ? String(body.targetRunnerId || '').trim()
            : body.target_runner_id !== undefined
              ? String(body.target_runner_id || '').trim()
              : undefined,
        author: effectiveAuth.username || 'user',
        metadata: {
          qa_mode: 'bug-hunt',
          ...(scopeNodeIds.length > 0 ? { qa_modules: scopeNodeIds } : {}),
          ...(lenses.length > 0 ? { qa_lenses: lenses } : {}),
        },
      });

      if (dispatched.message) {
        hub?.emitItem(targetItemId, 'message', { message: dispatched.message });
      }
      hub?.emitItem(targetItemId, 'session_update', { session: dispatched.session });
      hub?.emitGlobal('item_updated', { item: dispatched.item });
      hub?.emitGlobal('runner_updated', { sessionId: dispatched.session.id });
      hub?.emitGlobal('qa_updated', {
        projectSlug: slug,
        sessionId: dispatched.session.id,
        reason: 'bug_hunt_dispatched',
      });

      sendJson(res, 201, {
        ok: true,
        projectSlug: slug,
        targetItemId,
        modules: scopeNodeIds,
        scopeNodeIds,
        lenses,
        ...dispatched,
      });
      return true;
    }

    // ---- POST /api/projects/:slug/qa/findings/:id/triage ----
    const triageMatch = pathname.match(/^\/api\/projects\/([^/]+)\/qa\/findings\/([^/]+)\/triage$/);
    if (triageMatch && method === 'POST') {
      if (
        !requireOperatorSession(effectiveAuth, res, {
          sendJson,
          message: 'Triaging QA findings requires an authenticated web session.',
        })
      ) {
        return true;
      }
      const slug = slugify(triageMatch[1]);
      const findingId = triageMatch[2];
      const body = await readJsonBody(req);
      const action = String(body.action || '').trim().toLowerCase();

      if (action === 'reverify' && !qaPluginsEnabled) {
        return sendFeatureDisabled(res, sendJson, 'qaPlugins', {
          cfg: effectiveCfg,
          req,
          authState: effectiveAuth,
          pathname,
          ip: getClientIp(req, { trustProxy: effectiveCfg?.trustProxy }),
          logger: auditLogger,
          nowFn,
          message: 'QA finding reverification is disabled because qaPlugins is disabled by server security profile.',
        });
      }

      const result = await store.triageQaFinding(slug, findingId, {
        action,
        note: body.note ?? body.triageNote ?? '',
        title: body.title,
        priority: body.priority,
        labels: body.labels,
        dispatchNow:
          body.dispatchNow !== undefined
            ? body.dispatchNow
            : body.dispatch_now !== undefined
              ? body.dispatch_now
              : false,
        dispatchAction:
          body.dispatchAction !== undefined
            ? body.dispatchAction
            : body.dispatch_action !== undefined
              ? body.dispatch_action
              : 'orchestrate',
        author: effectiveAuth.username || 'user',
        qaPluginsEnabled,
        harness: body.harness || '',
        model: body.model || '',
        effort: body.reasoningEffort ?? body.reasoning_effort ?? body.effort ?? '',
      });

      if (result.item) {
        hub?.emitGlobal('item_updated', { item: result.item });
      }
      if (result.message?.item_id) {
        hub?.emitItem(result.message.item_id, 'message', { message: result.message });
      }
      if (result.session?.item_id) {
        hub?.emitItem(result.session.item_id, 'session_update', { session: result.session });
        hub?.emitGlobal('runner_updated', { sessionId: result.session.id });
      }
      hub?.emitGlobal('qa_updated', {
        projectSlug: slug,
        findingId,
        action,
        reason: 'finding_triaged',
      });

      sendJson(res, 200, { ok: true, ...result });
      return true;
    }

    // ---- POST /api/projects/:slug/qa/comments ----
    const commentsMatch = pathname.match(/^\/api\/projects\/([^/]+)\/qa\/comments$/);
    if (commentsMatch && method === 'POST') {
      if (
        !requireOperatorSession(effectiveAuth, res, {
          sendJson,
          message: 'Adding QA tree comments requires an authenticated web session.',
        })
      ) {
        return true;
      }
      const slug = slugify(commentsMatch[1]);
      const body = await readJsonBody(req);
      const comment = await store.createQaTreeComment(slug, {
        nodeId: body.nodeId ?? body.node_id ?? '',
        nodePath: body.nodePath ?? body.node_path ?? '',
        comment: body.comment ?? body.text ?? '',
      });
      hub?.emitGlobal('qa_updated', {
        projectSlug: slug,
        commentId: comment.id,
        reason: 'comment_created',
      });
      sendJson(res, 201, { ok: true, comment });
      return true;
    }

    // ---- DELETE /api/projects/:slug/qa/comments/:id ----
    const commentDeleteMatch = pathname.match(/^\/api\/projects\/([^/]+)\/qa\/comments\/([^/]+)$/);
    if (commentDeleteMatch && method === 'DELETE') {
      if (
        !requireOperatorSession(effectiveAuth, res, {
          sendJson,
          message: 'Deleting QA tree comments requires an authenticated web session.',
        })
      ) {
        return true;
      }
      const slug = slugify(commentDeleteMatch[1]);
      const commentId = commentDeleteMatch[2];
      const deleted = await store.deleteQaTreeComment(slug, commentId);
      hub?.emitGlobal('qa_updated', {
        projectSlug: slug,
        commentId,
        reason: 'comment_deleted',
      });
      sendJson(res, 200, { ok: true, ...deleted });
      return true;
    }

    // ---- POST /api/projects/:slug/qa/tree/apply ----
    const treeApplyMatch = pathname.match(/^\/api\/projects\/([^/]+)\/qa\/tree\/apply$/);
    if (treeApplyMatch && method === 'POST') {
      if (
        !requireOperatorSession(effectiveAuth, res, {
          sendJson,
          message: 'Applying QA Functionality Tree updates requires an authenticated web session.',
        })
      ) {
        return true;
      }
      const slug = slugify(treeApplyMatch[1]);
      const body = await readJsonBody(req);
      const createProposalOnly = Boolean(
        body.createProposalOnly ?? body.create_proposal_only ?? body.propose ?? false
      );
      const dispatchNow =
        body.dispatchNow !== undefined
          ? Boolean(body.dispatchNow)
          : body.dispatch_now !== undefined
            ? Boolean(body.dispatch_now)
            : body.dispatch !== undefined
              ? Boolean(body.dispatch)
              : true;

      const result = await store.applyQaTreeChange(slug, {
        mode: body.mode || 'bootstrap',
        commentIds: body.commentIds ?? body.comment_ids ?? null,
        moduleId: body.moduleId ?? body.module_id ?? '',
        unmappedPaths: body.unmappedPaths ?? body.unmapped_paths ?? null,
        createProposalOnly,
        dispatchNow,
        note: body.note || '',
        author: effectiveAuth.username || 'user',
        harness: body.harness || '',
        model: body.model || '',
        effort: body.reasoningEffort ?? body.reasoning_effort ?? body.effort ?? '',
      });

      if (result.proposal) {
        if (result.proposal.item_id) {
          hub?.emitItem(result.proposal.item_id, 'proposal_update', {
            proposal: result.proposal,
          });
        }
        hub?.emitGlobal('proposal_updated', { proposal: result.proposal });
      }
      if (result.item) {
        hub?.emitGlobal('item_updated', { item: result.item });
      }
      if (result.message?.item_id) {
        hub?.emitItem(result.message.item_id, 'message', { message: result.message });
      }
      if (result.session?.item_id) {
        hub?.emitItem(result.session.item_id, 'session_update', { session: result.session });
        hub?.emitGlobal('runner_updated', { sessionId: result.session.id });
      }
      hub?.emitGlobal('qa_updated', {
        projectSlug: slug,
        applyMode: result.applyMode,
        reason: 'tree_apply',
      });

      sendJson(res, 201, { ok: true, ...result });
      return true;
    }

    return false;
  }

  return {
    handleQaRoutes,
  };
}

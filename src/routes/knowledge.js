import { requireOperatorSession } from '../core/security.js';
import { getClientIp } from '../core/auth.js';
import { isFeatureEnabled, sendFeatureDisabled } from '../core/hardening.js';
import {
  inferVaultZoneAndProject,
  normalizeVaultPath,
} from '../core/knowledge/markdown-graph.js';
import {
  DEFAULT_CONTEXT_BUDGET_BYTES,
  DEFAULT_PPR_ALPHA,
  DEFAULT_PPR_ITERATIONS,
  MAX_K_HOP_DEPTH,
  MAX_SUBGRAPH_EDGES,
  MAX_SUBGRAPH_NODES,
  packContextBudget,
  runPersonalizedPageRank,
} from '../core/knowledge/ppr.js';
import { makeCodeFileNodeId, normalizeRepoRelPath } from '../core/knowledge/code-graph.js';

/**
 * Auth-Partitioned Unified Knowledge Graph & Obsidian Vault HTTP Routes (FEAT-116).
 *
 * Security & Architecture Invariants:
 * - Every route in all 3 tiers is gated by `isFeatureEnabled(cfg, 'knowledgeVault')` (403 FEATURE_DISABLED).
 * - Tier 1 (`/api/runner/knowledge/*`): Runner bearer token authenticated (enforced by `src/server.js`
 *   prefix check + feature flag). Handles leader lease, sync state, handoff export, note/code-graph
 *   ingestion, and `knowledge_pending_writes` draining.
 * - Tier 2 (`POST/PUT/DELETE /api/knowledge/notes*`, `POST /api/knowledge/vault/init`,
 *   `PUT /api/knowledge/vault/settings`): Operator-only web sessions (`requireOperatorSession`),
 *   explicitly returning HTTP 403 `FORBIDDEN_RUNNER_SCOPE` for runner bearer tokens / MCP clients
 *   so agents can never bypass `mode = 'note_update'` Approval Cards. Enforces RFC 9110 `If-Match`
 *   against `rev_sha` (`412 Precondition Failed` on stale/mismatched writes).
 * - Tier 3 (`GET /api/knowledge/*`): Read-only queries callable by both operator sessions and
 *   runner/MCP clients (FTS + k-hop + PPR query, single-note read, blast-radius impact,
 *   `[[`/`#` autocomplete, vault status).
 */

const MAX_INGEST_NOTES_PER_BATCH = 500;
const ITEM_ID_RE = /^(FEAT|BUG)-\d+$/i;

function formatEtag(revSha) {
  const clean = String(revSha || '').trim();
  return clean ? `"${clean}"` : '';
}

/**
 * Parse an RFC 9110 `If-Match` or `If-None-Match` header value.
 * Supports `*`, strong `"sha"`, weak `W/"sha"`, unquoted `sha`, and comma-separated lists.
 */
function parseEtagHeaderList(rawHeader) {
  if (rawHeader === undefined || rawHeader === null) return null;
  const raw = String(rawHeader).trim();
  if (!raw) return null;
  if (raw === '*') return { wildcard: true, tags: [] };

  const tags = [];
  for (const part of raw.split(',')) {
    let token = part.trim();
    if (!token) continue;
    if (token.startsWith('W/') || token.startsWith('w/')) {
      token = token.slice(2).trim();
    }
    if (token.startsWith('"') && token.endsWith('"') && token.length >= 2) {
      token = token.slice(1, -1);
    }
    if (token) tags.push(token);
  }
  return { wildcard: false, tags };
}

function evaluateIfMatch(rawHeader, currentRevSha, { exists = true } = {}) {
  const parsed = parseEtagHeaderList(rawHeader);
  if (!parsed) return { provided: false, matched: false };
  if (!exists) {
    // Per RFC 9110 Section 13.1.1, any If-Match (including `*`) fails with 412 when target does not exist
    return { provided: true, matched: false };
  }
  if (parsed.wildcard) return { provided: true, matched: true };
  const current = String(currentRevSha || '').trim();
  return {
    provided: true,
    matched: Boolean(current && parsed.tags.includes(current)),
  };
}

function enforceOperatorOnly(authState, res, { sendJson, message }) {
  if (authState?.isRunnerToken) {
    return requireOperatorSession(
      { ...authState, authEnabled: true },
      res,
      { sendJson, message }
    );
  }
  return requireOperatorSession(authState, res, { sendJson, message });
}

function clampInt(val, min, max, fallback) {
  if (val === null || val === undefined || String(val).trim() === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function extractNotePathFromRoute(pathname, prefix = '/api/knowledge/notes/') {
  if (!pathname.startsWith(prefix)) return '';
  const tail = pathname.slice(prefix.length);
  return tail ? tail.replace(/^\/+/, '') : '';
}

function sendPreconditionFailed(res, sendJson, { notePath, currentRevSha, message }) {
  const headers = currentRevSha ? { ETag: formatEtag(currentRevSha) } : {};
  sendJson(
    res,
    412,
    {
      error: message || `Precondition failed for "${notePath}": stale or missing If-Match ETag.`,
      code: 'PRECONDITION_FAILED',
      note_path: notePath,
      current_rev_sha: currentRevSha || '',
    },
    headers
  );
  return true;
}

export function createKnowledgeHandlers({
  store,
  hub = null,
  sendJson,
  readJsonBody,
  resolveConfig = null,
  getAuthState = null,
  auditLogger = console.log,
  nowFn = () => Date.now(),
}) {
  async function handleKnowledgeRoutes(req, res, { method, pathname, urlObj, cfg, authState }) {
    const isRunnerKnowledge =
      pathname === '/api/runner/knowledge' || pathname.startsWith('/api/runner/knowledge/');
    const isPublicKnowledge =
      pathname === '/api/knowledge' || pathname.startsWith('/api/knowledge/');

    if (!isRunnerKnowledge && !isPublicKnowledge) {
      return false;
    }

    const effectiveCfg = cfg ?? (typeof resolveConfig === 'function' ? resolveConfig() : {});
    const effectiveAuth =
      authState ??
      (typeof getAuthState === 'function'
        ? await getAuthState(req, effectiveCfg)
        : { username: 'user' });

    // Feature kill-switch across all 3 tiers
    if (!isFeatureEnabled(effectiveCfg, 'knowledgeVault')) {
      return sendFeatureDisabled(res, sendJson, 'knowledgeVault', {
        cfg: effectiveCfg,
        req,
        authState: effectiveAuth,
        pathname,
        ip: getClientIp(req, { trustProxy: effectiveCfg?.trustProxy }),
        logger: auditLogger,
        nowFn,
        message: 'Knowledge Vault is disabled by server security profile.',
      });
    }

    // =========================================================================
    // TIER 1: Runner-Authenticated Knowledge Sync & Ingestion (`/api/runner/knowledge/*`)
    // =========================================================================
    if (isRunnerKnowledge) {
      // POST /api/runner/knowledge/lease — acquire or renew leader lease
      if (method === 'POST' && pathname === '/api/runner/knowledge/lease') {
        const body = await readJsonBody(req);
        const runnerId = String(body.runnerId ?? body.runner_id ?? '').trim();
        const vaultId = String(body.vaultId ?? body.vault_id ?? 'default').trim() || 'default';
        const leaseTtlSeconds = clampInt(
          body.leaseTtlSeconds ?? body.lease_ttl_seconds,
          5,
          3600,
          90
        );
        if (!runnerId) {
          sendJson(res, 400, { error: 'runnerId is required.' });
          return true;
        }

        const settings =
          typeof store.getKnowledgeVaultSettings === 'function'
            ? await store.getKnowledgeVaultSettings()
            : {};

        // Enforce explicit vault_owner_runner_id leader pinning when configured
        if (settings.vaultOwnerRunnerId && settings.vaultOwnerRunnerId !== runnerId) {
          const state =
            typeof store.getKnowledgeSyncState === 'function'
              ? await store.getKnowledgeSyncState(vaultId)
              : null;
          sendJson(res, 200, {
            ok: true,
            acquired: false,
            reason: 'not_vault_owner',
            vaultOwnerRunnerId: settings.vaultOwnerRunnerId,
            state,
            settings,
          });
          return true;
        }

        const result = await store.acquireKnowledgeSyncLease({
          vaultId,
          runnerId,
          leaseTtlSeconds,
          now: new Date(nowFn()).toISOString(),
        });
        sendJson(res, 200, {
          ok: true,
          acquired: Boolean(result?.acquired),
          reason: result?.acquired ? 'acquired' : 'lease_held_by_other',
          state: result?.state || null,
          settings,
        });
        return true;
      }

      // POST /api/runner/knowledge/lease/release
      if (method === 'POST' && pathname === '/api/runner/knowledge/lease/release') {
        const body = await readJsonBody(req);
        const runnerId = String(body.runnerId ?? body.runner_id ?? '').trim();
        const vaultId = String(body.vaultId ?? body.vault_id ?? 'default').trim() || 'default';
        if (!runnerId) {
          sendJson(res, 400, { error: 'runnerId is required.' });
          return true;
        }
        const result = await store.releaseKnowledgeSyncLease({ vaultId, runnerId });
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }

      // GET /api/runner/knowledge/sync-state
      if (method === 'GET' && pathname === '/api/runner/knowledge/sync-state') {
        const vaultId = String(urlObj.searchParams.get('vaultId') || 'default').trim() || 'default';
        const [state, settings, stats] = await Promise.all([
          store.getKnowledgeSyncState(vaultId),
          typeof store.getKnowledgeVaultSettings === 'function'
            ? store.getKnowledgeVaultSettings()
            : Promise.resolve({}),
          typeof store.getKnowledgeStats === 'function'
            ? store.getKnowledgeStats()
            : Promise.resolve({}),
        ]);
        sendJson(res, 200, { ok: true, state, settings, stats });
        return true;
      }

      // POST /api/runner/knowledge/sync-state
      if (method === 'POST' && pathname === '/api/runner/knowledge/sync-state') {
        const body = await readJsonBody(req);
        const vaultId = String(body.vaultId ?? body.vault_id ?? 'default').trim() || 'default';
        const repoHeadShas =
          body.repoHeadShas ?? body.repo_head_shas ?? undefined;
        const agentRefresh = body.agentRefreshStatus ?? body.agent_refresh_status;
        const mergedShas =
          agentRefresh && typeof agentRefresh === 'object'
            ? { ...(repoHeadShas || {}), _agent_refresh: agentRefresh }
            : repoHeadShas;

        const state = await store.updateKnowledgeSyncState({
          vaultId,
          repoHeadShas: mergedShas,
          lastSyncStatus: body.lastSyncStatus ?? body.last_sync_status,
          lastError: body.lastError ?? body.last_error,
          lastSyncAt: body.lastSyncAt ?? body.last_sync_at ?? new Date(nowFn()).toISOString(),
        });
        hub?.emitGlobal('knowledge_updated', { reason: 'sync_state', vaultId });
        sendJson(res, 200, { ok: true, state });
        return true;
      }

      // GET /api/runner/knowledge/handoff-export — 1-way Postgres mirror data for `_handoff/`
      if (method === 'GET' && pathname === '/api/runner/knowledge/handoff-export') {
        const exportData =
          typeof store.getKnowledgeHandoffExport === 'function'
            ? await store.getKnowledgeHandoffExport()
            : { projects: [], items: [], plans: [] };
        sendJson(res, 200, { ok: true, ...exportData });
        return true;
      }

      // POST /api/runner/knowledge/ingest — batch note & graph ingestion + sync state update
      if (method === 'POST' && pathname === '/api/runner/knowledge/ingest') {
        let body;
        try {
          body = await readJsonBody(req, 4 * 1024 * 1024);
        } catch (err) {
          const isTooLarge = err?.status === 413 || /too large/i.test(String(err?.message || ''));
          sendJson(
            res,
            isTooLarge ? 413 : 400,
            {
              error: isTooLarge
                ? 'Knowledge ingest payload exceeds 4 MB limit.'
                : err?.message || 'Invalid JSON body.',
            },
            isTooLarge ? { Connection: 'close' } : {}
          );
          return true;
        }

        const notes = Array.isArray(body.notes) ? body.notes : [];
        if (notes.length > MAX_INGEST_NOTES_PER_BATCH) {
          sendJson(res, 400, {
            error: `notes batch exceeds maximum of ${MAX_INGEST_NOTES_PER_BATCH} entries.`,
          });
          return true;
        }

        let indexedCount = 0;
        let deletedCount = 0;
        const errors = [];

        for (const entry of notes) {
          if (!entry || typeof entry !== 'object') continue;
          const rawPath = entry.path ?? entry.note_path ?? entry.notePath ?? '';
          try {
            if (entry.deleted === true) {
              const del = await store.deleteKnowledgeNote(rawPath);
              if (del?.deleted) deletedCount += 1;
            } else {
              await store.indexKnowledgeNote({
                path: rawPath,
                content: entry.content ?? entry.body ?? '',
                project: entry.project || '',
                zone: entry.zone || '',
              });
              indexedCount += 1;
            }
          } catch (err) {
            errors.push({ path: String(rawPath), error: err?.message || String(err) });
          }
        }

        // Optional inline code-graph batch ingestion
        const codeGraphResults = [];
        const codeGraphs = Array.isArray(body.codeGraphs)
          ? body.codeGraphs
          : body.codeGraph && typeof body.codeGraph === 'object'
            ? [body.codeGraph]
            : [];
        for (const cg of codeGraphs) {
          if (!cg || typeof cg !== 'object' || !cg.project) continue;
          if (typeof store.ingestProjectCodeGraph === 'function') {
            const resCg = await store.ingestProjectCodeGraph({
              project: cg.project,
              nodes: Array.isArray(cg.nodes) ? cg.nodes : [],
              edges: Array.isArray(cg.edges) ? cg.edges : [],
              replaceProject: cg.replaceProject !== false,
            });
            codeGraphResults.push(resCg);
          }
        }

        const vaultId = String(body.vaultId ?? body.vault_id ?? 'default').trim() || 'default';
        let syncState = null;
        if (
          body.repoHeadShas !== undefined ||
          body.repo_head_shas !== undefined ||
          body.lastSyncStatus !== undefined ||
          body.last_sync_status !== undefined ||
          body.lastError !== undefined ||
          body.last_error !== undefined ||
          body.lastSyncAt !== undefined ||
          body.last_sync_at !== undefined ||
          body.agentRefreshStatus !== undefined
        ) {
          const rawShas = body.repoHeadShas ?? body.repo_head_shas;
          const agentRefresh = body.agentRefreshStatus ?? body.agent_refresh_status;
          const mergedShas =
            agentRefresh && typeof agentRefresh === 'object'
              ? { ...(rawShas || {}), _agent_refresh: agentRefresh }
              : rawShas;
          syncState = await store.updateKnowledgeSyncState({
            vaultId,
            repoHeadShas: mergedShas,
            lastSyncStatus: body.lastSyncStatus ?? body.last_sync_status,
            lastError: body.lastError ?? body.last_error,
            lastSyncAt: body.lastSyncAt ?? body.last_sync_at ?? new Date(nowFn()).toISOString(),
          });
        }

        if (indexedCount > 0 || deletedCount > 0 || codeGraphResults.length > 0) {
          hub?.emitGlobal('knowledge_updated', {
            reason: 'runner_ingest',
            indexedCount,
            deletedCount,
            codeGraphsCount: codeGraphResults.length,
          });
        }

        sendJson(res, 200, {
          ok: true,
          indexedCount,
          deletedCount,
          codeGraphResults,
          syncState,
          ...(errors.length > 0 ? { errors } : {}),
        });
        return true;
      }

      // POST /api/runner/knowledge/code-graph — ingest static code-symbol graph & join with qa_project_state
      if (method === 'POST' && pathname === '/api/runner/knowledge/code-graph') {
        let body;
        try {
          body = await readJsonBody(req, 4 * 1024 * 1024);
        } catch (err) {
          const isTooLarge = err?.status === 413 || /too large/i.test(String(err?.message || ''));
          sendJson(
            res,
            isTooLarge ? 413 : 400,
            {
              error: isTooLarge
                ? 'Code graph payload exceeds 4 MB limit.'
                : err?.message || 'Invalid JSON body.',
            },
            isTooLarge ? { Connection: 'close' } : {}
          );
          return true;
        }
        if (typeof store.ingestProjectCodeGraph !== 'function') {
          sendJson(res, 501, { error: 'Code graph ingestion is not supported by this store.' });
          return true;
        }
        const project = String(body.project || '').trim();
        if (!project) {
          sendJson(res, 400, { error: 'project is required.' });
          return true;
        }
        const result = await store.ingestProjectCodeGraph({
          project,
          nodes: Array.isArray(body.nodes) ? body.nodes : [],
          edges: Array.isArray(body.edges) ? body.edges : [],
          replaceProject: body.replaceProject !== false,
        });
        const headSha = String(body.headSha ?? body.head_sha ?? '').trim();
        if (headSha && typeof store.updateKnowledgeSyncState === 'function') {
          await store.updateKnowledgeSyncState({
            vaultId: String(body.vaultId || 'default'),
            repoHeadShas: { [project]: headSha },
          });
        }
        hub?.emitGlobal('knowledge_updated', {
          reason: 'code_graph',
          project,
          qaCoverageEdgeCount: result.qaCoverageEdgeCount,
        });
        sendJson(res, 200, { ok: true, ...result });
        return true;
      }

      // POST /api/runner/knowledge/pending-writes/claim
      if (method === 'POST' && pathname === '/api/runner/knowledge/pending-writes/claim') {
        const body = await readJsonBody(req);
        const runnerId = String(body.runnerId ?? body.runner_id ?? '').trim();
        if (!runnerId) {
          sendJson(res, 400, { error: 'runnerId is required.' });
          return true;
        }
        const limit = clampInt(body.limit, 1, 100, 20);
        const writes = await store.claimKnowledgePendingWrites({ runnerId, limit });
        sendJson(res, 200, { ok: true, writes });
        return true;
      }

      // POST /api/runner/knowledge/pending-writes/:id/complete
      const completeWriteMatch = pathname.match(
        /^\/api\/runner\/knowledge\/pending-writes\/([^/]+)\/complete$/
      );
      if (completeWriteMatch && method === 'POST') {
        const body = await readJsonBody(req);
        const write = await store.completeKnowledgePendingWrite(completeWriteMatch[1], {
          status: body.status || 'applied',
          error: body.error || '',
        });
        hub?.emitGlobal('knowledge_updated', {
          reason: 'pending_write_completed',
          writeId: write.id,
          notePath: write.note_path,
          status: write.status,
        });
        sendJson(res, 200, { ok: true, write });
        return true;
      }

      return false;
    }

    // =========================================================================
    // TIER 2: Operator-Only Human Note Mutations & Vault Init (HTTP 403 for runner tokens)
    // =========================================================================

    // POST /api/knowledge/vault/init — 1-click Vault Init (operator-only)
    if (method === 'POST' && pathname === '/api/knowledge/vault/init') {
      if (
        !enforceOperatorOnly(effectiveAuth, res, {
          sendJson,
          message: 'Vault initialization requires an operator web session. Runner tokens are forbidden.',
        })
      ) {
        return true;
      }
      const body = await readJsonBody(req);
      const nowIso = new Date(nowFn()).toISOString();
      const settingsPatch = {
        vaultId: String(body.vaultId ?? body.vault_id ?? 'default').trim() || 'default',
        ...(body.vaultOwnerRunnerId !== undefined || body.vault_owner_runner_id !== undefined
          ? { vaultOwnerRunnerId: body.vaultOwnerRunnerId ?? body.vault_owner_runner_id }
          : {}),
        ...(body.vaultRepoUrl !== undefined || body.vault_repo_url !== undefined
          ? { vaultRepoUrl: body.vaultRepoUrl ?? body.vault_repo_url }
          : {}),
        ...(body.vaultLocalPath !== undefined || body.vault_local_path !== undefined
          ? { vaultLocalPath: body.vaultLocalPath ?? body.vault_local_path }
          : {}),
        ...(body.secretPolicy !== undefined || body.secret_policy !== undefined
          ? { secretPolicy: body.secretPolicy ?? body.secret_policy }
          : {}),
        ...(body.includeKanban !== undefined || body.include_kanban !== undefined
          ? { includeKanban: Boolean(body.includeKanban ?? body.include_kanban) }
          : {}),
        initialized: true,
        initializedAt: nowIso,
        initializedBy: effectiveAuth.username || 'admin',
      };

      const settings =
        typeof store.saveKnowledgeVaultSettings === 'function'
          ? await store.saveKnowledgeVaultSettings(settingsPatch)
          : settingsPatch;

      // Seed starter index notes idempotently (unless seedStarterNotes: false)
      const seededNotes = [];
      if (body.seedStarterNotes !== false) {
        const starterSpecs = [
          {
            path: '_shared/INDEX.md',
            content: [
              '---',
              'title: "Workspace Knowledge Index"',
              'tags: [index, workspace]',
              '---',
              '# Workspace Knowledge Index',
              '',
              'Unified Obsidian Knowledge Vault synced by Handoff.',
              '',
            ].join('\n'),
          },
        ];
        if (typeof store.getProjects === 'function') {
          const projects = await store.getProjects();
          for (const proj of projects || []) {
            if (!proj?.slug || proj.slug === 'general') continue;
            starterSpecs.push({
              path: `projects/${proj.slug}/README.md`,
              content: [
                '---',
                `title: "${String(proj.name || proj.slug).replace(/"/g, '\\"')} Knowledge"`,
                `project: "${proj.slug}"`,
                'tags: [project-index]',
                '---',
                `# ${proj.name || proj.slug}`,
                '',
                `Linked to [[_shared/INDEX]].`,
                '',
              ].join('\n'),
            });
          }
        }

        for (const spec of starterSpecs) {
          const existing = await store.getKnowledgeNote(spec.path);
          if (existing) continue;
          const indexed = await store.indexKnowledgeNote({
            path: spec.path,
            content: spec.content,
          });
          await store.enqueueKnowledgePendingWrite({
            notePath: indexed.note.path,
            operation: 'upsert',
            content: spec.content,
            expectedRevSha: '',
            newRevSha: indexed.note.rev_sha,
          });
          seededNotes.push(indexed.note.path);
        }
      }

      const syncState = await store.updateKnowledgeSyncState({
        vaultId: settings.vaultId || 'default',
        lastSyncStatus: 'initialized',
        lastError: '',
      });

      hub?.emitGlobal('knowledge_updated', {
        reason: 'vault_init',
        vaultId: settings.vaultId || 'default',
        seededCount: seededNotes.length,
      });

      sendJson(res, 201, {
        ok: true,
        settings,
        syncState,
        seededNotes,
      });
      return true;
    }

    // PUT /api/knowledge/vault/settings — update vault settings (operator-only)
    if ((method === 'PUT' || method === 'PATCH') && pathname === '/api/knowledge/vault/settings') {
      if (
        !enforceOperatorOnly(effectiveAuth, res, {
          sendJson,
          message: 'Updating vault settings requires an operator web session. Runner tokens are forbidden.',
        })
      ) {
        return true;
      }
      const body = await readJsonBody(req);
      const settings = await store.saveKnowledgeVaultSettings(body);
      hub?.emitGlobal('knowledge_updated', { reason: 'vault_settings_updated' });
      sendJson(res, 200, { ok: true, settings });
      return true;
    }

    // POST /api/knowledge/notes — create a human note (operator-only + optional If-None-Match/If-Match)
    if (method === 'POST' && (pathname === '/api/knowledge/notes' || pathname.startsWith('/api/knowledge/notes/'))) {
      if (
        !enforceOperatorOnly(effectiveAuth, res, {
          sendJson,
          message: 'Creating human knowledge notes requires an operator web session. Use mode="note_update" proposals from agents.',
        })
      ) {
        return true;
      }
      const body = await readJsonBody(req);
      const routePath = extractNotePathFromRoute(pathname);
      const rawPath = routePath || body.path || body.note_path || body.notePath || '';
      const notePath = normalizeVaultPath(rawPath, { strict: true });
      const { zone } = inferVaultZoneAndProject(notePath);
      if (zone === 'handoff') {
        sendJson(res, 403, {
          error: `Cannot mutate read-only "_handoff/" projection "${notePath}".`,
          code: 'READ_ONLY_ZONE',
        });
        return true;
      }

      const content = body.content !== undefined ? body.content : body.body;
      if (typeof content !== 'string') {
        sendJson(res, 400, { error: 'Note "content" (string) is required.' });
        return true;
      }

      const existing = await store.getKnowledgeNote(notePath);
      const ifNoneMatch = parseEtagHeaderList(req.headers?.['if-none-match']);
      const ifMatchHeader = req.headers?.['if-match'];

      if (ifNoneMatch && existing && (ifNoneMatch.wildcard || ifNoneMatch.tags.includes(existing.rev_sha))) {
        return sendPreconditionFailed(res, sendJson, {
          notePath,
          currentRevSha: existing.rev_sha,
          message: `Note "${notePath}" already exists (If-None-Match failed).`,
        });
      }

      if (ifMatchHeader !== undefined) {
        const check = evaluateIfMatch(ifMatchHeader, existing?.rev_sha || '', {
          exists: Boolean(existing),
        });
        if (!check.matched) {
          return sendPreconditionFailed(res, sendJson, {
            notePath,
            currentRevSha: existing?.rev_sha || '',
            message: `If-Match precondition failed for "${notePath}".`,
          });
        }
      } else if (existing) {
        sendJson(
          res,
          409,
          {
            error: `Note "${notePath}" already exists. Use PUT with If-Match: "${existing.rev_sha}" to update.`,
            code: 'NOTE_ALREADY_EXISTS',
            note_path: notePath,
            current_rev_sha: existing.rev_sha,
          },
          { ETag: formatEtag(existing.rev_sha) }
        );
        return true;
      }

      const indexed = await store.indexKnowledgeNote({
        path: notePath,
        content,
        project: body.project || '',
        zone: body.zone || '',
      });
      const pendingWrite = await store.enqueueKnowledgePendingWrite({
        notePath: indexed.note.path,
        operation: 'upsert',
        content,
        expectedRevSha: existing?.rev_sha || '',
        newRevSha: indexed.note.rev_sha,
      });

      hub?.emitGlobal('knowledge_updated', {
        reason: existing ? 'note_updated' : 'note_created',
        path: indexed.note.path,
        rev_sha: indexed.note.rev_sha,
      });

      sendJson(
        res,
        existing ? 200 : 201,
        {
          ok: true,
          note: indexed.note,
          node: indexed.node,
          edges: indexed.edges,
          pendingWrite,
        },
        { ETag: formatEtag(indexed.note.rev_sha) }
      );
      return true;
    }

    // PUT /api/knowledge/notes[/:path*] — update (or create) human note (operator-only + RFC 9110 If-Match/412)
    if (method === 'PUT' && (pathname === '/api/knowledge/notes' || pathname.startsWith('/api/knowledge/notes/'))) {
      if (
        !enforceOperatorOnly(effectiveAuth, res, {
          sendJson,
          message: 'Updating human knowledge notes requires an operator web session. Use mode="note_update" proposals from agents.',
        })
      ) {
        return true;
      }
      const body = await readJsonBody(req);
      const routePath = extractNotePathFromRoute(pathname);
      const rawPath =
        routePath || urlObj.searchParams.get('path') || body.path || body.note_path || body.notePath || '';
      const notePath = normalizeVaultPath(rawPath, { strict: true });
      const { zone } = inferVaultZoneAndProject(notePath);
      if (zone === 'handoff') {
        sendJson(res, 403, {
          error: `Cannot mutate read-only "_handoff/" projection "${notePath}".`,
          code: 'READ_ONLY_ZONE',
        });
        return true;
      }

      const content = body.content !== undefined ? body.content : body.body;
      if (typeof content !== 'string') {
        sendJson(res, 400, { error: 'Note "content" (string) is required.' });
        return true;
      }

      const existing = await store.getKnowledgeNote(notePath);
      const ifMatchHeader = req.headers?.['if-match'];

      if (existing) {
        const ifMatchCheck = evaluateIfMatch(ifMatchHeader, existing.rev_sha, { exists: true });
        if (!ifMatchCheck.provided) {
          // Strict RFC 9110 optimistic concurrency: require If-Match (or explicit expected_rev_sha fallback)
          const bodyExpected = String(body.expected_rev_sha ?? body.expectedRevSha ?? '').trim();
          if (!bodyExpected || bodyExpected !== existing.rev_sha) {
            return sendPreconditionFailed(res, sendJson, {
              notePath,
              currentRevSha: existing.rev_sha,
              message: `If-Match header matching rev_sha "${existing.rev_sha}" is required to update "${notePath}".`,
            });
          }
        } else if (!ifMatchCheck.matched) {
          return sendPreconditionFailed(res, sendJson, {
            notePath,
            currentRevSha: existing.rev_sha,
            message: `Stale write rejected for "${notePath}": If-Match does not match current rev_sha.`,
          });
        }
      } else if (ifMatchHeader !== undefined) {
        return sendPreconditionFailed(res, sendJson, {
          notePath,
          currentRevSha: '',
          message: `If-Match precondition failed: note "${notePath}" does not exist.`,
        });
      }

      const indexed = await store.indexKnowledgeNote({
        path: notePath,
        content,
        project: body.project || '',
        zone: body.zone || '',
      });
      const pendingWrite = await store.enqueueKnowledgePendingWrite({
        notePath: indexed.note.path,
        operation: 'upsert',
        content,
        expectedRevSha: existing?.rev_sha || '',
        newRevSha: indexed.note.rev_sha,
      });

      hub?.emitGlobal('knowledge_updated', {
        reason: existing ? 'note_updated' : 'note_created',
        path: indexed.note.path,
        rev_sha: indexed.note.rev_sha,
      });

      sendJson(
        res,
        existing ? 200 : 201,
        {
          ok: true,
          note: indexed.note,
          node: indexed.node,
          edges: indexed.edges,
          pendingWrite,
        },
        { ETag: formatEtag(indexed.note.rev_sha) }
      );
      return true;
    }

    // DELETE /api/knowledge/notes[/:path*] — delete human note (operator-only + RFC 9110 If-Match/412)
    if (method === 'DELETE' && (pathname === '/api/knowledge/notes' || pathname.startsWith('/api/knowledge/notes/'))) {
      if (
        !enforceOperatorOnly(effectiveAuth, res, {
          sendJson,
          message: 'Deleting human knowledge notes requires an operator web session. Runner tokens are forbidden.',
        })
      ) {
        return true;
      }
      const routePath = extractNotePathFromRoute(pathname);
      let bodyPath = '';
      let bodyExpectedSha = '';
      if (!routePath) {
        try {
          const body = await readJsonBody(req);
          bodyPath = body.path || body.note_path || body.notePath || '';
          bodyExpectedSha = String(body.expected_rev_sha ?? body.expectedRevSha ?? '').trim();
        } catch {
          // Allow empty body on DELETE
        }
      }
      const rawPath = routePath || urlObj.searchParams.get('path') || bodyPath;
      const notePath = normalizeVaultPath(rawPath, { strict: true });
      const { zone } = inferVaultZoneAndProject(notePath);
      if (zone === 'handoff') {
        sendJson(res, 403, {
          error: `Cannot delete read-only "_handoff/" projection "${notePath}".`,
          code: 'READ_ONLY_ZONE',
        });
        return true;
      }

      const existing = await store.getKnowledgeNote(notePath);
      if (!existing) {
        sendJson(res, 404, { error: `Knowledge note "${notePath}" not found.` });
        return true;
      }

      const ifMatchHeader = req.headers?.['if-match'];
      const ifMatchCheck = evaluateIfMatch(ifMatchHeader, existing.rev_sha, { exists: true });
      if (!ifMatchCheck.provided) {
        if (!bodyExpectedSha || bodyExpectedSha !== existing.rev_sha) {
          return sendPreconditionFailed(res, sendJson, {
            notePath,
            currentRevSha: existing.rev_sha,
            message: `If-Match header matching rev_sha "${existing.rev_sha}" is required to delete "${notePath}".`,
          });
        }
      } else if (!ifMatchCheck.matched) {
        return sendPreconditionFailed(res, sendJson, {
          notePath,
          currentRevSha: existing.rev_sha,
          message: `Stale delete rejected for "${notePath}": If-Match does not match current rev_sha.`,
        });
      }

      await store.deleteKnowledgeNote(notePath);
      const pendingWrite = await store.enqueueKnowledgePendingWrite({
        notePath,
        operation: 'delete',
        content: '',
        expectedRevSha: existing.rev_sha,
        newRevSha: '',
      });

      hub?.emitGlobal('knowledge_updated', {
        reason: 'note_deleted',
        path: notePath,
      });

      sendJson(res, 200, {
        ok: true,
        deleted: true,
        path: notePath,
        pendingWrite,
      });
      return true;
    }

    // =========================================================================
    // TIER 3: Read-Only Queries (`GET /api/knowledge/*`) — Operator & Runner/MCP
    // =========================================================================

    if (method !== 'GET') {
      return false;
    }

    // GET /api/knowledge/vault/status or /api/knowledge/status
    if (pathname === '/api/knowledge/vault/status' || pathname === '/api/knowledge/status') {
      const vaultId = String(urlObj.searchParams.get('vaultId') || 'default').trim() || 'default';
      const [syncState, settings, stats] = await Promise.all([
        store.getKnowledgeSyncState(vaultId),
        typeof store.getKnowledgeVaultSettings === 'function'
          ? store.getKnowledgeVaultSettings()
          : Promise.resolve({}),
        typeof store.getKnowledgeStats === 'function'
          ? store.getKnowledgeStats()
          : Promise.resolve({}),
      ]);
      sendJson(res, 200, { ok: true, settings, syncState, stats });
      return true;
    }

    // GET /api/knowledge/query — FTS + bounded k-hop + weighted PPR + packed context budget
    if (pathname === '/api/knowledge/query') {
      const q = String(urlObj.searchParams.get('q') || '').trim();
      const project = String(urlObj.searchParams.get('project') || '').trim();
      const kind = String(urlObj.searchParams.get('kind') || '').trim().toLowerCase();
      const maxDepth = clampInt(urlObj.searchParams.get('maxDepth'), 0, MAX_K_HOP_DEPTH, 2);
      const maxNodes = clampInt(urlObj.searchParams.get('maxNodes'), 1, MAX_SUBGRAPH_NODES, 200);
      const maxEdges = clampInt(urlObj.searchParams.get('maxEdges'), 0, MAX_SUBGRAPH_EDGES, 1000);
      const limit = clampInt(urlObj.searchParams.get('limit'), 1, 100, 20);
      const maxBytes = clampInt(
        urlObj.searchParams.get('maxBytes'),
        256,
        8192,
        DEFAULT_CONTEXT_BUDGET_BYTES
      );
      const alpha = Number(urlObj.searchParams.get('alpha') || DEFAULT_PPR_ALPHA);
      const iterations = clampInt(
        urlObj.searchParams.get('iterations'),
        1,
        50,
        DEFAULT_PPR_ITERATIONS
      );

      const explicitSeedIds = String(urlObj.searchParams.get('seedIds') || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

      const ftsHits =
        q || explicitSeedIds.length === 0
          ? await store.searchGraphNodes({
              query: q,
              project,
              kind,
              limit: q ? Math.min(limit, 25) : Math.min(limit, 100),
            })
          : [];

      const seedWeights = new Map();
      for (const sid of explicitSeedIds) {
        seedWeights.set(sid, (seedWeights.get(sid) || 0) + 1.5);
      }
      for (const hit of ftsHits) {
        const w = Math.max(0.25, Number(hit.rank || 0) + 0.5);
        seedWeights.set(hit.id, (seedWeights.get(hit.id) || 0) + w);
      }

      const seedIds = Array.from(seedWeights.keys());
      if (seedIds.length === 0) {
        sendJson(res, 200, {
          ok: true,
          query: q,
          seeds: [],
          ranked: [],
          nodes: [],
          edges: [],
          truncated: false,
          context: { text: '', byteLength: 0, maxBytes, included: [], omittedCount: 0 },
          stats: { iterationsRun: 0, elapsedMs: 0, nodeCount: 0, edgeCount: 0 },
        });
        return true;
      }

      const neighborhood = await store.getGraphNeighborhood({
        seedIds,
        maxDepth,
        maxNodes,
        maxEdges,
        undirected: true,
      });

      const ppr = runPersonalizedPageRank({
        nodes: neighborhood.nodes,
        edges: neighborhood.edges,
        seeds: seedWeights,
        alpha,
        iterations,
        maxDepth,
        maxNodes,
        maxEdges,
        bounded: true,
        undirected: true,
      });

      const nodeById = new Map(neighborhood.nodes.map((n) => [n.id, n]));
      const ranked = ppr.scores.slice(0, limit).map((s) => {
        const node = nodeById.get(s.id) || null;
        return {
          ...s,
          kind: node?.kind || 'unresolved',
          project: node?.project || '',
          title: node?.title || s.id,
          path: node?.path || '',
          body_excerpt: node?.body_excerpt || '',
          metadata: node?.metadata || {},
        };
      });

      // Batch-fetch note bodies for top ranked note nodes (zero N+1)
      const notePaths = ranked
        .filter((r) => r.kind === 'note' && r.path)
        .map((r) => r.path);
      const fetchedNotes =
        notePaths.length > 0 && typeof store.getKnowledgeNotesByPaths === 'function'
          ? await store.getKnowledgeNotesByPaths(notePaths)
          : [];
      const notesById = new Map();
      for (const n of fetchedNotes) {
        notesById.set(`note:${n.path}`, n);
      }
      for (const r of ranked) {
        if (!notesById.has(r.id) && r.body_excerpt) {
          notesById.set(r.id, {
            title: r.title,
            path: r.path,
            body_excerpt: r.body_excerpt,
          });
        }
      }

      const context = packContextBudget({
        rankedNodes: ranked,
        notesById,
        maxBytes,
      });

      sendJson(res, 200, {
        ok: true,
        query: q,
        seeds: seedIds,
        ranked,
        nodes: neighborhood.nodes,
        edges: neighborhood.edges,
        truncated: Boolean(neighborhood.truncated || ppr.truncated),
        context,
        stats: {
          iterationsRun: ppr.iterationsRun,
          elapsedMs: ppr.elapsedMs,
          nodeCount: ppr.nodeCount,
          edgeCount: ppr.edgeCount,
        },
      });
      return true;
    }

    // GET /api/knowledge/impact — blast-radius impact traversal across code/notes/items/QA coverage
    if (pathname === '/api/knowledge/impact') {
      const rawTarget = String(
        urlObj.searchParams.get('target') ||
          urlObj.searchParams.get('path') ||
          urlObj.searchParams.get('id') ||
          ''
      ).trim();
      const project = String(urlObj.searchParams.get('project') || '').trim();
      const maxDepth = clampInt(urlObj.searchParams.get('maxDepth'), 1, MAX_K_HOP_DEPTH, 2);
      const maxNodes = clampInt(urlObj.searchParams.get('maxNodes'), 1, MAX_SUBGRAPH_NODES, 250);
      const maxEdges = clampInt(urlObj.searchParams.get('maxEdges'), 0, MAX_SUBGRAPH_EDGES, 1000);

      if (!rawTarget) {
        sendJson(res, 400, { error: 'Query parameter "target" is required.' });
        return true;
      }

      const candidateIds = new Set();
      if (/^(note|item|tag|code|qa|project|unresolved):/.test(rawTarget)) {
        candidateIds.add(rawTarget);
      } else if (ITEM_ID_RE.test(rawTarget)) {
        candidateIds.add(`item:${rawTarget.toUpperCase()}`);
      } else {
        const cleanRel = normalizeRepoRelPath(rawTarget);
        if (cleanRel) {
          if (project) candidateIds.add(makeCodeFileNodeId(project, cleanRel));
          candidateIds.add(makeCodeFileNodeId('', cleanRel));
          candidateIds.add(`note:${cleanRel}`);
        }
      }

      // Resolve existing seed nodes from candidate IDs or fallback path match
      const seedIds = [];
      for (const cid of candidateIds) {
        const node =
          typeof store.getGraphNode === 'function' ? await store.getGraphNode(cid) : null;
        if (node) seedIds.push(node.id);
      }
      if (seedIds.length === 0 && typeof store.listGraphNodes === 'function') {
        const matches = await store.listGraphNodes({
          project,
          prefix: rawTarget,
          limit: 10,
        });
        const exact = matches.filter(
          (n) => n.path === rawTarget || n.id === rawTarget || n.title === rawTarget
        );
        for (const n of exact.length > 0 ? exact : matches.slice(0, 3)) {
          seedIds.push(n.id);
        }
      }

      if (seedIds.length === 0) {
        sendJson(res, 404, {
          error: `No graph node found matching impact target "${rawTarget}".`,
          target: rawTarget,
        });
        return true;
      }

      const neighborhood = await store.getGraphNeighborhood({
        seedIds,
        maxDepth,
        maxNodes,
        maxEdges,
        undirected: true,
      });

      const ppr = runPersonalizedPageRank({
        nodes: neighborhood.nodes,
        edges: neighborhood.edges,
        seeds: seedIds,
        maxDepth,
        maxNodes,
        maxEdges,
        bounded: true,
        undirected: true,
      });

      const scoreMap = ppr.scoreMap;
      const seedSet = new Set(seedIds);
      const impacted = {
        notes: [],
        code: [],
        symbols: [],
        qaCoverage: [],
        items: [],
        tags: [],
        other: [],
      };

      for (const node of neighborhood.nodes) {
        if (seedSet.has(node.id)) continue;
        const enriched = {
          ...node,
          score: Number(scoreMap.get(node.id) || 0),
        };
        const nodeType = node.metadata?.nodeType || '';
        if (node.kind === 'note') {
          impacted.notes.push(enriched);
        } else if (node.kind === 'item') {
          impacted.items.push(enriched);
        } else if (node.kind === 'tag') {
          impacted.tags.push(enriched);
        } else if (node.kind === 'code' && (nodeType === 'qa_module' || nodeType === 'qa_feature')) {
          impacted.qaCoverage.push(enriched);
        } else if (node.kind === 'code' && nodeType === 'symbol') {
          impacted.symbols.push(enriched);
        } else if (node.kind === 'code') {
          impacted.code.push(enriched);
        } else {
          impacted.other.push(enriched);
        }
      }

      const sortDesc = (a, b) => b.score - a.score || a.id.localeCompare(b.id);
      for (const bucket of Object.values(impacted)) {
        bucket.sort(sortDesc);
      }

      sendJson(res, 200, {
        ok: true,
        target: rawTarget,
        seedIds,
        summary: {
          totalImpacted: neighborhood.nodes.length - seedIds.length,
          notes: impacted.notes.length,
          code: impacted.code.length,
          symbols: impacted.symbols.length,
          qaCoverage: impacted.qaCoverage.length,
          items: impacted.items.length,
        },
        impacted,
        edges: neighborhood.edges,
        truncated: Boolean(neighborhood.truncated),
      });
      return true;
    }

    // GET /api/knowledge/autocomplete — lookup for `[[` wikilinks, `#` tags, items, code files
    if (pathname === '/api/knowledge/autocomplete') {
      const type = String(urlObj.searchParams.get('type') || 'all').trim().toLowerCase();
      const q = String(urlObj.searchParams.get('q') || '').trim().replace(/^[#[]+/, '');
      const project = String(urlObj.searchParams.get('project') || '').trim();
      const limit = clampInt(urlObj.searchParams.get('limit'), 1, 50, 20);

      let kindFilter = '';
      if (type === 'wikilink' || type === 'note') kindFilter = 'note';
      else if (type === 'tag') kindFilter = 'tag';
      else if (type === 'item') kindFilter = 'item';
      else if (type === 'code') kindFilter = 'code';

      const nodes =
        typeof store.listGraphNodes === 'function'
          ? await store.listGraphNodes({
              project: kindFilter === 'tag' ? '' : project,
              kind: kindFilter,
              prefix: q,
              limit,
            })
          : [];

      const suggestions = nodes.map((n) => {
        let insertText = n.title || n.path || n.id;
        if (n.kind === 'note') {
          insertText = `[[${n.path.replace(/\.md$/i, '')}]]`;
        } else if (n.kind === 'tag') {
          const cleanTag = String(n.title || n.id.replace(/^tag:/, '')).replace(/^#/, '');
          insertText = `#${cleanTag}`;
        } else if (n.kind === 'item') {
          insertText = n.title || n.id.replace(/^item:/, '');
        }
        return {
          id: n.id,
          kind: n.kind,
          project: n.project,
          title: n.title,
          path: n.path,
          label: n.kind === 'tag' ? insertText : n.title || n.path || n.id,
          insertText,
        };
      });

      sendJson(res, 200, { ok: true, type, query: q, suggestions });
      return true;
    }

    // GET /api/knowledge/notes — list notes
    if (pathname === '/api/knowledge/notes') {
      const project = String(urlObj.searchParams.get('project') || '').trim();
      const zone = String(urlObj.searchParams.get('zone') || '').trim().toLowerCase();
      const limit = clampInt(urlObj.searchParams.get('limit'), 1, 500, 100);
      const offset = clampInt(urlObj.searchParams.get('offset'), 0, 100000, 0);
      const notes = await store.listKnowledgeNotes({ project, zone, limit, offset });
      sendJson(res, 200, { ok: true, notes, count: notes.length });
      return true;
    }

    // GET /api/knowledge/note?path=... OR GET /api/knowledge/notes/:path* — single note read + ETag + links
    if (pathname === '/api/knowledge/note' || pathname.startsWith('/api/knowledge/notes/')) {
      const routePath = extractNotePathFromRoute(pathname);
      const rawPath = routePath || urlObj.searchParams.get('path') || '';
      const notePath = normalizeVaultPath(rawPath, { strict: true });
      const note = await store.getKnowledgeNote(notePath);
      if (!note) {
        sendJson(res, 404, { error: `Knowledge note "${notePath}" not found.` });
        return true;
      }

      const nodeId = `note:${note.path}`;
      const [node, links] = await Promise.all([
        typeof store.getGraphNode === 'function' ? store.getGraphNode(nodeId) : Promise.resolve(null),
        typeof store.listGraphEdgesForNode === 'function'
          ? store.listGraphEdgesForNode(nodeId)
          : Promise.resolve({ inbound: [], outbound: [] }),
      ]);

      const headers = note.rev_sha ? { ETag: formatEtag(note.rev_sha) } : {};
      sendJson(
        res,
        200,
        {
          ok: true,
          note,
          node,
          inboundEdges: links.inbound || [],
          outboundEdges: links.outbound || [],
        },
        headers
      );
      return true;
    }

    return false;
  }

  return { handleKnowledgeRoutes };
}

import crypto from 'node:crypto';
import { withTransaction } from '../db/pool.js';
import {
  VALID_TYPES,
  ITEM_AGENT_TYPE,
  ITEM_QA_AGENT_TYPE,
  VALID_STATUSES,
  VALID_PRIORITIES,
  VALID_DISPATCH_ACTIONS,
  DEFAULT_DELIVERY_POLICY,
  normalizeDeliveryPolicy,
  normalizeBatchItems,
  isSystemChannelItem,
  getAgentItemId,
  getQaAgentItemId,
  slugify,
  diffItems,
} from './markdown.js';
import { DEFAULT_HARNESS_ID, normalizeHarnessId } from './harnesses/base.js';
import {
  DEFAULT_PIPELINE_PROFILE,
  normalizePipelineProfile,
  validatePipelineProfileCandidates,
  normalizeOrchestrationConfig,
} from './orchestrator.js';
import { buildCreateTicketsFromPlanPrompt } from './project-agent.js';
import { normalizeChangeMap } from './git-delivery.js';
import {
  stripReservedProposalKeys,
  validateClarifyAnswers,
  formatClarifyFollowUpMessage,
} from './clarify-contract.js';
import { truncateBusAnswer, MAX_BUS_ANSWER_CHARS } from './agent-bus.js';
import { aggregateUsageSessions } from './quota.js';
import {
  RUNNER_CONTROL_SETTING_KEY,
  normalizeRunnerControlState,
  createRestartCommand,
  getActivePendingCommand,
  reconcileRunnerHeartbeatControl,
  getRunnerRestartView,
} from './runner-control.js';
import {
  cleanModelId,
  cleanReasoningEffort,
  normalizeModelSettings,
  applyModelSettingsUpdate,
  resolveEffectiveModel,
  resolveEffectiveEffort,
  resolveOrchestratorSubagentModels,
} from './model-policy.js';
import {
  WORKTREE_SETTINGS_KEY,
  normalizeWorktreeSettings,
  mergeWorktreeSettings,
  normalizeBranchKey,
  evaluateClaimCandidate,
  buildActiveSiblingsSnapshot,
} from './worktree-policy.js';
import {
  dbGetQaProjectBaselines,
  dbUpsertQaProjectSnapshots,
  dbGetQaProjectState,
  dbListQaOverview,
  dbRecordQaRunFromSession,
  dbListQaRuns,
  dbListQaFindings,
  dbTriageQaFinding,
  dbListQaTreeComments,
  dbCreateQaTreeComment,
  dbDeleteQaTreeComment,
  dbApplyQaTreeChange,
  dbPromoteCommentsOnProposalApproved,
  dbRevertCommentsOnProposalRejected,
  dbTransitionCommentsOnItemStatus,
  dbRevertCommentsBeforeItemDelete,
} from './qa/qa-db-store.js';
import {
  dbUpsertKnowledgeNote,
  dbGetKnowledgeNote,
  dbListKnowledgeNotes,
  dbDeleteKnowledgeNote,
  dbUpsertGraphNode,
  dbReplaceGraphEdgesForSource,
  dbIndexKnowledgeNote,
  dbSearchGraphNodes,
  dbGetGraphNeighborhood,
  dbGetKnowledgeSyncState,
  dbAcquireKnowledgeSyncLease,
  dbReleaseKnowledgeSyncLease,
  dbUpdateKnowledgeSyncState,
  dbEnqueueKnowledgePendingWrite,
  dbListKnowledgePendingWrites,
  dbClaimKnowledgePendingWrites,
  dbCompleteKnowledgePendingWrite,
  dbApproveNoteUpdateProposal,
  KNOWLEDGE_VAULT_SETTINGS_KEY,
  normalizeKnowledgeVaultSettings,
  dbGetKnowledgeNotesByPaths,
  dbGetGraphNode,
  dbListGraphNodes,
  dbListGraphEdgesForNode,
  dbIngestProjectCodeGraph,
  dbGetKnowledgeHandoffExport,
  dbGetKnowledgeStats,
} from './knowledge/knowledge-db-store.js';
import {
  inferVaultZoneAndProject,
  normalizeVaultPath,
} from './knowledge/markdown-graph.js';

export const VALID_PROPOSAL_MODES = [
  'create',
  'update',
  'plan',
  'approval',
  'merge',
  'dispatch',
  'note_update',
];
export const CLOSED_ITEM_STATUSES = ['done', 'wont_fix'];
export const AUTO_SUPERSEDE_PROPOSAL_MODES = ['plan', 'approval'];
export const AUTO_SUPERSEDE_DISPATCH_ACTIONS = ['work', 'orchestrate', 'merge', 'message'];
const VALID_DISPATCH_POLICIES = ['approval', 'direct'];
const VALID_SENDER_TYPES = ['user', 'agent', 'subagent', 'system'];
const VALID_PROVISION_ACTIONS = ['create', 'clone', 'map'];
const VALID_PROVISION_STATUSES = ['queued', 'running', 'completed', 'failed'];
const VALID_GITHUB_VISIBILITIES = ['none', 'private', 'public', 'internal'];
const VALID_SESSION_STATUSES = [
  'queued',
  'running',
  'waiting_approval',
  'completed',
  'failed',
  'cancelled',
];

function createInvalidPipelineProfileError(message) {
  const err = new Error(message || 'Invalid pipelineProfile.');
  err.status = 400;
  err.code = 'INVALID_PIPELINE_PROFILE';
  return err;
}

function normalizeLabels(labels) {
  if (Array.isArray(labels)) {
    return labels.map((l) => String(l).trim()).filter(Boolean);
  }
  if (typeof labels === 'string') {
    return labels
      .split(',')
      .map((l) => l.trim())
      .filter(Boolean);
  }
  return [];
}

function mapProjectProvisionRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    project: row.project_slug,
    project_slug: row.project_slug,
    runner_id: row.runner_id || null,
    target_runner_id: row.target_runner_id || '',
    action: row.action || 'create',
    status: row.status || 'queued',
    github_visibility: row.github_visibility || 'none',
    repo_url: row.repo_url || '',
    local_path: row.local_path || '',
    default_branch: row.default_branch || 'main',
    options: row.options || {},
    result_repo_url: row.result_repo_url || '',
    result_path: row.result_path || '',
    log: row.log || '',
    error: row.error || '',
    requested_by: row.requested_by || 'user',
    started_at: row.started_at instanceof Date ? row.started_at.toISOString() : row.started_at || null,
    finished_at: row.finished_at instanceof Date ? row.finished_at.toISOString() : row.finished_at || null,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

function mapProjectRow(row) {
  if (!row) return null;
  return {
    slug: row.slug,
    name: row.name,
    description: row.description || '',
    repo: row.repo || '',
    default_branch: row.default_branch || 'main',
    color: row.color || '#6366f1',
    default_harness: row.default_harness || '',
    default_model: row.default_model || '',
    preferred_runner_id: row.preferred_runner_id || '',
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    latest_provision: row.latest_provision_id
      ? {
          id: row.latest_provision_id,
          runner_id: row.latest_provision_runner_id || null,
          action: row.latest_provision_action || 'create',
          status: row.latest_provision_status || 'queued',
          github_visibility: row.latest_provision_github_visibility || 'none',
          result_path: row.latest_provision_result_path || '',
          result_repo_url: row.latest_provision_result_repo_url || '',
          error: row.latest_provision_error || '',
          updated_at:
            row.latest_provision_updated_at instanceof Date
              ? row.latest_provision_updated_at.toISOString()
              : row.latest_provision_updated_at || null,
        }
      : null,
  };
}

function mapItemRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    project: row.project_slug,
    type: row.type,
    title: row.title,
    status: row.status,
    priority: row.priority,
    labels: Array.isArray(row.labels) ? row.labels : [],
    author: row.author || 'user',
    body: row.body || '',
    code_branch: row.code_branch || '',
    code_pr: row.code_pr || '',
    chat_id: row.chat_id || '',
    chat_harness: row.chat_harness || (row.chat_id ? DEFAULT_HARNESS_ID : ''),
    chat_pref_harness: row.chat_pref_harness || '',
    chat_model: row.chat_model || '',
    chat_effort: row.chat_effort || '',
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    active_session: row.active_session_id
      ? {
          id: row.active_session_id,
          action: row.active_session_action,
          status: row.active_session_status,
          harness: row.active_session_harness || DEFAULT_HARNESS_ID,
          model: row.active_session_model || '',
          reasoning_effort: row.active_session_reasoning_effort || '',
          runner_id: row.active_session_runner_id || null,
          target_runner_id: row.active_session_target_runner_id || '',
          started_at:
            row.active_session_started_at instanceof Date
              ? row.active_session_started_at.toISOString()
              : row.active_session_started_at,
        }
      : null,
    pending_proposals_count: Number(row.pending_proposals_count || 0),
    messages_count: Number(row.messages_count || 0),
    last_message:
      row.last_message_content != null
        ? {
            sender_type: row.last_message_sender_type || 'system',
            sender_name: row.last_message_sender_name || '',
            kind: row.last_message_kind || 'text',
            content: String(row.last_message_content || '').slice(0, 280),
            created_at:
              row.last_message_created_at instanceof Date
                ? row.last_message_created_at.toISOString()
                : row.last_message_created_at,
          }
        : null,
  };
}

function mapSessionRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    item_id: row.item_id,
    project: row.project_slug,
    parent_session_id: row.parent_session_id || null,
    runner_id: row.runner_id || null,
    target_runner_id: row.target_runner_id || '',
    harness: normalizeHarnessId(row.harness, DEFAULT_HARNESS_ID),
    external_session_id: row.external_session_id || row.agy_conversation_id || '',
    agy_conversation_id: row.agy_conversation_id || '',
    role: row.role || 'coordinator',
    model: row.model || '',
    reasoning_effort: row.reasoning_effort || '',
    action: row.action || 'message',
    user_message: row.user_message || '',
    mode: row.mode || 'auto',
    sandbox: Boolean(row.sandbox),
    status: row.status,
    cancel_requested: Boolean(row.cancel_requested),
    cwd: row.cwd || '',
    pid: row.pid ?? null,
    exit_code: row.exit_code ?? null,
    usage: {
      input_tokens: Number(row.input_tokens || 0),
      output_tokens: Number(row.output_tokens || 0),
      thinking_tokens: Number(row.thinking_tokens || 0),
      cache_read_tokens: Number(row.cache_read_tokens || 0),
      total_tokens: Number(row.total_tokens || 0),
    },
    num_turns: Number(row.num_turns || 0),
    duration_ms: Number(row.duration_ms || 0),
    metadata: row.metadata || {},
    started_at: row.started_at instanceof Date ? row.started_at.toISOString() : row.started_at,
    finished_at: row.finished_at instanceof Date ? row.finished_at.toISOString() : row.finished_at,
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
  };
}

function mapMessageRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    item_id: row.item_id,
    session_id: row.session_id || null,
    sender_type: row.sender_type,
    sender_name: row.sender_name || '',
    kind: row.kind || 'text',
    content: row.content || '',
    metadata: row.metadata || {},
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

function mapProposalRow(row, currentItem = null) {
  if (!row) return null;
  const payload = row.payload || {};
  let itemDiff = null;
  if (row.mode === 'create') {
    const proposed = {
      id: payload.id || '(new)',
      project: payload.project || 'general',
      type: payload.type || 'bug',
      title: payload.title || row.title,
      status: payload.status || 'todo',
      priority: payload.priority || 'medium',
      labels: normalizeLabels(payload.labels),
      code_branch: payload.code_branch || '',
      code_pr: payload.code_pr || '',
      chat_id: payload.chat_id || '',
      body: payload.body || '',
    };
    itemDiff = diffItems(null, proposed);
  } else if (
    currentItem &&
    payload.kind !== 'acp_permission' &&
    payload.clarify !== true &&
    row.mode !== 'dispatch' &&
    row.mode !== 'merge' &&
    row.mode !== 'note_update'
  ) {
    const merged = applyPayloadToItem(currentItem, payload);
    itemDiff = diffItems(currentItem, merged);
  }

  return {
    id: row.id,
    item_id: row.item_id || null,
    session_id: row.session_id || null,
    message_id: row.message_id ? Number(row.message_id) : null,
    mode: row.mode,
    title: row.title,
    summary: row.summary || '',
    author: row.author || 'agent',
    payload,
    status: row.status,
    decision_note: row.decision_note || '',
    itemDiffs: itemDiff ? [itemDiff] : [],
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    resolved_at: row.resolved_at instanceof Date ? row.resolved_at.toISOString() : row.resolved_at,
  };
}

export function applyPayloadToItem(existing, payload = {}) {
  const isSystemChannel = isSystemChannelItem(existing);
  const nextBodyBase = payload.body !== undefined ? String(payload.body) : existing.body || '';
  let nextBody = nextBodyBase;
  if (!isSystemChannel && (payload.append_note || payload.appendNote)) {
    const note = String(payload.append_note || payload.appendNote).trim();
    if (note) {
      const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
      const author = payload.author || 'agent';
      nextBody = `${nextBody.trimEnd()}\n\n### Update (${author} · ${stamp})\n${note}`.trim();
    }
  }
  return {
    ...existing,
    project: isSystemChannel
      ? existing.project
      : payload.project
        ? slugify(payload.project)
        : existing.project,
    type: isSystemChannel
      ? existing.type
      : VALID_TYPES.includes(payload.type)
        ? payload.type
        : existing.type,
    title: payload.title !== undefined && String(payload.title).trim() ? String(payload.title).trim() : existing.title,
    status: VALID_STATUSES.includes(payload.status) ? payload.status : existing.status,
    priority: VALID_PRIORITIES.includes(payload.priority) ? payload.priority : existing.priority,
    labels: payload.labels !== undefined ? normalizeLabels(payload.labels) : existing.labels,
    code_branch:
      payload.code_branch !== undefined
        ? String(payload.code_branch || '').trim()
        : payload.codeBranch !== undefined
          ? String(payload.codeBranch || '').trim()
          : existing.code_branch || '',
    code_pr:
      payload.code_pr !== undefined
        ? String(payload.code_pr || '').trim()
        : payload.codePr !== undefined
          ? String(payload.codePr || '').trim()
          : existing.code_pr || '',
    chat_id:
      payload.chat_id !== undefined
        ? String(payload.chat_id || '').trim()
        : payload.chatId !== undefined
          ? String(payload.chatId || '').trim()
          : existing.chat_id || '',
    body: nextBody,
  };
}

/**
 * Resolve the chosen ACP permission option for an `acp_permission` proposal payload.
 */
export function resolveAcpPermissionOption(
  payload = {},
  { decision = 'approved', optionId = '', author = 'user' } = {}
) {
  const options = Array.isArray(payload?.options) ? payload.options : [];
  const requestedId = String(optionId || '').trim();
  let chosen = requestedId
    ? options.find((o) => String(o?.optionId || '') === requestedId) || null
    : null;

  if (!chosen && options.length > 0) {
    if (decision === 'approved') {
      chosen =
        options.find((o) => String(o?.kind || '').toLowerCase() === 'allow_once') ||
        options.find((o) => String(o?.kind || '').toLowerCase().startsWith('allow')) ||
        options[0];
    } else {
      chosen =
        options.find((o) => String(o?.kind || '').toLowerCase() === 'reject_once') ||
        options.find((o) => String(o?.kind || '').toLowerCase().startsWith('reject')) ||
        null;
    }
  }

  const chosenId = chosen ? String(chosen.optionId || '') : requestedId;
  const isRejectFallback = decision !== 'approved' && !chosenId;

  return {
    outcome: isRejectFallback ? 'cancelled' : 'selected',
    optionId: chosenId,
    optionName:
      chosen?.name || (decision === 'approved' ? 'Approved' : isRejectFallback ? 'Cancelled' : 'Rejected'),
    optionKind:
      chosen?.kind || (decision === 'approved' ? 'allow_once' : isRejectFallback ? 'cancelled' : 'reject_once'),
    decidedBy: String(author || 'user'),
    decidedAt: new Date().toISOString(),
  };
}

export class DbStore {
  constructor(pool) {
    this.pool = pool;
  }

  // ---- Projects ----

  async getProjects() {
    const res = await this.pool.query(
      `SELECT p.*,
         lp.id AS latest_provision_id,
         lp.runner_id AS latest_provision_runner_id,
         lp.action AS latest_provision_action,
         lp.status AS latest_provision_status,
         lp.github_visibility AS latest_provision_github_visibility,
         lp.result_path AS latest_provision_result_path,
         lp.result_repo_url AS latest_provision_result_repo_url,
         lp.error AS latest_provision_error,
         lp.updated_at AS latest_provision_updated_at
       FROM projects p
       LEFT JOIN LATERAL (
         SELECT id, runner_id, action, status, github_visibility, result_path, result_repo_url, error, updated_at
         FROM project_provisions
         WHERE project_slug = p.slug
         ORDER BY created_at DESC
         LIMIT 1
       ) lp ON TRUE
       ORDER BY CASE WHEN p.slug = $1 THEN 0 ELSE 1 END, p.name ASC`,
      ['general']
    );
    return res.rows.map(mapProjectRow);
  }

  async getProject(slug, db = this.pool) {
    const res = await db.query(
      `SELECT p.*,
         lp.id AS latest_provision_id,
         lp.runner_id AS latest_provision_runner_id,
         lp.action AS latest_provision_action,
         lp.status AS latest_provision_status,
         lp.github_visibility AS latest_provision_github_visibility,
         lp.result_path AS latest_provision_result_path,
         lp.result_repo_url AS latest_provision_result_repo_url,
         lp.error AS latest_provision_error,
         lp.updated_at AS latest_provision_updated_at
       FROM projects p
       LEFT JOIN LATERAL (
         SELECT id, runner_id, action, status, github_visibility, result_path, result_repo_url, error, updated_at
         FROM project_provisions
         WHERE project_slug = p.slug
         ORDER BY created_at DESC
         LIMIT 1
       ) lp ON TRUE
       WHERE p.slug = $1`,
      [slug]
    );
    return mapProjectRow(res.rows[0]);
  }

  async createProject({
    name,
    slug,
    description = '',
    repo = '',
    default_branch = 'main',
    color = '#6366f1',
    default_harness,
    defaultHarness,
    default_model,
    defaultModel,
    preferred_runner_id,
    preferredRunnerId,
  }) {
    if (!name || !String(name).trim()) throw new Error('Project name is required.');
    const finalSlug = slugify(slug || name);
    const cleanHarness = normalizeHarnessId(default_harness ?? defaultHarness ?? '');
    const cleanModel = String(default_model ?? defaultModel ?? '').trim();
    const cleanPreferredRunner = String(preferred_runner_id ?? preferredRunnerId ?? '').trim();
    return withTransaction(this.pool, async (client) => {
      const existingRes = await client.query('SELECT * FROM projects WHERE slug = $1', [finalSlug]);
      if (existingRes.rows[0]) throw new Error(`Project "${finalSlug}" already exists.`);

      const res = await client.query(
        `INSERT INTO projects (slug, name, description, repo, default_branch, color, default_harness, default_model, preferred_runner_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING *`,
        [
          finalSlug,
          String(name).trim(),
          String(description || '').trim(),
          String(repo || '').trim(),
          String(default_branch || 'main').trim() || 'main',
          color || '#6366f1',
          cleanHarness,
          cleanModel,
          cleanPreferredRunner,
        ]
      );
      const project = mapProjectRow(res.rows[0]);
      await this.ensureProjectAgent(finalSlug, client);
      if (finalSlug !== 'general') {
        await this.ensureProjectQaAgent(finalSlug, client);
      }
      return project;
    });
  }

  async updateProject(slug, updates = {}) {
    const existing = await this.getProject(slug);
    if (!existing) throw new Error(`Project "${slug}" not found.`);

    const nextName =
      updates.name !== undefined ? String(updates.name).trim() || existing.name : existing.name;
    const rawHarness =
      updates.default_harness !== undefined
        ? updates.default_harness
        : updates.defaultHarness !== undefined
          ? updates.defaultHarness
          : undefined;
    const rawModel =
      updates.default_model !== undefined
        ? updates.default_model
        : updates.defaultModel !== undefined
          ? updates.defaultModel
          : undefined;
    const nextHarness =
      rawHarness !== undefined ? normalizeHarnessId(rawHarness) : existing.default_harness || '';
    const nextModel =
      rawModel !== undefined ? String(rawModel || '').trim() : existing.default_model || '';
    const rawPreferredRunner =
      updates.preferred_runner_id !== undefined
        ? updates.preferred_runner_id
        : updates.preferredRunnerId !== undefined
          ? updates.preferredRunnerId
          : undefined;
    const nextPreferredRunner =
      rawPreferredRunner !== undefined
        ? String(rawPreferredRunner || '').trim()
        : existing.preferred_runner_id || '';

    const res = await this.pool.query(
      `UPDATE projects
       SET name = $2,
           description = $3,
           repo = $4,
           default_branch = $5,
           color = $6,
           default_harness = $7,
           default_model = $8,
           preferred_runner_id = $9,
           updated_at = NOW()
       WHERE slug = $1
       RETURNING *`,
      [
        slug,
        nextName,
        updates.description !== undefined ? String(updates.description).trim() : existing.description,
        updates.repo !== undefined ? String(updates.repo).trim() : existing.repo,
        updates.default_branch !== undefined
          ? String(updates.default_branch).trim() || 'main'
          : existing.default_branch,
        updates.color !== undefined ? String(updates.color) : existing.color,
        nextHarness,
        nextModel,
        nextPreferredRunner,
      ]
    );
    if (slug !== 'general' && nextName !== existing.name) {
      await this.pool.query(
        `UPDATE items
         SET title = $2, updated_at = NOW()
         WHERE project_slug = $1 AND type = 'agent' AND title = $3`,
        [slug, `${nextName} Agent`, `${existing.name} Agent`]
      );
      await this.pool.query(
        `UPDATE items
         SET title = $2, updated_at = NOW()
         WHERE project_slug = $1 AND type = 'qa_agent' AND title = $3`,
        [slug, `${nextName} QA Agent`, `${existing.name} QA Agent`]
      );
    }
    return this.getProject(slug);
  }

  // ---- Project VPS Provisioning ----

  async createProjectProvision({
    projectSlug,
    targetRunnerId = '',
    action = '',
    githubVisibility = 'none',
    repoUrl = '',
    localPath = '',
    defaultBranch = '',
    options = {},
    requestedBy = 'user',
  }) {
    const slug = slugify(projectSlug || '');
    if (!slug || slug === 'general') {
      throw new Error('Cannot provision the built-in "general" workspace project.');
    }
    const project = await this.getProject(slug);
    if (!project) throw new Error(`Project "${slug}" not found.`);

    const effectiveRepo = String(repoUrl || project.repo || '').trim();
    const effectiveAction = VALID_PROVISION_ACTIONS.includes(action)
      ? action
      : effectiveRepo
        ? 'clone'
        : 'create';
    const effectiveVisibility = VALID_GITHUB_VISIBILITIES.includes(githubVisibility)
      ? githubVisibility
      : 'none';
    const effectiveBranch = String(defaultBranch || project.default_branch || 'main').trim() || 'main';

    const cleanTargetRunner = String(targetRunnerId || '').trim();

    // Avoid duplicate concurrent queued/running provisions for the same project + target runner
    const activeRes = await this.pool.query(
      `SELECT * FROM project_provisions
       WHERE project_slug = $1
         AND target_runner_id = $2
         AND status IN ('queued', 'running')
       ORDER BY created_at DESC
       LIMIT 1`,
      [slug, cleanTargetRunner]
    );
    if (activeRes.rows[0]) {
      return {
        provision: mapProjectProvisionRow(activeRes.rows[0]),
        project: await this.getProject(slug),
        reused: true,
      };
    }

    const id = crypto.randomUUID();
    const res = await this.pool.query(
      `INSERT INTO project_provisions (
        id, project_slug, target_runner_id, action, status, github_visibility,
        repo_url, local_path, default_branch, options, requested_by
      ) VALUES ($1,$2,$3,$4,'queued',$5,$6,$7,$8,$9::jsonb,$10)
      RETURNING *`,
      [
        id,
        slug,
        String(targetRunnerId || '').trim(),
        effectiveAction,
        effectiveVisibility,
        effectiveRepo,
        String(localPath || '').trim(),
        effectiveBranch,
        JSON.stringify(options && typeof options === 'object' ? options : {}),
        String(requestedBy || 'user').trim(),
      ]
    );

    return {
      provision: mapProjectProvisionRow(res.rows[0]),
      project: await this.getProject(slug),
      reused: false,
    };
  }

  async listProjectProvisions({ projectSlug = null, status = null, limit = 30 } = {}) {
    const clauses = [];
    const params = [];
    if (projectSlug) {
      params.push(slugify(projectSlug));
      clauses.push(`project_slug = $${params.length}`);
    }
    if (status && VALID_PROVISION_STATUSES.includes(status)) {
      params.push(status);
      clauses.push(`status = $${params.length}`);
    }
    params.push(Math.min(100, Math.max(1, Number(limit || 30))));
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.pool.query(
      `SELECT * FROM project_provisions ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
      params
    );
    return res.rows.map(mapProjectProvisionRow);
  }

  async getProjectProvision(id) {
    const res = await this.pool.query('SELECT * FROM project_provisions WHERE id = $1', [id]);
    return mapProjectProvisionRow(res.rows[0]);
  }

  async claimNextProjectProvision({ runnerId }) {
    const cleanRunnerId = String(runnerId || '').trim();
    return withTransaction(this.pool, async (client) => {
      const pickRes = await client.query(
        `SELECT *
         FROM project_provisions
         WHERE status = 'queued'
           AND (target_runner_id = '' OR target_runner_id = $1)
         ORDER BY created_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1`,
        [cleanRunnerId]
      );
      const picked = pickRes.rows[0];
      if (!picked) return null;

      if (cleanRunnerId) {
        await client.query(
          `INSERT INTO runners (id, name, status, last_heartbeat_at)
           VALUES ($1, $1, 'online', NOW())
           ON CONFLICT (id) DO NOTHING`,
          [cleanRunnerId]
        );
      }

      const updRes = await client.query(
        `UPDATE project_provisions
         SET status = 'running',
             runner_id = $2,
             started_at = NOW(),
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [picked.id, cleanRunnerId || null]
      );

      const provision = mapProjectProvisionRow(updRes.rows[0]);
      const project = await this.getProject(provision.project_slug, client);
      return { provision, project };
    });
  }

  async completeProjectProvision(
    id,
    {
      status = 'completed',
      resultPath = '',
      resultRepoUrl = '',
      defaultBranch = '',
      log = '',
      error = '',
    } = {}
  ) {
    const safeStatus = status === 'failed' ? 'failed' : 'completed';
    return withTransaction(this.pool, async (client) => {
      const existingRes = await client.query('SELECT * FROM project_provisions WHERE id = $1 FOR UPDATE', [
        id,
      ]);
      const existing = existingRes.rows[0];
      if (!existing) throw new Error(`Project provision "${id}" not found.`);

      const updRes = await client.query(
        `UPDATE project_provisions
         SET status = $2,
             result_path = $3,
             result_repo_url = $4,
             log = $5,
             error = $6,
             finished_at = NOW(),
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          id,
          safeStatus,
          String(resultPath || '').trim(),
          String(resultRepoUrl || '').trim(),
          String(log || ''),
          String(error || '').trim(),
        ]
      );

      if (safeStatus === 'completed') {
        const cleanRepo = String(resultRepoUrl || '').trim();
        const cleanBranch = String(defaultBranch || '').trim();
        if (cleanRepo || cleanBranch) {
          await client.query(
            `UPDATE projects
             SET repo = CASE
                   WHEN $2 <> '' AND (repo = '' OR repo NOT LIKE 'http%' AND repo NOT LIKE 'git@%') THEN $2
                   ELSE repo
                 END,
                 default_branch = CASE WHEN $3 <> '' THEN $3 ELSE default_branch END,
                 updated_at = NOW()
             WHERE slug = $1`,
            [existing.project_slug, cleanRepo, cleanBranch]
          );
        }
      }

      const provision = mapProjectProvisionRow(updRes.rows[0]);
      const project = await this.getProject(existing.project_slug, client);
      return { provision, project };
    });
  }

  async deleteProject(slug) {
    if (slug === 'general') throw new Error('Cannot delete the default "general" project.');
    return withTransaction(this.pool, async (client) => {
      const countRes = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM items WHERE project_slug = $1 AND type NOT IN ('agent', 'qa_agent')`,
        [slug]
      );
      if (countRes.rows[0].cnt > 0) {
        throw new Error(
          `Project "${slug}" still has ${countRes.rows[0].cnt} item(s). Move or delete them first.`
        );
      }
      await client.query(
        `DELETE FROM items WHERE project_slug = $1 AND type IN ('agent', 'qa_agent')`,
        [slug]
      );
      const del = await client.query('DELETE FROM projects WHERE slug = $1 RETURNING slug', [slug]);
      if (del.rowCount === 0) throw new Error(`Project "${slug}" not found.`);
      return { deleted: slug };
    });
  }

  // ---- Project & Workspace Agent Channels ----

  async ensureProjectAgent(slug, client = null) {
    const cleanSlug = slugify(slug || 'general');
    const run = async (db) => {
      const existingRes = await db.query(
        `SELECT id FROM items WHERE project_slug = $1 AND type = 'agent' LIMIT 1`,
        [cleanSlug]
      );
      if (existingRes.rows[0]) {
        return this.getItem(existingRes.rows[0].id, db);
      }

      const projRes = await db.query('SELECT * FROM projects WHERE slug = $1', [cleanSlug]);
      const proj = projRes.rows[0];
      if (!proj) throw new Error(`Project "${cleanSlug}" not found.`);

      const isWorkspace = cleanSlug === 'general';
      const id = getAgentItemId(cleanSlug);
      const title = isWorkspace ? 'Workspace Agent' : `${proj.name} Agent`;
      const body = isWorkspace
        ? 'Cross-project coordinator and general assistant across all mapped repositories and Handoff boards.'
        : `General coordinator and repository assistant for ${proj.name}.`;

      await db.query(
        `INSERT INTO items (id, project_slug, type, title, status, priority, labels, author, body)
         VALUES ($1, $2, 'agent', $3, 'in_progress', 'medium', '["agent"]'::jsonb, 'system', $4)
         ON CONFLICT DO NOTHING`,
        [id, cleanSlug, title, body]
      );

      const finalRes = await db.query(
        `SELECT id FROM items WHERE project_slug = $1 AND type = 'agent' LIMIT 1`,
        [cleanSlug]
      );
      return finalRes.rows[0] ? this.getItem(finalRes.rows[0].id, db) : null;
    };

    return client ? run(client) : withTransaction(this.pool, run);
  }

  async ensureProjectQaAgent(slug, client = null) {
    const rawSlug = String(slug || '').trim();
    const cleanSlug = rawSlug ? slugify(rawSlug) : '';
    if (!cleanSlug || cleanSlug === 'general') {
      const err = new Error('QA Agent channels require a concrete project slug (not "general").');
      err.status = 400;
      throw err;
    }
    const run = async (db) => {
      const existingRes = await db.query(
        `SELECT id FROM items WHERE project_slug = $1 AND type = 'qa_agent' LIMIT 1`,
        [cleanSlug]
      );
      if (existingRes.rows[0]) {
        return this.getItem(existingRes.rows[0].id, db);
      }

      const projRes = await db.query('SELECT * FROM projects WHERE slug = $1', [cleanSlug]);
      const proj = projRes.rows[0];
      if (!proj) throw new Error(`Project "${cleanSlug}" not found.`);

      const id = getQaAgentItemId(cleanSlug);
      const title = `${proj.name} QA Agent`;
      const body = `Dedicated read-only QA Agent for ${proj.name}.`;

      await db.query(
        `INSERT INTO items (id, project_slug, type, title, status, priority, labels, author, body)
         VALUES ($1, $2, 'qa_agent', $3, 'in_progress', 'medium', '["qa_agent"]'::jsonb, 'system', $4)
         ON CONFLICT DO NOTHING`,
        [id, cleanSlug, title, body]
      );

      const finalRes = await db.query(
        `SELECT id FROM items WHERE project_slug = $1 AND type = 'qa_agent' LIMIT 1`,
        [cleanSlug]
      );
      return finalRes.rows[0] ? this.getItem(finalRes.rows[0].id, db) : null;
    };

    return client ? run(client) : withTransaction(this.pool, run);
  }

  async listAgentChannels() {
    const missing = await this.pool.query(
      `SELECT p.slug
       FROM projects p
       WHERE NOT EXISTS (
         SELECT 1 FROM items i WHERE i.project_slug = p.slug AND i.type = 'agent'
       )`
    );
    for (const row of missing.rows) {
      await this.ensureProjectAgent(row.slug);
    }

    const res = await this.pool.query(
      `SELECT i.*,
        s.id AS active_session_id,
        s.action AS active_session_action,
        s.status AS active_session_status,
        s.harness AS active_session_harness,
        s.model AS active_session_model,
        s.reasoning_effort AS active_session_reasoning_effort,
        s.runner_id AS active_session_runner_id,
        s.target_runner_id AS active_session_target_runner_id,
        s.started_at AS active_session_started_at,
        COALESCE(pc.cnt, 0) AS pending_proposals_count,
        COALESCE(mc.cnt, 0) AS messages_count,
        lm.sender_type AS last_message_sender_type,
        lm.sender_name AS last_message_sender_name,
        lm.kind AS last_message_kind,
        lm.content AS last_message_content,
        lm.created_at AS last_message_created_at
      FROM items i
      JOIN projects p ON p.slug = i.project_slug
      LEFT JOIN LATERAL (
        SELECT id, action, status, harness, model, reasoning_effort, runner_id, target_runner_id, started_at
        FROM agent_sessions
        WHERE item_id = i.id
          AND parent_session_id IS NULL
          AND status IN ('queued', 'running', 'waiting_approval')
        ORDER BY created_at DESC
        LIMIT 1
      ) s ON TRUE
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS cnt FROM proposals WHERE item_id = i.id AND status = 'pending'
      ) pc ON TRUE
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS cnt FROM messages WHERE item_id = i.id
      ) mc ON TRUE
      LEFT JOIN LATERAL (
        SELECT sender_type, sender_name, kind, LEFT(content, 280) AS content, created_at
        FROM messages
        WHERE item_id = i.id
          AND kind NOT IN ('tool_call', 'tool_result', 'thought')
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      ) lm ON TRUE
      WHERE i.type = 'agent'
      ORDER BY CASE WHEN i.project_slug = 'general' THEN 0 ELSE 1 END, p.name ASC`
    );
    return res.rows.map(mapItemRow);
  }

  // ---- Items ----

  async listItems(filters = {}) {
    const clauses = [];
    const params = [];

    if (filters.project && filters.project !== 'all') {
      params.push(filters.project);
      clauses.push(`i.project_slug = $${params.length}`);
    }
    if (filters.type && filters.type !== 'all') {
      params.push(filters.type);
      clauses.push(`i.type = $${params.length}`);
    } else if (!filters.includeAgents) {
      clauses.push(`i.type NOT IN ('agent', 'qa_agent')`);
    }
    if (filters.status && filters.status !== 'all') {
      params.push(filters.status);
      clauses.push(`i.status = $${params.length}`);
    }
    if (filters.priority && filters.priority !== 'all') {
      params.push(filters.priority);
      clauses.push(`i.priority = $${params.length}`);
    }
    if (filters.q) {
      params.push(`%${String(filters.q).trim()}%`);
      const p = `$${params.length}`;
      clauses.push(`(i.id ILIKE ${p} OR i.title ILIKE ${p} OR i.body ILIKE ${p} OR i.labels::text ILIKE ${p})`);
    }

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const sql = `
      SELECT i.*,
        s.id AS active_session_id,
        s.action AS active_session_action,
        s.status AS active_session_status,
        s.harness AS active_session_harness,
        s.model AS active_session_model,
        s.reasoning_effort AS active_session_reasoning_effort,
        s.runner_id AS active_session_runner_id,
        s.target_runner_id AS active_session_target_runner_id,
        s.started_at AS active_session_started_at,
        COALESCE(pc.cnt, 0) AS pending_proposals_count,
        COALESCE(mc.cnt, 0) AS messages_count,
        lm.sender_type AS last_message_sender_type,
        lm.sender_name AS last_message_sender_name,
        lm.kind AS last_message_kind,
        lm.content AS last_message_content,
        lm.created_at AS last_message_created_at
      FROM items i
      LEFT JOIN LATERAL (
        SELECT id, action, status, harness, model, reasoning_effort, runner_id, target_runner_id, started_at
        FROM agent_sessions
        WHERE item_id = i.id
          AND parent_session_id IS NULL
          AND status IN ('queued', 'running', 'waiting_approval')
        ORDER BY created_at DESC
        LIMIT 1
      ) s ON TRUE
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS cnt FROM proposals WHERE item_id = i.id AND status = 'pending'
      ) pc ON TRUE
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS cnt FROM messages WHERE item_id = i.id
      ) mc ON TRUE
      LEFT JOIN LATERAL (
        SELECT sender_type, sender_name, kind, LEFT(content, 280) AS content, created_at
        FROM messages
        WHERE item_id = i.id
          AND kind NOT IN ('tool_call', 'tool_result', 'thought')
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      ) lm ON TRUE
      ${where}
      ORDER BY i.updated_at DESC
    `;

    const res = await this.pool.query(sql, params);
    return res.rows.map(mapItemRow);
  }

  async getItem(id, db = this.pool) {
    const res = await db.query(
      `SELECT i.*,
        s.id AS active_session_id,
        s.action AS active_session_action,
        s.status AS active_session_status,
        s.harness AS active_session_harness,
        s.model AS active_session_model,
        s.reasoning_effort AS active_session_reasoning_effort,
        s.runner_id AS active_session_runner_id,
        s.target_runner_id AS active_session_target_runner_id,
        s.started_at AS active_session_started_at,
        COALESCE(pc.cnt, 0) AS pending_proposals_count,
        COALESCE(mc.cnt, 0) AS messages_count,
        lm.sender_type AS last_message_sender_type,
        lm.sender_name AS last_message_sender_name,
        lm.kind AS last_message_kind,
        lm.content AS last_message_content,
        lm.created_at AS last_message_created_at
      FROM items i
      LEFT JOIN LATERAL (
        SELECT id, action, status, harness, model, reasoning_effort, runner_id, target_runner_id, started_at
        FROM agent_sessions
        WHERE item_id = i.id
          AND parent_session_id IS NULL
          AND status IN ('queued', 'running', 'waiting_approval')
        ORDER BY created_at DESC
        LIMIT 1
      ) s ON TRUE
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS cnt FROM proposals WHERE item_id = i.id AND status = 'pending'
      ) pc ON TRUE
      LEFT JOIN LATERAL (
        SELECT COUNT(*)::int AS cnt FROM messages WHERE item_id = i.id
      ) mc ON TRUE
      LEFT JOIN LATERAL (
        SELECT sender_type, sender_name, kind, LEFT(content, 280) AS content, created_at
        FROM messages
        WHERE item_id = i.id
          AND kind NOT IN ('tool_call', 'tool_result', 'thought')
        ORDER BY created_at DESC, id DESC
        LIMIT 1
      ) lm ON TRUE
      WHERE LOWER(i.id) = LOWER($1)`,
      [String(id || '')]
    );
    return mapItemRow(res.rows[0]);
  }

  async generateNextId(type = 'bug', client = this.pool) {
    const prefix = type === 'feature' ? 'FEAT' : 'BUG';
    const res = await client.query(
      `SELECT id FROM items WHERE id ~* $1`,
      [`^${prefix}-\\d+$`]
    );
    let maxNum = 0;
    const regex = new RegExp(`^${prefix}-(\\d+)$`, 'i');
    for (const row of res.rows) {
      const m = row.id.match(regex);
      if (m) maxNum = Math.max(maxNum, Number(m[1]));
    }
    return `${prefix}-${String(maxNum + 1).padStart(3, '0')}`;
  }

  async ensureProjectExists(slug, client = this.pool) {
    const clean = slugify(slug || 'general');
    await client.query(
      `INSERT INTO projects (slug, name, description, repo, color)
       VALUES ($1, $2, '', '', '#6366f1')
       ON CONFLICT (slug) DO NOTHING`,
      [clean, clean]
    );
    return clean;
  }

  async createItem(input = {}, client = null) {
    const run = async (db) => {
      const type = VALID_TYPES.includes(input.type) ? input.type : 'bug';
      const status = VALID_STATUSES.includes(input.status) ? input.status : 'todo';
      const priority = VALID_PRIORITIES.includes(input.priority) ? input.priority : 'medium';
      const title = String(input.title || '').trim();
      if (!title) throw new Error('Title is required.');

      const projectSlug = await this.ensureProjectExists(input.project || 'general', db);
      const id = input.id ? String(input.id).trim().toUpperCase() : await this.generateNextId(type, db);
      const labels = normalizeLabels(input.labels);
      const chatId = String(input.chat_id || input.chatId || '').trim();
      const chatHarness = chatId
        ? normalizeHarnessId(input.chat_harness ?? input.chatHarness ?? '', DEFAULT_HARNESS_ID)
        : '';
      const chatModel = cleanModelId(input.chat_model ?? input.chatModel ?? '', {
        treatInheritAsEmpty: true,
      });
      const chatEffort = cleanReasoningEffort(input.chat_effort ?? input.chatEffort ?? '', {
        strict: Boolean(String(input.chat_effort ?? input.chatEffort ?? '').trim()),
      });
      let chatPrefHarness = normalizeHarnessId(
        input.chat_pref_harness ?? input.chatPrefHarness ?? ''
      );
      if ((chatModel || chatEffort) && !chatPrefHarness) {
        const globalHarness = await this.getHarnessSettings(db);
        chatPrefHarness = chatHarness || globalHarness.defaultHarness || DEFAULT_HARNESS_ID;
      }

      const res = await db.query(
        `INSERT INTO items (
          id, project_slug, type, title, status, priority, labels, author, body,
          code_branch, code_pr, chat_id, created_at, updated_at,
          chat_harness, chat_pref_harness, chat_model, chat_effort
        ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12, COALESCE($13::timestamptz, NOW()), COALESCE($14::timestamptz, NOW()), $15, $16, $17, $18)
        RETURNING *`,
        [
          id,
          projectSlug,
          type,
          title,
          status,
          priority,
          JSON.stringify(labels),
          String(input.author || 'user').trim(),
          String(input.body || '').trim(),
          String(input.code_branch || input.codeBranch || '').trim(),
          String(input.code_pr || input.codePr || '').trim(),
          chatId,
          input.created_at || null,
          input.updated_at || null,
          chatHarness,
          chatPrefHarness,
          chatModel,
          chatEffort,
        ]
      );
      return mapItemRow(res.rows[0]);
    };

    return client ? run(client) : withTransaction(this.pool, run);
  }

  async updateItem(
    id,
    updates = {},
    client = null,
    { supersededOut = null, excludeProposalIds = [], appliedSessionId = null } = {}
  ) {
    const run = async (db) => {
      const existingRes = await db.query('SELECT * FROM items WHERE LOWER(id) = LOWER($1)', [id]);
      const existingRow = existingRes.rows[0];
      if (!existingRow) throw new Error(`Item "${id}" not found.`);
      const existing = mapItemRow(existingRow);

      const nextProject =
        !isSystemChannelItem(existing) && updates.project
          ? await this.ensureProjectExists(updates.project, db)
          : existing.project;
      const merged = applyPayloadToItem(existing, { ...updates, project: nextProject });
      if (!merged.title) throw new Error('Title cannot be empty.');
      const explicitChatHarness =
        updates.chat_harness !== undefined
          ? updates.chat_harness
          : updates.chatHarness !== undefined
            ? updates.chatHarness
            : undefined;
      const nextChatHarness = !merged.chat_id
        ? ''
        : explicitChatHarness !== undefined
          ? normalizeHarnessId(explicitChatHarness)
          : existing.chat_harness || '';

      const rawPrefHarness =
        updates.chat_pref_harness !== undefined
          ? updates.chat_pref_harness
          : updates.chatPrefHarness !== undefined
            ? updates.chatPrefHarness
            : undefined;
      const rawChatModel =
        updates.chat_model !== undefined
          ? updates.chat_model
          : updates.chatModel !== undefined
            ? updates.chatModel
            : undefined;
      const rawChatEffort =
        updates.chat_effort !== undefined
          ? updates.chat_effort
          : updates.chatEffort !== undefined
            ? updates.chatEffort
            : undefined;
      let nextPrefHarness =
        rawPrefHarness !== undefined
          ? normalizeHarnessId(rawPrefHarness)
          : existing.chat_pref_harness || '';
      const nextChatModel =
        rawChatModel !== undefined
          ? cleanModelId(rawChatModel, { treatInheritAsEmpty: true })
          : existing.chat_model || '';
      const nextChatEffort =
        rawChatEffort !== undefined
          ? cleanReasoningEffort(rawChatEffort, { strict: true })
          : existing.chat_effort || '';
      if ((nextChatModel || nextChatEffort) && !nextPrefHarness) {
        const projRes = await db.query('SELECT default_harness FROM projects WHERE slug = $1', [
          merged.project,
        ]);
        const globalHarness = await this.getHarnessSettings(db);
        nextPrefHarness =
          nextChatHarness ||
          normalizeHarnessId(projRes.rows[0]?.default_harness || '') ||
          globalHarness.defaultHarness ||
          DEFAULT_HARNESS_ID;
      }

      const res = await db.query(
        `UPDATE items
         SET project_slug = $2,
             type = $3,
             title = $4,
             status = $5,
             priority = $6,
             labels = $7::jsonb,
             body = $8,
             code_branch = $9,
             code_pr = $10,
             chat_id = $11,
             chat_harness = $12,
             chat_pref_harness = $13,
             chat_model = $14,
             chat_effort = $15,
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          existing.id,
          merged.project,
          merged.type,
          merged.title,
          merged.status,
          merged.priority,
          JSON.stringify(merged.labels),
          merged.body,
          merged.code_branch,
          merged.code_pr,
          merged.chat_id,
          nextChatHarness,
          nextPrefHarness,
          nextChatModel,
          nextChatEffort,
        ]
      );
      if (CLOSED_ITEM_STATUSES.includes(merged.status)) {
        const superseded = await this._supersedeStaleProposalsWithClient(db, existing.id, {
          reason: `Superseded: item marked ${merged.status}`,
          author: updates.author || 'system',
          excludeProposalIds,
          modes: [...AUTO_SUPERSEDE_PROPOSAL_MODES, 'merge'],
        });
        if (Array.isArray(supersededOut) && superseded.length > 0) {
          supersededOut.push(...superseded);
        }
        await dbTransitionCommentsOnItemStatus(db, existing.id, merged.status, appliedSessionId);
      }
      return mapItemRow(res.rows[0]);
    };

    return client ? run(client) : withTransaction(this.pool, run);
  }

  async deleteItem(id) {
    return withTransaction(this.pool, async (client) => {
      const existing = await this.getItem(id, client);
      if (!existing) throw new Error(`Item "${id}" not found.`);
      if (isSystemChannelItem(existing)) {
        throw new Error(
          existing.type === ITEM_QA_AGENT_TYPE
            ? 'Cannot delete a built-in Project QA Agent channel.'
            : 'Cannot delete a built-in Project/Workspace Agent channel.'
        );
      }
      await dbRevertCommentsBeforeItemDelete(client, existing.id);
      const res = await client.query(
        'DELETE FROM items WHERE LOWER(id) = LOWER($1) RETURNING id',
        [existing.id]
      );
      if (res.rowCount === 0) throw new Error(`Item "${id}" not found.`);
      return { deleted: res.rows[0].id };
    });
  }

  async updateItemChatPreferences(
    id,
    { harness, model, effort, reasoningEffort, reset = false } = {},
    client = null
  ) {
    const run = async (db) => {
      const existingRes = await db.query('SELECT * FROM items WHERE LOWER(id) = LOWER($1)', [id]);
      const existingRow = existingRes.rows[0];
      if (!existingRow) throw new Error(`Item "${id}" not found.`);
      const existing = mapItemRow(existingRow);

      let nextPrefHarness = existing.chat_pref_harness || '';
      let nextChatModel = existing.chat_model || '';
      let nextChatEffort = existing.chat_effort || '';

      if (reset) {
        nextPrefHarness = '';
        nextChatModel = '';
        nextChatEffort = '';
      } else {
        const harnessProvided = harness !== undefined;
        const modelProvided = model !== undefined;
        const effortRaw = reasoningEffort !== undefined ? reasoningEffort : effort;
        const effortProvided = effortRaw !== undefined;

        if (harnessProvided) {
          const cleanH = normalizeHarnessId(harness);
          if (cleanH && nextPrefHarness && cleanH !== nextPrefHarness && !modelProvided) {
            nextChatModel = '';
          }
          nextPrefHarness = cleanH;
        }
        if (modelProvided) {
          nextChatModel = cleanModelId(model, { treatInheritAsEmpty: true });
        }
        if (effortProvided) {
          nextChatEffort = cleanReasoningEffort(effortRaw, { strict: true });
        }
        if ((nextChatModel || nextChatEffort) && !nextPrefHarness) {
          const projRes = await db.query('SELECT default_harness FROM projects WHERE slug = $1', [
            existing.project,
          ]);
          const globalHarness = await this.getHarnessSettings(db);
          nextPrefHarness =
            normalizeHarnessId(existing.chat_harness || '') ||
            normalizeHarnessId(projRes.rows[0]?.default_harness || '') ||
            globalHarness.defaultHarness ||
            DEFAULT_HARNESS_ID;
        }
      }

      await db.query(
        `UPDATE items
         SET chat_pref_harness = $2,
             chat_model = $3,
             chat_effort = $4,
             updated_at = NOW()
         WHERE id = $1`,
        [existing.id, nextPrefHarness, nextChatModel, nextChatEffort]
      );
      return this.getItem(existing.id, db);
    };
    return client ? run(client) : withTransaction(this.pool, run);
  }

  async resetItemChat(itemId, { author = 'user' } = {}) {
    return withTransaction(this.pool, async (client) => {
      const existingRes = await client.query('SELECT * FROM items WHERE LOWER(id) = LOWER($1)', [
        itemId,
      ]);
      if (!existingRes.rows[0]) throw new Error(`Item "${itemId}" not found.`);
      const existing = mapItemRow(existingRes.rows[0]);

      await client.query(`UPDATE items SET chat_id = '', chat_harness = '', updated_at = NOW() WHERE id = $1`, [
        existing.id,
      ]);

      const msg = await this.addMessage(
        {
          itemId: existing.id,
          senderType: 'system',
          senderName: author || 'Handoff',
          kind: 'status_change',
          content:
            'Started a fresh agent conversation context (previous chat history remains visible above).',
          metadata: { reset_chat: true, previous_chat_id: existing.chat_id || '' },
        },
        client
      );
      const updated = await this.getItem(existing.id, client);
      return { item: updated, message: msg };
    });
  }

  // ---- Chat Messages ----

  async listMessages(itemId, { afterId = 0, beforeId = 0, limit = 300 } = {}) {
    const item = await this.getItem(itemId);
    if (!item) throw new Error(`Item "${itemId}" not found.`);

    const safeLimit = Math.min(1001, Math.max(1, Number(limit || 300)));
    const after = Math.max(0, Number(afterId || 0));
    const before = Math.max(0, Number(beforeId || 0));

    if (after > 0) {
      const res = await this.pool.query(
        `SELECT * FROM messages
         WHERE item_id = $1 AND id > $2
         ORDER BY id ASC
         LIMIT $3`,
        [item.id, after, safeLimit]
      );
      return res.rows.map(mapMessageRow);
    }

    if (before > 0) {
      const res = await this.pool.query(
        `SELECT * FROM (
           SELECT * FROM messages
           WHERE item_id = $1 AND id < $2
           ORDER BY id DESC
           LIMIT $3
         ) older
         ORDER BY id ASC`,
        [item.id, before, safeLimit]
      );
      return res.rows.map(mapMessageRow);
    }

    const res = await this.pool.query(
      `SELECT * FROM (
         SELECT * FROM messages
         WHERE item_id = $1
         ORDER BY id DESC
         LIMIT $2
       ) recent
       ORDER BY id ASC`,
      [item.id, safeLimit]
    );
    return res.rows.map(mapMessageRow);
  }

  async addMessage(
    {
      itemId,
      sessionId = null,
      senderType = 'user',
      senderName = '',
      kind = 'text',
      content = '',
      metadata = {},
      skipSupersede = false,
      supersededOut = null,
    },
    client = this.pool
  ) {
    const safeSender = VALID_SENDER_TYPES.includes(senderType) ? senderType : 'system';
    const safeKind = String(kind || 'text');
    const res = await client.query(
      `INSERT INTO messages (item_id, session_id, sender_type, sender_name, kind, content, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
       RETURNING *`,
      [
        itemId,
        sessionId || null,
        safeSender,
        String(senderName || safeSender),
        safeKind,
        String(content || ''),
        JSON.stringify(metadata || {}),
      ]
    );
    await client.query('UPDATE items SET updated_at = NOW() WHERE id = $1', [itemId]);
    if (safeSender === 'user' && safeKind === 'text' && !metadata?.action && !skipSupersede) {
      const superseded = await this._supersedeStaleProposalsWithClient(client, itemId, {
        reason: 'Superseded: user sent a follow-up message',
        author: String(senderName || 'user'),
      });
      if (Array.isArray(supersededOut) && superseded.length > 0) {
        supersededOut.push(...superseded);
      }
    }
    return mapMessageRow(res.rows[0]);
  }

  // ---- Agent Sessions & Dispatch ----

  async _enqueueSessionWithClient(
    client,
    {
      itemId,
      action = 'message',
      message = '',
      codeBranch,
      codePr,
      chatId,
      harness = '',
      model = '',
      reasoningEffort = '',
      effort = '',
      persistPreferences = false,
      targetRunnerId,
      target_runner_id,
      mode = 'auto',
      sandbox,
      forceAgentSandbox = false,
      author = 'user',
      deliveryPolicy,
      pipelineProfile,
      pipeline_profile,
      metadata = {},
      excludeProposalIds = [],
      skipUserMessage = false,
      skipSupersede = false,
    }
  ) {
    if (!VALID_DISPATCH_ACTIONS.includes(action)) {
      throw new Error(
        `Invalid dispatch action "${action}". Use: ${VALID_DISPATCH_ACTIONS.join(', ')}`
      );
    }

    const existingRes = await client.query('SELECT * FROM items WHERE LOWER(id) = LOWER($1)', [
      itemId,
    ]);
    if (!existingRes.rows[0]) throw new Error(`Item "${itemId}" not found.`);
    const item = mapItemRow(existingRes.rows[0]);

    const projRes = await client.query(
      'SELECT default_harness, default_model, preferred_runner_id FROM projects WHERE slug = $1',
      [item.project]
    );
    const projectDefaults = projRes.rows[0] || {};
    const globalHarness = await this.getHarnessSettings(client);
    const modelSettings = await this.getModelSettings(client);

    const rawTargetRunner =
      targetRunnerId !== undefined
        ? targetRunnerId
        : target_runner_id !== undefined
          ? target_runner_id
          : undefined;
    const trimmedTargetRunner = String(rawTargetRunner ?? '').trim();
    const effectiveTargetRunnerId =
      trimmedTargetRunner.toLowerCase() === 'auto'
        ? ''
        : trimmedTargetRunner || String(projectDefaults.preferred_runner_id || '').trim();

    const explicitHarness = normalizeHarnessId(harness);
    const stickyHarness = normalizeHarnessId(item.chat_pref_harness || '');
    const projectHarness = normalizeHarnessId(projectDefaults.default_harness);
    const effectiveHarness =
      explicitHarness ||
      stickyHarness ||
      projectHarness ||
      globalHarness.defaultHarness ||
      DEFAULT_HARNESS_ID;

    const isAgent = item.type === ITEM_AGENT_TYPE;
    const isQaAgent = item.type === ITEM_QA_AGENT_TYPE;
    if (isQaAgent && (action !== 'message' || sandbox === false)) {
      const err = new Error(
        'QA Agent channels (QA-<SLUG>) only support read-only sandboxed bug-hunt message sessions.'
      );
      err.status = 400;
      err.code = 'QA_AGENT_READONLY_ONLY';
      throw err;
    }
    const isEphemeral = Boolean(
      metadata && typeof metadata === 'object' && !Array.isArray(metadata) && metadata.ephemeral === true
    );
    const skipItemMutation = isEphemeral || isQaAgent;
    const explicitModel = cleanModelId(model, { treatInheritAsEmpty: true });
    const rawExplicitEffort = reasoningEffort !== undefined && reasoningEffort !== '' ? reasoningEffort : effort;
    const explicitEffort = cleanReasoningEffort(rawExplicitEffort, { strict: Boolean(rawExplicitEffort) });

    let nextPrefHarness = item.chat_pref_harness || '';
    let nextChatModel = item.chat_model || '';
    let nextChatEffort = item.chat_effort || '';
    if (persistPreferences && !skipItemMutation) {
      nextPrefHarness = effectiveHarness;
      nextChatModel = explicitModel;
      nextChatEffort = explicitEffort;
    }

    const resolvedModelInfo = resolveEffectiveModel({
      explicitModel,
      stickyModel: persistPreferences && !skipItemMutation ? nextChatModel : item.chat_model || '',
      stickyHarness: persistPreferences && !skipItemMutation ? nextPrefHarness : item.chat_pref_harness || '',
      harness: effectiveHarness,
      defaultHarness: globalHarness.defaultHarness,
      action,
      isAgent,
      project: projectDefaults,
      projectSlug: item.project,
      modelSettings,
      harnessSettings: globalHarness,
    });
    const effectiveModel = resolvedModelInfo.model;

    const resolvedEffortInfo = resolveEffectiveEffort({
      explicitEffort,
      stickyEffort: persistPreferences && !skipItemMutation ? nextChatEffort : item.chat_effort || '',
      stickyHarness: persistPreferences && !skipItemMutation ? nextPrefHarness : item.chat_pref_harness || '',
      harness: effectiveHarness,
      defaultHarness: globalHarness.defaultHarness,
      action,
      isAgent,
      project: projectDefaults,
      projectSlug: item.project,
      modelSettings,
      harnessSettings: globalHarness,
    });
    const effectiveEffort = resolvedEffortInfo.effort;

    // Apply optional branch/PR/chatId/sticky preference metadata updates on dispatch (never on ephemeral ask or QA agent)
    const nextBranch =
      !skipItemMutation && codeBranch !== undefined ? String(codeBranch || '').trim() : item.code_branch;
    const nextPr =
      !skipItemMutation && codePr !== undefined ? String(codePr || '').trim() : item.code_pr;
    const rawChatIdParam =
      !skipItemMutation && chatId !== undefined ? String(chatId || '').trim() : null;
    // Ignore echoed item.chat_id when switching harnesses so stale UI/CLI fields cannot leak an incompatible resume ID
    const isExplicitChatOverride =
      rawChatIdParam !== null && rawChatIdParam !== item.chat_id;
    const nextChat = isExplicitChatOverride ? rawChatIdParam : item.chat_id;
    const nextChatHarness = isExplicitChatOverride
      ? rawChatIdParam
        ? effectiveHarness
        : ''
      : item.chat_harness;

    if (
      !skipItemMutation &&
      (nextBranch !== item.code_branch ||
        nextPr !== item.code_pr ||
        nextChat !== item.chat_id ||
        nextChatHarness !== item.chat_harness ||
        nextPrefHarness !== (item.chat_pref_harness || '') ||
        nextChatModel !== (item.chat_model || '') ||
        nextChatEffort !== (item.chat_effort || ''))
    ) {
      await client.query(
        `UPDATE items
         SET code_branch = $2,
             code_pr = $3,
             chat_id = $4,
             chat_harness = $5,
             chat_pref_harness = $6,
             chat_model = $7,
             chat_effort = $8,
             updated_at = NOW()
         WHERE id = $1`,
        [
          item.id,
          nextBranch,
          nextPr,
          nextChat,
          nextChatHarness,
          nextPrefHarness,
          nextChatModel,
          nextChatEffort,
        ]
      );
    }

    // Per-harness resume safety: ephemeral asks and QA agent sweeps ALWAYS start fresh with empty resume IDs
    let resumeExternalId = '';
    if (!skipItemMutation) {
      if (isExplicitChatOverride) {
        resumeExternalId = rawChatIdParam;
      } else if (item.chat_id) {
        const existingChatHarness = normalizeHarnessId(
          item.chat_harness || DEFAULT_HARNESS_ID,
          DEFAULT_HARNESS_ID
        );
        if (existingChatHarness === effectiveHarness) {
          resumeExternalId = item.chat_id;
        }
      }
    }
    const resumeAgyId =
      !skipItemMutation && effectiveHarness === DEFAULT_HARNESS_ID ? resumeExternalId : '';

    const sessionId = crypto.randomUUID();
    const isSandbox = isEphemeral || isQaAgent
      ? true
      : forceAgentSandbox && isAgent
        ? true
        : isAgent && action === 'plan'
          ? true
          : sandbox !== undefined
            ? Boolean(sandbox)
            : isAgent && action === 'message';
    const userText = String(message || '').trim();

    const sessionMeta =
      metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? { ...metadata } : {};
    const profileCheck = validatePipelineProfileCandidates(
      pipelineProfile,
      pipeline_profile,
      sessionMeta.pipelineProfile,
      sessionMeta.pipeline_profile,
      sessionMeta.orchestration?.pipelineProfile,
      sessionMeta.orchestration?.pipeline_profile,
      sessionMeta.pipeline?.pipelineProfile,
      sessionMeta.pipeline?.pipeline_profile
    );
    if (!profileCheck.ok) {
      throw createInvalidPipelineProfileError(profileCheck.error);
    }
    const effectivePipelineProfile = profileCheck.value;
    if (effectivePipelineProfile) {
      sessionMeta.pipeline_profile = effectivePipelineProfile;
    } else {
      delete sessionMeta.pipeline_profile;
    }
    delete sessionMeta.pipelineProfile;
    if (isQaAgent) {
      sessionMeta.qa_mode = 'bug-hunt';
      delete sessionMeta.qaMode;
    }
    sessionMeta.model_source = resolvedModelInfo.source;
    if (explicitModel) {
      sessionMeta.explicit_model = explicitModel;
    } else {
      delete sessionMeta.explicit_model;
    }
    sessionMeta.effort_source = resolvedEffortInfo.source;
    if (explicitEffort) {
      sessionMeta.explicit_effort = explicitEffort;
    } else {
      delete sessionMeta.explicit_effort;
    }
    const explicitDeliveryPolicy = normalizeDeliveryPolicy(
      deliveryPolicy ?? sessionMeta.delivery_policy ?? sessionMeta.deliveryPolicy,
      ''
    );
    const effectiveDeliveryPolicy =
      explicitDeliveryPolicy ||
      (!isAgent && ['work', 'orchestrate', 'merge'].includes(action) ? DEFAULT_DELIVERY_POLICY : '');
    if (effectiveDeliveryPolicy) {
      sessionMeta.delivery_policy = effectiveDeliveryPolicy;
    }
    delete sessionMeta.deliveryPolicy;

    const sessRes = await client.query(
      `INSERT INTO agent_sessions (
        id, item_id, project_slug, harness, external_session_id, agy_conversation_id, role, model, action,
        user_message, mode, sandbox, status, metadata, target_runner_id, reasoning_effort
      ) VALUES ($1,$2,$3,$4,$5,$6,'coordinator',$7,$8,$9,$10,$11,'queued',$12::jsonb,$13,$14)
      RETURNING *`,
      [
        sessionId,
        item.id,
        item.project,
        effectiveHarness,
        resumeExternalId,
        resumeAgyId,
        effectiveModel,
        action,
        userText,
        String(mode || 'auto').trim(),
        isSandbox,
        JSON.stringify(sessionMeta),
        effectiveTargetRunnerId,
        effectiveEffort,
      ]
    );
    const session = mapSessionRow(sessRes.rows[0]);

    const defaultTexts = {
      plan: isAgent
        ? 'Conduct deep read-only research, independent plan review, and propose a ticket breakdown.'
        : 'Investigate this item and propose an implementation plan before editing code.',
      work: isAgent
        ? 'Hands-On session with direct repository access.'
        : 'Approved to start implementation on a feature branch.',
      orchestrate:
        'Approved for orchestrated multi-agent execution (explore -> implement -> independent review).',
      merge: 'Approved — please verify tests, merge the branch, and push.',
      message: '(No message text)',
    };

    const isAgentDelegate = sessionMeta.bus_kind === 'agent_delegate';
    let supersededProposals = [];
    if (
      !skipSupersede &&
      !isEphemeral &&
      !isAgentDelegate &&
      AUTO_SUPERSEDE_DISPATCH_ACTIONS.includes(action)
    ) {
      supersededProposals = await this._supersedeStaleProposalsWithClient(client, item.id, {
        reason:
          action === 'message'
            ? 'Superseded: user sent a follow-up message'
            : `Superseded: user dispatched ${action}`,
        author: author || 'user',
        excludeProposalIds,
      });
    }

    const msg = skipUserMessage
      ? null
      : await this.addMessage(
      {
        itemId: item.id,
        sessionId: session.id,
        senderType: isEphemeral || isAgentDelegate ? 'agent' : 'user',
        senderName: author || (isEphemeral || isAgentDelegate ? 'agent' : 'user'),
        kind: isEphemeral ? 'agent_ask' : 'text',
        content: userText || defaultTexts[action] || '',
        metadata: isEphemeral
          ? {
              action,
              harness: effectiveHarness,
              model: effectiveModel || undefined,
              effort: effectiveEffort || undefined,
              target_runner_id: effectiveTargetRunnerId || undefined,
              sandbox: true,
              ephemeral: true,
              bus_kind: 'agent_ask',
              correlation_id: sessionMeta.correlation_id || undefined,
              source_session_id: sessionMeta.source_session_id || undefined,
              source_item_id: sessionMeta.source_item_id || undefined,
              source_project: sessionMeta.source_project || undefined,
              hop_count: sessionMeta.hop_count,
              visited_items: Array.isArray(sessionMeta.visited_items)
                ? sessionMeta.visited_items
                : undefined,
            }
          : {
              action,
              harness: effectiveHarness,
              model: effectiveModel || undefined,
              effort: effectiveEffort || undefined,
              target_runner_id: effectiveTargetRunnerId || undefined,
              sandbox: isSandbox || undefined,
              code_branch: nextBranch || undefined,
              code_pr: nextPr || undefined,
              delivery_policy: effectiveDeliveryPolicy || undefined,
              pipeline_profile: effectivePipelineProfile || undefined,
              ...(isAgentDelegate
                ? {
                    bus_kind: 'agent_delegate',
                    correlation_id: sessionMeta.correlation_id || undefined,
                    source_session_id: sessionMeta.source_session_id || undefined,
                    source_item_id: sessionMeta.source_item_id || undefined,
                    source_project: sessionMeta.source_project || undefined,
                    hop_count: sessionMeta.hop_count,
                    visited_items: Array.isArray(sessionMeta.visited_items)
                      ? sessionMeta.visited_items
                      : undefined,
                    inter_agent: sessionMeta.inter_agent || undefined,
                    ...(sessionMeta.delegate_proposal_id
                      ? { delegate_proposal_id: sessionMeta.delegate_proposal_id }
                      : {}),
                  }
                : {}),
            },
        skipSupersede: true,
      },
      client
    );

    const updatedItem = await this.getItem(item.id, client);
    return { item: updatedItem, session, message: msg, supersededProposals };
  }

  async enqueueSession(options = {}) {
    return withTransaction(this.pool, (client) => this._enqueueSessionWithClient(client, options));
  }

  async listSessions({ itemId, status, runnerId, parentOnly = false, limit = 50 } = {}) {
    const clauses = [];
    const params = [];
    if (itemId) {
      params.push(itemId);
      clauses.push(`LOWER(item_id) = LOWER($${params.length})`);
    }
    if (status) {
      params.push(status);
      clauses.push(`status = $${params.length}`);
    }
    if (runnerId) {
      params.push(String(runnerId));
      clauses.push(`runner_id = $${params.length}`);
    }
    if (parentOnly) {
      clauses.push('parent_session_id IS NULL');
    }
    params.push(Math.min(200, Math.max(1, Number(limit || 50))));
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.pool.query(
      `SELECT * FROM agent_sessions ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
      params
    );
    return res.rows.map(mapSessionRow);
  }

  async listStaleRunnerSessions({ staleBefore, limit = 100 } = {}) {
    const cutoffMs =
      staleBefore instanceof Date
        ? staleBefore.getTime()
        : typeof staleBefore === 'number'
          ? staleBefore
          : Date.parse(String(staleBefore || ''));
    if (!Number.isFinite(cutoffMs)) return [];
    const staleBeforeIso = new Date(cutoffMs).toISOString();
    const safeLimit = Math.min(200, Math.max(1, Math.floor(Number(limit || 100))));
    const res = await this.pool.query(
      `SELECT s.*, r.last_heartbeat_at AS runner_last_heartbeat_at, r.name AS runner_name
       FROM agent_sessions s
       INNER JOIN runners r ON r.id = s.runner_id
       WHERE s.parent_session_id IS NULL
         AND s.status IN ('running', 'waiting_approval')
         AND s.runner_id IS NOT NULL
         AND r.last_heartbeat_at < $1::timestamptz
       ORDER BY s.started_at ASC NULLS LAST, s.created_at ASC
       LIMIT $2`,
      [staleBeforeIso, safeLimit]
    );
    return res.rows.map((row) => ({
      ...mapSessionRow(row),
      runner_last_heartbeat_at:
        row.runner_last_heartbeat_at instanceof Date
          ? row.runner_last_heartbeat_at.toISOString()
          : row.runner_last_heartbeat_at || null,
      runner_name: row.runner_name || '',
    }));
  }

  async getSession(sessionId) {
    const res = await this.pool.query('SELECT * FROM agent_sessions WHERE id = $1', [sessionId]);
    return mapSessionRow(res.rows[0]);
  }

  async requestCancelSession(sessionId, { force = false } = {}) {
    return withTransaction(this.pool, async (client) => {
      const res = await client.query('SELECT * FROM agent_sessions WHERE id = $1 FOR UPDATE', [
        sessionId,
      ]);
      const row = res.rows[0];
      if (!row) throw new Error(`Session "${sessionId}" not found.`);

      if (row.status === 'queued') {
        const upd = await client.query(
          `UPDATE agent_sessions
           SET status = 'cancelled', cancel_requested = TRUE, finished_at = NOW(), updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [sessionId]
        );
        const msg = await this.addMessage(
          {
            itemId: row.item_id,
            sessionId,
            senderType: 'system',
            senderName: 'Handoff',
            kind: 'status_change',
            content: 'Queued dispatch cancelled before start.',
            metadata: { status: 'cancelled' },
          },
          client
        );
        return { session: mapSessionRow(upd.rows[0]), message: msg, forced: false };
      }

      if (row.status === 'running' || row.status === 'waiting_approval') {
        const shouldForce = Boolean(force || row.cancel_requested);
        const upd = await client.query(
          shouldForce
            ? `UPDATE agent_sessions
               SET status = 'cancelled', cancel_requested = TRUE, finished_at = NOW(), updated_at = NOW()
               WHERE id = $1
               RETURNING *`
            : `UPDATE agent_sessions
               SET cancel_requested = TRUE, updated_at = NOW()
               WHERE id = $1
               RETURNING *`,
          [sessionId]
        );
        // Auto-cancel any pending ACP permission proposals for this session
        const cancelledProps = await client.query(
          `UPDATE proposals
           SET status = 'rejected',
               payload = jsonb_set(
                 COALESCE(payload, '{}'::jsonb),
                 '{resolution}',
                 $2::jsonb,
                 TRUE
               ),
               decision_note = 'Cancelled by user stop request',
               resolved_at = NOW()
           WHERE session_id = $1
             AND status = 'pending'
             AND payload->>'kind' = 'acp_permission'
           RETURNING id, message_id`,
          [
            sessionId,
            JSON.stringify({
              outcome: 'cancelled',
              optionId: '',
              optionName: 'Cancelled',
              optionKind: 'cancelled',
              decidedBy: 'user',
              decidedAt: new Date().toISOString(),
            }),
          ]
        );
        for (const cp of cancelledProps.rows) {
          if (cp.message_id) {
            await client.query(
              `UPDATE messages
               SET metadata = jsonb_set(metadata, '{status}', '"rejected"'::jsonb)
               WHERE id = $1`,
              [cp.message_id]
            );
          }
        }
        const msg = await this.addMessage(
          {
            itemId: row.item_id,
            sessionId,
            senderType: 'system',
            senderName: 'Handoff',
            kind: 'status_change',
            content: shouldForce
              ? 'Session force-stopped by user.'
              : 'Stop requested — signalling runner to halt the agent.',
            metadata: shouldForce
              ? { status: 'cancelled', cancel_requested: true, forced: true }
              : { cancel_requested: true },
          },
          client
        );
        return {
          session: mapSessionRow(upd.rows[0]),
          message: msg,
          cancelledProposalIds: cancelledProps.rows.map((r) => r.id),
          forced: shouldForce,
        };
      }

      return { session: mapSessionRow(row), message: null, forced: false };
    });
  }

  async getAgentContextSnapshot(projectSlug, client = this.pool, excludeSessionId = null) {
    const isWorkspace = projectSlug === 'general';
    const [projectsRes, itemsRes, activeSessRes, proposalsRes] = await Promise.all([
      client.query(
        'SELECT slug, name, repo, default_branch FROM projects ORDER BY CASE WHEN slug = $1 THEN 0 ELSE 1 END, name ASC',
        ['general']
      ),
      isWorkspace
        ? client.query(
            `SELECT id, project_slug, type, title, status, priority, code_branch, updated_at
             FROM items
             WHERE type NOT IN ('agent', 'qa_agent')
             ORDER BY
               CASE status WHEN 'in_progress' THEN 0 WHEN 'todo' THEN 1 WHEN 'backlog' THEN 2 ELSE 3 END,
               CASE priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
               updated_at DESC
             LIMIT 60`
          )
        : client.query(
            `SELECT id, project_slug, type, title, status, priority, code_branch, updated_at
             FROM items
             WHERE project_slug = $1 AND type NOT IN ('agent', 'qa_agent')
             ORDER BY
               CASE status WHEN 'in_progress' THEN 0 WHEN 'todo' THEN 1 WHEN 'backlog' THEN 2 ELSE 3 END,
               CASE priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END,
               updated_at DESC
             LIMIT 50`,
            [projectSlug]
          ),
      isWorkspace
        ? client.query(
            `SELECT s.id, s.item_id, s.project_slug, s.action, s.status, s.started_at, i.title AS item_title, i.type AS item_type
             FROM agent_sessions s
             JOIN items i ON i.id = s.item_id
             WHERE s.parent_session_id IS NULL
               AND s.status IN ('queued', 'running', 'waiting_approval')
               AND ($1::uuid IS NULL OR s.id <> $1::uuid)
             ORDER BY s.created_at DESC
             LIMIT 25`,
            [excludeSessionId || null]
          )
        : client.query(
            `SELECT s.id, s.item_id, s.project_slug, s.action, s.status, s.started_at, i.title AS item_title, i.type AS item_type
             FROM agent_sessions s
             JOIN items i ON i.id = s.item_id
             WHERE s.project_slug = $1
               AND s.parent_session_id IS NULL
               AND s.status IN ('queued', 'running', 'waiting_approval')
               AND ($2::uuid IS NULL OR s.id <> $2::uuid)
             ORDER BY s.created_at DESC
             LIMIT 15`,
            [projectSlug, excludeSessionId || null]
          ),
      isWorkspace
        ? client.query(
            `SELECT p.id, p.item_id, p.mode, p.title, p.created_at, i.project_slug
             FROM proposals p
             LEFT JOIN items i ON i.id = p.item_id
             WHERE p.status = 'pending'
             ORDER BY p.created_at DESC
             LIMIT 20`
          )
        : client.query(
            `SELECT p.id, p.item_id, p.mode, p.title, p.created_at, i.project_slug
             FROM proposals p
             LEFT JOIN items i ON i.id = p.item_id
             WHERE p.status = 'pending'
               AND (i.project_slug = $1 OR p.payload->>'project' = $1)
             ORDER BY p.created_at DESC
             LIMIT 15`,
            [projectSlug]
          ),
    ]);

    const items = itemsRes.rows.map((r) => ({
      id: r.id,
      project: r.project_slug,
      type: r.type,
      title: r.title,
      status: r.status,
      priority: r.priority,
      code_branch: r.code_branch || '',
    }));

    const countsByStatus = { backlog: 0, todo: 0, in_progress: 0, done: 0, wont_fix: 0 };
    const countsByProject = {};
    for (const it of items) {
      if (countsByStatus[it.status] !== undefined) countsByStatus[it.status]++;
      if (!countsByProject[it.project]) {
        countsByProject[it.project] = { open: 0, in_progress: 0, todo: 0, backlog: 0, done: 0 };
      }
      if (countsByProject[it.project][it.status] !== undefined) {
        countsByProject[it.project][it.status]++;
      }
      if (it.status !== 'done' && it.status !== 'wont_fix') {
        countsByProject[it.project].open++;
      }
    }

    return {
      scope: isWorkspace ? 'workspace' : 'project',
      projects: projectsRes.rows.map((p) => ({
        slug: p.slug,
        name: p.name,
        repo: p.repo || '',
        default_branch: p.default_branch || 'main',
        counts: countsByProject[p.slug] || { open: 0, in_progress: 0, todo: 0, backlog: 0, done: 0 },
      })),
      countsByStatus,
      openItems: items.filter((i) => i.status !== 'done' && i.status !== 'wont_fix').slice(0, 30),
      activeSessions: activeSessRes.rows.map((s) => ({
        id: s.id,
        item_id: s.item_id,
        item_title: s.item_title || '',
        item_type: s.item_type || '',
        project: s.project_slug,
        action: s.action,
        status: s.status,
      })),
      pendingProposals: proposalsRes.rows.map((p) => ({
        id: p.id,
        item_id: p.item_id || '',
        project: p.project_slug || '',
        mode: p.mode,
        title: p.title,
      })),
    };
  }

  /**
   * List unread `agent_note` messages for an item since the highest `bus_read_note_max_id`
   * watermark persisted on completed non-ephemeral parent sessions.
   * Never falls back to `finished_at` so mid-run notes arriving during 0-note runs are preserved,
   * and failed/cancelled/ephemeral sessions never advance the watermark.
   */
  async listUnreadAgentNotes(itemId, client = this.pool) {
    const res = await client.query(
      `SELECT * FROM messages
       WHERE item_id = $1
         AND kind = 'agent_note'
         AND id > COALESCE(
           (
             SELECT MAX((metadata->>'bus_read_note_max_id')::bigint)
             FROM agent_sessions
             WHERE item_id = $1
               AND parent_session_id IS NULL
               AND status = 'completed'
               AND COALESCE(metadata->>'ephemeral', '') <> 'true'
               AND metadata ? 'bus_read_note_max_id'
               AND (metadata->>'bus_read_note_max_id') ~ '^[0-9]+$'
           ),
           0
         )
       ORDER BY id ASC
       LIMIT 20`,
      [itemId]
    );
    return res.rows.map(mapMessageRow);
  }

  async countBusEventsForSession(sourceSessionId) {
    const sid = String(sourceSessionId || '').trim();
    if (!sid) return { asks: 0, notifies: 0, delegates: 0 };
    const [notifiesRes, asksRes, directDelegatesRes, proposalDelegatesRes] = await Promise.all([
      this.pool.query(
        `SELECT COUNT(*)::int AS cnt
         FROM messages
         WHERE kind = 'agent_note'
           AND metadata ? 'source_session_id'
           AND metadata->>'source_session_id' = $1`,
        [sid]
      ),
      this.pool.query(
        `SELECT COUNT(*)::int AS cnt
         FROM agent_sessions
         WHERE metadata ? 'source_session_id'
           AND metadata->>'source_session_id' = $1
           AND COALESCE(metadata->>'ephemeral', '') = 'true'`,
        [sid]
      ),
      this.pool.query(
        `SELECT COUNT(*)::int AS cnt
         FROM agent_sessions
         WHERE metadata ? 'source_session_id'
           AND metadata->>'source_session_id' = $1
           AND COALESCE(metadata->>'bus_kind', '') = 'agent_delegate'
           AND NOT (metadata ? 'delegate_proposal_id')`,
        [sid]
      ),
      this.pool.query(
        `SELECT COUNT(*)::int AS cnt
         FROM proposals
         WHERE mode = 'dispatch'
           AND payload ? 'inter_agent'
           AND payload->'inter_agent'->>'source_session_id' = $1`,
        [sid]
      ),
    ]);
    return {
      notifies: Number(notifiesRes.rows[0]?.cnt || 0),
      asks: Number(asksRes.rows[0]?.cnt || 0),
      delegates:
        Number(directDelegatesRes.rows[0]?.cnt || 0) +
        Number(proposalDelegatesRes.rows[0]?.cnt || 0),
    };
  }

  async getSessionAnswerMessage(sessionId) {
    const res = await this.pool.query(
      `SELECT * FROM messages
       WHERE session_id = $1 AND kind = 'agent_answer'
       ORDER BY id DESC
       LIMIT 1`,
      [sessionId]
    );
    return res.rows[0] ? mapMessageRow(res.rows[0]) : null;
  }

  /**
   * Atomically claim the next queued session that this runner can execute.
   * Enforces per-item serialization and per-project mutation serialization across ALL runners,
   * while allowing read-only Project/Workspace Agent chats (type='agent' AND sandbox=TRUE)
   * to run concurrently with active feature/bug sessions in the same repo, and exempting
   * ephemeral read-only asks (type='agent' AND sandbox=TRUE AND metadata.ephemeral='true')
   * from the per-item `active_same` lock in both directions to prevent cross-chain deadlocks
   * and user-chat starvation.
   */
  async claimNextSession({
    runnerId,
    projects = null,
    harnesses = null,
    cwdByProject = {},
    askOnly = false,
    excludeAsk = false,
    forceApproval = false,
    parallelWorktreesEnabled = true,
  }) {
    return withTransaction(this.pool, async (client) => {
      await client.query(`SELECT pg_advisory_xact_lock(hashtext('handoff_claim_scheduler'))`);
      const worktreeSettings = await this.getWorktreeSettings(client);

      const params = [];
      let projectFilter = '';
      if (Array.isArray(projects) && projects.length > 0) {
        params.push(projects);
        projectFilter = `AND s.project_slug = ANY($${params.length}::text[])`;
      }
      let harnessFilter = '';
      if (Array.isArray(harnesses) && harnesses.length > 0) {
        const cleanHarnesses = harnesses.map((h) => normalizeHarnessId(h)).filter(Boolean);
        if (cleanHarnesses.length > 0) {
          params.push(cleanHarnesses);
          harnessFilter = `AND s.harness = ANY($${params.length}::text[])`;
        }
      }

      const cleanRunnerId = String(runnerId || '').trim();
      params.push(cleanRunnerId);
      const runnerFilter = `AND (s.target_runner_id = '' OR s.target_runner_id = $${params.length})`;

      const ephemeralAskExpr = `(i.type = 'agent' AND s.sandbox = TRUE AND COALESCE(s.metadata->>'ephemeral', '') = 'true')`;
      let askFilter = '';
      if (askOnly) {
        askFilter = `AND ${ephemeralAskExpr}`;
      } else if (excludeAsk) {
        askFilter = `AND NOT ${ephemeralAskExpr}`;
      }

      const pickRes = await client.query(
        `SELECT s.*
         FROM agent_sessions s
         JOIN items i ON i.id = s.item_id
         WHERE s.status = 'queued'
           AND s.parent_session_id IS NULL
           AND s.cancel_requested = FALSE
           ${projectFilter}
           ${harnessFilter}
           ${runnerFilter}
           ${askFilter}
           AND (
             ${ephemeralAskExpr}
             OR NOT EXISTS (
               SELECT 1 FROM agent_sessions active_same
               JOIN items active_same_item ON active_same_item.id = active_same.item_id
               WHERE active_same.item_id = s.item_id
                 AND active_same.parent_session_id IS NULL
                 AND active_same.status IN ('running', 'waiting_approval')
                 AND NOT (
                   active_same_item.type = 'agent'
                   AND active_same.sandbox = TRUE
                   AND COALESCE(active_same.metadata->>'ephemeral', '') = 'true'
                 )
             )
           )
         ORDER BY s.created_at ASC
         FOR UPDATE OF s SKIP LOCKED
         LIMIT 50`,
        params
      );

      const candidateRows = pickRes.rows || [];
      if (candidateRows.length === 0) return null;

      const candidateProjects = Array.from(
        new Set(candidateRows.map((r) => String(r.project_slug || '').trim()).filter(Boolean))
      );
      const candidateItemIds = Array.from(
        new Set(candidateRows.map((r) => String(r.item_id || '').trim()).filter(Boolean))
      );

      const activeRes = await client.query(
        `SELECT a.id, a.item_id, a.project_slug, a.parent_session_id, a.action, a.status, a.sandbox, a.metadata, a.created_at, a.started_at,
                ai.type AS item_type, ai.title AS item_title, ai.code_branch AS item_code_branch
         FROM agent_sessions a
         JOIN items ai ON ai.id = a.item_id
         WHERE a.parent_session_id IS NULL
           AND a.status IN ('running', 'waiting_approval')
           AND a.project_slug = ANY($1::text[])
         ORDER BY a.created_at ASC`,
        [candidateProjects]
      );
      const activeEntries = (activeRes.rows || []).map((row) => ({
        session: {
          id: row.id,
          item_id: row.item_id,
          project: row.project_slug,
          project_slug: row.project_slug,
          parent_session_id: row.parent_session_id || null,
          action: row.action,
          status: row.status,
          sandbox: Boolean(row.sandbox),
          metadata: row.metadata || {},
          created_at: row.created_at,
          started_at: row.started_at,
        },
        item: {
          id: row.item_id,
          project: row.project_slug,
          type: row.item_type,
          title: row.item_title || '',
          code_branch: row.item_code_branch || '',
        },
      }));

      const candItemsRes = await client.query(
        `SELECT id, project_slug, type, title, code_branch
         FROM items
         WHERE id = ANY($1::text[])`,
        [candidateItemIds]
      );
      const candItemsById = new Map();
      for (const row of candItemsRes.rows || []) {
        candItemsById.set(row.id, {
          id: row.id,
          project: row.project_slug,
          type: row.type,
          title: row.title || '',
          code_branch: row.code_branch || '',
        });
      }

      const candProjectsRes = await client.query(
        `SELECT slug, default_branch
         FROM projects
         WHERE slug = ANY($1::text[])`,
        [candidateProjects]
      );
      const candProjectsBySlug = new Map();
      for (const row of candProjectsRes.rows || []) {
        candProjectsBySlug.set(row.slug, {
          slug: row.slug,
          default_branch: row.default_branch || 'main',
        });
      }

      let picked = null;
      let pickedDecision = null;
      for (const candRow of candidateRows) {
        const mappedCand = mapSessionRow(candRow);
        const candItem = candItemsById.get(mappedCand.item_id) || null;
        const candProject = candProjectsBySlug.get(mappedCand.project) || null;
        const decision = evaluateClaimCandidate({
          candidate: mappedCand,
          item: candItem,
          project: candProject,
          activeSessions: activeEntries,
          worktreeSettings,
          parallelWorktreesEnabled: Boolean(parallelWorktreesEnabled),
        });
        if (decision.eligible) {
          picked = candRow;
          pickedDecision = decision;
          break;
        }
      }
      if (!picked) return null;

      if (runnerId) {
        await client.query(
          `INSERT INTO runners (id, name, status, last_heartbeat_at)
           VALUES ($1, $1, 'online', NOW())
           ON CONFLICT (id) DO NOTHING`,
          [runnerId]
        );
      }

      const cwd = cwdByProject[picked.project_slug] || '';
      const updRes = pickedDecision?.metadataPatch
        ? await client.query(
            `UPDATE agent_sessions
             SET status = 'running',
                 runner_id = $2,
                 cwd = $3,
                 metadata = $4::jsonb,
                 started_at = NOW(),
                 updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [
              picked.id,
              runnerId || null,
              cwd,
              JSON.stringify({
                ...(picked.metadata && typeof picked.metadata === 'object' ? picked.metadata : {}),
                ...pickedDecision.metadataPatch,
              }),
            ]
          )
        : await client.query(
            `UPDATE agent_sessions
             SET status = 'running',
                 runner_id = $2,
                 cwd = $3,
                 started_at = NOW(),
                 updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [picked.id, runnerId || null, cwd]
          );

      const session = mapSessionRow(updRes.rows[0]);
      const isEphemeral = Boolean(session.metadata?.ephemeral === true);
      const itemRes = await client.query('SELECT * FROM items WHERE id = $1', [session.item_id]);
      const projRes = await client.query('SELECT * FROM projects WHERE slug = $1', [
        session.project,
      ]);

      const recentMsgs = await client.query(
        `SELECT * FROM messages
         WHERE item_id = $1 AND kind NOT IN ('tool_call', 'tool_result', 'thought', 'agent_note', 'agent_ask', 'agent_answer')
         ORDER BY id DESC
         LIMIT 20`,
        [session.item_id]
      );

      const unreadAgentNotes = isEphemeral
        ? []
        : await this.listUnreadAgentNotes(session.item_id, client);
      const maxUnreadNoteId =
        unreadAgentNotes.length > 0
          ? Math.max(...unreadAgentNotes.map((n) => Number(n.id) || 0))
          : 0;

      const item = mapItemRow(itemRes.rows[0]);
      const project = mapProjectRow(projRes.rows[0]);
      const activeSiblings = buildActiveSiblingsSnapshot({
        activeSessions: activeEntries,
        claimedProject: session.project,
        claimedItemId: session.item_id,
        claimedIsAgent: isSystemChannelItem(item),
        claimedIsEphemeral: isEphemeral,
      });
      let projectContext = null;
      let dispatchPolicy = 'approval';
      if (item && item.type === ITEM_AGENT_TYPE) {
        projectContext = await this.getAgentContextSnapshot(item.project, client, session.id);
        dispatchPolicy = await this.getEffectiveDispatchPolicy(item.project, client, {
          forceApproval,
        });
      }

      const harnessSettings = await this.getHarnessSettings(client);
      const modelSettings = await this.getModelSettings(client);

      const sessionHarness = normalizeHarnessId(
        session.harness || harnessSettings.defaultHarness,
        DEFAULT_HARNESS_ID
      );
      const hasRecordedSource = Boolean(session.metadata?.model_source);
      const explicitModel =
        session.metadata?.explicit_model ||
        (session.metadata?.model_source === 'dispatch' ? session.model : '') ||
        (!hasRecordedSource && session.model ? session.model : '');
      const resolvedModelInfo = resolveEffectiveModel({
        explicitModel,
        stickyModel: item?.chat_model || '',
        stickyHarness: item?.chat_pref_harness || '',
        harness: sessionHarness,
        defaultHarness: harnessSettings.defaultHarness,
        action: session.action,
        isAgent: item?.type === ITEM_AGENT_TYPE,
        project,
        projectSlug: session.project || item?.project || '',
        modelSettings,
        harnessSettings,
      });

      const hasRecordedEffortSource = Boolean(session.metadata?.effort_source);
      const explicitEffort =
        session.metadata?.explicit_effort ||
        (session.metadata?.effort_source === 'dispatch' ? session.reasoning_effort : '') ||
        (!hasRecordedEffortSource && session.reasoning_effort ? session.reasoning_effort : '');
      const resolvedEffortInfo = resolveEffectiveEffort({
        explicitEffort,
        stickyEffort: item?.chat_effort || '',
        stickyHarness: item?.chat_pref_harness || '',
        harness: sessionHarness,
        defaultHarness: harnessSettings.defaultHarness,
        action: session.action,
        isAgent: item?.type === ITEM_AGENT_TYPE,
        project,
        projectSlug: session.project || item?.project || '',
        modelSettings,
        harnessSettings,
      });

      let claimedSession = session;
      const modelOrSourceChanged =
        resolvedModelInfo.model !== (session.model || '') ||
        resolvedModelInfo.source !== (session.metadata?.model_source || '');
      const effortOrSourceChanged =
        resolvedEffortInfo.effort !== (session.reasoning_effort || '') ||
        resolvedEffortInfo.source !== (session.metadata?.effort_source || '');
      const busWatermarkChanged =
        !isEphemeral &&
        maxUnreadNoteId > 0 &&
        Number(session.metadata?.bus_read_note_max_id || 0) !== maxUnreadNoteId;
      if (modelOrSourceChanged || effortOrSourceChanged || busWatermarkChanged) {
        const nextMeta = {
          ...(session.metadata && typeof session.metadata === 'object' ? session.metadata : {}),
          model_source: resolvedModelInfo.source,
          effort_source: resolvedEffortInfo.source,
          ...(busWatermarkChanged ? { bus_read_note_max_id: maxUnreadNoteId } : {}),
        };
        const modelUpdRes = await client.query(
          `UPDATE agent_sessions
           SET model = $2,
               metadata = $3::jsonb,
               reasoning_effort = $4,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [session.id, resolvedModelInfo.model, JSON.stringify(nextMeta), resolvedEffortInfo.effort]
        );
        if (modelUpdRes.rows[0]) {
          claimedSession = mapSessionRow(modelUpdRes.rows[0]);
        }
      }

      const orchestratorModels = resolveOrchestratorSubagentModels({
        harness: sessionHarness,
        defaultHarness: harnessSettings.defaultHarness,
        modelSettings,
      });

      return {
        session: claimedSession,
        item,
        project,
        recentMessages: recentMsgs.rows.reverse().map(mapMessageRow),
        unreadAgentNotes,
        activeSiblings,
        worktreeSettings,
        projectContext,
        dispatchPolicy,
        harnessSettings,
        modelSettings,
        resolvedModels: {
          model: resolvedModelInfo.model,
          source: resolvedModelInfo.source,
          effort: resolvedEffortInfo.effort,
          effortSource: resolvedEffortInfo.source,
          actionKey: resolvedModelInfo.actionKey,
          harness: sessionHarness,
          researchModel: orchestratorModels.researchModel,
          reviewModel: orchestratorModels.reviewModel,
          researchModelSource: orchestratorModels.sources.researchModel,
          reviewModelSource: orchestratorModels.sources.reviewModel,
        },
      };
    });
  }

  async upsertSubagentSession({
    parentSessionId,
    subagentKey,
    role = 'subagent',
    harness = '',
    model = '',
    status = 'running',
    agyConversationId = '',
    externalSessionId = '',
    summary = '',
    usage = null,
    durationMs = 0,
  }) {
    const parent = await this.getSession(parentSessionId);
    if (!parent) throw new Error(`Parent session "${parentSessionId}" not found.`);

    const effectiveHarness = normalizeHarnessId(harness || parent.harness, DEFAULT_HARNESS_ID);
    const extId = String(externalSessionId || agyConversationId || '').trim();
    const agyId = effectiveHarness === DEFAULT_HARNESS_ID ? extId : String(agyConversationId || '').trim();
    const safeStatus = VALID_SESSION_STATUSES.includes(status) ? status : 'running';
    const existingRes = await this.pool.query(
      `SELECT * FROM agent_sessions
       WHERE parent_session_id = $1 AND metadata->>'subagent_key' = $2
       LIMIT 1`,
      [parentSessionId, String(subagentKey)]
    );

    const metaPatch = {
      subagent_key: String(subagentKey),
      ...(summary ? { summary } : {}),
    };

    if (existingRes.rows[0]) {
      const prev = existingRes.rows[0];
      const nextMeta = { ...(prev.metadata || {}), ...metaPatch };
      const finishedClause =
        safeStatus === 'completed' || safeStatus === 'failed' || safeStatus === 'cancelled'
          ? 'COALESCE(finished_at, NOW())'
          : 'finished_at';
      const upd = await this.pool.query(
        `UPDATE agent_sessions
         SET status = $2,
             external_session_id = CASE WHEN $3 <> '' THEN $3 ELSE external_session_id END,
             agy_conversation_id = CASE WHEN $4 <> '' THEN $4 ELSE agy_conversation_id END,
             model = CASE WHEN $5 <> '' THEN $5 ELSE model END,
             input_tokens = GREATEST(input_tokens, $6),
             output_tokens = GREATEST(output_tokens, $7),
             cache_read_tokens = GREATEST(cache_read_tokens, $8),
             total_tokens = GREATEST(total_tokens, $9),
             duration_ms = GREATEST(duration_ms, $10),
             metadata = $11::jsonb,
             finished_at = ${finishedClause},
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          prev.id,
          safeStatus,
          extId,
          agyId,
          String(model || ''),
          Number(usage?.input_tokens || 0),
          Number(usage?.output_tokens || 0),
          Number(usage?.cache_read_tokens || 0),
          Number(usage?.total_tokens || 0),
          Number(durationMs || 0),
          JSON.stringify(nextMeta),
        ]
      );
      return mapSessionRow(upd.rows[0]);
    }

    const id = crypto.randomUUID();
    const ins = await this.pool.query(
      `INSERT INTO agent_sessions (
        id, item_id, project_slug, parent_session_id, runner_id, harness, external_session_id, agy_conversation_id,
        role, model, action, status, input_tokens, output_tokens, cache_read_tokens,
        total_tokens, duration_ms, metadata, started_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'subagent',$11,$12,$13,$14,$15,$16,$17::jsonb,NOW())
      RETURNING *`,
      [
        id,
        parent.item_id,
        parent.project,
        parentSessionId,
        parent.runner_id,
        effectiveHarness,
        extId,
        agyId,
        String(role || 'subagent'),
        String(model || ''),
        safeStatus,
        Number(usage?.input_tokens || 0),
        Number(usage?.output_tokens || 0),
        Number(usage?.cache_read_tokens || 0),
        Number(usage?.total_tokens || 0),
        Number(durationMs || 0),
        JSON.stringify(metaPatch),
      ]
    );
    return mapSessionRow(ins.rows[0]);
  }

  async updateSessionRuntime(
    sessionId,
    { pid, agyConversationId, externalSessionId, model = '', reasoningEffort = '', effort = '', cwd, metadata } = {}
  ) {
    const existing = await this.getSession(sessionId);
    if (!existing) throw new Error(`Session "${sessionId}" not found.`);
    const nextMeta = metadata ? { ...(existing.metadata || {}), ...metadata } : existing.metadata || {};
    const effectiveHarness = normalizeHarnessId(existing.harness, DEFAULT_HARNESS_ID);
    const extId = String(externalSessionId || agyConversationId || '').trim();
    const agyId = effectiveHarness === DEFAULT_HARNESS_ID ? extId : String(agyConversationId || '').trim();
    const resolvedModel = String(model || '').trim();
    const resolvedEffort = cleanReasoningEffort(reasoningEffort || effort);

    const res = resolvedEffort
      ? await this.pool.query(
          `UPDATE agent_sessions
           SET pid = COALESCE($2, pid),
               external_session_id = CASE WHEN $3 <> '' THEN $3 ELSE external_session_id END,
               agy_conversation_id = CASE WHEN $4 <> '' THEN $4 ELSE agy_conversation_id END,
               cwd = CASE WHEN $5 <> '' THEN $5 ELSE cwd END,
               metadata = $6::jsonb,
               model = CASE WHEN $7 <> '' THEN $7 ELSE model END,
               reasoning_effort = CASE WHEN $8 <> '' THEN $8 ELSE reasoning_effort END,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [
            sessionId,
            pid !== undefined ? pid : null,
            extId,
            agyId,
            String(cwd || ''),
            JSON.stringify(nextMeta),
            resolvedModel,
            resolvedEffort,
          ]
        )
      : await this.pool.query(
          `UPDATE agent_sessions
           SET pid = COALESCE($2, pid),
               external_session_id = CASE WHEN $3 <> '' THEN $3 ELSE external_session_id END,
               agy_conversation_id = CASE WHEN $4 <> '' THEN $4 ELSE agy_conversation_id END,
               cwd = CASE WHEN $5 <> '' THEN $5 ELSE cwd END,
               metadata = $6::jsonb,
               model = CASE WHEN $7 <> '' THEN $7 ELSE model END,
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [
            sessionId,
            pid !== undefined ? pid : null,
            extId,
            agyId,
            String(cwd || ''),
            JSON.stringify(nextMeta),
            resolvedModel,
          ]
        );

    const isEphemeral = existing.metadata?.ephemeral === true;
    if (extId && !isEphemeral) {
      await this.pool.query(
        'UPDATE items SET chat_id = $2, chat_harness = $3, updated_at = NOW() WHERE id = $1',
        [existing.item_id, extId, effectiveHarness]
      );
    }

    const reportedWorktreeBranch = normalizeBranchKey(metadata?.worktree_branch || '');
    const isWritableWorktree =
      !isEphemeral &&
      String(nextMeta.worktree_mode || '').trim().toLowerCase() === 'worktree' &&
      nextMeta.worktree_detached !== true &&
      String(nextMeta.worktree_detached || '').trim().toLowerCase() !== 'true' &&
      ['orchestrate', 'work', 'message'].includes(String(existing.action || '').trim().toLowerCase());
    if (isWritableWorktree && reportedWorktreeBranch) {
      await this.pool.query(
        `UPDATE items
         SET code_branch = $2, updated_at = NOW()
         WHERE id = $1 AND COALESCE(TRIM(code_branch), '') = ''`,
        [existing.item_id, reportedWorktreeBranch]
      );
    }

    return mapSessionRow(res.rows[0]);
  }

  async completeSession(
    sessionId,
    {
      status = 'completed',
      exitCode = 0,
      agyConversationId = '',
      externalSessionId = '',
      model = '',
      reasoningEffort = '',
      effort = '',
      usage = null,
      numTurns = 0,
      durationMs = 0,
      metadata = {},
      busAnswer = '',
    } = {}
  ) {
    const safeStatus = VALID_SESSION_STATUSES.includes(status) ? status : 'completed';
    return withTransaction(this.pool, async (client) => {
      const prevRes = await client.query('SELECT * FROM agent_sessions WHERE id = $1 FOR UPDATE', [
        sessionId,
      ]);
      const prev = prevRes.rows[0];
      if (!prev) {
        const err = new Error(`Session "${sessionId}" not found.`);
        err.status = 404;
        throw err;
      }

      // Idempotency & cancel-protection guard: never overwrite an already-terminal session
      if (['completed', 'failed', 'cancelled'].includes(prev.status)) {
        const mappedExisting = mapSessionRow(prev);
        mappedExisting.alreadyFinal = true;
        return mappedExisting;
      }

      const effectiveHarness = normalizeHarnessId(prev.harness, DEFAULT_HARNESS_ID);
      const extId = String(externalSessionId || agyConversationId || '').trim();
      const agyId = effectiveHarness === DEFAULT_HARNESS_ID ? extId : String(agyConversationId || '').trim();
      const resolvedModel = String(model || '').trim();
      const resolvedEffort = cleanReasoningEffort(reasoningEffort || effort);
      const isEphemeral = prev.metadata?.ephemeral === true;
      const nextMeta = { ...(prev.metadata || {}), ...(metadata || {}) };
      if (isEphemeral && typeof busAnswer === 'string' && busAnswer.trim()) {
        nextMeta.bus_answer = truncateBusAnswer(busAnswer, MAX_BUS_ANSWER_CHARS);
      }
      const updRes = await client.query(
        `UPDATE agent_sessions
         SET status = $2,
             exit_code = $3,
             external_session_id = CASE WHEN $4 <> '' THEN $4 ELSE external_session_id END,
             agy_conversation_id = CASE WHEN $5 <> '' THEN $5 ELSE agy_conversation_id END,
             input_tokens = $6,
             output_tokens = $7,
             thinking_tokens = $8,
             cache_read_tokens = $9,
             total_tokens = $10,
             num_turns = $11,
             duration_ms = $12,
             metadata = $13::jsonb,
             model = CASE WHEN $14 <> '' THEN $14 ELSE model END,
             reasoning_effort = CASE WHEN $15 <> '' THEN $15 ELSE reasoning_effort END,
             finished_at = NOW(),
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          sessionId,
          safeStatus,
          exitCode ?? null,
          extId,
          agyId,
          Number(usage?.input_tokens || prev.input_tokens || 0),
          Number(usage?.output_tokens || prev.output_tokens || 0),
          Number(usage?.thinking_tokens || prev.thinking_tokens || 0),
          Number(usage?.cache_read_tokens || prev.cache_read_tokens || 0),
          Number(usage?.total_tokens || prev.total_tokens || 0),
          Number(numTurns || prev.num_turns || 0),
          Number(durationMs || prev.duration_ms || 0),
          JSON.stringify(nextMeta),
          resolvedModel,
          resolvedEffort,
        ]
      );

      // Mark any still-running child sub-agents as completed/failed cleanly
      await client.query(
        `UPDATE agent_sessions
         SET status = CASE WHEN status = 'running' THEN $2 ELSE status END,
             finished_at = COALESCE(finished_at, NOW()),
             updated_at = NOW()
         WHERE parent_session_id = $1`,
        [sessionId, safeStatus === 'completed' ? 'completed' : safeStatus]
      );

      // Clean up any orphaned pending ACP permission prompts if the session ended
      const orphanedPerms = await client.query(
        `UPDATE proposals
         SET status = 'rejected',
             payload = jsonb_set(
               COALESCE(payload, '{}'::jsonb),
               '{resolution}',
               $2::jsonb,
               TRUE
             ),
             decision_note = 'Session ended before permission decision',
             resolved_at = NOW()
         WHERE session_id = $1
           AND status = 'pending'
           AND payload->>'kind' = 'acp_permission'
         RETURNING id, message_id`,
        [
          sessionId,
          JSON.stringify({
            outcome: 'cancelled',
            optionId: '',
            optionName: 'Session ended',
            optionKind: 'cancelled',
            decidedBy: 'system',
            decidedAt: new Date().toISOString(),
          }),
        ]
      );
      for (const op of orphanedPerms.rows) {
        if (op.message_id) {
          await client.query(
            `UPDATE messages
             SET metadata = jsonb_set(metadata, '{status}', '"rejected"'::jsonb)
             WHERE id = $1`,
            [op.message_id]
          );
        }
      }

      if (extId && !isEphemeral) {
        await client.query(
          'UPDATE items SET chat_id = $2, chat_harness = $3, updated_at = NOW() WHERE id = $1',
          [prev.item_id, extId, effectiveHarness]
        );
      }

      const mapped = mapSessionRow(updRes.rows[0]);
      if (orphanedPerms.rows.length > 0) {
        mapped.cancelledProposalIds = orphanedPerms.rows.map((r) => r.id);
      }
      return mapped;
    });
  }

  /**
   * Deterministically close a ticket (and any batch_items recorded in session.metadata)
   * after an `action === 'merge'` session completes and the runner verifies clean merged state.
   * Authoritative closable IDs are derived strictly from the server-side session record.
   */
  async autoCloseMergedItems({
    sessionId,
    note = '',
    codeBranch = '',
    codePr = '',
    author = 'system',
    verification = null,
  } = {}) {
    return withTransaction(this.pool, async (client) => {
      const sRes = await client.query('SELECT * FROM agent_sessions WHERE id = $1', [sessionId]);
      const sessRow = sRes.rows[0];
      if (!sessRow || sessRow.action !== 'merge') {
        return { closedItems: [], supersededProposals: [], messages: [] };
      }
      const sessMeta = sessRow.metadata && typeof sessRow.metadata === 'object' ? sessRow.metadata : {};
      const batchIds = normalizeBatchItems(sessMeta.batch_items);
      const seen = new Set();
      const targetIds = [];
      for (const rawId of [sessRow.item_id, ...batchIds]) {
        const clean = String(rawId || '').trim();
        if (!clean) continue;
        const key = clean.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        targetIds.push(clean);
      }

      const branchVal = String(codeBranch || sessMeta.source_branch || '').trim();
      const prVal = String(codePr || sessMeta.code_pr || '').trim();
      const targetBranch = String(sessMeta.target_branch || 'main').trim() || 'main';
      const completionNote =
        String(note || '').trim() ||
        `Merged ${branchVal || sessRow.item_id} into ${targetBranch}${prVal ? ` · PR: ${prVal}` : ''}. Auto-closed after verified merge completion.`;

      const closedItems = [];
      const supersededProposals = [];
      const messages = [];

      for (const candidateId of targetIds) {
        const item = await this.getItem(candidateId, client);
        if (!item || isSystemChannelItem(item) || CLOSED_ITEM_STATUSES.includes(item.status)) {
          continue;
        }
        const updated = await this.updateItem(
          item.id,
          {
            status: 'done',
            ...(branchVal ? { code_branch: branchVal } : {}),
            ...(prVal ? { code_pr: prVal } : {}),
            append_note: completionNote,
            author: String(author || 'system'),
          },
          client,
          { supersededOut: supersededProposals, appliedSessionId: sessRow.id }
        );
        closedItems.push(updated);

        const msg = await this.addMessage(
          {
            itemId: updated.id,
            sessionId: sessRow.id,
            senderType: 'system',
            senderName: 'Handoff Auto-Close',
            kind: 'text',
            content: completionNote,
            metadata: {
              action: 'merge',
              auto_closed: true,
              merge_session_id: sessRow.id,
              ...(verification ? { merge_verification: verification } : {}),
            },
            skipSupersede: true,
          },
          client
        );
        messages.push(msg);
      }

      return { closedItems, supersededProposals, messages };
    });
  }

  // ---- DB-Native Proposals ----

  async listProposals({ status = 'pending', itemId = null } = {}) {
    const clauses = [];
    const params = [];
    if (status && status !== 'all') {
      params.push(status);
      clauses.push(`status = $${params.length}`);
    }
    if (itemId) {
      params.push(itemId);
      clauses.push(`LOWER(item_id) = LOWER($${params.length})`);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.pool.query(
      `SELECT * FROM proposals ${where}
       ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC
       LIMIT 100`,
      params
    );

    const itemIds = [...new Set(res.rows.map((r) => r.item_id).filter(Boolean))];
    const itemMap = new Map();
    if (itemIds.length > 0) {
      const itemsRes = await this.pool.query('SELECT * FROM items WHERE id = ANY($1::text[])', [
        itemIds,
      ]);
      for (const r of itemsRes.rows) itemMap.set(r.id, mapItemRow(r));
    }

    return res.rows.map((r) => mapProposalRow(r, r.item_id ? itemMap.get(r.item_id) : null));
  }

  async getProposal(id) {
    const res = await this.pool.query('SELECT * FROM proposals WHERE id = $1', [id]);
    const row = res.rows[0];
    if (!row) return null;
    const item = row.item_id ? await this.getItem(row.item_id) : null;
    return mapProposalRow(row, item);
  }

  async createProposal(
    {
      mode = 'update',
      itemId = null,
      sessionId = null,
      title = '',
      summary = '',
      author = 'agent',
      payload = {},
      postChatMessage = true,
      allowInternalClarify = false,
    },
    existingClient = null
  ) {
    const safeMode = VALID_PROPOSAL_MODES.includes(mode) ? mode : 'update';

    const run = async (client) => {
      let resolvedItem = null;
      let normalizedPayload = { ...(payload || {}) };

      if (safeMode === 'dispatch') {
        const targetId = String(
          normalizedPayload.target_item_id || normalizedPayload.targetItemId || itemId || ''
        ).trim();
        if (!targetId) throw new Error('target_item_id is required for dispatch proposals.');
        const tRes = await client.query('SELECT * FROM items WHERE LOWER(id) = LOWER($1)', [
          targetId,
        ]);
        if (!tRes.rows[0]) throw new Error(`Target item "${targetId}" not found.`);
        const targetItem = mapItemRow(tRes.rows[0]);
        const reqAction = String(normalizedPayload.action || 'plan').trim();
        if (!VALID_DISPATCH_ACTIONS.includes(reqAction)) {
          throw new Error(
            `Invalid dispatch action "${reqAction}". Use: ${VALID_DISPATCH_ACTIONS.join(', ')}`
          );
        }
        const reqDeliveryPolicy = normalizeDeliveryPolicy(
          normalizedPayload.delivery_policy ?? normalizedPayload.deliveryPolicy,
          ''
        );
        const reqBatchItems = normalizeBatchItems(
          normalizedPayload.batch_items ?? normalizedPayload.batchItems
        );
        const hasValidSandbox = typeof normalizedPayload.sandbox === 'boolean';
        const rawDispatchMeta =
          normalizedPayload.metadata &&
          typeof normalizedPayload.metadata === 'object' &&
          !Array.isArray(normalizedPayload.metadata)
            ? { ...normalizedPayload.metadata }
            : null;
        const dispatchProfileCheck = validatePipelineProfileCandidates(
          normalizedPayload.pipeline_profile,
          normalizedPayload.pipelineProfile,
          rawDispatchMeta?.pipeline_profile,
          rawDispatchMeta?.pipelineProfile,
          rawDispatchMeta?.orchestration?.pipelineProfile,
          rawDispatchMeta?.orchestration?.pipeline_profile
        );
        if (!dispatchProfileCheck.ok) {
          throw createInvalidPipelineProfileError(dispatchProfileCheck.error);
        }
        const reqPipelineProfile = dispatchProfileCheck.value;
        if (rawDispatchMeta) {
          if (
            rawDispatchMeta.pipelineProfile !== undefined &&
            rawDispatchMeta.pipeline_profile === undefined
          ) {
            const metaProfile = normalizePipelineProfile(rawDispatchMeta.pipelineProfile, '');
            if (metaProfile) rawDispatchMeta.pipeline_profile = metaProfile;
          }
          delete rawDispatchMeta.pipelineProfile;
        }
        normalizedPayload = {
          ...normalizedPayload,
          target_item_id: targetItem.id,
          target_item_title: targetItem.title,
          target_project: targetItem.project,
          target_status: targetItem.status,
          action: reqAction,
          message: String(normalizedPayload.message || '').trim(),
          harness: normalizeHarnessId(normalizedPayload.harness || ''),
          model: String(normalizedPayload.model || '').trim(),
          effort: cleanReasoningEffort(
            normalizedPayload.effort ?? normalizedPayload.reasoning_effort ?? normalizedPayload.reasoningEffort ?? ''
          ),
          target_runner_id: String(
            normalizedPayload.target_runner_id ?? normalizedPayload.targetRunnerId ?? ''
          ).trim(),
          ...(reqDeliveryPolicy ? { delivery_policy: reqDeliveryPolicy } : {}),
          ...(reqPipelineProfile ? { pipeline_profile: reqPipelineProfile } : {}),
          ...(reqBatchItems.length > 0 ? { batch_items: reqBatchItems } : {}),
          ...(hasValidSandbox ? { sandbox: normalizedPayload.sandbox } : {}),
          ...(rawDispatchMeta ? { metadata: rawDispatchMeta } : {}),
        };
        if (!hasValidSandbox) delete normalizedPayload.sandbox;
        if (!rawDispatchMeta) delete normalizedPayload.metadata;
        if (!reqPipelineProfile) delete normalizedPayload.pipeline_profile;
        delete normalizedPayload.pipelineProfile;
        delete normalizedPayload.deliveryPolicy;
        delete normalizedPayload.batchItems;
        const sourceId = itemId || targetItem.id;
        const sRes = await client.query('SELECT * FROM items WHERE LOWER(id) = LOWER($1)', [
          sourceId,
        ]);
        if (!sRes.rows[0]) throw new Error(`Item "${sourceId}" not found.`);
        resolvedItem = mapItemRow(sRes.rows[0]);
      } else if (safeMode === 'merge') {
        if (!itemId) throw new Error('itemId is required for merge proposals.');
        const iRes = await client.query('SELECT * FROM items WHERE LOWER(id) = LOWER($1)', [itemId]);
        if (!iRes.rows[0]) throw new Error(`Item "${itemId}" not found.`);
        resolvedItem = mapItemRow(iRes.rows[0]);

        const projRes = await client.query('SELECT default_branch FROM projects WHERE slug = $1', [
          resolvedItem.project,
        ]);
        const defaultTargetBranch = String(projRes.rows[0]?.default_branch || 'main').trim() || 'main';
        const codeBranch = String(
          normalizedPayload.code_branch ||
            normalizedPayload.codeBranch ||
            normalizedPayload.branch ||
            normalizedPayload.source_branch ||
            resolvedItem.code_branch ||
            ''
        ).trim();
        const targetBranch =
          String(
            normalizedPayload.target_branch ||
              normalizedPayload.targetBranch ||
              normalizedPayload.target ||
              defaultTargetBranch
          ).trim() || defaultTargetBranch;
        const codePr = String(
          normalizedPayload.code_pr ||
            normalizedPayload.codePr ||
            normalizedPayload.pr ||
            normalizedPayload.pr_url ||
            resolvedItem.code_pr ||
            ''
        ).trim();
        const batchItems = normalizeBatchItems(
          normalizedPayload.batch_items ?? normalizedPayload.batchItems
        );
        const verification = String(
          normalizedPayload.verification || normalizedPayload.verdict || ''
        ).trim();
        const chatId = String(normalizedPayload.chat_id || normalizedPayload.chatId || '').trim();
        const changeMap = normalizeChangeMap(
          normalizedPayload.change_map ?? normalizedPayload.changeMap
        );

        normalizedPayload = {
          ...normalizedPayload,
          code_branch: codeBranch,
          target_branch: targetBranch,
          code_pr: codePr,
          batch_items: batchItems,
          verification,
          ...(chatId ? { chat_id: chatId } : {}),
        };
        delete normalizedPayload.codeBranch;
        delete normalizedPayload.targetBranch;
        delete normalizedPayload.codePr;
        delete normalizedPayload.batchItems;
        delete normalizedPayload.chatId;
        delete normalizedPayload.branch;
        delete normalizedPayload.target;
        delete normalizedPayload.pr;
        delete normalizedPayload.pr_url;
        delete normalizedPayload.verdict;
        delete normalizedPayload.changeMap;
        delete normalizedPayload.change_map;
        if (changeMap) {
          normalizedPayload.change_map = changeMap;
        }

        // Record branch/PR metadata immediately and keep the item in_progress (never done before merge)
        const nextItemStatus =
          !isSystemChannelItem(resolvedItem) && ['backlog', 'todo'].includes(resolvedItem.status)
            ? 'in_progress'
            : resolvedItem.status;
        const nextItemBranch = codeBranch || resolvedItem.code_branch || '';
        const nextItemPr = codePr || resolvedItem.code_pr || '';
        const nextItemChatId = chatId || resolvedItem.chat_id || '';
        if (
          nextItemStatus !== resolvedItem.status ||
          nextItemBranch !== resolvedItem.code_branch ||
          nextItemPr !== resolvedItem.code_pr ||
          nextItemChatId !== resolvedItem.chat_id
        ) {
          const updItemRes = await client.query(
            `UPDATE items
             SET status = $2, code_branch = $3, code_pr = $4, chat_id = $5, updated_at = NOW()
             WHERE id = $1
             RETURNING *`,
            [resolvedItem.id, nextItemStatus, nextItemBranch, nextItemPr, nextItemChatId]
          );
          if (updItemRes.rows[0]) resolvedItem = mapItemRow(updItemRes.rows[0]);
        }
      } else if (safeMode === 'note_update') {
        const notePath = normalizeVaultPath(
          normalizedPayload.note_path ?? normalizedPayload.notePath ?? '',
          { strict: true }
        );
        const expectedRevSha = String(
          normalizedPayload.expected_rev_sha ?? normalizedPayload.expectedRevSha ?? ''
        ).trim();
        const hasContent = typeof normalizedPayload.content === 'string';
        const hasPatch =
          typeof normalizedPayload.patch === 'string' && normalizedPayload.patch.trim().length > 0;
        if (!hasContent && !hasPatch) {
          const err = new Error(
            'note_update proposal payload requires string "content" or unified diff "patch".'
          );
          err.status = 400;
          err.code = 'INVALID_NOTE_UPDATE_PAYLOAD';
          throw err;
        }
        const diffSummary = String(
          normalizedPayload.diff_summary ?? normalizedPayload.diffSummary ?? ''
        ).trim();
        const inferred = inferVaultZoneAndProject(notePath);
        normalizedPayload = {
          ...normalizedPayload,
          note_path: notePath,
          expected_rev_sha: expectedRevSha,
          ...(hasContent ? { content: normalizedPayload.content } : {}),
          ...(hasPatch ? { patch: normalizedPayload.patch } : {}),
          ...(diffSummary ? { diff_summary: diffSummary } : {}),
          project: String(normalizedPayload.project || inferred.project || '').trim(),
          zone: String(normalizedPayload.zone || inferred.zone || '').trim(),
        };
        delete normalizedPayload.notePath;
        delete normalizedPayload.expectedRevSha;
        delete normalizedPayload.diffSummary;
        if (itemId) {
          const iRes = await client.query('SELECT * FROM items WHERE LOWER(id) = LOWER($1)', [
            itemId,
          ]);
          if (!iRes.rows[0]) throw new Error(`Item "${itemId}" not found.`);
          resolvedItem = mapItemRow(iRes.rows[0]);
        }
      } else if (itemId) {
        const iRes = await client.query('SELECT * FROM items WHERE LOWER(id) = LOWER($1)', [itemId]);
        if (!iRes.rows[0]) throw new Error(`Item "${itemId}" not found.`);
        resolvedItem = mapItemRow(iRes.rows[0]);
      } else if (safeMode !== 'create') {
        throw new Error('itemId is required for non-create proposals.');
      }

      const allowClarifyPayload =
        allowInternalClarify === true &&
        safeMode === 'approval' &&
        resolvedItem?.type === ITEM_AGENT_TYPE;
      normalizedPayload = stripReservedProposalKeys(normalizedPayload, {
        preserveInternalClarify: allowClarifyPayload,
      });

      if (safeMode === 'plan') {
        const rawPlanScope = String(
          normalizedPayload.plan_scope ?? normalizedPayload.planScope ?? ''
        )
          .trim()
          .toLowerCase();
        const effectivePlanScope =
          rawPlanScope === 'agent' ||
          (rawPlanScope !== 'ticket' && resolvedItem?.type === ITEM_AGENT_TYPE)
            ? 'agent'
            : rawPlanScope === 'ticket'
              ? 'ticket'
              : '';
        if (effectivePlanScope) {
          normalizedPayload = { ...normalizedPayload, plan_scope: effectivePlanScope };
        }
        delete normalizedPayload.planScope;
      }

      const finalTitle =
        String(title || '').trim() ||
        (safeMode === 'create'
          ? `Propose ${normalizedPayload.type || 'bug'}: ${normalizedPayload.title || 'New item'}`
          : safeMode === 'note_update'
            ? `Update note: ${normalizedPayload.note_path}`
            : safeMode === 'dispatch'
              ? `Dispatch ${normalizedPayload.target_item_id} (${normalizedPayload.action}): ${normalizedPayload.target_item_title || ''}`
              : safeMode === 'merge'
                ? normalizedPayload.code_branch
                  ? `Merge ${resolvedItem.id}: ${normalizedPayload.code_branch} → ${normalizedPayload.target_branch}`
                  : `Merge Approval for ${resolvedItem.id} → ${normalizedPayload.target_branch}`
                : safeMode === 'plan'
                  ? resolvedItem?.type === ITEM_AGENT_TYPE
                    ? resolvedItem.project === 'general'
                      ? 'Workspace Research & Plan'
                      : `Research & Plan for ${resolvedItem.project}`
                    : `Proposed Plan for ${resolvedItem.id}`
                  : safeMode === 'approval'
                    ? `Approval Needed on ${resolvedItem.id}`
                    : `Propose update to ${resolvedItem.id}`);

      const proposalId = crypto.randomUUID();
      let chatMsg = null;

      if (postChatMessage && resolvedItem) {
        const defaultContent =
          safeMode === 'dispatch'
            ? `Proposed **${normalizedPayload.action}** dispatch for **${normalizedPayload.target_item_id}** (${normalizedPayload.target_item_title || ''})${normalizedPayload.message ? `\n\n> ${normalizedPayload.message}` : ''}`
            : safeMode === 'merge'
              ? `Ready to merge \`${normalizedPayload.code_branch || 'feature branch'}\` into \`${normalizedPayload.target_branch}\`${normalizedPayload.code_pr ? ` (${normalizedPayload.code_pr})` : ''}.`
              : safeMode === 'note_update'
                ? `Proposed update to \`${normalizedPayload.note_path}\`${normalizedPayload.diff_summary ? `\n\n${normalizedPayload.diff_summary}` : ''}`
                : summary || normalizedPayload.append_note || normalizedPayload.appendNote || finalTitle;
        chatMsg = await this.addMessage(
          {
            itemId: resolvedItem.id,
            sessionId: sessionId || null,
            senderType: 'agent',
            senderName: author || 'agent',
            kind: 'approval_request',
            content: summary || defaultContent,
            metadata: {
              proposal_id: proposalId,
              mode: safeMode,
              title: finalTitle,
              payload: normalizedPayload,
              status: 'pending',
            },
          },
          client
        );
      }

      const ins = await client.query(
        `INSERT INTO proposals (
          id, item_id, session_id, message_id, mode, title, summary, author, payload, status
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,'pending')
        RETURNING *`,
        [
          proposalId,
          resolvedItem ? resolvedItem.id : null,
          sessionId || null,
          chatMsg ? chatMsg.id : null,
          safeMode,
          finalTitle,
          String(summary || '').trim(),
          String(author || 'agent').trim(),
          JSON.stringify(normalizedPayload || {}),
        ]
      );

      // If this is a mid-run approval blocker, mark the session waiting_approval
      let updatedSession = null;
      if (sessionId && safeMode === 'approval') {
        const sUpd = await client.query(
          `UPDATE agent_sessions
           SET status = 'waiting_approval', updated_at = NOW()
           WHERE id = $1 AND status IN ('running', 'waiting_approval')
           RETURNING *`,
          [sessionId]
        );
        if (sUpd.rows[0]) updatedSession = mapSessionRow(sUpd.rows[0]);
      }

      return {
        proposal: mapProposalRow(ins.rows[0], resolvedItem),
        item: resolvedItem,
        message: chatMsg,
        session: updatedSession,
      };
    };

    return existingClient ? run(existingClient) : withTransaction(this.pool, run);
  }

  async _supersedeStaleProposalsWithClient(
    client,
    itemId,
    {
      reason = 'Superseded automatically',
      author = 'system',
      excludeProposalIds = [],
      modes = AUTO_SUPERSEDE_PROPOSAL_MODES,
    } = {}
  ) {
    if (!itemId) return [];
    const safeModes = Array.isArray(modes) && modes.length > 0 ? modes : AUTO_SUPERSEDE_PROPOSAL_MODES;
    const safeExclude = (Array.isArray(excludeProposalIds) ? excludeProposalIds : [])
      .map((v) => String(v || '').trim())
      .filter(Boolean);
    const resolution = {
      outcome: 'superseded',
      reason: String(reason || 'Superseded automatically').trim(),
      decidedBy: String(author || 'system'),
      decidedAt: new Date().toISOString(),
    };
    const res = await client.query(
      `UPDATE proposals
       SET status = 'rejected',
           payload = jsonb_set(
             COALESCE(payload, '{}'::jsonb),
             '{resolution}',
             $2::jsonb,
             TRUE
           ),
           decision_note = $3,
           resolved_at = NOW()
       WHERE LOWER(item_id) = LOWER($1)
         AND status = 'pending'
         AND mode = ANY($4::text[])
         AND COALESCE(payload->>'kind', '') <> 'acp_permission'
         AND (cardinality($5::text[]) = 0 OR NOT (id::text = ANY($5::text[])))
       RETURNING *`,
      [itemId, JSON.stringify(resolution), resolution.reason, safeModes, safeExclude]
    );

    for (const row of res.rows) {
      if (row.message_id) {
        await client.query(
          `UPDATE messages
           SET metadata = metadata || $2::jsonb
           WHERE id = $1`,
          [row.message_id, JSON.stringify({ status: 'rejected', resolution })]
        );
      }
    }

    return res.rows.map((r) => mapProposalRow(r));
  }

  async supersedeStaleProposals(itemId, options = {}) {
    return withTransaction(this.pool, (client) =>
      this._supersedeStaleProposalsWithClient(client, itemId, options)
    );
  }

  async dismissStaleProposals({
    itemId = null,
    proposalIds = null,
    staleHours = 24,
    author = 'user',
  } = {}) {
    let scopedProposalIds = null;
    if (proposalIds !== null && proposalIds !== undefined) {
      if (!Array.isArray(proposalIds)) {
        throw new Error('proposalIds must be an array of strings');
      }
      scopedProposalIds = [];
      for (const rawId of proposalIds) {
        if (typeof rawId !== 'string' || !rawId.trim()) {
          throw new Error('proposalIds must contain only non-empty strings');
        }
        scopedProposalIds.push(rawId.trim());
      }
      if (scopedProposalIds.length === 0) {
        return { ok: true, dismissedCount: 0, proposals: [] };
      }
    }

    return withTransaction(this.pool, async (client) => {
      const res = await client.query(
        `SELECT p.*,
                i.status AS item_status,
                s.status AS session_status,
                EXISTS (
                  SELECT 1 FROM agent_sessions s2
                  WHERE s2.item_id = p.item_id
                    AND s2.parent_session_id IS NULL
                    AND s2.created_at > p.created_at
                ) AS has_newer_session,
                EXISTS (
                  SELECT 1 FROM messages m2
                  WHERE m2.item_id = p.item_id
                    AND m2.sender_type = 'user'
                    AND m2.kind = 'text'
                    AND m2.created_at > p.created_at
                ) AS has_newer_user_msg
         FROM proposals p
         LEFT JOIN items i ON i.id = p.item_id
         LEFT JOIN agent_sessions s ON s.id = p.session_id
         WHERE p.status = 'pending'
           AND ($1::text IS NULL OR LOWER(p.item_id) = LOWER($1::text))
           AND ($2::text[] IS NULL OR p.id::text = ANY($2::text[]))
         FOR UPDATE OF p`,
        [itemId || null, scopedProposalIds]
      );

      const nowMs = Date.now();
      const staleThresholdMs =
        Number.isFinite(Number(staleHours)) && Number(staleHours) > 0
          ? Number(staleHours) * 3600 * 1000
          : 0;
      const dismissed = [];

      for (const row of res.rows) {
        const payload = row.payload || {};
        const isAcp = payload.kind === 'acp_permission';
        const sessionLive = ['running', 'waiting_approval'].includes(row.session_status || '');
        const itemClosed = Boolean(row.item_id && CLOSED_ITEM_STATUSES.includes(row.item_status));
        const createdMs = Date.parse(
          row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at || ''
        );
        const ageMs = Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : 0;

        let staleReason = '';
        if (isAcp) {
          if (row.session_id && row.session_status && !sessionLive) {
            staleReason = `session ${row.session_status}`;
          } else if (itemClosed && !sessionLive) {
            staleReason = `item ${row.item_status}`;
          }
        } else if (row.mode !== 'create' && itemClosed) {
          staleReason = `item ${row.item_status}`;
        } else if (
          AUTO_SUPERSEDE_PROPOSAL_MODES.includes(row.mode) &&
          (row.has_newer_session || row.has_newer_user_msg)
        ) {
          staleReason = 'newer activity on item';
        } else if (staleThresholdMs > 0 && ageMs >= staleThresholdMs) {
          staleReason = `older than ${Number(staleHours)}h`;
        }

        if (!staleReason) continue;

        const reason = `Dismissed as stale (${staleReason})`;
        const resolution = {
          outcome: 'superseded',
          reason,
          decidedBy: String(author || 'user'),
          decidedAt: new Date().toISOString(),
        };
        const upd = await client.query(
          `UPDATE proposals
           SET status = 'rejected',
               payload = jsonb_set(COALESCE(payload, '{}'::jsonb), '{resolution}', $2::jsonb, TRUE),
               decision_note = $3,
               resolved_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [row.id, JSON.stringify(resolution), reason]
        );
        if (row.message_id) {
          await client.query(
            `UPDATE messages
             SET metadata = metadata || $2::jsonb
             WHERE id = $1`,
            [row.message_id, JSON.stringify({ status: 'rejected', resolution })]
          );
        }
        if (row.mode === 'create') {
          await dbRevertCommentsOnProposalRejected(client, row.id);
        }
        if (upd.rows[0]) dismissed.push(mapProposalRow(upd.rows[0]));
      }

      return { ok: true, dismissedCount: dismissed.length, proposals: dismissed };
    });
  }

  async approveProposal(
    proposalId,
    {
      note = '',
      author = 'user',
      optionId = '',
      overrideAction = '',
      overrideMessage,
      continueAgent,
      startWork = false,
      runPipeline = false,
      createTickets = false,
      followUpAction = '',
      deliveryPolicy = '',
      pipelineProfile,
      pipeline_profile,
      forceAgentSandbox = false,
      clarifyAnswers,
      stopClarifying = false,
      harness,
      model,
      effort,
      reasoningEffort,
    } = {}
  ) {
    const approveProfileCheck = validatePipelineProfileCandidates(
      pipelineProfile,
      pipeline_profile
    );
    if (!approveProfileCheck.ok) {
      throw createInvalidPipelineProfileError(approveProfileCheck.error);
    }
    const overridePipelineProfile = approveProfileCheck.value;
    return withTransaction(this.pool, async (client) => {
      const pRes = await client.query('SELECT * FROM proposals WHERE id = $1 FOR UPDATE', [
        proposalId,
      ]);
      const prop = pRes.rows[0];
      if (!prop) throw new Error(`Proposal "${proposalId}" not found.`);
      if (prop.status !== 'pending') {
        throw new Error(`Proposal is already ${prop.status}.`);
      }

      const payload = prop.payload || {};
      const isAcpPermission = payload.kind === 'acp_permission';
      const isClarifyApproval =
        !isAcpPermission && prop.mode === 'approval' && payload.clarify === true;
      const trimmedNote = String(note || '').trim();
      let resultItem = null;
      let sourceItem = null;
      let targetItem = null;
      let dispatchedSession = null;
      let dispatchedMessage = null;
      let followUp = null;
      let knowledgeNote = null;
      let pendingWrite = null;
      const supersededProposals = [];
      let nextPayload = payload;
      let resolution = null;

      if (isAcpPermission) {
        resolution = resolveAcpPermissionOption(payload, {
          decision: 'approved',
          optionId,
          author,
        });
        nextPayload = { ...payload, resolution };
        if (prop.item_id) {
          const iRes = await client.query('SELECT * FROM items WHERE id = $1', [prop.item_id]);
          resultItem = mapItemRow(iRes.rows[0]);
        }
      } else if (prop.mode === 'dispatch') {
        const targetId = String(payload.target_item_id || prop.item_id || '').trim();
        const reqAction = VALID_DISPATCH_ACTIONS.includes(payload.action) ? payload.action : 'plan';
        const effectiveAction = VALID_DISPATCH_ACTIONS.includes(overrideAction)
          ? overrideAction
          : reqAction;
        const effectiveMessage =
          overrideMessage !== undefined && String(overrideMessage).trim()
            ? String(overrideMessage).trim()
            : String(payload.message || note || '').trim();
        const reqHarness = String(payload.harness || '').trim();
        const reqModel = String(payload.model || '').trim();
        const reqEffort = cleanReasoningEffort(
          payload.effort ?? payload.reasoning_effort ?? payload.reasoningEffort ?? ''
        );
        const effectiveHarness = harness !== undefined ? String(harness || '').trim() : reqHarness;
        const harnessChanged = effectiveHarness !== reqHarness;
        const effectiveModel =
          model !== undefined
            ? String(model || '').trim()
            : harnessChanged
              ? ''
              : reqModel;
        const rawOverrideEffort = reasoningEffort !== undefined ? reasoningEffort : effort;
        const effectiveEffort =
          rawOverrideEffort !== undefined
            ? cleanReasoningEffort(rawOverrideEffort, { strict: Boolean(String(rawOverrideEffort).trim()) })
            : reqEffort;

        const interAgent =
          payload.inter_agent && typeof payload.inter_agent === 'object' ? payload.inter_agent : null;
        const payloadMeta =
          payload.metadata && typeof payload.metadata === 'object' && !Array.isArray(payload.metadata)
            ? { ...payload.metadata }
            : {};
        const reqPipelineProfile = normalizePipelineProfile(
          payload.pipeline_profile ??
            payload.pipelineProfile ??
            payloadMeta.pipeline_profile ??
            payloadMeta.pipelineProfile,
          ''
        );
        const effectivePipelineProfile = overridePipelineProfile || reqPipelineProfile;
        const pipelineProfileChanged =
          Boolean(overridePipelineProfile) &&
          effectivePipelineProfile !== (reqPipelineProfile || DEFAULT_PIPELINE_PROFILE);
        const dispatchMetadata = {
          ...payloadMeta,
          ...(effectivePipelineProfile ? { pipeline_profile: effectivePipelineProfile } : {}),
          ...(Array.isArray(payload.batch_items) && payload.batch_items.length > 0
            ? { batch_items: normalizeBatchItems(payload.batch_items) }
            : {}),
          ...(interAgent
            ? {
                bus_kind: 'agent_delegate',
                correlation_id: interAgent.correlation_id || undefined,
                source_session_id: interAgent.source_session_id || undefined,
                source_item_id: interAgent.source_item_id || undefined,
                source_project: interAgent.source_project || undefined,
                hop_count: interAgent.hop_count,
                visited_items: Array.isArray(interAgent.visited_items)
                  ? interAgent.visited_items
                  : undefined,
                inter_agent: interAgent,
                delegate_proposal_id: proposalId,
              }
            : {}),
        };
        delete dispatchMetadata.pipelineProfile;

        const dispatched = await this._enqueueSessionWithClient(client, {
          itemId: targetId,
          action: effectiveAction,
          message: effectiveMessage,
          ...(interAgent
            ? { sandbox: effectiveAction === 'work' ? false : true }
            : typeof payload.sandbox === 'boolean'
              ? { sandbox: payload.sandbox }
              : {}),
          forceAgentSandbox,
          harness: effectiveHarness,
          model: effectiveModel,
          reasoningEffort: effectiveEffort,
          targetRunnerId: payload.target_runner_id ?? payload.targetRunnerId ?? undefined,
          author: interAgent ? interAgent.sender_name || interAgent.source_item_id || author : author,
          deliveryPolicy: payload.delivery_policy || payload.deliveryPolicy || '',
          pipelineProfile: effectivePipelineProfile || undefined,
          metadata: dispatchMetadata,
          excludeProposalIds: [proposalId],
        });
        targetItem = dispatched.item;
        dispatchedSession = dispatched.session;
        dispatchedMessage = dispatched.message;
        if (dispatched.supersededProposals?.length) {
          supersededProposals.push(...dispatched.supersededProposals);
        }
        resolution = {
          target_item_id: targetItem.id,
          action: effectiveAction,
          requested_action: reqAction,
          harness: dispatchedSession.harness || effectiveHarness,
          requested_harness: reqHarness,
          model: dispatchedSession.model || effectiveModel,
          requested_model: reqModel,
          effort: dispatchedSession.reasoning_effort || effectiveEffort,
          requested_effort: reqEffort,
          pipeline_profile:
            dispatchedSession.metadata?.pipeline_profile || effectivePipelineProfile || '',
          requested_pipeline_profile: reqPipelineProfile,
          overridden:
            effectiveAction !== reqAction ||
            harnessChanged ||
            effectiveModel !== reqModel ||
            effectiveEffort !== reqEffort ||
            pipelineProfileChanged,
          dispatched_session_id: dispatchedSession.id,
          decidedBy: String(author || 'user'),
          decidedAt: new Date().toISOString(),
        };
        nextPayload = { ...payload, resolution };

        if (prop.item_id) {
          sourceItem = await this.getItem(prop.item_id, client);
        }
        resultItem = sourceItem || targetItem;
      } else if (prop.mode === 'merge') {
        const batchItems = normalizeBatchItems(payload.batch_items ?? payload.batchItems);
        let mergeTargetId = prop.item_id || '';
        if (batchItems.length > 0) {
          const finalBatchId = batchItems[batchItems.length - 1];
          const bRes = await client.query('SELECT id FROM items WHERE LOWER(id) = LOWER($1)', [
            finalBatchId,
          ]);
          if (bRes.rows[0]?.id) {
            mergeTargetId = bRes.rows[0].id;
          }
        }
        if (!mergeTargetId) {
          throw new Error('Merge proposal has no target item.');
        }

        const tRes = await client.query('SELECT * FROM items WHERE LOWER(id) = LOWER($1)', [
          mergeTargetId,
        ]);
        if (!tRes.rows[0]) throw new Error(`Target item "${mergeTargetId}" not found.`);
        const mergeTargetRow = mapItemRow(tRes.rows[0]);
        if (prop.item_id) {
          sourceItem = await this.getItem(prop.item_id, client);
        }

        const projRes = await client.query('SELECT default_branch FROM projects WHERE slug = $1', [
          mergeTargetRow.project,
        ]);
        const projDefaultBranch = String(projRes.rows[0]?.default_branch || 'main').trim() || 'main';
        const sourceBranch = String(
          payload.code_branch ||
            payload.branch ||
            mergeTargetRow.code_branch ||
            sourceItem?.code_branch ||
            ''
        ).trim();
        const targetBranch =
          String(payload.target_branch || payload.target || projDefaultBranch).trim() ||
          projDefaultBranch;
        const codePr = String(
          payload.code_pr || payload.pr || mergeTargetRow.code_pr || sourceItem?.code_pr || ''
        ).trim();

        const batchClause =
          batchItems.length > 1
            ? ` Mark all batch items done only after merge succeeds: ${batchItems.join(', ')}.`
            : '';
        const mergeMessage =
          overrideMessage !== undefined && String(overrideMessage).trim()
            ? String(overrideMessage).trim()
            : `Approved merge for ${sourceBranch || mergeTargetRow.id} -> ${targetBranch}${codePr ? ` (${codePr})` : ''}. Verify tests, resolve conflicts if needed, merge into ${targetBranch}, push, and mark done.${batchClause}${trimmedNote ? ` Note: ${trimmedNote}` : ''}`;

        const dispatched = await this._enqueueSessionWithClient(client, {
          itemId: mergeTargetRow.id,
          action: 'merge',
          message: mergeMessage,
          codeBranch: sourceBranch || undefined,
          codePr: codePr || undefined,
          forceAgentSandbox,
          harness: harness || payload.harness || mergeTargetRow.chat_harness || '',
          model: model || payload.model || '',
          reasoningEffort:
            (reasoningEffort !== undefined ? reasoningEffort : effort) ||
            payload.effort ||
            payload.reasoning_effort ||
            '',
          author,
          deliveryPolicy: DEFAULT_DELIVERY_POLICY,
          metadata: {
            merge_proposal_id: proposalId,
            source_branch: sourceBranch || undefined,
            target_branch: targetBranch,
            code_pr: codePr || undefined,
            batch_items: batchItems.length > 0 ? batchItems : undefined,
          },
          excludeProposalIds: [proposalId],
        });
        targetItem = dispatched.item;
        dispatchedSession = dispatched.session;
        dispatchedMessage = dispatched.message;
        if (dispatched.supersededProposals?.length) {
          supersededProposals.push(...dispatched.supersededProposals);
        }
        resolution = {
          outcome: 'merge_dispatched',
          target_item_id: targetItem.id,
          action: 'merge',
          code_branch: sourceBranch,
          target_branch: targetBranch,
          code_pr: codePr,
          batch_items: batchItems,
          dispatched_session_id: dispatchedSession.id,
          decidedBy: String(author || 'user'),
          decidedAt: new Date().toISOString(),
        };
        nextPayload = { ...payload, resolution };
        if (prop.item_id) {
          sourceItem = await this.getItem(prop.item_id, client);
        }
        resultItem = sourceItem || targetItem;
      } else if (prop.mode === 'create') {
        resultItem = await this.createItem(
          {
            ...payload,
            author: prop.author || 'agent',
          },
          client
        );
        await dbPromoteCommentsOnProposalApproved(client, proposalId, resultItem.id);
        resolution = {
          created_item_id: resultItem.id,
          decidedBy: String(author || 'user'),
          decidedAt: new Date().toISOString(),
        };
        nextPayload = { ...payload, resolution };
        if (prop.item_id) {
          sourceItem = await this.getItem(prop.item_id, client);
        }
      } else if (prop.mode === 'note_update') {
        const noteRes = await dbApproveNoteUpdateProposal(client, prop, { author });
        knowledgeNote = noteRes.knowledgeNote;
        pendingWrite = noteRes.pendingWrite;
        resolution = noteRes.resolution;
        nextPayload = { ...payload, resolution };
        if (prop.item_id) {
          const iRes = await client.query('SELECT * FROM items WHERE id = $1', [prop.item_id]);
          sourceItem = mapItemRow(iRes.rows[0]);
          resultItem = sourceItem;
        }
      } else if (isClarifyApproval) {
        if (prop.item_id) {
          const iRes = await client.query('SELECT * FROM items WHERE id = $1', [prop.item_id]);
          resultItem = mapItemRow(iRes.rows[0]);
        }
      } else if (prop.item_id) {
        resultItem = await this.updateItem(
          prop.item_id,
          {
            ...payload,
            author: prop.author || 'agent',
          },
          client,
          { supersededOut: supersededProposals, excludeProposalIds: [proposalId] }
        );
      }

      if (!isAcpPermission && prop.mode === 'plan' && resultItem) {
        const isAgentPlan =
          resultItem.type === ITEM_AGENT_TYPE ||
          String(payload.plan_scope ?? payload.planScope ?? '').trim().toLowerCase() === 'agent';
        if (isAgentPlan) {
          const shouldCreateTickets =
            continueAgent !== false && (Boolean(createTickets) || continueAgent === true);
          if (shouldCreateTickets) {
            const ticketCreationPrompt = buildCreateTicketsFromPlanPrompt({
              title: prop.title,
              itemId: resultItem.id,
              note: trimmedNote,
            });
            const continued = await this._enqueueSessionWithClient(client, {
              itemId: resultItem.id,
              action: 'message',
              sandbox: true,
              forceAgentSandbox,
              message: ticketCreationPrompt,
              harness: harness || resultItem.chat_harness || '',
              model: model || '',
              reasoningEffort: (reasoningEffort !== undefined ? reasoningEffort : effort) || '',
              author,
              metadata: {
                approved_plan_proposal_id: proposalId,
                create_tickets_from_plan: true,
              },
              excludeProposalIds: [proposalId],
            });
            resultItem = continued.item;
            followUp = {
              item: continued.item,
              session: continued.session,
              message: continued.message,
            };
            if (continued.supersededProposals?.length) {
              supersededProposals.push(...continued.supersededProposals);
            }
            resolution = {
              outcome: 'tickets_requested',
              plan_scope: 'agent',
              continued: true,
              action: 'message',
              dispatched_session_id: continued.session.id,
              decidedBy: String(author || 'user'),
              decidedAt: new Date().toISOString(),
            };
            nextPayload = { ...payload, plan_scope: 'agent', resolution };
          } else {
            resolution = {
              continued: false,
              plan_only: true,
              plan_scope: 'agent',
              decidedBy: String(author || 'user'),
              decidedAt: new Date().toISOString(),
            };
            nextPayload = { ...payload, plan_scope: 'agent', resolution };
          }
        } else {
          const hasValidFollowUpAction = VALID_DISPATCH_ACTIONS.includes(followUpAction);
          const shouldContinuePlan =
            continueAgent !== false &&
            (Boolean(startWork) ||
              Boolean(runPipeline) ||
              continueAgent === true ||
              hasValidFollowUpAction);
          if (shouldContinuePlan) {
            const effectiveFollowUpAction = hasValidFollowUpAction ? followUpAction : 'orchestrate';
            const effectiveDeliveryPolicy = normalizeDeliveryPolicy(
              deliveryPolicy || payload.delivery_policy || payload.deliveryPolicy,
              DEFAULT_DELIVERY_POLICY
            );
            const effectivePlanPipelineProfile =
              overridePipelineProfile ||
              normalizePipelineProfile(payload.pipeline_profile ?? payload.pipelineProfile, '');
            const continueMessage = trimmedNote
              ? `Plan approved! ${trimmedNote}`
              : effectiveFollowUpAction === 'orchestrate'
                ? 'Plan approved! Proceed with the unified pipeline using the approved plan.'
                : 'Plan approved! Proceed with implementation using the approved plan.';
            const continued = await this._enqueueSessionWithClient(client, {
              itemId: resultItem.id,
              action: effectiveFollowUpAction,
              message: continueMessage,
              forceAgentSandbox,
              harness: harness || resultItem.chat_harness || '',
              model: model || '',
              reasoningEffort: (reasoningEffort !== undefined ? reasoningEffort : effort) || '',
              author,
              deliveryPolicy: effectiveDeliveryPolicy,
              pipelineProfile: effectivePlanPipelineProfile || undefined,
              metadata: {
                approved_plan_proposal_id: proposalId,
              },
              excludeProposalIds: [proposalId],
            });
            resultItem = continued.item;
            followUp = {
              item: continued.item,
              session: continued.session,
              message: continued.message,
            };
            if (continued.supersededProposals?.length) {
              supersededProposals.push(...continued.supersededProposals);
            }
            resolution = {
              outcome:
                effectiveFollowUpAction === 'orchestrate'
                  ? 'pipeline_dispatched'
                  : 'work_dispatched',
              continued: true,
              action: effectiveFollowUpAction,
              delivery_policy: effectiveDeliveryPolicy,
              ...(effectivePlanPipelineProfile
                ? { pipeline_profile: effectivePlanPipelineProfile }
                : {}),
              dispatched_session_id: continued.session.id,
              decidedBy: String(author || 'user'),
              decidedAt: new Date().toISOString(),
            };
            nextPayload = { ...payload, resolution };
          } else {
            resolution = {
              continued: false,
              plan_only: true,
              decidedBy: String(author || 'user'),
              decidedAt: new Date().toISOString(),
            };
            nextPayload = { ...payload, resolution };
          }
        }
      }

      if (isClarifyApproval) {
        if (!resultItem || resultItem.type !== ITEM_AGENT_TYPE) {
          const err = new Error('Clarify proposals may only be approved on Agent channels.');
          err.status = 403;
          err.code = 'CLARIFY_AGENT_ONLY';
          throw err;
        }
        const origSessRes = prop.session_id
          ? await client.query(
              'SELECT id, action, sandbox, user_message, metadata FROM agent_sessions WHERE id = $1',
              [prop.session_id]
            )
          : { rows: [] };
        const origSess = origSessRes.rows[0];
        if (!origSess || origSess.action !== 'plan') {
          const err = new Error(
            'Clarify proposals require an originating Agent Research & Plan session (action="plan").'
          );
          err.status = 403;
          err.code = 'CLARIFY_PLAN_SESSION_REQUIRED';
          throw err;
        }

        const hasClarifyAnswers = clarifyAnswers !== undefined;
        const allowEmptyAnswers =
          Boolean(stopClarifying) || (!hasClarifyAnswers && Boolean(trimmedNote));
        const validation = validateClarifyAnswers(payload.clarify_spec, clarifyAnswers, {
          allowEmpty: allowEmptyAnswers,
        });
        if (!validation.ok) {
          const err = new Error(validation.error || 'Invalid clarifyAnswers payload.');
          err.status = 400;
          err.code = 'INVALID_CLARIFY_ANSWERS';
          throw err;
        }

        const currentRound = Math.max(
          1,
          Math.floor(Number(payload.clarify_round || origSess.metadata?.clarify_round || 1) || 1)
        );
        const nextRound = currentRound + 1;
        const originalRequest = String(
          payload.clarify_original_request ||
            origSess.metadata?.clarify_original_request ||
            origSess.user_message ||
            ''
        ).trim();
        const priorQa = String(
          payload.clarify_prior_qa || origSess.metadata?.clarify_prior_qa || ''
        ).trim();
        const formatted = formatClarifyFollowUpMessage({
          originalRequest,
          priorQa,
          round: currentRound,
          spec: payload.clarify_spec || null,
          answers: validation.normalized,
          note: trimmedNote,
          stopClarifying: Boolean(stopClarifying),
        });

        const continued = await this._enqueueSessionWithClient(client, {
          itemId: resultItem.id,
          action: 'plan',
          sandbox: true,
          message: formatted.message,
          forceAgentSandbox: true,
          harness: harness || resultItem.chat_harness || '',
          model: model || '',
          reasoningEffort: (reasoningEffort !== undefined ? reasoningEffort : effort) || '',
          author,
          metadata: {
            clarify_round: nextRound,
            clarify_proposal_id: proposalId,
            clarify_force_plan: Boolean(stopClarifying),
            clarify_original_request: originalRequest,
            clarify_prior_qa: formatted.qaHistory,
          },
          excludeProposalIds: [proposalId],
        });
        resultItem = continued.item;
        followUp = {
          item: continued.item,
          session: continued.session,
          message: continued.message,
        };
        if (continued.supersededProposals?.length) {
          supersededProposals.push(...continued.supersededProposals);
        }
        resolution = {
          outcome: Boolean(stopClarifying) ? 'clarify_proceed_to_plan' : 'clarify_answered',
          clarify: true,
          clarify_round: currentRound,
          next_clarify_round: nextRound,
          clarify_answers: validation.normalized,
          stop_clarifying: Boolean(stopClarifying),
          continued: true,
          action: 'plan',
          sandbox: true,
          dispatched_session_id: continued.session.id,
          decidedBy: String(author || 'user'),
          decidedAt: new Date().toISOString(),
        };
        nextPayload = { ...payload, resolution };
      } else if (!isAcpPermission && prop.mode === 'approval' && resultItem) {
        const shouldContinue = continueAgent !== false;
        if (shouldContinue) {
          let effectiveFollowUpAction = VALID_DISPATCH_ACTIONS.includes(followUpAction)
            ? followUpAction
            : 'message';
          if (
            !forceAgentSandbox &&
            !VALID_DISPATCH_ACTIONS.includes(followUpAction) &&
            resultItem.type === ITEM_AGENT_TYPE &&
            prop.session_id
          ) {
            const origSessRes = await client.query(
              'SELECT action, sandbox FROM agent_sessions WHERE id = $1',
              [prop.session_id]
            );
            const origSess = origSessRes.rows[0];
            if (origSess && (!origSess.sandbox || origSess.action === 'work')) {
              effectiveFollowUpAction = 'work';
            }
          }
          const continueMessage = trimmedNote
            ? `Approved (${prop.title}): ${trimmedNote}`
            : `Approved (${prop.title}). Please continue.`;
          const continued = await this._enqueueSessionWithClient(client, {
            itemId: resultItem.id,
            action: effectiveFollowUpAction,
            message: continueMessage,
            forceAgentSandbox,
            harness: harness || resultItem.chat_harness || '',
            model: model || '',
            reasoningEffort: (reasoningEffort !== undefined ? reasoningEffort : effort) || '',
            author,
            excludeProposalIds: [proposalId],
          });
          resultItem = continued.item;
          followUp = {
            item: continued.item,
            session: continued.session,
            message: continued.message,
          };
          if (continued.supersededProposals?.length) {
            supersededProposals.push(...continued.supersededProposals);
          }
          resolution = {
            continued: true,
            action: effectiveFollowUpAction,
            dispatched_session_id: continued.session.id,
            decidedBy: String(author || 'user'),
            decidedAt: new Date().toISOString(),
          };
          nextPayload = { ...payload, resolution };
        } else {
          resolution = {
            continued: false,
            note_only: true,
            decidedBy: String(author || 'user'),
            decidedAt: new Date().toISOString(),
          };
          nextPayload = { ...payload, resolution };
        }
      }

      const upd = await client.query(
        `UPDATE proposals
         SET status = 'approved',
             item_id = COALESCE(item_id, $2),
             payload = $3::jsonb,
             decision_note = $4,
             resolved_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          proposalId,
          resultItem ? resultItem.id : null,
          JSON.stringify(nextPayload || {}),
          trimmedNote,
        ]
      );

      if (prop.message_id) {
        await client.query(
          `UPDATE messages
           SET metadata = metadata || $2::jsonb
           WHERE id = $1`,
          [
            prop.message_id,
            JSON.stringify({
              status: 'approved',
              ...(resolution ? { resolution } : {}),
            }),
          ]
        );
      }

      let updatedSession = null;
      if (isAcpPermission && prop.session_id) {
        const remaining = await client.query(
          `SELECT COUNT(*)::int AS cnt
           FROM proposals
           WHERE session_id = $1 AND status = 'pending' AND payload->>'kind' = 'acp_permission'`,
          [prop.session_id]
        );
        if (Number(remaining.rows[0]?.cnt || 0) === 0) {
          const sUpd = await client.query(
            `UPDATE agent_sessions
             SET status = 'running', updated_at = NOW()
             WHERE id = $1 AND status = 'waiting_approval'
             RETURNING *`,
            [prop.session_id]
          );
          if (sUpd.rows[0]) updatedSession = mapSessionRow(sUpd.rows[0]);
        }
      }

      let sysMsg = null;
      const msgTargetItemId = sourceItem ? sourceItem.id : resultItem ? resultItem.id : null;
      if (msgTargetItemId) {
        let content = `Approved proposal: ${prop.title}${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
        if (isAcpPermission) {
          content = `Permission granted (${resolution?.optionName || 'Approved'}): ${prop.title}${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
        } else if (prop.mode === 'dispatch' && targetItem && dispatchedSession) {
          const overrideSuffix = resolution?.overridden
            ? ` (overridden from ${resolution.requested_action})`
            : '';
          content = `Dispatched **${targetItem.id}** with action **${resolution.action}**${overrideSuffix}.${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
        } else if (prop.mode === 'merge' && targetItem && dispatchedSession) {
          content = `Merge approved — dispatched merge agent on **${targetItem.id}** (${resolution?.code_branch || 'feature branch'} → ${resolution?.target_branch || 'default'})${resolution?.code_pr ? ` · ${resolution.code_pr}` : ''}.${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
        } else if (prop.mode === 'create' && resultItem) {
          content = `Created **${resultItem.id}**: ${resultItem.title}${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
        } else if (prop.mode === 'note_update' && resolution?.note_path) {
          content = `Updated note \`${resolution.note_path}\` (queued for vault sync).${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
        } else if (prop.mode === 'plan' && resolution?.outcome === 'tickets_requested' && resultItem) {
          content = `Plan approved — Advisor creating ticket proposals in **${resultItem.id}**.${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
        } else if (prop.mode === 'plan' && resolution?.outcome === 'pipeline_dispatched' && resultItem) {
          content = `Plan approved — dispatched Run Pipeline on **${resultItem.id}** (${resolution.delivery_policy || DEFAULT_DELIVERY_POLICY}).${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
        } else if (prop.mode === 'plan' && resolution?.outcome === 'work_dispatched' && resultItem) {
          content = `Plan approved — dispatched **${resolution.action || 'work'}** on **${resultItem.id}**.${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
        } else if (prop.mode === 'plan' && resolution?.plan_only && resolution?.plan_scope === 'agent' && resultItem) {
          content = `Research plan saved to **${resultItem.id}** (no tickets created): ${prop.title}${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
        } else if (prop.mode === 'plan' && resolution?.plan_only && resultItem) {
          content = `Plan saved to **${resultItem.id}** (no pipeline dispatched): ${prop.title}${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
        } else if (prop.mode === 'approval' && resolution?.clarify) {
          content = resolution.stop_clarifying
            ? `Clarification submitted (Round ${resolution.clarify_round}) — proceeding directly to Research & Plan on **${resultItem?.id || msgTargetItemId}**.${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`
            : `Clarification answers submitted (Round ${resolution.clarify_round}) — resuming Research & Plan on **${resultItem?.id || msgTargetItemId}**.${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
        } else if (prop.mode === 'approval' && resolution?.continued) {
          content = `Approved & continued agent: ${prop.title}${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
        } else if (prop.mode === 'approval' && resolution?.note_only) {
          content = `Approved note only (agent not resumed): ${prop.title}${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
        }
        sysMsg = await this.addMessage(
          {
            itemId: msgTargetItemId,
            sessionId: prop.session_id || null,
            senderType: 'system',
            senderName: author || 'user',
            kind: 'status_change',
            content,
            metadata: {
              proposal_id: proposalId,
              decision: 'approved',
              ...(resolution ? { resolution } : {}),
            },
          },
          client
        );
      }

      return {
        ok: true,
        proposal: mapProposalRow(upd.rows[0], sourceItem || resultItem),
        item: resultItem,
        sourceItem,
        targetItem,
        dispatchedSession,
        dispatchedMessage,
        followUp,
        supersededProposals,
        message: sysMsg,
        session: updatedSession,
        ...(knowledgeNote ? { knowledgeNote } : {}),
        ...(pendingWrite ? { pendingWrite } : {}),
      };
    });
  }

  async rejectProposal(
    proposalId,
    {
      note = '',
      author = 'user',
      optionId = '',
      dismiss = false,
      requestChanges = false,
      followUpAction = '',
      harness = '',
      model = '',
      effort = '',
      reasoningEffort = '',
    } = {}
  ) {
    return withTransaction(this.pool, async (client) => {
      const pRes = await client.query('SELECT * FROM proposals WHERE id = $1 FOR UPDATE', [
        proposalId,
      ]);
      const prop = pRes.rows[0];
      if (!prop) throw new Error(`Proposal "${proposalId}" not found.`);
      if (prop.status !== 'pending') {
        throw new Error(`Proposal is already ${prop.status}.`);
      }

      const payload = prop.payload || {};
      const isAcpPermission = payload.kind === 'acp_permission';
      const trimmedNote = String(note || '').trim();
      let resolution = null;
      let nextPayload = payload;
      let followUp = null;
      const supersededProposals = [];

      if (isAcpPermission) {
        resolution = resolveAcpPermissionOption(payload, {
          decision: 'rejected',
          optionId,
          author,
        });
        nextPayload = { ...payload, resolution };
      } else if (dismiss) {
        resolution = {
          outcome: 'dismissed',
          reason: trimmedNote || 'Dismissed by user',
          decidedBy: String(author || 'user'),
          decidedAt: new Date().toISOString(),
        };
        nextPayload = { ...payload, resolution };
      } else if (prop.mode === 'merge' && Boolean(requestChanges)) {
        const batchItems = normalizeBatchItems(payload.batch_items ?? payload.batchItems);
        let workTargetId = prop.item_id || '';
        const propItem = prop.item_id ? await this.getItem(prop.item_id, client) : null;
        if ((!propItem || propItem.type === ITEM_AGENT_TYPE) && batchItems.length > 0) {
          const finalBatchId = batchItems[batchItems.length - 1];
          const bRes = await client.query('SELECT id FROM items WHERE LOWER(id) = LOWER($1)', [
            finalBatchId,
          ]);
          if (bRes.rows[0]?.id) {
            workTargetId = bRes.rows[0].id;
          }
        }
        if (workTargetId) {
          const targetItem = await this.getItem(workTargetId, client);
          if (targetItem) {
            const sourceBranch = String(
              payload.code_branch || payload.branch || targetItem.code_branch || ''
            ).trim();
            const targetBranch = String(payload.target_branch || payload.target || '').trim();
            const codePr = String(
              payload.code_pr || payload.pr || targetItem.code_pr || ''
            ).trim();
            const effectiveAction = VALID_DISPATCH_ACTIONS.includes(followUpAction)
              ? followUpAction
              : 'orchestrate';
            const feedbackMsg = `Changes requested on ${sourceBranch ? `branch ${sourceBranch}` : targetItem.id}${codePr ? ` (${codePr})` : ''}: ${trimmedNote || 'Please address the requested changes on this branch/PR and submit a new merge approval.'}`;
            const dispatched = await this._enqueueSessionWithClient(client, {
              itemId: targetItem.id,
              action: effectiveAction,
              message: feedbackMsg,
              codeBranch: sourceBranch || undefined,
              codePr: codePr || undefined,
              harness: harness || payload.harness || targetItem.chat_harness || '',
              model: model || payload.model || '',
              reasoningEffort:
                (reasoningEffort || effort) || payload.effort || payload.reasoning_effort || '',
              author,
              deliveryPolicy: DEFAULT_DELIVERY_POLICY,
              metadata: {
                requested_changes_from_proposal_id: proposalId,
                source_branch: sourceBranch || undefined,
                target_branch: targetBranch || undefined,
                code_pr: codePr || undefined,
                batch_items: batchItems.length > 0 ? batchItems : undefined,
              },
              excludeProposalIds: [proposalId],
            });
            followUp = {
              item: dispatched.item,
              session: dispatched.session,
              message: dispatched.message,
            };
            if (dispatched.supersededProposals?.length) {
              supersededProposals.push(...dispatched.supersededProposals);
            }
            resolution = {
              outcome: 'changes_requested',
              target_item_id: dispatched.item.id,
              action: effectiveAction,
              code_branch: sourceBranch,
              target_branch: targetBranch,
              code_pr: codePr,
              dispatched_session_id: dispatched.session.id,
              feedback: trimmedNote,
              decidedBy: String(author || 'user'),
              decidedAt: new Date().toISOString(),
            };
            nextPayload = { ...payload, resolution };
          }
        }
      }

      const upd = await client.query(
        `UPDATE proposals
         SET status = 'rejected',
             payload = $2::jsonb,
             decision_note = $3,
             resolved_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          proposalId,
          JSON.stringify(nextPayload || {}),
          dismiss ? trimmedNote || 'Dismissed' : trimmedNote,
        ]
      );

      if (prop.mode === 'create') {
        await dbRevertCommentsOnProposalRejected(client, proposalId);
      }

      if (prop.message_id) {
        await client.query(
          `UPDATE messages
           SET metadata = metadata || $2::jsonb
           WHERE id = $1`,
          [
            prop.message_id,
            JSON.stringify({
              status: 'rejected',
              ...(resolution ? { resolution } : {}),
            }),
          ]
        );
      }

      let updatedSession = null;
      if (isAcpPermission && prop.session_id) {
        const remaining = await client.query(
          `SELECT COUNT(*)::int AS cnt
           FROM proposals
           WHERE session_id = $1 AND status = 'pending' AND payload->>'kind' = 'acp_permission'`,
          [prop.session_id]
        );
        if (Number(remaining.rows[0]?.cnt || 0) === 0) {
          const sUpd = await client.query(
            `UPDATE agent_sessions
             SET status = 'running', updated_at = NOW()
             WHERE id = $1 AND status = 'waiting_approval'
             RETURNING *`,
            [prop.session_id]
          );
          if (sUpd.rows[0]) updatedSession = mapSessionRow(sUpd.rows[0]);
        }
      }

      let sysMsg = null;
      if (prop.item_id) {
        const content = isAcpPermission
          ? `Permission denied (${resolution?.optionName || 'Rejected'}): ${prop.title}${trimmedNote ? `\n\nFeedback: ${trimmedNote}` : ''}`
          : dismiss
            ? `Dismissed proposal: ${prop.title}`
            : resolution?.outcome === 'changes_requested' && followUp?.item
              ? `Changes requested on **${followUp.item.id}** — dispatched follow-up **${resolution.action}** turn${resolution.code_branch ? ` on \`${resolution.code_branch}\`` : ''}.${trimmedNote ? `\n\nFeedback: ${trimmedNote}` : ''}`
              : `Rejected proposal: ${prop.title}${trimmedNote ? `\n\nFeedback: ${trimmedNote}` : ''}`;
        sysMsg = await this.addMessage(
          {
            itemId: prop.item_id,
            sessionId: prop.session_id || null,
            senderType: 'system',
            senderName: author || 'user',
            kind: 'status_change',
            content,
            metadata: {
              proposal_id: proposalId,
              decision: dismiss
                ? 'dismissed'
                : resolution?.outcome === 'changes_requested'
                  ? 'changes_requested'
                  : 'rejected',
              ...(resolution ? { resolution } : {}),
            },
          },
          client
        );
      }

      return {
        ok: true,
        proposal: mapProposalRow(upd.rows[0]),
        message: sysMsg,
        session: updatedSession,
        followUp,
        supersededProposals,
      };
    });
  }

  // ---- Runners & Telemetry ----

  async upsertRunnerHeartbeat({
    id,
    name = '',
    hostname = '',
    capabilities = {},
    maxConcurrency = 2,
    status = 'online',
  }) {
    const runnerId = String(id || hostname || 'default-runner').trim();
    const res = await this.pool.query(
      `INSERT INTO runners (id, name, hostname, capabilities, max_concurrency, status, last_heartbeat_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, NOW())
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         hostname = EXCLUDED.hostname,
         capabilities = EXCLUDED.capabilities,
         max_concurrency = EXCLUDED.max_concurrency,
         status = EXCLUDED.status,
         last_heartbeat_at = NOW()
       RETURNING *`,
      [
        runnerId,
        String(name || runnerId),
        String(hostname || ''),
        JSON.stringify(capabilities || {}),
        Math.max(1, Number(maxConcurrency || 2)),
        String(status || 'online'),
      ]
    );
    return res.rows[0];
  }

  async getRunner(runnerId, client = this.pool) {
    const cleanId = String(runnerId || '').trim();
    if (!cleanId) return null;
    const res = await client.query(
      `SELECT *,
        (NOW() - last_heartbeat_at) < INTERVAL '90 seconds' AS is_online
       FROM runners
       WHERE id = $1`,
      [cleanId]
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: r.id,
      name: r.name,
      hostname: r.hostname,
      capabilities: r.capabilities || {},
      max_concurrency: Number(r.max_concurrency || 2),
      status: r.status || 'online',
      is_online: Boolean(r.is_online),
      last_heartbeat_at:
        r.last_heartbeat_at instanceof Date ? r.last_heartbeat_at.toISOString() : r.last_heartbeat_at,
    };
  }

  async listRunners() {
    const [res, controlState] = await Promise.all([
      this.pool.query(
        `SELECT *,
          (NOW() - last_heartbeat_at) < INTERVAL '90 seconds' AS is_online
         FROM runners
         ORDER BY last_heartbeat_at DESC`
      ),
      this.getRunnerControlState(),
    ]);
    const now = Date.now();
    return res.rows.map((r) => {
      const isOnline = Boolean(r.is_online);
      const restartState = getRunnerRestartView(controlState, r.id, now, { isOnline });
      let effectiveStatus = isOnline ? 'online' : 'offline';
      if (isOnline) {
        if (restartState?.status === 'restarting' || r.status === 'restarting') {
          effectiveStatus = 'restarting';
        } else if (restartState?.status === 'draining' || r.status === 'draining') {
          effectiveStatus = 'draining';
        }
      }
      return {
        id: r.id,
        name: r.name,
        hostname: r.hostname,
        capabilities: r.capabilities || {},
        max_concurrency: Number(r.max_concurrency || 2),
        status: effectiveStatus,
        is_online: isOnline,
        restartState,
        last_heartbeat_at:
          r.last_heartbeat_at instanceof Date ? r.last_heartbeat_at.toISOString() : r.last_heartbeat_at,
      };
    });
  }

  async getRunnerControlState(client = this.pool) {
    const raw = await this.getSetting(RUNNER_CONTROL_SETTING_KEY, { byRunner: {} }, client);
    return normalizeRunnerControlState(raw);
  }

  async _getRunnerControlStateForUpdate(client) {
    // Ensure the row exists before locking so concurrent first-time requests serialize cleanly
    await client.query(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO NOTHING`,
      [RUNNER_CONTROL_SETTING_KEY, JSON.stringify({ byRunner: {} })]
    );
    const res = await client.query(
      'SELECT value FROM app_settings WHERE key = $1 FOR UPDATE',
      [RUNNER_CONTROL_SETTING_KEY]
    );
    return normalizeRunnerControlState(res.rows[0]?.value);
  }

  async getPendingRunnerCommand(runnerId) {
    const state = await this.getRunnerControlState();
    return getActivePendingCommand(state, String(runnerId || '').trim());
  }

  async getActiveRunnerCommand(runnerId) {
    const cleanId = String(runnerId || '').trim();
    if (!cleanId) return { pendingCommand: null, restartState: null };
    const state = await this.getRunnerControlState();
    const restartState = getRunnerRestartView(state, cleanId);
    const pendingCommand =
      restartState && restartState.status === 'pending' ? { ...restartState } : null;
    return { pendingCommand, restartState };
  }

  async requestRunnerRestart(
    runnerId,
    { mode = 'graceful', update = false, requestedBy = 'user' } = {}
  ) {
    const cleanId = String(runnerId || '').trim();
    if (!cleanId) throw new Error('Runner ID is required.');
    return withTransaction(this.pool, async (client) => {
      const runner = await this.getRunner(cleanId, client);
      if (!runner) {
        const err = new Error(`Runner "${cleanId}" not found.`);
        err.status = 404;
        throw err;
      }
      if (!runner.is_online) {
        const err = new Error(`Runner "${runner.name || cleanId}" is currently offline.`);
        err.status = 409;
        throw err;
      }
      const state = await this._getRunnerControlStateForUpdate(client);
      const existing = getRunnerRestartView(state, cleanId, Date.now(), { isOnline: runner.is_online });
      const normalizedMode = String(mode || 'graceful').trim().toLowerCase() === 'force' ? 'force' : 'graceful';

      // Avoid overwriting an already-active draining/restarting command with a redundant non-force request
      if (
        existing &&
        (existing.status === 'draining' || existing.status === 'restarting') &&
        !(existing.status === 'draining' && normalizedMode === 'force')
      ) {
        return { runner, command: existing, alreadyInProgress: true };
      }

      const command = createRestartCommand({
        runnerId: cleanId,
        mode: normalizedMode,
        update: Boolean(update || (['pending', 'draining'].includes(existing?.status) && existing.update)),
        requestedBy,
        previousBootId:
          (['pending', 'draining'].includes(existing?.status) ? existing.previousBootId : '') ||
          runner.capabilities?.bootId ||
          '',
      });
      state.byRunner[cleanId] = command;
      await this.setSetting(RUNNER_CONTROL_SETTING_KEY, state, client);
      return { runner, command };
    });
  }

  async reconcileRunnerControlOnHeartbeat(runnerId, { bootId = '', status = 'online', commandAck = null } = {}) {
    const cleanId = String(runnerId || '').trim();
    if (!cleanId) return { command: null, pendingCommand: null };
    return withTransaction(this.pool, async (client) => {
      const state = await this._getRunnerControlStateForUpdate(client);
      const res = reconcileRunnerHeartbeatControl(state, cleanId, { bootId, status, commandAck });
      if (res.changed) {
        await this.setSetting(RUNNER_CONTROL_SETTING_KEY, res.state, client);
      }
      return { command: res.command, pendingCommand: res.pendingCommand };
    });
  }

  async getRunnerDashboard() {
    const [runners, activeRes, queuedRes, recentRes, totalsRes, provisions] = await Promise.all([
      this.listRunners(),
      this.pool.query(
        `SELECT * FROM agent_sessions
         WHERE parent_session_id IS NULL AND status IN ('running', 'waiting_approval')
         ORDER BY started_at DESC NULLS LAST`
      ),
      this.pool.query(
        `SELECT * FROM agent_sessions
         WHERE parent_session_id IS NULL AND status = 'queued'
         ORDER BY created_at ASC`
      ),
      this.pool.query(
        `SELECT * FROM agent_sessions
         WHERE parent_session_id IS NULL AND status IN ('completed', 'failed', 'cancelled')
         ORDER BY finished_at DESC NULLS LAST
         LIMIT 15`
      ),
      this.pool.query(
        `SELECT
          COUNT(*)::int AS runs,
          COUNT(*) FILTER (WHERE COALESCE(finished_at, created_at) >= DATE_TRUNC('day', NOW()))::int AS today_runs,
          COALESCE(SUM(total_tokens), 0)::bigint AS total_tokens,
          COALESCE(SUM(total_tokens) FILTER (WHERE COALESCE(finished_at, created_at) >= DATE_TRUNC('day', NOW())), 0)::bigint AS today_tokens,
          COALESCE(SUM(cache_read_tokens), 0)::bigint AS cache_read_tokens
        FROM agent_sessions
        WHERE parent_session_id IS NULL`
      ),
      this.listProjectProvisions({ limit: 20 }),
    ]);

    const t = totalsRes.rows[0] || {};
    return {
      runners,
      onlineRunners: runners.filter((r) => r.is_online).length,
      active: activeRes.rows.map(mapSessionRow),
      queued: queuedRes.rows.map(mapSessionRow),
      recent: recentRes.rows.map(mapSessionRow),
      provisions,
      totals: {
        runs: Number(t.runs || 0),
        todayRuns: Number(t.today_runs || 0),
        totalTokens: Number(t.total_tokens || 0),
        todayTokens: Number(t.today_tokens || 0),
        cacheReadTokens: Number(t.cache_read_tokens || 0),
      },
    };
  }

  async listRecentQuotaAlerts({ hours = 24, limit = 20 } = {}) {
    const safeHours = Math.min(24 * 30, Math.max(1, Math.round(Number(hours || 24))));
    const safeLimit = Math.min(100, Math.max(1, Math.round(Number(limit || 20))));
    const res = await this.pool.query(
      `SELECT id, item_id, project_slug, harness, model, metadata, finished_at, updated_at, created_at
       FROM agent_sessions
       WHERE metadata ? 'quota_alert'
         AND COALESCE(finished_at, updated_at, created_at) >= NOW() - ($1::int * INTERVAL '1 hour')
       ORDER BY COALESCE(finished_at, updated_at, created_at) DESC
       LIMIT $2`,
      [safeHours, safeLimit]
    );
    return res.rows.map((r) => {
      const occurredRaw = r.metadata?.quota_alert?.occurredAt || r.finished_at || r.updated_at || r.created_at;
      return {
        sessionId: r.id,
        itemId: r.item_id,
        project: r.project_slug,
        harness: normalizeHarnessId(r.harness, DEFAULT_HARNESS_ID),
        model: r.model || '',
        occurredAt: occurredRaw instanceof Date ? occurredRaw.toISOString() : String(occurredRaw || ''),
        alert: r.metadata?.quota_alert || null,
      };
    });
  }

  async getUsageSummary({ days = 7, project = '', harness = '', includeSubagents = false, now = new Date() } = {}) {
    const safeDays = Math.min(90, Math.max(1, Math.round(Number(days || 7))));
    const queryDays = Math.max(safeDays, 7);
    const nowDate = now instanceof Date ? now : new Date(now);
    const cutoff = new Date(
      Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate()) -
        (queryDays - 1) * 86400000
    );
    const cleanProject = String(project || '').trim();
    const cleanHarness = normalizeHarnessId(harness);

    const res = await this.pool.query(
      `SELECT id, item_id, project_slug, parent_session_id, harness, model, status,
              input_tokens, output_tokens, thinking_tokens, cache_read_tokens, total_tokens,
              num_turns, duration_ms, metadata, started_at, finished_at, created_at
       FROM agent_sessions
       WHERE ($1::boolean OR parent_session_id IS NULL)
         AND COALESCE(finished_at, started_at, created_at) >= $2
         AND ($3::text = '' OR LOWER(project_slug) = LOWER($3))
         AND ($4::text = '' OR LOWER(harness) = LOWER($4))
       ORDER BY COALESCE(finished_at, started_at, created_at) DESC
       LIMIT 10000`,
      [Boolean(includeSubagents), cutoff.toISOString(), cleanProject, cleanHarness]
    );

    const normalizedRows = res.rows.map((r) => ({
      ...r,
      started_at: r.started_at instanceof Date ? r.started_at.toISOString() : r.started_at,
      finished_at: r.finished_at instanceof Date ? r.finished_at.toISOString() : r.finished_at,
      created_at: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
    }));

    return aggregateUsageSessions(normalizedRows, {
      days: safeDays,
      project: cleanProject,
      harness: cleanHarness,
      includeSubagents: Boolean(includeSubagents),
      now: nowDate,
    });
  }

  // ---- App Settings & Agent Policy ----

  async getSetting(key, fallback = null, client = this.pool) {
    const res = await client.query('SELECT value FROM app_settings WHERE key = $1', [key]);
    return res.rows[0] ? res.rows[0].value : fallback;
  }

  async setSetting(key, value, client = this.pool) {
    await client.query(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [key, JSON.stringify(value ?? {})]
    );
    return value;
  }

  async getAgentPolicy(client = this.pool) {
    const raw = (await this.getSetting('agent_policy', null, client)) || {};
    const defaultDispatchPolicy = VALID_DISPATCH_POLICIES.includes(raw.defaultDispatchPolicy)
      ? raw.defaultDispatchPolicy
      : 'approval';
    const byProject = {};
    if (raw.byProject && typeof raw.byProject === 'object') {
      for (const [slug, val] of Object.entries(raw.byProject)) {
        if (VALID_DISPATCH_POLICIES.includes(val)) {
          byProject[slug] = val;
        }
      }
    }
    return { defaultDispatchPolicy, byProject };
  }

  async updateAgentPolicy({ defaultDispatchPolicy, project, dispatchPolicy } = {}) {
    const current = await this.getAgentPolicy();
    const next = {
      defaultDispatchPolicy: VALID_DISPATCH_POLICIES.includes(defaultDispatchPolicy)
        ? defaultDispatchPolicy
        : current.defaultDispatchPolicy,
      byProject: { ...current.byProject },
    };
    if (project) {
      const clean = slugify(project);
      if (dispatchPolicy === '' || dispatchPolicy === 'inherit' || dispatchPolicy === null) {
        delete next.byProject[clean];
      } else if (VALID_DISPATCH_POLICIES.includes(dispatchPolicy)) {
        next.byProject[clean] = dispatchPolicy;
      } else {
        throw new Error(`Invalid dispatchPolicy "${dispatchPolicy}". Use: approval, direct, inherit`);
      }
    }
    await this.setSetting('agent_policy', next);
    return next;
  }

  async getEffectiveDispatchPolicy(projectSlug, clientOrOptions = this.pool, options = {}) {
    const isOptionsArg =
      clientOrOptions &&
      typeof clientOrOptions === 'object' &&
      typeof clientOrOptions.query !== 'function';
    const client = isOptionsArg ? this.pool : clientOrOptions || this.pool;
    const opts = isOptionsArg ? clientOrOptions : options || {};
    if (opts?.forceApproval) return 'approval';
    const policy = await this.getAgentPolicy(client);
    const clean = slugify(projectSlug || 'general');
    return policy.byProject[clean] || policy.defaultDispatchPolicy || 'approval';
  }

  async getHarnessSettings(client = this.pool) {
    const raw = (await this.getSetting('harness_settings', null, client)) || {};
    return {
      defaultHarness: normalizeHarnessId(raw.defaultHarness, DEFAULT_HARNESS_ID),
      defaultModel: String(raw.defaultModel || '').trim(),
      orchestration: normalizeOrchestrationConfig(raw.orchestration),
    };
  }

  async updateHarnessSettings({ defaultHarness, defaultModel, orchestration, project, harness, model } = {}) {
    if (orchestration && typeof orchestration === 'object') {
      const orchProfileCheck = validatePipelineProfileCandidates(
        orchestration.pipelineProfile,
        orchestration.pipeline_profile
      );
      if (!orchProfileCheck.ok) {
        throw createInvalidPipelineProfileError(orchProfileCheck.error);
      }
    }
    const current = await this.getHarnessSettings();
    const incomingOrchProfile =
      orchestration && typeof orchestration === 'object'
        ? normalizePipelineProfile(
            orchestration.pipelineProfile ?? orchestration.pipeline_profile,
            ''
          )
        : '';
    const next = {
      defaultHarness:
        defaultHarness !== undefined
          ? normalizeHarnessId(defaultHarness, DEFAULT_HARNESS_ID)
          : current.defaultHarness,
      defaultModel:
        defaultModel !== undefined ? String(defaultModel || '').trim() : current.defaultModel,
      orchestration:
        orchestration !== undefined
          ? normalizeOrchestrationConfig({
              ...current.orchestration,
              ...(orchestration && typeof orchestration === 'object' ? orchestration : {}),
              pipelineProfile:
                incomingOrchProfile ||
                current.orchestration?.pipelineProfile ||
                DEFAULT_PIPELINE_PROFILE,
              stages: {
                ...(current.orchestration?.stages || {}),
                ...(orchestration?.stages && typeof orchestration.stages === 'object'
                  ? orchestration.stages
                  : {}),
              },
            })
          : current.orchestration,
    };
    await this.setSetting('harness_settings', next);
    if (project) {
      const clean = slugify(project);
      await this.updateProject(clean, {
        ...(harness !== undefined ? { default_harness: normalizeHarnessId(harness) } : {}),
        ...(model !== undefined ? { default_model: String(model || '').trim() } : {}),
      });
    }
    return next;
  }

  async getModelSettings(client = this.pool) {
    const raw = (await this.getSetting('model_settings', null, client)) || {};
    return normalizeModelSettings(raw);
  }

  async updateModelSettings(patch = {}) {
    const [current, harnessSettings] = await Promise.all([
      this.getModelSettings(),
      this.getHarnessSettings(),
    ]);
    const next = applyModelSettingsUpdate(current, patch, {
      defaultHarness: harnessSettings.defaultHarness,
    });
    await this.setSetting('model_settings', next);
    return next;
  }

  async getWorktreeSettings(client = this.pool) {
    const raw = (await this.getSetting(WORKTREE_SETTINGS_KEY, null, client)) || {};
    return normalizeWorktreeSettings(raw);
  }

  async saveWorktreeSettings(patch = {}) {
    const current = await this.getWorktreeSettings();
    const next = mergeWorktreeSettings(current, patch);
    await this.setSetting(WORKTREE_SETTINGS_KEY, next);
    return next;
  }

  async getAuthTotpRecord(username = 'admin', client = this.pool) {
    const key = String(username || 'admin').trim().toLowerCase() || 'admin';
    const map = (await this.getSetting('auth_totp', null, client)) || {};
    if (!map || typeof map !== 'object') return null;
    return map[key] || null;
  }

  async saveAuthTotpRecord(username = 'admin', record, client = this.pool) {
    const key = String(username || 'admin').trim().toLowerCase() || 'admin';
    const existing = (await this.getSetting('auth_totp', null, client)) || {};
    const next = { ...(existing && typeof existing === 'object' ? existing : {}), [key]: record };
    await this.setSetting('auth_totp', next, client);
    return record;
  }

  async deleteAuthTotpRecord(username = 'admin', client = this.pool) {
    const key = String(username || 'admin').trim().toLowerCase() || 'admin';
    const existing = (await this.getSetting('auth_totp', null, client)) || {};
    const next = { ...(existing && typeof existing === 'object' ? existing : {}) };
    delete next[key];
    await this.setSetting('auth_totp', next, client);
    return true;
  }

  async getAuthSessionEpoch(client = this.pool) {
    const raw = await this.getSetting('auth_session_epoch', null, client);
    const parsed = Number(typeof raw === 'object' && raw !== null ? raw.epoch : raw);
    return Number.isInteger(parsed) && parsed >= 1 ? parsed : 1;
  }

  async bumpAuthSessionEpoch() {
    return withTransaction(this.pool, async (client) => {
      await client.query(
        `INSERT INTO app_settings (key, value, updated_at)
         VALUES ('auth_session_epoch', '{"epoch":1}'::jsonb, NOW())
         ON CONFLICT (key) DO NOTHING`
      );
      const res = await client.query(
        `SELECT value FROM app_settings WHERE key = 'auth_session_epoch' FOR UPDATE`
      );
      const raw = res.rows[0]?.value;
      const current = Number(typeof raw === 'object' && raw !== null ? raw.epoch : raw);
      const safeCurrent = Number.isInteger(current) && current >= 1 ? current : 1;
      const next = safeCurrent + 1;
      await this.setSetting(
        'auth_session_epoch',
        { epoch: next, updatedAt: new Date().toISOString() },
        client
      );
      return next;
    });
  }

  async getTerminalSecuritySettings({ defaultStepUpGraceMinutes = 20 } = {}, client = this.pool) {
    const raw = await this.getSetting('terminal_security_settings', null, client);
    const hasSaved = raw && typeof raw === 'object' && raw.stepUpGraceMinutes !== undefined;
    const rawVal = hasSaved ? raw.stepUpGraceMinutes : defaultStepUpGraceMinutes;
    const n = Number(rawVal);
    const stepUpGraceMinutes = Number.isFinite(n) ? Math.max(0, Math.min(60, Math.floor(n))) : 20;
    return {
      stepUpGraceMinutes,
      configured: Boolean(hasSaved),
    };
  }

  async updateTerminalSecuritySettings({ stepUpGraceMinutes } = {}, client = this.pool) {
    const n = Number(stepUpGraceMinutes);
    if (!Number.isFinite(n) || n < 0 || n > 60) {
      const err = new Error('stepUpGraceMinutes must be a number between 0 and 60.');
      err.status = 400;
      throw err;
    }
    const next = { stepUpGraceMinutes: Math.floor(n) };
    await this.setSetting('terminal_security_settings', next, client);
    return { ...next, configured: true };
  }

  // ---- Web Terminal Audit Log (FEAT-022) ----

  _mapTerminalSessionRow(r) {
    if (!r) return null;
    return {
      id: r.id,
      user: r.username,
      username: r.username,
      ip: r.ip || '',
      runner_id: r.runner_id,
      project_slug: r.project_slug || '',
      cwd: r.cwd || '',
      cols: Number(r.cols || 80),
      rows: Number(r.rows || 24),
      status: r.status || 'active',
      started_at: r.started_at instanceof Date ? r.started_at.toISOString() : r.started_at,
      ended_at: r.ended_at instanceof Date ? r.ended_at.toISOString() : r.ended_at || null,
      close_reason: r.close_reason || '',
      exit_code: r.exit_code === undefined ? null : r.exit_code,
    };
  }

  async createTerminalSession({
    id,
    username = 'admin',
    ip = '',
    runnerId,
    projectSlug = '',
    cwd = '',
    cols = 80,
    rows = 24,
    startedAt = null,
  } = {}) {
    const cleanId = String(id || '').trim() || crypto.randomUUID();
    const res = await this.pool.query(
      `INSERT INTO terminal_sessions
        (id, username, ip, runner_id, project_slug, cwd, cols, rows, status, started_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'active', COALESCE($9::timestamptz, NOW()))
       RETURNING *`,
      [
        cleanId,
        String(username || 'admin'),
        String(ip || ''),
        String(runnerId || ''),
        String(projectSlug || ''),
        String(cwd || ''),
        Number(cols || 80),
        Number(rows || 24),
        startedAt || null,
      ]
    );
    return this._mapTerminalSessionRow(res.rows[0]);
  }

  async updateTerminalSession(id, { cwd, cols, rows, status } = {}) {
    const sets = [];
    const vals = [];
    let idx = 1;
    if (cwd !== undefined) {
      sets.push(`cwd = $${idx++}`);
      vals.push(String(cwd || ''));
    }
    if (cols !== undefined) {
      sets.push(`cols = $${idx++}`);
      vals.push(Number(cols || 80));
    }
    if (rows !== undefined) {
      sets.push(`rows = $${idx++}`);
      vals.push(Number(rows || 24));
    }
    if (status !== undefined) {
      sets.push(`status = $${idx++}`);
      vals.push(String(status || 'active'));
    }
    if (sets.length === 0) return null;
    vals.push(String(id));
    const res = await this.pool.query(
      `UPDATE terminal_sessions SET ${sets.join(', ')} WHERE id = $${idx} RETURNING *`,
      vals
    );
    return this._mapTerminalSessionRow(res.rows[0]);
  }

  async closeTerminalSession(id, { closeReason = 'closed', exitCode = null, endedAt = null } = {}) {
    const res = await this.pool.query(
      `UPDATE terminal_sessions
       SET status = 'closed',
           ended_at = COALESCE(ended_at, COALESCE($2::timestamptz, NOW())),
           close_reason = CASE WHEN close_reason = '' THEN $3 ELSE close_reason END,
           exit_code = COALESCE(exit_code, $4)
       WHERE id = $1
       RETURNING *`,
      [
        String(id),
        endedAt || null,
        String(closeReason || 'closed'),
        exitCode === undefined ? null : exitCode,
      ]
    );
    return this._mapTerminalSessionRow(res.rows[0]);
  }

  async closeStaleTerminalSessions({ runnerId = '', closeReason = 'runner_disconnected' } = {}) {
    const cleanRunner = String(runnerId || '').trim();
    const res = await this.pool.query(
      `UPDATE terminal_sessions
       SET status = 'closed',
           ended_at = COALESCE(ended_at, NOW()),
           close_reason = CASE WHEN close_reason = '' THEN $2 ELSE close_reason END
       WHERE status = 'active'
         AND ($1::text = '' OR runner_id = $1)
       RETURNING id`,
      [cleanRunner, String(closeReason || 'runner_disconnected')]
    );
    return res.rowCount || 0;
  }

  async listTerminalSessions({ limit = 50, runnerId = '', status = '' } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
    const cleanRunner = String(runnerId || '').trim();
    const cleanStatus = String(status || '').trim();
    const res = await this.pool.query(
      `SELECT *
       FROM terminal_sessions
       WHERE ($1::text = '' OR runner_id = $1)
         AND ($2::text = '' OR status = $2)
       ORDER BY started_at DESC
       LIMIT $3`,
      [cleanRunner, cleanStatus, safeLimit]
    );
    return res.rows.map((r) => this._mapTerminalSessionRow(r));
  }

  // ---- One-Time Runner Pairing Tokens (FEAT-020) ----

  _mapRunnerPairingTokenRow(r) {
    if (!r) return null;
    return {
      id: r.id,
      token_prefix: r.token_prefix || '',
      label: r.label || '',
      created_by: r.created_by || 'admin',
      created_at: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
      expires_at: r.expires_at instanceof Date ? r.expires_at.toISOString() : r.expires_at,
      used_at: r.used_at instanceof Date ? r.used_at.toISOString() : r.used_at || null,
      revoked_at: r.revoked_at instanceof Date ? r.revoked_at.toISOString() : r.revoked_at || null,
      redeemed_by_runner_id: r.redeemed_by_runner_id || '',
      redeemed_by_name: r.redeemed_by_name || '',
      redeemed_ip: r.redeemed_ip || '',
    };
  }

  async createRunnerPairingToken({
    id,
    tokenHash,
    tokenPrefix = '',
    label = '',
    createdBy = 'admin',
    createdAt = null,
    expiresAt,
  } = {}) {
    const cleanId = String(id || '').trim() || crypto.randomUUID();
    const cleanHash = String(tokenHash || '').trim();
    if (!cleanHash) throw new Error('tokenHash is required.');
    if (!expiresAt) throw new Error('expiresAt is required.');
    const res = await this.pool.query(
      `INSERT INTO runner_pairing_tokens
        (id, token_hash, token_prefix, label, created_by, created_at, expires_at)
       VALUES ($1, $2, $3, $4, $5, COALESCE($6::timestamptz, NOW()), $7::timestamptz)
       RETURNING *`,
      [
        cleanId,
        cleanHash,
        String(tokenPrefix || '').slice(0, 24),
        String(label || '').trim().slice(0, 120),
        String(createdBy || 'admin').trim().slice(0, 80),
        createdAt || null,
        expiresAt,
      ]
    );
    return this._mapRunnerPairingTokenRow(res.rows[0]);
  }

  async listRunnerPairingTokens({ limit = 30 } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 30)));
    const res = await this.pool.query(
      `SELECT *
       FROM runner_pairing_tokens
       ORDER BY created_at DESC
       LIMIT $1`,
      [safeLimit]
    );
    return res.rows.map((r) => this._mapRunnerPairingTokenRow(r));
  }

  async consumeRunnerPairingToken(tokenHash, { runnerId = '', runnerName = '', ip = '', now = null } = {}) {
    const cleanHash = String(tokenHash || '').trim();
    if (!cleanHash) return null;
    const res = await this.pool.query(
      `UPDATE runner_pairing_tokens
       SET used_at = COALESCE($5::timestamptz, NOW()),
           redeemed_by_runner_id = $2,
           redeemed_by_name = $3,
           redeemed_ip = $4
       WHERE token_hash = $1
         AND used_at IS NULL
         AND revoked_at IS NULL
         AND expires_at > COALESCE($5::timestamptz, NOW())
       RETURNING *`,
      [
        cleanHash,
        String(runnerId || '').trim().slice(0, 120),
        String(runnerName || '').trim().slice(0, 120),
        String(ip || '').trim().slice(0, 120),
        now || null,
      ]
    );
    return this._mapRunnerPairingTokenRow(res.rows[0]);
  }

  async revokeRunnerPairingToken(id, { now = null } = {}) {
    const cleanId = String(id || '').trim();
    if (!cleanId) return null;
    const res = await this.pool.query(
      `UPDATE runner_pairing_tokens
       SET revoked_at = COALESCE($2::timestamptz, NOW())
       WHERE id = $1
         AND used_at IS NULL
         AND revoked_at IS NULL
       RETURNING *`,
      [cleanId, now || null]
    );
    return this._mapRunnerPairingTokenRow(res.rows[0]);
  }

  // ---- QA Workbench & Living Functionality Tree (FEAT-095) ----

  async getQaProjectBaselines() {
    return dbGetQaProjectBaselines(this.pool);
  }

  async upsertQaProjectSnapshots(runnerId, snapshots) {
    return dbUpsertQaProjectSnapshots(this.pool, runnerId, snapshots);
  }

  async getQaProjectState(slug) {
    return dbGetQaProjectState(this.pool, slug);
  }

  async listQaOverview() {
    return dbListQaOverview(this.pool);
  }

  async recordQaRunFromSession(opts) {
    return dbRecordQaRunFromSession(this.pool, opts);
  }

  async listQaRuns(slug, opts) {
    return dbListQaRuns(this.pool, slug, opts);
  }

  async listQaFindings(slug, opts) {
    return dbListQaFindings(this.pool, slug, opts);
  }

  async triageQaFinding(slug, findingId, opts) {
    return dbTriageQaFinding(this, slug, findingId, opts);
  }

  async listQaTreeComments(slug, opts) {
    return dbListQaTreeComments(this.pool, slug, opts);
  }

  async createQaTreeComment(slug, opts) {
    return dbCreateQaTreeComment(this.pool, slug, opts);
  }

  async deleteQaTreeComment(slug, commentId) {
    return dbDeleteQaTreeComment(this.pool, slug, commentId);
  }

  async applyQaTreeChange(slug, opts) {
    return dbApplyQaTreeChange(this, slug, opts);
  }

  // ---- Unified Knowledge Graph & Vault Sync (FEAT-115) ----

  async upsertKnowledgeNote(note) {
    return dbUpsertKnowledgeNote(this.pool, note);
  }

  async getKnowledgeNote(notePath) {
    return dbGetKnowledgeNote(this.pool, notePath);
  }

  async listKnowledgeNotes(opts) {
    return dbListKnowledgeNotes(this.pool, opts);
  }

  async deleteKnowledgeNote(notePath) {
    return dbDeleteKnowledgeNote(this.pool, notePath);
  }

  async upsertGraphNode(node, opts) {
    return dbUpsertGraphNode(this.pool, node, opts);
  }

  async replaceGraphEdgesForSource(srcId, edges, opts) {
    return dbReplaceGraphEdgesForSource(this.pool, srcId, edges, opts);
  }

  async indexKnowledgeNote(opts) {
    return dbIndexKnowledgeNote(this.pool, opts);
  }

  async searchGraphNodes(opts) {
    return dbSearchGraphNodes(this.pool, opts);
  }

  async getGraphNeighborhood(opts) {
    return dbGetGraphNeighborhood(this.pool, opts);
  }

  async getKnowledgeSyncState(vaultId) {
    return dbGetKnowledgeSyncState(this.pool, vaultId);
  }

  async acquireKnowledgeSyncLease(opts) {
    return dbAcquireKnowledgeSyncLease(this.pool, opts);
  }

  async releaseKnowledgeSyncLease(opts) {
    return dbReleaseKnowledgeSyncLease(this.pool, opts);
  }

  async updateKnowledgeSyncState(opts) {
    return dbUpdateKnowledgeSyncState(this.pool, opts);
  }

  async enqueueKnowledgePendingWrite(opts) {
    return dbEnqueueKnowledgePendingWrite(this.pool, opts);
  }

  async listKnowledgePendingWrites(opts) {
    return dbListKnowledgePendingWrites(this.pool, opts);
  }

  async claimKnowledgePendingWrites(opts) {
    return dbClaimKnowledgePendingWrites(this.pool, opts);
  }

  async completeKnowledgePendingWrite(id, opts) {
    return dbCompleteKnowledgePendingWrite(this.pool, id, opts);
  }

  async getKnowledgeVaultSettings(client = this.pool) {
    const raw = (await this.getSetting(KNOWLEDGE_VAULT_SETTINGS_KEY, null, client)) || {};
    return normalizeKnowledgeVaultSettings(raw);
  }

  async saveKnowledgeVaultSettings(patch = {}, client = this.pool) {
    const current = await this.getKnowledgeVaultSettings(client);
    const next = normalizeKnowledgeVaultSettings({
      ...current,
      ...(patch && typeof patch === 'object' ? patch : {}),
    });
    await this.setSetting(KNOWLEDGE_VAULT_SETTINGS_KEY, next, client);
    return next;
  }

  async getKnowledgeNotesByPaths(paths) {
    return dbGetKnowledgeNotesByPaths(this.pool, paths);
  }

  async getGraphNode(id) {
    return dbGetGraphNode(this.pool, id);
  }

  async listGraphNodes(opts) {
    return dbListGraphNodes(this.pool, opts);
  }

  async listGraphEdgesForNode(nodeId) {
    return dbListGraphEdgesForNode(this.pool, nodeId);
  }

  async ingestProjectCodeGraph(opts) {
    return dbIngestProjectCodeGraph(this.pool, opts);
  }

  async getKnowledgeHandoffExport() {
    return dbGetKnowledgeHandoffExport(this.pool);
  }

  async getKnowledgeStats() {
    return dbGetKnowledgeStats(this.pool);
  }
}

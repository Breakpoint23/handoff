import crypto from 'node:crypto';
import {
  applyPayloadToItem,
  resolveAcpPermissionOption,
  VALID_PROPOSAL_MODES,
  CLOSED_ITEM_STATUSES,
  AUTO_SUPERSEDE_PROPOSAL_MODES,
  AUTO_SUPERSEDE_DISPATCH_ACTIONS,
} from './db-store.js';
import {
  createKnowledgeMemoryState,
  memUpsertKnowledgeNote,
  memGetKnowledgeNote,
  memListKnowledgeNotes,
  memDeleteKnowledgeNote,
  memUpsertGraphNode,
  memReplaceGraphEdgesForSource,
  memIndexKnowledgeNote,
  memSearchGraphNodes,
  memGetGraphNeighborhood,
  memGetKnowledgeSyncState,
  memAcquireKnowledgeSyncLease,
  memReleaseKnowledgeSyncLease,
  memUpdateKnowledgeSyncState,
  memEnqueueKnowledgePendingWrite,
  memListKnowledgePendingWrites,
  memClaimKnowledgePendingWrites,
  memCompleteKnowledgePendingWrite,
  memApproveNoteUpdateProposal,
  memGetKnowledgeNotesByPaths,
  memGetGraphNode,
  memListGraphNodes,
  memListGraphEdgesForNode,
  memIngestProjectCodeGraph,
  memGetKnowledgeStats,
} from './knowledge/knowledge-memory-store.js';
import {
  KNOWLEDGE_VAULT_SETTINGS_KEY,
  normalizeKnowledgeVaultSettings,
} from './knowledge/knowledge-db-store.js';
import {
  inferVaultZoneAndProject,
  normalizeVaultPath,
} from './knowledge/markdown-graph.js';
import {
  ITEM_AGENT_TYPE,
  ITEM_QA_AGENT_TYPE,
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
import { buildQaFindingTicketSpec } from './qa/bug-report.js';
import { computeTreeStaleness } from './qa/functionality-tree.js';
import {
  QA_FINDING_STATUSES,
  QA_FINDING_TRIAGE_ACTIONS,
  QA_TREE_APPLY_MODES,
  computeQaFindingFingerprint,
  normalizeQaTelemetryPayload,
  shouldAdvanceQaBaseline,
  computeProjectQaOnboardingStatus,
  validateDeepenModuleTarget,
  buildQaTreeApplyTicket,
} from './qa/workbench.js';

function createInvalidPipelineProfileError(message) {
  const err = new Error(message || 'Invalid pipelineProfile.');
  err.status = 400;
  err.code = 'INVALID_PIPELINE_PROFILE';
  return err;
}

/**
 * Shared in-memory Store conforming to DbStore's full v2 contract for fast,
 * deterministic unit & integration tests without requiring external Postgres.
 *
 * Supports: projects, items, canonical Project/Workspace Agent channels,
 * paginated messages, sessions & sub-agents, ACP permissions, dispatch proposals
 * with action overrides, agent policies, runner heartbeats, and project provisioning.
 */
export class MemoryDbStore {
  constructor() {
    const now = new Date().toISOString();
    this.projects = new Map([
      [
        'general',
        {
          slug: 'general',
          name: 'General',
          description: 'Cross-project ideas, bugs, and tasks',
          repo: '',
          default_branch: 'main',
          color: '#6366f1',
          default_harness: '',
          default_model: '',
          preferred_runner_id: '',
          created_at: now,
          updated_at: now,
        },
      ],
    ]);
    this.items = new Map();
    this.messages = [];
    this.msgSeq = 0;
    this.sessions = new Map();
    this.proposals = new Map();
    this.runners = new Map();
    this.provisions = new Map();
    this.terminalSessions = new Map();
    this.pairingTokens = new Map();
    this.settings = new Map();
    this.qaProjectStates = new Map();
    this.qaRuns = new Map();
    this.qaFindings = new Map();
    this.qaTreeComments = new Map();
    this.knowledge = createKnowledgeMemoryState(now);
    this.agentPolicy = { defaultDispatchPolicy: 'approval', byProject: {} };
    this._ensureAgentSync('general');
  }

  // ---- Internal Hydration Helpers ----

  _ensureAgentSync(slug) {
    const clean = slugify(slug || 'general');
    for (const item of this.items.values()) {
      if (item.project === clean && item.type === ITEM_AGENT_TYPE) return item;
    }
    const proj = this.projects.get(clean);
    if (!proj) throw new Error(`Project "${clean}" not found.`);
    const isWs = clean === 'general';
    const id = getAgentItemId(clean);
    const now = new Date().toISOString();
    const item = {
      id,
      project: clean,
      type: ITEM_AGENT_TYPE,
      title: isWs ? 'Workspace Agent' : `${proj.name} Agent`,
      status: 'in_progress',
      priority: 'medium',
      labels: ['agent'],
      author: 'system',
      body: isWs ? 'Cross-project coordinator.' : `Coordinator for ${proj.name}.`,
      code_branch: '',
      code_pr: '',
      chat_id: '',
      chat_harness: '',
      chat_pref_harness: '',
      chat_model: '',
      chat_effort: '',
      created_at: now,
      updated_at: now,
    };
    this.items.set(id, item);
    return item;
  }

  _ensureQaAgentSync(slug) {
    const rawSlug = String(slug || '').trim();
    const clean = rawSlug ? slugify(rawSlug) : '';
    if (!clean || clean === 'general') {
      const err = new Error('QA Agent channels require a concrete project slug (not "general").');
      err.status = 400;
      throw err;
    }
    for (const item of this.items.values()) {
      if (item.project === clean && item.type === ITEM_QA_AGENT_TYPE) return item;
    }
    const proj = this.projects.get(clean);
    if (!proj) throw new Error(`Project "${clean}" not found.`);
    const id = getQaAgentItemId(clean);
    const now = new Date().toISOString();
    const item = {
      id,
      project: clean,
      type: ITEM_QA_AGENT_TYPE,
      title: `${proj.name} QA Agent`,
      status: 'in_progress',
      priority: 'medium',
      labels: ['qa_agent'],
      author: 'system',
      body: `Dedicated read-only QA Agent for ${proj.name}.`,
      code_branch: '',
      code_pr: '',
      chat_id: '',
      chat_harness: '',
      chat_pref_harness: '',
      chat_model: '',
      chat_effort: '',
      created_at: now,
      updated_at: now,
    };
    this.items.set(id, item);
    return item;
  }

  _hydrateProject(p) {
    if (!p) return null;
    const latest = Array.from(this.provisions.values())
      .filter((pr) => pr.project_slug === p.slug)
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0];
    return {
      ...p,
      preferred_runner_id: p.preferred_runner_id || '',
      latest_provision: latest
        ? {
            id: latest.id,
            runner_id: latest.runner_id,
            action: latest.action,
            status: latest.status,
            github_visibility: latest.github_visibility,
            result_path: latest.result_path,
            result_repo_url: latest.result_repo_url,
            error: latest.error,
            updated_at: latest.updated_at,
          }
        : null,
    };
  }

  _hydrateItem(item) {
    if (!item) return null;
    const active = Array.from(this.sessions.values()).find(
      (s) =>
        s.item_id === item.id &&
        !s.parent_session_id &&
        ['queued', 'running', 'waiting_approval'].includes(s.status)
    );
    const pendingProposals = Array.from(this.proposals.values()).filter(
      (p) => p.item_id === item.id && p.status === 'pending'
    ).length;
    const itemMsgs = this.messages.filter((m) => m.item_id === item.id);
    const visibleMessages = itemMsgs.filter(
      (m) => m.kind !== 'tool_call' && m.kind !== 'tool_result' && m.kind !== 'thought'
    );
    const latestVisible = visibleMessages[visibleMessages.length - 1] || null;
    return {
      ...item,
      chat_harness: item.chat_harness || (item.chat_id ? DEFAULT_HARNESS_ID : ''),
      chat_pref_harness: item.chat_pref_harness || '',
      chat_model: item.chat_model || '',
      chat_effort: item.chat_effort || '',
      active_session: active
        ? {
            id: active.id,
            action: active.action,
            status: active.status,
            harness: active.harness || DEFAULT_HARNESS_ID,
            model: active.model || '',
            reasoning_effort: active.reasoning_effort || '',
            runner_id: active.runner_id || null,
            target_runner_id: active.target_runner_id || '',
            started_at: active.started_at,
          }
        : null,
      pending_proposals_count: pendingProposals,
      messages_count: itemMsgs.length,
      last_message: latestVisible
        ? {
            sender_type: latestVisible.sender_type,
            sender_name: latestVisible.sender_name,
            kind: latestVisible.kind,
            content: String(latestVisible.content || '').slice(0, 280),
            created_at: latestVisible.created_at,
          }
        : null,
    };
  }

  // ---- Projects ----

  async getProjects() {
    return Array.from(this.projects.values()).map((p) => this._hydrateProject(p));
  }

  async getProject(slug) {
    return this._hydrateProject(this.projects.get(slug) || null);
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
    const finalSlug = slugify(slug || name);
    if (this.projects.has(finalSlug)) throw new Error(`Project "${finalSlug}" already exists.`);
    const now = new Date().toISOString();
    const p = {
      slug: finalSlug,
      name: String(name || finalSlug).trim(),
      description,
      repo,
      default_branch: default_branch || 'main',
      color,
      default_harness: normalizeHarnessId(default_harness ?? defaultHarness ?? ''),
      default_model: String(default_model ?? defaultModel ?? '').trim(),
      preferred_runner_id: String(preferred_runner_id ?? preferredRunnerId ?? '').trim(),
      created_at: now,
      updated_at: now,
    };
    this.projects.set(finalSlug, p);
    this._ensureAgentSync(finalSlug);
    if (finalSlug !== 'general') {
      this._ensureQaAgentSync(finalSlug);
    }
    return this._hydrateProject(p);
  }

  async updateProject(slug, updates = {}) {
    const prev = this.projects.get(slug);
    if (!prev) throw new Error(`Project "${slug}" not found.`);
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
    const rawPreferredRunner =
      updates.preferred_runner_id !== undefined
        ? updates.preferred_runner_id
        : updates.preferredRunnerId !== undefined
          ? updates.preferredRunnerId
          : undefined;
    const next = {
      ...prev,
      ...updates,
      slug,
      default_harness:
        rawHarness !== undefined ? normalizeHarnessId(rawHarness) : prev.default_harness || '',
      default_model: rawModel !== undefined ? String(rawModel || '').trim() : prev.default_model || '',
      preferred_runner_id:
        rawPreferredRunner !== undefined
          ? String(rawPreferredRunner || '').trim()
          : prev.preferred_runner_id || '',
      updated_at: new Date().toISOString(),
    };
    this.projects.set(slug, next);
    if (slug !== 'general' && next.name !== prev.name) {
      for (const it of this.items.values()) {
        if (it.project === slug && it.type === ITEM_AGENT_TYPE && it.title === `${prev.name} Agent`) {
          it.title = `${next.name} Agent`;
          it.updated_at = next.updated_at;
        } else if (
          it.project === slug &&
          it.type === ITEM_QA_AGENT_TYPE &&
          it.title === `${prev.name} QA Agent`
        ) {
          it.title = `${next.name} QA Agent`;
          it.updated_at = next.updated_at;
        }
      }
    }
    return this._hydrateProject(next);
  }

  async deleteProject(slug) {
    if (slug === 'general') throw new Error('Cannot delete general');
    const nonAgentCount = Array.from(this.items.values()).filter(
      (i) => i.project === slug && !isSystemChannelItem(i)
    ).length;
    if (nonAgentCount > 0) {
      throw new Error(`Project "${slug}" still has ${nonAgentCount} item(s).`);
    }
    for (const [id, it] of this.items.entries()) {
      if (it.project === slug && isSystemChannelItem(it)) this.items.delete(id);
    }
    this.qaProjectStates.delete(slug);
    for (const [id, r] of this.qaRuns.entries()) {
      if (r.project_slug === slug) this.qaRuns.delete(id);
    }
    for (const [id, f] of this.qaFindings.entries()) {
      if (f.project_slug === slug) this.qaFindings.delete(id);
    }
    for (const [id, c] of this.qaTreeComments.entries()) {
      if (c.project_slug === slug) this.qaTreeComments.delete(id);
    }
    this.projects.delete(slug);
    return { deleted: slug };
  }

  // ---- Project Provisioning ----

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
    const slug = slugify(projectSlug);
    const project = this.projects.get(slug);
    if (!project) throw new Error(`Project "${slug}" not found.`);
    const cleanTargetRunner = String(targetRunnerId || '').trim();
    const existingActive = Array.from(this.provisions.values()).find(
      (pr) =>
        pr.project_slug === slug &&
        String(pr.target_runner_id || '') === cleanTargetRunner &&
        (pr.status === 'queued' || pr.status === 'running')
    );
    if (existingActive) {
      return { provision: existingActive, project: this._hydrateProject(project), reused: true };
    }
    const now = new Date().toISOString();
    const effectiveRepo = repoUrl || project.repo || '';
    const provision = {
      id: crypto.randomUUID(),
      project: slug,
      project_slug: slug,
      runner_id: null,
      target_runner_id: cleanTargetRunner,
      action: action || (effectiveRepo ? 'clone' : 'create'),
      status: 'queued',
      github_visibility: githubVisibility || 'none',
      repo_url: effectiveRepo,
      local_path: localPath || '',
      default_branch: defaultBranch || project.default_branch || 'main',
      options: options || {},
      result_repo_url: '',
      result_path: '',
      log: '',
      error: '',
      requested_by: requestedBy || 'user',
      started_at: null,
      finished_at: null,
      created_at: now,
      updated_at: now,
    };
    this.provisions.set(provision.id, provision);
    return { provision, project: this._hydrateProject(project), reused: false };
  }

  async listProjectProvisions({ projectSlug = null, status = null, limit = 30 } = {}) {
    let arr = Array.from(this.provisions.values());
    if (projectSlug) arr = arr.filter((p) => p.project_slug === slugify(projectSlug));
    if (status) arr = arr.filter((p) => p.status === status);
    return arr.slice(0, limit);
  }

  async claimNextProjectProvision({ runnerId }) {
    const next = Array.from(this.provisions.values()).find(
      (p) => p.status === 'queued' && (!p.target_runner_id || p.target_runner_id === runnerId)
    );
    if (!next) return null;
    next.status = 'running';
    next.runner_id = runnerId || null;
    next.started_at = new Date().toISOString();
    next.updated_at = next.started_at;
    return { provision: next, project: this._hydrateProject(this.projects.get(next.project_slug)) };
  }

  async completeProjectProvision(
    id,
    { status = 'completed', resultPath = '', resultRepoUrl = '', defaultBranch = '', log = '', error = '' } = {}
  ) {
    const prov = this.provisions.get(id);
    if (!prov) throw new Error(`Provision "${id}" not found.`);
    prov.status = status === 'failed' ? 'failed' : 'completed';
    prov.result_path = resultPath;
    prov.result_repo_url = resultRepoUrl;
    prov.log = log;
    prov.error = error;
    prov.finished_at = new Date().toISOString();
    prov.updated_at = prov.finished_at;

    const proj = this.projects.get(prov.project_slug);
    if (prov.status === 'completed' && proj) {
      if (resultRepoUrl && (!proj.repo || (!proj.repo.startsWith('http') && !proj.repo.startsWith('git@')))) {
        proj.repo = resultRepoUrl;
      }
      if (defaultBranch) proj.default_branch = defaultBranch;
      proj.updated_at = prov.finished_at;
    }
    return { provision: prov, project: this._hydrateProject(proj) };
  }

  // ---- Agent Channels & Items ----

  async ensureProjectAgent(slug) {
    return this._hydrateItem(this._ensureAgentSync(slug));
  }

  async ensureProjectQaAgent(slug) {
    return this._hydrateItem(this._ensureQaAgentSync(slug));
  }

  async listAgentChannels() {
    for (const slug of this.projects.keys()) this._ensureAgentSync(slug);
    return Array.from(this.items.values())
      .filter((i) => i.type === ITEM_AGENT_TYPE)
      .map((i) => this._hydrateItem(i));
  }

  async listItems(filters = {}) {
    return Array.from(this.items.values())
      .filter((i) => {
        if (filters.type && filters.type !== 'all') {
          if (i.type !== filters.type) return false;
        } else if (!filters.includeAgents && isSystemChannelItem(i)) {
          return false;
        }
        if (filters.project && filters.project !== 'all' && i.project !== filters.project) return false;
        if (filters.status && filters.status !== 'all' && i.status !== filters.status) return false;
        return true;
      })
      .map((i) => this._hydrateItem(i));
  }

  async getItem(id) {
    const found = Array.from(this.items.values()).find(
      (i) => i.id.toLowerCase() === String(id || '').toLowerCase()
    );
    return this._hydrateItem(found || null);
  }

  async createItem(input) {
    const type = input.type === 'feature' ? 'feature' : 'bug';
    const prefix = type === 'feature' ? 'FEAT' : 'BUG';
    const nextNum =
      Array.from(this.items.values()).filter((i) => i.id.startsWith(`${prefix}-`)).length + 1;
    const id = input.id || `${prefix}-${String(nextNum).padStart(3, '0')}`;
    const project = slugify(input.project || 'general');
    if (!this.projects.has(project)) {
      await this.createProject({ name: project, slug: project });
    }
    const now = new Date().toISOString();
    const chatId = String(input.chat_id || input.chatId || '').trim();
    const chatHarness = chatId
      ? normalizeHarnessId(input.chat_harness ?? input.chatHarness ?? '', DEFAULT_HARNESS_ID)
      : '';
    const chatModel = cleanModelId(input.chat_model ?? input.chatModel ?? '', { treatInheritAsEmpty: true });
    const chatEffort = cleanReasoningEffort(input.chat_effort ?? input.chatEffort ?? '', {
      strict: Boolean(String(input.chat_effort ?? input.chatEffort ?? '').trim()),
    });
    let chatPrefHarness = normalizeHarnessId(input.chat_pref_harness ?? input.chatPrefHarness ?? '');
    if ((chatModel || chatEffort) && !chatPrefHarness) {
      const globalHarness = await this.getHarnessSettings();
      chatPrefHarness = chatHarness || globalHarness.defaultHarness || DEFAULT_HARNESS_ID;
    }
    const item = {
      id,
      project,
      type,
      title: String(input.title || 'Untitled').trim(),
      status: input.status || 'todo',
      priority: input.priority || 'medium',
      labels: Array.isArray(input.labels) ? input.labels : [],
      author: input.author || 'user',
      body: input.body || '',
      code_branch: input.code_branch || '',
      code_pr: input.code_pr || '',
      chat_id: chatId,
      chat_harness: chatHarness,
      chat_pref_harness: chatPrefHarness,
      chat_model: chatModel,
      chat_effort: chatEffort,
      created_at: input.created_at || now,
      updated_at: input.updated_at || now,
    };
    this.items.set(id, item);
    return this._hydrateItem(item);
  }

  async updateItem(
    id,
    updates,
    _client = null,
    { supersededOut = null, excludeProposalIds = [], appliedSessionId = null } = {}
  ) {
    const existing = await this.getItem(id);
    if (!existing) throw new Error(`Item "${id}" not found.`);
    const merged = applyPayloadToItem(existing, updates);
    const explicitChatHarness =
      updates.chat_harness !== undefined
        ? updates.chat_harness
        : updates.chatHarness !== undefined
          ? updates.chatHarness
          : undefined;
    merged.chat_harness = !merged.chat_id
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
    merged.chat_pref_harness =
      rawPrefHarness !== undefined
        ? normalizeHarnessId(rawPrefHarness)
        : existing.chat_pref_harness || '';
    merged.chat_model =
      rawChatModel !== undefined
        ? cleanModelId(rawChatModel, { treatInheritAsEmpty: true })
        : existing.chat_model || '';
    merged.chat_effort =
      rawChatEffort !== undefined
        ? cleanReasoningEffort(rawChatEffort, { strict: true })
        : existing.chat_effort || '';
    if ((merged.chat_model || merged.chat_effort) && !merged.chat_pref_harness) {
      const proj = this.projects.get(merged.project) || {};
      const globalHarness = await this.getHarnessSettings();
      merged.chat_pref_harness =
        merged.chat_harness ||
        normalizeHarnessId(proj.default_harness || '') ||
        globalHarness.defaultHarness ||
        DEFAULT_HARNESS_ID;
    }
    merged.updated_at = new Date().toISOString();
    this.items.set(existing.id, merged);
    if (CLOSED_ITEM_STATUSES.includes(merged.status)) {
      const superseded = await this.supersedeStaleProposals(existing.id, {
        reason: `Superseded: item marked ${merged.status}`,
        author: updates.author || 'system',
        excludeProposalIds,
        modes: [...AUTO_SUPERSEDE_PROPOSAL_MODES, 'merge'],
      });
      if (Array.isArray(supersededOut) && superseded.length > 0) {
        supersededOut.push(...superseded);
      }
      const nowIso = new Date().toISOString();
      for (const c of this.qaTreeComments.values()) {
        if (c.status !== 'applying' || c.apply_item_id !== existing.id) continue;
        if (merged.status === 'done') {
          c.status = 'applied';
          if (appliedSessionId) c.applied_session_id = appliedSessionId;
          c.updated_at = nowIso;
        } else if (merged.status === 'wont_fix') {
          c.status = 'open';
          c.apply_item_id = null;
          c.apply_proposal_id = null;
          c.updated_at = nowIso;
        }
      }
    }
    return this._hydrateItem(merged);
  }

  async deleteItem(id) {
    const item = await this.getItem(id);
    if (!item) throw new Error(`Item "${id}" not found.`);
    if (isSystemChannelItem(item)) {
      throw new Error(
        item.type === ITEM_QA_AGENT_TYPE
          ? 'Cannot delete a built-in Project QA Agent channel.'
          : 'Cannot delete a built-in Project/Workspace Agent channel.'
      );
    }
    const nowIso = new Date().toISOString();
    for (const c of this.qaTreeComments.values()) {
      if (c.apply_item_id === item.id) {
        if (c.status === 'applying') {
          c.status = 'open';
          c.apply_item_id = null;
          c.apply_proposal_id = null;
          c.updated_at = nowIso;
        } else {
          c.apply_item_id = null;
        }
      }
    }
    for (const f of this.qaFindings.values()) {
      if (f.linked_item_id === item.id) f.linked_item_id = null;
    }
    for (const r of this.qaRuns.values()) {
      if (r.item_id === item.id) r.item_id = null;
    }
    this.items.delete(item.id);
    return { deleted: item.id };
  }

  async updateItemChatPreferences(
    id,
    { harness, model, effort, reasoningEffort, reset = false } = {}
  ) {
    const item = await this.getItem(id);
    if (!item) throw new Error(`Item "${id}" not found.`);
    const raw = this.items.get(item.id);
    let nextPrefHarness = raw.chat_pref_harness || '';
    let nextChatModel = raw.chat_model || '';
    let nextChatEffort = raw.chat_effort || '';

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
        const proj = this.projects.get(raw.project) || {};
        const globalHarness = await this.getHarnessSettings();
        nextPrefHarness =
          normalizeHarnessId(raw.chat_harness || '') ||
          normalizeHarnessId(proj.default_harness || '') ||
          globalHarness.defaultHarness ||
          DEFAULT_HARNESS_ID;
      }
    }

    raw.chat_pref_harness = nextPrefHarness;
    raw.chat_model = nextChatModel;
    raw.chat_effort = nextChatEffort;
    raw.updated_at = new Date().toISOString();
    return this._hydrateItem(raw);
  }

  async resetItemChat(itemId, { author = 'user' } = {}) {
    const item = await this.getItem(itemId);
    if (!item) throw new Error(`Item "${itemId}" not found.`);
    const prev = this.items.get(item.id);
    const oldChatId = prev.chat_id || '';
    prev.chat_id = '';
    prev.chat_harness = '';
    prev.updated_at = new Date().toISOString();
    const msg = await this.addMessage({
      itemId: prev.id,
      senderType: 'system',
      senderName: author,
      kind: 'status_change',
      content: 'Started a fresh agent conversation context (previous chat history remains visible above).',
      metadata: { reset_chat: true, previous_chat_id: oldChatId },
    });
    return { item: this._hydrateItem(prev), message: msg };
  }

  // ---- Messages ----

  async listMessages(itemId, { afterId = 0, beforeId = 0, limit = 300 } = {}) {
    const target = String(itemId || '').toLowerCase();
    let arr = this.messages.filter((m) => m.item_id.toLowerCase() === target);
    if (afterId > 0) {
      arr = arr.filter((m) => m.id > afterId);
      return limit > 0 ? arr.slice(0, limit) : arr;
    }
    if (beforeId > 0) {
      arr = arr.filter((m) => m.id < beforeId);
    }
    if (limit > 0 && arr.length > limit) {
      return arr.slice(arr.length - limit);
    }
    return arr;
  }

  async addMessage({
    itemId,
    sessionId = null,
    senderType = 'user',
    senderName = '',
    kind = 'text',
    content = '',
    metadata = {},
    skipSupersede = false,
    supersededOut = null,
  }) {
    const msg = {
      id: ++this.msgSeq,
      item_id: itemId,
      session_id: sessionId,
      sender_type: senderType,
      sender_name: senderName || senderType,
      kind,
      content,
      metadata,
      created_at: new Date().toISOString(),
    };
    this.messages.push(msg);
    if (senderType === 'user' && kind === 'text' && !metadata?.action && !skipSupersede) {
      const superseded = await this.supersedeStaleProposals(itemId, {
        reason: 'Superseded: user sent a follow-up message',
        author: senderName || 'user',
      });
      if (Array.isArray(supersededOut) && superseded.length > 0) {
        supersededOut.push(...superseded);
      }
    }
    return msg;
  }

  // ---- Sessions & Sub-Agents ----

  async enqueueSession({
    itemId,
    action = 'message',
    message = '',
    codeBranch,
    codePr,
    chatId,
    mode = 'auto',
    harness = '',
    model = '',
    reasoningEffort = '',
    effort = '',
    persistPreferences = false,
    targetRunnerId,
    target_runner_id,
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
  }) {
    const item = await this.getItem(itemId);
    if (!item) throw new Error(`Item "${itemId}" not found.`);
    const rawItem = this.items.get(item.id);
    const proj = this.projects.get(item.project) || {};
    const globalHarness = await this.getHarnessSettings();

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
        : trimmedTargetRunner || String(proj.preferred_runner_id || '').trim();

    const explicitHarness = normalizeHarnessId(harness);
    const stickyHarness = normalizeHarnessId(item.chat_pref_harness || '');
    const projectHarness = normalizeHarnessId(proj.default_harness);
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
    const modelSettings = await this.getModelSettings();
    const explicitModel = cleanModelId(model, { treatInheritAsEmpty: true });
    const rawExplicitEffort = reasoningEffort !== undefined && reasoningEffort !== '' ? reasoningEffort : effort;
    const explicitEffort = cleanReasoningEffort(rawExplicitEffort, { strict: Boolean(rawExplicitEffort) });

    if (persistPreferences && !skipItemMutation) {
      rawItem.chat_pref_harness = effectiveHarness;
      rawItem.chat_model = explicitModel;
      rawItem.chat_effort = explicitEffort;
      rawItem.updated_at = new Date().toISOString();
    }

    const resolvedModelInfo = resolveEffectiveModel({
      explicitModel,
      stickyModel: rawItem.chat_model || '',
      stickyHarness: rawItem.chat_pref_harness || '',
      harness: effectiveHarness,
      defaultHarness: globalHarness.defaultHarness,
      action,
      isAgent,
      project: proj,
      projectSlug: item.project,
      modelSettings,
      harnessSettings: globalHarness,
    });
    const effectiveModel = resolvedModelInfo.model;

    const resolvedEffortInfo = resolveEffectiveEffort({
      explicitEffort,
      stickyEffort: rawItem.chat_effort || '',
      stickyHarness: rawItem.chat_pref_harness || '',
      harness: effectiveHarness,
      defaultHarness: globalHarness.defaultHarness,
      action,
      isAgent,
      project: proj,
      projectSlug: item.project,
      modelSettings,
      harnessSettings: globalHarness,
    });
    const effectiveEffort = resolvedEffortInfo.effort;

    if (!skipItemMutation) {
      if (codeBranch !== undefined) rawItem.code_branch = String(codeBranch || '').trim();
      if (codePr !== undefined) rawItem.code_pr = String(codePr || '').trim();
    }

    let resumeExternalId = '';
    if (!skipItemMutation) {
      const rawChatParam = chatId !== undefined ? String(chatId || '').trim() : null;
      const isExplicitChatOverride = rawChatParam !== null && rawChatParam !== (rawItem.chat_id || '');
      if (isExplicitChatOverride) {
        rawItem.chat_id = rawChatParam;
        rawItem.chat_harness = rawChatParam ? effectiveHarness : '';
        resumeExternalId = rawChatParam;
      } else if (rawItem.chat_id) {
        const prevHarness = normalizeHarnessId(
          rawItem.chat_harness || DEFAULT_HARNESS_ID,
          DEFAULT_HARNESS_ID
        );
        if (prevHarness === effectiveHarness) {
          resumeExternalId = rawItem.chat_id;
        }
      }
    }
    const resumeAgyId =
      !skipItemMutation && effectiveHarness === DEFAULT_HARNESS_ID ? resumeExternalId : '';

    const isSandbox = isEphemeral || isQaAgent
      ? true
      : forceAgentSandbox && isAgent
        ? true
        : isAgent && action === 'plan'
          ? true
          : sandbox !== undefined
            ? Boolean(sandbox)
            : isAgent && action === 'message';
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
    const now = new Date().toISOString();
    const session = {
      id: crypto.randomUUID(),
      item_id: item.id,
      project: item.project,
      parent_session_id: null,
      runner_id: null,
      target_runner_id: effectiveTargetRunnerId,
      harness: effectiveHarness,
      external_session_id: resumeExternalId,
      agy_conversation_id: resumeAgyId,
      role: 'coordinator',
      model: effectiveModel,
      reasoning_effort: effectiveEffort,
      action,
      user_message: message,
      mode,
      sandbox: isSandbox,
      status: 'queued',
      cancel_requested: false,
      cwd: '',
      pid: null,
      exit_code: null,
      usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
      num_turns: 0,
      duration_ms: 0,
      metadata: sessionMeta,
      started_at: null,
      finished_at: null,
      created_at: now,
      updated_at: now,
    };
    this.sessions.set(session.id, session);
    const isAgentDelegate = sessionMeta.bus_kind === 'agent_delegate';
    let supersededProposals = [];
    if (
      !skipSupersede &&
      !isEphemeral &&
      !isAgentDelegate &&
      AUTO_SUPERSEDE_DISPATCH_ACTIONS.includes(action)
    ) {
      supersededProposals = await this.supersedeStaleProposals(item.id, {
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
      : await this.addMessage({
      itemId: item.id,
      sessionId: session.id,
      senderType: isEphemeral || isAgentDelegate ? 'agent' : 'user',
      senderName: author || (isEphemeral || isAgentDelegate ? 'agent' : 'user'),
      kind: isEphemeral ? 'agent_ask' : 'text',
      content: message || `Dispatch: ${action}`,
      metadata: isEphemeral
        ? {
            action,
            harness: effectiveHarness,
            sandbox: true,
            model: effectiveModel || undefined,
            effort: effectiveEffort || undefined,
            target_runner_id: effectiveTargetRunnerId || undefined,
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
            sandbox: isSandbox || undefined,
            model: effectiveModel || undefined,
            effort: effectiveEffort || undefined,
            target_runner_id: effectiveTargetRunnerId || undefined,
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
    });
    return { item: await this.getItem(item.id), session, message: msg, supersededProposals };
  }

  async listSessions({ itemId, status, runnerId, parentOnly = false, limit = 50 } = {}) {
    return Array.from(this.sessions.values())
      .filter((s) => {
        if (itemId && s.item_id.toLowerCase() !== itemId.toLowerCase()) return false;
        if (status && s.status !== status) return false;
        if (runnerId && s.runner_id !== String(runnerId)) return false;
        if (parentOnly && s.parent_session_id) return false;
        return true;
      })
      .slice(0, Math.min(200, Math.max(1, Number(limit || 50))));
  }

  async listStaleRunnerSessions({ staleBefore, limit = 100 } = {}) {
    const cutoffMs =
      staleBefore instanceof Date
        ? staleBefore.getTime()
        : typeof staleBefore === 'number'
          ? staleBefore
          : Date.parse(String(staleBefore || ''));
    if (!Number.isFinite(cutoffMs)) return [];
    const safeLimit = Math.min(200, Math.max(1, Math.floor(Number(limit || 100))));
    const matches = [];
    for (const s of this.sessions.values()) {
      if (s.parent_session_id) continue;
      if (s.status !== 'running' && s.status !== 'waiting_approval') continue;
      if (!s.runner_id) continue;
      const r = this.runners.get(String(s.runner_id));
      if (!r) continue;
      const hbMs =
        r.last_heartbeat_at instanceof Date
          ? r.last_heartbeat_at.getTime()
          : Date.parse(String(r.last_heartbeat_at || ''));
      if (!Number.isFinite(hbMs) || !(hbMs < cutoffMs)) continue;
      matches.push({
        ...s,
        runner_last_heartbeat_at:
          r.last_heartbeat_at instanceof Date
            ? r.last_heartbeat_at.toISOString()
            : r.last_heartbeat_at || null,
        runner_name: r.name || '',
      });
    }
    matches.sort((a, b) => {
      const aStart = a.started_at ? Date.parse(a.started_at) : Number.POSITIVE_INFINITY;
      const bStart = b.started_at ? Date.parse(b.started_at) : Number.POSITIVE_INFINITY;
      if (aStart !== bStart) return aStart - bStart;
      const aCreated = Date.parse(a.created_at || '') || 0;
      const bCreated = Date.parse(b.created_at || '') || 0;
      return aCreated - bCreated;
    });
    return matches.slice(0, safeLimit);
  }

  async getSession(id) {
    return this.sessions.get(id) || null;
  }

  async requestCancelSession(id, { force = false } = {}) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session "${id}" not found.`);
    const cancelledProposalIds = [];
    let forced = false;
    let message = null;
    if (s.status === 'running' || s.status === 'waiting_approval') {
      forced = Boolean(force || s.cancel_requested);
      s.cancel_requested = true;
      if (forced) {
        s.status = 'cancelled';
        s.finished_at = new Date().toISOString();
      }
      for (const p of this.proposals.values()) {
        if (p.session_id === id && p.status === 'pending' && p.payload?.kind === 'acp_permission') {
          p.status = 'rejected';
          p.payload = {
            ...p.payload,
            resolution: {
              outcome: 'cancelled',
              optionId: '',
              optionName: 'Cancelled',
              optionKind: 'cancelled',
              decidedBy: 'user',
              decidedAt: new Date().toISOString(),
            },
          };
          cancelledProposalIds.push(p.id);
        }
      }
      if (forced) {
        message = await this.addMessage({
          itemId: s.item_id,
          sessionId: id,
          senderType: 'system',
          senderName: 'Handoff',
          kind: 'status_change',
          content: 'Session force-stopped by user.',
          metadata: { status: 'cancelled', cancel_requested: true, forced: true },
        });
      }
    } else if (s.status === 'queued') {
      s.status = 'cancelled';
      s.cancel_requested = true;
      s.finished_at = new Date().toISOString();
    }
    return { session: s, message, cancelledProposalIds, forced };
  }

  async getAgentContextSnapshot(projectSlug, excludeSessionId = null) {
    const isWorkspace = projectSlug === 'general';
    const items = Array.from(this.items.values()).filter(
      (i) => !isSystemChannelItem(i) && (isWorkspace || i.project === projectSlug)
    );
    const activeSessions = Array.from(this.sessions.values())
      .filter(
        (s) =>
          !s.parent_session_id &&
          ['queued', 'running', 'waiting_approval'].includes(s.status) &&
          s.id !== excludeSessionId &&
          (isWorkspace || s.project === projectSlug)
      )
      .map((s) => {
        const it = this.items.get(s.item_id);
        return {
          id: s.id,
          item_id: s.item_id,
          item_title: it?.title || '',
          item_type: it?.type || '',
          project: s.project,
          action: s.action,
          status: s.status,
        };
      });
    return {
      scope: isWorkspace ? 'workspace' : 'project',
      projects: Array.from(this.projects.values()).map((p) => ({
        slug: p.slug,
        name: p.name,
        repo: p.repo,
        default_branch: p.default_branch,
        counts: {
          open: items.filter((i) => i.project === p.slug && i.status !== 'done').length,
          in_progress: items.filter((i) => i.project === p.slug && i.status === 'in_progress').length,
          todo: items.filter((i) => i.project === p.slug && i.status === 'todo').length,
          backlog: items.filter((i) => i.project === p.slug && i.status === 'backlog').length,
          done: items.filter((i) => i.project === p.slug && i.status === 'done').length,
        },
      })),
      countsByStatus: {
        in_progress: items.filter((i) => i.status === 'in_progress').length,
        todo: items.filter((i) => i.status === 'todo').length,
        backlog: items.filter((i) => i.status === 'backlog').length,
        done: items.filter((i) => i.status === 'done').length,
      },
      openItems: items.filter((i) => i.status !== 'done' && i.status !== 'wont_fix'),
      activeSessions,
      pendingProposals: Array.from(this.proposals.values()).filter((p) => p.status === 'pending'),
    };
  }

  async listUnreadAgentNotes(itemId) {
    const targetLower = String(itemId || '').toLowerCase();
    let maxReadId = 0;
    for (const s of this.sessions.values()) {
      if (
        String(s.item_id || '').toLowerCase() === targetLower &&
        !s.parent_session_id &&
        s.status === 'completed' &&
        s.metadata?.ephemeral !== true &&
        s.metadata?.bus_read_note_max_id !== undefined
      ) {
        const val = Number(s.metadata.bus_read_note_max_id) || 0;
        if (val > maxReadId) maxReadId = val;
      }
    }
    return this.messages
      .filter(
        (m) =>
          String(m.item_id || '').toLowerCase() === targetLower &&
          m.kind === 'agent_note' &&
          Number(m.id) > maxReadId
      )
      .sort((a, b) => Number(a.id) - Number(b.id))
      .slice(0, 20);
  }

  async countBusEventsForSession(sourceSessionId) {
    const sid = String(sourceSessionId || '').trim();
    if (!sid) return { asks: 0, notifies: 0, delegates: 0 };
    const notifies = this.messages.filter(
      (m) => m.kind === 'agent_note' && String(m.metadata?.source_session_id || '') === sid
    ).length;
    const asks = Array.from(this.sessions.values()).filter(
      (s) => s.metadata?.ephemeral === true && String(s.metadata?.source_session_id || '') === sid
    ).length;
    const directDelegates = Array.from(this.sessions.values()).filter(
      (s) =>
        s.metadata?.bus_kind === 'agent_delegate' &&
        !s.metadata?.delegate_proposal_id &&
        String(s.metadata?.source_session_id || '') === sid
    ).length;
    const proposalDelegates = Array.from(this.proposals.values()).filter(
      (p) =>
        p.mode === 'dispatch' &&
        p.payload?.inter_agent &&
        String(p.payload.inter_agent.source_session_id || '') === sid
    ).length;
    return { asks, notifies, delegates: directDelegates + proposalDelegates };
  }

  async getSessionAnswerMessage(sessionId) {
    const matches = this.messages.filter(
      (m) => m.session_id === sessionId && m.kind === 'agent_answer'
    );
    return matches.length > 0 ? matches[matches.length - 1] : null;
  }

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
    const worktreeSettings = await this.getWorktreeSettings();
    const all = Array.from(this.sessions.values()).sort((a, b) =>
      a.created_at.localeCompare(b.created_at)
    );
    const activeEntries = all
      .filter((s) => !s.parent_session_id && ['running', 'waiting_approval'].includes(s.status))
      .map((s) => ({ session: s, item: this.items.get(s.item_id) || null }));
    const cleanHarnesses = Array.isArray(harnesses)
      ? harnesses.map((h) => normalizeHarnessId(h)).filter(Boolean)
      : null;

    const isEphemeralReadOnlyAsk = (sess, it) =>
      Boolean(it?.type === ITEM_AGENT_TYPE && sess.sandbox === true && sess.metadata?.ephemeral === true);

    const cleanRunnerId = String(runnerId || '').trim();
    let candidate = null;
    let candidateDecision = null;
    for (const s of all) {
      if (s.status !== 'queued' || s.parent_session_id || s.cancel_requested) continue;
      if (s.target_runner_id && s.target_runner_id !== cleanRunnerId) continue;
      if (projects && projects.length && !projects.includes(s.project)) continue;
      if (cleanHarnesses && cleanHarnesses.length && !cleanHarnesses.includes(s.harness || DEFAULT_HARNESS_ID)) {
        continue;
      }
      const item = this.items.get(s.item_id) || null;
      const candidateIsEphemeralAsk = isEphemeralReadOnlyAsk(s, item);
      if (askOnly && !candidateIsEphemeralAsk) continue;
      if (excludeAsk && candidateIsEphemeralAsk) continue;

      const project = this.projects.get(s.project) || null;
      const decision = evaluateClaimCandidate({
        candidate: s,
        item,
        project,
        activeSessions: activeEntries,
        worktreeSettings,
        parallelWorktreesEnabled: Boolean(parallelWorktreesEnabled),
      });
      if (decision.eligible) {
        candidate = s;
        candidateDecision = decision;
        break;
      }
    }

    if (!candidate) return null;
    candidate.status = 'running';
    candidate.runner_id = runnerId;
    candidate.cwd = cwdByProject[candidate.project] || '';
    candidate.started_at = new Date().toISOString();
    if (candidateDecision?.metadataPatch) {
      candidate.metadata = {
        ...(candidate.metadata && typeof candidate.metadata === 'object' ? candidate.metadata : {}),
        ...candidateDecision.metadataPatch,
      };
    }

    const item = await this.getItem(candidate.item_id);
    const project = await this.getProject(candidate.project);
    const isAgent = item?.type === ITEM_AGENT_TYPE;
    const isEphemeral = candidate.metadata?.ephemeral === true;
    const activeSiblings = buildActiveSiblingsSnapshot({
      activeSessions: activeEntries,
      claimedProject: candidate.project,
      claimedItemId: candidate.item_id,
      claimedIsAgent: isSystemChannelItem(item),
      claimedIsEphemeral: isEphemeral,
    });
    const harnessSettings = await this.getHarnessSettings();
    const modelSettings = await this.getModelSettings();

    const unreadAgentNotes = isEphemeral ? [] : await this.listUnreadAgentNotes(candidate.item_id);
    const maxUnreadNoteId =
      unreadAgentNotes.length > 0
        ? Math.max(...unreadAgentNotes.map((n) => Number(n.id) || 0))
        : 0;

    const sessionHarness = normalizeHarnessId(
      candidate.harness || harnessSettings.defaultHarness,
      DEFAULT_HARNESS_ID
    );
    const hasRecordedSource = Boolean(candidate.metadata?.model_source);
    const explicitModel =
      candidate.metadata?.explicit_model ||
      (candidate.metadata?.model_source === 'dispatch' ? candidate.model : '') ||
      (!hasRecordedSource && candidate.model ? candidate.model : '');
    const resolvedModelInfo = resolveEffectiveModel({
      explicitModel,
      stickyModel: item?.chat_model || '',
      stickyHarness: item?.chat_pref_harness || '',
      harness: sessionHarness,
      defaultHarness: harnessSettings.defaultHarness,
      action: candidate.action,
      isAgent,
      project,
      projectSlug: candidate.project || item?.project || '',
      modelSettings,
      harnessSettings,
    });
    const hasRecordedEffortSource = Boolean(candidate.metadata?.effort_source);
    const explicitEffort =
      candidate.metadata?.explicit_effort ||
      (candidate.metadata?.effort_source === 'dispatch' ? candidate.reasoning_effort : '') ||
      (!hasRecordedEffortSource && candidate.reasoning_effort ? candidate.reasoning_effort : '');
    const resolvedEffortInfo = resolveEffectiveEffort({
      explicitEffort,
      stickyEffort: item?.chat_effort || '',
      stickyHarness: item?.chat_pref_harness || '',
      harness: sessionHarness,
      defaultHarness: harnessSettings.defaultHarness,
      action: candidate.action,
      isAgent,
      project,
      projectSlug: candidate.project || item?.project || '',
      modelSettings,
      harnessSettings,
    });
    candidate.model = resolvedModelInfo.model;
    candidate.reasoning_effort = resolvedEffortInfo.effort;
    candidate.metadata = {
      ...(candidate.metadata && typeof candidate.metadata === 'object' ? candidate.metadata : {}),
      model_source: resolvedModelInfo.source,
      effort_source: resolvedEffortInfo.source,
      ...(!isEphemeral && maxUnreadNoteId > 0 ? { bus_read_note_max_id: maxUnreadNoteId } : {}),
    };

    const orchestratorModels = resolveOrchestratorSubagentModels({
      harness: sessionHarness,
      defaultHarness: harnessSettings.defaultHarness,
      modelSettings,
    });

    const excludedRecentKinds = new Set([
      'tool_call',
      'tool_result',
      'thought',
      'agent_note',
      'agent_ask',
      'agent_answer',
    ]);
    const recentMessages = (await this.listMessages(candidate.item_id)).filter(
      (m) => !excludedRecentKinds.has(m.kind)
    );

    return {
      session: candidate,
      item,
      project,
      recentMessages: recentMessages.slice(-20),
      unreadAgentNotes,
      activeSiblings,
      worktreeSettings,
      projectContext: isAgent ? await this.getAgentContextSnapshot(item.project, candidate.id) : null,
      dispatchPolicy: isAgent
        ? await this.getEffectiveDispatchPolicy(item.project, { forceApproval })
        : 'approval',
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
  }

  async updateSessionRuntime(
    sessionId,
    { pid, agyConversationId, externalSessionId, model = '', reasoningEffort = '', effort = '', cwd, metadata } = {}
  ) {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    const effectiveHarness = normalizeHarnessId(s.harness, DEFAULT_HARNESS_ID);
    const extId = String(externalSessionId || agyConversationId || '').trim();
    const resolvedModel = String(model || '').trim();
    const resolvedEffort = cleanReasoningEffort(reasoningEffort || effort);
    const isEphemeral = s.metadata?.ephemeral === true;
    if (pid !== undefined) s.pid = pid;
    if (extId) {
      s.external_session_id = extId;
      if (effectiveHarness === DEFAULT_HARNESS_ID) s.agy_conversation_id = extId;
      if (!isEphemeral) {
        const item = this.items.get(s.item_id);
        if (item) {
          item.chat_id = extId;
          item.chat_harness = effectiveHarness;
        }
      }
    }
    if (resolvedModel) s.model = resolvedModel;
    if (resolvedEffort) s.reasoning_effort = resolvedEffort;
    if (cwd) s.cwd = cwd;
    if (metadata) s.metadata = { ...(s.metadata || {}), ...metadata };

    const nextMeta = s.metadata || {};
    const reportedWorktreeBranch = normalizeBranchKey(metadata?.worktree_branch || '');
    const isWritableWorktree =
      !isEphemeral &&
      String(nextMeta.worktree_mode || '').trim().toLowerCase() === 'worktree' &&
      nextMeta.worktree_detached !== true &&
      String(nextMeta.worktree_detached || '').trim().toLowerCase() !== 'true' &&
      ['orchestrate', 'work', 'message'].includes(String(s.action || '').trim().toLowerCase());
    if (isWritableWorktree && reportedWorktreeBranch) {
      const item = this.items.get(s.item_id);
      if (item && !String(item.code_branch || '').trim()) {
        item.code_branch = reportedWorktreeBranch;
        item.updated_at = new Date().toISOString();
      }
    }

    return s;
  }

  async upsertSubagentSession({
    parentSessionId,
    subagentKey,
    role,
    harness = '',
    model,
    status,
    agyConversationId,
    externalSessionId,
    summary,
  }) {
    const parent = this.sessions.get(parentSessionId);
    const effectiveHarness = normalizeHarnessId(harness || parent?.harness, DEFAULT_HARNESS_ID);
    const extId = String(externalSessionId || agyConversationId || '').trim();
    const existing = Array.from(this.sessions.values()).find(
      (s) => s.parent_session_id === parentSessionId && s.metadata?.subagent_key === subagentKey
    );
    if (existing) {
      existing.status = status;
      if (extId) {
        existing.external_session_id = extId;
        if (effectiveHarness === DEFAULT_HARNESS_ID) existing.agy_conversation_id = extId;
      }
      if (summary) existing.metadata.summary = summary;
      return existing;
    }
    const sub = {
      id: crypto.randomUUID(),
      item_id: parent.item_id,
      project: parent.project,
      parent_session_id: parentSessionId,
      runner_id: parent.runner_id,
      harness: effectiveHarness,
      external_session_id: extId,
      agy_conversation_id: effectiveHarness === DEFAULT_HARNESS_ID ? extId : '',
      role,
      model,
      action: 'subagent',
      status,
      metadata: { subagent_key: subagentKey, summary: summary || '' },
      created_at: new Date().toISOString(),
    };
    this.sessions.set(sub.id, sub);
    return sub;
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
    }
  ) {
    const s = this.sessions.get(sessionId);
    if (!s) return null;
    if (['completed', 'failed', 'cancelled'].includes(s.status)) {
      return { ...s, alreadyFinal: true };
    }
    const effectiveHarness = normalizeHarnessId(s.harness, DEFAULT_HARNESS_ID);
    const extId = String(externalSessionId || agyConversationId || '').trim();
    const resolvedModel = String(model || '').trim();
    const resolvedEffort = cleanReasoningEffort(reasoningEffort || effort);
    const isEphemeral = s.metadata?.ephemeral === true;
    s.status = status;
    s.exit_code = exitCode;
    if (extId) {
      s.external_session_id = extId;
      if (effectiveHarness === DEFAULT_HARNESS_ID) s.agy_conversation_id = extId;
      if (!isEphemeral) {
        const item = this.items.get(s.item_id);
        if (item) {
          item.chat_id = extId;
          item.chat_harness = effectiveHarness;
        }
      }
    }
    if (resolvedModel) s.model = resolvedModel;
    if (resolvedEffort) s.reasoning_effort = resolvedEffort;
    if (usage) s.usage = usage;
    if (metadata && typeof metadata === 'object') {
      s.metadata = { ...(s.metadata || {}), ...metadata };
    }
    if (isEphemeral && typeof busAnswer === 'string' && busAnswer.trim()) {
      s.metadata = {
        ...(s.metadata || {}),
        bus_answer: truncateBusAnswer(busAnswer, MAX_BUS_ANSWER_CHARS),
      };
    }
    s.num_turns = numTurns || 0;
    s.duration_ms = durationMs || 0;
    s.finished_at = new Date().toISOString();
    s.updated_at = s.finished_at;
    for (const p of this.proposals.values()) {
      if (p.session_id === sessionId && p.status === 'pending' && p.payload?.kind === 'acp_permission') {
        p.status = 'rejected';
        p.payload = {
          ...p.payload,
          resolution: {
            outcome: 'cancelled',
            optionId: '',
            optionName: 'Session ended',
            optionKind: 'cancelled',
            decidedBy: 'system',
            decidedAt: new Date().toISOString(),
          },
        };
      }
    }
    return s;
  }

  async autoCloseMergedItems({
    sessionId,
    note = '',
    codeBranch = '',
    codePr = '',
    author = 'system',
    verification = null,
  } = {}) {
    const sess = this.sessions.get(sessionId);
    if (!sess || sess.action !== 'merge') {
      return { closedItems: [], supersededProposals: [], messages: [] };
    }
    const sessMeta = sess.metadata && typeof sess.metadata === 'object' ? sess.metadata : {};
    const batchIds = normalizeBatchItems(sessMeta.batch_items);
    const seen = new Set();
    const targetIds = [];
    for (const rawId of [sess.item_id, ...batchIds]) {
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
      `Merged ${branchVal || sess.item_id} into ${targetBranch}${prVal ? ` · PR: ${prVal}` : ''}. Auto-closed after verified merge completion.`;

    const closedItems = [];
    const supersededProposals = [];
    const messages = [];

    for (const candidateId of targetIds) {
      const item = await this.getItem(candidateId);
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
        null,
        { supersededOut: supersededProposals, appliedSessionId: sess.id }
      );
      closedItems.push(updated);

      const msg = await this.addMessage({
        itemId: updated.id,
        sessionId: sess.id,
        senderType: 'system',
        senderName: 'Handoff Auto-Close',
        kind: 'text',
        content: completionNote,
        metadata: {
          action: 'merge',
          auto_closed: true,
          merge_session_id: sess.id,
          ...(verification ? { merge_verification: verification } : {}),
        },
        skipSupersede: true,
      });
      messages.push(msg);
    }

    return { closedItems, supersededProposals, messages };
  }

  // ---- Proposals & Approvals ----

  async listProposals({ status = 'pending', itemId = null } = {}) {
    return Array.from(this.proposals.values()).filter((p) => {
      if (status && status !== 'all' && p.status !== status) return false;
      if (itemId && String(p.item_id || '').toLowerCase() !== itemId.toLowerCase()) return false;
      return true;
    });
  }

  async getProposal(id) {
    return this.proposals.get(id) || null;
  }

  async createProposal({
    mode = 'update',
    itemId = null,
    sessionId = null,
    title = '',
    summary = '',
    author = 'agent',
    payload = {},
    postChatMessage = true,
    allowInternalClarify = false,
  }) {
    const safeMode = VALID_PROPOSAL_MODES.includes(mode) ? mode : 'update';
    let normalizedPayload = { ...payload };
    let resolvedItem = itemId ? await this.getItem(itemId) : null;

    if (safeMode === 'dispatch') {
      const targetId = normalizedPayload.target_item_id || normalizedPayload.targetItemId || itemId;
      const targetItem = await this.getItem(targetId);
      if (!targetItem) throw new Error(`Target item "${targetId}" not found.`);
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
        action: normalizedPayload.action || 'plan',
        message: normalizedPayload.message || '',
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
      resolvedItem = (itemId && (await this.getItem(itemId))) || targetItem;
    } else if (safeMode === 'merge') {
      if (!itemId) throw new Error('itemId is required for merge proposals.');
      resolvedItem = await this.getItem(itemId);
      if (!resolvedItem) throw new Error(`Item "${itemId}" not found.`);
      const proj = this.projects.get(resolvedItem.project) || {};
      const defaultTargetBranch = String(proj.default_branch || 'main').trim() || 'main';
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

      const rawItem = this.items.get(resolvedItem.id);
      if (rawItem) {
        if (!isSystemChannelItem(rawItem) && ['backlog', 'todo'].includes(rawItem.status)) {
          rawItem.status = 'in_progress';
        }
        if (codeBranch) rawItem.code_branch = codeBranch;
        if (codePr) rawItem.code_pr = codePr;
        if (chatId) rawItem.chat_id = chatId;
        rawItem.updated_at = new Date().toISOString();
        resolvedItem = await this.getItem(rawItem.id);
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
      if (itemId && !resolvedItem) {
        throw new Error(`Item "${itemId}" not found.`);
      }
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

    const id = crypto.randomUUID();
    const finalTitle =
      title ||
      (safeMode === 'dispatch'
        ? `Dispatch ${normalizedPayload.target_item_id} (${normalizedPayload.action}): ${normalizedPayload.target_item_title}`
        : safeMode === 'merge'
          ? normalizedPayload.code_branch
            ? `Merge ${resolvedItem.id}: ${normalizedPayload.code_branch} → ${normalizedPayload.target_branch}`
            : `Merge Approval for ${resolvedItem.id} → ${normalizedPayload.target_branch}`
          : safeMode === 'note_update'
            ? `Update note: ${normalizedPayload.note_path}`
            : safeMode === 'plan' && resolvedItem?.type === ITEM_AGENT_TYPE
              ? resolvedItem.project === 'general'
                ? 'Workspace Research & Plan'
                : `Research & Plan for ${resolvedItem.project}`
              : `Proposal for ${resolvedItem?.id || 'new'}`);

    let message = null;
    if (postChatMessage && resolvedItem) {
      const defaultContent =
        safeMode === 'merge'
          ? `Ready to merge \`${normalizedPayload.code_branch || 'feature branch'}\` into \`${normalizedPayload.target_branch}\`${normalizedPayload.code_pr ? ` (${normalizedPayload.code_pr})` : ''}.`
          : safeMode === 'note_update'
            ? `Proposed update to \`${normalizedPayload.note_path}\`${normalizedPayload.diff_summary ? `\n\n${normalizedPayload.diff_summary}` : ''}`
            : finalTitle;
      message = await this.addMessage({
        itemId: resolvedItem.id,
        sessionId,
        senderType: 'agent',
        senderName: author || 'agent',
        kind: 'approval_request',
        content: summary || defaultContent,
        metadata: { proposal_id: id, mode: safeMode, title: finalTitle, payload: normalizedPayload, status: 'pending' },
      });
    }

    const itemDiffs =
      resolvedItem &&
      safeMode !== 'dispatch' &&
      safeMode !== 'merge' &&
      safeMode !== 'create' &&
      safeMode !== 'note_update' &&
      normalizedPayload.kind !== 'acp_permission' &&
      normalizedPayload.clarify !== true
        ? [diffItems(resolvedItem, applyPayloadToItem(resolvedItem, normalizedPayload))]
        : [];

    const proposal = {
      id,
      item_id: resolvedItem ? resolvedItem.id : null,
      session_id: sessionId || null,
      message_id: message ? message.id : null,
      mode: safeMode,
      title: finalTitle,
      summary: summary || '',
      author: author || 'agent',
      payload: normalizedPayload,
      status: 'pending',
      decision_note: '',
      itemDiffs,
      created_at: new Date().toISOString(),
    };
    this.proposals.set(id, proposal);

    let session = null;
    if (sessionId && mode === 'approval') {
      const s = this.sessions.get(sessionId);
      if (s && (s.status === 'running' || s.status === 'waiting_approval')) {
        s.status = 'waiting_approval';
        session = s;
      }
    }
    return { proposal, item: resolvedItem, message, session };
  }

  async supersedeStaleProposals(
    itemId,
    {
      reason = 'Superseded automatically',
      author = 'system',
      excludeProposalIds = [],
      modes = AUTO_SUPERSEDE_PROPOSAL_MODES,
    } = {}
  ) {
    if (!itemId) return [];
    const targetLower = String(itemId).toLowerCase();
    const safeModes = new Set(
      Array.isArray(modes) && modes.length > 0 ? modes : AUTO_SUPERSEDE_PROPOSAL_MODES
    );
    const excludeSet = new Set(
      (Array.isArray(excludeProposalIds) ? excludeProposalIds : [])
        .map((v) => String(v || '').trim())
        .filter(Boolean)
    );
    const now = new Date().toISOString();
    const resolution = {
      outcome: 'superseded',
      reason: String(reason || 'Superseded automatically').trim(),
      decidedBy: String(author || 'system'),
      decidedAt: now,
    };
    const superseded = [];
    for (const prop of this.proposals.values()) {
      if (prop.status !== 'pending') continue;
      if (!prop.item_id || prop.item_id.toLowerCase() !== targetLower) continue;
      if (!safeModes.has(prop.mode)) continue;
      if (prop.payload?.kind === 'acp_permission') continue;
      if (excludeSet.has(prop.id)) continue;

      prop.status = 'rejected';
      prop.payload = { ...(prop.payload || {}), resolution };
      prop.decision_note = resolution.reason;
      prop.resolved_at = now;
      if (prop.message_id) {
        const msgObj = this.messages.find((m) => m.id === prop.message_id);
        if (msgObj) msgObj.metadata = { ...msgObj.metadata, status: 'rejected', resolution };
      }
      superseded.push(prop);
    }
    return superseded;
  }

  async dismissStaleProposals({
    itemId = null,
    proposalIds = null,
    staleHours = 24,
    author = 'user',
  } = {}) {
    let scopedIdSet = null;
    if (proposalIds !== null && proposalIds !== undefined) {
      if (!Array.isArray(proposalIds)) {
        throw new Error('proposalIds must be an array of strings');
      }
      const normalized = [];
      for (const rawId of proposalIds) {
        if (typeof rawId !== 'string' || !rawId.trim()) {
          throw new Error('proposalIds must contain only non-empty strings');
        }
        normalized.push(rawId.trim());
      }
      if (normalized.length === 0) {
        return { ok: true, dismissedCount: 0, proposals: [] };
      }
      scopedIdSet = new Set(normalized);
    }

    const nowMs = Date.now();
    const staleThresholdMs =
      Number.isFinite(Number(staleHours)) && Number(staleHours) > 0
        ? Number(staleHours) * 3600 * 1000
        : 0;
    const targetLower = itemId ? String(itemId).toLowerCase() : null;
    const dismissed = [];

    for (const prop of this.proposals.values()) {
      if (prop.status !== 'pending') continue;
      if (targetLower && String(prop.item_id || '').toLowerCase() !== targetLower) continue;
      if (scopedIdSet && !scopedIdSet.has(String(prop.id))) continue;

      const payload = prop.payload || {};
      const isAcp = payload.kind === 'acp_permission';
      const item = prop.item_id ? this.items.get(prop.item_id) : null;
      const sess = prop.session_id ? this.sessions.get(prop.session_id) : null;
      const sessionLive = Boolean(sess && ['running', 'waiting_approval'].includes(sess.status));
      const itemClosed = Boolean(item && CLOSED_ITEM_STATUSES.includes(item.status));
      const createdMs = Date.parse(prop.created_at || '');
      const ageMs = Number.isFinite(createdMs) ? Math.max(0, nowMs - createdMs) : 0;

      let hasNewerSession = false;
      let hasNewerUserMsg = false;
      if (prop.item_id && Number.isFinite(createdMs)) {
        const pItemLower = prop.item_id.toLowerCase();
        hasNewerSession = Array.from(this.sessions.values()).some(
          (s) =>
            s.item_id.toLowerCase() === pItemLower &&
            !s.parent_session_id &&
            Date.parse(s.created_at || '') > createdMs
        );
        hasNewerUserMsg = this.messages.some(
          (m) =>
            m.item_id.toLowerCase() === pItemLower &&
            m.sender_type === 'user' &&
            m.kind === 'text' &&
            Date.parse(m.created_at || '') > createdMs
        );
      }

      let staleReason = '';
      if (isAcp) {
        if (prop.session_id && sess && !sessionLive) {
          staleReason = `session ${sess.status}`;
        } else if (itemClosed && !sessionLive) {
          staleReason = `item ${item.status}`;
        }
      } else if (prop.mode !== 'create' && itemClosed) {
        staleReason = `item ${item.status}`;
      } else if (
        AUTO_SUPERSEDE_PROPOSAL_MODES.includes(prop.mode) &&
        (hasNewerSession || hasNewerUserMsg)
      ) {
        staleReason = 'newer activity on item';
      } else if (staleThresholdMs > 0 && ageMs >= staleThresholdMs) {
        staleReason = `older than ${Number(staleHours)}h`;
      }

      if (!staleReason) continue;

      const now = new Date().toISOString();
      const reason = `Dismissed as stale (${staleReason})`;
      const resolution = {
        outcome: 'superseded',
        reason,
        decidedBy: String(author || 'user'),
        decidedAt: now,
      };
      prop.status = 'rejected';
      prop.payload = { ...payload, resolution };
      prop.decision_note = reason;
      prop.resolved_at = now;
      if (prop.message_id) {
        const msgObj = this.messages.find((m) => m.id === prop.message_id);
        if (msgObj) msgObj.metadata = { ...msgObj.metadata, status: 'rejected', resolution };
      }
      if (prop.mode === 'create') {
        for (const c of this.qaTreeComments.values()) {
          if (c.status === 'applying' && c.apply_proposal_id === prop.id) {
            c.status = 'open';
            c.apply_proposal_id = null;
            c.apply_item_id = null;
            c.updated_at = now;
          }
        }
      }
      dismissed.push(prop);
    }

    return { ok: true, dismissedCount: dismissed.length, proposals: dismissed };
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
    const prop = this.proposals.get(proposalId);
    if (!prop) throw new Error('Proposal not found');
    if (prop.status !== 'pending') throw new Error(`Already ${prop.status}`);

    const isAcp = prop.payload?.kind === 'acp_permission';
    const isClarifyApproval =
      !isAcp && prop.mode === 'approval' && prop.payload?.clarify === true;
    const trimmedNote = String(note || '').trim();
    let resultItem = null;
    const sourceItem = prop.item_id ? await this.getItem(prop.item_id) : null;
    let targetItem = null;
    let dispatchedSession = null;
    let dispatchedMessage = null;
    let followUp = null;
    let knowledgeNote = null;
    let pendingWrite = null;
    const supersededProposals = [];
    let resolution = null;
    let session = null;

    if (isAcp) {
      resolution = resolveAcpPermissionOption(prop.payload, {
        decision: 'approved',
        optionId,
        author,
      });
      prop.payload = { ...prop.payload, resolution };
      resultItem = sourceItem;
    } else if (prop.mode === 'dispatch') {
      const targetId = prop.payload.target_item_id || prop.item_id;
      const reqAction = prop.payload.action || 'plan';
      const effectiveAction = VALID_DISPATCH_ACTIONS.includes(overrideAction) ? overrideAction : reqAction;
      const effectiveMsg =
        overrideMessage !== undefined && String(overrideMessage).trim()
          ? String(overrideMessage).trim()
          : prop.payload.message || '';
      const reqHarness = String(prop.payload.harness || '').trim();
      const reqModel = String(prop.payload.model || '').trim();
      const reqEffort = cleanReasoningEffort(
        prop.payload.effort ?? prop.payload.reasoning_effort ?? prop.payload.reasoningEffort ?? ''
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
        prop.payload?.inter_agent && typeof prop.payload.inter_agent === 'object'
          ? prop.payload.inter_agent
          : null;
      const payloadMeta =
        prop.payload?.metadata &&
        typeof prop.payload.metadata === 'object' &&
        !Array.isArray(prop.payload.metadata)
          ? { ...prop.payload.metadata }
          : {};
      const reqPipelineProfile = normalizePipelineProfile(
        prop.payload.pipeline_profile ??
          prop.payload.pipelineProfile ??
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
        ...(Array.isArray(prop.payload.batch_items) && prop.payload.batch_items.length > 0
          ? { batch_items: normalizeBatchItems(prop.payload.batch_items) }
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
      const dispatched = await this.enqueueSession({
        itemId: targetId,
        action: effectiveAction,
        message: effectiveMsg,
        ...(interAgent
          ? { sandbox: effectiveAction === 'work' ? false : true }
          : typeof prop.payload.sandbox === 'boolean'
            ? { sandbox: prop.payload.sandbox }
            : {}),
        forceAgentSandbox,
        harness: effectiveHarness,
        model: effectiveModel,
        reasoningEffort: effectiveEffort,
        targetRunnerId: prop.payload.target_runner_id ?? prop.payload.targetRunnerId ?? undefined,
        author: interAgent ? interAgent.sender_name || interAgent.source_item_id || author : author,
        deliveryPolicy: prop.payload.delivery_policy || prop.payload.deliveryPolicy || '',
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
      prop.payload = { ...prop.payload, resolution };
      resultItem = sourceItem || targetItem;
    } else if (prop.mode === 'merge') {
      const batchItems = normalizeBatchItems(prop.payload.batch_items ?? prop.payload.batchItems);
      let mergeTargetId = prop.item_id || '';
      if (batchItems.length > 0) {
        const finalBatchItem = await this.getItem(batchItems[batchItems.length - 1]);
        if (finalBatchItem) mergeTargetId = finalBatchItem.id;
      }
      if (!mergeTargetId) throw new Error('Merge proposal has no target item.');
      const mergeTargetRow = await this.getItem(mergeTargetId);
      if (!mergeTargetRow) throw new Error(`Target item "${mergeTargetId}" not found.`);
      const proj = this.projects.get(mergeTargetRow.project) || {};
      const projDefaultBranch = String(proj.default_branch || 'main').trim() || 'main';
      const sourceBranch = String(
        prop.payload.code_branch ||
          prop.payload.branch ||
          mergeTargetRow.code_branch ||
          sourceItem?.code_branch ||
          ''
      ).trim();
      const targetBranch =
        String(prop.payload.target_branch || prop.payload.target || projDefaultBranch).trim() ||
        projDefaultBranch;
      const codePr = String(
        prop.payload.code_pr || prop.payload.pr || mergeTargetRow.code_pr || sourceItem?.code_pr || ''
      ).trim();
      const batchClause =
        batchItems.length > 1
          ? ` Mark all batch items done only after merge succeeds: ${batchItems.join(', ')}.`
          : '';
      const mergeMessage =
        overrideMessage !== undefined && String(overrideMessage).trim()
          ? String(overrideMessage).trim()
          : `Approved merge for ${sourceBranch || mergeTargetRow.id} -> ${targetBranch}${codePr ? ` (${codePr})` : ''}. Verify tests, resolve conflicts if needed, merge into ${targetBranch}, push, and mark done.${batchClause}${trimmedNote ? ` Note: ${trimmedNote}` : ''}`;

      const dispatched = await this.enqueueSession({
        itemId: mergeTargetRow.id,
        action: 'merge',
        message: mergeMessage,
        codeBranch: sourceBranch || undefined,
        codePr: codePr || undefined,
        forceAgentSandbox,
        harness: harness || prop.payload.harness || mergeTargetRow.chat_harness || '',
        model: model || prop.payload.model || '',
        reasoningEffort:
          (reasoningEffort !== undefined ? reasoningEffort : effort) ||
          prop.payload.effort ||
          prop.payload.reasoning_effort ||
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
      prop.payload = { ...prop.payload, resolution };
      resultItem = sourceItem || targetItem;
    } else if (prop.mode === 'create') {
      resultItem = await this.createItem({ ...prop.payload, author: prop.author });
      const promoteNow = new Date().toISOString();
      for (const c of this.qaTreeComments.values()) {
        if (c.status === 'applying' && c.apply_proposal_id === proposalId) {
          c.apply_item_id = resultItem.id;
          c.updated_at = promoteNow;
        }
      }
      resolution = {
        created_item_id: resultItem.id,
        decidedBy: String(author || 'user'),
        decidedAt: new Date().toISOString(),
      };
      prop.payload = { ...prop.payload, resolution };
    } else if (prop.mode === 'note_update') {
      const noteRes = memApproveNoteUpdateProposal(this.knowledge, prop, { author });
      knowledgeNote = noteRes.knowledgeNote;
      pendingWrite = noteRes.pendingWrite;
      resolution = noteRes.resolution;
      prop.payload = { ...prop.payload, resolution };
      resultItem = sourceItem;
    } else if (isClarifyApproval) {
      resultItem = sourceItem;
    } else {
      resultItem = prop.item_id
        ? await this.updateItem(
            prop.item_id,
            { ...prop.payload, author: prop.author || 'agent' },
            null,
            {
              supersededOut: supersededProposals,
              excludeProposalIds: [proposalId],
            }
          )
        : await this.createItem(prop.payload);
    }

    if (!isAcp && prop.mode === 'plan' && resultItem) {
      const isAgentPlan =
        resultItem.type === ITEM_AGENT_TYPE ||
        String(prop.payload?.plan_scope ?? prop.payload?.planScope ?? '').trim().toLowerCase() ===
          'agent';
      if (isAgentPlan) {
        const shouldCreateTickets =
          continueAgent !== false && (Boolean(createTickets) || continueAgent === true);
        if (shouldCreateTickets) {
          const ticketCreationPrompt = buildCreateTicketsFromPlanPrompt({
            title: prop.title,
            itemId: resultItem.id,
            note: trimmedNote,
          });
          const continued = await this.enqueueSession({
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
          prop.payload = { ...prop.payload, plan_scope: 'agent', resolution };
        } else {
          resolution = {
            continued: false,
            plan_only: true,
            plan_scope: 'agent',
            decidedBy: String(author || 'user'),
            decidedAt: new Date().toISOString(),
          };
          prop.payload = { ...prop.payload, plan_scope: 'agent', resolution };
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
            deliveryPolicy || prop.payload?.delivery_policy || prop.payload?.deliveryPolicy,
            DEFAULT_DELIVERY_POLICY
          );
          const effectivePlanPipelineProfile =
            overridePipelineProfile ||
            normalizePipelineProfile(
              prop.payload?.pipeline_profile ?? prop.payload?.pipelineProfile,
              ''
            );
          const continueMessage = trimmedNote
            ? `Plan approved! ${trimmedNote}`
            : effectiveFollowUpAction === 'orchestrate'
              ? 'Plan approved! Proceed with the unified pipeline using the approved plan.'
              : 'Plan approved! Proceed with implementation using the approved plan.';
          const continued = await this.enqueueSession({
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
          prop.payload = { ...prop.payload, resolution };
        } else {
          resolution = {
            continued: false,
            plan_only: true,
            decidedBy: String(author || 'user'),
            decidedAt: new Date().toISOString(),
          };
          prop.payload = { ...prop.payload, resolution };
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
      const origSess = prop.session_id ? this.sessions.get(prop.session_id) : null;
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
      const validation = validateClarifyAnswers(prop.payload.clarify_spec, clarifyAnswers, {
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
        Math.floor(Number(prop.payload.clarify_round || origSess.metadata?.clarify_round || 1) || 1)
      );
      const nextRound = currentRound + 1;
      const originalRequest = String(
        prop.payload.clarify_original_request ||
          origSess.metadata?.clarify_original_request ||
          origSess.user_message ||
          ''
      ).trim();
      const priorQa = String(
        prop.payload.clarify_prior_qa || origSess.metadata?.clarify_prior_qa || ''
      ).trim();
      const formatted = formatClarifyFollowUpMessage({
        originalRequest,
        priorQa,
        round: currentRound,
        spec: prop.payload.clarify_spec || null,
        answers: validation.normalized,
        note: trimmedNote,
        stopClarifying: Boolean(stopClarifying),
      });

      const continued = await this.enqueueSession({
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
      prop.payload = { ...prop.payload, resolution };
    } else if (!isAcp && prop.mode === 'approval' && resultItem) {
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
          const origSess = this.sessions.get(prop.session_id);
          if (origSess && (!origSess.sandbox || origSess.action === 'work')) {
            effectiveFollowUpAction = 'work';
          }
        }
        const continueMessage = trimmedNote
          ? `Approved (${prop.title}): ${trimmedNote}`
          : `Approved (${prop.title}). Please continue.`;
        const continued = await this.enqueueSession({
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
        prop.payload = { ...prop.payload, resolution };
      } else {
        resolution = {
          continued: false,
          note_only: true,
          decidedBy: String(author || 'user'),
          decidedAt: new Date().toISOString(),
        };
        prop.payload = { ...prop.payload, resolution };
      }
    }

    prop.status = 'approved';
    prop.decision_note = trimmedNote;
    prop.resolved_at = new Date().toISOString();

    if (prop.message_id) {
      const msgObj = this.messages.find((m) => m.id === prop.message_id);
      if (msgObj) {
        msgObj.metadata = {
          ...msgObj.metadata,
          status: 'approved',
          ...(resolution ? { resolution } : {}),
        };
      }
    }

    if (isAcp && prop.session_id) {
      const remaining = Array.from(this.proposals.values()).filter(
        (p) => p.session_id === prop.session_id && p.status === 'pending' && p.payload?.kind === 'acp_permission'
      );
      const s = this.sessions.get(prop.session_id);
      if (remaining.length === 0 && s && s.status === 'waiting_approval') {
        s.status = 'running';
        session = s;
      }
    }

    const msgTarget = sourceItem || resultItem;
    let sysContent = `Approved: ${prop.title}`;
    if (isAcp) {
      sysContent = `Permission granted (${resolution.optionName}): ${prop.title}`;
    } else if (prop.mode === 'merge' && targetItem && dispatchedSession) {
      sysContent = `Merge approved — dispatched merge agent on **${targetItem.id}** (${resolution?.code_branch || 'feature branch'} → ${resolution?.target_branch || 'default'})${resolution?.code_pr ? ` · ${resolution.code_pr}` : ''}.${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
    } else if (prop.mode === 'note_update' && resolution?.note_path) {
      sysContent = `Updated note \`${resolution.note_path}\` (queued for vault sync).${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
    } else if (prop.mode === 'plan' && resolution?.outcome === 'tickets_requested' && resultItem) {
      sysContent = `Plan approved — Advisor creating ticket proposals in **${resultItem.id}**.${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
    } else if (prop.mode === 'plan' && resolution?.outcome === 'pipeline_dispatched' && resultItem) {
      sysContent = `Plan approved — dispatched Run Pipeline on **${resultItem.id}** (${resolution.delivery_policy || DEFAULT_DELIVERY_POLICY}).${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
    } else if (prop.mode === 'plan' && resolution?.outcome === 'work_dispatched' && resultItem) {
      sysContent = `Plan approved — dispatched **${resolution.action || 'work'}** on **${resultItem.id}**.${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
    } else if (prop.mode === 'plan' && resolution?.plan_only && resolution?.plan_scope === 'agent' && resultItem) {
      sysContent = `Research plan saved to **${resultItem.id}** (no tickets created): ${prop.title}${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
    } else if (prop.mode === 'plan' && resolution?.plan_only && resultItem) {
      sysContent = `Plan saved to **${resultItem.id}** (no pipeline dispatched): ${prop.title}${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
    } else if (prop.mode === 'approval' && resolution?.clarify) {
      sysContent = resolution.stop_clarifying
        ? `Clarification submitted (Round ${resolution.clarify_round}) — proceeding directly to Research & Plan on **${resultItem?.id || msgTarget?.id || ''}**.${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`
        : `Clarification answers submitted (Round ${resolution.clarify_round}) — resuming Research & Plan on **${resultItem?.id || msgTarget?.id || ''}**.${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
    } else if (prop.mode === 'approval' && resolution?.continued) {
      sysContent = `Approved & continued agent: ${prop.title}${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
    } else if (prop.mode === 'approval' && resolution?.note_only) {
      sysContent = `Approved note only (agent not resumed): ${prop.title}${trimmedNote ? `\n\nNote: ${trimmedNote}` : ''}`;
    }
    const message = msgTarget
      ? await this.addMessage({
          itemId: msgTarget.id,
          sessionId: prop.session_id,
          senderType: 'system',
          senderName: author,
          kind: 'status_change',
          content: sysContent,
          metadata: { proposal_id: proposalId, decision: 'approved', resolution },
        })
      : null;

    return {
      ok: true,
      proposal: prop,
      item: resultItem,
      sourceItem,
      targetItem,
      dispatchedSession,
      dispatchedMessage,
      followUp,
      supersededProposals,
      message,
      session,
      ...(knowledgeNote ? { knowledgeNote } : {}),
      ...(pendingWrite ? { pendingWrite } : {}),
    };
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
    const prop = this.proposals.get(proposalId);
    if (!prop) throw new Error('Proposal not found');
    if (prop.status !== 'pending') throw new Error(`Already ${prop.status}`);

    const isAcp = prop.payload?.kind === 'acp_permission';
    const trimmedNote = String(note || '').trim();
    let session = null;
    let resolution = null;
    let followUp = null;
    const supersededProposals = [];

    if (isAcp) {
      resolution = resolveAcpPermissionOption(prop.payload, {
        decision: 'rejected',
        optionId,
        author,
      });
      prop.payload = { ...prop.payload, resolution };
    } else if (dismiss) {
      resolution = {
        outcome: 'dismissed',
        reason: trimmedNote || 'Dismissed by user',
        decidedBy: String(author || 'user'),
        decidedAt: new Date().toISOString(),
      };
      prop.payload = { ...prop.payload, resolution };
    } else if (prop.mode === 'merge' && Boolean(requestChanges)) {
      const batchItems = normalizeBatchItems(prop.payload.batch_items ?? prop.payload.batchItems);
      let workTargetId = prop.item_id || '';
      const propItem = prop.item_id ? await this.getItem(prop.item_id) : null;
      if ((!propItem || propItem.type === ITEM_AGENT_TYPE) && batchItems.length > 0) {
        const finalBatchItem = await this.getItem(batchItems[batchItems.length - 1]);
        if (finalBatchItem) workTargetId = finalBatchItem.id;
      }
      const targetItem = workTargetId ? await this.getItem(workTargetId) : null;
      if (targetItem) {
        const sourceBranch = String(
          prop.payload.code_branch || prop.payload.branch || targetItem.code_branch || ''
        ).trim();
        const targetBranch = String(prop.payload.target_branch || prop.payload.target || '').trim();
        const codePr = String(
          prop.payload.code_pr || prop.payload.pr || targetItem.code_pr || ''
        ).trim();
        const effectiveAction = VALID_DISPATCH_ACTIONS.includes(followUpAction)
          ? followUpAction
          : 'orchestrate';
        const feedbackMsg = `Changes requested on ${sourceBranch ? `branch ${sourceBranch}` : targetItem.id}${codePr ? ` (${codePr})` : ''}: ${trimmedNote || 'Please address the requested changes on this branch/PR and submit a new merge approval.'}`;
        const dispatched = await this.enqueueSession({
          itemId: targetItem.id,
          action: effectiveAction,
          message: feedbackMsg,
          codeBranch: sourceBranch || undefined,
          codePr: codePr || undefined,
          harness: harness || prop.payload.harness || targetItem.chat_harness || '',
          model: model || prop.payload.model || '',
          reasoningEffort:
            (reasoningEffort || effort) || prop.payload.effort || prop.payload.reasoning_effort || '',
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
        prop.payload = { ...prop.payload, resolution };
      }
    }

    prop.status = 'rejected';
    prop.decision_note = dismiss ? trimmedNote || 'Dismissed' : trimmedNote;
    prop.resolved_at = new Date().toISOString();
    if (prop.mode === 'create') {
      for (const c of this.qaTreeComments.values()) {
        if (c.status === 'applying' && c.apply_proposal_id === proposalId) {
          c.status = 'open';
          c.apply_proposal_id = null;
          c.apply_item_id = null;
          c.updated_at = prop.resolved_at;
        }
      }
    }

    if (prop.message_id) {
      const msgObj = this.messages.find((m) => m.id === prop.message_id);
      if (msgObj) {
        msgObj.metadata = {
          ...msgObj.metadata,
          status: 'rejected',
          ...(resolution ? { resolution } : {}),
        };
      }
    }

    if (isAcp && prop.session_id) {
      const remaining = Array.from(this.proposals.values()).filter(
        (p) => p.session_id === prop.session_id && p.status === 'pending' && p.payload?.kind === 'acp_permission'
      );
      const s = this.sessions.get(prop.session_id);
      if (remaining.length === 0 && s && s.status === 'waiting_approval') {
        s.status = 'running';
        session = s;
      }
    }

    const message = prop.item_id
      ? await this.addMessage({
          itemId: prop.item_id,
          sessionId: prop.session_id,
          senderType: 'system',
          senderName: author,
          kind: 'status_change',
          content: isAcp
            ? `Permission denied (${resolution?.optionName || 'Rejected'}): ${prop.title}${trimmedNote ? `\n\nFeedback: ${trimmedNote}` : ''}`
            : dismiss
              ? `Dismissed proposal: ${prop.title}`
              : resolution?.outcome === 'changes_requested' && followUp?.item
                ? `Changes requested on **${followUp.item.id}** — dispatched follow-up **${resolution.action}** turn${resolution.code_branch ? ` on \`${resolution.code_branch}\`` : ''}.${trimmedNote ? `\n\nFeedback: ${trimmedNote}` : ''}`
                : `Rejected proposal: ${prop.title}${trimmedNote ? `\n\nFeedback: ${trimmedNote}` : ''}`,
          metadata: {
            proposal_id: proposalId,
            decision: dismiss
              ? 'dismissed'
              : resolution?.outcome === 'changes_requested'
                ? 'changes_requested'
                : 'rejected',
            ...(resolution ? { resolution } : {}),
          },
        })
      : null;

    return { ok: true, proposal: prop, message, session, followUp, supersededProposals };
  }

  // ---- Runners & Settings ----

  async upsertRunnerHeartbeat(data) {
    const rec = {
      ...data,
      max_concurrency: data.maxConcurrency ?? data.max_concurrency ?? 2,
      status: data.status || 'online',
      is_online: true,
      last_heartbeat_at: new Date().toISOString(),
    };
    this.runners.set(data.id, rec);
    return rec;
  }

  async getRunner(runnerId) {
    const cleanId = String(runnerId || '').trim();
    const r = this.runners.get(cleanId);
    return r ? { ...r } : null;
  }

  async listRunners() {
    const controlState = await this.getRunnerControlState();
    const now = Date.now();
    return Array.from(this.runners.values()).map((r) => {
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
        ...r,
        status: effectiveStatus,
        restartState,
      };
    });
  }

  async getRunnerControlState() {
    const raw = await this.getSetting(RUNNER_CONTROL_SETTING_KEY, { byRunner: {} });
    return normalizeRunnerControlState(raw);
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
    const runner = this.runners.get(cleanId);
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
    const state = await this.getRunnerControlState();
    const existing = getRunnerRestartView(state, cleanId, Date.now(), { isOnline: Boolean(runner.is_online) });
    const normalizedMode = String(mode || 'graceful').trim().toLowerCase() === 'force' ? 'force' : 'graceful';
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
    await this.setSetting(RUNNER_CONTROL_SETTING_KEY, state);
    return { runner, command };
  }

  async reconcileRunnerControlOnHeartbeat(runnerId, { bootId = '', status = 'online', commandAck = null } = {}) {
    const cleanId = String(runnerId || '').trim();
    if (!cleanId) return { command: null, pendingCommand: null };
    const state = await this.getRunnerControlState();
    const res = reconcileRunnerHeartbeatControl(state, cleanId, { bootId, status, commandAck });
    if (res.changed) {
      await this.setSetting(RUNNER_CONTROL_SETTING_KEY, res.state);
    }
    return { command: res.command, pendingCommand: res.pendingCommand };
  }

  async getRunnerDashboard() {
    const runners = await this.listRunners();
    const sessions = Array.from(this.sessions.values()).filter((s) => !s.parent_session_id);
    const todayKey = new Date().toISOString().slice(0, 10);
    let totalTokens = 0;
    let todayTokens = 0;
    let cacheReadTokens = 0;
    let todayRuns = 0;
    for (const s of sessions) {
      const tok = Number(s.usage?.total_tokens || s.total_tokens || 0);
      const cache = Number(s.usage?.cache_read_tokens || s.cache_read_tokens || 0);
      const ts = String(s.finished_at || s.created_at || '');
      totalTokens += tok;
      cacheReadTokens += cache;
      if (ts.slice(0, 10) === todayKey) {
        todayRuns += 1;
        todayTokens += tok;
      }
    }
    return {
      runners,
      onlineRunners: runners.filter((r) => r.is_online).length,
      active: sessions.filter((s) => ['running', 'waiting_approval'].includes(s.status)),
      queued: sessions.filter((s) => s.status === 'queued'),
      recent: sessions.filter((s) => ['completed', 'failed', 'cancelled'].includes(s.status)),
      provisions: Array.from(this.provisions.values()),
      totals: { runs: sessions.length, todayRuns, totalTokens, todayTokens, cacheReadTokens },
    };
  }

  async listRecentQuotaAlerts({ hours = 24, limit = 20 } = {}) {
    const safeHours = Math.min(24 * 30, Math.max(1, Math.round(Number(hours || 24))));
    const safeLimit = Math.min(100, Math.max(1, Math.round(Number(limit || 20))));
    const cutoffMs = Date.now() - safeHours * 3600 * 1000;
    return Array.from(this.sessions.values())
      .filter((s) => s.metadata?.quota_alert)
      .map((s) => {
        const occurredAt =
          s.metadata.quota_alert.occurredAt || s.finished_at || s.updated_at || s.created_at || '';
        return {
          sessionId: s.id,
          itemId: s.item_id,
          project: s.project || s.project_slug || 'general',
          harness: normalizeHarnessId(s.harness, DEFAULT_HARNESS_ID),
          model: s.model || '',
          occurredAt,
          alert: s.metadata.quota_alert,
        };
      })
      .filter((entry) => {
        const ts = Date.parse(entry.occurredAt);
        return !Number.isFinite(ts) || ts >= cutoffMs;
      })
      .sort((a, b) => Date.parse(b.occurredAt || 0) - Date.parse(a.occurredAt || 0))
      .slice(0, safeLimit);
  }

  async getUsageSummary({ days = 7, project = '', harness = '', includeSubagents = false, now = new Date() } = {}) {
    const rows = Array.from(this.sessions.values()).map((s) => ({
      ...s,
      project_slug: s.project_slug || s.project || 'general',
    }));
    return aggregateUsageSessions(rows, {
      days,
      project,
      harness,
      includeSubagents,
      now,
    });
  }

  async getSetting(key, fallback = null) {
    return this.settings.has(key) ? this.settings.get(key) : fallback;
  }

  async setSetting(key, value) {
    this.settings.set(key, value);
    return value;
  }

  async getAgentPolicy() {
    return {
      defaultDispatchPolicy: this.agentPolicy.defaultDispatchPolicy,
      byProject: { ...this.agentPolicy.byProject },
    };
  }

  async updateAgentPolicy({ defaultDispatchPolicy, project, dispatchPolicy } = {}) {
    if (defaultDispatchPolicy) this.agentPolicy.defaultDispatchPolicy = defaultDispatchPolicy;
    if (project) {
      if (!dispatchPolicy || dispatchPolicy === 'inherit') delete this.agentPolicy.byProject[project];
      else this.agentPolicy.byProject[project] = dispatchPolicy;
    }
    return this.getAgentPolicy();
  }

  async getEffectiveDispatchPolicy(projectSlug, options = {}) {
    if (options?.forceApproval) return 'approval';
    return this.agentPolicy.byProject[projectSlug] || this.agentPolicy.defaultDispatchPolicy || 'approval';
  }

  async getHarnessSettings() {
    const raw = (await this.getSetting('harness_settings', null)) || {};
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
      await this.updateProject(slugify(project), {
        ...(harness !== undefined ? { default_harness: normalizeHarnessId(harness) } : {}),
        ...(model !== undefined ? { default_model: String(model || '').trim() } : {}),
      });
    }
    return next;
  }

  async getModelSettings() {
    const raw = (await this.getSetting('model_settings', null)) || {};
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

  async getWorktreeSettings() {
    const raw = (await this.getSetting(WORKTREE_SETTINGS_KEY, null)) || {};
    return normalizeWorktreeSettings(raw);
  }

  async saveWorktreeSettings(patch = {}) {
    const current = await this.getWorktreeSettings();
    const next = mergeWorktreeSettings(current, patch);
    await this.setSetting(WORKTREE_SETTINGS_KEY, next);
    return next;
  }

  async getAuthTotpRecord(username = 'admin') {
    const key = String(username || 'admin').trim().toLowerCase() || 'admin';
    const map = (await this.getSetting('auth_totp', null)) || {};
    if (!map || typeof map !== 'object') return null;
    return map[key] ? structuredClone(map[key]) : null;
  }

  async saveAuthTotpRecord(username = 'admin', record) {
    const key = String(username || 'admin').trim().toLowerCase() || 'admin';
    const existing = (await this.getSetting('auth_totp', null)) || {};
    const next = { ...(existing && typeof existing === 'object' ? existing : {}), [key]: structuredClone(record) };
    await this.setSetting('auth_totp', next);
    return structuredClone(record);
  }

  async deleteAuthTotpRecord(username = 'admin') {
    const key = String(username || 'admin').trim().toLowerCase() || 'admin';
    const existing = (await this.getSetting('auth_totp', null)) || {};
    const next = { ...(existing && typeof existing === 'object' ? existing : {}) };
    delete next[key];
    await this.setSetting('auth_totp', next);
    return true;
  }

  async getAuthSessionEpoch() {
    const raw = await this.getSetting('auth_session_epoch', null);
    const parsed = Number(typeof raw === 'object' && raw !== null ? raw.epoch : raw);
    return Number.isInteger(parsed) && parsed >= 1 ? parsed : 1;
  }

  async bumpAuthSessionEpoch() {
    const current = await this.getAuthSessionEpoch();
    const next = current + 1;
    await this.setSetting('auth_session_epoch', {
      epoch: next,
      updatedAt: new Date().toISOString(),
    });
    return next;
  }

  async getTerminalSecuritySettings({ defaultStepUpGraceMinutes = 20 } = {}) {
    const raw = await this.getSetting('terminal_security_settings', null);
    const hasSaved = raw && typeof raw === 'object' && raw.stepUpGraceMinutes !== undefined;
    const rawVal = hasSaved ? raw.stepUpGraceMinutes : defaultStepUpGraceMinutes;
    const n = Number(rawVal);
    const stepUpGraceMinutes = Number.isFinite(n) ? Math.max(0, Math.min(60, Math.floor(n))) : 20;
    return {
      stepUpGraceMinutes,
      configured: Boolean(hasSaved),
    };
  }

  async updateTerminalSecuritySettings({ stepUpGraceMinutes } = {}) {
    const n = Number(stepUpGraceMinutes);
    if (!Number.isFinite(n) || n < 0 || n > 60) {
      const err = new Error('stepUpGraceMinutes must be a number between 0 and 60.');
      err.status = 400;
      throw err;
    }
    const next = { stepUpGraceMinutes: Math.floor(n) };
    await this.setSetting('terminal_security_settings', next);
    return { ...next, configured: true };
  }

  // ---- Web Terminal Audit Log (FEAT-022) ----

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
    const rec = {
      id: cleanId,
      user: String(username || 'admin'),
      username: String(username || 'admin'),
      ip: String(ip || ''),
      runner_id: String(runnerId || ''),
      project_slug: String(projectSlug || ''),
      cwd: String(cwd || ''),
      cols: Number(cols || 80),
      rows: Number(rows || 24),
      status: 'active',
      started_at: startedAt || new Date().toISOString(),
      ended_at: null,
      close_reason: '',
      exit_code: null,
    };
    this.terminalSessions.set(cleanId, rec);
    return structuredClone(rec);
  }

  async updateTerminalSession(id, { cwd, cols, rows, status } = {}) {
    const rec = this.terminalSessions.get(String(id));
    if (!rec) return null;
    if (cwd !== undefined) rec.cwd = String(cwd || '');
    if (cols !== undefined) rec.cols = Number(cols || 80);
    if (rows !== undefined) rec.rows = Number(rows || 24);
    if (status !== undefined) rec.status = String(status || 'active');
    return structuredClone(rec);
  }

  async closeTerminalSession(id, { closeReason = 'closed', exitCode = null, endedAt = null } = {}) {
    const rec = this.terminalSessions.get(String(id));
    if (!rec) return null;
    rec.status = 'closed';
    if (!rec.ended_at) rec.ended_at = endedAt || new Date().toISOString();
    if (!rec.close_reason) rec.close_reason = String(closeReason || 'closed');
    if (rec.exit_code === null && exitCode !== undefined) rec.exit_code = exitCode;
    return structuredClone(rec);
  }

  async closeStaleTerminalSessions({ runnerId = '', closeReason = 'runner_disconnected' } = {}) {
    const cleanRunner = String(runnerId || '').trim();
    let count = 0;
    const now = new Date().toISOString();
    for (const rec of this.terminalSessions.values()) {
      if (rec.status !== 'active') continue;
      if (cleanRunner && rec.runner_id !== cleanRunner) continue;
      rec.status = 'closed';
      if (!rec.ended_at) rec.ended_at = now;
      if (!rec.close_reason) rec.close_reason = String(closeReason || 'runner_disconnected');
      count += 1;
    }
    return count;
  }

  async listTerminalSessions({ limit = 50, runnerId = '', status = '' } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)));
    const cleanRunner = String(runnerId || '').trim();
    const cleanStatus = String(status || '').trim();
    return Array.from(this.terminalSessions.values())
      .filter((r) => (!cleanRunner || r.runner_id === cleanRunner) && (!cleanStatus || r.status === cleanStatus))
      .sort((a, b) => Date.parse(b.started_at || 0) - Date.parse(a.started_at || 0))
      .slice(0, safeLimit)
      .map((r) => structuredClone(r));
  }

  // ---- One-Time Runner Pairing Tokens (FEAT-020) ----

  _publicPairingRecord(rec) {
    if (!rec) return null;
    const copy = structuredClone(rec);
    delete copy.token_hash;
    return copy;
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
    const rec = {
      id: cleanId,
      token_hash: cleanHash,
      token_prefix: String(tokenPrefix || '').slice(0, 24),
      label: String(label || '').trim().slice(0, 120),
      created_by: String(createdBy || 'admin').trim().slice(0, 80),
      created_at: createdAt || new Date().toISOString(),
      expires_at: String(expiresAt),
      used_at: null,
      revoked_at: null,
      redeemed_by_runner_id: '',
      redeemed_by_name: '',
      redeemed_ip: '',
    };
    this.pairingTokens.set(cleanId, rec);
    return this._publicPairingRecord(rec);
  }

  async listRunnerPairingTokens({ limit = 30 } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 30)));
    return Array.from(this.pairingTokens.values())
      .sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0))
      .slice(0, safeLimit)
      .map((r) => this._publicPairingRecord(r));
  }

  async consumeRunnerPairingToken(tokenHash, { runnerId = '', runnerName = '', ip = '', now = null } = {}) {
    const cleanHash = String(tokenHash || '').trim();
    if (!cleanHash) return null;
    const nowIso = now || new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    for (const rec of this.pairingTokens.values()) {
      if (rec.token_hash !== cleanHash) continue;
      if (rec.used_at || rec.revoked_at) return null;
      const expMs = Date.parse(rec.expires_at || 0);
      if (!Number.isFinite(expMs) || expMs <= nowMs) return null;
      rec.used_at = nowIso;
      rec.redeemed_by_runner_id = String(runnerId || '').trim().slice(0, 120);
      rec.redeemed_by_name = String(runnerName || '').trim().slice(0, 120);
      rec.redeemed_ip = String(ip || '').trim().slice(0, 120);
      return this._publicPairingRecord(rec);
    }
    return null;
  }

  async revokeRunnerPairingToken(id, { now = null } = {}) {
    const rec = this.pairingTokens.get(String(id || '').trim());
    if (!rec || rec.used_at || rec.revoked_at) return null;
    rec.revoked_at = now || new Date().toISOString();
    return this._publicPairingRecord(rec);
  }

  // ---- QA Workbench & Living Functionality Tree (FEAT-095) ----

  async getQaProjectBaselines() {
    const baselines = {};
    for (const proj of this.projects.values()) {
      if (proj.slug === 'general') continue;
      const state = this.qaProjectStates.get(proj.slug) || null;
      baselines[proj.slug] = {
        project_slug: proj.slug,
        default_branch: proj.default_branch || state?.default_branch || 'main',
        head_sha: state?.head_sha || '',
        last_qa_sha: state?.last_qa_sha || '',
        module_qa_shas: state?.module_qa_shas ? structuredClone(state.module_qa_shas) : {},
      };
    }
    return baselines;
  }

  async upsertQaProjectSnapshots(runnerId, snapshots = []) {
    const list = Array.isArray(snapshots) ? snapshots : [];
    const cleanRunnerId = String(runnerId || '').trim().slice(0, 120);
    const updated = [];
    const now = new Date().toISOString();

    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const slug = slugify(raw.projectSlug ?? raw.project_slug ?? '');
      if (!slug || slug === 'general' || !this.projects.has(slug)) continue;
      const proj = this.projects.get(slug);
      const prev = this.qaProjectStates.get(slug) || null;

      const next = {
        project_slug: slug,
        runner_id: cleanRunnerId,
        head_sha: String(raw.headSha ?? raw.head_sha ?? '').trim().slice(0, 80),
        default_branch:
          String(raw.defaultBranch ?? raw.default_branch ?? proj?.default_branch ?? 'main').trim() ||
          'main',
        manifest_present: Boolean(raw.manifestPresent ?? raw.manifest_present),
        manifest_valid: Boolean(raw.manifestValid ?? raw.manifest_valid),
        schema_version: Math.max(
          0,
          Math.floor(Number(raw.schemaVersion ?? raw.schema_version ?? 0) || 0)
        ),
        detected_adapter: String(raw.detectedAdapter ?? raw.detected_adapter ?? '').trim().slice(0, 64),
        manifest_errors: Array.isArray(raw.manifestErrors ?? raw.manifest_errors)
          ? structuredClone((raw.manifestErrors ?? raw.manifest_errors).slice(0, 50))
          : [],
        dangling_code_paths: Array.isArray(raw.danglingCodePaths ?? raw.dangling_code_paths)
          ? structuredClone((raw.danglingCodePaths ?? raw.dangling_code_paths).slice(0, 100))
          : [],
        tree_snapshot:
          raw.treeSnapshot && typeof raw.treeSnapshot === 'object' && !Array.isArray(raw.treeSnapshot)
            ? structuredClone(raw.treeSnapshot)
            : raw.tree_snapshot && typeof raw.tree_snapshot === 'object' && !Array.isArray(raw.tree_snapshot)
              ? structuredClone(raw.tree_snapshot)
              : {},
        changed_paths_by_module:
          raw.changedPathsByModule &&
          typeof raw.changedPathsByModule === 'object' &&
          !Array.isArray(raw.changedPathsByModule)
            ? structuredClone(raw.changedPathsByModule)
            : raw.changed_paths_by_module &&
                typeof raw.changed_paths_by_module === 'object' &&
                !Array.isArray(raw.changed_paths_by_module)
              ? structuredClone(raw.changed_paths_by_module)
              : {},
        stale_unknown_base: Boolean(raw.staleUnknownBase ?? raw.stale_unknown_base),
        last_qa_sha: prev?.last_qa_sha || '',
        module_qa_shas: prev?.module_qa_shas ? structuredClone(prev.module_qa_shas) : {},
        last_qa_run_id: prev?.last_qa_run_id || null,
        updated_at: now,
      };
      this.qaProjectStates.set(slug, next);
      updated.push(structuredClone(next));
    }
    return { updated };
  }

  async getQaProjectState(slug) {
    const clean = slugify(slug || '');
    const state = this.qaProjectStates.get(clean);
    return state ? structuredClone(state) : null;
  }

  async listQaOverview() {
    const projects = Array.from(this.projects.values())
      .filter((p) => p.slug !== 'general')
      .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));

    return projects.map((p) => {
      const state = this.qaProjectStates.get(p.slug)
        ? structuredClone(this.qaProjectStates.get(p.slug))
        : null;
      const runs = Array.from(this.qaRuns.values())
        .filter((r) => r.project_slug === p.slug)
        .sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0));
      const latestRun = runs[0] ? structuredClone(runs[0]) : null;
      const projFindings = Array.from(this.qaFindings.values()).filter(
        (f) => f.project_slug === p.slug && (f.status === 'open' || f.status === 'reverify_requested')
      );
      const projComments = Array.from(this.qaTreeComments.values()).filter(
        (c) => c.project_slug === p.slug
      );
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

      return {
        project: {
          slug: p.slug,
          name: p.name,
          description: p.description || '',
          repo: p.repo || '',
          default_branch: p.default_branch || 'main',
          color: p.color || '#6366f1',
        },
        onboardingStatus: computeProjectQaOnboardingStatus(state),
        state,
        latestRun,
        counts: {
          openFindings: projFindings.length,
          openBlockers: projFindings.filter((f) => f.tier === 'blocker').length,
          openInconveniences: projFindings.filter((f) => f.tier === 'inconvenience').length,
          openComments: projComments.filter((c) => c.status === 'open').length,
          applyingComments: projComments.filter((c) => c.status === 'applying').length,
        },
        staleness,
      };
    });
  }

  async recordQaRunFromSession({ session, item = null, orchestration = null } = {}) {
    const rawOrch = orchestration || session?.metadata?.orchestration || null;
    const telemetry = normalizeQaTelemetryPayload(rawOrch, {
      branch: item?.code_branch || '',
    });
    if (!telemetry) return null;

    const projectSlug = slugify(session?.project || item?.project || '');
    if (!projectSlug || !this.projects.has(projectSlug)) return null;
    const project = this.projects.get(projectSlug);

    const now = new Date().toISOString();
    const run = {
      id: crypto.randomUUID(),
      project_slug: projectSlug,
      session_id: session?.id || null,
      item_id: session?.item_id || item?.id || null,
      mode: telemetry.mode,
      scope_module_ids: [...telemetry.scopeModuleIds],
      lenses: [...telemetry.lenses],
      head_sha: telemetry.headSha,
      branch: telemetry.branch,
      verdict: telemetry.verdict,
      summary: telemetry.summary,
      observed_tools: [...telemetry.observedTools],
      counts: structuredClone(telemetry.counts),
      coverage_summary: structuredClone(telemetry.coverageSummary),
      coverage_matrix: structuredClone(telemetry.coverageMatrix),
      created_at: now,
      completed_at: now,
    };
    this.qaRuns.set(run.id, run);

    const findings = [];
    const seenFingerprints = new Set();
    for (const f of telemetry.findings) {
      const fingerprint = computeQaFindingFingerprint(projectSlug, f);
      if (seenFingerprints.has(fingerprint)) continue;
      seenFingerprints.add(fingerprint);

      const existing = Array.from(this.qaFindings.values()).find(
        (rec) => rec.project_slug === projectSlug && rec.fingerprint === fingerprint
      );
      if (existing) {
        existing.run_id = run.id;
        existing.last_seen_run_id = run.id;
        existing.occurrence_count =
          Math.max(1, Number(existing.occurrence_count || 1) || 1) + 1;
        existing.tier = f.tier;
        if (f.moduleId) existing.module_id = f.moduleId;
        if (f.featureId) existing.feature_id = f.featureId;
        if (f.nodeId) existing.node_id = f.nodeId;
        existing.title = f.title;
        existing.tool = f.tool;
        existing.route = f.route;
        if (f.evidence) existing.evidence = f.evidence;
        if (f.repro) existing.repro = f.repro;
        if (f.summary) existing.summary = f.summary;
        if (f.expected) existing.expected = f.expected;
        if (f.actual) existing.actual = f.actual;
        if (f.impact) existing.impact = f.impact;
        if (f.surface) existing.surface = f.surface;
        if (f.suggestedPriority) existing.suggested_priority = f.suggestedPriority;
        if (existing.status === 'reverify_requested' || existing.status === 'resolved') {
          existing.status = 'open';
        }
        existing.updated_at = now;
        findings.push(structuredClone(existing));
      } else {
        const rec = {
          id: crypto.randomUUID(),
          run_id: run.id,
          project_slug: projectSlug,
          fingerprint,
          tier: f.tier,
          status: 'open',
          module_id: f.moduleId,
          feature_id: f.featureId,
          node_id: f.nodeId,
          title: f.title,
          summary: f.summary || '',
          expected: f.expected || '',
          actual: f.actual || '',
          impact: f.impact || '',
          surface: f.surface || '',
          suggested_priority: f.suggestedPriority || '',
          tool: f.tool,
          route: f.route,
          evidence: f.evidence,
          repro: f.repro,
          last_seen_run_id: run.id,
          occurrence_count: 1,
          linked_item_id: null,
          triage_note: '',
          created_at: now,
          updated_at: now,
        };
        this.qaFindings.set(rec.id, rec);
        findings.push(structuredClone(rec));
      }
    }

    const prevState = this.qaProjectStates.get(projectSlug) || null;
    const defaultBranch =
      String(project?.default_branch || '').trim() ||
      String(prevState?.default_branch || '').trim() ||
      'main';

    const canAdvanceBaseline = shouldAdvanceQaBaseline({
      sessionStatus: session?.status || '',
      mode: telemetry.mode,
      verdict: telemetry.verdict,
      branch: telemetry.branch,
      defaultBranch,
      headSha: telemetry.headSha,
    });

    let nextLastQaSha = prevState?.last_qa_sha || '';
    let nextModuleQaShas = prevState?.module_qa_shas ? structuredClone(prevState.module_qa_shas) : {};
    let nextChangedPaths = prevState?.changed_paths_by_module
      ? structuredClone(prevState.changed_paths_by_module)
      : {};
    let nextStaleUnknownBase = Boolean(prevState?.stale_unknown_base);

    if (canAdvanceBaseline) {
      const l1ScopeModuleIds = telemetry.l1ScopeModuleIds;
      const l2ScopeFeatureIds = telemetry.l2ScopeFeatureIds;
      if (l1ScopeModuleIds.length === 0 && l2ScopeFeatureIds.length === 0) {
        nextLastQaSha = telemetry.headSha;
        nextModuleQaShas = {};
        nextChangedPaths = {};
        nextStaleUnknownBase = false;
      } else if (l1ScopeModuleIds.length > 0) {
        for (const mid of l1ScopeModuleIds) {
          nextModuleQaShas[mid] = telemetry.headSha;
          nextChangedPaths[mid] = [];
        }
      }
      // Feature-only scoped sweeps (l1ScopeModuleIds.length === 0 && l2ScopeFeatureIds.length > 0)
      // NEVER advance global last_qa_sha or parent L1 module_qa_shas[parentModuleId].
    }

    const nextState = {
      project_slug: projectSlug,
      runner_id: prevState?.runner_id || '',
      head_sha: prevState?.head_sha || '',
      default_branch: defaultBranch,
      manifest_present: Boolean(prevState?.manifest_present),
      manifest_valid: Boolean(prevState?.manifest_valid),
      schema_version: Number(prevState?.schema_version || 0),
      detected_adapter: prevState?.detected_adapter || '',
      manifest_errors: prevState?.manifest_errors ? structuredClone(prevState.manifest_errors) : [],
      dangling_code_paths: prevState?.dangling_code_paths
        ? structuredClone(prevState.dangling_code_paths)
        : [],
      tree_snapshot: prevState?.tree_snapshot ? structuredClone(prevState.tree_snapshot) : {},
      changed_paths_by_module: nextChangedPaths,
      stale_unknown_base: nextStaleUnknownBase,
      last_qa_sha: nextLastQaSha,
      module_qa_shas: nextModuleQaShas,
      last_qa_run_id: run.id,
      updated_at: now,
    };
    this.qaProjectStates.set(projectSlug, nextState);

    return {
      run: structuredClone(run),
      findings,
      state: structuredClone(nextState),
    };
  }

  async listQaRuns(slug, { limit = 20 } = {}) {
    const clean = slugify(slug || '');
    const safeLimit = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
    return Array.from(this.qaRuns.values())
      .filter((r) => r.project_slug === clean)
      .sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0))
      .slice(0, safeLimit)
      .map((r) => structuredClone(r));
  }

  async listQaFindings(slug, { status = '', tier = '', moduleId = '', limit = 100 } = {}) {
    const clean = slugify(slug || '');
    const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 100)));
    const cleanStatus = String(status || '').trim();
    const cleanTier = String(tier || '').trim();
    const cleanMod = String(moduleId || '').trim();
    return Array.from(this.qaFindings.values())
      .filter(
        (f) =>
          f.project_slug === clean &&
          (!cleanStatus || f.status === cleanStatus) &&
          (!cleanTier || f.tier === cleanTier) &&
          (!cleanMod || f.module_id === cleanMod)
      )
      .sort((a, b) => Date.parse(b.updated_at || 0) - Date.parse(a.updated_at || 0))
      .slice(0, safeLimit)
      .map((f) => {
        const copy = structuredClone(f);
        copy.summary = copy.summary || '';
        copy.expected = copy.expected || '';
        copy.actual = copy.actual || '';
        copy.impact = copy.impact || '';
        copy.surface = copy.surface || '';
        copy.suggested_priority = copy.suggested_priority || '';
        copy.last_seen_run_id = copy.last_seen_run_id || copy.run_id || null;
        copy.occurrence_count = Math.max(1, Number(copy.occurrence_count || 1) || 1);
        return copy;
      });
  }

  async triageQaFinding(
    slug,
    findingId,
    {
      action,
      note = '',
      title,
      priority,
      labels,
      dispatchNow = false,
      dispatchAction = 'orchestrate',
      author = 'user',
      qaPluginsEnabled = true,
      harness = '',
      model = '',
      effort = '',
    } = {}
  ) {
    const cleanSlug = slugify(slug || '');
    const cleanAction = String(action || '').trim().toLowerCase();
    if (!QA_FINDING_TRIAGE_ACTIONS.includes(cleanAction)) {
      const err = new Error(
        `Invalid triage action "${action}". Use one of: ${QA_FINDING_TRIAGE_ACTIONS.join(', ')}.`
      );
      err.status = 400;
      throw err;
    }
    if (cleanAction === 'reverify' && !qaPluginsEnabled) {
      const err = new Error('QA plugins are disabled by server security profile.');
      err.status = 403;
      err.code = 'FEATURE_DISABLED';
      throw err;
    }
    const finding = this.qaFindings.get(String(findingId || '').trim());
    if (!finding || finding.project_slug !== cleanSlug) {
      const err = new Error(`QA finding "${findingId}" not found.`);
      err.status = 404;
      throw err;
    }
    let trimmedNote =
      typeof note === 'string' ? note.trim().slice(0, 1000) : String(note ?? '').trim().slice(0, 1000);
    const now = new Date().toISOString();

    let createdItem = null;
    let createdComment = null;
    let dispatchedSession = null;
    let dispatchedMessage = null;
    let nextStatus = finding.status;
    let nextLinkedItemId = finding.linked_item_id;

    if (cleanAction === 'dismiss') {
      nextStatus = 'dismissed';
    } else if (cleanAction === 'reopen') {
      nextStatus = 'open';
    } else if (cleanAction === 'mark_intended_behavior') {
      nextStatus = 'intended_behavior';
      const loc = finding.node_id || finding.module_id || finding.route || 'root';
      const commentText = `Mark as intended_behavior in .handoff/qa.json: "${finding.title}"${trimmedNote ? ` — ${trimmedNote}` : ''}`;
      createdComment = await this.createQaTreeComment(cleanSlug, {
        nodeId: finding.node_id || finding.module_id || '',
        nodePath: loc,
        comment: commentText,
      });
    } else if (cleanAction === 'create_ticket') {
      const spec = buildQaFindingTicketSpec(finding, {
        title,
        priority,
        labels,
        note,
        dispatchNow,
        dispatchAction,
      });
      trimmedNote = spec.note;
      if (finding.linked_item_id) {
        createdItem = await this.getItem(finding.linked_item_id);
      }
      if (!createdItem) {
        createdItem = await this.createItem({
          project: cleanSlug,
          type: spec.type,
          title: spec.title,
          priority: spec.priority,
          status: spec.status,
          labels: spec.labels,
          body: spec.body,
          author: String(author || 'user'),
        });
        if (spec.dispatchNow) {
          const dispatched = await this.enqueueSession({
            itemId: createdItem.id,
            action: spec.dispatchAction,
            message: spec.dispatchMessage,
            deliveryPolicy: DEFAULT_DELIVERY_POLICY,
            harness: String(harness || '').trim(),
            model: String(model || '').trim(),
            reasoningEffort: String(effort || '').trim(),
            author: String(author || 'user'),
            metadata: {
              qa_finding_id: finding.id,
            },
          });
          createdItem = dispatched?.item || createdItem;
          dispatchedSession = dispatched?.session || null;
          dispatchedMessage = dispatched?.message || null;
        }
      }
      nextStatus = 'ticket_created';
      nextLinkedItemId = createdItem.id;
    } else if (cleanAction === 'reverify') {
      nextStatus = 'reverify_requested';
      const qaAgent = this._ensureQaAgentSync(cleanSlug);
      const qaItemId = qaAgent?.id || getQaAgentItemId(cleanSlug);
      const reverifyMsg = [
        `Re-verify QA finding "${finding.title}" (${finding.tier}) against the live ephemeral sandbox.`,
        finding.route ? `Route: ${finding.route}` : '',
        finding.tool ? `Tool: ${finding.tool}` : '',
        finding.repro ? `Repro: ${finding.repro}` : '',
        trimmedNote ? `Operator note: ${trimmedNote}` : '',
      ]
        .filter(Boolean)
        .join('\n');
      const dispatched = await this.enqueueSession({
        itemId: qaItemId,
        action: 'message',
        sandbox: true,
        message: reverifyMsg,
        harness: String(harness || '').trim(),
        model: String(model || '').trim(),
        reasoningEffort: String(effort || '').trim(),
        author: String(author || 'user'),
        metadata: {
          qa_mode: 'bug-hunt',
          qa_modules: finding.module_id ? [finding.module_id] : [],
          reverify_finding_id: finding.id,
        },
      });
      dispatchedSession = dispatched.session;
      dispatchedMessage = dispatched.message;
    }

    if (!QA_FINDING_STATUSES.includes(nextStatus)) {
      const err = new Error(`Invalid next finding status "${nextStatus}".`);
      err.status = 400;
      throw err;
    }

    finding.status = nextStatus;
    finding.linked_item_id = nextLinkedItemId;
    if (trimmedNote) finding.triage_note = trimmedNote;
    finding.updated_at = now;

    const findingCopy = structuredClone(finding);
    findingCopy.summary = findingCopy.summary || '';
    findingCopy.expected = findingCopy.expected || '';
    findingCopy.actual = findingCopy.actual || '';
    findingCopy.impact = findingCopy.impact || '';
    findingCopy.surface = findingCopy.surface || '';
    findingCopy.suggested_priority = findingCopy.suggested_priority || '';
    findingCopy.last_seen_run_id = findingCopy.last_seen_run_id || findingCopy.run_id || null;
    findingCopy.occurrence_count = Math.max(1, Number(findingCopy.occurrence_count || 1) || 1);

    return {
      finding: findingCopy,
      item: createdItem,
      comment: createdComment,
      session: dispatchedSession,
      message: dispatchedMessage,
    };
  }

  async listQaTreeComments(slug, { status = '' } = {}) {
    const clean = slugify(slug || '');
    const cleanStatus = String(status || '').trim();
    return Array.from(this.qaTreeComments.values())
      .filter((c) => c.project_slug === clean && (!cleanStatus || c.status === cleanStatus))
      .sort((a, b) => Date.parse(a.created_at || 0) - Date.parse(b.created_at || 0))
      .map((c) => structuredClone(c));
  }

  async createQaTreeComment(slug, { nodeId = '', nodePath = '', comment = '' } = {}) {
    const clean = slugify(slug || '');
    const trimmed = String(comment || '').trim();
    if (!trimmed) {
      const err = new Error('Comment text is required.');
      err.status = 400;
      throw err;
    }
    if (trimmed.length > 2000) {
      const err = new Error('Comment exceeds 2000 character limit.');
      err.status = 400;
      throw err;
    }
    if (!this.projects.has(clean)) {
      const err = new Error(`Project "${clean}" not found.`);
      err.status = 404;
      throw err;
    }
    const now = new Date().toISOString();
    const rec = {
      id: crypto.randomUUID(),
      project_slug: clean,
      node_id: String(nodeId || '').trim().slice(0, 240),
      node_path: String(nodePath || nodeId || '').trim().slice(0, 300),
      comment: trimmed,
      status: 'open',
      apply_item_id: null,
      apply_proposal_id: null,
      applied_session_id: null,
      created_at: now,
      updated_at: now,
    };
    this.qaTreeComments.set(rec.id, rec);
    return structuredClone(rec);
  }

  async deleteQaTreeComment(slug, commentId) {
    const clean = slugify(slug || '');
    const rec = this.qaTreeComments.get(String(commentId || '').trim());
    if (!rec || rec.project_slug !== clean) {
      const err = new Error(`Tree comment "${commentId}" not found.`);
      err.status = 404;
      throw err;
    }
    if (rec.status === 'applying') {
      const err = new Error(
        'Cannot delete a tree comment while it is bound to an active apply ticket/proposal.'
      );
      err.status = 409;
      err.code = 'COMMENT_APPLYING';
      throw err;
    }
    this.qaTreeComments.delete(rec.id);
    return { deleted: rec.id };
  }

  async applyQaTreeChange(
    slug,
    {
      mode = 'bootstrap',
      commentIds = null,
      moduleId = '',
      unmappedPaths = null,
      createProposalOnly = false,
      dispatchNow = true,
      note = '',
      author = 'user',
      harness = '',
      model = '',
      effort = '',
    } = {}
  ) {
    const cleanSlug = slugify(slug || '');
    const cleanMode = String(mode || '').trim().toLowerCase();
    if (!QA_TREE_APPLY_MODES.includes(cleanMode)) {
      const err = new Error(
        `Invalid tree apply mode "${mode}". Use one of: ${QA_TREE_APPLY_MODES.join(', ')}.`
      );
      err.status = 400;
      throw err;
    }

    let deepenTarget = null;
    if (cleanMode === 'deepen_module') {
      deepenTarget = validateDeepenModuleTarget({ moduleId, unmappedPaths });
    }

    const project = this.projects.get(cleanSlug);
    if (!project) {
      const err = new Error(`Project "${cleanSlug}" not found.`);
      err.status = 404;
      throw err;
    }

    let explicitCommentIds = null;
    if (cleanMode === 'apply_comments' && commentIds !== null && commentIds !== undefined) {
      if (!Array.isArray(commentIds)) {
        const err = new Error('commentIds must be an array of UUID strings.');
        err.status = 400;
        throw err;
      }
      explicitCommentIds = [...new Set(commentIds.map((c) => String(c || '').trim()).filter(Boolean))];
      if (explicitCommentIds.length === 0) {
        const err = new Error('commentIds must contain at least one comment ID.');
        err.status = 400;
        throw err;
      }
      const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (explicitCommentIds.some((id) => !uuidRe.test(id))) {
        const err = new Error('commentIds must contain valid UUIDs.');
        err.status = 400;
        throw err;
      }
    }

    const state = this.qaProjectStates.get(cleanSlug) || null;
    let targetComments = [];
    if (cleanMode === 'apply_comments') {
      const openComments = Array.from(this.qaTreeComments.values())
        .filter((c) => c.project_slug === cleanSlug && c.status === 'open')
        .sort((a, b) => Date.parse(a.created_at || 0) - Date.parse(b.created_at || 0));
      if (explicitCommentIds) {
        const reqSet = new Set(explicitCommentIds);
        targetComments = openComments.filter((c) => reqSet.has(c.id));
        if (targetComments.length !== explicitCommentIds.length) {
          const err = new Error(
            'One or more requested tree comments are no longer open (already applying, applied, or missing).'
          );
          err.status = 409;
          err.code = 'COMMENTS_NOT_OPEN';
          throw err;
        }
      } else {
        targetComments = openComments;
      }
      if (targetComments.length === 0) {
        const err = new Error('No open tree comments available to apply.');
        err.status = 400;
        throw err;
      }
    }

    const spec = buildQaTreeApplyTicket({
      project,
      state,
      mode: cleanMode,
      comments: targetComments,
      note,
      moduleId: deepenTarget?.moduleId || '',
      unmappedPaths: deepenTarget?.unmappedPaths || null,
    });
    const now = new Date().toISOString();
    const lockedIds = targetComments.map((c) => c.id);

    if (createProposalOnly) {
      const propRes = await this.createProposal({
        mode: 'create',
        itemId: null,
        title: spec.title,
        summary: spec.title,
        author: String(author || 'user'),
        payload: {
          project: cleanSlug,
          type: spec.type,
          title: spec.title,
          priority: spec.priority,
          status: spec.status,
          labels: spec.labels,
          body: spec.body,
        },
        postChatMessage: false,
      });
      for (const c of targetComments) {
        c.status = 'applying';
        c.apply_proposal_id = propRes.proposal.id;
        c.apply_item_id = null;
        c.updated_at = now;
      }
      return {
        mode: 'proposal',
        applyMode: cleanMode,
        proposal: propRes.proposal,
        item: null,
        session: null,
        message: propRes.message || null,
        comments: targetComments.map((c) => structuredClone(c)),
      };
    }

    const createdItem = await this.createItem({
      project: cleanSlug,
      type: spec.type,
      title: spec.title,
      priority: spec.priority,
      status: spec.status,
      labels: spec.labels,
      body: spec.body,
      author: String(author || 'user'),
    });

    let dispatched = null;
    if (dispatchNow !== false) {
      dispatched = await this.enqueueSession({
        itemId: createdItem.id,
        action: 'orchestrate',
        message: spec.dispatchMessage,
        deliveryPolicy: DEFAULT_DELIVERY_POLICY,
        harness: String(harness || '').trim(),
        model: String(model || '').trim(),
        reasoningEffort: String(effort || '').trim(),
        author: String(author || 'user'),
        metadata: {
          qa_tree_apply_mode: cleanMode,
          ...(lockedIds.length > 0 ? { qa_tree_comment_ids: lockedIds } : {}),
          ...(deepenTarget?.moduleId ? { qa_tree_module_id: deepenTarget.moduleId } : {}),
          ...(deepenTarget?.unmappedPaths?.length > 0
            ? { qa_tree_unmapped_paths: deepenTarget.unmappedPaths }
            : {}),
        },
      });
    }

    for (const c of targetComments) {
      c.status = 'applying';
      c.apply_item_id = createdItem.id;
      c.apply_proposal_id = null;
      c.updated_at = now;
    }

    return {
      mode: 'item',
      applyMode: cleanMode,
      proposal: null,
      item: dispatched?.item || createdItem,
      session: dispatched?.session || null,
      message: dispatched?.message || null,
      comments: targetComments.map((c) => structuredClone(c)),
    };
  }

  // ---- Unified Knowledge Graph & Vault Sync (FEAT-115) ----

  async upsertKnowledgeNote(note) {
    return memUpsertKnowledgeNote(this.knowledge, note);
  }

  async getKnowledgeNote(notePath) {
    return memGetKnowledgeNote(this.knowledge, notePath);
  }

  async listKnowledgeNotes(opts) {
    return memListKnowledgeNotes(this.knowledge, opts);
  }

  async deleteKnowledgeNote(notePath) {
    return memDeleteKnowledgeNote(this.knowledge, notePath);
  }

  async upsertGraphNode(node, opts) {
    return memUpsertGraphNode(this.knowledge, node, opts);
  }

  async replaceGraphEdgesForSource(srcId, edges, opts) {
    return memReplaceGraphEdgesForSource(this.knowledge, srcId, edges, opts);
  }

  async indexKnowledgeNote(opts) {
    return memIndexKnowledgeNote(this.knowledge, opts);
  }

  async searchGraphNodes(opts) {
    return memSearchGraphNodes(this.knowledge, opts);
  }

  async getGraphNeighborhood(opts) {
    return memGetGraphNeighborhood(this.knowledge, opts);
  }

  async getKnowledgeSyncState(vaultId) {
    return memGetKnowledgeSyncState(this.knowledge, vaultId);
  }

  async acquireKnowledgeSyncLease(opts) {
    return memAcquireKnowledgeSyncLease(this.knowledge, opts);
  }

  async releaseKnowledgeSyncLease(opts) {
    return memReleaseKnowledgeSyncLease(this.knowledge, opts);
  }

  async updateKnowledgeSyncState(opts) {
    return memUpdateKnowledgeSyncState(this.knowledge, opts);
  }

  async enqueueKnowledgePendingWrite(opts) {
    return memEnqueueKnowledgePendingWrite(this.knowledge, opts);
  }

  async listKnowledgePendingWrites(opts) {
    return memListKnowledgePendingWrites(this.knowledge, opts);
  }

  async claimKnowledgePendingWrites(opts) {
    return memClaimKnowledgePendingWrites(this.knowledge, opts);
  }

  async completeKnowledgePendingWrite(id, opts) {
    return memCompleteKnowledgePendingWrite(this.knowledge, id, opts);
  }

  async getKnowledgeVaultSettings() {
    const raw = (await this.getSetting(KNOWLEDGE_VAULT_SETTINGS_KEY, null)) || {};
    return normalizeKnowledgeVaultSettings(raw);
  }

  async saveKnowledgeVaultSettings(patch = {}) {
    const current = await this.getKnowledgeVaultSettings();
    const next = normalizeKnowledgeVaultSettings({
      ...current,
      ...(patch && typeof patch === 'object' ? patch : {}),
    });
    await this.setSetting(KNOWLEDGE_VAULT_SETTINGS_KEY, next);
    return next;
  }

  async getKnowledgeNotesByPaths(paths) {
    return memGetKnowledgeNotesByPaths(this.knowledge, paths);
  }

  async getGraphNode(id) {
    return memGetGraphNode(this.knowledge, id);
  }

  async listGraphNodes(opts) {
    return memListGraphNodes(this.knowledge, opts);
  }

  async listGraphEdgesForNode(nodeId) {
    return memListGraphEdgesForNode(this.knowledge, nodeId);
  }

  async ingestProjectCodeGraph(opts = {}) {
    const cleanProject = String(opts?.project || '').trim();
    const qaState = cleanProject ? this.qaProjectStates.get(cleanProject) || null : null;
    return memIngestProjectCodeGraph(this.knowledge, {
      ...opts,
      treeSnapshot: qaState?.tree_snapshot || null,
    });
  }

  async getKnowledgeHandoffExport() {
    const projects = Array.from(this.projects.values())
      .map((p) => ({
        slug: p.slug,
        name: p.name,
        description: p.description || '',
        repo: p.repo || '',
        default_branch: p.default_branch || 'main',
        color: p.color || '#6366f1',
      }))
      .sort((a, b) => {
        if (a.slug === 'general' && b.slug !== 'general') return -1;
        if (b.slug === 'general' && a.slug !== 'general') return 1;
        return a.slug.localeCompare(b.slug);
      });

    const items = Array.from(this.items.values())
      .filter((i) => !isSystemChannelItem(i))
      .map((i) => ({
        id: i.id,
        project: i.project,
        type: i.type,
        title: i.title,
        status: i.status,
        priority: i.priority,
        labels: Array.isArray(i.labels) ? [...i.labels] : [],
        code_branch: i.code_branch || '',
        code_pr: i.code_pr || '',
        body: i.body || '',
        created_at: i.created_at || null,
        updated_at: i.updated_at || null,
      }))
      .sort((a, b) => {
        if (a.project !== b.project) return a.project.localeCompare(b.project);
        if ((b.updated_at || '') !== (a.updated_at || '')) {
          return String(b.updated_at || '').localeCompare(String(a.updated_at || ''));
        }
        return a.id.localeCompare(b.id);
      })
      .slice(0, 2000);

    const plans = Array.from(this.proposals.values())
      .filter((p) => p.mode === 'plan' && ['pending', 'approved'].includes(p.status))
      .map((p) => {
        const item = p.item_id ? this.items.get(p.item_id) : null;
        return {
          id: p.id,
          item_id: p.item_id || '',
          project: item?.project || p.payload?.project || 'general',
          title: p.title || '',
          summary: p.summary || '',
          status: p.status,
          plan_markdown: String(p.payload?.plan || p.payload?.body || p.summary || ''),
          created_at: p.created_at || null,
        };
      })
      .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
      .slice(0, 300);

    return { projects, items, plans };
  }

  async getKnowledgeStats() {
    return memGetKnowledgeStats(this.knowledge);
  }
}

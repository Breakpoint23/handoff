import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createAppServer } from '../src/server.js';
import { startRunnerLoop, buildRunnerPrompt } from '../src/core/runner.js';
import {
  collectLocalGitSnapshot,
  collectWorkspaceGitSnapshots,
  findCommonWorkspaceRoot,
  buildProjectAgentPrompt,
} from '../src/core/project-agent.js';
import {
  ITEM_AGENT_TYPE,
  VALID_DISPATCH_ACTIONS,
  getAgentItemId,
  slugify,
} from '../src/core/markdown.js';

/**
 * In-memory Store conforming to DbStore's v2 contract including Project/Workspace Agent channels,
 * read-only concurrency locking, dispatch proposals with action override, reset-chat, and agent policy.
 */
class AgentMemoryDbStore {
  constructor() {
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
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        },
      ],
    ]);
    this.items = new Map();
    this.messages = [];
    this.msgSeq = 0;
    this.sessions = new Map();
    this.proposals = new Map();
    this.runners = new Map();
    this.agentPolicy = { defaultDispatchPolicy: 'approval', byProject: {} };
    this._ensureAgentSync('general');
  }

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
      created_at: now,
      updated_at: now,
    };
    this.items.set(id, item);
    return item;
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
    const lastChat = [...itemMsgs]
      .reverse()
      .find((m) => m.kind !== 'tool_call' && m.kind !== 'tool_result');
    return {
      ...item,
      active_session: active
        ? { id: active.id, action: active.action, status: active.status, started_at: active.started_at }
        : null,
      pending_proposals_count: pendingProposals,
      messages_count: itemMsgs.length,
      last_message: lastChat || null,
    };
  }

  async getProjects() {
    return Array.from(this.projects.values());
  }
  async getProject(slug) {
    return this.projects.get(slug) || null;
  }
  async createProject({ name, slug, description = '', repo = '', default_branch = 'main', color = '#6366f1' }) {
    const finalSlug = slugify(slug || name);
    if (this.projects.has(finalSlug)) throw new Error(`Project "${finalSlug}" already exists.`);
    const p = {
      slug: finalSlug,
      name: String(name).trim(),
      description,
      repo,
      default_branch,
      color,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.projects.set(finalSlug, p);
    this._ensureAgentSync(finalSlug);
    return p;
  }
  async updateProject(slug, updates) {
    const prev = this.projects.get(slug);
    if (!prev) throw new Error(`Project "${slug}" not found.`);
    const next = { ...prev, ...updates, slug, updated_at: new Date().toISOString() };
    this.projects.set(slug, next);
    return next;
  }
  async deleteProject(slug) {
    if (slug === 'general') throw new Error('Cannot delete general');
    const nonAgentCount = Array.from(this.items.values()).filter(
      (i) => i.project === slug && i.type !== ITEM_AGENT_TYPE
    ).length;
    if (nonAgentCount > 0) throw new Error(`Project "${slug}" still has ${nonAgentCount} item(s).`);
    for (const [id, it] of this.items.entries()) {
      if (it.project === slug && it.type === ITEM_AGENT_TYPE) this.items.delete(id);
    }
    this.projects.delete(slug);
    return { deleted: slug };
  }

  async ensureProjectAgent(slug) {
    return this._hydrateItem(this._ensureAgentSync(slug));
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
        } else if (!filters.includeAgents && i.type === ITEM_AGENT_TYPE) {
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
    const now = new Date().toISOString();
    const item = {
      id,
      project: slugify(input.project || 'general'),
      type,
      title: input.title,
      status: input.status || 'todo',
      priority: input.priority || 'medium',
      labels: Array.isArray(input.labels) ? input.labels : [],
      author: input.author || 'user',
      body: input.body || '',
      code_branch: input.code_branch || '',
      code_pr: input.code_pr || '',
      chat_id: input.chat_id || '',
      created_at: now,
      updated_at: now,
    };
    this.items.set(id, item);
    return this._hydrateItem(item);
  }

  async deleteItem(id) {
    const item = await this.getItem(id);
    if (!item) throw new Error(`Item "${id}" not found.`);
    if (item.type === ITEM_AGENT_TYPE) {
      throw new Error('Cannot delete a built-in Project/Workspace Agent channel.');
    }
    this.items.delete(item.id);
    return { deleted: item.id };
  }

  async resetItemChat(itemId, { author = 'user' } = {}) {
    const item = await this.getItem(itemId);
    if (!item) throw new Error(`Item "${itemId}" not found.`);
    const prev = this.items.get(item.id);
    const oldChatId = prev.chat_id || '';
    prev.chat_id = '';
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

  async listMessages(itemId, { afterId = 0 } = {}) {
    const item = await this.getItem(itemId);
    if (!item) throw new Error(`Item "${itemId}" not found.`);
    return this.messages.filter((m) => m.item_id === item.id && m.id > afterId);
  }

  async addMessage({ itemId, sessionId = null, senderType = 'user', senderName = '', kind = 'text', content = '', metadata = {} }) {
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
    return msg;
  }

  async enqueueSession({ itemId, action = 'message', message = '', model = '', mode = 'auto', sandbox, author = 'user' }) {
    const item = await this.getItem(itemId);
    if (!item) throw new Error(`Item "${itemId}" not found.`);
    const isAgent = item.type === ITEM_AGENT_TYPE;
    const isSandbox = sandbox !== undefined ? Boolean(sandbox) : action === 'plan' || (isAgent && action === 'message');
    const session = {
      id: crypto.randomUUID(),
      item_id: item.id,
      project: item.project,
      parent_session_id: null,
      runner_id: null,
      agy_conversation_id: item.chat_id || '',
      role: 'coordinator',
      model,
      action,
      user_message: message,
      mode,
      sandbox: isSandbox,
      status: 'queued',
      cancel_requested: false,
      cwd: '',
      pid: null,
      exit_code: null,
      usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      num_turns: 0,
      duration_ms: 0,
      metadata: {},
      started_at: null,
      finished_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    this.sessions.set(session.id, session);
    const msg = await this.addMessage({
      itemId: item.id,
      sessionId: session.id,
      senderType: 'user',
      senderName: author,
      kind: 'text',
      content: message || action,
      metadata: { action, sandbox: isSandbox || undefined, model: model || undefined },
    });
    return { item: this._hydrateItem(this.items.get(item.id)), session, message: msg };
  }

  async listSessions({ itemId, status } = {}) {
    return Array.from(this.sessions.values()).filter((s) => {
      if (itemId && s.item_id.toLowerCase() !== itemId.toLowerCase()) return false;
      if (status && s.status !== status) return false;
      return true;
    });
  }

  async getSession(id) {
    return this.sessions.get(id) || null;
  }

  async requestCancelSession(id) {
    const s = this.sessions.get(id);
    if (!s) throw new Error(`Session "${id}" not found.`);
    s.cancel_requested = true;
    if (s.status === 'queued') {
      s.status = 'cancelled';
      s.finished_at = new Date().toISOString();
    }
    return { session: s, message: null, cancelledProposalIds: [] };
  }

  async getAgentContextSnapshot(projectSlug, excludeSessionId = null) {
    const isWorkspace = projectSlug === 'general';
    const items = Array.from(this.items.values()).filter(
      (i) => i.type !== ITEM_AGENT_TYPE && (isWorkspace || i.project === projectSlug)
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

  async claimNextSession({ runnerId, projects = null, cwdByProject = {} }) {
    const all = Array.from(this.sessions.values()).sort((a, b) =>
      a.created_at.localeCompare(b.created_at)
    );
    const activeSessions = all.filter(
      (s) => !s.parent_session_id && ['running', 'waiting_approval'].includes(s.status)
    );

    const candidate = all.find((s) => {
      if (s.status !== 'queued' || s.parent_session_id || s.cancel_requested) return false;
      if (projects && projects.length && !projects.includes(s.project)) return false;
      // Never double-run same item
      if (activeSessions.some((a) => a.item_id === s.item_id)) return false;
      const item = this.items.get(s.item_id);
      const isReadOnlyAgent = item?.type === ITEM_AGENT_TYPE && Boolean(s.sandbox);
      if (isReadOnlyAgent) return true;
      // Non-readonly sessions respect per-project mutation lock against other non-readonly active sessions
      const blockedByMutation = activeSessions.some((a) => {
        if (a.project !== s.project) return false;
        const aItem = this.items.get(a.item_id);
        return !(aItem?.type === ITEM_AGENT_TYPE && Boolean(a.sandbox));
      });
      return !blockedByMutation;
    });

    if (!candidate) return null;
    candidate.status = 'running';
    candidate.runner_id = runnerId;
    candidate.cwd = cwdByProject[candidate.project] || '';
    candidate.started_at = new Date().toISOString();

    const item = this._hydrateItem(this.items.get(candidate.item_id));
    const isAgent = item?.type === ITEM_AGENT_TYPE;
    return {
      session: candidate,
      item,
      project: this.projects.get(candidate.project),
      recentMessages: this.messages.filter((m) => m.item_id === candidate.item_id),
      projectContext: isAgent ? await this.getAgentContextSnapshot(item.project, candidate.id) : null,
      dispatchPolicy: isAgent ? await this.getEffectiveDispatchPolicy(item.project) : 'approval',
    };
  }

  async updateSessionRuntime(id, { pid, agyConversationId, cwd }) {
    const s = this.sessions.get(id);
    if (pid !== undefined) s.pid = pid;
    if (cwd) s.cwd = cwd;
    if (agyConversationId) {
      s.agy_conversation_id = agyConversationId;
      const it = this.items.get(s.item_id);
      if (it) it.chat_id = agyConversationId;
    }
    return s;
  }

  async completeSession(id, { status = 'completed', exitCode = 0, agyConversationId = '', usage = null, numTurns = 0, durationMs = 0 }) {
    const s = this.sessions.get(id);
    s.status = status;
    s.exit_code = exitCode;
    if (agyConversationId) {
      s.agy_conversation_id = agyConversationId;
      const it = this.items.get(s.item_id);
      if (it) it.chat_id = agyConversationId;
    }
    if (usage) s.usage = usage;
    s.num_turns = numTurns;
    s.duration_ms = durationMs;
    s.finished_at = new Date().toISOString();
    return s;
  }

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

  async createProposal({ mode = 'update', itemId = null, sessionId = null, title = '', summary = '', author = 'agent', payload = {}, postChatMessage = true }) {
    let normalizedPayload = { ...payload };
    let resolvedItem = itemId ? await this.getItem(itemId) : null;
    if (mode === 'dispatch') {
      const targetId = normalizedPayload.target_item_id || normalizedPayload.targetItemId || itemId;
      const targetItem = await this.getItem(targetId);
      if (!targetItem) throw new Error(`Target item "${targetId}" not found.`);
      normalizedPayload = {
        ...normalizedPayload,
        target_item_id: targetItem.id,
        target_item_title: targetItem.title,
        target_project: targetItem.project,
        target_status: targetItem.status,
        action: normalizedPayload.action || 'plan',
        message: normalizedPayload.message || '',
      };
      resolvedItem = (itemId && (await this.getItem(itemId))) || targetItem;
    }

    const id = crypto.randomUUID();
    const finalTitle =
      title ||
      (mode === 'dispatch'
        ? `Dispatch ${normalizedPayload.target_item_id} (${normalizedPayload.action}): ${normalizedPayload.target_item_title}`
        : `Propose ${mode}`);
    const prop = {
      id,
      item_id: resolvedItem ? resolvedItem.id : null,
      session_id: sessionId,
      message_id: null,
      mode,
      title: finalTitle,
      summary,
      author,
      payload: normalizedPayload,
      status: 'pending',
      decision_note: '',
      itemDiffs: [],
      created_at: new Date().toISOString(),
    };
    let msg = null;
    if (postChatMessage && resolvedItem) {
      msg = await this.addMessage({
        itemId: resolvedItem.id,
        sessionId,
        senderType: 'agent',
        senderName: author,
        kind: 'approval_request',
        content: summary || finalTitle,
        metadata: { proposal_id: id, mode, title: finalTitle, payload: normalizedPayload, status: 'pending' },
      });
      prop.message_id = msg.id;
    }
    this.proposals.set(id, prop);
    return { proposal: prop, message: msg, session: null };
  }

  async approveProposal(proposalId, { note = '', author = 'user', overrideAction = '', overrideMessage } = {}) {
    const prop = this.proposals.get(proposalId);
    if (!prop) throw new Error('Proposal not found');
    if (prop.status !== 'pending') throw new Error(`Already ${prop.status}`);

    let resultItem = null;
    let sourceItem = prop.item_id ? await this.getItem(prop.item_id) : null;
    let targetItem = null;
    let dispatchedSession = null;
    let dispatchedMessage = null;
    let resolution = null;

    if (prop.mode === 'dispatch') {
      const targetId = prop.payload.target_item_id || prop.item_id;
      const reqAction = prop.payload.action || 'plan';
      const effectiveAction = VALID_DISPATCH_ACTIONS.includes(overrideAction) ? overrideAction : reqAction;
      const effectiveMsg =
        overrideMessage !== undefined && String(overrideMessage).trim()
          ? String(overrideMessage).trim()
          : prop.payload.message || '';
      const dispatched = await this.enqueueSession({
        itemId: targetId,
        action: effectiveAction,
        message: effectiveMsg,
        author,
      });
      targetItem = dispatched.item;
      dispatchedSession = dispatched.session;
      dispatchedMessage = dispatched.message;
      resolution = {
        target_item_id: targetItem.id,
        action: effectiveAction,
        requested_action: reqAction,
        overridden: effectiveAction !== reqAction,
        dispatched_session_id: dispatchedSession.id,
      };
      prop.payload = { ...prop.payload, resolution };
      resultItem = sourceItem || targetItem;
    } else if (prop.mode === 'create') {
      resultItem = await this.createItem({ ...prop.payload, author: prop.author });
      resolution = { created_item_id: resultItem.id };
      prop.payload = { ...prop.payload, resolution };
    }

    prop.status = 'approved';
    prop.decision_note = note;
    prop.resolved_at = new Date().toISOString();
    if (prop.message_id) {
      const msgObj = this.messages.find((m) => m.id === prop.message_id);
      if (msgObj) msgObj.metadata = { ...msgObj.metadata, status: 'approved', resolution };
    }

    const sysMsg =
      sourceItem || resultItem
        ? await this.addMessage({
            itemId: (sourceItem || resultItem).id,
            senderType: 'system',
            senderName: author,
            kind: 'status_change',
            content: `Approved: ${prop.title}`,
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
      message: sysMsg,
      session: null,
    };
  }

  async rejectProposal(proposalId, { note = '' } = {}) {
    const prop = this.proposals.get(proposalId);
    if (!prop) throw new Error('Proposal not found');
    prop.status = 'rejected';
    prop.decision_note = note;
    prop.resolved_at = new Date().toISOString();
    return { ok: true, proposal: prop, message: null, session: null };
  }

  async upsertRunnerHeartbeat({ id, name, hostname, capabilities, maxConcurrency, status }) {
    const r = { id, name, hostname, capabilities, max_concurrency: maxConcurrency, status, is_online: true, last_heartbeat_at: new Date().toISOString() };
    this.runners.set(id, r);
    return r;
  }
  async getRunnerDashboard() {
    const sessions = Array.from(this.sessions.values()).filter((s) => !s.parent_session_id);
    return {
      runners: Array.from(this.runners.values()),
      onlineRunners: this.runners.size,
      active: sessions.filter((s) => ['running', 'waiting_approval'].includes(s.status)),
      queued: sessions.filter((s) => s.status === 'queued'),
      recent: sessions.filter((s) => ['completed', 'failed', 'cancelled'].includes(s.status)),
      totals: { runs: sessions.length, todayRuns: sessions.length, totalTokens: 0, todayTokens: 0, cacheReadTokens: 0 },
    };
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
  async getEffectiveDispatchPolicy(projectSlug) {
    return this.agentPolicy.byProject[projectSlug] || this.agentPolicy.defaultDispatchPolicy || 'approval';
  }
}

test('project-agent helpers collect git snapshots, find common workspace root, and build tailored prompts', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-agent-git-'));
  const repoA = path.join(tmpRoot, 'alpha');
  const repoB = path.join(tmpRoot, 'beta');
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });

  execFileSync('git', ['init', '-b', 'main'], { cwd: repoA });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoA });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoA });
  fs.writeFileSync(path.join(repoA, 'README.md'), '# Alpha\n');
  execFileSync('git', ['add', 'README.md'], { cwd: repoA });
  execFileSync('git', ['commit', '-m', 'Initial commit'], { cwd: repoA });
  fs.writeFileSync(path.join(repoA, 'untracked.txt'), 'wip');

  const snap = collectLocalGitSnapshot(repoA);
  assert.ok(snap);
  assert.equal(snap.branch, 'main');
  assert.equal(snap.untracked, 1);
  assert.equal(snap.dirtyTotal, 1);
  assert.ok(snap.recentCommits[0].includes('Initial commit'));

  const wsSnaps = collectWorkspaceGitSnapshots({ alpha: repoA, beta: repoB, general: tmpRoot });
  assert.equal(wsSnaps.length, 2);
  assert.equal(wsSnaps.find((s) => s.slug === 'alpha').isGit, true);
  assert.equal(wsSnaps.find((s) => s.slug === 'beta').isGit, false);

  const common = findCommonWorkspaceRoot({ alpha: repoA, beta: repoB });
  assert.equal(common, tmpRoot);

  const projPrompt = buildProjectAgentPrompt({
    item: { id: 'AGENT-ALPHA', project: 'alpha', type: 'agent', title: 'Alpha Agent', chat_id: '' },
    project: { slug: 'alpha', name: 'Alpha', repo: repoA },
    session: { id: 's1', action: 'message', sandbox: true, user_message: 'Status check?' },
    projectContext: {
      scope: 'project',
      countsByStatus: { in_progress: 1, todo: 2, backlog: 0, done: 3 },
      activeSessions: [{ item_id: 'FEAT-001', project: 'alpha', action: 'work', status: 'running', item_title: 'Build X', item_type: 'feature' }],
      openItems: [{ id: 'FEAT-001', project: 'alpha', type: 'feature', status: 'in_progress', priority: 'high', title: 'Build X' }],
      pendingProposals: [],
    },
    gitSnapshot: snap,
    dispatchPolicy: 'approval',
  });
  assert.match(projPrompt, /Project Agent.*Alpha/);
  assert.match(projPrompt, /SAFE \/ READ-ONLY CHAT/);
  assert.match(projPrompt, /propose-dispatch/);
  assert.match(projPrompt, /FEAT-001/);
  assert.match(projPrompt, /Initial commit/);

  const wsPrompt = buildRunnerPrompt({
    item: { id: 'AGENT-WORKSPACE', project: 'general', type: 'agent', title: 'Workspace Agent', chat_id: '' },
    project: { slug: 'general', name: 'General' },
    session: { id: 's2', action: 'work', sandbox: false, user_message: 'Dispatch FEAT-001' },
    projectContext: {
      scope: 'workspace',
      projects: [{ slug: 'alpha', name: 'Alpha', repo: repoA, counts: { open: 3, in_progress: 1, todo: 2, backlog: 0, done: 0 } }],
      activeSessions: [{ item_id: 'FEAT-001', project: 'alpha', action: 'work', status: 'running', item_title: 'Build X', item_type: 'feature' }],
      openItems: [],
      pendingProposals: [],
    },
    workspaceSnapshots: wsSnaps,
    dispatchPolicy: 'direct',
  });
  assert.match(wsPrompt, /Workspace Agent/);
  assert.match(wsPrompt, /ASSIST \(REPO ACCESS\)/);
  assert.match(wsPrompt, /Concurrency Notice/);
  assert.match(wsPrompt, /Direct Dispatch Enabled/);

  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('Project & Workspace Agent API: hidden from board, reset-chat, policy toggle, dispatch proposal with action override, and read-only concurrency', async () => {
  const store = new AgentMemoryDbStore();
  const server = createAppServer({
    customConfig: {
      serverUrl: 'http://127.0.0.1',
      runnerToken: 'runner-secret',
      auth: { username: 'admin', passwordHash: '', sessionSecret: '' },
      runner: { mode: 'auto' },
    },
    store,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const reqJson = async (p, opts = {}) => {
    const res = await fetch(`${baseUrl}${p}`, {
      method: opts.method || 'GET',
      headers: {
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json();
    return { status: res.status, data };
  };

  try {
    // 1. Create project -> automatically gets canonical agent channel, hidden from normal items list
    const createdProj = await reqJson('/api/projects', {
      method: 'POST',
      body: { name: 'Alpha App', slug: 'alpha' },
    });
    assert.equal(createdProj.status, 201);

    const boot = await reqJson('/api/bootstrap');
    assert.equal(boot.status, 200);
    assert.equal(boot.data.items.length, 0);
    assert.equal(boot.data.agents.length, 2);
    assert.ok(boot.data.agents.some((a) => a.id === 'AGENT-WORKSPACE'));
    assert.ok(boot.data.agents.some((a) => a.id === 'AGENT-ALPHA'));
    assert.equal(boot.data.agentPolicy.defaultDispatchPolicy, 'approval');

    // Deleting a built-in agent channel is rejected
    const delAgent = await reqJson('/api/items/AGENT-ALPHA', { method: 'DELETE' });
    assert.equal(delAgent.status, 400);

    // Deleting an empty project (that only has its canonical agent) succeeds!
    await reqJson('/api/projects', { method: 'POST', body: { name: 'Temp Proj', slug: 'temp' } });
    const delTemp = await reqJson('/api/projects/temp', { method: 'DELETE' });
    assert.equal(delTemp.status, 200);

    // 2. Create a normal feature item in alpha
    const featRes = await reqJson('/api/items', {
      method: 'POST',
      body: { project: 'alpha', type: 'feature', title: 'Add dark mode', priority: 'high' },
    });
    const featId = featRes.data.item.id;

    // 3. Concurrency: enqueue & claim a running feature session in alpha, then verify
    //    read-only Project Agent chat CAN run concurrently while Assist (sandbox=false) waits!
    await reqJson(`/api/items/${featId}/dispatch`, {
      method: 'POST',
      body: { action: 'work', message: 'Build dark mode' },
    });
    const claimFeat = await reqJson('/api/runner/claim', {
      method: 'POST',
      token: 'runner-secret',
      body: { runnerId: 'r1', projects: ['alpha', 'general'], cwdByProject: { alpha: '/tmp/alpha', general: '/tmp' } },
    });
    assert.equal(claimFeat.data.claimed.item.id, featId);

    // Enqueue read-only Safe Chat on AGENT-ALPHA -> should be claimed immediately despite active feature run!
    await reqJson('/api/items/AGENT-ALPHA/messages', {
      method: 'POST',
      body: { action: 'message', content: 'What is happening right now?', sandbox: true, model: 'flash' },
    });
    const claimAgent = await reqJson('/api/runner/claim', {
      method: 'POST',
      token: 'runner-secret',
      body: { runnerId: 'r1', projects: ['alpha', 'general'], cwdByProject: { alpha: '/tmp/alpha', general: '/tmp' } },
    });
    assert.ok(claimAgent.data.claimed, 'Read-only Project Agent should claim concurrently with active feature run');
    assert.equal(claimAgent.data.claimed.item.id, 'AGENT-ALPHA');
    assert.equal(claimAgent.data.claimed.session.model, 'flash');
    assert.equal(claimAgent.data.claimed.projectContext.activeSessions.length, 1);
    assert.equal(claimAgent.data.claimed.projectContext.activeSessions[0].item_id, featId);

    // Complete agent session with a conversation ID, then test reset-chat
    await reqJson(`/api/runner/sessions/${claimAgent.data.claimed.session.id}/complete`, {
      method: 'POST',
      token: 'runner-secret',
      body: { status: 'completed', agyConversationId: 'conv-alpha-1', finalMessage: 'FEAT-001 is running.' },
    });
    const resetRes = await reqJson('/api/items/AGENT-ALPHA/reset-chat', { method: 'POST' });
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.data.item.chat_id, '');
    assert.match(resetRes.data.message.content, /fresh agent conversation context/i);

    // Enqueue mutating Assist (sandbox=false) on AGENT-ALPHA while featId is still running -> must WAIT!
    await reqJson('/api/items/AGENT-ALPHA/messages', {
      method: 'POST',
      body: { action: 'work', content: 'Edit README', sandbox: false },
    });
    const claimMutating = await reqJson('/api/runner/claim', {
      method: 'POST',
      token: 'runner-secret',
      body: { runnerId: 'r1', projects: ['alpha', 'general'], cwdByProject: { alpha: '/tmp/alpha', general: '/tmp' } },
    });
    assert.equal(claimMutating.data.claimed, null, 'Mutating Assist run must wait for active repo lock');

    // 4. Dispatch proposal with action override (agent proposes 'work', user overrides to 'plan')
    const propRes = await reqJson('/api/proposals', {
      method: 'POST',
      token: 'runner-secret',
      body: {
        mode: 'dispatch',
        fromItemId: 'AGENT-ALPHA',
        targetItemId: featId,
        action: 'work',
        message: 'Implement dark mode toggle',
        author: 'agent:project',
      },
    });
    assert.equal(propRes.status, 201);
    assert.equal(propRes.data.proposal.mode, 'dispatch');
    assert.equal(propRes.data.proposal.item_id, 'AGENT-ALPHA');
    assert.equal(propRes.data.proposal.payload.target_item_id, featId);

    const approveOverride = await reqJson(`/api/proposals/${propRes.data.proposal.id}/approve`, {
      method: 'POST',
      body: { overrideAction: 'plan', note: 'Plan first before editing' },
    });
    assert.equal(approveOverride.status, 200);
    assert.equal(approveOverride.data.targetItem.id, featId);
    assert.equal(approveOverride.data.dispatchedSession.action, 'plan');
    assert.equal(approveOverride.data.proposal.payload.resolution.overridden, true);
    assert.equal(approveOverride.data.proposal.payload.resolution.requested_action, 'work');

    // 5. Direct dispatch with fromItemId posts a live override notice in the agent chat
    const directRes = await reqJson(`/api/items/${featId}/dispatch`, {
      method: 'POST',
      token: 'runner-secret',
      body: { action: 'plan', message: 'Re-check plan', fromItemId: 'AGENT-WORKSPACE', author: 'agent:workspace' },
    });
    assert.equal(directRes.status, 201);
    const wsChat = await reqJson('/api/projects/workspace/agent');
    assert.equal(wsChat.status, 200);
    assert.equal(wsChat.data.item.id, 'AGENT-WORKSPACE');
    assert.ok(wsChat.data.messages.some((m) => m.metadata?.direct_dispatch === true));

    // 6. Agent dispatch policy toggle via API
    const policyUpd = await reqJson('/api/settings/agent-policy', {
      method: 'PUT',
      body: { project: 'alpha', dispatchPolicy: 'direct' },
    });
    assert.equal(policyUpd.status, 200);
    assert.equal(policyUpd.data.agentPolicy.byProject.alpha, 'direct');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Host runner automatically maps and executes Workspace Agent (general) with multi-repo --add-dir and no auto-plan proposal', async () => {
  const store = new AgentMemoryDbStore();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-ws-runner-'));
  const repoAlpha = path.join(tmpRoot, 'alpha');
  fs.mkdirSync(repoAlpha, { recursive: true });

  await store.createProject({ name: 'Alpha', slug: 'alpha', repo: repoAlpha });
  await store.createItem({ project: 'alpha', type: 'bug', title: 'Fix crash', priority: 'high' });

  const server = createAppServer({
    customConfig: {
      serverUrl: 'http://127.0.0.1',
      runnerToken: 'runner-tok',
      auth: { username: 'admin', passwordHash: '', sessionSecret: '' },
      runner: { mode: 'auto' },
    },
    store,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  // Queue a message on Workspace Agent (general)
  const sendRes = await fetch(`${baseUrl}/api/items/AGENT-WORKSPACE/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'message', content: 'Brief me on all projects', sandbox: true }),
  });
  assert.equal(sendRes.status, 201);

  let capturedAcpOpts = null;
  try {
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken: 'runner-tok',
        runnerId: 'ws-runner',
        runnerName: 'WS Runner',
        projectPaths: { alpha: repoAlpha },
        runner: { maxConcurrency: 1, transport: 'acp', mode: 'auto' },
      },
      once: true,
      logsDir: path.join(tmpRoot, 'logs'),
      logger: { log() {}, error() {} },
      acpSpawnFn: async (opts) => {
        capturedAcpOpts = opts;
        return {
          ok: true,
          code: 0,
          conversationId: 'ws-conv-123',
          response: 'All clear: Alpha has 1 open high-priority bug (BUG-001).',
          usage: { input_tokens: 120, output_tokens: 40, total_tokens: 160 },
          numTurns: 1,
          durationMs: 200,
          deniedActions: [],
        };
      },
    });

    assert.ok(capturedAcpOpts, 'Runner should claim and execute AGENT-WORKSPACE (general)');
    assert.equal(capturedAcpOpts.sandbox, true);
    assert.equal(capturedAcpOpts.mode, 'plan');
    assert.equal(capturedAcpOpts.env.HANDOFF_ITEM_ID, 'AGENT-WORKSPACE');
    assert.ok(capturedAcpOpts.addDirs.includes(repoAlpha), 'Workspace Agent should receive mapped repo via --add-dir');
    assert.match(capturedAcpOpts.prompt, /Workspace Agent/);
    assert.match(capturedAcpOpts.prompt, /BUG-001/);

    // Verify no bogus plan proposal was auto-created for conversational Workspace Agent reply
    const proposals = await store.listProposals({ status: 'all', itemId: 'AGENT-WORKSPACE' });
    assert.equal(proposals.length, 0);

    const wsItem = await store.getItem('AGENT-WORKSPACE');
    assert.equal(wsItem.chat_id, 'ws-conv-123');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

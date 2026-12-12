import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAppServer } from '../src/server.js';
import { hashPassword } from '../src/core/auth.js';
import { applyPayloadToItem } from '../src/core/db-store.js';
import { startRunnerLoop } from '../src/core/runner.js';
import { importMarkdownDataDir } from '../src/core/import-markdown.js';
import { slugify, diffItems } from '../src/core/markdown.js';

/**
 * In-memory Store implementation conforming to DbStore's contract for fast,
 * deterministic end-to-end HTTP + SSE + Auth + Runner integration tests without
 * requiring an external running Postgres instance during `npm test`.
 */
class MemoryDbStore {
  constructor() {
    this.projects = new Map([
      [
        'general',
        {
          slug: 'general',
          name: 'General',
          description: 'Cross-project tasks',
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
    this.projects.delete(slug);
    return { deleted: slug };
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
    const itemMessages = this.messages.filter((m) => m.item_id === item.id);
    const messagesCount = itemMessages.length;
    const visibleMessages = itemMessages.filter(
      (m) => m.kind !== 'tool_call' && m.kind !== 'tool_result'
    );
    const latestVisible = visibleMessages[visibleMessages.length - 1] || null;
    return {
      ...item,
      active_session: active
        ? { id: active.id, action: active.action, status: active.status, started_at: active.started_at }
        : null,
      pending_proposals_count: pendingProposals,
      messages_count: messagesCount,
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

  async listItems(filters = {}) {
    let arr = Array.from(this.items.values()).map((i) => this._hydrateItem(i));
    if (filters.project && filters.project !== 'all') arr = arr.filter((i) => i.project === filters.project);
    if (filters.type && filters.type !== 'all') arr = arr.filter((i) => i.type === filters.type);
    if (filters.status && filters.status !== 'all') arr = arr.filter((i) => i.status === filters.status);
    return arr;
  }
  async getItem(id) {
    for (const item of this.items.values()) {
      if (item.id.toLowerCase() === String(id).toLowerCase()) return this._hydrateItem(item);
    }
    return null;
  }
  async createItem(input) {
    const type = input.type === 'feature' ? 'feature' : 'bug';
    const prefix = type === 'feature' ? 'FEAT' : 'BUG';
    const id = input.id || `${prefix}-${String(this.items.size + 1).padStart(3, '0')}`;
    const project = slugify(input.project || 'general');
    if (!this.projects.has(project)) {
      await this.createProject({ name: project, slug: project });
    }
    const now = new Date().toISOString();
    const item = {
      id,
      project,
      type,
      title: String(input.title || '').trim(),
      status: input.status || 'todo',
      priority: input.priority || 'medium',
      labels: Array.isArray(input.labels) ? input.labels : [],
      author: input.author || 'user',
      body: input.body || '',
      code_branch: input.code_branch || '',
      code_pr: input.code_pr || '',
      chat_id: input.chat_id || '',
      created_at: input.created_at || now,
      updated_at: input.updated_at || now,
    };
    this.items.set(id, item);
    return this._hydrateItem(item);
  }
  async updateItem(id, updates) {
    const existing = await this.getItem(id);
    if (!existing) throw new Error(`Item "${id}" not found.`);
    const merged = applyPayloadToItem(existing, updates);
    merged.updated_at = new Date().toISOString();
    this.items.set(existing.id, merged);
    return this._hydrateItem(merged);
  }
  async deleteItem(id) {
    this.items.delete(id);
    return { deleted: id };
  }

  async listMessages(itemId) {
    return this.messages.filter((m) => m.item_id.toLowerCase() === String(itemId).toLowerCase());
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

  async enqueueSession({ itemId, action = 'message', message = '', mode = 'auto', model = '', author = 'user' }) {
    const item = await this.getItem(itemId);
    if (!item) throw new Error(`Item "${itemId}" not found.`);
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
      sandbox: action === 'plan',
      status: 'queued',
      cancel_requested: false,
      cwd: '',
      pid: null,
      exit_code: null,
      usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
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
      content: message || `Dispatch: ${action}`,
      metadata: { action },
    });
    return { item: await this.getItem(item.id), session, message: msg };
  }

  async listSessions({ itemId, status } = {}) {
    let list = Array.from(this.sessions.values());
    if (itemId) list = list.filter((s) => s.item_id.toLowerCase() === itemId.toLowerCase());
    if (status) list = list.filter((s) => s.status === status);
    return list;
  }
  async getSession(id) {
    return this.sessions.get(id) || null;
  }
  async requestCancelSession(id) {
    const s = this.sessions.get(id);
    if (!s) throw new Error('Session not found');
    s.cancel_requested = true;
    if (s.status === 'queued') s.status = 'cancelled';
    return { session: s, message: null };
  }
  async claimNextSession({ runnerId, projects, cwdByProject = {} }) {
    const runningProjects = new Set(
      Array.from(this.sessions.values())
        .filter((s) => !s.parent_session_id && s.status === 'running')
        .map((s) => s.project)
    );
    const candidate = Array.from(this.sessions.values()).find(
      (s) =>
        !s.parent_session_id &&
        s.status === 'queued' &&
        !s.cancel_requested &&
        (!projects || projects.includes(s.project)) &&
        !runningProjects.has(s.project)
    );
    if (!candidate) return null;
    candidate.status = 'running';
    candidate.runner_id = runnerId;
    candidate.cwd = cwdByProject[candidate.project] || '';
    candidate.started_at = new Date().toISOString();
    return {
      session: candidate,
      item: await this.getItem(candidate.item_id),
      project: await this.getProject(candidate.project),
      recentMessages: await this.listMessages(candidate.item_id),
    };
  }
  async updateSessionRuntime(sessionId, { pid, agyConversationId, cwd }) {
    const s = this.sessions.get(sessionId);
    if (pid !== undefined) s.pid = pid;
    if (agyConversationId) {
      s.agy_conversation_id = agyConversationId;
      const item = this.items.get(s.item_id);
      if (item) item.chat_id = agyConversationId;
    }
    if (cwd) s.cwd = cwd;
    return s;
  }
  async upsertSubagentSession({ parentSessionId, subagentKey, role, model, status, agyConversationId, summary }) {
    const parent = this.sessions.get(parentSessionId);
    let existing = Array.from(this.sessions.values()).find(
      (s) => s.parent_session_id === parentSessionId && s.metadata?.subagent_key === subagentKey
    );
    if (existing) {
      existing.status = status;
      if (agyConversationId) existing.agy_conversation_id = agyConversationId;
      if (summary) existing.metadata.summary = summary;
      return existing;
    }
    const sub = {
      id: crypto.randomUUID(),
      item_id: parent.item_id,
      project: parent.project,
      parent_session_id: parentSessionId,
      runner_id: parent.runner_id,
      agy_conversation_id: agyConversationId || '',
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
  async completeSession(sessionId, { status, exitCode, agyConversationId, usage, numTurns, durationMs }) {
    const s = this.sessions.get(sessionId);
    s.status = status;
    s.exit_code = exitCode;
    if (agyConversationId) {
      s.agy_conversation_id = agyConversationId;
      const item = this.items.get(s.item_id);
      if (item) item.chat_id = agyConversationId;
    }
    if (usage) s.usage = usage;
    s.num_turns = numTurns || 0;
    s.duration_ms = durationMs || 0;
    s.finished_at = new Date().toISOString();
    return s;
  }

  async listProposals({ status = 'pending', itemId = null } = {}) {
    let arr = Array.from(this.proposals.values());
    if (status !== 'all') arr = arr.filter((p) => p.status === status);
    if (itemId) arr = arr.filter((p) => p.item_id === itemId);
    return arr;
  }
  async createProposal({ mode = 'update', itemId, sessionId, title, summary, author, payload = {}, postChatMessage = true }) {
    const id = crypto.randomUUID();
    const item = itemId ? await this.getItem(itemId) : null;
    let message = null;
    if (postChatMessage && item) {
      message = await this.addMessage({
        itemId: item.id,
        sessionId,
        senderType: 'agent',
        senderName: author || 'agent',
        kind: 'approval_request',
        content: summary || title,
        metadata: { proposal_id: id, mode, title, status: 'pending' },
      });
    }
    const proposal = {
      id,
      item_id: item ? item.id : null,
      session_id: sessionId || null,
      message_id: message ? message.id : null,
      mode,
      title: title || `Proposal for ${item?.id || 'new'}`,
      summary: summary || '',
      author: author || 'agent',
      payload,
      status: 'pending',
      itemDiffs: item ? [diffItems(item, applyPayloadToItem(item, payload))] : [],
      created_at: new Date().toISOString(),
    };
    this.proposals.set(id, proposal);
    return { proposal, message };
  }
  async approveProposal(id, { note = '', author = 'user' } = {}) {
    const prop = this.proposals.get(id);
    if (!prop) throw new Error('Not found');
    prop.status = 'approved';
    prop.decision_note = note;
    const item = prop.item_id ? await this.updateItem(prop.item_id, prop.payload) : await this.createItem(prop.payload);
    const message = await this.addMessage({
      itemId: item.id,
      senderType: 'system',
      senderName: author,
      kind: 'status_change',
      content: `Approved: ${prop.title}`,
    });
    return { ok: true, proposal: prop, item, message };
  }
  async rejectProposal(id, { note = '' } = {}) {
    const prop = this.proposals.get(id);
    prop.status = 'rejected';
    prop.decision_note = note;
    return { ok: true, proposal: prop, message: null };
  }
  async upsertRunnerHeartbeat(data) {
    const rec = { ...data, is_online: true, last_heartbeat_at: new Date().toISOString() };
    this.runners.set(data.id, rec);
    return rec;
  }
  async getRunnerDashboard() {
    const runners = Array.from(this.runners.values());
    const sessions = Array.from(this.sessions.values()).filter((s) => !s.parent_session_id);
    return {
      runners,
      onlineRunners: runners.filter((r) => r.is_online).length,
      active: sessions.filter((s) => s.status === 'running'),
      queued: sessions.filter((s) => s.status === 'queued'),
      recent: sessions.filter((s) => ['completed', 'failed', 'cancelled'].includes(s.status)),
      totals: { runs: sessions.length, todayRuns: sessions.length, totalTokens: 0, todayTokens: 0, cacheReadTokens: 0 },
    };
  }
}

async function startTestServer(store, customConfig = {}) {
  const server = createAppServer({ store, customConfig });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

test('End-to-end auth, runner token gating, live SSE streaming, sub-agent tracking, and proposal approval', async () => {
  const store = new MemoryDbStore();
  const runnerToken = 'test-runner-secret-token-xyz';
  const passwordHash = hashPassword('super-secret-123');
  const { server, baseUrl } = await startTestServer(store, {
    runnerToken,
    auth: { username: 'admin', passwordHash, sessionSecret: 'a'.repeat(64) },
  });

  try {
    // 1. Unauthenticated browser request is blocked
    const unauth = await fetch(`${baseUrl}/api/bootstrap`);
    assert.equal(unauth.status, 401);

    // 2. Runner endpoint rejects missing/wrong token
    const badRunner = await fetch(`${baseUrl}/api/runner/claim`, {
      method: 'POST',
      headers: { Authorization: 'Bearer wrong-token', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(badRunner.status, 401);

    // 3. Login with valid credentials sets HttpOnly cookie
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'super-secret-123' }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie').split(';')[0];

    // 4. Create project & item via authenticated UI API
    const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-v2-repo-'));
    await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Demo App', slug: 'demo-app' }),
    });

    const createRes = await fetch(`${baseUrl}/api/items`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        project: 'demo-app',
        type: 'feature',
        title: 'Add streaming chat',
        body: 'Stream agent responses in real time',
      }),
    });
    assert.equal(createRes.status, 201);
    const { item } = await createRes.json();
    assert.equal(item.id, 'FEAT-001');

    // 5. Subscribe to SSE stream for FEAT-001 before dispatching
    const sseController = new AbortController();
    const sseRes = await fetch(`${baseUrl}/api/items/${item.id}/stream`, {
      headers: { Cookie: cookie },
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    const sseChunks = [];
    const reader = sseRes.body.getReader();
    const readLoop = (async () => {
      const dec = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          sseChunks.push(dec.decode(value));
        }
      } catch {
        // Aborted on cleanup
      }
    })();

    // 6. Send Plan First message from chat UI
    const msgRes = await fetch(`${baseUrl}/api/items/${item.id}/messages`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'plan', content: 'Inspect repo and propose a plan' }),
    });
    assert.equal(msgRes.status, 201);

    // 7. Run streaming host runner once with a mock streaming agy process
    await startRunnerLoop({
      config: {
        serverUrl: baseUrl,
        runnerToken,
        runnerId: 'test-vps',
        runnerName: 'Test VPS',
        projectPaths: { 'demo-app': tmpRepo },
        runner: { maxConcurrency: 2, mode: 'auto' },
      },
      once: true,
      logger: { log() {}, error() {}, warn() {} },
      spawnFn: async ({ onSpawn, onEvents }) => {
        onSpawn({ pid: 99999, kill() {} });
        onEvents([
          { type: 'conversation_id', conversationId: 'conv-live-001' },
          { type: 'delta', text: 'Exploring files... ' },
          {
            type: 'subagent',
            subagentKey: 'sub-1',
            role: 'Codebase Explorer',
            model: 'flash',
            status: 'running',
            prompt: 'Locate server routes',
          },
          {
            type: 'subagent',
            subagentKey: 'sub-1',
            role: 'Codebase Explorer',
            model: 'flash',
            status: 'completed',
            conversationId: 'conv-sub-1',
            summary: 'Found routes in src/server.js',
          },
          { type: 'delta', text: 'Plan ready!' },
        ]);
        await new Promise((r) => setTimeout(r, 30));
        return {
          ok: true,
          code: 0,
          conversationId: 'conv-live-001',
          response: '1. Add DB pool\n2. Add SSE hub',
          usage: { input_tokens: 1000, output_tokens: 300, cache_read_tokens: 500, total_tokens: 1300 },
          numTurns: 2,
          durationMs: 1200,
          deniedActions: [],
        };
      },
    });

    // Wait briefly for SSE chunks then close stream
    await new Promise((r) => setTimeout(r, 60));
    sseController.abort();
    await readLoop;

    const sseText = sseChunks.join('');
    assert.match(sseText, /event: delta/);
    assert.match(sseText, /event: subagent_update/);
    assert.match(sseText, /event: proposal_update/);
    assert.match(sseText, /event: session_update/);

    // 8. Verify full chat state: user msg, subagent msg, final plan msg, approval card, subagent session
    const chatRes = await fetch(`${baseUrl}/api/items/${item.id}/chat`, {
      headers: { Cookie: cookie },
    });
    const chat = await chatRes.json();
    assert.equal(chat.item.chat_id, 'conv-live-001');
    assert.equal(chat.proposals.length, 1);
    assert.equal(chat.proposals[0].mode, 'plan');
    assert.ok(chat.sessions.some((s) => s.parent_session_id && s.role === 'Codebase Explorer'));

    // 8b. Verify bootstrap & items include last_message preview (ignoring tool_call/tool_result)
    await store.addMessage({
      itemId: item.id,
      senderType: 'agent',
      senderName: 'tool',
      kind: 'tool_call',
      content: '{"cmd":"ls"}',
    });
    const bootRes = await fetch(`${baseUrl}/api/bootstrap`, {
      headers: { Cookie: cookie },
    });
    assert.equal(bootRes.status, 200);
    const bootData = await bootRes.json();
    const bootItem = bootData.items.find((i) => i.id === item.id);
    assert.ok(bootItem.last_message, 'bootstrap item should include last_message');
    assert.notEqual(bootItem.last_message.kind, 'tool_call');
    assert.ok(bootItem.last_message.content.length > 0);

    // 9. Approve plan with startWork=true -> updates item body & queues 'work' session!
    const approveRes = await fetch(`${baseUrl}/api/proposals/${chat.proposals[0].id}/approve`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ startWork: true, note: 'Looks solid!' }),
    });
    assert.equal(approveRes.status, 200);
    const approved = await approveRes.json();
    assert.equal(approved.proposal.status, 'approved');
    assert.equal(approved.followUp.session.action, 'work');
    assert.equal(approved.followUp.session.status, 'queued');

    // 10. Verify global /api/events SSE fires item_updated on non-dispatch messages and session cancel
    const globalSseController = new AbortController();
    const globalSseRes = await fetch(`${baseUrl}/api/events`, {
      headers: { Cookie: cookie },
      signal: globalSseController.signal,
    });
    assert.equal(globalSseRes.status, 200);
    const globalChunks = [];
    const globalReader = globalSseRes.body.getReader();
    const globalReadLoop = (async () => {
      const dec = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await globalReader.read();
          if (done) break;
          globalChunks.push(dec.decode(value));
        }
      } catch {
        // Aborted on cleanup
      }
    })();

    const noteMsgRes = await fetch(`${baseUrl}/api/items/${item.id}/messages`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ dispatch: false, content: 'Quick note without dispatch' }),
    });
    assert.equal(noteMsgRes.status, 201);

    const cancelRes = await fetch(`${baseUrl}/api/sessions/${approved.followUp.session.id}/cancel`, {
      method: 'POST',
      headers: { Cookie: cookie },
    });
    assert.equal(cancelRes.status, 200);

    await new Promise((r) => setTimeout(r, 60));
    globalSseController.abort();
    await globalReadLoop;

    const globalSseText = globalChunks.join('');
    const itemUpdatedMatches = globalSseText.match(/event: item_updated/g) || [];
    assert.ok(
      itemUpdatedMatches.length >= 2,
      `Expected >=2 global item_updated events (note + cancel), got ${itemUpdatedMatches.length}`
    );

    fs.rmSync(tmpRepo, { recursive: true, force: true });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('importMarkdownDataDir migrates legacy Markdown projects and items idempotently', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-import-'));
  fs.mkdirSync(path.join(tmpData, 'items', 'myapp'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpData, 'projects.json'),
    JSON.stringify({ projects: [{ slug: 'myapp', name: 'My App', repo: 'https://github.com/a/b' }] })
  );
  fs.writeFileSync(
    path.join(tmpData, 'items', 'myapp', 'BUG-042.md'),
    `---\nid: BUG-042\nproject: myapp\ntype: bug\ntitle: Crash on login\nstatus: todo\npriority: high\nlabels: [auth]\n---\n\nSteps to reproduce.\n`
  );

  const store = new MemoryDbStore();
  const first = await importMarkdownDataDir(tmpData, store, null);
  assert.equal(first.importedProjects, 1);
  assert.equal(first.importedItems, 1);
  assert.equal(first.skippedItems, 0);

  const second = await importMarkdownDataDir(tmpData, store, null);
  assert.equal(second.importedItems, 0);
  assert.equal(second.skippedItems, 1);

  const item = await store.getItem('BUG-042');
  assert.equal(item.title, 'Crash on login');
  assert.equal(item.project, 'myapp');

  fs.rmSync(tmpData, { recursive: true, force: true });
});

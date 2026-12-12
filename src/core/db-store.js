import crypto from 'node:crypto';
import { withTransaction } from '../db/pool.js';
import {
  VALID_TYPES,
  VALID_STATUSES,
  VALID_PRIORITIES,
  VALID_DISPATCH_ACTIONS,
  slugify,
  diffItems,
} from './markdown.js';

const VALID_PROPOSAL_MODES = ['create', 'update', 'plan', 'approval', 'merge'];
const VALID_SENDER_TYPES = ['user', 'agent', 'subagent', 'system'];
const VALID_SESSION_STATUSES = [
  'queued',
  'running',
  'waiting_approval',
  'completed',
  'failed',
  'cancelled',
];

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

function mapProjectRow(row) {
  if (!row) return null;
  return {
    slug: row.slug,
    name: row.name,
    description: row.description || '',
    repo: row.repo || '',
    default_branch: row.default_branch || 'main',
    color: row.color || '#6366f1',
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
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
    created_at: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at,
    active_session: row.active_session_id
      ? {
          id: row.active_session_id,
          action: row.active_session_action,
          status: row.active_session_status,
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
    agy_conversation_id: row.agy_conversation_id || '',
    role: row.role || 'coordinator',
    model: row.model || '',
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
  } else if (currentItem && payload.kind !== 'acp_permission') {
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
  const nextBodyBase = payload.body !== undefined ? String(payload.body) : existing.body || '';
  let nextBody = nextBodyBase;
  if (payload.append_note || payload.appendNote) {
    const note = String(payload.append_note || payload.appendNote).trim();
    if (note) {
      const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
      const author = payload.author || 'agent';
      nextBody = `${nextBody.trimEnd()}\n\n### Update (${author} · ${stamp})\n${note}`.trim();
    }
  }
  return {
    ...existing,
    project: payload.project ? slugify(payload.project) : existing.project,
    type: VALID_TYPES.includes(payload.type) ? payload.type : existing.type,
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
      'SELECT * FROM projects ORDER BY CASE WHEN slug = $1 THEN 0 ELSE 1 END, name ASC',
      ['general']
    );
    return res.rows.map(mapProjectRow);
  }

  async getProject(slug) {
    const res = await this.pool.query('SELECT * FROM projects WHERE slug = $1', [slug]);
    return mapProjectRow(res.rows[0]);
  }

  async createProject({ name, slug, description = '', repo = '', default_branch = 'main', color = '#6366f1' }) {
    if (!name || !String(name).trim()) throw new Error('Project name is required.');
    const finalSlug = slugify(slug || name);
    const existing = await this.getProject(finalSlug);
    if (existing) throw new Error(`Project "${finalSlug}" already exists.`);

    const res = await this.pool.query(
      `INSERT INTO projects (slug, name, description, repo, default_branch, color)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [
        finalSlug,
        String(name).trim(),
        String(description || '').trim(),
        String(repo || '').trim(),
        String(default_branch || 'main').trim() || 'main',
        color || '#6366f1',
      ]
    );
    return mapProjectRow(res.rows[0]);
  }

  async updateProject(slug, updates = {}) {
    const existing = await this.getProject(slug);
    if (!existing) throw new Error(`Project "${slug}" not found.`);

    const res = await this.pool.query(
      `UPDATE projects
       SET name = $2,
           description = $3,
           repo = $4,
           default_branch = $5,
           color = $6,
           updated_at = NOW()
       WHERE slug = $1
       RETURNING *`,
      [
        slug,
        updates.name !== undefined ? String(updates.name).trim() || existing.name : existing.name,
        updates.description !== undefined ? String(updates.description).trim() : existing.description,
        updates.repo !== undefined ? String(updates.repo).trim() : existing.repo,
        updates.default_branch !== undefined
          ? String(updates.default_branch).trim() || 'main'
          : existing.default_branch,
        updates.color !== undefined ? String(updates.color) : existing.color,
      ]
    );
    return mapProjectRow(res.rows[0]);
  }

  async deleteProject(slug) {
    if (slug === 'general') throw new Error('Cannot delete the default "general" project.');
    const countRes = await this.pool.query(
      'SELECT COUNT(*)::int AS cnt FROM items WHERE project_slug = $1',
      [slug]
    );
    if (countRes.rows[0].cnt > 0) {
      throw new Error(
        `Project "${slug}" still has ${countRes.rows[0].cnt} item(s). Move or delete them first.`
      );
    }
    const del = await this.pool.query('DELETE FROM projects WHERE slug = $1 RETURNING slug', [slug]);
    if (del.rowCount === 0) throw new Error(`Project "${slug}" not found.`);
    return { deleted: slug };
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
        SELECT id, action, status, started_at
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
          AND kind NOT IN ('tool_call', 'tool_result')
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
        SELECT id, action, status, started_at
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
          AND kind NOT IN ('tool_call', 'tool_result')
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

      const res = await db.query(
        `INSERT INTO items (
          id, project_slug, type, title, status, priority, labels, author, body,
          code_branch, code_pr, chat_id, created_at, updated_at
        ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12, COALESCE($13::timestamptz, NOW()), COALESCE($14::timestamptz, NOW()))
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
          String(input.chat_id || input.chatId || '').trim(),
          input.created_at || null,
          input.updated_at || null,
        ]
      );
      return mapItemRow(res.rows[0]);
    };

    return client ? run(client) : withTransaction(this.pool, run);
  }

  async updateItem(id, updates = {}, client = null) {
    const run = async (db) => {
      const existingRes = await db.query('SELECT * FROM items WHERE LOWER(id) = LOWER($1)', [id]);
      const existingRow = existingRes.rows[0];
      if (!existingRow) throw new Error(`Item "${id}" not found.`);
      const existing = mapItemRow(existingRow);

      const nextProject = updates.project
        ? await this.ensureProjectExists(updates.project, db)
        : existing.project;
      const merged = applyPayloadToItem(existing, { ...updates, project: nextProject });
      if (!merged.title) throw new Error('Title cannot be empty.');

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
        ]
      );
      return mapItemRow(res.rows[0]);
    };

    return client ? run(client) : withTransaction(this.pool, run);
  }

  async deleteItem(id) {
    const res = await this.pool.query(
      'DELETE FROM items WHERE LOWER(id) = LOWER($1) RETURNING id',
      [id]
    );
    if (res.rowCount === 0) throw new Error(`Item "${id}" not found.`);
    return { deleted: res.rows[0].id };
  }

  // ---- Chat Messages ----

  async listMessages(itemId, { afterId = 0, limit = 200 } = {}) {
    const item = await this.getItem(itemId);
    if (!item) throw new Error(`Item "${itemId}" not found.`);

    const res = await this.pool.query(
      `SELECT * FROM messages
       WHERE item_id = $1 AND id > $2
       ORDER BY id ASC
       LIMIT $3`,
      [item.id, Number(afterId || 0), Math.min(500, Math.max(1, Number(limit || 200)))]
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
    },
    client = this.pool
  ) {
    const safeSender = VALID_SENDER_TYPES.includes(senderType) ? senderType : 'system';
    const res = await client.query(
      `INSERT INTO messages (item_id, session_id, sender_type, sender_name, kind, content, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
       RETURNING *`,
      [
        itemId,
        sessionId || null,
        safeSender,
        String(senderName || safeSender),
        String(kind || 'text'),
        String(content || ''),
        JSON.stringify(metadata || {}),
      ]
    );
    await client.query('UPDATE items SET updated_at = NOW() WHERE id = $1', [itemId]);
    return mapMessageRow(res.rows[0]);
  }

  // ---- Agent Sessions & Dispatch ----

  async enqueueSession({
    itemId,
    action = 'message',
    message = '',
    codeBranch,
    codePr,
    chatId,
    model = '',
    mode = 'auto',
    author = 'user',
  }) {
    if (!VALID_DISPATCH_ACTIONS.includes(action)) {
      throw new Error(
        `Invalid dispatch action "${action}". Use: ${VALID_DISPATCH_ACTIONS.join(', ')}`
      );
    }

    return withTransaction(this.pool, async (client) => {
      const existingRes = await client.query('SELECT * FROM items WHERE LOWER(id) = LOWER($1)', [
        itemId,
      ]);
      if (!existingRes.rows[0]) throw new Error(`Item "${itemId}" not found.`);
      const item = mapItemRow(existingRes.rows[0]);

      // Apply optional branch/PR/chatId metadata updates on dispatch
      const nextBranch = codeBranch !== undefined ? String(codeBranch || '').trim() : item.code_branch;
      const nextPr = codePr !== undefined ? String(codePr || '').trim() : item.code_pr;
      const nextChat = chatId !== undefined ? String(chatId || '').trim() : item.chat_id;

      if (nextBranch !== item.code_branch || nextPr !== item.code_pr || nextChat !== item.chat_id) {
        await client.query(
          `UPDATE items SET code_branch = $2, code_pr = $3, chat_id = $4, updated_at = NOW() WHERE id = $1`,
          [item.id, nextBranch, nextPr, nextChat]
        );
      }

      const sessionId = crypto.randomUUID();
      const isPlan = action === 'plan';
      const userText = String(message || '').trim();

      const sessRes = await client.query(
        `INSERT INTO agent_sessions (
          id, item_id, project_slug, agy_conversation_id, role, model, action,
          user_message, mode, sandbox, status
        ) VALUES ($1,$2,$3,$4,'coordinator',$5,$6,$7,$8,$9,'queued')
        RETURNING *`,
        [
          sessionId,
          item.id,
          item.project,
          nextChat,
          String(model || '').trim(),
          action,
          userText,
          String(mode || 'auto').trim(),
          isPlan,
        ]
      );
      const session = mapSessionRow(sessRes.rows[0]);

      const defaultTexts = {
        plan: 'Investigate this item and propose an implementation plan before editing code.',
        work: 'Approved to start implementation on a feature branch.',
        orchestrate:
          'Approved for orchestrated multi-agent execution (explore -> implement -> independent review).',
        merge: 'Approved — please verify tests, merge the branch, and push.',
        message: '(No message text)',
      };

      const msg = await this.addMessage(
        {
          itemId: item.id,
          sessionId: session.id,
          senderType: 'user',
          senderName: author || 'user',
          kind: 'text',
          content: userText || defaultTexts[action] || '',
          metadata: {
            action,
            code_branch: nextBranch || undefined,
            code_pr: nextPr || undefined,
          },
        },
        client
      );

      const updatedItem = await this.getItem(item.id, client);
      return { item: updatedItem, session, message: msg };
    });
  }

  async listSessions({ itemId, status, limit = 50 } = {}) {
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
    params.push(Math.min(200, Math.max(1, Number(limit || 50))));
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await this.pool.query(
      `SELECT * FROM agent_sessions ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
      params
    );
    return res.rows.map(mapSessionRow);
  }

  async getSession(sessionId) {
    const res = await this.pool.query('SELECT * FROM agent_sessions WHERE id = $1', [sessionId]);
    return mapSessionRow(res.rows[0]);
  }

  async requestCancelSession(sessionId) {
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
        return { session: mapSessionRow(upd.rows[0]), message: msg };
      }

      if (row.status === 'running' || row.status === 'waiting_approval') {
        const upd = await client.query(
          `UPDATE agent_sessions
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
            content: 'Stop requested — signalling runner to halt the agent.',
            metadata: { cancel_requested: true },
          },
          client
        );
        return {
          session: mapSessionRow(upd.rows[0]),
          message: msg,
          cancelledProposalIds: cancelledProps.rows.map((r) => r.id),
        };
      }

      return { session: mapSessionRow(row), message: null };
    });
  }

  /**
   * Atomically claim the next queued session that this runner can execute.
   * Enforces per-project serialization across ALL runners so two agents never mutate the same repo simultaneously.
   */
  async claimNextSession({ runnerId, projects = null, cwdByProject = {} }) {
    return withTransaction(this.pool, async (client) => {
      const params = [];
      let projectFilter = '';
      if (Array.isArray(projects) && projects.length > 0) {
        params.push(projects);
        projectFilter = `AND s.project_slug = ANY($${params.length}::text[])`;
      }

      const pickRes = await client.query(
        `SELECT s.*
         FROM agent_sessions s
         WHERE s.status = 'queued'
           AND s.parent_session_id IS NULL
           AND s.cancel_requested = FALSE
           ${projectFilter}
           AND NOT EXISTS (
             SELECT 1 FROM agent_sessions active
             WHERE active.project_slug = s.project_slug
               AND active.parent_session_id IS NULL
               AND active.status IN ('running', 'waiting_approval')
           )
         ORDER BY s.created_at ASC
         FOR UPDATE SKIP LOCKED
         LIMIT 1`,
        params
      );

      const picked = pickRes.rows[0];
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
      const updRes = await client.query(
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
      const itemRes = await client.query('SELECT * FROM items WHERE id = $1', [session.item_id]);
      const projRes = await client.query('SELECT * FROM projects WHERE slug = $1', [
        session.project_slug,
      ]);

      const recentMsgs = await client.query(
        `SELECT * FROM messages WHERE item_id = $1 ORDER BY id DESC LIMIT 20`,
        [session.item_id]
      );

      return {
        session,
        item: mapItemRow(itemRes.rows[0]),
        project: mapProjectRow(projRes.rows[0]),
        recentMessages: recentMsgs.rows.reverse().map(mapMessageRow),
      };
    });
  }

  async upsertSubagentSession({
    parentSessionId,
    subagentKey,
    role = 'subagent',
    model = '',
    status = 'running',
    agyConversationId = '',
    summary = '',
    usage = null,
    durationMs = 0,
  }) {
    const parent = await this.getSession(parentSessionId);
    if (!parent) throw new Error(`Parent session "${parentSessionId}" not found.`);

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
             agy_conversation_id = CASE WHEN $3 <> '' THEN $3 ELSE agy_conversation_id END,
             model = CASE WHEN $4 <> '' THEN $4 ELSE model END,
             input_tokens = GREATEST(input_tokens, $5),
             output_tokens = GREATEST(output_tokens, $6),
             cache_read_tokens = GREATEST(cache_read_tokens, $7),
             total_tokens = GREATEST(total_tokens, $8),
             duration_ms = GREATEST(duration_ms, $9),
             metadata = $10::jsonb,
             finished_at = ${finishedClause},
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          prev.id,
          safeStatus,
          String(agyConversationId || ''),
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
        id, item_id, project_slug, parent_session_id, runner_id, agy_conversation_id,
        role, model, action, status, input_tokens, output_tokens, cache_read_tokens,
        total_tokens, duration_ms, metadata, started_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'subagent',$9,$10,$11,$12,$13,$14,$15::jsonb,NOW())
      RETURNING *`,
      [
        id,
        parent.item_id,
        parent.project,
        parentSessionId,
        parent.runner_id,
        String(agyConversationId || ''),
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

  async updateSessionRuntime(sessionId, { pid, agyConversationId, cwd, metadata } = {}) {
    const existing = await this.getSession(sessionId);
    if (!existing) throw new Error(`Session "${sessionId}" not found.`);
    const nextMeta = metadata ? { ...(existing.metadata || {}), ...metadata } : existing.metadata || {};

    const res = await this.pool.query(
      `UPDATE agent_sessions
       SET pid = COALESCE($2, pid),
           agy_conversation_id = CASE WHEN $3 <> '' THEN $3 ELSE agy_conversation_id END,
           cwd = CASE WHEN $4 <> '' THEN $4 ELSE cwd END,
           metadata = $5::jsonb,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [
        sessionId,
        pid !== undefined ? pid : null,
        String(agyConversationId || ''),
        String(cwd || ''),
        JSON.stringify(nextMeta),
      ]
    );

    if (agyConversationId) {
      await this.pool.query('UPDATE items SET chat_id = $2, updated_at = NOW() WHERE id = $1', [
        existing.item_id,
        String(agyConversationId),
      ]);
    }

    return mapSessionRow(res.rows[0]);
  }

  async completeSession(
    sessionId,
    {
      status = 'completed',
      exitCode = 0,
      agyConversationId = '',
      usage = null,
      numTurns = 0,
      durationMs = 0,
      metadata = {},
    } = {}
  ) {
    const safeStatus = VALID_SESSION_STATUSES.includes(status) ? status : 'completed';
    return withTransaction(this.pool, async (client) => {
      const prevRes = await client.query('SELECT * FROM agent_sessions WHERE id = $1 FOR UPDATE', [
        sessionId,
      ]);
      const prev = prevRes.rows[0];
      if (!prev) throw new Error(`Session "${sessionId}" not found.`);

      const nextMeta = { ...(prev.metadata || {}), ...(metadata || {}) };
      const updRes = await client.query(
        `UPDATE agent_sessions
         SET status = $2,
             exit_code = $3,
             agy_conversation_id = CASE WHEN $4 <> '' THEN $4 ELSE agy_conversation_id END,
             input_tokens = $5,
             output_tokens = $6,
             thinking_tokens = $7,
             cache_read_tokens = $8,
             total_tokens = $9,
             num_turns = $10,
             duration_ms = $11,
             metadata = $12::jsonb,
             finished_at = NOW(),
             updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [
          sessionId,
          safeStatus,
          exitCode ?? null,
          String(agyConversationId || ''),
          Number(usage?.input_tokens || prev.input_tokens || 0),
          Number(usage?.output_tokens || prev.output_tokens || 0),
          Number(usage?.thinking_tokens || prev.thinking_tokens || 0),
          Number(usage?.cache_read_tokens || prev.cache_read_tokens || 0),
          Number(usage?.total_tokens || prev.total_tokens || 0),
          Number(numTurns || prev.num_turns || 0),
          Number(durationMs || prev.duration_ms || 0),
          JSON.stringify(nextMeta),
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

      if (agyConversationId) {
        await client.query('UPDATE items SET chat_id = $2, updated_at = NOW() WHERE id = $1', [
          prev.item_id,
          String(agyConversationId),
        ]);
      }

      const mapped = mapSessionRow(updRes.rows[0]);
      if (orphanedPerms.rows.length > 0) {
        mapped.cancelledProposalIds = orphanedPerms.rows.map((r) => r.id);
      }
      return mapped;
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
      `SELECT * FROM proposals ${where} ORDER BY created_at DESC LIMIT 100`,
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

  async createProposal({
    mode = 'update',
    itemId = null,
    sessionId = null,
    title = '',
    summary = '',
    author = 'agent',
    payload = {},
    postChatMessage = true,
  }) {
    const safeMode = VALID_PROPOSAL_MODES.includes(mode) ? mode : 'update';

    return withTransaction(this.pool, async (client) => {
      let resolvedItem = null;
      if (itemId) {
        const iRes = await client.query('SELECT * FROM items WHERE LOWER(id) = LOWER($1)', [itemId]);
        if (!iRes.rows[0]) throw new Error(`Item "${itemId}" not found.`);
        resolvedItem = mapItemRow(iRes.rows[0]);
      } else if (safeMode !== 'create') {
        throw new Error('itemId is required for non-create proposals.');
      }

      const finalTitle =
        String(title || '').trim() ||
        (safeMode === 'create'
          ? `Propose ${payload.type || 'bug'}: ${payload.title || 'New item'}`
          : safeMode === 'plan'
            ? `Proposed Plan for ${resolvedItem.id}`
            : safeMode === 'approval'
              ? `Approval Needed on ${resolvedItem.id}`
              : `Propose update to ${resolvedItem.id}`);

      const proposalId = crypto.randomUUID();
      let chatMsg = null;

      if (postChatMessage && resolvedItem) {
        chatMsg = await this.addMessage(
          {
            itemId: resolvedItem.id,
            sessionId: sessionId || null,
            senderType: 'agent',
            senderName: author || 'agent',
            kind: 'approval_request',
            content: summary || payload.append_note || payload.appendNote || finalTitle,
            metadata: {
              proposal_id: proposalId,
              mode: safeMode,
              title: finalTitle,
              payload,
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
          JSON.stringify(payload || {}),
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
        message: chatMsg,
        session: updatedSession,
      };
    });
  }

  async approveProposal(proposalId, { note = '', author = 'user', optionId = '' } = {}) {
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
      let resultItem = null;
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
      } else if (prop.mode === 'create') {
        resultItem = await this.createItem(
          {
            ...payload,
            author: prop.author || 'agent',
          },
          client
        );
      } else if (prop.item_id) {
        resultItem = await this.updateItem(
          prop.item_id,
          {
            ...payload,
            author: prop.author || 'agent',
          },
          client
        );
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
          String(note || '').trim(),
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
      if (resultItem) {
        const content = isAcpPermission
          ? `Permission granted (${resolution?.optionName || 'Approved'}): ${prop.title}${note ? `\n\nNote: ${note}` : ''}`
          : `Approved proposal: ${prop.title}${note ? `\n\nNote: ${note}` : ''}`;
        sysMsg = await this.addMessage(
          {
            itemId: resultItem.id,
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
        proposal: mapProposalRow(upd.rows[0], resultItem),
        item: resultItem,
        message: sysMsg,
        session: updatedSession,
      };
    });
  }

  async rejectProposal(proposalId, { note = '', author = 'user', optionId = '' } = {}) {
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
      let resolution = null;
      let nextPayload = payload;
      if (isAcpPermission) {
        resolution = resolveAcpPermissionOption(payload, {
          decision: 'rejected',
          optionId,
          author,
        });
        nextPayload = { ...payload, resolution };
      }

      const upd = await client.query(
        `UPDATE proposals
         SET status = 'rejected',
             payload = $2::jsonb,
             decision_note = $3,
             resolved_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [proposalId, JSON.stringify(nextPayload || {}), String(note || '').trim()]
      );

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
          ? `Permission denied (${resolution?.optionName || 'Rejected'}): ${prop.title}${note ? `\n\nFeedback: ${note}` : ''}`
          : `Rejected proposal: ${prop.title}${note ? `\n\nFeedback: ${note}` : ''}`;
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
              decision: 'rejected',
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

  async listRunners() {
    const res = await this.pool.query(
      `SELECT *,
        (NOW() - last_heartbeat_at) < INTERVAL '90 seconds' AS is_online
       FROM runners
       ORDER BY last_heartbeat_at DESC`
    );
    return res.rows.map((r) => ({
      id: r.id,
      name: r.name,
      hostname: r.hostname,
      capabilities: r.capabilities || {},
      max_concurrency: Number(r.max_concurrency || 2),
      status: r.is_online ? 'online' : 'offline',
      is_online: Boolean(r.is_online),
      last_heartbeat_at:
        r.last_heartbeat_at instanceof Date ? r.last_heartbeat_at.toISOString() : r.last_heartbeat_at,
    }));
  }

  async getRunnerDashboard() {
    const [runners, activeRes, queuedRes, recentRes, totalsRes] = await Promise.all([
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
    ]);

    const t = totalsRes.rows[0] || {};
    return {
      runners,
      onlineRunners: runners.filter((r) => r.is_online).length,
      active: activeRes.rows.map(mapSessionRow),
      queued: queuedRes.rows.map(mapSessionRow),
      recent: recentRes.rows.map(mapSessionRow),
      totals: {
        runs: Number(t.runs || 0),
        todayRuns: Number(t.today_runs || 0),
        totalTokens: Number(t.total_tokens || 0),
        todayTokens: Number(t.today_tokens || 0),
        cacheReadTokens: Number(t.cache_read_tokens || 0),
      },
    };
  }

  // ---- App Settings ----

  async getSetting(key, fallback = null) {
    const res = await this.pool.query('SELECT value FROM app_settings WHERE key = $1', [key]);
    return res.rows[0] ? res.rows[0].value : fallback;
  }

  async setSetting(key, value) {
    await this.pool.query(
      `INSERT INTO app_settings (key, value, updated_at)
       VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [key, JSON.stringify(value ?? {})]
    );
    return value;
  }
}

export const VALID_TYPES = ['bug', 'feature'];
export const ITEM_AGENT_TYPE = 'agent';
export const ITEM_QA_AGENT_TYPE = 'qa_agent';
export const SYSTEM_CHANNEL_ITEM_TYPES = ['agent', 'qa_agent'];
export const ALL_ITEM_TYPES = ['bug', 'feature', 'agent', 'qa_agent'];
export const VALID_STATUSES = ['backlog', 'todo', 'in_progress', 'done', 'wont_fix'];
export const VALID_PRIORITIES = ['low', 'medium', 'high', 'critical'];
export const VALID_DISPATCH_ACTIONS = ['plan', 'work', 'orchestrate', 'merge', 'message'];
export const VALID_DELIVERY_POLICIES = ['pr_approval', 'branch_only'];
export const DEFAULT_DELIVERY_POLICY = 'pr_approval';

export function normalizeDeliveryPolicy(value, fallback = DEFAULT_DELIVERY_POLICY) {
  const clean = String(value || '')
    .trim()
    .toLowerCase();
  if (VALID_DELIVERY_POLICIES.includes(clean)) return clean;
  return fallback;
}

export function normalizeBatchItems(value) {
  const rawList = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(',')
      : [];
  const seen = new Set();
  const out = [];
  for (const entry of rawList) {
    const clean = String(entry || '').trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}

export function isAgentItem(item) {
  return Boolean(item && item.type === ITEM_AGENT_TYPE);
}

export function isQaAgentItem(item) {
  return Boolean(item && item.type === ITEM_QA_AGENT_TYPE);
}

export function isSystemChannelItem(item) {
  return Boolean(item && SYSTEM_CHANNEL_ITEM_TYPES.includes(item.type));
}

export function getAgentItemId(projectSlug) {
  const clean = slugify(projectSlug || 'general');
  if (clean === 'general') return 'AGENT-WORKSPACE';
  return `AGENT-${clean.toUpperCase()}`;
}

export function getQaAgentItemId(projectSlug) {
  const raw = String(projectSlug || '').trim();
  if (!raw) return '';
  const clean = slugify(raw);
  if (!clean || clean === 'general') return '';
  return `QA-${clean.toUpperCase()}`;
}

export function slugify(input) {
  return (
    String(input || '')
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'project'
  );
}

function unquote(val) {
  const s = val.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.startsWith('"')) {
      try {
        return JSON.parse(s);
      } catch {
        return s.slice(1, -1);
      }
    }
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function formatYamlScalar(val) {
  if (val === null || val === undefined) return '""';
  if (typeof val === 'boolean' || typeof val === 'number') return String(val);
  const str = String(val);
  if (
    str === '' ||
    /^[\s]|[\s]$/.test(str) ||
    /[:#\[\]{},&*!|>'"%@`\n\r]/.test(str) ||
    /^(true|false|null|yes|no|on|off|\d+(\.\d+)?)$/i.test(str)
  ) {
    return JSON.stringify(str);
  }
  return str;
}

/**
 * Parse a Markdown document with YAML frontmatter.
 */
export function parseItemMarkdown(content) {
  const normalized = content.replace(/\r\n/g, '\n');
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) {
    return {
      meta: {},
      body: normalized.trim(),
    };
  }

  const rawFrontmatter = match[1];
  const body = match[2].replace(/^\n+/, '').trimEnd();
  const meta = {};
  const lines = rawFrontmatter.split('\n');

  let currentArrayKey = null;
  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith('#')) continue;

    if (currentArrayKey && /^\s*-\s+(.*)$/.test(line)) {
      const itemVal = line.replace(/^\s*-\s+/, '').trim();
      meta[currentArrayKey].push(unquote(itemVal));
      continue;
    }

    currentArrayKey = null;
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) continue;

    const key = kv[1];
    const rawVal = kv[2].trim();

    if (rawVal === '') {
      meta[key] = [];
      currentArrayKey = key;
    } else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
      const inner = rawVal.slice(1, -1).trim();
      if (!inner) {
        meta[key] = [];
      } else {
        const parts = [];
        let buf = '';
        let inQuote = null;
        for (let i = 0; i < inner.length; i++) {
          const ch = inner[i];
          if (inQuote) {
            buf += ch;
            if (ch === inQuote && inner[i - 1] !== '\\') inQuote = null;
          } else if (ch === '"' || ch === "'") {
            inQuote = ch;
            buf += ch;
          } else if (ch === ',') {
            parts.push(unquote(buf));
            buf = '';
          } else {
            buf += ch;
          }
        }
        if (buf.trim()) parts.push(unquote(buf));
        meta[key] = parts.filter(Boolean);
      }
    } else if (rawVal === 'true') {
      meta[key] = true;
    } else if (rawVal === 'false') {
      meta[key] = false;
    } else {
      meta[key] = unquote(rawVal);
    }
  }

  if (!Array.isArray(meta.labels)) {
    meta.labels = meta.labels ? [String(meta.labels)] : [];
  }

  return { meta, body };
}

/**
 * Serialize an item object to Markdown with deterministic YAML frontmatter.
 */
export function serializeItemMarkdown(item) {
  const labels = Array.isArray(item.labels)
    ? item.labels.map((l) => String(l).trim()).filter(Boolean)
    : [];

  const fields = [
    ['id', item.id],
    ['project', item.project],
    ['type', item.type || 'bug'],
    ['title', item.title || 'Untitled'],
    ['status', item.status || 'todo'],
    ['priority', item.priority || 'medium'],
    ['labels', labels],
    ['author', item.author || 'user'],
    ['created_at', item.created_at || new Date().toISOString()],
    ['updated_at', item.updated_at || new Date().toISOString()],
  ];

  // Optional code reference, chat session & agent dispatch metadata (omitted when empty)
  const optionalScalarFields = [
    ['code_branch', item.code_branch],
    ['code_pr', item.code_pr],
    ['chat_id', item.chat_id],
    ['dispatch_id', item.dispatch_id],
    ['dispatch_action', item.dispatch_action],
    ['dispatch_message', item.dispatch_message],
    ['dispatch_requested_at', item.dispatch_requested_at],
  ];
  for (const [k, v] of optionalScalarFields) {
    if (v !== undefined && v !== null && String(v).trim() !== '') {
      fields.push([k, String(v).trim()]);
    }
  }

  const lines = ['---'];
  for (const [k, v] of fields) {
    if (Array.isArray(v)) {
      lines.push(`${k}: [${v.map((x) => formatYamlScalar(x)).join(', ')}]`);
    } else {
      lines.push(`${k}: ${formatYamlScalar(v)}`);
    }
  }
  lines.push('---', '');

  const body = (item.body || '').trimEnd();
  if (body) {
    lines.push(body, '');
  }

  return lines.join('\n');
}

export function normalizeItemFromMarkdown(content, fallback = {}) {
  const { meta, body } = parseItemMarkdown(content);
  const dispatchAction = VALID_DISPATCH_ACTIONS.includes(meta.dispatch_action)
    ? meta.dispatch_action
    : '';
  return {
    id: meta.id || fallback.id || '',
    project: meta.project || fallback.project || 'general',
    type: VALID_TYPES.includes(meta.type) ? meta.type : 'bug',
    title: meta.title || fallback.title || 'Untitled',
    status: VALID_STATUSES.includes(meta.status) ? meta.status : 'todo',
    priority: VALID_PRIORITIES.includes(meta.priority) ? meta.priority : 'medium',
    labels: Array.isArray(meta.labels) ? meta.labels : [],
    author: meta.author || 'user',
    created_at: meta.created_at || fallback.created_at || new Date().toISOString(),
    updated_at: meta.updated_at || fallback.updated_at || new Date().toISOString(),
    code_branch: typeof meta.code_branch === 'string' ? meta.code_branch.trim() : '',
    code_pr: typeof meta.code_pr === 'string' ? meta.code_pr.trim() : '',
    chat_id: typeof meta.chat_id === 'string' ? meta.chat_id.trim() : '',
    dispatch_id: typeof meta.dispatch_id === 'string' ? meta.dispatch_id.trim() : '',
    dispatch_action: dispatchAction,
    dispatch_message: typeof meta.dispatch_message === 'string' ? meta.dispatch_message.trim() : '',
    dispatch_requested_at:
      typeof meta.dispatch_requested_at === 'string' ? meta.dispatch_requested_at.trim() : '',
    body: body || '',
  };
}

/**
 * Compute updated item fields for an Agent Dispatch (or clearing an existing dispatch).
 * Shared between local Node store and browser-direct GitHub adapter.
 */
export function buildDispatchItemUpdate(existing, options = {}) {
  const now = new Date().toISOString();
  const nextCodeBranch =
    options.codeBranch !== undefined
      ? String(options.codeBranch || '').trim()
      : existing.code_branch || '';
  const nextCodePr =
    options.codePr !== undefined ? String(options.codePr || '').trim() : existing.code_pr || '';
  const nextChatId =
    options.chatId !== undefined ? String(options.chatId || '').trim() : existing.chat_id || '';

  if (options.clear) {
    return {
      ...existing,
      code_branch: nextCodeBranch,
      code_pr: nextCodePr,
      chat_id: nextChatId,
      dispatch_id: '',
      dispatch_action: '',
      dispatch_message: '',
      dispatch_requested_at: '',
      updated_at: now,
    };
  }

  const action = VALID_DISPATCH_ACTIONS.includes(options.action) ? options.action : 'plan';
  const message = String(options.message || '').trim();
  const stampCompact = now.replace(/[-:T.Z]/g, '').slice(0, 14);
  const rand = Math.random().toString(36).slice(2, 6);
  const dispatchId = options.dispatchId || `dsp-${stampCompact}-${rand}`;

  let nextBody = (existing.body || '').trimEnd();
  if (options.appendHistory !== false) {
    const stampHuman = now.slice(0, 16).replace('T', ' ');
    const actionLabel =
      action === 'plan'
        ? 'Plan First'
        : action === 'orchestrate'
          ? 'Orchestrate'
          : action === 'merge'
            ? 'Approve & Merge'
            : action === 'message'
              ? 'Message'
              : 'Start Work';
    const noteLines = [`### User Dispatch (${actionLabel} · ${stampHuman})`];
    if (nextCodeBranch) noteLines.push(`- Branch: \`${nextCodeBranch}\``);
    if (nextCodePr) noteLines.push(`- PR: ${nextCodePr}`);
    if (message) noteLines.push(message);
    else if (action === 'plan') noteLines.push('Please investigate and propose an implementation plan before editing code.');
    else if (action === 'orchestrate') noteLines.push('Approved for orchestrated multi-agent execution (explore -> implement -> independent review).');
    else if (action === 'merge') noteLines.push('Approved — please merge and push this work.');
    else if (action === 'work') noteLines.push('Approved to start implementation.');
    nextBody = `${nextBody}${nextBody ? '\n\n' : ''}${noteLines.join('\n')}`.trim();
  }

  return {
    ...existing,
    code_branch: nextCodeBranch,
    code_pr: nextCodePr,
    chat_id: nextChatId,
    dispatch_id: dispatchId,
    dispatch_action: action,
    dispatch_message: message,
    dispatch_requested_at: now,
    body: nextBody,
    updated_at: now,
  };
}

/**
 * Compute structured field-level differences between two parsed items.
 */
export function diffItems(before, after) {
  if (!before && after) {
    const changes = [
      { field: 'title', before: null, after: after.title },
      { field: 'type', before: null, after: after.type },
      { field: 'project', before: null, after: after.project },
      { field: 'status', before: null, after: after.status },
      { field: 'priority', before: null, after: after.priority },
    ];
    if (after.body) {
      changes.push({ field: 'body', before: null, after: after.body });
    }
    return {
      action: 'create',
      item: after,
      changes,
    };
  }

  if (before && !after) {
    return {
      action: 'delete',
      item: before,
      changes: [{ field: 'deleted', before: before.title, after: null }],
    };
  }

  const tracked = [
    'title',
    'project',
    'type',
    'status',
    'priority',
    'labels',
    'code_branch',
    'code_pr',
    'chat_id',
    'dispatch_action',
    'dispatch_message',
    'body',
  ];
  const changes = [];
  for (const field of tracked) {
    const a = before[field];
    const b = after[field];
    const same =
      Array.isArray(a) && Array.isArray(b)
        ? a.length === b.length && a.every((v, i) => v === b[i])
        : a === b;
    if (!same) {
      changes.push({ field, before: a, after: b });
    }
  }

  return {
    action: 'update',
    item: after,
    previous: before,
    changes,
  };
}

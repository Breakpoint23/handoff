export const VALID_TYPES = ['bug', 'feature'];
export const VALID_STATUSES = ['backlog', 'todo', 'in_progress', 'done', 'wont_fix'];
export const VALID_PRIORITIES = ['low', 'medium', 'high', 'critical'];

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
    body: body || '',
  };
}

/**
 * Compute structured field-level differences between two parsed items.
 */
export function diffItems(before, after) {
  if (!before && after) {
    return {
      action: 'create',
      item: after,
      changes: [
        { field: 'title', before: null, after: after.title },
        { field: 'type', before: null, after: after.type },
        { field: 'project', before: null, after: after.project },
        { field: 'status', before: null, after: after.status },
        { field: 'priority', before: null, after: after.priority },
      ],
    };
  }

  if (before && !after) {
    return {
      action: 'delete',
      item: before,
      changes: [{ field: 'deleted', before: before.title, after: null }],
    };
  }

  const tracked = ['title', 'project', 'type', 'status', 'priority', 'labels', 'body'];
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

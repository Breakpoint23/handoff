/**
 * Chat Activity Drawer & Rich Tool Steps (FEAT-028).
 * Pure ESM module for:
 *  - Grouping consecutive tool_call / tool_result messages into collapsible Activity Drawers
 *  - Pairing tool_call and tool_result rows by metadata.call_id (with adjacent legacy fallback)
 *  - Rendering rich structured step cards (Read, Edited, Command, Search, Tool) with
 *    shell command headers + copy buttons, file path & line-range pills, and inline +/- diffs
 *  - Preserving user-expanded group and step states across SSE re-renders
 */

import { normalizeEffectiveProposal, getApprovalModeMeta } from './chat-approvals-ui.js';
import {
  formatProposalStatusLabel,
  getProposalCardStatusClass,
  sanitizeExternalUrl,
  formatPrLinkLabel,
} from './approvals.js';
import { stripMarkdownPreview } from './minimal-views.js';

const READ_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'read',
  'cat',
  'list_dir',
  'ls',
  'list_files',
  'read_notebook',
  'get_file',
]);

const EDIT_TOOLS = new Set([
  'edit_file',
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'create_file',
  'patch_file',
  'apply_patch',
  'str_replace',
  'str_replace_editor',
  'edit',
  'write',
  'notebook_edit',
  'delete_file',
  'remove_file',
]);

const COMMAND_TOOLS = new Set([
  'run_command',
  'bash',
  'shell',
  'exec',
  'execute',
  'terminal',
  'command_status',
  'send_command_input',
  'run_shell_command',
  'powershell',
  'sh',
  'zsh',
]);

const SEARCH_TOOLS = new Set([
  'grep_search',
  'grep',
  'ripgrep',
  'rg',
  'search_web',
  'web_search',
  'find_by_name',
  'glob',
  'find_files',
  'codebase_search',
  'semantic_search',
  'search',
  'read_url_content',
  'fetch_url',
  'web_fetch',
]);

const CATEGORY_META = {
  thought: {
    label: 'Thought',
    activeVerb: 'Thinking',
    singular: 'thought',
    plural: 'thoughts',
    iconSvg:
      '<svg class="activity-cat-svg" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.2a4.3 4.3 0 0 0-2.6 7.7c.5.4.8 1 .8 1.6h3.6c0-.6.3-1.2.8-1.6A4.3 4.3 0 0 0 8 2.2Z"/><path d="M6.4 13.8h3.2"/></svg>',
  },
  read: {
    label: 'Read',
    activeVerb: 'Reading',
    singular: 'read',
    plural: 'reads',
    iconSvg:
      '<svg class="activity-cat-svg" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 2.5h5.5L13 6v7.5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z"/><path d="M9.5 2.5V6H13"/><path d="M5.5 9h5M5.5 11.5h3.5"/></svg>',
  },
  edit: {
    label: 'Edited',
    activeVerb: 'Editing',
    singular: 'edit',
    plural: 'edits',
    iconSvg:
      '<svg class="activity-cat-svg" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.3 2.7a1.5 1.5 0 0 1 2.1 2.1L6 12.2 3 13l.8-3 7.5-7.3Z"/><path d="M9.8 4.2 11.8 6.2"/></svg>',
  },
  command: {
    label: 'Command',
    activeVerb: 'Running',
    singular: 'command',
    plural: 'commands',
    iconSvg:
      '<svg class="activity-cat-svg" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="1.8" y="2.8" width="12.4" height="10.4" rx="2"/><path d="m4.8 6.2 2.2 1.8-2.2 1.8"/><path d="M8.5 10h2.8"/></svg>',
  },
  search: {
    label: 'Search',
    activeVerb: 'Searching',
    singular: 'search',
    plural: 'searches',
    iconSvg:
      '<svg class="activity-cat-svg" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="7.2" cy="7.2" r="4.5"/><path d="m10.7 10.7 3 3"/></svg>',
  },
  subagent: {
    label: 'Sub-Agent',
    activeVerb: 'Running',
    singular: 'sub-agent',
    plural: 'sub-agents',
    iconSvg:
      '<svg class="activity-cat-svg" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="5" cy="4.5" r="2"/><circle cx="11.5" cy="11.5" r="2"/><path d="M5 6.5v2.5a2.5 2.5 0 0 0 2.5 2.5H9.5"/></svg>',
  },
  inter_agent: {
    label: 'Peer',
    activeVerb: 'Asking',
    singular: 'peer exchange',
    plural: 'peer exchanges',
    iconSvg:
      '<svg class="activity-cat-svg" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.5 5.5h8.5"/><path d="m8.8 3.3 2.2 2.2-2.2 2.2"/><path d="M13.5 10.5H5"/><path d="m7.2 8.3-2.2 2.2 2.2 2.2"/></svg>',
  },
  approval: {
    label: 'Approval',
    activeVerb: 'Approval',
    singular: 'approval',
    plural: 'approvals',
    iconSvg:
      '<svg class="activity-cat-svg" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path d="m5.7 8.1 1.6 1.6 3.1-3.3"/></svg>',
  },
  status: {
    label: 'Status',
    activeVerb: 'Status',
    singular: 'update',
    plural: 'updates',
    iconSvg:
      '<svg class="activity-cat-svg" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><path d="M8 7.5v3.2"/><path d="M8 5.2h.01"/></svg>',
  },
  tool: {
    label: 'Tool',
    activeVerb: 'Running',
    singular: 'tool',
    plural: 'tools',
    iconSvg:
      '<svg class="activity-cat-svg" viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.8 2.4a3.4 3.4 0 0 0-4.3 4.3L2.6 10.6a1.4 1.4 0 1 0 2 2l3.9-3.9a3.4 3.4 0 0 0 4.3-4.3l-1.9 1.9-1.6-.4-.4-1.6 1.9-1.9Z"/></svg>',
  },
};

function defaultEscapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function defaultFormatDuration(ms) {
  const numeric = Number(ms || 0);
  if (!Number.isFinite(numeric) || numeric <= 0) return '';
  if (numeric < 1000) return '<1s';
  const sec = Math.max(1, Math.round(numeric / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m}m ${s}s` : `${m}m`;
}

function defaultFormatRelative() {
  return '';
}

function parseTimestamp(iso) {
  if (!iso) return NaN;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) ? ts : NaN;
}

function truncateText(text, max = 96) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(0, max - 1))}…`;
}

function normalizeCallId(msg) {
  const raw = msg?.metadata?.call_id ?? msg?.metadata?.callId ?? msg?.metadata?.tool_use_id ?? '';
  return String(raw || '').trim();
}

const TERMINAL_SUBAGENT_STATUSES = new Set(['completed', 'failed', 'cancelled', 'error']);
const INTER_AGENT_KINDS = new Set(['agent_note', 'agent_ask', 'agent_answer']);
const ERROR_STATUS_VALUES = new Set(['failed', 'error', 'crashed', 'timed_out', 'timeout']);
const ERROR_LEVEL_VALUES = new Set(['error', 'fatal', 'crash']);
const ERROR_STATUS_CONTENT_RE = /^(?:session\s+)?orphan|\b(?:crashed|fatal error|session failed)\b/i;

function toIdSet(ids) {
  const out = new Set();
  if (!ids) return out;
  if (ids instanceof Set || Array.isArray(ids)) {
    for (const id of ids) {
      const clean = String(id || '').trim();
      if (clean) out.add(clean);
    }
  }
  return out;
}

function normalizeTraceViewMode(viewMode) {
  return String(viewMode || '').trim().toLowerCase() === 'full' ? 'full' : 'clean';
}

function lookupProposal(proposalMap, proposalId) {
  const cleanId = String(proposalId || '').trim();
  if (!cleanId || !proposalMap) return null;
  if (typeof proposalMap.get === 'function') {
    return proposalMap.get(cleanId) || null;
  }
  if (typeof proposalMap === 'object' && Object.prototype.hasOwnProperty.call(proposalMap, cleanId)) {
    return proposalMap[cleanId] || null;
  }
  return null;
}

function sanitizeToken(val, fallback = 'default') {
  const clean = String(val || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '');
  return clean || fallback;
}

function formatShortModelLabel(modelId) {
  const raw = String(modelId || '').trim();
  if (!raw) return '';
  const idx = raw.lastIndexOf('/');
  return idx >= 0 && idx < raw.length - 1 ? raw.slice(idx + 1) : raw;
}

export function isToolActivityMessage(msg) {
  return Boolean(msg && (msg.kind === 'tool_call' || msg.kind === 'tool_result'));
}

export function isThoughtMessage(msg) {
  return Boolean(msg && msg.kind === 'thought');
}

export function isActivityMessage(msg) {
  return Boolean(isToolActivityMessage(msg) || isThoughtMessage(msg));
}

export function isInterAgentMessage(msg) {
  return Boolean(msg && INTER_AGENT_KINDS.has(String(msg.kind || '').trim()));
}

export function extractInterAgentInfo(msg) {
  const kind = String(msg?.kind || '').trim();
  const meta = msg?.metadata && typeof msg.metadata === 'object' ? msg.metadata : {};
  const nested = meta.inter_agent && typeof meta.inter_agent === 'object' ? meta.inter_agent : {};
  const sourceItemId = String(meta.source_item_id || nested.source_item_id || '').trim();
  const sourceProject = String(meta.source_project || nested.source_project || '').trim();
  const targetItemId = String(meta.target_item_id || nested.target_item_id || '').trim();
  const correlationId = String(meta.correlation_id || nested.correlation_id || '').trim();
  const rawHop = meta.hop_count ?? nested.hop_count;
  const parsedHop = rawHop !== undefined && rawHop !== null && rawHop !== '' ? Number(rawHop) : NaN;
  const hopCount = Number.isFinite(parsedHop) && parsedHop >= 0 ? Math.floor(parsedHop) : null;
  const visitedItems = Array.isArray(meta.visited_items)
    ? meta.visited_items.filter(Boolean)
    : Array.isArray(nested.visited_items)
      ? nested.visited_items.filter(Boolean)
      : [];

  let kindSlug = 'note';
  let kindLabel = 'Peer Note';
  if (kind === 'agent_ask') {
    kindSlug = 'ask';
    kindLabel = 'Peer Ask';
  } else if (kind === 'agent_answer') {
    kindSlug = 'answer';
    kindLabel = 'Peer Answer';
  }

  let peerItemId = sourceItemId || targetItemId;
  let direction = sourceItemId ? 'from' : 'to';
  if (kind === 'agent_answer') {
    peerItemId = sourceItemId || targetItemId;
    direction = 'to';
  }

  const content = String(msg?.content || '').trim();
  return {
    kind,
    kindSlug,
    kindLabel,
    sourceItemId,
    sourceProject,
    targetItemId,
    peerItemId,
    direction,
    hopCount,
    correlationId,
    visitedItems,
    preview: stripMarkdownPreview(content, 110),
  };
}

export function renderInterAgentProvenanceHtml(
  info,
  { escapeHtml = defaultEscapeHtml, compact = false } = {}
) {
  if (!info) return '';
  const parts = [];
  parts.push(
    `<span class="inter-agent-kind-pill is-${escapeHtml(info.kindSlug || 'note')}">${escapeHtml(info.kindLabel || 'Peer Note')}</span>`
  );
  if (info.peerItemId) {
    const dirSymbol = info.direction === 'to' ? '→' : '←';
    const dirWord = info.direction === 'to' ? 'Reply to' : 'From';
    const projSuffix = info.sourceProject ? ` (${info.sourceProject})` : '';
    const chipTitle = `${dirWord} ${info.peerItemId}${projSuffix}`;
    parts.push(
      `<button type="button" class="inter-agent-item-chip" data-open-item="${escapeHtml(info.peerItemId)}" title="${escapeHtml(chipTitle)}"><span class="inter-agent-dir" aria-hidden="true">${dirSymbol}</span>${escapeHtml(info.peerItemId)}</button>`
    );
  }
  if (Number.isFinite(info.hopCount) && info.hopCount > 0) {
    parts.push(
      `<span class="inter-agent-hop-pill" title="Inter-agent hop depth ${escapeHtml(String(info.hopCount))}">hop ${escapeHtml(String(info.hopCount))}</span>`
    );
  }
  return `<span class="inter-agent-provenance${compact ? ' is-compact' : ''}">${parts.join('')}</span>`;
}

export function renderInterAgentMessageCardHtml(
  msg,
  {
    escapeHtml = defaultEscapeHtml,
    formatRelative = defaultFormatRelative,
    renderMarkdown = null,
    headerStatsHtml = '',
    tooltipText = '',
  } = {}
) {
  const info = extractInterAgentInfo(msg);
  const provenanceHtml = renderInterAgentProvenanceHtml(info, { escapeHtml, compact: false });
  const senderLabel = String(msg?.sender_name || msg?.sender_type || 'agent');
  const content = String(msg?.content || '');
  const bodyHtml =
    typeof renderMarkdown === 'function' ? renderMarkdown(content) : escapeHtml(content);
  const relTime = formatRelative(msg?.created_at);

  return `
    <div class="chat-msg sender-agent is-inter-agent is-inter-agent-${escapeHtml(info.kindSlug)}" data-inter-agent-kind="${escapeHtml(info.kind)}">
      <div class="chat-msg-header">
        <div class="chat-msg-header-left">
          <span class="chat-sender">${escapeHtml(senderLabel)}</span>
          ${provenanceHtml}
        </div>
        <div class="chat-msg-header-right">
          ${headerStatsHtml || ''}
          <span class="chat-msg-time"${tooltipText ? ` title="${escapeHtml(tooltipText)}"` : ''}>${escapeHtml(relTime)}</span>
        </div>
      </div>
      <div class="chat-msg-body md-preview">${bodyHtml}</div>
    </div>
  `;
}

export function isErrorStatusChangeMessage(msg) {
  if (!msg || msg.kind !== 'status_change') return false;
  const meta = msg.metadata && typeof msg.metadata === 'object' ? msg.metadata : {};
  if (
    meta.is_error ||
    meta.isError ||
    meta.orphan_reconciled ||
    meta.orphanReconciled ||
    meta.orphaned ||
    meta.crashed
  ) {
    return true;
  }
  const status = String(meta.status || '').trim().toLowerCase();
  if (ERROR_STATUS_VALUES.has(status)) return true;
  const level = String(meta.level || meta.severity || '').trim().toLowerCase();
  if (ERROR_LEVEL_VALUES.has(level)) return true;
  if (!meta.direct_dispatch && !meta.proposal_id) {
    const content = String(msg.content || '').trim();
    if (content && ERROR_STATUS_CONTENT_RE.test(content)) return true;
  }
  return false;
}

function isFoldableTraceMessage(
  msg,
  { viewMode = 'clean', proposalMap = null, activeDispatchedSet = null } = {}
) {
  if (!msg) return false;
  if (msg.sender_type === 'user') return false;
  if (msg.kind === 'quota_alert') return false;
  if (isActivityMessage(msg)) return true;
  if (viewMode === 'full') return false;

  const dispatchedSet = activeDispatchedSet instanceof Set ? activeDispatchedSet : new Set();

  if (msg.kind === 'subagent_event') {
    return true;
  }

  if (isInterAgentMessage(msg)) {
    return true;
  }

  if (msg.kind === 'status_change') {
    const meta = msg.metadata && typeof msg.metadata === 'object' ? msg.metadata : {};
    if (meta.direct_dispatch) {
      const dispatchedId = String(meta.resolution?.dispatched_session_id || '').trim();
      if (dispatchedId && dispatchedSet.has(dispatchedId)) {
        return false;
      }
    }
    if (isErrorStatusChangeMessage(msg)) {
      return false;
    }
    return true;
  }

  if (msg.kind === 'approval_request') {
    const propId = msg.metadata?.proposal_id;
    const prop = lookupProposal(proposalMap, propId);
    const effectiveProp = normalizeEffectiveProposal(prop, msg);
    if (String(effectiveProp.status || 'pending').trim().toLowerCase() === 'pending') {
      return false;
    }
    const resolution = effectiveProp.payload?.resolution || msg.metadata?.resolution || null;
    const dispatchedId = String(resolution?.dispatched_session_id || '').trim();
    if (dispatchedId && dispatchedSet.has(dispatchedId)) {
      return false;
    }
    return true;
  }

  return false;
}

function collectMessageSessionIds(msg, targetSet) {
  if (!msg || !targetSet) return;
  const sid = msg.session_id ? String(msg.session_id).trim() : '';
  const parentSid = msg.metadata?.parent_session_id ? String(msg.metadata.parent_session_id).trim() : '';
  if (sid) targetSet.add(sid);
  if (parentSid) targetSet.add(parentSid);
}

export function extractThoughtPreview(text, max = 96, { preferLatest = false } = {}) {
  const lines = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/^\s*(?:[#>*+-]|\d+\.)+\s*/, '').trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  const chosen = preferLatest ? lines[lines.length - 1] : lines[0];
  return truncateText(chosen, max);
}

export function extractLiveThoughtExcerpt(text, { maxLines = 3, maxChars = 260 } = {}) {
  const lines = String(text ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return '';
  const tail = lines.slice(-maxLines).join('\n');
  if (tail.length <= maxChars) return tail;
  return `…${tail.slice(-(maxChars - 1))}`;
}

/* ---------------- Expanded State Store ---------------- */

export function createActivityExpandState() {
  return {
    groups: new Set(),
    steps: new Set(),
  };
}

export function resetActivityExpandState(expandState) {
  if (!expandState) return;
  expandState.groups?.clear?.();
  expandState.steps?.clear?.();
}

export function isActivityGroupExpanded(expandState, groupId) {
  return Boolean(expandState?.groups?.has?.(String(groupId || '')));
}

export function setActivityGroupExpanded(expandState, groupId, expanded) {
  if (!expandState?.groups || !groupId) return;
  const key = String(groupId);
  if (expanded) expandState.groups.add(key);
  else expandState.groups.delete(key);
}

export function isActivityStepExpanded(expandState, stepId) {
  return Boolean(expandState?.steps?.has?.(String(stepId || '')));
}

export function setActivityStepExpanded(expandState, stepId, expanded) {
  if (!expandState?.steps || !stepId) return;
  const key = String(stepId);
  if (expanded) expandState.steps.add(key);
  else expandState.steps.delete(key);
}

/* ---------------- Tool Classification & Field Extraction ---------------- */

function stripToolNamespace(toolName = '') {
  const rawName = String(toolName || '').trim().toLowerCase();
  if (rawName.includes(':')) return rawName.slice(rawName.lastIndexOf(':') + 1);
  if (rawName.includes('__')) return rawName.slice(rawName.lastIndexOf('__') + 2);
  return rawName;
}

function isWriteToolName(toolName = '') {
  return /^(write|create)/i.test(stripToolNamespace(toolName));
}

export function classifyToolCategory(toolName = '', metadata = {}) {
  const shortName = stripToolNamespace(toolName || metadata?.tool || '');

  if (READ_TOOLS.has(shortName)) return 'read';
  if (EDIT_TOOLS.has(shortName)) return 'edit';
  if (COMMAND_TOOLS.has(shortName)) return 'command';
  if (SEARCH_TOOLS.has(shortName)) return 'search';

  const metaKind = String(metadata?.kind || '').trim().toLowerCase();
  if (metaKind === 'read') return 'read';
  if (metaKind === 'edit' || metaKind === 'write' || metaKind === 'delete') return 'edit';
  if (metaKind === 'execute' || metaKind === 'command' || metaKind === 'shell') return 'command';
  if (metaKind === 'search' || metaKind === 'fetch') return 'search';

  const input = metadata?.input && typeof metadata.input === 'object' ? metadata.input : {};
  if (input.CommandLine || input.command || input.cmd) return 'command';
  if (
    input.Target !== undefined ||
    input.Replacement !== undefined ||
    Array.isArray(input.Edits) ||
    input.old_string !== undefined ||
    input.new_string !== undefined ||
    input.TargetContent !== undefined ||
    input.ReplacementContent !== undefined ||
    input.diff !== undefined ||
    input.patch !== undefined
  ) {
    return 'edit';
  }
  if (input.Query || input.query || input.Pattern || input.pattern) return 'search';

  if (/(edit|write|replace|patch|create_file|delete_file)/.test(shortName)) return 'edit';
  if (/(read|view|list_dir|outline)/.test(shortName)) return 'read';
  if (/(command|shell|bash|exec|terminal)/.test(shortName)) return 'command';
  if (/(search|grep|find|glob|fetch|web)/.test(shortName)) return 'search';

  return 'tool';
}

function extractBacktickToken(text) {
  const m = String(text || '').match(/`([^`\n]+)`/);
  return m ? m[1].trim() : '';
}

export function extractFilePath(input = {}, content = '') {
  if (input && typeof input === 'object') {
    const candidate =
      input.Path ||
      input.TargetFile ||
      input.AbsolutePath ||
      input.path ||
      input.file_path ||
      input.filePath ||
      input.filename ||
      input.file ||
      input.SearchPath ||
      input.DirectoryPath ||
      input.directory ||
      '';
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }
  const fromContent = extractBacktickToken(content);
  if (fromContent && (fromContent.includes('/') || fromContent.includes('\\') || /\.[a-z0-9]{1,8}$/i.test(fromContent))) {
    return fromContent;
  }
  return '';
}

export function shortenDisplayPath(rawPath) {
  const cleaned = String(rawPath || '').trim();
  if (!cleaned) return '';
  if (cleaned.length <= 44) return cleaned;
  const parts = cleaned.split('/').filter(Boolean);
  if (parts.length <= 3) return cleaned;
  return `…/${parts.slice(-3).join('/')}`;
}

export function extractLineRange(input = {}) {
  if (!input || typeof input !== 'object') return '';
  const startRaw =
    input.StartLine ?? input.start_line ?? input.startLine ?? input.Line ?? input.line ?? input.offset;
  const endRaw = input.EndLine ?? input.end_line ?? input.endLine;
  const limitRaw = input.limit;

  const startNum = Number(startRaw);
  const endNum = Number(endRaw);
  const limitNum = Number(limitRaw);

  const hasStart = startRaw !== undefined && startRaw !== '' && Number.isFinite(startNum) && startNum > 0;
  const hasEnd = endRaw !== undefined && endRaw !== '' && Number.isFinite(endNum) && endNum > 0;

  if (hasStart && hasEnd) {
    return startNum === endNum ? `L${startNum}` : `L${startNum}-L${endNum}`;
  }
  if (hasStart && limitRaw !== undefined && Number.isFinite(limitNum) && limitNum > 0) {
    return `L${startNum}-L${startNum + limitNum - 1}`;
  }
  if (hasStart) return `L${startNum}+`;
  if (hasEnd) return `L1-L${endNum}`;
  return '';
}

export function extractCommandInfo(input = {}, content = '') {
  let command = '';
  let summary = '';
  let cwd = '';
  if (input && typeof input === 'object') {
    const rawCmd = input.CommandLine ?? input.command ?? input.cmd ?? input.script ?? '';
    if (typeof rawCmd === 'string') command = rawCmd.trim();
    const rawSummary = input.toolSummary ?? input.description ?? input.Description ?? '';
    if (typeof rawSummary === 'string') summary = rawSummary.trim();
    const rawCwd = input.Cwd ?? input.cwd ?? input.workdir ?? '';
    if (typeof rawCwd === 'string') cwd = rawCwd.trim();
  }
  if (!command) {
    const fromBacktick = extractBacktickToken(content);
    if (fromBacktick) command = fromBacktick;
  }
  return { command, summary, cwd };
}

function extractSearchInfo(input = {}, content = '') {
  let query = '';
  let scopePath = '';
  if (input && typeof input === 'object') {
    const rawQuery =
      input.Query ?? input.query ?? input.Pattern ?? input.pattern ?? input.regex ?? input.Url ?? input.url ?? '';
    if (typeof rawQuery === 'string') query = rawQuery.trim();
    const rawPath =
      input.SearchPath ?? input.Path ?? input.path ?? input.DirectoryPath ?? input.directory ?? '';
    if (typeof rawPath === 'string') scopePath = rawPath.trim();
  }
  if (!query) {
    const quoted = String(content || '').match(/"([^"\n]+)"/);
    if (quoted) query = quoted[1].trim();
  }
  return { query, scopePath };
}

/* ---------------- Inline +/- Diff Engine ---------------- */

const MAX_LCS_CELLS = 25_000;
const DEFAULT_MAX_DIFF_LINES = 160;
const DIFF_CONTEXT_LINES = 2;

function splitLines(text) {
  const s = String(text ?? '');
  if (!s) return [];
  return s.replace(/\r\n/g, '\n').split('\n');
}

export function buildLineDiff(beforeText, afterText, { maxLines = DEFAULT_MAX_DIFF_LINES } = {}) {
  const a = splitLines(beforeText);
  const b = splitLines(afterText);

  if (a.length === 0 && b.length === 0) {
    return { lines: [], addedCount: 0, removedCount: 0, truncatedCount: 0 };
  }

  let ops = [];
  if (a.length === 0) {
    ops = b.map((text) => ({ type: 'add', text }));
  } else if (b.length === 0) {
    ops = a.map((text) => ({ type: 'del', text }));
  } else if (a.length * b.length <= MAX_LCS_CELLS) {
    const m = a.length;
    const n = b.length;
    const dp = new Uint16Array((m + 1) * (n + 1));
    const width = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      const rowOffset = i * width;
      const nextRowOffset = (i + 1) * width;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (a[i] === b[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (a[i] === b[j]) {
        ops.push({ type: 'ctx', text: a[i] });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
        ops.push({ type: 'del', text: a[i] });
        i += 1;
      } else {
        ops.push({ type: 'add', text: b[j] });
        j += 1;
      }
    }
    while (i < m) {
      ops.push({ type: 'del', text: a[i] });
      i += 1;
    }
    while (j < n) {
      ops.push({ type: 'add', text: b[j] });
      j += 1;
    }
  } else {
    // Fast O(N) common prefix/suffix fallback for large edits
    let prefix = 0;
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
      prefix += 1;
    }
    let suffix = 0;
    while (
      suffix < a.length - prefix &&
      suffix < b.length - prefix &&
      a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
    ) {
      suffix += 1;
    }
    const ctxStart = Math.max(0, prefix - DIFF_CONTEXT_LINES);
    for (let i = ctxStart; i < prefix; i += 1) ops.push({ type: 'ctx', text: a[i] });
    for (let i = prefix; i < a.length - suffix; i += 1) ops.push({ type: 'del', text: a[i] });
    for (let i = prefix; i < b.length - suffix; i += 1) ops.push({ type: 'add', text: b[i] });
    const ctxEnd = Math.min(suffix, DIFF_CONTEXT_LINES);
    for (let i = 0; i < ctxEnd; i += 1) ops.push({ type: 'ctx', text: a[a.length - suffix + i] });
  }

  let addedCount = 0;
  let removedCount = 0;
  for (const op of ops) {
    if (op.type === 'add') addedCount += 1;
    else if (op.type === 'del') removedCount += 1;
  }

  // Filter long unchanged spans down to DIFF_CONTEXT_LINES around actual changes
  const keep = new Uint8Array(ops.length);
  for (let i = 0; i < ops.length; i += 1) {
    if (ops[i].type !== 'ctx') {
      const lo = Math.max(0, i - DIFF_CONTEXT_LINES);
      const hi = Math.min(ops.length - 1, i + DIFF_CONTEXT_LINES);
      for (let k = lo; k <= hi; k += 1) keep[k] = 1;
    }
  }

  const trimmed = [];
  let inGap = false;
  for (let i = 0; i < ops.length; i += 1) {
    if (keep[i]) {
      if (inGap && trimmed.length > 0) {
        trimmed.push({ type: 'hunk', text: '@@ … @@' });
      }
      inGap = false;
      trimmed.push(ops[i]);
    } else if (trimmed.length > 0) {
      inGap = true;
    }
  }

  const safeMax = Math.max(0, Number.isFinite(Number(maxLines)) ? Number(maxLines) : DEFAULT_MAX_DIFF_LINES);
  const visible = trimmed.length > safeMax ? trimmed.slice(0, safeMax) : trimmed;
  const truncatedCount = Math.max(0, trimmed.length - visible.length);
  return { lines: visible, addedCount, removedCount, truncatedCount };
}

export function parseUnifiedDiff(diffText, { maxLines = DEFAULT_MAX_DIFF_LINES } = {}) {
  const rawLines = splitLines(diffText);
  const parsed = [];
  let addedCount = 0;
  let removedCount = 0;

  for (const line of rawLines) {
    if (/^(?:\+\+\+|---)(?:\s|$)/.test(line) || line.startsWith('diff --git ')) {
      parsed.push({ type: 'meta', text: line });
    } else if (line.startsWith('@@')) {
      parsed.push({ type: 'hunk', text: line });
    } else if (line.startsWith('+')) {
      addedCount += 1;
      parsed.push({ type: 'add', text: line.slice(1) });
    } else if (line.startsWith('-')) {
      removedCount += 1;
      parsed.push({ type: 'del', text: line.slice(1) });
    } else if (line.startsWith(' ')) {
      parsed.push({ type: 'ctx', text: line.slice(1) });
    } else {
      parsed.push({ type: 'ctx', text: line });
    }
  }

  const visible = parsed.length > maxLines ? parsed.slice(0, maxLines) : parsed;
  const truncatedCount = Math.max(0, parsed.length - visible.length);
  return { lines: visible, addedCount, removedCount, truncatedCount };
}

function looksLikeUnifiedDiff(text) {
  const s = String(text || '');
  if (!s) return false;
  return /^(diff --git |---\s+.+\n\+\+\+\s+.+|@@\s+-\d+)/m.test(s);
}

export function extractStepDiff(toolName, input = {}, resultContent = '') {
  const safeInput = input && typeof input === 'object' ? input : {};
  const lowerTool = String(toolName || '').trim().toLowerCase();

  // 1. Explicit unified diff / patch payload
  const rawPatch = safeInput.diff ?? safeInput.patch ?? safeInput.Patch ?? safeInput.unified_diff;
  if (typeof rawPatch === 'string' && rawPatch.trim()) {
    return parseUnifiedDiff(rawPatch);
  }

  // 2. Single Target / Replacement (edit_file, replace_file_content, Claude Edit, etc.)
  const beforeSingle =
    safeInput.Target ??
    safeInput.TargetContent ??
    safeInput.old_string ??
    safeInput.oldText ??
    safeInput.old_str;
  const afterSingle =
    safeInput.Replacement ??
    safeInput.ReplacementContent ??
    safeInput.new_string ??
    safeInput.newText ??
    safeInput.new_str;
  if (beforeSingle !== undefined || afterSingle !== undefined) {
    return buildLineDiff(beforeSingle ?? '', afterSingle ?? '');
  }

  // 3. Multi-edit arrays: `Edits: [{ Target, Replacement }]` or `ReplacementChunks`
  const editList = Array.isArray(safeInput.Edits)
    ? safeInput.Edits
    : Array.isArray(safeInput.ReplacementChunks)
      ? safeInput.ReplacementChunks
      : Array.isArray(safeInput.edits)
        ? safeInput.edits
        : null;

  if (editList && editList.length > 0) {
    const combinedLines = [];
    let addedCount = 0;
    let removedCount = 0;
    let truncatedCount = 0;
    let remainingBudget = DEFAULT_MAX_DIFF_LINES;

    editList.forEach((chunk, idx) => {
      if (!chunk || typeof chunk !== 'object') return;
      const before = chunk.Target ?? chunk.TargetContent ?? chunk.old_string ?? chunk.oldText ?? '';
      const after = chunk.Replacement ?? chunk.ReplacementContent ?? chunk.new_string ?? chunk.newText ?? '';
      const diff = buildLineDiff(before, after, { maxLines: remainingBudget });
      addedCount += diff.addedCount;
      removedCount += diff.removedCount;
      truncatedCount += diff.truncatedCount;
      if (diff.lines.length > 0 && remainingBudget > 0) {
        const rangeHint =
          chunk.StartLine && chunk.EndLine
            ? `@@ L${chunk.StartLine}-L${chunk.EndLine} @@`
            : editList.length > 1
              ? `@@ Edit ${idx + 1} @@`
              : '';
        if (rangeHint) {
          combinedLines.push({ type: 'hunk', text: rangeHint });
        }
        const slice = diff.lines.slice(0, remainingBudget);
        combinedLines.push(...slice);
        if (diff.lines.length > slice.length) {
          truncatedCount += diff.lines.length - slice.length;
        }
        remainingBudget = Math.max(0, remainingBudget - slice.length);
      }
    });

    if (combinedLines.length > 0 || addedCount > 0 || removedCount > 0) {
      return { lines: combinedLines, addedCount, removedCount, truncatedCount };
    }
  }

  // 4. write_file / write_to_file / create_file full content -> all added lines
  const writeContent = safeInput.Content ?? safeInput.content ?? safeInput.CodeContent;
  if (
    typeof writeContent === 'string' &&
    writeContent.length > 0 &&
    (EDIT_TOOLS.has(lowerTool) || lowerTool.includes('write') || lowerTool.includes('create'))
  ) {
    return buildLineDiff('', writeContent, { maxLines: 120 });
  }

  // 5. Result content itself is a unified diff
  if (looksLikeUnifiedDiff(resultContent)) {
    return parseUnifiedDiff(resultContent);
  }

  return null;
}

/* ---------------- Pairing & Grouping ---------------- */

function deriveGroupId(firstMsg, startIndex) {
  if (firstMsg?.id !== undefined && firstMsg?.id !== null && String(firstMsg.id) !== '') {
    return `grp:id:${firstMsg.id}`;
  }
  const thoughtId = String(firstMsg?.metadata?.thought_id || firstMsg?.metadata?.thoughtId || '').trim();
  if (thoughtId) return `grp:thought:${thoughtId}`;
  const callId = normalizeCallId(firstMsg);
  if (callId) return `grp:call:${callId}`;
  return `grp:idx:${startIndex}`;
}

function deriveThoughtStepId(thoughtMsg, groupId, stepIndex, liveThought = null) {
  if (thoughtMsg?.id !== undefined && thoughtMsg?.id !== null && String(thoughtMsg.id) !== '') {
    return `step:thought:id:${thoughtMsg.id}`;
  }
  const thoughtId = String(
    liveThought?.thoughtId || thoughtMsg?.metadata?.thought_id || thoughtMsg?.metadata?.thoughtId || ''
  ).trim();
  if (liveThought) {
    return thoughtId ? `step:thought:live:${groupId}:${thoughtId}` : `step:thought:live:${groupId}`;
  }
  if (thoughtId) return `step:thought:${groupId}:${thoughtId}`;
  return `step:thought:idx:${groupId}:${stepIndex}`;
}

function buildThoughtStep({ thoughtMsg = null, liveThought = null, groupId, stepIndex }) {
  const isLiveThought = Boolean(liveThought && !thoughtMsg);
  const meta = thoughtMsg?.metadata && typeof thoughtMsg.metadata === 'object' ? thoughtMsg.metadata : {};
  const content = String(isLiveThought ? liveThought.text || '' : thoughtMsg?.content || '').trim();
  const explicitDuration = Number(meta.duration_ms ?? meta.durationMs ?? 0);
  const liveStartedMs = Number(liveThought?.startedAt || 0);
  const durationMs = isLiveThought
    ? liveStartedMs > 0
      ? Math.max(0, Date.now() - liveStartedMs)
      : 0
    : Number.isFinite(explicitDuration) && explicitDuration > 0
      ? explicitDuration
      : 0;
  const preview = extractThoughtPreview(content, 88, { preferLatest: isLiveThought });
  const excerpt = isLiveThought ? extractLiveThoughtExcerpt(content) : '';
  const startedAt =
    thoughtMsg?.created_at || (liveStartedMs > 0 ? new Date(liveStartedMs).toISOString() : '');

  return {
    id: deriveThoughtStepId(thoughtMsg, groupId, stepIndex, liveThought),
    callId: String(liveThought?.thoughtId || meta.thought_id || meta.thoughtId || ''),
    toolName: 'thinking',
    category: 'thought',
    callMessage: thoughtMsg || null,
    resultMessage: null,
    extraResults: [],
    input: {},
    output: content,
    isError: false,
    isOrphanResult: false,
    hasResult: !isLiveThought,
    isThought: true,
    isLiveThought,
    status: isLiveThought ? 'running' : 'done',
    startedAt,
    endedAt: thoughtMsg?.created_at || '',
    durationMs,
    filePath: '',
    displayPath: '',
    lineRange: '',
    commandInfo: null,
    searchInfo: null,
    diff: null,
    thoughtPreview: preview,
    thoughtExcerpt: excerpt,
    summary: preview
      ? isLiveThought
        ? `Thinking: ${preview}`
        : `Thought: ${preview}`
      : isLiveThought
        ? 'Thinking…'
        : 'Thought',
  };
}

function deriveStepId(callMsg, resultMsg, groupId, stepIndex) {
  if (callMsg?.id !== undefined && callMsg?.id !== null && String(callMsg.id) !== '') {
    return `step:id:${callMsg.id}`;
  }
  const callId = normalizeCallId(callMsg) || normalizeCallId(resultMsg);
  if (callId) return `step:call:${groupId}:${callId}`;
  if (resultMsg?.id !== undefined && resultMsg?.id !== null && String(resultMsg.id) !== '') {
    return `step:res:${resultMsg.id}`;
  }
  return `step:idx:${groupId}:${stepIndex}`;
}

function buildStepFromMessages({ callMsg, resultMsg, extraResults = [], groupId, stepIndex }) {
  const callMeta = callMsg?.metadata && typeof callMsg.metadata === 'object' ? callMsg.metadata : {};
  const resultMeta = resultMsg?.metadata && typeof resultMsg.metadata === 'object' ? resultMsg.metadata : {};
  const input = callMeta.input && typeof callMeta.input === 'object' ? callMeta.input : {};
  const toolName = String(callMeta.tool || callMsg?.sender_name || resultMsg?.sender_name || 'tool').trim();
  const callId = normalizeCallId(callMsg) || normalizeCallId(resultMsg);

  const isOrphanResult = !callMsg && Boolean(resultMsg);
  const category = isOrphanResult ? 'tool' : classifyToolCategory(toolName, callMeta);

  const resultParts = [];
  if (resultMsg?.content) resultParts.push(String(resultMsg.content));
  for (const extra of extraResults) {
    if (extra?.content) resultParts.push(String(extra.content));
  }
  const output = resultParts.join('\n').trim();

  const isError = Boolean(
    resultMeta.is_error ||
      extraResults.some((r) => Boolean(r?.metadata?.is_error)) ||
      (resultMsg?.sender_name && String(resultMsg.sender_name).toLowerCase() === 'tool error')
  );

  const callTs = parseTimestamp(callMsg?.created_at);
  const lastResultMsg = extraResults.length ? extraResults[extraResults.length - 1] : resultMsg;
  const resultTs = parseTimestamp(lastResultMsg?.created_at);
  const explicitDuration = Number(
    resultMeta.duration_ms ??
      resultMeta.durationMs ??
      lastResultMsg?.metadata?.duration_ms ??
      lastResultMsg?.metadata?.durationMs ??
      0
  );
  const tsDurationMs =
    Number.isFinite(callTs) && Number.isFinite(resultTs) && resultTs >= callTs ? resultTs - callTs : 0;
  const durationMs =
    Number.isFinite(explicitDuration) && explicitDuration > 0 ? explicitDuration : tsDurationMs;

  const filePath = extractFilePath(input, callMsg?.content || '');
  const displayPath = shortenDisplayPath(filePath);
  const lineRange = extractLineRange(input);
  const commandInfo = category === 'command' ? extractCommandInfo(input, callMsg?.content || '') : null;
  const searchInfo = category === 'search' ? extractSearchInfo(input, callMsg?.content || '') : null;
  const diff = category === 'edit' ? extractStepDiff(toolName, input, output) : null;

  const summary = buildStepSummaryText({
    category,
    toolName,
    filePath,
    displayPath,
    lineRange,
    commandInfo,
    searchInfo,
    callContent: callMsg?.content || '',
    isOrphanResult,
    isError,
  });

  return {
    id: deriveStepId(callMsg, resultMsg, groupId, stepIndex),
    callId,
    toolName,
    category,
    callMessage: callMsg || null,
    resultMessage: resultMsg || null,
    extraResults,
    input,
    output,
    isError,
    isOrphanResult,
    hasResult: Boolean(resultMsg),
    status: isError ? 'error' : 'done',
    startedAt: callMsg?.created_at || resultMsg?.created_at || '',
    endedAt: lastResultMsg?.created_at || callMsg?.created_at || '',
    durationMs,
    filePath,
    displayPath,
    lineRange,
    commandInfo,
    searchInfo,
    diff,
    summary,
  };
}

function buildStepSummaryText({
  category,
  toolName,
  displayPath,
  lineRange,
  commandInfo,
  searchInfo,
  callContent,
  isOrphanResult,
  isError,
}) {
  if (isOrphanResult) {
    return isError ? 'Tool error output' : 'Tool output';
  }
  if (category === 'read') {
    if (displayPath) return lineRange ? `Read ${displayPath} (${lineRange})` : `Read ${displayPath}`;
    return `Read (${toolName})`;
  }
  if (category === 'edit') {
    const verb = isWriteToolName(toolName) ? 'Wrote' : 'Edited';
    if (displayPath) return `${verb} ${displayPath}`;
    return `${verb} (${toolName})`;
  }
  if (category === 'command') {
    if (commandInfo?.summary) return truncateText(commandInfo.summary, 84);
    if (commandInfo?.command) return truncateText(commandInfo.command, 84);
    return `Command (${toolName})`;
  }
  if (category === 'search') {
    if (searchInfo?.query) return `Search "${truncateText(searchInfo.query, 68)}"`;
    if (searchInfo?.scopePath) return `Search ${shortenDisplayPath(searchInfo.scopePath)}`;
    return `Search (${toolName})`;
  }
  const stripped = String(callContent || '').trim();
  if (stripped && stripped !== toolName) {
    return truncateText(stripped, 88);
  }
  return toolName;
}

function deriveSubagentStepId(msg, groupId, stepIndex) {
  if (msg?.id !== undefined && msg?.id !== null && String(msg.id) !== '') {
    return `step:subagent:id:${msg.id}`;
  }
  const key = String(msg?.metadata?.subagent_key || '').trim();
  if (key) return `step:subagent:key:${groupId}:${key}:${stepIndex}`;
  return `step:subagent:idx:${groupId}:${stepIndex}`;
}

function buildSubagentEventStep({ msg, groupId, stepIndex, activeSet, isSupersededRunning = false }) {
  const meta = msg?.metadata && typeof msg.metadata === 'object' ? msg.metadata : {};
  const role = String(msg?.sender_name || meta.role || 'Sub-Agent').trim() || 'Sub-Agent';
  const subStatus = String(meta.status || '').trim().toLowerCase();
  const sid = msg?.session_id ? String(msg.session_id).trim() : '';
  const isRunning =
    subStatus === 'running' && Boolean(sid && activeSet?.has?.(sid)) && !isSupersededRunning;
  const isError = subStatus === 'failed' || subStatus === 'error' || Boolean(meta.is_error);
  const status = isRunning ? 'running' : isError ? 'error' : 'done';
  const harness = String(meta.harness || '').trim();
  const model = String(meta.model || '').trim();
  const content = String(msg?.content || '').trim();
  const preview = stripMarkdownPreview(content, 110);
  const explicitDuration = Number(meta.duration_ms ?? meta.durationMs ?? 0);
  const durationMs = Number.isFinite(explicitDuration) && explicitDuration > 0 ? explicitDuration : 0;

  return {
    id: deriveSubagentStepId(msg, groupId, stepIndex),
    callId: '',
    toolName: role,
    category: 'subagent',
    callMessage: msg || null,
    resultMessage: null,
    extraResults: [],
    input: {},
    output: content,
    isError,
    isOrphanResult: false,
    hasResult: true,
    status,
    startedAt: msg?.created_at || '',
    endedAt: msg?.created_at || '',
    durationMs,
    filePath: '',
    displayPath: '',
    lineRange: '',
    commandInfo: null,
    searchInfo: null,
    diff: null,
    subagentInfo: {
      role,
      subStatus,
      harness,
      model,
      parentSessionId: String(meta.parent_session_id || '').trim(),
      subagentKey: String(meta.subagent_key || '').trim(),
      preview,
    },
    summary: preview ? `${role}: ${truncateText(preview, 84)}` : role,
  };
}

function deriveInterAgentStepId(msg, groupId, stepIndex) {
  if (msg?.id !== undefined && msg?.id !== null && String(msg.id) !== '') {
    return `step:inter_agent:id:${msg.id}`;
  }
  return `step:inter_agent:idx:${groupId}:${stepIndex}`;
}

function buildInterAgentStep({ msg, groupId, stepIndex, activeSet, isAnsweredAsk = false }) {
  const info = extractInterAgentInfo(msg);
  const sid = msg?.session_id ? String(msg.session_id).trim() : '';
  const isRunning =
    info.kind === 'agent_ask' && Boolean(sid && activeSet?.has?.(sid)) && !isAnsweredAsk;
  const content = String(msg?.content || '').trim();
  const explicitDuration = Number(msg?.metadata?.duration_ms ?? msg?.metadata?.durationMs ?? 0);
  const durationMs = Number.isFinite(explicitDuration) && explicitDuration > 0 ? explicitDuration : 0;
  const peerSuffix = info.peerItemId
    ? ` (${info.direction === 'to' ? 'to' : 'from'} ${info.peerItemId})`
    : '';

  return {
    id: deriveInterAgentStepId(msg, groupId, stepIndex),
    callId: '',
    toolName: info.kind || 'inter_agent',
    category: 'inter_agent',
    callMessage: msg || null,
    resultMessage: null,
    extraResults: [],
    input: {},
    output: content,
    isError: false,
    isOrphanResult: false,
    hasResult: true,
    status: isRunning ? 'running' : 'done',
    startedAt: msg?.created_at || '',
    endedAt: msg?.created_at || '',
    durationMs,
    filePath: '',
    displayPath: '',
    lineRange: '',
    commandInfo: null,
    searchInfo: null,
    diff: null,
    interAgentInfo: info,
    summary: info.preview
      ? `${info.kindLabel}${peerSuffix}: ${truncateText(info.preview, 72)}`
      : `${info.kindLabel}${peerSuffix}`,
  };
}

function deriveStatusStepId(msg, groupId, stepIndex) {
  if (msg?.id !== undefined && msg?.id !== null && String(msg.id) !== '') {
    return `step:status:id:${msg.id}`;
  }
  return `step:status:idx:${groupId}:${stepIndex}`;
}

function buildStatusChangeStep({ msg, groupId, stepIndex }) {
  const meta = msg?.metadata && typeof msg.metadata === 'object' ? msg.metadata : {};
  const content = String(msg?.content || '').trim();
  const preview = stripMarkdownPreview(content, 110);
  const isError = isErrorStatusChangeMessage(msg);
  const senderName = String(msg?.sender_name || 'Handoff').trim() || 'Handoff';
  const resolution = meta.resolution && typeof meta.resolution === 'object' ? meta.resolution : null;
  const targetItemId = String(resolution?.target_item_id || resolution?.created_item_id || '').trim();

  return {
    id: deriveStatusStepId(msg, groupId, stepIndex),
    callId: '',
    toolName: 'status_change',
    category: 'status',
    callMessage: msg || null,
    resultMessage: null,
    extraResults: [],
    input: {},
    output: content,
    isError,
    isOrphanResult: false,
    hasResult: true,
    status: isError ? 'error' : 'done',
    startedAt: msg?.created_at || '',
    endedAt: msg?.created_at || '',
    durationMs: 0,
    filePath: '',
    displayPath: '',
    lineRange: '',
    commandInfo: null,
    searchInfo: null,
    diff: null,
    statusInfo: {
      senderName,
      preview,
      statusLabel: String(meta.status || meta.decision || '').trim(),
      directDispatch: Boolean(meta.direct_dispatch),
      targetItemId,
    },
    summary: preview || 'Status update',
  };
}

function deriveApprovalStepId(msg, groupId, stepIndex) {
  if (msg?.id !== undefined && msg?.id !== null && String(msg.id) !== '') {
    return `step:approval:id:${msg.id}`;
  }
  const propId = String(msg?.metadata?.proposal_id || '').trim();
  if (propId) return `step:approval:prop:${propId}`;
  return `step:approval:idx:${groupId}:${stepIndex}`;
}

function buildResolvedApprovalStep({ msg, proposalMap = null, groupId, stepIndex }) {
  const propId = String(msg?.metadata?.proposal_id || '').trim();
  const prop = lookupProposal(proposalMap, propId);
  const effectiveProp = normalizeEffectiveProposal(prop, msg);
  const modeMeta = getApprovalModeMeta(effectiveProp);
  const statusLabel = formatProposalStatusLabel(prop || effectiveProp, msg);
  const statusClass = getProposalCardStatusClass(prop || effectiveProp, msg);
  const resolution = effectiveProp.payload?.resolution || msg?.metadata?.resolution || null;
  let openItemId = '';
  if (
    (effectiveProp.status === 'approved' || resolution?.outcome === 'changes_requested') &&
    resolution?.target_item_id
  ) {
    openItemId = String(resolution.target_item_id).trim();
  } else if (effectiveProp.status === 'approved' && resolution?.created_item_id) {
    openItemId = String(resolution.created_item_id).trim();
  }
  const prUrl =
    effectiveProp.mode === 'merge'
      ? sanitizeExternalUrl(effectiveProp.payload?.code_pr || effectiveProp.payload?.pr || '')
      : '';
  const msgId = msg?.id !== undefined && msg?.id !== null ? String(msg.id) : '';
  const content = String(effectiveProp.summary || msg?.content || '').trim();
  const decisionNote = String(effectiveProp.decision_note || '').trim();

  return {
    id: deriveApprovalStepId(msg, groupId, stepIndex),
    callId: '',
    toolName: 'approval_request',
    category: 'approval',
    callMessage: msg || null,
    resultMessage: null,
    extraResults: [],
    input: {},
    output: content,
    isError: false,
    isOrphanResult: false,
    hasResult: true,
    status: 'done',
    startedAt: effectiveProp.created_at || msg?.created_at || '',
    endedAt: effectiveProp.resolved_at || msg?.created_at || '',
    durationMs: 0,
    filePath: '',
    displayPath: '',
    lineRange: '',
    commandInfo: null,
    searchInfo: null,
    diff: null,
    approvalInfo: {
      proposalId: effectiveProp.id,
      messageId: msgId,
      title: effectiveProp.title || 'Proposal',
      modeLabel: modeMeta.label,
      modeIcon: modeMeta.icon,
      modePillClass: modeMeta.pillClass,
      statusLabel,
      statusClass,
      openItemId,
      prUrl,
      prLabel: prUrl ? formatPrLinkLabel(prUrl) : '',
      decisionNote,
      summaryPreview: stripMarkdownPreview(content, 140),
    },
    summary: `${modeMeta.label}: ${effectiveProp.title || 'Proposal'} (${statusLabel})`,
  };
}

export function pairToolMessages(
  toolMessages,
  { groupId = 'grp:0', proposalMap = null, activeSessionIds = null } = {}
) {
  const rawSteps = [];
  const byCallId = new Map();
  const activeSet = toIdSet(activeSessionIds);

  for (const msg of toolMessages || []) {
    if (!msg) continue;

    if (msg.kind === 'thought') {
      rawSteps.push({
        kind: 'thought',
        thoughtMsg: msg,
      });
      continue;
    }

    if (msg.kind === 'subagent_event') {
      rawSteps.push({
        kind: 'subagent',
        msg,
      });
      continue;
    }

    if (isInterAgentMessage(msg)) {
      rawSteps.push({
        kind: 'inter_agent',
        msg,
      });
      continue;
    }

    if (msg.kind === 'status_change') {
      rawSteps.push({
        kind: 'status',
        msg,
      });
      continue;
    }

    if (msg.kind === 'approval_request') {
      rawSteps.push({
        kind: 'approval',
        msg,
      });
      continue;
    }

    const callId = normalizeCallId(msg);

    if (msg.kind === 'tool_call') {
      const entry = {
        kind: 'tool',
        callMsg: msg,
        resultMsg: null,
        extraResults: [],
      };
      rawSteps.push(entry);
      if (callId && !byCallId.has(callId)) {
        byCallId.set(callId, entry);
      }
      continue;
    }

    if (msg.kind === 'tool_result') {
      // 1. Exact pairing by metadata.call_id
      if (callId && byCallId.has(callId)) {
        const matched = byCallId.get(callId);
        if (!matched.resultMsg) matched.resultMsg = msg;
        else matched.extraResults.push(msg);
        continue;
      }

      // 2. Adjacent fallback for legacy rows lacking call_id (strictly for tool steps)
      if (!callId && rawSteps.length > 0) {
        const prev = rawSteps[rawSteps.length - 1];
        if (prev.kind === 'tool' && prev.callMsg && !prev.resultMsg) {
          prev.resultMsg = msg;
          continue;
        }
      }

      // 3. Standalone orphan result (never drop data)
      rawSteps.push({
        kind: 'tool',
        callMsg: null,
        resultMsg: msg,
        extraResults: [],
      });
    }
  }

  // Backward scan so an earlier running subagent_event followed by a terminal event for the same
  // subagent session/key never stays stuck in 'running' state, and answered agent_ask steps stay done.
  const supersededRunningSubagentIndices = new Set();
  const seenTerminalSessionIds = new Set();
  const seenTerminalParentKeys = new Set();
  const answeredAskIndices = new Set();
  const seenAnsweredAskSessionIds = new Set();

  for (let i = rawSteps.length - 1; i >= 0; i -= 1) {
    const raw = rawSteps[i];
    if (raw.kind === 'inter_agent') {
      const msg = raw.msg;
      const sid = msg?.session_id ? String(msg.session_id).trim() : '';
      if (msg?.kind === 'agent_answer' && sid) {
        seenAnsweredAskSessionIds.add(sid);
      } else if (msg?.kind === 'agent_ask' && sid && seenAnsweredAskSessionIds.has(sid)) {
        answeredAskIndices.add(i);
      }
      continue;
    }
    if (raw.kind !== 'subagent') continue;
    const msg = raw.msg;
    const meta = msg?.metadata && typeof msg.metadata === 'object' ? msg.metadata : {};
    const subStatus = String(meta.status || '').trim().toLowerCase();
    const sid = msg?.session_id ? String(msg.session_id).trim() : '';
    const parentSid = meta.parent_session_id ? String(meta.parent_session_id).trim() : '';
    const skey = meta.subagent_key ? String(meta.subagent_key).trim() : '';
    const parentKey = skey ? `${parentSid}:${skey}` : '';

    if (subStatus === 'running') {
      if (
        (sid && seenTerminalSessionIds.has(sid)) ||
        (parentKey && seenTerminalParentKeys.has(parentKey))
      ) {
        supersededRunningSubagentIndices.add(i);
      }
    }
    if (TERMINAL_SUBAGENT_STATUSES.has(subStatus)) {
      if (sid) seenTerminalSessionIds.add(sid);
      if (parentKey) seenTerminalParentKeys.add(parentKey);
    }
  }

  return rawSteps.map((raw, stepIndex) => {
    if (raw.kind === 'thought') {
      return buildThoughtStep({
        thoughtMsg: raw.thoughtMsg,
        groupId,
        stepIndex,
      });
    }
    if (raw.kind === 'subagent') {
      return buildSubagentEventStep({
        msg: raw.msg,
        groupId,
        stepIndex,
        activeSet,
        isSupersededRunning: supersededRunningSubagentIndices.has(stepIndex),
      });
    }
    if (raw.kind === 'inter_agent') {
      return buildInterAgentStep({
        msg: raw.msg,
        groupId,
        stepIndex,
        activeSet,
        isAnsweredAsk: answeredAskIndices.has(stepIndex),
      });
    }
    if (raw.kind === 'status') {
      return buildStatusChangeStep({
        msg: raw.msg,
        groupId,
        stepIndex,
      });
    }
    if (raw.kind === 'approval') {
      return buildResolvedApprovalStep({
        msg: raw.msg,
        proposalMap,
        groupId,
        stepIndex,
      });
    }
    return buildStepFromMessages({
      callMsg: raw.callMsg,
      resultMsg: raw.resultMsg,
      extraResults: raw.extraResults,
      groupId,
      stepIndex,
    });
  });
}

export function computeGroupStats(steps) {
  const counts = {
    thought: 0,
    read: 0,
    edit: 0,
    command: 0,
    search: 0,
    subagent: 0,
    inter_agent: 0,
    approval: 0,
    status: 0,
    tool: 0,
  };
  let errorCount = 0;
  let runningCount = 0;

  for (const step of steps || []) {
    const cat = counts[step.category] !== undefined ? step.category : 'tool';
    counts[cat] += 1;
    if (step.isError) errorCount += 1;
    if (step.status === 'running') runningCount += 1;
  }

  return {
    total: (steps || []).length,
    counts,
    errorCount,
    runningCount,
  };
}

export function formatCategoryBreakdown(stats) {
  if (!stats || !stats.counts) return '';
  const order = [
    'thought',
    'read',
    'edit',
    'command',
    'search',
    'subagent',
    'inter_agent',
    'approval',
    'status',
    'tool',
  ];
  const parts = [];
  for (const cat of order) {
    const n = stats.counts[cat] || 0;
    if (n <= 0) continue;
    const meta = CATEGORY_META[cat];
    parts.push(`${n} ${n === 1 ? meta.singular : meta.plural}`);
  }
  return parts.join(', ');
}

function computeGroupDurationMs(messages, steps = []) {
  let minTs = Infinity;
  let maxTs = -Infinity;
  for (const m of messages || []) {
    const ts = parseTimestamp(m?.created_at);
    if (!Number.isFinite(ts)) continue;
    if (ts < minTs) minTs = ts;
    if (ts > maxTs) maxTs = ts;
  }
  const spanMs = Number.isFinite(minTs) && Number.isFinite(maxTs) && maxTs > minTs ? maxTs - minTs : 0;
  if (spanMs > 0) return spanMs;
  let sumSteps = 0;
  for (const s of steps || []) {
    if (Number(s?.durationMs || 0) > 0) sumSteps += Number(s.durationMs);
  }
  return sumSteps;
}

/**
 * Group non-conversational run artifacts into collapsible per-turn activity drawers.
 * - `viewMode: 'clean'` (default): folds tool_call, tool_result, thought, subagent_event,
 *   routine status_change, and inactive resolved approval_request across child/follow-up
 *   sessions into one collapsed trace drawer between conversational messages.
 * - `viewMode: 'full'`: preserves per-session splitting and standalone cards for
 *   subagent_event, status_change, and approval_request.
 * Non-folded messages pass through unchanged as `{ type: 'message', message, index }`.
 */
export function groupTimelineEntries(
  messages = [],
  {
    activeSessionIds = null,
    activeDispatchedSessionIds = null,
    hasActiveSession = false,
    isStreamingText = false,
    liveThought = null,
    proposalMap = null,
    viewMode = 'clean',
  } = {}
) {
  const entries = [];
  const normalizedViewMode = normalizeTraceViewMode(viewMode);
  const activeSet = toIdSet(activeSessionIds);
  const activeDispatchedSet =
    activeDispatchedSessionIds !== null && activeDispatchedSessionIds !== undefined
      ? toIdSet(activeDispatchedSessionIds)
      : activeSet;

  let currentBucket = null;

  const flushBucket = () => {
    if (!currentBucket) return;
    const groupId = deriveGroupId(currentBucket.messages[0], currentBucket.startIndex);
    const steps = pairToolMessages(currentBucket.messages, {
      groupId,
      proposalMap,
      activeSessionIds: activeSet,
    });
    const startedAt = currentBucket.messages[0]?.created_at || '';
    const endedAt = currentBucket.messages[currentBucket.messages.length - 1]?.created_at || startedAt;
    const durationMs = computeGroupDurationMs(currentBucket.messages, steps);

    entries.push({
      type: 'activity_group',
      id: groupId,
      sessionId: currentBucket.sessionId,
      sessionIds: new Set(currentBucket.sessionIds),
      messages: currentBucket.messages,
      steps,
      stats: computeGroupStats(steps),
      isLive: false,
      activeStep: null,
      liveThought: null,
      startedAt,
      endedAt,
      durationMs,
      errorCount: steps.filter((s) => s.isError).length,
    });
    currentBucket = null;
  };

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!msg) continue;
    if (
      isFoldableTraceMessage(msg, {
        viewMode: normalizedViewMode,
        proposalMap,
        activeDispatchedSet,
      })
    ) {
      const msgSessionId = msg.session_id ? String(msg.session_id).trim() : '';
      // In full mode, split consecutive activity bursts when they belong to two different sessions
      if (
        normalizedViewMode === 'full' &&
        currentBucket &&
        currentBucket.sessionId &&
        msgSessionId &&
        currentBucket.sessionId !== msgSessionId
      ) {
        flushBucket();
      }
      if (!currentBucket) {
        const sessionIds = new Set();
        collectMessageSessionIds(msg, sessionIds);
        currentBucket = {
          startIndex: i,
          sessionId: msgSessionId,
          sessionIds,
          messages: [msg],
        };
      } else {
        if (!currentBucket.sessionId && msgSessionId) {
          currentBucket.sessionId = msgSessionId;
        }
        collectMessageSessionIds(msg, currentBucket.sessionIds);
        currentBucket.messages.push(msg);
      }
    } else {
      flushBucket();
      entries.push({ type: 'message', message: msg, index: i });
    }
  }
  flushBucket();

  // Determine if the trailing activity group is currently live/running
  if (entries.length > 0 && !isStreamingText) {
    const lastEntry = entries[entries.length - 1];
    if (lastEntry.type === 'activity_group') {
      let sessionIsActive = false;
      if (lastEntry.sessionIds && lastEntry.sessionIds.size > 0) {
        for (const sid of lastEntry.sessionIds) {
          if (activeSet.has(sid)) {
            sessionIsActive = true;
            break;
          }
        }
      } else {
        sessionIsActive = Boolean(hasActiveSession || activeSet.size > 0);
      }
      if (sessionIsActive) {
        lastEntry.isLive = true;
        // Mark trailing unpaired tool steps after the last completed step as actively running
        let lastCompletedIdx = -1;
        for (let i = lastEntry.steps.length - 1; i >= 0; i -= 1) {
          if (lastEntry.steps[i].hasResult) {
            lastCompletedIdx = i;
            break;
          }
        }
        for (let i = lastCompletedIdx + 1; i < lastEntry.steps.length; i += 1) {
          if (!lastEntry.steps[i].hasResult && !lastEntry.steps[i].isError) {
            lastEntry.steps[i].status = 'running';
          }
        }
        const runningStep = [...lastEntry.steps].reverse().find((s) => s.status === 'running');
        lastEntry.activeStep = runningStep || lastEntry.steps[lastEntry.steps.length - 1] || null;
        lastEntry.stats = computeGroupStats(lastEntry.steps);
      }
    }
  }

  // Attach live streaming thought preview into trailing active group (or create a live thinking group)
  const liveThoughtText = liveThought && typeof liveThought === 'object' ? String(liveThought.text || '').trim() : '';
  if (liveThoughtText && !isStreamingText) {
    const ltSessionId = liveThought.sessionId ? String(liveThought.sessionId).trim() : '';
    const lastEntry = entries.length > 0 ? entries[entries.length - 1] : null;
    const canAttachToLast =
      lastEntry &&
      lastEntry.type === 'activity_group' &&
      (normalizedViewMode === 'clean' ||
        !lastEntry.sessionId ||
        !ltSessionId ||
        lastEntry.sessionId === ltSessionId);

    if (canAttachToLast) {
      if (ltSessionId && lastEntry.sessionIds) {
        lastEntry.sessionIds.add(ltSessionId);
      }
      const liveStep = buildThoughtStep({
        liveThought,
        groupId: lastEntry.id,
        stepIndex: lastEntry.steps.length,
      });
      lastEntry.steps.push(liveStep);
      lastEntry.isLive = true;
      lastEntry.activeStep = liveStep;
      lastEntry.liveThought = liveStep;
      lastEntry.stats = computeGroupStats(lastEntry.steps);
    } else {
      const groupId = ltSessionId ? `grp:live-thought:${ltSessionId}` : 'grp:live-thought';
      const liveStep = buildThoughtStep({
        liveThought,
        groupId,
        stepIndex: 0,
      });
      entries.push({
        type: 'activity_group',
        id: groupId,
        sessionId: ltSessionId,
        sessionIds: new Set(ltSessionId ? [ltSessionId] : []),
        messages: [],
        steps: [liveStep],
        stats: computeGroupStats([liveStep]),
        isLive: true,
        activeStep: liveStep,
        liveThought: liveStep,
        startedAt: liveStep.startedAt,
        endedAt: liveStep.startedAt,
        durationMs: liveStep.durationMs,
        errorCount: 0,
      });
    }
  }

  return entries;
}

/* ---------------- Rich HTML Rendering ---------------- */

function renderDiffHtml(diff, escapeHtml) {
  if (!diff || !diff.lines || diff.lines.length === 0) return '';

  const rowsHtml = diff.lines
    .map((line) => {
      if (line.type === 'hunk') {
        return `<div class="activity-diff-line diff-hunk"><span class="activity-diff-gutter">…</span><span class="activity-diff-code">${escapeHtml(line.text)}</span></div>`;
      }
      if (line.type === 'meta') {
        return `<div class="activity-diff-line diff-meta"><span class="activity-diff-gutter"> </span><span class="activity-diff-code">${escapeHtml(line.text)}</span></div>`;
      }
      if (line.type === 'add') {
        return `<div class="activity-diff-line diff-add"><span class="activity-diff-gutter">+</span><span class="activity-diff-code">${escapeHtml(line.text)}</span></div>`;
      }
      if (line.type === 'del') {
        return `<div class="activity-diff-line diff-del"><span class="activity-diff-gutter">-</span><span class="activity-diff-code">${escapeHtml(line.text)}</span></div>`;
      }
      return `<div class="activity-diff-line diff-ctx"><span class="activity-diff-gutter"> </span><span class="activity-diff-code">${escapeHtml(line.text)}</span></div>`;
    })
    .join('');

  const truncHtml =
    diff.truncatedCount > 0
      ? `<div class="activity-diff-truncated">… ${diff.truncatedCount} more diff ${diff.truncatedCount === 1 ? 'line' : 'lines'} omitted</div>`
      : '';

  return `
    <div class="activity-diff-view" role="region" aria-label="Inline diff">
      ${rowsHtml}
      ${truncHtml}
    </div>
  `;
}

function renderDiffStatPills(diff, escapeHtml) {
  if (!diff || (diff.addedCount === 0 && diff.removedCount === 0)) return '';
  const parts = [];
  if (diff.addedCount > 0) {
    parts.push(`<span class="activity-diff-stat is-add">+${escapeHtml(String(diff.addedCount))}</span>`);
  }
  if (diff.removedCount > 0) {
    parts.push(`<span class="activity-diff-stat is-del">-${escapeHtml(String(diff.removedCount))}</span>`);
  }
  return `<span class="activity-diff-stats">${parts.join('')}</span>`;
}

function renderToolArgsHtml(input, escapeHtml) {
  if (!input || typeof input !== 'object') return '';
  const keys = Object.keys(input);
  if (keys.length === 0) return '';

  const rows = keys
    .slice(0, 8)
    .map((k) => {
      const val = input[k];
      const formatted =
        typeof val === 'string'
          ? truncateText(val, 240)
          : truncateText(JSON.stringify(val), 240);
      return `<div class="activity-arg-row"><span class="activity-arg-key">${escapeHtml(k)}</span><code class="activity-arg-val">${escapeHtml(formatted)}</code></div>`;
    })
    .join('');

  return `<div class="activity-args-grid">${rows}</div>`;
}

function renderStepHeaderSubjectHtml(step, escapeHtml) {
  const catMeta = CATEGORY_META[step.category] || CATEGORY_META.tool;

  if (step.category === 'thought') {
    const verb = step.status === 'running' ? catMeta.activeVerb : catMeta.label;
    const snippetHtml = step.thoughtPreview
      ? `<span class="activity-thought-snippet">${escapeHtml(step.thoughtPreview)}</span>`
      : '';
    return `<span class="activity-step-verb">${escapeHtml(verb)}</span>${snippetHtml}`;
  }

  if (step.category === 'read') {
    const pathPill = step.filePath
      ? `<code class="activity-file-pill" title="${escapeHtml(step.filePath)}">${escapeHtml(step.displayPath)}</code>`
      : `<span class="activity-step-text">${escapeHtml(step.toolName)}</span>`;
    const rangePill = step.lineRange
      ? `<span class="activity-line-pill">${escapeHtml(step.lineRange)}</span>`
      : '';
    return `<span class="activity-step-verb">${escapeHtml(catMeta.label)}</span>${pathPill}${rangePill}`;
  }

  if (step.category === 'edit') {
    const verb = isWriteToolName(step.toolName) ? 'Wrote' : catMeta.label;
    const pathPill = step.filePath
      ? `<code class="activity-file-pill" title="${escapeHtml(step.filePath)}">${escapeHtml(step.displayPath)}</code>`
      : `<span class="activity-step-text">${escapeHtml(step.toolName)}</span>`;
    const rangePill = step.lineRange
      ? `<span class="activity-line-pill">${escapeHtml(step.lineRange)}</span>`
      : '';
    const diffPills = renderDiffStatPills(step.diff, escapeHtml);
    return `<span class="activity-step-verb">${escapeHtml(verb)}</span>${pathPill}${rangePill}${diffPills}`;
  }

  if (step.category === 'command') {
    const cmdText = step.commandInfo?.command || '';
    const summaryText = step.commandInfo?.summary || '';
    if (summaryText && cmdText) {
      return `<span class="activity-step-verb">${escapeHtml(catMeta.label)}</span><span class="activity-step-text">${escapeHtml(truncateText(summaryText, 48))}</span><code class="activity-cmd-inline" title="${escapeHtml(cmdText)}">${escapeHtml(truncateText(cmdText, 64))}</code>`;
    }
    if (cmdText) {
      return `<span class="activity-step-verb">${escapeHtml(catMeta.label)}</span><code class="activity-cmd-inline" title="${escapeHtml(cmdText)}">${escapeHtml(truncateText(cmdText, 80))}</code>`;
    }
    return `<span class="activity-step-verb">${escapeHtml(catMeta.label)}</span><span class="activity-step-text">${escapeHtml(step.summary)}</span>`;
  }

  if (step.category === 'search') {
    const queryHtml = step.searchInfo?.query
      ? `<code class="activity-query-pill" title="${escapeHtml(step.searchInfo.query)}">${escapeHtml(truncateText(step.searchInfo.query, 64))}</code>`
      : `<span class="activity-step-text">${escapeHtml(step.toolName)}</span>`;
    const pathPill = step.searchInfo?.scopePath
      ? `<code class="activity-file-pill" title="${escapeHtml(step.searchInfo.scopePath)}">${escapeHtml(shortenDisplayPath(step.searchInfo.scopePath))}</code>`
      : '';
    return `<span class="activity-step-verb">${escapeHtml(catMeta.label)}</span>${queryHtml}${pathPill}`;
  }

  if (step.category === 'subagent') {
    const info = step.subagentInfo || {};
    const role = info.role || catMeta.label;
    const modelShort = formatShortModelLabel(info.model);
    const runtimeLabel = [info.harness, modelShort].filter(Boolean).join(' · ');
    const runtimeTitle = [info.harness, info.model].filter(Boolean).join(' · ');
    const runtimePill = runtimeLabel
      ? `<code class="activity-file-pill" title="${escapeHtml(runtimeTitle)}">${escapeHtml(runtimeLabel)}</code>`
      : '';
    const statusPill =
      info.subStatus && step.status !== 'running' && !step.isError
        ? `<span class="activity-subagent-status status-${escapeHtml(sanitizeToken(info.subStatus, 'completed'))}">${escapeHtml(info.subStatus)}</span>`
        : '';
    const snippet = info.preview
      ? `<span class="activity-step-text">${escapeHtml(truncateText(info.preview, 84))}</span>`
      : '';
    return `<span class="activity-step-verb">${escapeHtml(role)}</span>${runtimePill}${statusPill}${snippet}`;
  }

  if (step.category === 'inter_agent') {
    const info = step.interAgentInfo || {};
    const provHtml = renderInterAgentProvenanceHtml(info, { escapeHtml, compact: true });
    const snippet = info.preview
      ? `<span class="activity-step-text">${escapeHtml(truncateText(info.preview, 78))}</span>`
      : '';
    return `${provHtml}${snippet}`;
  }

  if (step.category === 'status') {
    const info = step.statusInfo || {};
    const text = truncateText(info.preview || step.summary || 'Status update', 96);
    return `<span class="activity-step-verb">${escapeHtml(catMeta.label)}</span><span class="activity-step-text">${escapeHtml(text)}</span>`;
  }

  if (step.category === 'approval') {
    const info = step.approvalInfo || {};
    const modePill = `<span class="type-pill ${escapeHtml(info.modePillClass || 'is-update')} activity-approval-pill">${escapeHtml(info.modeLabel || catMeta.label)}</span>`;
    const titleHtml = `<span class="activity-step-verb" title="${escapeHtml(info.title || 'Proposal')}">${escapeHtml(truncateText(info.title || 'Proposal', 72))}</span>`;
    const statusHtml = info.statusLabel
      ? `<span class="activity-approval-status ${escapeHtml(info.statusClass || 'status-approved')}">${escapeHtml(info.statusLabel)}</span>`
      : '';
    return `${modePill}${titleHtml}${statusHtml}`;
  }

  const label = step.isOrphanResult ? (step.isError ? 'Tool error' : 'Tool output') : catMeta.label;
  const desc = step.isOrphanResult ? truncateText(step.output || step.summary, 76) : step.summary;
  return `<span class="activity-step-verb">${escapeHtml(label)}</span><span class="activity-step-text">${escapeHtml(desc)}</span>`;
}

function renderStepBodyHtml(step, escapeHtml, renderMarkdown = null) {
  const errClass = step.isError ? ' is-error' : '';

  if (step.category === 'thought') {
    if (!step.output) {
      return '<div class="activity-output-empty">Thinking…</div>';
    }
    const streamAttr = step.isLiveThought ? ' data-live-thought-body="1"' : '';
    const streamClass = step.isLiveThought ? ' is-streaming' : '';
    const innerHtml =
      typeof renderMarkdown === 'function' && !step.isLiveThought
        ? `<div class="md-preview activity-thought-md">${renderMarkdown(step.output)}</div>`
        : `<div class="activity-thought-plain"${streamAttr}>${escapeHtml(step.output)}</div>`;
    return `<div class="activity-thought-body${streamClass}">${innerHtml}</div>`;
  }

  if (step.category === 'command') {
    const cmdText = step.commandInfo?.command || step.callMessage?.content || step.toolName;
    const cwdHtml = step.commandInfo?.cwd
      ? `<span class="activity-cwd-pill" title="${escapeHtml(step.commandInfo.cwd)}">${escapeHtml(shortenDisplayPath(step.commandInfo.cwd))}</span>`
      : '';
    const outputHtml = step.output
      ? `<pre class="activity-cmd-output${errClass}">${escapeHtml(step.output)}</pre>`
      : step.status === 'running'
        ? '<div class="activity-output-empty">Running command…</div>'
        : '<div class="activity-output-empty">Completed with no output</div>';

    return `
      <div class="activity-cmd-block${errClass}">
        <div class="activity-cmd-header">
          <span class="activity-cmd-prompt" aria-hidden="true">$</span>
          <code class="activity-cmd-code">${escapeHtml(cmdText)}</code>
          ${cwdHtml}
          <button type="button" class="btn btn-ghost btn-xs activity-copy-btn" data-copy-text="${escapeHtml(cmdText)}" title="Copy command" aria-label="Copy command">Copy</button>
        </div>
        ${outputHtml}
      </div>
    `;
  }

  if (step.category === 'edit') {
    const pathBar = step.filePath
      ? `
        <div class="activity-file-bar">
          <code class="activity-file-full" title="${escapeHtml(step.filePath)}">${escapeHtml(step.filePath)}</code>
          ${step.lineRange ? `<span class="activity-line-pill">${escapeHtml(step.lineRange)}</span>` : ''}
          ${renderDiffStatPills(step.diff, escapeHtml)}
        </div>
      `
      : '';
    const diffHtml = renderDiffHtml(step.diff, escapeHtml);
    const shouldShowOutput = Boolean(
      step.output && (step.isError || !diffHtml || !looksLikeUnifiedDiff(step.output))
    );
    const outputHtml = shouldShowOutput
      ? `<pre class="activity-step-output${errClass}">${escapeHtml(step.output)}</pre>`
      : !diffHtml
        ? `<div class="activity-output-empty">${step.status === 'running' ? 'Applying edit…' : 'Edit applied'}</div>`
        : '';

    return `${pathBar}${diffHtml}${outputHtml}`;
  }

  if (step.category === 'read') {
    const pathBar = step.filePath
      ? `
        <div class="activity-file-bar">
          <code class="activity-file-full" title="${escapeHtml(step.filePath)}">${escapeHtml(step.filePath)}</code>
          ${step.lineRange ? `<span class="activity-line-pill">${escapeHtml(step.lineRange)}</span>` : ''}
        </div>
      `
      : '';
    const outputHtml = step.output
      ? `<pre class="activity-step-output${errClass}">${escapeHtml(step.output)}</pre>`
      : `<div class="activity-output-empty">${step.status === 'running' ? 'Reading file…' : 'No preview returned'}</div>`;
    return `${pathBar}${outputHtml}`;
  }

  if (step.category === 'search') {
    const metaParts = [];
    if (step.searchInfo?.query) {
      metaParts.push(`<code class="activity-query-pill">${escapeHtml(step.searchInfo.query)}</code>`);
    }
    if (step.searchInfo?.scopePath) {
      metaParts.push(`<code class="activity-file-full">${escapeHtml(step.searchInfo.scopePath)}</code>`);
    }
    const metaBar = metaParts.length ? `<div class="activity-file-bar">${metaParts.join('')}</div>` : '';
    const outputHtml = step.output
      ? `<pre class="activity-step-output${errClass}">${escapeHtml(step.output)}</pre>`
      : `<div class="activity-output-empty">${step.status === 'running' ? 'Searching…' : 'No matches returned'}</div>`;
    return `${metaBar}${outputHtml}`;
  }

  if (step.category === 'subagent') {
    const info = step.subagentInfo || {};
    const metaParts = [];
    if (info.harness) {
      metaParts.push(`<code class="activity-file-full">${escapeHtml(info.harness)}</code>`);
    }
    if (info.model) {
      metaParts.push(`<code class="activity-file-full">${escapeHtml(info.model)}</code>`);
    }
    if (info.subStatus) {
      metaParts.push(
        `<span class="activity-subagent-status status-${escapeHtml(sanitizeToken(info.subStatus, 'completed'))}">${escapeHtml(info.subStatus)}</span>`
      );
    }
    const metaBar = metaParts.length ? `<div class="activity-file-bar">${metaParts.join('')}</div>` : '';
    const bodyHtml = step.output
      ? typeof renderMarkdown === 'function'
        ? `<div class="md-preview activity-status-md">${renderMarkdown(step.output)}</div>`
        : `<div class="activity-status-body">${escapeHtml(step.output)}</div>`
      : `<div class="activity-output-empty">${step.status === 'running' ? 'Sub-agent running…' : 'Stage recorded'}</div>`;
    return `${metaBar}${bodyHtml}`;
  }

  if (step.category === 'inter_agent') {
    const info = step.interAgentInfo || {};
    const provBar = `<div class="activity-file-bar inter-agent-step-bar">${renderInterAgentProvenanceHtml(info, { escapeHtml, compact: false })}</div>`;
    const bodyHtml = step.output
      ? typeof renderMarkdown === 'function'
        ? `<div class="md-preview activity-status-md">${renderMarkdown(step.output)}</div>`
        : `<div class="activity-status-body">${escapeHtml(step.output)}</div>`
      : `<div class="activity-output-empty">${step.status === 'running' ? 'Waiting for peer answer…' : 'Empty peer message'}</div>`;
    return `${provBar}${bodyHtml}`;
  }

  if (step.category === 'status') {
    const info = step.statusInfo || {};
    const bodyHtml = step.output
      ? typeof renderMarkdown === 'function'
        ? `<div class="md-preview activity-status-md">${renderMarkdown(step.output)}</div>`
        : `<div class="activity-status-body">${escapeHtml(step.output)}</div>`
      : '<div class="activity-output-empty">Status updated</div>';
    const actionHtml = info.targetItemId
      ? `<div class="activity-approval-footer-actions"><button type="button" class="btn btn-ghost btn-xs" data-open-item="${escapeHtml(info.targetItemId)}">Open ${escapeHtml(info.targetItemId)}</button></div>`
      : '';
    return `${bodyHtml}${actionHtml}`;
  }

  if (step.category === 'approval') {
    const info = step.approvalInfo || {};
    const bodyHtml = step.output
      ? typeof renderMarkdown === 'function'
        ? `<div class="md-preview activity-status-md">${renderMarkdown(step.output)}</div>`
        : `<div class="activity-status-body">${escapeHtml(step.output)}</div>`
      : `<div class="activity-output-empty">${escapeHtml(info.title || 'Resolved proposal')}</div>`;
    const noteHtml = info.decisionNote
      ? `<div class="activity-approval-note"><strong>Note:</strong> ${escapeHtml(info.decisionNote)}</div>`
      : '';
    const actionParts = [];
    if (info.openItemId) {
      actionParts.push(
        `<button type="button" class="btn btn-ghost btn-xs" data-open-item="${escapeHtml(info.openItemId)}">Open ${escapeHtml(info.openItemId)}</button>`
      );
    } else if (info.prUrl) {
      actionParts.push(
        `<a class="btn btn-ghost btn-xs" href="${escapeHtml(info.prUrl)}" target="_blank" rel="noopener noreferrer">Open ${escapeHtml(info.prLabel)}</a>`
      );
    }
    actionParts.push(
      `<button type="button" class="btn btn-ghost btn-xs chat-approval-details-btn" data-open-approval-detail="${escapeHtml(info.proposalId || '')}"${info.messageId ? ` data-approval-msg-id="${escapeHtml(info.messageId)}"` : ''}>Details</button>`
    );
    return `<div class="activity-approval-body">${bodyHtml}${noteHtml}<div class="activity-approval-footer-actions">${actionParts.join('')}</div></div>`;
  }

  // Generic tool
  const argsHtml = renderToolArgsHtml(step.input, escapeHtml);
  const callNote =
    !argsHtml && step.callMessage?.content
      ? `<pre class="activity-step-output">${escapeHtml(step.callMessage.content)}</pre>`
      : '';
  const outputHtml = step.output
    ? `<pre class="activity-step-output${errClass}">${escapeHtml(step.output)}</pre>`
    : step.status === 'running'
      ? '<div class="activity-output-empty">Running tool…</div>'
      : !argsHtml && !callNote
        ? '<div class="activity-output-empty">Completed</div>'
        : '';
  return `${argsHtml}${callNote}${outputHtml}`;
}

export function renderActivityStepHtml(
  step,
  {
    expandState = null,
    escapeHtml = defaultEscapeHtml,
    formatDuration = defaultFormatDuration,
    renderMarkdown = null,
  } = {}
) {
  const catMeta = CATEGORY_META[step.category] || CATEGORY_META.tool;
  const isOpen = Boolean(step.isLiveThought || isActivityStepExpanded(expandState, step.id));
  const classes = ['chat-activity-step', `cat-${step.category}`];
  if (step.isError) classes.push('is-error');
  if (step.status === 'running') classes.push('is-running');

  const statusHtml =
    step.status === 'running'
      ? `<span class="activity-step-status is-running" aria-label="${step.category === 'thought' ? 'Thinking' : 'Running'}"><span class="activity-live-dot"></span>${step.category === 'thought' ? 'thinking' : 'running'}</span>`
      : step.isError
        ? '<span class="activity-step-status is-error">error</span>'
        : step.durationMs >= 1000
          ? `<span class="activity-step-duration">${escapeHtml(formatDuration(step.durationMs))}</span>`
          : '';

  const inlineActionsParts = [];
  if (step.category === 'approval') {
    const info = step.approvalInfo || {};
    if (info.openItemId) {
      inlineActionsParts.push(
        `<button type="button" class="btn btn-ghost btn-xs activity-step-inline-btn" data-open-item="${escapeHtml(info.openItemId)}">Open ${escapeHtml(info.openItemId)}</button>`
      );
    } else if (info.prUrl) {
      inlineActionsParts.push(
        `<a class="btn btn-ghost btn-xs activity-step-inline-btn" href="${escapeHtml(info.prUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(info.prLabel)}</a>`
      );
    }
    inlineActionsParts.push(
      `<button type="button" class="btn btn-ghost btn-xs chat-approval-details-btn activity-step-inline-btn" data-open-approval-detail="${escapeHtml(info.proposalId || '')}"${info.messageId ? ` data-approval-msg-id="${escapeHtml(info.messageId)}"` : ''}>Details</button>`
    );
  } else if (step.category === 'status' && step.statusInfo?.targetItemId) {
    inlineActionsParts.push(
      `<button type="button" class="btn btn-ghost btn-xs activity-step-inline-btn" data-open-item="${escapeHtml(step.statusInfo.targetItemId)}">Open ${escapeHtml(step.statusInfo.targetItemId)}</button>`
    );
  }
  const inlineActionsHtml = inlineActionsParts.join('');

  return `
    <details class="${classes.join(' ')}" data-activity-step="${escapeHtml(step.id)}"${isOpen ? ' open' : ''}>
      <summary class="activity-step-summary">
        <span class="activity-step-main">
          <span class="activity-cat-icon cat-${escapeHtml(step.category)}">${catMeta.iconSvg}</span>
          ${renderStepHeaderSubjectHtml(step, escapeHtml)}
        </span>
        <span class="activity-step-meta">
          ${inlineActionsHtml}
          ${statusHtml}
          <span class="activity-chevron" aria-hidden="true">▸</span>
        </span>
      </summary>
      <div class="activity-step-body">
        ${renderStepBodyHtml(step, escapeHtml, renderMarkdown)}
      </div>
    </details>
  `;
}

function formatLiveTickerSummary(group) {
  const active = group.activeStep;
  if (!active) return 'Working…';
  if (active.category === 'thought') {
    return 'Thinking…';
  }
  if (active.category === 'subagent') {
    const role = active.subagentInfo?.role || 'Sub-Agent';
    const preview = active.subagentInfo?.preview || 'Running…';
    return truncateText(`${role}: ${preview}`, 72);
  }
  if (active.category === 'inter_agent') {
    const info = active.interAgentInfo || {};
    const peer = info.peerItemId
      ? ` (${info.direction === 'to' ? '→' : '←'} ${info.peerItemId})`
      : '';
    return truncateText(`${info.kindLabel || 'Peer'}${peer}: ${info.preview || 'Waiting…'}`, 72);
  }
  const catMeta = CATEGORY_META[active.category] || CATEGORY_META.tool;
  if (active.category === 'read' && active.displayPath) {
    return `${catMeta.activeVerb} ${active.displayPath}`;
  }
  if (active.category === 'edit' && active.displayPath) {
    return `${catMeta.activeVerb} ${active.displayPath}`;
  }
  if (active.category === 'command') {
    const target = active.commandInfo?.summary || active.commandInfo?.command || active.toolName;
    return `${catMeta.activeVerb} ${truncateText(target, 64)}`;
  }
  if (active.category === 'search' && active.searchInfo?.query) {
    return `${catMeta.activeVerb} "${truncateText(active.searchInfo.query, 52)}"`;
  }
  return truncateText(active.summary || `${catMeta.activeVerb} ${active.toolName}`, 72);
}

export function renderActivityGroupHtml(
  group,
  {
    expandState = null,
    escapeHtml = defaultEscapeHtml,
    formatRelative = defaultFormatRelative,
    formatDuration = defaultFormatDuration,
    renderMarkdown = null,
  } = {}
) {
  const isOpen = isActivityGroupExpanded(expandState, group.id);
  const stepCount = group.stats?.total ?? group.steps.length;
  const stepCountLabel = `${stepCount} ${stepCount === 1 ? 'step' : 'steps'}`;
  const breakdown = formatCategoryBreakdown(group.stats);
  const durationLabel = group.durationMs > 0 ? formatDuration(group.durationMs) : '';
  const relTime = formatRelative(group.endedAt || group.startedAt);
  const errorCount = group.errorCount || 0;
  const isSingleThought = stepCount === 1 && group.steps[0]?.category === 'thought';
  const liveThoughtStep = group.isLive && group.liveThought ? group.liveThought : null;

  const classes = ['chat-activity-drawer'];
  if (group.isLive) classes.push('is-live');
  if (liveThoughtStep) classes.push('is-thinking');
  if (errorCount > 0) classes.push('has-error');

  let summaryLeadHtml = '';
  if (group.isLive) {
    const liveLabel = formatLiveTickerSummary(group);
    const countPillHtml =
      !isSingleThought || !liveThoughtStep
        ? `<span class="activity-drawer-count-pill">${escapeHtml(stepCountLabel)}</span>`
        : '';
    summaryLeadHtml = `
      <span class="activity-live-dot" aria-hidden="true"></span>
      <span class="activity-drawer-title is-live">${escapeHtml(liveLabel)}</span>
      ${countPillHtml}
    `;
  } else if (isSingleThought) {
    const thoughtSnippet = group.steps[0]?.thoughtPreview
      ? `<span class="activity-drawer-breakdown">${escapeHtml(group.steps[0].thoughtPreview)}</span>`
      : '';
    summaryLeadHtml = `
      <span class="activity-drawer-status-icon is-thought" aria-hidden="true">✦</span>
      <span class="activity-drawer-title">Thought</span>
      ${thoughtSnippet}
    `;
  } else {
    const statusIcon =
      errorCount > 0
        ? '<span class="activity-drawer-status-icon is-error" aria-hidden="true">⚠</span>'
        : '<span class="activity-drawer-status-icon is-ok" aria-hidden="true">✓</span>';
    const breakdownHtml = breakdown
      ? `<span class="activity-drawer-breakdown">${escapeHtml(breakdown)}</span>`
      : '';
    summaryLeadHtml = `
      ${statusIcon}
      <span class="activity-drawer-title">${escapeHtml(stepCountLabel)}</span>
      ${breakdownHtml}
    `;
  }

  const errorBadgeHtml =
    errorCount > 0
      ? `<span class="activity-error-badge">⚠ ${errorCount} failed</span>`
      : '';
  const durationHtml =
    !group.isLive && durationLabel
      ? `<span class="activity-drawer-duration">${escapeHtml(durationLabel)}</span>`
      : '';
  const relTimeHtml = relTime
    ? `<span class="activity-drawer-time muted">${escapeHtml(relTime)}</span>`
    : '';
  const livePreviewHtml =
    liveThoughtStep && (liveThoughtStep.thoughtExcerpt || liveThoughtStep.thoughtPreview)
      ? `<div class="activity-live-thought-preview" data-live-thought-preview="1">${escapeHtml(liveThoughtStep.thoughtExcerpt || liveThoughtStep.thoughtPreview)}</div>`
      : '';

  const stepsHtml = group.steps
    .map((step) =>
      renderActivityStepHtml(step, {
        expandState,
        escapeHtml,
        formatDuration,
        renderMarkdown,
      })
    )
    .join('');

  return `
    <details class="${classes.join(' ')}" data-activity-group="${escapeHtml(group.id)}"${isOpen ? ' open' : ''}>
      <summary class="activity-drawer-summary">
        <div class="activity-drawer-summary-row">
          <span class="activity-drawer-main">
            <span class="activity-chevron" aria-hidden="true">▸</span>
            ${summaryLeadHtml}
          </span>
          <span class="activity-drawer-meta">
            ${errorBadgeHtml}
            ${durationHtml}
            ${relTimeHtml}
          </span>
        </div>
        ${livePreviewHtml}
      </summary>
      <div class="activity-drawer-steps">
        ${stepsHtml}
      </div>
    </details>
  `;
}

/* ---------------- Event Binding (CSP-safe) ---------------- */

const copyResetTimers = new WeakMap();
const boundActivityGroups = new WeakSet();
const boundActivitySteps = new WeakSet();
const boundActivityControls = new WeakSet();

function collectMatchingElements(container, selector) {
  const out = [];
  if (typeof container.matches === 'function' && container.matches(selector)) {
    out.push(container);
  }
  if (typeof container.querySelectorAll === 'function') {
    for (const el of container.querySelectorAll(selector)) {
      out.push(el);
    }
  }
  return out;
}

export function bindChatActivityEvents(
  container,
  { expandState = null, onCopy = null, clipboard = null, resetDelayMs = 1400 } = {}
) {
  if (!container) return;

  if (expandState) {
    collectMatchingElements(container, 'details[data-activity-group]').forEach((detailsEl) => {
      if (boundActivityGroups.has(detailsEl)) return;
      boundActivityGroups.add(detailsEl);
      detailsEl.addEventListener('toggle', () => {
        const groupId = detailsEl.dataset.activityGroup;
        if (groupId) setActivityGroupExpanded(expandState, groupId, Boolean(detailsEl.open));
      });
    });

    collectMatchingElements(container, 'details[data-activity-step]').forEach((detailsEl) => {
      if (boundActivitySteps.has(detailsEl)) return;
      boundActivitySteps.add(detailsEl);
      detailsEl.addEventListener('toggle', () => {
        const stepId = detailsEl.dataset.activityStep;
        if (stepId) setActivityStepExpanded(expandState, stepId, Boolean(detailsEl.open));
      });
    });
  }

  collectMatchingElements(
    container,
    '.activity-step-summary [data-open-approval-detail], .activity-step-summary [data-open-item]'
  ).forEach((btn) => {
    if (boundActivityControls.has(btn)) return;
    boundActivityControls.add(btn);
    btn.addEventListener('click', (event) => {
      // Prevent toggling the parent <details> summary while allowing delegated handlers to run
      event.preventDefault();
    });
  });

  collectMatchingElements(container, '.activity-step-summary a[href]').forEach((link) => {
    if (boundActivityControls.has(link)) return;
    boundActivityControls.add(link);
    link.addEventListener('click', (event) => {
      event.stopPropagation();
    });
  });

  collectMatchingElements(container, '.activity-copy-btn[data-copy-text]').forEach((btn) => {
    if (boundActivityControls.has(btn)) return;
    boundActivityControls.add(btn);
    btn.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const text = btn.dataset.copyText || '';
      if (!text) return;
      const clip = clipboard || (typeof navigator !== 'undefined' ? navigator.clipboard : null);
      let ok = false;
      try {
        if (clip && typeof clip.writeText === 'function') {
          await clip.writeText(text);
          ok = true;
        }
      } catch {
        ok = false;
      }
      if (ok) {
        const existingTimer = copyResetTimers.get(btn);
        if (existingTimer) clearTimeout(existingTimer);
        btn.textContent = 'Copied';
        btn.classList.add('is-copied');
        const timer = setTimeout(() => {
          btn.textContent = 'Copy';
          btn.classList.remove('is-copied');
          copyResetTimers.delete(btn);
        }, resetDelayMs);
        copyResetTimers.set(btn, timer);
      }
      if (typeof onCopy === 'function') onCopy(ok, text);
    });
  });
}

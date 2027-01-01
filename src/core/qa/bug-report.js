import { VALID_PRIORITIES } from '../markdown.js';

/**
 * Pure, Docker-safe structured QA bug report helpers grounded in
 * ISO/IEC/IEEE 29119-3:2021 (Clause 8.11 Test Incident Report) and
 * Bettenburg et al. (FSE 2008 / IEEE TSE 2010).
 *
 * Invariants:
 * - Zero `fs`, `child_process`, or DB imports (strictly Docker-safe).
 * - Missing structured fields normalize to `''` so DB conflict upserts never
 *   clobber previously captured richer details with synthetic fallbacks.
 * - Canonical Markdown rendering gracefully degrades for legacy findings.
 */

export const QA_BUG_REPORT_SURFACES = Object.freeze([
  'ui',
  'api',
  'cli',
  'mcp',
  'engine',
  'security',
]);

export const QA_BUG_TICKET_DISPATCH_ACTIONS = Object.freeze(['orchestrate', 'plan']);

const SURFACE_ALIASES = new Map([
  ['ui', 'ui'],
  ['frontend', 'ui'],
  ['browser', 'ui'],
  ['web', 'ui'],
  ['dom', 'ui'],
  ['api', 'api'],
  ['http', 'api'],
  ['rest', 'api'],
  ['sse', 'api'],
  ['backend', 'api'],
  ['server', 'api'],
  ['webhook', 'api'],
  ['cli', 'cli'],
  ['command', 'cli'],
  ['terminal', 'cli'],
  ['mcp', 'mcp'],
  ['stdio', 'mcp'],
  ['engine', 'engine'],
  ['runner', 'engine'],
  ['worker', 'engine'],
  ['orchestrator', 'engine'],
  ['db', 'engine'],
  ['database', 'engine'],
  ['security', 'security'],
  ['auth', 'security'],
  ['csp', 'security'],
  ['xss', 'security'],
  ['permissions', 'security'],
]);

const MAX_TITLE_LEN = 300;
const MAX_FIELD_LEN = 1000;
const MAX_EVIDENCE_LEN = 2000;
const MAX_SURFACE_LEN = 40;
const MAX_LABELS = 20;
const MAX_LABEL_LEN = 64;

function cleanBoundedText(val, maxLen) {
  if (val === null || val === undefined) return '';
  if (typeof val !== 'string') {
    if (typeof val === 'number' || typeof val === 'boolean') {
      const s = String(val).trim();
      return maxLen > 0 && s.length > maxLen ? s.slice(0, maxLen) : s;
    }
    return '';
  }
  const trimmed = val.trim();
  if (!trimmed) return '';
  return maxLen > 0 && trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

/**
 * Normalize a QA surface label into a canonical surface (`ui`, `api`, `cli`,
 * `mcp`, `engine`, `security`) or a bounded clean slug. Returns `''` if empty/invalid.
 */
export function normalizeQaBugReportSurface(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  if (SURFACE_ALIASES.has(trimmed)) {
    return SURFACE_ALIASES.get(trimmed);
  }
  const slug = trimmed
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, MAX_SURFACE_LEN);
  return slug;
}

/**
 * Legacy fallback to infer surface from observed QA tool or route when the
 * persisted `surface` column is blank.
 */
export function inferQaFindingSurface(finding = {}) {
  if (!finding || typeof finding !== 'object') return '';
  const explicit = normalizeQaBugReportSurface(finding.surface);
  if (explicit) return explicit;

  const tool = cleanBoundedText(finding.tool, 80).toLowerCase();
  if (tool.startsWith('qa_browser_')) return 'ui';
  if (tool === 'qa_mcp_probe') return 'mcp';
  if (tool === 'qa_http_probe' || tool === 'qa_http_fuzz' || tool === 'qa_sse_probe') {
    return 'api';
  }
  if (tool === 'qa_sandbox_logs') return 'engine';

  const route = cleanBoundedText(finding.route, 300);
  if (/^\/api(?:\/|$)/i.test(route)) return 'api';
  if (route.startsWith('/')) return 'ui';

  return '';
}

/**
 * Normalize a suggested priority value against `VALID_PRIORITIES`.
 * Returns `''` when absent or not a recognized priority.
 */
export function normalizeSuggestedPriority(raw) {
  if (typeof raw !== 'string') return '';
  const clean = raw.trim().toLowerCase();
  return VALID_PRIORITIES.includes(clean) ? clean : '';
}

/**
 * Normalize structured QA bug report fields (accepting both camelCase and snake_case).
 * Missing structured fields remain `''` so DB upserts do not clobber richer prior values.
 */
export function normalizeQaBugReportFields(raw = {}) {
  const f = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawOcc = Number(f.occurrenceCount ?? f.occurrence_count ?? 1);
  const occurrenceCount =
    Number.isFinite(rawOcc) && rawOcc >= 1 ? Math.floor(rawOcc) : 1;

  return {
    title: cleanBoundedText(f.title, MAX_TITLE_LEN),
    summary: cleanBoundedText(f.summary, MAX_FIELD_LEN),
    expected: cleanBoundedText(f.expected, MAX_FIELD_LEN),
    actual: cleanBoundedText(f.actual, MAX_FIELD_LEN),
    impact: cleanBoundedText(f.impact, MAX_FIELD_LEN),
    surface: normalizeQaBugReportSurface(f.surface),
    suggestedPriority: normalizeSuggestedPriority(
      f.suggestedPriority ?? f.suggested_priority
    ),
    repro: cleanBoundedText(f.repro, MAX_EVIDENCE_LEN),
    evidence: cleanBoundedText(f.evidence ?? f.proof ?? f.observed, MAX_EVIDENCE_LEN),
    route: cleanBoundedText(f.route, MAX_TITLE_LEN),
    tool: cleanBoundedText(f.tool, 80),
    moduleId: cleanBoundedText(f.moduleId ?? f.module_id, 120),
    featureId: cleanBoundedText(f.featureId ?? f.feature_id, 120),
    nodeId: cleanBoundedText(f.nodeId ?? f.node_id, 240),
    occurrenceCount,
    lastSeenRunId: cleanBoundedText(
      f.lastSeenRunId ?? f.last_seen_run_id ?? f.runId ?? f.run_id,
      80
    ),
  };
}

/**
 * Format a canonical ISO 29119-3 / Bettenburg bug ticket body from a QA finding.
 * Gracefully falls back when legacy findings lack structured report columns.
 */
export function formatQaFindingBugTicketBody(finding = {}, { note = '' } = {}) {
  const raw = finding && typeof finding === 'object' ? finding : {};
  const norm = normalizeQaBugReportFields(raw);
  const tier =
    cleanBoundedText(raw.tier, 32).toLowerCase() === 'inconvenience'
      ? 'inconvenience'
      : 'blocker';
  const effectiveSurface = norm.surface || inferQaFindingSurface(raw);
  const summaryText =
    norm.summary || norm.title || 'Verified QA defect observed in the live sandbox.';
  const impactText =
    norm.impact ||
    (tier === 'blocker'
      ? 'Functional blocker affecting core workflow reliability.'
      : 'Non-blocking UX or usability friction.');
  const expectedText =
    norm.expected || 'Behavior matches the declared contract without runtime or assertion errors.';
  const actualText =
    norm.actual || norm.evidence || norm.title || '_(see Verified Tool Evidence below)_';
  const reproText =
    norm.repro || 'See Verified Tool Evidence below for the observed probe or action sequence.';
  const evidenceText = norm.evidence || '_(none)_';

  const contextLines = [`- **Tier:** \`${tier}\``];
  if (effectiveSurface) contextLines.push(`- **Surface:** \`${effectiveSurface}\``);
  if (norm.suggestedPriority) {
    contextLines.push(`- **Suggested Priority:** \`${norm.suggestedPriority}\``);
  }
  if (norm.route) contextLines.push(`- **Route:** \`${norm.route}\``);
  if (norm.tool) contextLines.push(`- **Observed Tool:** \`${norm.tool}\``);
  if (norm.moduleId) contextLines.push(`- **Module:** \`${norm.moduleId}\``);
  if (norm.featureId) contextLines.push(`- **Feature:** \`${norm.featureId}\``);
  if (norm.nodeId) contextLines.push(`- **Tree Node:** \`${norm.nodeId}\``);
  contextLines.push(`- **Occurrences:** ${norm.occurrenceCount}`);
  const findingId = cleanBoundedText(raw.id, 80);
  if (findingId) contextLines.push(`- **Finding ID:** \`${findingId}\``);
  if (norm.lastSeenRunId) {
    contextLines.push(`- **Last Seen Run ID:** \`${norm.lastSeenRunId}\``);
  }

  const sections = [
    '## Bug Explanation & Impact',
    summaryText,
    '',
    `**Impact:** ${impactText}`,
    '',
    '## Expected vs. Actual',
    `- **Expected:** ${expectedText}`,
    `- **Actual:** ${actualText}`,
    '',
    '## Reproduction Steps',
    reproText,
    '',
    '## Verified Tool Evidence',
    evidenceText,
    '',
    '## QA Context',
    ...contextLines,
  ];

  const triageNote = cleanBoundedText(
    note || raw.triage_note || raw.triageNote || '',
    MAX_FIELD_LEN
  );
  if (triageNote) {
    sections.push('', '## Triage Note', triageNote);
  }

  return sections.join('\n');
}

function normalizeOverrideLabels(rawLabels, defaultLabels) {
  if (rawLabels === undefined || rawLabels === null) {
    return [...defaultLabels];
  }
  let entries;
  if (Array.isArray(rawLabels)) {
    for (let i = 0; i < rawLabels.length; i++) {
      if (typeof rawLabels[i] !== 'string') {
        throw badRequest(`labels[${i}] must be a string.`);
      }
    }
    entries = rawLabels;
  } else if (typeof rawLabels === 'string') {
    if (!rawLabels.trim()) return [...defaultLabels];
    entries = rawLabels.split(',');
  } else {
    throw badRequest('labels must be an array of strings or a comma-separated string.');
  }

  const out = [];
  const seen = new Set();
  for (const item of entries) {
    const clean = item.trim();
    if (!clean) continue;
    if (clean.length > MAX_LABEL_LEN) {
      throw badRequest(`Label "${clean.slice(0, 32)}..." exceeds ${MAX_LABEL_LEN} character limit.`);
    }
    if (seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length > MAX_LABELS) {
      throw badRequest(`labels exceeds maximum of ${MAX_LABELS} unique entries.`);
    }
  }
  return out.length > 0 ? out : [...defaultLabels];
}

/**
 * Validate optional operator overrides and construct the canonical `BUG-NNN` ticket
 * specification for `triageQaFinding(..., { action: 'create_ticket' })`.
 * Throws an Error with `.status = 400` on invalid override values.
 */
export function buildQaFindingTicketSpec(finding = {}, overrides = {}) {
  if (overrides !== null && overrides !== undefined && (typeof overrides !== 'object' || Array.isArray(overrides))) {
    throw badRequest('Ticket overrides must be an object.');
  }
  const ov = overrides || {};
  const raw = finding && typeof finding === 'object' ? finding : {};
  const norm = normalizeQaBugReportFields(raw);
  const tier =
    cleanBoundedText(raw.tier, 32).toLowerCase() === 'inconvenience'
      ? 'inconvenience'
      : 'blocker';

  // Validate title override
  let title = '';
  if (ov.title !== undefined && ov.title !== null) {
    if (typeof ov.title !== 'string') {
      throw badRequest('title must be a string.');
    }
    const trimmed = ov.title.trim();
    if (trimmed.length > MAX_TITLE_LEN) {
      throw badRequest(`title exceeds ${MAX_TITLE_LEN} character limit.`);
    }
    title = trimmed;
  }
  if (!title) {
    title = norm.title || norm.summary || `QA Finding (${tier})`;
  }

  // Validate priority override
  let priority = '';
  if (ov.priority !== undefined && ov.priority !== null && ov.priority !== '') {
    if (typeof ov.priority !== 'string') {
      throw badRequest(
        `Invalid priority. Use one of: ${VALID_PRIORITIES.join(', ')}.`
      );
    }
    const cleanPrio = ov.priority.trim().toLowerCase();
    if (!VALID_PRIORITIES.includes(cleanPrio)) {
      throw badRequest(
        `Invalid priority "${ov.priority}". Use one of: ${VALID_PRIORITIES.join(', ')}.`
      );
    }
    priority = cleanPrio;
  } else {
    priority = norm.suggestedPriority || (tier === 'blocker' ? 'high' : 'low');
  }

  // Validate labels override
  const defaultLabels = tier === 'blocker' ? ['qa', 'bug-hunt'] : ['qa', 'ux-friction'];
  const labels = normalizeOverrideLabels(ov.labels, defaultLabels);

  // Validate note override
  let cleanNote = '';
  if (ov.note !== undefined && ov.note !== null) {
    if (typeof ov.note !== 'string') {
      throw badRequest('note must be a string.');
    }
    const trimmedNote = ov.note.trim();
    if (trimmedNote.length > MAX_FIELD_LEN) {
      throw badRequest(`note exceeds ${MAX_FIELD_LEN} character limit.`);
    }
    cleanNote = trimmedNote;
  }

  // Validate dispatchNow (explicit boolean opt-in, default false)
  let dispatchNow = false;
  if (ov.dispatchNow !== undefined && ov.dispatchNow !== null) {
    if (typeof ov.dispatchNow !== 'boolean') {
      throw badRequest('dispatchNow must be a boolean.');
    }
    dispatchNow = ov.dispatchNow;
  }

  // Validate dispatchAction ('orchestrate' | 'plan', default 'orchestrate')
  let dispatchAction = 'orchestrate';
  if (ov.dispatchAction !== undefined && ov.dispatchAction !== null && ov.dispatchAction !== '') {
    if (typeof ov.dispatchAction !== 'string') {
      throw badRequest(
        `Invalid dispatchAction. Use one of: ${QA_BUG_TICKET_DISPATCH_ACTIONS.join(', ')}.`
      );
    }
    const cleanAction = ov.dispatchAction.trim().toLowerCase();
    if (!QA_BUG_TICKET_DISPATCH_ACTIONS.includes(cleanAction)) {
      throw badRequest(
        `Invalid dispatchAction "${ov.dispatchAction}". Use one of: ${QA_BUG_TICKET_DISPATCH_ACTIONS.join(', ')}.`
      );
    }
    dispatchAction = cleanAction;
  }

  const body = formatQaFindingBugTicketBody(raw, { note: cleanNote });
  const dispatchMessage =
    dispatchAction === 'plan'
      ? `Plan a fix for QA finding "${title}" using the structured reproduction steps and verified tool evidence in the ticket description.`
      : `Investigate and fix QA finding "${title}" using the structured reproduction steps and verified tool evidence in the ticket description.`;

  return {
    type: 'bug',
    status: 'todo',
    title,
    priority,
    labels,
    body,
    note: cleanNote,
    dispatchNow,
    dispatchAction,
    dispatchMessage,
  };
}

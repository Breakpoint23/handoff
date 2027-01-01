/**
 * QA Findings Master-Detail & Unified Ticket Generator UI Module (FEAT-108)
 *
 * Pure-ESM, zero-DOM-global, strictly CSP-safe module rendering the
 * `Findings & Tickets` tab:
 * - Left master list with `Open | Ticketed | Triaged` segmented filter,
 *   removable run-filter chip, tier badges, occurrence counts, and surface cues.
 * - Right detail pane with the 4-section structured Bug Report
 *   (Bug Explanation & Impact, Expected vs. Actual, Reproduction Steps,
 *   Verified Tool Evidence) + inline editable Unified Ticket Generator +
 *   secondary triage actions.
 */

import { escapeHtml } from './minimal-views.js';
import { renderIcon } from './icons.js';
import { VALID_PRIORITIES } from '../markdown-core.js';

export const QA_FINDING_SEGMENTS = Object.freeze([
  Object.freeze({ id: 'open', label: 'Open' }),
  Object.freeze({ id: 'ticketed', label: 'Ticketed' }),
  Object.freeze({ id: 'triaged', label: 'Triaged' }),
]);

const OPEN_STATUSES = new Set(['open', 'reverify_requested']);
const TRIAGED_STATUSES = new Set(['dismissed', 'intended_behavior', 'resolved']);

export function classifyFindingSegment(finding) {
  if (!finding || typeof finding !== 'object') return 'open';
  const status = String(finding.status || 'open').trim().toLowerCase();
  if (OPEN_STATUSES.has(status)) return 'open';
  if (status === 'ticket_created' || (finding.linked_item_id && !TRIAGED_STATUSES.has(status))) {
    return 'ticketed';
  }
  if (TRIAGED_STATUSES.has(status)) return 'triaged';
  return 'open';
}

function inferFindingSurface(finding) {
  if (!finding || typeof finding !== 'object') return '';
  const explicit = String(finding.surface || '').trim().toLowerCase();
  if (explicit) return explicit;
  const tool = String(finding.tool || '').trim().toLowerCase();
  if (tool.startsWith('qa_browser_')) return 'ui';
  if (tool === 'qa_mcp_probe') return 'mcp';
  if (tool === 'qa_http_probe' || tool === 'qa_http_fuzz' || tool === 'qa_sse_probe') {
    return 'api';
  }
  if (tool === 'qa_sandbox_logs') return 'engine';
  const route = String(finding.route || '').trim();
  if (/^\/api(?:\/|$)/i.test(route)) return 'api';
  if (route.startsWith('/')) return 'ui';
  return '';
}

function matchesRunId(finding, runId) {
  const clean = String(runId || '').trim();
  if (!clean) return true;
  return (
    String(finding?.run_id || '').trim() === clean ||
    String(finding?.last_seen_run_id || '').trim() === clean
  );
}

/**
 * Filter persisted QA findings by optional run ID and triage segment (`open` | `ticketed` | `triaged`).
 * Sorts Confirmed Blockers ahead of UX Inconveniences, then by occurrence count descending.
 */
export function filterQaFindings(findings = [], { segment = 'open', runId = '' } = {}) {
  const list = Array.isArray(findings) ? findings : [];
  const validSeg = QA_FINDING_SEGMENTS.some((s) => s.id === segment) ? segment : 'open';
  return list
    .filter((f) => f && typeof f === 'object' && matchesRunId(f, runId))
    .filter((f) => classifyFindingSegment(f) === validSeg)
    .sort((a, b) => {
      const tierRank = (x) => (x.tier === 'blocker' ? 0 : 1);
      const diffTier = tierRank(a) - tierRank(b);
      if (diffTier !== 0) return diffTier;
      const occA = Number(a.occurrence_count || 1);
      const occB = Number(b.occurrence_count || 1);
      if (occB !== occA) return occB - occA;
      return String(b.updated_at || b.created_at || '').localeCompare(
        String(a.updated_at || a.created_at || '')
      );
    });
}

/**
 * Compute default editable Ticket Generator fields matching backend `buildQaFindingTicketSpec`.
 */
export function computeDefaultTicketDraft(finding = {}) {
  const f = finding && typeof finding === 'object' ? finding : {};
  const tier = String(f.tier || '').trim().toLowerCase() === 'inconvenience' ? 'inconvenience' : 'blocker';
  const suggested = String(f.suggested_priority || f.suggestedPriority || '').trim().toLowerCase();
  const priority = VALID_PRIORITIES.includes(suggested)
    ? suggested
    : tier === 'blocker'
      ? 'high'
      : 'low';
  const title = String(f.title || f.summary || `QA Finding (${tier})`).trim();
  const labels = tier === 'blocker' ? 'qa, bug-hunt' : 'qa, ux-friction';
  const note = String(f.triage_note || f.triageNote || '').trim();
  return {
    title,
    priority,
    labels,
    note,
    dispatchNow: false,
    dispatchAction: 'orchestrate',
  };
}

function statusPillTone(status) {
  const st = String(status || 'open').trim().toLowerCase();
  if (st === 'open') return 'qa-pill-danger';
  if (st === 'reverify_requested') return 'qa-pill-warn';
  if (st === 'ticket_created') return 'qa-pill-accent';
  return 'qa-pill-ok';
}

function renderStructuredBugReportHtml(finding) {
  const tier = finding.tier === 'inconvenience' ? 'inconvenience' : 'blocker';
  const surface = inferFindingSurface(finding);
  const occurrences = Math.max(1, Math.floor(Number(finding.occurrence_count || 1) || 1));
  const summaryText =
    String(finding.summary || '').trim() ||
    String(finding.title || '').trim() ||
    'Verified QA defect observed in the live sandbox.';
  const impactText =
    String(finding.impact || '').trim() ||
    (tier === 'blocker'
      ? 'Functional blocker affecting core workflow reliability.'
      : 'Non-blocking UX or usability friction.');
  const expectedText =
    String(finding.expected || '').trim() ||
    'Behavior matches the declared contract without runtime or assertion errors.';
  const actualText =
    String(finding.actual || '').trim() ||
    String(finding.evidence || '').trim() ||
    String(finding.title || '').trim() ||
    'See verified tool evidence below.';
  const reproText = String(finding.repro || '').trim();
  const evidenceText = String(finding.evidence || '').trim();

  const contextPills = [
    finding.tool ? `<code class="qa-code-chip">tool: ${escapeHtml(finding.tool)}</code>` : '',
    finding.route ? `<code class="qa-code-chip">route: ${escapeHtml(finding.route)}</code>` : '',
    surface ? `<span class="qa-pill qa-pill-muted">surface: ${escapeHtml(surface)}</span>` : '',
    `<span class="qa-pill qa-pill-muted">seen ×${occurrences}</span>`,
    finding.node_id ? `<code class="qa-code-chip">${escapeHtml(finding.node_id)}</code>` : '',
  ]
    .filter(Boolean)
    .join('');

  return `
    <div class="qa-bug-report">
      <section class="qa-bug-section">
        <div class="qa-inspector-heading">Bug Explanation &amp; Impact</div>
        <p class="qa-bug-copy">${escapeHtml(summaryText)}</p>
        <p class="qa-bug-impact"><strong>Impact:</strong> ${escapeHtml(impactText)}</p>
      </section>

      <section class="qa-bug-section">
        <div class="qa-inspector-heading">Expected vs. Actual</div>
        <div class="qa-bug-compare">
          <div class="qa-bug-compare-card">
            <span class="qa-finding-block-label">Expected</span>
            <p class="qa-bug-copy">${escapeHtml(expectedText)}</p>
          </div>
          <div class="qa-bug-compare-card qa-bug-compare-actual">
            <span class="qa-finding-block-label">Actual</span>
            <p class="qa-bug-copy">${escapeHtml(actualText)}</p>
          </div>
        </div>
      </section>

      <section class="qa-bug-section">
        <div class="qa-inspector-heading">Reproduction Steps</div>
        ${
          reproText
            ? `<pre class="qa-evidence-pre">${escapeHtml(reproText)}</pre>`
            : '<p class="muted small">See verified tool evidence below for the observed probe sequence.</p>'
        }
      </section>

      <section class="qa-bug-section">
        <div class="qa-inspector-heading">Verified Tool Evidence</div>
        ${contextPills ? `<div class="qa-chip-list">${contextPills}</div>` : ''}
        ${
          evidenceText
            ? `<pre class="qa-evidence-pre">${escapeHtml(evidenceText)}</pre>`
            : '<p class="muted small">No raw tool payload recorded.</p>'
        }
      </section>
    </div>
  `;
}

function renderTicketGeneratorHtml(finding, { draft = null, projectSlug = '' }) {
  if (finding.linked_item_id) {
    const noteHtml = finding.triage_note
      ? `<p class="muted small qa-ticket-linked-note"><strong>Triage note:</strong> ${escapeHtml(finding.triage_note)}</p>`
      : '';
    return `
      <section class="qa-ticket-generator qa-ticket-linked" aria-label="Linked Bug Ticket">
        <div class="qa-ticket-linked-row">
          <div class="qa-ticket-linked-copy">
            <span class="qa-pill qa-pill-ok">${renderIcon('check', { size: 12 })} Ticket Created</span>
            <strong>${escapeHtml(finding.linked_item_id)}</strong>
            <span class="muted small">Linked directly from QA Workbench — no duplicate approval proposal created.</span>
          </div>
          <button type="button" class="btn btn-primary btn-xs" data-qa-open-item="${escapeHtml(finding.linked_item_id)}">
            ${renderIcon('bug', { size: 12 })} Open ${escapeHtml(finding.linked_item_id)}
          </button>
        </div>
        ${noteHtml}
      </section>
    `;
  }

  const defaults = computeDefaultTicketDraft(finding);
  const current = {
    title: draft?.title !== undefined ? draft.title : defaults.title,
    priority: VALID_PRIORITIES.includes(draft?.priority) ? draft.priority : defaults.priority,
    labels: draft?.labels !== undefined ? draft.labels : defaults.labels,
    note: draft?.note !== undefined ? draft.note : defaults.note,
    dispatchNow: Boolean(draft?.dispatchNow),
    dispatchAction: draft?.dispatchAction === 'plan' ? 'plan' : 'orchestrate',
  };

  const priorityOptionsHtml = VALID_PRIORITIES.map((p) => {
    const selected = current.priority === p ? ' selected' : '';
    const label = p.charAt(0).toUpperCase() + p.slice(1);
    return `<option value="${escapeHtml(p)}"${selected}>${escapeHtml(label)}</option>`;
  }).join('');

  return `
    <section class="qa-ticket-generator" aria-label="Unified Ticket Generator">
      <div class="qa-inspector-heading">${renderIcon('bug', { size: 13 })} Unified Ticket Generator</div>
      <form
        class="qa-ticket-form"
        data-qa-ticket-form="true"
        data-qa-finding-id="${escapeHtml(finding.id)}"
        data-qa-project="${escapeHtml(projectSlug)}"
      >
        <div class="qa-ticket-field">
          <label class="qa-ticket-label" for="qaTicketTitle">Ticket Title</label>
          <input
            id="qaTicketTitle"
            type="text"
            name="title"
            class="qa-ticket-input"
            data-qa-ticket-field="title"
            value="${escapeHtml(current.title)}"
            maxlength="300"
            required
          />
        </div>

        <div class="qa-ticket-row">
          <div class="qa-ticket-field">
            <label class="qa-ticket-label" for="qaTicketPriority">Priority</label>
            <select
              id="qaTicketPriority"
              name="priority"
              class="qa-ticket-select"
              data-qa-ticket-field="priority"
            >
              ${priorityOptionsHtml}
            </select>
          </div>

          <div class="qa-ticket-field qa-ticket-field-grow">
            <label class="qa-ticket-label" for="qaTicketLabels">Labels (comma-separated)</label>
            <input
              id="qaTicketLabels"
              type="text"
              name="labels"
              class="qa-ticket-input"
              data-qa-ticket-field="labels"
              value="${escapeHtml(current.labels)}"
              placeholder="qa, bug-hunt"
            />
          </div>
        </div>

        <div class="qa-ticket-field">
          <label class="qa-ticket-label" for="qaTicketNote">Triage Note (optional)</label>
          <textarea
            id="qaTicketNote"
            name="note"
            rows="2"
            class="qa-ticket-textarea"
            data-qa-ticket-field="note"
            placeholder="Add extra operator context, root-cause hint, or reproduction constraint…"
          >${escapeHtml(current.note)}</textarea>
        </div>

        <div class="qa-ticket-dispatch-row">
          <label class="qa-ticket-checkbox-label">
            <input
              type="checkbox"
              name="dispatchNow"
              data-qa-ticket-field="dispatchNow"
              ${current.dispatchNow ? 'checked' : ''}
            />
            <span>Create &amp; Dispatch immediately</span>
          </label>
          <select
            name="dispatchAction"
            class="qa-ticket-select qa-ticket-dispatch-select"
            data-qa-ticket-field="dispatchAction"
            aria-label="Dispatch workflow action"
            ${current.dispatchNow ? '' : 'disabled'}
          >
            <option value="orchestrate"${current.dispatchAction === 'orchestrate' ? ' selected' : ''}>Orchestrate</option>
            <option value="plan"${current.dispatchAction === 'plan' ? ' selected' : ''}>Plan First</option>
          </select>
        </div>

        <div class="qa-ticket-submit-row">
          <span class="muted small">Creates a structured <code>BUG-NNN</code> ticket directly on the board.</span>
          <button type="submit" class="btn btn-primary btn-xs">
            ${renderIcon('bug', { size: 12 })} ${current.dispatchNow ? 'Create &amp; Dispatch Bug Ticket' : 'Create Bug Ticket'}
          </button>
        </div>
      </form>
    </section>
  `;
}

/**
 * Render the master-detail Findings & Tickets workbench pane.
 */
export function renderFindingsMasterDetailHtml({
  findings = [],
  selectedFindingId = '',
  segment = 'open',
  runFilterId = '',
  draft = null,
  draftsByFinding = null,
  qaPluginsEnabled = true,
  projectSlug = '',
} = {}) {
  const allList = Array.isArray(findings) ? findings.filter((f) => f && typeof f === 'object') : [];
  const cleanRunFilter = String(runFilterId || '').trim();
  const runScoped = cleanRunFilter ? allList.filter((f) => matchesRunId(f, cleanRunFilter)) : allList;

  const countsBySegment = { open: 0, ticketed: 0, triaged: 0 };
  for (const f of runScoped) {
    countsBySegment[classifyFindingSegment(f)] += 1;
  }

  const activeSegment = QA_FINDING_SEGMENTS.some((s) => s.id === segment) ? segment : 'open';
  const filtered = filterQaFindings(allList, { segment: activeSegment, runId: cleanRunFilter });
  const selectedFinding =
    filtered.find((f) => f.id === selectedFindingId) || filtered[0] || null;
  const activeDraft =
    draft ||
    (selectedFinding && draftsByFinding && typeof draftsByFinding === 'object'
      ? draftsByFinding[selectedFinding.id] || null
      : null);

  const segmentsHtml = QA_FINDING_SEGMENTS.map((seg) => {
    const active = seg.id === activeSegment;
    const count = countsBySegment[seg.id] || 0;
    return `
      <button
        type="button"
        class="qa-seg-btn ${active ? 'is-active' : ''}"
        role="tab"
        aria-selected="${active ? 'true' : 'false'}"
        data-qa-findings-segment="${escapeHtml(seg.id)}"
      >
        <span>${escapeHtml(seg.label)}</span>
        <span class="qa-pill ${seg.id === 'open' && count > 0 ? 'qa-pill-danger' : 'qa-pill-muted'}">${count}</span>
      </button>
    `;
  }).join('');

  const runChipHtml = cleanRunFilter
    ? `<div class="qa-active-filters">
        <span class="qa-active-chip">
          <span>Run: <code>${escapeHtml(cleanRunFilter.slice(0, 12))}</code></span>
          <button type="button" class="qa-active-chip-clear" data-qa-clear-run-filter="true" aria-label="Clear run filter">${renderIcon('x', { size: 11 })}</button>
        </span>
      </div>`
    : '';

  const masterListHtml =
    filtered.length > 0
      ? `<div class="qa-findings-list" role="listbox" aria-label="QA Findings list">
          ${filtered
            .map((f) => {
              const isSelected = selectedFinding && f.id === selectedFinding.id;
              const isBlocker = f.tier === 'blocker';
              const occ = Math.max(1, Math.floor(Number(f.occurrence_count || 1) || 1));
              const surface = inferFindingSurface(f);
              const showStatus = f.status && f.status !== 'open' && f.status !== 'ticket_created';
              return `
                <button
                  type="button"
                  class="qa-finding-list-item ${isSelected ? 'is-selected' : ''}"
                  role="option"
                  aria-selected="${isSelected ? 'true' : 'false'}"
                  data-qa-select-finding="${escapeHtml(f.id)}"
                >
                  <div class="qa-finding-list-top">
                    <span class="qa-pill ${isBlocker ? 'qa-pill-danger' : 'qa-pill-warn'}">${isBlocker ? 'Blocker' : 'UX'}</span>
                    ${occ > 1 ? `<span class="qa-pill qa-pill-muted" title="Observed across ${occ} QA runs">×${occ}</span>` : ''}
                    ${f.linked_item_id ? `<span class="qa-pill qa-pill-accent">${escapeHtml(f.linked_item_id)}</span>` : ''}
                    ${showStatus ? `<span class="qa-pill ${statusPillTone(f.status)}">${escapeHtml(f.status)}</span>` : ''}
                  </div>
                  <div class="qa-finding-list-title">${escapeHtml(f.title || 'Untitled finding')}</div>
                  <div class="qa-finding-list-meta muted small">
                    ${surface ? `<span>${escapeHtml(surface)}</span>` : ''}
                    ${f.route ? `<code class="qa-inline-code">${escapeHtml(f.route)}</code>` : f.node_id ? `<code class="qa-inline-code">${escapeHtml(f.node_id)}</code>` : ''}
                  </div>
                </button>
              `;
            })
            .join('')}
        </div>`
      : `<div class="qa-empty-card">
          ${renderIcon('check', { size: 18 })}
          <div class="qa-empty-title">No ${escapeHtml(activeSegment)} findings${cleanRunFilter ? ' in this run' : ''}</div>
          <p class="muted small">${
            allList.length === 0
              ? 'Proof-or-Silence verified findings from Bug Hunts and Stage QA runs appear here.'
              : cleanRunFilter
                ? 'Clear the run filter or switch segments to view other findings.'
                : 'Switch segments above to inspect ticketed or triaged findings.'
          }</p>
        </div>`;

  let detailHtml = '';
  if (selectedFinding) {
    const isBlocker = selectedFinding.tier === 'blocker';
    const isClosed = TRIAGED_STATUSES.has(String(selectedFinding.status || '').trim().toLowerCase());
    const jumpNodeId =
      selectedFinding.node_id ||
      (selectedFinding.module_id && selectedFinding.feature_id
        ? `${selectedFinding.module_id}/${selectedFinding.feature_id}`
        : selectedFinding.module_id || '');
    const occ = Math.max(1, Math.floor(Number(selectedFinding.occurrence_count || 1) || 1));

    detailHtml = `
      <article class="qa-finding-detail-card" data-qa-finding-id="${escapeHtml(selectedFinding.id)}">
        <div class="qa-finding-detail-head">
          <div class="qa-finding-title-wrap">
            <div class="qa-finding-badges">
              <span class="qa-pill ${isBlocker ? 'qa-pill-danger' : 'qa-pill-warn'}">${isBlocker ? 'Confirmed Blocker' : 'UX Inconvenience'}</span>
              <span class="qa-pill ${statusPillTone(selectedFinding.status)}">${escapeHtml(selectedFinding.status || 'open')}</span>
              ${occ > 1 ? `<span class="qa-pill qa-pill-muted">×${occ} occurrences</span>` : ''}
            </div>
            <h3 class="qa-finding-detail-title">${escapeHtml(selectedFinding.title || 'Untitled finding')}</h3>
          </div>
          <div class="qa-finding-links">
            ${
              jumpNodeId
                ? `<button type="button" class="btn btn-ghost btn-xs" data-qa-jump-node="${escapeHtml(jumpNodeId)}">${renderIcon('map', { size: 11 })} Jump to Tree</button>`
                : ''
            }
          </div>
        </div>

        ${renderStructuredBugReportHtml(selectedFinding)}

        ${renderTicketGeneratorHtml(selectedFinding, { draft: activeDraft, projectSlug })}

        <div class="qa-finding-secondary-actions">
          <button
            type="button"
            class="btn btn-ghost btn-xs"
            data-qa-triage-id="${escapeHtml(selectedFinding.id)}"
            data-qa-triage-action="reverify"
            ${qaPluginsEnabled ? '' : 'disabled title="QA plugins disabled"'}
          >${renderIcon('refresh-cw', { size: 11 })} Re-verify</button>
          <button
            type="button"
            class="btn btn-ghost btn-xs"
            data-qa-triage-id="${escapeHtml(selectedFinding.id)}"
            data-qa-triage-action="mark_intended_behavior"
          >${renderIcon('check', { size: 11 })} Mark Intended Behavior</button>
          ${
            isClosed
              ? `<button type="button" class="btn btn-ghost btn-xs" data-qa-triage-id="${escapeHtml(selectedFinding.id)}" data-qa-triage-action="reopen">Reopen</button>`
              : `<button type="button" class="btn btn-ghost btn-xs" data-qa-triage-id="${escapeHtml(selectedFinding.id)}" data-qa-triage-action="dismiss">${renderIcon('x', { size: 11 })} Dismiss</button>`
          }
        </div>
      </article>
    `;
  } else {
    detailHtml = `
      <div class="qa-empty-card qa-findings-detail-empty">
        ${renderIcon('bug', { size: 20 })}
        <div class="qa-empty-title">Select a finding to inspect</div>
        <p class="muted small">Inspect structured reproduction evidence and generate a linked bug ticket without leaving the QA Workbench.</p>
      </div>
    `;
  }

  return `
    <div class="qa-findings-layout" data-qa-findings-view="true">
      <aside class="qa-findings-master" aria-label="QA Findings List">
        <div class="qa-findings-master-head">
          <div class="qa-seg-control" role="tablist" aria-label="Filter findings by status">
            ${segmentsHtml}
          </div>
          ${runChipHtml}
        </div>
        <div class="qa-findings-master-scroll">
          ${masterListHtml}
        </div>
      </aside>
      <section class="qa-findings-detail" aria-label="Bug Report and Ticket Generator">
        ${detailHtml}
      </section>
    </div>
  `;
}

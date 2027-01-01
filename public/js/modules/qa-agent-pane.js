/**
 * Dedicated QA Agent Pane Module (FEAT-108)
 *
 * Pure-ESM, zero-DOM-global, strictly CSP-safe renderer for the `QA Agent` tab:
 * - Bound exclusively to the per-project `QA-<SLUG>` channel (isolated from `AGENT-<SLUG>`).
 * - Compact "Ask QA Agent / Run Targeted Check" launcher with collapsible
 *   module & lens scope bar, gracefully disabled when `qaPlugins=false`.
 * - Deduplicated live + persisted `QA-<SLUG>` activity/message feed.
 * - Run History cards whose finding-count pills link directly into
 *   `Findings & Tickets` filtered to that run.
 */

import { escapeHtml } from './minimal-views.js';
import { renderIcon } from './icons.js';

function formatShortTime(iso) {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

/**
 * Merge persisted `QA-<SLUG>` messages with live SSE feed entries,
 * deduplicating by message `id` so SSE events never duplicate persisted rows.
 */
export function mergeQaAgentMessages(qaMessages = [], liveFeed = []) {
  const out = [];
  const seenIds = new Set();

  for (const m of Array.isArray(qaMessages) ? qaMessages : []) {
    if (!m || typeof m !== 'object') continue;
    const text = String(m.content || m.text || '').trim();
    if (!text) continue;
    const id = m.id !== undefined && m.id !== null ? String(m.id) : '';
    if (id && seenIds.has(id)) continue;
    if (id) seenIds.add(id);
    out.push({
      id,
      sender: String(m.sender_name || m.sender_type || 'QA Agent'),
      kind: String(m.kind || 'text'),
      text,
      at: m.created_at || m.at || '',
    });
  }

  for (const ev of Array.isArray(liveFeed) ? liveFeed : []) {
    if (!ev || typeof ev !== 'object') continue;
    const text = String(ev.text || ev.content || '').trim();
    if (!text) continue;
    const id = ev.id !== undefined && ev.id !== null ? String(ev.id) : '';
    if (id && seenIds.has(id)) continue;
    if (id) seenIds.add(id);
    out.push({
      id,
      sender: String(ev.sender || 'QA Agent'),
      kind: String(ev.kind || 'status'),
      text,
      at: ev.at || '',
    });
  }

  return out.slice(-40);
}

function countFindingsForRun(runId, findings = []) {
  const cleanRunId = String(runId || '').trim();
  if (!cleanRunId) return 0;
  let count = 0;
  for (const f of Array.isArray(findings) ? findings : []) {
    if (!f || typeof f !== 'object') continue;
    if (
      String(f.run_id || '').trim() === cleanRunId ||
      String(f.last_seen_run_id || '').trim() === cleanRunId
    ) {
      count += 1;
    }
  }
  return count;
}

/**
 * Render the dedicated `QA Agent` tab bound exclusively to `QA-<SLUG>`.
 */
export function renderQaAgentPaneHtml({
  qaAgentItemId = '',
  qaMessages = [],
  liveFeed = [],
  runs = [],
  findings = [],
  allModules = [],
  selectedModules = [],
  selectedLenses = [],
  lenses = [],
  composerText = '',
  scopeOpen = false,
  isLiveRunning = false,
  qaPluginsEnabled = true,
  projectSlug = '',
} = {}) {
  const channelLabel = String(qaAgentItemId || (projectSlug ? `QA-${projectSlug.toUpperCase()}` : 'QA-AGENT'));
  const selectedModSet = new Set(Array.isArray(selectedModules) ? selectedModules : []);
  const selectedLensSet = new Set(Array.isArray(selectedLenses) ? selectedLenses : []);
  const scopeCount = selectedModSet.size + selectedLensSet.size;

  const moduleChipsHtml =
    Array.isArray(allModules) && allModules.length > 0
      ? allModules
          .map((m) => {
            const active = selectedModSet.has(m.id);
            return `<button type="button" class="qa-chip-toggle ${active ? 'is-active' : ''}" data-qa-toggle-composer-module="${escapeHtml(m.id)}" aria-pressed="${active ? 'true' : 'false'}">${escapeHtml(m.name)}</button>`;
          })
          .join('')
      : '<span class="muted small">All configured surfaces</span>';

  const lensChipsHtml = (Array.isArray(lenses) ? lenses : [])
    .map((l) => {
      const active = selectedLensSet.has(l.id);
      return `<button type="button" class="qa-chip-toggle ${active ? 'is-active' : ''}" data-qa-toggle-composer-lens="${escapeHtml(l.id)}" aria-pressed="${active ? 'true' : 'false'}" title="${escapeHtml(l.label)}">${escapeHtml(l.shortLabel || l.label)}</button>`;
    })
    .join('');

  const scopePanelHtml = scopeOpen
    ? `<div class="qa-agent-scope-drawer" data-qa-agent-scope-drawer="true">
        <div class="qa-composer-chips-row">
          <span class="qa-composer-chips-label">Modules</span>
          <div class="qa-chip-list">${moduleChipsHtml}</div>
        </div>
        <div class="qa-composer-chips-row">
          <span class="qa-composer-chips-label">Lenses</span>
          <div class="qa-chip-list">${lensChipsHtml}</div>
        </div>
      </div>`
    : '';

  const mergedFeed = mergeQaAgentMessages(qaMessages, liveFeed);
  const feedHtml =
    mergedFeed.length > 0
      ? `<div class="qa-live-feed" data-qa-agent-feed="true">
          ${mergedFeed
            .map(
              (ev) => `
                <div class="qa-feed-entry qa-feed-${escapeHtml(ev.kind || 'status')}">
                  <div class="qa-feed-meta">
                    <strong>${escapeHtml(ev.sender)}</strong>
                    <span class="muted small">${escapeHtml(formatShortTime(ev.at))}</span>
                  </div>
                  <div class="qa-feed-body">${escapeHtml(ev.text)}</div>
                </div>
              `
            )
            .join('')}
        </div>`
      : `<div class="qa-empty-card">
          ${renderIcon('sparkles', { size: 18 })}
          <div class="qa-empty-title">No ${escapeHtml(channelLabel)} activity yet</div>
          <p class="muted small">Launch a Bug Hunt or targeted verification check above to stream live QA turns here.</p>
        </div>`;

  const runsList = Array.isArray(runs) ? runs : [];
  const runsHtml =
    runsList.length > 0
      ? `<div class="qa-runs-list">
          ${runsList
            .map((run) => {
              const verdict = String(run.verdict || '').toUpperCase();
              const verdictTone =
                verdict === 'FAIL'
                  ? 'qa-pill-danger'
                  : verdict === 'PASS_WITH_NOTES'
                    ? 'qa-pill-warn'
                    : 'qa-pill-ok';
              const modeLabel = run.mode === 'bug_hunt' ? 'Bug Hunt' : 'Stage QA';
              const covSummaryText = run.coverage_summary?.summary || '';
              const scopeMods = Array.isArray(run.scope_module_ids) ? run.scope_module_ids : [];
              const runFindingsCount = countFindingsForRun(run.id, findings);
              const showTicketLink =
                run.item_id &&
                !String(run.item_id).toUpperCase().startsWith('QA-') &&
                !String(run.item_id).toUpperCase().startsWith('AGENT-');

              return `
                <article class="qa-run-card" data-qa-run-id="${escapeHtml(run.id)}">
                  <div class="qa-run-head">
                    <div class="qa-run-badges">
                      <span class="qa-pill qa-pill-accent">${escapeHtml(modeLabel)}</span>
                      <span class="qa-pill ${verdictTone}">${escapeHtml(verdict || 'UNKNOWN')}</span>
                      ${run.branch ? `<code class="qa-inline-code">${escapeHtml(run.branch)}</code>` : ''}
                    </div>
                    <div class="qa-run-meta muted small">
                      <button
                        type="button"
                        class="qa-run-findings-link ${runFindingsCount > 0 ? 'has-findings' : ''}"
                        data-qa-filter-run-findings="${escapeHtml(run.id)}"
                        title="Filter Findings & Tickets to this QA run"
                      >
                        ${renderIcon('bug', { size: 11 })} ${runFindingsCount} finding${runFindingsCount === 1 ? '' : 's'}
                      </button>
                      ${showTicketLink ? `<button type="button" class="btn btn-ghost btn-xs" data-qa-open-item="${escapeHtml(run.item_id)}">${escapeHtml(run.item_id)}</button>` : ''}
                      <span>${renderIcon('clock', { size: 11 })} ${escapeHtml(formatShortTime(run.completed_at || run.created_at))}</span>
                    </div>
                  </div>
                  ${run.summary ? `<p class="qa-run-summary">${escapeHtml(run.summary)}</p>` : ''}
                  <div class="qa-run-details muted small">
                    ${scopeMods.length > 0 ? `<span>Modules: <code>${escapeHtml(scopeMods.join(', '))}</code></span>` : '<span>Scope: full manifest</span>'}
                    ${covSummaryText ? `<span>· ${escapeHtml(covSummaryText)}</span>` : ''}
                  </div>
                </article>
              `;
            })
            .join('')}
        </div>`
      : '<p class="muted small">No persisted QA runs yet. Run a Bug Hunt or targeted check to record run history.</p>';

  return `
    <div class="qa-agent-layout" data-qa-agent-pane="true" data-qa-agent-channel="${escapeHtml(channelLabel)}">
      <div class="qa-agent-primary">
        <form class="qa-composer-card" data-qa-composer-form="true" data-qa-project="${escapeHtml(projectSlug)}">
          <div class="qa-agent-launcher-head">
            <div class="qa-agent-launcher-title">
              <span class="qa-inspector-heading">${renderIcon('sparkles', { size: 13 })} Ask QA Agent / Run Targeted Check</span>
              <span class="qa-status-pill ${isLiveRunning ? 'is-running' : ''}">
                <span class="qa-status-dot" aria-hidden="true"></span>
                <code>${escapeHtml(channelLabel)}</code>
                <span>${isLiveRunning ? 'Running' : 'Idle'}</span>
              </span>
            </div>
            <button
              type="button"
              class="btn btn-ghost btn-xs"
              data-qa-toggle-scope="true"
              aria-expanded="${scopeOpen ? 'true' : 'false'}"
            >
              ${renderIcon(scopeOpen ? 'chevron-down' : 'chevron-right', { size: 12 })}
              ${scopeCount > 0 ? `Scope (${scopeCount})` : 'Scope: All'}
            </button>
          </div>
          ${scopePanelHtml}
          <textarea
            class="qa-composer-input"
            name="prompt"
            rows="2"
            data-qa-composer-input="true"
            placeholder="Describe a regression to verify, edge case to probe, or module to test in the QA sandbox…"
            aria-label="QA agent focus instruction"
            ${qaPluginsEnabled ? '' : 'disabled'}
          >${escapeHtml(composerText)}</textarea>
          <div class="qa-composer-foot">
            <span class="muted small">${
              qaPluginsEnabled
                ? `Sandboxed live QA verification turn on ${escapeHtml(channelLabel)} (isolated from Project Agent).`
                : 'Disabled because qaPlugins is turned off in server security profile.'
            }</span>
            <button type="submit" class="btn btn-primary btn-xs" ${qaPluginsEnabled ? '' : 'disabled'}>
              ${renderIcon('play', { size: 11 })} Run Targeted Check
            </button>
          </div>
        </form>

        <section class="qa-agent-feed-card" aria-label="Live QA Agent Stream">
          <div class="qa-inspector-heading">${renderIcon('message-square', { size: 13 })} Live ${escapeHtml(channelLabel)} Stream (${mergedFeed.length})</div>
          ${feedHtml}
        </section>
      </div>

      <aside class="qa-agent-history" aria-label="QA Run History">
        <div class="qa-inspector-heading">${renderIcon('clock', { size: 13 })} Run History (${runsList.length})</div>
        ${runsHtml}
      </aside>
    </div>
  `;
}

/**
 * Merge Visual Change Map UI & Plan-vs-Diff Drift Check (FEAT-047):
 * - Compact layer summary pills for inline Merge cards
 * - Full Layered Change Map panel (proportional stacked bar, automated risk callouts,
 *   layer filter tabs, per-file +/- gauges, and click-to-expand syntax-highlighted diff hunks)
 * - Plan-vs-Diff drift cross-check against authoritative approved `flow-diff` plan nodes
 * - CSP-compliant delegated event handlers (zero inline on* attributes)
 */

import { escapeHtml } from './minimal-views.js';
import { highlightDiffCode } from '../markdown-preview.js';
import { parseFlowDiffSpec } from './visual-preview.js';

export const CHANGE_MAP_LAYER_META = Object.freeze([
  { key: 'schema', label: 'Schema', short: 'SQL' },
  { key: 'backend', label: 'Backend', short: 'API' },
  { key: 'frontend', label: 'Frontend', short: 'UI' },
  { key: 'tests', label: 'Tests', short: 'Test' },
  { key: 'config', label: 'Config', short: 'Cfg' },
]);

const boundChangeMapContainers = new WeakSet();

export function normalizeDriftPath(rawPath) {
  let clean = String(rawPath ?? '').trim();
  if (!clean) return '';
  // Strip optional line anchor suffixes like :42 or #L10-L20
  clean = clean.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?::\d+)?$/, '');
  clean = clean.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  while (clean.startsWith('./')) clean = clean.slice(2);
  while (clean.startsWith('/')) clean = clean.slice(1);
  return clean;
}

/**
 * Deterministic line-based scanner that extracts all fenced `flow-diff` blocks
 * from markdown text and returns normalized `{ path, status, label, kind }` entries
 * for nodes declaring a `file` path.
 */
export function extractFlowDiffFilesFromMarkdown(markdownText) {
  const text = String(markdownText || '');
  if (!text || !text.includes('flow-diff')) return [];

  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const results = [];
  let inFlowDiff = false;
  let fenceChar = '`';
  let fenceLen = 3;
  let buf = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inFlowDiff) {
      const openMatch = line.match(/^\s*(`{3,}|~{3,})\s*flow-diff(?:\s|$)/i);
      if (openMatch) {
        inFlowDiff = true;
        fenceChar = openMatch[1][0];
        fenceLen = openMatch[1].length;
        buf = [];
      }
      continue;
    }

    const trimmed = line.trim();
    const isClose =
      trimmed.length >= fenceLen &&
      trimmed[0] === fenceChar &&
      trimmed.split('').every((ch) => ch === fenceChar);

    if (isClose) {
      const parsed = parseFlowDiffSpec(buf.join('\n'));
      if (parsed.ok && Array.isArray(parsed.spec?.nodes)) {
        for (const node of parsed.spec.nodes) {
          const normPath = normalizeDriftPath(node.file);
          if (!normPath) continue;
          results.push({
            path: normPath,
            status: node.status || 'unchanged',
            label: node.label || normPath,
            kind: node.kind || 'process',
          });
        }
      }
      inFlowDiff = false;
      buf = [];
    } else {
      buf.push(line);
    }
  }

  return results;
}

function dedupePlannedFiles(entries) {
  const byPath = new Map();
  const statusPriority = { added: 3, modified: 3, removed: 2, unchanged: 1 };
  for (const item of entries || []) {
    if (!item?.path) continue;
    const prev = byPath.get(item.path);
    if (!prev || (statusPriority[item.status] || 0) > (statusPriority[prev.status] || 0)) {
      byPath.set(item.path, item);
    }
  }
  return Array.from(byPath.values());
}

/**
 * Extract planned `flow-diff` node file paths from an item's authoritative approved plan.
 *
 * Strictly excludes `flow-diff` blocks from `rejected`, `dismissed`, `superseded`, or `pending`
 * `plan` proposals, their linked `approval_request` chat messages, and unapproved `kind: 'plan'`
 * agent messages.
 */
export function extractPlanFlowDiffFiles(messages = [], proposals = []) {
  const msgList = Array.isArray(messages) ? messages : [];
  const propList = Array.isArray(proposals) ? proposals : [];

  // 1. Authoritative source: newest approved `plan` proposal
  const approvedPlans = propList
    .filter((p) => p && p.mode === 'plan' && p.status === 'approved')
    .sort(
      (a, b) =>
        (Date.parse(b.resolved_at || b.created_at || '') || 0) -
        (Date.parse(a.resolved_at || a.created_at || '') || 0)
    );
  const approvedPlanSessionIds = new Set(
    approvedPlans.map((p) => p.session_id).filter(Boolean)
  );

  for (const planProp of approvedPlans) {
    const payload = planProp.payload || {};
    const linkedApprovalMsg = msgList.find(
      (m) => m && m.kind === 'approval_request' && m.metadata?.proposal_id === planProp.id
    );
    const linkedPlanMsgs = planProp.session_id
      ? msgList.filter((m) => m && m.session_id === planProp.session_id && m.kind === 'plan')
      : [];
    const texts = [
      payload.append_note,
      payload.appendNote,
      payload.plan,
      payload.body,
      planProp.summary,
      linkedApprovalMsg?.content,
      ...linkedPlanMsgs.map((m) => m.content),
    ];
    const extracted = [];
    for (const t of texts) {
      if (t) extracted.push(...extractFlowDiffFilesFromMarkdown(t));
    }
    if (extracted.length > 0) {
      return dedupePlannedFiles(extracted);
    }
  }

  // 2. Fallback: non-approval_request agent/subagent chat messages (newest first),
  // strictly excluding sessions belonging to non-approved plan proposals and any
  // `kind: 'plan'` message not linked to an approved plan proposal.
  const blockedPlanSessionIds = new Set(
    propList
      .filter((p) => p && p.mode === 'plan' && p.status !== 'approved' && p.session_id)
      .map((p) => p.session_id)
  );

  const orderedAgentMsgs = [...msgList]
    .filter((m) => {
      if (!m || !m.content) return false;
      if (m.kind === 'approval_request') return false;
      if (m.sender_type !== 'agent' && m.sender_type !== 'subagent') return false;
      if (m.session_id && blockedPlanSessionIds.has(m.session_id)) return false;
      if (m.kind === 'plan' && (!m.session_id || !approvedPlanSessionIds.has(m.session_id))) {
        return false;
      }
      return true;
    })
    .reverse();

  for (const m of orderedAgentMsgs) {
    const extracted = extractFlowDiffFilesFromMarkdown(m.content);
    if (extracted.length > 0) {
      return dedupePlannedFiles(extracted);
    }
  }

  return [];
}

/**
 * Cross-check an approved plan's `flow-diff` file paths against the git `change_map`.
 * Returns `null` when no planned `flow-diff` files exist.
 */
export function computePlanDrift(changeMap, plannedFiles = []) {
  if (!changeMap || typeof changeMap !== 'object') return null;
  const planned = dedupePlannedFiles(
    (Array.isArray(plannedFiles) ? plannedFiles : []).map((entry) =>
      typeof entry === 'string'
        ? { path: normalizeDriftPath(entry), status: 'modified', label: entry }
        : { ...entry, path: normalizeDriftPath(entry?.path || entry?.file || '') }
    )
  );
  if (planned.length === 0) return null;

  const plannedByPath = new Map(planned.map((p) => [p.path, p]));
  const diffFiles = Array.isArray(changeMap.files) ? changeMap.files : [];
  const diffMatchedPaths = new Set();
  const verifiedFiles = new Set();
  const unplannedFiles = new Set();

  for (const f of diffFiles) {
    const normPath = normalizeDriftPath(f?.path);
    if (!normPath) continue;
    const normOldPath = normalizeDriftPath(f?.oldPath);
    if (plannedByPath.has(normPath)) {
      verifiedFiles.add(normPath);
      diffMatchedPaths.add(normPath);
    } else if (normOldPath && plannedByPath.has(normOldPath)) {
      verifiedFiles.add(normPath);
      diffMatchedPaths.add(normOldPath);
    } else {
      unplannedFiles.add(normPath);
    }
  }

  const missingPlanned = planned.filter(
    (p) =>
      (p.status === 'added' || p.status === 'modified' || p.status === 'removed') &&
      !diffMatchedPaths.has(p.path)
  );

  return {
    plannedCount: planned.length,
    verifiedFiles,
    unplannedFiles,
    missingPlanned,
    verifiedCount: verifiedFiles.size,
    unplannedCount: unplannedFiles.size,
    missingCount: missingPlanned.length,
  };
}

/**
 * Compact layer & churn summary pills rendered on inline chat Merge cards.
 */
export function renderCompactChangeMapPillsHtml(changeMap) {
  if (!changeMap || typeof changeMap !== 'object') return '';
  const totals = changeMap.totals || {};
  const files = Array.isArray(changeMap.files) ? changeMap.files : [];
  const totalFiles = Number(totals.files ?? files.length) || 0;
  const totalAdd = Number(totals.additions || 0) || 0;
  const totalDel = Number(totals.deletions || 0) || 0;
  if (totalFiles === 0 && files.length === 0) return '';

  const pills = [];
  pills.push(
    `<span class="approval-meta-pill cm-compact-stat" title="Total diff: ${totalFiles} file${totalFiles === 1 ? '' : 's'} (+${totalAdd} / -${totalDel})"><span class="cm-add">+${totalAdd}</span> <span class="cm-del">-${totalDel}</span> · ${totalFiles}f</span>`
  );

  const layers = changeMap.layers && typeof changeMap.layers === 'object' ? changeMap.layers : {};
  for (const meta of CHANGE_MAP_LAYER_META) {
    const layerStats = layers[meta.key];
    const count = Number(layerStats?.files || 0);
    if (count <= 0) continue;
    const lAdd = Number(layerStats?.additions || 0);
    const lDel = Number(layerStats?.deletions || 0);
    pills.push(
      `<span class="approval-meta-pill cm-layer-pill is-layer-${meta.key}" title="${escapeHtml(meta.label)}: ${count} file${count === 1 ? '' : 's'} (+${lAdd}/-${lDel})">${escapeHtml(meta.label)} ${count}</span>`
    );
  }

  const risks = Array.isArray(changeMap.risks) ? changeMap.risks : [];
  if (risks.length > 0) {
    const hasHigh = risks.some((r) => r?.severity === 'high');
    const riskTitle = risks.map((r) => r?.label || r?.code).filter(Boolean).join(', ');
    pills.push(
      `<span class="approval-meta-pill cm-risk-pill ${hasHigh ? 'is-risk-high' : 'is-risk-medium'}" title="${escapeHtml(riskTitle)}">⚠ ${risks.length} risk${risks.length === 1 ? '' : 's'}</span>`
    );
  }

  return pills.join('');
}

/**
 * Full Layered Change Map panel rendered inside Merge Approval Detail Modals & Proposals view.
 * Strictly CSP-compliant (zero inline on* handlers).
 */
export function renderLayeredChangeMapHtml(changeMap, { drift = null, proposalId = '' } = {}) {
  if (!changeMap || typeof changeMap !== 'object') return '';
  const files = Array.isArray(changeMap.files) ? changeMap.files : [];
  const totals = {
    files: Number(changeMap.totals?.files ?? files.length) || 0,
    additions: Number(changeMap.totals?.additions || 0) || 0,
    deletions: Number(changeMap.totals?.deletions || 0) || 0,
    binaryFiles: Number(changeMap.totals?.binaryFiles || 0) || 0,
  };
  const layers = changeMap.layers && typeof changeMap.layers === 'object' ? changeMap.layers : {};
  const risks = Array.isArray(changeMap.risks) ? changeMap.risks : [];
  const truncatedCount = Number(changeMap.truncatedCount || 0) || 0;

  if (totals.files === 0 && files.length === 0) {
    return `<section class="cm-panel cm-empty" data-cm-root="1" aria-label="Layered Git Change Map"><span class="muted small">No file differences detected against base branch.</span></section>`;
  }

  // Proportional stacked layer bar
  const activeLayers = CHANGE_MAP_LAYER_META.map((meta) => {
    const stat = layers[meta.key] || { files: 0, additions: 0, deletions: 0 };
    const count = Number(stat.files || 0);
    const add = Number(stat.additions || 0);
    const del = Number(stat.deletions || 0);
    const weight = add + del || count;
    return { ...meta, files: count, additions: add, deletions: del, weight };
  }).filter((l) => l.files > 0);

  const stackedBarHtml =
    activeLayers.length > 0
      ? `<div class="cm-stacked-bar" role="img" aria-label="Diff distribution by architectural layer">
          ${activeLayers
            .map(
              (l) =>
                `<span class="cm-bar-seg is-layer-${l.key}" style="flex-grow:${Math.max(1, l.weight)}" title="${escapeHtml(l.label)}: ${l.files} file${l.files === 1 ? '' : 's'} (+${l.additions} / -${l.deletions})"></span>`
            )
            .join('')}
        </div>`
      : '';

  // Automated risk callouts
  const risksHtml =
    risks.length > 0
      ? `<div class="cm-risks" aria-label="Automated diff risk flags">
          ${risks
            .map((r) => {
              const sev = r?.severity === 'high' ? 'high' : r?.severity === 'low' ? 'low' : 'medium';
              const badge = sev === 'high' ? '⚠ HIGH RISK' : '● NOTICE';
              return `<div class="cm-risk-callout is-${sev}" data-cm-risk="${escapeHtml(r?.code || '')}" role="note">
                <span class="cm-risk-badge">${badge}</span>
                <strong class="cm-risk-label">${escapeHtml(r?.label || r?.code || 'Risk')}</strong>
                ${r?.detail ? `<span class="cm-risk-detail">${escapeHtml(r.detail)}</span>` : ''}
              </div>`;
            })
            .join('')}
        </div>`
      : '';

  // Plan-vs-Diff Drift summary banner
  const driftBannerHtml = drift
    ? `<div class="cm-drift-banner" role="status" aria-label="Plan vs Diff drift check">
        <span class="cm-drift-title">Plan vs Diff</span>
        <span class="cm-drift-pill is-verified">✓ ${drift.verifiedCount} verified in diff</span>
        ${
          drift.unplannedCount > 0
            ? `<span class="cm-drift-pill is-unplanned">! ${drift.unplannedCount} unplanned touch${drift.unplannedCount === 1 ? '' : 'es'}</span>`
            : `<span class="cm-drift-pill is-clean">0 unplanned touches</span>`
        }
        ${
          drift.missingCount > 0
            ? `<span class="cm-drift-pill is-missing" title="${escapeHtml(drift.missingPlanned.map((m) => m.path).join(', '))}">○ ${drift.missingCount} planned not in diff</span>`
            : ''
        }
      </div>`
    : '';

  // Layer filter tabs
  const filterTabsHtml = `<div class="cm-filter-bar" role="tablist" aria-label="Filter changed files by layer">
    <button type="button" class="cm-filter-tab active" data-cm-filter="all" aria-pressed="true">All <span class="cm-tab-count">${files.length}</span></button>
    ${activeLayers
      .map(
        (l) =>
          `<button type="button" class="cm-filter-tab is-layer-${l.key}" data-cm-filter="${l.key}" aria-pressed="false"><span class="cm-dot is-layer-${l.key}" aria-hidden="true"></span>${escapeHtml(l.label)} <span class="cm-tab-count">${l.files}</span></button>`
      )
      .join('')}
    ${
      drift && drift.unplannedCount > 0
        ? `<button type="button" class="cm-filter-tab is-drift-tab" data-cm-filter="unplanned" aria-pressed="false">Unplanned <span class="cm-tab-count">${drift.unplannedCount}</span></button>`
        : ''
    }
  </div>`;

  // Per-file list with +/- gauges & click-to-expand diff hunks
  const maxFileChurn = Math.max(
    1,
    ...files.map((f) => (Number(f?.additions || 0) || 0) + (Number(f?.deletions || 0) || 0))
  );

  const fileRowsHtml = files
    .map((f) => {
      const normPath = normalizeDriftPath(f.path);
      const status = String(f.status || 'M').toUpperCase().slice(0, 1);
      const layer = String(f.layer || 'backend').toLowerCase();
      const add = Number(f.additions || 0) || 0;
      const del = Number(f.deletions || 0) || 0;
      const isBinary = Boolean(f.binary);
      const driftState = drift
        ? drift.verifiedFiles.has(normPath)
          ? 'verified'
          : 'unplanned'
        : '';

      const driftBadgeHtml =
        driftState === 'verified'
          ? '<span class="cm-drift-badge is-verified" title="Verified in approved plan flow-diff">Planned</span>'
          : driftState === 'unplanned'
            ? '<span class="cm-drift-badge is-unplanned" title="Modified in git diff but absent from approved plan flow-diff">Unplanned</span>'
            : '';

      const pathHtml = f.oldPath
        ? `<span class="cm-file-path" title="${escapeHtml(f.oldPath)} → ${escapeHtml(f.path)}"><code class="cm-old-path">${escapeHtml(f.oldPath)}</code> <span class="cm-rename-arrow" aria-hidden="true">→</span> <code>${escapeHtml(f.path)}</code></span>`
        : `<span class="cm-file-path" title="${escapeHtml(f.path)}"><code>${escapeHtml(f.path)}</code></span>`;

      let statsHtml;
      if (isBinary) {
        statsHtml = '<span class="cm-binary-tag">binary</span>';
      } else {
        const addPct = Math.round((add / maxFileChurn) * 100);
        const delPct = Math.round((del / maxFileChurn) * 100);
        statsHtml = `<span class="cm-file-nums"><span class="cm-add">+${add}</span> <span class="cm-del">-${del}</span></span><span class="cm-gauge" aria-hidden="true"><span class="cm-gauge-add" style="width:${addPct}%"></span><span class="cm-gauge-del" style="width:${delPct}%"></span></span>`;
      }

      let hunkInnerHtml;
      if (isBinary) {
        hunkInnerHtml = '<div class="cm-hunk-empty muted small">Binary file — inline text diff unavailable.</div>';
      } else if (f.patch) {
        hunkInnerHtml = `<pre class="cm-hunk-pre md-code-pre"><code class="md-diff-code">${highlightDiffCode(f.patch)}</code></pre>${
          f.patchTruncated
            ? '<div class="cm-hunk-truncated muted small">Diff snippet truncated for size — open PR for full patch.</div>'
            : ''
        }`;
      } else {
        hunkInnerHtml = '<div class="cm-hunk-empty muted small">Diff snippet omitted (outside top churn snippet cap or empty change).</div>';
      }

      const normOldPath = f.oldPath ? normalizeDriftPath(f.oldPath) : '';

      return `<details class="cm-file-row" data-cm-file="${escapeHtml(normPath)}"${normOldPath ? ` data-cm-old-file="${escapeHtml(normOldPath)}"` : ''} data-cm-layer="${escapeHtml(layer)}"${driftState ? ` data-cm-drift="${driftState}"` : ''}>
        <summary class="cm-file-summary">
          <span class="cm-file-left">
            <span class="cm-status-badge is-status-${escapeHtml(status.toLowerCase())}" title="Git status ${escapeHtml(status)}">${escapeHtml(status)}</span>
            <span class="cm-layer-tag is-layer-${escapeHtml(layer)}">${escapeHtml(layer)}</span>
            ${pathHtml}
            ${driftBadgeHtml}
          </span>
          <span class="cm-file-right">${statsHtml}</span>
        </summary>
        <div class="cm-hunk-body">${hunkInnerHtml}</div>
      </details>`;
    })
    .join('');

  const truncatedNoticeHtml =
    truncatedCount > 0
      ? `<div class="cm-truncated-notice muted small">Showing top ${files.length} files by churn (+${truncatedCount} additional file${truncatedCount === 1 ? '' : 's'} omitted from list; totals reflect all ${totals.files} files).</div>`
      : '';

  const baseRefHtml = changeMap.baseRef
    ? `<code class="cm-ref" title="Diff base reference">${escapeHtml(changeMap.baseRef)}…HEAD</code>`
    : '';
  const headShaHtml = changeMap.headSha
    ? `<code class="cm-sha" title="HEAD commit">${escapeHtml(changeMap.headSha)}</code>`
    : '';

  return `<section class="cm-panel" data-cm-root="1"${proposalId ? ` data-cm-proposal-id="${escapeHtml(proposalId)}"` : ''} aria-label="Layered Git Change Map">
    <div class="cm-header">
      <div class="cm-header-left">
        <span class="cm-title">Layered Change Map</span>
        ${baseRefHtml}
        ${headShaHtml}
      </div>
      <div class="cm-totals">
        <span>${totals.files} file${totals.files === 1 ? '' : 's'}</span>
        <span class="cm-add">+${totals.additions}</span>
        <span class="cm-del">-${totals.deletions}</span>
        ${totals.binaryFiles > 0 ? `<span class="cm-bin-total">${totals.binaryFiles} binary</span>` : ''}
      </div>
    </div>
    ${stackedBarHtml}
    ${risksHtml}
    ${driftBannerHtml}
    ${filterTabsHtml}
    <div class="cm-file-list">${fileRowsHtml}</div>
    ${truncatedNoticeHtml}
  </section>`;
}

function applyPanelFilter(panel, filterKey) {
  if (!panel) return;
  const activeKey = String(filterKey || 'all').trim().toLowerCase() || 'all';
  panel.dataset.cmActiveFilter = activeKey;

  panel.querySelectorAll('[data-cm-filter]').forEach((tab) => {
    const isActive = (tab.dataset?.cmFilter || '') === activeKey;
    tab.classList.toggle('active', isActive);
    tab.setAttribute?.('aria-pressed', isActive ? 'true' : 'false');
  });

  panel.querySelectorAll('.cm-file-row').forEach((row) => {
    let visible = true;
    if (activeKey === 'unplanned') {
      visible = row.dataset?.cmDrift === 'unplanned';
    } else if (activeKey !== 'all') {
      visible = row.dataset?.cmLayer === activeKey;
    }
    row.classList.toggle('hidden', !visible);
  });
}

/**
 * Delegated CSP-safe click listener for Change Map layer filter tabs.
 * Safe to call repeatedly on the same container.
 */
export function bindChangeMapEvents(container) {
  if (!container || typeof container.addEventListener !== 'function') return;
  if (boundChangeMapContainers.has(container)) return;
  boundChangeMapContainers.add(container);

  container.addEventListener('click', (event) => {
    const target = event?.target;
    if (!target || typeof target.closest !== 'function') return;

    const filterBtn = target.closest('[data-cm-filter]');
    if (filterBtn) {
      const panel = filterBtn.closest('[data-cm-root]');
      if (!panel) return;
      event.preventDefault?.();
      event.stopPropagation?.();
      applyPanelFilter(panel, filterBtn.dataset?.cmFilter || 'all');
    }
  });
}

/**
 * Jump directly to a file's diff hunk inside a rendered Change Map container.
 * Resets active layer filter to `all`, expands the `<details>` hunk, scrolls into view,
 * and applies a brief highlight pulse. Returns `true` if the file was found.
 */
export function jumpToChangeMapFile(container, filePath) {
  const normTarget = normalizeDriftPath(filePath);
  if (!container || !normTarget || typeof container.querySelectorAll !== 'function') return false;

  const rows = Array.from(container.querySelectorAll('.cm-file-row'));
  let match =
    rows.find(
      (r) =>
        normalizeDriftPath(r.dataset?.cmFile) === normTarget ||
        normalizeDriftPath(r.dataset?.cmOldFile) === normTarget
    ) || null;
  if (!match) {
    match =
      rows.find((r) => {
        const p = normalizeDriftPath(r.dataset?.cmFile);
        const oldP = normalizeDriftPath(r.dataset?.cmOldFile);
        return p.endsWith(`/${normTarget}`) || (oldP && oldP.endsWith(`/${normTarget}`));
      }) || null;
  }
  if (!match) return false;

  const panel = match.closest?.('[data-cm-root]') || container.querySelector?.('[data-cm-root]');
  if (panel) {
    applyPanelFilter(panel, 'all');
  }

  match.open = true;
  match.setAttribute?.('open', '');
  match.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  match.classList?.remove('is-cm-jump-highlight');
  void match.offsetWidth;
  match.classList?.add('is-cm-jump-highlight');
  if (typeof setTimeout === 'function') {
    setTimeout(() => match.classList?.remove('is-cm-jump-highlight'), 1800);
  }
  return true;
}

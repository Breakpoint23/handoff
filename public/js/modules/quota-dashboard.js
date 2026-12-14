/**
 * Quota Monitoring, Usage Dashboard & 1-Click Failover Helpers for Handoff v2 Web UI.
 * Pure rendering helpers keep public/js/app.js lean and unit-testable in Node.
 */

const HARNESS_COLORS = {
  agy: '#6366f1',
  opencode: '#10b981',
  gemini: '#38bdf8',
};

const STATUS_META = {
  ok: { label: 'Healthy', tone: 'ok', icon: '●' },
  warning: { label: 'High Usage', tone: 'warn', icon: '▲' },
  degraded: { label: 'Degraded', tone: 'warn', icon: '⚠' },
  rate_limited: { label: 'Rate Limited (429)', tone: 'warn', icon: '⚠' },
  exhausted: { label: 'Exhausted', tone: 'danger', icon: '🚫' },
  unauthenticated: { label: 'Auth Needed', tone: 'muted', icon: '🔒' },
  unavailable: { label: 'Not Installed', tone: 'muted', icon: '○' },
  unknown: { label: 'Unknown', tone: 'muted', icon: '◌' },
};

function defaultEscapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function defaultFormatCompact(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(v));
}

function defaultFormatDuration(ms) {
  const sec = Math.max(0, Math.round(Number(ms || 0) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m}m ${s}s` : `${m}m`;
}

function defaultFormatRelative(iso) {
  if (!iso) return '';
  const diffSec = Math.floor((Date.now() - new Date(iso).getTime()) / 1000);
  if (!Number.isFinite(diffSec)) return '';
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return `${Math.floor(diffSec / 86400)}d ago`;
}

function defaultFormatResetClock(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return '';
  try {
    return d.toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return d.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }
}

function getWindowBadgeLabel(win = '', label = '') {
  const w = String(win || '').toLowerCase();
  if (w === '5h') return '5-Hour';
  if (w === 'weekly') return 'Weekly';
  if (w === 'daily') return 'Daily';
  if (w === 'monthly') return 'Monthly';
  if (w === 'session') return 'Session';
  const l = String(label || '').toLowerCase();
  if (/5[- ]?hour|five[- ]?hour|\b5h\b/.test(l)) return '5-Hour';
  if (/weekly|\bweek\b/.test(l)) return 'Weekly';
  return '';
}

function getHarnessColor(harnessId) {
  return HARNESS_COLORS[String(harnessId || '').toLowerCase()] || '#a855f7';
}

export function formatQuotaStatusMeta(status) {
  return STATUS_META[String(status || 'unknown').toLowerCase()] || STATUS_META.unknown;
}

export function getQuotaHealthBadgeCount(quota) {
  const list = Array.isArray(quota?.harnesses) ? quota.harnesses : [];
  return list.filter(
    (h) => h && h.installed && ['exhausted', 'rate_limited', 'warning'].includes(h.status)
  ).length;
}

export function getFailoverCandidates(quota, harnessesCatalog, excludeHarness = '') {
  const excluded = String(excludeHarness || '').trim().toLowerCase();
  const entry = quota?.byHarness?.[excluded];
  if (Array.isArray(entry?.failoverOptions) && entry.failoverOptions.length > 0) {
    return entry.failoverOptions;
  }

  const fromQuota = (Array.isArray(quota?.harnesses) ? quota.harnesses : [])
    .filter(
      (h) =>
        h &&
        h.harness !== excluded &&
        h.installed &&
        h.status !== 'exhausted' &&
        h.status !== 'unavailable' &&
        h.status !== 'unauthenticated'
    )
    .map((h) => ({
      harness: h.harness,
      name: h.name || h.harness,
      status: h.status || 'unknown',
      model:
        h.models?.find((m) => m.isDefault)?.id ||
        h.models?.find((m) => m.tier === 'pro')?.id ||
        h.models?.[0]?.id ||
        '',
      fastModel: h.fastModel || '',
      reason: h.status === 'ok' ? 'Healthy & ready' : 'Available',
    }));
  if (fromQuota.length > 0) return fromQuota;

  return (Array.isArray(harnessesCatalog?.harnesses) ? harnessesCatalog.harnesses : [])
    .filter((h) => h && h.id !== excluded && h.installed && h.authenticated !== false)
    .map((h) => ({
      harness: h.id,
      name: h.name || h.id,
      status: 'unknown',
      model:
        h.models?.find((m) => m.isDefault)?.id ||
        h.models?.find((m) => m.tier === 'pro')?.id ||
        h.models?.[0]?.id ||
        '',
      fastModel: h.fastModel || '',
      reason: 'Installed on runner',
    }));
}

function renderBucketRowHtml(b, { escapeHtml, formatCompact }) {
  const hasRem = b.percentRemaining !== null && b.percentRemaining !== undefined;
  const remPct = hasRem ? b.percentRemaining : b.percentUsed !== null && b.percentUsed !== undefined ? Math.max(0, 100 - b.percentUsed) : null;
  const tone = getQuotaBarTone(b.percentUsed, b.status);
  const winTag = getWindowBadgeLabel(b.window, b.label);
  const displayLabel =
    winTag === '5-Hour'
      ? '5-Hour Quota'
      : winTag === 'Weekly'
        ? 'Weekly Quota'
        : b.label || b.id;

  const rightLabel =
    remPct !== null
      ? `${remPct}% remaining`
      : b.used !== null && b.limit !== null
        ? `${formatCompact(b.used)} / ${formatCompact(b.limit)}`
        : formatQuotaStatusMeta(b.status).label;

  const exactReset = b.resetAt ? defaultFormatResetClock(b.resetAt) : '';
  let resetLine = '';
  if (b.resetText && exactReset) {
    resetLine = `⏱ Resets ${b.resetText} (${exactReset})`;
  } else if (b.resetText) {
    resetLine = `⏱ Resets ${b.resetText}`;
  } else if (exactReset) {
    resetLine = `⏱ Resets ${exactReset}`;
  } else if (remPct === 100) {
    resetLine = '✓ Full quota remaining';
  }

  const barWidth = remPct !== null ? Math.max(remPct > 0 ? 3 : 0, Math.min(100, remPct)) : 0;

  return `
    <div class="quota-bucket-row" title="${escapeHtml(b.description || '')}">
      <div class="quota-bucket-head">
        <span class="quota-bucket-label">
          ${winTag ? `<span class="quota-window-pill window-${escapeHtml(b.window || winTag.toLowerCase())}">${escapeHtml(winTag)}</span>` : ''}
          <span>${escapeHtml(displayLabel)}</span>
        </span>
        <strong class="quota-bucket-pct quota-tone-${tone}">${escapeHtml(rightLabel)}</strong>
      </div>
      <div class="quota-bar-track">
        <div class="quota-bar-fill tone-${tone}" style="width:${barWidth}%"></div>
      </div>
      ${resetLine ? `<div class="quota-bucket-reset muted small">${escapeHtml(resetLine)}</div>` : ''}
    </div>
  `;
}

function renderHarnessBucketsHtml(h, { escapeHtml, formatCompact }) {
  const buckets = Array.isArray(h.buckets) ? h.buckets : [];
  if (buckets.length === 0) {
    const remPct =
      h.percentRemaining !== null && h.percentRemaining !== undefined
        ? h.percentRemaining
        : h.percentUsed !== null && h.percentUsed !== undefined
          ? Math.max(0, 100 - h.percentUsed)
          : null;
    const exactReset = h.resetAt ? defaultFormatResetClock(h.resetAt) : '';
    const resetInfo = h.resetText
      ? `Resets ${h.resetText}${exactReset ? ` (${exactReset})` : ''}`
      : exactReset
        ? `Resets ${exactReset}`
        : h.plan || h.source || 'probe';
    return `
      <div class="quota-bucket-row">
        <div class="quota-bucket-head">
          <span>Live Probe Status</span>
          <span class="muted small">${escapeHtml(resetInfo)}</span>
        </div>
        <div class="quota-bar-track">
          <div class="quota-bar-fill tone-${getQuotaBarTone(h.percentUsed, h.status)}" style="width:${
            remPct !== null
              ? Math.max(remPct > 0 ? 3 : 0, Math.min(100, remPct))
              : h.status === 'exhausted'
                ? 0
                : h.status === 'rate_limited'
                  ? 15
                  : h.status === 'ok'
                    ? 100
                    : 0
          }%"></div>
        </div>
      </div>
    `;
  }

  const hasGroups = buckets.some((b) => Boolean(b.group));
  if (!hasGroups) {
    return buckets.map((b) => renderBucketRowHtml(b, { escapeHtml, formatCompact })).join('');
  }

  const groupOrder = [];
  const byGroup = new Map();
  for (const b of buckets) {
    const gKey = b.group || 'General';
    if (!byGroup.has(gKey)) {
      groupOrder.push(gKey);
      byGroup.set(gKey, { name: gKey, description: b.groupDescription || '', items: [] });
    }
    const g = byGroup.get(gKey);
    if (!g.description && b.groupDescription) g.description = b.groupDescription;
    g.items.push(b);
  }

  return groupOrder
    .map((gKey) => {
      const grp = byGroup.get(gKey);
      // Show 5h window before weekly so short-term pressure is immediately visible
      const sorted = [...grp.items].sort((a, b) => {
        const rank = (w) => (w === '5h' ? 0 : w === 'daily' ? 1 : w === 'weekly' ? 2 : 3);
        return rank(a.window) - rank(b.window);
      });
      return `
        <div class="quota-group-box">
          <div class="quota-group-head">
            <strong class="quota-group-name">${escapeHtml(grp.name)}</strong>
            ${grp.description ? `<span class="quota-group-desc muted" title="${escapeHtml(grp.description)}">${escapeHtml(grp.description.replace(/^Models within this group:\s*/i, ''))}</span>` : ''}
          </div>
          <div class="quota-group-buckets">
            ${sorted.map((b) => renderBucketRowHtml(b, { escapeHtml, formatCompact })).join('')}
          </div>
        </div>
      `;
    })
    .join('');
}

function getQuotaBarTone(percentUsed, status) {
  if (status === 'exhausted' || (percentUsed !== null && percentUsed >= 95)) return 'danger';
  if (status === 'rate_limited' || status === 'warning' || (percentUsed !== null && percentUsed >= 75)) {
    return 'warn';
  }
  return 'ok';
}

/**
 * Render an actionable chat timeline alert card for `kind === 'quota_alert'` messages.
 */
export function renderQuotaAlertCardHtml(
  message,
  {
    quota = null,
    harnessesCatalog = null,
    escapeHtml = defaultEscapeHtml,
    formatRelative = defaultFormatRelative,
  } = {}
) {
  const alert = message?.metadata?.quota_alert || {};
  const failedHarness = alert.harness || message?.metadata?.harness || 'agy';
  const severity = alert.severity === 'warning' || alert.kind === 'rate_limited' ? 'warning' : 'critical';
  const icon = severity === 'critical' ? '🚫' : '⚠️';
  const title = alert.title || (severity === 'critical' ? 'Quota Exhausted' : 'Rate Limited (HTTP 429)');
  const bodyText = alert.message || message?.content || 'The selected harness hit a quota or rate limit.';
  const resetLabel = alert.resetText ? `Resets ${alert.resetText}` : '';
  const excerpt = alert.excerpt || '';

  const embeddedOptions = Array.isArray(message?.metadata?.failover_options)
    ? message.metadata.failover_options
    : [];
  const liveOptions = getFailoverCandidates(quota, harnessesCatalog, failedHarness);
  const options = liveOptions.length > 0 ? liveOptions : embeddedOptions;

  const buttonsHtml =
    options.length > 0
      ? options
          .slice(0, 3)
          .map((opt, idx) => {
            const targetLabel = opt.model ? `${opt.name} · ${opt.model}` : opt.name || opt.harness;
            return `
              <button type="button"
                class="btn ${idx === 0 ? 'btn-primary' : 'btn-ghost'} btn-xs"
                data-quota-failover-harness="${escapeHtml(opt.harness)}"
                data-quota-failover-model="${escapeHtml(opt.model || '')}"
                data-quota-retry="true"
                title="Switch chat composer to ${escapeHtml(targetLabel)} and retry last prompt">
                ⚡ Switch &amp; Retry (${escapeHtml(opt.name || opt.harness)})
              </button>
              <button type="button"
                class="btn btn-ghost btn-xs"
                data-quota-failover-harness="${escapeHtml(opt.harness)}"
                data-quota-failover-model="${escapeHtml(opt.model || '')}"
                title="Switch chat harness selector to ${escapeHtml(targetLabel)}">
                Use ${escapeHtml(opt.harness)}
              </button>
            `;
          })
          .join('')
      : `<span class="muted small">No alternate installed harnesses detected on online runners.</span>`;

  const setDefaultBtn =
    options.length > 0
      ? `<button type="button"
           class="btn btn-ghost btn-xs"
           data-quota-set-default-harness="${escapeHtml(options[0].harness)}"
           data-quota-set-default-model="${escapeHtml(options[0].model || '')}"
           title="Make ${escapeHtml(options[0].name || options[0].harness)} the workspace default harness">
           Set ${escapeHtml(options[0].harness)} as Default
         </button>`
      : '';

  return `
    <div class="chat-quota-alert-card severity-${escapeHtml(severity)}" role="alert">
      <div class="chat-quota-alert-head">
        <div class="chat-quota-alert-title-row">
          <span class="chat-quota-alert-icon">${icon}</span>
          <strong>${escapeHtml(title)}</strong>
          ${alert.code ? `<span class="quota-code-pill">${escapeHtml(alert.code)}</span>` : ''}
          ${resetLabel ? `<span class="quota-reset-pill">${escapeHtml(resetLabel)}</span>` : ''}
        </div>
        <span class="muted small">${formatRelative(message?.created_at || alert.occurredAt)}</span>
      </div>
      <div class="chat-quota-alert-body">${escapeHtml(bodyText)}</div>
      ${
        excerpt
          ? `<details class="chat-quota-excerpt"><summary>Details</summary><pre>${escapeHtml(excerpt)}</pre></details>`
          : ''
      }
      <div class="chat-quota-alert-actions">
        ${buttonsHtml}
        ${setDefaultBtn}
      </div>
    </div>
  `;
}

/**
 * Render a compact sticky banner above the chat composer if the currently selected harness
 * is exhausted or rate-limited, offering 1-click failover before sending.
 */
export function renderComposerQuotaBannerHtml(
  selectedHarness,
  { quota = null, harnessesCatalog = null, escapeHtml = defaultEscapeHtml } = {}
) {
  const hId = String(selectedHarness || '').trim().toLowerCase();
  const hQuota = quota?.byHarness?.[hId];
  if (!hQuota) return '';
  const shouldWarn =
    hQuota.status === 'exhausted' ||
    hQuota.status === 'rate_limited' ||
    (hQuota.status === 'warning' && hQuota.percentUsed !== null && hQuota.percentUsed >= 90);
  if (!shouldWarn) return '';

  const options = getFailoverCandidates(quota, harnessesCatalog, hId);
  const top = options[0] || null;
  const severity = hQuota.status === 'exhausted' ? 'critical' : 'warning';
  const meta = formatQuotaStatusMeta(hQuota.status);
  const resetSuffix = hQuota.resetText ? ` · resets ${hQuota.resetText}` : '';

  return `
    <div class="chat-composer-quota-banner severity-${escapeHtml(severity)}">
      <div class="chat-composer-quota-text">
        <span>${meta.icon}</span>
        <strong>${escapeHtml(hQuota.name || hId)}</strong>: ${escapeHtml(meta.label)}${escapeHtml(resetSuffix)}
      </div>
      <div class="chat-composer-quota-actions">
        ${
          top
            ? `<button type="button" class="btn btn-primary btn-xs"
                 data-quota-failover-harness="${escapeHtml(top.harness)}"
                 data-quota-failover-model="${escapeHtml(top.model || '')}">
                 ⚡ Failover to ${escapeHtml(top.name || top.harness)}
               </button>`
            : ''
        }
        <button type="button" class="btn btn-ghost btn-xs" data-open-usage-view="true">Quota Dashboard</button>
      </div>
    </div>
  `;
}

/**
 * Render the full Quota & Usage Dashboard view.
 */
export function renderQuotaDashboardHtml({
  quota = null,
  usageSummary = null,
  projects = [],
  rangeDays = 7,
  filterProject = '',
  filterHarness = '',
  escapeHtml = defaultEscapeHtml,
  formatCompact = defaultFormatCompact,
  formatDuration = defaultFormatDuration,
  formatRelative = defaultFormatRelative,
} = {}) {
  const harnesses = Array.isArray(quota?.harnesses) ? quota.harnesses : [];
  const defaultHarness = quota?.defaultHarness || 'agy';
  const overallMeta = formatQuotaStatusMeta(quota?.overallStatus || 'unknown');

  const totals = usageSummary?.totals || {
    sessions: 0,
    completedSessions: 0,
    failedSessions: 0,
    quotaAlertSessions: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    durationMs: 0,
    cacheHitRate: null,
  };
  const todayWin = usageSummary?.windows?.today || { sessions: 0, totalTokens: 0, durationMs: 0 };
  const weeklyWin = usageSummary?.windows?.weekly || { sessions: 0, totalTokens: 0, durationMs: 0 };
  const daily = Array.isArray(usageSummary?.daily) ? usageSummary.daily : [];
  const byHarness = Array.isArray(usageSummary?.byHarness) ? usageSummary.byHarness : [];
  const byModel = Array.isArray(usageSummary?.byModel) ? usageSummary.byModel : [];
  const byProject = Array.isArray(usageSummary?.byProject) ? usageSummary.byProject : [];
  const recentAlerts = Array.isArray(quota?.recentAlerts) ? quota.recentAlerts : [];

  const usageByHarnessMap = new Map(byHarness.map((h) => [h.harness, h]));
  const projectMap = new Map((Array.isArray(projects) ? projects : []).map((p) => [p.slug, p]));

  // Range + filter controls
  const rangeButtons = [
    { days: 1, label: 'Today' },
    { days: 7, label: '7 Days' },
    { days: 30, label: '30 Days' },
  ]
    .map(
      (r) =>
        `<button type="button" class="btn btn-xs ${Number(rangeDays) === r.days ? 'btn-primary' : 'btn-ghost'}" data-usage-range="${r.days}">${r.label}</button>`
    )
    .join('');

  const projectOptions = [
    `<option value="">All Projects</option>`,
    ...(Array.isArray(projects) ? projects : []).map(
      (p) =>
        `<option value="${escapeHtml(p.slug)}" ${filterProject === p.slug ? 'selected' : ''}>${escapeHtml(p.name)}</option>`
    ),
  ].join('');

  const harnessOptions = [
    `<option value="">All Harnesses</option>`,
    ...harnesses.map(
      (h) =>
        `<option value="${escapeHtml(h.harness)}" ${filterHarness === h.harness ? 'selected' : ''}>${escapeHtml(h.name || h.harness)}</option>`
    ),
  ].join('');

  // Per-Harness Live Quota Cards
  const harnessCardsHtml = harnesses
    .map((h) => {
      const meta = formatQuotaStatusMeta(h.status);
      const usageStats = usageByHarnessMap.get(h.harness);
      const isDefault = h.isDefault || h.harness === defaultHarness;
      const topFailover = Array.isArray(h.failoverOptions) ? h.failoverOptions[0] : null;
      const primaryModel =
        h.models?.find((m) => m.isDefault)?.id ||
        h.models?.find((m) => m.tier === 'pro')?.id ||
        h.models?.[0]?.id ||
        '';

      const bucketsHtml = renderHarnessBucketsHtml(h, { escapeHtml, formatCompact });

      let actionBtnHtml = '';
      if (isDefault && (h.status === 'exhausted' || h.status === 'rate_limited') && topFailover) {
        actionBtnHtml = `
          <button type="button" class="btn btn-primary btn-xs"
            data-quota-set-default-harness="${escapeHtml(topFailover.harness)}"
            data-quota-set-default-model="${escapeHtml(topFailover.model || '')}">
            ⚡ Failover Default → ${escapeHtml(topFailover.name || topFailover.harness)}
          </button>
        `;
      } else if (!isDefault && h.installed && h.status !== 'exhausted' && h.status !== 'unauthenticated') {
        actionBtnHtml = `
          <button type="button" class="btn btn-ghost btn-xs"
            data-quota-set-default-harness="${escapeHtml(h.harness)}"
            data-quota-set-default-model="${escapeHtml(primaryModel)}">
            Switch Default Here
          </button>
        `;
      }

      return `
        <article class="quota-harness-card tone-${meta.tone}">
          <div class="quota-card-head">
            <div class="quota-card-title-group">
              <span class="quota-harness-dot" style="background:${getHarnessColor(h.harness)}"></span>
              <strong>${escapeHtml(h.name || h.harness)}</strong>
              ${isDefault ? `<span class="label-chip quota-default-chip">Default</span>` : ''}
              ${h.plan ? `<span class="label-chip">${escapeHtml(h.plan)}</span>` : ''}
            </div>
            <span class="quota-status-pill tone-${meta.tone}">${meta.icon} ${escapeHtml(meta.label)}</span>
          </div>
          <div class="quota-card-summary muted small">${escapeHtml(h.summary || '')}</div>
          <div class="quota-buckets-list">${bucketsHtml}</div>
          <div class="quota-card-foot">
            <div class="muted small">
              ${
                usageStats
                  ? `${formatCompact(usageStats.totalTokens)} tok · ${usageStats.sessions} runs · ${formatDuration(usageStats.durationMs)}`
                  : '0 runs in window'
              }
              ${h.checkedAt ? ` · probed ${formatRelative(h.checkedAt)}` : ''}
              ${h.stale ? ' (stale)' : ''}
            </div>
            <div>${actionBtnHtml}</div>
          </div>
        </article>
      `;
    })
    .join('');

  // Daily Stacked Bar Chart (pure HTML/CSS)
  const maxDayTokens = Math.max(1, ...daily.map((d) => Number(d.totalTokens || 0)));
  const maxDaySessions = Math.max(1, ...daily.map((d) => Number(d.sessions || 0)));
  const chartUsesTokens = daily.some((d) => Number(d.totalTokens || 0) > 0);
  const harnessLegendKeys = Array.from(
    new Set([
      ...harnesses.map((h) => h.harness),
      ...byHarness.map((h) => h.harness),
    ])
  );

  const dailyBarsHtml = daily
    .map((day) => {
      const val = chartUsesTokens ? Number(day.totalTokens || 0) : Number(day.sessions || 0);
      const maxVal = chartUsesTokens ? maxDayTokens : maxDaySessions;
      const totalHeightPct = val > 0 ? Math.max(6, Math.round((val / maxVal) * 100)) : 0;
      const segments = Object.entries(day.byHarness || {})
        .map(([hId, stats]) => {
          const partVal = chartUsesTokens ? Number(stats.totalTokens || 0) : Number(stats.sessions || 0);
          if (partVal <= 0 || val <= 0) return '';
          const segPct = Math.max(4, Math.round((partVal / val) * 100));
          return `<div class="usage-bar-seg" style="height:${segPct}%;background:${getHarnessColor(hId)}" title="${escapeHtml(`${hId}: ${formatCompact(stats.totalTokens)} tok (${stats.sessions} runs)`)}"></div>`;
        })
        .join('');
      const shortDate = day.date.slice(5); // MM-DD
      const tooltip = `${day.date}: ${formatCompact(day.totalTokens)} tokens · ${day.sessions} runs · ${formatDuration(day.durationMs)}${day.quotaAlertSessions ? ` · ${day.quotaAlertSessions} quota alert(s)` : ''}`;
      return `
        <div class="usage-bar-col" title="${escapeHtml(tooltip)}">
          <div class="usage-bar-val muted">${val > 0 ? escapeHtml(chartUsesTokens ? formatCompact(val) : `${val}`) : ''}</div>
          <div class="usage-bar-track">
            <div class="usage-bar-stack" style="height:${totalHeightPct}%">
              ${segments}
            </div>
          </div>
          <div class="usage-bar-label">${escapeHtml(shortDate)}</div>
        </div>
      `;
    })
    .join('');

  const legendHtml = harnessLegendKeys
    .map(
      (hId) => `
      <span class="usage-legend-item">
        <span class="quota-harness-dot" style="background:${getHarnessColor(hId)}"></span>
        ${escapeHtml(hId)}
      </span>
    `
    )
    .join('');

  // Breakdown tables
  const byHarnessRows = byHarness.length
    ? byHarness
        .map(
          (row) => `
        <div class="usage-breakdown-row">
          <div class="usage-breakdown-main">
            <span class="quota-harness-dot" style="background:${getHarnessColor(row.harness)}"></span>
            <strong>${escapeHtml(row.name || row.harness)}</strong>
            ${row.quotaAlertSessions ? `<span class="quota-code-pill">${row.quotaAlertSessions} alert${row.quotaAlertSessions === 1 ? '' : 's'}</span>` : ''}
          </div>
          <div class="usage-breakdown-stats muted small">
            <span>${formatCompact(row.totalTokens)} tok</span>
            <span>${row.sessions} runs</span>
            <span>${formatDuration(row.durationMs)}</span>
            <span>${row.sharePercent}%</span>
          </div>
        </div>
      `
        )
        .join('')
    : '<div class="muted small">No harness usage recorded in this window.</div>';

  const byModelRows = byModel.length
    ? byModel
        .slice(0, 12)
        .map(
          (row) => `
        <div class="usage-breakdown-row">
          <div class="usage-breakdown-main">
            <span class="label-chip">${escapeHtml(row.harness)}</span>
            <span class="mono small">${escapeHtml(row.model)}</span>
          </div>
          <div class="usage-breakdown-stats muted small">
            <span>${formatCompact(row.totalTokens)} tok</span>
            <span>${row.sessions} runs</span>
            <span>${formatDuration(row.durationMs)}</span>
          </div>
        </div>
      `
        )
        .join('')
    : '<div class="muted small">No model usage recorded in this window.</div>';

  const byProjectRows = byProject.length
    ? byProject
        .slice(0, 12)
        .map((row) => {
          const proj = projectMap.get(row.project);
          const color = /^#[0-9a-f]{3,8}$/i.test(proj?.color || '') ? proj.color : '#6366f1';
          return `
            <div class="usage-breakdown-row">
              <div class="usage-breakdown-main">
                <span class="project-dot" style="background:${color};display:inline-block;"></span>
                <strong>${escapeHtml(proj?.name || row.project)}</strong>
              </div>
              <div class="usage-breakdown-stats muted small">
                <span>${formatCompact(row.totalTokens)} tok</span>
                <span>${row.sessions} runs</span>
                <span>${formatDuration(row.durationMs)}</span>
                <span>${row.sharePercent}%</span>
              </div>
            </div>
          `;
        })
        .join('')
    : '<div class="muted small">No project usage recorded in this window.</div>';

  const alertsHtml = recentAlerts.length
    ? recentAlerts
        .map(
          (a) => `
        <div class="watcher-run-row quota-alert-log-row">
          <div>
            <span class="quota-status-pill tone-${a.severity === 'warning' ? 'warn' : 'danger'}">${escapeHtml(a.code || a.kind || 'ALERT')}</span>
            <strong>${escapeHtml(a.harness || '')}</strong>
            ${a.itemId ? `<button type="button" class="btn-link" data-open-item="${escapeHtml(a.itemId)}">${escapeHtml(a.itemId)}</button>` : ''}
            <span class="muted small">${escapeHtml(a.excerpt || a.message || '')}</span>
          </div>
          <div class="muted small">${formatRelative(a.occurredAt)}</div>
        </div>
      `
        )
        .join('')
    : '<div class="muted small">No 429 or quota exhaustion alerts in the last 24 hours.</div>';

  return `
    <div class="quota-dashboard">
      <div class="quota-toolbar">
        <div class="quota-range-group">${rangeButtons}</div>
        <div class="quota-filter-group">
          <select id="usageFilterProject" class="select-sm" aria-label="Filter by project">${projectOptions}</select>
          <select id="usageFilterHarness" class="select-sm" aria-label="Filter by harness">${harnessOptions}</select>
          <button type="button" class="btn btn-ghost btn-sm" id="btnRefreshQuota">↻ Refresh</button>
        </div>
      </div>

      <div class="watcher-stats-grid">
        <div class="watcher-stat-card">
          <span class="muted small">Quota Health</span>
          <span class="watcher-stat-val quota-tone-${overallMeta.tone}">${overallMeta.icon} ${escapeHtml(overallMeta.label)}</span>
          <span class="muted small">Default: ${escapeHtml(defaultHarness)} · ${recentAlerts.length} recent alert${recentAlerts.length === 1 ? '' : 's'}</span>
        </div>
        <div class="watcher-stat-card">
          <span class="muted small">Today's Usage</span>
          <span class="watcher-stat-val">${formatCompact(todayWin.totalTokens)}</span>
          <span class="muted small">${todayWin.sessions} runs · ${formatDuration(todayWin.durationMs)}</span>
        </div>
        <div class="watcher-stat-card">
          <span class="muted small">7-Day Weekly Rollup</span>
          <span class="watcher-stat-val">${formatCompact(weeklyWin.totalTokens)}</span>
          <span class="muted small">${weeklyWin.sessions} runs · ${formatDuration(weeklyWin.durationMs)}</span>
        </div>
        <div class="watcher-stat-card">
          <span class="muted small">Window Cache Hit Rate</span>
          <span class="watcher-stat-val">${totals.cacheHitRate !== null && totals.cacheHitRate !== undefined ? `${totals.cacheHitRate}%` : '—'}</span>
          <span class="muted small">${formatCompact(totals.cacheReadTokens)} cached · ${totals.sessions} runs</span>
        </div>
      </div>

      <div class="watcher-section">
        <div class="quota-section-head">
          <h3>Live Harness Quotas &amp; Failover</h3>
          <span class="muted small">${quota?.checkedAt ? `Last probe ${formatRelative(quota.checkedAt)}` : 'Waiting for runner heartbeat'}</span>
        </div>
        <div class="quota-harness-grid">
          ${harnessCardsHtml || '<div class="muted small">No harness quota snapshots available yet.</div>'}
        </div>
      </div>

      <div class="watcher-section">
        <div class="quota-section-head">
          <h3>Daily Usage (${Number(rangeDays) === 1 ? 'Today' : `Last ${Number(rangeDays)} Days`})</h3>
          <div class="usage-legend">${legendHtml}</div>
        </div>
        <div class="usage-chart-wrap">
          <div class="usage-bar-chart">${dailyBarsHtml}</div>
        </div>
      </div>

      <div class="usage-breakdowns-grid">
        <div class="watcher-section">
          <h3>By Harness</h3>
          <div class="usage-breakdown-list">${byHarnessRows}</div>
        </div>
        <div class="watcher-section">
          <h3>By Model</h3>
          <div class="usage-breakdown-list">${byModelRows}</div>
        </div>
        <div class="watcher-section">
          <h3>By Project</h3>
          <div class="usage-breakdown-list">${byProjectRows}</div>
        </div>
      </div>

      <div class="watcher-section">
        <h3>Recent Quota &amp; 429 Alerts (24h)</h3>
        ${alertsHtml}
      </div>
    </div>
  `;
}

/**
 * Bind interactive controls inside the Quota & Usage Dashboard view.
 */
export function bindQuotaDashboardEvents(
  container,
  { onRangeChange, onProjectFilterChange, onHarnessFilterChange, onRefresh, onSetDefaultHarness, onOpenItem } = {}
) {
  if (!container) return;
  container.querySelectorAll('[data-usage-range]').forEach((btn) => {
    btn.addEventListener('click', () => {
      onRangeChange?.(Number(btn.dataset.usageRange || 7));
    });
  });
  container.querySelector('#usageFilterProject')?.addEventListener('change', (e) => {
    onProjectFilterChange?.(e.target.value || '');
  });
  container.querySelector('#usageFilterHarness')?.addEventListener('change', (e) => {
    onHarnessFilterChange?.(e.target.value || '');
  });
  container.querySelector('#btnRefreshQuota')?.addEventListener('click', () => {
    onRefresh?.();
  });
  container.querySelectorAll('[data-quota-set-default-harness]').forEach((btn) => {
    btn.addEventListener('click', () => {
      onSetDefaultHarness?.(btn.dataset.quotaSetDefaultHarness, btn.dataset.quotaSetDefaultModel || '');
    });
  });
  container.querySelectorAll('[data-open-item]').forEach((el) => {
    el.addEventListener('click', () => {
      onOpenItem?.(el.dataset.openItem);
    });
  });
}

/**
 * Bind 1-click failover buttons inside chat quota alert cards and composer banners.
 */
export function bindChatQuotaAlertEvents(
  container,
  { onFailover, onSetDefaultHarness, onOpenUsageView } = {}
) {
  if (!container) return;
  container.querySelectorAll('[data-quota-failover-harness]').forEach((btn) => {
    btn.addEventListener('click', () => {
      onFailover?.({
        harness: btn.dataset.quotaFailoverHarness,
        model: btn.dataset.quotaFailoverModel || '',
        retry: btn.dataset.quotaRetry === 'true',
      });
    });
  });
  container.querySelectorAll('[data-quota-set-default-harness]').forEach((btn) => {
    btn.addEventListener('click', () => {
      onSetDefaultHarness?.(btn.dataset.quotaSetDefaultHarness, btn.dataset.quotaSetDefaultModel || '');
    });
  });
  container.querySelectorAll('[data-open-usage-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      onOpenUsageView?.();
    });
  });
}

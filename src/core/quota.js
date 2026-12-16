import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BUILTIN_HARNESS_IDS,
  DEFAULT_HARNESS_ID,
  defaultExecCommand,
  normalizeHarnessId,
} from './harnesses/base.js';

export const DEFAULT_QUOTA_PROBE_INTERVAL_MS = 5 * 60 * 1000;
export const DEFAULT_QUOTA_STALE_MS = 15 * 60 * 1000;
export const DEFAULT_RUNTIME_SIGNAL_TTL_MS = 30 * 60 * 1000;

const HARNESS_DISPLAY_NAMES = {
  agy: 'Antigravity (agy)',
  opencode: 'OpenCode',
  gemini: 'Gemini CLI',
  claude: 'Claude Code',
  codex: 'Codex CLI',
};

const STATUS_PRIORITY = {
  ok: 0,
  unknown: 1,
  warning: 2,
  rate_limited: 3,
  exhausted: 4,
  unauthenticated: 5,
  unavailable: 6,
};

function clampPercent(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, Math.round(num * 10) / 10));
}

function toNumberOrNull(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function toIsoString(value) {
  if (!value) return '';
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? value.toISOString() : '';
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : '';
  }
  const str = String(value).trim();
  if (!str) return '';
  const ts = Date.parse(str);
  return Number.isFinite(ts) ? new Date(ts).toISOString() : '';
}

export function formatRelativeReset(resetAt, nowMs = Date.now()) {
  const iso = toIsoString(resetAt);
  if (!iso) return '';
  const diffSec = Math.max(0, Math.round((Date.parse(iso) - nowMs) / 1000));
  if (diffSec === 0) return 'now';
  if (diffSec < 60) return `in ${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `in ${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins ? `in ${hours}h ${remMins}m` : `in ${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `in ${days}d ${remHours}h` : `in ${days}d`;
}

/**
 * Parse retry-after / reset duration phrases from stderr/CLI messages into seconds.
 */
export function parseRetryAfterSeconds(text = '', nowMs = Date.now()) {
  const raw = String(text || '');
  if (!raw) return null;

  // Explicit header: Retry-After: 120
  const headerMatch = raw.match(/retry[-_ ]after\s*[:=]\s*(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds|m|min|mins|minutes|h|hr|hrs|hours|d|day|days)?/i);
  if (headerMatch) {
    const amount = Number(headerMatch[1]);
    const unit = (headerMatch[2] || 's').toLowerCase();
    if (Number.isFinite(amount) && amount >= 0) {
      if (unit.startsWith('d')) return Math.round(amount * 86400);
      if (unit.startsWith('h')) return Math.round(amount * 3600);
      if (unit.startsWith('m')) return Math.round(amount * 60);
      return Math.round(amount);
    }
  }

  // Compound durations: "in 2d 4h", "in 1h 30m", "in 2m 15s" (require word boundary + following digit & unit)
  const compoundRe =
    /\b(?:resets?\s+in|try\s+again\s+in|in|after|wait)\s+(?=\d)(?:(\d+)\s*d(?:ays?)?\b\s*)?(?:(\d+)\s*h(?:ours?|rs?)?\b\s*)?(?:(\d+)\s*m(?:in(?:ute)?s?)?\b\s*)?(?:(\d+)\s*s(?:ec(?:ond)?s?)?\b\s*)?/gi;
  let match;
  while ((match = compoundRe.exec(raw)) !== null) {
    if (match[1] || match[2] || match[3] || match[4]) {
      const d = Number(match[1] || 0);
      const h = Number(match[2] || 0);
      const m = Number(match[3] || 0);
      const s = Number(match[4] || 0);
      const total = d * 86400 + h * 3600 + m * 60 + s;
      if (total > 0) return total;
    }
  }

  // ISO timestamp reset: "resets at 2026-12-20T00:00:00Z"
  const isoMatch = raw.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/);
  if (isoMatch) {
    const ts = Date.parse(isoMatch[1]);
    if (Number.isFinite(ts) && ts > nowMs) {
      return Math.round((ts - nowMs) / 1000);
    }
  }

  return null;
}

export function extractResetIso(text = '', nowMs = Date.now()) {
  const raw = String(text || '');
  const isoMatch = raw.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/);
  if (isoMatch) {
    const iso = toIsoString(isoMatch[1]);
    if (iso) return iso;
  }
  const utcMatch = raw.match(/\b(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s*UTC)\b/i);
  if (utcMatch) {
    const iso = toIsoString(utcMatch[1]);
    if (iso) return iso;
  }
  const secs = parseRetryAfterSeconds(raw, nowMs);
  if (secs && secs > 0) {
    return new Date(nowMs + secs * 1000).toISOString();
  }
  return '';
}

function inferBucketWindow(id = '', label = '') {
  const hay = `${id} ${label}`.toLowerCase();
  if (/(?:\b5h\b|5[- ]?hour|five[- ]?hour)/.test(hay)) return '5h';
  if (/weekly|\bweek\b|\b7d\b/.test(hay)) return 'weekly';
  if (/daily|\bday\b|\b24h\b/.test(hay)) return 'daily';
  if (/monthly|\bmonth\b|\b30d\b/.test(hay)) return 'monthly';
  if (/session/.test(hay)) return 'session';
  return '';
}

function hasQuotaMetrics(obj) {
  if (!obj || typeof obj !== 'object') return false;
  return (
    obj.used !== undefined ||
    obj.limit !== undefined ||
    obj.quota !== undefined ||
    obj.max !== undefined ||
    obj.remaining !== undefined ||
    obj.percentUsed !== undefined ||
    obj.percent_used !== undefined ||
    obj.usedPercent !== undefined ||
    obj.used_percent !== undefined ||
    obj.percentRemaining !== undefined ||
    obj.percent_remaining !== undefined ||
    obj.remainingPercent !== undefined ||
    obj.remaining_percent !== undefined ||
    obj.remainingFraction !== undefined ||
    obj.remaining_fraction !== undefined ||
    obj.usedFraction !== undefined ||
    obj.used_fraction !== undefined ||
    obj.utilization !== undefined
  );
}

function deriveBucketStatus(percentUsed, fallback = 'ok') {
  if (percentUsed === null || percentUsed === undefined) return fallback;
  if (percentUsed >= 100) return 'exhausted';
  if (percentUsed >= 80) return 'warning';
  return 'ok';
}

export function normalizeQuotaBucket(raw, { nowMs = Date.now(), fallbackId = 'quota', fallbackLabel = 'Quota' } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || raw.key || raw.window || raw.model || raw.modelId || raw.name || fallbackId)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:-]+/g, '-') || fallbackId;
  const label = String(
    raw.label || raw.title || raw.displayName || raw.display_name || raw.name || raw.model || raw.window || fallbackLabel
  ).trim();

  let used = toNumberOrNull(raw.used ?? raw.usage ?? raw.consumed ?? raw.current ?? raw.usedTokens ?? raw.used_tokens);
  let limit = toNumberOrNull(raw.limit ?? raw.quota ?? raw.max ?? raw.total ?? raw.cap ?? raw.limitTokens ?? raw.limit_tokens);
  let remaining = toNumberOrNull(raw.remaining ?? raw.available ?? raw.left ?? raw.remainingTokens ?? raw.remaining_tokens);

  let percentUsed = clampPercent(
    raw.percentUsed ?? raw.percent_used ?? raw.usedPercent ?? raw.used_percent
  );
  let percentRemaining = clampPercent(
    raw.percentRemaining ?? raw.percent_remaining ?? raw.remainingPercent ?? raw.remaining_percent
  );

  // Fractional values (0..1)
  const remainingFraction = toNumberOrNull(raw.remainingFraction ?? raw.remaining_fraction);
  if (percentRemaining === null && remainingFraction !== null) {
    percentRemaining = clampPercent(remainingFraction <= 1 ? remainingFraction * 100 : remainingFraction);
  }
  const usedFraction = toNumberOrNull(raw.usedFraction ?? raw.used_fraction ?? raw.utilization ?? raw.ratio);
  if (percentUsed === null && usedFraction !== null) {
    percentUsed = clampPercent(usedFraction <= 1 ? usedFraction * 100 : usedFraction);
  }

  if (limit !== null && limit > 0) {
    if (used === null && remaining !== null) used = Math.max(0, limit - remaining);
    if (remaining === null && used !== null) remaining = Math.max(0, limit - used);
    if (percentUsed === null && used !== null) percentUsed = clampPercent((used / limit) * 100);
    if (percentRemaining === null && remaining !== null) percentRemaining = clampPercent((remaining / limit) * 100);
  }

  if (percentUsed === null && percentRemaining !== null) {
    percentUsed = clampPercent(100 - percentRemaining);
  }
  if (percentRemaining === null && percentUsed !== null) {
    percentRemaining = clampPercent(100 - percentUsed);
  }

  const rawReset =
    raw.resetAt ?? raw.reset_at ?? raw.resetsAt ?? raw.resets_at ?? raw.resetTime ?? raw.reset_time ?? raw.nextReset;
  let resetAt = toIsoString(rawReset);
  let resetText = String(raw.resetText ?? raw.reset_text ?? raw.resetIn ?? raw.reset_in ?? '').trim();
  if (!resetAt && resetText) {
    resetAt = extractResetIso(resetText, nowMs);
  }
  if (resetAt && !resetText) {
    resetText = formatRelativeReset(resetAt, nowMs);
  }

  const rawStatus = String(raw.status || '').trim().toLowerCase();
  const status =
    rawStatus && STATUS_PRIORITY[rawStatus] !== undefined
      ? rawStatus
      : raw.exhausted === true || raw.isExhausted === true
        ? 'exhausted'
        : deriveBucketStatus(percentUsed, 'unknown');

  const group = String(raw.group || '').trim();
  const groupDescription = String(raw.groupDescription || raw.group_description || '').trim();
  const windowName = String(raw.window || inferBucketWindow(id, label)).trim().toLowerCase();
  const description = String(raw.description || '').trim();

  return {
    id,
    label,
    group,
    groupDescription,
    window: windowName,
    description,
    used,
    limit,
    remaining,
    percentUsed,
    percentRemaining,
    resetAt,
    resetText,
    status,
  };
}

/**
 * Parse `agy usage --json` (or plain-text `agy usage`) stdout/stderr into a normalized quota snapshot.
 */
export function parseAgyUsageOutput(stdout = '', stderr = '', { now = new Date() } = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const checkedAt = nowDate.toISOString();
  const rawOut = String(stdout || '').trim();
  const rawErr = String(stderr || '').trim();
  const combined = `${rawOut}\n${rawErr}`.trim();

  if (/(?:not logged in|unauthenticated|unauthorized|login required|sign in|credentials?\s+missing)/i.test(combined)) {
    return {
      harness: 'agy',
      status: 'unauthenticated',
      source: 'cli',
      checkedAt,
      stale: false,
      plan: '',
      buckets: [],
      percentUsed: null,
      percentRemaining: null,
      resetAt: '',
      resetText: '',
      lastAlert: null,
      summary: 'Authentication required — run `agy login` on the runner host.',
      error: rawErr || rawOut,
    };
  }

  let plan = '';
  const buckets = [];

  if (rawOut) {
    let parsedJson = null;
    try {
      parsedJson = JSON.parse(rawOut);
    } catch {
      // Try extracting JSON object/array from mixed stdout
      const firstBrace = rawOut.indexOf('{');
      const firstBracket = rawOut.indexOf('[');
      const start =
        firstBrace >= 0 && firstBracket >= 0
          ? Math.min(firstBrace, firstBracket)
          : Math.max(firstBrace, firstBracket);
      if (start >= 0) {
        try {
          parsedJson = JSON.parse(rawOut.slice(start));
        } catch {
          parsedJson = null;
        }
      }
    }

    if (parsedJson && typeof parsedJson === 'object') {
      plan = String(
        parsedJson.plan ||
          parsedJson.tier ||
          parsedJson.subscription ||
          parsedJson.account?.plan ||
          parsedJson.account?.tier ||
          ''
      ).trim();

      const candidates = [];
      if (Array.isArray(parsedJson)) {
        candidates.push(...parsedJson);
      } else {
        // 1. Native `agy usage --json` structure: command.data.groups[].buckets[]
        const groupSources = [
          parsedJson.command?.data?.groups,
          parsedJson.data?.groups,
          parsedJson.groups,
        ];
        for (const groups of groupSources) {
          if (!Array.isArray(groups)) continue;
          for (const g of groups) {
            if (!g || typeof g !== 'object' || !Array.isArray(g.buckets)) continue;
            const groupName = String(g.name || g.label || g.id || '').trim();
            const groupDesc = String(g.description || '').trim();
            for (const b of g.buckets) {
              if (!b || typeof b !== 'object') continue;
              candidates.push({
                ...b,
                group: b.group || groupName,
                groupDescription: b.groupDescription || groupDesc,
                label: b.label || b.name || b.id || groupName,
              });
            }
          }
        }

        // 2. Fallback: parse TSV `response` string if command.data.groups wasn't present
        if (candidates.length === 0 && typeof parsedJson.response === 'string' && parsedJson.response.includes('\t')) {
          const tsvLines = parsedJson.response.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
          for (const line of tsvLines) {
            const cols = line.split('\t').map((c) => c.trim());
            if (cols.length >= 3 && /^\d+(?:\.\d+)?%$/.test(cols[2])) {
              const pct = Number(cols[2].replace('%', ''));
              const isUsed = /\bused\b/i.test(cols[1]);
              candidates.push({
                id: `${cols[0]}-${cols[1]}`.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
                group: cols[0],
                label: cols[1],
                window: inferBucketWindow(cols[1], cols[1]),
                ...(isUsed ? { percentUsed: pct } : { percentRemaining: pct }),
                resetAt: cols[3] || '',
              });
            }
          }
        }

        // 3. Generic JSON quota shapes (buckets, quotas, models, limits, windows, etc.)
        if (candidates.length === 0) {
          const listKeys = ['buckets', 'quotas', 'models', 'limits', 'windows', 'tiers', 'items', 'entries'];
          for (const key of listKeys) {
            const val = parsedJson[key];
            if (Array.isArray(val)) {
              candidates.push(...val);
            } else if (val && typeof val === 'object') {
              for (const [k, v] of Object.entries(val)) {
                if (v && typeof v === 'object') {
                  candidates.push({ id: k, label: v.label || v.name || k, ...v });
                }
              }
            }
          }
          // Check named window objects like weekly, daily, session, usage (only if they carry quota metrics)
          for (const winKey of ['weekly', 'daily', 'session', 'monthly', 'usage', 'quota']) {
            const val = parsedJson[winKey];
            if (val && typeof val === 'object' && !Array.isArray(val) && hasQuotaMetrics(val)) {
              candidates.push({
                id: winKey,
                label: winKey.charAt(0).toUpperCase() + winKey.slice(1) + ' Quota',
                window: winKey === 'usage' || winKey === 'quota' ? '' : winKey,
                ...val,
              });
            }
          }
          // Top-level flat object with used/limit/percentUsed/remainingFraction
          if (candidates.length === 0 && hasQuotaMetrics(parsedJson)) {
            candidates.push({ id: 'primary', label: 'Account Quota', ...parsedJson });
          }
        }
      }

      const seenIds = new Set();
      for (let i = 0; i < candidates.length; i++) {
        const b = normalizeQuotaBucket(candidates[i], {
          nowMs,
          fallbackId: `bucket-${i + 1}`,
          fallbackLabel: `Quota ${i + 1}`,
        });
        if (b && !seenIds.has(b.id)) {
          seenIds.add(b.id);
          buckets.push(b);
        }
      }
    } else {
      // Plain-text fallback parser for `agy usage` text output
      const planMatch = rawOut.match(/(?:plan|tier|subscription)\s*[:=]\s*([^\r\n]+)/i);
      if (planMatch) plan = planMatch[1].trim();

      const lines = rawOut
        .replace(/\r[^\n]*\r/g, '\n')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      for (const line of lines) {
        if (/^quota\s*:?$/i.test(line)) continue;
        const resetAt = extractResetIso(line, nowMs);
        const resetText = resetAt ? formatRelativeReset(resetAt, nowMs) : '';

        // Tabular `agy usage` rows: "Gemini Models   Weekly Limit Remaining   94%   2026-12-21 16:30 UTC"
        const tableCols = line.split(/\t|\s{2,}/).map((c) => c.trim()).filter(Boolean);
        if (tableCols.length >= 3 && /^\d+(?:\.\d+)?%$/.test(tableCols[2])) {
          const pct = Number(tableCols[2].replace('%', ''));
          const isUsed = /\bused\b/i.test(tableCols[1]);
          const b = normalizeQuotaBucket(
            {
              id: `${tableCols[0]}-${tableCols[1]}`.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
              group: tableCols[0],
              label: tableCols[1],
              window: inferBucketWindow(tableCols[1], tableCols[1]),
              ...(isUsed ? { percentUsed: pct } : { percentRemaining: pct }),
              resetAt: toIsoString(tableCols[3]) || resetAt,
              resetText,
            },
            { nowMs }
          );
          if (b) {
            buckets.push(b);
            continue;
          }
        }

        const pctUsedMatch = line.match(/^([^:|\t(]+?)\s*[:|\-]?\s*(\d+(?:\.\d+)?)\s*%\s*(?:used|utilized|consumed)/i);
        const pctRemMatch = line.match(/^([^:|\t(]+?)\s*[:|\-]?\s*(\d+(?:\.\d+)?)\s*%\s*(?:remaining|left|available)/i);
        const ratioMatch = line.match(/^([^:|\t(]+?)\s*[:|\-]?\s*(\d[\d,]*)\s*\/\s*(\d[\d,]*)/);

        if (pctUsedMatch) {
          const b = normalizeQuotaBucket(
            {
              label: pctUsedMatch[1].trim(),
              percentUsed: Number(pctUsedMatch[2]),
              resetAt,
              resetText,
            },
            { nowMs }
          );
          if (b) buckets.push(b);
        } else if (pctRemMatch) {
          const b = normalizeQuotaBucket(
            {
              label: pctRemMatch[1].trim(),
              percentRemaining: Number(pctRemMatch[2]),
              resetAt,
              resetText,
            },
            { nowMs }
          );
          if (b) buckets.push(b);
        } else if (ratioMatch) {
          const used = Number(ratioMatch[2].replace(/,/g, ''));
          const limit = Number(ratioMatch[3].replace(/,/g, ''));
          const b = normalizeQuotaBucket(
            {
              label: ratioMatch[1].trim(),
              used,
              limit,
              resetAt,
              resetText,
            },
            { nowMs }
          );
          if (b) buckets.push(b);
        }
      }
    }
  }

  // Pick highest-pressure bucket as primary summary metric
  let primaryBucket = null;
  for (const b of buckets) {
    if (!primaryBucket) {
      primaryBucket = b;
      continue;
    }
    const curPct = primaryBucket.percentUsed ?? -1;
    const nextPct = b.percentUsed ?? -1;
    if (nextPct > curPct) primaryBucket = b;
  }

  let status = 'unknown';
  if (primaryBucket) {
    status = primaryBucket.status !== 'unknown' ? primaryBucket.status : deriveBucketStatus(primaryBucket.percentUsed, 'ok');
  } else if (/(?:exhausted|0%\s*remaining|weekly.*limit\s*reached)/i.test(combined)) {
    status = 'exhausted';
  } else if (/(?:\b429\b|rate[- ]?limit|too many requests)/i.test(combined)) {
    status = 'rate_limited';
  } else if (rawOut && !rawErr) {
    status = 'ok';
  }

  const percentUsed = primaryBucket?.percentUsed ?? (status === 'exhausted' ? 100 : null);
  const percentRemaining = primaryBucket?.percentRemaining ?? (percentUsed !== null ? clampPercent(100 - percentUsed) : null);
  const resetAt = primaryBucket?.resetAt || extractResetIso(combined, nowMs);
  const resetText = primaryBucket?.resetText || (resetAt ? formatRelativeReset(resetAt, nowMs) : '');

  let summary = 'Quota telemetry ready';
  if (status === 'exhausted') {
    summary = resetText ? `Quota exhausted · resets ${resetText}` : 'Quota exhausted';
  } else if (status === 'rate_limited') {
    summary = resetText ? `Rate limited · retry ${resetText}` : 'Rate limited (429)';
  } else if (buckets.length > 1 && buckets.some((b) => b.window === '5h' || b.window === 'weekly')) {
    const primaryGroup = primaryBucket?.group || buckets[0]?.group || '';
    const groupBuckets = primaryGroup ? buckets.filter((b) => b.group === primaryGroup) : buckets;
    const parts = groupBuckets
      .filter((b) => b.percentRemaining !== null && b.percentRemaining !== undefined)
      .map((b) => {
        const winLabel = b.window === '5h' ? '5h' : b.window === 'weekly' ? 'weekly' : b.label;
        return `${Math.round(b.percentRemaining)}% ${winLabel} left${b.resetText ? ` (resets ${b.resetText})` : ''}`;
      });
    summary = parts.length
      ? `${primaryGroup ? `${primaryGroup}: ` : ''}${parts.join(' · ')}`
      : `${percentRemaining}% remaining${resetText ? ` · resets ${resetText}` : ''}`;
  } else if (percentRemaining !== null) {
    summary = `${percentRemaining}% remaining (${percentUsed}% used)${resetText ? ` · resets ${resetText}` : ''}`;
  } else if (rawErr) {
    summary = rawErr.slice(0, 140);
  }

  return {
    harness: 'agy',
    status,
    source: 'cli',
    checkedAt,
    stale: false,
    plan,
    buckets,
    percentUsed,
    percentRemaining,
    resetAt,
    resetText,
    lastAlert: null,
    summary,
    error: status === 'unknown' ? rawErr : '',
  };
}

/**
 * Classify ACP/CLI error & stderr output for HTTP 429 / weekly or hard quota exhaustion.
 * Returns null if the failure is unrelated to quota/rate limits.
 */
export function classifyQuotaError({
  error = '',
  stderr = '',
  response = '',
  code = null,
  stopReason = '',
  harness = DEFAULT_HARNESS_ID,
  model = '',
  now = new Date(),
} = {}) {
  const normalizedHarness = normalizeHarnessId(harness, DEFAULT_HARNESS_ID);
  const displayName = HARNESS_DISPLAY_NAMES[normalizedHarness] || normalizedHarness;
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const occurredAt = nowDate.toISOString();

  // Only inspect response if error/stderr are empty or response looks like a short error line
  const parts = [String(error || ''), String(stderr || '')];
  if (String(response || '').length <= 600 || /^error[:\s]/i.test(String(response || '').trim())) {
    parts.push(String(response || ''));
  }
  const combined = parts.filter(Boolean).join('\n').trim();
  if (!combined) return null;

  const isWeeklyQuota =
    /weekly\s+(?:usage\s+|token\s+|request\s+)?(?:quota|limit|cap)/i.test(combined) ||
    /(?:quota|limit)\s+(?:exceeded|exhausted|reached|depleted)[\s\S]{0,80}(?:week|monday|sunday|\d+\s*d(?:ays?)?)/i.test(combined) ||
    /antigravity[\s\S]{0,60}weekly/i.test(combined);

  const isHardQuota =
    isWeeklyQuota ||
    /(?:quota|credit|billing)\s*(?:exceeded|exhausted|depleted|reached|hard\s*limit)/i.test(combined) ||
    /(?:exceeded|exhausted|out\s+of)\s+(?:your\s+)?(?:current\s+|daily\s+|monthly\s+|free\s+|account\s+)?(?:quota|credits|usage\s+limit)/i.test(combined) ||
    /\binsufficient_quota\b/i.test(combined) ||
    /\bdaily\s+(?:quota|limit)\b/i.test(combined) ||
    /\busage\s+limit\s+(?:reached|exceeded)\b/i.test(combined) ||
    /\b0%\s*(?:quota\s*)?remaining\b/i.test(combined);

  const has429 =
    /\b(?:http(?:\s+status)?\s*|status(?:\s+code)?\s*[:=]?\s*|code\s*[:=]?\s*|error\s+)429\b/i.test(combined) ||
    /\b429\s+(?:too many requests|resource_exhausted|rate[\s_-]?limit)/i.test(combined);

  const isRateLimited =
    has429 ||
    /\btoo\s+many\s+requests\b/i.test(combined) ||
    /\brate[\s_-]?limit(?:ed|ing|\s+exceeded|\s+reached)?\b/i.test(combined) ||
    /\bRESOURCE_EXHAUSTED\b/.test(combined) ||
    /\b(?:requests|tokens)\s+per\s+minute\b/i.test(combined) ||
    /\b(?:RPM|TPM|RPD|TPD)\s*(?:limit|exceeded|quota)\b/i.test(combined);

  if (!isWeeklyQuota && !isHardQuota && !isRateLimited) {
    return null;
  }

  const kind = isWeeklyQuota
    ? 'weekly_quota_exhausted'
    : isHardQuota
      ? 'quota_exhausted'
      : 'rate_limited';

  const alertCode =
    kind === 'weekly_quota_exhausted'
      ? 'WEEKLY_QUOTA_EXHAUSTED'
      : kind === 'quota_exhausted'
        ? 'QUOTA_EXHAUSTED'
        : 'RATE_LIMITED';

  const severity = kind === 'rate_limited' ? 'warning' : 'critical';
  const status = kind === 'rate_limited' ? 'rate_limited' : 'exhausted';
  const httpStatus = has429 || /RESOURCE_EXHAUSTED/.test(combined) ? 429 : null;
  const retryAfterSeconds = parseRetryAfterSeconds(combined, nowMs);
  const resetAt = extractResetIso(combined, nowMs);
  const resetText = resetAt
    ? formatRelativeReset(resetAt, nowMs)
    : retryAfterSeconds
      ? formatRelativeReset(new Date(nowMs + retryAfterSeconds * 1000), nowMs)
      : '';

  const modelSuffix = model ? ` (${model})` : '';
  let title;
  let message;
  if (kind === 'weekly_quota_exhausted') {
    title = `Weekly Quota Exhausted — ${displayName}`;
    message = `${displayName}${modelSuffix} hit its weekly quota limit${resetText ? ` (resets ${resetText})` : ''}. Switch to another available harness below to keep working immediately.`;
  } else if (kind === 'quota_exhausted') {
    title = `Quota Exhausted — ${displayName}`;
    message = `${displayName}${modelSuffix} reported exhausted quota${resetText ? ` (resets ${resetText})` : ''}. Fail over to another installed harness or wait for quota reset.`;
  } else {
    title = `Rate Limited${httpStatus ? ` (HTTP ${httpStatus})` : ''} — ${displayName}`;
    message = `${displayName}${modelSuffix} was rate-limited${resetText ? ` (retry ${resetText})` : ''}. You can retry shortly or switch to another available harness immediately.`;
  }

  const excerptLine = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) =>
      /(?:429|quota|rate[\s_-]?limit|RESOURCE_EXHAUSTED|too many requests|weekly|insufficient_quota)/i.test(l)
    ) || combined.split(/\r?\n/)[0] || '';

  return {
    kind,
    code: alertCode,
    status,
    httpStatus,
    severity,
    harness: normalizedHarness,
    model: String(model || '').trim(),
    exitCode: code,
    stopReason: String(stopReason || '').trim(),
    title,
    message,
    excerpt: excerptLine.slice(0, 300),
    retryAfterSeconds,
    resetAt,
    resetText,
    occurredAt,
  };
}

function isRuntimeSignalActive(signal, nowMs = Date.now()) {
  if (!signal || typeof signal !== 'object') return false;
  const resetTs = signal.resetAt ? Date.parse(signal.resetAt) : NaN;
  if (Number.isFinite(resetTs)) {
    return resetTs > nowMs;
  }
  const occurredTs = signal.occurredAt ? Date.parse(signal.occurredAt) : NaN;
  if (!Number.isFinite(occurredTs)) return false;
  return nowMs - occurredTs < DEFAULT_RUNTIME_SIGNAL_TTL_MS;
}

function mergeRuntimeSignalIntoSnapshot(snapshot, runtimeSignal, nowMs = Date.now()) {
  if (!runtimeSignal || !isRuntimeSignalActive(runtimeSignal, nowMs)) {
    return snapshot;
  }
  const signalStatus = runtimeSignal.status || (runtimeSignal.kind === 'rate_limited' ? 'rate_limited' : 'exhausted');
  const currentPrio = STATUS_PRIORITY[snapshot.status] ?? 1;
  const signalPrio = STATUS_PRIORITY[signalStatus] ?? 3;
  const nextStatus = signalPrio >= currentPrio || snapshot.status === 'unknown' ? signalStatus : snapshot.status;
  const resetAt = runtimeSignal.resetAt || snapshot.resetAt || '';
  const resetText = resetAt ? formatRelativeReset(resetAt, nowMs) : runtimeSignal.resetText || snapshot.resetText || '';
  return {
    ...snapshot,
    status: nextStatus,
    percentUsed: nextStatus === 'exhausted' && snapshot.percentUsed === null ? 100 : snapshot.percentUsed,
    percentRemaining: nextStatus === 'exhausted' && snapshot.percentRemaining === null ? 0 : snapshot.percentRemaining,
    resetAt,
    resetText,
    lastAlert: runtimeSignal,
    summary: runtimeSignal.message || snapshot.summary,
  };
}

/**
 * Probe `agy` quota via `agy usage --json` (falling back to text parsing).
 */
export async function probeAgyQuota({
  command = 'agy',
  execFn = defaultExecCommand,
  env = {},
  now = new Date(),
  runtimeSignal = null,
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const checkedAt = nowDate.toISOString();

  try {
    let res = await execFn(command, ['usage', '--json'], { timeoutMs: 15000, env });
    if (!res.ok && !res.enoent && /unknown flag|--json/i.test(`${res.stderr} ${res.stdout}`)) {
      res = await execFn(command, ['usage'], { timeoutMs: 15000, env });
    }
    if (res.enoent) {
      return {
        harness: 'agy',
        status: 'unavailable',
        source: 'unavailable',
        checkedAt,
        stale: false,
        plan: '',
        buckets: [],
        percentUsed: null,
        percentRemaining: null,
        resetAt: '',
        resetText: '',
        lastAlert: null,
        summary: 'agy CLI not installed on runner',
        error: res.stderr || 'not found',
      };
    }

    const parsed = parseAgyUsageOutput(res.stdout, res.stderr, { now: nowDate });
    const alertFromProbe =
      !res.ok
        ? classifyQuotaError({
            error: res.stderr || res.stdout,
            stderr: res.stderr,
            code: res.code,
            harness: 'agy',
            now: nowDate,
          })
        : null;
    const withProbeAlert = alertFromProbe
      ? mergeRuntimeSignalIntoSnapshot(parsed, alertFromProbe, nowMs)
      : parsed;
    return mergeRuntimeSignalIntoSnapshot(withProbeAlert, runtimeSignal, nowMs);
  } catch (err) {
    const base = {
      harness: 'agy',
      status: 'unknown',
      source: 'cli',
      checkedAt,
      stale: false,
      plan: '',
      buckets: [],
      percentUsed: null,
      percentRemaining: null,
      resetAt: '',
      resetText: '',
      lastAlert: null,
      summary: `Quota probe error: ${err?.message || String(err)}`,
      error: err?.message || String(err),
    };
    return mergeRuntimeSignalIntoSnapshot(base, runtimeSignal, nowMs);
  }
}

/**
 * Probe OpenCode provider/auth readiness and optional CLI usage/runtime 429 signals.
 */
export async function probeOpenCodeQuota({
  command = 'opencode',
  installed = true,
  authenticated = null,
  execFn = null,
  fsImpl = fs,
  env = {},
  now = new Date(),
  runtimeSignal = null,
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const checkedAt = nowDate.toISOString();

  if (!installed) {
    return {
      harness: 'opencode',
      status: 'unavailable',
      source: 'unavailable',
      checkedAt,
      stale: false,
      plan: '',
      buckets: [],
      percentUsed: null,
      percentRemaining: null,
      resetAt: '',
      resetText: '',
      lastAlert: null,
      summary: 'OpenCode CLI not installed on runner',
      error: '',
    };
  }

  const mergedEnv = { ...process.env, ...env };
  const home = mergedEnv.HOME || os.homedir();
  const hasAuthFile =
    fsImpl.existsSync(path.join(home, '.local', 'share', 'opencode', 'auth.json')) ||
    fsImpl.existsSync(path.join(home, '.config', 'opencode', 'opencode.json'));
  const providers = [];
  if (mergedEnv.GEMINI_API_KEY || mergedEnv.GOOGLE_API_KEY || mergedEnv.GOOGLE_GENERATIVE_AI_API_KEY) {
    providers.push('Google/Gemini');
  }
  if (mergedEnv.ANTHROPIC_API_KEY) providers.push('Anthropic');
  if (mergedEnv.OPENAI_API_KEY) providers.push('OpenAI');
  if (mergedEnv.OPENROUTER_API_KEY) providers.push('OpenRouter');

  const isAuthed =
    authenticated !== null ? Boolean(authenticated || hasAuthFile || providers.length > 0) : Boolean(hasAuthFile || providers.length > 0);

  let buckets = [];
  let source = 'probe';
  if (typeof execFn === 'function') {
    try {
      const res = await execFn(command, ['usage', '--json'], { timeoutMs: 4000, env });
      if (res?.ok && res.stdout) {
        const parsed = parseAgyUsageOutput(res.stdout, res.stderr, { now: nowDate });
        if (parsed.buckets.length > 0) {
          buckets = parsed.buckets;
          source = 'cli';
        }
      }
    } catch {
      // Optional probe; OpenCode CLI may not implement `usage --json`
    }
  }

  const primary = buckets[0] || null;
  const plan = providers.length > 0 ? providers.join(', ') : hasAuthFile ? 'Configured Auth' : '';
  const base = {
    harness: 'opencode',
    status: !isAuthed
      ? 'unauthenticated'
      : primary && primary.status !== 'unknown'
        ? primary.status
        : 'ok',
    source,
    checkedAt,
    stale: false,
    plan,
    buckets,
    percentUsed: primary?.percentUsed ?? null,
    percentRemaining: primary?.percentRemaining ?? null,
    resetAt: primary?.resetAt || '',
    resetText: primary?.resetText || '',
    lastAlert: null,
    summary: !isAuthed
      ? 'OpenCode installed — configure provider credentials to enable failover'
      : primary?.percentUsed !== null && primary?.percentUsed !== undefined
        ? `${primary.percentUsed}% used (${primary.percentRemaining}% remaining)`
        : `Ready (${plan || 'authenticated'}) · live 429 tracking active`,
    error: '',
  };

  return mergeRuntimeSignalIntoSnapshot(base, runtimeSignal, nowMs);
}

/**
 * Probe Gemini CLI auth tier (OAuth vs API key) and merge runtime 429/quota signals.
 */
export async function probeGeminiQuota({
  command = 'gemini',
  installed = true,
  authenticated = null,
  execFn = null,
  fsImpl = fs,
  env = {},
  now = new Date(),
  runtimeSignal = null,
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const checkedAt = nowDate.toISOString();

  if (!installed) {
    return {
      harness: 'gemini',
      status: 'unavailable',
      source: 'unavailable',
      checkedAt,
      stale: false,
      plan: '',
      buckets: [],
      percentUsed: null,
      percentRemaining: null,
      resetAt: '',
      resetText: '',
      lastAlert: null,
      summary: 'Gemini CLI not installed on runner',
      error: '',
    };
  }

  const mergedEnv = { ...process.env, ...env };
  const home = mergedEnv.HOME || os.homedir();
  const hasOauth =
    fsImpl.existsSync(path.join(home, '.gemini', 'oauth_creds.json')) ||
    fsImpl.existsSync(path.join(home, '.gemini', 'google_accounts.json'));
  const hasApiKey = Boolean(mergedEnv.GEMINI_API_KEY || mergedEnv.GOOGLE_API_KEY);
  const hasProject = Boolean(mergedEnv.GOOGLE_CLOUD_PROJECT);
  const isAuthed =
    authenticated !== null ? Boolean(authenticated || hasOauth || hasApiKey || hasProject) : Boolean(hasOauth || hasApiKey || hasProject);

  const plan = hasApiKey
    ? 'Gemini API Key'
    : hasOauth
      ? 'Google OAuth'
      : hasProject
        ? 'Google Cloud'
        : '';

  let buckets = [];
  let source = 'probe';
  if (typeof execFn === 'function') {
    try {
      const res = await execFn(command, ['usage', '--json'], { timeoutMs: 4000, env });
      if (res?.ok && res.stdout) {
        const parsed = parseAgyUsageOutput(res.stdout, res.stderr, { now: nowDate });
        if (parsed.buckets.length > 0) {
          buckets = parsed.buckets;
          source = 'cli';
        }
      }
    } catch {
      // Optional CLI usage probe
    }
  }

  const primary = buckets[0] || null;
  const base = {
    harness: 'gemini',
    status: !isAuthed
      ? 'unauthenticated'
      : primary && primary.status !== 'unknown'
        ? primary.status
        : 'ok',
    source,
    checkedAt,
    stale: false,
    plan,
    buckets,
    percentUsed: primary?.percentUsed ?? null,
    percentRemaining: primary?.percentRemaining ?? null,
    resetAt: primary?.resetAt || '',
    resetText: primary?.resetText || '',
    lastAlert: null,
    summary: !isAuthed
      ? 'Gemini CLI installed — sign in or set GEMINI_API_KEY'
      : primary?.percentUsed !== null && primary?.percentUsed !== undefined
        ? `${primary.percentUsed}% used (${primary.percentRemaining}% remaining)`
        : `Ready (${plan || 'authenticated'}) · live 429 tracking active`,
    error: '',
  };

  return mergeRuntimeSignalIntoSnapshot(base, runtimeSignal, nowMs);
}

/**
 * Probe quota/readiness across all known harnesses on the host runner.
 */
export async function probeAllHarnessQuotas({
  harnesses = [],
  overrides = {},
  runtimeSignals = {},
  execFn = defaultExecCommand,
  fsImpl = fs,
  env = {},
  now = new Date(),
  intervalMs = DEFAULT_QUOTA_PROBE_INTERVAL_MS,
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const checkedAt = nowDate.toISOString();
  const signalMap =
    runtimeSignals instanceof Map
      ? Object.fromEntries(runtimeSignals.entries())
      : runtimeSignals || {};

  const harnessEntries = new Map();
  for (const h of Array.isArray(harnesses) ? harnesses : []) {
    if (!h || !h.id) continue;
    harnessEntries.set(normalizeHarnessId(h.id), h);
  }
  for (const builtinId of BUILTIN_HARNESS_IDS) {
    if (!harnessEntries.has(builtinId)) {
      harnessEntries.set(builtinId, { id: builtinId, installed: false, authenticated: false, command: builtinId });
    }
  }

  const results = {};
  await Promise.all(
    Array.from(harnessEntries.entries()).map(async ([id, info]) => {
      const cmd = overrides?.[id]?.command || info.command || id;
      const runtimeSignal = signalMap[id] || null;
      if (!info.installed) {
        results[id] = {
          harness: id,
          status: 'unavailable',
          source: 'unavailable',
          checkedAt,
          stale: false,
          plan: '',
          buckets: [],
          percentUsed: null,
          percentRemaining: null,
          resetAt: '',
          resetText: '',
          lastAlert: null,
          summary: `${HARNESS_DISPLAY_NAMES[id] || id} not installed on runner`,
          error: '',
        };
        return;
      }

      if (id === 'agy') {
        results[id] = await probeAgyQuota({ command: cmd, execFn, env, now: nowDate, runtimeSignal });
      } else if (id === 'opencode') {
        results[id] = await probeOpenCodeQuota({
          command: cmd,
          installed: true,
          authenticated: info.authenticated,
          fsImpl,
          env,
          now: nowDate,
          runtimeSignal,
        });
      } else if (id === 'gemini') {
        results[id] = await probeGeminiQuota({
          command: cmd,
          installed: true,
          authenticated: info.authenticated,
          fsImpl,
          env,
          now: nowDate,
          runtimeSignal,
        });
      } else {
        const base = {
          harness: id,
          status: info.authenticated ? 'ok' : 'unauthenticated',
          source: 'probe',
          checkedAt,
          stale: false,
          plan: '',
          buckets: [],
          percentUsed: null,
          percentRemaining: null,
          resetAt: '',
          resetText: '',
          lastAlert: null,
          summary: info.authenticated ? 'Ready' : 'Authentication needed',
          error: '',
        };
        results[id] = mergeRuntimeSignalIntoSnapshot(base, runtimeSignal, nowDate.getTime());
      }
    })
  );

  return {
    checkedAt,
    intervalMs,
    harnesses: results,
  };
}

/**
 * Recommend ordered failover harnesses excluding `currentHarness`.
 */
export function recommendFailoverHarnesses(quotaHarnesses = [], currentHarness = '') {
  const current = normalizeHarnessId(currentHarness);
  const candidates = (Array.isArray(quotaHarnesses) ? quotaHarnesses : [])
    .filter((h) => h && h.harness !== current && h.installed && h.status !== 'unavailable' && h.status !== 'unauthenticated')
    .map((h) => {
      const models = Array.isArray(h.models) ? h.models : [];
      const preferredModel =
        models.find((m) => m.isDefault)?.id ||
        models.find((m) => m.tier === 'pro')?.id ||
        models[0]?.id ||
        '';
      return {
        harness: h.harness,
        name: h.name || HARNESS_DISPLAY_NAMES[h.harness] || h.harness,
        status: h.status || 'unknown',
        installed: Boolean(h.installed),
        authenticated: Boolean(h.authenticated),
        model: preferredModel,
        fastModel: h.fastModel || '',
        percentRemaining: h.percentRemaining ?? null,
        summary: h.summary || '',
        reason:
          h.status === 'ok'
            ? 'Healthy & ready'
            : h.status === 'unknown'
              ? 'Installed & available'
              : h.status === 'warning'
                ? 'Available (elevated usage)'
                : h.status === 'rate_limited'
                  ? 'Recently rate-limited'
                  : 'Degraded',
      };
    });

  candidates.sort((a, b) => {
    const pa = STATUS_PRIORITY[a.status] ?? 9;
    const pb = STATUS_PRIORITY[b.status] ?? 9;
    if (pa !== pb) return pa - pb;
    const remA = a.percentRemaining ?? 50;
    const remB = b.percentRemaining ?? 50;
    return remB - remA;
  });

  return candidates.filter((c) => c.status !== 'exhausted');
}

/**
 * Aggregate runner-reported `capabilities.quota`, harness catalog, and recent DB quota alerts
 * into a unified `/api/quota` payload.
 */
export function buildQuotaStatus({
  runners = [],
  harnessesCatalog = null,
  recentQuotaAlerts = [],
  defaultHarness = DEFAULT_HARNESS_ID,
  now = new Date(),
} = {}) {
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const effectiveDefault = normalizeHarnessId(
    defaultHarness || harnessesCatalog?.defaultHarness,
    DEFAULT_HARNESS_ID
  );

  const catalogList = Array.isArray(harnessesCatalog?.harnesses) ? harnessesCatalog.harnesses : [];
  const byId = new Map();

  for (const h of catalogList) {
    const id = normalizeHarnessId(h.id);
    if (!id) continue;
    byId.set(id, {
      harness: id,
      name: h.name || HARNESS_DISPLAY_NAMES[id] || id,
      installed: Boolean(h.installed),
      authenticated: Boolean(h.authenticated),
      availableRunners: Array.isArray(h.availableRunners) ? [...h.availableRunners] : [],
      fastModel: h.fastModel || '',
      models: Array.isArray(h.models) ? h.models : [],
      status: h.installed ? (h.authenticated ? 'ok' : 'unauthenticated') : 'unavailable',
      source: h.installed ? 'catalog' : 'unavailable',
      checkedAt: '',
      stale: false,
      plan: '',
      buckets: [],
      percentUsed: null,
      percentRemaining: null,
      resetAt: '',
      resetText: '',
      lastAlert: null,
      summary: h.installed
        ? h.authenticated
          ? 'Installed on online runner (awaiting quota probe)'
          : 'Installed (authentication needed)'
        : 'Not installed on any online runner',
      error: '',
      runnerId: '',
    });
  }

  for (const builtinId of BUILTIN_HARNESS_IDS) {
    if (!byId.has(builtinId)) {
      byId.set(builtinId, {
        harness: builtinId,
        name: HARNESS_DISPLAY_NAMES[builtinId] || builtinId,
        installed: false,
        authenticated: false,
        availableRunners: [],
        fastModel: '',
        models: [],
        status: 'unavailable',
        source: 'unavailable',
        checkedAt: '',
        stale: false,
        plan: '',
        buckets: [],
        percentUsed: null,
        percentRemaining: null,
        resetAt: '',
        resetText: '',
        lastAlert: null,
        summary: 'Not installed on any online runner',
        error: '',
        runnerId: '',
      });
    }
  }

  const onlineRunners = (Array.isArray(runners) ? runners : []).filter(
    (r) => r && r.is_online !== false && r.status !== 'offline'
  );

  let latestCheckedAt = '';
  for (const runner of onlineRunners) {
    const quotaCap = runner.capabilities?.quota;
    if (!quotaCap || typeof quotaCap !== 'object') continue;
    const capCheckedAt = toIsoString(quotaCap.checkedAt || runner.last_heartbeat_at);
    if (capCheckedAt && (!latestCheckedAt || capCheckedAt > latestCheckedAt)) {
      latestCheckedAt = capCheckedAt;
    }
    const staleThreshold = Math.max(
      Number(quotaCap.intervalMs || DEFAULT_QUOTA_PROBE_INTERVAL_MS) * 3,
      DEFAULT_QUOTA_STALE_MS
    );

    const hMap = quotaCap.harnesses && typeof quotaCap.harnesses === 'object' ? quotaCap.harnesses : {};
    for (const [rawId, snap] of Object.entries(hMap)) {
      if (!snap || typeof snap !== 'object') continue;
      const id = normalizeHarnessId(snap.harness || rawId);
      if (!id) continue;
      const existing = byId.get(id) || {
        harness: id,
        name: HARNESS_DISPLAY_NAMES[id] || id,
        installed: snap.status !== 'unavailable',
        authenticated: snap.status !== 'unauthenticated' && snap.status !== 'unavailable',
        availableRunners: [],
        fastModel: '',
        models: [],
      };
      const snapChecked = toIsoString(snap.checkedAt || capCheckedAt);
      const existingTs = existing.checkedAt ? Date.parse(existing.checkedAt) : 0;
      const snapTs = snapChecked ? Date.parse(snapChecked) : 0;

      // Prefer installed snapshot over unavailable, or fresher checkedAt
      const shouldReplace =
        !existing.checkedAt ||
        (existing.status === 'unavailable' && snap.status !== 'unavailable') ||
        (snapTs >= existingTs && (snap.status !== 'unavailable' || !existing.installed));

      if (shouldReplace) {
        const isStale = Boolean(snapTs && nowMs - snapTs > staleThreshold);
        const normalizedBuckets = Array.isArray(snap.buckets)
          ? snap.buckets.map((b) => normalizeQuotaBucket(b, { nowMs })).filter(Boolean)
          : [];
        const resetAt = toIsoString(snap.resetAt);
        const resetText = resetAt ? formatRelativeReset(resetAt, nowMs) : String(snap.resetText || '');
        byId.set(id, {
          ...existing,
          installed: existing.installed || snap.status !== 'unavailable',
          authenticated:
            snap.status === 'unauthenticated'
              ? false
              : existing.authenticated || snap.status !== 'unavailable',
          status: snap.status || existing.status || 'unknown',
          source: snap.source || 'probe',
          checkedAt: snapChecked,
          stale: isStale,
          plan: String(snap.plan || ''),
          buckets: normalizedBuckets,
          percentUsed: clampPercent(snap.percentUsed),
          percentRemaining: clampPercent(snap.percentRemaining),
          resetAt,
          resetText,
          lastAlert: snap.lastAlert || existing.lastAlert || null,
          summary: String(snap.summary || existing.summary || ''),
          error: String(snap.error || ''),
          runnerId: runner.id || '',
        });
      }
    }
  }

  // Overlay recent runtime quota alerts from DB sessions when still active
  const normalizedRecentAlerts = [];
  for (const entry of Array.isArray(recentQuotaAlerts) ? recentQuotaAlerts : []) {
    if (!entry) continue;
    const alert = entry.alert || entry;
    const hId = normalizeHarnessId(entry.harness || alert.harness);
    if (!hId) continue;
    const occurredAt = toIsoString(entry.occurredAt || alert.occurredAt || entry.finished_at || entry.created_at);
    const enrichedAlert = {
      ...alert,
      harness: hId,
      model: entry.model || alert.model || '',
      sessionId: entry.sessionId || entry.id || '',
      itemId: entry.itemId || entry.item_id || '',
      project: entry.project || entry.project_slug || '',
      occurredAt,
    };
    normalizedRecentAlerts.push(enrichedAlert);

    const target = byId.get(hId);
    if (target && isRuntimeSignalActive(enrichedAlert, nowMs)) {
      const merged = mergeRuntimeSignalIntoSnapshot(target, enrichedAlert, nowMs);
      byId.set(hId, {
        ...target,
        ...merged,
        source: target.source === 'cli' ? 'cli' : 'runtime_signal',
      });
    }
  }

  const harnesses = Array.from(byId.values()).map((h) => ({
    ...h,
    isDefault: h.harness === effectiveDefault,
  }));

  // Attach per-harness failover options
  for (const h of harnesses) {
    h.failoverOptions = recommendFailoverHarnesses(harnesses, h.harness);
  }

  const byHarness = {};
  for (const h of harnesses) {
    byHarness[h.harness] = h;
  }

  // Derive overall status from installed harnesses (prioritizing the default harness)
  const installedList = harnesses.filter((h) => h.installed);
  let overallStatus = 'unknown';
  if (installedList.length > 0) {
    if (installedList.every((h) => h.status === 'exhausted')) {
      overallStatus = 'exhausted';
    } else if (installedList.some((h) => h.status === 'exhausted' || h.status === 'rate_limited')) {
      overallStatus = 'degraded';
    } else if (installedList.some((h) => h.status === 'warning')) {
      overallStatus = 'warning';
    } else if (installedList.some((h) => h.status === 'ok')) {
      overallStatus = 'ok';
    }
  }

  const failoverOptions = recommendFailoverHarnesses(harnesses, effectiveDefault);

  return {
    checkedAt: latestCheckedAt || nowDate.toISOString(),
    defaultHarness: effectiveDefault,
    overallStatus,
    harnesses,
    byHarness,
    recentAlerts: normalizedRecentAlerts.slice(0, 20),
    failoverOptions,
  };
}

// ---- Usage Rollup Aggregation (Daily & Weekly by Harness, Model, Project) ----

function toUtcDateKey(date) {
  return date.toISOString().slice(0, 10);
}

function getIsoWeekStartKey(date) {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = d.getUTCDay(); // 0=Sun..6=Sat
  const diffToMonday = day === 0 ? -6 : 1 - day;
  d.setUTCDate(d.getUTCDate() + diffToMonday);
  return toUtcDateKey(d);
}

function createEmptyRollup() {
  return {
    sessions: 0,
    completedSessions: 0,
    failedSessions: 0,
    cancelledSessions: 0,
    quotaAlertSessions: 0,
    inputTokens: 0,
    outputTokens: 0,
    thinkingTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    durationMs: 0,
    numTurns: 0,
  };
}

function addSessionToRollup(target, row) {
  const input = Number(row.input_tokens ?? row.usage?.input_tokens ?? 0);
  const output = Number(row.output_tokens ?? row.usage?.output_tokens ?? 0);
  const thinking = Number(row.thinking_tokens ?? row.usage?.thinking_tokens ?? 0);
  const cacheRead = Number(row.cache_read_tokens ?? row.usage?.cache_read_tokens ?? 0);
  const total = Number(row.total_tokens ?? row.usage?.total_tokens ?? input + output + thinking);
  const durationMs = Number(row.duration_ms ?? 0);
  const numTurns = Number(row.num_turns ?? 0);
  const status = String(row.status || '');
  const hasQuotaAlert = Boolean(row.metadata?.quota_alert);

  target.sessions += 1;
  if (status === 'completed') target.completedSessions += 1;
  else if (status === 'failed') target.failedSessions += 1;
  else if (status === 'cancelled') target.cancelledSessions += 1;
  if (hasQuotaAlert) target.quotaAlertSessions += 1;

  target.inputTokens += Number.isFinite(input) ? input : 0;
  target.outputTokens += Number.isFinite(output) ? output : 0;
  target.thinkingTokens += Number.isFinite(thinking) ? thinking : 0;
  target.cacheReadTokens += Number.isFinite(cacheRead) ? cacheRead : 0;
  target.totalTokens += Number.isFinite(total) ? total : 0;
  target.durationMs += Number.isFinite(durationMs) ? durationMs : 0;
  target.numTurns += Number.isFinite(numTurns) ? numTurns : 0;
}

/**
 * Aggregate normalized `agent_sessions` rows into daily & weekly rollups
 * grouped by harness, model, and project. Shared by DbStore and MemoryDbStore.
 */
export function aggregateUsageSessions(
  rows = [],
  { days = 7, project = '', harness = '', includeSubagents = false, now = new Date() } = {}
) {
  const safeDays = Math.min(90, Math.max(1, Math.round(Number(days || 7))));
  const nowDate = now instanceof Date ? now : new Date(now);
  const todayUtc = new Date(
    Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate())
  );
  const startUtc = new Date(todayUtc.getTime() - (safeDays - 1) * 86400000);
  const weekStartUtc = new Date(todayUtc.getTime() - 6 * 86400000);
  const todayKey = toUtcDateKey(todayUtc);

  const filterProject = String(project || '').trim().toLowerCase();
  const filterHarness = normalizeHarnessId(harness);

  // Pre-seed daily buckets so charts always have contiguous dates
  const dailyMap = new Map();
  for (let i = 0; i < safeDays; i++) {
    const d = new Date(startUtc.getTime() + i * 86400000);
    const key = toUtcDateKey(d);
    dailyMap.set(key, {
      date: key,
      ...createEmptyRollup(),
      byHarness: {},
    });
  }

  const weeklyMap = new Map();
  const byHarnessMap = new Map();
  const byModelMap = new Map();
  const byProjectMap = new Map();

  const totals = createEmptyRollup();
  const todayRollup = createEmptyRollup();
  const weeklyRollup = createEmptyRollup();

  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue;
    if (!includeSubagents && row.parent_session_id) continue;

    const rowProject = String(row.project_slug || row.project || 'general').trim();
    const rowHarness = normalizeHarnessId(row.harness, DEFAULT_HARNESS_ID);
    const rowModel = String(row.model || '').trim() || '(default)';

    if (filterProject && rowProject.toLowerCase() !== filterProject) continue;
    if (filterHarness && rowHarness !== filterHarness) continue;

    const rawTime = row.finished_at || row.started_at || row.created_at;
    const ts = rawTime ? Date.parse(rawTime) : NaN;
    if (!Number.isFinite(ts)) continue;
    const rowDate = new Date(ts);
    const dateKey = toUtcDateKey(rowDate);

    // Track rolling today / 7-day windows regardless of requested display range if row falls inside
    if (dateKey === todayKey) {
      addSessionToRollup(todayRollup, row);
    }
    if (rowDate.getTime() >= weekStartUtc.getTime()) {
      addSessionToRollup(weeklyRollup, row);
    }

    if (rowDate.getTime() < startUtc.getTime()) continue;

    addSessionToRollup(totals, row);

    // Daily bucket
    let dayBucket = dailyMap.get(dateKey);
    if (!dayBucket) {
      dayBucket = { date: dateKey, ...createEmptyRollup(), byHarness: {} };
      dailyMap.set(dateKey, dayBucket);
    }
    addSessionToRollup(dayBucket, row);
    if (!dayBucket.byHarness[rowHarness]) {
      dayBucket.byHarness[rowHarness] = { sessions: 0, totalTokens: 0, durationMs: 0 };
    }
    const rowIn = Number(row.input_tokens ?? row.usage?.input_tokens ?? 0) || 0;
    const rowOut = Number(row.output_tokens ?? row.usage?.output_tokens ?? 0) || 0;
    const rowThink = Number(row.thinking_tokens ?? row.usage?.thinking_tokens ?? 0) || 0;
    const rowTokens =
      Number(row.total_tokens ?? row.usage?.total_tokens ?? rowIn + rowOut + rowThink) || 0;
    const rowDur = Number(row.duration_ms ?? 0) || 0;
    dayBucket.byHarness[rowHarness].sessions += 1;
    dayBucket.byHarness[rowHarness].totalTokens += rowTokens;
    dayBucket.byHarness[rowHarness].durationMs += rowDur;

    // Weekly bucket
    const weekKey = getIsoWeekStartKey(rowDate);
    if (!weeklyMap.has(weekKey)) {
      weeklyMap.set(weekKey, { weekStart: weekKey, ...createEmptyRollup() });
    }
    addSessionToRollup(weeklyMap.get(weekKey), row);

    // By Harness
    if (!byHarnessMap.has(rowHarness)) {
      byHarnessMap.set(rowHarness, {
        harness: rowHarness,
        name: HARNESS_DISPLAY_NAMES[rowHarness] || rowHarness,
        ...createEmptyRollup(),
      });
    }
    addSessionToRollup(byHarnessMap.get(rowHarness), row);

    // By Model (scoped by harness + model)
    const modelKey = `${rowHarness}::${rowModel}`;
    if (!byModelMap.has(modelKey)) {
      byModelMap.set(modelKey, {
        harness: rowHarness,
        model: rowModel,
        ...createEmptyRollup(),
      });
    }
    addSessionToRollup(byModelMap.get(modelKey), row);

    // By Project
    if (!byProjectMap.has(rowProject)) {
      byProjectMap.set(rowProject, {
        project: rowProject,
        ...createEmptyRollup(),
      });
    }
    addSessionToRollup(byProjectMap.get(rowProject), row);
  }

  const calcShare = (tokens, sessions) => {
    if (totals.totalTokens > 0) return Math.round((tokens / totals.totalTokens) * 1000) / 10;
    if (totals.sessions > 0) return Math.round((sessions / totals.sessions) * 1000) / 10;
    return 0;
  };

  const enrichGroup = (arr) =>
    arr
      .map((entry) => ({
        ...entry,
        avgDurationMs: entry.sessions > 0 ? Math.round(entry.durationMs / entry.sessions) : 0,
        sharePercent: calcShare(entry.totalTokens, entry.sessions),
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens || b.sessions - a.sessions);

  const cacheDenom = totals.inputTokens + totals.cacheReadTokens;
  const cacheHitRate =
    cacheDenom > 0 ? Math.round((totals.cacheReadTokens / cacheDenom) * 1000) / 10 : null;

  return {
    range: {
      days: safeDays,
      startDate: toUtcDateKey(startUtc),
      endDate: todayKey,
      generatedAt: nowDate.toISOString(),
    },
    filters: {
      project: filterProject || null,
      harness: filterHarness || null,
      includeSubagents: Boolean(includeSubagents),
    },
    totals: {
      ...totals,
      avgDurationMs: totals.sessions > 0 ? Math.round(totals.durationMs / totals.sessions) : 0,
      cacheHitRate,
    },
    windows: {
      today: todayRollup,
      weekly: weeklyRollup,
    },
    daily: Array.from(dailyMap.values()).sort((a, b) => a.date.localeCompare(b.date)),
    weekly: Array.from(weeklyMap.values()).sort((a, b) => a.weekStart.localeCompare(b.weekStart)),
    byHarness: enrichGroup(Array.from(byHarnessMap.values())),
    byModel: enrichGroup(Array.from(byModelMap.values())),
    byProject: enrichGroup(Array.from(byProjectMap.values())),
  };
}

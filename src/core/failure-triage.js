/**
 * Opt-In Event-Driven Failure Triage Hook (FEAT-088):
 * Runs ONE bounded, secret-redacted, read-only fast-model diagnostic turn
 * strictly AFTER a primary session fails with Layer 1 recovery exhausted.
 *
 * Hard Invariants:
 * - Zero polling (strictly event-driven on exhausted session failure).
 * - Fail-closed opt-in: requires `config.runner.autoTriage === true` AND
 *   `isFeatureEnabled(cfg, 'autoTriage')` (defaults `false` in `HANDOFF_PROFILE=hardened`).
 * - Strictly skips cancelled, human-rejected, quota-exhausted, `ephemeral_ask`,
 *   `is_failure_triage` (anti-recursion), and runner-restarting turns.
 * - Per-item in-memory cooldown (default 10m, bounded LRU map, injectable clock).
 * - Strictly read-only sandbox (`sandbox: true`, `mode: 'plan'`, 45s timeout, 0 retries,
 *   blanked sensitive env vars, no MCP, non-interactive permission handler blocking
 *   all mutating tools and Handoff CLI/bus/MCP commands).
 * - Non-fatal error isolation: never masks primary `failed` status or `exitCode`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveSecurityProfile, isFeatureEnabled } from './hardening.js';
import { resolveOrchestratorSubagentModels } from './model-policy.js';
import { classifyQuotaError } from './quota.js';
import { POLICY_DECIDED_BY } from './turn-recovery.js';
import { isEphemeralAskSession } from './agent-bus.js';
import { evaluatePermissionRequest, selectPermissionOption } from './permission-policy.js';
import { collectLocalGitSnapshot } from './project-agent.js';
import { formatDuration } from './stream-parser.js';
import { DEFAULT_HARNESS_ID } from './harnesses/index.js';

export const DEFAULT_TRIAGE_COOLDOWN_MS = 10 * 60 * 1000;
export const DEFAULT_TRIAGE_TIMEOUT_SECONDS = 45;
export const DEFAULT_TRIAGE_LOG_TAIL_BYTES = 6 * 1024;

const DEFAULT_MAX_COOLDOWN_ENTRIES = 500;
const VALID_TRIAGE_CATEGORIES = Object.freeze([
  'policy_rule',
  'repo_git_state',
  'auth_env',
  'harness_crash',
  'unknown',
]);

// Linear-time secret redaction patterns (no nested/ambiguous quantifiers).
export const REDACT_RULES = Object.freeze([
  {
    pattern: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    pattern: /\b(Authorization\s*[:=]\s*(?:Bearer|Basic|Token)\s+)[^\s'",;]{4,500}/gi,
    replacement: '$1[REDACTED]',
  },
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,500}/gi,
    replacement: '$1[REDACTED]',
  },
  {
    pattern: /\b([a-z][a-z0-9+.-]{1,20}:\/\/[^/\s:@'"]{1,100}:)[^/\s@'"]{1,200}(@)/gi,
    replacement: '$1[REDACTED]$2',
  },
  {
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,255}\b/g,
    replacement: '[REDACTED_TOKEN]',
  },
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,255}\b/g,
    replacement: '[REDACTED_TOKEN]',
  },
  {
    pattern: /\bsk-(?:proj-|ant-[a-z0-9]{1,20}-)?[A-Za-z0-9_-]{20,255}\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  {
    pattern: /\bAIza[0-9A-Za-z_-]{30,60}\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  {
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,100}\b/g,
    replacement: '[REDACTED_TOKEN]',
  },
  {
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED_AWS_KEY]',
  },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,500}\.[A-Za-z0-9_-]{10,500}\.[A-Za-z0-9_-]{10,500}\b/g,
    replacement: '[REDACTED_JWT]',
  },
  {
    pattern:
      /("(?:[^"\\\n]{0,60}(?:token|secret|password|passwd|api_?key|private_?key|access_?key|credential|cookie|database_url)[^"\\\n]{0,30})"\s*:\s*")[^"\\\n]{1,500}(")/gi,
    replacement: '$1[REDACTED]$2',
  },
  {
    pattern:
      /(\b[A-Za-z0-9_.-]{0,40}(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|COOKIE|DATABASE_URL)[A-Za-z0-9_.-]{0,20}\s*[:=]\s*['"]?)[^\s'",;]{4,500}/gi,
    replacement: '$1[REDACTED]',
  },
]);

/**
 * Redact credentials, tokens, private keys, auth headers, and DB URL passwords in linear time.
 */
export function redactSecrets(text) {
  if (text === null || text === undefined) return '';
  let out = String(text);
  if (!out) return '';
  for (const { pattern, replacement } of REDACT_RULES) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Fail-closed opt-in check for failure triage.
 * Requires explicit `config.runner.autoTriage === true` AND feature flag enabled,
 * honoring explicit env overrides (`HANDOFF_FEATURE_AUTO_TRIAGE`, `HANDOFF_PROFILE=hardened`)
 * even when `config.features` is pre-populated by `getDefaultConfig()`/`loadConfig()`,
 * as well as server-broadcast `serverFeatures.autoTriage === false`.
 */
export function isAutoTriageEnabled({
  config = null,
  serverFeatures = null,
  env = process.env,
} = {}) {
  if (config?.runner?.autoTriage !== true) {
    return false;
  }
  if (serverFeatures && typeof serverFeatures === 'object' && serverFeatures.autoTriage === false) {
    return false;
  }

  // Detect explicit boolean HANDOFF_FEATURE_AUTO_TRIAGE override in env
  // even if config.features.autoTriage was already pre-populated.
  const probeFalse = resolveSecurityProfile(
    { profile: 'standard', features: { autoTriage: false } },
    env
  ).features.autoTriage;
  const probeTrue = resolveSecurityProfile(
    { profile: 'standard', features: { autoTriage: true } },
    env
  ).features.autoTriage;
  if (probeFalse === probeTrue) {
    return Boolean(probeTrue);
  }

  const envProfile = String(env?.HANDOFF_PROFILE || '').trim().toLowerCase();
  const cfgProfile = String(config?.profile || '').trim().toLowerCase();
  if (envProfile === 'hardened' && cfgProfile !== 'hardened') {
    return false;
  }

  return Boolean(isFeatureEnabled(config || {}, 'autoTriage', env));
}

/**
 * Bounded in-memory per-item cooldown tracker to prevent repeated triage bursts on flapping items.
 */
export function createTriageCooldownTracker({
  cooldownMs = DEFAULT_TRIAGE_COOLDOWN_MS,
  nowFn = () => Date.now(),
  maxEntries = DEFAULT_MAX_COOLDOWN_ENTRIES,
} = {}) {
  const effectiveCooldownMs = Math.max(0, Number(cooldownMs) || 0);
  const cap = Math.max(1, Math.floor(Number(maxEntries) || DEFAULT_MAX_COOLDOWN_ENTRIES));
  const lastTriagedByItem = new Map();

  const check = (itemId) => {
    const key = String(itemId || '').trim();
    if (!key || effectiveCooldownMs <= 0) {
      return { allowed: true, remainingMs: 0, lastTriagedAt: null };
    }
    const prev = lastTriagedByItem.get(key);
    if (prev === undefined) {
      return { allowed: true, remainingMs: 0, lastTriagedAt: null };
    }
    const elapsed = Math.max(0, Number(nowFn()) - prev);
    if (elapsed < effectiveCooldownMs) {
      return {
        allowed: false,
        remainingMs: effectiveCooldownMs - elapsed,
        lastTriagedAt: prev,
      };
    }
    return { allowed: true, remainingMs: 0, lastTriagedAt: prev };
  };

  const record = (itemId) => {
    const key = String(itemId || '').trim();
    if (!key) return;
    const now = Number(nowFn());
    // Refresh insertion order for LRU eviction
    lastTriagedByItem.delete(key);
    lastTriagedByItem.set(key, now);
    while (lastTriagedByItem.size > cap) {
      const oldestKey = lastTriagedByItem.keys().next().value;
      if (oldestKey === undefined) break;
      lastTriagedByItem.delete(oldestKey);
    }
  };

  const clear = (itemId = '') => {
    const key = String(itemId || '').trim();
    if (key) {
      lastTriagedByItem.delete(key);
    } else {
      lastTriagedByItem.clear();
    }
  };

  const size = () => lastTriagedByItem.size;

  return { check, record, clear, size, cooldownMs: effectiveCooldownMs };
}

/**
 * Resolve prioritized, deduplicated log file candidates for a failed session.
 * Prefers the actual failed orchestration stage log over hardcoded stage-implement/stage-plan defaults.
 */
export function resolveTriageLogCandidates({
  logsDir = '',
  sessionId = '',
  primaryLogFile = '',
  runRes = null,
  recoveryMeta = null,
} = {}) {
  const dir = String(logsDir || '').trim();
  const sid = String(sessionId || '').trim();
  const seen = new Set();
  const out = [];

  const pushPath = (candidate) => {
    const clean = String(candidate || '').trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };

  const pushStageLog = (stageName) => {
    const st = String(stageName || '').trim();
    if (!dir || !sid || !st) return;
    pushPath(path.join(dir, `${sid}-${st}.log`));
  };

  const stages = Array.isArray(runRes?.orchestrationMeta?.stages)
    ? runRes.orchestrationMeta.stages
    : [];

  // 1. Last failed stage in orchestrationMeta.stages
  for (let i = stages.length - 1; i >= 0; i -= 1) {
    const st = stages[i];
    if (st && String(st.status || '').toLowerCase() === 'failed') {
      pushStageLog(st.stage || st.stageKey || st.key);
      break;
    }
  }

  // 2. Stage recorded on recoveryMeta
  const recStage = recoveryMeta?.stage || recoveryMeta?.stageKey || runRes?.recoveryMeta?.stage;
  if (recStage) {
    pushStageLog(recStage);
  }

  // 3. Last stage overall in orchestrationMeta.stages
  if (stages.length > 0) {
    const lastStage = stages[stages.length - 1];
    pushStageLog(lastStage?.stage || lastStage?.stageKey || lastStage?.key);
  }

  // 4. Most recently modified `${sessionId}-*.log` (excluding `-triage.log`) in logsDir
  if (dir && sid) {
    try {
      if (fs.existsSync(dir)) {
        const prefix = `${sid}-`;
        const triageName = `${sid}-triage.log`;
        const matching = [];
        for (const name of fs.readdirSync(dir)) {
          if (!name.startsWith(prefix) || !name.endsWith('.log') || name === triageName) continue;
          const full = path.join(dir, name);
          try {
            const st = fs.statSync(full);
            if (st.isFile() && st.size > 0) {
              matching.push({ full, mtimeMs: st.mtimeMs });
            }
          } catch {
            // Ignore transient/unreadable files
          }
        }
        matching.sort((a, b) => b.mtimeMs - a.mtimeMs);
        for (const entry of matching) {
          pushPath(entry.full);
        }
      }
    } catch {
      // Non-fatal directory read error
    }
  }

  // 5. Explicit runRes.logFile
  pushPath(runRes?.logFile);

  // 6. Primary single-turn session log
  pushPath(primaryLogFile);
  if (dir && sid) {
    pushPath(path.join(dir, `${sid}.log`));
  }

  return out;
}

/**
 * Bounded O(maxBytes) tail read from the first existing non-empty candidate log file,
 * with partial leading UTF-8/line cleanup and linear-time secret redaction.
 */
export function readRedactedLogTail(
  candidates,
  { maxBytes = DEFAULT_TRIAGE_LOG_TAIL_BYTES } = {}
) {
  const list = Array.isArray(candidates) ? candidates : candidates ? [candidates] : [];
  const cap = Math.max(64, Math.floor(Number(maxBytes) || DEFAULT_TRIAGE_LOG_TAIL_BYTES));

  for (const candidate of list) {
    const filePath = String(candidate || '').trim();
    if (!filePath) continue;
    let fd = null;
    try {
      fd = fs.openSync(filePath, 'r');
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size <= 0) {
        continue;
      }
      const bytesToRead = Math.min(stat.size, cap);
      const offset = Math.max(0, stat.size - bytesToRead);
      const buf = Buffer.alloc(bytesToRead);
      const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, offset);
      if (bytesRead <= 0) continue;

      let text = buf.subarray(0, bytesRead).toString('utf8');
      const truncated = offset > 0;
      if (truncated) {
        const nlIdx = text.indexOf('\n');
        if (nlIdx >= 0 && nlIdx < text.length - 1) {
          text = text.slice(nlIdx + 1);
        } else {
          text = text.replace(/^\uFFFD+/, '');
        }
        const label = cap === DEFAULT_TRIAGE_LOG_TAIL_BYTES ? '6 KB' : `${cap} bytes`;
        text = `[...truncated to last ${label}...]\n${text}`;
      }

      return {
        path: filePath,
        content: redactSecrets(text).trim(),
        truncated,
        bytesRead,
      };
    } catch {
      // Try next candidate
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close errors
        }
      }
    }
  }

  return { path: '', content: '', truncated: false, bytesRead: 0 };
}

/**
 * Collect a compact, read-only, secret-redacted git status summary for the triage prompt.
 */
export function collectCompactGitStatus(
  cwd,
  { collectGitSnapshotFn = collectLocalGitSnapshot } = {}
) {
  if (!cwd || typeof collectGitSnapshotFn !== 'function') return '';
  let snap = null;
  try {
    snap = collectGitSnapshotFn(cwd);
  } catch {
    return '';
  }
  if (!snap || typeof snap !== 'object') return '';

  const lines = [];
  const aheadBehind =
    snap.ahead || snap.behind ? ` (ahead ${snap.ahead || 0}, behind ${snap.behind || 0})` : '';
  lines.push(`Branch: ${snap.branch || 'HEAD'}${aheadBehind}`);

  const dirtyTotal = Number(snap.dirtyTotal || 0);
  if (dirtyTotal === 0) {
    lines.push('Working tree: clean');
  } else {
    lines.push(
      `Working tree: ${dirtyTotal} changed (${snap.modified || 0} modified, ${snap.untracked || 0} untracked)`
    );
    const sample = Array.isArray(snap.dirtySample) ? snap.dirtySample.slice(0, 10) : [];
    for (const entry of sample) {
      lines.push(`  ${entry}`);
    }
  }

  const commits = Array.isArray(snap.recentCommits) ? snap.recentCommits.slice(0, 3) : [];
  if (commits.length > 0) {
    lines.push(`Recent commits: ${commits.join(' | ')}`);
  }

  const redacted = redactSecrets(lines.join('\n')).trim();
  return redacted.length > 1500 ? `${redacted.slice(0, 1497)}...` : redacted;
}

/**
 * Evaluate all opt-in, hardening, anti-recursion, non-trigger, and cooldown guards.
 */
export function shouldRunFailureTriage({
  config = null,
  serverFeatures = null,
  env = process.env,
  restarting = false,
  session = null,
  item = null,
  finalStatus = '',
  wasCancelled = false,
  isEphemeralAsk = false,
  runRes = null,
  quotaAlert = null,
  recoveryMeta = null,
  cooldownTracker = null,
} = {}) {
  if (!isAutoTriageEnabled({ config, serverFeatures, env })) {
    return { allowed: false, reason: 'disabled' };
  }
  if (restarting) {
    return { allowed: false, reason: 'runner_restarting' };
  }
  if (wasCancelled || finalStatus === 'cancelled') {
    return { allowed: false, reason: 'cancelled' };
  }
  if (finalStatus !== 'failed') {
    return { allowed: false, reason: 'not_failed' };
  }
  if (Boolean(session?.metadata?.is_failure_triage)) {
    return { allowed: false, reason: 'is_failure_triage' };
  }
  if (isEphemeralAsk || isEphemeralAskSession(session)) {
    return { allowed: false, reason: 'ephemeral_ask' };
  }

  // Quota exhaustion guard (explicit quotaAlert or fallback classification)
  if (quotaAlert) {
    return { allowed: false, reason: 'quota_exhausted' };
  }
  const hasRealResponse = Boolean(String(runRes?.response || '').trim());
  const detectedQuota = classifyQuotaError({
    error: runRes?.error,
    stderr: runRes?.stderr,
    response: !runRes?.ok || !hasRealResponse ? runRes?.response : '',
    code: runRes?.code,
    stopReason: runRes?.stopReason,
    harness: runRes?.quotaHarness || session?.harness || '',
    model: runRes?.model || session?.model || '',
  });
  if (detectedQuota) {
    return { allowed: false, reason: 'quota_exhausted' };
  }

  // Human rejection guard
  const effectiveRecovery = recoveryMeta || runRes?.recoveryMeta || null;
  if (effectiveRecovery?.category === 'human_rejected') {
    return { allowed: false, reason: 'human_rejected' };
  }
  const deniedPermissions = Array.isArray(runRes?.deniedPermissions)
    ? runRes.deniedPermissions
    : [];
  const hasHumanRejection = deniedPermissions.some(
    (d) => d && Boolean(d.decidedBy) && d.decidedBy !== POLICY_DECIDED_BY
  );
  if (hasHumanRejection) {
    return { allowed: false, reason: 'human_rejected' };
  }

  // Per-item cooldown guard
  const itemId = String(item?.id || session?.item_id || '').trim();
  if (cooldownTracker && typeof cooldownTracker.check === 'function' && itemId) {
    const cd = cooldownTracker.check(itemId);
    if (!cd.allowed) {
      return {
        allowed: false,
        reason: 'cooldown',
        remainingCooldownMs: cd.remainingMs,
      };
    }
  }

  return { allowed: true, reason: 'eligible' };
}

/**
 * Resolve the fast model for read-only failure triage using model-policy subagent resolution.
 */
export function resolveTriageModel({
  harness = DEFAULT_HARNESS_ID,
  defaultHarness = DEFAULT_HARNESS_ID,
  modelSettings = null,
  runnerConfig = null,
  detectedHarnessInfo = null,
  adapter = null,
  harnessOverride = null,
} = {}) {
  const subagents = resolveOrchestratorSubagentModels({
    harness,
    defaultHarness,
    modelSettings,
    runnerConfig,
    detectedHarnessInfo,
    adapter,
    harnessOverride,
  });

  if (subagents.researchModel) {
    return {
      harness: subagents.harness,
      model: subagents.researchModel,
      source: subagents.sources.researchModel,
    };
  }
  if (subagents.reviewModel) {
    return {
      harness: subagents.harness,
      model: subagents.reviewModel,
      source: subagents.sources.reviewModel,
    };
  }
  return {
    harness: subagents.harness,
    model: '',
    source: 'default',
  };
}

/**
 * Create a strict, non-interactive read-only permission handler for failure triage turns.
 * Blocks all mutating tools, all `ask` prompts, and all Handoff CLI/bus/MCP invocations.
 */
export function createTriagePermissionHandler({ cliPath = '', cwd = '' } = {}) {
  return async (reqInfo) => {
    const policyDecision = evaluatePermissionRequest(reqInfo, {
      isAgent: false,
      isEphemeralAsk: true,
      action: 'plan',
      sandbox: true,
      readOnly: true,
      stageKey: 'failure-triage',
      handoffMcpEnabled: false,
      cliPath,
      cwd,
    });

    const rule = String(policyDecision?.rule || '');
    const isHandoffRule = /handoff/i.test(rule);
    if (policyDecision?.decision === 'allow' && !isHandoffRule && policyDecision.resolution) {
      return policyDecision.resolution;
    }

    const denyRule = isHandoffRule
      ? 'failure_triage_deny_handoff'
      : policyDecision?.decision === 'deny' && rule
        ? rule
        : 'failure_triage_deny';
    const denyReason = isHandoffRule
      ? 'Blocked in read-only failure triage: Handoff CLI, bus, and MCP commands are disabled.'
      : policyDecision?.reason || 'Blocked in read-only failure triage (non-interactive).';

    return selectPermissionOption(reqInfo?.options, 'deny', {
      author: POLICY_DECIDED_BY,
      reason: denyReason,
      policyRule: denyRule,
    });
  };
}

function formatDeniedLines(deniedPermissions = [], deniedActions = []) {
  const lines = [];
  if (Array.isArray(deniedPermissions)) {
    for (const d of deniedPermissions.slice(0, 10)) {
      if (!d || typeof d !== 'object') continue;
      const target = redactSecrets(d.command || d.label || d.title || d.toolName || 'tool').slice(
        0,
        180
      );
      const rule = d.policyRule ? ` [rule: ${redactSecrets(d.policyRule)}]` : '';
      const reason = d.reason ? ` — ${redactSecrets(d.reason).slice(0, 200)}` : '';
      lines.push(`- Permission denied: \`${target}\`${rule}${reason}`);
    }
  }
  if (Array.isArray(deniedActions)) {
    for (const d of deniedActions.slice(0, 10)) {
      if (!d) continue;
      const label =
        typeof d === 'string'
          ? d
          : d.command || d.display_name || d.action || d.tool_name || d.label || 'action';
      const rule = typeof d === 'object' && d.policyRule ? ` [rule: ${redactSecrets(d.policyRule)}]` : '';
      const reason =
        typeof d === 'object' && d.reason ? ` — ${redactSecrets(d.reason).slice(0, 200)}` : '';
      lines.push(`- Action denied: \`${redactSecrets(label).slice(0, 180)}\`${rule}${reason}`);
    }
  }
  return lines;
}

/**
 * Build a concise, secret-redacted, strictly read-only diagnostic prompt.
 */
export function buildFailureTriagePrompt({
  item = null,
  session = null,
  runRes = null,
  recoveryMeta = null,
  deniedPermissions = [],
  deniedActions = [],
  logTail = '',
  gitStatus = '',
} = {}) {
  const itemId = String(item?.id || session?.item_id || 'unknown').trim();
  const itemTitle = redactSecrets(item?.title || '').slice(0, 200);
  const action = String(session?.action || 'work').trim();
  const harness = String(runRes?.harness || session?.harness || DEFAULT_HARNESS_ID).trim();
  const model = String(runRes?.model || session?.model || '').trim();
  const exitCode = runRes?.code ?? 1;
  const stopReason = String(runRes?.stopReason || '').trim();
  const recCategory = String(recoveryMeta?.category || '').trim();
  const recRetries = Number(recoveryMeta?.retries || 0);
  const failedStage = Array.isArray(runRes?.orchestrationMeta?.stages)
    ? [...runRes.orchestrationMeta.stages]
        .reverse()
        .find((s) => String(s?.status || '').toLowerCase() === 'failed')?.stage || ''
    : '';

  const errorText = redactSecrets(runRes?.error || '').trim().slice(0, 800);
  const stderrText = redactSecrets(runRes?.stderr || '').trim().slice(0, 1000);
  const safeLogTail = redactSecrets(logTail || '').trim();
  const safeGitStatus = redactSecrets(gitStatus || '').trim();
  const deniedLines = formatDeniedLines(deniedPermissions, deniedActions);

  const sections = [
    `You are running a strictly READ-ONLY, single-turn **Failure Triage** diagnosis for Handoff item \`${itemId}\` after automated turn recovery was exhausted.`,
    '',
    '### Strict Rules',
    '- Do NOT edit files, do NOT run mutating commands, do NOT invoke Handoff CLI/bus commands, and do NOT attempt to fix or restart the failed run.',
    '- Base your diagnosis on the evidence below (you may inspect files read-only only if essential).',
    '- Reply ONLY with the exact 3-bullet format below (no preamble, max 10 lines):',
    '  - **Category:** `<policy_rule | repo_git_state | auth_env | harness_crash | unknown>`',
    '  - **Root Cause:** 1–2 concise sentences identifying the exact failure cause.',
    '  - **Recommended Next Action:** 1–2 concrete, actionable steps for the user.',
    '',
    '### Failed Session Summary',
    `- Item: \`${itemId}\`${itemTitle ? ` — ${itemTitle}` : ''}`,
    `- Action: \`${action}\` | Harness: \`${harness}\`${model ? ` (\`${model}\`)` : ''}`,
    `- Exit code: \`${exitCode}\`${stopReason ? ` | Stop reason: \`${stopReason}\`` : ''}${failedStage ? ` | Failed stage: \`${failedStage}\`` : ''}`,
    ...(recCategory
      ? [`- Recovery exhausted: category=\`${recCategory}\`, retries=${recRetries}`]
      : []),
  ];

  if (errorText) {
    sections.push('', '### Error', '```', errorText, '```');
  }
  if (stderrText) {
    sections.push('', '### Stderr Snippet', '```', stderrText, '```');
  }
  if (deniedLines.length > 0) {
    sections.push('', '### Denied Permissions / Actions', ...deniedLines);
  }
  if (safeGitStatus) {
    sections.push('', '### Compact Git Status', '```', safeGitStatus, '```');
  }
  if (safeLogTail) {
    sections.push('', '### Session Log Tail (Redacted, Max 6 KB)', '```', safeLogTail, '```');
  }

  return sections.join('\n');
}

function extractTriageCategory(text = '') {
  const clean = String(text || '');
  const match = clean.match(/\*\*Category:\*\*\s*`?([a-z_]+)`?/i) || clean.match(/Category:\s*`?([a-z_]+)`?/i);
  if (match && match[1]) {
    const normalized = match[1].trim().toLowerCase();
    if (VALID_TRIAGE_CATEGORIES.includes(normalized)) {
      return normalized;
    }
  }
  return 'unknown';
}

/**
 * Format the Failure Triage Summary markdown message posted into item chat.
 */
export function formatFailureTriageMessage({
  diagnosisText = '',
  harness = DEFAULT_HARNESS_ID,
  model = '',
  durationMs = 0,
  sessionId = '',
  exitCode = 1,
  recoveryMeta = null,
} = {}) {
  const safeBody = redactSecrets(String(diagnosisText || '').trim());
  const category = extractTriageCategory(safeBody);
  const sidShort = sessionId ? String(sessionId).slice(0, 8) : 'session';
  const modelTag = model ? `${harness}/${model}` : harness;
  const durTag = durationMs > 0 ? `, ${formatDuration(durationMs)}` : '';
  const recTag = recoveryMeta?.category ? ` · recovery: \`${recoveryMeta.category}\`` : '';

  const content = [
    '### Failure Triage Summary',
    `> Read-only diagnosis (\`${modelTag}\`${durTag}) for failed session \`${sidShort}\` (exit \`${exitCode ?? 1}\`${recTag}).`,
    '',
    safeBody,
  ].join('\n');

  return { content, category };
}

/**
 * Execute the opt-in event-driven read-only failure triage hook with full non-fatal error isolation.
 */
export async function runFailureTriage({
  config = null,
  serverFeatures = null,
  env = process.env,
  restarting = false,
  session = null,
  item = null,
  finalStatus = '',
  wasCancelled = false,
  isEphemeralAsk = false,
  runRes = null,
  quotaAlert = null,
  recoveryMeta = null,
  cooldownTracker = null,
  cwd = '',
  logsDir = '',
  primaryLogFile = '',
  cliPath = '',
  harness = DEFAULT_HARNESS_ID,
  defaultHarness = DEFAULT_HARNESS_ID,
  transport = 'acp',
  command = '',
  adapter = null,
  modelSettings = null,
  detectedHarnessInfo = null,
  harnessOverride = null,
  timeoutSeconds = DEFAULT_TRIAGE_TIMEOUT_SECONDS,
  maxLogBytes = DEFAULT_TRIAGE_LOG_TAIL_BYTES,
  acpSpawnFn = null,
  streamSpawnFn = null,
  collectGitSnapshotFn = collectLocalGitSnapshot,
  onSpawn = null,
  postTriageMessageFn = null,
  logger = console,
} = {}) {
  try {
    const gate = shouldRunFailureTriage({
      config,
      serverFeatures,
      env,
      restarting,
      session,
      item,
      finalStatus,
      wasCancelled,
      isEphemeralAsk,
      runRes,
      quotaAlert,
      recoveryMeta,
      cooldownTracker,
    });
    if (!gate.allowed) {
      return {
        ran: false,
        skipped: true,
        reason: gate.reason,
        ...(gate.remainingCooldownMs !== undefined
          ? { remainingCooldownMs: gate.remainingCooldownMs }
          : {}),
      };
    }

    if (!adapter || typeof adapter.runTurn !== 'function') {
      return { ran: false, skipped: true, reason: 'no_adapter' };
    }
    if (typeof postTriageMessageFn !== 'function') {
      return { ran: false, skipped: true, reason: 'no_poster' };
    }

    const itemId = String(item?.id || session?.item_id || '').trim();
    if (cooldownTracker && typeof cooldownTracker.record === 'function' && itemId) {
      cooldownTracker.record(itemId);
    }

    const effectiveRecovery = recoveryMeta || runRes?.recoveryMeta || null;
    const logCandidates = resolveTriageLogCandidates({
      logsDir,
      sessionId: session?.id,
      primaryLogFile,
      runRes,
      recoveryMeta: effectiveRecovery,
    });
    const logTailInfo = readRedactedLogTail(logCandidates, { maxBytes: maxLogBytes });
    const gitStatus = collectCompactGitStatus(cwd, { collectGitSnapshotFn });

    const deniedPermissions = Array.isArray(runRes?.deniedPermissions)
      ? runRes.deniedPermissions
      : [];
    const deniedActions = Array.isArray(runRes?.deniedActions) ? runRes.deniedActions : [];

    const prompt = buildFailureTriagePrompt({
      item,
      session,
      runRes,
      recoveryMeta: effectiveRecovery,
      deniedPermissions,
      deniedActions,
      logTail: logTailInfo.content,
      gitStatus,
    });

    const modelInfo = resolveTriageModel({
      harness,
      defaultHarness,
      modelSettings,
      runnerConfig: config?.runner,
      detectedHarnessInfo,
      adapter,
      harnessOverride,
    });

    const safeLogsDir = logsDir && String(logsDir).trim() ? logsDir : os.tmpdir();
    const triageLogFile = path.join(safeLogsDir, `${session?.id || 'session'}-triage.log`);
    const effectiveTimeout = Math.max(
      1,
      Math.min(120, Number(timeoutSeconds) || DEFAULT_TRIAGE_TIMEOUT_SECONDS)
    );

    const triageEnv = {
      HANDOFF_FAILURE_TRIAGE: '1',
      HANDOFF_RUNNER_TOKEN: '',
      HANDOFF_SERVER_URL: '',
      HANDOFF_SESSION_ID: '',
      HANDOFF_ITEM_ID: '',
      HANDOFF_SESSION_SECRET: '',
      HANDOFF_AUTH_PASSWORD: '',
      HANDOFF_AUTH_PASSWORD_HASH: '',
      DATABASE_URL: '',
    };

    const triagePermissionHandler = createTriagePermissionHandler({ cliPath, cwd });
    const startedAt = Date.now();
    const triageRes = await adapter.runTurn({
      command: command || harnessOverride?.command || adapter.defaultCommand || harness,
      transport,
      cwd,
      logFile: triageLogFile,
      env: triageEnv,
      prompt,
      mode: 'plan',
      model: modelInfo.model,
      reasoningEffort: '',
      effort: '',
      resumeSessionId: '',
      resumeChatId: '',
      addDir: '',
      addDirs: [],
      mcpServers: [],
      sandbox: true,
      timeoutSeconds: effectiveTimeout,
      idleTimeoutSeconds: effectiveTimeout,
      maxRecoveryRetries: 0,
      ...(onSpawn ? { onSpawn } : {}),
      onEvents: () => {},
      onPermissionRequest: triagePermissionHandler,
      ...(acpSpawnFn ? { acpSpawnFn } : {}),
      ...(streamSpawnFn ? { streamSpawnFn } : {}),
    });

    const durationMs =
      Number(triageRes?.durationMs) > 0 ? Number(triageRes.durationMs) : Date.now() - startedAt;
    const diagnosisText = String(triageRes?.response || '').trim();
    if (!diagnosisText) {
      logger?.error?.(
        `[runner] Failure triage for ${itemId} (${String(session?.id || '').slice(0, 8)}) returned no diagnosis${triageRes?.error ? `: ${triageRes.error}` : ''} (non-fatal).`
      );
      return {
        ran: true,
        posted: false,
        reason: 'empty_triage_response',
        error: String(triageRes?.error || ''),
        durationMs,
        logPath: logTailInfo.path,
      };
    }

    const triageHarness = modelInfo.harness || harness || DEFAULT_HARNESS_ID;
    const triageModel = String(triageRes?.model || modelInfo.model || '').trim();
    const formatted = formatFailureTriageMessage({
      diagnosisText,
      harness: triageHarness,
      model: triageModel,
      durationMs,
      sessionId: session?.id || '',
      exitCode: runRes?.code ?? 1,
      recoveryMeta: effectiveRecovery,
    });

    await postTriageMessageFn({
      type: 'message',
      senderType: 'system',
      senderName: 'failure-triage',
      kind: 'text',
      content: formatted.content,
      metadata: {
        is_failure_triage: true,
        triage_category: formatted.category,
        triage_harness: triageHarness,
        triage_model: triageModel,
        triage_duration_ms: durationMs,
        primary_session_id: session?.id || '',
        primary_exit_code: runRes?.code ?? 1,
      },
    });

    logger?.log?.(
      `[runner] Posted Failure Triage Summary for ${itemId} (${String(session?.id || '').slice(0, 8)}) [${formatted.category}, ${triageHarness}${triageModel ? `/${triageModel}` : ''}, ${formatDuration(durationMs)}]`
    );

    return {
      ran: true,
      posted: true,
      category: formatted.category,
      harness: triageHarness,
      model: triageModel,
      durationMs,
      logPath: logTailInfo.path,
      content: formatted.content,
    };
  } catch (err) {
    logger?.error?.(
      `[runner] Failure triage error for ${item?.id || session?.item_id || 'unknown'} (non-fatal): ${err?.message || String(err)}`
    );
    return {
      ran: false,
      skipped: false,
      posted: false,
      reason: 'error',
      error: err?.message || String(err),
    };
  }
}

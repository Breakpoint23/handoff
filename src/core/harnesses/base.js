import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

export const DEFAULT_HARNESS_ID = 'agy';

export const BUILTIN_HARNESS_IDS = ['agy', 'opencode', 'gemini', 'claude', 'codex'];

/**
 * Normalize a harness identifier (lowercase slug). Returns fallback when empty.
 */
export function normalizeHarnessId(value, fallback = '') {
  const clean = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '');
  if (!clean) return fallback;
  if (clean === 'antigravity') return 'agy';
  if (clean === 'gemini-cli' || clean === 'geminicli') return 'gemini';
  if (clean === 'open-code') return 'opencode';
  if (clean === 'claude-code' || clean === 'claudecode' || clean === 'anthropic-claude') return 'claude';
  if (clean === 'codex-cli' || clean === 'codexcli' || clean === 'openai-codex') return 'codex';
  return clean;
}

/**
 * Default injectable exec helper using child_process.execFile.
 */
export function defaultExecCommand(command, args = [], { timeoutMs = 8000, env = {}, cwd } = {}) {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        cwd,
        env: { ...process.env, ...env },
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          resolve({
            ok: false,
            code: typeof err.code === 'number' ? err.code : -1,
            enoent: err.code === 'ENOENT',
            stdout: String(stdout || '').trim(),
            stderr: String(stderr || err.message || '').trim(),
          });
          return;
        }
        resolve({
          ok: true,
          code: 0,
          enoent: false,
          stdout: String(stdout || '').trim(),
          stderr: String(stderr || '').trim(),
        });
      }
    );
  });
}

/**
 * Probe whether a CLI binary is installed and extract its version string.
 */
export async function probeBinary({
  command,
  versionArgs = ['--version'],
  execFn = defaultExecCommand,
  env = {},
  timeoutMs = 5000,
}) {
  if (!command) {
    return { installed: false, version: '', stdout: '', stderr: 'Missing command' };
  }
  try {
    const res = await execFn(command, versionArgs, { timeoutMs, env });
    if (res.enoent) {
      return { installed: false, version: '', stdout: '', stderr: res.stderr || 'not found' };
    }
    const rawOut = (res.stdout || res.stderr || '').split(/\r?\n/)[0] || '';
    const versionMatch = rawOut.match(/\d+\.\d+(?:\.\d+)?(?:-[a-z0-9.-]+)?/i);
    return {
      installed: Boolean(res.ok || rawOut),
      version: versionMatch ? versionMatch[0] : rawOut.slice(0, 64),
      stdout: res.stdout || '',
      stderr: res.stderr || '',
    };
  } catch (err) {
    return {
      installed: false,
      version: '',
      stdout: '',
      stderr: err?.message || String(err),
    };
  }
}

const FAST_MODEL_PATTERN = /(?:^|[-_/])(flash|lite|mini|haiku|helium|hydrogen)(?:$|[-_/\d])/i;
const PRO_MODEL_PATTERN = /(?:^|[-_/])(pro|opus|ultra|sonnet|reasoning|codex|neon|carbon|orchestrator)(?:$|[-_/\d])/i;

export const SUPPORTED_EFFORT_ORDER = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

const EFFORT_ALIASES = new Map([
  ['none', 'none'],
  ['off', 'none'],
  ['disabled', 'none'],
  ['low', 'low'],
  ['minimal', 'low'],
  ['min', 'low'],
  ['medium', 'medium'],
  ['med', 'medium'],
  ['normal', 'medium'],
  ['balanced', 'medium'],
  ['high', 'high'],
  ['xhigh', 'xhigh'],
  ['extra_high', 'xhigh'],
  ['extra-high', 'xhigh'],
  ['extrahigh', 'xhigh'],
  ['extra', 'xhigh'],
  ['very_high', 'xhigh'],
  ['very-high', 'xhigh'],
  ['max', 'max'],
  ['maximum', 'max'],
]);

/**
 * Normalize a list of supported effort levels into canonical ordered effort IDs.
 */
export function normalizeSupportedEfforts(efforts) {
  if (!Array.isArray(efforts)) return [];
  const found = new Set();
  for (const raw of efforts) {
    const val = String(raw || '').trim().toLowerCase();
    if (!val || val === 'auto' || val === 'default' || val === 'inherit') continue;
    const mapped = EFFORT_ALIASES.get(val) || '';
    if (mapped) found.add(mapped);
  }
  return SUPPORTED_EFFORT_ORDER.filter((level) => found.has(level));
}

export const KNOWN_MODEL_CAPABILITIES = {
  // Antigravity (agy) models
  'gemini-4-neon': {
    displayName: 'Gemini Neon',
    hint: 'Flagship balanced',
    description: 'Balanced flagship for coding, planning, and everyday work',
  },
  'gemini-4-carbon': {
    displayName: 'Gemini Carbon',
    hint: 'Deep reasoning',
    description: 'Deep reasoning for complex architecture, debugging, and hard problems',
  },
  'gemini-helium': {
    displayName: 'Gemini Helium',
    hint: 'Fast workhorse',
    description: 'Fast workhorse for quick edits, research, and reviews',
  },
  'gemini-4-hydrogen': {
    displayName: 'Gemini Hydrogen',
    hint: 'Fast light',
    description: 'Lightweight, ultra-fast model for simple lookups and summaries',
  },
  'gemini-pro-orchestrator-neon': {
    displayName: 'Orchestrator (Neon)',
    hint: 'Planner + executor',
    description: 'Multi-step planning and execution on Gemini Neon',
  },
  'gemini-pro-orchestrator': {
    displayName: 'Orchestrator (Carbon)',
    hint: 'Planner + executor',
    description: 'Multi-step planning and deep execution on Gemini Carbon',
  },
  'claude-opus-5-5': {
    displayName: 'Claude Opus 5.5',
    hint: 'Deep reasoning',
    description: 'Deep reasoning for complex refactors, design, and critical reviews',
  },
  'claude-sonnet-5-5': {
    displayName: 'Claude Sonnet 5.5',
    hint: 'Balanced coding',
    description: 'Balanced everyday software engineering, debugging, and iteration',
  },
  // Legacy / alias agy slugs
  pro: {
    displayName: 'Pro',
    hint: 'Flagship balanced',
    description: 'High-capability flagship model for coding and planning',
  },
  flash: {
    displayName: 'Flash',
    hint: 'Fast workhorse',
    description: 'Fast, cost-effective model for quick turns and exploration',
  },
  flash_lite: {
    displayName: 'Flash Lite',
    hint: 'Fast light',
    description: 'Lightweight, ultra-fast model for simple lookups and summaries',
  },
};

const MODEL_CAPABILITY_PATTERNS = [
  {
    match: /(?:^|[-_/\s])orchestrator(?:$|[-_/\s])/i,
    hint: 'Planner + executor',
    description: 'Multi-step planning and autonomous execution',
  },
  {
    match: /(?:^|[-_/\s])carbon(?:$|[-_/\s])/i,
    hint: 'Deep reasoning',
    description: 'Deep reasoning for complex architecture and debugging',
  },
  {
    match: /(?:^|[-_/\s])neon(?:$|[-_/\s])/i,
    hint: 'Flagship balanced',
    description: 'Balanced flagship for coding, planning, and everyday work',
  },
  {
    match: /(?:^|[-_/\s])helium(?:$|[-_/\s])/i,
    hint: 'Fast workhorse',
    description: 'Fast workhorse for quick edits, research, and reviews',
  },
  {
    match: /(?:^|[-_/\s])hydrogen(?:$|[-_/\s])/i,
    hint: 'Fast light',
    description: 'Lightweight, ultra-fast model for simple lookups and summaries',
  },
  {
    match: /(?:^|[-_/\s])opus(?:$|[-_/\s\d])/i,
    hint: 'Deep reasoning',
    description: 'Deep reasoning for complex refactors, design, and critical reviews',
  },
  {
    match: /(?:^|[-_/\s])sonnet(?:$|[-_/\s\d])/i,
    hint: 'Balanced coding',
    description: 'Balanced everyday software engineering and multi-file edits',
  },
  {
    match: /(?:^|[-_/\s])haiku(?:$|[-_/\s\d])/i,
    hint: 'Fast light',
    description: 'Fast, low-latency model for quick edits and lookups',
  },
  {
    match: /codex[-_\s]?mini/i,
    hint: 'Fast coding',
    description: 'Fast, lightweight Codex model for routine edits and tests',
  },
  {
    match: /(?:^|[-_/\s])codex(?:$|[-_/\s\d])/i,
    hint: 'Heavy coding',
    description: 'Heavy-duty autonomous coding, refactoring, and verification',
  },
  {
    match: /(?:^|[-_/\s])o[34]-mini(?:$|[-_/\s])/i,
    hint: 'Fast reasoning',
    description: 'Fast reasoning model for targeted analysis and reviews',
  },
  {
    match: /(?:^|[-_/\s])o[134](?:$|[-_/\s])/i,
    hint: 'Deep reasoning',
    description: 'Deep multi-step reasoning for complex engineering problems',
  },
  {
    match: /flash[-_\s]?lite/i,
    hint: 'Fast light',
    description: 'Ultra-fast lightweight model for simple lookups and summaries',
  },
  {
    match: /(?:^|[-_/\s])flash(?:$|[-_/\s\d])/i,
    hint: 'Fast workhorse',
    description: 'Fast, efficient model for quick turns, research, and reviews',
  },
  {
    match: /gemini[-_.\s\d]*pro/i,
    hint: 'Deep reasoning',
    description: 'High-capability Gemini Pro for coding, planning, and long context',
  },
  {
    match: /(?:^|[-_/\s])gpt-(?:5|4\.1|4o)(?:$|[-_/\s])/i,
    hint: 'Balanced coding',
    description: 'General-purpose coding, planning, and explanation',
  },
];

/**
 * Look up concise 2-3 word role hint and 1-line description for a known model ID or display name.
 */
export function inferModelCapability(modelId = '', displayName = '') {
  const rawId = String(modelId || '').trim().toLowerCase();
  const shortId = rawId.includes('/') ? rawId.slice(rawId.lastIndexOf('/') + 1) : rawId;
  const exact = KNOWN_MODEL_CAPABILITIES[rawId] || KNOWN_MODEL_CAPABILITIES[shortId];
  if (exact) return { ...exact };

  const probe = `${shortId} ${String(displayName || '').toLowerCase()}`.trim();
  for (const rule of MODEL_CAPABILITY_PATTERNS) {
    if (rule.match.test(probe)) {
      return { displayName: '', hint: rule.hint, description: rule.description };
    }
  }
  return { displayName: '', hint: '', description: '' };
}

/**
 * Normalize a model entry into a consistent descriptor for UI/API consumers.
 */
export function normalizeModelEntry(raw, fallbackProvider = '') {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const id = raw.trim();
    if (!id) return null;
    const slashIdx = id.indexOf('/');
    const provider = slashIdx > 0 ? id.slice(0, slashIdx) : fallbackProvider;
    const tier = inferModelTier(id);
    const cap = inferModelCapability(id);
    return {
      id,
      name: cap.displayName || id,
      provider,
      tier,
      ...(cap.hint ? { hint: cap.hint } : {}),
      ...(cap.description ? { description: cap.description } : {}),
      isFast: tier === 'fast',
    };
  }
  if (typeof raw === 'object') {
    const id = String(raw.id || raw.modelId || raw.value || '').trim();
    if (!id) return null;
    const slashIdx = id.indexOf('/');
    const provider = String(raw.provider || (slashIdx > 0 ? id.slice(0, slashIdx) : fallbackProvider));
    const tier = raw.tier || inferModelTier(id);
    const rawName = String(raw.name || raw.label || '').trim();
    const cap = inferModelCapability(id, rawName);
    const name = rawName && rawName.toLowerCase() !== id.toLowerCase() ? rawName : cap.displayName || rawName || id;
    const hint = String(raw.hint || cap.hint || '').trim();
    const description = String(raw.description || cap.description || '').trim();
    return {
      id,
      name,
      provider,
      tier,
      ...(hint ? { hint } : {}),
      ...(description ? { description } : {}),
      isDefault: Boolean(raw.isDefault),
      isFast: raw.isFast !== undefined ? Boolean(raw.isFast) : tier === 'fast',
    };
  }
  return null;
}

export function inferModelTier(modelId) {
  const clean = String(modelId || '').trim();
  if (FAST_MODEL_PATTERN.test(clean)) return 'fast';
  if (PRO_MODEL_PATTERN.test(clean)) return 'pro';
  return 'standard';
}

/**
 * Ensure normalized turn result exposes both externalSessionId and legacy conversationId.
 */
export function normalizeTurnResult(result = {}, harnessId = DEFAULT_HARNESS_ID) {
  const extId = String(result.externalSessionId || result.conversationId || '').trim();
  const ok = Boolean(result.ok);
  const rawCode = Number(result.code);
  const code = ok ? 0 : Number.isFinite(rawCode) && rawCode !== 0 ? rawCode : 1;
  return {
    ok,
    code,
    signal: result.signal || null,
    error: result.error || '',
    stderr: result.stderr || '',
    harness: harnessId,
    model: String(result.model || result.resolvedModel || '').trim(),
    reasoningEffort: String(result.reasoningEffort || result.reasoning_effort || result.effort || '').trim(),
    externalSessionId: extId,
    conversationId: extId,
    permissionMode: result.permissionMode || '',
    response: result.response || '',
    usage: result.usage || null,
    numTurns: Number(result.numTurns || 0),
    durationSeconds: Number(result.durationSeconds || (result.durationMs || 0) / 1000),
    deniedActions: Array.isArray(result.deniedActions) ? result.deniedActions : [],
    stopReason: result.stopReason || '',
    durationMs: Number(result.durationMs || 0),
    logFile: result.logFile || '',
    stalled: Boolean(result.stalled),
    idleDurationMs: Number(result.idleDurationMs || 0),
    lastToolCallTitle: String(result.lastToolCallTitle || '').trim(),
  };
}

/**
 * Helper to install a SKILL.md file into a harness-specific skills directory.
 */
export async function copySkillFile({
  sourcePath,
  targetPath,
  content = '',
  fsImpl = fs,
  harnessId = '',
}) {
  const data =
    content ||
    (sourcePath && fsImpl.existsSync(sourcePath) ? fsImpl.readFileSync(sourcePath, 'utf8') : '');
  if (!data) {
    throw new Error(`No skill content or readable source file found for harness "${harnessId}".`);
  }
  fsImpl.mkdirSync(path.dirname(targetPath), { recursive: true });
  fsImpl.writeFileSync(targetPath, data, 'utf8');
  return {
    installed: true,
    harness: harnessId,
    path: targetPath,
  };
}

/**
 * Pluggable HarnessAdapter base contract.
 * Subclasses implement: detect, listModels, runTurn, cancel, installSkill.
 */
export class HarnessAdapter {
  constructor({
    id,
    name,
    defaultCommand,
    transports = ['acp', 'stream-json'],
    defaultTransport = 'acp',
    defaultModels = [],
    supportedEfforts = [],
  }) {
    if (!id) throw new Error('HarnessAdapter requires an id.');
    this.id = normalizeHarnessId(id);
    this.name = name || this.id;
    this.defaultCommand = defaultCommand || this.id;
    this.transports = Array.isArray(transports) && transports.length ? transports : ['stream-json'];
    this.defaultTransport = defaultTransport || this.transports[0];
    this.defaultModels = defaultModels.map((m) => normalizeModelEntry(m)).filter(Boolean);
    this.supportedEfforts = normalizeSupportedEfforts(supportedEfforts);
  }

  getCommand(override = '') {
    return String(override || this.defaultCommand).trim() || this.defaultCommand;
  }

  getFastModel(models = null) {
    const list = Array.isArray(models) && models.length ? models : this.defaultModels;
    const fast = list.find((m) => m.isFast || m.tier === 'fast');
    return fast?.id || '';
  }

  getDefaultModel(models = null) {
    const list = Array.isArray(models) && models.length ? models : this.defaultModels;
    const def = list.find((m) => m.isDefault);
    return def?.id || list[0]?.id || '';
  }

  getResumeCommandHint(sessionId) {
    const id = String(sessionId || '').trim();
    if (!id) return '';
    return `${this.defaultCommand} --resume ${id}`;
  }

  async detect(_options = {}) {
    throw new Error(`${this.constructor.name}.detect() not implemented`);
  }

  async listModels(_options = {}) {
    return this.defaultModels.map((m) => ({ ...m }));
  }

  async runTurn(_options = {}) {
    throw new Error(`${this.constructor.name}.runTurn() not implemented`);
  }

  cancel(controller) {
    if (!controller) return false;
    if (typeof controller.cancel === 'function') {
      controller.cancel();
      return true;
    }
    if (controller.child && typeof controller.child.kill === 'function') {
      try {
        controller.child.kill('SIGTERM');
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  async installSkill(_options = {}) {
    throw new Error(`${this.constructor.name}.installSkill() not implemented`);
  }
}

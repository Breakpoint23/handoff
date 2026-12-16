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

const FAST_MODEL_PATTERN = /(?:^|[-_/])(flash|lite|mini|haiku)(?:$|[-_/\d])/i;
const PRO_MODEL_PATTERN = /(?:^|[-_/])(pro|opus|ultra|sonnet|reasoning|codex)(?:$|[-_/\d])/i;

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
    return { id, name: id, provider, tier, isFast: tier === 'fast' };
  }
  if (typeof raw === 'object') {
    const id = String(raw.id || raw.modelId || raw.value || '').trim();
    if (!id) return null;
    const slashIdx = id.indexOf('/');
    const provider = String(raw.provider || (slashIdx > 0 ? id.slice(0, slashIdx) : fallbackProvider));
    const tier = raw.tier || inferModelTier(id);
    return {
      id,
      name: String(raw.name || raw.label || id).trim(),
      provider,
      tier,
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
  return {
    ok: Boolean(result.ok),
    code: result.code ?? (result.ok ? 0 : 1),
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
  }) {
    if (!id) throw new Error('HarnessAdapter requires an id.');
    this.id = normalizeHarnessId(id);
    this.name = name || this.id;
    this.defaultCommand = defaultCommand || this.id;
    this.transports = Array.isArray(transports) && transports.length ? transports : ['stream-json'];
    this.defaultTransport = defaultTransport || this.transports[0];
    this.defaultModels = defaultModels.map((m) => normalizeModelEntry(m)).filter(Boolean);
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

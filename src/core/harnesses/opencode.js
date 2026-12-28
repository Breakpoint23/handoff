import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOOL_ROOT } from '../config.js';
import { spawnAcpAgent } from '../acp-client.js';
import { spawnStreamingAgent } from './stream-exec.js';
import {
  HarnessAdapter,
  probeBinary,
  defaultExecCommand,
  normalizeModelEntry,
  normalizeTurnResult,
  copySkillFile,
} from './base.js';
import { applyDefaultModelFlag, probeOpenCodeDefaultModel } from './model-discovery.js';
import { cleanReasoningEffort } from '../model-policy.js';

export const OPENCODE_DEFAULT_SUPPORTED_EFFORTS = ['low', 'medium', 'high'];

export const OPENCODE_DEFAULT_MODELS = [
  {
    id: 'google/gemini-2.5-pro',
    name: 'Gemini 2.5 Pro (Google)',
    provider: 'google',
    tier: 'pro',
    isDefault: true,
  },
  {
    id: 'google/gemini-2.5-flash',
    name: 'Gemini 2.5 Flash (Google)',
    provider: 'google',
    tier: 'fast',
    isFast: true,
  },
  {
    id: 'google/gemini-2.5-flash-lite',
    name: 'Gemini 2.5 Flash Lite (Google)',
    provider: 'google',
    tier: 'fast',
    isFast: true,
  },
];

/**
 * Build CLI args for `opencode acp`.
 */
export function buildOpenCodeAcpArgs({ cwd = '' } = {}) {
  const args = ['acp'];
  if (cwd) args.push('--cwd', cwd);
  return args;
}

/**
 * Build CLI args for headless `opencode run --format json`.
 */
export function buildOpenCodeStreamArgs({
  prompt,
  model = '',
  resumeSessionId = '',
  resumeChatId = '',
  mode = 'auto',
} = {}) {
  const resumeId = String(resumeSessionId || resumeChatId || '').trim();
  const args = ['run', '--format', 'json'];
  if (model) args.push('-m', model);
  if (resumeId) args.push('-s', resumeId);
  if (mode === 'plan') args.push('--agent', 'plan');
  args.push(String(prompt || ''));
  return args;
}

/**
 * Parse `opencode models` stdout into normalized model descriptors.
 * Lines look like `google/gemini-2.5-pro`, `anthropic/claude-sonnet-4-5`, etc.
 */
export function parseOpenCodeModelsOutput(stdout = '') {
  const seen = new Set();
  const parsed = [];
  const lines = String(stdout || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || /\s/.test(line)) continue;
    // Expect provider/model format or clean model slug
    if (!/^[a-z0-9._-]+(?:\/[a-z0-9._:-]+)?$/i.test(line)) continue;
    const key = line.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = normalizeModelEntry(line);
    if (entry) parsed.push(entry);
  }
  // Surface Google/Gemini models first so Google AI Ultra models are easy to pick
  parsed.sort((a, b) => {
    const aGoogle = a.provider === 'google' || /gemini/i.test(a.id) ? 0 : 1;
    const bGoogle = b.provider === 'google' || /gemini/i.test(b.id) ? 0 : 1;
    if (aGoogle !== bGoogle) return aGoogle - bGoogle;
    return a.id.localeCompare(b.id);
  });
  return parsed;
}

export class OpenCodeAdapter extends HarnessAdapter {
  constructor(options = {}) {
    super({
      id: 'opencode',
      name: 'OpenCode',
      defaultCommand: options.command || process.env.HANDOFF_OPENCODE_COMMAND || 'opencode',
      transports: ['acp', 'stream-json'],
      defaultTransport: options.transport || 'acp',
      defaultModels: OPENCODE_DEFAULT_MODELS,
      supportedEfforts: OPENCODE_DEFAULT_SUPPORTED_EFFORTS,
    });
  }

  getResumeCommandHint(sessionId) {
    const id = String(sessionId || '').trim();
    return id ? `opencode -s ${id}` : '';
  }

  async listModels({ command, execFn = defaultExecCommand, env = {}, fsImpl = fs } = {}) {
    const cmd = this.getCommand(command);
    const configuredDefault = probeOpenCodeDefaultModel({ env, fsImpl });
    try {
      const res = await execFn(cmd, ['models'], { timeoutMs: 8000, env });
      if (res.ok && res.stdout) {
        const discovered = parseOpenCodeModelsOutput(res.stdout);
        if (discovered.length > 0) {
          const merged = applyDefaultModelFlag(discovered.slice(0, 80), configuredDefault);
          return merged.models;
        }
      }
    } catch {
      // Fallback to curated defaults
    }
    const merged = applyDefaultModelFlag(this.defaultModels, configuredDefault);
    return merged.models;
  }

  async detect({ command, execFn = defaultExecCommand, env = {}, fsImpl = fs } = {}) {
    const cmd = this.getCommand(command);
    const probe = await probeBinary({ command: cmd, versionArgs: ['--version'], execFn, env });
    const configuredDefault = probeOpenCodeDefaultModel({ env, fsImpl });
    if (!probe.installed) {
      const fallback = applyDefaultModelFlag(this.defaultModels, configuredDefault);
      return {
        id: this.id,
        name: this.name,
        command: cmd,
        installed: false,
        authenticated: false,
        version: '',
        transports: [...this.transports],
        defaultTransport: this.defaultTransport,
        interactivePermissions: true,
        defaultModel: fallback.defaultModel || this.getDefaultModel(fallback.models),
        fastModel: this.getFastModel(fallback.models),
        supportedEfforts: [...this.supportedEfforts],
        modelDiscoverySource: configuredDefault ? 'config' : 'static',
        models: fallback.models,
        error: probe.stderr || '',
      };
    }

    const modelsRes = await execFn(cmd, ['models'], { timeoutMs: 8000, env }).catch(() => ({
      ok: false,
      stdout: '',
    }));
    const discovered = modelsRes.ok ? parseOpenCodeModelsOutput(modelsRes.stdout) : [];
    const baseModels =
      discovered.length > 0 ? discovered.slice(0, 80) : this.defaultModels.map((m) => ({ ...m }));
    const merged = applyDefaultModelFlag(baseModels, configuredDefault);
    const models = merged.models;

    const mergedEnv = { ...process.env, ...env };
    const home = mergedEnv.HOME || os.homedir();
    const hasAuthFile =
      fsImpl.existsSync(path.join(home, '.local', 'share', 'opencode', 'auth.json')) ||
      fsImpl.existsSync(path.join(home, '.config', 'opencode', 'opencode.json'));
    const hasApiEnv = Boolean(
      mergedEnv.GEMINI_API_KEY ||
        mergedEnv.GOOGLE_API_KEY ||
        mergedEnv.GOOGLE_GENERATIVE_AI_API_KEY ||
        mergedEnv.ANTHROPIC_API_KEY ||
        mergedEnv.OPENAI_API_KEY ||
        mergedEnv.OPENROUTER_API_KEY
    );

    return {
      id: this.id,
      name: this.name,
      command: cmd,
      installed: true,
      authenticated: Boolean(discovered.length > 0 || hasAuthFile || hasApiEnv),
      version: probe.version,
      transports: [...this.transports],
      defaultTransport: this.defaultTransport,
      interactivePermissions: true,
      defaultModel: merged.defaultModel || this.getDefaultModel(models),
      fastModel: this.getFastModel(models),
      supportedEfforts: [...this.supportedEfforts],
      modelDiscoverySource: discovered.length > 0 ? 'cli' : configuredDefault ? 'config' : 'static',
      models,
      error: '',
    };
  }

  async runTurn({
    command,
    transport = this.defaultTransport,
    cwd,
    env = {},
    logFile,
    prompt,
    mode = 'auto',
    model = '',
    reasoningEffort = '',
    effort = '',
    resumeSessionId = '',
    resumeChatId = '',
    mcpServers = [],
    sandbox = false,
    timeoutSeconds = 0,
    idleTimeoutSeconds,
    onSpawn,
    onEvents,
    onPermissionRequest,
    onDiscoveredConfig,
    acpSpawnFn = spawnAcpAgent,
    streamSpawnFn = spawnStreamingAgent,
  }) {
    const cmd = this.getCommand(command);
    const resumeId = String(resumeSessionId || resumeChatId || '').trim();
    const cleanEffort = cleanReasoningEffort(reasoningEffort || effort);
    const useAcp = String(transport || this.defaultTransport).toLowerCase() !== 'stream-json';

    const rawRes = useAcp
      ? await acpSpawnFn({
          harness: this.id,
          command: cmd,
          args: buildOpenCodeAcpArgs({ cwd }),
          cwd,
          logFile,
          env,
          prompt,
          mode: sandbox ? 'plan' : mode,
          model,
          reasoningEffort: cleanEffort,
          effort: cleanEffort,
          resumeChatId: resumeId,
          resumeSessionId: resumeId,
          mcpServers,
          sandbox,
          timeoutSeconds,
          idleTimeoutSeconds,
          onSpawn,
          onEvents,
          onPermissionRequest,
          onDiscoveredConfig,
        })
      : await streamSpawnFn({
          harness: this.id,
          command: cmd,
          args: buildOpenCodeStreamArgs({
            prompt,
            model,
            resumeSessionId: resumeId,
            mode: sandbox ? 'plan' : mode,
          }),
          cwd,
          logFile,
          env,
          timeoutSeconds,
          onSpawn,
          onEvents,
        });

    const normalized = normalizeTurnResult(rawRes, this.id);
    if (!normalized.reasoningEffort && cleanEffort) {
      normalized.reasoningEffort = cleanEffort;
    }
    if (rawRes?.discoveredConfig) {
      normalized.discoveredConfig = rawRes.discoveredConfig;
    }
    return normalized;
  }

  async installSkill({
    sourcePath = path.join(TOOL_ROOT, 'skills', 'handoff', 'SKILL.md'),
    homeDir = os.homedir(),
    targetDir = '',
    content = '',
    fsImpl = fs,
  } = {}) {
    const resolvedDir = targetDir || path.join(homeDir, '.config', 'opencode', 'skills', 'handoff');
    return copySkillFile({
      sourcePath,
      targetPath: path.join(resolvedDir, 'SKILL.md'),
      content,
      fsImpl,
      harnessId: this.id,
    });
  }
}

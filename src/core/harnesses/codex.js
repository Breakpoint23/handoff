import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOOL_ROOT } from '../config.js';
import { spawnStreamingAgent } from './stream-exec.js';
import {
  HarnessAdapter,
  probeBinary,
  defaultExecCommand,
  normalizeTurnResult,
  copySkillFile,
} from './base.js';
import { probeCodexModels } from './model-discovery.js';
import { cleanReasoningEffort } from '../model-policy.js';

export const CODEX_DEFAULT_SUPPORTED_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh'];

export const CODEX_DEFAULT_MODELS = [
  {
    id: 'gpt-5.3-codex',
    name: 'GPT-5.3 Codex',
    provider: 'openai',
    tier: 'pro',
    isDefault: true,
  },
  {
    id: 'gpt-5.2-codex',
    name: 'GPT-5.2 Codex',
    provider: 'openai',
    tier: 'pro',
  },
  {
    id: 'gpt-5.1-codex-mini',
    name: 'GPT-5.1 Codex Mini',
    provider: 'openai',
    tier: 'fast',
    isFast: true,
  },
  {
    id: 'o4-mini',
    name: 'o4-mini',
    provider: 'openai',
    tier: 'fast',
    isFast: true,
  },
];

/**
 * Map canonical Handoff reasoning effort to OpenAI Codex CLI `model_reasoning_effort`.
 * Codex supports `none`, `minimal`, `low`, `medium`, `high`, `xhigh` (`max` maps to `xhigh`).
 */
export function mapCodexReasoningEffort(effort = '') {
  const clean = cleanReasoningEffort(effort);
  if (!clean) return '';
  if (clean === 'max') return 'xhigh';
  return clean;
}

/**
 * Build CLI args for headless OpenAI Codex CLI (`codex exec --json` / `codex exec resume --json`).
 */
export function buildCodexStreamArgs({
  prompt,
  model = '',
  reasoningEffort = '',
  effort = '',
  resumeSessionId = '',
  resumeChatId = '',
  mode = 'auto',
  sandbox = false,
  addDir = '',
  addDirs = [],
  skipGitRepoCheck = false,
} = {}) {
  const resumeId = String(resumeSessionId || resumeChatId || '').trim();
  const isReadOnly = Boolean(sandbox || mode === 'plan');
  const codexEffort = mapCodexReasoningEffort(reasoningEffort || effort);
  const args = resumeId ? ['exec', 'resume', '--json'] : ['exec', '--json'];

  if (model) args.push('-m', model);
  if (codexEffort) args.push('-c', `model_reasoning_effort="${codexEffort}"`);

  if (isReadOnly) {
    if (resumeId) {
      args.push('-c', 'sandbox_mode="read-only"');
    } else {
      args.push('--sandbox', 'read-only');
    }
  } else if (mode === 'auto') {
    args.push('--full-auto');
  }

  if (skipGitRepoCheck) {
    args.push('--skip-git-repo-check');
  }

  if (!resumeId) {
    const dirs = [];
    if (addDir) dirs.push(addDir);
    if (Array.isArray(addDirs)) {
      for (const d of addDirs) {
        if (d && !dirs.includes(d)) dirs.push(d);
      }
    }
    for (const dir of dirs) {
      args.push('--add-dir', dir);
    }
  }

  if (resumeId) {
    args.push(resumeId);
  }
  args.push(String(prompt || ''));
  return args;
}

export class CodexCliAdapter extends HarnessAdapter {
  constructor(options = {}) {
    super({
      id: 'codex',
      name: 'Codex CLI',
      defaultCommand: options.command || process.env.HANDOFF_CODEX_COMMAND || 'codex',
      transports: ['stream-json'],
      defaultTransport: options.transport || 'stream-json',
      defaultModels: CODEX_DEFAULT_MODELS,
      supportedEfforts: CODEX_DEFAULT_SUPPORTED_EFFORTS,
    });
  }

  getResumeCommandHint(sessionId) {
    const id = String(sessionId || '').trim();
    return id ? `codex resume ${id}` : '';
  }

  async detect({ command, execFn = defaultExecCommand, env = {}, fsImpl = fs } = {}) {
    const cmd = this.getCommand(command);
    const probe = await probeBinary({ command: cmd, versionArgs: ['--version'], execFn, env });
    const mergedEnv = { ...process.env, ...env };
    const home = mergedEnv.HOME || os.homedir();
    const hasAuthFile =
      fsImpl.existsSync(path.join(home, '.codex', 'auth.json')) ||
      fsImpl.existsSync(path.join(home, '.codex', 'config.toml')) ||
      fsImpl.existsSync(path.join(home, '.config', 'codex', 'auth.json'));
    const hasApiEnv = Boolean(mergedEnv.OPENAI_API_KEY || mergedEnv.CODEX_API_KEY);
    const discovered = await probeCodexModels({
      env,
      fsImpl,
      defaultModels: this.defaultModels,
    });
    const models = discovered.models;

    return {
      id: this.id,
      name: this.name,
      command: cmd,
      installed: probe.installed,
      authenticated: Boolean(probe.installed && (hasAuthFile || hasApiEnv)),
      version: probe.version,
      transports: [...this.transports],
      defaultTransport: this.defaultTransport,
      interactivePermissions: false,
      defaultModel: discovered.defaultModel || this.getDefaultModel(models),
      fastModel: this.getFastModel(models),
      supportedEfforts: [...this.supportedEfforts],
      modelDiscoverySource: discovered.source,
      models,
      error: probe.installed ? '' : probe.stderr || '',
    };
  }

  async listModels({ env = {}, fsImpl = fs } = {}) {
    const discovered = await probeCodexModels({
      env,
      fsImpl,
      defaultModels: this.defaultModels,
    });
    return discovered.models;
  }

  async runTurn({
    command,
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
    addDir = '',
    addDirs = [],
    sandbox = false,
    timeoutSeconds = 0,
    onSpawn,
    onEvents,
    streamSpawnFn = spawnStreamingAgent,
  }) {
    const cmd = this.getCommand(command);
    const resumeId = String(resumeSessionId || resumeChatId || '').trim();
    const codexEffort = mapCodexReasoningEffort(reasoningEffort || effort);

    const rawRes = await streamSpawnFn({
      harness: this.id,
      command: cmd,
      args: buildCodexStreamArgs({
        prompt,
        model,
        reasoningEffort: codexEffort,
        resumeSessionId: resumeId,
        mode: sandbox ? 'plan' : mode,
        sandbox,
        addDir,
        addDirs,
      }),
      cwd,
      logFile,
      env,
      timeoutSeconds,
      onSpawn,
      onEvents,
    });

    const normalized = normalizeTurnResult(rawRes, this.id);
    if (!normalized.reasoningEffort && codexEffort) {
      normalized.reasoningEffort = codexEffort;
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
    const resolvedDir = targetDir || path.join(homeDir, '.codex', 'skills', 'handoff');
    return copySkillFile({
      sourcePath,
      targetPath: path.join(resolvedDir, 'SKILL.md'),
      content,
      fsImpl,
      harnessId: this.id,
    });
  }
}

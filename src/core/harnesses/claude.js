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
import { probeClaudeModels } from './model-discovery.js';
import { cleanReasoningEffort } from '../model-policy.js';

export const CLAUDE_DEFAULT_SUPPORTED_EFFORTS = ['low', 'medium', 'high', 'max'];

export const CLAUDE_DEFAULT_MODELS = [
  {
    id: 'claude-sonnet-4-5',
    name: 'Claude Sonnet 4.5',
    provider: 'anthropic',
    tier: 'pro',
    isDefault: true,
  },
  {
    id: 'claude-opus-4-1',
    name: 'Claude Opus 4.1',
    provider: 'anthropic',
    tier: 'pro',
  },
  {
    id: 'claude-haiku-4-5',
    name: 'Claude Haiku 4.5',
    provider: 'anthropic',
    tier: 'fast',
    isFast: true,
  },
];

/**
 * Map canonical Handoff reasoning effort to Claude Code CLI `--effort` (`low`, `medium`, `high`, `max`).
 */
export function mapClaudeReasoningEffort(effort = '') {
  const clean = cleanReasoningEffort(effort);
  if (!clean || clean === 'none') return '';
  if (clean === 'xhigh') return 'max';
  return clean;
}

/**
 * Build CLI args for headless Claude Code (`claude -p ... --output-format stream-json --verbose`).
 */
export function buildClaudeStreamArgs({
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
} = {}) {
  const resumeId = String(resumeSessionId || resumeChatId || '').trim();
  const claudeEffort = mapClaudeReasoningEffort(reasoningEffort || effort);
  const args = ['-p', String(prompt || ''), '--output-format', 'stream-json', '--verbose'];
  if (resumeId) args.push('--resume', resumeId);
  if (model) args.push('--model', model);
  if (claudeEffort) args.push('--effort', claudeEffort);

  if (sandbox || mode === 'plan') {
    args.push('--permission-mode', 'plan');
  } else if (mode === 'auto') {
    args.push('--permission-mode', 'bypassPermissions');
  } else if (mode === 'edit' || mode === 'acceptEdits') {
    args.push('--permission-mode', 'acceptEdits');
  }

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
  return args;
}

export class ClaudeCodeAdapter extends HarnessAdapter {
  constructor(options = {}) {
    super({
      id: 'claude',
      name: 'Claude Code',
      defaultCommand: options.command || process.env.HANDOFF_CLAUDE_COMMAND || 'claude',
      transports: ['stream-json'],
      defaultTransport: options.transport || 'stream-json',
      defaultModels: CLAUDE_DEFAULT_MODELS,
      supportedEfforts: CLAUDE_DEFAULT_SUPPORTED_EFFORTS,
    });
  }

  getResumeCommandHint(sessionId) {
    const id = String(sessionId || '').trim();
    return id ? `claude --resume ${id}` : '';
  }

  async detect({ command, execFn = defaultExecCommand, env = {}, fsImpl = fs } = {}) {
    const cmd = this.getCommand(command);
    const probe = await probeBinary({ command: cmd, versionArgs: ['--version'], execFn, env });
    const mergedEnv = { ...process.env, ...env };
    const home = mergedEnv.HOME || os.homedir();
    const hasAuthFile =
      fsImpl.existsSync(path.join(home, '.claude', '.credentials.json')) ||
      fsImpl.existsSync(path.join(home, '.claude', 'credentials.json')) ||
      fsImpl.existsSync(path.join(home, '.claude.json'));
    const hasApiEnv = Boolean(
      mergedEnv.ANTHROPIC_API_KEY ||
        mergedEnv.CLAUDE_CODE_OAUTH_TOKEN ||
        mergedEnv.ANTHROPIC_AUTH_TOKEN
    );
    const discovered = await probeClaudeModels({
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
    const discovered = await probeClaudeModels({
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
    const claudeEffort = mapClaudeReasoningEffort(reasoningEffort || effort);

    const rawRes = await streamSpawnFn({
      harness: this.id,
      command: cmd,
      args: buildClaudeStreamArgs({
        prompt,
        model,
        reasoningEffort: claudeEffort,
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
    if (!normalized.reasoningEffort && claudeEffort) {
      normalized.reasoningEffort = claudeEffort;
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
    const resolvedDir = targetDir || path.join(homeDir, '.claude', 'skills', 'handoff');
    return copySkillFile({
      sourcePath,
      targetPath: path.join(resolvedDir, 'SKILL.md'),
      content,
      fsImpl,
      harnessId: this.id,
    });
  }
}

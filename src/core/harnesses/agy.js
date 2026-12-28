import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOOL_ROOT } from '../config.js';
import { buildAgyAcpArgs, spawnAcpAgent } from '../acp-client.js';
import { spawnStreamingAgent } from './stream-exec.js';
import {
  HarnessAdapter,
  probeBinary,
  defaultExecCommand,
  normalizeTurnResult,
  copySkillFile,
} from './base.js';
import { probeAgyModels } from './model-discovery.js';
import { cleanReasoningEffort } from '../model-policy.js';

export const AGY_DEFAULT_SUPPORTED_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

export const AGY_DEFAULT_MODELS = [
  {
    id: 'gemini-4-neon',
    name: 'Gemini Neon',
    provider: 'antigravity',
    tier: 'pro',
    hint: 'Flagship balanced',
    description: 'Balanced flagship for coding, planning, and everyday work',
    isDefault: true,
  },
  {
    id: 'gemini-4-carbon',
    name: 'Gemini Carbon',
    provider: 'antigravity',
    tier: 'pro',
    hint: 'Deep reasoning',
    description: 'Deep reasoning for complex architecture, debugging, and hard problems',
  },
  {
    id: 'gemini-helium',
    name: 'Gemini Helium',
    provider: 'antigravity',
    tier: 'fast',
    hint: 'Fast workhorse',
    description: 'Fast workhorse for quick edits, research, and reviews',
    isFast: true,
  },
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini Hydrogen',
    provider: 'antigravity',
    tier: 'fast',
    hint: 'Fast light',
    description: 'Lightweight, ultra-fast model for simple lookups and summaries',
    isFast: true,
  },
  {
    id: 'gemini-pro-orchestrator-neon',
    name: 'Orchestrator (Neon)',
    provider: 'antigravity',
    tier: 'pro',
    hint: 'Planner + executor',
    description: 'Multi-step planning and execution on Gemini Neon',
  },
  {
    id: 'gemini-pro-orchestrator',
    name: 'Orchestrator (Carbon)',
    provider: 'antigravity',
    tier: 'pro',
    hint: 'Planner + executor',
    description: 'Multi-step planning and deep execution on Gemini Carbon',
  },
  {
    id: 'claude-opus-5-5',
    name: 'Claude Opus 5.5',
    provider: 'anthropic',
    tier: 'pro',
    hint: 'Deep reasoning',
    description: 'Deep reasoning for complex refactors, design, and critical reviews',
  },
  {
    id: 'claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    provider: 'anthropic',
    tier: 'pro',
    hint: 'Balanced coding',
    description: 'Balanced everyday software engineering, debugging, and iteration',
  },
];

export function buildAgyStreamArgs({
  prompt,
  mode = 'auto',
  model = '',
  reasoningEffort = '',
  effort = '',
  timeoutSeconds = 0,
  addDir = TOOL_ROOT,
  addDirs = [],
  resumeChatId = '',
  resumeSessionId = '',
  sandbox = false,
}) {
  const resumeId = String(resumeSessionId || resumeChatId || '').trim();
  const cleanEffort = cleanReasoningEffort(reasoningEffort || effort);
  const args = ['-p', prompt];
  if (resumeId) args.push('--resume', resumeId);
  if (mode) args.push('--mode', mode);
  if (sandbox) args.push('--sandbox');
  if (model) args.push('--model', model);
  if (cleanEffort) args.push('--effort', cleanEffort);
  args.push('--output-format', 'stream-json');
  if (timeoutSeconds && Number(timeoutSeconds) > 0) {
    args.push('--print-timeout', `${Number(timeoutSeconds)}s`);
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

export class AgyAdapter extends HarnessAdapter {
  constructor(options = {}) {
    super({
      id: 'agy',
      name: 'Antigravity (agy)',
      defaultCommand: options.command || process.env.HANDOFF_AGY_COMMAND || 'agy',
      transports: ['acp', 'stream-json'],
      defaultTransport: options.transport || 'acp',
      defaultModels: AGY_DEFAULT_MODELS,
      supportedEfforts: AGY_DEFAULT_SUPPORTED_EFFORTS,
    });
  }

  getResumeCommandHint(sessionId) {
    const id = String(sessionId || '').trim();
    return id ? `agy --resume ${id}` : '';
  }

  async detect({ command, execFn = defaultExecCommand, env = {}, fsImpl = fs, modelCachePath = '' } = {}) {
    const cmd = this.getCommand(command);
    const probe = await probeBinary({ command: cmd, versionArgs: ['--version'], execFn, env });
    const home = env.HOME || os.homedir();
    const hasLocalState =
      fsImpl.existsSync(path.join(home, '.gemini', 'antigravity-cli')) ||
      fsImpl.existsSync(path.join(home, '.gemini', 'config'));
    const discovered = await probeAgyModels({
      command: cmd,
      execFn,
      env,
      fsImpl,
      defaultModels: this.defaultModels,
      installed: probe.installed,
      modelCachePath,
    });
    const models = discovered.models;
    const supportedEfforts =
      Array.isArray(discovered.supportedEfforts) && discovered.supportedEfforts.length > 0
        ? discovered.supportedEfforts
        : [...this.supportedEfforts];
    return {
      id: this.id,
      name: this.name,
      command: cmd,
      installed: probe.installed,
      authenticated: Boolean(probe.installed && (hasLocalState || Boolean(probe.version))),
      version: probe.version,
      transports: [...this.transports],
      defaultTransport: this.defaultTransport,
      interactivePermissions: true,
      defaultModel: discovered.defaultModel || this.getDefaultModel(models),
      fastModel: this.getFastModel(models),
      supportedEfforts,
      modelDiscoverySource: discovered.source,
      models,
      error: probe.installed ? '' : probe.stderr || '',
    };
  }

  async listModels({ command, execFn = defaultExecCommand, env = {}, fsImpl = fs, modelCachePath = '' } = {}) {
    const cmd = this.getCommand(command);
    const discovered = await probeAgyModels({
      command: cmd,
      execFn,
      env,
      fsImpl,
      defaultModels: this.defaultModels,
      installed: true,
      modelCachePath,
    });
    return discovered.models;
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
    addDir = '',
    addDirs = [],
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
    const useAcp = String(transport || 'acp').toLowerCase() !== 'stream-json';

    const rawRes = useAcp
      ? await acpSpawnFn({
          harness: this.id,
          command: cmd,
          args: buildAgyAcpArgs({ addDir, addDirs, sandbox }),
          cwd,
          logFile,
          env,
          prompt,
          mode,
          model,
          reasoningEffort: cleanEffort,
          effort: cleanEffort,
          resumeChatId: resumeId,
          resumeSessionId: resumeId,
          addDir,
          addDirs,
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
          args: buildAgyStreamArgs({
            prompt,
            mode,
            model,
            reasoningEffort: cleanEffort,
            timeoutSeconds,
            addDir,
            addDirs,
            resumeChatId: resumeId,
            sandbox,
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
    const resolvedDir = targetDir || path.join(homeDir, '.gemini', 'config', 'skills', 'handoff');
    return copySkillFile({
      sourcePath,
      targetPath: path.join(resolvedDir, 'SKILL.md'),
      content,
      fsImpl,
      harnessId: this.id,
    });
  }
}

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

export const AGY_DEFAULT_MODELS = [
  { id: 'pro', name: 'Pro (High)', provider: 'antigravity', tier: 'pro', isDefault: true },
  { id: 'flash', name: 'Flash (Fast)', provider: 'antigravity', tier: 'fast', isFast: true },
  { id: 'flash_lite', name: 'Flash Lite', provider: 'antigravity', tier: 'fast', isFast: true },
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
    });
  }

  getResumeCommandHint(sessionId) {
    const id = String(sessionId || '').trim();
    return id ? `agy --resume ${id}` : '';
  }

  async detect({ command, execFn = defaultExecCommand, env = {}, fsImpl = fs } = {}) {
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
    });
    const models = discovered.models;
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
      modelDiscoverySource: discovered.source,
      models,
      error: probe.installed ? '' : probe.stderr || '',
    };
  }

  async listModels({ command, execFn = defaultExecCommand, env = {}, fsImpl = fs } = {}) {
    const cmd = this.getCommand(command);
    const discovered = await probeAgyModels({
      command: cmd,
      execFn,
      env,
      fsImpl,
      defaultModels: this.defaultModels,
      installed: true,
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
    sandbox = false,
    timeoutSeconds = 0,
    onSpawn,
    onEvents,
    onPermissionRequest,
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
          sandbox,
          timeoutSeconds,
          onSpawn,
          onEvents,
          onPermissionRequest,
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

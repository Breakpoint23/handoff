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
  normalizeTurnResult,
  copySkillFile,
} from './base.js';
import { probeGeminiModels } from './model-discovery.js';
import { cleanReasoningEffort } from '../model-policy.js';

export const GEMINI_DEFAULT_SUPPORTED_EFFORTS = ['low', 'medium', 'high'];

export const GEMINI_CLI_DEFAULT_MODELS = [
  {
    id: 'gemini-2.5-pro',
    name: 'Gemini 2.5 Pro',
    provider: 'google',
    tier: 'pro',
    isDefault: true,
  },
  {
    id: 'gemini-2.5-flash',
    name: 'Gemini 2.5 Flash',
    provider: 'google',
    tier: 'fast',
    isFast: true,
  },
  {
    id: 'gemini-2.5-flash-lite',
    name: 'Gemini 2.5 Flash Lite',
    provider: 'google',
    tier: 'fast',
    isFast: true,
  },
];

/**
 * Build CLI args for Gemini CLI ACP mode (`gemini --experimental-acp`).
 */
export function buildGeminiAcpArgs({ model = '', sandbox = false, mode = 'auto' } = {}) {
  const args = ['--experimental-acp'];
  if (model) args.push('-m', model);
  if (sandbox) args.push('-s');
  if (mode === 'plan') {
    args.push('--approval-mode', 'plan');
  }
  return args;
}

/**
 * Build CLI args for Gemini CLI NDJSON streaming mode (`gemini -p ... --output-format stream-json`).
 */
export function buildGeminiStreamArgs({
  prompt,
  model = '',
  resumeSessionId = '',
  resumeChatId = '',
  mode = 'auto',
  sandbox = false,
} = {}) {
  const resumeId = String(resumeSessionId || resumeChatId || '').trim();
  const args = ['-p', String(prompt || ''), '--output-format', 'stream-json'];
  if (model) args.push('-m', model);
  if (resumeId) args.push('--resume', resumeId);
  if (sandbox) {
    args.push('-s');
  }
  if (mode === 'plan' || sandbox) {
    args.push('--approval-mode', 'plan');
  } else if (mode === 'auto') {
    args.push('--approval-mode', 'yolo');
  }
  return args;
}

export class GeminiCliAdapter extends HarnessAdapter {
  constructor(options = {}) {
    super({
      id: 'gemini',
      name: 'Gemini CLI',
      defaultCommand: options.command || process.env.HANDOFF_GEMINI_COMMAND || 'gemini',
      transports: ['stream-json', 'acp'],
      defaultTransport: options.transport || 'stream-json',
      defaultModels: GEMINI_CLI_DEFAULT_MODELS,
      supportedEfforts: GEMINI_DEFAULT_SUPPORTED_EFFORTS,
    });
  }

  getResumeCommandHint(sessionId) {
    const id = String(sessionId || '').trim();
    return id ? `gemini --resume ${id}` : '';
  }

  async detect({ command, execFn = defaultExecCommand, env = {}, fsImpl = fs } = {}) {
    const cmd = this.getCommand(command);
    const probe = await probeBinary({ command: cmd, versionArgs: ['--version'], execFn, env });
    const mergedEnv = { ...process.env, ...env };
    const home = mergedEnv.HOME || os.homedir();
    const hasOauthCreds =
      fsImpl.existsSync(path.join(home, '.gemini', 'oauth_creds.json')) ||
      fsImpl.existsSync(path.join(home, '.gemini', 'google_accounts.json'));
    const hasApiEnv = Boolean(
      mergedEnv.GEMINI_API_KEY || mergedEnv.GOOGLE_API_KEY || mergedEnv.GOOGLE_CLOUD_PROJECT
    );
    const discovered = await probeGeminiModels({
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
      authenticated: Boolean(probe.installed && (hasOauthCreds || hasApiEnv)),
      version: probe.version,
      transports: [...this.transports],
      defaultTransport: this.defaultTransport,
      interactivePermissions: this.defaultTransport === 'acp',
      defaultModel: discovered.defaultModel || this.getDefaultModel(models),
      fastModel: this.getFastModel(models),
      supportedEfforts: [...this.supportedEfforts],
      modelDiscoverySource: discovered.source,
      models,
      error: probe.installed ? '' : probe.stderr || '',
    };
  }

  async listModels({ env = {}, fsImpl = fs } = {}) {
    const discovered = await probeGeminiModels({
      env,
      fsImpl,
      defaultModels: this.defaultModels,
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
    const useAcp = String(transport || this.defaultTransport).toLowerCase() === 'acp';

    const rawRes = useAcp
      ? await acpSpawnFn({
          harness: this.id,
          command: cmd,
          args: buildGeminiAcpArgs({ model, sandbox, mode: sandbox ? 'plan' : mode }),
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
          args: buildGeminiStreamArgs({
            prompt,
            model,
            resumeSessionId: resumeId,
            mode: sandbox ? 'plan' : mode,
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
    const resolvedDir = targetDir || path.join(homeDir, '.gemini', 'skills', 'handoff');
    return copySkillFile({
      sourcePath,
      targetPath: path.join(resolvedDir, 'SKILL.md'),
      content,
      fsImpl,
      harnessId: this.id,
    });
  }
}

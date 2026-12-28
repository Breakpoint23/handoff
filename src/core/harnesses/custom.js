import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOOL_ROOT, expandHome } from '../config.js';
import { spawnAcpAgent } from '../acp-client.js';
import { NdjsonStreamParser } from '../stream-parser.js';
import { spawnStreamingAgent } from './stream-exec.js';
import {
  HarnessAdapter,
  probeBinary,
  defaultExecCommand,
  normalizeHarnessId,
  normalizeModelEntry,
  normalizeTurnResult,
  copySkillFile,
} from './base.js';
import { cleanReasoningEffort } from '../model-policy.js';

/**
 * Lightweight plain-text stream parser for custom CLIs (e.g. Aider) that write
 * regular stdout rather than NDJSON envelopes.
 */
export class PlainTextOutputParser {
  constructor() {
    this.text = '';
    this.lastError = '';
  }

  pushChunk(chunk) {
    const str = String(chunk || '');
    if (!str) return [];
    this.text += str;
    return [{ type: 'delta', text: str }];
  }

  flush() {
    return [];
  }

  getSummary() {
    return {
      externalSessionId: '',
      conversationId: '',
      permissionMode: '',
      response: this.text.trim(),
      usage: null,
      numTurns: this.text.trim() ? 1 : 0,
      durationSeconds: 0,
      deniedActions: [],
      lastError: this.lastError,
    };
  }
}

/**
 * Built-in preset templates for popular third-party coding harnesses.
 * Users can enable any preset in `.handoff-config.json` under `runner.harnesses.<id>`
 * with `{ "template": "aider" }` or define a completely custom CLI/ACP harness.
 */
export const CUSTOM_HARNESS_TEMPLATES = {
  aider: {
    id: 'aider',
    name: 'Aider',
    command: 'aider',
    transports: ['stream-json'],
    defaultTransport: 'stream-json',
    outputFormat: 'text',
    versionArgs: ['--version'],
    streamArgs: ['--message', '{{prompt}}', '--yes-always', '--no-auto-commits'],
    modelFlag: '--model',
    planArgs: ['--chat-mode', 'ask'],
    sandboxArgs: ['--chat-mode', 'ask'],
    autoArgs: [],
    authEnvVars: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY'],
    authFiles: ['~/.aider.conf.yml', '~/.aider.oauth.keys.json'],
    skillPath: '~/.aider/skills/handoff/SKILL.md',
    models: [
      { id: 'sonnet', name: 'Claude Sonnet (Aider)', provider: 'anthropic', tier: 'pro', isDefault: true },
      { id: 'gpt-4o', name: 'GPT-4o (Aider)', provider: 'openai', tier: 'pro' },
      { id: 'flash', name: 'Gemini Flash (Aider)', provider: 'google', tier: 'fast', isFast: true },
    ],
  },
  goose: {
    id: 'goose',
    name: 'Goose',
    command: 'goose',
    transports: ['acp', 'stream-json'],
    defaultTransport: 'acp',
    outputFormat: 'ndjson',
    versionArgs: ['--version'],
    acpArgs: ['acp'],
    streamArgs: ['run', '--text', '{{prompt}}', '--output-format', 'stream-json'],
    resumeFlag: '--name',
    modelFlag: '--model',
    authEnvVars: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_API_KEY', 'DATABRICKS_TOKEN'],
    authFiles: ['~/.config/goose/config.yaml', '~/.config/goose/profiles.yaml'],
    skillPath: '~/.config/goose/skills/handoff/SKILL.md',
    resumeCommandTemplate: 'goose session --resume --name {{sessionId}}',
    models: [
      { id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5', provider: 'anthropic', tier: 'pro', isDefault: true },
      { id: 'gpt-5', name: 'GPT-5', provider: 'openai', tier: 'pro' },
      { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', provider: 'anthropic', tier: 'fast', isFast: true },
    ],
  },
  amp: {
    id: 'amp',
    name: 'Amp',
    command: 'amp',
    transports: ['stream-json'],
    defaultTransport: 'stream-json',
    outputFormat: 'ndjson',
    versionArgs: ['--version'],
    streamArgs: ['-x', '{{prompt}}', '--stream-json'],
    planArgs: ['--mode', 'free'],
    autoArgs: ['--dangerously-allow-all'],
    authEnvVars: ['AMP_API_KEY', 'SRC_ACCESS_TOKEN'],
    authFiles: ['~/.local/share/amp/secrets.json', '~/.config/amp/settings.json'],
    skillPath: '~/.config/amp/skills/handoff/SKILL.md',
    resumeCommandTemplate: 'amp threads continue {{sessionId}}',
    models: [
      { id: 'smart', name: 'Amp Smart', provider: 'sourcegraph', tier: 'pro', isDefault: true },
      { id: 'rush', name: 'Amp Rush (Fast)', provider: 'sourcegraph', tier: 'fast', isFast: true },
    ],
  },
  'generic-acp': {
    id: 'custom-acp',
    name: 'Custom ACP Agent',
    command: 'custom-agent',
    transports: ['acp'],
    defaultTransport: 'acp',
    outputFormat: 'ndjson',
    versionArgs: ['--version'],
    acpArgs: ['acp'],
    models: [],
  },
  'generic-cli': {
    id: 'custom-cli',
    name: 'Custom CLI Agent',
    command: 'custom-agent',
    transports: ['stream-json'],
    defaultTransport: 'stream-json',
    outputFormat: 'ndjson',
    versionArgs: ['--version'],
    streamArgs: ['-p', '{{prompt}}'],
    modelFlag: '--model',
    resumeFlag: '--resume',
    models: [],
  },
};

/**
 * Safely interpolate `{{placeholder}}` tokens in an argv array (never runs through a shell).
 */
export function interpolateArgTemplate(template = [], vars = {}) {
  if (!Array.isArray(template)) return [];
  const out = [];
  for (const rawItem of template) {
    if (rawItem === null || rawItem === undefined) continue;
    const str = String(rawItem);
    const rendered = str.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_m, key) => {
      const val = vars[key];
      return val === undefined || val === null ? '' : String(val);
    });
    out.push(rendered);
  }
  return out;
}

/**
 * Build argv for a custom CLI or ACP harness from its declarative spec.
 */
export function buildCustomArgs(
  spec = {},
  {
    transport = '',
    prompt = '',
    model = '',
    reasoningEffort = '',
    effort = '',
    mode = 'auto',
    sandbox = false,
    resumeSessionId = '',
    resumeChatId = '',
    cwd = '',
    addDir = '',
    addDirs = [],
  } = {}
) {
  const effectiveTransport = String(transport || spec.defaultTransport || 'stream-json').toLowerCase();
  const resumeId = String(resumeSessionId || resumeChatId || '').trim();
  const cleanEffort = cleanReasoningEffort(reasoningEffort || effort);
  const isReadOnly = Boolean(sandbox || mode === 'plan');
  const vars = {
    prompt: String(prompt || ''),
    model: String(model || ''),
    effort: cleanEffort,
    reasoningEffort: cleanEffort,
    mode: String(mode || 'auto'),
    sandbox: isReadOnly ? 'true' : 'false',
    resumeSessionId: resumeId,
    sessionId: resumeId,
    cwd: String(cwd || ''),
    addDir: String(addDir || ''),
  };

  if (effectiveTransport === 'acp') {
    const baseAcp = Array.isArray(spec.acpArgs) && spec.acpArgs.length ? spec.acpArgs : ['acp'];
    const args = interpolateArgTemplate(baseAcp, vars);
    if (model && spec.acpModelFlag && !baseAcp.some((a) => String(a).includes('{{model}}'))) {
      args.push(spec.acpModelFlag, model);
    }
    if (
      cleanEffort &&
      spec.acpEffortFlag &&
      !baseAcp.some((a) => String(a).includes('{{effort}}') || String(a).includes('{{reasoningEffort}}'))
    ) {
      args.push(spec.acpEffortFlag, cleanEffort);
    }
    return args;
  }

  const template =
    Array.isArray(spec.streamArgs) && spec.streamArgs.length
      ? spec.streamArgs
      : Array.isArray(spec.argsTemplate) && spec.argsTemplate.length
        ? spec.argsTemplate
        : [spec.promptFlag || '-p', '{{prompt}}'].filter(Boolean);

  const hasModelToken = template.some((a) => String(a).includes('{{model}}'));
  const hasEffortToken = template.some(
    (a) => String(a).includes('{{effort}}') || String(a).includes('{{reasoningEffort}}')
  );
  const hasResumeToken = template.some(
    (a) => String(a).includes('{{resumeSessionId}}') || String(a).includes('{{sessionId}}')
  );
  const hasPromptToken = template.some((a) => String(a).includes('{{prompt}}'));

  const args = interpolateArgTemplate(template, vars);

  if (model && spec.modelFlag && !hasModelToken) {
    args.push(spec.modelFlag, model);
  }
  if (cleanEffort && spec.effortFlag && !hasEffortToken) {
    args.push(spec.effortFlag, cleanEffort);
  }
  if (resumeId && spec.resumeFlag && !hasResumeToken) {
    args.push(spec.resumeFlag, resumeId);
  }
  if (isReadOnly) {
    const roArgs = sandbox && Array.isArray(spec.sandboxArgs) ? spec.sandboxArgs : spec.planArgs;
    if (Array.isArray(roArgs) && roArgs.length > 0) {
      args.push(...interpolateArgTemplate(roArgs, vars));
    }
  } else if (mode === 'auto' && Array.isArray(spec.autoArgs) && spec.autoArgs.length > 0) {
    args.push(...interpolateArgTemplate(spec.autoArgs, vars));
  }
  if (spec.addDirFlag) {
    const dirs = [];
    if (addDir) dirs.push(addDir);
    if (Array.isArray(addDirs)) {
      for (const d of addDirs) {
        if (d && !dirs.includes(d)) dirs.push(d);
      }
    }
    for (const dir of dirs) {
      args.push(spec.addDirFlag, dir);
    }
  }
  if (!hasPromptToken && prompt) {
    args.push(String(prompt));
  }

  return args;
}

export class CustomHarnessAdapter extends HarnessAdapter {
  constructor(spec = {}) {
    const templateKey = String(spec.template || '').trim().toLowerCase();
    const baseTemplate = templateKey && CUSTOM_HARNESS_TEMPLATES[templateKey]
      ? CUSTOM_HARNESS_TEMPLATES[templateKey]
      : {};
    const merged = {
      ...baseTemplate,
      ...spec,
      id: normalizeHarnessId(spec.id || baseTemplate.id || templateKey),
    };
    if (!merged.id) {
      throw new Error('CustomHarnessAdapter requires an id or valid template.');
    }

    const transports = Array.isArray(merged.transports) && merged.transports.length
      ? merged.transports.map((t) => String(t).toLowerCase())
      : merged.transport
        ? [String(merged.transport).toLowerCase()]
        : Array.isArray(merged.acpArgs) && merged.acpArgs.length && !merged.streamArgs
          ? ['acp']
          : ['stream-json'];
    const defaultTransport = String(merged.transport || merged.defaultTransport || transports[0]).toLowerCase();

    super({
      id: merged.id,
      name: merged.name || merged.id,
      defaultCommand: merged.command || merged.id,
      transports,
      defaultTransport,
      defaultModels: Array.isArray(merged.models)
        ? merged.models.map((m) => normalizeModelEntry(m, merged.provider || merged.id)).filter(Boolean)
        : [],
      supportedEfforts: Array.isArray(merged.supportedEfforts)
        ? merged.supportedEfforts
        : ['low', 'medium', 'high'],
    });

    this.spec = {
      ...merged,
      transports,
      defaultTransport,
      outputFormat: String(merged.outputFormat || 'ndjson').toLowerCase(),
      versionArgs: Array.isArray(merged.versionArgs) && merged.versionArgs.length ? merged.versionArgs : ['--version'],
      authEnvVars: Array.isArray(merged.authEnvVars) ? merged.authEnvVars : [],
      authFiles: Array.isArray(merged.authFiles) ? merged.authFiles : [],
      env: merged.env && typeof merged.env === 'object' ? { ...merged.env } : {},
    };
  }

  getResumeCommandHint(sessionId) {
    const id = String(sessionId || '').trim();
    if (!id) return '';
    if (this.spec.resumeCommandTemplate) {
      return String(this.spec.resumeCommandTemplate)
        .replace(/\{\{\s*(?:sessionId|resumeSessionId)\s*\}\}/g, id);
    }
    if (this.spec.resumeFlag) {
      return `${this.defaultCommand} ${this.spec.resumeFlag} ${id}`;
    }
    return '';
  }

  async detect({ command, execFn = defaultExecCommand, env = {}, fsImpl = fs } = {}) {
    const cmd = this.getCommand(command);
    const mergedEnv = { ...process.env, ...this.spec.env, ...env };
    const probe = await probeBinary({
      command: cmd,
      versionArgs: this.spec.versionArgs,
      execFn,
      env: mergedEnv,
    });

    const home = mergedEnv.HOME || os.homedir();
    const resolvePath = (p) => {
      if (!p) return '';
      if (p.startsWith('~/')) return path.join(home, p.slice(2));
      return expandHome(p);
    };

    const hasAuthEnv = this.spec.authEnvVars.some((k) => Boolean(mergedEnv[k]));
    const hasAuthFile = this.spec.authFiles.some((f) => {
      const p = resolvePath(f);
      return p ? fsImpl.existsSync(p) : false;
    });
    const requiresAuthCheck = this.spec.authEnvVars.length > 0 || this.spec.authFiles.length > 0;
    const authenticated = Boolean(
      probe.installed && (!requiresAuthCheck || hasAuthEnv || hasAuthFile)
    );
    const models = await this.listModels();

    return {
      id: this.id,
      name: this.name,
      command: cmd,
      custom: true,
      template: this.spec.template || '',
      installed: probe.installed,
      authenticated,
      version: probe.version,
      transports: [...this.transports],
      defaultTransport: this.defaultTransport,
      interactivePermissions: this.defaultTransport === 'acp',
      defaultModel: this.getDefaultModel(models),
      fastModel: this.getFastModel(models),
      supportedEfforts: [...this.supportedEfforts],
      modelDiscoverySource: 'config',
      models,
      error: probe.installed ? '' : probe.stderr || '',
    };
  }

  async listModels() {
    return this.defaultModels.map((m) => ({ ...m }));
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
    const useAcp =
      String(transport || this.defaultTransport).toLowerCase() === 'acp' &&
      this.transports.includes('acp');
    const mergedEnv = { ...this.spec.env, ...env };

    const rawRes = useAcp
      ? await acpSpawnFn({
          harness: this.id,
          command: cmd,
          args: buildCustomArgs(this.spec, {
            transport: 'acp',
            prompt,
            model,
            reasoningEffort: cleanEffort,
            mode: sandbox ? 'plan' : mode,
            sandbox,
            resumeSessionId: resumeId,
            cwd,
            addDir,
            addDirs,
          }),
          cwd,
          logFile,
          env: mergedEnv,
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
          args: buildCustomArgs(this.spec, {
            transport: 'stream-json',
            prompt,
            model,
            reasoningEffort: cleanEffort,
            mode: sandbox ? 'plan' : mode,
            sandbox,
            resumeSessionId: resumeId,
            cwd,
            addDir,
            addDirs,
          }),
          cwd,
          logFile,
          env: mergedEnv,
          timeoutSeconds,
          onSpawn,
          onEvents,
          parserFactory:
            this.spec.outputFormat === 'text'
              ? () => new PlainTextOutputParser()
              : () => new NdjsonStreamParser(),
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
    let targetPath = '';
    if (targetDir) {
      targetPath = path.join(targetDir, 'SKILL.md');
    } else if (this.spec.skillPath) {
      const raw = String(this.spec.skillPath);
      targetPath = raw.startsWith('~/')
        ? path.join(homeDir, raw.slice(2))
        : path.resolve(expandHome(raw));
    } else {
      targetPath = path.join(homeDir, '.config', this.id, 'skills', 'handoff', 'SKILL.md');
    }
    return copySkillFile({
      sourcePath,
      targetPath,
      content,
      fsImpl,
      harnessId: this.id,
    });
  }
}

export function createCustomHarnessAdapter(id, spec = {}) {
  return new CustomHarnessAdapter({ ...spec, id: id || spec.id });
}

export function isCustomHarnessConfig(id, spec) {
  if (!spec || typeof spec !== 'object') return false;
  if (spec.custom === true) return true;
  if (spec.template && CUSTOM_HARNESS_TEMPLATES[String(spec.template).trim().toLowerCase()]) {
    return true;
  }
  if (Array.isArray(spec.streamArgs) || Array.isArray(spec.argsTemplate) || Array.isArray(spec.acpArgs)) {
    return true;
  }
  if (id && CUSTOM_HARNESS_TEMPLATES[normalizeHarnessId(id)]) {
    return true;
  }
  return false;
}

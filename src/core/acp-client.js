import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { normalizeUsage } from './stream-parser.js';
import { cleanReasoningEffort } from './model-policy.js';
import { normalizeModelEntry, normalizeSupportedEfforts } from './harnesses/base.js';
import {
  DEFAULT_ACP_IDLE_TIMEOUT_SECONDS,
  parseNonNegativeNumber,
  formatIdleDuration,
} from './stall-recovery.js';

const SUBAGENT_TOOL_NAMES = new Set([
  'invoke_subagent',
  'run_workflow',
  'browser_subagent',
  'task',
]);

/**
 * Build CLI arguments for `agy acp --stdio`.
 */
export function buildAgyAcpArgs({
  addDir = '',
  addDirs = [],
  sandbox = false,
  dangerouslySkipPermissions = false,
} = {}) {
  const args = ['acp', '--stdio'];
  if (sandbox) args.push('--sandbox');
  if (dangerouslySkipPermissions) args.push('--dangerously-skip-permissions');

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

/**
 * Extract plain text from ACP content blocks (single block, array of blocks, or string).
 */
export function extractAcpText(content) {
  if (!content) return '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => extractAcpText(part)).filter(Boolean).join('\n');
  }
  if (typeof content === 'object') {
    if (content.type === 'text' && typeof content.text === 'string') return content.text;
    if (content.type === 'content' && content.content) return extractAcpText(content.content);
    if (content.type === 'diff') {
      const p = content.path || '';
      return p ? `Modified ${p}` : '';
    }
    if (typeof content.text === 'string') return content.text;
    if (typeof content.output === 'string') return content.output;
    if (typeof content.message === 'string') return content.message;
  }
  return '';
}

/**
 * Normalize ACP token usage objects (both camelCase and snake_case).
 */
export function extractAcpUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw.usage && typeof raw.usage === 'object' ? raw.usage : raw;
  const inputTokens = Number(src.inputTokens ?? src.input_tokens ?? src.promptTokens ?? 0) || 0;
  const outputTokens =
    Number(src.outputTokens ?? src.output_tokens ?? src.completionTokens ?? 0) || 0;
  const thinkingTokens =
    Number(src.thoughtTokens ?? src.thinkingTokens ?? src.thinking_tokens ?? src.thought_tokens ?? 0) ||
    0;
  const cacheReadTokens =
    Number(
      src.cachedReadTokens ??
        src.cacheReadTokens ??
        src.cache_read_tokens ??
        src.cached_read_tokens ??
        0
    ) || 0;
  const totalTokens =
    Number(src.totalTokens ?? src.total_tokens ?? 0) || inputTokens + outputTokens;

  return normalizeUsage({
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    thinking_tokens: thinkingTokens,
    cache_read_tokens: cacheReadTokens,
    total_tokens: totalTokens,
  });
}

function summarizeInputObject(toolName, input) {
  if (!input || typeof input !== 'object') return '';
  const cmd = input.CommandLine || input.command || input.cmd;
  if (cmd) {
    return input.toolSummary
      ? `${input.toolSummary}: \`${String(cmd).slice(0, 180)}\``
      : `\`${String(cmd).slice(0, 200)}\``;
  }
  const filePath = input.Path || input.TargetFile || input.AbsolutePath || input.path || input.file_path;
  if (filePath) {
    return `\`${String(filePath)}\``;
  }
  if (input.query) return `"${String(input.query).slice(0, 140)}"`;
  if (toolName === 'invoke_subagent') {
    const role = input.Role || input.TypeName || 'Sub-Agent';
    const model = input.Model ? ` (${input.Model})` : '';
    const task = input.Prompt ? ` — ${String(input.Prompt).slice(0, 220)}` : '';
    return `${role}${model}${task}`;
  }
  const keys = Object.keys(input).slice(0, 3);
  if (!keys.length) return '';
  return keys
    .map(
      (k) =>
        `${k}=${String(typeof input[k] === 'string' ? input[k] : JSON.stringify(input[k])).slice(0, 80)}`
    )
    .join(', ');
}

function inferToolName(toolObj = {}, fallback = '') {
  const raw =
    toolObj.name ||
    toolObj.toolName ||
    toolObj.tool_name ||
    toolObj._meta?.toolName ||
    toolObj._meta?.tool_name ||
    fallback ||
    toolObj.title ||
    toolObj.kind ||
    'tool';
  return String(raw).trim();
}

function isSubagentTool(name, rawInput = {}) {
  const lower = String(name || '').toLowerCase();
  if (SUBAGENT_TOOL_NAMES.has(lower)) return true;
  if (rawInput && typeof rawInput === 'object' && (rawInput.TypeName || rawInput.Role) && rawInput.Prompt) {
    return true;
  }
  return false;
}

/**
 * Normalize an incoming ACP `session/request_permission` params payload (v1 & v2 shapes)
 * and merge any richer `rawInput` previously observed in `session/update` (`tool_call`).
 */
export function normalizePermissionRequest(params = {}, trackedToolCalls = new Map()) {
  const toolCall =
    (params.toolCall && typeof params.toolCall === 'object' ? params.toolCall : null) ||
    (params.subject?.toolCall && typeof params.subject.toolCall === 'object'
      ? params.subject.toolCall
      : null) ||
    (params.subject && typeof params.subject === 'object' ? params.subject : {});

  const toolCallId = String(
    toolCall.toolCallId || toolCall.id || params.toolCallId || `perm-${Date.now()}`
  );
  const tracked = trackedToolCalls?.get(toolCallId) || null;

  const rawInput =
    (toolCall.rawInput && typeof toolCall.rawInput === 'object' && Object.keys(toolCall.rawInput).length
      ? toolCall.rawInput
      : null) ||
    (toolCall.arguments && typeof toolCall.arguments === 'object' ? toolCall.arguments : null) ||
    (toolCall.input && typeof toolCall.input === 'object' ? toolCall.input : null) ||
    (tracked?.rawInput && typeof tracked.rawInput === 'object' ? tracked.rawInput : {});

  const title = String(
    params.title || toolCall.title || tracked?.title || inferToolName(toolCall) || 'Tool permission'
  ).trim();
  const kind = String(toolCall.kind || tracked?.kind || params.subject?.type || 'other').trim();
  const toolName = inferToolName(toolCall, tracked?.toolName || title);

  const command = String(
    rawInput.CommandLine ||
      rawInput.command ||
      rawInput.cmd ||
      params.subject?.command ||
      ''
  ).trim();

  const filePath = String(
    rawInput.Path ||
      rawInput.TargetFile ||
      rawInput.AbsolutePath ||
      rawInput.path ||
      rawInput.file_path ||
      (Array.isArray(toolCall.locations) && toolCall.locations[0]?.path) ||
      (Array.isArray(tracked?.locations) && tracked.locations[0]?.path) ||
      ''
  ).trim();

  const contentText = extractAcpText(toolCall.content || params.description || '');
  const options = Array.isArray(params.options)
    ? params.options
        .filter((o) => o && typeof o === 'object')
        .map((o, idx) => ({
          optionId: String(o.optionId || o.id || `opt-${idx}`),
          name: String(o.name || o.label || o.optionId || o.id || `Option ${idx + 1}`),
          kind: String(o.kind || ''),
        }))
    : [];

  // Build readable Markdown summary for the Handoff chat card & inbox preview
  const lines = [];
  if (command) {
    lines.push(`**Command:**\n\`\`\`bash\n${command}\n\`\`\``);
  } else if (filePath) {
    lines.push(`**Target:** \`${filePath}\``);
  } else {
    const inputSummary = summarizeInputObject(toolName, rawInput);
    if (inputSummary) lines.push(`**Details:** ${inputSummary}`);
  }
  if (contentText && contentText !== command && contentText !== title) {
    lines.push(contentText.slice(0, 600));
  }
  const summary =
    lines.join('\n\n') ||
    `The agent requested permission to run **${title}** (\`${kind}\`).`;

  return {
    sessionId: String(params.sessionId || ''),
    toolCallId,
    toolName,
    title,
    kind,
    command,
    filePath,
    description: contentText || '',
    summary,
    rawInput,
    options,
  };
}

/**
 * Find the matching ACP mode/config update for a Handoff mode string (`auto`, `plan`, `accept-edits`, etc.).
 */
export function selectAcpModeUpdate(sessionResult = {}, desiredMode = '') {
  const target = String(desiredMode || '').trim().toLowerCase();
  if (!target) return null;

  const aliases = new Set([target, target.replace(/-/g, '_'), target.replace(/_/g, '-')]);
  if (target === 'accept-edits' || target === 'acceptedits') {
    aliases.add('accept_edits');
    aliases.add('acceptedits');
    aliases.add('accept-edits');
    aliases.add('code');
  }
  if (target === 'plan') {
    aliases.add('architect');
    aliases.add('plan');
  }

  const matches = (candidate) => {
    if (!candidate) return false;
    const val = String(candidate.value ?? candidate.id ?? '').toLowerCase();
    const name = String(candidate.name ?? '').toLowerCase();
    return aliases.has(val) || aliases.has(name);
  };

  if (Array.isArray(sessionResult.configOptions)) {
    const modeOpt = sessionResult.configOptions.find(
      (c) => String(c.category || c.id || '').toLowerCase() === 'mode'
    );
    if (modeOpt && Array.isArray(modeOpt.options)) {
      const hit = modeOpt.options.find(matches);
      if (hit && String(hit.value) !== String(modeOpt.currentValue || '')) {
        return {
          method: 'session/set_config_option',
          params: { configId: modeOpt.id, value: hit.value },
          modeId: hit.value,
        };
      }
      if (hit) return null;
    }
  }

  const availableModes = sessionResult.modes?.availableModes;
  if (Array.isArray(availableModes)) {
    const hit = availableModes.find(matches);
    if (hit && String(hit.id) !== String(sessionResult.modes?.currentModeId || '')) {
      return {
        method: 'session/set_mode',
        params: { modeId: hit.id },
        modeId: hit.id,
      };
    }
  }

  return null;
}

function sanitizeResolvedModel(value) {
  if (typeof value !== 'string') return '';
  const clean = value.trim();
  if (!clean) return '';
  const lower = clean.toLowerCase();
  if (lower === 'auto' || lower === 'default' || lower === 'inherit') return '';
  return clean;
}

/**
 * Extract the active/resolved model ID from an ACP session result or config update payload.
 */
export function extractAcpCurrentModel(sessionResult = {}) {
  if (!sessionResult || typeof sessionResult !== 'object') return '';
  if (Array.isArray(sessionResult.configOptions)) {
    const modelOpt = sessionResult.configOptions.find(
      (c) => String(c.category || c.id || '').toLowerCase() === 'model'
    );
    const val = sanitizeResolvedModel(String(modelOpt?.currentValue || modelOpt?.value || ''));
    if (val) return val;
  }
  const fromModels = sanitizeResolvedModel(
    String(sessionResult.models?.currentModelId || sessionResult.models?.current_model_id || '')
  );
  if (fromModels) return fromModels;
  return sanitizeResolvedModel(
    String(
      sessionResult.currentModelId ||
        sessionResult.current_model_id ||
        sessionResult.modelId ||
        sessionResult.model_id ||
        (typeof sessionResult.model === 'string' ? sessionResult.model : '') ||
        ''
    )
  );
}

/**
 * Find the matching ACP model/config update for a requested model string.
 */
export function selectAcpModelUpdate(sessionResult = {}, desiredModel = '') {
  const target = String(desiredModel || '').trim().toLowerCase();
  if (!target) return null;

  const exactMatch = (candidate) => {
    if (!candidate) return false;
    const val = String(candidate.value ?? candidate.modelId ?? candidate.id ?? '').toLowerCase();
    const name = String(candidate.name ?? '').toLowerCase();
    return val === target || name === target;
  };
  const fuzzyMatch = (candidate) => {
    if (!candidate) return false;
    const val = String(candidate.value ?? candidate.modelId ?? candidate.id ?? '').toLowerCase();
    const name = String(candidate.name ?? '').toLowerCase();
    return (
      (val && (val.includes(target) || target.includes(val))) ||
      (name && (name.includes(target) || target.includes(name)))
    );
  };
  const findHit = (list) => list.find(exactMatch) || list.find(fuzzyMatch);

  if (Array.isArray(sessionResult.configOptions)) {
    const modelOpt = sessionResult.configOptions.find(
      (c) => String(c.category || c.id || '').toLowerCase() === 'model'
    );
    if (modelOpt && Array.isArray(modelOpt.options)) {
      const hit = findHit(modelOpt.options);
      if (hit && String(hit.value) !== String(modelOpt.currentValue || '')) {
        return {
          method: 'session/set_config_option',
          params: { configId: modelOpt.id, value: hit.value },
          modelId: hit.value,
        };
      }
      if (hit) return null;
    }
  }

  const availableModels = sessionResult.models?.availableModels;
  if (Array.isArray(availableModels)) {
    const hit = findHit(availableModels);
    const hitId = hit?.modelId || hit?.id;
    if (hitId && String(hitId) !== String(sessionResult.models?.currentModelId || '')) {
      return {
        method: 'session/set_model',
        params: { modelId: hitId },
        modelId: hitId,
      };
    }
  }

  return null;
}

const EFFORT_CONFIG_KEYS = new Set([
  'reasoning_effort',
  'reasoning-effort',
  'reasoningeffort',
  'reasoning',
  'effort',
  'thought_level',
  'thought-level',
  'thoughtlevel',
  'thinking_level',
  'thinking-level',
  'thinkinglevel',
  'thinking',
]);

function isEffortConfigOption(opt) {
  if (!opt || typeof opt !== 'object') return false;
  const cat = String(opt.category || '').trim().toLowerCase();
  const id = String(opt.id || opt.configId || '').trim().toLowerCase();
  if (EFFORT_CONFIG_KEYS.has(cat) || EFFORT_CONFIG_KEYS.has(id)) return true;
  return (
    cat.includes('effort') ||
    cat.includes('thought_level') ||
    cat.includes('reasoning') ||
    id.includes('effort') ||
    id.includes('thought_level') ||
    id.includes('reasoning')
  );
}

/**
 * Extract the active/resolved reasoning effort from an ACP session result or config update payload.
 */
export function extractAcpCurrentEffort(sessionResult = {}) {
  if (!sessionResult || typeof sessionResult !== 'object') return '';
  if (Array.isArray(sessionResult.configOptions)) {
    const effortOpt = sessionResult.configOptions.find(isEffortConfigOption);
    const val = cleanReasoningEffort(String(effortOpt?.currentValue || effortOpt?.value || ''));
    if (val) return val;
  }
  const direct = cleanReasoningEffort(
    String(
      sessionResult.reasoningEffort ||
        sessionResult.reasoning_effort ||
        sessionResult.effort ||
        sessionResult.thoughtLevel ||
        sessionResult.thought_level ||
        sessionResult._meta?.antigravity?.effort ||
        sessionResult._meta?.antigravity?.reasoningEffort ||
        sessionResult._meta?.effort ||
        sessionResult._meta?.reasoning_effort ||
        ''
    )
  );
  return direct;
}

/**
 * Find the matching ACP `session/set_config_option` update for a requested reasoning effort level
 * (`none`, `low`, `medium`, `high`, `xhigh`, `max`).
 */
export function selectAcpEffortUpdate(sessionResult = {}, desiredEffort = '') {
  const target = cleanReasoningEffort(desiredEffort);
  if (!target) return null;
  if (!Array.isArray(sessionResult.configOptions)) return null;

  const effortOpt = sessionResult.configOptions.find(isEffortConfigOption);
  if (!effortOpt || !effortOpt.id || !Array.isArray(effortOpt.options)) return null;

  const aliasMap = {
    none: new Set(['none', 'off', 'disabled', '0']),
    low: new Set(['low', 'minimal', 'min']),
    medium: new Set(['medium', 'med', 'normal', 'balanced', 'default']),
    high: new Set(['high']),
    xhigh: new Set(['xhigh', 'extra_high', 'extra-high', 'extrahigh', 'very_high', 'very-high']),
    max: new Set(['max', 'maximum']),
  };
  const aliases = aliasMap[target] || new Set([target]);

  const exactMatch = (candidate) => {
    if (!candidate) return false;
    const val = String(candidate.value ?? candidate.id ?? '').trim().toLowerCase();
    const name = String(candidate.name ?? '').trim().toLowerCase();
    return val === target || name === target;
  };
  const aliasMatch = (candidate) => {
    if (!candidate) return false;
    const val = String(candidate.value ?? candidate.id ?? '').trim().toLowerCase();
    const name = String(candidate.name ?? '').trim().toLowerCase();
    const cleanVal = cleanReasoningEffort(val);
    const cleanName = cleanReasoningEffort(name);
    return aliases.has(val) || aliases.has(name) || cleanVal === target || cleanName === target;
  };

  const hit = effortOpt.options.find(exactMatch) || effortOpt.options.find(aliasMatch);
  if (!hit) return null;
  if (String(hit.value) === String(effortOpt.currentValue || '')) return null;
  return {
    method: 'session/set_config_option',
    params: { configId: effortOpt.id, value: hit.value },
    effort: cleanReasoningEffort(hit.value) || target,
  };
}

function flattenAcpSelectOptions(options) {
  if (!Array.isArray(options)) return [];
  const flat = [];
  for (const item of options) {
    if (!item || typeof item !== 'object') continue;
    if (Array.isArray(item.options)) {
      for (const nested of item.options) {
        if (nested && typeof nested === 'object') flat.push(nested);
      }
    } else {
      flat.push(item);
    }
  }
  return flat;
}

/**
 * Passively extract live available models, default model, and supported reasoning effort levels
 * (`thought_level` / `reasoning_effort`) from a real ACP `session/new`, `session/resume`, or `session/load`
 * response without ever creating dummy sessions.
 */
export function extractAcpDiscoveredConfig(sessionResult = {}, { harness = '' } = {}) {
  if (!sessionResult || typeof sessionResult !== 'object') return null;
  const fallbackProvider =
    harness === 'agy'
      ? 'antigravity'
      : harness === 'gemini'
        ? 'google'
        : harness === 'claude'
          ? 'anthropic'
          : harness === 'codex'
            ? 'openai'
            : '';

  const defaultModel = extractAcpCurrentModel(sessionResult);
  const defaultEffort = extractAcpCurrentEffort(sessionResult);

  const rawModels = [];
  const seenModelIds = new Set();
  const pushModel = (raw) => {
    const entry = normalizeModelEntry(raw, fallbackProvider);
    if (!entry) return;
    const key = entry.id.toLowerCase();
    if (seenModelIds.has(key)) return;
    seenModelIds.add(key);
    rawModels.push(entry);
  };

  if (Array.isArray(sessionResult.configOptions)) {
    const modelOpt = sessionResult.configOptions.find(
      (c) => String(c?.category || c?.id || '').trim().toLowerCase() === 'model'
    );
    if (modelOpt && Array.isArray(modelOpt.options)) {
      const currentVal = sanitizeResolvedModel(String(modelOpt.currentValue || modelOpt.value || ''));
      for (const opt of flattenAcpSelectOptions(modelOpt.options)) {
        const id = sanitizeResolvedModel(String(opt.value ?? opt.id ?? opt.modelId ?? ''));
        if (!id) continue;
        pushModel({
          id,
          name: String(opt.name || opt.label || '').trim() || id,
          description: String(opt.description || '').trim(),
          provider: fallbackProvider,
          isDefault: Boolean(currentVal && id.toLowerCase() === currentVal.toLowerCase()),
        });
      }
    }
  }

  if (rawModels.length === 0 && Array.isArray(sessionResult.models?.availableModels)) {
    const currentId = sanitizeResolvedModel(
      String(sessionResult.models?.currentModelId || sessionResult.models?.current_model_id || '')
    );
    for (const m of sessionResult.models.availableModels) {
      if (!m || typeof m !== 'object') continue;
      const id = sanitizeResolvedModel(String(m.modelId || m.id || m.value || ''));
      if (!id) continue;
      pushModel({
        id,
        name: String(m.name || m.displayName || m.label || '').trim() || id,
        description: String(m.description || '').trim(),
        provider: fallbackProvider,
        isDefault: Boolean(currentId && id.toLowerCase() === currentId.toLowerCase()),
      });
    }
  }

  const rawEfforts = [];
  if (Array.isArray(sessionResult.configOptions)) {
    const effortOpt = sessionResult.configOptions.find(isEffortConfigOption);
    if (effortOpt && Array.isArray(effortOpt.options)) {
      for (const opt of flattenAcpSelectOptions(effortOpt.options)) {
        const mapped =
          cleanReasoningEffort(opt.value ?? opt.id ?? '') ||
          cleanReasoningEffort(opt.name ?? opt.label ?? '');
        if (mapped) rawEfforts.push(mapped);
      }
    }
  }
  const supportedEfforts = normalizeSupportedEfforts(rawEfforts);

  if (rawModels.length === 0 && supportedEfforts.length === 0 && !defaultModel && !defaultEffort) {
    return null;
  }

  return {
    harness: String(harness || '').trim().toLowerCase(),
    models: rawModels,
    defaultModel,
    supportedEfforts,
    defaultEffort,
  };
}

/**
 * Translate a single ACP `session/update` notification payload into Handoff runner events.
 */
export class AcpUpdateTranslator {
  constructor({
    now = () => Date.now(),
    maxThoughtLength = 4000,
    maxThoughtBufferLength = 12000,
  } = {}) {
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.maxThoughtLength = Math.max(200, Number(maxThoughtLength) || 4000);
    this.maxThoughtBufferLength = Math.max(
      this.maxThoughtLength,
      Number(maxThoughtBufferLength) || 12000
    );
    this.accumulatedText = '';
    this.usage = null;
    this.resolvedModel = '';
    this.resolvedEffort = '';
    this.lastToolCallTitle = '';
    this.toolCalls = new Map(); // toolCallId -> { toolName, title, kind, rawInput, locations, startedAt, emittedStart, emittedEnd }
    this.subagentCalls = new Map(); // toolCallId -> { subagentKey, role, model, startedAt }
    this.subagentCounter = 0;
    this.thoughtBuffer = '';
    this.thoughtStartedAt = 0;
    this.currentThoughtId = '';
    this.thoughtSeq = 0;
    this.thoughtTruncated = false;
    this.suppressUpdates = false; // true during session/load replay
  }

  flushThought() {
    const raw = this.thoughtBuffer;
    const thoughtId = this.currentThoughtId || `thought-${++this.thoughtSeq}`;
    const startedAt = this.thoughtStartedAt;
    const wasBufferTruncated = this.thoughtTruncated;

    this.thoughtBuffer = '';
    this.thoughtStartedAt = 0;
    this.currentThoughtId = '';
    this.thoughtTruncated = false;

    const trimmed = String(raw || '').trim();
    if (!trimmed) return [];

    const durationMs = startedAt ? Math.max(0, this.now() - startedAt) : 0;
    const truncated = wasBufferTruncated || trimmed.length > this.maxThoughtLength;
    const content =
      trimmed.length > this.maxThoughtLength
        ? `${trimmed.slice(0, this.maxThoughtLength).trimEnd()}\n… (truncated)`
        : wasBufferTruncated
          ? `${trimmed}\n… (truncated)`
          : trimmed;

    return [
      {
        type: 'message',
        senderType: 'agent',
        senderName: 'thinking',
        kind: 'thought',
        content,
        metadata: {
          thought_id: thoughtId,
          duration_ms: durationMs,
          ...(truncated ? { truncated: true } : {}),
        },
      },
    ];
  }

  handleUpdate(params) {
    if (this.suppressUpdates || !params || typeof params !== 'object') return [];
    const update =
      params.update && typeof params.update === 'object' ? params.update : params;
    const kind = String(update.sessionUpdate || update.type || '').toLowerCase();
    const out = [];

    if (kind === 'agent_message_chunk') {
      const text = extractAcpText(update.content ?? update.text ?? update.delta ?? '');
      if (text) {
        if (this.thoughtBuffer) {
          out.push(...this.flushThought());
        }
        this.accumulatedText += text;
        out.push({ type: 'delta', text });
      }
      return out;
    }

    if (kind === 'agent_thought_chunk') {
      const text = extractAcpText(update.content ?? update.text ?? update.delta ?? '');
      if (text) {
        if (!this.currentThoughtId) {
          this.currentThoughtId = `thought-${++this.thoughtSeq}`;
          this.thoughtStartedAt = this.now();
        }
        if (this.thoughtBuffer.length < this.maxThoughtBufferLength) {
          const remaining = this.maxThoughtBufferLength - this.thoughtBuffer.length;
          if (text.length > remaining) {
            this.thoughtBuffer += text.slice(0, remaining);
            this.thoughtTruncated = true;
          } else {
            this.thoughtBuffer += text;
          }
        } else {
          this.thoughtTruncated = true;
        }
        out.push({
          type: 'thought_delta',
          thoughtId: this.currentThoughtId,
          text,
        });
      }
      return out;
    }

    if (kind === 'usage_update') {
      const u = extractAcpUsage(update);
      if (u) this.usage = u;
      return out;
    }

    if (
      kind === 'config_option_update' ||
      kind === 'config_options_update' ||
      kind === 'current_model_update' ||
      kind === 'model_update' ||
      kind === 'effort_update' ||
      kind === 'reasoning_effort_update'
    ) {
      let nextModel = extractAcpCurrentModel(update);
      if (!nextModel && String(update.configId || update.id || '').toLowerCase() === 'model') {
        nextModel = sanitizeResolvedModel(String(update.value || update.currentValue || ''));
      }
      if (nextModel && nextModel !== this.resolvedModel) {
        this.resolvedModel = nextModel;
        out.push({ type: 'model_resolved', model: nextModel });
      }
      let nextEffort = extractAcpCurrentEffort(update);
      if (!nextEffort && isEffortConfigOption({ id: update.configId || update.id, category: update.category })) {
        nextEffort = cleanReasoningEffort(String(update.value || update.currentValue || ''));
      }
      if (nextEffort && nextEffort !== this.resolvedEffort) {
        this.resolvedEffort = nextEffort;
        out.push({ type: 'effort_resolved', effort: nextEffort });
      }
      return out;
    }

    const metaModel = sanitizeResolvedModel(
      String(
        update._meta?.antigravity?.model ||
          update._meta?.opencode?.model ||
          update._meta?.gemini?.model ||
          update._meta?.model ||
          ''
      )
    );
    if (metaModel && metaModel !== this.resolvedModel) {
      this.resolvedModel = metaModel;
      out.push({ type: 'model_resolved', model: metaModel });
    }
    const metaEffort = cleanReasoningEffort(
      String(
        update._meta?.antigravity?.effort ||
          update._meta?.antigravity?.reasoningEffort ||
          update._meta?.effort ||
          update._meta?.reasoning_effort ||
          ''
      )
    );
    if (metaEffort && metaEffort !== this.resolvedEffort) {
      this.resolvedEffort = metaEffort;
      out.push({ type: 'effort_resolved', effort: metaEffort });
    }

    if (kind === 'tool_call') {
      const toolCallId = String(update.toolCallId || update.id || `tc-${Date.now()}`);
      const rawInput =
        (update.rawInput && typeof update.rawInput === 'object' ? update.rawInput : null) ||
        (update.arguments && typeof update.arguments === 'object' ? update.arguments : {}) ||
        {};
      const toolName = inferToolName(update);
      const title = String(update.title || toolName).trim();
      if (title) this.lastToolCallTitle = title;
      const toolKind = String(update.kind || '').trim();
      const existing = this.toolCalls.get(toolCallId);

      const entry = {
        toolCallId,
        toolName,
        title,
        kind: toolKind,
        rawInput,
        locations: Array.isArray(update.locations) ? update.locations : existing?.locations || [],
        startedAt: existing?.startedAt || this.now(),
        emittedStart: existing?.emittedStart || false,
        emittedEnd: existing?.emittedEnd || false,
      };
      this.toolCalls.set(toolCallId, entry);

      if (!entry.emittedStart) {
        if (this.thoughtBuffer) {
          out.push(...this.flushThought());
        }
        entry.emittedStart = true;
        if (isSubagentTool(toolName, rawInput)) {
          const subagentKey = toolCallId || `sub-${++this.subagentCounter}`;
          const role =
            rawInput.Role ||
            rawInput.role ||
            (toolName === 'run_workflow'
              ? 'Workflow Orchestrator'
              : toolName === 'browser_subagent'
                ? 'Browser Sub-Agent'
                : rawInput.TypeName || title || 'Sub-Agent');
          const model = rawInput.Model || rawInput.model || 'inherit';
          const promptText = String(
            rawInput.Prompt || rawInput.Description || rawInput.Task || rawInput.prompt || ''
          ).trim();
          this.subagentCalls.set(toolCallId, {
            subagentKey,
            role,
            model,
            startedAt: entry.startedAt,
          });
          out.push({
            type: 'subagent',
            subagentKey,
            role,
            model,
            status: 'running',
            prompt: promptText.slice(0, 600),
            postMessage: true,
          });
        } else {
          const summary = summarizeInputObject(toolName, rawInput);
          out.push({
            type: 'message',
            senderType: 'agent',
            senderName: title || toolName,
            kind: 'tool_call',
            content: summary ? `${title} — ${summary}` : title,
            metadata: {
              tool: toolName,
              call_id: toolCallId,
              kind: toolKind,
              input: rawInput,
            },
          });
        }
      }
      return out;
    }

    if (kind === 'tool_call_update') {
      const toolCallId = String(update.toolCallId || update.id || '');
      const existing = this.toolCalls.get(toolCallId) || {
        toolCallId,
        toolName: inferToolName(update),
        title: String(update.title || 'tool'),
        kind: String(update.kind || ''),
        rawInput: {},
        locations: [],
        emittedStart: false,
        emittedEnd: false,
      };
      if (update.title) existing.title = String(update.title).trim();
      if (existing.title) this.lastToolCallTitle = existing.title;
      if (update.kind) existing.kind = String(update.kind).trim();
      if (update.rawInput && typeof update.rawInput === 'object' && Object.keys(update.rawInput).length) {
        existing.rawInput = update.rawInput;
      }
      if (Array.isArray(update.locations)) existing.locations = update.locations;
      this.toolCalls.set(toolCallId, existing);

      const status = String(update.status || '').toLowerCase();
      if ((status === 'completed' || status === 'failed') && !existing.emittedEnd) {
        existing.emittedEnd = true;
        const isError = status === 'failed';
        const rawOutText =
          typeof update.rawOutput === 'string'
            ? update.rawOutput
            : update.rawOutput && typeof update.rawOutput === 'object'
              ? extractAcpText(update.rawOutput) || JSON.stringify(update.rawOutput)
              : '';
        const contentText = extractAcpText(update.content);
        const trimmed = String(contentText || rawOutText || '').trim();
        const explicitDuration = Number(update.durationMs ?? update.duration_ms ?? 0);
        const durationMs =
          explicitDuration > 0
            ? explicitDuration
            : existing.startedAt
              ? Math.max(0, this.now() - existing.startedAt)
              : 0;

        if (this.subagentCalls.has(toolCallId)) {
          const info = this.subagentCalls.get(toolCallId);
          let convId = '';
          try {
            const parsed = JSON.parse(trimmed);
            convId = parsed.conversationId || parsed.conversation_id || '';
          } catch {
            const m = trimmed.match(/conversationId["']?\s*[:=]\s*["']?([a-f0-9-]{8,})/i);
            if (m) convId = m[1];
          }
          const subDurationMs =
            durationMs > 0
              ? durationMs
              : info.startedAt
                ? Math.max(0, this.now() - info.startedAt)
                : 0;
          out.push({
            type: 'subagent',
            subagentKey: info.subagentKey,
            role: info.role,
            model: info.model,
            status: isError ? 'failed' : 'completed',
            conversationId: convId,
            summary: trimmed.slice(0, 1200),
            ...(subDurationMs > 0 ? { durationMs: subDurationMs } : {}),
            postMessage: Boolean(trimmed),
          });
        } else if (trimmed) {
          const snippet = trimmed.length > 900 ? `${trimmed.slice(0, 900)}\n… (truncated)` : trimmed;
          out.push({
            type: 'message',
            senderType: 'agent',
            senderName: isError ? 'tool error' : 'tool',
            kind: 'tool_result',
            content: snippet,
            metadata: {
              call_id: toolCallId,
              is_error: isError,
              ...(durationMs > 0 || existing.startedAt ? { duration_ms: durationMs } : {}),
            },
          });
        }
      }
      return out;
    }

    return out;
  }
}

/**
 * Spawn any ACP-compatible agent (`agy acp --stdio`, `opencode acp`, `gemini --experimental-acp`, etc.),
 * drive a full ACP prompt turn, stream live events, and relay interactive `session/request_permission`
 * callbacks to the caller mid-turn.
 */
export async function spawnAcpAgent({
  harness = 'agy',
  command = 'agy',
  args,
  cwd,
  env = {},
  logFile,
  prompt,
  mode = 'auto',
  model = '',
  reasoningEffort = '',
  effort = '',
  resumeChatId = '',
  resumeSessionId = '',
  addDir = '',
  addDirs = [],
  sandbox = false,
  dangerouslySkipPermissions = false,
  timeoutSeconds = 0,
  idleTimeoutSeconds = DEFAULT_ACP_IDLE_TIMEOUT_SECONDS,
  stallCancelGraceMs = 2000,
  stallSigkillGraceMs = 2000,
  onSpawn,
  onEvents,
  onPermissionRequest,
  onDiscoveredConfig,
  spawnProcess = spawn,
  nowFn = () => Date.now(),
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  killProcessFn = (proc, sig) => proc.kill(sig),
}) {
  const startedAt = nowFn();
  const effectiveResumeId = String(resumeSessionId || resumeChatId || '').trim();
  const effectiveArgs =
    Array.isArray(args) && args.length > 0
      ? args
      : buildAgyAcpArgs({ addDir, addDirs, sandbox, dangerouslySkipPermissions });
  const effectiveIdleTimeoutSeconds = parseNonNegativeNumber(
    idleTimeoutSeconds,
    DEFAULT_ACP_IDLE_TIMEOUT_SECONDS
  );
  const idleTimeoutMs =
    effectiveIdleTimeoutSeconds > 0 ? Math.round(effectiveIdleTimeoutSeconds * 1000) : 0;
  const effectiveCancelGraceMs = parseNonNegativeNumber(stallCancelGraceMs, 2000);
  const effectiveSigkillGraceMs = parseNonNegativeNumber(stallSigkillGraceMs, 2000);

  const scheduleTimer = (fn, ms) => {
    const t = setTimeoutFn(fn, ms);
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  };
  const cancelTimer = (t) => {
    if (t !== null && t !== undefined) {
      clearTimeoutFn(t);
    }
    return null;
  };

  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const logStream = fs.createWriteStream(logFile, { flags: 'a' });
  logStream.on('error', () => {});
  logStream.write(
    `# Handoff v2 ACP Runner Session (harness=${harness})\n# Time: ${new Date(startedAt).toISOString()}\n# CWD: ${cwd}\n# Command: ${command} ${effectiveArgs.join(' ')}\n\n`
  );

  const child = spawnProcess(command, effectiveArgs, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  // Prevent unhandled EPIPE / broken-pipe errors on stdin from crashing the runner process
  child.stdin?.on('error', () => {});

  const translator = new AcpUpdateTranslator({ now: nowFn });
  let nextRpcId = 1;
  const pendingRpc = new Map(); // id -> { resolve, reject, method }
  const activePermissionAborts = new Set();
  let activeSessionId = '';
  let permissionMode = '';
  let cancelled = false;
  let closed = false;
  let exitCode = null;
  let exitSignal = null;
  let stderrBuf = '';
  let stdoutBuf = '';
  let timedOut = false;
  let cancelKillTimer = null;
  let promptInFlight = false;
  let stalled = false;
  let idleDurationMs = 0;
  let lastActivityAt = startedAt;
  let pendingPermissionCount = 0;
  let idleTimer = null;
  let stallTermTimer = null;
  let stallKillTimer = null;

  const safeKill = (sig) => {
    if (closed) return;
    try {
      killProcessFn(child, sig);
    } catch {
      // Ignore
    }
  };

  const clearIdleTimer = () => {
    idleTimer = cancelTimer(idleTimer);
  };

  const clearStallTimers = () => {
    stallTermTimer = cancelTimer(stallTermTimer);
    stallKillTimer = cancelTimer(stallKillTimer);
  };

  const writeJsonRpc = (obj) => {
    if (closed || !child.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
    const line = JSON.stringify(obj) + '\n';
    logStream.write(`[client->acp] ${line}`);
    try {
      child.stdin.write(line);
      return true;
    } catch {
      return false;
    }
  };

  const sendRequest = (method, params, requestTimeoutMs = 0) =>
    new Promise((resolve, reject) => {
      const id = nextRpcId++;
      let timer = null;
      if (requestTimeoutMs > 0) {
        timer = scheduleTimer(() => {
          pendingRpc.delete(id);
          reject(new Error(`ACP request "${method}" timed out after ${requestTimeoutMs}ms`));
        }, requestTimeoutMs);
      }
      pendingRpc.set(id, {
        method,
        resolve: (val) => {
          timer = cancelTimer(timer);
          resolve(val);
        },
        reject: (err) => {
          timer = cancelTimer(timer);
          reject(err);
        },
      });
      if (!writeJsonRpc({ jsonrpc: '2.0', id, method, params })) {
        pendingRpc.delete(id);
        timer = cancelTimer(timer);
        reject(new Error(`Failed to write ACP request "${method}" to stdin`));
      }
    });

  const sendNotification = (method, params) => {
    writeJsonRpc({ jsonrpc: '2.0', method, params });
  };

  const sendResponse = (id, result) => {
    writeJsonRpc({ jsonrpc: '2.0', id, result });
  };

  const sendErrorResponse = (id, code, message) => {
    writeJsonRpc({ jsonrpc: '2.0', id, error: { code, message } });
  };

  const triggerIdleStall = (elapsedMs) => {
    if (stalled || cancelled || closed) return;
    stalled = true;
    idleDurationMs = Math.max(idleTimeoutMs, Math.round(elapsedMs));
    clearIdleTimer();
    for (const ac of activePermissionAborts) {
      try {
        ac.abort();
      } catch {
        // Ignore
      }
    }
    const lastTool = translator.lastToolCallTitle;
    logStream.write(
      `[runner watchdog] ACP idle stall detected after ${idleDurationMs}ms${lastTool ? ` (last tool: ${lastTool})` : ''}; cancelling session...\n`
    );
    if (activeSessionId) {
      sendNotification('session/cancel', { sessionId: activeSessionId });
    }
    stallTermTimer = scheduleTimer(() => {
      stallTermTimer = null;
      if (closed) return;
      logStream.write(
        `[runner watchdog] ACP process still alive after cancel grace (${effectiveCancelGraceMs}ms); sending SIGTERM...\n`
      );
      safeKill('SIGTERM');
      stallKillTimer = scheduleTimer(() => {
        stallKillTimer = null;
        if (closed) return;
        logStream.write(
          `[runner watchdog] ACP process still alive after SIGTERM grace (${effectiveSigkillGraceMs}ms); sending SIGKILL...\n`
        );
        safeKill('SIGKILL');
      }, effectiveSigkillGraceMs);
    }, effectiveCancelGraceMs);
  };

  const armIdleWatchdog = () => {
    clearIdleTimer();
    if (
      idleTimeoutMs <= 0 ||
      !promptInFlight ||
      pendingPermissionCount > 0 ||
      cancelled ||
      stalled ||
      closed
    ) {
      return;
    }
    const elapsed = Math.max(0, nowFn() - lastActivityAt);
    const remaining = idleTimeoutMs - elapsed;
    if (remaining <= 0) {
      triggerIdleStall(elapsed);
      return;
    }
    idleTimer = scheduleTimer(() => {
      idleTimer = null;
      if (
        !promptInFlight ||
        pendingPermissionCount > 0 ||
        cancelled ||
        stalled ||
        closed
      ) {
        return;
      }
      const idleNow = Math.max(0, nowFn() - lastActivityAt);
      if (idleNow >= idleTimeoutMs) {
        triggerIdleStall(idleNow);
      } else {
        armIdleWatchdog();
      }
    }, remaining);
  };

  const cancelTurn = () => {
    if (cancelled) return;
    cancelled = true;
    clearIdleTimer();
    for (const ac of activePermissionAborts) {
      try {
        ac.abort();
      } catch {
        // Ignore
      }
    }
    if (activeSessionId && !stalled) {
      sendNotification('session/cancel', { sessionId: activeSessionId });
    }
    if (!cancelKillTimer && !stalled) {
      cancelKillTimer = scheduleTimer(() => {
        cancelKillTimer = null;
        safeKill('SIGTERM');
      }, 3000);
    }
  };

  if (onSpawn) {
    try {
      onSpawn(child, { cancel: cancelTurn });
    } catch {
      // Ignore callback errors
    }
  }

  const handlePermissionRpc = async (rpcId, params) => {
    pendingPermissionCount += 1;
    clearIdleTimer();
    const reqInfo = normalizePermissionRequest(params, translator.toolCalls);
    const ac = new AbortController();
    activePermissionAborts.add(ac);
    try {
      if (cancelled || stalled || !onPermissionRequest) {
        sendResponse(rpcId, { outcome: { outcome: 'cancelled' } });
        return;
      }
      const decision = await onPermissionRequest(reqInfo, { signal: ac.signal });
      if (cancelled || stalled || !decision || decision.outcome === 'cancelled' || !decision.optionId) {
        sendResponse(rpcId, { outcome: { outcome: 'cancelled' } });
      } else {
        sendResponse(rpcId, {
          outcome: {
            outcome: 'selected',
            optionId: String(decision.optionId),
          },
        });
      }
    } catch (err) {
      logStream.write(`[runner permission error] ${err?.message || err}\n`);
      sendResponse(rpcId, { outcome: { outcome: 'cancelled' } });
    } finally {
      activePermissionAborts.delete(ac);
      pendingPermissionCount = Math.max(0, pendingPermissionCount - 1);
      if (pendingPermissionCount === 0 && promptInFlight && !cancelled && !stalled && !closed) {
        lastActivityAt = nowFn();
        armIdleWatchdog();
      }
    }
  };

  const handleIncomingLine = (line) => {
    logStream.write(`[acp->client] ${line}\n`);
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    // 1. Response to a client->agent request
    if (msg.id !== undefined && msg.method === undefined) {
      const entry = pendingRpc.get(msg.id);
      if (!entry) return;
      pendingRpc.delete(msg.id);
      if (msg.error) {
        const err = new Error(
          msg.error.message || `ACP error ${msg.error.code || ''} on ${entry.method}`
        );
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 2. Agent->client JSON-RPC request (expects a response!)
    if (msg.id !== undefined && typeof msg.method === 'string') {
      if (msg.method === 'session/request_permission') {
        void handlePermissionRpc(msg.id, msg.params || {});
        return;
      }
      sendErrorResponse(msg.id, -32601, `Unsupported client method: ${msg.method}`);
      return;
    }

    // 3. Agent->client notification (no id)
    if (typeof msg.method === 'string') {
      if (msg.method === 'session/update') {
        if (!translator.suppressUpdates) {
          lastActivityAt = nowFn();
        }
        const events = translator.handleUpdate(msg.params || {});
        if (events.length > 0 && onEvents) {
          onEvents(events);
        }
      }
    }
  };

  const processClosedPromise = new Promise((resolve) => {
    const clearAllLifecycleTimers = () => {
      clearIdleTimer();
      clearStallTimers();
      cancelKillTimer = cancelTimer(cancelKillTimer);
    };

    child.on('error', (err) => {
      closed = true;
      clearAllLifecycleTimers();
      for (const ac of activePermissionAborts) {
        try {
          ac.abort();
        } catch {
          // Ignore
        }
      }
      for (const [, entry] of pendingRpc) {
        entry.reject(err);
      }
      pendingRpc.clear();
      resolve({ code: -1, signal: null, error: err.message });
    });

    child.on('close', (code, signal) => {
      closed = true;
      clearAllLifecycleTimers();
      exitCode = code ?? -1;
      exitSignal = signal || null;
      if (stdoutBuf.trim()) {
        handleIncomingLine(stdoutBuf.trim());
        stdoutBuf = '';
      }
      for (const ac of activePermissionAborts) {
        try {
          ac.abort();
        } catch {
          // Ignore
        }
      }
      for (const [, entry] of pendingRpc) {
        entry.reject(
          new Error(`ACP process exited unexpectedly (code=${code ?? -1}${signal ? `, signal=${signal}` : ''})`)
        );
      }
      pendingRpc.clear();
      resolve({ code: exitCode, signal: exitSignal, error: '' });
    });
  });

  child.stdout.on('data', (chunk) => {
    stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (line) handleIncomingLine(line);
    }
  });

  child.stderr.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    logStream.write(`[acp stderr] ${text}`);
    if (stderrBuf.length < 16 * 1024) stderrBuf += text;
  });

  let timeoutTimer = null;
  if (timeoutSeconds && Number(timeoutSeconds) > 0) {
    timeoutTimer = scheduleTimer(() => {
      timeoutTimer = null;
      timedOut = true;
      cancelTurn();
    }, Number(timeoutSeconds) * 1000);
  }

  let runError = '';
  let stopReason = '';
  let promptUsage = null;
  let numTurns = 0;
  let resolvedModel = '';
  let resolvedEffort = '';
  let discoveredConfig = null;
  const requestedEffort = cleanReasoningEffort(reasoningEffort || effort);

  try {
    // 1. Initialize ACP handshake
    const initRes = await sendRequest(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: 'handoff-runner', version: '2.0.0' },
      },
      30000
    );

    const caps = initRes?.agentCapabilities || {};
    const sessCaps = caps.sessionCapabilities || caps.session_capabilities || {};
    const extraDirs = [];
    if (addDir && path.resolve(addDir) !== path.resolve(cwd)) extraDirs.push(addDir);
    if (Array.isArray(addDirs)) {
      for (const d of addDirs) {
        if (d && path.resolve(d) !== path.resolve(cwd) && !extraDirs.includes(d)) {
          extraDirs.push(d);
        }
      }
    }
    const baseSessionParams = {
      cwd,
      mcpServers: [],
      ...(extraDirs.length > 0 && sessCaps.additionalDirectories
        ? { additionalDirectories: extraDirs }
        : {}),
    };

    // 2. Resume existing conversation or start a new session
    let sessionResult = null;
    if (effectiveResumeId) {
      if (sessCaps.resume !== undefined) {
        try {
          sessionResult = await sendRequest(
            'session/resume',
            { ...baseSessionParams, sessionId: effectiveResumeId },
            30000
          );
          if (!sessionResult?.sessionId) {
            sessionResult = { ...(sessionResult || {}), sessionId: effectiveResumeId };
          }
        } catch (err) {
          logStream.write(`[runner] session/resume failed (${err.message}); falling back...\n`);
        }
      }
      if (!sessionResult && (caps.loadSession || caps.load_session || sessCaps.load !== undefined)) {
        try {
          translator.suppressUpdates = true;
          sessionResult = await sendRequest(
            'session/load',
            { ...baseSessionParams, sessionId: effectiveResumeId },
            30000
          );
          if (!sessionResult?.sessionId) {
            sessionResult = { ...(sessionResult || {}), sessionId: effectiveResumeId };
          }
        } catch (err) {
          logStream.write(`[runner] session/load failed (${err.message}); starting fresh session...\n`);
        } finally {
          translator.suppressUpdates = false;
        }
      }
    }

    if (!sessionResult) {
      sessionResult = await sendRequest('session/new', baseSessionParams, 60000);
    }

    activeSessionId = String(sessionResult?.sessionId || effectiveResumeId || '');
    permissionMode = String(sessionResult?.modes?.currentModeId || '');
    resolvedModel = extractAcpCurrentModel(sessionResult);
    resolvedEffort = extractAcpCurrentEffort(sessionResult);

    // Passively capture live models & thought_level options from the real session response
    discoveredConfig = extractAcpDiscoveredConfig(sessionResult, { harness });
    if (discoveredConfig && typeof onDiscoveredConfig === 'function') {
      try {
        onDiscoveredConfig(discoveredConfig);
      } catch {
        // Non-fatal: passive discovery must never interrupt a live agent turn
      }
    }

    if (activeSessionId && onEvents) {
      onEvents([
        {
          type: 'conversation_id',
          conversationId: activeSessionId,
          externalSessionId: activeSessionId,
          harness,
        },
      ]);
    }

    // 3. Apply requested mode, model & reasoning effort if supported
    const modeUpdate = selectAcpModeUpdate(sessionResult, mode);
    if (modeUpdate && activeSessionId) {
      try {
        await sendRequest(
          modeUpdate.method,
          { sessionId: activeSessionId, ...modeUpdate.params },
          15000
        );
        permissionMode = String(modeUpdate.modeId || permissionMode);
      } catch (err) {
        logStream.write(`[runner] ${modeUpdate.method} skipped: ${err.message}\n`);
      }
    }

    let latestSessionConfig = sessionResult;
    const modelUpdate = selectAcpModelUpdate(sessionResult, model);
    if (modelUpdate && activeSessionId) {
      try {
        const setModelRes = await sendRequest(
          modelUpdate.method,
          { sessionId: activeSessionId, ...modelUpdate.params },
          15000
        );
        if (setModelRes && Array.isArray(setModelRes.configOptions)) {
          latestSessionConfig = { ...sessionResult, configOptions: setModelRes.configOptions };
        }
        resolvedModel = String(
          extractAcpCurrentModel(setModelRes) || modelUpdate.modelId || resolvedModel
        ).trim();
        const postModelEffort = extractAcpCurrentEffort(setModelRes);
        if (postModelEffort) resolvedEffort = postModelEffort;
      } catch (err) {
        logStream.write(`[runner] ${modelUpdate.method} skipped: ${err.message}\n`);
      }
    }

    const effortUpdate = selectAcpEffortUpdate(latestSessionConfig, requestedEffort);
    if (effortUpdate && activeSessionId) {
      try {
        const setEffortRes = await sendRequest(
          effortUpdate.method,
          { sessionId: activeSessionId, ...effortUpdate.params },
          15000
        );
        resolvedEffort = String(
          extractAcpCurrentEffort(setEffortRes) || effortUpdate.effort || resolvedEffort
        ).trim();
      } catch (err) {
        logStream.write(`[runner] ${effortUpdate.method} (effort) skipped: ${err.message}\n`);
      }
    }

    if (resolvedModel && onEvents) {
      onEvents([
        {
          type: 'model_resolved',
          model: resolvedModel,
          ...(resolvedEffort ? { effort: resolvedEffort } : {}),
          harness,
        },
      ]);
    } else if (resolvedEffort && onEvents) {
      onEvents([
        {
          type: 'effort_resolved',
          effort: resolvedEffort,
          harness,
        },
      ]);
    }

    // 4. Execute the prompt turn (blocks until agent finishes turn; permission callbacks fire concurrently)
    if (!cancelled) {
      promptInFlight = true;
      lastActivityAt = nowFn();
      armIdleWatchdog();
      let promptRes;
      try {
        promptRes = await sendRequest('session/prompt', {
          sessionId: activeSessionId,
          prompt: [{ type: 'text', text: String(prompt || '') }],
        });
      } finally {
        promptInFlight = false;
        clearIdleTimer();
      }
      stopReason = String(promptRes?.stopReason || '');
      const promptModel = sanitizeResolvedModel(
        String(
          extractAcpCurrentModel(promptRes) ||
            promptRes?._meta?.antigravity?.model ||
            promptRes?._meta?.opencode?.model ||
            promptRes?._meta?.gemini?.model ||
            promptRes?._meta?.model ||
            translator.resolvedModel ||
            ''
        )
      );
      if (promptModel && promptModel !== resolvedModel) {
        resolvedModel = promptModel;
        if (onEvents) {
          onEvents([
            {
              type: 'model_resolved',
              model: resolvedModel,
              harness,
            },
          ]);
        }
      }
      const promptEffort = cleanReasoningEffort(
        extractAcpCurrentEffort(promptRes) || translator.resolvedEffort || ''
      );
      if (promptEffort && promptEffort !== resolvedEffort) {
        resolvedEffort = promptEffort;
        if (onEvents) {
          onEvents([
            {
              type: 'effort_resolved',
              effort: resolvedEffort,
              harness,
            },
          ]);
        }
      }
      promptUsage =
        extractAcpUsage(promptRes?.usage) ||
        extractAcpUsage(promptRes?._meta?.antigravity?.turnUsage) ||
        extractAcpUsage(promptRes?._meta?.opencode?.usage) ||
        extractAcpUsage(promptRes?._meta?.gemini?.usage) ||
        extractAcpUsage(promptRes?._meta?.usage);
      numTurns = 1;
    }

    // Flush any remaining buffered thinking chunks before closing the turn
    const trailingThoughts = translator.flushThought();
    if (trailingThoughts.length > 0 && onEvents) {
      onEvents(trailingThoughts);
    }

    // 5. Best-effort session/close before shutting down the ACP subprocess
    if (activeSessionId && sessCaps.close !== undefined && !closed && !stalled && !cancelled) {
      try {
        await sendRequest('session/close', { sessionId: activeSessionId }, 3000);
      } catch {
        // Ignore close errors
      }
    }
  } catch (err) {
    if (stalled) {
      const lastTool = translator.lastToolCallTitle;
      runError = `ACP session stalled after ${formatIdleDuration(idleDurationMs)} without updates${lastTool ? ` (last tool: ${lastTool})` : ''}`;
    } else if (timedOut) {
      runError = `ACP session timed out after ${timeoutSeconds}s`;
    } else {
      runError = err?.message || String(err);
    }
    logStream.write(`[runner error] ${runError}\n`);
  } finally {
    clearIdleTimer();
    timeoutTimer = cancelTimer(timeoutTimer);
    const remainingThoughts = translator.flushThought();
    if (remainingThoughts.length > 0 && onEvents) {
      try {
        onEvents(remainingThoughts);
      } catch {
        // Ignore callback errors during shutdown
      }
    }
    if (!closed) {
      try {
        child.stdin?.end();
      } catch {
        // Ignore
      }
      const exitWait =
        !stalled && !cancelled
          ? scheduleTimer(() => {
              safeKill('SIGTERM');
            }, 2000)
          : null;
      await processClosedPromise;
      cancelTimer(exitWait);
    }
    clearStallTimers();
    cancelKillTimer = cancelTimer(cancelKillTimer);
  }

  const durationMs = Math.max(0, nowFn() - startedAt);
  const finalUsage = promptUsage || translator.usage || null;
  const response = translator.accumulatedText.trim();
  const lastToolCallTitle = translator.lastToolCallTitle || '';
  const ok =
    !cancelled &&
    !timedOut &&
    !stalled &&
    !runError &&
    stopReason !== 'error' &&
    stopReason !== 'cancelled';
  const finalError =
    runError ||
    (stalled
      ? `ACP session stalled after ${formatIdleDuration(idleDurationMs)} without updates${lastToolCallTitle ? ` (last tool: ${lastToolCallTitle})` : ''}`
      : stopReason === 'error'
        ? 'ACP turn ended with error'
        : '');

  logStream.write(
    `\n# Finished ACP session: ok=${ok} stopReason=${stopReason || 'none'} stalled=${stalled} code=${ok ? 0 : exitCode || 1} (${durationMs}ms)${activeSessionId ? ` | chat_id: ${activeSessionId}` : ''}\n`
  );
  await new Promise((resolve) => {
    if (logStream.destroyed || logStream.writableEnded) {
      resolve();
      return;
    }
    logStream.once('finish', resolve);
    logStream.once('close', resolve);
    logStream.once('error', resolve);
    logStream.end();
  });

  return {
    ok,
    code: ok ? 0 : exitCode || 1,
    signal: exitSignal,
    error: finalError,
    stderr: stderrBuf.trim(),
    harness,
    model: resolvedModel || translator.resolvedModel || '',
    reasoningEffort: resolvedEffort || translator.resolvedEffort || requestedEffort || '',
    effort: resolvedEffort || translator.resolvedEffort || requestedEffort || '',
    externalSessionId: activeSessionId,
    conversationId: activeSessionId,
    permissionMode,
    response,
    usage: finalUsage,
    numTurns,
    durationSeconds: durationMs / 1000,
    deniedActions: [],
    stopReason,
    durationMs,
    logFile,
    stalled,
    idleDurationMs,
    lastToolCallTitle,
    ...(discoveredConfig ? { discoveredConfig } : {}),
  };
}

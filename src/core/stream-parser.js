/**
 * Real-time NDJSON stream parser for `agy --output-format stream-json`,
 * `opencode run --format json`, and `gemini --output-format stream-json`.
 * Supports native envelopes as well as generic delta/tool_use/tool_result streaming schemas.
 */

export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const inputTokens =
    Number(raw.input_tokens ?? raw.inputTokens ?? raw.input ?? raw.prompt_tokens ?? 0) || 0;
  const outputTokens =
    Number(raw.output_tokens ?? raw.outputTokens ?? raw.output ?? raw.completion_tokens ?? 0) || 0;
  const thinkingTokens =
    Number(
      raw.thinking_tokens ??
        raw.thinkingTokens ??
        raw.thought_tokens ??
        raw.thoughtTokens ??
        raw.reasoning ??
        0
    ) || 0;
  const cacheReadTokens =
    Number(
      raw.cache_read_tokens ??
        raw.cacheReadTokens ??
        raw.cached_read_tokens ??
        raw.cachedReadTokens ??
        raw.cached ??
        raw.cache?.read ??
        0
    ) || 0;
  const totalTokens =
    Number(raw.total_tokens ?? raw.totalTokens ?? raw.total ?? 0) || inputTokens + outputTokens;

  if (!inputTokens && !outputTokens && !cacheReadTokens && !totalTokens) return null;
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    thinking_tokens: thinkingTokens,
    cache_read_tokens: cacheReadTokens,
    total_tokens: totalTokens,
  };
}

export function formatCompactNumber(num) {
  const n = Number(num || 0);
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(n));
}

export function formatDuration(ms) {
  const totalSec = Math.max(0, Math.round(Number(ms || 0) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}

function summarizeToolInput(toolName, input) {
  if (!input || typeof input !== 'object') return '';
  if (toolName === 'run_command' && input.CommandLine) {
    return input.toolSummary
      ? `${input.toolSummary}: \`${String(input.CommandLine).slice(0, 140)}\``
      : `\`${String(input.CommandLine).slice(0, 160)}\``;
  }
  if (
    (toolName === 'read_file' ||
      toolName === 'view_file' ||
      toolName === 'write_file' ||
      toolName === 'edit_file' ||
      toolName === 'replace_file_content') &&
    (input.Path || input.TargetFile || input.AbsolutePath)
  ) {
    return `\`${input.Path || input.TargetFile || input.AbsolutePath}\``;
  }
  if (toolName === 'search_web' && input.query) {
    return `"${String(input.query).slice(0, 120)}"`;
  }
  if (toolName === 'invoke_subagent') {
    const role = input.Role || input.TypeName || 'Sub-Agent';
    const model = input.Model ? ` (${input.Model})` : '';
    const task = input.Prompt ? ` — ${String(input.Prompt).slice(0, 220)}` : '';
    return `${role}${model}${task}`;
  }
  const keys = Object.keys(input).slice(0, 3);
  if (keys.length === 0) return '';
  return keys
    .map(
      (k) =>
        `${k}=${String(typeof input[k] === 'string' ? input[k] : JSON.stringify(input[k])).slice(0, 60)}`
    )
    .join(', ');
}

function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object') {
        if (part.type === 'text' && typeof part.text === 'string') return part.text;
        if (typeof part.content === 'string') return part.content;
      }
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function isSubagentTool(name) {
  return (
    name === 'invoke_subagent' ||
    name === 'run_workflow' ||
    name === 'browser_subagent' ||
    name === 'task'
  );
}

export class AgyStreamParser {
  constructor() {
    this.buffer = '';
    this.conversationId = '';
    this.permissionMode = '';
    this.accumulatedText = '';
    this.finalResponse = '';
    this.usage = null;
    this.numTurns = 0;
    this.durationSeconds = 0;
    this.deniedActions = [];
    this.lastError = '';
    this.subagentCalls = new Map(); // callId -> { subagentKey, role, model }
    this.emittedActiveSteps = new Set(); // deduplicate ACTIVE step_update emissions
    this.subagentCounter = 0;
  }

  pushChunk(chunk) {
    this.buffer += String(chunk || '');
    const events = [];
    let newlineIdx;
    while ((newlineIdx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, newlineIdx).trim();
      this.buffer = this.buffer.slice(newlineIdx + 1);
      if (line) {
        events.push(...this.parseLine(line));
      }
    }
    return events;
  }

  flush() {
    const line = this.buffer.trim();
    this.buffer = '';
    return line ? this.parseLine(line) : [];
  }

  parseLine(line) {
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return [];
    }
    if (!obj || typeof obj !== 'object') return [];
    return this.handleObject(obj);
  }

  _captureConversationId(candidate, out) {
    if (
      candidate &&
      typeof candidate === 'string' &&
      candidate.trim() &&
      candidate.trim() !== this.conversationId
    ) {
      this.conversationId = candidate.trim();
      out.push({
        type: 'conversation_id',
        conversationId: this.conversationId,
        externalSessionId: this.conversationId,
      });
    }
  }

  handleObject(obj) {
    const out = [];
    const evType = String(obj.event || obj.type || '').toLowerCase();

    // 1. Capture external session / conversation ID across agy, opencode (`sessionID`), and gemini (`session_id`)
    const convId =
      obj.conversation_id ||
      obj.conversationId ||
      obj.session_id ||
      obj.sessionId ||
      obj.sessionID ||
      obj.part?.sessionID ||
      obj.part?.sessionId ||
      obj.conversation?.id ||
      obj.step_update?.conversation_id ||
      obj.result?.conversation_id ||
      obj.init?.conversation_id ||
      '';
    this._captureConversationId(convId, out);

    // 1b. Handle OpenCode NDJSON envelopes (`type: "text" | "tool_use" | "step_finish" | "error"` with `part`)
    if (obj.part && typeof obj.part === 'object') {
      const part = obj.part;
      const partType = String(part.type || evType).toLowerCase();
      if (evType === 'text' || partType === 'text') {
        const txt = typeof part.text === 'string' ? part.text : '';
        if (txt) {
          this.accumulatedText += txt;
          out.push({ type: 'delta', text: txt });
        }
        return out;
      }
      if (evType === 'tool_use' || partType === 'tool') {
        const toolName = String(part.tool || part.name || 'tool').trim();
        const callId = String(part.callID || part.callId || part.id || `call-${Date.now()}`);
        const state = part.state && typeof part.state === 'object' ? part.state : {};
        const input = state.input || part.input || {};
        out.push(...this._handleToolCall({ id: callId, name: toolName, input }));
        const status = String(state.status || '').toLowerCase();
        if (status === 'completed' || status === 'error' || status === 'failed') {
          const outputText = state.error || state.output || '';
          if (outputText || this.subagentCalls.has(callId)) {
            out.push(
              ...this._handleToolResult({
                tool_use_id: callId,
                content: outputText,
                is_error: status === 'error' || status === 'failed' || Boolean(state.error),
              })
            );
          }
        }
        return out;
      }
      if (evType === 'step_finish' || partType === 'step-finish') {
        const stepUsage = normalizeUsage(part.tokens || part.usage);
        if (stepUsage) {
          if (!this.usage) {
            this.usage = stepUsage;
          } else {
            this.usage = {
              input_tokens: this.usage.input_tokens + stepUsage.input_tokens,
              output_tokens: this.usage.output_tokens + stepUsage.output_tokens,
              thinking_tokens: this.usage.thinking_tokens + stepUsage.thinking_tokens,
              cache_read_tokens: this.usage.cache_read_tokens + stepUsage.cache_read_tokens,
              total_tokens: this.usage.total_tokens + stepUsage.total_tokens,
            };
          }
        }
        this.numTurns += 1;
        return out;
      }
    }

    if (evType === 'error' && (obj.error || obj.message)) {
      const errMsg =
        typeof obj.error === 'string'
          ? obj.error
          : obj.error?.data?.message || obj.error?.message || obj.message || '';
      if (errMsg) {
        this.lastError = String(errMsg);
        if (!this.finalResponse && !this.accumulatedText) {
          this.finalResponse = `Error: ${errMsg}`;
        }
      }
      return out;
    }

    // 2. Handle `agy` native `init` envelope
    if (evType === 'init' && obj.init && typeof obj.init === 'object') {
      if (obj.init.permission_mode) {
        this.permissionMode = String(obj.init.permission_mode);
      }
      return out;
    }

    // 3. Handle `agy` native `step_update` envelope
    if (evType === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
      const step = obj.step_update;
      const stepUsage = normalizeUsage(step.usage);
      if (stepUsage && !this.usage) this.usage = stepUsage;

      const stepType = String(step.step_type || '').toLowerCase();
      const state = String(step.state || '').toUpperCase();
      const stepKey = `step-${step.step_index ?? Date.now()}`;

      if (stepType === 'tool') {
        const toolName = String(step.tool_name || step.tool_info?.name || 'tool').trim();
        const params = step.tool_info?.parameters || {};

        if (state === 'ACTIVE') {
          if (!this.emittedActiveSteps.has(stepKey)) {
            this.emittedActiveSteps.add(stepKey);
            out.push(
              ...this._handleToolCall({
                id: stepKey,
                name: toolName,
                input: params,
              })
            );
          }
          return out;
        }

        if (state === 'DONE' || state === 'ERROR') {
          const errMsg = step.tool_info?.error?.message || '';
          const outputText =
            errMsg ||
            (typeof step.tool_info?.output === 'string'
              ? step.tool_info.output
              : step.tool_info?.output
                ? JSON.stringify(step.tool_info.output)
                : '');
          if (outputText || this.subagentCalls.has(stepKey)) {
            out.push(
              ...this._handleToolResult({
                tool_use_id: stepKey,
                content: outputText,
                is_error: state === 'ERROR' || Boolean(errMsg),
              })
            );
          }
          return out;
        }
      }

      if (stepType === 'agent_response') {
        const text =
          typeof step.response === 'string'
            ? step.response
            : typeof step.text === 'string'
              ? step.text
              : typeof step.content === 'string'
                ? step.content
                : '';
        if (text) {
          this.accumulatedText += (this.accumulatedText ? '\n' : '') + text;
          out.push({ type: 'delta', text });
        }
      }

      return out;
    }

    // 4. Handle `agy` native `result` envelope (nested under `obj.result`), Gemini CLI `result` (`stats`), OR flat result object
    const resultPayload =
      evType === 'result' && obj.result && typeof obj.result === 'object' ? obj.result : obj;

    const maybeUsage = normalizeUsage(
      resultPayload.usage || resultPayload.stats?.usage || resultPayload.stats
    );
    if (maybeUsage) this.usage = maybeUsage;
    if (Number(resultPayload.num_turns || 0) > 0) this.numTurns = Number(resultPayload.num_turns);
    if (Number(resultPayload.duration_seconds || 0) > 0) {
      this.durationSeconds = Number(resultPayload.duration_seconds);
    } else if (Number(resultPayload.stats?.duration_ms || 0) > 0) {
      this.durationSeconds = Number(resultPayload.stats.duration_ms) / 1000;
    }
    if (Array.isArray(resultPayload.denied_actions) && resultPayload.denied_actions.length > 0) {
      this.deniedActions = resultPayload.denied_actions;
    }

    if (
      evType === 'result' ||
      typeof resultPayload.response === 'string' ||
      typeof resultPayload.result === 'string'
    ) {
      const resp =
        typeof resultPayload.response === 'string'
          ? resultPayload.response
          : typeof resultPayload.result === 'string'
            ? resultPayload.result
            : '';
      if (resp.trim()) {
        this.finalResponse = resp.trim();
      }
      return out;
    }

    // 5. Generic streaming text deltas
    if (
      evType === 'delta' ||
      evType === 'text_delta' ||
      evType === 'content_block_delta' ||
      evType === 'assistant_delta'
    ) {
      const deltaText =
        typeof obj.delta === 'string'
          ? obj.delta
          : typeof obj.delta?.text === 'string'
            ? obj.delta.text
            : typeof obj.text === 'string'
              ? obj.text
              : '';
      if (deltaText) {
        this.accumulatedText += deltaText;
        out.push({ type: 'delta', text: deltaText });
      }
      return out;
    }

    // 6. Direct tool call / tool use event
    if (evType === 'tool_use' || evType === 'tool_call' || evType === 'function_call') {
      out.push(...this._handleToolCall(obj));
      return out;
    }

    // 7. Direct tool result event
    if (evType === 'tool_result' || evType === 'function_response') {
      out.push(...this._handleToolResult(obj));
      return out;
    }

    // 8. Assistant/message block event
    if (evType === 'assistant' || evType === 'message') {
      const msgObj = obj.message && typeof obj.message === 'object' ? obj.message : obj;
      const role = String(msgObj.role || obj.role || '').toLowerCase();
      if (role === 'user') {
        if (Array.isArray(msgObj.content)) {
          for (const block of msgObj.content) {
            if (block && block.type === 'tool_result') {
              out.push(...this._handleToolResult(block));
            }
          }
        }
        return out;
      }

      const content = msgObj.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          if (block.type === 'text' && block.text) {
            this.accumulatedText += (this.accumulatedText ? '\n' : '') + block.text;
            out.push({ type: 'delta', text: block.text });
          } else if (block.type === 'tool_use' || block.type === 'tool_call') {
            out.push(...this._handleToolCall(block));
          }
        }
      } else if (typeof content === 'string' && content) {
        if (obj.delta === true) {
          this.accumulatedText += content;
          out.push({ type: 'delta', text: content });
        } else if (content.trim()) {
          this.accumulatedText = content;
          out.push({ type: 'delta', text: content });
        }
      }
      return out;
    }

    // 9. Explicit subagent lifecycle event
    if (evType === 'subagent' || evType === 'subagent_start' || evType === 'subagent_end') {
      const key =
        obj.subagent_id || obj.conversation_id || obj.id || `sub-${++this.subagentCounter}`;
      const status =
        evType === 'subagent_end'
          ? obj.error
            ? 'failed'
            : 'completed'
          : obj.status || 'running';
      out.push({
        type: 'subagent',
        subagentKey: String(key),
        role: obj.role || obj.name || 'Sub-Agent',
        model: obj.model || '',
        status,
        conversationId: obj.conversation_id || '',
        summary: obj.summary || obj.response || obj.prompt || '',
        usage: normalizeUsage(obj.usage),
        durationMs: Number(obj.duration_ms || 0),
      });
      return out;
    }

    return out;
  }

  _handleToolCall(block) {
    const toolName = String(block.name || block.tool || block.tool_name || 'tool').trim();
    const callId = String(
      block.id || block.tool_id || block.call_id || block.tool_use_id || `call-${Date.now()}`
    );
    const input = block.input || block.parameters || block.arguments || block.args || {};

    if (isSubagentTool(toolName)) {
      const subagentKey = callId || `sub-${++this.subagentCounter}`;
      const role =
        input.Role ||
        input.role ||
        (toolName === 'run_workflow'
          ? 'Workflow Orchestrator'
          : toolName === 'browser_subagent'
            ? 'Browser Sub-Agent'
            : input.TypeName || 'Sub-Agent');
      const model = input.Model || input.model || 'inherit';
      const prompt = String(input.Prompt || input.Description || input.Task || input.prompt || '').trim();

      this.subagentCalls.set(callId, { subagentKey, role, model });
      return [
        {
          type: 'subagent',
          subagentKey,
          role,
          model,
          status: 'running',
          prompt: prompt.slice(0, 600),
          postMessage: true,
        },
      ];
    }

    const summary = summarizeToolInput(toolName, input);
    return [
      {
        type: 'message',
        senderType: 'agent',
        senderName: toolName,
        kind: 'tool_call',
        content: summary ? `${toolName} — ${summary}` : toolName,
        metadata: { tool: toolName, call_id: callId, input },
      },
    ];
  }

  _handleToolResult(block) {
    const callId = String(block.tool_use_id || block.tool_id || block.call_id || block.id || '');
    const rawText = extractTextFromContent(block.content ?? block.output ?? block.result ?? '');
    const trimmed = String(rawText || '').trim();
    const isError = Boolean(block.is_error || block.error || block.status === 'error');

    if (callId && this.subagentCalls.has(callId)) {
      const info = this.subagentCalls.get(callId);
      let convId = '';
      try {
        const parsed = JSON.parse(trimmed);
        convId = parsed.conversationId || parsed.conversation_id || '';
      } catch {
        const m = trimmed.match(/conversationId["']?\s*[:=]\s*["']?([a-f0-9-]{8,})/i);
        if (m) convId = m[1];
      }
      return [
        {
          type: 'subagent',
          subagentKey: info.subagentKey,
          role: info.role,
          model: info.model,
          status: isError ? 'failed' : 'completed',
          conversationId: convId,
          summary: trimmed.slice(0, 1200),
          postMessage: Boolean(trimmed),
        },
      ];
    }

    if (!trimmed) return [];
    const snippet = trimmed.length > 900 ? `${trimmed.slice(0, 900)}\n… (truncated)` : trimmed;
    return [
      {
        type: 'message',
        senderType: 'agent',
        senderName: isError ? 'tool error' : 'tool',
        kind: 'tool_result',
        content: snippet,
        metadata: { call_id: callId, is_error: isError },
      },
    ];
  }

  getSummary() {
    return {
      externalSessionId: this.conversationId,
      conversationId: this.conversationId,
      permissionMode: this.permissionMode,
      response: (this.finalResponse || this.accumulatedText || '').trim(),
      usage: this.usage,
      numTurns: this.numTurns,
      durationSeconds: this.durationSeconds,
      deniedActions: this.deniedActions,
      lastError: this.lastError,
    };
  }
}

export const NdjsonStreamParser = AgyStreamParser;

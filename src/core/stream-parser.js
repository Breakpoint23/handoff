/**
 * Real-time NDJSON stream parser for `agy --output-format stream-json`.
 * Extracts conversation IDs, live assistant text deltas, tool calls & results,
 * sub-agent spawns/completions (`invoke_subagent` / `run_workflow`), denied actions,
 * and normalized token usage telemetry.
 */

export function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const inputTokens = Number(raw.input_tokens ?? raw.inputTokens ?? 0) || 0;
  const outputTokens = Number(raw.output_tokens ?? raw.outputTokens ?? 0) || 0;
  const thinkingTokens = Number(raw.thinking_tokens ?? raw.thinkingTokens ?? 0) || 0;
  const cacheReadTokens = Number(raw.cache_read_tokens ?? raw.cacheReadTokens ?? 0) || 0;
  const totalTokens =
    Number(raw.total_tokens ?? raw.totalTokens ?? 0) || inputTokens + outputTokens;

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
  if ((toolName === 'read_file' || toolName === 'write_file' || toolName === 'edit_file') && input.Path) {
    return `\`${input.Path}\``;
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
    .map((k) => `${k}=${String(typeof input[k] === 'string' ? input[k] : JSON.stringify(input[k])).slice(0, 60)}`)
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
  return name === 'invoke_subagent' || name === 'run_workflow' || name === 'task';
}

export class AgyStreamParser {
  constructor() {
    this.buffer = '';
    this.conversationId = '';
    this.accumulatedText = '';
    this.finalResponse = '';
    this.usage = null;
    this.numTurns = 0;
    this.durationSeconds = 0;
    this.deniedActions = [];
    this.subagentCalls = new Map(); // callId -> { subagentKey, role, model }
    this.subagentCounter = 0;
  }

  /**
   * Feed a raw stdout chunk and return an array of normalized Handoff events.
   */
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

  handleObject(obj) {
    const out = [];

    // 1. Capture conversation ID from any event carrying it
    const convId =
      obj.conversation_id ||
      obj.conversationId ||
      obj.session_id ||
      obj.sessionId ||
      obj.conversation?.id ||
      '';
    if (convId && typeof convId === 'string' && convId.trim() && convId.trim() !== this.conversationId) {
      this.conversationId = convId.trim();
      out.push({ type: 'conversation_id', conversationId: this.conversationId });
    }

    // 2. Capture usage / stats / denied actions whenever present
    const maybeUsage = normalizeUsage(obj.usage || obj.stats?.usage);
    if (maybeUsage) this.usage = maybeUsage;
    if (Number(obj.num_turns || 0) > 0) this.numTurns = Number(obj.num_turns);
    if (Number(obj.duration_seconds || 0) > 0) this.durationSeconds = Number(obj.duration_seconds);
    if (Array.isArray(obj.denied_actions) && obj.denied_actions.length > 0) {
      this.deniedActions = obj.denied_actions;
    }

    const evType = String(obj.type || obj.event || '').toLowerCase();

    // 3. Streaming text deltas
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

    // 4. Direct tool call / tool use event
    if (evType === 'tool_use' || evType === 'tool_call' || evType === 'function_call') {
      out.push(...this._handleToolCall(obj));
      return out;
    }

    // 5. Direct tool result event
    if (evType === 'tool_result' || evType === 'function_response') {
      out.push(...this._handleToolResult(obj));
      return out;
    }

    // 6. Assistant message event (may contain text blocks + tool_use blocks)
    if (evType === 'assistant' || evType === 'message') {
      const msgObj = obj.message && typeof obj.message === 'object' ? obj.message : obj;
      const role = String(msgObj.role || obj.role || '').toLowerCase();
      if (role === 'user' || evType === 'user') {
        // User message block may contain tool_result entries
        const content = msgObj.content;
        if (Array.isArray(content)) {
          for (const block of content) {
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
      } else if (typeof content === 'string' && content.trim()) {
        this.accumulatedText = content;
        out.push({ type: 'delta', text: content });
      }
      return out;
    }

    // 7. Explicit subagent lifecycle event (if emitted directly)
    if (evType === 'subagent' || evType === 'subagent_start' || evType === 'subagent_end') {
      const key = obj.subagent_id || obj.conversation_id || obj.id || `sub-${++this.subagentCounter}`;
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

    // 8. Final result object (either `type: "result"` or single JSON summary)
    if (evType === 'result' || typeof obj.response === 'string' || typeof obj.result === 'string') {
      const resp =
        typeof obj.response === 'string'
          ? obj.response
          : typeof obj.result === 'string'
            ? obj.result
            : '';
      if (resp.trim()) {
        this.finalResponse = resp.trim();
      }
      return out;
    }

    return out;
  }

  _handleToolCall(block) {
    const toolName = String(block.name || block.tool || block.tool_name || 'tool').trim();
    const callId = String(block.id || block.call_id || block.tool_use_id || `call-${Date.now()}`);
    const input = block.input || block.arguments || block.args || {};

    if (isSubagentTool(toolName)) {
      const subagentKey = callId || `sub-${++this.subagentCounter}`;
      const role =
        input.Role ||
        input.role ||
        (toolName === 'run_workflow' ? 'Workflow Orchestrator' : input.TypeName || 'Sub-Agent');
      const model = input.Model || input.model || 'inherit';
      const prompt = String(input.Prompt || input.Description || input.prompt || '').trim();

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
        content: summary ? `**${toolName}** — ${summary}` : `**${toolName}**`,
        metadata: { tool: toolName, call_id: callId, input },
      },
    ];
  }

  _handleToolResult(block) {
    const callId = String(block.tool_use_id || block.call_id || block.id || '');
    const rawText = extractTextFromContent(block.content ?? block.output ?? block.result ?? '');
    const trimmed = String(rawText || '').trim();
    const isError = Boolean(block.is_error || block.error);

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
        senderName: 'tool',
        kind: 'tool_result',
        content: snippet,
        metadata: { call_id: callId, is_error: isError },
      },
    ];
  }

  getSummary() {
    return {
      conversationId: this.conversationId,
      response: (this.finalResponse || this.accumulatedText || '').trim(),
      usage: this.usage,
      numTurns: this.numTurns,
      durationSeconds: this.durationSeconds,
      deniedActions: this.deniedActions,
    };
  }
}

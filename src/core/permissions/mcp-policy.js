import { HANDOFF_MCP_TOOL_OPERATIONS } from './handoff-policy.js';

const NATIVE_MCP_WRAPPER_RE = /^(?:default_api:)?call_mcp_tool$/i;
const MCP_PAREN_WRAPPER_RE = /^mcp\(([^)]+)\)$/;
const HANDOFF_MCP_NAMESPACE_RE = /^(?:mcp__)?handoff(?:__|\/)|^handoff:|^mcp\(handoff\/[^)]+\)$/i;

const QUALIFIED_HANDOFF_MCP_TOOL_PATTERNS = [
  /^(?:mcp__)?handoff__([a-z0-9_]+)$/i,
  /^(?:mcp__)?handoff\/([a-z0-9_]+)$/i,
  /^handoff:([a-z0-9_]+)$/i,
  /^mcp\(handoff\/([a-z0-9_]+)\)$/i,
];

function readOwnString(obj, keys) {
  for (const key of keys) {
    if (Object.hasOwn(obj, key) && typeof obj[key] === 'string') {
      const value = obj[key].trim();
      if (value) return value;
    }
  }
  return '';
}

/**
 * Strip provider/server namespace prefixes and `mcp(...)` wrappers from a tool name.
 */
export function stripToolNamespace(toolName = '') {
  const raw = String(toolName || '').trim().toLowerCase();
  if (!raw) return '';
  const parenMatch = MCP_PAREN_WRAPPER_RE.exec(raw);
  let normalized = parenMatch ? parenMatch[1].trim() : raw;
  if (!normalized) return '';
  if (normalized.includes('__')) {
    normalized = normalized.slice(normalized.lastIndexOf('__') + 2);
  }
  if (normalized.includes(':')) {
    normalized = normalized.slice(normalized.lastIndexOf(':') + 1);
  }
  if (normalized.includes('/')) {
    normalized = normalized.slice(normalized.lastIndexOf('/') + 1);
  }
  return normalized.trim();
}

/**
 * Return true when a raw ACP tool name belongs to an accepted Handoff MCP namespace form
 * (`handoff__*`, `mcp__handoff__*`, `handoff/*`, `mcp__handoff/*`, `handoff:*`, `mcp(handoff/*)`).
 * Deliberately excludes `mcp:handoff__*` so spoofed colon-prefixed forms hit Case C denial.
 */
export function isHandoffMcpNamespace(rawToolName = '') {
  return HANDOFF_MCP_NAMESPACE_RE.test(String(rawToolName || '').trim());
}

/**
 * Match a raw ACP tool name against exact anchored single-segment qualified native Handoff MCP
 * namespace forms BEFORE `stripToolNamespace()`.
 * Returns `{ rawToolName, toolName, operation }` or `null`.
 */
export function matchQualifiedHandoffMcpTool(rawToolName = '') {
  const raw = String(rawToolName || '').trim();
  if (!raw) return null;
  for (const pattern of QUALIFIED_HANDOFF_MCP_TOOL_PATTERNS) {
    const match = pattern.exec(raw);
    if (!match) continue;
    const toolName = match[1].toLowerCase();
    if (toolName.includes('__')) return null;
    if (!Object.hasOwn(HANDOFF_MCP_TOOL_OPERATIONS, toolName)) return null;
    return {
      rawToolName: raw,
      toolName,
      operation: HANDOFF_MCP_TOOL_OPERATIONS[toolName],
    };
  }
  return null;
}

/**
 * Extract structured MCP invocation details from a normalized ACP permission request.
 * Supports:
 * 1. Native lazy-loaded MCP wrapper (`call_mcp_tool` / `default_api:call_mcp_tool`)
 * 2. Direct qualified Handoff MCP namespace forms (`handoff__*`, `handoff/*`, `handoff:*`, `mcp(handoff/*)`)
 *
 * Returns `null` when the request is neither the native MCP wrapper nor a direct Handoff MCP namespace tool.
 */
export function extractMcpToolInvocation(reqInfo = {}) {
  const rawToolName = String(reqInfo?.toolName || reqInfo?.title || '').trim();
  if (!rawToolName) return null;

  const rawInput =
    reqInfo?.rawInput && typeof reqInfo.rawInput === 'object' && !Array.isArray(reqInfo.rawInput)
      ? reqInfo.rawInput
      : {};

  if (NATIVE_MCP_WRAPPER_RE.test(rawToolName)) {
    const serverName = readOwnString(rawInput, ['ServerName', 'serverName', 'server']).toLowerCase();
    const wrappedToolRaw = readOwnString(rawInput, ['ToolName', 'toolName', 'tool']);
    const isHandoffNamespace = serverName === 'handoff';
    const wrappedLower = wrappedToolRaw.toLowerCase();
    const matched =
      isHandoffNamespace && Object.hasOwn(HANDOFF_MCP_TOOL_OPERATIONS, wrappedLower)
        ? {
            rawToolName,
            toolName: wrappedLower,
            operation: HANDOFF_MCP_TOOL_OPERATIONS[wrappedLower],
          }
        : null;
    const candidateToolName = stripToolNamespace(wrappedToolRaw);
    const displayName =
      serverName && wrappedToolRaw
        ? `${serverName}/${wrappedToolRaw}`
        : wrappedToolRaw || rawToolName;

    return {
      source: 'call_mcp_tool',
      rawToolName,
      serverName,
      wrappedToolRaw,
      candidateToolName,
      isHandoffNamespace,
      matched,
      displayName,
    };
  }

  if (isHandoffMcpNamespace(rawToolName)) {
    return {
      source: 'direct',
      rawToolName,
      serverName: 'handoff',
      wrappedToolRaw: '',
      candidateToolName: stripToolNamespace(rawToolName),
      isHandoffNamespace: true,
      matched: matchQualifiedHandoffMcpTool(rawToolName),
      displayName: rawToolName,
    };
  }

  return null;
}

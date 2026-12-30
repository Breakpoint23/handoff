/**
 * Zero-dependency Centralized Handoff QA Stdio MCP Server (FEAT-083).
 *
 * Implements the MCP 2025-03-26 through 2025-11-25 stdio transport specification:
 * - UTF-8 single-line newline-delimited JSON-RPC 2.0 on stdout (zero embedded literal newlines)
 * - Strictly stderr-only diagnostics
 * - ToolAnnotations (`openWorldHint: false`) emitted as UX metadata while host-enforced
 *   origin pinning, realpath confinement, and session budgets provide actual enforcement.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { buildHandoffQaMcpServerConfig } from '../acp-session.js';
import { isFeatureEnabled } from '../hardening.js';
import { discoverQaBrowser } from './browser-setup.js';
import { loadQaManifest, resolveConfinedPath } from './manifest.js';
import {
  MAX_QA_OUTPUT_BYTES,
  parsePinnedBaseUrl,
  resolvePinnedPath,
  redactAndBoundText,
  runHttpProbe,
  runHttpFuzz,
} from './plugins/http-fuzzer.js';
import { runSseProbe } from './plugins/sse-breaker.js';
import { runMcpProbe } from './plugins/mcp-probe.js';
import { createQaBrowserBridge } from './plugins/browser-bridge.js';

const SUPPORTED_QA_MCP_PROTOCOL_VERSIONS = Object.freeze([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);

const DEFAULT_QA_MCP_PROTOCOL_VERSION = '2025-06-18';

export const DEFAULT_QA_SESSION_LIMITS = Object.freeze({
  maxHttpProbes: 60,
  maxBrowserActions: 25,
  maxScreenshots: 6,
  maxSseProbes: 15,
  maxMcpProbes: 15,
});

const QA_TOOL_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
});

export const QA_MCP_TOOLS = Object.freeze([
  Object.freeze({
    name: 'qa_sandbox_logs',
    description:
      'Read bounded, redacted stdout/stderr tail logs from the ephemeral QA sandbox and optionally check its loopback readiness endpoint.',
    annotations: QA_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        checkReadiness: {
          type: 'boolean',
          description: 'When true (default), probe the sandbox readiness path if a loopback base URL is active.',
        },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'qa_http_probe',
    description:
      'Send a single origin-pinned HTTP request (relative path only, redirect=manual) to the ephemeral QA sandbox.',
    annotations: QA_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Relative route path starting with "/" (e.g. "/api/health").' },
        method: {
          type: 'string',
          enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
          description: 'HTTP method (default: GET).',
        },
        headers: { type: 'object', description: 'Optional request headers (Host is always stripped).' },
        body: { description: 'Optional request body string or JSON value.' },
        timeoutMs: { type: 'number', description: 'Request timeout in ms (200-30000, default 10000).' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'qa_http_fuzz',
    description:
      'Run bounded HTTP fuzzing (OpenAPI discovery, malformed JSON, wrong Content-Type, foreign Origin CSRF, invalid auth, oversized payload) against the pinned QA sandbox.',
    annotations: QA_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional list of relative route paths starting with "/".',
        },
        maxRequests: {
          type: 'number',
          description: 'Maximum fuzz requests for this invocation (1-30, default 12).',
        },
        timeoutMs: { type: 'number', description: 'Per-request timeout in ms (200-30000).' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'qa_sse_probe',
    description:
      'Probe a pinned loopback SSE endpoint for text/event-stream framing, mid-stream abort, and reconnect resilience.',
    annotations: QA_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Relative SSE endpoint path starting with "/".' },
        headers: { type: 'object', description: 'Optional request headers (Host is stripped).' },
        timeoutMs: { type: 'number', description: 'Stream read timeout in ms (200-15000, default 4000).' },
        maxEvents: { type: 'number', description: 'Number of SSE events before mid-stream abort (1-20, default 3).' },
        testReconnect: { type: 'boolean', description: 'Test immediate reconnect after mid-stream abort (default true).' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'qa_mcp_probe',
    description:
      'Probe a .handoff/qa.json-declared stdio MCP server for initialize, tools/list, malformed JSON-RPC resilience, and zero stdout pollution.',
    annotations: QA_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        targetName: {
          type: 'string',
          description: 'Optional declared target name from .handoff/qa.json mcpServers[] (or "runtime").',
        },
        timeoutMs: { type: 'number', description: 'Per-step timeout in ms (250-15000, default 5000).' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'qa_browser_navigate',
    description:
      'Navigate the origin-pinned headless Chromium context to a relative path on the QA sandbox and return passive console/CSP/HTTP error telemetry.',
    annotations: QA_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      required: ['path'],
      properties: {
        path: { type: 'string', description: 'Relative path starting with "/".' },
        waitUntil: {
          type: 'string',
          enum: ['domcontentloaded', 'load', 'networkidle', 'commit'],
          description: 'Navigation wait condition (default: domcontentloaded).',
        },
        viewport: {
          type: 'string',
          enum: ['desktop', 'tablet', 'mobile'],
          description: 'Optional viewport preset.',
        },
        colorScheme: {
          type: 'string',
          enum: ['light', 'dark'],
          description: 'Optional color scheme emulation.',
        },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'qa_browser_snapshot',
    description:
      'Capture a compact, redacted ARIA accessibility snapshot of the current page (or selector) plus passive console/CSP/HTTP error telemetry.',
    annotations: QA_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'Optional CSS/ARIA selector (default: "body").' },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'qa_browser_action',
    description:
      'Execute an allowlisted UI interaction (click, fill, type, press, select, check, hover, viewport/theme switch) in the origin-pinned browser session.',
    annotations: QA_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      required: ['type'],
      properties: {
        type: {
          type: 'string',
          enum: [
            'click',
            'fill',
            'type',
            'press',
            'select',
            'check',
            'uncheck',
            'hover',
            'focus',
            'wait_for_selector',
            'set_viewport',
            'set_color_scheme',
            'reload',
            'back',
          ],
          description: 'Allowlisted browser interaction type.',
        },
        selector: { type: 'string', description: 'Target CSS/ARIA selector when required by action type.' },
        value: { type: 'string', description: 'Input value for fill/type/select/viewport/colorScheme.' },
        key: { type: 'string', description: 'Keyboard key for press action.' },
        viewport: { type: 'string', enum: ['desktop', 'tablet', 'mobile'] },
        colorScheme: { type: 'string', enum: ['light', 'dark'] },
      },
      additionalProperties: false,
    },
  }),
  Object.freeze({
    name: 'qa_browser_screenshot',
    description:
      'Save a bounded desktop/tablet/mobile light/dark PNG screenshot strictly inside HANDOFF_QA_TEMP_DIR.',
    annotations: QA_TOOL_ANNOTATIONS,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Optional filename stem (no slashes or traversal).' },
        viewport: {
          type: 'string',
          enum: ['desktop', 'tablet', 'mobile'],
          description: 'Viewport preset (default: desktop).',
        },
        colorScheme: {
          type: 'string',
          enum: ['light', 'dark'],
          description: 'Color scheme preset (default: light).',
        },
        fullPage: { type: 'boolean', description: 'Capture full scrollable page (default: false).' },
      },
      additionalProperties: false,
    },
  }),
]);

const QA_TOOLS_BY_NAME = new Map(QA_MCP_TOOLS.map((t) => [t.name, t]));

function serializeJsonRpcLine(obj) {
  return `${JSON.stringify(obj)}\n`;
}

function buildTextToolResult(data, isError = false) {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  return {
    content: [{ type: 'text', text }],
    isError: Boolean(isError),
  };
}

function createBudgetTracker(customLimits = {}) {
  const caps = {
    http: Math.max(1, Math.floor(Number(customLimits?.maxHttpProbes) || DEFAULT_QA_SESSION_LIMITS.maxHttpProbes)),
    browserAction: Math.max(
      1,
      Math.floor(Number(customLimits?.maxBrowserActions) || DEFAULT_QA_SESSION_LIMITS.maxBrowserActions)
    ),
    screenshot: Math.max(
      1,
      Math.floor(Number(customLimits?.maxScreenshots) || DEFAULT_QA_SESSION_LIMITS.maxScreenshots)
    ),
    sse: Math.max(1, Math.floor(Number(customLimits?.maxSseProbes) || DEFAULT_QA_SESSION_LIMITS.maxSseProbes)),
    mcp: Math.max(1, Math.floor(Number(customLimits?.maxMcpProbes) || DEFAULT_QA_SESSION_LIMITS.maxMcpProbes)),
  };
  const used = { http: 0, browserAction: 0, screenshot: 0, sse: 0, mcp: 0 };

  return {
    consume(kind) {
      if (!Object.hasOwn(caps, kind)) {
        throw new Error(`Unknown QA budget bucket "${kind}".`);
      }
      if (used[kind] >= caps[kind]) {
        const err = new Error(
          `QA session budget exceeded for "${kind}" (${used[kind]}/${caps[kind]}).`
        );
        err.code = 'QA_BUDGET_EXCEEDED';
        throw err;
      }
      used[kind] += 1;
      return caps[kind] - used[kind];
    },
    remaining(kind) {
      if (!Object.hasOwn(caps, kind)) return 0;
      return Math.max(0, caps[kind] - used[kind]);
    },
    snapshot() {
      return {
        used: { ...used },
        caps: { ...caps },
      };
    },
  };
}

function readConfinedTail(tempDir, logFile, fsImpl) {
  if (!tempDir || !logFile) {
    return { ok: false, exists: false, text: '', truncated: false, error: 'HANDOFF_QA_TEMP_DIR or HANDOFF_QA_LOG_FILE is not set.' };
  }
  let realTempDir;
  try {
    realTempDir = fsImpl.realpathSync(path.resolve(tempDir));
  } catch (err) {
    return { ok: false, exists: false, text: '', truncated: false, error: `Cannot resolve HANDOFF_QA_TEMP_DIR: ${err.message}` };
  }

  const resolvedCandidate = path.isAbsolute(logFile)
    ? path.resolve(logFile)
    : path.resolve(realTempDir, logFile);
  const rel = path.relative(realTempDir, resolvedCandidate);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return {
      ok: false,
      exists: false,
      text: '',
      truncated: false,
      error: 'HANDOFF_QA_LOG_FILE must reside inside HANDOFF_QA_TEMP_DIR.',
    };
  }

  const confined = resolveConfinedPath(realTempDir, rel, {
    mustExist: false,
    allowDirectory: false,
    allowFile: true,
    label: 'HANDOFF_QA_LOG_FILE',
    fsImpl,
  });
  if (!confined.ok) {
    return { ok: false, exists: false, text: '', truncated: false, error: confined.error };
  }
  if (!confined.exists) {
    return { ok: true, exists: false, text: '', truncated: false, error: '' };
  }

  const maxReadBytes = MAX_QA_OUTPUT_BYTES * 4;
  let rawTail = '';
  let fileTruncated = false;
  try {
    const stat = fsImpl.statSync(confined.resolvedPath);
    if (stat.size <= maxReadBytes) {
      rawTail = fsImpl.readFileSync(confined.resolvedPath, 'utf8');
    } else {
      fileTruncated = true;
      const fd = fsImpl.openSync(confined.resolvedPath, 'r');
      try {
        const buf = Buffer.allocUnsafe(maxReadBytes);
        const bytesRead = fsImpl.readSync(fd, buf, 0, maxReadBytes, stat.size - maxReadBytes);
        rawTail = buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        fsImpl.closeSync(fd);
      }
    }
  } catch (err) {
    return { ok: false, exists: true, text: '', truncated: false, error: `Failed to read sandbox log: ${err.message}` };
  }

  const bounded = redactAndBoundText(rawTail, MAX_QA_OUTPUT_BYTES);
  return {
    ok: true,
    exists: true,
    text: bounded.text,
    truncated: fileTruncated || bounded.truncated,
    error: '',
  };
}

/**
 * Create the centralized zero-dependency Handoff QA stdio MCP server (`handoff-qa`).
 */
export function createHandoffQaMcpServer({
  env = process.env,
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  fetchFn = globalThis.fetch,
  spawnFn = spawn,
  killFn = process.kill,
  loadPlaywrightFn = null,
  discoverBrowserFn = discoverQaBrowser,
  fsImpl = fs,
  limits = {},
  debug = false,
} = {}) {
  const runtimeEnv = env && typeof env === 'object' ? { ...env } : {};
  const baseUrl = String(runtimeEnv.HANDOFF_QA_BASE_URL || '').trim();
  const tempDir = String(runtimeEnv.HANDOFF_QA_TEMP_DIR || '').trim();
  const logFile = String(runtimeEnv.HANDOFF_QA_LOG_FILE || '').trim();
  const repoRoot = String(runtimeEnv.HANDOFF_QA_REPO_ROOT || '').trim();
  const readinessPathEnv = String(runtimeEnv.HANDOFF_QA_READINESS_PATH || '').trim();

  // Fail closed immediately if HANDOFF_QA_BASE_URL is configured to a non-loopback/invalid origin
  if (baseUrl) {
    parsePinnedBaseUrl(baseUrl);
  }

  const budget = createBudgetTracker(limits);
  const browserBridge = createQaBrowserBridge({
    baseUrl,
    tempDir,
    env: runtimeEnv,
    loadPlaywrightFn,
    discoverBrowserFn,
    fsImpl,
    budget,
  });

  let closed = false;
  let started = false;
  let readBuf = '';
  const inFlight = new Set();

  const logStderr = (msg) => {
    if (!debug) return;
    try {
      stderr?.write?.(`[handoff-qa-mcp] ${msg}\n`);
    } catch {
      // Ignore stderr write errors
    }
  };

  const writeResponse = (obj) => {
    if (closed || !stdout || stdout.destroyed || stdout.writableEnded) return false;
    try {
      stdout.write(serializeJsonRpcLine(obj), 'utf8');
      return true;
    } catch {
      return false;
    }
  };

  const runSandboxLogs = async (args) => {
    const tail = readConfinedTail(tempDir, logFile, fsImpl);
    if (!tail.ok) {
      throw new Error(tail.error);
    }

    let readiness = { checked: false, ok: false, path: '', status: 0, error: '' };
    if (args.checkReadiness !== false && baseUrl) {
      let readinessPath = readinessPathEnv;
      if (!readinessPath && repoRoot) {
        const loaded = loadQaManifest(repoRoot, { checkFilesExist: false, fsImpl });
        if (loaded.ok && loaded.manifest?.readiness?.path) {
          readinessPath = loaded.manifest.readiness.path;
        }
      }
      readinessPath = readinessPath || '/healthz';

      try {
        const resolved = resolvePinnedPath(baseUrl, readinessPath);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3_000);
        if (timer.unref) timer.unref();
        try {
          const res = await fetchFn(resolved.url, {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
          });
          await res.body?.cancel?.().catch(() => {});
          readiness = {
            checked: true,
            ok: res.status >= 200 && res.status < 400,
            path: readinessPath,
            status: res.status,
            error: '',
          };
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        readiness = {
          checked: true,
          ok: false,
          path: readinessPath,
          status: 0,
          error: redactAndBoundText(err?.message || String(err), 256).text,
        };
      }
    }

    return {
      ok: true,
      logExists: tail.exists,
      logs: tail.text,
      truncated: tail.truncated,
      readiness,
      budget: budget.snapshot(),
    };
  };

  const executeTool = async (name, rawArgs) => {
    const args = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? rawArgs : {};

    switch (name) {
      case 'qa_sandbox_logs':
        return runSandboxLogs(args);

      case 'qa_http_probe':
        return runHttpProbe({
          baseUrl,
          path: args.path,
          method: args.method || 'GET',
          headers: args.headers,
          body: args.body,
          timeoutMs: args.timeoutMs,
          budget,
          fetchFn,
        });

      case 'qa_http_fuzz':
        return runHttpFuzz({
          baseUrl,
          repoRoot,
          paths: args.paths,
          maxRequests: args.maxRequests,
          timeoutMs: args.timeoutMs,
          budget,
          fetchFn,
          fsImpl,
        });

      case 'qa_sse_probe':
        return runSseProbe({
          baseUrl,
          path: args.path,
          headers: args.headers,
          timeoutMs: args.timeoutMs,
          maxEvents: args.maxEvents,
          testReconnect: args.testReconnect,
          budget,
          fetchFn,
        });

      case 'qa_mcp_probe':
        return runMcpProbe({
          repoRoot,
          targetName: args.targetName,
          timeoutMs: args.timeoutMs,
          budget,
          spawnFn,
          killFn,
          fsImpl,
          hostEnv: runtimeEnv,
        });

      case 'qa_browser_navigate':
        return browserBridge.navigate({
          path: args.path,
          waitUntil: args.waitUntil,
          viewport: args.viewport,
          colorScheme: args.colorScheme,
        });

      case 'qa_browser_snapshot':
        return browserBridge.snapshot({
          selector: args.selector,
        });

      case 'qa_browser_action':
        return browserBridge.action({
          type: args.type,
          selector: args.selector,
          value: args.value,
          key: args.key,
          viewport: args.viewport,
          colorScheme: args.colorScheme,
        });

      case 'qa_browser_screenshot':
        return browserBridge.screenshot({
          name: args.name,
          viewport: args.viewport,
          colorScheme: args.colorScheme,
          fullPage: args.fullPage,
        });

      default:
        throw new Error(`Unknown Handoff QA MCP tool "${name}".`);
    }
  };

  const handleMessage = async (msg) => {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32600, message: 'Invalid Request' },
      };
    }

    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
    const id = hasId ? msg.id : undefined;

    if (typeof msg.method !== 'string' || !msg.method.trim()) {
      if (!hasId) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Invalid Request: missing method' },
      };
    }

    if (!hasId) {
      logStderr(`notification: ${msg.method}`);
      return null;
    }

    const method = msg.method.trim();
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

    if (method === 'initialize') {
      const requestedVersion = String(params.protocolVersion || '').trim();
      const protocolVersion = SUPPORTED_QA_MCP_PROTOCOL_VERSIONS.includes(requestedVersion)
        ? requestedVersion
        : DEFAULT_QA_MCP_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: 'handoff-qa',
            version: '2.0.0',
          },
        },
      };
    }

    if (method === 'ping') {
      return {
        jsonrpc: '2.0',
        id,
        result: {},
      };
    }

    if (method === 'tools/list') {
      const tools = QA_MCP_TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        annotations: t.annotations,
      }));
      return {
        jsonrpc: '2.0',
        id,
        result: { tools },
      };
    }

    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name.trim() : '';
      if (!toolName || !QA_TOOLS_BY_NAME.has(toolName)) {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: toolName ? `Unknown tool: ${toolName}` : 'Invalid params: missing tool name',
          },
        };
      }

      try {
        const data = await executeTool(toolName, params.arguments);
        return {
          jsonrpc: '2.0',
          id,
          result: buildTextToolResult(data, false),
        };
      } catch (err) {
        const message = redactAndBoundText(err?.message || String(err), 1024).text;
        logStderr(`tool ${toolName} error: ${message}`);
        return {
          jsonrpc: '2.0',
          id,
          result: buildTextToolResult(message, true),
        };
      }
    }

    return {
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Method not found: ${method}`,
      },
    };
  };

  const processLine = (rawLine) => {
    const line = String(rawLine || '').replace(/\r$/, '');
    if (!line.trim()) return;

    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeResponse({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    const p = Promise.resolve()
      .then(() => handleMessage(parsed))
      .then((response) => {
        if (response !== null && response !== undefined) {
          writeResponse(response);
        }
      })
      .catch((err) => {
        logStderr(`unhandled error: ${err?.message || err}`);
        if (parsed && typeof parsed === 'object' && Object.hasOwn(parsed, 'id') && parsed.id !== undefined) {
          writeResponse({
            jsonrpc: '2.0',
            id: parsed.id,
            error: { code: -32603, message: 'Internal error' },
          });
        }
      })
      .finally(() => {
        inFlight.delete(p);
      });
    inFlight.add(p);
  };

  const onStdinData = (chunk) => {
    readBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let nl;
    while ((nl = readBuf.indexOf('\n')) !== -1) {
      const line = readBuf.slice(0, nl);
      readBuf = readBuf.slice(nl + 1);
      processLine(line);
    }
  };

  let closingPromise = null;
  const close = () => {
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      stdin?.removeListener?.('data', onStdinData);
      stdin?.removeListener?.('end', onStdinEnd);
      stdin?.removeListener?.('close', onStdinClose);
      if (inFlight.size > 0) {
        await Promise.allSettled([...inFlight]);
      }
      closed = true;
      await browserBridge.close();
    })();
    return closingPromise;
  };

  const onStdinEnd = () => {
    if (readBuf.trim()) {
      const trailing = readBuf;
      readBuf = '';
      processLine(trailing);
    }
    void close();
  };

  const onStdinClose = () => {
    void close();
  };

  const start = () => {
    if (started || closed) return;
    started = true;
    stdout?.on?.('error', () => {});
    stdin?.on?.('data', onStdinData);
    stdin?.once?.('end', onStdinEnd);
    stdin?.once?.('close', onStdinClose);
    if (typeof stdin?.resume === 'function') {
      stdin.resume();
    }
    logStderr('started stdio transport');
  };

  return {
    handleMessage,
    start,
    close,
    getBudget: () => budget.snapshot(),
  };
}

/**
 * Build the least-privilege ACP `handoff-qa` stdio MCP server config for an authorized QA stage.
 * Returns `null` when `qaPlugins` is disabled (hardened profile / server kill-switch),
 * the stage is not an authorized QA context (`stage-qa` or `qaMode === 'bug-hunt'`),
 * or no live ephemeral QA sandbox endpoint/tempDir is present.
 */
export function buildQaMcpServerForStage({
  stageKey = '',
  stageMeta = null,
  liveCfg = null,
  serverFeatures = null,
  cwd = '',
  env = process.env,
  execPath = process.execPath,
  qaMcpScriptPath = '',
} = {}) {
  const normalizedStageKey = String(stageKey || '').trim().toLowerCase();
  const qaMode = String(stageMeta?.qaMode || '').trim().toLowerCase();
  const qaSandbox =
    stageMeta?.qaSandbox && typeof stageMeta.qaSandbox === 'object' ? stageMeta.qaSandbox : null;
  const qaBaseUrl = String(qaSandbox?.baseUrl || qaSandbox?.url || '').trim();
  const isMcpOnlyQaSandbox =
    String(qaSandbox?.adapter || '').trim().toLowerCase() === 'mcp-stdio' &&
    Boolean(String(qaSandbox?.tempDir || '').trim());
  const qaContextAuthorized = normalizedStageKey === 'stage-qa' || qaMode === 'bug-hunt';
  const qaPluginsEnabled =
    serverFeatures?.qaPlugins !== false && isFeatureEnabled(liveCfg, 'qaPlugins', env);

  if (!qaPluginsEnabled || !qaContextAuthorized || (!qaBaseUrl && !isMcpOnlyQaSandbox)) {
    return null;
  }

  const qaEnv = {
    ...(qaBaseUrl ? { HANDOFF_QA_BASE_URL: qaBaseUrl } : {}),
    ...(qaSandbox?.tempDir ? { HANDOFF_QA_TEMP_DIR: String(qaSandbox.tempDir) } : {}),
    ...(qaSandbox?.logFile ? { HANDOFF_QA_LOG_FILE: String(qaSandbox.logFile) } : {}),
    HANDOFF_QA_REPO_ROOT: String(qaSandbox?.repoRoot || cwd || ''),
    ...(qaSandbox?.readinessPath || qaSandbox?.manifest?.readiness?.path
      ? {
          HANDOFF_QA_READINESS_PATH: String(
            qaSandbox.readinessPath || qaSandbox.manifest.readiness.path
          ),
        }
      : {}),
    ...(env?.HANDOFF_QA_BROWSER_WS_ENDPOINT
      ? { HANDOFF_QA_BROWSER_WS_ENDPOINT: String(env.HANDOFF_QA_BROWSER_WS_ENDPOINT) }
      : {}),
    ...(env?.HANDOFF_QA_BROWSER_DIR
      ? { HANDOFF_QA_BROWSER_DIR: String(env.HANDOFF_QA_BROWSER_DIR) }
      : {}),
    ...(env?.HANDOFF_QA_CHROMIUM_PATH
      ? { HANDOFF_QA_CHROMIUM_PATH: String(env.HANDOFF_QA_CHROMIUM_PATH) }
      : {}),
    ...(env?.PLAYWRIGHT_BROWSERS_PATH
      ? { PLAYWRIGHT_BROWSERS_PATH: String(env.PLAYWRIGHT_BROWSERS_PATH) }
      : {}),
  };

  return buildHandoffQaMcpServerConfig({
    execPath,
    ...(qaMcpScriptPath ? { mcpScriptPath: qaMcpScriptPath } : {}),
    env: qaEnv,
  });
}

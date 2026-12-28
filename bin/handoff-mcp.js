#!/usr/bin/env node
/**
 * Handoff v2 Native Stdio MCP Server Entrypoint (FEAT-049).
 *
 * Strictly reserves stdout for UTF-8 newline-delimited JSON-RPC 2.0 frames.
 * All diagnostics and fatal errors go strictly to stderr.
 */

import { loadConfig } from '../src/core/config.js';
import { HandoffApiClient } from '../src/core/api-client.js';
import { createHandoffMcpServer } from '../src/core/mcp-server.js';

function main() {
  const cfg = loadConfig();
  const serverUrl = String(process.env.HANDOFF_SERVER_URL || cfg.serverUrl || '').trim();
  const runnerToken = String(process.env.HANDOFF_RUNNER_TOKEN ?? cfg.runnerToken ?? '').trim();

  const api = new HandoffApiClient({
    serverUrl,
    runnerToken,
  });

  const debug =
    process.env.HANDOFF_MCP_DEBUG === '1' ||
    String(process.env.HANDOFF_MCP_DEBUG || '').toLowerCase() === 'true';

  const server = createHandoffMcpServer({
    api,
    env: process.env,
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    debug,
  });

  const shutdown = () => {
    void server.close();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  server.start();
}

try {
  main();
} catch (err) {
  process.stderr.write(`[handoff-mcp] Fatal startup error: ${err?.message || err}\n`);
  process.exitCode = 1;
}

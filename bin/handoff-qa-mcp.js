#!/usr/bin/env node
/**
 * Handoff v2 Centralized QA Stdio MCP Server Entrypoint (FEAT-083).
 *
 * Strictly reserves stdout for UTF-8 newline-delimited JSON-RPC 2.0 frames.
 * All diagnostics and fatal errors go strictly to stderr.
 */

import { createHandoffQaMcpServer } from '../src/core/qa/mcp-server.js';

function main() {
  const debug =
    process.env.HANDOFF_QA_MCP_DEBUG === '1' ||
    String(process.env.HANDOFF_QA_MCP_DEBUG || '').toLowerCase() === 'true';

  const server = createHandoffQaMcpServer({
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
  process.stderr.write(`[handoff-qa-mcp] Fatal startup error: ${err?.message || err}\n`);
  process.exitCode = 1;
}

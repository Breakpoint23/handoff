import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { NdjsonStreamParser } from '../stream-parser.js';

/**
 * Spawn an NDJSON streaming CLI process (`agy`, `opencode`, `gemini`, etc.),
 * parse live events, log stdout/stderr to disk, and return a normalized summary.
 */
export function spawnStreamingAgent({
  harness = 'agy',
  command = 'agy',
  args = [],
  cwd,
  env = {},
  logFile,
  timeoutSeconds = 0,
  onSpawn,
  onEvents,
  spawnProcess = spawn,
  parserFactory = () => new NdjsonStreamParser(),
}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const stream = fs.createWriteStream(logFile, { flags: 'a' });
    stream.write(
      `# Handoff v2 Runner Session (harness=${harness})\n# Time: ${new Date(startedAt).toISOString()}\n# CWD: ${cwd}\n# Command: ${command}\n\n`
    );

    const parser = parserFactory();
    const child = spawnProcess(command, args, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let timedOut = false;
    let settled = false;
    let timeoutTimer = null;

    const cancel = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore
      }
    };

    if (timeoutSeconds && Number(timeoutSeconds) > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        cancel();
      }, Number(timeoutSeconds) * 1000);
      if (timeoutTimer.unref) timeoutTimer.unref();
    }

    if (onSpawn) {
      try {
        onSpawn(child, { cancel });
      } catch {
        // Ignore callback errors
      }
    }

    child.stdout?.on('data', (chunk) => {
      stream.write(chunk);
      const events = parser.pushChunk(chunk.toString('utf8'));
      if (events.length > 0 && onEvents) {
        onEvents(events);
      }
    });

    let stderrBuf = '';
    child.stderr?.on('data', (chunk) => {
      stream.write(chunk);
      if (stderrBuf.length < 16 * 1024) stderrBuf += chunk.toString('utf8');
    });

    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      resolve(payload);
    };

    child.on('error', (err) => {
      stream.write(`\n[runner error] ${err.message}\n`);
      stream.end();
      const summary = parser.getSummary();
      finish({
        ok: false,
        code: -1,
        error: err.message,
        stderr: stderrBuf.trim(),
        harness,
        ...summary,
        durationMs: Date.now() - startedAt,
        logFile,
      });
    });

    child.on('close', (code, signal) => {
      const tailEvents = parser.flush();
      if (tailEvents.length > 0 && onEvents) {
        onEvents(tailEvents);
      }
      const durationMs = Date.now() - startedAt;
      const summary = parser.getSummary();
      stream.write(
        `\n# Exit code: ${code ?? -1}${signal ? ` (signal: ${signal})` : ''} (${durationMs}ms)${summary.externalSessionId ? ` | session_id: ${summary.externalSessionId}` : ''}\n`
      );
      stream.end();
      finish({
        ok: code === 0 && !signal && !timedOut,
        code: code ?? -1,
        signal: signal || null,
        error: timedOut
          ? `Session timed out after ${timeoutSeconds}s`
          : code !== 0 && summary.lastError
            ? summary.lastError
            : '',
        stderr: stderrBuf.trim(),
        harness,
        ...summary,
        durationMs,
        logFile,
      });
    });
  });
}

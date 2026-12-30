import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_SANDBOX_TTL_MS,
  MAX_SANDBOX_TTL_MS,
  bootQaSandbox,
} from '../src/core/qa/sandbox.js';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function isPidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (err) {
    return err?.code === 'EPERM';
  }
  // On Linux containers/sandboxes without a zombie-reaping PID 1, a terminated
  // process can linger in state 'Z' (zombie) where kill(pid, 0) still succeeds.
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen !== -1) {
        const procState = stat.slice(rparen + 2).trim()[0];
        if (procState === 'Z' || procState === 'X') return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

async function waitUntilDead(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise((r) => setTimeout(r, 40));
  }
  return !isPidAlive(pid);
}

test('FEAT-082: bootQaSandbox boots node-http fixture on 127.0.0.1:<port>, strips host secrets, kills process group + grandchild, and cleans tempDir', async () => {
  assert.equal(DEFAULT_SANDBOX_TTL_MS, 180_000);
  assert.equal(MAX_SANDBOX_TTL_MS, 300_000);

  const repoDir = makeTempDir('handoff-qa-sbx-node-');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });

  // Fixture server spawns a child sleep process in the same process group and exposes /healthz + /env
  fs.writeFileSync(
    path.join(repoDir, 'src', 'server.js'),
    `
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const port = Number(process.env.PORT || 0);
const host = process.env.HOST || '127.0.0.1';
const dataDir = process.env.FIXTURE_DATA_DIR || '';

// Spawn a grandchild process in the same process group to prove -pid group teardown
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], {
  stdio: 'ignore',
});
if (dataDir && grandchild.pid) {
  fs.writeFileSync(path.join(dataDir, 'grandchild.pid'), String(grandchild.pid), 'utf8');
}

const server = http.createServer((req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (req.url === '/env') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      host,
      port,
      home: process.env.HOME || '',
      dataDir,
      customFlag: process.env.CUSTOM_QA_FLAG || '',
      leakedOpenAi: process.env.OPENAI_API_KEY || null,
      leakedRunnerToken: process.env.HANDOFF_RUNNER_TOKEN || null,
      leakedDbUrl: process.env.DATABASE_URL || null,
      leakedAws: process.env.AWS_SECRET_ACCESS_KEY || null,
      grandchildPid: grandchild.pid || 0,
    }));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

server.listen(port, host, () => {
  console.log('FIXTURE_READY port=' + port);
});
`,
    'utf8'
  );

  let sandbox = null;
  let tempDir = '';
  let childPid = 0;
  let grandchildPid = 0;

  try {
    sandbox = await bootQaSandbox({
      repoRoot: repoDir,
      manifest: {
        schemaVersion: 1,
        runtime: { adapter: 'node-http', entry: 'src/server.js' },
        readiness: { method: 'GET', path: '/healthz', expectedStatus: [200] },
        tempDataEnvVar: 'FIXTURE_DATA_DIR',
        env: { CUSTOM_QA_FLAG: 'enabled-1' },
      },
      ttlMs: 999_999, // Verify clamping to MAX_SANDBOX_TTL_MS
      hostEnv: {
        PATH: process.env.PATH,
        OPENAI_API_KEY: 'sk-super-secret',
        HANDOFF_RUNNER_TOKEN: 'tok-super-secret',
        DATABASE_URL: 'postgres://secret',
        AWS_SECRET_ACCESS_KEY: 'aws-super-secret',
      },
    });

    assert.equal(sandbox.host, '127.0.0.1');
    assert.ok(sandbox.port > 0);
    assert.equal(sandbox.ttlMs, MAX_SANDBOX_TTL_MS);
    tempDir = sandbox.tempDir;
    childPid = sandbox.pid;
    assert.ok(fs.existsSync(tempDir));
    assert.ok(fs.existsSync(sandbox.logFile));
    assert.match(sandbox.getLogs(), /FIXTURE_READY/);

    const envRes = await fetch(`${sandbox.url}/env`);
    assert.equal(envRes.status, 200);
    const body = await envRes.json();
    assert.equal(body.host, '127.0.0.1');
    assert.equal(body.port, sandbox.port);
    assert.equal(body.home, tempDir);
    assert.equal(body.dataDir, tempDir);
    assert.equal(body.customFlag, 'enabled-1');
    assert.equal(body.leakedOpenAi, null);
    assert.equal(body.leakedRunnerToken, null);
    assert.equal(body.leakedDbUrl, null);
    assert.equal(body.leakedAws, null);
    grandchildPid = body.grandchildPid;
    assert.ok(grandchildPid > 0);
    assert.equal(isPidAlive(grandchildPid), true);

    const tearRes = await sandbox.teardown();
    assert.equal(tearRes.reason, 'normal');
    assert.equal(fs.existsSync(tempDir), false, 'Temp dir must be removed on teardown');
    assert.equal(await waitUntilDead(childPid), true, 'Server process must be dead after teardown');
    assert.equal(
      await waitUntilDead(grandchildPid),
      true,
      'Grandchild process in process group must be killed on teardown'
    );

    // Idempotent second teardown
    const tearRes2 = await sandbox.teardown();
    assert.equal(tearRes2.reason, 'normal');
  } finally {
    if (sandbox) await sandbox.teardown().catch(() => {});
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('FEAT-082: bootQaSandbox fails fast on early process crash and removes tempDir', async () => {
  const repoDir = makeTempDir('handoff-qa-sbx-crash-');
  const customTmpRoot = makeTempDir('handoff-qa-tmproot-crash-');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'src', 'crash.js'),
    `
console.error('FATAL_BOOT_BOOM');
process.exit(42);
`,
    'utf8'
  );

  try {
    const start = Date.now();
    await assert.rejects(
      () =>
        bootQaSandbox({
          repoRoot: repoDir,
          manifest: {
            schemaVersion: 1,
            runtime: { adapter: 'node-http', entry: 'src/crash.js' },
            readiness: { method: 'GET', path: '/healthz', timeoutMs: 10_000 },
          },
          tmpRoot: customTmpRoot,
        }),
      (err) => {
        assert.match(err.message, /exited early \(code=42/i);
        assert.match(err.message, /FATAL_BOOT_BOOM/);
        return true;
      }
    );
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 4000, `Expected fast crash detection, took ${elapsed}ms`);

    // Ensure no leaked handoff-qa-* temp dirs remain
    const remaining = fs.readdirSync(customTmpRoot);
    assert.deepEqual(remaining, []);
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(customTmpRoot, { recursive: true, force: true });
  }
});

test('FEAT-082: bootQaSandbox enforces hard TTL timeout with SIGTERM -> SIGKILL escalation and cleans tempDir', async () => {
  const repoDir = makeTempDir('handoff-qa-sbx-ttl-');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'src', 'stubborn.js'),
    `
import http from 'node:http';
// Ignore SIGTERM so teardown MUST escalate to SIGKILL
process.on('SIGTERM', () => {
  console.log('IGNORED_SIGTERM');
});
const server = http.createServer((req, res) => {
  res.writeHead(200);
  res.end('alive');
});
server.listen(Number(process.env.PORT), '127.0.0.1');
`,
    'utf8'
  );

  let sandbox = null;
  try {
    let timeoutNotified = null;
    const timeoutDone = new Promise((resolve) => {
      timeoutNotified = resolve;
    });

    sandbox = await bootQaSandbox({
      repoRoot: repoDir,
      manifest: {
        schemaVersion: 1,
        runtime: { adapter: 'node-http', entry: 'src/stubborn.js' },
        readiness: { method: 'GET', path: '/healthz' },
      },
      ttlMs: 1000,
      graceMs: 150,
      onTimeout: (result) => timeoutNotified(result),
    });

    const pid = sandbox.pid;
    const tempDir = sandbox.tempDir;
    assert.equal(isPidAlive(pid), true);
    assert.equal(fs.existsSync(tempDir), true);

    const timeoutResult = await timeoutDone;
    assert.equal(timeoutResult.reason, 'timeout');
    assert.equal(timeoutResult.timedOut, true);
    assert.equal(sandbox.getState().timedOut, true);
    assert.equal(await waitUntilDead(pid), true, 'Stubborn process must be SIGKILLed on TTL expiry');
    assert.equal(fs.existsSync(tempDir), false, 'Temp dir must be removed on TTL expiry');
  } finally {
    if (sandbox) await sandbox.teardown().catch(() => {});
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('FEAT-082: bootQaSandbox caps in-memory ring buffer and sandbox.log file sizes', async () => {
  const repoDir = makeTempDir('handoff-qa-sbx-logs-');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'src', 'noisy.js'),
    `
import http from 'node:http';
const chunk = 'A'.repeat(1024) + '\\n';
for (let i = 0; i < 40; i++) {
  process.stdout.write(chunk);
}
process.stdout.write('TAIL_MARKER\\n');
const server = http.createServer((req, res) => {
  res.writeHead(200);
  res.end('ok');
});
server.listen(Number(process.env.PORT), '127.0.0.1');
`,
    'utf8'
  );

  let sandbox = null;
  try {
    sandbox = await bootQaSandbox({
      repoRoot: repoDir,
      manifest: {
        schemaVersion: 1,
        runtime: { adapter: 'node-http', entry: 'src/noisy.js' },
        readiness: { method: 'GET', path: '/healthz' },
      },
      maxRingBufferBytes: 2048,
      maxLogFileBytes: 4096,
    });

    const ringText = sandbox.getLogs();
    assert.ok(Buffer.byteLength(ringText, 'utf8') <= 2048);
    assert.match(ringText, /TAIL_MARKER/);

    const fileStat = fs.statSync(sandbox.logFile);
    assert.ok(fileStat.size <= 4096 + 128, `Expected bounded log file, got ${fileStat.size} bytes`);
    const fileText = fs.readFileSync(sandbox.logFile, 'utf8');
    assert.match(fileText, /truncated at byte limit/i);
  } finally {
    if (sandbox) await sandbox.teardown().catch(() => {});
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('FEAT-082: static-dir sandbox serves loopback assets and blocks symlink escapes, and mcp-stdio sandbox runs cleanly', async () => {
  const base = makeTempDir('handoff-qa-sbx-static-');
  const repoDir = path.join(base, 'repo');
  const outsideFile = path.join(base, 'outside.txt');
  fs.mkdirSync(path.join(repoDir, 'public'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'public', 'index.html'), '<h1>QA Static</h1>', 'utf8');
  fs.writeFileSync(outsideFile, 'SECRET_OUTSIDE', 'utf8');
  fs.symlinkSync(outsideFile, path.join(repoDir, 'public', 'escape.txt'));

  fs.writeFileSync(
    path.join(repoDir, 'bin', 'mcp-fixture.js'),
    `
// Emit startup protocol frame on stdout and diagnostic log on stderr immediately on boot
process.stderr.write('MCP_STDERR_BOOT_LOG\\n');
process.stdout.write('{"jsonrpc":"2.0","method":"notifications/ready"}\\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  if (d.includes('ping')) process.stdout.write('pong\\n');
});
`,
    'utf8'
  );

  let staticSbx = null;
  let mcpSbx = null;

  try {
    // 1. static-dir sandbox
    staticSbx = await bootQaSandbox({
      repoRoot: repoDir,
      manifest: {
        schemaVersion: 1,
        runtime: { adapter: 'static-dir', dir: 'public' },
        readiness: { method: 'GET', path: '/' },
      },
    });
    const idxRes = await fetch(`${staticSbx.url}/`);
    assert.equal(idxRes.status, 200);
    assert.match(await idxRes.text(), /QA Static/);

    const postRes = await fetch(`${staticSbx.url}/`, { method: 'POST' });
    assert.equal(postRes.status, 405);

    const escRes = await fetch(`${staticSbx.url}/escape.txt`);
    assert.equal(escRes.status, 403);

    const staticTemp = staticSbx.tempDir;
    await staticSbx.teardown();
    assert.equal(fs.existsSync(staticTemp), false);

    // 2. mcp-stdio sandbox (stdout must remain non-flowing for JSON-RPC consumer; stderr captured in logs)
    mcpSbx = await bootQaSandbox({
      repoRoot: repoDir,
      manifest: {
        schemaVersion: 1,
        runtime: { adapter: 'mcp-stdio', entry: 'bin/mcp-fixture.js' },
      },
    });
    assert.equal(mcpSbx.adapter, 'mcp-stdio');
    assert.ok(mcpSbx.pid > 0);
    assert.equal(
      mcpSbx.child.stdout.readableFlowing,
      null,
      'mcp-stdio stdout must not be switched to flowing mode before caller attaches'
    );
    assert.match(mcpSbx.getLogs(), /MCP_STDERR_BOOT_LOG/);
    assert.doesNotMatch(mcpSbx.getLogs(), /notifications\/ready/);

    const received = await new Promise((resolve, reject) => {
      let buf = '';
      const t = setTimeout(() => reject(new Error(`mcp timeout (got=${JSON.stringify(buf)})`)), 2000);
      mcpSbx.child.stdout.on('data', (chunk) => {
        buf += String(chunk);
        if (buf.includes('notifications/ready') && buf.includes('pong')) {
          clearTimeout(t);
          resolve(buf);
        }
      });
      mcpSbx.child.stdin.write('ping\n');
    });
    assert.match(received, /notifications\/ready/);
    assert.match(received, /pong/);

    const mcpTemp = mcpSbx.tempDir;
    const mcpPid = mcpSbx.pid;
    await mcpSbx.teardown();
    assert.equal(fs.existsSync(mcpTemp), false);
    assert.equal(await waitUntilDead(mcpPid), true);
  } finally {
    if (staticSbx) await staticSbx.teardown().catch(() => {});
    if (mcpSbx) await mcpSbx.teardown().catch(() => {});
    fs.rmSync(base, { recursive: true, force: true });
  }
});

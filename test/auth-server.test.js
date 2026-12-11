import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  hashPassword,
  verifyPassword,
  generateSessionSecret,
  signSessionToken,
  verifySessionToken,
  createLoginRateLimiter,
} from '../src/core/auth.js';
import { createAppServer } from '../src/server.js';
import { saveWatcherState } from '../src/core/watcher.js';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-auth-test-'));
}

test('Auth scrypt hashing, session token signing/tamper check, and login rate limiting', () => {
  assert.throws(() => hashPassword('short'), /at least 8/);
  const hash = hashPassword('super-secret-pass-123');
  assert.match(hash, /^scrypt\$/);
  assert.equal(verifyPassword('super-secret-pass-123', hash), true);
  assert.equal(verifyPassword('wrong-password', hash), false);

  const secret = generateSessionSecret();
  const token = signSessionToken(secret, { username: 'dev' });
  const payload = verifySessionToken(token, secret);
  assert.equal(payload.u, 'dev');
  assert.equal(verifySessionToken(token + 'x', secret), null);
  assert.equal(verifySessionToken(token, generateSessionSecret()), null);

  const expired = signSessionToken(secret, { username: 'dev', ttlMs: -1000 });
  assert.equal(verifySessionToken(expired, secret), null);

  const limiter = createLoginRateLimiter({ maxAttempts: 2, windowMs: 60_000 });
  assert.equal(limiter.check('1.2.3.4').allowed, true);
  limiter.recordFailure('1.2.3.4');
  assert.equal(limiter.check('1.2.3.4').allowed, true);
  limiter.recordFailure('1.2.3.4');
  assert.equal(limiter.check('1.2.3.4').allowed, false);
  limiter.reset('1.2.3.4');
  assert.equal(limiter.check('1.2.3.4').allowed, true);
});

test('VPS server auth flow, watcher status/log endpoints, and log traversal protection', async () => {
  const rootDir = makeTempDir();
  const dataDir = path.join(rootDir, 'data');
  const statePath = path.join(rootDir, 'watcher-state.json');
  const pidPath = path.join(rootDir, 'watcher.pid');
  const logsDir = path.join(rootDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.writeFileSync(path.join(logsDir, 'watcher.log'), '[watcher] Started OK\n');
  saveWatcherState(statePath, {
    processed: {
      'dsp-test-1': {
        itemId: 'FEAT-001',
        project: 'inventoryassistant',
        action: 'plan',
        status: 'completed',
        durationMs: 12000,
        usage: { total_tokens: 25000, cache_read_tokens: 80000 },
        finishedAt: new Date().toISOString(),
      },
    },
    itemChats: {},
    active: {},
  });

  const passwordHash = hashPassword('vps-strong-pass-99');
  const sessionSecret = generateSessionSecret();
  const server = createAppServer({
    dataDir,
    defaultBranch: 'main',
    autoCommit: true,
    auth: { username: 'admin', passwordHash, sessionSecret },
    watcherStatePath: statePath,
    watcherPidPath: pidPath,
    watcherLogsDir: logsDir,
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. Health reports authEnabled=true, authenticated=false
    const health1 = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health1.mode, 'local');
    assert.equal(health1.authEnabled, true);
    assert.equal(health1.authenticated, false);

    // 2. Protected routes reject unauthenticated requests
    const unauthBoot = await fetch(`${baseUrl}/api/bootstrap`);
    assert.equal(unauthBoot.status, 401);
    assert.equal((await unauthBoot.json()).code, 'AUTH_REQUIRED');

    // 3. Wrong password returns 401
    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'wrong-password' }),
    });
    assert.equal(badLogin.status, 401);

    // 4. Correct password sets HttpOnly session cookie
    const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'vps-strong-pass-99' }),
    });
    assert.equal(goodLogin.status, 200);
    const setCookie = goodLogin.headers.get('set-cookie') || '';
    assert.match(setCookie, /handoff_session=/);
    assert.match(setCookie, /HttpOnly/i);
    const cookiePair = setCookie.split(';')[0];

    // 5. Authenticated bootstrap + watcher status + watcher log succeed
    const bootRes = await fetch(`${baseUrl}/api/bootstrap`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(bootRes.status, 200);
    const bootData = await bootRes.json();
    assert.equal(bootData.config.authEnabled, true);

    const watcherRes = await fetch(`${baseUrl}/api/watcher/status`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(watcherRes.status, 200);
    const { watcher } = await watcherRes.json();
    assert.equal(watcher.totals.totalTokens, 25000);

    const logRes = await fetch(`${baseUrl}/api/watcher/logs/watcher`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(logRes.status, 200);
    const { log } = await logRes.json();
    assert.match(log.content, /Started OK/);

    // 6. Path traversal & invalid log IDs are rejected (never 200)
    const badLog1 = await fetch(`${baseUrl}/api/watcher/logs/..%2F..%2Fetc%2Fpasswd`, {
      headers: { Cookie: cookiePair },
    });
    assert.ok(badLog1.status === 400 || badLog1.status === 404);
    const badLog2 = await fetch(`${baseUrl}/api/watcher/logs/..bad..`, {
      headers: { Cookie: cookiePair },
    });
    assert.equal(badLog2.status, 400);

    // 7. Logout clears cookie
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookiePair },
    });
    assert.equal(logoutRes.status, 200);
    assert.match(logoutRes.headers.get('set-cookie') || '', /Max-Age=0/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

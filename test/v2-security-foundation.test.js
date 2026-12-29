import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { hashPassword, createStepUpRateLimiter } from '../src/core/auth.js';
import {
  base32Encode,
  base32Decode,
  generateTotpSecret,
  generateTotp,
  verifyTotp,
  buildOtpAuthUri,
  generateRecoveryCodes,
  hashRecoveryCode,
  verifyRecoveryCode,
  consumeRecoveryCode,
  encryptTotpSecret,
  decryptTotpSecret,
} from '../src/core/totp.js';
import { generateQrMatrix, renderQrSvg } from '../src/core/qr-svg.js';
import { createTerminalTicketStore } from '../src/core/terminal-tickets.js';
import {
  normalizeOrigin,
  validateWebSocketOrigin,
  checkTerminalReadiness,
  normalizeStepUpGraceMinutes,
  buildCspHeader,
  buildSecurityHeaders,
} from '../src/core/security.js';
import {
  renderSecurityStatusSummaryHtml,
  renderRecoveryCodesHtml,
} from '../public/js/modules/security-settings.js';
import { MemoryDbStore, startTestServer } from './helpers/memory-db-store.js';

function sendRawUpgrade(port, pathAndQuery, headers = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: '127.0.0.1', port }, () => {
      const headerLines = [
        `GET ${pathAndQuery} HTTP/1.1`,
        `Host: 127.0.0.1:${port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version: 13',
      ];
      for (const [k, v] of Object.entries(headers)) {
        if (v !== undefined && v !== null) {
          headerLines.push(`${k}: ${v}`);
        }
      }
      socket.write(`${headerLines.join('\r\n')}\r\n\r\n`);
    });

    const chunks = [];
    socket.on('data', (chunk) => chunks.push(chunk));
    socket.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const [headPart = '', bodyPart = ''] = raw.split('\r\n\r\n');
      const statusLine = headPart.split('\r\n')[0] || '';
      const statusMatch = statusLine.match(/^HTTP\/\d\.\d\s+(\d{3})/);
      resolve({
        status: statusMatch ? Number(statusMatch[1]) : 0,
        statusLine,
        raw,
        body: bodyPart,
      });
    });
    socket.on('error', reject);
  });
}

test('TOTP matches official RFC 6238 Appendix B test vectors for SHA1, SHA256, and SHA512', () => {
  const seedSha1 = Buffer.from('12345678901234567890', 'ascii');
  const seedSha256 = Buffer.from('12345678901234567890123456789012', 'ascii');
  const seedSha512 = Buffer.from(
    '1234567890123456789012345678901234567890123456789012345678901234',
    'ascii'
  );

  const vectors = [
    { timeSec: 59, sha1: '94287082', sha256: '46119246', sha512: '90693936' },
    { timeSec: 1111111109, sha1: '07081804', sha256: '68084774', sha512: '25091201' },
    { timeSec: 1111111111, sha1: '14050471', sha256: '67062674', sha512: '99943326' },
    { timeSec: 1234567890, sha1: '89005924', sha256: '91819424', sha512: '93441116' },
    { timeSec: 2000000000, sha1: '69279037', sha256: '90698825', sha512: '38618901' },
    { timeSec: 20000000000, sha1: '65353130', sha256: '77737706', sha512: '47863826' },
  ];

  for (const v of vectors) {
    const timestampMs = v.timeSec * 1000;
    assert.equal(
      generateTotp(seedSha1, { timestampMs, digits: 8, period: 30, algorithm: 'sha1' }),
      v.sha1,
      `SHA1 vector at T=${v.timeSec}`
    );
    assert.equal(
      generateTotp(seedSha256, { timestampMs, digits: 8, period: 30, algorithm: 'sha256' }),
      v.sha256,
      `SHA256 vector at T=${v.timeSec}`
    );
    assert.equal(
      generateTotp(seedSha512, { timestampMs, digits: 8, period: 30, algorithm: 'sha512' }),
      v.sha512,
      `SHA512 vector at T=${v.timeSec}`
    );
  }
});

test('TOTP Base32, clock skew window, replay prevention, recovery codes, encryption, and pure-JS QR SVG work accurately', () => {
  // Base32 round-trip
  const sample = Buffer.from('Handoff-2FA-Test-Key');
  const encoded = base32Encode(sample);
  assert.deepEqual(base32Decode(encoded), sample);
  assert.deepEqual(base32Decode(`${encoded.slice(0, 4)}-${encoded.slice(4).toLowerCase()}===`), sample);
  assert.throws(() => base32Decode('INVALID!CHAR'), /Invalid Base32/);

  // Clock skew ±1 step accepted, ±2 steps rejected
  const secret = generateTotpSecret(20);
  const baseMs = 1_700_000_010_000; // mid-step
  const codePrev = generateTotp(secret, { timestampMs: baseMs - 30_000 });
  const codeNow = generateTotp(secret, { timestampMs: baseMs });
  const codeNext = generateTotp(secret, { timestampMs: baseMs + 30_000 });
  const codeTooOld = generateTotp(secret, { timestampMs: baseMs - 60_000 });
  const codeTooNew = generateTotp(secret, { timestampMs: baseMs + 60_000 });

  const prevCheck = verifyTotp(secret, codePrev, { timestampMs: baseMs, window: 1 });
  assert.equal(prevCheck.valid, true);
  assert.equal(prevCheck.delta, -1);

  const nowCheck = verifyTotp(secret, codeNow, { timestampMs: baseMs, window: 1 });
  assert.equal(nowCheck.valid, true);
  assert.equal(nowCheck.delta, 0);

  const nextCheck = verifyTotp(secret, codeNext, { timestampMs: baseMs, window: 1 });
  assert.equal(nextCheck.valid, true);
  assert.equal(nextCheck.delta, 1);

  assert.equal(verifyTotp(secret, codeTooOld, { timestampMs: baseMs, window: 1 }).valid, false);
  assert.equal(verifyTotp(secret, codeTooNew, { timestampMs: baseMs, window: 1 }).valid, false);

  // Replay prevention: rejecting same step and older steps
  const replaySame = verifyTotp(secret, codeNow, {
    timestampMs: baseMs,
    window: 1,
    lastUsedStep: nowCheck.step,
  });
  assert.equal(replaySame.valid, false);
  assert.equal(replaySame.replayed, true);

  const replayOlder = verifyTotp(secret, codePrev, {
    timestampMs: baseMs,
    window: 1,
    lastUsedStep: nowCheck.step,
  });
  assert.equal(replayOlder.valid, false);
  assert.equal(replayOlder.replayed, true);

  const newerOk = verifyTotp(secret, codeNext, {
    timestampMs: baseMs,
    window: 1,
    lastUsedStep: nowCheck.step,
  });
  assert.equal(newerOk.valid, true);
  assert.equal(newerOk.step, nowCheck.step + 1);

  // otpauth URI (with RFC 3986 %20 space encoding) + pure-JS QR SVG
  const spacedUri = buildOtpAuthUri({ secret, accountName: 'admin', issuer: 'Handoff App' });
  assert.ok(spacedUri.includes('issuer=Handoff%20App'));

  const uri = buildOtpAuthUri({ secret, accountName: 'admin', issuer: 'Handoff' });
  assert.match(uri, /^otpauth:\/\/totp\/Handoff:admin\?secret=[A-Z2-7]+&issuer=Handoff/);
  const matrix = generateQrMatrix(uri);
  assert.ok(matrix.version >= 1 && matrix.version <= 10);
  assert.equal(matrix.size, matrix.version * 4 + 17);
  // Check top-left, top-right, bottom-left 7x7 finder outer corners are dark (1)
  assert.equal(matrix.modules[0][0], 1);
  assert.equal(matrix.modules[0][matrix.size - 1], 1);
  assert.equal(matrix.modules[matrix.size - 1][0], 1);
  // Check dark module at (4*version + 9, 8)
  assert.equal(matrix.modules[4 * matrix.version + 9][8], 1);

  // Verify Version 7 alignment patterns including (6, 22) and (22, 6) overlapping timing strip
  assert.equal(matrix.version, 7);
  for (const [ar, ac] of [
    [6, 22],
    [22, 6],
    [22, 22],
    [22, 38],
    [38, 22],
    [38, 38],
  ]) {
    for (let dr = -2; dr <= 2; dr++) {
      for (let dc = -2; dc <= 2; dc++) {
        const dist = Math.max(Math.abs(dr), Math.abs(dc));
        const expected = dist === 0 || dist === 2 ? 1 : 0;
        assert.equal(
          matrix.modules[ar + dr][ac + dc],
          expected,
          `V7 alignment pattern (${ar},${ac}) offset (${dr},${dc})`
        );
      }
    }
  }

  const svg = renderQrSvg(uri, { size: 220, margin: 4 });
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svg.includes('<path d="M'));
  assert.ok(!svg.includes('<script'));

  // Recovery codes: scrypt-hashed, case/hyphen-insensitive, single-use
  const codes = generateRecoveryCodes(10);
  assert.equal(codes.length, 10);
  assert.match(codes[0], /^[A-Z2-7]{5}-[A-Z2-7]{5}$/);
  const hashes = codes.map((c) => hashRecoveryCode(c));
  assert.ok(hashes[0].startsWith('scrypt-rc1$'));
  assert.equal(verifyRecoveryCode(codes[0].toLowerCase().replace('-', ''), hashes[0]), true);
  assert.equal(verifyRecoveryCode('WRONG-CODE1', hashes[0]), false);

  const firstUse = consumeRecoveryCode(codes[3].toLowerCase(), hashes);
  assert.equal(firstUse.valid, true);
  assert.equal(firstUse.remainingHashes.length, 9);
  const secondUse = consumeRecoveryCode(codes[3], firstUse.remainingHashes);
  assert.equal(secondUse.valid, false);
  assert.equal(secondUse.remainingHashes.length, 9);

  // AES-256-GCM encryption/decryption & tamper detection
  const sessionSecret = 's'.repeat(64);
  const enc = encryptTotpSecret(secret, sessionSecret);
  assert.equal(enc.v, 1);
  assert.equal(enc.alg, 'aes-256-gcm');
  assert.notEqual(enc.ct, secret);
  assert.equal(decryptTotpSecret(enc, sessionSecret), secret);
  assert.throws(() => decryptTotpSecret(enc, 'w'.repeat(64)));
  const tampered = { ...enc, ct: enc.ct.slice(0, -2) + 'AA' };
  assert.throws(() => decryptTotpSecret(tampered, sessionSecret));
});

test('Terminal ticket store enforces 30s TTL, single-use consumption, runner scoping, and origin binding', () => {
  let now = 1_700_000_000_000;
  const store = createTerminalTicketStore({ ttlMs: 30_000, nowFn: () => now });

  // 1. Issue & single-use consume
  const t1 = store.issue({
    username: 'admin',
    runnerId: 'vps-prod-1',
    origin: 'https://handoff.example.com',
  });
  assert.equal(t1.expiresInSeconds, 30);
  assert.equal(store.size(), 1);

  const ok = store.consume(t1.ticket, {
    runnerId: 'vps-prod-1',
    origin: 'https://handoff.example.com',
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.ticket.runnerId, 'vps-prod-1');
  assert.equal(store.size(), 0);

  // Second use must fail
  const replay = store.consume(t1.ticket, {
    runnerId: 'vps-prod-1',
    origin: 'https://handoff.example.com',
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.reason, 'invalid');

  // 2. Runner scope mismatch rejects AND invalidates ticket
  const t2 = store.issue({ username: 'admin', runnerId: 'vps-a', origin: 'https://handoff.example.com' });
  const wrongRunner = store.consume(t2.ticket, {
    runnerId: 'vps-b',
    origin: 'https://handoff.example.com',
  });
  assert.equal(wrongRunner.ok, false);
  assert.equal(wrongRunner.reason, 'runner_mismatch');
  assert.equal(
    store.consume(t2.ticket, { runnerId: 'vps-a', origin: 'https://handoff.example.com' }).ok,
    false
  );

  // 3. Origin mismatch & missing origin on origin-bound ticket reject (fail-closed)
  const t3 = store.issue({ username: 'admin', runnerId: 'vps-a', origin: 'https://handoff.example.com' });
  const wrongOrigin = store.consume(t3.ticket, {
    runnerId: 'vps-a',
    origin: 'https://evil.example.com',
  });
  assert.equal(wrongOrigin.ok, false);
  assert.equal(wrongOrigin.reason, 'origin_mismatch');

  const t3b = store.issue({ username: 'admin', runnerId: 'vps-a', origin: 'https://handoff.example.com' });
  const missingOrigin = store.consume(t3b.ticket, { runnerId: 'vps-a' });
  assert.equal(missingOrigin.ok, false);
  assert.equal(missingOrigin.reason, 'origin_mismatch');

  // 4. TTL expiration after 30s
  const t4 = store.issue({ username: 'admin', runnerId: 'vps-a' });
  now += 30_001;
  const expired = store.consume(t4.ticket, { runnerId: 'vps-a' });
  assert.equal(expired.ok, false);
  assert.ok(expired.reason === 'expired' || expired.reason === 'invalid');
});

test('CSWSH Origin validation, fail-closed terminal readiness, and strict CSP/security headers work accurately', () => {
  assert.equal(normalizeOrigin('https://Handoff.Example.COM'), 'https://handoff.example.com');
  assert.equal(normalizeOrigin('null'), null);
  assert.equal(normalizeOrigin('*'), null);
  assert.equal(normalizeOrigin('https://handoff.example.com/path'), null);
  assert.equal(normalizeOrigin('javascript:alert(1)'), null);

  const httpsReq = {
    headers: {
      host: 'handoff.example.com',
      'x-forwarded-proto': 'https',
      origin: 'https://handoff.example.com',
    },
    socket: { encrypted: false, remoteAddress: '127.0.0.1' },
  };
  assert.equal(validateWebSocketOrigin(httpsReq).ok, true);

  // Untrusted peer IP spoofing X-Forwarded-Proto/Host MUST be rejected (H1)
  const untrustedSpoofReq = {
    headers: {
      host: 'handoff.example.com',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'trusted.example.com',
      origin: 'https://trusted.example.com',
    },
    socket: { encrypted: false, remoteAddress: '203.0.113.42' },
  };
  assert.equal(validateWebSocketOrigin(untrustedSpoofReq).ok, false);
  assert.equal(
    checkTerminalReadiness(untrustedSpoofReq, {}, { authEnabled: true }, { nodeEnv: 'production' }).code,
    'TERMINAL_HTTPS_REQUIRED'
  );

  // Private Docker/Coolify bridge peer works when trustProxy = 'private'
  const privateProxyReq = {
    headers: {
      host: 'handoff.example.com',
      'x-forwarded-proto': 'https',
      origin: 'https://handoff.example.com',
    },
    socket: { encrypted: false, remoteAddress: '172.18.0.2' },
  };
  assert.equal(validateWebSocketOrigin(privateProxyReq, { trustProxy: 'loopback' }).ok, false);
  assert.equal(validateWebSocketOrigin(privateProxyReq, { trustProxy: 'private' }).ok, true);

  // Traefik / Coolify sends X-Forwarded-Proto: wss on TLS WebSocket Upgrade requests
  const traefikWssReq = {
    headers: {
      host: 'handoff.example.com',
      'x-forwarded-proto': 'wss',
      origin: 'https://handoff.example.com',
    },
    socket: { encrypted: false, remoteAddress: '::ffff:172.17.0.2' },
  };
  assert.equal(validateWebSocketOrigin(traefikWssReq, { trustProxy: 'private' }).ok, true);
  assert.equal(
    checkTerminalReadiness(
      traefikWssReq,
      { trustProxy: 'private' },
      { authEnabled: true },
      { nodeEnv: 'production' }
    ).ready,
    true
  );
  // Plain ws proxy header must still be rejected in production
  const plainWsReq = {
    headers: {
      host: 'handoff.example.com',
      'x-forwarded-proto': 'ws',
      origin: 'http://handoff.example.com',
    },
    socket: { encrypted: false, remoteAddress: '127.0.0.1' },
  };
  assert.equal(
    checkTerminalReadiness(plainWsReq, {}, { authEnabled: true }, { nodeEnv: 'production' }).code,
    'TERMINAL_HTTPS_REQUIRED'
  );

  // Reject missing, null, scheme downgrade, subdomain spoof, wrong port
  assert.equal(
    validateWebSocketOrigin({ headers: { host: 'handoff.example.com' } }).reason,
    'missing_origin'
  );
  assert.equal(
    validateWebSocketOrigin({ headers: { host: 'handoff.example.com', origin: 'null' } }).reason,
    'null_origin'
  );
  assert.equal(
    validateWebSocketOrigin({
      headers: {
        host: 'handoff.example.com',
        'x-forwarded-proto': 'https',
        origin: 'http://handoff.example.com',
      },
      socket: { remoteAddress: '127.0.0.1' },
    }).reason,
    'origin_mismatch'
  );
  assert.equal(
    validateWebSocketOrigin({
      headers: {
        host: 'handoff.example.com',
        'x-forwarded-proto': 'https',
        origin: 'https://evil.handoff.example.com',
      },
      socket: { remoteAddress: '127.0.0.1' },
    }).reason,
    'origin_mismatch'
  );
  assert.equal(
    validateWebSocketOrigin({
      headers: { host: '127.0.0.1:3456', origin: 'http://127.0.0.1:9999' },
    }).reason,
    'origin_mismatch'
  );

  // Explicit allowedOrigins
  assert.equal(
    validateWebSocketOrigin(
      { headers: { host: 'internal:3456', origin: 'https://app.example.com' } },
      { allowedOrigins: ['https://app.example.com'] }
    ).ok,
    true
  );

  // Fail-closed readiness checks
  const noAuth = checkTerminalReadiness(
    httpsReq,
    {},
    { authEnabled: false },
    { nodeEnv: 'development' }
  );
  assert.equal(noAuth.ready, false);
  assert.equal(noAuth.code, 'TERMINAL_AUTH_REQUIRED');

  const prodHttp = checkTerminalReadiness(
    { headers: { host: 'handoff.example.com' }, socket: { encrypted: false } },
    {},
    { authEnabled: true },
    { nodeEnv: 'production' }
  );
  assert.equal(prodHttp.ready, false);
  assert.equal(prodHttp.code, 'TERMINAL_HTTPS_REQUIRED');

  const prodHttps = checkTerminalReadiness(
    httpsReq,
    {},
    { authEnabled: true },
    { nodeEnv: 'production', totpEnabled: true }
  );
  assert.equal(prodHttps.ready, true);
  assert.equal(prodHttps.stepUpMethod, 'totp');

  // Strict CSP & security headers
  const csp = buildCspHeader({ isHttps: true });
  assert.ok(csp.includes("script-src 'self'"));
  assert.ok(!csp.includes("script-src 'self' 'unsafe-inline'"));
  assert.ok(csp.includes("frame-src 'self'"));
  assert.ok(csp.includes("object-src 'none'"));
  assert.ok(csp.includes("frame-ancestors 'none'"));

  const headers = buildSecurityHeaders({ isHttps: true });
  assert.equal(headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(headers['X-Frame-Options'], 'DENY');
  assert.equal(headers['Referrer-Policy'], 'no-referrer');
  assert.ok(headers['Strict-Transport-Security'].includes('max-age='));
});

test('End-to-end 2FA enrollment, login challenge, replay protection, step-up tickets, rate limiting, and WS Upgrade CSWSH enforcement', async () => {
  const store = new MemoryDbStore();
  const password = 'super-strong-password-123';
  const passwordHash = hashPassword(password);
  const sessionSecret = 'e'.repeat(64);
  const runnerToken = 'runner-secret-token-023';

  let fakeNow = 1_700_000_010_000;
  const upgradedTickets = [];

  const { server, baseUrl } = await startTestServer(
    store,
    {
      runnerToken,
      auth: { username: 'admin', passwordHash, sessionSecret },
    },
    {
      nodeEnv: 'development',
      nowFn: () => fakeNow,
      stepUpLimiter: createStepUpRateLimiter({
        maxAttempts: 5,
        windowMs: 5 * 60 * 1000,
        nowFn: () => fakeNow,
      }),
      onTerminalUpgrade: ({ socket, ticket }) => {
        upgradedTickets.push(ticket);
        socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
        socket.end();
      },
    }
  );
  const { port } = server.address();

  try {
    // 1. Security headers & strict CSP on static HTML and API responses
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.headers.get('content-security-policy').includes("script-src 'self'"));
    assert.equal(htmlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(htmlRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(htmlRes.headers.get('referrer-policy'), 'no-referrer');

    const httpsHeaderRes = await fetch(`${baseUrl}/api/health`, {
      headers: { 'X-Forwarded-Proto': 'https' },
    });
    assert.ok(httpsHeaderRes.headers.get('strict-transport-security').includes('max-age='));

    // 2. Login before 2FA is enabled
    const login1 = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password }),
    });
    assert.equal(login1.status, 200);
    const cookie = login1.headers.get('set-cookie').split(';')[0];

    // 3. Before 2FA: 14-day cookie alone MUST NOT mint a terminal ticket
    const cookieOnlyRes = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1' }),
    });
    assert.equal(cookieOnlyRes.status, 401);
    assert.equal((await cookieOnlyRes.json()).code, 'STEP_UP_REQUIRED');

    // Runner bearer token MUST NOT mint a terminal ticket
    const runnerTicketRes = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${runnerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1', password }),
    });
    assert.equal(runnerTicketRes.status, 403);

    // Password step-up works before 2FA enrollment
    const pwTicketRes = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: baseUrl,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ runnerId: 'vps-1', password }),
    });
    assert.equal(pwTicketRes.status, 201);
    const pwTicketBody = await pwTicketRes.json();
    assert.ok(pwTicketBody.ticket);
    assert.equal(pwTicketBody.runnerId, 'vps-1');
    assert.equal(pwTicketBody.expiresInSeconds, 30);

    // 4. Enroll TOTP 2FA (requires password; stores encrypted secret in app_settings)
    const badEnroll = await fetch(`${baseUrl}/api/auth/2fa/enroll`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'wrong-password' }),
    });
    assert.equal(badEnroll.status, 401);

    const enrollRes = await fetch(`${baseUrl}/api/auth/2fa/enroll`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    });
    assert.equal(enrollRes.status, 200);
    const enrollData = await enrollRes.json();
    assert.ok(enrollData.secret);
    assert.ok(enrollData.otpauthUri.startsWith('otpauth://totp/'));
    assert.ok(enrollData.qrSvg.startsWith('<svg '));

    // Confirm raw secret is NOT stored in plaintext in app_settings
    const rawSetting = await store.getSetting('auth_totp');
    assert.ok(!JSON.stringify(rawSetting).includes(enrollData.secret));

    // Verify enrollment with wrong code fails, valid code enables 2FA & returns 10 recovery codes
    const badVerify = await fetch(`${baseUrl}/api/auth/2fa/verify-enrollment`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: '000000' }),
    });
    assert.equal(badVerify.status, 401);

    const enrollTotpCode = generateTotp(enrollData.secret, { timestampMs: fakeNow });
    const verifyRes = await fetch(`${baseUrl}/api/auth/2fa/verify-enrollment`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: enrollTotpCode }),
    });
    assert.equal(verifyRes.status, 200);
    const verifyData = await verifyRes.json();
    assert.equal(verifyData.enabled, true);
    assert.equal(verifyData.recoveryCodes.length, 10);

    // Confirm recovery codes are stored hashed, never plaintext
    const storedAfterEnable = await store.getSetting('auth_totp');
    assert.ok(!JSON.stringify(storedAfterEnable).includes(verifyData.recoveryCodes[0]));

    // 5. Login now enforces 2FA and rejects replay of enrollment TOTP code
    const loginNoTotp = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password }),
    });
    assert.equal(loginNoTotp.status, 401);
    assert.equal((await loginNoTotp.json()).code, 'TOTP_REQUIRED');

    const loginReplay = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password, totpCode: enrollTotpCode }),
    });
    assert.equal(loginReplay.status, 401);
    assert.equal((await loginReplay.json()).code, 'TOTP_REPLAYED');

    // Advance 30s -> fresh TOTP succeeds
    fakeNow += 30_000;
    const step2Code = generateTotp(enrollData.secret, { timestampMs: fakeNow });
    const loginWithTotp = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password, totpCode: step2Code }),
    });
    assert.equal(loginWithTotp.status, 200);

    // Recovery code login works once and fails on second use
    const recovery0 = verifyData.recoveryCodes[0];
    const loginRecovery1 = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password, recoveryCode: recovery0 }),
    });
    assert.equal(loginRecovery1.status, 200);

    const loginRecovery2 = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password, recoveryCode: recovery0 }),
    });
    assert.equal(loginRecovery2.status, 401);

    // 6. Step-Up Ticket when 2FA is enrolled: password alone fails; password+wrong fails; TOTP succeeds; replay fails
    const pwOnlyWhen2fa = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1', password }),
    });
    assert.equal(pwOnlyWhen2fa.status, 401);
    assert.equal((await pwOnlyWhen2fa.json()).code, 'TOTP_REQUIRED');

    fakeNow += 30_000;
    const step3Code = generateTotp(enrollData.secret, { timestampMs: fakeNow });

    // Wrong password + valid TOTP must fail (never ignore supplied password)
    const wrongPwGoodTotp = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1', password: 'wrong-password', totpCode: step3Code }),
    });
    assert.equal(wrongPwGoodTotp.status, 401);

    // Valid password + valid TOTP mints single-use ticket
    const ticketRes = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1', password, totpCode: step3Code }),
    });
    assert.equal(ticketRes.status, 201);
    const ticketData = await ticketRes.json();

    // Replaying step3Code for another ticket fails
    const replayTicketRes = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1', totpCode: step3Code }),
    });
    assert.equal(replayTicketRes.status, 401);
    assert.equal((await replayTicketRes.json()).code, 'TOTP_REPLAYED');

    // 7. Raw HTTP Upgrade CSWSH + Single-Use + Runner Scope Enforcement
    const wsPath = `/api/terminal/ws?runnerId=vps-1&ticket=${encodeURIComponent(ticketData.ticket)}`;

    // Evil Origin rejected (CSWSH) — ticket must NOT be consumed by CSWSH failure
    const evilUpgrade = await sendRawUpgrade(port, wsPath, { Origin: 'https://evil.attacker.test' });
    assert.equal(evilUpgrade.status, 403);

    // Null Origin rejected
    const nullUpgrade = await sendRawUpgrade(port, wsPath, { Origin: 'null' });
    assert.equal(nullUpgrade.status, 403);

    // Missing Origin rejected
    const missingOriginUpgrade = await sendRawUpgrade(port, wsPath, {});
    assert.equal(missingOriginUpgrade.status, 403);

    // Valid Origin with 14-day cookie ONLY (no ticket) -> 401 Unauthorized
    const cookieOnlyUpgrade = await sendRawUpgrade(port, '/api/terminal/ws?runnerId=vps-1', {
      Origin: baseUrl,
      Cookie: cookie,
    });
    assert.equal(cookieOnlyUpgrade.status, 401);

    // Valid Origin + valid ticket for vps-1 -> 101 Switching Protocols via hook
    const goodUpgrade = await sendRawUpgrade(port, wsPath, { Origin: baseUrl });
    assert.equal(goodUpgrade.status, 101);
    assert.equal(upgradedTickets.length, 1);
    assert.equal(upgradedTickets[0].runnerId, 'vps-1');

    // Reusing exact same ticket immediately -> 401 Unauthorized (single-use!)
    const reuseUpgrade = await sendRawUpgrade(port, wsPath, { Origin: baseUrl });
    assert.equal(reuseUpgrade.status, 401);

    // Wrong runnerId on a fresh ticket -> 401 Unauthorized
    fakeNow += 30_000;
    const step4Code = generateTotp(enrollData.secret, { timestampMs: fakeNow });
    const tRunnerRes = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-alpha', totpCode: step4Code }),
    });
    assert.equal(tRunnerRes.status, 201);
    const tRunner = await tRunnerRes.json();
    const wrongRunnerUpgrade = await sendRawUpgrade(
      port,
      `/api/terminal/ws?runnerId=vps-beta&ticket=${encodeURIComponent(tRunner.ticket)}`,
      { Origin: baseUrl }
    );
    assert.equal(wrongRunnerUpgrade.status, 401);

    // 8. Step-up rate limiting triggers 429 + Retry-After after 5 failures (even if X-Forwarded-For changes)
    for (let i = 0; i < 5; i++) {
      const failRes = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
        method: 'POST',
        headers: {
          Cookie: cookie,
          Origin: baseUrl,
          'X-Forwarded-For': `198.51.100.${i + 1}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ runnerId: 'vps-1', totpCode: '999999' }),
      });
      assert.equal(failRes.status, 401);
    }
    const throttledRes = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: baseUrl,
        'X-Forwarded-For': '203.0.113.99',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ runnerId: 'vps-1', totpCode: '999999' }),
    });
    assert.equal(throttledRes.status, 429);
    assert.ok(Number(throttledRes.headers.get('retry-after')) >= 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Fail-closed terminal readiness rejects disabled auth and production HTTP on both REST and WS Upgrade', async () => {
  // Case A: Auth disabled (and no runnerToken, matching fresh CI / local dev)
  const storeA = new MemoryDbStore();
  const { server: srvA, baseUrl: urlA } = await startTestServer(
    storeA,
    { auth: { password: '', passwordHash: '' }, runnerToken: '' },
    { nodeEnv: 'development' }
  );
  try {
    const res = await fetch(`${urlA}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1', password: 'anything' }),
    });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).code, 'TERMINAL_AUTH_REQUIRED');

    const wsRes = await sendRawUpgrade(srvA.address().port, '/api/terminal/ws?runnerId=vps-1', {
      Origin: urlA,
    });
    assert.equal(wsRes.status, 403);
  } finally {
    await new Promise((resolve) => srvA.close(resolve));
  }

  // Case B: Production mode over non-HTTPS
  const storeB = new MemoryDbStore();
  const password = 'prod-password-12345';
  const { server: srvB, baseUrl: urlB } = await startTestServer(
    storeB,
    {
      auth: {
        username: 'admin',
        passwordHash: hashPassword(password),
        sessionSecret: 'f'.repeat(64),
      },
    },
    { nodeEnv: 'production' }
  );
  try {
    const login = await fetch(`${urlB}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password }),
    });
    const cookie = login.headers.get('set-cookie').split(';')[0];

    const httpTicket = await fetch(`${urlB}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1', password }),
    });
    assert.equal(httpTicket.status, 403);
    assert.equal((await httpTicket.json()).code, 'TERMINAL_HTTPS_REQUIRED');

    // With X-Forwarded-Proto: https in production, step-up succeeds
    const httpsTicket = await fetch(`${urlB}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        'X-Forwarded-Proto': 'https',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ runnerId: 'vps-1', password }),
    });
    assert.equal(httpsTicket.status, 201);
  } finally {
    await new Promise((resolve) => srvB.close(resolve));
  }
});

test('Security settings UI helpers render status checklist and escape untrusted text safely', () => {
  const html = renderSecurityStatusSummaryHtml({
    authEnabled: true,
    username: '<script>alert(1)</script>',
    enabled: true,
    recoveryCodesRemaining: 8,
    hasPersistentSessionSecret: false,
    terminalReadiness: {
      ready: true,
      isHttps: true,
      isProduction: true,
      stepUpMethod: 'totp',
      stepUpGraceMinutes: 20,
    },
  });
  assert.ok(html.includes('2FA Enabled'));
  assert.ok(html.includes('20m grace'));
  assert.ok(html.includes('8 recovery codes left'));
  assert.ok(html.includes('HANDOFF_SESSION_SECRET'));
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

  const strictHtml = renderSecurityStatusSummaryHtml({
    authEnabled: true,
    username: 'admin',
    enabled: false,
    terminalReadiness: {
      ready: true,
      isHttps: true,
      isProduction: false,
      stepUpMethod: 'password',
      stepUpGraceMinutes: 0,
    },
  });
  assert.ok(strictHtml.includes('strict every-connect'));

  const recHtml = renderRecoveryCodesHtml(['AAAAA-BBBBB', '<img src=x onerror=1>']);
  assert.ok(recHtml.includes('AAAAA-BBBBB'));
  assert.ok(!recHtml.includes('<img src=x onerror=1>'));
});

test('Configurable 20-minute Web Terminal step-up grace window supports multi-tab tickets, session isolation, expiry, strict 0m mode, and revocation', async () => {
  assert.equal(normalizeStepUpGraceMinutes(undefined), 20);
  assert.equal(normalizeStepUpGraceMinutes(0), 0);
  assert.equal(normalizeStepUpGraceMinutes(999), 60);
  assert.equal(normalizeStepUpGraceMinutes(-5), 0);

  let fakeNow = Date.UTC(2026, 11, 16, 12, 0, 0);
  const password = 'grace-window-password-123';
  const runnerToken = 'runner-tok-grace-test';
  const store = new MemoryDbStore();

  const { server, baseUrl } = await startTestServer(
    store,
    {
      runnerToken,
      auth: {
        username: 'admin',
        passwordHash: hashPassword(password),
        sessionSecret: 'grace-test-secret-0123456789abcdef',
      },
    },
    {
      nodeEnv: 'development',
      nowFn: () => fakeNow,
      stepUpLimiter: createStepUpRateLimiter({
        maxAttempts: 5,
        windowMs: 5 * 60 * 1000,
        nowFn: () => fakeNow,
      }),
    }
  );

  try {
    // Login session A and session B (two distinct browser sessions / nonces)
    const loginA = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password }),
    });
    assert.equal(loginA.status, 200);
    const cookieA = loginA.headers.get('set-cookie').split(';')[0];

    const loginB = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password }),
    });
    assert.equal(loginB.status, 200);
    const cookieB = loginB.headers.get('set-cookie').split(';')[0];
    assert.notEqual(cookieA, cookieB);

    // 1. Default grace is 20m, inactive before step-up
    const ready0 = await (
      await fetch(`${baseUrl}/api/auth/terminal-readiness`, { headers: { Cookie: cookieA } })
    ).json();
    assert.equal(ready0.stepUpGraceMinutes, 20);
    assert.equal(ready0.stepUpGraceActive, false);

    // Without prior step-up, credential-less ticket request MUST fail 401
    const noStepUp = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookieA, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1', project: 'handoff' }),
    });
    assert.equal(noStepUp.status, 401);
    assert.equal((await noStepUp.json()).code, 'STEP_UP_REQUIRED');

    // 2. Password step-up succeeds and activates 20-minute grace for session A only
    const stepUpRes = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookieA, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1', project: 'handoff', password }),
    });
    assert.equal(stepUpRes.status, 201);
    const stepUpData = await stepUpRes.json();
    assert.equal(stepUpData.stepUpMethod, 'password');
    assert.equal(stepUpData.stepUpGraceActive, true);
    assert.equal(stepUpData.stepUpGraceMinutes, 20);
    assert.ok(stepUpData.stepUpGraceRemainingSeconds >= 1190);

    // Readiness reflects active grace for A, but NOT for session B
    const readyA = await (
      await fetch(`${baseUrl}/api/auth/terminal-readiness`, { headers: { Cookie: cookieA } })
    ).json();
    assert.equal(readyA.stepUpGraceActive, true);

    const readyB = await (
      await fetch(`${baseUrl}/api/auth/terminal-readiness`, { headers: { Cookie: cookieB } })
    ).json();
    assert.equal(readyB.stepUpGraceActive, false);

    // 3. Session A can mint a 2nd tab ticket within 20m without re-entering credentials
    fakeNow += 10 * 60_000; // +10 minutes
    const tab2Res = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookieA, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1', project: 'other-repo' }),
    });
    assert.equal(tab2Res.status, 201);
    const tab2Data = await tab2Res.json();
    assert.equal(tab2Data.stepUpMethod, 'grace');
    assert.ok(tab2Data.ticket);
    assert.notEqual(tab2Data.ticket, stepUpData.ticket);

    // Session B CANNOT piggyback on session A's grace
    const tabB = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookieB, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1' }),
    });
    assert.equal(tabB.status, 401);

    // Explicit wrong password MUST still fail 401 even when grace is active
    const badPwDuringGrace = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookieA, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1', password: 'wrong-password' }),
    });
    assert.equal(badPwDuringGrace.status, 401);

    // 4. Advancing past 20m expires the grace window
    fakeNow += 10 * 60_000 + 1000; // total 20m 1s
    const expiredGrace = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookieA, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1' }),
    });
    assert.equal(expiredGrace.status, 401);

    // 5. Re-authenticate, then manually revoke via Lock Now
    const reAuth = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookieA, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1', password }),
    });
    assert.equal(reAuth.status, 201);

    const revokeRes = await fetch(`${baseUrl}/api/auth/terminal-grace/revoke`, {
      method: 'POST',
      headers: { Cookie: cookieA, 'X-Handoff-CSRF': '1' },
    });
    assert.equal(revokeRes.status, 200);
    assert.equal((await revokeRes.json()).stepUpGraceActive, false);

    const afterRevoke = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookieA, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1' }),
    });
    assert.equal(afterRevoke.status, 401);

    // 6. Toggle strict mode (0 min) in Security Settings
    const runnerDenied = await fetch(`${baseUrl}/api/auth/terminal-security`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${runnerToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ stepUpGraceMinutes: 0 }),
    });
    assert.equal(runnerDenied.status, 403);

    const badMinutes = await fetch(`${baseUrl}/api/auth/terminal-security`, {
      method: 'PUT',
      headers: { Cookie: cookieA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ stepUpGraceMinutes: 999 }),
    });
    assert.equal(badMinutes.status, 400);

    const setStrict = await fetch(`${baseUrl}/api/auth/terminal-security`, {
      method: 'PUT',
      headers: { Cookie: cookieA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ stepUpGraceMinutes: 0 }),
    });
    assert.equal(setStrict.status, 200);
    assert.equal((await setStrict.json()).stepUpGraceMinutes, 0);

    const strictStepUp = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookieA, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1', password }),
    });
    assert.equal(strictStepUp.status, 201);
    assert.equal((await strictStepUp.json()).stepUpGraceActive, false);

    const strictSecond = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookieA, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1' }),
    });
    assert.equal(strictSecond.status, 401);

    // 7. Re-enable 20m grace, verify TOTP step-up grace + logout revocation
    const set20 = await fetch(`${baseUrl}/api/auth/terminal-security`, {
      method: 'PUT',
      headers: { Cookie: cookieA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ stepUpGraceMinutes: 20 }),
    });
    assert.equal(set20.status, 200);

    const enroll = await (
      await fetch(`${baseUrl}/api/auth/2fa/enroll`, {
        method: 'POST',
        headers: { Cookie: cookieA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      })
    ).json();
    const code1 = generateTotp(enroll.secret, { timestampMs: fakeNow });
    const verifyEnroll = await fetch(`${baseUrl}/api/auth/2fa/verify-enrollment`, {
      method: 'POST',
      headers: { Cookie: cookieA, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: code1 }),
    });
    assert.equal(verifyEnroll.status, 200);

    fakeNow += 30_000;
    const code2 = generateTotp(enroll.secret, { timestampMs: fakeNow });
    const totpTicket = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookieA, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1', totpCode: code2 }),
    });
    assert.equal(totpTicket.status, 201);
    assert.equal((await totpTicket.json()).stepUpGraceActive, true);

    // 2nd ticket works via TOTP grace
    const totpGraceTicket = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookieA, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1' }),
    });
    assert.equal(totpGraceTicket.status, 201);
    assert.equal((await totpGraceTicket.json()).stepUpMethod, 'grace');

    // Logout immediately revokes grace for cookieA
    const logoutRes = await fetch(`${baseUrl}/api/auth/logout`, {
      method: 'POST',
      headers: { Cookie: cookieA, 'X-Handoff-CSRF': '1' },
    });
    assert.equal(logoutRes.status, 200);

    // Even if someone replayed the still-unexpired cookieA token, grace is gone
    const afterLogout = await fetch(`${baseUrl}/api/auth/terminal-ticket`, {
      method: 'POST',
      headers: { Cookie: cookieA, Origin: baseUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ runnerId: 'vps-1' }),
    });
    assert.equal(afterLogout.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Self-hosted .woff2 variable fonts serve with 200 OK, Content-Type font/woff2, wOF2 magic bytes, and strict font-src self CSP', async () => {
  const store = new MemoryDbStore();
  const { server, baseUrl } = await startTestServer({ store });
  try {
    for (const fontPath of [
      '/vendor/fonts/Inter-Variable.woff2',
      '/vendor/fonts/JetBrainsMono-Variable.woff2',
    ]) {
      const res = await fetch(`${baseUrl}${fontPath}`);
      assert.equal(res.status, 200, `${fontPath} must return 200 OK`);
      assert.equal(res.headers.get('content-type'), 'font/woff2', `${fontPath} must serve with font/woff2`);
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const csp = res.headers.get('content-security-policy') || '';
      assert.ok(csp.includes("font-src 'self'"), `${fontPath} CSP must enforce font-src 'self'`);
      assert.ok(csp.includes("script-src 'self'"), `${fontPath} CSP must enforce script-src 'self'`);

      const bytes = Buffer.from(await res.arrayBuffer());
      assert.ok(bytes.length > 10_000, `${fontPath} payload too small (${bytes.length})`);
      assert.equal(bytes.subarray(0, 4).toString('ascii'), 'wOF2', `${fontPath} must have wOF2 header`);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

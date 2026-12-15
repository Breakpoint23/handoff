import crypto from 'node:crypto';

export const SESSION_COOKIE_NAME = 'handoff_session';
const DEFAULT_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

export function hashPassword(password) {
  const pw = String(password || '');
  if (pw.length < 8) {
    throw new Error('Password must be at least 8 characters long.');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password, storedHash) {
  if (!password || !storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const actual = crypto.scryptSync(String(password), salt, 64);
    const expected = Buffer.from(expectedHex, 'hex');
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function generateSessionSecret() {
  return crypto.randomBytes(32).toString('hex');
}

export function signSessionToken(secret, { username = 'admin', ttlMs = DEFAULT_TTL_MS } = {}) {
  if (!secret) throw new Error('Session secret is required.');
  const payload = {
    u: username,
    iat: Date.now(),
    exp: Date.now() + ttlMs,
    n: crypto.randomBytes(8).toString('hex'),
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySessionToken(token, secret) {
  if (!token || !secret || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const encoded = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!encoded || !sig) return null;

  const expectedSig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (!payload || typeof payload.exp !== 'number' || payload.exp < Date.now()) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export function parseCookies(cookieHeader) {
  const map = {};
  if (!cookieHeader || typeof cookieHeader !== 'string') return map;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      try {
        map[key] = decodeURIComponent(val);
      } catch {
        map[key] = val;
      }
    }
  }
  return map;
}

export function buildSessionCookie(token, { secure = false, maxAgeSeconds = 14 * 24 * 3600 } = {}) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function buildClearSessionCookie({ secure = false } = {}) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function isRequestHttps(req) {
  if (req?.socket?.encrypted) return true;
  const forwardedProto = String(req?.headers?.['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (forwardedProto === 'https' || forwardedProto === 'wss') return true;
  const forwardedScheme = String(req?.headers?.['x-forwarded-scheme'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (forwardedScheme === 'https' || forwardedScheme === 'wss') return true;
  const forwardedSsl = String(req?.headers?.['x-forwarded-ssl'] || '')
    .trim()
    .toLowerCase();
  if (forwardedSsl === 'on' || forwardedSsl === 'true') return true;
  return false;
}

export function getClientIp(req) {
  const forwarded = String(req.headers?.['x-forwarded-for'] || '');
  if (forwarded) return forwarded.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

export function createLoginRateLimiter({
  maxAttempts = 10,
  windowMs = 15 * 60 * 1000,
  nowFn = () => Date.now(),
} = {}) {
  const buckets = new Map();

  function prune(now) {
    for (const [ip, entry] of buckets.entries()) {
      if (now >= entry.resetAt) buckets.delete(ip);
    }
  }

  return {
    check(ip) {
      const now = nowFn();
      prune(now);
      const entry = buckets.get(ip);
      if (!entry) return { allowed: true, retryAfterSeconds: 0 };
      if (entry.count >= maxAttempts) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
        };
      }
      return { allowed: true, retryAfterSeconds: 0 };
    },
    recordFailure(ip) {
      const now = nowFn();
      const entry = buckets.get(ip);
      if (!entry || now >= entry.resetAt) {
        buckets.set(ip, { count: 1, resetAt: now + windowMs });
      } else {
        entry.count += 1;
      }
    },
    reset(ip) {
      buckets.delete(ip);
    },
  };
}

export function createStepUpRateLimiter({
  maxAttempts = 5,
  windowMs = 5 * 60 * 1000,
  nowFn = () => Date.now(),
} = {}) {
  return createLoginRateLimiter({ maxAttempts, windowMs, nowFn });
}

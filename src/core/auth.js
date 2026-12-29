import crypto from 'node:crypto';
import { isIP } from 'node:net';

export const SESSION_COOKIE_NAME = 'handoff_session';
const DEFAULT_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

const LOOPBACK_CIDRS = Object.freeze(['127.0.0.0/8', '::1/128']);
const PRIVATE_CIDRS = Object.freeze([
  '127.0.0.0/8',
  '::1/128',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '169.254.0.0/16',
  'fc00::/7',
  'fe80::/10',
]);

function normalizeIpString(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('[') && s.endsWith(']')) {
    s = s.slice(1, -1).trim();
  }
  const zoneIdx = s.indexOf('%');
  if (zoneIdx > 0) {
    s = s.slice(0, zoneIdx);
  }
  if (/^::ffff:/i.test(s)) {
    const mapped = s.slice(7);
    if (isIP(mapped) === 4) return mapped;
  }
  return s;
}

function ipv4ToBigInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = (value << 8n) | BigInt(n);
  }
  return value;
}

function bigintToIpv4(val) {
  return [
    Number((val >> 24n) & 255n),
    Number((val >> 16n) & 255n),
    Number((val >> 8n) & 255n),
    Number(val & 255n),
  ].join('.');
}

function ipv6ToBigInt(ip) {
  const lower = ip.toLowerCase();
  const doubleColonParts = lower.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseGroups = (segment) => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const out = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const v4 = ipv4ToBigInt(tok);
        if (v4 === null) return null;
        out.push(Number((v4 >> 16n) & 0xffffn));
        out.push(Number(v4 & 0xffffn));
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  let groups;
  if (doubleColonParts.length === 2) {
    const left = parseGroups(doubleColonParts[0]);
    const right = parseGroups(doubleColonParts[1]);
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...new Array(missing).fill(0), ...right];
  } else {
    groups = parseGroups(lower);
    if (!groups || groups.length !== 8) return null;
  }

  let value = 0n;
  for (const g of groups) {
    value = (value << 16n) | BigInt(g);
  }
  return value;
}

function parseIpAddress(raw) {
  const clean = normalizeIpString(raw);
  if (!clean) return null;
  const family = isIP(clean);
  if (family === 4) {
    const value = ipv4ToBigInt(clean);
    return value === null ? null : { family: 4, value, ip: clean };
  }
  if (family === 6) {
    const value = ipv6ToBigInt(clean);
    if (value === null) return null;
    // Normalize IPv4-mapped IPv6 (::ffff:0:0/96) to IPv4 so IPv4 CIDRs match consistently
    if ((value >> 32n) === 0xffffn) {
      const v4Val = value & 0xffffffffn;
      return { family: 4, value: v4Val, ip: bigintToIpv4(v4Val) };
    }
    return { family: 6, value, ip: clean };
  }
  return null;
}

function ipMatchesCidr(parsedIp, cidrOrIp) {
  if (!parsedIp) return false;
  const raw = String(cidrOrIp || '').trim();
  if (!raw) return false;
  const slashIdx = raw.indexOf('/');
  if (slashIdx < 0) {
    const target = parseIpAddress(raw);
    return Boolean(target && target.family === parsedIp.family && target.value === parsedIp.value);
  }
  const addrPart = raw.slice(0, slashIdx).trim();
  const prefixRaw = raw.slice(slashIdx + 1).trim();
  if (!/^\d+$/.test(prefixRaw)) return false;
  const target = parseIpAddress(addrPart);
  if (!target || target.family !== parsedIp.family) return false;
  const bits = parsedIp.family === 4 ? 32 : 128;
  const prefix = Number(prefixRaw);
  if (prefix < 0 || prefix > bits) return false;
  if (prefix === 0) return true;
  const shift = BigInt(bits - prefix);
  return (parsedIp.value >> shift) === (target.value >> shift);
}

function isIpTrustedByPolicy(rawIp, trustProxy = 'loopback') {
  const parsed = parseIpAddress(rawIp);
  if (!parsed) return false;

  if (trustProxy === false || trustProxy === null || trustProxy === undefined) {
    return false;
  }
  if (trustProxy === true) return true;

  const entries = Array.isArray(trustProxy)
    ? trustProxy
    : String(trustProxy)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

  if (entries.length === 0) return false;

  for (const entry of entries) {
    const lower = String(entry || '').trim().toLowerCase();
    if (!lower || lower === 'false' || lower === '0' || lower === 'off' || lower === 'none') {
      continue;
    }
    if (lower === 'all' || lower === '*' || lower === 'true') {
      return true;
    }
    if (lower === 'loopback') {
      if (LOOPBACK_CIDRS.some((c) => ipMatchesCidr(parsed, c))) return true;
      continue;
    }
    if (lower === 'private') {
      if (PRIVATE_CIDRS.some((c) => ipMatchesCidr(parsed, c))) return true;
      continue;
    }
    if (ipMatchesCidr(parsed, entry)) return true;
  }

  return false;
}

export function isTrustedProxyRequest(req, trustProxy = 'loopback') {
  const remote = req?.socket?.remoteAddress || req?.connection?.remoteAddress || '';
  if (!remote) return false;
  return isIpTrustedByPolicy(remote, trustProxy);
}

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

export function signSessionToken(
  secret,
  { username = 'admin', ttlMs = DEFAULT_TTL_MS, epoch = 1, nowFn = () => Date.now() } = {}
) {
  if (!secret) throw new Error('Session secret is required.');
  const now = Number(nowFn());
  const safeEpoch = Number.isInteger(Number(epoch)) && Number(epoch) >= 1 ? Number(epoch) : 1;
  const payload = {
    u: username,
    iat: now,
    exp: now + ttlMs,
    ep: safeEpoch,
    n: crypto.randomBytes(12).toString('hex'),
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySessionToken(
  token,
  secret,
  { expectedEpoch = null, nowFn = () => Date.now(), isNonceRevoked = null } = {}
) {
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
    if (!payload || typeof payload.exp !== 'number' || payload.exp < Number(nowFn())) {
      return null;
    }
    if (expectedEpoch !== null && expectedEpoch !== undefined) {
      const tokenEpoch = payload.ep === undefined ? 1 : Number(payload.ep);
      if (!Number.isFinite(tokenEpoch) || tokenEpoch !== Number(expectedEpoch)) {
        return null;
      }
    }
    if (typeof isNonceRevoked === 'function' && payload.n && isNonceRevoked(String(payload.n))) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export function createRevokedNonceStore({
  maxEntries = 2000,
  nowFn = () => Date.now(),
} = {}) {
  const entries = new Map(); // nonce -> expMs
  const limit = Math.max(1, Math.floor(Number(maxEntries) || 2000));

  function prune(now = Number(nowFn())) {
    for (const [nonce, expMs] of entries.entries()) {
      if (expMs <= now) {
        entries.delete(nonce);
      }
    }
  }

  return {
    revoke(nonce, expMs) {
      const clean = String(nonce || '').trim();
      if (!clean) return;
      const now = Number(nowFn());
      prune(now);
      const effectiveExp =
        Number.isFinite(Number(expMs)) && Number(expMs) > now
          ? Number(expMs)
          : now + DEFAULT_TTL_MS;
      if (entries.has(clean)) {
        entries.delete(clean);
      }
      while (entries.size >= limit) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      entries.set(clean, effectiveExp);
    },
    isRevoked(nonce) {
      const clean = String(nonce || '').trim();
      if (!clean) return false;
      const expMs = entries.get(clean);
      if (expMs === undefined) return false;
      if (expMs <= Number(nowFn())) {
        entries.delete(clean);
        return false;
      }
      return true;
    },
    clear() {
      entries.clear();
    },
    size() {
      prune();
      return entries.size;
    },
  };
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

function normalizeCookieSameSiteAttr(sameSite) {
  return String(sameSite || '').trim().toLowerCase() === 'strict' ? 'Strict' : 'Lax';
}

export function buildSessionCookie(
  token,
  { secure = false, maxAgeSeconds = 14 * 24 * 3600, sameSite = 'Lax' } = {}
) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    `SameSite=${normalizeCookieSameSiteAttr(sameSite)}`,
    `Max-Age=${maxAgeSeconds}`,
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function buildClearSessionCookie({ secure = false, sameSite = 'Lax' } = {}) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    `SameSite=${normalizeCookieSameSiteAttr(sameSite)}`,
    'Max-Age=0',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

export function isRequestHttps(req, { trustProxy = 'loopback' } = {}) {
  if (req?.socket?.encrypted) return true;
  if (!isTrustedProxyRequest(req, trustProxy)) return false;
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

export function getClientIp(req, { trustProxy = 'loopback' } = {}) {
  const rawRemote = req?.socket?.remoteAddress || req?.connection?.remoteAddress || '';
  const parsedRemote = parseIpAddress(rawRemote);
  const remote = parsedRemote?.ip || normalizeIpString(rawRemote) || 'unknown';

  if (!isTrustedProxyRequest(req, trustProxy)) {
    return remote;
  }

  const forwarded = String(req?.headers?.['x-forwarded-for'] || '');
  if (!forwarded) return remote;

  const hops = forwarded
    .split(',')
    .map((h) => {
      const p = parseIpAddress(h);
      return p ? p.ip : '';
    })
    .filter(Boolean);

  if (hops.length === 0) return remote;

  // Walk right-to-left and pick the right-most untrusted hop so spoofed left-most values cannot bypass rate limits
  for (let i = hops.length - 1; i >= 0; i--) {
    if (!isIpTrustedByPolicy(hops[i], trustProxy)) {
      return hops[i];
    }
  }

  // All forwarded hops are trusted; use the earliest (left-most) hop
  return hops[0];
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

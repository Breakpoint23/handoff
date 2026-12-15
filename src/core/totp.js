import crypto from 'node:crypto';

/**
 * Zero-dependency RFC 6238 TOTP 2FA, RFC 4226 HOTP, RFC 4648 Base32,
 * hashed recovery codes, and AES-256-GCM encrypted storage helpers.
 */

export const DEFAULT_TOTP_DIGITS = 6;
export const DEFAULT_TOTP_PERIOD = 30;
export const DEFAULT_TOTP_ALGORITHM = 'sha1';
export const DEFAULT_TOTP_WINDOW = 1;
export const DEFAULT_RECOVERY_CODE_COUNT = 10;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE32_LOOKUP = new Map(
  Array.from(BASE32_ALPHABET).map((ch, idx) => [ch, idx])
);

const ALLOWED_ALGORITHMS = new Set(['sha1', 'sha256', 'sha512']);
const RECOVERY_SCRYPT_OPTS = { N: 4096, r: 8, p: 1 };

export function base32Encode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  let bits = 0;
  let value = 0;
  let output = '';

  for (let i = 0; i < buf.length; i++) {
    value = (value << 8) | buf[i];
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(str) {
  const cleaned = String(str || '')
    .toUpperCase()
    .replace(/[\s-]+/g, '')
    .replace(/=+$/g, '');
  if (!cleaned) return Buffer.alloc(0);

  let bits = 0;
  let value = 0;
  const bytes = [];

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    const idx = BASE32_LOOKUP.get(ch);
    if (idx === undefined) {
      throw new Error(`Invalid Base32 character "${ch}".`);
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(numBytes = 20) {
  const safeBytes = Math.max(16, Math.min(64, Math.floor(Number(numBytes) || 20)));
  return base32Encode(crypto.randomBytes(safeBytes));
}

function normalizeSecretBuffer(secretInput) {
  if (Buffer.isBuffer(secretInput)) {
    if (secretInput.length === 0) throw new Error('TOTP secret must be non-empty.');
    return secretInput;
  }
  if (secretInput instanceof Uint8Array) {
    if (secretInput.length === 0) throw new Error('TOTP secret must be non-empty.');
    return Buffer.from(secretInput);
  }
  const decoded = base32Decode(String(secretInput || ''));
  if (decoded.length === 0) throw new Error('TOTP secret must be non-empty.');
  return decoded;
}

function normalizeAlgorithm(algorithm) {
  const clean = String(algorithm || DEFAULT_TOTP_ALGORITHM)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (!ALLOWED_ALGORITHMS.has(clean)) {
    throw new Error(`Unsupported TOTP algorithm "${algorithm}". Use sha1, sha256, or sha512.`);
  }
  return clean;
}

export function generateHotp(
  secretInput,
  counter,
  { digits = DEFAULT_TOTP_DIGITS, algorithm = DEFAULT_TOTP_ALGORITHM } = {}
) {
  const key = normalizeSecretBuffer(secretInput);
  const alg = normalizeAlgorithm(algorithm);
  const safeDigits = Math.floor(Number(digits) || DEFAULT_TOTP_DIGITS);
  if (safeDigits < 6 || safeDigits > 10) {
    throw new Error('TOTP digits must be between 6 and 10.');
  }

  const counterBig = typeof counter === 'bigint' ? counter : BigInt(Math.floor(Number(counter)));
  if (counterBig < 0n) {
    throw new Error('HOTP counter must be non-negative.');
  }

  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(counterBig);

  const hmac = crypto.createHmac(alg, key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const mod = 10 ** safeDigits;
  return String(binary % mod).padStart(safeDigits, '0');
}

export function getTotpStep(timestampMs = Date.now(), period = DEFAULT_TOTP_PERIOD) {
  const safePeriod = Math.max(1, Math.floor(Number(period) || DEFAULT_TOTP_PERIOD));
  const ts = Number(timestampMs);
  if (!Number.isFinite(ts) || ts < 0) {
    throw new Error('Invalid timestamp for TOTP calculation.');
  }
  return Math.floor(ts / 1000 / safePeriod);
}

export function generateTotp(
  secretInput,
  {
    timestampMs = Date.now(),
    period = DEFAULT_TOTP_PERIOD,
    digits = DEFAULT_TOTP_DIGITS,
    algorithm = DEFAULT_TOTP_ALGORITHM,
  } = {}
) {
  const step = getTotpStep(timestampMs, period);
  return generateHotp(secretInput, step, { digits, algorithm });
}

export function normalizeTotpCode(code) {
  return String(code || '').replace(/[\s-]+/g, '').trim();
}

export function verifyTotp(
  secretInput,
  code,
  {
    timestampMs = Date.now(),
    period = DEFAULT_TOTP_PERIOD,
    digits = DEFAULT_TOTP_DIGITS,
    algorithm = DEFAULT_TOTP_ALGORITHM,
    window = DEFAULT_TOTP_WINDOW,
    lastUsedStep = -1,
  } = {}
) {
  const safeDigits = Math.floor(Number(digits) || DEFAULT_TOTP_DIGITS);
  const normalizedCode = normalizeTotpCode(code);
  if (!/^\d+$/.test(normalizedCode) || normalizedCode.length !== safeDigits) {
    return { valid: false, replayed: false, step: null, delta: null };
  }

  const currentStep = getTotpStep(timestampMs, period);
  const safeWindow = Math.max(0, Math.min(10, Math.floor(Number(window ?? DEFAULT_TOTP_WINDOW))));
  const providedBuf = Buffer.from(normalizedCode, 'utf8');

  let matchedStep = null;
  let matchedDelta = null;

  for (let delta = -safeWindow; delta <= safeWindow; delta++) {
    const candidateStep = currentStep + delta;
    if (candidateStep < 0) continue;
    const expected = generateHotp(secretInput, candidateStep, { digits: safeDigits, algorithm });
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (
      expectedBuf.length === providedBuf.length &&
      crypto.timingSafeEqual(expectedBuf, providedBuf) &&
      matchedStep === null
    ) {
      matchedStep = candidateStep;
      matchedDelta = delta;
    }
  }

  if (matchedStep === null) {
    return { valid: false, replayed: false, step: null, delta: null };
  }

  const prevStep = Number.isFinite(Number(lastUsedStep)) ? Number(lastUsedStep) : -1;
  if (matchedStep <= prevStep) {
    return { valid: false, replayed: true, step: matchedStep, delta: matchedDelta };
  }

  return { valid: true, replayed: false, step: matchedStep, delta: matchedDelta };
}

export function buildOtpAuthUri({
  secret,
  accountName = 'admin',
  issuer = 'Handoff',
  digits = DEFAULT_TOTP_DIGITS,
  period = DEFAULT_TOTP_PERIOD,
  algorithm = 'SHA1',
} = {}) {
  const cleanSecret = String(secret || '').toUpperCase().replace(/[\s-=]+/g, '');
  if (!cleanSecret) throw new Error('TOTP secret is required for otpauth URI.');
  const cleanIssuer = String(issuer || 'Handoff').trim() || 'Handoff';
  const cleanAccount = String(accountName || 'admin').trim() || 'admin';
  const algUpper = normalizeAlgorithm(algorithm).toUpperCase();
  const label = `${encodeURIComponent(cleanIssuer)}:${encodeURIComponent(cleanAccount)}`;
  const query = [
    `secret=${encodeURIComponent(cleanSecret)}`,
    `issuer=${encodeURIComponent(cleanIssuer)}`,
    `algorithm=${encodeURIComponent(algUpper)}`,
    `digits=${encodeURIComponent(String(Math.floor(Number(digits) || DEFAULT_TOTP_DIGITS)))}`,
    `period=${encodeURIComponent(String(Math.floor(Number(period) || DEFAULT_TOTP_PERIOD)))}`,
  ].join('&');
  return `otpauth://totp/${label}?${query}`;
}

// ---- Recovery Codes (single-use, scrypt-hashed) ----

export function normalizeRecoveryCode(code) {
  return String(code || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

export function generateRecoveryCodes(count = DEFAULT_RECOVERY_CODE_COUNT) {
  const safeCount = Math.max(1, Math.min(20, Math.floor(Number(count) || DEFAULT_RECOVERY_CODE_COUNT)));
  const codes = [];
  const seen = new Set();
  while (codes.length < safeCount) {
    // 7 bytes -> 12 Base32 chars; take 10 chars = 50 bits entropy formatted XXXXX-XXXXX
    const raw = base32Encode(crypto.randomBytes(7)).slice(0, 10);
    if (seen.has(raw)) continue;
    seen.add(raw);
    codes.push(`${raw.slice(0, 5)}-${raw.slice(5, 10)}`);
  }
  return codes;
}

export function hashRecoveryCode(code) {
  const normalized = normalizeRecoveryCode(code);
  if (normalized.length < 8) {
    throw new Error('Recovery code is too short.');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(normalized, salt, 32, RECOVERY_SCRYPT_OPTS).toString('hex');
  return `scrypt-rc1$${salt}$${derived}`;
}

export function verifyRecoveryCode(code, storedHash) {
  const normalized = normalizeRecoveryCode(code);
  if (!normalized || !storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt-rc1') return false;
  const [, salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;
  try {
    const actual = crypto.scryptSync(normalized, salt, 32, RECOVERY_SCRYPT_OPTS);
    const expected = Buffer.from(expectedHex, 'hex');
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function consumeRecoveryCode(code, storedHashes = []) {
  const list = Array.isArray(storedHashes) ? storedHashes : [];
  if (!code || list.length === 0) {
    return { valid: false, remainingHashes: list.slice() };
  }
  let matchedIndex = -1;
  for (let i = 0; i < list.length; i++) {
    if (verifyRecoveryCode(code, list[i]) && matchedIndex === -1) {
      matchedIndex = i;
    }
  }
  if (matchedIndex === -1) {
    return { valid: false, remainingHashes: list.slice() };
  }
  const remainingHashes = list.filter((_, idx) => idx !== matchedIndex);
  return { valid: true, remainingHashes };
}

// ---- AES-256-GCM Encrypted Storage (keyed via HKDF from session secret) ----

export function deriveTotpEncryptionKey(sessionSecret) {
  const raw = String(sessionSecret || '');
  if (!raw) throw new Error('Session secret is required to encrypt TOTP secrets.');
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(raw, 'utf8'),
      Buffer.from('handoff-totp-storage-v1', 'utf8'),
      Buffer.from('aes-256-gcm-key', 'utf8'),
      32
    )
  );
}

export function encryptTotpSecret(plaintextSecret, sessionSecret) {
  const clean = String(plaintextSecret || '').trim();
  if (!clean) throw new Error('Cannot encrypt empty TOTP secret.');
  const key = deriveTotpEncryptionKey(sessionSecret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64url'),
    tag: tag.toString('base64url'),
    ct: ct.toString('base64url'),
  };
}

export function decryptTotpSecret(envelope, sessionSecret) {
  if (!envelope || typeof envelope !== 'object' || envelope.v !== 1 || envelope.alg !== 'aes-256-gcm') {
    throw new Error('Invalid encrypted TOTP secret envelope.');
  }
  const key = deriveTotpEncryptionKey(sessionSecret);
  const iv = Buffer.from(String(envelope.iv || ''), 'base64url');
  const tag = Buffer.from(String(envelope.tag || ''), 'base64url');
  const ct = Buffer.from(String(envelope.ct || ''), 'base64url');
  if (iv.length !== 12 || tag.length !== 16 || ct.length === 0) {
    throw new Error('Malformed encrypted TOTP secret payload.');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  return plain;
}

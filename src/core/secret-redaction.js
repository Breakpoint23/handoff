/**
 * Pure, zero-dependency linear-time secret redaction helpers shared by
 * failure triage (`src/core/failure-triage.js`), knowledge vault sync
 * (`src/core/knowledge/vault-sync.js`), agent wiki generation
 * (`src/core/knowledge/agent-wiki.js`), and stateless MCP/HTTP operations
 * (`src/core/handoff-ops.js`).
 *
 * Invariants:
 * - Zero external or Node built-in imports.
 * - Linear-time regex patterns (no nested/ambiguous quantifiers).
 */

export const REDACT_RULES = Object.freeze([
  {
    pattern: /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  {
    pattern: /\b(Authorization\s*[:=]\s*(?:Bearer|Basic|Token)\s+)[^\s'",;]{4,500}/gi,
    replacement: '$1[REDACTED]',
  },
  {
    pattern: /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,500}/gi,
    replacement: '$1[REDACTED]',
  },
  {
    pattern: /\b([a-z][a-z0-9+.-]{1,20}:\/\/[^/\s:@'"]{1,100}:)[^/\s@'"]{1,200}(@)/gi,
    replacement: '$1[REDACTED]$2',
  },
  {
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,255}\b/g,
    replacement: '[REDACTED_TOKEN]',
  },
  {
    pattern: /\bgithub_pat_[A-Za-z0-9_]{20,255}\b/g,
    replacement: '[REDACTED_TOKEN]',
  },
  {
    pattern: /\bsk-(?:proj-|ant-[a-z0-9]{1,20}-)?[A-Za-z0-9_-]{20,255}\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  {
    pattern: /\bAIza[0-9A-Za-z_-]{30,60}\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  {
    pattern: /\bxox[baprs]-[0-9A-Za-z-]{10,100}\b/g,
    replacement: '[REDACTED_TOKEN]',
  },
  {
    pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED_AWS_KEY]',
  },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{10,500}\.[A-Za-z0-9_-]{10,500}\.[A-Za-z0-9_-]{10,500}\b/g,
    replacement: '[REDACTED_JWT]',
  },
  {
    pattern:
      /("(?:[^"\\\n]{0,60}(?:token|secret|password|passwd|api_?key|private_?key|access_?key|credential|cookie|database_url)[^"\\\n]{0,30})"\s*:\s*")[^"\\\n]{1,500}(")/gi,
    replacement: '$1[REDACTED]$2',
  },
  {
    pattern:
      /(\b[A-Za-z0-9_.-]{0,40}(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|COOKIE|DATABASE_URL)[A-Za-z0-9_.-]{0,20}\s*[:=]\s*['"]?)[^\s'",;]{4,500}/gi,
    replacement: '$1[REDACTED]',
  },
]);

/**
 * Redact credentials, tokens, private keys, auth headers, and DB URL passwords in linear time.
 */
export function redactSecrets(text) {
  if (text === null || text === undefined) return '';
  let out = String(text);
  if (!out) return '';
  for (const { pattern, replacement } of REDACT_RULES) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Return true if `text` contains any secret matched by `REDACT_RULES`.
 */
export function containsSecrets(text) {
  if (text === null || text === undefined) return false;
  const raw = String(text);
  if (!raw) return false;
  return redactSecrets(raw) !== raw;
}

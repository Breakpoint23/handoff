-- Append-only migration 006: One-Time Runner Pairing Tokens (FEAT-020)
-- Stores SHA-256 hashes of short-lived, single-use pairing tokens minted by
-- authenticated Web UI operators so host runners can pair via a 1-line command
-- without manually editing .handoff-config.json or systemd unit files.

CREATE TABLE IF NOT EXISTS runner_pairing_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  token_prefix TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT 'admin',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  redeemed_by_runner_id TEXT NOT NULL DEFAULT '',
  redeemed_by_name TEXT NOT NULL DEFAULT '',
  redeemed_ip TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_runner_pairing_tokens_created
  ON runner_pairing_tokens (created_at DESC);

CREATE INDEX IF NOT EXISTS idx_runner_pairing_tokens_expires
  ON runner_pairing_tokens (expires_at DESC);

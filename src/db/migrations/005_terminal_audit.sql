-- Append-only migration 005: Web Terminal Audit Log (FEAT-022)
-- Records every interactive Web Terminal session with operator, client IP,
-- target runner, working directory, start/end timestamps, and close reason.

CREATE TABLE IF NOT EXISTS terminal_sessions (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL DEFAULT 'admin',
  ip TEXT NOT NULL DEFAULT '',
  runner_id TEXT NOT NULL,
  project_slug TEXT NOT NULL DEFAULT '',
  cwd TEXT NOT NULL DEFAULT '',
  cols INTEGER NOT NULL DEFAULT 80,
  rows INTEGER NOT NULL DEFAULT 24,
  status TEXT NOT NULL DEFAULT 'active',
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_at TIMESTAMPTZ,
  close_reason TEXT NOT NULL DEFAULT '',
  exit_code INTEGER
);

CREATE INDEX IF NOT EXISTS idx_terminal_sessions_started_at
  ON terminal_sessions (started_at DESC);

CREATE INDEX IF NOT EXISTS idx_terminal_sessions_runner
  ON terminal_sessions (runner_id, started_at DESC);

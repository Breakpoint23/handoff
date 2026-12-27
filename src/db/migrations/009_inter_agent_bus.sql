-- Inter-Agent Bus Core (FEAT-050): idempotent partial JSONB expression indexes
-- for DB-derived provenance, correlation tracing, and per-session bus caps.

CREATE INDEX IF NOT EXISTS idx_messages_bus_correlation_id
  ON messages ((metadata->>'correlation_id'))
  WHERE metadata ? 'correlation_id';

CREATE INDEX IF NOT EXISTS idx_messages_bus_source_session_id
  ON messages ((metadata->>'source_session_id'))
  WHERE metadata ? 'source_session_id';

CREATE INDEX IF NOT EXISTS idx_sessions_bus_correlation_id
  ON agent_sessions ((metadata->>'correlation_id'))
  WHERE metadata ? 'correlation_id';

CREATE INDEX IF NOT EXISTS idx_sessions_bus_source_session_id
  ON agent_sessions ((metadata->>'source_session_id'))
  WHERE metadata ? 'source_session_id';

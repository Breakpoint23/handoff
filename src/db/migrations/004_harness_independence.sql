-- Handoff v2: Harness Independence Phase 1 (FEAT-017)
-- Adds multi-harness metadata to agent_sessions, items, and projects with full
-- backwards-compatibility for existing agy_conversation_id / chat_id rows.

ALTER TABLE agent_sessions
  ADD COLUMN IF NOT EXISTS harness TEXT NOT NULL DEFAULT 'agy';

ALTER TABLE agent_sessions
  ADD COLUMN IF NOT EXISTS external_session_id TEXT NOT NULL DEFAULT '';

-- Backfill external_session_id from legacy agy_conversation_id rows
UPDATE agent_sessions
SET external_session_id = agy_conversation_id
WHERE external_session_id = ''
  AND agy_conversation_id <> '';

CREATE INDEX IF NOT EXISTS idx_sessions_item_harness
  ON agent_sessions(item_id, harness, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_sessions_status_harness
  ON agent_sessions(status, harness, created_at ASC);

-- Track which harness owns items.chat_id for safe per-harness resume detection
ALTER TABLE items
  ADD COLUMN IF NOT EXISTS chat_harness TEXT NOT NULL DEFAULT '';

UPDATE items
SET chat_harness = 'agy'
WHERE chat_id <> ''
  AND chat_harness = '';

-- Per-project default harness & model preferences
ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS default_harness TEXT NOT NULL DEFAULT '';

ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS default_model TEXT NOT NULL DEFAULT '';

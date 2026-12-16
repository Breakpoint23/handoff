-- Append-only migration 008: Sticky Per-Chat Model/Effort Preferences & Reasoning Effort Controls (FEAT-007)
-- Adds sticky per-item/agent channel preferences (chat_pref_harness, chat_model, chat_effort)
-- and resolved reasoning_effort telemetry on agent_sessions.

ALTER TABLE items
  ADD COLUMN IF NOT EXISTS chat_pref_harness TEXT NOT NULL DEFAULT '';

ALTER TABLE items
  ADD COLUMN IF NOT EXISTS chat_model TEXT NOT NULL DEFAULT '';

ALTER TABLE items
  ADD COLUMN IF NOT EXISTS chat_effort TEXT NOT NULL DEFAULT '';

ALTER TABLE agent_sessions
  ADD COLUMN IF NOT EXISTS reasoning_effort TEXT NOT NULL DEFAULT '';

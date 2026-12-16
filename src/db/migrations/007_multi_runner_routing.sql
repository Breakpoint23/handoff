-- Append-only migration 007: Multi-Runner Ownership & Dispatch Routing (FEAT-021)
-- Adds optional preferred_runner_id on projects and target_runner_id on agent_sessions
-- so multi-runner deployments can display repo ownership clearly and route dispatches
-- automatically or to a pinned host runner.

ALTER TABLE projects
  ADD COLUMN IF NOT EXISTS preferred_runner_id TEXT NOT NULL DEFAULT '';

ALTER TABLE agent_sessions
  ADD COLUMN IF NOT EXISTS target_runner_id TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_agent_sessions_target_runner
  ON agent_sessions (target_runner_id)
  WHERE status = 'queued';

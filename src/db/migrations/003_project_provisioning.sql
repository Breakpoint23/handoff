-- Handoff v2 Migration 003: Remote VPS Project Provisioning Queue

CREATE TABLE IF NOT EXISTS project_provisions (
  id UUID PRIMARY KEY,
  project_slug TEXT NOT NULL REFERENCES projects(slug) ON DELETE CASCADE,
  runner_id TEXT REFERENCES runners(id) ON DELETE SET NULL,
  target_runner_id TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL CHECK (action IN ('create', 'clone', 'map')) DEFAULT 'create',
  status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')) DEFAULT 'queued',
  github_visibility TEXT NOT NULL CHECK (github_visibility IN ('none', 'private', 'public', 'internal')) DEFAULT 'none',
  repo_url TEXT NOT NULL DEFAULT '',
  local_path TEXT NOT NULL DEFAULT '',
  default_branch TEXT NOT NULL DEFAULT 'main',
  options JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_repo_url TEXT NOT NULL DEFAULT '',
  result_path TEXT NOT NULL DEFAULT '',
  log TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  requested_by TEXT NOT NULL DEFAULT 'user',
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_project_provisions_status_created
  ON project_provisions(status, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_project_provisions_project_created
  ON project_provisions(project_slug, created_at DESC);

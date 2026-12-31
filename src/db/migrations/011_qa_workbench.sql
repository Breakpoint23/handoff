-- Handoff v2 Migration 011: Living Functionality Tree & QA Workbench Persistence (FEAT-095)
-- Idempotent, append-only schema for QA project state, runs, deduplicated findings, and tree review comments.

CREATE TABLE IF NOT EXISTS qa_runs (
  id UUID PRIMARY KEY,
  project_slug TEXT NOT NULL REFERENCES projects(slug) ON UPDATE CASCADE ON DELETE CASCADE,
  session_id UUID REFERENCES agent_sessions(id) ON DELETE SET NULL,
  item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
  mode TEXT NOT NULL CHECK (mode IN ('bug_hunt', 'stage_qa')),
  scope_module_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  lenses JSONB NOT NULL DEFAULT '[]'::jsonb,
  head_sha TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT '',
  verdict TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  observed_tools JSONB NOT NULL DEFAULT '[]'::jsonb,
  counts JSONB NOT NULL DEFAULT '{}'::jsonb,
  coverage_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  coverage_matrix JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_qa_runs_project_created
  ON qa_runs(project_slug, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_qa_runs_session_id
  ON qa_runs(session_id);

CREATE TABLE IF NOT EXISTS qa_project_state (
  project_slug TEXT PRIMARY KEY REFERENCES projects(slug) ON UPDATE CASCADE ON DELETE CASCADE,
  runner_id TEXT NOT NULL DEFAULT '',
  head_sha TEXT NOT NULL DEFAULT '',
  default_branch TEXT NOT NULL DEFAULT 'main',
  manifest_present BOOLEAN NOT NULL DEFAULT FALSE,
  manifest_valid BOOLEAN NOT NULL DEFAULT FALSE,
  schema_version INTEGER NOT NULL DEFAULT 0,
  detected_adapter TEXT NOT NULL DEFAULT '',
  manifest_errors JSONB NOT NULL DEFAULT '[]'::jsonb,
  dangling_code_paths JSONB NOT NULL DEFAULT '[]'::jsonb,
  tree_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  changed_paths_by_module JSONB NOT NULL DEFAULT '{}'::jsonb,
  stale_unknown_base BOOLEAN NOT NULL DEFAULT FALSE,
  last_qa_sha TEXT NOT NULL DEFAULT '',
  module_qa_shas JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_qa_run_id UUID REFERENCES qa_runs(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS qa_findings (
  id UUID PRIMARY KEY,
  run_id UUID NOT NULL REFERENCES qa_runs(id) ON DELETE CASCADE,
  project_slug TEXT NOT NULL REFERENCES projects(slug) ON UPDATE CASCADE ON DELETE CASCADE,
  fingerprint TEXT NOT NULL,
  tier TEXT NOT NULL CHECK (tier IN ('blocker', 'inconvenience')),
  status TEXT NOT NULL CHECK (
    status IN ('open', 'ticket_created', 'intended_behavior', 'reverify_requested', 'dismissed', 'resolved')
  ) DEFAULT 'open',
  module_id TEXT NOT NULL DEFAULT '',
  feature_id TEXT NOT NULL DEFAULT '',
  node_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  tool TEXT NOT NULL DEFAULT '',
  route TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '',
  repro TEXT NOT NULL DEFAULT '',
  linked_item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
  triage_note TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (project_slug, fingerprint)
);

CREATE INDEX IF NOT EXISTS idx_qa_findings_project_status
  ON qa_findings(project_slug, status);

CREATE INDEX IF NOT EXISTS idx_qa_findings_project_updated
  ON qa_findings(project_slug, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_qa_findings_run_id
  ON qa_findings(run_id);

CREATE TABLE IF NOT EXISTS qa_tree_comments (
  id UUID PRIMARY KEY,
  project_slug TEXT NOT NULL REFERENCES projects(slug) ON UPDATE CASCADE ON DELETE CASCADE,
  node_id TEXT NOT NULL DEFAULT '',
  node_path TEXT NOT NULL DEFAULT '',
  comment TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'applying', 'applied', 'dismissed')) DEFAULT 'open',
  apply_item_id TEXT REFERENCES items(id) ON DELETE SET NULL,
  apply_proposal_id UUID REFERENCES proposals(id) ON DELETE SET NULL,
  applied_session_id UUID REFERENCES agent_sessions(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_qa_tree_comments_project_status
  ON qa_tree_comments(project_slug, status);

CREATE INDEX IF NOT EXISTS idx_qa_tree_comments_apply_item
  ON qa_tree_comments(apply_item_id);

CREATE INDEX IF NOT EXISTS idx_qa_tree_comments_apply_proposal
  ON qa_tree_comments(apply_proposal_id);

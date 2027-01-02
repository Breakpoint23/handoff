-- Handoff v2 Migration 013: Unified Knowledge Graph, Vault Sync Lease, Pending Writes & note_update Proposals (FEAT-115)
-- Idempotent, append-only schema migration.

CREATE TABLE IF NOT EXISTS knowledge_notes (
  path TEXT PRIMARY KEY,
  zone TEXT NOT NULL CHECK (zone IN ('daily', 'shared', 'project', 'agent', 'handoff', 'other')) DEFAULT 'shared',
  project TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  frontmatter JSONB NOT NULL DEFAULT '{}'::jsonb,
  body TEXT NOT NULL DEFAULT '',
  rev_sha TEXT NOT NULL DEFAULT '',
  last_verified_commit TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_notes_project_zone
  ON knowledge_notes (project, zone);

CREATE INDEX IF NOT EXISTS idx_knowledge_notes_updated_at
  ON knowledge_notes (updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_knowledge_notes_rev_sha
  ON knowledge_notes (rev_sha);

CREATE TABLE IF NOT EXISTS graph_nodes (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('note', 'item', 'tag', 'code', 'project', 'unresolved')) DEFAULT 'note',
  project TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  content_sha TEXT NOT NULL DEFAULT '',
  body_excerpt TEXT NOT NULL DEFAULT '',
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  search_tsv TSVECTOR GENERATED ALWAYS AS (
    setweight(to_tsvector('english'::regconfig, COALESCE(title, '')), 'A') ||
    setweight(to_tsvector('english'::regconfig, COALESCE(path, '')), 'B') ||
    setweight(to_tsvector('english'::regconfig, COALESCE(body_excerpt, '')), 'C')
  ) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_graph_nodes_search_tsv
  ON graph_nodes USING GIN (search_tsv);

CREATE INDEX IF NOT EXISTS idx_graph_nodes_project_kind
  ON graph_nodes (project, kind);

CREATE INDEX IF NOT EXISTS idx_graph_nodes_path
  ON graph_nodes (path);

CREATE TABLE IF NOT EXISTS graph_edges (
  src_id TEXT NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE,
  dst_id TEXT NOT NULL REFERENCES graph_nodes(id) ON DELETE CASCADE,
  rel_type TEXT NOT NULL,
  weight DOUBLE PRECISION NOT NULL DEFAULT 1.0 CHECK (weight >= 0),
  provenance TEXT NOT NULL DEFAULT 'parser',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (src_id, dst_id, rel_type)
);

CREATE INDEX IF NOT EXISTS idx_graph_edges_dst_id
  ON graph_edges (dst_id);

CREATE INDEX IF NOT EXISTS idx_graph_edges_rel_type
  ON graph_edges (rel_type);

CREATE INDEX IF NOT EXISTS idx_graph_edges_src_rel
  ON graph_edges (src_id, rel_type);

CREATE TABLE IF NOT EXISTS knowledge_sync_state (
  vault_id TEXT PRIMARY KEY DEFAULT 'default',
  lease_runner_id TEXT NOT NULL DEFAULT '',
  lease_expires_at TIMESTAMPTZ,
  repo_head_shas JSONB NOT NULL DEFAULT '{}'::jsonb,
  last_sync_at TIMESTAMPTZ,
  last_sync_status TEXT NOT NULL DEFAULT 'idle',
  last_error TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO knowledge_sync_state (vault_id)
VALUES ('default')
ON CONFLICT (vault_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS knowledge_pending_writes (
  id UUID PRIMARY KEY,
  note_path TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('upsert', 'delete')) DEFAULT 'upsert',
  content TEXT NOT NULL DEFAULT '',
  expected_rev_sha TEXT NOT NULL DEFAULT '',
  new_rev_sha TEXT NOT NULL DEFAULT '',
  proposal_id UUID REFERENCES proposals(id) ON DELETE SET NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'claimed', 'applied', 'failed')) DEFAULT 'pending',
  claimed_by_runner_id TEXT NOT NULL DEFAULT '',
  claimed_at TIMESTAMPTZ,
  applied_at TIMESTAMPTZ,
  error TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_knowledge_pending_writes_status_created
  ON knowledge_pending_writes (status, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_knowledge_pending_writes_note_path
  ON knowledge_pending_writes (note_path);

CREATE INDEX IF NOT EXISTS idx_knowledge_pending_writes_proposal_id
  ON knowledge_pending_writes (proposal_id);

DO $$
DECLARE
  c_name TEXT;
BEGIN
  -- Extend proposals.mode CHECK constraint (from 002_project_agents.sql) to include 'note_update'
  FOR c_name IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = ANY(con.conkey)
    WHERE rel.relname = 'proposals'
      AND con.contype = 'c'
      AND att.attname = 'mode'
  LOOP
    EXECUTE format('ALTER TABLE proposals DROP CONSTRAINT IF EXISTS %I', c_name);
  END LOOP;

  ALTER TABLE proposals
    ADD CONSTRAINT proposals_mode_check
    CHECK (mode IN ('create', 'update', 'plan', 'approval', 'merge', 'dispatch', 'note_update'));
END $$;

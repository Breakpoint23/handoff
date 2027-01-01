-- Handoff v2 Migration 012: Dedicated Per-Project QA Agent Channels & Structured QA Finding Fields (FEAT-106)
-- Idempotent, append-only schema migration.

DO $$
DECLARE
  c_name TEXT;
BEGIN
  -- Widen items.type CHECK constraint to allow 'qa_agent'
  FOR c_name IN
    SELECT con.conname
    FROM pg_constraint con
    JOIN pg_class rel ON rel.oid = con.conrelid
    JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = ANY(con.conkey)
    WHERE rel.relname = 'items'
      AND con.contype = 'c'
      AND att.attname = 'type'
  LOOP
    EXECUTE format('ALTER TABLE items DROP CONSTRAINT IF EXISTS %I', c_name);
  END LOOP;

  ALTER TABLE items
    ADD CONSTRAINT items_type_check CHECK (type IN ('bug', 'feature', 'agent', 'qa_agent'));
END $$;

-- Guarantee at most one canonical QA Agent channel per concrete project (never 'general')
CREATE UNIQUE INDEX IF NOT EXISTS idx_items_unique_qa_agent_per_project
  ON items (project_slug)
  WHERE type = 'qa_agent';

-- Backfill canonical QA-<SLUG> channels for all existing concrete projects (excluding 'general')
INSERT INTO items (id, project_slug, type, title, status, priority, labels, author, body)
SELECT
  'QA-' || UPPER(REGEXP_REPLACE(p.slug, '[^a-zA-Z0-9]+', '-', 'g')) AS id,
  p.slug,
  'qa_agent',
  p.name || ' QA Agent' AS title,
  'in_progress',
  'medium',
  '["qa_agent"]'::jsonb,
  'system',
  'Dedicated read-only QA Agent for ' || p.name || '.' AS body
FROM projects p
WHERE p.slug <> 'general'
  AND NOT EXISTS (
    SELECT 1 FROM items i WHERE i.project_slug = p.slug AND i.type = 'qa_agent'
  )
ON CONFLICT DO NOTHING;

-- Extend qa_findings with ISO/IEC/IEEE 29119-3 / Bettenburg structured defect report columns
ALTER TABLE qa_findings
  ADD COLUMN IF NOT EXISTS summary TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS expected TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS actual TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS impact TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS surface TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS suggested_priority TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS last_seen_run_id UUID REFERENCES qa_runs(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS occurrence_count INTEGER NOT NULL DEFAULT 1;

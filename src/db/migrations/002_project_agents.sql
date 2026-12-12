-- Handoff v2 Migration 002: Project & Workspace General Agents + Dispatch Proposals

DO $$
DECLARE
  c_name TEXT;
BEGIN
  -- Widen items.type CHECK constraint to allow 'agent'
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
    ADD CONSTRAINT items_type_check CHECK (type IN ('bug', 'feature', 'agent'));

  -- Widen proposals.mode CHECK constraint to allow 'dispatch'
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
    ADD CONSTRAINT proposals_mode_check CHECK (mode IN ('create', 'update', 'plan', 'approval', 'merge', 'dispatch'));
END $$;

-- Guarantee at most one canonical agent channel per project (including 'general' -> Workspace Agent)
CREATE UNIQUE INDEX IF NOT EXISTS idx_items_unique_agent_per_project
  ON items (project_slug)
  WHERE type = 'agent';

-- Backfill canonical agent channels for all existing projects
INSERT INTO items (id, project_slug, type, title, status, priority, labels, author, body)
SELECT
  CASE
    WHEN p.slug = 'general' THEN 'AGENT-WORKSPACE'
    ELSE 'AGENT-' || UPPER(REGEXP_REPLACE(p.slug, '[^a-zA-Z0-9]+', '-', 'g'))
  END AS id,
  p.slug,
  'agent',
  CASE
    WHEN p.slug = 'general' THEN 'Workspace Agent'
    ELSE p.name || ' Agent'
  END AS title,
  'in_progress',
  'medium',
  '["agent"]'::jsonb,
  'system',
  CASE
    WHEN p.slug = 'general' THEN 'Cross-project coordinator and general assistant across all mapped repositories and Handoff boards.'
    ELSE 'General coordinator and repository assistant for ' || p.name || '.'
  END AS body
FROM projects p
WHERE NOT EXISTS (
  SELECT 1 FROM items i WHERE i.project_slug = p.slug AND i.type = 'agent'
)
ON CONFLICT DO NOTHING;

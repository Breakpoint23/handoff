-- BUG-013: Strip legacy append_note update walls from canonical agent channel bodies.
-- Idempotent and strictly scoped to type = 'agent' rows; normal bug/feature rows are untouched.

UPDATE items
SET
  body = COALESCE(
    NULLIF(
      BTRIM(
        CASE
          WHEN body LIKE '### Update (%' THEN ''
          ELSE split_part(body, E'\n### Update (', 1)
        END,
        E' \t\r\n'
      ),
      ''
    ),
    'Persistent coordinator and repository assistant.'
  ),
  updated_at = NOW()
WHERE type = 'agent'
  AND (body LIKE E'%\n### Update (%' OR body LIKE '### Update (%');

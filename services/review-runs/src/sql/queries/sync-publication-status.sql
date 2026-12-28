WITH derived AS (
  SELECT CASE
           WHEN EXISTS (SELECT 1 FROM publication_steps
                        WHERE run_id = $1 AND connector_id = $2 AND status = 'disconnected')
             THEN 'disconnected'
           WHEN EXISTS (SELECT 1 FROM publication_steps
                        WHERE run_id = $1 AND connector_id = $2 AND status = 'uncertain')
             THEN 'uncertain'
           ELSE 'publishing'
         END AS to_status
)
UPDATE publications p
SET status = derived.to_status, updated_at = clock_timestamp()
FROM derived
WHERE p.run_id = $1 AND p.connector_id = $2 AND p.claim_token IS NOT NULL
  AND p.status <> derived.to_status
RETURNING OLD.status AS from_status, NEW.status AS to_status;

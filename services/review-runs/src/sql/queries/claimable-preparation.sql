SELECT p.run_id, r.workflow, p.input_version, p.input, p.attempt_count,
       p.status AS from_status
FROM preparations p
JOIN review_runs r ON r.run_id = p.run_id AND r.connector_id = p.connector_id
JOIN executions e ON e.run_id = p.run_id AND e.connector_id = p.connector_id
-- Preserve the previous status for the audit event when reclaiming uncertain input.
WHERE p.connector_id = $1 AND p.status IN ('pending', 'uncertain')
  AND p.available_at <= clock_timestamp()
  AND e.status = 'pending'
ORDER BY p.updated_at, p.run_id FOR UPDATE OF p SKIP LOCKED LIMIT 1;

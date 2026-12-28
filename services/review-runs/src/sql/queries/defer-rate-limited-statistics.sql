WITH timing AS (
  SELECT clock_timestamp() AS now, reconciliation_deadline_at
  FROM execution_statistics
  WHERE run_id = $1 AND status = 'reconciling' AND claim_token = $2
  FOR UPDATE
), decision AS (
  SELECT now,
         now + ($3::bigint * INTERVAL '1 millisecond') >= reconciliation_deadline_at AS exhausted,
         LEAST(
           now + ($3::bigint * INTERVAL '1 millisecond'),
           reconciliation_deadline_at
         ) AS next_attempt_at
  FROM timing
)
UPDATE execution_statistics AS statistics
SET status = CASE WHEN decision.exhausted THEN 'unavailable' ELSE 'pending' END,
    ingestion_status = CASE WHEN decision.exhausted THEN 'unavailable' ELSE NULL END,
    failure_code = CASE
      WHEN decision.exhausted THEN 'LANGFUSE_RATE_LIMITED'
      ELSE NULL
    END,
    next_attempt_at = decision.next_attempt_at,
    claim_token = NULL, claimed_at = NULL,
    settled_at = CASE WHEN decision.exhausted THEN decision.now ELSE NULL END,
    updated_at = decision.now
FROM decision
WHERE statistics.run_id = $1
  AND statistics.status = 'reconciling'
  AND statistics.claim_token = $2
RETURNING statistics.status;

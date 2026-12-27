import type { PoolClient } from 'pg'

/** Both terminal preparation failure and final lease expiry skip execution in the same
 * transaction as publication abandonment. A submitted execution must never be skipped. */
export async function skipPendingExecution(
  client: Pick<PoolClient, 'query'>,
  connectorId: string,
  runId: string
): Promise<boolean> {
  const result = await client.query(
    `UPDATE executions SET status = 'skipped',
       failure_code = NULL, failure_message = NULL,
       finished_at = clock_timestamp(),
       observed_at = clock_timestamp(), updated_at = clock_timestamp()
     WHERE run_id = $1 AND connector_id = $2 AND status = 'pending'`,
    [runId, connectorId]
  )
  return result.rowCount === 1
}

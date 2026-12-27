// One cross-axis transition shared by the stores: conclude a publication that can never publish.
//
// It lives in its own module because it is neither a preparation nor an execution concern, yet
// both of those axes trigger it when they prove the Execution will produce no result. Putting it in
// `publication-store.ts` would make `preparation-store.ts` import the publication store, breaking
// the rule that single-axis stores do not depend on each other. The composition root constructs
// those stores, while this small transaction helper lets each cross-axis caller share the state
// change without importing a sibling store.
import type { PoolClient } from 'pg'

import type { PublicationStatus } from '../shapes.js'

/** Converge a publication that has not concluded yet to `skipped`, in the caller's transaction.
 *
 * Three paths reach this: a preparation failure that proves the Execution was never called, an
 * execution failure found while polling, and a rejected submission replay. Each owns a different
 * trigger and writes its own audit event, but the state change itself is identical, so it lives
 * here rather than as a copy in each store. Taking the `client` keeps it in the caller's
 * transaction: the publication snapshot and that caller's other axis writes stay atomic.
 *
 * `publishing` is converged as well as `pending`. The normal path cannot leave a publication in
 * flight while execution is conclusively failed, but a replay or a forced repair can; with no
 * writer left, `complete` and `fail` both require the claim token, so the row would strand
 * forever. Clearing the token is what fences the old publisher out.
 *
 * Returns the status the row had before being skipped, or null when it was already concluded (in
 * which case nothing changes and the caller records no publication event). */
export async function abandonInFlightPublication(
  client: Pick<PoolClient, 'query'>,
  connectorId: string,
  runId: string
): Promise<PublicationStatus | null> {
  await client.query(
    `UPDATE input_bundle_candidates SET status = 'abandoned', updated_at = clock_timestamp()
     WHERE run_id = $1 AND connector_id = $2 AND status IN ('reserved', 'present')`,
    [runId, connectorId]
  )
  const result = await client.query<{ from_status: PublicationStatus }>(
    `UPDATE publications p
     SET status = 'skipped', claim_token = NULL, claimed_at = NULL,
         finished_at = clock_timestamp(),
         failure_code = NULL, failure_message = NULL, updated_at = clock_timestamp()
     WHERE run_id = $1 AND connector_id = $2 AND status IN ('pending', 'publishing')
     RETURNING OLD.status AS from_status`,
    [runId, connectorId]
  )
  const fromStatus = result.rows[0]?.from_status ?? null
  // A step left `running` with a claim token whose publication no longer exists would read as
  // "someone owns this work" forever: `requirePublicationStepClaim` would never be attempted
  // again, and an operator debugging the row would look for an owner that is gone. The step's
  // status is kept deliberately - it records how far the step got.
  if (fromStatus !== null) {
    await client.query(
      `UPDATE publication_steps SET claimed_by = NULL, updated_at = clock_timestamp()
       WHERE run_id = $1 AND connector_id = $2 AND claimed_by IS NOT NULL`,
      [runId, connectorId]
    )
  }
  return fromStatus
}

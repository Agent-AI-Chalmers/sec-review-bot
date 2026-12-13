// Claims publication ownership only when the execution result is publishable and no publication
// step is parked. Claiming transfers ownership without settling step uncertainty.
// Step-level writes remain in `PublicationStore`.
import crypto from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { Database } from '../database/database.js'

import { transaction } from '../database/transaction.js'
import type { PublicationStatus, PublicationWork } from '../shapes.js'
import { appendEvent } from './review-run-events.js'
import { PUBLICATION_WORK_SELECT, rowToRecord, type ReviewRunRow } from './run-record-projection.js'

const CLAIM_WAIT_INTERVAL_MS = 250

// $2 is the lease duration in both the queue scan and the guarded update.
const CLAIMABLE = `e.status = 'succeeded' AND jsonb_typeof(e.workflow_result) <> 'null'
  AND NOT EXISTS (SELECT 1 FROM publication_steps s
    WHERE s.run_id = p.run_id AND s.connector_id = p.connector_id
      AND s.status = 'disconnected')
  AND (p.status = 'pending' OR
    (p.status IN ('publishing', 'uncertain')
      AND p.claimed_at <= clock_timestamp()-($2*INTERVAL '1 millisecond')))`

export class PublicationClaimStore {
  /** The pool, guarded by the database's readiness check. */
  protected get pool(): Pool {
    return this.database.pool()
  }

  constructor(
    private readonly database: Database,
    private readonly connectorId: string,
    private readonly claimTimeoutMs: number
  ) {}

  /** Claim one known run once its execution has a non-null result and its lease is available. */
  async claim(runId: string): Promise<string | null> {
    return await transaction(this.pool, async (client) => {
      // Read steps in a statement after acquiring the publication lock. If we
      // waited for a step writer, the UPDATE needs a fresh READ COMMITTED snapshot.
      const previous = await client.query<{ status: PublicationStatus }>(
        `SELECT status FROM publications
         WHERE run_id = $1 AND connector_id = $2 FOR UPDATE`,
        [runId, this.connectorId]
      )
      const prior = previous.rows[0]
      if (prior === undefined) {
        return null
      }
      return await this.claimLocked(client, runId, prior.status)
    })
  }

  /** Claim the next publishable run, optionally polling until the bounded wait elapses. */
  async claimNext(waitMs = 0): Promise<PublicationWork | null> {
    const boundedWaitMs = Number.isFinite(waitMs) && waitMs > 0 ? Math.min(waitMs, 30_000) : 0
    const deadline = Date.now() + boundedWaitMs
    for (;;) {
      const work = await this.claimNextOnce()
      if (work !== null || Date.now() >= deadline) {
        return work
      }
      await new Promise((resolve) => setTimeout(resolve, CLAIM_WAIT_INTERVAL_MS))
    }
  }

  private async claimNextOnce(): Promise<PublicationWork | null> {
    return await transaction(this.pool, async (client) => {
      const candidate = await client.query<{
        run_id: string
        status: PublicationStatus
      }>(
        `SELECT p.run_id, p.status
         FROM publications p
         JOIN executions e ON e.run_id = p.run_id AND e.connector_id = p.connector_id
         WHERE p.connector_id = $1
           AND ${CLAIMABLE}
         ORDER BY p.updated_at
         FOR UPDATE OF p SKIP LOCKED
         LIMIT 1`,
        [this.connectorId, this.claimTimeoutMs]
      )
      const candidateRow = candidate.rows[0]
      if (candidateRow === undefined) {
        return null
      }
      const runId = candidateRow.run_id
      const token = await this.claimLocked(client, runId, candidateRow.status)
      if (token === null) {
        throw new Error(`Publication work changed while being claimed: ${runId}`)
      }
      const result = await client.query<ReviewRunRow & Pick<PublicationWork, 'workflow_result'>>(
        `${PUBLICATION_WORK_SELECT}
         WHERE r.run_id = $1 AND r.connector_id = $2`,
        [runId, this.connectorId]
      )
      const row = result.rows[0]
      if (row === undefined || row.workflow_result === null || row.workflow_result === undefined) {
        throw new Error(`Claimed publication work is incomplete: ${runId}`)
      }
      return {
        ...rowToRecord(row),
        workflow_result: row.workflow_result,
        claim_token: token
      }
    })
  }

  // Both selectors hold the publication lock. Recheck eligibility in a fresh statement
  // so a step writer that committed while we waited cannot leave a stale claim decision.
  private async claimLocked(
    client: PoolClient,
    runId: string,
    fromStatus: PublicationStatus
  ): Promise<string | null> {
    const token = crypto.randomUUID()
    const result = await client.query<{ to_status: PublicationStatus }>(
      `UPDATE publications p
       SET status = CASE WHEN EXISTS (
             SELECT 1 FROM publication_steps s
             WHERE s.run_id = p.run_id AND s.connector_id = p.connector_id
               AND s.status = 'uncertain'
           ) THEN 'uncertain' ELSE 'publishing' END,
           claim_token = $3,
           claimed_at = clock_timestamp(),
           started_at = COALESCE(p.started_at, clock_timestamp()),
           failure_code = NULL, failure_message = NULL,
           updated_at = clock_timestamp()
       FROM executions e
       WHERE p.connector_id = $1 AND p.run_id = $4 AND p.status = $5
         AND e.run_id = p.run_id AND e.connector_id = p.connector_id
         AND ${CLAIMABLE}
       RETURNING p.status AS to_status`,
      [this.connectorId, this.claimTimeoutMs, token, runId, fromStatus]
    )
    const claimed = result.rows[0]
    if (claimed === undefined) {
      return null
    }
    await appendEvent(client, {
      runId,
      connectorId: this.connectorId,
      axis: 'publication',
      fromStatus,
      toStatus: claimed.to_status,
      reasonCode:
        fromStatus === 'publishing' || fromStatus === 'uncertain'
          ? 'PUBLICATION_LEASE_EXPIRED'
          : null
    })
    return token
  }
}

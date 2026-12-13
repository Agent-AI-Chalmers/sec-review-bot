// Owns publication lease renewal, completion, failure, and step progress.
// PublicationClaimStore selects work across execution and publication axes.
import { Pool, type PoolClient } from 'pg'
import type { Database } from '../database/database.js'

import { transaction } from '../database/transaction.js'
import { DeterministicReviewRunError, PUBLICATION_STEP_ERROR_CODES } from '../errors.js'
import type { PublicationStatus, PublicationStepRecord } from '../shapes.js'
import { appendEvent, type AppendEventFields } from './review-run-events.js'
import { queueRunNotice, supersedeRunAttentionNotices } from './run-notices.js'

/** Step writes lock the publication row before reading or changing steps.
 *
 * withOwnedPublication checks the token under SELECT ... FOR UPDATE. This serializes step writes
 * with takeover and publication conclusion; UPDATE ... FROM alone would only read an ownership
 * snapshot and could allow a step write after another transaction released the publication.
 * Under the publication lock, step reads need no additional row locks.
 *
 * Step changes, derived axis changes, and their events commit in the same transaction. Events
 * use the stored previous status, including when a write accepts several source states.
 * To verify serialization, hold a publication update open on a second connection and assert
 * that a step write waits, then rejects a token released by that transaction.
 */

/** States whose current token may authorize step writes and lease renewal.
 * Uncertain and disconnected steps preserve the owner. Only disconnected blocks overall conclusion.
 */
const OWNED_PUBLICATION_STATUSES: readonly PublicationStatus[] = [
  'publishing',
  'uncertain',
  'disconnected'
]

/** A disconnected publication requires an operator decision before overall conclusion. */
const CONCLUDABLE_PUBLICATION_STATUSES: readonly PublicationStatus[] = ['publishing', 'uncertain']

/** Claims spend the write budget, including attempts whose owner dies before reporting.
 * Exhaustion requires remote reconciliation before the step can be concluded.
 */
const MAX_PUBLICATION_STEP_ATTEMPTS = 3
/** Failed remote lookups that leave a step unresolved; operator resume resets this budget. */
const MAX_PUBLICATION_STEP_UNRESOLVED_RECOVERIES = 3

/** Project the strongest step state onto an owned publication: disconnected, uncertain,
 * otherwise publishing. Preserve the token so its owner can continue permitted step work.
 * Overall completion and failure are separate owner decisions.
 */
async function derivePublicationStatus(
  client: PoolClient,
  connectorId: string,
  runId: string
): Promise<void> {
  const result = await client.query<{
    from_status: string
    to_status: string
  }>(
    `
    WITH previous AS (
      SELECT run_id, status FROM publications
      WHERE run_id = $1 AND connector_id = $2
        AND status = ANY($3::text[])
      FOR UPDATE
    ),
    -- The axis reports the strongest step-level uncertainty. When no step is in either state, an
    -- axis that had been reporting one returns to publishing: the claim is still held, and the
    -- publisher carries on with the steps that remain. A step whose reconciliation ran out
    -- outranks an uncertain one, because that is what an operator queue has to surface.
    derived AS (
      SELECT p.run_id, p.status AS from_status,
             CASE
               WHEN EXISTS (SELECT 1 FROM publication_steps s
                            WHERE s.run_id = p.run_id AND s.connector_id = p.connector_id
                              AND s.status = 'disconnected') THEN 'disconnected'
               WHEN EXISTS (SELECT 1 FROM publication_steps s
                            WHERE s.run_id = p.run_id AND s.connector_id = p.connector_id
                              AND s.status = 'uncertain') THEN 'uncertain'
               WHEN p.status IN ('uncertain', 'disconnected') THEN 'publishing'
               ELSE p.status
             END AS to_status
      FROM publications p
      JOIN previous ON previous.run_id = p.run_id
    )
    UPDATE publications p
    SET status = derived.to_status, updated_at = clock_timestamp()
    FROM derived
    WHERE p.run_id = derived.run_id
      -- Only a real change is a transition, and only a transition is audited below.
      AND derived.from_status <> derived.to_status
    RETURNING derived.from_status, p.status AS to_status
  `,
    [runId, connectorId, OWNED_PUBLICATION_STATUSES]
  )
  const changed = result.rows[0]
  if (changed === undefined) {
    return
  }
  // The axis moved because of what a step did, and the audit log records every other transition
  // for the same reason: an axis state that changed with no event would make the timeline lie.
  const eventId = await appendEvent(client, {
    runId,
    connectorId,
    axis: 'publication',
    fromStatus: changed.from_status,
    toStatus: changed.to_status
  })
  if (changed.to_status === 'disconnected') {
    // A disconnected publication has stopped automatic recovery without establishing whether
    // its GitHub side effect happened. That is an attention condition, not a failure. Keeping it
    // in the same transaction as the transition means a crashed coordinator cannot park work
    // without also leaving the connector something durable to tell the operator.
    await queueRunNotice(client, {
      runId,
      connectorId,
      sourceEventId: eventId,
      kind: 'attention',
      axis: 'publication',
      reasonCode: 'PUBLICATION_RECOVERY_EXHAUSTED'
    })
  }
}

export class PublicationStore {
  /** The pool, guarded by the database's readiness check. */
  protected get pool(): Pool {
    return this.database.pool()
  }

  constructor(
    private readonly database: Database,
    private readonly connectorId: string,
    private readonly claimTimeoutMs: number
  ) {}

  heartbeatIntervalMs(): number {
    return Math.max(100, Math.min(30_000, Math.floor(this.claimTimeoutMs / 3)))
  }

  /** Renew the lease of a publication this owner holds.
   *
   * All three actively-owned states renew: `publishing` is normal progress, `uncertain` means the
   * owner is reconciling a step, and `disconnected` means automatic recovery stopped pending an
   * operator decision. Those step states preserve the current token. Lease expiry permits
   * takeover; renewal still succeeds until the token is replaced or released. */
  async renewClaim(runId: string, token: string): Promise<boolean> {
    const result = await this.pool.query(
      `UPDATE publications SET claimed_at = clock_timestamp(), updated_at = clock_timestamp()
       WHERE run_id = $1 AND connector_id = $2
           AND status = ANY($4::text[]) AND claim_token = $3`,
      [runId, this.connectorId, token, OWNED_PUBLICATION_STATUSES]
    )
    return result.rowCount === 1
  }

  /** Hand a publication back to automatic recovery, on an operator's decision.
   *
   * A publication is excluded from every claim while any step is `disconnected`
   * (`PublicationClaimStore.claim`/`claimNext`), which is correct for automation: the step's
   * remote outcome is unknown, so re-running it unsupervised could duplicate a side effect. It
   * also means nothing can ever retry the run, so an operator needs a way to hand the work back.
   *
   * The parked steps become fresh pending work, but this operation does not claim them. The
   * normal publication selector must perform the execution-axis checks and return the claim token
   * to the publisher that will actually use it. */
  async resumeDisconnectedOn(client: PoolClient, runId: string): Promise<boolean> {
    const result = await client.query<{ from_status: string }>(
      `UPDATE publications p
       SET status = 'pending', claim_token = NULL, claimed_at = NULL,
           updated_at = clock_timestamp()
       WHERE run_id = $1 AND connector_id = $2 AND status = 'disconnected'
       RETURNING OLD.status AS from_status`,
      [runId, this.connectorId]
    )
    const row = result.rows[0]
    if (row === undefined) {
      return false
    }
    // Refresh both budgets for disconnected steps; leave successful steps untouched.
    // Each operator resume is audited and grants another recovery cycle without a lifetime cap.
    const resumedSteps = await client.query<{ step_key: string }>(
      `UPDATE publication_steps
       SET status = 'pending', claimed_by = NULL, attempt_count = 0, unresolved_recovery_count = 0,
           updated_at = clock_timestamp()
       WHERE run_id = $1 AND connector_id = $2 AND status = 'disconnected'
       RETURNING step_key`,
      [runId, this.connectorId]
    )
    await appendEvent(client, {
      runId,
      connectorId: this.connectorId,
      axis: 'publication',
      fromStatus: row.from_status,
      toStatus: 'pending',
      reasonCode: 'PUBLICATION_RESUMED_BY_OPERATOR'
    })
    for (const step of resumedSteps.rows.toSorted((a, b) => a.step_key.localeCompare(b.step_key))) {
      await this.appendStepEvent(client, runId, step.step_key, {
        fromStatus: 'disconnected',
        toStatus: 'pending',
        reasonCode: 'PUBLICATION_RESUMED_BY_OPERATOR'
      })
    }
    await supersedeRunAttentionNotices(client, {
      runId,
      connectorId: this.connectorId,
      axis: 'publication'
    })
    return true
  }

  async complete(runId: string, token: string): Promise<boolean> {
    return await transaction(this.pool, async (client) => {
      const result = await client.query<{ from_status: string }>(
        `WITH previous AS (
           SELECT run_id, status FROM publications
           WHERE run_id = $1 AND connector_id = $2
             AND status = ANY($4::text[]) AND claim_token = $3
           FOR UPDATE
         )
         UPDATE publications p SET status = 'published', claim_token = NULL, claimed_at = NULL,
           finished_at = clock_timestamp(),
           failure_code = NULL, failure_message = NULL, updated_at = clock_timestamp()
         FROM previous
         WHERE p.run_id = previous.run_id
           AND NOT EXISTS (SELECT 1 FROM publication_steps
             WHERE run_id = $1 AND connector_id = $2 AND status <> 'succeeded')
         RETURNING previous.status AS from_status`,
        [runId, this.connectorId, token, CONCLUDABLE_PUBLICATION_STATUSES]
      )
      const completed = result.rows[0]
      if (completed === undefined) {
        return false
      }
      await appendEvent(client, {
        runId,
        connectorId: this.connectorId,
        axis: 'publication',
        fromStatus: completed.from_status,
        toStatus: 'published'
      })
      return true
    })
  }

  /** Record a publication failure.
   *
   * Only a terminal failure ends the phase, so only it writes `finished_at`; a retryable failure
   * returns the row to `pending` to be claimed again, and clearing the end keeps "this phase has
   * not finished" true. */
  async fail(
    runId: string,
    token: string,
    error: { code?: string | null; message: string },
    options: { retry: boolean }
  ): Promise<boolean> {
    const toStatus = options.retry ? 'pending' : 'failed'
    return await transaction(this.pool, async (client) => {
      // Only CONCLUDABLE_PUBLICATION_STATUSES may conclude; a refused `disconnected` axis returns
      // false, which the caller already treats as nothing committed.
      const result = await client.query<{ from_status: string }>(
        `UPDATE publications p SET status = $4, claim_token = NULL, claimed_at = NULL, failure_code = $5,
           failure_message = $6,
           finished_at = CASE WHEN $4 = 'failed' THEN clock_timestamp() ELSE NULL END,
           updated_at = clock_timestamp()
         WHERE run_id = $1 AND connector_id = $2
           AND status = ANY($7::text[]) AND claim_token = $3
         RETURNING OLD.status AS from_status`,
        [
          runId,
          this.connectorId,
          token,
          toStatus,
          error.code ?? null,
          error.message,
          CONCLUDABLE_PUBLICATION_STATUSES
        ]
      )
      const failed = result.rows[0]
      if (failed === undefined) {
        return false
      }
      // A terminal publication failure ends the run, and this is the only place it is concluded,
      // so the requester is told about it here.
      const publicationEventId = await appendEvent(client, {
        runId,
        connectorId: this.connectorId,
        axis: 'publication',
        fromStatus: failed.from_status,
        toStatus,
        reasonCode: error.code ?? null
      })
      if (toStatus === 'failed') {
        await queueRunNotice(client, {
          runId,
          connectorId: this.connectorId,
          sourceEventId: publicationEventId,
          kind: 'failure',
          axis: 'publication',
          reasonCode: error.code ?? null
        })
      }
      return true
    })
  }

  async initializePublicationSteps(
    runId: string,
    token: string,
    stepKeys: string[]
  ): Promise<void> {
    const uniqueKeys = [...new Set(stepKeys)].sort()
    if (uniqueKeys.length !== stepKeys.length) {
      throw new DeterministicReviewRunError(
        `Publication ${runId} contains duplicate step keys.`,
        PUBLICATION_STEP_ERROR_CODES.set_duplicate
      )
    }
    const owned = await this.withOwnedPublication(runId, token, false, async (client) => {
      const existing = await client.query<{ step_key: string }>(
        `
        SELECT step_key FROM publication_steps
        WHERE run_id = $1 AND connector_id = $2
        ORDER BY step_key
      `,
        [runId, this.connectorId]
      )
      if (existing.rowCount === 0) {
        for (const stepKey of uniqueKeys) {
          await client.query(
            `
            INSERT INTO publication_steps (connector_id, run_id, step_key, status)
            VALUES ($1, $2, $3, 'pending')
          `,
            [this.connectorId, runId, stepKey]
          )
          // A step's creation is recorded like an axis' admission: `null -> pending`, so the log
          // shows every step that existed, including one that was never attempted.
          await this.appendStepEvent(client, runId, stepKey, {
            fromStatus: null,
            toStatus: 'pending'
          })
        }
        return true
      }
      // The stored set is the run's step set: it was fixed by the claim that created it, and every
      // later pass over this run - a takeover after an expired lease, an operator resume - is a
      // repeat of the same publication, not a fresh one. It must derive the same set: adding a
      // step would publish an unrecorded side effect, while omitting one would leave stored work
      // that this publisher never attempts and can never complete.
      const persisted = existing.rows.map((row) => row.step_key).sort()
      if (JSON.stringify(persisted) !== JSON.stringify(uniqueKeys)) {
        throw new DeterministicReviewRunError(
          `Publication step set changed for run ${runId}.`,
          PUBLICATION_STEP_ERROR_CODES.set_changed
        )
      }
      return true
    })
    if (!owned) {
      throw new Error(`Publication claim was lost before steps were initialized: ${runId}`)
    }
  }

  async listPublicationSteps(runId: string): Promise<PublicationStepRecord[]> {
    const result = await this.pool.query<
      Omit<PublicationStepRecord, 'last_attempt_at'> & {
        last_attempt_at: Date | null
      }
    >(
      `
      SELECT step_key, status, attempt_count, last_attempt_at, unresolved_recovery_count,
             remote_object_id, remote_object_url, failure_code, failure_message
      FROM publication_steps
      WHERE run_id = $1 AND connector_id = $2
      ORDER BY step_key
    `,
      [runId, this.connectorId]
    )
    // `last_attempt_at` is a timestamptz, which node-pg hands back as a Date; the contract
    // declares it a date-time string like every other timestamp on the read surface.
    return result.rows.map((row) => ({
      ...row,
      last_attempt_at: row.last_attempt_at?.toISOString() ?? null
    }))
  }

  /** Record one publication step transition on this connector's audit trail. */
  private async appendStepEvent(
    client: PoolClient,
    runId: string,
    stepKey: string,
    transition: Pick<AppendEventFields, 'fromStatus' | 'toStatus' | 'reasonCode'>
  ): Promise<void> {
    await appendEvent(client, {
      axis: 'publication',
      runId,
      connectorId: this.connectorId,
      stepKey,
      ...transition
    })
  }

  /** Run a step write inside a transaction that first locks the publication this token owns.
   *
   * This is the only way to write `publication_steps` under a claim token: the lock is what makes
   * the step write and a concurrent publication conclusion serialise (see the module note), and
   * what lets step reads skip their own `FOR UPDATE`. Answers `notOwned` without running `write`
   * when the token no longer owns the publication. */
  private async withOwnedPublication<T>(
    runId: string,
    token: string,
    notOwned: T,
    write: (client: PoolClient) => Promise<T>
  ): Promise<T> {
    return await transaction(this.pool, async (client) => {
      const owner = await client.query(
        `SELECT 1 FROM publications
         WHERE run_id = $1 AND connector_id = $2
           -- Ownership is the token. uncertain and disconnected describe what a step is doing,
           -- not who may act: the publisher holding the claim must still be able to settle the
           -- very step that put the axis in that state.
           AND status = ANY($4::text[]) AND claim_token = $3
         FOR UPDATE`,
        [runId, this.connectorId, token, OWNED_PUBLICATION_STATUSES]
      )
      if (owner.rowCount !== 1) {
        return notOwned
      }
      return await write(client)
    })
  }

  private async claimPublicationStep(
    runId: string,
    token: string,
    stepKey: string
  ): Promise<boolean> {
    // Reclaiming a running step starts another attempt. The connector still has to
    // reconcile the previous owner's remote effect before issuing a new one.
    return await this.withOwnedPublication(runId, token, false, async (client) => {
      const result = await client.query<{ from_status: PublicationStepRecord['status'] }>(
        `
        UPDATE publication_steps s
        SET status = 'running', claimed_by = $3, attempt_count = s.attempt_count+1,
            last_attempt_at = clock_timestamp(), updated_at = clock_timestamp()
        WHERE s.run_id = $1 AND s.connector_id = $2 AND s.step_key = $4
          AND s.attempt_count + 1 <= $5
          AND (s.status IN ('pending', 'failed')
            OR (s.status = 'running' AND s.claimed_by IS DISTINCT FROM $3::uuid))
        RETURNING OLD.status AS from_status
      `,
        [runId, this.connectorId, token, stepKey, MAX_PUBLICATION_STEP_ATTEMPTS]
      )
      const claimed = result.rows[0]
      if (claimed === undefined) {
        return false
      }
      await this.appendStepEvent(client, runId, stepKey, {
        fromStatus: claimed.from_status,
        toStatus: 'running'
      })
      return true
    })
  }

  async requirePublicationStepClaim(runId: string, token: string, stepKey: string): Promise<void> {
    if (await this.claimPublicationStep(runId, token, stepKey)) {
      return
    }

    // Recheck ownership after the failed claim. Commit any uncertainty and its audit
    // event before reporting exhaustion to the connector for remote reconciliation.
    const exhausted = await this.withOwnedPublication(runId, token, false, async (client) => {
      const needsReconciliation = await this.markExhaustedStepUncertain(client, runId, stepKey)
      await derivePublicationStatus(client, this.connectorId, runId)
      return needsReconciliation
    })
    if (exhausted) {
      throw new DeterministicReviewRunError(
        `Publication step ${stepKey} has no attempts left; reconcile the remote effect before concluding it.`,
        PUBLICATION_STEP_ERROR_CODES.retry_exhausted
      )
    }
    throw new DeterministicReviewRunError(
      `Publication step is not claimable: ${stepKey}`,
      PUBLICATION_STEP_ERROR_CODES.not_claimable
    )
  }

  private async markExhaustedStepUncertain(
    client: PoolClient,
    runId: string,
    stepKey: string
  ): Promise<boolean> {
    const params = [runId, this.connectorId, stepKey, MAX_PUBLICATION_STEP_ATTEMPTS]
    const moved = await client.query<{ from_status: 'running' | 'failed' }>(
      `UPDATE publication_steps
       SET status = 'uncertain', claimed_by = NULL, updated_at = clock_timestamp()
       WHERE run_id = $1 AND connector_id = $2 AND step_key = $3
         AND status IN ('failed', 'running') AND attempt_count >= $4
       RETURNING OLD.status AS from_status`,
      params
    )
    const transition = moved.rows[0]
    if (transition) {
      await this.appendStepEvent(client, runId, stepKey, {
        fromStatus: transition.from_status,
        toStatus: 'uncertain'
      })
      return true
    }

    // A repeated claim still needs reconciliation, but must not log the same transition twice.
    const existing = await client.query(
      `SELECT 1 FROM publication_steps
       WHERE run_id = $1 AND connector_id = $2 AND step_key = $3
         AND status = 'uncertain' AND attempt_count >= $4`,
      params
    )
    return existing.rowCount === 1
  }

  /** Conclude an exhausted step after the connector has checked the remote system.
   *
   * `published` records the side effect the connector found: the step becomes `succeeded` with
   * the same remote reference a live completion would have written, so the publication can still
   * finish. `absent` records that the connector looked and found nothing; only then does the step
   * become `terminal_failed`.
   *
   * Both answers are writes because both end the step, and both are fenced the same way: the
   * caller must still own the publication and the step must still be exhausted and un-terminated.
   * Replacing the publication token on takeover prevents the previous owner from concluding
   * a step the new owner is reconciling; lease expiry alone does not invalidate the token. */
  async settleExhaustedPublicationStep(
    runId: string,
    token: string,
    stepKey: string,
    outcome: { found: true; remote: { id?: string | null; url?: string | null } } | { found: false }
  ): Promise<boolean> {
    return await this.withOwnedPublication(runId, token, false, async (client) => {
      // Both answers share one guard and one parameter prefix: $1-$3 name the step and $4 is the
      // attempt ceiling, so the two statements cannot drift apart on what "still exhausted" means.
      const exhaustedStep = `WHERE run_id = $1 AND connector_id = $2 AND step_key = $3
              AND status = 'uncertain' AND attempt_count >= $4`
      const stepParams = [runId, this.connectorId, stepKey, MAX_PUBLICATION_STEP_ATTEMPTS]
      const result = outcome.found
        ? await client.query(
            `
            UPDATE publication_steps
            SET status = 'succeeded', claimed_by = NULL, remote_object_id = $5,
                remote_object_url = $6, failure_code = NULL, failure_message = NULL,
                updated_at = clock_timestamp()
            ${exhaustedStep}
          `,
            [...stepParams, outcome.remote.id ?? null, outcome.remote.url ?? null]
          )
        : await client.query(
            `
            UPDATE publication_steps
            SET status = 'terminal_failed', claimed_by = NULL, updated_at = clock_timestamp()
            ${exhaustedStep}
          `,
            stepParams
          )
      if (result.rowCount !== 1) {
        return false
      }
      await this.appendStepEvent(client, runId, stepKey, {
        fromStatus: 'uncertain',
        toStatus: outcome.found ? 'succeeded' : 'terminal_failed'
      })
      // Settling is what clears a step-level uncertainty, so the axis has to follow it back.
      await derivePublicationStatus(client, this.connectorId, runId)
      return true
    })
  }

  async completePublicationStep(
    runId: string,
    token: string,
    stepKey: string,
    remote: { id?: string | null; url?: string | null } = {}
  ): Promise<boolean> {
    // Every step commit checks the current publication token, so a previous owner cannot
    // record remote data after takeover or release.
    return await this.withOwnedPublication(runId, token, false, async (client) => {
      const result = await client.query(
        `
        UPDATE publication_steps s
        SET status = 'succeeded', claimed_by = NULL,
            remote_object_id = $4, remote_object_url = $5,
            failure_code = NULL, failure_message = NULL, updated_at = clock_timestamp()
        WHERE s.run_id = $1 AND s.connector_id = $2 AND s.step_key = $3 AND s.status = 'running'
      `,
        [runId, this.connectorId, stepKey, remote.id ?? null, remote.url ?? null]
      )
      if (result.rowCount !== 1) {
        return false
      }
      await this.appendStepEvent(client, runId, stepKey, {
        fromStatus: 'running',
        toStatus: 'succeeded'
      })
      return true
    })
  }

  async failPublicationStep(
    runId: string,
    token: string,
    stepKey: string,
    error: { code?: string | null; message: string },
    options: { retry?: boolean; expectedUnresolvedRecoveryCount?: number } = {}
  ): Promise<boolean> {
    const expected = options.expectedUnresolvedRecoveryCount
    return await this.withOwnedPublication(runId, token, false, async (client) => {
      // A lost response may be retried after the step has already parked. Check the
      // reported count before applying the status guard so retries spend no extra budget.
      if (expected !== undefined) {
        const recorded = await client.query(
          `SELECT 1 FROM publication_steps
           WHERE run_id = $1 AND connector_id = $2 AND step_key = $3
             AND unresolved_recovery_count > $4`,
          [runId, this.connectorId, stepKey, expected]
        )
        if (recorded.rowCount === 1) {
          return true
        }
      }

      const moved = await this.recordStepFailure(client, runId, stepKey, error, options)
      if (!moved) {
        return false
      }

      await this.appendStepEvent(client, runId, stepKey, {
        fromStatus: moved.from_status,
        toStatus: moved.to_status,
        reasonCode: error.code ?? null
      })
      // A disconnected step parks the axis. Terminal failure ends only this step.
      await derivePublicationStatus(client, this.connectorId, runId)
      return true
    })
  }

  private async recordStepFailure(
    client: PoolClient,
    runId: string,
    stepKey: string,
    error: { code?: string | null; message: string },
    options: { retry?: boolean; expectedUnresolvedRecoveryCount?: number }
  ) {
    // Only an explicit retry of an uncertain step spends a remote lookup attempt.
    // An omitted retry flag records a normal failure. Explicit false ends the step.
    const result = await client.query<{
      from_status: PublicationStepRecord['status']
      to_status: PublicationStepRecord['status']
    }>(
      `UPDATE publication_steps
       SET failure_code = $4, failure_message = $5, claimed_by = NULL,
           status = CASE
             WHEN status = 'uncertain' AND $6 IS TRUE THEN
               CASE WHEN unresolved_recovery_count + 1 >= $7 THEN 'disconnected' ELSE 'uncertain' END
             WHEN $6 IS FALSE THEN 'terminal_failed'
             ELSE 'failed'
           END,
           unresolved_recovery_count = unresolved_recovery_count +
             CASE WHEN status = 'uncertain' AND $6 IS TRUE THEN 1 ELSE 0 END,
           updated_at = clock_timestamp()
       WHERE run_id = $1 AND connector_id = $2 AND step_key = $3
         AND status IN ('running', 'uncertain')
         AND ($8::integer IS NULL OR unresolved_recovery_count = $8)
       RETURNING OLD.status AS from_status, NEW.status AS to_status`,
      [
        runId,
        this.connectorId,
        stepKey,
        error.code ?? null,
        error.message,
        options.retry ?? null,
        MAX_PUBLICATION_STEP_UNRESOLVED_RECOVERIES,
        options.expectedUnresolvedRecoveryCount ?? null
      ]
    )
    return result.rows[0]
  }
}

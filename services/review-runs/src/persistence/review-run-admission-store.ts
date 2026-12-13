// Owns admission of a durable run aggregate: the trunk, all three lifecycle axes, the initial
// preparation claim, initial events, and ingress-key idempotency.
import crypto from 'node:crypto'

import type { Pool, PoolClient } from 'pg'

import type { Database } from '../database/database.js'
import { transaction } from '../database/transaction.js'
import type { CreateReviewRunArgs, ReviewRunAdmission, ReviewRunRecord } from '../shapes.js'
import { appendEvent } from './review-run-events.js'
import {
  RUN_SELECT,
  findRunRecord,
  rowToRecord,
  type ReviewRunRow
} from './run-record-projection.js'

type IdempotentAdmissionArgs = CreateReviewRunArgs &
  Required<Pick<CreateReviewRunArgs, 'ingress_kind' | 'ingress_key'>>

const INGRESS_IDENTITY_CONSTRAINT = 'review_runs_connector_id_ingress_kind_ingress_key_key'

const SELECT_BY_INGRESS = `${RUN_SELECT}
  WHERE r.connector_id = $1 AND r.ingress_kind = $2 AND r.ingress_key = $3`

function replayAdmission(row: ReviewRunRow): ReviewRunAdmission {
  // Only the original admission owns the preparation claim.
  return { record: rowToRecord(row), created: false, preparation_token: null }
}

export class ReviewRunAdmissionStore {
  /** The pool, guarded by the database's readiness check. */
  protected get pool(): Pool {
    return this.database.pool()
  }

  constructor(
    private readonly database: Database,
    private readonly connectorId: string,
    private readonly sourcePlatform: ReviewRunRecord['source_platform']
  ) {}

  async create(run: CreateReviewRunArgs): Promise<ReviewRunAdmission> {
    return await transaction(this.pool, async (client) => await this.insertWith(client, run))
  }

  async admit(run: IdempotentAdmissionArgs): Promise<ReviewRunAdmission> {
    const identity = [this.connectorId, run.ingress_kind, run.ingress_key]
    try {
      return await transaction(this.pool, async (client) => {
        const existing = await client.query<ReviewRunRow>(
          `${SELECT_BY_INGRESS} FOR UPDATE OF r`,
          identity
        )
        const row = existing.rows[0]
        return row === undefined ? await this.insertWith(client, run) : replayAdmission(row)
      })
    } catch (error: unknown) {
      if (!this.isIngressIdentityConflict(error)) {
        throw error
      }
      // The concurrent winner becomes visible only after the failed transaction rolls back.
      const existing = await this.pool.query<ReviewRunRow>(SELECT_BY_INGRESS, identity)
      const row = existing.rows[0]
      if (row === undefined) {
        throw new Error(
          `ingress replay for ${run.ingress_kind}:${run.ingress_key} lost a concurrent ` +
            `admission that rolled back; the request can be retried`,
          { cause: error }
        )
      }
      return replayAdmission(row)
    }
  }

  private async insertWith(
    client: PoolClient,
    run: CreateReviewRunArgs
  ): Promise<ReviewRunAdmission> {
    const preparationToken = crypto.randomUUID()
    await client.query(
      `INSERT INTO review_runs
       (run_id, connector_id, workflow, source_platform, ingress_kind, ingress_key)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        run.run_id,
        this.connectorId,
        run.workflow,
        this.sourcePlatform,
        run.ingress_kind ?? null,
        run.ingress_key ?? null
      ]
    )
    await client.query(
      `INSERT INTO executions
       (run_id, connector_id, status, input)
       VALUES ($1, $2, 'pending', $3::jsonb)`,
      [
        run.run_id,
        this.connectorId,
        run.execution_input === undefined ? null : JSON.stringify(run.execution_input)
      ]
    )
    await client.query(
      `INSERT INTO preparations
       (run_id, connector_id, input_version, input, status, claim_token, claimed_at, attempt_count, started_at)
       VALUES ($1, $2, $3, $4::jsonb, 'preparing', $5, clock_timestamp(), 1, clock_timestamp())`,
      [
        run.run_id,
        this.connectorId,
        run.preparation_input_version ?? 'direct-v1',
        JSON.stringify(run.preparation_input ?? {}),
        preparationToken
      ]
    )
    await client.query(
      `INSERT INTO publications (run_id, connector_id, input, status)
       VALUES ($1, $2, $3::jsonb, 'pending')`,
      [run.run_id, this.connectorId, JSON.stringify(run.publish_context)]
    )
    await appendEvent(client, {
      runId: run.run_id,
      connectorId: this.connectorId,
      axis: 'execution',
      fromStatus: null,
      toStatus: 'pending'
    })
    await appendEvent(client, {
      runId: run.run_id,
      connectorId: this.connectorId,
      axis: 'preparation',
      fromStatus: null,
      toStatus: 'preparing'
    })
    await appendEvent(client, {
      runId: run.run_id,
      connectorId: this.connectorId,
      axis: 'publication',
      fromStatus: null,
      toStatus: 'pending'
    })
    const record = await findRunRecord(client, this.connectorId, run.run_id)
    if (record === null) {
      throw new Error(`Execution run was not persisted: ${run.run_id}`)
    }
    return { record, created: true, preparation_token: preparationToken }
  }

  private isIngressIdentityConflict(error: unknown): boolean {
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === '23505' &&
      'constraint' in error &&
      error.constraint === INGRESS_IDENTITY_CONSTRAINT
    )
  }
}

// Owns the Review Runs read model: connector-fenced record projection, list filtering and
// pagination, coordination queues, parked work, events, and execution statistics.
import type { Pool } from 'pg'

import type { ReviewRunWorkflow, ExecutionArtifactStorage } from '../contracts.ts'
import type { Database } from '../database/database.ts'
import { normalizeArtifactStorage } from '../shapes.ts'
import type {
  ExecutionStatisticsSummary,
  ExecutionStatus,
  PreparationStatus,
  PublicationStatus,
  ReviewRunEvent,
  ReviewRunRecord
} from '../shapes.ts'
import { TOKEN_FIELDS } from '../statistics/token-usage.ts'
import { listEvents } from './review-run-events.ts'
import { RUN_SELECT, rowToRecord, type ReviewRunRow } from './run-record-projection.ts'

function tokenProjection(alias: 's' | 'g'): string {
  return TOKEN_FIELDS.map((field) => `'${field}', ${alias}.${field}`).join(', ')
}

/** A run-list cursor: the full-precision timestamp and id of the last row of a page. */
export interface RunListCursor {
  created_at_cursor: string
  run_id: string
}

/**
 * The wire form of a run-list cursor.
 *
 * Encoding lives here because the cursor is this read model's implementation detail: it names
 * a row by the same (timestamp, id) pair the ordering uses, and nothing outside this module
 * may depend on that shape. Callers treat it as an opaque string.
 */
export function encodeRunListCursor(cursor: RunListCursor): string {
  return Buffer.from(`${cursor.created_at_cursor}|${cursor.run_id}`).toString('base64url')
}

/**
 * Read a wire cursor, or null when it cannot name a row.
 *
 * A cursor must carry exactly the two parts the encoder writes, and the timestamp must be
 * one the ordering can compare. Anything else is a caller's mistake, not an empty page:
 * answering it with a page would silently restart pagination from the beginning.
 */
export function decodeRunListCursor(cursor: string): RunListCursor | null {
  const decoded = Buffer.from(cursor, 'base64url').toString('utf8')
  const [createdAt, runId, extra] = decoded.split('|')
  if (!createdAt || !runId || extra !== undefined) {
    return null
  }
  if (Number.isNaN(Date.parse(createdAt))) {
    return null
  }
  return { created_at_cursor: createdAt, run_id: runId }
}

/** One run the system stopped working on by itself, and the axis it is parked on. */
export interface ParkedRun {
  run_id: string
  axis: 'preparation' | 'execution' | 'publication'
  parked_at: string
  // Disconnected preparations have a reason by database constraint; other axes use literals.
  reason:
    | 'EXECUTION_ALREADY_ADVANCED'
    | 'SUBMISSION_RECOVERY_EXHAUSTED'
    | 'PUBLICATION_RECONCILIATION_EXHAUSTED'
}

/** A stored row the contract cannot represent, kept so a fan-out read can report it. */
export interface DroppedRunRow {
  run_id: string
  error: unknown
}

/** A fan-out read's result: the rows that project cleanly, and the ones that do not. */
export interface RunRowsProjection<T = ReviewRunRecord> {
  runs: T[]
  dropped: DroppedRunRow[]
}

function projectRunRows(rows: ReviewRunRow[]): RunRowsProjection {
  const runs: ReviewRunRecord[] = []
  const dropped: DroppedRunRow[] = []
  for (const row of rows) {
    try {
      runs.push(rowToRecord(row))
    } catch (error) {
      dropped.push({ run_id: row.trunk.run_id, error })
    }
  }
  return { runs, dropped }
}

export type ActiveRun = Pick<ReviewRunRecord, 'run_id' | 'workflow'> & {
  execution: Pick<ReviewRunRecord['execution'], 'status'>
}

export interface ListRunsOptions {
  limit?: number
  cursor?: string
  execution_status?: ExecutionStatus
  publication_status?: PublicationStatus
  preparation_status?: PreparationStatus
  source_platform?: ReviewRunRecord['source_platform']
  workflow?: ReviewRunWorkflow
  from?: string
  to?: string
}

/** Every axis that can park a run. `reasonSql` is the SQL expression for its reason: the
 * preparation axis stores its own reason in a column; the other two have exactly one way to park,
 * so theirs is a quoted literal. All values are module literals, never caller input. */
const PARKED_AXES = [
  {
    table: 'preparations',
    axis: 'preparation',
    reasonSql: 'disconnect_reason'
  },
  {
    table: 'executions',
    axis: 'execution',
    reasonSql: "'SUBMISSION_RECOVERY_EXHAUSTED'"
  },
  {
    table: 'publications',
    axis: 'publication',
    reasonSql: "'PUBLICATION_RECONCILIATION_EXHAUSTED'"
  }
] as const

/** One axis' parked rows. `parked_at` is the latest transition into `disconnected`, falling back
 * to `updated_at` when no such event exists; generating every axis from this one
 * template keeps that rule from drifting between them. */
function parkedAxisSelect({ table, axis, reasonSql }: (typeof PARKED_AXES)[number]) {
  return `SELECT run_id, '${axis}' AS axis, ${reasonSql} AS reason,
           COALESCE((
             SELECT e.occurred_at FROM review_run_events e
             WHERE e.run_id = ${table}.run_id
               AND e.connector_id = ${table}.connector_id
               AND e.axis = '${axis}'
               -- The axis row's own transition. A publication step event shares the axis, and a
               -- second step parking later must not move the axis' parked_at forward.
               AND e.step_key IS NULL
               AND e.to_status = 'disconnected'
             ORDER BY e.occurred_at DESC LIMIT 1
           ), updated_at) AS parked_at
         FROM ${table}
         WHERE connector_id = $1 AND status = 'disconnected'`
}

export class ReviewRunQueries {
  /** The pool, guarded by the database's readiness check. */
  protected get pool(): Pool {
    return this.database.pool()
  }

  constructor(
    private readonly database: Database,
    private readonly connectorId: string,
    private readonly claimTimeoutMs: number,
    private readonly onDroppedRunRow: (dropped: DroppedRunRow) => void
  ) {}

  /** Check the trunk directly so a corrupt axis row does not hide a readable event history. */
  async runExists(runId: string): Promise<boolean> {
    const result = await this.pool.query(
      'SELECT 1 FROM review_runs WHERE run_id = $1 AND connector_id = $2',
      [runId, this.connectorId]
    )
    return result.rowCount === 1
  }

  async listEvents(runId: string): Promise<ReviewRunEvent[]> {
    return await listEvents(this.pool, runId, this.connectorId)
  }

  async getRun(runId: string): Promise<ReviewRunRecord | null> {
    const result = await this.pool.query<ReviewRunRow>(
      `${RUN_SELECT}
      WHERE r.run_id = $1 AND r.connector_id = $2`,
      [runId, this.connectorId]
    )
    const row = result.rows[0]
    if (row === undefined) {
      return null
    }
    // Single-run reads cannot return a `dropped` side channel, so report corruption and preserve
    // the established nullable lookup contract.
    try {
      return rowToRecord(row)
    } catch (error) {
      this.onDroppedRunRow({ run_id: row.trunk.run_id, error })
      return null
    }
  }

  async getExecutionStatistics(
    runIds: readonly string[]
  ): Promise<Map<string, ExecutionStatisticsSummary>> {
    if (runIds.length === 0) {
      return new Map()
    }
    const result = await this.pool.query<{
      run_id: string
      statistics: ExecutionStatisticsSummary
    }>(
      `SELECT s.run_id,
        json_build_object(
          'reconciliation_status', s.status,
          'ingestion_status', s.ingestion_status,
          'complete_token_call_count', s.complete_token_call_count,
          'partial_tokens', s.partial_tokens,
          'root_trace_count', s.root_trace_count,
          'excluded_non_review_root_count', s.excluded_non_review_root_count,
          'observed_call_count', s.observed_call_count,
          'usage_reported_call_count', s.usage_reported_call_count,
          'token_usage', json_build_object(${tokenProjection('s')}),
          'groups', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
              'agent_name', g.agent_name,
              'case_id', g.case_id,
              'delivery_id', g.delivery_id,
              'agent_phase', g.agent_phase,
              'feedback_retry_index', g.feedback_retry_index,
              'batch_index', g.batch_index,
              'chunk_id', g.chunk_id,
              'provider', g.provider,
              'model', g.model,
              'model_call_count', g.model_call_count,
              'usage_reported_call_count', g.usage_reported_call_count,
              'token_usage', jsonb_build_object(${tokenProjection('g')})
            ) ORDER BY g.case_id NULLS FIRST, g.delivery_id NULLS FIRST,
              CASE g.agent_phase WHEN 'initial' THEN 0 WHEN 'draft' THEN 1
                WHEN 'refinement' THEN 2 WHEN 'feedback' THEN 3 ELSE 4 END,
              g.feedback_retry_index NULLS FIRST, g.batch_index NULLS FIRST, g.chunk_id NULLS FIRST,
              g.agent_name, g.provider, g.model NULLS FIRST)
            FROM execution_statistics_groups g WHERE g.run_id = s.run_id
          ), '[]'::jsonb),
          'settled_at', s.settled_at,
          'updated_at', s.updated_at
        ) AS statistics
       FROM execution_statistics s
       WHERE s.connector_id = $1 AND s.run_id = ANY($2::text[])`,
      [this.connectorId, runIds]
    )
    return new Map(result.rows.map(({ run_id, statistics }) => [run_id, statistics]))
  }

  private async listRunRows(options: ListRunsOptions, limit: number): Promise<ReviewRunRow[]> {
    const values: unknown[] = [this.connectorId]
    const clauses = ['r.connector_id = $1']
    const add = (value: unknown): string => {
      values.push(value)
      return `$${values.length}`
    }
    if (options.workflow !== undefined) {
      clauses.push(`r.workflow = ${add(options.workflow)}`)
    }
    if (options.source_platform !== undefined) {
      clauses.push(`r.source_platform = ${add(options.source_platform)}`)
    }
    // Missing LEFT JOINed axes are corruption and must remain visible to projection even when a
    // status filter is present.
    if (options.execution_status !== undefined) {
      const status = add(options.execution_status)
      clauses.push(`(e.status = ${status} OR e.run_id IS NULL)`)
    }
    if (options.publication_status !== undefined) {
      const status = add(options.publication_status)
      clauses.push(`(p.status = ${status} OR p.run_id IS NULL)`)
    }
    if (options.preparation_status !== undefined) {
      const status = add(options.preparation_status)
      clauses.push(`(pr.status = ${status} OR pr.run_id IS NULL)`)
    }
    if (options.from !== undefined) {
      clauses.push(`r.created_at>=${add(options.from)}`)
    }
    if (options.to !== undefined) {
      clauses.push(`r.created_at<${add(options.to)}`)
    }
    if (options.cursor !== undefined) {
      const cursor = decodeRunListCursor(options.cursor)
      if (cursor === null) {
        throw new Error('Invalid run list cursor.')
      }
      clauses.push(
        `(r.created_at, r.run_id)<(${add(cursor.created_at_cursor)}, ${add(cursor.run_id)})`
      )
    }
    // The cursor and ordering share the same full-precision timestamp and run-id tie breaker.
    const result = await this.pool.query<ReviewRunRow>(
      `${RUN_SELECT}
      WHERE ${clauses.join(' AND ')} ORDER BY r.created_at DESC, r.run_id DESC LIMIT ${add(limit)}`,
      values
    )
    return result.rows
  }

  async listRunsPage(options: ListRunsOptions = {}): Promise<{
    runs: ReviewRunRecord[]
    next_cursor: string | null
    dropped: DroppedRunRow[]
  }> {
    // The page bound belongs to the contract (listRuns declares limit 1..100), which rejects an
    // out-of-range request before a handler runs. Clamping here as well would answer a different
    // question than the one asked — a caller who requested 500 would silently receive 100.
    const limit = options.limit ?? 50
    const rows = await this.listRunRows(options, limit + 1)
    const hasMore = rows.length > limit
    const page = rows.slice(0, limit)
    const last = page.at(-1)
    const next_cursor =
      hasMore && last !== undefined
        ? encodeRunListCursor({
            created_at_cursor: last.trunk.created_at,
            run_id: last.trunk.run_id
          })
        : null
    const { runs, dropped } = projectRunRows(page)
    return { runs, next_cursor, dropped }
  }

  async listParkedRuns(): Promise<ParkedRun[]> {
    const result = await this.pool.query<Omit<ParkedRun, 'parked_at'> & { parked_at: Date }>(
      `SELECT run_id, axis, reason, parked_at FROM (
         ${PARKED_AXES.map(parkedAxisSelect).join('\n         UNION ALL\n         ')}
       ) parked
       ORDER BY parked_at, run_id`,
      [this.connectorId]
    )
    // `parked_at` is a timestamptz, which node-pg hands back as a Date; the contract declares a
    // date-time string.
    return result.rows.map((row) => ({
      ...row,
      parked_at: row.parked_at.toISOString()
    }))
  }

  async listSubmissionRecoveries(): Promise<RunRowsProjection> {
    const result = await this.pool.query<ReviewRunRow>(
      `${RUN_SELECT}
      WHERE r.connector_id = $1
        AND e.status = 'uncertain'
        AND (
          e.claim_token IS NULL
          OR e.claimed_at <= clock_timestamp()-($2*INTERVAL '1 millisecond')
        )
      ORDER BY e.updated_at`,
      [this.connectorId, this.claimTimeoutMs]
    )
    return projectRunRows(result.rows)
  }

  async listActiveRuns(): Promise<RunRowsProjection<ActiveRun>> {
    // Polling needs no replay input, publication context or notice history. Still
    // isolate broken records before a coordinator can act on them.
    const result = await this.pool.query<{
      run_id: string
      workflow: ReviewRunWorkflow
      status: ExecutionStatus
      missing_preparation: boolean
      missing_publication: boolean
      artifact_storage: ExecutionArtifactStorage | null
    }>(
      `SELECT r.run_id, r.workflow, e.status, e.artifact_storage,
              pr.run_id IS NULL AS missing_preparation, p.run_id IS NULL AS missing_publication
       FROM review_runs r
       JOIN executions e USING (run_id, connector_id)
       LEFT JOIN publications p USING (run_id, connector_id)
       LEFT JOIN preparations pr USING (run_id, connector_id)
       WHERE r.connector_id = $1 AND e.status IN ('queued', 'running')
       ORDER BY e.updated_at`,
      [this.connectorId]
    )
    const runs: ActiveRun[] = []
    const dropped: DroppedRunRow[] = []
    for (const row of result.rows) {
      const { run_id, workflow, status, artifact_storage } = row
      try {
        if (row.missing_preparation) {
          throw new Error(`run ${run_id} has no preparations row`)
        }
        if (row.missing_publication) {
          throw new Error(`run ${run_id} has no publications row`)
        }
        normalizeArtifactStorage(artifact_storage, `run ${run_id}`)
        runs.push({ run_id, workflow, execution: { status } })
      } catch (error) {
        dropped.push({ run_id, error })
      }
    }
    return { runs, dropped }
  }
}

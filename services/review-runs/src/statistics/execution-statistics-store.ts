import crypto from 'node:crypto'
import { Pool } from 'pg'

import { TOKEN_FIELDS, type ExecutionStatisticsSnapshot } from './execution-statistics.js'
import { transaction } from '../database/transaction.js'

export interface ExecutionStatisticsWork {
  runId: string
  claimToken: string
  executionStartedAt: string
  executionFinishedAt: string
}

interface ClaimedRow {
  run_id: string
  claim_token: string
  execution_started_at: string
  execution_finished_at: string
}

// The summary binds twelve fixed parameters before the token counts.
const TOKEN_COLUMNS = TOKEN_FIELDS.join(', ')
const TOKEN_PARAMETERS = TOKEN_FIELDS.map((_, index) => `$${13 + index}`).join(', ')

const GROUP_COLUMNS = `agent_name, case_id, delivery_id, agent_phase, feedback_retry_index,
  batch_index, chunk_id, provider, model, model_call_count, usage_reported_call_count, ${TOKEN_COLUMNS}`

/** Durable queue and relational snapshot for terminal execution statistics. */
export class ExecutionStatisticsStore {
  private readonly pool: Pool

  constructor({
    connectionString,
    connectorId,
    claimTimeoutMs,
    initialDelayMs,
    settlementWindowMs
  }: {
    connectionString: string
    connectorId: string
    claimTimeoutMs: number
    initialDelayMs: number
    settlementWindowMs: number
  }) {
    this.pool = new Pool({ connectionString })
    this.connectorId = connectorId
    this.claimTimeoutMs = claimTimeoutMs
    this.initialDelayMs = initialDelayMs
    this.settlementWindowMs = settlementWindowMs
    this.pool.on('error', (error: Error) => {
      console.error('execution_statistics_pool_idle_client_error', error.message)
    })
  }

  private readonly connectorId: string
  private readonly claimTimeoutMs: number
  private readonly initialDelayMs: number
  private readonly settlementWindowMs: number

  async close(): Promise<void> {
    await this.pool.end()
  }

  /** Discover work once per pass. Concurrent passes may see the same missing rows. */
  async admitTerminalExecutions(): Promise<void> {
    await this.pool.query(
      `INSERT INTO execution_statistics (run_id, status, next_attempt_at)
       SELECT e.run_id, 'pending',
              e.finished_at + ($2::bigint * INTERVAL '1 millisecond')
       FROM executions e
       WHERE e.connector_id = $1 AND e.status IN ('succeeded', 'failed')
         AND e.started_at IS NOT NULL AND e.finished_at IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM execution_statistics s WHERE s.run_id = e.run_id)
       ORDER BY e.run_id
       ON CONFLICT (run_id) DO NOTHING`,
      [this.connectorId, this.initialDelayMs]
    )
  }

  /** Claim one due row, starting its settlement window on the first claim. */
  async claimNext(): Promise<ExecutionStatisticsWork | null> {
    const token = crypto.randomUUID()
    return await transaction(this.pool, async (client) => {
      const selected = await client.query<{ run_id: string }>(
        `SELECT s.run_id
         FROM execution_statistics s
         JOIN review_runs r ON r.run_id = s.run_id
         WHERE r.connector_id = $1
           AND s.next_attempt_at <= clock_timestamp()
           AND (
             s.status = 'pending'
             OR (s.status = 'reconciling'
               AND s.claimed_at <= clock_timestamp()-($2::bigint * INTERVAL '1 millisecond'))
           )
         ORDER BY s.next_attempt_at, s.run_id
         FOR UPDATE OF s SKIP LOCKED LIMIT 1`,
        [this.connectorId, this.claimTimeoutMs]
      )
      const runId = selected.rows[0]?.run_id
      if (runId === undefined) {
        return null
      }
      const claimed = await client.query<ClaimedRow>(
        `UPDATE execution_statistics s
         SET status = 'reconciling', claim_token = $2, claimed_at = clock_timestamp(),
             reconciliation_deadline_at = COALESCE(
               s.reconciliation_deadline_at,
               clock_timestamp()+($3::bigint * INTERVAL '1 millisecond')
             ),
             updated_at = clock_timestamp()
         FROM executions e
         WHERE s.run_id = $1 AND e.run_id = s.run_id
         RETURNING s.run_id, s.claim_token,
           e.started_at::text AS execution_started_at,
           e.finished_at::text AS execution_finished_at`,
        [runId, token, this.settlementWindowMs]
      )
      const row = claimed.rows[0]
      if (row === undefined) {
        throw new Error(`Execution statistics work changed while claiming ${runId}.`)
      }
      return {
        runId: row.run_id,
        claimToken: row.claim_token,
        executionStartedAt: new Date(row.execution_started_at).toISOString(),
        executionFinishedAt: new Date(row.execution_finished_at).toISOString()
      }
    })
  }

  /** Save one successful read and either schedule the confirming read or settle it. */
  async recordSnapshot(
    work: ExecutionStatisticsWork,
    snapshot: ExecutionStatisticsSnapshot,
    confirmationDelayMs: number
  ): Promise<'pending' | 'settled' | 'partial_window' | 'no_observations'> {
    return await transaction(this.pool, async (client) => {
      const current = await client.query<{
        observation_set_hash: string | null
        deadline_reached: boolean
      }>(
        `SELECT observation_set_hash,
                reconciliation_deadline_at <= clock_timestamp() AS deadline_reached
         FROM execution_statistics
         WHERE run_id = $1 AND status = 'reconciling' AND claim_token = $2
         FOR UPDATE`,
        [work.runId, work.claimToken]
      )
      const row = current.rows[0]
      if (row === undefined) {
        throw new Error(`Execution statistics claim was lost for ${work.runId}.`)
      }
      // An empty Langfuse result cannot prove zero model calls: the agents may not be
      // exporting. Keep polling for the whole window and report that absence explicitly.
      const hasReviewRoots = snapshot.rootTraceCount > 0
      const stable =
        hasReviewRoots &&
        row.observation_set_hash !== null &&
        row.observation_set_hash === snapshot.observationSetHash
      const terminal = stable || row.deadline_reached
      const result = stable
        ? 'settled'
        : row.deadline_reached
          ? hasReviewRoots
            ? 'partial_window'
            : 'no_observations'
          : 'pending'
      await client.query(
        `UPDATE execution_statistics
         SET status = $3,
             ingestion_status = $4,
             usage_coverage = $5,
             observation_set_hash = $6,
             root_trace_count = $7,
             excluded_non_review_root_count = $8,
             observed_call_count = $9,
             usage_reported_call_count = $10,
             next_attempt_at = CASE WHEN $11 THEN next_attempt_at
               ELSE clock_timestamp()+($12::bigint * INTERVAL '1 millisecond') END,
             (${TOKEN_COLUMNS}) = (${TOKEN_PARAMETERS}),
             consecutive_failure_count = 0,
             claim_token = NULL, claimed_at = NULL, failure_code = NULL,
             settled_at = CASE WHEN $11 THEN clock_timestamp() ELSE NULL END,
             updated_at = clock_timestamp()
         WHERE run_id = $1 AND status = 'reconciling' AND claim_token = $2`,
        [
          work.runId,
          work.claimToken,
          terminal ? 'settled' : 'pending',
          terminal ? result : null,
          result === 'no_observations' ? null : snapshot.usageCoverage,
          snapshot.observationSetHash,
          snapshot.rootTraceCount,
          snapshot.excludedNonReviewRootCount,
          snapshot.observedCallCount,
          snapshot.usageReportedCallCount,
          terminal,
          confirmationDelayMs,
          ...TOKEN_FIELDS.map((field) => snapshot.tokenUsage[field])
        ]
      )
      await client.query('DELETE FROM execution_statistics_groups WHERE run_id = $1', [work.runId])
      if (snapshot.groups.length > 0) {
        const groups = snapshot.groups.map((group) => ({
          agent_name: group.agentName,
          case_id: group.caseId,
          delivery_id: group.deliveryId,
          agent_phase: group.agentPhase,
          feedback_retry_index: group.feedbackRetryIndex,
          batch_index: group.batchIndex,
          chunk_id: group.chunkId,
          provider: group.provider,
          model: group.model,
          model_call_count: group.modelCallCount,
          usage_reported_call_count: group.usageReportedCallCount,
          ...group.tokenUsage
        }))
        await client.query(
          `INSERT INTO execution_statistics_groups (run_id, ${GROUP_COLUMNS})
           SELECT $1, ${GROUP_COLUMNS}
           FROM jsonb_populate_recordset(NULL::execution_statistics_groups, $2::jsonb)`,
          [work.runId, JSON.stringify(groups)]
        )
      }
      return result
    })
  }

  /** Release a failed read for retry, or conclude it once its transport budget is spent. */
  async recordFailure(
    work: ExecutionStatisticsWork,
    maxConsecutiveFailures: number,
    retryDelayMs: number
  ): Promise<'pending' | 'unavailable'> {
    const result = await this.pool.query<{ status: 'pending' | 'unavailable' }>(
      `UPDATE execution_statistics
       SET consecutive_failure_count = consecutive_failure_count+1,
           status = CASE WHEN consecutive_failure_count+1 >= $3 THEN 'unavailable' ELSE 'pending' END,
           ingestion_status = CASE WHEN consecutive_failure_count+1 >= $3 THEN 'unavailable' ELSE NULL END,
           usage_coverage = CASE WHEN consecutive_failure_count+1 >= $3 THEN 'unavailable' ELSE usage_coverage END,
           failure_code = CASE WHEN consecutive_failure_count+1 >= $3 THEN 'LANGFUSE_UNAVAILABLE' ELSE NULL END,
           next_attempt_at = clock_timestamp()+($4::bigint * INTERVAL '1 millisecond'),
           claim_token = NULL, claimed_at = NULL,
           settled_at = CASE WHEN consecutive_failure_count+1 >= $3 THEN clock_timestamp() ELSE NULL END,
           updated_at = clock_timestamp()
       WHERE run_id = $1 AND status = 'reconciling' AND claim_token = $2
       RETURNING status`,
      [work.runId, work.claimToken, maxConsecutiveFailures, retryDelayMs]
    )
    const status = result.rows[0]?.status
    if (status === undefined) {
      throw new Error(`Execution statistics claim was lost for ${work.runId}.`)
    }
    return status
  }

  /** Defer provider backpressure within the settlement window, or conclude at its deadline. */
  async recordRateLimit(
    work: ExecutionStatisticsWork,
    retryDelayMs: number
  ): Promise<'pending' | 'unavailable'> {
    const result = await this.pool.query<{ status: 'pending' | 'unavailable' }>(
      `WITH timing AS (
         SELECT clock_timestamp() AS now, reconciliation_deadline_at
         FROM execution_statistics
         WHERE run_id = $1 AND status = 'reconciling' AND claim_token = $2
         FOR UPDATE
       ), decision AS (
         SELECT now,
                now+($3::bigint * INTERVAL '1 millisecond') >= reconciliation_deadline_at AS exhausted,
                LEAST(
                  now+($3::bigint * INTERVAL '1 millisecond'),
                  reconciliation_deadline_at
                ) AS next_attempt_at
         FROM timing
       )
       UPDATE execution_statistics AS statistics
       SET status = CASE WHEN decision.exhausted THEN 'unavailable' ELSE 'pending' END,
           ingestion_status = CASE WHEN decision.exhausted THEN 'unavailable' ELSE NULL END,
           usage_coverage = CASE
             WHEN decision.exhausted THEN 'unavailable'
             ELSE statistics.usage_coverage
           END,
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
       RETURNING statistics.status`,
      [work.runId, work.claimToken, retryDelayMs]
    )
    const status = result.rows[0]?.status
    if (status === undefined) {
      throw new Error(`Execution statistics claim was lost for ${work.runId}.`)
    }
    return status
  }
}

import { randomUUID } from 'node:crypto'

import { Pool } from 'pg'
import { expect, test } from 'vitest'

import { ReviewRunStore } from '../../src/persistence/review-run-store.js'
import { ExecutionStatisticsStore } from '../../src/statistics/execution-statistics-store.js'
import { aggregateExecutionStatistics } from '../../src/statistics/execution-statistics.js'
import { TOKEN_FIELDS } from '../../src/statistics/token-usage.js'

function databaseUrl(): string {
  const value = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL
  if (value === undefined) {
    throw new Error('A disposable test database is required.')
  }
  return value
}

test('statistics settle only after two identical reads and persist relational groups', async () => {
  const connectorId = `statistics:${randomUUID()}`
  const runId = `run-${randomUUID()}`
  const reviewStore = new ReviewRunStore({
    connectionString: databaseUrl(),
    connectorId
  })
  await reviewStore.initialize()
  const observer = new Pool({ connectionString: databaseUrl() })
  const statistics = new ExecutionStatisticsStore({
    connectionString: databaseUrl(),
    connectorId,
    claimTimeoutMs: 1_000,
    initialDelayMs: 0,
    settlementWindowMs: 60_000
  })
  try {
    await observer.query(
      `INSERT INTO review_runs
         (run_id,connector_id,workflow,source_platform)
       VALUES ($1,$2,'issue-review','github')`,
      [runId, connectorId]
    )
    await observer.query(
      `INSERT INTO executions
         (run_id,connector_id,status,started_at,finished_at)
       VALUES ($1,$2,'succeeded',clock_timestamp()-interval '61 minutes',clock_timestamp()-interval '1 hour')`,
      [runId, connectorId]
    )
    const snapshot = {
      observationSetHash: 'a'.repeat(64),
      rootTraceCount: 1,
      excludedNonReviewRootCount: 0,
      observedCallCount: 1,
      usageReportedCallCount: 1,
      completeTokenCallCount: 1,
      partialTokens: null,
      tokenUsage: {
        input_tokens: 10,
        output_tokens: 2,
        total_tokens: 12,
        cache_read_input_tokens: 4,
        cache_creation_input_tokens: 3,
        reasoning_tokens: 1
      },
      groups: [
        {
          agentName: 'issue-analyzer',
          caseId: null,
          deliveryId: null,
          agentPhase: 'initial',
          feedbackRetryIndex: null,
          batchIndex: 1,
          chunkId: 'discovery-chunk-0001',
          provider: 'anthropic',
          model: 'deepseek-v4-pro',
          modelCallCount: 1,
          usageReportedCallCount: 1,
          tokenUsage: {
            input_tokens: 10,
            output_tokens: 2,
            total_tokens: 12,
            cache_read_input_tokens: 4,
            cache_creation_input_tokens: 3,
            reasoning_tokens: 1
          }
        }
      ]
    }

    await statistics.admitTerminalExecutions()
    const first = await statistics.claimNext()
    expect.assert(first)
    expect(await statistics.recordSnapshot(first, snapshot, 0)).toBe('pending')
    const deadline = await observer.query<{ future: boolean }>(
      `SELECT reconciliation_deadline_at > clock_timestamp() AS future
       FROM execution_statistics WHERE run_id=$1`,
      [runId]
    )
    expect(deadline.rows[0]?.future).toBe(true)
    const second = await statistics.claimNext()
    expect.assert(second)
    // A duplicate group fails after the old groups have been deleted. Both the previous
    // snapshot and this claim must survive the rollback.
    await expect(
      statistics.recordSnapshot(
        second,
        {
          ...snapshot,
          groups: [...snapshot.groups, ...snapshot.groups]
        },
        0
      )
    ).rejects.toMatchObject({ code: '23505' })
    const retained = (await reviewStore.queries.getExecutionStatistics([runId])).get(runId)
    expect(retained?.groups).toHaveLength(1)
    expect(retained?.reconciliation_status).toBe('reconciling')
    expect(await statistics.recordRateLimit(second, 0)).toBe('pending')
    const third = await statistics.claimNext()
    expect.assert(third)
    expect(await statistics.recordFailure(third, 8, 0)).toBe('pending')
    const failuresBeforeRateLimit = await observer.query<{
      consecutive_failure_count: number
    }>('SELECT consecutive_failure_count FROM execution_statistics WHERE run_id=$1', [runId])
    expect(failuresBeforeRateLimit.rows[0]?.consecutive_failure_count).toBe(1)
    const fourth = await statistics.claimNext()
    expect.assert(fourth)
    expect(await statistics.recordRateLimit(fourth, 0)).toBe('pending')
    const failuresAfterRateLimit = await observer.query<{
      consecutive_failure_count: number
    }>('SELECT consecutive_failure_count FROM execution_statistics WHERE run_id=$1', [runId])
    expect(failuresAfterRateLimit.rows[0]?.consecutive_failure_count).toBe(1)
    const fifth = await statistics.claimNext()
    expect.assert(fifth)
    expect(await statistics.recordSnapshot(fifth, snapshot, 0)).toBe('settled')

    const total = await observer.query<{
      status: string
      ingestion_status: string
      total_tokens: string
      consecutive_failure_count: number
    }>(
      `SELECT status,ingestion_status,total_tokens::text,consecutive_failure_count
       FROM execution_statistics WHERE run_id=$1`,
      [runId]
    )
    expect(total.rows[0]).toStrictEqual({
      status: 'settled',
      ingestion_status: 'settled',
      total_tokens: '12',
      consecutive_failure_count: 0
    })
    const groups = await observer.query<{
      agent_name: string
      agent_phase: string
      feedback_retry_index: number | null
      batch_index: number
      chunk_id: string
      provider: string
      model: string
      model_call_count: number
    }>(
      `SELECT agent_name,agent_phase,feedback_retry_index,batch_index,chunk_id,provider,model,model_call_count
       FROM execution_statistics_groups WHERE run_id=$1`,
      [runId]
    )
    expect(groups.rows).toStrictEqual([
      {
        agent_name: 'issue-analyzer',
        agent_phase: 'initial',
        feedback_retry_index: null,
        batch_index: 1,
        chunk_id: 'discovery-chunk-0001',
        provider: 'anthropic',
        model: 'deepseek-v4-pro',
        model_call_count: 1
      }
    ])
    const readModel = await reviewStore.queries.getExecutionStatistics([runId])
    expect(readModel.get(runId)).toStrictEqual({
      reconciliation_status: 'settled',
      ingestion_status: 'settled',
      complete_token_call_count: 1,
      partial_tokens: null,
      root_trace_count: 1,
      excluded_non_review_root_count: 0,
      observed_call_count: 1,
      usage_reported_call_count: 1,
      token_usage: {
        input_tokens: 10,
        output_tokens: 2,
        total_tokens: 12,
        cache_read_input_tokens: 4,
        cache_creation_input_tokens: 3,
        reasoning_tokens: 1
      },
      groups: [
        {
          agent_name: 'issue-analyzer',
          case_id: null,
          delivery_id: null,
          agent_phase: 'initial',
          feedback_retry_index: null,
          batch_index: 1,
          chunk_id: 'discovery-chunk-0001',
          provider: 'anthropic',
          model: 'deepseek-v4-pro',
          model_call_count: 1,
          usage_reported_call_count: 1,
          token_usage: {
            input_tokens: 10,
            output_tokens: 2,
            total_tokens: 12,
            cache_read_input_tokens: 4,
            cache_creation_input_tokens: 3,
            reasoning_tokens: 1
          }
        }
      ],
      settled_at: (readModel.get(runId) as { settled_at: string }).settled_at,
      updated_at: (readModel.get(runId) as { updated_at: string }).updated_at
    })
    expect(readModel.get(runId)?.settled_at ?? '').toMatch(/^2026-|^20/)
    expect(readModel.get(runId)?.updated_at ?? '').toMatch(/^2026-|^20/)
    // The read projection serializes bigint counters as JSON numbers.
    for (const table of ['execution_statistics', 'execution_statistics_groups']) {
      for (const field of TOKEN_FIELDS) {
        await expect(
          observer.query(`UPDATE ${table} SET ${field}=$2 WHERE run_id=$1`, [
            runId,
            Number.MAX_SAFE_INTEGER + 1
          ])
        ).rejects.toMatchObject({ code: '23514' })
      }
    }
  } finally {
    await statistics.close()
    await observer.end()
    await reviewStore.close()
  }
})

test.each(['no_observations', 'partial_window'] as const)(
  'empty reads wait until the deadline and a final read yields %s',
  async (outcome) => {
    const connectorId = `statistics-empty:${randomUUID()}`
    const runId = `run-${randomUUID()}`
    const reviewStore = new ReviewRunStore({
      connectionString: databaseUrl(),
      connectorId
    })
    await reviewStore.initialize()
    const observer = new Pool({ connectionString: databaseUrl() })
    const statistics = new ExecutionStatisticsStore({
      connectionString: databaseUrl(),
      connectorId,
      claimTimeoutMs: 1_000,
      initialDelayMs: 0,
      settlementWindowMs: 60_000
    })
    const emptySnapshot = {
      observationSetHash: '0'.repeat(64),
      rootTraceCount: 0,
      excludedNonReviewRootCount: 0,
      observedCallCount: 0,
      usageReportedCallCount: 0,
      completeTokenCallCount: 0,
      partialTokens: null,
      tokenUsage: {
        input_tokens: null,
        output_tokens: null,
        total_tokens: null,
        cache_read_input_tokens: null,
        cache_creation_input_tokens: null,
        reasoning_tokens: null
      },
      groups: []
    }
    try {
      await observer.query(
        `INSERT INTO review_runs
         (run_id,connector_id,workflow,source_platform)
       VALUES ($1,$2,'issue-review','github')`,
        [runId, connectorId]
      )
      await observer.query(
        `INSERT INTO executions
         (run_id,connector_id,status,started_at,finished_at)
       VALUES ($1,$2,'succeeded',clock_timestamp()-interval '2 minutes',clock_timestamp()-interval '1 minute')`,
        [runId, connectorId]
      )

      await statistics.admitTerminalExecutions()
      const first = await statistics.claimNext()
      expect.assert(first)
      expect(await statistics.recordSnapshot(first, emptySnapshot, 0)).toBe('pending')
      const second = await statistics.claimNext()
      expect.assert(second)
      expect(await statistics.recordSnapshot(second, emptySnapshot, 0)).toBe('pending')

      await observer.query(
        `UPDATE execution_statistics
       SET reconciliation_deadline_at=clock_timestamp()-interval '1 second'
       WHERE run_id=$1`,
        [runId]
      )
      const final = await statistics.claimNext()
      expect.assert(final)
      const lastRead =
        outcome === 'no_observations'
          ? emptySnapshot
          : {
              ...emptySnapshot,
              rootTraceCount: 1,
              observationSetHash: '1'.repeat(64)
            }
      expect(await statistics.recordSnapshot(final, lastRead, 0)).toBe(outcome)

      const persisted = await observer.query<{
        status: string
        ingestion_status: string
        total_tokens: string | null
      }>(
        `SELECT status,ingestion_status,total_tokens::text
       FROM execution_statistics WHERE run_id=$1`,
        [runId]
      )
      expect(persisted.rows[0]).toStrictEqual({
        status: 'settled',
        ingestion_status: outcome,
        total_tokens: null
      })
    } finally {
      await statistics.close()
      await observer.end()
      await reviewStore.close()
    }
  }
)

test('rate limiting concludes at the reconciliation deadline without spending failures', async () => {
  const connectorId = `statistics-rate-limit:${randomUUID()}`
  const runId = `run-${randomUUID()}`
  const reviewStore = new ReviewRunStore({
    connectionString: databaseUrl(),
    connectorId
  })
  await reviewStore.initialize()
  const observer = new Pool({ connectionString: databaseUrl() })
  const statistics = new ExecutionStatisticsStore({
    connectionString: databaseUrl(),
    connectorId,
    claimTimeoutMs: 1_000,
    initialDelayMs: 0,
    settlementWindowMs: 60_000
  })
  try {
    await observer.query(
      `INSERT INTO review_runs
         (run_id,connector_id,workflow,source_platform)
       VALUES ($1,$2,'issue-review','github')`,
      [runId, connectorId]
    )
    await observer.query(
      `INSERT INTO executions
         (run_id,connector_id,status,started_at,finished_at)
       VALUES ($1,$2,'succeeded',clock_timestamp()-interval '2 minutes',clock_timestamp()-interval '1 minute')`,
      [runId, connectorId]
    )

    await statistics.admitTerminalExecutions()
    const claimed = await statistics.claimNext()
    expect.assert(claimed)
    await observer.query(
      `UPDATE execution_statistics
       SET reconciliation_deadline_at=clock_timestamp()-interval '1 second'
       WHERE run_id=$1`,
      [runId]
    )

    expect(await statistics.recordRateLimit(claimed, 30_000)).toBe('unavailable')
    const persisted = await observer.query<{
      status: string
      ingestion_status: string
      failure_code: string
      consecutive_failure_count: number
      settled: boolean
    }>(
      `SELECT status,ingestion_status,failure_code,consecutive_failure_count,
              settled_at IS NOT NULL AS settled
       FROM execution_statistics WHERE run_id=$1`,
      [runId]
    )
    expect(persisted.rows[0]).toStrictEqual({
      status: 'unavailable',
      ingestion_status: 'unavailable',
      failure_code: 'LANGFUSE_RATE_LIMITED',
      consecutive_failure_count: 0,
      settled: true
    })
  } finally {
    await statistics.close()
    await observer.end()
    await reviewStore.close()
  }
})

test('statistics claims skip work belonging to another connector', async () => {
  const runId = randomUUID()
  const owner = randomUUID()
  const reviewStore = new ReviewRunStore({ connectionString: databaseUrl(), connectorId: owner })
  await reviewStore.initialize()
  const observer = new Pool({ connectionString: databaseUrl() })
  const queue = (connectorId: string) =>
    new ExecutionStatisticsStore({
      connectionString: databaseUrl(),
      connectorId,
      claimTimeoutMs: 60_000,
      initialDelayMs: 0,
      settlementWindowMs: 60_000
    })
  const own = queue(owner)
  const other = queue(randomUUID())
  try {
    await observer.query(
      `INSERT INTO review_runs (run_id, connector_id, workflow, source_platform)
       VALUES ($1, $2, 'issue-review', 'github')`,
      [runId, owner]
    )
    await observer.query(
      `INSERT INTO executions (run_id, connector_id, status, started_at, finished_at)
       VALUES ($1, $2, 'succeeded', now() - interval '2 minutes', now() - interval '1 minute')`,
      [runId, owner]
    )
    await own.admitTerminalExecutions()
    expect((await reviewStore.queries.getExecutionStatistics([runId])).has(runId)).toBe(true)
    expect(await other.claimNext()).toBeNull()
    const claims = await Promise.all([own.claimNext(), own.claimNext()])
    expect(claims.map((work) => work?.runId).filter(Boolean)).toEqual([runId])
  } finally {
    await observer.query('DELETE FROM review_runs WHERE run_id = $1', [runId])
    await Promise.all([observer.end(), own.close(), other.close(), reviewStore.close()])
  }
})

test('statistics require an execution owned by the same connector', async () => {
  const connectorId = `statistics-owner:${randomUUID()}`
  const runId = `run-${randomUUID()}`
  const reviewStore = new ReviewRunStore({
    connectionString: databaseUrl(),
    connectorId
  })
  await reviewStore.initialize()
  const observer = new Pool({ connectionString: databaseUrl() })
  try {
    await observer.query(
      `INSERT INTO review_runs
         (run_id,connector_id,workflow,source_platform)
       VALUES ($1,$2,'issue-review','github')`,
      [runId, connectorId]
    )
    await expect(
      observer.query(
        `INSERT INTO execution_statistics
           (run_id,connector_id,status,next_attempt_at,reconciliation_deadline_at)
         VALUES ($1,$2,'pending',clock_timestamp(),clock_timestamp())`,
        [runId, connectorId]
      )
    ).rejects.toSatisfy(
      (error: unknown) =>
        typeof error === 'object' && error !== null && 'code' in error && error.code === '23503'
    )
    await observer.query(
      `INSERT INTO executions (run_id,connector_id,status)
       VALUES ($1,$2,'pending')`,
      [runId, connectorId]
    )
    await expect(
      observer.query(
        `INSERT INTO execution_statistics (run_id,connector_id,status,next_attempt_at)
         VALUES ($1,$2,'pending',clock_timestamp())`,
        [runId, randomUUID()]
      )
    ).rejects.toMatchObject({ code: '23503' })
    await observer.query(
      `INSERT INTO execution_statistics
           (run_id,connector_id,status,next_attempt_at,reconciliation_deadline_at)
         VALUES ($1,$2,'pending',clock_timestamp(),clock_timestamp())`,
      [runId, connectorId]
    )
  } finally {
    await observer.query('DELETE FROM review_runs WHERE run_id=$1', [runId])
    await observer.end()
    await reviewStore.close()
  }
})

test('task phases and feedback retries survive snapshot persistence and read projection', async () => {
  const connectorId = `statistics-phases:${randomUUID()}`
  const runId = `run-${randomUUID()}`
  const reviewStore = new ReviewRunStore({
    connectionString: databaseUrl(),
    connectorId
  })
  await reviewStore.initialize()
  const observer = new Pool({ connectionString: databaseUrl() })
  const statistics = new ExecutionStatisticsStore({
    connectionString: databaseUrl(),
    connectorId,
    claimTimeoutMs: 1_000,
    initialDelayMs: 0,
    settlementWindowMs: 60_000
  })
  try {
    await observer.query(
      "INSERT INTO review_runs (run_id,connector_id,workflow,source_platform) VALUES ($1,$2,'repository-review','github')",
      [runId, connectorId]
    )
    await observer.query(
      "INSERT INTO executions (run_id,connector_id,status,started_at,finished_at) VALUES ($1,$2,'succeeded',clock_timestamp(),clock_timestamp())",
      [runId, connectorId]
    )
    const coordinates = [
      { agent: 'repository-triager', phase: 'draft', retry: null },
      { agent: 'repository-triager', phase: 'refinement', retry: null },
      { agent: 'repository-mitigator', phase: 'initial', retry: null },
      { agent: 'repository-mitigator', phase: 'feedback', retry: 1 },
      { agent: 'repository-mitigator', phase: 'feedback', retry: 2 }
    ]
    const snapshot = aggregateExecutionStatistics({
      roots: [{ id: 'root', traceId: 'trace', metadata: {} }],
      excludedNonReviewRootCount: 3,
      generations: coordinates.map(({ agent, phase, retry }, index) => ({
        id: `generation-${index}`,
        traceId: 'trace',
        model: 'probe-model',
        metadata: {
          sec_review_agent: agent,
          sec_review_agent_phase: phase,
          ...(retry === null ? {} : { sec_review_feedback_retry_index: String(retry) }),
          ls_provider: 'probe'
        },
        ...(index === 0 ? {} : { usageDetails: { input: 1, output: 1, total: 2 } })
      }))
    })
    await statistics.admitTerminalExecutions()
    for (const expected of ['pending', 'settled']) {
      const work = await statistics.claimNext()
      expect.assert(work)
      expect(await statistics.recordSnapshot(work, snapshot, 0)).toBe(expected)
    }
    const read = (await reviewStore.queries.getExecutionStatistics([runId])).get(runId)
    expect.assert(read)
    expect(read).toMatchObject({
      root_trace_count: 1,
      excluded_non_review_root_count: 3,
      observed_call_count: 5,
      usage_reported_call_count: 4,
      complete_token_call_count: 4,
      partial_tokens: 8
    })
    expect(read.token_usage.total_tokens).toBeNull()
    expect(
      read.groups.map((group) => [
        group.agent_phase,
        group.feedback_retry_index,
        group.model_call_count
      ])
    ).toStrictEqual([
      ['initial', null, 1],
      ['draft', null, 1],
      ['refinement', null, 1],
      ['feedback', 1, 1],
      ['feedback', 2, 1]
    ])
  } finally {
    await statistics.close()
    await observer.query('DELETE FROM review_runs WHERE run_id=$1', [runId])
    await observer.end()
    await reviewStore.close()
  }
})

test('concurrent discovery admits only eligible runs and preserves ownership until takeover', async () => {
  const connectionString = databaseUrl()
  const connectorId = randomUUID()
  const store = new ReviewRunStore({ connectionString, connectorId })
  const observer = new Pool({ connectionString })
  const statistics = new ExecutionStatisticsStore({
    connectionString,
    connectorId,
    claimTimeoutMs: 60_000,
    initialDelayMs: 0,
    settlementWindowMs: 600_000
  })
  const run = randomUUID()
  const rejected = randomUUID()
  const other = randomUUID()
  try {
    await store.initialize()
    await observer.query(
      `INSERT INTO review_runs (run_id, connector_id, workflow, source_platform)
       VALUES ($1, $4, 'issue-review', 'github'), ($2, $4, 'issue-review', 'github'),
              ($3, $5, 'issue-review', 'github')`,
      [run, rejected, other, connectorId, randomUUID()]
    )
    await observer.query(
      `INSERT INTO executions (run_id, connector_id, status, started_at, finished_at)
       SELECT run_id, connector_id, 'failed',
              CASE WHEN run_id <> $1 THEN now() - INTERVAL '1 minute' END, now()
       FROM review_runs WHERE run_id = ANY($2)`,
      [rejected, [run, rejected, other]]
    )
    expect(await statistics.claimNext()).toBeNull()
    await Promise.all([statistics.admitTerminalExecutions(), statistics.admitTerminalExecutions()])
    const rows = await observer.query(
      'SELECT run_id, status, reconciliation_deadline_at FROM execution_statistics WHERE run_id = ANY($1)',
      [[run, rejected, other]]
    )
    expect(rows.rows).toStrictEqual([
      { run_id: run, status: 'pending', reconciliation_deadline_at: null }
    ])
    const first = await statistics.claimNext()
    expect.assert(first)
    await statistics.admitTerminalExecutions()
    expect(await statistics.claimNext()).toBeNull()
    await observer.query(
      `UPDATE execution_statistics SET claimed_at = now() - INTERVAL '2 minutes'
       WHERE run_id = $1 AND claim_token = $2`,
      [run, first.claimToken]
    )
    const replacement = await statistics.claimNext()
    expect.assert(replacement)
    await expect(statistics.recordFailure(first, 1, 0)).rejects.toThrow(/claim was lost/)
    expect(await statistics.recordFailure(replacement, 1, 0)).toBe('unavailable')
    await statistics.admitTerminalExecutions()
    expect(await statistics.claimNext()).toBeNull()
  } finally {
    await statistics.close()
    await observer.end()
    await store.close()
  }
})

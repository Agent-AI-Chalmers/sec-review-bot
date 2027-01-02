import { randomUUID } from 'node:crypto'

import { Pool } from 'pg'
import { expect, test, type TestContext } from 'vitest'

import { ReviewRunStore } from '../../src/persistence/review-run-store.ts'
import { ExecutionStatisticsStore } from '../../src/statistics/execution-statistics-store.ts'
import { aggregateExecutionStatistics } from '../../src/statistics/execution-statistics.ts'
import { TOKEN_FIELDS } from '../../src/statistics/token-usage.ts'

const start = '2025-02-03T04:00:00.000Z'
const finish = '2025-02-03T04:10:00.000Z'

async function setup(t: TestContext) {
  const connectionString = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL
  expect.assert(connectionString, 'A disposable test database is required')
  const owner = randomUUID()
  const runId = randomUUID()
  const reviews = new ReviewRunStore({ connectionString, connectorId: owner })
  const db = new Pool({ connectionString })
  const queue = (connectorId: string) => {
    const store = new ExecutionStatisticsStore({
      connectionString,
      connectorId,
      claimTimeoutMs: 60_000,
      initialDelayMs: 30_000,
      settlementWindowMs: 600_000
    })
    t.onTestFinished(() => store.close())
    return store
  }
  t.onTestFinished(async () => {
    await Promise.all([db.end(), reviews.close()])
  })
  await reviews.initialize()
  const statistics = queue(owner)
  const runs: string[] = []
  t.onTestFinished(async () => {
    await db.query('DELETE FROM review_runs WHERE run_id = ANY($1)', [runs])
  })
  async function add(
    id: string = runId,
    {
      connectorId = owner,
      status = 'succeeded',
      startedAt = start,
      finishedAt = finish,
      workflow = 'issue-review'
    }: {
      connectorId?: string
      status?: string | null
      startedAt?: string | null
      finishedAt?: string
      workflow?: string
    } = {}
  ) {
    await db.query(
      "INSERT INTO review_runs (run_id,connector_id,workflow,source_platform) VALUES ($1,$2,$3,'github')",
      [id, connectorId, workflow]
    )
    runs.push(id)
    if (status !== null) {
      await db.query(
        'INSERT INTO executions (run_id,connector_id,status,started_at,finished_at) VALUES ($1,$2,$3,$4,$5)',
        [id, connectorId, status, startedAt, finishedAt]
      )
    }
  }
  async function claim() {
    const work = await statistics.claimNext()
    expect.assert(work)
    return work
  }
  async function read() {
    const summary = (await reviews.queries.getExecutionStatistics([runId])).get(runId)
    expect.assert(summary)
    return summary
  }
  return { db, owner, runId, reviews, statistics, queue, add, claim, read }
}

const usage = {
  input_tokens: 10,
  output_tokens: 2,
  total_tokens: 12,
  cache_read_input_tokens: 4,
  cache_creation_input_tokens: 3,
  reasoning_tokens: 1
}
const empty = aggregateExecutionStatistics({
  roots: [],
  generations: [],
  excludedNonReviewRootCount: 0
})
const root = { id: 'root', traceId: 'trace', metadata: { sec_review_agent: 'issue-analyzer' } }
const snapshot = aggregateExecutionStatistics({
  roots: [root],
  excludedNonReviewRootCount: 0,
  generations: [
    {
      id: 'generation',
      traceId: 'trace',
      model: 'test-model',
      metadata: {
        ...root.metadata,
        sec_review_agent_phase: 'initial',
        sec_review_batch_index: '1',
        sec_review_chunk_id: 'chunk',
        ls_provider: 'test-provider'
      },
      usageDetails: {
        input: 3,
        output: 1,
        total: 12,
        cache_read_input_tokens: 4,
        cache_creation_input_tokens: 3,
        reasoning: 1
      }
    }
  ]
})

test('snapshot rollback retains the prior groups and claim until a matching read settles them', async (t) => {
  const { db, statistics, runId, add, claim, read } = await setup(t)
  await add()
  await statistics.admitTerminalExecutions()
  const first = await claim()
  expect(first).toMatchObject({ runId, executionStartedAt: start, executionFinishedAt: finish })
  expect(await statistics.recordSnapshot(first, snapshot, 0)).toBe('pending')
  const second = await claim()
  // Fail after replacing the parent row and deleting its old groups.
  const duplicate = { ...snapshot.groups[0]!, model: 'different' }
  await expect(
    statistics.recordSnapshot(
      second,
      { ...snapshot, rootTraceCount: 9, groups: [duplicate, duplicate] },
      0
    )
  ).rejects.toMatchObject({ code: '23505' })
  expect(await read()).toMatchObject({
    reconciliation_status: 'reconciling',
    root_trace_count: 1,
    groups: [{ model: 'test-model' }]
  })
  expect(await statistics.recordSnapshot(second, snapshot, 0)).toBe('settled')
  expect(await statistics.claimNext()).toBeNull()
  const { updated_at, settled_at, ...summary } = await read()
  expect(summary).toStrictEqual({
    reconciliation_status: 'settled',
    ingestion_status: 'settled',
    complete_token_call_count: 1,
    partial_tokens: null,
    root_trace_count: 1,
    excluded_non_review_root_count: 0,
    observed_call_count: 1,
    usage_reported_call_count: 1,
    token_usage: usage,
    groups: [
      {
        agent_name: 'issue-analyzer',
        case_id: null,
        delivery_id: null,
        agent_phase: 'initial',
        feedback_retry_index: null,
        batch_index: 1,
        chunk_id: 'chunk',
        provider: 'test-provider',
        model: 'test-model',
        model_call_count: 1,
        usage_reported_call_count: 1,
        token_usage: usage
      }
    ]
  })
  const persisted = await db.query<{ updated_at: string; settled_at: string }>(
    'SELECT updated_at::text,settled_at::text FROM execution_statistics WHERE run_id=$1',
    [runId]
  )
  expect.assert(settled_at)
  expect(Date.parse(updated_at)).toBe(Date.parse(persisted.rows[0]!.updated_at))
  expect(Date.parse(settled_at)).toBe(Date.parse(persisted.rows[0]!.settled_at))
  // Both tables project bigint counters as JSON numbers.
  for (const table of ['execution_statistics', 'execution_statistics_groups']) {
    for (const field of TOKEN_FIELDS) {
      await expect(
        db.query('UPDATE ' + table + ' SET ' + field + '=$2 WHERE run_id=$1', [
          runId,
          Number.MAX_SAFE_INTEGER + 1
        ])
      ).rejects.toMatchObject({ code: '23514' })
    }
  }
})

test.for(['no_observations', 'partial_window', 'settled'] as const)(
  'only identical non-empty reads settle early, final outcome %s',
  async (outcome, t) => {
    const { db, statistics, runId, add, claim, read } = await setup(t)
    await add()
    await statistics.admitTerminalExecutions()
    expect(await statistics.recordSnapshot(await claim(), empty, 0)).toBe('pending')
    expect(await statistics.recordSnapshot(await claim(), empty, 0)).toBe('pending')
    if (outcome === 'settled') {
      expect(await statistics.recordSnapshot(await claim(), snapshot, 0)).toBe('pending')
    }
    await db.query(
      "UPDATE execution_statistics SET reconciliation_deadline_at=now()-interval '1 second' WHERE run_id=$1",
      [runId]
    )
    const last = outcome === 'no_observations' ? empty : snapshot
    expect(await statistics.recordSnapshot(await claim(), last, 0)).toBe(outcome)
    expect(await read()).toMatchObject({
      reconciliation_status: 'settled',
      ingestion_status: outcome,
      token_usage: last.tokenUsage
    })
  }
)

test('confirmation, failures and rate limiting defer only their own next attempts', async (t) => {
  const { db, statistics, runId, add, claim, read } = await setup(t)
  await add()
  await statistics.admitTerminalExecutions()
  const schedule = await db.query<{ when: Date }>(
    'SELECT next_attempt_at AS "when" FROM execution_statistics WHERE run_id=$1',
    [runId]
  )
  expect(schedule.rows[0]?.when.toISOString()).toBe('2025-02-03T04:10:30.000Z')
  for (const [step, delay, failures] of [
    ['snapshot', 60_000, 0],
    ['failure', 70_000, 1],
    ['rate', 80_000, 1]
  ] as const) {
    const work = await claim()
    const before = await db.query<{ instant: string }>('SELECT clock_timestamp()::text AS instant')
    const result =
      step === 'snapshot'
        ? await statistics.recordSnapshot(work, snapshot, delay)
        : step === 'failure'
          ? await statistics.recordFailure(work, 2, delay)
          : await statistics.recordRateLimit(work, delay)
    expect(result).toBe('pending')
    expect(await statistics.claimNext()).toBeNull()
    const scheduled = await db.query(
      `SELECT consecutive_failure_count, claim_token, claimed_at, settled_at,
          next_attempt_at - $2::bigint * interval '1 millisecond'
          BETWEEN $3::timestamptz AND clock_timestamp() AS delayed
       FROM execution_statistics WHERE run_id=$1`,
      [runId, delay, before.rows[0]?.instant]
    )
    expect(scheduled.rows).toEqual([
      {
        consecutive_failure_count: failures,
        claim_token: null,
        claimed_at: null,
        settled_at: null,
        delayed: true
      }
    ])
    await db.query('UPDATE execution_statistics SET next_attempt_at=now() WHERE run_id=$1', [runId])
  }
  expect(await statistics.recordSnapshot(await claim(), snapshot, 0)).toBe('settled')
  expect((await read()).ingestion_status).toBe('settled')
  const reset = await db.query(
    'SELECT consecutive_failure_count FROM execution_statistics WHERE run_id=$1',
    [runId]
  )
  expect(reset.rows).toEqual([{ consecutive_failure_count: 0 }])
})

test.for(['already expired', 'backoff crosses deadline'])(
  'rate limit closes at the deadline when %s',
  async (mode, t) => {
    const { db, statistics, runId, add, claim } = await setup(t)
    await add()
    await statistics.admitTerminalExecutions()
    const work = await claim()
    await db.query(
      "UPDATE execution_statistics SET reconciliation_deadline_at=now()+$2::int*interval '1 second' WHERE run_id=$1",
      [runId, mode === 'already expired' ? -1 : 60]
    )
    expect(await statistics.recordRateLimit(work, 120_000)).toBe('unavailable')
    const result = await db.query(
      `SELECT status,ingestion_status,failure_code,consecutive_failure_count,settled_at IS NOT NULL AS settled,
    next_attempt_at=reconciliation_deadline_at AS capped FROM execution_statistics WHERE run_id=$1`,
      [runId]
    )
    expect(result.rows).toEqual([
      {
        status: 'unavailable',
        ingestion_status: 'unavailable',
        failure_code: 'LANGFUSE_RATE_LIMITED',
        consecutive_failure_count: 0,
        settled: true,
        capped: true
      }
    ])
  }
)

test('statistics require an execution owned by the same connector', async (t) => {
  const { owner, runId, db, add } = await setup(t)
  await add(runId, { status: null })
  const insert = (connectorId: string) =>
    db.query(
      "INSERT INTO execution_statistics (run_id,connector_id,status,next_attempt_at) VALUES ($1,$2,'pending',now())",
      [runId, connectorId]
    )
  await expect(insert(owner)).rejects.toMatchObject({ code: '23503' })
  await db.query("INSERT INTO executions (run_id,connector_id,status) VALUES ($1,$2,'pending')", [
    runId,
    owner
  ])
  await expect(insert(randomUUID())).rejects.toMatchObject({ code: '23503' })
  await insert(owner)
})

test('concurrent discovery and claims isolate connectors and skip incomplete executions', async (t) => {
  const { db, runId, statistics, queue, add, read, reviews } = await setup(t)
  const otherId = randomUUID()
  const excluded = randomUUID()
  const otherRun = randomUUID()
  const other = queue(otherId)
  await add(runId, { status: 'failed' })
  await add(excluded, { status: 'failed', startedAt: null })
  await add(otherRun, { connectorId: otherId })
  expect(await statistics.claimNext()).toBeNull()
  await Promise.all([statistics.admitTerminalExecutions(), statistics.admitTerminalExecutions()])
  const rows = await db.query(
    'SELECT run_id,status,reconciliation_deadline_at FROM execution_statistics WHERE run_id=ANY($1)',
    [[runId, excluded, otherRun]]
  )
  expect(rows.rows).toEqual([
    { run_id: runId, status: 'pending', reconciliation_deadline_at: null }
  ])
  expect((await read()).reconciliation_status).toBe('pending')
  expect(await other.claimNext()).toBeNull()
  await other.admitTerminalExecutions()
  expect((await reviews.queries.getExecutionStatistics([otherRun])).size).toBe(0)
  const claims = await Promise.all([statistics.claimNext(), statistics.claimNext()])
  expect(claims.map((c) => c?.runId).filter(Boolean)).toEqual([runId])
  expect((await other.claimNext())?.runId).toBe(otherRun)
})

test('eligible work follows due time and breaks ties by run id', async (t) => {
  const { runId, add, statistics, claim } = await setup(t)
  const ids = ['a-', 'b-', 'c-'].map((prefix) => prefix + runId)
  await add(ids[0], { finishedAt: '2025-02-03T04:11:00.000Z' })
  await add(ids[2])
  await add(ids[1])
  await statistics.admitTerminalExecutions()
  expect([(await claim()).runId, (await claim()).runId, (await claim()).runId]).toEqual([
    ids[1],
    ids[2],
    ids[0]
  ])
})

test('takeover preserves the first deadline and fences every write by the former owner', async (t) => {
  const { db, statistics, runId, add, claim } = await setup(t)
  await add()
  await statistics.admitTerminalExecutions()
  const first = await claim()
  const firstWindow = await db.query<{ future: boolean; deadline: string }>(
    'SELECT reconciliation_deadline_at > now() AS future, reconciliation_deadline_at::text AS deadline FROM execution_statistics WHERE run_id=$1',
    [runId]
  )
  expect(firstWindow.rows[0]?.future).toBe(true)
  await statistics.admitTerminalExecutions()
  await db.query(
    "UPDATE execution_statistics SET claimed_at=now()-interval '10 seconds' WHERE run_id=$1",
    [runId]
  )
  expect(await statistics.claimNext()).toBeNull()
  await db.query(
    "UPDATE execution_statistics SET claimed_at=now()-interval '2 minutes' WHERE run_id=$1",
    [runId]
  )
  const replacement = await claim()
  expect(replacement.claimToken).not.toBe(first.claimToken)
  await expect(statistics.recordSnapshot(first, snapshot, 0)).rejects.toThrow(/claim was lost/)
  await expect(statistics.recordFailure(first, 1, 0)).rejects.toThrow(/claim was lost/)
  await expect(statistics.recordRateLimit(first, 10_000)).rejects.toThrow(/claim was lost/)
  expect(await statistics.recordFailure(replacement, 1, 0)).toBe('unavailable')
  const result = await db.query(
    `SELECT consecutive_failure_count,failure_code,ingestion_status,reconciliation_deadline_at::text AS deadline
    FROM execution_statistics WHERE run_id=$1`,
    [runId]
  )
  expect(result.rows).toEqual([
    {
      consecutive_failure_count: 1,
      failure_code: 'LANGFUSE_UNAVAILABLE',
      ingestion_status: 'unavailable',
      deadline: firstWindow.rows[0]?.deadline
    }
  ])
  await statistics.admitTerminalExecutions()
  expect(await statistics.claimNext()).toBeNull()
})

test('changed observations replace old groups, preserve feedback phases and retain partial usage', async (t) => {
  const { runId, statistics, add, claim, read } = await setup(t)
  await add(runId, { workflow: 'repository-review' })
  const coordinates = [
    { agent: 'repository-triager', phase: 'draft', retry: null },
    { agent: 'repository-triager', phase: 'refinement', retry: null },
    { agent: 'repository-mitigator', phase: 'initial', retry: null },
    { agent: 'repository-mitigator', phase: 'feedback', retry: 1 },
    { agent: 'repository-mitigator', phase: 'feedback', retry: 2 }
  ]
  const next = aggregateExecutionStatistics({
    roots: [root],
    excludedNonReviewRootCount: 3,
    generations: coordinates.map(({ agent, phase, retry }, index) => ({
      id: 'generation-' + index,
      traceId: 'trace',
      model: 'probe-model',
      metadata: {
        sec_review_agent: agent,
        sec_review_agent_phase: phase,
        ...(retry === null ? {} : { sec_review_feedback_retry_index: String(retry) }),
        ls_provider: 'probe'
      },
      ...(index === 0
        ? {}
        : { usageDetails: index === 1 ? { input: 7 } : { input: 1, output: 1, total: 2 } })
    }))
  })
  await statistics.admitTerminalExecutions()
  expect(await statistics.recordSnapshot(await claim(), snapshot, 0)).toBe('pending')
  expect(await statistics.recordSnapshot(await claim(), next, 0)).toBe('pending')
  expect(await statistics.recordSnapshot(await claim(), next, 0)).toBe('settled')
  const summary = await read()
  expect(summary).toMatchObject({
    root_trace_count: 1,
    excluded_non_review_root_count: 3,
    observed_call_count: 5,
    usage_reported_call_count: 4,
    complete_token_call_count: 3,
    partial_tokens: 13,
    token_usage: { total_tokens: null }
  })
  expect(
    summary.groups.map((group) => [
      group.agent_phase,
      group.feedback_retry_index,
      group.model_call_count
    ])
  ).toEqual([
    ['initial', null, 1],
    ['draft', null, 1],
    ['refinement', null, 1],
    ['feedback', 1, 1],
    ['feedback', 2, 1]
  ])
})

import { randomUUID } from 'node:crypto'

import Fastify from 'fastify'
import { Pool } from 'pg'
import { expect } from 'vitest'

import {
  REVIEW_RUNS_FASTIFY_OPTIONS,
  registerReviewRunsRoutes
} from '../../src/http/server-surface.ts'
import { ReviewRunStore, type DroppedRunRow } from '../../src/persistence/review-run-store.ts'
import type { RunNoticeWork } from '../../src/shapes.ts'
import { test, requireTestDatabase } from './store-fixture.ts'

function create(store: ReviewRunStore, runId: string = `run-${randomUUID()}`) {
  return store.admissions.create({
    workflow: 'issue-review',
    run_id: runId,
    publish_context: { repo: 'octo/example' },
    execution_input: { secret: runId }
  })
}

test('every axis, publication step and event belongs to the connector that owns the run', async ({
  store,
  pool
}) => {
  const {
    record: { run_id }
  } = await create(store)
  // Test the composite FK independently of primary keys and English server messages.
  for (const table of ['executions', 'preparations', 'publications', 'review_run_events']) {
    await expect(
      pool.query(`UPDATE ${table} SET connector_id='intruder' WHERE run_id=$1`, [run_id]),
      table
    ).rejects.toMatchObject({ code: '23503', table })
  }
  await expect(
    pool.query(
      `INSERT INTO publication_steps (connector_id, run_id, step_key, status)
        VALUES ('intruder', $1, 'step', 'pending')`,
      [run_id]
    )
  ).rejects.toMatchObject({ code: '23503', table: 'publication_steps' })
})

test('the failure notice cannot be recreated under another connector', async ({ store, pool }) => {
  const {
    record: { run_id },
    preparation_token
  } = await create(store)
  expect.assert(preparation_token)
  await store.preparations.fail(run_id, preparation_token, {
    code: 'REVIEW_START_FAILED',
    message: 'boom'
  })
  expect((await store.queries.getRun(run_id))?.notices).toMatchObject([
    { kind: 'failure', status: 'pending', axis: 'preparation', reason_code: 'REVIEW_START_FAILED' }
  ])
  // Reuse the real event, freeing its unique key so only the connector is wrong.
  const removed = await pool.query<{ source_event_id: string }>(
    'DELETE FROM run_notices WHERE run_id=$1 RETURNING source_event_id::text',
    [run_id]
  )
  const event = removed.rows[0]?.source_event_id
  expect.assert(event)
  await expect(
    pool.query(
      `INSERT INTO run_notices (run_id, connector_id, source_event_id, status, kind, axis)
     VALUES ($1, 'intruder', $2, 'pending', 'failure', 'preparation')`,
      [run_id, event]
    )
  ).rejects.toMatchObject({ code: '23503', table: 'run_notices' })
  const stored = await pool.query('SELECT 1 FROM run_notices WHERE run_id=$1', [run_id])
  expect(stored.rows).toStrictEqual([])
  expect((await store.queries.getRun(run_id))?.notices).toStrictEqual([])
})

test('admission creates exactly one executions row alongside the run trunk', async ({
  store,
  pool
}) => {
  const {
    record: { run_id }
  } = await create(store)
  const executions = await pool.query(
    'SELECT status, started_at, claim_token, claimed_at FROM executions WHERE run_id=$1',
    [run_id]
  )
  expect(executions.rows).toStrictEqual([
    { status: 'pending', started_at: null, claim_token: null, claimed_at: null }
  ])
  const publication = await pool.query('SELECT input FROM publications WHERE run_id=$1', [run_id])
  expect(publication.rows).toStrictEqual([{ input: { repo: 'octo/example' } }])
  const trunk = await pool.query<{
    column_name: string
  }>(`SELECT column_name FROM information_schema.columns
       WHERE table_schema='public' AND table_name='review_runs'`)
  const columns = trunk.rows.map(({ column_name }) => column_name)
  expect(columns).toContain('run_id')
  for (const moved of [
    'runner_status',
    'execution_input',
    'runner_failure_code',
    'artifact_storage',
    'workflow_result',
    'recovery_claim_token',
    'started_at',
    'publish_context'
  ]) {
    expect(columns).not.toContain(moved)
  }
})

for (const axis of ['executions', 'preparations', 'publications'] as const) {
  test(`a missing ${axis} row is reported even on a filtered page`, async ({ stores, pool }) => {
    const dropped: DroppedRunRow[] = []
    const store = await stores.open({ onDroppedRunRow: (entry) => dropped.push(entry) })
    const {
      record: { run_id }
    } = await create(store)
    await pool.query(`DELETE FROM ${axis} WHERE run_id=$1`, [run_id])
    const queries = store.queries
    for (const filters of [
      {},
      {
        preparation_status: 'preparing',
        execution_status: 'pending',
        publication_status: 'pending'
      }
    ] as const) {
      const page = await queries.listRunsPage(filters)
      expect(page.runs).toStrictEqual([])
      expect(page.dropped.map((entry) => entry.run_id)).toStrictEqual([run_id])
      expect(page.dropped[0]?.error).toBeInstanceOf(Error)
    }
    const unknown = randomUUID()
    expect(await queries.runExists(unknown)).toBe(false)
    expect(await queries.getRun(unknown)).toBeNull()
    expect(dropped).toStrictEqual([])
    // History is owned by the trunk, even if the assembled record is unreadable.
    expect(await queries.runExists(run_id)).toBe(true)
    expect(await queries.listEvents(run_id)).toHaveLength(3)
    expect(await queries.getRun(run_id)).toBeNull()
    expect(dropped.map((entry) => entry.run_id)).toStrictEqual([run_id])
    expect(dropped[0]?.error).toBeInstanceOf(Error)
  })
}

test('ingress replay keeps the original run, input and claim ownership', async ({ store }) => {
  const identity = {
    ingress_kind: 'github_webhook',
    ingress_key: `delivery:${randomUUID()}`,
    workflow: 'issue-review'
  } as const
  const original = await store.admissions.admit({
    ...identity,
    run_id: randomUUID(),
    publish_context: { repo: 'first' }
  })
  const replay = await store.admissions.admit({
    ...identity,
    run_id: randomUUID(),
    publish_context: { repo: 'other' }
  })
  expect(original.created).toBe(true)
  expect.assert(original.preparation_token)
  expect(replay).toMatchObject({
    created: false,
    preparation_token: null,
    record: {
      ...identity,
      preparation: { attempt_count: 1 },
      connector_id: store.connectorId,
      run_id: original.record.run_id,
      publish_context: { repo: 'first' }
    }
  })
})

test('Review Runs readiness route rejects a schema ledger from a newer application', async ({
  pool: observer
}) => {
  const schema = `readiness_${randomUUID().replaceAll('-', '')}`
  await observer.query(`CREATE SCHEMA ${schema}`)
  const pool = new Pool({
    connectionString: requireTestDatabase(),
    options: `-c search_path=${schema},public`
  })
  const store = new ReviewRunStore({
    pool,
    connectorId: `review-runs-test:${randomUUID()}`
  })
  const app = Fastify(REVIEW_RUNS_FASTIFY_OPTIONS)
  let poolClosed = false
  try {
    await store.initialize()
    await registerReviewRunsRoutes(app, {
      store,
      serviceToken: 'service-token',
      readToken: 'read-token'
    })
    await app.ready()
    async function expectReady(status: 200 | 503) {
      const response = await app.inject({ method: 'GET', url: '/readyz' })
      expect(response.statusCode).toBe(status)
      expect(response.json()).toStrictEqual({ status: status === 200 ? 'ok' : 'unavailable' })
    }
    await expectReady(200)
    await pool.query(
      `INSERT INTO schema_versions (version,name,checksum)
       VALUES (999999, 'newer_application', '0000000000000000000000000000000000000000000000000000000000000000')`
    )
    await expectReady(503)

    await pool.query('DELETE FROM schema_versions WHERE version=999999')
    await pool.query('DELETE FROM schema_versions WHERE version=1')
    await expectReady(503)

    await pool.end()
    poolClosed = true
    await expectReady(503)
  } finally {
    await app.close()
    if (!poolClosed) {
      await store.close()
    }
    await observer.query(`DROP SCHEMA ${schema} CASCADE`)
  }
})

test('the connector can claim and reclaim a failure notice through the HTTP API', async ({
  stores
}) => {
  const store = await stores.open({ claimTimeoutMs: 0 })
  const app = Fastify(REVIEW_RUNS_FASTIFY_OPTIONS)
  try {
    await registerReviewRunsRoutes(app, {
      store,
      serviceToken: 'service-token',
      readToken: 'read-token'
    })
    const runId = `run-${randomUUID()}`
    const input = { repository: 'octo/example' }
    const admission = await store.admissions.create({
      workflow: 'issue-review',
      run_id: runId,
      preparation_input: input,
      publish_context: {}
    })
    expect.assert(admission.preparation_token)
    await store.preparations.fail(runId, admission.preparation_token, {
      code: 'REVIEW_START_FAILED',
      message: 'preparation could not start'
    })

    const claim = async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/v1/run-notices/claims/next',
        headers: { authorization: 'Bearer service-token' }
      })
      expect(response.statusCode, response.body).toBe(200)
      return response.json<RunNoticeWork>()
    }
    const first = await claim()
    expect(first.notice_id).toBeTypeOf('string')
    expect(first.claim_token).toBeTypeOf('string')
    expect(first).toStrictEqual({
      notice_id: first.notice_id,
      run_id: runId,
      input,
      kind: 'failure',
      axis: 'preparation',
      reason_code: 'REVIEW_START_FAILED',
      claim_token: first.claim_token
    })
    const next = await claim()
    expect(next).toStrictEqual({ ...first, claim_token: next.claim_token })
    expect(next.claim_token).not.toBe(first.claim_token)
    expect(await store.notices.renewClaim(first.notice_id, first.claim_token)).toBe(false)
    expect(await store.notices.renewClaim(next.notice_id, next.claim_token)).toBe(true)
  } finally {
    await app.close()
  }
})

test('run reads and polling are fenced to their connector', async ({ store, stores }) => {
  const {
    record: { run_id },
    preparation_token
  } = await create(store)
  expect.assert(preparation_token)
  await store.submissionTransitions.markQueued(run_id, preparation_token, {})
  const other = await stores.open()
  expect(await other.queries.runExists(run_id)).toBe(false)
  expect(await other.queries.getRun(run_id)).toBeNull()
  expect(await other.queries.listEvents(run_id)).toStrictEqual([])
  expect(await other.queries.listRunsPage()).toStrictEqual({
    runs: [],
    next_cursor: null,
    dropped: []
  })
  expect(await other.queries.listActiveRuns()).toStrictEqual({ runs: [], dropped: [] })
})

test('a restart preserves the full timestamp and run ID ordering across a page boundary', async ({
  store,
  stores,
  pool
}) => {
  const prefix = randomUUID()
  const newest = prefix + '-a'
  const upperTie = prefix + '-c'
  const lowerTie = prefix + '-b'
  const oldest = prefix + '-d'
  const runIds = [newest, upperTie, lowerTie, oldest]
  // One public millisecond, three database timestamps. The equal pair straddles the cursor.
  const times = [
    '2026-01-01T00:00:00.111888Z',
    '2026-01-01T00:00:00.111222Z',
    '2026-01-01T00:00:00.111222Z',
    '2026-01-01T00:00:00.111001Z'
  ]
  for (const id of runIds) {
    await create(store, id)
  }
  await pool.query(
    `UPDATE review_runs r SET created_at=t.stamp
     FROM unnest($1::text[],$2::timestamptz[]) AS t(id,stamp)
     WHERE r.run_id=t.id`,
    [runIds, times]
  )
  const { queries } = await stores.restart(store)
  const first = await queries.listRunsPage({ limit: 2 })
  expect.assert(first.next_cursor)
  const last = await queries.listRunsPage({ limit: 2, cursor: first.next_cursor })
  expect(first.runs.map((run) => run.run_id)).toStrictEqual([newest, upperTie])
  expect(last.runs.map((run) => run.run_id)).toStrictEqual([lowerTie, oldest])
  expect(last.next_cursor).toBeNull()
  for (const run of [...first.runs, ...last.runs]) {
    expect(run.created_at).toBe('2026-01-01T00:00:00.111Z')
    expect(run.execution_input).toStrictEqual({ secret: run.run_id })
  }
  expect((await queries.getRun(newest))?.execution_input).toStrictEqual({ secret: newest })
  const window = await queries.listRunsPage({
    from: '2026-01-01T00:00:00.111222Z',
    to: '2026-01-01T00:00:00.111888Z'
  })
  expect(window.runs.map((run) => run.run_id)).toStrictEqual([upperTie, lowerTie])
})

test('status and workflow filters apply before the page limit', async ({ store, pool }) => {
  const failed = await create(store)
  const id = failed.record.run_id
  expect.assert(failed.preparation_token)
  await store.preparations.fail(id, failed.preparation_token, {
    code: 'PREPARATION_FAILED',
    message: 'failed before newer runs were admitted'
  })
  const pending = await create(store)
  const repo = await store.admissions.create({
    workflow: 'repository-review',
    run_id: randomUUID(),
    publish_context: {}
  })
  await pool.query(
    "UPDATE review_runs SET created_at=created_at-interval '1 day' WHERE run_id=$1",
    [id]
  )
  // Execution and publication never started when preparation failed.
  for (const filter of [
    { execution_status: 'skipped' },
    { publication_status: 'skipped' },
    { preparation_status: 'failed' }
  ] as const) {
    const page = await store.queries.listRunsPage({ ...filter, limit: 1 })
    expect(page.runs).toMatchObject([{ run_id: id, preparation: { status: 'failed' } }])
    expect(page.next_cursor).toBeNull()
  }
  const preparing = await store.queries.listRunsPage({ preparation_status: 'preparing' })
  expect(preparing.runs.map((run) => run.run_id).sort()).toStrictEqual(
    [pending.record.run_id, repo.record.run_id].sort()
  )
  for (const run of preparing.runs) {
    expect(run.preparation?.status).toBe('preparing')
  }
  const repository = await store.queries.listRunsPage({ workflow: 'repository-review' })
  expect(repository.runs).toMatchObject([{ run_id: repo.record.run_id }])
  const github = await store.queries.listRunsPage({ source_platform: 'github' })
  expect(github.runs).toHaveLength(3)
  for (const run of github.runs) {
    expect(run.source_platform).toBe('github')
  }
})

test('an unreadable page advances past the damaged row to a healthy run', async ({
  store,
  pool
}) => {
  const healthy = await create(store)
  const bad = await create(store)
  await pool.query(
    "UPDATE review_runs SET created_at=created_at+interval '1 day' WHERE run_id=$1",
    [bad.record.run_id]
  )
  await pool.query('DELETE FROM executions WHERE run_id=$1', [bad.record.run_id])
  const page = await store.queries.listRunsPage({ limit: 1 })
  expect(page.runs).toStrictEqual([])
  expect(page.dropped).toMatchObject([{ run_id: bad.record.run_id }])
  expect.assert(page.next_cursor)
  const next = await store.queries.listRunsPage({ limit: 1, cursor: page.next_cursor })
  expect(next.runs).toStrictEqual([healthy.record])
  expect(next.dropped).toStrictEqual([])
  expect(next.next_cursor).toBeNull()
})

test('a broken artifact or missing axis cannot suppress healthy work', async ({ store, pool }) => {
  const healthy = randomUUID()
  const broken = randomUUID()
  const invalidStatus = randomUUID()
  const noPreparation = randomUUID()
  const noPublication = randomUUID()
  const damaged = [broken, invalidStatus, noPreparation, noPublication].sort()
  for (const id of [healthy, ...damaged]) {
    const admission = await create(store, id)
    expect.assert(admission.preparation_token)
    await store.submissionTransitions.markQueued(id, admission.preparation_token, {})
  }
  const pending = await create(store)
  await pool.query('UPDATE executions SET artifact_storage=$2::jsonb WHERE run_id=$1', [
    broken,
    { status: 'available' }
  ])
  await pool.query('UPDATE executions SET artifact_storage=$2::jsonb WHERE run_id=$1', [
    invalidStatus,
    { status: ['failed'] }
  ])
  await pool.query('DELETE FROM preparations WHERE run_id=$1', [noPreparation])
  await pool.query('DELETE FROM publications WHERE run_id=$1', [noPublication])
  const active = await store.queries.listActiveRuns()
  expect(active.dropped.map((row) => row.run_id).sort()).toStrictEqual(damaged)
  expect(active.runs).toStrictEqual([
    { run_id: healthy, workflow: 'issue-review', execution: { status: 'queued' } }
  ])
  const page = await store.queries.listRunsPage()
  expect(page.dropped.map((row) => row.run_id).sort()).toStrictEqual(damaged)
  expect(page.runs.map((row) => row.run_id).sort()).toStrictEqual(
    [healthy, pending.record.run_id].sort()
  )
})

test('an unknown run rejects submission with 404', async ({ store }) => {
  await expect(
    store.submissionTransitions.markQueued(randomUUID(), randomUUID(), {})
  ).rejects.toMatchObject({ statusCode: 404 })
})

test('a recovery claim is valid only on an uncertain execution', async ({ store, pool }) => {
  const {
    record: { run_id }
  } = await create(store)
  function claim() {
    return pool.query(
      `UPDATE executions SET claim_token=$2, claimed_at=clock_timestamp()
        WHERE run_id=$1`,
      [run_id, randomUUID()]
    )
  }
  const violation = { code: '23514', table: 'executions' }
  await expect(claim()).rejects.toMatchObject(violation)
  await pool.query("UPDATE executions SET status='uncertain' WHERE run_id=$1", [run_id])
  expect((await claim()).rowCount).toBe(1)
  await expect(
    pool.query(
      "UPDATE executions SET status='queued', started_at=clock_timestamp() WHERE run_id=$1",
      [run_id]
    )
  ).rejects.toMatchObject(violation)
})

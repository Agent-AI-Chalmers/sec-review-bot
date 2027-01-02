import { URLSearchParams } from 'node:url'

import Fastify, { type LightMyRequestResponse } from 'fastify'
import { expect, test as base, vi } from 'vitest'

import type {
  ExecutionStatisticsSummary,
  PublicationStepRecord
} from '../src/contract-types.generated.ts'
import { DeterministicReviewRunError, PUBLICATION_STEP_ERROR_CODES } from '../src/errors.ts'
import * as execution from '../src/execution-client.ts'
import {
  REVIEW_RUNS_FASTIFY_OPTIONS,
  registerReviewRunsRoutes
} from '../src/http/server-surface.ts'
import { observeRun } from '../src/observability.ts'
import { encodeRunListCursor } from '../src/persistence/review-run-queries.ts'
import { ReviewRunStore } from '../src/persistence/review-run-store.ts'
import { submissionRun } from './submission-run.ts'

const id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301'
const run = '/v1/runs/' + id
const internal = '/v1/internal/runs/' + id
const publication = run + '/publication'
const key = 'issue:draft-pr'
const step = publication + '/steps/' + key
const token = 'claim-token'
const read = { authorization: 'Bearer read-token' }
const service = { authorization: 'Bearer service-token' }
const admin = { authorization: 'Bearer admin-token' }
const record = submissionRun(id, 'pending')
const input = { revision: 'v1' }
const publish_context = { target: 'issue-7' }
const admission = {
  workflow: record.workflow,
  publish_context,
  preparation_input_version: 'v1',
  preparation_input: { kind: 'test' },
  ingress_kind: 'github_webhook',
  ingress_key: 'delivery-7'
}
const failure = { code: 'UPSTREAM_REJECTED', message: 'missing input' }

const options = { readToken: 'read-token', serviceToken: 'service-token' }

// Compile the real router once. The store stays uninitialized and Vitest restores each
// test's method spies, so an unexpected database call fails locally.
const test = base
  // oxlint-disable-next-line no-empty-pattern
  .extend('store', { scope: 'file' }, async ({}, { onCleanup }) => {
    const store = new ReviewRunStore({ connectorId: record.connector_id })
    onCleanup(() => store.close())
    return store
  })
  .extend('api', { scope: 'file' }, async ({ store }, { onCleanup }) => {
    const app = Fastify(REVIEW_RUNS_FASTIFY_OPTIONS)
    onCleanup(() => app.close())
    await registerReviewRunsRoutes(app, { ...options, store, adminToken: 'admin-token' })
    await app.ready()

    function get(url: string, headers: Record<string, string> = read) {
      return app.inject({ method: 'GET', url, headers })
    }

    function post(
      url: string,
      payload?: object | string,
      headers: Record<string, string> = service
    ) {
      return app.inject({
        method: 'POST',
        url,
        ...(payload === undefined
          ? { headers }
          : { payload, headers: { ...headers, 'content-type': 'application/json' } })
      })
    }

    return { get, post }
  })

function response(reply: LightMyRequestResponse, status = 200) {
  expect(reply.statusCode, reply.body).toBe(status)
  return reply.json<unknown>()
}

test('only readiness depends on a usable store and its failure is logged locally', async ({
  api,
  store
}) => {
  const ready = vi
    .spyOn(store, 'checkReadiness')
    .mockResolvedValueOnce()
    .mockRejectedValue(new Error('connection refused'))
  const log = vi.spyOn(console, 'info').mockImplementation(() => {})
  expect(response(await api.get('/healthz', {}))).toStrictEqual({ status: 'ok' })
  expect(ready).not.toHaveBeenCalled()
  expect(response(await api.get('/readyz', {}))).toStrictEqual({ status: 'ok' })
  expect(response(await api.get('/readyz', {}), 503)).toStrictEqual({ status: 'unavailable' })
  expect(ready).toHaveBeenCalledTimes(2)
  expect(log).toHaveBeenCalledOnce()
  expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
    event: 'review_runs_readiness_failed',
    connector_id: record.connector_id,
    message: 'connection refused'
  })
})

test('unknown routes return the not-found envelope', async ({ api }) => {
  expect(response(await api.get('/v1/nope', {}), 404)).toStrictEqual({ error: 'not_found' })
})

test('run reads and admissions require their own bearer token', async ({ api }) => {
  for (const reply of [
    await api.get('/v1/runs', {}),
    await api.get('/v1/runs', service),
    await api.post('/v1/runs', admission, {}),
    await api.post('/v1/runs', admission, read)
  ]) {
    expect(response(reply, 401)).toStrictEqual({ error: 'unauthorized' })
  }
})

test('an internal failure is identifiable in the log and opaque on the wire', async ({
  api,
  store
}) => {
  const message = 'available artifact storage record is missing its artifact'
  vi.spyOn(store.queries, 'getRun').mockRejectedValue(new Error(message))
  const log = vi.spyOn(console, 'error').mockImplementation(() => {})
  expect(response(await api.get(internal, service), 500)).toStrictEqual({ error: 'Internal error' })
  expect(log).toHaveBeenCalledOnce()
  expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
    event: 'review_runs_request_failed',
    run_id: id,
    message
  })
})

test('a malformed, oversized or out-of-contract body never reaches admission', async ({
  api,
  store
}) => {
  const admit = vi.spyOn(store.admissions, 'admit')
  expect(response(await api.post('/v1/runs', '{not json'), 400)).toStrictEqual({
    error: 'Request body must be valid JSON.',
    code: 'INVALID_BODY'
  })
  expect(
    response(
      await api.post('/v1/runs', { ...admission, ingress_key: 'a'.repeat(1024 * 1024 + 1) }),
      413
    )
  ).toStrictEqual({ error: 'Request body is too large.' })
  for (const body of [
    { ...admission, workflow: undefined },
    { ...admission, preparation_input: undefined },
    { ...admission, preparation_input_version: undefined },
    { ...admission, run_id: id }
  ]) {
    expect(response(await api.post('/v1/runs', body), 400)).toMatchObject({ code: 'INVALID_BODY' })
  }
  expect(admit).not.toHaveBeenCalled()
})

test('a malformed run id is reported as a path error', async ({ api }) => {
  const reply = await api.post('/v1/runs/not-a-uuid/submission', {
    preparation_token: token,
    publish_context,
    input
  })
  expect(response(reply, 400)).toMatchObject({ code: 'INVALID_PATH_PARAMETER' })
})

test('invalid filters and undecodable cursors do not restart pagination', async ({
  api,
  store
}) => {
  const page = vi.spyOn(store.queries, 'listRunsPage')
  for (const filter of [
    'limit=abc',
    'limit=10.5',
    'limit=',
    'limit=0',
    'limit=101',
    'bogus=1',
    'cursor=invalid'
  ]) {
    const reply = await api.get('/v1/runs?' + filter)
    expect(response(reply, 400)).toMatchObject({ code: 'INVALID_QUERY' })
    expect(reply.json<{ error: string }>().error).toMatch(/\S/u)
  }
  expect(page).not.toHaveBeenCalled()
})

test('list pagination preserves the opaque cursor, normalizes the date range and coerces limit', async ({
  api,
  store
}) => {
  const page = vi
    .spyOn(store.queries, 'listRunsPage')
    .mockResolvedValue({ runs: [], next_cursor: null, dropped: [] })
  vi.spyOn(store.queries, 'getExecutionStatistics').mockResolvedValue(new Map())
  const filters = {
    limit: '10',
    execution_status: 'running',
    preparation_status: 'submitted',
    publication_status: 'pending',
    source_platform: 'github',
    workflow: 'issue-review',
    from: '2026-10-01T08:00:00+08:00',
    to: '2026-10-02T08:00:00+08:00',
    cursor: encodeRunListCursor({ created_at_cursor: record.created_at, run_id: id })
  }
  for (const query of ['', '?' + new URLSearchParams(filters).toString()]) {
    expect(response(await api.get('/v1/runs' + query))).toStrictEqual({
      runs: [],
      next_cursor: null
    })
  }
  expect(page.mock.calls).toStrictEqual([
    [{ limit: 50 }],
    [
      {
        ...filters,
        limit: 10,
        from: '2026-10-01T00:00:00.000Z',
        to: '2026-10-02T00:00:00.000Z'
      }
    ]
  ])
})

test('public list and detail join statistics by run and omit connector fields and dropped rows', async ({
  api,
  store
}) => {
  const other = submissionRun('6bb96e36-5996-465d-bc9e-6da1a81630d6', 'uncertain')
  const stats: ExecutionStatisticsSummary = {
    reconciliation_status: 'settled',
    ingestion_status: 'settled',
    complete_token_call_count: 1,
    partial_tokens: null,
    root_trace_count: 1,
    excluded_non_review_root_count: 0,
    observed_call_count: 1,
    usage_reported_call_count: 1,
    token_usage: {
      input_tokens: 7,
      output_tokens: 8,
      total_tokens: 15,
      cache_read_input_tokens: null,
      cache_creation_input_tokens: null,
      reasoning_tokens: null
    },
    groups: [],
    settled_at: record.created_at,
    updated_at: record.created_at
  }
  const full = {
    ...record,
    publish_context,
    execution_input: input,
    failure_message: 'internal detail'
  }
  const detail = vi
    .spyOn(store.queries, 'getRun')
    .mockResolvedValueOnce(full)
    .mockResolvedValueOnce(other)
    .mockResolvedValueOnce(full)
  vi.spyOn(store.queries, 'listRunsPage').mockResolvedValue({
    runs: [other, full],
    next_cursor: 'more',
    dropped: [{ run_id: 'dropped', error: new Error('invalid row') }]
  })
  const statistics = vi
    .spyOn(store.queries, 'getExecutionStatistics')
    .mockResolvedValue(new Map([[id, stats]]))
  const log = vi.spyOn(console, 'info').mockImplementation(() => {})
  const first = observeRun(other)
  const second = observeRun(full, stats)
  expect(response(await api.get('/v1/runs'))).toStrictEqual({
    runs: [first, second],
    next_cursor: 'more'
  })
  expect(log).toHaveBeenCalledOnce()
  expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
    event: 'review_runs_run_row_dropped',
    run_id: 'dropped',
    error: 'invalid row'
  })
  expect(response(await api.get(run))).toStrictEqual({ run: second })
  expect(response(await api.get('/v1/runs/' + other.run_id))).toStrictEqual({ run: first })
  expect(response(await api.get(internal, service))).toStrictEqual(full)
  expect(detail.mock.calls).toStrictEqual([[id], [other.run_id], [id]])
  expect(statistics.mock.calls).toStrictEqual([[[other.run_id, id]], [[id]], [[other.run_id]]])
})

test('only internal callers receive step recovery counts and remote IDs', async ({
  api,
  store
}) => {
  const summary = {
    step_key: key,
    status: 'succeeded' as const,
    attempt_count: 2,
    remote_object_url: 'https://example.test/9',
    failure_code: null,
    failure_message: null
  }
  const row: PublicationStepRecord = {
    ...summary,
    last_attempt_at: record.created_at,
    unresolved_recovery_count: 1,
    remote_object_id: '9'
  }
  const find = vi.spyOn(store.queries, 'getRun').mockResolvedValue(record)
  const list = vi.spyOn(store.publications, 'listPublicationSteps').mockResolvedValue([row])
  expect(response(await api.get(run + '/publication-steps'))).toStrictEqual({
    run_id: id,
    publication_steps: [summary]
  })
  expect(response(await api.get(internal + '/publication/steps', service))).toStrictEqual([row])
  expect(find.mock.calls).toStrictEqual([[id], [id]])
  expect(list.mock.calls).toStrictEqual([[id], [id]])
})

test('run events are scoped to the requested run', async ({ api, store }) => {
  const events = [
    {
      event_id: 7,
      axis: 'execution' as const,
      step_key: null,
      from_status: 'pending',
      to_status: 'queued',
      reason_code: null,
      occurred_at: record.created_at
    }
  ]
  const exists = vi.spyOn(store.queries, 'runExists').mockResolvedValue(true)
  const list = vi.spyOn(store.queries, 'listEvents').mockResolvedValue(events)
  expect(response(await api.get(run + '/events'))).toStrictEqual({ run_id: id, events })
  expect(exists).toHaveBeenCalledExactlyOnceWith(id)
  expect(list).toHaveBeenCalledExactlyOnceWith(id)
})

test('missing runs return the same 404 before any child lookup', async ({ api, store }) => {
  vi.spyOn(store.queries, 'getRun').mockResolvedValue(null)
  vi.spyOn(store.queries, 'runExists').mockResolvedValue(false)
  const stats = vi.spyOn(store.queries, 'getExecutionStatistics')
  const events = vi.spyOn(store.queries, 'listEvents')
  const steps = vi.spyOn(store.publications, 'listPublicationSteps')
  for (const url of [
    run,
    run + '/events',
    run + '/publication-steps',
    internal,
    internal + '/publication/steps'
  ]) {
    expect(
      response(await api.get(url, url.startsWith(internal) ? service : read), 404)
    ).toStrictEqual({
      error: 'run_not_found'
    })
  }
  for (const list of [stats, events, steps]) {
    expect(list).not.toHaveBeenCalled()
  }
})

test('admission assigns a run ID and keeps versioned preparation input', async ({ api, store }) => {
  const admit = vi.spyOn(store.admissions, 'admit').mockImplementation(async (args) => ({
    record: { ...record, run_id: args.run_id },
    created: true,
    preparation_token: token
  }))
  const result = response(await api.post('/v1/runs', admission))
  const assigned = admit.mock.calls[0]?.[0].run_id
  expect(assigned).toMatch(/^[0-9a-f-]{36}$/u)
  expect(admit).toHaveBeenCalledExactlyOnceWith({ ...admission, run_id: assigned })
  expect(result).toStrictEqual({
    record: { ...record, run_id: assigned },
    created: true,
    preparation_token: token
  })
})

test('submission checkpoints the same input sent to Execution and returns queued', async ({
  api,
  store
}) => {
  vi.spyOn(store.queries, 'getRun').mockResolvedValue(record)
  const save = vi.spyOn(store.submissionTransitions, 'savePreparedSubmission').mockResolvedValue()
  const queued = vi.spyOn(store.submissionTransitions, 'markQueued').mockResolvedValue()
  const submit = vi.spyOn(execution, 'submitExecutionRun').mockResolvedValue()
  const reply = await api.post(run + '/submission', {
    preparation_token: token,
    publish_context,
    input
  })
  expect(response(reply)).toStrictEqual({ run_id: id, workflow: record.workflow, status: 'queued' })
  expect(save).toHaveBeenCalledExactlyOnceWith(id, token, publish_context, input)
  expect(submit).toHaveBeenCalledExactlyOnceWith({ run_id: id, workflow: record.workflow, input })
  expect(queued).toHaveBeenCalledExactlyOnceWith(id, token, publish_context)
})

test('bundle reconciliation carries the digest and fences every change by preparation claim', async ({
  api,
  store
}) => {
  const path = run + '/input-bundle-candidates'
  const digest = 'sha256:' + 'a'.repeat(64)
  const intent = {
    reference: {
      uri: 's3://bucket/input.tar.zst',
      digest,
      media_type: 'application/tar+zstd' as const,
      size_bytes: 27
    },
    input,
    publish_context
  }
  const candidate = { run_id: id, digest, ...intent, status: 'reserved' as const }
  const present = { ...candidate, status: 'present' as const }
  const reserve = vi.spyOn(store.inputBundleCandidates, 'reserve').mockResolvedValue(candidate)
  const list = vi.spyOn(store.inputBundleCandidates, 'list').mockResolvedValue([candidate])
  const settle = vi.spyOn(store.inputBundleCandidates, 'settle').mockResolvedValue(present)
  expect(response(await api.post(path, { token, ...intent }))).toStrictEqual(candidate)
  expect(response(await api.post(path + '/reconcile', { token }))).toStrictEqual([candidate])
  expect(
    response(await api.post(path + '/settle', { token, digest, status: 'present' }))
  ).toStrictEqual(present)
  expect(reserve).toHaveBeenCalledExactlyOnceWith(id, token, intent)
  expect(list).toHaveBeenCalledExactlyOnceWith(id, token)
  expect(settle).toHaveBeenCalledExactlyOnceWith(id, token, digest, 'present')
})

test('preparation work is checkpointed under the claim with an empty 200 response', async ({
  api,
  store
}) => {
  const work = {
    run_id: id,
    workflow: record.workflow,
    input_version: 'v1',
    input,
    claim_token: token,
    attempt_count: 3
  }
  vi.spyOn(store.preparations, 'claimNext').mockResolvedValue(work)
  const checkpoint = vi.spyOn(store.preparations, 'checkpointInput').mockResolvedValue()
  expect(response(await api.post('/v1/preparation/claims/next'))).toStrictEqual(work)
  expect(await api.post(run + '/preparation/checkpoint', { token, input })).toMatchObject({
    statusCode: 200,
    body: ''
  })
  expect(checkpoint).toHaveBeenCalledExactlyOnceWith(id, token, input)
})

test('failed preparation reports the durable retry decision and preserves zero delay', async ({
  api,
  store
}) => {
  const path = run + '/preparation/failure'
  const fail = vi
    .spyOn(store.preparations, 'fail')
    .mockResolvedValueOnce({ retry_scheduled: false })
    .mockResolvedValue({ retry_scheduled: true })
  expect(response(await api.post(path, { token, failure }))).toStrictEqual({
    retry_scheduled: false
  })
  expect(
    response(await api.post(path, { token, failure, retry: true, retry_after_ms: 0 }))
  ).toStrictEqual({ retry_scheduled: true })
  expect(fail.mock.calls).toStrictEqual([
    [id, token, failure, { retry: false }],
    [id, token, failure, { retry: true, retryAfterMs: 0 }]
  ])
})

test('notice claims carry the failure axis and end with JSON null', async ({ api, store }) => {
  const next = vi.spyOn(store.notices, 'claimNext').mockResolvedValue(null)
  for (const axis of ['preparation', 'execution', 'publication'] as const) {
    const work = {
      notice_id: 'notice-' + axis,
      run_id: id,
      input,
      kind: 'failure' as const,
      axis,
      reason_code: 'REVIEW_FAILED',
      claim_token: token
    }
    next.mockResolvedValueOnce(work)
    expect(response(await api.post('/v1/run-notices/claims/next'))).toStrictEqual(work)
  }
  expect(response(await api.post('/v1/run-notices/claims/next'))).toBeNull()
})

test('only delivered notices can carry a comment URL through oneOf validation', async ({
  api,
  store
}) => {
  const path = '/v1/run-notices/notice-1/complete'
  const comment_url = 'https://github.com/o/r/issues/1#issuecomment-9'
  const complete = vi.spyOn(store.notices, 'complete').mockResolvedValue(true)
  expect(response(await api.post(path, { token, delivered: true, comment_url }))).toBe(true)
  expect(response(await api.post(path, { token, delivered: false }))).toBe(true)
  expect(
    response(await api.post(path, { token, delivered: false, comment_url }), 400)
  ).toMatchObject({
    code: 'INVALID_BODY'
  })
  expect(complete.mock.calls).toStrictEqual([
    ['notice-1', token, true, comment_url],
    ['notice-1', token, false]
  ])
})

test('each renewal and heartbeat uses its own store and claim identity', async ({ api, store }) => {
  for (const [kind, owner, path, claimId, interval] of [
    ['preparation', store.preparations, run + '/preparation', id, 1000],
    ['publication', store.publications, publication, id, 2000],
    ['run-notice', store.notices, '/v1/run-notices/notice-1', 'notice-1', 12345]
  ] as const) {
    vi.spyOn(owner, 'heartbeatIntervalMs').mockReturnValue(interval)
    const renew = vi.spyOn(owner, 'renewClaim').mockResolvedValue(true)
    expect(response(await api.get('/v1/config/' + kind + '-heartbeat-interval', service))).toBe(
      interval
    )
    expect(response(await api.post(path + '/claim', { token }))).toBe(true)
    expect(renew).toHaveBeenCalledExactlyOnceWith(claimId, token)
  }
})

test('publication claims default to immediate polling and forward an explicit wait', async ({
  api,
  store
}) => {
  const path = '/v1/publication/claims/next'
  const work = { ...record, workflow_result: { value: 1 }, claim_token: token }
  const claim = vi
    .spyOn(store.publicationClaims, 'claimNext')
    .mockResolvedValueOnce(null)
    .mockResolvedValue(work)
  expect(response(await api.post(path, {}))).toBeNull()
  expect(response(await api.post(path, { wait_ms: 300 }))).toStrictEqual(work)
  expect(claim.mock.calls).toStrictEqual([[0], [300]])
})

test('initializing and fencing steps have an empty response', async ({ api, store }) => {
  const initialize = vi.spyOn(store.publications, 'initializePublicationSteps').mockResolvedValue()
  const check = vi.spyOn(store.publications, 'requirePublicationStepClaim').mockResolvedValue()
  const keys = [key, 'issue:summary']
  expect(await api.post(publication + '/steps', { token, step_keys: keys })).toMatchObject({
    statusCode: 200,
    body: ''
  })
  expect(await api.post(step + '/claim', { token })).toMatchObject({ statusCode: 200, body: '' })
  expect(initialize).toHaveBeenCalledExactlyOnceWith(id, token, keys)
  expect(check).toHaveBeenCalledExactlyOnceWith(id, token, key)
})

test('a deterministic publication failure maps to 409 with its code', async ({ api, store }) => {
  vi.spyOn(store.publications, 'initializePublicationSteps').mockRejectedValue(
    new DeterministicReviewRunError(
      'duplicate step set',
      PUBLICATION_STEP_ERROR_CODES.set_duplicate
    )
  )
  expect(
    response(await api.post(publication + '/steps', { token, step_keys: [key] }), 409)
  ).toStrictEqual({
    error: 'duplicate step set',
    code: 'PUBLICATION_STEP_SET_DUPLICATE'
  })
})

test('step completion preserves string and null IDs without coercing other JSON types', async ({
  api,
  store
}) => {
  const path = step + '/complete'
  const complete = vi.spyOn(store.publications, 'completePublicationStep').mockResolvedValue(true)
  for (const value of [1234, true, [1, 2]]) {
    expect(
      response(await api.post(path, { token, remote_object: { id: value } }), 400)
    ).toMatchObject({
      code: 'INVALID_BODY'
    })
  }
  expect(complete).not.toHaveBeenCalled()
  for (const remote_object of [
    { id: '1234', url: 'https://example.test/1' },
    { id: null, url: 'https://example.test/2' },
    undefined
  ]) {
    expect(response(await api.post(path, { token, remote_object }))).toBe(true)
    expect(complete).toHaveBeenLastCalledWith(id, token, key, remote_object ?? {})
  }
})

test('settling an exhausted step includes remote metadata only for confirmed matches', async ({
  api,
  store
}) => {
  const path = step + '/settle-exhausted'
  const remote_object = { id: '1234' }
  const settle = vi
    .spyOn(store.publications, 'settleExhaustedPublicationStep')
    .mockResolvedValue(true)
  for (const body of [
    { found: true, remote_object },
    { found: true },
    { found: false, remote_object }
  ]) {
    expect(response(await api.post(path, { token, ...body }))).toBe(true)
  }
  expect(settle.mock.calls).toStrictEqual([
    [id, token, key, { found: true, remote: remote_object }],
    [id, token, key, { found: true, remote: {} }],
    [id, token, key, { found: false }]
  ])
})

test('step failure distinguishes omitted options from explicit false and zero', async ({
  api,
  store
}) => {
  const fail = vi.spyOn(store.publications, 'failPublicationStep').mockResolvedValue(false)
  for (const extra of [{}, { retry: false, expected_unresolved_recovery_count: 0 }]) {
    expect(response(await api.post(step + '/fail', { token, failure, ...extra }))).toBe(false)
  }
  expect(fail.mock.calls).toStrictEqual([
    [id, token, key, failure, {}],
    [id, token, key, failure, { retry: false, expectedUnresolvedRecoveryCount: 0 }]
  ])
})

test('publication completion and failure report the result of the fenced write', async ({
  api,
  store
}) => {
  const complete = vi.spyOn(store.publications, 'complete').mockResolvedValue(false)
  const fail = vi.spyOn(store.publications, 'fail').mockResolvedValue(true)
  expect(response(await api.post(publication + '/complete', { token }))).toBe(false)
  expect(response(await api.post(publication + '/fail', { token, failure, retry: true }))).toBe(
    true
  )
  expect(complete).toHaveBeenCalledExactlyOnceWith(id, token)
  expect(fail).toHaveBeenCalledExactlyOnceWith(id, token, failure, { retry: true })
})

const decisionPath = '/v1/admin/runs/' + id
const decision = { reason: 'operator says stop' }

test('without an admin token the decision routes are absent', async ({ store, onTestFinished }) => {
  const unconfigured = Fastify(REVIEW_RUNS_FASTIFY_OPTIONS)
  onTestFinished(async () => {
    await unconfigured.close()
  })
  await registerReviewRunsRoutes(unconfigured, { ...options, store })
  for (const headers of [{}, service, admin]) {
    const reply = await unconfigured.inject({
      method: 'POST',
      url: decisionPath + '/abandon',
      payload: decision,
      headers
    })
    expect(response(reply, 404)).toStrictEqual({ error: 'not_found' })
  }
})

test('abandon, give up and resume record operator decisions for the targeted run', async ({
  api,
  store
}) => {
  const decisions = store.operatorDecisions
  const abandoned = {
    ...record,
    preparation: {
      ...record.preparation,
      status: 'failed' as const,
      failure_code: 'PREPARATION_ABANDONED_BY_OPERATOR'
    }
  }
  const resumed = submissionRun(id, 'uncertain')
  const abandon = vi.spyOn(decisions, 'abandonBlockedPreparation').mockResolvedValue(abandoned)
  const giveUp = vi.spyOn(decisions, 'giveUpDisconnectedRun').mockResolvedValue(record)
  const resume = vi.spyOn(decisions, 'resumeDisconnectedRun').mockResolvedValue(resumed)
  for (const headers of [{}, service]) {
    expect((await api.post(decisionPath + '/abandon', decision, headers)).statusCode).toBe(401)
    expect((await api.post(decisionPath + '/resume', undefined, headers)).statusCode).toBe(401)
  }
  expect(response(await api.post(decisionPath + '/abandon', decision, admin))).toStrictEqual(
    abandoned
  )
  expect(response(await api.post(decisionPath + '/give-up', decision, admin))).toStrictEqual(record)
  expect(response(await api.post(decisionPath + '/resume', undefined, admin))).toStrictEqual(
    resumed
  )
  expect(abandon).toHaveBeenCalledExactlyOnceWith(id, decision.reason)
  expect(giveUp).toHaveBeenCalledExactlyOnceWith(id, decision.reason)
  expect(resume).toHaveBeenCalledExactlyOnceWith(id)
})

test('resuming a connected run reports a conflict', async ({ api, store }) => {
  vi.spyOn(store.operatorDecisions, 'resumeDisconnectedRun').mockRejectedValue(
    Object.assign(new Error('No disconnected axis to resume.'), { statusCode: 409 })
  )
  expect((await api.post(decisionPath + '/resume', undefined, admin)).statusCode).toBe(409)
})

test('the blocked preparation queue is readable with the read token', async ({ api, store }) => {
  const blocks = [
    {
      run_id: id,
      axis: 'preparation' as const,
      reason: 'EXECUTION_ALREADY_ADVANCED' as const,
      parked_at: record.created_at
    }
  ]
  const list = vi.spyOn(store.queries, 'listParkedRuns').mockResolvedValue(blocks)
  expect((await api.get('/v1/runs/parked', {})).statusCode).toBe(401)
  expect(response(await api.get('/v1/runs/parked'))).toStrictEqual({ blocks })
  expect(list).toHaveBeenCalledOnce()
})

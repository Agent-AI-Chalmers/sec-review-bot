// Verifies the integration's typed Review Runs client at its HTTP and
// contract boundary, without involving connector workflow behavior.
import { ReadableStream } from 'node:stream/web'

import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { EXECUTION_API_VERSION } from '../../src/execution/execution-api-version.ts'
import { reviewRunsClient, type ReviewRunRecord } from '../../src/review-runs/client.ts'
import { publishContextForWorkflow } from '../publish-context-fixtures.ts'

const preparingRun: ReviewRunRecord = {
  run_id: 'run-1',
  workflow: 'repository-review',
  source_platform: 'github',
  connector_id: 'github-integration:test',
  publish_context: {},
  preparation: {
    status: 'submitted',
    attempt_count: 1,
    started_at: '2026-01-01T00:00:01.000Z',
    finished_at: '2026-01-01T00:00:02.000Z',
    updated_at: '2026-01-01T00:00:03.000Z',
    failure_code: null,
    disconnect_reason: null
  },
  execution: {
    status: 'pending',
    started_at: null,
    finished_at: null,
    updated_at: '2026-01-01T00:00:00.000Z'
  },
  publication: {
    status: 'pending',
    started_at: null,
    finished_at: null,
    updated_at: '2026-01-01T00:00:00.000Z'
  },
  created_at: '2026-10-07T00:00:00.000Z',
  failure_code: null,
  failure_message: null,
  artifact_storage: null,
  notices: [],
  ingress_kind: 'github_actions_dispatch',
  ingress_key: 'octo/example:dispatch-1'
}

const service = 'http://review-runs.test'
const send = vi.fn<typeof fetch>()
const runUrl = `${service}/v1/runs/run-1`

beforeEach(() => {
  vi.stubEnv('REVIEW_RUNS_SERVICE_URL', service)
  vi.stubEnv('REVIEW_RUNS_SERVICE_TOKEN', 'test-token')
  vi.stubGlobal('fetch', send.mockReset())
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

function requests() {
  return send.mock.calls.map(([url, init]) => {
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    return [init?.method, url, body]
  })
}

test('repository preparation replaces the admitted empty context before submission', async () => {
  const admission = {
    workflow: 'repository-review',
    publish_context: {},
    ingress_kind: 'github_actions_dispatch',
    ingress_key: 'octo/example:dispatch-1',
    preparation_input_version: 'v1',
    preparation_input: { kind: 'test' }
  } as const
  send
    .mockResolvedValueOnce(
      Response.json({ record: preparingRun, created: true, preparation_token: 'prep-1' })
    )
    .mockResolvedValueOnce(Response.json(preparingRun))
    .mockResolvedValueOnce(
      Response.json({ run_id: 'run-1', workflow: 'repository-review', status: 'queued' })
    )
  const { record } = await reviewRunsClient.admitReviewRun(admission)
  expect(record.execution.status).toBe('pending')
  const context = publishContextForWorkflow('repository-review')
  const input = { api_version: EXECUTION_API_VERSION }
  await reviewRunsClient.submitPreparedRun(record.run_id, 'prep-1', context, input)
  expect(requests()).toStrictEqual([
    ['POST', `${service}/v1/runs`, admission],
    ['GET', `${service}/v1/internal/runs/run-1`, undefined],
    [
      'POST',
      `${runUrl}/submission`,
      { preparation_token: 'prep-1', publish_context: context, input }
    ]
  ])
})

test.each([true, false])(
  'an immediate preparation retry follows the service budget (scheduled=%s)',
  async (scheduled) => {
    const failure = { message: 'Try again' }
    send.mockResolvedValueOnce(Response.json({ retry_scheduled: scheduled }))
    expect(
      await reviewRunsClient.failPreparation('run-1', 'prep-1', failure, {
        retry: true,
        retryAfterMs: 0
      })
    ).toStrictEqual({ retry_scheduled: scheduled })
    expect(requests()).toStrictEqual([
      [
        'POST',
        `${runUrl}/preparation/failure`,
        { token: 'prep-1', failure, retry: true, retry_after_ms: 0 }
      ]
    ])
  }
)

test('the claim, initialization and checkpoint accept empty 200 responses', async () => {
  send.mockImplementation(async () => new Response('', { status: 200 }))
  expect(
    await reviewRunsClient.initializePublicationSteps('run-1', 'claim', ['issue:draft-pr'])
  ).toBeUndefined()
  expect(
    await reviewRunsClient.requirePublicationStepClaim('run-1', 'claim', 'issue:draft-pr')
  ).toBeUndefined()
  expect(
    await reviewRunsClient.checkpointPreparationInput('run-1', 'prep', { resolved: true })
  ).toBeUndefined()
  expect(requests()).toStrictEqual([
    ['POST', `${runUrl}/publication/steps`, { token: 'claim', step_keys: ['issue:draft-pr'] }],
    ['POST', `${runUrl}/publication/steps/issue%3Adraft-pr/claim`, { token: 'claim' }],
    ['POST', `${runUrl}/preparation/checkpoint`, { token: 'prep', input: { resolved: true } }]
  ])
})

test('publication steps serialize numeric GitHub IDs and distinguish absence from a found object', async () => {
  const step = 'repository:delivery:case/one'
  const url = `${runUrl}/publication/steps/repository%3Adelivery%3Acase%2Fone`
  const token = 'claim'
  const remote = { id: 42, url: 'https://example.test/pull/42' }
  const remote_object = { id: '42', url: remote.url }
  send.mockImplementation(async () => Response.json(true))

  await reviewRunsClient.completePublicationStep('run-1', token, step, remote)
  await reviewRunsClient.settleExhaustedPublicationStep('run-1', token, step, { remote })
  await reviewRunsClient.settleExhaustedPublicationStep('run-1', token, step, null)
  const failure = { message: 'Unavailable' }
  await reviewRunsClient.failPublicationStep('run-1', token, step, failure, {
    retry: false,
    expectedUnresolvedRecoveryCount: 0
  })
  expect(requests()).toStrictEqual([
    ['POST', `${url}/complete`, { token, remote_object }],
    ['POST', `${url}/settle-exhausted`, { token, found: true, remote_object }],
    ['POST', `${url}/settle-exhausted`, { token, found: false }],
    ['POST', `${url}/fail`, { token, failure, retry: false, expected_unresolved_recovery_count: 0 }]
  ])
})

test('notice leases and delivery receipts keep the comment URL only for a delivered notice', async () => {
  const url = `${service}/v1/run-notices/notice-1`
  const token = 'claim'
  const comment_url = 'https://example.test/comment/1'
  send
    .mockResolvedValueOnce(Response.json(20_000))
    .mockImplementation(async () => Response.json(true))
  expect(await reviewRunsClient.runNoticeHeartbeatIntervalMs()).toBe(20_000)
  expect(await reviewRunsClient.renewRunNoticeClaim('notice-1', token)).toBe(true)
  await reviewRunsClient.completeRunNotice('notice-1', token, true, comment_url)
  await reviewRunsClient.completeRunNotice('notice-1', token, false)
  expect(requests()).toStrictEqual([
    ['GET', `${service}/v1/config/run-notice-heartbeat-interval`, undefined],
    ['POST', `${url}/claim`, { token }],
    ['POST', `${url}/complete`, { token, delivered: true, comment_url }],
    ['POST', `${url}/complete`, { token, delivered: false }]
  ])
})

test('invalid claimed context consumes the claim with a terminal failure', async () => {
  send
    .mockResolvedValueOnce(
      Response.json({
        ...preparingRun,
        workflow_result: {},
        claim_token: 'claim-1',
        publish_context: {}
      })
    )
    .mockResolvedValueOnce(Response.json(true))
  await expect(reviewRunsClient.claimNextPublication(750)).rejects.toMatchObject({
    code: 'PUBLISH_CONTEXT_INVALID'
  })
  expect(requests()).toStrictEqual([
    ['POST', `${service}/v1/publication/claims/next`, { wait_ms: 750 }],
    [
      'POST',
      `${runUrl}/publication/fail`,
      {
        token: 'claim-1',
        retry: false,
        failure: {
          code: 'PUBLISH_CONTEXT_INVALID',
          message: expect.stringContaining('publish_context') as unknown
        }
      }
    ]
  ])
})

test('only a missing read maps HTTP 404 to null', async () => {
  send.mockImplementation(async () => Response.json({ error: 'Not found' }, { status: 404 }))
  expect(await reviewRunsClient.getRun('run-1')).toBeNull()
  await expect(reviewRunsClient.renewPublicationClaim('run-1', 'claim')).rejects.toMatchObject({
    status: 404
  })
})

test('a refused step retains the status and code used to distinguish it from a transport failure', async () => {
  const code = 'PUBLICATION_STEP_RETRY_EXHAUSTED'
  send.mockResolvedValueOnce(Response.json({ error: 'No attempts left', code }, { status: 409 }))
  await expect(
    reviewRunsClient.requirePublicationStepClaim('run-1', 'claim', 'issue:draft-pr')
  ).rejects.toMatchObject({
    code,
    status: 409,
    message: 'No attempts left'
  })
})

test('the request deadline aborts pending calls and releases timers on success', async () => {
  vi.stubEnv('REVIEW_RUNS_REQUEST_TIMEOUT_MS', '10')
  vi.useFakeTimers()
  send.mockResolvedValueOnce(Response.json(true))
  expect(await reviewRunsClient.renewPublicationClaim('run-1', 'claim')).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
  send.mockImplementationOnce(
    async (_, init) =>
      await new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(new DOMException('Aborted', 'AbortError'))
        )
      })
  )
  const rejected = expect(
    reviewRunsClient.renewPublicationClaim('run-1', 'claim')
  ).rejects.toMatchObject({
    code: 'REVIEW_RUNS_REQUEST_TIMEOUT'
  })
  vi.advanceTimersByTime(9)
  expect(send.mock.calls[1]?.[1]?.signal?.aborted).toBe(false)
  vi.advanceTimersByTime(1)
  expect(send.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)
  await rejected
})

const limit = 4 * 1024 * 1024
test('the response limit accepts exactly four MiB assembled from multiple chunks', async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from('tr'))
      controller.enqueue(Buffer.from('ue'.padEnd(limit - 2)))
      controller.close()
    }
  })
  send.mockResolvedValueOnce(new Response(body, { headers: { 'content-length': String(limit) } }))
  expect(await reviewRunsClient.renewPublicationClaim('run-1', 'claim')).toBe(true)
  expect(body.locked).toBe(false)
})

test.each([
  { declared: true, status: 200 },
  { declared: false, status: 200 },
  { declared: false, status: 503 }
])(
  'cancels an oversized response and preserves HTTP errors (declared=$declared, status=$status)',
  async ({ declared, status }) => {
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          if (!declared) {
            controller.enqueue(new Uint8Array(limit))
            controller.enqueue(new Uint8Array(1))
          }
        },
        pull(controller) {
          controller.close()
        },
        cancel
      },
      { highWaterMark: 0 }
    )
    send.mockResolvedValueOnce(
      new Response(body, {
        status,
        headers: declared ? { 'content-length': String(limit + 1) } : {}
      })
    )
    await expect(reviewRunsClient.renewPublicationClaim('run-1', 'claim')).rejects.toMatchObject(
      status === 200 ? { code: 'REVIEW_RUNS_RESPONSE_TOO_LARGE' } : { status, code: null }
    )
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
  }
)

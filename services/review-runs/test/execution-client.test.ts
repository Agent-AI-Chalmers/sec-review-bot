import { readFileSync } from 'node:fs'
import { ReadableStream } from 'node:stream/web'

import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { parse } from 'yaml'

import {
  EXECUTION_STATUS_QUERY_LIMIT,
  ExecutionProtocolError,
  ExecutionSubmissionUncertainError,
  getExecutionRunStatus,
  getExecutionRunStatuses,
  isTerminalExecutionPollingError,
  submitExecutionRun
} from '../src/execution-client.ts'
import { EXECUTION_API_SPEC_PATH as SPEC_PATH } from './generated-paths.ts'

const send = vi.fn<typeof fetch>()
const run = { run_id: 'run-1', workflow: 'issue-review' } as const
const error = { category: 'runtime', code: 'FAILED', message: 'task failed', retryable: false }
const submit = () => submitExecutionRun({ ...run, input: { api_version: 'v1' } })
const poll = () => getExecutionRunStatus(run.run_id, run.workflow)
const batch = () => getExecutionRunStatuses([run.run_id])

beforeEach(() => {
  vi.stubGlobal('fetch', send.mockReset())
  vi.stubEnv('EXECUTION_API_URL', 'https://execution.test/')
  vi.stubEnv('EXECUTION_API_TOKEN', 'test-token')
  vi.stubEnv('EXECUTION_API_REQUEST_RETRIES', '0')
  vi.stubEnv('EXECUTION_API_REQUEST_TIMEOUT_MS', undefined)
  vi.stubEnv('EXECUTION_API_RETRY_BASE_DELAY_MS', undefined)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

function requestBody(init: RequestInit | undefined): unknown {
  const body = init?.body
  expect.assert(typeof body === 'string')
  return JSON.parse(body) as unknown
}

async function expectProtocolFailure(request: Promise<unknown>, code: string) {
  const failure = await request.catch((reason: unknown) => reason)
  expect.assert(failure instanceof ExecutionProtocolError)
  expect(failure).toMatchObject({ name: 'ExecutionProtocolError', code, retryable: false })
  expect(failure.message.trim()).not.toBe('')
  expect(isTerminalExecutionPollingError(failure)).toBe(true)
  return failure
}

test.each([
  ['EXECUTION_API_REQUEST_TIMEOUT_MS', '1000ms'],
  ['EXECUTION_API_RETRY_BASE_DELAY_MS', '0'],
  ['EXECUTION_API_REQUEST_RETRIES', '-1'],
  ['EXECUTION_API_URL', ' '],
  ['EXECUTION_API_TOKEN', ' ']
])('invalid %s fails before sending a request', async (name, value) => {
  vi.stubEnv(name, value)
  await expect(poll()).rejects.toThrow(name)
  expect(send).not.toHaveBeenCalled()
})

test('submission sends the run input and authentication to its workflow', async () => {
  send.mockResolvedValueOnce(Response.json({ ...run, status: 'queued' }, { status: 202 }))
  await submit()
  expect(send).toHaveBeenCalledExactlyOnceWith(
    'https://execution.test/v1/workflows/issue-review/runs',
    expect.objectContaining({
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' }
    })
  )
  expect(requestBody(send.mock.calls[0]![1])).toStrictEqual({
    run_id: run.run_id,
    input: { api_version: 'v1' }
  })
})

test.each([
  [
    'mismatched run',
    () => Response.json({ ...run, run_id: 'other', status: 'queued' }),
    ExecutionProtocolError
  ],
  [
    'mismatched workflow',
    () => Response.json({ ...run, workflow: 'repository-review', status: 'queued' }),
    ExecutionProtocolError
  ],
  ['invalid JSON', () => new Response('{'), SyntaxError],
  ['transport failure', () => Promise.reject(new TypeError('disconnected')), TypeError],
  ['rate limit', () => new Response(null, { status: 429 }), undefined],
  ['service failure', () => Response.json({ error }, { status: 500 }), undefined]
] as const)('submission preserves uncertainty on %s', async (_, response, cause) => {
  send.mockImplementationOnce(async () => response())
  const failure = await submit().catch((reason: unknown) => reason)
  expect.assert(failure instanceof ExecutionSubmissionUncertainError)
  expect(failure).toMatchObject({
    name: 'ExecutionSubmissionUncertainError',
    code: 'SUBMISSION_STATE_UNCERTAIN'
  })
  expect(failure.message).toContain(run.run_id)
  if (cause) {
    expect(failure.cause).toBeInstanceOf(cause)
  }
})

test('definitive submission errors retain the server diagnosis', async () => {
  send.mockResolvedValueOnce(Response.json({ error }, { status: 409 }))
  await expect(submit()).rejects.toMatchObject({
    name: 'ExecutionServiceError',
    code: error.code,
    message: error.message,
    retryable: false
  })
})

test('aborted requests and rate limits back off exponentially with independent deadlines', async () => {
  vi.useFakeTimers()
  vi.stubEnv('EXECUTION_API_REQUEST_RETRIES', '2')
  vi.stubEnv('EXECUTION_API_RETRY_BASE_DELAY_MS', '20')
  vi.stubEnv('EXECUTION_API_REQUEST_TIMEOUT_MS', '100')
  send
    .mockImplementationOnce(
      (_input, init) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('timeout', 'AbortError'))
          )
        })
    )
    .mockResolvedValueOnce(new Response(null, { status: 429 }))
    .mockResolvedValueOnce(Response.json({ ...run, status: 'running' }))
  const result = poll()
  await vi.advanceTimersByTimeAsync(119)
  expect(send).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(40)
  expect(send).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(1)
  await expect(result).resolves.toStrictEqual({ ...run, status: 'running' })
  expect(send).toHaveBeenCalledTimes(3)
  expect(vi.getTimerCount()).toBe(0)
})

test('non-transport failures stop immediately even with retries available', async () => {
  vi.stubEnv('EXECUTION_API_REQUEST_RETRIES', '1')
  vi.stubEnv('EXECUTION_API_RETRY_BASE_DELAY_MS', '1')
  const failure = new Error('cannot construct request')
  send.mockRejectedValueOnce(failure)
  await expect(poll()).rejects.toBe(failure)
  expect(send).toHaveBeenCalledOnce()
})

test('a failed stream read preserves the transport failure for the next polling pass', async () => {
  const cause = new TypeError('disconnected')
  const body = new ReadableStream({
    start(controller) {
      controller.error(cause)
    }
  })
  send.mockResolvedValueOnce(new Response(body))
  await expect(poll()).rejects.toBe(cause)
  expect(body.locked).toBe(false)
})

test.each([
  null,
  undefined,
  'failed',
  { code: 'EXECUTION_RUN_NOT_FOUND' },
  { name: 'other', retryable: false },
  new TypeError('gone')
])('unrelated failures do not terminate polling for %j', (failure) => {
  expect(isTerminalExecutionPollingError(failure)).toBe(false)
})

test.each(['issue-review', 'repository-review', 'pull-request-review'] as const)(
  'returns the complete %s result',
  async (workflow) => {
    const status = {
      ...run,
      workflow,
      status: 'succeeded',
      result: { answer: 42 },
      memory_processing: { state: 'completed' }
    }
    send.mockResolvedValueOnce(Response.json({ ...status, error: null }))
    await expect(getExecutionRunStatus(run.run_id)).resolves.toStrictEqual(status)
    expect(send).toHaveBeenCalledWith(
      'https://execution.test/v1/runs/run-1',
      expect.objectContaining({ method: 'GET' })
    )
  }
)

test.each([
  [null, 'EXECUTION_INVALID_RESPONSE'],
  [{ ...run, status: 1 }, 'EXECUTION_INVALID_RESPONSE'],
  [{ ...run, status: 'completed' }, 'EXECUTION_INVALID_STATUS'],
  [{ ...run, run_id: 'other', status: 'running' }, 'EXECUTION_IDENTITY_MISMATCH'],
  [{ ...run, workflow: 'pull-request-review', status: 'running' }, 'EXECUTION_WORKFLOW_MISMATCH']
] as const)('validates the status response %j', async (body, code) => {
  send.mockResolvedValueOnce(Response.json(body))
  await expectProtocolFailure(poll(), code)
})

test('an optional expected workflow still requires a known workflow in the response', async () => {
  send.mockResolvedValueOnce(Response.json({ ...run, status: 'running', workflow: 'unknown' }))
  await expectProtocolFailure(getExecutionRunStatus(run.run_id), 'EXECUTION_WORKFLOW_MISMATCH')
})

test.each([poll, batch])(
  'rejects malformed and oversized successful responses from %s',
  async (request) => {
    const cancel = vi.fn()
    send.mockResolvedValueOnce(new Response('{')).mockResolvedValueOnce(
      new Response(new ReadableStream({ cancel }), {
        headers: { 'content-length': String(4 * 1024 * 1024 + 1) }
      })
    )
    const malformed = await expectProtocolFailure(request(), 'EXECUTION_INVALID_JSON')
    expect(malformed.cause).toBeInstanceOf(SyntaxError)
    await expectProtocolFailure(request(), 'EXECUTION_RESPONSE_TOO_LARGE')
    expect(cancel).toHaveBeenCalledOnce()
  }
)

test.each([
  [500, '{', true],
  [503, JSON.stringify({ error: { ...error, retryable: 'false' } }), true],
  [429, '', true],
  [422, '', false]
] as const)(
  'malformed HTTP %i errors use status-based retryability',
  async (status, body, retryable) => {
    send.mockResolvedValueOnce(new Response(body, { status }))
    const failure = await poll().catch((reason: unknown) => reason)
    expect(failure).toMatchObject({
      name: 'ExecutionServiceError',
      code: 'EXECUTION_API_ERROR',
      retryable
    })
    expect.assert(failure instanceof Error)
    expect(failure.message).toContain(String(status))
    expect(isTerminalExecutionPollingError(failure)).toBe(!retryable)
  }
)

test.each([poll, batch])(
  'a missing execution ends polling even when marked retryable for %s',
  async (request) => {
    const missing = { ...error, code: 'EXECUTION_RUN_NOT_FOUND', retryable: true }
    send.mockResolvedValueOnce(Response.json({ error: missing }, { status: 404 }))
    const failure = await request().catch((reason: unknown) => reason)
    expect(failure).toMatchObject({
      name: 'ExecutionServiceError',
      code: missing.code,
      retryable: true
    })
    expect(isTerminalExecutionPollingError(failure)).toBe(true)
  }
)

test.each(['input', 'workflow', 'runtime', 'llm', 'internal'])(
  'preserves validated %s errors and their details',
  async (category) => {
    const failure = {
      ...run,
      status: 'failed',
      error: category === 'runtime' ? error : { ...error, category, details: { step: 'report' } }
    }
    send.mockResolvedValueOnce(Response.json(failure))
    await expect(poll()).resolves.toStrictEqual(failure)
  }
)

test.each([
  { category: ['runtime'] },
  { code: 42 },
  { message: {} },
  { retryable: 'false' },
  { details: [] },
  { details: null }
])('rejects malformed terminal error fields %j', async (fields) => {
  send.mockResolvedValueOnce(
    Response.json({ ...run, status: 'failed', error: { ...error, ...fields } })
  )
  await expectProtocolFailure(poll(), 'EXECUTION_INVALID_RESPONSE')
})

const uri = 's3://deployment-bucket/runs/run-1/artifacts/execution-archive.v1.tar.zst'
const archive = {
  kind: 'execution_archive',
  uri,
  media_type: 'application/tar+zstd',
  digest: 'sha256:' + 'a'.repeat(64),
  size_bytes: 0
}

test.each([
  { status: 'available', artifact: archive },
  { status: 'unavailable' },
  { status: 'failed', error_code: 'UPLOAD', message: 'retry later' }
])('preserves the $status artifact variant', async (artifact_storage) => {
  send.mockResolvedValueOnce(Response.json({ ...run, status: 'succeeded', artifact_storage }))
  expect((await poll()).artifact_storage).toStrictEqual(artifact_storage)
})

test.each([
  null,
  {},
  { status: 'unknown' },
  { status: ['available'] },
  { status: ['unavailable'] },
  { status: ['failed'] },
  { status: { toString: null } },
  { status: 'available' },
  { status: 'available', artifact: 'none' },
  { status: 'failed', artifact: archive },
  { status: 'failed', unknown: true },
  { status: 'failed', error_code: 1 },
  { status: 'failed', message: [] },
  { status: 'available', artifact: archive, message: 'extra' },
  ...[
    { kind: 'other' },
    { extra: 1 },
    { media_type: 'application/zip' },
    { digest: [archive.digest] },
    { digest: 'extra-' + archive.digest },
    { digest: 'sha256:' + 'A'.repeat(64) },
    { digest: archive.digest.slice(0, -1) },
    { digest: archive.digest + '0' },
    { digest: 'sha256:' + 'G'.repeat(64) },
    { size_bytes: -1 },
    { size_bytes: 0.5 },
    { size_bytes: 2 ** 53 },
    { uri: [uri] },
    { uri: uri.replace('deployment-bucket', 'name@bucket') },
    { uri: uri.replace('deployment-bucket', ':value@bucket') },
    { uri: 'invalid' },
    { uri: uri.replace('s3:', 'https:') },
    { uri: uri.replace('deployment-bucket', '') },
    { uri: uri.replace('run-1', 'run-2') },
    { uri: uri + '?query' },
    { uri: uri + '#anchor' },
    { uri: uri.replace('deployment-bucket', 'bucket:123') }
  ].map((fields) => ({ status: 'available', artifact: { ...archive, ...fields } }))
])('rejects invalid archive metadata %j', async (artifact_storage) => {
  send.mockResolvedValueOnce(Response.json({ ...run, status: 'succeeded', artifact_storage }))
  await expectProtocolFailure(poll(), 'EXECUTION_INVALID_ARTIFACT_STORAGE')
})

test.each([
  null,
  {},
  { runs: [], missing: {} },
  { runs: [null], missing: [] },
  { runs: [{ run_id: 1, status: 'queued' }], missing: [] },
  { runs: [{ run_id: 'x', status: 1 }], missing: [] }
])('validates the status batch %j', async (body) => {
  send.mockResolvedValueOnce(Response.json(body))
  await expectProtocolFailure(batch(), 'EXECUTION_INVALID_RESPONSE')
})

test('rejects an unrecognized status in a batch before returning any tokens', async () => {
  send.mockResolvedValueOnce(
    Response.json({ runs: [{ run_id: run.run_id, status: 'done' }], missing: [] })
  )
  await expectProtocolFailure(batch(), 'EXECUTION_INVALID_STATUS')
})

test('an empty set never reaches the status endpoint', async () => {
  expect(await getExecutionRunStatuses([])).toStrictEqual({
    runs: [],
    missing: [],
    byRunId: new Map()
  })
  expect(send).not.toHaveBeenCalled()
})

test('batches obey the published limit and preserve order in both result lists', async () => {
  const spec = parse(readFileSync(SPEC_PATH, 'utf8')) as {
    components: { schemas: { RunStatusQuery: { properties: { run_ids: { maxItems: number } } } } }
  }
  const limit = spec.components.schemas.RunStatusQuery.properties.run_ids.maxItems
  expect(EXECUTION_STATUS_QUERY_LIMIT).toBe(limit)
  const ids = Array.from({ length: limit + 2 }, (_, i) => 'run-' + i)
  const first = ids.slice(0, limit - 1).map((run_id) => ({ run_id, status: 'running' }))
  const last = { run_id: ids[limit], status: 'succeeded' }
  const missing = [ids[limit - 1], ids[limit + 1]]
  send
    .mockResolvedValueOnce(Response.json({ runs: first, missing: [missing[0], null] }))
    .mockResolvedValueOnce(Response.json({ runs: [last], missing: missing.slice(1) }))
  const result = await getExecutionRunStatuses(ids)
  expect(
    send.mock.calls.map(([url, init]) => [url, init?.method, requestBody(init)])
  ).toStrictEqual(
    [ids.slice(0, limit), ids.slice(limit)].map((run_ids) => [
      'https://execution.test/v1/runs/status',
      'POST',
      { run_ids }
    ])
  )
  const runs = [...first, last]
  expect(result).toStrictEqual({
    runs,
    missing,
    byRunId: new Map(runs.map((r) => [r.run_id, r.status]))
  })
})

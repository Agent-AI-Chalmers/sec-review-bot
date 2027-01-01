import { expect, test, vi, type TestContext } from 'vitest'

import { ExecutionRunConflictError } from '../src/execution.ts'
import { createApp } from '../src/server.ts'
import type { TemporalExecutionClient } from '../src/temporal-execution-client.ts'
import { issueInput } from './execution-fixtures.ts'

const url = '/v1/workflows/issue-review/runs'
const headers = { authorization: 'Bearer secret' }
const payload = { run_id: 'run-1', input: issueInput }
const submission = { method: 'POST', url, headers, payload } as const
const running = { run_id: 'run-1', workflow: 'issue-review', status: 'running' } as const

async function gateway(t: TestContext, token?: string) {
  const client = {
    start: vi.fn<TemporalExecutionClient['start']>(),
    get: vi.fn<TemporalExecutionClient['get']>()
  }
  const app = await createApp({ client, ...(token ? { token } : {}) })
  t.onTestFinished(async () => {
    await app.close()
  })
  return { app, ...client }
}

test('health stays public while reading a run requires the configured token', async (t) => {
  const { app, get } = await gateway(t, 'secret')
  const health = await app.inject('/healthz')
  expect(health.statusCode).toBe(200)
  expect(health.json()).toStrictEqual({ status: 'ok' })
  const response = await app.inject('/v1/runs/run-1')
  expect(response.statusCode).toBe(401)
  expect(response.json()).toMatchObject({
    error: { category: 'runtime', code: 'UNAUTHORIZED', retryable: false, details: {} }
  })
  expect(get).not.toHaveBeenCalled()
})

test('invalid workflow timeout fails while creating the app', async (t) => {
  vi.stubEnv('TEMPORAL_WORKFLOW_TIMEOUT_SECONDS', '10800ms')
  t.onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  await expect(gateway(t)).rejects.toThrow(/TEMPORAL_WORKFLOW_TIMEOUT_SECONDS/)
})

test('the gateway supplies execution policy and returns the current run on each read', async (t) => {
  vi.stubEnv('TEMPORAL_WORKFLOW_TIMEOUT_SECONDS', '765')
  t.onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const { app, start, get } = await gateway(t, 'secret')
  start.mockResolvedValue(running)
  const response = await app.inject(submission)
  expect(response.statusCode).toBe(202)
  expect(response.json()).toStrictEqual(running)
  expect(start).toHaveBeenCalledExactlyOnceWith({
    ...payload,
    workflow: 'issue-review',
    timeout_seconds: 765
  })
  const completed = { ...running, status: 'succeeded' as const, result: { count: 2 } }
  get.mockResolvedValue(completed)
  const read = await app.inject({ url: '/v1/runs/run-1', headers })
  expect(read.statusCode).toBe(200)
  expect(read.json()).toStrictEqual(completed)
  expect(get).toHaveBeenCalledExactlyOnceWith('run-1')
})

test('status batches read each distinct ID once and omit full results', async (t) => {
  const { app, get } = await gateway(t)
  const completed = {
    ...running,
    run_id: 'run-2',
    status: 'succeeded' as const,
    result: { count: 2 }
  }
  get.mockImplementation(async (id) => [running, completed].find((run) => run.run_id === id))
  const response = await app.inject({
    method: 'POST',
    url: '/v1/runs/status',
    payload: { run_ids: ['run-2', 'missing', 'run-1', 'run-2', 'missing'] }
  })
  expect(response.statusCode).toBe(200)
  expect(response.json()).toStrictEqual({
    runs: [
      { run_id: 'run-2', status: 'succeeded' },
      { run_id: 'run-1', status: 'running' }
    ],
    missing: ['missing']
  })
  expect(get).toHaveBeenCalledTimes(3)
})

test.for([0, 201])('invalid status batch length %i fails before lookup', async (length, t) => {
  const { app, get } = await gateway(t)
  const response = await app.inject({
    method: 'POST',
    url: '/v1/runs/status',
    payload: { run_ids: Array.from({ length }, (_, index) => `run-${index}`) }
  })
  expect(response.statusCode).toBe(400)
  expect(get).not.toHaveBeenCalled()
})

test('invalid workflow input does not reach Temporal', async (t) => {
  const { app, start } = await gateway(t)
  const response = await app.inject({ ...submission, payload: { ...payload, input: {} } })
  expect(response.statusCode).toBe(400)
  expect(response.json()).toStrictEqual({
    run_id: 'run-1',
    workflow: 'issue-review',
    error: {
      category: 'input',
      code: 'EXECUTION_REQUEST_INVALID',
      message: expect.any(String) as unknown,
      retryable: false,
      details: {}
    }
  })
  expect(start).not.toHaveBeenCalled()
})

test.for([null, {}, { workspace_image: 'benchmark:latest' }])(
  'HTTP submission rejects runtime %j',
  async (runtime, t) => {
    const { app, start } = await gateway(t)
    const response = await app.inject({ ...submission, payload: { ...payload, runtime } })
    expect(response.statusCode).toBe(400)
    expect(start).not.toHaveBeenCalled()
  }
)

test('returns missing runs in the public error envelope', async (t) => {
  const { app, get } = await gateway(t)
  get.mockResolvedValue(undefined)
  const response = await app.inject('/v1/runs/run-missing')
  expect(response.statusCode).toBe(404)
  expect(response.json()).toMatchObject({
    run_id: 'run-missing',
    error: { category: 'runtime', code: 'EXECUTION_RUN_NOT_FOUND', retryable: false, details: {} }
  })
})

test.for(['repository-review', undefined])(
  'conflicting run keeps the requested and existing workflow distinct (%s)',
  async (existing, t) => {
    const { app, start } = await gateway(t)
    start.mockRejectedValue(new ExecutionRunConflictError('run-1', 'issue-review', existing))
    const response = await app.inject(submission)
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({
      run_id: 'run-1',
      workflow: 'issue-review',
      error: {
        category: 'input',
        code: 'EXECUTION_RUN_CONFLICT',
        retryable: false,
        details: { existing_workflow: existing ?? null }
      }
    })
  }
)

test('Temporal submission failures do not expose transport diagnostics', async (t) => {
  const { app, start } = await gateway(t)
  start.mockRejectedValue(new Error('Temporal unavailable'))
  const response = await app.inject(submission)
  expect(response.statusCode).toBe(500)
  expect(response.json()).toMatchObject({
    error: { code: 'EXECUTION_FAILED', category: 'runtime', retryable: false }
  })
  expect(response.body).not.toContain('Temporal unavailable')
})

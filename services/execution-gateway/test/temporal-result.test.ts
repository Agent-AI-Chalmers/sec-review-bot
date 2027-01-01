import {
  WorkflowExecutionAlreadyStartedError,
  WorkflowIdReusePolicy,
  WorkflowNotFoundError
} from '@temporalio/client'
import { expect, test, vi } from 'vitest'

import type { PullRequestReviewInput } from '../src/execution-api-types.generated.ts'
import { ExecutionRunConflictError, type ExecutionWorkflowInput } from '../src/execution.ts'
import { TemporalExecutionClient } from '../src/temporal-execution-client.ts'
import { archive, contractFixture, issueInput } from './execution-fixtures.ts'

const identity = { run_id: 'run-1', workflow: 'issue-review' } as const
const request = {
  ...identity,
  input: issueInput,
  timeout_seconds: 30
} satisfies ExecutionWorkflowInput
const result = contractFixture('issue-review-result.json')
const artifact_storage = { status: 'available', artifact: archive }
const success = { ok: true, result, artifact_storage }
const completed = { ...identity, status: 'succeeded', result, artifact_storage }
const invalid = {
  status: 'failed',
  artifact_storage: { status: 'unavailable' },
  error: { code: 'EXECUTION_RESPONSE_INVALID', retryable: false }
}
const failure = {
  category: 'llm',
  code: 'BUSY',
  message: 'provider busy',
  retryable: true,
  details: { attempt: 1 }
}

function temporal(response: unknown = success) {
  const describe = vi
    .fn<() => Promise<{ status: unknown; memo?: Record<string, unknown> }>>()
    .mockResolvedValue({ status: 'COMPLETED', memo: { workflow: identity.workflow } })
  const read = vi.fn().mockResolvedValue(response)
  const start = vi
    .fn<(type: string, options: { memo: Record<string, unknown> }) => Promise<void>>()
    .mockResolvedValue(undefined)
  const getHandle = vi.fn(() => ({ describe, result: read }))
  // The production constructor is private and connect() opens a gRPC channel.
  const client = Reflect.construct(TemporalExecutionClient, [
    {},
    { workflow: { start, getHandle } },
    'queue'
  ]) as TemporalExecutionClient
  return { client, start, describe, read, getHandle }
}

test('only a not-yet-visible submission falls back to queued', async () => {
  const { client, start, getHandle, describe, read } = temporal()
  describe.mockRejectedValueOnce(new WorkflowNotFoundError('not visible', 'run-1', undefined))
  expect(await client.start(request)).toStrictEqual({ ...identity, status: 'queued' })
  expect(start).toHaveBeenCalledExactlyOnceWith(
    'execution-workflow',
    expect.objectContaining({
      workflowId: 'run-1',
      taskQueue: 'queue',
      args: [request],
      workflowExecutionTimeout: '30s',
      workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
      memo: { workflow: identity.workflow, request_fingerprint: expect.any(String) as unknown }
    })
  )
  expect(getHandle).toHaveBeenCalledExactlyOnceWith('run-1')
  const error = new Error('transport failed')
  describe.mockRejectedValueOnce(error)
  await expect(client.get('run-1')).rejects.toBe(error)
  start.mockRejectedValueOnce(error)
  await expect(client.start(request)).rejects.toBe(error)
  expect(read).not.toHaveBeenCalled()
})

test('replay uses the stored request across key reordering and timeout policy changes', async () => {
  const { client, start, describe, read } = temporal()
  describe.mockResolvedValueOnce({
    status: { name: 'RUNNING' },
    memo: { workflow: identity.workflow }
  })
  expect(await client.start(request)).toStrictEqual({ ...identity, status: 'running' })
  expect(read).not.toHaveBeenCalled()
  const memo = start.mock.calls[0]![1].memo
  start.mockRejectedValue(
    new WorkflowExecutionAlreadyStartedError('already started', 'run-1', 'execution-workflow')
  )
  describe.mockResolvedValue({ status: 'COMPLETED', memo })
  const { issue, ...other } = issueInput
  const { body, ...fields } = issue
  const reordered = { issue: { body, ...fields }, ...other }
  expect(await client.start({ ...request, timeout_seconds: 60, input: reordered })).toStrictEqual(
    completed
  )
  const conflict = client.start({
    ...request,
    input: { ...issueInput, issue: { ...issue, number: 202 } }
  })
  await expect(conflict).rejects.toBeInstanceOf(ExecutionRunConflictError)
  await expect(conflict).rejects.toMatchObject({
    runId: 'run-1',
    requestedWorkflow: 'issue-review',
    existingWorkflow: 'issue-review'
  })
  expect(read).toHaveBeenCalledOnce()
  expect(describe).toHaveBeenCalledTimes(3)
})

test('terminal Temporal failures do not request a completed result', async () => {
  const { client, describe, read } = temporal()
  describe.mockResolvedValueOnce({ status: { name: 'TIMED_OUT' } })
  expect(await client.get('run-1')).toMatchObject({
    run_id: 'run-1',
    status: 'failed',
    artifact_storage: { status: 'unavailable' },
    error: { code: 'EXECUTION_FAILED', retryable: false }
  })
  expect(read).not.toHaveBeenCalled()
})

test('a completed workflow without its identity cannot return a business result', async () => {
  const { client, describe } = temporal()
  describe.mockResolvedValueOnce({ status: 'COMPLETED' })
  const record = await client.get('run-1')
  expect(record).toMatchObject({ run_id: 'run-1', ...invalid })
  expect(record).not.toHaveProperty('result')
  expect(record).not.toHaveProperty('workflow')
})

for (const [name, value] of Object.entries({
  null: null,
  undefined: undefined,
  array: [],
  string: 'invalid',
  number: 42,
  empty: {},
  'invalid result': { ...success, result: {} },
  'coercible ok': { ...success, ok: 1 },
  'coercible category': { ok: false, error: { ...failure, category: ['runtime'] } }
})) {
  test(`rejects a malformed completion with ${name}`, async () => {
    const { client, read } = temporal()
    read.mockResolvedValueOnce(value)
    const record = await client.get('run-1')
    expect(record).toMatchObject({ ...identity, ...invalid })
    expect(record).not.toHaveProperty('result')
  })
}

test('failed workflows retain the public error including retry policy and details', async () => {
  expect(await temporal({ ok: false, error: failure }).client.get('run-1')).toStrictEqual({
    ...identity,
    status: 'failed',
    artifact_storage: { status: 'unavailable' },
    error: failure
  })
})

test('completed results retain only structured memory processing data', async () => {
  const memory_processing = { extractions: [] }
  expect(await temporal({ ...success, memory_processing }).client.get('run-1')).toStrictEqual({
    ...completed,
    memory_processing
  })
  expect(await temporal({ ...success, memory_processing: [] }).client.get('run-1')).toStrictEqual(
    completed
  )
})

test('invalid archive makes a completed Temporal result fail', async () => {
  const { client } = temporal({ ...success, artifact_storage: { status: 'available' } })
  const record = await client.get('run-1')
  expect(record).toMatchObject({
    ...identity,
    ...invalid,
    artifact_storage: { status: 'failed', error_code: 'ARTIFACT_REFERENCE_INVALID' }
  })
  expect(record).not.toHaveProperty('result')
})

test('direct submission validates workflow and input before starting Temporal', async () => {
  const { client, start } = temporal()
  const input = contractFixture('pull-request-review-input.json') as PullRequestReviewInput
  const mismatch = { ...request, input }
  const unvalidated: unknown = 42
  await expect(
    // @ts-expect-error A mismatched workflow/input pair is also rejected statically.
    client.start(mismatch)
  ).rejects.toThrow(/Execution input does not match API/)
  await expect(
    // @ts-expect-error Unvalidated input is not an internal submission.
    client.start({ ...request, input: unvalidated })
  ).rejects.toThrow(/Execution Workflow input does not match/)
  expect(start).not.toHaveBeenCalled()
})

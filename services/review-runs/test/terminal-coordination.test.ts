import { expect, test, vi } from 'vitest'

import type { ActiveRun } from '../src/persistence/review-run-queries.ts'
import { observeExecutionRun } from '../src/runtime/terminal-coordination.ts'

type Store = Parameters<typeof observeExecutionRun>[0]
const id = { run_id: 'observed-5', workflow: 'repository-review' } as const
const run: ActiveRun = { ...id, execution: { status: 'queued' } }
const source = { ...id, from: 'queued' }

function observation(owned = true) {
  const mark = vi.fn<Store['executions']['markRunning']>().mockResolvedValue(owned)
  const success = vi.fn<Store['executions']['recordExecutionSuccess']>().mockResolvedValue(owned)
  const touch = vi.fn<Store['executions']['touchObservation']>().mockResolvedValue(undefined)
  const fail = vi.fn<Store['failExecution']>().mockResolvedValue(owned)
  const executions = { markRunning: mark, recordExecutionSuccess: success, touchObservation: touch }
  const get = vi.fn<Parameters<typeof observeExecutionRun>[2]>()
  const terminal = vi.fn<Parameters<typeof observeExecutionRun>[3]>().mockReturnValue(false)
  const event = vi.fn<NonNullable<Parameters<typeof observeExecutionRun>[4]>>()
  return {
    get,
    terminal,
    event,
    mark,
    success,
    touch,
    fail,
    observe: () =>
      observeExecutionRun({ executions, failExecution: fail }, run, get, terminal, event)
  }
}

test.each(['queued', 'running'] as const)(
  'unchanged %s only refreshes the observation heartbeat',
  async (status) => {
    const { get, observe, mark, touch, success, fail, event } = observation(false)
    get.mockResolvedValue({ ...id, status })
    await expect(observe()).resolves.toBe('active')
    expect(get).toHaveBeenCalledExactlyOnceWith(id.run_id, id.workflow)
    expect(mark).toHaveBeenCalledTimes(status === 'running' ? 1 : 0)
    expect(touch).toHaveBeenCalledExactlyOnceWith(id.run_id)
    for (const action of [success, fail, event]) {
      expect(action).not.toHaveBeenCalled()
    }
  }
)

test('only the writer that advances a queued run announces the transition', async () => {
  const { get, observe, mark, touch, event, success, fail } = observation()
  get.mockResolvedValue({ ...id, status: 'running' })
  await expect(observe()).resolves.toBe('active')
  expect(mark).toHaveBeenCalledExactlyOnceWith(id.run_id)
  expect(event).toHaveBeenCalledExactlyOnceWith({
    ...source,
    kind: 'execution_state_changed',
    to: 'active'
  })
  expect(mark).toHaveBeenCalledBefore(event)
  for (const action of [touch, success, fail]) {
    expect(action).not.toHaveBeenCalled()
  }
})

test.each([
  { result: { answer: 42 }, owned: true },
  { result: null, owned: true },
  { result: { answer: 12 }, owned: false }
])(
  'a present result and storage are recorded together ($result, owned=$owned)',
  async ({ result, owned }) => {
    const { get, observe, event, success, fail, touch } = observation(owned)
    const storage = { status: 'unavailable' } as const
    get.mockResolvedValue({ ...id, status: 'succeeded', result, artifact_storage: storage })
    await expect(observe()).resolves.toBe('succeeded')
    expect(success).toHaveBeenCalledExactlyOnceWith(id.run_id, result, storage)
    expect(fail).not.toHaveBeenCalled()
    expect(touch).not.toHaveBeenCalled()
    if (owned) {
      expect(event).toHaveBeenCalledExactlyOnceWith({
        ...source,
        kind: 'execution_terminal_recorded',
        to: 'succeeded'
      })
      expect(success).toHaveBeenCalledBefore(event)
    } else {
      expect(event).not.toHaveBeenCalled()
    }
  }
)

test.each([true, false])(
  'remote failure records the error and artifact atomically (owned=%s)',
  async (owned) => {
    const { get, observe, event, success, fail, touch } = observation(owned)
    const storage = { status: 'failed', message: 'upload failed' } as const
    const error = { code: 'WORKER_STOPPED', message: 'terminated' }
    get.mockResolvedValue({
      ...id,
      status: 'failed',
      artifact_storage: storage,
      error: { ...error, category: 'runtime', retryable: false }
    })
    await expect(observe()).resolves.toBe('failed')
    expect(fail).toHaveBeenCalledExactlyOnceWith(id.run_id, error, storage)
    expect(success).not.toHaveBeenCalled()
    expect(touch).not.toHaveBeenCalled()
    if (owned) {
      expect(event).toHaveBeenCalledExactlyOnceWith({
        ...source,
        kind: 'execution_terminal_recorded',
        to: 'failed',
        error_code: error.code
      })
      expect(fail).toHaveBeenCalledBefore(event)
    } else {
      expect(event).not.toHaveBeenCalled()
    }
  }
)

test.each([
  ['succeeded', 'EXECUTION_RESULT_MISSING'],
  ['failed', 'EXECUTION_FAILED']
] as const)(
  'an incomplete %s response cannot produce a publishable result',
  async (status, code) => {
    const { get, observe, event, fail, success } = observation()
    get.mockResolvedValue({ ...id, status })
    await expect(observe()).resolves.toBe('failed')
    expect(fail).toHaveBeenCalledExactlyOnceWith(
      id.run_id,
      expect.objectContaining({ code }),
      undefined
    )
    expect(fail.mock.calls[0]?.[1].message).toMatch(/\S/)
    if (status === 'failed') {
      expect(fail.mock.calls[0]?.[1].message).toContain(id.run_id)
    }
    expect(success).not.toHaveBeenCalled()
    expect(event).toHaveBeenCalledExactlyOnceWith({
      ...source,
      kind: 'execution_terminal_recorded',
      to: 'failed',
      error_code: code
    })
  }
)

test('a retryable poll error leaves all stored timestamps and statuses alone', async () => {
  const { get, terminal, observe, mark, touch, success, fail, event } = observation()
  const error = new Error('unreachable')
  get.mockRejectedValue(error)
  await expect(observe()).resolves.toBe('poll_retry')
  expect(terminal).toHaveBeenCalledExactlyOnceWith(error)
  expect(event).toHaveBeenCalledExactlyOnceWith({
    ...source,
    kind: 'execution_poll_retry',
    to: 'poll_retry'
  })
  for (const action of [mark, touch, success, fail]) {
    expect(action).not.toHaveBeenCalled()
  }
})

test.each([
  [
    Object.assign(new Error('missing'), { code: 'EXECUTION_RUN_NOT_FOUND' }),
    'EXECUTION_RUN_NOT_FOUND',
    'missing'
  ],
  [null, 'EXECUTION_FAILED', 'null'],
  [Object.assign(new Error('invalid'), { code: 422 }), 'EXECUTION_FAILED', 'invalid'],
  ['unreadable', 'EXECUTION_FAILED', 'unreadable']
] as const)(
  'terminal polling errors preserve the failure detail for %s',
  async (error, code, message) => {
    const { get, terminal, observe, event, fail, success } = observation()
    get.mockRejectedValue(error)
    terminal.mockReturnValue(true)
    await expect(observe()).resolves.toBe('failed')
    expect(terminal).toHaveBeenCalledExactlyOnceWith(error)
    expect(fail).toHaveBeenCalledExactlyOnceWith(id.run_id, { code, message }, undefined)
    expect(success).not.toHaveBeenCalled()
    expect(event).toHaveBeenCalledExactlyOnceWith({
      ...source,
      kind: 'execution_terminal_recorded',
      to: 'failed',
      error_code: code
    })
  }
)

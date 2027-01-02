import { setImmediate } from 'node:timers/promises'

import { afterEach, expect, test, vi } from 'vitest'

import type { ExecutionRunStatusBatch } from '../src/execution-client.ts'
import type { ActiveRun } from '../src/persistence/review-run-queries.ts'
import {
  coordinateReviewRunsOnce,
  startReviewRunCoordinatorLoop,
  type CoordinationStore,
  type ReviewRunCoordinationHandlers as Handlers
} from '../src/runtime/coordinator.ts'
import { submissionRun } from './submission-run.ts'

const recoveries = [
  submissionRun('recover-1', 'uncertain'),
  submissionRun('recover-2', 'uncertain')
]
const active: ActiveRun[] = [
  { run_id: 'one', workflow: 'issue-review', execution: { status: 'queued' } },
  { run_id: 'two', workflow: 'repository-review', execution: { status: 'running' } }
]
const statuses: ExecutionRunStatusBatch = {
  runs: [{ run_id: 'one', status: 'running' }],
  missing: ['two'],
  byRunId: new Map([['one', 'running']])
}

function pass() {
  const expire = vi
    .fn<CoordinationStore['preparations']['expireStale']>()
    .mockResolvedValue({ concluded: 0, blocked: [] })
  const pending = vi
    .fn<CoordinationStore['queries']['listSubmissionRecoveries']>()
    .mockResolvedValue({ runs: recoveries, dropped: [] })
  const list = vi
    .fn<CoordinationStore['queries']['listActiveRuns']>()
    .mockResolvedValue({ runs: active, dropped: [] })
  const store = {
    preparations: { expireStale: expire },
    queries: { listSubmissionRecoveries: pending, listActiveRuns: list }
  }
  const handlers = {
    recoverSubmission: vi.fn<Handlers['recoverSubmission']>().mockResolvedValue(undefined),
    readExecutionStatuses: vi.fn<Handlers['readExecutionStatuses']>().mockResolvedValue(statuses),
    observeActiveRun: vi.fn<Handlers['observeActiveRun']>().mockResolvedValue(undefined),
    onDroppedRunRow: vi.fn<Handlers['onDroppedRunRow']>(),
    onBlockedPreparationExpiry: vi.fn<Handlers['onBlockedPreparationExpiry']>()
  }
  return {
    expire,
    pending,
    list,
    ...handlers,
    run: () => coordinateReviewRunsOnce(store, handlers)
  }
}

test('one pass expires, recovers, then shares one batch across all active runs', async () => {
  const { expire, pending, list, recoverSubmission, readExecutionStatuses, observeActiveRun, run } =
    pass()
  const replayed = Promise.withResolvers<void>()
  recoverSubmission.mockReturnValueOnce(replayed.promise)
  const finished = run()
  await setImmediate()
  expect(list).not.toHaveBeenCalled()
  replayed.resolve()
  await finished
  expect(expire).toHaveBeenCalledBefore(pending)
  expect(pending).toHaveBeenCalledBefore(recoverSubmission)
  expect(recoverSubmission.mock.calls).toStrictEqual(recoveries.map((entry) => [entry]))
  expect(recoverSubmission).toHaveBeenCalledBefore(list)
  expect(readExecutionStatuses).toHaveBeenCalledExactlyOnceWith(active)
  expect(observeActiveRun.mock.calls).toStrictEqual(active.map((entry) => [entry, statuses]))
})

test('blocked expiries and unrepresentable rows are reported without losing healthy neighbors', async () => {
  const {
    expire,
    pending,
    list,
    recoverSubmission,
    observeActiveRun,
    onDroppedRunRow,
    onBlockedPreparationExpiry,
    run
  } = pass()
  const blocked = { run_id: 'overdue', reason: 'EXECUTION_ALREADY_ADVANCED' } as const
  const badRecovery = { run_id: 'broken-recovery', error: new Error('input') }
  const badActive = { run_id: 'broken-execution', error: new Error('artifact') }
  expire.mockResolvedValue({ concluded: 2, blocked: [blocked] })
  pending.mockResolvedValue({ runs: recoveries, dropped: [badRecovery] })
  list.mockResolvedValue({ runs: active, dropped: [badActive] })
  await run()
  expect(onBlockedPreparationExpiry).toHaveBeenCalledExactlyOnceWith(blocked)
  expect(onDroppedRunRow.mock.calls).toStrictEqual([[badRecovery], [badActive]])
  expect(recoverSubmission).toHaveBeenCalledTimes(2)
  expect(observeActiveRun).toHaveBeenCalledTimes(2)
})

test('an empty active set skips the status request', async () => {
  const { list, readExecutionStatuses, observeActiveRun, run } = pass()
  list.mockResolvedValue({ runs: [], dropped: [] })
  await run()
  expect(readExecutionStatuses).not.toHaveBeenCalled()
  expect(observeActiveRun).not.toHaveBeenCalled()
})

test.each(['recoverSubmission', 'readExecutionStatuses', 'observeActiveRun'] as const)(
  'unclassified failure in %s aborts the shared pass',
  async (step) => {
    const attempt = pass()
    const failure = new Error('storage unavailable')
    attempt[step].mockRejectedValueOnce(failure)
    await expect(attempt.run()).rejects.toBe(failure)
    expect(attempt[step]).toHaveBeenCalledTimes(1)
    if (step === 'recoverSubmission') {
      expect(attempt.list).not.toHaveBeenCalled()
      expect(attempt.readExecutionStatuses).not.toHaveBeenCalled()
    }
    if (step !== 'observeActiveRun') {
      expect(attempt.observeActiveRun).not.toHaveBeenCalled()
    }
  }
)

// Both cancellation imports must use the same clock as the fake global timers.
vi.mock(import('node:timers'), async (original) => ({
  ...(await original()),
  clearInterval: (timer) => globalThis.clearInterval(timer),
  clearImmediate: (timer) => globalThis.clearImmediate(timer)
}))

afterEach(() => {
  vi.useRealTimers()
})

function loop() {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setImmediate', 'clearImmediate'] })
  const runOnce = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const onError = vi.fn<(error: unknown) => void>()
  const { stop } = startReviewRunCoordinatorLoop({ intervalMs: 50, runOnce, onError })
  return { runOnce, onError, stop }
}

test('stopping before the first tick cancels both timers', async () => {
  const { runOnce, stop } = loop()
  await stop()
  expect(vi.getTimerCount()).toBe(0)
  await vi.advanceTimersByTimeAsync(100)
  expect(runOnce).not.toHaveBeenCalled()
})

test('the loop retries on schedule, skips overlapping ticks and drains the active pass', async ({
  onTestFinished
}) => {
  const { runOnce, onError, stop } = loop()
  const failure = new Error('database offline')
  const current = Promise.withResolvers<void>()
  runOnce.mockRejectedValueOnce(failure).mockReturnValueOnce(current.promise)
  onTestFinished(async () => {
    current.resolve()
    await stop()
  })
  await vi.advanceTimersByTimeAsync(0)
  expect(onError).toHaveBeenCalledExactlyOnceWith(failure)
  await vi.advanceTimersByTimeAsync(49)
  expect(runOnce).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(runOnce).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(100)
  expect(runOnce).toHaveBeenCalledTimes(2)
  const stopped = vi.fn()
  const stopping = stop().then(stopped)
  await vi.advanceTimersByTimeAsync(50)
  expect(stopped).not.toHaveBeenCalled()
  current.resolve()
  await stopping
  expect(stopped).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

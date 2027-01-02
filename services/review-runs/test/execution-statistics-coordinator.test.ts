import { expect, test, vi } from 'vitest'

import { reconcileExecutionStatisticsPass } from '../src/statistics/execution-statistics-coordinator.ts'
import type {
  ExecutionStatisticsStore,
  ExecutionStatisticsWork
} from '../src/statistics/execution-statistics-store.ts'
import {
  LangfuseRateLimitError,
  type LangfuseObservationsClient
} from '../src/statistics/langfuse-observations-client.ts'

function work(index: number): ExecutionStatisticsWork {
  return {
    runId: 'run-' + index,
    claimToken: 'claim-' + index,
    executionStartedAt: '2026-01-01T00:00:00.000Z',
    executionFinishedAt: '2026-01-01T00:01:00.000Z'
  }
}

function pass(...queue: ExecutionStatisticsWork[]) {
  const store = {
    admitTerminalExecutions: vi
      .fn<ExecutionStatisticsStore['admitTerminalExecutions']>()
      .mockResolvedValue(undefined),
    claimNext: vi.fn<ExecutionStatisticsStore['claimNext']>(async () => queue.shift() ?? null),
    recordSnapshot: vi
      .fn<ExecutionStatisticsStore['recordSnapshot']>()
      .mockResolvedValue('settled'),
    recordFailure: vi.fn<ExecutionStatisticsStore['recordFailure']>().mockResolvedValue('pending'),
    recordRateLimit: vi
      .fn<ExecutionStatisticsStore['recordRateLimit']>()
      .mockResolvedValue('pending')
  }
  const metadata = { sec_review_agent: 'issue-analyzer' }
  const readRun = vi.fn<LangfuseObservationsClient['readRun']>().mockResolvedValue({
    roots: [{ id: 'root', traceId: 'trace', metadata }],
    generations: [
      { id: 'call', traceId: 'trace', metadata, usageDetails: { input: 17, output: 5, total: 22 } }
    ],
    excludedNonReviewRootCount: 3
  })
  const onResult = vi.fn()
  const onError = vi.fn()
  const run = () =>
    reconcileExecutionStatisticsPass({
      maxItems: 2,
      store,
      langfuse: { readRun },
      confirmationDelayMs: 300,
      retryDelayMs: 700,
      maxConsecutiveFailures: 4,
      onResult,
      onError
    })
  return { store, run, readRun, onResult, onError }
}

test('a pass discovers once and reconciles at most its limit using the execution window with clock margins', async () => {
  const { store, run, readRun, onResult, onError } = pass(work(1), work(2), work(3))
  store.recordSnapshot.mockResolvedValueOnce('pending')
  expect(await run()).toBe(2)
  expect(store.admitTerminalExecutions).toHaveBeenCalledOnce()
  expect(store.admitTerminalExecutions).toHaveBeenCalledBefore(store.claimNext)
  expect(store.claimNext).toHaveBeenCalledTimes(2)
  expect(readRun.mock.calls).toEqual(
    ['run-1', 'run-2'].map((runId) => [
      {
        runId,
        fromStartTime: '2025-12-31T23:55:00.000Z',
        toStartTime: '2026-01-01T00:06:00.000Z'
      }
    ])
  )
  expect(store.recordSnapshot.mock.calls).toMatchObject(
    [1, 2].map((i) => [
      work(i),
      {
        observedCallCount: 1,
        excludedNonReviewRootCount: 3,
        rootTraceCount: 1,
        tokenUsage: { total_tokens: 22 }
      },
      300
    ])
  )
  expect(onResult.mock.calls).toEqual([
    [work(1), 'pending'],
    [work(2), 'settled']
  ])
  expect(onError).not.toHaveBeenCalled()
})

test.each(['pending', 'unavailable'] as const)(
  'a failed read spends one attempt and continues when the store reports %s',
  async (result) => {
    const { store, run, readRun, onResult, onError } = pass(work(1), work(2))
    const failure = new Error('provider unavailable')
    readRun.mockRejectedValueOnce(failure)
    store.recordFailure.mockResolvedValue(result)
    expect(await run()).toBe(2)
    expect(onError).toHaveBeenCalledExactlyOnceWith(work(1), failure)
    expect(store.recordFailure).toHaveBeenCalledExactlyOnceWith(work(1), 4, 700)
    expect(store.recordRateLimit).not.toHaveBeenCalled()
    expect(store.recordSnapshot).toHaveBeenCalledOnce()
    expect(onResult.mock.calls).toEqual([
      ...(result === 'unavailable' ? [[work(1), 'unavailable']] : []),
      [work(2), 'settled']
    ])
  }
)

test.each([
  [12000, 12000, 'pending'],
  [0, 0, 'pending'],
  [null, 700, 'unavailable']
] as const)(
  'rate limit %s defers without spending a failure and reports the store outcome',
  async (delay, expected, result) => {
    const { store, run, readRun, onResult, onError } = pass(work(1))
    readRun.mockRejectedValue(new LangfuseRateLimitError(delay))
    store.recordRateLimit.mockResolvedValue(result)
    expect(await run()).toBe(1)
    expect(store.recordRateLimit).toHaveBeenCalledExactlyOnceWith(work(1), expected)
    expect(onResult).toHaveBeenCalledExactlyOnceWith(work(1), result)
    expect(onError).not.toHaveBeenCalled()
    expect(store.recordSnapshot).not.toHaveBeenCalled()
    expect(store.recordFailure).not.toHaveBeenCalled()
  }
)

test('snapshot persistence failure leaves the claim for recovery and stops this pass', async () => {
  const { store, run, onError, onResult } = pass(work(1), work(2))
  const failure = new Error('database unavailable')
  store.recordSnapshot.mockRejectedValue(failure)
  await expect(run()).rejects.toBe(failure)
  expect(store.claimNext).toHaveBeenCalledOnce()
  expect(store.recordFailure).not.toHaveBeenCalled()
  expect(store.recordRateLimit).not.toHaveBeenCalled()
  expect(onResult).not.toHaveBeenCalled()
  expect(onError).not.toHaveBeenCalled()
})

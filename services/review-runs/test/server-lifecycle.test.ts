import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { createServer } from 'node:http'

import type { FastifyInstance } from 'fastify'
import { afterEach, expect, vi, test, type TestContext } from 'vitest'

import { PreparationStore } from '../src/persistence/preparation-store.ts'
import { ReviewRunQueries } from '../src/persistence/review-run-queries.ts'
import { ReviewRunStore } from '../src/persistence/review-run-store.ts'
import { ExecutionStatisticsStore } from '../src/statistics/execution-statistics-store.ts'
process.env.NODE_ENV = 'test'
const { startReviewRunsServer } = await import('../src/runtime/server-runtime.ts')

// The coordinator cancels its global intervals through node:timers.
vi.mock(import('node:timers'), async (original) => ({
  ...(await original()),
  clearInterval: (timer) => globalThis.clearInterval(timer)
}))

afterEach(() => {
  vi.unstubAllEnvs()
  vi.useRealTimers()
})

async function setup(t: TestContext) {
  const occupied = createServer()
  occupied.listen(0, '127.0.0.1')
  await once(occupied, 'listening')
  t.onTestFinished(async () => {
    if (occupied.listening) {
      await occupied[Symbol.asyncDispose]()
    }
  })
  const address = occupied.address()
  expect.assert(address && typeof address !== 'string')

  vi.stubEnv('DATABASE_URL', 'postgresql://unused')
  vi.stubEnv('REVIEW_RUNS_SERVICE_TOKEN', 'service')
  vi.stubEnv('REVIEW_RUNS_READ_TOKEN', 'read')
  vi.stubEnv('REVIEW_RUNS_PORT', String(address.port))
  for (const name of ['LANGFUSE_BASE_URL', 'LANGFUSE_PUBLIC_KEY', 'LANGFUSE_SECRET_KEY']) {
    vi.stubEnv(name, undefined)
  }

  const httpClose = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const initialization = channel('fastify.initialization')
  const recordClose = (message: unknown) => {
    const { fastify } = message as { fastify: FastifyInstance }
    fastify.addHook('onClose', httpClose)
  }
  initialization.subscribe(recordClose)
  t.onTestFinished(() => initialization.unsubscribe(recordClose))

  const open = vi.spyOn(ReviewRunStore.prototype, 'initialize').mockResolvedValue(undefined)
  const close = vi.spyOn(ReviewRunStore.prototype, 'close').mockResolvedValue(undefined)
  vi.spyOn(ReviewRunStore.prototype, 'checkReadiness').mockResolvedValue(undefined)
  const expire = vi
    .spyOn(PreparationStore.prototype, 'expireStale')
    .mockResolvedValue({ blocked: [], concluded: 0 })
  vi.spyOn(ReviewRunQueries.prototype, 'listSubmissionRecoveries').mockResolvedValue({
    runs: [],
    dropped: []
  })
  vi.spyOn(ReviewRunQueries.prototype, 'listActiveRuns').mockResolvedValue({
    runs: [],
    dropped: []
  })

  return { occupied, open, close, httpClose, expire }
}

test('a failed listen releases the backend', async (t) => {
  const { open, close } = await setup(t)
  await expect(startReviewRunsServer()).rejects.toMatchObject({ code: 'EADDRINUSE' })
  expect(open).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
})

test('cleanup failure preserves the original listen error', async (t) => {
  const { close } = await setup(t)
  const failure = new Error('backend cleanup failed')
  close.mockRejectedValue(failure)
  await expect(startReviewRunsServer()).rejects.toSatisfy((error: unknown) => {
    expect.assert(error instanceof SuppressedError)
    expect(error.error).toBe(failure)
    expect(error.suppressed).toMatchObject({ code: 'EADDRINUSE' })
    return true
  })
  expect(close).toHaveBeenCalledOnce()
})

test.for(['none', 'http', 'backend'])(
  'shutdown closes HTTP before its backend exactly once, failing step %s',
  async (step, t) => {
    const { occupied, open, close, httpClose } = await setup(t)
    await occupied[Symbol.asyncDispose]()
    const running = await startReviewRunsServer()
    expect(open).toHaveBeenCalledOnce()
    expect(close).not.toHaveBeenCalled()
    const failure = new Error('close failed')
    if (step === 'http') {
      httpClose.mockRejectedValue(failure)
    }
    if (step === 'backend') {
      close.mockRejectedValue(failure)
    }
    if (step === 'none') {
      await running.close()
    } else {
      await expect(running.close()).rejects.toBe(failure)
    }
    await running.close()
    expect(httpClose).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
    expect(httpClose).toHaveBeenCalledBefore(close)
  }
)

test('invalid configuration fails before opening backend resources', async (t) => {
  const { open, close } = await setup(t)

  vi.stubEnv('LANGFUSE_BASE_URL', 'http://127.0.0.1:1')
  await expect(startReviewRunsServer()).rejects.toThrow(/must be configured together/)

  expect(open).not.toHaveBeenCalled()
  expect(close).not.toHaveBeenCalled()
})

test('initialization failure releases the partially initialized backend', async (t) => {
  const { open, close } = await setup(t)
  const failure = new Error('schema initialization failed')
  open.mockRejectedValue(failure)
  await expect(startReviewRunsServer()).rejects.toBe(failure)
  expect(close).toHaveBeenCalledOnce()
})

test('shutdown drains statistics and stops both schedules even when statistics cleanup fails', async (t) => {
  const { occupied, close, httpClose, expire } = await setup(t)
  await occupied[Symbol.asyncDispose]()
  vi.stubEnv('LANGFUSE_BASE_URL', 'http://127.0.0.1:1')
  vi.stubEnv('LANGFUSE_PUBLIC_KEY', 'test-public')
  vi.stubEnv('LANGFUSE_SECRET_KEY', 'test-secret')
  vi.stubEnv('AGENT_EXECUTION_BACKGROUND_POLL_INTERVAL_MS', '10')
  vi.stubEnv('EXECUTION_STATISTICS_POLL_INTERVAL_MS', '25')
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  vi.spyOn(ExecutionStatisticsStore.prototype, 'admitTerminalExecutions').mockResolvedValue(
    undefined
  )
  const claim = vi.spyOn(ExecutionStatisticsStore.prototype, 'claimNext').mockResolvedValue(null)
  const failure = new Error('statistics close failed')
  const closeStats = vi
    .spyOn(ExecutionStatisticsStore.prototype, 'close')
    .mockRejectedValue(failure)
  const active = Promise.withResolvers<null>()
  const running = await startReviewRunsServer()
  t.onTestFinished(async () => {
    active.resolve(null)
    await running.close()
  })

  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(expire).toHaveBeenCalledOnce()
  expect(claim).toHaveBeenCalledOnce()
  claim.mockReturnValueOnce(active.promise)
  await vi.advanceTimersByTimeAsync(25)
  expect(expire).toHaveBeenCalledTimes(3)
  expect(claim).toHaveBeenCalledTimes(2)

  const closing = running.close().catch((error: unknown) => error)
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(httpClose).toHaveBeenCalledOnce()
  expect(closeStats).not.toHaveBeenCalled()
  expect(close).not.toHaveBeenCalled()
  active.resolve(null)
  expect(await closing).toBe(failure)
  expect(closeStats).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
  expect(closeStats).toHaveBeenCalledBefore(close)
  await vi.advanceTimersByTimeAsync(50)
  expect(expire).toHaveBeenCalledTimes(3)
  expect(claim).toHaveBeenCalledTimes(2)
})

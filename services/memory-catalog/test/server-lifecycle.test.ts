import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { createServer } from 'node:http'

import type { FastifyInstance } from 'fastify'
import { afterEach, expect, vi, test, type TestContext } from 'vitest'

import { PostgresMemoryCatalogStore } from '../src/catalog-store.ts'
process.env.NODE_ENV = 'test'
const { startMemoryCatalogServer } = await import('../src/server.ts')

afterEach(() => {
  vi.unstubAllEnvs()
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

  vi.stubEnv('MEMORY_CATALOG_DATABASE_URL', 'postgresql://unused')
  vi.stubEnv('MEMORY_CATALOG_WORKER_TOKEN', 'worker')
  vi.stubEnv('MEMORY_CATALOG_OPERATOR_TOKEN', 'operator')
  vi.stubEnv('MEMORY_CATALOG_HOST', '127.0.0.1')
  vi.stubEnv('MEMORY_CATALOG_PORT', String(address.port))

  const httpClose = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const initialization = channel('fastify.initialization')
  const recordClose = (message: unknown) => {
    const { fastify } = message as { fastify: FastifyInstance }
    fastify.addHook('onClose', httpClose)
  }
  initialization.subscribe(recordClose)
  t.onTestFinished(() => initialization.unsubscribe(recordClose))

  const open = vi
    .spyOn(PostgresMemoryCatalogStore.prototype, 'initialize')
    .mockResolvedValue(undefined)
  const close = vi.spyOn(PostgresMemoryCatalogStore.prototype, 'close').mockResolvedValue(undefined)

  return { occupied, open, close, httpClose }
}

test('a failed listen releases the backend', async (t) => {
  const { open, close } = await setup(t)
  await expect(startMemoryCatalogServer()).rejects.toMatchObject({ code: 'EADDRINUSE' })
  expect(open).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
})

test('cleanup failure preserves the original listen error', async (t) => {
  const { close } = await setup(t)
  const failure = new Error('backend cleanup failed')
  close.mockRejectedValue(failure)
  await expect(startMemoryCatalogServer()).rejects.toSatisfy((error: unknown) => {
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
    const running = await startMemoryCatalogServer()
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

  vi.stubEnv('MEMORY_CATALOG_WORKER_TOKEN', undefined)
  await expect(startMemoryCatalogServer()).rejects.toThrow(/MEMORY_CATALOG_WORKER_TOKEN/)

  expect(open).not.toHaveBeenCalled()
  expect(close).not.toHaveBeenCalled()
})

test('initialization failure releases the partially initialized backend', async (t) => {
  const { open, close } = await setup(t)
  const failure = new Error('schema initialization failed')
  open.mockRejectedValue(failure)
  await expect(startMemoryCatalogServer()).rejects.toBe(failure)
  expect(close).toHaveBeenCalledOnce()
})

import { channel } from 'node:diagnostics_channel'
import { once } from 'node:events'
import { createServer } from 'node:http'

import { Connection } from '@temporalio/client'
import type { FastifyInstance } from 'fastify'
import { afterEach, expect, vi, test, type TestContext } from 'vitest'
process.env.NODE_ENV = 'test'
const { startExecutionGateway } = await import('../src/server.ts')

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

  vi.stubEnv('EXECUTION_GATEWAY_HOST', '127.0.0.1')
  vi.stubEnv('EXECUTION_GATEWAY_TOKEN', 'service')
  vi.stubEnv('EXECUTION_GATEWAY_PORT', String(address.port))

  const httpClose = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const initialization = channel('fastify.initialization')
  const recordClose = (message: unknown) => {
    const { fastify } = message as { fastify: FastifyInstance }
    fastify.addHook('onClose', httpClose)
  }
  initialization.subscribe(recordClose)
  t.onTestFinished(() => initialization.unsubscribe(recordClose))

  const connection = Connection.lazy()
  t.onTestFinished(connection.close.bind(connection))
  const open = vi.spyOn(Connection, 'connect').mockResolvedValue(connection)
  const close = vi.spyOn(connection, 'close').mockResolvedValue(undefined)

  return { occupied, open, close, httpClose }
}

test('a failed listen releases the backend', async (t) => {
  const { open, close } = await setup(t)
  await expect(startExecutionGateway()).rejects.toMatchObject({ code: 'EADDRINUSE' })
  expect(open).toHaveBeenCalledOnce()
  expect(close).toHaveBeenCalledOnce()
})

test('cleanup failure preserves the original listen error', async (t) => {
  const { close } = await setup(t)
  const failure = new Error('backend cleanup failed')
  close.mockRejectedValue(failure)
  await expect(startExecutionGateway()).rejects.toSatisfy((error: unknown) => {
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
    const running = await startExecutionGateway()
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

  vi.stubEnv('EXECUTION_GATEWAY_HOST', '0.0.0.0')
  vi.stubEnv('EXECUTION_GATEWAY_TOKEN', undefined)
  await expect(startExecutionGateway()).rejects.toThrow(/EXECUTION_GATEWAY_TOKEN/)

  expect(open).not.toHaveBeenCalled()
  expect(close).not.toHaveBeenCalled()
})

test('a failed Temporal connection leaves no backend to close', async (t) => {
  const { open, close } = await setup(t)
  const failure = new Error('connection failed')
  open.mockRejectedValue(failure)
  await expect(startExecutionGateway()).rejects.toBe(failure)
  expect(close).not.toHaveBeenCalled()
})

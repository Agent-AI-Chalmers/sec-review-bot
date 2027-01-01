import { once } from 'node:events'
import type { Server } from 'node:http'

import { expect, type TestContext } from 'vitest'

export async function listen(t: TestContext, server: Server): Promise<string> {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.onTestFinished(async () => {
    const closed = server[Symbol.asyncDispose]()
    // Several upstream fixtures deliberately leave a response unfinished.
    server.closeAllConnections()
    await closed
  })
  const address = server.address()
  expect.assert(address && typeof address === 'object')
  return `http://127.0.0.1:${address.port}`
}

export async function loginCookie(base: string): Promise<string> {
  const login = await fetch(`${base}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: '{"token":"login-secret"}'
  })
  expect(login.status).toBe(204)
  const cookie = login.headers.get('set-cookie')
  expect.assert(cookie !== null)
  return cookie
}

export async function expectFailure(response: Response, status: number, error: string) {
  expect(response.status).toBe(status)
  expect(await response.json()).toStrictEqual({ error })
}

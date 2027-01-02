import { createServer, type RequestListener } from 'node:http'
import { text } from 'node:stream/consumers'

import { expect, test, vi, type TestContext } from 'vitest'

import { createControlPlaneUiBffServer } from '../../server/create-bff.ts'
import { expectFailure, listen, loginCookie } from './support.ts'

const runUuid = '0123abcd-4567-89ef-0123-456789abcdef'

async function proxy(
  t: TestContext,
  handler: RequestListener = (_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end('{"runs":[]}')
  },
  options: { upstreamJsonMaxBytes?: number; reviewRunsRequestTimeoutMs?: number } = {}
) {
  const upstream = vi.fn(handler)
  const reviewRunsUrl = await listen(t, createServer(upstream))
  const base = await listen(
    t,
    createControlPlaneUiBffServer({
      reviewRunsUrl,
      reviewRunsToken: 'read-secret',
      accessToken: 'login-secret',
      ...options
    })
  )
  const cookie = await loginCookie(base)
  const get = (path = '/api/runs') => fetch(base + path, { headers: { cookie } })
  return { base, cookie, get, upstream }
}

test('each supported run resource forwards its path and returns the upstream body', async (t) => {
  const { base, get, upstream } = await proxy(t)
  expect((await fetch(base + '/api/runs')).status).toBe(401)
  expect(upstream).not.toHaveBeenCalled()
  for (const suffix of [
    '',
    '/parked',
    '/' + runUuid,
    '/' + runUuid + '/events',
    '/' + runUuid + '/publication-steps'
  ]) {
    const response = await get('/api/runs' + suffix)
    expect(response.status).toBe(200)
    expect(await response.json()).toStrictEqual({ runs: [] })
    const request = upstream.mock.lastCall?.[0]
    expect(request?.url).toBe('/v1/runs' + suffix)
    expect(request?.headers.authorization).toBe('Bearer read-secret')
  }
  expect(upstream).toHaveBeenCalledTimes(5)
})

test('run filters keep the opaque cursor and omit empty values and browser state', async (t) => {
  const { get, upstream } = await proxy(t)
  const filters = new URLSearchParams({
    limit: '10',
    cursor: 'a+b/c==',
    execution_status: 'running',
    publication_status: 'pending',
    preparation_status: 'prepared',
    source_platform: 'github',
    workflow: 'issue-review',
    from: '2026-06-01T01:02:03Z',
    to: '2026-06-02T01:02:03Z'
  })
  await get('/api/runs?range=1h&utm_source=example&limit=10&cursor=')
  await get('/api/runs?' + filters.toString() + '&range=7d')
  expect(upstream.mock.calls.map(([request]) => request.url)).toStrictEqual([
    '/v1/runs?limit=10',
    '/v1/runs?' + filters.toString()
  ])
})

test('routes outside the declared run resources stay local', async (t) => {
  const { base, cookie, upstream } = await proxy(t)
  expect((await fetch(base + '/api/runs', { method: 'POST', headers: { cookie } })).status).toBe(
    404
  )
  expect((await fetch(base + '/api/store', { headers: { cookie } })).status).toBe(404)
  for (const rejected of [
    '/api/runs/not-a-uuid',
    '/api/runs/not-a-uuid/events',
    '/api/runs/%2e%2e/publication-steps',
    '/api/runs/0123abcd-4567-89ef-0123-456789abcdef/unknown-suffix',
    // Traversal hidden in the id segment: rejected before normalisation can reshape the path.
    '/api/runs/0123abcd-4567-89ef-0123-456789abcdef/../..%2Fparked',
    '/api/runs/..%2F..%2Fparked',
    // A valid id with an encoded separator glued to it is not a sub-resource.
    '/api/runs/0123abcd-4567-89ef-0123-456789abcdef%2Fevents'
  ]) {
    expect(
      (await fetch(`${base}${rejected}`, { headers: { cookie } })).status,
      `${rejected} must not be proxied upstream`
    ).toBe(404)
  }
  expect(upstream).not.toHaveBeenCalled()
})

test('an abandonment reaches Review Runs once with the supplied decision', async (t) => {
  let decision = Promise.resolve('')
  const { base, cookie, upstream } = await proxy(t, (request, response) => {
    decision = text(request)
    response.end('{}')
  })
  const abandonUrl = `${base}/api/admin/runs/${runUuid}/abandon`
  const noToken = await fetch(abandonUrl, {
    method: 'POST',
    headers: { cookie, origin: base, 'content-type': 'application/json' },
    body: '{"reason":"r"}'
  })
  expect(noToken.status).toBe(401)
  const crossSite = await fetch(abandonUrl, {
    method: 'POST',
    headers: {
      cookie,
      origin: 'https://evil.example',
      'content-type': 'application/json',
      'x-review-runs-admin-token': 'admin-value'
    },
    body: '{"reason":"r"}'
  })
  expect(crossSite.status, 'a cross-site POST must not carry the session into an abandonment').toBe(
    403
  )
  expect(upstream).not.toHaveBeenCalled()
  const abandon = await fetch(abandonUrl, {
    method: 'POST',
    headers: {
      cookie,
      origin: base,
      'content-type': 'application/json',
      'x-review-runs-admin-token': 'admin-value'
    },
    body: '{"reason":"r"}'
  })
  expect(abandon.status).toBe(200)
  expect(upstream).toHaveBeenCalledOnce()
  const request = upstream.mock.lastCall?.[0]
  expect(request?.method).toBe('POST')
  expect(request?.url).toBe('/v1/admin/runs/' + runUuid + '/abandon')
  expect(request?.headers.authorization).toBe('Bearer admin-value')
  expect(await decision).toBe('{"reason":"r"}')
})

test.for(['declared', 'chunked'])(
  'the exact JSON byte limit preserves a %s response and status',
  async (kind, t) => {
    const { get } = await proxy(
      t,
      (_request, response) => {
        response.writeHead(409, kind === 'declared' ? { 'content-length': '4' } : {})
        response.write('"é')
        response.end('"')
      },
      { upstreamJsonMaxBytes: 4 }
    )
    const result = await get()
    expect(result.status).toBe(409)
    expect(await result.text()).toBe('"é"')
  }
)

test.for(['declared', 'chunked'])(
  'over-budget %s responses fail without waiting for EOF',
  async (kind, t) => {
    const budget = 128 * 1024
    const { get } = await proxy(
      t,
      (_request, response) => {
        if (kind === 'declared') {
          response.writeHead(200, { 'content-length': budget + 1 })
          response.flushHeaders()
        } else {
          response.writeHead(200, { 'content-type': 'application/json' })
          response.write(Buffer.alloc(budget, 'x'))
          response.write('!')
        }
      },
      { upstreamJsonMaxBytes: budget, reviewRunsRequestTimeoutMs: 500 }
    )
    await expectFailure(await get(), 502, 'upstream_response_too_large')
  }
)

test('an upstream 204 has no JSON body', async (t) => {
  const { get } = await proxy(t, (_request, response) => {
    response.writeHead(204).end()
  })
  const result = await get()
  expect(result.status).toBe(204)
  expect(await result.text()).toBe('')
})

test('an interrupted response and a stalled upstream report distinct errors', async (t) => {
  const { get } = await proxy(
    t,
    (request, response) => {
      if (request.url === '/v1/runs') {
        response.destroy()
      }
    },
    { reviewRunsRequestTimeoutMs: 150 }
  )
  await expectFailure(await get(), 502, 'review_runs_unavailable')
  await expectFailure(await get('/api/runs/parked'), 504, 'review_runs_timeout')
})

test('the browser receives a fixed JSON type regardless of upstream content type', async (t) => {
  const { get } = await proxy(t, (_request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end('Unexpected content')
  })
  const proxied = await get()
  expect(proxied.status).toBe(200)
  expect(proxied.headers.get('content-type')).toBe('application/json; charset=utf-8')
  expect(proxied.headers.get('x-content-type-options')).toBe('nosniff')
})

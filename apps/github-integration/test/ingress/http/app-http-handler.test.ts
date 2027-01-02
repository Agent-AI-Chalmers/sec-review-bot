import { text } from 'node:stream/consumers'

import { expect, test, vi } from 'vitest'

import {
  createAppHttpHandler,
  type NodeHttpMiddleware,
  type RepositoryReviewDispatchHandler
} from '../../../src/ingress/http/app-http-handler.ts'
import { fakeApp } from '../../github-app-stubs.ts'
import { httpRequest } from '../http-request.ts'

const dispatchPath = '/repository-review-dispatch'
const webhookPath = '/api/github/webhooks'

function ingress() {
  const dispatch = vi.fn<RepositoryReviewDispatchHandler>(async ({ request, response }) => {
    response.end(JSON.stringify({ dispatch: await text(request) }))
  })
  const delivered = vi.fn<(body: string) => void>()
  const webhook = vi.fn<NodeHttpMiddleware>(async (request, response) => {
    const body = await text(request)
    delivered(body)
    response.end(JSON.stringify({ webhook: body }))
  })
  const handler = createAppHttpHandler({
    app: fakeApp().app,
    port: 3000,
    repository_review_dispatch_path: dispatchPath,
    repository_review_dispatch_handler: dispatch,
    webhook_max_body_bytes: 4,
    webhook_middleware: webhook
  })
  return { handler, dispatch, webhook, delivered }
}

test('dispatch routing ignores the query string and applies its own body limit', async () => {
  const { handler, dispatch, webhook } = ingress()
  const response = await httpRequest(handler, { path: dispatchPath + '?scan=full', body: '12345' })
  expect(response.status).toBe(200)
  expect(response.body).toEqual({ dispatch: '12345' })
  expect(dispatch).toHaveBeenCalledOnce()
  expect(webhook).not.toHaveBeenCalled()
})

test.each([
  { transfer: 'fixed length', body: 'é12' },
  { transfer: 'chunked', body: ['é', '12'] as const }
])('a $transfer webhook at the exact byte budget reaches middleware intact', async ({ body }) => {
  const { handler, dispatch, webhook, delivered } = ingress()
  const response = await httpRequest(handler, { path: webhookPath, body })
  expect(response.status).toBe(200)
  expect(response.body).toEqual({ webhook: 'é12' })
  expect(delivered).toHaveBeenCalledExactlyOnceWith('é12')
  expect(webhook).toHaveBeenCalledOnce()
  expect(dispatch).not.toHaveBeenCalled()
})

test.each([
  { transfer: 'fixed length', body: 'é123', starts: 0 },
  { transfer: 'chunked', body: ['é1', '23'] as const, starts: 1 }
])('an oversized $transfer webhook never completes delivery', async ({ body, starts }) => {
  const { handler, webhook, delivered } = ingress()
  const result = await httpRequest(handler, { path: webhookPath, body })
  expect(result.status).toBe(413)
  expect(result.body).toEqual({ error: 'Webhook request body is too large.' })
  // For a streamed body the limit can only be detected once reading has begun.
  expect(webhook).toHaveBeenCalledTimes(starts)
  expect(delivered).not.toHaveBeenCalled()
})

test('a malformed host is rejected before routing', async () => {
  const { handler, dispatch, webhook } = ingress()
  const result = await httpRequest(handler, { path: '/', body: '', headers: { host: 'bad host' } })
  expect(result.status).toBe(400)
  expect(result.headers['content-type']).toBe('application/json; charset=utf-8')
  expect(result.body).toEqual({ error: 'Invalid request URL' })
  expect(dispatch).not.toHaveBeenCalled()
  expect(webhook).not.toHaveBeenCalled()
})

test.each([dispatchPath, webhookPath])(
  'an async failure at %s returns a generic error',
  async (path) => {
    const { handler, dispatch, webhook } = ingress()
    const error = new Error('internal detail')
    dispatch.mockRejectedValue(error)
    webhook.mockRejectedValue(error)
    const response = await httpRequest(handler, { path, body: '{}' })
    expect(response.status).toBe(500)
    expect(response.body).toStrictEqual({ error: 'Internal server error.' })
  }
)

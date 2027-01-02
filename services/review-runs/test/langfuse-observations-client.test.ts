import { ReadableStream } from 'node:stream/web'

import { expect, test, vi } from 'vitest'

import {
  LangfuseObservationsClient,
  LangfuseRateLimitError
} from '../src/statistics/langfuse-observations-client.ts'

const run = {
  runId: 'run-1',
  fromStartTime: '2026-01-01T00:00:00.000Z',
  toStartTime: '2026-01-01T00:10:00.000Z'
}
const review = { id: 'root', traceId: 'trace', metadata: { sec_review_agent: 'issue-analyzer' } }
const call = {
  id: 'first',
  traceId: 'trace',
  metadata: { 'scope.name': 'langfuse-sdk' },
  model: 'model-1',
  usageDetails: { total: 12 }
}
const budget = 16 * 1024 * 1024

function readRun() {
  const client = new LangfuseObservationsClient(
    'https://langfuse.example/prefix///',
    'public',
    'secret',
    1000
  )
  return client.readRun(run)
}

function page(data: unknown[], cursor: unknown = null) {
  return Response.json({ data, meta: { cursor } })
}

function serve(...responses: Response[]) {
  const requests: URL[] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    expect.assert(options?.signal instanceof AbortSignal)
    requests.push(url)
    const response = responses.shift()
    expect.assert(response, 'unexpected extra page request')
    return response
  })
  return requests
}

test('paginates roots and generations by session and keeps the latest version of each id', async () => {
  const other = {
    id: 'second',
    traceId: 'trace',
    metadata: { ...call.metadata, sec_review_agent: 'issue-verifier' }
  }
  const requests = serve(
    page([review, { id: 'ignored', traceId: 'unattributed', metadata: null }], 'roots +/='),
    page(
      [
        { id: 'memory', traceId: 'other', metadata: { sec_review_agent: 'memory-extractor' } },
        { id: 'no-metadata', traceId: 'unknown' }
      ],
      ''
    ),
    page(
      [
        { ...call, usageDetails: { total: 1 } },
        { ...other, model: null, usageDetails: null }
      ],
      'calls'
    ),
    page([
      call,
      { id: 'excluded', traceId: 'other', metadata: { sec_review_agent: 'memory-extractor' } }
    ])
  )
  const result = await readRun()
  expect(requests).toHaveLength(4)
  for (const [, options] of vi.mocked(fetch).mock.calls) {
    expect(new Headers(options?.headers).get('authorization')).toBe('Basic cHVibGljOnNlY3JldA==')
  }
  for (const url of requests) {
    expect(url.pathname).toBe('/prefix/api/public/v2/observations')
  }
  const filters = {
    sessionId: run.runId,
    fromStartTime: run.fromStartTime,
    toStartTime: run.toStartTime,
    limit: '1000'
  }
  const roots = { ...filters, fields: 'basic,metadata', isRootObservation: 'true' }
  const calls = { ...filters, fields: 'basic,time,metadata,model,usage', type: 'GENERATION' }
  expect(requests.map((url) => Object.fromEntries(url.searchParams))).toEqual([
    roots,
    { ...roots, cursor: 'roots +/=' },
    calls,
    { ...calls, cursor: 'calls' }
  ])
  expect(result).toStrictEqual({
    roots: [review],
    generations: [{ ...call, metadata: { ...call.metadata, ...review.metadata } }, other],
    excludedNonReviewRootCount: 3
  })
})

test.each([
  { id: '' },
  { id: undefined },
  { traceId: '' },
  { traceId: undefined },
  { metadata: [] },
  { usageDetails: 1 },
  { model: 42 }
])('malformed observation %o invalidates earlier pages', async (fields) => {
  serve(page([review], 'more'), page([{ ...review, ...fields }]))
  await expect(readRun()).rejects.toThrow(/Langfuse observation/)
})

test('non-object rows invalidate the whole read even after a valid root', async () => {
  serve(page([review, null]))
  await expect(readRun()).rejects.toThrow(/data\[1\]/)
})

test('a provider SDK generation under a review root invalidates the read', async () => {
  serve(page([review]), page([{ ...call, metadata: { 'scope.name': 'com.anthropic.sdk.python' } }]))
  await expect(readRun()).rejects.toThrow(/instrumentation scope/)
})

test('cursor cycles fail before requesting the repeated page', async () => {
  const requests = serve(page([], 'a'), page([], 'b'), page([], 'a'))
  await expect(readRun()).rejects.toThrow(/repeated cursor/)
  expect(requests.map((url) => url.searchParams.get('cursor'))).toEqual([null, 'a', 'b'])
})

test.each([null, { data: [] }, { data: {}, meta: {} }, { data: [], meta: { cursor: 4 } }])(
  'invalid page %o cannot look like an empty result',
  async (body) => {
    serve(Response.json(body))
    await expect(readRun()).rejects.toThrow(/invalid/)
  }
)

test('the exact page byte budget remains readable', async () => {
  const bytes = Buffer.alloc(budget, ' ')
  bytes.write(JSON.stringify({ data: [review], meta: {} }))
  serve(new Response(bytes, { headers: { 'content-length': String(budget) } }), page([]))
  expect((await readRun()).roots).toEqual([review])
})

function unreadBody(cancel: () => void) {
  return new ReadableStream<Uint8Array>(
    {
      cancel,
      pull() {
        throw new Error('unexpected body read')
      }
    },
    { highWaterMark: 0 }
  )
}

test('an excessive declared size is cancelled before reading', async () => {
  const cancel = vi.fn()
  serve(
    new Response(unreadBody(cancel), {
      headers: { 'content-length': String(budget + 1) }
    })
  )
  await expect(readRun()).rejects.toThrow(/larger than the page budget/)
  expect(cancel).toHaveBeenCalledOnce()
})

test.each([
  ['17', 17000],
  ['x17', null],
  ['17x', null],
  ['0', 0],
  ['Thu, 01 Jan 2026 00:00:20 GMT', 10_000],
  ['Thu, 01 Jan 2026 00:00:05 GMT', 0],
  ['invalid', null],
  [null, null]
] as const)(
  'HTTP 429 with Retry-After %s cancels the body and preserves the delay',
  async (header, delay) => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-01-01T00:00:10Z'))
    const cancel = vi.fn()
    serve(
      new Response(unreadBody(cancel), {
        status: 429,
        headers: header === null ? {} : { 'retry-after': header }
      })
    )
    await expect(readRun()).rejects.toSatisfy(
      (e: unknown) => e instanceof LangfuseRateLimitError && e.retryAfterMs === delay
    )
    expect(cancel).toHaveBeenCalledOnce()
  }
)

test('a missing body preserves error status and retry semantics but invalidates a successful page', async () => {
  serve(new Response(null, { status: 429, headers: { 'retry-after': '7' } }))
  await expect(readRun()).rejects.toSatisfy(
    (error: unknown) => error instanceof LangfuseRateLimitError && error.retryAfterMs === 7000
  )
  serve(new Response(null, { status: 503 }))
  await expect(readRun()).rejects.toThrow(/503/)
  serve(new Response(null))
  await expect(readRun()).rejects.toThrow(/body/)
})

test('a broken response stream propagates the original failure', async () => {
  const error = new Error('stream interrupted')
  serve(
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(error)
        }
      })
    )
  )
  await expect(readRun()).rejects.toBe(error)
})

test('a failed later page aborts the read and releases the response', async () => {
  const cancel = vi.fn()
  serve(page([review], 'next'), new Response(unreadBody(cancel), { status: 503 }))
  await expect(readRun()).rejects.toThrow(/503/)
  expect(cancel).toHaveBeenCalledOnce()
})

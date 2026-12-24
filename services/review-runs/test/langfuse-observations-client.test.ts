import { ReadableStream } from 'node:stream/web'

import { expect, test } from 'vitest'

import {
  LangfuseObservationsClient,
  LangfuseRateLimitError
} from '../src/statistics/langfuse-observations-client.js'

test('Langfuse observations are read by session without one request per root', async (t) => {
  const originalFetch = globalThis.fetch
  const requested: URL[] = []
  globalThis.fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    requested.push(url)
    const generations = url.searchParams.get('type') === 'GENERATION'
    return new Response(
      JSON.stringify({
        data: generations
          ? [
              {
                id: 'generation-1',
                traceId: 'trace-review',
                model: 'deepseek-v4-pro',
                metadata: {
                  sec_review_agent: 'issue-analyzer',
                  ls_provider: 'anthropic',
                  'scope.name': 'langfuse-sdk'
                },
                usageDetails: { total: 12 }
              },
              {
                id: 'generation-memory',
                traceId: 'trace-memory',
                metadata: {
                  sec_review_agent: 'memory-extractor',
                  ls_provider: 'anthropic'
                }
              }
            ]
          : [
              {
                id: 'root-review',
                traceId: 'trace-review',
                metadata: { sec_review_agent: 'issue-analyzer' }
              },
              {
                id: 'root-memory',
                traceId: 'trace-memory',
                metadata: { sec_review_agent: 'memory-extractor' }
              }
            ],
        meta: { cursor: null }
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }
  t.onTestFinished(() => {
    globalThis.fetch = originalFetch
  })

  const client = new LangfuseObservationsClient(
    'https://langfuse.example/prefix',
    'public',
    'secret',
    1_000
  )
  const result = await client.readRun({
    runId: 'run-1',
    fromStartTime: '2026-01-01T00:00:00.000Z',
    toStartTime: '2026-01-01T00:10:00.000Z'
  })

  expect(requested).toHaveLength(2)
  for (const url of requested) {
    expect(url.pathname).toBe('/prefix/api/public/v2/observations')
    expect(url.searchParams.get('limit')).toBe('1000')
  }
  expect(
    requested.map((url) => [url.searchParams.get('sessionId'), url.searchParams.get('type')])
  ).toStrictEqual([
    ['run-1', null],
    ['run-1', 'GENERATION']
  ])
  expect(result.roots.map(({ id }) => id)).toStrictEqual(['root-review'])
  expect(result.generations.map(({ id }) => id)).toStrictEqual(['generation-1'])
  expect(result.excludedNonReviewRootCount).toBe(1)
})

test('invalid observations fail the whole read instead of silently undercounting', async (t) => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        data: [{ id: 'root-without-trace', metadata: {} }],
        meta: { cursor: null }
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  t.onTestFinished(() => {
    globalThis.fetch = originalFetch
  })

  const client = new LangfuseObservationsClient(
    'https://langfuse.example',
    'public',
    'secret',
    1_000
  )
  await expect(
    client.readRun({
      runId: 'run-1',
      fromStartTime: '2026-01-01T00:00:00.000Z',
      toStartTime: '2026-01-01T00:10:00.000Z'
    })
  ).rejects.toThrow(/root-without-trace has no traceId/)
})

test('Langfuse observation pages have a bounded response body', async (t) => {
  const originalFetch = globalThis.fetch
  let bodyCancelled = false
  globalThis.fetch = async () =>
    new Response(
      new ReadableStream({
        cancel(): void {
          bodyCancelled = true
        }
      }),
      {
        status: 200,
        headers: { 'content-length': String(16 * 1024 * 1024 + 1) }
      }
    )
  t.onTestFinished(() => {
    globalThis.fetch = originalFetch
  })

  const client = new LangfuseObservationsClient(
    'https://langfuse.example',
    'public',
    'secret',
    1_000
  )
  await expect(
    client.readRun({
      runId: 'run-1',
      fromStartTime: '2026-01-01T00:00:00.000Z',
      toStartTime: '2026-01-01T00:10:00.000Z'
    })
  ).rejects.toThrow(/larger than the page budget/)
  expect(bodyCancelled).toBe(true)
})

test('provider SDK generations fail reconciliation instead of being silently excluded', async (t) => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input) => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    const generations = url.searchParams.get('type') === 'GENERATION'
    return new Response(
      JSON.stringify({
        data: generations
          ? [
              {
                id: 'generation-provider-sdk',
                traceId: 'trace-review',
                metadata: {
                  sec_review_agent: 'issue-analyzer',
                  'scope.name': 'com.anthropic.sdk.python'
                }
              }
            ]
          : [
              {
                id: 'root-review',
                traceId: 'trace-review',
                metadata: { sec_review_agent: 'issue-analyzer' }
              }
            ],
        meta: { cursor: null }
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    )
  }
  t.onTestFinished(() => {
    globalThis.fetch = originalFetch
  })

  const client = new LangfuseObservationsClient(
    'https://langfuse.example',
    'public',
    'secret',
    1_000
  )
  await expect(
    client.readRun({
      runId: 'run-1',
      fromStartTime: '2026-01-01T00:00:00.000Z',
      toStartTime: '2026-01-01T00:10:00.000Z'
    })
  ).rejects.toThrow(/generation-provider-sdk has unexpected instrumentation scope/)
})

test('rate limits preserve Retry-After for the coordinator', async (t) => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () =>
    new Response(null, { status: 429, headers: { 'retry-after': '7' } })
  t.onTestFinished(() => {
    globalThis.fetch = originalFetch
  })

  const client = new LangfuseObservationsClient(
    'https://langfuse.example',
    'public',
    'secret',
    1_000
  )
  await expect(
    client.readRun({
      runId: 'run-1',
      fromStartTime: '2026-01-01T00:00:00.000Z',
      toStartTime: '2026-01-01T00:10:00.000Z'
    })
  ).rejects.toSatisfy(
    (error: unknown) => error instanceof LangfuseRateLimitError && error.retryAfterMs === 7_000
  )
})

test('a Langfuse pagination cycle fails the read before fetching the same page twice', async (t) => {
  const originalFetch = globalThis.fetch
  t.onTestFinished(() => {
    globalThis.fetch = originalFetch
  })
  const cursors = ['a', 'b', 'a']
  globalThis.fetch = async () =>
    Response.json({ data: [], meta: { cursor: cursors.shift() ?? null } })
  const client = new LangfuseObservationsClient(
    'https://langfuse.example',
    'public',
    'secret',
    1000
  )
  await expect(
    client.readRun({
      runId: 'run-1',
      fromStartTime: '2026-01-01T00:00:00.000Z',
      toStartTime: '2026-01-01T00:10:00.000Z'
    })
  ).rejects.toThrow(/repeated cursor/)
})

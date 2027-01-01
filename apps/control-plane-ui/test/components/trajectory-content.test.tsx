import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import React from 'react'
import { afterEach, expect, test, vi } from 'vitest'

import { TrajectoryContent } from '../../browser/features/trajectory/TrajectoryContent.tsx'
import { renderComponent } from './render.tsx'

function trajectoryResponse(content: string): Response {
  return Response.json({
    events: [
      {
        seq: 1,
        event: 'message',
        message: { id: 'fixture-1', role: 'assistant', content }
      }
    ]
  })
}

afterEach(() => vi.unstubAllGlobals())

test('an interrupted request reports a load failure for the active timeline', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new DOMException('interrupted', 'AbortError')))
  renderComponent(<TrajectoryContent contentHref="/current/trajectory" />)
  expect(await screen.findByRole('alert')).toBeVisible()
})

test('retrying an unavailable trajectory keeps the same address and recovers in place', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(trajectoryResponse('Available now'))
  vi.stubGlobal('fetch', fetch)
  renderComponent(<TrajectoryContent contentHref="/current/trajectory" />)
  await screen.findByRole('alert')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(await screen.findByText('Available now')).toBeVisible()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    '/api/current/trajectory',
    '/api/current/trajectory'
  ])
})

for (const staleOutcome of ['success', 'failure'] as const) {
  test(`changing the content address ignores a stale ${staleOutcome} even when fetch ignores abort`, async () => {
    // Cancellation alone is insufficient: a response can finish after navigation. The
    // remote content owner must keep old data and old failures out of the new timeline.
    const first = Promise.withResolvers<Response>()
    const second = Promise.withResolvers<Response>()
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
    vi.stubGlobal('fetch', fetch)
    const { rerender } = renderComponent(<TrajectoryContent contentHref="/first/trajectory" />)
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
    const firstSignal = fetch.mock.calls[0]?.[1]?.signal
    rerender(<TrajectoryContent contentHref="/second/trajectory" />)
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    expect(firstSignal?.aborted).toBe(true)

    await act(async () => {
      second.resolve(trajectoryResponse('Current trajectory'))
    })
    expect(await screen.findByText('Current trajectory')).toBeVisible()
    await act(async () => {
      first.resolve(
        staleOutcome === 'success'
          ? trajectoryResponse('Stale trajectory')
          : new Response(null, { status: 503 })
      )
    })
    expect(screen.getByText('Current trajectory')).toBeVisible()
    expect(screen.queryByText('Stale trajectory')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/first/trajectory',
      '/api/second/trajectory'
    ])
  })
}

test('a failed trajectory load can recover when the content address changes', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(trajectoryResponse('Recovered trajectory'))
  )
  const { rerender } = renderComponent(<TrajectoryContent contentHref="/unavailable/trajectory" />)
  expect(await screen.findByRole('alert')).toBeVisible()

  rerender(<TrajectoryContent contentHref="/available/trajectory" />)
  expect(await screen.findByText('Recovered trajectory')).toBeVisible()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

test('closing a trajectory cancels its pending content request', async () => {
  const pending = Promise.withResolvers<Response>()
  const fetch = vi.fn<typeof globalThis.fetch>().mockReturnValue(pending.promise)
  vi.stubGlobal('fetch', fetch)
  const { unmount } = renderComponent(<TrajectoryContent contentHref="/pending/trajectory" />)
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1))
  const signal = fetch.mock.calls[0]?.[1]?.signal
  expect(signal?.aborted).toBe(false)
  unmount()
  expect(signal?.aborted).toBe(true)
})

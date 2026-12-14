import { act, renderHook, screen, waitFor } from '@testing-library/react'
import React from 'react'
import { MemoryRouter } from 'react-router-dom'
import { expect, test, vi } from 'vitest'
import { page } from 'vitest/browser'

import { Runs } from '../../browser/features/runs/overview/Runs.js'
import { RunsTable } from '../../browser/features/runs/overview/RunsTable.js'
import { useRunsData } from '../../browser/features/runs/overview/useRunsData.js'
import { useNow } from '../../browser/shared/useNow.js'
import { createRunFixtures } from '../../mock-api/runs/generate.js'
import { renderComponent } from './render.js'

test('a clock refreshes immediately on resume without a second tick on mount', () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  try {
    const start = Date.now()
    const { result, rerender, unmount } = renderHook(
      (paused: boolean) => {
        const now = useNow(paused ? null : 10_000)
        // A table can take time to mount before the interval effect runs.
        React.useLayoutEffect(() => {
          vi.setSystemTime(start + 50)
        }, [])
        return now
      },
      { initialProps: false }
    )
    expect(result.current).toBe(start)
    rerender(true)
    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(result.current).toBe(start)
    rerender(false)
    expect(result.current).toBe(Date.now())
    unmount()
  } finally {
    vi.useRealTimers()
  }
})

test('last activity ages while the displayed rows stay unchanged', () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  try {
    const now = Date.parse('2026-11-12T12:00:00Z')
    vi.setSystemTime(now)
    const run = createRunFixtures(now).runs[0]
    const row = {
      ...run,
      source_platform: 'github' as const,
      execution: { ...run.execution, updated_at: new Date(now).toISOString() }
    }
    const { unmount } = renderComponent(
      <MemoryRouter>
        <RunsTable runs={[row]} listSearch="" />
      </MemoryRouter>
    )
    expect(screen.getByText('0s ago')).toBeVisible()
    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(screen.getByText('1m ago')).toBeVisible()
    unmount()
  } finally {
    vi.useRealTimers()
  }
})

test.each([null, 'second'])(
  'empty pages allow navigation until the next cursor is %s',
  async (end) => {
    vi.stubGlobal('fetch', async (path: string) =>
      Response.json(
        path === '/api/runs/parked'
          ? { blocks: [] }
          : { runs: [], next_cursor: path.includes('cursor=second') ? end : 'second' }
      )
    )
    renderComponent(
      <MemoryRouter>
        <Runs />
      </MemoryRouter>
    )
    const next = page.getByRole('button', { name: 'Next page' })
    const previous = page.getByRole('button', { name: 'Previous page' })
    await expect.element(previous).toBeDisabled()
    await next.click()
    await expect.element(next).toBeDisabled()
    await previous.click()
    await expect.element(previous).toBeDisabled()
    await expect.element(next).toBeEnabled()
  }
)

test('refreshing a rolling range advances the window once and keeps the table visible', async () => {
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T12:00:00Z'))
  const rows = createRunFixtures(Date.now()).runs.slice(0, 1)
  const pending = Promise.withResolvers<Response>()
  const requests: URLSearchParams[] = []
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/api/runs/parked') {
      return Response.json({ blocks: [] })
    }
    requests.push(new URL(path, window.location.origin).searchParams)
    return requests.length === 1
      ? Response.json({ runs: rows, next_cursor: null })
      : pending.promise
  })
  renderComponent(
    <MemoryRouter initialEntries={['/runs?range=1h']}>
      <Runs />
    </MemoryRouter>
  )
  const table = await screen.findByRole('table')
  now.mockReturnValue(Date.parse('2026-12-01T12:01:00Z'))
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'))
  })
  expect(table).toBeVisible()
  expect(requests.map((query) => query.get('from'))).toEqual([
    '2026-12-01T11:00:00.000Z',
    '2026-12-01T11:01:00.000Z'
  ])
  expect(requests.some((query) => query.has('range'))).toBe(false)
  await act(async () => pending.resolve(Response.json({ runs: [], next_cursor: null })))
  await waitFor(() => expect(table).not.toBeInTheDocument())
  expect(requests).toHaveLength(2)
})

test('a failed list can retry while parked runs are still loading', async () => {
  const pending = Promise.withResolvers<Response>()
  const parked = vi.fn(() => pending.promise)
  const list = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ runs: [], next_cursor: null }))
  vi.stubGlobal('fetch', async (path: string) => (path === '/api/runs/parked' ? parked() : list()))
  renderComponent(
    <MemoryRouter>
      <Runs />
    </MemoryRouter>
  )

  expect(await screen.findByRole('button', { name: 'Retry' })).toBeEnabled()
  await page.getByRole('button', { name: 'Retry' }).click()
  expect(await screen.findByText('No runs yet')).toBeVisible()
  await act(async () => pending.resolve(Response.json({ blocks: [] })))
  expect(parked).toHaveBeenCalledTimes(1)
})

test('changing pages reuses parked runs and manual refresh updates both reads', async () => {
  const parked = vi.fn(() => Response.json({ blocks: [] }))
  const list = vi.fn(() => Response.json({ runs: [], next_cursor: null }))
  vi.stubGlobal('fetch', async (path: string) => (path === '/api/runs/parked' ? parked() : list()))
  const { result, rerender } = renderHook((query: string) => useRunsData(query), {
    initialProps: 'limit=20'
  })
  await waitFor(() => expect(result.current.data).toBeDefined())
  rerender('limit=20&cursor=second')
  await waitFor(() => expect(result.current.data).toBeDefined())
  expect(parked).toHaveBeenCalledTimes(1)
  expect(list).toHaveBeenCalledTimes(2)
  await act(() => result.current.refresh())
  expect(parked).toHaveBeenCalledTimes(2)
  expect(list).toHaveBeenCalledTimes(3)
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await waitFor(() => expect(parked).toHaveBeenCalledTimes(3))
  expect(list).toHaveBeenCalledTimes(4)
})

test('a page change supersedes a slow poll and its queued refresh', async () => {
  const poll = Promise.withResolvers<Response>()
  const next = Promise.withResolvers<Response>()
  const list = vi
    .fn<typeof window.fetch>()
    .mockResolvedValueOnce(Response.json({ runs: [], next_cursor: 'second' }))
    .mockReturnValueOnce(poll.promise)
    .mockReturnValueOnce(next.promise)
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) =>
    path === '/api/runs/parked' ? Response.json({ blocks: [] }) : list(path, init)
  )
  const { result, rerender } = renderHook((query: string) => useRunsData(query), {
    initialProps: 'limit=20'
  })
  await waitFor(() => expect(result.current.data?.next_cursor).toBe('second'))
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'))
    document.dispatchEvent(new Event('visibilitychange'))
  })
  rerender('limit=20&cursor=second')
  expect(result.current.data).toBeUndefined()
  expect(list.mock.calls[2]?.[0]).toBe('/api/runs?limit=20&cursor=second')
  expect(list.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)

  // Even a transport that ignores cancellation cannot finish the new page's refresh.
  await act(async () => poll.resolve(new Response(null, { status: 503 })))
  expect(result.current.refreshing).toBe(true)
  expect(result.current.error).toBeUndefined()
  await act(async () => next.resolve(Response.json({ runs: [], next_cursor: null })))
  await waitFor(() => expect(result.current.refreshing).toBe(false))
  expect(result.current.data?.next_cursor).toBeNull()
  expect(list).toHaveBeenCalledTimes(3)
})

test('a refresh failure stays visible until the next successful response', async () => {
  const retry = Promise.withResolvers<Response>()
  const list = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(Response.json({ runs: [], next_cursor: null }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockReturnValueOnce(retry.promise)
  vi.stubGlobal('fetch', async (path: string) =>
    path === '/api/runs/parked' ? Response.json({ blocks: [] }) : list()
  )
  renderComponent(
    <MemoryRouter>
      <Runs />
    </MemoryRouter>
  )
  await screen.findByText('No runs yet')
  const refresh = () =>
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'))
    })
  refresh()
  expect(await screen.findByRole('alert')).toBeVisible()
  refresh()
  expect(list).toHaveBeenCalledTimes(3)
  expect(screen.getByRole('alert')).toBeVisible()
  await act(async () => retry.resolve(Response.json({ runs: [], next_cursor: null })))
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
})

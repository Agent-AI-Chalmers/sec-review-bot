import { act, renderHook, screen, waitFor } from '@testing-library/react'
import React from 'react'
import { MemoryRouter } from 'react-router-dom'
import { expect, test, vi } from 'vitest'
import { page } from 'vitest/browser'

import { Runs } from '../../browser/features/runs/overview/Runs.tsx'
import { RunsTable } from '../../browser/features/runs/overview/RunsTable.tsx'
import { useRunsData } from '../../browser/features/runs/overview/useRunsData.ts'
import { ConsoleQueries } from '../../browser/shared/queries.tsx'
import { useNow } from '../../browser/shared/useNow.ts'
import { createRunFixtures } from '../../mock-api/runs/generate.ts'
import { renderComponent } from './render.tsx'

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
    expect.assert(run)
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

test('an empty shared page can return to the first page with its filters and limit', async () => {
  const requests: URLSearchParams[] = []
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/api/runs/parked') {
      return Response.json({ blocks: [] })
    }
    requests.push(new URL(path, window.location.origin).searchParams)
    return Response.json({ runs: [], next_cursor: null })
  })
  renderComponent(
    <MemoryRouter initialEntries={['/runs?cursor=unknown&limit=50&workflow=issue-review']}>
      <Runs />
    </MemoryRouter>
  )
  await page.getByRole('button', { name: 'First page' }).click()
  await waitFor(() => expect(requests).toHaveLength(2))
  expect(Object.fromEntries(requests[1] ?? [])).toEqual({ limit: '50', workflow: 'issue-review' })
})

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
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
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
    wrapper: ConsoleQueries,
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
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
  })
  await waitFor(() => expect(parked).toHaveBeenCalledTimes(3))
  expect(list).toHaveBeenCalledTimes(4)
})

test('duplicate focus events share a poll and changing pages cancels it', async () => {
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
    wrapper: ConsoleQueries,
    initialProps: 'limit=20'
  })
  await waitFor(() => expect(result.current.data?.next_cursor).toBe('second'))
  act(() => {
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
  })
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
  rerender('limit=20&cursor=second')
  expect(result.current.data).toBeUndefined()
  expect(list.mock.calls[2]?.[0]).toBe('/api/runs?limit=20&cursor=second')
  expect(list.mock.calls[1]?.[1]?.signal?.aborted).toBe(true)

  // Even a transport that ignores cancellation cannot finish the new page's refresh.
  await act(async () => poll.resolve(new Response(null, { status: 503 })))
  expect(result.current.refreshing).toBe(true)
  expect(result.current.error).toBeNull()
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
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
    })
  refresh()
  expect(await screen.findByRole('alert')).toBeVisible()
  refresh()
  await waitFor(() => expect(list).toHaveBeenCalledTimes(3))
  expect(screen.getByRole('alert')).toBeVisible()
  await act(async () => retry.resolve(Response.json({ runs: [], next_cursor: null })))
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
})

test('retrying an initial failure returns to loading without stale rows', async () => {
  const pending = Promise.withResolvers<Response>()
  const list = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockReturnValueOnce(pending.promise)
  vi.stubGlobal('fetch', async (path: string) =>
    path === '/api/runs/parked' ? Response.json({ blocks: [] }) : list()
  )
  const { result } = renderHook(() => useRunsData('limit=20'), { wrapper: ConsoleQueries })
  await waitFor(() => expect(result.current.error).toBeInstanceOf(Error))
  act(() => {
    void result.current.retry()
  })
  await waitFor(() => expect(result.current.listRefreshing).toBe(true))
  expect(result.current.data).toBeUndefined()
  pending.resolve(Response.json({ runs: [], next_cursor: null }))
  await waitFor(() => expect(result.current.data).toBeDefined())
  expect(result.current.error).toBeNull()
})

test('leaving Runs cancels both reads and a new visit starts without previous rows', async () => {
  const signals: AbortSignal[] = []
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    signals.push(init.signal!)
    if (signals.length <= 2) {
      return Response.json(
        path === '/api/runs/parked'
          ? { blocks: [{ run_id: 'parked-1' }] }
          : { runs: [], next_cursor: 'more' }
      )
    }
    return new Promise<Response>(() => {})
  })
  const first = renderHook(() => useRunsData('limit=20'), { wrapper: ConsoleQueries })
  await waitFor(() => expect(first.result.current.data?.next_cursor).toBe('more'))
  await waitFor(() => expect(first.result.current.blocked).toHaveLength(1))
  act(() => {
    void first.result.current.refresh()
  })
  first.unmount()
  expect(signals.slice(2).map((signal) => signal.aborted)).toEqual([true, true])
  const second = renderHook(() => useRunsData('limit=20'), { wrapper: ConsoleQueries })
  expect(second.result.current.data).toBeUndefined()
  expect(second.result.current.blocked).toEqual([])
})

test('an immediate return can only reuse rows for the same query and revalidates them', async () => {
  const list = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(Response.json({ runs: [], next_cursor: 'second' }))
    .mockReturnValue(new Promise<Response>(() => {}))
  vi.stubGlobal('fetch', async (path: string) =>
    path === '/api/runs/parked' ? Response.json({ blocks: [] }) : list()
  )
  const { result, rerender } = renderHook((query: string) => useRunsData(query), {
    wrapper: ConsoleQueries,
    initialProps: 'limit=20'
  })
  await waitFor(() => expect(result.current.data?.next_cursor).toBe('second'))
  rerender('limit=20&cursor=second')
  expect(result.current.data).toBeUndefined()
  rerender('limit=20')
  expect(result.current.data?.next_cursor).toBe('second')
  expect(result.current.listRefreshing).toBe(true)
  expect(list).toHaveBeenCalledTimes(3)
})

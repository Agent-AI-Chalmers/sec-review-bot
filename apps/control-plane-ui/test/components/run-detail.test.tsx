import { act, renderHook, screen, waitFor } from '@testing-library/react'
import React from 'react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { expect, test, vi } from 'vitest'

import { Detail } from '../../browser/features/runs/detail/Detail.tsx'
import { useRunDetail } from '../../browser/features/runs/detail/useRunDetail.ts'
import { ConsoleQueries } from '../../browser/shared/queries.tsx'
import { createRunFixtures } from '../../mock-api/runs/generate.ts'
import { renderComponent } from './render.tsx'

test('run detail updates elapsed time until the run finishes and then stops polling', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  try {
    const now = Date.parse('2026-11-12T12:00:00Z')
    vi.setSystemTime(now)
    const { runs } = createRunFixtures(now)
    const active = runs.find((item) => item.execution.status === 'running')!
    const finished = runs.find(
      (item) =>
        item.publication.status === 'published' &&
        item.notices.length === 0 &&
        item.execution_statistics?.reconciliation_status === 'settled'
    )!
    let run = {
      ...active,
      execution: { ...active.execution, updated_at: new Date(now).toISOString() }
    }
    const fetch = vi.fn(async (path: string) =>
      Response.json(path === '/api/runs/example' ? { run } : { publication_steps: [], events: [] })
    )
    vi.stubGlobal('fetch', fetch)
    const { unmount } = renderComponent(
      <MemoryRouter initialEntries={['/runs/example']}>
        <Routes>
          <Route path="/runs/:runId" element={<Detail />} />
        </Routes>
      </MemoryRouter>
    )
    expect(await screen.findByText('observed: 0s')).toBeVisible()
    act(() => {
      vi.advanceTimersByTime(10_000)
    })
    expect(screen.getByText('observed: 10s')).toBeVisible()

    run = { ...finished, run_id: active.run_id }
    act(() => {
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
    })
    expect(await screen.findByText('Published')).toBeVisible()
    fetch.mockClear()
    act(() => {
      vi.advanceTimersByTime(30_000)
    })
    expect(fetch).not.toHaveBeenCalled()
    unmount()
  } finally {
    vi.useRealTimers()
  }
})

test('a slow poll cannot overwrite the refresh after an operator decision', async () => {
  const poll = Promise.withResolvers<Response>()
  const snapshot = (status: string) =>
    Response.json({
      run: {
        notices: [],
        preparation: { status: 'submitted' },
        execution: { status },
        publication: { status: 'pending' }
      }
    })
  const getRun = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(snapshot('disconnected'))
    .mockReturnValueOnce(poll.promise)
    .mockResolvedValueOnce(snapshot('queued'))
  vi.stubGlobal('fetch', async (path: string) =>
    path === '/api/runs/example' ? getRun() : Response.json({ publication_steps: [], events: [] })
  )
  const { result } = renderHook(() => useRunDetail('example'), { wrapper: ConsoleQueries })
  await waitFor(() => expect(result.current.run?.execution.status).toBe('disconnected'))
  act(() => {
    document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
  })
  await waitFor(() => expect(getRun).toHaveBeenCalledTimes(2))
  await act(async () => {
    const afterDecision = result.current.load()
    expect(getRun).toHaveBeenCalledTimes(3)
    await afterDecision
    poll.resolve(snapshot('disconnected'))
  })
  await waitFor(() => expect(result.current.run?.execution.status).toBe('queued'))
})

test('navigating to another run does not wait for the previous detail requests', async () => {
  const old = Promise.withResolvers<Response>()
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/api/runs/old') {
      return old.promise
    }
    if (path === '/api/runs/new') {
      return Response.json({
        run: {
          run_id: 'new',
          notices: [],
          preparation: { status: 'submitted' },
          publication: { status: 'pending' },
          execution: { status: 'queued' }
        }
      })
    }
    return Response.json({ publication_steps: [], events: [] })
  })
  const { result, rerender } = renderHook((id: string) => useRunDetail(id), {
    wrapper: ConsoleQueries,
    initialProps: 'old'
  })
  rerender('new')
  await waitFor(() => expect(result.current.run?.run_id).toBe('new'))
  await act(async () => {
    old.resolve(
      Response.json({
        run: {
          run_id: 'old',
          notices: [],
          preparation: { status: 'submitted' },
          publication: { status: 'pending' },
          execution: { status: 'running' }
        }
      })
    )
  })
  expect(result.current.run?.run_id).toBe('new')
})

test.each(['poll', 'focus', 'reconnect'])(
  'a published run discovers statistics on %s and stops polling after settlement',
  async (trigger) => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    try {
      const finished_at = new Date(Date.now() - (trigger === 'poll' ? 0 : 120_000)).toISOString()
      const getRun = vi.fn<() => Promise<Response>>()
      for (const status of [null, 'pending', 'reconciling', 'settled']) {
        getRun.mockResolvedValueOnce(
          Response.json({
            run: {
              notices: [],
              preparation: { status: 'submitted' },
              execution: { status: 'succeeded', started_at: finished_at, finished_at },
              publication: { status: 'published' },
              execution_statistics: status ? { reconciliation_status: status } : null
            }
          })
        )
      }
      const related = vi.fn(() => Response.json({ publication_steps: [], events: [] }))
      vi.stubGlobal('fetch', async (path: string) =>
        path === '/api/runs/example' ? getRun() : related()
      )
      const { result } = renderHook(() => useRunDetail('example'), { wrapper: ConsoleQueries })
      await vi.waitFor(() => expect(result.current.run?.publication.status).toBe('published'))
      // Admission can lag beyond the discovery window. A tab visit or reconnect
      // can still discover the snapshot without continuously polling older runs.
      if (trigger !== 'poll') {
        act(() => {
          vi.advanceTimersByTime(30_000)
        })
        expect(getRun).toHaveBeenCalledTimes(1)
      }
      act(() => {
        if (trigger === 'focus') {
          document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
        } else if (trigger === 'reconnect') {
          window.dispatchEvent(new Event('offline'))
          window.dispatchEvent(new Event('online'))
        } else {
          vi.advanceTimersByTime(15_000)
        }
      })
      await vi.waitFor(() =>
        expect(result.current.run?.execution_statistics?.reconciliation_status).toBe('pending')
      )
      for (const status of ['reconciling', 'settled']) {
        act(() => {
          vi.advanceTimersByTime(15_000)
        })
        await vi.waitFor(() =>
          expect(result.current.run?.execution_statistics?.reconciliation_status).toBe(status)
        )
      }
      act(() => {
        vi.advanceTimersByTime(30_000)
      })
      expect(getRun).toHaveBeenCalledTimes(4)
      expect(related).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  }
)

test('a skipped execution keeps refreshing its notice until delivery', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  try {
    const run = createRunFixtures(Date.now()).runs.find(
      (item) => item.execution.status === 'skipped' && item.notices[0]?.status === 'pending'
    )!
    const notice = run.notices[0]!
    const getRun = vi.fn(() => Response.json({ run }))
    const related = vi.fn(() => Response.json({ publication_steps: [], events: [] }))
    vi.stubGlobal('fetch', async (path: string) =>
      path === '/api/runs/example' ? getRun() : related()
    )
    const { result } = renderHook(() => useRunDetail('example'), { wrapper: ConsoleQueries })
    await vi.waitFor(() => expect(result.current.run?.notices[0]?.status).toBe('pending'))

    // A connector may be unavailable for a long time. Only notice delivery is still changing.
    act(() => {
      vi.advanceTimersByTime(15_000)
    })
    expect(getRun).toHaveBeenCalledTimes(1)
    notice.status = 'delivering'
    act(() => {
      vi.advanceTimersByTime(15_000)
    })
    await vi.waitFor(() => expect(result.current.run?.notices[0]?.status).toBe('delivering'))

    notice.status = 'delivered'
    notice.comment_url = 'https://github.com/example/example/issues/1#issuecomment-1'
    act(() => {
      document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))
    })
    await vi.waitFor(() => expect(result.current.run?.notices[0]).toEqual(notice))
    getRun.mockClear()
    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(getRun).not.toHaveBeenCalled()
    expect(related).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

test('the final detail includes steps and events committed with publication', async () => {
  let published = false
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/api/runs/example') {
      // Publication commits while the detail request is in flight.
      await Promise.resolve()
      published = true
      return Response.json({
        run: {
          notices: [],
          preparation: { status: 'submitted' },
          execution: { status: 'succeeded' },
          publication: { status: 'published' },
          execution_statistics: { reconciliation_status: 'settled' }
        }
      })
    }
    return Response.json({
      publication_steps: [{ status: published ? 'succeeded' : 'pending' }],
      events: published ? [{ to_status: 'published' }] : []
    })
  })
  const { result } = renderHook(() => useRunDetail('example'), { wrapper: ConsoleQueries })
  await waitFor(() => expect(result.current.run?.publication.status).toBe('published'))
  expect(result.current.events).toEqual([{ to_status: 'published' }])
  expect(result.current.steps).toEqual([{ status: 'succeeded' }])
})

test('abandon refreshes preparation events even when execution already failed', async () => {
  const events = [{ axis: 'preparation', to_status: 'disconnected' }]
  vi.stubGlobal('fetch', async (path: string) => {
    if (path === '/api/runs/example') {
      return Response.json({
        run: {
          notices: [],
          preparation: { status: events.at(-1)?.to_status },
          execution: { status: 'failed' },
          publication: { status: 'skipped' }
        }
      })
    }
    return Response.json({ publication_steps: [], events })
  })
  const { result } = renderHook(() => useRunDetail('example'), { wrapper: ConsoleQueries })
  await waitFor(() => expect(result.current.events).toEqual(events))
  events.push({ axis: 'preparation', to_status: 'failed' })
  await act(() => result.current.load())
  await waitFor(() => expect(result.current.run?.preparation.status).toBe('failed'))
  expect(result.current.events).toEqual(events)
})

test('waiting time advances after execution failure without polling a settled outcome', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  try {
    const now = Date.now()
    const base = createRunFixtures(now).runs[0]!
    const run = {
      ...base,
      notices: [],
      preparation: {
        ...base.preparation,
        status: 'disconnected',
        updated_at: new Date(now).toISOString()
      },
      execution: {
        ...base.execution,
        status: 'failed',
        finished_at: new Date(now - 120_000).toISOString()
      },
      publication: { ...base.publication, status: 'skipped' },
      execution_statistics: null
    }
    const fetch = vi.fn(async (path: string) =>
      Response.json(path === '/api/runs/example' ? { run } : { publication_steps: [], events: [] })
    )
    vi.stubGlobal('fetch', fetch)
    renderComponent(
      <MemoryRouter initialEntries={['/runs/example']}>
        <Routes>
          <Route path="/runs/:runId" element={<Detail />} />
        </Routes>
      </MemoryRouter>
    )
    expect(await screen.findByText('Waiting 0s')).toBeVisible()
    fetch.mockClear()
    act(() => {
      vi.advanceTimersByTime(60_000)
    })
    expect(screen.getByText('Waiting 1m')).toBeVisible()
    expect(fetch).not.toHaveBeenCalled()
  } finally {
    vi.useRealTimers()
  }
})

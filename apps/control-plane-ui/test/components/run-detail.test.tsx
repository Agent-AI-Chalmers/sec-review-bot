import { act, renderHook, screen, waitFor } from '@testing-library/react'
import React from 'react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { expect, test, vi } from 'vitest'

import { Detail } from '../../browser/features/runs/detail/Detail.js'
import { useRunDetail } from '../../browser/features/runs/detail/useRunDetail.js'
import { ConsoleQueries } from '../../browser/shared/queries.js'
import { createRunFixtures } from '../../mock-api/runs/generate.js'
import { renderComponent } from './render.js'

test('run detail updates elapsed time until the run finishes and then stops all intervals', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
  try {
    const now = Date.parse('2026-11-12T12:00:00Z')
    vi.setSystemTime(now)
    const { runs } = createRunFixtures(now)
    const active = runs.find((item) => item.execution.status === 'running')!
    const finished = runs.find((item) => item.publication.status === 'published')!
    let run = {
      ...active,
      execution: { ...active.execution, updated_at: new Date(now).toISOString() }
    }
    vi.stubGlobal('fetch', async (path: string) =>
      Response.json(path === '/api/runs/example' ? { run } : { publication_steps: [], events: [] })
    )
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
    expect(vi.getTimerCount()).toBe(0)
    unmount()
  } finally {
    vi.useRealTimers()
  }
})

test('a slow poll cannot overwrite the refresh after an operator decision', async () => {
  const poll = Promise.withResolvers<Response>()
  const getRun = vi
    .fn<() => Promise<Response>>()
    .mockResolvedValueOnce(Response.json({ run: { execution: { status: 'disconnected' } } }))
    .mockReturnValueOnce(poll.promise)
    .mockResolvedValueOnce(Response.json({ run: { execution: { status: 'queued' } } }))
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
    poll.resolve(Response.json({ run: { execution: { status: 'disconnected' } } }))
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
      return Response.json({ run: { run_id: 'new', execution: { status: 'queued' } } })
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
    old.resolve(Response.json({ run: { run_id: 'old', execution: { status: 'running' } } }))
  })
  expect(result.current.run?.run_id).toBe('new')
})

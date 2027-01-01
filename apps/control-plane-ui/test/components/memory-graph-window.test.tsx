import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'

import { useMemoryResources } from '../../browser/features/memory/useMemoryResources.ts'
import { api } from '../../browser/shared/api-client.ts'
import { ConsoleQueries } from '../../browser/shared/queries.tsx'

vi.mock('../../browser/shared/api-client.ts', () => ({ api: vi.fn() }))
afterEach(() => vi.clearAllMocks())

test.each([
  [100, 200, 126],
  [190, 200, 201],
  [5, 200, 51],
  [5, 12, 13]
])('centers version %i within history ending at %i', async (target, newest, before) => {
  vi.mocked(api).mockImplementation(async (url) =>
    url === '/memory/versions?limit=1'
      ? { versions: [{ version: newest }], next_before_version: null }
      : { versions: [], next_before_version: null }
  )
  const { result } = renderHook(() => useMemoryResources(), { wrapper: ConsoleQueries })
  await waitFor(() => expect(result.current.refreshing).toBe(false))
  await act(async () => {
    await result.current.showGraph(target)
  })
  expect(api).toHaveBeenCalledWith(
    `/memory/versions?limit=50&before_version=${before}`,
    expect.anything()
  )
  vi.mocked(api).mockClear()
  await act(async () => {
    await result.current.graphVersions.refetch()
  })
  expect(api).toHaveBeenCalledWith(
    `/memory/versions?limit=50&before_version=${before}`,
    expect.anything()
  )
  await act(async () => {
    await result.current.showGraph()
  })
  expect(result.current.graphTarget).toBeUndefined()
  expect(api).toHaveBeenLastCalledWith('/memory/versions?limit=50', expect.anything())
})

test('a failed return to latest keeps the displayed historical graph navigable', async () => {
  vi.mocked(api).mockImplementation(async () => ({
    versions: [{ version: 10 }],
    next_before_version: null
  }))
  const { result } = renderHook(() => useMemoryResources(), { wrapper: ConsoleQueries })
  await waitFor(() => expect(result.current.refreshing).toBe(false))
  await act(() => result.current.showGraph(10))
  vi.mocked(api).mockRejectedValueOnce(new Error('offline'))
  await act(() => result.current.showGraph())
  expect(result.current.graphVersions.error).toBeInstanceOf(Error)
  expect(result.current.graphTarget).toBe(10)
  await act(() => result.current.graphVersions.refetch())
  expect(result.current.graphTarget).toBeUndefined()
})

test('a failed range change restores the visible range for retries and refreshes', async () => {
  vi.mocked(api).mockResolvedValue({ trend_granularity: 'day' })
  const { result } = renderHook(() => useMemoryResources(), { wrapper: ConsoleQueries })
  await waitFor(() => expect(result.current.refreshing).toBe(false))
  await act(() => result.current.changeOverviewRange('90d'))
  vi.mocked(api).mockRejectedValueOnce(new Error('offline'))
  await act(() => result.current.changeOverviewRange('all'))
  expect(result.current.overview.error).toBeInstanceOf(Error)
  expect(result.current.overviewRange).toBe('90d')

  await act(() => result.current.overview.refetch())
  expect(api).toHaveBeenLastCalledWith('/memory/overview?range=90d', expect.anything())
  expect(result.current.overview.error).toBeNull()
  vi.mocked(api).mockClear()
  await act(() => result.current.refresh())
  expect(api).toHaveBeenCalledWith('/memory/overview?range=90d', expect.anything())
})

test('a late failure cannot undo a newer range change', async () => {
  vi.mocked(api).mockResolvedValue({ trend_granularity: 'day' })
  const { result } = renderHook(() => useMemoryResources(), { wrapper: ConsoleQueries })
  await waitFor(() => expect(result.current.refreshing).toBe(false))
  const stale = Promise.withResolvers<never>()
  vi.mocked(api).mockReturnValueOnce(stale.promise)
  let first!: Promise<void>
  act(() => {
    first = result.current.changeOverviewRange('90d')
  })
  await act(() => result.current.changeOverviewRange('all'))
  stale.reject(new Error('offline'))
  await act(() => first)

  expect(result.current.overviewRange).toBe('all')
  expect(result.current.overview.error).toBeNull()
  await act(() => result.current.overview.refetch())
  expect(api).toHaveBeenLastCalledWith('/memory/overview?range=all', expect.anything())
})

test('a catalog write replaces even a tree read that has not returned its first version', async () => {
  const old = Promise.withResolvers<{ version: number }>()
  let reads = 0
  vi.mocked(api).mockImplementation(async (url) => {
    if (url === '/memory/tree') {
      reads++
      return reads === 1 ? old.promise : { version: 2 }
    }
    return { versions: [] }
  })
  const { result } = renderHook(() => useMemoryResources(), { wrapper: ConsoleQueries })
  await waitFor(() => expect(reads).toBe(1))
  act(() => {
    void result.current.refresh()
  })
  await waitFor(() => expect(result.current.tree.data?.version).toBe(2))
  await act(async () => old.resolve({ version: 1 }))
  expect(result.current.tree.data?.version).toBe(2)
})

test('a version jump supersedes the pending first graph window', async () => {
  const first = Promise.withResolvers<unknown>()
  let initialSignal: AbortSignal | undefined
  vi.mocked(api).mockImplementation(async (url, options) => {
    if (url === '/memory/versions?limit=50') {
      initialSignal = options?.signal
      return first.promise
    }
    if (url === '/memory/versions?limit=1') {
      return { versions: [{ version: 200 }] }
    }
    if (url === '/memory/versions?limit=50&before_version=126') {
      return { versions: [{ version: 100 }] }
    }
    return {}
  })
  const { result } = renderHook(useMemoryResources, { wrapper: ConsoleQueries })
  expect(initialSignal?.aborted).toBe(false)
  let jumped!: Promise<void>
  act(() => {
    jumped = result.current.showGraph(100)
  })
  expect(initialSignal?.aborted).toBe(true)
  await act(() => jumped)
  await waitFor(() => expect(result.current.graphTarget).toBe(100))

  await act(async () => first.resolve({ versions: [{ version: 200 }] }))
  expect(result.current.graphTarget).toBe(100)
  expect(result.current.graphVersions.data?.versions[0]?.version).toBe(100)
})

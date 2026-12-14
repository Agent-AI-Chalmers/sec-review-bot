import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'

import { useMemoryResources } from '../../browser/features/memory/useMemoryResources.js'
import { api } from '../../browser/shared/api-client.js'

vi.mock('../../browser/shared/api-client.js', () => ({ api: vi.fn(), isAbortError: () => false }))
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
  const { result } = renderHook(() => useMemoryResources())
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
    await result.current.graphVersions.reload()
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
  const { result } = renderHook(() => useMemoryResources())
  await waitFor(() => expect(result.current.refreshing).toBe(false))
  await act(() => result.current.showGraph(10))
  vi.mocked(api).mockRejectedValueOnce(new Error('offline'))
  await act(() => result.current.showGraph())
  expect(result.current.graphVersions.error).toBeDefined()
  expect(result.current.graphTarget).toBe(10)
  await act(() => result.current.graphVersions.reload())
  expect(result.current.graphTarget).toBeUndefined()
})

test('a failed range change keeps the range of the visible trend until retry succeeds', async () => {
  vi.mocked(api).mockResolvedValue({ trend_granularity: 'day' })
  const { result } = renderHook(() => useMemoryResources())
  await waitFor(() => expect(result.current.refreshing).toBe(false))
  vi.mocked(api).mockRejectedValueOnce(new Error('offline'))
  await act(() => result.current.changeOverviewRange('all'))
  expect(result.current.overview.error).toBeDefined()
  expect(result.current.overviewRange).toBe('30d')
  vi.mocked(api).mockResolvedValueOnce({ trend_granularity: 'month' })
  await act(() => result.current.overview.reload())
  expect(result.current.overviewRange).toBe('all')
  expect(api).toHaveBeenLastCalledWith('/memory/overview?range=all', expect.anything())
})

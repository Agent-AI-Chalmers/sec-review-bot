import { act, renderHook, waitFor, type RenderHookResult } from '@testing-library/react'
import { afterEach, expect, test, vi } from 'vitest'

import {
  usePagedResource,
  type PagedResource
} from '../../browser/features/memory/usePagedResource.ts'
import { ConsoleQueries } from '../../browser/shared/queries.tsx'

afterEach(() => {
  vi.unstubAllGlobals()
})

interface Page {
  rows: string[]
  next: string | null
}

function pagedHook(
  load: (filter: number | undefined, cursor?: string) => Promise<Page>
): RenderHookResult<PagedResource<number | undefined, string, Page>, unknown> {
  return renderHook(
    () => {
      const paged = usePagedResource<number | undefined, string, Page>(
        'test',
        { filter: undefined, limit: 20 },
        ({ filter, trail }) => load(filter, trail.at(-1))
      )
      return { ...paged, resource: { ...paged.resource } }
    },
    { wrapper: ConsoleQueries }
  )
}

test('a failed filter switch keeps the displayed filter, page, and cursor together', async () => {
  // The banner, rows, and next cursor must keep describing one query; mixing the
  // new filter with the old page's cursor would skip or misattribute rows.
  const load = vi.fn((filter: number | undefined) =>
    filter === 2
      ? Promise.reject(new Error('unavailable'))
      : Promise.resolve({ rows: ['unfiltered'], next: 'unfiltered-next' })
  )
  const { result } = pagedHook(load)
  await waitFor(() => expect(result.current.resource.data).toBeTruthy())
  await act(async () => {
    await result.current.openFirst({ filter: 2 })
  })

  await waitFor(() => expect(result.current.resource.error).toBeInstanceOf(Error))
  expect(result.current.query.filter).toBeUndefined()
  expect(result.current.resource.data?.page.rows).toEqual(['unfiltered'])

  await act(async () => {
    await result.current.resource.refetch()
  })
  expect(load).toHaveBeenLastCalledWith(undefined, undefined)

  await act(async () => {
    await result.current.openNext('unfiltered-next')
  })
  expect(load).toHaveBeenLastCalledWith(undefined, 'unfiltered-next')
})

test('previous returns along the walked cursor trail', async () => {
  const load = vi.fn((_filter: number | undefined, cursor?: string) =>
    Promise.resolve({
      rows: [cursor ?? 'first'],
      next: `${cursor ?? 'first'}+`
    })
  )
  const { result } = pagedHook(load)
  await waitFor(() => expect(result.current.resource.data).toBeTruthy())
  await act(async () => {
    await result.current.openNext('first+')
  })
  await act(async () => {
    await result.current.openNext('first++')
  })
  expect(result.current.query.trail).toEqual(['first+', 'first++'])
  await act(async () => {
    await result.current.openPrevious()
  })
  expect(result.current.query.trail).toEqual(['first+'])
  expect(result.current.resource.data?.page.rows).toEqual(['first+'])
})

test('a filter change supersedes the pending first page', async () => {
  const first = Promise.withResolvers<Page>()
  let initialSignal: AbortSignal | undefined
  const { result } = renderHook(
    () =>
      usePagedResource<number | undefined, string, Page>(
        'test',
        { filter: undefined, limit: 20 },
        async ({ filter }, signal) => {
          if (filter === undefined) {
            initialSignal = signal
            return first.promise
          }
          return { rows: [`version ${filter}`], next: null }
        }
      ),
    { wrapper: ConsoleQueries }
  )
  expect(initialSignal?.aborted).toBe(false)
  let changed!: Promise<void>
  act(() => {
    changed = result.current.openFirst({ filter: 2 })
  })
  expect(initialSignal?.aborted).toBe(true)
  await act(() => changed)
  await waitFor(() => expect(result.current.resource.data?.page.rows).toEqual(['version 2']))

  await act(async () => first.resolve({ rows: ['unfiltered'], next: null }))
  expect(result.current.query.filter).toBe(2)
  expect(result.current.resource.data?.page.rows).toEqual(['version 2'])
})

test('refresh stays on the visible page after a failed next page until the user tries again', async () => {
  const load = vi
    .fn()
    .mockResolvedValueOnce({ rows: ['first'], next: 'second' })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ rows: ['first refreshed'], next: 'new-second' })
    .mockResolvedValueOnce({ rows: ['second'], next: null })
  const { result } = pagedHook(load)
  await waitFor(() => expect(result.current.resource.data).toBeTruthy())
  await act(async () => result.current.openNext('second'))
  await waitFor(() => expect(result.current.resource.isError).toBe(true))
  await act(async () => {
    await result.current.resource.refetch()
  })
  expect(load).toHaveBeenLastCalledWith(undefined, undefined)
  await waitFor(() => expect(result.current.resource.data?.page.next).toBe('new-second'))
  await act(async () => result.current.openNext('new-second'))
  expect(load).toHaveBeenLastCalledWith(undefined, 'new-second')
})

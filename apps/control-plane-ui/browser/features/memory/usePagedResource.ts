import { useQuery, type UseQueryResult } from '@tanstack/react-query'
import React from 'react'

import { usePolling } from '../../shared/refresh.tsx'

/** One page request: its filter, page size, and the cursors walked to reach it. */
export interface PageQuery<Filter, Cursor> {
  filter: Filter
  limit: number
  /** Cursors of the pages opened after the first; the last one is this page's. */
  trail: Cursor[]
}

export interface PagedResource<Filter, Cursor, Page> {
  resource: UseQueryResult<{ page: Page; query: PageQuery<Filter, Cursor> } | null>
  /** The query of the displayed page, or the initial query before any load. */
  query: PageQuery<Filter, Cursor>
  openNext: (cursor: Cursor) => Promise<void>
  openPrevious: () => Promise<void>
  openFirst: (changes?: Partial<Omit<PageQuery<Filter, Cursor>, 'trail'>>) => Promise<void>
}

/**
 * Page through a forward-only catalog cursor one page at a time.
 *
 * The loaded value carries the query it was read with, so the displayed filter,
 * cursor history, and next cursor always describe the rows on screen; a failed
 * switch keeps the previous page with its own query. A refresh always reloads
 * the visible page, so a later poll cannot silently finish a failed switch.
 */
export function usePagedResource<Filter, Cursor, Page>(
  key: string,
  initial: Omit<PageQuery<Filter, Cursor>, 'trail'>,
  loadPage: (query: PageQuery<Filter, Cursor>, signal: AbortSignal) => Promise<Page>
): PagedResource<Filter, Cursor, Page> {
  const requested = React.useRef<PageQuery<Filter, Cursor>>({
    ...initial,
    trail: []
  })
  const resource = useQuery({
    ...usePolling(),
    queryKey: ['catalog', key],
    // A cached null lets refetch cancel the first page on a filter change. Zero keeps it unchecked.
    initialData: null,
    initialDataUpdatedAt: 0,
    queryFn: async ({ signal, client, queryKey }) => {
      const query = requested.current
      try {
        return { page: await loadPage(query, signal), query }
      } catch (error) {
        if (!signal.aborted) {
          const visible = client.getQueryData<{ query: PageQuery<Filter, Cursor> } | null>(queryKey)
          if (visible) {
            requested.current = visible.query
          }
        }
        throw error
      }
    }
  })
  const query = resource.data?.query ?? requested.current
  const open = async (next: PageQuery<Filter, Cursor>): Promise<void> => {
    requested.current = next
    await resource.refetch()
  }
  return {
    resource,
    query,
    openNext: (cursor) => open({ ...query, trail: [...query.trail, cursor] }),
    openPrevious: async (): Promise<void> => {
      if (query.trail.length > 0) {
        await open({ ...query, trail: query.trail.slice(0, -1) })
      }
    },
    openFirst: (changes = {}) => open({ ...query, ...changes, trail: [] })
  }
}

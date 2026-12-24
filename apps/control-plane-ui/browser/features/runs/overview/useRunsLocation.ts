import React from 'react'
import { useSearchParams } from 'react-router-dom'

import { LIST_RUN_QUERY_PARAMS } from '../../../../shared/list-run-query-params.js'
import {
  cursorTrail,
  loadCursorParents,
  rememberNextPage,
  saveCursorParents
} from './cursor-history.js'

const RANGE_MINUTES: Record<string, number> = {
  '1h': 60,
  '24h': 1_440,
  '7d': 10_080
}

// Shared URLs may still request a larger page for bulk comparisons.
const DEFAULT_PAGE_SIZE = 20

interface RunsLocation {
  search: URLSearchParams
  query: string
  pageSize: number
  hasFilters: boolean
  clearFilters: () => void
  updateFilter: (name: string, value: string) => void
  changePageSize: (value: string) => void
  canOpenNextPage: (target: string | null | undefined) => boolean
  openNextPage: (target: string | null | undefined, windowEnd?: string) => void
  openFirstPage: (() => void) | null
  openPreviousPage: (() => void) | null
}

function runsQuery(search: URLSearchParams) {
  const requestedPageSize = Number(search.get('limit') ?? DEFAULT_PAGE_SIZE)
  const pageSize =
    Number.isSafeInteger(requestedPageSize) && requestedPageSize >= 1 && requestedPageSize <= 100
      ? requestedPageSize
      : DEFAULT_PAGE_SIZE

  // Ignore unrelated URL parameters when deciding whether to reload the list.
  const pageQuery = new URLSearchParams()
  for (const name of LIST_RUN_QUERY_PARAMS) {
    const value = search.get(name)
    if (value !== null && value !== '') {
      pageQuery.set(name, value)
    }
  }
  pageQuery.set('limit', String(pageSize))

  // Include the pinned window in the history key so separate walks cannot share parents.
  const scope = new URLSearchParams(pageQuery)
  scope.delete('cursor')
  const range = search.get('range')
  scope.set('range', range ?? '')
  if (range !== null) {
    pageQuery.set('range', range)
  }
  const hasFilters = [...pageQuery.keys()].some((name) => name !== 'limit' && name !== 'cursor')
  return { query: pageQuery.toString(), pageSize, hasFilters, scope: scope.toString() }
}

/** Resolve the selected preset at request time so a refresh uses the current minute. */
export function runsRequestQuery(query: string): string {
  const params = new URLSearchParams(query)
  const range = params.get('range')
  if (range === null) {
    return query
  }
  params.delete('range')
  const duration = RANGE_MINUTES[range]
  if (typeof duration !== 'number') {
    throw new RangeError('Unknown run range')
  }
  const end = params.get('to') ?? new Date(Date.now()).toISOString()
  params.set('to', end)
  const minute = Math.floor(Date.parse(end) / 60_000)
  params.set('from', new Date((minute - duration) * 60_000).toISOString())
  return params.toString()
}

export function useRunsLocation(): RunsLocation {
  const [params, setSearch] = useSearchParams()
  const search = React.useMemo(() => {
    const range = params.get('range')
    if (range === null) {
      return params
    }
    if (!Object.hasOwn(RANGE_MINUTES, range)) {
      const normalized = new URLSearchParams(params)
      normalized.delete('range')
      return normalized
    }
    const normalized = new URLSearchParams(params)
    normalized.delete('from')
    if (params.get('cursor')) {
      // Pin a deep link with no usable timestamp once, before its first request.
      const end = params.get('to')
      const instant = end && Date.parse(end)
      if (
        !instant ||
        instant < RANGE_MINUTES[range]! * 60_000 ||
        instant > Date.UTC(9999, 11, 31)
      ) {
        normalized.set('to', new Date(Date.now()).toISOString())
      } else {
        normalized.set('to', new Date(instant).toISOString())
      }
    } else {
      normalized.delete('to')
    }
    return normalized.toString() === params.toString() ? params : normalized
  }, [params])
  React.useEffect(() => {
    if (search !== params) {
      setSearch(search, { replace: true })
    }
  }, [params, search, setSearch])

  const { query, pageSize, hasFilters, scope } = runsQuery(search)
  const cursor = search.get('cursor') ?? ''
  const [cursorParents, setCursorParents] = React.useState(loadCursorParents)
  React.useEffect(() => saveCursorParents(cursorParents), [cursorParents])
  const trail = React.useMemo(
    () => cursorTrail(cursorParents, scope, cursor),
    [cursorParents, scope, cursor]
  )

  // React Router does not queue search updates. Compose same-tick changes on the latest URL.
  const latestSearch = React.useRef(search)
  latestSearch.current = search
  const replaceSearch = (mutate: (next: URLSearchParams) => void): void => {
    const next = new URLSearchParams(latestSearch.current)
    mutate(next)
    latestSearch.current = next
    setSearch(next)
  }

  const updateFilter = (name: string, value: string): void => {
    replaceSearch((next) => {
      if (next.has('range')) {
        next.delete('to')
      }
      if (value) {
        next.set(name, value)
      } else {
        next.delete(name)
      }
      next.delete('cursor')
    })
  }
  const changePageSize = (value: string): void => {
    updateFilter('limit', value === String(DEFAULT_PAGE_SIZE) ? '' : value)
  }
  const clearFilters = (): void => {
    replaceSearch((next) => {
      next.delete('range')
      for (const name of LIST_RUN_QUERY_PARAMS) {
        if (name !== 'limit') {
          next.delete(name)
        }
      }
    })
  }

  const openCursor = (target: string, end?: string): void => {
    replaceSearch((next) => {
      if (target) {
        next.set('cursor', target)
        if (end) {
          next.set('to', end)
        }
      } else {
        next.delete('cursor')
        if (next.has('range')) {
          next.delete('to')
        }
      }
    })
  }
  const canOpenNextPage = (target: string | null | undefined): target is string =>
    typeof target === 'string' && target.length > 0 && !trail.includes(target)
  const openNextPage = (target: string | null | undefined, windowEnd?: string): void => {
    if (!canOpenNextPage(target)) {
      return
    }
    const end = search.has('range') ? (search.get('to') ?? windowEnd) : undefined
    const nextSearch = new URLSearchParams(search)
    if (end) {
      nextSearch.set('to', end)
    }
    const nextScope = runsQuery(nextSearch).scope
    setCursorParents((parents) => rememberNextPage(parents, nextScope, trail, target))
    openCursor(target, end)
  }
  const previousCursor = trail[1]

  return {
    search,
    query,
    pageSize,
    hasFilters,
    clearFilters,
    updateFilter,
    changePageSize,
    canOpenNextPage,
    openNextPage,
    openFirstPage: cursor ? () => openCursor('') : null,
    openPreviousPage: previousCursor === undefined ? null : () => openCursor(previousCursor)
  }
}

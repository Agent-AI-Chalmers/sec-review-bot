import { useQuery, useQueryClient } from '@tanstack/react-query'
import React from 'react'

import { api } from '../../shared/api-client.ts'
import { usePolling, lastChecked } from '../../shared/refresh.tsx'
import type {
  MemoryTreeAutomation,
  MemoryTree,
  MemoryTreeVersionList,
  ObservationList,
  CatalogOverview,
  GetCatalogOverviewQuery
} from './api-types.generated.ts'
import { usePagedResource } from './usePagedResource.ts'

type OverviewRange = NonNullable<GetCatalogOverviewQuery['range']>
const DEFAULT_OVERVIEW_RANGE: OverviewRange = '30d'

export function useMemoryResources() {
  const client = useQueryClient()
  const polling = usePolling()
  const automation = useQuery({
    ...polling,
    queryKey: ['catalog', 'automation'],
    queryFn: ({ signal }) => api<MemoryTreeAutomation>('/memory/tree/automation', { signal })
  })
  const tree = useQuery({
    ...polling,
    queryKey: ['catalog', 'tree'],
    queryFn: ({ signal }) => api<MemoryTree>('/memory/tree', { signal })
  })
  // Graph and overview need a defined cache value (null) so refetch can cancel the first read.
  // Timestamp zero excludes the seed from Last checked.
  const graphTargetRef = React.useRef<number | undefined>(undefined)
  const graphVersions = useQuery({
    ...polling,
    queryKey: ['catalog', 'graph'],
    initialData: null,
    initialDataUpdatedAt: 0,
    queryFn: async ({ signal }) => {
      const target = graphTargetRef.current
      const query = new URLSearchParams({ limit: String(GRAPH_VERSION_WINDOW) })
      if (target !== undefined) {
        const latest = await api<MemoryTreeVersionList>('/memory/versions?limit=1', { signal })
        const newest = latest.versions[0]?.version ?? 0
        // Catalog assigns contiguous versions with max(version) + 1 and retains history.
        // Prefer 25 newer and 24 older neighbors; transfer unused space at either end.
        const upper = Math.min(newest, Math.max(GRAPH_VERSION_WINDOW, target + 25))
        query.set('before_version', String(upper + 1))
      }
      const page = await api<MemoryTreeVersionList>(`/memory/versions?${query}`, { signal })
      return { page, target }
    }
  })
  const showGraph = async (target?: number): Promise<void> => {
    graphTargetRef.current = target
    await graphVersions.refetch()
  }
  const versionPages = usePagedResource<null, number, MemoryTreeVersionList>(
    'versions',
    { filter: null, limit: DEFAULT_PAGE_SIZE },
    ({ limit, trail }, signal) => {
      const query = new URLSearchParams({ limit: String(limit) })
      const before = trail.at(-1)
      if (before !== undefined) {
        query.set('before_version', String(before))
      }
      return api<MemoryTreeVersionList>(`/memory/versions?${query}`, {
        signal
      })
    }
  )
  const observationPages = usePagedResource<number | undefined, string, ObservationList>(
    'observations',
    { filter: undefined, limit: DEFAULT_PAGE_SIZE },
    ({ filter, limit, trail }, signal) => {
      const query = new URLSearchParams({ limit: String(limit) })
      if (filter !== undefined) {
        query.set('consumed_version', String(filter))
      }
      const cursor = trail.at(-1)
      if (cursor !== undefined) {
        query.set('cursor', cursor)
      }
      return api<ObservationList>(`/memory/observations?${query}`, { signal })
    }
  )
  const requestedRange = React.useRef<OverviewRange>(DEFAULT_OVERVIEW_RANGE)
  const overview = useQuery({
    ...polling,
    queryKey: ['catalog', 'overview'],
    initialData: null,
    initialDataUpdatedAt: 0,
    queryFn: ({ signal }) => loadOverview(signal)
  })
  const overviewRange = overview.data?.range ?? DEFAULT_OVERVIEW_RANGE

  async function loadOverview(signal: AbortSignal) {
    const range = requestedRange.current
    try {
      const summary = await api<CatalogOverview>(`/memory/overview?range=${range}`, { signal })
      return { summary, range }
    } catch (error) {
      // Retry and auto-refresh follow the visible trend unless a newer request took over.
      if (!signal.aborted) {
        requestedRange.current = overviewRange
      }
      throw error
    }
  }

  const changeOverviewRange = async (range: OverviewRange): Promise<void> => {
    requestedRange.current = range
    await overview.refetch()
  }

  const panels = [
    automation,
    tree,
    graphVersions,
    versionPages.resource,
    observationPages.resource,
    overview
  ]
  const refresh = async () => {
    // Invalidation alone reuses an in-flight first read, even after a successful write.
    const catalog = { queryKey: ['catalog'] }
    await client.cancelQueries(catalog)
    await client.invalidateQueries(catalog)
  }

  return {
    automation,
    tree,
    graphVersions: { ...graphVersions, data: graphVersions.data?.page },
    graphTarget: graphVersions.data?.target,
    showGraph,
    versionPages,
    observationPages,
    // The panel sees undefined until the cached value contains a summary.
    overview: { ...overview, data: overview.data?.summary },
    overviewRange,
    changeOverviewRange,
    refresh,
    refreshing: panels.some((panel) => panel.isFetching),
    lastChecked: lastChecked(...panels)
  }
}

/** Matches the default the Runs list uses for its cursor pager. */
export const DEFAULT_PAGE_SIZE = 20
/** Maximum number of versions drawn in a graph window. */
export const GRAPH_VERSION_WINDOW = 50

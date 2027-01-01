import { useQuery } from '@tanstack/react-query'

import { lastChecked, usePolling } from '../../../shared/refresh.tsx'
import type { OperationResponseById } from '../api-types.generated.ts'
import { api, parkedRuns, throwIfUnauthorized } from '../api.ts'
import { runsRequestQuery } from './useRunsLocation.ts'

export function useRunsData(query: string) {
  const polling = usePolling()
  const rows = useQuery({
    ...polling,
    queryKey: ['runs', 'list', query],
    queryFn: async ({ signal }) => {
      const request = runsRequestQuery(query)
      const data = await api<OperationResponseById['listRuns']>(`/runs?${request}`, { signal })
      return { data, windowEnd: new URLSearchParams(request).get('to') ?? undefined }
    }
  })
  const blocked = useQuery({
    ...polling,
    queryKey: ['runs', 'parked'],
    queryFn: ({ signal }) => parkedRuns(signal)
  })
  throwIfUnauthorized(rows.error)
  throwIfUnauthorized(blocked.error)
  const refresh = async () => {
    await Promise.all([rows.refetch(), blocked.refetch()])
  }
  return {
    data: rows.data?.data,
    windowEnd: rows.data?.windowEnd,
    blocked: blocked.data ?? [],
    error: rows.error,
    auxiliaryError: blocked.error,
    retry: blocked.isError ? refresh : rows.refetch,
    listRefreshing: rows.isFetching,
    refresh,
    refreshing: rows.isFetching || blocked.isFetching,
    lastChecked: lastChecked(rows)
  }
}

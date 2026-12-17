import { useQuery } from '@tanstack/react-query'

import { lastChecked, usePolling } from '../../../shared/refresh.js'
import type { OperationResponseById } from '../api-types.generated.js'
import { api, parkedRuns, throwIfUnauthorized } from '../api.js'
import { runsRequestQuery } from './useRunsLocation.js'

export function useRunsData(query: string) {
  const polling = usePolling()
  const rows = useQuery({
    ...polling,
    queryKey: ['runs', 'list', query],
    queryFn: ({ signal }) =>
      api<OperationResponseById['listRuns']>(`/runs?${runsRequestQuery(query)}`, { signal })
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
    data: rows.data,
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

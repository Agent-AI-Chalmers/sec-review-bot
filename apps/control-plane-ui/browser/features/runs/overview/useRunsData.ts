import React from 'react'

import { useRefresh, type RefreshState } from '../../../shared/refresh.js'
import { useResource } from '../../../shared/resource.js'
import type { OperationResponseById } from '../api-types.generated.js'
import { api, parkedRuns, throwIfUnauthorized, type ParkedRun } from '../api.js'
import { runsRequestQuery } from './useRunsLocation.js'

interface RunsData extends RefreshState {
  retry: () => Promise<void>
  listRefreshing: boolean
  data: OperationResponseById['listRuns'] | undefined
  blocked: ParkedRun[]
  error: unknown
  auxiliaryError: unknown
}

/** List navigation changes only the paged query. Page-wide refreshes cover both reads. */
export function useRunsData(query: string): RunsData {
  const [result, setResult] = React.useState<{
    query: string
    data: OperationResponseById['listRuns']
  }>()
  const [failure, setFailure] = React.useState<{
    query: string
    error: unknown
  }>()
  // Only same-query refreshes may keep their previous rows and pagination.
  const data = result?.query === query ? result.data : undefined
  const error = failure?.query === query ? failure.error : undefined
  const load = React.useCallback(
    async (signal: AbortSignal): Promise<void> => {
      try {
        const nextData = await api<OperationResponseById['listRuns']>(
          `/runs?${runsRequestQuery(query)}`,
          { signal }
        )
        if (!signal.aborted) {
          setResult({ query, data: nextData })
          setFailure(undefined)
        }
      } catch (error) {
        if (!signal.aborted) {
          setFailure({ query, error })
        }
      }
    },
    [query]
  )
  const list = useRefresh(load)
  // Parked runs span all pages. Their response and refresh schedule survive navigation.
  const { data: blocked, error: auxiliaryError, reload } = useResource(parkedRuns)
  const parked = useRefresh(reload)
  // An expired session must reach the sign-in form even when the console still has data
  // to show: nothing will update until it is handled, and the refresh banner cannot say so.
  throwIfUnauthorized(auxiliaryError)
  throwIfUnauthorized(error)
  const refresh = async (): Promise<void> => {
    await Promise.all([list.refresh(), parked.refresh()])
  }
  return {
    data,
    blocked: blocked ?? [],
    error,
    auxiliaryError,
    // Recover both failures together, but never queue a second parked read behind a slow one.
    retry: auxiliaryError !== undefined && !parked.refreshing ? refresh : list.refresh,
    listRefreshing: list.refreshing,
    refresh,
    refreshing: list.refreshing || parked.refreshing,
    lastChecked: list.lastChecked
  }
}

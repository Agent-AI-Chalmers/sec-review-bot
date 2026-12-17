import { useQuery } from '@tanstack/react-query'

import { usePolling } from '../../../shared/refresh.js'
import type { OperationResponseById } from '../api-types.generated.js'
import { api } from '../api.js'
import { isRunTerminal } from '../format.js'

/** Load a run and its related records together; keep route changes isolated by run ID. */
export function useRunDetail(runId: string) {
  const path = `/runs/${encodeURIComponent(runId)}`
  const polling = usePolling()
  const { data, error, refetch } = useQuery({
    queryKey: ['runs', 'detail', runId],
    queryFn: async ({ signal }) => {
      const [runValue, stepValue, eventValue] = await Promise.all([
        api<OperationResponseById['getRun']>(path, { signal }),
        api<OperationResponseById['listRunPublicationSteps']>(`${path}/publication-steps`, {
          signal
        }),
        api<OperationResponseById['listRunEvents']>(`${path}/events`, { signal })
      ])
      return { run: runValue.run, steps: stepValue.publication_steps, events: eventValue.events }
    },
    refetchInterval: (q) =>
      q.state.data && isRunTerminal(q.state.data.run) ? false : polling.refetchInterval,
    refetchOnWindowFocus: (q) =>
      polling.refetchOnWindowFocus && (!q.state.data || !isRunTerminal(q.state.data.run)),
    refetchOnReconnect: (q) =>
      polling.refetchOnReconnect && (!q.state.data || !isRunTerminal(q.state.data.run))
  })
  const { run, steps = [], events = [] } = data ?? {}
  // A successful decision supersedes any in-flight read of the previous state.
  const load = async () => {
    await refetch({ cancelRefetch: true })
  }
  return { run, steps, events, error, load, terminal: run ? isRunTerminal(run) : false }
}

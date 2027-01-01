import { useQuery } from '@tanstack/react-query'

import { usePolling } from '../../../shared/refresh.tsx'
import type { OperationResponseById } from '../api-types.generated.ts'
import { api, type PublicationStep, type Run, type RunEvent } from '../api.ts'
import { hasRunOutcome } from '../format.ts'
import { STATE_MACHINES } from '../state-machines.generated.ts'

function refreshMode(run: Run | undefined): 'poll' | 'notice' | 'onReturn' | 'stop' {
  if (!run || !hasRunOutcome(run)) {
    return 'poll'
  }
  const status = run.execution_statistics?.reconciliation_status
  if (status === 'pending' || status === 'reconciling') {
    return 'poll'
  }
  // Statistics admission can lag behind completion or be disabled.
  const { started_at, finished_at } = run.execution
  const awaitingStatistics = !status && started_at && finished_at
  if (awaitingStatistics && Date.now() - Date.parse(finished_at) < 60_000) {
    return 'poll'
  }
  if (run.notices.some(({ status }) => status === 'pending' || status === 'delivering')) {
    return 'notice'
  }
  return awaitingStatistics ? 'onReturn' : 'stop'
}

/** Load a run and its related records together; keep route changes isolated by run ID. */
export function useRunDetail(runId: string) {
  const path = `/runs/${encodeURIComponent(runId)}`
  const polling = usePolling()
  const { data, error, refetch } = useQuery({
    queryKey: ['runs', 'detail', runId],
    queryFn: async ({ signal, client, queryKey }) => {
      // Read the run first so the last poll cannot cache events or steps from before termination.
      const runValue = await api<OperationResponseById['getRun']>(path, { signal })
      // Execution can fail while preparation still awaits an operator decision.
      const previous = client.getQueryData<{
        run: Run
        steps: PublicationStep[]
        events: RunEvent[]
      }>(queryKey)
      if (
        previous &&
        STATE_MACHINES.every(({ axis, terminal }) => {
          const status = runValue.run[axis].status
          return terminal.includes(status) && previous.run[axis].status === status
        })
      ) {
        return { ...previous, run: runValue.run }
      }
      const [stepValue, eventValue] = await Promise.all([
        api<OperationResponseById['listRunPublicationSteps']>(`${path}/publication-steps`, {
          signal
        }),
        api<OperationResponseById['listRunEvents']>(`${path}/events`, { signal })
      ])
      return { run: runValue.run, steps: stepValue.publication_steps, events: eventValue.events }
    },
    refetchInterval: (q) => {
      const mode = refreshMode(q.state.data?.run)
      // A notice can wait for a connector long after the run finishes.
      if (mode === 'notice' && polling.refetchInterval) {
        return Math.max(30_000, polling.refetchInterval)
      }
      return mode === 'poll' ? polling.refetchInterval : false
    },
    refetchOnWindowFocus: (q) =>
      polling.refetchOnWindowFocus && refreshMode(q.state.data?.run) !== 'stop',
    refetchOnReconnect: (q) =>
      polling.refetchOnReconnect && refreshMode(q.state.data?.run) !== 'stop'
  })
  const { run, steps = [], events = [] } = data ?? {}
  // A successful decision supersedes any in-flight read of the previous state.
  const load = async () => {
    await refetch()
  }
  // A failed execution can still have a preparation waiting for an operator.
  const clockRunning =
    run !== undefined &&
    STATE_MACHINES.some(({ axis, terminal }) => !terminal.includes(run[axis].status))
  return { run, steps, events, error, load, clockRunning }
}

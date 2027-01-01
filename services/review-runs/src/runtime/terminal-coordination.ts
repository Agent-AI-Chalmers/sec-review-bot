import type { ExecutionArtifactStorage } from '../contracts.ts'
import type { ExecutionRunStatus } from '../execution-client.ts'
import type { ActiveRun } from '../persistence/review-run-queries.ts'

interface ObservationStore {
  executions: {
    markRunning(runId: string): Promise<boolean>
    recordExecutionSuccess(
      runId: string,
      workflowResult: unknown,
      storage: ExecutionArtifactStorage | undefined
    ): Promise<boolean>
    touchObservation(runId: string): Promise<void>
  }
  failExecution(
    runId: string,
    error: { code?: string | null; message: string },
    storage?: ExecutionArtifactStorage
  ): Promise<boolean>
}

export type ExecutionObservationResult = 'active' | 'succeeded' | 'failed' | 'poll_retry'

export interface ExecutionObservationEvent {
  kind: 'execution_poll_retry' | 'execution_state_changed' | 'execution_terminal_recorded'
  run_id: string
  workflow: ActiveRun['workflow']
  from: ActiveRun['execution']['status']
  to: ExecutionObservationResult
  error_code?: string
}

function errorInfo(error: unknown): { code: string; message: string } {
  const code =
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'EXECUTION_FAILED'
  return {
    code,
    message: error instanceof Error ? error.message : String(error)
  }
}

/** Persists Execution state only; connector-specific interpretation and publication happen later. */
export async function observeExecutionRun(
  store: ObservationStore,
  run: ActiveRun,
  getStatus: (runId: string, workflow: ActiveRun['workflow']) => Promise<ExecutionRunStatus>,
  isTerminalPollingError: (error: unknown) => boolean,
  onEvent: (event: ExecutionObservationEvent) => void = () => {}
): Promise<ExecutionObservationResult> {
  async function recordFailure(
    error: { code: string; message: string },
    storage?: ExecutionArtifactStorage
  ): Promise<'failed'> {
    if (await store.failExecution(run.run_id, error, storage)) {
      onEvent({
        kind: 'execution_terminal_recorded',
        run_id: run.run_id,
        workflow: run.workflow,
        from: run.execution.status,
        to: 'failed',
        error_code: error.code
      })
    }
    return 'failed'
  }

  let status: ExecutionRunStatus
  try {
    status = await getStatus(run.run_id, run.workflow)
  } catch (error) {
    if (!isTerminalPollingError(error)) {
      onEvent({
        kind: 'execution_poll_retry',
        run_id: run.run_id,
        workflow: run.workflow,
        from: run.execution.status,
        to: 'poll_retry'
      })
      return 'poll_retry'
    }
    return await recordFailure(errorInfo(error))
  }
  if (status.status === 'running') {
    // `markRunning` only writes on the queued -> running transition; when the run is already
    // running, retry the heartbeat so `execution.updated_at` keeps advancing. If the store has
    // already seen a different state, the UPDATE matches nothing and the run stays as observed.
    if (!(await store.executions.markRunning(run.run_id))) {
      await store.executions.touchObservation(run.run_id)
      return 'active'
    }
    onEvent({
      kind: 'execution_state_changed',
      run_id: run.run_id,
      workflow: run.workflow,
      from: run.execution.status,
      to: 'active'
    })
    return 'active'
  }
  if (status.status !== 'succeeded' && status.status !== 'failed') {
    // The Execution still reports an unfinished task. Refresh the observation heartbeat only for
    // the states it applies to; `touchObservation` is a no-op for pending/uncertain.
    await store.executions.touchObservation(run.run_id)
    return 'active'
  }
  if (status.status === 'failed') {
    return await recordFailure(
      {
        code: status.error?.code ?? 'EXECUTION_FAILED',
        message: status.error?.message ?? `Execution run failed without an error: ${run.run_id}`
      },
      status.artifact_storage
    )
  }
  // The gateway validates the result before reporting success. A missing result
  // cannot support publication, so record the protocol failure instead.
  if (!Object.hasOwn(status, 'result')) {
    return await recordFailure({
      code: 'EXECUTION_RESULT_MISSING',
      message: 'Execution succeeded without a workflow result.'
    })
  }
  if (
    !(await store.executions.recordExecutionSuccess(
      run.run_id,
      status.result,
      status.artifact_storage
    ))
  ) {
    return 'succeeded'
  }
  onEvent({
    kind: 'execution_terminal_recorded',
    run_id: run.run_id,
    workflow: run.workflow,
    from: run.execution.status,
    to: 'succeeded'
  })
  return 'succeeded'
}

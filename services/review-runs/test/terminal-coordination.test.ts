import { expect, test } from 'vitest'

import { observeExecutionRun } from '../src/runtime/terminal-coordination.js'
import type { ReviewRunRecord } from '../src/shapes.js'

const run: ReviewRunRecord = {
  run_id: 'run-1',
  workflow: 'issue-review',
  source_platform: 'github',
  connector_id: 'github-integration:test',
  publish_context: {},
  preparation: {
    status: 'submitted',
    attempt_count: 1,
    started_at: '2026-01-01T00:00:01.000Z',
    finished_at: '2026-01-01T00:00:02.000Z',
    updated_at: '2026-01-01T00:00:03.000Z',
    failure_code: null,
    disconnect_reason: null
  },
  execution: {
    status: 'queued',
    started_at: null,
    finished_at: null,
    updated_at: '2026-01-01T00:00:00.000Z'
  },
  publication: {
    status: 'pending',
    started_at: null,
    finished_at: null,
    updated_at: '2026-01-01T00:00:00.000Z'
  },
  created_at: '2026-01-01T00:00:00.000Z',
  failure_code: null,
  failure_message: null,
  artifact_storage: null,
  notices: []
}

type ObservationStore = Parameters<typeof observeExecutionRun>[0]

/** The transitions this test records, kept flat; observation reads them per axis. */
function store(events: unknown[][]): ObservationStore {
  const executions = {
    async markRunning(id: string) {
      events.push(['running', id])
      return true
    },
    async recordExecutionSuccess(id: string, result: unknown, artifact?: unknown) {
      events.push(['succeeded', id, result, artifact])
      return true
    },
    async touchObservation(id: string) {
      events.push(['touched', id])
    }
  }
  return {
    executions,
    async failExecution(id, failure, artifact) {
      events.push(['failed', id, failure, artifact])
      return true
    }
  }
}

test('active execution advances without publishing', async () => {
  const events: unknown[][] = []
  expect(
    await observeExecutionRun(
      store(events),
      run,
      async () => ({
        run_id: 'run-1',
        workflow: 'issue-review',
        status: 'running'
      }),
      () => false
    )
  ).toBe('active')
  expect(events).toStrictEqual([['running', 'run-1']])
})

test('successful Execution result is durably recorded for later publication', async () => {
  const events: unknown[][] = []
  const artifact = { status: 'unavailable' as const }
  expect(
    await observeExecutionRun(
      store(events),
      run,
      async () => ({
        run_id: 'run-1',
        workflow: 'issue-review',
        status: 'succeeded',
        result: { answer: 42 },
        artifact_storage: artifact,
        notices: []
      }),
      () => false
    )
  ).toBe('succeeded')
  expect(events).toStrictEqual([['succeeded', 'run-1', { answer: 42 }, artifact]])
})

test('transient polling failure leaves the run active', async () => {
  const events: unknown[][] = []
  expect(
    await observeExecutionRun(
      store(events),
      run,
      async () => {
        throw new Error('temporary')
      },
      () => false
    )
  ).toBe('poll_retry')
  expect(events).toStrictEqual([])
})

test('terminal polling failure fails the run without publication', async () => {
  const events: unknown[][] = []
  const error = Object.assign(new Error('missing'), {
    code: 'EXECUTION_RUN_NOT_FOUND'
  })
  expect(
    await observeExecutionRun(
      store(events),
      run,
      async () => {
        throw error
      },
      () => true
    )
  ).toBe('failed')
  expect(events).toStrictEqual([
    ['failed', 'run-1', { code: 'EXECUTION_RUN_NOT_FOUND', message: 'missing' }, undefined]
  ])
})

test('Execution failure records its artifact atomically with the terminal failure', async () => {
  const events: unknown[][] = []
  const artifact = { status: 'failed' as const, error: 'upload failed' }
  expect(
    await observeExecutionRun(
      store(events),
      run,
      async () => ({
        run_id: 'run-1',
        workflow: 'issue-review',
        status: 'failed',
        artifact_storage: artifact,
        notices: [],
        error: {
          category: 'runtime',
          code: 'EXECUTION_FAILED',
          message: 'failed',
          retryable: false
        }
      }),
      () => false
    )
  ).toBe('failed')
  expect(events).toStrictEqual([
    ['failed', 'run-1', { code: 'EXECUTION_FAILED', message: 'failed' }, artifact]
  ])
})

test('a stale running observation does not emit a state-change event', async () => {
  const events: unknown[] = []
  const result = await observeExecutionRun(
    {
      ...store([]),
      executions: { ...store([]).executions, markRunning: async () => false }
    },
    run,
    async () => ({
      run_id: 'run-1',
      workflow: 'issue-review',
      status: 'running'
    }),
    () => false,
    (event) => events.push(event)
  )
  expect(result).toBe('active')
  expect(events).toStrictEqual([])
})

test('a stale successful observation does not emit a terminal event', async () => {
  const events: unknown[] = []
  const result = await observeExecutionRun(
    {
      ...store([]),
      executions: {
        ...store([]).executions,
        recordExecutionSuccess: async () => false
      }
    },
    run,
    async () => ({
      run_id: 'run-1',
      workflow: 'issue-review',
      status: 'succeeded',
      result: { answer: 42 }
    }),
    () => false,
    (event) => events.push(event)
  )
  expect(result).toBe('succeeded')
  expect(events).toStrictEqual([])
})

test.each(['poll error', 'missing result', 'remote failure'])(
  'a stale %s does not announce a terminal write',
  async (scenario) => {
    const events: unknown[] = []
    const result = await observeExecutionRun(
      { ...store([]), failExecution: async () => false },
      run,
      async () => {
        if (scenario === 'poll error') {
          throw new Error('terminal')
        }
        return {
          run_id: run.run_id,
          workflow: run.workflow,
          status: scenario === 'missing result' ? 'succeeded' : 'failed'
        }
      },
      () => true,
      (event) => events.push(event)
    )
    expect(result).toBe('failed')
    expect(events).toStrictEqual([])
  }
)

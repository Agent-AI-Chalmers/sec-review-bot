import crypto from 'node:crypto'

import { expect, test, vi } from 'vitest'

import { ExecutionRunConflictError, type ExecutionWorkflowInput } from '../../src/execution.ts'
import { TemporalExecutionClient } from '../../src/temporal-execution-client.ts'
import { issueInput } from '../execution-fixtures.ts'

const temporalAddress = process.env.TEST_TEMPORAL_ADDRESS
if (temporalAddress === undefined) {
  throw new Error('TEST_TEMPORAL_ADDRESS is required for integration tests.')
}

test('Temporal client submits and identifies execution requests', async (t) => {
  vi.stubEnv('TEMPORAL_ADDRESS', temporalAddress)
  t.onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const client = await TemporalExecutionClient.connect()
  const runId = `gateway-integration-${crypto.randomUUID()}`
  const request: ExecutionWorkflowInput = {
    workflow: 'issue-review',
    run_id: runId,
    input: issueInput,
    timeout_seconds: 60
  }

  try {
    const created = await client.start(request)
    expect(created.run_id).toBe(runId)
    expect(created.workflow).toBe(request.workflow)
    expect(created.status).toBe('running')

    expect(await client.start(request)).toStrictEqual(created)
    expect(await client.get(runId)).toStrictEqual(created)
    expect(await client.get(`missing-${crypto.randomUUID()}`)).toBe(undefined)

    expect(
      await client.start({ ...request, timeout_seconds: 120 }),
      'Gateway timeout policy is not part of the caller request identity'
    ).toStrictEqual(created)

    await expect(
      client.start({
        ...request,
        input: {
          ...request.input,
          setup_declaration: 'steps:\n  - run: echo changed\n'
        }
      })
    ).rejects.toThrow(ExecutionRunConflictError)
  } finally {
    await client.close()
  }
})

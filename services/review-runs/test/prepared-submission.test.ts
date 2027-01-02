import { setImmediate } from 'node:timers/promises'

import { expect, test, vi } from 'vitest'

import { ExecutionSubmissionUncertainError } from '../src/execution-client.ts'
import { submitPreparedRun } from '../src/runtime/prepared-submission.ts'
import { submissionRun } from './submission-run.ts'

type Store = Parameters<typeof submitPreparedRun>[0]

const args = {
  runId: 'prepare-7',
  preparationToken: 'lease-14',
  publishContext: { repository: 'demo' },
  input: { api_version: 'v1', target: 'main' }
}

function preparation() {
  const getRun = vi
    .fn<Store['queries']['getRun']>()
    .mockResolvedValue(submissionRun(args.runId, 'pending'))
  const save = vi
    .fn<Store['submissionTransitions']['savePreparedSubmission']>()
    .mockResolvedValue(undefined)
  const queue = vi.fn<Store['submissionTransitions']['markQueued']>().mockResolvedValue(undefined)
  const fail = vi.fn<Store['preparations']['fail']>().mockResolvedValue({ retry_scheduled: false })
  const submit = vi.fn<Parameters<typeof submitPreparedRun>[2]>().mockResolvedValue(undefined)
  const store = {
    queries: { getRun },
    submissionTransitions: { savePreparedSubmission: save, markQueued: queue },
    preparations: { fail }
  }
  return { getRun, save, queue, fail, submit, start: () => submitPreparedRun(store, args, submit) }
}

test('the durable input precedes dispatch and only acceptance can queue the same claim', async () => {
  const { getRun, save, queue, fail, submit, start } = preparation()
  const saved = Promise.withResolvers<void>()
  const accepted = Promise.withResolvers<void>()
  save.mockReturnValue(saved.promise)
  submit.mockReturnValue(accepted.promise)
  const pending = start()
  await setImmediate()
  expect(getRun).toHaveBeenCalledExactlyOnceWith(args.runId)
  expect(save).toHaveBeenCalledExactlyOnceWith(
    args.runId,
    args.preparationToken,
    args.publishContext,
    args.input
  )
  expect(submit).not.toHaveBeenCalled()
  saved.resolve()
  await setImmediate()
  expect(submit).toHaveBeenCalledExactlyOnceWith({
    run_id: args.runId,
    workflow: 'repository-review',
    input: args.input
  })
  expect(queue).not.toHaveBeenCalled()
  accepted.resolve()
  await expect(pending).resolves.toStrictEqual({
    run_id: args.runId,
    workflow: 'repository-review',
    status: 'queued'
  })
  expect(queue).toHaveBeenCalledExactlyOnceWith(
    args.runId,
    args.preparationToken,
    args.publishContext
  )
  expect(fail).not.toHaveBeenCalled()
})

test('an unknown run cannot fail a preparation or send a request', async () => {
  const { getRun, save, submit, queue, fail, start } = preparation()
  getRun.mockResolvedValue(null)
  const pending = start()
  await expect(pending).rejects.toMatchObject({ code: 'REVIEW_RUN_NOT_FOUND' })
  await expect(pending).rejects.toThrow(args.runId)
  for (const action of [save, submit, queue, fail]) {
    expect(action).not.toHaveBeenCalled()
  }
})

test.each([
  ['save', new Error('persistence unavailable'), 'REVIEW_START_FAILED', true],
  [
    'submit',
    Object.assign(new Error('rejected'), { code: 'INVALID_INPUT' }),
    'INVALID_INPUT',
    false
  ],
  ['submit', 'connection refused', 'REVIEW_START_FAILED', false],
  ['submit', null, 'REVIEW_START_FAILED', false],
  ['submit', Object.assign(new Error('declined'), { code: 400 }), 'REVIEW_START_FAILED', false],
  [
    'submit',
    new ExecutionSubmissionUncertainError('response lost'),
    'SUBMISSION_STATE_UNCERTAIN',
    false
  ],
  ['queue', new Error('acceptance write lost'), 'SUBMISSION_STATE_UNCERTAIN', false]
] as const)(
  '%s failure records %s under the original preparation lease',
  async (step, error, code, retry) => {
    const attempt = preparation()
    attempt[step].mockRejectedValue(error)
    attempt.fail.mockRejectedValue(new Error('cleanup also failed'))
    await expect(attempt.start()).rejects.toBe(error)
    expect(attempt.fail).toHaveBeenCalledExactlyOnceWith(
      args.runId,
      args.preparationToken,
      { code, message: error instanceof Error ? error.message : String(error) },
      { retry }
    )
    expect(attempt.submit).toHaveBeenCalledTimes(step === 'save' ? 0 : 1)
    expect(attempt.queue).toHaveBeenCalledTimes(step === 'queue' ? 1 : 0)
  }
)

import { expect, test, vi } from 'vitest'

import {
  MAX_UNRESOLVED_SUBMISSION_RECOVERIES as limit,
  recoverReviewRunSubmission,
  type SubmissionRecoveryDependencies
} from '../src/runtime/submission-recovery.ts'
import { submissionRun } from './submission-run.ts'

type Store = Parameters<typeof recoverReviewRunSubmission>[0]
const runId = 'recover-5'
const claim = 'replay-lease'
const input = { api_version: 'v1', target: 'release' }

function recovery() {
  const run = submissionRun(runId, 'uncertain')
  run.execution_input = input
  const executions = {
    claimSubmissionRecovery: vi
      .fn<Store['executions']['claimSubmissionRecovery']>()
      .mockResolvedValue(claim),
    disconnectExhaustedSubmissionRecovery: vi
      .fn<Store['executions']['disconnectExhaustedSubmissionRecovery']>()
      .mockResolvedValue(false),
    recordUnknownRecoveryOutcome: vi
      .fn<Store['executions']['recordUnknownRecoveryOutcome']>()
      .mockResolvedValue(true)
  }
  const transitions = {
    completeSubmissionRecovery: vi
      .fn<Store['submissionTransitions']['completeSubmissionRecovery']>()
      .mockResolvedValue(true),
    failSubmissionRecovery: vi
      .fn<Store['submissionTransitions']['failSubmissionRecovery']>()
      .mockResolvedValue(true)
  }
  const submit = vi.fn<SubmissionRecoveryDependencies['submit']>().mockResolvedValue(undefined)
  const classifyError = vi.fn<SubmissionRecoveryDependencies['classifyError']>()
  return {
    run,
    submit,
    classifyError,
    disconnect: executions.disconnectExhaustedSubmissionRecovery,
    acquire: executions.claimSubmissionRecovery,
    countUnknown: executions.recordUnknownRecoveryOutcome,
    complete: transitions.completeSubmissionRecovery,
    fail: transitions.failSubmissionRecovery,
    recover: () =>
      recoverReviewRunSubmission({ executions, submissionTransitions: transitions }, run, {
        submit,
        classifyError
      })
  }
}

test.each([true, false])(
  'no replay without budget and ownership (exhausted=%s)',
  async (exhausted) => {
    const { recover, disconnect, acquire, countUnknown, complete, fail, submit } = recovery()
    disconnect.mockResolvedValue(exhausted)
    acquire.mockResolvedValue(null)
    await expect(recover()).resolves.toStrictEqual({
      outcome: exhausted ? 'disconnected' : 'claim_unavailable'
    })
    expect(disconnect).toHaveBeenCalledExactlyOnceWith(runId, limit)
    if (exhausted) {
      expect(acquire).not.toHaveBeenCalled()
    } else {
      expect(acquire).toHaveBeenCalledExactlyOnceWith(runId, limit)
    }
    for (const action of [submit, countUnknown, complete, fail]) {
      expect(action).not.toHaveBeenCalled()
    }
  }
)

test.each([true, false])(
  'acceptance commits the replay under the acquired lease (owned=%s)',
  async (owned) => {
    const { recover, disconnect, acquire, countUnknown, complete, fail, submit, classifyError } =
      recovery()
    complete.mockResolvedValue(owned)
    await expect(recover()).resolves.toStrictEqual({ outcome: owned ? 'recovered' : 'claim_lost' })
    expect(disconnect).toHaveBeenCalledExactlyOnceWith(runId, limit)
    expect(acquire).toHaveBeenCalledExactlyOnceWith(runId, limit)
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      workflow: 'repository-review',
      run_id: runId,
      input
    })
    expect(complete).toHaveBeenCalledExactlyOnceWith(runId, claim)
    expect(disconnect).toHaveBeenCalledBefore(acquire)
    expect(acquire).toHaveBeenCalledBefore(submit)
    expect(submit).toHaveBeenCalledBefore(complete)
    for (const action of [countUnknown, fail, classifyError]) {
      expect(action).not.toHaveBeenCalled()
    }
  }
)

test('a failed local commit after remote acceptance cannot establish a rejection', async () => {
  const { recover, submit, complete, countUnknown, fail, classifyError } = recovery()
  const error = new Error('database unavailable')
  complete.mockRejectedValue(error)
  await expect(recover()).rejects.toBe(error)
  expect(submit).toHaveBeenCalledBefore(complete)
  for (const action of [countUnknown, fail, classifyError]) {
    expect(action).not.toHaveBeenCalled()
  }
})

test.each([true, false])(
  'missing input cannot cross the Execution boundary (owned=%s)',
  async (owned) => {
    const { run, recover, submit, complete, countUnknown, fail } = recovery()
    delete run.execution_input
    fail.mockResolvedValue(owned)
    await expect(recover()).resolves.toStrictEqual({
      outcome: owned ? 'input_missing' : 'claim_lost'
    })
    expect(fail).toHaveBeenCalledExactlyOnceWith(
      runId,
      claim,
      expect.objectContaining({
        code: 'SUBMISSION_RECOVERY_INPUT_MISSING'
      })
    )
    expect(fail.mock.calls[0]?.[2].message).toMatch(/\S/)
    for (const action of [submit, complete, countUnknown]) {
      expect(action).not.toHaveBeenCalled()
    }
  }
)

test.each([
  { uncertain: true, owned: true, code: 'TIMEOUT' },
  { uncertain: true, owned: false, code: 'TIMEOUT' },
  { uncertain: false, owned: true, code: 'INVALID_INPUT' },
  { uncertain: false, owned: true, code: undefined },
  { uncertain: false, owned: false, code: 'INVALID_INPUT' }
])(
  'only unknown results spend budget (uncertain=$uncertain owned=$owned code=$code)',
  async ({ uncertain, owned, code }) => {
    const { recover, submit, complete, countUnknown, fail, classifyError } = recovery()
    const error = new Error('remote error')
    submit.mockRejectedValue(error)
    classifyError.mockReturnValue({
      uncertain,
      ...(code ? { code } : {}),
      message: 'classified detail'
    })
    countUnknown.mockResolvedValue(owned)
    fail.mockResolvedValue(owned)
    const result = await recover()
    expect(classifyError).toHaveBeenCalledExactlyOnceWith(error)
    expect(complete).not.toHaveBeenCalled()
    if (uncertain) {
      expect(countUnknown).toHaveBeenCalledExactlyOnceWith(runId, claim)
      expect(fail).not.toHaveBeenCalled()
    } else {
      expect(fail.mock.calls).toStrictEqual([
        [runId, claim, { code: code ?? null, message: 'classified detail' }]
      ])
      expect(countUnknown).not.toHaveBeenCalled()
    }
    expect(result).toStrictEqual(
      owned ? { outcome: uncertain ? 'deferred' : 'failed', error } : { outcome: 'claim_lost' }
    )
  }
)

import { expect, test, vi } from 'vitest'

import type { PublicationStepRecord } from '../../../src/review-runs/client.ts'
import { PublicationClaimLostError } from '../../../src/review-runs/publication-claim.ts'
import { runPublicationStep } from '../../../src/reviews/shared/publication-step.ts'
import { publicationStep, publicationStepStore } from '../publication-step-store.ts'

const stepKey = 'issue:summary-comment'
const claim = { runId: 'run-1', token: 'claim', stepKey }
const remote = { id: '17', url: 'https://example.test/comment/17' }

function attempt(...steps: PublicationStepRecord[]) {
  const store = publicationStepStore(steps)
  const find = vi.fn(async () => remote)
  const effect = vi.fn(async () => remote)
  const run = () =>
    runPublicationStep({ ...claim, store, find, effect, assertClaim: async () => {} })
  return { store, find, effect, run }
}

test('a missing step preserves the claim refusal without attempting or reporting a write', async () => {
  const { store, find, effect, run } = attempt(
    publicationStep('another-step', { status: 'succeeded' })
  )
  const refusal = Object.assign(new Error('Unknown step'), {
    status: 409,
    code: 'PUBLICATION_STEP_NOT_CLAIMABLE'
  })
  store.requirePublicationStepClaim.mockRejectedValue(refusal)
  await expect(run()).rejects.toBe(refusal)
  expect(store.requirePublicationStepClaim).toHaveBeenCalledExactlyOnceWith(
    'run-1',
    'claim',
    stepKey
  )
  expect(find).not.toHaveBeenCalled()
  expect(effect).not.toHaveBeenCalled()
  expect(store.failPublicationStep).not.toHaveBeenCalled()
  expect(store.completePublicationStep).not.toHaveBeenCalled()
})

test('a recorded success retains its attempt count and needs no remote lookup or write', async () => {
  const { store, find, effect, run } = attempt(
    publicationStep(stepKey, { status: 'succeeded', attempt_count: 2, remote_object_id: '17' })
  )
  expect(await run()).toStrictEqual({
    remote: { id: '17' },
    previousAttempts: 2,
    alreadySucceeded: true,
    reconciled: false
  })
  expect(store.requirePublicationStepClaim).not.toHaveBeenCalled()
  expect(find).not.toHaveBeenCalled()
  expect(effect).not.toHaveBeenCalled()
})

test('reconciliation is reported only after an exhausted step is settled', async () => {
  const { store, effect, run } = attempt(
    publicationStep(stepKey, { status: 'uncertain', attempt_count: 3 })
  )
  store.requirePublicationStepClaim.mockRejectedValue(
    Object.assign(new Error('Exhausted'), { status: 409, code: 'PUBLICATION_STEP_RETRY_EXHAUSTED' })
  )
  expect(await run()).toStrictEqual({
    remote,
    previousAttempts: 3,
    alreadySucceeded: true,
    reconciled: true
  })
  expect(store.settleExhaustedPublicationStep).toHaveBeenCalledExactlyOnceWith(
    'run-1',
    'claim',
    stepKey,
    { remote }
  )
  expect(effect).not.toHaveBeenCalled()
})

test.each([true, false])(
  'the effect succeeded and its completion was accepted=%s',
  async (accepted) => {
    const { store, run } = attempt(publicationStep(stepKey, { status: 'failed', attempt_count: 1 }))
    store.completePublicationStep.mockResolvedValue(accepted)
    if (accepted) {
      expect(await run()).toStrictEqual({
        remote,
        previousAttempts: 1,
        alreadySucceeded: false,
        reconciled: false
      })
    } else {
      await expect(run()).rejects.toThrow(PublicationClaimLostError)
    }
    expect(store.completePublicationStep).toHaveBeenCalledExactlyOnceWith(
      'run-1',
      'claim',
      stepKey,
      remote
    )
    expect(store.failPublicationStep).not.toHaveBeenCalled()
  }
)

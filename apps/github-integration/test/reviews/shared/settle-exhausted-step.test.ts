import { expect, test, vi } from 'vitest'

import { settleExhaustedStep } from '../../../src/reviews/shared/settle-exhausted-step.ts'
import { publicationStep, publicationStepStore } from '../publication-step-store.ts'

const stepKey = 'issue:summary-comment'
const remote = { id: 17, url: 'https://example.test/comment/17' }
const claim = { runId: 'run-1', token: 'claim', stepKey }
const unavailable: Error = Object.freeze(
  Object.assign(new Error('GitHub unavailable'), { status: 502 })
)

test.each([
  { found: remote, accepted: true, expected: { outcome: 'recorded', step: 'succeeded', remote } },
  { found: null, accepted: true, expected: { outcome: 'recorded', step: 'terminal_failed' } },
  { found: remote, accepted: false, expected: { outcome: 'not_owned' } },
  { found: null, accepted: false, expected: { outcome: 'not_owned' } }
])('settles $found with accepted=$accepted', async ({ found, accepted, expected }) => {
  const store = publicationStepStore([publicationStep(stepKey, { status: 'uncertain' })])
  store.settleExhaustedPublicationStep.mockResolvedValue(accepted)

  const result = await settleExhaustedStep({ ...claim, store, find: async () => found })
  expect(result).toStrictEqual(expected)
  expect(store.settleExhaustedPublicationStep).toHaveBeenCalledExactlyOnceWith(
    claim.runId,
    claim.token,
    stepKey,
    found === null ? null : { remote }
  )
  expect(store.failPublicationStep).not.toHaveBeenCalled()
})

test.each([
  { lost: 0, accepted: true, recording: 'accepted' },
  { lost: 0, accepted: false, recording: 'not_owned' },
  { lost: 1, accepted: true, recording: 'accepted' },
  { lost: 2, accepted: true, recording: 'unknown' }
])(
  'a failed lookup reports $recording after $lost lost responses',
  async ({ lost, accepted, recording }) => {
    const step = publicationStep(stepKey, {
      status: 'uncertain',
      attempt_count: 3,
      unresolved_recovery_count: 1
    })
    const store = publicationStepStore([publicationStep('issue:draft-pr'), step])
    store.failPublicationStep.mockResolvedValue(accepted)
    for (let attempt = 0; attempt < lost; attempt++) {
      store.failPublicationStep.mockRejectedValueOnce(new Error('Review Runs timed out'))
    }
    const find = vi.fn(async () => {
      // A concurrent report may advance the count while GitHub is answering.
      step.unresolved_recovery_count = 2
      throw unavailable
    })
    const result = await settleExhaustedStep({ ...claim, store, find })

    expect.assert(result.outcome === 'lookup_failed')
    expect(result.recording).toBe(recording)
    expect(result.error).toBe(unavailable)
    expect(result.expectedUnresolvedRecoveryCount).toBe(1)
    expect(find).toHaveBeenCalledOnce()
    expect(store.settleExhaustedPublicationStep).not.toHaveBeenCalled()
    const reports = store.failPublicationStep.mock.calls
    expect(reports).toHaveLength(lost === 0 ? 1 : 2)
    for (const report of reports) {
      expect(report).toStrictEqual([
        claim.runId,
        claim.token,
        stepKey,
        { code: null, message: unavailable.message },
        { retry: true, expectedUnresolvedRecoveryCount: 1 }
      ])
    }
  }
)

test('a primitive lookup error is returned unchanged without inventing a missing recovery count', async () => {
  const store = publicationStepStore([])
  const find = vi.fn<() => Promise<never>>().mockRejectedValue('lookup failed')
  const result = await settleExhaustedStep({ ...claim, store, find })
  expect.assert(result.outcome === 'lookup_failed')
  expect(result.error).toBe('lookup failed')
  expect(result.recording).toBe('accepted')
  expect(store.failPublicationStep).toHaveBeenCalledExactlyOnceWith(
    claim.runId,
    claim.token,
    stepKey,
    { code: null, message: 'lookup failed' },
    { retry: true }
  )
})

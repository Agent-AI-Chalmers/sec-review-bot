import { expect, test, vi } from 'vitest'

import { publishContextForWorkflow } from '../publish-context-fixtures.ts'
import { input_bundle, triggerStore } from './trigger-fixtures.ts'

const { PreparationClaimLostError } = await import('../../src/review-runs/preparation-claim.ts')
const { runPreparationCommand } = await import('../../src/triggers/preparation-command.ts')

function claimed() {
  const store = triggerStore()
  const prepare_review = vi.fn(async (_args: { run_id: string }) => ({ review: {}, input: {} }))
  const on_admitted = vi.fn()
  const run = () =>
    runPreparationCommand({
      store,
      admission: { workflow: 'issue-review', ingress_key: 'delivery', preparation_input: {} },
      claimed_preparation: { run_id: 'original', token: 'retry', attempt_count: 3 },
      on_admitted,
      prepare_review,
      publish_context: () => expect.unreachable('ownership must be proven first')
    })
  return { run, store, prepare_review, on_admitted }
}

test('a claimed retry retains its run, token and retry budget', async () => {
  const { run, store, prepare_review, on_admitted } = claimed()
  const failure = new Error('temporary upstream failure')
  prepare_review.mockRejectedValue(failure)
  await expect(run()).rejects.toBe(failure)
  expect(store.admitReviewRun).not.toHaveBeenCalled()
  expect(on_admitted).not.toHaveBeenCalled()
  expect(prepare_review.mock.calls[0]?.[0].run_id).toBe('original')
  expect(store.renewPreparationClaim).toHaveBeenCalledExactlyOnceWith('original', 'retry')
  expect(store.failPreparation).toHaveBeenCalledExactlyOnceWith(
    'original',
    'retry',
    { code: 'REVIEW_START_FAILED', message: failure.message },
    { retry: true, retryAfterMs: 20_000 }
  )
})

test('a selected bundle resumes submission under the current claim without preparing again', async () => {
  const { run, store, prepare_review } = claimed()
  const input = { input_bundle }
  const publish_context = publishContextForWorkflow('issue-review')
  store.listInputBundleCandidates.mockResolvedValue([
    {
      run_id: 'original',
      status: 'selected',
      digest: input_bundle.digest,
      reference: input_bundle,
      publish_context,
      input
    }
  ])
  expect(await run()).toEqual({ run_id: 'original' })
  expect(prepare_review).not.toHaveBeenCalled()
  expect(store.submitPreparedRun).toHaveBeenCalledExactlyOnceWith(
    'original',
    'retry',
    publish_context,
    input
  )
  expect(store.failPreparation).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

test('claim loss immediately before submission leaves the new owner responsible', async () => {
  const { store, run } = claimed()
  store.renewPreparationClaim.mockResolvedValueOnce(true).mockResolvedValue(false)
  await expect(run()).rejects.toBeInstanceOf(PreparationClaimLostError)
  expect(store.renewPreparationClaim).toHaveBeenCalledTimes(2)
  expect(store.submitPreparedRun).not.toHaveBeenCalled()
  expect(store.failPreparation).not.toHaveBeenCalled()
})

test('an ordinary failure after heartbeat loss cannot overwrite the new owner', async () => {
  const { store, run, prepare_review } = claimed()
  const failure = new Error('checkout failed')
  store.renewPreparationClaim.mockResolvedValueOnce(true).mockResolvedValue(false)
  prepare_review.mockImplementation(async () => {
    await vi.advanceTimersByTimeAsync(100)
    throw failure
  })
  await expect(run()).rejects.toBe(failure)
  expect(store.renewPreparationClaim).toHaveBeenCalledTimes(2)
  expect(store.failPreparation).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

import { afterEach, expect, test, vi } from 'vitest'

import { EXECUTION_API_VERSION } from '../../src/execution/execution-api-version.ts'
import type { PublicationCoordinatorStore, PublicationWork } from '../../src/review-runs/client.ts'
import { PublicationClaimLostError } from '../../src/review-runs/publication-claim.ts'
import {
  publishReviewRunsOnce,
  startPublicationCoordinator,
  withPublicationHeartbeat
} from '../../src/review-runs/publication-coordinator.ts'
import { contractFixture } from '../contract-fixtures.ts'
import { fakeApp } from '../github-app-stubs.ts'
import { fakeGitHub, githubJson } from '../github-client.ts'
import { publishContextForWorkflow } from '../publish-context-fixtures.ts'
import { publicationStep, publicationStepStore } from '../reviews/publication-step-store.ts'

const RUN_ID = '6f1c2f9e-0000-4000-8000-000000000001'
const summary = 'repository:summary-issue'
const comment = 'repository:summary-comment'

const work = {
  run_id: RUN_ID,
  workflow: 'repository-review',
  source_platform: 'github',
  connector_id: 'github-integration:test',
  publish_context: publishContextForWorkflow('repository-review'),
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
    status: 'succeeded',
    started_at: null,
    finished_at: null,
    updated_at: '2026-01-01T00:00:00.000Z'
  },
  publication: {
    status: 'publishing',
    started_at: null,
    finished_at: null,
    updated_at: '2026-01-01T00:00:00.000Z'
  },
  created_at: '2026-10-07T00:00:00.000Z',
  failure_code: null,
  failure_message: null,
  artifact_storage: null,
  notices: [],
  workflow_result: contractFixture('repository-review-result-blocked.json'),
  claim_token: 'claim-1'
} satisfies PublicationWork

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

// Vitest replaces the global setInterval. Route its node:timers cancellation
// through the same clock so a finished heartbeat cannot leak into later ticks.
vi.mock(import('node:timers'), async (original) => ({
  ...(await original()),
  clearInterval: (timer) => globalThis.clearInterval(timer)
}))

function coordinator() {
  const store = {
    ...publicationStepStore([publicationStep(summary), publicationStep(comment)]),
    connectorId: work.connector_id,
    claimNextPublication: vi
      .fn<PublicationCoordinatorStore['claimNextPublication']>()
      .mockResolvedValue(work),
    renewPublicationClaim: vi
      .fn<PublicationCoordinatorStore['renewPublicationClaim']>()
      .mockResolvedValue(true),
    publicationHeartbeatIntervalMs: async () => 60_000,
    completePublication: vi
      .fn<PublicationCoordinatorStore['completePublication']>()
      .mockResolvedValue(true),
    failPublication: vi.fn<PublicationCoordinatorStore['failPublication']>().mockResolvedValue(true)
  } satisfies PublicationCoordinatorStore
  const installation = fakeGitHub(({ method, url }) => {
    if (method === 'GET') {
      return githubJson([])
    }
    if (new URL(url).pathname.endsWith('/issues')) {
      return githubJson({ number: 11, html_url: 'https://example.test/i/11' })
    }
    return githubJson({ id: 12, html_url: 'https://example.test/comment/12' })
  })
  const { app, requests } = fakeApp({
    respond: () => githubJson({ id: 1 }),
    installationOctokit: installation.octokit
  })
  return { app, store, requests, installation }
}

test.each([
  [1500, 1500],
  [20000, 10000]
])('bounds a %i ms poll and does nothing for an empty queue', async (interval, wait) => {
  vi.stubEnv('REVIEW_RUNS_PUBLICATION_POLL_INTERVAL_MS', String(interval))
  const { app, store, requests } = coordinator()
  store.claimNextPublication.mockResolvedValue(null)
  await publishReviewRunsOnce({ app, store })
  expect(store.claimNextPublication).toHaveBeenCalledExactlyOnceWith(wait)
  expect(store.renewPublicationClaim).not.toHaveBeenCalled()
  expect(requests).toStrictEqual([])
})

test.each([
  ['issue-review', 'ISSUE_RESULT_INVALID'],
  ['pull-request-review', 'PULL_REQUEST_RESULT_INVALID'],
  ['repository-review', 'REPOSITORY_RESULT_INVALID']
] as const)(
  'a malformed stored %s result is terminal before any GitHub access',
  async (workflow, code) => {
    const { app, store, requests, installation } = coordinator()
    store.claimNextPublication.mockResolvedValue({
      ...work,
      workflow,
      publish_context: publishContextForWorkflow(workflow),
      workflow_result: { api_version: EXECUTION_API_VERSION, review_record: {} }
    })
    await publishReviewRunsOnce({ app, store })

    expect(store.failPublication).toHaveBeenCalledExactlyOnceWith(
      RUN_ID,
      'claim-1',
      { code, message: expect.any(String) as unknown },
      { retry: false }
    )
    expect(store.initializePublicationSteps).not.toHaveBeenCalled()
    expect(store.completePublication).not.toHaveBeenCalled()
    expect(requests).toStrictEqual([])
    expect(installation.requests).toStrictEqual([])
  }
)

test('completes the claimed publication only after both summary steps are recorded', async () => {
  const { app, store } = coordinator()
  await publishReviewRunsOnce({ app, store })

  expect(store.initializePublicationSteps).toHaveBeenCalledExactlyOnceWith(RUN_ID, 'claim-1', [
    summary,
    comment
  ])
  expect(store.completePublicationStep.mock.calls).toStrictEqual([
    [RUN_ID, 'claim-1', summary, { id: 11 }],
    [RUN_ID, 'claim-1', comment, { id: 12, url: 'https://example.test/comment/12' }]
  ])
  expect(store.completePublication).toHaveBeenCalledExactlyOnceWith(RUN_ID, 'claim-1')
  expect(store.completePublicationStep).toHaveBeenCalledBefore(store.completePublication)
  expect(store.failPublication).not.toHaveBeenCalled()
})

test('an unavailable initial renewal prevents all GitHub and publication writes', async () => {
  const { app, store, requests } = coordinator()
  store.renewPublicationClaim.mockRejectedValue(new Error('Review Runs unavailable'))
  await publishReviewRunsOnce({ app, store })
  expect(store.renewPublicationClaim).toHaveBeenCalledExactlyOnceWith(RUN_ID, 'claim-1')
  expect(requests).toStrictEqual([])
  expect(store.initializePublicationSteps).not.toHaveBeenCalled()
  expect(store.completePublication).not.toHaveBeenCalled()
  expect(store.failPublication).not.toHaveBeenCalled()
})

test('ownership is checked once more before reporting success', async () => {
  const { app, store } = coordinator()
  store.completePublicationStep.mockImplementation(async (_run, _token, key) => {
    if (key === comment) {
      store.renewPublicationClaim.mockResolvedValue(false)
    }
    return true
  })
  await publishReviewRunsOnce({ app, store })
  expect(store.completePublicationStep).toHaveBeenCalledTimes(2)
  expect(store.completePublication).not.toHaveBeenCalled()
  expect(store.failPublication).not.toHaveBeenCalled()
})

test.each(['completion', 'failure'])(
  'a refused step %s leaves the publication to its new owner',
  async (outcome) => {
    const { app, store } = coordinator()
    if (outcome === 'completion') {
      store.completePublicationStep.mockResolvedValueOnce(false)
    } else {
      store.completePublicationStep.mockRejectedValueOnce(new Error('Lost response'))
      store.failPublicationStep.mockResolvedValueOnce(false)
    }
    await publishReviewRunsOnce({ app, store })
    expect(store.requirePublicationStepClaim).toHaveBeenCalledExactlyOnceWith(
      RUN_ID,
      'claim-1',
      summary
    )
    expect(store.failPublicationStep).toHaveBeenCalledTimes(outcome === 'failure' ? 1 : 0)
    expect(store.completePublication).not.toHaveBeenCalled()
    expect(store.failPublication).not.toHaveBeenCalled()
  }
)

test('concurrent ownership checks share a heartbeat and a lost lease stays lost', async () => {
  const { store } = coordinator()
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const renewal = Promise.withResolvers<boolean>()
  store.renewPublicationClaim.mockResolvedValueOnce(true).mockReturnValueOnce(renewal.promise)
  const result = await withPublicationHeartbeat(store, work, async (assertOwned) => {
    await vi.advanceTimersByTimeAsync(60_000)
    expect(store.renewPublicationClaim).toHaveBeenCalledTimes(2)
    const pending = assertOwned()
    renewal.resolve(false)
    await expect(pending).rejects.toThrow(PublicationClaimLostError)
    await expect(assertOwned()).rejects.toThrow(PublicationClaimLostError)
  })
  expect(result).toBe(false)
  expect(store.renewPublicationClaim).toHaveBeenCalledTimes(2)
  expect(vi.getTimerCount()).toBe(0)
})

test('the poll loop never overlaps a claim and stop waits for its active pass', async () => {
  const { app, store } = coordinator()
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const pending = Promise.withResolvers<null>()
  const started = Promise.withResolvers<void>()
  store.claimNextPublication.mockImplementation(async () => {
    started.resolve()
    return await pending.promise
  })
  const loop = startPublicationCoordinator({ app, store, intervalMs: 1000 })
  await started.promise
  expect(store.claimNextPublication).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(3000)
  const stopped = vi.fn()
  const stopping = loop.stop().then(stopped)
  await vi.advanceTimersByTimeAsync(1000)
  expect(stopped).not.toHaveBeenCalled()
  pending.resolve(null)
  await stopping
  await vi.advanceTimersByTimeAsync(1000)
  expect(store.claimNextPublication).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
})

test.each([summary, 'repository:delivery:delivery-1'])(
  'a refused settlement for %s concludes with the original exhaustion error',
  async (key) => {
    const { app, store, installation } = coordinator()
    if (key !== summary) {
      store.claimNextPublication.mockResolvedValue({
        ...work,
        workflow_result: contractFixture('repository-review-result.json')
      })
    }
    store.listPublicationSteps.mockResolvedValue([
      publicationStep(key, { status: 'uncertain', attempt_count: 3 })
    ])
    const code = 'PUBLICATION_STEP_RETRY_EXHAUSTED'
    store.requirePublicationStepClaim.mockRejectedValue(
      Object.assign(new Error('no attempts left'), { code, status: 409 })
    )
    store.settleExhaustedPublicationStep.mockResolvedValue(false)
    await publishReviewRunsOnce({ app, store })

    expect(store.initializePublicationSteps).toHaveBeenCalledExactlyOnceWith(
      RUN_ID,
      'claim-1',
      key === summary ? [summary, comment] : [key, summary, comment]
    )
    expect(store.settleExhaustedPublicationStep).toHaveBeenCalledExactlyOnceWith(
      RUN_ID,
      'claim-1',
      key,
      null
    )
    expect(store.failPublicationStep).not.toHaveBeenCalled()
    expect(store.completePublication).not.toHaveBeenCalled()
    expect(store.failPublication).toHaveBeenCalledExactlyOnceWith(
      RUN_ID,
      'claim-1',
      { code, message: 'no attempts left' },
      { retry: false }
    )
    expect(installation.requests.map(({ method }) => method)).toStrictEqual(['GET'])
  }
)

test('a refused completion names only the steps that kept the publication incomplete', async () => {
  const { app, store } = coordinator()
  store.completePublication.mockResolvedValue(false)
  store.listPublicationSteps.mockResolvedValue([
    publicationStep(summary, { status: 'succeeded', remote_object_id: '1' }),
    publicationStep(comment, { status: 'succeeded', remote_object_id: '2' }),
    publicationStep('repository:delivery:gone', {
      status: 'uncertain',
      failure_code: 'GITHUB_TIMEOUT'
    })
  ])
  await publishReviewRunsOnce({ app, store })
  expect(store.failPublication).toHaveBeenCalledExactlyOnceWith(
    RUN_ID,
    'claim-1',
    {
      code: 'PUBLICATION_STEPS_INCOMPLETE',
      message: expect.stringContaining(
        'repository:delivery:gone (uncertain, GITHUB_TIMEOUT)'
      ) as unknown
    },
    { retry: false }
  )
  const message = store.failPublication.mock.calls[0]?.[2].message
  expect(message).not.toContain(summary)
  expect(message).not.toContain(comment)
})

test.each(['disconnected', 'pending', 'unreadable'] as const)(
  'a refused conclusion reports who takes over when steps are %s',
  async (status) => {
    const { app, store } = coordinator()
    using log = vi.spyOn(console, 'log').mockImplementation(() => {})
    store.completePublication.mockResolvedValue(false)
    store.failPublication.mockImplementation(async () => {
      if (status === 'unreadable') {
        store.listPublicationSteps.mockRejectedValue(new Error('Review Runs unreachable'))
      } else {
        store.listPublicationSteps.mockResolvedValue([
          publicationStep('repository:delivery:gone', { status })
        ])
      }
      return false
    })
    await publishReviewRunsOnce({ app, store })
    expect(store.failPublication).toHaveBeenCalledOnce()
    if (status === 'disconnected') {
      expect(log).toHaveBeenCalledWith(
        expect.stringMatching(/review_publication_left_for_operator.*repository:delivery:gone/)
      )
      expect(log).not.toHaveBeenCalledWith(expect.stringContaining('review_publication_claim_lost'))
    } else {
      expect(log).toHaveBeenCalledWith(expect.stringContaining('review_publication_claim_lost'))
      expect(log).not.toHaveBeenCalledWith(
        expect.stringContaining('review_publication_left_for_operator')
      )
    }
    if (status === 'unreadable') {
      expect(log).toHaveBeenCalledWith(
        expect.stringMatching(/review_publication_refusal_unexplained.*Review Runs unreachable/)
      )
    }
  }
)

test('a refused failure report keeps the original diagnosis and identifies the parked step', async () => {
  const { app, store } = coordinator()
  using errors = vi.spyOn(console, 'error').mockImplementation(() => {})
  using log = vi.spyOn(console, 'log').mockImplementation(() => {})
  store.initializePublicationSteps.mockRejectedValue(new Error('502 Bad Gateway'))
  store.failPublication.mockResolvedValue(false)
  store.listPublicationSteps.mockResolvedValue([
    publicationStep(summary, { status: 'disconnected' })
  ])
  await publishReviewRunsOnce({ app, store })
  expect(store.failPublication).toHaveBeenCalledExactlyOnceWith(
    RUN_ID,
    'claim-1',
    { code: null, message: '502 Bad Gateway' },
    { retry: true }
  )
  expect(errors).toHaveBeenCalledWith(
    expect.stringMatching(/review_publication_failed.*502 Bad Gateway/)
  )
  expect(log).toHaveBeenCalledWith(
    expect.stringMatching(/review_publication_left_for_operator.*repository:summary-issue/)
  )
})

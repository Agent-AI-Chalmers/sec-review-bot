import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import type {
  PreparationCoordinatorStore,
  RunNoticeCoordinatorStore,
  RunNoticeWork
} from '../../src/review-runs/client.ts'
import {
  prepareReviewRunsOnce,
  startPreparationCoordinator
} from '../../src/review-runs/preparation-coordinator.ts'
import { parsePullRequestPreparationInput } from '../../src/review-runs/preparation-input.ts'
import type { PreparationWork } from '../../src/review-runs/review-runs-api.generated.ts'
import {
  deliverRunNoticeOnce,
  startRunNoticeCoordinator
} from '../../src/review-runs/run-notice-coordinator.ts'
import * as issues from '../../src/reviews/issues/prepare-review.ts'
import * as pullRequests from '../../src/reviews/pull-requests/prepare-review.ts'
import * as repositories from '../../src/reviews/repositories/prepare-review.ts'
import { fakeApp } from '../github-app-stubs.ts'
import { fakeGitHub, githubJson, type RecordedRequest } from '../github-client.ts'
import { inputBundlePublicationStore } from '../input-bundle-publication-store.ts'
import { issueInput, prInput, trusted_default_branch } from './preparation-fixtures.ts'

// Both coordinators cancel global intervals via node:timers.
vi.mock(import('node:timers'), async (original) => ({
  ...(await original()),
  clearInterval: (timer) => globalThis.clearInterval(timer)
}))

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
})
afterEach(() => {
  vi.useRealTimers()
})

const reference = { owner_login: 'octo', repo_name: 'example', pr_number: 7 }
const scan = { kind: 'github_repository_review', verified_repository: 'octo/example' }
const notice: RunNoticeWork = {
  run_id: 'run-1',
  notice_id: 'notice-2',
  claim_token: 'notice-token',
  input: scan,
  axis: 'preparation',
  reason_code: 'PREPARATION_RETRY_EXHAUSTED',
  kind: 'failure'
}

function noticeStore(input: RunNoticeWork['input']) {
  return {
    claimNextRunNotice: vi
      .fn<RunNoticeCoordinatorStore['claimNextRunNotice']>()
      .mockResolvedValue(null)
      .mockResolvedValueOnce({ ...notice, input }),
    renewRunNoticeClaim: vi
      .fn<RunNoticeCoordinatorStore['renewRunNoticeClaim']>()
      .mockResolvedValue(true),
    runNoticeHeartbeatIntervalMs: async () => 100,
    completeRunNotice: vi
      .fn<(id: string, token: string, ...result: [false] | [true, string]) => Promise<boolean>>()
      .mockResolvedValue(true)
  } satisfies RunNoticeCoordinatorStore
}

const comment = { id: 9, html_url: 'https://example.test/comment/9' }

function reply({ method, url }: RecordedRequest) {
  const path = new URL(url).pathname
  if (path.endsWith('/comments')) {
    return githubJson(method === 'GET' ? [] : comment)
  }
  if (path.endsWith('/issues')) {
    return githubJson([
      { number: 77, title: '[sec-review-bot] Repository Security Review Summary' }
    ])
  }
  return githubJson({ full_name: 'octo/example' })
}

function installed(respond: Parameters<typeof fakeGitHub>[0] = reply) {
  const client = fakeGitHub(respond)
  const { app, requests } = fakeApp({
    respond: () => githubJson({ id: 42 }),
    installationOctokit: client.octokit
  })
  return { app, requests, client }
}

test.each([
  ['reference', { kind: 'github_pull_request_review', pr_reference: reference }, 7],
  ['snapshot', prInput(), 7],
  ['issue', issueInput(), 1],
  ['repository summary', scan, 77]
] as const)(
  'routes a failure to the %s with its durable notice marker',
  async (_, input, number) => {
    const { app, requests, client } = installed()
    const store = noticeStore(input)
    expect(await deliverRunNoticeOnce({ app, store })).toBe(true)
    expect(requests.map((r) => new URL(r.url).pathname)).toEqual([
      '/repos/octo/example/installation'
    ])
    const path = '/repos/octo/example/issues/' + number + '/comments'
    expect(client.requests.map((r) => [r.method, new URL(r.url).pathname])).toEqual([
      ['GET', '/repos/octo/example'],
      ...(number === 77 ? [['GET', '/repos/octo/example/issues']] : []),
      ['GET', path],
      ['POST', path]
    ])
    const posted = client.requests.at(-1)?.body
    expect.assert(typeof posted === 'object' && posted !== null && 'body' in posted)
    for (const value of [
      '<!-- sec-review-notice:notice-2 -->',
      'run-1',
      'PREPARATION_RETRY_EXHAUSTED'
    ]) {
      expect(posted.body).toContain(value)
    }
    expect(store.completeRunNotice.mock.calls).toEqual([
      ['notice-2', 'notice-token', true, comment.html_url]
    ])
    expect(vi.getTimerCount()).toBe(0)
  }
)

// Claims are per connector. A worker without the installation would conclude another
// worker's notice, so every replica polling this outbox needs installation access.
test.each([404, 503])(
  'installation failure %i leaves only transient errors for redelivery',
  async (status) => {
    const { app, requests } = fakeApp({
      respond: () => githubJson({ message: 'unavailable' }, status)
    })
    const store = noticeStore(scan)
    expect(await deliverRunNoticeOnce({ app, store })).toBe(true)
    expect(store.claimNextRunNotice).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(1)
    expect(store.completeRunNotice.mock.calls).toEqual(
      status === 404 ? [['notice-2', 'notice-token', false]] : []
    )
    expect(vi.getTimerCount()).toBe(0)
  }
)

test.each([{}, { pr_reference: { ...reference, owner_login: ' ' } }])(
  'undeliverable notice %o concludes before installation lookup',
  async (input) => {
    const { app, requests } = fakeApp()
    const store = noticeStore(input)
    expect(await deliverRunNoticeOnce({ app, store })).toBe(true)
    expect(requests).toEqual([])
    expect(store.completeRunNotice.mock.calls).toEqual([['notice-2', 'notice-token', false]])
  }
)

test.each(['initial', 'before write'])(
  'claim loss at %s prevents both posting and completion',
  async (step) => {
    const { app, requests, client } = installed()
    const store = noticeStore(issueInput())
    if (step === 'before write') {
      store.renewRunNoticeClaim.mockResolvedValueOnce(true)
    }
    store.renewRunNoticeClaim.mockResolvedValue(false)
    expect(await deliverRunNoticeOnce({ app, store })).toBe(true)
    expect(store.renewRunNoticeClaim).toHaveBeenCalledWith('notice-2', 'notice-token')
    expect(requests).toHaveLength(step === 'initial' ? 0 : 1)
    expect(client.requests.map((r) => r.method)).toEqual(step === 'initial' ? [] : ['GET', 'GET'])
    expect(store.completeRunNotice).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  }
)

test('a heartbeat lost during the write prevents a stale completion', async () => {
  const store = noticeStore(issueInput())
  const { app, client } = installed(async (request) => {
    if (request.method === 'POST') {
      store.renewRunNoticeClaim.mockResolvedValue(false)
      await vi.advanceTimersByTimeAsync(100)
    }
    return reply(request)
  })
  expect(await deliverRunNoticeOnce({ app, store })).toBe(true)
  expect(client.requests.map((r) => r.method)).toEqual(['GET', 'GET', 'POST'])
  expect(store.completeRunNotice).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

const work: PreparationWork = {
  run_id: 'run-3',
  workflow: 'issue-review',
  input_version: 'v1',
  input: issueInput(),
  attempt_count: 3,
  claim_token: 'preparation-token'
}

function preparationStore(overrides: Partial<PreparationWork> = {}) {
  return {
    ...inputBundlePublicationStore(),
    claimNextPreparation: vi
      .fn<PreparationCoordinatorStore['claimNextPreparation']>()
      .mockResolvedValue(null)
      .mockResolvedValueOnce({ ...work, ...overrides }),
    admitReviewRun: vi.fn<PreparationCoordinatorStore['admitReviewRun']>(),
    submitPreparedRun: vi.fn<PreparationCoordinatorStore['submitPreparedRun']>(),
    checkpointPreparationInput: vi
      .fn<PreparationCoordinatorStore['checkpointPreparationInput']>()
      .mockResolvedValue(undefined),
    renewPreparationClaim: vi
      .fn<PreparationCoordinatorStore['renewPreparationClaim']>()
      .mockResolvedValue(true),
    preparationHeartbeatIntervalMs: async () => 60_000,
    failPreparation: vi
      .fn<PreparationCoordinatorStore['failPreparation']>()
      .mockResolvedValue({ retry_scheduled: false })
  } satisfies PreparationCoordinatorStore
}

test.each([
  ['missing issue', { input: { ...issueInput(), issue: { issue_number: 1 } } }],
  [
    'malformed author',
    { input: { ...issueInput(), issue: { ...issueInput().issue, issue_author: 12 } } }
  ],
  [
    'missing trusted SHA',
    { input: { ...issueInput(), trusted_default_branch: { default_branch: 'main' } } }
  ],
  ['unknown version', { input_version: 'v2' }],
  ['wrong workflow', { workflow: 'pull-request-review' }]
] as const)('rejects %s before GitHub work without scheduling a retry', async (_, changes) => {
  const { app, requests } = fakeApp()
  const store = preparationStore(changes)
  expect(await prepareReviewRunsOnce({ app, store })).toBe(true)
  expect(requests).toEqual([])
  expect(store.renewPreparationClaim).not.toHaveBeenCalled()
  expect(store.failPreparation.mock.calls).toMatchObject([
    ['run-3', 'preparation-token', { code: 'PREPARATION_RECOVERY_FAILED' }, { retry: false }]
  ])
})

test.each([false, true])(
  'a transient installation failure uses the stored attempt, claim fenced %s',
  async (fenced) => {
    const { app, requests } = fakeApp({
      respond: () => githubJson({ message: 'unavailable' }, 503)
    })
    const store = preparationStore()
    if (fenced) {
      store.failPreparation.mockRejectedValue(new Error('another owner'))
    }
    expect(await prepareReviewRunsOnce({ app, store })).toBe(true)
    expect(requests).toHaveLength(1)
    expect(store.failPreparation.mock.calls).toMatchObject([
      [
        'run-3',
        'preparation-token',
        { code: 'PREPARATION_RECOVERY_FAILED' },
        { retry: true, retryAfterMs: 20_000 }
      ]
    ])
    expect(await prepareReviewRunsOnce({ app, store })).toBe(false)
  }
)

test('issue recovery forwards the captured manual policy under the original claim', async () => {
  const { app, client } = installed()
  const store = preparationStore()
  const prepare = vi
    .spyOn(issues, 'prepareIssueReview')
    .mockRejectedValue(new Error('preparation interrupted'))
  expect(await prepareReviewRunsOnce({ app, store })).toBe(true)
  expect(prepare).toHaveBeenCalledExactlyOnceWith({
    octokit: client.octokit,
    run_id: 'run-3',
    issue: issueInput().issue,
    trusted_default_branch,
    event_type: 'manual_review',
    review_objective: 'repair',
    test_changes: 'deny',
    open_pr: true
  })
  expect(store.admitReviewRun).not.toHaveBeenCalled()
  expect(store.renewPreparationClaim).toHaveBeenCalledWith('run-3', 'preparation-token')
  expect(store.failPreparation).toHaveBeenCalledWith(
    'run-3',
    'preparation-token',
    expect.objectContaining({ code: 'REVIEW_START_FAILED' }),
    { retry: true, retryAfterMs: 20_000 }
  )
})

test('snapshot recovery prepares the admitted push window without re-reading the PR', async () => {
  const { app, client } = installed()
  const input = prInput()
  const store = preparationStore({ workflow: 'pull-request-review', input })
  const prepare = vi
    .spyOn(pullRequests, 'preparePullRequestReview')
    .mockRejectedValue(new Error('stop after resolution'))
  expect(await prepareReviewRunsOnce({ app, store })).toBe(true)
  expect(prepare).toHaveBeenCalledExactlyOnceWith({
    octokit: client.octokit,
    run_id: 'run-3',
    pr: input.pr,
    trusted_default_branch,
    event_type: 'synchronize',
    test_changes: null
  })
  expect(store.admitReviewRun).not.toHaveBeenCalled()
  expect(store.checkpointPreparationInput).not.toHaveBeenCalled()
  expect(client.requests).toEqual([])
})

test('reference recovery checkpoints the resolved PR before handing it to preparation', async () => {
  const input = {
    kind: 'github_pull_request_review',
    pr_reference: reference,
    trusted_default_branch,
    event_type: 'manual_review',
    test_changes: 'deny'
  }
  const store = preparationStore({ workflow: 'pull-request-review', input })
  const resolve = vi.fn(() =>
    githubJson({
      number: 7,
      title: 'Resolved PR',
      base: { ref: 'main', sha: 'base' },
      head: { ref: 'topic', sha: 'captured-head' }
    })
  )
  const { app, client } = installed(resolve)
  const prepare = vi
    .spyOn(pullRequests, 'preparePullRequestReview')
    .mockRejectedValue(new Error('stop after checkpoint'))
  expect(await prepareReviewRunsOnce({ app, store })).toBe(true)
  expect(client.requests.map((r) => [r.method, new URL(r.url).pathname])).toEqual([
    ['GET', '/repos/octo/example/pulls/7']
  ])
  expect(store.renewPreparationClaim).toHaveBeenCalledBefore(resolve)
  expect(resolve).toHaveBeenCalledBefore(store.checkpointPreparationInput)
  expect(store.checkpointPreparationInput).toHaveBeenCalledExactlyOnceWith(
    'run-3',
    'preparation-token',
    expect.any(Object)
  )
  expect(store.checkpointPreparationInput).toHaveBeenCalledBefore(prepare)
  const checkpoint = parsePullRequestPreparationInput(
    store.checkpointPreparationInput.mock.calls[0]?.[2]
  )
  expect(checkpoint.pr_reference).toBeUndefined()
  expect(checkpoint.pr?.head_sha).toBe('captured-head')
  expect(checkpoint.test_changes).toBe('deny')
  expect(prepare).toHaveBeenCalledExactlyOnceWith({
    octokit: client.octokit,
    run_id: 'run-3',
    pr: checkpoint.pr,
    trusted_default_branch,
    event_type: 'manual_review',
    test_changes: 'deny'
  })
})

test('repository recovery retains the admitted scan target and claim', async () => {
  const { app, client } = installed()
  const payload = {
    repo_full_name: 'octo/example',
    target_branch: 'release',
    event_type: 'manual',
    scan_mode: 'full',
    test_changes: 'deny',
    correlation_id: 'request-1'
  }
  const store = preparationStore({ workflow: 'repository-review', input: { ...scan, payload } })
  const prepare = vi
    .spyOn(repositories, 'prepareRepositoryReview')
    .mockRejectedValue(new Error('stop after resolution'))
  expect(await prepareReviewRunsOnce({ app, store })).toBe(true)
  expect(store.admitReviewRun).not.toHaveBeenCalled()
  expect(store.renewPreparationClaim).toHaveBeenCalledWith('run-3', 'preparation-token')
  expect(prepare).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      octokit: client.octokit,
      run_id: 'run-3',
      repo_full_name: 'octo/example',
      target_branch: 'release',
      event_type: 'manual',
      scan_mode: 'full',
      test_changes: 'deny'
    })
  )
})

test.each(['preparation', 'notice'])(
  '%s drains queued work, serializes polls and waits for shutdown',
  async (kind) => {
    const { app } = fakeApp()
    const prep = preparationStore({ input: {} })
    const notices = noticeStore({})
    const held = Promise.withResolvers<void>()
    const isPreparation = kind === 'preparation'
    const claim = isPreparation ? prep.claimNextPreparation : notices.claimNextRunNotice
    const coordinator = isPreparation
      ? startPreparationCoordinator({ app, store: prep, intervalMs: 10 })
      : startRunNoticeCoordinator({ app, store: notices, intervalMs: 10 })

    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(claim).toHaveBeenCalledTimes(2)
      prep.claimNextPreparation.mockResolvedValueOnce({ ...work, input: {} })
      notices.claimNextRunNotice.mockResolvedValueOnce({ ...notice, input: {} })
      prep.failPreparation.mockImplementationOnce(async () => {
        await held.promise
        return { retry_scheduled: false }
      })
      notices.completeRunNotice.mockImplementationOnce(async () => {
        await held.promise
        return true
      })
      await vi.advanceTimersByTimeAsync(30)
      expect(claim).toHaveBeenCalledTimes(3)
      const stopped = vi.fn()
      const stopping = coordinator.stop().then(stopped)
      await vi.advanceTimersByTimeAsync(0)
      expect(stopped).not.toHaveBeenCalled()
      held.resolve()
      await stopping
      expect(vi.getTimerCount()).toBe(0)
      expect(claim).toHaveBeenCalledTimes(3)
    } finally {
      held.resolve()
      await coordinator.stop()
    }
  }
)

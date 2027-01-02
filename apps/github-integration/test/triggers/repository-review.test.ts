import { expect, test, vi } from 'vitest'

import { EXECUTION_API_VERSION } from '../../src/execution/execution-api-version.ts'
import type { RepositoryReviewInput } from '../../src/execution/input.ts'
import { SetupDeclarationError } from '../../src/github/setup-declaration.ts'
import { ReviewRunsSubmissionError } from '../../src/review-runs/client.ts'
import type { prepareRepositoryReview } from '../../src/reviews/repositories/prepare-review.ts'
import { fakeApp } from '../github-app-stubs.ts'
import { fakeGitHub, githubJson } from '../github-client.ts'
import { admission, expectPublished, input_bundle, triggerStore } from './trigger-fixtures.ts'

const {
  dispatchRepositoryReview,
  resolveRepositoryReviewDispatch,
  RepositoryReviewDispatchValidationError
} = await import('../../src/triggers/repository-review.ts')
const { PreparationClaimLostError } = await import('../../src/review-runs/preparation-claim.ts')
const repo = {
  owner_login: 'octo',
  repo_name: 'example',
  repo_full_name: 'octo/example',
  default_branch: 'main'
}
const payload = {
  repo_full_name: 'octo/example',
  target_branch: 'main',
  event_type: 'manual',
  scan_mode: 'incremental',
  head_sha: 'bbbbbbbb',
  base_sha: 'aaaaaaaa',
  test_changes: 'deny',
  correlation_id: 'actions-1'
} as const
const target = {
  target_branch: 'main',
  scan_mode: 'incremental' as const,
  head_sha: 'b'.repeat(40),
  base_sha: 'a'.repeat(40)
}
const input = {
  api_version: EXECUTION_API_VERSION,
  input_bundle,
  review_intent: { objective: 'audit', test_changes: 'deny' },
  scan_target: { ...target, default_branch: 'main', event_type: 'manual', commit_shas: [] },
  scan_scope: { paths_ignore: [], incremental_changed_files: [] }
} satisfies RepositoryReviewInput
const retry = { run_id: 'existing', token: 'current', attempt_count: 3 }

function setup() {
  const client = fakeGitHub(({ url }) => {
    const path = new URL(url).pathname
    if (path.endsWith('/branches/main')) {
      return githubJson({ commit: { sha: target.head_sha } })
    }
    if (path.endsWith('/commits')) {
      return githubJson([{ sha: target.base_sha }])
    }
    if (path.includes('/commits/')) {
      return githubJson({
        sha: path.endsWith(payload.base_sha) ? target.base_sha : target.head_sha
      })
    }
    return githubJson({ message: 'not found' }, 404)
  })
  const { app, requests } = fakeApp({
    respond: () => githubJson({ id: 1 }),
    installationOctokit: client.octokit
  })
  const store = triggerStore()
  const on_admitted = vi.fn()
  const prepare_review = vi.fn<typeof prepareRepositoryReview>().mockResolvedValue({
    review: {
      repo,
      run_id: 'run',
      workspace_ref: target.head_sha,
      scan_target: input.scan_target,
      workflow: 'repository-review',
      event_type: 'manual'
    },
    input
  })
  const args = {
    app,
    payload,
    verified_repository: 'octo/example',
    on_admitted,
    deps: { store, prepare_review }
  }
  return { client, requests, store, on_admitted, prepare_review, args }
}

test.each([
  ['0 3 * * 1', '2026-05-25'],
  ['0 3 * * *', '2026-05-31'],
  ['0 3 */3 * *', '2026-05-29'],
  ['0 3 1 * *', '2026-05-01']
])(
  'scheduled scan %s resolves the last commit before %s from the branch head',
  async (schedule, date) => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-06-01T03:00:00Z'))
    const { client } = setup()
    const result = await resolveRepositoryReviewDispatch({
      octokit: client.octokit,
      payload: {
        repo_full_name: 'octo/example',
        target_branch: 'main',
        event_type: 'scheduled',
        schedule,
        correlation_id: 'scheduled-1'
      }
    })
    expect(result).toEqual({
      repo_full_name: 'octo/example',
      ...target,
      event_type: 'scheduled',
      correlation_id: 'scheduled-1',
      test_changes: null
    })
    const urls = client.requests.map((r) => new URL(r.url))
    expect(urls.map((u) => u.pathname)).toEqual([
      '/repos/octo/example/branches/main',
      '/repos/octo/example/commits'
    ])
    expect(Object.fromEntries(urls[1]!.searchParams)).toEqual({
      sha: target.head_sha,
      until: date + 'T03:00:00.000Z',
      per_page: '1'
    })
  }
)

test('a dispatch without an event or scan mode defaults to a manual full scan', async () => {
  const { client } = setup()
  const result = await resolveRepositoryReviewDispatch({
    octokit: client.octokit,
    payload: { repo_full_name: 'octo/example', target_branch: 'main', correlation_id: 'actions-1' }
  })
  expect(result).toMatchObject({ event_type: 'manual', scan_mode: 'full', base_sha: null })
})

test('manual dispatch persists the original request and submits the fully resolved window', async () => {
  const { args, store, requests, client, on_admitted, prepare_review } = setup()
  expect(await dispatchRepositoryReview(args)).toEqual({ run_id: 'run', replayed: false })
  expect(store.admitReviewRun).toHaveBeenCalledExactlyOnceWith({
    workflow: 'repository-review',
    publish_context: {},
    ingress_kind: 'github_actions_dispatch',
    ingress_key: 'octo/example:actions-1',
    preparation_input_version: 'v1',
    preparation_input: {
      kind: 'github_repository_review',
      payload,
      verified_repository: 'octo/example'
    }
  })
  expect(on_admitted).toHaveBeenCalledExactlyOnceWith({
    run_id: 'run',
    status: 'pending',
    replayed: false
  })
  expect(on_admitted).toHaveBeenCalledBefore(store.renewPreparationClaim)
  expect(requests.map((r) => new URL(r.url).pathname)).toEqual(['/repos/octo/example/installation'])
  expect(prepare_review).toHaveBeenCalledExactlyOnceWith({
    octokit: client.octokit,
    run_id: 'run',
    ...payload,
    ...target
  })
  expect(store.listInputBundleCandidates).toHaveBeenCalledBefore(prepare_review)
  await expectPublished(
    store,
    { repo, workspace_ref: target.head_sha, scan_target: target, event_type: 'manual' },
    input
  )
})

test('dispatch replay ends at admission with the existing run status', async () => {
  const { args, store, requests, on_admitted, prepare_review } = setup()
  store.admitReviewRun.mockResolvedValue(admission('repository-review', false))
  expect(await dispatchRepositoryReview(args)).toEqual({ run_id: 'run', replayed: true })
  expect(on_admitted).toHaveBeenCalledExactlyOnceWith({
    run_id: 'run',
    status: 'running',
    replayed: true
  })
  expect(store.renewPreparationClaim).not.toHaveBeenCalled()
  expect(requests).toEqual([])
  expect(prepare_review).not.toHaveBeenCalled()
  expect(store.submitPreparedRun).not.toHaveBeenCalled()
})

test('new work requires a preparation token before contacting GitHub', async () => {
  const { args, store, requests } = setup()
  store.admitReviewRun.mockResolvedValue({
    ...admission('repository-review'),
    preparation_token: null
  })
  await expect(dispatchRepositoryReview(args)).rejects.toThrow(/claim/)
  expect(store.renewPreparationClaim).not.toHaveBeenCalled()
  expect(requests).toEqual([])
})

test.each([
  { scan_mode: 'sometimes' },
  { base_sha: null },
  { head_sha: payload.base_sha },
  { correlation_id: 'x'.repeat(129) }
])('rejects invalid dispatch %o before admission', async (changes) => {
  const { args, store, requests, on_admitted } = setup()
  await expect(
    dispatchRepositoryReview({ ...args, payload: { ...payload, ...changes } })
  ).rejects.toBeInstanceOf(RepositoryReviewDispatchValidationError)
  expect(store.admitReviewRun).not.toHaveBeenCalled()
  expect(store.failPreparation).not.toHaveBeenCalled()
  expect(on_admitted).not.toHaveBeenCalled()
  expect(requests).toEqual([])
})

test('two distinct refs resolving to the same commit conclude the admitted attempt', async () => {
  const { args, store, prepare_review } = setup()
  await expect(
    dispatchRepositoryReview({ ...args, payload: { ...payload, base_sha: 'bbbbbbb' } })
  ).rejects.toBeInstanceOf(RepositoryReviewDispatchValidationError)
  expect(store.failPreparation).toHaveBeenCalledExactlyOnceWith(
    'run',
    'claim',
    expect.objectContaining({ code: 'REVIEW_PREPARATION_FAILED' }),
    { retry: false }
  )
  expect(prepare_review).not.toHaveBeenCalled()
  expect(store.submitPreparedRun).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

test('a lookup error stays attached to its run with a retryable resolution failure', async () => {
  const { args, store, prepare_review } = setup()
  const failure = new Error('lookup failed')
  const resolve_dispatch = vi
    .fn<typeof resolveRepositoryReviewDispatch>()
    .mockRejectedValue(failure)
  await expect(
    dispatchRepositoryReview({ ...args, deps: { ...args.deps, resolve_dispatch } })
  ).rejects.toSatisfy(
    (e: unknown) =>
      e instanceof RepositoryReviewDispatchValidationError && e.message === failure.message
  )
  expect(store.failPreparation).toHaveBeenCalledExactlyOnceWith(
    'run',
    'claim',
    { code: 'REVIEW_PREPARATION_FAILED', message: failure.message },
    { retry: true, retryAfterMs: 5000 }
  )
  expect(prepare_review).not.toHaveBeenCalled()
})

test.each([new SetupDeclarationError('bad setup'), new Error('bundle preparation failed')])(
  'records preparation failure %s against the owner',
  async (error) => {
    const { args, store, prepare_review } = setup()
    prepare_review.mockRejectedValue(error)
    await expect(dispatchRepositoryReview(args)).rejects.toBe(error)
    const invalid = error instanceof SetupDeclarationError
    expect(store.failPreparation).toHaveBeenCalledExactlyOnceWith(
      'run',
      'claim',
      {
        code: invalid ? 'SETUP_DECLARATION_INVALID' : 'REVIEW_START_FAILED',
        message: error.message
      },
      invalid ? { retry: false } : { retry: true, retryAfterMs: 5000 }
    )
    expect(store.submitPreparedRun).not.toHaveBeenCalled()
  }
)

test('an uncertain submission remains available for recovery', async () => {
  const { args, store } = setup()
  const error = new ReviewRunsSubmissionError('response lost', 'SUBMISSION_STATE_UNCERTAIN')
  store.submitPreparedRun.mockRejectedValue(error)
  await expect(dispatchRepositoryReview(args)).rejects.toBe(error)
  expect(store.submitPreparedRun).toHaveBeenCalledOnce()
  expect(store.failPreparation).not.toHaveBeenCalled()
})

test('storage failure while recovering retries the original attempt before any GitHub work', async () => {
  const { store, args, requests, prepare_review, on_admitted } = setup()
  const error = new Error('storage unavailable')
  store.listInputBundleCandidates.mockRejectedValue(error)
  await expect(dispatchRepositoryReview({ ...args, claimed_preparation: retry })).rejects.toSatisfy(
    (e: unknown) =>
      e instanceof RepositoryReviewDispatchValidationError && e.message === error.message
  )
  expect(store.admitReviewRun).not.toHaveBeenCalled()
  expect(on_admitted).not.toHaveBeenCalled()
  expect(store.listInputBundleCandidates).toHaveBeenCalledExactlyOnceWith('existing', 'current')
  expect(store.failPreparation).toHaveBeenCalledExactlyOnceWith(
    'existing',
    'current',
    { code: 'REVIEW_PREPARATION_FAILED', message: error.message },
    { retry: true, retryAfterMs: 20_000 }
  )
  expect(requests).toEqual([])
  expect(prepare_review).not.toHaveBeenCalled()
  expect(store.submitPreparedRun).not.toHaveBeenCalled()
})

test.each(['during preparation', 'at publication'])(
  'a claim lost %s prevents submission and failure writes',
  async (when) => {
    const { store, args, prepare_review } = setup()
    const error = new Error('interrupted')
    store.renewPreparationClaim.mockResolvedValueOnce(true).mockResolvedValue(false)
    if (when === 'during preparation') {
      prepare_review.mockImplementation(async () => {
        await vi.advanceTimersByTimeAsync(100)
        throw error
      })
      await expect(dispatchRepositoryReview(args)).rejects.toBe(error)
    } else {
      await expect(dispatchRepositoryReview(args)).rejects.toBeInstanceOf(PreparationClaimLostError)
    }
    expect(store.renewPreparationClaim).toHaveBeenCalledTimes(2)
    expect(store.reserveInputBundleCandidate).not.toHaveBeenCalled()
    expect(store.submitPreparedRun).not.toHaveBeenCalled()
    expect(store.failPreparation).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  }
)

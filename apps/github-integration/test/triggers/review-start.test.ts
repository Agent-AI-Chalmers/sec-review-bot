import { expect, test, vi } from 'vitest'

import { EXECUTION_API_VERSION } from '../../src/execution/execution-api-version.ts'
import type { IssueReviewInput, PullRequestReviewInput } from '../../src/execution/input.ts'
import { SetupDeclarationError } from '../../src/github/setup-declaration.ts'
import { ReviewRunsSubmissionError } from '../../src/review-runs/client.ts'
import {
  parseIssuePreparationInput,
  parsePullRequestPreparationInput
} from '../../src/review-runs/preparation-input.ts'
import type { prepareIssueReview } from '../../src/reviews/issues/prepare-review.ts'
import type { preparePullRequestReview } from '../../src/reviews/pull-requests/prepare-review.ts'
import { unusedGitHub } from '../github-client.ts'
import { issueInput, prInput, trusted_default_branch } from '../review-runs/preparation-fixtures.ts'
import { admission, expectPublished, input_bundle, triggerStore } from './trigger-fixtures.ts'

const { startIssueReviewCommand } = await import('../../src/triggers/issue-review.ts')
const { startPullRequestReviewCommand } = await import('../../src/triggers/pull-request-review.ts')

const { issue } = issueInput()
const pr = prInput().pr!
const pr_reference = { owner_login: 'octo', repo_name: 'example', pr_number: 7 }
const repo = { owner: 'octo', repo: 'example', repo_full_name: 'octo/example' }
const prepared = {
  api_version: EXECUTION_API_VERSION,
  input_bundle,
  review_intent: { objective: 'audit' as const }
}
const issueReview = {
  ...prepared,
  issue: { ...repo, number: 1, title: 'Claim', body: null }
} satisfies IssueReviewInput
const prReview = {
  ...prepared,
  pr: {
    ...repo,
    number: 7,
    title: 'Change',
    body: null,
    base_ref: 'main',
    base_sha: 'base',
    head_ref: 'topic',
    head_sha: 'head',
    commit_shas: ['head'],
    review_window: {
      kind: 'full',
      base_sha: 'base',
      head_sha: 'head',
      reason: 'pull-request-scope'
    }
  }
} satisfies PullRequestReviewInput
const files = [{ filename: 'src/app.ts' }]

function setup() {
  const store = triggerStore()
  const on_admitted = vi.fn()
  const octokit = unusedGitHub().octokit
  const args = { octokit, trusted_default_branch, delivery_id: 'delivery', on_admitted }
  const prepareIssue = vi.fn<typeof prepareIssueReview>(
    async ({ run_id, event_type, open_pr, review_objective, test_changes }) => ({
      review: {
        issue,
        run_id,
        workspace_ref: 'workspace',
        workflow: 'issue-review',
        event_type: event_type ?? 'manual_review',
        open_pr: open_pr ?? false
      },
      input: {
        ...issueReview,
        review_intent: {
          objective: review_objective ?? 'audit',
          ...(test_changes ? { test_changes } : {})
        }
      }
    })
  )
  const preparePr = vi.fn<typeof preparePullRequestReview>(
    async ({ run_id, event_type, test_changes }) => ({
      review: { pr, run_id, files, workflow: 'pull-request-review', event_type },
      input: {
        ...prReview,
        review_intent: { objective: 'audit', ...(test_changes ? { test_changes } : {}) }
      }
    })
  )
  return { store, args, prepareIssue, preparePr }
}

test.each(['opened', 'manual_review'] as const)(
  'issue %s persists the request and applies the event policy at preparation',
  async (event_type) => {
    const { store, args, prepareIssue } = setup()
    // Pass non-default options to prove that automatic reviews clear each one.
    const policy = { review_objective: 'repair', test_changes: 'deny', open_pr: true } as const
    const effective =
      event_type === 'opened'
        ? { review_objective: 'audit', test_changes: null, open_pr: false }
        : policy
    const result = await startIssueReviewCommand({
      ...args,
      issue,
      event_type,
      ...policy,
      deps: { store, prepare_review: prepareIssue }
    })
    expect(result).toEqual({ run_id: 'run' })
    const input = {
      kind: 'github_issue_review',
      issue,
      trusted_default_branch,
      event_type,
      ...policy
    }
    expect(store.admitReviewRun).toHaveBeenCalledExactlyOnceWith({
      workflow: 'issue-review',
      publish_context: {},
      ingress_kind: 'github_webhook',
      ingress_key: 'delivery',
      preparation_input_version: 'v1',
      preparation_input: input
    })
    const persisted = store.admitReviewRun.mock.calls[0]![0].preparation_input
    expect(parseIssuePreparationInput(JSON.parse(JSON.stringify(persisted)))).toStrictEqual(input)
    expect(args.on_admitted).toHaveBeenCalledExactlyOnceWith({
      run_id: 'run',
      status: 'pending',
      replayed: false
    })
    expect(store.admitReviewRun).toHaveBeenCalledBefore(args.on_admitted)
    expect(args.on_admitted).toHaveBeenCalledBefore(prepareIssue)
    expect(store.listInputBundleCandidates).toHaveBeenCalledBefore(prepareIssue)
    expect(prepareIssue).toHaveBeenCalledExactlyOnceWith({
      octokit: args.octokit,
      issue,
      trusted_default_branch,
      run_id: 'run',
      event_type,
      ...effective
    })
    expect(store.checkpointPreparationInput).not.toHaveBeenCalled()
    await expectPublished(
      store,
      {
        issue: {
          owner_login: 'octo',
          repo_name: 'example',
          repo_full_name: 'octo/example',
          default_branch: 'main',
          issue_number: 1,
          issue_title: 'Claim'
        },
        workspace_ref: 'workspace',
        event_type,
        open_pr: effective.open_pr
      },
      event_type === 'opened'
        ? issueReview
        : { ...issueReview, review_intent: { objective: 'repair', test_changes: 'deny' } }
    )
  }
)

test.each(['synchronize', 'manual_review'] as const)(
  'PR %s retains the snapshot and constrains only manual runs',
  async (event_type) => {
    const { store, args, preparePr } = setup()
    const result = await startPullRequestReviewCommand({
      ...args,
      pr,
      event_type,
      test_changes: 'deny',
      deps: { store, prepare_review: preparePr }
    })
    expect(result).toEqual({ run_id: 'run' })
    const input = {
      kind: 'github_pull_request_review',
      pr,
      trusted_default_branch,
      event_type,
      test_changes: 'deny'
    }
    expect(store.admitReviewRun).toHaveBeenCalledExactlyOnceWith({
      workflow: 'pull-request-review',
      publish_context: {},
      ingress_kind: 'github_webhook',
      ingress_key: 'delivery',
      preparation_input_version: 'v1',
      preparation_input: input
    })
    const persisted = store.admitReviewRun.mock.calls[0]![0].preparation_input
    expect(parsePullRequestPreparationInput(JSON.parse(JSON.stringify(persisted)))).toStrictEqual(
      input
    )
    expect(args.on_admitted).toHaveBeenCalledExactlyOnceWith({
      run_id: 'run',
      status: 'pending',
      replayed: false
    })
    expect(args.on_admitted).toHaveBeenCalledBefore(preparePr)
    expect(preparePr).toHaveBeenCalledExactlyOnceWith({
      octokit: args.octokit,
      pr,
      trusted_default_branch,
      run_id: 'run',
      event_type,
      test_changes: event_type === 'synchronize' ? null : 'deny'
    })
    expect(store.checkpointPreparationInput).not.toHaveBeenCalled()
    await expectPublished(
      store,
      {
        pr: {
          owner_login: 'octo',
          repo_name: 'example',
          repo_full_name: 'octo/example',
          pr_number: 7,
          pr_author: null,
          head_sha: 'head'
        },
        files,
        event_type
      },
      event_type === 'synchronize'
        ? prReview
        : { ...prReview, review_intent: { objective: 'audit', test_changes: 'deny' } }
    )
  }
)

for (const workflow of ['issue-review', 'pull-request-review'] as const) {
  function command() {
    const { store, args, prepareIssue, preparePr } = setup()
    const issueRun = workflow === 'issue-review'
    const start = () =>
      issueRun
        ? startIssueReviewCommand({
            ...args,
            issue,
            event_type: 'opened',
            deps: { store, prepare_review: prepareIssue }
          })
        : startPullRequestReviewCommand({
            ...args,
            pr,
            event_type: 'manual_review',
            deps: { store, prepare_review: preparePr }
          })
    return { start, store, prepare: issueRun ? prepareIssue : preparePr, notify: args.on_admitted }
  }

  test(workflow + ' answers a redelivery with the existing run before preparation', async () => {
    const { store, start, prepare, notify } = command()
    store.admitReviewRun.mockResolvedValue(admission(workflow, false))
    expect(await start()).toEqual({ run_id: 'run' })
    expect(notify).toHaveBeenCalledExactlyOnceWith({
      run_id: 'run',
      status: 'running',
      replayed: true
    })
    expect(prepare).not.toHaveBeenCalled()
    expect(store.renewPreparationClaim).not.toHaveBeenCalled()
    expect(store.submitPreparedRun).not.toHaveBeenCalled()
    expect(store.failPreparation).not.toHaveBeenCalled()
  })

  test(workflow + ' requires a claim for new work', async () => {
    const { store, start, prepare } = command()
    store.admitReviewRun.mockResolvedValue({ ...admission(workflow), preparation_token: null })
    await expect(start()).rejects.toThrow(/claim/)
    expect(prepare).not.toHaveBeenCalled()
    expect(store.renewPreparationClaim).not.toHaveBeenCalled()
  })

  test.each([new SetupDeclarationError('bad setup'), new Error('checkout interrupted')])(
    workflow + ' classifies preparation failure %s',
    async (error) => {
      const { store, start, prepare } = command()
      prepare.mockRejectedValue(error)
      await expect(start()).rejects.toBe(error)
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
      expect(vi.getTimerCount()).toBe(0)
    }
  )

  test(workflow + ' leaves an uncertain submission for recovery', async () => {
    const { store, start } = command()
    const error = new ReviewRunsSubmissionError('response lost', 'SUBMISSION_STATE_UNCERTAIN')
    store.submitPreparedRun.mockRejectedValue(error)
    await expect(start()).rejects.toBe(error)
    expect(store.submitPreparedRun).toHaveBeenCalledOnce()
    expect(store.failPreparation).not.toHaveBeenCalled()
  })
}

test.each(['admission', 'recovery'] as const)(
  '%s checkpoints a resolved PR before starting preparation',
  async (mode) => {
    const { args, store, preparePr } = setup()
    const get_pull_request_context = vi.fn().mockResolvedValue(pr)
    const recovering = mode === 'recovery'
    await startPullRequestReviewCommand({
      ...args,
      pr_reference,
      event_type: 'manual_review',
      ...(recovering ? { claimed_preparation: { run_id: 'run', token: 'claim' } } : {}),
      deps: { store, prepare_review: preparePr, get_pull_request_context }
    })
    expect(store.admitReviewRun).toHaveBeenCalledTimes(recovering ? 0 : 1)
    expect(args.on_admitted).toHaveBeenCalledTimes(recovering ? 0 : 1)
    expect(store.renewPreparationClaim).toHaveBeenCalledBefore(get_pull_request_context)
    expect(get_pull_request_context).toHaveBeenCalledExactlyOnceWith(args.octokit, pr_reference)
    expect(get_pull_request_context).toHaveBeenCalledBefore(store.checkpointPreparationInput)
    expect(store.checkpointPreparationInput).toHaveBeenCalledBefore(preparePr)
    const common = {
      kind: 'github_pull_request_review',
      trusted_default_branch,
      event_type: 'manual_review',
      test_changes: null
    }
    expect(store.checkpointPreparationInput).toHaveBeenCalledExactlyOnceWith('run', 'claim', {
      ...common,
      pr
    })
    if (!recovering) {
      expect(args.on_admitted).toHaveBeenCalledBefore(get_pull_request_context)
      expect(store.admitReviewRun.mock.calls[0]![0].preparation_input).toEqual({
        ...common,
        pr_reference
      })
    }
    const saved = store.checkpointPreparationInput.mock.calls[0]![2]
    expect(parsePullRequestPreparationInput(JSON.parse(JSON.stringify(saved)))).toStrictEqual({
      ...common,
      pr
    })
    expect(preparePr.mock.calls[0]![0].pr).toBe(pr)
    expect(store.submitPreparedRun).toHaveBeenCalledOnce()
  }
)

test.each(['lookup', 'checkpoint'])(
  'a failed PR %s stops preparation after admission',
  async (step) => {
    const { args, store, preparePr } = setup()
    const failure = new Error('request interrupted')
    const get_pull_request_context = vi.fn().mockResolvedValue(pr)
    if (step === 'lookup') {
      get_pull_request_context.mockRejectedValue(failure)
    } else {
      store.checkpointPreparationInput.mockRejectedValue(failure)
    }
    await expect(
      startPullRequestReviewCommand({
        ...args,
        pr_reference,
        event_type: 'manual_review',
        deps: { store, prepare_review: preparePr, get_pull_request_context }
      })
    ).rejects.toBe(failure)
    expect(store.admitReviewRun).toHaveBeenCalledBefore(get_pull_request_context)
    expect(store.checkpointPreparationInput).toHaveBeenCalledTimes(step === 'lookup' ? 0 : 1)
    expect(preparePr).not.toHaveBeenCalled()
    expect(store.submitPreparedRun).not.toHaveBeenCalled()
    expect(store.failPreparation).toHaveBeenCalledExactlyOnceWith(
      'run',
      'claim',
      { code: 'REVIEW_START_FAILED', message: failure.message },
      { retry: true, retryAfterMs: 5000 }
    )
  }
)

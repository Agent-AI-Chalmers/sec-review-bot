import { setImmediate } from 'node:timers/promises'

import { expect, test, vi } from 'vitest'

import {
  getGitHubAppMetadata,
  setGitHubAppMetadata
} from '../../../../src/github/github-app-metadata-service.ts'
import { RepositoryTriggerConfigError } from '../../../../src/github/repo-config-service.ts'
import { handleIssueOpenedWithDeps } from '../../../../src/ingress/github/webhooks/issue-opened.ts'
import { handlePullRequestOpenedWithDeps } from '../../../../src/ingress/github/webhooks/pull-request-opened.ts'
import { handlePullRequestReadyForReviewWithDeps } from '../../../../src/ingress/github/webhooks/pull-request-ready-for-review.ts'
import { handlePullRequestSynchronizeWithDeps } from '../../../../src/ingress/github/webhooks/pull-request-synchronize.ts'
import { backgroundPreparations } from '../../../../src/reviews/background-preparations.ts'
import type { startIssueReviewCommand } from '../../../../src/triggers/issue-review.ts'
import type { startPullRequestReviewCommand } from '../../../../src/triggers/pull-request-review.ts'
import { fakeGitHub, githubFile, githubJson } from '../../../github-client.ts'

const prs = [
  { name: 'pull_request.opened', action: 'opened', handle: handlePullRequestOpenedWithDeps },
  {
    name: 'pull_request.synchronize',
    action: 'synchronize',
    handle: handlePullRequestSynchronizeWithDeps
  },
  {
    name: 'pull_request.ready_for_review',
    action: 'ready_for_review',
    handle: handlePullRequestReadyForReviewWithDeps
  }
] as const
const events = [
  { name: 'issues.opened', action: 'opened', handle: handleIssueOpenedWithDeps },
  ...prs
] as const
const repository = {
  name: 'demo',
  full_name: 'octo/demo',
  owner: { login: 'octo' },
  default_branch: 'payload-branch'
}
const issue = { number: 12, title: 'Example issue', state: 'open' }

function pullRequest(action: string) {
  return {
    action,
    before: action === 'synchronize' ? 'previous' : null,
    repository,
    pull_request: {
      number: 7,
      title: 'Update app',
      base: { ref: 'release', sha: 'base', repo: repository },
      head: { ref: 'topic', sha: 'head', repo: repository }
    }
  }
}

function setup(mode = 'automatic') {
  const { octokit, requests } = fakeGitHub(({ url }) => {
    const path = new URL(url).pathname
    if (path.endsWith('/branches/stable')) {
      return githubJson({ commit: { sha: 'trusted' } })
    }
    if (path.includes('/contents/')) {
      return githubFile('sec_review_bot:\n  trigger_mode: ' + mode)
    }
    return githubJson({ default_branch: 'stable' })
  })
  const deps = {
    startIssueReviewCommandFn: vi
      .fn<typeof startIssueReviewCommand>()
      .mockResolvedValue({ run_id: 'run' }),
    startPullRequestReviewCommandFn: vi
      .fn<typeof startPullRequestReviewCommand>()
      .mockResolvedValue({ run_id: 'run' })
  }
  return { id: 'delivery', octokit, requests, deps }
}

for (const { name, action, handle } of events) {
  const isIssue = name === 'issues.opened'
  const payload = isIssue ? { action, repository, issue } : pullRequest(action)

  test(
    name + ' accepts the exact subject and trusted branch as soon as admission is durable',
    async () => {
      const { id, octokit, requests, deps } = setup()
      const start = isIssue ? deps.startIssueReviewCommandFn : deps.startPullRequestReviewCommandFn
      const admitted = Promise.withResolvers<void>()
      const completion = Promise.withResolvers<{ run_id: string }>()
      start.mockImplementation(async ({ on_admitted }) => {
        on_admitted?.({ run_id: 'run', status: 'admitted', replayed: false })
        admitted.resolve()
        return completion.promise
      })
      const accepted = vi.fn()
      const handling = handle({ id, octokit, payload }, deps).then(accepted)
      try {
        await Promise.race([handling, admitted.promise])
        await setImmediate()
        expect(accepted).toHaveBeenCalledOnce()
        const urls = requests.map((r) => new URL(r.url))
        expect(urls.map((url) => decodeURIComponent(url.pathname))).toEqual([
          '/repos/octo/demo',
          '/repos/octo/demo/branches/stable',
          '/repos/octo/demo/contents/.sec-review/config.yml'
        ])
        expect(urls[2]?.searchParams.get('ref')).toBe('stable')
        expect(start.mock.calls).toMatchObject([
          [
            {
              octokit,
              delivery_id: id,
              event_type: action,
              trusted_default_branch: { default_branch: 'stable', head_sha: 'trusted' },
              ...(isIssue
                ? { issue: { issue_number: 12 } }
                : {
                    pr: {
                      pr_number: 7,
                      previous_head_sha: action === 'synchronize' ? 'previous' : null,
                      head_sha: 'head'
                    }
                  })
            }
          ]
        ])
      } finally {
        completion.resolve({ run_id: 'run' })
        await handling
        await backgroundPreparations.stop()
      }
    }
  )

  test.each(['manual_only', 'invalid'])(name + ' with trigger mode %s', async (mode) => {
    const { id, octokit, requests, deps } = setup(mode)
    const handling = handle({ id, octokit, payload }, deps)
    if (mode === 'invalid') {
      await expect(handling).rejects.toBeInstanceOf(RepositoryTriggerConfigError)
    } else {
      await handling
    }
    expect(requests).toHaveLength(3)
    expect(deps.startIssueReviewCommandFn).not.toHaveBeenCalled()
    expect(deps.startPullRequestReviewCommandFn).not.toHaveBeenCalled()
  })

  test(name + ' ignores this app before subject extraction', async (t) => {
    const previous = getGitHubAppMetadata()
    setGitHubAppMetadata({ slug: 'reviewer' })
    t.onTestFinished(() => setGitHubAppMetadata(previous))
    const { id, octokit, requests, deps } = setup()
    await handle(
      { id, octokit, payload: { sender: { login: 'reviewer[bot]', type: 'Bot' } } },
      deps
    )
    expect(requests).toEqual([])
    expect(deps.startIssueReviewCommandFn).not.toHaveBeenCalled()
    expect(deps.startPullRequestReviewCommandFn).not.toHaveBeenCalled()
  })
}

test('an issue marked as a PR skips issue review before reading config', async () => {
  const { id, octokit, requests, deps } = setup()
  const payload = { action: 'opened', repository, issue: { ...issue, pull_request: {} } }
  await handleIssueOpenedWithDeps({ id, octokit, payload }, deps)
  expect(requests).toEqual([])
  expect(deps.startIssueReviewCommandFn).not.toHaveBeenCalled()
})

for (const { name, action, handle } of prs) {
  test(
    name + ' reads the base repository configuration when the envelope names another repo',
    async () => {
      const { id, octokit, requests, deps } = setup('manual_only')
      const payload = {
        ...pullRequest(action),
        repository: { name: 'other', owner: { login: 'elsewhere' }, full_name: 'elsewhere/other' }
      }
      await handle({ id, octokit, payload }, deps)
      expect(new URL(requests[0]!.url).pathname).toBe('/repos/octo/demo')
    }
  )

  test(name + ' skips fork PRs before the first API call', async () => {
    const { id, octokit, requests, deps } = setup()
    const payload = pullRequest(action)
    payload.pull_request.head.repo = { ...repository, full_name: 'fork/demo' }
    await handle({ id, octokit, payload }, deps)
    expect(requests).toEqual([])
    expect(deps.startPullRequestReviewCommandFn).not.toHaveBeenCalled()
  })

  if (action !== 'ready_for_review') {
    test(name + ' leaves drafts for a later ready_for_review event', async () => {
      const { id, octokit, deps } = setup()
      const payload = pullRequest(action)
      await handle(
        {
          id,
          octokit,
          payload: { ...payload, pull_request: { ...payload.pull_request, draft: true } }
        },
        deps
      )
      expect(deps.startPullRequestReviewCommandFn).not.toHaveBeenCalled()
    })
  }
}

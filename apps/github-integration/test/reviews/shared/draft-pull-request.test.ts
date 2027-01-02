import { expect, test, vi } from 'vitest'

import { DeterministicExecutionPublishError } from '../../../src/execution/publish-error.ts'
import { PublicationClaimLostError } from '../../../src/review-runs/publication-claim.ts'
import {
  publishDraftPullRequest,
  type DraftPullRequestPlan
} from '../../../src/reviews/shared/draft-pull-request.ts'
import { githubJson } from '../../github-client.ts'
import { draftGitHub } from '../draft-github.ts'

function draft() {
  const github = draftGitHub()
  const plan: DraftPullRequestPlan = {
    branch_name: 'review/run-1',
    head_sha: 'base-sha',
    base_branch: 'trunk',
    title: 'Review result',
    body: 'Proposed edits',
    commit_message: 'Apply validated edits',
    build_tree: vi
      .fn<DraftPullRequestPlan['build_tree']>()
      .mockResolvedValue([{ path: 'old.txt', type: 'blob', mode: '100644', sha: null }]),
    empty_tree_message: 'No changes',
    mismatch_message: 'Unexpected branch contents'
  }
  const claim = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const publish = () =>
    publishDraftPullRequest({
      octokit: github.octokit,
      owner: 'octo',
      repo: 'example',
      plan,
      assert_claim: claim
    })
  return { github, plan, publish, claim }
}

test('a response lost after PR creation reuses the open PR without repeating Git writes', async () => {
  const { github, plan, publish } = draft()
  const existing = {
    title: 'Edited title',
    body: 'Edited body',
    number: 42,
    html_url: 'https://example.test/pull/42'
  }
  github.create.mockImplementationOnce(() => {
    github.list.mockReturnValueOnce(githubJson([existing]))
    throw new Error('response lost')
  })
  await expect(publish()).rejects.toThrow(/response lost/)
  expect(await publish()).toStrictEqual({
    ...existing,
    branch_name: plan.branch_name,
    reused: true
  })
  const lists = github.requests.filter(
    ({ url, method }) => method === 'GET' && new URL(url).pathname.endsWith('/pulls')
  )
  expect(lists).toHaveLength(2)
  for (const { url } of lists) {
    const params = new URL(url).searchParams
    expect(params.get('head')).toBe('octo:review/run-1')
    expect(params.get('state')).toBe('open')
  }
  expect(plan.build_tree).toHaveBeenCalledOnce()
  expect(github.writes().map(({ body }) => body)).toStrictEqual([
    {
      base_tree: 'base-tree',
      tree: [{ path: 'old.txt', type: 'blob', mode: '100644', sha: null }]
    },
    { message: plan.commit_message, tree: 'new-tree', parents: ['base-sha'] },
    { ref: 'refs/heads/review/run-1', sha: 'new-commit' },
    { title: plan.title, body: plan.body, head: 'review/run-1', base: 'trunk', draft: true }
  ])
})

test('a duplicate branch is read and verified without moving the ref', async () => {
  const { github, publish } = draft()
  github.ref.mockReturnValueOnce(githubJson({ message: 'Reference already exists' }, 422))
  expect(await publish()).toMatchObject({ number: 1, reused: false })
  expect(
    github.requests.map(({ url, method }) => [method, decodeURIComponent(new URL(url).pathname)])
  ).toContainEqual(['GET', '/repos/octo/example/git/ref/heads/review/run-1'])
  expect(github.branchCommit).toHaveBeenCalledOnce()
  expect(github.writes().map(({ method }) => method)).toStrictEqual([
    'POST',
    'POST',
    'POST',
    'POST'
  ])
})

test('a merge commit cannot be reused even with the correct tree and first parent', async () => {
  const { github, publish } = draft()
  github.existingBranch('new-tree', 'base-sha', 'other-sha')
  await expect(publish()).rejects.toThrow(DeterministicExecutionPublishError)
  expect(github.create).not.toHaveBeenCalled()
})

test('a different ref validation error never enters branch recovery', async () => {
  const { github, publish } = draft()
  github.ref.mockReturnValueOnce(githubJson({ message: 'Invalid ref' }, 422))
  await expect(publish()).rejects.toMatchObject({ status: 422 })
  expect(github.branchCommit).not.toHaveBeenCalled()
  expect(github.create).not.toHaveBeenCalled()
})

test.each(['trees', 'commits', 'refs', 'pulls'])(
  'a lost claim stops before writing %s',
  async (resource) => {
    const { github, publish, claim } = draft()
    const writes = ['git/trees', 'git/commits', 'git/refs', 'pulls']
    const allowed = writes.slice(
      0,
      writes.findIndex((path) => path.endsWith(resource))
    )
    const lost = new PublicationClaimLostError('run-1')
    claim.mockImplementation(async () => {
      if (github.writes().length === allowed.length) {
        throw lost
      }
    })
    await expect(publish()).rejects.toBe(lost)
    expect(github.writes().map(({ url }) => new URL(url).pathname)).toStrictEqual(
      allowed.map((path) => `/repos/octo/example/${path}`)
    )
  }
)

test('an empty result creates no Git objects', async () => {
  const { github, publish, plan } = draft()
  plan.build_tree = async () => []
  await expect(publish()).rejects.toThrow(plan.empty_tree_message)
  expect(github.writes()).toStrictEqual([])
})

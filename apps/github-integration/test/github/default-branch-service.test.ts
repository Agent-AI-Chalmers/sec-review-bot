import { expect, test } from 'vitest'

import {
  resolveTrustedDefaultBranch,
  type TrustedDefaultBranch
} from '../../src/github/default-branch-service.ts'
import { resolveTrustedRepositoryIdentity } from '../../src/github/pull-request-service.ts'
import { fetchTrustedRepositoryTriggerConfig } from '../../src/github/repo-config-service.ts'
import { fakeGitHub, githubFile, githubJson } from '../github-client.ts'

function makeOctokit(options: {
  default_branch?: string
  head_sha?: string
  /** An HTTP error status for the repository metadata call (a real API reply, so Octokit maps it
   * to a RequestError with that status instead of retrying a thrown network fault). */
  getStatus?: number
  branchStatus?: number
}) {
  return fakeGitHub(({ url }) => {
    const { pathname } = new URL(url)
    if (pathname.includes('/branches/')) {
      if (options.branchStatus !== undefined) {
        return githubJson({ message: 'not found' }, options.branchStatus)
      }
      return githubJson({
        commit: { sha: options.head_sha ?? 'default-sha' }
      })
    }

    if (pathname.includes('/contents/')) {
      return githubFile('sec_review_bot:\n  trigger_mode: manual_only\n')
    }

    if (options.getStatus !== undefined) {
      return githubJson({ message: 'forbidden' }, options.getStatus)
    }
    return githubJson({ default_branch: options.default_branch ?? 'main' })
  })
}

// Invariant 3: branch name/SHA resolved by API, not from any payload field.
test('resolveTrustedDefaultBranch resolves the default branch via the API', async () => {
  const { octokit, requests } = makeOctokit({
    default_branch: 'trunk',
    head_sha: 'trunk-sha'
  })
  const result: TrustedDefaultBranch = await resolveTrustedDefaultBranch(octokit, {
    owner_login: 'octo',
    repo_name: 'example'
  })
  expect(result).toStrictEqual({
    default_branch: 'trunk',
    head_sha: 'trunk-sha'
  })
  expect(requests.map(({ url }) => new URL(url).pathname)).toStrictEqual([
    '/repos/octo/example',
    '/repos/octo/example/branches/trunk'
  ])
})

// Invariant 4: API failure -> explicit failure, no fallback.
test('resolveTrustedDefaultBranch throws when the repository API call fails', async () => {
  const { octokit } = makeOctokit({ getStatus: 403 })
  await expect(
    resolveTrustedDefaultBranch(octokit, {
      owner_login: 'octo',
      repo_name: 'example'
    })
  ).rejects.toSatisfy((e: { status?: number }) => e.status === 403)
})

test('resolveTrustedDefaultBranch throws when the branch API call fails', async () => {
  const { octokit } = makeOctokit({ branchStatus: 404 })
  await expect(
    resolveTrustedDefaultBranch(octokit, {
      owner_login: 'octo',
      repo_name: 'example'
    })
  ).rejects.toSatisfy((e: { status?: number }) => e.status === 404)
})

const repoPath = '/repos/octo/example'

test.each([
  { response: { default_branch: '' }, paths: [repoPath] },
  { response: { default_branch: '   ' }, paths: [repoPath] },
  { response: { head_sha: '   ' }, paths: [repoPath, `${repoPath}/branches/main`] }
])('resolveTrustedDefaultBranch rejects blank values in $response', async ({ response, paths }) => {
  const { octokit, requests } = makeOctokit(response)
  await expect(
    resolveTrustedDefaultBranch(octokit, {
      owner_login: 'octo',
      repo_name: 'example'
    })
  ).rejects.toThrow()
  expect(requests.map(({ url }) => new URL(url).pathname)).toStrictEqual(paths)
})

test('resolveTrustedRepositoryIdentity falls back to repo_full_name when base is missing', () => {
  expect(
    resolveTrustedRepositoryIdentity({
      repo_full_name: 'octo/example',
      base_repo_full_name: null
    })
  ).toStrictEqual({ owner_login: 'octo', repo_name: 'example' })
})

test('reads the trigger config from the base repository at its default branch', async () => {
  const { octokit, requests } = makeOctokit({ default_branch: 'trunk' })
  const identity = resolveTrustedRepositoryIdentity({
    repo_full_name: 'contributor/fork',
    base_repo_full_name: 'octo/example'
  })
  await fetchTrustedRepositoryTriggerConfig(octokit, identity)

  const urls = requests.map(({ url }) => new URL(url))
  expect(urls.map(({ pathname }) => decodeURIComponent(pathname))).toStrictEqual([
    '/repos/octo/example',
    '/repos/octo/example/branches/trunk',
    '/repos/octo/example/contents/.sec-review/config.yml'
  ])
  expect(urls[2]?.searchParams.get('ref')).toBe('trunk')
})

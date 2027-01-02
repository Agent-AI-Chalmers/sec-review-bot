import { expect, test } from 'vitest'

import { resolveTrustedDefaultBranch } from '../../src/github/default-branch-service.ts'
import { resolveTrustedRepositoryIdentity } from '../../src/github/pull-request-service.ts'
import { fetchTrustedRepositoryTriggerConfig } from '../../src/github/repo-config-service.ts'
import { fakeGitHub, githubFile, githubJson } from '../github-client.ts'

const repo = { owner_login: 'octo', repo_name: 'example' }
const repoPath = '/repos/octo/example'
const branchPath = `${repoPath}/branches/trunk`

test('resolves both the branch name and its head from GitHub', async () => {
  const { octokit, requests } = fakeGitHub(({ url }) =>
    new URL(url).pathname === repoPath
      ? githubJson({ default_branch: ' trunk ' })
      : githubJson({ commit: { sha: ' trunk-sha ' } })
  )
  expect(await resolveTrustedDefaultBranch(octokit, repo)).toStrictEqual({
    default_branch: 'trunk',
    head_sha: 'trunk-sha'
  })
  expect(requests.map(({ url }) => new URL(url).pathname)).toStrictEqual([repoPath, branchPath])
})

test.each([
  { path: repoPath, status: 403 },
  { path: branchPath, status: 404 }
])('stops before config lookup on $status from $path', async ({ path, status }) => {
  const { octokit, requests } = fakeGitHub(({ url }) =>
    new URL(url).pathname === path
      ? githubJson({ message: 'Unavailable' }, status)
      : githubJson({ default_branch: 'trunk' })
  )
  await expect(fetchTrustedRepositoryTriggerConfig(octokit, repo)).rejects.toMatchObject({ status })
  expect(requests.map(({ url }) => new URL(url).pathname)).toStrictEqual(
    path === repoPath ? [repoPath] : [repoPath, branchPath]
  )
})

test.each([
  { response: { default_branch: '' }, paths: [repoPath] },
  { response: { default_branch: '   ' }, paths: [repoPath] },
  { response: { commit: { sha: '   ' } }, paths: [repoPath, branchPath] },
  { response: {}, paths: [repoPath, branchPath] }
])('rejects incomplete repository metadata $response', async ({ response, paths }) => {
  const { octokit, requests } = fakeGitHub(({ url }) =>
    githubJson(new URL(url).pathname === paths.at(-1) ? response : { default_branch: 'trunk' })
  )
  await expect(resolveTrustedDefaultBranch(octokit, repo)).rejects.toThrow('octo/example')
  expect(requests.map(({ url }) => new URL(url).pathname)).toStrictEqual(paths)
})

test('uses the reviewed repository when no base is specified', () => {
  expect(
    resolveTrustedRepositoryIdentity({
      repo_full_name: 'octo/example',
      base_repo_full_name: null
    })
  ).toStrictEqual(repo)
})

test('reads the base repository config at its API-resolved default branch for a fork', async () => {
  const { octokit, requests } = fakeGitHub(({ url }) => {
    const { pathname } = new URL(url)
    if (pathname === repoPath) {
      return githubJson({ default_branch: 'trunk' })
    }
    if (pathname === branchPath) {
      return githubJson({ commit: { sha: 'trunk-sha' } })
    }
    return githubFile('sec_review_bot: {trigger_mode: manual_only}')
  })
  const identity = resolveTrustedRepositoryIdentity({
    repo_full_name: 'contributor/fork',
    base_repo_full_name: 'octo/example'
  })
  expect(await fetchTrustedRepositoryTriggerConfig(octokit, identity)).toStrictEqual({
    default_branch: 'trunk',
    head_sha: 'trunk-sha',
    config: {
      trigger_mode: 'manual_only',
      paths_ignore: [],
      path: '.sec-review/config.yml',
      ref: 'trunk',
      source: 'repository-config'
    }
  })
  const urls = requests.map(({ url }) => new URL(url))
  expect(urls.map(({ pathname }) => decodeURIComponent(pathname))).toStrictEqual([
    repoPath,
    branchPath,
    `${repoPath}/contents/.sec-review/config.yml`
  ])
  expect(urls[2]?.searchParams.get('ref')).toBe('trunk')
})

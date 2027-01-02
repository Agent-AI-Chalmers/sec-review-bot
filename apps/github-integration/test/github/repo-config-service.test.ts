import { expect, test } from 'vitest'

import {
  fetchRepositoryTriggerConfig,
  isAutomaticTriggerModeEnabled,
  isRepositoryTriggerConfigError,
  RepositoryTriggerConfigError
} from '../../src/github/repo-config-service.ts'
import { fakeGitHub, githubFile, githubJson } from '../github-client.ts'

const repo = { owner_login: 'octo', repo_name: 'repo' }
const pinned = { ...repo, ref: 'release/next' }
const path = '.sec-review/config.yml'

test.each([repo, pinned])('a missing file defaults to manual review for %o', async (target) => {
  const { octokit } = fakeGitHub(() => githubJson({ message: 'Not Found' }, 404))
  const config = await fetchRepositoryTriggerConfig(octokit, target)
  expect(config).toStrictEqual({
    trigger_mode: 'manual_only',
    paths_ignore: [],
    path: null,
    ref: 'ref' in target ? target.ref : null,
    source: 'default'
  })
  expect(isAutomaticTriggerModeEnabled(config)).toBe(false)
})

test.each([403, 500])('propagates GitHub status %i when reading config', async (status) => {
  const { octokit } = fakeGitHub(() => githubJson({ message: 'Unable to read config' }, status))
  await expect(fetchRepositoryTriggerConfig(octokit, pinned)).rejects.toMatchObject({ status })
})

test.each([null, undefined, {}])('absent trigger mode in %o keeps automation off', (config) => {
  expect(isAutomaticTriggerModeEnabled(config)).toBe(false)
})

test.each([
  {
    target: pinned,
    yaml: 'trigger_mode: " AUTOMATIC "\n  paths_ignore: [" frontend/src/assets ", "**/*.min.js", on]',
    mode: 'automatic',
    paths: ['frontend/src/assets', '**/*.min.js', 'on']
  },
  { target: repo, yaml: 'trigger_mode: manual_only', mode: 'manual_only', paths: [] },
  {
    target: pinned,
    yaml: 'trigger_mode: automatic\n  paths_ignore: null',
    mode: 'automatic',
    paths: []
  }
])('reads $yaml at $target', async ({ target, yaml, mode, paths }) => {
  const { octokit, requests } = fakeGitHub(() => githubFile(`sec_review_bot:\n  ${yaml}`))
  const config = await fetchRepositoryTriggerConfig(octokit, target)
  const ref = 'ref' in target ? target.ref : null
  expect(config).toStrictEqual({
    trigger_mode: mode,
    paths_ignore: paths,
    path,
    ref,
    source: 'repository-config'
  })
  expect(isAutomaticTriggerModeEnabled(config)).toBe(mode === 'automatic')
  expect(requests).toHaveLength(1)
  const url = new URL(requests[0]!.url)
  expect(decodeURIComponent(url.pathname)).toBe(`/repos/octo/repo/contents/${path}`)
  expect(url.searchParams.get('ref')).toBe(ref)
})

test.each([
  ['sec_review_bot: [broken', 'invalid-yaml'],
  ['null', 'missing-sec-review-bot'],
  ['{}', 'missing-sec-review-bot'],
  ['sec_review_bot: []', 'missing-sec-review-bot'],
  ['sec_review_bot: {}', 'missing-trigger-mode'],
  ['sec_review_bot: {trigger_mode: true}', 'missing-trigger-mode'],
  ['sec_review_bot: {trigger_mode: always_on}', 'invalid-trigger-mode'],
  ['sec_review_bot: {trigger_mode: automatic, paths_ignore: docs}', 'invalid-paths-ignore'],
  ['sec_review_bot: {trigger_mode: automatic, paths_ignore: [docs, 1]}', 'invalid-paths-ignore'],
  ['sec_review_bot: {trigger_mode: automatic, paths_ignore: ["  "]}', 'invalid-paths-ignore']
])('reports the repository and reason for %s', async (yaml, reason) => {
  const { octokit } = fakeGitHub(() => githubFile(yaml))
  const result = fetchRepositoryTriggerConfig(octokit, pinned)
  await expect(result).rejects.toBeInstanceOf(RepositoryTriggerConfigError)
  await expect(result).rejects.toThrow(/\S/)
  await expect(result).rejects.toMatchObject({
    ...pinned,
    name: 'RepositoryTriggerConfigError',
    path,
    reason
  })
  if (reason === 'invalid-yaml') {
    await expect(result).rejects.toHaveProperty('cause', expect.any(Error))
  }
})

test.each([
  { entry: 'directory', data: [] },
  { entry: 'file without content', data: { type: 'file' } },
  {
    entry: 'symlink',
    data: { type: 'symlink', content: Buffer.from('.sec-review/other.yml').toString('base64') }
  }
])('rejects a $entry without falling back to defaults', async ({ data }) => {
  const { octokit } = fakeGitHub(() => githubJson(data))
  const result = fetchRepositoryTriggerConfig(octokit, pinned)
  await expect(result).rejects.toThrow(/\S/)
  await expect(result).rejects.toMatchObject({
    ...pinned,
    path,
    reason: 'invalid-content'
  })
})

test('identifies config errors as instances and plain records', () => {
  const error = new RepositoryTriggerConfigError('bad config')
  expect(isRepositoryTriggerConfigError(error)).toBe(true)
  expect(isRepositoryTriggerConfigError({ ...error })).toBe(true)
  expect(isRepositoryTriggerConfigError(new Error('bad config'))).toBe(false)
  expect(isRepositoryTriggerConfigError(null)).toBe(false)
})

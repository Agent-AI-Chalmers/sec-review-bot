import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

import { afterAll, beforeAll, expect, test, vi } from 'vitest'

import type { InputBundleArtifactRef } from '../../src/execution/input.ts'
import type { IssueContext } from '../../src/github/issue-service.ts'
import type { PullRequestContext } from '../../src/github/pull-request-service.ts'
import {
  fullReviewWindow,
  pushReviewWindow
} from '../../src/reviews/pull-requests/review-window.ts'
import { fakeGitHub, githubFile, githubJson } from '../github-client.ts'

const exec = promisify(execFile)
const declaration = 'setup:\n  - run: echo hi\n'
const subject = { owner: 'octo', repo: 'demo', repo_full_name: 'octo/demo' }
let temp: Awaited<ReturnType<typeof fs.mkdtempDisposable>>
let base: string
let previous: string
let head: string

async function git(cwd: string, ...args: string[]) {
  return (await exec('git', args, { cwd })).stdout.trim()
}

beforeAll(async () => {
  temp = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'review-input-'))
  vi.stubEnv('GITHUB_SERVER_URL', pathToFileURL(temp.path).href)
  vi.stubEnv('SEC_REVIEW_INPUT_BUNDLE_ROOT', path.join(temp.path, 'bundles'))

  const source = path.join(temp.path, 'source')
  await git(temp.path, 'init', '-b', 'main', source)
  await git(source, 'config', 'user.name', 'Test User')
  await git(source, 'config', 'user.email', 'test@example.com')
  await fs.mkdir(path.join(source, 'src'))
  async function commit(version: number) {
    await fs.writeFile(path.join(source, 'src/app.ts'), 'export const value = ' + version + '\n')
    await git(source, 'add', '.')
    await git(source, 'commit', '-m', String(version))
    return await git(source, 'rev-parse', 'HEAD')
  }
  base = await commit(1)
  previous = await commit(2)
  head = await commit(3)
  await git(temp.path, 'clone', '--bare', source, 'octo/demo.git')
})

afterAll(async () => {
  vi.unstubAllEnvs()
  await temp.remove()
})

// The setup declaration is installation-authenticated and pinned to the trusted
// default branch commit. It can differ from both the PR repository and the checkout.
function github({
  setupRepo = 'octo/demo',
  pages = [],
  compare = { base, behind: 0 }
}: {
  setupRepo?: string | null
  pages?: string[][]
  compare?: { base: string; behind: number }
} = {}) {
  const subtree = '1'.repeat(40)
  let page = 0
  let contentReads = 0
  const { octokit } = fakeGitHub(({ url, body }) => {
    const { pathname, searchParams } = new URL(url)
    if (pathname === '/graphql') {
      expect(body).toMatchObject({
        variables: { owner: 'octo', repo: 'demo', number: 7, cursor: page ? String(page) : null }
      })
      const refs = pages[page++]
      if (!refs) {
        throw new Error('Unexpected commit page')
      }
      const commits = {
        nodes: refs.map((oid) => ({ commit: { oid } })),
        pageInfo: { hasNextPage: page < pages.length, endCursor: String(page) }
      }
      return githubJson({ data: { repository: { pullRequest: { commits } } } })
    }
    if (pathname.includes('/git/trees/')) {
      if (!setupRepo) {
        return githubJson({ tree: [], truncated: false })
      }
      const tree = pathname.endsWith('/' + subtree)
        ? [{ path: 'setup.yml', type: 'blob', mode: '100644', sha: '2'.repeat(40) }]
        : [{ path: '.sec-review', type: 'tree', mode: '040000', sha: subtree }]
      return githubJson({ tree, truncated: false })
    }
    if (pathname.includes('/contents/')) {
      contentReads++
      expect(contentReads).toBe(1)
      expect(decodeURIComponent(pathname)).toBe(
        '/repos/' + setupRepo + '/contents/.sec-review/setup.yml'
      )
      expect(searchParams.get('ref')).toBe(base)
      return githubFile(declaration, '.sec-review/setup.yml')
    }
    if (pathname.startsWith('/repos/octo/demo/branches/')) {
      const ref = pathname.split('/').at(-1)
      const sha = ref === 'main' ? head : ref === 'release' ? previous : ref
      return githubJson({ commit: { sha } })
    }
    if (pathname === '/repos/octo/demo/pulls/7/files') {
      return githubJson([{ filename: 'src/app.ts', status: 'modified' }])
    }
    if (pathname.includes('/compare/')) {
      // GitHub's compare response may be truncated. Only ancestry comes from it.
      expect(pathname).toBe('/repos/octo/demo/compare/' + compare.base + '...' + head)
      return githubJson({
        status: compare.behind ? 'diverged' : 'ahead',
        behind_by: compare.behind,
        files: [{ filename: 'api-only.ts', status: 'modified' }],
        commits: [{ sha: head }]
      })
    }
    throw new Error('Unexpected GitHub request ' + pathname)
  })
  return octokit
}

async function checkBundle(
  prepared: {
    run_id: string
    input: { input_bundle: InputBundleArtifactRef }
    input_path: string
    input_bundle_root: string
  },
  runId: string,
  workflow: string,
  checkout: string,
  windowBase?: string
) {
  const { input, input_path, input_bundle_root: root } = prepared
  expect(prepared.run_id).toBe(runId)
  expect(path.basename(path.dirname(root))).toBe(runId)
  expect(root.startsWith(path.join(temp.path, 'bundles') + path.sep)).toBe(true)
  expect(input_path).toBe(path.join(root, workflow + '-review-input.json'))
  expect(JSON.parse(await fs.readFile(input_path, 'utf8'))).toStrictEqual(input)

  const archivePath = root + '.tar.zst'
  const archive = await fs.readFile(archivePath)
  expect(input.input_bundle).toStrictEqual({
    media_type: 'application/tar+zstd',
    uri: pathToFileURL(archivePath).href,
    size_bytes: archive.byteLength,
    digest: 'sha256:' + createHash('sha256').update(archive).digest('hex')
  })

  // Inspect what a worker can recover from the uploaded bundle alone.
  await using unpacked = await fs.mkdtempDisposable(path.join(temp.path, 'worker-'))
  await exec('tar', ['--zstd', '-xf', archivePath, '-C', unpacked.path])
  expect((await fs.readdir(unpacked.path)).sort()).toEqual([
    'manifest.json',
    'workspace.snapshot.tar'
  ])
  expect(
    JSON.parse(await fs.readFile(path.join(unpacked.path, 'manifest.json'), 'utf8'))
  ).toStrictEqual({
    api_version: 'v1',
    workspace: { snapshot: 'workspace.snapshot.tar' }
  })
  await exec('tar', ['-xf', 'workspace.snapshot.tar'], { cwd: unpacked.path })
  const workspace = path.join(unpacked.path, 'workspace')
  expect(await git(workspace, 'rev-parse', 'HEAD')).toBe(checkout)
  const source = await exec('git', ['show', checkout + ':src/app.ts'], {
    cwd: path.join(temp.path, 'source')
  })
  expect(await fs.readFile(path.join(workspace, 'src/app.ts'), 'utf8')).toBe(source.stdout)
  if (windowBase) {
    expect(await git(workspace, 'rev-parse', 'refs/sec-review/base')).toBe(windowBase)
  }
}

const issue: IssueContext = {
  action: 'opened',
  repo_name: 'demo',
  repo_full_name: 'octo/demo',
  owner_login: 'octo',
  sender_login: 'alice',
  default_branch: 'main',
  issue_number: 42,
  issue_title: 'Demo issue',
  issue_body: 'Details',
  issue_author: 'alice',
  issue_state: 'open',
  labels: [],
  html_url: '',
  api_url: '',
  comments_url: '',
  is_pull_request: false
}

test.each(['audit', 'repair'] as const)(
  'issue %s uses the trusted checkout and passes only the execution fields',
  async (objective) => {
    const { prepareIssueReviewInput } = await import('../../src/reviews/issues/prepare-input.ts')
    const repair = objective === 'repair'
    const prepared = await prepareIssueReviewInput({
      run_id: 'issue-' + objective,
      octokit: github({ setupRepo: repair ? 'octo/demo' : null }),
      issue,
      trusted_default_branch: { default_branch: 'main', head_sha: base },
      ...(repair ? { review_objective: 'repair', test_changes: 'deny' } : {})
    })
    expect(prepared.workspace_ref).toBe(base)
    expect(prepared.input).toStrictEqual({
      api_version: 'v1',
      issue: { ...subject, number: 42, title: 'Demo issue', body: 'Details' },
      review_intent: repair ? { objective, test_changes: 'deny' } : { objective },
      ...(repair ? { setup_declaration: declaration } : {}),
      input_bundle: prepared.input.input_bundle
    })
    await checkBundle(prepared, 'issue-' + objective, 'issue', base)
  }
)

function pullRequest(previousHead: string | null): PullRequestContext {
  return {
    action: previousHead ? 'synchronize' : 'opened',
    previous_head_sha: previousHead,
    repo_name: 'demo',
    repo_full_name: 'octo/demo',
    owner_login: 'octo',
    sender_login: 'alice',
    pr_number: 7,
    pr_title: 'Update app',
    pr_body: 'Details',
    pr_author: 'alice',
    is_draft: false,
    base_ref: 'main',
    base_sha: base,
    head_ref: 'feature',
    head_sha: head,
    commits: 2,
    changed_files: 1,
    additions: 1,
    deletions: 1,
    html_url: '',
    api_url: '',
    commits_url: '',
    review_comments_url: '',
    comments_url: '',
    issue_url: '',
    head_repo_full_name: 'octo/demo',
    base_repo_full_name: 'mirror/upstream',
    from_fork: false
  }
}

test.each(['full', 'push'] as const)(
  'PR %s keeps the review range, anchors and archived base in sync',
  async (kind) => {
    const { preparePullRequestReviewInput } =
      await import('../../src/reviews/pull-requests/prepare-input.ts')
    const push = kind === 'push'
    const pr = pullRequest(push ? previous : null)
    // The previous head is deliberately absent from the push commit list.
    // The full review also exercises overlapping pages from the GitHub API.
    const prepared = await preparePullRequestReviewInput({
      run_id: 'pr-' + kind,
      octokit: github({
        setupRepo: 'mirror/upstream',
        pages: push ? [[head]] : [[previous], [previous, head]]
      }),
      pr,
      window: push
        ? pushReviewWindow({ previous_head_sha: previous, head_sha: head })
        : fullReviewWindow(pr),
      trusted_default_branch: { default_branch: 'main', head_sha: base },
      test_changes: 'allow'
    })
    const windowBase = push ? previous : base
    expect(prepared.input).toStrictEqual({
      api_version: 'v1',
      review_intent: { objective: 'audit', test_changes: 'allow' },
      setup_declaration: declaration,
      pr: {
        ...subject,
        number: 7,
        title: 'Update app',
        body: 'Details',
        base_ref: 'main',
        base_sha: base,
        head_ref: 'feature',
        head_sha: head,
        commit_shas: push ? [head] : [previous, head],
        review_window: {
          kind,
          base_sha: windowBase,
          head_sha: head,
          reason: push ? 'synchronize-scope' : 'pull-request-scope'
        }
      },
      input_bundle: prepared.input.input_bundle
    })
    expect(prepared.files.map((file) => file.filename)).toEqual(['src/app.ts'])
    const lines = (prepared.files[0]?.patch ?? '').split('\n')
    expect(lines.filter((line) => line.startsWith('@@'))).toHaveLength(1)
    expect(lines.filter((line) => /^[+-]export /.test(line))).toEqual([
      '-export const value = ' + (push ? 2 : 1),
      '+export const value = 3'
    ])
    await checkBundle(prepared, 'pr-' + kind, 'pull-request', head, windowBase)
  }
)

test.each(['push', 'full'] as const)(
  'synchronize selects the %s window from ancestry and anchors suggestions from Git',
  async (kind) => {
    const { preparePullRequestReview } =
      await import('../../src/reviews/pull-requests/prepare-review.ts')
    const push = kind === 'push'
    // A force-push can discard the previous head entirely from the fetched history.
    const before = push ? previous : 'f'.repeat(40)
    const { input, review } = await preparePullRequestReview({
      run_id: 'sync-' + kind,
      octokit: github({
        pages: [[previous, head]],
        setupRepo: null,
        compare: { base: before, behind: push ? 0 : 1 }
      }),
      pr: pullRequest(before),
      event_type: 'synchronize',
      trusted_default_branch: { default_branch: 'main', head_sha: base }
    })
    expect(input.pr.review_window).toStrictEqual({
      kind,
      base_sha: push ? previous : base,
      head_sha: head,
      reason: push ? 'synchronize-scope' : 'synchronize-previous-head-not-ancestor'
    })
    expect(review.files).toMatchObject([
      {
        filename: 'src/app.ts',
        patch: expect.stringContaining('-export const value = ' + (push ? 2 : 1)) as unknown
      }
    ])
    expect(input.review_intent).toStrictEqual({ objective: 'audit' })
    expect(input).not.toHaveProperty('setup_declaration')
  }
)

test('full repository retries isolate the previous attempt and its files', async () => {
  const { prepareRepositoryReviewInput } =
    await import('../../src/reviews/repositories/prepare-input.ts')
  const prepare = () =>
    prepareRepositoryReviewInput({
      run_id: 'repo-full',
      octokit: github(),
      repo_full_name: 'octo/demo',
      trusted_default_branch: { default_branch: 'main', head_sha: base },
      scan_mode: 'full'
    })
  const first = await prepare()
  expect(first.workspace_ref).toBe(head)
  expect(first.input).toStrictEqual({
    api_version: 'v1',
    review_intent: { objective: 'audit' },
    setup_declaration: declaration,
    scan_target: {
      target_branch: 'main',
      default_branch: 'main',
      event_type: 'manual',
      scan_mode: 'full',
      base_sha: null,
      head_sha: head,
      commit_shas: []
    },
    scan_scope: { paths_ignore: [], incremental_changed_files: [] },
    input_bundle: first.input.input_bundle
  })
  const marker = path.join(first.input_bundle_root, 'in-progress')
  await fs.writeFile(marker, 'still in use')
  const retry = await prepare()
  expect(retry.input_bundle_root).not.toBe(first.input_bundle_root)
  expect(await fs.readFile(marker, 'utf8')).toBe('still in use')
  expect(await fs.readdir(retry.input_bundle_root)).not.toContain('in-progress')
  await checkBundle(first, 'repo-full', 'repository', head)
  await checkBundle(retry, 'repo-full', 'repository', head)
})

test.each([true, false])(
  'incremental review uses the pinned Git range with setup file present=%s',
  async (hasSetup) => {
    const { prepareRepositoryReviewInput } =
      await import('../../src/reviews/repositories/prepare-input.ts')
    const prepared = await prepareRepositoryReviewInput({
      run_id: 'repo-incremental',
      octokit: github({ setupRepo: hasSetup ? 'octo/demo' : null }),
      repo_full_name: 'octo/demo',
      trusted_default_branch: { default_branch: 'main', head_sha: base },
      target_branch: 'release',
      scan_mode: 'incremental',
      base_sha: base,
      head_sha: head,
      event_type: 'scheduled',
      test_changes: 'deny',
      paths_ignore: ['docs/**']
    })
    expect(prepared.workspace_ref).toBe(head)
    expect(prepared.input).toStrictEqual({
      api_version: 'v1',
      review_intent: { objective: 'audit', test_changes: 'deny' },
      ...(hasSetup ? { setup_declaration: declaration } : {}),
      scan_target: {
        target_branch: 'release',
        default_branch: 'main',
        event_type: 'scheduled',
        scan_mode: 'incremental',
        base_sha: base,
        head_sha: head,
        commit_shas: [previous, head]
      },
      scan_scope: {
        paths_ignore: ['docs/**'],
        incremental_changed_files: [{ path: 'src/app.ts', status: 'modified', previous_path: null }]
      },
      input_bundle: prepared.input.input_bundle
    })
    await checkBundle(prepared, 'repo-incremental', 'repository', head, base)
  }
)

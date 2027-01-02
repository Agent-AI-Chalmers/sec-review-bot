import { vi } from 'vitest'

import { fakeGitHub, githubJson } from '../github-client.ts'

export function draftGitHub() {
  const list = vi.fn(() => githubJson([]))
  const comments = vi.fn(() => githubJson([]))
  const ref = vi.fn(() => githubJson({}))
  const branchCommit = vi.fn(() =>
    githubJson({ tree: { sha: 'new-tree' }, parents: [{ sha: 'base-sha' }] })
  )
  const create = vi.fn(() => githubJson({ html_url: 'https://example.test/pull/1', number: 1 }))
  let blob = 0
  const { octokit, requests } = fakeGitHub(({ method, url }) => {
    const path = decodeURIComponent(new URL(url).pathname)
    switch (`${method} ${path}`) {
      case 'GET /repos/octo/example':
        return githubJson({ default_branch: 'trunk' })
      case 'GET /repos/octo/example/branches/trunk':
        return githubJson({ commit: { sha: 'current-sha' } })
      case 'GET /repos/octo/example/issues/7/comments':
        return comments()
      case 'POST /repos/octo/example/issues/7/comments':
        return githubJson({ id: 17, html_url: 'https://example.test/comment/17' })
      case 'GET /repos/octo/example/pulls':
        return list()
      case 'GET /repos/octo/example/git/commits/base-sha':
        return githubJson({ tree: { sha: 'base-tree' } })
      case 'POST /repos/octo/example/git/blobs':
        return githubJson({ sha: `blob-${++blob}` })
      case 'POST /repos/octo/example/git/trees':
        return githubJson({ sha: 'new-tree' })
      case 'POST /repos/octo/example/git/commits':
        return githubJson({ sha: 'new-commit' })
      case 'POST /repos/octo/example/git/refs':
        return ref()
      case 'GET /repos/octo/example/git/commits/existing-commit':
        return branchCommit()
      case 'POST /repos/octo/example/pulls':
        return create()
    }
    if (method === 'GET' && path.startsWith('/repos/octo/example/git/ref/heads/')) {
      return githubJson({ object: { sha: 'existing-commit' } })
    }
    throw new Error(`Unexpected ${method} ${path}`)
  })
  function existingBranch(tree: string, ...parents: string[]) {
    ref.mockReturnValueOnce(githubJson({ message: 'Reference already exists' }, 422))
    branchCommit.mockReturnValueOnce(
      githubJson({ tree: { sha: tree }, parents: parents.map((sha) => ({ sha })) })
    )
  }
  const writes = () => requests.filter(({ method }) => method !== 'GET')
  return { octokit, requests, writes, list, comments, ref, branchCommit, create, existingBranch }
}

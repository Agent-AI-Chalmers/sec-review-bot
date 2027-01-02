import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { setGitHubAppMetadata } from '../../../src/github/github-app-metadata-service.ts'
import { publishPullRequestSuggestionReview } from '../../../src/reviews/pull-requests/suggestion-comments.ts'
import { fakeGitHub, githubJson } from '../../github-client.ts'

const pr = {
  owner_login: 'octo',
  repo_name: 'example',
  repo_full_name: 'octo/example',
  pr_number: 7,
  pr_author: 'author',
  head_sha: 'head-sha'
}
const marker = '<!-- run -->'
const review = {
  id: 11,
  html_url: 'https://example.test/review/11',
  state: 'CHANGES_REQUESTED'
}

beforeEach(() => {
  setGitHubAppMetadata({ slug: 'sec-review-bot' })
})
afterEach(() => {
  setGitHubAppMetadata()
})

test('one review carries start fields only for multi-line suggestions', async () => {
  const claim = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const { octokit, requests } = fakeGitHub(({ method }) => {
    if (method === 'GET') {
      return githubJson([])
    }
    expect(claim).toHaveBeenCalledOnce()
    return githubJson(review)
  })
  const result = await publishPullRequestSuggestionReview(octokit, {
    pr,
    review_body: marker + '\nFix both files.',
    event: 'REQUEST_CHANGES',
    marker,
    candidates: [
      { path: 'a.ts', body: 'one', line: 1, side: 'RIGHT', start_line: 1 },
      { path: 'b.ts', body: 'two', line: 5, side: 'LEFT', start_line: 3 }
    ],
    assert_publication_claim: claim
  })

  expect(requests.map(({ method, url }) => [method, new URL(url).pathname])).toStrictEqual([
    ['GET', '/repos/octo/example/pulls/7/reviews'],
    ['POST', '/repos/octo/example/pulls/7/reviews']
  ])
  // GitHub rejects a start_line that repeats the single-line anchor.
  expect(requests[1]?.body).toStrictEqual({
    commit_id: pr.head_sha,
    body: marker + '\nFix both files.',
    event: 'REQUEST_CHANGES',
    comments: [
      { path: 'a.ts', body: 'one', line: 1, side: 'RIGHT' },
      { path: 'b.ts', body: 'two', line: 5, side: 'LEFT', start_line: 3, start_side: 'LEFT' }
    ]
  })
  expect(result).toStrictEqual({
    review_id: review.id,
    html_url: review.html_url,
    state: review.state,
    reused: false,
    count: 2,
    comments: [
      { path: 'a.ts', line: 1, start_line: 1 },
      { path: 'b.ts', line: 5, start_line: 3 }
    ]
  })
})

test('an existing marked review needs no new claim or POST', async () => {
  const { octokit, requests } = fakeGitHub(() =>
    githubJson([
      {
        ...review,
        body: marker + '\nold',
        user: { login: 'sec-review-bot[bot]', type: 'Bot' }
      }
    ])
  )
  const claim = vi.fn<() => Promise<void>>()
  const result = await publishPullRequestSuggestionReview(octokit, {
    pr,
    review_body: 'new',
    event: 'COMMENT',
    marker,
    candidates: [],
    assert_publication_claim: claim
  })

  expect(result).toMatchObject({ reused: true, review_id: review.id, html_url: review.html_url })
  expect(requests.map(({ method }) => method)).toStrictEqual(['GET'])
  expect(claim).not.toHaveBeenCalled()
})

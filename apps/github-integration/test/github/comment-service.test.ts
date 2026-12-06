import { expect, beforeEach, test } from 'vitest'

import {
  createIssueCommentUnlessMarkerExists,
  createPullRequestReviewUnlessMarkerExists
} from '../../src/github/comment-service.js'
import { setGitHubAppMetadata } from '../../src/github/github-app-metadata-service.js'
import { PublicationClaimLostError } from '../../src/review-runs/publication-claim.js'
import { fakeGitHub, githubJson } from '../github-client.js'

/** Records how many times a comment- or review-creating request reached the API. */
function countingGitHub(respond: Parameters<typeof fakeGitHub>[0]) {
  const counts = { createComment: 0, createReview: 0 }
  const harness = fakeGitHub((request) => {
    if (request.method === 'POST') {
      const path = new URL(request.url).pathname
      if (/\/comments$/.test(path)) {
        counts.createComment += 1
      }
      if (/\/reviews$/.test(path)) {
        counts.createReview += 1
      }
    }
    return respond(request)
  })
  return { ...harness, counts }
}

const assertPublicationClaim = async (): Promise<void> => {}

beforeEach(() => {
  setGitHubAppMetadata({ slug: 'sec-review-bot' })
})

test('createIssueCommentUnlessMarkerExists skips creation when marker already exists', async () => {
  const { octokit, counts } = countingGitHub(({ method }) => {
    if (method === 'GET') {
      return githubJson([
        {
          id: 123,
          body: '<!-- sec-review-bot:repository-summary-run:run-1 -->\nold body',
          html_url: 'https://example.test/comment/123',
          user: { login: 'sec-review-bot[bot]', type: 'Bot' }
        }
      ])
    }
    return githubJson({ id: 456, html_url: 'https://example.test/comment/456' })
  })

  const result = await createIssueCommentUnlessMarkerExists(octokit, {
    owner_login: 'octo',
    repo_name: 'example',
    issue_number: 1,
    body: '<!-- sec-review-bot:repository-summary-run:run-1 -->\nnew body',
    marker: '<!-- sec-review-bot:repository-summary-run:run-1 -->',
    assert_publication_claim: assertPublicationClaim
  })

  expect(result.id).toBe(123)
  expect(result.reused).toBe(true)
  expect(counts.createComment).toBe(0)
})

test('createIssueCommentUnlessMarkerExists does not reuse another bot marker', async () => {
  const marker = '<!-- sec-review-bot:repository-summary-run:run-1 -->'
  const { octokit, counts } = countingGitHub(({ method }) => {
    if (method === 'GET') {
      return githubJson([
        {
          id: 123,
          body: `${marker}\nother bot body`,
          html_url: 'https://example.test/comment/123',
          user: { login: 'other-bot[bot]', type: 'Bot' }
        }
      ])
    }
    return githubJson({ id: 456, html_url: 'https://example.test/comment/456' })
  })

  const result = await createIssueCommentUnlessMarkerExists(octokit, {
    owner_login: 'octo',
    repo_name: 'example',
    issue_number: 1,
    body: `${marker}\nnew body`,
    marker,
    assert_publication_claim: assertPublicationClaim
  })

  expect(result.id).toBe(456)
  expect(result.reused).toBe(false)
  expect(counts.createComment).toBe(1)
})

test('createIssueCommentUnlessMarkerExists creates when marker is absent', async () => {
  const { octokit, counts } = countingGitHub(({ method }) =>
    method === 'GET'
      ? githubJson([])
      : githubJson({ id: 456, html_url: 'https://example.test/comment/456' })
  )

  const result = await createIssueCommentUnlessMarkerExists(octokit, {
    owner_login: 'octo',
    repo_name: 'example',
    issue_number: 1,
    body: '<!-- sec-review-bot:repository-summary-run:run-1 -->\nbody',
    marker: '<!-- sec-review-bot:repository-summary-run:run-1 -->',
    assert_publication_claim: assertPublicationClaim
  })

  expect(result.id).toBe(456)
  expect(result.reused).toBe(false)
  expect(counts.createComment).toBe(1)
})

test('issue comment creation stops after marker lookup when publication claim is lost', async () => {
  const { octokit, counts } = countingGitHub(({ method }) =>
    method === 'GET'
      ? githubJson([])
      : githubJson({ id: 456, html_url: 'https://example.test/comment/456' })
  )

  await expect(
    createIssueCommentUnlessMarkerExists(octokit, {
      owner_login: 'octo',
      repo_name: 'example',
      issue_number: 1,
      body: 'new body',
      marker: '<!-- run-1 -->',
      assert_publication_claim: async () => {
        throw new PublicationClaimLostError('run-1')
      }
    })
  ).rejects.toThrow(PublicationClaimLostError)
  expect(counts.createComment).toBe(0)
})

test('createPullRequestReviewUnlessMarkerExists reuses a marked bot review', async () => {
  const marker = '<!-- sec-review-bot:pull-request-review-run:run-1 -->'
  const { octokit, counts } = countingGitHub(({ method }) => {
    if (method === 'GET') {
      return githubJson([
        {
          id: 123,
          body: `${marker}\nold body`,
          html_url: 'https://example.test/review/123',
          state: 'CHANGES_REQUESTED',
          user: { login: 'sec-review-bot[bot]', type: 'Bot' }
        }
      ])
    }
    throw new Error('createReview should not be called')
  })

  const result = await createPullRequestReviewUnlessMarkerExists(octokit, {
    owner_login: 'octo',
    repo_name: 'example',
    pr_number: 7,
    commit_id: 'head-sha',
    body: `${marker}\nnew body`,
    marker,
    event: 'REQUEST_CHANGES',
    comments: [],
    assert_publication_claim: assertPublicationClaim
  })

  expect(result).toStrictEqual({
    id: 123,
    html_url: 'https://example.test/review/123',
    state: 'CHANGES_REQUESTED',
    reused: true
  })
  expect(counts.createReview).toBe(0)
})

test('createPullRequestReviewUnlessMarkerExists creates when marker is absent', async () => {
  const marker = '<!-- sec-review-bot:pull-request-review-run:run-1 -->'
  const { octokit, counts } = countingGitHub(({ method }) =>
    method === 'GET'
      ? githubJson([])
      : githubJson({
          id: 456,
          html_url: 'https://example.test/review/456',
          state: 'CHANGES_REQUESTED'
        })
  )

  const result = await createPullRequestReviewUnlessMarkerExists(octokit, {
    owner_login: 'octo',
    repo_name: 'example',
    pr_number: 7,
    commit_id: 'head-sha',
    body: `${marker}\nbody`,
    marker,
    event: 'REQUEST_CHANGES',
    comments: [],
    assert_publication_claim: assertPublicationClaim
  })

  expect(result.id).toBe(456)
  expect(result.reused).toBe(false)
  expect(counts.createReview).toBe(1)
})

test('approval fallback rechecks publication ownership before creating a comment review', async () => {
  let ownershipChecks = 0
  let reviewAttempts = 0
  const { octokit, counts } = countingGitHub(({ method }) => {
    if (method === 'GET') {
      return githubJson([])
    }
    reviewAttempts += 1
    // The first attempt is rejected the way GitHub rejects approving your own PR. Returning a
    // response (rather than throwing) is what a real API does, so Octokit maps it to a
    // RequestError with status 422 and the code under test takes its fallback path.
    if (reviewAttempts === 1) {
      return githubJson({ message: 'Cannot approve your own pull request' }, 422)
    }
    return githubJson({
      id: 456,
      html_url: 'https://example.test/review/456',
      state: 'COMMENTED'
    })
  })

  await createPullRequestReviewUnlessMarkerExists(octokit, {
    owner_login: 'octo',
    repo_name: 'example',
    pr_number: 7,
    commit_id: 'head-sha',
    body: 'review body',
    marker: '<!-- run-1 -->',
    event: 'APPROVE',
    comments: [],
    assert_publication_claim: async () => {
      ownershipChecks += 1
    }
  })

  expect(counts.createReview).toBe(2)
  expect(ownershipChecks).toBe(2)
})

test.each([65_535, 65_536, 65_537, 200_000])(
  'issue publication bounds a %i-character body and preserves retry identity',
  async (length) => {
    const marker = '<!-- run-length-test -->'
    const body = 'x'.repeat(length - marker.length) + marker
    let postedBody = ''
    const { octokit } = fakeGitHub((request) => {
      if (request.method === 'GET') {
        return githubJson(
          postedBody
            ? [
                {
                  id: 1,
                  html_url: 'url',
                  body: postedBody,
                  user: { login: 'sec-review-bot[bot]', type: 'Bot' }
                }
              ]
            : []
        )
      }
      postedBody = (request.body as { body: string }).body
      expect(postedBody.length).toBeLessThanOrEqual(65_536)
      return githubJson({ id: 1, html_url: 'url' })
    })
    const args = {
      owner_login: 'octo',
      repo_name: 'example',
      issue_number: 1,
      body,
      marker,
      assert_publication_claim: assertPublicationClaim
    }
    await createIssueCommentUnlessMarkerExists(octokit, args)
    expect(postedBody).toContain(marker)
    if (length <= 65_536) {
      expect(postedBody).toBe(body)
    } else {
      expect(postedBody).toContain('Comment shortened for GitHub.')
    }
    expect((await createIssueCommentUnlessMarkerExists(octokit, args)).reused).toBe(true)
  }
)

test('review publication safely previews oversized Markdown and inline suggestions', async () => {
  const marker = '<!-- run-large-review -->'
  const body = '<details>\n```suggestion\n' + '<&😀'.repeat(30_000) + marker
  const { octokit, requests } = fakeGitHub(({ method }) =>
    method === 'GET' ? githubJson([]) : githubJson({ id: 1, html_url: 'url', state: 'COMMENTED' })
  )
  await createPullRequestReviewUnlessMarkerExists(octokit, {
    owner_login: 'octo',
    repo_name: 'example',
    pr_number: 1,
    commit_id: 'head',
    body,
    marker,
    comments: [{ path: 'file.ts', body, line: 1, side: 'RIGHT' }],
    assert_publication_claim: assertPublicationClaim
  })
  const payload = requests.find((request) => request.method === 'POST')?.body as {
    body: string
    comments: [{ body: string }]
  }
  for (const preview of [payload.body, payload.comments[0].body]) {
    expect(preview.length).toBeLessThanOrEqual(65_536)
    expect(preview.isWellFormed()).toBe(true)
    expect(preview.startsWith('<pre>\n&lt;details&gt;')).toBe(true)
    expect(preview).toContain('&lt;&amp;😀')
    expect(preview).toContain('\n</pre>\n')
  }
  expect(payload.body.endsWith(marker)).toBe(true)
})

test.each(['comment', 'review'] as const)(
  '%s publication preserves oversized GitHub IDs in JSON for creation and reconciliation',
  async (kind) => {
    // Send the ID as a JSON number so the real SDK exercises its bigint parser.
    const id = '9007199254740993'
    const marker = '<!-- sec-review-bot:large-id -->'
    let exists = false
    const { octokit } = fakeGitHub(({ method }) => {
      const record = `{"id":${id},"html_url":"https://example.test/${kind}/${id}","state":"COMMENTED","body":"${marker}","user":{"id":${id},"login":"sec-review-bot[bot]","type":"Bot"}}`
      return new Response(method === 'GET' ? (exists ? `[${record}]` : '[]') : record, {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    })
    const publish = async () => {
      const common = {
        owner_login: 'octo',
        repo_name: 'example',
        body: marker,
        marker,
        assert_publication_claim: assertPublicationClaim
      }
      return kind === 'comment'
        ? await createIssueCommentUnlessMarkerExists(octokit, { ...common, issue_number: 1 })
        : await createPullRequestReviewUnlessMarkerExists(octokit, {
            ...common,
            pr_number: 1,
            commit_id: 'abc',
            comments: []
          })
    }
    const created = await publish()
    expect(created.id).toBe(id)
    expect(created.reused).toBe(false)
    expect(JSON.parse(JSON.stringify(created))).toMatchObject({ id })
    exists = true
    const reconciled = await publish()
    expect(reconciled.id).toBe(id)
    expect(reconciled.reused).toBe(true)
    expect(JSON.parse(JSON.stringify(reconciled))).toMatchObject({ id })
  }
)

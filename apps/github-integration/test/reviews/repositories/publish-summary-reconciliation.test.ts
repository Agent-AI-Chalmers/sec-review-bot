import { afterEach, beforeEach, expect, test } from 'vitest'

import { setGitHubAppMetadata } from '../../../src/github/github-app-metadata-service.ts'
import { handleRepositoryReviewRun } from '../../../src/reviews/repositories/publish.ts'
import { REPOSITORY_SECURITY_SUMMARY_ISSUE_TITLE } from '../../../src/reviews/repositories/renderer.ts'
import { contractFixture } from '../../contract-fixtures.ts'
import { fakeGitHub, githubJson, unusedGitHub, type FakeGitHub } from '../../github-client.ts'
import { publishContextForWorkflow } from '../../publish-context-fixtures.ts'
import { publicationStep, publicationStepStore } from '../publication-step-store.ts'

const issue = 'repository:summary-issue'
const comment = 'repository:summary-comment'
const marker = '<!-- sec-review-bot:repository-summary-run:run-1 -->'

beforeEach(() => {
  setGitHubAppMetadata({ slug: 'sec-review-bot' })
})
afterEach(() => {
  setGitHubAppMetadata()
})

function publish(store: ReturnType<typeof publicationStepStore>, octokit: FakeGitHub['octokit']) {
  return handleRepositoryReviewRun({
    run: { run_id: 'run-1', publish_context: publishContextForWorkflow('repository-review') },
    result: contractFixture('repository-review-result-blocked.json'),
    store,
    claim_token: 'claim',
    assert_publication_claim: async () => {},
    installation_octokit_for_repo: async () => octokit
  })
}

test.each([null, '0', 'old-id', '0x1f', '31.00000000000000001', '9007199254740993'])(
  'invalid saved summary issue %s stops before claiming the comment',
  async (remote_object_id) => {
    const store = publicationStepStore([
      publicationStep(comment),
      publicationStep(issue, { status: 'succeeded', remote_object_id })
    ])
    const { octokit, requests } = unusedGitHub()
    await expect(publish(store, octokit)).rejects.toThrow(/issue number/)
    expect(store.requirePublicationStepClaim).not.toHaveBeenCalled()
    expect(requests).toStrictEqual([])
  }
)

test('a recorded issue resumes directly at its comment with no issue lookup', async () => {
  const store = publicationStepStore([
    publicationStep(comment),
    publicationStep(issue, { status: 'succeeded', remote_object_id: '31' })
  ])
  const { octokit, requests } = fakeGitHub(({ method }) =>
    method === 'GET'
      ? githubJson([])
      : githubJson({ id: 56, html_url: 'https://example.test/c/56' })
  )
  await publish(store, octokit)
  expect(requests.map(({ method, url }) => method + ' ' + new URL(url).pathname)).toStrictEqual([
    'GET /repos/octo/example/issues/31/comments',
    'POST /repos/octo/example/issues/31/comments'
  ])
  expect(store.requirePublicationStepClaim).toHaveBeenCalledExactlyOnceWith(
    'run-1',
    'claim',
    comment
  )
})

test.each([issue, comment])(
  'reconciles an exhausted %s against the matching issue and run marker',
  async (exhausted) => {
    const store = publicationStepStore([publicationStep(comment), publicationStep(issue)])
    store.requirePublicationStepClaim.mockImplementation(async (_run, _token, key) => {
      if (key === exhausted) {
        throw Object.assign(new Error('No attempts left'), {
          status: 409,
          code: 'PUBLICATION_STEP_RETRY_EXHAUSTED'
        })
      }
    })
    const title = REPOSITORY_SECURITY_SUMMARY_ISSUE_TITLE
    const existing = {
      id: 55,
      html_url: 'https://example.test/c/55',
      body: marker,
      user: { login: 'sec-review-bot[bot]', type: 'Bot' }
    }
    const { octokit, requests } = fakeGitHub(({ method, url }) => {
      const path = new URL(url).pathname
      if (method === 'GET' && path === '/repos/octo/example/issues') {
        return githubJson([
          { number: 16, title, pull_request: {} },
          { number: 17, title }
        ])
      }
      if (path === '/repos/octo/example/issues/17/comments') {
        if (method === 'GET') {
          const previous = { ...existing, id: 54, body: marker.replace('run-1', 'run-10') }
          return githubJson(exhausted === comment ? [previous, existing] : [previous])
        }
        if (method === 'POST') {
          return githubJson({ id: 56, html_url: 'https://example.test/c/56' })
        }
      }
      throw new Error(`Unexpected ${method} ${path}`)
    })

    await publish(store, octokit)

    const writes = requests.filter(({ method }) => method !== 'GET')
    if (exhausted === issue) {
      expect(store.settleExhaustedPublicationStep).toHaveBeenCalledExactlyOnceWith(
        'run-1',
        'claim',
        issue,
        { remote: { id: 17 } }
      )
      expect(writes.map(({ body }) => body)).toStrictEqual([
        { body: expect.stringContaining(marker) as unknown }
      ])
      expect(store.completePublicationStep).toHaveBeenCalledExactlyOnceWith(
        'run-1',
        'claim',
        comment,
        { id: 56, url: 'https://example.test/c/56' }
      )
    } else {
      expect(store.settleExhaustedPublicationStep).toHaveBeenCalledExactlyOnceWith(
        'run-1',
        'claim',
        comment,
        { remote: { id: 55, url: existing.html_url } }
      )
      expect(store.completePublicationStep).toHaveBeenCalledExactlyOnceWith(
        'run-1',
        'claim',
        issue,
        { id: 17 }
      )
      expect(writes).toStrictEqual([])
    }
  }
)

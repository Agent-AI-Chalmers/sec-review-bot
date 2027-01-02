import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { EXECUTION_API_VERSION } from '../../../src/execution/execution-api-version.ts'
import { setGitHubAppMetadata } from '../../../src/github/github-app-metadata-service.ts'
import { PublicationClaimLostError } from '../../../src/review-runs/publication-claim.ts'
import { handlePullRequestReviewRun } from '../../../src/reviews/pull-requests/publish.ts'
import { parseReviewRecord, type ReviewRecord } from '../../../src/reviews/review-record.ts'
import { contractFixture } from '../../contract-fixtures.ts'
import { fakeGitHub, githubJson } from '../../github-client.ts'
import { publicationStep, publicationStepStore } from '../publication-step-store.ts'

beforeEach(() => {
  setGitHubAppMetadata({ slug: 'web-sec-bot' })
})
afterEach(() => {
  setGitHubAppMetadata()
})

const marker = '<!-- sec-review-bot:pull-request-review-run:run-1 -->'
const stepKey = 'pull-request:review'
const header = ['diff --git a/src/app.js b/src/app.js', '--- a/src/app.js', '+++ b/src/app.js']
const visible = [
  ...header,
  '@@ -4,2 +4 @@',
  '-const limit = 2',
  '-const total = limit',
  '+const total = 3'
].join('\n')
const patch = [visible, '@@ -24 +23 @@', '-const size = 4', '+const size = 5'].join('\n')

const existing = {
  id: 31,
  html_url: 'https://example.test/review/31',
  state: 'COMMENTED',
  body: marker + '\n\nReviewed.',
  user: { login: 'web-sec-bot[bot]', type: 'Bot' }
}

function publication(
  verdict: ReviewRecord['analysis']['verdict'],
  { author = 'alice', diff = null }: { author?: string; diff?: string | null } = {}
) {
  const store = publicationStepStore([publicationStep(stepKey)])
  const claim = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const list = vi.fn(() => githubJson([]))
  const submit = vi.fn<(body: unknown) => Response>(() =>
    githubJson({ id: 2, html_url: 'https://example.test/review/2', state: 'COMMENTED' })
  )
  const { octokit } = fakeGitHub(({ method, url, body }) => {
    const path = new URL(url).pathname
    if (path === '/repos/octo/example/pulls/7/reviews') {
      if (method === 'GET') {
        return list()
      }
      if (method === 'POST') {
        return submit(body)
      }
    }
    throw new Error(`Unexpected ${method} ${path}`)
  })
  const install = vi.fn(async (_repo: string) => octokit)
  const record = parseReviewRecord(contractFixture('review-record-no-actionable.json'))
  record.analysis = { verdict, overview: 'Review of the size calculation.', narratives: [] }
  record.mitigation.patch_diff = diff
  const publish = () =>
    handlePullRequestReviewRun({
      run: {
        run_id: 'run-1',
        publish_context: {
          pr: {
            repo_name: 'example',
            repo_full_name: 'octo/example',
            owner_login: 'octo',
            pr_number: 7,
            pr_author: author,
            head_sha: 'head-sha'
          },
          files: [{ filename: 'src/app.js', patch: '@@ -4 +4,2 @@' }],
          event_type: 'manual_review'
        }
      },
      result: { api_version: EXECUTION_API_VERSION, review_record: record },
      store,
      claim_token: 'claim-1',
      assert_publication_claim: claim,
      installation_octokit_for_repo: install
    })

  return { publish, store, list, submit, claim, install }
}

test.each([
  ['confirmed-vulnerability', 'alice', 'COMMENT'],
  ['confirmed-defect', 'alice', 'COMMENT'],
  ['plausible-risk', 'alice', 'COMMENT'],
  ['inconclusive', 'alice', 'COMMENT'],
  ['no-actionable-finding', 'alice', 'APPROVE'],
  ['no-actionable-finding', 'web-sec-bot[bot]', 'COMMENT']
] as const)('publishes %s on a PR by %s as %s', async (verdict, author, event) => {
  const { publish, store, submit, install } = publication(verdict, { author })
  await publish()

  expect(install).toHaveBeenCalledExactlyOnceWith('octo/example')
  expect(store.initializePublicationSteps).toHaveBeenCalledExactlyOnceWith('run-1', 'claim-1', [
    stepKey
  ])
  expect(submit).toHaveBeenCalledExactlyOnceWith({
    commit_id: 'head-sha',
    event,
    body: expect.stringContaining(marker) as unknown,
    comments: []
  })
  expect(submit.mock.calls[0]?.[0]).toMatchObject({
    body: expect.stringContaining('Review of the size calculation.') as unknown
  })
  expect(store.completePublicationStep).toHaveBeenCalledExactlyOnceWith(
    'run-1',
    'claim-1',
    stepKey,
    {
      id: 2,
      url: 'https://example.test/review/2'
    }
  )
})

test('missing app metadata prevents approval even on an otherwise clean PR', async () => {
  setGitHubAppMetadata()
  const { publish, submit } = publication('no-actionable-finding', { author: 'web-sec-bot[bot]' })
  await expect(publish()).rejects.toThrow(/metadata is not loaded/)
  expect(submit).not.toHaveBeenCalled()
})

test.each([
  { message: 'Unprocessable Entity', errors: ['Review Can not approve your own pull request'] },
  { message: 'Review cannot approve your own pull request', errors: [] }
])('retries an own-PR approval rejection as a comment for $message', async (error) => {
  const { publish, submit } = publication('no-actionable-finding')
  submit.mockReturnValueOnce(githubJson(error, 422))
  await publish()

  const review = {
    commit_id: 'head-sha',
    comments: [],
    body: expect.stringContaining(marker) as unknown
  }
  expect(submit.mock.calls).toStrictEqual([
    [{ ...review, event: 'APPROVE' }],
    [{ ...review, event: 'COMMENT' }]
  ])
})

test.each([
  [422, 'Commit is outside the pull request'],
  [403, 'Review cannot approve your own pull request']
] as const)('does not downgrade an unrelated GitHub %i rejection', async (status, message) => {
  const { publish, submit, store } = publication('no-actionable-finding')
  submit.mockReturnValueOnce(githubJson({ message }, status))
  await expect(publish()).rejects.toMatchObject({ status })
  expect(submit).toHaveBeenCalledTimes(1)
  expect(store.completePublicationStep).not.toHaveBeenCalled()
})

test.each([
  ['fully visible', visible, 1],
  ['outside the review', visible.replaceAll('src/app.js', 'src/other.js'), 0]
] as const)('a patch %s needs no partial-mapping section', async (_, diff, count) => {
  const { publish, submit } = publication('confirmed-defect', { diff })
  await publish()
  expect(submit).toHaveBeenCalledOnce()
  const review = submit.mock.calls[0]?.[0] as { body: string; comments: unknown[] }
  expect(review.body).toContain(marker)
  expect(review.body).toContain('Review of the size calculation.')
  expect(review.body).not.toContain('### Unmapped Mitigation Changes')
  expect(review.comments).toHaveLength(count)
})

test('reports each missed edit at its own position after an inline edit shifts the lines', async () => {
  const diff = [
    ...header,
    '@@ -4,7 +4,8 @@',
    '-one',
    '+ONE',
    '+extra',
    ' two',
    '-three',
    '+THREE',
    ' four',
    '-five',
    ' six',
    '-seven',
    '+SEVEN',
    '+more'
  ].join('\n')
  const { publish, submit } = publication('confirmed-defect', { diff })
  await publish()
  const review = submit.mock.calls[0]?.[0] as { body: string; comments: unknown[] }
  expect(review.comments).toMatchObject([{ line: 4 }])
  const section = review.body.split('### Unmapped Mitigation Changes')[1]
  expect.assert(section)
  expect(section.match(/\[(?:new|old):\d+, count:\d+\]/g)).toStrictEqual([
    '[new:7, count:1]',
    '[old:8, count:1]',
    '[new:10, count:2]'
  ])
})

test.each([10, 11])(
  'lists at most ten of %i unmapped changes after the inline edit',
  async (count) => {
    const files = Array.from({ length: count - 1 }, (_, index) => `extra-${index}.js`)
    files[0] = 'extra`file.js'
    const diff = [
      visible,
      '@@ -24 +22,0 @@',
      '-removed',
      ...files.map((path) => visible.replaceAll('src/app.js', path))
    ].join('\n')
    const { publish, submit } = publication('confirmed-defect', { diff })
    await publish()
    const review = submit.mock.calls[0]?.[0] as { body: string; comments: unknown[] }
    expect(review.comments).toHaveLength(1)
    const section = review.body.split('### Unmapped Mitigation Changes')[1]
    expect.assert(section)
    // A deletion can still point to the PR head, unlike an absent file.
    const entries = section
      .split('\n')
      .filter((line) => line.startsWith('- `'))
      .map((line) => line.split(': '))
    expect(entries.map(([path]) => path)).toStrictEqual([
      '- `src/app.js` [old:24, count:1]',
      '- ``extra`file.js``',
      ...files.slice(1, 9).map((path) => '- `' + path + '`')
    ])
    const reasons = entries.map(([, reason]) => reason)
    expect(reasons.every(Boolean)).toBe(true)
    expect(reasons[0]).not.toBe(reasons[1])
    if (count > 10) {
      expect(section).toContain('(+1 more unmapped')
    } else {
      expect(section).not.toContain('more unmapped')
    }
  }
)

test.each(['confirmed-defect', 'confirmed-vulnerability'] as const)(
  '%s posts only the anchored edit inline and identifies the other hunk in the review',
  async (verdict) => {
    const { publish, submit, store } = publication(verdict, { diff: patch })
    await publish()
    expect(submit).toHaveBeenCalledExactlyOnceWith({
      commit_id: 'head-sha',
      event: 'COMMENT',
      body: expect.stringContaining('`src/app.js` [new:23, count:1]') as unknown,
      comments: [
        {
          path: 'src/app.js',
          side: 'RIGHT',
          line: 5,
          start_side: 'RIGHT',
          start_line: 4,
          body: '```suggestion\nconst total = 3\n```'
        }
      ]
    })
    expect(store.completePublicationStep).toHaveBeenCalledExactlyOnceWith(
      'run-1',
      'claim-1',
      stepKey,
      {
        id: 2,
        url: 'https://example.test/review/2'
      }
    )
  }
)

test.each([
  ['plain', null],
  ['suggestion', patch]
] as const)('stops a %s review if its claim expires during marker lookup', async (_, diff) => {
  const { publish, claim, list, submit, store } = publication('confirmed-vulnerability', { diff })
  const lost = new PublicationClaimLostError('run-1')
  list.mockImplementationOnce(() => {
    claim.mockRejectedValue(lost)
    return githubJson([])
  })
  await expect(publish()).rejects.toBe(lost)
  expect(submit).not.toHaveBeenCalled()
  expect(store.failPublicationStep).not.toHaveBeenCalled()
  expect(store.completePublicationStep).not.toHaveBeenCalled()
})

test('a retry recovers a suggestion review accepted before the response was lost', async () => {
  const { publish, list, submit, store } = publication('confirmed-vulnerability', { diff: patch })
  submit.mockImplementationOnce(() => {
    throw new Error('connection reset')
  })
  await expect(publish()).rejects.toThrow(/connection reset/)
  expect(store.failPublicationStep).toHaveBeenCalledExactlyOnceWith(
    'run-1',
    'claim-1',
    stepKey,
    { code: null, message: expect.stringContaining('connection reset') as unknown },
    { retry: true }
  )
  expect(store.completePublicationStep).not.toHaveBeenCalled()
  list.mockReturnValueOnce(githubJson([existing]))
  await publish()
  expect(submit).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ body: expect.stringContaining(marker) as unknown })
  )
  expect(store.completePublicationStep).toHaveBeenCalledExactlyOnceWith(
    'run-1',
    'claim-1',
    stepKey,
    { id: existing.id, url: existing.html_url }
  )
})

test('an exhausted claim settles from the existing review without another submission', async () => {
  const { publish, list, submit, store } = publication('confirmed-vulnerability')
  store.requirePublicationStepClaim.mockRejectedValue(
    Object.assign(new Error('no attempts left'), { code: 'PUBLICATION_STEP_RETRY_EXHAUSTED' })
  )
  list.mockReturnValueOnce(githubJson([existing]))
  await publish()
  expect(store.settleExhaustedPublicationStep).toHaveBeenCalledExactlyOnceWith(
    'run-1',
    'claim-1',
    stepKey,
    { remote: { id: existing.id, url: existing.html_url } }
  )
  expect(submit).not.toHaveBeenCalled()
  expect(store.completePublicationStep).not.toHaveBeenCalled()
})

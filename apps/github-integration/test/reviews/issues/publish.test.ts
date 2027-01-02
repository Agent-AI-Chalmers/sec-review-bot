import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { EXECUTION_API_VERSION } from '../../../src/execution/execution-api-version.ts'
import { setGitHubAppMetadata } from '../../../src/github/github-app-metadata-service.ts'
import { PublicationClaimLostError } from '../../../src/review-runs/publication-claim.ts'
import { handleIssueReviewRun } from '../../../src/reviews/issues/publish.ts'
import { parseReviewRecord } from '../../../src/reviews/review-record.ts'
import { contractFixture } from '../../contract-fixtures.ts'
import { githubJson } from '../../github-client.ts'
import { publishContextForWorkflow } from '../../publish-context-fixtures.ts'
import { draftGitHub } from '../draft-github.ts'
import { publicationStep, publicationStepStore } from '../publication-step-store.ts'

const draft = 'issue:draft-pr'
const summary = 'issue:summary-comment'
const marker = '<!-- sec-review-bot:issue-review-run:run-1 -->'
const exhaustion = Object.assign(new Error('No attempts left'), {
  status: 409,
  code: 'PUBLICATION_STEP_RETRY_EXHAUSTED'
})
const posted = {
  id: 41,
  html_url: 'https://example.test/comment/41',
  body: marker,
  user: { login: 'review-app[bot]', type: 'Bot' }
}

beforeEach(() => {
  setGitHubAppMetadata({ slug: 'review-app' })
})
afterEach(() => {
  setGitHubAppMetadata()
})

function publication(open_pr: boolean) {
  const github = draftGitHub()
  const store = publicationStepStore([
    publicationStep(summary),
    ...(open_pr ? [publicationStep(draft)] : [])
  ])
  const claim = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const record = parseReviewRecord(contractFixture('review-record.json'))
  const publish = () =>
    handleIssueReviewRun({
      run: {
        run_id: 'run-1',
        publish_context: {
          ...publishContextForWorkflow('issue-review'),
          workspace_ref: 'base-sha',
          open_pr
        }
      },
      result: { api_version: EXECUTION_API_VERSION, review_record: record },
      store,
      claim_token: 'claim',
      assert_publication_claim: claim,
      installation_octokit_for_repo: async () => github.octokit
    })
  return { github, store, record, publish, claim }
}

test('an opted-in review records the new draft before linking it from the issue', async () => {
  const { github, store, publish } = publication(true)
  await publish()

  expect(store.initializePublicationSteps).toHaveBeenCalledExactlyOnceWith('run-1', 'claim', [
    draft,
    summary
  ])
  expect(github.create).toHaveBeenCalledOnce()
  expect(github.writes().at(-1)?.body).toMatchObject({
    body: expect.stringContaining('PR: #1 (https://example.test/pull/1)') as unknown
  })
  expect(store.completePublicationStep.mock.calls).toStrictEqual([
    ['run-1', 'claim', draft, { id: 1, url: 'https://example.test/pull/1' }],
    ['run-1', 'claim', summary, { id: 17, url: 'https://example.test/comment/17' }]
  ])
})

test.each([
  { open: false, next: 'none' },
  { open: true, next: 'retry-ai' },
  { open: true, next: 'manual-review' }
] as const)(
  'only publishes the issue comment when open_pr=$open and next_step=$next',
  async ({ open, next }) => {
    const { github, store, record, publish } = publication(open)
    record.verification.next_step = next
    await publish()
    expect(store.initializePublicationSteps).toHaveBeenCalledExactlyOnceWith('run-1', 'claim', [
      summary
    ])
    expect(github.writes().map(({ body }) => body)).toStrictEqual([
      { body: expect.stringContaining(marker) as unknown }
    ])
    expect(github.writes()[0]?.body).toMatchObject({
      body: expect.stringContaining('src/webhook.ts') as unknown
    })
  }
)

test.each([
  { status: 'uncertain', id: null, numbered: true },
  { status: 'succeeded', id: '42', numbered: true },
  { status: 'succeeded', id: null, numbered: false },
  { status: 'succeeded', id: 'old-id', numbered: false },
  { status: 'succeeded', id: '9007199254740993', numbered: false }
] as const)(
  'a $status draft with saved id $id is linked without a second PR',
  async ({ status, id, numbered }) => {
    const { github, store, publish } = publication(true)
    const remote = { id: 42, url: 'https://example.test/pull/42' }
    if (status === 'succeeded') {
      store.listPublicationSteps.mockResolvedValue([
        publicationStep(summary),
        publicationStep(draft, {
          status,
          remote_object_id: id,
          remote_object_url: remote.url
        })
      ])
    } else {
      store.requirePublicationStepClaim.mockRejectedValueOnce(exhaustion)
      github.list.mockReturnValueOnce(githubJson([{ number: 42, html_url: remote.url }]))
    }

    await publish()
    if (status === 'succeeded') {
      expect(store.requirePublicationStepClaim).toHaveBeenCalledExactlyOnceWith(
        'run-1',
        'claim',
        summary
      )
    } else {
      expect(new URL(github.requests[0]!.url).searchParams.get('head')).toBe(
        'octo:sec-review-bot/issue-7-run-1'
      )
      expect(store.settleExhaustedPublicationStep).toHaveBeenCalledExactlyOnceWith(
        'run-1',
        'claim',
        draft,
        { remote }
      )
    }
    const link = numbered ? `PR: #42 (${remote.url})` : `PR: ${remote.url}`
    expect(github.writes().map(({ body }) => body)).toStrictEqual([
      { body: expect.stringContaining(link) as unknown }
    ])
    expect(store.completePublicationStep).toHaveBeenCalledExactlyOnceWith(
      'run-1',
      'claim',
      summary,
      { id: 17, url: 'https://example.test/comment/17' }
    )
  }
)

test.each([
  { found: true, accepted: true },
  { found: false, accepted: true },
  { found: true, accepted: false }
])(
  'an exhausted comment succeeds only if found=$found and accepted=$accepted',
  async ({ found, accepted }) => {
    const { github, store, publish } = publication(false)
    store.requirePublicationStepClaim.mockRejectedValue(exhaustion)
    store.settleExhaustedPublicationStep.mockResolvedValue(accepted)
    github.comments.mockReturnValueOnce(githubJson(found ? [posted] : []))

    if (found && accepted) {
      await publish()
    } else {
      await expect(publish()).rejects.toBe(exhaustion)
    }
    expect(store.settleExhaustedPublicationStep).toHaveBeenCalledExactlyOnceWith(
      'run-1',
      'claim',
      summary,
      found ? { remote: { id: posted.id, url: posted.html_url } } : null
    )
    expect(github.writes()).toStrictEqual([])
    expect(store.failPublicationStep).not.toHaveBeenCalled()
  }
)

test.each([true, false])(
  'a failed comment lookup distinguishes report accepted=%s from claim loss',
  async (accepted) => {
    const { github, store, publish } = publication(false)
    store.requirePublicationStepClaim.mockRejectedValue(exhaustion)
    github.comments.mockReturnValueOnce(githubJson({ message: 'Bad Gateway' }, 502))
    store.failPublicationStep.mockResolvedValue(accepted)
    if (accepted) {
      await expect(publish()).rejects.toMatchObject({ status: 502 })
    } else {
      await expect(publish()).rejects.toThrow(PublicationClaimLostError)
    }
    expect(store.settleExhaustedPublicationStep).not.toHaveBeenCalled()
    expect(github.writes()).toStrictEqual([])
  }
)

test('a lost claim after step acquisition prevents even the remote lookup', async () => {
  const { github, store, claim, publish } = publication(false)
  const lost = new PublicationClaimLostError('run-1')
  claim.mockRejectedValue(lost)
  await expect(publish()).rejects.toBe(lost)
  expect(store.requirePublicationStepClaim).toHaveBeenCalledExactlyOnceWith(
    'run-1',
    'claim',
    summary
  )
  expect(github.requests).toStrictEqual([])
  expect(store.failPublicationStep).not.toHaveBeenCalled()
})

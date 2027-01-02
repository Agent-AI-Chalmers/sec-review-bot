import { expect, test, vi } from 'vitest'

import { PublicationClaimLostError } from '../../../src/review-runs/publication-claim.ts'
import { classifyPublicationFailure } from '../../../src/review-runs/publication-failure.ts'
import {
  buildRepositoryDeliveryBranchName,
  type createRepositoryDeliveryDraftPr
} from '../../../src/reviews/repositories/delivery-draft-pr.ts'
import {
  ensureSummaryIssueNumber,
  publishDeliveryDraftPrs
} from '../../../src/reviews/repositories/publish.ts'
import { REPOSITORY_SECURITY_SUMMARY_ISSUE_TITLE } from '../../../src/reviews/repositories/renderer.ts'
import type { RepositoryDelivery } from '../../../src/reviews/repositories/result.ts'
import { parseReviewRecord } from '../../../src/reviews/review-record.ts'
import { contractFixture } from '../../contract-fixtures.ts'
import { fakeGitHub, githubJson, unusedGitHub } from '../../github-client.ts'
import { publicationStep, publicationStepStore } from '../publication-step-store.ts'

const repo = {
  owner_login: 'octo',
  repo_name: 'example',
  repo_full_name: 'octo/example',
  default_branch: 'main'
}
const keyA = 'repository:delivery:a'
const keyB = 'repository:delivery:b'

function delivery(delivery_id: string, case_ids: string[]): RepositoryDelivery {
  return {
    delivery_id,
    case_count: case_ids.length,
    case_ids,
    file_changes: [
      {
        path: `src/${delivery_id}.ts`,
        status: 'upsert',
        content: 'export const fixed = true\n',
        content_encoding: 'utf-8'
      }
    ]
  }
}

function publication() {
  const store = publicationStepStore([publicationStep(keyA), publicationStep(keyB)])
  const create = vi.fn<typeof createRepositoryDeliveryDraftPr>(async ({ delivery }) => {
    const number = delivery.delivery_id === 'a' ? 11 : 12
    return {
      title: `Fix ${delivery.delivery_id}`,
      number,
      html_url: `https://example.test/pull/${number}`,
      branch_name: buildRepositoryDeliveryBranchName('run-1', delivery),
      body: 'Delivery body',
      reused: false
    }
  })
  return {
    octokit: unusedGitHub().octokit,
    repo,
    run_id: 'run-1',
    workspace_ref: 'workspace-sha',
    scan_target: {
      target_branch: 'release',
      scan_mode: 'full',
      base_sha: null,
      head_sha: 'head-sha'
    },
    deliveries: [delivery('a', ['first', 'second']), delivery('b', ['third'])],
    case_results: [],
    event_type: 'manual',
    store,
    claim_token: 'claim-1',
    assert_publication_claim: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    create_delivery_draft_pr: create
  } satisfies Parameters<typeof publishDeliveryDraftPrs>[0]
}

test.each(['77', null])('reuses a draft with id %s on delivery retry', async (id) => {
  const args = publication()
  const { store, create_delivery_draft_pr: create } = args
  store.listPublicationSteps.mockResolvedValue([
    publicationStep(keyB, { status: 'failed', attempt_count: 1 }),
    publicationStep(keyA, {
      status: 'succeeded',
      remote_object_id: id,
      remote_object_url: 'https://example.test/pull/77'
    })
  ])
  const published = await publishDeliveryDraftPrs(args)

  expect(store.requirePublicationStepClaim).toHaveBeenCalledExactlyOnceWith(
    'run-1',
    'claim-1',
    keyB
  )
  expect(create).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      delivery: args.deliveries[1],
      input: { workspace_ref: 'workspace-sha', scan_target: { target_branch: 'release' } },
      assert_publication_claim: args.assert_publication_claim
    })
  )
  expect(store.completePublicationStep).toHaveBeenCalledExactlyOnceWith('run-1', 'claim-1', keyB, {
    id: 12,
    url: 'https://example.test/pull/12'
  })
  expect(published.map(({ delivery_id, html_url }) => [delivery_id, html_url])).toStrictEqual([
    ['a', 'https://example.test/pull/77'],
    ['b', 'https://example.test/pull/12']
  ])
})

test('each published entry carries its own files and the highest score of its cases', async () => {
  const args = publication()
  const first = parseReviewRecord(contractFixture('review-record.json'))
  const unscored = parseReviewRecord(contractFixture('review-record-deleted-file.json'))
  expect.assert(first.cvss)
  const higher = { ...first, cvss: { ...first.cvss, base_score: 8, severity: 'high' as const } }
  const published = await publishDeliveryDraftPrs({
    ...args,
    case_results: [
      { case_id: 'first', review_record: first, deliverable: true, reason: null },
      { case_id: 'third', review_record: unscored, deliverable: true, reason: null },
      { case_id: 'second', review_record: higher, deliverable: true, reason: null }
    ]
  })
  expect(published).toStrictEqual([
    {
      delivery_id: 'a',
      title: 'Fix a',
      case_count: 2,
      cvss_outcome: 'scored',
      cvss_base_score: 8,
      cvss_severity: 'high',
      html_url: 'https://example.test/pull/11',
      file_changes: args.deliveries[0]?.file_changes
    },
    {
      delivery_id: 'b',
      title: 'Fix b',
      case_count: 1,
      cvss_outcome: 'not-scored',
      cvss_base_score: null,
      cvss_severity: null,
      html_url: 'https://example.test/pull/12',
      file_changes: args.deliveries[1]?.file_changes
    }
  ])
})

test('delivery scoring distinguishes an advisory failure from an explicit skip', async () => {
  const record = parseReviewRecord(contractFixture('review-record-deleted-file.json'))
  expect.assert(record.cvss)
  const skipped = { ...record, cvss: { ...record.cvss, outcome: 'skipped' as const } }
  const published = await publishDeliveryDraftPrs({
    ...publication(),
    case_results: [
      { case_id: 'first', review_record: record, deliverable: true, reason: null },
      { case_id: 'second', review_record: skipped, deliverable: true, reason: null },
      {
        case_id: 'third',
        review_record: { ...record, cvss: null },
        deliverable: true,
        reason: null
      }
    ]
  })
  expect(published).toMatchObject([
    { delivery_id: 'a', cvss_outcome: 'skipped', cvss_base_score: null, cvss_severity: null },
    { delivery_id: 'b', cvss_outcome: null, cvss_base_score: null, cvss_severity: null }
  ])
})

test('a blank workspace ref stops delivery before a branch can be claimed', async () => {
  const args = publication()
  await expect(publishDeliveryDraftPrs({ ...args, workspace_ref: '  ' })).rejects.toThrow(
    /workspace_ref/
  )
  expect(args.store.requirePublicationStepClaim).not.toHaveBeenCalled()
  expect(args.create_delivery_draft_pr).not.toHaveBeenCalled()
})

test('a refused delivery claim cannot be turned into a failed GitHub write', async () => {
  const args = publication()
  const denied = Object.assign(new Error('Step not claimable'), {
    status: 409,
    code: 'PUBLICATION_STEP_NOT_CLAIMABLE'
  })
  args.store.requirePublicationStepClaim.mockRejectedValueOnce(denied)
  await expect(publishDeliveryDraftPrs(args)).rejects.toBe(denied)
  expect(args.store.failPublicationStep).not.toHaveBeenCalled()
  expect(args.create_delivery_draft_pr).not.toHaveBeenCalled()
})

test('a rejected patch cannot be skipped until its failure is recorded', async () => {
  const args = publication()
  const rejected = Object.assign(new Error('Validation failed'), { status: 422 })
  args.create_delivery_draft_pr.mockRejectedValueOnce(rejected)
  args.store.failPublicationStep.mockResolvedValueOnce(false)
  await expect(publishDeliveryDraftPrs(args)).rejects.toThrow(PublicationClaimLostError)
  expect(args.store.failPublicationStep).toHaveBeenCalledOnce()
  expect(args.store.requirePublicationStepClaim).toHaveBeenCalledExactlyOnceWith(
    'run-1',
    'claim-1',
    keyA
  )
  expect(args.create_delivery_draft_pr).toHaveBeenCalledOnce()
})

test('a rejected patch ends only that delivery and a retry skips the terminal failure', async () => {
  const args = publication()
  const { store, create_delivery_draft_pr: create } = args
  create.mockRejectedValueOnce(
    Object.assign(new Error('Validation failed'), { response: { status: 422, headers: {} } })
  )
  const published = await publishDeliveryDraftPrs(args)
  expect(create.mock.calls.map(([{ delivery }]) => delivery.delivery_id)).toStrictEqual(['a', 'b'])
  expect(store.failPublicationStep).toHaveBeenCalledExactlyOnceWith(
    'run-1',
    'claim-1',
    keyA,
    { code: 'GITHUB_VALIDATION_REJECTED', message: 'Validation failed' },
    { retry: false }
  )
  expect(published.map((item) => item.delivery_id)).toStrictEqual(['b'])

  store.listPublicationSteps.mockResolvedValue([
    publicationStep(keyA, {
      status: 'terminal_failed',
      failure_code: 'GITHUB_VALIDATION_REJECTED'
    }),
    publicationStep(keyB)
  ])
  store.requirePublicationStepClaim.mockClear()
  expect(await publishDeliveryDraftPrs(args)).toStrictEqual(published)
  expect(store.requirePublicationStepClaim).toHaveBeenCalledExactlyOnceWith(
    'run-1',
    'claim-1',
    keyB
  )
})

test.each([
  { status: 401, limited: false },
  { status: 403, limited: false },
  { status: 403, limited: true }
])('delivery preserves GitHub $status (rate limited=$limited)', async ({ status, limited }) => {
  const args = publication()
  const error = Object.assign(new Error('Request refused'), {
    response: { status, headers: limited ? { 'retry-after': '60' } : {} }
  })
  args.create_delivery_draft_pr.mockRejectedValueOnce(error)
  await expect(publishDeliveryDraftPrs(args)).rejects.toBe(error)
  expect(classifyPublicationFailure(error)).toMatchObject({
    retry: limited,
    reason: limited ? 'github-rate-limited' : 'github-auth-rejected'
  })
  expect(args.create_delivery_draft_pr).toHaveBeenCalledTimes(1)
  expect(args.store.failPublicationStep).toHaveBeenCalledExactlyOnceWith(
    'run-1',
    'claim-1',
    keyA,
    { code: limited ? null : 'GITHUB_AUTH_REJECTED', message: 'Request refused' },
    { retry: limited }
  )
})

test.each(['before creation', 'during completion'])(
  'losing ownership %s stops the batch without recording a failure',
  async (when) => {
    const args = publication()
    const before = when === 'before creation'
    if (before) {
      args.assert_publication_claim.mockRejectedValueOnce(new PublicationClaimLostError('run-1'))
    } else {
      args.store.completePublicationStep.mockResolvedValueOnce(false)
    }
    await expect(publishDeliveryDraftPrs(args)).rejects.toThrow(PublicationClaimLostError)
    expect(args.create_delivery_draft_pr).toHaveBeenCalledTimes(before ? 0 : 1)
    expect(args.store.requirePublicationStepClaim).toHaveBeenCalledExactlyOnceWith(
      'run-1',
      'claim-1',
      keyA
    )
    expect(args.store.failPublicationStep).not.toHaveBeenCalled()
  }
)

test('recovery finds the summary issue created before the response was lost', async () => {
  const issues: unknown[] = []
  const claim = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  const { octokit } = fakeGitHub(({ method, url, body }) => {
    expect(new URL(url).pathname).toBe('/repos/octo/example/issues')
    if (method === 'GET') {
      return githubJson(issues)
    }
    expect(method).toBe('POST')
    expect(claim).toHaveBeenCalledTimes(1)
    expect(body).toMatchObject({ title: REPOSITORY_SECURITY_SUMMARY_ISSUE_TITLE })
    issues.push({ number: 17, title: REPOSITORY_SECURITY_SUMMARY_ISSUE_TITLE })
    throw new Error('response lost after issue creation')
  })
  await expect(ensureSummaryIssueNumber(octokit, repo, claim)).rejects.toThrow(/response lost/)
  expect(await ensureSummaryIssueNumber(octokit, repo, claim)).toBe(17)
  expect(issues).toHaveLength(1)
})

function exhausted() {
  return Object.assign(new Error('no attempts left'), {
    status: 409,
    code: 'PUBLICATION_STEP_RETRY_EXHAUSTED'
  })
}

function reconciliation() {
  const args = publication()
  const { store } = args
  store.listPublicationSteps.mockResolvedValue([
    publicationStep(keyB),
    publicationStep(keyA, { status: 'uncertain', attempt_count: 3, unresolved_recovery_count: 2 })
  ])
  const refusal = exhausted()
  store.requirePublicationStepClaim.mockRejectedValueOnce(refusal)
  const lookup = vi.fn<() => Response>()
  const { octokit, requests } = fakeGitHub(({ method, url }) => {
    if (method !== 'GET' || new URL(url).pathname !== '/repos/octo/example/pulls') {
      throw new Error(`Unexpected ${method} ${url}`)
    }
    return lookup()
  })
  return { args: { ...args, octokit }, store, lookup, requests, refusal }
}

test('an exhausted delivery recovers the PR for this run and delivery without recreating it', async () => {
  const { args, store, lookup, requests } = reconciliation()
  lookup.mockReturnValueOnce(githubJson([{ number: 77, html_url: 'https://example.test/pull/77' }]))
  const published = await publishDeliveryDraftPrs(args)
  expect(requests).toHaveLength(1)
  const params = new URL(requests[0]!.url).searchParams
  expect(params.get('state')).toBe('open')
  expect(params.get('head')).toBe(
    `octo:${buildRepositoryDeliveryBranchName('run-1', args.deliveries[0]!)}`
  )
  expect(store.settleExhaustedPublicationStep).toHaveBeenCalledExactlyOnceWith(
    'run-1',
    'claim-1',
    keyA,
    { remote: { id: 77, url: 'https://example.test/pull/77' } }
  )
  expect(
    args.create_delivery_draft_pr.mock.calls.map(([{ delivery }]) => delivery.delivery_id)
  ).toStrictEqual(['b'])
  expect(published.map((item) => item.html_url)).toStrictEqual([
    'https://example.test/pull/77',
    'https://example.test/pull/12'
  ])
})

test.each([
  { status: 401, retry: false, proceed: false },
  { status: 403, retry: false, proceed: false },
  { status: 404, retry: false, proceed: true },
  { status: 502, retry: true, proceed: true }
])(
  'GitHub $status during lookup is recorded once (retry=$retry, next delivery=$proceed)',
  async ({ status, retry, proceed }) => {
    const { args, store, lookup } = reconciliation()
    using log = vi.spyOn(console, 'error').mockImplementation(() => {})
    lookup.mockReturnValueOnce(githubJson({ message: 'Lookup failed' }, status))
    const result = publishDeliveryDraftPrs(args)
    if (status === 404) {
      expect((await result).map((item) => item.delivery_id)).toStrictEqual(['b'])
    } else {
      await expect(result).rejects.toSatisfy((error: unknown) => {
        expect(error).toMatchObject({ status })
        expect(classifyPublicationFailure(error)).toMatchObject({
          retry,
          scope: 'publication',
          code: retry ? null : 'GITHUB_AUTH_REJECTED'
        })
        return true
      })
    }
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(/delivery_draft_pr_failed.*delivery_id=a/)
    )
    expect(store.settleExhaustedPublicationStep).not.toHaveBeenCalled()
    expect(store.failPublicationStep).toHaveBeenCalledExactlyOnceWith(
      'run-1',
      'claim-1',
      keyA,
      expect.anything(),
      { retry, expectedUnresolvedRecoveryCount: 2 }
    )
    expect(store.completePublicationStep.mock.calls.map(([, , key]) => key)).toStrictEqual(
      proceed ? [keyB] : []
    )
    if (proceed) {
      expect(store.failPublicationStep).toHaveBeenCalledBefore(store.completePublicationStep)
    }
  }
)

test('two deferred lookups propagate the first error after recording both failures', async () => {
  const { args, store, lookup } = reconciliation()
  store.requirePublicationStepClaim.mockRejectedValueOnce(exhausted())
  lookup
    .mockReturnValueOnce(githubJson({ message: 'First' }, 502))
    .mockReturnValueOnce(githubJson({ message: 'Second' }, 503))
  await expect(publishDeliveryDraftPrs(args)).rejects.toMatchObject({ status: 502 })
  expect(store.failPublicationStep.mock.calls.map(([, , key]) => key)).toStrictEqual([keyA, keyB])
})

test('a refused lookup failure report stops delivery under the lost claim', async () => {
  const { args, store, lookup } = reconciliation()
  lookup.mockReturnValueOnce(githubJson({ message: 'Unavailable' }, 502))
  store.failPublicationStep.mockResolvedValue(false)
  await expect(publishDeliveryDraftPrs(args)).rejects.toThrow(PublicationClaimLostError)
  expect(store.failPublicationStep).toHaveBeenCalledOnce()
  expect(args.create_delivery_draft_pr).not.toHaveBeenCalled()
})

test.each([true, false])(
  'an uncertain report retains the recovery count across retries (accepted=%s)',
  async (accepted) => {
    const { args, store, lookup } = reconciliation()
    lookup.mockReturnValueOnce(githubJson({ message: 'Unavailable' }, 502))
    store.failPublicationStep
      .mockRejectedValueOnce(new Error('lost response'))
      .mockRejectedValueOnce(new Error('lost retry'))
      .mockResolvedValueOnce(accepted)
    if (accepted) {
      await expect(publishDeliveryDraftPrs(args)).rejects.toMatchObject({ status: 502 })
    } else {
      await expect(publishDeliveryDraftPrs(args)).rejects.toThrow(PublicationClaimLostError)
    }
    const reports = store.failPublicationStep.mock.calls
    expect(reports).toHaveLength(3)
    for (const report of reports) {
      expect(report).toStrictEqual([
        'run-1',
        'claim-1',
        keyA,
        expect.anything(),
        { retry: true, expectedUnresolvedRecoveryCount: 2 }
      ])
    }
    expect(args.create_delivery_draft_pr).not.toHaveBeenCalled()
  }
)

test.each([true, false])(
  'a refused settlement stops the batch and preserves the claim error (PR exists=%s)',
  async (found) => {
    const { args, store, lookup, refusal } = reconciliation()
    lookup.mockReturnValueOnce(
      githubJson(found ? [{ number: 77, html_url: 'https://example.test/pull/77' }] : [])
    )
    store.settleExhaustedPublicationStep.mockResolvedValue(false)

    await expect(publishDeliveryDraftPrs(args)).rejects.toBe(refusal)
    expect(store.requirePublicationStepClaim).toHaveBeenCalledExactlyOnceWith(
      'run-1',
      'claim-1',
      keyA
    )
    expect(store.failPublicationStep).not.toHaveBeenCalled()
    expect(args.create_delivery_draft_pr).not.toHaveBeenCalled()
  }
)

test('a recorded absence already ends the step and permits later deliveries', async () => {
  const { args, store, lookup } = reconciliation()
  lookup.mockReturnValueOnce(githubJson([]))
  const published = await publishDeliveryDraftPrs(args)
  expect(store.settleExhaustedPublicationStep).toHaveBeenCalledExactlyOnceWith(
    'run-1',
    'claim-1',
    keyA,
    null
  )
  expect(store.failPublicationStep).not.toHaveBeenCalled()
  expect(published.map((entry) => entry.delivery_id)).toStrictEqual(['b'])
})

import { expect, test, vi } from 'vitest'

import { PublicationClaimLostError } from '../../../src/review-runs/publication-claim.ts'
import {
  buildDraftBranchName,
  createDraftPullRequestFromIssueReviewRecord
} from '../../../src/reviews/issues/draft-pr.ts'
import { buildSuggestedDraftPrPlanFromReviewRecord } from '../../../src/reviews/issues/renderer.ts'
import type { ReviewRecord } from '../../../src/reviews/review-record.ts'
import { githubJson, unusedGitHub } from '../../github-client.ts'
import { draftGitHub } from '../draft-github.ts'

const issue = {
  issue_number: 42,
  issue_title: 'Fix the calculation',
  owner_login: 'octo',
  repo_name: 'example'
}
function draft() {
  const review_record: ReviewRecord = {
    analysis: { verdict: null, overview: null, narratives: [] },
    mitigation: {
      overview: null,
      patch_diff: null,
      file_changes: [
        {
          path: 'workspace/src/app.txt',
          status: 'upsert',
          content: 'fixed\n',
          content_encoding: 'utf-8',
          mode: '100755'
        },
        {
          path: '/workspace/src/link',
          status: 'upsert',
          content: 'dGFyZ2V0Lf8=',
          content_encoding: 'base64',
          mode: '120000'
        },
        { path: 'src/plain.txt', status: 'upsert', content: '', content_encoding: 'utf-8' },
        { path: 'src/remove.txt', status: 'deleted' }
      ]
    },
    verification: {
      overview: null,
      target_claim: null,
      validation_level: null,
      coverage: 'full',
      regression: 'not-run',
      next_step: 'none',
      findings: [],
      evidence: [],
      residual_risks: []
    },
    cvss: null
  }
  return {
    issue,
    review_record,
    run_id: 'run-12345678',
    workspace_ref: 'base-sha',
    assert_publication_claim: vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  }
}

test('two runs of the same issue with identical ID suffixes use distinct branches', () => {
  const first = buildDraftBranchName(issue, 'aaaaaaaa-1111-4111-8111-00000000c0de')
  expect(first).not.toBe(buildDraftBranchName(issue, 'bbbbbbbb-2222-4222-8222-00000000c0de'))
  expect(first).not.toBe(buildDraftBranchName(issue, undefined))
})

test('publishes the recorded files on the reviewed commit against the API default branch', async () => {
  const { octokit, writes } = draftGitHub()
  const result = await createDraftPullRequestFromIssueReviewRecord({ ...draft(), octokit })
  expect.assert(result)
  expect(result).toMatchObject({
    branch_name: 'sec-review-bot/issue-42-run-12345678',
    number: 1,
    html_url: 'https://example.test/pull/1'
  })
  expect(writes().map(({ body }) => body)).toStrictEqual([
    { content: 'fixed\n', encoding: 'utf-8' },
    { content: 'dGFyZ2V0Lf8=', encoding: 'base64' },
    { content: '', encoding: 'utf-8' },
    {
      base_tree: 'base-tree',
      tree: [
        { path: 'workspace/src/app.txt', mode: '100755', type: 'blob', sha: 'blob-1' },
        { path: 'src/link', mode: '120000', type: 'blob', sha: 'blob-2' },
        { path: 'src/plain.txt', mode: '100644', type: 'blob', sha: 'blob-3' },
        { path: 'src/remove.txt', mode: '100644', type: 'blob', sha: null }
      ]
    },
    { message: 'Mitigate issue #42', tree: 'new-tree', parents: ['base-sha'] },
    { ref: `refs/heads/${result.branch_name}`, sha: 'new-commit' },
    { head: result.branch_name, base: 'trunk', draft: true, title: result.title, body: result.body }
  ])
  expect(result.body).toContain('- Analysis: `unknown`')
  expect(result.body).toContain('- Verification: `full coverage; not recorded; checks not run`')
  expect(result.body).toContain('Verifier assessed coverage=')
})

test('a branch conflict identifies the issue run when the existing branch has different contents', async () => {
  const { octokit, existingBranch, create } = draftGitHub()
  existingBranch('other-tree', 'base-sha')
  const args = draft()
  await expect(createDraftPullRequestFromIssueReviewRecord({ ...args, octokit })).rejects.toThrow(
    args.run_id
  )
  expect(create).not.toHaveBeenCalled()
})

test('the run branch reuses the existing issue PR without uploading its blobs', async () => {
  const { octokit, list, writes } = draftGitHub()
  const existing = {
    title: 'Already open',
    body: 'Existing body',
    html_url: 'https://example.test/pull/9',
    number: 9
  }
  list.mockReturnValueOnce(githubJson([existing]))
  expect(await createDraftPullRequestFromIssueReviewRecord({ ...draft(), octokit })).toStrictEqual({
    ...existing,
    branch_name: 'sec-review-bot/issue-42-run-12345678'
  })
  expect(writes()).toStrictEqual([])
})

test('loss of ownership after uploading one blob prevents a second upload', async () => {
  const { octokit, writes } = draftGitHub()
  const args = draft()
  const lost = new PublicationClaimLostError(args.run_id)
  args.assert_publication_claim.mockResolvedValueOnce(undefined).mockRejectedValue(lost)
  await expect(createDraftPullRequestFromIssueReviewRecord({ ...args, octokit })).rejects.toBe(lost)
  expect(writes().map(({ body }) => body)).toStrictEqual([
    { content: 'fixed\n', encoding: 'utf-8' }
  ])
})

test.each([
  [
    {
      path: 'src/app.txt',
      status: 'upsert',
      content: 'fixed',
      content_encoding: 'utf-8',
      mode: '100600'
    },
    /unsupported file mode/
  ],
  [
    { path: 'src/remove.txt', status: 'deleted', mode: '100755' },
    /deleted but also included a mode/
  ],
  [{ path: 'workspace/../x', status: 'deleted' }, /Unsafe repository file path/],
  [{ path: '.github/workflows/pwn.yml', status: 'deleted' }, /Sensitive repository file path/]
] as const)('rejects a malformed change %j before accessing GitHub', async (change, message) => {
  const { octokit, requests } = unusedGitHub()
  const args = draft()
  // Exercise runtime validation with a malformed record from storage.
  Object.assign(args.review_record.mitigation, { file_changes: [change] })
  await expect(createDraftPullRequestFromIssueReviewRecord({ ...args, octokit })).rejects.toThrow(
    message
  )
  expect(requests).toStrictEqual([])
})

const blockedVerificationCases: Array<{
  name: string
  verification: Partial<ReviewRecord['verification']>
}> = [
  {
    name: 'withdraw unrelated changes on a safe baseline',
    verification: {
      next_step: 'retry-ai',
      findings: ['Revert the unrelated package.json deletion.']
    }
  },
  { name: 'manual review', verification: { next_step: 'manual-review' } },
  ...(['partial', 'local-only', 'misaligned', 'unresolved', null] as const).map((coverage) => ({
    name: `coverage ${coverage}`,
    verification: { coverage }
  })),
  ...(['failed', 'unresolved', null] as const).map((regression) => ({
    name: `regression ${regression}`,
    verification: { regression }
  })),
  { name: 'missing next step', verification: { next_step: null } },
  {
    name: 'single-agent self-check',
    verification: { coverage: null, next_step: 'manual-review' }
  }
]
test.each(blockedVerificationCases)(
  'both plan and publisher reject $name',
  async ({ verification }) => {
    const args = draft()
    Object.assign(args.review_record.verification, verification)
    const { octokit, requests } = unusedGitHub()
    expect((await buildSuggestedDraftPrPlanFromReviewRecord(args)).patch_ready).toBe(false)
    expect(await createDraftPullRequestFromIssueReviewRecord({ ...args, octokit })).toBeNull()
    expect(requests).toStrictEqual([])
  }
)

test.each(['passed', 'not-run', 'not-applicable'] as const)(
  'full coverage and %s allow promotion only with changes',
  async (regression) => {
    const args = draft()
    args.review_record.verification.regression = regression
    expect((await buildSuggestedDraftPrPlanFromReviewRecord(args)).patch_ready).toBe(true)
    const { octokit, create } = draftGitHub()
    await createDraftPullRequestFromIssueReviewRecord({ ...args, octokit })
    expect(create).toHaveBeenCalledOnce()

    args.review_record.mitigation.file_changes = []
    expect((await buildSuggestedDraftPrPlanFromReviewRecord(args)).patch_ready).toBe(false)
    const unused = unusedGitHub()
    expect(
      await createDraftPullRequestFromIssueReviewRecord({ ...args, octokit: unused.octokit })
    ).toBeNull()
    expect(unused.requests).toStrictEqual([])
  }
)

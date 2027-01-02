import { expect, test, vi } from 'vitest'

import { PublicationClaimLostError } from '../../../src/review-runs/publication-claim.ts'
import {
  buildRepositoryDeliveryBranchName,
  createRepositoryDeliveryDraftPr
} from '../../../src/reviews/repositories/delivery-draft-pr.ts'
import type { RepositoryDelivery } from '../../../src/reviews/repositories/result.ts'
import { githubJson } from '../../github-client.ts'
import { draftGitHub } from '../draft-github.ts'

function draft() {
  const delivery: RepositoryDelivery = {
    delivery_id: 'case/shared',
    case_ids: ['case-1'],
    case_count: 1,
    file_changes: [
      {
        path: 'src/app.txt',
        status: 'upsert',
        content: 'fixed\n',
        content_encoding: 'utf-8',
        mode: '100755'
      },
      {
        path: 'src/link',
        status: 'upsert',
        content: 'dGFyZ2V0Lf8=',
        content_encoding: 'base64',
        mode: '120000'
      },
      { path: 'src/plain.txt', status: 'upsert', content: '', content_encoding: 'utf-8' },
      { path: 'src/remove.txt', status: 'deleted' }
    ]
  }
  return {
    repo: { owner_login: 'octo', repo_name: 'example', default_branch: 'main' },
    run_id: 'run/one',
    input: { workspace_ref: 'base-sha' },
    delivery,
    assert_publication_claim: vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
  }
}

test('delivery branches distinguish run and delivery IDs even when the readable parts collide', () => {
  const { run_id, delivery } = draft()
  const branch = buildRepositoryDeliveryBranchName(run_id, delivery)
  expect(branch).toMatch(
    /^sec-review-bot\/repo-scan\/run-one-[a-f0-9]{12}\/case-shared-[a-f0-9]{12}$/
  )
  expect(branch).not.toBe(buildRepositoryDeliveryBranchName('run/two', delivery))
  expect(branch).not.toBe(buildRepositoryDeliveryBranchName('run-one', delivery))
  const names = ['case/shared', 'case-shared', 'case.shared'].map((delivery_id) =>
    buildRepositoryDeliveryBranchName(run_id, { ...delivery, delivery_id })
  )
  expect(new Set(names).size).toBe(names.length)
})

test('publishes blobs, symlink bytes and a deletion on the validated commit', async () => {
  const { octokit, writes } = draftGitHub()
  const args = draft()
  const result = await createRepositoryDeliveryDraftPr({ ...args, octokit })
  expect(result).toMatchObject({
    branch_name: buildRepositoryDeliveryBranchName(args.run_id, args.delivery),
    reused: false,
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
        { path: 'src/app.txt', mode: '100755', type: 'blob', sha: 'blob-1' },
        { path: 'src/link', mode: '120000', type: 'blob', sha: 'blob-2' },
        { path: 'src/plain.txt', mode: '100644', type: 'blob', sha: 'blob-3' },
        { path: 'src/remove.txt', mode: '100644', type: 'blob', sha: null }
      ]
    },
    {
      message: 'sec: Fix security issue in src/app.txt (case-1)',
      tree: 'new-tree',
      parents: ['base-sha']
    },
    { ref: `refs/heads/${result.branch_name}`, sha: 'new-commit' },
    { head: result.branch_name, base: 'main', draft: true, title: result.title, body: result.body }
  ])
})

test.each(['release/q2', 'refs/heads/release/q2'])(
  'opens the draft against scan target %s',
  async (target_branch) => {
    const { octokit, writes } = draftGitHub()
    const args = draft()
    await createRepositoryDeliveryDraftPr({
      ...args,
      octokit,
      input: { ...args.input, scan_target: { target_branch } }
    })
    expect(writes().at(-1)?.body).toMatchObject({ base: 'release/q2', draft: true })
  }
)

test('a branch conflict identifies the delivery when the existing branch has the wrong parent', async () => {
  const { octokit, existingBranch, create } = draftGitHub()
  existingBranch('new-tree', 'other-sha')
  const args = draft()
  await expect(createRepositoryDeliveryDraftPr({ ...args, octokit })).rejects.toThrow(
    args.delivery.delivery_id
  )
  expect(create).not.toHaveBeenCalled()
})

test('a retry reuses the PR accepted before the response was lost', async () => {
  const { octokit, create, list, writes } = draftGitHub()
  const args = { ...draft(), octokit }
  const existing = {
    number: 42,
    title: 'Accepted',
    body: null,
    html_url: 'https://example.test/pull/42'
  }
  create.mockImplementationOnce(() => {
    list.mockReturnValueOnce(githubJson([existing]))
    throw new Error('response lost')
  })
  await expect(createRepositoryDeliveryDraftPr(args)).rejects.toThrow(/response lost/)
  const previous = writes()
  const reused = await createRepositoryDeliveryDraftPr(args)
  expect(reused).toMatchObject({ reused: true, number: 42, title: 'Accepted' })
  expect(reused.body).toBeTruthy()
  expect(writes()).toStrictEqual(previous)
})

test('claim loss between blobs prevents the next GitHub write', async () => {
  const { octokit, writes } = draftGitHub()
  const args = draft()
  const lost = new PublicationClaimLostError(args.run_id)
  args.assert_publication_claim.mockResolvedValueOnce(undefined).mockRejectedValue(lost)
  await expect(createRepositoryDeliveryDraftPr({ ...args, octokit })).rejects.toBe(lost)
  expect(writes().map(({ body }) => body)).toStrictEqual([
    { content: 'fixed\n', encoding: 'utf-8' }
  ])
})

test('validates all delivery paths before looking up a reusable PR or uploading any files', async () => {
  const { octokit, requests } = draftGitHub()
  const args = draft()
  args.delivery.file_changes.push({ path: '.github/workflows/pwn.yml', status: 'deleted' })
  await expect(createRepositoryDeliveryDraftPr({ ...args, octokit })).rejects.toThrow(
    /Sensitive repository file path/
  )
  expect(requests).toStrictEqual([])
})

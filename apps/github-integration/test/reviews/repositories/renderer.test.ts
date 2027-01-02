import { expect, test } from 'vitest'

import {
  buildDeliveryDraftPrBody,
  buildRepoReviewSummaryBody,
  buildRepositorySummaryWorkflowView,
  renderRepositorySecuritySummaryComment
} from '../../../src/reviews/repositories/renderer.ts'
import {
  parseRepositoryWorkflowResult,
  type RepositoryCaseResult,
  type RepositoryWorkflowResult
} from '../../../src/reviews/repositories/result.ts'
import { parseReviewRecord } from '../../../src/reviews/review-record.ts'
import { contractFixture } from '../../contract-fixtures.ts'

const repo = { repo_full_name: 'octo/example' }
type Summary = Parameters<typeof renderRepositorySecuritySummaryComment>[0]
type Published = Summary['published_delivery_entries'][number]

function result(name = 'repository-review-result.json') {
  return parseRepositoryWorkflowResult(contractFixture(name))
}

function reviewed() {
  const [item] = result().case_results
  expect.assert(item)
  return item
}

function summary(
  workflow: RepositoryWorkflowResult,
  options: Partial<Omit<Summary, 'workflow_result'>> = {}
) {
  return renderRepositorySecuritySummaryComment({
    workflow_result: buildRepositorySummaryWorkflowView(workflow, { run_id: 'scan-3' }),
    event_type: 'manual',
    target_branch: 'release',
    published_delivery_entries: [],
    ...options
  })
}

function sections(markdown: string) {
  const titles = Array.from(markdown.matchAll(/^<summary>(.*)<\/summary>$/gm), (match) => match[1])
  expect(markdown.match(/^<details>$/gm) ?? []).toHaveLength(titles.length)
  expect(markdown.match(/^<\/details>$/gm) ?? []).toHaveLength(titles.length)
  return titles
}

test('the long-lived issue identifies the repository, independently of each run', () => {
  const body = buildRepoReviewSummaryBody({ repo })
  expect(body.split('\n')[0]).toBe('# Repository Security Review Summary')
  expect(body).toContain('`octo/example`')
  expect(buildRepoReviewSummaryBody({ repo: {} })).toContain('`unknown/unknown`')
})

test('one view preserves the triaged and reviewed counts, including cases without a score', () => {
  const workflow = result('repository-review-result-mixed-cases.json')
  const [ready, blocked] = workflow.case_results
  expect.assert(ready && blocked)
  const unscored = {
    ...reviewed(),
    case_id: 'no-score',
    review_record: parseReviewRecord(contractFixture('review-record-deleted-file.json'))
  }
  const undecided = {
    case_id: 'clear',
    deliverable: false,
    reason: null,
    review_record: parseReviewRecord(contractFixture('review-record-no-actionable.json'))
  }
  const cases = [ready, blocked, unscored, undecided]
  const view = buildRepositorySummaryWorkflowView({
    ...workflow,
    case_results: cases,
    case_count: cases.length
  })
  expect(view).toStrictEqual({
    run_id: 'unknown',
    case_count: 4,
    case_results: cases,
    scan_summary: workflow.scan_summary,
    deletion_review_skipped: false,
    cvss_summary: {
      scored_case_count: 2,
      not_scored_case_count: 1,
      unscored_case_count: 2,
      severity_counts: { critical: 0, high: 2, medium: 0, low: 0, none: 0, unknown: 0 }
    }
  })
  const body = renderRepositorySecuritySummaryComment({
    workflow_result: view,
    event_type: 'manual',
    target_branch: 'release',
    published_delivery_entries: []
  })
  expect(body).toContain('**Trigger:** `manual`\n**Branch:** `release`\n**Run ID:** `unknown`')
  expect(body).toContain('- Scan mode: `full`')
  expect(body).not.toMatch(/^- (Base|Head) sha:/m)
  expect(body).toContain('- Reviewed cases: `4`\n- Cases after triage: `1`')
  expect(body).toContain(
    '- Deleted files in window: `3`\n- Ready for delivery: `2`\n- Blocked confirmed cases: `1`'
  )
  expect(body).toContain('- CVSS scored cases: `2`\n- CVSS not-scored cases: `1`')
  expect(body).toContain(
    '- Case CVSS severities: `critical=0`, `high=2`, `medium=0`, `low=0`, `none=0`'
  )
  expect(body).not.toContain('### Published Delivery PRs')
  expect(sections(body).filter((title) => title?.startsWith('['))).toStrictEqual([
    '[high] case-blocked-1 — A production token was committed to repository history.'
  ])
})

test.each([
  [true, 250],
  [false, 4]
] as const)('skipped deletions are visible before folded scan details (%s)', (skipped, deleted) => {
  const workflow = result()
  workflow.deletion_review_skipped = skipped
  Object.assign(workflow.scan_summary, {
    scannable_file_count: 13,
    skipped_file_count: 1,
    deleted_file_count: deleted
  })
  const body = summary(workflow, {
    event_type: 'scheduled',
    scan_target: { scan_mode: 'window', base_sha: ' base ', head_sha: ' head ' }
  })
  const [intro, details] = body.split('<summary>Review summary details</summary>')
  expect(intro).toContain('**Trigger:** `scheduled`')
  expect(intro).toContain('**Run ID:** `scan-3`')
  if (skipped) {
    expect(intro).toContain('Deletion review skipped')
    expect(intro).toContain('`250` files')
  } else {
    expect(body).not.toContain('Deletion review skipped')
  }
  expect(details).toContain(
    '- Scan mode: `window`\n- Scannable files: `13`\n- Scanned files: `12`\n- Skipped files: `1`'
  )
  expect(details).toContain('- Discovery candidates: `2`')
  expect(details).toContain('- Suppressed candidates: `1`')
  expect(details).toContain('- Deleted files in window: `' + deleted + '`')
  expect(details).toContain('- Base sha: `base`\n- Head sha: `head`')
  expect(body).not.toContain('### Blocked Confirmed Cases')
})

test('blocked cases keep the review stages in order and include only a reference patch', () => {
  const workflow = result()
  const item = reviewed()
  item.deliverable = false
  const { analysis, mitigation, verification } = item.review_record
  analysis.verdict = 'confirmed-defect'
  const patch = [
    '--- a/README.md',
    '+++ b/README.md',
    '@@ -1,3 +1,3 @@',
    '-old',
    '+new',
    ' ```',
    ' last   ',
    ''
  ].join('\n')
  mitigation.patch_diff = patch
  verification.coverage = 'partial'
  verification.next_step = 'manual-review'
  const body = summary({ ...workflow, case_results: [item] })
  expect(body).toContain('### Blocked Confirmed Cases')
  expect(sections(body)).toStrictEqual([
    'Review summary details',
    '[medium] case-1 — ' + analysis.overview,
    'Analysis',
    'CVSS',
    'Mitigation',
    'Reference patch',
    'Verification'
  ])
  expect(body).toContain('- Analysis: `confirmed security defect`')
  expect(body).toContain('- Verification: `partial coverage; static review;')
  expect(body).toContain('- Base score: `5.8` (`medium`)')
  expect(body).toContain(item.review_record.cvss?.overview)
  expect(body).toContain('- Key metrics: `AV=N, AC=L, AT=N, PR=L, UI=N`')
  expect(body).toContain('<summary>Mitigation</summary>\n\n' + mitigation.overview)
  expect(body).toContain('````diff\n' + patch + '````')
  expect(body).toContain('<summary>Verification</summary>\n\n' + verification.overview)
})

test.each([
  [96, ''],
  [97, '!']
] as const)(
  'the blocked title has a 96-character overview and the reference patch has its own limit (%i)',
  (length, excess) => {
    const workflow = result()
    const item = reviewed()
    item.deliverable = false
    const { analysis, mitigation } = item.review_record
    analysis.overview = 'x'.repeat(length)
    const prefix = 'p'.repeat(12000)
    mitigation.patch_diff = prefix + excess
    const body = summary({ ...workflow, case_results: [item] })
    expect(sections(body)[1]).toBe(
      '[medium] case-1 — ' + (length === 96 ? analysis.overview : 'x'.repeat(93) + '...')
    )
    expect(body).toContain('<summary>Analysis</summary>\n\n' + analysis.overview)
    const patch = body.split('```diff\n')[1]?.split('\n```')[0]
    if (!excess) {
      expect(patch).toBe(prefix)
    } else {
      expect(patch?.startsWith(prefix + '\n\n')).toBe(true)
      expect(patch).toContain('reference patch truncated')
      expect(patch).not.toContain('!')
    }
  }
)

test.each(['Needs a manual decision.', null])(
  'a blocked risk without stage summaries reports its delivery reason (%s)',
  (reason) => {
    const item = reviewed()
    item.deliverable = false
    item.reason = reason
    const review = item.review_record
    review.cvss = null
    review.analysis = { verdict: 'plausible-risk', overview: null, narratives: [] }
    review.mitigation = { overview: null, file_changes: [], patch_diff: '  ' }
    review.verification.overview = null
    const body = summary({ ...result(), case_results: [item] })
    expect(sections(body)[1]).toBe('[unscored] case-1 — confirmed but not fully verified')
    expect(body).not.toContain('Reference patch')
    for (const section of ['Mitigation', 'Verification']) {
      expect(body).toContain(
        '<summary>' + section + '</summary>\n\n' + (reason ?? 'No verified fix was produced.')
      )
    }
  }
)

function published(
  id: string,
  score: number | null,
  severity: string | null,
  overrides: Partial<Published> = {}
): Published {
  return {
    delivery_id: id,
    title: id,
    case_count: 1,
    html_url: 'https://example.test/' + id,
    cvss_base_score: score,
    cvss_severity: severity,
    cvss_outcome: score == null ? null : 'scored',
    file_changes: [],
    ...overrides
  }
}

test('PRs group by risk and break ties by case count and title, keeping zero distinct from missing scores', () => {
  const body = summary(result(), {
    published_delivery_entries: [
      published('zero', 0, 'none'),
      published('skipped', null, null, { cvss_outcome: 'skipped' }),
      published('no-score', null, null, { cvss_outcome: 'not-scored' }),
      published('z', 7.2, 'high'),
      published('b', 7.2, 'HIGH', { case_count: 2 }),
      published('a', 7.2, 'high', { case_count: 2 }),
      published('missing', null, null),
      published('urgent', 9.5, 'critical'),
      published('top', 8, 'high')
    ]
  })
  expect(body).toContain('Delivery PRs published this run: `9`')
  expect(body).toContain('### Published Delivery PRs')
  expect(body).toContain("Grouped by each delivery PR's highest case CVSS severity")
  expect(body.split('\n').filter((line) => /^#### |\d+\. \[CVSS /.test(line))).toStrictEqual([
    '#### critical (1)',
    '1. [CVSS 9.5] urgent (cases=1): https://example.test/urgent',
    '#### high (4)',
    '1. [CVSS 8.0] top (cases=1): https://example.test/top',
    '2. [CVSS 7.2] a (cases=2): https://example.test/a',
    '3. [CVSS 7.2] b (cases=2): https://example.test/b',
    '4. [CVSS 7.2] z (cases=1): https://example.test/z',
    '#### none (1)',
    '1. [CVSS 0.0] zero (cases=1): https://example.test/zero',
    '#### not-scored (1)',
    '1. [CVSS not-scored] no-score (cases=1): https://example.test/no-score',
    '#### skipped (1)',
    '1. [CVSS skipped] skipped (cases=1): https://example.test/skipped',
    '#### unscored (1)',
    '1. [CVSS unscored] missing (cases=1): https://example.test/missing'
  ])
  expect(body).not.toContain('### Coordination Notes')
})

test('coordination notes include only shared paths with links in delivery ID order', () => {
  const alpha = { path: 'a.txt', status: 'deleted' } as const
  const zip = { path: 'z.txt', status: 'deleted' } as const
  const body = summary(result(), {
    published_delivery_entries: [
      published('third', 5, 'medium', { file_changes: [zip, alpha] }),
      published('second', null, null, {
        file_changes: [zip, { path: 'unique', status: 'deleted' }]
      }),
      published('first', null, null, { file_changes: [alpha] })
    ]
  })
  const notes = body.split('### Coordination Notes')[1]
  expect(
    notes
      ?.split('\n')
      .filter((line) => line.startsWith('- '))
      .map((line) => line.slice(0, line.lastIndexOf(')') + 1))
  ).toStrictEqual([
    '- Shared modified file `a.txt`: [`first`](https://example.test/first), [`third`](https://example.test/third)',
    '- Shared modified file `z.txt`: [`second`](https://example.test/second), [`third`](https://example.test/third)'
  ])
})

function draft(cases: RepositoryCaseResult[], ids: string[]) {
  return buildDeliveryDraftPrBody({
    repo,
    delivery: {
      delivery_id: 'group',
      case_ids: ids,
      case_count: ids.length,
      file_changes: [{ path: 'src/server.js', status: 'deleted' }]
    },
    case_results: cases
  })
}

test('draft case cards follow the delivery and omit unrelated cases and reference patches', () => {
  const first = reviewed()
  first.review_record.verification.findings = ['Check the retry queue.']
  const second = {
    ...reviewed(),
    case_id: 'case-2',
    review_record: parseReviewRecord(contractFixture('review-record-deleted-file.json'))
  }
  const excluded = { ...reviewed(), case_id: 'unrelated' }
  excluded.review_record.analysis.overview = 'Unrelated overview'
  const body = draft([first, excluded, second], ['case-2', 'case-1'])
  expect(body.split('\n').slice(0, 3)).toStrictEqual([
    '<!-- sec-review-bot-delivery-id: group -->',
    '<!-- sec-review-bot-case-count: 2 -->',
    '<!-- sec-review-bot-primary-case-id: case-2 -->'
  ])
  expect(body).toContain('`2` confirmed case(s) in `octo/example`')
  expect(body).toContain('## Modified Files\n\n- `src/server.js`')
  expect(body).toContain('## Case Details')
  const stages = ['Analysis', 'CVSS', 'Mitigation', 'Verification']
  expect(sections(body)).toStrictEqual([
    'View case case-2',
    ...stages,
    'View case case-1',
    ...stages
  ])
  const [unscored, scored] = body.split('<summary>View case case-1</summary>')
  expect(unscored).toContain('- Analysis: `confirmed security defect`')
  expect(unscored).toContain('Outcome: `not-scored`')
  expect(unscored).toContain(second.review_record.cvss?.not_scored_reason)
  expect(unscored).not.toContain('Base score:')
  expect(scored).toContain('### Case `case-1`')
  expect(scored).toContain('- Analysis: `confirmed security vulnerability`')
  expect(scored).toContain('- Vector: `CVSS:4.0/AV:N/AC:L/AT:N/PR:L/UI:N`')
  expect(body).not.toContain('#### CVSS')
  expect(scored).toContain(first.review_record.analysis.overview)
  expect(scored).toContain(first.review_record.mitigation.overview)
  expect(scored).toContain('Check the retry queue.')
  expect(body).not.toContain('Unrelated overview')
  expect(body).not.toContain('```diff')
})

test('an unclassified case stays out of blocked cards and a missing score reason has a fallback', () => {
  const item = reviewed()
  item.deliverable = false
  item.review_record.analysis.verdict = null
  item.review_record.cvss = {
    outcome: 'not-scored',
    base_score: null,
    severity: null,
    vector: null,
    overview: null,
    not_scored_reason: null
  }
  expect(sections(summary({ ...result(), case_results: [item] }))).toStrictEqual([
    'Review summary details'
  ])
  const body = draft([item], [item.case_id])
  expect(body).toContain('Current case is not independently CVSS-scoreable.')
  expect(body).not.toContain('Base score:')
})

test('a skipped CVSS assessment shows the explanation without inventing a numeric score', () => {
  const item = reviewed()
  item.review_record.cvss = {
    outcome: 'skipped',
    base_score: null,
    severity: null,
    vector: null,
    overview: 'Deferred assessment.',
    not_scored_reason: null
  }
  const body = draft([item], [item.case_id])
  expect(body).toContain('<summary>CVSS</summary>\n\nDeferred assessment.\n\n- Outcome: `skipped`')
  expect(body).not.toContain('- Base score:')
})

test('a numeric zero counts as scored and an unfamiliar severity stays visible', () => {
  const item = reviewed()
  const original = item.review_record.cvss
  expect.assert(original)
  item.review_record.cvss = { ...original, base_score: 0, severity: 'NONE' }
  const other = reviewed()
  other.case_id = 'other'
  other.review_record.cvss = { ...original, severity: 'custom', vector: 'CVSS:4.0/AV:N/PR:L' }
  const view = buildRepositorySummaryWorkflowView({
    ...result(),
    case_count: 2,
    case_results: [item, other]
  })
  expect(view.cvss_summary).toMatchObject({
    scored_case_count: 2,
    unscored_case_count: 0,
    severity_counts: { none: 1, unknown: 1 }
  })
  const body = draft([item, other], [item.case_id, other.case_id])
  expect(body).toContain('- Base score: `0` (`NONE`)')
  expect(body).toContain('- Key metrics: `AV=N, AC=?, AT=?, PR=L, UI=?`')
})

test('an empty stage uses the draft fallback and does not reuse the blocked reason', () => {
  const item = reviewed()
  item.reason = 'Stale rejection'
  const record = item.review_record
  record.cvss = null
  record.analysis.overview = null
  record.mitigation.overview = null
  record.verification.overview = null
  const body = draft([item], [item.case_id])
  expect(body).toContain('<summary>Analysis</summary>\n\nNo analyzer overview was recorded.')
  expect(body).toContain('<summary>CVSS</summary>\n\nNo CVSS score was recorded.')
  expect(body).toContain('<summary>Mitigation</summary>\n\nNo mitigation overview was recorded.')
  expect(body).toContain(
    '<summary>Verification</summary>\n\nNo verification overview was recorded.'
  )
  expect(body).not.toContain('Stale rejection')
})

test('a draft without matching records still names the requested cases and files', () => {
  const body = draft([reviewed()], ['other', 'another'])
  expect(body).toContain('## Cases')
  expect(body).toContain('- `other`\n- `another`')
  expect(sections(body)).toStrictEqual([])
  const empty = buildDeliveryDraftPrBody({
    repo: {},
    delivery: { delivery_id: 'empty', case_ids: [], case_count: 0, file_changes: [] }
  })
  expect(empty).toContain('sec-review-bot-primary-case-id: unknown')
  expect(empty).toContain('`unknown/unknown`')
  expect(empty).toContain('No modified files were recorded.')
  expect(empty).not.toContain('## Cases')
})

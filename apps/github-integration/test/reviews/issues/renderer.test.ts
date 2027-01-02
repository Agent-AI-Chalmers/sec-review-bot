import { expect, test } from 'vitest'

import {
  buildSuggestedDraftPrPlanFromReviewRecord,
  renderIssueReviewCommentFromReviewRecord
} from '../../../src/reviews/issues/renderer.ts'
import { parseReviewRecord } from '../../../src/reviews/review-record.ts'
import { contractFixture } from '../../contract-fixtures.ts'

test.each(['promoted', 'preview', 'files only'])(
  'the issue keeps its status and shows the available patch details (%s)',
  async (mode) => {
    const issue = { issue_number: 42 }
    const review_record = parseReviewRecord(contractFixture('review-record.json'))
    review_record.analysis.verdict = 'confirmed-defect'
    review_record.verification.validation_level = 'logic-simulated'
    const path = 'src/app`  name.ts'
    const patch = [
      '--- a/' + path + '\t',
      '+++ b/' + path + '\t',
      '@@ -1,3 +1,3 @@',
      '-old',
      '+new',
      ' ```',
      ' ',
      ''
    ].join('\n')
    review_record.mitigation.file_changes[0]!.path = path
    review_record.mitigation.patch_diff =
      mode === 'preview' ? `diff --git a/${path} b/${path}\n${patch}` : null
    const promoted = mode === 'promoted'
    const body = renderIssueReviewCommentFromReviewRecord({
      issue,
      review_record,
      draftPrPlan: promoted
        ? null
        : await buildSuggestedDraftPrPlanFromReviewRecord({ issue, review_record }),
      draftPullRequest: promoted ? { number: 97, html_url: 'https://example.test/pull/97' } : null
    })

    expect(body).toContain('- Analysis: `confirmed security defect`')
    expect(body).toContain('- Mitigation: `patch proposed, 1 file changed`')
    expect(body).toContain('- Verification: `full coverage; logic simulation; checks not run`')
    if (promoted) {
      expect(body).toMatch(/^## Issue Security Review$/m)
      expect(body).toContain(review_record.analysis.overview)
      expect(body).toContain('PR: #97 (https://example.test/pull/97)')
      expect(body).not.toContain('**Verification:**')
      expect(body).not.toContain('### Patch Preview')
      return
    }
    expect(body).toMatch(/^## Security Review$/m)
    expect(body).toContain('- Patch ready: `yes`')
    expect(body).toContain('Changed files:\n\n- ``src/app`  name.ts``')
    expect(body).toContain('- Code Change: ``src/app`  name.ts``')
    expect(body).toContain('Next step: `none`')
    if (mode === 'preview') {
      expect(body).toContain('````diff\n' + patch + '````')
    } else {
      expect(body).not.toContain('### Patch Preview')
    }
  }
)

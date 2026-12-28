import type { Octokit } from 'octokit'

import { createIssueCommentUnlessMarkerExists } from '../github/comment-service.js'
import { repositoryFullName } from '../github/repository-service.js'
import { ensureSummaryIssueNumber } from '../reviews/repositories/publish.js'
import { isRecord } from '../utils/error-utils.js'

function replyTarget(input: Record<string, unknown>): {
  owner_login: string
  repo_name: string
  issue_number: number
} | null {
  const source = isRecord(input.issue)
    ? input.issue
    : isRecord(input.pr)
      ? input.pr
      : isRecord(input.pr_reference)
        ? input.pr_reference
        : null
  if (
    source === null ||
    typeof source.owner_login !== 'string' ||
    typeof source.repo_name !== 'string' ||
    (typeof source.issue_number !== 'number' && typeof source.pr_number !== 'number')
  ) {
    return null
  }
  return {
    owner_login: source.owner_login,
    repo_name: source.repo_name,
    issue_number:
      typeof source.issue_number === 'number' ? source.issue_number : (source.pr_number as number)
  }
}

/** The repository a repository-review run scanned, when the notice belongs to one.
 *
 * A repository scan has no conversation of its own: it is dispatched from GitHub Actions or a
 * schedule, so its preparation input carries only `verified_repository` and the dispatch
 * payload. Without this the notice had nowhere to go and was recorded as an undelivered failure,
 * leaving the person who started the scan with no signal at all.
 *
 * The summary issue is where a successful scan already reports, so a failure belongs there too:
 * the reader who looks for scan results finds the failure in the same place. `ensureSummaryIssueNumber`
 * performs the same lookup-or-create the publish path uses.
 *
 * The value is validated rather than split: a failure notice is read back from persisted state,
 * and `owner/repo/extra` split naively would silently report into `owner/repo` — the wrong
 * repository — while surrounding whitespace would become part of the name. Anything that is not
 * exactly two non-empty segments is treated as having no target, which the caller records as an
 * undelivered notice instead of posting the outcome somewhere misleading. */
function repositoryScope(input: Record<string, unknown>): {
  owner_login: string
  repo_name: string
} | null {
  if (input.kind !== 'github_repository_review') {
    return null
  }
  // The same normalization the installation lookup uses, so a value one path rejects is also
  // rejected here instead of being posted to a repository the scan never named.
  const fullName = repositoryFullName(input.verified_repository)
  if (fullName === null) {
    return null
  }
  const [owner_login, repo_name] = fullName.split('/')
  if (!owner_login || !repo_name) {
    return null
  }
  return { owner_login, repo_name }
}

/** Require the installation-scoped credentials to read the target repository before any write.
 *
 * This checks repository access, not installation membership or permission to write.
 * GitHub remains the authority on whether subsequent issue and comment writes are allowed.
 * Preserve GitHub's error status, headers, and message so the caller can distinguish
 * temporary rate limiting from a permanent access failure before deciding whether to retry. */
async function assertRepositoryAccessible(
  octokit: Octokit,
  target: { owner_login: string; repo_name: string }
): Promise<void> {
  await octokit.rest.repos.get({
    owner: target.owner_login,
    repo: target.repo_name
  })
}

export type RunNoticeAxis = 'preparation' | 'execution' | 'publication'

// Giving up ends local recovery. The remote operation may already have succeeded.
function failureMessage(axis: RunNoticeAxis, reason: string | null): string {
  switch (axis) {
    case 'preparation':
      if (reason === 'PREPARATION_ABANDONED_BY_OPERATOR') {
        return 'An operator abandoned preparation because execution had already advanced.'
      }
      if (reason === 'PREPARATION_GIVEN_UP_BY_OPERATOR') {
        return 'An operator stopped waiting for preparation. The review may already have been submitted.'
      }
      return 'Security review preparation failed.'
    case 'execution':
      return reason === 'SUBMISSION_RECOVERY_GIVEN_UP_BY_OPERATOR'
        ? 'An operator stopped waiting for confirmation of the review submission. The review may still run.'
        : 'The execution stage of the security review failed.'
    case 'publication':
      return reason === 'PUBLICATION_GIVEN_UP_BY_OPERATOR'
        ? 'An operator stopped waiting for delivery confirmation. Some results may already be on GitHub.'
        : 'The security review completed, but publication failed.'
  }
}

/** The summary issue that reports for a repository scan.
 *
 * The lookup-or-create is the publish path's own helper, so a failure and a success can never
 * disagree about which issue reports for a repository. Its publication-claim callback is a no-op
 * here because a failure notice has no publication claim to assert - creating this issue is
 * reporting, not publishing a scan result.
 *
 * This performs a public write (it may create the issue), so `sendRunNoticeReply` verifies the
 * repository against the installation before calling it. */
async function ensureRepositorySummaryIssue(
  octokit: Octokit,
  scope: { owner_login: string; repo_name: string },
  assertNoticeClaim: () => Promise<void>
): Promise<number> {
  const repo = {
    owner_login: scope.owner_login,
    repo_name: scope.repo_name,
    repo_full_name: `${scope.owner_login}/${scope.repo_name}`,
    default_branch: ''
  }
  return await ensureSummaryIssueNumber(octokit, repo, assertNoticeClaim)
}

export interface RunNoticeReplyResult {
  /** The comment that was posted (or already existed) on the requester's issue or pull request. */
  comment_url: string
}

export async function sendRunNoticeReply(
  octokit: Octokit,
  args: {
    run_id: string
    notice_id: string
    input: Record<string, unknown>
    axis: RunNoticeAxis
    /** The reason Review Runs recorded, or null when it recorded none. A missing reason is
     * stated as such: the notice must not invent a code that neither the contract nor the
     * console knows, because the reader would take it as a unit of the coordination vocabulary. */
    reason_code: string | null
    kind: 'failure' | 'attention'
    assert_notice_claim: () => Promise<void>
  }
): Promise<RunNoticeReplyResult | null> {
  // Resolve where the outcome belongs. A conversation (issue/PR) is named directly by persisted
  // input; a repository scan has no conversation, so it reports to that repository's summary
  // issue, which may not exist yet.
  const conversation = replyTarget(args.input)
  const scanScope = conversation === null ? repositoryScope(args.input) : null

  // Check that the installation-scoped credentials can read the target before any write.
  // A failed access check must stop before creating a summary issue or comment.
  let target: {
    owner_login: string
    repo_name: string
    issue_number: number
  } | null
  if (conversation !== null) {
    await assertRepositoryAccessible(octokit, conversation)
    target = conversation
  } else {
    // Neither a conversation nor a repository to report to: there is nowhere for the requester
    // to read the outcome, which the caller records as a failed delivery.
    if (scanScope === null) {
      return null
    }
    await assertRepositoryAccessible(octokit, scanScope)
    target = {
      ...scanScope,
      issue_number: await ensureRepositorySummaryIssue(octokit, scanScope, args.assert_notice_claim)
    }
  }

  // A source event produces one notice and one comment. The notice id is intentionally in the
  // marker: a later disconnected transition for the same run is a new fact, not a duplicate.
  const message =
    args.kind === 'attention'
      ? 'Automatic recovery has stopped. An operator needs to check the review outcome.'
      : failureMessage(args.axis, args.reason_code)
  const marker = `<!-- sec-review-notice:${args.notice_id} -->`
  const reason =
    args.reason_code === null
      ? 'Review Runs recorded no failure code.'
      : `Reason: \`${args.reason_code}\`.`
  const posted = await createIssueCommentUnlessMarkerExists(octokit, {
    ...target,
    marker,
    body: `${marker}\n\n${message} Reference: \`${args.run_id}\`. ${reason}`,
    assert_publication_claim: args.assert_notice_claim
  })
  return { comment_url: posted.html_url }
}

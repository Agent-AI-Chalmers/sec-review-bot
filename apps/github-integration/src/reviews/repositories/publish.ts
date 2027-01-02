import type { Octokit } from 'octokit'

import { EXECUTION_PUBLISH_ERROR_CODES } from '../../execution/publish-error-code.ts'
import { DeterministicExecutionPublishError } from '../../execution/publish-error.ts'
import {
  createIssueCommentUnlessMarkerExists,
  findIssueCommentByMarker
} from '../../github/comment-service.ts'
import { findRepositorySecuritySummaryIssue } from '../../github/repository-service.ts'
import type { PublicationStepStore } from '../../review-runs/client.ts'
import {
  isPublicationClaimLostError,
  PublicationClaimLostError
} from '../../review-runs/publication-claim.ts'
import { classifyPublicationFailure } from '../../review-runs/publication-failure.ts'
import { parseRepositoryReviewPublishContext } from '../../review-runs/publish-context.ts'
import type { PersistedRepositoryScanTarget } from '../../review-runs/publish-context.ts'
import { asErrorMessage } from '../../utils/error-utils.ts'
import { logError, logInfo } from '../../utils/logger.ts'
import { recordedGitHubNumber, runPublicationStep } from '../shared/publication-step.ts'
import {
  findOpenPullRequestByHeadBranch,
  isPublicationStepExhausted,
  settleExhaustedStep,
  type ReconciliationLookupFailure
} from '../shared/settle-exhausted-step.ts'
import {
  buildRepositoryDeliveryBranchName,
  createRepositoryDeliveryDraftPr
} from './delivery-draft-pr.ts'
import { buildDeliveryDraftPrTitle } from './delivery-title.ts'
import type { RepositoryContext } from './prepare-review.ts'
import {
  buildRepositorySummaryWorkflowView,
  buildRepoReviewSummaryBody,
  renderRepositorySecuritySummaryComment,
  REPOSITORY_SECURITY_SUMMARY_ISSUE_TITLE
} from './renderer.ts'
import {
  parseRepositoryWorkflowResult,
  type RepositoryCaseResult,
  type RepositoryDelivery,
  type RepositoryWorkflowResult
} from './result.ts'

interface PublishedDeliveryEntry {
  // Publish-time view for the summary renderer. It is not an agent result:
  // title/html_url only exist after the draft PR publish step.
  delivery_id: string
  case_count: number
  cvss_outcome: string | null
  cvss_base_score: number | null
  cvss_severity: string | null
  title: string
  html_url: string
  file_changes: RepositoryDelivery['file_changes']
}

interface DraftPullRequestSummary {
  title: string
  html_url: string
  number: number | null
  reused: boolean
}

type InstallationOctokitForRepo = (repo_full_name: string) => Promise<Octokit>
type CompletedExecutionRun = {
  run_id: string
  publish_context: Record<string, unknown>
}

function repositorySummaryRunMarker(run_id: string) {
  return `<!-- sec-review-bot:repository-summary-run:${run_id} -->`
}

function repositoryResultFromWorkflowResult(result: unknown): RepositoryWorkflowResult {
  try {
    return parseRepositoryWorkflowResult(result)
  } catch (error) {
    // The completed execution payload is already persisted; polling it again will
    // return the same invalid contract result.
    throw new DeterministicExecutionPublishError(
      `Repository review result is invalid: ${asErrorMessage(error)}`,
      EXECUTION_PUBLISH_ERROR_CODES.repository_result_invalid,
      { cause: error }
    )
  }
}

function deliveryCvssFieldsFromCases(
  delivery: RepositoryDelivery,
  case_results: RepositoryCaseResult[]
): {
  case_count: number
  cvss_outcome: string | null
  cvss_base_score: number | null
  cvss_severity: string | null
} {
  const case_ids = new Set(delivery.case_ids)
  const matchedCases = case_results.filter((item) => case_ids.has(item.case_id))
  const case_count = delivery.case_count
  let best_score: number | null = null
  let best_severity: string | null = null
  let first_non_scored_outcome: string | null = null
  let notScoredCount = 0
  let cvssCount = 0

  for (const item of matchedCases) {
    const cvss = item.review_record.cvss
    if (cvss === null) {
      continue
    }
    cvssCount += 1

    const outcome = cvss.outcome
    if (outcome === 'not-scored') {
      notScoredCount += 1
    } else if (outcome && outcome !== 'scored' && !first_non_scored_outcome) {
      first_non_scored_outcome = outcome
    }

    const score = cvss.base_score
    if (score == null) {
      continue
    }
    if (best_score == null || score > best_score) {
      best_score = score
      best_severity = cvss.severity
    }
  }

  if (best_score != null) {
    return {
      case_count,
      cvss_outcome: 'scored',
      cvss_base_score: best_score,
      cvss_severity: best_severity
    }
  }

  return {
    case_count,
    cvss_outcome:
      cvssCount > 0 && notScoredCount === cvssCount ? 'not-scored' : first_non_scored_outcome,
    cvss_base_score: null,
    cvss_severity: null
  }
}

export async function publishDeliveryDraftPrs({
  octokit,
  repo,
  run_id,
  workspace_ref,
  scan_target,
  deliveries,
  case_results,
  event_type,
  store,
  claim_token,
  assert_publication_claim,
  create_delivery_draft_pr = createRepositoryDeliveryDraftPr
}: {
  octokit: Octokit
  repo: RepositoryContext
  run_id: string
  workspace_ref: string
  scan_target?: PersistedRepositoryScanTarget
  deliveries: RepositoryDelivery[]
  case_results: RepositoryCaseResult[]
  event_type: 'manual' | 'scheduled'
  store: PublicationStepStore
  claim_token: string
  assert_publication_claim: () => Promise<void>
  create_delivery_draft_pr?: typeof createRepositoryDeliveryDraftPr
}): Promise<PublishedDeliveryEntry[]> {
  const published_delivery_entries: PublishedDeliveryEntry[] = []
  const resolvedWorkspaceRef = String(workspace_ref ?? '').trim()
  if (!resolvedWorkspaceRef) {
    throw new Error(
      'Repository publish context is missing workspace_ref before delivery branch creation.'
    )
  }
  const persistedSteps = new Map(
    (await store.listPublicationSteps(run_id)).map((step) => [step.step_key, step])
  )
  // A recorded transient lookup failure can wait until the other deliveries have had a turn.
  let deferredReconciliationFailure: ReconciliationLookupFailure | undefined

  for (const delivery of deliveries) {
    const stepKey = `repository:delivery:${delivery.delivery_id}`
    const persisted = persistedSteps.get(stepKey)
    if (persisted?.status === 'terminal_failed') {
      continue
    }

    // Acquire the step outside the failure handler so only its owner can report a failed draft.
    const result =
      persisted?.status === 'succeeded' && persisted.remote_object_url
        ? {
            title: buildDeliveryDraftPrTitle(delivery),
            html_url: persisted.remote_object_url,
            number: recordedGitHubNumber(persisted.remote_object_id),
            reused: true
          }
        : await claimOrReconcileDeliveryDraftPr({
            octokit,
            store,
            run_id,
            claim_token,
            stepKey,
            repo,
            delivery,
            event_type
          })
    if (result === null) {
      // Review Runs already recorded the missing PR as a terminal failure.
      continue
    }

    let draftPullRequest: DraftPullRequestSummary
    let reconciliationFailure: ReconciliationLookupFailure | undefined
    try {
      if (result === 'claimed') {
        await assert_publication_claim()
        draftPullRequest = await create_delivery_draft_pr({
          octokit,
          repo,
          run_id,
          input: {
            workspace_ref: resolvedWorkspaceRef,
            ...(scan_target?.target_branch
              ? { scan_target: { target_branch: scan_target.target_branch } }
              : {})
          },
          delivery,
          case_results,
          assert_publication_claim
        })
        const completed = await store.completePublicationStep(run_id, claim_token, stepKey, {
          id: draftPullRequest.number,
          url: draftPullRequest.html_url
        })
        if (!completed) {
          throw new PublicationClaimLostError(run_id)
        }
      } else if ('outcome' in result) {
        if (result.recording === 'not_owned') {
          throw new PublicationClaimLostError(run_id, { cause: result.error })
        }
        reconciliationFailure = result
        throw result.error
      } else {
        draftPullRequest = result
      }
    } catch (error) {
      if (isPublicationClaimLostError(error)) {
        throw error
      }
      const errorMessage = asErrorMessage(error)
      const failure = classifyPublicationFailure(error)
      // A failed reconciliation lookup was already recorded on its step by settleExhaustedStep.
      // One whose recording did not complete is recorded here against the same count, so a write
      // that did commit is not counted twice.
      if (reconciliationFailure?.recording !== 'accepted') {
        const expectedUnresolvedRecoveryCount =
          reconciliationFailure?.expectedUnresolvedRecoveryCount
        const recorded = await store.failPublicationStep(
          run_id,
          claim_token,
          stepKey,
          {
            code: failure.code,
            message: errorMessage
          },
          {
            retry: failure.retry,
            ...(expectedUnresolvedRecoveryCount === undefined
              ? {}
              : { expectedUnresolvedRecoveryCount })
          }
        )
        if (!recorded) {
          throw new PublicationClaimLostError(run_id, { cause: error })
        }
      }
      logError('delivery_draft_pr_failed', {
        delivery_id: delivery.delivery_id,
        error,
        error_message: errorMessage,
        event_type,
        repo: repo.repo_full_name
      })
      if (failure.scope === 'publication') {
        // The coordinator needs the original GitHub status and rate-limit headers.
        if (!failure.retry || reconciliationFailure?.recording !== 'accepted') {
          throw error
        }
        deferredReconciliationFailure ??= reconciliationFailure
      }
      continue
    }

    published_delivery_entries.push({
      delivery_id: delivery.delivery_id,
      ...deliveryCvssFieldsFromCases(delivery, case_results),
      title: draftPullRequest.title,
      html_url: draftPullRequest.html_url,
      file_changes: delivery.file_changes
    })
    logInfo('delivery_draft_pr_completed', {
      delivery_id: delivery.delivery_id,
      draft_pr_number: draftPullRequest.number,
      draft_pr_url: draftPullRequest.html_url,
      event_type,
      repo: repo.repo_full_name,
      reused: draftPullRequest.reused
    })
  }
  if (deferredReconciliationFailure) {
    throw deferredReconciliationFailure.error
  }

  return published_delivery_entries
}

export async function ensureSummaryIssueNumber(
  octokit: Octokit,
  repo: RepositoryContext,
  assertPublicationClaim: () => Promise<void>
): Promise<number> {
  const existing = await findRepositorySecuritySummaryIssue(octokit, {
    owner_login: repo.owner_login,
    repo_name: repo.repo_name,
    title: REPOSITORY_SECURITY_SUMMARY_ISSUE_TITLE
  })

  if (existing) {
    return existing.number
  }

  await assertPublicationClaim()
  const created = await octokit.rest.issues.create({
    owner: repo.owner_login,
    repo: repo.repo_name,
    title: REPOSITORY_SECURITY_SUMMARY_ISSUE_TITLE,
    body: buildRepoReviewSummaryBody({ repo })
  })

  return created.data.number
}

/** Claim the summary issue step, or conclude it from the issue a previous owner already created.
 *
 * The summary issue is identified by its fixed title, so an existing one answers whether this
 * step's side effect happened — including when the publisher that created it died before
 * recording it, or when no attempt is left to record it. */
async function claimOrReconcileSummaryIssue({
  octokit,
  store,
  run_id,
  claim_token,
  repo,
  event_type,
  assert_publication_claim
}: {
  octokit: Octokit
  store: PublicationStepStore
  run_id: string
  claim_token: string
  repo: RepositoryContext
  event_type: string
  assert_publication_claim: () => Promise<void>
}): Promise<number> {
  const stepKey = 'repository:summary-issue'
  const step = await runPublicationStep({
    store,
    runId: run_id,
    token: claim_token,
    stepKey,
    assertClaim: assert_publication_claim,
    find: async () => {
      const existing = await findRepositorySecuritySummaryIssue(octokit, {
        owner_login: repo.owner_login,
        repo_name: repo.repo_name,
        title: REPOSITORY_SECURITY_SUMMARY_ISSUE_TITLE
      })
      return existing === null ? null : { id: existing.number }
    },
    effect: async () => ({
      id: await ensureSummaryIssueNumber(octokit, repo, assert_publication_claim)
    })
  })
  const issueNumber = recordedGitHubNumber(step.remote.id)
  if (issueNumber === null) {
    throw new Error('Repository summary issue step is succeeded without a recorded issue number.')
  }
  if (step.reconciled) {
    logInfo('repository_summary_issue_reconciled', {
      event_type,
      repo: repo.repo_full_name,
      issue_number: issueNumber
    })
  }
  return issueNumber
}

/** An exhausted delivery may already have a draft on its run-specific branch. Recover it
 * before reporting absence. The batch owns the decision to continue after a recorded failure. */
async function claimOrReconcileDeliveryDraftPr({
  octokit,
  store,
  run_id,
  claim_token,
  stepKey,
  repo,
  delivery,
  event_type
}: {
  octokit: Octokit
  store: PublicationStepStore
  run_id: string
  claim_token: string
  stepKey: string
  repo: RepositoryContext
  delivery: RepositoryDelivery
  event_type: string
}): Promise<'claimed' | DraftPullRequestSummary | ReconciliationLookupFailure | null> {
  try {
    await store.requirePublicationStepClaim(run_id, claim_token, stepKey)
    return 'claimed'
  } catch (error) {
    if (!isPublicationStepExhausted(error)) {
      throw error
    }
    const settled = await settleExhaustedStep({
      store,
      runId: run_id,
      token: claim_token,
      stepKey,
      find: async () => {
        const existing = await findOpenPullRequestByHeadBranch(octokit, {
          owner_login: repo.owner_login,
          repo_name: repo.repo_name,
          branch_name: buildRepositoryDeliveryBranchName(run_id, delivery)
        })
        return existing === null ? null : { id: existing.number, url: existing.html_url }
      }
    })
    if (settled.outcome === 'lookup_failed') {
      return settled
    }
    if (settled.outcome === 'not_owned') {
      throw error
    }
    if (settled.step === 'terminal_failed') {
      return null
    }
    const number = recordedGitHubNumber(settled.remote.id)
    logInfo('delivery_draft_pr_reconciled', {
      delivery_id: delivery.delivery_id,
      draft_pr_number: number,
      event_type,
      repo: repo.repo_full_name
    })
    return {
      title: buildDeliveryDraftPrTitle(delivery),
      html_url: settled.remote.url ?? '',
      number,
      reused: true
    }
  }
}

async function publishRepositoryReviewResult({
  octokit,
  repo,
  run_id,
  workspace_ref,
  scan_target,
  workflow_result,
  event_type,
  store,
  claim_token,
  assert_publication_claim
}: {
  octokit: Octokit
  repo: RepositoryContext
  run_id: string
  workspace_ref: string
  scan_target?: PersistedRepositoryScanTarget
  workflow_result: RepositoryWorkflowResult
  event_type: 'manual' | 'scheduled'
  store: PublicationStepStore
  claim_token: string
  assert_publication_claim: () => Promise<void>
}): Promise<void> {
  const github = octokit
  const { deliveries, case_results } = workflow_result
  const deliveryStepKeys = deliveries.map(
    (delivery) => `repository:delivery:${delivery.delivery_id}`
  )
  await store.initializePublicationSteps(run_id, claim_token, [
    ...deliveryStepKeys,
    'repository:summary-issue',
    'repository:summary-comment'
  ])
  const published_delivery_entries = await publishDeliveryDraftPrs({
    octokit: github,
    repo,
    run_id,
    workspace_ref,
    deliveries,
    case_results,
    event_type,
    store,
    claim_token,
    assert_publication_claim,
    ...(scan_target ? { scan_target } : {})
  })

  const summaryIssueNumber = await claimOrReconcileSummaryIssue({
    octokit: github,
    store,
    run_id,
    claim_token,
    repo,
    event_type,
    assert_publication_claim
  })
  const marker = repositorySummaryRunMarker(run_id)
  const commentBody = [
    marker,
    renderRepositorySecuritySummaryComment({
      workflow_result: buildRepositorySummaryWorkflowView(workflow_result, {
        run_id
      }),
      published_delivery_entries,
      event_type,
      target_branch: scan_target?.target_branch ?? repo.default_branch,
      ...(scan_target ? { scan_target } : {})
    })
  ].join('\n\n')
  // No attempts left is not a verdict: the summary comment may already be posted under this
  // run's marker, in which case the step is done and reporting a failure would contradict what
  // is on GitHub.
  let reused = false
  const commentStep = await runPublicationStep({
    store,
    runId: run_id,
    token: claim_token,
    stepKey: 'repository:summary-comment',
    assertClaim: assert_publication_claim,
    find: async () => {
      const existing = await findIssueCommentByMarker(github, {
        owner_login: repo.owner_login,
        repo_name: repo.repo_name,
        issue_number: summaryIssueNumber,
        marker
      })
      return existing === null ? null : { id: existing.id, url: existing.html_url }
    },
    effect: async () => {
      const comment = await createIssueCommentUnlessMarkerExists(github, {
        owner_login: repo.owner_login,
        repo_name: repo.repo_name,
        issue_number: summaryIssueNumber,
        body: commentBody,
        marker,
        assert_publication_claim
      })
      reused = comment.reused
      return { id: comment.id, url: comment.html_url }
    }
  })
  if (commentStep.alreadySucceeded) {
    return
  }
  logInfo('repository_summary_comment_publish_completed', {
    comment_id: commentStep.remote.id,
    comment_url: commentStep.remote.url,
    event_type,
    issue: summaryIssueNumber,
    repo: repo.repo_full_name,
    reused
  })
}

export async function handleRepositoryReviewRun({
  run,
  result,
  store,
  claim_token,
  assert_publication_claim,
  installation_octokit_for_repo
}: {
  run: CompletedExecutionRun
  result: unknown
  store: PublicationStepStore
  claim_token: string
  assert_publication_claim: () => Promise<void>
  installation_octokit_for_repo: InstallationOctokitForRepo
}): Promise<void> {
  const context = parseRepositoryReviewPublishContext(run.publish_context)
  const workflow_result = repositoryResultFromWorkflowResult(result)
  const octokit = await installation_octokit_for_repo(context.repo.repo_full_name)
  await publishRepositoryReviewResult({
    octokit,
    repo: context.repo,
    run_id: run.run_id,
    workspace_ref: context.workspace_ref,
    scan_target: context.scan_target,
    workflow_result,
    event_type: context.event_type,
    store,
    claim_token,
    assert_publication_claim
  })
}

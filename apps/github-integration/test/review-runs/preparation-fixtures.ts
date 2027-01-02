import { extractIssueContext } from '../../src/github/issue-service.ts'
import { extractPullRequestContext } from '../../src/github/pull-request-service.ts'
import type {
  IssuePreparationInput,
  PullRequestPreparationInput
} from '../../src/review-runs/preparation-input.ts'

export const trusted_default_branch = { default_branch: 'main', head_sha: 'trusted' }
const repository = {
  name: 'example',
  full_name: 'octo/example',
  owner: { login: 'octo' },
  default_branch: 'main'
}

export function issueInput(): IssuePreparationInput {
  return {
    kind: 'github_issue_review',
    issue: extractIssueContext({
      action: 'opened',
      repository,
      issue: { number: 1, title: 'Claim', state: 'open' }
    }),
    trusted_default_branch,
    event_type: 'manual_review',
    review_objective: 'repair',
    test_changes: 'deny',
    open_pr: true
  }
}

export function prInput(): PullRequestPreparationInput {
  return {
    kind: 'github_pull_request_review',
    pr: extractPullRequestContext({
      action: 'synchronize',
      before: 'previous',
      repository,
      pull_request: {
        number: 7,
        title: 'Change',
        base: { ref: 'main', sha: 'base' },
        head: { ref: 'topic', sha: 'head' }
      }
    }),
    trusted_default_branch,
    event_type: 'synchronize',
    test_changes: null
  }
}

import { isRecord } from '../utils/error-utils.js'

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function asString(value: unknown, fallback = '') {
  return typeof value === 'string' ? value : fallback
}

function asNumber(value: unknown, fallback = 0) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export interface IssueContext {
  action: string
  repo_name: string
  repo_full_name: string
  owner_login: string
  sender_login: string | undefined
  /**
   * Payload-derived `repository.default_branch`. This is NOT the trusted ref:
   * trust-relevant flows resolve the default branch via the GitHub API
   * (`resolveTrustedDefaultBranch`). It is recorded for the persisted publish
   * context only; do not use it as a base/ref for git or GitHub writes.
   */
  default_branch: string
  issue_number: number
  issue_title: string
  issue_body: string | null
  issue_author: string | undefined
  issue_state: string
  labels: string[]
  html_url: string
  api_url: string
  comments_url: string
  is_pull_request: boolean
}

export class IssueContextExtractionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'IssueContextExtractionError'
  }
}

function requireText(value: string, label: string): void {
  if (value.trim() === '') {
    throw new IssueContextExtractionError(`Issue webhook payload is missing ${label}.`)
  }
}

function requirePositiveInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new IssueContextExtractionError(`Issue webhook payload is missing ${label}.`)
  }
}

function requireIssueContext(context: IssueContext): IssueContext {
  requireText(context.repo_name, 'repository.name')
  requireText(context.repo_full_name, 'repository.full_name')
  requireText(context.owner_login, 'repository.owner.login')
  requireText(context.default_branch, 'repository.default_branch')
  requirePositiveInteger(context.issue_number, 'issue.number')
  requireText(context.issue_title, 'issue.title')
  requireText(context.issue_state, 'issue.state')
  return context
}

export function extractIssueContext(payload: unknown): IssueContext {
  const rawPayload = asRecord(payload)
  const repository = asRecord(rawPayload.repository)
  const repositoryOwner = asRecord(repository.owner)
  const sender = asRecord(rawPayload.sender)
  const issue = asRecord(rawPayload.issue)
  const issueUser = asRecord(issue.user)
  return requireIssueContext({
    action: asString(rawPayload.action),
    repo_name: asString(repository.name),
    repo_full_name: asString(repository.full_name),
    owner_login: asString(repositoryOwner.login),
    sender_login: asString(sender.login, '').trim() || undefined,
    default_branch: asString(repository.default_branch),

    issue_number: asNumber(issue.number),
    issue_title: asString(issue.title),
    issue_body: asString(issue.body, '').trim() || null,
    issue_author: asString(issueUser.login, '').trim() || undefined,
    issue_state: asString(issue.state),
    labels: Array.isArray(issue.labels)
      ? issue.labels
          .map((label: unknown) =>
            typeof label === 'object' &&
            label !== null &&
            'name' in label &&
            typeof label.name === 'string'
              ? label.name
              : null
          )
          .filter((label): label is string => Boolean(label))
      : [],

    html_url: asString(issue.html_url),
    api_url: asString(issue.url),
    comments_url: asString(issue.comments_url),
    is_pull_request: Boolean(issue.pull_request)
  })
}

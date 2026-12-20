// Compiled against freshly rendered declarations in generated-artifacts.test.ts.
// Standalone lint cannot resolve the in-memory module; the compiler test checks these accesses.
/* oxlint-disable typescript/no-unsafe-assignment, typescript/no-unsafe-member-access */
import type {
  CreateRunRequestFor,
  ExecutionWorkflow,
  IssueReviewInput,
  PullRequestReviewInput,
  RepositoryReviewInput,
  WorkflowInputByName
} from './generated.js'

export function consumeWorkflowInputs(
  issue: IssueReviewInput,
  pullRequest: PullRequestReviewInput,
  repository: RepositoryReviewInput,
  inputs: WorkflowInputByName
) {
  // Both directions matter: mappings must neither widen nor narrow the schema types.
  const issueInput: IssueReviewInput = inputs['issue-review']
  const pullRequestInput: PullRequestReviewInput = inputs['pull-request-review']
  const repositoryInput: RepositoryReviewInput = inputs['repository-review']
  const mapped: WorkflowInputByName = {
    'issue-review': issue,
    'pull-request-review': pullRequest,
    'repository-review': repository
  }
  const workflows: Record<ExecutionWorkflow, true> = {
    'issue-review': true,
    'pull-request-review': true,
    'repository-review': true
  }

  const issueRequest: CreateRunRequestFor<'issue-review'> = { run_id: 'issue', input: issue }
  const pullRequestRequest: CreateRunRequestFor<'pull-request-review'> = {
    run_id: 'pull-request',
    input: pullRequest
  }
  const repositoryRequest: CreateRunRequestFor<'repository-review'> = {
    run_id: 'repository',
    input: repository
  }
  const requestedIssue: IssueReviewInput = issueRequest.input
  const requestedPullRequest: PullRequestReviewInput = pullRequestRequest.input
  const requestedRepository: RepositoryReviewInput = repositoryRequest.input

  // The HTTP path selects the workflow; the generated body must retain its specific input.
  // @ts-expect-error A PR input cannot be submitted as an issue input.
  issueRequest.input = pullRequest
  // @ts-expect-error A repository input cannot be submitted as a PR input.
  pullRequestRequest.input = repository
  // @ts-expect-error An issue input cannot be submitted as a repository input.
  repositoryRequest.input = issue
  // @ts-expect-error Requests must retain the required transport run_id.
  const missingRunId: CreateRunRequestFor<'issue-review'> = { input: issue }
  // @ts-expect-error A request cannot select an unsupported workflow.
  const unknownWorkflow: ExecutionWorkflow = 'unknown-review'

  return {
    issueInput,
    pullRequestInput,
    repositoryInput,
    mapped,
    workflows,
    requestedIssue,
    requestedPullRequest,
    requestedRepository,
    missingRunId,
    unknownWorkflow
  }
}

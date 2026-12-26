# Docs

Language: English | [中文](README.zh.md)

This directory collects the project docs for `sec-review-bot`: agent design notes, public contracts, workflow design notes, and local operation guides.

For a project overview, start with the repository [README](../README.md).

## Reading Paths By Task

| Task                                          | Suggested order                                                                                                                                                                                                                                             |
| --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run one local review                          | [Agents installation and model setup](../agents/README.md) → [local run examples](../agents/README.md#local-runs); GitHub Integration is not required.                                                                                                      |
| Deploy GitHub reviews                         | [LOCAL_INTEGRATED_DEPLOYMENT](operations/LOCAL_INTEGRATED_DEPLOYMENT.md) → [LOCAL_GITHUB_INBOUND_SETUP](operations/LOCAL_GITHUB_INBOUND_SETUP.md) → [trigger commands](../apps/github-integration/README.md#triggers).                                      |
| Change an agent or workflow                   | [STAGE_AGENT_OWNERSHIP](architecture/STAGE_AGENT_OWNERSHIP.md) → [README](../agents/README.md) → the relevant workflow document.                                                                                                                            |
| Change a service interface or artifact format | [SYSTEM_ARCHITECTURE](architecture/SYSTEM_ARCHITECTURE.md) → [contracts catalog](../contracts/README.md) → the family and consumer guides.                                                                                                                  |
| Understand run states and recovery            | [State machine reference](../contracts/review-runs-api/v1/STATE_MACHINES.md) → [Review Runs claims and recovery](../services/review-runs/README.md#claims-and-recovery) → [Execution API run status](../contracts/execution-api/v1/CONTRACT.md#run-status). |
| Develop the console                           | [Control Plane UI](../apps/control-plane-ui/README.md); start with fixtures without deploying the full backend.                                                                                                                                             |

Use the catalog below as a topic reference; you do not need to read it in order.

## Documentation Index

- [DOCUMENTATION_GUIDE](DOCUMENTATION_GUIDE.md): How to write, update, translate, and review project documentation.

### Architecture

- [SYSTEM_ARCHITECTURE](architecture/SYSTEM_ARCHITECTURE.md): Runtime component responsibilities, deployment, and data flow through reviews and background memory processing.
- [STAGE_AGENT_OWNERSHIP](architecture/STAGE_AGENT_OWNERSHIP.md): What stages and agents are responsible for, and who creates and closes workspaces, connections, and MCP sessions.
- [ARTIFACT_PUBLICATION](architecture/ARTIFACT_PUBLICATION.md): How files in object storage and their PostgreSQL records stay consistent across interruptions, and how each artifact is recovered.
- [POSTGRES_COORDINATION](architecture/POSTGRES_COORDINATION.md): Why Review Runs and Memory Catalog coordinate work with hand-written PostgreSQL statements, how each applies the shared approach, which alternatives were evaluated, and what keeps that SQL safe to change.

### Packages and services

Package READMEs explain installation, commands, configuration, and code layout. One source package can implement several independently running components: `agents/` implements the Execution Worker, Memory Extraction Worker, and Memory Maintenance Worker.

| Runtime role              | Package guide                                     |
| ------------------------- | ------------------------------------------------- |
| GitHub Integration        | [README](../apps/github-integration/README.md)    |
| Review Runs               | [README](../services/review-runs/README.md)       |
| Control Plane UI          | [README](../apps/control-plane-ui/README.md)      |
| Execution Gateway         | [README](../services/execution-gateway/README.md) |
| Execution Worker          | [README](../agents/README.md)                     |
| Memory Extraction Worker  | [README](../agents/README.md)                     |
| Memory Maintenance Worker | [README](../agents/README.md)                     |
| Memory Catalog Server     | [README](../services/memory-catalog/README.md)    |

### Agents

These documents explain agent capabilities, context loading, and framework choices.

- [CAPABILITY_BOUNDARIES](agent/CAPABILITY_BOUNDARIES.md): Agent capabilities and limits when working with Git history and state outside the repository.
- [agent-trajectory](../contracts/agent-trajectory/README.md): JSONL messages, call identity and recording completeness.
- [token-usage](../contracts/token-usage/README.md) defines how to normalize and sum model usage across sources.
- [CONTEXT_LOADING](agent/CONTEXT_LOADING.md): What goes directly into prompts, what agents read on demand, and how each agent uses these approaches.
- [SKILLS](agent/SKILLS.md): How agent skills are selected, prepared, and mounted.
- [FRAMEWORK_SELECTION](agent/FRAMEWORK_SELECTION.md): Agent framework choices and their rationale.
- [MEMORY_SYSTEM](agent/MEMORY_SYSTEM.md): How agents read memory and how review experience is extracted and maintained.
- [EXTERNAL_TOOLS](agent/EXTERNAL_TOOLS.md): Agent external tools, CLI defaults, and optional MCP integrations.
- [RELATED_ISSUES](agent/RELATED_ISSUES.md): Agent-related design issues.

### Contracts

The [Contracts README](../contracts/README.md) lists the data exchanged between packages, who maintains it, its versions, and how to validate and change it. Each family README explains the interface guarantees and the rules callers must handle themselves.

### Workflows

The documents below cover `issue-review`, `pull-request-review`, and `repository-review`, including how the workflows are organized and the responsibilities of agents such as Analyzer, Mitigator, Verifier, Discovery, Triage, CVSS Scoring, and Delivery Planning.

#### Shared Review Rules

- [CONCURRENCY_MODEL](workflows/CONCURRENCY_MODEL.md): How workflows control concurrency.
- [NARRATIVE_FIRST_REVIEW](workflows/NARRATIVE_FIRST_REVIEW.md): Why reviews start from evidence-backed narratives rather than vulnerability labels, and how Analyzer, Mitigator, and Verifier use them.
- [REVIEW_INTENT](workflows/REVIEW_INTENT.md): How `review_intent` specifies the review objective and constrains test changes in the final patch.
- [BOUNDED_VERIFIER_FEEDBACK_RETRY](workflows/BOUNDED_VERIFIER_FEEDBACK_RETRY.md): When Verifier feedback calls for another mitigation-and-verification round, what context is passed, and how retries are bounded.
- [TRUSTED_SETUP](workflows/TRUSTED_SETUP.md): Why setup steps come from the default branch, when fork reviews need approval, and how those steps run in sandboxes.

#### Issue Review

- [INPUT_ANALYSIS](workflows/issue-review/INPUT_ANALYSIS.md): How to investigate issue reports without accepting claims too early or expanding the investigation without a question.

#### Pull Request Review

- [REVIEW_WINDOW_CONTRACT](workflows/pull-request-review/REVIEW_WINDOW_CONTRACT.md): How changed files, patches, and inline suggestions use the same PR review window.
- [SUGGESTION_COMMENT_DESIGN](workflows/pull-request-review/SUGGESTION_COMMENT_DESIGN.md): How mitigation patches are mapped to GitHub PR review comments containing suggestion blocks.

#### Repository Review

- [REPOSITORY_REVIEW_STRATEGY](workflows/repository-review/REPOSITORY_REVIEW_STRATEGY.md): Repository review stages and how repairs are organized for delivery.
- [DISCOVERY_AGENT_DESIGN](workflows/repository-review/DISCOVERY_AGENT_DESIGN.md): Discovery agent responsibilities, file selection, chunking, and resource limits.
- [REPOSITORY_INCREMENTAL_REVIEW_STRATEGY](workflows/repository-review/REPOSITORY_INCREMENTAL_REVIEW_STRATEGY.md): How incremental reviews select files, handle deletions, and define the review window.
- [TRIAGE_BOUNDARIES](workflows/repository-review/TRIAGE_BOUNDARIES.md): When triage retains, merges, or excludes candidate findings.
- [CASE_VOLUME_AND_VALIDATION](workflows/repository-review/CASE_VOLUME_AND_VALIDATION.md): Why cases accumulate and the cost and missed-finding risk of early stopping.
- [AGENT_PARTITION_WORKBENCH](workflows/repository-review/AGENT_PARTITION_WORKBENCH.md): Agent-edited partition workbench.
- [CVSSV4](workflows/repository-review/CVSSV4.md): CVSS v4 scoring.
- [CONCURRENCY_AND_FAILURES](workflows/repository-review/CONCURRENCY_AND_FAILURES.md): How repository reviews run concurrently and which tasks are affected by local failures.

### Operations

Use these docs when running the system locally or wiring GitHub webhooks:

- [DEPENDENCY_MAINTENANCE](operations/DEPENDENCY_MAINTENANCE.md): Dependency update policy, local inspection commands, and verification.
- [LOCAL_INTEGRATED_DEPLOYMENT](operations/LOCAL_INTEGRATED_DEPLOYMENT.md): Local control plane, host execution worker, systemd operation, and scaling.
- [LOCAL_MEMORY_DEVELOPMENT](operations/LOCAL_MEMORY_DEVELOPMENT.md): Standalone local Memory infrastructure, worker startup, and maintenance operations.
- [LOCAL_GITHUB_INBOUND_SETUP](operations/LOCAL_GITHUB_INBOUND_SETUP.md): Route GitHub App webhooks and Actions repository review requests to a local service.

### Future Work

- [FUTURE_WORK](roadmap/FUTURE_WORK.md): Future work.

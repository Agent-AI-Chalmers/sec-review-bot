# Review Runs

Language: English | [中文](README.zh.md)

Review Runs is the review-run coordination service. It accepts review requests, persists state, and coordinates input preparation, execution, and result publication. After a restart, it can resume processing from database records.

[Run locally](#development) · [Lost submission response](#lost-submission-response) · [Operator decisions](#operator-decisions) · [Configuration](#configuration)

## Development

<!-- doc-default: review-runs.minimum-postgresql; source=services/review-runs/src/database/schema-version-runner.ts -->

Use PostgreSQL 19 or later. Set `DATABASE_URL` for Review Runs only, and set separate `REVIEW_RUNS_SERVICE_TOKEN` and `REVIEW_RUNS_READ_TOKEN` values. Configure `EXECUTION_API_URL` before submitting or polling runs. See [configuration](#configuration) for authentication requirements.

Install dependencies and start the service from this directory:

```bash
pnpm install --frozen-lockfile
pnpm run server
```

In another terminal, check database readiness on the default port. This check excludes the Execution API and GitHub.

```bash
curl -fsS http://127.0.0.1:8090/readyz
```

## Where it fits

```mermaid
flowchart LR
  integration[GitHub Integration] <-->|review admission, input handoff, and publication coordination| control[Review Run Coordination Service]
  control -->|submit and poll| execution[Execution API]
  control <-->|run and publication state| postgres[(PostgreSQL)]
  workers[Agent Workers] -.->|export model-call records| langfuse[Langfuse]
  control -->|read model-call records for statistics| langfuse
  ui[Control Plane UI] -->|queries| control
```

- **GitHub Integration** owns GitHub request parsing, input preparation, and GitHub side effects.
- **Review Run Coordination Service** owns admission, durable lifecycle state, recovery, execution observation, and publication coordination.
- **Execution API service, Temporal, and workers** own workflow execution.
- **Langfuse** independently stores optional model-call records; Review Runs reads them asynchronously to build statistics.

See the [system architecture](../../docs/architecture/SYSTEM_ARCHITECTURE.md) for the complete data flow.

## Run lifecycle

1. Review Runs assigns a `run_id` and deduplicates GitHub webhook and Actions requests. Preparation starts as `preparing` while execution is still `pending`.
2. GitHub Integration uploads the input bundle. Review Runs saves the replayable input **before** calling the Execution API. Once the API confirms acceptance, a single transaction marks preparation `submitted` and execution `queued`.
3. Review Runs polls `queued` and `running` executions. Once execution succeeds, GitHub Integration can claim publication, initialize its steps and record each GitHub operation. Completed steps survive restarts.

If preparation permanently fails before submission, execution and publication become `skipped`. A confirmed execution failure also skips publication. The connector receives a failure notice for the phase that stopped the run.

### Lost submission response

<!-- doc-default: submission-recovery.failure-summary; source=services/review-runs/src/persistence/run-record-projection.ts -->

Preparation can be `failed` even when execution later becomes `succeeded`. If the submission response is lost, execution enters `uncertain` and publication stays `pending`. Review Runs replays the saved input with the same `run_id` without queuing a failure notice.

<!-- doc-default: MAX_UNRESOLVED_SUBMISSION_RECOVERIES; source=services/review-runs/src/runtime/submission-recovery.ts -->

- **Accepted.** Execution proceeds. The run summary drops the submission error, but `preparation.failure_code` retains `SUBMISSION_STATE_UNCERTAIN`.
- **Rejected.** Execution fails, publication becomes `skipped`, and the service queues a failure notice.
- **Still unknown at the replay limit** (currently eight unresolved attempts in `executions.unresolved_recovery_count`). Execution becomes `disconnected` and publication stays `pending`. The service stops replaying and queues a `SUBMISSION_RECOVERY_EXHAUSTED` notice. An operator can investigate the remote outcome and [resume recovery or give up waiting](#operator-decisions).

If execution is still `pending` or was `skipped`, the summary keeps the preparation error.

<!-- doc-default: submission-recovery.outcome; source=services/review-runs/src/runtime/server-runtime.ts -->

Recovery logs record `execution_submission_recovery_finished` with an `outcome` describing that recovery call, rather than an execution status. An unclaimed or superseded recovery does not report success; a recovery whose result is still unknown retains its lease until expiry. Claims alone do not increase `unresolved_recovery_count`.

## Persistence model

The run trunk and the lifecycle axes are separate tables. `review_runs` holds only the admitted identity; each axis keeps its own state and its own input:

| Table                         | Responsibility                                                     | Status                                                                                        |
| ----------------------------- | ------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| `review_runs`                 | Admission identity shared by all axes (no update path)             | —                                                                                             |
| `preparations`                | Claimable input preparation                                        | `pending`, `preparing`, `uncertain`, `disconnected`, `submitted`, `failed`                    |
| `input_bundle_candidates`     | Durable input publication intents and atomic selection             | `reserved`, `present`, `selected`, `abandoned`                                                |
| `run_notices`                 | Connector-owned user-visible failure and attention work            | `pending`, `delivering`, `delivered`, `failed`, `superseded`                                  |
| `executions`                  | Execution API service submission, observation, and terminal result | `pending`, `queued`, `running`, `uncertain`, `disconnected`, `succeeded`, `skipped`, `failed` |
| `publications`                | Whole-publication ownership and outcome                            | `pending`, `publishing`, `uncertain`, `disconnected`, `published`, `failed`, `skipped`        |
| `publication_steps`           | Recoverable individual connector side effects                      | `pending`, `running`, `uncertain`, `disconnected`, `succeeded`, `failed`, `terminal_failed`   |
| `execution_statistics`        | Statistics reconciliation state and run totals                     | `pending`, `reconciling`, `settled`, `unavailable`                                            |
| `execution_statistics_groups` | Workflow-coordinate/agent/provider/model call and token totals     | —                                                                                             |
| `review_run_events`           | Append-only audit log of axis and publication step transitions     | —                                                                                             |

What each status means and every allowed transition, with diagrams, are in the generated [state machine reference](../../contracts/review-runs-api/v1/STATE_MACHINES.md). This guide covers how the service carries them out: claims, budgets, recovery, and operator decisions.

### Input bundles

Input bundle publication has its own `input_bundle_candidates` ledger. The connector reserves the complete artifact reference, prepared input, and publish context before uploading bytes, confirms presence, and selects the candidate in the same transaction that saves the prepared submission. Reservation, confirmation, and selection require the current unexpired preparation claim. A replacement preparer checks existing publication intents before rebuilding: a matching object resumes the original submission, a missing unused object is abandoned, and an unavailable store remains an error rather than evidence of absence. Exact publication intent re-reservation may reactivate an abandoned candidate while preparation is still active; selected input cannot be replaced.

S3 input objects use run-scoped digest keys. Unused candidates are abandoned when another input is selected or preparation ends; abandonment does not delete remote bytes, because an old uploader may still finish and objects can be shared by identical publication intents. No automatic object garbage collection is performed.

### Publication step budgets

| Field                       | Counts                                              | Advances when                                                                                                               |
| --------------------------- | --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `attempt_count`             | Attempts to write the side effect; the retry budget | An attempt starts, so a publisher that dies mid-effect consumes one exactly like a failed attempt                           |
| `unresolved_recovery_count` | Recoveries that leave the remote outcome unknown    | A reconciliation cannot conclude. Reading the remote system does not repeat the write, so it never advances `attempt_count` |

<!-- doc-default: MAX_PUBLICATION_STEP_ATTEMPTS, MAX_PUBLICATION_STEP_UNRESOLVED_RECOVERIES; source=services/review-runs/src/persistence/publication-store.ts -->

Each budget is currently three. A step whose `attempt_count` reaches it is refused a new attempt and goes to the connector for reconciliation; a step whose `unresolved_recovery_count` reaches it becomes `disconnected`.

**An exhausted step goes to the connector for a check, not a verdict.** Any attempt that started may have completed its side effect on the remote system before its owner died or its response was lost, and Review Runs cannot see that system. So:

1. The connector looks for the effect its step would have produced, such as a run-specific branch or a review or comment marker.
2. It reports through `settleExhaustedPublicationStep`: the step becomes `succeeded` when the effect is there, and `terminal_failed` only when its absence is confirmed.
3. A reconciliation that could not be performed is not evidence of absence: the error propagates instead of concluding.

## Claims and recovery

### Claim leases

Preparation, submission recovery, publication, publication-step commits, and run notices use claim tokens to reject writes from stale owners. GitHub Integration renews active preparation and publication claims. A lease expiry makes the work recoverable; it does not by itself establish whether the previous owner completed a remote operation.

<!-- doc-default: DEFAULT_CLAIM_TIMEOUT_MS; source=services/review-runs/src/persistence/review-run-store.ts -->

Replaying a GitHub request returns the existing run without claiming preparation. If the original preparer crashed, recovery must wait for its lease to expire (ten minutes by default).

### Automatic recovery

| Axis                 | Recovery behavior                                                                                                                   | Stops automatically when                                                                              |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Preparation          | An expired `preparing` row moves to `uncertain`. The next claim checks what the previous owner left behind before rebuilding input. | The retry budget is exhausted, or execution has already advanced beyond `pending`.                    |
| Execution submission | An unconfirmed submission moves to `uncertain` and is replayed under the same `run_id`.                                             | The replay budget is exhausted, producing `disconnected`.                                             |
| Publication          | A step whose remote outcome is unknown is reconciled against the connector.                                                         | Reconciliation cannot conclude within its budget, parking the step and publication as `disconnected`. |

Preparation retry exhaustion fails the run, skips publication, and queues a connector notice. A preparation whose execution already advanced becomes `disconnected` with `disconnect_reason=EXECUTION_ALREADY_ADVANCED`; later expiry passes leave it parked while continuing to process other runs. Execution and publication disconnections queue attention work because their remote outcomes remain unknown.

While publication is owned, its axis status follows its steps and reports the strongest step state, in the order `disconnected`, then `uncertain`, then `publishing`. A parked step therefore outranks one still being reconciled, because that is what the operator queue has to surface. `published` and `failed` are the owner's own conclusions and are never derived from steps.

### Operator decisions

| Decision                               | Eligible run                                       | Result                                                                                                                                                                                                                                 |
| -------------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/admin/runs/{run_id}/resume`  | A resumable disconnected axis                      | Preparation and execution return to `uncertain` with fresh recovery budgets. Publication returns to `pending`; disconnected steps return to `pending` with fresh attempt and reconciliation budgets. Succeeded steps remain unchanged. |
| `POST /v1/admin/runs/{run_id}/give-up` | Any disconnected axis                              | Stops waiting, concludes the disconnected axis as failed, and queues the applicable notice. It does not assert that the remote operation never happened.                                                                               |
| `POST /v1/admin/runs/{run_id}/abandon` | Preparation parked by `EXECUTION_ALREADY_ADVANCED` | Fails preparation with `PREPARATION_ABANDONED_BY_OPERATOR`, concludes any open downstream axes, skips publication, and preserves an already-recorded terminal execution result.                                                        |

Resuming or closing a phase marks its pending and in-flight reminders as `superseded`. Delivered reminders stay in the history.

These operations return 409 when the run is not eligible. They are not idempotent: after the first decision moves the axis, the same request no longer has a disconnected row to act on. Publication resume may issue an unfinished side effect again; every such decision is recorded in the event log.

### Replayable preparation

For automatic preparation recovery, a connector includes its versioned, opaque preparation input at admission. Review Runs persists that value and returns it only to the connector that owns the work. A connector without replayable input can prepare synchronously, but its expired work cannot be claimed by the recovery worker.

### Recovery identity and state

`run_id` is globally unique in PostgreSQL. `ingress_kind` and `ingress_key` provide connector-scoped ingress idempotency. `connector_id` fences reads, claims, publications, and publication steps. Durable-operation logs include both `connector_id` and `run_id`.

Temporal history, PostgreSQL coordination state, and object-storage artifacts are independent recovery inputs. A missing Execution API service run does not imply publication success, and a remote side effect is complete only after its publication step records success.

## HTTP API

| Endpoint                                 | Authentication            | Purpose                                    |
| ---------------------------------------- | ------------------------- | ------------------------------------------ |
| `GET /healthz`                           | None                      | Process health                             |
| `GET /readyz`                            | None                      | PostgreSQL-backed coordination readiness   |
| `GET /v1/runs?...`                       | `REVIEW_RUNS_READ_TOKEN`  | Filtered, cursor-paginated run list        |
| `GET /v1/runs/:run_id`                   | `REVIEW_RUNS_READ_TOKEN`  | Redacted run detail                        |
| `GET /v1/runs/:run_id/publication-steps` | `REVIEW_RUNS_READ_TOKEN`  | Publication-step summary                   |
| `GET /v1/runs/:run_id/events`            | `REVIEW_RUNS_READ_TOKEN`  | Coordination events, oldest first          |
| `GET /v1/runs/parked`                    | `REVIEW_RUNS_READ_TOKEN`  | Runs coordination stopped retrying         |
| `POST /v1/admin/runs/:run_id/abandon`    | `REVIEW_RUNS_ADMIN_TOKEN` | Abandon a preparation parked by a conflict |
| `POST /v1/admin/runs/:run_id/give-up`    | `REVIEW_RUNS_ADMIN_TOKEN` | Stop waiting for one disconnected run      |
| `POST /v1/admin/runs/:run_id/resume`     | `REVIEW_RUNS_ADMIN_TOKEN` | Hand a disconnected axis to recovery       |

The write surface (admission, submission, preparation and publication claims, and their terminal outcomes) is a set of REST routes whose request/response shapes, security, and error codes are the hand-written [openapi.yaml](../../contracts/review-runs-api/v1/openapi.yaml) contract. That document, not this table, is the source of truth for the whole surface.

The contract is **enforced on requests**: routing, path/query/body validation, and authentication are all derived from it, so a request outside the document is rejected before a handler runs. The contract describes responses, but nothing validates them at runtime because `fastify-openapi-glue` is request-only. Tests, not the framework, hold the handlers to the declared response schemas. `services/review-runs/test/observed-run-contract.test.ts` validates the committed fixtures and the shapes `observeRun()` actually produces against the shared schemas, and `services/review-runs/test/server-http.test.ts` exercises the HTTP surface. Together they catch a response that drifts outside its schema.

Read responses omit `execution_input` and `publish_context`. They retain `source_platform` for stable platform aggregation and `connector_id` for the connector type and instance that owns the run. `execution_statistics` is `null` when no snapshot row exists; otherwise it projects the reconciliation state, observed totals, and grouped totals from the two relational statistics tables. A missing or incomplete snapshot is not zero usage. The UI BFF holds the read token; browser code receives neither Review Runs token nor Langfuse credentials.

The service token authenticates components coordinating a run; the read token authenticates redacted reads; an optional admin token authenticates the operator surface under `/v1/admin`. These tokens grant separate capabilities: holding the service token does not reach an admin route, and the admin token cannot admit runs or move a run through its normal lifecycle. `/v1/admin` exists only when `REVIEW_RUNS_ADMIN_TOKEN` is configured. Otherwise the paths answer 404 rather than 401, so an unconfigured deployment does not advertise an operator surface. Reading the parked-run queue needs only the read token, because knowing a run is stuck is not privileged; only the decisions that conclude one are.

Read responses report the independent lifecycle axes as nested objects of the same shape: `preparation`, `execution`, and `publication`. Each carries its own `status`, `started_at`, `finished_at`, and `updated_at`. The preparation summary adds `attempt_count` and its `failure_code` (also present during some retries), but never its opaque input, claim token, or connector identity. `notices` contains messages that an integration should show when part of the run fails or needs attention. They are ordered from oldest to newest, and separate events remain separate entries.

`/healthz` only proves the HTTP process is alive. `/readyz` verifies that the current PostgreSQL pool can execute a schema-ledger query and that its complete version set exactly matches this application; it returns `503 {"status":"unavailable"}` without database details otherwise. Compose uses `/readyz` for its Review Runs healthcheck. Execution API service and GitHub are deliberately excluded: their transient reachability does not make durable admission, reads, or PostgreSQL-backed recovery unsafe, and their failures have separate state-machine recovery paths.

## Configuration

<!-- doc-default: review-runs.startReviewRunsServer; source=services/review-runs/src/runtime/server-runtime.ts -->
<!-- doc-default: EXECUTION_API_REQUEST_TIMEOUT_MS; source=services/review-runs/src/execution-client.ts -->

| Variable                                        | Required                                            | Purpose                                                                                                  |
| ----------------------------------------------- | --------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                                  | Yes                                                 | PostgreSQL connection string                                                                             |
| `REVIEW_RUNS_READ_TOKEN`                        | Yes                                                 | Redacted read API; the console backend and any read-only consumer use this one                           |
| `REVIEW_RUNS_SERVICE_TOKEN`                     | Yes                                                 | Component coordination (admission, claims, terminal outcomes); cannot reach `/v1/admin`                  |
| `REVIEW_RUNS_ADMIN_TOKEN`                       | No                                                  | Operator authentication for `/v1/admin/*`; when unset the whole admin surface answers 404                |
| `EXECUTION_API_URL`                             | For submission and polling                          | Execution API service base URL                                                                           |
| `EXECUTION_API_TOKEN`                           | For non-loopback or protected Execution API service | Execution API service authentication                                                                     |
| `REVIEW_RUNS_PORT`                              | No                                                  | Listen port; default `8090`                                                                              |
| `CONNECTOR_ID`                                  | No                                                  | Coordination namespace; default `github-integration:default`                                             |
| `AGENT_EXECUTION_BACKGROUND_POLL_INTERVAL_MS`   | No                                                  | Coordinator interval; default `15000`                                                                    |
| `EXECUTION_API_REQUEST_TIMEOUT_MS`              | No                                                  | Execution API service request timeout; default `30000`                                                   |
| `EXECUTION_API_REQUEST_RETRIES`                 | No                                                  | Execution API service transport retries; default `2`                                                     |
| `EXECUTION_API_RETRY_BASE_DELAY_MS`             | No                                                  | Initial retry delay; default `500`                                                                       |
| `LANGFUSE_BASE_URL`                             | No                                                  | External Langfuse URL; enables execution statistics when the Langfuse URL and credentials are configured |
| `LANGFUSE_PUBLIC_KEY`                           | With `LANGFUSE_BASE_URL`                            | Langfuse project public key                                                                              |
| `LANGFUSE_SECRET_KEY`                           | With `LANGFUSE_BASE_URL`                            | Langfuse project secret key                                                                              |
| `LANGFUSE_REQUEST_TIMEOUT_MS`                   | No                                                  | One Langfuse request timeout; default `30000`                                                            |
| `EXECUTION_STATISTICS_POLL_INTERVAL_MS`         | No                                                  | Statistics coordinator interval; default `15000`                                                         |
| `EXECUTION_STATISTICS_MAX_ITEMS_PER_PASS`       | No                                                  | Maximum due runs reconciled per coordinator pass; default `20`                                           |
| `EXECUTION_STATISTICS_INITIAL_DELAY_MS`         | No                                                  | Delay after execution completion before the first Langfuse read; default `30000`                         |
| `EXECUTION_STATISTICS_CONFIRMATION_DELAY_MS`    | No                                                  | Delay before confirming that two snapshots match; default `30000`                                        |
| `EXECUTION_STATISTICS_SETTLEMENT_WINDOW_MS`     | No                                                  | Maximum observation-settling window; default `600000`                                                    |
| `EXECUTION_STATISTICS_MAX_CONSECUTIVE_FAILURES` | No                                                  | Consecutive Langfuse read failures before marking statistics unavailable; default `8`                    |
| `EXECUTION_STATISTICS_RETRY_DELAY_MS`           | No                                                  | Delay after a failed Langfuse read; default `30000`                                                      |
| `EXECUTION_STATISTICS_CLAIM_TIMEOUT_MS`         | No                                                  | Lease timeout for a statistics reconciliation claim; default `600000`                                    |

## Database schema

Schema files live in `src/sql/schema-versions` and standalone queries in `src/sql/queries`. Applied versions and SHA-256 checksums are recorded in `schema_versions`. Startup uses a PostgreSQL advisory lock to serialize schema work and rejects a database whose recorded checksum differs from the checked-in file. The experimental deployment policy permits destructive schema resets. If the applied `001` checksum differs, explicitly upgrade or recreate the database before starting the service.

## Execution statistics

Execution statistics are stored in `execution_statistics`, which owns reconciliation state and run totals, and `execution_statistics_groups`, which stores totals by case, delivery, agent phase, feedback retry, draft batch, discovery chunk, agent, provider, and model. Model-call records remain in external Langfuse. A snapshot is `settled` only after two matching reads that contain at least one review root; reaching the reconciliation deadline first produces `partial_window`, or `no_observations` when no review root arrived before that deadline.

Counts cover review calls returned by Langfuse. `usage_reported_call_count` includes calls reporting a source total alone. `complete_token_call_count` requires both input and output and stays null until the first successful read. A complete total for observed calls cannot establish whether every call was uploaded.

The service and the [Python probe](../../scripts/README.md#langfuse-run-statistics-probe) follow [token-usage v1](../../contracts/token-usage/v1/SPEC.md) for conversion, totals and lower bounds. The run and each group aggregate their own selected calls.

Langfuse HTTP 429 responses defer the claimed run according to `Retry-After` (falling back to `EXECUTION_STATISTICS_RETRY_DELAY_MS`) without consuming the consecutive-failure budget. If that delay reaches the settlement deadline, reconciliation concludes as `unavailable` with failure code `LANGFUSE_RATE_LIMITED` instead of remaining pending indefinitely.

## Local checks

`pnpm run test:integration` uses `TEST_DATABASE_URL` or `DATABASE_URL` when one is supplied; it must point to a disposable PostgreSQL database. Without either variable, the command starts a short-lived local Docker container from the PostgreSQL image declared in the repository-root `compose.yaml`, then removes it after the tests. Docker pulls that image when it is not local, so this fallback requires both Docker and registry access; set `TEST_POSTGRES_IMAGE` to use another image explicitly.

```bash
pnpm run format:check
pnpm run lint
pnpm run typecheck
pnpm test
pnpm run test:integration
pnpm run build
```

`pnpm run typecheck` checks source code and type contracts for handler requests, results, and registry completeness. Run `pnpm run test:types` to check the type contracts separately.

`pnpm test` runs unit tests and `pnpm run test:integration` runs PostgreSQL integration tests. Both use TypeScript source directly and accept a test path, for example `pnpm test test/env.test.ts`. Run `pnpm run build` separately to compile the service and copy the SQL files and OpenAPI contract into `dist/`.

The contract itself is linted (Spectral) and its projections are freshness-checked by the family tools under [`contracts/review-runs-api/tools`](../../contracts/review-runs-api/tools/README.md).

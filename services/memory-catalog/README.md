# Memory Catalog

Language: English | [中文](README.zh.md)

Memory Catalog provides an HTTP API to record completed extractions, manage pending observations, and retain memory-tree version history and the active version.

## API

| Method | Path                                 | Purpose                                                                                                             |
| ------ | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/healthz`                           | Report service health.                                                                                              |
| `POST` | `/v1/extractions`                    | Register a completed extraction, its trajectory reference, and its observations.                                    |
| `GET`  | `/v1/extractions`                    | List completed extractions with stable cursor pagination and provenance filters.                                    |
| `GET`  | `/v1/extractions/{extraction_id}`    | Return one extraction, its trajectory reference, and its observations.                                              |
| `GET`  | `/v1/observations`                   | List observations with stable cursor pagination and consumption filters.                                            |
| `GET`  | `/v1/overview`                       | Summarize completed extraction coverage, observation outcomes, and a 30-day, 90-day, or all-time trend.             |
| `GET`  | `/v1/observation-backlog`            | Return the count and oldest age of pending observations.                                                            |
| `GET`  | `/v1/memory-tree/automation`         | Return the durable `enabled` or `paused` memory-tree automation admission state.                                    |
| `POST` | `/v1/memory-tree/automation/pause`   | Idempotently pause automatic memory-tree commits with version compare-and-swap.                                     |
| `POST` | `/v1/memory-tree/automation/resume`  | Idempotently resume automatic memory-tree commits with version compare-and-swap.                                    |
| `GET`  | `/v1/learning-input?limit=...`       | Return up to `limit` observations and the active memory state they must be maintained against.                      |
| `POST` | `/v1/memory-tree/versions`           | Create a learning, reorganization, or manual version with idempotency and expected-active-version compare-and-swap. |
| `GET`  | `/v1/memory-tree`                    | Return the current memory tree and its version.                                                                     |
| `POST` | `/v1/memory-tree/restore`            | Move the active pointer to an existing version without creating a version.                                          |
| `GET`  | `/v1/memory-tree/versions`           | List memory tree version history.                                                                                   |
| `GET`  | `/v1/memory-tree/versions/{version}` | Return one memory tree version, its source identity, and its artifact references.                                   |

## Usage Notes

### Storage And Pagination

The service uses its own PostgreSQL database. The `schema_versions` table tracks applied files from `src/sql/schema-versions`. Standalone queries live in `src/sql/queries`. The default integrated deployment shares a PostgreSQL instance with Review Runs but uses separate databases.

Extractions and observations sort by `created_at` descending, then by `extraction_id` or `observation_id` respectively, also descending. Pass the returned cursor unchanged to fetch the next page.

### Versions And Memory-Tree Automation

Version sources use `learning` for incorporating new observations, `reorganization` for reorganizing existing memory, and `manual` for human edits. `predecessor_version` records the version active at creation. Restoring an earlier version only changes the active version; it creates no new version, and later version numbers continue increasing. Manual edits do not consume pending observations. Learning and reorganization versions store the maintainer's `maintenance_report`; the server rejects a report that does not decide each consumed observation exactly once, or that names no edited topics for a non-skipped decision.

<!-- doc-default: memory-tree-automation-state; source=services/memory-catalog/src/sql/schema-versions/001_initial_catalog.sql -->

Memory-tree automation supports `enabled` and `paused`, initially `enabled`. This state controls admission of new `learning` and `reorganization` version commits, not worker execution. Pause and resume requests require `operation_id` and `expected_version`; responses contain `created` and an `automation` snapshot. Paused commits return HTTP 409 with `AUTOMATION_PAUSED`. Pausing does not cancel running work or block extraction registration, artifact publication, manual versions, restores, or identical replays of successful commits.

Only one maintenance task may run at a time, enforced by Temporal's fixed workflow ID and `SKIP` overlap policy.

A worker can abandon existing unselected automatic version publications with `POST /v1/memory-tree/versions/publications/abandon`. The `abandoned` state is final for those candidates: reserve and confirm retries preserve it, while commit returns HTTP 409 with `PUBLICATION_ABANDONED`. A paused automatic commit atomically abandons the existing unselected publications for its source kind and operation ID before returning `AUTOMATION_PAUSED`. Maintenance workflows also abandon on a pause observed during preparation and exit without backlog continuation. Selected publications remain replayable; artifact objects are retained. Each abandoned candidate records `abandon_reason` (`worker_cleanup` or `automation_paused`) and `status_changed_at`, so an operator can tell which path abandoned it and when.

### Publication And Retries

To publish an extraction result or memory version, first record a publication intent containing the complete result and artifact references, then upload the files, confirm the upload, and register the result. Registration must match the confirmed publication intent.

After an interruption, retries check recorded intents and storage objects before deciding whether to rerun the model. A storage access failure does not mean an object is missing. If an object referenced by a registered result is lost, recovery must fail rather than replace it with a new result.

Manual edit retries reuse the operation ID and original expected version. Identical content returns the original result; changed content conflicts. The protocol does not automatically clean up unreferenced objects or complete publications after retries are exhausted.

## Run Locally

<!-- doc-default: memory-catalog.minimum-postgresql; source=services/memory-catalog/src/database/schema-version-runner.ts -->

Use PostgreSQL 19 or later. The service checks the server version before initializing the schema.

The schema runner verifies applied SQL checksums. An existing database whose applied `001` differs from the checked-in schema must be explicitly upgraded or recreated; editing the SQL file does not migrate it.

```bash
MEMORY_CATALOG_DATABASE_URL=postgresql://... \
MEMORY_CATALOG_WORKER_TOKEN=... \
MEMORY_CATALOG_OPERATOR_TOKEN=... \
pnpm run server
```

Worker credentials register extractions and run automatic maintenance. Operator credentials power catalog reads and the Control Plane UI's pause, edit, restore, and resume operations. The server derives operator audit actors from the authenticated role.

## Checks

```bash
pnpm run lint
pnpm run typecheck
pnpm test
pnpm run test:integration
```

`pnpm test` builds the service and runs isolated tests. During development, `pnpm run test:dev test/env.test.ts` runs a selected test file directly from source without building; omit the path to run all isolated tests. Before finishing, run `pnpm test` to retain build validation. Run integration tests separately through `pnpm run test:integration`, which also accepts a test path or runner options.

`pnpm run test:integration` exercises the PostgreSQL store against an explicitly supplied `TEST_DATABASE_URL`; when it is unset, the launcher creates and removes a temporary local Docker PostgreSQL instance using the image configured in the repository `compose.yaml`. The launcher deliberately ignores the service's ordinary `MEMORY_CATALOG_DATABASE_URL` so a test cannot modify a shared database by accident.

Each extraction produces zero or more observations. `extraction_id` identifies the invocation and its provenance; `observation_id` identifies an independently maintained lesson. Extraction registration publishes the complete `observations` array atomically. Learning consumes `observation_ids` and reports one decision per observation.

Observation IDs are globally unique opaque identifiers. They contain one or more ASCII letters, digits, or characters from `._:-`. The API does not require an extraction-ID prefix. Reusing an occupied observation ID in another extraction returns HTTP 409 and rolls back the entire registration. Pagination cursors are opaque and bind their ordering position to the listed row ID.

# Coordinating Work in PostgreSQL

Language: English | [中文](POSTGRES_COORDINATION.zh.md)

Review Runs and Memory Catalog each own a PostgreSQL database. Both use hand-written SQL to decide who may change a record and to commit that decision with its consequences. Temporal runs the review and memory workflows.

## Why coordination needs durable state

Suppose a connector opens a draft pull request on GitHub and stops before it records the result. A second connector takes over. Retrying immediately could create a duplicate. Reporting success could hide a failed request.

The next owner needs to know what the first one intended and which outcome remains uncertain. It checks GitHub before deciding how to proceed. PostgreSQL can make the local decision atomic. It cannot roll back a GitHub request or an object upload.

## What must stay together

- **Ownership and change.** Check the token, expected version or eligible state in the write itself, or hold the relevant lock through the decision and write. Preserve lock order and any statement boundaries needed for a fresh snapshot.
- **Identity and content.** A retry with the same identity and matching content can replay a committed result. Reusing that identity for different content is a conflict.
- **State and evidence.** Commit transitions with their audit events and any related notices. Record the intent before an external effect so another worker can reconcile an interrupted attempt.

## Where queue semantics apply

### Review Runs

Preparation, publication, notices and execution statistics have queues. Workers can skip locked rows to find available work. A queue library could handle polling and retries, but a publication claim also depends on the execution result and the state of its steps.

<!-- doc-default: publication.claim-ownership; source=services/review-runs/src/persistence/publication-store.ts -->

An expired publication lease permits takeover. The current token remains valid until replaced or cleared. Step writers lock the publication first. After waiting for that lock, a claimant checks the steps in a fresh statement so it sees the previous writer's changes. It preserves uncertainty and records the transition in the same transaction.

See the [state machines](../../contracts/review-runs-api/v1/STATE_MACHINES.md) for recovery and operator decisions and the [service guide](../../services/review-runs/README.md) for the claim protocol.

### Memory Catalog

Pending observations form a backlog. Reading them for learning leaves them pending. A successful version commit consumes them together with the new version and active pointer. A separate job acknowledgement would still need to agree with that commit.

A publication reservation records the complete intent. A concurrent retry locks and returns the existing candidate with `ON CONFLICT … DO SELECT FOR UPDATE`, then checks the intent without resetting publication progress. See [artifact publication](ARTIFACT_PUBLICATION.md#publication-candidate-states) and the [catalog guide](../../services/memory-catalog/README.md).

## Why keep SQL close to the operation?

A reviewer should be able to see the lock, the guarded write and the reason for their order together. Builders can express many of these operations. Separate SQL files can help tune independent reads. Neither choice by itself checks that the caller binds the right values or preserves transaction boundaries.

<!-- doc-time-sensitive: pgtyped-typescript-support; checked=2026-12-13; source=https://registry.npmjs.org/@pgtyped/cli/2.4.3 -->
<!-- doc-time-sensitive: safeql-node-postgres-integration; checked=2026-12-13; source=https://registry.npmjs.org/@ts-safeql/eslint-plugin/5.4.6 -->
<!-- doc-time-sensitive: postgres-conflict-parser; checked=2026-12-13; source=https://registry.npmjs.org/libpg-query/18.3.0 -->

[PgTyped](https://pgtyped.dev/)'s declared TypeScript range excludes the workspace version. [SafeQL](https://safeql.dev/compatibility/node-postgres.html) needs integration with our lint workflow, and the parser we tested rejected conflict selection. Reassess coverage with both static queries and queries composed from shared fragments.

## Changing a query

Keep one definition for a repeated rule or projection. Build SQL fragments from fixed identifiers and bind caller values as parameters. For repeated fields, derive column names and values from the same ordered list.

Treat `query<Row>()` as a declaration. Check actual store results against expected records, using distinct values for same-typed fields. Run the service's PostgreSQL tests. For a concurrency change, reproduce the competing operations and check both the outcome and the stored evidence. The Review Runs edge test compares recorded transitions with the contract. It cannot exercise every interleaving.

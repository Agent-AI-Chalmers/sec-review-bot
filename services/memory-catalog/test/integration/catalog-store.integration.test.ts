import { Client, type Pool } from 'pg'
import { expect } from 'vitest'

import { PostgresMemoryCatalogQueries } from '../../src/catalog-queries.ts'
import {
  ExtractionConflictError,
  AutomationPausedError,
  MemoryTreeVersionConflictError,
  PostgresMemoryCatalogStore
} from '../../src/catalog-store.ts'
import type {
  ArtifactReference,
  ExtractionRegistration
} from '../../src/contract-types.generated.ts'
import { learningReport, reorganizationReport } from '../maintenance-report.ts'
import { databaseUrl, test } from './catalog-fixture.ts'

function artifact(name: string, digestCharacter: string): ArtifactReference {
  return {
    uri: `s3://sec-review/memory/${name}`,
    digest: `sha256:${digestCharacter.repeat(64)}`,
    media_type: 'application/zstd',
    size_bytes: 42
  }
}

const observationBody = 'Preserve this repository-specific fact.'
const extraction: ExtractionRegistration = {
  extraction_id: 'extraction-1',
  source_workflow: 'issue-review',
  source_run_id: 'run-1',
  source_unit_id: 'review',
  execution_archive_digest: `sha256:${'d'.repeat(64)}`,
  trajectory_reference: artifact('trajectories/memory-extractor/trajectory.v1.jsonl.zst', 'c'),
  observations: [{ observation_id: 'extraction-1', body_markdown: observationBody }]
}
const versionInput = {
  expected_active_version: 0,
  memory_tree_reference: artifact('trees/memory-tree.v1.tar.zst', 'a'),
  source: {
    kind: 'learning' as const,
    operation_id: 'maintenance-1',
    observation_ids: [extraction.extraction_id],
    trajectory_reference: artifact('trajectories/memory-maintainer/trajectory.v1.jsonl.zst', 'b'),
    maintenance_report: learningReport([extraction.extraction_id])
  }
}
const reorganizationInput = {
  expected_active_version: 1,
  memory_tree_reference: artifact('trees/reorganized-memory-tree.tar.zst', 'f'),
  source: {
    kind: 'reorganization' as const,
    operation_id: 'reorganization-1',
    trajectory_reference: artifact(
      'trajectories/memory-maintainer/reorganization.v1.jsonl.zst',
      'e'
    ),
    maintenance_report: reorganizationReport
  }
}

// Run real reads on one connection, committing a write on a second connection just
// after the first result. Queue later reads behind the write even if issued concurrently.
async function readAcrossCommit<T>(
  pool: Pool,
  commit: () => Promise<unknown>,
  read: (reader: PostgresMemoryCatalogStore) => Promise<T>
): Promise<T> {
  const client = await pool.connect()
  try {
    let committed = false
    let ready = Promise.resolve()
    const query = (sql: string, values?: unknown[]) => {
      const result = ready.then(() => client.query(sql, values))
      ready = result.then(async ({ command }) => {
        if (!committed && command === 'SELECT') {
          await commit()
          committed = true
        }
      })
      return ready.then(() => result)
    }
    const reader = new PostgresMemoryCatalogStore('unused', {
      on: () => {},
      query,
      connect: async () => ({ query, release: () => {} })
    } as unknown as Pool)
    const result = await read(reader)
    expect(committed).toBe(true)
    return result
  } finally {
    client.release()
  }
}

test('overview totals, workflows and trends agree across a concurrent registration', async ({
  catalog: { store, pool }
}) => {
  const intent = { registration: extraction, summary: 'New observation.' }
  await store.reserveExtractionPublication(intent)
  await store.confirmExtractionPublication(intent)
  const overview = await readAcrossCommit(
    pool,
    () => store.registerExtraction(extraction),
    (reader) => reader.queries.getCatalogOverview('all')
  )
  expect(overview.totals.extracted_unit_count).toBe(0)
  expect(overview.workflows).toStrictEqual([])
  expect(overview.trend_points.map((point) => point.extracted_unit_count)).toStrictEqual([0])
  expect((await store.queries.getCatalogOverview('all')).totals.extracted_unit_count).toBe(1)
})

test('learning input pairs pending observations with their pre-commit tree', async ({
  catalog: { store, pool }
}) => {
  const intent = { registration: extraction, summary: 'New observation.' }
  await store.reserveExtractionPublication(intent)
  await store.confirmExtractionPublication(intent)
  await store.registerExtraction(extraction)
  await store.reserveVersionPublication(versionInput)
  await store.confirmVersionPublication(versionInput)
  const input = await readAcrossCommit(
    pool,
    () => store.createMemoryTreeVersion(versionInput),
    (reader) => reader.getLearningInput(1)
  )
  expect(input).toStrictEqual({
    expected_active_version: 0,
    active_memory_tree_reference: null,
    observations: extraction.observations
  })
  expect(await store.getLearningInput(1)).toBeNull()
})

test('extractions are idempotent and learning consumes observations atomically', async ({
  catalog: { store }
}) => {
  const publication = {
    registration: extraction,
    summary: 'Observation produced.'
  }
  await store.reserveExtractionPublication(publication)
  await store.confirmExtractionPublication(publication)
  expect(await store.registerExtraction(extraction)).toBe(true)
  expect(await store.registerExtraction(extraction)).toBe(false)
  await expect(
    store.registerExtraction({
      ...extraction,
      observations: [
        {
          observation_id: 'extraction-1',
          body_markdown: 'Conflicting observation.'
        }
      ]
    })
  ).rejects.toThrow(ExtractionConflictError)

  const stored = await store.queries.getExtraction(extraction.extraction_id)
  expect(stored).toStrictEqual({ ...extraction, created_at: expect.any(String) as unknown })

  const extractionPage = await store.queries.listExtractions(undefined, 10, {
    sourceRunId: extraction.source_run_id,
    hasObservation: true
  })
  expect(extractionPage.extractions).toStrictEqual([stored])
  expect(extractionPage.next_cursor).toBe(null)
  expect(
    (
      await store.queries.listObservations(undefined, 10, {
        status: 'pending'
      })
    ).observations[0]?.extraction_id
  ).toBe(extraction.extraction_id)

  const learningInput = await store.getLearningInput(10)
  expect(learningInput?.expected_active_version).toBe(0)
  expect(learningInput?.active_memory_tree_reference).toBeNull()
  expect(learningInput?.observations).toStrictEqual([
    {
      observation_id: extraction.extraction_id,
      body_markdown: observationBody
    }
  ])

  await store.reserveVersionPublication(versionInput)
  await store.confirmVersionPublication(versionInput)
  expect(await store.createMemoryTreeVersion(versionInput)).toStrictEqual({
    created: true,
    version: 1,
    source: { kind: 'learning', operation_id: 'maintenance-1' }
  })
  expect(await store.createMemoryTreeVersion(versionInput)).toStrictEqual({
    created: false,
    version: 1,
    source: { kind: 'learning', operation_id: 'maintenance-1' }
  })

  expect((await store.queries.getObservationBacklog()).pending_count).toBe(0)
  expect((await store.queries.getMemoryTree()).version).toBe(1)
  const version = await store.queries.getMemoryTreeVersion(1)
  expect(version).toStrictEqual({
    version: 1,
    predecessor_version: null,
    memory_tree_reference: versionInput.memory_tree_reference,
    source: versionInput.source,
    created_at: expect.any(String) as unknown
  })

  const history = await store.queries.listMemoryTreeVersions(undefined, 10)
  expect(history.versions).toStrictEqual([version])
  expect(history.next_before_version).toBe(null)
  const consumed = await store.queries.listObservations(undefined, 10, {
    status: 'consumed',
    consumedVersion: 1
  })
  expect(consumed.observations[0]?.consumed_version).toBe(1)
  expect(await store.queries.listObservations(undefined, 10, { consumedVersion: 2 })).toStrictEqual(
    {
      observations: [],
      next_cursor: null
    }
  )
  expect(
    (
      await store.queries.listObservations(undefined, 10, {
        status: 'pending'
      })
    ).observations
  ).toStrictEqual([])

  await expect(
    store.createMemoryTreeVersion({
      expected_active_version: 0,
      memory_tree_reference: artifact('trees/operator-memory-tree.tar.zst', 'e'),
      source: {
        kind: 'manual',
        operation_id: 'operator-1',
        actor: { kind: 'user', id: 'reviewer@example.com' }
      }
    })
  ).rejects.toThrow(MemoryTreeVersionConflictError)
})

test('a duplicate within one batch rolls back all observations and publication selection', async ({
  catalog: { store }
}) => {
  const registration = {
    ...extraction,
    observations: ['first', 'second', 'second', 'first'].map((observation_id) => ({
      observation_id,
      body_markdown: observationBody
    }))
  }
  const intent = { registration, summary: 'Repeated IDs.' }
  await store.reserveExtractionPublication(intent)
  await store.confirmExtractionPublication(intent)
  await expect(store.registerExtraction(registration)).rejects.toThrow(
    new ExtractionConflictError('Observation ID is already occupied: second')
  )
  expect((await store.listExtractionPublications(registration.extraction_id))[0]?.status).toBe(
    'present'
  )
  expect(await store.queries.getExtraction(registration.extraction_id)).toBeUndefined()
  expect((await store.queries.getObservationBacklog()).pending_count).toBe(0)
})

test('competing batches report the first occupied ID and leave only the winning batch', async ({
  catalog: { store }
}) => {
  const batches = ['left', 'right'].map((extraction_id) => ({
    ...extraction,
    extraction_id,
    observations: [extraction_id, 'shared-z', 'shared-a'].map((observation_id) => ({
      observation_id,
      body_markdown: extraction_id
    }))
  }))
  for (const registration of batches) {
    const intent = { registration, summary: 'Overlapping batches.' }
    await store.reserveExtractionPublication(intent)
    await store.confirmExtractionPublication(intent)
  }
  const results = await Promise.allSettled(batches.map((batch) => store.registerExtraction(batch)))
  const winner = batches[results.findIndex((result) => result.status === 'fulfilled')]
  expect.assert(winner)
  const failure = results.find((result) => result.status === 'rejected')
  expect.assert(failure)
  expect(failure.reason).toBeInstanceOf(ExtractionConflictError)
  expect(failure.reason).toEqual(
    new ExtractionConflictError('Observation ID is already occupied: shared-z')
  )
  const byId = (a: { observation_id: string }, b: { observation_id: string }) =>
    a.observation_id.localeCompare(b.observation_id)
  const pending = await store.getLearningInput(10)
  expect(pending?.observations.toSorted(byId)).toStrictEqual(winner.observations.toSorted(byId))
})

test('a missing learning observation rolls back candidate selection and leaves the others pending', async ({
  catalog: { store }
}) => {
  const publication = { registration: extraction, summary: 'One pending observation.' }
  await store.reserveExtractionPublication(publication)
  await store.confirmExtractionPublication(publication)
  await store.registerExtraction(extraction)
  const ids = [...versionInput.source.observation_ids, 'missing']
  const candidate = {
    ...versionInput,
    source: {
      ...versionInput.source,
      observation_ids: ids,
      maintenance_report: learningReport(ids)
    }
  }
  await store.reserveVersionPublication(candidate)
  await store.confirmVersionPublication(candidate)

  await expect(store.createMemoryTreeVersion(candidate)).rejects.toThrow(
    MemoryTreeVersionConflictError
  )
  const [stored] = await store.listVersionPublications('learning', candidate.source.operation_id)
  expect(stored?.status).toBe('present')
  expect((await store.getLearningInput(10))?.observations).toStrictEqual(extraction.observations)
  expect((await store.queries.getMemoryTree()).version).toBe(0)
  expect((await store.queries.listMemoryTreeVersions(undefined, 10)).versions).toStrictEqual([])
})

test('a restore records only a valid pointer change and rejects reuse with different intent', async ({
  catalog: { store, pool }
}) => {
  const actor = { kind: 'user' as const, id: 'operator' }
  await pool.query(
    `INSERT INTO memory_tree_versions (
       version, memory_tree_reference, source_kind, operation_id, actor
     ) VALUES (1, $1, 'manual', 'first', $2), (2, $1, 'manual', 'second', $2)`,
    [artifact('seed', 'a'), actor]
  )
  await pool.query('UPDATE memory_tree_state SET active_version = 2')
  const restore = {
    operation_id: 'restore',
    expected_active_version: 2,
    restored_version: 1,
    actor
  }

  await expect(store.restoreMemoryTree({ ...restore, restored_version: 3 })).rejects.toThrow(
    MemoryTreeVersionConflictError
  )
  await expect(store.restoreMemoryTree({ ...restore, expected_active_version: 1 })).rejects.toThrow(
    MemoryTreeVersionConflictError
  )
  expect((await store.queries.getMemoryTree()).version).toBe(2)
  expect((await store.restoreMemoryTree(restore)).created).toBe(true)

  for (const change of [
    { expected_active_version: 1 },
    { restored_version: 2 },
    { actor: { ...actor, id: 'other' } }
  ]) {
    await expect(store.restoreMemoryTree({ ...restore, ...change })).rejects.toThrow(
      MemoryTreeVersionConflictError
    )
  }
  expect((await store.queries.getMemoryTree()).version).toBe(1)
  const audit = await pool.query(
    `SELECT operation_id, expected_active_version, restored_version, actor
     FROM memory_tree_restore_operations`
  )
  expect(audit.rows).toStrictEqual([
    { operation_id: 'restore', expected_active_version: '2', restored_version: '1', actor }
  ])
})

test('version creation and replay preserve bigint predecessors after a restore', async ({
  catalog: { store, pool }
}) => {
  // Seed a history above the int4 range without creating billions of versions.
  const restored = 2 ** 31
  const actor = { kind: 'user' as const, id: 'operator' }
  await pool.query(
    `INSERT INTO memory_tree_versions (
       version, memory_tree_reference, source_kind, operation_id, actor
     ) VALUES ($1, $3, 'manual', 'restored', $4), ($2, $3, 'manual', 'latest', $4)`,
    [restored, restored + 1, artifact('seed', 'a'), actor]
  )
  await pool.query('UPDATE memory_tree_state SET active_version = $1', [restored + 1])
  await store.restoreMemoryTree({
    operation_id: 'restore',
    expected_active_version: restored + 1,
    restored_version: restored,
    actor
  })
  const edit = {
    expected_active_version: restored,
    memory_tree_reference: artifact('edit', 'b'),
    source: { kind: 'manual' as const, operation_id: 'after-restore', actor }
  }
  await store.reserveVersionPublication(edit)
  await store.confirmVersionPublication(edit)
  const created = await store.createMemoryTreeVersion(edit)
  expect(created.version).toBe(restored + 2)
  expect((await store.queries.getMemoryTreeVersion(created.version))?.predecessor_version).toBe(
    restored
  )
  expect(await store.createMemoryTreeVersion(edit)).toStrictEqual({ ...created, created: false })
})

test('version operation identities cannot cross source kinds and reorganization replays safely', async ({
  catalog: { store, pool }
}) => {
  const publication = {
    registration: extraction,
    summary: 'Observation produced.'
  }
  await store.reserveExtractionPublication(publication)
  await store.confirmExtractionPublication(publication)
  await store.registerExtraction(extraction)
  await store.reserveVersionPublication(versionInput)
  await store.confirmVersionPublication(versionInput)
  await store.createMemoryTreeVersion(versionInput)
  for (const source of [
    {
      ...reorganizationInput.source,
      operation_id: versionInput.source.operation_id
    },
    {
      kind: 'manual' as const,
      operation_id: versionInput.source.operation_id,
      actor: { kind: 'user' as const, id: 'reviewer@example.com' }
    }
  ]) {
    const conflictingInput = { ...reorganizationInput, source }
    await store.reserveVersionPublication(conflictingInput)
    await store.confirmVersionPublication(conflictingInput)
    await expect(store.createMemoryTreeVersion(conflictingInput)).rejects.toThrow(
      MemoryTreeVersionConflictError
    )
  }
  expect((await store.queries.getMemoryTree()).version).toBe(1)

  await store.reserveVersionPublication(reorganizationInput)
  await store.confirmVersionPublication(reorganizationInput)
  expect(await store.createMemoryTreeVersion(reorganizationInput)).toStrictEqual({
    created: true,
    version: 2,
    source: { kind: 'reorganization', operation_id: 'reorganization-1' }
  })
  expect(await store.createMemoryTreeVersion(reorganizationInput)).toStrictEqual({
    created: false,
    version: 2,
    source: { kind: 'reorganization', operation_id: 'reorganization-1' }
  })
  const queries = new PostgresMemoryCatalogQueries(pool)
  const version = await queries.getMemoryTreeVersion(2)
  expect(version).toStrictEqual({
    version: 2,
    predecessor_version: 1,
    memory_tree_reference: reorganizationInput.memory_tree_reference,
    source: reorganizationInput.source,
    created_at: expect.any(String) as unknown
  })
  const reorganizationHistory = await queries.listMemoryTreeVersions(undefined, 10)
  expect(reorganizationHistory.versions[0]).toStrictEqual(version)
})

test('version retries detect changed provenance even with an identical publication intent', async ({
  catalog: { store, pool }
}) => {
  const manual = {
    expected_active_version: 0,
    memory_tree_reference: artifact('manual', 'c'),
    source: {
      kind: 'manual' as const,
      operation_id: 'manual',
      actor: { kind: 'user' as const, id: 'author' }
    }
  }
  for (const input of [manual, reorganizationInput]) {
    await store.reserveVersionPublication(input)
    await store.confirmVersionPublication(input)
    await store.createMemoryTreeVersion(input)
  }

  // Change only the stored version. A changed request would fail the earlier intent check.
  await pool.query(`UPDATE memory_tree_versions SET actor = $1 WHERE operation_id = $2`, [
    { ...manual.source.actor, id: 'other' },
    manual.source.operation_id
  ])
  await expect(store.createMemoryTreeVersion(manual)).rejects.toThrow(
    MemoryTreeVersionConflictError
  )
  await pool.query(
    `UPDATE memory_tree_versions SET maintenance_report = $1 WHERE operation_id = $2`,
    [
      { ...reorganizationReport, summary: 'Changed report.' },
      reorganizationInput.source.operation_id
    ]
  )
  await expect(store.createMemoryTreeVersion(reorganizationInput)).rejects.toThrow(
    MemoryTreeVersionConflictError
  )
  expect((await store.queries.getMemoryTree()).version).toBe(2)
})

test('an automation change records the same timestamp and actor in the control row and audit log', async ({
  catalog: { store, pool }
}) => {
  expect(await store.queries.getMemoryTreeAutomation()).toStrictEqual({
    state: 'enabled',
    version: 0,
    changed_by: { kind: 'service', id: 'memory-catalog' },
    changed_at: expect.any(String) as unknown
  })
  const input = {
    operation_id: 'pause',
    expected_version: 0,
    actor: { kind: 'user' as const, id: 'operator' }
  }
  const paused = await store.changeMemoryTreeAutomation('paused', input)
  expect(await store.queries.getMemoryTreeAutomation()).toStrictEqual(paused.automation)
  // Compare in PostgreSQL because both timestamps lose microseconds in a JavaScript Date.
  const audit = await pool.query(
    `SELECT op.changed_at = control.changed_at AS same_instant,
            op.actor = control.changed_by AS same_actor,
            op.target_state = control.state AS same_state,
            op.expected_version + 1 = control.version AS same_version
     FROM memory_tree_automation_operations op
     CROSS JOIN memory_tree_automation control
     WHERE op.operation_id = $1`,
    [input.operation_id]
  )
  expect(audit.rows).toStrictEqual([
    { same_instant: true, same_actor: true, same_state: true, same_version: true }
  ])
})

test('pausing blocks new automatic commits but permits replays, manual edits and restores', async ({
  catalog: { store }
}) => {
  const publication = {
    registration: extraction,
    summary: 'Observation produced.'
  }
  await store.reserveExtractionPublication(publication)
  await store.confirmExtractionPublication(publication)
  await store.registerExtraction(extraction)
  await store.reserveVersionPublication(versionInput)
  await store.confirmVersionPublication(versionInput)
  await store.createMemoryTreeVersion(versionInput)

  await store.reserveVersionPublication(reorganizationInput)
  await store.confirmVersionPublication(reorganizationInput)
  await store.createMemoryTreeVersion(reorganizationInput)
  const actor = { kind: 'user' as const, id: 'reviewer@example.com' }
  const pause = {
    operation_id: 'pause-automation',
    expected_version: 0,
    actor
  }
  const paused = await store.changeMemoryTreeAutomation('paused', pause)
  expect(paused.automation.state).toBe('paused')
  expect((await store.createMemoryTreeVersion(versionInput)).created).toBe(false)
  expect((await store.createMemoryTreeVersion(reorganizationInput)).created).toBe(false)

  const pendingExtraction = {
    ...extraction,
    extraction_id: 'extraction-while-paused',
    observations: [
      {
        observation_id: 'extraction-while-paused',
        body_markdown: observationBody
      }
    ]
  }
  const pendingPublication = {
    registration: pendingExtraction,
    summary: 'Observation while paused.'
  }
  await store.reserveExtractionPublication(pendingPublication)
  await store.confirmExtractionPublication(pendingPublication)
  expect(await store.registerExtraction(pendingExtraction)).toBe(true)
  for (const source of [
    {
      ...versionInput.source,
      operation_id: 'paused-learning',
      observation_ids: [pendingExtraction.extraction_id]
    },
    { ...reorganizationInput.source, operation_id: 'paused-reorganization' }
  ]) {
    const candidate = {
      ...reorganizationInput,
      expected_active_version: 2,
      source
    }
    await store.reserveVersionPublication(candidate)
    await store.confirmVersionPublication(candidate)
    await expect(store.createMemoryTreeVersion(candidate)).rejects.toThrow(AutomationPausedError)
    expect((await store.listVersionPublications(source.kind, source.operation_id))[0]?.status).toBe(
      'abandoned'
    )
  }
  const manual = {
    expected_active_version: 2,
    memory_tree_reference: artifact('trees/manual-while-paused.tar.zst', 'c'),
    source: {
      kind: 'manual' as const,
      operation_id: 'manual-while-paused',
      actor
    }
  }
  await store.reserveVersionPublication(manual)
  await store.confirmVersionPublication(manual)
  const created = await store.createMemoryTreeVersion(manual)
  expect(created.version).toBe(3)
  expect(await store.createMemoryTreeVersion(manual)).toStrictEqual({ ...created, created: false })
  await expect(
    store.createMemoryTreeVersion({
      ...manual,
      source: { ...manual.source, actor: { ...actor, id: 'different-user' } }
    })
  ).rejects.toThrow(MemoryTreeVersionConflictError)
  expect(await store.queries.getMemoryTreeVersion(3)).toStrictEqual({
    version: 3,
    predecessor_version: 2,
    memory_tree_reference: manual.memory_tree_reference,
    source: manual.source,
    created_at: expect.any(String) as unknown
  })
  expect((await store.queries.getObservationBacklog()).pending_count).toBe(1)
  expect(
    (
      await store.restoreMemoryTree({
        operation_id: 'restore-while-paused',
        expected_active_version: 3,
        restored_version: 1,
        actor
      })
    ).active_version
  ).toBe(1)
  expect((await store.queries.getMemoryTree()).version).toBe(1)
  const first = await store.queries.listMemoryTreeVersions(undefined, 2)
  expect(first.versions.map((item) => item.version)).toStrictEqual([3, 2])
  expect(first.next_before_version).toBe(2)
  const last = await store.queries.listMemoryTreeVersions(first.next_before_version!, 2)
  expect(last.versions.map((item) => item.version)).toStrictEqual([1])
  expect(last.next_before_version).toBeNull()
  const resumed = await store.changeMemoryTreeAutomation('enabled', {
    operation_id: 'resume-automation',
    expected_version: 1,
    actor
  })
  expect(resumed.automation.state).toBe('enabled')
  expect(await store.changeMemoryTreeAutomation('paused', pause)).toStrictEqual({
    ...paused,
    created: false
  })
  expect(await store.queries.getMemoryTreeAutomation()).toStrictEqual(resumed.automation)
})

test('extraction filters apply before paging through equal timestamps', async ({
  catalog: { store, pool }
}) => {
  const empty = { ...extraction, observations: [] }
  for (const registration of [
    { ...empty, extraction_id: 'a' },
    { ...empty, extraction_id: 'b' },
    { ...empty, extraction_id: 'c', source_workflow: 'repository-review' },
    { ...empty, extraction_id: 'd', source_run_id: 'other' },
    { ...extraction, extraction_id: 'e' }
  ]) {
    const intent = { registration, summary: 'Completed.' }
    await store.reserveExtractionPublication(intent)
    await store.confirmExtractionPublication(intent)
    await store.registerExtraction(registration)
  }
  await pool.query("UPDATE extractions SET created_at = '2026-01-01T00:00:00Z'")

  const filters = { sourceWorkflow: 'issue-review', sourceRunId: 'run-1', hasObservation: false }
  const first = await store.queries.listExtractions(undefined, 1, filters)
  expect(first.extractions.map((row) => row.extraction_id)).toStrictEqual(['b'])
  expect.assert(first.next_cursor)
  expect(first.next_cursor).toMatch(/^[A-Za-z0-9_-]+$/)
  const last = await store.queries.listExtractions(first.next_cursor, 1, filters)
  expect(last.extractions.map((row) => row.extraction_id)).toStrictEqual(['a'])
  expect(last.next_cursor).toBeNull()
  const nonempty = await store.queries.listExtractions(undefined, 1, {
    ...filters,
    hasObservation: true
  })
  expect(nonempty.extractions.map((row) => row.extraction_id)).toStrictEqual(['e'])
  expect(nonempty.next_cursor).toBeNull()
})

test('one extraction publishes multiple observations that paginate and consume independently', async ({
  catalog: { store, pool }
}) => {
  const extraction: ExtractionRegistration = {
    extraction_id: 'one-run',
    source_workflow: 'issue-review',
    source_run_id: 'run',
    source_unit_id: 'review',
    execution_archive_digest: `sha256:${'d'.repeat(64)}`,
    trajectory_reference: artifact('extractor', 'c'),
    observations: [
      {
        observation_id: 'lesson-a',
        body_markdown: 'Trace implicit deserialization sinks.'
      },
      {
        observation_id: 'lesson-b',
        body_markdown: 'Preserve serialization semantics.'
      }
    ]
  }
  const intent = {
    registration: extraction,
    summary: 'Two independent lessons.'
  }
  await store.reserveExtractionPublication(intent)
  await store.confirmExtractionPublication(intent)
  expect(await store.registerExtraction(extraction)).toBe(true)
  expect(await store.registerExtraction(extraction)).toBe(false)
  const collision = { ...extraction, extraction_id: 'another-run' }
  const collisionIntent = {
    registration: collision,
    summary: 'Conflicting IDs.'
  }
  await store.reserveExtractionPublication(collisionIntent)
  await store.confirmExtractionPublication(collisionIntent)
  await expect(store.registerExtraction(collision)).rejects.toThrow(ExtractionConflictError)
  expect(await store.queries.getExtraction('another-run')).toBe(undefined)
  expect((await store.listExtractionPublications('another-run'))[0]?.status).toBe('present')
  expect((await store.queries.getExtraction('one-run'))?.observations).toStrictEqual(
    extraction.observations
  )
  expect((await store.queries.listExtractions(undefined, 1, {})).extractions).toHaveLength(1)
  // Equal timestamps force the observation ID to act as the pagination tie-breaker.
  await pool.query('update observations set created_at=$1', ['2026-01-01T00:00:00Z'])
  const first = await store.queries.listObservations(undefined, 1, {})
  expect.assert(first.next_cursor)
  const second = await store.queries.listObservations(first.next_cursor, 1, {})
  const source = {
    extraction_id: 'one-run',
    source_run_id: 'run',
    source_unit_id: 'review',
    consumed_version: null,
    created_at: '2026-01-01T00:00:00.000Z'
  }
  expect(first.observations).toStrictEqual([{ ...source, ...extraction.observations[1] }])
  expect(second.observations).toStrictEqual([{ ...source, ...extraction.observations[0] }])
  expect(second.next_cursor).toBe(null)
  const input = await store.getLearningInput(1)
  expect(input?.observations.map((item) => item.observation_id)).toStrictEqual(['lesson-a'])
  const version = {
    expected_active_version: 0,
    memory_tree_reference: artifact('tree', 'e'),
    source: {
      kind: 'learning' as const,
      operation_id: 'learn-one',
      observation_ids: ['lesson-a'],
      trajectory_reference: artifact('maintainer', 'f'),
      maintenance_report: learningReport(['lesson-a'])
    }
  }
  await store.reserveVersionPublication(version)
  await store.confirmVersionPublication(version)
  expect((await store.createMemoryTreeVersion(version)).created).toBe(true)
  expect((await store.createMemoryTreeVersion(version)).created).toBe(false)
  expect(await store.getLearningInput(10)).toStrictEqual({
    expected_active_version: 1,
    active_memory_tree_reference: version.memory_tree_reference,
    observations: [extraction.observations[1]]
  })
  expect((await store.queries.getObservationBacklog()).pending_count).toBe(1)
  const ids = ['lesson-b', 'lesson-a']
  const overlapping = {
    ...version,
    expected_active_version: 1,
    source: {
      ...version.source,
      operation_id: 'learn-both',
      observation_ids: ids,
      maintenance_report: learningReport(ids)
    }
  }
  await store.reserveVersionPublication(overlapping)
  await store.confirmVersionPublication(overlapping)
  await expect(store.createMemoryTreeVersion(overlapping)).rejects.toThrow(
    MemoryTreeVersionConflictError
  )
  expect((await store.getLearningInput(10))?.observations).toStrictEqual([
    extraction.observations[1]
  ])
  expect(await store.queries.getMemoryTreeVersion(2)).toBeUndefined()
  const overview = await store.queries.getCatalogOverview('all')
  expect(overview.totals).toStrictEqual({
    completed_extraction_count: 1,
    extracted_unit_count: 1,
    units_with_observation_count: 1,
    units_without_observation_count: 0,
    observation_count: 2,
    pending_observation_count: 1,
    consumed_observation_count: 1
  })
})

test('overview counts distinct units in UTC days and months even outside UTC', async ({
  catalog: { pool }
}) => {
  const client = new Client({
    connectionString: databaseUrl,
    options: pool.options.options
  })
  await client.connect()
  try {
    // Keep CURRENT_TIMESTAMP fixed across all reads, even when the test crosses midnight.
    await client.query('BEGIN')
    await client.query("SET LOCAL TIME ZONE 'America/Los_Angeles'")
    const queries = new PostgresMemoryCatalogQueries(client)
    const now = (await client.query<{ now: Date }>('SELECT CURRENT_TIMESTAMP AS now')).rows[0]!.now
    const day = (offset: number) =>
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offset))
    const month = (offset: number) =>
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offset, 1))
    const point = (date: Date, units = 0, observed = 0) => ({
      period_start: date.toISOString().slice(0, 10),
      extracted_unit_count: units,
      units_with_observation_count: observed
    })

    expect((await queries.getCatalogOverview('all')).trend_points).toStrictEqual([point(month(0))])
    await client.query(
      `INSERT INTO extractions (extraction_id, source_workflow, source_run_id, source_unit_id,
         execution_archive_digest, trajectory_reference, created_at)
       SELECT id, 'issue-review', 'run', unit_id, 'digest', '{}'::jsonb, created_at
       FROM (VALUES
         ('before', 'one', $1::timestamptz - INTERVAL '1 second'),
         ('after', 'two', $1::timestamptz),
         ('retry', 'two', $1::timestamptz),
         ('older', 'three', $2::timestamptz)
       ) AS samples(id, unit_id, created_at)`,
      [day(-1), day(-30)]
    )
    await client.query(`INSERT INTO observations (observation_id, extraction_id, body_markdown)
                        VALUES ('observed', 'after', 'body')`)
    for (const range of ['30d', '90d'] as const) {
      const overview = await queries.getCatalogOverview(range)
      const length = range === '30d' ? 30 : 90
      expect(overview.trend_granularity).toBe('day')
      expect(overview.trend_points).toHaveLength(length)
      expect(overview.trend_points[0]).toStrictEqual(point(day(1 - length)))
      expect(overview.trend_points.slice(-3)).toStrictEqual([
        point(day(-2), 1),
        point(day(-1), 1, 1),
        point(day(0))
      ])
      if (range === '90d') {
        expect(overview.trend_points.at(-31)).toStrictEqual(point(day(-30), 1))
      }
      expect(overview.totals).toStrictEqual({
        completed_extraction_count: 4,
        extracted_unit_count: 3,
        units_with_observation_count: 1,
        units_without_observation_count: 2,
        observation_count: 1,
        pending_observation_count: 1,
        consumed_observation_count: 0
      })
      expect(overview.workflows).toStrictEqual([
        {
          source_workflow: 'issue-review',
          extracted_unit_count: 3,
          units_with_observation_count: 1,
          units_without_observation_count: 2
        }
      ])
    }
    await client.query(
      `UPDATE extractions SET created_at = CASE WHEN extraction_id = 'before'
         THEN $1::timestamptz - INTERVAL '1 second' ELSE $1::timestamptz END`,
      [month(-2)]
    )
    const monthly = await queries.getCatalogOverview('all')
    expect(monthly.trend_granularity).toBe('month')
    expect(monthly.trend_points).toStrictEqual([
      point(month(-3), 1),
      point(month(-2), 2, 1),
      point(month(-1)),
      point(month(0))
    ])
  } finally {
    await client.end()
  }
})

test('extraction replay checks stored provenance even when the selected intent matches', async ({
  catalog: { store, pool }
}) => {
  const intent = { registration: extraction, summary: 'Provenance check.' }
  await store.reserveExtractionPublication(intent)
  await store.confirmExtractionPublication(intent)
  expect(await store.registerExtraction(extraction)).toBe(true)

  await pool.query(
    'UPDATE extractions SET source_run_id = source_unit_id, source_unit_id = source_run_id WHERE extraction_id = $1',
    [extraction.extraction_id]
  )
  await expect(store.registerExtraction(extraction)).rejects.toThrow(ExtractionConflictError)

  await pool.query(
    `UPDATE extractions SET source_run_id = $2, source_unit_id = $3, trajectory_reference = $4
     WHERE extraction_id = $1`,
    [
      extraction.extraction_id,
      extraction.source_run_id,
      extraction.source_unit_id,
      { ...extraction.trajectory_reference, size_bytes: 99 }
    ]
  )
  await expect(store.registerExtraction(extraction)).rejects.toThrow(ExtractionConflictError)
})

test('identical extraction retries compare complete observations across collations', async ({
  catalog: { store, pool }
}) => {
  // Z and a can sort differently in Node and PostgreSQL. The registration itself is unchanged.
  const registration = {
    ...extraction,
    observations: ['a', 'Z', '观察', 'a:2'].map((observation_id) => ({
      observation_id,
      body_markdown: `Lesson ${observation_id}`
    }))
  }
  const intent = { registration, summary: 'Mixed observation IDs.' }
  await store.reserveExtractionPublication(intent)
  await store.confirmExtractionPublication(intent)
  expect(await store.registerExtraction(registration)).toBe(true)
  expect(await store.registerExtraction(registration)).toBe(false)

  // Keep the intent identical so the replay check must detect drift in the stored rows.
  await pool.query("UPDATE observations SET body_markdown = 'changed' WHERE observation_id = 'Z'")
  await expect(store.registerExtraction(registration)).rejects.toThrow(ExtractionConflictError)
})

test('a learning retry compares consumed IDs independently of their input order', async ({
  catalog: { store, pool }
}) => {
  const ids = ['a', 'Z', 'a:2']
  const registration = {
    ...extraction,
    observations: ids.map((observation_id) => ({ observation_id, body_markdown: observationBody }))
  }
  const intent = { registration, summary: 'Learning input.' }
  await store.reserveExtractionPublication(intent)
  await store.confirmExtractionPublication(intent)
  await store.registerExtraction(registration)
  const version = {
    ...versionInput,
    source: {
      ...versionInput.source,
      observation_ids: ids,
      maintenance_report: learningReport(ids)
    }
  }
  await store.reserveVersionPublication(version)
  await store.confirmVersionPublication(version)
  const created = await store.createMemoryTreeVersion(version)
  expect(await store.createMemoryTreeVersion(version)).toStrictEqual({ ...created, created: false })

  await pool.query("UPDATE observations SET consumed_version = NULL WHERE observation_id = 'Z'")
  await expect(store.createMemoryTreeVersion(version)).rejects.toThrow(
    MemoryTreeVersionConflictError
  )
})

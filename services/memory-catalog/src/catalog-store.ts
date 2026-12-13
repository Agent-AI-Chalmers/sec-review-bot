import { Pool, type PoolClient } from 'pg'

import type {
  AutomaticVersionPublicationOwner,
  ExtractionPublication,
  ExtractionPublicationIntent,
  VersionPublication,
  Actor,
  ArtifactReference,
  ExtractionRegistration,
  MemoryTreeAutomationOperation,
  MemoryTreeAutomationOperationResult,
  LearningInput,
  MemoryTreeRestoreOperation,
  MemoryTreeRestoreOperationResult,
  MemoryTreeVersionCreation,
  MemoryTreeVersionCreationResult,
  ManualVersionSource
} from './contract-types.generated.js'
import { PostgresMemoryCatalogQueries, type MemoryCatalogQueries } from './catalog-queries.js'
import { applySchemaVersions } from './database/schema-version-runner.js'

export type AuthenticatedMemoryTreeAutomationOperation = MemoryTreeAutomationOperation & {
  actor: Actor
}
export type AuthenticatedMemoryTreeRestoreOperation = MemoryTreeRestoreOperation & { actor: Actor }
export type AuthenticatedMemoryTreeVersionCreation = Omit<MemoryTreeVersionCreation, 'source'> & {
  source:
    | Extract<MemoryTreeVersionCreation['source'], { kind: 'learning' }>
    | Extract<MemoryTreeVersionCreation['source'], { kind: 'reorganization' }>
    | ManualVersionSource
}

async function inTransaction<T>(
  pool: Pool,
  operation: (client: PoolClient) => Promise<T>
): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const result = await operation(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

export interface MemoryCatalogStore {
  readonly queries: MemoryCatalogQueries
  initialize(): Promise<void>
  close(): Promise<void>
  reserveExtractionPublication(intent: ExtractionPublicationIntent): Promise<ExtractionPublication>
  confirmExtractionPublication(intent: ExtractionPublicationIntent): Promise<ExtractionPublication>
  listExtractionPublications(extractionId: string): Promise<ExtractionPublication[]>
  reserveVersionPublication(
    intent: AuthenticatedMemoryTreeVersionCreation
  ): Promise<VersionPublication>
  confirmVersionPublication(
    intent: AuthenticatedMemoryTreeVersionCreation
  ): Promise<VersionPublication>
  listVersionPublications(
    kind: 'learning' | 'reorganization' | 'manual',
    ownerId: string
  ): Promise<VersionPublication[]>
  abandonVersionPublications(input: AutomaticVersionPublicationOwner): Promise<VersionPublication[]>
  registerExtraction(input: ExtractionRegistration): Promise<boolean>
  changeMemoryTreeAutomation(
    targetState: 'enabled' | 'paused',
    input: AuthenticatedMemoryTreeAutomationOperation
  ): Promise<MemoryTreeAutomationOperationResult>
  getLearningInput(limit: number): Promise<LearningInput | null>
  createMemoryTreeVersion(
    input: AuthenticatedMemoryTreeVersionCreation
  ): Promise<MemoryTreeVersionCreationResult>
  restoreMemoryTree(
    input: AuthenticatedMemoryTreeRestoreOperation
  ): Promise<MemoryTreeRestoreOperationResult>
}

export class ExtractionConflictError extends Error {}

export class MemoryTreeVersionConflictError extends Error {}

export class MemoryTreeAutomationConflictError extends Error {}

export class AutomationPausedError extends Error {}

export class PublicationAbandonedError extends MemoryTreeVersionConflictError {}

/** Owns the pool lifecycle, publication ledgers, and atomic catalog transitions.
 * Read-only views live in queries; learning input retains its transaction here. */
export class PostgresMemoryCatalogStore implements MemoryCatalogStore {
  readonly #pool: Pool
  readonly queries: MemoryCatalogQueries

  constructor(connectionString: string, pool?: Pool) {
    this.#pool = pool ?? new Pool({ connectionString })
    // Idle client failures have no query promise to reject; keep the service alive and report them.
    this.#pool.on('error', (error: Error) => {
      console.error('memory_catalog_pool_idle_client_error', error.message)
    })
    this.queries = new PostgresMemoryCatalogQueries(this.#pool)
  }

  async initialize(): Promise<void> {
    await applySchemaVersions(this.#pool)
  }

  async close(): Promise<void> {
    await this.#pool.end()
  }

  async reserveExtractionPublication(
    intent: ExtractionPublicationIntent
  ): Promise<ExtractionPublication> {
    return await inTransaction(this.#pool, async (client) => {
      const identity = [
        intent.registration.extraction_id,
        intent.registration.trajectory_reference.digest
      ]
      const result = await client.query<ExtractionPublication & { identical: boolean }>(
        `INSERT INTO extraction_publications (extraction_id, digest, intent)
         VALUES ($1, $2, $3)
         ON CONFLICT (extraction_id, digest) DO SELECT FOR UPDATE
         RETURNING intent, status, intent = $3::jsonb AS identical`,
        [...identity, intent]
      )
      const row = result.rows[0]!
      if (!row.identical) {
        throw new ExtractionConflictError('Extraction publication intent changed.')
      }
      return { intent: row.intent, status: row.status }
    })
  }

  async confirmExtractionPublication(
    intent: ExtractionPublicationIntent
  ): Promise<ExtractionPublication> {
    const result = await this.#pool.query<ExtractionPublication>(
      `UPDATE extraction_publications SET status = CASE WHEN status = 'selected' THEN status ELSE 'present' END
       WHERE extraction_id = $1 AND digest = $2 AND intent = $3::jsonb RETURNING intent, status`,
      [intent.registration.extraction_id, intent.registration.trajectory_reference.digest, intent]
    )
    if (!result.rows[0]) {
      throw new ExtractionConflictError('Matching extraction publication reservation is required.')
    }
    return result.rows[0]
  }

  async listExtractionPublications(extractionId: string): Promise<ExtractionPublication[]> {
    const result = await this.#pool.query<ExtractionPublication>(
      `SELECT intent, status FROM extraction_publications WHERE extraction_id = $1
       ORDER BY (status = 'selected') DESC, created_at, digest`,
      [extractionId]
    )
    return result.rows
  }

  async reserveVersionPublication(
    intent: AuthenticatedMemoryTreeVersionCreation
  ): Promise<VersionPublication> {
    return await inTransaction(this.#pool, async (client) => {
      const identity = versionPublicationIdentity(intent)
      const result = await client.query<{
        intent: AuthenticatedMemoryTreeVersionCreation
        status: VersionPublication['status']
        identical: boolean
      }>(
        `INSERT INTO memory_version_publications
         (source_kind, operation_id, tree_digest, trajectory_digest, intent)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (source_kind, operation_id, tree_digest, trajectory_digest) DO SELECT FOR UPDATE
         RETURNING intent, status, intent = $5::jsonb AS identical`,
        [...identity, intent]
      )
      const row = result.rows[0]!
      if (!row.identical) {
        throw new MemoryTreeVersionConflictError('Version publication intent changed.')
      }
      return projectVersionPublication(row)
    })
  }

  async confirmVersionPublication(
    intent: AuthenticatedMemoryTreeVersionCreation
  ): Promise<VersionPublication> {
    const result = await this.#pool.query<VersionPublicationRow>(
      `UPDATE memory_version_publications
       -- Both CASEs read the row before this UPDATE, so only a reserved -> present move counts.
       SET status_changed_at = CASE WHEN status = 'reserved' THEN clock_timestamp() ELSE status_changed_at END,
           status = CASE WHEN status IN ('selected', 'abandoned') THEN status ELSE 'present' END
       WHERE source_kind = $1 AND operation_id = $2 AND tree_digest = $3 AND trajectory_digest = $4 AND intent = $5::jsonb
       RETURNING intent, status`,
      [...versionPublicationIdentity(intent), intent]
    )
    if (!result.rows[0]) {
      throw new MemoryTreeVersionConflictError(
        'Matching version publication reservation is required.'
      )
    }
    return projectVersionPublication(result.rows[0])
  }

  async listVersionPublications(
    kind: 'learning' | 'reorganization' | 'manual',
    ownerId: string
  ): Promise<VersionPublication[]> {
    const result = await this.#pool.query<VersionPublicationRow>(
      `SELECT intent, status FROM memory_version_publications WHERE source_kind = $1 AND operation_id = $2
       ORDER BY (status = 'selected') DESC, created_at, tree_digest, trajectory_digest`,
      [kind, ownerId]
    )
    return result.rows.map(projectVersionPublication)
  }

  async abandonVersionPublications(
    input: AutomaticVersionPublicationOwner
  ): Promise<VersionPublication[]> {
    return await inTransaction(this.#pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `version:${input.operation_id}`
      ])
      const abandoned = await abandonUnselectedVersionPublications(
        client,
        versionOwner(input),
        'worker_cleanup'
      )
      return abandoned.map(projectVersionPublication)
    })
  }

  async registerExtraction(input: ExtractionRegistration): Promise<boolean> {
    return await inTransaction(this.#pool, async (client) => {
      // Serialize candidates by owner even before an authoritative extraction row exists.
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `extraction:${input.extraction_id}`
      ])
      await selectExtractionPublication(client, input)
      const inserted = await insertOrReplayExtraction(client, input)
      if (!inserted) {
        return false
      }

      for (const observation of input.observations) {
        const insertedObservation = await client.query(
          `INSERT INTO observations (observation_id, extraction_id, body_markdown)
           VALUES ($1, $2, $3) ON CONFLICT (observation_id) DO NOTHING`,
          [observation.observation_id, input.extraction_id, observation.body_markdown]
        )
        if (insertedObservation.rowCount !== 1) {
          throw new ExtractionConflictError(
            `Observation ID is already occupied: ${observation.observation_id}`
          )
        }
      }
      return true
    })
  }

  async changeMemoryTreeAutomation(
    targetState: 'enabled' | 'paused',
    input: AuthenticatedMemoryTreeAutomationOperation
  ): Promise<MemoryTreeAutomationOperationResult> {
    return await inTransaction(this.#pool, async (client) => {
      // Lock before looking for a replay. A retry that overlaps the first attempt would otherwise
      // miss the replay row, wait here, and then report a version conflict for an operation
      // that succeeded.
      const current = await client.query<{
        state: 'enabled' | 'paused'
        version: string
      }>(
        `SELECT state, version FROM memory_tree_automation
         WHERE singleton = TRUE FOR UPDATE`
      )
      const replay = await client.query<{
        identical: boolean
        resulting_state: 'enabled' | 'paused'
        resulting_version: string
        actor: Actor
        changed_at: Date
      }>(
        `SELECT target_state = $2 AND expected_version = $3 AND
                actor = $4::jsonb AS identical,
                target_state AS resulting_state, expected_version + 1 AS resulting_version,
                actor, changed_at
         FROM memory_tree_automation_operations WHERE operation_id = $1`,
        [input.operation_id, targetState, input.expected_version, JSON.stringify(input.actor)]
      )
      const existing = replay.rows[0]
      if (existing !== undefined) {
        if (!existing.identical) {
          throw new MemoryTreeAutomationConflictError(
            'Automation operation id already exists with different content.'
          )
        }
        return {
          created: false,
          automation: {
            state: existing.resulting_state,
            version: Number(existing.resulting_version),
            changed_by: existing.actor,
            changed_at: existing.changed_at.toISOString()
          }
        }
      }

      const row = current.rows[0]
      if (row === undefined) {
        throw new Error('Memory-tree automation row is missing.')
      }
      if (Number(row.version) !== input.expected_version) {
        throw new MemoryTreeAutomationConflictError(
          `Memory-tree automation version no longer matches ${input.expected_version}.`
        )
      }
      const expectedState = targetState === 'paused' ? 'enabled' : 'paused'
      if (row.state !== expectedState) {
        throw new MemoryTreeAutomationConflictError(
          `Memory-tree automation cannot transition from ${row.state} to ${targetState}.`
        )
      }
      const changed = await client.query<{
        state: 'enabled' | 'paused'
        version: string
        changed_by: Actor
        changed_at: Date
      }>(
        `UPDATE memory_tree_automation
         SET state = $1, version = version+1, changed_by = $2,
             changed_at = clock_timestamp()
         WHERE singleton = TRUE
         RETURNING state, version, changed_by, changed_at`,
        [targetState, input.actor]
      )
      const control = changed.rows[0]
      if (control === undefined) {
        throw new Error('Memory-tree automation update returned no row.')
      }
      await client.query(
        `INSERT INTO memory_tree_automation_operations (
           operation_id, target_state, expected_version, actor, changed_at
         ) VALUES ($1, $2, $3, $4, $5)`,
        [input.operation_id, targetState, input.expected_version, input.actor, control.changed_at]
      )
      return {
        created: true,
        automation: {
          state: control.state,
          version: Number(control.version),
          changed_by: control.changed_by,
          changed_at: control.changed_at.toISOString()
        }
      }
    })
  }

  async getLearningInput(limit: number): Promise<LearningInput | null> {
    return await inTransaction(this.#pool, async (client) => {
      const observations = await client.query<{
        observation_id: string
        body_markdown: string
      }>(
        `SELECT observation_id, body_markdown
         FROM observations
         WHERE consumed_version IS NULL
         ORDER BY created_at, observation_id LIMIT $1`,
        [limit]
      )
      if (observations.rowCount === 0) {
        return null
      }
      const active = await client.query<{
        version: string
        memory_tree_reference: ArtifactReference | null
      }>(`SELECT state.active_version AS version, version.memory_tree_reference
          FROM memory_tree_state state
          LEFT JOIN memory_tree_versions version
            ON version.version = state.active_version
          WHERE state.singleton = TRUE`)
      const row = active.rows[0]
      if (row === undefined) {
        throw new Error('Memory tree state row is missing.')
      }
      return {
        expected_active_version: Number(row.version),
        active_memory_tree_reference: row.memory_tree_reference,
        observations: observations.rows
      }
    })
  }

  async createMemoryTreeVersion(
    input: AuthenticatedMemoryTreeVersionCreation
  ): Promise<MemoryTreeVersionCreationResult> {
    const result = await inTransaction(this.#pool, async (client) => {
      const source = input.source
      // Competing candidates must observe the winner before trying to select themselves.
      await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
        `version:${source.operation_id}`
      ])
      await requireConfirmedVersionPublication(client, input)
      const existing = await findVersionReplay(client, input)
      if (existing !== undefined) {
        if (!existing.identical) {
          throw new MemoryTreeVersionConflictError(
            'Version operation id already exists with different content.'
          )
        }
        return {
          created: false,
          version: Number(existing.version),
          source: versionOwner(source)
        }
      }

      if (source.kind === 'learning' || source.kind === 'reorganization') {
        const control = await client.query<{ state: 'enabled' | 'paused' }>(
          `SELECT state FROM memory_tree_automation
           WHERE singleton = TRUE FOR UPDATE`
        )
        if (control.rows[0]?.state !== 'enabled') {
          await abandonUnselectedVersionPublications(
            client,
            versionOwner(source),
            'automation_paused'
          )
          return null
        }
      }

      await client.query(
        `UPDATE memory_version_publications SET status = 'selected', status_changed_at = clock_timestamp()
        WHERE source_kind = $1 AND operation_id = $2 AND tree_digest = $3 AND trajectory_digest = $4`,
        versionPublicationIdentity(input)
      )
      const active = await client.query<{ version: string }>(
        `SELECT active_version AS version FROM memory_tree_state
         WHERE singleton = TRUE FOR UPDATE`
      )
      if (Number(active.rows[0]?.version) !== input.expected_active_version) {
        throw new MemoryTreeVersionConflictError(
          `Active version no longer matches expected active version ${input.expected_active_version}.`
        )
      }
      if (source.kind === 'learning') {
        const selected = await client.query<{ observation_id: string }>(
          `SELECT observation_id FROM observations
           WHERE observation_id = ANY($1) AND consumed_version IS NULL FOR UPDATE`,
          [source.observation_ids]
        )
        if (
          selected.rowCount !== source.observation_ids.length ||
          !source.observation_ids.every((id) =>
            selected.rows.some((row) => row.observation_id === id)
          )
        ) {
          throw new MemoryTreeVersionConflictError(
            'One or more source observations are no longer pending.'
          )
        }
      }
      const nextVersion = await insertVersion(client, input)
      if (source.kind === 'learning') {
        await client.query(
          `UPDATE observations SET consumed_version = $1
           WHERE observation_id = ANY($2) AND consumed_version IS NULL`,
          [nextVersion, source.observation_ids]
        )
      }
      await client.query(
        `UPDATE memory_tree_state
         SET active_version = $1
         WHERE singleton = TRUE`,
        [nextVersion]
      )
      return {
        created: true,
        version: nextVersion,
        source: versionOwner(source)
      }
    })
    // Raise after committing abandonment so a lost response cannot revive this candidate.
    if (result === null) {
      throw new AutomationPausedError('Automatic memory-tree version commits are paused.')
    }
    return result
  }

  async restoreMemoryTree(
    input: AuthenticatedMemoryTreeRestoreOperation
  ): Promise<MemoryTreeRestoreOperationResult> {
    return await inTransaction(this.#pool, async (client) => {
      // Lock before looking for a replay, for the same reason as automation changes: an overlapping
      // retry must find the first attempt's ledger row rather than an advanced active version.
      const active = await client.query<{ version: string }>(
        `SELECT active_version AS version FROM memory_tree_state
         WHERE singleton = TRUE FOR UPDATE`
      )
      const replay = await client.query<{
        identical: boolean
        restored_version: string
      }>(
        `SELECT expected_active_version = $2 AND restored_version = $3 AND
                actor = $4::jsonb AS identical,
                restored_version
         FROM memory_tree_restore_operations WHERE operation_id = $1`,
        [
          input.operation_id,
          input.expected_active_version,
          input.restored_version,
          JSON.stringify(input.actor)
        ]
      )
      const existing = replay.rows[0]
      if (existing !== undefined) {
        if (!existing.identical) {
          throw new MemoryTreeVersionConflictError(
            'Restore operation id already exists with different content.'
          )
        }
        return {
          created: false,
          active_version: Number(existing.restored_version),
          operation_id: input.operation_id
        }
      }

      if (Number(active.rows[0]?.version) !== input.expected_active_version) {
        throw new MemoryTreeVersionConflictError(
          `Active version no longer matches expected active version ${input.expected_active_version}.`
        )
      }

      const target = await client.query(`SELECT 1 FROM memory_tree_versions WHERE version = $1`, [
        input.restored_version
      ])
      if (target.rowCount === 0) {
        throw new MemoryTreeVersionConflictError(
          `Restored version does not exist: ${input.restored_version}.`
        )
      }

      await client.query(
        `INSERT INTO memory_tree_restore_operations (
           operation_id, expected_active_version, restored_version, actor
         ) VALUES ($1, $2, $3, $4)`,
        [input.operation_id, input.expected_active_version, input.restored_version, input.actor]
      )
      await client.query(
        `UPDATE memory_tree_state
         SET active_version = $1
         WHERE singleton = TRUE`,
        [input.restored_version]
      )
      return {
        created: true,
        active_version: input.restored_version,
        operation_id: input.operation_id
      }
    })
  }
}

async function selectExtractionPublication(
  client: PoolClient,
  input: ExtractionRegistration
): Promise<void> {
  const selected = await client.query(
    `SELECT 1 FROM extraction_publications
    WHERE extraction_id = $1 AND status = 'selected' AND intent->'registration' <> $2::jsonb`,
    [input.extraction_id, input]
  )
  if (selected.rows[0]) {
    throw new ExtractionConflictError('A different extraction publication is already selected.')
  }
  const publication = await client.query<{ digest: string }>(
    `SELECT digest FROM extraction_publications WHERE extraction_id = $1
     AND intent->'registration' = $2::jsonb AND status IN ('present', 'selected') FOR UPDATE`,
    [input.extraction_id, input]
  )
  if (!publication.rows[0]) {
    throw new ExtractionConflictError('A confirmed extraction publication is required.')
  }
  await client.query(
    `UPDATE extraction_publications SET status = 'selected'
    WHERE extraction_id = $1 AND digest = $2`,
    [input.extraction_id, publication.rows[0].digest]
  )
}

const EXTRACTION_FIELDS = [
  'source_workflow',
  'source_run_id',
  'source_unit_id',
  'execution_archive_digest',
  'trajectory_reference'
] as const satisfies readonly (keyof Omit<
  ExtractionRegistration,
  'extraction_id' | 'observations'
>)[]
const EXTRACTION_COLUMNS = EXTRACTION_FIELDS.join(', ')
const EXTRACTION_PARAMS = EXTRACTION_FIELDS.map((_, index) => `$${index + 2}`).join(', ')

async function insertOrReplayExtraction(
  client: PoolClient,
  input: ExtractionRegistration
): Promise<boolean> {
  const values = [input.extraction_id, ...EXTRACTION_FIELDS.map((field) => input[field])]
  const inserted = await client.query(
    `INSERT INTO extractions (extraction_id, ${EXTRACTION_COLUMNS})
     VALUES ($1, ${EXTRACTION_PARAMS})
     ON CONFLICT (extraction_id) DO NOTHING`,
    values
  )
  if (inserted.rowCount === 1) {
    return true
  }

  const observationsParam = `$${values.length + 1}`
  const existing = await client.query<{ identical: boolean }>(
    `SELECT (${EXTRACTION_COLUMNS}) = (${EXTRACTION_PARAMS}) AND
            ARRAY(
              SELECT jsonb_build_object('observation_id', observation_id, 'body_markdown', body_markdown)
              FROM observations WHERE extraction_id = $1 ORDER BY observation_id
            ) = ARRAY(
              SELECT value FROM jsonb_array_elements(${observationsParam}::jsonb)
              ORDER BY value->>'observation_id'
            ) AS identical
     FROM extractions extraction
     WHERE extraction.extraction_id = $1`,
    [...values, JSON.stringify(input.observations)]
  )
  if (existing.rows[0]?.identical !== true) {
    throw new ExtractionConflictError(
      `Extraction id already exists with different content: ${input.extraction_id}`
    )
  }
  return false
}

// The operation lock serializes competing selections. Preserve the distinction between a
// permanently abandoned candidate and one whose upload has not yet been confirmed.
async function requireConfirmedVersionPublication(
  client: PoolClient,
  input: AuthenticatedMemoryTreeVersionCreation
): Promise<void> {
  const selected = await client.query(
    `SELECT 1 FROM memory_version_publications
    WHERE operation_id = $1 AND status = 'selected' AND intent <> $2::jsonb`,
    [input.source.operation_id, input]
  )
  if (selected.rows[0]) {
    throw new MemoryTreeVersionConflictError('A different version publication is already selected.')
  }
  const candidate = await client.query<{
    status: VersionPublication['status']
  }>(
    `SELECT status FROM memory_version_publications
     WHERE source_kind = $1 AND operation_id = $2
       AND tree_digest = $3 AND trajectory_digest = $4 AND intent = $5::jsonb`,
    [...versionPublicationIdentity(input), input]
  )
  if (candidate.rows[0]?.status === 'abandoned') {
    throw new PublicationAbandonedError('Version publication has been abandoned.')
  }
  const publication = await client.query(
    `SELECT 1 FROM memory_version_publications WHERE source_kind = $1 AND operation_id = $2
     AND tree_digest = $3 AND trajectory_digest = $4 AND intent = $5::jsonb
     AND status IN ('present', 'selected') FOR UPDATE`,
    [...versionPublicationIdentity(input), input]
  )
  if (!publication.rows[0]) {
    throw new MemoryTreeVersionConflictError('A confirmed version publication is required.')
  }
}

// The caller holds the active-pointer lock. A restore can move that pointer backwards,
// so allocate from the immutable history, never from the active version.
async function insertVersion(
  client: PoolClient,
  input: AuthenticatedMemoryTreeVersionCreation
): Promise<number> {
  const { source } = input
  const next = await client.query<{ version: string }>(
    `SELECT coalesce(max(version), 0) + 1 AS version
     FROM memory_tree_versions`
  )
  const nextVersion = Number(next.rows[0]?.version)
  await client.query(
    `INSERT INTO memory_tree_versions (
       version, predecessor_version, memory_tree_reference, source_kind,
       operation_id, trajectory_reference, maintenance_report, actor
     ) VALUES ($1, nullif($2, 0), $3, $4, $5, $6, $7, $8)`,
    [
      nextVersion,
      input.expected_active_version,
      input.memory_tree_reference,
      source.kind,
      source.operation_id,
      source.kind === 'manual' ? null : source.trajectory_reference,
      source.kind === 'manual' ? null : source.maintenance_report,
      source.kind === 'manual' ? source.actor : null
    ]
  )
  return nextVersion
}

interface VersionReplay {
  version: string
  identical: boolean
}

// Check the stored version under the operation lock before applying today's automation
// or active-version constraints. A successful retry can outlive either precondition.
async function findVersionReplay(
  client: PoolClient,
  input: AuthenticatedMemoryTreeVersionCreation
): Promise<VersionReplay | undefined> {
  const { source } = input
  if (source.kind === 'learning') {
    const replay = await client.query<VersionReplay>(
      `SELECT version.version,
              version.predecessor_version IS NOT DISTINCT FROM nullif($2, 0) AND
              version.memory_tree_reference = $3::jsonb AND
              version.trajectory_reference = $4::jsonb AND
              version.maintenance_report = $6::jsonb AND
              coalesce(array_agg(observation.observation_id ORDER BY observation.observation_id)
                FILTER (WHERE observation.observation_id IS NOT NULL), '{}') = array_sort($5::text[])
                AS identical
       FROM memory_tree_versions version
       LEFT JOIN observations observation
         ON observation.consumed_version = version.version
       WHERE version.source_kind = 'learning' AND version.operation_id = $1
       GROUP BY version.version`,
      [
        source.operation_id,
        input.expected_active_version,
        JSON.stringify(input.memory_tree_reference),
        JSON.stringify(source.trajectory_reference),
        source.observation_ids,
        JSON.stringify(source.maintenance_report)
      ]
    )
    return replay.rows[0]
  } else if (source.kind === 'reorganization') {
    const replay = await client.query<VersionReplay>(
      `SELECT version.version,
              version.predecessor_version IS NOT DISTINCT FROM nullif($2, 0) AND
              version.memory_tree_reference = $3::jsonb AND
              version.trajectory_reference = $4::jsonb AND
              version.maintenance_report = $5::jsonb
                AS identical
       FROM memory_tree_versions version
       WHERE version.source_kind = 'reorganization' AND version.operation_id = $1`,
      [
        source.operation_id,
        input.expected_active_version,
        JSON.stringify(input.memory_tree_reference),
        JSON.stringify(source.trajectory_reference),
        JSON.stringify(source.maintenance_report)
      ]
    )
    return replay.rows[0]
  } else {
    const replay = await client.query<VersionReplay>(
      `SELECT version.version,
              version.predecessor_version IS NOT DISTINCT FROM nullif($2, 0) AND
              version.memory_tree_reference = $3::jsonb AND
              version.actor = $4::jsonb AS identical
       FROM memory_tree_versions version
       WHERE version.source_kind = 'manual' AND version.operation_id = $1`,
      [
        source.operation_id,
        input.expected_active_version,
        JSON.stringify(input.memory_tree_reference),
        JSON.stringify(source.actor)
      ]
    )
    return replay.rows[0]
  }
}

type VersionPublicationRow = {
  intent: AuthenticatedMemoryTreeVersionCreation
  status: VersionPublication['status']
}

type VersionOwner<Kind extends string = string> = {
  kind: Kind
  operation_id: string
}

/** The `(kind, operation_id)` pair that owns a version publication, without the source's other
 * fields: a learning or reorganization source also carries its trajectory, which must not leak
 * into an owner-scoped write or a manual projection. */
function versionOwner<Kind extends string>(source: VersionOwner<Kind>): VersionOwner<Kind> {
  return { kind: source.kind, operation_id: source.operation_id }
}

/** Abandon an automatic operation's unselected version candidates. The caller holds the
 * operation's advisory lock, so a commit and an abandonment cannot both claim the same candidate.
 * Only `reserved` and `present` can be abandoned: a selected candidate is already committed, and an
 * abandoned one stays abandoned. */
async function abandonUnselectedVersionPublications(
  client: PoolClient,
  owner: VersionOwner,
  reason: 'worker_cleanup' | 'automation_paused'
): Promise<VersionPublicationRow[]> {
  const result = await client.query<VersionPublicationRow>(
    `UPDATE memory_version_publications
     SET status = 'abandoned', abandon_reason = $3, status_changed_at = clock_timestamp()
     WHERE source_kind = $1 AND operation_id = $2 AND status IN ('reserved', 'present')
     RETURNING intent, status`,
    [owner.kind, owner.operation_id, reason]
  )
  return result.rows
}

function versionPublicationIdentity(
  input: AuthenticatedMemoryTreeVersionCreation
): [sourceKind: string, operationId: string, treeDigest: string, trajectoryDigest: string] {
  return [
    input.source.kind,
    input.source.operation_id,
    input.memory_tree_reference.digest,
    input.source.kind === 'manual' ? '' : input.source.trajectory_reference.digest
  ]
}

function projectVersionPublication(row: VersionPublicationRow): VersionPublication {
  const { source, ...rest } = row.intent
  return {
    status: row.status,
    intent: {
      ...rest,
      source: source.kind === 'manual' ? versionOwner(source) : source
    }
  }
}

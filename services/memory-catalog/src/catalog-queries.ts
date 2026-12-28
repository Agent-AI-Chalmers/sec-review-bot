import { readFileSync } from 'node:fs'

import type { Pool } from 'pg'

import type {
  Actor,
  ArtifactReference,
  MaintenanceReport,
  CatalogOverview,
  ExtractionList,
  ExtractionRecord,
  MemoryTreeAutomation,
  MemoryTree,
  MemoryTreeVersion,
  MemoryTreeVersionList,
  ObservationBacklog,
  ObservationList
} from './contract-types.generated.js'

type CatalogOverviewRange = '30d' | '90d' | 'all'

export interface ExtractionListFilters {
  sourceWorkflow?: string
  sourceRunId?: string
  hasObservation?: boolean
}

export interface ObservationListFilters {
  status?: 'pending' | 'consumed'
  consumedVersion?: number
}

export interface MemoryCatalogQueries {
  getExtraction(extractionId: string): Promise<ExtractionRecord | undefined>
  listExtractions(
    cursor: string | undefined,
    limit: number,
    filters: ExtractionListFilters
  ): Promise<ExtractionList>
  listObservations(
    cursor: string | undefined,
    limit: number,
    filters: ObservationListFilters
  ): Promise<ObservationList>
  getObservationBacklog(): Promise<ObservationBacklog>
  getCatalogOverview(range: CatalogOverviewRange): Promise<CatalogOverview>
  getMemoryTreeAutomation(): Promise<MemoryTreeAutomation>
  getMemoryTree(): Promise<MemoryTree>
  getMemoryTreeVersion(version: number): Promise<MemoryTreeVersion | undefined>
  listMemoryTreeVersions(
    beforeVersion: number | undefined,
    limit: number
  ): Promise<MemoryTreeVersionList>
}

export class InvalidCatalogCursorError extends Error {
  readonly statusCode = 400
}

interface CatalogCursor {
  createdAt: string
  rowId: string
}

export interface AutomationRow {
  state: MemoryTreeAutomation['state']
  version: string
  changed_by: Actor
  changed_at: Date
}

export function projectAutomation(row: AutomationRow): MemoryTreeAutomation {
  return {
    state: row.state,
    version: Number(row.version),
    changed_by: row.changed_by,
    changed_at: row.changed_at.toISOString()
  }
}

type ExtractionRow = Omit<ExtractionRecord, 'created_at'> & { created_at: Date }

const EXTRACTION_COLUMNS = `extraction.extraction_id, extraction.source_workflow,
  extraction.source_run_id, extraction.source_unit_id,
  extraction.execution_archive_digest, extraction.trajectory_reference,
  coalesce((SELECT jsonb_agg(jsonb_build_object('observation_id', observation_id,
    'body_markdown', body_markdown) ORDER BY observation_id)
    FROM observations WHERE extraction_id = extraction.extraction_id), '[]'::jsonb) AS observations,
  extraction.created_at`

// Version reads and replay checks must use the same database ordering.
export const VERSION_OBSERVATION_IDS = `ARRAY(
  SELECT observation_id FROM observations
  WHERE consumed_version = v.version ORDER BY observation_id
)`

export const ACTIVE_MEMORY_TREE = `SELECT state.active_version AS version, version.memory_tree_reference
FROM memory_tree_state state
LEFT JOIN memory_tree_versions version ON version.version = state.active_version
WHERE state.singleton = TRUE`

const LIST_OBSERVATIONS = readFileSync(
  new URL('./sql/queries/list-observations.sql', import.meta.url),
  'utf8'
)

const OVERVIEW = readFileSync(
  new URL('./sql/queries/catalog-overview.sql', import.meta.url),
  'utf8'
)

const VERSION_SELECT = `SELECT v.version, v.predecessor_version, v.source_kind,
       v.operation_id, v.trajectory_reference, v.maintenance_report, v.actor,
       ${VERSION_OBSERVATION_IDS} AS observation_ids,
       v.memory_tree_reference, v.created_at
FROM memory_tree_versions v`

interface VersionRow {
  version: string
  predecessor_version: string | null
  source_kind: 'learning' | 'reorganization' | 'manual'
  operation_id: string
  observation_ids: string[]
  trajectory_reference: ArtifactReference | null
  maintenance_report: MaintenanceReport | null
  actor: Actor | null
  memory_tree_reference: ArtifactReference
  created_at: Date
}

function encodeCursor(cursor: CatalogCursor) {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url')
}

function decodeCursor(value: string | undefined): CatalogCursor | undefined {
  if (value === undefined) {
    return undefined
  }
  try {
    const decoded: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (
      typeof decoded !== 'object' ||
      decoded === null ||
      Object.keys(decoded).length !== 2 ||
      !('createdAt' in decoded) ||
      typeof decoded.createdAt !== 'string' ||
      Number.isNaN(Date.parse(decoded.createdAt)) ||
      !('rowId' in decoded) ||
      typeof decoded.rowId !== 'string' ||
      decoded.rowId.length === 0
    ) {
      throw new Error('invalid shape')
    }
    return {
      createdAt: decoded.createdAt,
      rowId: decoded.rowId
    }
  } catch {
    throw new InvalidCatalogCursorError('Invalid catalog pagination cursor.')
  }
}

/** Read-only catalog views, cursor pagination, and database-to-contract projections. */
export class PostgresMemoryCatalogQueries implements MemoryCatalogQueries {
  constructor(private readonly pool: Pick<Pool, 'query'>) {}

  async getExtraction(extractionId: string): Promise<ExtractionRecord | undefined> {
    const result = await this.pool.query<ExtractionRow>(
      `SELECT ${EXTRACTION_COLUMNS}
       FROM extractions extraction
       WHERE extraction.extraction_id = $1`,
      [extractionId]
    )
    const row = result.rows[0]
    return row ? projectExtraction(row) : undefined
  }

  async listExtractions(
    cursorValue: string | undefined,
    limit: number,
    filters: ExtractionListFilters
  ): Promise<ExtractionList> {
    const cursor = decodeCursor(cursorValue)
    const result = await this.pool.query<ExtractionRow & { cursor_created_at: string }>(
      `SELECT ${EXTRACTION_COLUMNS}, extraction.created_at::text AS cursor_created_at
       FROM extractions extraction
       WHERE ($1::timestamptz IS NULL OR
                (extraction.created_at, extraction.extraction_id) < ($1, $2))
         AND ($3::text IS NULL OR extraction.source_workflow = $3)
         AND ($4::text IS NULL OR extraction.source_run_id = $4)
         AND ($5::boolean IS NULL OR (EXISTS (SELECT 1 FROM observations WHERE extraction_id = extraction.extraction_id)) = $5)
       ORDER BY extraction.created_at DESC, extraction.extraction_id DESC
       LIMIT $6`,
      [
        cursor?.createdAt ?? null,
        cursor?.rowId ?? null,
        filters.sourceWorkflow ?? null,
        filters.sourceRunId ?? null,
        filters.hasObservation ?? null,
        limit + 1
      ]
    )
    const rows = result.rows.slice(0, limit)
    const last = rows.at(-1)
    return {
      extractions: rows.map(projectExtraction),
      next_cursor:
        result.rows.length > limit && last !== undefined
          ? encodeCursor({ createdAt: last.cursor_created_at, rowId: last.extraction_id })
          : null
    }
  }

  async listObservations(
    cursorValue: string | undefined,
    limit: number,
    filters: ObservationListFilters
  ): Promise<ObservationList> {
    const cursor = decodeCursor(cursorValue)
    const result = await this.pool.query<{
      observation_id: string
      extraction_id: string
      source_run_id: string
      source_unit_id: string
      body_markdown: string
      consumed_version: string | null
      created_at: Date
      cursor_created_at: string
    }>(LIST_OBSERVATIONS, [
      cursor?.createdAt ?? null,
      cursor?.rowId ?? null,
      filters.status ?? null,
      filters.consumedVersion ?? null,
      limit + 1
    ])
    const rows = result.rows.slice(0, limit)
    const last = rows.at(-1)
    return {
      observations: rows.map((row) => ({
        observation_id: row.observation_id,
        extraction_id: row.extraction_id,
        source_run_id: row.source_run_id,
        source_unit_id: row.source_unit_id,
        body_markdown: row.body_markdown,
        consumed_version: row.consumed_version === null ? null : Number(row.consumed_version),
        created_at: row.created_at.toISOString()
      })),
      next_cursor:
        result.rows.length > limit && last !== undefined
          ? encodeCursor({ createdAt: last.cursor_created_at, rowId: last.observation_id })
          : null
    }
  }

  async getObservationBacklog(): Promise<ObservationBacklog> {
    const result = await this.pool.query<{
      pending_count: string
      oldest_pending_created_at: Date | null
    }>(`SELECT count(*) AS pending_count,
               min(created_at) AS oldest_pending_created_at
        FROM observations WHERE consumed_version IS NULL`)
    const row = result.rows[0]
    if (row === undefined) {
      throw new Error('Observation backlog query returned no row.')
    }
    return {
      pending_count: Number(row.pending_count),
      oldest_pending_created_at: row.oldest_pending_created_at?.toISOString() ?? null
    }
  }

  async getCatalogOverview(range: CatalogOverviewRange): Promise<CatalogOverview> {
    // Use one statement so a concurrent registration cannot appear in only part of the overview.
    // Only the trend is bounded. A null lookback starts at the first extraction's UTC month.
    const granularity = range === 'all' ? 'month' : 'day'
    const lookbackDays = range === 'all' ? null : range === '30d' ? 29 : 89
    const result = await this.pool.query<Omit<CatalogOverview, 'trend_granularity'>>(OVERVIEW, [
      granularity,
      lookbackDays
    ])
    const overview = result.rows[0]
    if (!overview) {
      throw new Error('Catalog overview query returned no row.')
    }
    return { ...overview, trend_granularity: granularity }
  }

  async getMemoryTreeAutomation(): Promise<MemoryTreeAutomation> {
    const result = await this.pool.query<AutomationRow>(
      `SELECT state, version, changed_by, changed_at
       FROM memory_tree_automation WHERE singleton = TRUE`
    )
    const row = result.rows[0]
    if (row === undefined) {
      throw new Error('Memory-tree automation row is missing.')
    }
    return projectAutomation(row)
  }

  async getMemoryTree(): Promise<MemoryTree> {
    const result = await this.pool.query<{
      version: string
      memory_tree_reference: ArtifactReference | null
    }>(ACTIVE_MEMORY_TREE)
    const row = result.rows[0]
    if (!row) {
      throw new Error('Memory tree state row is missing.')
    }
    return { version: Number(row.version), memory_tree_reference: row.memory_tree_reference }
  }

  async getMemoryTreeVersion(version: number): Promise<MemoryTreeVersion | undefined> {
    const result = await this.pool.query<VersionRow>(
      `${VERSION_SELECT}
       WHERE v.version = $1`,
      [version]
    )
    const row = result.rows[0]
    return row ? projectVersion(row) : undefined
  }

  async listMemoryTreeVersions(
    beforeVersion: number | undefined,
    limit: number
  ): Promise<MemoryTreeVersionList> {
    const result = await this.pool.query<VersionRow>(
      `${VERSION_SELECT}
       WHERE ($1::bigint IS NULL OR v.version < $1)
       ORDER BY v.version DESC LIMIT $2`,
      [beforeVersion ?? null, limit + 1]
    )
    const rows = result.rows.slice(0, limit)
    const last = rows.at(-1)
    return {
      versions: rows.map(projectVersion),
      next_before_version:
        result.rows.length > limit && last !== undefined ? Number(last.version) : null
    }
  }
}

function projectExtraction(row: ExtractionRow): ExtractionRecord {
  return {
    extraction_id: row.extraction_id,
    source_workflow: row.source_workflow,
    source_run_id: row.source_run_id,
    source_unit_id: row.source_unit_id,
    execution_archive_digest: row.execution_archive_digest,
    trajectory_reference: row.trajectory_reference,
    observations: row.observations,
    created_at: row.created_at.toISOString()
  }
}

function projectVersion(row: VersionRow): MemoryTreeVersion {
  const source =
    row.source_kind === 'learning'
      ? {
          kind: 'learning' as const,
          operation_id: row.operation_id,
          observation_ids: row.observation_ids,
          trajectory_reference: requireValue(row.trajectory_reference, 'trajectory_reference'),
          maintenance_report: requireValue(row.maintenance_report, 'maintenance_report')
        }
      : row.source_kind === 'reorganization'
        ? {
            kind: 'reorganization' as const,
            operation_id: row.operation_id,
            trajectory_reference: requireValue(row.trajectory_reference, 'trajectory_reference'),
            maintenance_report: requireValue(row.maintenance_report, 'maintenance_report')
          }
        : {
            kind: 'manual' as const,
            operation_id: row.operation_id,
            actor: requireValue(row.actor, 'actor')
          }
  return {
    version: Number(row.version),
    predecessor_version: row.predecessor_version === null ? null : Number(row.predecessor_version),
    memory_tree_reference: row.memory_tree_reference,
    source,
    created_at: row.created_at.toISOString()
  }
}

function requireValue<T>(value: T | null, field: string): T {
  if (value === null) {
    throw new Error(`Memory version is missing source field: ${field}.`)
  }
  return value
}

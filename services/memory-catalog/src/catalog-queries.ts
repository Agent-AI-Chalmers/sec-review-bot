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

const VERSION_SELECT = `SELECT version.version, version.predecessor_version, version.source_kind,
       version.operation_id, version.trajectory_reference,
       version.maintenance_report, version.actor,
       coalesce(array_agg(observation.observation_id ORDER BY observation.observation_id)
         FILTER (WHERE observation.observation_id IS NOT NULL), '{}') AS observation_ids,
       version.memory_tree_reference, version.created_at
FROM memory_tree_versions version
LEFT JOIN observations observation
  ON observation.consumed_version = version.version`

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
    }>(
      `SELECT observation.observation_id, observation.extraction_id, extraction.source_run_id,
              extraction.source_unit_id,
              observation.body_markdown,
              observation.consumed_version, observation.created_at,
              observation.created_at::text AS cursor_created_at
       FROM observations observation
       JOIN extractions extraction USING (extraction_id)
       WHERE ($1::timestamptz IS NULL OR
                (observation.created_at, observation.observation_id) < ($1, $2))
         AND ($3::text IS NULL OR
              ($3 = 'pending' AND observation.consumed_version IS NULL) OR
              ($3 = 'consumed' AND observation.consumed_version IS NOT NULL))
         AND ($4::bigint IS NULL OR observation.consumed_version = $4)
       ORDER BY observation.created_at DESC, observation.observation_id DESC
       LIMIT $5`,
      [
        cursor?.createdAt ?? null,
        cursor?.rowId ?? null,
        filters.status ?? null,
        filters.consumedVersion ?? null,
        limit + 1
      ]
    )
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
    // Totals and workflow counts cover all history. Only the trend uses the requested range.
    const [totals, workflows, trend] = await Promise.all([
      this.overviewTotals(),
      this.overviewWorkflows(),
      this.overviewTrend(range)
    ])
    return { totals, workflows, ...trend }
  }

  private async overviewTotals(): Promise<CatalogOverview['totals']> {
    const result = await this.pool.query<{
      completed_extraction_count: string
      extracted_unit_count: string
      units_with_observation_count: string
      units_without_observation_count: string
      observation_count: string
      pending_observation_count: string
      consumed_observation_count: string
    }>(
      `WITH unit_outcomes AS (
         SELECT extraction.source_run_id, extraction.source_unit_id,
                bool_or(observation.extraction_id IS NOT NULL) AS has_observation
         FROM extractions extraction
         LEFT JOIN observations observation USING (extraction_id)
         GROUP BY extraction.source_run_id, extraction.source_unit_id
       )
       SELECT (SELECT count(*) FROM extractions) AS completed_extraction_count,
              count(*) AS extracted_unit_count,
              count(*) FILTER (WHERE has_observation) AS units_with_observation_count,
              count(*) FILTER (WHERE NOT has_observation) AS units_without_observation_count,
              (SELECT count(*) FROM observations) AS observation_count,
              (SELECT count(*) FROM observations WHERE consumed_version IS NULL) AS pending_observation_count,
              (SELECT count(*) FROM observations WHERE consumed_version IS NOT NULL) AS consumed_observation_count
       FROM unit_outcomes`
    )
    const totals = result.rows[0]
    if (!totals) {
      throw new Error('Catalog overview totals query returned no row.')
    }
    return {
      completed_extraction_count: Number(totals.completed_extraction_count),
      extracted_unit_count: Number(totals.extracted_unit_count),
      units_with_observation_count: Number(totals.units_with_observation_count),
      units_without_observation_count: Number(totals.units_without_observation_count),
      observation_count: Number(totals.observation_count),
      pending_observation_count: Number(totals.pending_observation_count),
      consumed_observation_count: Number(totals.consumed_observation_count)
    }
  }

  private async overviewWorkflows(): Promise<CatalogOverview['workflows']> {
    const result = await this.pool.query<{
      source_workflow: string
      extracted_unit_count: string
      units_with_observation_count: string
      units_without_observation_count: string
    }>(
      `WITH unit_outcomes AS (
         SELECT extraction.source_workflow, extraction.source_run_id, extraction.source_unit_id,
                bool_or(observation.extraction_id IS NOT NULL) AS has_observation
         FROM extractions extraction
         LEFT JOIN observations observation USING (extraction_id)
         GROUP BY extraction.source_workflow, extraction.source_run_id, extraction.source_unit_id
       )
       SELECT source_workflow,
              count(*) AS extracted_unit_count,
              count(*) FILTER (WHERE has_observation) AS units_with_observation_count,
              count(*) FILTER (WHERE NOT has_observation) AS units_without_observation_count
       FROM unit_outcomes GROUP BY source_workflow
       ORDER BY extracted_unit_count DESC, source_workflow`
    )
    return result.rows.map((row) => ({
      source_workflow: row.source_workflow,
      extracted_unit_count: Number(row.extracted_unit_count),
      units_with_observation_count: Number(row.units_with_observation_count),
      units_without_observation_count: Number(row.units_without_observation_count)
    }))
  }

  private async overviewTrend(
    range: CatalogOverviewRange
  ): Promise<Pick<CatalogOverview, 'trend_granularity' | 'trend_points'>> {
    const granularity = range === 'all' ? 'month' : 'day'
    // Both endpoints count. A null lookback starts at the first extraction's UTC month.
    const lookbackDays = range === 'all' ? null : range === '30d' ? 29 : 89
    const result = await this.pool.query<{
      period_start: string
      extracted_unit_count: string
      units_with_observation_count: string
    }>(
      `WITH calendar AS (
         SELECT date_trunc($1, CURRENT_TIMESTAMP AT TIME ZONE 'UTC') AS current_period
       ), bounds AS (
         SELECT current_period,
                coalesce(current_period - $2::integer * INTERVAL '1 day',
                         (SELECT date_trunc('month', min(created_at) AT TIME ZONE 'UTC') FROM extractions),
                         current_period) AS first_period
         FROM calendar
       ), periods AS (
         SELECT generate_series(first_period, current_period,
                  CASE WHEN $1 = 'day' THEN INTERVAL '1 day' ELSE INTERVAL '1 month' END) AS period
         FROM bounds
       ), unit_outcomes AS (
         SELECT date_trunc($1, extraction.created_at AT TIME ZONE 'UTC') AS period,
                extraction.source_run_id, extraction.source_unit_id,
                bool_or(observation.extraction_id IS NOT NULL) AS has_observation
         FROM extractions extraction
         LEFT JOIN observations observation USING (extraction_id)
         CROSS JOIN bounds
         WHERE extraction.created_at >= (bounds.first_period AT TIME ZONE 'UTC')
         GROUP BY period, extraction.source_run_id, extraction.source_unit_id
       )
       SELECT periods.period::date::text AS period_start,
              count(unit_outcomes.source_unit_id) AS extracted_unit_count,
              count(*) FILTER (WHERE has_observation) AS units_with_observation_count
       FROM periods
       LEFT JOIN unit_outcomes USING (period)
       GROUP BY periods.period ORDER BY periods.period`,
      [granularity, lookbackDays]
    )
    return {
      trend_granularity: granularity,
      trend_points: result.rows.map((row) => ({
        period_start: row.period_start,
        extracted_unit_count: Number(row.extracted_unit_count),
        units_with_observation_count: Number(row.units_with_observation_count)
      }))
    }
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
    return await readActiveMemoryTree(this.pool)
  }

  async getMemoryTreeVersion(version: number): Promise<MemoryTreeVersion | undefined> {
    const result = await this.pool.query<VersionRow>(
      `${VERSION_SELECT}
       WHERE version.version = $1
       GROUP BY version.version`,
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
       WHERE ($1::bigint IS NULL OR version.version < $1)
       GROUP BY version.version
       ORDER BY version.version DESC LIMIT $2`,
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

export async function readActiveMemoryTree(client: Pick<Pool, 'query'>): Promise<MemoryTree> {
  const result = await client.query<{
    version: string
    memory_tree_reference: ArtifactReference | null
  }>(
    `SELECT state.active_version AS version, version.memory_tree_reference
     FROM memory_tree_state state
     LEFT JOIN memory_tree_versions version ON version.version = state.active_version
     WHERE state.singleton = TRUE`
  )
  const row = result.rows[0]
  if (row === undefined) {
    throw new Error('Memory tree state row is missing.')
  }
  return {
    version: Number(row.version),
    memory_tree_reference: row.memory_tree_reference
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

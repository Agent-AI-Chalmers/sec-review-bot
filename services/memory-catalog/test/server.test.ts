import { expect, test, vi, type TestContext } from 'vitest'

import type { MemoryCatalogQueries } from '../src/catalog-queries.ts'
import type { MemoryCatalogStore } from '../src/catalog-store.ts'
import {
  ExtractionConflictError,
  AutomationPausedError,
  MemoryTreeAutomationConflictError,
  PublicationAbandonedError,
  MemoryTreeVersionConflictError
} from '../src/catalog-store.ts'
import type { CatalogOverview, MemoryTreeVersionCreation } from '../src/contract-types.generated.ts'
import { createApp } from '../src/server.ts'
import { learningReport, reorganizationReport } from './maintenance-report.ts'

const auth = {
  workerToken: 'worker-secret',
  operatorToken: 'operator-secret'
}
const workerHeaders = { authorization: `Bearer ${auth.workerToken}` }
const operatorHeaders = { authorization: `Bearer ${auth.operatorToken}` }

const version = {
  version: 1,
  predecessor_version: null,
  memory_tree_reference: {
    uri: 's3://sec-review/memory/trees/1.tar.zst',
    digest: `sha256:${'a'.repeat(64)}`,
    media_type: 'application/tar+zstd',
    size_bytes: 42
  },
  source: {
    kind: 'learning' as const,
    operation_id: 'maintenance-1',
    observation_ids: ['obs.01_a-b:2'],
    trajectory_reference: {
      uri: 's3://sec-review/memory/trajectories/memory-maintainer/trajectory.v1.jsonl.zst',
      digest: `sha256:${'b'.repeat(64)}`,
      media_type: 'application/zstd',
      size_bytes: 21
    },
    maintenance_report: learningReport(['obs.01_a-b:2'])
  },
  created_at: '2026-10-23T00:00:00.000Z'
}

const extraction = {
  extraction_id: 'extraction-1',
  source_workflow: 'issue-review',
  source_run_id: 'run-1',
  source_unit_id: 'review',
  execution_archive_digest: `sha256:${'b'.repeat(64)}`,
  trajectory_reference: {
    uri: 's3://sec-review/memory/trajectories/memory-extractor/trajectory.v1.jsonl.zst',
    digest: `sha256:${'a'.repeat(64)}`,
    media_type: 'application/zstd',
    size_bytes: 42
  },
  observations: [{ observation_id: 'obs.01_a-b:2', body_markdown: 'Remember this.' }]
}

const operatorActor = { kind: 'service' as const, id: 'memory-catalog-operator' }
const versionInput = {
  expected_active_version: 0,
  memory_tree_reference: version.memory_tree_reference,
  source: version.source
}
const reorganization = {
  kind: 'reorganization' as const,
  operation_id: 'reorganize-1',
  trajectory_reference: version.source.trajectory_reference,
  maintenance_report: reorganizationReport
}
const manual = { kind: 'manual' as const, operation_id: 'edit-1' }
const recorded = { ...extraction, created_at: '2026-10-23T00:00:00.000Z' }
const versions = '/v1/memory-tree/versions'
const extractionPublications = '/v1/extractions/publications'

async function setup(t: TestContext) {
  function unexpected(): never {
    throw new Error('Unexpected catalog operation')
  }
  const store = {
    initialize: vi.fn<MemoryCatalogStore['initialize']>(unexpected),
    close: vi.fn<MemoryCatalogStore['close']>(unexpected),
    registerExtraction: vi.fn<MemoryCatalogStore['registerExtraction']>(unexpected),
    reserveExtractionPublication:
      vi.fn<MemoryCatalogStore['reserveExtractionPublication']>(unexpected),
    confirmExtractionPublication:
      vi.fn<MemoryCatalogStore['confirmExtractionPublication']>(unexpected),
    listExtractionPublications: vi.fn<MemoryCatalogStore['listExtractionPublications']>(unexpected),
    reserveVersionPublication: vi.fn<MemoryCatalogStore['reserveVersionPublication']>(unexpected),
    confirmVersionPublication: vi.fn<MemoryCatalogStore['confirmVersionPublication']>(unexpected),
    listVersionPublications: vi.fn<MemoryCatalogStore['listVersionPublications']>(unexpected),
    abandonVersionPublications: vi.fn<MemoryCatalogStore['abandonVersionPublications']>(unexpected),
    changeMemoryTreeAutomation: vi.fn<MemoryCatalogStore['changeMemoryTreeAutomation']>(unexpected),
    getLearningInput: vi.fn<MemoryCatalogStore['getLearningInput']>(unexpected),
    createMemoryTreeVersion: vi.fn<MemoryCatalogStore['createMemoryTreeVersion']>(unexpected),
    restoreMemoryTree: vi.fn<MemoryCatalogStore['restoreMemoryTree']>(unexpected),
    queries: {
      getExtraction: vi.fn<MemoryCatalogQueries['getExtraction']>(unexpected),
      listExtractions: vi.fn<MemoryCatalogQueries['listExtractions']>(unexpected),
      listObservations: vi.fn<MemoryCatalogQueries['listObservations']>(unexpected),
      getObservationBacklog: vi.fn<MemoryCatalogQueries['getObservationBacklog']>(unexpected),
      getCatalogOverview: vi.fn<MemoryCatalogQueries['getCatalogOverview']>(unexpected),
      getMemoryTreeAutomation: vi.fn<MemoryCatalogQueries['getMemoryTreeAutomation']>(unexpected),
      getMemoryTree: vi.fn<MemoryCatalogQueries['getMemoryTree']>(unexpected),
      getMemoryTreeVersion: vi.fn<MemoryCatalogQueries['getMemoryTreeVersion']>(unexpected),
      listMemoryTreeVersions: vi.fn<MemoryCatalogQueries['listMemoryTreeVersions']>(unexpected)
    }
  } satisfies MemoryCatalogStore
  const app = await createApp({ store, ...auth })
  t.onTestFinished(() => app.close())
  const get = (url: string, headers = workerHeaders) => app.inject({ method: 'GET', url, headers })
  const post = (url: string, payload: object, headers = workerHeaders) =>
    app.inject({ method: 'POST', url, headers, payload })
  return { app, get, post, store, queries: store.queries }
}

test('the contract rejects obsolete routes and reports health without a catalog operation', async (t) => {
  const { app } = await setup(t)
  const health = await app.inject({ method: 'GET', url: '/healthz' })
  expect(health.json()).toStrictEqual({ status: 'ok' })
  for (const [method, url] of [
    ['GET', '/v1/maintenance-control'],
    ['POST', '/v1/maintenance-control/pause'],
    ['POST', '/v1/maintenance-control/resume']
  ] as const) {
    const obsolete = await app.inject({ method, url, headers: operatorHeaders })
    expect(obsolete.statusCode).toBe(404)
  }
})

test('registration validates the extraction before writing and distinguishes replay from creation', async (t) => {
  const { app, post, store } = await setup(t)
  const url = '/v1/extractions'
  const unauthorized = await app.inject({ method: 'POST', url, payload: extraction })
  expect(unauthorized.statusCode).toBe(401)
  expect((await post(url, extraction, operatorHeaders)).statusCode).toBe(401)
  for (const payload of [
    { ...extraction, unknown: true },
    { ...extraction, observations: [...extraction.observations, ...extraction.observations] },
    ...['obs/01', ' obs', 'obs\n', 'a`b'].map((observation_id) => ({
      ...extraction,
      observations: [{ observation_id, body_markdown: 'A lesson.' }]
    }))
  ]) {
    const invalid = await post(url, payload)
    expect(invalid.statusCode).toBe(400)
    expect(invalid.json()).toMatchObject({ code: 'INVALID_BODY' })
  }
  expect(store.registerExtraction).not.toHaveBeenCalled()
  for (const created of [true, false]) {
    store.registerExtraction.mockResolvedValueOnce(created)
    const registered = await post(url, extraction)
    expect(registered.statusCode).toBe(200)
    expect(registered.json()).toStrictEqual({ ok: true, created })
  }
  expect(store.registerExtraction.mock.calls).toStrictEqual([[extraction], [extraction]])
})

test('oversized request bodies are rejected before registration', async (t) => {
  const { app, store } = await setup(t)
  const response = await app.inject({
    method: 'POST',
    url: '/v1/extractions',
    headers: { ...workerHeaders, 'content-type': 'application/json' },
    payload: JSON.stringify({ padding: 'x'.repeat(1024 * 1024 + 1) })
  })
  expect(response.statusCode).toBe(413)
  expect(response.json()).toMatchObject({ code: 'INVALID_BODY' })
  expect(store.registerExtraction).not.toHaveBeenCalled()
})

test('catalog write conflicts keep their specific error codes and internal failures stay private', async (t) => {
  const { post, store } = await setup(t)
  store.registerExtraction.mockRejectedValueOnce(new ExtractionConflictError('Identity conflict'))
  const conflict = await post('/v1/extractions', extraction)
  expect(conflict.statusCode).toBe(409)
  expect(conflict.json()).toMatchObject({ code: 'CONFLICT' })
  for (const [error, code] of [
    [new MemoryTreeVersionConflictError('Stale version'), 'CONFLICT'],
    [new AutomationPausedError('Paused'), 'AUTOMATION_PAUSED'],
    [new PublicationAbandonedError('Abandoned'), 'PUBLICATION_ABANDONED']
  ] as const) {
    store.createMemoryTreeVersion.mockRejectedValueOnce(error)
    const response = await post(versions, versionInput)
    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ code })
  }
  store.createMemoryTreeVersion.mockRejectedValueOnce(new Error('Internal database detail'))
  const failure = await post(versions, versionInput)
  expect(failure.statusCode).toBe(500)
  expect(failure.json()).toStrictEqual({ code: 'INTERNAL_ERROR', error: 'Internal server error' })
})

test('completed extractions retain both empty and populated observations', async (t) => {
  const { queries, get } = await setup(t)
  const empty = { ...recorded, extraction_id: 'extraction-2', observations: [] }
  for (const record of [recorded, empty]) {
    queries.getExtraction.mockResolvedValueOnce(record)
    const response = await get(`/v1/extractions/${record.extraction_id}`)
    expect(response.statusCode).toBe(200)
    expect(response.json()).toStrictEqual(record)
  }
  queries.getExtraction.mockResolvedValueOnce(undefined)
  const missing = await get('/v1/extractions/missing')
  expect(missing.statusCode).toBe(404)
  expect(missing.json()).toMatchObject({ code: 'NOT_FOUND' })
  expect(queries.getExtraction.mock.calls).toStrictEqual([
    ['extraction-1'],
    ['extraction-2'],
    ['missing']
  ])
})

test('catalog lists preserve cursors, defaults and the difference between false and an omitted filter', async (t) => {
  const { queries, get } = await setup(t)
  const page = { extractions: [recorded], next_cursor: 'next-extraction' }
  queries.listExtractions.mockResolvedValue(page)
  for (const url of [
    '/v1/extractions?cursor=cursor-1&limit=10&source_workflow=issue-review&source_run_id=run-1&has_observation=true',
    '/v1/extractions?has_observation=false',
    '/v1/extractions'
  ]) {
    const response = await get(url)
    expect(response.statusCode).toBe(200)
    expect(response.json()).toStrictEqual(page)
  }
  expect(queries.listExtractions.mock.calls).toStrictEqual([
    [
      'cursor-1',
      10,
      { sourceWorkflow: 'issue-review', sourceRunId: 'run-1', hasObservation: true }
    ],
    [undefined, 50, { hasObservation: false }],
    [undefined, 50, {}]
  ])
  const observations = {
    observations: [
      {
        extraction_id: 'extraction-1',
        observation_id: 'obs.01_a-b:2',
        source_run_id: 'run-1',
        source_unit_id: 'review',
        body_markdown: 'Remember this.',
        consumed_version: 1,
        created_at: recorded.created_at
      }
    ],
    next_cursor: 'next-observation'
  }
  queries.listObservations.mockResolvedValue(observations)
  for (const url of [
    '/v1/observations?cursor=cursor-2&limit=20&status=consumed&consumed_version=1',
    '/v1/observations'
  ]) {
    const response = await get(url)
    expect(response.statusCode).toBe(200)
    expect(response.json()).toStrictEqual(observations)
  }
  expect(queries.listObservations.mock.calls).toStrictEqual([
    ['cursor-2', 20, { status: 'consumed', consumedVersion: 1 }],
    [undefined, 50, {}]
  ])
})

test('overview preserves counts, trends and workflow breakdown for each requested range', async (t) => {
  const { queries, get } = await setup(t)
  const overview: CatalogOverview = {
    totals: {
      completed_extraction_count: 4,
      extracted_unit_count: 3,
      units_with_observation_count: 2,
      units_without_observation_count: 1,
      observation_count: 2,
      pending_observation_count: 1,
      consumed_observation_count: 1
    },
    trend_granularity: 'day',
    trend_points: [
      { period_start: '2026-10-23', extracted_unit_count: 3, units_with_observation_count: 2 }
    ],
    workflows: [
      {
        source_workflow: 'issue-review',
        extracted_unit_count: 3,
        units_with_observation_count: 2,
        units_without_observation_count: 1
      }
    ]
  }
  queries.getCatalogOverview.mockResolvedValue(overview)
  for (const url of ['/v1/overview', '/v1/overview?range=90d', '/v1/overview?range=all']) {
    const response = await get(url)
    expect(response.statusCode).toBe(200)
    expect(response.json()).toStrictEqual(overview)
  }
  expect(queries.getCatalogOverview.mock.calls).toStrictEqual([['30d'], ['90d'], ['all']])
})

test('automation changes record the operator and distinguish new changes, replays and conflicts', async (t) => {
  const { store, queries, get, post } = await setup(t)
  const path = '/v1/memory-tree/automation'
  const control = {
    state: 'paused' as const,
    version: 2,
    changed_by: { kind: 'user' as const, id: 'alice' },
    changed_at: '2026-10-23T01:00:00.000Z'
  }
  queries.getMemoryTreeAutomation.mockResolvedValue(control)
  expect((await get(path)).json()).toStrictEqual(control)
  for (const [action, state] of [
    ['pause', 'paused'],
    ['resume', 'enabled']
  ] as const) {
    const url = `${path}/${action}`
    const payload = { operation_id: `automation-${action}`, expected_version: 2 }
    expect((await post(url, payload)).statusCode).toBe(401)
    for (const created of [true, false]) {
      const result = {
        created,
        automation: { ...control, state, version: 3, changed_by: operatorActor }
      }
      store.changeMemoryTreeAutomation.mockResolvedValueOnce(result)
      const response = await post(url, payload, operatorHeaders)
      expect(response.statusCode).toBe(created ? 201 : 200)
      expect(response.json()).toStrictEqual(result)
      expect(store.changeMemoryTreeAutomation).toHaveBeenLastCalledWith(state, {
        ...payload,
        actor: operatorActor
      })
    }
  }
  expect(store.changeMemoryTreeAutomation).toHaveBeenCalledTimes(4)
  store.changeMemoryTreeAutomation.mockRejectedValueOnce(
    new MemoryTreeAutomationConflictError('Stale version')
  )
  const conflict = await post(
    `${path}/pause`,
    { operation_id: 'pause-2', expected_version: 1 },
    operatorHeaders
  )
  expect(conflict.statusCode).toBe(409)
  expect(conflict.json()).toMatchObject({ code: 'CONFLICT' })
})

test('learning input includes the active tree and pending observations', async (t) => {
  const { store, queries, get } = await setup(t)
  const input = {
    expected_active_version: 1,
    active_memory_tree_reference: version.memory_tree_reference,
    observations: extraction.observations
  }
  const backlog = { pending_count: 1, oldest_pending_created_at: recorded.created_at }
  queries.getObservationBacklog.mockResolvedValue(backlog)
  expect((await get('/v1/observation-backlog')).json()).toStrictEqual(backlog)
  for (const expected of [input, null]) {
    store.getLearningInput.mockResolvedValueOnce(expected)
    const response = await get('/v1/learning-input?limit=10')
    expect(response.json()).toStrictEqual({ input: expected })
    expect(store.getLearningInput).toHaveBeenLastCalledWith(10)
  }
})

test('each version source requires its producer and only new versions get a Location', async (t) => {
  const { store, post } = await setup(t)
  for (const source of [version.source, reorganization, manual]) {
    const payload = { ...versionInput, source }
    const operator = source.kind === 'manual'
    const denied = await post(versions, payload, operator ? workerHeaders : operatorHeaders)
    expect(denied.statusCode).toBe(401)
    for (const created of [true, false]) {
      const result = {
        created,
        version: 7,
        source: { kind: source.kind, operation_id: source.operation_id }
      }
      store.createMemoryTreeVersion.mockResolvedValueOnce(result)
      const response = await post(versions, payload, operator ? operatorHeaders : workerHeaders)
      expect(response.statusCode).toBe(created ? 201 : 200)
      expect(response.headers.location).toBe(created ? '/v1/memory-tree/versions/7' : undefined)
      expect(response.json()).toStrictEqual(result)
      expect(store.createMemoryTreeVersion).toHaveBeenLastCalledWith({
        ...payload,
        source: operator ? { ...source, actor: operatorActor } : source
      })
    }
  }
  expect(store.createMemoryTreeVersion).toHaveBeenCalledTimes(6)
})

test('reports must decide exactly the consumed observations before reservation, confirmation or commit', async (t) => {
  const { store, post } = await setup(t)
  const report = learningReport(['first', 'second'])
  const invalidSources = [
    { ...version.source, maintenance_report: learningReport([]) },
    { ...version.source, maintenance_report: learningReport(['different']) },
    {
      ...version.source,
      maintenance_report: learningReport([...version.source.observation_ids, 'extra'])
    },
    {
      ...version.source,
      observation_ids: ['first', 'second'],
      maintenance_report: learningReport(['first', 'first'])
    },
    {
      ...version.source,
      maintenance_report: {
        ...report,
        observation_decisions: version.source.maintenance_report.observation_decisions.map(
          (decision) => ({ ...decision, topics: [] })
        )
      }
    },
    { ...reorganization, maintenance_report: report }
  ]
  for (const source of invalidSources) {
    for (const url of [
      versions,
      `${versions}/publications/reserve`,
      `${versions}/publications/confirm`
    ]) {
      const response = await post(url, { ...versionInput, source })
      expect(response.statusCode, url).toBe(400)
      expect(response.json()).toMatchObject({ code: 'INVALID_BODY' })
    }
  }
  expect(store.reserveVersionPublication).not.toHaveBeenCalled()
  expect(store.confirmVersionPublication).not.toHaveBeenCalled()
  expect(store.createMemoryTreeVersion).not.toHaveBeenCalled()
})

test('learning accepts reordered decisions and skipped observations without edited topics', async (t) => {
  const { store, post } = await setup(t)
  const report = learningReport(['second', 'first'])
  report.observation_decisions[0] = {
    observation_id: 'second',
    action: 'skipped',
    topics: [],
    reason: 'Already covered.'
  }
  const payload = {
    ...versionInput,
    source: { ...version.source, observation_ids: ['first', 'second'], maintenance_report: report }
  }
  store.createMemoryTreeVersion.mockResolvedValue({
    created: true,
    version: 1,
    source: { kind: 'learning', operation_id: version.source.operation_id }
  })
  expect((await post(versions, payload)).statusCode).toBe(201)
  expect(store.createMemoryTreeVersion).toHaveBeenCalledExactlyOnceWith(payload)
})

test('restore moves the active pointer and reports a replay without creating another version', async (t) => {
  const { store, post } = await setup(t)
  const payload = { operation_id: 'restore-1', expected_active_version: 2, restored_version: 1 }
  const url = '/v1/memory-tree/restore'
  expect((await post(url, payload)).statusCode).toBe(401)
  for (const created of [true, false]) {
    const result = { created, active_version: 1, operation_id: 'restore-1' }
    store.restoreMemoryTree.mockResolvedValueOnce(result)
    const response = await post(url, payload, operatorHeaders)
    expect(response.statusCode).toBe(created ? 201 : 200)
    expect(response.json()).toStrictEqual(result)
    expect(store.restoreMemoryTree).toHaveBeenLastCalledWith({ ...payload, actor: operatorActor })
  }
  expect(store.restoreMemoryTree).toHaveBeenCalledTimes(2)
  expect(store.createMemoryTreeVersion).not.toHaveBeenCalled()
})

test('version history is paginated separately from the active tree', async (t) => {
  const { queries, get } = await setup(t)
  const active = { version: version.version, memory_tree_reference: version.memory_tree_reference }
  queries.getMemoryTree.mockResolvedValue(active)
  expect((await get('/v1/memory-tree', operatorHeaders)).json()).toStrictEqual(active)

  queries.getMemoryTreeVersion.mockResolvedValueOnce(version).mockResolvedValueOnce(undefined)
  const one = await get(`${versions}/1`, operatorHeaders)
  expect(one.statusCode).toBe(200)
  expect(one.json()).toStrictEqual(version)
  const missing = await get(`${versions}/2`, operatorHeaders)
  expect(missing.statusCode).toBe(404)
  expect(missing.json()).toMatchObject({ code: 'NOT_FOUND' })
  expect(queries.getMemoryTreeVersion.mock.calls).toStrictEqual([[1], [2]])

  const page = { versions: [version], next_before_version: null }
  queries.listMemoryTreeVersions.mockResolvedValue(page)
  for (const url of [`${versions}?before_version=3&limit=10`, versions, `${versions}?limit=100`]) {
    expect((await get(url, operatorHeaders)).json()).toStrictEqual(page)
  }
  const excessive = await get(`${versions}?limit=101`, operatorHeaders)
  expect(excessive.statusCode).toBe(400)
  expect(excessive.json()).toMatchObject({ code: 'INVALID_BODY' })
  expect(queries.listMemoryTreeVersions.mock.calls).toStrictEqual([
    [3, 10],
    [undefined, 50],
    [undefined, 100]
  ])
})

test('workers reserve, confirm and recover complete extraction intents by ID', async (t) => {
  const { get, post, store } = await setup(t)
  const intent = { registration: extraction, summary: 'Original summary.' }
  for (const [action, status, operation] of [
    ['reserve', 'reserved', store.reserveExtractionPublication],
    ['confirm', 'present', store.confirmExtractionPublication]
  ] as const) {
    const url = `${extractionPublications}/${action}`
    expect((await post(url, intent, operatorHeaders)).statusCode).toBe(401)
    const duplicate = {
      ...extraction,
      observations: [...extraction.observations, ...extraction.observations]
    }
    expect((await post(url, { ...intent, registration: duplicate })).statusCode).toBe(400)
    operation.mockResolvedValueOnce({ intent, status })
    const response = await post(url, intent)
    expect(response.statusCode).toBe(200)
    expect(response.json()).toStrictEqual({ intent, status })
    expect(operation).toHaveBeenCalledExactlyOnceWith(intent)
  }
  const url = `${extractionPublications}/${extraction.extraction_id}`
  expect((await get(url, operatorHeaders)).statusCode).toBe(401)
  store.listExtractionPublications.mockResolvedValue([{ intent, status: 'present' }])
  expect((await get(url)).json()).toStrictEqual({ publications: [{ intent, status: 'present' }] })
  expect(store.listExtractionPublications).toHaveBeenCalledExactlyOnceWith(extraction.extraction_id)
})

test('version publication records trusted actors and returns recovery intents only to the producer', async (t) => {
  const { get, post, store } = await setup(t)
  for (const source of [version.source, reorganization, manual]) {
    const intent: MemoryTreeVersionCreation = { ...versionInput, source }
    const producer = source.kind === 'manual' ? operatorHeaders : workerHeaders
    const other = source.kind === 'manual' ? workerHeaders : operatorHeaders
    const expected =
      source.kind === 'manual' ? { ...intent, source: { ...source, actor: operatorActor } } : intent
    for (const [action, status, operation] of [
      ['reserve', 'reserved', store.reserveVersionPublication],
      ['confirm', 'present', store.confirmVersionPublication]
    ] as const) {
      const url = `${versions}/publications/${action}`
      expect((await post(url, intent, other)).statusCode).toBe(401)
      operation.mockResolvedValueOnce({ intent, status })
      const response = await post(url, intent, producer)
      expect(response.statusCode).toBe(200)
      expect(response.json()).toStrictEqual({ intent, status })
      expect(operation).toHaveBeenLastCalledWith(expected)
    }
    const url = `${versions}/publications/${source.kind}/${source.operation_id}`
    expect((await get(url, other)).statusCode).toBe(401)
    store.listVersionPublications.mockResolvedValueOnce([{ intent, status: 'present' }])
    expect((await get(url, producer)).json()).toStrictEqual({
      publications: [{ intent, status: 'present' }]
    })
    expect(store.listVersionPublications).toHaveBeenLastCalledWith(source.kind, source.operation_id)
  }
  expect(store.reserveVersionPublication).toHaveBeenCalledTimes(3)
  expect(store.confirmVersionPublication).toHaveBeenCalledTimes(3)
  expect(store.listVersionPublications).toHaveBeenCalledTimes(3)
})

test('workers can abandon automatic publications only', async (t) => {
  const { store, post } = await setup(t)
  const payload = { kind: 'learning', operation_id: 'abandon-1' }
  const url = `${versions}/publications/abandon`
  expect((await post(url, payload, operatorHeaders)).statusCode).toBe(401)
  expect((await post(url, { ...payload, kind: 'manual' })).statusCode).toBe(400)
  store.abandonVersionPublications.mockResolvedValueOnce([])
  const accepted = await post(url, payload)
  expect(accepted.statusCode).toBe(200)
  expect(accepted.json()).toStrictEqual({ publications: [] })
  expect(store.abandonVersionPublications).toHaveBeenCalledExactlyOnceWith(payload)
})

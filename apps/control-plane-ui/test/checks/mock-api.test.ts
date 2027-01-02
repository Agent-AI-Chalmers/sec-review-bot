import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'

import { expect, test, vi, type TestContext } from 'vitest'

import type {
  OperationResponseById as MemoryResponse,
  ExtractionList,
  ObservationList,
  CatalogOverview,
  MemoryTreeVersionList
} from '../../browser/features/memory/api-types.generated.ts'
import type { OperationResponseById, Run } from '../../browser/features/runs/api-types.generated.ts'
import { mockApi } from '../../mock-api/index.ts'
import { createRunFixtures, eventsFor } from '../../mock-api/runs/generate.ts'
import { validateRun } from '../../mock-api/runs/validate.ts'
import { expectFailure, listen } from '../server/support.ts'

/**
 * The fixture plugin registers one connect-style middleware. Capturing it lets a real
 * http server drive it, so the test exercises the same request/response objects the
 * plugin sees in `vite` instead of hand-rolled fakes.
 */
type Handler = (request: IncomingMessage, response: ServerResponse, next: () => void) => void
type Hook = 'configureServer' | 'configurePreviewServer'

function captureMiddleware(hook: Hook = 'configureServer'): Handler {
  const configureServer = mockApi()[hook]
  expect.assert(typeof configureServer === 'function')
  let middleware: Handler | undefined
  const fakeServer = {
    middlewares: {
      use(handler: Handler): void {
        middleware = handler
      }
    }
  }
  // The plugin uses only Vite’s middleware registration hook.
  const runConfigureServer = configureServer as (server: typeof fakeServer) => void
  runConfigureServer(fakeServer)
  expect.assert(middleware !== undefined)
  return middleware
}

async function startFixtureServer(t: TestContext, hook: Hook = 'configureServer') {
  const middleware = captureMiddleware(hook)
  const errors: Error[] = []
  const base = await listen(
    t,
    createServer((request, response) => {
      response.on('error', (error) => errors.push(error))
      middleware(request, response, () => response.end('next middleware'))
    })
  )

  t.onTestFinished(() => {
    expect(errors).toStrictEqual([])
  })

  function request(path: string, init?: RequestInit) {
    // Fail on the stalled request while its fixture server can still be torn down.
    return fetch(base + path, { signal: AbortSignal.timeout(2_000), ...init })
  }

  async function get<T>(path: string): Promise<T> {
    const response = await request(path)
    expect(response.status, path).toBe(200)
    expect(response.headers.get('content-type'), path).toMatch(/^application\/json/)
    return (await response.json()) as T
  }

  const automation = '/api/memory/tree/automation'
  return {
    getAutomation: () => get<MemoryResponse['getMemoryTreeAutomation']>(automation),
    async pause() {
      const response = await request(automation + '/pause', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expected_version: 1 })
      })
      expect(response.status).toBe(201)
      return (await response.json()) as MemoryResponse['pauseMemoryTreeAutomation']
    },
    request,
    get,
    runs: (query: string) => get<OperationResponseById['listRuns']>('/api/runs?' + query),
    parked: () => get<OperationResponseById['listParkedRuns']>('/api/runs/parked'),
    run: (id: string) =>
      get<OperationResponseById['getRun']>('/api/runs/' + encodeURIComponent(id)),
    steps: (id: string) =>
      get<OperationResponseById['listRunPublicationSteps']>(
        '/api/runs/' + encodeURIComponent(id) + '/publication-steps'
      ),
    events: (id: string) =>
      get<OperationResponseById['listRunEvents']>('/api/runs/' + encodeURIComponent(id) + '/events')
  }
}

test('mock API distinguishes a statistics snapshot from no snapshot', () => {
  const { runs, stepsByRun } = createRunFixtures(Date.now())
  const completed = runs.filter((run) => run.execution.status === 'succeeded')
  const active = runs.find((run) => run.execution.status === 'running')
  const agentsFor = (workflow: (typeof completed)[number]['workflow']): string[] => {
    const run = completed.find((candidate) => candidate.workflow === workflow)
    expect.assert(run !== undefined)
    const statistics = run.execution_statistics
    expect.assert(statistics !== null)
    return [...new Set(statistics.groups.map((group) => group.agent_name))]
  }
  expect(agentsFor('issue-review')).toStrictEqual([
    'issue-analyzer',
    'issue-mitigator',
    'issue-verifier'
  ])
  expect(agentsFor('pull-request-review')).toStrictEqual([
    'pull-request-analyzer',
    'pull-request-mitigator',
    'pull-request-verifier'
  ])
  expect(agentsFor('repository-review')).toStrictEqual([
    'repository-discovery',
    'repository-triager',
    'repository-analyzer',
    'repository-cvss-v4-scorer',
    'repository-mitigator',
    'repository-verifier',
    'repository-delivery-planner',
    'patch-synthesizer'
  ])
  const repositoryRun = completed.find(
    (run) => run.workflow === 'repository-review' && run.publication.status === 'published'
  )
  expect.assert(repositoryRun !== undefined)
  const patchDeliveryIds = repositoryRun.execution_statistics?.groups
    .filter((group) => group.agent_name === 'patch-synthesizer')
    .map((group) => group.delivery_id)
  expect.assert(patchDeliveryIds !== undefined)
  expect.assert(patchDeliveryIds.length >= 2)
  const publicationDeliveryIds = (stepsByRun.get(repositoryRun.run_id) ?? [])
    .map((step) => step.step_key.match(/^repository:delivery:(.+)$/)?.[1])
    .filter((deliveryId): deliveryId is string => deliveryId !== undefined)
  expect(patchDeliveryIds).toStrictEqual(publicationDeliveryIds)
  for (const run of completed) {
    const statistics = run.execution_statistics
    expect.assert(statistics !== null)
    const usages = [statistics.token_usage, ...statistics.groups.map((group) => group.token_usage)]
    for (const usage of usages) {
      if (
        usage.input_tokens !== null &&
        usage.output_tokens !== null &&
        usage.total_tokens !== null
      ) {
        expect(
          usage.total_tokens,
          'fixture total_tokens must equal inclusive input_tokens + output_tokens'
        ).toBe(usage.input_tokens + usage.output_tokens)
      }
      if (usage.input_tokens !== null && usage.cache_read_input_tokens !== null) {
        expect.assert(
          usage.cache_read_input_tokens <= usage.input_tokens,
          'fixture cache_read_input_tokens must be a subset of input_tokens'
        )
      }
      if (usage.input_tokens !== null && usage.cache_creation_input_tokens !== null) {
        expect.assert(
          usage.cache_creation_input_tokens <= usage.input_tokens,
          'fixture cache_creation_input_tokens must be a subset of input_tokens'
        )
      }
      if (usage.output_tokens !== null && usage.reasoning_tokens !== null) {
        expect.assert(
          usage.reasoning_tokens <= usage.output_tokens,
          'fixture reasoning_tokens must be a subset of output_tokens'
        )
      }
    }
  }
  for (const workflow of ['issue-review', 'pull-request-review'] as const) {
    const workflowRuns = completed.filter((run) => run.workflow === workflow)
    expect.assert(
      workflowRuns.some((run) =>
        run.execution_statistics?.groups.some((group) => group.agent_phase === 'feedback')
      ),
      `${workflow} fixtures must include a feedback loop`
    )
    expect.assert(
      workflowRuns.some(
        (run) => !run.execution_statistics?.groups.some((group) => group.agent_phase === 'feedback')
      ),
      `${workflow} fixtures must include a run without feedback`
    )
  }
  expect(active?.execution_statistics).toBe(null)
})

test('mock API tracks sign-out so the console reaches the sign-in form', async (t) => {
  // The fixtures exist to show the console's real screens with no access token, so
  // they start signed in — a run list must be reachable before any session call.
  const fixture = await startFixtureServer(t)

  const { request } = fixture
  const runs = '/api/runs?limit=1'
  expect((await request(runs)).status).toBe(200)
  expect((await request('/api/session', { method: 'DELETE' })).status).toBe(204)
  for (const path of [runs, '/api/session', '/api/memory/tree/automation']) {
    await expectFailure(await request(path), 401, 'unauthorized')
  }
  expect((await request('/api/session', { method: 'POST' })).status).toBe(204)
  expect((await request(runs)).status).toBe(200)
})

/**
 * The queue offers three decisions, and a dev server that answers two of them teaches the
 * operator a button that visibly fails. The decision itself must be the one Review Runs
 * records: the disconnected axis ends as a failure whose code names the operator, so the
 * detail page after the decision is a state the store can actually produce.
 */
test('mock API answers the give-up decision the queue offers', async (t) => {
  const fixture = await startFixtureServer(t)

  const parked = await fixture.parked()
  const runId = parked.blocks[0]?.run_id
  expect.assert(runId !== undefined)
  const endpoint = `/api/admin/runs/${encodeURIComponent(runId)}/give-up`
  const giveUp = (body: object, authenticated = true) =>
    fixture.request(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(authenticated ? { 'x-review-runs-admin-token': 'fixture-admin-token' } : {})
      },
      body: JSON.stringify(body)
    })
  expect((await giveUp({ reason: 'not waiting' }, false)).status).toBe(401)
  expect((await giveUp({})).status).toBe(400)
  const givenUp = await giveUp({ reason: 'the outcome cannot be established' })
  expect(givenUp.status).toBe(200)
  // The UI ignores the decision body and reloads the public run projection.
  const record = await fixture.run(runId)
  expect(record.run.notices.at(-1)?.kind).toBe('failure')
  expect(record.run.notices.at(-1)?.reason_code ?? '').toMatch(/BY_OPERATOR$/)

  const after = await fixture.parked()
  expect(after.blocks.some((block) => block.run_id === runId)).toBe(false)
})

test('the operator queue includes every disconnected run and no others', async (t) => {
  const fixture = await startFixtureServer(t)

  const { runs, next_cursor } = await fixture.runs('limit=100')
  expect(next_cursor).toBeNull()
  const { blocks } = await fixture.parked()
  for (const axis of ['preparation', 'execution', 'publication'] as const) {
    const expected = runs.filter((run) => run[axis].status === 'disconnected')
    const queued = blocks.filter((block) => block.axis === axis)
    expect(queued).toHaveLength(expected.length)
    for (const run of expected) {
      expect(queued).toContainEqual(
        expect.objectContaining({ run_id: run.run_id, parked_at: run[axis].updated_at })
      )
    }
  }
  const times = blocks.map((block) => block.parked_at)
  expect(times).toEqual(times.toSorted())
})

test('mutating one fixture server does not change another server’s run state', async (t) => {
  const first = await startFixtureServer(t)
  const second = await startFixtureServer(t)
  const parked = await first.parked()
  const runId = parked.blocks.find((block) => block.axis === 'execution')?.run_id
  expect.assert(runId)
  const response = await first.request(`/api/admin/runs/${encodeURIComponent(runId)}/resume`, {
    method: 'POST',
    headers: { 'x-review-runs-admin-token': 'fixture-admin-token' }
  })
  expect(response.status).toBe(200)
  const remaining = await second.parked()
  expect(remaining.blocks).toContainEqual(
    expect.objectContaining({ run_id: runId, axis: 'execution' })
  )
})

test.for(['configureServer', 'configurePreviewServer'] as const)(
  '%s leaves assets to Vite and reports unknown API routes as JSON',
  async (hook, t) => {
    const { request } = await startFixtureServer(t, hook)
    const asset = await request('/index.html')
    expect(asset.status).toBe(200)
    expect(await asset.text()).toBe('next middleware')
    await expectFailure(await request('/api/not-a-route'), 404, 'not_found')
    await expectFailure(await request('/api/memory/not-a-route'), 404, 'not_found')
  }
)

test('mock API serves memory actions as downloads', async (t) => {
  const fixture = await startFixtureServer(t)

  for (const [path, filename] of [
    ['/api/memory/versions/2/artifact', 'attachment; filename="memory-tree.v1.tar.zst"'],
    ['/api/memory/versions/2/trajectory', 'attachment; filename="memory-trajectory.v1.jsonl.zst"'],
    [
      '/api/memory/extractions/fixture-extraction-2/trajectory',
      'attachment; filename="memory-trajectory.v1.jsonl.zst"'
    ]
  ] as const) {
    const response = await fixture.request(path)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/octet-stream')
    expect(response.headers.get('content-disposition')).toBe(filename)
    expect.assert((await response.arrayBuffer()).byteLength > 0)
  }
})

test('mock API exposes stable full-page load-error scenarios', async (t) => {
  const fixture = await startFixtureServer(t)

  for (const [path, status, error] of [
    ['/api/memory/versions/404/content', 422, 'invalid_memory_tree_artifact'],
    ['/api/memory/versions/404/trajectory/content', 503, 'memory_catalog_unavailable'],
    ['/api/runs/fixture-artifact-load-error/artifact/content', 503, 'review_runs_unavailable']
  ] as const) {
    const response = await fixture.request(path)
    await expectFailure(response, status, error)
  }

  const download = await fixture.request('/api/memory/versions/404/artifact')
  expect(download.status).toBe(200)
  expect(download.headers.get('content-disposition')).toBe(
    'attachment; filename="memory-tree.v1.tar.zst"'
  )
})

test('mock API pages the run list in the order their cursor describes', async (t) => {
  // The run list is built in scenario order, and an active run's timestamp is anchored near
  // now rather than at its newest historical slot, so array order is not creation order. The
  // fixture has to sort by the same `(created_at, run_id)` key its cursor compares against,
  // or `created_at < cursor.createdAt` matches every row and page two repeats page one - the
  // paging affordance then silently disappears wherever the fixture is the only server.
  const fixture = await startFixtureServer(t)

  const first = await fixture.runs('limit=50')
  const stamps = first.runs.map((run) => run.created_at)
  expect(stamps).toStrictEqual(stamps.toSorted().reverse())
  expect.assert(first.next_cursor)
  const cursor = encodeURIComponent(first.next_cursor)
  const second = await fixture.runs('limit=50&cursor=' + cursor)
  expect(second.runs.length).toBeGreaterThan(0)
  const exact = await fixture.runs('limit=' + second.runs.length + '&cursor=' + cursor)
  expect(exact).toStrictEqual({ runs: second.runs, next_cursor: null })
  const ids = [...first.runs, ...second.runs].map((run) => run.run_id)
  expect(new Set(ids).size).toBe(ids.length)
  expect(ids).toStrictEqual((await fixture.runs('limit=100')).runs.map((run) => run.run_id))
})

test('the unfiltered list does not lead with a row that satisfies a filter lookup', async (t) => {
  // The browser flow opens "the first row" after selecting a filter, and waits for that
  // row to look filtered. When the newest run already looks like the filter's result before
  // the filtered response arrives, the wait passes against the stale list and the test opens
  // a run the filter excluded - which is how a run with no publication start reached an
  // assertion about a published phase.
  //
  // The browser flow now checks two columns instead of one, but the fixtures must not depend on
  // that: the newest run stays outside the (workflow, publication) combination the flow
  // filters for, so a one-column wait cannot pass early again.
  const fixture = await startFixtureServer(t)

  const unfiltered = await fixture.runs('limit=1')
  const newest = unfiltered.runs[0]
  expect.assert(newest, 'the fixtures must serve at least one run')
  expect.assert(
    !(newest.workflow === 'repository-review' && newest.publication.status === 'published'),
    'the newest run must not already look like the published repository filter'
  )
})

test.for(['github', 'gitlab', 'unknown'])(
  'run fixtures filter by source platform %s',
  async (source, t) => {
    const fixture = await startFixtureServer(t)
    const { runs } = await fixture.runs('source_platform=' + source + '&limit=1')
    expect(runs).toMatchObject([{ source_platform: source }])
  }
)

test('memory fixtures form one coherent provenance graph', async (t) => {
  const fixture = await startFixtureServer(t)

  const [extractions, observations, overview, versions] = await Promise.all([
    fixture.get<ExtractionList>('/api/memory/extractions?limit=100'),
    fixture.get<ObservationList>('/api/memory/observations?limit=100'),
    fixture.get<CatalogOverview>('/api/memory/overview?range=30d'),
    fixture.get<MemoryTreeVersionList>('/api/memory/versions?limit=100')
  ])
  const extractionById = new Map(
    extractions.extractions.map((record) => [record.extraction_id, record])
  )
  expect(extractionById.size).toBe(extractions.extractions.length)
  // Empty extractions have no observations to lead us to their run.
  const ids = new Set(extractions.extractions.map((record) => record.source_run_id))
  const runs = new Map<string, Run>()
  for (const id of ids) {
    const { run } = await fixture.run(id)
    expect(run).toMatchObject({
      run_id: id,
      source_platform: 'github',
      execution: { status: 'succeeded' },
      publication: { status: 'published' }
    })
    runs.set(id, run)
  }
  for (const extraction of extractionById.values()) {
    const storage = runs.get(extraction.source_run_id)?.artifact_storage
    expect.assert(storage?.status === 'available')
    expect(extraction.execution_archive_digest).toBe(storage.artifact.digest)
  }

  expect(extractions.next_cursor).toBe(null)
  expect(extractions.extractions).toHaveLength(48)
  expect(observations.next_cursor).toBe(null)
  expect(observations.observations).toHaveLength(46)
  expect(overview.totals.completed_extraction_count).toBe(extractions.extractions.length)
  expect(overview.totals.observation_count).toBe(observations.observations.length)
  expect(
    overview.totals.pending_observation_count + overview.totals.consumed_observation_count
  ).toBe(observations.observations.length)
  expect(
    overview.totals.units_with_observation_count + overview.totals.units_without_observation_count
  ).toBe(overview.totals.extracted_unit_count)
  expect(
    overview.workflows.reduce((total, workflow) => total + workflow.extracted_unit_count, 0)
  ).toBe(overview.totals.extracted_unit_count)

  const siblings = observations.observations.filter(
    (item) => item.extraction_id === 'fixture-extraction-2'
  )
  expect(siblings).toHaveLength(2)
  expect(new Set(siblings.map((item) => item.observation_id)).size).toBe(2)
  expect.assert(siblings.some((item) => item.consumed_version === null))
  expect.assert(siblings.some((item) => item.consumed_version === 2))
  expect.assert(
    observations.observations.every((item) => item.observation_id !== item.extraction_id)
  )

  for (const observation of observations.observations) {
    const extraction = extractionById.get(observation.extraction_id)
    expect.assert(extraction, `${observation.extraction_id} must exist`)
    expect(extraction.source_run_id).toBe(observation.source_run_id)
    expect(extraction.source_unit_id).toBe(observation.source_unit_id)
    expect(
      extraction.observations.find((item) => item.observation_id === observation.observation_id)
        ?.body_markdown
    ).toBe(observation.body_markdown)

    if (observation.consumed_version !== null) {
      const version = versions.versions.find(
        (candidate) => candidate.version === observation.consumed_version
      )
      expect.assert(version, 'a consumed observation must name an existing version')
      expect.assert(version.source.kind === 'learning')
      expect(version.source.observation_ids).toContain(observation.observation_id)
    }
  }

  for (const version of versions.versions) {
    if (version.source.kind === 'learning') {
      expect(
        version.source.maintenance_report.observation_decisions
          .map((decision) => decision.observation_id)
          .sort(),
        'maintenance decisions must identify every consumed observation'
      ).toStrictEqual(version.source.observation_ids.toSorted())
      for (const observationId of version.source.observation_ids) {
        const observation = observations.observations.find(
          (candidate) => candidate.observation_id === observationId
        )
        expect.assert(
          observation,
          `${observationId} consumed by a version must have an observation`
        )
      }
    } else if (version.source.kind === 'manual') {
      expect.assert(version.source.operation_id)
      expect.assert(version.source.actor)
    }
  }
})

test('fixture event responses preserve the contract reason for a failed transition', async (t) => {
  const { runs } = createRunFixtures(Date.now())
  const run = runs.find(
    (value) => value.preparation.status === 'failed' && value.preparation.failure_code !== null
  )
  expect.assert(run)
  const fixture = await startFixtureServer(t)

  const { events } = await fixture.events(run.run_id)
  const transition = events.find((e) => e.axis === 'preparation' && e.to_status === 'failed')
  expect.assert(transition)
  expect(transition.reason_code).toBe(run.preparation.failure_code)
})

test('fixture events show a step that failed and was retried inside a publication that succeeded', async (t) => {
  // Step events are what tell a publication's own history apart from its steps': without one
  // run whose step failed and recovered, every step event in the fixtures would be a clean
  // success and the console would never show the difference locally.
  const { runs, stepsByRun } = createRunFixtures(Date.now())
  const run = runs.find((value) =>
    (stepsByRun.get(value.run_id) ?? []).some(
      (step) => step.status === 'succeeded' && step.attempt_count > 1
    )
  )
  expect.assert(run, 'one fixture run retries a step')
  expect(run.publication.status).toBe('published')
  const fixture = await startFixtureServer(t)

  const { events } = await fixture.events(run.run_id)
  const publication = events.filter(
    (event) => event.axis === 'publication' && event.step_key === null
  )
  const steps = events.filter((event) => event.step_key !== null && event.from_status !== null)
  const retried = steps.filter((event) =>
    steps.some((other) => other.step_key === event.step_key && other.to_status === 'failed')
  )
  expect(retried.map((event) => `${event.from_status}->${event.to_status}`)).toStrictEqual([
    'pending->running',
    'running->failed',
    'failed->running',
    'running->succeeded'
  ])
  // The publication brackets its steps: it starts before the first and concludes after the last.
  const started = publication.find((event) => event.to_status === 'publishing')
  const concluded = publication.find((event) => event.to_status === 'published')
  expect.assert(started && concluded)
  for (const step of steps) {
    expect.assert(Date.parse(step.occurred_at) > Date.parse(started.occurred_at))
    expect.assert(Date.parse(step.occurred_at) < Date.parse(concluded.occurred_at))
  }
})

test('abandoning a contradictory preparation uses the current production reason', async (t) => {
  const fixture = await startFixtureServer(t)

  const parked = await fixture.parked()
  const runId = parked.blocks.find((block) => block.axis === 'preparation')?.run_id
  expect.assert(runId)
  const response = await fixture.request(`/api/admin/runs/${encodeURIComponent(runId)}/abandon`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-review-runs-admin-token': 'fixture-admin-token'
    },
    body: JSON.stringify({
      reason: 'records contradict the execution outcome'
    })
  })
  expect(response.status).toBe(200)
  const { run } = await fixture.run(runId)
  expect(run.preparation.status).toBe('failed')
  expect(run.preparation.failure_code).toBe('PREPARATION_ABANDONED_BY_OPERATOR')
  expect(run.notices.at(-1)?.reason_code).toBe('PREPARATION_ABANDONED_BY_OPERATOR')
})

// Configure after importing the plugin: module caching must not freeze scenario time.
test('each mock server uses one configured clock for runs and memory', async (t) => {
  const dates = ['2026-11-12T12:00:00Z', '2027-01-15T09:00:00Z'] as const
  const createdAt: number[] = []
  try {
    for (const date of dates) {
      vi.stubEnv('CONTROL_PLANE_UI_MOCK_API_NOW', date)
      const fixture = await startFixtureServer(t)

      const { runs } = await fixture.runs('limit=100')
      const automation = await fixture.getAutomation()
      const reference = Date.parse(date)
      expect(automation.changed_at).toBe(new Date(reference).toISOString())
      const paused = await fixture.pause()
      expect(paused.automation.changed_at).toBe(new Date(reference).toISOString())
      const first = runs.find(
        (run) => run.created_at === new Date(reference - 20 * 60_000).toISOString()
      )
      expect(first).toBeDefined()
      const active = runs.find((run) => run.execution.status === 'running')!
      expect(reference - Date.parse(active.execution.updated_at)).toBeGreaterThanOrEqual(0)
      expect(reference - Date.parse(active.execution.updated_at)).toBeLessThanOrEqual(5_000)
      createdAt.push(Date.parse(active.created_at))
    }
    const [firstCreated, secondCreated] = createdAt
    expect.assert(firstCreated !== undefined && secondCreated !== undefined)
    expect(secondCreated - firstCreated).toBe(Date.parse(dates[1]) - Date.parse(dates[0]))
  } finally {
    vi.unstubAllEnvs()
  }
})

test('mock API rejects an invalid configured clock before serving requests', () => {
  vi.stubEnv('CONTROL_PLANE_UI_MOCK_API_NOW', 'invalid')
  try {
    expect(() => captureMiddleware()).toThrow('CONTROL_PLANE_UI_MOCK_API_NOW')
  } finally {
    vi.unstubAllEnvs()
  }
})

// A fixed test clock must not become the default for interactive development.
test('unconfigured mock servers follow the current clock and regenerate independent state', async (t) => {
  vi.stubEnv('CONTROL_PLANE_UI_MOCK_API_NOW', undefined)
  const clock = vi.spyOn(Date, 'now')
  const initial = Date.parse('2028-02-01T10:00:00Z')
  try {
    for (const now of [initial, initial + 3_600_000]) {
      clock.mockReturnValue(now)
      const fixture = await startFixtureServer(t)

      const automation = await fixture.getAutomation()
      expect(automation).toMatchObject({ changed_at: new Date(now).toISOString(), version: 1 })
      clock.mockReturnValue(now + 60_000)
      const paused = await fixture.pause()
      expect(paused.automation.changed_at).toBe(new Date(now + 60_000).toISOString())
    }
  } finally {
    clock.mockRestore()
    vi.unstubAllEnvs()
  }
})

// Statistics reconciliation starts only after a terminal execution has been observed.
test('unconfirmed submission fixtures do not carry settled execution statistics', () => {
  const { runs } = createRunFixtures(Date.now())
  const unconfirmed = runs.filter((run) =>
    ['pending', 'uncertain', 'disconnected', 'queued', 'running', 'skipped'].includes(
      run.execution.status
    )
  )
  expect(unconfirmed.some((run) => run.execution.status === 'disconnected')).toBe(true)
  for (const run of unconfirmed) {
    expect(run.execution_statistics, run.run_id).toBe(null)
  }
})

test.for(['execution', 'publication'] as const)(
  'resume updates only the disconnected %s axis',
  async (axis, t) => {
    const fixture = await startFixtureServer(t)

    const { blocks } = await fixture.parked()
    const runId = blocks.find((block) => block.axis === axis)!.run_id
    const { run: before } = await fixture.run(runId)
    const beforeSteps = await fixture.steps(runId)
    const abandonment = await fixture.request(`/api/admin/runs/${runId}/abandon`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-review-runs-admin-token': 'fixture-admin-token'
      },
      body: JSON.stringify({ reason: 'only preparation contradictions can be abandoned' })
    })
    expect(abandonment.status).toBe(409)
    const response = await fixture.request(`/api/admin/runs/${runId}/resume`, {
      method: 'POST',
      headers: { 'x-review-runs-admin-token': 'fixture-admin-token' }
    })
    expect(response.status).toBe(200)
    const { run: after } = await fixture.run(runId)
    expect(after.preparation).toStrictEqual(before.preparation)
    const status = axis === 'execution' ? 'uncertain' : 'pending'
    expect(after[axis].status).toBe(status)
    expect(after[axis === 'execution' ? 'publication' : 'execution']).toStrictEqual(
      before[axis === 'execution' ? 'publication' : 'execution']
    )
    for (const notice of before.notices) {
      expect(after.notices.find((item) => item.notice_id === notice.notice_id)).toStrictEqual({
        ...notice,
        status:
          notice.kind === 'attention' &&
          notice.axis === axis &&
          ['pending', 'delivering'].includes(notice.status)
            ? 'superseded'
            : notice.status
      })
    }
    const afterSteps = await fixture.steps(runId)
    validateRun(after, afterSteps.publication_steps)
    expect(afterSteps.publication_steps).toStrictEqual(
      beforeSteps.publication_steps.map((step) =>
        axis === 'publication' && step.status === 'disconnected'
          ? { ...step, status: 'pending', attempt_count: 0 }
          : step
      )
    )
    const events = await fixture.events(runId)
    expect(events.events).toContainEqual(
      expect.objectContaining({
        axis,
        from_status: 'disconnected',
        to_status: status,
        reason_code:
          axis === 'execution'
            ? 'SUBMISSION_RECOVERY_RESUMED_BY_OPERATOR'
            : 'PUBLICATION_RESUMED_BY_OPERATOR'
      })
    )
    const remaining = await fixture.parked()
    expect(remaining.blocks.some((block) => block.run_id === runId)).toBe(false)
    const replay = await fixture.request(`/api/admin/runs/${runId}/resume`, {
      method: 'POST',
      headers: { 'x-review-runs-admin-token': 'fixture-admin-token' }
    })
    expect(replay.status).toBe(409)
  }
)

test('resume rejects a preparation contradiction after execution has advanced', async (t) => {
  const fixture = await startFixtureServer(t)

  const { blocks } = await fixture.parked()
  const runId = blocks.find((block) => block.axis === 'preparation')?.run_id
  expect.assert(runId)
  const before = await fixture.run(runId)
  const response = await fixture.request(`/api/admin/runs/${runId}/resume`, {
    method: 'POST',
    headers: { 'x-review-runs-admin-token': 'fixture-admin-token' }
  })
  expect(response.status).toBe(409)
  expect(await fixture.run(runId)).toStrictEqual(before)
  expect(await fixture.parked()).toStrictEqual({ blocks })
})

test('scenario validation rejects statistics before execution reaches a terminal state', () => {
  const { runs, stepsByRun } = createRunFixtures(Date.now())
  const active = structuredClone(runs.find((run) => run.execution.status === 'running')!)
  active.execution_statistics = runs.find(
    (run) => run.execution_statistics !== null
  )!.execution_statistics
  expect(() => validateRun(active, stepsByRun.get(active.run_id) ?? [])).toThrow()
})

test('pending publication cannot have started while submission is uncertain', () => {
  const { runs, stepsByRun } = createRunFixtures(Date.now())
  const run = runs.find((item) => item.execution.status === 'uncertain')
  const publishing = runs.find((item) => item.publication.status === 'publishing')
  expect.assert(run && publishing)
  const steps = stepsByRun.get(publishing.run_id)
  expect.assert(steps?.length)
  run.publication.started_at = run.execution.updated_at
  run.publication.updated_at = run.execution.updated_at
  expect(() => validateRun(run, steps)).toThrow()
})

test('accepted submission replay keeps the preparation error only in its history', () => {
  const { runs, stepsByRun } = createRunFixtures(Date.now())
  const uncertain = runs.find((run) => run.execution.status === 'uncertain')
  expect.assert(uncertain)
  expect(uncertain.preparation).toMatchObject({
    status: 'failed',
    failure_code: 'SUBMISSION_STATE_UNCERTAIN'
  })
  expect(uncertain.notices).toHaveLength(0)
  const recovered = runs.find(
    (run) =>
      run.publication.status === 'published' &&
      run.preparation.failure_code === 'SUBMISSION_STATE_UNCERTAIN'
  )
  expect.assert(recovered)
  expect(recovered.preparation.status).toBe('failed')
  expect(recovered.failure_code).toBeNull()
  expect(recovered.notices).toHaveLength(0)
  const steps = stepsByRun.get(recovered.run_id) ?? []
  expect(
    eventsFor(recovered, steps)
      .filter((event) => event.axis === 'execution')
      .map((event) => [event.from_status, event.to_status, event.reason_code])
  ).toStrictEqual([
    [null, 'pending', null],
    ['pending', 'uncertain', 'SUBMISSION_STATE_UNCERTAIN'],
    ['uncertain', 'uncertain', 'SUBMISSION_RECOVERY_CLAIMED'],
    ['uncertain', 'queued', null],
    ['queued', 'succeeded', null]
  ])
  expect(() => validateRun(recovered, [])).not.toThrow()
  expect(() =>
    validateRun({ ...recovered, failure_code: uncertain.preparation.failure_code }, steps)
  ).toThrow()
})

test('a preparation retry can retain the submission code without execution recovery', () => {
  const { runs } = createRunFixtures(Date.now())
  for (const status of ['pending', 'skipped'] as const) {
    const run = runs.find(
      (item) =>
        item.execution.status === status &&
        item.preparation.status === (status === 'pending' ? 'pending' : 'failed')
    )
    expect.assert(run)
    const code = 'SUBMISSION_STATE_UNCERTAIN'
    run.preparation.started_at = run.created_at
    run.preparation.failure_code = code
    run.failure_code = code
    for (const notice of run.notices) {
      notice.reason_code = code
    }
    expect(() => validateRun(run, [])).not.toThrow()
    if (status === 'pending') {
      for (const failure_code of [null, 'OTHER']) {
        expect(() => validateRun({ ...run, failure_code }, [])).toThrow()
      }
    }
  }
})

test.for([
  ['preparation', 'give-up', 'pending', 'superseded', 'PREPARATION_GIVEN_UP_BY_OPERATOR'],
  ['execution', 'give-up', 'pending', 'superseded', 'SUBMISSION_RECOVERY_GIVEN_UP_BY_OPERATOR'],
  ['execution', 'give-up', 'delivering', 'superseded', 'SUBMISSION_RECOVERY_GIVEN_UP_BY_OPERATOR'],
  ['execution', 'give-up', 'delivered', 'delivered', 'SUBMISSION_RECOVERY_GIVEN_UP_BY_OPERATOR'],
  ['execution', 'give-up', 'failed', 'failed', 'SUBMISSION_RECOVERY_GIVEN_UP_BY_OPERATOR'],
  ['publication', 'give-up', 'pending', 'superseded', 'PUBLICATION_GIVEN_UP_BY_OPERATOR'],
  ['preparation', 'abandon', 'pending', 'superseded', 'PREPARATION_ABANDONED_BY_OPERATOR']
] as const)(
  '%s %s records the decision and moves a %s reminder to %s',
  async ([axis, action, initial, expected, reason], t) => {
    const fixture = await startFixtureServer(t)

    const { runs } = await fixture.runs(`${axis}_status=disconnected`)
    const original = runs.find((run) => run.notices[0]?.status === initial)
    expect.assert(original)
    const id = original.run_id

    const history = async () => (await fixture.events(id)).events
    const before = await history()
    const response = await fixture.request(`/api/admin/runs/${id}/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-review-runs-admin-token': 'fixture-admin-token'
      },
      body: JSON.stringify({ reason: 'stop waiting' })
    })
    expect(response.status).toBe(200)
    const { run } = await fixture.run(id)
    const after = await history()
    expect(after.slice(0, before.length)).toStrictEqual(before)
    const decisions = after.slice(before.length)
    expect(decisions).toHaveLength(axis === 'execution' ? 2 : 1)
    expect(decisions[0]).toMatchObject({
      axis,
      step_key: null,
      from_status: 'disconnected',
      to_status: 'failed',
      reason_code: reason,
      occurred_at: run[axis].finished_at
    })
    expect(run[axis].status).toBe('failed')
    expect(run.failure_code).toBe(reason)
    expect(original.notices).toContainEqual(expect.objectContaining({ kind: 'attention', axis }))
    expect(run.notices.slice(0, -1)).toStrictEqual([{ ...original.notices[0], status: expected }])
    expect(run.notices.at(-1)).toMatchObject({ axis, kind: 'failure', reason_code: reason })
    if (axis === 'execution') {
      expect(
        before.filter((event) => event.axis === axis).map((event) => event.reason_code)
      ).toContain('SUBMISSION_RECOVERY_CLAIMED')
      expect(run.execution.started_at).toBeNull()
      expect(run.publication.status).toBe('skipped')
      expect(decisions[1]).toMatchObject({
        axis: 'publication',
        from_status: 'pending',
        to_status: 'skipped',
        reason_code: 'PUBLICATION_ABANDONED'
      })
    }
    const { publication_steps } = await fixture.steps(id)
    validateRun(run, publication_steps)
  }
)

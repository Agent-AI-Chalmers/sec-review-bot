import type { IncomingMessage, ServerResponse } from 'node:http'

import type {
  OperationResponseById,
  RunEvent
} from '../../browser/features/runs/api-types.generated.ts'
import type { ParkedRun } from '../../browser/features/runs/api.ts'
import type { RunArtifactContentResponse } from '../../shared/artifact-content.ts'
import artifactContent from '../data/artifact-content.json' with { type: 'json' }
import {
  DECLARED_QUERY_PARAMS,
  DEV_PAGE_SIZE,
  eventsFor,
  type FixtureRun,
  type createRunFixtures
} from './generate.ts'

const ARTIFACT_LOAD_ERROR_RUN_ID = 'fixture-artifact-load-error'

export function createRunsHandler(
  { runs, stepsByRun }: ReturnType<typeof createRunFixtures>,
  now: () => number
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  // Capture the original timeline before the first operator mutation. The new state
  // alone cannot distinguish an operator decision from an ordinary failure.
  const histories = new Map<string, RunEvent[]>()
  function history(run: FixtureRun): RunEvent[] {
    let events = histories.get(run.run_id)
    if (!events) {
      events = eventsFor(run, stepsByRun.get(run.run_id) ?? [])
      histories.set(run.run_id, events)
    }
    return events
  }

  function supersedeAttention(run: FixtureRun, axis: RunEvent['axis']) {
    for (const notice of run.notices) {
      if (
        notice.kind === 'attention' &&
        notice.axis === axis &&
        ['pending', 'delivering'].includes(notice.status)
      ) {
        notice.status = 'superseded'
      }
    }
  }

  function conclude(run: FixtureRun, axis: RunEvent['axis'], reason: string) {
    const events = history(run)
    const timestamp = new Date(now()).toISOString()
    const end = (target: RunEvent['axis'], status: 'failed' | 'skipped', code: string) => {
      const phase = run[target]
      supersedeAttention(run, target)
      appendEvent(events, target, phase.status, status, code, timestamp)
      phase.status = status
      phase.finished_at = timestamp
      phase.updated_at = timestamp
    }
    end(axis, 'failed', reason)
    run.failure_code = reason
    if (axis === 'preparation') {
      run.preparation.failure_code = reason
      run.preparation.disconnect_reason = null
      if (
        reason === 'PREPARATION_ABANDONED_BY_OPERATOR' &&
        ['queued', 'running', 'uncertain'].includes(run.execution.status)
      ) {
        end('execution', 'failed', reason)
      }
    }
    if (run.publication.status === 'pending' || run.publication.status === 'publishing') {
      end('publication', 'skipped', 'PUBLICATION_ABANDONED')
    }
    run.notices.push({
      notice_id: `fixture-${run.run_id}-${reason}`,
      kind: 'failure',
      status: 'pending',
      axis,
      reason_code: reason,
      comment_url: null
    })
  }

  const parkedAxes = (run: FixtureRun) =>
    (['preparation', 'execution', 'publication'] as const).filter(
      (axis) => run[axis].status === 'disconnected'
    )
  const reasons: Record<ParkedRun['axis'], ParkedRun['reason']> = {
    preparation: 'EXECUTION_ALREADY_ADVANCED',
    execution: 'SUBMISSION_RECOVERY_EXHAUSTED',
    publication: 'PUBLICATION_RECONCILIATION_EXHAUSTED'
  }

  return async (request, response): Promise<void> => {
    const requestUrl = request.url
    if (requestUrl === undefined) {
      return
    }
    if (requestUrl.startsWith('/api/runs?')) {
      const url = new URL(requestUrl, 'http://fixture.local')
      const unknown = url.searchParams
        .keys()
        .filter((name) => !DECLARED_QUERY_PARAMS.has(name))
        .toArray()
      if (unknown.length > 0) {
        response.statusCode = 400
        response.end(
          JSON.stringify({
            error: 'unexpected query parameter',
            code: 'INVALID_QUERY'
          })
        )
        return
      }
      const limit = Number(url.searchParams.get('limit') ?? DEV_PAGE_SIZE)
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        response.statusCode = 400
        response.end(
          JSON.stringify({
            error: 'limit is invalid.',
            code: 'INVALID_QUERY'
          })
        )
        return
      }
      const cursorValue = url.searchParams.get('cursor')
      const cursor = decodeCursor(cursorValue)
      if (cursorValue !== null && cursor === null) {
        response.statusCode = 400
        response.end(
          JSON.stringify({
            error: 'cursor is invalid.',
            code: 'INVALID_QUERY'
          })
        )
        return
      }
      const from = url.searchParams.get('from')
      const to = url.searchParams.get('to')
      const executionStatus = url.searchParams.get('execution_status')
      const publicationStatus = url.searchParams.get('publication_status')
      const preparationStatus = url.searchParams.get('preparation_status')
      const sourcePlatform = url.searchParams.get('source_platform')
      const workflow = url.searchParams.get('workflow')
      const filtered = runs.filter(
        (run) =>
          (executionStatus === null || run.execution.status === executionStatus) &&
          (publicationStatus === null || run.publication.status === publicationStatus) &&
          // Fixtures always carry a preparation summary (see `validateRun`), matching the
          // store, which never returns a run without one.
          (preparationStatus === null || run.preparation?.status === preparationStatus) &&
          (sourcePlatform === null || run.source_platform === sourcePlatform) &&
          (from === null || run.created_at >= from) &&
          (to === null || run.created_at < to) &&
          (workflow === null || run.workflow === workflow) &&
          // Matches the store's `(created_at, run_id) < (cursor)` page walk.
          (cursor === null ||
            run.created_at < cursor.createdAt ||
            (run.created_at === cursor.createdAt && run.run_id < cursor.runId))
      )
      // The store walks pages by `(created_at, run_id)` descending, and the cursor below is
      // that same ordering; the fixture must apply it before slicing, or the cursor compares
      // against rows that were never ahead of it. The run list is built in scenario order,
      // and an active run's timestamp is anchored near now rather than at its newest
      // historical slot, so array order is not creation order. Without this sort the
      // predicate `created_at < cursor.createdAt` matched everything and every page repeated
      // the first one.
      const ordered = filtered.toSorted((left, right) =>
        left.created_at === right.created_at
          ? right.run_id.localeCompare(left.run_id)
          : right.created_at.localeCompare(left.created_at)
      )
      const page = ordered.slice(0, limit)
      const last = page.at(-1)
      const nextCursor =
        last === undefined || ordered.length <= limit
          ? null
          : Buffer.from(`${last.created_at}|${last.run_id}`).toString('base64url')
      response.end(JSON.stringify({ runs: page, next_cursor: nextCursor }))
      return
    }
    const runArtifactContentMatch = /^\/api\/runs\/([^/?]+)\/artifact\/content$/.exec(requestUrl)
    if (request.method === 'GET' && runArtifactContentMatch !== null) {
      const runId = decodeURIComponent(runArtifactContentMatch[1] ?? '')
      if (runId === ARTIFACT_LOAD_ERROR_RUN_ID) {
        response.statusCode = 503
        response.end(JSON.stringify({ error: 'review_runs_unavailable' }))
        return
      }
      const run = runs.find((item) => item.run_id === runId)
      if (run?.artifact_storage?.status !== 'available') {
        response.statusCode = 409
        response.end(JSON.stringify({ error: 'artifact_unavailable' }))
        return
      }
      response.end(
        JSON.stringify({
          ...artifactContent,
          files: {
            ...artifactContent.files,
            'manifest.json': artifactContent.files['manifest.json'].replace('__RUN_ID__', runId)
          }
        } satisfies RunArtifactContentResponse)
      )
      return
    }
    // Before the run-detail match below, which would otherwise read this fixed segment as a
    // run id. Mirrors `GET /v1/runs/parked`.
    const abandonMatch = /^\/api\/admin\/runs\/([^/?]+)\/abandon$/.exec(requestUrl)
    // Mirrors `POST /v1/admin/runs/{runId}/resume`: the same eligibility (a run in the
    // queue), the same credential, and the same transition to `uncertain`.
    const resumeMatch = /^\/api\/admin\/runs\/([^/?]+)\/resume$/.exec(requestUrl)
    // Mirrors `POST /v1/admin/runs/{runId}/give-up`: a required reason, the same credential,
    // and the disconnected axis concluded as the failure that names the operator.
    const giveUpMatch = /^\/api\/admin\/runs\/([^/?]+)\/give-up$/.exec(requestUrl)
    if (request.method === 'POST' && giveUpMatch !== null) {
      if (request.headers['x-review-runs-admin-token'] === undefined) {
        response.statusCode = 401
        response.end(JSON.stringify({ error: 'admin_token_required' }))
        return
      }
      const runId = decodeURIComponent(giveUpMatch[1] ?? '')
      const chunks: Buffer[] = []
      for await (const chunk of request as AsyncIterable<Buffer>) {
        chunks.push(Buffer.from(chunk))
      }
      const body = ((): Record<string, unknown> => {
        try {
          return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
        } catch {
          return {}
        }
      })()
      // The decision is never anonymous: a reason is recorded on every event it writes.
      if (typeof body.reason !== 'string' || body.reason.trim() === '') {
        response.statusCode = 400
        response.end(JSON.stringify({ error: 'reason_required' }))
        return
      }
      const run = runs.find((item) => item.run_id === runId)
      if (run === undefined) {
        response.statusCode = 404
        response.end(JSON.stringify({ error: 'not_found' }))
        return
      }
      const [axis] = parkedAxes(run)
      if (!axis) {
        response.statusCode = 409
        response.end(JSON.stringify({ error: 'not_disconnected' }))
        return
      }
      const reasonCode =
        axis === 'preparation'
          ? 'PREPARATION_GIVEN_UP_BY_OPERATOR'
          : axis === 'execution'
            ? 'SUBMISSION_RECOVERY_GIVEN_UP_BY_OPERATOR'
            : 'PUBLICATION_GIVEN_UP_BY_OPERATOR'
      conclude(run, axis, reasonCode)
      response.end(JSON.stringify({ run }))
      return
    }
    if (request.method === 'POST' && resumeMatch !== null) {
      if (request.headers['x-review-runs-admin-token'] === undefined) {
        response.statusCode = 401
        response.end(JSON.stringify({ error: 'admin_token_required' }))
        return
      }
      const runId = decodeURIComponent(resumeMatch[1] ?? '')
      const run = runs.find((item) => item.run_id === runId)
      if (run === undefined) {
        response.statusCode = 404
        response.end(JSON.stringify({ error: 'not_found' }))
        return
      }
      const [axis] = parkedAxes(run)
      if (!axis || (axis === 'preparation' && run.execution.status !== 'pending')) {
        response.statusCode = 409
        response.end(JSON.stringify({ error: 'not_resumable' }))
        return
      }
      const steps = stepsByRun.get(runId) ?? []
      const events = history(run)
      const timestamp = new Date(now()).toISOString()
      const toStatus = axis === 'publication' ? 'pending' : 'uncertain'
      const reasonCode =
        axis === 'preparation'
          ? 'PREPARATION_RESUMED_BY_OPERATOR'
          : axis === 'execution'
            ? 'SUBMISSION_RECOVERY_RESUMED_BY_OPERATOR'
            : 'PUBLICATION_RESUMED_BY_OPERATOR'
      appendEvent(events, axis, 'disconnected', toStatus, reasonCode, timestamp)
      if (axis === 'preparation') {
        run.preparation.status = 'uncertain'
        run.preparation.disconnect_reason = null
        run.preparation.attempt_count = 0
        run.preparation.failure_code = null
        run.preparation.updated_at = timestamp
      } else if (axis === 'execution') {
        run.execution.status = 'uncertain'
        run.execution.updated_at = timestamp
      } else {
        run.publication.status = 'pending'
        run.publication.updated_at = timestamp
      }
      if (axis === 'publication') {
        for (const step of steps) {
          if (step.status === 'disconnected') {
            step.status = 'pending'
            step.attempt_count = 0
            appendEvent(
              events,
              axis,
              'disconnected',
              toStatus,
              reasonCode,
              timestamp,
              step.step_key
            )
          }
        }
      }
      supersedeAttention(run, axis)
      response.end(JSON.stringify({ run }))
      return
    }
    if (request.method === 'POST' && abandonMatch !== null) {
      // Mirrors the real endpoint's contract closely enough for local use: an operator token
      // is required, the run must be in the queue, and success removes it from the queue.
      if (request.headers['x-review-runs-admin-token'] === undefined) {
        response.statusCode = 401
        response.end(JSON.stringify({ error: 'admin_token_required' }))
        return
      }
      const runId = decodeURIComponent(abandonMatch[1] ?? '')
      const run = runs.find((item) => item.run_id === runId)
      if (run === undefined) {
        response.statusCode = 404
        response.end(JSON.stringify({ error: 'not_found' }))
        return
      }
      if (run.preparation.status !== 'disconnected') {
        response.statusCode = 409
        response.end(JSON.stringify({ error: 'not_blocked_preparation' }))
        return
      }
      conclude(run, 'preparation', 'PREPARATION_ABANDONED_BY_OPERATOR')
      response.end(JSON.stringify({ run }))
      return
    }
    if (requestUrl === '/api/runs/parked') {
      const blocks = runs.flatMap((run) =>
        parkedAxes(run).map((axis) => ({
          run_id: run.run_id,
          axis,
          reason: reasons[axis],
          parked_at: run[axis].updated_at
        }))
      )
      blocks.sort(
        (a, b) => a.parked_at.localeCompare(b.parked_at) || a.run_id.localeCompare(b.run_id)
      )
      response.end(JSON.stringify({ blocks } satisfies OperationResponseById['listParkedRuns']))
      return
    }
    const stepsMatch = /^\/api\/runs\/([^/?]+)\/publication-steps$/.exec(requestUrl)
    if (stepsMatch) {
      const runId = decodeURIComponent(stepsMatch[1] ?? '')
      response.end(
        JSON.stringify({
          run_id: runId,
          publication_steps: stepsByRun.get(runId) ?? []
        } satisfies OperationResponseById['listRunPublicationSteps'])
      )
      return
    }
    const eventsMatch = /^\/api\/runs\/([^/?]+)\/events$/.exec(requestUrl)
    if (eventsMatch) {
      const runId = decodeURIComponent(eventsMatch[1] ?? '')
      const run = runs.find((item) => item.run_id === runId)
      if (!run) {
        response.statusCode = 404
        response.end(JSON.stringify({ error: 'not_found' }))
        return
      }
      response.end(
        JSON.stringify({
          run_id: run.run_id,
          events: history(run)
        } satisfies OperationResponseById['listRunEvents'])
      )
      return
    }
    const runMatch = /^\/api\/runs\/([^/?]+)$/.exec(requestUrl)
    if (runMatch) {
      const runId = decodeURIComponent(runMatch[1] ?? '')
      const run = runs.find((item) => item.run_id === runId)
      if (run) {
        // The run already carries its real axes. Forcing preparation to `disconnected` here
        // (as this used to) mislabelled every parked run as preparation-parked, including
        // the ones parked on execution or publication, and made their resume ineligible.
        response.end(JSON.stringify({ run }))
        return
      }
    }
  }
}

function appendEvent(
  events: RunEvent[],
  axis: RunEvent['axis'],
  from: string,
  to: string,
  reason: string,
  timestamp: string,
  stepKey: string | null = null
): void {
  events.push({
    event_id: Math.max(0, ...events.map((event) => event.event_id)) + 1,
    axis,
    step_key: stepKey,
    from_status: from,
    to_status: to,
    reason_code: reason,
    occurred_at: timestamp
  })
}

interface Cursor {
  createdAt: string
  runId: string
}

function decodeCursor(value: string | null): Cursor | null {
  if (value === null) {
    return null
  }
  const [createdAt, runId, extra] = Buffer.from(value, 'base64url').toString('utf8').split('|')
  if (createdAt === undefined || runId === undefined || extra !== undefined) {
    return null
  }
  return { createdAt, runId }
}

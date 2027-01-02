import type { ReviewRunRecord } from '../src/shapes.ts'

export function submissionRun(runId: string, status: 'pending' | 'uncertain'): ReviewRunRecord {
  const now = '2026-01-01T00:00:01.000Z'
  const pending = { started_at: null, finished_at: null, updated_at: now }
  return {
    run_id: runId,
    workflow: 'repository-review',
    source_platform: 'github',
    connector_id: 'github-integration:test',
    publish_context: {},
    preparation: {
      status: status === 'pending' ? 'preparing' : 'uncertain',
      attempt_count: 1,
      started_at: now,
      finished_at: null,
      updated_at: now,
      failure_code: null,
      disconnect_reason: null
    },
    execution: { ...pending, status },
    publication: { ...pending, status: 'pending' },
    created_at: now,
    failure_code: null,
    failure_message: null,
    artifact_storage: null,
    notices: []
  }
}

import type { FixtureRun, FixtureStep } from './generate.js'

export function validateRun(run: FixtureRun, steps: readonly FixtureStep[]): void {
  const fail = (reason: string): never => {
    throw new Error(`dev fixture ${run.run_id} describes an unreachable run: ${reason}`)
  }
  const execution = run.execution.status
  const preparation = run.preparation
  const publication = run.publication.status
  // `uncertain` and `disconnected` are mid-phase states, so a publication that reports one has
  // necessarily started: the axis reflects a step that may already have taken effect remotely.
  const startedPublication = [
    'publishing',
    'uncertain',
    'disconnected',
    'published',
    'failed'
  ].includes(publication)

  // Each axis records a start and an end, and the fixture must respect the same rules the store
  // enforces: a start exists once the phase has begun, an end exists once it is terminal, and
  // neither may be present on a phase that never got that far.
  if (
    preparation.started_at === null &&
    (preparation.status !== 'pending' || preparation.failure_code !== null)
  ) {
    fail('a claimed preparation retains its start when queued for retry')
  }
  const preparationFinished = preparation.status === 'submitted' || preparation.status === 'failed'
  if ((preparation.finished_at !== null) !== preparationFinished) {
    fail('preparation.finished_at is set exactly when the phase is terminal')
  }
  if (
    (run.execution.finished_at !== null) !==
    (execution === 'succeeded' || execution === 'failed' || execution === 'skipped')
  ) {
    fail('execution_finished_at is set exactly when the execution is terminal')
  }
  // An unconfirmed submission can end without ever establishing an execution start.
  if (['queued', 'running', 'succeeded'].includes(execution) && run.execution.started_at === null) {
    fail('an accepted execution requires a start')
  }
  if (
    ['pending', 'uncertain', 'disconnected', 'skipped'].includes(execution) &&
    run.execution.started_at !== null
  ) {
    fail('an unaccepted or skipped execution has no start')
  }
  if (startedPublication && run.publication.started_at === null) {
    fail('a claimed publication must have a start')
  }

  // Resume keeps the first claim time. A repair can skip an already-started publication.
  if (
    publication !== 'skipped' &&
    run.publication.started_at !== null &&
    execution !== 'succeeded'
  ) {
    fail(`publication ${publication} requires a succeeded execution`)
  }
  const startedAt = Date.parse(run.created_at)
  for (const [name, value] of [
    ['preparation.started_at', preparation.started_at],
    ['preparation.finished_at', preparation.finished_at],
    ['execution.started_at', run.execution.started_at],
    ['execution_finished_at', run.execution.finished_at],
    ['publication_started_at', run.publication.started_at]
  ] as const) {
    if (value !== null && Date.parse(value) < startedAt) {
      fail(`${name} must not precede created_at`)
    }
  }
  if (
    preparation.started_at !== null &&
    preparation.finished_at !== null &&
    Date.parse(preparation.finished_at) < Date.parse(preparation.started_at)
  ) {
    fail('preparation must not end before it started')
  }
  if (
    preparation.started_at !== null &&
    Date.parse(preparation.updated_at) < Date.parse(preparation.started_at)
  ) {
    fail('preparation.updated_at must not precede preparation.started_at')
  }
  if (
    run.execution.started_at !== null &&
    run.execution.finished_at !== null &&
    Date.parse(run.execution.finished_at) < Date.parse(run.execution.started_at)
  ) {
    fail('execution must not end before it was submitted')
  }
  if (execution === 'succeeded' && publication === 'skipped') {
    fail('a succeeded execution always has a publication to perform')
  }
  if ((execution === 'failed' || execution === 'skipped') && publication !== 'skipped') {
    fail('a terminal execution leaves nothing to publish')
  }
  if (execution === 'skipped' && preparation.status !== 'failed') {
    fail('execution is skipped only when preparation failed before it ran')
  }
  if ((execution === 'uncertain' || execution === 'disconnected') && publication !== 'pending') {
    // An unconfirmed submission may still be accepted, so it is not yet a conclusion that
    // nothing is publishable. Publication must stay `pending`; only a conclusive failure may
    // skip it, and the state machine has no `skipped -> pending` edge to undo an early skip.
    fail('an unconfirmed submission keeps its publication pending')
  }
  // Losing the submission response ends preparation but leaves execution recoverable.
  // Its historical error survives an accepted replay without a preparation failure notice.
  const lostResponse =
    preparation.status === 'failed' && preparation.failure_code === 'SUBMISSION_STATE_UNCERTAIN'
  const stoppedPreparation =
    preparation.status === 'failed' &&
    (preparation.failure_code === 'PREPARATION_GIVEN_UP_BY_OPERATOR' ||
      preparation.failure_code === 'PREPARATION_ABANDONED_BY_OPERATOR')
  if (
    execution === 'failed' &&
    run.execution.started_at === null &&
    !lostResponse &&
    !stoppedPreparation
  ) {
    fail('a failed execution without a start requires an unconfirmed submission')
  }
  if ((execution === 'uncertain' || execution === 'disconnected') && !lostResponse) {
    fail('submission recovery requires an unconfirmed handoff')
  }
  if (preparation.status === 'failed' && execution === 'pending') {
    fail('a failed preparation must resolve the pending execution')
  }
  if (
    preparation.status !== 'submitted' &&
    !lostResponse &&
    !stoppedPreparation &&
    execution !== 'pending' &&
    execution !== 'skipped' &&
    preparation.disconnect_reason === null
  ) {
    fail('advanced execution requires submission, recovery or a blocked preparation')
  }
  const failedAxis =
    stoppedPreparation || execution === 'skipped'
      ? 'preparation'
      : execution === 'failed'
        ? 'execution'
        : publication === 'failed'
          ? 'publication'
          : null
  // Give up appends a failure notice after any earlier attention notices.
  const failure = run.notices.find((notice) => notice.kind === 'failure')
  if (
    (failure?.axis ?? null) !== failedAxis ||
    (failure && failure.reason_code !== run.failure_code)
  ) {
    fail('the failure notice must match the phase and reason that ended the run')
  }
  if (
    failedAxis === null &&
    preparation.status !== 'disconnected' &&
    execution !== 'disconnected' &&
    publication !== 'disconnected' &&
    run.notices.some((notice) => notice.status === 'pending' || notice.status === 'delivering')
  ) {
    fail('only a failed or disconnected run has an outstanding notice')
  }
  const attentionReasons = {
    preparation: preparation.disconnect_reason,
    execution: 'SUBMISSION_RECOVERY_EXHAUSTED',
    publication: 'PUBLICATION_RECOVERY_EXHAUSTED'
  }
  for (const axis of ['preparation', 'execution', 'publication'] as const) {
    if (run[axis].status !== 'disconnected') {
      continue
    }
    const attention = run.notices.find(
      (notice) => notice.kind === 'attention' && notice.axis === axis
    )
    if (!attention || attention.reason_code !== attentionReasons[axis]) {
      fail(`a disconnected ${axis} requires an attention notice`)
    }
  }
  if (
    preparation.status === 'submitted' &&
    !['uncertain', 'disconnected', 'queued', 'running', 'succeeded', 'failed'].includes(execution)
  ) {
    fail('a submitted preparation means the run has moved on to the Execution Gateway lifecycle')
  }
  if (run.execution_statistics !== null && !['succeeded', 'failed'].includes(execution)) {
    fail('execution statistics require a terminal execution')
  }
  if (run.artifact_storage !== null && !['succeeded', 'failed'].includes(execution)) {
    fail('the execution archive is only reported at execution terminal')
  }
  if (execution === 'pending' && preparation.status === 'pending') {
    if (run.failure_code !== preparation.failure_code) {
      fail('a pending retry reports the current preparation error')
    }
  } else if (failedAxis !== null) {
    if (run.failure_code === null) {
      fail('a terminal failure carries its failure code')
    }
  } else if (
    run.failure_code !== null &&
    execution !== 'uncertain' &&
    execution !== 'disconnected'
  ) {
    fail('unexpected run failure code outside failure, preparation retry or submission recovery')
  }
  if (run.created_at > run.execution.updated_at) {
    fail('execution.updated_at must not precede created_at')
  }
  if (run.execution.started_at !== null && run.execution.started_at < run.created_at) {
    fail('execution.started_at must not precede created_at')
  }
  if (run.execution.started_at !== null && run.execution.started_at > run.execution.updated_at) {
    fail('execution.started_at must not follow execution.updated_at')
  }
  if (run.publication.finished_at !== null) {
    if (run.publication.finished_at < run.created_at) {
      fail('publication_finished_at must not precede created_at')
    }
    if (
      run.publication.started_at !== null &&
      run.publication.finished_at < run.publication.started_at
    ) {
      fail('a publication must not end before it started')
    }
  }
  if (
    run.publication.started_at !== null &&
    run.publication.started_at < run.execution.updated_at
  ) {
    fail('a started publication must not precede the execution it publishes')
  }
  // `updated_at` is the axis' write time, so it can never precede the start it moved past, and
  // it is what a running publication advances while its bounds stay fixed.
  if (run.publication.started_at !== null) {
    if (run.publication.updated_at < run.publication.started_at) {
      fail('publication.updated_at must not precede publication.started_at')
    }
    if (publication === 'publishing' && run.publication.updated_at === run.publication.started_at) {
      fail('a running publication keeps being written, so updated_at moves past its start')
    }
  }
  // A finished publication exists exactly for the terminal outcomes; a skipped one never
  // started, so it has an end but no start.
  const publicationFinished =
    publication === 'published' || publication === 'failed' || publication === 'skipped'
  if ((run.publication.finished_at !== null) !== publicationFinished) {
    fail('publication_finished_at is set exactly when the publication is terminal')
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(run.run_id)) {
    fail('run ids are UUID v4, as Review Runs assigns them')
  }

  if (steps.length > 0 && run.publication.started_at === null) {
    fail('publication steps only exist once the publication has started')
  }
  if (startedPublication && publication !== 'published' && steps.length === 0) {
    fail('expected steps for this publication scenario')
  }
  if (publication === 'published' && steps.some((step) => step.status !== 'succeeded')) {
    fail('a published run has only succeeded steps')
  }
  if (publication === 'publishing' && steps.every((step) => step.status === 'succeeded')) {
    fail('a publishing run still has work outstanding')
  }
  if (publication === 'failed') {
    if (run.failure_code === 'PUBLICATION_GIVEN_UP_BY_OPERATOR') {
      if (!steps.some((step) => step.status === 'disconnected')) {
        fail('giving up publication preserves the unresolved step')
      }
    } else if (steps.filter((step) => step.status === 'terminal_failed').length !== 1) {
      fail('a failed publication has exactly one terminal step')
    }
  }
}

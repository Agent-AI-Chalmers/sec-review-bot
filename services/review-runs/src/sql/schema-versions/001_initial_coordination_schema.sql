-- The durable review trunk: one row per admitted task, carrying only its identity and the
-- fields shared across all three lifecycle axes. Preparation, execution, and publication each
-- keep their own state machine in preparations, executions, and publications.
CREATE TABLE review_runs (
  run_id text PRIMARY KEY,
  connector_id text NOT NULL,
  workflow text NOT NULL,
  source_platform text NOT NULL CHECK (source_platform IN ('github')),
  ingress_kind text,
  ingress_key text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (connector_id, ingress_kind, ingress_key),
  -- Redundant as a key (run_id is already unique) but required as a foreign-key target: the axis
  -- tables reference (run_id, connector_id) together so an axis row cannot claim a connector the
  -- trunk does not own.
  UNIQUE (run_id, connector_id)
);

COMMENT ON TABLE review_runs IS
  'Durable review identity: the externally admitted task and the fields that span all three lifecycle axes. Preparation, execution, and publication each keep their own state machine and their own input in preparations, executions, and publications.';
COMMENT ON COLUMN review_runs.run_id IS
  'Stable review identity assigned at admission, before preparation, execution, or publication begins, and shared with the Execution.';
COMMENT ON COLUMN review_runs.connector_id IS
  'Coordination namespace that owns the run, such as one configured GitHub App connector.';
COMMENT ON COLUMN review_runs.workflow IS
  'Workflow contract used to validate, submit, observe, and publish this review.';
COMMENT ON COLUMN review_runs.source_platform IS
  'Source code hosting platform used for stable aggregation across connector instances.';
COMMENT ON COLUMN review_runs.ingress_kind IS
  'Class of external request that admitted the run, used with ingress_key for replay deduplication.';
COMMENT ON COLUMN review_runs.ingress_key IS
  'Connector-supplied idempotency key for the external request, scoped by connector_id and ingress_kind.';
COMMENT ON COLUMN review_runs.created_at IS
  'Time Review Runs durably admitted the run.';
COMMENT ON COLUMN review_runs.updated_at IS
  'Row mtime for the trunk row: last time identity metadata or an ingress checkpoint changed. Lifetime progress and per-axis input live on the axis tables.';

-- Serves the run list's keyset pagination: newest first within one connector, with run_id as
-- the tie breaker, so a page reads its rows from the index instead of sorting every run.
CREATE INDEX review_runs_list_idx
  ON review_runs (connector_id, created_at DESC, run_id DESC);

-- Preparation is a separately claimable unit of work. Its protocol deliberately
-- contains no provider-specific columns: connectors own the interpretation of
-- their preparation inputs and the external side effects used to construct them.
CREATE TABLE preparations (
  run_id text PRIMARY KEY,
  connector_id text NOT NULL,
  input_version text NOT NULL,
  input jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'preparing', 'uncertain', 'disconnected', 'submitted', 'failed')),
  available_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  claim_token uuid,
  claimed_at timestamptz,
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  -- The failure fields describe the current attempt while it is in flight and the reason the
  -- row cannot continue once it is terminal. A claim clears them for the new attempt, so they
  -- cannot be the place a lease expiry looks for "what went wrong last time"; that is
  -- last_failure_code / last_failure_message below.
  failure_code text,
  failure_message text,
  last_failure_code text,
  last_failure_message text,
  started_at timestamptz,
  finished_at timestamptz,
  -- Why preparation is `disconnected`: automatic work stopped without reaching a conclusion, and
  -- only a person can decide what happens next. It is a durable "do not retry this by itself"
  -- record: without it, every coordination pass would select the same row, fail the same way, and
  -- roll back, so a single stuck run would starve every other run in the pass. NULL in every
  -- other state, which the CHECK below pins.
  disconnect_reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (
    (status = 'preparing' AND claim_token IS NOT NULL AND claimed_at IS NOT NULL)
    OR (status <> 'preparing' AND claim_token IS NULL AND claimed_at IS NULL)
  ),
  -- Only a disconnected row carries a reason, and a disconnected row always carries one.
  CHECK ((status = 'disconnected') = (disconnect_reason IS NOT NULL)),
  -- A preparation that has ever been claimed keeps its start even after a retry or an expired
  -- lease returns it to `pending`, because the phase really did begin; only a never-claimed row
  -- has no start. Every non-pending state therefore implies a start, and only the terminal ones
  -- carry an end.
  CHECK (
    CASE status
      WHEN 'pending' THEN finished_at IS NULL
      WHEN 'preparing' THEN started_at IS NOT NULL AND finished_at IS NULL
      WHEN 'uncertain' THEN started_at IS NOT NULL AND finished_at IS NULL
      WHEN 'disconnected' THEN started_at IS NOT NULL AND finished_at IS NULL
      ELSE started_at IS NOT NULL AND finished_at IS NOT NULL
    END
  ),
  FOREIGN KEY (run_id, connector_id)
    REFERENCES review_runs (run_id, connector_id) ON DELETE CASCADE
);

COMMENT ON TABLE preparations IS
  'Provider-neutral, durable preparation work for one review run. Connectors own how work is reconstructed and executed.';
COMMENT ON COLUMN preparations.run_id IS
  'Review run whose Execution input is being prepared.';
COMMENT ON COLUMN preparations.connector_id IS
  'Connector namespace allowed to claim and complete this preparation.';
COMMENT ON COLUMN preparations.input_version IS
  'Connector-defined version of input. Review Runs treats the input as opaque.';
COMMENT ON COLUMN preparations.input IS
  'Connector-owned, replayable preparation input. It contains no Review Runs-defined provider fields.';
COMMENT ON COLUMN preparations.status IS
  'Preparation lifecycle: pending (waiting for a preparer), preparing (a preparer currently owns the claim), uncertain (the claim lapsed and it is unknown whether the prepared input reached Review Runs), disconnected (automatic work stopped without a conclusion; a person must decide), submitted (input handed to the Execution), failed (terminal). An expired claim returns to uncertain, never to pending; expiry after the retry budget is exhausted is terminal.';
COMMENT ON COLUMN preparations.available_at IS
  'Earliest time a pending preparation may be claimed. Retry backoff is durable so a process restart cannot bypass it.';
COMMENT ON COLUMN preparations.claim_token IS
  'Fencing token held by the current preparer; stale owners cannot save input or queue the run.';
COMMENT ON COLUMN preparations.claimed_at IS
  'Last acquisition or renewal time for the current preparation claim.';
COMMENT ON COLUMN preparations.attempt_count IS
  'Number of claims taken, including the one admission makes. A claim is counted when it is taken, not when it succeeds, so a failed or expired attempt still advances this value: it is the budget MAX_PREPARATION_ATTEMPTS is compared against, and the attempt number handed to the connector for its retry policy.';
COMMENT ON COLUMN preparations.failure_code IS
  'Machine-readable reason for the current failure: set by a retryable failure or by a terminal one, and cleared when the work is claimed again. NULL while an attempt is in flight and has not failed.';
COMMENT ON COLUMN preparations.failure_message IS
  'Operator-readable detail associated with failure_code. Cleared together with it on a new claim.';
COMMENT ON COLUMN preparations.last_failure_code IS
  'Most recent failure recorded by any attempt, kept across re-claims because a claim clears failure_code. A lease expiry that exhausts the retry budget reports this instead of the generic exhaustion code, so the last real reason survives the gap between a failure and the row dying on its next lease.';
COMMENT ON COLUMN preparations.last_failure_message IS
  'Operator-readable detail associated with last_failure_code, kept across re-claims for the same reason.';
COMMENT ON COLUMN preparations.started_at IS
  'Immutable instant a preparer first claimed this work, i.e. the preparation phase began; NULL while it is still pending. Written once, so a retry that returns the row to pending and claims it again does not move it. Distinct from claimed_at, which is the current lease and is renewed on every heartbeat.';
COMMENT ON COLUMN preparations.finished_at IS
  'Immutable instant the preparation axis reached a terminal state (submitted or failed); NULL while it is pending, preparing, uncertain, or disconnected. Written once, in the same UPDATE that sets the terminal status. Distinct from updated_at, which also moves on claim heartbeats and input checkpoints and therefore cannot mark the phase end.';
COMMENT ON COLUMN preparations.disconnect_reason IS
  'Why preparation is `disconnected`: the automatic path stopped without a conclusion and a person must decide. Non-NULL means coordination deliberately skips this row instead of retrying a transition that must keep failing. Cleared when an operator resumes the row into `uncertain`, or concludes it.';

-- Claims span two states in one queue. Expiry and operator lookups each select a single state.
CREATE INDEX preparations_claimable_idx
  ON preparations (connector_id, updated_at, run_id)
  WHERE status IN ('pending', 'uncertain');
CREATE INDEX preparations_by_status_idx
  ON preparations (connector_id, status, updated_at, run_id);

-- Durable intent precedes the external object write. The intent retains everything needed
-- to finish submission after the uploader dies; selected is the sole attachment authority.
CREATE TABLE input_bundle_candidates (
  run_id text NOT NULL,
  connector_id text NOT NULL,
  digest text NOT NULL CHECK (digest ~ '^sha256:[0-9a-f]{64}$'),
  reference jsonb NOT NULL CHECK (jsonb_typeof(reference) = 'object'),
  input jsonb NOT NULL CHECK (jsonb_typeof(input) = 'object'),
  publish_context jsonb NOT NULL CHECK (jsonb_typeof(publish_context) = 'object'),
  reserved_by uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('reserved', 'present', 'selected', 'abandoned')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (run_id, digest),
  CHECK (reference->>'digest' IS NOT NULL AND reference->>'digest' = digest),
  CHECK (input->'input_bundle' IS NOT NULL AND input->'input_bundle' = reference),
  FOREIGN KEY (run_id, connector_id)
    REFERENCES review_runs (run_id, connector_id) ON DELETE CASCADE
);
COMMENT ON TABLE input_bundle_candidates IS
  'Run-local immutable input intents: reserve before upload, confirm presence, then select atomically with prepared submission. reserved_by records provenance; only the current unexpired preparation claim authorizes mutations.';
COMMENT ON COLUMN input_bundle_candidates.updated_at IS
  'Last state transition, retained on identical replay so abandoned retention has a stable start.';
CREATE UNIQUE INDEX input_bundle_candidates_one_selected_idx
  ON input_bundle_candidates (run_id) WHERE status = 'selected';
CREATE INDEX input_bundle_candidates_unfinished_idx
  ON input_bundle_candidates (connector_id, run_id, created_at)
  WHERE status IN ('reserved', 'present');

-- Execution is the second lifecycle axis, after preparation and before publication. It has no
-- externally claimable owner (Review Runs observes the Execution), so its claim token only
-- fences replay of an uncertain submission. It deliberately mirrors the axis shape:
-- run_id + connector_id + status + failure + claim/lease + timestamps.
CREATE TABLE executions (
  run_id text PRIMARY KEY,
  connector_id text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'queued', 'running', 'uncertain', 'disconnected', 'succeeded', 'skipped', 'failed')),
  input jsonb,
  started_at timestamptz,
  finished_at timestamptz,
  failure_code text,
  failure_message text,
  artifact_storage jsonb,
  workflow_result jsonb,
  claim_token uuid,
  claimed_at timestamptz,
  -- Recovery replays whose acceptance remains unknown; claims alone do not spend this budget.
  unresolved_recovery_count integer NOT NULL DEFAULT 0
    CHECK (unresolved_recovery_count >= 0),
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- A recovery claim exists only while the submission result is unknown: `claimSubmissionRecovery`
  -- takes it on `uncertain`, and every path that leaves `uncertain` clears it. Pinning that to the
  -- status mirrors `preparations`, which ties its token to `preparing`. The implication is one-way
  -- on purpose: an `uncertain` row has no claim until a recovery takes one, but no other state may
  -- hold a token at all. Without this, a `queued` or `succeeded` row could keep a token no read
  -- path expects, and it would only surface later as a stale recovery lease.
  CHECK (
    (claim_token IS NULL AND claimed_at IS NULL)
    OR (
      status = 'uncertain'
      AND claim_token IS NOT NULL
      AND claimed_at IS NOT NULL
    )
  ),
  -- The start/end pair is the phase's own timing, so its presence is pinned to the status
  -- rather than left to each UPDATE. `pending` and `uncertain` have neither: the input has not
  -- been accepted, so execution has not begun. `queued` and `running` are in flight, so they
  -- have a start and no end.
  --
  -- A terminal state can be end-only. `skipped` never ran at all (preparation failed before the
  -- Execution was called), and `failed` reaches that shape when a replay of an uncertain submission
  -- is rejected: the Execution never accepted it, so execution still never began. Both conclude the
  -- axis without a start, which is why a measured duration requires started_at to be non-null.
  CHECK (
    CASE status
      WHEN 'pending' THEN started_at IS NULL AND finished_at IS NULL
      WHEN 'uncertain' THEN started_at IS NULL AND finished_at IS NULL
      WHEN 'disconnected' THEN started_at IS NULL AND finished_at IS NULL
      WHEN 'queued' THEN started_at IS NOT NULL AND finished_at IS NULL
      WHEN 'running' THEN started_at IS NOT NULL AND finished_at IS NULL
      ELSE finished_at IS NOT NULL
    END
  ),
  -- An axis row belongs to the connector that owns its run. Without this, a row written under the
  -- wrong connector would be invisible to the reads that join on connector_id, and would surface
  -- as a "missing axis" corruption instead of a rejected write.
  FOREIGN KEY (run_id, connector_id)
    REFERENCES review_runs (run_id, connector_id) ON DELETE CASCADE
);

COMMENT ON TABLE executions IS
  'Run-level state machine for Execution submission and execution. One row per run, created at admission.';
COMMENT ON COLUMN executions.status IS
  'Execution-side lifecycle only: pending until the prepared input is submitted, then active execution. uncertain means a submission may have reached the Execution provider and automation is retrying the idempotent request. disconnected means that retry budget is exhausted and automation has stopped without asserting failure; an operator must resume recovery or explicitly abandon the run. skipped means execution never ran because preparation failed.';
COMMENT ON COLUMN executions.input IS
  'Prepared Execution request, including artifact references. Retained so an uncertain submission can be replayed safely.';
COMMENT ON COLUMN executions.started_at IS
  'Immutable instant the prepared Execution input was accepted and execution began, i.e. the execution axis start. NULL until then, and also NULL for a skipped execution, which is concluded without ever having started. Written once and never moved, so a recovery replay cannot shorten a measured duration. Named to match preparations.started_at and publications.started_at: each axis ends its phase in finished_at.';
COMMENT ON COLUMN executions.finished_at IS
  'Immutable instant the execution axis reached a terminal state (succeeded, failed, or skipped); NULL while it is still pending, queued, running, or uncertain. Written once, in the same UPDATE that sets the terminal status. Distinct from observed_at, which also moves on every successful poll and therefore cannot mark the phase end. skipped deliberately has an end but no started_at: preparation failed before the Execution was called, so the axis is concluded without ever having started, and finished_at - started_at is only meaningful when started_at is non-null.';
COMMENT ON COLUMN executions.failure_code IS
  'Machine-readable reason for a submission, polling, or execution failure; NULL when preparation failed instead (see preparations.failure_code).';
COMMENT ON COLUMN executions.failure_message IS
  'Operator-readable detail associated with failure_code.';
COMMENT ON COLUMN executions.artifact_storage IS
  'Execution-reported terminal execution archive storage result and immutable object reference when available.';
COMMENT ON COLUMN executions.workflow_result IS
  'Terminal successful workflow result returned by the Execution and consumed by the connector publisher.';
COMMENT ON COLUMN executions.claim_token IS
  'Fencing token held while reconciling an Execution submission whose acceptance was uncertain. Not a long-running lease: the replay is short and the Execution provider owns request idempotency.';
COMMENT ON COLUMN executions.claimed_at IS
  'When the current recovery claim was taken; a stale claim is reclaimed after the claim timeout.';
COMMENT ON COLUMN executions.unresolved_recovery_count IS
  'Number of recovery replays that ended with the outcome still unknown. The row stays uncertain on each one; when this reaches the recovery budget it becomes disconnected, stopping automation without asserting that the Execution did not accept the run. Automatic work never clears it - that is what bounds a run''s automatic recovery rather than one owner''s tenure - and only an operator resume resets it, which grants a fresh budget by design.';
COMMENT ON COLUMN executions.observed_at IS
  'Last time polling successfully confirmed the run state. Informational: it never drives claim expiry.';
COMMENT ON COLUMN executions.created_at IS
  'Time the execution axis was created with the run at admission.';
COMMENT ON COLUMN executions.updated_at IS
  'Time any execution-axis column last changed.';

CREATE INDEX executions_status_idx
  ON executions (status, updated_at);

CREATE INDEX executions_recovery_idx
  ON executions (connector_id, status, claimed_at);

-- Every run has one publication row. Keeping this state separate means a
-- successful review remains successful even if delivery to the connector fails.
CREATE TABLE publications (
  run_id text PRIMARY KEY,
  connector_id text NOT NULL,
  input jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'publishing', 'uncertain', 'disconnected', 'published', 'failed', 'skipped')),
  claim_token uuid,
  claimed_at timestamptz,
  failure_code text,
  failure_message text,
  started_at timestamptz,
  finished_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Step uncertainty changes the axis projection without releasing its publisher.
  -- Release clears both lease fields; an expired lease keeps them until takeover.
  CONSTRAINT publications_ownership_check CHECK (
    (status IN ('publishing', 'uncertain', 'disconnected')
      AND claim_token IS NOT NULL AND claimed_at IS NOT NULL)
    OR (status NOT IN ('publishing', 'uncertain', 'disconnected')
      AND claim_token IS NULL AND claimed_at IS NULL)
  ),
  -- `pending` has no end, but may have a start: a retryable failure returns the row to pending
  -- while the phase is still running. `uncertain` and `disconnected` are mid-phase for the same
  -- reason: they say something about one step, not that the phase ended. `skipped` has an end and
  -- may have no start, because execution can fail before there was ever anything to publish.
  CHECK (
    CASE status
      WHEN 'pending' THEN finished_at IS NULL
      WHEN 'publishing' THEN started_at IS NOT NULL AND finished_at IS NULL
      WHEN 'uncertain' THEN started_at IS NOT NULL AND finished_at IS NULL
      WHEN 'disconnected' THEN started_at IS NOT NULL AND finished_at IS NULL
      WHEN 'skipped' THEN finished_at IS NOT NULL
      ELSE started_at IS NOT NULL AND finished_at IS NOT NULL
    END
  ),
  -- Publication is read with an inner join, so a row under the wrong connector would drop the
  -- whole run from every read rather than merely hiding the axis.
  FOREIGN KEY (run_id, connector_id)
    REFERENCES review_runs (run_id, connector_id) ON DELETE CASCADE
);

COMMENT ON TABLE publications IS
  'Run-level state machine for publishing a successful workflow result through its connector.';
COMMENT ON COLUMN publications.run_id IS
  'Review run whose terminal workflow result is being published.';
COMMENT ON COLUMN publications.connector_id IS
  'Connector namespace allowed to claim and complete this publication.';
COMMENT ON COLUMN publications.input IS
  'Connector-owned publish context, such as repository and pull request identity; it selects the publication target and is never sent to the Execution.';
COMMENT ON COLUMN publications.status IS
  'Overall delivery state: pending (no publisher yet), publishing (a publisher owns it), uncertain (a step may have taken effect remotely and is being reconciled), disconnected (automatic reconciliation stopped; an operator must decide), published, permanently failed, or not applicable.';
COMMENT ON COLUMN publications.claim_token IS
  'Fencing token held by the current publisher; all step and final-state writes require this owner.';
COMMENT ON COLUMN publications.claimed_at IS
  'Claim heartbeat time used to reclaim publication work after a publisher stops making progress.';
COMMENT ON COLUMN publications.failure_code IS
  'Machine-readable reason the overall publication failed or was returned for retry.';
COMMENT ON COLUMN publications.failure_message IS
  'Operator-readable detail associated with the publication failure.';
COMMENT ON COLUMN publications.started_at IS
  'Immutable instant the publication was first claimed and began publishing; NULL while it is still pending or was skipped before it started. Written once, so a retryable failure that returns the row to pending and claims it again does not move it. Distinct from claimed_at, which is the current lease and is renewed on every heartbeat.';
COMMENT ON COLUMN publications.finished_at IS
  'Immutable instant the publication axis reached a terminal state (published, failed, or skipped), in the same statement that sets the terminal status. Together with started_at it times the phase; for a skipped publication started_at is NULL because the phase never began. The successful instant is finished_at read together with status = published; a separate published_at column would hold the same value on every successful row and nothing on the others.';
COMMENT ON COLUMN publications.updated_at IS
  'Time the publication state, claim heartbeat, or failure information last changed.';

-- Publication coordination is connector-scoped and selects work by lifecycle state and age.
CREATE INDEX publications_claimable_idx
  ON publications (connector_id, status, updated_at);

-- A publication may require several externally visible actions. Persisting each
-- action prevents a retry from repeating steps that already succeeded.
CREATE TABLE publication_steps (
  connector_id text NOT NULL,
  run_id text NOT NULL,
  step_key text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'uncertain', 'disconnected', 'succeeded', 'failed', 'terminal_failed')),
  -- How many times this step has been claimed, and when the latest claim began. A step that is
  -- found `running` belongs to a publisher that died mid-effect: the new owner cannot tell from
  -- the status alone whether the side effect already happened. These two columns make that
  -- knowable (`attempt_count > 1` means an earlier owner started it), so the connector can
  -- reconcile against the remote object instead of blindly repeating the call. They are
  -- diagnostics, not a lease: publication ownership still comes from `publications.claim_token`.
  --
  -- This is also the step's retry budget, compared against MAX_PUBLICATION_STEP_ATTEMPTS. Budget
  -- and "has anyone started this" are deliberately the same number: an attempt that began is an
  -- attempt spent, whether it ended in a recorded failure or in a publisher that vanished. There
  -- is no separate failure counter, because a failure total is derivable from the `failed`
  -- transitions recorded on this row, and a second maintained counter could drift from them.
  attempt_count integer NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  unresolved_recovery_count integer NOT NULL DEFAULT 0 CHECK (unresolved_recovery_count >= 0),
  last_attempt_at timestamptz,
  -- The publication token that took the current attempt, so a reclaim can tell "a different
  -- owner is taking over a step the previous owner left running" from "this owner is claiming the
  -- step it already holds". Without it the second case would look identical to the first: a step
  -- left `running` is claimable, so the same owner calling twice would silently start a second
  -- attempt and corrupt the attempt count that reconciliation depends on. NULL while the step has
  -- not been claimed, or once it reached a terminal state.
  claimed_by uuid,
  remote_object_id text,
  remote_object_url text,
  failure_code text,
  failure_message text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (connector_id, run_id, step_key),
  -- Steps are read and completed under the connector that owns the run, so a row written under a
  -- different connector would be invisible to those reads instead of being rejected. Reference
  -- (run_id, connector_id) together so the trunk decides which connector may own a step.
  FOREIGN KEY (run_id, connector_id)
    REFERENCES review_runs (run_id, connector_id) ON DELETE CASCADE
);

COMMENT ON TABLE publication_steps IS
  'Per-side-effect progress for a connector publication, retained across claims and process restarts.';
COMMENT ON COLUMN publication_steps.connector_id IS
  'Connector namespace that owns the publication step.';
COMMENT ON COLUMN publication_steps.run_id IS
  'Review run whose publication contains this step.';
COMMENT ON COLUMN publication_steps.step_key IS
  'Stable connector-defined identity of one publication side effect within the run.';
COMMENT ON COLUMN publication_steps.status IS
  'Step lifecycle. running is an active publisher-owned side effect; uncertain is a prior side effect whose remote outcome is being reconciled; disconnected means automatic reconciliation stopped without an outcome and needs operator action; terminal_failed requires a confirmed absence or deterministic rejection.';
COMMENT ON COLUMN publication_steps.claimed_by IS
  'Publication token that owns the current running attempt. A step may be reclaimed only when this differs from the caller''s token, so an owner cannot start a second attempt on a step it already holds.';
COMMENT ON COLUMN publication_steps.attempt_count IS
  'How many times this step has been claimed and started, and the step''s retry budget: a failed step is claimable again only while this is below MAX_PUBLICATION_STEP_ATTEMPTS. More than one means an earlier owner began the side effect, so a new owner must reconcile against the remote object instead of assuming nothing happened. An attempt counts once it begins, so an owner that died before recording anything still spent one.';
COMMENT ON COLUMN publication_steps.unresolved_recovery_count IS
  'How many automatic remote reconciliations of an uncertain step did not yield a conclusive answer. It is separate from attempt_count because reads do not spend permission to repeat the external write. Reaching the recovery budget moves the step to disconnected.';
COMMENT ON COLUMN publication_steps.last_attempt_at IS
  'When the latest claim of this step started; NULL until it is claimed once. Together with attempt_count it distinguishes a never-started step from one whose owner died mid-effect.';
COMMENT ON COLUMN publication_steps.remote_object_id IS
  'Stable identifier returned by the external system after the side effect succeeds, used for reconciliation.';
COMMENT ON COLUMN publication_steps.remote_object_url IS
  'Operator-facing URL of the external object created or reused by the successful step.';
COMMENT ON COLUMN publication_steps.failure_code IS
  'Machine-readable reason for the most recent failed step execution.';
COMMENT ON COLUMN publication_steps.failure_message IS
  'Operator-readable detail for the most recent failed step execution.';
COMMENT ON COLUMN publication_steps.created_at IS
  'Time the connector fixed the publication step set for this run.';
COMMENT ON COLUMN publication_steps.updated_at IS
  'Time the step state, remote identity, or failure information last changed.';

-- Append-only log of coordination-side state transitions, so an operator can see how a
-- run reached its current state instead of reconstructing it from row mtimes or process
-- logs. The live snapshot tables remain the source of truth for "now"; this table is an
-- audit trail. It deliberately records only Review Runs coordination axes: the Execution's
-- own execution history lives in Temporal and is not duplicated here.
CREATE TABLE review_run_events (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id text NOT NULL,
  connector_id text NOT NULL,
  axis text NOT NULL CHECK (axis IN ('execution', 'preparation', 'publication')),
  -- Null when the axis row itself moved. Only publication is made of steps, so only a
  -- publication event can name the step that moved instead.
  step_key text CHECK (step_key IS NULL OR axis = 'publication'),
  from_status text,
  to_status text NOT NULL,
  reason_code text,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- Events are read with a connector filter, so a row under the wrong connector would silently
  -- vanish from the run's history. Tie the append to the trunk's connector so that write fails.
  FOREIGN KEY (run_id, connector_id)
    REFERENCES review_runs (run_id, connector_id) ON DELETE CASCADE
);

COMMENT ON TABLE review_run_events IS
  'Append-only audit log of coordination-side state transitions. Read by operators; the snapshot tables remain the current-state truth.';
COMMENT ON COLUMN review_run_events.run_id IS
  'Review run whose coordination state changed.';
COMMENT ON COLUMN review_run_events.connector_id IS
  'Connector namespace that owns the run, kept so reads can be fenced per connector.';
COMMENT ON COLUMN review_run_events.axis IS
  'Which coordination axis the transition belongs to: execution, preparation, or publication.';
COMMENT ON COLUMN review_run_events.step_key IS
  'NULL when the axis row moved; on the publication axis, the publication step that moved instead.';
COMMENT ON COLUMN review_run_events.from_status IS
  'State before the transition; NULL for the first event on an axis (for example admission).';
COMMENT ON COLUMN review_run_events.to_status IS
  'State after the transition.';
COMMENT ON COLUMN review_run_events.reason_code IS
  'Machine-readable cause for a failure or reversion transition, when there is one.';
COMMENT ON COLUMN review_run_events.occurred_at IS
  'Time the transition was recorded, written in the same transaction as the snapshot update.';

CREATE INDEX review_run_events_run_idx
  ON review_run_events (run_id, occurred_at);

-- A terminal coordination outcome may need connector-facing acknowledgement after the process
-- that reached it has gone away. This outbox stores delivery ownership while the source event
-- keeps the exact transition being reported.
CREATE TABLE run_notices (
  -- A notice is one user-visible consequence of one coordination event. A run can therefore
  -- have several notices over time (for example, recover then later become disconnected again).
  notice_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id text NOT NULL,
  connector_id text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('failure', 'attention')),
  -- The transition event is appended in the same transaction and is the idempotency key.
  source_event_id bigint NOT NULL UNIQUE REFERENCES review_run_events(event_id) ON DELETE CASCADE,
  -- `failed` rather than `skipped` for a delivery that did not happen: the connector tried and
  -- could not reach the provider, which is a failure, not a decision to skip. Sharing `skipped`
  -- with the other axes made it indistinguishable from "this notice did not apply".
  -- `superseded` keeps the audit record when an operator resumes the disconnected axis before
  -- its attention notice is delivered. Deleting the row would hide that automation stopped;
  -- leaving it claimable would later report an intervention that is no longer required.
  status text NOT NULL CHECK (status IN ('pending', 'delivering', 'delivered', 'failed', 'superseded')),
  axis text NOT NULL CHECK (axis IN ('preparation', 'execution', 'publication')),
  -- The reason is captured when the notice is created, not read back at delivery time: the axis
  -- row is a live state machine that a later retry may rewrite, while the notice exists to report
  -- one specific conclusion.
  reason_code text,
  -- Where the connector posted the acknowledgement. Recorded on delivery rather than derived:
  -- the comment's URL is only known once GitHub answers, and a reader needs to open the exact
  -- comment rather than the issue it sits on. Null while undelivered and when delivery failed.
  comment_url text,
  claim_token uuid,
  claimed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (
    (status = 'delivering' AND claim_token IS NOT NULL AND claimed_at IS NOT NULL)
    OR (status <> 'delivering' AND claim_token IS NULL AND claimed_at IS NULL)
  ),
  -- The notice is read by joining on connector_id, so reject a connector that does not own the
  -- run instead of letting the notice silently disappear from those reads.
  FOREIGN KEY (run_id, connector_id)
    REFERENCES review_runs (run_id, connector_id) ON DELETE CASCADE
);
COMMENT ON TABLE run_notices IS
  'Provider-neutral outbox for user-visible failure and attention notices caused by coordination events.';
COMMENT ON COLUMN run_notices.axis IS
  'Lifecycle axis whose event caused this notice.';
COMMENT ON COLUMN run_notices.reason_code IS
  'Event reason captured at creation, so delivery reports the original conclusion rather than re-reading mutable snapshot state.';
CREATE INDEX run_notices_by_run ON run_notices (run_id);
CREATE INDEX run_notices_claimable_idx
  ON run_notices (connector_id, updated_at, run_id)
  WHERE status IN ('pending', 'delivering');

-- Statistics reconciliation is deliberately separate from the execution axis. Execution reaches
-- its terminal state without waiting for Langfuse, while this table records a later, best-effort
-- read of the observations that arrived for that run.
CREATE TABLE execution_statistics (
  run_id text PRIMARY KEY REFERENCES executions(run_id) ON DELETE CASCADE,
  -- Scope the due-work index to the connector without scanning other connectors' backlogs.
  connector_id text NOT NULL,
  FOREIGN KEY (run_id, connector_id) REFERENCES review_runs(run_id, connector_id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('pending', 'reconciling', 'settled', 'unavailable')),
  ingestion_status text CHECK (ingestion_status IN ('settled', 'partial_window', 'no_observations', 'unavailable')),
  observation_set_hash text,
  root_trace_count integer NOT NULL DEFAULT 0 CHECK (root_trace_count >= 0),
  excluded_non_review_root_count integer NOT NULL DEFAULT 0 CHECK (excluded_non_review_root_count >= 0),
  observed_call_count integer NOT NULL DEFAULT 0 CHECK (observed_call_count >= 0),
  usage_reported_call_count integer NOT NULL DEFAULT 0 CHECK (usage_reported_call_count >= 0),
  complete_token_call_count integer CHECK (complete_token_call_count BETWEEN 0 AND usage_reported_call_count),
  partial_tokens bigint CHECK (partial_tokens BETWEEN 0 AND 9007199254740991),
  CHECK (partial_tokens IS NULL OR total_tokens IS NULL),
  CHECK (usage_reported_call_count <= observed_call_count),
  input_tokens bigint CHECK (input_tokens BETWEEN 0 AND 9007199254740991),
  output_tokens bigint CHECK (output_tokens BETWEEN 0 AND 9007199254740991),
  total_tokens bigint CHECK (total_tokens BETWEEN 0 AND 9007199254740991),
  cache_read_input_tokens bigint CHECK (cache_read_input_tokens BETWEEN 0 AND 9007199254740991),
  cache_creation_input_tokens bigint CHECK (cache_creation_input_tokens BETWEEN 0 AND 9007199254740991),
  reasoning_tokens bigint CHECK (reasoning_tokens BETWEEN 0 AND 9007199254740991),
  consecutive_failure_count integer NOT NULL DEFAULT 0 CHECK (consecutive_failure_count >= 0),
  next_attempt_at timestamptz NOT NULL,
  reconciliation_deadline_at timestamptz,
  claim_token uuid,
  claimed_at timestamptz,
  failure_code text,
  settled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (
    (status = 'reconciling' AND claim_token IS NOT NULL AND claimed_at IS NOT NULL)
    OR (status <> 'reconciling' AND claim_token IS NULL AND claimed_at IS NULL)
  ),
  -- The window begins on the first claim. A never-claimed pending row is the only shape that may
  -- not have a deadline; every later state must retain the window established by that claim.
  CHECK (status = 'pending' OR reconciliation_deadline_at IS NOT NULL),
  CHECK (
    (status IN ('settled', 'unavailable')) = (ingestion_status IS NOT NULL)
  ),
  CHECK (
    (status IN ('settled', 'unavailable')) = (settled_at IS NOT NULL)
  ),
  CHECK ((status = 'unavailable') = (failure_code IS NOT NULL))
);

COMMENT ON TABLE execution_statistics IS
  'Best-effort Langfuse reconciliation for one terminal execution. It does not gate or rewrite execution state.';
COMMENT ON COLUMN execution_statistics.observation_set_hash IS
  'Hash of the observation IDs and aggregate values from the latest successful read. A second identical read settles the snapshot without retaining call-level records.';
COMMENT ON COLUMN execution_statistics.ingestion_status IS
  'settled means two non-empty review-root reads matched; partial_window means the bounded reconciliation window ended while observations were still changing; no_observations means the whole window produced no review roots; unavailable means Langfuse could not be read within the retry budget.';
COMMENT ON COLUMN execution_statistics.complete_token_call_count IS
  'Observed calls reporting both normalized input and output counts. Null until the first successful read.';
COMMENT ON COLUMN execution_statistics.partial_tokens IS
  'Known input and output components summed only when the full total is unknown.';
COMMENT ON COLUMN execution_statistics.input_tokens IS
  'Inclusive OpenTelemetry GenAI input total. Cache-read and cache-creation columns are subsets.';
COMMENT ON COLUMN execution_statistics.output_tokens IS
  'Inclusive OpenTelemetry GenAI output total. Reasoning tokens are a subset.';
COMMENT ON COLUMN execution_statistics.consecutive_failure_count IS
  'Consecutive failed Langfuse reads. A successful snapshot resets it, so earlier successful reconciliation polls do not consume the transport-failure budget.';
COMMENT ON COLUMN execution_statistics.reconciliation_deadline_at IS
  'End of the observation-settling window, established when this run is first claimed. Backlog time before the first Langfuse read does not consume the window.';

CREATE INDEX execution_statistics_claimable_idx
  ON execution_statistics (connector_id, next_attempt_at, run_id)
  WHERE status IN ('pending', 'reconciling');

CREATE TABLE execution_statistics_groups (
  group_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  run_id text NOT NULL REFERENCES execution_statistics(run_id) ON DELETE CASCADE,
  agent_name text NOT NULL,
  case_id text,
  delivery_id text,
  agent_phase text,
  feedback_retry_index integer CHECK (feedback_retry_index >= 1),
  batch_index integer CHECK (batch_index >= 1),
  chunk_id text,
  provider text NOT NULL,
  model text,
  model_call_count integer NOT NULL CHECK (model_call_count > 0),
  usage_reported_call_count integer NOT NULL CHECK (usage_reported_call_count >= 0),
  input_tokens bigint CHECK (input_tokens BETWEEN 0 AND 9007199254740991),
  output_tokens bigint CHECK (output_tokens BETWEEN 0 AND 9007199254740991),
  total_tokens bigint CHECK (total_tokens BETWEEN 0 AND 9007199254740991),
  cache_read_input_tokens bigint CHECK (cache_read_input_tokens BETWEEN 0 AND 9007199254740991),
  cache_creation_input_tokens bigint CHECK (cache_creation_input_tokens BETWEEN 0 AND 9007199254740991),
  reasoning_tokens bigint CHECK (reasoning_tokens BETWEEN 0 AND 9007199254740991),
  UNIQUE NULLS NOT DISTINCT (
    run_id, agent_name, case_id, delivery_id, agent_phase, feedback_retry_index, batch_index,
    chunk_id, provider, model
  ),
  CHECK (usage_reported_call_count <= model_call_count)
);

COMMENT ON TABLE execution_statistics_groups IS
  'Run statistics grouped by workflow coordinates, review agent, and Langfuse native provider/model identity. Call-level observations remain in Langfuse.';
COMMENT ON COLUMN execution_statistics_groups.agent_phase IS
  'Agent task phase: initial, feedback, draft or refinement when classified.';
COMMENT ON COLUMN execution_statistics_groups.feedback_retry_index IS
  'One-based verifier-feedback retry number, absent for work outside feedback retries.';
COMMENT ON COLUMN execution_statistics_groups.input_tokens IS
  'Inclusive OpenTelemetry GenAI input total. Cache-read and cache-creation columns are subsets.';
COMMENT ON COLUMN execution_statistics_groups.output_tokens IS
  'Inclusive OpenTelemetry GenAI output total. Reasoning tokens are a subset.';

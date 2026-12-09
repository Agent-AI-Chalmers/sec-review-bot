from collections.abc import Sequence
from datetime import timedelta
from pathlib import Path
from typing import Any

from pydantic import BaseModel, Field
from temporalio import activity, workflow

from sec_review_agents.delivery_stages.execution.input import (
    DeliveryExecutionInput,
    DeliveryExecutionItem,
)
from sec_review_agents.delivery_stages.execution.result import DeliveryExecutionResult
from sec_review_agents.delivery_stages.model import (
    DeliveryCaseInput,
    DeliveryPlan,
)
from sec_review_agents.delivery_stages.result import DeliveryResult
from sec_review_agents.execution_archives.publication import (
    ExecutionArchivePublicationRequest,
    publish_execution_archive_activity,
)
from sec_review_agents.review_stages.record import build_review_record
from sec_review_agents.scan_stages.discovery.input import (
    DiscoveryChunk,
    DiscoveryManifest,
)
from sec_review_agents.scan_stages.discovery.result import (
    DiscoveryChunkResult,
    DiscoveryResult,
)
from sec_review_agents.scan_stages.triage.result import TriageCase, TriageResult
from sec_review_agents.temporal.support import (
    ACTIVITY_HEARTBEAT_TIMEOUT,
    activity_retry_policy,
)
from sec_review_agents.utils.bounded_map import map_bounded
from sec_review_agents.workflows.memory.scheduling import (
    MemoryExtractionStartResult,
    schedule_memory_extractions,
)
from sec_review_agents.workflows.prepared_input import PreparedRepositoryInput
from sec_review_agents.workflows.repository.scan_result import (
    RepositoryScanResult,
    WindowDeletionSummary,
)
from sec_review_agents.workflows.repository_case.result import RepositoryCaseResult
from sec_review_agents.workflows.repository_case.workflow import (
    RepositoryCaseReviewRequest,
    RepositoryCaseReviewWorkflow,
)
from sec_review_agents.workflows.result import ReviewWorkflowSuccess
from sec_review_agents.workflows.review_intent import (
    REVIEW_OBJECTIVE_AUDIT,
)
from sec_review_agents.workflows.review_request import ReviewWorkflowRequest

DEFAULT_CASE_PROCESSING_MAX_CONCURRENCY = 1


class RepositoryCaseRequestBatch(BaseModel):
    """Ordered case requests with the concurrency chosen during preparation.

    Both execution modes consume the same validated scheduling limit. Request
    order determines output order even when cases finish at different times.
    """

    max_concurrency: int = Field(strict=True, gt=0)
    case_requests: list[RepositoryCaseReviewRequest]


@workflow.defn
class RepositoryReviewWorkflow:
    @workflow.run
    async def run(self, request: ReviewWorkflowRequest) -> ReviewWorkflowSuccess:
        scan_result = await workflow.execute_child_workflow(
            RepositoryScanWorkflow.run,
            request,
            id=f"{request.run_id}:scan",
        )
        case_results = await workflow.execute_child_workflow(
            RepositoryCaseProcessingWorkflow.run,
            args=[request, scan_result],
            id=f"{request.run_id}:review",
        )
        delivery_result = await workflow.execute_child_workflow(
            RepositoryDeliveryWorkflow.run,
            args=[request, case_results],
            id=f"{request.run_id}:delivery",
        )
        result = await workflow.execute_activity(
            build_repository_review_result_activity,
            args=[request, scan_result, case_results, delivery_result],
            schedule_to_close_timeout=timedelta(seconds=request.timeout_seconds),
            retry_policy=activity_retry_policy(),
        )
        artifact_root = Path(str(request.prepared_input.artifact_root_path))
        review_units = [
            {
                "unit_id": case_result.case_id,
                "trajectory_root": str(
                    artifact_root / "cases" / case_result.case_id / "trajectories"
                ),
            }
            for case_result in case_results
        ]
        finalized = await workflow.execute_activity(
            publish_execution_archive_activity,
            args=[
                ExecutionArchivePublicationRequest(
                    run_id=request.run_id,
                    artifact_root_path=str(artifact_root),
                    review_units=review_units,
                    result=result,
                    destination_scheme=request.post_processing.execution_archive_scheme,
                )
            ],
            schedule_to_close_timeout=timedelta(seconds=request.timeout_seconds),
            retry_policy=activity_retry_policy(),
        )
        artifact_storage = finalized.to_artifact_storage()
        memory_processing: dict[str, list[MemoryExtractionStartResult]] | None = None
        if review_units:
            extractions = await schedule_memory_extractions(
                source_workflow=request.workflow,
                run_id=request.run_id,
                execution_archive=finalized.reference,
                unit_ids=list(finalized.unit_ids),
                timeout_seconds=request.timeout_seconds,
                enabled=request.post_processing.memory_processing_enabled,
            )
            memory_processing = {"extractions": extractions}
        return {
            "ok": True,
            "result": result,
            "memory_processing": memory_processing,
            "artifact_storage": artifact_storage,
        }


@workflow.defn
class RepositoryScanWorkflow:
    @workflow.run
    async def run(self, request: ReviewWorkflowRequest) -> RepositoryScanResult:
        activity_timeout = timedelta(seconds=request.timeout_seconds)
        discovery_result = await workflow.execute_child_workflow(
            RepositoryDiscoveryWorkflow.run,
            request,
            id=f"{request.run_id}:discovery",
        )
        triage_result = await workflow.execute_activity(
            triage_repository_activity,
            args=[request, discovery_result],
            schedule_to_close_timeout=activity_timeout,
            heartbeat_timeout=min(ACTIVITY_HEARTBEAT_TIMEOUT, activity_timeout),
            retry_policy=activity_retry_policy(),
        )
        window_deletions = await workflow.execute_activity(
            window_deletion_summary_activity,
            args=[request],
            schedule_to_close_timeout=activity_timeout,
            retry_policy=activity_retry_policy(),
        )
        return RepositoryScanResult(
            discovery_result=discovery_result,
            triage_result=triage_result,
            deleted_file_count=window_deletions.deleted_file_count,
            deletion_review_skipped=window_deletions.deletion_review_skipped,
        )


@workflow.defn
class RepositoryDiscoveryWorkflow:
    @workflow.run
    async def run(self, request: ReviewWorkflowRequest) -> DiscoveryResult:
        activity_timeout = timedelta(seconds=request.timeout_seconds)
        manifest = await workflow.execute_activity(
            build_repository_discovery_manifest_activity,
            args=[request],
            schedule_to_close_timeout=activity_timeout,
            retry_policy=activity_retry_policy(),
        )
        max_concurrency = max(1, manifest.max_concurrency)
        chunks = manifest.chunks

        async def run_chunk(chunk: DiscoveryChunk) -> DiscoveryChunkResult:
            return await workflow.execute_activity(
                scan_repository_discovery_chunk_activity,
                args=[request, manifest, chunk],
                schedule_to_close_timeout=activity_timeout,
                heartbeat_timeout=min(
                    ACTIVITY_HEARTBEAT_TIMEOUT,
                    activity_timeout,
                ),
                retry_policy=activity_retry_policy(),
            )

        chunk_results = await map_bounded(
            chunks,
            run_chunk,
            max_concurrency=max_concurrency,
            wait=workflow.wait,
        )

        discovery_result = await workflow.execute_activity(
            build_repository_discovery_result_activity,
            args=[
                manifest,
                chunk_results,
            ],
            schedule_to_close_timeout=activity_timeout,
            retry_policy=activity_retry_policy(),
        )
        return discovery_result


@activity.defn
def build_repository_discovery_manifest_activity(
    request: ReviewWorkflowRequest,
) -> DiscoveryManifest:
    from sec_review_agents.scan_stages.discovery.stage import (
        prepare_discovery_chunks,
    )
    from sec_review_agents.utils.paths import required_path
    from sec_review_agents.workspace.snapshots import (
        ARTIFACT_WORKSPACE_DIR_NAME,
        restore_workspace_from_snapshot_tar,
    )

    review_intent = request.prepared_input.review_intent
    if review_intent.objective != REVIEW_OBJECTIVE_AUDIT:
        raise ValueError("review_intent.objective must be 'audit'.")
    prepared_input = request.prepared_input
    assert isinstance(prepared_input, PreparedRepositoryInput)
    run_artifacts_root = required_path(
        prepared_input.artifact_root_path,
        label="artifact_root_path",
    )
    workspace_snapshot_tar_path = required_path(
        prepared_input.workspace_snapshot_tar_path,
        label="workspace_snapshot_tar_path",
    )
    workspace_root = restore_workspace_from_snapshot_tar(
        tar_path=workspace_snapshot_tar_path,
        destination_path=run_artifacts_root / ARTIFACT_WORKSPACE_DIR_NAME,
    )
    discovery_artifacts_path = Path(prepared_input.discovery_artifacts_path)
    return prepare_discovery_chunks(
        workspace_root=workspace_root,
        scan_mode=str(prepared_input.scan_mode),
        scan_scope=prepared_input.scan_scope,
        discovery_artifacts_path=discovery_artifacts_path,
    )


@activity.defn
async def scan_repository_discovery_chunk_activity(
    request: ReviewWorkflowRequest,
    manifest: DiscoveryManifest,
    chunk: DiscoveryChunk,
) -> DiscoveryChunkResult:
    from pathlib import Path

    from sec_review_agents.observability.trace_context import bind_trace_context
    from sec_review_agents.scan_stages.discovery.stage import scan_discovery_chunk
    from sec_review_agents.temporal.support import activity_trace_labels

    with bind_trace_context(
        **activity_trace_labels(
            workflow_name=request.workflow,
            run_id=request.run_id,
            chunk_id=chunk.chunk_id,
        )
    ):
        return await scan_discovery_chunk(
            chunk=chunk,
            root=Path(manifest.workspace_root),
            discovery_artifacts_path=Path(manifest.discovery_artifacts_path),
        )


@activity.defn
def build_repository_discovery_result_activity(
    manifest: DiscoveryManifest,
    chunk_results: Sequence[DiscoveryChunkResult],
) -> DiscoveryResult:
    from sec_review_agents.scan_stages.discovery.stage import (
        build_discovery_result_from_chunks,
        persist_discovery_result,
    )

    result = build_discovery_result_from_chunks(
        entries=manifest.entries,
        skipped_files=manifest.skipped_files,
        chunks=manifest.chunks,
        chunk_results=chunk_results,
        scan_mode=manifest.scan_mode,
        deployment_input_limit_tokens=manifest.deployment_input_limit_tokens,
        chunk_target_tokens=manifest.chunk_target_tokens,
        chunk_target_ratio=manifest.chunk_target_ratio,
        chunk_hard_limit_tokens=manifest.chunk_hard_limit_tokens,
        discovery_concurrency=manifest.max_concurrency,
        chunk_strategy=manifest.chunk_strategy,
    )
    persist_discovery_result(
        discovery_artifacts_path=Path(manifest.discovery_artifacts_path),
        result=result,
    )
    return result


@activity.defn
async def triage_repository_activity(
    request: ReviewWorkflowRequest,
    discovery_result: DiscoveryResult,
) -> TriageResult:
    assert isinstance(request.prepared_input, PreparedRepositoryInput)
    from sec_review_agents.observability.trace_context import bind_trace_context
    from sec_review_agents.scan_stages.triage.stage import run_repository_triage_stage
    from sec_review_agents.temporal.support import activity_trace_labels

    with bind_trace_context(
        **activity_trace_labels(
            workflow_name=request.workflow,
            run_id=request.run_id,
        )
    ):
        return await run_repository_triage_stage(
            triage_root=Path(request.prepared_input.triage_artifacts_path),
            discovery_result=discovery_result,
        )


@activity.defn
def window_deletion_summary_activity(
    request: ReviewWorkflowRequest,
) -> WindowDeletionSummary:
    assert isinstance(request.prepared_input, PreparedRepositoryInput)
    from sec_review_agents.workflows.repository.case_execution_input import (
        window_deletion_summary,
    )

    return window_deletion_summary(
        scan_scope=request.prepared_input.scan_scope,
        scan_mode=str(request.prepared_input.scan_mode),
    )


@workflow.defn
# Review triage cases and deletion cases in the same stage.
class RepositoryCaseProcessingWorkflow:
    @workflow.run
    async def run(
        self,
        request: ReviewWorkflowRequest,
        scan_result: RepositoryScanResult,
    ) -> list[RepositoryCaseResult]:
        triage_cases = scan_result.triage_result.cases
        case_batch = await workflow.execute_activity(
            prepare_repository_case_review_inputs_activity,
            args=[request, triage_cases],
            schedule_to_close_timeout=timedelta(seconds=request.timeout_seconds),
            retry_policy=activity_retry_policy(),
        )
        case_requests = case_batch.case_requests
        max_concurrency = case_batch.max_concurrency

        async def run_case(
            case_request: RepositoryCaseReviewRequest,
        ) -> RepositoryCaseResult:
            try:
                return await workflow.execute_child_workflow(
                    RepositoryCaseReviewWorkflow.run,
                    case_request,
                    id=_repository_case_workflow_id(request, case_request),
                )
            # One failed child must not abort the other cases.
            except Exception as error:  # noqa: BLE001
                return build_blocked_repository_case_result(
                    case_request,
                    f"Case processing failed after retries: {error}",
                )

        return await map_bounded(
            case_requests,
            run_case,
            max_concurrency=max_concurrency,
            wait=workflow.wait,
        )


@activity.defn
def prepare_repository_case_review_inputs_activity(
    request: ReviewWorkflowRequest,
    triage_cases: list[TriageCase],
) -> RepositoryCaseRequestBatch:
    from sec_review_agents.review_stages.trajectories import (
        review_trajectories_root,
    )
    from sec_review_agents.utils.paths import (
        required_path,
    )
    from sec_review_agents.workflows.repository.case_execution_input import (
        DeletedRepositoryCase,
        deleted_repository_cases,
        prepare_case_execution_input,
    )

    prepared_input = request.prepared_input
    assert isinstance(prepared_input, PreparedRepositoryInput)
    workspace_snapshot_tar_path = required_path(
        prepared_input.workspace_snapshot_tar_path,
        label="workspace_snapshot_tar_path",
    )
    cases_artifacts_path = Path(prepared_input.cases_artifacts_path)
    scan_mode = prepared_input.scan_mode
    review_intent = prepared_input.review_intent
    timeout_seconds = _repository_case_timeout_seconds(request)
    # A deleted file has no current content, so no single-file scan can produce a candidate for it.
    # Its case is built from the window itself and enters the same batch as triaged cases, which
    # keeps the analyzer as the single place that decides whether any case is a real finding.
    deletion_cases = (
        deleted_repository_cases(
            scan_scope=prepared_input.scan_scope,
            base_sha=prepared_input.base_sha or "",
            head_sha=prepared_input.head_sha or "",
        )
        if scan_mode == "incremental"
        else []
    )
    all_cases: list[TriageCase | DeletedRepositoryCase] = [
        *triage_cases,
        *deletion_cases,
    ]
    # Both kinds end up as case workflows under one run id, so a repeated id would make two cases
    # collide on the same child workflow and artifact directory.
    case_ids = [case.case_id.strip() for case in all_cases]
    if len(set(case_ids)) != len(case_ids):
        raise ValueError("Repository case ids must be unique within a run.")
    return RepositoryCaseRequestBatch(
        max_concurrency=resolve_repository_case_processing_max_concurrency(
            len(all_cases)
        ),
        case_requests=[
            RepositoryCaseReviewRequest(
                run_id=request.run_id,
                case_execution_input=prepare_case_execution_input(
                    workspace_snapshot_tar_path=workspace_snapshot_tar_path,
                    scan_mode=scan_mode,
                    case=case,
                    test_changes=review_intent.test_changes,
                    base_sha=prepared_input.base_sha,
                    head_sha=prepared_input.head_sha,
                    setup_declaration_content=prepared_input.setup_declaration,
                ),
                cases_artifacts_path=str(cases_artifacts_path),
                published_trajectories_path=str(
                    review_trajectories_root(
                        cases_artifacts_path / case.case_id.strip()
                    )
                ),
                timeout_seconds=timeout_seconds,
                runtime_context=request.runtime_context,
            )
            for case in all_cases
        ],
    )


def build_blocked_repository_case_result(
    case_request: RepositoryCaseReviewRequest,
    reason: str,
) -> RepositoryCaseResult:
    return RepositoryCaseResult(
        case_id=case_request.case_execution_input.case_id.strip(),
        deliverable=False,
        reason=reason,
        review_record=build_review_record(
            analysis_result=None,
            mitigation_result=None,
            verifier_result=None,
            cvss_result=None,
        ),
    )


def _repository_case_timeout_seconds(
    request: ReviewWorkflowRequest,
) -> int:
    timeout_seconds = request.timeout_seconds
    if (
        not isinstance(timeout_seconds, int)
        or isinstance(timeout_seconds, bool)
        or timeout_seconds < 1
    ):
        raise ValueError("Repository case activity timeout must be a positive integer.")
    return timeout_seconds


def resolve_repository_case_processing_max_concurrency(case_count: int) -> int:
    from sec_review_agents.utils.env import bounded_concurrency

    return bounded_concurrency(
        case_count,
        "AGENT_CASE_PROCESSING_MAX_CONCURRENCY",
        DEFAULT_CASE_PROCESSING_MAX_CONCURRENCY,
    )


def _repository_case_workflow_id(
    request: ReviewWorkflowRequest,
    case_request: RepositoryCaseReviewRequest,
) -> str:
    case_id = str(case_request.case_execution_input.case_id).strip()
    return f"{request.run_id}:case:{case_id}"


@workflow.defn
class RepositoryDeliveryWorkflow:
    @workflow.run
    async def run(
        self,
        request: ReviewWorkflowRequest,
        case_results: Sequence[RepositoryCaseResult],
    ) -> DeliveryResult:
        activity_timeout = timedelta(seconds=request.timeout_seconds)
        delivery_plan = await workflow.execute_activity(
            plan_repository_delivery_activity,
            args=[request, case_results],
            schedule_to_close_timeout=activity_timeout,
            heartbeat_timeout=min(ACTIVITY_HEARTBEAT_TIMEOUT, activity_timeout),
            retry_policy=activity_retry_policy(),
        )
        deliveries = list(delivery_plan.deliveries)
        if not deliveries:
            return await workflow.execute_activity(
                build_skipped_repository_delivery_result_activity,
                args=[request],
                schedule_to_close_timeout=activity_timeout,
                retry_policy=activity_retry_policy(),
            )

        delivery_execution = await workflow.execute_activity(
            prepare_repository_delivery_execution_activity,
            args=[request, case_results, delivery_plan],
            schedule_to_close_timeout=activity_timeout,
            retry_policy=activity_retry_policy(),
        )
        single_outcomes = await workflow.execute_activity(
            execute_repository_single_deliveries_activity,
            args=[request, delivery_execution],
            schedule_to_close_timeout=activity_timeout,
            heartbeat_timeout=min(ACTIVITY_HEARTBEAT_TIMEOUT, activity_timeout),
            retry_policy=activity_retry_policy(),
        )
        combined_delivery_execution_items = (
            delivery_execution.combined_delivery_execution_items
        )
        max_concurrency = max(1, delivery_execution.max_concurrency)
        patch_outcomes: list[DeliveryExecutionResult | None] = [None] * len(deliveries)

        for index, outcome in single_outcomes.items():
            patch_outcomes[index] = outcome

        async def run_delivery(
            delivery_request: DeliveryExecutionItem,
        ) -> DeliveryExecutionResult | None:
            return await workflow.execute_activity(
                execute_repository_combined_delivery_activity,
                args=[request, delivery_execution, delivery_request],
                schedule_to_close_timeout=activity_timeout,
                heartbeat_timeout=min(
                    ACTIVITY_HEARTBEAT_TIMEOUT,
                    activity_timeout,
                ),
                retry_policy=activity_retry_policy(),
            )

        combined_outcomes = await map_bounded(
            combined_delivery_execution_items,
            run_delivery,
            max_concurrency=max_concurrency,
            wait=workflow.wait,
        )
        for delivery_request, combined_outcome in zip(
            combined_delivery_execution_items, combined_outcomes, strict=True
        ):
            patch_outcomes[delivery_request.index] = combined_outcome

        return await workflow.execute_activity(
            build_repository_delivery_result_activity,
            args=[
                delivery_execution,
                [outcome for outcome in patch_outcomes if outcome is not None],
            ],
            schedule_to_close_timeout=activity_timeout,
            retry_policy=activity_retry_policy(),
        )


def select_delivery_cases(
    case_results: Sequence[RepositoryCaseResult],
) -> list[DeliveryCaseInput]:
    """Select cases approved for delivery, preserving their order and projecting patch inputs.

    Blocked cases stay in the review report but do not enter delivery planning or execution.
    """
    return [
        DeliveryCaseInput(
            case_id=item.case_id,
            deliverable=item.deliverable,
            reason=item.reason,
            mitigation_overview=item.review_record.mitigation.overview or "",
            mitigator_file_changes=item.review_record.mitigation.file_changes,
            mitigator_patch_diff=item.review_record.mitigation.patch_diff,
        )
        for item in case_results
        if item.deliverable
    ]


@activity.defn
async def plan_repository_delivery_activity(
    request: ReviewWorkflowRequest,
    case_results: Sequence[RepositoryCaseResult],
) -> DeliveryPlan:
    from sec_review_agents.delivery_stages.planning import (
        build_skipped_delivery_plan,
        generate_delivery_plan,
        persist_delivery_plan,
    )
    from sec_review_agents.observability.trace_context import bind_trace_context
    from sec_review_agents.temporal.support import activity_trace_labels
    from sec_review_agents.utils.paths import required_path

    prepared_input = request.prepared_input
    assert isinstance(prepared_input, PreparedRepositoryInput)
    run_artifacts_root = required_path(
        prepared_input.artifact_root_path,
        label="artifact_root_path",
    )
    delivery_case_inputs = select_delivery_cases(case_results)
    if not delivery_case_inputs:
        result = build_skipped_delivery_plan(total_case_count=len(case_results))
        persist_delivery_plan(
            run_artifacts_root=run_artifacts_root,
            result=result,
        )
        return result
    with bind_trace_context(
        **activity_trace_labels(
            workflow_name=request.workflow,
            run_id=request.run_id,
        )
    ):
        return await generate_delivery_plan(
            run_artifacts_root=run_artifacts_root,
            case_results=delivery_case_inputs,
        )


@activity.defn
def prepare_repository_delivery_execution_activity(
    request: ReviewWorkflowRequest,
    case_results: Sequence[RepositoryCaseResult],
    delivery_plan: DeliveryPlan,
) -> DeliveryExecutionInput:

    from sec_review_agents.delivery_stages.execution.input import (
        build_delivery_execution_input,
        persist_delivery_execution_input,
    )
    from sec_review_agents.utils.paths import required_path

    prepared_input = request.prepared_input
    assert isinstance(prepared_input, PreparedRepositoryInput)
    run_artifacts_root = required_path(
        prepared_input.artifact_root_path,
        label="artifact_root_path",
    )
    workspace_snapshot_tar_path = required_path(
        prepared_input.workspace_snapshot_tar_path,
        label="workspace_snapshot_tar_path",
    )
    delivery_case_results = select_delivery_cases(case_results)
    deliveries = list(delivery_plan.deliveries)
    persist_delivery_execution_input(
        run_artifacts_root=run_artifacts_root,
        deliveries=deliveries,
        delivery_case_results=delivery_case_results,
    )
    return build_delivery_execution_input(
        run_artifacts_root=run_artifacts_root,
        workspace_snapshot_tar_path=workspace_snapshot_tar_path,
        deliveries=deliveries,
        delivery_case_results=delivery_case_results,
    )


@activity.defn
def build_skipped_repository_delivery_result_activity(
    request: ReviewWorkflowRequest,
) -> DeliveryResult:
    from sec_review_agents.delivery_stages.result import (
        build_skipped_delivery_result,
        persist_delivery_result,
    )
    from sec_review_agents.utils.paths import required_path

    run_artifacts_root = required_path(
        request.prepared_input.artifact_root_path,
        label="artifact_root_path",
    )
    result = build_skipped_delivery_result()
    persist_delivery_result(run_artifacts_root=run_artifacts_root, result=result)
    return result


@activity.defn
async def execute_repository_single_deliveries_activity(
    request: ReviewWorkflowRequest,
    delivery_execution: DeliveryExecutionInput,
) -> dict[int, DeliveryExecutionResult]:
    from pathlib import Path

    from sec_review_agents.delivery_stages.execution.stage import execute_delivery_entry
    from sec_review_agents.observability.trace_context import bind_trace_context
    from sec_review_agents.temporal.support import activity_trace_labels

    outcomes: dict[int, DeliveryExecutionResult] = {}
    for delivery_request in delivery_execution.single_delivery_execution_items:
        delivery = delivery_request.delivery
        delivery_id = str(delivery.delivery_id or "").strip() or None
        with bind_trace_context(
            **activity_trace_labels(
                workflow_name=request.workflow,
                run_id=request.run_id,
                delivery_id=delivery_id,
            )
        ):
            outcome = await execute_delivery_entry(
                run_artifacts_root=Path(delivery_execution.run_artifacts_root_path),
                delivery_entry=delivery,
                case_results=delivery_request.case_items,
            )
        if outcome is not None:
            outcomes[delivery_request.index] = outcome
    return outcomes


@activity.defn
async def execute_repository_combined_delivery_activity(
    request: ReviewWorkflowRequest,
    delivery_execution: DeliveryExecutionInput,
    delivery_request: DeliveryExecutionItem,
) -> DeliveryExecutionResult | None:
    from pathlib import Path

    from sec_review_agents.delivery_stages.execution.stage import execute_delivery_entry
    from sec_review_agents.observability.trace_context import bind_trace_context
    from sec_review_agents.temporal.support import activity_trace_labels

    run_artifacts_root = Path(delivery_execution.run_artifacts_root_path)
    delivery_entry = delivery_request.delivery
    delivery_id = str(delivery_entry.delivery_id or "").strip() or None
    with bind_trace_context(
        **activity_trace_labels(
            workflow_name=request.workflow,
            run_id=request.run_id,
            delivery_id=delivery_id,
        )
    ):
        return await execute_delivery_entry(
            run_artifacts_root=run_artifacts_root,
            workspace_snapshot_tar_path=Path(
                delivery_execution.workspace_snapshot_tar_path
            ),
            delivery_entry=delivery_entry,
            case_results=delivery_request.case_items,
        )


@activity.defn
def build_repository_delivery_result_activity(
    delivery_execution: DeliveryExecutionInput,
    patch_outcomes: Sequence[DeliveryExecutionResult],
) -> DeliveryResult:
    from pathlib import Path

    from sec_review_agents.delivery_stages.result import (
        build_delivery_result_from_outcomes,
        persist_delivery_result,
    )

    run_artifacts_root = Path(delivery_execution.run_artifacts_root_path)
    result = build_delivery_result_from_outcomes(
        deliveries=delivery_execution.deliveries,
        delivery_case_ids=delivery_execution.delivery_case_ids,
        patch_outcomes=patch_outcomes,
    )
    persist_delivery_result(run_artifacts_root=run_artifacts_root, result=result)
    return result


@activity.defn
def build_repository_review_result_activity(
    request: ReviewWorkflowRequest,
    scan_result: RepositoryScanResult,
    case_results: Sequence[RepositoryCaseResult],
    delivery_result: DeliveryResult,
) -> dict[str, Any]:
    from sec_review_agents.utils.files import persist_json_artifact
    from sec_review_agents.utils.paths import required_path
    from sec_review_agents.workflows.repository.result import (
        build_repository_workflow_result,
    )

    run_artifacts_root = required_path(
        request.prepared_input.artifact_root_path,
        label="artifact_root_path",
    )
    workflow_result = build_repository_workflow_result(
        scan_result=scan_result,
        delivery_result=delivery_result,
        case_results=case_results,
    )
    persist_json_artifact(
        run_artifacts_root,
        "repository-review-result",
        workflow_result,
    )
    return workflow_result


__all__ = [
    "RepositoryCaseProcessingWorkflow",
    "RepositoryDeliveryWorkflow",
    "RepositoryDiscoveryWorkflow",
    "RepositoryReviewWorkflow",
    "RepositoryScanWorkflow",
    "build_blocked_repository_case_result",
    "build_repository_delivery_result_activity",
    "build_repository_discovery_manifest_activity",
    "build_repository_discovery_result_activity",
    "build_repository_review_result_activity",
    "build_skipped_repository_delivery_result_activity",
    "execute_repository_combined_delivery_activity",
    "execute_repository_single_deliveries_activity",
    "plan_repository_delivery_activity",
    "prepare_repository_case_review_inputs_activity",
    "prepare_repository_delivery_execution_activity",
    "scan_repository_discovery_chunk_activity",
    "select_delivery_cases",
    "triage_repository_activity",
]

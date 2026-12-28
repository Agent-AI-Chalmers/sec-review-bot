from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, Mock

import pytest
from temporalio import activity
from temporalio.converter import DataConverter
from temporalio.worker import Worker

from sec_review_agents.agents.memory_maintainer.model import MemoryMaintenanceOutput
from sec_review_agents.artifacts.reference import ArtifactReference
from sec_review_agents.memory.coordinated_maintenance import (
    CoordinatedReorganizationResult,
)
from sec_review_agents.memory.version_commit_input import (
    MemoryTreeVersionCommitInput,
)
from sec_review_agents.workflows.memory import (
    extraction as extraction_workflow,
)
from sec_review_agents.workflows.memory import (
    maintenance as maintenance_workflow,
)
from sec_review_agents.workflows.memory.extraction import (
    MemoryExtractionPreparationResult,
    MemoryExtractionRegistrationPayload,
    MemoryExtractionRequest,
    MemoryExtractionWorkflow,
    memory_extraction_workflow_id,
    prepare_memory_extraction,
)
from sec_review_agents.workflows.memory.maintenance import (
    MemoryMaintenancePreparationResult,
    MemoryMaintenanceRequest,
    MemoryMaintenanceWorkflow,
)
from tests.temporal_test_utils import temporal_time_skipping_environment


def _reference() -> ArtifactReference:
    return ArtifactReference(
        uri="s3://sec-review/runs/run-1/artifacts/execution-archive.v1.tar.zst",
        digest=f"sha256:{'a' * 64}",
        media_type="application/tar+zstd",
        size_bytes=42,
    )


def _report(observation_ids: tuple[str, ...]) -> MemoryMaintenanceOutput:
    return MemoryMaintenanceOutput.model_validate(
        {
            "observation_decisions": [
                {
                    "observation_id": extraction_id,
                    "action": "skipped",
                    "topics": [],
                    "reason": "Already covered.",
                }
                for extraction_id in observation_ids
            ],
            "summary": "Maintained memory.",
        }
    )


def _commit_input(
    *, observation_ids: tuple[str, ...] = ("extraction-1",)
) -> MemoryTreeVersionCommitInput:
    return MemoryTreeVersionCommitInput(
        operation_id="memory-tree-run-1",
        expected_active_version=3,
        observation_ids=observation_ids,
        memory_tree_reference=_reference(),
        trajectory_reference=_reference(),
        maintenance_report=_report(observation_ids),
    )


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"operation_id": ""}, "operation_id"),
        ({"expected_active_version": True}, "expected_active_version"),
        ({"expected_active_version": -1}, "expected_active_version"),
        ({"observation_ids": ()}, "observation_ids"),
        ({"observation_ids": ("",)}, "observation_ids"),
        ({"observation_ids": ("extraction-1\n",)}, "exactly once"),
        ({"observation_ids": ("extraction-1", "extraction-1")}, "unique"),
        ({"maintenance_report": _report(("extraction-2",))}, "exactly once"),
        ({"maintenance_report": {"summary": "x"}}, "maintenance report"),
    ],
)
def test_memory_tree_commit_input_rejects_invalid_invariants(
    overrides: dict[str, object],
    message: str,
) -> None:
    values: dict[str, object] = {
        "operation_id": "memory-tree-run-1",
        "expected_active_version": 3,
        "observation_ids": ("extraction-1",),
        "memory_tree_reference": _reference(),
        "trajectory_reference": _reference(),
        "maintenance_report": _report(("extraction-1",)),
    }
    values.update(overrides)

    with pytest.raises((TypeError, ValueError), match=message):
        MemoryTreeVersionCommitInput(**values)  # ty: ignore[invalid-argument-type]


def test_reorganization_commit_input_accepts_empty_observation_ids() -> None:
    value = MemoryTreeVersionCommitInput(
        operation_id="memory-tree-run-1",
        expected_active_version=3,
        observation_ids=(),
        memory_tree_reference=_reference(),
        trajectory_reference=_reference(),
        maintenance_report=_report(()),
        source_kind="reorganization",
    )
    assert value.observation_ids == ()
    assert value.source_kind == "reorganization"


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        (
            {"source_kind": "reorganization", "observation_ids": ("extraction-1",)},
            "must not consume",
        ),
        ({"source_kind": "learning", "observation_ids": ()}, "must be non-empty"),
        ({"source_kind": "unknown"}, "source_kind"),
    ],
)
def test_commit_input_enforces_source_kind_extraction_invariants(
    overrides: dict[str, object],
    message: str,
) -> None:
    values: dict[str, object] = {
        "operation_id": "memory-tree-run-1",
        "expected_active_version": 3,
        "observation_ids": (),
        "memory_tree_reference": _reference(),
        "trajectory_reference": _reference(),
        "maintenance_report": _report(()),
        "source_kind": "reorganization",
    }
    values.update(overrides)
    with pytest.raises((TypeError, ValueError), match=message):
        MemoryTreeVersionCommitInput(**values)


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"batch_size": 0}, "batch_size"),
        ({"batch_size": 101}, "batch_size"),
        ({"mode": "unknown"}, "mode"),
        ({"mode": "observation"}, "mode"),
        ({"mode": "consolidation"}, "mode"),
        (
            {"mode": "reorganization", "require_threshold": True},
            "cannot require",
        ),
    ],
)
def test_memory_maintenance_request_rejects_invalid_options(
    overrides: dict[str, object],
    message: str,
) -> None:
    values: dict[str, object] = {"timeout_seconds": 30}
    values.update(overrides)
    with pytest.raises(ValueError, match=message):
        MemoryMaintenanceRequest(**values)  # ty: ignore[invalid-argument-type]


@pytest.mark.parametrize(
    ("reason", "summary"),
    [
        ("Processing disabled.", None),
        (None, "No observations selected."),
    ],
)
def test_complete_maintenance_preparation_accepts_exactly_one_message(
    reason: str | None,
    summary: str | None,
) -> None:
    result = MemoryMaintenancePreparationResult(
        kind="complete",
        reason=reason,
        summary=summary,
    )
    assert result.reason == reason
    assert result.summary == summary


@pytest.mark.parametrize(
    ("reason", "summary"),
    [
        (None, None),
        ("", None),
        (None, "   "),
        ("   ", "No observations selected."),
        ("Processing disabled.", "No observations selected."),
        ("Processing disabled.", "   "),
    ],
)
def test_complete_maintenance_preparation_rejects_invalid_message_shape(
    reason: str | None,
    summary: str | None,
) -> None:
    with pytest.raises(ValueError, match="exactly one non-empty"):
        MemoryMaintenancePreparationResult(
            kind="complete",
            reason=reason,
            summary=summary,
        )


def test_maintenance_preparation_result_rejects_mixed_variants() -> None:
    with pytest.raises(ValueError, match="exactly one non-empty"):
        MemoryMaintenancePreparationResult(
            kind="complete",
            commit_input=_commit_input(),
            summary="Already complete.",
        )

    with pytest.raises(ValueError, match="only a version commit input"):
        MemoryMaintenancePreparationResult(
            kind="prepared",
            commit_input=_commit_input(),
            reason="Unexpected reason.",
        )


def test_extraction_workflow_id_is_stable_per_trajectory_unit() -> None:
    first = memory_extraction_workflow_id(
        execution_archive_digest=_reference().digest,
        unit_id="case-a",
    )
    assert first == memory_extraction_workflow_id(
        execution_archive_digest=_reference().digest,
        unit_id="case-a",
    )
    assert first != memory_extraction_workflow_id(
        execution_archive_digest=_reference().digest,
        unit_id="case-b",
    )


@pytest.mark.asyncio
async def test_extraction_workflow_prepares_then_registers_fixed_payload(
    monkeypatch,
) -> None:
    request = MemoryExtractionRequest(
        source_workflow="issue-review",
        run_id="run-1",
        unit_id="review",
        execution_archive=_reference(),
        timeout_seconds=30,
    )
    payload = MemoryExtractionRegistrationPayload(
        extraction_id="extraction-1",
        source_workflow="issue-review",
        source_run_id="run-1",
        source_unit_id="review",
        execution_archive_digest=_reference().digest,
        trajectory_reference=_reference(),
        observations=[
            {"observation_id": "observation-1", "body_markdown": "Remember this."}
        ],
        skipped=False,
        summary="Produced observation.",
        observation_produced=True,
    )
    prepared = MemoryExtractionPreparationResult(
        kind="prepared", registration_payload=payload
    )
    result = {"ok": True}
    execute = AsyncMock(side_effect=[prepared, result])
    monkeypatch.setattr(extraction_workflow.workflow, "execute_activity", execute)

    assert await MemoryExtractionWorkflow().run(request) == result
    assert execute.call_args_list[0].args == (
        extraction_workflow.prepare_memory_extraction_activity,
        request,
    )
    assert execute.call_args_list[1].args == (
        extraction_workflow.register_memory_extraction_activity,
        payload,
    )


@pytest.mark.asyncio
async def test_prepare_extraction_returns_complete_serializable_payload(
    monkeypatch,
    tmp_path: Path,
) -> None:
    trajectory = tmp_path / "trajectory.jsonl"
    trajectory.write_text("{}\n", encoding="utf-8")
    preview = SimpleNamespace(
        extraction_id="observation-1",
        observations=["Remember this."],
        skipped=False,
        summary="Produced observation.",
        extractor_trajectory_path=tmp_path / "memory-extractor.jsonl",
    )
    extraction_trajectory = ArtifactReference(
        uri="s3://sec-review/memory/trajectories/memory-extractor/trajectory.v1.jsonl.zst",
        digest=f"sha256:{'b' * 64}",
        media_type="application/zstd",
        size_bytes=10,
    )

    monkeypatch.setattr(
        "sec_review_agents.execution_archives.bundle.materialize_archive_trajectory_unit",
        lambda *_args, **_kwargs: SimpleNamespace(trajectory_paths=(trajectory,)),
    )
    monkeypatch.setattr(
        "sec_review_agents.memory.extractor.preview_memory_observation_from_paths",
        AsyncMock(return_value=preview),
    )
    monkeypatch.setattr(
        "sec_review_agents.memory.trajectory_artifact.build_memory_agent_trajectory",
        lambda **_kwargs: extraction_trajectory,
    )
    request = MemoryExtractionRequest(
        source_workflow="issue-review",
        run_id="run-1",
        unit_id="review",
        execution_archive=_reference(),
        timeout_seconds=30,
    )

    catalog = Mock()
    catalog.list_extraction_publications.return_value = []
    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        lambda: catalog,
    )
    monkeypatch.setattr(
        "sec_review_agents.artifacts.s3_adapter.planned_s3_artifact",
        lambda reference, **_: reference,
    )
    monkeypatch.setattr(
        "sec_review_agents.artifacts.s3_adapter.publish_immutable_s3_artifact",
        lambda *_, **__: extraction_trajectory,
    )
    result = await prepare_memory_extraction(request)

    assert result == MemoryExtractionRegistrationPayload(
        extraction_id=memory_extraction_workflow_id(
            execution_archive_digest=_reference().digest,
            unit_id="review",
        ),
        source_workflow="issue-review",
        source_run_id="run-1",
        source_unit_id="review",
        execution_archive_digest=_reference().digest,
        trajectory_reference=extraction_trajectory,
        observations=[
            {
                "observation_id": f"{result.extraction_id}:observation:0001",
                "body_markdown": "Remember this.",
            }
        ],
        skipped=False,
        summary="Produced observation.",
        observation_produced=True,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("ids", [[], ["obs.01_a-b:2", "Obs.01_a-b:2"]])
async def test_extraction_payload_round_trips_through_temporal_converter(
    ids: list[str],
) -> None:
    payload = MemoryExtractionRegistrationPayload(
        extraction_id="extraction-1",
        source_workflow="issue-review",
        source_run_id="run-1",
        source_unit_id="review",
        execution_archive_digest=_reference().digest,
        trajectory_reference=_reference(),
        observations=[
            {"observation_id": item, "body_markdown": "lesson"} for item in ids
        ],
        skipped=not ids,
        summary="Extraction complete.",
        observation_produced=bool(ids),
    )

    encoded = await DataConverter.default.encode([payload])
    decoded = await DataConverter.default.decode(
        encoded, [MemoryExtractionRegistrationPayload]
    )

    assert decoded == [payload]


@pytest.mark.asyncio
async def test_extraction_payload_rejects_wrong_field_type_during_conversion() -> None:
    encoded = await DataConverter.default.encode(
        [
            {
                "extraction_id": "extraction-1",
                "source_workflow": "issue-review",
                "source_run_id": "run-1",
                "source_unit_id": "review",
                "execution_archive_digest": _reference().digest,
                "trajectory_reference": _reference().as_dict(),
                "observations": [],
                "skipped": "yes",
                "summary": "No durable memory observation produced.",
                "observation_produced": False,
            }
        ]
    )

    with pytest.raises((TypeError, ValueError), match="skipped"):
        await DataConverter.default.decode(
            encoded, [MemoryExtractionRegistrationPayload]
        )


@pytest.mark.asyncio
async def test_extraction_payload_rejects_inconsistent_observation_flags() -> None:
    encoded = await DataConverter.default.encode(
        [
            {
                "extraction_id": "extraction-1",
                "source_workflow": "issue-review",
                "source_run_id": "run-1",
                "source_unit_id": "review",
                "execution_archive_digest": _reference().digest,
                "trajectory_reference": _reference().as_dict(),
                "observations": [
                    {
                        "observation_id": "observation-1",
                        "body_markdown": "Remember this.",
                    }
                ],
                "skipped": True,
                "summary": "Produced observation.",
                "observation_produced": False,
            }
        ]
    )

    with pytest.raises(ValueError, match="observation_produced"):
        await DataConverter.default.decode(
            encoded, [MemoryExtractionRegistrationPayload]
        )


def test_extraction_preparation_rejects_empty_disabled_reason() -> None:
    with pytest.raises(ValueError, match="requires only a reason"):
        MemoryExtractionPreparationResult(kind="disabled", reason="")


def test_register_extraction_retries_with_identical_payload_and_no_observation(
    monkeypatch,
) -> None:
    client = Mock()
    trajectory_reference = ArtifactReference(
        uri="s3://sec-review/memory/trajectories/memory-extractor/trajectory.v1.jsonl.zst",
        digest=f"sha256:{'b' * 64}",
        media_type="application/zstd",
        size_bytes=10,
    )
    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        lambda: client,
    )
    payload = MemoryExtractionRegistrationPayload(
        extraction_id="extraction-1",
        source_workflow="issue-review",
        source_run_id="run-1",
        source_unit_id="review",
        execution_archive_digest=_reference().digest,
        trajectory_reference=trajectory_reference,
        observations=[],
        skipped=True,
        summary="No durable memory observation produced.",
        observation_produced=False,
    )
    monkeypatch.setenv("AGENT_MEMORY_PROCESSING_ENABLED", "false")

    first = extraction_workflow.register_memory_extraction_activity(payload)
    second = extraction_workflow.register_memory_extraction_activity(payload)

    assert (
        first
        == second
        == {
            "ok": True,
            "skipped": True,
            "summary": "No durable memory observation produced.",
            "extraction_id": "extraction-1",
            "observation_produced": False,
            "trajectory_reference": trajectory_reference.as_dict(),
        }
    )
    expected = {
        "extraction_id": "extraction-1",
        "source_workflow": "issue-review",
        "source_run_id": "run-1",
        "source_unit_id": "review",
        "execution_archive_digest": _reference().digest,
        "trajectory_reference": trajectory_reference,
        "observations": [],
    }
    assert client.register_extraction.call_count == 2
    assert client.register_extraction.call_args_list[0].kwargs == expected
    assert client.register_extraction.call_args_list[1].kwargs == expected


@pytest.mark.asyncio
async def test_extraction_workflow_retries_registration_with_history_payload() -> None:
    prepared_payload = MemoryExtractionRegistrationPayload(
        extraction_id="extraction-1",
        source_workflow="issue-review",
        source_run_id="run-1",
        source_unit_id="review",
        execution_archive_digest=_reference().digest,
        trajectory_reference=_reference(),
        observations=[],
        skipped=True,
        summary="No durable memory observation produced.",
        observation_produced=False,
    )
    prepare_calls = 0
    registration_payloads: list[MemoryExtractionRegistrationPayload] = []

    @activity.defn(name="prepare_memory_extraction_activity")
    async def fake_prepare(
        _request: MemoryExtractionRequest,
    ) -> MemoryExtractionPreparationResult:
        nonlocal prepare_calls
        prepare_calls += 1
        return MemoryExtractionPreparationResult(
            kind="prepared", registration_payload=prepared_payload
        )

    @activity.defn(name="register_memory_extraction_activity")
    def fake_register(
        payload: MemoryExtractionRegistrationPayload,
    ) -> dict[str, object]:
        registration_payloads.append(payload)
        if len(registration_payloads) == 1:
            raise RuntimeError("response lost after catalog persistence")
        return {
            "ok": True,
            "skipped": True,
            "summary": "No durable memory observation produced.",
            "extraction_id": "extraction-1",
            "observation_produced": False,
            "trajectory_reference": payload.trajectory_reference.as_dict(),
        }

    request = MemoryExtractionRequest(
        source_workflow="issue-review",
        run_id="run-1",
        unit_id="review",
        execution_archive=_reference(),
        timeout_seconds=30,
    )
    async with temporal_time_skipping_environment() as env:
        with ThreadPoolExecutor(max_workers=2) as executor:
            async with Worker(
                env.client,
                task_queue="memory-extraction-retry-test",
                workflows=[MemoryExtractionWorkflow],
                activities=[fake_prepare, fake_register],
                activity_executor=executor,
            ):
                result = await env.client.execute_workflow(
                    MemoryExtractionWorkflow.run,
                    request,
                    id="memory-extraction-retry-test",
                    task_queue="memory-extraction-retry-test",
                )

    assert result["ok"] is True
    assert prepare_calls == 1
    assert registration_payloads == [prepared_payload, prepared_payload]


def test_catalog_extraction_conflict_is_not_retried(monkeypatch) -> None:
    from temporalio.exceptions import ApplicationError

    from sec_review_agents.memory.catalog_client import MemoryCatalogConflictError

    client = Mock()
    client.register_extraction.side_effect = MemoryCatalogConflictError(
        "extraction content differs"
    )
    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        Mock(return_value=client),
    )
    payload = MemoryExtractionRegistrationPayload(
        extraction_id="extraction-1",
        source_workflow="issue-review",
        source_run_id="run-1",
        source_unit_id="review",
        execution_archive_digest=_reference().digest,
        trajectory_reference=_reference(),
        observations=[],
        skipped=True,
        summary="No observation.",
        observation_produced=False,
    )

    with pytest.raises(ApplicationError) as captured:
        extraction_workflow.register_memory_extraction_activity(payload)

    assert captured.value.type == "MEMORY_CATALOG_EXTRACTION_CONFLICT"
    assert captured.value.non_retryable is True


@pytest.mark.asyncio
async def test_extraction_activity_requires_catalog_when_processing_is_enabled(
    monkeypatch,
) -> None:
    request = MemoryExtractionRequest(
        source_workflow="issue-review",
        run_id="run-1",
        unit_id="review",
        execution_archive=_reference(),
        timeout_seconds=30,
    )
    monkeypatch.setenv("AGENT_MEMORY_PROCESSING_ENABLED", "true")
    monkeypatch.delenv("AGENT_MEMORY_CATALOG_URL", raising=False)

    with pytest.raises(ValueError, match="AGENT_MEMORY_CATALOG_URL"):
        await extraction_workflow.prepare_memory_extraction_activity(request)


@pytest.mark.asyncio
async def test_extraction_activity_skips_when_processing_is_disabled(
    monkeypatch,
) -> None:
    request = MemoryExtractionRequest(
        source_workflow="issue-review",
        run_id="run-1",
        unit_id="review",
        execution_archive=_reference(),
        timeout_seconds=30,
    )
    prepare_extraction = AsyncMock()
    monkeypatch.setattr(
        extraction_workflow, "prepare_memory_extraction", prepare_extraction
    )
    monkeypatch.setenv("AGENT_MEMORY_PROCESSING_ENABLED", "false")

    assert await extraction_workflow.prepare_memory_extraction_activity(
        request
    ) == MemoryExtractionPreparationResult(
        kind="disabled",
        reason="AGENT_MEMORY_PROCESSING_ENABLED is false.",
    )
    prepare_extraction.assert_not_awaited()


@pytest.mark.asyncio
async def test_maintenance_prepare_requires_catalog_when_processing_is_enabled(
    monkeypatch,
) -> None:
    monkeypatch.setenv("AGENT_MEMORY_PROCESSING_ENABLED", "true")
    monkeypatch.delenv("AGENT_MEMORY_CATALOG_URL", raising=False)

    with pytest.raises(ValueError, match="AGENT_MEMORY_CATALOG_URL"):
        await maintenance_workflow.prepare_memory_maintenance_activity(
            MemoryMaintenanceRequest(timeout_seconds=30)
        )


@pytest.mark.asyncio
async def test_maintenance_prepare_skips_without_accessing_catalog_when_disabled(
    monkeypatch,
) -> None:
    catalog = Mock()
    prepare = AsyncMock()
    monkeypatch.setenv("AGENT_MEMORY_PROCESSING_ENABLED", "false")
    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        catalog,
    )
    monkeypatch.setattr(
        "sec_review_agents.memory.coordinated_maintenance.prepare_coordinated_memory_learning",
        prepare,
    )

    result = await maintenance_workflow.prepare_memory_maintenance_activity(
        MemoryMaintenanceRequest(timeout_seconds=30)
    )

    assert result == MemoryMaintenancePreparationResult(
        kind="complete",
        reason="AGENT_MEMORY_PROCESSING_ENABLED is false.",
    )
    catalog.assert_not_called()
    prepare.assert_not_awaited()


@pytest.mark.asyncio
async def test_maintenance_prepare_uses_catalog_input(monkeypatch) -> None:
    client = Mock()
    commit_input = _commit_input()
    prepare = AsyncMock(return_value=commit_input)
    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        Mock(return_value=client),
    )
    monkeypatch.setattr(
        "sec_review_agents.memory.coordinated_maintenance.prepare_coordinated_memory_learning",
        prepare,
    )
    monkeypatch.setattr(
        maintenance_workflow.activity,
        "info",
        lambda: SimpleNamespace(workflow_run_id="run-1"),
    )

    result = await maintenance_workflow.prepare_memory_maintenance_activity(
        MemoryMaintenanceRequest(timeout_seconds=30, batch_size=7)
    )

    assert result == MemoryMaintenancePreparationResult(
        kind="prepared",
        commit_input=commit_input,
    )
    prepare.assert_awaited_once_with(
        catalog_client=client,
        operation_id="memory-tree-run-1",
        deployment=None,
        batch_size=7,
    )


@pytest.mark.asyncio
async def test_maintenance_prepare_completes_when_catalog_backlog_is_empty(
    monkeypatch,
) -> None:
    client = Mock()
    prepare = AsyncMock(return_value=None)
    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        Mock(return_value=client),
    )
    monkeypatch.setattr(
        "sec_review_agents.memory.coordinated_maintenance.prepare_coordinated_memory_learning",
        prepare,
    )
    monkeypatch.setattr(
        maintenance_workflow.activity,
        "info",
        lambda: SimpleNamespace(workflow_run_id="run-1"),
    )

    result = await maintenance_workflow.prepare_memory_maintenance_activity(
        MemoryMaintenanceRequest(timeout_seconds=30, batch_size=7)
    )

    assert result == MemoryMaintenancePreparationResult(
        kind="complete",
        summary="No pending memory observations selected.",
    )
    prepare.assert_awaited_once_with(
        catalog_client=client,
        operation_id="memory-tree-run-1",
        deployment=None,
        batch_size=7,
    )


def test_pending_observation_count_requires_catalog_when_processing_is_enabled(
    monkeypatch,
) -> None:
    monkeypatch.setenv("AGENT_MEMORY_PROCESSING_ENABLED", "true")
    monkeypatch.delenv("AGENT_MEMORY_CATALOG_URL", raising=False)

    with pytest.raises(ValueError, match="AGENT_MEMORY_CATALOG_URL"):
        maintenance_workflow.count_pending_memory_observations_activity()


def test_pending_observation_count_skips_without_accessing_catalog_when_disabled(
    monkeypatch,
) -> None:
    catalog = Mock()
    monkeypatch.setenv("AGENT_MEMORY_PROCESSING_ENABLED", "false")
    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        catalog,
    )

    assert maintenance_workflow.count_pending_memory_observations_activity() == {
        "ok": True,
        "skipped": True,
        "reason": "AGENT_MEMORY_PROCESSING_ENABLED is false.",
        "pending_count": 0,
        "oldest_pending_created_at": None,
    }
    catalog.assert_not_called()


def test_pending_observation_count_uses_catalog(monkeypatch) -> None:
    client = Mock()
    client.get_observation_backlog.return_value = {
        "pending_count": 2,
        "oldest_pending_created_at": "2026-01-01T00:00:00+00:00",
    }
    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        Mock(return_value=client),
    )

    result = maintenance_workflow.count_pending_memory_observations_activity()

    assert result == {
        "ok": True,
        "skipped": False,
        "pending_count": 2,
        "oldest_pending_created_at": "2026-01-01T00:00:00+00:00",
    }
    client.get_observation_backlog.assert_called_once_with()


@pytest.mark.asyncio
async def test_scheduled_maintenance_skips_below_threshold(monkeypatch) -> None:
    execute = AsyncMock(
        return_value={
            "ok": True,
            "pending_count": 1,
            "oldest_pending_created_at": None,
        }
    )
    monkeypatch.setattr(maintenance_workflow.workflow, "execute_activity", execute)
    monkeypatch.setattr(
        maintenance_workflow.workflow,
        "now",
        lambda: maintenance_workflow.datetime.fromisoformat(
            "2026-01-01T00:00:00+00:00"
        ),
    )
    result = await MemoryMaintenanceWorkflow().run(
        MemoryMaintenanceRequest(timeout_seconds=30, require_threshold=True)
    )
    assert result["reason"] == "below_threshold"
    assert result["skipped"] is True
    assert execute.call_count == 1


@pytest.mark.asyncio
async def test_manual_maintenance_runs_without_threshold(monkeypatch) -> None:
    results = iter(
        [
            {"ok": True, "pending_count": 1, "oldest_pending_created_at": None},
            MemoryMaintenancePreparationResult(
                kind="complete",
                summary="No pending memory observations selected.",
            ),
            {"ok": True, "pending_count": 0, "oldest_pending_created_at": None},
        ]
    )

    async def execute(*_args, **_kwargs):
        return next(results)

    monkeypatch.setattr(maintenance_workflow.workflow, "execute_activity", execute)
    assert await MemoryMaintenanceWorkflow().run(
        MemoryMaintenanceRequest(timeout_seconds=30)
    ) == {
        "ok": True,
        "skipped": True,
        "summary": "No pending memory observations selected.",
        "processed_count": 0,
    }


@pytest.mark.asyncio
async def test_coordinated_maintenance_commits_recorded_preparation(
    monkeypatch,
) -> None:
    commit_input = _commit_input()
    results = iter(
        [
            {"ok": True, "pending_count": 1, "oldest_pending_created_at": None},
            MemoryMaintenancePreparationResult(
                kind="prepared",
                commit_input=commit_input,
            ),
            {"ok": True, "processed_count": 1},
            {"ok": True, "pending_count": 0, "oldest_pending_created_at": None},
        ]
    )
    calls: list[tuple[object, object | None]] = []

    async def execute(activity_fn, argument=None, **_kwargs):
        calls.append((activity_fn, argument))
        return next(results)

    monkeypatch.setattr(maintenance_workflow.workflow, "execute_activity", execute)

    result = await MemoryMaintenanceWorkflow().run(
        MemoryMaintenanceRequest(timeout_seconds=30)
    )

    assert result == {"ok": True, "processed_count": 1}
    assert calls[1] == (
        maintenance_workflow.prepare_memory_maintenance_activity,
        MemoryMaintenanceRequest(timeout_seconds=30),
    )
    assert calls[2] == (
        maintenance_workflow.commit_memory_tree_version_activity,
        commit_input,
    )


@pytest.mark.asyncio
async def test_maintenance_workflow_retries_commit_with_history_version() -> None:
    commit_input = MemoryTreeVersionCommitInput(
        operation_id="memory-tree-run-1",
        expected_active_version=3,
        observation_ids=("extraction-1", "extraction-2"),
        memory_tree_reference=_reference(),
        trajectory_reference=ArtifactReference(
            uri=(
                "s3://sec-review/memory/trajectories/memory-maintainer/"
                "trajectory.v1.jsonl.zst"
            ),
            digest=f"sha256:{'b' * 64}",
            media_type="application/zstd",
            size_bytes=10,
        ),
        maintenance_report=_report(("extraction-1", "extraction-2")),
    )
    prepare_calls = 0
    commit_versions: list[MemoryTreeVersionCommitInput] = []

    @activity.defn(name="count_pending_memory_observations_activity")
    def fake_pending_summary() -> dict[str, Any]:
        return {
            "ok": True,
            "skipped": False,
            "pending_count": 1,
            "oldest_pending_created_at": None,
        }

    @activity.defn(name="prepare_memory_maintenance_activity")
    async def fake_prepare(
        _request: MemoryMaintenanceRequest,
    ) -> MemoryMaintenancePreparationResult:
        nonlocal prepare_calls
        prepare_calls += 1
        return MemoryMaintenancePreparationResult(
            kind="prepared",
            commit_input=commit_input,
        )

    @activity.defn(name="commit_memory_tree_version_activity")
    def fake_commit(version: MemoryTreeVersionCommitInput) -> dict[str, Any]:
        commit_versions.append(version)
        if len(commit_versions) == 1:
            raise RuntimeError("response lost after catalog persistence")
        return {
            "ok": True,
            "skipped": False,
            "summary": "Processed 2 memory observations.",
            "processed_count": 2,
        }

    request = MemoryMaintenanceRequest(timeout_seconds=30)
    async with temporal_time_skipping_environment() as env:
        with ThreadPoolExecutor(max_workers=2) as executor:
            async with Worker(
                env.client,
                task_queue="memory-maintenance-retry-test",
                workflows=[MemoryMaintenanceWorkflow],
                activities=[fake_pending_summary, fake_prepare, fake_commit],
                activity_executor=executor,
            ):
                result = await env.client.execute_workflow(
                    MemoryMaintenanceWorkflow.run,
                    request,
                    id="memory-maintenance-retry-test",
                    task_queue="memory-maintenance-retry-test",
                )

    assert result == {
        "ok": True,
        "skipped": False,
        "summary": "Processed 2 memory observations.",
        "processed_count": 2,
    }
    assert prepare_calls == 1
    assert commit_versions == [commit_input, commit_input]


@pytest.mark.asyncio
async def test_catalog_version_conflict_is_not_retried(monkeypatch) -> None:
    from temporalio.exceptions import ApplicationError

    from sec_review_agents.memory.catalog_client import MemoryCatalogConflictError

    def conflict(**_kwargs):
        raise MemoryCatalogConflictError("stale expected active version")

    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        Mock(return_value=SimpleNamespace(create_learning_version=conflict)),
    )

    with pytest.raises(ApplicationError) as captured:
        maintenance_workflow.commit_memory_tree_version_activity(_commit_input())

    assert captured.value.type == "MEMORY_CATALOG_VERSION_CONFLICT"
    assert captured.value.non_retryable is True


@pytest.mark.parametrize(
    "error_type, reason",
    [("paused", "automation_paused"), ("abandoned", "publication_abandoned")],
)
def test_commit_pause_and_abandonment_complete_without_failure(
    monkeypatch, error_type, reason
):
    from sec_review_agents.memory.catalog_client import (
        MemoryAutomationPausedError,
        MemoryPublicationAbandonedError,
    )

    client = Mock()
    client.create_learning_version.side_effect = (
        MemoryAutomationPausedError("paused")
        if error_type == "paused"
        else MemoryPublicationAbandonedError("abandoned")
    )
    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        Mock(return_value=client),
    )
    assert maintenance_workflow.commit_memory_tree_version_activity(
        _commit_input()
    ) == {
        "ok": True,
        "skipped": True,
        "processed_count": 0,
        "reason": reason,
    }


def test_commit_memory_tree_version_uses_prepared_payload_after_processing_is_disabled(
    monkeypatch,
) -> None:
    client = Mock()
    client.create_learning_version.return_value = {
        "created": True,
        "version": 4,
        "source": {
            "kind": "learning",
            "operation_id": "memory-tree-run-1",
        },
    }
    monkeypatch.setenv("AGENT_MEMORY_PROCESSING_ENABLED", "false")
    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        Mock(return_value=client),
    )
    prepared = _commit_input(observation_ids=("extraction-1", "extraction-2"))

    assert maintenance_workflow.commit_memory_tree_version_activity(prepared) == {
        "ok": True,
        "skipped": False,
        "summary": "Processed 2 memory observations.",
        "processed_count": 2,
    }
    client.create_learning_version.assert_called_once_with(
        operation_id="memory-tree-run-1",
        expected_active_version=3,
        observation_ids=["extraction-1", "extraction-2"],
        memory_tree_reference=_reference(),
        trajectory_reference=_reference(),
        maintenance_report=_report(("extraction-1", "extraction-2")),
    )


@pytest.mark.asyncio
async def test_maintenance_prepare_reorganization_uses_active_memory(
    monkeypatch,
) -> None:
    client = Mock()
    commit_input = MemoryTreeVersionCommitInput(
        operation_id="memory-tree-run-1",
        expected_active_version=3,
        observation_ids=(),
        memory_tree_reference=_reference(),
        trajectory_reference=_reference(),
        maintenance_report=_report(()),
        source_kind="reorganization",
    )
    prepare = AsyncMock(
        return_value=CoordinatedReorganizationResult(
            commit_input=commit_input,
            summary="Prepared reorganization version.",
        )
    )
    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        Mock(return_value=client),
    )
    monkeypatch.setattr(
        "sec_review_agents.memory.coordinated_maintenance.prepare_coordinated_memory_reorganization",
        prepare,
    )
    monkeypatch.setattr(
        maintenance_workflow.activity,
        "info",
        lambda: SimpleNamespace(workflow_run_id="run-1"),
    )

    result = await maintenance_workflow.prepare_memory_maintenance_activity(
        MemoryMaintenanceRequest(timeout_seconds=30, mode="reorganization")
    )

    assert result == MemoryMaintenancePreparationResult(
        kind="prepared",
        commit_input=commit_input,
    )
    prepare.assert_awaited_once_with(
        catalog_client=client,
        operation_id="memory-tree-run-1",
        deployment=None,
    )


@pytest.mark.asyncio
async def test_maintenance_prepare_reorganization_completes_without_active_memory(
    monkeypatch,
) -> None:
    client = Mock()
    prepare = AsyncMock(
        return_value=CoordinatedReorganizationResult(
            commit_input=None,
            summary="No active memory to reorganize.",
        )
    )
    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        Mock(return_value=client),
    )
    monkeypatch.setattr(
        "sec_review_agents.memory.coordinated_maintenance.prepare_coordinated_memory_reorganization",
        prepare,
    )
    monkeypatch.setattr(
        maintenance_workflow.activity,
        "info",
        lambda: SimpleNamespace(workflow_run_id="run-1"),
    )

    result = await maintenance_workflow.prepare_memory_maintenance_activity(
        MemoryMaintenanceRequest(timeout_seconds=30, mode="reorganization")
    )

    assert result == MemoryMaintenancePreparationResult(
        kind="complete",
        summary="No active memory to reorganize.",
    )


def test_commit_reorganization_version_uses_reorganization_client(
    monkeypatch,
) -> None:
    client = Mock()
    client.create_reorganization_version.return_value = {
        "created": True,
        "version": 4,
        "source": {
            "kind": "reorganization",
            "operation_id": "memory-tree-run-1",
        },
    }
    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        Mock(return_value=client),
    )
    prepared = MemoryTreeVersionCommitInput(
        operation_id="memory-tree-run-1",
        expected_active_version=3,
        observation_ids=(),
        memory_tree_reference=_reference(),
        trajectory_reference=_reference(),
        maintenance_report=_report(()),
        source_kind="reorganization",
    )

    assert maintenance_workflow.commit_memory_tree_version_activity(prepared) == {
        "ok": True,
        "skipped": False,
        "summary": "Reorganized the active memory tree.",
        "processed_count": 0,
    }
    client.create_reorganization_version.assert_called_once_with(
        operation_id="memory-tree-run-1",
        expected_active_version=3,
        memory_tree_reference=_reference(),
        trajectory_reference=_reference(),
        maintenance_report=_report(()),
    )
    client.create_learning_version.assert_not_called()


@pytest.mark.asyncio
async def test_reorganization_workflow_skips_pending_observation_checks(
    monkeypatch,
) -> None:
    commit_input = MemoryTreeVersionCommitInput(
        operation_id="memory-tree-run-1",
        expected_active_version=3,
        observation_ids=(),
        memory_tree_reference=_reference(),
        trajectory_reference=_reference(),
        maintenance_report=_report(()),
        source_kind="reorganization",
    )
    results = iter(
        [
            MemoryMaintenancePreparationResult(
                kind="prepared",
                commit_input=commit_input,
            ),
            {"ok": True, "processed_count": 0},
        ]
    )
    calls: list[object] = []

    async def execute(activity_fn, argument=None, **_kwargs):
        calls.append(activity_fn)
        return next(results)

    monkeypatch.setattr(maintenance_workflow.workflow, "execute_activity", execute)

    result = await MemoryMaintenanceWorkflow().run(
        MemoryMaintenanceRequest(timeout_seconds=30, mode="reorganization")
    )

    assert result == {"ok": True, "processed_count": 0}
    assert calls == [
        maintenance_workflow.prepare_memory_maintenance_activity,
        maintenance_workflow.commit_memory_tree_version_activity,
    ]


@pytest.mark.asyncio
async def test_prepare_memory_maintenance_exits_while_control_is_paused(
    monkeypatch,
) -> None:
    monkeypatch.setattr(
        maintenance_workflow.activity,
        "info",
        Mock(return_value=SimpleNamespace(workflow_run_id="paused-run")),
    )
    client = Mock()
    client.get_memory_tree_automation.return_value = {"state": "paused"}
    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        Mock(return_value=client),
    )

    result = await maintenance_workflow.prepare_memory_maintenance_activity(
        MemoryMaintenanceRequest(timeout_seconds=30, batch_size=10)
    )

    assert result == MemoryMaintenancePreparationResult(
        kind="complete",
        reason="automation_paused",
    )
    client.abandon_version_publications.assert_called_once_with(
        "memory-tree-paused-run", kind="learning"
    )
    client.get_learning_input.assert_not_called()


def test_commit_memory_tree_version_retry_reuses_prepared_references(
    monkeypatch,
) -> None:
    client = Mock()
    client.create_learning_version.return_value = {
        "created": False,
        "version": 4,
        "source": {
            "kind": "learning",
            "operation_id": "memory-tree-run-1",
        },
    }
    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        Mock(return_value=client),
    )
    prepared = _commit_input(observation_ids=("extraction-1", "extraction-2"))

    first = maintenance_workflow.commit_memory_tree_version_activity(prepared)
    second = maintenance_workflow.commit_memory_tree_version_activity(prepared)

    assert first["processed_count"] == second["processed_count"] == 2
    expected = {
        "operation_id": "memory-tree-run-1",
        "expected_active_version": 3,
        "observation_ids": ["extraction-1", "extraction-2"],
        "memory_tree_reference": _reference(),
        "trajectory_reference": _reference(),
        "maintenance_report": _report(("extraction-1", "extraction-2")),
    }
    assert client.create_learning_version.call_count == 2
    assert client.create_learning_version.call_args_list[0].kwargs == expected
    assert client.create_learning_version.call_args_list[1].kwargs == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("during_commit", [False, True])
@pytest.mark.parametrize("reason", ["automation_paused", "publication_abandoned"])
async def test_paused_or_abandoned_workflow_never_continues_with_large_backlog(
    monkeypatch, during_commit, reason
):
    calls = []

    async def execute(fn, *args, **kwargs):
        calls.append(fn)
        if fn is maintenance_workflow.count_pending_memory_observations_activity:
            return {"ok": True, "pending_count": 100}
        if fn is maintenance_workflow.prepare_memory_maintenance_activity:
            return (
                MemoryMaintenancePreparationResult(
                    kind="prepared", commit_input=_commit_input()
                )
                if during_commit
                else MemoryMaintenancePreparationResult(kind="complete", reason=reason)
            )
        return {"ok": True, "skipped": True, "processed_count": 0, "reason": reason}

    monkeypatch.setattr(maintenance_workflow.workflow, "execute_activity", execute)
    continue_as_new = Mock(side_effect=AssertionError("must stop"))
    monkeypatch.setattr(
        maintenance_workflow.workflow, "continue_as_new", continue_as_new
    )
    result = await MemoryMaintenanceWorkflow().run(
        MemoryMaintenanceRequest(timeout_seconds=30)
    )
    assert result["reason"] == reason
    assert (
        calls.count(maintenance_workflow.count_pending_memory_observations_activity)
        == 1
    )
    continue_as_new.assert_not_called()


@pytest.mark.asyncio
async def test_prepare_after_abandonment_does_not_fail_workflow(monkeypatch):
    from sec_review_agents.memory.catalog_client import MemoryPublicationAbandonedError

    client = Mock()
    client.get_memory_tree_automation.return_value = {"state": "enabled"}
    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        Mock(return_value=client),
    )
    monkeypatch.setattr(
        maintenance_workflow.activity,
        "info",
        Mock(return_value=SimpleNamespace(workflow_run_id="old-run")),
    )
    monkeypatch.setattr(
        "sec_review_agents.memory.coordinated_maintenance.prepare_coordinated_memory_learning",
        AsyncMock(side_effect=MemoryPublicationAbandonedError("abandoned")),
    )
    result = await maintenance_workflow.prepare_memory_maintenance_activity(
        MemoryMaintenanceRequest(timeout_seconds=30)
    )
    assert result == MemoryMaintenancePreparationResult(
        kind="complete", reason="publication_abandoned"
    )


@pytest.mark.parametrize(
    "observations",
    [
        None,
        "invalid",
        [None],
        [{}],
        [{"observation_id": 1, "body_markdown": "lesson"}],
        [{"observation_id": "", "body_markdown": "lesson"}],
        [{"observation_id": " ", "body_markdown": "lesson"}],
        [{"observation_id": "id", "body_markdown": " "}],
        [{"observation_id": "id", "body_markdown": "lesson"}] * 2,
    ],
)
def test_extraction_payload_rejects_invalid_observations(observations) -> None:
    with pytest.raises((TypeError, ValueError)):
        MemoryExtractionRegistrationPayload(
            extraction_id="extraction",
            source_workflow="issue-review",
            source_run_id="run",
            source_unit_id="review",
            execution_archive_digest="digest",
            trajectory_reference=_reference(),
            observations=observations,
            skipped=False,
            summary="Produced.",
            observation_produced=True,
        )

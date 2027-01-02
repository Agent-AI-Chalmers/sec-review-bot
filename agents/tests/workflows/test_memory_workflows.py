from compression import zstd
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, replace
from datetime import datetime, timedelta
from hashlib import sha256
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, call

import pytest
from temporalio import activity
from temporalio.converter import DataConverter
from temporalio.exceptions import ApplicationError
from temporalio.worker import Worker

from sec_review_agents.agents.memory_maintainer.model import MemoryMaintenanceOutput
from sec_review_agents.artifacts import s3_adapter
from sec_review_agents.artifacts.reference import ArtifactReference
from sec_review_agents.execution_archives.bundle import (
    ArchiveReviewUnit,
    publish_execution_archive,
)
from sec_review_agents.memory import catalog_client, coordinated_maintenance, extractor
from sec_review_agents.memory.catalog_client import (
    MemoryAutomationPausedError,
    MemoryCatalogClient,
    MemoryCatalogConflictError,
    MemoryPublicationAbandonedError,
)
from sec_review_agents.memory.coordinated_maintenance import (
    CoordinatedReorganizationResult,
)
from sec_review_agents.memory.extractor import MemoryObservationPreviewResult
from sec_review_agents.memory.version_commit_input import (
    MemoryTreeVersionCommitInput,
)
from sec_review_agents.temporal.support import activity_retry_policy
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

_ARCHIVE = ArtifactReference(
    uri="s3://sec-review/runs/run-1/artifacts/execution-archive.v1.tar.zst",
    digest=f"sha256:{'a' * 64}",
    media_type="application/tar+zstd",
    size_bytes=42,
)
_TREE = ArtifactReference(
    uri="s3://sec-review/memory/tree.tar.zst",
    digest=f"sha256:{'b' * 64}",
    media_type="application/tar+zstd",
    size_bytes=28,
)
_TRAJECTORY = ArtifactReference(
    uri="s3://sec-review/memory/trajectories/trajectory.v1.jsonl.zst",
    digest=f"sha256:{'c' * 64}",
    media_type="application/zstd",
    size_bytes=10,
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
        memory_tree_reference=_TREE,
        trajectory_reference=_TRAJECTORY,
        maintenance_report=_report(observation_ids),
        source_kind="learning" if observation_ids else "reorganization",
    )


@pytest.mark.parametrize(
    ("overrides", "message"),
    [
        ({"operation_id": "  "}, "operation_id"),
        ({"operation_id": None}, "operation_id"),
        ({"expected_active_version": 0.5}, "expected_active_version"),
        ({"observation_ids": ["extraction-1"]}, "tuple"),
        ({"observation_ids": (1,)}, "observation_ids"),
        ({"expected_active_version": True}, "expected_active_version"),
        ({"expected_active_version": -1}, "expected_active_version"),
        ({"observation_ids": ()}, "must be non-empty"),
        ({"source_kind": "reorganization"}, "must not consume"),
        ({"source_kind": "unknown"}, "source_kind"),
        ({"memory_tree_reference": None}, "tree reference"),
        ({"trajectory_reference": None}, "trajectory reference"),
        ({"observation_ids": (" ",)}, "observation_ids"),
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
    with pytest.raises((TypeError, ValueError), match=message):
        replace(_commit_input(), **overrides)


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
    with pytest.raises(ValueError, match=message):
        replace(MemoryMaintenanceRequest(30), **overrides)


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


@pytest.mark.parametrize(
    "changes",
    [
        {"kind": "unknown"},
        {"kind": "prepared"},
        {"kind": "prepared", "commit_input": _commit_input(), "summary": "unexpected"},
    ],
)
def test_maintenance_preparation_requires_a_known_variant(changes):
    with pytest.raises(ValueError):
        MemoryMaintenancePreparationResult(**changes)


def test_extraction_workflow_id_is_stable_per_trajectory_unit() -> None:
    first = memory_extraction_workflow_id(
        execution_archive_digest=_ARCHIVE.digest, unit_id="case-a"
    )
    assert first == memory_extraction_workflow_id(
        execution_archive_digest=_ARCHIVE.digest, unit_id="case-a"
    )
    assert first != memory_extraction_workflow_id(
        execution_archive_digest=_ARCHIVE.digest, unit_id="case-b"
    )
    assert first != memory_extraction_workflow_id(
        execution_archive_digest=f"sha256:{'d' * 64}", unit_id="case-a"
    )


_REQUEST = MemoryExtractionRequest("issue-review", "run-1", "review", _ARCHIVE, 30)
_LEARN = MemoryMaintenanceRequest(timeout_seconds=30, batch_size=7)
_REORGANIZE = MemoryMaintenanceRequest(timeout_seconds=90, mode="reorganization")


def _payload(*ids: str) -> MemoryExtractionRegistrationPayload:
    return MemoryExtractionRegistrationPayload(
        extraction_id="extraction-1",
        source_workflow="issue-review",
        source_run_id="run-1",
        source_unit_id="review",
        execution_archive_digest=_ARCHIVE.digest,
        trajectory_reference=_TRAJECTORY,
        observations=[
            {"observation_id": item, "body_markdown": "lesson"} for item in ids
        ],
        skipped=not ids,
        summary="Extraction complete.",
        observation_produced=bool(ids),
    )


@pytest.fixture
def catalog(monkeypatch) -> Mock:
    client = Mock(spec_set=MemoryCatalogClient)
    client.get_memory_tree_automation.return_value = {"state": "enabled"}
    monkeypatch.setenv("AGENT_MEMORY_PROCESSING_ENABLED", "true")
    monkeypatch.setattr(
        catalog_client, "configured_memory_catalog_client", lambda: client
    )
    return client


@pytest.mark.parametrize("size", [1, 100])
def test_learning_accepts_both_catalog_batch_limits(size):
    assert replace(_LEARN, batch_size=size).batch_size == size


def test_first_learning_commit_can_decide_observations_in_a_different_order():
    version = replace(
        _commit_input(observation_ids=("a", "b")),
        expected_active_version=0,
        maintenance_report=_report(("b", "a")),
    )
    assert version.observation_ids == ("a", "b")


@pytest.mark.parametrize("reason", ["", "   ", 1, None])
def test_disabled_extraction_requires_a_reason(reason):
    with pytest.raises(ValueError, match="reason"):
        MemoryExtractionPreparationResult(kind="disabled", reason=reason)


@pytest.mark.parametrize(
    "changes",
    [
        {"kind": "disabled", "reason": "off", "registration_payload": _payload()},
        {"kind": "prepared", "registration_payload": None},
        {"kind": "prepared", "registration_payload": _payload(), "reason": "off"},
        {"kind": "other"},
    ],
)
def test_extraction_preparation_keeps_disabled_and_prepared_results_distinct(changes):
    with pytest.raises(ValueError):
        MemoryExtractionPreparationResult(**changes)


@pytest.mark.asyncio
@pytest.mark.parametrize("ids", [[], ["obs.01_a-b:2", "Obs.01_a-b:2"]])
async def test_extraction_payload_round_trips_through_temporal_converter(ids):
    payload = _payload(*ids)
    encoded = await DataConverter.default.encode([payload])
    decoded = await DataConverter.default.decode(
        encoded, [MemoryExtractionRegistrationPayload]
    )
    assert decoded == [payload]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "changes,field",
    [
        ({"skipped": "yes"}, "skipped"),
        ({"skipped": True}, "skipped"),
        ({"observation_produced": False}, "observation_produced"),
    ],
)
async def test_temporal_rejects_inconsistent_observation_flags(changes, field):
    encoded = await DataConverter.default.encode(
        [{**asdict(_payload("entry")), **changes}]
    )
    with pytest.raises((TypeError, ValueError), match=field):
        await DataConverter.default.decode(
            encoded, [MemoryExtractionRegistrationPayload]
        )


@pytest.mark.parametrize(
    "field",
    [
        "extraction_id",
        "source_workflow",
        "source_run_id",
        "source_unit_id",
        "execution_archive_digest",
        "summary",
        "trajectory_reference",
        "observation_produced",
        "skipped",
    ],
)
def test_registration_rejects_wrong_field_types(field):
    with pytest.raises(TypeError):
        replace(_payload(), **{field: 1})


@pytest.mark.asyncio
@pytest.mark.parametrize("bodies", [[], ["first", "second"]])
async def test_extraction_publishes_only_the_selected_unit_before_confirmation(
    monkeypatch, tmp_path: Path, catalog, bodies
):
    root = tmp_path / "artifacts"
    units = []
    for name in ("other", "review"):
        paths = root / name / "trajectories"
        paths.mkdir(parents=True)
        (paths / "analyzer.jsonl").write_text(name + "\n", encoding="utf-8")
        units.append(ArchiveReviewUnit(name, paths))
    archive = publish_execution_archive(
        run_id="run-1",
        artifact_root=root,
        review_units=units,
        result={},
        destination_scheme="file",
    ).reference
    request = replace(_REQUEST, execution_archive=archive)
    identity = memory_extraction_workflow_id(
        execution_archive_digest=archive.digest, unit_id="review"
    )
    catalog.list_extraction_publications.return_value = []
    trace = b'{"event":"complete"}\n'

    async def preview(
        paths,
        *,
        deployment,
        extraction_id_value,
        job_id,
        source_workflow,
        run_id,
        extractor_trajectory_path,
    ):
        assert [p.read_text(encoding="utf-8") for p in paths] == ["review\n"]
        assert (source_workflow, run_id, deployment) == (
            "issue-review",
            "run-1",
            "test-model",
        )
        assert extraction_id_value == job_id == identity
        extractor_trajectory_path.parent.mkdir(parents=True, exist_ok=True)
        extractor_trajectory_path.write_bytes(trace)
        return MemoryObservationPreviewResult(
            extraction_id=identity,
            observations=bodies,
            skipped=not bodies,
            summary="Finished.",
            extractor_trajectory_path=extractor_trajectory_path,
        )

    saved = []

    def upload(reference: ArtifactReference, *, key: str, description: str):
        local = Path.from_uri(reference.uri)
        content = local.read_bytes()
        assert zstd.decompress(content) == trace
        digest = sha256(content).hexdigest()
        assert (
            key
            == f"memory/trajectories/memory-extractor/{digest}/trajectory.v1.jsonl.zst"
        )
        remote = ArtifactReference(
            f"s3://artifacts/{key}",
            f"sha256:{digest}",
            "application/zstd",
            len(content),
        )
        catalog.reserve_extraction_publication.assert_called_once()
        assert (
            catalog.reserve_extraction_publication.call_args.args[0]["registration"][
                "trajectory_reference"
            ]
            == remote.as_dict()
        )
        catalog.confirm_extraction_publication.assert_not_called()
        saved.append((local, remote))
        return remote

    monkeypatch.setattr(extractor, "preview_memory_observation_from_paths", preview)
    monkeypatch.setenv("SEC_REVIEW_ARTIFACT_S3_BUCKET", "artifacts")
    monkeypatch.setattr(s3_adapter, "publish_immutable_s3_artifact", upload)
    result = await prepare_memory_extraction(request, deployment="test-model")
    ((local, remote),) = saved
    assert not local.exists()
    registration = {
        "extraction_id": identity,
        "source_workflow": "issue-review",
        "source_run_id": "run-1",
        "source_unit_id": "review",
        "execution_archive_digest": archive.digest,
        "observations": [
            {"observation_id": f"{identity}:observation:{i:04d}", "body_markdown": body}
            for i, body in enumerate(bodies, 1)
        ],
    }
    intent = {
        "registration": {**registration, "trajectory_reference": remote.as_dict()},
        "summary": "Finished.",
    }
    catalog.list_extraction_publications.assert_called_once_with(identity)
    catalog.reserve_extraction_publication.assert_called_once_with(intent)
    catalog.confirm_extraction_publication.assert_called_once_with(intent)
    assert result == MemoryExtractionRegistrationPayload(
        **registration,
        trajectory_reference=remote,
        skipped=not bodies,
        observation_produced=bool(bodies),
        summary="Finished.",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "field",
    [
        "source_run_id",
        "source_unit_id",
        "source_workflow",
        "execution_archive_digest",
        None,
    ],
)
async def test_selected_extraction_needs_matching_provenance_and_an_existing_trace(
    monkeypatch, catalog, field
):
    registration = asdict(_payload("obs"))
    if field:
        registration[field] = "different"
    catalog.list_extraction_publications.return_value = [
        {
            "status": "selected",
            "intent": {"registration": registration, "summary": "Original."},
        }
    ]
    exists = Mock(return_value=False)
    monkeypatch.setattr(s3_adapter, "s3_artifact_exists", exists)
    with pytest.raises(
        RuntimeError, match="provenance" if field else "artifact is missing"
    ):
        await prepare_memory_extraction(_REQUEST)
    if field:
        exists.assert_not_called()
    else:
        exists.assert_called_once_with(_TRAJECTORY)
    catalog.confirm_extraction_publication.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("enabled", [True, False])
async def test_extraction_workflow_only_registers_prepared_payloads(
    monkeypatch, enabled
):
    monkeypatch.setenv("AGENT_MEMORY_PROCESSING_ENABLED", str(enabled).lower())
    client = Mock(return_value=Mock())
    monkeypatch.setattr(catalog_client, "configured_memory_catalog_client", client)
    payload = _payload("obs")
    prepare = AsyncMock(return_value=payload)
    monkeypatch.setattr(extraction_workflow, "prepare_memory_extraction", prepare)
    request = replace(_REQUEST, timeout_seconds=90 if enabled else 30)
    first = await extraction_workflow.prepare_memory_extraction_activity(request)
    execute = AsyncMock(side_effect=[first, {"ok": True, "result": "registered"}])
    monkeypatch.setattr(extraction_workflow.workflow, "execute_activity", execute)
    result = await MemoryExtractionWorkflow().run(request)
    timeout = timedelta(seconds=request.timeout_seconds)
    calls = [
        call(
            extraction_workflow.prepare_memory_extraction_activity,
            request,
            schedule_to_close_timeout=timeout,
            heartbeat_timeout=timedelta(seconds=60 if enabled else 30),
            retry_policy=activity_retry_policy(),
        )
    ]
    if enabled:
        prepare.assert_awaited_once_with(request)
        assert result == {"ok": True, "result": "registered"}
        calls.append(
            call(
                extraction_workflow.register_memory_extraction_activity,
                payload,
                schedule_to_close_timeout=timeout,
                retry_policy=activity_retry_policy(),
            )
        )
    else:
        assert result == {
            "ok": True,
            "skipped": True,
            "reason": "AGENT_MEMORY_PROCESSING_ENABLED is false.",
        }
        client.assert_not_called()
        prepare.assert_not_awaited()
    assert execute.await_args_list == calls


@pytest.mark.parametrize("ids", [(), ("first", "second")])
def test_extraction_retries_reuse_registration_even_after_processing_stops(
    monkeypatch, catalog, ids
):
    payload = _payload(*ids)
    monkeypatch.setenv("AGENT_MEMORY_PROCESSING_ENABLED", "false")
    results = [
        extraction_workflow.register_memory_extraction_activity(payload)
        for _ in range(2)
    ]
    assert (
        results
        == [
            {
                "ok": True,
                "skipped": not ids,
                "summary": "Extraction complete.",
                "extraction_id": "extraction-1",
                "observation_produced": bool(ids),
                "trajectory_reference": _TRAJECTORY.as_dict(),
            }
        ]
        * 2
    )
    assert (
        catalog.register_extraction.call_args_list
        == [
            call(
                extraction_id="extraction-1",
                source_workflow="issue-review",
                source_run_id="run-1",
                source_unit_id="review",
                execution_archive_digest=_ARCHIVE.digest,
                trajectory_reference=_TRAJECTORY,
                observations=[
                    {"observation_id": item, "body_markdown": "lesson"} for item in ids
                ],
            )
        ]
        * 2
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
        replace(_payload("entry"), observations=observations)


@pytest.mark.parametrize(
    "step,payload,method,kind",
    [
        (
            extraction_workflow.register_memory_extraction_activity,
            _payload(),
            "register_extraction",
            "MEMORY_CATALOG_EXTRACTION_CONFLICT",
        ),
        (
            maintenance_workflow.commit_memory_tree_version_activity,
            _commit_input(),
            "create_learning_version",
            "MEMORY_CATALOG_VERSION_CONFLICT",
        ),
        (
            maintenance_workflow.commit_memory_tree_version_activity,
            _commit_input(observation_ids=()),
            "create_reorganization_version",
            "MEMORY_CATALOG_VERSION_CONFLICT",
        ),
    ],
)
def test_catalog_conflicts_are_nonretryable(catalog, step, payload, method, kind):
    getattr(catalog, method).side_effect = MemoryCatalogConflictError(
        "content mismatch"
    )
    with pytest.raises(ApplicationError) as captured:
        step(payload)
    assert captured.value.type == kind
    assert captured.value.non_retryable is True


@pytest.mark.asyncio
async def test_memory_activities_require_catalog_for_processing_or_commit(monkeypatch):
    monkeypatch.setenv("AGENT_MEMORY_PROCESSING_ENABLED", "true")
    monkeypatch.delenv("AGENT_MEMORY_CATALOG_URL", raising=False)
    with pytest.raises(ValueError, match="AGENT_MEMORY_CATALOG_URL"):
        await extraction_workflow.prepare_memory_extraction_activity(_REQUEST)
    with pytest.raises(ValueError, match="AGENT_MEMORY_CATALOG_URL"):
        await maintenance_workflow.prepare_memory_maintenance_activity(_LEARN)
    with pytest.raises(ValueError, match="AGENT_MEMORY_CATALOG_URL"):
        maintenance_workflow.count_pending_memory_observations_activity()
    with pytest.raises(RuntimeError):
        extraction_workflow.register_memory_extraction_activity(_payload())
    with pytest.raises(RuntimeError):
        maintenance_workflow.commit_memory_tree_version_activity(_commit_input())


@pytest.mark.asyncio
async def test_disabled_maintenance_never_queries_catalog_or_prepares_memories(
    monkeypatch,
):
    configure = Mock()
    prepare = AsyncMock()
    monkeypatch.setenv("AGENT_MEMORY_PROCESSING_ENABLED", "false")
    monkeypatch.setattr(catalog_client, "configured_memory_catalog_client", configure)
    monkeypatch.setattr(
        coordinated_maintenance, "prepare_coordinated_memory_learning", prepare
    )
    reason = "AGENT_MEMORY_PROCESSING_ENABLED is false."
    assert maintenance_workflow.count_pending_memory_observations_activity() == {
        "ok": True,
        "skipped": True,
        "reason": reason,
        "pending_count": 0,
        "oldest_pending_created_at": None,
    }
    assert await maintenance_workflow.prepare_memory_maintenance_activity(
        _LEARN
    ) == MemoryMaintenancePreparationResult(kind="complete", reason=reason)
    configure.assert_not_called()
    prepare.assert_not_awaited()


def test_count_pending_observations_preserves_the_oldest_timestamp(catalog):
    backlog = {
        "pending_count": 2,
        "oldest_pending_created_at": "2026-01-01T00:00:00+00:00",
    }
    catalog.get_observation_backlog.return_value = backlog
    assert maintenance_workflow.count_pending_memory_observations_activity() == {
        "ok": True,
        "skipped": False,
        **backlog,
    }
    catalog.get_observation_backlog.assert_called_once_with()


@pytest.fixture
def prepare_activities(monkeypatch):
    monkeypatch.setattr(
        activity, "info", lambda: SimpleNamespace(workflow_run_id="run-1")
    )
    learn, reorganize = AsyncMock(), AsyncMock()
    monkeypatch.setattr(
        coordinated_maintenance, "prepare_coordinated_memory_learning", learn
    )
    monkeypatch.setattr(
        coordinated_maintenance, "prepare_coordinated_memory_reorganization", reorganize
    )
    return learn, reorganize


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "operation", [_LEARN, _REORGANIZE], ids=["learning", "reorganization"]
)
async def test_paused_maintenance_abandons_the_matching_operation(
    catalog, prepare_activities, operation
):
    catalog.get_memory_tree_automation.return_value = {"state": "paused"}
    assert await maintenance_workflow.prepare_memory_maintenance_activity(
        operation
    ) == MemoryMaintenancePreparationResult(kind="complete", reason="automation_paused")
    catalog.abandon_version_publications.assert_called_once_with(
        "memory-tree-run-1", kind=operation.mode
    )
    catalog.get_learning_input.assert_not_called()
    for prepare in prepare_activities:
        prepare.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "operation", [_LEARN, _REORGANIZE], ids=["learning", "reorganization"]
)
async def test_abandoned_preparation_returns_a_stop_reason(
    catalog, prepare_activities, operation
):
    for prepare in prepare_activities:
        prepare.side_effect = MemoryPublicationAbandonedError("abandoned")
    assert await maintenance_workflow.prepare_memory_maintenance_activity(
        operation
    ) == MemoryMaintenancePreparationResult(
        kind="complete", reason="publication_abandoned"
    )
    catalog.abandon_version_publications.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("version", [_commit_input(), None], ids=["pending", "empty"])
async def test_learning_uses_the_requested_catalog_batch(
    catalog, prepare_activities, version
):
    learn, reorganize = prepare_activities
    learn.return_value = version
    result = await maintenance_workflow.prepare_memory_maintenance_activity(_LEARN)
    learn.assert_awaited_once_with(
        catalog_client=catalog,
        operation_id="memory-tree-run-1",
        deployment=None,
        batch_size=7,
    )
    reorganize.assert_not_awaited()
    catalog.abandon_version_publications.assert_not_called()
    if version is None:
        assert result == MemoryMaintenancePreparationResult(
            kind="complete", summary="No pending memory observations selected."
        )
    else:
        assert result == MemoryMaintenancePreparationResult(
            kind="prepared", commit_input=version
        )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "version", [_commit_input(observation_ids=()), None], ids=["active", "absent"]
)
async def test_reorganization_without_a_version_forwards_the_catalog_summary(
    catalog, prepare_activities, version
):
    learn, reorganize = prepare_activities
    reorganize.return_value = CoordinatedReorganizationResult(
        commit_input=version, summary="No active memory."
    )
    result = await maintenance_workflow.prepare_memory_maintenance_activity(_REORGANIZE)
    reorganize.assert_awaited_once_with(
        catalog_client=catalog, operation_id="memory-tree-run-1", deployment=None
    )
    learn.assert_not_awaited()
    catalog.abandon_version_publications.assert_not_called()
    if version is None:
        assert result == MemoryMaintenancePreparationResult(
            kind="complete", summary="No active memory."
        )
    else:
        assert result == MemoryMaintenancePreparationResult(
            kind="prepared", commit_input=version
        )


@pytest.mark.parametrize(
    "error,reason",
    [
        (MemoryAutomationPausedError, "automation_paused"),
        (MemoryPublicationAbandonedError, "publication_abandoned"),
    ],
)
def test_commit_pause_and_abandonment_complete_without_failure(catalog, error, reason):
    catalog.create_learning_version.side_effect = error("stopped")
    assert maintenance_workflow.commit_memory_tree_version_activity(
        _commit_input()
    ) == {"ok": True, "skipped": True, "processed_count": 0, "reason": reason}


@pytest.mark.parametrize(
    "source",
    [
        None,
        {"kind": "learning", "operation_id": "another-operation"},
        {"kind": "reorganization", "operation_id": "memory-tree-run-1"},
    ],
)
def test_commit_rejects_unrelated_operation(catalog, source):
    catalog.create_learning_version.return_value = {"source": source}
    with pytest.raises(RuntimeError, match="operation identity"):
        maintenance_workflow.commit_memory_tree_version_activity(_commit_input())


@pytest.mark.parametrize("ids", [("extraction-2", "extraction-1"), ()])
def test_retries_keep_prepared_version_and_references_when_processing_stops(
    monkeypatch, catalog, ids
):
    prepared = _commit_input(observation_ids=ids)
    target = (
        catalog.create_learning_version
        if ids
        else catalog.create_reorganization_version
    )
    target.return_value = {
        "source": {
            "kind": "learning" if ids else "reorganization",
            "operation_id": "memory-tree-run-1",
        }
    }
    first = maintenance_workflow.commit_memory_tree_version_activity(prepared)
    monkeypatch.setenv("AGENT_MEMORY_PROCESSING_ENABLED", "false")
    assert (
        first
        == maintenance_workflow.commit_memory_tree_version_activity(prepared)
        == {
            "ok": True,
            "skipped": False,
            "processed_count": len(ids),
            "summary": "Processed 2 memory observations."
            if ids
            else "Reorganized the active memory tree.",
        }
    )
    assert (
        target.call_args_list
        == [
            call(
                operation_id="memory-tree-run-1",
                expected_active_version=3,
                memory_tree_reference=_TREE,
                trajectory_reference=_TRAJECTORY,
                maintenance_report=_report(ids),
                **({"observation_ids": list(ids)} if ids else {}),
            )
        ]
        * 2
    )
    (
        catalog.create_reorganization_version
        if ids
        else catalog.create_learning_version
    ).assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "scheduled, pending, oldest, should_prepare",
    [
        (True, 9, None, False),
        (True, 9, "2026-01-01T00:00:01+00:00", False),
        (True, 10, None, True),
        (True, 1, "2026-01-01T00:00:00+00:00", True),
        (False, 1, None, True),
    ],
)
async def test_maintenance_prepares_on_manual_start_or_either_scheduled_threshold(
    monkeypatch, scheduled, pending, oldest, should_prepare
) -> None:
    monkeypatch.setattr(
        maintenance_workflow.workflow,
        "now",
        lambda: datetime.fromisoformat("2026-01-02T00:00:00+00:00"),
    )
    request = MemoryMaintenanceRequest(timeout_seconds=30, require_threshold=scheduled)
    execute = AsyncMock(
        side_effect=[
            {"ok": True, "pending_count": pending, "oldest_pending_created_at": oldest},
            MemoryMaintenancePreparationResult(
                kind="complete", summary="No observations selected."
            ),
            {"ok": True, "pending_count": 0},
        ]
    )
    monkeypatch.setattr(maintenance_workflow.workflow, "execute_activity", execute)

    result = await MemoryMaintenanceWorkflow().run(request)

    count = maintenance_workflow.count_pending_memory_observations_activity
    if not should_prepare:
        assert result == {
            "ok": True,
            "skipped": True,
            "reason": "below_threshold",
            "pending_count": pending,
            "oldest_pending_created_at": oldest,
        }
        assert [call.args for call in execute.await_args_list] == [(count,)]
        return
    assert [call.args for call in execute.await_args_list] == [
        (count,),
        (maintenance_workflow.prepare_memory_maintenance_activity, request),
        (count,),
    ]
    assert result == {
        "ok": True,
        "skipped": True,
        "summary": "No observations selected.",
        "processed_count": 0,
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "operation", [_LEARN, _REORGANIZE], ids=["learning", "reorganization"]
)
@pytest.mark.parametrize("remaining", [9, 10])
async def test_maintenance_commits_with_the_requested_deadline_and_checks_only_learning_backlog(
    monkeypatch, operation, remaining
):
    learning = operation.mode == "learning"
    version = _commit_input(observation_ids=("first",) if learning else ())
    prepared = MemoryMaintenancePreparationResult(kind="prepared", commit_input=version)
    result = {"ok": True, "processed_count": int(learning)}
    responses = [prepared, result]
    if learning:
        responses = [
            {"ok": True, "pending_count": 10},
            *responses,
            {"ok": True, "pending_count": remaining},
        ]
    execute = AsyncMock(side_effect=responses)
    resume = Mock()
    monkeypatch.setattr(maintenance_workflow.workflow, "execute_activity", execute)
    monkeypatch.setattr(maintenance_workflow.workflow, "continue_as_new", resume)
    assert await MemoryMaintenanceWorkflow().run(operation) == result
    timeout = timedelta(seconds=operation.timeout_seconds)
    options = {
        "schedule_to_close_timeout": timeout,
        "retry_policy": activity_retry_policy(),
    }
    expected = [
        call(
            maintenance_workflow.prepare_memory_maintenance_activity,
            operation,
            heartbeat_timeout=timedelta(seconds=30 if learning else 60),
            **options,
        ),
        call(
            maintenance_workflow.commit_memory_tree_version_activity, version, **options
        ),
    ]
    if learning:
        count = call(
            maintenance_workflow.count_pending_memory_observations_activity, **options
        )
        expected = [count, *expected, count]
    assert execute.await_args_list == expected
    if learning and remaining == 10:
        resume.assert_called_once_with(operation)
    else:
        resume.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("during_commit", [False, True])
@pytest.mark.parametrize("reason", ["automation_paused", "publication_abandoned"])
async def test_large_backlog_cannot_restart_a_stopped_maintenance_pass(
    monkeypatch, during_commit, reason
):
    stopped = {"ok": True, "skipped": True, "processed_count": 0, "reason": reason}
    steps: list[object] = [{"ok": True, "pending_count": 100}]
    if during_commit:
        steps.extend(
            [
                MemoryMaintenancePreparationResult(
                    kind="prepared", commit_input=_commit_input()
                ),
                stopped,
            ]
        )
    else:
        steps.append(MemoryMaintenancePreparationResult(kind="complete", reason=reason))
    execute = AsyncMock(side_effect=steps)
    resume = Mock()
    monkeypatch.setattr(maintenance_workflow.workflow, "execute_activity", execute)
    monkeypatch.setattr(maintenance_workflow.workflow, "continue_as_new", resume)
    assert await MemoryMaintenanceWorkflow().run(_LEARN) == stopped
    assert execute.await_args_list[0].args == (
        maintenance_workflow.count_pending_memory_observations_activity,
    )
    assert execute.await_count == len(steps)
    resume.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("extracting", [True, False], ids=["extraction", "maintenance"])
async def test_temporal_retry_reuses_the_prepared_catalog_write_after_a_lost_response(
    monkeypatch, catalog, extracting
):
    """The second attempt must come from history without preparing a fresh version or trace."""
    payload = _payload()
    version = _commit_input(observation_ids=("second", "first"))
    prepare_extraction = AsyncMock(return_value=payload)
    prepare_learning = AsyncMock(return_value=version)
    monkeypatch.setattr(
        extraction_workflow,
        "prepare_memory_extraction",
        prepare_extraction,
    )
    monkeypatch.setattr(
        coordinated_maintenance,
        "prepare_coordinated_memory_learning",
        prepare_learning,
    )
    catalog.get_observation_backlog.return_value = {
        "pending_count": 1,
        "oldest_pending_created_at": None,
    }
    catalog.register_extraction.side_effect = [
        RuntimeError("response lost after persistence"),
        False,
    ]
    catalog.create_learning_version.side_effect = [
        RuntimeError("response lost after persistence"),
        {"source": {"kind": "learning", "operation_id": "memory-tree-run-1"}},
    ]
    queue = "memory-retry-test"
    async with temporal_time_skipping_environment() as env:
        with ThreadPoolExecutor(max_workers=2) as executor:
            async with Worker(
                env.client,
                task_queue=queue,
                workflows=[MemoryExtractionWorkflow, MemoryMaintenanceWorkflow],
                activities=[
                    extraction_workflow.prepare_memory_extraction_activity,
                    extraction_workflow.register_memory_extraction_activity,
                    maintenance_workflow.count_pending_memory_observations_activity,
                    maintenance_workflow.prepare_memory_maintenance_activity,
                    maintenance_workflow.commit_memory_tree_version_activity,
                ],
                activity_executor=executor,
            ):
                if extracting:
                    result = await env.client.execute_workflow(
                        MemoryExtractionWorkflow.run,
                        _REQUEST,
                        id=queue,
                        task_queue=queue,
                    )
                else:
                    result = await env.client.execute_workflow(
                        MemoryMaintenanceWorkflow.run,
                        _LEARN,
                        id=queue,
                        task_queue=queue,
                    )
    assert result["ok"] is True
    if extracting:
        prepare_extraction.assert_awaited_once_with(_REQUEST)
        assert result["extraction_id"] == "extraction-1"
        write = catalog.register_extraction
        assert write.call_args.kwargs["trajectory_reference"] == _TRAJECTORY
    else:
        prepare_learning.assert_awaited_once()
        assert result == {
            "ok": True,
            "skipped": False,
            "summary": "Processed 2 memory observations.",
            "processed_count": 2,
        }
        write = catalog.create_learning_version
        assert write.call_args.kwargs["observation_ids"] == ["second", "first"]
        assert (
            write.call_args.kwargs["maintenance_report"] == version.maintenance_report
        )
    first, retry = write.call_args_list
    assert first == retry

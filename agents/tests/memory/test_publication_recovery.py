"""Recover immutable intents before considering another model execution."""

from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, Mock, call

import pytest

from sec_review_agents.agents.memory_maintainer.model import MemoryMaintenanceOutput
from sec_review_agents.artifacts.reference import ArtifactReference
from sec_review_agents.memory.coordinated_maintenance import (
    prepare_coordinated_memory_learning,
    prepare_coordinated_memory_reorganization,
)
from sec_review_agents.memory.maintainer import MemoryMaintenanceResult
from sec_review_agents.workflows.memory.extraction import (
    MemoryExtractionRequest,
    memory_extraction_workflow_id,
    prepare_memory_extraction,
)


def _report(observation_ids: list[str]) -> dict[str, object]:
    return {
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


def reference(character: str) -> dict[str, object]:
    return {
        "uri": f"s3://sec-review/memory/{character}",
        "digest": f"sha256:{character * 64}",
        "media_type": "application/zstd",
        "size_bytes": 42,
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["reserved", "present", "selected"])
async def test_extraction_recovers_full_intent_without_rerunning_model(
    monkeypatch, status
):
    diagnostic = ArtifactReference.from_mapping(reference("a"))
    extraction_id = memory_extraction_workflow_id(
        execution_archive_digest=diagnostic.digest, unit_id="review"
    )
    trajectory_reference = reference("b")
    intent = {
        "registration": {
            "extraction_id": extraction_id,
            "source_workflow": "issue-review",
            "source_run_id": "run-1",
            "source_unit_id": "review",
            "execution_archive_digest": diagnostic.digest,
            "trajectory_reference": trajectory_reference,
            "observations": [
                {
                    "observation_id": "observation-1",
                    "body_markdown": "Original observation.",
                },
                {
                    "observation_id": "observation-2",
                    "body_markdown": "Independent lesson.",
                },
            ],
        },
        "summary": "Original summary.",
    }
    catalog = Mock()
    catalog.list_extraction_publications.return_value = [
        {"status": status, "intent": intent}
    ]
    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        lambda: catalog,
    )
    monkeypatch.setattr(
        "sec_review_agents.artifacts.s3_adapter.s3_artifact_exists", lambda _: True
    )
    result = await prepare_memory_extraction(
        MemoryExtractionRequest(
            "issue-review",
            "run-1",
            "review",
            diagnostic,
            30,
        )
    )
    assert result.observations == [
        {"observation_id": "observation-1", "body_markdown": "Original observation."},
        {"observation_id": "observation-2", "body_markdown": "Independent lesson."},
    ]
    assert result.summary == "Original summary."
    assert result.trajectory_reference.as_dict() == trajectory_reference
    catalog.confirm_extraction_publication.assert_called_once_with(intent)


def _intent(version: int, tree: str, trace: str, ids: list[str]) -> dict[str, Any]:
    return {
        "expected_active_version": version,
        "memory_tree_reference": reference(tree),
        "source": {
            "kind": "learning" if ids else "reorganization",
            "operation_id": "maintain-1",
            **({"observation_ids": ids} if ids else {}),
            "trajectory_reference": reference(trace),
            "maintenance_report": _report(ids),
        },
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "probes",
    [
        [False],
        [RuntimeError("S3 unavailable")],
        [True, False],
        [True, RuntimeError("S3 unavailable")],
    ],
)
async def test_selected_maintenance_never_rebuilds_a_missing_or_uncertain_artifact(
    monkeypatch, probes
):
    catalog = Mock()
    catalog.list_version_publications.return_value = [
        {"status": "selected", "intent": _intent(2, "a", "b", ["extract-1"])}
    ]
    monkeypatch.setattr(
        "sec_review_agents.memory.coordinated_maintenance.s3_artifact_exists",
        Mock(side_effect=probes),
    )
    with pytest.raises(RuntimeError):
        await prepare_coordinated_memory_learning(
            catalog_client=catalog, operation_id="maintain-1", batch_size=10
        )
    catalog.get_learning_input.assert_not_called()
    catalog.reserve_version_publication.assert_not_called()
    catalog.confirm_version_publication.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "ids", [["extract-2", "extract-1"], []], ids=["learning", "reorganization"]
)
async def test_maintenance_recovery_reuses_tree_trajectory_and_observations(
    monkeypatch, ids
):
    intent = _intent(2, "a", "b", ids)
    source = intent["source"]
    catalog = Mock()
    catalog.list_version_publications.return_value = [
        {"status": "reserved", "intent": intent}
    ]
    probe = Mock(return_value=True)
    monkeypatch.setattr(
        "sec_review_agents.memory.coordinated_maintenance.s3_artifact_exists", probe
    )
    if ids:
        result = await prepare_coordinated_memory_learning(
            catalog_client=catalog, operation_id="maintain-1", batch_size=10
        )
    else:
        recovered = await prepare_coordinated_memory_reorganization(
            catalog_client=catalog, operation_id="maintain-1"
        )
        assert recovered.summary
        result = recovered.commit_input

    assert result is not None
    assert result.operation_id == "maintain-1"
    assert result.source_kind == source["kind"]
    assert result.expected_active_version == 2
    assert result.observation_ids == tuple(ids)
    assert result.memory_tree_reference.as_dict() == intent["memory_tree_reference"]
    assert result.trajectory_reference.as_dict() == source["trajectory_reference"]
    assert (
        result.maintenance_report.model_dump(mode="json")
        == source["maintenance_report"]
    )
    probe.assert_has_calls(
        [call(result.memory_tree_reference), call(result.trajectory_reference)],
        any_order=True,
    )
    catalog.list_version_publications.assert_called_once_with(
        "maintain-1", kind=source["kind"]
    )
    catalog.confirm_version_publication.assert_called_once_with(intent)
    catalog.get_learning_input.assert_not_called()
    catalog.get_memory_tree.assert_not_called()
    catalog.reserve_version_publication.assert_not_called()


@pytest.fixture
def learning_catalog(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Mock:
    catalog = Mock()
    catalog.list_version_publications.return_value = []
    catalog.get_learning_input.return_value = {
        "expected_active_version": 0,
        "active_memory_tree_reference": None,
        "observations": [
            {"observation_id": "extract-1", "body_markdown": "Already covered."}
        ],
    }
    tree = tmp_path / "memory"
    tree.mkdir()
    (tree / "MEMORY.md").write_text("# Index\n", encoding="utf-8")
    trajectory = tmp_path / "maintainer.jsonl"
    trajectory.write_text("{}\n", encoding="utf-8")
    candidate = MemoryMaintenanceResult(
        memory_tree_path=tree,
        maintainer_trajectory_path=trajectory,
        output=MemoryMaintenanceOutput.model_validate(_report(["extract-1"])),
    )
    monkeypatch.setattr(
        "sec_review_agents.memory.coordinated_maintenance.maintain_memory_tree",
        AsyncMock(return_value=candidate),
    )
    return catalog


@pytest.mark.asyncio
async def test_missing_bucket_prevents_publication_reservation(
    learning_catalog: Mock, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("SEC_REVIEW_ARTIFACT_S3_BUCKET", raising=False)
    with pytest.raises(RuntimeError, match="SEC_REVIEW_ARTIFACT_S3_BUCKET"):
        await prepare_coordinated_memory_learning(
            catalog_client=learning_catalog, operation_id="maintain-1", batch_size=10
        )
    learning_catalog.reserve_version_publication.assert_not_called()


@pytest.mark.asyncio
async def test_partial_upload_leaves_the_reservation_unconfirmed(
    learning_catalog: Mock, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("SEC_REVIEW_ARTIFACT_S3_BUCKET", "artifacts")
    storage = Mock()
    storage.put_object.side_effect = [None, OSError("second upload failed")]
    monkeypatch.setattr(
        "sec_review_agents.artifacts.s3_adapter.boto3.client",
        Mock(return_value=storage),
    )
    with pytest.raises(OSError, match="second upload failed"):
        await prepare_coordinated_memory_learning(
            catalog_client=learning_catalog, operation_id="maintain-1", batch_size=10
        )
    learning_catalog.reserve_version_publication.assert_called_once()
    learning_catalog.confirm_version_publication.assert_not_called()


@pytest.mark.asyncio
async def test_partial_maintenance_upload_does_not_mix_artifacts_from_different_attempts(
    monkeypatch,
):
    first = _intent(2, "a", "b", ["extract-1"])
    complete = _intent(3, "c", "d", ["extract-2"])
    catalog = Mock()
    catalog.list_version_publications.return_value = [
        {"status": "reserved", "intent": first},
        {"status": "reserved", "intent": complete},
    ]
    monkeypatch.setattr(
        "sec_review_agents.memory.coordinated_maintenance.s3_artifact_exists",
        Mock(side_effect=[True, False, True, True]),
    )
    result = await prepare_coordinated_memory_learning(
        catalog_client=catalog, operation_id="maintain-1", batch_size=10
    )
    assert result is not None
    assert result.expected_active_version == 3
    assert result.observation_ids == ("extract-2",)
    assert result.memory_tree_reference.as_dict() == complete["memory_tree_reference"]
    assert (
        result.trajectory_reference.as_dict()
        == complete["source"]["trajectory_reference"]
    )
    catalog.confirm_version_publication.assert_called_once_with(complete)
    catalog.get_learning_input.assert_not_called()


@pytest.mark.asyncio
async def test_abandoned_publication_never_recovers_or_runs_model(monkeypatch):
    from sec_review_agents.memory.catalog_client import MemoryPublicationAbandonedError

    catalog = Mock()
    catalog.list_version_publications.return_value = [
        {"status": "abandoned", "intent": {}}
    ]
    exists = Mock(
        side_effect=AssertionError("abandoned artifacts must not be recovered")
    )
    monkeypatch.setattr(
        "sec_review_agents.memory.coordinated_maintenance.s3_artifact_exists", exists
    )
    with pytest.raises(MemoryPublicationAbandonedError):
        await prepare_coordinated_memory_learning(
            catalog_client=catalog, operation_id="abandoned-1", batch_size=10
        )
    catalog.get_learning_input.assert_not_called()
    catalog.confirm_version_publication.assert_not_called()
    exists.assert_not_called()

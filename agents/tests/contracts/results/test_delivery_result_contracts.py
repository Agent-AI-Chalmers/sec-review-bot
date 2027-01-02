import json
from annotationlib import Format, get_annotations
from typing import get_args, get_type_hints

import pytest
from pydantic import ValidationError

import sec_review_agents.delivery_stages.result as delivery_result_module
from sec_review_agents.delivery_stages.execution.patch_synthesis import (
    synthesize_combined_delivery_patch,
)
from sec_review_agents.delivery_stages.execution.result import (
    DeliveryExecutionResult,
)
from sec_review_agents.delivery_stages.model import (
    DeliveryEntry,
    DeliveryPlan,
)
from sec_review_agents.delivery_stages.planning.stage import (
    generate_delivery_plan,
)
from sec_review_agents.delivery_stages.result import (
    DeliveryResult,
    build_delivery_result_from_outcomes,
    build_skipped_delivery_result,
    persist_delivery_result,
)
from sec_review_agents.workspace.file_changes import (
    DeletedFileChange,
    FileChange,
    UpsertFileChange,
)
from sec_review_agents.workspace.patches import PatchArtifact
from tests.contract_fixtures import contract_schema


@pytest.mark.parametrize(
    ("builder", "payload"),
    [
        (generate_delivery_plan, DeliveryPlan),
        (build_delivery_result_from_outcomes, DeliveryResult),
        (synthesize_combined_delivery_patch, PatchArtifact),
    ],
)
def test_delivery_stage_return_types(builder, payload) -> None:
    assert get_annotations(builder, format=Format.VALUE)["return"] == payload


def test_delivery_plan_tracks_required_sections() -> None:
    assert {
        name for name, field in DeliveryPlan.model_fields.items() if field.is_required()
    } == {
        "status",
        "metadata",
        "counts",
        "deliveries",
    }
    assert {
        name
        for name, field in DeliveryEntry.model_fields.items()
        if field.is_required()
    } == {
        "delivery_id",
        "strategy",
        "case_ids",
        "reason",
    }


def test_delivery_result_module_exports_result_helpers_only() -> None:
    assert set(delivery_result_module.__all__) == {
        "build_delivery_result_from_outcomes",
        "build_skipped_delivery_result",
        "persist_delivery_result",
    }


def test_file_change_types_match_shared_schema() -> None:
    variants = contract_schema("common.schema.json")["$defs"]["fileChange"]["oneOf"]
    by_status = {
        variant["properties"]["status"]["const"]: variant for variant in variants
    }
    assert set(by_status) == {"deleted", "upsert"}

    deleted_schema = by_status["deleted"]
    assert DeletedFileChange.__required_keys__ == set(deleted_schema["required"])
    assert DeletedFileChange.__optional_keys__ == set(
        deleted_schema["properties"]
    ) - set(deleted_schema["required"])
    deleted_annotations = get_type_hints(DeletedFileChange)
    assert set(get_args(deleted_annotations["status"])) == {"deleted"}

    upsert_schema = by_status["upsert"]
    assert UpsertFileChange.__required_keys__ == set(upsert_schema["required"])
    assert UpsertFileChange.__optional_keys__ == set(upsert_schema["properties"]) - set(
        upsert_schema["required"]
    )
    upsert_annotations = get_type_hints(UpsertFileChange)
    assert set(get_args(upsert_annotations["status"])) == {"upsert"}

    upsert_properties = upsert_schema["properties"]
    content_encoding = getattr(
        upsert_annotations["content_encoding"],
        "__value__",
        upsert_annotations["content_encoding"],
    )
    mode = getattr(upsert_annotations["mode"], "__value__", upsert_annotations["mode"])
    assert set(get_args(content_encoding)) == set(
        upsert_properties["content_encoding"]["enum"]
    )
    assert set(get_args(mode)) == set(upsert_properties["mode"]["enum"])


def test_execution_failure_preserves_diagnostics_but_omits_derived_paths() -> None:
    expected = {
        "delivery_id": "repair",
        "status": "failed",
        "error": "No patch produced",
        "patch_diff": "",
        "file_changes": [],
    }
    result = DeliveryExecutionResult.model_validate(
        expected | {"changed_files": ["stale"]}
    )
    assert json.loads(result.model_dump_json()) == expected


def _plan(delivery_id: str, *case_ids: str) -> DeliveryEntry:
    return DeliveryEntry(
        delivery_id=delivery_id,
        case_ids=list(case_ids),
        strategy="single" if len(case_ids) == 1 else "combined",
        reason="planned",
    )


def _ready(
    delivery_id: str, diff: str, *changes: FileChange
) -> DeliveryExecutionResult:
    return DeliveryExecutionResult(
        delivery_id=delivery_id,
        status="ready",
        error=None,
        patch_diff=diff,
        file_changes=list(changes),
    )


def test_publication_matches_outcomes_by_id_and_keeps_plan_order(tmp_path) -> None:
    deleted: DeletedFileChange = {"path": "old.py", "status": "deleted"}
    added: UpsertFileChange = {
        "path": "new.sh",
        "status": "upsert",
        "content": "echo done\n",
        "content_encoding": "utf-8",
        "mode": "100755",
    }
    first = {
        "delivery_id": "Fix A",
        "case_ids": ["z", "a"],
        "patch_diff": "rename\n",
        "file_changes": [deleted, added],
    }
    last = {
        "delivery_id": "cleanup",
        "case_ids": ["b"],
        "patch_diff": "remove\n",
        "file_changes": [deleted],
    }
    result = build_delivery_result_from_outcomes(
        deliveries=[
            _plan("missing", "m"),
            _plan("Fix A", "z", "unselected", "a"),
            _plan("excluded", "unselected"),
            _plan("cleanup", "b"),
        ],
        delivery_case_ids=["a", "b", "m", "z"],
        patch_outcomes=[
            _ready("cleanup", "remove\n", deleted),
            _ready("excluded", "excluded", added),
            _ready("Fix A", "rename\n", deleted, added),
        ],
    )

    expected = {"status": "completed", "deliveries": [first, last]}
    assert isinstance(result, DeliveryResult)
    assert json.loads(result.model_dump_json()) == expected
    persist_delivery_result(run_artifacts_root=tmp_path, result=result)
    stage = tmp_path / "delivery-execution"
    assert json.loads((stage / "delivery-result.json").read_text()) == expected
    assert {
        path.name: json.loads(path.read_text())
        for path in (stage / "artifacts").iterdir()
    } == {
        "Fix-A.json": first,
        "cleanup.json": last,
    }


def test_completed_without_publishable_patches_is_distinct_from_skipped(
    tmp_path,
) -> None:
    """Neither a ready flag nor residual changes from a failed attempt suffice on their own."""
    deleted: DeletedFileChange = {"path": "old.py", "status": "deleted"}
    outcomes = [
        _ready("", "no identity", deleted),
        _ready("empty", "preview only"),
        DeliveryExecutionResult(
            delivery_id="failed",
            status="failed",
            error="conflict",
            patch_diff="partial",
            file_changes=[deleted],
        ),
        DeliveryExecutionResult(
            delivery_id="unchanged",
            status="no-changes",
            error=None,
            patch_diff="",
            file_changes=[],
        ),
    ]
    completed = build_delivery_result_from_outcomes(
        deliveries=[_plan(outcome.delivery_id, "a") for outcome in outcomes],
        delivery_case_ids=["a"],
        patch_outcomes=outcomes,
    )
    skipped = build_skipped_delivery_result()
    for result, state in [(completed, "completed"), (skipped, "skipped")]:
        root = tmp_path / state
        expected = {"status": state, "deliveries": []}
        assert isinstance(result, DeliveryResult)
        assert json.loads(result.model_dump_json()) == expected
        persist_delivery_result(run_artifacts_root=root, result=result)
        stage = root / "delivery-execution"
        assert json.loads((stage / "delivery-result.json").read_text()) == expected
        assert not (stage / "artifacts").exists()


@pytest.mark.parametrize("case_ids", [[], ["a", "b"], ["a", "a"]])
def test_single_delivery_rejects_invalid_case_count(case_ids: list[str]) -> None:
    """Replay plans must not claim cases whose patches single execution ignores."""
    with pytest.raises(ValidationError, match="exactly one case ID"):
        DeliveryEntry.model_validate_json(
            json.dumps(
                {
                    "delivery_id": "delivery",
                    "strategy": "single",
                    "case_ids": case_ids,
                    "reason": "replay",
                }
            )
        )


@pytest.mark.parametrize("case_ids", [["a"], ["a", "b"]])
def test_combined_delivery_preserves_case_ids(case_ids: list[str]) -> None:
    entry = DeliveryEntry(
        delivery_id="delivery",
        strategy="combined",
        case_ids=case_ids,
        reason="synthesis",
    )
    assert entry.case_ids == case_ids

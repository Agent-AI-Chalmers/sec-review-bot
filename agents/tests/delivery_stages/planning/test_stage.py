import json
from pathlib import Path
from unittest.mock import patch

import pytest

from sec_review_agents.agents.delivery_planning.prompts import (
    build_repository_delivery_planning_user_prompt,
    build_repository_delivery_planning_workbench_system_prompt,
)
from sec_review_agents.delivery_stages.model import (
    DeliveryCaseInput,
    DeliveryPlanningCase,
)
from sec_review_agents.delivery_stages.planning import stage
from sec_review_agents.delivery_stages.planning.batching import planning_case_id_batches
from sec_review_agents.delivery_stages.planning.input import (
    build_delivery_planning_cases,
    prepare_delivery_planning_patch_view,
)
from sec_review_agents.delivery_stages.planning.stage import (
    DeliveryPlanningMode,
    build_skipped_delivery_plan,
    generate_delivery_plan,
    persist_delivery_plan,
)


def test_skipped_delivery_plan_build_and_persistence_are_separate(tmp_path) -> None:
    result = build_skipped_delivery_plan(total_case_count=3)
    result_path = tmp_path / "delivery-planning" / "delivery-plan.json"

    assert not result_path.exists()

    persist_delivery_plan(run_artifacts_root=tmp_path, result=result)

    assert json.loads(result_path.read_text(encoding="utf-8")) == result.model_dump(
        mode="json"
    )


@pytest.mark.parametrize(
    ("limit", "expected"),
    [
        (3, [["e", "f"], ["b", "d"], ["a", "c"]]),
        (1, [["e"], ["f"], ["b"], ["d"], ["a"], ["c"]]),
    ],
)
def test_planning_batches_keep_the_same_primary_path_together(limit, expected) -> None:
    paths = {
        "d": ["src/auth.ts"],
        "e": ["zzz.ts", " /src/assets.ts "],
        "a": ["src/orders.ts"],
        "c": ["src/orders.ts"],
        "b": ["src/auth.ts"],
        "f": ["src/assets.ts"],
    }
    cases = [
        DeliveryPlanningCase(case_id=key, overview="", changed_files=files)
        for key, files in paths.items()
    ]
    assert planning_case_id_batches(cases, max_batch_size=limit) == expected


@pytest.mark.parametrize(
    ("paths", "expected"),
    [
        ("aabbcd", [["0", "1", "4"], ["2", "3", "5"]]),
        ("aaaabb", [["4", "5", "3"], ["0", "1", "2"]]),
    ],
)
def test_planning_batches_fill_spare_capacity_and_only_split_oversized_paths(
    paths, expected
) -> None:
    cases = [
        DeliveryPlanningCase(case_id=str(i), overview="", changed_files=[path])
        for i, path in enumerate(paths)
    ]
    assert planning_case_id_batches(cases, max_batch_size=3) == expected


def _case(case_id: str, path: str, patch: str = "") -> DeliveryCaseInput:
    return DeliveryCaseInput(
        case_id=case_id,
        deliverable=True,
        reason=None,
        mitigation_overview=f"Remove {case_id}",
        mitigator_file_changes=[{"path": path, "status": "deleted"}],
        mitigator_patch_diff=patch,
    )


def test_input_preparation_separates_sorted_paths_from_patch_bytes(tmp_path):
    case = _case("a", "z.py", "first patch")
    case.mitigator_file_changes.extend(
        [
            {
                "path": "a.py",
                "status": "upsert",
                "content": "private contents",
                "content_encoding": "utf-8",
            },
            {"path": "z.py", "status": "deleted"},
        ]
    )
    cases = [case, _case("b", "b.py")]
    summaries = build_delivery_planning_cases(cases)

    assert [item.model_dump() for item in summaries] == [
        {"case_id": "a", "overview": "Remove a", "changed_files": ["a.py", "z.py"]},
        {"case_id": "b", "overview": "Remove b", "changed_files": ["b.py"]},
    ]
    folder = prepare_delivery_planning_patch_view(
        run_artifacts_root=tmp_path, case_results=cases
    )
    assert {p.name: p.read_text() for p in folder.iterdir()} == {
        "a.patch": "first patch"
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("planning_mode", ["single", "batched"])
@pytest.mark.parametrize("draft", ["valid", "repaired", "incomplete"])
async def test_delivery_planning_always_refines_once(
    tmp_path: Path, planning_mode: DeliveryPlanningMode, draft: str
) -> None:
    """Each draft gets one chance at repair, even if it already covers all cases."""
    root = tmp_path / "delivery-planning"
    plan_path = root / "delivery-plan.json"
    cases = [_case("a", "src/a.ts"), _case("b", "src/b.ts")]
    phases = []

    async def agent(*, workbench_state, system_prompt, trajectory_paths, **_kwargs):
        phase = "refinement" if phases else "draft"
        phases.append(phase)
        assert (
            system_prompt
            == build_repository_delivery_planning_workbench_system_prompt(phase=phase)
        )
        if phase == "refinement":
            directory = root / "refinement"
        else:
            directory = (
                root if planning_mode == "single" else root / "batches/batch-0001"
            )
        assert trajectory_paths == (directory / "trajectory.jsonl",)
        if (phase, draft) in {("draft", "valid"), ("refinement", "repaired")}:
            workbench_state.create_group(item_ids=["a", "b"], reason="Together")

    with patch.object(stage, "run_delivery_planning_agent", side_effect=agent):
        operation = generate_delivery_plan(
            run_artifacts_root=tmp_path, case_results=cases, planning_mode=planning_mode
        )
        if draft == "incomplete":
            with pytest.raises(RuntimeError, match="workbench state is incomplete"):
                await operation
            assert not plan_path.exists()
        else:
            result = await operation
            assert result.status == "completed"
            assert result.metadata.planning_mode == planning_mode
            assert result.metadata.agent_run_count == 2
            assert result.metadata.batch_size == (
                None if planning_mode == "single" else 30
            )
            assert result.counts.input_case_count == 2
            assert result.counts.delivery_count == 1
            assert [item.case_ids for item in result.deliveries] == [["a", "b"]]
            artifact = json.loads(plan_path.read_text())
            assert artifact == result.model_dump(mode="json")
            assert "agent_result" not in artifact
            assert "agent_results" not in artifact

    assert phases == ["draft", "refinement"]


@pytest.mark.asyncio
async def test_planner_reads_current_patches_and_archives_only_case_summaries(
    tmp_path: Path,
) -> None:
    root = tmp_path / "delivery-planning"
    patch_dir = root / "patches"
    patch_dir.mkdir(parents=True)
    (patch_dir / "stale.patch").write_text("stale")
    trajectory = root / "batches/batch-0001/trajectory.jsonl"
    trajectory.parent.mkdir(parents=True)
    trajectory.write_text("previous attempt")
    patch_text = "diff --git a/src/a.ts b/src/a.ts\n"
    cases = [_case("a", "src/a.ts", patch_text), _case("b", "src/b.ts")]
    expected = [
        {"case_id": "a", "overview": "Remove a", "changed_files": ["src/a.ts"]},
        {"case_id": "b", "overview": "Remove b", "changed_files": ["src/b.ts"]},
    ]

    async def agent(*, backend, workbench_state, trajectory_paths, **_kwargs):
        if trajectory_paths == (trajectory,):
            assert not trajectory.exists()
            content = backend.read("/patches/a.patch").file_data
            assert content and content["content"] == patch_text
            assert backend.write("/patches/new.patch", "unexpected").error
            assert list(patch_dir.iterdir()) == [patch_dir / "a.patch"]
            assert workbench_state.items_by_id["a"].payload == {
                "overview": "Remove a",
                "changed_files": ["src/a.ts"],
            }
            workbench_state.create_group(item_ids=["a", "b"], reason="Together")

    with patch.object(stage, "run_delivery_planning_agent", side_effect=agent):
        plan = await generate_delivery_plan(
            run_artifacts_root=tmp_path, case_results=cases
        )
    assert plan.metadata.planning_mode == "batched"
    assert json.loads((root / "delivery-planning-input.json").read_text()) == {
        "cases": expected
    }


@pytest.mark.asyncio
async def test_refinement_receives_each_batch_and_its_draft_origin(
    tmp_path: Path,
) -> None:
    cases = [
        _case("a", "src/a.ts"),
        _case("c", "src/b.ts"),
        _case("b", "src/a.ts"),
        _case("d", "src/b.ts"),
    ]
    root = tmp_path / "delivery-planning"
    batches = {
        root / "batches/batch-0001/trajectory.jsonl": ["a", "b"],
        root / "batches/batch-0002/trajectory.jsonl": ["c", "d"],
    }
    seen = []

    async def agent(*, workbench_state, user_prompt, trajectory_paths, **_kwargs):
        (trajectory,) = trajectory_paths
        if trajectory in batches:
            ids = batches[trajectory]
            assert workbench_state.ordered_item_ids == ids
            workbench_state.create_group(item_ids=ids, reason="Shared file")
            seen.append(trajectory)
            return
        assert trajectory == root / "refinement/trajectory.jsonl"
        assert sorted(seen) == list(batches)
        groups = workbench_state.read_groups()["groups"]
        assert [group["item_ids"] for group in groups] == list(batches.values())
        expected = [
            DeliveryPlanningCase(
                case_id=case.case_id,
                overview=case.mitigation_overview,
                changed_files=[case.mitigator_file_changes[0]["path"]],
            )
            for case in cases
        ]
        assert user_prompt == build_repository_delivery_planning_user_prompt(
            expected,
            phase="refinement",
            draft_origins=[
                {"scope": "draft batch 0001", "group_ids": [groups[0]["group_id"]]},
                {"scope": "draft batch 0002", "group_ids": [groups[1]["group_id"]]},
            ],
        )

    with patch.object(stage, "run_delivery_planning_agent", side_effect=agent) as run:
        plan = await generate_delivery_plan(
            run_artifacts_root=tmp_path, case_results=cases, max_batch_size=2
        )

    assert plan.metadata.agent_run_count == run.await_count == 3
    assert plan.metadata.batch_size == 2
    assert [item.case_ids for item in plan.deliveries] == list(batches.values())


@pytest.mark.asyncio
async def test_delivery_batch_inputs_preserve_order_and_duplicate_payloads(
    tmp_path: Path,
) -> None:
    """Routing must preserve the agent's input even when batch IDs are reordered."""
    observed: dict[int, list[tuple[str, str]]] = {}

    async def fake_pass(
        *, workbench_state, planning_cases, phase, batch_index=None, **_kwargs
    ):
        if phase == "refinement":
            return
        assert batch_index is not None
        observed[batch_index] = [
            (case.case_id, case.overview) for case in planning_cases
        ]
        workbench_state.create_groups(
            groups=[
                {
                    "kind": "delivery",
                    "item_ids": workbench_state.ordered_item_ids,
                    "reason": "Batch",
                }
            ]
        )

    cases = [
        DeliveryCaseInput(
            case_id=case_id,
            mitigation_overview=overview,
            mitigator_file_changes=[],
            deliverable=True,
            reason=None,
            mitigator_patch_diff=None,
        )
        for case_id, overview in [
            ("c", "C"),
            ("b", "first B"),
            ("a", "A"),
            (" b ", "second B"),
        ]
    ]
    with (
        patch(
            "sec_review_agents.delivery_stages.planning.stage.planning_case_id_batches",
            return_value=[["a", "b", "missing"], ["c"]],
        ),
        patch(
            "sec_review_agents.delivery_stages.planning.stage._invoke_delivery_planner",
            side_effect=fake_pass,
        ),
    ):
        await generate_delivery_plan(
            run_artifacts_root=tmp_path,
            case_results=cases,
            planning_mode="batched",
        )
    assert observed == {
        1: [("b", "first B"), ("a", "A"), (" b ", "second B")],
        2: [("c", "C")],
    }


@pytest.mark.asyncio
@pytest.mark.parametrize("skipped", [False, True])
async def test_delivery_plan_preserves_artifact_shape_and_typed_metadata(
    tmp_path: Path, skipped: bool
) -> None:
    """Metadata must survive persistence and Temporal conversion, including skipped counts."""
    from temporalio.contrib.pydantic import pydantic_data_converter

    from sec_review_agents.delivery_stages.model import DeliveryPlan

    counts = {"input_case_count": 0, "delivery_count": 0}
    if skipped:
        counts["total_case_count"] = 3
    payload: dict[str, object] = {
        "status": "skipped" if skipped else "completed",
        "metadata": {
            "planning_mode": "skipped" if skipped else "batched",
            "agent_run_count": 0 if skipped else 1,
            "batch_size": None if skipped else 30,
        },
        "counts": counts,
        "deliveries": [],
    }
    plan = DeliveryPlan.model_validate(payload)
    restored = (
        await pydantic_data_converter.decode(
            await pydantic_data_converter.encode([plan]), [DeliveryPlan]
        )
    )[0]
    assert restored == plan
    assert restored.metadata.agent_run_count == (0 if skipped else 1)
    persist_delivery_plan(run_artifacts_root=tmp_path, result=restored)
    assert (
        json.loads((tmp_path / "delivery-planning/delivery-plan.json").read_text())
        == payload
    )


@pytest.mark.parametrize("invalid", ["2", True, -1])
def test_delivery_plan_rejects_invalid_agent_run_count(invalid) -> None:
    from pydantic import ValidationError

    from sec_review_agents.delivery_stages.model import DeliveryPlanningMetadata

    with pytest.raises(ValidationError, match="agent_run_count"):
        DeliveryPlanningMetadata.model_validate(
            {
                "planning_mode": "single",
                "agent_run_count": invalid,
                "batch_size": None,
            }
        )

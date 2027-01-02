import json
import subprocess
from pathlib import Path
from unittest.mock import patch

import pytest
from pydantic import ValidationError

from sec_review_agents.agents.delivery_planning.workbench_state import (
    DeliveryWorkbenchState,
)
from sec_review_agents.agents.patch_synthesis.model import PatchSynthesisOutput
from sec_review_agents.delivery_stages import planning
from sec_review_agents.delivery_stages.execution import patch_synthesis
from sec_review_agents.delivery_stages.model import (
    DeliveryEntry,
    DeliveryPlan,
    DeliveryPlanningCounts,
    DeliveryPlanningMetadata,
)
from sec_review_agents.delivery_stages.result import DeliveryResult
from sec_review_agents.workflows.repository import direct
from sec_review_agents.workflows.repository.workflow import (
    prepare_repository_delivery_execution_activity,
)
from sec_review_agents.workflows.repository_case.result import RepositoryCaseResult
from sec_review_agents.workflows.review_request import ReviewWorkflowRequest
from sec_review_agents.workspace.file_changes import FileChange, UpsertFileChange
from sec_review_agents.workspace.snapshots import create_workspace_snapshot_tar
from tests.prepared_input_fixtures import prepared_repository_input


@pytest.fixture
def delivery_request(tmp_path: Path) -> ReviewWorkflowRequest:
    return ReviewWorkflowRequest(
        workflow="repository-review",
        run_id="delivery-execution-test",
        prepared_input=prepared_repository_input(
            artifact_root_path=str(tmp_path),
            cases_artifacts_path=str(tmp_path / "cases"),
            workspace_snapshot_tar_path=str(tmp_path / "baseline.tar"),
        ),
        timeout_seconds=30,
        runtime_context={},
    )


def _upsert(path: str, content: str) -> UpsertFileChange:
    return {
        "path": path,
        "status": "upsert",
        "content": content,
        "content_encoding": "utf-8",
        "mode": "100644",
    }


def _case(
    case_id: str, changes: list[FileChange], patch_diff: str | None = None
) -> RepositoryCaseResult:
    return RepositoryCaseResult.model_validate(
        {
            "case_id": case_id,
            "deliverable": True,
            "review_record": {
                "analysis": {"overview": "private analysis"},
                "mitigation": {"file_changes": changes, "patch_diff": patch_diff},
                "verification": {
                    "coverage": "full",
                    "residual_risks": ["private risk"],
                },
            },
        }
    )


def _plan(*groups: list[str]) -> DeliveryPlan:
    case_ids = [case_id for group in groups for case_id in group]
    workbench = DeliveryWorkbenchState.initial(case_ids)
    for group in groups:
        workbench.create_group(item_ids=group, reason="Planner note")
    return DeliveryPlan(
        status="completed",
        metadata=DeliveryPlanningMetadata(
            planning_mode="single", agent_run_count=1, batch_size=None
        ),
        counts=DeliveryPlanningCounts(
            input_case_count=len(case_ids), delivery_count=len(groups)
        ),
        deliveries=workbench.export_deliveries(),
    )


async def _execute(
    request: ReviewWorkflowRequest,
    cases: list[RepositoryCaseResult],
    plan: DeliveryPlan,
) -> DeliveryResult:
    with patch.object(direct, "plan_repository_delivery_activity", return_value=plan):
        return await direct.run_repository_delivery_direct(request, cases)


def _git(workspace: Path, *args: str) -> None:
    subprocess.run(
        ["git", "-c", "user.name=Test", "-c", "user.email=test@localhost", *args],
        cwd=workspace,
        check=True,
        capture_output=True,
    )


@pytest.fixture
def baseline(tmp_path: Path) -> Path:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "app.txt").write_text("original\n")
    (workspace / "other.txt").write_text("unchanged\n")
    _git(workspace, "init", "-q")
    _git(workspace, "add", ".")
    _git(workspace, "commit", "-qm", "baseline")
    return create_workspace_snapshot_tar(
        workspace_path=workspace, tar_path=tmp_path / "baseline.tar"
    )


def test_temporal_delivery_execution_input_uses_compact_case_views(
    delivery_request: ReviewWorkflowRequest,
) -> None:
    cases = [
        _case("a", [_upsert("a.py", "updated")], "single diff"),
        _case("b", [{"path": "b.py", "status": "deleted"}], "first diff"),
        _case("c", [_upsert("c.py", "merged")], "second diff"),
    ]
    payload = prepare_repository_delivery_execution_activity(
        delivery_request, cases, _plan(["a"], ["c", "b"])
    )

    assert payload.delivery_case_ids == ["a", "b", "c"]
    assert "cases_artifacts_root_path" not in payload.model_dump()
    (single,) = payload.single_delivery_execution_items
    (combined,) = payload.combined_delivery_execution_items
    assert [item.case_id for item in single.case_items] == ["a"]
    assert [item.case_id for item in combined.case_items] == ["c", "b"]
    for item, case in zip(
        single.case_items + combined.case_items,
        [cases[0], cases[2], cases[1]],
        strict=True,
    ):
        mitigation = case.review_record.mitigation
        assert item.model_dump() == {
            "case_id": case.case_id,
            "mitigator_file_changes": mitigation.file_changes,
            "mitigator_patch_diff": mitigation.patch_diff,
        }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "change, diff",
    [
        (_upsert("app.txt", "updated\n"), "modify patch"),
        ({"path": "obsolete.txt", "status": "deleted"}, "delete patch"),
        (
            {
                "path": "app.txt",
                "status": "upsert",
                "content": "updated\n",
                "content_encoding": "utf-8",
            },
            None,
        ),
    ],
    ids=["modify", "delete", "without-diff"],
)
async def test_single_delivery_publishes_the_case_patch_without_checkout_or_synthesis(
    tmp_path: Path,
    delivery_request: ReviewWorkflowRequest,
    change: FileChange,
    diff: str | None,
) -> None:
    with patch.object(patch_synthesis, "run_patch_synthesis_agent") as agent:
        result = await _execute(
            delivery_request, [_case("case-1", [change], diff)], _plan(["case-1"])
        )

    agent.assert_not_called()
    expected = {
        "delivery_id": "case-1",
        "case_ids": ["case-1"],
        "file_changes": [change],
        "patch_diff": diff or "",
    }
    artifact = tmp_path / "delivery-execution/artifacts/case-1.json"
    assert json.loads(artifact.read_text()) == expected
    assert result.model_dump(mode="json") == {
        "status": "completed",
        "deliveries": [expected],
    }


def test_delivery_entry_rejects_unknown_strategy() -> None:
    with pytest.raises(ValidationError, match="strategy"):
        DeliveryEntry.model_validate(
            {
                "delivery_id": "delivery-invalid",
                "strategy": "unknown-strategy",
                "case_ids": ["case-1"],
                "reason": "Invalid strategy",
            }
        )


@pytest.mark.asyncio
async def test_delivery_stage_skips_planning_when_no_cases_are_kept(
    tmp_path: Path, delivery_request: ReviewWorkflowRequest
) -> None:
    blocked = RepositoryCaseResult.model_validate(
        {"case_id": "case-1", "deliverable": False, "review_record": {}}
    )
    with (
        patch.object(planning, "generate_delivery_plan") as planner,
        patch.object(direct, "build_delivery_execution_input") as prepare,
    ):
        result = await direct.run_repository_delivery_direct(
            delivery_request, [blocked]
        )

    planner.assert_not_called()
    prepare.assert_not_called()
    assert json.loads(
        (tmp_path / "delivery-planning/delivery-plan.json").read_text()
    ) == {
        "status": "skipped",
        "deliveries": [],
        "metadata": {
            "planning_mode": "skipped",
            "agent_run_count": 0,
            "batch_size": None,
        },
        "counts": {"input_case_count": 0, "delivery_count": 0, "total_case_count": 1},
    }
    assert result.model_dump(mode="json") == {"status": "skipped", "deliveries": []}
    persisted = tmp_path / "delivery-execution/delivery-result.json"
    assert json.loads(persisted.read_text()) == result.model_dump(mode="json")


@pytest.fixture
def overlapping_cases() -> list[RepositoryCaseResult]:
    return [
        _case(
            case_id,
            [_upsert("app.txt", f"{case_id}\n")],
            f"--- a/app.txt\n+++ b/app.txt\n@@ -1 +1 @@\n-original\n+{case_id}\n",
        )
        for case_id in ("case-one", "case-two")
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "committed",
    [
        {"app.txt": "merged\n"},
        {"new.txt": "expanded scope\n"},
        {"app.txt": "merged\n", "other.txt": "independent change\n"},
    ],
    ids=["overlap", "expanded-scope", "multiple-files"],
)
async def test_combined_delivery_publishes_only_the_committed_repair(
    tmp_path: Path,
    baseline: Path,
    delivery_request: ReviewWorkflowRequest,
    overlapping_cases: list[RepositoryCaseResult],
    committed: dict[str, str],
) -> None:
    """The reference patches and uncommitted workspace edits must not leak into the result."""
    overlapping_cases[1].review_record.mitigation.file_changes.append(
        _upsert("other.txt", "proposed\n")
    )

    def synthesize(
        *, workspace_root_path: Path, trajectory_paths: tuple[Path, ...], **kwargs
    ):
        (trajectory,) = trajectory_paths
        trajectory.parent.mkdir(parents=True, exist_ok=True)
        trajectory.write_text("{}\n")
        for name, content in committed.items():
            (workspace_root_path / name).write_text(content)
        _git(workspace_root_path, "add", "--", *committed)
        _git(workspace_root_path, "commit", "-qm", "combined repair")
        (workspace_root_path / "app.txt").write_text("unstaged edit\n")
        (workspace_root_path / "bundle.js").write_text("generated\n")
        return PatchSynthesisOutput(overview="Committed repair.")

    with patch.object(
        patch_synthesis,
        "run_patch_synthesis_agent",
        autospec=True,
        side_effect=synthesize,
    ) as agent:
        result = await _execute(
            delivery_request, overlapping_cases, _plan(["case-one", "case-two"])
        )

    agent.assert_awaited_once()
    call = agent.await_args
    assert call is not None
    assert call.kwargs["workspace_snapshot_tar_path"] == baseline
    prompt = call.kwargs["user_prompt"]
    assert "`app.txt`: `case-one`, `case-two`" in prompt
    for case in overlapping_cases:
        reference = case.review_record.mitigation.patch_diff
        assert reference and reference in prompt
    assert "private analysis" not in prompt
    assert "private risk" not in prompt

    (delivery,) = result.deliveries
    assert delivery.delivery_id == "combined-edb095e4e7"
    synthesis = tmp_path / "patch-synthesis" / delivery.delivery_id
    assert (synthesis / "trajectory.jsonl").read_text() == "{}\n"
    diff = (synthesis / "workspace.patch").read_text()
    assert diff
    for name, content in committed.items():
        assert f"+++ b/{name}" in diff
        assert f"+{content}" in diff

    execution = tmp_path / "delivery-execution"
    persisted = json.loads((execution / "delivery-execution-input.json").read_text())
    assert "changed_files" not in persisted["deliveries"][0]
    artifact = execution / "artifacts" / f"{delivery.delivery_id}.json"
    expected = {
        "delivery_id": delivery.delivery_id,
        "case_ids": ["case-one", "case-two"],
        "file_changes": [_upsert(path, value) for path, value in committed.items()],
        "patch_diff": diff,
    }
    assert json.loads(artifact.read_text()) == expected
    assert delivery.model_dump(mode="json") == expected


@pytest.mark.asyncio
@pytest.mark.usefixtures("baseline")
async def test_no_delivery_is_published_when_synthesis_makes_no_commit(
    tmp_path: Path,
    delivery_request: ReviewWorkflowRequest,
    overlapping_cases: list[RepositoryCaseResult],
) -> None:
    with patch.object(
        patch_synthesis,
        "run_patch_synthesis_agent",
        return_value=PatchSynthesisOutput(overview="The cases conflict."),
    ) as agent:
        result = await _execute(
            delivery_request, overlapping_cases, _plan(["case-one", "case-two"])
        )

    agent.assert_awaited_once()
    assert result.deliveries == []
    assert not list((tmp_path / "delivery-execution/artifacts").glob("*.json"))


@pytest.mark.asyncio
@pytest.mark.parametrize("fail_first", [False, True])
async def test_combined_deliveries_start_from_the_same_snapshot_and_fail_independently(
    delivery_request: ReviewWorkflowRequest,
    baseline: Path,
    fail_first: bool,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # The second checkout must still use the baseline after the first commit.
    monkeypatch.setenv("REPOSITORY_PATCH_SYNTHESIS_MAX_CONCURRENCY", "1")
    cases = [
        _case(case_id, [_upsert("app.txt", case_id)], f"patch for {case_id}")
        for case_id in ("case-a", "case-b", "case-c", "case-d")
    ]
    starts: list[tuple[Path, str]] = []

    def synthesize(
        *,
        workspace_root_path: Path,
        workspace_snapshot_tar_path: Path,
        user_prompt: str,
        **kwargs,
    ):
        target = workspace_root_path / "app.txt"
        starts.append((workspace_snapshot_tar_path, target.read_text()))
        first = "patch for case-a" in user_prompt
        if first and fail_first:
            raise RuntimeError("first synthesis failed")
        target.write_text("first\n" if first else "second\n")
        _git(workspace_root_path, "commit", "-qam", "repair")
        return PatchSynthesisOutput(overview="Committed repair.")

    with patch.object(
        patch_synthesis, "run_patch_synthesis_agent", side_effect=synthesize
    ):
        result = await _execute(
            delivery_request, cases, _plan(["case-a", "case-b"], ["case-c", "case-d"])
        )

    assert starts == [(baseline, "original\n")] * 2
    expected = [(["case-c", "case-d"], [_upsert("app.txt", "second\n")])]
    if not fail_first:
        expected.insert(0, (["case-a", "case-b"], [_upsert("app.txt", "first\n")]))
    assert [
        (item.case_ids, item.file_changes) for item in result.deliveries
    ] == expected

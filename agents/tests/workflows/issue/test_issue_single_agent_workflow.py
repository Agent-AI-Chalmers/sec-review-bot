import json
import subprocess
from functools import partial
from pathlib import Path

import pytest

from sec_review_agents.agents.single_agent import issue
from sec_review_agents.agents.single_agent.model import SingleAgentFixOutput
from sec_review_agents.observability.trace_context import current_trace_context
from sec_review_agents.review_stages.single_agent import stage
from sec_review_agents.workflows.issue.single_agent import run_issue_single_agent_direct
from sec_review_agents.workflows.review_intent import ReviewIntent
from sec_review_agents.workflows.review_request import ReviewWorkflowRequest
from sec_review_agents.workspace.snapshots import (
    WORKSPACE_SNAPSHOT_TAR_NAME,
    create_workspace_snapshot_tar,
)
from tests.prepared_input_fixtures import prepared_issue_input


def _git(root: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=root, check=True, text=True, capture_output=True
    ).stdout.strip()


@pytest.mark.asyncio
@pytest.mark.parametrize("verdict", ["confirmed-vulnerability", "confirmed-defect"])
async def test_single_agent_direct_persists_the_verdict_and_committed_patch(
    tmp_path: Path, monkeypatch, verdict
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _git(workspace, "init")
    _git(workspace, "config", "user.name", "Reviewer")
    _git(workspace, "config", "user.email", "test@example.com")
    (workspace / "app.py").write_text("original\n")
    _git(workspace, "add", ".")
    _git(workspace, "commit", "-m", "baseline")
    baseline = _git(workspace, "rev-parse", "HEAD")
    snapshot = create_workspace_snapshot_tar(
        workspace_path=workspace, tar_path=tmp_path / WORKSPACE_SNAPSHOT_TAR_NAME
    )
    subject = {"title": "Checkout", "body": "Update the cart."}
    request = ReviewWorkflowRequest(
        workflow="issue-review",
        run_id="run-single",
        prepared_input=prepared_issue_input(
            issue=subject,
            artifact_root_path=str(tmp_path),
            workspace_snapshot_tar_path=str(snapshot),
            review_intent=ReviewIntent(objective="repair", test_changes="deny"),
        ),
        timeout_seconds=60,
        runtime_context={"workspace_path": "/repo"},
    )
    artifacts = tmp_path / "single-agent"

    async def model_response(**args) -> SingleAgentFixOutput:
        assert current_trace_context()["run_id"] == request.run_id
        assert args["agent_name"] == "issue-single-agent"
        assert args["trajectory_paths"] == (artifacts / "trajectory.jsonl",)
        assert args["workspace_root"] == "/repo"
        assert args["workspace_snapshot_tar_path"] == snapshot
        assert args["baseline_commit"] == baseline
        assert args["user_prompt"] == issue.build_issue_single_agent_user_prompt(
            issue=subject
        )
        assert args["system_prompt"] == issue.build_issue_single_agent_system_prompt(
            review_objective="repair", test_changes="deny", workspace_root="/repo"
        )
        assert args[
            "filesystem_system_prompt"
        ] == issue.build_issue_single_agent_filesystem_system_prompt(
            workspace_root="/repo"
        )
        assert args[
            "todo_system_prompt"
        ] == issue.build_issue_single_agent_todo_system_prompt(workspace_root="/repo")
        assert args[
            "todo_tool_description"
        ] == issue.build_issue_single_agent_todo_tool_description(
            workspace_root="/repo"
        )
        root = args["workspace_root_path"]
        assert root != workspace
        assert _git(root, "rev-parse", "HEAD") == baseline
        (root / "app.py").unlink()
        _git(root, "commit", "-am", "remove obsolete file")
        assert args["backend"].write("/repo/app.py", "uncommitted").error is None
        assert (root / "app.py").read_text() == "uncommitted"
        return SingleAgentFixOutput(
            overview="Removed obsolete file.",
            verdict=verdict,
            validation_level="static",
            regression="not-run",
            target_claim="Obsolete cart path removed.",
            self_check_notes=["Checked callers."],
            residual_risks=["Manual check pending."],
        )

    monkeypatch.setenv("AGENT_MEMORY_CONSUMPTION_ENABLED", "0")
    monkeypatch.setattr(
        stage,
        "create_backend_with_path_views",
        partial(stage.create_backend_with_path_views, backend_kind="local"),
    )
    monkeypatch.setattr(stage, "run_single_agent", model_response)
    result = await run_issue_single_agent_direct(request)
    assert json.loads((artifacts / "single-agent-result.json").read_text()) == result
    assert set(result) == {"kind", "review_record"}
    assert result["kind"] == "issue-single-agent-strategy-result"
    record = result["review_record"]
    assert record["analysis"]["verdict"] == verdict
    assert record["mitigation"]["file_changes"] == [
        {"path": "app.py", "status": "deleted"}
    ]
    diff = (artifacts / "workspace.patch").read_text()
    assert "-original" in diff and "uncommitted" not in diff
    assert record["mitigation"]["patch_diff"] == diff
    assert (workspace / "app.py").read_text() == "original\n"
    assert record["verification"]["validation_level"] == "static"
    assert record["verification"]["target_claim"] == "Obsolete cart path removed."
    assert record["verification"]["evidence"] == ["Checked callers."]
    assert record["verification"]["residual_risks"] == ["Manual check pending."]


@pytest.mark.asyncio
async def test_single_agent_activity_result_restores_model_before_public_projection() -> (
    None
):
    """The registered activity return type must restore the full fix outcome."""
    from temporalio import activity
    from temporalio.contrib.pydantic import pydantic_data_converter

    from sec_review_agents.review_stages.single_agent.result import (
        SingleAgentFixOutcome,
    )
    from sec_review_agents.workflows.issue.single_agent import (
        build_issue_single_agent_review_record,
        run_issue_single_agent_activity,
    )

    outcome = SingleAgentFixOutcome(
        overview="Removed unsafe entrypoint",
        verdict="confirmed-defect",
        validation_level="static",
        regression="not-run",
        target_claim="Unsafe entrypoint",
        file_changes=[{"path": "unsafe.py", "status": "deleted"}],
        patch_diff="reference patch",
        self_check_notes=["Checked callers"],
    )
    definition = activity._Definition.must_from_callable(
        run_issue_single_agent_activity
    )
    assert definition.ret_type is SingleAgentFixOutcome
    restored = (
        await pydantic_data_converter.decode(
            await pydantic_data_converter.encode([outcome]), [definition.ret_type]
        )
    )[0]
    assert isinstance(restored, SingleAgentFixOutcome)
    assert restored == outcome
    public = build_issue_single_agent_review_record(single_agent_result=restored)
    assert public["mitigation"]["file_changes"] == outcome.file_changes
    assert public["verification"]["evidence"] == ["Checked callers"]
    assert public["verification"]["coverage"] is None
    assert public["verification"]["next_step"] == "manual-review"

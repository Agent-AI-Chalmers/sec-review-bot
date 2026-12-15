import json
from pathlib import Path
from unittest.mock import patch

import pytest

from sec_review_agents.agents.single_agent.model import SingleAgentFixOutput
from sec_review_agents.filesystem.backend_factory import BackendConfig
from sec_review_agents.observability.trace_context import current_trace_context
from sec_review_agents.workflows.issue.single_agent import run_issue_single_agent_direct
from sec_review_agents.workflows.review_request import ReviewWorkflowRequest
from sec_review_agents.workspace.patches import PatchArtifact
from sec_review_agents.workspace.snapshots import (
    WORKSPACE_SNAPSHOT_TAR_NAME,
    create_workspace_snapshot_tar,
)
from tests.prepared_input_fixtures import prepared_issue_input


@pytest.mark.asyncio
@pytest.mark.parametrize("verdict", ["confirmed-vulnerability", "confirmed-defect"])
async def test_single_agent_direct_persists_the_verdict_and_committed_patch(
    tmp_path: Path,
    verdict: str,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    snapshot = create_workspace_snapshot_tar(
        workspace_path=workspace,
        tar_path=tmp_path / WORKSPACE_SNAPSHOT_TAR_NAME,
    )
    request = ReviewWorkflowRequest(
        workflow="issue-review",
        run_id="run-single",
        prepared_input=prepared_issue_input(
            issue={"title": "demo", "body": "body"},
            artifact_root_path=str(tmp_path),
            workspace_snapshot_tar_path=str(snapshot),
        ),
        timeout_seconds=60,
        runtime_context={},
    )
    structured_payload = {
        "overview": "Applied a fix after validating the issue.",
        "verdict": verdict,
        "validation_level": "static",
        "regression": "not-run",
        "target_claim": "The issue allowed attacker-controlled path traversal.",
        "residual_risks": [],
        "self_check_notes": [
            "Reviewed sibling file access path and verified the guard is shared."
        ],
    }

    async def model_response(**_kwargs: object) -> SingleAgentFixOutput:
        assert current_trace_context()["run_id"] == request.run_id
        return SingleAgentFixOutput.model_validate(structured_payload)

    with (
        patch(
            "sec_review_agents.review_stages.single_agent.stage.resolve_workspace_commit",
            return_value="baseline",
        ),
        patch(
            "sec_review_agents.agents.single_agent.issue.build_issue_single_agent_backend_config",
            return_value=BackendConfig(
                container_name_prefix="test",
                path_views=[],
                image=None,
                backend_kind="local",
            ),
        ),
        patch(
            "sec_review_agents.review_stages.single_agent.stage.run_single_agent",
            side_effect=model_response,
        ),
        patch(
            "sec_review_agents.review_stages.single_agent.stage.build_committed_patch",
            return_value=PatchArtifact.model_validate(
                {
                    "patch_diff": "diff --git a/app.py b/app.py\n",
                    "file_changes": [{"path": "app.py", "status": "deleted"}],
                }
            ),
        ),
    ):
        result = await run_issue_single_agent_direct(request)

    artifact = tmp_path / "single-agent" / "single-agent-result.json"
    assert json.loads(artifact.read_text(encoding="utf-8")) == result
    assert set(result) == {"kind", "review_record"}
    assert result["kind"] == "issue-single-agent-strategy-result"
    review_record = result["review_record"]
    assert set(review_record) == {"analysis", "mitigation", "verification", "cvss"}
    assert review_record["analysis"]["verdict"] == verdict
    assert review_record["mitigation"]["file_changes"] == [
        {"path": "app.py", "status": "deleted"}
    ]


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

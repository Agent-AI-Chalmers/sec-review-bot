from pathlib import Path
from unittest.mock import patch

import pytest

from sec_review_agents.review_stages.mitigation.result import MitigationStageResult
from sec_review_agents.workflows.issue.two_stage import run_issue_two_stage_direct
from sec_review_agents.workflows.review_intent import (
    ReviewIntent,
    ReviewObjective,
    TestChangesPolicy,
)
from sec_review_agents.workflows.review_request import ReviewWorkflowRequest
from tests.analysis_fixtures import analysis_fixture
from tests.prepared_input_fixtures import prepared_issue_input


def _request(
    root: Path,
    *,
    objective: ReviewObjective = "audit",
    test_changes: TestChangesPolicy = "allow",
    setup_declaration: str | None = None,
) -> ReviewWorkflowRequest:
    return ReviewWorkflowRequest(
        workflow="issue-review",
        run_id="run-two-stage",
        prepared_input=prepared_issue_input(
            artifact_root_path=str(root),
            workspace_snapshot_tar_path=str(root / "workspace.snapshot.tar"),
            analyzer_artifacts_path=str(root / "analyzer"),
            mitigator_artifacts_path=str(root / "mitigator"),
            review_intent=ReviewIntent(objective=objective, test_changes=test_changes),
            setup_declaration=setup_declaration,
        ),
        runtime_context={},
        timeout_seconds=60,
    )


@pytest.mark.asyncio
async def test_two_stage_workflow_runs_internal_self_check_mitigation_without_verifier(
    tmp_path: Path,
) -> None:
    mitigation_result = MitigationStageResult(
        overview="applied", file_changes=[{"path": "demo.py", "status": "deleted"}]
    )

    with (
        patch(
            "sec_review_agents.workflows.issue.analysis.analyze_issue",
            return_value=analysis_fixture(),
        ) as analyze_mock,
        patch(
            "sec_review_agents.workflows.issue.mitigation_self_check.mitigate_issue_with_self_check",
            return_value=mitigation_result,
        ) as mitigate_mock,
    ):
        result = await run_issue_two_stage_direct(
            _request(tmp_path, test_changes="deny")
        )

    assert analyze_mock.call_args.kwargs["published_trajectory_path"] == (
        tmp_path / "trajectories" / "0001-analyzer-initial.jsonl"
    )
    mitigate_mock.assert_awaited_once()
    assert mitigate_mock.call_args.kwargs["test_changes"] == "deny"
    assert mitigate_mock.call_args.kwargs["published_trajectory_path"] == (
        tmp_path / "trajectories" / "0002-mitigator-initial.jsonl"
    )
    assert set(result) == {"kind", "review_record"}
    assert result["kind"] == "issue-two-stage-strategy-result"
    review_record = result["review_record"]
    assert set(review_record) == {"analysis", "mitigation", "verification", "cvss"}
    assert review_record["mitigation"]["file_changes"] == [
        {"path": "demo.py", "status": "deleted"}
    ]
    assert review_record["analysis"]["verdict"] == "confirmed-vulnerability"
    assert review_record["verification"]["coverage"] is None


@pytest.mark.asyncio
async def test_two_stage_workflow_raises_self_check_errors(tmp_path: Path) -> None:
    with (
        patch(
            "sec_review_agents.workflows.issue.analysis.analyze_issue",
            return_value=analysis_fixture(),
        ),
        patch(
            "sec_review_agents.workflows.issue.mitigation_self_check.mitigate_issue_with_self_check",
            side_effect=RuntimeError("real mitigator error"),
        ),
        pytest.raises(RuntimeError, match="real mitigator error"),
    ):
        await run_issue_two_stage_direct(_request(tmp_path))


@pytest.mark.asyncio
async def test_two_stage_threads_setup_declaration_to_both_stages(
    tmp_path: Path,
) -> None:
    """The ablation path must run the declaration for the analyzer *and* the
    mitigator, like the default and single-agent strategies do. The mitigator
    previously ignored it."""
    mitigation_result = MitigationStageResult(overview="applied")

    with (
        patch(
            "sec_review_agents.workflows.issue.analysis.analyze_issue",
            return_value=analysis_fixture(),
        ) as analyze_mock,
        patch(
            "sec_review_agents.workflows.issue.mitigation_self_check.mitigate_issue_with_self_check",
            return_value=mitigation_result,
        ) as mitigate_mock,
    ):
        await run_issue_two_stage_direct(
            _request(tmp_path, setup_declaration="setup:\n  - run: echo hi\n")
        )

    assert analyze_mock.call_args.kwargs["setup_declaration_content"] == (
        "setup:\n  - run: echo hi\n"
    )
    assert mitigate_mock.call_args.kwargs["setup_declaration_content"] == (
        "setup:\n  - run: echo hi\n"
    )


@pytest.mark.asyncio
async def test_two_stage_repair_objective_runs_mitigation_without_confirmed_narrative(
    tmp_path: Path,
) -> None:
    """The self-checking mitigator may abstain, but must receive the analysis."""
    analysis_result = analysis_fixture(verdict="no-actionable-finding", narratives=[])

    with (
        patch(
            "sec_review_agents.workflows.issue.analysis.analyze_issue",
            return_value=analysis_result,
        ) as analyze_mock,
        patch(
            "sec_review_agents.workflows.issue.mitigation_self_check.mitigate_issue_with_self_check",
            return_value=MitigationStageResult(overview="No justified repair."),
        ) as mitigate_mock,
    ):
        result = await run_issue_two_stage_direct(
            _request(tmp_path, objective="repair")
        )

    assert analyze_mock.call_args.kwargs["review_objective"] == "repair"
    mitigate_mock.assert_awaited_once()
    assert mitigate_mock.call_args.kwargs["analysis_result"] is analysis_result
    assert result["review_record"]["mitigation"]["file_changes"] == []

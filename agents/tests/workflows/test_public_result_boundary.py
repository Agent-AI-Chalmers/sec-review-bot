from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from sec_review_agents.contract_versions import EXECUTION_API_VERSION
from sec_review_agents.review_stages.cvss.result import build_cvss_v4_stage_result
from sec_review_agents.review_stages.mitigation.result import MitigationStageResult
from sec_review_agents.review_stages.record import ReviewRecord
from sec_review_agents.review_stages.single_agent.result import SingleAgentFixOutcome
from sec_review_agents.review_stages.verification.result import (
    build_verification_stage_result,
)
from sec_review_agents.workflows.issue.single_agent import (
    build_issue_single_agent_review_record,
)
from sec_review_agents.workflows.issue.two_stage import (
    build_issue_two_stage_review_record,
)
from sec_review_agents.workflows.issue.workflow import (
    build_issue_review_result_activity,
)
from sec_review_agents.workflows.pull_request.workflow import (
    build_pull_request_review_result_activity,
)
from sec_review_agents.workflows.repository import result as repository_result
from sec_review_agents.workflows.repository_case.input import (
    RepositoryCaseExecutionInput,
)
from sec_review_agents.workflows.repository_case.workflow import (
    RepositoryCaseReviewRequest,
    build_repository_case_result_activity,
    prepare_repository_case_activity,
)
from tests.analysis_fixtures import analysis_fixture
from tests.contract_fixtures import contract_fixture


@pytest.fixture
def stages():
    analysis = analysis_fixture(overview="Review checkout totals.")
    patch = MitigationStageResult(
        overview="Use the catalog price.",
        file_changes=[
            {
                "path": "app.py",
                "status": "upsert",
                "content": "print('fixed')\n",
                "content_encoding": "utf-8",
            },
            {
                "path": "image.bin",
                "status": "upsert",
                "content": "AAE=",
                "content_encoding": "base64",
            },
            {"path": "deleted.txt", "status": "deleted"},
        ],
        patch_diff="diff --git a/app.py b/app.py\n",
    )
    verifier = build_verification_stage_result(
        overview="Verified totals.",
        target_claim="The cart uses the catalog price.",
        coverage="full",
        validation_level="static",
        regression="not-run",
        next_step="none",
        findings=["The total agrees."],
        evidence=["Read app.py."],
        residual_risks=["Manual check pending."],
    )
    return analysis, patch, verifier


@pytest.mark.parametrize(
    "builder",
    [build_issue_review_result_activity, build_pull_request_review_result_activity],
)
def test_issue_and_pr_publish_only_the_three_completed_stages(builder, stages):
    analysis, patch, verifier = stages
    result = builder(analysis, patch, verifier)
    assert set(result) == {"api_version", "review_record"}
    assert result["api_version"] == EXECUTION_API_VERSION
    assert result["review_record"] == {
        "analysis": analysis.model_dump(mode="json", by_alias=True),
        "mitigation": patch.model_dump(mode="json"),
        "verification": verifier.model_dump(mode="json"),
        "cvss": None,
    }


def test_two_stage_issue_preserves_the_patch_without_inventing_verification(stages):
    analysis, patch, _ = stages
    record = build_issue_two_stage_review_record(
        analysis_result=analysis, mitigation_result=patch
    )

    assert record["analysis"] == analysis.model_dump(mode="json", by_alias=True)
    assert record["mitigation"] == patch.model_dump(mode="json")
    assert record["verification"] == ReviewRecord().verification.model_dump(mode="json")
    assert record["cvss"] is None


@pytest.mark.parametrize("changed", [True, False], ids=["repair", "no-finding"])
def test_single_agent_self_check_never_counts_as_independent_verification(changed):
    outcome = SingleAgentFixOutcome(
        overview="Adjusted price." if changed else "No change needed.",
        verdict="confirmed-defect" if changed else "no-actionable-finding",
        target_claim="The cart uses the catalog price.",
        file_changes=[{"path": "old.py", "status": "deleted"}] if changed else [],
        patch_diff="diff --git a/old.py b/old.py\n" if changed else "",
        validation_level="static",
        regression="not-run",
        self_check_notes=["Reviewed checkout."],
        residual_risks=["Manual review recommended."],
    )
    record = build_issue_single_agent_review_record(single_agent_result=outcome)

    assert record == {
        "analysis": {
            "overview": outcome.overview,
            "verdict": outcome.verdict,
            "narratives": [],
        },
        "mitigation": {
            "overview": outcome.overview,
            "file_changes": outcome.file_changes,
            "patch_diff": outcome.patch_diff,
        },
        "verification": {
            "overview": outcome.overview,
            "target_claim": outcome.target_claim,
            "coverage": None,
            "validation_level": "static",
            "regression": "not-run",
            "next_step": "manual-review",
            "findings": [],
            "evidence": outcome.self_check_notes,
            "residual_risks": outcome.residual_risks,
        },
        "cvss": None,
    }


def test_repository_case_keeps_the_delivery_decision_outside_the_scored_record(
    tmp_path, stages
):
    analysis, patch, verifier = stages
    request = RepositoryCaseReviewRequest(
        run_id="run-1",
        timeout_seconds=60,
        runtime_context={},
        cases_artifacts_path=str(tmp_path / "cases"),
        published_trajectories_path=str(tmp_path / "traces"),
        case_execution_input=RepositoryCaseExecutionInput(
            case_id="checkout",
            review_input="Check the cart.",
            scan_mode="full",
            test_changes="allow",
            workspace_snapshot_tar_path="snapshot.tar",
        ),
    )
    score = build_cvss_v4_stage_result(
        outcome="scored",
        version="4.0",
        overview="Scored the finding.",
        base_score=8.1,
        severity="high",
        vector="CVSS:4.0/...",
    )
    result = build_repository_case_result_activity(
        prepare_repository_case_activity(request), analysis, score, patch, verifier
    )
    assert result.case_id == "checkout"
    assert result.deliverable is True
    assert result.reason
    assert result.review_record.model_dump(mode="json", by_alias=True) == {
        "analysis": analysis.model_dump(mode="json", by_alias=True),
        "mitigation": patch.model_dump(mode="json"),
        "verification": verifier.model_dump(mode="json"),
        "cvss": {
            "outcome": "scored",
            "base_score": 8.1,
            "severity": "high",
            "vector": "CVSS:4.0/...",
            "overview": score.overview,
            "not_scored_reason": None,
        },
    }


@pytest.mark.parametrize(
    ("builder", "workflow_name"),
    [
        (build_issue_review_result_activity, "issue-review"),
        (build_pull_request_review_result_activity, "pull-request-review"),
    ],
)
def test_review_result_producer_rejects_contract_drift(
    monkeypatch, builder, workflow_name
) -> None:
    """Even if an internal serializer returns extra data, it must never reach the published result."""
    record = contract_fixture(f"{workflow_name}-result.json")["review_record"]
    record["unexpected"] = True
    monkeypatch.setattr(
        "sec_review_agents.review_stages.record.build_review_record",
        Mock(return_value=SimpleNamespace(model_dump=lambda **_kwargs: record)),
    )
    with pytest.raises(ValueError, match="does not match API"):
        builder(None, None, None)


def test_repository_result_producer_rejects_contract_drift(monkeypatch) -> None:
    """A permissive internal projection must not publish an invalid public result."""
    monkeypatch.setattr(
        repository_result,
        "build_scan_summary",
        lambda **_kwargs: repository_result.ScanSummary(scanned_file_count=-1),
    )
    with pytest.raises(ValueError, match="scanned_file_count"):
        repository_result.build_repository_workflow_result(
            scan_result=None, delivery_result=None, case_results=[]
        )

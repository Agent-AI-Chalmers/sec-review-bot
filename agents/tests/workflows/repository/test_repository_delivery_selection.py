import pytest

from sec_review_agents.delivery_stages.model import DeliveryCaseInput
from sec_review_agents.review_stages.mitigation.result import MitigationStageResult
from sec_review_agents.review_stages.verification.result import VerificationStageResult
from sec_review_agents.workflows.repository.result import (
    build_repository_workflow_result,
)
from sec_review_agents.workflows.repository.workflow import select_delivery_cases
from sec_review_agents.workflows.repository_case.result import RepositoryCaseResult
from sec_review_agents.workflows.repository_case.stage import derive_case_deliverability
from tests.repository_scan_fixtures import scan_result_fixture


@pytest.mark.parametrize(
    "has_patch, coverage, regression, next_step, approved",
    [
        (True, "full", "passed", "none", True),
        (True, "full", "not-applicable", "none", True),
        (True, "full", "not-run", "none", True),
        (True, "full", "failed", "none", False),
        (True, "full", "unresolved", "none", False),
        (True, "full", None, "none", False),
        (True, "partial", "passed", "none", False),
        (True, None, "passed", "none", False),
        (True, "full", "passed", "manual-review", False),
        (True, "full", "not-run", "retry-ai", False),
        (True, "full", "not-run", "manual-review", False),
        (False, "full", "not-applicable", "none", False),
    ],
)
def test_delivery_requires_a_patch_full_coverage_cleared_regression_and_no_follow_up(
    has_patch, coverage, regression, next_step, approved
) -> None:
    """Keep an explicit not-run neutral while missing regression evidence blocks delivery."""
    mitigation = MitigationStageResult(
        overview="Test mitigation",
        file_changes=[{"path": "src/server.js", "status": "deleted"}]
        if has_patch
        else [],
    )
    verification = VerificationStageResult(
        overview="Test verification",
        target_claim=None,
        coverage=coverage,
        validation_level=None,
        regression=regression,
        next_step=next_step,
    )
    result = derive_case_deliverability(mitigation, verification)
    assert set(result) == {"deliverable", "reason"}
    assert result["deliverable"] is approved
    assert result["reason"]


def test_workflow_report_keeps_unresolved_cases_and_each_scoring_outcome() -> None:
    cases = [
        RepositoryCaseResult.model_validate(
            {
                "case_id": "approved",
                "deliverable": True,
                "review_record": {
                    "cvss": {
                        "outcome": "scored",
                        "base_score": 9.8,
                        "severity": "critical",
                    }
                },
            }
        ),
        RepositoryCaseResult.model_validate(
            {
                "case_id": "unresolved",
                "deliverable": False,
                "reason": "Requires follow-up",
                "review_record": {
                    "analysis": {"verdict": "confirmed-vulnerability"},
                    "verification": {"coverage": "partial"},
                    "cvss": {
                        "outcome": "scored",
                        "base_score": 7.4,
                        "severity": "high",
                    },
                },
            }
        ),
        RepositoryCaseResult.model_validate(
            {
                "case_id": "no-score",
                "deliverable": False,
                "review_record": {
                    "cvss": {
                        "outcome": "not-scored",
                        "not_scored_reason": "No independent impact",
                    }
                },
            }
        ),
        RepositoryCaseResult.model_validate(
            {
                "case_id": "no-stage",
                "deliverable": False,
                "review_record": {"cvss": None},
            }
        ),
    ]
    expected = [case.model_dump(mode="json") for case in cases]
    report = build_repository_workflow_result(
        scan_result=scan_result_fixture(), delivery_result=None, case_results=cases
    )
    assert report["case_count"] == len(expected)
    assert report["case_results"] == expected


def test_delivery_projection_requires_only_selected_case_and_mitigation() -> None:
    """Delivery must not reach into analysis or verification after case selection."""
    [projected] = select_delivery_cases(
        [
            RepositoryCaseResult.model_validate(
                {
                    "case_id": "case-1",
                    "deliverable": True,
                    "reason": "ready",
                    "review_record": {
                        "mitigation": {
                            "overview": "Remove unsafe entrypoint",
                            "file_changes": [
                                {"path": "unsafe.py", "status": "deleted"}
                            ],
                            "patch_diff": "reference patch",
                        }
                    },
                }
            )
        ]
    )
    assert projected == DeliveryCaseInput(
        case_id="case-1",
        deliverable=True,
        reason="ready",
        mitigation_overview="Remove unsafe entrypoint",
        mitigator_file_changes=[{"path": "unsafe.py", "status": "deleted"}],
        mitigator_patch_diff="reference patch",
    )


@pytest.mark.parametrize(
    ("deliverable_values", "expected_ids"),
    [
        ([], []),
        ([False, False], []),
        ([True, False, True], ["case-0", "case-2"]),
    ],
)
def test_delivery_selection_preserves_order_without_removing_reported_cases(
    deliverable_values: list[bool], expected_ids: list[str]
) -> None:
    """Selecting approved cases must leave the full report inventory intact."""
    cases = [
        RepositoryCaseResult.model_validate(
            {
                "case_id": f"case-{index}",
                "deliverable": deliverable,
                "review_record": {
                    "mitigation": {
                        "overview": f"repair-{index}",
                        "file_changes": [
                            {"path": f"case-{index}.py", "status": "deleted"}
                        ],
                    }
                },
            }
        )
        for index, deliverable in enumerate(deliverable_values)
    ]
    before = [case.model_dump() for case in cases]
    selected = select_delivery_cases(cases)
    assert [case.case_id for case in selected] == expected_ids
    assert [case.model_dump() for case in cases] == before
    for case in selected:
        assert case.mitigator_file_changes == [
            {"path": f"{case.case_id}.py", "status": "deleted"}
        ]

import json
from typing import Any

import pytest
from pydantic import ValidationError

from sec_review_agents.delivery_stages.result import DeliveryResult
from sec_review_agents.review_stages.analysis.result import AnalysisStageResult
from sec_review_agents.review_stages.cvss.result import CvssStageResult
from sec_review_agents.review_stages.mitigation.result import MitigationStageResult
from sec_review_agents.review_stages.record import build_review_record
from sec_review_agents.review_stages.verification.result import VerificationStageResult
from sec_review_agents.workflows.pull_request.workflow import (
    build_pull_request_review_result_activity,
)
from sec_review_agents.workflows.repository.result import (
    build_repository_workflow_result,
)
from sec_review_agents.workflows.repository_case.result import RepositoryCaseResult
from tests.contract_fixtures import contract_fixture, contract_validator
from tests.repository_scan_fixtures import scan_result_fixture


def test_pull_request_publishes_the_shared_record_without_a_mitigation() -> None:
    expected = contract_fixture("pull-request-review-result.json")
    record = expected["review_record"]
    result = build_pull_request_review_result_activity(
        analysis_result=AnalysisStageResult.model_validate(record["analysis"]),
        mitigation_result=None,
        verifier_result=VerificationStageResult.model_validate(record["verification"]),
    )
    assert result == expected


def test_scored_record_matches_the_shared_contract_without_internal_fields() -> None:
    issue = contract_fixture("issue-review-result.json")
    assert issue["api_version"] == "v1"
    expected = issue["review_record"]
    record = build_review_record(
        analysis_result=AnalysisStageResult.model_validate(expected["analysis"]),
        mitigation_result=MitigationStageResult.model_validate(expected["mitigation"]),
        verifier_result=VerificationStageResult.model_validate(
            expected["verification"]
        ),
        cvss_result=CvssStageResult.model_validate(
            {
                **expected["cvss"],
                "version": "4.0",
                "metrics": {
                    "AV": {"value": "N", "rationale": "Internal scoring notes."}
                },
            }
        ),
    ).model_dump(mode="json", by_alias=True)
    contract_validator("review-record.schema.json").validate(record)
    assert record == expected


@pytest.mark.parametrize(
    ("fixture", "deliverable"),
    [
        ("repository-review-result.json", [True]),
        ("repository-review-result-blocked.json", [False]),
        ("repository-review-result-mixed-cases.json", [True, False]),
    ],
)
def test_repository_builder_reproduces_the_public_result(
    fixture: str, deliverable: list[bool]
) -> None:
    """Mixed results include cases produced outside triage in the final case count."""
    expected = contract_fixture(fixture)
    counts = expected["scan_summary"].copy()
    triaged = counts.pop("triaged_case_count")
    result = build_repository_workflow_result(
        scan_result=scan_result_fixture(case_count=triaged, **counts),
        delivery_result=DeliveryResult.model_validate(
            {"status": "completed", "deliveries": expected["deliveries"]}
        )
        if expected["deliveries"]
        else None,
        case_results=[
            RepositoryCaseResult.model_validate(case)
            for case in expected["case_results"]
        ],
    )
    assert [case["deliverable"] for case in result["case_results"]] == deliverable
    if not any(deliverable):
        assert result["deliveries"] == []
    assert type(result) is dict
    assert json.loads(json.dumps(result)) == expected
    contract_validator("repository-review-result.schema.json").validate(result)


def test_partial_case_projects_only_contract_fields_and_empty_stage_defaults() -> None:
    case = RepositoryCaseResult.model_validate(
        {
            "case_id": "  case-1  ",
            "deliverable": True,
            "case_summary": {"internal": True},
            "delivery_assignment": {"delivery_id": "delivery-1"},
            "unexpected_internal_state": True,
            "review_record": {
                "strategy": {"name": "default"},
                "raw": {"internal": True},
                "analysis": {"verdict": "confirmed-defect", "unexpected": "dropped"},
                "mitigation": {"patch_artifact_path": "private.diff"},
            },
        }
    )
    delivery = {
        "delivery_id": "partial",
        "case_ids": ["case-1"],
        "patch_diff": "",
        "file_changes": [],
    }
    result = build_repository_workflow_result(
        scan_result=scan_result_fixture(case_count=1),
        delivery_result=DeliveryResult.model_validate(
            {"status": "completed", "deliveries": [delivery]}
        ),
        case_results=[case],
    )
    assert result["deliveries"] == [delivery]
    assert result["case_results"] == [
        {
            "case_id": "case-1",
            "deliverable": True,
            "reason": None,
            "review_record": {
                "analysis": {
                    "verdict": "confirmed-defect",
                    "overview": None,
                    "narratives": [],
                },
                "mitigation": {
                    "overview": None,
                    "file_changes": [],
                    "patch_diff": None,
                },
                "verification": {
                    "overview": None,
                    "target_claim": None,
                    "validation_level": None,
                    "coverage": None,
                    "regression": None,
                    "next_step": None,
                    "findings": [],
                    "evidence": [],
                    "residual_risks": [],
                },
                "cvss": None,
            },
        }
    ]


def test_without_a_scan_the_published_summary_is_empty() -> None:
    result = build_repository_workflow_result(
        scan_result=None, delivery_result=None, case_results=[]
    )
    assert result["case_count"] == 0
    assert result["case_results"] == []
    assert result["deletion_review_skipped"] is False
    assert result["deliveries"] == []
    assert all(count == 0 for count in result["scan_summary"].values())


@pytest.mark.parametrize(
    ("reason", "expected"),
    [("  needs manual review  ", "needs manual review"), ("  ", None), (None, None)],
)
def test_blocked_case_preserves_an_explicit_unrun_record(
    reason: str | None, expected: str | None
) -> None:
    case = RepositoryCaseResult.model_validate(
        {
            "case_id": "blocked",
            "deliverable": False,
            "reason": reason,
            "review_record": {},
        }
    )
    result = build_repository_workflow_result(
        scan_result=scan_result_fixture(), delivery_result=None, case_results=[case]
    )
    [blocked] = result["case_results"]
    assert blocked["deliverable"] is False
    assert blocked["reason"] == expected
    record = blocked["review_record"]
    assert record["analysis"]["verdict"] is None
    assert record["mitigation"]["file_changes"] == []
    assert record["verification"]["coverage"] is None
    assert record["cvss"] is None


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("case_id", "  "),
        ("case_id", None),
        ("case_id", 12),
        ("deliverable", " "),
        ("deliverable", "false"),
        ("deliverable", 0),
        ("deliverable", None),
        ("review_record", None),
    ],
)
def test_case_rejects_invalid_values_without_coercion(field: str, value: Any) -> None:
    payload = {"case_id": "case-1", "deliverable": False, "review_record": {}}
    with pytest.raises(ValidationError) as failure:
        RepositoryCaseResult.model_validate({**payload, field: value})
    assert failure.value.errors()[0]["loc"] == (field,)


@pytest.mark.parametrize("field", ["case_id", "deliverable", "review_record"])
def test_missing_case_fields_are_never_synthesized(field: str) -> None:
    """A missing record would hide a failed case as a successful unrun review."""
    payload = {"case_id": "case-1", "deliverable": False, "review_record": {}}
    del payload[field]
    with pytest.raises(ValidationError) as failure:
        RepositoryCaseResult.model_validate(payload)
    assert failure.value.errors()[0]["loc"] == (field,)

import pytest

from sec_review_agents.scan_stages.triage.result import TriageCase
from sec_review_agents.workflows.repository.case_execution_input import (
    build_review_input,
)
from tests.project_paths import PACKAGE_ROOT


def test_repository_review_input_renders_case_overview_evidence_and_anchors() -> None:
    markdown = build_review_input(
        case=TriageCase.model_validate(
            {
                "case_id": "case-1",
                "category": "improper_authorization",
                "impact": ["integrity"],
                "summary": "Client supplied price may reach checkout.",
                "evidence": [
                    "AddToCartButton passes book.price into cart state.",
                    "Checkout must verify canonical prices before charging.",
                ],
                "anchor_locations": [
                    {
                        "file": "src/components/AddToCartButton.tsx",
                        "line": 23,
                        "label": "book.price enters cart state",
                    },
                    {
                        "file": "src/app/checkout/page.tsx",
                        "label": "checkout flow",
                    },
                ],
                "member_candidate_ids": ["cand-1"],
            }
        ),
        scan_mode="full",
    )

    assert "improper_authorization" in markdown
    assert "Client supplied price may reach checkout." in markdown
    assert "Triage impact: integrity" in markdown
    assert "## Candidate Evidence" in markdown
    assert "AddToCartButton passes book.price into cart state." in markdown
    assert "## Candidate Anchors" in markdown
    assert "`src/components/AddToCartButton.tsx:23`" in markdown
    assert "`src/app/checkout/page.tsx`" in markdown
    assert "member_candidate_ids" not in markdown


_INCREMENTAL_CASE = TriageCase.model_validate(
    {
        "case_id": "case-1",
        "category": "improper_authorization",
        "impact": ["integrity"],
        "summary": "Incremental case",
        "evidence": [],
        "anchor_locations": [],
        "member_candidate_ids": ["cand-1"],
    }
)


def test_repository_review_input_carries_the_incremental_window() -> None:
    """Case stages mount no run metadata, so the review input is their only copy of the window."""
    markdown = build_review_input(
        case=_INCREMENTAL_CASE,
        scan_mode="incremental",
        base_sha="base0001",
        head_sha="head0002",
    )

    section = markdown.split("## Incremental Evidence", 1)[1]
    assert "base0001" in section
    assert "head0002" in section
    assert "/history" not in markdown
    assert "/incremental-window" not in markdown


def test_repository_review_input_renders_multiple_triage_impacts() -> None:
    markdown = build_review_input(
        case=TriageCase.model_validate(
            {
                "case_id": "case-1",
                "category": "improper_authorization",
                "impact": ["confidentiality", "integrity"],
                "summary": "A retained case with multiple claimed impacts.",
                "evidence": [],
                "anchor_locations": [],
                "member_candidate_ids": ["cand-1"],
            }
        ),
        scan_mode="full",
    )

    assert "Triage impact: confidentiality, integrity" in markdown


@pytest.mark.parametrize(("base_sha", "head_sha"), [(None, "head"), ("base", " ")])
def test_incremental_review_input_requires_the_window(
    base_sha: str | None, head_sha: str | None
) -> None:
    with pytest.raises(ValueError, match="base_sha and head_sha"):
        build_review_input(
            case=_INCREMENTAL_CASE,
            scan_mode="incremental",
            base_sha=base_sha,
            head_sha=head_sha,
        )


def test_repository_fix_prompts_consume_prepared_review_input() -> None:
    prompt_paths = [
        PACKAGE_ROOT / "workflows" / "repository_case" / "analysis.py",
        PACKAGE_ROOT / "workflows" / "repository_case" / "cvss.py",
        PACKAGE_ROOT / "workflows" / "repository_case" / "mitigation.py",
        PACKAGE_ROOT / "workflows" / "repository_case" / "verification.py",
    ]
    forbidden_tokens = (
        'input_data["case"]',
        'input_data.get("case")',
        "caseLabel",
        "category",
        "affectedPaths",
        "anchor_locations",
        "member_candidate_ids",
    )

    violations: list[str] = []
    for path in prompt_paths:
        source = path.read_text(encoding="utf-8")
        violations.extend(
            f"{path.name}: {token}" for token in forbidden_tokens if token in source
        )

    assert violations == []


def test_repository_review_input_is_only_fix_adapter_for_case_detail_fields() -> None:
    repository_case_root = PACKAGE_ROOT / "workflows" / "repository_case"
    forbidden_tokens = (
        "affectedPaths",
        "anchor_locations",
        "member_candidate_ids",
    )

    violations: list[str] = []
    for path in repository_case_root.rglob("*.py"):
        source = path.read_text(encoding="utf-8")
        violations.extend(
            f"{path.relative_to(PACKAGE_ROOT)}: {token}"
            for token in forbidden_tokens
            if token in source
        )

    assert violations == []

from unittest.mock import AsyncMock

import pytest

from sec_review_agents.agents.discovery.model import DiscoveryLocation
from sec_review_agents.resources.loader import load_prompt_resource
from sec_review_agents.review_stages.cvss.result import build_skipped_cvss_v4_result
from sec_review_agents.review_stages.mitigation.result import MitigationStageResult
from sec_review_agents.scan_stages.triage.result import TriageCase
from sec_review_agents.workflows.repository.case_execution_input import (
    build_review_input,
)
from sec_review_agents.workflows.repository.workflow import (
    prepare_repository_case_review_inputs_activity,
)
from sec_review_agents.workflows.repository_case import (
    analysis,
    cvss,
    mitigation,
    verification,
    workflow,
)
from sec_review_agents.workflows.review_intent import ReviewIntent
from sec_review_agents.workflows.review_request import ReviewWorkflowRequest
from tests.analysis_fixtures import analysis_fixture
from tests.prepared_input_fixtures import prepared_repository_input
from tests.verification_fixtures import skipped_verification_fixture


@pytest.fixture
def case() -> TriageCase:
    return TriageCase(
        case_id=" case-1 ",
        category="improper_authorization",
        impact=["confidentiality", "integrity"],
        summary="Check checkout totals.",
        evidence=["Client supplied book price.", "Confirm the catalog price."],
        anchor_locations=[
            DiscoveryLocation(file="src/cart.ts", line=23, label="cart"),
            DiscoveryLocation(file="src/checkout.ts", label="checkout"),
        ],
        member_candidate_ids=["private-triage-id"],
    )


def test_repository_review_input_preserves_evidence_and_anchor_order(case) -> None:
    markdown = build_review_input(case=case, scan_mode="full")
    assert case.category in markdown
    assert case.summary in markdown
    assert ", ".join(case.impact) in markdown
    first, second = case.evidence
    assert markdown.index(first) < markdown.index(second)
    assert markdown.index("src/cart.ts:23") < markdown.index("src/checkout.ts")
    assert "private-triage-id" not in markdown


@pytest.mark.parametrize(("base_sha", "head_sha"), [(None, "head"), ("base", " ")])
def test_incremental_review_input_requires_the_window(case, base_sha, head_sha) -> None:
    with pytest.raises(ValueError, match="base_sha and head_sha"):
        build_review_input(
            case=case, scan_mode="incremental", base_sha=base_sha, head_sha=head_sha
        )


@pytest.mark.asyncio
async def test_every_case_stage_receives_the_compiled_brief_and_its_own_artifacts(
    tmp_path, monkeypatch, case
):
    """Only the parent workflow sees triage details. The incremental window travels inside the brief."""
    snapshot = tmp_path / "snapshot.tar"
    setup = "setup:\n  - run: echo ready\n"
    request = ReviewWorkflowRequest(
        workflow="repository-review",
        run_id="run-1",
        timeout_seconds=60,
        runtime_context={"workspace_path": "/repo"},
        prepared_input=prepared_repository_input(
            cases_artifacts_path=str(tmp_path / "cases"),
            workspace_snapshot_tar_path=str(snapshot),
            review_intent=ReviewIntent(objective="audit", test_changes="deny"),
            scan_mode="incremental",
            base_sha="base0001",
            head_sha="head0002",
            setup_declaration=setup,
        ),
    )
    batch = prepare_repository_case_review_inputs_activity(request, [case])
    (child,) = batch.case_requests
    prepared = workflow.prepare_repository_case_activity(child)
    brief = prepared.case_execution_input.review_input
    assert case.summary in brief
    assert "base0001" in brief and "head0002" in brief
    assert "/history" not in brief and "/incremental-window" not in brief
    assert "private-triage-id" not in prepared.model_dump_json()

    analyze = AsyncMock(return_value=analysis_fixture())
    score = AsyncMock(return_value=build_skipped_cvss_v4_result(reason="No score."))
    fix = AsyncMock(
        return_value=MitigationStageResult(
            overview="Update checkout.",
            patch_diff="diff --git a/src/cart.ts b/src/cart.ts\n",
        )
    )
    verify = AsyncMock(
        return_value=skipped_verification_fixture(reason="No execution.")
    )
    monkeypatch.setattr(analysis, "run_analysis_stage", analyze)
    monkeypatch.setattr(cvss, "run_cvss_v4_scoring_stage", score)
    monkeypatch.setattr(mitigation, "run_mitigation_stage", fix)
    monkeypatch.setattr(verification, "run_verification_stage", verify)

    finding = await workflow.analyze_repository_case_activity(child, prepared)
    await workflow.score_repository_case_cvss_activity(child, prepared, finding)
    patch = await workflow.mitigate_repository_case_activity(
        child, prepared, finding, None
    )
    await workflow.verify_repository_case_activity(
        child, prepared, finding, patch, None
    )

    root = tmp_path / "cases/case-1"
    scope = load_prompt_resource(
        "shared/incremental-window-scope-rule.md", workspace_root="/repo"
    )
    deny = load_prompt_resource(
        "test-changes-policy/deny-boundary.md", workspace_root="/repo"
    )
    for role, stage, order in [
        ("analyzer", analyze, 1),
        ("cvss", score, None),
        ("mitigator", fix, 2),
        ("verifier", verify, 3),
    ]:
        stage.assert_awaited_once()
        assert stage.await_args is not None
        args = stage.await_args.kwargs
        assert args["workspace_snapshot_tar_path"] == snapshot
        assert args[f"{role}_artifacts_path"] == root / role
        assert args["user_prompt"].count(brief) == 1
        assert "private-triage-id" not in args["user_prompt"]
        if role != "analyzer":
            assert finding.overview in args["user_prompt"]
        if order is not None:
            assert scope in args["user_prompt"]
            assert args["setup_declaration_content"] == setup
            assert (
                args["published_trajectory_path"]
                == root / "trajectories" / f"{order:04d}-{role}-initial.jsonl"
            )
        if role in {"mitigator", "verifier"}:
            assert deny in args["system_prompt"]
    assert verify.await_args is not None
    assert verify.await_args.kwargs["workspace_patch"] == patch.patch_diff
    assert patch.overview in verify.await_args.kwargs["user_prompt"]

import pytest

from sec_review_agents.review_stages import feedback_loop
from sec_review_agents.review_stages.mitigation.result import MitigationStageResult
from sec_review_agents.review_stages.types import NextStep
from sec_review_agents.review_stages.verification.result import VerificationStageResult


@pytest.mark.parametrize(
    "step,expected",
    [("retry-ai", True), ("manual-review", False), ("none", False), (None, False)],
)
def test_retry_decision_needs_only_a_verifier_request(
    step: NextStep | None, expected: bool
) -> None:
    """A failed first mitigation may receive a bounded retry before a patch exists."""
    result = (
        None
        if step is None
        else VerificationStageResult(
            next_step=step,
            overview="Test verification",
            target_claim=None,
            coverage=None,
            validation_level=None,
            regression=None,
        )
    )
    assert feedback_loop.should_retry_from_verifier_result(result) is expected


@pytest.mark.parametrize("retry_index", [0, -1, True, "1", 1.5])
def test_retry_builder_rejects_invalid_attempt_index(retry_index) -> None:
    with pytest.raises(ValueError, match="retry_index"):
        feedback_loop.feedback_retry_context(
            retry_index=retry_index, mitigation_result=None, verifier_result=None
        )


def test_retry_projects_only_paths_and_corrective_feedback_to_each_consumer() -> None:
    repair = MitigationStageResult(
        overview="First repair",
        file_changes=[
            {
                "path": "src/guard.py",
                "status": "upsert",
                "content": "secret body",
                "content_encoding": "utf-8",
            },
            {"path": "old.py", "status": "deleted"},
        ],
        patch_diff="private raw patch",
    )
    review = {
        "overview": "Needs revision",
        "target_claim": "Check the retry",
        "coverage": "partial",
        "next_step": "retry-ai",
        "regression": "failed",
        "validation_level": "static",
        "findings": ["Missing guard"],
        "evidence": ["Prior test log"],
        "residual_risks": ["Unverified branch"],
    }
    context = feedback_loop.feedback_retry_context(
        retry_index=1,
        mitigation_result=repair,
        verifier_result=VerificationStageResult.model_validate(review),
    )
    summary = {"overview": "First repair", "changed_files": ["src/guard.py", "old.py"]}
    history = [{"retry_index": 1, **review}]
    assert context.model_dump() == {
        "retry_index": 1,
        "previous_mitigation_summary": summary,
        "previous_verifier_summary": review,
        "history": history,
    }
    verify = feedback_loop.verification_feedback_retry_context(context)
    revise = feedback_loop.mitigation_feedback_retry_context(context)
    assert verify is not None and revise is not None
    assert verify.model_dump() == {"latest_verifier": review, "history": history}
    assert revise.model_dump() == {
        **verify.model_dump(),
        "previous_mitigation": summary,
    }


def test_retry_appends_history_without_mutating_the_preceding_attempt() -> None:
    initial = VerificationStageResult(
        overview="First assessment",
        coverage="partial",
        next_step="retry-ai",
        regression="not-run",
        findings=["First gap"],
        target_claim=None,
        validation_level=None,
    )
    first = feedback_loop.feedback_retry_context(
        retry_index=1, mitigation_result=None, verifier_result=initial
    )
    follow_up = initial.model_copy(
        update={
            "overview": "Second assessment",
            "regression": "passed",
            "findings": ["Second gap"],
        }
    )
    second = feedback_loop.feedback_retry_context(
        retry_index=2,
        mitigation_result=None,
        verifier_result=follow_up,
        history=first.history,
    )
    prior = {"retry_index": 1, **initial.model_dump()}
    assert first.model_dump()["history"] == [prior]
    assert second.model_dump()["history"] == [
        prior,
        {"retry_index": 2, **follow_up.model_dump()},
    ]
    assert second.previous_verifier_summary is not None
    assert second.previous_verifier_summary.model_dump() == follow_up.model_dump()


def test_absent_results_do_not_create_feedback_or_prompt_sections() -> None:
    context = feedback_loop.feedback_retry_context(
        retry_index=1, mitigation_result=None, verifier_result=None
    )
    assert context.model_dump() == {
        "retry_index": 1,
        "previous_mitigation_summary": None,
        "previous_verifier_summary": None,
        "history": [],
    }
    assert feedback_loop.render_history_projection_section(context.history) is None
    assert (
        feedback_loop.render_retry_revision_context_section(
            feedback_loop.mitigation_feedback_retry_context(context)
        )
        is None
    )

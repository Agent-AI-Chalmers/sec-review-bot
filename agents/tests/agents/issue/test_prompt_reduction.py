import pytest

from sec_review_agents.agents.mitigation import issue as repair
from sec_review_agents.agents.verification import issue, pull_request
from sec_review_agents.agents.verification.patch_context import render_patch_context
from sec_review_agents.review_stages.feedback_loop import (
    FeedbackRetryContext,
    feedback_retry_context,
)
from sec_review_agents.review_stages.mitigation.result import MitigationStageResult
from sec_review_agents.review_stages.verification.result import VerificationStageResult
from sec_review_agents.utils.structured_renderer import render_structured_markdown
from tests.analysis_fixtures import analysis_fixture, narrative_fixture

TEXT = {"title": "Original title", "body": "Original body"}
PATCH = "diff --git a/current.py b/current.py"
REFERENCES = {
    "base_ref": "main",
    "base_sha": "abc",
    "head_ref": "feature",
    "head_sha": "def",
    "commit_shas": ["cde", "def"],
}
WINDOW = {"kind": "full", "reason": "pull-request-scope"}


def _render(fields) -> str:
    return "\n".join(render_structured_markdown(fields, profile="prompt")).rstrip()


def _section_bodies(prompt: str, intro: str) -> list[str]:
    """Compare complete sections in order while allowing headings to be reworded."""
    assert prompt.startswith(intro + "\n\n# ")
    sections = prompt[len(intro) :].split("\n\n# ")[1:]
    bodies = []
    for section in sections:
        heading, _, body = section.partition("\n\n")
        assert heading.strip() not in ("", "None")
        assert "\n" not in heading
        bodies.append(body.rstrip())
    return bodies


@pytest.fixture
def analysis():
    return analysis_fixture(
        overview="Analysis overview",
        verdict="plausible-risk",
        narratives=[
            narrative_fixture(title="Primary narrative"),
            narrative_fixture(
                title="Unconfirmed narrative",
                verdict="no-actionable-finding",
                priority=2,
            ),
        ],
    )


def _retry(index: int) -> FeedbackRetryContext | None:
    previous = MitigationStageResult(
        overview="Previous repair",
        file_changes=[
            {
                "path": "prior.py",
                "status": "upsert",
                "content": "private file body",
                "content_encoding": "utf-8",
            }
        ],
        patch_diff="private raw patch",
    )
    context = None
    for attempt in range(1, index + 1):
        context = feedback_retry_context(
            retry_index=attempt,
            history=context.history if context else None,
            mitigation_result=previous,
            verifier_result=VerificationStageResult(
                overview=f"Assessment {attempt}",
                target_claim=f"Claim {attempt}",
                coverage="partial",
                next_step="retry-ai",
                validation_level="static",
                findings=[f"Gap {attempt}"],
                evidence=[f"Detail {attempt}"],
                regression="failed",
                residual_risks=[f"Risk {attempt}"],
            ),
        )
    return context


def _history(first: int, last: int):
    return [
        {
            "title": f"Retry {i}",
            "retry_index": i,
            "coverage": "partial",
            "regression": "failed",
            "next_step": "retry-ai",
            "findings": [f"Gap {i}"],
        }
        for i in range(first, last + 1)
    ]


@pytest.mark.parametrize(
    "builder,intro",
    [
        (
            repair.build_issue_mitigation_user_prompt,
            repair.ISSUE_MITIGATION_INITIAL_INTRO,
        ),
        (
            repair.build_issue_self_check_mitigation_user_prompt,
            repair.ISSUE_SELF_CHECK_MITIGATION_INITIAL_INTRO,
        ),
    ],
)
def test_repair_and_self_check_receive_the_complete_analysis(analysis, builder, intro):
    prompt = builder(issue=TEXT, analysis_result=analysis, retry_context=None)
    assert _section_bodies(prompt, intro) == [
        _render(TEXT),
        _render(analysis.model_dump(mode="json", by_alias=True)),
    ]


def test_retry_repair_keeps_the_latest_feedback_and_five_recent_summaries(analysis):
    """Exercise the prompt limit independently of the current one-retry workflow."""
    retry = _retry(6)
    assert retry is not None
    prompt = repair.build_issue_mitigation_user_prompt(
        issue=TEXT, retry_context=retry, analysis_result=analysis
    )
    assert retry.previous_verifier_summary is not None
    feedback = _render(
        {
            "previous_mitigation": {
                "overview": "Previous repair",
                "changed_files": ["prior.py"],
            },
            "latest_verifier": retry.previous_verifier_summary.model_dump(),
            "verifier_history_snapshot": _history(2, 6),
        }
    )
    assert _section_bodies(prompt, repair.ISSUE_MITIGATION_RETRY_INTRO) == [
        _render(TEXT),
        feedback,
        _render(analysis.model_dump(mode="json", by_alias=True)),
    ]


@pytest.mark.parametrize("scope", ["issue", "pr"])
@pytest.mark.parametrize("attempt", [0, 1, 2])
def test_verification_uses_current_patch_and_only_the_relevant_prior_context(
    analysis, scope, attempt
):
    """Only the first pass sees the analysis summary. Retries use the latest verdict and compact history."""
    retry = _retry(attempt)
    current = MitigationStageResult(
        overview="Current repair",
        file_changes=[{"path": "current.py", "status": "deleted"}],
        patch_diff="unused artifact diff",
    )
    sections = [_render(TEXT)]
    if scope == "issue":
        intro = (
            issue.ISSUE_VERIFICATION_RETRY_INTRO
            if retry
            else issue.ISSUE_VERIFICATION_INITIAL_INTRO
        )
        prompt = issue.build_issue_verification_user_prompt(
            issue=TEXT,
            analysis_result=analysis,
            retry_context=retry,
            mitigation_result=current,
            workspace_patch=PATCH,
        )
    else:
        intro = (
            pull_request.PR_VERIFICATION_RETRY_INTRO
            if retry
            else pull_request.PR_VERIFICATION_INITIAL_INTRO
        )
        prompt = pull_request.build_pr_verification_user_prompt(
            pr={**TEXT, **REFERENCES, "review_window": WINDOW},
            analysis_result=analysis,
            retry_context=retry,
            mitigation_result=current,
            workspace_patch=PATCH,
        )
        sections.extend([_render(REFERENCES), _render(WINDOW)])
    if not retry:
        sections.append(
            _render({"overview": analysis.overview, "verdict": analysis.verdict})
        )
    sections.extend(
        [
            _render(
                {
                    "overview": "Current repair",
                    "changed_files": [{"path": "current.py", "status": "deleted"}],
                    "omitted_file_count": 0,
                }
            ),
            render_patch_context(PATCH).partition("\n\n")[2],
        ]
    )
    if retry:
        assert retry.previous_verifier_summary is not None
        sections.extend(
            [
                _render(retry.previous_verifier_summary.model_dump()),
                _render({"items": _history(1, attempt)}),
            ]
        )
    assert _section_bodies(prompt, intro) == sections

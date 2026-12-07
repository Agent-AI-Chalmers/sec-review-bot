import subprocess
from pathlib import Path

import pytest

from sec_review_agents.agents.verification.issue import (
    build_issue_verification_user_prompt,
)
from sec_review_agents.agents.verification.patch_context import (
    MAX_INLINE_PATCH_BYTES,
    MAX_INLINE_PATCH_FILES,
    MAX_INLINE_PATCH_LINES,
    mitigation_summary,
    render_patch_context,
)
from sec_review_agents.agents.verification.pull_request import (
    build_pr_verification_user_prompt,
)
from sec_review_agents.agents.verification.repository import (
    build_repository_verification_user_prompt,
)
from sec_review_agents.review_stages.feedback_loop import feedback_retry_context
from sec_review_agents.review_stages.mitigation.result import MitigationStageResult
from sec_review_agents.review_stages.verification.result import VerificationStageResult
from sec_review_agents.utils.markdown import code_block
from tests.analysis_fixtures import analysis_fixture

TEXT_DIFF = "diff --git a/app.py b/app.py\n--- a/app.py\n+++ b/app.py\n@@ -1 +1 @@\n-before\n+after\n"
BINARY_DIFF = "diff --git a/logo.ico b/static/logo.ico\nsimilarity index 90%\nrename from logo.ico\nrename to static/logo.ico\nGIT binary patch\nliteral 10\nENCODED_PAYLOAD\n\n"


def test_binary_payload_omitted_but_metadata_and_following_text_retained() -> None:
    rendered = render_patch_context(BINARY_DIFF + TEXT_DIFF)
    assert "ENCODED_PAYLOAD" not in rendered
    assert "literal 10" not in rendered
    assert "rename from logo.ico\nrename to static/logo.ico" in rendered
    assert TEXT_DIFF in rendered


def test_small_text_diff_preserved_exactly() -> None:
    text = TEXT_DIFF + "+GIT binary patch\n+literal 10\n"
    assert code_block("diff", text) in render_patch_context(text)


def test_binary_files_differ_metadata_and_following_text_preserved() -> None:
    patch = (
        "diff --git a/logo.ico b/logo.ico\n"
        "index 1234567..abcdef0 100644\n"
        "Binary files a/logo.ico and b/logo.ico differ\n" + TEXT_DIFF
    )

    assert code_block("diff", patch) in render_patch_context(patch)


@pytest.mark.parametrize("dimension", ["bytes", "lines", "files"])
def test_inline_budget_boundaries(dimension: str) -> None:
    if dimension == "bytes":
        patch = "é" * (MAX_INLINE_PATCH_BYTES // 2)
        extra = "é"
    elif dimension == "lines":
        patch = "+a\n" * MAX_INLINE_PATCH_LINES
        extra = "+b\n"
    else:
        patch = "diff --git a/a b/a\n" * MAX_INLINE_PATCH_FILES
        extra = "diff --git a/b b/b\n"
    assert code_block("diff", patch) in render_patch_context(patch)
    oversized = render_patch_context(patch + extra)
    assert "```diff" not in oversized
    assert len(oversized.encode()) < MAX_INLINE_PATCH_BYTES


def test_summary_exposes_operations_without_contents() -> None:
    result = MitigationStageResult(
        overview="repair",
        file_changes=[
            {"path": "logo.ico", "status": "deleted"},
            {
                "path": "static/logo.ico",
                "status": "upsert",
                "content": "SECRET",
                "content_encoding": "base64",
            },
        ],
    )
    assert mitigation_summary(result) == {
        "overview": "repair",
        "changed_files": [
            {"path": "logo.ico", "status": "deleted"},
            {"path": "static/logo.ico", "status": "upsert"},
        ],
        "omitted_file_count": 0,
    }
    result.file_changes = result.file_changes * MAX_INLINE_PATCH_FILES
    assert mitigation_summary(result)["omitted_file_count"] == MAX_INLINE_PATCH_FILES


@pytest.mark.parametrize("scope", ["issue", "repository", "pull_request"])
@pytest.mark.parametrize("retry", [False, True])
def test_all_verifier_prompt_paths_use_projection(scope: str, retry: bool) -> None:
    result = MitigationStageResult(
        overview="repair", patch_diff=BINARY_DIFF + TEXT_DIFF
    )
    retry_context = (
        feedback_retry_context(
            retry_index=1,
            mitigation_result=None,
            verifier_result=VerificationStageResult(
                overview="gap",
                coverage="partial",
                next_step="retry-ai",
                findings=[],
                target_claim=None,
                validation_level=None,
                regression=None,
            ),
        )
        if retry
        else None
    )
    analysis = analysis_fixture(overview="analysis", verdict=None, narratives=[])
    if scope == "issue":
        prompt = build_issue_verification_user_prompt(
            issue={"title": "issue"},
            analysis_result=analysis,
            mitigation_result=result,
            workspace_patch=result.patch_diff,
            retry_context=retry_context,
        )
    elif scope == "repository":
        prompt = build_repository_verification_user_prompt(
            review_input="review",
            scan_mode="full",
            analysis_result=analysis,
            mitigation_result=result,
            workspace_patch=result.patch_diff,
            retry_context=retry_context,
        )
    else:
        prompt = build_pr_verification_user_prompt(
            pr={
                "title": "pr",
                "review_window": {"kind": "full", "reason": "pull-request-scope"},
            },
            analysis_result=analysis,
            mitigation_result=result,
            workspace_patch=result.patch_diff,
            retry_context=retry_context,
        )
    assert "ENCODED_PAYLOAD" not in prompt
    assert "rename to static/logo.ico" in prompt
    assert TEXT_DIFF in prompt
    assert result.patch_diff == BINARY_DIFF + TEXT_DIFF


def test_real_binary_move_patch_still_applies(tmp_path: Path) -> None:
    """The reading projection must not corrupt the stage's binary patch."""
    from sec_review_agents.workspace.patches import apply_workspace_patch

    def git(*args: str) -> bytes:
        return subprocess.run(
            ["git", *args], cwd=tmp_path, capture_output=True, check=True
        ).stdout

    git("init")
    original = b"\x00binary image\xff" * 100
    (tmp_path / "logo.ico").write_bytes(original)
    git("add", ".")
    git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "baseline",
    )
    (tmp_path / "static").mkdir()
    (tmp_path / "logo.ico").rename(tmp_path / "static/logo.ico")
    git("add", ".")
    patch = git("diff", "--cached", "--binary", "--no-renames").decode()
    rendered = render_patch_context(patch)
    assert "GIT binary patch" not in rendered
    assert "a/logo.ico" in rendered
    assert "b/static/logo.ico" in rendered
    git("reset", "--hard", "HEAD")
    apply_workspace_patch(tmp_path, patch)
    assert not (tmp_path / "logo.ico").exists()
    assert (tmp_path / "static/logo.ico").read_bytes() == original

from pathlib import Path

from sec_review_agents.cli.local_previewing.issue import write_issue_previews
from sec_review_agents.cli.local_previewing.pull_request import (
    write_pull_request_previews,
)
from sec_review_agents.cli.local_previewing.shared import render_analysis_narratives
from tests.contract_fixtures import contract_fixture


def _section(body: str, title: str) -> str:
    return body.partition(f"<summary>{title}</summary>")[2].partition("</details>")[0]


def test_issue_with_changes_keeps_the_details_in_the_draft_pr(
    tmp_path: Path, preview_record: dict
) -> None:
    paths = ["src/webhook.ts", "src/Webhook.ts", "src/a  b.ts"]
    preview_record["mitigation"]["file_changes"].extend(
        {"path": path, "status": "deleted"} for path in paths[1:]
    )
    result = write_issue_previews(
        local_root_path=tmp_path,
        materialized_input={"issue": {"number": 7, "title": "Webhook retries"}},
        workflow_result={"review_record": preview_record},
    )
    directory = tmp_path / "artifacts/previews"
    assert result == {
        "kind": "issue-preview",
        "directory_relative_path": "previews",
        "directory_path": str(directory),
        "readme_relative_path": "previews/README.md",
        "item_count": 2,
        "items": [
            {
                "kind": "issue-comment",
                "preview_relative_path": "previews/issue-comment.md",
            },
            {"kind": "issue-draft-pr", "preview_relative_path": "previews/draft-pr.md"},
        ],
    }
    index = (directory / "README.md").read_text()
    assert index.startswith("# Issue Previews")
    assert "Local-only preview files" in index
    assert "`issue-comment`: [issue-comment.md](./issue-comment.md)" in index
    assert "`issue-draft-pr`: [draft-pr.md](./draft-pr.md)" in index
    comment = (directory / "issue-comment.md").read_text()
    assert comment.startswith("# Issue Comment Preview\n\n## Security Review")
    assert "- Patch ready: `yes`" in comment
    assert "coverage=`full`" in comment
    assert "<details>" not in comment

    draft = (directory / "draft-pr.md").read_text()
    assert draft.startswith("# [sec] Webhook retries\n\nRefs #7\n")
    assert "## Summary" in draft
    assert "- Mitigation: `patch proposed, 3 files changed`" in draft
    assert preview_record["mitigation"]["overview"] in draft
    analysis = _section(draft, "Analysis")
    assert (
        "Narratives:" in analysis
        and "**Retry payload signature metadata is stale**" in analysis
    )
    assert "- Vulnerability type: `Webhook signature bypass`" in analysis
    assert "Control review:" in analysis
    assert "Reachable assets:\n\n- Queued retries" in analysis
    assert "Security controls:\n\n- Signature check" in analysis
    assert "Control limits:\n\n- No retry validation" in analysis
    assert "- Priority:" not in draft
    changes = _section(draft, "Code Changes")
    assert [line for line in changes.splitlines() if line.startswith("- ")] == [
        f"- `{path}`" for path in paths
    ]
    assert preview_record["verification"]["evidence"][0] in _section(
        draft, "Verification"
    )
    assert (
        preview_record["mitigation"]["patch_diff"]
        in draft.split("## Final Patch Preview")[1]
    )


def test_issue_with_only_a_reference_diff_keeps_details_in_the_comment(
    tmp_path: Path, preview_record: dict
) -> None:
    preview_record["mitigation"]["file_changes"] = []
    result = write_issue_previews(
        local_root_path=tmp_path,
        materialized_input={"issue": {"number": 7}},
        workflow_result={"review_record": preview_record},
    )
    directory = tmp_path / "artifacts/previews"
    assert result["item_count"] == 1
    assert [item["kind"] for item in result["items"]] == ["issue-comment"]
    assert not (directory / "draft-pr.md").exists()
    assert "draft-pr.md" not in (directory / "README.md").read_text()
    body = (directory / "issue-comment.md").read_text()
    assert "- Patch ready: `no`" in body
    assert "- Mitigation: `no patch proposed`" in body
    assert "**Verdict:** `confirmed-vulnerability`" in body
    assert preview_record["analysis"]["overview"] in _section(body, "Analysis")
    assert "**Retry payload signature metadata is stale**" in body
    assert preview_record["mitigation"]["overview"] in _section(body, "Mitigation")
    assert preview_record["mitigation"]["patch_diff"] not in body


def test_pull_request_preview_preserves_review_markdown_and_manual_next_step(
    tmp_path: Path, preview_record: dict
) -> None:
    analysis = preview_record["analysis"]
    analysis["overview"] = "The `retry` path reuses metadata."
    analysis["narratives"][0]["description"] = "The handler calls `enqueue()`."
    analysis["narratives"][0]["locations"][0]["file"] = "src/a  b.ts"
    preview_record["mitigation"]["file_changes"].append(
        {"path": "src/a  b.ts", "status": "deleted"}
    )
    verification = preview_record["verification"]
    verification.update(
        target_claim="`enqueue()` uses current metadata.",
        validation_level="runtime-partial",
        regression="failed",
        next_step="manual-review",
    )
    result = write_pull_request_previews(
        local_root_path=tmp_path,
        materialized_input={"pr": {"number": 11}},
        workflow_result={"review_record": preview_record},
    )
    directory = tmp_path / "artifacts/previews"
    assert result == {
        "kind": "pull-request-preview",
        "directory_relative_path": "previews",
        "directory_path": str(directory),
        "readme_relative_path": "previews/README.md",
        "item_count": 1,
        "items": [
            {"kind": "review-body", "preview_relative_path": "previews/review-body.md"}
        ],
    }
    index = (directory / "README.md").read_text()
    assert index.startswith("# Pull Request Preview")
    assert "Local-only preview files" in index
    assert "`review-body`: [review-body.md](./review-body.md)" in index
    body = (directory / "review-body.md").read_text()
    assert body.startswith(
        "# Pull Request #11 Review Body Preview\n\n## PR Security Review"
    )
    summary, details = body.split("<summary>Analysis</summary>")
    assert "- Analysis: `confirmed security vulnerability`" in summary
    assert "- Mitigation: `patch proposed, 2 files changed`" in summary
    assert (
        "- Verification: `full coverage; partial runtime validation; checks failed`"
        in summary
    )
    assert "- Next step: `manual-review`" in summary
    assert analysis["overview"] in summary and analysis["overview"] in details
    assert "<summary>Analysis narratives</summary>" not in body
    assert "**Retry payload signature metadata is stale**" in details
    assert analysis["narratives"][0]["description"] in details
    assert "Control review:" in details and "- Queued retries" in details
    assert "- Priority:" not in body and "- Tests:" not in body
    assert "- `src/a  b.ts`" in _section(details, "Mitigation")
    assert "- `src/a  b.ts:42`: retry enqueue" in details
    assert verification["target_claim"] in _section(details, "Verification")
    assert (
        preview_record["mitigation"]["patch_diff"]
        in details.split("## Final Patch Preview")[1]
    )


def test_no_actionable_finding_omits_empty_mitigation_and_next_step(
    tmp_path: Path,
) -> None:
    record = contract_fixture("review-record-no-actionable.json")
    record["verification"]["regression"] = "not-run"
    write_pull_request_previews(
        local_root_path=tmp_path,
        materialized_input={"pr": {"number": 11}},
        workflow_result={"review_record": record},
    )
    body = (tmp_path / "artifacts/previews/review-body.md").read_text()
    assert "- Analysis: `no actionable security finding`" in body
    assert "- Mitigation: `not needed`" in body
    assert "- Verification: `full coverage; static review; checks not run`" in body
    assert "<summary>Mitigation</summary>" not in body
    assert "Changed files:" not in body
    assert "- Tests:" not in body and "Next step:" not in body
    assert "Narratives:" not in body
    assert "```diff" not in body


def test_narratives_show_scope_and_evidence_in_priority_order() -> None:
    """The renderer selects each field explicitly, so checking the title alone can hide lost evidence."""
    item = {
        "priority": 1,
        "title": "Unsafe export",
        "flow_review": {"source_facts": ["Request path"], "sink_facts": ["Disk read"]},
        "support_review": {
            "supported_inferences": ["Local access"],
            "proof_gaps": ["Runtime unknown"],
        },
        "scope_review": {
            "scope_shape": "local-defect",
            "outcome_deciding_control_point": "path.join(EXPORT_ROOT, file)",
            "scope_analysis": "Only this route builds an export path.",
            "related_paths": [
                {
                    "label": "Route mounting",
                    "relationship": "different-semantics",
                    "note": "Fixed root",
                },
                {"label": "Retry export", "relationship": "unresolved"},
            ],
        },
        "cwe_mapping": {
            "cwe_id": "CWE-22",
            "cwe_name": "Path Traversal",
            "cwe_rationale": "No containment check",
        },
    }
    lines = render_analysis_narratives(
        [{"title": "Unranked"}, {"title": "Other", "priority": 2}, item]
    )
    assert [line for line in lines if line.startswith("**")] == [
        "**Unsafe export**",
        "**Other**",
        "**Unranked**",
    ]
    body = "\n".join(lines)
    assert "- Scope shape: `local-defect`" in lines
    assert "- Outcome control point: `path.join(EXPORT_ROOT, file)`" in lines
    assert "Only this route builds an export path." in lines
    assert "- `Route mounting`: `different-semantics` - Fixed root" in lines
    assert "- `Retry export`: `unresolved`" in lines
    assert "- CWE: `CWE-22 - Path Traversal`" in lines
    assert "CWE rationale:\n\nNo containment check" in body
    assert "Source facts:\n\n- Request path" in body
    assert "Sink facts:\n\n- Disk read" in body
    assert "Supported inferences:\n\n- Local access" in body
    assert "Proof gaps:\n\n- Runtime unknown" in body

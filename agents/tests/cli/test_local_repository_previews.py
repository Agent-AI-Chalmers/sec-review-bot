from pathlib import Path

import pytest

from sec_review_agents.cli.local_previewing.repository import (
    write_repository_draft_pr_previews,
)
from tests.contract_fixtures import contract_fixture


def test_delivery_preview_uses_review_details_but_the_final_delivery_patch(
    tmp_path: Path,
    preview_record: dict,
) -> None:
    workflow = contract_fixture("repository-review-result.json")
    delivery = workflow["deliveries"][0]
    record = preview_record
    delivery["patch_diff"] = record["mitigation"]["patch_diff"].replace(
        "+new", "+final"
    )
    case = workflow["case_results"][0] | {"review_record": record}
    result = write_repository_draft_pr_previews(
        local_root_path=tmp_path, deliveries=[delivery], case_results=[case]
    )

    title = "[sec] Repository delivery delivery-1 in src/webhook.ts"
    directory = tmp_path / "artifacts" / "previews"
    assert result == {
        "kind": "repository-draft-pr-preview",
        "directory_relative_path": "previews",
        "directory_path": str(directory),
        "readme_relative_path": "previews/README.md",
        "item_count": 1,
        "items": [
            {
                "delivery_id": "delivery-1",
                "title": title,
                "changed_files": ["src/webhook.ts"],
                "preview_relative_path": "previews/delivery-1.md",
            }
        ],
    }
    index = (directory / "README.md").read_text()
    assert f"[{title}](./delivery-1.md)" in index
    assert "## Coordination Notes" not in index
    assert "## Blocked Confirmed Cases" not in index

    body = (directory / "delivery-1.md").read_text()
    assert body.startswith(f"# {title}\n")
    assert "Local developer preview only" in body
    assert "<!-- sec-review-bot-delivery-id: delivery-1 -->" in body
    assert "## Modified Files\n\n- `src/webhook.ts`" in body
    assert "## Case Details" in body
    assert "### Case `case-1`" in body
    assert "- Analysis: `confirmed security vulnerability`" in body
    assert "- Mitigation: `patch proposed, 1 file changed`" in body
    assert "**Retry payload signature metadata is stale**" in body
    assert "- Vulnerability type: `Webhook signature bypass`" in body
    assert "- `src/webhook.ts:42`: retry enqueue" in body
    assert "Control review:" in body
    assert all(
        f"- {line}" in body
        for line in ("Queued retries", "Signature check", "No retry validation")
    )
    assert "- Base score: `5.8` (`medium`)" in body
    assert "- Vector: `CVSS:4.0/AV:N/AC:L/AT:N/PR:L/UI:N`" in body
    assert "- Key metrics: `AV=N, AC=L, AT=N, PR=L, UI=N`" in body
    assert record["cvss"]["overview"] in body
    assert record["mitigation"]["overview"] in body
    assert record["verification"]["findings"][0] in body
    assert "- Coverage: `full`" in body
    assert "- Next step: `none`" in body
    assert "- Validation level: `static`" in body
    assert "- Priority:" not in body
    assert [line for line in body.splitlines() if line.startswith("<summary>")] == [
        "<summary>View case case-1</summary>",
        "<summary>Analysis</summary>",
        "<summary>CVSS</summary>",
        "<summary>Mitigation</summary>",
        "<summary>Verification</summary>",
        "<summary>View final patch</summary>",
    ]
    assert record["mitigation"]["patch_diff"] not in body
    assert delivery["patch_diff"] in body.partition("## Final Patch Preview")[2]


@pytest.mark.parametrize(
    ("case_ids", "suffix"),
    [(["b", "a"], "+1 related case"), (["c", "a", "b"], "+2 related cases")],
)
def test_combined_preview_preserves_delivery_order(
    tmp_path: Path, case_ids: list[str], suffix: str
) -> None:
    """Delivery order decides the primary case, independent of analysis completion."""
    delivery = contract_fixture("repository-review-result.json")["deliveries"][0]
    cases = [
        {
            "case_id": key,
            "deliverable": True,
            "review_record": {"analysis": {"overview": f"Finding {key}"}},
        }
        for key in sorted(case_ids)
    ]
    result = write_repository_draft_pr_previews(
        local_root_path=tmp_path,
        deliveries=[delivery | {"case_ids": case_ids}],
        case_results=cases,
    )
    item = result["items"][0]
    assert item["title"].endswith(f"({suffix})")
    body = (tmp_path / "artifacts" / item["preview_relative_path"]).read_text()
    assert f"<!-- sec-review-bot-case-count: {len(case_ids)} -->" in body
    assert f"<!-- sec-review-bot-primary-case-id: {case_ids[0]} -->" in body
    assert [line for line in body.splitlines() if line.startswith("Finding ")] == [
        f"Finding {key}" for key in case_ids
    ]
    assert [line for line in body.splitlines() if line.startswith("### Case ")] == [
        f"### Case `{key}`" for key in case_ids
    ]


def test_only_distinct_deliveries_sharing_a_file_need_coordination(
    tmp_path: Path,
) -> None:
    shared = {"path": "src/a  b", "status": "deleted"}
    own = {"path": "src/a b", "status": "deleted"}
    delivery = contract_fixture("repository-review-result.json")["deliveries"][0]
    result = write_repository_draft_pr_previews(
        local_root_path=tmp_path,
        deliveries=[
            delivery
            | {"delivery_id": "Fix B", "file_changes": [own, shared, own, shared]},
            delivery
            | {
                "delivery_id": "Alpha",
                "file_changes": [shared],
                "case_ids": ["case-2"],
            },
        ],
    )
    assert result["items"][0]["changed_files"] == ["src/a b", "src/a  b"]
    directory = tmp_path / "artifacts" / "previews"
    index = (directory / "README.md").read_text()
    assert index.startswith("# Repository Delivery Previews")
    assert "Local-only preview files" in index
    notes = index.split("## Coordination Notes")[1]
    assert notes.count("Shared modified file") == 1
    assert "`src/a  b`: [`Alpha`](./Alpha.md), [`Fix B`](./Fix-B.md)" in notes
    assert "src/a b" not in notes
    body = (directory / "Fix-B.md").read_text()
    assert "## Modified Files\n\n- `src/a b`\n- `src/a  b`" in body
    assert "## Coordination Notes" not in body
    assert "## Cases" in body and "- `case-1`" in body
    assert "## Case Details" not in body


def test_final_patch_preview_handles_deletion_and_binary_without_raw_content(
    tmp_path: Path,
) -> None:
    patch = (
        "diff --git a/src/remove.txt b/src/remove.txt\n"
        "deleted file mode 100644\n--- a/src/remove.txt\n+++ /dev/null\n"
        "@@ -1 +0,0 @@\n-delete me\n"
        "diff --git a/src/logo.bin b/src/logo.bin\n"
        "new file mode 100644\nBinary files /dev/null and b/src/logo.bin differ\n"
    )
    delivery = {
        "delivery_id": "case-1",
        "case_ids": ["case-1"],
        "file_changes": [
            {"path": "src/remove.txt", "status": "deleted"},
            {
                "path": "src/logo.bin",
                "status": "upsert",
                "content": "AAE=",
                "content_encoding": "base64",
            },
        ],
        "patch_diff": patch,
    }
    write_repository_draft_pr_previews(local_root_path=tmp_path, deliveries=[delivery])
    body = (tmp_path / "artifacts/previews/case-1.md").read_text()
    assert patch in body
    assert "AAE=" not in body


def test_blocked_preview_excludes_deliverable_and_dismissed_cases(
    tmp_path: Path,
) -> None:
    cases = contract_fixture("repository-review-result-mixed-cases.json")[
        "case_results"
    ]
    # An embedded summary in a review must not count as another case.
    cases[1]["review_record"]["cvss"]["overview"] = (
        "<summary>[risk] Unresolved</summary>"
    )
    cases.append(
        {
            "case_id": "dismissed",
            "deliverable": False,
            "review_record": contract_fixture("review-record-no-actionable.json"),
        }
    )
    result = write_repository_draft_pr_previews(
        local_root_path=tmp_path, deliveries=[], case_results=cases
    )
    assert result["item_count"] == 0
    assert result["blocked_confirmed_case_preview"] == {
        "title": "Blocked confirmed cases",
        "preview_relative_path": "previews/blocked-confirmed-cases.md",
        "case_count": 1,
    }
    directory = tmp_path / "artifacts/previews"
    index = (directory / "README.md").read_text()
    assert "## Blocked Confirmed Cases" in index
    assert "[Blocked confirmed cases](./blocked-confirmed-cases.md)" in index
    body = (directory / "blocked-confirmed-cases.md").read_text()
    assert body.startswith("# Blocked Confirmed Cases\n")
    assert "Local developer preview only" in body
    assert "triage-case" not in body and "dismissed" not in body
    record = cases[1]["review_record"]
    # Coverage belongs in the card body, leaving the title for case identity.
    assert (
        f"<summary>[high] case-blocked-1 - {record['analysis']['overview']}</summary>"
        in body
    )
    assert (
        "- Verification: `coverage unresolved; static review; checks not applicable`"
        in body
    )
    assert body.count("- Next step: `manual-review`") == 1
    assert record["verification"]["residual_risks"][0] in body
    assert "<summary>Reference patch</summary>" not in body


@pytest.mark.parametrize(
    ("verdict", "headline", "outcome", "field"),
    [
        (
            "confirmed-defect",
            "confirmed security defect",
            "not-scored",
            "not_scored_reason",
        ),
        ("plausible-risk", "plausible security risk", "skipped", "overview"),
    ],
)
def test_unscored_blocked_cases_keep_the_reason_and_full_analysis(
    tmp_path: Path, verdict: str, headline: str, outcome: str, field: str
) -> None:
    overview = "x" * 96 + " beyond summary"
    record = {
        "analysis": {"verdict": verdict, "overview": overview},
        "cvss": {"outcome": outcome, field: "Insufficient impact data"},
    }
    case = {
        "case_id": "case-2",
        "deliverable": False,
        "reason": "Needs review",
        "review_record": record,
    }
    write_repository_draft_pr_previews(
        local_root_path=tmp_path, deliveries=[], case_results=[case]
    )
    body = (tmp_path / "artifacts/previews/blocked-confirmed-cases.md").read_text()
    assert f"<summary>[unscored] case-2 - {'x' * 93}...</summary>" in body
    assert f"- Analysis: `{headline}`" in body
    assert overview in body
    assert f"- Outcome: `{outcome}`" in body
    assert "Insufficient impact data" in body
    assert "- Vector:" not in body and "- Base score:" not in body
    for stage in ("Mitigation", "Verification"):
        assert (
            case["reason"]
            in body.partition(f"<summary>{stage}</summary>")[2].partition("</details>")[
                0
            ]
        )


@pytest.mark.parametrize("extra", ["", "y"])
def test_blocked_reference_patch_is_capped_at_12000_characters(
    tmp_path: Path, extra: str
) -> None:
    record = contract_fixture("review-record-deleted-file.json")
    visible = "+" + "x" * 11_997 + "\n "
    record["mitigation"]["patch_diff"] = visible + extra
    record["verification"].update(coverage="partial", next_step="manual-review")
    write_repository_draft_pr_previews(
        local_root_path=tmp_path,
        deliveries=[],
        case_results=[
            {"case_id": "case-1", "deliverable": False, "review_record": record}
        ],
    )
    body = (tmp_path / "artifacts/previews/blocked-confirmed-cases.md").read_text()
    summaries = [line for line in body.splitlines() if line.startswith("<summary>")]
    assert summaries[1:] == [
        f"<summary>{label}</summary>"
        for label in (
            "Analysis",
            "CVSS",
            "Mitigation",
            "Reference patch",
            "Verification",
        )
    ]
    patch = body.split("```diff\n")[1].split("\n```")[0]
    assert patch.split("\n\n")[0] == visible
    assert ("reference patch truncated" in patch) == bool(extra)
    assert "- Verification: `partial coverage; static review; checks not run`" in body

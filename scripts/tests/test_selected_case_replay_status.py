import json
import sys
from pathlib import Path

import pytest
from scripts.replay import repository_selected_cases as replay


@pytest.mark.asyncio
@pytest.mark.parametrize("failures", [set(), {"a"}, {"a", "b"}])
async def test_replay_reports_failures_and_only_writes_successes(
    tmp_path: Path, monkeypatch, capsys, failures
):
    artifacts = tmp_path / "artifacts"
    (artifacts / "triage").mkdir(parents=True)
    (artifacts / "triage/triage-result.json").write_text(
        json.dumps(
            {
                "status": "completed",
                "metadata": {
                    "triage_mode": "single",
                    "agent_run_count": 1,
                    "batch_size": None,
                },
                "counts": {
                    "input_candidate_count": 2,
                    "case_count": 2,
                    "suppressed_candidate_count": 0,
                },
                "cases": [
                    {
                        "case_id": key,
                        "summary": key,
                        "category": "test",
                        "evidence": [],
                        "anchor_locations": [],
                        "member_candidate_ids": [],
                    }
                    for key in ("a", "b")
                ],
                "suppressed_candidates": [],
            }
        )
    )
    (tmp_path / "input").mkdir()
    (tmp_path / "input/manifest.json").write_text(
        '{"workspace":{"snapshot":"test.tar"}}'
    )
    (tmp_path / "repository-review-input.json").write_text(
        '{"review_intent":{"objective":"audit"}}'
    )
    result = tmp_path / "repository-review-result.json"
    original = json.dumps(
        {
            "case_results": [{"case_id": key, "reason": "old"} for key in ("a", "b")],
            "deletion_review_skipped": False,
        }
    )
    result.write_text(original)
    artifact_result = artifacts / result.name
    artifact_result.write_text(original + "\n")

    async def replay_case(*, case, **kwargs):
        if case.case_id in failures:
            raise RuntimeError("interrupted")
        return {"case_id": case.case_id, "reason": "new"}

    monkeypatch.setattr(replay, "bootstrap_agents_env", lambda: None)
    monkeypatch.setattr(replay, "_replay_one_case", replay_case)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "replay",
            "--run-root",
            str(tmp_path),
            "--run-artifacts-path",
            str(artifacts),
            "--case-id",
            "a",
            "--case-id",
            "b",
            "--no-backup",
        ],
    )
    status = await replay.main()
    out = capsys.readouterr().out
    summary = json.loads(out[out.index("{") :])
    assert {item["case_id"] for item in summary["failed_cases"]} == failures
    if failures == {"a", "b"}:
        assert result.read_text() == original
        assert artifact_result.read_text() == original + "\n"
    else:
        assert result.read_text() == artifact_result.read_text()
        assert [
            item["reason"] for item in json.loads(result.read_text())["case_results"]
        ] == ["old" if key in failures else "new" for key in ("a", "b")]
    assert summary["ok"] is (not failures)
    assert status == (1 if failures else 0)

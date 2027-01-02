import json
import tarfile
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from sec_review_agents.cli.local_direct import run_local_direct_workflow
from sec_review_agents.cli.local_execution import (
    build_local_workflow_request,
    direct_run_for_bundle,
)
from sec_review_agents.execution_archives.bundle import EXECUTION_ARCHIVE_FILENAME
from sec_review_agents.temporal.config import DEFAULT_WORKFLOW_TIMEOUT_SECONDS
from sec_review_agents.workflows.issue.direct import run_issue_review_direct
from sec_review_agents.workflows.issue.single_agent import run_issue_single_agent_direct
from sec_review_agents.workflows.issue.two_stage import run_issue_two_stage_direct
from sec_review_agents.workflows.pull_request.direct import (
    run_pull_request_review_direct,
)
from sec_review_agents.workflows.repository.direct import run_repository_review_direct
from tests.contract_fixtures import contract_fixture


@pytest.mark.parametrize(
    ("workflow", "strategy", "target"),
    [
        ("issue-review", None, run_issue_review_direct),
        ("issue-review", "two-stage", run_issue_two_stage_direct),
        ("issue-review", "single-agent", run_issue_single_agent_direct),
        ("pull-request-review", None, run_pull_request_review_direct),
        ("repository-review", None, run_repository_review_direct),
    ],
)
def test_local_direct_dispatch(local_issue, workflow, strategy, target):
    bundle = replace(local_issue, workflow=workflow, issue_strategy=strategy)
    assert direct_run_for_bundle(bundle) is target


@pytest.mark.parametrize("repository", [False, True])
def test_direct_publishes_result_and_only_units_with_trajectories(
    local_issue, monkeypatch, repository
):
    monkeypatch.setenv("SEC_REVIEW_ARTIFACT_S3_BUCKET", "configured")
    bundle = local_issue
    units = ["review"]
    if repository:
        bundle = replace(
            local_issue,
            workflow="repository-review",
            input=contract_fixture("repository-review-input-full.json")
            | {"input_bundle": local_issue.input["input_bundle"]},
        )
        units = ["case-1", "case-2"]
        (bundle.artifact_root_path / "cases/empty/trajectories").mkdir(parents=True)
    expected = []
    for unit in reversed(units):
        prefix = f"cases/{unit}/" if repository else ""
        relative = f"{prefix}trajectories/0001-analyzer-initial.jsonl"
        path = bundle.artifact_root_path / relative
        path.parent.mkdir(parents=True)
        path.write_text(json.dumps({"id": unit}) + "\n")
        expected.append({"id": unit, "trajectories": [f"artifact-tree/{relative}"]})
    direct = AsyncMock(return_value={"review": "complete"})
    monkeypatch.setattr(
        "sec_review_agents.cli.local_direct.direct_run_for_bundle", lambda _: direct
    )
    assert run_local_direct_workflow(bundle) == {"review": "complete"}
    direct.assert_awaited_once()
    assert direct.await_args is not None
    request = direct.await_args.args[0]
    assert request.run_id == bundle.run_id
    assert request.workflow == bundle.workflow
    assert request.timeout_seconds == DEFAULT_WORKFLOW_TIMEOUT_SECONDS
    archive_path = bundle.artifact_root_path / "published" / EXECUTION_ARCHIVE_FILENAME
    with tarfile.open(archive_path, mode="r:zst") as archive:
        entries = {
            name: json.load(stream)
            for name in archive.getnames()
            if name.endswith((".json", ".jsonl"))
            and (stream := archive.extractfile(name)) is not None
        }
    assert entries["manifest.json"] == {
        "run_id": "run-1",
        "version": 1,
        "result": "result.json",
        "review_units": list(reversed(expected)),
    }
    assert entries["result.json"] == {"review": "complete"}
    for item in expected:
        assert entries[item["trajectories"][0]] == {"id": item["id"]}


@pytest.mark.parametrize("strategy", ["two-stage", "single-agent"])
@pytest.mark.parametrize(
    ("review_intent", "invalid_field"),
    [
        ({"objective": "unknown"}, "review_intent.objective"),
        (
            {"objective": "repair", "test_changes": "unknown"},
            "review_intent.test_changes",
        ),
    ],
)
def test_local_issue_variants_reject_invalid_review_intent(
    local_issue, strategy, review_intent, invalid_field
):
    bundle = replace(
        local_issue,
        issue_strategy=strategy,
        input=local_issue.input | {"review_intent": review_intent},
    )
    with pytest.raises(ValueError, match=invalid_field):
        build_local_workflow_request(bundle, timeout_seconds=60)

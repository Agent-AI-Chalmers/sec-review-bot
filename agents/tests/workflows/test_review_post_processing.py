from dataclasses import replace
from datetime import timedelta
from unittest.mock import AsyncMock

import pytest
from temporalio import workflow
from temporalio.exceptions import ActivityError, ApplicationError

from sec_review_agents.artifacts.reference import (
    ArtifactReference,
    local_artifact_reference,
)
from sec_review_agents.contract_versions import EXECUTION_API_VERSION
from sec_review_agents.execution_archives.bundle import EXECUTION_ARCHIVE_FILENAME
from sec_review_agents.execution_archives.models import ExecutionArchive
from sec_review_agents.execution_archives.publication import (
    ExecutionArchivePublicationRequest,
    publish_execution_archive_activity,
)
from sec_review_agents.review_stages.record import ReviewRecord
from sec_review_agents.workflows.issue import single_agent, two_stage
from sec_review_agents.workflows.issue import workflow as issue
from sec_review_agents.workflows.memory.extraction import (
    MemoryExtractionRequest,
    MemoryExtractionWorkflow,
    memory_extraction_workflow_id,
)
from sec_review_agents.workflows.pull_request import workflow as pull_request
from sec_review_agents.workflows.repository import workflow as repository
from sec_review_agents.workflows.repository_case.result import RepositoryCaseResult
from sec_review_agents.workflows.review_request import (
    ReviewPostProcessingPolicy,
    ReviewWorkflowRequest,
)
from tests.prepared_input_fixtures import (
    prepared_issue_input,
    prepared_pull_request_input,
    prepared_repository_input,
)
from tests.verification_fixtures import skipped_verification_fixture

pytestmark = pytest.mark.asyncio
PUBLIC_RESULT = {"api_version": EXECUTION_API_VERSION}
REMOTE = ArtifactReference(
    uri="s3://sec-review/runs/run-7/artifacts/execution-archive.v1.tar.zst",
    digest=f"sha256:{'a' * 64}",
    media_type="application/tar+zstd",
    size_bytes=42,
)


def _request(name, prepare, root):
    return ReviewWorkflowRequest(
        workflow=name,
        run_id="run-7",
        prepared_input=prepare(artifact_root_path=str(root)),
        timeout_seconds=53,
        runtime_context={},
        post_processing=ReviewPostProcessingPolicy(execution_archive_scheme="s3"),
    )


@pytest.fixture(
    params=[
        (issue.IssueReviewWorkflow, "issue-review", prepared_issue_input),
        (
            pull_request.PullRequestReviewWorkflow,
            "pull-request-review",
            prepared_pull_request_input,
        ),
        (
            repository.RepositoryReviewWorkflow,
            "repository-review",
            prepared_repository_input,
        ),
        (single_agent.IssueSingleAgentWorkflow, "issue-review", prepared_issue_input),
        (two_stage.IssueTwoStageWorkflow, "issue-review", prepared_issue_input),
    ],
    ids=lambda params: params[0].__name__,
)
def review(request, tmp_path):
    review_type, name, prepare = request.param
    return review_type(), _request(name, prepare, tmp_path)


@pytest.fixture
def temporal(monkeypatch):
    publish = AsyncMock()
    start = AsyncMock(return_value=None)
    cases = [
        RepositoryCaseResult(
            case_id="a", deliverable=True, review_record=ReviewRecord()
        ),
        RepositoryCaseResult(
            case_id="b", deliverable=False, review_record=ReviewRecord()
        ),
    ]
    children = AsyncMock(side_effect=[{"scan": "done"}, cases, {"delivery": "done"}])

    async def activity(function, *_args, args=(), schedule_to_close_timeout, **_kwargs):
        if function in (
            issue.verify_issue_activity,
            pull_request.verify_pull_request_activity,
        ):
            return skipped_verification_fixture(reason="Test verification skipped")
        if function in (
            issue.build_issue_review_result_activity,
            pull_request.build_pull_request_review_result_activity,
            repository.build_repository_review_result_activity,
            single_agent.build_issue_single_agent_result_activity,
            two_stage.build_issue_two_stage_result_activity,
        ):
            return PUBLIC_RESULT.copy()
        if function is publish_execution_archive_activity:
            start.assert_not_called()
            return await publish(*args, timeout=schedule_to_close_timeout)
        return {}

    monkeypatch.setattr(workflow, "execute_activity", activity)
    monkeypatch.setattr(workflow, "execute_child_workflow", children)
    monkeypatch.setattr(workflow, "start_child_workflow", start)
    return publish, start, cases


@pytest.mark.parametrize(
    ("scheme", "enabled"), [("s3", True), ("file", True), ("file", False)]
)
async def test_only_published_units_reach_memory(
    review, temporal, tmp_path, scheme, enabled
):
    """Case a has no trajectory. Case b belongs in Memory even without a delivery."""
    instance, request = review
    publish, start, _ = temporal
    request = replace(
        request,
        post_processing=ReviewPostProcessingPolicy(
            memory_processing_enabled=enabled, execution_archive_scheme=scheme
        ),
    )
    if request.workflow == "repository-review":
        units = [
            {
                "unit_id": case,
                "trajectory_root": str(tmp_path / "cases" / case / "trajectories"),
            }
            for case in ("a", "b")
        ]
        included = "b"
        trajectories = tmp_path / "cases" / "b" / "trajectories"
    else:
        trajectories = tmp_path / "trajectories"
        units = [{"unit_id": "review", "trajectory_root": str(trajectories)}]
        included = "review"

    expected = ExecutionArchivePublicationRequest(
        run_id="run-7",
        artifact_root_path=str(tmp_path),
        review_units=units,
        result=PUBLIC_RESULT,
        destination_scheme=scheme,
    )
    if scheme == "file":
        trajectories.mkdir(parents=True)
        (trajectories / "0001-result.jsonl").write_text("{}\n", encoding="utf-8")

        def publish_file(publication, *, timeout):
            assert publication == expected
            return publish_execution_archive_activity(publication)

        publish.side_effect = publish_file
    else:
        publish.return_value = ExecutionArchive(reference=REMOTE, unit_ids=(included,))

    result = await instance.run(request)

    publish.assert_awaited_once_with(expected, timeout=timedelta(seconds=53))
    reference = (
        REMOTE
        if scheme == "s3"
        else local_artifact_reference(
            tmp_path / "published" / EXECUTION_ARCHIVE_FILENAME
        )
    )
    response = {
        "ok": True,
        "result": PUBLIC_RESULT,
        "artifact_storage": {
            "status": "available",
            "artifact": {"kind": "execution_archive", **reference.as_dict()},
        },
    }
    if isinstance(
        instance,
        (single_agent.IssueSingleAgentWorkflow, two_stage.IssueTwoStageWorkflow),
    ):
        start.assert_not_called()
        assert result == response
        return

    extractions = []
    if enabled:
        start.assert_awaited_once()
        assert start.await_args.args == (
            MemoryExtractionWorkflow.run,
            MemoryExtractionRequest(
                source_workflow=request.workflow,
                run_id="run-7",
                execution_archive=reference,
                unit_id=included,
                timeout_seconds=53,
            ),
        )
        extraction_id = memory_extraction_workflow_id(
            execution_archive_digest=reference.digest, unit_id=included
        )
        assert start.await_args.kwargs["id"] == extraction_id
        extractions.append(
            {"unit_id": included, "workflow_id": extraction_id, "status": "started"}
        )
    else:
        start.assert_not_called()
    assert result == {**response, "memory_processing": {"extractions": extractions}}


async def test_repository_without_cases_still_publishes_the_run(temporal, tmp_path):
    publish, start, cases = temporal
    cases.clear()
    publish.return_value = ExecutionArchive(reference=REMOTE, unit_ids=())
    result = await repository.RepositoryReviewWorkflow().run(
        _request("repository-review", prepared_repository_input, tmp_path)
    )
    publish.assert_awaited_once_with(
        ExecutionArchivePublicationRequest(
            run_id="run-7",
            artifact_root_path=str(tmp_path),
            review_units=[],
            result=PUBLIC_RESULT,
            destination_scheme="s3",
        ),
        timeout=timedelta(seconds=53),
    )
    assert result["memory_processing"] is None
    assert result["artifact_storage"] == {
        "status": "available",
        "artifact": {"kind": "execution_archive", **REMOTE.as_dict()},
    }
    start.assert_not_called()


@pytest.mark.parametrize(
    "invalid", [False, True], ids=["storage-failure", "invalid-publication"]
)
async def test_failed_publication_stops_the_review_before_memory(
    review, temporal, invalid
):
    instance, request = review
    publish, start, _ = temporal
    if invalid:
        failure = ActivityError(
            "Publication failed",
            scheduled_event_id=1,
            started_event_id=2,
            identity="test-worker",
            activity_type="publish_execution_archive_activity",
            activity_id="publication",
            retry_state=None,
        )
        failure.__cause__ = ApplicationError(
            "Invalid publication", type="ARTIFACT_REFERENCE_INVALID", non_retryable=True
        )
    else:
        failure = RuntimeError("storage unavailable")
    publish.side_effect = failure
    with pytest.raises(type(failure)) as caught:
        await instance.run(request)
    assert caught.value is failure
    start.assert_not_called()

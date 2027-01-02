import asyncio
import uuid
from dataclasses import replace
from datetime import timedelta
from unittest.mock import AsyncMock, Mock

import pytest
from temporalio import workflow
from temporalio.exceptions import WorkflowAlreadyStartedError
from temporalio.worker import Worker

from sec_review_agents.artifacts.reference import ArtifactReference
from sec_review_agents.cli import local_temporal
from sec_review_agents.cli.local_execution import (
    local_workflow_id,
    temporal_run_for_bundle,
)
from sec_review_agents.execution_archives.models import ExecutionArchive
from sec_review_agents.workflows.issue.single_agent import IssueSingleAgentWorkflow
from sec_review_agents.workflows.issue.two_stage import IssueTwoStageWorkflow
from sec_review_agents.workflows.issue.workflow import IssueReviewWorkflow
from sec_review_agents.workflows.pull_request.workflow import PullRequestReviewWorkflow
from sec_review_agents.workflows.repository.workflow import RepositoryReviewWorkflow
from sec_review_agents.workflows.result import ReviewWorkflowSuccess
from sec_review_agents.workflows.review_request import ReviewWorkflowRequest
from tests.temporal_test_utils import temporal_time_skipping_environment


@pytest.mark.parametrize(
    ("name", "strategy", "target", "workflow_id"),
    [
        ("issue-review", "default", IssueReviewWorkflow.run, "run-1"),
        ("issue-review", "two-stage", IssueTwoStageWorkflow.run, "run-1:two-stage"),
        (
            "issue-review",
            "single-agent",
            IssueSingleAgentWorkflow.run,
            "run-1:single-agent",
        ),
        ("pull-request-review", None, PullRequestReviewWorkflow.run, "run-1"),
        ("repository-review", None, RepositoryReviewWorkflow.run, "run-1"),
    ],
)
def test_temporal_dispatch_and_workflow_identity(
    local_issue, name, strategy, target, workflow_id
):
    bundle = replace(local_issue, workflow=name, issue_strategy=strategy)
    assert temporal_run_for_bundle(bundle) is target
    assert local_workflow_id(bundle) == workflow_id


@pytest.fixture
def connect(monkeypatch):
    monkeypatch.setenv("TEMPORAL_ADDRESS", "local:7233")
    monkeypatch.setenv("TEMPORAL_NAMESPACE", "tests")
    monkeypatch.setenv("TEMPORAL_EXECUTION_TASK_QUEUE", "probe")
    monkeypatch.setenv("TEMPORAL_WORKFLOW_TIMEOUT_SECONDS", "123")
    client = Mock(start_workflow=AsyncMock())
    connect = AsyncMock(return_value=client)
    monkeypatch.setattr(local_temporal, "connect_temporal_client", connect)
    return connect


def test_invalid_temporal_timeout_exits_before_connecting(
    local_issue, monkeypatch, connect
):
    monkeypatch.setenv("TEMPORAL_WORKFLOW_TIMEOUT_SECONDS", "invalid")
    with pytest.raises(SystemExit, match="TEMPORAL_WORKFLOW_TIMEOUT_SECONDS"):
        local_temporal.run_local_temporal_workflow(local_issue)
    connect.assert_not_awaited()


def test_duplicate_submission_reattaches_to_the_strategy_specific_run(
    local_issue, connect
):
    bundle = replace(local_issue, issue_strategy="single-agent")
    client = connect.return_value
    workflow_id = "run-1:single-agent"
    client.start_workflow.side_effect = WorkflowAlreadyStartedError(
        workflow_id, "IssueSingleAgentWorkflow"
    )
    result = AsyncMock(return_value={"ok": True, "result": {"id": "existing"}})
    client.get_workflow_handle.return_value.result = result
    assert local_temporal.run_local_temporal_workflow(bundle) == {"id": "existing"}
    connect.assert_awaited_once_with(address="local:7233", namespace="tests")
    client.start_workflow.assert_awaited_once()
    args, options = client.start_workflow.await_args
    target, request = args
    assert target is IssueSingleAgentWorkflow.run
    assert request.run_id == "run-1"
    assert request.timeout_seconds == 123
    assert options == {
        "task_queue": "probe",
        "id": workflow_id,
        "execution_timeout": timedelta(seconds=123),
        "memo": {
            "workflow": "issue-review",
            "local": True,
            "issue_strategy": "single-agent",
        },
    }
    client.get_workflow_handle.assert_called_once_with(workflow_id)
    result.assert_awaited_once()


@pytest.mark.parametrize(
    ("response", "reason"),
    [
        (None, "non-object"),
        ({"ok": 1, "result": {}}, "invalid execution"),
        ({"ok": True, "result": []}, "invalid execution"),
        ({"ok": False, "error": {"code": "FAILED_RUN"}}, "FAILED_RUN"),
    ],
)
def test_local_temporal_distinguishes_malformed_and_failed_results(
    local_issue, connect, response, reason
):
    client = connect.return_value
    client.start_workflow.return_value = Mock(result=AsyncMock(return_value=response))
    with pytest.raises(RuntimeError, match=reason):
        local_temporal.run_local_temporal_workflow(local_issue)
    client.get_workflow_handle.assert_not_called()


@workflow.defn(name="IssueReviewWorkflow", sandboxed=False)
class LocalRuntimeProbe:
    @workflow.run
    async def run(self, request: ReviewWorkflowRequest) -> ReviewWorkflowSuccess:
        archive = ExecutionArchive(
            reference=ArtifactReference(
                uri="file:///tmp/local-runtime/execution-archive.v1.tar.zst",
                digest=f"sha256:{'a' * 64}",
                media_type="application/tar+zstd",
                size_bytes=42,
            ),
            unit_ids=(),
        )
        return {
            "ok": True,
            "result": {"runtime_context": dict(request.runtime_context)},
            "memory_processing": None,
            "artifact_storage": archive.to_artifact_storage(),
        }


@pytest.mark.asyncio
async def test_local_temporal_delivers_image_and_workspace_overrides(
    local_issue, monkeypatch
) -> None:
    """Removing the public override channel must preserve local Temporal evaluation."""
    bundle = replace(
        local_issue,
        runtime_config={
            "workspace_image": "evaluation:latest",
            "workspace_path": "/app/evaluation",
        },
    )
    monkeypatch.setenv("EXECUTION_ALLOW_WORKSPACE_IMAGE_OVERRIDE", "true")
    queue = f"local-runtime-{uuid.uuid4()}"
    monkeypatch.setenv("TEMPORAL_EXECUTION_TASK_QUEUE", queue)
    async with temporal_time_skipping_environment() as env:

        async def connect(**kwargs):
            return env.client

        monkeypatch.setattr(local_temporal, "connect_temporal_client", connect)
        async with Worker(env.client, task_queue=queue, workflows=[LocalRuntimeProbe]):
            result = await asyncio.wait_for(
                local_temporal._run_local_temporal_workflow(bundle), timeout=15
            )
    assert result == {
        "runtime_context": {
            "workspace_image": "evaluation:latest",
            "workspace_path": "/app/evaluation",
        }
    }

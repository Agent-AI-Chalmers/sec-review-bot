import logging
from unittest.mock import AsyncMock, call

import pytest
from temporalio import workflow
from temporalio.common import WorkflowIDReusePolicy
from temporalio.exceptions import WorkflowAlreadyStartedError

from sec_review_agents.artifacts.reference import ArtifactReference
from sec_review_agents.temporal.config import DEFAULT_MEMORY_EXTRACTION_TASK_QUEUE
from sec_review_agents.workflows.memory.extraction import (
    MemoryExtractionRequest,
    MemoryExtractionWorkflow,
    memory_extraction_workflow_id,
)
from sec_review_agents.workflows.memory.scheduling import schedule_memory_extractions

ARCHIVE = ArtifactReference(
    uri="s3://sec-review/runs/run-1/artifacts/execution-archive.v1.tar.zst",
    digest=f"sha256:{'a' * 64}",
    media_type="application/tar+zstd",
    size_bytes=42,
)


@pytest.mark.asyncio
async def test_extraction_starts_are_independent_and_identified_by_the_published_unit(
    monkeypatch, caplog
):
    units = ["failed", "duplicate", "accepted"]
    ids = [
        memory_extraction_workflow_id(
            execution_archive_digest=ARCHIVE.digest, unit_id=unit
        )
        for unit in units
    ]
    start = AsyncMock(
        side_effect=[
            RuntimeError("queue unavailable"),
            WorkflowAlreadyStartedError(ids[1], "MemoryExtractionWorkflow"),
            None,
        ]
    )
    monkeypatch.setattr(workflow, "start_child_workflow", start)
    monkeypatch.setattr(workflow, "logger", logging.getLogger(__name__))

    result = await schedule_memory_extractions(
        source_workflow="repository-review",
        run_id="run-1",
        execution_archive=ARCHIVE,
        unit_ids=units,
        timeout_seconds=37,
        enabled=True,
    )

    assert start.await_args_list == [
        call(
            MemoryExtractionWorkflow.run,
            MemoryExtractionRequest(
                source_workflow="repository-review",
                run_id="run-1",
                unit_id=unit,
                execution_archive=ARCHIVE,
                timeout_seconds=37,
            ),
            id=workflow_id,
            task_queue=DEFAULT_MEMORY_EXTRACTION_TASK_QUEUE,
            parent_close_policy=workflow.ParentClosePolicy.ABANDON,
            id_reuse_policy=WorkflowIDReusePolicy.REJECT_DUPLICATE,
        )
        for unit, workflow_id in zip(units, ids, strict=True)
    ]
    assert result == [
        {
            "unit_id": "failed",
            "workflow_id": ids[0],
            "status": "start_failed",
            "error_code": "MEMORY_EXTRACTION_START_FAILED",
        },
        {"unit_id": "duplicate", "workflow_id": ids[1], "status": "already_started"},
        {"unit_id": "accepted", "workflow_id": ids[2], "status": "started"},
    ]
    assert ids[0] in caplog.text
    assert "queue unavailable" in caplog.text


@pytest.mark.asyncio
async def test_disabled_scheduling_does_not_start_children(monkeypatch):
    start = AsyncMock()
    monkeypatch.setattr(workflow, "start_child_workflow", start)
    assert (
        await schedule_memory_extractions(
            source_workflow="issue-review",
            run_id="run-1",
            execution_archive=ARCHIVE,
            unit_ids=["review"],
            timeout_seconds=30,
            enabled=False,
        )
        == []
    )
    start.assert_not_called()

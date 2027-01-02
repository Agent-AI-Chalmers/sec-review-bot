from datetime import timedelta
from unittest.mock import Mock, patch

import pytest
from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.worker import Worker

from sec_review_agents.artifacts.reference import ArtifactReference
from sec_review_agents.temporal.activity_heartbeat import ActivityHeartbeatInterceptor
from sec_review_agents.workflows.memory.extraction import (
    MemoryExtractionPreparationResult,
    MemoryExtractionRequest,
    prepare_memory_extraction_activity,
)
from tests.temporal_test_utils import (
    hold_requests_until_heartbeat,
    temporal_time_skipping_environment,
)


@workflow.defn(sandboxed=False)
class ExtractionIoWorkflow:
    @workflow.run
    async def run(self, heartbeat: bool) -> MemoryExtractionPreparationResult:
        return await workflow.execute_activity(
            prepare_memory_extraction_activity,
            MemoryExtractionRequest(
                run_id="probe",
                source_workflow="issue-review",
                unit_id="unit",
                execution_archive=ArtifactReference(
                    uri="s3://sec-review/archive",
                    media_type="application/tar+zstd",
                    digest="sha256:" + "0" * 64,
                    size_bytes=1,
                ),
                timeout_seconds=10,
            ),
            schedule_to_close_timeout=timedelta(seconds=10),
            heartbeat_timeout=timedelta(seconds=1) if heartbeat else None,
            retry_policy=RetryPolicy(maximum_attempts=1),
        )


@pytest.mark.asyncio
async def test_slow_successful_extraction_io_keeps_heartbeats_running():
    """Recovery must keep sending heartbeats through both Catalog and S3 calls."""
    catalog = Mock()
    registration = {
        "extraction_id": "probe",
        "source_workflow": "issue-review",
        "source_run_id": "probe",
        "source_unit_id": "unit",
        "execution_archive_digest": "sha256:" + "0" * 64,
        "trajectory_reference": {
            "uri": "s3://sec-review/trajectory",
            "media_type": "application/tar+zstd",
            "digest": "sha256:" + "1" * 64,
            "size_bytes": 1,
        },
        "observations": [],
    }
    catalog.list_extraction_publications.return_value = [
        {
            "status": "selected",
            "intent": {"registration": registration, "summary": "Recovered"},
        }
    ]
    catalog.confirm_extraction_publication.return_value = None
    with (
        patch(
            "sec_review_agents.features.memory_processing_enabled", return_value=True
        ),
        patch(
            "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
            return_value=catalog,
        ),
        patch(
            "sec_review_agents.artifacts.s3_adapter.s3_artifact_exists",
            return_value=True,
        ) as artifact_exists,
    ):
        async with (
            temporal_time_skipping_environment() as env,
            Worker(
                env.client,
                task_queue="extraction-io",
                workflows=[ExtractionIoWorkflow],
                activities=[prepare_memory_extraction_activity],
                interceptors=[ActivityHeartbeatInterceptor()],
                max_heartbeat_throttle_interval=timedelta(milliseconds=50),
            ),
        ):
            for enabled in [False, True]:
                workflow_id = f"probe-{enabled}"
                if enabled:
                    hold_requests_until_heartbeat(
                        env.client.get_workflow_handle(workflow_id),
                        catalog.list_extraction_publications,
                        artifact_exists,
                        catalog.confirm_extraction_publication,
                    )
                result = await env.client.execute_workflow(
                    ExtractionIoWorkflow.run,
                    enabled,
                    id=workflow_id,
                    task_queue="extraction-io",
                )
                assert result.kind == "prepared"
                assert result.registration_payload is not None
                assert result.registration_payload.summary == "Recovered"

    assert catalog.list_extraction_publications.call_count == 2
    assert artifact_exists.call_count == 2
    assert catalog.confirm_extraction_publication.call_count == 2

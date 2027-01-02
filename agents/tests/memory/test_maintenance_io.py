import asyncio
import threading
from datetime import timedelta
from unittest.mock import Mock

import pytest
from temporalio import workflow
from temporalio.common import RetryPolicy
from temporalio.worker import Worker

from sec_review_agents.memory.coordinated_maintenance import (
    prepare_coordinated_memory_learning,
    prepare_coordinated_memory_reorganization,
)
from sec_review_agents.runtime.blocking_io import run_blocking_io
from sec_review_agents.temporal.activity_heartbeat import ActivityHeartbeatInterceptor
from sec_review_agents.workflows.memory.maintenance import (
    MemoryMaintenancePreparationResult,
    MemoryMaintenanceRequest,
    prepare_memory_maintenance_activity,
)
from tests.temporal_test_utils import (
    hold_requests_until_heartbeat,
    temporal_time_skipping_environment,
)


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["learning", "reorganization"])
async def test_catalog_preparation_keeps_event_loop_available(mode):
    """Slow successful Catalog calls must leave the heartbeat sender runnable."""
    entered = threading.Event()
    release = threading.Event()

    def recover(*args, **kwargs):
        entered.set()
        assert release.wait(timeout=2)
        return []

    catalog = Mock()
    catalog.list_version_publications.side_effect = recover
    catalog.get_learning_input.return_value = None
    catalog.get_memory_tree.return_value = {"version": 0}
    if mode == "learning":
        operation = prepare_coordinated_memory_learning(
            catalog_client=catalog, operation_id="test", batch_size=1
        )
    else:
        operation = prepare_coordinated_memory_reorganization(
            catalog_client=catalog, operation_id="test"
        )
    task = asyncio.create_task(operation)
    try:
        async with asyncio.timeout(1):
            while not entered.is_set():
                await asyncio.sleep(0.001)
        assert not task.done()
    finally:
        release.set()
        await task


@pytest.mark.asyncio
async def test_cancelled_io_finishes_before_owner_cleans_temporary_files(tmp_path):
    """Cancelling a thread await must not delete files still used by S3 work."""
    entered = threading.Event()
    release = threading.Event()
    artifact = tmp_path / "artifact"
    artifact.write_text("payload")

    def publish():
        entered.set()
        assert release.wait(timeout=2)
        assert artifact.read_text() == "payload"

    async def owner():
        try:
            await run_blocking_io(publish)
        finally:
            artifact.unlink()

    task = asyncio.create_task(owner())
    try:
        async with asyncio.timeout(1):
            while not entered.is_set():
                await asyncio.sleep(0.001)
        task.cancel()
        await asyncio.sleep(0)
        assert artifact.exists()
        assert not task.done()
    finally:
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert not artifact.exists()


@workflow.defn(sandboxed=False)
class SlowCatalogMaintenanceWorkflow:
    @workflow.run
    async def run(self) -> MemoryMaintenancePreparationResult:
        return await workflow.execute_activity(
            prepare_memory_maintenance_activity,
            MemoryMaintenanceRequest(timeout_seconds=10),
            schedule_to_close_timeout=timedelta(seconds=10),
            heartbeat_timeout=timedelta(seconds=1),
            retry_policy=RetryPolicy(maximum_attempts=1),
        )


@pytest.mark.asyncio
async def test_slow_catalog_requests_do_not_timeout_maintenance(monkeypatch):
    """Each Catalog call must let the worker send a heartbeat before returning."""
    catalog = Mock()

    catalog.get_memory_tree_automation.return_value = {"state": "running"}
    catalog.list_version_publications.return_value = []
    catalog.get_learning_input.return_value = None
    monkeypatch.setattr(
        "sec_review_agents.features.memory_processing_enabled", lambda: True
    )
    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        lambda: catalog,
    )
    async with (
        temporal_time_skipping_environment() as env,
        Worker(
            env.client,
            task_queue="slow-maintenance-catalog",
            workflows=[SlowCatalogMaintenanceWorkflow],
            activities=[prepare_memory_maintenance_activity],
            interceptors=[ActivityHeartbeatInterceptor()],
            max_heartbeat_throttle_interval=timedelta(milliseconds=50),
        ),
    ):
        hold_requests_until_heartbeat(
            env.client.get_workflow_handle("slow-maintenance-catalog"),
            catalog.get_memory_tree_automation,
            catalog.list_version_publications,
            catalog.get_learning_input,
        )
        result = await env.client.execute_workflow(
            SlowCatalogMaintenanceWorkflow.run,
            id="slow-maintenance-catalog",
            task_queue="slow-maintenance-catalog",
        )
    assert result.kind == "complete"
    assert result.summary == "No pending memory observations selected."
    assert catalog.get_memory_tree_automation.call_count == 1
    assert catalog.list_version_publications.call_count == 1
    assert catalog.get_learning_input.call_count == 1

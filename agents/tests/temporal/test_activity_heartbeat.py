import asyncio
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from temporalio.worker import ActivityInboundInterceptor, ExecuteActivityInput

from sec_review_agents.temporal import activity_heartbeat as heartbeat_module


@pytest.mark.asyncio
async def test_heartbeats_continue_during_cleanup_and_stop_with_activity(monkeypatch):
    cleanup_started = asyncio.Event()
    cleanup_heartbeat = asyncio.Event()
    release_cleanup = asyncio.Event()
    started = asyncio.Event()

    async def operation() -> None:
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            cleanup_started.set()
            await release_cleanup.wait()

    async def execute(_input):
        await operation()

    def beat() -> None:
        if cleanup_started.is_set():
            cleanup_heartbeat.set()

    heartbeat = Mock(side_effect=beat)
    monkeypatch.setattr(
        heartbeat_module,
        "ACTIVITY_HEARTBEAT_INTERVAL",
        timedelta(milliseconds=5),
    )
    monkeypatch.setattr(
        heartbeat_module.activity,
        "info",
        lambda: SimpleNamespace(heartbeat_timeout=timedelta(seconds=1)),
    )
    monkeypatch.setattr(heartbeat_module.activity, "heartbeat", heartbeat)
    downstream = Mock(spec=ActivityInboundInterceptor)
    downstream.execute_activity = AsyncMock(side_effect=execute)
    interceptor = heartbeat_module.ActivityHeartbeatInterceptor().intercept_activity(
        downstream
    )
    task = asyncio.create_task(
        interceptor.execute_activity(
            ExecuteActivityInput(fn=operation, args=[], executor=None, headers={})
        )
    )
    try:
        await asyncio.wait_for(started.wait(), timeout=1)
        assert heartbeat.call_count >= 1
        task.cancel()
        await asyncio.wait_for(cleanup_heartbeat.wait(), timeout=1)
    finally:
        release_cleanup.set()
        with pytest.raises(asyncio.CancelledError):
            await task

    count_after_completion = heartbeat.call_count
    await asyncio.sleep(0.02)
    assert heartbeat.call_count == count_after_completion


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["sync", "async_without_timeout"])
async def test_unconfigured_or_synchronous_activity_is_not_heartbeated(
    monkeypatch, kind
):
    def sync_operation():
        return "done"

    async def async_operation():
        return "done"

    heartbeat = Mock()
    monkeypatch.setattr(heartbeat_module.activity, "heartbeat", heartbeat)
    monkeypatch.setattr(
        heartbeat_module.activity,
        "info",
        lambda: SimpleNamespace(
            heartbeat_timeout=timedelta(seconds=1) if kind == "sync" else None
        ),
    )
    downstream = Mock(spec=ActivityInboundInterceptor)
    downstream.execute_activity = AsyncMock(return_value="done")
    interceptor = heartbeat_module.ActivityHeartbeatInterceptor().intercept_activity(
        downstream
    )
    result = await interceptor.execute_activity(
        ExecuteActivityInput(
            fn=sync_operation if kind == "sync" else async_operation,
            args=[],
            executor=None,
            headers={},
        )
    )
    assert result == "done"
    heartbeat.assert_not_called()


@pytest.mark.asyncio
async def test_activity_error_is_preserved_and_sender_is_stopped(monkeypatch):
    async def operation():
        raise ValueError("activity failed")

    async def execute(_input):
        return await operation()

    heartbeat = Mock()
    monkeypatch.setattr(heartbeat_module.activity, "heartbeat", heartbeat)
    monkeypatch.setattr(
        heartbeat_module.activity,
        "info",
        lambda: SimpleNamespace(heartbeat_timeout=timedelta(seconds=1)),
    )
    downstream = Mock(spec=ActivityInboundInterceptor)
    downstream.execute_activity = AsyncMock(side_effect=execute)
    interceptor = heartbeat_module.ActivityHeartbeatInterceptor().intercept_activity(
        downstream
    )
    with pytest.raises(ValueError, match="activity failed"):
        await interceptor.execute_activity(
            ExecuteActivityInput(fn=operation, args=[], executor=None, headers={})
        )
    count_after_completion = heartbeat.call_count
    await asyncio.sleep(0.02)
    assert heartbeat.call_count == count_after_completion

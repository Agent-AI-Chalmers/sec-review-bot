import asyncio
import threading
from unittest.mock import Mock

import pytest
from deepagents.backends.protocol import ExecuteResponse

from sec_review_agents.mcp.resolver import (
    _AGENT_MCP_CONNECTIONS,
    resolve_agent_mcp_connections,
)
from tests.mcp.docker_workspace import docker_backend


@pytest.mark.asyncio
@pytest.mark.parametrize("tool", ["codegraph", "playwright"])
async def test_mcp_connections_resolve_declared_tool(monkeypatch, tool) -> None:
    monkeypatch.setenv("AGENT_MCP_ENABLED", "true")
    backend = object()
    builder = Mock(return_value={tool: {"command": "test-server"}})
    monkeypatch.setitem(_AGENT_MCP_CONNECTIONS, tool, builder)

    connections = await resolve_agent_mcp_connections((tool,), backend)

    assert connections == {tool: {"command": "test-server"}}
    builder.assert_called_once_with(backend)


@pytest.mark.asyncio
async def test_mcp_connections_global_disable_skips_resolution(monkeypatch) -> None:
    monkeypatch.setenv("AGENT_MCP_ENABLED", "false")
    builder = Mock(return_value={})
    monkeypatch.setitem(_AGENT_MCP_CONNECTIONS, "codegraph", builder)

    connections = await resolve_agent_mcp_connections(("codegraph",), object())

    assert connections == {}
    builder.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize("enabled", ["true", "false"])
async def test_mcp_connections_reject_unknown_tool(monkeypatch, enabled) -> None:
    monkeypatch.setenv("AGENT_MCP_ENABLED", enabled)
    with pytest.raises(ValueError, match="Unknown agent MCP tool: osv"):
        await resolve_agent_mcp_connections(("osv", "codegraph"), object())


@pytest.mark.asyncio
async def test_mcp_connection_preparation_does_not_block_the_event_loop(
    monkeypatch,
) -> None:
    """Both commands must let the event loop service heartbeats while they run."""
    monkeypatch.setenv("AGENT_MCP_ENABLED", "true")
    backend = docker_backend()
    loop = asyncio.get_running_loop()

    def execute(command, *, timeout=None):
        heartbeat = threading.Event()
        loop.call_soon_threadsafe(heartbeat.set)
        assert heartbeat.wait(5), "MCP preparation blocked the event loop"
        return ExecuteResponse(output="unavailable", exit_code=1)

    monkeypatch.setattr(backend.container, "ensure_started", lambda: None)
    run = Mock(side_effect=execute)
    monkeypatch.setattr(backend, "execute", run)

    connections = await resolve_agent_mcp_connections(
        ("codegraph", "playwright"), backend
    )

    assert connections == {}
    assert run.call_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("fails", [False, True])
async def test_cancellation_waits_for_worker_completion(monkeypatch, fails):
    """Repeated cancellation must not abandon a worker using backend resources.

    A worker failure during cancellation must not replace CancelledError.
    """
    monkeypatch.setenv("AGENT_MCP_ENABLED", "true")
    backend = docker_backend()
    started, release, finished = [threading.Event() for _ in range(3)]

    def execute(command, *, timeout=None):
        started.set()
        try:
            assert release.wait(5)
            if fails:
                raise RuntimeError("preparation failed")
            return ExecuteResponse(output="unavailable", exit_code=1)
        finally:
            finished.set()

    monkeypatch.setattr(backend.container, "ensure_started", lambda: None)
    monkeypatch.setattr(backend, "execute", execute)
    task = asyncio.create_task(resolve_agent_mcp_connections(("codegraph",), backend))
    try:
        assert await asyncio.to_thread(started.wait, 5)
        task.cancel()
        await asyncio.sleep(0)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert finished.is_set()


@pytest.mark.asyncio
async def test_preparations_run_concurrently_in_declaration_order(monkeypatch):
    monkeypatch.setenv("AGENT_MCP_ENABLED", "true")
    barrier = threading.Barrier(2, timeout=5)

    def builder(name):
        def build(backend):
            barrier.wait()
            return {name: {"command": "test-server"}}

        return build

    for name in ("codegraph", "playwright"):
        monkeypatch.setitem(_AGENT_MCP_CONNECTIONS, name, builder(name))
    result = await resolve_agent_mcp_connections(("playwright", "codegraph"), object())
    assert list(result) == ["playwright", "codegraph"]


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True])
async def test_failure_joins_sibling_worker_before_returning(monkeypatch, cancel):
    """A failed preparation must join siblings before backend teardown can start.

    Repeated cancellation during that wait must preserve ownership of workers
    and take precedence over the original preparation failure.
    """
    monkeypatch.setenv("AGENT_MCP_ENABLED", "true")
    started, release, finished = [threading.Event() for _ in range(3)]
    failed = asyncio.Event()
    loop = asyncio.get_running_loop()

    def failing(backend):
        assert started.wait(5)
        loop.call_soon_threadsafe(failed.set)
        raise RuntimeError("prepare failed")

    def sibling(backend):
        started.set()
        try:
            assert release.wait(5)
            return {}
        finally:
            finished.set()

    monkeypatch.setitem(_AGENT_MCP_CONNECTIONS, "codegraph", failing)
    monkeypatch.setitem(_AGENT_MCP_CONNECTIONS, "playwright", sibling)
    task = asyncio.create_task(
        resolve_agent_mcp_connections(("codegraph", "playwright"), object())
    )
    try:
        await asyncio.wait_for(failed.wait(), timeout=5)
        await asyncio.sleep(0)
        assert not task.done()
        if cancel:
            task.cancel()
            await asyncio.sleep(0)
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done()
    finally:
        release.set()
    expected = asyncio.CancelledError if cancel else RuntimeError
    with pytest.raises(expected):
        await task
    assert finished.is_set()

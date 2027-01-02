import asyncio
import os
import socket
import sys
from contextlib import asynccontextmanager
from copy import deepcopy
from pathlib import Path
from textwrap import dedent
from unittest.mock import patch
from uuid import uuid4

import pytest
from langchain_core.messages import ToolMessage
from langchain_core.tools import BaseTool
from mcp import MCPError

from sec_review_agents.mcp.client import managed_mcp_tools_async

pytestmark = pytest.mark.asyncio


def _stdio(**options):
    return {
        "command": sys.executable,
        "args": [str(Path(__file__).parent / "fixtures/request_server.py")],
        **options,
    }


async def _call(tool: BaseTool) -> ToolMessage:
    call_id = str(uuid4())
    result = await tool.ainvoke(
        {"type": "tool_call", "id": call_id, "name": tool.name, "args": {}}
    )
    assert isinstance(result, ToolMessage)
    assert result.tool_call_id == call_id
    return result


@pytest.mark.parametrize("connections", [None, {}])
async def test_empty_connections_do_not_connect(connections):
    with patch("fastmcp.client.group.ClientGroup.from_config") as group:
        async with managed_mcp_tools_async(connections) as tools:
            assert tools == []
    group.assert_not_called()


@pytest.mark.parametrize(
    "seconds,milliseconds", [(None, 300_000), ("1", 1_000), ("7", 7_000)]
)
async def test_client_configuration_respects_server_timeouts_and_owns_stdio_lifetime(
    monkeypatch, seconds, milliseconds
):
    if seconds is None:
        monkeypatch.delenv("AGENT_MCP_REQUEST_TIMEOUT_SECONDS", raising=False)
    else:
        monkeypatch.setenv("AGENT_MCP_REQUEST_TIMEOUT_SECONDS", seconds)
    connections = {
        "local": _stdio(keep_alive=True, mode="legacy"),
        "remote": {
            "url": "http://127.0.0.1:1/mcp",
            "transport": "http",
            "mode": "auto",
        },
        "custom": _stdio(timeout=12_000),
    }
    original = deepcopy(connections)
    failure = RuntimeError("stop before opening transports")
    with (
        patch(
            "fastmcp.client.group.ClientGroup.from_config", side_effect=failure
        ) as group,
        pytest.raises(RuntimeError) as raised,
    ):
        async with managed_mcp_tools_async(connections):
            pytest.fail("Cannot list tools before connection setup")
    assert raised.value is failure
    assert connections == original
    group.assert_called_once_with(
        {
            "mcpServers": {
                "local": {
                    **original["local"],
                    "keep_alive": False,
                    "timeout": milliseconds,
                },
                "remote": {**original["remote"], "timeout": milliseconds},
                "custom": {**original["custom"], "keep_alive": False},
            }
        }
    )


async def test_invalid_timeout_fails_before_connecting(monkeypatch):
    monkeypatch.setenv("AGENT_MCP_REQUEST_TIMEOUT_SECONDS", "0")
    with (
        patch("fastmcp.client.group.ClientGroup.from_config") as group,
        pytest.raises(ValueError, match="AGENT_MCP_REQUEST_TIMEOUT_SECONDS"),
    ):
        async with managed_mcp_tools_async({"probe": _stdio()}):
            pytest.fail("invalid timeout")
    group.assert_not_called()


@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_tool_timeout_returns_error_and_preserves_session(monkeypatch, mode):
    """A stalled tool must not hang the agent or reset another tool's server state."""
    monkeypatch.setenv("AGENT_MCP_REQUEST_TIMEOUT_SECONDS", "3")
    async with managed_mcp_tools_async({"probe": _stdio(mode=mode)}) as tools:
        by_name = {tool.name: tool for tool in tools}
        assert (await _call(by_name["probe_count"])).text == "1"
        async with asyncio.timeout(10):
            result = await _call(by_name["probe_stall"])
        assert result.status == "error"
        assert "timed out" in result.text.lower()
        assert "repeat" in result.text.lower()
        second = await _call(by_name["probe_count"])
        assert (second.status, second.text) == ("success", "2")


async def test_disconnected_stdio_server_returns_tool_error(monkeypatch):
    monkeypatch.setenv("AGENT_MCP_REQUEST_TIMEOUT_SECONDS", "10")
    async with managed_mcp_tools_async({"probe": _stdio()}) as tools:
        tool = next(tool for tool in tools if tool.name == "probe_disconnect")
        assert (await _call(tool)).status == "error"


async def test_servers_keep_independent_sessions_and_tool_names():
    connection = _stdio()
    async with managed_mcp_tools_async(
        {"first": connection, "second": connection}
    ) as tools:
        by_name = {tool.name: tool for tool in tools}
        for name, expected in [
            ("first_count", "1"),
            ("second_count", "1"),
            ("first_count", "2"),
        ]:
            assert (await _call(by_name[name])).text == expected


async def test_cancelling_a_call_does_not_become_a_tool_error(monkeypatch, tmp_path):
    monkeypatch.setenv("AGENT_MCP_REQUEST_TIMEOUT_SECONDS", "20")
    lifecycle = tmp_path / "session.log"
    connection = _stdio(env={"MCP_TEST_LIFECYCLE_PATH": str(lifecycle)})
    async with managed_mcp_tools_async({"probe": connection}) as tools:
        stall = next(tool for tool in tools if tool.name == "probe_stall")
        async with asyncio.TaskGroup() as group:
            task = group.create_task(stall.ainvoke({}))
            # Cancellation must interrupt an in-flight request, even on a slow client.
            async with asyncio.timeout(5):
                while "stall" not in lifecycle.read_text().splitlines():
                    await asyncio.sleep(0.01)
            task.cancel()
        assert task.cancelled()
    pid = int(lifecycle.read_text().splitlines()[0])
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


async def test_later_connection_failure_closes_an_open_session(tmp_path) -> None:
    lifecycle = tmp_path / "session.log"
    connections = {
        "first": _stdio(env={"MCP_TEST_LIFECYCLE_PATH": str(lifecycle)}),
        "second": {
            "command": sys.executable,
            "args": [
                "-c",
                dedent(f"""
                import pathlib
                import time
                for _ in range(100):
                    if pathlib.Path({str(lifecycle)!r}).exists():
                        break
                    time.sleep(0.05)
                raise SystemExit(1)
                """),
            ],
        },
    }
    with pytest.raises(MCPError):
        async with managed_mcp_tools_async(connections):
            pytest.fail("The complete tool set must not escape failed initialization.")
    pid = int(lifecycle.read_text().splitlines()[0])
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


@pytest.mark.parametrize("transport", ["http", "sse"])
@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_remote_and_stdio_connections_share_invocation_lifetime(
    monkeypatch, transport, mode
) -> None:
    """Exercise real remote transports alongside stdio, including request timeouts."""
    import uvicorn
    from fastmcp import FastMCP
    from fastmcp.server.dependencies import get_http_request

    monkeypatch.setenv("AGENT_MCP_REQUEST_TIMEOUT_SECONDS", "1")
    closed = asyncio.Event()

    @asynccontextmanager
    async def lifespan(server):
        try:
            yield {}
        finally:
            closed.set()

    remote = FastMCP("remote-probe", lifespan=lifespan)
    calls = 0

    @remote.tool()
    async def count() -> int:
        nonlocal calls
        assert get_http_request().headers["authorization"] == "Bearer test-token"
        calls += 1
        return calls

    @remote.tool()
    async def stall() -> str:
        await asyncio.Event().wait()
        return "unreachable"

    app = remote.http_app(transport=transport, path="/mcp")
    server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        listener.listen()
        port = listener.getsockname()[1]
        task = asyncio.create_task(server.serve(sockets=[listener]))
        try:
            async with asyncio.timeout(10):
                while not server.started:
                    if task.done():
                        await task
                        pytest.fail("Remote server exited before startup")
                    await asyncio.sleep(0.01)
            connection = {
                "url": f"http://127.0.0.1:{port}/mcp",
                "transport": transport,
                "mode": mode,
                "headers": {"Authorization": "Bearer test-token"},
            }
            connections = {"playwright": connection, "codegraph": _stdio()}
            async with managed_mcp_tools_async(connections) as tools:
                by_name = {tool.name: tool for tool in tools}
                assert (await _call(by_name["playwright_count"])).text == "1"
                assert (await _call(by_name["codegraph_count"])).text == "1"
                async with asyncio.timeout(5):
                    result = await _call(by_name["playwright_stall"])
                assert result.status == "error"
                assert "timed out" in result.text.lower()
                assert (await _call(by_name["playwright_count"])).text == "2"
        finally:
            server.should_exit = True
            async with asyncio.timeout(10):
                await task
    assert closed.is_set()

import asyncio
import os
import socket
import sys
from contextlib import asynccontextmanager
from pathlib import Path
from textwrap import dedent
from unittest.mock import patch

import pytest
from langchain_core.messages import ToolMessage
from mcp import MCPError

from sec_review_agents.mcp.client import (
    managed_mcp_tools_async,
)


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_tool_timeout_returns_error_and_preserves_session(
    monkeypatch, mode
) -> None:
    """A stalled tool must not hang the agent or reset another tool's server state."""
    monkeypatch.setenv("AGENT_MCP_REQUEST_TIMEOUT_SECONDS", "3")
    connection = {
        "command": sys.executable,
        "args": [str(Path(__file__).parent / "fixtures/request_server.py")],
        "mode": mode,
    }
    async with managed_mcp_tools_async({"probe": connection}) as tools:
        by_name = {tool.name: tool for tool in tools}
        first = await by_name["probe_count"].ainvoke(
            {"type": "tool_call", "id": "first", "name": "probe_count", "args": {}}
        )
        assert isinstance(first, ToolMessage)
        async with asyncio.timeout(10):
            result = await by_name["probe_stall"].ainvoke(
                {
                    "type": "tool_call",
                    "id": "stalled",
                    "name": "probe_stall",
                    "args": {},
                }
            )
        assert isinstance(result, ToolMessage)
        assert result.status == "error"
        assert "timed out" in str(result.content).lower()
        assert "repeat" in str(result.content).lower()
        second = await by_name["probe_count"].ainvoke(
            {"type": "tool_call", "id": "second", "name": "probe_count", "args": {}}
        )
        assert isinstance(second, ToolMessage)
        assert second.status == "success"
        assert first.text == "1"
        assert second.text == "2"
    assert connection == {
        "command": sys.executable,
        "args": [str(Path(__file__).parent / "fixtures/request_server.py")],
        "mode": mode,
    }


@pytest.mark.asyncio
async def test_disconnected_stdio_server_returns_tool_error(monkeypatch) -> None:
    monkeypatch.setenv("AGENT_MCP_REQUEST_TIMEOUT_SECONDS", "10")
    async with managed_mcp_tools_async(
        {
            "probe": {
                "command": sys.executable,
                "args": [str(Path(__file__).parent / "fixtures/request_server.py")],
            }
        }
    ) as tools:
        tool = next(tool for tool in tools if tool.name == "probe_disconnect")
        result = await tool.ainvoke(
            {
                "type": "tool_call",
                "id": "call",
                "name": tool.name,
                "args": {},
            }
        )
        assert isinstance(result, ToolMessage)
        assert result.status == "error"


@pytest.mark.asyncio
async def test_empty_connections_do_not_connect() -> None:
    with patch("fastmcp.client.group.ClientGroup.from_config") as group:
        async with managed_mcp_tools_async({}) as tools:
            assert tools == []
    group.assert_not_called()


@pytest.mark.asyncio
async def test_servers_keep_independent_sessions_and_tool_names() -> None:
    connection = {
        "command": sys.executable,
        "args": [str(Path(__file__).parent / "fixtures/request_server.py")],
    }
    async with managed_mcp_tools_async(
        {"first": connection, "second": connection}
    ) as tools:
        by_name = {tool.name: tool for tool in tools}
        for name, expected in [
            ("first_count", "1"),
            ("second_count", "1"),
            ("first_count", "2"),
        ]:
            result = await by_name[name].ainvoke(
                {"type": "tool_call", "id": "probe", "name": name, "args": {}}
            )
            assert isinstance(result, ToolMessage)
            assert result.text == expected


@pytest.mark.asyncio
async def test_cancelling_a_call_does_not_become_a_tool_error(
    monkeypatch, tmp_path
) -> None:
    monkeypatch.setenv("AGENT_MCP_REQUEST_TIMEOUT_SECONDS", "20")
    connection = {
        "command": sys.executable,
        "args": [str(Path(__file__).parent / "fixtures/request_server.py")],
        "env": {"MCP_TEST_LIFECYCLE_PATH": str(tmp_path / "session.log")},
    }
    async with managed_mcp_tools_async({"probe": connection}) as tools:
        stall = next(tool for tool in tools if tool.name == "probe_stall")
        task = asyncio.create_task(stall.ainvoke({}))
        await asyncio.sleep(0.05)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    pid = int((tmp_path / "session.log").read_text().splitlines()[0])
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


@pytest.mark.asyncio
async def test_later_connection_failure_closes_an_open_session(tmp_path) -> None:
    lifecycle = tmp_path / "session.log"
    connections = {
        "first": {
            "command": sys.executable,
            "args": [str(Path(__file__).parent / "fixtures/request_server.py")],
            "env": {"MCP_TEST_LIFECYCLE_PATH": str(lifecycle)},
        },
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


@pytest.mark.asyncio
@pytest.mark.parametrize("transport", ["http", "sse"])
@pytest.mark.parametrize("mode", ["auto", "legacy"])
async def test_remote_and_stdio_connections_share_invocation_lifetime(
    monkeypatch, tmp_path, transport, mode
) -> None:
    """Exercise real remote transports alongside stdio, including request timeouts."""
    import uvicorn
    from fastmcp import FastMCP
    from fastmcp.client.group import ClientGroup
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
            connections = {
                "playwright": connection,
                "codegraph": {
                    "command": sys.executable,
                    "args": [str(Path(__file__).parent / "fixtures/request_server.py")],
                },
            }
            with patch.object(
                ClientGroup, "from_config", wraps=ClientGroup.from_config
            ) as build:
                async with managed_mcp_tools_async(connections) as tools:
                    config = build.call_args.args[0]["mcpServers"]
                    assert "keep_alive" not in config["playwright"]
                    assert config["codegraph"]["keep_alive"] is False
                    assert "keep_alive" not in connection
                    by_name = {tool.name: tool for tool in tools}

                    async def invoke(name):
                        result = await by_name[name].ainvoke(
                            {"type": "tool_call", "id": name, "name": name, "args": {}}
                        )
                        assert isinstance(result, ToolMessage)
                        return result

                    assert (await invoke("playwright_count")).text == "1"
                    assert (await invoke("codegraph_count")).text == "1"
                    async with asyncio.timeout(5):
                        result = await by_name["playwright_stall"].ainvoke(
                            {
                                "type": "tool_call",
                                "id": "stall",
                                "name": "playwright_stall",
                                "args": {},
                            }
                        )
                    assert isinstance(result, ToolMessage)
                    assert result.status == "error"
                    assert "timed out" in result.text.lower()
                    assert (await invoke("playwright_count")).text == "2"
        finally:
            server.should_exit = True
            async with asyncio.timeout(10):
                await task
    assert closed.is_set()

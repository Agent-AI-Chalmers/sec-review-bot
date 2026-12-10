from collections.abc import Mapping
from contextlib import asynccontextmanager
from typing import Any

from sec_review_agents.utils.env import int_env

DEFAULT_MCP_REQUEST_TIMEOUT_SECONDS = 300


@asynccontextmanager
async def managed_mcp_tools_async(connections: Mapping[str, Any] | None):
    """Keep independent MCP connections alive for the complete agent invocation."""
    if not connections:
        yield []
        return

    from fastmcp.client.group import ClientGroup
    from langchain.mcp import MCPAdapter

    timeout_ms = 1000 * int_env(
        "AGENT_MCP_REQUEST_TIMEOUT_SECONDS",
        DEFAULT_MCP_REQUEST_TIMEOUT_SECONDS,
        minimum=1,
    )
    servers = {}
    for name, connection in connections.items():
        server = {"timeout": timeout_ms, **connection}
        if "command" in connection:
            server["keep_alive"] = False
        servers[name] = server
    # The outer adapter holds sessions across calls; stdio children end with that invocation.
    clients = ClientGroup.from_config({"mcpServers": servers})
    async with MCPAdapter(clients) as adapter:
        yield await adapter.list_tools()

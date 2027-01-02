"""Small stateful MCP server for request timeout and cleanup tests."""

import asyncio
import os
from contextlib import asynccontextmanager
from pathlib import Path

from fastmcp import FastMCP


def record(event: str) -> None:
    if path := os.environ.get("MCP_TEST_LIFECYCLE_PATH"):
        with Path(path).open("a") as handle:
            handle.write(event + "\n")


@asynccontextmanager
async def lifespan(server):
    record(str(os.getpid()))
    try:
        yield {}
    finally:
        record("closed")


server = FastMCP("request-policy", lifespan=lifespan)
calls = 0


@server.tool()
async def count() -> int:
    global calls
    calls += 1
    return calls


@server.tool()
async def stall() -> str:
    record("stall")
    await asyncio.Event().wait()
    return "unreachable"


@server.tool()
async def disconnect() -> str:
    os._exit(0)


if __name__ == "__main__":
    server.run(transport="stdio")

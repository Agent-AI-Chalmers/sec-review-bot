"""Keep blocking I/O off the event loop without racing resource cleanup."""

import asyncio
import tempfile
from collections.abc import AsyncGenerator, Callable
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any


async def run_blocking_io[T](call: Callable[..., T], *args: Any, **kwargs: Any) -> T:
    # A cancelled thread keeps running. Join it before temporary artifacts are
    # removed, while leaving the event loop free to send activity heartbeats.
    task = asyncio.create_task(asyncio.to_thread(call, *args, **kwargs))
    cancellation = None
    while not task.done():
        try:
            await asyncio.wait({task})
        except asyncio.CancelledError as error:
            cancellation = error
    if cancellation is not None:
        if not task.cancelled():
            task.exception()
        raise cancellation
    return task.result()


@asynccontextmanager
async def temporary_directory(*, prefix: str) -> AsyncGenerator[Path]:
    directory = tempfile.TemporaryDirectory(prefix=prefix)
    try:
        yield Path(directory.name)
    finally:
        await run_blocking_io(directory.cleanup)

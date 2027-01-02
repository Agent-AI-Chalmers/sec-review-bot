import asyncio
import os
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from unittest.mock import DEFAULT, Mock

import pytest
from temporalio.client import WorkflowHandle
from temporalio.contrib.pydantic import pydantic_data_converter
from temporalio.testing import WorkflowEnvironment

TEMPORAL_TEST_SERVER_EXISTING_PATH_ENV = "TEMPORAL_TEST_SERVER_EXISTING_PATH"


@asynccontextmanager
async def temporal_time_skipping_environment() -> AsyncGenerator[WorkflowEnvironment]:
    """Start Temporal's time-skipping test server, or skip when unavailable locally."""

    existing_path = os.environ.get(TEMPORAL_TEST_SERVER_EXISTING_PATH_ENV)
    try:
        async with await WorkflowEnvironment.start_time_skipping(
            test_server_existing_path=existing_path or None,
            data_converter=pydantic_data_converter,
        ) as env:
            yield env
    except RuntimeError as error:
        if "Failed starting test server" in str(error):
            pytest.skip(
                "Temporal time-skipping test server is unavailable. "
                f"Set {TEMPORAL_TEST_SERVER_EXISTING_PATH_ENV} to a local test-server binary "
                "or allow the Temporal SDK to download it."
            )
        raise


def hold_requests_until_heartbeat(handle: WorkflowHandle, *requests: Mock) -> None:
    """Hold each synchronous I/O call until Temporal receives a fresh heartbeat.

    The workflow has one pending activity. A blocked event loop cannot send its
    heartbeat or service the describe request while the I/O call is waiting.
    """
    loop = asyncio.get_running_loop()

    async def last_heartbeat():
        description = await handle.describe()
        (pending,) = description.raw_description.pending_activities
        return pending.last_heartbeat_time

    async def wait_for_heartbeat():
        before = await last_heartbeat()
        while True:
            await asyncio.sleep(0.02)
            if await last_heartbeat() != before:
                return

    def wait(*args, **kwargs):
        future = asyncio.run_coroutine_threadsafe(wait_for_heartbeat(), loop)
        try:
            future.result(timeout=5)
        finally:
            future.cancel()
        return DEFAULT

    for request in requests:
        request.side_effect = wait

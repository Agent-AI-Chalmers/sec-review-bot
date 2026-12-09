"""Keep cancellation delivery active while an asynchronous activity is running."""

import asyncio
import contextlib
import inspect
from datetime import timedelta
from typing import Any

from temporalio import activity
from temporalio.worker import (
    ActivityInboundInterceptor,
    ExecuteActivityInput,
    Interceptor,
)

ACTIVITY_HEARTBEAT_INTERVAL = timedelta(seconds=5)


class _HeartbeatActivityInbound(ActivityInboundInterceptor):
    async def execute_activity(self, input: ExecuteActivityInput) -> Any:
        heartbeat_timeout = activity.info().heartbeat_timeout
        if not inspect.iscoroutinefunction(input.fn) or heartbeat_timeout is None:
            return await self.next.execute_activity(input)

        interval = min(ACTIVITY_HEARTBEAT_INTERVAL, heartbeat_timeout / 3)

        async def heartbeat() -> None:
            while True:
                await asyncio.sleep(interval.total_seconds())
                activity.heartbeat()

        # This reports event-loop liveness, not model progress. Keep it running
        # until the activity's own cancellation cleanup has finished.
        activity.heartbeat()
        sender = asyncio.create_task(heartbeat())
        try:
            return await self.next.execute_activity(input)
        finally:
            sender.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await sender


class ActivityHeartbeatInterceptor(Interceptor):
    def intercept_activity(
        self, next: ActivityInboundInterceptor
    ) -> ActivityInboundInterceptor:
        return _HeartbeatActivityInbound(next)

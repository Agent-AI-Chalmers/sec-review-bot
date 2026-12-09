import asyncio
import threading

import pytest

from sec_review_agents.runtime.blocking_io import run_blocking_io, temporary_directory


@pytest.mark.asyncio
@pytest.mark.parametrize("cancellations", [1, 2, 3])
@pytest.mark.parametrize("worker_fails", [False, True])
async def test_repeated_cancellation_joins_io_before_deleting_files(
    cancellations, worker_fails
):
    """Repeated shutdown/cancel requests must not abandon a live file worker."""
    entered, release = threading.Event(), threading.Event()
    paths = []

    async def owner():
        async with temporary_directory(prefix="blocking-io-test-") as directory:
            paths.append(directory)

            def work():
                entered.set()
                assert release.wait(timeout=5)
                assert directory.is_dir()
                if worker_fails:
                    raise ValueError("worker failed")
                return 42

            return await run_blocking_io(work)

    task = asyncio.create_task(owner())
    try:
        assert await asyncio.to_thread(entered.wait, 2)
        for _ in range(cancellations):
            task.cancel()
            await asyncio.sleep(0.01)
            assert not task.done()
            assert paths[0].exists()
    finally:
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert not paths[0].exists()


@pytest.mark.asyncio
async def test_blocking_io_preserves_result_and_worker_failure():
    assert await run_blocking_io(lambda: 42) == 42

    def fail():
        raise ValueError("worker failed")

    with pytest.raises(ValueError, match="worker failed"):
        await run_blocking_io(fail)

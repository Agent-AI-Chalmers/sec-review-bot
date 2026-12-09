import asyncio
import threading
from unittest.mock import Mock

import pytest

from sec_review_agents.artifacts.reference import ArtifactReference
from sec_review_agents.memory.runtime_view import materialized_memory_view


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True])
async def test_memory_download_keeps_loop_available_and_owns_files_until_done(
    monkeypatch, cancel
):
    """A slow S3 read must allow heartbeats and finish before its directory is removed."""
    entered, release = threading.Event(), threading.Event()
    destinations = []
    reference = ArtifactReference(
        uri="s3://sec-review/memory-tree",
        digest="sha256:" + "a" * 64,
        media_type="application/tar+zstd",
        size_bytes=42,
    )
    catalog = Mock()
    catalog.get_memory_tree.return_value = {
        "memory_tree_reference": reference.as_dict()
    }

    def download(value, *, destination):
        destinations.append(destination)
        entered.set()
        assert release.wait(timeout=5)
        assert destination.parent.is_dir()
        destination.mkdir()
        (destination / "MEMORY.md").write_text("memory")
        return destination

    monkeypatch.setattr(
        "sec_review_agents.memory.runtime_view.memory_consumption_enabled", lambda: True
    )
    monkeypatch.setattr(
        "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
        lambda: catalog,
    )
    monkeypatch.setattr(
        "sec_review_agents.memory.memory_tree_artifact.materialize_memory_tree",
        download,
    )

    async def invoke():
        async with materialized_memory_view() as view:
            assert view is not None
            assert view.host_path is not None
            assert (view.host_path / "MEMORY.md").read_text() == "memory"

    task = asyncio.create_task(invoke())
    try:
        assert await asyncio.to_thread(entered.wait, 2)
        assert not task.done()
        if cancel:
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done()
            assert destinations[0].parent.is_dir()
    finally:
        release.set()
        if cancel:
            with pytest.raises(asyncio.CancelledError):
                await task
        else:
            await task
    assert not destinations[0].parent.exists()

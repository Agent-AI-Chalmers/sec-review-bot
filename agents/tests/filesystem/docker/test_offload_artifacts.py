from dataclasses import dataclass, replace
from types import SimpleNamespace
from typing import Any

import pytest
from deepagents import FilesystemMiddleware
from langchain_core.messages import HumanMessage, ToolMessage

from sec_review_agents.filesystem.backend_factory import (
    create_backend_with_path_views,
)
from sec_review_agents.filesystem.docker_backend import DockerSandboxBackend
from sec_review_agents.filesystem.docker_runtime import (
    default_docker_bin,
    is_docker_runtime_available,
)
from sec_review_agents.runtime.backend_cleanup import amanaged_backend

pytestmark = pytest.mark.integration


def _docker_available() -> bool:
    return is_docker_runtime_available(default_docker_bin())


@dataclass(frozen=True)
class _ModelRequest:
    messages: list[object]
    tools: list[object]
    model: object | None
    system_message: object | None
    state: dict
    runtime: object

    def override(self, **changes):
        return replace(self, **changes)


@pytest.mark.skipif(
    not _docker_available(),
    reason="Docker runtime is not available in this environment.",
)
@pytest.mark.asyncio
async def test_deepagents_human_message_offload_is_readable_in_docker() -> None:
    backend = create_backend_with_path_views(
        container_name_prefix="offload-human-test",
        path_views=[],
        backend_kind="docker",
    )
    assert isinstance(backend, DockerSandboxBackend)
    async with amanaged_backend(backend):
        middleware = FilesystemMiddleware(
            backend=backend,
            human_message_token_limit_before_evict=1,
        )
        captured: dict[str, Any] = {}
        payload = "human-offload-marker\n" + ("x" * 100)
        request = _ModelRequest(
            messages=[HumanMessage(content=payload)],
            tools=[],
            model=None,
            system_message=None,
            state={},
            runtime=SimpleNamespace(),
        )

        middleware.wrap_model_call(
            request,  # pyright: ignore[reportArgumentType]  # Minimal fake request for hook-level offload behavior.
            lambda updated_request: captured.setdefault(
                "messages",
                updated_request.messages,
            ),
        )

        offloaded = backend.glob("*.md", path="/conversation_history")
        assert offloaded.error is None
        assert offloaded.matches is not None
        assert len(offloaded.matches) == 1
        path = offloaded.matches[0]["path"]
        read_result = backend.read(path)

        assert read_result.error is None
        assert read_result.file_data is not None
        assert read_result.file_data["content"] == payload


@pytest.mark.skipif(
    not _docker_available(),
    reason="Docker runtime is not available in this environment.",
)
@pytest.mark.asyncio
async def test_deepagents_tool_result_offload_is_readable_in_docker() -> None:
    backend = create_backend_with_path_views(
        container_name_prefix="offload-tool-test",
        path_views=[],
        backend_kind="docker",
    )
    assert isinstance(backend, DockerSandboxBackend)
    async with amanaged_backend(backend):
        middleware = FilesystemMiddleware(
            backend=backend,
            tool_token_limit_before_evict=1,
        )
        payload = "tool-offload-marker\n" + ("y" * 100)
        request = SimpleNamespace(
            tool_call={"name": "execute"},
            runtime=SimpleNamespace(),
        )

        message = middleware.wrap_tool_call(
            request,  # pyright: ignore[reportArgumentType]  # Minimal fake request for hook-level offload behavior.
            lambda _request: ToolMessage(
                content=payload,
                tool_call_id="offload-tool-call",
                name="execute",
            ),
        )

        assert isinstance(message, ToolMessage)
        offloaded = backend.glob("*", path="/large_tool_results")
        assert offloaded.error is None
        assert offloaded.matches is not None
        assert len(offloaded.matches) == 1
        path = offloaded.matches[0]["path"]
        read_result = backend.read(path)

        assert read_result.error is None
        assert read_result.file_data is not None
        assert read_result.file_data["content"] == payload

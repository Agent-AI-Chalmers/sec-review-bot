import asyncio
import threading
from pathlib import Path
from types import SimpleNamespace
from typing import Any
from unittest.mock import AsyncMock, Mock, patch

import pytest
from deepagents import FilesystemMiddleware
from langchain.agents.middleware import AgentMiddleware
from langchain.agents.middleware.summarization import DEFAULT_SUMMARY_PROMPT
from langchain.agents.middleware.types import ModelRequest
from langchain.agents.structured_output import ToolStrategy
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import HumanMessage
from pydantic import BaseModel

from sec_review_agents.agents.analysis.pull_request import (
    build_pr_analyzer_backend_config,
)
from sec_review_agents.agents.analysis.repository import (
    build_repository_analyzer_backend_config,
)
from sec_review_agents.agents.patch_synthesis.backend import (
    create_patch_synthesis_backend,
)
from sec_review_agents.filesystem.backend_factory import create_backend_with_path_views
from sec_review_agents.filesystem.docker_backend import DockerSandboxBackend
from sec_review_agents.filesystem.local_backend import LocalFilesystemBackend
from sec_review_agents.runtime import agent_runtime_graph as graph
from sec_review_agents.runtime.backend_cleanup import (
    aclose_backend,
    amanaged_backend,
)
from sec_review_agents.runtime.filesystem_middleware import create_filesystem_middleware
from sec_review_agents.runtime.summarization_middleware import (
    create_summarization_middleware,
)


@pytest.mark.asyncio
async def test_sync_cleanup_runs_once_off_the_event_loop() -> None:
    threads = []
    backend = SimpleNamespace(close=lambda: threads.append(threading.get_ident()))
    async with amanaged_backend(backend) as managed:
        assert managed is backend
        assert not threads
    (worker,) = threads
    assert worker != threading.get_ident()


@pytest.mark.asyncio
async def test_successful_async_cleanup_needs_no_sync_fallback() -> None:
    backend = SimpleNamespace(aclose=AsyncMock(), close=Mock())
    await aclose_backend(backend)
    backend.aclose.assert_awaited_once_with()
    backend.close.assert_not_called()


@pytest.mark.asyncio
async def test_backend_without_cleanup_is_not_a_failure(
    caplog: pytest.LogCaptureFixture,
) -> None:
    await aclose_backend(SimpleNamespace())
    assert not caplog.records


@pytest.mark.parametrize("evict", [False, True])
def test_stage_input_reaches_the_model_intact_unless_eviction_is_enabled(
    tmp_path: Path,
    evict: bool,
) -> None:
    backend = LocalFilesystemBackend(tmp_path)
    middleware = (
        create_filesystem_middleware(
            backend=backend, human_message_token_limit_before_evict=100
        )
        if evict
        else create_filesystem_middleware(backend=backend, system_prompt="File tools.")
    )
    # Exceed the upstream default so silently inheriting it would offload the task.
    payload = "x" * 300_001
    request = ModelRequest(
        model=FakeMessagesListChatModel(responses=[]),
        messages=[HumanMessage(content=payload)],
        system_prompt="Stage.",
    )
    capture = Mock()
    middleware.wrap_model_call(request, capture)
    (sent,) = capture.call_args.args
    assert sent.system_prompt == ("Stage." if evict else "Stage.\n\nFile tools.")
    files = list((tmp_path / "conversation_history").glob("*.md"))
    if evict:
        (offloaded,) = files
        assert offloaded.read_text() == payload
        assert offloaded.name in sent.messages[0].content
    else:
        assert not files
        assert sent.messages[0].content == payload


def test_filesystem_tool_descriptions_follow_deepagents(tmp_path: Path) -> None:
    backend = LocalFilesystemBackend(tmp_path)
    actual = create_filesystem_middleware(backend=backend)
    upstream = FilesystemMiddleware(backend=backend)
    assert {t.name: t.description for t in actual.tools} == {
        t.name: t.description for t in upstream.tools
    }


class _Result(BaseModel):
    value: str


@pytest.mark.asyncio
@pytest.mark.parametrize("schema", [None, _Result])
async def test_graph_reports_its_configuration_and_leaves_the_backend_open(
    monkeypatch: pytest.MonkeyPatch,
    schema: type[BaseModel] | None,
) -> None:
    def echo(text: str) -> str:
        """Return the supplied text."""
        return text

    monkeypatch.delenv("AGENT_GRAPH_RECURSION_LIMIT", raising=False)
    monkeypatch.setenv("AGENT_GRAPH_MAX_STEPS", "3")
    monkeypatch.setenv("AGENT_GRAPH_RECURSION_BUFFER", "7")
    model = FakeMessagesListChatModel(responses=[])
    backend = Mock(spec=DockerSandboxBackend)
    backend.container = Mock()
    middleware = [AgentMiddleware()]
    with (
        patch.object(graph, "create_agent", wraps=graph.create_agent) as create,
        patch.object(graph, "log_agent_configuration") as report,
        patch.object(graph, "tracing_configured", return_value=True),
    ):
        agent = await graph.build_agent_runtime_graph(
            agent_name="test-agent",
            model=model,
            backend=backend,
            system_prompt="system",
            tools=[echo],
            middleware=middleware,
            response_format=schema,
        )

    assert agent.name == "test-agent"
    options = create.call_args.kwargs
    assert options["model"] is model
    assert options["system_prompt"] == "system"
    assert options["middleware"] == middleware
    assert options["tools"] == [echo]
    strategy = options["response_format"]
    if schema is None:
        assert strategy is None
    else:
        assert isinstance(strategy, ToolStrategy)
        assert strategy.schema is schema
    report.assert_called_once_with(
        agent_name="test-agent",
        agent=agent,
        backend=backend,
        middleware=middleware,
        recursion_limit=3 * len(agent.nodes) + 7,
        tracing_configured=True,
    )
    backend.aclose.assert_not_called()
    backend.container.close.assert_not_called()


@pytest.mark.asyncio
async def test_managed_backend_closes_backend_when_create_agent_fails() -> None:
    backend = Mock(spec=DockerSandboxBackend)
    error = RuntimeError("create failed")
    with (
        patch.object(graph, "create_agent", side_effect=error),
        pytest.raises(RuntimeError) as caught,
    ):
        async with amanaged_backend(backend):
            await graph.build_agent_runtime_graph(
                agent_name="test-agent",
                model=FakeMessagesListChatModel(responses=[]),
                backend=backend,
                system_prompt="system",
            )
    assert caught.value is error
    backend.aclose.assert_awaited_once_with()


@pytest.mark.parametrize(
    ("window", "trigger", "keep"),
    [
        (1, 1, 1),
        (128_000, 102_400, 20_480),
        (250_000, 200_000, 40_000),
        (1_048_576, 200_000, 40_000),
    ],
)
def test_summarization_uses_deployment_window_and_keeps_a_fraction_of_capped_trigger(
    window: int, trigger: int, keep: int
) -> None:
    model = FakeMessagesListChatModel(
        responses=[], profile={"max_input_tokens": window}
    )
    middleware = create_summarization_middleware(model=model)
    assert middleware.trigger == ("tokens", trigger)
    assert middleware.keep == ("tokens", keep)
    assert middleware.summary_prompt == DEFAULT_SUMMARY_PROMPT
    assert middleware.trim_tokens_to_summarize is None


@pytest.mark.parametrize("window", [None, 0, -1, True, "1000"])
def test_summarization_requires_valid_model_window(window: Any) -> None:
    model = FakeMessagesListChatModel(responses=[])
    if window is not None:
        model.profile = {"max_input_tokens": window}
    with pytest.raises(ValueError, match="max_input_tokens"):
        create_summarization_middleware(model=model)


@pytest.mark.parametrize(
    "build_config",
    [build_pr_analyzer_backend_config, build_repository_analyzer_backend_config],
)
@pytest.mark.parametrize("skills_enabled", [False, True])
def test_analyzer_mounts_match_the_runtime_workspace_and_enabled_views(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, build_config, skills_enabled: bool
) -> None:
    monkeypatch.setenv("AGENT_SANDBOX_BACKEND", "docker")
    monkeypatch.setenv("AGENT_SKILLS_ENABLED", str(skills_enabled))
    monkeypatch.setenv("AGENT_MEMORY_CONSUMPTION_ENABLED", "false")
    backend = create_backend_with_path_views(
        **build_config(
            workspace_root_path=tmp_path,
            runtime_context={
                "workspace_image": "custom:latest",
                "workspace_path": "/repo",
            },
        )
    )
    assert isinstance(backend, DockerSandboxBackend)
    assert backend.container.image == "custom:latest"
    assert backend.working_directory == "/repo"
    mounts = {m.container_path: m for m in backend.mounts}
    assert mounts.keys() == ({"/repo", "/skills"} if skills_enabled else {"/repo"})
    assert mounts["/repo"].host_path == str(tmp_path.resolve())
    assert mounts["/repo"].writable
    if skills_enabled:
        assert not mounts["/skills"].writable
    assert (
        backend.sandbox_path_for_agent_path("/tmp/payload", require_writable=True)
        == "/tmp/payload"
    )


@pytest.mark.parametrize("writable", [False, True])
def test_patch_synthesis_mount_respects_workspace_access(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    writable: bool,
) -> None:
    monkeypatch.setenv("AGENT_SANDBOX_BACKEND", "docker")
    backend = create_patch_synthesis_backend(
        workspace_root_path=tmp_path, workspace_writable=writable
    )
    assert isinstance(backend, DockerSandboxBackend)
    assert backend.working_directory == "/workspace"
    (mount,) = backend.mounts
    assert mount.container_path == "/workspace"
    assert mount.host_path == str(tmp_path.resolve())
    assert mount.writable is writable


@pytest.mark.asyncio
@pytest.mark.parametrize("async_cleanup", [False, True])
@pytest.mark.parametrize(
    "body_error", [None, ValueError("body failed"), asyncio.CancelledError()]
)
async def test_managed_backend_cleanup_error_policy(
    async_cleanup: bool,
    body_error: BaseException | None,
    caplog: pytest.LogCaptureFixture,
) -> None:
    cleanup_error = RuntimeError("cleanup failed")
    close = Mock(side_effect=cleanup_error)
    aclose = AsyncMock(side_effect=cleanup_error)
    backend = SimpleNamespace(close=close)
    if async_cleanup:
        backend.aclose = aclose

    # Cleanup must not turn successful model work into a retryable activity failure.
    async def run() -> str:
        async with amanaged_backend(backend):
            if body_error is not None:
                raise body_error
            return "completed"

    if body_error is None:
        assert await run() == "completed"
    else:
        with pytest.raises(type(body_error)) as caught:
            await run()
        assert caught.value is body_error
    assert any(
        record.exc_info and record.exc_info[1] is cleanup_error
        for record in caplog.records
    )
    if async_cleanup:
        aclose.assert_awaited_once_with()
        close.assert_not_called()
    else:
        close.assert_called_once_with()

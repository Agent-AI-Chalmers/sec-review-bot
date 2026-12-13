import asyncio
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

import pytest
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from temporalio import activity
from temporalio.client import WorkflowFailureError
from temporalio.worker import Worker

from sec_review_agents.filesystem.backend_factory import create_backend_with_path_views
from sec_review_agents.filesystem.docker_backend import DockerSandboxBackend
from sec_review_agents.filesystem.docker_runtime import (
    default_docker_bin,
    is_docker_runtime_available,
)
from sec_review_agents.runtime.backend_cleanup import aclose_backend
from sec_review_agents.scan_stages.discovery.input import (
    DiscoveryChunk,
    DiscoveryEntry,
    DiscoveryManifest,
)
from sec_review_agents.temporal import activity_heartbeat as heartbeat_module
from sec_review_agents.temporal.activity_heartbeat import ActivityHeartbeatInterceptor
from sec_review_agents.workflows.repository.workflow import (
    RepositoryDiscoveryWorkflow,
    build_repository_discovery_result_activity,
    scan_repository_discovery_chunk_activity,
)
from sec_review_agents.workflows.review_request import ReviewWorkflowRequest
from tests.prepared_input_fixtures import prepared_repository_input
from tests.runtime.fake_chat_models import ToolCallingFakeMessagesListChatModel
from tests.temporal_test_utils import temporal_time_skipping_environment

pytestmark = [
    pytest.mark.integration,
    pytest.mark.skipif(
        not is_docker_runtime_available(default_docker_bin()),
        reason="Docker runtime is not available.",
    ),
]


@pytest.mark.asyncio
async def test_workflow_cancellation_reaches_model_and_removes_sandbox(
    monkeypatch, tmp_path
):
    """Exercise worker delivery through the real graph and backend cleanup, not just cancel commands."""
    # Test cancellation delivery without waiting for the production heartbeat cadence.
    heartbeat_interval = timedelta(milliseconds=100)
    monkeypatch.setattr(
        heartbeat_module, "ACTIVITY_HEARTBEAT_INTERVAL", heartbeat_interval
    )
    started, model_stopped, backend_closed, release = [
        asyncio.Event() for _ in range(4)
    ]

    class WaitingModel(ToolCallingFakeMessagesListChatModel):
        async def _agenerate(self, messages, stop=None, run_manager=None, **kwargs):
            started.set()
            try:
                await release.wait()
                return ChatResult(
                    generations=[
                        ChatGeneration(
                            message=AIMessage(
                                content="",
                                tool_calls=[
                                    {
                                        "name": "DiscoveryOutput",
                                        "args": {"candidates": []},
                                        "id": "finished",
                                    }
                                ],
                            )
                        )
                    ]
                )
            finally:
                model_stopped.set()

    model = WaitingModel(responses=[], profile={"max_input_tokens": 100_000})
    backend = create_backend_with_path_views(
        container_name_prefix="temporal-cancel",
        backend_kind="docker",
    )
    assert isinstance(backend, DockerSandboxBackend)
    assert backend.execute("true").exit_code == 0

    async def close(resource):
        await aclose_backend(resource)
        backend_closed.set()

    monkeypatch.setattr(
        "sec_review_agents.runtime.backend_cleanup.aclose_backend", close
    )
    monkeypatch.setattr(
        "sec_review_agents.scan_stages.discovery.execution.create_repository_discovery_backend",
        lambda: backend,
    )
    monkeypatch.setattr(
        "sec_review_agents.agents.discovery.agent.create_chat_model",
        lambda **kwargs: model,
    )
    monkeypatch.setenv("AGENT_SKILLS_ENABLED", "false")
    for key in ["LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY", "LANGFUSE_BASE_URL"]:
        monkeypatch.delenv(key, raising=False)
    config = tmp_path / "models.toml"
    config.write_text(
        '[[deployments]]\nname="fake"\nmodel="openai/fake"\napi_key="fake"\n'
        'profile.max_input_tokens=100000\n[agent_deployment_bindings]\nrepository-discovery="fake"\n'
    )
    monkeypatch.setenv("MODEL_PROVIDERS_CONFIG_TOML", str(config))
    (tmp_path / "probe.py").write_text('print("probe")\n')
    entry = DiscoveryEntry(
        path="probe.py", size_bytes=15, language="python", include_reason="test"
    )

    @activity.defn(name="build_repository_discovery_manifest_activity")
    async def manifest(_request: ReviewWorkflowRequest) -> DiscoveryManifest:
        return DiscoveryManifest(
            workspace_root=str(tmp_path),
            discovery_artifacts_path=str(tmp_path / "artifacts"),
            scan_mode="full",
            entries=[entry],
            skipped_files=[],
            chunks=[DiscoveryChunk(chunk_id="probe", entries=[entry], token_count=1)],
            deployment_input_limit_tokens=100000,
            chunk_target_tokens=200,
            chunk_target_ratio="1/5",
            chunk_hard_limit_tokens=800,
            chunk_strategy="batched",
            max_concurrency=1,
        )

    try:
        with ThreadPoolExecutor(max_workers=1) as executor:
            async with (
                temporal_time_skipping_environment() as env,
                Worker(
                    env.client,
                    task_queue="discovery-model-cancellation",
                    workflows=[RepositoryDiscoveryWorkflow],
                    activities=[
                        manifest,
                        scan_repository_discovery_chunk_activity,
                        build_repository_discovery_result_activity,
                    ],
                    activity_executor=executor,
                    interceptors=[ActivityHeartbeatInterceptor()],
                    max_heartbeat_throttle_interval=heartbeat_interval,
                    graceful_shutdown_timeout=timedelta(seconds=10),
                ),
            ):
                handle = await env.client.start_workflow(
                    RepositoryDiscoveryWorkflow.run,
                    ReviewWorkflowRequest(
                        workflow="repository-review",
                        run_id="cancellation-test",
                        prepared_input=prepared_repository_input(),
                        timeout_seconds=30,
                        runtime_context={},
                    ),
                    id="discovery-model-cancellation",
                    task_queue="discovery-model-cancellation",
                )
                try:
                    await asyncio.wait_for(started.wait(), timeout=10)
                    await handle.cancel()
                    with pytest.raises(WorkflowFailureError):
                        await asyncio.wait_for(handle.result(), timeout=10)
                    await asyncio.wait_for(backend_closed.wait(), timeout=10)
                    assert model_stopped.is_set()
                    assert backend.container.closed
                finally:
                    release.set()
    finally:
        await backend.aclose()

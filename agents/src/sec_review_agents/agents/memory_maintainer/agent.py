from collections.abc import Sequence
from pathlib import Path

from deepagents.backends.protocol import BackendProtocol
from langchain_core.language_models import BaseChatModel

from sec_review_agents.agents.memory_maintainer.model import (
    MemoryMaintenanceOutput,
    memory_maintenance_output_model,
)
from sec_review_agents.agents.memory_maintainer.prompts import (
    MEMORY_MAINTAINER_SYSTEM_PROMPT,
)
from sec_review_agents.agents.memory_maintainer.tools import (
    build_memory_delete_file_tool,
)
from sec_review_agents.runtime.agent_runtime_graph import (
    build_agent_runtime_graph,
    invoke_agent_runtime_graph,
)
from sec_review_agents.runtime.filesystem_middleware import create_filesystem_middleware
from sec_review_agents.runtime.structured_response_middleware import (
    MissingStructuredResponseMiddleware,
    missing_structured_response_max_retries,
)
from sec_review_agents.runtime.summarization_middleware import (
    create_summarization_middleware,
)

MEMORY_MAINTAINER_AGENT_NAME = "memory-maintainer"


async def run_memory_maintainer_agent(
    *,
    model: BaseChatModel,
    backend: BackendProtocol,
    worktree_root: Path,
    user_prompt: str,
    observation_ids: Sequence[str],
    deployment_override: str | None = None,
    trajectory_paths: tuple[Path, ...] = (),
) -> MemoryMaintenanceOutput:
    response_format = memory_maintenance_output_model(observation_ids)
    agent = await build_agent_runtime_graph(
        model=model,
        agent_name=MEMORY_MAINTAINER_AGENT_NAME,
        backend=backend,
        system_prompt=MEMORY_MAINTAINER_SYSTEM_PROMPT,
        tools=[build_memory_delete_file_tool(worktree_root)],
        response_format=response_format,
        middleware=[
            MissingStructuredResponseMiddleware(
                max_retries=missing_structured_response_max_retries(),
            ),
            create_filesystem_middleware(backend=backend),
            create_summarization_middleware(
                agent_name=MEMORY_MAINTAINER_AGENT_NAME,
                model=model,
                deployment_override=deployment_override,
            ),
        ],
    )
    return await invoke_agent_runtime_graph(
        agent=agent,
        response_format=response_format,
        agent_name=MEMORY_MAINTAINER_AGENT_NAME,
        user_prompt=user_prompt,
        trajectory_paths=trajectory_paths,
    )

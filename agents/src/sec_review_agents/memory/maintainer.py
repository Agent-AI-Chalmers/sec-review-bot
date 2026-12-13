"""Run the memory-maintainer agent against explicit tree and observation inputs."""

import shutil
from dataclasses import dataclass
from pathlib import Path

from sec_review_agents.agents.memory_maintainer.agent import (
    MEMORY_MAINTAINER_AGENT_NAME,
    run_memory_maintainer_agent,
)
from sec_review_agents.agents.memory_maintainer.model import MemoryMaintenanceOutput
from sec_review_agents.agents.memory_maintainer.prompts import (
    build_maintenance_prompt,
)
from sec_review_agents.filesystem.backend_factory import create_backend_with_path_views
from sec_review_agents.filesystem.path_views import writable_memory_view
from sec_review_agents.llm.factory import create_chat_model
from sec_review_agents.resources.loader import load_prompt_resource
from sec_review_agents.runtime.backend_cleanup import amanaged_backend
from sec_review_agents.runtime.blocking_io import run_blocking_io


@dataclass(frozen=True)
class MemoryMaintenanceResult:
    """Candidate memory tree, trajectory, and decisions produced by the agent."""

    memory_tree_path: Path
    maintainer_trajectory_path: Path
    output: MemoryMaintenanceOutput


def _prepare_worktree(
    *,
    base_memory_tree: Path | None,
    observations: list[tuple[str, Path]],
    worktree_root: Path,
    reorganization: bool,
) -> list[tuple[str, str]]:
    if reorganization:
        if base_memory_tree is None:
            raise ValueError(
                "Memory reorganization requires an existing base memory tree."
            )
        if observations:
            raise ValueError(
                "Memory reorganization must not receive selected observations."
            )
    elif not observations:
        raise ValueError("Memory maintenance requires at least one observation.")
    observation_ids = [observation_id for observation_id, _path in observations]
    if len(observation_ids) != len(set(observation_ids)):
        raise ValueError("Memory maintenance observation ids must be unique.")

    if base_memory_tree is None:
        (worktree_root / "topics").mkdir(parents=True)
        (worktree_root / "MEMORY.md").write_text(
            load_prompt_resource("memory/initial-index.md") + "\n",
            encoding="utf-8",
        )
    else:
        resolved_base = base_memory_tree.expanduser().resolve()
        if not (resolved_base / "MEMORY.md").is_file():
            raise ValueError(f"Base memory tree index is missing: {resolved_base}")
        shutil.copytree(resolved_base, worktree_root)

    if reorganization and not any((worktree_root / "topics").rglob("*.md")):
        raise ValueError("Memory reorganization requires at least one existing topic.")

    observations_root = worktree_root / "observations"
    observations_root.mkdir()
    prompt_observations: list[tuple[str, str]] = []
    for index, (observation_id, path) in enumerate(observations, start=1):
        source = path.expanduser().resolve()
        if not source.is_file():
            raise FileNotFoundError(source)
        filename = f"observation-{index:04d}.md"
        shutil.copy2(source, observations_root / filename)
        prompt_observations.append((observation_id, f"/memory/observations/{filename}"))
    return prompt_observations


async def maintain_memory_tree(
    *,
    base_memory_tree: Path | None,
    observations: list[tuple[str, Path]],
    worktree_root: Path,
    maintainer_trajectory_path: Path,
    deployment: str | None = None,
    reorganization: bool = False,
) -> MemoryMaintenanceResult:
    """Generate a candidate memory tree from explicit immutable inputs."""
    prompt_observations = await run_blocking_io(
        _prepare_worktree,
        base_memory_tree=base_memory_tree,
        observations=observations,
        worktree_root=worktree_root,
        reorganization=reorganization,
    )
    backend = create_backend_with_path_views(
        container_name_prefix="memory-maintainer",
        path_views=[writable_memory_view(host_path=worktree_root)],
        backend_kind="local",
    )
    model = create_chat_model(
        agent_name=MEMORY_MAINTAINER_AGENT_NAME,
        deployment_override=deployment,
    )
    async with amanaged_backend(backend):
        output = await run_memory_maintainer_agent(
            model=model,
            deployment_override=deployment,
            backend=backend,
            worktree_root=worktree_root,
            user_prompt=build_maintenance_prompt(
                prompt_observations, reorganization=reorganization
            ),
            observation_ids=[observation_id for observation_id, _ in observations],
            trajectory_paths=(maintainer_trajectory_path,),
        )
    return MemoryMaintenanceResult(
        memory_tree_path=worktree_root,
        maintainer_trajectory_path=maintainer_trajectory_path,
        output=output,
    )


__all__ = [
    "MemoryMaintenanceResult",
    "maintain_memory_tree",
]

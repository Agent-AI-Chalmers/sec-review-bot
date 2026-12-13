"""Extract durable memory observations from published review trajectories."""

import hashlib
import shutil
from dataclasses import dataclass, field
from pathlib import Path

from sec_review_agents.agents.memory_extractor.agent import (
    MEMORY_EXTRACTOR_AGENT_NAME,
    run_memory_extractor_agent,
)
from sec_review_agents.agents.memory_extractor.backend import (
    create_memory_extractor_backend,
)
from sec_review_agents.agents.memory_extractor.prompts import (
    build_extractor_prompt,
)
from sec_review_agents.llm.factory import create_chat_model
from sec_review_agents.review_stages.trajectories import (
    TRAJECTORIES_DIRNAME,
    review_trajectories_root,
)
from sec_review_agents.runtime.backend_cleanup import amanaged_backend
from sec_review_agents.runtime.blocking_io import run_blocking_io, temporary_directory
from sec_review_agents.runtime.trajectories import (
    TRAJECTORY_SUFFIX,
    trajectory_path,
)
from sec_review_agents.utils.files import slug_filename_component

PUBLISHED_TRAJECTORY_STAGES = {"analyzer", "mitigator", "verifier"}


@dataclass(frozen=True)
class MemoryObservationPreviewResult:
    """Outcome of extraction before any observation is published."""

    extraction_id: str
    skipped: bool
    summary: str
    observations: list[str] = field(default_factory=list)
    extractor_trajectory_path: Path | None = None


def extraction_id(
    trajectory_paths: list[Path],
    *,
    job_id: str | None = None,
) -> str:
    """Derive a filesystem-safe extraction ID from a job ID or trajectory paths."""
    if job_id:
        return slug_filename_component(job_id, fallback="trajectory")

    hasher = hashlib.sha256()
    for path in trajectory_paths:
        hasher.update(str(path.expanduser().resolve()).encode("utf-8"))
        hasher.update(b"\n")
    return f"trajectories-{hasher.hexdigest()[:16]}"


def resolve_extraction_id(
    trajectories: list[tuple[str, str, Path]],
    *,
    explicit_extraction_id: str | None,
    job_id: str | None,
) -> str:
    """Resolve the final ID, giving an explicit operator value highest priority."""
    if explicit_extraction_id:
        return slug_filename_component(explicit_extraction_id, fallback="trajectory")
    return extraction_id(
        [path for _stage, _attempt, path in trajectories], job_id=job_id
    )


def collect_review_memory_trajectories(
    review_artifact_root: Path,
) -> list[tuple[str, str, Path]]:
    """Collect memory-eligible trajectories from one published review artifact."""
    root = review_artifact_root.expanduser().resolve()
    return collect_published_trajectories(root)


def _published_trajectory_stage_attempt(trajectory: Path) -> tuple[str, str]:
    order, stage, attempt = (trajectory.stem.split("-", 2) + ["", ""])[:3]
    if not order.isdecimal() or not stage or not attempt:
        raise ValueError(
            "Published trajectory files must be named "
            f"<order>-<stage>-<attempt>{TRAJECTORY_SUFFIX}: {trajectory}"
        )
    return stage, attempt


def collect_published_trajectories(
    review_artifact_root: Path,
) -> list[tuple[str, str, Path]]:
    """Read the current flat ``trajectories/`` publication layout in filename order."""
    trajectories_root = review_trajectories_root(review_artifact_root)
    if not trajectories_root.is_dir():
        return []
    trajectories: list[tuple[str, str, Path]] = []
    for trajectory in sorted(trajectories_root.glob(f"*{TRAJECTORY_SUFFIX}")):
        stage, attempt = _published_trajectory_stage_attempt(trajectory)
        if stage not in PUBLISHED_TRAJECTORY_STAGES:
            continue
        trajectories.append((stage, attempt, trajectory))
    return trajectories


def collect_trajectories(paths: list[Path]) -> list[tuple[str, str, Path]]:
    """Resolve artifact directories or explicit trajectory files without duplicates."""
    trajectories: list[tuple[str, str, Path]] = []
    seen: set[Path] = set()

    for path in paths:
        expanded = path.expanduser()
        if expanded.exists() and expanded.is_dir():
            source_refs = collect_review_memory_trajectories(path)
        else:
            if not expanded.is_file():
                raise FileNotFoundError(path)
            source_refs = [(expanded.stem, expanded.stem, expanded)]
        for stage, attempt, source in source_refs:
            resolved = source.resolve()
            if resolved in seen:
                continue
            seen.add(resolved)
            trajectories.append((stage, attempt, resolved))

    return trajectories


def stage_trajectories(
    trajectories: list[tuple[str, str, Path]], destination: Path
) -> list[tuple[str, Path]]:
    """Copy trajectories into a deterministic extractor-visible sequence."""
    destination.mkdir(parents=True, exist_ok=True)
    entries: list[tuple[str, Path]] = []
    for index, (stage, attempt, source) in enumerate(trajectories, start=1):
        label = (
            slug_filename_component(stage, fallback="trajectory")
            if stage == attempt
            else "-".join(
                (
                    slug_filename_component(stage, fallback="trajectory"),
                    slug_filename_component(attempt, fallback="trajectory"),
                )
            )
        )
        target = trajectory_path(
            destination,
            name=f"{index:04d}-{label}",
        )
        shutil.copy2(source, target)
        mounted = Path("/") / TRAJECTORIES_DIRNAME / target.name
        display = stage if stage == attempt else f"{stage} {attempt}"
        entries.append((display, mounted))

    return entries


def build_observation_document(
    *,
    source_workflow: str | None,
    run_id: str | None,
    staged_trajectories: list[tuple[str, Path]],
    observation_markdown: str,
) -> str:
    """Render one observation body with stable provenance metadata."""
    stage_labels = [label for label, _mounted in staged_trajectories]
    lines = [
        "## Provenance",
        "",
    ]
    if source_workflow:
        lines.append(f"- Source workflow: `{source_workflow}`")
    if run_id:
        lines.append(f"- Run id: `{run_id}`")
    lines.append(f"- Stages: {', '.join(stage_labels)}")
    lines.extend(
        [
            "",
            "## Observation",
            "",
        ]
    )
    return "\n".join(lines) + "\n" + observation_markdown.rstrip() + "\n"


async def _generate_memory_observation(
    trajectories: list[tuple[str, str, Path]],
    *,
    deployment: str | None,
    resolved_extraction_id: str,
    source_workflow: str | None,
    run_id: str | None,
    extractor_trajectory_path: Path,
) -> MemoryObservationPreviewResult:
    async with temporary_directory(prefix="sec-review-memory-extractor-") as temp_root:
        staged_trajectory_root = temp_root / "trajectories"
        staged_trajectories = await run_blocking_io(
            stage_trajectories, trajectories, staged_trajectory_root
        )
        backend = create_memory_extractor_backend()
        model = create_chat_model(
            agent_name=MEMORY_EXTRACTOR_AGENT_NAME,
            deployment_override=deployment,
        )
        async with amanaged_backend(backend):
            structured_result = await run_memory_extractor_agent(
                model=model,
                deployment_override=deployment,
                backend=backend,
                user_prompt=build_extractor_prompt(staged_trajectories),
                source_trajectory_root=staged_trajectory_root,
                extractor_trajectory_path=extractor_trajectory_path,
            )

        observation_bodies = structured_result.observations
        if not observation_bodies:
            return MemoryObservationPreviewResult(
                extraction_id=resolved_extraction_id,
                skipped=True,
                summary="No durable memory observation produced.",
                extractor_trajectory_path=extractor_trajectory_path,
            )

        return MemoryObservationPreviewResult(
            extraction_id=resolved_extraction_id,
            skipped=False,
            summary="Durable memory observation produced.",
            extractor_trajectory_path=extractor_trajectory_path,
            observations=[
                build_observation_document(
                    source_workflow=source_workflow,
                    run_id=run_id,
                    staged_trajectories=staged_trajectories,
                    observation_markdown=body,
                )
                for body in observation_bodies
            ],
        )


async def preview_memory_observation_from_paths(
    trajectory_paths: list[Path],
    *,
    deployment: str | None = None,
    extraction_id_value: str | None = None,
    job_id: str | None = None,
    source_workflow: str | None = None,
    run_id: str | None = None,
    extractor_trajectory_path: Path,
) -> MemoryObservationPreviewResult:
    """Generate an observation preview and extractor trajectory from trajectories."""
    trajectories = collect_trajectories(trajectory_paths)
    resolved_extraction_id = resolve_extraction_id(
        trajectories,
        explicit_extraction_id=extraction_id_value,
        job_id=job_id,
    )
    if not trajectories:
        return MemoryObservationPreviewResult(
            extraction_id=resolved_extraction_id,
            skipped=True,
            summary="No trajectory files found.",
        )
    return await _generate_memory_observation(
        trajectories,
        deployment=deployment,
        resolved_extraction_id=resolved_extraction_id,
        source_workflow=source_workflow,
        run_id=run_id,
        extractor_trajectory_path=extractor_trajectory_path,
    )


__all__ = [
    "MemoryObservationPreviewResult",
    "build_observation_document",
    "collect_published_trajectories",
    "collect_review_memory_trajectories",
    "collect_trajectories",
    "extraction_id",
    "preview_memory_observation_from_paths",
    "resolve_extraction_id",
    "stage_trajectories",
]

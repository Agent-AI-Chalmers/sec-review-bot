import hashlib
from dataclasses import dataclass
from datetime import timedelta
from typing import Any, Literal

from temporalio import activity, workflow

from sec_review_agents.artifacts.reference import ArtifactReference
from sec_review_agents.runtime.blocking_io import run_blocking_io, temporary_directory
from sec_review_agents.temporal.support import (
    ACTIVITY_HEARTBEAT_TIMEOUT,
    activity_retry_policy,
)


@dataclass(frozen=True)
class MemoryExtractionRequest:
    """Extract durable memory from one unit in an immutable execution archive."""

    source_workflow: str
    run_id: str
    unit_id: str
    execution_archive: ArtifactReference
    timeout_seconds: int


@dataclass(frozen=True)
class MemoryExtractionRegistrationPayload:
    extraction_id: str
    source_workflow: str
    source_run_id: str
    source_unit_id: str
    execution_archive_digest: str
    trajectory_reference: ArtifactReference
    observations: list[dict[str, str]]
    skipped: bool
    summary: str
    observation_produced: bool

    def __post_init__(self) -> None:
        string_fields = (
            self.extraction_id,
            self.source_workflow,
            self.source_run_id,
            self.source_unit_id,
            self.execution_archive_digest,
            self.summary,
        )
        if any(not isinstance(value, str) for value in string_fields):
            raise TypeError("Memory extraction provenance and summary must be strings.")
        if not isinstance(self.trajectory_reference, ArtifactReference):
            raise TypeError("Memory extraction trajectory_reference is invalid.")
        if not isinstance(self.observations, list):
            raise TypeError("Memory extraction observations must be a list.")
        observation_ids: set[str] = set()
        for observation in self.observations:
            if not isinstance(observation, dict) or set(observation) != {
                "observation_id",
                "body_markdown",
            }:
                raise ValueError(
                    "Each observation requires observation_id and body_markdown."
                )
            if any(
                not isinstance(value, str) or not value.strip()
                for value in observation.values()
            ):
                raise ValueError("Observation fields must be non-empty strings.")
            observation_id = observation["observation_id"]
            if observation_id in observation_ids:
                raise ValueError("Observation IDs must be unique within an extraction.")
            observation_ids.add(observation_id)
        if not isinstance(self.skipped, bool):
            raise TypeError("Memory extraction skipped must be a boolean.")
        if not isinstance(self.observation_produced, bool):
            raise TypeError("Memory extraction observation_produced must be a boolean.")
        observation_exists = bool(self.observations)
        if self.observation_produced is not observation_exists:
            raise ValueError(
                "Memory extraction observation_produced must match observations."
            )
        if self.skipped is observation_exists:
            raise ValueError(
                "Memory extraction skipped must be false exactly when an observation exists."
            )


@dataclass(frozen=True)
class MemoryExtractionPreparationResult:
    kind: Literal["disabled", "prepared"]
    registration_payload: MemoryExtractionRegistrationPayload | None = None
    reason: str | None = None

    def __post_init__(self) -> None:
        if self.kind == "disabled":
            if (
                self.registration_payload is not None
                or not isinstance(self.reason, str)
                or not self.reason.strip()
            ):
                raise ValueError(
                    "Disabled extraction preparation requires only a reason."
                )
            return
        if self.kind == "prepared":
            if (
                not isinstance(
                    self.registration_payload, MemoryExtractionRegistrationPayload
                )
                or self.reason is not None
            ):
                raise ValueError(
                    "Prepared extraction requires only a registration payload."
                )
            return
        raise ValueError(
            f"Unsupported memory extraction preparation kind: {self.kind!r}"
        )


def memory_extraction_workflow_id(
    *,
    execution_archive_digest: str,
    unit_id: str,
) -> str:
    """Return the stable Temporal identity for one trajectory unit."""
    identity = f"{execution_archive_digest}\0{unit_id}".encode()
    return f"memory-extraction:{hashlib.sha256(identity).hexdigest()}"


async def prepare_memory_extraction(
    request: MemoryExtractionRequest,
    *,
    deployment: str | None = None,
) -> MemoryExtractionRegistrationPayload:
    from sec_review_agents.agents.memory_extractor.agent import (
        MEMORY_EXTRACTOR_AGENT_NAME,
    )
    from sec_review_agents.artifacts.s3_adapter import (
        planned_s3_artifact,
        publish_immutable_s3_artifact,
        s3_artifact_exists,
    )
    from sec_review_agents.execution_archives.bundle import (
        materialize_archive_trajectory_unit,
    )
    from sec_review_agents.memory.catalog_client import configured_memory_catalog_client
    from sec_review_agents.memory.extractor import (
        preview_memory_observation_from_paths,
    )
    from sec_review_agents.memory.trajectory_artifact import (
        build_memory_agent_trajectory,
        memory_agent_trajectory_s3_key,
    )
    from sec_review_agents.runtime.trajectories import trajectory_path

    catalog = configured_memory_catalog_client()
    if catalog is None:
        raise RuntimeError("Memory catalog is required for extraction publication.")
    reference = request.execution_archive
    extraction_id = memory_extraction_workflow_id(
        execution_archive_digest=reference.digest,
        unit_id=request.unit_id,
    )
    publications = await run_blocking_io(
        catalog.list_extraction_publications, extraction_id
    )
    for publication in publications:
        intent = publication["intent"]
        registration = intent["registration"]
        if (
            registration["source_run_id"],
            registration["source_unit_id"],
            registration["source_workflow"],
            registration["execution_archive_digest"],
        ) != (
            request.run_id,
            request.unit_id,
            request.source_workflow,
            reference.digest,
        ):
            raise RuntimeError(
                "Stored extraction publication provenance does not match the request."
            )
        if await run_blocking_io(
            s3_artifact_exists,
            ArtifactReference.from_mapping(
                intent["registration"]["trajectory_reference"]
            ),
        ):
            await run_blocking_io(catalog.confirm_extraction_publication, intent)
            return _registration_payload(intent)
        if publication["status"] == "selected":
            raise RuntimeError("Selected extraction publication artifact is missing.")
    async with temporary_directory(prefix="sec-review-extraction-input-") as temp_root:
        materialized = await run_blocking_io(
            materialize_archive_trajectory_unit,
            reference,
            run_id=request.run_id,
            unit_id=request.unit_id,
            destination=temp_root / "execution-archive",
        )
        extractor_trajectory_path = trajectory_path(
            temp_root / "memory-agent-trajectories",
            name="extractor",
        )
        preview = await preview_memory_observation_from_paths(
            list(materialized.trajectory_paths),
            deployment=deployment,
            extraction_id_value=extraction_id,
            job_id=extraction_id,
            source_workflow=request.source_workflow,
            run_id=request.run_id,
            extractor_trajectory_path=extractor_trajectory_path,
        )
        if preview.extractor_trajectory_path is None:
            raise RuntimeError("Memory extraction did not record its trajectory.")
        local = await run_blocking_io(
            build_memory_agent_trajectory,
            trajectory_path=preview.extractor_trajectory_path,
            output_dir=temp_root / "published-trajectories",
        )
        key = memory_agent_trajectory_s3_key(
            agent_name=MEMORY_EXTRACTOR_AGENT_NAME, digest=local.digest
        )
        remote = planned_s3_artifact(local, key=key)
        intent = {
            "registration": {
                "extraction_id": extraction_id,
                "source_workflow": request.source_workflow,
                "source_run_id": request.run_id,
                "source_unit_id": request.unit_id,
                "execution_archive_digest": reference.digest,
                "trajectory_reference": remote.as_dict(),
                "observations": [
                    {
                        "observation_id": f"{extraction_id}:observation:{index:04d}",
                        "body_markdown": body,
                    }
                    for index, body in enumerate(preview.observations, start=1)
                ],
            },
            "summary": preview.summary,
        }
        await run_blocking_io(catalog.reserve_extraction_publication, intent)
        await run_blocking_io(
            publish_immutable_s3_artifact,
            local,
            key=key,
            description="memory extraction trajectory",
        )
        await run_blocking_io(catalog.confirm_extraction_publication, intent)
        return _registration_payload(intent)


def _registration_payload(
    intent: dict[str, Any],
) -> MemoryExtractionRegistrationPayload:
    registration = intent["registration"]
    observations = registration["observations"]
    return MemoryExtractionRegistrationPayload(
        extraction_id=registration["extraction_id"],
        source_workflow=registration["source_workflow"],
        source_run_id=registration["source_run_id"],
        source_unit_id=registration["source_unit_id"],
        execution_archive_digest=registration["execution_archive_digest"],
        trajectory_reference=ArtifactReference.from_mapping(
            registration["trajectory_reference"]
        ),
        observations=observations,
        skipped=not observations,
        summary=intent["summary"],
        observation_produced=bool(observations),
    )


@activity.defn
async def prepare_memory_extraction_activity(
    request: MemoryExtractionRequest,
) -> MemoryExtractionPreparationResult:
    from sec_review_agents.features import memory_processing_enabled
    from sec_review_agents.memory.catalog_client import (
        configured_memory_catalog_client,
    )

    if not memory_processing_enabled():
        return MemoryExtractionPreparationResult(
            kind="disabled",
            reason="AGENT_MEMORY_PROCESSING_ENABLED is false.",
        )
    if configured_memory_catalog_client() is None:
        raise ValueError(
            "AGENT_MEMORY_CATALOG_URL is required when memory processing is enabled."
        )
    return MemoryExtractionPreparationResult(
        kind="prepared",
        registration_payload=await prepare_memory_extraction(request),
    )


@activity.defn
def register_memory_extraction_activity(
    payload: MemoryExtractionRegistrationPayload,
) -> dict[str, Any]:
    from temporalio.exceptions import ApplicationError

    from sec_review_agents.memory.catalog_client import (
        MemoryCatalogConflictError,
        configured_memory_catalog_client,
    )

    catalog_client = configured_memory_catalog_client()
    if catalog_client is None:
        raise RuntimeError("Memory catalog is required to register an extraction.")
    try:
        catalog_client.register_extraction(
            extraction_id=payload.extraction_id,
            source_workflow=payload.source_workflow,
            source_run_id=payload.source_run_id,
            source_unit_id=payload.source_unit_id,
            execution_archive_digest=payload.execution_archive_digest,
            trajectory_reference=payload.trajectory_reference,
            observations=payload.observations,
        )
    except MemoryCatalogConflictError as error:
        raise ApplicationError(
            str(error),
            type="MEMORY_CATALOG_EXTRACTION_CONFLICT",
            non_retryable=True,
        ) from error
    return {
        "ok": True,
        "skipped": payload.skipped,
        "summary": payload.summary,
        "extraction_id": payload.extraction_id,
        "observation_produced": payload.observation_produced,
        "trajectory_reference": payload.trajectory_reference.as_dict(),
    }


@workflow.defn
class MemoryExtractionWorkflow:
    @workflow.run
    async def run(self, request: MemoryExtractionRequest) -> dict[str, Any]:
        activity_timeout = timedelta(seconds=request.timeout_seconds)
        prepared = await workflow.execute_activity(
            prepare_memory_extraction_activity,
            request,
            schedule_to_close_timeout=activity_timeout,
            heartbeat_timeout=min(ACTIVITY_HEARTBEAT_TIMEOUT, activity_timeout),
            retry_policy=activity_retry_policy(),
        )
        if prepared.kind == "disabled":
            assert prepared.reason is not None
            return {"ok": True, "skipped": True, "reason": prepared.reason}
        assert prepared.registration_payload is not None
        return await workflow.execute_activity(
            register_memory_extraction_activity,
            prepared.registration_payload,
            schedule_to_close_timeout=activity_timeout,
            retry_policy=activity_retry_policy(),
        )


__all__ = [
    "MemoryExtractionPreparationResult",
    "MemoryExtractionRegistrationPayload",
    "MemoryExtractionRequest",
    "MemoryExtractionWorkflow",
    "memory_extraction_workflow_id",
    "prepare_memory_extraction",
    "prepare_memory_extraction_activity",
    "register_memory_extraction_activity",
]

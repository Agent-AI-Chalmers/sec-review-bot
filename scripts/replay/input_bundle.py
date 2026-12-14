import json
from pathlib import Path
from typing import Any

from sec_review_agents.entrypoints.input_preparation import prepare_workflow_input
from sec_review_agents.utils.env import env_value
from sec_review_agents.workflows.prepared_input import PreparedRepositoryInput
from sec_review_agents.workspace.snapshots import (
    ARTIFACT_WORKSPACE_DIR_NAME,
    restore_workspace_from_snapshot_tar,
)

INPUT_BUNDLE_MANIFEST_NAME = "manifest.json"
ARTIFACT_ROOT_ENV = "SEC_REVIEW_AGENT_ARTIFACT_ROOT"


def materialize_replay_input(
    public_input: dict[str, Any], *, input_root: Path, artifact_root: Path
) -> PreparedRepositoryInput:
    """Materialize repository input before replaying its internal stages."""
    prepared = prepare_workflow_input(
        public_input,
        "repository-review",
        input_root_path=input_root,
        artifact_root_path=artifact_root,
    )
    if not isinstance(prepared, PreparedRepositoryInput):
        raise TypeError("Repository replay requires prepared repository input.")
    return prepared


def read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def replay_run_id(run_artifacts: Path) -> str:
    # Local runs use <run-id>/artifacts, workers use artifacts/<run-id>.
    if run_artifacts.name == "artifacts":
        return run_artifacts.parent.name
    return run_artifacts.name


def default_replay_input_path(run_artifacts: Path) -> Path:
    root = run_artifacts.parent
    if run_artifacts.name != "artifacts":
        root = root.parent
    return root / "repository-review-input.json"


def default_replay_artifact_root(
    *, input_bundle_root: Path, run_id: str | None = None
) -> Path:
    configured_root = env_value(ARTIFACT_ROOT_ENV)
    if configured_root is not None:
        if not run_id:
            raise ValueError(
                f"{ARTIFACT_ROOT_ENV} requires run_id to derive replay artifact root."
            )
        return Path(configured_root) / run_id
    return input_bundle_root.parent / "artifacts"


def read_replay_workspace_snapshot_path(input_bundle_root: Path) -> Path:
    manifest_path = input_bundle_root / INPUT_BUNDLE_MANIFEST_NAME
    manifest = read_json(manifest_path)
    if not isinstance(manifest, dict):
        raise TypeError(f"Input bundle manifest must be an object: {manifest_path}")

    section = manifest.get("workspace")
    if not isinstance(section, dict):
        raise TypeError("Input bundle manifest missing section: workspace")
    value = section.get("snapshot")
    if not isinstance(value, str) or not value.strip():
        raise ValueError("Input bundle manifest missing path: workspace")
    path = Path(value.strip())
    if path.is_absolute() or ".." in path.parts:
        raise ValueError(f"Input bundle manifest path must be bundle-relative: {value}")
    return input_bundle_root / path


def restore_replay_workspace(
    *,
    input_bundle_root: Path,
    artifact_root: Path,
) -> Path:
    return restore_workspace_from_snapshot_tar(
        tar_path=read_replay_workspace_snapshot_path(input_bundle_root),
        destination_path=artifact_root / ARTIFACT_WORKSPACE_DIR_NAME,
    )

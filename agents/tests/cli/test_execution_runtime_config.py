from copy import deepcopy
from dataclasses import replace

import pytest

from sec_review_agents.cli.local_execution import build_local_workflow_request
from sec_review_agents.runtime.runtime_config import runtime_context_from_config
from sec_review_agents.workflows.prepared_input import PreparedIssueInput


@pytest.mark.parametrize("memory", [True, False])
def test_local_execution_applies_runtime_policy_outside_prepared_input(
    monkeypatch, local_issue, memory
):
    """Evaluation supplies per-case resources locally, outside the public handoff."""
    monkeypatch.setenv("EXECUTION_ALLOW_WORKSPACE_IMAGE_OVERRIDE", "true")
    monkeypatch.setenv("AGENT_MEMORY_PROCESSING_ENABLED", str(memory))
    monkeypatch.setenv(
        "SEC_REVIEW_AGENT_ARTIFACT_ROOT", str(local_issue.local_root_path / "worker")
    )
    bundle = replace(
        local_issue,
        runtime_config={
            "workspace_image": "  evaluation:latest  ",
            "workspace_path": "/app/repo",
        },
    )
    original = deepcopy(bundle.input)
    request = build_local_workflow_request(bundle, timeout_seconds=37)
    assert request.run_id == bundle.run_id
    assert request.workflow == bundle.workflow
    assert request.timeout_seconds == 37
    assert request.runtime_context == {
        "workspace_image": "evaluation:latest",
        "workspace_path": "/app/repo",
    }
    assert request.post_processing.memory_processing_enabled is memory
    assert request.post_processing.execution_archive_scheme == "file"
    prepared = request.prepared_input
    assert isinstance(prepared, PreparedIssueInput)
    assert prepared.issue == original["issue"]
    assert prepared.artifact_root_path == str(bundle.artifact_root_path)
    assert prepared.workspace_snapshot_tar_path == str(
        bundle.input_root_path / "workspace.snapshot.tar"
    )
    assert {"workspace_image", "runtime_context", "run_id"}.isdisjoint(
        prepared.model_dump()
    )
    assert bundle.input == original


def test_execution_runtime_config_requires_opt_in_for_image_overrides(monkeypatch):
    config = {"workspace_image": "benchmark-image:latest"}
    monkeypatch.delenv("EXECUTION_ALLOW_WORKSPACE_IMAGE_OVERRIDE", raising=False)
    with pytest.raises(ValueError, match="override is disabled"):
        runtime_context_from_config(config)

    monkeypatch.setenv("EXECUTION_ALLOW_WORKSPACE_IMAGE_OVERRIDE", "true")
    assert runtime_context_from_config(config) == config


@pytest.mark.parametrize(
    ("config", "reason"),
    [
        ([], "object"),
        ({"workspace_image": ""}, "workspace_image"),
        ({"workspace_image": "   "}, "workspace_image"),
        ({"workspace_image": False}, "workspace_image"),
        ({"extraRuntimeKnob": True}, "unsupported key"),
    ],
)
def test_invalid_local_runtime_options_are_rejected_even_when_enabled(
    monkeypatch, config, reason
):
    monkeypatch.setenv("EXECUTION_ALLOW_WORKSPACE_IMAGE_OVERRIDE", "true")
    with pytest.raises(ValueError, match=reason):
        runtime_context_from_config(config)

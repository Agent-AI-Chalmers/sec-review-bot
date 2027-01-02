import json
import subprocess
import tempfile
from functools import partial
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from langchain_core.messages import AIMessage

from sec_review_agents.agents.mitigation.model import MitigationOutput
from sec_review_agents.agents.verification.model import VerificationOutput
from sec_review_agents.filesystem.backend_factory import BackendConfig
from sec_review_agents.filesystem.path_views import workspace_view
from sec_review_agents.review_stages.feedback_loop import (
    archive_initial_feedback_attempt,
    feedback_retry_context,
)
from sec_review_agents.review_stages.mitigation import stage as mitigation
from sec_review_agents.review_stages.verification import stage as verification
from sec_review_agents.runtime.trajectories import (
    TrajectoryWriter,
    read_trajectory_messages,
)
from sec_review_agents.workspace.commits import resolve_workspace_commit
from sec_review_agents.workspace.snapshots import create_workspace_snapshot_tar


def _retry(index=1):
    return feedback_retry_context(
        retry_index=index, mitigation_result=None, verifier_result=None
    )


@pytest.mark.parametrize("attempt", ["initial", "retry-1"])
def test_reset_removes_latest_and_stale_attempts_but_preserves_the_initial_archive(
    tmp_path, attempt
):
    repair = tmp_path / "mitigator"
    verify = tmp_path / "verifier"
    for root in [repair, verify]:
        (root / "trajectories").mkdir(parents=True)
    initial = {
        repair / "workspace.initial.patch",
        repair / "mitigation-result.initial.json",
        verify / "verification-result.initial.json",
        repair / "trajectories/initial.jsonl",
        verify / "trajectories/initial.jsonl",
    }
    latest = {
        repair / "workspace.patch",
        repair / "mitigation-result.json",
        verify / "verification-result.json",
    }
    retry = {
        path.with_name(path.name.replace("initial", "retry-1")) for path in initial
    }
    keep = {repair / "unrelated.txt", verify / "trajectories/other.jsonl"}
    for path in initial | latest | retry | keep:
        path.write_text(path.name)
    mitigation.reset_mitigation_attempt_artifacts(
        mitigator_artifacts_path=repair, attempt_label=attempt
    )
    verification.reset_verification_attempt_artifacts(verify, attempt_label=attempt)
    expected = keep | initial if attempt == "retry-1" else keep
    assert {p: p.read_text() for p in tmp_path.rglob("*") if p.is_file()} == {
        p: p.name for p in expected
    }


def test_only_the_first_retry_archives_the_initial_patch_and_both_results(tmp_path):
    repair = tmp_path / "mitigator"
    verify = tmp_path / "verifier"
    repair.mkdir()
    verify.mkdir()
    files = {
        repair / "workspace.patch": repair / "workspace.initial.patch",
        repair / "mitigation-result.json": repair / "mitigation-result.initial.json",
        verify / "verification-result.json": verify
        / "verification-result.initial.json",
    }
    for index in (1, 2):
        for current in files:
            current.write_text(f"{current.name} version {index}")
        archive_initial_feedback_attempt(
            mitigator_root=repair, verifier_root=verify, retry_context=_retry(index)
        )
        for current, archived in files.items():
            assert current.read_text() == f"{current.name} version {index}"
            assert archived.read_text() == f"{current.name} version 1"


def _git(root: Path, *args: str) -> None:
    subprocess.run(["git", *args], cwd=root, capture_output=True, check=True)


@pytest.fixture
def snapshot(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENT_MEMORY_CONSUMPTION_ENABLED", "0")
    root = tmp_path / "repo"
    root.mkdir()
    _git(root, "init")
    _git(root, "config", "user.name", "Test")
    _git(root, "config", "user.email", "test@example.com")
    (root / "app.txt").write_text("original\n")
    _git(root, "add", "app.txt")
    _git(root, "commit", "-m", "baseline")
    path = create_workspace_snapshot_tar(
        workspace_path=root, tar_path=tmp_path / "workspace.tar"
    )
    return path, resolve_workspace_commit(root)


def _backend(workspace: Path, *, location="/workspace") -> BackendConfig:
    config = BackendConfig(
        backend_kind="local",
        container_name_prefix="test",
        path_views=[
            workspace_view(host_path=workspace, agent_path=location, writable=True)
        ],
    )
    if location != "/workspace":
        config["working_directory"] = location
    return config


def _record_attempt(args, root, label, published, content):
    local = root / "trajectories" / f"{label}.jsonl"
    paths = args["trajectory_paths"]
    assert paths == ((local, published) if published else (local,))
    assert not any(path.exists() for path in paths)
    location = "/repo" if label == "retry-1" else "/workspace"
    assert args["workspace_root"] == location
    file = args["backend"].read(f"{location}/app.txt").file_data
    assert file and file["content"] == content
    assert args["memory_enabled"] is False
    assert args["agent_name"] == root.name
    assert args["user_prompt"] == "task"
    assert args["system_prompt"] == "system"
    assert args["filesystem_system_prompt"] == "files"
    message = f"{root.name} {label}"
    TrajectoryWriter(paths).write_messages([AIMessage(content=message)])
    for path in paths:
        assert read_trajectory_messages(path)[0]["content"] == message


@pytest.mark.asyncio
@pytest.mark.parametrize("label", ["initial", "retry-1"])
async def test_verifier_receives_a_fresh_snapshot_with_only_committed_changes(
    tmp_path, monkeypatch, snapshot, label
):
    """The retry spans two commits. A dirty file must not replace either one in the export."""
    repair = tmp_path / "mitigator"
    verify = tmp_path / "verifier"
    tar, baseline = snapshot
    retry = _retry() if label == "retry-1" else None
    published_patch = tmp_path / "published-mitigation.jsonl" if retry else None
    published_verification = (
        tmp_path / "published-verification.jsonl" if retry else None
    )
    if published_patch:
        published_patch.write_text("stale")
    stale_trace = repair / "trajectories" / f"{label}.jsonl"
    stale_trace.parent.mkdir(parents=True)
    stale_trace.write_text("stale")
    backend = partial(_backend, location="/repo" if retry else "/workspace")
    workspaces = []

    async def edit(**args):
        root = args["workspace_root_path"]
        workspaces.append(root)
        assert root.parent == Path(tempfile.gettempdir())
        assert root.name.startswith("sec-review-mitigation-")
        assert args["workspace_snapshot_tar_path"] == tar
        assert args["baseline_commit"] == baseline
        assert (root / "app.txt").read_text() == "original\n"
        _record_attempt(args, repair, label, published_patch, "original\n")
        if retry:
            (root / "app.txt").write_text("fixed\n")
            _git(root, "commit", "-am", "repair")
            (root / "regression.txt").write_text("test evidence\n")
            _git(root, "add", "regression.txt")
            _git(root, "commit", "-m", "regression")
        (root / "app.txt").write_text("uncommitted\n")
        return MitigationOutput(overview=f"Edit {label}")

    monkeypatch.setattr(mitigation, "run_mitigation_agent", edit)
    change = await mitigation.run_mitigation_stage(
        agent_name=repair.name,
        mitigator_artifacts_path=repair,
        workspace_snapshot_tar_path=tar,
        retry_context=retry,
        published_trajectory_path=published_patch,
        build_backend_config=backend,
        system_prompt="system",
        filesystem_system_prompt="files",
        user_prompt="task",
    )
    assert not workspaces[0].exists()
    assert change.overview == f"Edit {label}"
    expected = (
        {"app.txt": "fixed\n", "regression.txt": "test evidence\n"} if retry else {}
    )
    assert {
        file["path"]: file.get("content") for file in change.file_changes
    } == expected
    assert bool(change.patch_diff) == bool(retry)

    def verification_backend(root):
        workspaces.append(root)
        assert root.parent == Path(tempfile.gettempdir())
        assert root.name.startswith("sec-review-verifier-")
        assert resolve_workspace_commit(root) == baseline
        assert {p.name: p.read_text() for p in root.glob("*.txt")} == (
            expected or {"app.txt": "original\n"}
        )
        return backend(root)

    output = VerificationOutput(
        overview=f"Verified {label}",
        target_claim="Cart behavior",
        coverage="full",
        next_step="none",
        validation_level="static",
        regression="not-run",
        evidence=["Checked the files."],
        residual_risks=["No runtime check."],
    )

    async def inspect(**args):
        _record_attempt(
            args,
            verify,
            label,
            published_verification,
            expected.get("app.txt", "original\n"),
        )
        return output

    monkeypatch.setattr(verification, "run_verification_agent", inspect)
    checked = await verification.run_verification_stage(
        agent_name=verify.name,
        verifier_artifacts_path=verify,
        attempt_label=verification.verification_attempt_label(retry),
        workspace_snapshot_tar_path=tar,
        workspace_patch=change.patch_diff or None,
        published_trajectory_path=published_verification,
        build_backend_config=verification_backend,
        system_prompt="system",
        filesystem_system_prompt="files",
        user_prompt="task",
    )
    assert len(workspaces) == 2 and not workspaces[1].exists()
    assert checked.model_dump() == output.model_dump()
    for suffix in ["", ".retry-1"] if retry else [""]:
        assert (repair / f"workspace{suffix}.patch").read_text() == change.patch_diff
        assert json.loads(
            (repair / f"mitigation-result{suffix}.json").read_text()
        ) == change.model_dump(mode="json")
        assert json.loads(
            (verify / f"verification-result{suffix}.json").read_text()
        ) == checked.model_dump(mode="json")
    assert not list(tmp_path.rglob("*.initial.*"))


@pytest.mark.asyncio
async def test_missing_seed_stops_before_the_agent_starts(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENT_MEMORY_CONSUMPTION_ENABLED", "0")
    invoke = AsyncMock()
    monkeypatch.setattr(mitigation, "run_mitigation_agent", invoke)
    with pytest.raises(FileNotFoundError):
        await mitigation.run_mitigation_stage(
            agent_name="mitigator",
            mitigator_artifacts_path=tmp_path / "mitigator",
            workspace_snapshot_tar_path=tmp_path / "missing.tar",
            retry_context=None,
            build_backend_config=_backend,
            system_prompt="system",
            filesystem_system_prompt="files",
            user_prompt="task",
        )
    invoke.assert_not_called()

import tempfile
import uuid
from pathlib import Path
from unittest.mock import patch

import pytest
from deepagents.backends import CompositeBackend
from deepagents.middleware.skills import SkillsMiddleware

from sec_review_agents.agents.analysis.pull_request import (
    build_pr_analyzer_backend_config,
)
from sec_review_agents.agents.analysis.repository import (
    build_repository_analyzer_backend_config,
)
from sec_review_agents.agents.cvss.repository import create_repository_cvss_backend
from sec_review_agents.agents.delivery_planning.backend import (
    create_repository_delivery_planning_backend,
)
from sec_review_agents.agents.discovery.backend import (
    create_repository_discovery_backend,
)
from sec_review_agents.agents.mitigation.pull_request import (
    build_pr_mitigation_backend_config,
)
from sec_review_agents.agents.mitigation.repository import (
    build_repository_mitigation_backend_config,
)
from sec_review_agents.agents.patch_synthesis.backend import (
    create_patch_synthesis_backend,
)
from sec_review_agents.agents.triage.backend import (
    create_repository_triage_backend,
)
from sec_review_agents.agents.verification.pull_request import (
    build_pr_verification_backend_config,
)
from sec_review_agents.agents.verification.repository import (
    build_repository_verification_backend_config,
)
from sec_review_agents.filesystem.backend_factory import create_backend_with_path_views

pytestmark = pytest.mark.integration

_REVIEW_SKILLS = {
    "web-security",
    "ci-security",
    "memory-numeric-safety",
    "cryptography-security",
    "concurrency-resource-security",
    "os-boundary-security",
    "parser-protocol-security",
    "software-supply-chain-security",
    "authorization-security",
}


def _assert_read_only_skills(backend: CompositeBackend, expected: set[str]) -> None:
    middleware = SkillsMiddleware(backend=backend, sources=["/skills/"])
    update = middleware.before_agent(
        {"messages": []},
        None,  # ty: ignore[invalid-argument-type]  # Metadata loading does not use the runtime.
        {},
    )
    assert update is not None
    skills = update.get("skills_metadata") or []
    assert {skill["name"]: skill["path"] for skill in skills} == {
        name: f"/skills/{name}/SKILL.md" for name in expected
    }
    assert backend.write("/skills/new.txt", "no").error is not None
    listing = backend.ls("/skills/")
    assert {entry["path"] for entry in listing.entries or []} == {
        f"/skills/{name}/" for name in expected
    }


@pytest.mark.parametrize("enabled", [True, False])
def test_review_stages_mount_only_workspace_and_enabled_skills(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, enabled: bool
) -> None:
    """Run history and incremental windows are supplied outside the filesystem."""
    monkeypatch.setenv("AGENT_SKILLS_ENABLED", str(enabled))
    routes = {"/workspace/", "/skills/"} if enabled else {"/workspace/"}
    analysis = _REVIEW_SKILLS | {"cwe"}
    for config, expected in (
        (
            build_repository_analyzer_backend_config(workspace_root_path=tmp_path),
            analysis,
        ),
        (build_pr_analyzer_backend_config(workspace_root_path=tmp_path), analysis),
        (
            build_repository_verification_backend_config(workspace_root_path=tmp_path),
            _REVIEW_SKILLS,
        ),
        (
            build_pr_verification_backend_config(workspace_root_path=tmp_path),
            _REVIEW_SKILLS,
        ),
        (
            build_repository_mitigation_backend_config(workspace_root=tmp_path),
            _REVIEW_SKILLS,
        ),
        (build_pr_mitigation_backend_config(workspace_root=tmp_path), _REVIEW_SKILLS),
    ):
        config["backend_kind"] = "local"
        backend = create_backend_with_path_views(**config)
        assert isinstance(backend, CompositeBackend)
        stage = config["container_name_prefix"]
        assert set(backend.routes) == routes, stage
        if enabled:
            _assert_read_only_skills(backend, expected)
        result = backend.write(f"/workspace/{stage}.txt", stage)
        assert result.error is None, stage
        assert (tmp_path / f"{stage}.txt").read_text(encoding="utf-8") == stage


@pytest.mark.parametrize("enabled", [True, False])
def test_discovery_and_triage_mount_only_their_own_skills(
    monkeypatch: pytest.MonkeyPatch, enabled: bool
) -> None:
    monkeypatch.setenv("AGENT_SKILLS_ENABLED", str(enabled))
    for backend, expected in (
        (create_repository_discovery_backend(), _REVIEW_SKILLS),
        (create_repository_triage_backend(), {"scanner-finding-triage"}),
    ):
        assert isinstance(backend, CompositeBackend)
        assert set(backend.routes) == ({"/skills/"} if enabled else set())
        if enabled:
            _assert_read_only_skills(backend, expected)


def test_delivery_planning_mounts_read_only_patches_and_tmp(tmp_path: Path) -> None:
    patches = tmp_path / "patches"
    backend = create_repository_delivery_planning_backend(patch_root=patches)
    assert isinstance(backend, CompositeBackend)
    assert set(backend.routes) == {"/patches/", "/tmp/"}
    (patches / "fix.diff").write_text("diff", encoding="utf-8")
    patch_file = backend.read("/patches/fix.diff")
    assert patch_file.file_data is not None
    assert patch_file.file_data["content"] == "diff"
    assert backend.write("/patches/new.diff", "no").error is not None
    assert not (patches / "new.diff").exists()


def test_patch_synthesis_can_mount_only_a_read_only_workspace(tmp_path: Path) -> None:
    with patch(
        "sec_review_agents.filesystem.backend_selection.selected_sandbox_backend_kind",
        return_value="local",
    ):
        backend = create_patch_synthesis_backend(
            workspace_root_path=tmp_path, workspace_writable=False
        )
    assert isinstance(backend, CompositeBackend)
    assert set(backend.routes) == {"/workspace/"}
    assert backend.write("/workspace/new.txt", "no").error is not None
    assert not (tmp_path / "new.txt").exists()


def test_repository_cvss_writes_to_workspace_and_host_tmp(tmp_path: Path) -> None:
    backend = create_repository_cvss_backend(workspace_root_path=tmp_path)
    assert isinstance(backend, CompositeBackend)
    assert set(backend.routes) == {"/workspace/", "/tmp/"}
    assert backend.write("/workspace/index.txt", "index").error is None
    assert (tmp_path / "index.txt").read_text(encoding="utf-8") == "index"

    filename = f"ghsb-local-{uuid.uuid4().hex}.txt"
    host_path = Path(tempfile.gettempdir()) / filename
    try:
        assert backend.write(f"/tmp/{filename}", "ok").error is None
        assert host_path.read_text(encoding="utf-8") == "ok"
    finally:
        host_path.unlink(missing_ok=True)


def test_repository_verifier_rejects_missing_patched_workspace(tmp_path: Path) -> None:
    with pytest.raises(FileNotFoundError):
        build_repository_verification_backend_config(
            workspace_root_path=tmp_path / "missing-patched-workspace"
        )

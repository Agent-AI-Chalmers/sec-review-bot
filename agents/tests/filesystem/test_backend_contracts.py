import tempfile
import uuid
from pathlib import Path
from unittest.mock import patch

import pytest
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


def _routes_for(backend) -> dict:
    composite = getattr(backend, "composite", backend)
    routes = getattr(composite, "routes", None)
    if isinstance(routes, dict):
        return routes
    raise AssertionError("Expected backend to expose composite routes.")


def _default_routes_for(backend) -> dict:
    routes = getattr(backend, "routes", None)
    if isinstance(routes, dict):
        return routes
    composite = getattr(backend, "composite", backend)
    default_backend = getattr(composite, "default", None)
    if default_backend is None:
        default_backend = getattr(backend, "default_backend", None)
    routes = getattr(default_backend, "routes", None)
    if isinstance(routes, dict):
        return routes
    raise AssertionError("Expected backend default to expose composite routes.")


def _route_root(backend, route: str) -> Path:
    route_backend = _routes_for(backend)[route]
    root_dir = getattr(route_backend, "root_dir", None)
    if isinstance(root_dir, Path):
        return root_dir
    raise AssertionError(f"Expected {route} to route to a local filesystem backend.")


def _default_route_root(backend, route: str) -> Path:
    route_backend = _default_routes_for(backend)[route]
    root_dir = getattr(route_backend, "root_dir", None)
    if isinstance(root_dir, Path):
        return root_dir
    raise AssertionError(f"Expected {route} to route to a local filesystem backend.")


def _route_writable(backend, route: str) -> bool:
    return bool(getattr(_routes_for(backend)[route], "writable", False))


def _default_route_writable(backend, route: str) -> bool:
    return bool(getattr(_default_routes_for(backend)[route], "writable", False))


def _repository_analyzer_backend(workspace_root: Path):
    return create_backend_with_path_views(
        **build_repository_analyzer_backend_config(workspace_root_path=workspace_root)
    )


def _repository_mitigation_backend(*, workspace_root: Path):
    return create_backend_with_path_views(
        **build_repository_mitigation_backend_config(
            workspace_root=workspace_root,
        )
    )


def _repository_verification_backend(*, workspace_root_path: Path):
    return create_backend_with_path_views(
        **build_repository_verification_backend_config(
            workspace_root_path=workspace_root_path,
        )
    )


def test_repository_review_backends_materialize_agent_skill_views(
    tmp_path: Path,
) -> None:
    root = tmp_path
    local_root = root / "local"
    workspace = local_root / "workspace"
    run_artifacts = local_root / "artifacts" / "run-1"
    analyzer_artifacts = run_artifacts / "cases" / "case-1" / "analyzer"

    workspace.mkdir(parents=True, exist_ok=True)
    analyzer_artifacts.mkdir(parents=True, exist_ok=True)

    with (
        patch(
            "sec_review_agents.runtime.skills.tempfile.mkdtemp",
            side_effect=[
                str(root / "skills-root"),
                str(root / "skills-root-2"),
                str(root / "skills-root-3"),
                str(root / "skills-root-4"),
                str(root / "skills-root-5"),
                str(root / "skills-root-6"),
            ],
        ),
        patch(
            "sec_review_agents.filesystem.backend_selection.selected_sandbox_backend_kind",
            return_value="local",
        ),
    ):
        analyzer_backend = _repository_analyzer_backend(workspace)
        verification_backend = _repository_verification_backend(
            workspace_root_path=workspace,
        )
        mitigation_backend = _repository_mitigation_backend(
            workspace_root=workspace,
        )
        cvss_backend = create_repository_cvss_backend(workspace_root_path=workspace)
        delivery_planning_backend = create_repository_delivery_planning_backend(
            patch_root=local_root / "artifacts" / "delivery-planning" / "patches",
        )
        patch_synthesis_backend = create_patch_synthesis_backend(
            workspace_root_path=workspace,
            workspace_writable=False,
        )
        discovery_backend = create_repository_discovery_backend()
        triage_backend = create_repository_triage_backend()

    assert "/skills/" in _default_routes_for(analyzer_backend)
    assert "/skills/" in _default_routes_for(verification_backend)
    assert "/skills/" in _routes_for(mitigation_backend)
    assert _default_route_root(analyzer_backend, "/workspace/") == workspace
    assert _default_route_writable(analyzer_backend, "/workspace/")
    assert _default_route_root(verification_backend, "/workspace/") == workspace
    assert _default_route_writable(verification_backend, "/workspace/")
    assert _route_root(cvss_backend, "/workspace/") == workspace
    assert _route_writable(cvss_backend, "/workspace/")

    analyzer_skills_root = _default_route_root(analyzer_backend, "/skills/")
    mitigation_skills_root = _route_root(mitigation_backend, "/skills/")
    verifier_skills_root = _default_route_root(verification_backend, "/skills/")
    assert (analyzer_skills_root / "cwe").is_dir()
    assert (analyzer_skills_root / "web-security").is_dir()
    assert (analyzer_skills_root / "ci-security").is_dir()
    for skill_name in (
        "memory-numeric-safety",
        "cryptography-security",
        "concurrency-resource-security",
        "os-boundary-security",
        "parser-protocol-security",
        "software-supply-chain-security",
        "authorization-security",
    ):
        assert (analyzer_skills_root / skill_name).is_dir()
        assert (mitigation_skills_root / skill_name).is_dir()
        assert (verifier_skills_root / skill_name).is_dir()
    assert not (mitigation_skills_root / "cwe").exists()
    assert (mitigation_skills_root / "web-security").is_dir()
    assert (mitigation_skills_root / "ci-security").is_dir()
    assert not (verifier_skills_root / "cwe").exists()
    assert (verifier_skills_root / "web-security").is_dir()
    assert (verifier_skills_root / "ci-security").is_dir()
    assert not (analyzer_artifacts / "runtime" / "skills").exists()
    assert not (local_root / "resources" / "skills").exists()
    assert "/skills/" not in _routes_for(cvss_backend)
    assert "/skills/" not in _routes_for(delivery_planning_backend)
    delivery_planning_routes = _routes_for(delivery_planning_backend)
    assert "/workspace/" not in delivery_planning_routes
    assert "/patches/" in delivery_planning_routes
    assert "/skills/" not in _routes_for(patch_synthesis_backend)
    assert "/skills/" in _routes_for(discovery_backend)

    discovery_skills_root = _route_root(discovery_backend, "/skills/")
    assert not (discovery_skills_root / "cwe").exists()
    assert (discovery_skills_root / "web-security").is_dir()
    assert (discovery_skills_root / "ci-security").is_dir()
    for skill_name in (
        "memory-numeric-safety",
        "cryptography-security",
        "concurrency-resource-security",
        "os-boundary-security",
        "parser-protocol-security",
        "software-supply-chain-security",
        "authorization-security",
    ):
        assert (discovery_skills_root / skill_name).is_dir()
    assert "/skills/" in _routes_for(triage_backend)
    triage_skills_root = _route_root(triage_backend, "/skills/")
    assert (triage_skills_root / "scanner-finding-triage").is_dir()
    assert not (triage_skills_root / "cwe").exists()
    assert not (triage_skills_root / "web-security").exists()
    assert not (triage_skills_root / "ci-security").exists()
    assert "/triage/" not in _routes_for(triage_backend)


def test_repository_analyzer_skills_middleware_loads_analysis_agent_skills(
    tmp_path: Path,
) -> None:
    root = tmp_path
    workspace = root / "workspace"
    workspace.mkdir()

    with (
        patch(
            "sec_review_agents.runtime.skills.tempfile.mkdtemp",
            side_effect=[
                str(root / "skills-base-root"),
                str(root / "skills-build"),
            ],
        ),
        patch(
            "sec_review_agents.filesystem.backend_selection.selected_sandbox_backend_kind",
            return_value="local",
        ),
    ):
        analyzer_backend = _repository_analyzer_backend(workspace)

    middleware = SkillsMiddleware(backend=analyzer_backend, sources=["/skills/"])
    state_update = middleware.before_agent(
        {"messages": []},
        None,  # ty: ignore[invalid-argument-type]  # Runtime is unused by this metadata load.
        {},
    )

    assert state_update is not None
    skills = state_update.get("skills_metadata") or []
    skills_by_name = {skill.get("name"): skill for skill in skills}
    cwe_skill = skills_by_name.get("cwe")
    web_skill = skills_by_name.get("web-security")
    ci_skill = skills_by_name.get("ci-security")

    assert cwe_skill is not None
    assert cwe_skill["path"] == "/skills/cwe/SKILL.md"
    assert "CWE" in cwe_skill["description"]
    assert web_skill is not None
    assert web_skill["path"] == "/skills/web-security/SKILL.md"
    assert "web security" in web_skill["description"].lower()
    assert ci_skill is not None
    assert ci_skill["path"] == "/skills/ci-security/SKILL.md"
    assert "ci/cd" in ci_skill["description"].lower()


def test_repository_cvss_backend_exposes_tmp(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()

    cvss_backend = create_repository_cvss_backend(workspace_root_path=workspace)
    routes = _routes_for(cvss_backend)

    assert "/workspace/" in routes
    assert "/tmp/" in routes


def test_repository_stage_backends_mount_no_run_metadata(tmp_path: Path) -> None:
    """Repository stages read the window from their input and git, so no mode mounts metadata."""
    workspace = tmp_path / "local" / "workspace"
    workspace.mkdir(parents=True)
    with patch(
        "sec_review_agents.filesystem.backend_selection.selected_sandbox_backend_kind",
        return_value="local",
    ):
        route_sets = [
            _default_routes_for(_repository_analyzer_backend(workspace)),
            _routes_for(create_repository_triage_backend()),
            _default_routes_for(
                _repository_verification_backend(workspace_root_path=workspace)
            ),
            _routes_for(_repository_mitigation_backend(workspace_root=workspace)),
        ]

    for routes in route_sets:
        assert "/history/" not in routes
        assert "/incremental-window/" not in routes


def test_repository_cvss_local_tmp_write_is_host_tmp(tmp_path: Path) -> None:
    backend = create_repository_cvss_backend(workspace_root_path=tmp_path)

    marker = uuid.uuid4().hex
    virtual_path = f"/tmp/ghsb-local-{marker}.txt"
    host_path = Path(tempfile.gettempdir()) / f"ghsb-local-{marker}.txt"
    try:
        write_result = backend.write(virtual_path, "ok")
        assert write_result.error is None
        assert host_path.exists()
        assert host_path.read_text(encoding="utf-8") == "ok"
    finally:
        if host_path.exists():
            host_path.unlink()


def test_repository_verifier_rejects_missing_patched_workspace(tmp_path: Path) -> None:
    with (
        patch(
            "sec_review_agents.filesystem.backend_selection.selected_sandbox_backend_kind",
            return_value="local",
        ),
        pytest.raises(FileNotFoundError),
    ):
        _repository_verification_backend(
            workspace_root_path=tmp_path / "missing-patched-workspace",
        )


def test_review_backends_mount_no_history(tmp_path: Path) -> None:
    """No stage receives run metadata as files: PR and issue context travels in the prompt."""
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    with patch(
        "sec_review_agents.filesystem.backend_selection.selected_sandbox_backend_kind",
        return_value="local",
    ):
        backends = [
            create_backend_with_path_views(
                **build_pr_analyzer_backend_config(workspace_root_path=workspace)
            ),
            create_backend_with_path_views(
                **build_pr_verification_backend_config(workspace_root_path=workspace)
            ),
            create_backend_with_path_views(
                **build_pr_mitigation_backend_config(workspace_root=workspace)
            ),
        ]

    for backend in backends:
        routes = _default_routes_for(backend)
        assert "/history/" not in routes
        assert "/incremental-window/" not in routes

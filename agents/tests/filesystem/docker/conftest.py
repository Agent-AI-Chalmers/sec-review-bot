import pytest

from sec_review_agents.filesystem.docker_runtime import (
    default_docker_bin,
    is_docker_runtime_available,
)


@pytest.fixture(autouse=True)
def docker_sandbox(monkeypatch: pytest.MonkeyPatch) -> None:
    if not is_docker_runtime_available(default_docker_bin()):
        pytest.skip("Docker runtime is not available.")
    monkeypatch.setenv("AGENT_DOCKER_IMAGE", "buildpack-deps:noble-scm")

"""Local workspace images for CLI and MCP integration tests."""

import os
import subprocess

import pytest

from sec_review_agents.filesystem.docker_runtime import (
    default_docker_bin,
    is_docker_runtime_available,
)

DEFAULT_TOOLS_IMAGE = "sec-review-bot-workspace:tools"


def external_tools_image() -> str:
    return os.environ.get("AGENT_EXTERNAL_TOOLS_DOCKER_IMAGE") or DEFAULT_TOOLS_IMAGE


def mcp_image() -> str:
    return os.environ.get("AGENT_MCP_DOCKER_IMAGE") or DEFAULT_TOOLS_IMAGE


def docker_image_exists(image: str) -> bool:
    docker = default_docker_bin()
    if not is_docker_runtime_available(docker):
        return False
    result = subprocess.run(
        [docker, "image", "inspect", image],
        check=False,
        capture_output=True,
        timeout=10,
    )
    return result.returncode == 0


def configure_capability_sandbox(monkeypatch: pytest.MonkeyPatch, image: str) -> None:
    if not docker_image_exists(image):
        pytest.skip(f"Capability tests require local Docker image {image}")
    monkeypatch.setenv("AGENT_SANDBOX_BACKEND", "docker")
    monkeypatch.setenv("AGENT_DOCKER_IMAGE", image)
    monkeypatch.setenv("AGENT_DOCKER_NETWORK_MODE", "none")
    monkeypatch.setenv("AGENT_MEMORY_CONSUMPTION_ENABLED", "false")
    monkeypatch.setenv("AGENT_SKILLS_ENABLED", "false")

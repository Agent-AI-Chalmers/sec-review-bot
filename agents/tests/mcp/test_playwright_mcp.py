"""Contract tests for the Playwright MCP resolver.

These tests isolate connection construction, backend gating, and launch policy
with mocks. They do not start an MCP server or prove that browser state survives
multiple tool calls; the real capability check lives in test_capability.py.
"""

import shlex
from itertools import pairwise
from unittest.mock import Mock, patch

import pytest

from sec_review_agents.mcp.playwright import playwright_mcp_connections_for_backend
from tests.mcp.docker_workspace import docker_backend


def test_returns_docker_exec_connection_for_workspace_browser() -> None:
    backend = docker_backend()
    execute_result = Mock(
        exit_code=0,
        output="/ms-playwright/chromium-123/chrome-linux/chrome\n",
    )

    with (
        patch.object(backend.container, "ensure_started") as ensure_started,
        patch.object(backend, "execute", return_value=execute_result) as execute,
        patch(
            "sec_review_agents.filesystem.docker_runtime.default_docker_bin",
            return_value="/usr/bin/docker",
        ),
    ):
        connections = playwright_mcp_connections_for_backend(backend)

    ensure_started.assert_called_once_with()
    execute.assert_called_once()
    connection = connections["playwright"]
    assert connection["command"] == "/usr/bin/docker"
    assert connection["args"][:5] == [
        "exec",
        "-i",
        "--workdir",
        "/mnt/material/workspace",
        "test-container",
    ]
    launch = shlex.split(connection["args"][-1])
    assert launch[:2] == ["exec", "playwright-mcp"]
    assert {
        "--headless",
        "--isolated",
        "--no-sandbox",
        "--block-service-workers",
    } <= set(launch)
    options = set(pairwise(launch))
    assert ("--image-responses", "omit") in options
    assert (
        "--executable-path",
        "/ms-playwright/chromium-123/chrome-linux/chrome",
    ) in options


@pytest.mark.parametrize(
    ("writable", "runtime"),
    [(True, ""), (False, "/ms-playwright/chrome")],
    ids=["missing-browser", "read-only-workspace"],
)
def test_skips_unusable_browser_workspace(writable, runtime) -> None:
    backend = docker_backend(writable=writable)

    with (
        patch.object(backend.container, "ensure_started"),
        patch.object(
            backend,
            "execute",
            return_value=Mock(exit_code=0 if runtime else 1, output=runtime),
        ),
        patch(
            "sec_review_agents.mcp.playwright.log_diagnostic",
        ) as log_diagnostic,
    ):
        connections = playwright_mcp_connections_for_backend(backend)

    assert connections == {}
    log_diagnostic.assert_called_with(
        "playwright_mcp_skipped",
        reason="runtime_not_available",
    )


def test_skips_non_docker_backend() -> None:
    with patch(
        "sec_review_agents.mcp.playwright.log_diagnostic",
    ) as log_diagnostic:
        connections = playwright_mcp_connections_for_backend(object())

    assert connections == {}
    log_diagnostic.assert_called_with(
        "playwright_mcp_skipped",
        reason="unsupported_backend",
    )


def test_resolver_does_not_close_borrowed_backend_on_failure() -> None:
    backend = docker_backend()

    with (
        patch.object(
            backend.container,
            "ensure_started",
            side_effect=RuntimeError("start failed"),
        ),
        patch.object(backend, "aclose") as close,
        pytest.raises(RuntimeError, match="start failed"),
    ):
        playwright_mcp_connections_for_backend(backend)

    close.assert_not_awaited()

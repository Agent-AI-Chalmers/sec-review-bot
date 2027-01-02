"""No-model cases proving real MCP servers work in the Docker sandbox.

Contract tests mock connection construction. These capability cases exercise the
real backend, MCP server, and tool behavior without involving model decisions.
"""

import shutil
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

import pytest
from langchain_core.tools import BaseTool

from sec_review_agents.agents.analysis.repository import (
    build_repository_analyzer_backend_config,
)
from sec_review_agents.agents.verification.repository import (
    build_repository_verification_backend_config,
)
from sec_review_agents.filesystem.backend_factory import create_backend_with_path_views
from sec_review_agents.mcp.client import managed_mcp_tools_async
from sec_review_agents.mcp.codegraph import codegraph_mcp_connections_for_backend
from sec_review_agents.mcp.playwright import playwright_mcp_connections_for_backend
from sec_review_agents.runtime.backend_cleanup import amanaged_backend
from sec_review_agents.runtime.setup_bootstrap import (
    BootstrapStatus,
    bootstrap_environment,
)
from tests.mcp.cases.loader import cases_for_mode, load_mcp_cases
from tests.mcp.cases.models import McpCase
from tests.tool_images import configure_capability_sandbox, mcp_image

pytestmark = pytest.mark.integration
CASES = cases_for_mode(load_mcp_cases(), "capability")
CODEGRAPH_CASES = tuple(case for case in CASES if case.mcp == "codegraph")
PLAYWRIGHT_CASES = tuple(case for case in CASES if case.mcp == "playwright")


@pytest.fixture(autouse=True)
def mcp_sandbox(monkeypatch: pytest.MonkeyPatch) -> None:
    configure_capability_sandbox(monkeypatch, mcp_image())


def _tool(tools: list[BaseTool], name: str) -> BaseTool:
    return next(tool for tool in tools if tool.name == name)


@asynccontextmanager
async def _playwright_tools(case: McpCase, tmp_path: Path) -> AsyncGenerator[list[Any]]:
    workspace = tmp_path / "workspace"
    shutil.copytree(case.workspace_source, workspace)
    assert case.setup_path is not None

    backend = create_backend_with_path_views(
        **build_repository_verification_backend_config(
            workspace_root_path=workspace,
        )
    )
    async with amanaged_backend(backend):
        bootstrap = await bootstrap_environment(
            backend,
            setup_declaration_content=case.setup_path.read_text(encoding="utf-8"),
        )
        assert bootstrap.status is BootstrapStatus.COMPLETED
        connections = playwright_mcp_connections_for_backend(backend)
        async with managed_mcp_tools_async(connections) as tools:
            yield tools


@pytest.mark.asyncio
@pytest.mark.parametrize("case", CODEGRAPH_CASES, ids=lambda case: case.id)
async def test_codegraph_capability(case: McpCase, tmp_path: Path) -> None:
    assert case.capability is not None
    workspace = tmp_path / "workspace"
    shutil.copytree(case.workspace_source, workspace)
    backend = create_backend_with_path_views(
        **build_repository_analyzer_backend_config(
            workspace_root_path=workspace,
        )
    )
    async with amanaged_backend(backend):
        connections = codegraph_mcp_connections_for_backend(backend)
        async with managed_mcp_tools_async(connections) as tools:
            explore = _tool(tools, "codegraph_codegraph_explore")
            result = await explore.ainvoke(
                {"query": "validate_token authorize caller relationship"}
            )

    result_text = str(result)
    assert case.capability.expected_marker in result_text
    assert "authorize" in result_text


@pytest.mark.asyncio
@pytest.mark.parametrize("case", PLAYWRIGHT_CASES, ids=lambda case: case.id)
async def test_playwright_capability(case: McpCase, tmp_path: Path) -> None:
    assert case.capability is not None
    assert case.capability.target_url is not None
    async with _playwright_tools(case, tmp_path) as tools:
        navigate = _tool(tools, "playwright_browser_navigate")
        evaluate = _tool(tools, "playwright_browser_evaluate")
        close = _tool(tools, "playwright_browser_close")

        await navigate.ainvoke({"url": case.capability.target_url})
        evaluation = await evaluate.ainvoke({"function": "() => document.title"})
        await close.ainvoke({})

    assert case.capability.expected_marker in str(evaluation)

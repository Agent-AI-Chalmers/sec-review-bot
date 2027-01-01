"""Import-boundary guardrails for the agent package.

Prefer forbidden directions and cycle checks over full import graph snapshots.
The goal is to catch layer inversions and accidental orchestration imports
without making every reasonable utility dependency a test maintenance event.
"""

import ast
import os
import subprocess
import sys
from collections.abc import Iterator
from graphlib import TopologicalSorter
from pathlib import Path

from tests.arch.architecture_test_helpers import (
    PACKAGE_ROOT,
    assert_no_imports,
    import_graph,
    module_import_edges,
)


def test_foundational_packages_do_not_import_upper_layers() -> None:
    # Keep this as a one-way layering check. Foundational packages may share
    # small helpers, but they should not pull in workflows, execution workers, or stages.
    for source in ("utils", "resources", "workspace", "filesystem", "artifacts"):
        assert_no_imports(
            source,
            "cli",
            "delivery_stages",
            "llm",
            "mcp",
            "memory",
            "observability",
            "review_stages",
            "entrypoints",
            "runtime",
            "scan_stages",
            "temporal",
            "workflows",
        )


def test_runtime_package_does_not_import_domain_or_workflow_packages() -> None:
    assert_no_imports(
        "runtime", "scan_stages", "review_stages", "delivery_stages", "workflows"
    )


def test_stages_and_runtime_do_not_manage_agent_mcp_connections() -> None:
    """Agent invocation owns MCP sessions; callers must not assemble its tools."""
    # Grimp collapses external imports to their top-level packages.
    forbidden = ("langchain.mcp", "fastmcp", "mcp")
    for source in ("review_stages", "scan_stages", "delivery_stages", "runtime"):
        assert_no_imports(
            source,
            "mcp",
            "agents.analysis.mcp",
            "agents.mitigation.mcp",
            "agents.verification.mcp",
            "agents.single_agent.mcp",
        )
        for path in (PACKAGE_ROOT / source).rglob("*.py"):
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
            assert not list(_forbidden_external_imports(tree, forbidden)), path


def test_execution_archives_package_does_not_import_orchestration_packages() -> None:
    assert_no_imports("execution_archives", "cli", "entrypoints", "memory", "workflows")


def test_memory_package_does_not_own_execution_archive_publication() -> None:
    memory_root = PACKAGE_ROOT / "memory"
    forbidden_symbols = {
        "ExecutionArchivePublicationRequest",
        "publish_execution_archive_activity",
    }
    assert_no_imports(
        "memory", "workflows.memory.scheduling", "execution_archives.publication"
    )
    violations = []

    for path in memory_root.rglob("*.py"):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        declared = {
            node.name
            for node in tree.body
            if isinstance(node, ast.ClassDef | ast.FunctionDef | ast.AsyncFunctionDef)
        }
        for symbol in sorted(declared & forbidden_symbols):
            violations.append(f"{path.relative_to(PACKAGE_ROOT)} declares {symbol}")

    assert violations == []


def test_review_stages_package_does_not_own_workflow_specific_implementations() -> None:
    review_stages_root = PACKAGE_ROOT / "review_stages"
    forbidden_paths = [
        review_stages_root / "backends",
        review_stages_root / "strategies",
        review_stages_root / "issue_prompt_mode.py",
    ]
    forbidden_name_parts = ("issue", "pull_request", "repository")
    violations = [
        str(path.relative_to(PACKAGE_ROOT)) for path in forbidden_paths if path.exists()
    ]
    violations.extend(
        str(path.relative_to(PACKAGE_ROOT))
        for path in review_stages_root.rglob("*.py")
        if any(part in path.stem for part in forbidden_name_parts)
    )

    assert violations == []


def _module_name(path: Path) -> str:
    relative = path.relative_to(PACKAGE_ROOT.parent).with_suffix("")
    return ".".join(relative.parts).removesuffix(".__init__")


def test_review_single_agent_core_stays_workflow_neutral() -> None:
    single_agent_root = PACKAGE_ROOT / "review_stages" / "single_agent"
    single_agent_agent_root = PACKAGE_ROOT / "agents" / "single_agent"
    expected_stage_files = {
        "__init__.py",
        "result.py",
        "stage.py",
    }
    expected_agent_files = {
        "__init__.py",
        "agent.py",
        "external_tools.py",
        "issue.py",
        "mcp.py",
        "model.py",
        "skills.py",
    }
    forbidden_tokens = (
        "IssueReviewInput",
        "PullRequestReviewInput",
        "RepositoryReviewInput",
        'input_data["issue"]',
        'input_data.get("issue")',
        "issue-review",
        "pull-request-review",
        "repository-review",
    )
    violations: list[str] = []

    assert single_agent_root.exists()
    assert single_agent_agent_root.exists()
    assert {
        path.name for path in single_agent_root.glob("*.py")
    } == expected_stage_files
    assert {
        path.name for path in single_agent_agent_root.glob("*.py")
    } == expected_agent_files

    for path in (
        *single_agent_root.rglob("*.py"),
        *(
            path
            for path in single_agent_agent_root.rglob("*.py")
            if path.name != "issue.py"
        ),
    ):
        assert_no_imports(
            _module_name(path).removeprefix("sec_review_agents."),
            "workflows.issue",
            "workflows.pull_request",
            "workflows.repository",
            "workflows.repository_case",
            include_descendants=False,
        )
        source = path.read_text(encoding="utf-8")
        for token in forbidden_tokens:
            if token in source:
                violations.append(f"{path.relative_to(PACKAGE_ROOT)} contains {token}")

    assert violations == []


def test_observability_package_does_not_import_workspace() -> None:
    assert_no_imports("observability", "workspace")


def test_execution_protocol_does_not_leak_into_workflow_input_consumers() -> None:
    for source in ("cli", "workflows"):
        assert_no_imports(source, "entrypoints.execution_protocol")


def test_input_preparation_import_does_not_eagerly_load_upper_layers() -> None:
    """Preparation consumes data contracts without loading workflow execution or runtime."""
    src_root = str(PACKAGE_ROOT.parent)
    env = {
        **os.environ,
        "PYTHONPATH": (
            src_root
            if not os.environ.get("PYTHONPATH")
            else f"{src_root}{os.pathsep}{os.environ['PYTHONPATH']}"
        ),
    }
    script = """
import json
import sys

import sec_review_agents.entrypoints.input_preparation

prefixes = (
    "sec_review_agents.workflows",
    "sec_review_agents.llm",
    "sec_review_agents.runtime",
)
data_modules = {
    "sec_review_agents.workflows",
    "sec_review_agents.workflows.prepared_input",
    "sec_review_agents.workflows.review_intent",
}
print(json.dumps(sorted(
    name for name in sys.modules
    if name.startswith(prefixes) and name not in data_modules
)))
"""
    result = subprocess.run(
        [sys.executable, "-c", script],
        check=True,
        capture_output=True,
        env=env,
        text=True,
    )

    assert result.stdout.strip() == "[]"


def test_execution_protocol_does_not_import_stage_modules() -> None:
    assert_no_imports(
        "entrypoints.execution_protocol",
        "review_stages.analysis.stage",
        "review_stages.mitigation.stage",
        "review_stages.verification.stage",
        "scan_stages.discovery.stage",
        "scan_stages.triage.stage",
        "delivery_stages.planning.stage",
    )


def test_import_graph_covers_all_source_modules() -> None:
    """Grimp can silently skip a directory without an __init__.py."""
    modules = import_graph().modules
    missing = []
    for path in PACKAGE_ROOT.rglob("*.py"):
        name = _module_name(path)
        if name not in modules:
            missing.append(name)
    assert missing == []


def test_internal_modules_do_not_have_import_cycles() -> None:
    TopologicalSorter(module_import_edges(import_graph())).prepare()


def test_scan_stages_package_does_not_import_review_or_delivery() -> None:
    assert_no_imports("scan_stages", "review_stages", "delivery_stages")


def test_delivery_stages_do_not_import_review_stage_implementations() -> None:
    assert_no_imports(
        "delivery_stages",
        "review_stages.analysis",
        "review_stages.mitigation",
        "review_stages.verification",
    )


def test_delivery_stages_do_not_import_workflow_packages() -> None:
    assert_no_imports("delivery_stages", "workflows")


def test_workflow_entrypoints_stay_thin() -> None:
    for source in ("workflows.issue", "workflows.pull_request", "workflows.repository"):
        assert_no_imports(
            source,
            "review_stages.analysis",
            "review_stages.mitigation",
            "review_stages.verification",
            "review_stages.single_agent",
            include_descendants=False,
        )


def test_repository_case_does_not_import_parent_repository_workflow() -> None:
    """A prepared case runs independently of triage, batch scheduling, and delivery."""
    assert_no_imports("workflows.repository_case", "workflows.repository")


def test_module_documentation_precedes_imports() -> None:
    """A string after an import is not a module docstring, even if formatters accept it."""
    misplaced: list[str] = []
    for path in PACKAGE_ROOT.rglob("*.py"):
        tree = ast.parse(path.read_text(), filename=str(path))
        for index, node in enumerate(tree.body):
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                break
            if (
                index > 0
                and isinstance(node, ast.Expr)
                and isinstance(node.value, ast.Constant)
                and isinstance(node.value.value, str)
                and any(
                    isinstance(previous, (ast.Import, ast.ImportFrom))
                    for previous in tree.body[:index]
                )
            ):
                misplaced.append(f"{path.relative_to(PACKAGE_ROOT)}:{node.lineno}")
    assert misplaced == []


def _forbidden_external_imports(
    tree: ast.Module, forbidden: tuple[str, ...]
) -> Iterator[str]:
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            prefix = ""
        elif isinstance(node, ast.ImportFrom) and not node.level:
            prefix = f"{node.module}."
        else:
            continue
        for alias in node.names:
            name = prefix + alias.name
            if any(name == root or name.startswith(root + ".") for root in forbidden):
                yield name


def test_temporal_connection_protocol_has_one_owner() -> None:
    """New entrypoints must not bypass the converter configured by temporal.client."""
    owner = PACKAGE_ROOT / "temporal" / "client.py"
    violations: list[str] = []
    for path in PACKAGE_ROOT.rglob("*.py"):
        if path == owner:
            continue
        tree = ast.parse(path.read_text(), filename=str(path))
        imports: dict[str, str] = {}
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom):
                for alias in node.names:
                    imports[alias.asname or alias.name] = f"{node.module}.{alias.name}"
            elif isinstance(node, ast.Import):
                for alias in node.names:
                    imports[alias.asname or alias.name.split(".")[0]] = (
                        alias.name if alias.asname else alias.name.split(".")[0]
                    )
        for node in ast.walk(tree):
            if not isinstance(node, ast.Attribute):
                continue
            parts = [node.attr]
            value = node.value
            while isinstance(value, ast.Attribute):
                parts.insert(0, value.attr)
                value = value.value
            if isinstance(value, ast.Name):
                parts.insert(0, imports.get(value.id, value.id))
                if ".".join(parts) == "temporalio.client.Client.connect":
                    violations.append(f"{path.relative_to(PACKAGE_ROOT)}:{node.lineno}")
        for name in _forbidden_external_imports(tree, ("temporalio.contrib.pydantic",)):
            violations.append(f"{path.relative_to(PACKAGE_ROOT)} imports {name}")
    assert violations == []

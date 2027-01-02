"""Structural guardrails for package ownership and public seams.

These tests protect decisions that are easy to erode during refactors: where
shared components live, which packages own workflow-specific code, and which
files should remain thin entrypoints.
"""

import ast
from inspect import getmembers, isfunction, signature

from sec_review_agents.review_stages import record
from tests.arch.architecture_test_helpers import (
    PACKAGE_ROOT,
    assert_no_imports,
    import_graph,
)


def test_runtime_package_stays_domain_neutral() -> None:
    runtime_root = PACKAGE_ROOT / "runtime"
    domain_name_parts = ("issue", "pull_request", "repository", "scan", "delivery")

    assert [
        str(path.relative_to(PACKAGE_ROOT))
        for path in runtime_root.glob("*.py")
        if any(part in path.stem for part in domain_name_parts)
    ] == []


def test_shared_record_accepts_only_stage_results() -> None:
    """Each workflow owns its disposition and the input to this shared projection."""
    assert_no_imports(
        "review_stages.record", "workflows", "delivery_stages", "scan_stages"
    )
    builders = {
        name
        for name, fn in getmembers(record, isfunction)
        if fn.__module__ == record.__name__ and not name.startswith("_")
    }
    assert builders == {"build_review_record"}
    assert set(signature(record.build_review_record).parameters) == {
        "analysis_result",
        "mitigation_result",
        "verifier_result",
        "cvss_result",
    }


def test_issue_workflow_variants_stay_in_their_own_modules() -> None:
    """Keep each intentional issue workflow variant defined in its own module."""
    issue_workflow_root = PACKAGE_ROOT / "workflows" / "issue"
    variant_modules = {
        "single_agent.py": "IssueSingleAgentWorkflow",
        "two_stage.py": "IssueTwoStageWorkflow",
    }

    for filename, class_name in variant_modules.items():
        path = issue_workflow_root / filename
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        class_definitions = {
            node.name for node in tree.body if isinstance(node, ast.ClassDef)
        }
        assert class_name in class_definitions

    main_path = issue_workflow_root / "workflow.py"
    main_tree = ast.parse(
        main_path.read_text(encoding="utf-8"), filename=str(main_path)
    )
    main_class_definitions = {
        node.name for node in main_tree.body if isinstance(node, ast.ClassDef)
    }
    assert main_class_definitions.isdisjoint(variant_modules.values())


def test_local_materialization_is_cli_only() -> None:
    importers = import_graph().find_modules_that_directly_import(
        "sec_review_agents.cli.local_materialization", as_package=True
    )
    cli = "sec_review_agents.cli"
    assert importers <= {cli} | import_graph().find_descendants(cli)


def test_local_cli_entrypoints_do_not_patch_import_paths() -> None:
    for path in (PACKAGE_ROOT / "cli").glob("run_local_*.py"):
        tree = ast.parse(path.read_text(), filename=str(path))
        sys_names = {
            alias.asname or "sys"
            for node in ast.walk(tree)
            if isinstance(node, ast.Import)
            for alias in node.names
            if alias.name == "sys"
        }
        for node in ast.walk(tree):
            if isinstance(node, ast.ImportFrom) and node.module == "sys":
                assert all(alias.name != "path" for alias in node.names), path
            if isinstance(node, ast.Attribute) and isinstance(node.value, ast.Name):
                assert not (node.value.id in sys_names and node.attr == "path"), path
            if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
                assert node.id != "__package__", path


def test_delivery_planning_agent_does_not_build_stage_result_contracts() -> None:
    """Keep model invocation separate from delivery-stage result projection."""
    assert_no_imports(
        "agents.delivery_planning.agent",
        "delivery_stages.planning.stage",
        "delivery_stages.result",
    )


def test_delivery_result_module_does_not_own_execution_results() -> None:
    """Aggregation may consume execution types, but must not define them itself."""
    source = (PACKAGE_ROOT / "delivery_stages" / "result.py").read_text(
        encoding="utf-8"
    )
    definitions = {
        node.name
        for node in ast.walk(ast.parse(source))
        if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef))
    }
    assert "DeliveryExecutionResult" not in definitions


def test_delivery_planning_stage_leaves_file_changes_to_input_preparation() -> None:
    assert_no_imports("delivery_stages.planning.stage", "workspace.file_changes")

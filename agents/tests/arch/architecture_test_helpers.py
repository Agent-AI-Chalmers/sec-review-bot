"""Direct import boundaries and package initialization edges for architecture tests."""

from functools import cache
from pathlib import Path

import grimp

import sec_review_agents

PACKAGE_ROOT = Path(sec_review_agents.__file__).resolve().parent


@cache
def import_graph() -> grimp.ImportGraph:
    # Grimp treats a same-named submodule as a dependency even if a package
    # also exports an attribute under that name.
    return grimp.build_graph("sec_review_agents", cache_dir=None)


def assert_no_imports(
    source: str, *forbidden: str, include_descendants: bool = True
) -> None:
    """Check direct imports, including submodules of each forbidden package."""
    graph = import_graph()
    source = f"sec_review_agents.{source}"
    sources = {source}
    if include_descendants:
        sources.update(graph.find_descendants(source))

    targets: set[str] = set()
    for name in forbidden:
        target = f"sec_review_agents.{name}"
        # A renamed or deleted target must not silently disable a rule.
        targets.add(target)
        targets.update(graph.find_descendants(target))

    violations = [
        f"{module} imports {imported}"
        for module in sources
        for imported in graph.find_modules_directly_imported_by(module) & targets
    ]
    assert not violations, sorted(violations)


def module_import_edges(graph: grimp.ImportGraph) -> dict[str, set[str]]:
    """Include the initializers a direct import can run outside its own package."""
    modules = graph.modules
    edges = {}
    for module in modules:
        targets = graph.find_modules_directly_imported_by(module)
        targets.discard(module)
        for name in targets.copy():
            parent = name.rpartition(".")[0]
            while parent and parent != module and not module.startswith(parent + "."):
                if parent in modules:
                    targets.add(parent)
                parent = parent.rpartition(".")[0]
        edges[module] = targets
    return edges

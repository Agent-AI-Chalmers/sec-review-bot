from pathlib import Path

import grimp
import pytest

from tests.arch.architecture_test_helpers import module_import_edges


@pytest.fixture
def package(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.syspath_prepend(tmp_path)
    root = tmp_path / "sample"
    root.mkdir()
    (root / "__init__.py").touch()
    return root


def test_submodule_aliases_preserve_sibling_dependencies(package: Path):
    (package / "__init__.py").write_text("from . import left")
    (package / "left.py").write_text("from sample import right as other")
    (package / "right.py").write_text("from . import left")

    edges = module_import_edges(grimp.build_graph("sample", cache_dir=None))
    assert edges["sample"] == {"sample.left"}
    assert edges["sample.left"] == {"sample.right"}
    assert edges["sample.right"] == {"sample.left"}


@pytest.mark.parametrize(
    "statement",
    [
        "from sample.pkg import child as other",
        "import sample.pkg.child as other",
        "from .pkg.child import Thing as other",
    ],
)
def test_cross_package_import_includes_initializer_in_cycle(
    package: Path, statement: str
):
    pkg = package / "pkg"
    pkg.mkdir()
    (pkg / "__init__.py").write_text("from sample.consumer import Thing")
    (pkg / "child.py").write_text("class Thing: pass")
    (package / "consumer.py").write_text(f"{statement}\nclass Thing: pass\n")

    edges = module_import_edges(grimp.build_graph("sample", cache_dir=None))
    assert edges["sample.consumer"] == {"sample.pkg", "sample.pkg.child"}
    assert edges["sample.pkg"] == {"sample.consumer"}


def test_nested_import_only_adds_initializers_outside_the_importer(package: Path):
    branch = package / "branch"
    nested = branch / "nested"
    nested.mkdir(parents=True)
    (package / "__init__.py").write_text("from . import consumer")
    (package / "consumer.py").write_text("from .branch.nested import child")
    (branch / "__init__.py").touch()
    (nested / "__init__.py").touch()
    (nested / "child.py").touch()

    edges = module_import_edges(grimp.build_graph("sample", cache_dir=None))
    assert edges["sample.consumer"] == {
        "sample.branch",
        "sample.branch.nested",
        "sample.branch.nested.child",
    }

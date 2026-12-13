"""Regression probes for CI aggregation and dependency coverage.

Run with python3 .github/ci/test_ci.py. YAML is parsed through the same Ruby
library used by the validators; these probes require no Python dependencies.
"""

import json
import os
import runpy
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
CHECKER = runpy.run_path(str(ROOT / ".github/ci/check-changed-areas.py"))


def read_workflow() -> dict:
    return CHECKER["read_yaml"](ROOT / ".github/workflows/ci.yml")


def test_aggregate_results() -> None:
    """Every dependency, including change detection, must propagate failures."""
    job = read_workflow()["jobs"]["ci-status"]
    assert job["if"] == "always()"
    step = job["steps"][0]
    assert step["env"]["NEEDS_JSON"] == "${{ toJSON(needs) }}"
    baseline = {name: {"result": "success"} for name in job["needs"]}
    cases = [(baseline, True)]
    cases.append(({name: {"result": "skipped"} for name in baseline}, True))
    for name in baseline:
        for result in ("failure", "cancelled", "unknown"):
            cases.append(({**baseline, name: {"result": result}}, False))
    for needs, expected_success in cases:
        result = subprocess.run(
            ["bash", "-c", step["run"]],
            check=False,
            env={**os.environ, "NEEDS_JSON": json.dumps(needs)},
            capture_output=True,
            text=True,
        )
        assert (result.returncode == 0) == expected_success, result.stderr
        for name, details in needs.items():
            if details["result"] not in {"success", "skipped"}:
                assert f"{name}: {details['result']}" in result.stderr


def test_dependency_coverage() -> None:
    """A newly added or disconnected job must not silently escape CI Status."""
    workflow = read_workflow()
    for mutation in ("none", "missing", "new", "unknown"):
        fixture = json.loads(json.dumps(workflow))
        jobs = fixture["jobs"]
        if mutation == "missing":
            jobs["ci-status"]["needs"].remove("agents")
        elif mutation == "new":
            jobs["new-check"] = {"runs-on": "ubuntu-latest", "steps": []}
        elif mutation == "unknown":
            jobs["ci-status"]["needs"].append("unknown")
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / ".github/workflows/ci.yml"
            path.parent.mkdir(parents=True)
            # JSON is a YAML subset, so fixtures exercise the real YAML reader.
            path.write_text(json.dumps(fixture))
            result = subprocess.run(
                ["ruby", str(ROOT / ".github/ci/check-ci-status-dependencies.rb")],
                cwd=directory,
                check=False,
                capture_output=True,
                text=True,
            )
            assert (result.returncode == 0) == (mutation == "none"), result.stderr


def test_change_outputs() -> None:
    """A job only runs if its output carries the result of its own filter."""
    workflow = read_workflow()
    areas = CHECKER["read_yaml"](ROOT / ".github/ci/changed-areas.yml")
    for mutation in (
        "correct",
        "swapped",
        "wrong-file",
        "unused",
        "unknown",
        "swapped-gates",
        "constant-gate",
    ):
        jobs = json.loads(json.dumps(workflow["jobs"]))
        jobs["disabled"] = {"if": False}
        jobs["unconditional"] = {"if": True}
        changes = jobs["changes"]
        if mutation == "swapped":
            outputs = changes["outputs"]
            outputs["agents"], outputs["scripts"] = (
                outputs["scripts"],
                outputs["agents"],
            )
        elif mutation == "wrong-file":
            step = next(step for step in changes["steps"] if step.get("id") == "filter")
            step["with"]["filters"] = "other.yml"
        elif mutation == "unused":
            jobs["agents"]["name"] = jobs["agents"].pop("if")
        elif mutation == "swapped-gates":
            agents, scripts = jobs["agents"], jobs["scripts"]
            agents["if"], scripts["if"] = scripts["if"], agents["if"]
        elif mutation == "unknown":
            jobs["agents"]["if"] = "needs.changes.outputs.unknown == 'true'"
        elif mutation == "constant-gate":
            jobs["agents"]["if"] = True
        try:
            CHECKER["check_change_outputs"](areas, jobs)
            CHECKER["check_area_references"](areas, jobs)
        except AssertionError:
            if mutation == "correct":
                raise
        else:
            assert mutation == "correct", mutation


def test_tracked_paths() -> None:
    """Git's display quoting must never become part of a filter input."""
    paths = ["agents/中文.py", 'agents/a"\tb.py', "agents/a\rb\nc.py"]
    with tempfile.TemporaryDirectory() as directory:
        root = Path(directory)
        subprocess.run(["git", "init", "-q"], cwd=root, check=True)
        (root / "agents").mkdir()
        for path in paths:
            (root / path).touch()
        subprocess.run(["git", "add", "--", *paths], cwd=root, check=True)
        tracked = CHECKER["git_tracked_files"](root)
        assert tracked == sorted(paths)
        CHECKER["check_tracked_files"]({"agents": ["agents/**"]}, tracked)


if __name__ == "__main__":
    for test in (
        test_aggregate_results,
        test_dependency_coverage,
        test_change_outputs,
        test_tracked_paths,
    ):
        test()
        print(f"ok: {test.__name__}")

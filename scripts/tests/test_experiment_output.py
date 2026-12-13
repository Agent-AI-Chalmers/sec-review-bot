import asyncio
import fcntl
import json
import os
import subprocess
import sys
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from scripts.replay import repository_triage
from scripts.replay import triage_experiments as experiments


@pytest.fixture(params=["local", "worker"])
def experiment(tmp_path: Path, monkeypatch, request):
    if request.param == "local":
        root = tmp_path / "run-example"
        artifacts = root / "artifacts"
    else:
        root = tmp_path
        artifacts = root / "artifacts" / "run-example"
    original = artifacts / "triage" / "original"
    original.parent.mkdir(parents=True)
    original.write_text("keep")
    config = tmp_path / "config.toml"
    config.write_text("[agent_deployment_bindings]\n")
    discovery_path = tmp_path / "discovery.json"
    (root / "repository-review-input.json").write_text("{}")
    discovery_path.write_text("{}")

    def materialize(_input, *, artifact_root, **kwargs):
        return SimpleNamespace(triage_artifacts_path=artifact_root / "triage")

    monkeypatch.setattr(repository_triage, "bootstrap_agents_env", lambda: None)
    monkeypatch.setattr(repository_triage, "DiscoveryResult", Mock())
    monkeypatch.setattr(repository_triage, "materialize_replay_input", materialize)

    def run(*, overwrite=False, outcome="success"):
        async def stage(*, triage_root, **kwargs):
            assert triage_root != original.parent
            print("sample log", end="")
            if outcome != "empty":
                (triage_root / "triage-input.json").write_text("{}")
            if outcome in {"success", "empty", "incomplete"}:
                status = "failed" if outcome == "incomplete" else "completed"
                (triage_root / "triage-result.json").write_text(
                    json.dumps({"status": status})
                )

        def simulate(cmd, **kwargs):
            assert outcome != "no-overwrite"
            monkeypatch.setattr(sys, "argv", cmd[2:])
            with redirect_stdout(StringIO()) as stdout:
                asyncio.run(repository_triage.main())
            return subprocess.CompletedProcess(
                cmd, int(outcome == "failed"), stdout.getvalue()
            )

        if outcome == "bad-config":
            config.write_text("")
        monkeypatch.setattr(repository_triage, "run_repository_triage_stage", stage)
        monkeypatch.setattr(experiments.subprocess, "run", simulate)
        return experiments._run_one(
            run_artifacts=artifacts,
            input_path=experiments._resolve_input_path(artifacts, None),
            discovery_path=discovery_path,
            experiment=experiments.Experiment("test", "single", "fixture"),
            batch_size=1,
            overwrite=overwrite,
            source_model_config=config,
            tempdir=tmp_path,
        )

    yield artifacts, run
    assert original.read_text() == "keep"


def _read_log(path: Path) -> dict:
    command, output, summary = path.read_text().splitlines()
    assert command.startswith("$ ")
    assert output == "sample log"
    return json.loads(summary)


def test_experiment_publishes_only_completed_output(experiment):
    artifacts, run = experiment
    destination = artifacts / "triage-test"
    summary = run()
    assert summary["path"] == str(destination)
    log = destination / "output"
    assert _read_log(log) == summary
    assert summary["run_id"] == "run-example"
    assert summary["triage_status"] == "completed"
    for kind in ("input", "result"):
        path = Path(summary[f"triage_{kind}_path"])
        assert path == destination / f"triage-{kind}.json"
        assert path.is_file()
    log.write_text("previous")
    with pytest.raises(FileExistsError):
        run(outcome="no-overwrite")
    assert log.read_text() == "previous"
    assert run(overwrite=True, outcome="empty")["path"] == str(destination)
    assert _read_log(log)["triage_input_path"] is None
    assert set(artifacts.iterdir()) == {artifacts / "triage", destination}


@pytest.mark.parametrize(
    ("outcome", "error"),
    [
        ("bad-config", ValueError),
        ("failed", RuntimeError),
        ("no-result", FileNotFoundError),
        ("incomplete", RuntimeError),
    ],
)
def test_experiment_keeps_previous_results_and_failure_logs(experiment, outcome, error):
    artifacts, run = experiment
    run()
    previous = artifacts / "triage-test/output"
    previous.write_text("previous")
    with pytest.raises(error):
        run(overwrite=True, outcome=outcome)
    assert previous.read_text() == "previous"
    if outcome != "bad-config":
        failed_log = artifacts / "triage-test-failed/output"
        report = _read_log(failed_log)
        assert report["ok"] is False
        assert report["run_id"] == "run-example"
        assert Path(report["path"]) == failed_log.parent
        assert Path(report["triage_input_path"]).is_file()
        if outcome != "incomplete":
            assert report["triage_result_path"] is None
        failed_log.write_text("old failure")
        with pytest.raises(error):
            run(overwrite=True, outcome=outcome)
        assert failed_log.read_text() == "old failure"
        [retry_log] = artifacts.glob("triage-test-failed-*/output")
        assert Path(_read_log(retry_log)["path"]) == retry_log.parent


@pytest.mark.parametrize("restore_fails", [False, True])
def test_failed_publish_never_deletes_previous_results(
    experiment, monkeypatch, restore_fails
):
    artifacts, run = experiment
    run()
    destination = artifacts / "triage-test"
    (destination / "output").write_text("previous")
    rename = Path.rename

    def fail_publish(source, target):
        if target == destination and (source.name == "triage" or restore_fails):
            raise OSError("cannot rename")
        return rename(source, target)

    monkeypatch.setattr(Path, "rename", fail_publish)
    with pytest.raises(OSError):
        run(overwrite=True)
    if restore_fails:
        assert any(file.read_text() == "previous" for file in artifacts.rglob("output"))
        monkeypatch.setattr(Path, "rename", rename)
        with pytest.raises(FileExistsError):
            run(outcome="no-overwrite")
        assert (destination / "output").read_text() == "previous"
    else:
        assert (destination / "output").read_text() == "previous"


def test_retry_discards_only_the_interrupted_experiment_draft(experiment):
    artifacts, run = experiment
    staging = artifacts / ".triage-test.staging"
    draft = staging / "triage"
    draft.mkdir(parents=True)
    (draft / "partial").write_text("incomplete")
    unrelated = artifacts / "tmp-other"
    unrelated.mkdir()
    run()
    assert not staging.exists()
    assert not (artifacts / "triage-test/partial").exists()
    assert unrelated.is_dir()


def test_retry_leaves_an_active_experiment_alone(experiment):
    artifacts, run = experiment
    staging = artifacts / ".triage-test.staging"
    draft = staging / "triage"
    draft.mkdir(parents=True)
    (draft / "partial").write_text("writing")
    lock = os.open(staging, os.O_DIRECTORY)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        with pytest.raises(RuntimeError, match="already running"):
            run()
        assert (draft / "partial").read_text() == "writing"
    finally:
        os.close(lock)

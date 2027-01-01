import os
import select
import signal
import subprocess
import sys
import time
from argparse import Namespace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, create_autospec

import pytest

from scripts.dev import dev_workers


@pytest.fixture
def worker_env(monkeypatch):
    for name, value in {
        "SEC_REVIEW_EXECUTION_S3_ACCESS_KEY": "execution-key",
        "SEC_REVIEW_EXECUTION_S3_SECRET_KEY": "execution-secret",
        "SEC_REVIEW_MEMORY_S3_ACCESS_KEY": "memory-key",
        "SEC_REVIEW_MEMORY_S3_SECRET_KEY": "memory-secret",
        "SEC_REVIEW_ARTIFACT_S3_BUCKET": "sec-review",
        "SEC_REVIEW_ARTIFACT_S3_ENDPOINT": "http://127.0.0.1:9100",
        "AGENT_MEMORY_CATALOG_URL": "http://127.0.0.1:8092",
        "AGENT_MEMORY_CATALOG_TOKEN": "catalog-token",
    }.items():
        monkeypatch.setenv(name, value)


def test_dev_worker_environments_use_role_specific_storage_credentials(
    worker_env,
) -> None:
    execution = dev_workers._dev_worker_environment(
        access_key_env="SEC_REVIEW_EXECUTION_S3_ACCESS_KEY",
        secret_key_env="SEC_REVIEW_EXECUTION_S3_SECRET_KEY",
        maintenance=False,
    )
    maintenance = dev_workers._dev_worker_environment(
        access_key_env="SEC_REVIEW_MEMORY_S3_ACCESS_KEY",
        secret_key_env="SEC_REVIEW_MEMORY_S3_SECRET_KEY",
        maintenance=True,
    )

    assert execution["AWS_ACCESS_KEY_ID"] == "execution-key"
    assert execution["AWS_SECRET_ACCESS_KEY"] == "execution-secret"
    assert maintenance["AWS_ACCESS_KEY_ID"] == "memory-key"
    assert maintenance["AWS_SECRET_ACCESS_KEY"] == "memory-secret"
    assert maintenance["TEMPORAL_MEMORY_MAINTENANCE_MAX_CONCURRENT_ACTIVITIES"] == "1"


def test_dev_workers_load_explicit_env_file(monkeypatch, tmp_path: Path) -> None:
    env_file = tmp_path / "dev_workers.env"
    env_file.write_text("AGENT_MEMORY_CATALOG_TOKEN=local-token\n", encoding="utf-8")
    monkeypatch.setenv("AGENT_MEMORY_CATALOG_TOKEN", "agents-env-token")
    monkeypatch.setattr(dev_workers, "_supervise_dev_workers", lambda: 0)

    assert dev_workers._run_dev_workers(Namespace(env_file=env_file)) == 0
    assert dev_workers.os.environ["AGENT_MEMORY_CATALOG_TOKEN"] == "local-token"


def test_invalid_memory_settings_prevent_execution_worker_start(
    worker_env, monkeypatch
):
    monkeypatch.delenv("SEC_REVIEW_MEMORY_S3_SECRET_KEY")
    monkeypatch.setattr(dev_workers.shutil, "which", lambda command: f"/bin/{command}")
    launch = Mock(side_effect=AssertionError("unexpected worker launch"))
    monkeypatch.setattr(dev_workers.subprocess, "Popen", launch)
    with pytest.raises(ValueError, match="SEC_REVIEW_MEMORY_S3_SECRET_KEY"):
        dev_workers._supervise_dev_workers()
    launch.assert_not_called()


def test_stop_during_startup_skips_remaining_workers(worker_env, monkeypatch):
    monkeypatch.setattr(dev_workers.shutil, "which", lambda command: f"/bin/{command}")
    handlers = {}
    monkeypatch.setattr(dev_workers.signal, "signal", handlers.__setitem__)
    worker = Mock(pid=101)

    def launch(*args, **kwargs):
        handlers[signal.SIGTERM](signal.SIGTERM, None)
        return worker

    monkeypatch.setattr(dev_workers.subprocess, "Popen", launch)
    stop = Mock()
    monkeypatch.setattr(dev_workers, "_stop_worker_processes", stop)
    assert dev_workers._supervise_dev_workers() == 0
    stop.assert_called_once_with([worker])


def test_dev_worker_failure_stops_remaining_workers(worker_env, monkeypatch) -> None:
    execution = Mock(pid=101)
    execution.poll.return_value = 7
    extraction = Mock(pid=102)
    extraction.poll.return_value = None
    maintenance = Mock(pid=103)
    maintenance.poll.return_value = None
    processes = iter((execution, extraction, maintenance))

    monkeypatch.setattr(dev_workers.shutil, "which", lambda command: f"/bin/{command}")
    monkeypatch.setattr(
        dev_workers.subprocess, "Popen", lambda *args, **kwargs: next(processes)
    )
    monkeypatch.setattr(
        dev_workers.signal, "signal", lambda *args: dev_workers.signal.SIG_DFL
    )

    stop = Mock()
    monkeypatch.setattr(dev_workers, "_stop_worker_processes", stop)

    assert dev_workers._supervise_dev_workers() == 7
    stop.assert_called_once_with([execution, extraction, maintenance])


@pytest.mark.parametrize(
    "leader_exits,ignore_term",
    [(False, False), (True, False), (False, True), (True, True)],
)
def test_shutdown_stops_worker_descendants(
    monkeypatch, leader_exits, ignore_term
) -> None:
    """An inherited pipe stays open until every descendant exits, even after leader exit."""
    read_fd, write_fd = os.pipe()
    child_code = (
        "import os, signal, time; "
        + ("signal.signal(signal.SIGTERM, signal.SIG_IGN); " if ignore_term else "")
        + f"os.write({write_fd}, b'ready'); time.sleep(60)"
    )
    leader_code = (
        "import subprocess, sys, time; "
        f"subprocess.Popen([sys.executable, '-c', {child_code!r}], pass_fds=({write_fd},)); "
        + ("sys.exit(0)" if leader_exits else "time.sleep(60)")
    )
    process = subprocess.Popen(
        [sys.executable, "-c", leader_code],
        start_new_session=True,
        pass_fds=(write_fd,),
    )
    os.close(write_fd)
    try:
        assert select.select([read_fd], [], [], 5)[0], "child did not start"
        assert os.read(read_fd, 5) == b"ready"
        if leader_exits:
            process.wait(timeout=5)
        if ignore_term:
            # Keep real process/signal coverage without waiting ten wall-clock seconds.
            monkeypatch.setattr(
                dev_workers,
                "time",
                SimpleNamespace(
                    monotonic=lambda: time.monotonic() * 100,
                    sleep=time.sleep,
                ),
            )
        dev_workers._stop_worker_processes([process])
        assert select.select([read_fd], [], [], 2)[0], (
            "worker descendant survived shutdown"
        )
        assert os.read(read_fd, 1) == b""
        assert process.poll() is not None
    finally:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        process.wait(timeout=5)
        os.close(read_fd)


def test_shutdown_gives_all_worker_groups_ten_seconds_before_kill(monkeypatch) -> None:
    """A fast clock must not hide premature escalation or per-worker grace periods."""
    clock = SimpleNamespace(now=0.0)
    signals: list[tuple[int, int, float]] = []

    def advance(seconds: float) -> None:
        clock.now += seconds

    def killpg(pgid: int, sig: int) -> None:
        if sig:
            signals.append((pgid, sig, clock.now))

    monkeypatch.setattr(
        dev_workers,
        "time",
        SimpleNamespace(monotonic=lambda: clock.now, sleep=advance),
    )
    monkeypatch.setattr(dev_workers.os, "killpg", killpg)
    processes = [
        create_autospec(subprocess.Popen, instance=True, pid=pid) for pid in (101, 102)
    ]

    dev_workers._stop_worker_processes(processes)

    assert {(pgid, sig) for pgid, sig, _ in signals} == {
        (101, signal.SIGTERM),
        (102, signal.SIGTERM),
        (101, signal.SIGKILL),
        (102, signal.SIGKILL),
    }
    for _pgid, sig, timestamp in signals:
        assert timestamp == pytest.approx(0 if sig == signal.SIGTERM else 10)
    for process in processes:
        process.wait.assert_called_once_with()

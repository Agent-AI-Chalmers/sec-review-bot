import asyncio
import json
import subprocess
import threading
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch

import pytest
from deepagents.backends.protocol import (
    ExecuteResponse,
    LsResult,
    SandboxBackendProtocol,
)

from sec_review_agents.filesystem.backend_selection import (
    selected_sandbox_backend_kind,
)
from sec_review_agents.filesystem.docker_backend import (
    DockerRoute,
    DockerSandboxBackend,
)
from sec_review_agents.filesystem.docker_runtime import (
    DockerContainerResource,
    DockerMount,
    arun_docker_command,
    create_docker_container_resource,
    is_docker_runtime_available,
)
from sec_review_agents.filesystem.limits import (
    DEFAULT_COMMAND_TIMEOUT_MS,
)
from sec_review_agents.runtime.backend_cleanup import aclose_backend


@pytest.mark.parametrize(
    "error", [OSError("unavailable"), subprocess.TimeoutExpired("docker", 2)]
)
def test_docker_probe_reports_expected_process_failures(error: Exception) -> None:
    with (
        patch(
            "sec_review_agents.filesystem.docker_runtime.shutil.which",
            return_value="/usr/bin/docker",
        ),
        patch(
            "sec_review_agents.filesystem.docker_runtime.subprocess.run",
            side_effect=error,
        ),
    ):
        assert not is_docker_runtime_available("docker")


def test_docker_probe_does_not_hide_programming_errors() -> None:
    """A broken probe must fail tests rather than skip them as Docker-unavailable."""
    with (
        patch(
            "sec_review_agents.filesystem.docker_runtime.shutil.which",
            return_value="/usr/bin/docker",
        ),
        patch(
            "sec_review_agents.filesystem.docker_runtime.subprocess.run",
            side_effect=TypeError("broken probe"),
        ),
        pytest.raises(TypeError, match="broken probe"),
    ):
        is_docker_runtime_available("docker")


class _AsyncProcess:
    def __init__(
        self,
        *,
        returncode: int = 0,
        stdout: bytes = b"",
        stderr: bytes = b"",
    ) -> None:
        self.returncode = returncode
        self._stdout = stdout
        self._stderr = stderr

    async def communicate(self) -> tuple[bytes, bytes]:
        return self._stdout, self._stderr

    def kill(self) -> None:
        pass


def _backend(
    *,
    mounts: list[DockerMount] | None = None,
    routes: list[DockerRoute] | None = None,
    container_name: str = "test-container",
    image: str | None = None,
    network_mode: str = "none",
) -> DockerSandboxBackend:
    resolved_mounts = mounts or []
    container = DockerContainerResource(
        container_name=container_name,
        image=image or "test-image:latest",
        shell="/bin/sh",
        start_command="while true; do sleep 3600; done",
        mounts=resolved_mounts,
        working_directory="/workspace",
        environment={},
        auto_remove=True,
        network_mode=network_mode,
        user=None,
        timeout_ms=None,
    )
    return DockerSandboxBackend(
        container=container,
        routes=(
            routes
            if routes is not None
            else [
                DockerRoute(
                    container_path=mount.container_path,
                    agent_path=mount.container_path,
                    writable=mount.writable,
                )
                for mount in resolved_mounts
            ]
        ),
    )


@pytest.mark.asyncio
async def test_async_docker_command_uses_async_subprocess() -> None:
    process = _AsyncProcess(stdout=b"ok", stderr=b"")

    with patch(
        "asyncio.create_subprocess_exec",
        new_callable=AsyncMock,
        return_value=process,
    ) as create_subprocess_exec:
        result = await arun_docker_command(
            ["docker", "version"],
            expect_success=False,
        )

    create_subprocess_exec.assert_awaited_once_with(
        "docker",
        "version",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    assert result.stdout == "ok"
    assert result.returncode == 0


@pytest.mark.asyncio
async def test_aclose_normalizes_ownership_with_async_docker_shell() -> None:
    """Use the non-blocking Docker API when normalizing mount ownership."""
    mount = DockerMount(
        host_path="/tmp/workspace",
        container_path="/workspace",
        writable=True,
    )
    backend = _backend(mounts=[mount])

    with (
        patch(
            "sec_review_agents.filesystem.docker_backend.docker_runtime.aexec_shell",
            new_callable=AsyncMock,
        ) as async_shell,
        patch(
            "sec_review_agents.filesystem.docker_backend.docker_runtime.exec_shell",
        ) as sync_shell,
    ):
        await backend.aclose()

    async_shell.assert_awaited_once()
    sync_shell.assert_not_called()


@pytest.mark.asyncio
async def test_aclose_backend_prefers_async_cleanup() -> None:
    """Prefer async cleanup so backend teardown does not block the event loop."""
    aclose = AsyncMock()
    close = Mock()
    backend = SimpleNamespace(
        aclose=aclose,
        close=close,
    )

    await aclose_backend(backend)

    aclose.assert_awaited_once_with()
    close.assert_not_called()


@pytest.mark.asyncio
async def test_docker_backend_aclose_normalizes_before_stopping_container() -> None:
    backend = _backend()
    events: list[str] = []

    async def normalize() -> None:
        events.append("normalize")

    def remove() -> None:
        events.append("remove")

    with (
        patch.object(backend, "_normalize_mount_ownership", side_effect=normalize),
        patch.object(backend.container, "close", side_effect=remove),
    ):
        await backend.aclose()

    assert events == ["normalize", "remove"]


@pytest.mark.asyncio
async def test_docker_backend_aclose_is_idempotent() -> None:
    backend = _backend()
    backend.container._initialized = True

    with (
        patch.object(
            backend, "_normalize_mount_ownership", new_callable=AsyncMock
        ) as normalize,
        patch.object(backend.container, "_remove_container") as remove_container,
    ):
        await backend.aclose()
        await backend.aclose()

    normalize.assert_awaited_once_with()
    remove_container.assert_called_once()


def test_sandbox_backend_defaults_to_docker() -> None:
    with patch.dict("os.environ", {}, clear=True):
        assert selected_sandbox_backend_kind() == "docker"


def test_sandbox_backend_can_be_forced_to_docker_without_probe() -> None:
    with (
        patch.dict(
            "os.environ",
            {"AGENT_SANDBOX_BACKEND": "docker"},
            clear=True,
        ),
        patch(
            "sec_review_agents.filesystem.docker_runtime.shutil.which",
        ) as which_mock,
    ):
        assert selected_sandbox_backend_kind() == "docker"
        which_mock.assert_not_called()


def test_sandbox_backend_rejects_unknown_mode() -> None:
    with (
        patch.dict("os.environ", {"AGENT_SANDBOX_BACKEND": "host"}, clear=True),
        pytest.raises(
            ValueError,
            match="AGENT_SANDBOX_BACKEND must be docker",
        ),
    ):
        selected_sandbox_backend_kind()


@pytest.mark.parametrize(
    ("network_mode", "injects_hostname"),
    [("none", True), ("bridge", False), ("container:other", False), ("host", False)],
)
def test_start_container_injects_hostname_only_without_network(
    network_mode: str, injects_hostname: bool
) -> None:
    """Offline sandboxes need a loopback hosts entry so JVM tools can resolve the
    hostname. Networked modes already resolve it; mapping it to loopback there
    could shadow the container IP, and container-network mode rejects the flags."""
    backend = _backend(network_mode=network_mode)
    with (
        patch(
            "sec_review_agents.filesystem.docker_runtime.run_docker_command",
            return_value=subprocess.CompletedProcess([], 0, "", ""),
        ) as run_command,
        patch("sec_review_agents.filesystem.docker_runtime.exec_shell"),
    ):
        backend.container.ensure_started()

    args = next(
        call.args[0] for call in run_command.call_args_list if call.args[0][1] == "run"
    )
    if injects_hostname:
        assert args[args.index("--hostname") + 1] == "sec-review-sandbox"
        assert args[args.index("--add-host") + 1] == "sec-review-sandbox:127.0.0.1"
    else:
        assert "--hostname" not in args
        assert "--add-host" not in args


def test_start_container_marks_only_read_only_mounts_readonly(monkeypatch) -> None:
    """Container startup must enforce the repository-owned hardening baseline."""
    monkeypatch.setenv("AGENT_DOCKER_RUN_LABEL", "attempt-test")
    backend = _backend(
        mounts=[
            DockerMount(
                host_path="/host/read-only",
                container_path="/readonly",
                writable=False,
            ),
            DockerMount(
                host_path="/host/workspace",
                container_path="/workspace",
                writable=True,
            ),
        ],
    )
    with (
        patch(
            "sec_review_agents.filesystem.docker_runtime.run_docker_command",
            return_value=subprocess.CompletedProcess([], 0, "", ""),
        ) as run_command,
        patch("sec_review_agents.filesystem.docker_runtime.exec_shell"),
    ):
        backend.container.ensure_started()

    args = next(
        call.args[0] for call in run_command.call_args_list if call.args[0][1] == "run"
    )
    assert args[args.index("--label") + 1] == "sec-review.run=attempt-test"
    read_only_mount = next(value for value in args if "dst=/readonly" in value)
    writable_mount = next(value for value in args if "dst=/workspace" in value)
    assert "readonly" in read_only_mount
    assert "readonly" not in writable_mount
    assert args[args.index("--cap-drop") + 1] == "ALL"
    assert "DAC_OVERRIDE" in args
    assert "CHOWN" in args
    assert "no-new-privileges:true" in args
    assert args[args.index("--pids-limit") + 1] == "512"
    assert args[args.index("--memory") + 1] == "4g"
    assert args[args.index("--cpus") + 1] == "2"


@pytest.mark.parametrize(
    ("host_path", "container_path"),
    [
        ("/host/with,comma", "/workspace"),
        ("/host/workspace", "/workspace,with-comma"),
        ("/host/with\0nul", "/workspace"),
        ("/host/workspace", "/workspace\0with-nul"),
    ],
)
def test_docker_mount_rejects_paths_unsafe_for_mount_spec(
    host_path: str,
    container_path: str,
) -> None:
    with pytest.raises(ValueError, match="cannot be safely encoded"):
        DockerMount(
            host_path=host_path,
            container_path=container_path,
            writable=False,
        )


def test_container_resource_uses_shared_default_command_timeout() -> None:
    with patch.dict("os.environ", {}, clear=True):
        container = create_docker_container_resource(
            container_name_prefix="test",
            mounts=[],
            working_directory="/workspace",
            image="test-image",
        )

    assert container.timeout_ms == DEFAULT_COMMAND_TIMEOUT_MS


def test_container_resource_uses_shared_environment_timeout_override() -> None:
    with patch.dict("os.environ", {"AGENT_COMMAND_TIMEOUT_MS": "1234"}, clear=True):
        container = create_docker_container_resource(
            container_name_prefix="test",
            mounts=[],
            working_directory="/workspace",
            image="test-image",
        )

    assert container.timeout_ms == 1234


def test_container_resource_start_is_thread_safe() -> None:
    backend = _backend()
    calls: list[list[str]] = []

    def fake_run_command(args, *, timeout_ms=None, expect_success=True):
        calls.append(args)
        if len(args) >= 2 and args[1] == "run":
            time.sleep(0.05)
        return subprocess.CompletedProcess(args, 0, "", "")

    with patch(
        "sec_review_agents.filesystem.docker_runtime.run_docker_command",
        side_effect=fake_run_command,
    ):
        threads = [
            threading.Thread(target=backend.container.ensure_started) for _ in range(2)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()

    run_calls = [args for args in calls if len(args) >= 2 and args[1] == "run"]
    assert len(run_calls) == 1
    assert backend.container._initialized


def test_container_resource_removes_container_when_start_configuration_fails() -> None:
    backend = _backend(container_name="test-container")

    with (
        patch.object(backend.container, "_start_container") as start_container_mock,
        patch(
            "sec_review_agents.filesystem.docker_runtime.configure_git_safe_directory",
            side_effect=RuntimeError("git config failed"),
        ),
        patch.object(backend.container, "_remove_container") as remove_container_mock,
        pytest.raises(RuntimeError, match="git config failed"),
    ):
        backend.container.ensure_started()

    start_container_mock.assert_called_once()
    assert remove_container_mock.call_count == 2
    assert not backend.container._initialized
    assert not backend.container._closed


def test_default_config_does_not_force_host_uid_user() -> None:
    backend = _backend()
    assert backend.user is None
    assert backend.ownership_uid is not None
    assert backend.ownership_gid is not None
    assert backend.normalize_writable_mount_ownership


def test_backend_keeps_container_handle() -> None:
    backend = _backend()

    assert isinstance(backend.container, DockerContainerResource)
    assert backend.container.container_name == "test-container"
    assert backend.container.timeout_ms == backend.command_timeout_ms


def test_backend_does_not_expose_container_startup_settings() -> None:
    backend = _backend(image="explicit-image:latest")

    assert backend.container.image == "explicit-image:latest"
    assert not hasattr(backend, "image")
    assert not hasattr(backend, "network_mode")
    assert not hasattr(backend, "auto_remove")
    assert not hasattr(backend, "start_command")


@pytest.mark.asyncio
async def test_aexecute_uses_async_docker_cli_runtime() -> None:
    backend = _backend()

    with (
        patch.object(backend.container, "ensure_started") as ensure_started,
        patch(
            "sec_review_agents.filesystem.docker_runtime.aexec_shell",
            new_callable=AsyncMock,
        ) as aexec_shell,
        patch("sec_review_agents.filesystem.docker_runtime.exec_shell") as exec_shell,
    ):
        aexec_shell.return_value = subprocess.CompletedProcess(
            args=[],
            returncode=0,
            stdout="ok",
            stderr="",
        )

        result = await backend.aexecute("echo ok")

    ensure_started.assert_called_once()
    aexec_shell.assert_awaited_once()
    exec_shell.assert_not_called()
    assert result.output == "ok"
    assert result.exit_code == 0


@pytest.mark.asyncio
async def test_async_filesystem_methods_use_local_async_semantics() -> None:
    backend = _backend(
        routes=[
            DockerRoute(
                container_path="/mnt/material/workspace",
                agent_path="/workspace",
                writable=True,
            )
        ]
    )
    commands: list[str] = []

    async def aexecute(
        command: str,
        *,
        timeout: int | None = None,
    ) -> ExecuteResponse:
        commands.append(command)
        return ExecuteResponse(
            output=json.dumps(
                [{"path": "/mnt/material/workspace/app.py", "is_dir": False}]
            ),
            exit_code=0,
        )

    backend.aexecute = aexecute

    assert isinstance(backend, SandboxBackendProtocol)
    result = await backend.als("/workspace")

    assert commands
    assert result == LsResult(entries=[{"path": "/workspace/app.py", "is_dir": False}])


def test_routes_define_agent_visible_prefixes() -> None:
    backend = _backend(
        mounts=[
            DockerMount(
                host_path="/tmp/host-workspace",
                container_path="/mnt/material/workspace",
                writable=True,
            )
        ],
        routes=[
            DockerRoute(
                container_path="/mnt/material/workspace",
                agent_path="/workspace",
                writable=True,
            )
        ],
    )

    assert backend._is_allowed_path("/workspace/app.py")
    assert backend._is_allowed_path("/workspace/app.py", writable=True)
    assert (
        backend._to_container_path("/workspace/app.py")
        == "/mnt/material/workspace/app.py"
    )
    assert (
        backend.sandbox_path_for_agent_path("/workspace/app.py")
        == "/mnt/material/workspace/app.py"
    )
    assert (
        backend.sandbox_path_for_agent_path(
            "/workspace/app.py",
            require_writable=True,
        )
        == "/mnt/material/workspace/app.py"
    )
    assert (
        backend.sandbox_path_for_agent_path("/workspace/app.py")
        == "/mnt/material/workspace/app.py"
    )
    assert (
        backend.sandbox_path_for_agent_path(
            "/workspace/app.py",
            require_writable=True,
        )
        == "/mnt/material/workspace/app.py"
    )
    assert backend.sandbox_path_for_agent_path("/etc/passwd") is None
    assert (
        backend._to_agent_path("/mnt/material/workspace/app.py") == "/workspace/app.py"
    )


def test_tmp_is_container_native_even_without_material_routes() -> None:
    backend = _backend()
    assert (
        backend.sandbox_path_for_agent_path("/tmp/payload", require_writable=True)
        == "/tmp/payload"
    )
    assert not backend.mounts


@pytest.mark.parametrize(
    "container_path,writable", [("/elsewhere", True), ("/tmp", False)]
)
def test_tmp_route_cannot_break_upstream_staging(container_path, writable):
    with pytest.raises(ValueError, match="container-native"):
        _backend(
            routes=[
                DockerRoute(
                    container_path=container_path, agent_path="/tmp", writable=writable
                )
            ]
        )


def test_execute_does_not_normalize_mount_ownership_after_command() -> None:
    backend = _backend(
        mounts=[
            DockerMount(
                host_path="/tmp/host-workspace",
                container_path="/workspace",
                writable=True,
            )
        ],
    )
    calls: list[list[str]] = []

    def fake_run_command(args, *, timeout_ms=None, expect_success=True):
        calls.append(args)

        class Result:
            returncode = 0
            stdout = ""
            stderr = ""

        return Result()

    with patch(
        "sec_review_agents.filesystem.docker_runtime.run_docker_command",
        side_effect=fake_run_command,
    ):
        result = backend.execute("echo ok")

    assert result.exit_code == 0
    assert len(calls) == 4
    assert calls[0][1] == "rm"
    assert calls[1][1] == "run"
    assert calls[2][1] == "exec"
    assert "safe.directory" in calls[2][-1]

    execute_call = next(args for args in calls if args[-1] == "echo ok")
    assert execute_call[1] == "exec"
    assert execute_call[-3] == backend.shell
    assert execute_call[-2] == "-c"

    assert not any("chown -R" in args[-1] for args in calls)


def test_execute_does_not_chown_read_only_mounts() -> None:
    backend = _backend(
        mounts=[
            DockerMount(
                host_path="/tmp/host-readonly",
                container_path="/readonly",
                writable=False,
            )
        ],
    )
    calls: list[list[str]] = []

    def fake_run_command(args, *, timeout_ms=None, expect_success=True):
        calls.append(args)

        class Result:
            returncode = 0
            stdout = ""
            stderr = ""

        return Result()

    with patch(
        "sec_review_agents.filesystem.docker_runtime.run_docker_command",
        side_effect=fake_run_command,
    ):
        result = backend.execute("echo ok")

    assert result.exit_code == 0
    assert not any("chown -R" in args[-1] for args in calls)


def test_execute_truncates_output_to_configured_byte_limit() -> None:
    with patch.dict(
        "os.environ",
        {"AGENT_DOCKER_MAX_OUTPUT_BYTES": "5"},
        clear=False,
    ):
        backend = _backend()

    class Result:
        returncode = 0
        stdout = "abc 你好"
        stderr = ""

    with (
        patch.object(backend.container, "ensure_started"),
        patch(
            "sec_review_agents.filesystem.docker_runtime.run_docker_command",
            return_value=Result(),
        ),
    ):
        result = backend.execute("echo long")

    assert result.output == "abc "
    assert result.truncated
    assert result.exit_code == 0


def test_execute_timeout_includes_partial_output() -> None:
    backend = _backend()
    timeout = subprocess.TimeoutExpired(
        cmd=["docker", "exec"],
        timeout=1,
        output="partial stdout",
        stderr="partial stderr",
    )

    with (
        patch.object(backend.container, "ensure_started"),
        patch(
            "sec_review_agents.filesystem.docker_runtime.exec_shell",
            side_effect=timeout,
        ),
    ):
        result = backend.execute("slow", timeout=1)

    assert "partial stdout" in result.output
    assert "[stderr] partial stderr" in result.output
    assert "Command timed out after 1 seconds." in result.output
    assert result.exit_code == 124


@pytest.mark.asyncio
async def test_aexecute_timeout_includes_partial_output() -> None:
    backend = _backend()
    timeout = subprocess.TimeoutExpired(
        cmd=["docker", "exec"],
        timeout=1,
        output="partial stdout",
        stderr="partial stderr",
    )

    with (
        patch.object(backend.container, "ensure_started"),
        patch(
            "sec_review_agents.filesystem.docker_runtime.aexec_shell",
            new_callable=AsyncMock,
        ) as aexec_shell,
    ):
        aexec_shell.side_effect = timeout

        result = await backend.aexecute("slow", timeout=1)

    assert "partial stdout" in result.output
    assert "[stderr] partial stderr" in result.output
    assert "Command timed out after 1 seconds." in result.output
    assert result.exit_code == 124


@pytest.mark.parametrize(
    ("stdout", "stderr", "expected"),
    [
        ("ok", "warn\n", "ok\n[stderr] warn"),
        ("ok\n", "warn\nnext\n", "ok\n\n[stderr] warn\n[stderr] next"),
        ("", "  warn\n", "[stderr] warn"),
        ("", "", ""),
    ],
)
def test_execute_formats_output_like_deepagents(
    stdout: str, stderr: str, expected: str
) -> None:
    """Match upstream display formatting, including its extra separator after stdout."""
    with patch.dict(
        "os.environ",
        {"AGENT_DOCKER_MAX_OUTPUT_BYTES": "64"},
        clear=False,
    ):
        backend = _backend()

    result_stub = subprocess.CompletedProcess(
        args=["command"], returncode=0, stdout=stdout, stderr=stderr
    )

    with (
        patch.object(backend.container, "ensure_started"),
        patch(
            "sec_review_agents.filesystem.docker_runtime.run_docker_command",
            return_value=result_stub,
        ),
    ):
        result = backend.execute("echo ok")

    assert result.output == expected
    assert not result.truncated
    assert result.exit_code == 0


def test_grep_without_matches_returns_empty_result() -> None:
    """An empty grep is "no matches", not a path error.

    DeepAgents' ``BaseSandbox`` grep parser reads any non-empty output as match
    lines, so a display placeholder for empty output turned every miss into
    ``Path '...': <no output>``.
    """
    backend = _backend(
        routes=[
            DockerRoute(
                container_path="/mnt/material/workspace",
                agent_path="/workspace",
                writable=False,
            )
        ]
    )
    result_stub = subprocess.CompletedProcess(
        args=["command"], returncode=0, stdout="", stderr=""
    )

    with (
        patch.object(backend.container, "ensure_started"),
        patch(
            "sec_review_agents.filesystem.docker_runtime.run_docker_command",
            return_value=result_stub,
        ),
    ):
        result = backend.grep("needle", path="/workspace")

    assert result.error is None
    assert result.matches == []


def test_upload_rejects_invalid_paths_without_initializing_container() -> None:
    backend = _backend()

    with patch.object(backend.container, "ensure_started") as ensure_started:
        responses = backend.upload_files([("relative.txt", b"content")])

    ensure_started.assert_not_called()
    assert len(responses) == 1
    assert responses[0].path == "relative.txt"
    assert responses[0].error == "invalid_path"


def test_download_rejects_disallowed_paths_without_initializing_container() -> None:
    backend = _backend(
        mounts=[
            DockerMount(
                host_path="/tmp/host-workspace",
                container_path="/workspace",
                writable=True,
            )
        ],
    )

    with patch.object(backend.container, "ensure_started") as ensure_started:
        responses = backend.download_files(["/etc/passwd"])

    ensure_started.assert_not_called()
    assert len(responses) == 1
    assert responses[0].path == "/etc/passwd"
    assert responses[0].content is None
    assert responses[0].error == "permission_denied"


def test_upload_returns_agent_path_while_using_container_route() -> None:
    backend = _backend(
        routes=[
            DockerRoute(
                container_path="/mnt/material/workspace",
                agent_path="/workspace",
                writable=True,
            )
        ],
    )

    with (
        patch.object(backend.container, "ensure_started"),
        patch(
            "sec_review_agents.filesystem.docker_runtime.transfer_with_container_helper",
            return_value=subprocess.CompletedProcess([], 0, b"", b""),
        ) as transfer,
    ):
        responses = backend.upload_files([("/workspace/app.py", b"content")])

    assert len(responses) == 1
    assert responses[0].path == "/workspace/app.py"
    assert responses[0].error is None
    assert transfer.call_args.kwargs["script"]
    assert transfer.call_args.kwargs["input_bytes"] == b"content"


def test_download_returns_agent_path_while_using_container_route() -> None:
    backend = _backend(
        routes=[
            DockerRoute(
                container_path="/mnt/material/workspace",
                agent_path="/workspace",
                writable=False,
            )
        ],
    )

    with (
        patch.object(backend.container, "ensure_started"),
        patch(
            "sec_review_agents.filesystem.docker_runtime.transfer_with_container_helper",
            return_value=subprocess.CompletedProcess([], 0, b"content", b""),
        ) as transfer,
    ):
        responses = backend.download_files(["/workspace/app.py"])

    assert len(responses) == 1
    assert responses[0].path == "/workspace/app.py"
    assert responses[0].content == b"content"
    assert responses[0].error is None
    assert transfer.call_args.kwargs["input_bytes"] is None


def test_download_missing_returns_agent_path() -> None:
    backend = _backend(
        routes=[
            DockerRoute(
                container_path="/mnt/material/workspace",
                agent_path="/workspace",
                writable=False,
            )
        ],
    )

    with (
        patch.object(backend.container, "ensure_started"),
        patch(
            "sec_review_agents.filesystem.docker_runtime.transfer_with_container_helper",
            return_value=subprocess.CompletedProcess(
                [], 1, b"", b"FILE_TRANSFER_ERROR:file_not_found\n"
            ),
        ),
    ):
        responses = backend.download_files(["/workspace/missing.py"])

    assert responses[0].path == "/workspace/missing.py"
    assert responses[0].error == "file_not_found"


def test_container_resource_has_terminal_environment_and_unique_name() -> None:
    """Containers start with a fixed terminal environment and a per-run unique name.

    The environment contains no host-derived values: the setup declaration is the
    only supported way to influence it, so anything that leaks in from the host
    would be an unintended, untracked dependency.
    """
    first = create_docker_container_resource(
        container_name_prefix="test",
        mounts=[],
        working_directory="/workspace",
        image="test-image",
    )
    second = create_docker_container_resource(
        container_name_prefix="test",
        mounts=[],
        working_directory="/workspace",
        image="test-image",
    )

    assert first.environment == {"TERM": "dumb", "NO_COLOR": "1"}
    assert first.container_name.startswith("test-")
    assert first.container_name != second.container_name


@pytest.mark.asyncio
async def test_docker_backend_aclose_can_be_retried_after_a_cleanup_failure() -> None:
    """A failed container removal must leave both lifecycle layers retryable."""
    backend = _backend()
    backend.container._initialized = True

    with (
        patch.object(
            backend.container,
            "_remove_container",
            side_effect=[RuntimeError("docker daemon gone"), None],
        ) as remove_container,
        patch.object(backend, "_normalize_mount_ownership", new_callable=AsyncMock),
    ):
        with pytest.raises(RuntimeError, match="docker daemon gone"):
            await backend.aclose()

        assert backend._closed is False
        assert backend.container._closed is False

        await backend.aclose()

    assert remove_container.call_count == 2
    assert backend._closed is True
    assert backend.container._closed is True


@pytest.mark.asyncio
async def test_docker_backend_aclose_records_removal_when_ownership_cleanup_fails() -> (
    None
):
    """Ownership cleanup failure must not leave a removed container reported as open."""
    backend = _backend()
    backend.container._initialized = True

    with (
        patch.object(backend.container, "_remove_container"),
        patch.object(
            backend,
            "_normalize_mount_ownership",
            new_callable=AsyncMock,
            side_effect=RuntimeError("ownership cleanup failed"),
        ),
        pytest.raises(RuntimeError, match="ownership cleanup failed"),
    ):
        await backend.aclose()

    assert backend._closed is True
    assert backend.container.closed is True


def test_readonly_nested_route_overrides_writable_parent() -> None:
    backend = _backend(
        routes=[
            DockerRoute("/tmp/reference", "/tmp/reference", False),
        ]
    )
    assert (
        backend.sandbox_path_for_agent_path("/tmp/payload", require_writable=True)
        == "/tmp/payload"
    )
    assert (
        backend.sandbox_path_for_agent_path("/tmp/reference/file")
        == "/tmp/reference/file"
    )
    assert (
        backend.sandbox_path_for_agent_path(
            "/tmp/reference/file", require_writable=True
        )
        is None
    )
    assert (
        backend.upload_files([("/tmp/reference/file", b"change")])[0].error
        == "permission_denied"
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("listing", ["test-container\n", None])
async def test_nonzero_container_removal_keeps_cleanup_retryable(listing) -> None:
    """A CLI failure, including failed absence checks, must not close either owner."""
    backend = _backend(container_name="test-container")
    backend.container._initialized = True
    removal_failed = subprocess.CompletedProcess([], 1, "", "container removal denied")
    listed = subprocess.CompletedProcess(
        [],
        0 if listing is not None else 1,
        listing or "",
        "" if listing is not None else "daemon unavailable",
    )
    removed = subprocess.CompletedProcess([], 0, "test-container\n", "")
    with (
        patch(
            "sec_review_agents.filesystem.docker_runtime.subprocess.run",
            side_effect=[removal_failed, listed, removed],
        ) as run,
        patch.object(backend, "_normalize_mount_ownership", new_callable=AsyncMock),
    ):
        with pytest.raises(RuntimeError):
            await backend.aclose()
        assert not backend._closed
        assert not backend.container.closed
        assert backend.container._initialized
        await backend.aclose()
    assert backend._closed
    assert backend.container.closed
    assert [call.args[0][1] for call in run.call_args_list] == ["rm", "container", "rm"]


def test_failed_removal_of_absent_container_is_successful() -> None:
    backend = _backend(container_name="test-container")
    backend.container._initialized = True
    with patch(
        "sec_review_agents.filesystem.docker_runtime.subprocess.run",
        side_effect=[
            subprocess.CompletedProcess([], 1, "", "No such container: test-container"),
            subprocess.CompletedProcess([], 0, "", ""),
        ],
    ) as run:
        backend.container.close()
        backend.container.close()
    assert backend.container.closed
    assert run.call_count == 2
    assert run.call_args_list[1].args[0][1:] == [
        "container",
        "ls",
        "--all",
        "--filter",
        "name=^/test\\-container$",
        "--format",
        "{{.Names}}",
    ]


@pytest.mark.asyncio
async def test_nonzero_container_removal_reaches_cleanup_warning(caplog) -> None:
    backend = _backend(container_name="test-container")
    backend.container._initialized = True
    with (
        patch(
            "sec_review_agents.filesystem.docker_runtime.subprocess.run",
            side_effect=[
                subprocess.CompletedProcess([], 1, "", "container removal denied"),
                subprocess.CompletedProcess([], 0, "test-container\n", ""),
            ],
        ),
        patch.object(backend, "_normalize_mount_ownership", new_callable=AsyncMock),
    ):
        await aclose_backend(backend)
    assert not backend._closed
    assert not backend.container.closed
    assert any(
        record.name == "sec_review_agents.runtime.backend_cleanup"
        and record.levelname == "WARNING"
        and record.exc_info is not None
        and isinstance(record.exc_info[1], RuntimeError)
        for record in caplog.records
    )


def test_start_failure_is_preserved_when_cleanup_also_fails() -> None:
    container = _backend().container
    primary = ValueError("startup failed")
    cleanup = RuntimeError("removal failed")
    with (
        patch.object(container, "_remove_container", side_effect=[None, cleanup]),
        patch.object(container, "_start_container", side_effect=primary),
        pytest.raises(ValueError) as caught,
    ):
        container.ensure_started()
    assert caught.value is primary
    assert any(str(cleanup) in note for note in primary.__notes__)
    assert not container.closed


@pytest.mark.asyncio
async def test_ownership_failure_is_preserved_when_container_removal_also_fails() -> (
    None
):
    backend = _backend()
    backend.container._initialized = True
    primary = ValueError("ownership failed")
    cleanup = RuntimeError("removal failed")
    with (
        patch.object(
            backend,
            "_normalize_mount_ownership",
            new_callable=AsyncMock,
            side_effect=primary,
        ),
        patch.object(backend.container, "_remove_container", side_effect=cleanup),
        pytest.raises(ValueError) as caught,
    ):
        await backend.aclose()
    assert caught.value is primary
    assert any(str(cleanup) in note for note in primary.__notes__)
    assert not backend._closed
    assert not backend.container.closed

import asyncio
import re
import shlex
import shutil
import subprocess
import threading
import uuid
from dataclasses import dataclass, field

from sec_review_agents.filesystem.command_output import combine_command_output
from sec_review_agents.filesystem.limits import DEFAULT_COMMAND_TIMEOUT_MS
from sec_review_agents.utils.env import bool_env, env_value, int_env

DEFAULT_DOCKER_SANDBOX_IMAGE = "mcr.microsoft.com/devcontainers/universal:6-noble"
SANDBOX_HOSTNAME = "sec-review-sandbox"


def is_docker_runtime_available(docker_bin: str) -> bool:
    """Report whether integration tests can use the configured Docker runtime."""
    # Do not cache this probe: both the Docker daemon and the configured
    # executable are external, mutable state. Reusing an old result can report
    # stale availability after a daemon restart or an environment change.
    if shutil.which(docker_bin) is None:
        return False

    try:
        result = subprocess.run(
            [docker_bin, "info", "--format", "{{.ServerVersion}}"],
            check=False,
            capture_output=True,
            text=True,
            timeout=2,
        )
    except OSError, subprocess.TimeoutExpired:
        return False

    return result.returncode == 0


@dataclass(frozen=True)
class DockerMount:
    host_path: str
    container_path: str
    writable: bool

    def __post_init__(self) -> None:
        for field_name in ("host_path", "container_path"):
            value = getattr(self, field_name)
            if not value:
                raise ValueError(f"DockerMount.{field_name} must be non-empty.")
            if "," in value or "\0" in value:
                raise ValueError(
                    f"DockerMount.{field_name} cannot be safely encoded in a "
                    "Docker --mount specification."
                )


@dataclass
class DockerContainerResource:
    container_name: str
    image: str
    shell: str
    start_command: str
    mounts: list[DockerMount]
    working_directory: str
    environment: dict[str, str]
    auto_remove: bool
    network_mode: str | None
    user: str | None
    timeout_ms: int | None
    _initialized: bool = field(default=False, init=False, repr=False)
    _closed: bool = field(default=False, init=False, repr=False)
    _lifecycle_lock: threading.Lock = field(
        default_factory=threading.Lock,
        init=False,
        repr=False,
    )

    def ensure_started(self) -> None:
        with self._lifecycle_lock:
            if self._initialized:
                return
            if self._closed:
                raise RuntimeError(
                    f"Docker sandbox {self.container_name} has already been closed."
                )

            self._remove_container()
            try:
                self._start_container()
                configure_git_safe_directory(
                    container_name=self.container_name,
                    shell=self.shell,
                    working_directory=self.working_directory,
                    timeout_ms=self.timeout_ms,
                )
            except Exception as error:
                try:
                    self._remove_container()
                except (
                    OSError,
                    RuntimeError,
                    subprocess.TimeoutExpired,
                ) as cleanup_error:
                    error.add_note(
                        f"Docker container cleanup also failed: {cleanup_error!r}"
                    )
                raise
            self._initialized = True

    @property
    def closed(self) -> bool:
        """Whether the container is known to be gone.

        Callers that own a backend need this to keep their own lifecycle in step: when removing
        the container succeeded but a later step failed, the container is still gone and must not
        be reported as running.
        """
        return self._closed

    def close(self) -> None:
        with self._lifecycle_lock:
            if self._closed:
                return
            if not self._initialized:
                # Nothing was started, so there is nothing to remove and no failure to retry.
                self._closed = True
                return

            self._remove_container()
            # Both flags describe observed state, so they are set only once the container is
            # actually gone. Marking closed before removal succeeded made a failed
            # removal permanent: every later `close()` returned early while the container kept
            # running, and the caller had no way to tell.
            self._initialized = False
            self._closed = True

    def _start_container(self) -> None:
        args = [default_docker_bin(), "run", "-d"]

        if self.auto_remove:
            args.append("--rm")

        args.extend(
            ["--name", self.container_name, "--workdir", self.working_directory]
        )
        # Offline (`none`) sandboxes have no hosts entry for the container hostname, so
        # log4j/Joern and other JVM tools emit UnknownHostException traces from
        # InetAddress.getLocalHost(). Other network modes already resolve the hostname.
        if self.network_mode == "none":
            args.extend(
                [
                    "--hostname",
                    SANDBOX_HOSTNAME,
                    "--add-host",
                    f"{SANDBOX_HOSTNAME}:127.0.0.1",
                ]
            )
        # Callers may group containers for inspection or cleanup with a run identifier.
        # This is independent of any workflow or benchmark; unset means no added label.
        # Select the group with: docker ps -a --filter label=sec-review.run=<identifier>
        if run_label := env_value("AGENT_DOCKER_RUN_LABEL"):
            args.extend(["--label", f"sec-review.run={run_label}"])

        # These are explicit project guarantees rather than daemon-dependent
        # defaults. Resource values remain configurable for heavyweight reviews.
        args.extend(["--cap-drop", "ALL"])
        # The default container user is root for image compatibility. These two
        # capabilities are the minimum needed for host-owned writable bind mounts
        # and the existing end-of-run ownership normalization.
        args.extend(["--cap-add", "DAC_OVERRIDE"])
        args.extend(["--cap-add", "CHOWN"])
        args.extend(["--security-opt", "no-new-privileges:true"])
        args.extend(["--pids-limit", env_value("AGENT_DOCKER_PIDS_LIMIT") or "512"])
        args.extend(["--memory", env_value("AGENT_DOCKER_MEMORY") or "4g"])
        args.extend(["--cpus", env_value("AGENT_DOCKER_CPUS") or "2"])
        if seccomp_profile := env_value("AGENT_DOCKER_SECCOMP_PROFILE"):
            args.extend(["--security-opt", f"seccomp={seccomp_profile}"])
        if apparmor_profile := env_value("AGENT_DOCKER_APPARMOR_PROFILE"):
            args.extend(["--security-opt", f"apparmor={apparmor_profile}"])

        if self.network_mode:
            args.extend(["--network", self.network_mode])
        if self.user:
            args.extend(["--user", self.user])

        for key, value in self.environment.items():
            args.extend(["--env", f"{key}={value}"])

        for mount in self.mounts:
            mount_spec = [
                "type=bind",
                f"src={mount.host_path}",
                f"dst={mount.container_path}",
            ]
            if not mount.writable:
                mount_spec.append("readonly")
            args.extend(["--mount", ",".join(mount_spec)])

        args.extend([self.image, self.shell, "-c", self.start_command])
        run_docker_command(args, timeout_ms=self.timeout_ms)

    def _remove_container(self) -> None:
        result = run_docker_command(
            [default_docker_bin(), "rm", "-f", self.container_name],
            timeout_ms=self.timeout_ms,
            expect_success=False,
        )
        if result.returncode == 0:
            return
        # A failed removal is safe only if Docker confirms the container is gone.
        remaining = run_docker_command(
            [
                default_docker_bin(),
                "container",
                "ls",
                "--all",
                "--filter",
                f"name=^/{re.escape(self.container_name)}$",
                "--format",
                "{{.Names}}",
            ],
            timeout_ms=self.timeout_ms,
        )
        if remaining.stdout.strip():
            output = combine_command_output(result.stdout, result.stderr)
            raise RuntimeError(
                output or f"Failed to remove Docker container {self.container_name}."
            )


def create_docker_container_resource(
    *,
    container_name_prefix: str,
    mounts: list[DockerMount],
    working_directory: str,
    image: str | None,
) -> DockerContainerResource:
    def sanitize_name_segment(value: str | None, fallback: str = "agent") -> str:
        normalized = "".join(
            character.lower() if character.isalnum() or character in "_.-" else "-"
            for character in str(value or "")
        ).strip("-")
        return normalized or fallback

    container_name = (
        f"{sanitize_name_segment(container_name_prefix)}-{uuid.uuid4().hex[:12]}"
    )
    return DockerContainerResource(
        container_name=container_name,
        image=image or env_value("AGENT_DOCKER_IMAGE") or DEFAULT_DOCKER_SANDBOX_IMAGE,
        shell=env_value("AGENT_DOCKER_SHELL") or "/bin/sh",
        start_command="while true; do sleep 3600; done",
        mounts=mounts,
        working_directory=working_directory,
        environment={
            "TERM": "dumb",
            "NO_COLOR": "1",
        },
        auto_remove=bool_env("AGENT_DOCKER_AUTO_REMOVE", True),
        network_mode=env_value("AGENT_DOCKER_NETWORK_MODE") or "none",
        user=env_value("AGENT_DOCKER_USER") or None,
        timeout_ms=int_env(
            "AGENT_COMMAND_TIMEOUT_MS", DEFAULT_COMMAND_TIMEOUT_MS, minimum=1
        ),
    )


def default_docker_bin() -> str:
    return env_value("AGENT_DOCKER_BIN") or "docker"


def run_docker_command(
    args: list[str],
    *,
    timeout_ms: int | None = None,
    expect_success: bool = True,
) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(
        args,
        check=False,
        capture_output=True,
        text=True,
        timeout=(timeout_ms / 1000) if timeout_ms else None,
    )

    if expect_success and result.returncode != 0:
        output = combine_command_output(result.stdout, result.stderr)
        raise RuntimeError(output or f"Command failed: {' '.join(args)}")

    return result


def run_docker_binary_command(
    args: list[str],
    *,
    input_bytes: bytes | None = None,
    timeout_ms: int | None = None,
) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(
        args,
        check=False,
        input=input_bytes,
        capture_output=True,
        timeout=(timeout_ms / 1000) if timeout_ms else None,
    )


async def arun_docker_command(
    args: list[str],
    *,
    timeout_ms: int | None = None,
    expect_success: bool = True,
) -> subprocess.CompletedProcess[str]:
    process = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    try:
        stdout_bytes, stderr_bytes = await asyncio.wait_for(
            process.communicate(),
            timeout=(timeout_ms / 1000) if timeout_ms else None,
        )
    except TimeoutError as error:
        process.kill()
        stdout_bytes, stderr_bytes = await process.communicate()
        timeout_seconds = (timeout_ms / 1000) if timeout_ms else 0
        raise subprocess.TimeoutExpired(
            args,
            timeout_seconds,
            output=stdout_bytes.decode(errors="replace"),
            stderr=stderr_bytes.decode(errors="replace"),
        ) from error

    stdout = stdout_bytes.decode(errors="replace")
    stderr = stderr_bytes.decode(errors="replace")
    result = subprocess.CompletedProcess(
        args=args,
        returncode=process.returncode or 0,
        stdout=stdout,
        stderr=stderr,
    )

    if expect_success and result.returncode != 0:
        output = combine_command_output(result.stdout, result.stderr)
        raise RuntimeError(output or f"Command failed: {' '.join(args)}")

    return result


def exec_shell(
    *,
    container_name: str,
    shell: str,
    command: str,
    timeout_ms: int | None,
    expect_success: bool = True,
    working_directory: str | None = None,
    environment: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    args = [default_docker_bin(), "exec"]
    if working_directory is not None:
        args.extend(["--workdir", working_directory])
    for key, value in (environment or {}).items():
        args.extend(["--env", f"{key}={value}"])
    args.extend([container_name, shell, "-c", command])
    return run_docker_command(
        args,
        timeout_ms=timeout_ms,
        expect_success=expect_success,
    )


async def aexec_shell(
    *,
    container_name: str,
    shell: str,
    command: str,
    timeout_ms: int | None,
    expect_success: bool = True,
    working_directory: str | None = None,
    environment: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    args = [default_docker_bin(), "exec"]
    if working_directory is not None:
        args.extend(["--workdir", working_directory])
    for key, value in (environment or {}).items():
        args.extend(["--env", f"{key}={value}"])
    args.extend([container_name, shell, "-c", command])
    return await arun_docker_command(
        args,
        timeout_ms=timeout_ms,
        expect_success=expect_success,
    )


def configure_git_safe_directory(
    *,
    container_name: str,
    shell: str,
    working_directory: str,
    timeout_ms: int | None,
) -> subprocess.CompletedProcess[str]:
    """Allow Git commands to inspect the bind-mounted workspace in a container."""
    # Bind-mounted workspaces can trip Git's ownership protection inside the
    # container, which turns basic status/diff checks into harness noise.
    command = (
        "git config --global --add safe.directory " f"{shlex.quote(working_directory)}"
    )
    return exec_shell(
        container_name=container_name,
        shell=shell,
        command=command,
        timeout_ms=timeout_ms,
        expect_success=False,
    )


def transfer_with_container_helper(
    *,
    container_name: str,
    script: str,
    input_bytes: bytes | None,
    timeout_ms: int | None,
) -> subprocess.CompletedProcess[bytes]:
    return run_docker_binary_command(
        [
            default_docker_bin(),
            "exec",
            "-i",
            container_name,
            "python3",
            "-c",
            script,
        ],
        input_bytes=input_bytes,
        timeout_ms=timeout_ms,
    )

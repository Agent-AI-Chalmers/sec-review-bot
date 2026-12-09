import asyncio
import os
import subprocess
from pathlib import Path
from unittest.mock import patch

import pytest

from sec_review_agents.filesystem.backend_factory import (
    create_backend_with_path_views,
)
from sec_review_agents.filesystem.docker_backend import DockerSandboxBackend
from sec_review_agents.filesystem.docker_runtime import (
    default_docker_bin,
    is_docker_runtime_available,
)
from sec_review_agents.filesystem.path_views import (
    PathView,
    workspace_view,
)
from sec_review_agents.runtime.backend_cleanup import amanaged_backend

pytestmark = pytest.mark.integration


def _docker_available() -> bool:
    return is_docker_runtime_available(default_docker_bin())


@pytest.mark.skipif(
    not _docker_available(),
    reason="Docker runtime is not available in this environment.",
)
@pytest.mark.asyncio
async def test_docker_execute_bounds_large_init_commit_diff_output(
    tmp_path: Path,
) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    _create_large_init_commit_repository(workspace)
    host_result = await asyncio.to_thread(
        subprocess.run,
        ["git", "show", "--stat", "--patch", "--root", "HEAD"],
        cwd=workspace,
        check=True,
        capture_output=True,
        text=True,
    )
    assert isinstance(host_result.stdout, str)
    assert len(host_result.stdout.encode("utf-8")) > 8192

    with patch.dict(
        os.environ,
        {"AGENT_DOCKER_MAX_OUTPUT_BYTES": "8192"},
        clear=False,
    ):
        backend = create_backend_with_path_views(
            container_name_prefix="init-diff-bound-test",
            path_views=[
                workspace_view(host_path=workspace, writable=True),
            ],
        )

    assert isinstance(backend, DockerSandboxBackend)
    async with amanaged_backend(backend):
        result = backend.execute(
            "git show --stat --patch --root HEAD",
        )

    assert result.exit_code == 0
    assert result.truncated
    assert len(result.output.encode("utf-8")) <= 8192
    assert result.output.startswith("commit ")


@pytest.mark.skipif(
    not _docker_available(),
    reason="Docker runtime is not available in this environment.",
)
@pytest.mark.asyncio
async def test_docker_transfers_reject_symlink_escape_between_routes(
    tmp_path: Path,
) -> None:
    """Transfers must not follow container symlinks across route boundaries."""
    workspace = tmp_path / "workspace"
    outside = tmp_path / "outside"
    workspace.mkdir()
    outside.mkdir()
    (outside / "secret.txt").write_bytes(b"secret")
    backend = create_backend_with_path_views(
        container_name_prefix="transfer-symlink-test",
        path_views=[
            workspace_view(host_path=workspace, writable=True),
            PathView(
                host_path=outside,
                container_path="/outside",
                agent_path="/outside",
                writable=True,
            ),
        ],
    )

    assert isinstance(backend, DockerSandboxBackend)
    async with amanaged_backend(backend):
        result = backend.execute("ln -s /outside /workspace/link")
        assert result.exit_code == 0
        download = backend.download_files(["/workspace/link/secret.txt"])[0]
        upload = backend.upload_files([("/workspace/link/secret.txt", b"overwritten")])[
            0
        ]

    assert download.error == "permission_denied"
    assert download.content is None
    assert upload.error == "permission_denied"
    assert (outside / "secret.txt").read_bytes() == b"secret"


def _create_large_init_commit_repository(
    workspace: Path,
) -> None:
    def run(command: list[str]) -> None:
        subprocess.run(
            command,
            cwd=workspace,
            check=True,
            capture_output=True,
            text=True,
        )

    run(["git", "init"])
    run(["git", "config", "user.email", "test@example.com"])
    run(["git", "config", "user.name", "Test User"])
    # One 16 KiB text file comfortably crosses the 8 KiB output boundary. Using
    # hundreds of files would benchmark Git and mount cleanup, not truncation.
    (workspace / "large.txt").write_text(
        "x" * (16 * 1024 - 1) + "\n",
        encoding="utf-8",
    )
    run(["git", "add", "."])
    run(["git", "commit", "-m", "init"])

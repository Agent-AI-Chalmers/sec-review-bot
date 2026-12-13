import subprocess
from pathlib import Path

import pytest

from sec_review_agents.cli.local_git import (
    git_ref_exists,
    is_likely_git_sha,
    repo_default_branch,
    repo_full_name,
    repo_head_sha,
    require_commit_sha,
    resolve_git_ref,
)


def _run_git(repo_path: Path, *args: str) -> str:
    result = subprocess.run(
        ["git", *args],
        cwd=repo_path,
        check=True,
        capture_output=True,
        text=True,
    )
    return result.stdout.strip()


def _init_repo(repo_path: Path) -> str:
    repo_path.mkdir()
    _run_git(repo_path, "init", "-b", "main")
    _run_git(repo_path, "config", "user.name", "Test User")
    _run_git(repo_path, "config", "user.email", "test@example.com")
    (repo_path / "README.md").write_text("# test\n", encoding="utf-8")
    _run_git(repo_path, "add", "README.md")
    _run_git(repo_path, "commit", "-m", "init")
    return _run_git(repo_path, "rev-parse", "HEAD")


def test_local_git_helpers_resolve_refs_and_check_commit_existence(
    tmp_path: Path,
) -> None:
    repo_path = tmp_path / "repo"
    head_sha = _init_repo(repo_path)
    blob_sha = _run_git(repo_path, "hash-object", "README.md")
    _run_git(repo_path, "update-ref", "refs/local/readme-blob", blob_sha)

    assert resolve_git_ref(repo_path, "main") == head_sha
    assert resolve_git_ref(repo_path, "missing-ref") == "missing-ref"
    assert git_ref_exists(repo_path, "main")
    assert not git_ref_exists(repo_path, "refs/local/readme-blob")
    assert not git_ref_exists(repo_path, "missing-ref")
    assert require_commit_sha(repo_path, "--base-sha", head_sha[:10]) == head_sha
    with pytest.raises(SystemExit, match="--head-sha commit does not exist"):
        require_commit_sha(repo_path, "--head-sha", "0" * 40)
    assert repo_head_sha(repo_path) == head_sha
    assert repo_default_branch(repo_path) == "main"
    assert repo_full_name(repo_path, "owner/repo") == "owner/repo"
    assert repo_full_name(repo_path, None) == "local/repo"


def test_ambiguous_commit_prefix_requests_a_longer_sha(tmp_path: Path) -> None:
    """These two fixed commit messages produce the same seven-digit SHA-1 prefix."""
    _run_git(tmp_path, "init", "--object-format=sha1")
    tree = _run_git(tmp_path, "write-tree")
    identity = "A <x@example.com> 1598018890 +0000"
    for number in (13265, 20278):
        (tmp_path / "commit").write_bytes(
            f"tree {tree}\nauthor {identity}\ncommitter {identity}\n\nmessage-{number}\n".encode()
        )
        sha = _run_git(tmp_path, "hash-object", "-w", "-t", "commit", "commit")
        assert sha.startswith("a4760d2")
        assert require_commit_sha(tmp_path, "--base-sha", sha) == sha

    with pytest.raises(SystemExit, match=r"--base-sha.*ambiguous.*a4760d2.*longer"):
        require_commit_sha(tmp_path, "--base-sha", "a4760d2")


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("abcdef0", True),
        ("ABCDEF0123456789", True),
        ("abcdef", False),
        ("gabcdef", False),
        ("a" * 41, False),
    ],
)
def test_is_likely_git_sha(value: str, expected: bool) -> None:
    assert is_likely_git_sha(value) is expected


def test_default_branch_preserves_nested_remote_branch_name(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    head = _init_repo(repo)
    remote = "refs/remotes/origin/release/stable"
    _run_git(repo, "update-ref", remote, head)
    _run_git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", remote)

    assert repo_default_branch(repo) == "release/stable"


def test_head_sha_uses_fallback_before_first_commit(tmp_path: Path) -> None:
    _run_git(tmp_path, "init", "-b", "main")

    assert repo_head_sha(tmp_path) == "local-worktree"


def test_resolve_git_ref_returns_commit_for_annotated_tag(tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    head = _init_repo(repo)
    _run_git(repo, "tag", "-a", "release", "-m", "release")

    assert resolve_git_ref(repo, "release") == head


@pytest.mark.parametrize("workflow", ["pr", "repository"])
def test_local_cli_rejects_two_spellings_of_same_commit(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, workflow: str
) -> None:
    from sec_review_agents.cli import run_local_pr, run_local_repository

    repo = tmp_path / "repo"
    head = _init_repo(repo)
    output = tmp_path / "runs"
    args = [
        "replay",
        "--repo",
        str(repo),
        "--output-dir",
        str(output),
        "--materialize-only",
        "--base-sha",
        head[:10],
    ]
    if workflow == "pr":
        command = run_local_pr
        args.extend(["--head-sha", head, "--title", "Example"])
    else:
        command = run_local_repository
        args.extend(["--scan-mode", "incremental"])
    monkeypatch.setattr("sys.argv", args)
    monkeypatch.setattr(command, "bootstrap_agents_env", lambda: None)
    with pytest.raises(SystemExit, match="base-sha != head-sha"):
        command.main()
    assert not output.exists()

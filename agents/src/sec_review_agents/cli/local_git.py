import re
import subprocess
from pathlib import Path

GIT_SHA_RE = r"^[a-f0-9]{7,40}$"


def _resolve_commit(repo_path: Path, git_ref: str) -> str | None:
    process = subprocess.run(
        ["git", "rev-parse", "--verify", "--end-of-options", f"{git_ref}^{{commit}}"],
        cwd=repo_path,
        check=False,
        capture_output=True,
        text=True,
    )
    return process.stdout.strip() if process.returncode == 0 else None


def resolve_git_ref(repo_path: Path, git_ref: str) -> str:
    """Resolve a local replay ref, falling back to the caller's ref spelling."""
    return _resolve_commit(repo_path, git_ref) or git_ref.strip()


def git_ref_exists(repo_path: Path, ref: str) -> bool:
    return _resolve_commit(repo_path, ref) is not None


def require_commit_sha(repo_path: Path, option: str, value: str) -> str:
    """Expand CLI abbreviations before comparing the ends of a review window."""
    sha = value.strip()
    if not is_likely_git_sha(sha):
        raise SystemExit(f"{option} must be a valid commit SHA (7-40 hex chars).")
    commit = _resolve_commit(repo_path, sha)
    if commit is not None:
        return commit
    if len(sha) < 40:
        # Ask Git for the candidates instead of matching its localized error text.
        candidates = subprocess.run(
            ["git", "rev-parse", f"--disambiguate={sha}"],
            cwd=repo_path,
            check=False,
            capture_output=True,
        )
        if len(candidates.stdout.splitlines()) > 1:
            raise SystemExit(
                f"{option} ambiguous commit prefix {sha}. Use a longer SHA."
            )
    raise SystemExit(f"{option} commit does not exist in repo: {sha}")


def is_likely_git_sha(value: str) -> bool:
    """Return whether value has the local CLI's accepted SHA spelling."""
    return bool(re.fullmatch(GIT_SHA_RE, value.strip(), re.IGNORECASE))


def repo_default_branch(repo_path: Path) -> str:
    """Return the likely default branch for a local repository replay."""
    origin_head = subprocess.run(
        ["git", "symbolic-ref", "refs/remotes/origin/HEAD"],
        cwd=repo_path,
        check=False,
        capture_output=True,
        text=True,
    )
    origin_head_value = origin_head.stdout.strip()
    if origin_head.returncode == 0 and origin_head_value.startswith(
        "refs/remotes/origin/"
    ):
        return origin_head_value.removeprefix("refs/remotes/origin/")

    current_branch = subprocess.run(
        ["git", "branch", "--show-current"],
        cwd=repo_path,
        check=False,
        capture_output=True,
        text=True,
    )
    current_branch_value = current_branch.stdout.strip()
    return current_branch_value or "main"


def repo_head_sha(repo_path: Path) -> str:
    """Return HEAD's SHA or a stable local fallback when HEAD cannot be read."""
    return _resolve_commit(repo_path, "HEAD") or "local-worktree"


def repo_full_name(repo_path: Path, explicit: str | None) -> str:
    """Return an explicit repo full name or a local/<directory> placeholder."""
    if explicit and explicit.strip():
        return explicit.strip()
    return f"local/{repo_path.name}"

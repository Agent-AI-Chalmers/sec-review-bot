"""Local replay must preserve the requested revision window through worker preparation."""

import json
import os
import subprocess
from pathlib import Path
from unittest.mock import patch

import pytest

from sec_review_agents.artifacts.reference import ArtifactReference
from sec_review_agents.cli.local_execution import build_local_workflow_request
from sec_review_agents.cli.local_materialization import issue
from sec_review_agents.cli.local_materialization.common import (
    ReviewBundle,
    result_path_for_bundle,
)
from sec_review_agents.cli.local_materialization.pull_request import (
    build_local_pull_request_bundle,
)
from sec_review_agents.cli.local_materialization.repository import (
    _build_changed_files,
    build_local_repository_security_bundle,
)
from sec_review_agents.contract_versions import EXECUTION_API_VERSION
from sec_review_agents.workspace.snapshots import restore_workspace_from_snapshot_tar

SETUP = "setup:\n  - run: echo ready\n"


def _git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", *args], cwd=repo, check=True, capture_output=True, text=True
    ).stdout.strip()


def _commit(repo: Path, message: str) -> str:
    _git(repo, "add", "-A")
    _git(repo, "commit", "-m", message)
    return _git(repo, "rev-parse", "HEAD")


@pytest.fixture
def repo(tmp_path: Path, monkeypatch) -> Path:
    monkeypatch.setenv("SEC_REVIEW_AGENT_INPUT_BUNDLE_ROOT", str(tmp_path / "out"))
    source = tmp_path / "repo"
    source.mkdir()
    _git(source, "init", "-b", "main")
    _git(source, "config", "user.name", "Test User")
    _git(source, "config", "user.email", "test@example.com")
    (source / "README.md").write_text("local\n")
    _commit(source, "initial")
    (source / "app.py").write_text("value = 1\n")
    (source / "旧名.py").write_text("print('hello')\n")
    (source / "legacy.py").write_text("old\n")
    _commit(source, "base")
    return source


@pytest.fixture
def window(repo: Path) -> tuple[str, str, str]:
    base = _git(repo, "rev-parse", "main")
    _git(repo, "switch", "-c", "feature")
    (repo / "app.py").write_text("value = 2\n")
    (repo / "legacy.py").unlink()
    middle = _commit(repo, "update and delete")
    (repo / "旧名.py").rename(repo / "new\tname\r.py")
    (repo / " notes.md ").touch()
    head = _commit(repo, "rename and add")
    (repo / "app.py").write_text("uncommitted\n")
    (repo / "scratch").touch()
    return base, middle, head


def _check_bundle(
    bundle: ReviewBundle, *, expected_input: dict, history: list[str]
) -> None:
    root = bundle.local_root_path
    assert root.name == bundle.run_id
    assert not (root / "workspace").exists()
    assert not bundle.input_root_path.exists()
    reference = ArtifactReference.from_mapping(bundle.input["input_bundle"])
    assert Path.from_uri(reference.uri) == root / "input.tar.zst"
    expected = {
        "api_version": EXECUTION_API_VERSION,
        "input_bundle": reference.as_dict(),
        **expected_input,
    }
    assert bundle.input == expected
    assert json.loads((root / f"{bundle.workflow}-input.json").read_text()) == expected

    request = build_local_workflow_request(bundle, timeout_seconds=60)
    prepared = request.prepared_input
    assert prepared.setup_declaration == expected.get("setup_declaration")
    assert Path(prepared.artifact_root_path) == root / "artifacts"
    assert {p.name for p in bundle.input_root_path.iterdir()} == {
        "manifest.json",
        "workspace.snapshot.tar",
    }
    snapshot = Path(prepared.workspace_snapshot_tar_path)
    assert snapshot == root / "input/workspace.snapshot.tar"

    restored = restore_workspace_from_snapshot_tar(
        tar_path=snapshot, destination_path=root / "restored"
    )
    assert _git(restored, "remote") == ""
    assert _git(restored, "branch", "--show-current") == ""
    assert _git(restored, "status", "--porcelain") == ""
    commits = _git(restored, "rev-list", "HEAD").splitlines()
    if len(history) == 1:
        assert commits == history
    else:
        assert commits[: len(history)] == history


def _issue(
    repo: Path, *, repo_full_name_value: str | None = None, **kwargs
) -> ReviewBundle:
    return issue.build_local_issue_bundle(
        repo_path=repo,
        title="Local issue",
        body="Reproduction",
        issue_number=42,
        repo_full_name_value=repo_full_name_value,
        output_dir=repo.parent / "out",
        **kwargs,
    )


@pytest.mark.parametrize("explicit", [False, True], ids=["current", "target"])
def test_issue_includes_only_the_selected_commit(repo, window, explicit):
    base, _, head = window
    options = (
        {
            "target_branch": "main",
            "repo_full_name_value": "octo/demo",
            "review_objective": "audit",
            "test_changes": "deny",
            "setup_declaration_content": SETUP,
        }
        if explicit
        else {}
    )
    bundle = _issue(repo, **options)
    assert bundle.workflow == "issue-review"
    _check_bundle(
        bundle,
        history=[base if explicit else head],
        expected_input={
            "issue": {
                "owner": "octo" if explicit else "local",
                "repo": "demo" if explicit else "repo",
                "repo_full_name": "octo/demo" if explicit else "local/repo",
                "title": "Local issue",
                "body": "Reproduction",
                "number": 42,
            },
            "review_intent": {"objective": "audit", "test_changes": "deny"}
            if explicit
            else {"objective": "repair", "test_changes": "allow"},
            **({"setup_declaration": SETUP} if explicit else {}),
        },
    )


def test_pull_request_preserves_both_ends_and_intermediate_commits(repo, window):
    base, middle, head = window
    bundle = build_local_pull_request_bundle(
        repo_path=repo,
        title="Local PR",
        body="Changes",
        pr_number=37,
        repo_full_name_value="octo/demo",
        output_dir=repo.parent / "out",
        base_ref="main",
        head_ref="feature",
        test_changes="deny",
        setup_declaration_content=SETUP,
    )
    assert bundle.workflow == "pull-request-review"
    _check_bundle(
        bundle,
        history=[head, middle, base],
        expected_input={
            "review_intent": {"objective": "audit", "test_changes": "deny"},
            "setup_declaration": SETUP,
            "pr": {
                "owner": "octo",
                "repo": "demo",
                "repo_full_name": "octo/demo",
                "title": "Local PR",
                "body": "Changes",
                "number": 37,
                "base_ref": "main",
                "base_sha": base,
                "head_ref": "feature",
                "head_sha": head,
                "commit_shas": [head, middle],
                "review_window": {
                    "kind": "full",
                    "base_sha": base,
                    "head_sha": head,
                    "reason": "pull-request-scope",
                },
            },
        },
    )


@pytest.mark.parametrize("incremental", [False, True], ids=["full", "incremental"])
def test_repository_preserves_scope_and_only_fetches_history_for_a_window(
    repo, window, incremental
):
    base, middle, head = window
    mode = "incremental" if incremental else "full"
    bundle = build_local_repository_security_bundle(
        repo_path=repo,
        output_dir=repo.parent / "out",
        ref="feature",
        target_branch="release",
        default_branch="trunk",
        scan_mode=mode,
        baseline_ref="main" if incremental else None,
        paths_ignore=["docs", "**/*.generated.py"],
        test_changes="deny",
        setup_declaration_content=SETUP,
    )
    changes = [
        {"path": " notes.md ", "status": "added", "previous_path": None},
        {"path": "app.py", "status": "modified", "previous_path": None},
        {"path": "legacy.py", "status": "deleted", "previous_path": None},
        {"path": "new\tname\r.py", "status": "renamed", "previous_path": "旧名.py"},
    ]
    assert bundle.workflow == "repository-review"
    _check_bundle(
        bundle,
        history=[head, middle, base] if incremental else [head],
        expected_input={
            "review_intent": {"objective": "audit", "test_changes": "deny"},
            "setup_declaration": SETUP,
            "scan_target": {
                "target_branch": "release",
                "default_branch": "trunk",
                "event_type": "manual",
                "scan_mode": mode,
                "base_sha": base if incremental else None,
                "head_sha": head,
                "commit_shas": [head, middle] if incremental else [],
            },
            "scan_scope": {
                "paths_ignore": ["docs", "**/*.generated.py"],
                "incremental_changed_files": changes if incremental else [],
            },
        },
    )


@pytest.mark.parametrize(
    ("options", "diagnostic"),
    [
        ({"scan_mode": "partial"}, "scan_mode"),
        ({"paths_ignore": ["docs", " "]}, "paths_ignore"),
        ({"scan_mode": "incremental"}, "no baseline_ref"),
        ({"scan_mode": "incremental", "baseline_ref": "main"}, "same commit"),
        ({"scan_mode": "incremental", "baseline_ref": "other"}, "not an ancestor"),
    ],
)
def test_repository_rejects_invalid_scope_instead_of_running_a_full_scan(
    repo, options, diagnostic
):
    if options.get("baseline_ref") == "other":
        _git(repo, "switch", "-c", "other", "HEAD~1")
        (repo / "extra").touch()
        _commit(repo, "unrelated change")
        _git(repo, "switch", "main")
    output = repo.parent / "out"
    with pytest.raises(ValueError, match=diagnostic):
        build_local_repository_security_bundle(
            repo_path=repo, output_dir=output, **options
        )
    assert not list(output.glob("local-run-*"))


def test_git_statuses_keep_distinct_meanings_and_sort_by_destination():
    with patch(
        "sec_review_agents.cli.local_materialization.repository.subprocess.run"
    ) as run:
        run.return_value.stdout = b"T\0z.py\0C100\0old.py\0new.py\0"
        assert _build_changed_files(Path("/repo"), "base", "head") == [
            {"path": "new.py", "status": "copied", "previous_path": "old.py"},
            {"path": "z.py", "status": "type_changed", "previous_path": None},
        ]
        run.return_value.stdout = b"U\0unmerged.py\0"
        with pytest.raises(ValueError):
            _build_changed_files(Path("/repo"), "base", "head")


@pytest.mark.skipif(os.name != "posix", reason="Requires byte-oriented file names")
@pytest.mark.parametrize("invalid_source", [False, True], ids=["new-name", "old-name"])
def test_incremental_bundle_identifies_non_utf8_git_path(repo, invalid_source):
    invalid = repo / os.fsdecode(b"caf\xe9.c")
    valid = repo / "café.c"
    source, target = (invalid, valid) if invalid_source else (valid, invalid)
    source.write_bytes(b"unchanged\n")
    base = _commit(repo, "source")
    source.rename(target)
    _commit(repo, "rename")
    output = repo.parent / "out"
    with pytest.raises(ValueError, match="UTF-8") as error:
        build_local_repository_security_bundle(
            repo_path=repo,
            output_dir=output,
            scan_mode="incremental",
            baseline_ref=base,
        )
    assert r"caf\xe9.c" in str(error.value)
    assert not list(output.glob("local-run-*"))


def test_repeated_preparation_keeps_the_last_validated_snapshot(repo):
    bundle = _issue(repo)
    archive = bundle.archive_path
    packed = archive.read_bytes()
    archive.write_bytes(b"corrupt")
    with pytest.raises(ValueError, match="size"):
        build_local_workflow_request(bundle, timeout_seconds=60)
    assert not bundle.input_root_path.exists()

    archive.write_bytes(packed)
    build_local_workflow_request(bundle, timeout_seconds=60)
    snapshot = bundle.input_root_path / "workspace.snapshot.tar"
    before = snapshot.read_bytes()
    for _ in range(2):
        request = build_local_workflow_request(bundle, timeout_seconds=60)
        assert (
            Path(request.prepared_input.workspace_snapshot_tar_path).read_bytes()
            == before
        )
        assert list(bundle.local_root_path.rglob(snapshot.name)) == [snapshot]
    archive.write_bytes(b"corrupt")
    with pytest.raises(ValueError, match="size"):
        build_local_workflow_request(bundle, timeout_seconds=60)
    assert snapshot.read_bytes() == before


@pytest.mark.parametrize("fail_packing", [False, True])
def test_preparation_materials_are_temporary(repo, monkeypatch, fail_packing):
    pack = issue.pack_input_bundle
    inputs = []

    def capture_pack(bundle, *, input_root):
        inputs.append(input_root)
        assert (input_root.parent / "workspace/.git").is_dir()
        assert (input_root / "workspace.snapshot.tar").is_file()
        assert not bundle.input_root_path.exists()
        if fail_packing:
            raise RuntimeError("packing failed")
        return pack(bundle, input_root=input_root)

    monkeypatch.setattr(issue, "pack_input_bundle", capture_pack)
    if fail_packing:
        with pytest.raises(RuntimeError, match="packing failed"):
            _issue(repo)
    else:
        assert _issue(repo).archive_path.is_file()
    assert len(inputs) == 1
    assert not inputs[0].parent.exists()


def test_local_issue_strategy_result_path_uses_strategy_suffix(tmp_path: Path):
    bundle = ReviewBundle(
        workflow="issue-review",
        run_id="run-1",
        input={},
        local_root_path=tmp_path,
        issue_strategy="two-stage",
    )
    assert (
        result_path_for_bundle(bundle)
        == tmp_path / "issue-review.two-stage-result.json"
    )

import shutil
import subprocess
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory

from sec_review_agents.cli.local_git import repo_full_name, resolve_git_ref
from sec_review_agents.cli.local_materialization.common import (
    ReviewBundle,
    create_local_run_id,
    materialize_workspace_with_limited_commit_history,
    pack_input_bundle,
    write_input_bundle_manifest,
)
from sec_review_agents.contract_versions import EXECUTION_API_VERSION
from sec_review_agents.utils.files import write_json
from sec_review_agents.workspace.snapshots import (
    WORKSPACE_SNAPSHOT_TAR_NAME,
    create_workspace_snapshot_tar,
)


def _parse_markdown_title_and_body(markdown_path: Path) -> tuple[str, str]:
    content = markdown_path.read_text(encoding="utf-8").strip()
    lines = content.splitlines()

    if not lines:
        return "Local pull request replay", ""

    first_line = lines[0].strip()
    if first_line.startswith("#"):
        title = first_line.lstrip("#").strip() or "Local pull request replay"
        body = "\n".join(lines[1:]).strip()
        return title, body

    if len(lines) == 1:
        return first_line or "Local pull request replay", ""

    return first_line or "Local pull request replay", "\n".join(lines[1:]).strip()


def infer_pull_request_from_markdown(pr_md_path: Path) -> tuple[str, str]:
    return _parse_markdown_title_and_body(pr_md_path)


def build_local_pull_request_bundle(
    *,
    repo_path: Path,
    title: str,
    body: str,
    pr_number: int,
    repo_full_name_value: str | None,
    output_dir: Path,
    base_ref: str,
    head_ref: str = "HEAD",
    test_changes: str = "allow",
    setup_declaration_content: str | None = None,
) -> ReviewBundle:
    run_id = create_local_run_id()
    pr_number_value = int(pr_number)
    repo_name = repo_full_name(repo_path, repo_full_name_value)
    owner_login, repo_short_name = repo_name.split("/", 1)
    base_sha = resolve_git_ref(repo_path, base_ref)
    head_sha = resolve_git_ref(repo_path, head_ref)
    bundle = ReviewBundle(
        workflow="pull-request-review",
        run_id=run_id,
        input={},
        local_root_path=output_dir / run_id,
    )

    if bundle.local_root_path.exists():
        shutil.rmtree(bundle.local_root_path)

    bundle.local_root_path.mkdir(parents=True)
    with TemporaryDirectory(prefix="sec-review-preparation-") as temporary_directory:
        preparation_root = Path(temporary_directory)
        input_root = preparation_root / "input"
        preparation_workspace = preparation_root / "workspace"
        history_root = input_root / "history"

        (input_root / "history").mkdir(parents=True, exist_ok=True)
        materialize_workspace_with_limited_commit_history(
            source_repo_path=repo_path,
            workspace_path=preparation_workspace,
            refs=[base_sha, head_sha],
        )
        create_workspace_snapshot_tar(
            workspace_path=preparation_workspace,
            tar_path=input_root / WORKSPACE_SNAPSHOT_TAR_NAME,
        )
        write_input_bundle_manifest(input_root)

        linked_issues = {
            "relation_type": "cross-referenced",
            "source": "timeline",
            "sources_checked": ["timeline"],
            "issues": [],
            "prs": [],
        }

        commit_shas_output = subprocess.run(
            ["git", "rev-list", f"{base_sha}..{head_sha}"],
            cwd=repo_path,
            check=False,
            capture_output=True,
            text=True,
        ).stdout
        commit_shas = [
            line.strip() for line in commit_shas_output.splitlines() if line.strip()
        ]
        # Input preparation validates this object against the v1 pull request schema, so it carries exactly
        # the subject the GitHub producer builds and nothing else: the contract forbids additional
        # properties, and the local path has no webhook payload to explain extra fields.
        #
        # A local run always covers the whole pull request, so the review window is the pull request
        # range itself. Reporting it keeps this file shaped like the GitHub producer's, which is what
        # the scope prompts read.
        review_window = {
            "kind": "full",
            "base_sha": base_sha,
            "head_sha": head_sha,
            "reason": "pull-request-scope",
        }
        pr_subject = {
            "owner": owner_login,
            "repo": repo_short_name,
            "repo_full_name": repo_name,
            "number": pr_number_value,
            "title": title,
            "body": body,
            "base_ref": base_ref,
            "base_sha": base_sha,
            "head_ref": head_ref,
            "head_sha": head_sha,
            "commit_shas": commit_shas,
            "review_window": review_window,
        }

        write_json(history_root / "linked-context.json", linked_issues)

        input_bundle = pack_input_bundle(bundle, input_root=input_root)
    input_data = {
        "api_version": EXECUTION_API_VERSION,
        "review_intent": {
            "objective": "audit",
            "test_changes": test_changes,
        },
        "pr": pr_subject,
        "input_bundle": input_bundle,
        **(
            {"setup_declaration": setup_declaration_content}
            if setup_declaration_content is not None
            else {}
        ),
    }

    input_path = bundle.local_root_path / "pull-request-review-input.json"
    write_json(input_path, input_data)
    return replace(bundle, input=input_data)

import io
from copy import deepcopy
from pathlib import Path
from unittest.mock import Mock

import pytest

from sec_review_agents.artifacts.reference import local_artifact_reference
from sec_review_agents.contract_versions import INPUT_BUNDLE_ARTIFACT_VERSION
from sec_review_agents.entrypoints import input_preparation
from sec_review_agents.entrypoints.input_preparation import (
    prepare_run_input,
    prepare_workflow_input,
)
from sec_review_agents.workflows.prepared_input import (
    PreparedIssueInput,
    PreparedPullRequestInput,
    PreparedRepositoryInput,
)
from tests.contract_fixtures import contract_fixture
from tests.input_bundle import write_test_input_bundle
from tests.project_paths import CONTRACTS_ROOT

CORPUS = (
    CONTRACTS_ROOT
    / "tar-zstd-artifact"
    / "profiles"
    / "input-bundle"
    / INPUT_BUNDLE_ARTIFACT_VERSION
    / "corpus"
)


@pytest.fixture(autouse=True)
def isolated_roots(monkeypatch, tmp_path):
    monkeypatch.setenv(input_preparation.ARTIFACT_ROOT_ENV, str(tmp_path / "artifacts"))
    monkeypatch.setenv(input_preparation.RUN_INPUT_ROOT_ENV, str(tmp_path / "inputs"))
    monkeypatch.delenv(input_preparation.INPUT_BUNDLE_ROOT_ENV, raising=False)
    monkeypatch.delenv("SEC_REVIEW_ARTIFACT_S3_BUCKET", raising=False)


@pytest.fixture
def bundle(tmp_path):
    root = tmp_path / "source"
    root.mkdir()
    (root / "workspace.snapshot.tar").write_bytes(b"workspace snapshot")
    return write_test_input_bundle(root)


@pytest.fixture
def issue(bundle):
    return contract_fixture("issue-review-input.json") | {"input_bundle": bundle}


@pytest.mark.parametrize("setup", [None, "setup:\n  - run: echo hi\n"])
def test_run_keeps_setup_inline_and_input_outside_publishable_artifacts(
    issue, setup, tmp_path
):
    if setup is not None:
        issue["setup_declaration"] = setup
    prepared = prepare_run_input(issue, run_id="run-1", workflow="issue-review")
    assert isinstance(prepared, PreparedIssueInput)
    assert prepared.setup_declaration == setup
    assert "setup_declaration_content" not in prepared.model_dump()
    assert prepared.artifact_root_path == str(tmp_path / "artifacts/run-1")
    assert prepared.analyzer_artifacts_path == str(
        tmp_path / "artifacts/run-1/analyzer"
    )
    snapshot = Path(prepared.workspace_snapshot_tar_path)
    assert snapshot == tmp_path / "inputs/run-1/workspace.snapshot.tar"
    assert snapshot.read_bytes() == b"workspace snapshot"


def test_preparing_a_retry_replaces_stale_files_and_preserves_caller_input(issue):
    before = deepcopy(issue)
    first = prepare_run_input(issue, run_id="run-1", workflow="issue-review")
    snapshot = Path(first.workspace_snapshot_tar_path)
    stale = snapshot.with_name("stale")
    stale.write_bytes(b"from earlier attempt")
    snapshot.write_bytes(b"stale snapshot")
    assert prepare_run_input(issue, run_id="run-1", workflow="issue-review") == first
    assert snapshot.read_bytes() == b"workspace snapshot"
    assert not stale.exists()
    assert issue == before


def test_default_roots_separate_inputs_from_artifacts(monkeypatch, tmp_path, issue):
    monkeypatch.setenv("SEC_REVIEW_CONTRACTS_ROOT", str(CONTRACTS_ROOT))
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv(input_preparation.ARTIFACT_ROOT_ENV)
    monkeypatch.delenv(input_preparation.RUN_INPUT_ROOT_ENV)
    prepared = prepare_run_input(issue, run_id="run-1", workflow="issue-review")
    assert prepared.artifact_root_path == str(tmp_path / ".agent-artifacts/run-1")
    assert prepared.workspace_snapshot_tar_path == str(
        tmp_path / ".agent-run-inputs/run-1/workspace.snapshot.tar"
    )


@pytest.mark.parametrize(
    "workflow", ["issue-review-single-agent", "issue-review-two-stage"]
)
def test_local_issue_variants_are_not_public_workflows(issue, workflow):
    with pytest.raises(ValueError, match="Unsupported workflow"):
        prepare_run_input(issue, run_id="run-1", workflow=workflow)


def test_run_id_validation_precedes_materialization(issue, tmp_path):
    with pytest.raises(ValueError, match="run_id"):
        prepare_run_input(issue, run_id="not valid", workflow="issue-review")
    assert not (tmp_path / "inputs").exists()


@pytest.mark.parametrize("root", [".agent-artifacts", "inputs"])
def test_run_directory_must_resolve_inside_its_root(monkeypatch, tmp_path, root, issue):
    monkeypatch.chdir(tmp_path)
    monkeypatch.delenv(input_preparation.ARTIFACT_ROOT_ENV)
    directory = tmp_path / root
    directory.mkdir()
    (directory / "run-1").symlink_to(tmp_path / "elsewhere", target_is_directory=True)
    with pytest.raises(ValueError, match="resolves outside"):
        prepare_run_input(issue, run_id="run-1", workflow="issue-review")
    assert not (tmp_path / "elsewhere").exists()


def test_explicit_artifact_root_rejects_parent_escape():
    with pytest.raises(ValueError, match="resolves outside"):
        input_preparation.workflow_artifact_root(run_id="../outside")


@pytest.mark.parametrize("workflow", ["issue-review", "pull-request-review"])
def test_direct_review_prepares_stage_directories_and_owns_its_metadata(
    tmp_path, bundle, workflow
):
    payload = contract_fixture(f"{workflow}-input.json") | {"input_bundle": bundle}
    root = tmp_path / "output"
    prepared = prepare_workflow_input(payload, workflow, artifact_root_path=root)
    assert isinstance(prepared, (PreparedIssueInput, PreparedPullRequestInput))
    assert prepared.workflow == workflow
    assert prepared.review_intent.objective == "audit"
    assert prepared.review_intent.test_changes == "allow"
    assert prepared.artifact_root_path == str(root)
    assert prepared.workspace_snapshot_tar_path == str(
        root / "input-bundle/workspace.snapshot.tar"
    )
    assert prepared.analyzer_artifacts_path == str(root / "analyzer")
    assert prepared.mitigator_artifacts_path == str(root / "mitigator")
    assert prepared.verifier_artifacts_path == str(root / "verifier")
    if isinstance(prepared, PreparedIssueInput):
        assert prepared.issue == payload["issue"]
        prepared.issue["title"] = "worker change"
        assert payload["issue"]["title"] != "worker change"
    else:
        assert prepared.pr == payload["pr"]
        commits = list(payload["pr"]["commit_shas"])
        prepared.pr["commit_shas"].append("worker-change")
        assert payload["pr"]["commit_shas"] == commits
        payload["pr"]["review_window"]["reason"] = "caller-change"
        assert prepared.pr["review_window"]["reason"] == "pull-request-scope"


@pytest.mark.parametrize("mode", ["full", "incremental"])
def test_repository_preparation_owns_the_requested_window_and_scan_scope(
    tmp_path, bundle, mode
):
    payload = contract_fixture(f"repository-review-input-{mode}.json") | {
        "input_bundle": bundle
    }
    root = tmp_path / "output"
    prepared = prepare_workflow_input(
        payload, "repository-review", artifact_root_path=root
    )
    assert isinstance(prepared, PreparedRepositoryInput)
    assert prepared.scan_mode == mode
    assert prepared.base_sha == payload["scan_target"]["base_sha"]
    assert prepared.head_sha == payload["scan_target"]["head_sha"]
    assert prepared.scan_scope.model_dump() == payload["scan_scope"]
    assert prepared.discovery_artifacts_path == str(root / "discovery")
    assert prepared.triage_artifacts_path == str(root / "triage")
    assert prepared.cases_artifacts_path == str(root / "cases")
    prepared.scan_scope.paths_ignore.append("worker-change")
    assert "worker-change" not in payload["scan_scope"]["paths_ignore"]
    if mode == "incremental":
        payload["scan_scope"]["incremental_changed_files"][0]["path"] = "caller-change"
        assert prepared.scan_scope.incremental_changed_files[0].path == "src/webhook.ts"


@pytest.mark.parametrize(
    ("workflow", "objective"),
    [
        ("issue-review", "repair"),
        ("pull-request-review", "audit"),
        ("repository-review", "audit"),
    ],
)
def test_review_intent_preserves_the_callers_test_changes_policy(
    bundle, workflow, objective, tmp_path
):
    suffix = "-full" if workflow == "repository-review" else ""
    payload = contract_fixture(f"{workflow}-input{suffix}.json") | {
        "input_bundle": bundle,
        "review_intent": {"objective": objective, "test_changes": "deny"},
    }
    prepared = prepare_workflow_input(
        payload, workflow, artifact_root_path=tmp_path / "output"
    )
    assert prepared.review_intent.objective == objective
    assert prepared.review_intent.test_changes == "deny"


@pytest.mark.parametrize("link", [False, True])
def test_local_bundle_must_resolve_under_the_configured_root(
    issue, tmp_path, monkeypatch, link
):
    allowed = tmp_path / "allowed"
    allowed.mkdir()
    monkeypatch.setenv(input_preparation.INPUT_BUNDLE_ROOT_ENV, str(allowed))
    if link:
        archive = allowed / "linked.tar.zst"
        archive.symlink_to(tmp_path / "source.tar.zst")
        issue["input_bundle"]["uri"] = archive.as_uri()
    with pytest.raises(ValueError, match="input_bundle.uri must resolve under"):
        prepare_run_input(issue, run_id="run-1", workflow="issue-review")


def test_local_file_uri_requires_local_authority(issue):
    issue["input_bundle"]["uri"] = "file://bundle-host/source.tar.zst"
    with pytest.raises(ValueError, match="input_bundle.uri"):
        prepare_run_input(issue, run_id="run-1", workflow="issue-review")


@pytest.mark.parametrize(
    ("name", "reason"),
    [
        ("invalid-symlink.tar.zst", "unsupported entry type"),
        ("invalid-unexpected-path.tar.zst", "path is not allowed"),
    ],
)
def test_input_profile_is_checked_before_extraction(issue, tmp_path, name, reason):
    issue["input_bundle"] = local_artifact_reference(CORPUS / name).as_dict()
    with pytest.raises(ValueError, match=reason):
        prepare_run_input(issue, run_id="run-1", workflow="issue-review")
    assert not (tmp_path / "inputs/run-1").exists()


def test_materialized_manifest_must_match_the_public_schema(tmp_path):
    manifest = contract_fixture("invalid-input-bundle-manifest-extra-property.json")
    payload = contract_fixture("issue-review-input.json")
    payload["input_bundle"] = write_test_input_bundle(
        tmp_path / "source", manifest=manifest
    )
    with pytest.raises(ValueError, match="unexpected"):
        prepare_run_input(payload, run_id="run-1", workflow="issue-review")


@pytest.fixture
def storage(monkeypatch, bundle):
    monkeypatch.setenv("SEC_REVIEW_ARTIFACT_S3_BUCKET", "sec-review")
    client = Mock()
    content = Path.from_uri(bundle["uri"]).read_bytes()
    client.get_object.return_value = {
        "ContentLength": len(content),
        "Body": io.BytesIO(content),
    }
    monkeypatch.setattr(
        "sec_review_agents.artifacts.s3_adapter.boto3.client", Mock(return_value=client)
    )
    return client


@pytest.mark.parametrize("worker", [False, True])
def test_s3_bundle_uses_the_requested_key_and_exact_byte_budget(
    issue, tmp_path, storage, worker, monkeypatch
):
    reference = issue["input_bundle"]
    digest = reference["digest"].removeprefix("sha256:")
    key = (
        f"runs/run-1/input/{digest}/input-bundle.v1.tar.zst"
        if worker
        else "local/input-bundle.v1.tar.zst"
    )
    reference["uri"] = f"s3://sec-review/{key}"
    monkeypatch.setattr(
        input_preparation, "MAX_INPUT_BUNDLE_BYTES", reference["size_bytes"]
    )
    if worker:
        prepared = prepare_run_input(issue, run_id="run-1", workflow="issue-review")
    else:
        prepared = prepare_workflow_input(
            issue, "issue-review", artifact_root_path=tmp_path / "output"
        )
    storage.get_object.assert_called_once_with(Bucket="sec-review", Key=key)
    assert isinstance(prepared, PreparedIssueInput)
    assert (
        Path(prepared.workspace_snapshot_tar_path).read_bytes() == b"workspace snapshot"
    )


def test_s3_size_budget_rejects_before_download(issue, storage, monkeypatch):
    reference = issue["input_bundle"]
    reference["uri"] = (
        f"s3://sec-review/runs/run-1/input/{reference['digest'][7:]}/input-bundle.v1.tar.zst"
    )
    monkeypatch.setattr(
        input_preparation, "MAX_INPUT_BUNDLE_BYTES", reference["size_bytes"] - 1
    )
    with pytest.raises(ValueError, match="compressed size limit"):
        prepare_run_input(issue, run_id="run-1", workflow="issue-review")
    storage.get_object.assert_not_called()


@pytest.mark.parametrize(
    ("run", "other_digest"), [("run-other", False), ("run-1", True)]
)
def test_worker_rejects_an_unrelated_s3_key_before_download(
    issue, storage, run, other_digest
):
    digest = "0" * 64 if other_digest else issue["input_bundle"]["digest"][7:]
    issue["input_bundle"]["uri"] = (
        f"s3://sec-review/runs/{run}/input/{digest}/input-bundle.v1.tar.zst"
    )
    with pytest.raises(ValueError, match="expected object key"):
        prepare_run_input(issue, run_id="run-1", workflow="issue-review")
    storage.get_object.assert_not_called()


def test_worker_rejects_local_input_in_s3_mode(issue, storage):
    with pytest.raises(ValueError, match="must use s3 in S3 mode"):
        prepare_run_input(issue, run_id="run-1", workflow="issue-review")
    storage.get_object.assert_not_called()


@pytest.mark.parametrize(
    ("field", "reason"), [("digest", "archive digest"), ("size_bytes", "archive size")]
)
def test_materialization_checks_the_actual_archive_before_extracting(
    issue, tmp_path, field, reason
):
    reference = issue["input_bundle"]
    reference[field] = (
        ("sha256:" + "0" * 64) if field == "digest" else reference["size_bytes"] + 1
    )
    with pytest.raises(ValueError, match=reason):
        prepare_run_input(issue, run_id="run-1", workflow="issue-review")
    assert not (tmp_path / "inputs/run-1").exists()


@pytest.mark.parametrize(
    ("budget", "limit", "reason"),
    [
        ("MAX_INPUT_BUNDLE_BYTES", 0, "compressed size limit"),
        ("MAX_INPUT_BUNDLE_ENTRIES", 1, "entry count limit"),
        ("MAX_EXTRACTED_INPUT_BUNDLE_BYTES", 0, "extracted size limit"),
    ],
)
def test_archive_budgets_are_independent(issue, monkeypatch, budget, limit, reason):
    monkeypatch.setattr(input_preparation, budget, limit)
    with pytest.raises(ValueError, match=reason):
        prepare_run_input(issue, run_id="run-1", workflow="issue-review")


@pytest.mark.parametrize(
    ("workflow", "field"),
    [
        ("issue-review", "unexpected_option"),
        ("issue-review", "runtime_context"),
        ("issue-review", "run_id"),
        ("issue-review", "input_bundle"),
        ("issue-review", "workspace_ref"),
        ("repository-review", "generated_at"),
        ("repository-review", "workspace_ref"),
    ],
)
def test_public_input_validation_precedes_materialization(
    workflow, field, bundle, tmp_path
):
    filename = (
        "issue-review-input.json"
        if workflow == "issue-review"
        else "repository-review-input-full.json"
    )
    payload = contract_fixture(filename) | {"input_bundle": bundle}
    if field == "input_bundle":
        del payload[field]
    else:
        payload[field] = "unexpected"
    with pytest.raises(ValueError, match=field):
        prepare_run_input(payload, run_id="run-1", workflow=workflow)
    assert not (tmp_path / "inputs/run-1").exists()


@pytest.mark.parametrize(
    ("patch", "reason"),
    [
        ({"base_sha": None}, "base_sha"),
        ({"commit_shas": []}, "commit_shas"),
        ({"base_sha": "abc", "head_sha": "abc"}, "base_sha must differ from head_sha"),
        (
            {"base_sha": " abc ", "head_sha": "abc"},
            "base_sha must differ from head_sha",
        ),
        (
            {"base_sha": "abc", "head_sha": " abc "},
            "base_sha must differ from head_sha",
        ),
    ],
)
def test_incremental_scan_requires_a_distinct_window(bundle, patch, reason):
    payload = contract_fixture("repository-review-input-incremental.json") | {
        "input_bundle": bundle
    }
    payload["scan_target"].update(patch)
    with pytest.raises(ValueError, match=reason):
        prepare_run_input(payload, run_id="run-1", workflow="repository-review")


@pytest.mark.parametrize(
    ("section", "field", "value"),
    [
        ("scan_target", "base_sha", "abc"),
        ("scan_target", "commit_shas", ["abc"]),
        ("scan_target", "scan_mode", "wide"),
        ("scan_target", "event_type", "workflow_dispatch"),
        (
            "scan_scope",
            "incremental_changed_files",
            [{"path": "src/app.py", "status": "modified", "previous_path": None}],
        ),
    ],
)
def test_full_scan_rejects_invalid_target_and_incremental_fields(
    bundle, section, field, value
):
    payload = contract_fixture("repository-review-input-full.json") | {
        "input_bundle": bundle
    }
    payload[section][field] = value
    with pytest.raises(ValueError, match=field):
        prepare_run_input(payload, run_id="run-1", workflow="repository-review")

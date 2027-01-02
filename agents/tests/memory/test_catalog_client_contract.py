import json
from collections.abc import Generator
from contextlib import contextmanager
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from threading import Thread
from typing import Any
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qsl, urlsplit
from urllib.request import Request
from urllib.response import addinfourl

import pytest
from jsonschema.exceptions import ValidationError
from pydantic import ValidationError as ModelValidationError

from sec_review_agents.agents.memory_maintainer.model import (
    MemoryMaintenanceOutput,
    memory_maintenance_output_model,
)
from sec_review_agents.artifacts.reference import ArtifactReference
from sec_review_agents.contract_versions import MEMORY_CATALOG_API_VERSION
from sec_review_agents.memory.catalog_client import (
    MemoryAutomationPausedError,
    MemoryCatalogClient,
    MemoryCatalogConflictError,
    MemoryPublicationAbandonedError,
)
from sec_review_agents.memory.catalog_schema import _validator
from sec_review_agents.memory.version_commit_input import MemoryTreeVersionCommitInput
from tests.contract_fixtures import memory_catalog_fixture

API_ROOT = f"/{MEMORY_CATALOG_API_VERSION}"


def _report(observation_ids: list[str]) -> dict[str, object]:
    return {
        "summary": "Maintained memory.",
        "observation_decisions": [
            {
                "observation_id": observation_id,
                "action": "added",
                "topics": ["/memory/topics/example.md"],
                "reason": "Adds durable guidance.",
            }
            for observation_id in observation_ids
        ],
    }


def _artifact(
    name: str,
    *,
    media_type: str = "application/tar+zstd",
) -> ArtifactReference:
    return ArtifactReference(
        uri=f"s3://sec-review/{name}",
        digest=f"sha256:{'a' * 64}",
        media_type=media_type,
        size_bytes=42,
    )


@pytest.mark.parametrize(
    "invalid", ["", " ", " obs", "obs ", "obs/01", "a`b", "obs\n02", "obs\n", "经验"]
)
def test_catalog_rejects_invalid_observation_ids(invalid: str) -> None:
    assert not _validator("ExtractionObservation").is_valid(
        {"observation_id": invalid, "body_markdown": "A lesson."}
    )
    assert not _validator("MaintenanceReport").is_valid(_report([invalid]))


def test_maintainer_matches_local_filename_stems_exactly() -> None:
    model = memory_maintenance_output_model(["经验 01"])
    model.model_validate(_report(["经验 01"]))
    with pytest.raises(ModelValidationError):
        model.model_validate(_report([" 经验 01 "]))


@contextmanager
def _exchange(
    path: str,
    response: object,
    *,
    body: dict[str, Any] | None = None,
    status: int = 200,
) -> Generator[MemoryCatalogClient]:
    url = f"http://catalog{API_ROOT}/{path}"
    reply = addinfourl(BytesIO(json.dumps(response).encode()), Message(), url, status)
    client = MemoryCatalogClient("http://catalog/", "unused", timeout_seconds=7)
    with patch(
        "sec_review_agents.memory.catalog_client._open_catalog_request",
        return_value=reply,
    ) as send:
        yield client
    send.assert_called_once()
    request: Request = send.call_args.args[0]
    assert send.call_args.kwargs["timeout"] == 7
    assert request.get_header("Accept") == "application/json"
    assert request.get_method() == ("GET" if body is None else "POST")
    actual, expected = urlsplit(request.full_url), urlsplit(url)
    assert actual._replace(query="") == expected._replace(query="")
    assert sorted(parse_qsl(actual.query, keep_blank_values=True)) == sorted(
        parse_qsl(expected.query)
    )
    if body is None:
        assert request.data is None
    else:
        assert request.get_header("Content-type") == "application/json"
        assert isinstance(request.data, bytes)
        assert json.loads(request.data) == body


def _sample(name: str) -> dict[str, Any]:
    return memory_catalog_fixture(f"valid-{name}.json")


@pytest.mark.parametrize(
    "read,path,fixture",
    [
        (lambda c: c.get_extraction("id/a"), "extractions/id%2Fa", "extraction-record"),
        (
            MemoryCatalogClient.get_observation_backlog,
            "observation-backlog",
            "observation-backlog",
        ),
        (
            MemoryCatalogClient.get_memory_tree_automation,
            "memory-tree/automation",
            "memory-tree-automation",
        ),
        (MemoryCatalogClient.get_memory_tree, "memory-tree", "memory-tree"),
        (
            lambda c: c.get_memory_tree_version(7),
            "memory-tree/versions/7",
            "memory-tree-version",
        ),
        (
            MemoryCatalogClient.list_extractions,
            "extractions?limit=50",
            "extraction-list",
        ),
        (
            MemoryCatalogClient.list_observations,
            "observations?limit=50",
            "observation-list",
        ),
        (
            MemoryCatalogClient.list_memory_tree_versions,
            "memory-tree/versions?limit=50",
            "memory-tree-version-list",
        ),
        (
            lambda c: c.list_memory_tree_versions(before_version=2, limit=10),
            "memory-tree/versions?limit=10&before_version=2",
            "memory-tree-version-list",
        ),
        (
            lambda c: c.list_observations(
                cursor="observations+/=",
                limit=20,
                status="consumed",
                consumed_version=1,
            ),
            "observations?limit=20&status=consumed&consumed_version=1&cursor=observations%2B%2F%3D",
            "observation-list",
        ),
    ],
)
def test_catalog_reads(read, path: str, fixture: str) -> None:
    response = _sample(fixture)
    with _exchange(path, response) as client:
        assert read(client) == response


@pytest.mark.parametrize("observed,flag", [(True, "true"), (False, "false")])
def test_extraction_filters_keep_false_and_opaque_cursors(
    observed: bool, flag: str
) -> None:
    response = {**_sample("extraction-list"), "next_cursor": "page-2"}
    path = (
        "extractions?limit=10&cursor=page%2B%2F%3D"
        f"&source_workflow=issue-review&source_run_id=run+1&has_observation={flag}"
    )
    with _exchange(path, response) as client:
        assert (
            client.list_extractions(
                cursor="page+/=",
                limit=10,
                source_workflow="issue-review",
                source_run_id="run 1",
                has_observation=observed,
            )
            == response
        )


@pytest.mark.parametrize(
    "fixture", ["learning-input-result", "learning-input-result-empty"]
)
def test_learning_input_unwraps_optional_batch(fixture: str) -> None:
    response = _sample(fixture)
    with _exchange("learning-input?limit=10", response) as client:
        assert client.get_learning_input(limit=10) == response["input"]


@pytest.mark.parametrize("created", [True, False])
def test_extraction_registration_returns_creation_flag(created: bool) -> None:
    trajectory = _artifact(
        "extraction-trajectory.jsonl.zst", media_type="application/zstd"
    )
    fields = {
        "extraction_id": "extraction-1",
        "source_workflow": "issue-review",
        "source_run_id": "run-1",
        "source_unit_id": "review",
        "execution_archive_digest": f"sha256:{'b' * 64}",
        "observations": [
            {"observation_id": "obs-1", "body_markdown": "Remember this."}
        ],
    }
    body = {**fields, "trajectory_reference": trajectory.as_dict()}
    _validator("ExtractionRegistration").validate(body)
    with _exchange(
        "extractions", {"ok": True, "created": created}, body=body
    ) as client:
        assert (
            client.register_extraction(**fields, trajectory_reference=trajectory)
            is created
        )


@pytest.mark.parametrize(
    "kind,created", [("learning", True), ("reorganization", False)]
)
def test_version_commit_keeps_independent_observation_ids_only_for_learning(
    kind, created: bool
) -> None:
    ids = ["obs.01_a-b:2", "Obs.01_a-b:2"] if kind == "learning" else []
    report = memory_maintenance_output_model(ids).model_validate(_report(ids))
    commit = MemoryTreeVersionCommitInput(
        operation_id="maintenance-1",
        expected_active_version=4,
        observation_ids=tuple(ids),
        memory_tree_reference=_artifact("tree"),
        trajectory_reference=_artifact("trajectory", media_type="application/zstd"),
        maintenance_report=report,
        source_kind=kind,
    )
    owner = {"kind": kind, "operation_id": "maintenance-1"}
    response = {"version": 5, "created": created, "source": owner}
    body = {
        "expected_active_version": 4,
        "memory_tree_reference": commit.memory_tree_reference.as_dict(),
        "source": {
            **owner,
            "trajectory_reference": commit.trajectory_reference.as_dict(),
            "maintenance_report": _report(ids),
            **({"observation_ids": ids} if ids else {}),
        },
    }
    _validator("MemoryTreeVersionCreation").validate(body)
    with _exchange(
        "memory-tree/versions", response, body=body, status=201 if created else 200
    ) as client:
        fields = {
            "operation_id": commit.operation_id,
            "expected_active_version": commit.expected_active_version,
            "memory_tree_reference": commit.memory_tree_reference,
            "trajectory_reference": commit.trajectory_reference,
            "maintenance_report": commit.maintenance_report,
        }
        if kind == "learning":
            result = client.create_learning_version(
                **fields, observation_ids=list(commit.observation_ids)
            )
        else:
            result = client.create_reorganization_version(**fields)
        assert result == response


@contextmanager
def _conflict(
    path: str, expected: type[MemoryCatalogConflictError], *, code: str | None = None
) -> Generator[MemoryCatalogClient]:
    payload = {"error": "Conflict"}
    if code is not None:
        payload["code"] = code
    error = HTTPError(
        f"http://catalog{API_ROOT}/{path}",
        409,
        "Conflict",
        Message(),
        BytesIO(json.dumps(payload).encode()),
    )
    with (
        patch(
            "sec_review_agents.memory.catalog_client._open_catalog_request",
            side_effect=error,
        ),
        pytest.raises(expected, match="HTTP 409") as caught,
    ):
        yield MemoryCatalogClient("http://catalog", "unused")
    assert type(caught.value) is expected


def test_extraction_conflict_preserves_non_retryable_catalog_semantics() -> None:
    with _conflict("extractions", MemoryCatalogConflictError) as client:
        client.register_extraction(
            extraction_id="extraction-1",
            source_workflow="issue-review",
            source_run_id="run-1",
            source_unit_id="review",
            execution_archive_digest=f"sha256:{'b' * 64}",
            trajectory_reference=_artifact(
                "extraction-trajectory.jsonl.zst",
                media_type="application/zstd",
            ),
            observations=[
                {
                    "observation_id": "observation-1",
                    "body_markdown": "Different content.",
                }
            ],
        )


@pytest.mark.parametrize("code", ["MAINTENANCE_PAUSED", "MEMORY_MAINTENANCE_PAUSED"])
def test_obsolete_automation_errors_are_rejected(code: str) -> None:
    assert not _validator("ErrorResponse").is_valid({"error": "Paused.", "code": code})


def test_automation_pause_preserves_its_own_conflict_semantics() -> None:
    with _conflict(
        "memory-tree/versions", MemoryAutomationPausedError, code="AUTOMATION_PAUSED"
    ) as client:
        client.create_learning_version(
            operation_id="maintenance-1",
            expected_active_version=1,
            observation_ids=["obs-1"],
            memory_tree_reference=_artifact("tree"),
            trajectory_reference=_artifact("trajectory", media_type="application/zstd"),
            maintenance_report=MemoryMaintenanceOutput.model_validate(
                _report(["obs-1"])
            ),
        )


def test_catalog_client_does_not_forward_credentials_across_redirects() -> None:
    received_authorization: list[str | None] = []

    class RedirectTargetHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            received_authorization.append(self.headers.get("Authorization"))
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b"{}")

        def log_message(self, format: str, *args: object) -> None:
            del format, args

    target = ThreadingHTTPServer(("127.0.0.1", 0), RedirectTargetHandler)

    class RedirectingCatalogHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            self.send_response(302)
            self.send_header(
                "Location",
                f"http://127.0.0.1:{target.server_port}/captured",
            )
            self.end_headers()

        def log_message(self, format: str, *args: object) -> None:
            del format, args

    catalog = ThreadingHTTPServer(("127.0.0.1", 0), RedirectingCatalogHandler)
    target_thread = Thread(target=target.serve_forever, daemon=True)
    catalog_thread = Thread(target=catalog.serve_forever, daemon=True)
    target_thread.start()
    catalog_thread.start()
    try:
        client = MemoryCatalogClient(
            base_url=f"http://127.0.0.1:{catalog.server_port}",
            token="secret",
        )

        with pytest.raises(RuntimeError, match="HTTP 302"):
            client.get_memory_tree()

        assert received_authorization == []
    finally:
        catalog.shutdown()
        target.shutdown()
        catalog.server_close()
        target.server_close()


def test_manual_version_and_restore_contracts_are_separate() -> None:
    source: dict[str, Any] = {
        "kind": "manual",
        "operation_id": "operation-1",
    }
    base = {
        "expected_active_version": 1,
        "memory_tree_reference": _artifact("memory").as_dict(),
        "source": source,
    }
    validator = _validator("MemoryTreeVersionCreation")

    validator.validate(base)
    with pytest.raises(ValidationError):
        validator.validate(
            {
                **base,
                "source": {**source, "restored_version": 1},
            }
        )

    restore = {
        "operation_id": "restore-1",
        "expected_active_version": 2,
        "restored_version": 1,
    }
    restore_validator = _validator("MemoryTreeRestoreOperation")
    restore_validator.validate(restore)
    with pytest.raises(ValidationError):
        restore_validator.validate(
            {key: value for key, value in restore.items() if key != "restored_version"}
        )


@pytest.mark.parametrize(
    ("kind", "old_kind"),
    [
        ("learning", "maintenance"),
        ("reorganization", "consolidation"),
        ("manual", "operator"),
    ],
)
def test_version_kind_contract_uses_explicit_version_types(
    kind: str, old_kind: str
) -> None:
    source: dict[str, Any] = {"kind": kind, "operation_id": "operation-1"}
    if kind != "manual":
        source["trajectory_reference"] = _artifact(
            "trajectory.jsonl.zst", media_type="application/zstd"
        ).as_dict()
        source["maintenance_report"] = _report(
            ["extraction-1"] if kind == "learning" else []
        )
        if kind == "learning":
            source["observation_ids"] = ["extraction-1"]
    value = {
        "expected_active_version": 1,
        "memory_tree_reference": _artifact("memory").as_dict(),
        "source": source,
    }
    validator = _validator("MemoryTreeVersionCreation")
    validator.validate(value)
    if kind != "manual":
        with pytest.raises(ValidationError):
            validator.validate(
                {
                    **value,
                    "source": {
                        **{
                            key: item
                            for key, item in source.items()
                            if key != "operation_id"
                        },
                        "maintenance_id": source["operation_id"],
                    },
                }
            )
    source["kind"] = old_kind
    with pytest.raises(ValidationError):
        validator.validate(value)


@pytest.mark.parametrize("state,action", [("paused", "pause"), ("enabled", "resume")])
def test_automation_control_request_matches_contract(state: str, action: str) -> None:
    automation = {**_sample("memory-tree-automation"), "state": state, "version": 4}
    response = {"created": True, "automation": automation}
    body = {"operation_id": "automation-1", "expected_version": 3}
    _validator("MemoryTreeAutomationOperation").validate(body)
    with _exchange(
        f"memory-tree/automation/{action}", response, body=body, status=201
    ) as client:
        assert (
            client.change_memory_tree_automation(target_state=state, **body) == response
        )


def test_invalid_automation_state_does_not_send_a_pause() -> None:
    with patch("sec_review_agents.memory.catalog_client._open_catalog_request") as send:
        with pytest.raises(ValueError):
            MemoryCatalogClient(
                "http://catalog", "unused"
            ).change_memory_tree_automation(
                target_state="pause", operation_id="automation-1", expected_version=0
            )
        send.assert_not_called()


def test_publications_use_encoded_owner_and_default_to_learning() -> None:
    extractions = [_sample("extraction-publication")]
    with _exchange(
        "extractions/publications/id%2Fa", {"publications": extractions}
    ) as client:
        assert client.list_extraction_publications("id/a") == extractions
    versions = [_sample("version-publication")]
    with _exchange(
        "memory-tree/versions/publications/learning/id%2Fa", {"publications": versions}
    ) as client:
        assert client.list_version_publications("id/a") == versions


@pytest.mark.parametrize("kind", ["learning", "reorganization"])
def test_version_publication_list_and_abandon_use_the_same_owner(kind):
    path = "memory-tree/versions/publications"
    with _exchange(f"{path}/{kind}/m-1", {"publications": []}) as client:
        assert client.list_version_publications("m-1", kind=kind) == []
    body = {"kind": kind, "operation_id": "m-1"}
    _validator("AutomaticVersionPublicationOwner").validate(body)
    with _exchange(f"{path}/abandon", {"publications": []}, body=body) as client:
        client.abandon_version_publications("m-1", kind=kind)


@pytest.mark.parametrize(
    "publish,path,fixture",
    [
        (
            MemoryCatalogClient.reserve_extraction_publication,
            "extractions/publications/reserve",
            "extraction-publication",
        ),
        (
            MemoryCatalogClient.confirm_extraction_publication,
            "extractions/publications/confirm",
            "extraction-publication",
        ),
        (
            MemoryCatalogClient.reserve_version_publication,
            "memory-tree/versions/publications/reserve",
            "version-publication",
        ),
        (
            MemoryCatalogClient.confirm_version_publication,
            "memory-tree/versions/publications/confirm",
            "version-publication-present",
        ),
    ],
)
def test_publication_submits_complete_intent(publish, path: str, fixture: str) -> None:
    response = _sample(fixture)
    with _exchange(path, response, body=response["intent"]) as client:
        publish(client, response["intent"])


@pytest.mark.parametrize("action", ["reserve", "confirm"])
def test_abandoned_publication_responses_stop_preparation(action: str) -> None:
    response = _sample("version-publication-abandoned")
    intent = response["intent"]
    with (
        _exchange(
            f"memory-tree/versions/publications/{action}", response, body=intent
        ) as client,
        pytest.raises(MemoryPublicationAbandonedError),
    ):
        if action == "reserve":
            client.reserve_version_publication(intent)
        else:
            client.confirm_version_publication(intent)


def test_abandoned_publication_http_conflict_preserves_its_semantics() -> None:
    with _conflict(
        "memory-tree/versions",
        MemoryPublicationAbandonedError,
        code="PUBLICATION_ABANDONED",
    ) as client:
        client.create_reorganization_version(
            operation_id="operation-1",
            expected_active_version=0,
            memory_tree_reference=_artifact("tree"),
            trajectory_reference=_artifact("trajectory", media_type="application/zstd"),
            maintenance_report=MemoryMaintenanceOutput.model_validate(_report([])),
        )


@pytest.mark.parametrize(
    ("field", "at_limit", "over_limit"),
    [
        ("summary", "x" * 4000, "x" * 4001),
        ("reason", "x" * 2000, "x" * 2001),
        ("topics", ["t"] * 64, ["t"] * 65),
        ("topics", ["x" * 512], ["x" * 513]),
    ],
)
def test_maintainer_output_limits_match_catalog_report_contract(
    field: str, at_limit: object, over_limit: object
) -> None:
    """Over-limit output must fail in the agent, where ToolStrategy can retry.

    If the model accepted it, the later reserve request would be rejected with
    no recoverable publication intent, forcing the maintainer to rerun.
    """

    def report(value: object) -> dict[str, Any]:
        value_report: dict[str, Any] = _report(["obs-1"])
        if field == "summary":
            value_report["summary"] = value
        else:
            value_report["observation_decisions"][0][field] = value
        return value_report

    contract = _validator("MaintenanceReport")
    accepted = MemoryMaintenanceOutput.model_validate(report(at_limit))
    contract.validate(accepted.model_dump(mode="json"))
    assert not contract.is_valid(report(over_limit))
    with pytest.raises(ModelValidationError):
        MemoryMaintenanceOutput.model_validate(report(over_limit))

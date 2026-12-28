import json
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from io import BytesIO
from threading import Thread
from typing import Any
from unittest.mock import patch
from urllib.error import HTTPError

import pytest
import yaml
from jsonschema import Draft202012Validator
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
from sec_review_agents.memory.version_commit_input import MemoryTreeVersionCommitInput
from tests.project_paths import CONTRACTS_ROOT

CONTRACT_PATH = CONTRACTS_ROOT / "memory-catalog-api" / "v1" / "openapi.yaml"
API_ROOT = f"/{MEMORY_CATALOG_API_VERSION}"


def _validator(schema_name: str) -> Draft202012Validator:
    document = yaml.safe_load(CONTRACT_PATH.read_text(encoding="utf-8"))
    schemas = json.loads(
        json.dumps(document["components"]["schemas"]).replace(
            "#/components/schemas/", "#/$defs/"
        )
    )
    return Draft202012Validator({"$defs": schemas, "$ref": f"#/$defs/{schema_name}"})


class _RecordingClient(MemoryCatalogClient):
    responses: list[dict[str, Any]]
    requests: list[tuple[str, str, dict[str, Any] | None]]

    def __init__(self, responses: list[dict[str, Any]]) -> None:
        super().__init__(base_url="http://catalog", token="secret")
        object.__setattr__(self, "responses", responses)
        object.__setattr__(self, "requests", [])

    def _request(
        self,
        method: str,
        path: str,
        body: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        self.requests.append((method, path, body))
        return self.responses.pop(0)


def _report(observation_ids: list[str]) -> dict[str, object]:
    return {
        "summary": "Maintained memory.",
        "observation_decisions": [
            {
                "observation_id": extraction_id,
                "action": "added",
                "topics": ["/memory/topics/example.md"],
                "reason": "Adds durable guidance.",
            }
            for extraction_id in observation_ids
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


def test_learning_preserves_independent_observation_ids() -> None:
    ids = ["obs.01_a-b:2", "Obs.01_a-b:2"]
    report = memory_maintenance_output_model(ids).model_validate(_report(ids))
    commit = MemoryTreeVersionCommitInput(
        operation_id="maintenance-1",
        expected_active_version=0,
        observation_ids=tuple(ids),
        memory_tree_reference=_artifact("tree"),
        trajectory_reference=_artifact("trajectory", media_type="application/zstd"),
        maintenance_report=report,
    )
    client = _RecordingClient([{}])
    client.create_learning_version(
        operation_id=commit.operation_id,
        expected_active_version=commit.expected_active_version,
        observation_ids=list(commit.observation_ids),
        memory_tree_reference=commit.memory_tree_reference,
        trajectory_reference=commit.trajectory_reference,
        maintenance_report=commit.maintenance_report,
    )
    _, _, body = client.requests[0]
    assert body is not None
    source = body["source"]
    _validator("LearningVersionSource").validate(source)
    assert source["observation_ids"] == ids
    assert source["maintenance_report"] == _report(ids)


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


def test_client_wire_values_match_memory_catalog_contract() -> None:
    memory_tree = {
        "version": 1,
        "memory_tree_reference": _artifact("memory").as_dict(),
    }
    version = {
        "version": 1,
        "predecessor_version": None,
        "memory_tree_reference": _artifact("memory").as_dict(),
        "source": {
            "kind": "learning",
            "operation_id": "maintenance-1",
            "observation_ids": ["extraction-1"],
            "trajectory_reference": _artifact(
                "maintenance-trajectory.jsonl.zst",
                media_type="application/zstd",
            ).as_dict(),
            "maintenance_report": _report(["extraction-1"]),
        },
        "created_at": "2026-10-23T00:00:00Z",
    }
    learning_input = {
        "expected_active_version": 1,
        "active_memory_tree_reference": _artifact("memory").as_dict(),
        "observations": [
            {"observation_id": "observation-1", "body_markdown": "Remember this."}
        ],
    }
    extraction = {
        "extraction_id": "extraction-1",
        "source_workflow": "issue-review",
        "source_run_id": "run-1",
        "source_unit_id": "review",
        "execution_archive_digest": f"sha256:{'b' * 64}",
        "trajectory_reference": _artifact(
            "extraction-trajectory.jsonl.zst",
            media_type="application/zstd",
        ).as_dict(),
        "observations": [
            {"observation_id": "observation-1", "body_markdown": "Remember this."}
        ],
        "created_at": "2026-10-23T00:00:00Z",
    }
    extraction_list = {"extractions": [extraction], "next_cursor": "next-page"}
    observation_list = {
        "observations": [
            {
                "extraction_id": "extraction-1",
                "observation_id": "observation-1",
                "source_run_id": "run-1",
                "source_unit_id": "review",
                "body_markdown": "Remember this.",
                "consumed_version": 1,
                "created_at": "2026-10-23T00:00:00Z",
            }
        ],
        "next_cursor": None,
    }
    memory_tree_automation = {
        "state": "enabled",
        "version": 0,
        "changed_by": {"kind": "service", "id": "memory-catalog"},
        "changed_at": "2026-10-23T00:00:00Z",
    }
    client = _RecordingClient(
        [
            {"ok": True, "created": True},
            extraction,
            extraction_list,
            observation_list,
            {"pending_count": 1, "oldest_pending_created_at": None},
            memory_tree_automation,
            {"input": learning_input},
            {
                "created": True,
                "version": 2,
                "source": {"kind": "learning", "operation_id": "maintenance-2"},
            },
            memory_tree,
            version,
            {"versions": [version], "next_before_version": None},
        ]
    )

    assert client.register_extraction(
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
            {"observation_id": "observation-1", "body_markdown": "Remember this."}
        ],
    )
    assert client.get_extraction("extraction-1") == extraction
    assert (
        client.list_extractions(
            cursor="page+/=",
            limit=10,
            source_workflow="issue-review",
            source_run_id="run 1",
            has_observation=True,
        )
        == extraction_list
    )
    assert (
        client.list_observations(
            cursor="observations+/=",
            limit=20,
            status="consumed",
            consumed_version=1,
        )
        == observation_list
    )
    assert client.get_observation_backlog()["pending_count"] == 1
    assert client.get_memory_tree_automation() == memory_tree_automation
    assert client.get_learning_input(limit=10) == learning_input
    assert client.create_learning_version(
        operation_id="maintenance-2",
        expected_active_version=1,
        observation_ids=["extraction-1"],
        memory_tree_reference=_artifact("memory-2"),
        trajectory_reference=_artifact(
            "maintenance-trajectory.jsonl.zst",
            media_type="application/zstd",
        ),
        maintenance_report=MemoryMaintenanceOutput.model_validate(
            _report(["extraction-1"])
        ),
    ) == {
        "created": True,
        "version": 2,
        "source": {"kind": "learning", "operation_id": "maintenance-2"},
    }
    assert client.get_memory_tree() == memory_tree
    assert client.get_memory_tree_version(1) == version
    assert client.list_memory_tree_versions(before_version=2, limit=10) == {
        "versions": [version],
        "next_before_version": None,
    }
    assert [(method, path) for method, path, _body in client.requests] == [
        ("POST", f"{API_ROOT}/extractions"),
        ("GET", f"{API_ROOT}/extractions/extraction-1"),
        (
            "GET",
            (
                f"{API_ROOT}/extractions?limit=10&cursor=page%2B%2F%3D"
                "&source_workflow=issue-review&source_run_id=run+1"
                "&has_observation=true"
            ),
        ),
        (
            "GET",
            (
                f"{API_ROOT}/observations?limit=20&cursor=observations%2B%2F%3D"
                "&status=consumed&consumed_version=1"
            ),
        ),
        ("GET", f"{API_ROOT}/observation-backlog"),
        ("GET", f"{API_ROOT}/memory-tree/automation"),
        ("GET", f"{API_ROOT}/learning-input?limit=10"),
        ("POST", f"{API_ROOT}/memory-tree/versions"),
        ("GET", f"{API_ROOT}/memory-tree"),
        ("GET", f"{API_ROOT}/memory-tree/versions/1"),
        (
            "GET",
            f"{API_ROOT}/memory-tree/versions?limit=10&before_version=2",
        ),
    ]

    request_schemas = {
        f"{API_ROOT}/extractions": "ExtractionRegistration",
        f"{API_ROOT}/memory-tree/versions": "MemoryTreeVersionCreation",
    }
    for _method, path, body in client.requests:
        schema_name = request_schemas.get(path)
        if schema_name is not None:
            _validator(schema_name).validate(body)

    for schema_name, value in (
        ("ExtractionRegistrationResult", {"ok": True, "created": True}),
        ("ExtractionRecord", extraction),
        ("ExtractionList", extraction_list),
        ("ObservationList", observation_list),
        (
            "ObservationBacklog",
            {"pending_count": 1, "oldest_pending_created_at": None},
        ),
        ("MemoryTreeAutomation", memory_tree_automation),
        ("LearningInputResult", {"input": learning_input}),
        (
            "MemoryTreeVersionCreationResult",
            {
                "created": True,
                "version": 2,
                "source": {"kind": "learning", "operation_id": "maintenance-2"},
            },
        ),
        ("MemoryTree", memory_tree),
        ("MemoryTreeVersion", version),
        (
            "MemoryTreeVersionList",
            {"versions": [version], "next_before_version": None},
        ),
    ):
        _validator(schema_name).validate(value)


def test_extraction_conflict_preserves_non_retryable_catalog_semantics() -> None:
    client = MemoryCatalogClient(base_url="http://catalog", token="secret")
    conflict = HTTPError(
        f"http://catalog{API_ROOT}/extractions",
        409,
        "Conflict",
        Message(),
        BytesIO(b'{"error":"different content"}'),
    )

    with (
        patch(
            "sec_review_agents.memory.catalog_client._open_catalog_request",
            side_effect=conflict,
        ),
        pytest.raises(MemoryCatalogConflictError, match="HTTP 409"),
    ):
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


def test_automation_pause_preserves_its_own_conflict_semantics() -> None:
    for obsolete_code in ["MAINTENANCE_PAUSED", "MEMORY_MAINTENANCE_PAUSED"]:
        with pytest.raises(ValidationError):
            _validator("ErrorResponse").validate(
                {"error": "Paused.", "code": obsolete_code}
            )
    _validator("ErrorResponse").validate(
        {
            "error": "Automatic memory-tree version commits are paused.",
            "code": "AUTOMATION_PAUSED",
        }
    )
    client = MemoryCatalogClient(base_url="http://catalog", token="secret")
    paused = HTTPError(
        f"http://catalog{API_ROOT}/memory-tree/versions",
        409,
        "Conflict",
        Message(),
        BytesIO(
            b'{"error":"Automatic memory-tree version commits are paused.",'
            b'"code":"AUTOMATION_PAUSED"}'
        ),
    )

    with (
        patch(
            "sec_review_agents.memory.catalog_client._open_catalog_request",
            side_effect=paused,
        ),
        pytest.raises(MemoryAutomationPausedError, match="HTTP 409"),
    ):
        client.create_learning_version(
            operation_id="maintenance-1",
            expected_active_version=1,
            observation_ids=["extraction-1"],
            memory_tree_reference=_artifact("memory"),
            trajectory_reference=_artifact(
                "maintenance-trajectory.jsonl.zst",
                media_type="application/zstd",
            ),
            maintenance_report=MemoryMaintenanceOutput.model_validate(
                _report(["extraction-1"])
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


@pytest.mark.parametrize(
    ("state", "action"), [("paused", "pause"), ("enabled", "resume")]
)
def test_automation_control_request_matches_contract(state: str, action: str) -> None:
    automation = {
        "state": state,
        "version": 1,
        "changed_by": {"kind": "service", "id": "memory-catalog"},
        "changed_at": "2026-11-10T00:00:00Z",
    }
    expected = {"created": True, "automation": automation}
    client = _RecordingClient([expected])
    result = client.change_memory_tree_automation(
        target_state=state, operation_id="automation-1", expected_version=0
    )
    assert result == expected
    method, path, body = client.requests[0]
    assert (method, path) == ("POST", f"{API_ROOT}/memory-tree/automation/{action}")
    _validator("MemoryTreeAutomationOperation").validate(body)
    _validator("MemoryTreeAutomationOperationResult").validate(result)


@pytest.mark.parametrize("kind", ["learning", "reorganization"])
def test_publication_abandonment_matches_worker_contract(kind):
    client = _RecordingClient([{"publications": []}])
    client.abandon_version_publications("operation-1", kind=kind)
    method, path, body = client.requests[0]
    assert method == "POST"
    assert path == f"{API_ROOT}/memory-tree/versions/publications/abandon"
    _validator("AutomaticVersionPublicationOwner").validate(body)
    assert body == {"kind": kind, "operation_id": "operation-1"}


@pytest.mark.parametrize("action", ["reserve", "confirm"])
def test_abandoned_publication_responses_stop_preparation(action):
    intent = {
        "expected_active_version": 0,
        "memory_tree_reference": _artifact("tree").as_dict(),
        "source": {
            "kind": "reorganization",
            "operation_id": "operation-1",
            "trajectory_reference": _artifact(
                "trajectory", media_type="application/zstd"
            ).as_dict(),
            "maintenance_report": _report([]),
        },
    }
    response = {"intent": intent, "status": "abandoned"}
    _validator("VersionPublication").validate(response)
    client = _RecordingClient([response])
    with pytest.raises(MemoryPublicationAbandonedError):
        if action == "reserve":
            client.reserve_version_publication(intent)
        else:
            client.confirm_version_publication(intent)


def test_abandoned_publication_http_conflict_preserves_its_semantics():
    client = MemoryCatalogClient(base_url="http://catalog", token="secret")
    error = HTTPError(
        "http://catalog",
        409,
        "Conflict",
        Message(),
        BytesIO(b'{"error":"Abandoned.","code":"PUBLICATION_ABANDONED"}'),
    )
    _validator("ErrorResponse").validate(
        {"error": "Abandoned.", "code": "PUBLICATION_ABANDONED"}
    )
    with (
        patch(
            "sec_review_agents.memory.catalog_client._open_catalog_request",
            side_effect=error,
        ),
        pytest.raises(MemoryPublicationAbandonedError),
    ):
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
        decision: dict[str, Any] = {
            "observation_id": "extraction-1",
            "action": "added",
            "topics": ["/memory/topics/example.md"],
            "reason": "Adds durable guidance.",
        }
        value_report: dict[str, Any] = {
            "summary": "Maintained memory.",
            "observation_decisions": [decision],
        }
        if field == "summary":
            value_report["summary"] = value
        else:
            decision[field] = value
        return value_report

    contract = _validator("MaintenanceReport")
    accepted = MemoryMaintenanceOutput.model_validate(report(at_limit))
    contract.validate(accepted.model_dump(mode="json"))
    assert not contract.is_valid(report(over_limit))
    with pytest.raises(ModelValidationError):
        MemoryMaintenanceOutput.model_validate(report(over_limit))

import json
from collections.abc import Iterable
from pathlib import Path
from typing import Any

from jsonschema import Draft202012Validator
from referencing import Registry, Resource

from sec_review_agents.contract_versions import (
    AGENT_TRAJECTORY_VERSION,
    EXECUTION_API_VERSION,
    EXECUTION_WORKFLOW_VERSION,
    MEMORY_CATALOG_API_VERSION,
    TOKEN_USAGE_VERSION,
)
from tests.project_paths import CONTRACTS_ROOT

# --- execution-api family ------------------------------------------

EXECUTION_API_ROOT = CONTRACTS_ROOT / "execution-api"
_FIXTURES_ROOT = EXECUTION_API_ROOT / EXECUTION_API_VERSION / "fixtures"
_SCHEMAS_ROOT = EXECUTION_API_ROOT / EXECUTION_API_VERSION / "schemas"


def contract_fixture(name: str) -> dict[str, Any]:
    return json.loads((_FIXTURES_ROOT / name).read_text(encoding="utf-8"))


def contract_fixture_manifest() -> dict[str, Any]:
    return json.loads((_FIXTURES_ROOT / "manifest.json").read_text(encoding="utf-8"))


def contract_fixture_files() -> list[Path]:
    return sorted(_FIXTURES_ROOT.glob("*.json"))


# --- setup-declaration family ---------------------------------------------
#
# A sibling family, not part of execution-api: its rules are decision
# logic enforced in code, so it carries a shared corpus rather than JSON Schema
# fixtures. Derived from CONTRACTS_ROOT directly -- never from another family's
# location.
_SETUP_DECLARATION_CORPUS_ROOT = CONTRACTS_ROOT / "setup-declaration" / "v1" / "corpus"


def contract_setup_declaration_files() -> list[Path]:
    return sorted(_SETUP_DECLARATION_CORPUS_ROOT.glob("*.yml"))


def contract_setup_declaration_manifest() -> dict[str, Any]:
    return json.loads(
        (_SETUP_DECLARATION_CORPUS_ROOT / "manifest.json").read_text(encoding="utf-8")
    )


def contract_schema(name: str) -> dict[str, Any]:
    return json.loads((_SCHEMAS_ROOT / name).read_text(encoding="utf-8"))


def contract_schema_files() -> list[Path]:
    return sorted(_SCHEMAS_ROOT.glob("*.schema.json"))


def contract_schema_registry() -> Registry:
    resources: list[tuple[str, Resource]] = []
    for schema_file in contract_schema_files():
        schema = contract_schema(schema_file.name)
        resource = Resource.from_contents(schema)
        resources.append((schema["$id"], resource))
        resources.append((schema_file.name, resource))
    return Registry().with_resources(resources)


# --- execution-workflow family ------------------------------------

_EXECUTION_WORKFLOW_FIXTURES_ROOT = (
    CONTRACTS_ROOT / "execution-workflow" / EXECUTION_WORKFLOW_VERSION / "fixtures"
)


def execution_workflow_fixture(name: str) -> dict[str, Any]:
    return json.loads(
        (_EXECUTION_WORKFLOW_FIXTURES_ROOT / name).read_text(encoding="utf-8")
    )


def execution_workflow_fixture_manifest() -> dict[str, Any]:
    return execution_workflow_fixture("manifest.json")


def execution_workflow_fixture_files() -> list[Path]:
    return sorted(_EXECUTION_WORKFLOW_FIXTURES_ROOT.glob("*.json"))


def contract_validator(schema_name: str) -> Draft202012Validator:
    return Draft202012Validator(
        contract_schema(schema_name),
        registry=contract_schema_registry(),
    )


def format_schema_errors(errors: Iterable) -> str:
    return "\n".join(
        f"{'/'.join(str(part) for part in error.path) or '<root>'}: {error.message}"
        for error in errors
    )


_TOKEN_USAGE_ROOT = CONTRACTS_ROOT / "token-usage" / TOKEN_USAGE_VERSION


def token_usage_fixture(name: str) -> Any:
    return json.loads(
        (_TOKEN_USAGE_ROOT / "fixtures" / name).read_text(encoding="utf-8")
    )


def token_usage_schema() -> dict[str, Any]:
    name = token_usage_fixture("manifest.json")["schema"]
    return json.loads(
        (_TOKEN_USAGE_ROOT / "schemas" / name).read_text(encoding="utf-8")
    )


AGENT_TRAJECTORY_ROOT = CONTRACTS_ROOT / "agent-trajectory" / AGENT_TRAJECTORY_VERSION


def trajectory_record_validator() -> Draft202012Validator:
    schema = json.loads(
        (AGENT_TRAJECTORY_ROOT / "schemas/record.schema.json").read_text(
            encoding="utf-8"
        )
    )
    Draft202012Validator.check_schema(schema)
    usage = token_usage_schema()
    registry = Registry().with_resource(usage["$id"], Resource.from_contents(usage))
    return Draft202012Validator(schema, registry=registry)


def trajectory_corpus_file(name: str) -> Path:
    return AGENT_TRAJECTORY_ROOT / "corpus" / name


def trajectory_corpus_manifest() -> dict[str, Any]:
    return json.loads(
        trajectory_corpus_file("manifest.json").read_text(encoding="utf-8")
    )


_MEMORY_CATALOG_FIXTURES_ROOT = (
    CONTRACTS_ROOT / "memory-catalog-api" / MEMORY_CATALOG_API_VERSION / "fixtures"
)


def memory_catalog_fixture(name: str) -> Any:
    return json.loads(
        (_MEMORY_CATALOG_FIXTURES_ROOT / name).read_text(encoding="utf-8")
    )


def memory_catalog_fixture_manifest() -> dict[str, dict[str, str]]:
    return memory_catalog_fixture("manifest.json")


def memory_catalog_fixture_names() -> list[str]:
    return sorted(
        path.name
        for path in _MEMORY_CATALOG_FIXTURES_ROOT.glob("*.json")
        if path.name != "manifest.json"
    )

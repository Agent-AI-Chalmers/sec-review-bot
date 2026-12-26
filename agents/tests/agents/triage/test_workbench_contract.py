from typing import Any

import pytest
from langchain_core.tools import ToolException
from pydantic import ValidationError

from sec_review_agents.agents.discovery.model import (
    DiscoveryCandidate,
    DiscoveryLocation,
)
from sec_review_agents.agents.triage.workbench_state import (
    TriageWorkbenchState,
    build_case_from_candidates,
)
from sec_review_agents.agents.triage.workbench_tools import (
    CreateGroupArgs,
    build_triage_workbench_tools,
)
from sec_review_agents.scan_stages.discovery.result import DiscoveryCandidateResult
from sec_review_agents.scan_stages.triage.result import TriageCase


def test_triage_group_tool_requires_controlled_category_and_impact() -> None:
    args = CreateGroupArgs(
        kind="keep",
        summary="A controlled case",
        category="injection",
        impact=["integrity"],
        evidence=["unsafe query sink"],
        item_ids=["cand-a"],
    )
    assert args.category == "injection"
    assert args.impact == ["integrity"]

    with pytest.raises(ValidationError):
        CreateGroupArgs.model_validate(
            {
                "kind": "keep",
                "summary": "A bad category",
                "category": "SQL injection",
                "impact": ["integrity"],
                "evidence": ["unsafe query sink"],
                "item_ids": ["cand-a"],
            }
        )

    with pytest.raises(ValidationError):
        CreateGroupArgs(
            kind="keep",
            summary="A missing impact",
            category="injection",
            evidence=["unsafe query sink"],
            item_ids=["cand-a"],
        )


def test_triage_unknown_impact_must_be_alone() -> None:
    valid = CreateGroupArgs(
        kind="keep",
        summary="Unknown impact",
        category="injection",
        impact=["unknown"],
        evidence=["unsafe query sink"],
        item_ids=["cand-a"],
    )
    assert valid.impact == ["unknown"]

    with pytest.raises(ValidationError):
        CreateGroupArgs(
            kind="keep",
            summary="Mixed impact",
            category="injection",
            impact=["integrity", "unknown"],
            evidence=["unsafe query sink"],
            item_ids=["cand-a"],
        )

    state = TriageWorkbenchState.from_candidates(
        [
            DiscoveryCandidateResult(
                candidate_id="cand-a",
                candidate=DiscoveryCandidate(
                    category="injection",
                    description="Candidate signal",
                    locations=[],
                    evidence=["unsafe query sink"],
                ),
                grounding_status="grounded",
            )
        ]
    )
    with pytest.raises(ValidationError):
        state.create_group(
            kind="keep",
            item_ids=["cand-a"],
            category="injection",
            impact=["integrity", "unknown"],
            summary="Mixed impact",
            evidence=["unsafe query sink"],
        )

    with pytest.raises(ValidationError):
        TriageCase(
            case_id="case-1",
            category="injection",
            impact=["integrity", "unknown"],
            summary="Mixed impact",
            evidence=["unsafe query sink"],
            member_candidate_ids=["cand-a"],
            anchor_locations=[],
        )


def test_case_id_includes_candidate_id() -> None:
    base_candidate = DiscoveryCandidate(
        category="xss",
        description="Candidate signal",
        locations=[DiscoveryLocation(file="app/views.py", line=10, label="sink")],
        evidence=["render_template_string(user_input)"],
    )
    first = build_case_from_candidates(
        category="cross_site_scripting",
        impact=["integrity"],
        summary="First",
        evidence=["render_template_string(user_input)"],
        member_candidates=[
            DiscoveryCandidateResult(
                candidate_id="cand-a",
                candidate=base_candidate,
                grounding_status="grounded",
            )
        ],
    )
    second = build_case_from_candidates(
        category="cross_site_scripting",
        impact=["integrity"],
        summary="Second",
        evidence=["render_template_string(user_input)"],
        member_candidates=[
            DiscoveryCandidateResult(
                candidate_id="cand-b",
                candidate=base_candidate,
                grounding_status="grounded",
            )
        ],
    )

    assert first.case_id != second.case_id


def test_case_build_preserves_all_member_candidate_locations() -> None:
    candidates = [
        DiscoveryCandidateResult(
            candidate_id=f"cand-{index}",
            candidate=DiscoveryCandidate(
                category="xss",
                description="Candidate signal",
                locations=[
                    DiscoveryLocation(
                        file=f"app/file_{index}.py", line=index, label=f"sink {index}"
                    )
                ],
                evidence=[f"evidence {index}"],
            ),
            grounding_status="grounded",
        )
        for index in range(1, 6)
    ]

    case = build_case_from_candidates(
        category="cross_site_scripting",
        impact=["integrity"],
        summary="Merged case",
        evidence=["same root issue"],
        member_candidates=candidates,
    )

    assert [item.label for item in case.anchor_locations] == [
        "sink 1",
        "sink 2",
        "sink 3",
        "sink 4",
        "sink 5",
    ]


def test_triage_workbench_state_exports_cases_and_suppressions() -> None:
    state = TriageWorkbenchState.from_candidates(
        [
            DiscoveryCandidateResult(
                candidate_id="cand-a",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Raw HTML sink",
                    locations=[
                        DiscoveryLocation(file="app/page.tsx", line=10, label="sink")
                    ],
                    evidence=["dangerouslySetInnerHTML receives query"],
                ),
                grounding_status="grounded",
            ),
            DiscoveryCandidateResult(
                candidate_id="cand-b",
                candidate=DiscoveryCandidate(
                    category="metadata",
                    description="Public app title",
                    locations=[],
                    evidence=["title is public"],
                ),
                grounding_status="grounded",
            ),
        ]
    )

    state.create_groups(
        groups=[
            {
                "kind": "keep",
                "item_ids": ["cand-a"],
                "category": "cross_site_scripting",
                "impact": ["integrity"],
                "summary": "Raw HTML sink uses query input.",
                "evidence": ["dangerouslySetInnerHTML receives query"],
            },
            {
                "kind": "suppress",
                "item_ids": ["cand-b"],
                "reason": "non-security-behavior: public metadata",
            },
        ]
    )

    finish = state.finish()
    assert finish["ok"]
    assert len(finish["cases"]) == 1
    assert finish["cases"][0]["member_candidate_ids"] == ["cand-a"]
    assert finish["cases"][0]["impact"] == ["integrity"]
    assert finish["suppressed_candidates"][0]["candidate_id"] == "cand-b"


def test_triage_workbench_state_auto_moves_duplicate_assignment() -> None:
    state = TriageWorkbenchState.from_candidates(
        [
            DiscoveryCandidateResult(
                candidate_id="cand-a",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Candidate signal",
                    locations=[],
                    evidence=["a"],
                ),
                grounding_status="grounded",
            ),
            DiscoveryCandidateResult(
                candidate_id="cand-b",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Candidate signal",
                    locations=[],
                    evidence=["b"],
                ),
                grounding_status="grounded",
            ),
        ]
    )

    state.create_group(
        kind="keep",
        item_ids=["cand-a", "cand-b"],
        category="cross_site_scripting",
        impact=["integrity"],
        summary="First group",
        evidence=["a"],
    )
    state.create_group(
        kind="suppress",
        item_ids=["cand-a"],
        reason="duplicate-covered-by-cand-b",
    )

    groups = {group["kind"]: group for group in state.read_groups()["groups"]}
    assert groups["keep"]["item_ids"] == ["cand-b"]
    assert groups["suppress"]["item_ids"] == ["cand-a"]


def test_keep_group_update_cannot_clear_controlled_impact() -> None:
    state = TriageWorkbenchState.from_candidates(
        [
            DiscoveryCandidateResult(
                candidate_id="cand-a",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Candidate signal",
                    locations=[],
                    evidence=["a"],
                ),
                grounding_status="grounded",
            )
        ]
    )
    state.create_group(
        kind="keep",
        item_ids=["cand-a"],
        category="improper_authorization",
        impact=["integrity"],
        summary="Raw HTML sink",
        evidence=["a"],
    )
    group_id = state.read_groups()["groups"][0]["group_id"]
    state.update_group(group_id=group_id, impact=[])

    constraints = state.constraints()
    assert any(
        error["code"] == "keep_missing_impact" for error in constraints["errors"]
    )
    assert state.finish()["ok"] is False


def test_keep_group_conversion_requires_controlled_impact() -> None:
    state = TriageWorkbenchState.from_candidates(
        [
            DiscoveryCandidateResult(
                candidate_id="cand-a",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Candidate signal",
                    locations=[],
                    evidence=["a"],
                ),
                grounding_status="grounded",
            )
        ]
    )
    state.create_group(
        kind="suppress",
        item_ids=["cand-a"],
        reason="Initial suppression.",
    )
    group_id = state.read_groups()["groups"][0]["group_id"]
    state.update_group(
        group_id=group_id,
        kind="keep",
        category="improper_authorization",
        summary="Raw HTML sink",
        evidence=["a"],
    )

    constraints = state.constraints()
    assert any(
        error["code"] == "keep_missing_impact" for error in constraints["errors"]
    )
    assert state.finish()["ok"] is False


def test_keep_group_rejects_values_outside_vocabulary() -> None:
    state = TriageWorkbenchState.from_candidates(
        [
            DiscoveryCandidateResult(
                candidate_id="cand-a",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Candidate signal",
                    locations=[],
                    evidence=["a"],
                ),
                grounding_status="grounded",
            ),
            DiscoveryCandidateResult(
                candidate_id="cand-b",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Candidate signal",
                    locations=[],
                    evidence=["b"],
                ),
                grounding_status="grounded",
            ),
        ]
    )
    invalid_category: Any = "xss"
    invalid_impact: Any = ["bogus"]
    with pytest.raises(ValidationError):
        state.create_group(
            kind="keep",
            item_ids=["cand-a"],
            category=invalid_category,
            impact=["integrity"],
            summary="Invalid category",
            evidence=["a"],
        )
    with pytest.raises(ValidationError):
        state.create_group(
            kind="keep",
            item_ids=["cand-b"],
            category="improper_authorization",
            impact=invalid_impact,
            summary="Invalid impact",
            evidence=["b"],
        )


def test_triage_workbench_state_rejects_unknown_item_ids() -> None:
    state = TriageWorkbenchState.from_candidates(
        [
            DiscoveryCandidateResult(
                candidate_id="cand-a",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Candidate signal",
                    locations=[],
                    evidence=["a"],
                ),
                grounding_status="grounded",
            ),
        ]
    )

    with pytest.raises(ToolException) as context:
        state.create_group(
            kind="keep",
            item_ids=["cand-a", "missing"],
            category="cross_site_scripting",
            impact=["integrity"],
            summary="Raw HTML sink uses query input.",
            evidence=["a"],
        )

    assert "unknown item_id(s): missing" in str(context.value)
    assert state.read_groups()["groups"] == []


def test_triage_workbench_state_rejects_incomplete_create_metadata() -> None:
    state = TriageWorkbenchState.from_candidates(
        [
            DiscoveryCandidateResult(
                candidate_id="cand-a",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Candidate signal",
                    locations=[],
                    evidence=["a"],
                ),
                grounding_status="grounded",
            ),
            DiscoveryCandidateResult(
                candidate_id="cand-b",
                candidate=DiscoveryCandidate(
                    category="metadata",
                    description="Candidate signal",
                    locations=[],
                    evidence=["b"],
                ),
                grounding_status="grounded",
            ),
        ]
    )

    with pytest.raises(ValueError) as keep_context:
        state.create_group(
            kind="keep",
            item_ids=["cand-a"],
            summary="Missing fields",
        )

    assert "keep groups require" in str(keep_context.value)

    with pytest.raises(ValueError) as suppress_context:
        state.create_group(kind="suppress", item_ids=["cand-b"])

    assert "suppress groups require reason" in str(suppress_context.value)
    assert state.read_groups()["groups"] == []


def test_triage_workbench_state_rejects_unknown_group_kind_at_mutation_boundary() -> (
    None
):
    state = TriageWorkbenchState.from_candidates(
        [
            DiscoveryCandidateResult(
                candidate_id="cand-a",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Candidate signal",
                    locations=[],
                    evidence=["a"],
                ),
                grounding_status="grounded",
            ),
            DiscoveryCandidateResult(
                candidate_id="cand-b",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Candidate signal",
                    locations=[],
                    evidence=["b"],
                ),
                grounding_status="grounded",
            ),
        ]
    )

    with pytest.raises(ValueError) as create_context:
        state.create_group(kind="maybe", item_ids=["cand-a"])

    assert "invalid triage group kind" in str(create_context.value)
    assert state.read_groups()["groups"] == []

    group_id = state.create_group(
        kind="keep",
        item_ids=["cand-a"],
        category="cross_site_scripting",
        impact=["integrity"],
        summary="Raw HTML sink",
        evidence=["a"],
    )["created_group_ids"][0]

    with pytest.raises(ValueError) as update_context:
        state.update_groups(
            groups=[
                {
                    "group_id": group_id,
                    "summary": "Updated summary",
                },
                {
                    "group_id": group_id,
                    "kind": "maybe",
                },
            ]
        )

    assert "invalid triage group kind" in str(update_context.value)
    assert state.read_groups()["groups"][0]["summary"] == "Raw HTML sink"


def test_triage_update_groups_rolls_back_late_failure() -> None:
    state = TriageWorkbenchState.from_candidates(
        [
            DiscoveryCandidateResult(
                candidate_id="cand-a",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Candidate signal",
                    locations=[],
                    evidence=["a"],
                ),
                grounding_status="grounded",
            ),
            DiscoveryCandidateResult(
                candidate_id="cand-b",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Candidate signal",
                    locations=[],
                    evidence=["b"],
                ),
                grounding_status="grounded",
            ),
        ]
    )
    create_result = state.create_groups(
        groups=[
            {
                "kind": "suppress",
                "reason": "First suppression.",
                "item_ids": ["cand-a"],
            },
            {
                "kind": "suppress",
                "reason": "Second suppression.",
                "item_ids": ["cand-b"],
            },
        ]
    )
    first_group_id, second_group_id = create_result["created_group_ids"]

    with pytest.raises(ToolException, match="unknown group_id: missing"):
        state.update_groups(
            groups=[
                {
                    "group_id": first_group_id,
                    "item_ids": ["cand-b"],
                    "reason": "Changed suppression.",
                },
                {"group_id": "missing", "reason": "Fails late."},
            ]
        )

    assert state.read_groups()["groups"] == [
        {
            "group_id": first_group_id,
            "kind": "suppress",
            "reason": "First suppression.",
            "summary": None,
            "category": None,
            "impact": [],
            "evidence": [],
            "item_ids": ["cand-a"],
        },
        {
            "group_id": second_group_id,
            "kind": "suppress",
            "reason": "Second suppression.",
            "summary": None,
            "category": None,
            "impact": [],
            "evidence": [],
            "item_ids": ["cand-b"],
        },
    ]


def test_triage_tool_schema_rejects_incomplete_create_metadata() -> None:
    state = TriageWorkbenchState.from_candidates(
        [
            DiscoveryCandidateResult(
                candidate_id="cand-a",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Candidate signal",
                    locations=[],
                    evidence=["a"],
                ),
                grounding_status="grounded",
            )
        ]
    )
    tools = {tool.name: tool for tool in build_triage_workbench_tools(state)}

    with pytest.raises(ValueError) as context:
        tools["create_groups"].invoke(
            {
                "groups": [
                    {
                        "kind": "keep",
                        "item_ids": ["cand-a"],
                        "summary": "Missing fields",
                    }
                ]
            }
        )

    assert "keep groups require" in str(context.value)
    assert state.read_groups()["groups"] == []


def test_triage_tool_schema_rejects_unknown_group_kind() -> None:
    state = TriageWorkbenchState.from_candidates(
        [
            DiscoveryCandidateResult(
                candidate_id="cand-a",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Candidate signal",
                    locations=[],
                    evidence=["a"],
                ),
                grounding_status="grounded",
            )
        ]
    )
    tools = {tool.name: tool for tool in build_triage_workbench_tools(state)}

    with pytest.raises(ValueError) as create_context:
        tools["create_groups"].invoke(
            {
                "groups": [
                    {
                        "kind": "maybe",
                        "item_ids": ["cand-a"],
                    }
                ]
            }
        )

    assert "invalid triage group kind" in str(create_context.value)
    assert state.read_groups()["groups"] == []


def test_triage_workbench_state_mutations_return_compact_ack() -> None:
    state = TriageWorkbenchState.from_candidates(
        [
            DiscoveryCandidateResult(
                candidate_id="cand-a",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Candidate signal",
                    locations=[],
                    evidence=["a"],
                ),
                grounding_status="grounded",
            ),
            DiscoveryCandidateResult(
                candidate_id="cand-b",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Candidate signal",
                    locations=[],
                    evidence=["b"],
                ),
                grounding_status="grounded",
            ),
        ]
    )

    result = state.create_group(
        kind="keep",
        item_ids=["cand-a"],
        category="cross_site_scripting",
        impact=["integrity"],
        summary="Raw HTML sink",
        evidence=["dangerouslySetInnerHTML receives query"],
    )

    assert result["operation"] == "create_group"
    assert result["created_group_ids"] == ["group-1"]
    assert result["changed_groups"] == [
        {"group_id": "group-1", "kind": "keep", "item_ids": ["cand-a"]}
    ]
    assert result["constraints"] == {"ok": False, "error_count": 1}
    assert "groups" not in result
    assert "summary" not in result["changed_groups"][0]
    assert "evidence" not in result["changed_groups"][0]

    delete_result = state.delete_group(group_id=result["created_group_ids"][0])

    assert delete_result["operation"] == "delete_group"
    assert delete_result["deleted_group_ids"] == ["group-1"]
    assert delete_result["unprocessed_item_ids"] == ["cand-a"]
    assert delete_result["changed_groups"] == []


def test_triage_workbench_state_rejects_create_time_group_ids() -> None:
    state = TriageWorkbenchState.from_candidates(
        [
            DiscoveryCandidateResult(
                candidate_id="cand-a",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Candidate signal",
                    locations=[],
                    evidence=["a"],
                ),
                grounding_status="grounded",
            )
        ]
    )

    with pytest.raises(ValueError) as context:
        state.create_groups(
            groups=[
                {
                    "group_id": "agent-picked-group",
                    "kind": "keep",
                    "item_ids": ["cand-a"],
                    "category": "xss",
                    "summary": "Raw HTML sink",
                    "evidence": ["dangerouslySetInnerHTML receives query"],
                }
            ]
        )

    assert "Extra inputs are not permitted" in str(context.value)
    assert state.read_groups()["groups"] == []


def test_triage_tools_do_not_expose_item_or_group_detail_reads() -> None:
    state = TriageWorkbenchState.from_candidates(
        [
            DiscoveryCandidateResult(
                candidate_id="cand-a",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Candidate signal",
                    locations=[],
                    evidence=["a"],
                ),
                grounding_status="grounded",
            )
        ]
    )
    tools = {tool.name: tool for tool in build_triage_workbench_tools(state)}

    assert set(tools["check_constraints"].args) == set()
    assert set(tools["read_groups"].args) == set()
    assert "read_group" not in tools
    assert "read_item" not in tools
    assert "read_items" not in tools


def test_typed_candidates_preserve_file_anchors_prompt_and_case_identity() -> None:
    """File-only anchors omit line in JSON and do not enter the existing ID hash."""
    candidate = DiscoveryCandidateResult(
        candidate_id="cand-file",
        candidate=DiscoveryCandidate(
            category="xss",
            description="File-only signal",
            locations=[DiscoveryLocation(file="app/page.tsx", label="sink")],
            evidence=["render(user_input)"],
        ),
        grounding_status="needs-grounding",
    )
    state = TriageWorkbenchState.from_candidates([candidate, candidate])
    assert state.items_by_id["cand-file"].candidate is candidate
    assert state.ordered_item_ids == ["cand-file"]
    assert state.prompt_items() == [
        {
            "item_id": "cand-file",
            "payload": {
                "category": "xss",
                "description": "File-only signal",
                "locations": [{"file": "app/page.tsx", "label": "sink"}],
                "evidence": ["render(user_input)"],
                "grounding_status": "needs-grounding",
            },
        }
    ]
    case = build_case_from_candidates(
        category="cross_site_scripting",
        impact=["integrity"],
        summary="Case",
        evidence=["render(user_input)"],
        member_candidates=[candidate],
    )
    assert case.anchor_locations == candidate.candidate.locations
    assert case.anchor_locations[0] is candidate.candidate.locations[0]
    assert case.case_id == "15e57a5a716639"

    state.create_group(
        kind="keep",
        category="cross_site_scripting",
        impact=["integrity"],
        summary="Case",
        evidence=["render(user_input)"],
        item_ids=["cand-file"],
    )
    assert state.finish()["cases"][0]["anchor_locations"] == [
        {"file": "app/page.tsx", "label": "sink"}
    ]


@pytest.mark.parametrize("tool_name", ["create_groups", "update_groups"])
def test_triage_tool_returns_unknown_id_to_model(tool_name: str) -> None:
    """One mistyped id must not abort triage and discard the finished discovery."""
    state = TriageWorkbenchState.from_candidates(
        [
            DiscoveryCandidateResult(
                candidate_id="cand-a",
                candidate=DiscoveryCandidate(
                    category="xss",
                    description="Candidate signal",
                    locations=[],
                    evidence=["a"],
                ),
                grounding_status="grounded",
            )
        ]
    )
    group = {
        "category": "injection",
        "impact": ["integrity"],
        "summary": "Raw HTML sink.",
        "evidence": ["a"],
    }
    state.create_groups(groups=[{**group, "item_ids": ["cand-a"]}])
    before = state.read_groups()
    tools = {tool.name: tool for tool in build_triage_workbench_tools(state)}
    target = {"group_id": "group-1"} if tool_name == "update_groups" else group

    message = tools[tool_name].invoke(
        {
            "type": "tool_call",
            "id": "call-1",
            "name": tool_name,
            "args": {
                "groups": [
                    {**target, "item_ids": ["cand-a"], "summary": "Changed."},
                    {**target, "item_ids": ["cand-b"]},
                ]
            },
        }
    )

    assert message.status == "error"
    assert message.content == "unknown item_id(s): cand-b"
    assert state.read_groups() == before


def test_triage_create_groups_reports_all_unknown_ids_at_once() -> None:
    """Reporting one id per call would make the model resend the whole batch each time."""
    state = TriageWorkbenchState.from_candidates([])
    group = {
        "category": "cross_site_scripting",
        "impact": ["integrity"],
        "summary": "Sink.",
        "evidence": ["a"],
    }

    with pytest.raises(ToolException, match="cand-a, cand-b"):
        state.create_groups(
            groups=[
                {**group, "item_ids": ["cand-a"]},
                {**group, "item_ids": ["cand-b"]},
            ]
        )

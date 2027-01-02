import json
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


def _workbench(*ids: str) -> TriageWorkbenchState:
    return TriageWorkbenchState.from_candidates(
        [
            DiscoveryCandidateResult(
                candidate_id=item_id,
                candidate=DiscoveryCandidate(
                    category=f"signal-{item_id}",
                    description=f"Candidate {item_id}",
                    locations=[],
                    evidence=[f"Evidence {item_id}"],
                ),
                grounding_status="grounded",
            )
            for item_id in ids
        ]
    )


def _keep(*ids: str) -> dict[str, Any]:
    return {
        "kind": "keep",
        "item_ids": list(ids),
        "category": "cross_site_scripting",
        "impact": ["integrity"],
        "summary": "Combined case",
        "evidence": ["Reviewed together"],
    }


def _tools(state: TriageWorkbenchState):
    return {tool.name: tool for tool in build_triage_workbench_tools(state)}


@pytest.mark.parametrize(
    ("invalid", "hint"),
    [
        ({"kind": "maybe"}, "maybe"),
        ({"kind": "suppress", "reason": "  "}, "reason"),
        ({"item_ids": [" "]}, "item_ids"),
        ({"category": "xss"}, "category"),
        ({"category": None}, "category"),
        ({"summary": "   "}, "summary"),
        ({"evidence": [" "]}, "evidence"),
        ({"impact": None}, "impact"),
        ({"impact": ["bogus"]}, "impact"),
        ({"impact": ["integrity", "unknown"]}, "impact"),
    ],
)
def test_invalid_group_is_rejected_at_tool_and_state_boundaries(invalid, hint) -> None:
    state = _workbench("a")
    group = {**_keep("a"), **invalid}
    with pytest.raises(ValidationError):
        CreateGroupArgs.model_validate(group)
    with pytest.raises(ValidationError) as caught:
        _tools(state)["create_groups"].invoke({"groups": [group]})
    # The model needs the unsupported value or the field to repair, even for a batch.
    detail = caught.value.errors()[0]
    assert hint in detail["loc"] or hint in detail["msg"]
    with pytest.raises(ValidationError):
        state.create_group(**group)
    assert state.read_groups() == {"groups": []}


def test_keep_groups_require_an_explicit_impact() -> None:
    group = _keep("a")
    del group["impact"]
    with pytest.raises(ValidationError):
        CreateGroupArgs.model_validate(group)
    with pytest.raises(ValidationError):
        _tools(_workbench("a"))["create_groups"].invoke({"groups": [group]})


def test_unknown_impact_must_be_alone_in_exported_cases() -> None:
    group = {**_keep("a"), "impact": ["unknown"]}
    args = CreateGroupArgs.model_validate(group)
    assert args.category == "cross_site_scripting"
    assert args.impact == ["unknown"]
    state = _workbench("a")
    state.create_group(**args.model_dump())
    (case,) = state.finish()["cases"]
    assert case["impact"] == ["unknown"]
    with pytest.raises(ValidationError, match="impact"):
        TriageCase.model_validate({**case, "impact": ["integrity", "unknown"]})


def test_group_id_must_be_assigned_by_the_workbench() -> None:
    state = _workbench("a")
    group = {**_keep("a"), "group_id": "agent-picked-group"}
    with pytest.raises(ValidationError) as caught:
        state.create_groups(groups=[group])
    assert [error["loc"] for error in caught.value.errors()] == [("group_id",)]
    assert state.read_groups() == {"groups": []}


def test_batch_drafts_reconstruct_the_same_cases_and_suppressions() -> None:
    state = _workbench("a", "b", "c", "d")
    keep = _keep("b", "d")
    suppress = {
        "kind": "suppress",
        "reason": "Covered elsewhere",
        "item_ids": ["a", "c"],
    }
    created = _tools(state)["create_groups"].invoke({"groups": [keep, suppress]})
    assert created["operation"] == "create_groups"
    assert (
        created["created_group_ids"]
        == created["changed_group_ids"]
        == ["group-1", "group-2"]
    )
    assert created["changed_item_ids"] == ["b", "d", "a", "c"]

    finish = state.finish()
    assert finish["ok"] is True
    assert finish["constraints"] == {"ok": True, "errors": []}
    (case,) = finish["cases"]
    assert case["member_candidate_ids"] == ["b", "d"]
    for field in ("category", "impact", "summary", "evidence"):
        assert case[field] == keep[field]
    assert finish["suppressed_candidates"] == [
        {
            "candidate_id": key,
            "category": f"signal-{key}",
            "reason": "Covered elsewhere",
        }
        for key in ("a", "c")
    ]

    combined = _workbench("a", "b", "c", "d")
    combined.create_groups(groups=state.group_drafts())
    assert combined.finish() == finish


def test_suppressions_follow_discovery_order_across_reordered_groups() -> None:
    state = _workbench("b", "a")
    state.create_groups(
        groups=[
            {"kind": "suppress", "reason": "Second", "item_ids": ["a"]},
            {"kind": "suppress", "reason": "First", "item_ids": ["b"]},
        ]
    )
    assert [
        item["candidate_id"] for item in state.finish()["suppressed_candidates"]
    ] == ["b", "a"]


def test_assignment_moves_members_and_empty_groups_are_not_exported_as_drafts() -> None:
    state = _workbench("a", "b")
    state.create_groups(groups=[_keep("a", "b")])
    tools = _tools(state)
    tools["create_group"].invoke(
        {"kind": "suppress", "item_ids": ["a"], "reason": "Already covered"}
    )
    groups = state.read_groups()["groups"]
    assert [group["item_ids"] for group in groups] == [["a"], ["b"]]
    assert groups[0]["reason"] == "Already covered"
    tools["update_group"].invoke(
        {"group_id": "group-2", "item_ids": ["a", "b", "a"], "reason": "Both covered"}
    )
    assert state.constraints() == {
        "ok": False,
        "errors": [{"code": "empty_group", "group_id": "group-1"}],
    }
    (draft,) = state.group_drafts()
    assert draft["item_ids"] == ["a", "b"]
    assert draft["reason"] == "Both covered"


@pytest.mark.parametrize(
    ("change", "expected"),
    [
        ({"impact": []}, "keep_missing_impact"),
        ({"evidence": [" "]}, "keep_missing_evidence"),
        ({"summary": " "}, "keep_missing_summary"),
        ({"kind": "suppress"}, "suppress_missing_reason"),
    ],
)
def test_incomplete_group_edits_block_finish_until_repaired(change, expected) -> None:
    state = _workbench("a")
    state.create_group(**_keep("a"))
    state.update_group(group_id="group-1", **change)
    errors = [{"code": expected, "group_id": "group-1"}]
    assert state.finish() == {
        "ok": False,
        "constraints": {"ok": False, "errors": errors},
    }
    state.update_group(group_id="group-1", **_keep("a"))
    assert state.finish()["ok"] is True


def test_converting_a_suppression_requires_keep_metadata() -> None:
    state = _workbench("a")
    state.create_group(kind="suppress", reason="Initial decision", item_ids=["a"])
    state.update_group(
        group_id="group-1", kind="keep", summary="Reconsider", evidence=["New evidence"]
    )
    assert {error["code"] for error in state.constraints()["errors"]} == {
        "keep_missing_category",
        "keep_missing_impact",
    }
    assert state.finish()["ok"] is False


@pytest.mark.parametrize(
    ("invalid", "error", "hint"),
    [
        ({"group_id": "group-2", "kind": "maybe"}, ValidationError, "maybe"),
        ({"group_id": "missing", "summary": "Fails late"}, ToolException, "missing"),
    ],
)
def test_bulk_edit_rolls_back_metadata_and_member_moves_on_failure(
    invalid, error, hint
) -> None:
    state = _workbench("a", "b")
    state.create_groups(groups=[_keep("a"), _keep("b")])
    before = state.read_groups()
    with pytest.raises(error, match=hint):
        state.update_groups(
            groups=[
                {"group_id": "group-1", "item_ids": ["b"], "summary": "Changed"},
                invalid,
            ]
        )
    assert state.read_groups() == before
    assert state.finish()["ok"] is True


def test_batch_tools_update_then_release_group_members_in_request_order() -> None:
    state = _workbench("a", "b", "c")
    tools = _tools(state)
    state.create_groups(groups=[_keep("a"), _keep("b", "c")])
    updated = tools["update_groups"].invoke(
        {
            "groups": [
                {"group_id": "group-1", "item_ids": ["a", "b"]},
                {
                    "group_id": "group-2",
                    "kind": "suppress",
                    "reason": "Already handled",
                },
            ]
        }
    )
    assert updated["operation"] == "update_groups"
    assert updated["changed_group_ids"] == ["group-1", "group-2"]
    assert updated["changed_item_ids"] == ["a", "b", "c"]
    assert updated["constraints"] == {"ok": True, "error_count": 0}
    assert state.finish()["suppressed_candidates"] == [
        {"candidate_id": "c", "category": "signal-c", "reason": "Already handled"}
    ]

    deleted = tools["delete_groups"].invoke(
        {"group_ids": ["group-2", "unknown", "group-1", "group-2"]}
    )
    assert deleted["operation"] == "delete_groups"
    assert deleted["deleted_group_ids"] == ["group-2", "group-1"]
    assert (
        deleted["unprocessed_item_ids"]
        == deleted["changed_item_ids"]
        == ["c", "a", "b"]
    )
    assert state.read_groups() == {"groups": []}
    assert tools["check_constraints"].invoke({}) == {
        "ok": False,
        "errors": [{"code": "incomplete_coverage", "item_ids": ["a", "b", "c"]}],
    }
    state.create_group(**_keep("a", "b", "c"))
    assert state.finish()["ok"] is True


def test_single_group_tools_return_compact_changes_and_details_on_request() -> None:
    state = _workbench("a", "b")
    tools = _tools(state)
    created = tools["create_group"].invoke(_keep("a"))
    assert created == {
        "ok": True,
        "operation": "create_group",
        "created_group_ids": ["group-1"],
        "changed_group_ids": ["group-1"],
        "deleted_group_ids": [],
        "changed_item_ids": ["a"],
        "changed_groups": [{"group_id": "group-1", "kind": "keep", "item_ids": ["a"]}],
        "constraints": {"ok": False, "error_count": 1},
    }
    changes = {
        "group_id": "group-1",
        "kind": "keep",
        "item_ids": ["a", "b"],
        "summary": "Revised summary",
        "evidence": ["Reviewed both"],
        "category": "injection",
        "impact": ["availability"],
    }
    updated = tools["update_group"].invoke(changes)
    assert updated["operation"] == "update_group"
    assert updated["changed_group_ids"] == ["group-1"]
    assert updated["changed_groups"] == [
        {"group_id": "group-1", "kind": "keep", "item_ids": ["a", "b"]}
    ]
    assert updated["constraints"] == {"ok": True, "error_count": 0}
    # The backend pages long tool results by line.
    serialized = tools["read_groups"].invoke({})
    assert len(serialized.splitlines()) > 1
    assert json.loads(serialized) == {"groups": [{**changes, "reason": None}]}
    deleted = tools["delete_group"].invoke({"group_id": "group-1"})
    assert deleted["operation"] == "delete_group"
    assert deleted["deleted_group_ids"] == ["group-1"]
    assert deleted["unprocessed_item_ids"] == deleted["changed_item_ids"] == ["a", "b"]
    assert deleted["changed_groups"] == []
    assert state.read_groups() == {"groups": []}


def test_triage_tools_do_not_expose_item_or_group_detail_reads() -> None:
    tools = _tools(_workbench("a"))
    assert not tools["check_constraints"].args
    assert not tools["read_groups"].args
    assert {"read_group", "read_item", "read_items"}.isdisjoint(tools)


@pytest.mark.parametrize(
    "tool_name", ["create_group", "update_group", "create_groups", "update_groups"]
)
def test_unknown_item_ids_reach_the_model_without_changing_state(
    tool_name: str,
) -> None:
    """A bad item ID should let the model correct the request and keep previous work."""
    state = _workbench("a")
    state.create_group(**_keep("a"))
    before = state.read_groups()
    target = {"group_id": "group-1"} if tool_name.startswith("update") else _keep("a")
    invalid = {**target, "item_ids": ["missing"]}
    args = (
        {"groups": [{**target, "summary": "Changed"}, invalid]}
        if tool_name.endswith("groups")
        else invalid
    )
    message = _tools(state)[tool_name].invoke(
        {"type": "tool_call", "id": "call-1", "name": tool_name, "args": args}
    )
    assert message.status == "error"
    assert message.content == "unknown item_id(s): missing"
    assert state.read_groups() == before


def test_unknown_items_do_not_partially_assign_known_items() -> None:
    state = _workbench("a")
    with pytest.raises(ToolException, match="missing"):
        state.create_group(**_keep("a", "missing"))
    assert state.read_groups() == {"groups": []}


def test_create_groups_reports_all_unknown_ids_at_once() -> None:
    state = _workbench("a")
    with pytest.raises(ToolException, match="b, c"):
        state.create_groups(groups=[_keep("a", "b"), _keep("c", "b")])
    assert state.read_groups() == {"groups": []}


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

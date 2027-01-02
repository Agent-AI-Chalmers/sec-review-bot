import json

import pytest
from langchain_core.tools import ToolException
from pydantic import BaseModel, ValidationError

from sec_review_agents.agents.delivery_planning.agent import (
    _delivery_planning_done_model,
)
from sec_review_agents.agents.delivery_planning.workbench_state import (
    DeliveryWorkbenchState,
)
from sec_review_agents.agents.delivery_planning.workbench_tools import (
    build_delivery_workbench_tools,
)


def _tools(state: DeliveryWorkbenchState):
    return {tool.name: tool for tool in build_delivery_workbench_tools(state)}


def test_delivery_tools_expose_group_operations_without_item_payload_reads() -> None:
    tools = _tools(DeliveryWorkbenchState.initial(["a"]))
    fields = {"kind", "reason", "item_ids"}
    assert {name: set(tool.args) for name, tool in tools.items()} == {
        "check_constraints": set(),
        "read_groups": set(),
        "create_group": fields,
        "update_group": fields | {"group_id"},
        "delete_group": {"group_id"},
        "create_groups": {"groups"},
        "update_groups": {"groups"},
        "delete_groups": {"group_ids"},
    }
    create_batch = tools["create_groups"].get_input_schema()
    assert issubclass(create_batch, BaseModel)
    schema = create_batch.model_json_schema()
    assert set(schema["$defs"]["CreateGroupSpec"]["properties"]) == fields


def test_group_acks_are_compact_and_only_group_reads_include_the_reason() -> None:
    state = DeliveryWorkbenchState.from_items(
        [
            {"item_id": "  a ", "payload": {"changed_files": ["a.py"]}},
            {"item_id": "a"},
            {"item_id": " "},
            {"item_id": "b", "payload": {"overview": "reviewed"}},
        ]
    )
    tools = _tools(state)
    created = tools["create_group"].invoke({"item_ids": ["a"], "reason": "First."})
    assert created == {
        "ok": True,
        "operation": "create_group",
        "created_group_ids": ["group-1"],
        "changed_group_ids": ["group-1"],
        "deleted_group_ids": [],
        "changed_item_ids": ["a"],
        "changed_groups": [
            {"group_id": "group-1", "kind": "delivery", "item_ids": ["a"]}
        ],
        "constraints": {"ok": False, "error_count": 1},
    }
    incomplete = {
        "ok": False,
        "errors": [{"code": "incomplete_coverage", "item_ids": ["b"]}],
    }
    assert tools["check_constraints"].invoke({}) == incomplete
    assert state.finish() == {"ok": False, "constraints": incomplete}
    assert state.export_deliveries()[0].reason == "First."

    changes = {
        "group_id": "group-1",
        "kind": "delivery",
        "item_ids": ["a", "b"],
        "reason": "Shared files.",
    }
    updated = tools["update_group"].invoke(changes)
    assert updated["operation"] == "update_group"
    assert updated["changed_group_ids"] == ["group-1"]
    assert updated["changed_item_ids"] == ["a", "b"]
    assert updated["constraints"] == {"ok": True, "error_count": 0}

    # Offloaded tool output must be readable a page of lines at a time.
    serialized = tools["read_groups"].invoke({})
    assert len(serialized.splitlines()) > 1
    assert json.loads(serialized) == {"groups": [changes]}

    deleted = tools["delete_group"].invoke({"group_id": "group-1"})
    assert deleted["operation"] == "delete_group"
    assert deleted["deleted_group_ids"] == ["group-1"]
    assert deleted["unprocessed_item_ids"] == deleted["changed_item_ids"] == ["a", "b"]
    assert deleted["changed_groups"] == []
    assert state.read_groups() == {"groups": []}
    assert state.delete_group(group_id="group-1")["deleted_group_ids"] == []


def test_batch_edits_report_released_items_and_can_resume_planning() -> None:
    state = DeliveryWorkbenchState.initial(["a", "b", "c"])
    tools = _tools(state)
    created = tools["create_groups"].invoke(
        {
            "groups": [
                {"item_ids": ["a", "b"], "reason": "Together."},
                {"item_ids": ["c"]},
            ]
        }
    )
    assert created["operation"] == "create_groups"
    assert (
        created["created_group_ids"]
        == created["changed_group_ids"]
        == ["group-1", "group-2"]
    )
    assert created["changed_item_ids"] == ["a", "b", "c"]
    assert state.export_deliveries()[0].reason == "Together."

    updated = tools["update_groups"].invoke(
        {
            "groups": [
                {"group_id": "group-1", "item_ids": ["a"]},
                {"group_id": "group-2", "item_ids": ["c", "b"], "reason": "Moved."},
            ]
        }
    )
    assert updated["operation"] == "update_groups"
    assert updated["changed_group_ids"] == ["group-1", "group-2"]
    assert updated["changed_groups"] == [
        {"group_id": "group-1", "kind": "delivery", "item_ids": ["a"]},
        {"group_id": "group-2", "kind": "delivery", "item_ids": ["b", "c"]},
    ]
    assert state.export_deliveries()[1].reason == "Moved."

    deleted = tools["delete_groups"].invoke(
        {"group_ids": ["missing", "group-2", "group-2", "group-1"]}
    )
    assert deleted["operation"] == "delete_groups"
    assert deleted["deleted_group_ids"] == ["group-2", "group-1"]
    assert (
        deleted["unprocessed_item_ids"]
        == deleted["changed_item_ids"]
        == ["b", "c", "a"]
    )
    assert deleted["constraints"] == {"ok": False, "error_count": 1}
    assert state.check_constraints()["errors"] == [
        {"code": "incomplete_coverage", "item_ids": ["a", "b", "c"]}
    ]
    state.create_group(item_ids=["a", "b", "c"])
    assert state.finish()["ok"] is True


@pytest.mark.parametrize("batch", [False, True])
def test_completion_checks_current_group_kinds_and_coverage(batch: bool) -> None:
    state = DeliveryWorkbenchState.initial(["a"])
    done = _delivery_planning_done_model(state)
    with pytest.raises(ValidationError):
        done.model_validate({"done": True})

    tools = _tools(state)
    group = {"kind": "other", "item_ids": ["a"]}
    if batch:
        tools["create_groups"].invoke({"groups": [group]})
    else:
        tools["create_group"].invoke(group)
    assert state.check_constraints()["errors"] == [
        {
            "code": "invalid_group_kind",
            "group_id": "group-1",
            "kind": "other",
            "allowed_kinds": ["delivery"],
        }
    ]
    assert state.finish()["ok"] is False
    assert state.export_deliveries() == state.group_drafts() == []
    with pytest.raises(ValidationError):
        done.model_validate({"done": True})

    changed = tools["update_group"].invoke({"group_id": "group-1", "kind": " Draft "})
    assert changed["changed_groups"][0]["kind"] == "draft"
    assert changed["constraints"] == {"ok": False, "error_count": 1}
    tools["update_group"].invoke({"group_id": "group-1", "kind": " Delivery "})
    assert done.model_validate({"done": True}).model_dump() == {"done": True}
    assert state.finish() == {
        "ok": True,
        "constraints": {"ok": True, "errors": []},
        "deliveries": [
            {
                "delivery_id": "a",
                "case_ids": ["a"],
                "strategy": "single",
                "reason": "Independent delivery.",
            }
        ],
    }


def test_moving_cases_omits_emptied_groups_from_delivery() -> None:
    state = DeliveryWorkbenchState.initial(["a", "b"])
    state.create_group(item_ids=["a", "b"])
    state.create_group(item_ids=["b"])
    assert [(item.strategy, item.case_ids) for item in state.export_deliveries()] == [
        ("single", ["a"]),
        ("single", ["b"]),
    ]
    state.update_group(group_id="group-1", item_ids=[" b ", "a", "b", " "])
    state.update_group(group_id="group-1", reason="  Shared files. ")
    assert state.check_constraints() == {"ok": True, "errors": []}
    assert state.read_groups()["groups"] == [
        {
            "group_id": "group-1",
            "kind": "delivery",
            "item_ids": ["a", "b"],
            "reason": "Shared files.",
        },
        {"group_id": "group-2", "kind": "delivery", "item_ids": [], "reason": None},
    ]
    assert state.group_drafts() == [
        {"kind": "delivery", "item_ids": ["a", "b"], "reason": "Shared files."}
    ]
    (delivery,) = state.export_deliveries()
    assert (delivery.strategy, delivery.case_ids) == ("combined", ["a", "b"])


def test_drafts_keep_case_order_and_stable_identity_across_planning_scopes() -> None:
    batch = DeliveryWorkbenchState.initial(["b", "a", "c"])
    batch.create_groups(
        groups=[
            {"item_ids": ["c"]},
            {"item_ids": ["a", "b"], "reason": "Together."},
        ]
    )
    drafts = batch.group_drafts()
    assert drafts == [
        {"kind": "delivery", "item_ids": ["b", "a"], "reason": "Together."},
        {"kind": "delivery", "item_ids": ["c"], "reason": None},
    ]
    first, single = batch.export_deliveries()
    assert single.delivery_id == "c"
    assert first.case_ids == ["b", "a"]

    global_state = DeliveryWorkbenchState.initial(["a", "c", "b", "d"])
    global_state.create_groups(groups=[{"item_ids": ["d"]}])
    imported = global_state.create_groups(groups=drafts)
    assert imported["created_group_ids"] == ["group-2", "group-3"]
    combined, second, third = global_state.export_deliveries()
    assert combined.case_ids == ["a", "b"]
    assert combined.reason == "Together."
    assert combined.delivery_id == first.delivery_id
    assert combined.delivery_id.startswith("combined-")
    assert (second.delivery_id, third.delivery_id) == ("c", "d")
    assert global_state.constraints()["ok"] is True


@pytest.mark.parametrize("invalid", [{}, {"item_ids": []}, {"item_ids": ["", "  "]}])
def test_empty_membership_is_rejected_at_state_and_tool_boundaries(invalid) -> None:
    state = DeliveryWorkbenchState.initial(["a"])
    tools = _tools(state)
    with pytest.raises(ValidationError, match="item_ids"):
        state.create_group(**invalid)
    with pytest.raises(ValidationError, match="item_ids"):
        tools["create_group"].invoke(invalid)
    with pytest.raises(ValidationError, match="item_ids"):
        tools["create_groups"].invoke({"groups": [invalid]})
    assert state.read_groups() == {"groups": []}


def test_only_the_workbench_can_assign_new_group_ids() -> None:
    state = DeliveryWorkbenchState.initial(["a"])
    group = {"item_ids": ["a"], "group_id": "supplied"}
    with pytest.raises(ValidationError, match="group_id"):
        state.create_groups(groups=[group])
    with pytest.raises(ValidationError, match="group_id"):
        _tools(state)["create_groups"].invoke({"groups": [group]})
    assert state.read_groups() == {"groups": []}


def test_failed_updates_preserve_membership_across_groups() -> None:
    state = DeliveryWorkbenchState.initial(["a", "b"])
    state.create_groups(groups=[{"item_ids": ["a"]}])
    created = state.create_group(item_ids=["b"])
    assert created["created_group_ids"] == ["group-2"]
    before = state.read_groups()
    with pytest.raises(ValidationError, match="item_ids"):
        state.update_group(group_id="group-1", item_ids=[])
    with pytest.raises(ToolException, match="missing"):
        state.update_group(group_id="missing")
    # Moving b also changes group-2, even though it is not named in the batch.
    with pytest.raises(ToolException, match="missing"):
        state.update_groups(
            groups=[
                {"group_id": "group-1", "item_ids": ["b"], "reason": "Changed."},
                {"group_id": "missing"},
            ]
        )
    assert state.read_groups() == before


@pytest.mark.parametrize(
    "tool_name", ["create_group", "update_group", "create_groups", "update_groups"]
)
def test_invalid_item_ids_reach_the_model_without_partial_changes(
    tool_name: str,
) -> None:
    state = DeliveryWorkbenchState.initial(["a", "b"])
    state.create_group(item_ids=["a"])
    before = state.read_groups()
    target = {"group_id": "group-1"} if tool_name.startswith("update") else {}
    invalid = {**target, "item_ids": ["a", "typo"], "reason": "Must not stick."}
    args = (
        {"groups": [{**target, "item_ids": ["b"]}, invalid]}
        if tool_name.endswith("groups")
        else invalid
    )
    message = _tools(state)[tool_name].invoke(
        {"type": "tool_call", "id": "call-1", "name": tool_name, "args": args}
    )
    assert message.status == "error"
    assert message.content == "unknown item_id(s): typo"
    assert state.read_groups() == before


def test_create_validates_the_whole_batch_before_reporting_unknown_cases() -> None:
    state = DeliveryWorkbenchState.initial(["a"])
    with pytest.raises(ToolException, match="missing, typo"):
        state.create_groups(
            groups=[
                {"item_ids": ["missing", "missing"]},
                {"item_ids": ["a", "typo"]},
            ]
        )
    assert state.read_groups() == {"groups": []}


def test_create_rolls_back_prior_moves_and_group_ids_on_late_failure(
    monkeypatch,
) -> None:
    """Input errors fail preflight, so inject a failure after the first move."""
    state = DeliveryWorkbenchState.initial(["a", "b"])
    state.create_group(item_ids=["a", "b"])
    before = state.read_groups()
    replace = DeliveryWorkbenchState._replace_group_item_ids

    def fail_on_b(staged, group_id, item_ids):
        if item_ids == ["b"]:
            raise RuntimeError("late batch failure")
        replace(staged, group_id, item_ids)

    with monkeypatch.context() as patch:
        patch.setattr(DeliveryWorkbenchState, "_replace_group_item_ids", fail_on_b)
        with pytest.raises(RuntimeError, match="late batch failure"):
            state.create_groups(groups=[{"item_ids": ["a"]}, {"item_ids": ["b"]}])
    assert state.read_groups() == before
    assert state.create_group(item_ids=["a"])["created_group_ids"] == ["group-2"]

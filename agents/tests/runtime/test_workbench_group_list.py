import json
from unittest.mock import patch

import pytest
from langchain_core.messages import AIMessage, BaseMessage

from sec_review_agents.agents.delivery_planning import agent as delivery_agent
from sec_review_agents.agents.delivery_planning.workbench_state import (
    DeliveryWorkbenchState,
)
from sec_review_agents.agents.discovery.model import DiscoveryCandidate
from sec_review_agents.agents.triage import agent as triage_agent
from sec_review_agents.agents.triage.workbench_state import TriageWorkbenchState
from sec_review_agents.filesystem.backend_factory import create_backend_with_path_views
from sec_review_agents.scan_stages.discovery.result import DiscoveryCandidateResult
from tests.runtime.fake_chat_models import (
    RecordingToolCallingFakeMessagesListChatModel,
    structured_tool_call_message,
)

GROUP_COUNT = 150


def _call(name: str, args: dict, call_id: str) -> AIMessage:
    return AIMessage(
        content="", tool_calls=[{"name": name, "args": args, "id": call_id}]
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["triage", "delivery"])
async def test_last_group_of_an_offloaded_group_list_is_readable(
    kind: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Offloaded results are paged and searched by line. On a single line the end of
    a long group list is out of reach, and the agent searches until it hits the
    recursion limit."""
    monkeypatch.setenv("AGENT_SKILLS_ENABLED", "false")
    item_ids = [f"item-{number}" for number in range(1, GROUP_COUNT + 1)]
    text = "long text\n" * 100
    state: TriageWorkbenchState | DeliveryWorkbenchState
    if kind == "triage":
        state = TriageWorkbenchState.from_candidates(
            [
                DiscoveryCandidateResult(
                    candidate_id=item_id,
                    grounding_status="grounded",
                    candidate=DiscoveryCandidate(
                        category="xss", description="A", locations=[], evidence=[]
                    ),
                )
                for item_id in item_ids
            ]
        )
        for item_id in item_ids:
            state.create_group(
                item_ids=[item_id],
                summary=text,
                category="cross_site_scripting",
                impact=["integrity"],
                evidence=["A"],
            )
        schema = triage_agent._triage_done_model(state)
    else:
        state = DeliveryWorkbenchState.initial(item_ids)
        for item_id in item_ids:
            state.create_group(item_ids=[item_id], reason=text)
        schema = delivery_agent._delivery_planning_done_model(state)

    groups = state.read_groups()
    last_group = groups["groups"][-1]["group_id"]
    lines = json.dumps(groups, ensure_ascii=False, indent=2).splitlines()
    offset = next(i for i, line in enumerate(lines) if f'"{last_group}"' in line)
    path = "/large_tool_results/groups"
    responses: list[BaseMessage] = [
        _call("read_groups", {}, "groups"),
        _call("read_file", {"file_path": path, "offset": offset, "limit": 1}, "p"),
        _call(
            "grep",
            {"pattern": f'"{last_group}"', "path": path, "output_mode": "content"},
            "s",
        ),
        structured_tool_call_message(schema, {"done": True}, call_id="done"),
    ]
    model = RecordingToolCallingFakeMessagesListChatModel(
        responses=responses, profile={"max_input_tokens": 1_000_000}
    )
    backend = create_backend_with_path_views(
        container_name_prefix="test", backend_kind="local"
    )
    if isinstance(state, TriageWorkbenchState):
        with patch.object(triage_agent, "create_chat_model", return_value=model):
            await triage_agent.run_repository_triage_agent(
                backend=backend, workbench_state=state, user_prompt="Go"
            )
    else:
        with patch.object(delivery_agent, "create_chat_model", return_value=model):
            await delivery_agent.run_delivery_planning_agent(
                backend=backend,
                workbench_state=state,
                system_prompt="Plan",
                user_prompt="Go",
            )

    listed, page, search = (
        message.text for message in model.message_batches[-1] if message.type == "tool"
    )
    assert path in listed
    assert f'"{last_group}"' in page
    assert f"{offset + 1}:" in search
    assert f'"{last_group}"' in search

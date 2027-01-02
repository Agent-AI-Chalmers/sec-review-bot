from pathlib import Path

import pytest
from deepagents.middleware.patch_tool_calls import PatchToolCallsMiddleware
from langchain.agents.middleware import SummarizationMiddleware
from langchain_core.callbacks import BaseCallbackHandler
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from pydantic import BaseModel, Field
from structlog.testing import capture_logs

from sec_review_agents.runtime.agent_runtime_graph import (
    build_agent_runtime_graph,
    run_agent_runtime_graph,
)
from sec_review_agents.runtime.trajectories import read_trajectory_messages
from tests.runtime.fake_chat_models import (
    RecordingToolCallingFakeMessagesListChatModel,
    ToolCallingFakeMessagesListChatModel,
    structured_tool_call_message,
)


class PatchClaimProbeOutput(BaseModel):
    status: str
    changed_files: list[str] = Field()
    rationale: str


def lookup_evidence(query: str) -> str:
    """Look up evidence for a test query."""

    return f"evidence for {query}"


@pytest.mark.asyncio
@pytest.mark.parametrize("record", [False, True])
async def test_repeated_tool_results_warn_once_without_intervening(
    tmp_path: Path, record: bool
) -> None:
    """Parallel tools can reach the threshold in fewer than six model turns."""

    def lookup(index: int) -> str:
        """Return the same data for different queries."""
        return "private result"

    expected = PatchClaimProbeOutput(status="ok", changed_files=[], rationale="done")
    path = tmp_path / "trajectory.jsonl"
    model = RecordingToolCallingFakeMessagesListChatModel(
        responses=[
            AIMessage(
                content="",
                tool_calls=[
                    {"name": "lookup", "args": {"index": i}, "id": f"call-{i}"}
                    for i in batch
                ],
            )
            for batch in (range(4), range(4, 8))
        ]
        + [structured_tool_call_message(PatchClaimProbeOutput, expected.model_dump())]
    )
    with capture_logs() as events:
        result = await run_agent_runtime_graph(
            agent_name="probe",
            model=model,
            backend=None,
            tools=[lookup],
            system_prompt="Run the lookup.",
            user_prompt="Start.",
            response_format=PatchClaimProbeOutput,
            trajectory_paths=(path,) if record else (),
        )

    assert result == expected
    assert len(model.message_batches) == 3
    final_input = model.message_batches[-1]
    assert [m.content for m in final_input if isinstance(m, ToolMessage)] == [
        "private result"
    ] * 8
    assert [m.content for m in final_input if isinstance(m, HumanMessage)] == ["Start."]
    if record:
        history = read_trajectory_messages(path)
        assert [m["content"] for m in history if m["role"] == "user"] == ["Start."]
        assert sum(m["name"] == "lookup" for m in history) == 8
    warnings = [e for e in events if e["event"] == "repeated_tool_results"]
    assert len(warnings) == 1
    warning = warnings[0]
    assert warning["log_level"] == "warning"
    assert warning["agent_name"] == "probe"
    assert warning["repeated_results"] == 6
    assert warning["first_model_turn"] == 1
    assert warning["model_turn"] == 2
    assert "private result" not in str(warning)


@pytest.mark.asyncio
async def test_structured_output_agent_continues_after_prose_only_model_turn(
    tmp_path: Path,
) -> None:
    model = ToolCallingFakeMessagesListChatModel(
        responses=[
            AIMessage(content="I found the answer but forgot the schema."),
            structured_tool_call_message(
                PatchClaimProbeOutput,
                {
                    "status": "applied",
                    "changed_files": ["a.txt"],
                    "rationale": "retry used the structured response tool",
                },
            ),
        ]
    )
    trajectory_path = tmp_path / "trajectory.jsonl"
    result = await run_agent_runtime_graph(
        response_format=PatchClaimProbeOutput,
        model=model,
        backend=None,
        agent_name="fake-missing-structured-response",
        system_prompt="Return the configured structured response.",
        user_prompt="Return a patch claim.",
        trajectory_paths=(trajectory_path,),
    )
    trajectory_messages = read_trajectory_messages(trajectory_path)

    assert result.changed_files == ["a.txt"]
    assert [m["role"] for m in trajectory_messages[:2]] == ["system", "user"]
    assert len([m for m in trajectory_messages if m["role"] == "system"]) == 1
    assert (
        next(
            message for message in trajectory_messages if message["role"] == "assistant"
        )["content"]
        == "I found the answer but forgot the schema."
    )
    assert trajectory_messages[-2]["tool_calls"] == [
        {
            "name": "PatchClaimProbeOutput",
            "args": {
                "status": "applied",
                "changed_files": ["a.txt"],
                "rationale": "retry used the structured response tool",
            },
            "id": "call_1",
            "type": "tool_call",
        }
    ]
    assert trajectory_messages[-1]["role"] == "tool"
    assert trajectory_messages[-1]["name"] == "PatchClaimProbeOutput"


@pytest.mark.asyncio
async def test_trajectory_preserves_messages_replaced_by_summarization(
    tmp_path: Path,
) -> None:
    model = ToolCallingFakeMessagesListChatModel(
        responses=[
            AIMessage(
                content="",
                tool_calls=[
                    {
                        "name": "lookup_evidence",
                        "args": {"query": "redirect"},
                        "id": "call-evidence",
                    }
                ],
            ),
            structured_tool_call_message(
                PatchClaimProbeOutput,
                {
                    "status": "confirmed",
                    "changed_files": [],
                    "rationale": "redirect evidence confirmed the finding",
                },
                call_id="call-output",
            ),
        ]
    )
    model_calls = []

    class Observer(BaseCallbackHandler):
        def on_chat_model_start(self, serialized, messages, *, metadata=None, **kwargs):
            model_calls.append(metadata)

    trajectory_path = tmp_path / "trajectory.jsonl"
    await run_agent_runtime_graph(
        config={"metadata": {"scope": "unit"}, "callbacks": [Observer()]},
        agent_name="summarized-trajectory-probe",
        user_prompt="Inspect the redirect target.",
        system_prompt="Verify the evidence.",
        trajectory_paths=(trajectory_path,),
        backend=None,
        model=model,
        tools=[lookup_evidence],
        response_format=PatchClaimProbeOutput,
        middleware=[
            SummarizationMiddleware(
                model=model,
                trigger=("messages", 3),
                keep=("messages", 1),
                summarizer=lambda _messages: (
                    "Earlier context inspected redirect evidence."
                ),
            )
        ],
    )
    assert [(call["scope"], call["sec_review_agent"]) for call in model_calls] == [
        ("unit", "summarized-trajectory-probe")
    ] * 2
    system, *messages = read_trajectory_messages(trajectory_path)
    assert system["role"] == "system"
    assert system["content"] == "Verify the evidence."
    message_ids = [message["id"] for message in messages]
    assert len(message_ids) == len(set(message_ids))
    assert [message["role"] for message in messages] == [
        "user",
        "assistant",
        "tool",
        "user",
        "assistant",
        "tool",
    ]
    assert messages[0]["content"] == "Inspect the redirect target."
    assert messages[3]["additional_kwargs"]["lc_source"] == "summarization"
    assert "Earlier context" in messages[3]["content"]


@pytest.mark.asyncio
async def test_patch_tool_calls_middleware_repairs_dangling_tool_call_history() -> None:
    model = RecordingToolCallingFakeMessagesListChatModel(
        responses=[AIMessage(content="done")]
    )
    agent = await build_agent_runtime_graph(
        agent_name="patch-history",
        backend=None,
        model=model,
        tools=[],
        system_prompt="Continue from the provided history.",
        middleware=[PatchToolCallsMiddleware()],
    )

    assert agent.name == "patch-history"
    await agent.ainvoke(
        {
            "messages": [
                HumanMessage("Start the task."),
                AIMessage(
                    content="",
                    tool_calls=[
                        {
                            "name": "lookup_evidence",
                            "args": {"query": "session"},
                            "id": "call_missing",
                        }
                    ],
                ),
                HumanMessage("Continue after the interrupted tool call."),
            ]
        }
    )

    first_model_batch = model.message_batches[0]
    patched_tool_messages = [
        message
        for message in first_model_batch
        if isinstance(message, ToolMessage) and message.tool_call_id == "call_missing"
    ]
    assert len(patched_tool_messages) == 1
    assert patched_tool_messages[0].name == "lookup_evidence"
    assert patched_tool_messages[0].tool_call_id == "call_missing"
    assert patched_tool_messages[0].status == "error"
    assert patched_tool_messages[0].content


@pytest.mark.asyncio
async def test_invalid_structured_arguments_recover_through_runtime(
    tmp_path: Path,
) -> None:
    """The streaming path must retain the failed turn and recover its result."""
    model = ToolCallingFakeMessagesListChatModel(
        responses=[
            AIMessage(
                content="",
                invalid_tool_calls=[
                    {
                        "name": "PatchClaimProbeOutput",
                        "args": "{",
                        "id": "invalid-output",
                        "error": "Invalid JSON",
                    }
                ],
            ),
            structured_tool_call_message(
                PatchClaimProbeOutput,
                {"status": "applied", "changed_files": [], "rationale": "fixed"},
            ),
        ]
    )
    trajectory_path = tmp_path / "trajectory.jsonl"
    result = await run_agent_runtime_graph(
        response_format=PatchClaimProbeOutput,
        model=model,
        backend=None,
        agent_name="fake-invalid-structured-response",
        system_prompt="Return the configured structured response.",
        user_prompt="Return a patch claim.",
        trajectory_paths=(trajectory_path,),
    )
    assert result.rationale == "fixed"
    messages = read_trajectory_messages(trajectory_path)
    assert any(message.get("invalid_tool_calls") for message in messages)

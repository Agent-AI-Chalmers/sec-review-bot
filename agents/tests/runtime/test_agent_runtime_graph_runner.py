from asyncio import CancelledError
from types import SimpleNamespace
from typing import Any
from unittest.mock import Mock

import pytest
import structlog
from langchain_core.callbacks import BaseCallbackHandler
from langchain_core.callbacks.manager import CallbackManager
from langchain_core.messages import HumanMessage
from langchain_core.runnables import RunnableConfig
from langgraph.errors import GraphInterrupt, ParentCommand
from langgraph.types import Command
from pydantic import BaseModel
from structlog.testing import capture_logs

from sec_review_agents.runtime.agent_runtime_graph import invoke_agent_runtime_graph
from sec_review_agents.runtime.trajectories import (
    read_trajectory_events,
    read_trajectory_messages,
)

pytestmark = pytest.mark.asyncio


class ProbeOutput(BaseModel):
    status: str


@pytest.fixture
def logs(monkeypatch):
    """Exercise diagnostics at every level without inheriting tracing credentials."""
    monkeypatch.delenv("LANGFUSE_PUBLIC_KEY", raising=False)
    monkeypatch.setattr(
        "sec_review_agents.observability.diagnostics.logger",
        structlog.wrap_logger(
            structlog.PrintLogger(),
            wrapper_class=structlog.make_filtering_bound_logger(0),
        ),
    )
    with capture_logs() as events:
        yield events


def _agent(*events: dict[str, Any], failure: BaseException | None = None) -> Mock:
    async def stream(*args, **kwargs):
        for event in events:
            yield event
        if failure is not None:
            raise failure

    agent = Mock()
    agent.astream_events.side_effect = stream
    return agent


def _update(**fields) -> dict[str, Any]:
    return {
        "event": "on_chain_stream",
        "run_id": "root",
        "parent_ids": [],
        "data": {"chunk": {"model": fields}},
    }


@pytest.mark.parametrize("callbacks", [True, False])
async def test_stream_merges_caller_config_and_records_the_local_trajectory(
    tmp_path, logs, monkeypatch, callbacks
):
    monkeypatch.setenv("AGENT_GRAPH_RECURSION_LIMIT", "3")
    path = tmp_path / "trajectory.jsonl"
    output = ProbeOutput(status="ok")
    agent = _agent(_update(structured_response=output))
    handler = BaseCallbackHandler()
    config: RunnableConfig = {"metadata": {"scope": "unit"}, "recursion_limit": 50}
    if callbacks:
        config["callbacks"] = CallbackManager([handler])

    result = await invoke_agent_runtime_graph(
        agent=agent,
        response_format=ProbeOutput,
        agent_name="test-agent",
        user_prompt="prompt",
        config=config,
        trajectory_paths=(path,),
    )
    assert result is output
    agent.astream_events.assert_called_once()
    args, kwargs = agent.astream_events.call_args
    [prompt] = args[0]["messages"]
    assert isinstance(prompt, HumanMessage) and prompt.content == "prompt"
    assert kwargs["stream_mode"] == "updates"
    assert kwargs["version"] == "v2"
    invocation = kwargs["config"]
    assert invocation["metadata"] == {"scope": "unit", "sec_review_agent": "test-agent"}
    assert invocation["recursion_limit"] == 3
    if callbacks:
        assert isinstance(invocation["callbacks"], CallbackManager)
        assert invocation["callbacks"].handlers == [handler]
    else:
        assert "callbacks" not in invocation
    started, succeeded = [
        event for event in logs if event["event"].startswith("agent_invoke_")
    ]
    assert started["event"] == "agent_invoke_started"
    assert started["tracing_enabled"] is False
    assert started["agent_name"] == succeeded["agent_name"] == "test-agent"
    assert succeeded["event"] == "agent_invoke_succeeded"
    assert succeeded["structured_response_type"] == "ProbeOutput"
    start, user, end = read_trajectory_events(path)
    assert start["event"] == "model_calls_start"
    assert user["agent"] == "test-agent"
    assert user["message"]["role"] == "user"
    assert user["message"]["content"] == "prompt"
    assert end["event"] == "model_calls_end" and end["status"] == "completed"


async def test_only_root_chain_updates_choose_the_final_response_and_conversation(
    tmp_path, logs
):
    path = tmp_path / "trajectory.jsonl"
    expected = ProbeOutput(status="final")
    root = _update(
        structured_response=expected,
        messages=[{"role": "assistant", "content": "root response"}],
    )
    # A graph update may contain a non-node entry alongside the model update.
    root["data"]["chunk"] = {"other": None, **root["data"]["chunk"]}
    noise = _update(
        structured_response=ProbeOutput(status="child"),
        messages=[{"role": "assistant", "content": "child response"}],
    )
    agent = _agent(
        _update(structured_response=ProbeOutput(status="early")),
        {**root, "data": {"chunk": "progress"}},
        root,
        {**noise, "run_id": "child", "parent_ids": ["root"]},
        {**noise, "event": "on_tool_stream"},
        _update(structured_response=None),
    )
    result = await invoke_agent_runtime_graph(
        agent=agent,
        response_format=ProbeOutput,
        agent_name="review",
        user_prompt="review this",
        trajectory_paths=(path,),
    )
    assert result is expected
    assert [m["content"] for m in read_trajectory_messages(path)] == [
        "review this",
        "root response",
    ]
    assistant = read_trajectory_events(path)[-2]
    assert assistant["agent"] == "review"
    assert assistant["run_id"] == "root"
    assert assistant["parent_ids"] == []


@pytest.mark.parametrize(
    ("kind", "error", "status", "level"),
    [
        ("on_chat_model_error", RuntimeError("private error"), "failed", "warning"),
        ("on_llm_error", RuntimeError("private error"), "failed", "warning"),
        ("on_tool_error", RuntimeError("private error"), "failed", "warning"),
        ("on_retriever_error", RuntimeError("private error"), "failed", "warning"),
        ("on_chain_error", RuntimeError("private error"), "failed", "debug"),
        ("on_chain_error", CancelledError("private error"), "cancelled", "info"),
        ("on_chain_error", GraphInterrupt(()), "interrupted", "info"),
        (
            "on_chain_error",
            ParentCommand(Command(graph=Command.PARENT, goto="finish")),
            "control_flow",
            "info",
        ),
    ],
)
async def test_execution_errors_are_diagnostic_without_replacing_the_result(
    kind, error, status, level, logs
) -> None:
    """Recovered child failures and control flow must not fail a successful invocation."""
    agent = _agent(
        {
            "event": kind,
            "run_id": "child-call",
            "parent_ids": ["graph-run", "child-node"],
            "name": "evidence_lookup",
            "data": {"error": error, "input": "private input"},
        },
        _update(structured_response=ProbeOutput(status="ok")),
    )
    result = await invoke_agent_runtime_graph(
        agent=agent,
        response_format=ProbeOutput,
        agent_name="test-agent",
        user_prompt="private prompt",
    )
    assert result == ProbeOutput(status="ok")
    errors = [entry for entry in logs if entry["event"] == "agent_execution_error"]
    assert errors == [
        {
            "event": "agent_execution_error",
            "log_level": level,
            "agent_name": "test-agent",
            "execution_event": kind,
            "run_id": "child-call",
            "parent_ids": ["graph-run", "child-node"],
            "run_name": "evidence_lookup",
            "status": status,
            "error_type": type(error).__name__,
        }
    ]


@pytest.mark.parametrize(
    ("error", "status"),
    [(RuntimeError("boom"), "failed"), (CancelledError(), "interrupted")],
)
async def test_incomplete_stream_flushes_pending_messages_and_reraises(
    tmp_path, logs, error, status
):
    agent = _agent(
        _update(
            messages=[
                {
                    "id": "partial-ai",
                    "role": "assistant",
                    "content": "Evidence collected.",
                }
            ]
        ),
        failure=error,
    )
    path = tmp_path / "trajectory.jsonl"
    with pytest.raises(type(error)) as caught:
        await invoke_agent_runtime_graph(
            agent=agent,
            response_format=ProbeOutput,
            agent_name="test-agent",
            user_prompt="prompt",
            trajectory_paths=(path,),
        )
    assert caught.value is error
    assert [message["content"] for message in read_trajectory_messages(path)] == [
        "prompt",
        "Evidence collected.",
    ]
    terminal = read_trajectory_events(path)[-1]
    assert terminal["event"] == "model_calls_end" and terminal["status"] == status
    failures = [event for event in logs if event["event"] == "agent_invoke_failed"]
    if status == "failed":
        [failure] = failures
        assert failure["agent_name"] == "test-agent"
        assert failure["exc_info"] is error
    else:
        assert failures == []


@pytest.mark.parametrize(
    ("output", "error", "match"),
    [
        (None, RuntimeError, "without structured_response"),
        ({"status": "ok"}, TypeError, "Expected ProbeOutput.*dict"),
    ],
)
async def test_prose_and_unvalidated_output_fail_the_invocation(
    logs, output, error, match
):
    agent = _agent(
        _update(
            messages=[{"role": "assistant", "content": "prose"}],
            structured_response=output,
        )
    )
    with pytest.raises(error, match=match) as caught:
        await invoke_agent_runtime_graph(
            agent=agent,
            response_format=ProbeOutput,
            agent_name="test-agent",
            user_prompt="prompt",
        )
    agent.astream_events.assert_called_once()
    [failure] = [event for event in logs if event["event"] == "agent_invoke_failed"]
    assert failure["exc_info"] is caught.value


async def test_trajectory_messages_cover_message_dump_fields(tmp_path, logs):
    message: dict[str, Any] = {
        "id": "msg-1",
        "role": "assistant",
        "name": "assistant",
        "content": "hello",
        "additional_kwargs": {"k": "v"},
        "response_metadata": {"finish_reason": "stop"},
        "tool_calls": [{"name": "tool"}],
        "invalid_tool_calls": [],
        "tool_call_chunks": [],
        "usage_metadata": {"input_tokens": 1, "output_tokens": 2},
    }
    agent = _agent(
        _update(
            messages=[SimpleNamespace(type="ai", **message)],
            structured_response=ProbeOutput(status="ok"),
        )
    )
    path = tmp_path / "trajectory.jsonl"
    await invoke_agent_runtime_graph(
        agent=agent,
        response_format=ProbeOutput,
        agent_name="test-agent",
        user_prompt="prompt",
        trajectory_paths=(path,),
    )
    user, assistant = read_trajectory_messages(path)
    assert user["role"] == "user"
    usage = assistant.pop("usage_metadata")
    assert usage["total_tokens"] == 3
    assert usage.items() >= message.pop("usage_metadata").items()
    assert assistant == message


async def test_model_response_is_preserved_without_serialization(logs) -> None:
    """Discovery consumers need the original model and its nested locations."""
    from sec_review_agents.agents.discovery.model import DiscoveryOutput

    output = DiscoveryOutput.model_validate(
        {
            "candidates": [
                {
                    "category": "injection",
                    "description": "Untrusted query",
                    "locations": [{"file": "app.py", "label": "query", "line": 2}],
                    "evidence": ["execute(query)"],
                }
            ]
        }
    )
    agent = _agent(_update(structured_response=output))
    result = await invoke_agent_runtime_graph(
        agent=agent,
        response_format=DiscoveryOutput,
        agent_name="model-probe",
        user_prompt="probe",
    )
    assert result is output
    assert result.candidates[0].locations[0].line == 2


@pytest.mark.parametrize("target", [30, 101])
@pytest.mark.parametrize(
    ("explicit", "max_steps", "caller_limit", "expected"),
    [
        (None, None, None, None),
        (None, None, 25, 25),
        (None, "20", 25, 48),
        ("40", "20", 25, 40),
    ],
)
async def test_real_graph_event_stream_preserves_recursion_budget(
    monkeypatch, logs, explicit, max_steps, caller_limit, expected, target
):
    """Event streaming must not inject Core's 25-step default into LangGraph."""
    from typing import TypedDict

    from langgraph.errors import GraphRecursionError
    from langgraph.graph import END, START, StateGraph

    class State(TypedDict, total=False):
        count: int
        structured_response: ProbeOutput

    def step(state: State) -> State:
        count = state.get("count", 0) + 1
        return {"count": count, "structured_response": ProbeOutput(status="ok")}

    # ty cannot match TypedDict metadata to LangGraph's state protocol.
    graph = StateGraph(State)  # ty: ignore[invalid-argument-type]
    graph.add_node("step", step)
    graph.add_edge(START, "step")
    graph.add_conditional_edges(
        "step", lambda state: END if state["count"] >= target else "step"
    )
    agent = graph.compile()
    for key, value in {
        "AGENT_GRAPH_RECURSION_LIMIT": explicit,
        "AGENT_GRAPH_MAX_STEPS": max_steps,
        "AGENT_GRAPH_RECURSION_BUFFER": "8",
    }.items():
        if value is None:
            monkeypatch.delenv(key, raising=False)
        else:
            monkeypatch.setenv(key, value)
    config = {} if caller_limit is None else {"recursion_limit": caller_limit}
    kwargs: dict[str, Any] = {
        "agent": agent,
        "response_format": ProbeOutput,
        "agent_name": "budget-probe",
        "user_prompt": "probe",
        "config": config,
    }
    limit = 100 if expected is None else expected
    if target > limit:
        with pytest.raises(GraphRecursionError):
            await invoke_agent_runtime_graph(**kwargs)
    else:
        assert await invoke_agent_runtime_graph(**kwargs) == ProbeOutput(status="ok")
    [started] = [event for event in logs if event["event"] == "agent_invoke_started"]
    assert started["recursion_limit"] == limit

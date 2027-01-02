import asyncio
import json
from pathlib import Path
from unittest.mock import Mock

import pytest
from langchain_core.messages import (
    AIMessage,
    AIMessageChunk,
    HumanMessage,
    RemoveMessage,
    SystemMessage,
    ToolCallChunk,
    ToolMessageChunk,
    message_chunk_to_message,
)
from langgraph.types import Command
from pydantic import BaseModel

from sec_review_agents.runtime.agent_runtime_graph import invoke_agent_runtime_graph
from sec_review_agents.runtime.trajectories import (
    TrajectoryWriter,
    parse_trajectory_jsonl,
    read_trajectory_events,
    read_trajectory_messages,
)


class _ImmutableMessage:
    __slots__ = ("content", "type")

    def __init__(self, content: str) -> None:
        self.type = "human"
        self.content = content


@pytest.mark.parametrize("as_dict", [False, True])
def test_writer_appends_the_same_conversation_and_provenance_to_both_paths(
    tmp_path, as_dict
):
    primary = tmp_path / "run" / "stage" / "trajectory.jsonl"
    archive = tmp_path / "trajectories" / "0001-analyzer-initial.jsonl"
    archive.parent.mkdir()
    archive.write_text("stale")
    writer = TrajectoryWriter((primary, archive), agent="reviewer")
    response = AIMessageChunk(
        content=[{"type": "text", "text": "確認"}],
        id="answer",
        name="model",
        additional_kwargs={"lc_source": "summarization"},
        response_metadata={"model_name": "local"},
        tool_call_chunks=[
            ToolCallChunk(
                name="read", args="{}", id="call", index=0, type="tool_call_chunk"
            ),
            ToolCallChunk(
                name="bad", args="?", id="broken", index=1, type="tool_call_chunk"
            ),
        ],
        usage_metadata={"input_tokens": 2, "output_tokens": 3, "total_tokens": 5},
    )
    tool = ToolMessageChunk(
        id="result",
        content="tool output",
        tool_call_id="call",
        name="read",
        status="error",
        artifact={"stderr": "failure detail"},
    )
    messages = [
        SystemMessage(content="System"),
        HumanMessage(content="User"),
        response,
        tool,
    ]
    if as_dict:
        messages = [message_chunk_to_message(m).model_dump() for m in messages]
    writer.write_messages(messages[:2])
    writer.write_messages([RemoveMessage(id="older-turn"), *messages[:3]])
    output = Command(update={"messages": [messages[3]]}) if as_dict else messages[3]
    writer.write_execution_event(
        {
            "event": "on_tool_end",
            "run_id": "tool-run",
            "metadata": {"lc_agent_name": "reviewer"},
            "data": {"output": output},
        }
    )
    assert primary.read_bytes() == archive.read_bytes()
    events = read_trajectory_events(archive)
    assert [(e["seq"], e["event"], e["agent"], e["source"]) for e in events] == [
        (1, "message", "reviewer", None),
        (2, "message", "reviewer", None),
        (3, "message", "reviewer", "summarization"),
        (4, "message", "reviewer", None),
    ]
    assert events[-1]["run_id"] == "tool-run"
    system, user, answer, result = read_trajectory_messages(primary)
    assert [(m["role"], m["content"]) for m in (system, user)] == [
        ("system", "System"),
        ("user", "User"),
    ]
    assert answer == {
        "role": "assistant",
        "id": "answer",
        "content": response.content,
        "name": "model",
        "additional_kwargs": {"lc_source": "summarization"},
        "response_metadata": {"model_name": "local"},
        "tool_calls": response.tool_calls,
        "invalid_tool_calls": response.invalid_tool_calls,
        "tool_call_chunks": [] if as_dict else response.tool_call_chunks,
        "usage_metadata": {
            "input_tokens": 2,
            "output_tokens": 3,
            "total_tokens": 5,
            "cache_read_input_tokens": None,
            "cache_creation_input_tokens": None,
            "reasoning_tokens": None,
        },
    }
    assert result["role"] == "tool"
    assert result["content"] == "tool output"
    assert result["tool_call_id"] == answer["tool_calls"][0]["id"] == "call"
    assert result["status"] == "error"
    assert result["artifact"] == {"stderr": "failure detail"}


@pytest.mark.parametrize("as_dict", [False, True])
def test_writer_assigns_an_id_before_deduplicating(tmp_path, as_dict):
    writer = TrajectoryWriter((tmp_path / "trajectory.jsonl",))
    message = (
        {"role": "user", "content": "same", "id": ""}
        if as_dict
        else HumanMessage(content="same", id="")
    )
    writer.write_messages([message])
    writer.write_messages([message])
    assigned = message["id"] if isinstance(message, dict) else message.id
    assert isinstance(assigned, str) and assigned
    assert [m["id"] for m in read_trajectory_messages(writer.path)] == [assigned]


def test_immutable_messages_deduplicate_by_identity(tmp_path):
    writer = TrajectoryWriter((tmp_path / "trajectory.jsonl",))
    first = _ImmutableMessage("same")
    second = _ImmutableMessage("same")
    writer.write_messages([first])
    writer.write_messages([second, first])
    left, right = read_trajectory_messages(writer.path)
    assert left["id"] != right["id"]
    assert left["content"] == right["content"] == "same"


def test_parallel_branches_wait_for_their_own_effective_system(tmp_path):
    """An early sibling graph input must not leak ahead of its system message."""
    path = tmp_path / "trajectory.jsonl"
    writer = TrajectoryWriter((path,))
    writer.write_event("model_calls_start")
    for branch in ("right", "left"):
        human = HumanMessage(content=f"Inspect {branch}.")
        writer.write_execution_event(
            {
                "event": "on_chain_start",
                "run_id": f"{branch}-graph",
                "parent_ids": ["root", f"dispatch-{branch}"],
                "data": {"input": {"messages": [human]}},
            }
        )
    expected = []
    for branch in ("left", "right"):
        messages = [
            SystemMessage(content=f"System for {branch}."),
            HumanMessage(content="Continue"),
        ]
        run = f"{branch}-model"
        writer.write_execution_event(
            {
                "event": "on_chat_model_start",
                "run_id": run,
                "parent_ids": [
                    "root",
                    f"dispatch-{branch}",
                    f"{branch}-graph",
                    "model-node",
                ],
                "data": {"input": {"messages": [messages]}},
            }
        )
        expected.extend(
            [
                (run, f"System for {branch}."),
                (f"{branch}-graph", f"Inspect {branch}."),
                (run, "Continue"),
            ]
        )
        assert [
            (e["run_id"], e["message"]["content"])
            for e in read_trajectory_events(path)
            if e["event"] == "message"
        ] == expected
    writer.flush_pending_messages()
    assert len(read_trajectory_messages(path)) == len(expected)


def test_pre_model_failure_can_flush_deferred_input_without_inventing_system(tmp_path):
    path = tmp_path / "trajectory.jsonl"
    writer = TrajectoryWriter((path,))
    human = HumanMessage(content="Review the endpoint.")
    writer.defer_messages([human, RemoveMessage(id="absent")], agent="reviewer")
    writer.defer_messages([human])
    assert read_trajectory_messages(path) == []
    writer.flush_pending_messages()
    (event,) = read_trajectory_events(path)
    assert event["agent"] == "reviewer"
    assert event["message"]["content"] == "Review the endpoint."


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel", [False, True], ids=["success", "cancel"])
async def test_exit_before_first_model_call_preserves_only_the_supplied_input(
    tmp_path, cancel
):
    class Output(BaseModel):
        ok: bool

    entered = asyncio.Event()

    async def events(payload, **kwargs):
        if cancel:
            yield {
                "event": "on_chain_start",
                "run_id": "root",
                "parent_ids": [],
                "data": {"input": payload},
            }
            entered.set()
            await asyncio.Event().wait()
        yield {
            "event": "on_chain_stream",
            "parent_ids": [],
            "data": {"chunk": {"model": {"structured_response": Output(ok=True)}}},
        }

    path = tmp_path / "trajectory.jsonl"
    async with asyncio.TaskGroup() as group:
        task = group.create_task(
            invoke_agent_runtime_graph(
                agent=Mock(astream_events=events),
                response_format=Output,
                agent_name="reviewer",
                user_prompt="Review the endpoint.",
                trajectory_paths=(path,),
            )
        )
        if cancel:
            await asyncio.wait_for(entered.wait(), timeout=5)
            task.cancel()
    assert task.cancelled() is cancel
    start, message, end = read_trajectory_events(path)
    assert [start["event"], message["event"], end["event"]] == [
        "model_calls_start",
        "message",
        "model_calls_end",
    ]
    assert message["message"]["role"] == "user"
    assert message["message"]["content"] == "Review the endpoint."
    assert end["status"] == ("interrupted" if cancel else "completed")


def test_trajectory_producer_writes_canonical_roles_and_provenance(tmp_path):
    writer = TrajectoryWriter((tmp_path / "trajectory.jsonl",), agent="parent")
    context = {
        "run_id": "child-model",
        "parent_ids": ["root", "delegation"],
        "name": "summary request",
        "metadata": {
            "lc_agent_name": "child",
            "lc_source": "summarization",
            "sec_review_agent": "parent",
        },
    }
    writer.write_event("model_calls_start")
    writer.write_execution_event(
        {
            "event": "on_chain_end",
            "run_id": "root",
            "data": {
                "output": {
                    "messages": [HumanMessage(content="Continue the conversation")]
                }
            },
        }
    )
    writer.write_execution_event(
        {**context, "event": "on_chat_model_start", "data": {"input": {}}}
    )
    writer.write_execution_event(
        {
            **context,
            "event": "on_chat_model_end",
            "data": {
                "output": AIMessage(
                    content="summary",
                    id="reply",
                    additional_kwargs={"lc_source": "fallback"},
                )
            },
        }
    )
    _, start, response, end = read_trajectory_events(writer.path)
    assert [start["event"], response["event"], end["event"]] == [
        "model_call_start",
        "message",
        "model_call_end",
    ]
    for event in (start, response, end):
        assert {key: event[key] for key in context} == context
        assert (event["agent"], event["source"], event["call_id"]) == (
            "child",
            "summarization",
            "child-model",
        )
    assert response["message"]["role"] == "assistant"
    assert "type" not in response["message"]
    assert response["message"]["id"] == end["message_id"] == "reply"
    # Summary calls must leave deferred inputs for the continuing conversation.
    writer.flush_pending_messages()
    last = read_trajectory_events(writer.path)[-1]
    assert (last["run_id"], last["message"]["content"]) == (
        "root",
        "Continue the conversation",
    )


def test_system_deduplication_is_scoped_to_a_known_branch_and_origin(tmp_path):
    writer = TrajectoryWriter((tmp_path / "systems.jsonl",), agent="a")
    # Moving to a new model turn alone does not start another conversation.
    turns = [
        (["root"], "a", None, "A"),
        (["root"], "a", None, "A"),
        (["root", "left", "t1"], "a", None, "A"),
        (["root", "right", "t2"], "a", None, "A"),
        (["root", "left", "t3"], "a", "summarization", "A"),
        (["root", "left", "t4"], "b", None, "A"),
        (["root", "left", "t5"], "a", None, "B"),
        (["root", "left", "t6"], "a", None, "A"),
    ]
    for parents, agent, source, content in turns:
        writer.write_messages(
            [SystemMessage(content=content)],
            agent=agent,
            source=source,
            parent_ids=parents,
        )
        if parents[-1] == "t1":
            writer.write_messages(
                [SystemMessage(content=content)], parent_ids=["root", "left", "t2"]
            )
    assert [
        (e["parent_ids"], e["agent"], e["source"], e["message"]["content"])
        for e in read_trajectory_events(writer.path)
    ] == turns


def test_writer_rejects_invalid_records_before_appending_to_any_copy(tmp_path):
    paths = (tmp_path / "a.jsonl", tmp_path / "b.jsonl")
    writer = TrajectoryWriter(paths)
    writer.write_event("model_calls_start")
    initial = paths[0].read_bytes()
    with pytest.raises(ValueError):
        writer.write_event("model_call_start", call_id="")
    with pytest.raises(ValueError):
        writer.write_event(
            "model_call_start", call_id="call", metadata={"duration": float("nan")}
        )
    assert all(path.read_bytes() == initial for path in paths)


def test_partial_recordings_allow_gaps_but_reject_inconsistent_call_relationships():
    opened = {"event": "model_calls_start"}
    call = {"event": "model_call_start", "call_id": "a"}
    other = {**call, "call_id": "b"}
    reply = {
        "event": "message",
        "call_id": "a",
        "message": {"id": "m", "role": "assistant", "content": "ok"},
    }
    end = {"event": "model_call_end", "call_id": "a", "message_id": "m"}
    closed = {"event": "model_calls_end", "status": "interrupted"}

    def read(*events):
        lines = [
            json.dumps({"seq": 2 * i, **event}) for i, event in enumerate(events, 1)
        ]
        return parse_trajectory_jsonl("\n \n".join(lines))

    assert [e["seq"] for e in read(opened, call, reply)] == [2, 4, 6]
    assert len(read(opened, call, other, reply, end, closed)) == 6
    for invalid in [
        (closed,),
        (opened, opened),
        (opened, closed, call),
        (opened, call, call),
        (opened, reply),
        (opened, call, end),
        (opened, call, other, reply, {**end, "call_id": "b"}),
        (opened, call, reply, end, end),
    ]:
        with pytest.raises(ValueError):
            read(*invalid)


@pytest.mark.parametrize("separator", ["\u0085", "\u2028", "\u2029"])
def test_trajectory_round_trip_preserves_unicode_separators(
    tmp_path: Path, separator: str
) -> None:
    """Tool output may contain Unicode separators without starting a JSONL record."""
    path = tmp_path / "trajectory.jsonl"
    writer = TrajectoryWriter((path,))
    content = f"before{separator}after"
    writer.write_messages([HumanMessage(content=content)])
    writer.write_messages([HumanMessage(content="next", id="msg-2")])

    assert [message["content"] for message in read_trajectory_messages(path)] == [
        content,
        "next",
    ]


@pytest.mark.parametrize("newline", ["\n", "\r\n"])
@pytest.mark.parametrize("trailing_newline", [False, True])
def test_trajectory_record_delimiters(newline: str, trailing_newline: bool) -> None:
    records = [
        {
            "seq": index,
            "event": "message",
            "message": {
                "id": f"m{index}",
                "role": "user",
                "content": "a\u0085b\u2028c\u2029d",
            },
        }
        for index in (1, 2)
    ]
    content = newline.join(json.dumps(record, ensure_ascii=False) for record in records)
    if trailing_newline:
        content += newline
    assert parse_trajectory_jsonl(content) == records

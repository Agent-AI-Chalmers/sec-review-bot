import json
import random
import sys

import pytest
from langchain.agents import create_agent
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from pydantic import BaseModel

from sec_review_agents.runtime.structured_response_middleware import (
    MissingStructuredResponseMiddleware,
    missing_structured_response_max_retries,
)
from tests.runtime.fake_chat_models import (
    RecordingToolCallingFakeMessagesListChatModel,
    structured_tool_call_message,
)


class Answer(BaseModel):
    value: str


def lookup_evidence(query: str) -> str:
    """Look up evidence for a test query."""
    return f"evidence for {query}"


def rejected(arguments: str | None) -> AIMessage:
    return AIMessage(
        content="",
        invalid_tool_calls=[{"name": "Answer", "args": arguments, "id": "bad"}],
    )


def agent_for(
    *turns: AIMessage,
    with_tool: bool = False,
    middleware: MissingStructuredResponseMiddleware | None = None,
):
    model = RecordingToolCallingFakeMessagesListChatModel(
        responses=[*turns, structured_tool_call_message(Answer, {"value": "fixed"})]
    )
    agent = create_agent(
        model=model,
        tools=[lookup_evidence] if with_tool else [],
        response_format=Answer,
        middleware=[middleware or MissingStructuredResponseMiddleware()],
    )
    return agent, model


def request():
    return {"messages": [HumanMessage("Return the result.")]}


def correction_after(
    model: RecordingToolCallingFakeMessagesListChatModel, turn: AIMessage
):
    first, second = model.message_batches
    assert first[-1].content == "Return the result."
    # LangChain may insert ToolMessages for rejected calls before the correction.
    (original,) = [message for message in second if isinstance(message, AIMessage)]
    correction = second[-1]
    assert original.content == turn.content
    assert original.invalid_tool_calls == turn.invalid_tool_calls
    assert isinstance(correction, HumanMessage)
    assert isinstance(correction.content, str)
    return correction.content


def diagnostics(feedback: str):
    return [json.loads(line) for line in feedback.splitlines() if line.startswith("{")]


def test_terminal_prose_uses_the_configured_correction_in_the_same_invocation():
    turn = AIMessage(content="prose only")
    middleware = MissingStructuredResponseMiddleware(
        retry_prompt="Send the answer as data."
    )
    agent, model = agent_for(turn, with_tool=True, middleware=middleware)
    assert agent.invoke(request())["structured_response"] == Answer(value="fixed")
    assert correction_after(model, turn) == "Send the answer as data."


def test_rejected_arguments_do_not_skip_a_valid_tool_call():
    turn = AIMessage(
        content="",
        tool_calls=[
            {"name": "lookup_evidence", "args": {"query": "session"}, "id": "lookup"}
        ],
        invalid_tool_calls=rejected("{").invalid_tool_calls,
    )
    agent, model = agent_for(turn, with_tool=True)
    assert agent.invoke(request())["structured_response"] == Answer(value="fixed")
    _, second = model.message_batches
    result = second[-1]
    assert isinstance(result, ToolMessage)
    assert (result.tool_call_id, result.content) == ("lookup", "evidence for session")


def test_configured_budget_defaults_to_two_and_allows_disabling_retries(monkeypatch):
    key = "AGENT_MISSING_STRUCTURED_RESPONSE_MAX_RETRIES"
    monkeypatch.delenv(key, raising=False)
    assert missing_structured_response_max_retries() == 2
    monkeypatch.setenv(key, "0")
    assert missing_structured_response_max_retries() == 0
    monkeypatch.setenv(key, "-1")
    with pytest.raises(ValueError, match=key):
        missing_structured_response_max_retries()


@pytest.mark.parametrize("limit", [0, 1, 2])
def test_missing_response_exhausts_the_budget_before_a_later_valid_answer(limit):
    agent, model = agent_for(
        *(rejected("{") for _ in range(limit + 1)),
        middleware=MissingStructuredResponseMiddleware(max_retries=limit),
    )
    with pytest.raises(RuntimeError):
        agent.invoke(request())
    assert len(model.message_batches) == limit + 1


@pytest.mark.asyncio
@pytest.mark.parametrize("asynchronous", [False, True], ids=["invoke", "ainvoke"])
async def test_prose_and_invalid_calls_share_the_default_budget(asynchronous):
    agent, model = agent_for(rejected("{"), AIMessage(content="prose"), rejected("["))
    with pytest.raises(RuntimeError):
        if asynchronous:
            await agent.ainvoke(request())
        else:
            agent.invoke(request())
    assert len(model.message_batches) == 3


def assert_syntax_diagnostic(detail, arguments: str, error: json.JSONDecodeError):
    assert (detail["error"], detail["line"], detail["column"], detail["offset"]) == (
        error.msg,
        error.lineno,
        error.colno,
        error.pos,
    )
    start = max(0, error.pos - 80)
    assert detail["context_start"] == start
    assert detail["context"] == arguments[start : error.pos + 80]


@pytest.mark.asyncio
@pytest.mark.parametrize("asynchronous", [False, True], ids=["invoke", "ainvoke"])
@pytest.mark.parametrize(
    "arguments",
    [
        None,
        "",
        '{"a": "unescaped "quote""}',
        '{"a": "truncated',
        '{"a": 1',
        '{\n  "正文": "bad \\q"\n}',
        '{"a":"' + "x" * 100 + "\u2028" + "\\q" + "y" * 100,
        "!" + "x" * 10000,
        '{"a":"' + "😀" * 10000,
        "[]",
        '"text"',
        "42",
        "null",
        '{"value":"valid JSON"}',
        "[" * 2000,
        pytest.param(
            '{"a":' + "1" * (sys.get_int_max_str_digits() + 1) + "}",
            marks=pytest.mark.skipif(
                sys.get_int_max_str_digits() == 0,
                reason="Python integer conversion limit is disabled",
            ),
        ),
    ],
    ids=[
        "missing",
        "empty",
        "quote",
        "truncated-string",
        "missing-brace",
        "multiline-unicode",
        "middle-with-line-separator",
        "at-start",
        "at-end",
        "array",
        "string",
        "number",
        "null",
        "rejected-object",
        "deep-nesting",
        "integer-limit",
    ],
)
async def test_next_request_retains_arguments_and_reports_the_parse_failure(
    arguments, asynchronous
):
    turn = rejected(arguments)
    original = [dict(call) for call in turn.invalid_tool_calls]
    agent, model = agent_for(turn)
    result = await agent.ainvoke(request()) if asynchronous else agent.invoke(request())
    assert result["structured_response"] == Answer(value="fixed")
    feedback = correction_after(model, turn)
    assert turn.invalid_tool_calls == original
    assert len(feedback) < 2500
    (detail,) = diagnostics(feedback)
    assert detail["tool"] == "Answer"
    assert detail["error"]
    if arguments is None:
        assert "context" not in detail
        return
    try:
        value = json.loads(arguments)
    except json.JSONDecodeError as error:
        assert_syntax_diagnostic(detail, arguments, error)
    except RecursionError:
        assert "context" not in detail
    except ValueError as error:
        assert str(error)[:300] in detail["error"]
        assert "context" not in detail
    else:
        assert "context" not in detail
        assert (
            "tool parser" if isinstance(value, dict) else type(value).__name__
        ) in detail["error"]


@pytest.mark.parametrize("count", [1, 3, 4, 30])
def test_long_rejected_calls_have_bounded_feedback_even_with_other_tools(count):
    """A correction cannot repeat all the payloads or consume the entire context."""
    names = [f"tool-{i}-" + "n" * 1000 for i in range(count)]
    turn = AIMessage(
        content="",
        invalid_tool_calls=[
            {"name": name, "id": str(i), "args": '{"a":"' + "😀" * 10000}
            for i, name in enumerate(names)
        ],
    )
    agent, model = agent_for(turn, with_tool=True)
    assert agent.invoke(request())["structured_response"] == Answer(value="fixed")
    feedback = correction_after(model, turn)
    assert [item["tool"] for item in diagnostics(feedback)] == [
        name[:100] for name in names[:3]
    ]
    counts = [
        int(line.split()[0])
        for line in feedback.splitlines()
        if line.strip() and line.split()[0].isdigit()
    ]
    assert counts == ([count - 3] if count > 3 else [])
    assert len(feedback) < 7000


def test_seeded_damage_reports_the_original_character_window():
    """Truncation or a trailing character makes every generated payload invalid."""
    rng = random.Random(731)
    for index in range(40):
        text = "".join(rng.choices('abc😀\n"\\', k=rng.randrange(1, 300)))
        valid = json.dumps({"evidence": text}, ensure_ascii=False)
        damaged = valid[: rng.randrange(1, len(valid))] if index % 2 else valid + "!"
        with pytest.raises(json.JSONDecodeError) as error:
            json.loads(damaged)
        turn = rejected(damaged)
        agent, model = agent_for(turn, with_tool=True)
        assert agent.invoke(request())["structured_response"] == Answer(value="fixed")
        (detail,) = diagnostics(correction_after(model, turn))
        assert turn.invalid_tool_calls[0]["args"] == damaged
        assert_syntax_diagnostic(detail, damaged, error.value)

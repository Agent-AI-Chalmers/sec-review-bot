"""Normalize at the producer boundary rather than guessing in trajectory readers."""

import pytest
from jsonschema import Draft202012Validator
from langchain_core.messages import AIMessage, HumanMessage

from sec_review_agents.runtime.token_usage import (
    MAX_TOKEN_COUNT,
    TokenUsageTotals,
    message_token_usage,
    normalize_langchain_usage,
    normalize_provider_usage,
    validate_token_usage,
)
from sec_review_agents.runtime.trajectories import (
    TrajectoryWriter,
    read_trajectory_events,
    read_trajectory_messages,
    validate_trajectory_event,
)
from tests.contract_fixtures import (
    token_usage_fixture,
    token_usage_schema,
    trajectory_record_validator,
)


@pytest.mark.parametrize(
    "case", token_usage_fixture("manifest.json")["cases"], ids=lambda case: case["name"]
)
def test_token_usage_contract(case):
    """Only the trajectory wrapper permits an absent usage object."""
    usage = case["usage"]
    expected = case["expect"]
    schema = token_usage_schema()
    Draft202012Validator.check_schema(schema)
    assert Draft202012Validator(schema).is_valid(usage) == (expected != "reject_shape")
    if expected == "accept":
        validate_token_usage(usage)
    else:
        with pytest.raises(ValueError):
            validate_token_usage(usage)
    event = {
        "seq": 1,
        "event": "message",
        "message": {
            "id": "m",
            "role": "assistant",
            "content": "",
            "usage_metadata": usage,
        },
    }
    assert trajectory_record_validator().is_valid(event) == (
        usage is None or expected != "reject_shape"
    )
    if usage is None or expected == "accept":
        validate_trajectory_event(event)
    else:
        with pytest.raises(ValueError):
            validate_trajectory_event(event)


# Use independent totals so adding the subsets to an inclusive count fails.
INCLUSIVE = {
    "input_tokens": 10,
    "output_tokens": 5,
    "total_tokens": 15,
    "cache_read_input_tokens": None,
    "cache_creation_input_tokens": None,
    "reasoning_tokens": None,
}


def test_missing_details_leave_the_subsets_unknown(tmp_path):
    raw = {
        "input_tokens": 10,
        "output_tokens": 5,
        "input_token_details": {},
        "output_token_details": {},
    }
    path = tmp_path / "trajectory.jsonl"
    TrajectoryWriter((path,)).write_messages(
        [{"role": "assistant", "content": "answer", "usage_metadata": raw}]
    )
    assert read_trajectory_messages(path)[0]["usage_metadata"] == INCLUSIVE


@pytest.mark.parametrize("thinking", [None, 0, 2])
def test_anthropic_cache_buckets_are_added_once(thinking):
    raw: dict[str, object] = {
        "input_tokens": 6,
        "output_tokens": 5,
        "cache_read_input_tokens": 3,
        "cache_creation_input_tokens": 1,
    }
    if thinking is not None:
        raw["output_tokens_details"] = {"thinking_tokens": thinking}
    assert normalize_provider_usage(raw) == {
        **INCLUSIVE,
        "cache_read_input_tokens": 3,
        "cache_creation_input_tokens": 1,
        "reasoning_tokens": thinking,
    }


@pytest.mark.parametrize(
    "details,expected",
    [
        ({"cache_creation": 4}, 4),
        ({"cache_creation": 0, "ephemeral_5m_input_tokens": 4}, 4),
        ({"cache_creation": 0, "ephemeral_1h_input_tokens": 3}, 3),
        (
            {
                "cache_creation": 0,
                "ephemeral_5m_input_tokens": 4,
                "ephemeral_1h_input_tokens": 3,
            },
            7,
        ),
        ({"cache_creation": 2, "ephemeral_5m_input_tokens": 4}, 6),
        ({"ephemeral_5m_input_tokens": 0, "ephemeral_1h_input_tokens": 0}, 0),
        ({}, None),
    ],
)
def test_langchain_cache_creation_includes_ttl_buckets(details, expected):
    """LangChain splits Anthropic cache writes into disjoint TTL buckets."""
    usage = normalize_langchain_usage(
        {
            "input_tokens": 20,
            "output_tokens": 5,
            "input_token_details": details,
        }
    )
    assert usage is not None
    assert usage["cache_creation_input_tokens"] == expected
    assert usage["input_tokens"] == 20
    assert usage["total_tokens"] == 25


@pytest.mark.parametrize(
    "input_key,output_key",
    [("prompt_tokens", "completion_tokens"), ("input_tokens", "output_tokens")],
)
@pytest.mark.parametrize("reasoning", [0, 2])
def test_openai_subsets_are_included_in_the_reported_counts(
    input_key, output_key, reasoning
):
    raw = {
        input_key: 10,
        output_key: 5,
        f"{input_key}_details": {"cached_tokens": 3, "cache_write_tokens": 2},
        f"{output_key}_details": {"reasoning_tokens": reasoning},
    }
    assert message_token_usage({"response_metadata": {"usage": raw}}) == {
        **INCLUSIVE,
        "cache_read_input_tokens": 3,
        "cache_creation_input_tokens": 2,
        "reasoning_tokens": reasoning,
    }


@pytest.mark.parametrize(
    "partial,field",
    [
        ({"prompt_tokens": 2}, "input_tokens"),
        ({"completion_tokens": 2}, "output_tokens"),
        ({"prompt_tokens_details": {"cached_tokens": 2}}, "cache_read_input_tokens"),
        (
            {"input_tokens_details": {"cache_write_tokens": 2}},
            "cache_creation_input_tokens",
        ),
        ({"completion_tokens_details": {"reasoning_tokens": 2}}, "reasoning_tokens"),
        ({"output_tokens_details": {"reasoning_tokens": 2}}, "reasoning_tokens"),
        ({"cache_read_input_tokens": 2}, "cache_read_input_tokens"),
    ],
)
@pytest.mark.filterwarnings("error:trajectory_source_total_mismatch")
def test_partial_usage_preserves_only_reported_counts(partial, field):
    """No ordinary input or output can be inferred from the total or a subset."""
    raw = {**partial, "total_tokens": 12}
    assert message_token_usage({"response_metadata": {"usage": raw}}) == {
        **dict.fromkeys(INCLUSIVE),
        field: 2,
    }


@pytest.mark.parametrize(
    "details,field,expected",
    [
        ({"input_token_details": {"cache_read": 4}}, "cache_read_input_tokens", 4),
        ({"output_token_details": {"reasoning": 2}}, "reasoning_tokens", 2),
    ],
)
def test_response_metadata_preserves_one_sided_langchain_details(
    details, field, expected
):
    raw = {"input_tokens": 10, "output_tokens": 3, **details}
    usage = message_token_usage({"response_metadata": {"token_usage": raw}})

    assert usage is not None
    assert usage[field] == expected
    assert usage["total_tokens"] == 13


@pytest.mark.parametrize("tier", ["", "flex_", "priority_"])
@pytest.mark.parametrize("count", [3, 0])
def test_service_tier_subsets_survive_trajectory_recording(tier, count, tmp_path):
    path = tmp_path / "trajectory.jsonl"
    raw = {
        "input_tokens": 10,
        "output_tokens": 5,
        "input_token_details": {
            f"{tier}cache_read": count,
            f"{tier}cache_creation": count,
        },
        "output_token_details": {f"{tier}reasoning": count},
    }
    TrajectoryWriter((path,)).write_messages(
        [{"role": "assistant", "content": "answer", "usage_metadata": raw}]
    )
    assert read_trajectory_messages(path)[0]["usage_metadata"] == {
        **INCLUSIVE,
        "cache_read_input_tokens": count,
        "cache_creation_input_tokens": count,
        "reasoning_tokens": count,
    }


def test_langchain_aggregated_service_tier_buckets_are_added_once():
    """Combined messages can retain disjoint detail counts from multiple tiers."""
    usage = normalize_langchain_usage(
        {
            "input_tokens": 30,
            "output_tokens": 20,
            "input_token_details": {
                "cache_read": 1,
                "flex_cache_read": 2,
                "priority_cache_read": 3,
                "flex_cache_creation": 4,
                "priority_cache_creation": 5,
                "flex": 10,
                "priority": 10,
            },
            "output_token_details": {
                "reasoning": 2,
                "flex_reasoning": 3,
                "priority_reasoning": 4,
                "flex": 6,
                "priority": 5,
            },
        }
    )
    assert usage is not None
    assert usage["cache_read_input_tokens"] == 6
    assert usage["cache_creation_input_tokens"] == 9
    assert usage["reasoning_tokens"] == 9
    assert usage["total_tokens"] == 50


@pytest.mark.parametrize(
    "normalize,raw",
    [
        (normalize_langchain_usage, {"input_tokens": 10, "output_tokens": 5}),
        (normalize_provider_usage, {"prompt_tokens": 10, "completion_tokens": 5}),
        (
            normalize_provider_usage,
            {"input_tokens": 6, "output_tokens": 5, "cache_read_input_tokens": 4},
        ),
    ],
)
@pytest.mark.filterwarnings("error:trajectory_source_total_mismatch")
def test_only_disagreeing_totals_warn_and_never_override_components(normalize, raw):
    expected = normalize({**raw, "total_tokens": 15})
    assert expected["total_tokens"] == 15
    with pytest.warns(RuntimeWarning, match="^trajectory_source_total_mismatch$"):
        assert normalize({**raw, "total_tokens": 999}) == expected


def test_cache_writes_can_fill_the_entire_safe_integer_budget_without_reads():
    usage = normalize_langchain_usage(
        {
            "input_tokens": MAX_TOKEN_COUNT,
            "output_tokens": 0,
            "input_token_details": {"cache_creation": MAX_TOKEN_COUNT},
        }
    )
    assert usage is not None
    assert (
        usage["cache_creation_input_tokens"] == usage["total_tokens"] == MAX_TOKEN_COUNT
    )
    assert usage["cache_read_input_tokens"] is None


@pytest.mark.parametrize("value", [True, -1, "5", 1.5, 9007199254740992])
def test_invalid_adapter_counts_stay_unknown(value):
    usage = normalize_langchain_usage({"input_tokens": value, "output_tokens": 2})
    assert usage is not None
    assert usage["input_tokens"] is None and usage["total_tokens"] is None


def test_zero_is_reported_and_source_total_alone_is_not_an_allocation():
    assert normalize_langchain_usage({"total_tokens": 10}) is None
    usage = normalize_langchain_usage(
        {"input_tokens": 0, "input_token_details": {"cache_read": 0}}
    )
    assert usage is not None
    assert usage["input_tokens"] == usage["cache_read_input_tokens"] == 0
    assert usage["output_tokens"] is None


def test_human_message_has_no_reported_token_usage():
    assert message_token_usage(HumanMessage(content="Review the endpoint.")) is None


def test_writer_owns_usage_conversion_and_preserves_raw_response_evidence(tmp_path):
    response = AIMessage(
        content="answer",
        response_metadata={
            "token_usage": {
                "prompt_tokens": 10,
                "completion_tokens": 5,
                "prompt_tokens_details": {"cached_tokens": 3},
            }
        },
    )
    path = tmp_path / "trajectory.jsonl"
    TrajectoryWriter((path,)).write_messages([response])
    stored = read_trajectory_messages(path)[0]
    assert stored["usage_metadata"] == {**INCLUSIVE, "cache_read_input_tokens": 3}
    assert stored["response_metadata"] == response.response_metadata


@pytest.mark.parametrize(
    "field",
    [
        "cache_read_input_tokens",
        "cache_creation_input_tokens",
        "reasoning_tokens",
    ],
)
def test_canonical_usage_still_rejects_impossible_subsets(field):
    canonical = normalize_langchain_usage({"input_tokens": 1, "output_tokens": 1})
    assert canonical is not None
    with pytest.raises(ValueError):
        validate_token_usage({**canonical, field: 2})


@pytest.mark.parametrize("prefix", ["", "flex_", "priority_"])
def test_langchain_subsets_cannot_prevent_recording_a_response(tmp_path, prefix):
    raw = {
        "prompt_tokens": 4,
        "completion_tokens": 1,
        "prompt_tokens_details": {"cached_tokens": 3, "cache_write_tokens": 2},
        "completion_tokens_details": {"reasoning_tokens": 2},
    }
    response = AIMessage(
        content="answer",
        usage_metadata={
            "input_tokens": 4,
            "output_tokens": 1,
            "total_tokens": 5,
            "input_token_details": {
                f"{prefix}cache_read": 3,
                f"{prefix}cache_creation": 2,
            },
            "output_token_details": {f"{prefix}reasoning": 2},
        },
        response_metadata={"token_usage": raw},
    )
    path = tmp_path / "trajectory.jsonl"
    with pytest.warns(RuntimeWarning, match="trajectory_source_subset"):
        TrajectoryWriter((path,)).write_messages([response])
    stored = read_trajectory_messages(path)[0]
    assert stored["response_metadata"]["token_usage"] == raw
    assert stored["usage_metadata"] == {
        "input_tokens": 4,
        "output_tokens": 1,
        "total_tokens": 5,
        "cache_read_input_tokens": 3,
        "cache_creation_input_tokens": None,
        "reasoning_tokens": None,
    }


def test_an_overflowing_usage_total_does_not_prevent_recording(tmp_path):
    path = tmp_path / "trajectory.jsonl"
    message = {
        "role": "assistant",
        "content": "answer",
        "usage_metadata": {"input_tokens": MAX_TOKEN_COUNT, "output_tokens": 1},
    }
    with pytest.warns(RuntimeWarning, match="^trajectory_source_total_overflow$"):
        TrajectoryWriter((path,)).write_messages([message])
    stored = read_trajectory_messages(path)[0]
    assert stored["content"] == "answer"
    assert stored["usage_metadata"] is None


@pytest.mark.parametrize(
    "raw,subsets,expected_warnings",
    [
        (
            {
                "prompt_tokens": 4,
                "completion_tokens": 1,
                "prompt_tokens_details": {"cache_write_tokens": 5},
            },
            (None, None, None),
            {"cache_creation_input_tokens"},
        ),
        (
            {
                "prompt_tokens": 4,
                "completion_tokens": 1,
                "prompt_tokens_details": {"cached_tokens": 3, "cache_write_tokens": 2},
                "completion_tokens_details": {"reasoning_tokens": 0},
            },
            (3, None, 0),
            {"cache_creation_input_tokens"},
        ),
        (
            {
                "input_tokens": 4,
                "output_tokens": 1,
                "input_tokens_details": {"cached_tokens": 5, "cache_write_tokens": 1},
                "output_tokens_details": {"reasoning_tokens": 2},
            },
            (None, 1, None),
            {"cache_read_input_tokens", "reasoning_tokens"},
        ),
        (
            {
                "input_tokens": 4,
                "output_tokens": 1,
                "output_tokens_details": {"thinking_tokens": 2},
            },
            (None, None, None),
            {"reasoning_tokens"},
        ),
    ],
)
def test_invalid_provider_subsets_do_not_interrupt_model_call_recording(
    tmp_path, raw, subsets, expected_warnings
):
    path = tmp_path / "trajectory.jsonl"
    writer = TrajectoryWriter((path,))
    writer.write_event("model_calls_start")
    response = AIMessage(content="answer", response_metadata={"usage": raw})
    writer.write_execution_event(
        {"event": "on_chat_model_start", "run_id": "call", "data": {}}
    )
    with pytest.warns(RuntimeWarning, match="trajectory_source_subset") as warnings:
        writer.write_execution_event(
            {
                "event": "on_chat_model_end",
                "run_id": "call",
                "data": {"output": response},
            }
        )
    assert {str(w.message).split()[-1] for w in warnings} == expected_warnings
    writer.write_event("model_calls_end", status="completed")
    _, start, event, end, _ = read_trajectory_events(path)
    assert start["event"] == "model_call_start"
    assert end["event"] == "model_call_end"
    message = event["message"]
    assert end["message_id"] == message["id"]
    assert message["response_metadata"]["usage"] == raw
    read, creation, reasoning = subsets
    assert message["usage_metadata"] == {
        "input_tokens": 4,
        "output_tokens": 1,
        "total_tokens": 5,
        "cache_read_input_tokens": read,
        "cache_creation_input_tokens": creation,
        "reasoning_tokens": reasoning,
    }


@pytest.mark.parametrize(
    "case", token_usage_fixture("aggregation.json"), ids=lambda case: case["name"]
)
def test_token_usage_aggregation(case):
    totals = TokenUsageTotals()
    for usage in case["calls"]:
        if usage is not None:
            validate_token_usage(usage)
        totals.add(usage)
    assert totals.call_count == len(case["calls"])
    assert totals.complete_token_call_count == case["complete_token_call_count"]
    assert totals.partial_tokens == case["partial_tokens"]
    assert totals.token_usage == case["token_usage"]

from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from scripts.execution_statistics.langfuse_run import (
    aggregate_run,
    read_run_observations,
)


def test_run_probe_stops_before_revisiting_a_langfuse_page():
    client = Mock()
    client.get_many.side_effect = [
        SimpleNamespace(data=[], meta=SimpleNamespace(cursor=cursor))
        for cursor in ("first", "second", "first", None)
    ]
    with pytest.raises(RuntimeError, match="cursor"):
        read_run_observations(client, run_id="run")
    assert client.get_many.call_count == 3


def test_run_probe_accepts_empty_final_cursor():
    client = Mock()
    client.get_many.side_effect = [
        SimpleNamespace(data=[], meta=SimpleNamespace(cursor=""))
    ]
    assert read_run_observations(client, run_id="run").roots == []


def test_probe_attributes_unlabelled_generations_to_the_review_root_only():
    def observation(key, agent):
        metadata = {"scope.name": "langfuse-sdk"}
        if agent is not None:
            metadata["sec_review_agent"] = agent
        item = Mock()
        item.model_dump.return_value = {
            "id": key,
            "trace_id": "trace",
            "metadata": metadata,
        }
        return item

    client = Mock()
    client.get_many.side_effect = [
        SimpleNamespace(
            data=[observation("root", "issue-analyzer")],
            meta=SimpleNamespace(cursor=None),
        ),
        SimpleNamespace(
            data=[
                observation("inferred", None),
                observation("explicit", "issue-verifier"),
                observation("memory", "memory-extractor"),
            ],
            meta=SimpleNamespace(cursor=None),
        ),
    ]
    read = read_run_observations(client, run_id="run")
    result = snapshot(read.generations)
    assert result["observed_call_count"] == 2
    assert [group["agent_name"] for group in result["groups"]] == [
        "issue-analyzer",
        "issue-verifier",
    ]


def snapshot(calls):
    return aggregate_run(
        run_id="run", generations=calls, root_count=1, excluded_non_review_root_count=0
    )


def test_partial_call_usage_does_not_become_complete_total():
    result = snapshot(
        [
            {
                "model": "reported",
                "usageDetails": {"input": 10, "output": 3, "total": 13},
            },
            {"model": "missing"},
        ]
    )
    assert result["observed_usage_coverage"] == "partial"
    assert all(value is None for value in result["token_usage"].values())
    groups = {group["model"]: group for group in result["groups"]}
    assert groups["reported"]["token_usage"]["input_tokens"] == 10
    assert groups["missing"]["token_usage"]["input_tokens"] is None
    assert groups["reported"]["token_usage"]["cache_read_input_tokens"] is None


def test_totals_keep_explicit_zero_and_require_each_field_from_each_call():
    result = snapshot(
        [
            {"usageDetails": {"input": 0, "output": 3, "total": 3, "reasoning": 0}},
            {"usageDetails": {"input": 0, "output": 2, "reasoning": 0}},
        ]
    )
    assert result["token_usage"]["input_tokens"] == 0
    assert result["token_usage"]["output_tokens"] == 5
    assert result["token_usage"]["reasoning_tokens"] == 0
    # The total is derived from the normalized components, not taken from the source.
    assert result["token_usage"]["total_tokens"] == 5
    assert result["groups"][0]["token_usage"] == result["token_usage"]


@pytest.mark.parametrize("value", [True, -1, "5", 2**53])
def test_malformed_token_counts_are_not_reported(value):
    result = snapshot([{"usageDetails": {"input": value}}])
    assert result["usage_reported_call_count"] == 0
    assert result["token_usage"]["input_tokens"] is None


def test_no_calls_has_no_measured_totals():
    result = snapshot([])
    assert all(value is None for value in result["token_usage"].values())


@pytest.mark.parametrize(
    "writes",
    [
        {
            "cache_creation_input_tokens": 2,
            "input_cache_creation_5m": 5,
            "input_cache_creation_1h": 3,
        },
        {
            "input_cache_creation": 2,
            "input_cache_creation_5m": 5,
            "input_cache_creation_1h": 3,
        },
        {
            "input_cache_write_tokens": 2,
            "input_cache_write_30m_tokens": 5,
            "input_cache_write_12h_tokens": 3,
        },
        {
            "cache_creation_input_tokens": 10,
            "cache_creation_ephemeral_5m_input_tokens": 7,
            "cache_creation_ephemeral_1h_input_tokens": 3,
        },
    ],
)
def test_langfuse_remainders_and_sdk_cache_write_totals_count_once(writes):
    usage = {"input": 90, "output": 20, "total": 120, **writes}
    result = snapshot([{"usageDetails": usage}])
    assert result["token_usage"]["cache_creation_input_tokens"] == 10
    assert result["token_usage"]["input_tokens"] == 100
    assert result["token_usage"]["total_tokens"] == 120
    assert result["groups"][0]["token_usage"] == result["token_usage"]


def test_conflicting_priority_subsets_cannot_exceed_inclusive_counts():
    usage = {
        "input": 4,
        "output": 1,
        "input_priority_cache_read": 3,
        "input_priority_cache_creation": 2,
        "output_priority_reasoning": 2,
    }
    assert snapshot([{"usageDetails": usage}])["token_usage"] == {
        "input_tokens": 4,
        "output_tokens": 1,
        "total_tokens": 5,
        "cache_read_input_tokens": 3,
        "cache_creation_input_tokens": None,
        "reasoning_tokens": None,
    }


@pytest.mark.parametrize(
    "details",
    [
        {
            "cache_read_input_tokens": 3,
            "cache_creation_input_tokens": 1,
            "reasoning": 2,
        },
        {"input_cache_read": 3, "input_cache_creation": 1, "output_reasoning": 2},
        {
            "cache_read_input_tokens": 3,
            "input_cache_read": 3,
            "cache_creation_input_tokens": 1,
            "input_cache_creation": 1,
            "input_ephemeral_5m_input_tokens": 1,
            "reasoning": 2,
            "output_reasoning": 2,
        },
        {
            "input_cache_read": 3,
            "input_cache_creation": 0,
            "input_ephemeral_1h_input_tokens": 1,
            "input_cache_creation_1h": 1,
            "output_reasoning": 2,
        },
        {
            "cache_read_input_tokens": 3,
            "input_cache_creation_5m": 0,
            "input_cache_creation_1h": 1,
            "reasoning": 2,
        },
        {
            "input": 0,
            "output": 0,
            "input_flex": 7,
            "input_flex_cache_read": 3,
            "input_flex_cache_creation": 1,
            "output_flex": 3,
            "output_flex_reasoning": 2,
        },
        {
            "input": 10,
            "output": 5,
            "input_priority": 7,
            "input_priority_cache_read": 3,
            "input_priority_cache_creation": 1,
            "output_priority": 3,
            "output_priority_reasoning": 2,
        },
        {
            "input_cache_read": 3,
            "input_cache_creation": 0,
            "input_ephemeral_5m_input_tokens": 1,
            "input_ephemeral_1h_input_tokens": 0,
            "output_reasoning": 2,
        },
        {
            "input_cached_tokens": 3,
            "input_cache_write_30m_tokens": 0,
            "input_cache_write_12h_tokens": 1,
            "output_reasoning_tokens": 2,
        },
    ],
)
def test_normalized_langfuse_and_trajectory_usage_use_the_same_vocabulary(details):
    from sec_review_agents.runtime.token_usage import normalize_langchain_usage

    call = {"usageDetails": {"input": 6, "output": 3, "total": 15, **details}}
    normalized = normalize_langchain_usage(
        {
            "input_tokens": 10,
            "output_tokens": 5,
            "total_tokens": 15,
            "input_token_details": {"cache_read": 3, "cache_creation": 1},
            "output_token_details": {"reasoning": 2},
        }
    )
    assert snapshot([call])["token_usage"] == normalized

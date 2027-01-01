import json
from contextlib import nullcontext
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import Mock

import httpx2
import pytest

from scripts.execution_statistics.langfuse_run import (
    aggregate_run,
    read_run_observations,
)
from sec_review_agents.contract_versions import TOKEN_USAGE_VERSION

WINDOW_START = datetime(2026, 1, 1, 0, 5, tzinfo=UTC)
WINDOW_END = datetime(2026, 1, 1, 0, 15, tzinfo=UTC)


def read_pages(*pages):
    handler = Mock(
        side_effect=[
            httpx2.Response(200, json={"data": data, "meta": {"cursor": cursor}})
            for data, cursor in pages
        ]
    )
    with httpx2.Client(
        base_url="https://example.org", transport=httpx2.MockTransport(handler)
    ) as client:
        return read_run_observations(
            client, run_id="run", started_at=WINDOW_START, finished_at=WINDOW_END
        )


def test_run_probe_stops_before_revisiting_a_langfuse_page():
    with pytest.raises(RuntimeError, match="cursor"):
        read_pages(([], "first"), ([], "second"), ([], "first"))


def test_run_probe_accepts_empty_final_cursor():
    assert read_pages(([], ""), ([], "")).roots == []


def observation(key, agent=None):
    metadata = {"scope.name": "langfuse-sdk"}
    if agent is not None:
        metadata["sec_review_agent"] = agent
    return {"id": key, "traceId": "trace", "metadata": metadata}


def test_probe_attributes_unlabelled_generations_to_the_review_root_only():
    read = read_pages(
        ([observation("root", "issue-analyzer")], None),
        (
            [
                observation("inferred"),
                observation("explicit", "issue-verifier"),
                observation("memory", "memory-extractor"),
            ],
            None,
        ),
    )
    result = snapshot(read.generations)
    assert result["observed_call_count"] == 2
    assert [group["agent_name"] for group in result["groups"]] == [
        "issue-analyzer",
        "issue-verifier",
    ]


def test_probe_preserves_wire_types_across_observation_pages():
    def respond(request):
        assert request.url.path == "/prefix/api/public/v2/observations"
        params = request.url.params
        assert params["limit"] == "20"
        cursor = None
        assert params["sessionId"] == "run"
        assert params["fromStartTime"] == "2026-01-01T00:00:00.000Z"
        assert params["toStartTime"] == "2026-01-01T00:20:00.000Z"
        if "isRootObservation" in params:
            assert params["isRootObservation"] == "true"
            item = observation("root", "issue-analyzer")
        else:
            assert "traceId" not in params
            assert params["type"] == "GENERATION"
            if "cursor" not in params:
                cursor = "next"
                item = observation("bad") | {
                    "usageDetails": {"input": True, "output": "5"}
                }
            else:
                assert params["cursor"] == "next"
                item = observation("good") | {"usageDetails": {"input": 1, "output": 5}}
        return httpx2.Response(200, json={"data": [item], "meta": {"cursor": cursor}})

    with httpx2.Client(
        base_url="https://example.org/prefix", transport=httpx2.MockTransport(respond)
    ) as client:
        read = read_run_observations(
            client,
            run_id="run",
            page_size=20,
            started_at=WINDOW_START,
            finished_at=WINDOW_END,
        )
    result = snapshot(read.generations)
    assert result["observed_call_count"] == 2
    assert result["usage_reported_call_count"] == 1
    assert result["complete_token_call_count"] == 1
    assert result["token_usage"]["total_tokens"] is None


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
    assert result["complete_token_call_count"] == 1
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


TOKEN_FIXTURES = (
    Path(__file__).resolve().parents[2]
    / "contracts"
    / "token-usage"
    / TOKEN_USAGE_VERSION
    / "fixtures"
)
USAGE_CASES = json.loads((TOKEN_FIXTURES / "langfuse.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("case", USAGE_CASES, ids=lambda case: case["name"])
def test_langfuse_usage_contract(case):
    warning = (
        pytest.warns(RuntimeWarning, match="execution_statistics_source_total_mismatch")
        if case.get("mismatch")
        else nullcontext()
    )
    with warning:
        result = snapshot([{"usageDetails": details} for details in case["calls"]])
    assert result["observed_call_count"] == len(case["calls"])
    assert result["usage_reported_call_count"] == case["usage_reported_call_count"]
    assert result["complete_token_call_count"] == case["complete_token_call_count"]
    assert result["partial_tokens"] == case["partial_tokens"]
    assert result["token_usage"] == case["token_usage"]
    if case["calls"]:
        group = result["groups"][0]
        assert group["usage_reported_call_count"] == case["usage_reported_call_count"]
        assert group["token_usage"] == case["token_usage"]


def test_normalized_langfuse_and_trajectory_usage_use_the_same_vocabulary():
    from sec_review_agents.runtime.token_usage import normalize_langchain_usage

    call = {
        "usageDetails": {
            "input": 6,
            "output": 3,
            "input_cache_read": 3,
            "input_cache_creation": 1,
            "output_reasoning": 2,
        }
    }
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


@pytest.mark.parametrize("invalid", [{"id": ""}, {"traceId": None}, {"traceId": 3}])
@pytest.mark.parametrize("root", [True, False])
def test_invalid_observation_identity_fails_the_read_instead_of_undercounting(
    invalid, root
):
    valid = observation("root", "issue-analyzer")
    pages = (
        [([valid | invalid], None)]
        if root
        else [([valid], None), ([observation("call") | invalid], None)]
    )
    with pytest.raises(ValueError, match=next(iter(invalid))):
        read_pages(*pages)


@pytest.mark.parametrize(
    "invalid", [{"metadata": []}, {"usageDetails": "5"}, {"model": {}}]
)
def test_invalid_observation_fields_fail_before_filtering(invalid):
    with pytest.raises(TypeError, match=next(iter(invalid))):
        read_pages(([observation("root") | invalid], None))


def test_explicit_review_call_before_root_is_counted_once():
    call = observation("call", "issue-analyzer")
    read = read_pages(([], None), ([call, call, observation("unlabelled")], None))
    assert read.generations == [call]


def test_probe_groups_by_workflow_coordinates_and_sorts_indices_numerically():
    def call(phase, retry, batch, chunk, case="c", delivery="d"):
        return {
            "metadata": {
                "sec_review_case_id": case,
                "sec_review_delivery_id": delivery,
                "sec_review_agent_phase": phase,
                "sec_review_feedback_retry_index": retry,
                "sec_review_batch_index": batch,
                "sec_review_chunk_id": chunk,
            }
        }

    groups = snapshot(
        [
            call("feedback", "10", "2", "a"),
            call("feedback", "2", "10", "a"),
            call("feedback", "2", "2", "b"),
            call("feedback", "2", "2", "a"),
            call("initial", "1", "0", "a"),
            call("initial", "2", "0", "a"),
            call("draft", None, None, "a", "case2", "delivery2"),
        ]
    )["groups"]
    assert [
        (
            g["case_id"],
            g["delivery_id"],
            g["agent_phase"],
            g["feedback_retry_index"],
            g["batch_index"],
            g["chunk_id"],
            g["model_call_count"],
        )
        for g in groups
    ] == [
        ("c", "d", "initial", None, None, "a", 2),
        ("c", "d", "feedback", 2, 2, "a", 1),
        ("c", "d", "feedback", 2, 2, "b", 1),
        ("c", "d", "feedback", 2, 10, "a", 1),
        ("c", "d", "feedback", 10, 2, "a", 1),
        ("case2", "delivery2", "draft", None, None, "a", 1),
    ]


@pytest.mark.parametrize("manual", [True, False])
def test_statistics_cli_queries_the_same_window_with_or_without_review_runs(
    monkeypatch, capsys, manual
):
    from scripts.ops import probe_langfuse_run_statistics as probe

    monkeypatch.setenv("LANGFUSE_BASE_URL", "https://langfuse.example")
    monkeypatch.setenv("LANGFUSE_PUBLIC_KEY", "test")
    monkeypatch.setenv("LANGFUSE_SECRET_KEY", "test")
    argv = ["probe", "example"]
    start = "2026-01-01T08:05:00+08:00"
    finish = "2026-01-01T00:15:00Z"
    if manual:
        argv += ["--started-at", start, "--finished-at", finish]
    else:
        monkeypatch.setenv("REVIEW_RUNS_URL", "https://runs.example")
        monkeypatch.setenv("REVIEW_RUNS_READ_TOKEN", "read-test")
    monkeypatch.setattr("sys.argv", argv)
    requests = []

    def respond(request):
        requests.append(request.url.host)
        if request.url.host == "runs.example":
            assert request.url.path == "/v1/runs/example"
            assert request.headers["authorization"] == "Bearer read-test"
            return httpx2.Response(
                200,
                json={
                    "run": {"execution": {"started_at": start, "finished_at": finish}}
                },
            )
        assert request.headers["authorization"].startswith("Basic ")
        params = request.url.params
        assert params["limit"] == "1000"
        assert params["fromStartTime"] == "2026-01-01T00:00:00.000Z"
        assert params["toStartTime"] == "2026-01-01T00:20:00.000Z"
        assert params["sessionId"] == "example"
        item = (
            observation("root", "issue-verifier")
            if "isRootObservation" in params
            else observation("call") | {"usageDetails": {"input": 5}}
        )
        return httpx2.Response(200, json={"data": [item], "meta": {}})

    client = httpx2.Client
    monkeypatch.setattr(
        httpx2,
        "Client",
        lambda **kwargs: client(transport=httpx2.MockTransport(respond), **kwargs),
    )
    probe.main()
    assert requests == ([] if manual else ["runs.example"]) + ["langfuse.example"] * 2
    result = json.loads(capsys.readouterr().out)
    assert result["partial_tokens"] == 5
    assert result["groups"][0]["agent_name"] == "issue-verifier"


@pytest.mark.parametrize(
    "times",
    [
        ["--started-at", "2026-01-01T00:00:00Z"],
        [
            "--started-at",
            "2026-01-01T00:00:00",
            "--finished-at",
            "2026-01-01T01:00:00Z",
        ],
        [
            "--started-at",
            "2026-01-02T00:00:00Z",
            "--finished-at",
            "2026-01-01T00:00:00Z",
        ],
    ],
)
def test_statistics_cli_rejects_ambiguous_execution_windows(monkeypatch, times):
    from scripts.ops import probe_langfuse_run_statistics as probe

    monkeypatch.setattr("sys.argv", ["probe", "example", *times])
    fetch = Mock(
        side_effect=AssertionError("Invalid dates must fail before any request")
    )
    monkeypatch.setattr(httpx2, "Client", fetch)
    with pytest.raises(SystemExit):
        probe.main()
    fetch.assert_not_called()

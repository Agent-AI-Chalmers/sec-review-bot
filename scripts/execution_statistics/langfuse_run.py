import warnings
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx2

from sec_review_agents.runtime.agent_names import REVIEW_AGENT_NAMES
from sec_review_agents.runtime.token_usage import TokenUsageTotals, token_count

ROOT_FIELDS = "basic,metadata"
GENERATION_FIELDS = "basic,time,metadata,model,usage"
LANGFUSE_SDK_INSTRUMENTATION_SCOPE = "langfuse-sdk"
OBSERVATIONS_PAGE_SIZE = 1000


@dataclass(frozen=True)
class ReadResult:
    # Root traces admitted by the maintained review-agent allowlist.
    roots: list[dict[str, Any]]
    # Canonical LangChain model calls emitted by the Langfuse callback.
    generations: list[dict[str, Any]]
    # Same-session roots belonging to memory agents or unknown agent names.
    excluded_non_review_root_count: int


def _read_pages(
    client: httpx2.Client,
    *,
    limit: int,
    **filters: Any,
) -> list[dict[str, Any]]:
    params = {"limit": limit, **filters}
    seen_cursors: set[str] = set()
    items: dict[str, dict[str, Any]] = {}
    while True:
        # The SDK coerces booleans and numeric strings to integers before token_count sees them.
        response = client.get("api/public/v2/observations", params=params)
        response.raise_for_status()
        page = response.json()
        if not (
            isinstance(page, dict)
            and isinstance(page.get("data"), list)
            and isinstance(page.get("meta"), dict)
        ):
            raise TypeError("Invalid Langfuse observations page.")
        for item in page["data"]:
            if not isinstance(item, dict):
                raise TypeError("Expected a Langfuse observation object.")
            for key in ("id", "traceId"):
                if not isinstance(item.get(key), str) or not item[key]:
                    raise ValueError(f"Langfuse observation has no {key}.")
            for key, expected in (
                ("metadata", dict),
                ("usageDetails", dict),
                ("model", str),
            ):
                if item.get(key) is not None and not isinstance(item[key], expected):
                    raise TypeError(
                        f"Langfuse observation {item['id']} has invalid {key}."
                    )
            items[item["id"]] = item
        cursor = page["meta"].get("cursor")
        if cursor is None or cursor == "":
            return list(items.values())
        if not isinstance(cursor, str):
            raise TypeError("Invalid Langfuse observations cursor.")
        params["cursor"] = cursor
        if cursor in seen_cursors:
            raise RuntimeError("Langfuse observations returned a repeated cursor.")
        seen_cursors.add(cursor)


def _metadata(observation: Mapping[str, Any]) -> Mapping[str, Any]:
    value = observation.get("metadata")
    return value if isinstance(value, Mapping) else {}


def read_run_observations(
    client: httpx2.Client,
    *,
    run_id: str,
    started_at: datetime,
    finished_at: datetime,
    page_size: int = OBSERVATIONS_PAGE_SIZE,
) -> ReadResult:
    """Use the Review Runs execution window for both session queries."""
    if (
        started_at.tzinfo is None
        or finished_at.tzinfo is None
        or finished_at < started_at
    ):
        raise ValueError("Expected ordered execution timestamps with time zones.")
    margin = timedelta(minutes=5)

    def timestamp(value: datetime) -> str:
        return (
            value.astimezone(UTC)
            .isoformat(timespec="milliseconds")
            .replace("+00:00", "Z")
        )

    filters = {
        "sessionId": run_id,
        "fromStartTime": timestamp(started_at - margin),
        "toStartTime": timestamp(finished_at + margin),
    }
    candidate_roots = _read_pages(
        client,
        limit=page_size,
        fields=ROOT_FIELDS,
        isRootObservation=True,
        **filters,
    )
    review_roots = [
        root
        for root in candidate_roots
        if _string_value(_metadata(root).get("sec_review_agent")) in REVIEW_AGENT_NAMES
    ]

    root_agents = {
        root["traceId"]: _metadata(root)["sec_review_agent"] for root in review_roots
    }
    generations = []
    for generation in _read_pages(
        client,
        limit=page_size,
        fields=GENERATION_FIELDS,
        type="GENERATION",
        **filters,
    ):
        metadata = _metadata(generation)
        # A labelled generation can arrive before its root.
        agent = metadata.get("sec_review_agent")
        if agent is None:
            agent = root_agents.get(generation["traceId"])
        if _string_value(agent) not in REVIEW_AGENT_NAMES:
            continue
        if metadata.get("scope.name") != LANGFUSE_SDK_INSTRUMENTATION_SCOPE:
            raise RuntimeError(
                f"Review generation {generation['id']} has unexpected instrumentation scope."
            )
        generation["metadata"] = {**metadata, "sec_review_agent": agent}
        generations.append(generation)

    return ReadResult(
        roots=review_roots,
        generations=generations,
        excluded_non_review_root_count=len(candidate_roots) - len(review_roots),
    )


def _string_value(value: Any) -> str | None:
    return value if isinstance(value, str) and value.strip() else None


def _first_reported(*aliases: Any) -> int | None:
    for alias in aliases:
        if (value := token_count(alias)) is not None:
            return value
    return None


def _sum_reported(*counts: Any) -> int | None:
    values = [value for count in counts if (value := token_count(count)) is not None]
    return token_count(sum(values)) if values else None


def _cache_write_buckets(raw: Mapping[str, Any]) -> tuple[Any, ...]:
    base = _first_reported(
        raw.get("cache_creation_input_tokens"),
        raw.get("input_cache_creation"),
        raw.get("input_cache_write_tokens"),
    )
    # Langfuse subtracts its TTL buckets from the base. SDK ephemeral counts
    # are already included in a positive base, so use them only when it is absent or zero.
    five_minutes = raw.get("input_cache_creation_5m")
    one_hour = raw.get("input_cache_creation_1h")
    if not base:
        five_minutes = _first_reported(
            raw.get("cache_creation_ephemeral_5m_input_tokens"),
            raw.get("input_ephemeral_5m_input_tokens"),
            five_minutes,
        )
        one_hour = _first_reported(
            raw.get("cache_creation_ephemeral_1h_input_tokens"),
            raw.get("input_ephemeral_1h_input_tokens"),
            one_hour,
        )
    # Sum these with their parent so an overflowing subtotal cannot look absent.
    return (
        base,
        five_minutes,
        one_hour,
        raw.get("input_cache_write_30m_tokens"),
        raw.get("input_cache_write_12h_tokens"),
    )


def _usage_details(observation: Mapping[str, Any]) -> Mapping[str, Any]:
    value = observation.get("usageDetails")
    return value if isinstance(value, Mapping) else {}


def _call_usage(
    observation: Mapping[str, Any],
) -> tuple[dict[str, int | None] | None, bool] | None:
    raw = _usage_details(observation)
    ordinary_input = token_count(raw.get("input"))
    ordinary_output = token_count(raw.get("output"))
    total = token_count(raw.get("total"))
    # Prefer native names when LangChain aliases also appear on the same call.
    read = _first_reported(
        raw.get("cache_read_input_tokens"),
        raw.get("input_cache_read"),
        raw.get("input_cached_tokens"),
    )
    writes = _cache_write_buckets(raw)
    thinking = _first_reported(
        raw.get("reasoning"),
        raw.get("output_reasoning"),
        raw.get("output_reasoning_tokens"),
    )
    read_buckets = (
        read,
        raw.get("input_flex_cache_read"),
        raw.get("input_priority_cache_read"),
    )
    write_buckets = (
        *writes,
        raw.get("input_flex_cache_creation"),
        raw.get("input_priority_cache_creation"),
    )
    reasoning_buckets = (
        thinking,
        raw.get("output_flex_reasoning"),
        raw.get("output_priority_reasoning"),
    )
    if (
        _first_reported(
            ordinary_input,
            ordinary_output,
            total,
            *read_buckets,
            *write_buckets,
            *reasoning_buckets,
            raw.get("input_flex"),
            raw.get("output_flex"),
            raw.get("input_priority"),
            raw.get("output_priority"),
        )
        is None
    ):
        return None
    cache_read = _sum_reported(*read_buckets)
    cache_creation = _sum_reported(*write_buckets)
    reasoning = _sum_reported(*reasoning_buckets)

    # Priority remains in input/output. Flex is separate, with cache writes
    # already included in input_flex and reads billed separately.
    input_tokens = (
        None
        if ordinary_input is None
        else _sum_reported(
            ordinary_input,
            read,
            *writes,
            raw.get("input_flex"),
            raw.get("input_flex_cache_read"),
        )
    )
    output_tokens = (
        None
        if ordinary_output is None
        else _sum_reported(
            ordinary_output,
            thinking,
            raw.get("output_flex"),
            raw.get("output_flex_reasoning"),
        )
    )
    if input_tokens is not None:
        if cache_read is not None and cache_read > input_tokens:
            cache_read = None
        if cache_creation is not None and cache_creation > input_tokens - (
            cache_read or 0
        ):
            cache_creation = None
    if (
        output_tokens is not None
        and reasoning is not None
        and reasoning > output_tokens
    ):
        reasoning = None
    # Match Review Runs: the total is derived from the normalized components, so a
    # source total never becomes a second token vocabulary downstream.
    derived_total = (
        token_count(input_tokens + output_tokens)
        if input_tokens is not None and output_tokens is not None
        else None
    )
    if input_tokens is not None and output_tokens is not None and derived_total is None:
        # Both sides require a representable total in a canonical per-call record.
        return None, False
    usage = {
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "total_tokens": derived_total,
        "cache_read_input_tokens": cache_read,
        "cache_creation_input_tokens": cache_creation,
        "reasoning_tokens": reasoning,
    }
    source_total_mismatch = (
        total is not None and derived_total is not None and total != derived_total
    )
    return usage, source_total_mismatch


def _positive_index(value: Any) -> int | None:
    if not isinstance(value, str) or not value.isascii() or not value.isdecimal():
        return None
    digits = value.lstrip("0")
    if not 0 < len(digits) <= 16:
        return None
    index = int(digits)
    return index if index <= 2**53 - 1 else None


_PHASE_ORDER = {"initial": 0, "draft": 1, "refinement": 2, "feedback": 3}


def aggregate_run(
    *,
    run_id: str,
    generations: Iterable[Mapping[str, Any]],
    root_count: int,
    excluded_non_review_root_count: int,
) -> dict[str, Any]:
    """Aggregate only observed generation calls without claiming upload completeness."""
    totals = TokenUsageTotals()
    usage_reported_call_count = 0
    source_total_mismatch_count = 0
    groups: dict[tuple[str | int | None, ...], dict[str, Any]] = {}

    for call in generations:
        metadata = _metadata(call)
        agent_name = _string_value(metadata.get("sec_review_agent")) or "unknown"
        provider = _string_value(metadata.get("ls_provider")) or "unknown"
        model = _string_value(call.get("model")) or _string_value(
            metadata.get("ls_model_name")
        )
        parsed = _call_usage(call)
        usage = None
        if parsed is not None:
            usage, source_total_mismatch = parsed
            usage_reported_call_count += 1
            if source_total_mismatch:
                source_total_mismatch_count += 1
        totals.add(usage)

        case_id = _string_value(metadata.get("sec_review_case_id"))
        delivery_id = _string_value(metadata.get("sec_review_delivery_id"))
        phase = _string_value(metadata.get("sec_review_agent_phase"))
        retry = (
            _positive_index(metadata.get("sec_review_feedback_retry_index"))
            if phase == "feedback"
            else None
        )
        batch = _positive_index(metadata.get("sec_review_batch_index"))
        chunk = _string_value(metadata.get("sec_review_chunk_id"))
        key = (
            case_id,
            delivery_id,
            phase,
            retry,
            batch,
            chunk,
            agent_name,
            provider,
            model,
        )
        group = groups.get(key)
        if group is None:
            group = {
                "case_id": case_id,
                "delivery_id": delivery_id,
                "agent_phase": phase,
                "feedback_retry_index": retry,
                "batch_index": batch,
                "chunk_id": chunk,
                "agent_name": agent_name,
                "provider": provider,
                "model": model,
                "usage_reported_call_count": 0,
                "totals": TokenUsageTotals(),
            }
            groups[key] = group
        group["totals"].add(usage)
        if parsed is not None:
            group["usage_reported_call_count"] += 1

    for group in groups.values():
        group_totals = group.pop("totals")
        group["model_call_count"] = group_totals.call_count
        group["token_usage"] = group_totals.token_usage

    if source_total_mismatch_count:
        # A source total that disagrees with its own components means the upstream
        # vocabulary changed. Report once per run instead of once per call.
        warnings.warn(
            "execution_statistics_source_total_mismatch: "
            f"{source_total_mismatch_count} of {totals.call_count} calls",
            RuntimeWarning,
            stacklevel=2,
        )

    sorted_groups = sorted(
        groups.values(),
        key=lambda item: (
            item["case_id"] or "",
            item["delivery_id"] or "",
            _PHASE_ORDER.get(item["agent_phase"], 4),
            item["agent_phase"] or "",
            item["feedback_retry_index"] or 0,
            item["batch_index"] or 0,
            item["chunk_id"] or "",
            item["agent_name"],
            item["provider"],
            item["model"] or "",
        ),
    )
    return {
        "run_id": run_id,
        "root_trace_count": root_count,
        # This explains same-session roots that are intentionally outside review totals.
        "excluded_non_review_root_count": excluded_non_review_root_count,
        "observed_call_count": totals.call_count,
        "usage_reported_call_count": usage_reported_call_count,
        "complete_token_call_count": totals.complete_token_call_count,
        "partial_tokens": totals.partial_tokens,
        "token_usage": totals.token_usage,
        "groups": sorted_groups,
    }

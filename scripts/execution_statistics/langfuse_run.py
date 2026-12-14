import warnings
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from typing import Any

from langfuse.api.observations.client import ObservationsClient
from sec_review_agents.runtime.agent_names import REVIEW_AGENT_NAMES
from sec_review_agents.runtime.token_usage import TOKEN_FIELDS, token_count

ROOT_FIELDS = "basic,metadata"
GENERATION_FIELDS = "basic,time,metadata,model,usage"
LANGFUSE_SDK_INSTRUMENTATION_SCOPE = "langfuse-sdk"


@dataclass(frozen=True)
class ReadResult:
    # Root traces admitted by the maintained review-agent allowlist.
    roots: list[dict[str, Any]]
    # Canonical LangChain model calls emitted by the Langfuse callback.
    generations: list[dict[str, Any]]
    # Same-session roots belonging to memory agents or unknown agent names.
    excluded_non_review_root_count: int


def _read_pages(
    observations: ObservationsClient,
    *,
    limit: int,
    **filters: Any,
) -> list[dict[str, Any]]:
    cursor: str | None = None
    seen_cursors: set[str] = set()
    items: list[dict[str, Any]] = []
    while True:
        page = observations.get_many(limit=limit, cursor=cursor, **filters)
        items.extend(item.model_dump(by_alias=True) for item in page.data)
        cursor = page.meta.cursor
        if cursor is None or cursor == "":
            return items
        if cursor in seen_cursors:
            raise RuntimeError("Langfuse observations returned a repeated cursor.")
        seen_cursors.add(cursor)


def _metadata(observation: Mapping[str, Any]) -> Mapping[str, Any]:
    value = observation.get("metadata")
    return value if isinstance(value, Mapping) else {}


def _trace_id(observation: Mapping[str, Any]) -> str | None:
    value = observation.get("traceId", observation.get("trace_id"))
    return value if isinstance(value, str) and value else None


def _observation_id(observation: Mapping[str, Any]) -> str | None:
    value = observation.get("id")
    return value if isinstance(value, str) and value else None


def _deduplicate_observations(
    observations: Iterable[dict[str, Any]],
) -> list[dict[str, Any]]:
    by_id: dict[str, dict[str, Any]] = {}
    for observation in observations:
        observation_id = _observation_id(observation)
        if observation_id is not None:
            by_id[observation_id] = observation
    return list(by_id.values())


def read_run_observations(
    observations: ObservationsClient,
    *,
    run_id: str,
    page_size: int = 100,
) -> ReadResult:
    """Read known review-agent roots, then all generation calls under them."""
    # A run session can also contain later memory work that reuses the same run_id.
    # Start with every root in the session, then admit only known review agents.
    candidate_roots = _deduplicate_observations(
        _read_pages(
            observations,
            limit=page_size,
            fields=ROOT_FIELDS,
            session_id=run_id,
            is_root_observation=True,
        )
    )
    review_roots = [
        root
        for root in candidate_roots
        if _string_value(_metadata(root).get("sec_review_agent")) in REVIEW_AGENT_NAMES
    ]

    generations_by_id: dict[str, dict[str, Any]] = {}
    root_agents = {
        trace_id: _metadata(root)["sec_review_agent"]
        for root in review_roots
        if (trace_id := _trace_id(root)) is not None
    }
    for trace_id, root_agent in sorted(root_agents.items()):
        for generation in _read_pages(
            observations,
            limit=page_size,
            fields=GENERATION_FIELDS,
            trace_id=trace_id,
            type="GENERATION",
        ):
            observation_id = _observation_id(generation)
            if observation_id is None:
                continue
            # As in Review Runs, an explicit agent takes precedence over the trace root.
            metadata = _metadata(generation)
            agent = metadata.get("sec_review_agent")
            if agent is None:
                generation["metadata"] = {**metadata, "sec_review_agent": root_agent}
            elif _string_value(agent) not in REVIEW_AGENT_NAMES:
                continue
            # Production suppresses provider-SDK duplicates before export. A different
            # scope here means that invariant regressed, so the probe must fail loudly.
            if metadata.get("scope.name") != LANGFUSE_SDK_INSTRUMENTATION_SCOPE:
                raise RuntimeError(
                    f"Review generation {observation_id} has unexpected instrumentation scope."
                )
            generations_by_id[observation_id] = generation

    return ReadResult(
        roots=review_roots,
        generations=list(generations_by_id.values()),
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


def _cache_writes(raw: Mapping[str, Any]) -> int | None:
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
    return _sum_reported(
        base,
        five_minutes,
        one_hour,
        raw.get("input_cache_write_30m_tokens"),
        raw.get("input_cache_write_12h_tokens"),
    )


def _usage_details(observation: Mapping[str, Any]) -> Mapping[str, Any]:
    value = observation.get("usageDetails", observation.get("usage_details"))
    return value if isinstance(value, Mapping) else {}


def _call_usage(
    observation: Mapping[str, Any],
) -> tuple[dict[str, int], bool] | None:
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
    write = _cache_writes(raw)
    thinking = _first_reported(
        raw.get("reasoning"),
        raw.get("output_reasoning"),
        raw.get("output_reasoning_tokens"),
    )
    cache_read = _sum_reported(
        read, raw.get("input_flex_cache_read"), raw.get("input_priority_cache_read")
    )
    cache_creation = _sum_reported(
        write,
        raw.get("input_flex_cache_creation"),
        raw.get("input_priority_cache_creation"),
    )
    reasoning = _sum_reported(
        thinking, raw.get("output_flex_reasoning"), raw.get("output_priority_reasoning")
    )
    if all(
        value is None
        for value in (
            ordinary_input,
            ordinary_output,
            total,
            cache_read,
            cache_creation,
            reasoning,
        )
    ):
        return None

    # Priority remains in input/output. Flex is separate, with cache writes
    # already included in input_flex and reads billed separately.
    input_tokens = (
        None
        if ordinary_input is None
        else _sum_reported(
            ordinary_input,
            read,
            write,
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
    usage: dict[str, int] = {}
    if input_tokens is not None:
        usage["input_tokens"] = input_tokens
    if output_tokens is not None:
        usage["output_tokens"] = output_tokens
    if derived_total is not None:
        usage["total_tokens"] = derived_total
    if cache_read is not None:
        usage["cache_read_input_tokens"] = cache_read
    if cache_creation is not None:
        usage["cache_creation_input_tokens"] = cache_creation
    if reasoning is not None:
        usage["reasoning_tokens"] = reasoning
    source_total_mismatch = (
        total is not None and derived_total is not None and total != derived_total
    )
    return usage, source_total_mismatch


def _empty_totals() -> dict[str, int]:
    return {field: 0 for field in TOKEN_FIELDS}


def _add_usage(
    totals: dict[str, int], reported: dict[str, int], usage: Mapping[str, int]
) -> None:
    for field in TOKEN_FIELDS:
        if field in usage:
            totals[field] += usage[field]
            reported[field] += 1


def _complete_totals(
    totals: dict[str, int], reported: dict[str, int], call_count: int
) -> dict[str, int | None]:
    # Match Review Runs: a partial sum is not the total for the observed calls.
    return {
        field: (
            token_count(totals[field])
            if call_count > 0 and reported[field] == call_count
            else None
        )
        for field in TOKEN_FIELDS
    }


def aggregate_run(
    *,
    run_id: str,
    generations: Iterable[Mapping[str, Any]],
    root_count: int,
    excluded_non_review_root_count: int,
) -> dict[str, Any]:
    """Aggregate only observed generation calls without claiming upload completeness."""
    calls = list(generations)
    totals = _empty_totals()
    reported = _empty_totals()
    usage_reported_call_count = 0
    source_total_mismatch_count = 0
    groups: dict[tuple[str | None, str | None, str | None], dict[str, Any]] = {}

    for call in calls:
        metadata = _metadata(call)
        agent_name = _string_value(metadata.get("sec_review_agent"))
        provider = _string_value(metadata.get("ls_provider"))
        model = _string_value(call.get("model")) or _string_value(
            metadata.get("ls_model_name")
        )
        parsed = _call_usage(call)
        usage = None
        if parsed is not None:
            usage, source_total_mismatch = parsed
            usage_reported_call_count += 1
            _add_usage(totals, reported, usage)
            if source_total_mismatch:
                source_total_mismatch_count += 1

        key = (agent_name, provider, model)
        group = groups.setdefault(
            key,
            {
                "agent_name": agent_name,
                "provider": provider,
                "model": model,
                "model_call_count": 0,
                "usage_reported_call_count": 0,
                "token_usage": _empty_totals(),
                "reported": _empty_totals(),
            },
        )
        group["model_call_count"] += 1
        if usage is not None:
            group["usage_reported_call_count"] += 1
            _add_usage(group["token_usage"], group["reported"], usage)

    for group in groups.values():
        group["token_usage"] = _complete_totals(
            group["token_usage"], group.pop("reported"), group["model_call_count"]
        )

    if source_total_mismatch_count:
        # A source total that disagrees with its own components means the upstream
        # vocabulary changed. Report once per run instead of once per call.
        warnings.warn(
            "execution_statistics_source_total_mismatch: "
            f"{source_total_mismatch_count} of {len(calls)} calls",
            RuntimeWarning,
            stacklevel=2,
        )

    observed_call_count = len(calls)
    if observed_call_count == 0:
        coverage = "unavailable"
    elif usage_reported_call_count == observed_call_count:
        coverage = "complete_for_observed_calls"
    else:
        coverage = "partial"

    sorted_groups = sorted(
        groups.values(),
        key=lambda item: (
            item["agent_name"] or "",
            item["provider"] or "",
            item["model"] or "",
        ),
    )
    return {
        "run_id": run_id,
        "root_trace_count": root_count,
        # This explains same-session roots that are intentionally outside review totals.
        "excluded_non_review_root_count": excluded_non_review_root_count,
        "observed_call_count": observed_call_count,
        "usage_reported_call_count": usage_reported_call_count,
        "observed_usage_coverage": coverage,
        "token_usage": _complete_totals(totals, reported, observed_call_count),
        "groups": sorted_groups,
    }

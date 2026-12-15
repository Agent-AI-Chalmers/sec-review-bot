import time
from asyncio import CancelledError
from collections.abc import Mapping, Sequence
from typing import Any

from deepagents.backends.protocol import BackendProtocol
from langchain.agents.middleware import AgentMiddleware
from langgraph.errors import GraphBubbleUp, GraphInterrupt
from langgraph.graph.state import CompiledStateGraph

from sec_review_agents.observability.log_config import logger
from sec_review_agents.utils.serialization import json_safe


def log_diagnostic(event: str, /, **fields: Any) -> None:
    safe_fields = {k: json_safe(v) for k, v in fields.items() if v is not None}
    logger.info(event, **safe_fields)


def log_agent_execution_error(*, agent_name: str, event: Mapping[str, Any]) -> None:
    if event["event"] not in {
        "on_chain_error",
        "on_chat_model_error",
        "on_llm_error",
        "on_tool_error",
        "on_retriever_error",
    }:
        return
    error = event["data"].get("error")
    if isinstance(error, CancelledError):
        status = "cancelled"
    elif isinstance(error, GraphBubbleUp):
        # ParentCommand routes to a parent graph; not all bubble-ups are pauses.
        status = "interrupted" if isinstance(error, GraphInterrupt) else "control_flow"
    else:
        status = "failed"
    if status != "failed":
        log = logger.info
    elif event["event"] == "on_chain_error":
        # Propagation repeats child failures at each chain. Keep those details at
        # debug without retaining exceptions for deduplication. Pure node failures
        # still reach the invocation's terminal error log unless they recover.
        log = logger.debug
    else:
        # A failed model/tool call may recover; this is not invocation failure.
        log = logger.warning
    # Error messages, inputs and interrupt values can contain task evidence.
    log(
        "agent_execution_error",
        agent_name=agent_name,
        execution_event=event["event"],
        run_id=event["run_id"],
        parent_ids=event.get("parent_ids", []),
        run_name=event.get("name"),
        status=status,
        error_type=type(error).__name__,
    )


def log_stage_started(*, stage: str, **fields: Any) -> float:
    logger.info("stage_started", stage=stage, **fields)
    return time.perf_counter()


def log_stage_completed(*, stage: str, started_at: float, **fields: Any) -> None:
    duration_ms = round((time.perf_counter() - started_at) * 1000, 2)
    logger.info("stage_completed", stage=stage, duration_ms=duration_ms, **fields)


def log_stage_failed(
    *, stage: str, started_at: float, error: Exception, **fields: Any
) -> None:
    duration_ms = round((time.perf_counter() - started_at) * 1000, 2)
    logger.error(
        "stage_failed",
        stage=stage,
        duration_ms=duration_ms,
        error_type=error.__class__.__name__,
        error_message=str(error),
        exc_info=error,
        **fields,
    )


def log_agent_configuration(
    *,
    agent_name: str,
    agent: CompiledStateGraph,
    backend: BackendProtocol | None,
    middleware: Sequence[AgentMiddleware[Any, Any, Any]],
    recursion_limit: int | None,
    tracing_configured: bool,
) -> None:
    logger.debug(
        "agent_configuration",
        agent_name=agent_name,
        backend_type=type(backend).__name__,
        middleware=[type(item).__name__ for item in middleware],
        node_count=len(getattr(agent, "nodes", {}) or {}),
        recursion_limit=recursion_limit,
        tracing_configured=tracing_configured,
    )


def log_agent_invocation_started(
    *,
    agent_name: str,
    recursion_limit: int | None,
    tracing_enabled: bool,
) -> float:
    logger.info(
        "agent_invoke_started",
        agent_name=agent_name,
        recursion_limit=recursion_limit,
        tracing_enabled=tracing_enabled,
    )
    return time.perf_counter()


def log_agent_invocation_succeeded(
    *,
    agent_name: str,
    started_at: float,
    structured_response: Any,
) -> None:
    duration_ms = round((time.perf_counter() - started_at) * 1000, 2)
    logger.info(
        "agent_invoke_succeeded",
        agent_name=agent_name,
        duration_ms=duration_ms,
        structured_response_type=(
            type(structured_response).__name__
            if structured_response is not None
            else None
        ),
    )


def log_agent_invocation_failed(
    *,
    agent_name: str,
    started_at: float,
    error: Exception,
) -> None:
    duration_ms = round((time.perf_counter() - started_at) * 1000, 2)
    logger.error(
        "agent_invoke_failed",
        agent_name=agent_name,
        duration_ms=duration_ms,
        error_type=error.__class__.__name__,
        error_message=str(error),
        exc_info=error,
    )

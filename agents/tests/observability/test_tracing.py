from collections.abc import Generator
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from sec_review_agents.observability.trace_context import (
    bind_trace_context,
    current_trace_context,
)
from sec_review_agents.observability.trace_context import (
    clear_trace_context as clear_bound_trace_context,
)
from sec_review_agents.observability.tracing import build_tracing_config


@pytest.fixture(autouse=True)
def clear_trace_context() -> Generator[None]:
    clear_bound_trace_context()
    yield
    clear_bound_trace_context()


def test_tracing_metadata_uses_agent_name(monkeypatch) -> None:
    monkeypatch.delenv("LANGFUSE_PUBLIC_KEY", raising=False)
    monkeypatch.delenv("LANGFUSE_SECRET_KEY", raising=False)
    monkeypatch.delenv("LANGFUSE_BASE_URL", raising=False)

    config = build_tracing_config(
        agent_name="issue-analyzer",
    )

    assert config.enabled is False
    assert config.metadata == {
        "sec_review_agent": "issue-analyzer",
    }


@pytest.mark.parametrize(
    ("phase", "retry_index"),
    [("initial", None), ("draft", None), ("refinement", None), ("feedback", "2")],
)
def test_tracing_metadata_uses_bound_trace_context(
    monkeypatch, phase, retry_index
) -> None:
    monkeypatch.delenv("LANGFUSE_PUBLIC_KEY", raising=False)
    monkeypatch.delenv("LANGFUSE_SECRET_KEY", raising=False)
    monkeypatch.delenv("LANGFUSE_BASE_URL", raising=False)
    bind_trace_context(
        workflow="repository-review",
        run_id="run-1",
        agent_phase=phase,
        feedback_retry_index=retry_index,
    )

    config = build_tracing_config(
        agent_name="repository-analyzer",
    )

    assert config.metadata == {
        "sec_review_agent": "repository-analyzer",
        "sec_review_workflow": "repository-review",
        "sec_review_agent_phase": phase,
        **(
            {"sec_review_feedback_retry_index": retry_index}
            if retry_index is not None
            else {}
        ),
        "langfuse_session_id": "run-1",
    }


def test_trace_context_ignores_none_and_strips_strings() -> None:
    bind_trace_context(
        run_id=None,
        workflow=" repository-review ",
    )

    assert current_trace_context() == {"workflow": "repository-review"}


def test_trace_context_token_restores_previous_context() -> None:
    bind_trace_context(workflow="outer-workflow")

    with bind_trace_context(run_id="run-1"):
        assert current_trace_context() == {
            "workflow": "outer-workflow",
            "run_id": "run-1",
        }

    assert current_trace_context() == {"workflow": "outer-workflow"}


def test_trace_context_rejects_blank_strings() -> None:
    with pytest.raises(ValueError, match="must not be blank"):
        bind_trace_context(workflow=" ")


def test_trace_context_rejects_non_strings() -> None:
    with pytest.raises(TypeError, match="must be str or None"):
        bind_trace_context(run_id=1)  # pyright: ignore[reportArgumentType]


def test_tracing_excludes_duplicate_anthropic_sdk_spans(monkeypatch) -> None:
    monkeypatch.setenv("LANGFUSE_PUBLIC_KEY", "public")
    monkeypatch.setenv("LANGFUSE_SECRET_KEY", "secret")
    monkeypatch.setenv("LANGFUSE_BASE_URL", "https://langfuse.example")
    client = Mock()
    langfuse = Mock(return_value=client)
    default_filter = Mock(return_value=True)
    callback = Mock()

    monkeypatch.setattr("langfuse.Langfuse", langfuse)
    monkeypatch.setattr("langfuse.is_default_export_span", default_filter)
    monkeypatch.setattr("langfuse.langchain.CallbackHandler", callback)

    config = build_tracing_config(agent_name="issue-analyzer")

    predicate = langfuse.call_args.kwargs["should_export_span"]
    anthropic_span = SimpleNamespace(
        instrumentation_scope=SimpleNamespace(name="com.anthropic.sdk.python")
    )
    langfuse_span = SimpleNamespace(
        instrumentation_scope=SimpleNamespace(name="langfuse-sdk")
    )
    assert predicate(anthropic_span) is False
    assert predicate(langfuse_span) is True
    default_filter.assert_called_once_with(langfuse_span)
    assert config.enabled is True
    assert config.callback is callback.return_value

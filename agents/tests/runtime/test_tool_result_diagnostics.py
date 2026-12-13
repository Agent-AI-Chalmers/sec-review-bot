import pytest
from langchain_core.messages import ToolMessage
from structlog.testing import capture_logs

from sec_review_agents.runtime.tool_result_diagnostics import ToolResultDiagnostics


def _read(text: str) -> ToolMessage:
    return ToolMessage(content=text, name="read_file", tool_call_id="read")


def test_seen_results_can_alternate_and_errors_leave_the_streak_intact() -> None:
    observer = ToolResultDiagnostics(agent_name="probe")
    pair = [_read("A"), _read("B")]
    error = ToolMessage(
        content="failed", name="edit_file", tool_call_id="edit", status="error"
    )
    with capture_logs() as warnings:
        observer.observe_update("model", [])
        observer.observe_update("tools", pair * 3 + [error] * 8 + [_read("A")])
        assert not warnings
        observer.observe_update("model", [])
        observer.observe_update("tools", [_read("B")] * 10 + [_read("C")])
        assert len(warnings) == 1
        observer.observe_update("tools", pair * 3)
        assert len(warnings) == 2
    assert [w["first_model_turn"] for w in warnings] == [1, 2]


@pytest.mark.parametrize("name", ["edit_file", "write_file", "delete"])
def test_successful_writes_clear_history_and_do_not_count_receipts(name: str) -> None:
    observer = ToolResultDiagnostics(agent_name="probe")
    receipt = ToolMessage(content="ok", name=name, tool_call_id="write")
    with capture_logs() as warnings:
        observer.observe_update("model", [])
        observer.observe_update("tools", [_read("old")] * 6)
        observer.observe_update("tools", [receipt] * 8)
        observer.observe_update("tools", [_read("old")] * 6)
        assert not warnings
        observer.observe_update("tools", [_read("old")])
        assert len(warnings) == 1


def test_history_evicts_oldest_distinct_result_without_refreshing_repeats() -> None:
    observer = ToolResultDiagnostics(agent_name="probe")
    with capture_logs() as warnings:
        observer.observe_update("model", [])
        observer.observe_update("tools", [_read(str(i)) for i in range(64)])
        observer.observe_update("tools", [_read("0"), _read("64")])
        observer.observe_update("tools", [_read("0")] * 6)
        assert not warnings
        observer.observe_update("tools", [_read("2")])
        assert len(warnings) == 1


@pytest.mark.parametrize("gap", ["", [{"opaque": object()}]])
def test_missing_digest_breaks_the_streak_but_retains_known_results(gap) -> None:
    observer = ToolResultDiagnostics(agent_name="probe")
    with capture_logs() as warnings:
        observer.observe_update("model", [])
        observer.observe_update("tools", [_read("A")] * 6)
        observer.observe_update("tools", [ToolMessage(content=gap, tool_call_id="gap")])
        observer.observe_update("tools", [_read("A")] * 5)
        assert not warnings
        observer.observe_update("tools", [_read("A")])
        assert len(warnings) == 1


def test_blocks_compare_by_content_across_tools_and_ignore_history_replays() -> None:
    observer = ToolResultDiagnostics(agent_name="probe")
    initial = ToolMessage(
        content=[{"type": "text", "text": "A"}], name="one", tool_call_id="first"
    )
    repeat = ToolMessage(
        content=[{"text": "A", "type": "text"}], name="two", tool_call_id="second"
    )
    with capture_logs() as warnings:
        observer.observe_update("model", [])
        observer.observe_update("tools", [initial])
        observer.observe_update("middleware", [initial] * 7)
        observer.observe_update("tools", [repeat] * 5)
        assert not warnings
        observer.observe_update("tools", [repeat])
        assert len(warnings) == 1

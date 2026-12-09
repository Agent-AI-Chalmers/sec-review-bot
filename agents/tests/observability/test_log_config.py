import json
from collections.abc import Generator

import pytest
import structlog

from sec_review_agents.observability.log_config import _setup_logger


@pytest.fixture(autouse=True)
def restore_structlog_configuration() -> Generator[None]:
    original = structlog.get_config()
    yield
    structlog.configure(**original)


def test_production_exception_has_structured_frames_without_locals(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    """Traceback structure must survive rendering without exposing frame-local secrets."""
    monkeypatch.setenv("AGENT_ENVIRONMENT", "production")
    monkeypatch.setenv("AGENT_LOG_LEVEL", "INFO")
    logger = _setup_logger()
    credential = "private-credential-not-for-logs"
    try:
        raise ValueError("logging probe")
    except ValueError:
        logger.exception("request_failed")

    output = capsys.readouterr().err
    event = json.loads(output)
    assert event["event"] == "request_failed"
    assert event["level"] == "error"
    assert isinstance(event["exception"], list)
    exception = event["exception"][0]
    assert exception["exc_type"] == "ValueError"
    assert exception["exc_value"] == "logging probe"
    assert exception["frames"]
    assert all(frame.get("locals") is None for frame in exception["frames"])
    assert credential not in output


def test_development_exception_remains_readable(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    monkeypatch.setenv("AGENT_ENVIRONMENT", "dev")
    monkeypatch.setenv("AGENT_LOG_LEVEL", "INFO")
    logger = _setup_logger()
    try:
        raise ValueError("development probe")
    except ValueError:
        logger.exception("request_failed", duration_ms=1250)

    output = capsys.readouterr().err
    assert "request_failed" in output
    assert "Traceback" in output
    assert "ValueError: development probe" in output
    assert "1.25s" in output
    assert "\x1b" not in output

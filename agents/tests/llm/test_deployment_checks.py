import signal
from dataclasses import replace
from types import SimpleNamespace
from unittest.mock import Mock, call, patch

import pytest

from sec_review_agents.llm import deployment_checks as checks
from sec_review_agents.llm.deployment_checks import (
    DeploymentCheckResult,
    ProbeResult,
    StructuredProbeOutput,
    check_deployment,
    run_with_hard_timeout,
)


@pytest.fixture
def probes(monkeypatch):
    ping, structured, agent = Mock(), Mock(), Mock()
    models = Mock(side_effect=[ping, structured])
    monkeypatch.setattr(checks, "create_chat_model_from_deployment", models)
    create_agent = Mock(return_value=agent)
    monkeypatch.setattr(checks, "create_agent", create_agent)
    monkeypatch.setattr(
        checks, "time", Mock(perf_counter=Mock(side_effect=[10, 10.125, 12, 12.5]))
    )
    return SimpleNamespace(
        models=models,
        ping=ping,
        structured=structured,
        create_agent=create_agent,
        agent=agent,
    )


@pytest.mark.parametrize(
    ("configured_ms", "override", "expected"),
    [(None, None, None), (2750, None, 2.75), (2750, 0, 0), (2750, 1.5, 1.5)],
)
def test_both_probes_use_the_selected_timeout_and_report_their_own_latency(
    monkeypatch, deployment, probes, configured_ms, override, expected
):
    deployment = replace(deployment, timeout_ms=configured_ms)
    probes.agent.invoke.return_value = {
        "structured_response": {
            "status": "ok",
            "deployment": deployment.deployment_name,
        }
    }
    alarms = Mock()
    monkeypatch.setattr(checks, "signal", alarms)
    result = check_deployment(
        deployment=deployment,
        timeout_seconds=override,
        prompt="plain",
        structured_prompt="echo",
    )

    assert result == DeploymentCheckResult(
        deployment=deployment,
        ping=ProbeResult(True, 0.125),
        structured=ProbeResult(True, 0.5),
    )
    assert (
        probes.models.call_args_list == [call(deployment, timeout_seconds=expected)] * 2
    )
    probes.ping.invoke.assert_called_once_with("plain")
    options = probes.create_agent.call_args.kwargs
    assert options["model"] is probes.structured
    assert options["system_prompt"]
    assert options["response_format"] is StructuredProbeOutput
    assert options["tools"] == []
    probes.agent.invoke.assert_called_once()
    (message,) = probes.agent.invoke.call_args.args[0]["messages"]
    assert message["role"] == "user"
    assert (
        "echo" in message["content"]
        and deployment.deployment_name in message["content"]
    )
    timers = (
        [call(alarms.ITIMER_REAL, expected), call(alarms.ITIMER_REAL, 0)]
        if expected
        else []
    )
    assert alarms.setitimer.call_args_list == timers * 2


def test_a_failed_ping_does_not_hide_a_valid_structured_response(deployment, probes):
    probes.ping.invoke.side_effect = RuntimeError("  upstream\n" + "x" * 300)
    probes.agent.invoke.return_value = {
        "structured_response": StructuredProbeOutput(
            status="ok", deployment=deployment.deployment_name
        )
    }
    result = check_deployment(
        deployment=deployment,
        timeout_seconds=0,
        prompt="ping",
        structured_prompt="structured",
    )
    assert result.ping == ProbeResult(False, 0.125, "upstream " + "x" * 271)
    assert result.structured == ProbeResult(True, 0.5)


@pytest.mark.parametrize(
    "response",
    [
        None,
        {},
        {"structured_response": {"status": "fail", "deployment": "openai_fast"}},
        {"structured_response": {"status": "ok", "deployment": ""}},
        {"structured_response": StructuredProbeOutput(status="ok", deployment="other")},
    ],
)
def test_structured_success_requires_ok_and_the_requested_deployment(
    deployment, probes, response
):
    probes.agent.invoke.return_value = response
    result = check_deployment(
        deployment=deployment,
        timeout_seconds=0,
        prompt="ping",
        structured_prompt="structured",
    )
    assert result.ping == ProbeResult(True, 0.125)
    assert result.structured.ok is False
    assert result.structured.error


def test_each_probe_retains_its_own_error_when_both_fail(deployment, probes):
    probes.ping.invoke.side_effect = TimeoutError()
    probes.agent.invoke.side_effect = RuntimeError("structured failure")
    result = check_deployment(
        deployment=deployment,
        timeout_seconds=0,
        prompt="ping",
        structured_prompt="structured",
    )
    assert result.ping == ProbeResult(False, 0.125, "TimeoutError")
    assert result.structured == ProbeResult(False, 0.5, "structured failure")


def test_hard_timeout_disarms_the_timer_and_restores_the_previous_handler(monkeypatch):
    alarms = Mock()
    monkeypatch.setattr(checks, "signal", alarms)

    def expire():
        signum, handler = alarms.signal.call_args.args
        assert signum is alarms.SIGALRM
        handler(signum, None)

    with pytest.raises(checks.HardTimeoutError):
        run_with_hard_timeout(expire, 0.5)
    assert alarms.setitimer.call_args_list == [
        call(alarms.ITIMER_REAL, 0.5),
        call(alarms.ITIMER_REAL, 0),
    ]
    alarms.getsignal.assert_called_once_with(alarms.SIGALRM)
    alarms.signal.assert_called_with(alarms.SIGALRM, alarms.getsignal.return_value)


def test_a_platform_without_interval_timers_still_runs_the_probe(monkeypatch):
    monkeypatch.setattr(checks, "signal", object())
    assert run_with_hard_timeout(lambda: 42, 1) == 42


@pytest.mark.skipif(not hasattr(signal, "setitimer"), reason="POSIX timers only")
def test_timer_setup_failure_restores_alarm_handler():
    previous = signal.getsignal(signal.SIGALRM)
    try:
        with (
            patch.object(signal, "setitimer", side_effect=OSError("timer failed")),
            pytest.raises(OSError, match="timer failed"),
        ):
            run_with_hard_timeout(lambda: None, 1)
        assert signal.getsignal(signal.SIGALRM) == previous
    finally:
        signal.signal(signal.SIGALRM, previous)

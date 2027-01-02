import sys
from unittest.mock import Mock

import pytest

from sec_review_agents.cli import check_llm_deployments as cli
from sec_review_agents.llm.deployment_checks import DeploymentCheckResult, ProbeResult
from sec_review_agents.runtime.agent_names import RUNNABLE_AGENT_NAMES

DEPLOYMENTS = "\n".join(
    f"""
[[deployments]]
name = "{name}"
model = "openai/{name}"
profile.max_input_tokens = 4096
api_key = "test-key"
"""
    for name in ("first", "second", "last")
)


@pytest.fixture
def config(tmp_path, monkeypatch):
    path = tmp_path / "model-providers.toml"
    bindings = "\n".join(f'{agent} = "first"' for agent in sorted(RUNNABLE_AGENT_NAMES))
    path.write_text(
        DEPLOYMENTS + "[agent_deployment_bindings]\n" + bindings, encoding="utf-8"
    )
    monkeypatch.setenv("MODEL_PROVIDERS_CONFIG_TOML", str(path))
    monkeypatch.setattr(cli, "bootstrap_agents_env", Mock())
    return path


@pytest.fixture
def check(monkeypatch, config):
    def probe(*, deployment, timeout_seconds, prompt, structured_prompt):
        name = deployment.deployment_name
        return DeploymentCheckResult(
            deployment=deployment,
            ping=ProbeResult(False, 0.875, "ping failed")
            if name == "second"
            else ProbeResult(True, 0.001),
            structured=ProbeResult(False, 0.002, "schema mismatch")
            if name == "last"
            else ProbeResult(True, 0.003),
        )

    mock = Mock(side_effect=probe)
    monkeypatch.setattr(cli, "check_deployment", mock)
    return mock


def test_selected_deployment_receives_both_prompts_and_timeout(
    config, check, monkeypatch, capsys
):
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "check",
            "--deployment",
            "first",
            "--deployment",
            "first",
            "--timeout-seconds",
            "0.25",
            "--prompt",
            "ping request",
            "--structured-prompt",
            "structured request",
        ],
    )
    cli.main()
    deployment = check.call_args.kwargs["deployment"]
    assert deployment.deployment_name == "first"
    check.assert_called_once_with(
        deployment=deployment,
        timeout_seconds=0.25,
        prompt="ping request",
        structured_prompt="structured request",
    )
    output = capsys.readouterr().out.splitlines()
    assert f"CONFIG={config}" in output
    assert "CHAT_DEPLOYMENTS=1" in output
    assert f"AGENT_DEPLOYMENT_BINDINGS={len(RUNNABLE_AGENT_NAMES)}" in output
    assert "TIMEOUT_SECONDS=0.25" in output
    assert output[-1] == "SUMMARY checked=1 ok=1 failed=0"


@pytest.mark.parametrize("fail_fast", [True, False])
def test_failed_probe_controls_exit_status_and_counts_completed_checks(
    check, monkeypatch, capsys, fail_fast
):
    monkeypatch.setattr(
        sys, "argv", ["check", "--fail-fast"] if fail_fast else ["check"]
    )
    with pytest.raises(SystemExit) as exit_info:
        cli.main()
    assert exit_info.value.code == 2
    names = [item.kwargs["deployment"].deployment_name for item in check.call_args_list]
    assert names == (["first", "second"] if fail_fast else ["first", "second", "last"])
    assert all(item.kwargs["timeout_seconds"] is None for item in check.call_args_list)
    output = capsys.readouterr().out.splitlines()
    assert "TIMEOUT_SECONDS=deployment-config" in output
    rows = [line.split() for line in output if line.startswith("[")]
    assert len(rows) == len(names)
    assert rows[0][:4] == ["[1/3]", "first", "model=openai/first", "ping=OK"]
    assert "structured=OK" in rows[0]
    assert "ping=FAIL" in rows[1] and "structured=OK" in rows[1]
    assert "875.0ms" in " ".join(rows[1])
    assert "ping_error=ping failed" in " ".join(rows[1])
    if fail_fast:
        assert output[-1] == "SUMMARY checked=2 ok=1 failed=1"
    else:
        assert "ping=OK" in rows[2] and "structured=FAIL" in rows[2]
        assert "structured_error=schema mismatch" in " ".join(rows[2])
        assert output[-1] == "SUMMARY checked=3 ok=1 failed=2"


def test_selection_deduplicates_in_configuration_order(check, monkeypatch, capsys):
    options = ["--deployment", "last", "--deployment", "first", "--deployment", "last"]
    monkeypatch.setattr(sys, "argv", ["check", *options])
    with pytest.raises(SystemExit) as error:
        cli.main()
    assert error.value.code == 2
    assert [
        item.kwargs["deployment"].deployment_name for item in check.call_args_list
    ] == ["first", "last"]
    assert "SUMMARY checked=2 ok=1 failed=1" in capsys.readouterr().out


def test_unknown_names_abort_the_entire_requested_set(monkeypatch, check, capsys):
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "check",
            "--deployment",
            "zeta",
            "--deployment",
            "first",
            "--deployment",
            "alpha",
        ],
    )
    with pytest.raises(SystemExit) as exit_info:
        cli.main()
    assert exit_info.value.code == 1
    assert "alpha, zeta" in capsys.readouterr().out
    check.assert_not_called()


@pytest.mark.parametrize(
    "bindings", ["", '[agent_deployment_bindings]\nissue-analyzer = "first"']
)
def test_incomplete_bindings_prevent_any_probe(
    config, check, monkeypatch, capsys, bindings
):
    config.write_text(DEPLOYMENTS + bindings, encoding="utf-8")
    monkeypatch.setattr(sys, "argv", ["check"])
    with pytest.raises(SystemExit) as exit_info:
        cli.main()
    assert exit_info.value.code == 1
    output = capsys.readouterr().out
    assert "agent_deployment_bindings" in output and "issue-verifier" in output
    check.assert_not_called()


def test_env_load_failure_stops_before_any_probe(check, monkeypatch):
    monkeypatch.setattr(sys, "argv", ["check"])
    monkeypatch.setattr(
        cli, "bootstrap_agents_env", Mock(side_effect=OSError("unreadable env"))
    )
    with pytest.raises(SystemExit) as error:
        cli.main()
    assert error.value.code == "unreadable env"
    check.assert_not_called()


@pytest.mark.parametrize("value", ["nan", "inf", "1e999", "-0.1"])
def test_deployment_check_rejects_invalid_timeout(monkeypatch, value):
    monkeypatch.setattr(sys, "argv", ["check", "--timeout-seconds", value])
    with pytest.raises(SystemExit) as error:
        cli.parse_args()
    assert error.value.code == 2


@pytest.mark.parametrize("value", ["0", "0.25"])
def test_deployment_check_accepts_nonnegative_timeout(monkeypatch, value):
    monkeypatch.setattr(sys, "argv", ["check", "--timeout-seconds", value])
    assert cli.parse_args().timeout_seconds == float(value)

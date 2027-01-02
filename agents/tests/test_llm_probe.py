from unittest.mock import Mock

import pytest

from tests.llm_probe import ProbeRequirement, llm_probe


@pytest.mark.parametrize(
    ("flag", "deployment", "available", "checks", "enabled"),
    [
        ("0", "model", True, 0, False),
        ("1", "  ", True, 0, False),
        ("1", "model", False, 1, False),
        ("1", "model", True, 1, True),
    ],
)
def test_probe_checks_tools_only_after_opt_in_and_deployment_selection(
    monkeypatch, flag, deployment, available, checks, enabled
) -> None:
    """Even formatting a skip reason during collection used to require Docker."""
    monkeypatch.setenv("RUN_PROBE", flag)
    monkeypatch.setenv("LLM_TEST_DEPLOYMENT", deployment)
    check = Mock(return_value=available)
    probe = llm_probe(
        run_env="RUN_PROBE",
        description="probe",
        requirements=(ProbeRequirement("tool", check, "install tool"),),
    )

    probe.skip_unless()
    assert probe.enabled() is enabled
    if not available:
        assert "install tool" in probe.skip_reason()
    assert check.call_count == checks

import os
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest
from langchain_anthropic import ChatAnthropic
from langchain_core.messages import HumanMessage
from langchain_google_genai import ChatGoogleGenerativeAI
from langchain_openai import ChatOpenAI
from pydantic import SecretStr

import sec_review_agents.llm.config as llm_config_module
from sec_review_agents.llm.config import (
    ChatDeploymentConfig,
    build_chat_deployments,
    get_llm_config,
    get_llm_config_for_deployment_check,
    resolve_chat_deployment_by_name,
    resolve_chat_deployment_for_agent,
    resolve_deployment_for_agent,
    reveal_secret,
    validate_llm_config_for_required_agents,
)
from sec_review_agents.llm.factory import (
    create_chat_model,
    create_chat_model_from_deployment,
    resolve_chat_deployment,
)


def _write_toml(tmp_path: Path, content: str) -> str:
    config_path = tmp_path / "model-providers.toml"
    config_path.write_text(content, encoding="utf-8")
    return str(config_path)


def _base_toml() -> str:
    return """
        [[deployments]]
        name = "openai_fast"
        model = "openai/gpt-4.1-mini"
        profile.max_input_tokens = 1047576
        api_key = "primary-key"
        api_base = "https://primary.example/v1"
        timeout_ms = 60000
        max_retries = 3
        thinking_mode = "disabled"
        reasoning_effort = "high"

        [[deployments]]
        name = "anthropic_strong"
        model = "anthropic/example"
        profile.max_input_tokens = 200000
        api_key = "secondary-key"
        max_retries = 4
        thinking_mode = "enabled"
        thinking_budget_tokens = 12000
        reasoning_effort = "max"

        [[deployments]]
        name = "google_gemini"
        model = "google/example"
        profile.max_input_tokens = 1048576
        api_key = "google-key"
        api_base = "https://google.example"

        [agent_deployment_bindings]
        repository-discovery = "openai_fast"
        repository-triager = "openai_fast"
        issue-analyzer = "anthropic_strong"
        issue-verifier = "google_gemini"
        """


@pytest.mark.parametrize("provider", ["openai", "anthropic"])
def test_config_rejects_api_version_for_unsupported_providers(
    tmp_path: Path, provider: str
) -> None:
    config_path = _write_toml(
        tmp_path,
        f"""
        [[deployments]]
        name = "versioned"
        model = "{provider}/example"
        profile.max_input_tokens = 1000
        api_key = "key"
        api_version = "v1"
        """,
    )
    with (
        patch.dict(
            os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": config_path}, clear=True
        ),
        pytest.raises(ValueError, match="api_version is only supported for Google"),
    ):
        build_chat_deployments()


@pytest.mark.parametrize("provider", ["openai", "anthropic"])
def test_factory_rejects_unsupported_api_version_without_config_loading(
    tmp_path: Path, provider: str
) -> None:
    """Programmatic deployments must not bypass the provider-specific restriction."""
    config_path = _write_toml(tmp_path, _base_toml())
    with patch.dict(
        os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": config_path}, clear=True
    ):
        deployment = replace(
            build_chat_deployments()[0],
            model_id=f"{provider}/example",
            api_version="v1",
        )
        with pytest.raises(
            ValueError, match="api_version is only supported for Google"
        ):
            create_chat_model_from_deployment(deployment)


def test_google_factory_preserves_configured_api_version(tmp_path: Path) -> None:
    config_path = _write_toml(
        tmp_path,
        """
        [[deployments]]
        name = "google_versioned"
        model = "google/example"
        profile.max_input_tokens = 1000
        api_key = "key"
        api_version = "v1"
        """,
    )
    with patch.dict(
        os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": config_path}, clear=True
    ):
        deployment = build_chat_deployments()[0]
        model = create_chat_model_from_deployment(deployment)

    assert isinstance(model, ChatGoogleGenerativeAI)
    assert model.api_version == "v1"


def test_multi_deployment_and_agent_selection_config(tmp_path: Path) -> None:
    config_path = _write_toml(tmp_path, _base_toml())
    env = {"MODEL_PROVIDERS_CONFIG_TOML": config_path}

    with patch.dict(os.environ, env, clear=True):
        get_llm_config()
        deployments = build_chat_deployments()

        assert len(deployments) == 3
        assert deployments[0].deployment_name == "openai_fast"
        assert deployments[0].profile["max_input_tokens"] == 1047576
        assert deployments[0].timeout_ms == 60000
        assert deployments[0].max_retries == 3
        assert deployments[0].thinking_mode == "disabled"
        assert deployments[0].reasoning_effort == "high"
        assert isinstance(deployments[0].api_key, SecretStr)
        assert reveal_secret(deployments[0].api_key) == "primary-key"
        assert "primary-key" not in repr(deployments[0])
        assert deployments[1].deployment_name == "anthropic_strong"
        assert deployments[1].timeout_ms is None
        assert deployments[1].max_retries == 4
        assert deployments[1].thinking_mode == "enabled"
        assert deployments[1].thinking_budget_tokens == 12000
        assert deployments[1].reasoning_effort == "max"
        assert deployments[2].deployment_name == "google_gemini"
        assert deployments[2].max_retries == 2
        assert resolve_deployment_for_agent("issue-analyzer") == "anthropic_strong"
        assert resolve_deployment_for_agent("issue-verifier") == "google_gemini"


def test_factory_builds_provider_native_models(tmp_path: Path) -> None:
    config_path = _write_toml(tmp_path, _base_toml())
    env = {"MODEL_PROVIDERS_CONFIG_TOML": config_path}

    with patch.dict(os.environ, env, clear=True):
        analysis_deployment = resolve_chat_deployment(agent_name="issue-analyzer")
        assert analysis_deployment.deployment_name == "anthropic_strong"
        analysis_model = create_chat_model(agent_name="issue-analyzer")
        assert isinstance(analysis_model, ChatAnthropic)
        assert (
            analysis_model.profile
            and analysis_model.profile.get("max_input_tokens")
            == analysis_deployment.profile["max_input_tokens"]
        )
        assert analysis_model.max_retries == 4
        assert analysis_model.thinking == {"type": "enabled", "budget_tokens": 12000}
        assert analysis_model.output_config == {"effort": "max"}
        assert analysis_model.reasoning_effort is None
        analysis_payload = analysis_model._get_request_payload(
            [HumanMessage(content="hello")]
        )
        assert analysis_payload["thinking"] == {
            "type": "enabled",
            "budget_tokens": 12000,
        }
        assert analysis_payload["output_config"] == {"effort": "max"}
        assert "effort" not in analysis_payload

        discovery_deployment = resolve_chat_deployment(
            agent_name="repository-discovery"
        )
        assert discovery_deployment.deployment_name == "openai_fast"
        discovery_model = create_chat_model(agent_name="repository-discovery")
        assert isinstance(discovery_model, ChatOpenAI)
        assert (
            discovery_model.profile
            and discovery_model.profile.get("max_input_tokens")
            == discovery_deployment.profile["max_input_tokens"]
        )
        assert discovery_model.max_retries == 3
        assert discovery_model.openai_api_base == "https://primary.example/v1"
        assert discovery_model.request_timeout == 60.0
        assert discovery_model.extra_body == {"thinking": {"type": "disabled"}}
        assert discovery_model.reasoning_effort == "high"

        verifier_deployment = resolve_chat_deployment(agent_name="issue-verifier")
        assert verifier_deployment.deployment_name == "google_gemini"
        verifier_model = create_chat_model(agent_name="issue-verifier")
        assert isinstance(verifier_model, ChatGoogleGenerativeAI)
        assert (
            verifier_model.profile
            and verifier_model.profile.get("max_input_tokens")
            == verifier_deployment.profile["max_input_tokens"]
        )
        assert verifier_model.max_retries == 2
        assert verifier_model.base_url == "https://google.example"


def test_anthropic_factory_disables_native_telemetry_before_construction(
    tmp_path: Path,
) -> None:
    config_path = _write_toml(tmp_path, _base_toml())
    env = {"MODEL_PROVIDERS_CONFIG_TOML": config_path}
    model = SimpleNamespace(profile=None)

    def build_anthropic(**_kwargs: object) -> object:
        assert os.environ["ANTHROPIC_OPEN_TELEMETRY"] == "false"
        return model

    with (
        patch.dict(os.environ, env, clear=True),
        patch(
            "sec_review_agents.llm.factory.ChatAnthropic",
            side_effect=build_anthropic,
        ) as constructor,
    ):
        built_model = create_chat_model(agent_name="issue-analyzer")

    assert model.profile == {"max_input_tokens": 200_000}
    assert built_model is model
    constructor.assert_called_once()


def test_factory_preserves_native_capabilities_per_deployment(tmp_path: Path) -> None:
    config_path = _write_toml(tmp_path, _base_toml())
    native = {"structured_output": True, "max_input_tokens": 500}
    with (
        patch.dict(
            os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": config_path}, clear=True
        ),
        patch(
            "sec_review_agents.llm.factory.ChatOpenAI",
            side_effect=lambda **kwargs: SimpleNamespace(profile=native),
        ),
    ):
        deployment = resolve_chat_deployment_by_name("openai_fast")
        first = create_chat_model_from_deployment(deployment)
        second = create_chat_model_from_deployment(
            replace(deployment, profile={"max_input_tokens": 4096})
        )

    assert native["max_input_tokens"] == 500
    assert first.profile == {
        **native,
        "max_input_tokens": deployment.profile["max_input_tokens"],
    }
    assert second.profile == {**native, "max_input_tokens": 4096}


def test_factory_allows_call_level_deployment_override(tmp_path: Path) -> None:
    config_path = _write_toml(tmp_path, _base_toml())
    env = {"MODEL_PROVIDERS_CONFIG_TOML": config_path}

    with patch.dict(os.environ, env, clear=True):
        default_deployment = resolve_chat_deployment(agent_name="issue-analyzer")
        override_deployment = resolve_chat_deployment(
            agent_name="issue-analyzer",
            deployment_override="openai_fast",
        )
        direct_deployment = resolve_chat_deployment_by_name("openai_fast")
        override_model = create_chat_model(
            agent_name="issue-analyzer",
            deployment_override="openai_fast",
        )

    assert default_deployment.deployment_name == "anthropic_strong"
    assert override_deployment.deployment_name == "openai_fast"
    assert direct_deployment.deployment_name == "openai_fast"
    assert isinstance(override_model, ChatOpenAI)
    assert (
        override_model.profile
        and override_model.profile.get("max_input_tokens")
        == override_deployment.profile["max_input_tokens"]
    )


def test_unknown_deployment_override_is_rejected(tmp_path: Path) -> None:
    config_path = _write_toml(tmp_path, _base_toml())
    env = {"MODEL_PROVIDERS_CONFIG_TOML": config_path}

    with (
        patch.dict(os.environ, env, clear=True),
        pytest.raises(ValueError, match="Unknown chat deployment"),
    ):
        resolve_chat_deployment(
            agent_name="issue-analyzer",
            deployment_override="missing_deployment",
        )


def test_factory_allows_disabling_deployment_retries(tmp_path: Path) -> None:
    config_path = _write_toml(
        tmp_path,
        """
        [[deployments]]
        name = "anthropic_zero_retry"
        model = "anthropic/example"
        profile.max_input_tokens = 200000
        api_key = "secondary-key"
        max_retries = 0

        [agent_deployment_bindings]
        issue-analyzer = "anthropic_zero_retry"
        """,
    )
    env = {"MODEL_PROVIDERS_CONFIG_TOML": config_path}

    with patch.dict(os.environ, env, clear=True):
        analysis_model = create_chat_model(agent_name="issue-analyzer")
        assert analysis_model.max_retries == 0


def test_anthropic_effort_preserves_explicit_wire_format(tmp_path: Path) -> None:
    config_path = _write_toml(
        tmp_path,
        """
        [[deployments]]
        name = "probe"
        model = "anthropic/example"
        api_key = "key"
        profile.max_input_tokens = 1000
        profile.reasoning_output = true
        profile.reasoning_effort_levels = ["high", "xhigh"]
        reasoning_effort = "high"
        """,
    )
    with patch.dict(
        os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": config_path}, clear=True
    ):
        deployment = build_chat_deployments()[0]
        assert deployment.reasoning_effort == "high"
        model = create_chat_model_from_deployment(deployment)
    assert isinstance(model, ChatAnthropic)
    payload = model._get_request_payload([HumanMessage(content="hello")])
    assert payload["output_config"] == {"effort": "high"}
    assert "reasoning_effort" not in payload
    assert "thinking" not in payload


@pytest.mark.parametrize(
    ("provider", "extra", "expected"),
    [
        (
            "anthropic",
            'profile.reasoning_effort_levels = ["low"]',
            "profile.reasoning_effort_levels",
        ),
        (
            "openai",
            "profile.reasoning_effort_levels = []",
            "profile.reasoning_effort_levels",
        ),
        ("google", "", "unsupported for Google"),
        ("anthropic", 'profile.reasoning_effort_levels = ["ultra"]', "must be one of"),
    ],
)
def test_effort_must_match_provider_and_declared_levels(
    tmp_path: Path, provider: str, extra: str, expected: str
) -> None:
    effort = "ultra" if "ultra" in extra else "high"
    config_path = _write_toml(
        tmp_path,
        f"""
        [[deployments]]
        name = "probe"
        model = "{provider}/example"
        api_key = "key"
        profile.max_input_tokens = 1000
        reasoning_effort = "{effort}"
        {extra}
        """,
    )
    with (
        patch.dict(
            os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": config_path}, clear=True
        ),
        pytest.raises(ValueError, match=expected),
    ):
        build_chat_deployments()


@pytest.mark.parametrize(
    "key", ["streamng", "model_id", "deployment_name", "max_output_tokens"]
)
def test_unknown_deployment_field_reports_location_without_value(
    tmp_path: Path, key: str
) -> None:
    config = _base_toml().replace(
        'name = "anthropic_strong"',
        f'name = "anthropic_strong"\n{key} = "private-value"',
    )
    with (
        patch.dict(
            os.environ,
            {"MODEL_PROVIDERS_CONFIG_TOML": _write_toml(tmp_path, config)},
            clear=True,
        ),
        pytest.raises(ValueError) as exc,
    ):
        build_chat_deployments()
    assert "deployments[1]" in str(exc.value)
    assert key in str(exc.value)
    assert "private-value" not in str(exc.value)


@pytest.mark.parametrize(
    ("field", "value", "expected"),
    [
        ("thinking_mode", "sometimes", "thinking_mode must be one of"),
        ("reasoning_effort", "extreme", "reasoning_effort must be one of"),
    ],
)
def test_deployment_config_rejects_unknown_reasoning_options(
    tmp_path: Path,
    field: str,
    value: str,
    expected: str,
) -> None:
    config_path = _write_toml(
        tmp_path,
        f"""
        [[deployments]]
        name = "invalid_options"
        model = "openai/example"
        profile.max_input_tokens = 1000
        api_key = "key"
        {field} = "{value}"
        """,
    )

    with (
        patch.dict(
            os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": config_path}, clear=True
        ),
        pytest.raises(ValueError, match=expected),
    ):
        build_chat_deployments()


@pytest.mark.parametrize(
    "model_id",
    ["openai/example", "anthropic/example", "google/example"],
)
@pytest.mark.parametrize(
    ("option", "expected"),
    [("temperature = 0", 0.0), ("temperature = 1.3", 1.3), ("", None)],
)
def test_deployment_temperature_is_sent_only_when_configured(
    tmp_path: Path, model_id: str, option: str, expected: float | None
) -> None:
    """Reasoning endpoints can reject temperature, so omission must reach the wire."""
    config_path = _write_toml(
        tmp_path,
        f"""
        [[deployments]]
        name = "probe"
        model = "{model_id}"
        profile.max_input_tokens = 1000
        api_key = "key"
        {option}
        """,
    )

    with patch.dict(
        os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": config_path}, clear=True
    ):
        model = create_chat_model_from_deployment(build_chat_deployments()[0])

    if isinstance(model, ChatGoogleGenerativeAI):
        # ChatGoogleGenerativeAI substitutes its own default when unset.
        assert model.temperature == (0.7 if expected is None else expected)
        return
    payload = model._get_request_payload([HumanMessage(content="hello")])
    # Provider SDKs merge extra_body into the JSON request body.
    body = {**payload, **payload.get("extra_body", {})}
    assert body.get("temperature") == expected


@pytest.mark.parametrize(
    ("value", "expected"),
    [
        ("-0.1", "must be between 0 and 2"),
        ("2.5", "must be between 0 and 2"),
        ('"0.0"', "must be a number"),
        ("true", "must be a number"),
    ],
)
def test_deployment_config_rejects_invalid_temperature(
    tmp_path: Path, value: str, expected: str
) -> None:
    config_path = _write_toml(
        tmp_path,
        f"""
        [[deployments]]
        name = "invalid_temperature"
        model = "openai/example"
        profile.max_input_tokens = 1000
        api_key = "key"
        temperature = {value}
        """,
    )

    with (
        patch.dict(
            os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": config_path}, clear=True
        ),
        pytest.raises(ValueError, match=expected),
    ):
        build_chat_deployments()


def test_anthropic_enabled_thinking_requires_budget(tmp_path: Path) -> None:
    config_path = _write_toml(
        tmp_path,
        """
        [[deployments]]
        name = "anthropic_thinking"
        model = "anthropic/claude-example"
        profile.max_input_tokens = 1000
        api_key = "key"
        thinking_mode = "enabled"
        """,
    )

    with (
        patch.dict(
            os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": config_path}, clear=True
        ),
        pytest.raises(ValueError, match="thinking_budget_tokens is required"),
    ):
        build_chat_deployments()


def test_thinking_budget_is_rejected_for_non_anthropic_provider(
    tmp_path: Path,
) -> None:
    config_path = _write_toml(
        tmp_path,
        """
        [[deployments]]
        name = "openai_thinking"
        model = "openai/example"
        profile.max_input_tokens = 1000
        api_key = "key"
        thinking_mode = "enabled"
        thinking_budget_tokens = 12000
        """,
    )

    with (
        patch.dict(
            os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": config_path}, clear=True
        ),
        pytest.raises(ValueError, match="only supported for Anthropic"),
    ):
        build_chat_deployments()


def test_factory_rejects_blank_provider_model_parts() -> None:
    deployment = ChatDeploymentConfig(
        deployment_name="bad_model",
        model_id="openai/   ",
        profile={"max_input_tokens": 1047576},
        api_key=SecretStr("key"),
        api_base=None,
        api_version=None,
        timeout_ms=None,
        max_retries=2,
        thinking_mode=None,
        thinking_budget_tokens=None,
        reasoning_effort=None,
        use_responses_api=None,
        temperature=None,
    )

    with pytest.raises(ValueError, match="<provider>/<model>"):
        create_chat_model_from_deployment(deployment)


@pytest.mark.parametrize(
    ("key", "value"),
    [
        ("timeout_seconds", -0.1),
        ("timeout_seconds", float("nan")),
        ("timeout_seconds", float("inf")),
        ("timeout_seconds", True),
        ("max_retries", -1),
        ("max_retries", True),
        ("max_retries", 1.5),
    ],
)
def test_factory_rejects_invalid_runtime_options(key, value) -> None:
    deployment = ChatDeploymentConfig(
        deployment_name="openai_fast",
        model_id="openai/gpt-4.1-mini",
        profile={"max_input_tokens": 1047576},
        api_key=SecretStr("key"),
        api_base=None,
        api_version=None,
        timeout_ms=None,
        max_retries=2,
        thinking_mode=None,
        thinking_budget_tokens=None,
        reasoning_effort=None,
        use_responses_api=None,
        temperature=None,
    )

    with pytest.raises(ValueError, match=key):
        create_chat_model_from_deployment(deployment, **{key: value})


def test_integer_settings_accept_zero_and_numeric_strings(tmp_path, monkeypatch):
    config = (
        _base_toml()
        .replace("timeout_ms = 60000", 'timeout_ms = "0"')
        .replace("max_retries = 3", 'max_retries = "2"')
    )
    monkeypatch.setenv("MODEL_PROVIDERS_CONFIG_TOML", _write_toml(tmp_path, config))
    deployment = build_chat_deployments()[0]
    assert deployment.timeout_ms == 0
    assert deployment.max_retries == 2


@pytest.mark.parametrize(
    ("setting", "invalid"),
    [
        ("timeout_ms = 60000", "true"),
        ("timeout_ms = 60000", "inf"),
        ("max_retries = 3", "-0.5"),
        ("max_retries = 3", "false"),
        ("thinking_budget_tokens = 12000", "12000.5"),
    ],
)
def test_integer_settings_reject_lossy_conversions(
    tmp_path, monkeypatch, setting, invalid
):
    key = setting.split()[0]
    config = _base_toml().replace(setting, f"{key} = {invalid}")
    monkeypatch.setenv("MODEL_PROVIDERS_CONFIG_TOML", _write_toml(tmp_path, config))
    with pytest.raises(ValueError, match=key):
        build_chat_deployments()


def test_missing_model_provider_config_means_no_llm_config(tmp_path: Path) -> None:
    missing_path = tmp_path / "missing-model-providers.toml"
    env = {"MODEL_PROVIDERS_CONFIG_TOML": str(missing_path)}

    with patch.dict(os.environ, env, clear=True):
        llm_config = get_llm_config()

        assert llm_config.deployments == ()
        with pytest.raises(ValueError, match="config file not found"):
            get_llm_config_for_deployment_check({"issue-analyzer"})


def test_missing_default_model_provider_config_means_no_llm_config(
    tmp_path: Path,
) -> None:
    missing_path = tmp_path / "config" / "model-providers.toml"

    with (
        patch.dict(os.environ, {}, clear=True),
        patch(
            "sec_review_agents.llm.config.default_model_providers_config_path",
            return_value=missing_path,
        ),
    ):
        llm_config = get_llm_config()

        assert llm_config.deployments == ()
        with pytest.raises(ValueError, match="config file not found"):
            get_llm_config_for_deployment_check({"issue-analyzer"})


def test_deployment_check_rejects_missing_agent_bindings(tmp_path: Path) -> None:
    config_path = _write_toml(
        tmp_path,
        """
        [[deployments]]
        name = "openai_fast"
        model = "openai/gpt-4.1-mini"
        profile.max_input_tokens = 1047576
        api_key = "primary-key"
        """,
    )
    env = {"MODEL_PROVIDERS_CONFIG_TOML": config_path}

    with patch.dict(os.environ, env, clear=True):
        llm_config = get_llm_config()

        assert len(llm_config.deployments) == 1
        assert llm_config.agent_deployment_bindings == {}
        with pytest.raises(ValueError, match="agent_deployment_bindings is missing"):
            get_llm_config_for_deployment_check({"issue-analyzer"})


def test_required_agent_binding_validation_is_parameterized(tmp_path: Path) -> None:
    config_path = _write_toml(
        tmp_path,
        """
        [[deployments]]
        name = "openai_fast"
        model = "openai/gpt-4.1-mini"
        profile.max_input_tokens = 1047576
        api_key = "primary-key"

        [agent_deployment_bindings]
        issue-analyzer = "openai_fast"
        """,
    )
    env = {"MODEL_PROVIDERS_CONFIG_TOML": config_path}

    with patch.dict(os.environ, env, clear=True):
        llm_config = get_llm_config()

        validate_llm_config_for_required_agents(llm_config, {"issue-analyzer"})
        with pytest.raises(ValueError, match="issue-verifier"):
            validate_llm_config_for_required_agents(
                llm_config, {"issue-analyzer", "issue-verifier"}
            )


def test_unmapped_agent_is_rejected(tmp_path: Path) -> None:
    config_path = _write_toml(tmp_path, _base_toml())
    env = {"MODEL_PROVIDERS_CONFIG_TOML": config_path}

    with patch.dict(os.environ, env, clear=True):
        with pytest.raises(ValueError, match="No LLM deployment configured"):
            resolve_deployment_for_agent("issue-cvss")
        with pytest.raises(ValueError, match="No LLM deployment configured"):
            resolve_chat_deployment_for_agent("issue-cvss")
        with pytest.raises(ValueError, match="agent name is required"):
            resolve_deployment_for_agent(None)


def test_malformed_model_provider_config_is_not_treated_as_no_model(
    tmp_path: Path,
) -> None:
    config_path = _write_toml(tmp_path, "not = [valid")
    env = {"MODEL_PROVIDERS_CONFIG_TOML": config_path}

    with (
        patch.dict(os.environ, env, clear=True),
        pytest.raises(ValueError, match="Invalid TOML"),
    ):
        get_llm_config()


def test_invalid_deployment_config_is_not_treated_as_no_model(tmp_path: Path) -> None:
    config_path = _write_toml(
        tmp_path,
        """
        [[deployments]]
        name = "openai_fast"
        api_key = "primary-key"
        """,
    )
    env = {"MODEL_PROVIDERS_CONFIG_TOML": config_path}

    with (
        patch.dict(os.environ, env, clear=True),
        pytest.raises(ValueError, match=r"deployments\[0\].model"),
    ):
        get_llm_config()


def test_deployment_profile_overrides_native_fields_independently_of_streaming(
    tmp_path: Path,
) -> None:
    config_path = _write_toml(
        tmp_path,
        """
        [[deployments]]
        name = "probe"
        model = "openai/gpt-4.1-mini"
        api_key = "key"
        streaming = true

        [deployments.profile]
        max_input_tokens = 8192
        structured_output = false
        tool_call_streaming = false
        cache.explicit.targets = ["tools"]
        """,
    )
    with patch.dict(
        os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": config_path}, clear=True
    ):
        deployment = build_chat_deployments()[0]
        model = create_chat_model_from_deployment(deployment)
    assert isinstance(model, ChatOpenAI)
    assert model.streaming is True
    assert model.profile
    assert model.profile["max_input_tokens"] == 8192
    assert model.profile["structured_output"] is False
    assert model.profile["tool_call_streaming"] is False
    assert model.profile["cache"] == {"explicit": {"targets": ["tools"]}}
    assert model.profile["cache"] is not deployment.profile["cache"]


@pytest.mark.parametrize(
    ("fields", "expected"),
    [
        ("profile = false", "profile must be a table"),
        ("profile.max_input_tokens = true", "profile.max_input_tokens"),
        ("profile.max_input_tokens = 12.5", "profile.max_input_tokens"),
        ("profile.max_output_tokens = 0", "profile.max_output_tokens"),
        ("profile.streaming = true", "profile.streaming"),
        ('profile.tool_calling = "true"', "profile.tool_calling"),
        ("profile.cache.implicit.min_tokens = false", "profile.cache"),
    ],
)
def test_invalid_deployment_profile(tmp_path: Path, fields: str, expected: str) -> None:
    window = (
        ""
        if fields.startswith(("profile.max_input_tokens", "profile ="))
        else "profile.max_input_tokens = 8192"
    )
    config_path = _write_toml(
        tmp_path,
        f"""
        [[deployments]]
        name = "probe"
        model = "openai/example"
        api_key = "key"
        {window}
        {fields}
        """,
    )
    with (
        patch.dict(
            os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": config_path}, clear=True
        ),
        pytest.raises(ValueError, match=expected),
    ):
        build_chat_deployments()


@pytest.mark.parametrize(
    ("model_id", "option"),
    [
        ("openai/example", "use_responses_api = false"),
        ("openai/example", "use_responses_api = true"),
        ("openai/deepseek-flash", 'api_base = "https://api.deepseek.com"'),
        ("anthropic/example", ""),
        ("google/example", ""),
    ],
)
@pytest.mark.parametrize("limit", [None, 8192])
def test_only_anthropic_uses_profile_output_limit_for_requests(
    tmp_path: Path, model_id: str, option: str, limit: int | None
) -> None:
    config_path = _write_toml(
        tmp_path,
        f"""
        [[deployments]]
        name = "probe"
        model = "{model_id}"
        api_key = "key"
        {option}

        [deployments.profile]
        max_input_tokens = 100_000
        {f"max_output_tokens = {limit}" if limit else ""}
        """,
    )
    with patch.dict(
        os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": config_path}, clear=True
    ):
        model = create_chat_model_from_deployment(build_chat_deployments()[0])
    if limit is not None:
        assert model.profile and model.profile["max_output_tokens"] == limit
    if isinstance(model, ChatGoogleGenerativeAI):
        assert model._prepare_params(stop=None).max_output_tokens is None
        return
    payload = model._get_request_payload([HumanMessage(content="hello")])
    if isinstance(model, ChatAnthropic):
        assert payload["max_tokens"] == (limit or 128_000)
    else:
        body = {**payload, **payload.get("extra_body", {})}
        assert (
            not {"max_tokens", "max_completion_tokens", "max_output_tokens"}
            & body.keys()
        )


def test_missing_max_input_tokens_is_rejected(tmp_path: Path) -> None:
    config_path = _write_toml(
        tmp_path,
        """
        [[deployments]]
        name = "openai_fast"
        model = "openai/gpt-4.1-mini"
        api_key = "primary-key"
        """,
    )
    env = {"MODEL_PROVIDERS_CONFIG_TOML": config_path}

    with (
        patch.dict(os.environ, env, clear=True),
        pytest.raises(
            ValueError,
            match=r"deployments\[0\].profile.max_input_tokens is required",
        ),
    ):
        get_llm_config()


def test_non_positive_max_input_tokens_is_rejected(tmp_path: Path) -> None:
    config_path = _write_toml(
        tmp_path,
        """
        [[deployments]]
        name = "openai_fast"
        model = "openai/gpt-4.1-mini"
        profile.max_input_tokens = 0
        api_key = "primary-key"
        """,
    )
    env = {"MODEL_PROVIDERS_CONFIG_TOML": config_path}

    with (
        patch.dict(os.environ, env, clear=True),
        pytest.raises(
            ValueError,
            match=r"deployments\[0\].profile.max_input_tokens must be > 0",
        ),
    ):
        get_llm_config()


def test_unsupported_deployment_provider_is_rejected(tmp_path: Path) -> None:
    config_path = _write_toml(
        tmp_path,
        """
        [[deployments]]
        name = "ollama_local"
        model = "ollama/qwen3"
        api_key = "local-key"
        """,
    )
    env = {"MODEL_PROVIDERS_CONFIG_TOML": config_path}

    with (
        patch.dict(os.environ, env, clear=True),
        pytest.raises(ValueError, match="unsupported provider 'ollama'"),
    ):
        get_llm_config()


def test_get_llm_config_reads_config_document_once(tmp_path: Path) -> None:
    config_path = _write_toml(tmp_path, _base_toml())
    env = {"MODEL_PROVIDERS_CONFIG_TOML": config_path}

    with (
        patch.dict(os.environ, env, clear=True),
        patch(
            "sec_review_agents.llm.config._load_config_document",
            wraps=llm_config_module._load_config_document,
        ) as load_config_document,
    ):
        llm_config = get_llm_config()

    assert len(llm_config.deployments) == 3
    load_config_document.assert_called_once_with(required=False)


def test_create_chat_model_reads_config_document_once(tmp_path: Path) -> None:
    config_path = _write_toml(tmp_path, _base_toml())
    env = {"MODEL_PROVIDERS_CONFIG_TOML": config_path}

    with (
        patch.dict(os.environ, env, clear=True),
        patch(
            "sec_review_agents.llm.config._load_config_document",
            wraps=llm_config_module._load_config_document,
        ) as load_config_document,
    ):
        model = create_chat_model(agent_name="issue-analyzer")

    assert type(model).__name__ == "ChatAnthropic"
    load_config_document.assert_called_once_with(required=False)


@pytest.mark.parametrize(
    "model_id",
    ["openai/example", "anthropic/example", "google/example"],
)
@pytest.mark.parametrize(
    ("option", "expected"), [("streaming = true", True), ("", None)]
)
def test_deployment_streaming_is_set_only_when_configured(
    tmp_path: Path, model_id: str, option: str, expected: bool | None
) -> None:
    """An explicit model `streaming` field forces even untagged internal calls to stream."""
    config_path = _write_toml(
        tmp_path,
        f"""
        [[deployments]]
        name = "probe"
        model = "{model_id}"
        profile.max_input_tokens = 1000
        api_key = "key"
        {option}
        """,
    )

    with patch.dict(
        os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": config_path}, clear=True
    ):
        model = create_chat_model_from_deployment(build_chat_deployments()[0])

    if expected is None:
        assert "streaming" not in model.model_fields_set
    else:
        assert model.streaming is expected


def test_deployment_config_rejects_non_boolean_streaming(tmp_path: Path) -> None:
    config_path = _write_toml(
        tmp_path,
        """
        [[deployments]]
        name = "invalid_streaming"
        model = "openai/example"
        profile.max_input_tokens = 1000
        api_key = "key"
        streaming = "true"
        """,
    )

    with (
        patch.dict(
            os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": config_path}, clear=True
        ),
        pytest.raises(ValueError, match="streaming must be a boolean"),
    ):
        build_chat_deployments()


@pytest.mark.parametrize("provider", ["openai", "anthropic", "google"])
@pytest.mark.parametrize("value", ["true", "false", None])
def test_deployment_controls_finish_signal_check(
    tmp_path: Path, provider: str, value: str | None
) -> None:
    option = "" if value is None else f"require_finish_signal = {value}"
    config_path = _write_toml(
        tmp_path,
        f"""
        [[deployments]]
        name = "probe"
        model = "{provider}/example"
        profile.max_input_tokens = 1000
        api_key = "test"
        {option}
        """,
    )
    with patch.dict(os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": config_path}):
        model = create_chat_model_from_deployment(build_chat_deployments()[0])
    assert model.require_finish_signal is (value == "true")


@pytest.mark.parametrize("value", ['"true"', "1"])
def test_deployment_rejects_non_boolean_finish_signal_check(
    tmp_path: Path, value: str
) -> None:
    config_path = _write_toml(
        tmp_path,
        f"""
        [[deployments]]
        name = "probe"
        model = "openai/example"
        profile.max_input_tokens = 1000
        api_key = "test"
        require_finish_signal = {value}
        """,
    )
    with (
        patch.dict(os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": config_path}),
        pytest.raises(ValueError, match="require_finish_signal must be a boolean"),
    ):
        build_chat_deployments()

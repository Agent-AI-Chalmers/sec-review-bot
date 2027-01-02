import os
from collections.abc import Iterator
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

_PROVIDERS = """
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


@pytest.fixture
def config_path(tmp_path: Path) -> Iterator[Path]:
    """Keep provider SDK defaults and credentials isolated from the developer's environment."""
    path = tmp_path / "model-providers.toml"
    with patch.dict(os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": str(path)}, clear=True):
        yield path


def _deployment_toml(
    model_id: str = "openai/example",
    options: str = "",
    *,
    profile: str = "profile.max_input_tokens = 1000",
) -> str:
    return f"""
        [[deployments]]
        name = "probe"
        model = "{model_id}"
        api_key = "key"
        {options}
        {profile}
    """


def test_multi_deployment_and_agent_selection_config(config_path: Path) -> None:
    config_path.write_text(_PROVIDERS)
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
    assert deployments[1].api_base is None
    assert deployments[1].timeout_ms is None
    assert deployments[1].max_retries == 4
    assert deployments[1].thinking_mode == "enabled"
    assert deployments[1].thinking_budget_tokens == 12000
    assert deployments[1].reasoning_effort == "max"
    assert deployments[2].deployment_name == "google_gemini"
    assert deployments[2].max_retries == 2
    assert resolve_deployment_for_agent("issue-analyzer") == "anthropic_strong"
    assert resolve_deployment_for_agent("issue-verifier") == "google_gemini"


def test_factory_builds_provider_native_models(config_path: Path) -> None:
    config_path.write_text(_PROVIDERS)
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
    assert analysis_model.anthropic_api_key.get_secret_value() == "secondary-key"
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

    discovery_deployment = resolve_chat_deployment(agent_name="repository-discovery")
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
    config_path: Path,
) -> None:
    config_path.write_text(_PROVIDERS)
    model = SimpleNamespace(profile=None)

    def build_anthropic(**_kwargs: object) -> object:
        assert os.environ["ANTHROPIC_OPEN_TELEMETRY"] == "false"
        return model

    with patch(
        "sec_review_agents.llm.factory.ChatAnthropic",
        side_effect=build_anthropic,
    ) as constructor:
        built_model = create_chat_model(agent_name="issue-analyzer")

    assert model.profile == {"max_input_tokens": 200_000}
    assert built_model is model
    constructor.assert_called_once()


def test_factory_preserves_native_capabilities_per_deployment(
    config_path: Path,
) -> None:
    config_path.write_text(_PROVIDERS)
    native = {"structured_output": True, "max_input_tokens": 500}
    with patch(
        "sec_review_agents.llm.factory.ChatOpenAI",
        side_effect=lambda **kwargs: SimpleNamespace(profile=native),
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


def test_factory_allows_call_level_deployment_override(config_path: Path) -> None:
    config_path.write_text(_PROVIDERS)
    assert (
        resolve_chat_deployment(agent_name="issue-analyzer").deployment_name
        == "anthropic_strong"
    )
    override = resolve_chat_deployment(
        agent_name="issue-analyzer", deployment_override="openai_fast"
    )
    assert override == resolve_chat_deployment_by_name("openai_fast")
    model = create_chat_model(
        agent_name="issue-analyzer", deployment_override="openai_fast"
    )
    assert isinstance(model, ChatOpenAI)
    assert (
        model.profile
        and model.profile["max_input_tokens"] == override.profile["max_input_tokens"]
    )


@pytest.mark.parametrize(
    ("override", "error"),
    [
        ("missing_deployment", "Unknown chat deployment"),
        ("  ", "non-empty"),
        ("", "non-empty"),
    ],
)
def test_bad_override_does_not_fall_back_to_agent_binding(
    config_path: Path, override: str, error: str
) -> None:
    config_path.write_text(_PROVIDERS)
    with pytest.raises(ValueError, match=error):
        resolve_chat_deployment(
            agent_name="issue-analyzer", deployment_override=override
        )


def test_agent_keys_normalize_at_configuration_and_lookup(config_path: Path) -> None:
    config_path.write_text(
        _deployment_toml()
        + """
        [agent_deployment_bindings]
        " Issue_Analyzer " = " probe "
    """
    )
    config = get_llm_config_for_deployment_check({"issue-analyzer"})
    assert config.agent_deployment_bindings == {"issue-analyzer": "probe"}
    assert (
        resolve_chat_deployment_for_agent(" ISSUE_ANALYZER ").deployment_name == "probe"
    )
    with pytest.raises(ValueError, match="issue-verifier"):
        validate_llm_config_for_required_agents(
            config, {"issue-analyzer", "issue-verifier"}
        )


@pytest.mark.parametrize(
    ("binding", "error"),
    [
        ('[agent_deployment_bindings]\nissue-analyzer = "absent"', "absent"),
        ('[agent_deployment_bindings]\n"" = "probe"', "empty agent key"),
        ('[agent_deployment_bindings]\nissue-analyzer = ""', "unknown deployment"),
        ('agent_deployment_bindings = "probe"', "agent_deployment_bindings"),
        ('default_deployment = "probe"', "default_deployment"),
        ("agent_deployments = {}", "agent_deployments"),
        ("stage_deployments = {}", "stage_deployments"),
    ],
)
def test_invalid_bindings_are_rejected_when_loading_config(
    config_path: Path, binding: str, error: str
) -> None:
    config_path.write_text(binding + _deployment_toml())
    with pytest.raises(ValueError, match=error):
        get_llm_config()


def test_deployment_check_rejects_missing_agent_bindings(config_path: Path) -> None:
    config_path.write_text(_deployment_toml())
    config = get_llm_config()
    assert len(config.deployments) == 1
    assert config.agent_deployment_bindings == {}
    with pytest.raises(ValueError, match="agent_deployment_bindings is missing"):
        get_llm_config_for_deployment_check({"issue-analyzer"})


def test_unmapped_agent_is_rejected(config_path: Path) -> None:
    config_path.write_text(_PROVIDERS)
    with pytest.raises(ValueError, match="No LLM deployment configured"):
        resolve_deployment_for_agent("issue-cvss")
    with pytest.raises(ValueError, match="No LLM deployment configured"):
        resolve_chat_deployment_for_agent("issue-cvss")
    with pytest.raises(ValueError, match="agent name is required"):
        resolve_deployment_for_agent(None)


@pytest.mark.parametrize("use_default", [True, False])
def test_missing_config_is_only_optional_for_runtime_lookup(
    tmp_path: Path, use_default: bool
) -> None:
    default_path = tmp_path / "default.toml"
    env = {}
    if not use_default:
        default_path.write_text(_PROVIDERS)
        env["MODEL_PROVIDERS_CONFIG_TOML"] = str(tmp_path / "missing.toml")
    with (
        patch.dict(os.environ, env, clear=True),
        patch.object(
            llm_config_module,
            "default_model_providers_config_path",
            return_value=default_path,
        ),
    ):
        config = get_llm_config()
        assert config.deployments == ()
        assert config.agent_deployment_bindings == {}
        with pytest.raises(ValueError, match="config file not found"):
            get_llm_config_for_deployment_check({"issue-analyzer"})
        with pytest.raises(ValueError, match="config file not found"):
            build_chat_deployments()
        if use_default:
            default_path.write_text(_PROVIDERS)
            assert resolve_deployment_for_agent("issue-analyzer") == "anthropic_strong"


@pytest.mark.parametrize(
    ("document", "error"),
    [
        ("not = [valid", "Invalid TOML"),
        ("[deployments]\nname='probe'", "non-empty TOML array"),
        ("deployments = []", "non-empty TOML array"),
        ("deployments = [false]", r"deployments\[0\]"),
        (_deployment_toml() * 2, "Duplicate deployment name"),
        ('[[deployments]]\nname = "probe"', r"deployments\[0\].model"),
        ('[[deployments]]\nmodel = "openai/example"', r"deployments\[0\].name"),
        (
            '[[deployments]]\nname = "probe"\nmodel = "openai/example"\nprofile.max_input_tokens = 1',
            r"deployments\[0\].api_key",
        ),
        (
            _deployment_toml("ollama/example"),
            r"deployments\[0\].model.*unsupported provider 'ollama'",
        ),
    ],
    ids=[
        "malformed",
        "not-list",
        "empty",
        "not-table",
        "duplicate",
        "no-model",
        "no-name",
        "no-key",
        "unsupported",
    ],
)
def test_invalid_config_is_not_treated_as_no_model(
    config_path: Path, document: str, error: str
) -> None:
    config_path.write_text(document)
    with pytest.raises(ValueError, match=error):
        get_llm_config()


@pytest.mark.parametrize("entrypoint", ["config", "factory"])
def test_loads_one_config_snapshot_per_call(config_path: Path, entrypoint: str) -> None:
    config_path.write_text(_PROVIDERS)
    with patch.object(
        llm_config_module,
        "_load_config_document",
        wraps=llm_config_module._load_config_document,
    ) as load:
        if entrypoint == "config":
            assert len(get_llm_config().deployments) == 3
        else:
            assert isinstance(
                create_chat_model(agent_name="issue-analyzer"), ChatAnthropic
            )
    load.assert_called_once_with(required=False)


@pytest.mark.parametrize(
    "key", ["streamng", "model_id", "deployment_name", "max_output_tokens"]
)
def test_unknown_deployment_field_reports_location_without_value(
    config_path: Path, key: str
) -> None:
    config_path.write_text(
        _PROVIDERS.replace(
            'name = "anthropic_strong"',
            f'name = "anthropic_strong"\n{key} = "private-value"',
        )
    )
    with pytest.raises(ValueError) as exc:
        build_chat_deployments()
    assert "deployments[1]" in str(exc.value)
    assert key in str(exc.value)
    assert "private-value" not in str(exc.value)


@pytest.mark.parametrize(
    ("provider", "options", "error"),
    [
        ("openai", 'api_version = "v1"', "api_version is only supported for Google"),
        ("anthropic", 'api_version = "v1"', "api_version is only supported for Google"),
        ("openai", 'thinking_mode = "sometimes"', "thinking_mode must be one of"),
        (
            "anthropic",
            'thinking_mode = "enabled"',
            "thinking_budget_tokens is required",
        ),
        (
            "openai",
            'thinking_mode = "enabled"\nthinking_budget_tokens = 12000',
            "only supported for Anthropic",
        ),
        ("anthropic", "thinking_budget_tokens = 0", "thinking_budget_tokens"),
        ("anthropic", 'thinking_budget_tokens = ""', "thinking_budget_tokens"),
        ("anthropic", "thinking_budget_tokens = 12000.5", "thinking_budget_tokens"),
        (
            "anthropic",
            'reasoning_effort = "high"\nprofile.reasoning_effort_levels = ["low"]',
            "profile.reasoning_effort_levels",
        ),
        (
            "openai",
            'reasoning_effort = "high"\nprofile.reasoning_effort_levels = []',
            "profile.reasoning_effort_levels",
        ),
        ("google", 'reasoning_effort = "high"', "unsupported for Google"),
        (
            "anthropic",
            'reasoning_effort = "ultra"\nprofile.reasoning_effort_levels = ["ultra"]',
            "reasoning_effort must be one of",
        ),
        ("openai", 'reasoning_effort = "extreme"', "reasoning_effort must be one of"),
    ],
)
def test_provider_options_must_match_supported_capabilities(
    config_path: Path, provider: str, options: str, error: str
) -> None:
    config_path.write_text(_deployment_toml(f"{provider}/example", options))
    with pytest.raises(ValueError, match=error) as exc:
        build_chat_deployments()
    assert "deployments[0]" in str(exc.value)


@pytest.mark.parametrize(
    ("option", "error"),
    [
        ('streaming = "true"', "streaming must be a boolean"),
        ('require_finish_signal = "true"', "require_finish_signal must be a boolean"),
        ("require_finish_signal = 1", "require_finish_signal must be a boolean"),
        ("temperature = -0.1", "temperature must be between"),
        ("temperature = 2.5", "temperature must be between"),
        ('temperature = "0.0"', "temperature must be a number"),
        ("temperature = true", "temperature must be a number"),
        ("timeout_ms = true", "timeout_ms"),
        ("timeout_ms = inf", "timeout_ms"),
        ("timeout_ms = -1", "timeout_ms"),
        ('timeout_ms = "later"', "timeout_ms"),
        ("max_retries = -0.5", "max_retries"),
        ("max_retries = false", "max_retries"),
        ('max_retries = " "', "max_retries"),
    ],
)
def test_invalid_deployment_options_identify_the_field(
    config_path: Path, option: str, error: str
) -> None:
    config_path.write_text(_deployment_toml(options=option))
    with pytest.raises(ValueError, match=error) as exc:
        build_chat_deployments()
    assert "deployments[0]" in str(exc.value)


def test_integer_settings_keep_zero_distinct_from_omission(config_path: Path) -> None:
    config_path.write_text(
        _deployment_toml(options='timeout_ms = "0"\nmax_retries = "3"')
    )
    (deployment,) = build_chat_deployments()
    assert deployment.timeout_ms == 0
    assert deployment.max_retries == 3

    config_path.write_text(
        _deployment_toml("anthropic/example", 'timeout_ms = "  "\nmax_retries = 0')
    )
    (deployment,) = build_chat_deployments()
    assert deployment.timeout_ms is None
    assert create_chat_model_from_deployment(deployment).max_retries == 0


@pytest.mark.parametrize(
    ("profile", "error"),
    [
        ("", "profile.max_input_tokens is required"),
        ("profile.max_input_tokens = 0", "profile.max_input_tokens must be > 0"),
        ("profile = false", "profile must be a table"),
        ("profile.max_input_tokens = true", "profile.max_input_tokens"),
        ("profile.max_input_tokens = 12.5", "profile.max_input_tokens"),
        (
            "profile.max_input_tokens = 1000\nprofile.max_output_tokens = 0",
            "profile.max_output_tokens",
        ),
        (
            "profile.max_input_tokens = 1000\nprofile.streaming = true",
            "profile.streaming",
        ),
        (
            'profile.max_input_tokens = 1000\nprofile.tool_calling = "true"',
            "profile.tool_calling",
        ),
        (
            "profile.max_input_tokens = 1000\nprofile.cache.implicit.min_tokens = false",
            "profile.cache",
        ),
    ],
)
def test_invalid_deployment_profile(
    config_path: Path, profile: str, error: str
) -> None:
    config_path.write_text(_deployment_toml(profile=profile))
    with pytest.raises(ValueError, match=error) as exc:
        get_llm_config()
    assert "deployments[0]" in str(exc.value)


def test_positive_token_limits_accept_one(config_path: Path) -> None:
    config_path.write_text(
        _deployment_toml(
            "anthropic/example",
            "thinking_budget_tokens = 1",
            profile="profile.max_input_tokens = 1\nprofile.max_output_tokens = 1",
        )
    )
    (deployment,) = build_chat_deployments()
    assert deployment.profile == {"max_input_tokens": 1, "max_output_tokens": 1}
    assert deployment.thinking_budget_tokens == 1


@pytest.mark.parametrize("provider", ["openai", "anthropic"])
def test_factory_rejects_unsupported_api_version_without_config_loading(
    deployment: ChatDeploymentConfig, provider: str
) -> None:
    versioned = replace(deployment, model_id=f"{provider}/example", api_version="v1")
    with pytest.raises(ValueError, match="api_version is only supported for Google"):
        create_chat_model_from_deployment(versioned)


@pytest.mark.parametrize("model_id", ["openai/   ", " /model", "model"])
def test_factory_rejects_missing_provider_model_parts(
    deployment: ChatDeploymentConfig, model_id: str
) -> None:
    with pytest.raises(ValueError, match="<provider>/<model>"):
        create_chat_model_from_deployment(replace(deployment, model_id=model_id))


def test_factory_rejects_unknown_provider(deployment: ChatDeploymentConfig) -> None:
    with pytest.raises(ValueError, match="ollama"):
        create_chat_model_from_deployment(
            replace(deployment, model_id="ollama/example")
        )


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
def test_factory_rejects_invalid_runtime_options(deployment, key, value) -> None:
    with pytest.raises(ValueError, match=key):
        create_chat_model_from_deployment(deployment, **{key: value})


@pytest.mark.parametrize("provider", ["openai", "anthropic", "google"])
@pytest.mark.parametrize(
    ("override", "expected"), [(None, 5.0), (0, None), (0.75, 0.75)]
)
def test_runtime_overrides_preserve_zero_and_subsecond_timeouts(
    config_path: Path, provider: str, override: float | None, expected: float | None
) -> None:
    config_path.write_text(
        _deployment_toml(
            f"{provider}/owner/example",
            """
        api_base = "https://relay.example/v1"
        timeout_ms = 5000
        max_retries = 2
    """,
        )
    )
    (settings,) = build_chat_deployments()
    model = create_chat_model_from_deployment(
        settings, timeout_seconds=override, max_retries=0
    )
    assert model.model == "owner/example"
    assert model.max_retries == 0
    if isinstance(model, ChatAnthropic):
        assert model.anthropic_api_url == "https://relay.example/v1"
        assert model.default_request_timeout == expected
    elif isinstance(model, ChatOpenAI):
        assert model.request_timeout == expected
    else:
        assert model.timeout == expected


def test_google_factory_preserves_configured_api_version(config_path: Path) -> None:
    config_path.write_text(_deployment_toml("google/example", 'api_version = "v1"'))
    model = create_chat_model_from_deployment(build_chat_deployments()[0])
    assert isinstance(model, ChatGoogleGenerativeAI)
    assert model.api_version == "v1"


def test_anthropic_effort_preserves_explicit_wire_format(config_path: Path) -> None:
    config_path.write_text(
        _deployment_toml(
            "anthropic/example",
            """
        profile.reasoning_output = true
        profile.reasoning_effort_levels = ["high", "xhigh"]
        reasoning_effort = "high"
    """,
        )
    )
    model = create_chat_model_from_deployment(build_chat_deployments()[0])
    assert isinstance(model, ChatAnthropic)
    payload = model._get_request_payload([HumanMessage(content="hello")])
    assert payload["output_config"] == {"effort": "high"}
    assert "reasoning_effort" not in payload
    assert "thinking" not in payload


def test_openai_can_request_effort_beyond_anthropic_levels(config_path: Path) -> None:
    config_path.write_text(_deployment_toml(options='reasoning_effort = "ultra"'))
    model = create_chat_model_from_deployment(build_chat_deployments()[0])
    assert model.reasoning_effort == "ultra"


def test_deployment_profile_overrides_native_fields_independently_of_streaming(
    config_path: Path,
) -> None:
    config_path.write_text(
        _deployment_toml(
            "openai/gpt-4.1-mini",
            "streaming = true",
            profile="""
        [deployments.profile]
        max_input_tokens = 8192
        structured_output = false
        tool_call_streaming = false
        cache.explicit.targets = ["tools"]
    """,
        )
    )
    (deployment,) = build_chat_deployments()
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
    config_path: Path, model_id: str, option: str, limit: int | None
) -> None:
    if limit is not None:
        option += f"\nprofile.max_output_tokens = {limit}"
    config_path.write_text(_deployment_toml(model_id, option))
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


@pytest.mark.parametrize("provider", ["openai", "anthropic", "google"])
@pytest.mark.parametrize("temperature", [0, 1.3, 2, None])
def test_deployment_temperature_is_sent_only_when_configured(
    config_path: Path, provider: str, temperature: float | None
) -> None:
    """Reasoning endpoints can reject temperature, so omission must reach the wire."""
    option = f"temperature = {temperature}" if temperature is not None else ""
    config_path.write_text(_deployment_toml(f"{provider}/example", option))
    model = create_chat_model_from_deployment(build_chat_deployments()[0])
    if isinstance(model, ChatGoogleGenerativeAI):
        # ChatGoogleGenerativeAI substitutes its own default when unset.
        assert model.temperature == (0.7 if temperature is None else temperature)
        return
    payload = model._get_request_payload([HumanMessage(content="hello")])
    body = {**payload, **payload.get("extra_body", {})}
    if temperature is None:
        assert "temperature" not in body
    else:
        assert body["temperature"] == temperature


@pytest.mark.parametrize("provider", ["openai", "anthropic", "google"])
@pytest.mark.parametrize(
    ("options", "streaming", "require_finish"),
    [
        ("", False, False),
        ("streaming = true\nrequire_finish_signal = false", True, False),
        ("streaming = false\nrequire_finish_signal = true", False, True),
        ("streaming = true\nrequire_finish_signal = true", True, True),
    ],
)
def test_streaming_and_finish_signal_are_independent(
    config_path: Path,
    provider: str,
    options: str,
    streaming: bool,
    require_finish: bool,
) -> None:
    """An explicit model streaming field forces even untagged internal calls to stream."""
    config_path.write_text(_deployment_toml(f"{provider}/example", options))
    model = create_chat_model_from_deployment(build_chat_deployments()[0])
    if streaming:
        assert model.streaming is True
    else:
        assert "streaming" not in model.model_fields_set
    assert model.require_finish_signal is require_finish

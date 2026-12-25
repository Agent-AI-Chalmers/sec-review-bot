import os
import tomllib
from dataclasses import dataclass, fields
from pathlib import Path
from typing import Any

from langchain_core.language_models import ModelProfile
from pydantic import SecretStr, TypeAdapter, ValidationError

from sec_review_agents.utils.package_paths import default_model_providers_config_path

DEFAULT_CHAT_DEPLOYMENT_MAX_RETRIES = 2
SUPPORTED_CHAT_DEPLOYMENT_PROVIDERS = frozenset({"openai", "anthropic", "google"})
SUPPORTED_THINKING_MODES = frozenset({"enabled", "disabled"})
SUPPORTED_REASONING_EFFORTS = frozenset(
    {"none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"}
)
SUPPORTED_ANTHROPIC_EFFORTS = frozenset({"low", "medium", "high", "xhigh", "max"})


@dataclass(frozen=True)
class ChatDeploymentConfig:
    deployment_name: str
    model_id: str
    profile: ModelProfile
    api_key: SecretStr
    api_base: str | None
    api_version: str | None
    timeout_ms: int | None
    max_retries: int
    thinking_mode: str | None  # enabled disabled
    thinking_budget_tokens: int | None
    reasoning_effort: str | None  # none minimal low medium high xhigh max ultra
    use_responses_api: bool | None
    # None omits temperature so the provider default applies; reasoning endpoints
    # may reject or ignore an explicit value.
    temperature: float | None
    # Endpoints that accept only streamed responses need every call to stream,
    # including internal calls such as summarization that do not stream by default.
    streaming: bool = False
    require_finish_signal: bool = False


@dataclass(frozen=True)
class LlmConfig:
    agent_deployment_bindings: dict[str, str]
    deployments: tuple[ChatDeploymentConfig, ...]


def _optional_env(name: str) -> str | None:
    value = (os.environ.get(name) or "").strip()
    return value or None


def _normalize_agent_key(agent_name: str | None) -> str:
    return str(agent_name or "").strip().lower().replace("_", "-")


def _resolve_config_toml_path() -> Path:
    configured = _optional_env("MODEL_PROVIDERS_CONFIG_TOML")
    if configured:
        return Path(configured).expanduser().resolve()
    return default_model_providers_config_path()


def resolve_config_toml_path() -> Path:
    return _resolve_config_toml_path()


def _load_config_document(required: bool) -> dict[str, Any] | None:
    config_path = _resolve_config_toml_path()
    if not config_path.exists():
        if required:
            raise ValueError(
                f"Model providers config file not found: {config_path}. "
                "Set MODEL_PROVIDERS_CONFIG_TOML to a valid TOML file path."
            )
        return None

    try:
        with config_path.open("rb") as handle:
            payload = tomllib.load(handle)
    except tomllib.TOMLDecodeError as error:
        raise ValueError(f"Invalid TOML in {config_path}: {error}") from error

    if not isinstance(payload, dict):
        raise ValueError(
            f"Model providers config root must be a TOML table: {config_path}"
        )

    return payload


def _require_string(mapping: dict[str, Any], key: str, *, ctx: str) -> str:
    value = str(mapping.get(key) or "").strip()
    if not value:
        raise ValueError(f"{ctx}.{key} is required")
    return value


def split_provider_model(model_id: str) -> tuple[str, str]:
    provider, separator, provider_model = model_id.partition("/")
    provider = provider.strip().lower()
    provider_model = provider_model.strip()
    if not separator or not provider or not provider_model:
        raise ValueError(
            f"Deployment model '{model_id}' must use '<provider>/<model>' format, "
            "for example 'openai/glm-5.1'."
        )
    return provider, provider_model


def _validate_supported_provider(model_id: str, *, ctx: str) -> None:
    provider, _provider_model = split_provider_model(model_id)
    if provider not in SUPPORTED_CHAT_DEPLOYMENT_PROVIDERS:
        supported = ", ".join(sorted(SUPPORTED_CHAT_DEPLOYMENT_PROVIDERS))
        raise ValueError(
            f"{ctx}.model uses unsupported provider '{provider}'. "
            f"Supported providers are: {supported}."
        )


def _optional_int(mapping: dict[str, Any], key: str, *, ctx: str) -> int | None:
    if key not in mapping:
        return None
    value = mapping.get(key)
    if value is None or str(value).strip() == "":
        return None
    if type(value) not in (int, str):
        raise ValueError(f"{ctx}.{key} must be an integer")
    try:
        parsed = int(value)
    except ValueError as error:
        raise ValueError(f"{ctx}.{key} must be an integer") from error
    if parsed < 0:
        raise ValueError(f"{ctx}.{key} must be >= 0")
    return parsed


def _require_positive_int(mapping: dict[str, Any], key: str, *, ctx: str) -> int:
    if key not in mapping:
        raise ValueError(f"{ctx}.{key} is required")
    parsed = _optional_int(mapping, key, ctx=ctx)
    if parsed is None:
        raise ValueError(f"{ctx}.{key} is required")
    if parsed <= 0:
        raise ValueError(f"{ctx}.{key} must be > 0")
    return parsed


_DEPLOYMENT_KEYS = frozenset(field.name for field in fields(ChatDeploymentConfig)) - {
    "deployment_name",
    "model_id",
} | {"name", "model"}
_PROFILE_ADAPTER = TypeAdapter(ModelProfile)


def _deployment_profile(item: dict[str, Any], *, ctx: str) -> ModelProfile:
    raw = item.get("profile", {})
    if not isinstance(raw, dict):
        raise ValueError(f"{ctx}.profile must be a table")
    try:
        profile = _PROFILE_ADAPTER.validate_python(raw, strict=True, extra="forbid")
    except ValidationError as error:
        problem = error.errors(include_input=False)[0]
        path = ".".join(map(str, problem["loc"]))
        raise ValueError(f"{ctx}.profile.{path}: {problem['msg']}") from None
    if "max_input_tokens" not in profile:
        raise ValueError(f"{ctx}.profile.max_input_tokens is required")
    if profile["max_input_tokens"] <= 0:
        raise ValueError(f"{ctx}.profile.max_input_tokens must be > 0")
    if "max_output_tokens" in profile and profile["max_output_tokens"] <= 0:
        raise ValueError(f"{ctx}.profile.max_output_tokens must be > 0")
    return profile


def _optional_choice(
    mapping: dict[str, Any],
    key: str,
    *,
    ctx: str,
    allowed: frozenset[str],
) -> str | None:
    value = str(mapping.get(key) or "").strip().lower()
    if not value:
        return None
    if value not in allowed:
        choices = ", ".join(sorted(allowed))
        raise ValueError(f"{ctx}.{key} must be one of: {choices}")
    return value


def _optional_temperature(
    mapping: dict[str, Any], key: str, *, ctx: str
) -> float | None:
    if key not in mapping:
        return None
    value = mapping[key]
    if isinstance(value, bool) or not isinstance(value, int | float):
        raise ValueError(f"{ctx}.{key} must be a number")
    if not 0 <= value <= 2:
        raise ValueError(f"{ctx}.{key} must be between 0 and 2")
    return float(value)


def reveal_secret(secret: SecretStr) -> str:
    return secret.get_secret_value()


def _build_chat_deployments_from_payload(
    payload: dict[str, Any],
) -> list[ChatDeploymentConfig]:
    deployments_node = payload.get("deployments")
    if not isinstance(deployments_node, list) or not deployments_node:
        raise ValueError(
            "deployments must be a non-empty TOML array-of-tables in the model providers config"
        )

    deployments: list[ChatDeploymentConfig] = []
    seen_names: set[str] = set()

    for index, item in enumerate(deployments_node):
        if not isinstance(item, dict):
            raise ValueError(f"deployments[{index}] must be a table")

        unknown = item.keys() - _DEPLOYMENT_KEYS
        if unknown:
            raise ValueError(
                f"deployments[{index}] has unknown fields: {', '.join(sorted(unknown))}"
            )

        deployment_name = _require_string(item, "name", ctx=f"deployments[{index}]")
        model_id = _require_string(item, "model", ctx=f"deployments[{index}]")
        _validate_supported_provider(model_id, ctx=f"deployments[{index}]")
        profile = _deployment_profile(item, ctx=f"deployments[{index}]")
        api_key = _require_string(item, "api_key", ctx=f"deployments[{index}]")
        api_base = str(item.get("api_base") or "").strip() or None
        api_version = str(item.get("api_version") or "").strip() or None
        timeout_ms = _optional_int(item, "timeout_ms", ctx=f"deployments[{index}]")
        max_retries = (
            _optional_int(item, "max_retries", ctx=f"deployments[{index}]")
            if "max_retries" in item
            else DEFAULT_CHAT_DEPLOYMENT_MAX_RETRIES
        )
        if max_retries is None:
            raise ValueError(
                f"deployments[{index}].max_retries must be an integer >= 0"
            )
        thinking_mode = _optional_choice(
            item,
            "thinking_mode",
            ctx=f"deployments[{index}]",
            allowed=SUPPORTED_THINKING_MODES,
        )
        thinking_budget_tokens = (
            _require_positive_int(
                item,
                "thinking_budget_tokens",
                ctx=f"deployments[{index}]",
            )
            if "thinking_budget_tokens" in item
            else None
        )
        provider, _provider_model = split_provider_model(model_id)
        if api_version is not None and provider != "google":
            raise ValueError(
                f"deployments[{index}].api_version is only supported for Google deployments"
            )
        use_responses_api = item.get("use_responses_api")
        if "use_responses_api" in item:
            if not isinstance(use_responses_api, bool):
                raise ValueError(
                    f"deployments[{index}].use_responses_api must be a boolean"
                )
            if provider != "openai":
                raise ValueError(
                    f"deployments[{index}].use_responses_api is only supported "
                    "for OpenAI-compatible deployments"
                )
        if provider != "anthropic" and thinking_budget_tokens is not None:
            raise ValueError(
                f"deployments[{index}].thinking_budget_tokens is only supported "
                "for Anthropic deployments"
            )
        if (
            provider == "anthropic"
            and thinking_mode == "enabled"
            and (thinking_budget_tokens is None)
        ):
            raise ValueError(
                f"deployments[{index}].thinking_budget_tokens is required when "
                "thinking_mode is enabled for Anthropic deployments"
            )
        reasoning_effort = _optional_choice(
            item,
            "reasoning_effort",
            ctx=f"deployments[{index}]",
            allowed=SUPPORTED_ANTHROPIC_EFFORTS
            if provider == "anthropic"
            else SUPPORTED_REASONING_EFFORTS,
        )
        if reasoning_effort is not None:
            if provider == "google":
                raise ValueError(
                    f"deployments[{index}].reasoning_effort is unsupported for Google deployments"
                )
            levels = profile.get("reasoning_effort_levels")
            if levels is not None and reasoning_effort not in levels:
                raise ValueError(
                    f"deployments[{index}].reasoning_effort must be listed in profile.reasoning_effort_levels"
                )
        temperature = _optional_temperature(
            item, "temperature", ctx=f"deployments[{index}]"
        )
        streaming = item.get("streaming", False)
        if not isinstance(streaming, bool):
            raise ValueError(f"deployments[{index}].streaming must be a boolean")
        require_finish_signal = item.get("require_finish_signal", False)
        if not isinstance(require_finish_signal, bool):
            raise ValueError(
                f"deployments[{index}].require_finish_signal must be a boolean"
            )

        if deployment_name in seen_names:
            raise ValueError(
                f"Duplicate deployment name in model providers config: {deployment_name}"
            )

        seen_names.add(deployment_name)
        deployments.append(
            ChatDeploymentConfig(
                deployment_name=deployment_name,
                model_id=model_id,
                profile=profile,
                api_key=SecretStr(api_key),
                api_base=api_base,
                api_version=api_version,
                timeout_ms=timeout_ms,
                max_retries=max_retries,
                thinking_mode=thinking_mode,
                thinking_budget_tokens=thinking_budget_tokens,
                reasoning_effort=reasoning_effort,
                use_responses_api=use_responses_api,
                temperature=temperature,
                streaming=streaming,
                require_finish_signal=require_finish_signal,
            )
        )

    return deployments


def build_chat_deployments() -> list[ChatDeploymentConfig]:
    payload = _load_config_document(required=True) or {}
    return _build_chat_deployments_from_payload(payload)


def _build_chat_deployment_lookup(
    deployments: list[ChatDeploymentConfig],
) -> dict[str, ChatDeploymentConfig]:
    return {item.deployment_name: item for item in deployments}


def _resolve_agent_deployment_bindings_from_payload(
    payload: dict[str, Any],
    deployments: list[ChatDeploymentConfig],
) -> dict[str, str]:
    """Resolve agent-to-deployment bindings from the current config shape."""
    # Fail fast instead of silently ignoring the removed deployment table.
    if "stage_deployments" in payload:
        raise ValueError(
            "stage_deployments has been removed; use agent_deployment_bindings keyed by agent name."
        )
    if "agent_deployments" in payload:
        raise ValueError(
            "agent_deployments has been removed; use agent_deployment_bindings."
        )
    if "default_deployment" in payload:
        raise ValueError(
            "default_deployment has been removed; configure each agent explicitly in agent_deployment_bindings."
        )
    node = payload.get("agent_deployment_bindings") or {}
    if not isinstance(node, dict):
        raise ValueError(
            "agent_deployment_bindings must be a TOML table mapping agent -> deployment name"
        )

    valid_deployments = _build_chat_deployment_lookup(deployments)
    agent_deployment_bindings: dict[str, str] = {}
    for agent_name, deployment_name in node.items():
        normalized_agent = _normalize_agent_key(str(agent_name or ""))
        normalized_deployment = str(deployment_name or "").strip()
        if not normalized_agent:
            raise ValueError("agent_deployment_bindings contains an empty agent key")
        if normalized_deployment not in valid_deployments:
            raise ValueError(
                f"agent_deployment_bindings maps agent '{normalized_agent}' "
                f"to unknown deployment '{normalized_deployment}'."
            )
        agent_deployment_bindings[normalized_agent] = normalized_deployment

    return agent_deployment_bindings


def _unconfigured_llm_config() -> LlmConfig:
    return LlmConfig(
        agent_deployment_bindings={},
        deployments=(),
    )


def get_llm_config(*, required: bool = False) -> LlmConfig:
    payload = _load_config_document(required=required)
    if payload is None:
        return _unconfigured_llm_config()

    deployments = _build_chat_deployments_from_payload(payload)
    agent_deployment_bindings = _resolve_agent_deployment_bindings_from_payload(
        payload, deployments
    )

    return LlmConfig(
        agent_deployment_bindings=agent_deployment_bindings,
        deployments=tuple(deployments),
    )


def validate_llm_config_for_required_agents(
    llm_config: LlmConfig, required_agent_names: set[str] | frozenset[str]
) -> None:
    missing_bindings = sorted(
        {
            _normalize_agent_key(agent_name)
            for agent_name in required_agent_names
            if _normalize_agent_key(agent_name)
        }
        - set(llm_config.agent_deployment_bindings)
    )
    if missing_bindings:
        raise ValueError(
            "agent_deployment_bindings is missing required agent binding(s): "
            + ", ".join(missing_bindings)
        )


def get_llm_config_for_deployment_check(
    required_agent_names: set[str] | frozenset[str],
) -> LlmConfig:
    llm_config = get_llm_config(required=True)
    validate_llm_config_for_required_agents(llm_config, required_agent_names)
    return llm_config


def resolve_deployment_for_agent(agent_name: str | None) -> str:
    llm_config = get_llm_config()
    return resolve_deployment_for_agent_config(llm_config, agent_name)


def resolve_chat_deployment_by_name(
    deployment_name: str,
) -> ChatDeploymentConfig:
    llm_config = get_llm_config()
    lookup = _build_chat_deployment_lookup(list(llm_config.deployments))
    normalized_deployment = str(deployment_name or "").strip()
    if not normalized_deployment:
        raise ValueError("A deployment override must be a non-empty deployment name.")
    if normalized_deployment not in lookup:
        raise ValueError(f"Unknown chat deployment '{normalized_deployment}'.")
    return lookup[normalized_deployment]


def resolve_deployment_for_agent_config(
    llm_config: LlmConfig,
    agent_name: str | None,
) -> str:
    normalized_agent = _normalize_agent_key(agent_name)
    if not normalized_agent:
        raise ValueError("An agent name is required to resolve an LLM deployment.")

    if normalized_agent not in llm_config.agent_deployment_bindings:
        raise ValueError(
            f"No LLM deployment configured for agent '{normalized_agent}'. "
            "Add it to agent_deployment_bindings in MODEL_PROVIDERS_CONFIG_TOML."
        )
    return llm_config.agent_deployment_bindings[normalized_agent]


def resolve_chat_deployment_for_agent(
    agent_name: str | None,
) -> ChatDeploymentConfig:
    llm_config = get_llm_config()
    deployment_name = resolve_deployment_for_agent_config(llm_config, agent_name)
    lookup = _build_chat_deployment_lookup(list(llm_config.deployments))
    if deployment_name not in lookup:
        raise ValueError(f"Unknown chat deployment '{deployment_name}'.")
    return lookup[deployment_name]

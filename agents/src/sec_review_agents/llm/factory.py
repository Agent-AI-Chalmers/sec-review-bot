import math
import os
from copy import deepcopy
from typing import Any

from langchain_anthropic import ChatAnthropic
from langchain_google_genai import ChatGoogleGenerativeAI
from langchain_openai import ChatOpenAI

from sec_review_agents.llm.config import (
    ChatDeploymentConfig,
    resolve_chat_deployment_by_name,
    resolve_chat_deployment_for_agent,
    reveal_secret,
    split_provider_model,
)

# Keep this explicit: ChatAnthropic replaces None with a model profile value,
# or falls back to 4096 for provider-routed model ids such as anthropic/glm-5.1.
# Use the relay default when a deployment omits its output limit.
DEFAULT_ANTHROPIC_MAX_TOKENS = 128_000


def resolve_chat_deployment(
    *,
    agent_name: str | None = None,
    deployment_override: str | None = None,
) -> ChatDeploymentConfig:
    if deployment_override is not None:
        return resolve_chat_deployment_by_name(deployment_override)
    return resolve_chat_deployment_for_agent(agent_name)


def _validate_runtime_options(
    *,
    deployment: ChatDeploymentConfig,
    timeout_seconds: float | None,
    max_retries: int,
) -> None:
    if timeout_seconds is not None and (
        type(timeout_seconds) not in (int, float) or not 0 <= timeout_seconds < math.inf
    ):
        raise ValueError(
            f"Deployment '{deployment.deployment_name}' timeout_seconds must be finite and >= 0."
        )
    if type(max_retries) is not int or max_retries < 0:
        raise ValueError(
            f"Deployment '{deployment.deployment_name}' max_retries must be an integer >= 0."
        )


def _build_openai_chat_model(
    *,
    deployment: ChatDeploymentConfig,
    provider_model: str,
    timeout_seconds: float | None,
    max_retries: int,
):
    kwargs: dict[str, Any] = {
        "model": provider_model,
        "api_key": reveal_secret(deployment.api_key),
        "max_retries": max_retries,
        "require_finish_signal": deployment.require_finish_signal,
    }
    if deployment.temperature is not None:
        kwargs["temperature"] = deployment.temperature
    if deployment.streaming:
        kwargs["streaming"] = True
    if deployment.api_base:
        kwargs["base_url"] = deployment.api_base
    if timeout_seconds is not None and timeout_seconds > 0:
        kwargs["timeout"] = timeout_seconds
    if deployment.thinking_mode:
        kwargs["extra_body"] = {
            "thinking": {"type": deployment.thinking_mode},
        }
    if deployment.reasoning_effort:
        kwargs["reasoning_effort"] = deployment.reasoning_effort
    if deployment.use_responses_api is not None:
        kwargs["use_responses_api"] = deployment.use_responses_api
    return ChatOpenAI(**kwargs)


def _build_anthropic_chat_model(
    *,
    deployment: ChatDeploymentConfig,
    provider_model: str,
    timeout_seconds: float | None,
    max_retries: int,
):
    # ChatAnthropic already reports model calls through the LangChain callback. Disable
    # the Anthropic SDK's duplicate OpenTelemetry span before it creates its client.
    os.environ.setdefault("ANTHROPIC_OPEN_TELEMETRY", "false")

    kwargs: dict[str, Any] = {
        "model": provider_model,
        "anthropic_api_key": reveal_secret(deployment.api_key),
        "max_retries": max_retries,
        "require_finish_signal": deployment.require_finish_signal,
    }
    if deployment.temperature is not None:
        kwargs["temperature"] = deployment.temperature
    if deployment.streaming:
        kwargs["streaming"] = True
    kwargs["max_tokens_to_sample"] = deployment.profile.get(
        "max_output_tokens", DEFAULT_ANTHROPIC_MAX_TOKENS
    )
    if deployment.api_base:
        kwargs["anthropic_api_url"] = deployment.api_base
    if timeout_seconds is not None and timeout_seconds > 0:
        kwargs["timeout"] = timeout_seconds
    if deployment.thinking_mode:
        thinking: dict[str, Any] = {"type": deployment.thinking_mode}
        if deployment.thinking_budget_tokens is not None:
            thinking["budget_tokens"] = deployment.thinking_budget_tokens
        kwargs["thinking"] = thinking
    if deployment.reasoning_effort:
        # The ChatAnthropic reasoning_effort alias can also enable adaptive thinking.
        kwargs["output_config"] = {"effort": deployment.reasoning_effort}
    return ChatAnthropic(**kwargs)


def _build_google_chat_model(
    *,
    deployment: ChatDeploymentConfig,
    provider_model: str,
    timeout_seconds: float | None,
    max_retries: int,
):
    kwargs: dict[str, Any] = {
        "model": provider_model,
        "api_key": reveal_secret(deployment.api_key),
        "max_retries": max_retries,
        "require_finish_signal": deployment.require_finish_signal,
    }
    if deployment.temperature is not None:
        kwargs["temperature"] = deployment.temperature
    if deployment.streaming:
        kwargs["streaming"] = True
    if timeout_seconds is not None and timeout_seconds > 0:
        kwargs["timeout"] = timeout_seconds
    if deployment.api_base:
        kwargs["base_url"] = deployment.api_base
    if deployment.api_version:
        kwargs["api_version"] = deployment.api_version
    return ChatGoogleGenerativeAI(**kwargs)


def create_chat_model_from_deployment(
    deployment: ChatDeploymentConfig,
    *,
    timeout_seconds: float | None = None,
    max_retries: int | None = None,
):
    provider, provider_model = split_provider_model(deployment.model_id)
    if deployment.api_version and provider != "google":
        raise ValueError(
            f"Deployment '{deployment.deployment_name}' api_version is only supported "
            "for Google deployments."
        )
    effective_timeout_seconds = (
        timeout_seconds
        if timeout_seconds is not None
        else ((deployment.timeout_ms / 1000) if deployment.timeout_ms else None)
    )
    effective_max_retries = (
        max_retries if max_retries is not None else deployment.max_retries
    )
    _validate_runtime_options(
        deployment=deployment,
        timeout_seconds=effective_timeout_seconds,
        max_retries=effective_max_retries,
    )

    if provider == "openai":
        build_model = _build_openai_chat_model
    elif provider == "anthropic":
        build_model = _build_anthropic_chat_model
    elif provider == "google":
        build_model = _build_google_chat_model
    else:
        raise ValueError(
            f"Unsupported chat deployment provider '{provider}' for '{deployment.deployment_name}'. "
            "Supported providers are: openai, anthropic, google."
        )

    model = build_model(
        deployment=deployment,
        provider_model=provider_model,
        timeout_seconds=effective_timeout_seconds,
        max_retries=effective_max_retries,
    )
    # Passing a partial profile to the constructor skips LangChain's native profile lookup.
    model.profile = deepcopy({**(model.profile or {}), **deployment.profile})
    return model


def create_chat_model(
    *,
    agent_name: str | None = None,
    deployment_override: str | None = None,
):
    deployment = resolve_chat_deployment(
        agent_name=agent_name,
        deployment_override=deployment_override,
    )
    return create_chat_model_from_deployment(
        deployment,
    )

import pytest
from pydantic import SecretStr

from sec_review_agents.llm.config import ChatDeploymentConfig


@pytest.fixture
def deployment() -> ChatDeploymentConfig:
    """Programmatic deployments reach the factory without TOML validation."""
    return ChatDeploymentConfig(
        deployment_name="openai_fast",
        model_id="openai/gpt-4.1-mini",
        profile={"max_input_tokens": 1047576},
        api_key=SecretStr("key"),
        api_base=None,
        api_version=None,
        timeout_ms=5000,
        max_retries=2,
        thinking_mode=None,
        thinking_budget_tokens=None,
        reasoning_effort=None,
        use_responses_api=None,
        temperature=None,
    )

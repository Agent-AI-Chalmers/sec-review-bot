import json
import os
from pathlib import Path
from unittest.mock import patch

import httpx2
import openai
import pytest
from langchain_openai import ChatOpenAI

from sec_review_agents.llm.config import build_chat_deployments
from sec_review_agents.llm.factory import create_chat_model_from_deployment


def _config(tmp_path: Path, model: str, option: str) -> str:
    path = tmp_path / "providers.toml"
    path.write_text(f"""
        [[deployments]]
        name = "probe"
        model = "{model}"
        profile.max_input_tokens = 1000
        api_key = "local-dummy-key"
        api_base = "https://routing.invalid/v1"
        max_retries = 0
        reasoning_effort = "high"
        {option}
        """)
    return str(path)


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("with_tools", [False, True])
@pytest.mark.parametrize(
    ("model_name", "option", "expected_api"),
    [
        ("grok-4.6", "use_responses_api = true", "responses"),
        ("gpt-5.3-codex", "use_responses_api = false", "chat/completions"),
        ("grok-4.6", "", "chat/completions"),
        ("gpt-5.3-codex", "", "responses"),
    ],
)
def test_deployment_selects_wire_api(
    tmp_path: Path,
    model_name: str,
    option: str,
    expected_api: str,
    with_tools: bool,
    stream: bool,
) -> None:
    """Explicit selection must override model heuristics even after tools bind."""
    path = _config(tmp_path, f"openai/{model_name}", option)
    with patch.dict(os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": path}, clear=True):
        deployment = build_chat_deployments()[0]
    requests: list[httpx2.Request] = []

    def handle(request: httpx2.Request) -> httpx2.Response:
        requests.append(request)
        return httpx2.Response(
            401,
            json={
                "error": {
                    "message": "local probe",
                    "type": "authentication_error",
                }
            },
        )

    with httpx2.Client(transport=httpx2.MockTransport(handle)) as client:
        model = create_chat_model_from_deployment(deployment)
        assert isinstance(model, ChatOpenAI)
        with openai.OpenAI(
            api_key="local-dummy-key",
            base_url=deployment.api_base,
            http_client=client,
            max_retries=0,
        ) as root:
            model.root_client = root
            model.client = root.chat.completions
            runnable = model
            if with_tools:
                runnable = model.bind_tools(
                    [
                        {"name": "read_value", "parameters": {"type": "object"}},
                    ]
                )
            with pytest.raises(openai.APIError, match="local probe"):
                if stream:
                    list(runnable.stream("Reply ok"))
                else:
                    runnable.invoke("Reply ok")

    assert len(requests) == 1
    assert requests[0].url.path == f"/v1/{expected_api}"
    payload = json.loads(requests[0].content)
    assert payload["stream"] is stream
    if expected_api == "responses":
        assert payload["reasoning"] == {"effort": "high"}
        assert "messages" not in payload
        if with_tools:
            # Responses otherwise defaults to strict schemas, unlike Chat Completions.
            assert payload["tools"][0]["strict"] is False
    else:
        assert payload["reasoning_effort"] == "high"
        assert "input" not in payload


@pytest.mark.parametrize("value", ['"true"', '"false"', '"auto"', "1", "0"])
def test_api_selection_rejects_non_boolean(tmp_path: Path, value: str) -> None:
    path = _config(tmp_path, "openai/grok-4.6", f"use_responses_api = {value}")
    with (
        patch.dict(os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": path}, clear=True),
        pytest.raises(ValueError, match="use_responses_api must be a boolean"),
    ):
        build_chat_deployments()


@pytest.mark.parametrize("provider", ["anthropic", "google"])
@pytest.mark.parametrize("value", ["true", "false"])
def test_api_selection_rejects_other_providers(
    tmp_path: Path,
    provider: str,
    value: str,
) -> None:
    path = _config(tmp_path, f"{provider}/some-model", f"use_responses_api = {value}")
    with (
        patch.dict(os.environ, {"MODEL_PROVIDERS_CONFIG_TOML": path}, clear=True),
        pytest.raises(ValueError, match="only supported for OpenAI-compatible"),
    ):
        build_chat_deployments()

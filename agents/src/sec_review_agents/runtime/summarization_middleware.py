from langchain.agents.middleware import SummarizationMiddleware
from langchain_core.language_models import BaseChatModel

from sec_review_agents.runtime.deployment_limits import (
    resolve_bound_deployment_max_input_tokens,
)

SUMMARIZATION_TRIGGER_FRACTION = 0.80
SUMMARIZATION_TRIGGER_CAP = 200_000
SUMMARIZATION_KEEP_FRACTION = 0.20


def create_summarization_middleware(
    *,
    agent_name: str,
    model: BaseChatModel,
    deployment_override: str | None = None,
) -> SummarizationMiddleware:
    max_input_tokens = resolve_bound_deployment_max_input_tokens(
        agent_name,
        deployment_override=deployment_override,
    )
    trigger_tokens = min(
        max(1, int(max_input_tokens * SUMMARIZATION_TRIGGER_FRACTION)),
        SUMMARIZATION_TRIGGER_CAP,
    )
    keep_tokens = max(1, int(trigger_tokens * SUMMARIZATION_KEEP_FRACTION))

    return SummarizationMiddleware(
        model=model,
        trigger=("tokens", trigger_tokens),
        keep=("tokens", keep_tokens),
        # The first user message is the stage input contract; LangChain's
        # default "last 4000 tokens" summary trim can cut that boundary away.
        trim_tokens_to_summarize=None,
    )

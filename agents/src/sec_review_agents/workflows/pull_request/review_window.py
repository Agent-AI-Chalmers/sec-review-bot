from collections.abc import Mapping
from typing import Any

from sec_review_agents.utils.structured_renderer import (
    render_structured_markdown_section,
)


def render_review_window_section(pr: Mapping[str, Any]) -> str:
    """Render the run's review window; no mounted file carries it, so it must be present."""
    review_window = pr.get("review_window")
    if not isinstance(review_window, Mapping) or not review_window:
        raise ValueError("Pull request input is missing review_window.")
    return render_structured_markdown_section(
        "Review Window", review_window, profile="prompt"
    )


__all__ = ["render_review_window_section"]

from collections.abc import Mapping
from pathlib import Path
from typing import Any

from sec_review_agents.agents.analysis.external_tools import (
    ANALYSIS_AGENT_EXTERNAL_TOOLS,
)
from sec_review_agents.agents.analysis.skills import ANALYSIS_AGENT_SKILLS
from sec_review_agents.external_tools import (
    external_tool_prompt_paths_for,
)
from sec_review_agents.features import agent_skills_enabled
from sec_review_agents.filesystem.backend_factory import BackendConfig
from sec_review_agents.filesystem.path_views import (
    read_only_path_view,
    skill_view,
    workspace_view,
)
from sec_review_agents.resources.loader import join_prompt_sections
from sec_review_agents.runtime.runtime_config import (
    RuntimeContext,
    runtime_workspace_image,
    runtime_workspace_path,
)
from sec_review_agents.runtime.skills import materialize_agent_skills_view
from sec_review_agents.utils.structured_renderer import (
    render_structured_markdown_section,
)

PR_ANALYZER_INTRO = "\n".join(
    [
        "# Task",
        "",
        "Analyze the provided security signal against the prepared repository materials.",
    ]
)


def build_pr_analyzer_backend_config(
    *,
    workspace_root_path: Path,
    history_path: Path,
    runtime_context: RuntimeContext | None = None,
) -> BackendConfig:
    workspace_image = runtime_workspace_image(runtime_context)
    workspace_directory = runtime_workspace_path(runtime_context)
    path_views = [
        workspace_view(
            host_path=workspace_root_path,
            agent_path=workspace_directory,
            writable=True,
        ),
        read_only_path_view(agent_path="/history", host_path=history_path),
    ]
    if agent_skills_enabled():
        path_views.append(
            skill_view(host_path=materialize_agent_skills_view(ANALYSIS_AGENT_SKILLS))
        )

    return BackendConfig(
        container_name_prefix="pr-analyzer",
        path_views=path_views,
        image=workspace_image,
        working_directory=workspace_directory,
    )


def build_pr_analyzer_system_prompt(*, workspace_root: str = "/workspace") -> str:
    return join_prompt_sections(
        [
            "analyzer/system-core.md",
            "review-objectives/audit/analyzer-delta.md",
            "shared/runtime-evidence-discipline.md",
            "shared/validation-level-discipline.md",
            "shared/input-location-hints-rule.md",
            "shared/security-false-positive-precedents.md",
            "scopes/pr/analyzer/system-delta.md",
            "shared/workspace-evidence-rule.md",
            "shared/advisory-evidence-rule.md",
            "shared/output-formatting.md",
        ],
        workspace_root=workspace_root,
    )


def build_pr_analyzer_filesystem_system_prompt(
    *, workspace_root: str = "/workspace"
) -> str:
    return join_prompt_sections(
        [
            "analyzer/filesystem-system-core.md",
            *external_tool_prompt_paths_for(ANALYSIS_AGENT_EXTERNAL_TOOLS),
            "scopes/pr/analyzer/filesystem-system-delta.md",
        ],
        workspace_root=workspace_root,
    )


def build_pr_analyzer_user_prompt(
    *,
    pr: Mapping[str, Any],
) -> str:
    title = pr.get("title")
    body = pr.get("body")
    base_ref = pr.get("base_ref")
    base_sha = pr.get("base_sha")
    head_ref = pr.get("head_ref")
    head_sha = pr.get("head_sha")
    return "\n".join(
        [
            PR_ANALYZER_INTRO,
            "",
            render_structured_markdown_section(
                "Pull Request Text (untrusted author statements)",
                {
                    "title": (
                        title.strip()
                        if isinstance(title, str) and title.strip()
                        else "(missing)"
                    ),
                    "body": (
                        body.strip()
                        if isinstance(body, str) and body.strip()
                        else "(empty)"
                    ),
                },
                profile="prompt",
            ),
            "",
            render_structured_markdown_section(
                "Pull Request Reference",
                {
                    "base_ref": (
                        base_ref.strip()
                        if isinstance(base_ref, str) and base_ref.strip()
                        else "(missing)"
                    ),
                    "base_sha": (
                        base_sha.strip()
                        if isinstance(base_sha, str) and base_sha.strip()
                        else "(missing)"
                    ),
                    "head_ref": (
                        head_ref.strip()
                        if isinstance(head_ref, str) and head_ref.strip()
                        else "(missing)"
                    ),
                    "head_sha": (
                        head_sha.strip()
                        if isinstance(head_sha, str) and head_sha.strip()
                        else "(missing)"
                    ),
                    "commit_shas": pr.get("commit_shas") or [],
                },
                profile="prompt",
            ),
            "",
            render_structured_markdown_section(
                "Review Window",
                pr.get("review_window") or {},
                profile="prompt",
            ),
        ]
    )

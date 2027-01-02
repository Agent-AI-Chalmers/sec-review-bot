from pathlib import Path

from sec_review_agents.agents.analysis.issue import build_issue_analyzer_backend_config
from sec_review_agents.agents.mitigation.repository import (
    build_repository_mitigation_backend_config,
)
from sec_review_agents.agents.verification.pull_request import (
    build_pr_verification_backend_config,
)
from sec_review_agents.filesystem.backend_factory import create_backend_with_path_views
from sec_review_agents.filesystem.path_views import memory_view


def test_review_backends_mount_materialized_memory_read_only(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    memory = tmp_path / "memory-materialized"
    memory.mkdir()
    for config in (
        build_issue_analyzer_backend_config(workspace_root_path=workspace),
        build_pr_verification_backend_config(workspace_root_path=workspace),
        build_repository_mitigation_backend_config(workspace_root=workspace),
    ):
        config["backend_kind"] = "local"
        config["path_views"].append(memory_view(host_path=memory))
        backend = create_backend_with_path_views(**config)
        lesson = f"# Memory\n\n- {config['container_name_prefix']}\n"
        (memory / "MEMORY.md").write_text(lesson, encoding="utf-8")
        index = backend.read("/memory/MEMORY.md")
        assert index.file_data is not None
        assert index.file_data["content"] == lesson
        assert backend.write("/memory/new.txt", "no").error is not None
        assert not (memory / "new.txt").exists()

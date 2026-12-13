import json
from pathlib import Path
from unittest.mock import Mock

import pytest
from langchain.agents.middleware.summarization import DEFAULT_SUMMARY_PROMPT
from langchain_core.messages import AIMessage, ToolMessage, get_buffer_string

from sec_review_agents.agents.memory_extractor.model import MemoryObservationOutput
from sec_review_agents.agents.memory_maintainer.model import MemoryMaintenanceOutput
from sec_review_agents.memory import extractor, maintainer
from sec_review_agents.runtime.trajectories import read_trajectory_events
from tests.runtime.fake_chat_models import (
    RecordingToolCallingFakeMessagesListChatModel,
    structured_tool_call_message,
)


@pytest.mark.asyncio
@pytest.mark.parametrize("extract", [True, False], ids=["extractor", "maintainer"])
async def test_memory_compaction_preserves_the_latest_tool_pair_and_finishes(
    extract: bool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Two pages together cross the small deployment's threshold. Either alone fits."""
    monkeypatch.setenv("AGENT_SKILLS_ENABLED", "false")
    resolve = Mock(return_value=4000)
    monkeypatch.setattr(
        "sec_review_agents.runtime.summarization_middleware.resolve_bound_deployment_max_input_tokens",
        resolve,
    )
    trajectory = tmp_path / "agent.jsonl"
    text = ("a" * 99 + "\n") * 150
    if extract:
        source = tmp_path / "review.jsonl"
        message = {"role": "user", "id": "a", "content": text}
        source.write_text(
            json.dumps({"seq": 1, "event": "message", "message": message}) + "\n"
        )
        tool = "read_trajectory_message"
        args = {
            "file_path": "/trajectories/0001-review.jsonl",
            "seq": 1,
            "limit": 10000,
        }
        final = structured_tool_call_message(
            MemoryObservationOutput, {"observations": []}
        )
    else:
        source = tmp_path / "observation.md"
        source.write_text(text)
        tool = "read_file"
        args = {"file_path": "/memory/observations/observation-0001.md", "limit": 100}
        final = structured_tool_call_message(
            MemoryMaintenanceOutput,
            {
                "observation_decisions": [
                    {
                        "observation_id": "obs-a",
                        "action": "skipped",
                        "topics": [],
                        "reason": "Already covered.",
                    }
                ],
                "summary": "Unchanged.",
            },
        )
    model = RecordingToolCallingFakeMessagesListChatModel(
        responses=[
            AIMessage(
                content="",
                tool_calls=[
                    {
                        "name": tool,
                        "args": {**args, "offset": offset},
                        "id": f"page-{i}",
                    }
                ],
            )
            for i, offset in enumerate((0, args["limit"]))
        ]
        + [AIMessage(content="Handoff"), final]
    )
    monkeypatch.setattr(
        extractor if extract else maintainer,
        "create_chat_model",
        Mock(return_value=model),
    )
    if extract:
        preview = await extractor.preview_memory_observation_from_paths(
            [source], deployment="small", extractor_trajectory_path=trajectory
        )
        assert preview.skipped
    else:
        result = await maintainer.maintain_memory_tree(
            base_memory_tree=None,
            observations=[("obs-a", source)],
            worktree_root=tmp_path / "worktree",
            maintainer_trajectory_path=trajectory,
            deployment="small",
        )
        assert result.output.observation_decisions[0].observation_id == "obs-a"
    resolve.assert_called_once_with(
        "memory-extractor" if extract else "memory-maintainer",
        deployment_override="small",
    )
    _, before, summary_call, resumed = model.message_batches
    assert summary_call[0].content == DEFAULT_SUMMARY_PROMPT.format(
        messages=get_buffer_string(before[1:], format="xml")
    )
    assert resumed[1].additional_kwargs["lc_source"] == "summarization"
    assert "Handoff" in resumed[1].content
    assert [m.tool_call_id for m in resumed if isinstance(m, ToolMessage)] == ["page-1"]
    events = read_trajectory_events(trajectory)
    assert any(e.get("source") == "summarization" for e in events)
    assert [
        e["message"]["status"]
        for e in events
        if e.get("message", {}).get("name") == tool
    ] == ["success", "success"]

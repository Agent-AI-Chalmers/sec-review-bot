import json
from pathlib import Path
from unittest.mock import Mock, patch

import pytest
from langchain.agents.middleware.types import ModelRequest
from langchain_core.language_models.fake_chat_models import FakeMessagesListChatModel
from langchain_core.messages import AIMessage

from sec_review_agents.agents.memory_extractor.prompts import (
    MEMORY_EXTRACTION_INPUTS_INTRO,
    MEMORY_EXTRACTION_TASK,
    build_extractor_prompt,
)
from sec_review_agents.agents.memory_extractor.tools import (
    build_trajectory_tools,
)
from sec_review_agents.agents.memory_maintainer.prompts import build_maintenance_prompt
from sec_review_agents.agents.memory_maintainer.tools import (
    build_memory_delete_file_tool,
)
from sec_review_agents.artifacts.reference import ArtifactReference
from sec_review_agents.features import AGENT_MEMORY_CONSUMPTION_ENABLED_ENV
from sec_review_agents.filesystem.backend_factory import (
    create_backend_with_path_views,
)
from sec_review_agents.filesystem.path_views import (
    memory_view,
    writable_memory_view,
)
from sec_review_agents.memory import extractor as memory_extraction
from sec_review_agents.memory.runtime_view import materialized_memory_view
from sec_review_agents.runtime.memory_middleware import (
    DEFAULT_MEMORY_SYSTEM_PROMPT,
    MISSING_MEMORY_INDEX,
    MemoryMiddleware,
)


def _create_memory_tree(root: Path) -> Path:
    (root / "topics").mkdir(parents=True)
    (root / "MEMORY.md").write_text("# Security Review Experience Memory\n")
    return root


def _trajectory_jsonl(*contents: str) -> str:
    return "".join(
        json.dumps(
            {
                "seq": index,
                "event": "message",
                "message": {
                    "role": "assistant",
                    "id": f"message-{index}",
                    "name": None,
                    "content": content,
                    "additional_kwargs": {},
                    "response_metadata": {},
                    "tool_calls": [],
                    "invalid_tool_calls": [],
                    "tool_call_chunks": [],
                    "usage_metadata": None,
                },
            },
            separators=(",", ":"),
        )
        + "\n"
        for index, content in enumerate(contents, start=1)
    )


def test_staging_disambiguates_sources_that_share_a_fallback_name(
    tmp_path: Path,
) -> None:
    inputs = [("...", "..."), ("???", "???"), ("!!!", "---")]
    sources = []
    for index, (stage, attempt) in enumerate(inputs, 1):
        source = tmp_path / f"source-{index}.jsonl"
        source.write_text(_trajectory_jsonl(str(index)))
        sources.append((stage, attempt, source))
    destination = tmp_path / "work" / "staged"
    expected = [
        ("...", Path("/trajectories/0001-trajectory.jsonl")),
        ("???", Path("/trajectories/0002-trajectory.jsonl")),
        ("!!! ---", Path("/trajectories/0003-trajectory-trajectory.jsonl")),
    ]

    assert memory_extraction.stage_trajectories(sources, destination) == expected
    assert sorted(p.name for p in destination.iterdir()) == [
        p.name for _, p in expected
    ]
    for (_, target), (_, _, source) in zip(expected, sources, strict=True):
        assert (destination / target.name).read_bytes() == source.read_bytes()


@pytest.mark.parametrize(
    "content",
    [
        _trajectory_jsonl("readable") + '{"seq":2,"event":"message","message":',
        '{"seq":2,"event":"message","message":{}}\n',
        "\n",
    ],
)
def test_stage_trajectories_preserves_incomplete_input(
    tmp_path: Path, content: str
) -> None:
    source = tmp_path / "trajectory.jsonl"
    source.write_text(content, encoding="utf-8")

    destination = tmp_path / "staged"
    destination.mkdir()
    memory_extraction.stage_trajectories(
        [("analyzer", "initial", source)],
        destination,
    )

    assert (destination / "0001-analyzer-initial.jsonl").read_text(
        encoding="utf-8"
    ) == content


def test_trajectory_tools_list_and_read_messages(tmp_path: Path) -> None:
    trajectory = tmp_path / "0001-analyzer-initial.jsonl"
    trajectory.write_text(
        _trajectory_jsonl("initial claim", "verified conclusion"),
        encoding="utf-8",
    )
    list_messages, read_message = build_trajectory_tools(tmp_path)

    listed = list_messages.invoke(
        {"file_path": "/trajectories/0001-analyzer-initial.jsonl"}
    )
    message = read_message.invoke(
        {
            "file_path": "/trajectories/0001-analyzer-initial.jsonl",
            "seq": 2,
        }
    )

    assert listed["ok"] is True
    assert [item["seq"] for item in listed["messages"]] == [1, 2]
    assert listed["messages"][1]["preview"] == "verified conclusion"
    assert message["value"] == "verified conclusion"


def test_list_trajectory_messages_rejects_partial_jsonl(
    tmp_path: Path,
) -> None:
    trajectory = tmp_path / "0001-analyzer-initial.jsonl"
    trajectory.write_text(
        _trajectory_jsonl("readable") + '{"seq":2,"event":"message"',
        encoding="utf-8",
    )
    list_messages, _ = build_trajectory_tools(tmp_path)

    result = list_messages.invoke(
        {"file_path": "/trajectories/0001-analyzer-initial.jsonl"}
    )

    assert result["ok"] is False
    assert "trajectory JSONL" in result["error"]


def test_collect_trajectories_keeps_the_first_label_and_continues_after_duplicates(
    tmp_path: Path,
) -> None:
    published = tmp_path / "trajectories"
    published.mkdir()
    first = published / "0001-analyzer-initial.jsonl"
    last = published / "0003-mitigator-follow-up.jsonl"
    for path in (
        last,
        published / "0002-cvss-initial.jsonl",
        first,
        tmp_path / "scratch.jsonl",
    ):
        path.write_text(_trajectory_jsonl("message"))

    assert memory_extraction.collect_review_memory_trajectories(tmp_path) == [
        ("analyzer", "initial", first),
        ("mitigator", "follow-up", last),
    ]
    assert memory_extraction.collect_trajectories([first, tmp_path]) == [
        (first.stem, first.stem, first),
        ("mitigator", "follow-up", last),
    ]


@pytest.mark.parametrize(
    "stem",
    [
        "analyzer",
        "x-analyzer-initial",
        "0001--initial",
        "0001-analyzer",
        "0001-analyzer-",
    ],
)
def test_collect_review_memory_trajectories_rejects_invalid_published_name(
    tmp_path: Path, stem: str
) -> None:
    trajectory = tmp_path / "trajectories" / f"{stem}.jsonl"
    trajectory.parent.mkdir()
    trajectory.write_text(_trajectory_jsonl("message"))

    with pytest.raises(ValueError, match="<order>-<stage>-<attempt>"):
        memory_extraction.collect_review_memory_trajectories(tmp_path)


def test_stage_review_trajectories_writes_ordered_prompt(tmp_path: Path) -> None:
    sources = []
    for label in ("analyzer", "mitigator", "verifier"):
        path = tmp_path / f"{label}.jsonl"
        path.write_text(_trajectory_jsonl("message"), encoding="utf-8")
        sources.append(path)

    staged = memory_extraction.stage_trajectories(
        [
            ("analyzer", "initial", sources[0]),
            ("mitigator", "initial", sources[1]),
            ("verifier", "initial", sources[2]),
        ],
        tmp_path / "staged",
    )

    assert build_extractor_prompt(staged) == "\n".join(
        [
            MEMORY_EXTRACTION_INPUTS_INTRO,
            "",
            "- analyzer initial: `/trajectories/0001-analyzer-initial.jsonl`",
            "- mitigator initial: `/trajectories/0002-mitigator-initial.jsonl`",
            "- verifier initial: `/trajectories/0003-verifier-initial.jsonl`",
            "",
            MEMORY_EXTRACTION_TASK,
        ]
    )


def test_memory_maintenance_prompt_requires_an_observation() -> None:
    with pytest.raises(ValueError, match="requires at least one observation"):
        build_maintenance_prompt([])


def test_memory_delete_file_tool_deletes_direct_topic_file(tmp_path: Path) -> None:
    memory_root = _create_memory_tree(tmp_path / "memory")
    topic = memory_root / "topics" / "obsolete.md"
    topic.write_text("merged elsewhere\n", encoding="utf-8")

    tool = build_memory_delete_file_tool(memory_root)
    result = tool.invoke({"path": "/memory/topics/obsolete.md"})

    assert result == {
        "ok": True,
        "deleted": "/memory/topics/obsolete.md",
    }
    assert not topic.exists()


@pytest.mark.parametrize(
    "path",
    [
        "/memory/MEMORY.md",
        "/memory/topics",
        "/memory/topics/nested/obsolete.md",
        "/memory/topics/obsolete.txt",
        "/workspace/topics/obsolete.md",
        "/memory/topics/../MEMORY.md",
    ],
)
def test_memory_delete_file_tool_rejects_paths_outside_direct_topics(
    tmp_path: Path,
    path: str,
) -> None:
    memory_root = _create_memory_tree(tmp_path / "memory")
    index = memory_root / "MEMORY.md"
    index.write_text("index\n", encoding="utf-8")
    topic = memory_root / "topics" / "obsolete.md"
    topic.write_text("topic\n", encoding="utf-8")

    tool = build_memory_delete_file_tool(memory_root)
    result = tool.invoke({"path": path})

    assert result["ok"] is False
    assert (memory_root / "MEMORY.md").exists()
    assert topic.exists()


def test_memory_middleware_uses_generic_prompt_by_default() -> None:
    request = ModelRequest(
        model=FakeMessagesListChatModel(responses=[]),
        messages=[],
        system_prompt="Base prompt.",
    )

    middleware = MemoryMiddleware()
    modified = middleware.modify_request(request)

    expected = DEFAULT_MEMORY_SYSTEM_PROMPT.format(
        index_path="/memory/MEMORY.md", memory_index=MISSING_MEMORY_INDEX
    )
    assert modified.system_prompt == f"Base prompt.\n\n{expected}"


def test_memory_index_read_failure_is_diagnosed_without_aborting() -> None:
    backend = Mock()
    backend.read.side_effect = RuntimeError("backend unavailable")
    middleware = MemoryMiddleware(backend=backend)
    with patch(
        "sec_review_agents.runtime.memory_middleware.log_diagnostic"
    ) as diagnostic:
        assert middleware.system_prompt() == middleware.system_prompt_template.format(
            index_path=middleware.index_path, memory_index=MISSING_MEMORY_INDEX
        )
    diagnostic.assert_called_once_with(
        "memory_index_read_failed",
        index_path=middleware.index_path,
        error_type="RuntimeError",
        error="backend unavailable",
    )


@pytest.mark.parametrize(
    ("kept", "overflow"),
    [
        pytest.param("\n".join(str(i) for i in range(200)), "\nhidden", id="lines"),
        pytest.param("记" * 25_000, "hidden", id="characters"),
    ],
)
def test_memory_middleware_only_injects_the_bounded_index(
    tmp_path: Path, kept: str, overflow: str
) -> None:
    (tmp_path / "MEMORY.md").write_text(kept + overflow, encoding="utf-8")
    backend = create_backend_with_path_views(
        backend_kind="local",
        container_name_prefix="memory-test",
        path_views=[memory_view(host_path=tmp_path)],
    )
    assert MemoryMiddleware(
        backend=backend
    ).system_prompt() == DEFAULT_MEMORY_SYSTEM_PROMPT.format(
        index_path="/memory/MEMORY.md", memory_index=kept
    )


@pytest.mark.parametrize("writable", [False, True])
def test_only_writable_memory_views_persist_topics(
    tmp_path: Path, writable: bool
) -> None:
    root = _create_memory_tree(tmp_path / "memory")
    view = writable_memory_view if writable else memory_view
    backend = create_backend_with_path_views(
        backend_kind="local",
        container_name_prefix="memory-test",
        path_views=[view(host_path=root)],
    )
    result = backend.write("/memory/topics/new.md", "New topic")
    topic = root / "topics/new.md"
    if writable:
        assert result.error is None
        assert topic.read_text() == "New topic"
    else:
        assert result.error
        assert not topic.exists()


@pytest.mark.asyncio
async def test_materialized_memory_view_is_scoped_to_one_invocation(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(AGENT_MEMORY_CONSUMPTION_ENABLED_ENV, "true")
    reference = ArtifactReference(
        uri=f"s3://sec-review/memory/trees/{'a' * 64}/memory-tree.v1.tar.zst",
        digest=f"sha256:{'a' * 64}",
        media_type="application/tar+zstd",
        size_bytes=42,
    )
    catalog_client = Mock(
        get_memory_tree=Mock(
            return_value={"version": 3, "memory_tree_reference": reference.as_dict()}
        )
    )
    materialize_calls: list[tuple[ArtifactReference, Path]] = []

    def fake_materialize(
        value: ArtifactReference,
        *,
        destination: Path,
    ) -> Path:
        materialize_calls.append((value, destination))
        content_root = destination / "memory"
        (content_root / "topics").mkdir(parents=True)
        (content_root / "MEMORY.md").write_text("# Coordinated\n", encoding="utf-8")
        return content_root

    with (
        patch(
            "sec_review_agents.memory.catalog_client.configured_memory_catalog_client",
            return_value=catalog_client,
        ),
        patch(
            "sec_review_agents.memory.memory_tree_artifact.materialize_memory_tree",
            side_effect=fake_materialize,
        ),
    ):
        async with materialized_memory_view() as path_view:
            assert path_view is not None
            assert path_view.host_path is not None
            materialized_root = path_view.host_path.parent
            assert path_view.agent_path == "/memory"
            assert (path_view.host_path / "MEMORY.md").read_text(
                encoding="utf-8"
            ) == "# Coordinated\n"
            assert materialized_root.exists()

    assert not materialized_root.exists()
    assert len(materialize_calls) == 1
    assert materialize_calls[0][0] == reference
    assert materialize_calls[0][1].name == "memory-tree"


@pytest.mark.asyncio
async def test_materialized_memory_view_is_absent_without_catalog(
    monkeypatch,
) -> None:
    monkeypatch.setenv(AGENT_MEMORY_CONSUMPTION_ENABLED_ENV, "true")
    monkeypatch.delenv("AGENT_MEMORY_CATALOG_URL", raising=False)
    monkeypatch.delenv("AGENT_MEMORY_CATALOG_TOKEN", raising=False)

    async with materialized_memory_view() as path_view:
        assert path_view is None


@pytest.mark.parametrize(
    ("job_id", "expected"),
    [
        ("Issue Review-run-1", "issue-review-run-1"),
        ("---", "trajectory"),
        ("repository-review-run-1-case-a", "repository-review-run-1-case-a"),
        ("repository-review-run-1-case-b", "repository-review-run-1-case-b"),
    ],
)
def test_extraction_id_slugs_the_supplied_job_id(job_id: str, expected: str) -> None:
    assert (
        memory_extraction.extraction_id([Path("case.json")], job_id=job_id) == expected
    )


def test_extraction_id_falls_back_to_ordered_trajectory_paths() -> None:
    a, b = Path("a.json"), Path("b.json")
    obs_id = memory_extraction.extraction_id([a, b])
    assert obs_id.startswith("trajectories-")
    assert len(obs_id) == len("trajectories-") + 16
    assert obs_id == memory_extraction.extraction_id([a.resolve(), b.resolve()])
    assert obs_id != memory_extraction.extraction_id([b, a])
    assert obs_id != memory_extraction.extraction_id([a])


def test_trajectory_tools_page_large_messages_and_reuse_private_snapshot(
    tmp_path, monkeypatch
):
    from sec_review_agents.agents.memory_extractor import tools

    (tmp_path / "large.jsonl").write_text(
        _trajectory_jsonl(*["x" * 40000 for _ in range(23)])
    )
    parse = Mock(wraps=tools.parse_trajectory_jsonl)
    monkeypatch.setattr(tools, "parse_trajectory_jsonl", parse)
    listing, reading = tools.build_trajectory_tools(tmp_path)
    first = listing.invoke({"file_path": "/trajectories/large.jsonl"})
    assert len(first["messages"]) == 20
    assert first["next_offset"] == 20
    second = listing.invoke(
        {"file_path": "/trajectories/large.jsonl", "offset": first["next_offset"]}
    )
    assert [item["seq"] for item in second["messages"]] == [21, 22, 23]
    assert second["next_offset"] is None
    chunks = []
    offset = 0
    while True:
        page = reading.invoke(
            {
                "file_path": "/trajectories/large.jsonl",
                "seq": 1,
                "offset": offset,
                "limit": 8000,
            }
        )
        assert len(page["value"]) <= 8000
        assert page["complete"] is False
        chunks.append(page["value"])
        if page["next_offset"] is None:
            break
        offset = page["next_offset"]
    assert "".join(chunks) == "x" * 40000
    assert parse.call_count == 1
    with pytest.raises(ValueError):
        reading.invoke(
            {"file_path": "/trajectories/large.jsonl", "seq": 1, "limit": 24001}
        )


def test_trajectory_tools_reject_symlink_escape_and_raw_filesystem_has_no_trajectory(
    tmp_path, monkeypatch
):
    from sec_review_agents.agents.memory_extractor.backend import (
        create_memory_extractor_backend,
    )

    private = tmp_path / "private"
    private.mkdir()
    external = tmp_path / "outside.jsonl"
    external.write_text(_trajectory_jsonl("private evidence"))
    (private / "escape.jsonl").symlink_to(external)
    listing, _ = build_trajectory_tools(private)
    assert listing.invoke({"file_path": "/trajectories/escape.jsonl"})["ok"] is False
    monkeypatch.setenv("AGENT_SKILLS_ENABLED", "false")
    backend = create_memory_extractor_backend()
    from typing import TypedDict

    from langgraph.graph import END, START, StateGraph

    class State(TypedDict):
        files: dict
        result: str | None

    # ty cannot match TypedDict metadata to LangGraph's state protocol.
    graph = StateGraph(State)  # ty: ignore[invalid-argument-type]
    graph.add_node(
        "read",
        lambda state: {"result": backend.read("/trajectories/outside.jsonl").error},
    )
    graph.add_edge(START, "read")
    graph.add_edge("read", END)
    raw = graph.compile().invoke({"files": {}, "result": ""})["result"]
    assert raw is not None
    assert "private evidence" not in raw
    assert "Error" in raw or "not found" in raw.lower()


def test_memory_reading_view_excludes_accounting_but_retains_review_evidence(tmp_path):
    record = json.loads(_trajectory_jsonl("evidence"))
    record["message"].update(
        {
            "response_metadata": {"model_name": "provider-private"},
            "additional_kwargs": {
                "reasoning_content": "reason",
                "diff": "-old\n+new",
                "provider_private": "omit",
            },
            "tool_calls": [
                {"id": "call", "name": "inspect", "args": {"path": "/workspace/a"}}
            ],
        }
    )
    (tmp_path / "probe.jsonl").write_text(json.dumps(record) + "\n")
    _, reading = build_trajectory_tools(tmp_path)
    page = reading.invoke({"file_path": "/trajectories/probe.jsonl", "seq": 1})
    assert page["value"] == "evidence"
    assert "usage_metadata" not in page
    assert "response_metadata" not in page
    assert "provider_private" not in str(page)
    reasoning = reading.invoke(
        {"file_path": "/trajectories/probe.jsonl", "seq": 1, "part": "reasoning"}
    )
    assert reasoning["value"] == "reason"
    diff = reading.invoke(
        {"file_path": "/trajectories/probe.jsonl", "seq": 1, "part": "diff"}
    )
    assert diff["value"] == "-old\n+new"
    call = reading.invoke(
        {
            "file_path": "/trajectories/probe.jsonl",
            "seq": 1,
            "part": "tool_calls",
            "tool_call_id": "call",
        }
    )
    assert call["value"]["args"] == {"path": "/workspace/a"}


def test_memory_scratch_files_use_graph_state_without_writing_to_host(
    tmp_path, monkeypatch
):
    from typing import TypedDict

    from langgraph.graph import END, START, StateGraph

    from sec_review_agents.agents.memory_extractor.backend import (
        create_memory_extractor_backend,
    )

    monkeypatch.setenv("AGENT_SKILLS_ENABLED", "false")
    backend = create_memory_extractor_backend()

    class State(TypedDict):
        files: dict
        result: str

    def write(state):
        result = backend.write("/tmp/notes.md", "temporary notes")
        assert result.error is None
        return {}

    def read(state):
        result = backend.read("/tmp/notes.md")
        assert result.error is None
        return {"result": str(result)}

    # ty cannot match TypedDict metadata to LangGraph's state protocol.
    graph = StateGraph(State)  # ty: ignore[invalid-argument-type]
    graph.add_node("write", write)
    graph.add_node("read", read)
    graph.add_edge(START, "write")
    graph.add_edge("write", "read")
    graph.add_edge("read", END)
    result = graph.compile().invoke({"files": {}, "result": ""})
    assert "/tmp/notes.md" in result["files"]
    assert "temporary notes" in result["result"]


@pytest.mark.parametrize("status", ["failed", "completed", None])
def test_memory_index_exposes_execution_outcome_without_protocol_events(
    tmp_path, status
):
    message = json.loads(_trajectory_jsonl("evidence"))
    message["seq"] = 2
    events = [{"seq": 1, "event": "model_calls_start"}, message]
    if status is not None:
        events.append({"seq": 3, "event": "model_calls_end", "status": status})
    (tmp_path / "status.jsonl").write_text(
        "\n".join(json.dumps(event) for event in events) + "\n"
    )
    listing, _ = build_trajectory_tools(tmp_path)
    page = listing.invoke({"file_path": "/trajectories/status.jsonl"})
    assert page["execution_status"] == (status or "unknown")
    assert [message["seq"] for message in page["messages"]] == [2]


def test_semantic_tool_read_keeps_arguments_whole_and_pages_selected_text(tmp_path):
    record = json.loads(_trajectory_jsonl("Inspecting the file."))
    record["message"]["tool_calls"] = [
        {
            "id": "edit",
            "name": "write_file",
            "args": {"path": "/workspace/a", "content": "abc" * 15000},
        }
    ]
    (tmp_path / "semantic.jsonl").write_text(json.dumps(record) + "\n")
    listing, read = build_trajectory_tools(tmp_path)
    page = listing.invoke({"file_path": "/trajectories/semantic.jsonl"})
    assert page["messages"][0]["tool_calls"] == [
        {"id": "edit", "name": "write_file", "argument_names": ["path", "content"]}
    ]
    request = {
        "file_path": "/trajectories/semantic.jsonl",
        "seq": 1,
        "part": "tool_calls",
        "tool_call_id": "edit",
    }
    oversized = read.invoke(request)
    assert oversized["ok"] is False
    assert "value" not in oversized
    path = read.invoke({**request, "argument": "path"})
    assert path["value"] == "/workspace/a"
    assert path["complete"] is True
    first = read.invoke({**request, "argument": "content", "limit": 1000})
    second = read.invoke(
        {
            **request,
            "argument": "content",
            "offset": first["next_offset"],
            "limit": 1000,
        }
    )
    assert first["value"] == ("abc" * 15000)[:1000]
    assert second["value"] == ("abc" * 15000)[1000:2000]
    assert first["complete"] is False
    assert read.invoke({**request, "tool_call_id": "missing"})["ok"] is False
    assert read.invoke({**request, "part": "content"})["ok"] is False
    assert (
        read.invoke(
            {
                "file_path": "/trajectories/semantic.jsonl",
                "seq": 1,
                "part": "tool_result",
            }
        )["ok"]
        is False
    )


def test_semantic_tool_result_read_preserves_failure_without_unrelated_fields(tmp_path):
    record = json.loads(_trajectory_jsonl("Missing required file_path."))
    record["message"].update(role="tool", tool_call_id="read", status="error")
    (tmp_path / "result.jsonl").write_text(json.dumps(record) + "\n")
    _, read = build_trajectory_tools(tmp_path)
    page = read.invoke(
        {"file_path": "/trajectories/result.jsonl", "seq": 1, "part": "tool_result"}
    )
    assert page["value"] == "Missing required file_path."
    assert page["tool_call_id"] == "read"
    assert page["status"] == "error"
    assert "usage_metadata" not in page


@pytest.mark.parametrize("block_format", ["standard", "summary", "thinking"])
@pytest.mark.parametrize(
    "reasoning", ["Check the caller after validation.", "推理 evidence. " * 3000]
)
def test_trajectory_reasoning_blocks_survive_persistence_and_pagination(
    tmp_path: Path, block_format: str, reasoning: str
) -> None:
    """Evidence stored by the writer must remain reachable through semantic reads."""
    from sec_review_agents.runtime.trajectories import TrajectoryWriter

    block: dict[str, object]
    if block_format == "standard":
        block = {"type": "reasoning", "reasoning": reasoning}
    elif block_format == "summary":
        block = {
            "type": "reasoning",
            "summary": [{"type": "summary_text", "text": reasoning}],
        }
    else:
        block = {"type": "thinking", "thinking": reasoning}
    path = tmp_path / "reasoning.jsonl"
    TrajectoryWriter((path,)).write_messages(
        [AIMessage(content=[block, {"type": "text", "text": "Visible answer."}])]
    )
    _, read = build_trajectory_tools(tmp_path)
    chunks = []
    offset = 0
    while True:
        page = read.invoke(
            {
                "file_path": "/trajectories/reasoning.jsonl",
                "seq": 1,
                "part": "reasoning",
                "offset": offset,
            }
        )
        assert page["ok"] is True
        assert page["total_chars"] == len(reasoning)
        assert page["value"] == reasoning[offset : offset + 12000]
        assert page["complete"] is (offset == 0 and len(reasoning) <= 12000)
        chunks.append(page["value"])
        if page["next_offset"] is None:
            break
        assert page["next_offset"] == offset + len(page["value"])
        offset = page["next_offset"]
    assert "".join(chunks) == reasoning
    body = read.invoke(
        {"file_path": "/trajectories/reasoning.jsonl", "seq": 1, "part": "content"}
    )
    assert body["value"] == "Visible answer."

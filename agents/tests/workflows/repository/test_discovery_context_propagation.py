import json
from functools import partial
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest
from langchain_core.messages import AIMessage
from langchain_core.messages.utils import count_tokens_approximately
from pydantic import ValidationError

import sec_review_agents.scan_stages.discovery.stage as discovery_stage
from sec_review_agents.agents.discovery.model import (
    DiscoveryCandidate,
    DiscoveryLocation,
    DiscoveryOutput,
)
from sec_review_agents.agents.discovery.prompts import (
    build_repository_discovery_system_prompt,
    build_repository_discovery_user_prompt,
)
from sec_review_agents.runtime.trajectories import (
    TrajectoryWriter,
    read_trajectory_messages,
)
from sec_review_agents.scan_stages.discovery import execution
from sec_review_agents.scan_stages.discovery.input import (
    DiscoveryChunk,
    DiscoveryEntry,
    DiscoverySkippedFile,
)
from sec_review_agents.scan_stages.input import (
    RepositoryChangedFile,
    RepositoryScanScope,
)


def test_discovery_location_rejects_overlong_label() -> None:
    with pytest.raises(ValidationError):
        DiscoveryLocation(file="src/app.py", line=1, label="x" * 121)


@pytest.mark.parametrize("anchor", [{}, {"line": 2}], ids=["file", "line"])
def test_normalization_preserves_the_complete_grounded_candidate(anchor) -> None:
    snippet = "const message = '" + ("x" * 450) + "';"
    path = "src/app.ts"
    proposal = {
        "category": "example",
        "description": "Long evidence remains intact when it is grounded.",
        "locations": [{"file": path, "label": "L" * 120, **anchor}],
        "evidence": [snippet],
    }
    candidate = discovery_stage._normalize_candidate(
        {path: f"// message\n{snippet}\n"}, DiscoveryCandidate.model_validate(proposal)
    )
    assert candidate is not None
    assert candidate.model_dump(exclude_none=True) == proposal
    assert candidate.model_dump().keys() == proposal.keys()


def _entry(path: str, content: str) -> DiscoveryEntry:
    return DiscoveryEntry(
        path=path,
        language="python",
        size_bytes=len(content.encode()),
        include_reason="text-candidate",
    )


@pytest.mark.asyncio
async def test_scan_persists_the_chunk_history_and_budgets_the_delivered_prompt(
    tmp_path: Path,
) -> None:
    source = "print('一')\n"
    (tmp_path / "app.py").write_text(source, encoding="utf-8")
    entries = [_entry("app.py", source)]
    chunks, skipped = discovery_stage._pack_discovery_chunks(
        entries=entries, root=tmp_path, target_tokens=50_000, hard_limit_tokens=200_000
    )
    assert not skipped
    (chunk,) = chunks
    expected = build_repository_discovery_user_prompt(
        chunk_id="discovery-chunk-0001", entries=entries, sources={"app.py": source}
    )

    async def respond(*, trajectory_paths, user_prompt, **kwargs):
        assert user_prompt == expected
        TrajectoryWriter(trajectory_paths).write_messages(
            [AIMessage(content="chunk scan response")]
        )
        return DiscoveryOutput()

    with patch.object(execution, "run_discovery_agent", side_effect=respond) as run:
        result = await discovery_stage.scan_discovery_chunk(
            chunk=chunk, root=tmp_path, discovery_artifacts_path=tmp_path
        )
    run.assert_awaited_once()
    assert chunk.token_count == count_tokens_approximately(
        [
            {"role": "system", "content": build_repository_discovery_system_prompt()},
            {"role": "user", "content": expected},
        ]
    )
    assert result.chunk_id == "discovery-chunk-0001"
    assert [(file.path, file.candidate_count) for file in result.file_results] == [
        ("app.py", 0)
    ]
    messages = read_trajectory_messages(
        tmp_path / "trajectories" / "discovery-chunk-0001.jsonl"
    )
    assert [message["content"] for message in messages] == ["chunk scan response"]


@pytest.mark.asyncio
async def test_execute_discovery_raises_agent_runtime_errors() -> None:
    sources = {"app.py": "pass"}
    chunk = DiscoveryChunk(
        chunk_id="unit-1", entries=[_entry("app.py", "pass")], token_count=1
    )
    failure = RuntimeError("missing structured response")
    with (
        patch.object(execution, "run_discovery_agent", side_effect=failure),
        pytest.raises(RuntimeError) as raised,
    ):
        await discovery_stage.run_repository_discovery_agent(
            chunk=chunk, sources=sources
        )
    assert raised.value is failure


@pytest.fixture
def deployment(monkeypatch: pytest.MonkeyPatch):
    resolve = Mock(return_value=SimpleNamespace(profile={"max_input_tokens": 200_001}))
    monkeypatch.setattr(discovery_stage, "resolve_chat_deployment_for_agent", resolve)
    return resolve


@pytest.mark.parametrize(
    "ratio,target", [((1, 5), 40_000), ((1, 3), 66_667), ((4, 5), 160_000)]
)
def test_token_budgets_round_down_with_the_bound_deployment(deployment, ratio, target):
    assert discovery_stage.discovery_chunk_token_limits(ratio) == (
        200_001,
        target,
        160_000,
    )
    deployment.assert_called_once_with("repository-discovery")


@pytest.mark.parametrize("ratio", [(0, 1), (1, 0), (-1, -2), (5, 6)])
def test_invalid_target_ratio_prevents_packing(deployment, ratio):
    with pytest.raises(ValueError, match="ratio"):
        discovery_stage.discovery_chunk_token_limits(ratio)


@pytest.mark.parametrize("system_tokens", [40_000, 40_001])
def test_target_requires_space_for_source_after_the_system_prompt(
    deployment, system_tokens
):
    with (
        patch.object(
            discovery_stage, "count_tokens_approximately", return_value=system_tokens
        ),
        pytest.raises(ValueError, match="exceed the discovery system prompt size"),
    ):
        discovery_stage.discovery_chunk_token_limits()


@pytest.mark.parametrize(
    "strategy,expected",
    [
        (
            "batched",
            [(["a.py"], 40), (["b.py"], 100), (["c.py", "d.py"], 50), (["f.py"], 9)],
        ),
        (
            "single-file",
            [
                (["a.py"], 40),
                (["b.py"], 100),
                (["c.py"], 40),
                (["d.py"], 10),
                (["f.py"], 9),
            ],
        ),
    ],
)
def test_packing_accounts_for_overflow_and_resumes_after_skips(
    tmp_path: Path, strategy, expected
):
    """The target splits batches. A single file may fill the hard limit exactly."""
    sources = {
        "a.py": "40",
        "gone.py": "1",
        "b.py": "100",
        "c.py": "40",
        "d.py": "10",
        "e.py": "101",
        "f.py": "9",
    }
    entries = [_entry(name, text) for name, text in sources.items()]
    for name, text in sources.items():
        if name != "gone.py":
            (tmp_path / name).write_text(text, encoding="utf-8")

    measured = {}

    def estimate(*, chunk_id, entries, sources):
        # The file content gives its cost. Bytes and tokens deliberately differ.
        measured[chunk_id, tuple(item.path for item in entries)] = dict(sources)
        return sum(map(int, sources.values()))

    with patch.object(
        discovery_stage, "_estimate_discovery_prompt_tokens", side_effect=estimate
    ):
        chunks, skipped = discovery_stage._pack_discovery_chunks(
            entries=entries,
            root=tmp_path,
            target_tokens=50,
            hard_limit_tokens=100,
            strategy=strategy,
        )
    assert [
        (chunk.chunk_id, [entry.path for entry in chunk.entries], chunk.token_count)
        for chunk in chunks
    ] == [
        (f"discovery-chunk-{index:04d}", paths, cost)
        for index, (paths, cost) in enumerate(expected, 1)
    ]
    for chunk in chunks:
        paths = tuple(entry.path for entry in chunk.entries)
        assert measured[chunk.chunk_id, paths] == {
            path: sources[path] for path in paths
        }
    assert skipped == [
        DiscoverySkippedFile(
            path="gone.py", reason="binary-or-unreadable", size_bytes=1
        ),
        DiscoverySkippedFile(
            path="e.py",
            reason="token-budget-exceeded",
            size_bytes=3,
            token_count=101,
            hard_limit_tokens=100,
        ),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "mode,expected_files,expected_chunks",
    [
        ("full", ["a.py", "b.py", "c.py"], [["a.py"], ["b.py"], ["c.py"]]),
        ("incremental", ["b.py", "c.py"], [["b.py", "c.py"]]),
    ],
)
async def test_prepared_manifest_and_persisted_limits_agree(
    tmp_path: Path, monkeypatch, deployment, mode, expected_files, expected_chunks
):
    workspace = tmp_path / "input"
    workspace.mkdir()
    artifacts = tmp_path / "artifacts"
    artifacts.mkdir()
    result_path = artifacts / "discovery-result.json"
    result_path.write_text("stale", encoding="utf-8")
    for path in ["a.py", "b.py", "c.py", "ignored.py"]:
        (workspace / path).write_text("pass", encoding="utf-8")
    monkeypatch.delenv("AGENT_DISCOVERY_CHUNK_STRATEGY", raising=False)
    monkeypatch.setenv("AGENT_DISCOVERY_MAX_CONCURRENCY", "2")
    scope = RepositoryScanScope(
        paths_ignore=["ignored.py"],
        incremental_changed_files=[
            RepositoryChangedFile(path=path, status="modified", previous_path=None)
            for path in ["c.py", "b.py", "ignored.py"]
        ],
    )
    prepare = partial(
        discovery_stage.prepare_discovery_chunks,
        workspace_root=workspace,
        scan_mode=mode,
        scan_scope=scope,
        discovery_artifacts_path=artifacts,
    )
    manifest = (
        prepare()
        if mode == "full"
        else prepare(chunk_strategy="batched", chunk_target_ratio=(1, 3))
    )
    assert not result_path.exists()
    assert (
        manifest.workspace_root,
        manifest.discovery_artifacts_path,
        manifest.scan_mode,
    ) == (str(workspace), str(artifacts), mode)
    assert [e.path for e in manifest.entries] == expected_files
    assert [
        [e.path for e in chunk.entries] for chunk in manifest.chunks
    ] == expected_chunks
    assert manifest.skipped_files == [
        DiscoverySkippedFile(path="ignored.py", size_bytes=4, reason="paths-ignore")
    ]
    assert manifest.max_concurrency == (2 if mode == "full" else 1)
    limits = {
        "deployment_input_limit_tokens": 200_001,
        "chunk_target_tokens": 40_000 if mode == "full" else 66_667,
        "chunk_target_ratio": "1/5" if mode == "full" else "1/3",
        "chunk_hard_limit_tokens": 160_000,
        "chunk_strategy": "single-file" if mode == "full" else "batched",
    }
    budgets = manifest.model_dump(include=set(limits))
    assert budgets == limits
    assert json.loads((artifacts / "discovery-chunks.json").read_bytes()) == {
        "metadata": limits,
        "counts": {
            "chunk_count": len(expected_chunks),
            "file_count": len(expected_files),
        },
        "chunks": [chunk.model_dump() for chunk in manifest.chunks],
    }
    with patch.object(execution, "run_discovery_agent", return_value=DiscoveryOutput()):
        results = [
            await discovery_stage.scan_discovery_chunk(chunk=chunk, root=workspace)
            for chunk in manifest.chunks
        ]
    result = discovery_stage.build_discovery_result_from_chunks(
        entries=manifest.entries,
        skipped_files=manifest.skipped_files,
        chunks=manifest.chunks,
        chunk_results=results,
        scan_mode=mode,
        discovery_concurrency=manifest.max_concurrency,
        **budgets,
    )
    assert not result_path.exists()
    discovery_stage.persist_discovery_result(
        discovery_artifacts_path=artifacts, result=result
    )
    stored = json.loads(result_path.read_bytes())
    assert stored == result.model_dump(mode="json", exclude_none=True)
    assert [file["path"] for file in stored["files"]] == expected_files
    assert stored["counts"] == {
        "scannable_file_count": len(expected_files),
        "scanned_file_count": len(expected_files),
        "skipped_file_count": 1,
        "candidate_count": 0,
    }
    assert stored["metadata"] == {
        "scan_mode": mode,
        "discovery_concurrency": manifest.max_concurrency,
        "discovery_chunk_count": len(expected_chunks),
        **{"discovery_" + k: v for k, v in limits.items()},
    }
    assert stored["skipped_files"] == [
        {"path": "ignored.py", "size_bytes": 4, "reason": "paths-ignore"}
    ]


def test_failed_preparation_clears_both_stale_artifacts(tmp_path: Path, deployment):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    files = [tmp_path / f"discovery-{suffix}.json" for suffix in ("result", "chunks")]
    for path in files:
        path.write_text("stale", encoding="utf-8")
    with pytest.raises(ValueError, match="strategy"):
        discovery_stage.prepare_discovery_chunks(
            workspace_root=workspace,
            scan_mode="full",
            scan_scope=RepositoryScanScope(
                paths_ignore=[], incremental_changed_files=[]
            ),
            discovery_artifacts_path=tmp_path,
            chunk_strategy="unknown",
        )
    assert not any(path.exists() for path in files)


def test_filtering_preserves_candidate_type_and_original_evidence() -> None:
    """The model requires evidence, but triage may receive a filtered empty list."""
    proposal = DiscoveryCandidate(
        category="example",
        description="An unverified claim",
        locations=[DiscoveryLocation(file="app.py", label="call")],
        evidence=["not in the source"],
    )
    original = proposal.model_dump()
    candidate = discovery_stage._normalize_candidate(
        {"app.py": "print('ok')\n"},
        proposal,
    )
    assert candidate is not None
    assert type(candidate) is type(proposal)
    assert proposal.model_dump() == original
    assert candidate.evidence == []
    assert [
        location.model_dump(exclude_none=True) for location in candidate.locations
    ] == [{"file": "app.py", "label": "call"}]


@pytest.mark.parametrize("evidence", [["execute(query)"], ["missing snippet"]])
def test_normalize_candidate_recovers_location_or_discards_candidate(evidence) -> None:
    candidate = DiscoveryCandidate(
        category="injection",
        description="Untrusted query",
        locations=[DiscoveryLocation(file="missing.py", line=99, label="query")],
        evidence=evidence,
    )
    original = candidate.model_dump()
    result = discovery_stage._normalize_candidate(
        {"app.py": "# query\nexecute(query)\n"}, candidate
    )
    assert candidate.model_dump() == original
    if evidence == ["missing snippet"]:
        assert result is None
    else:
        assert result is not None
        assert result.locations == [
            DiscoveryLocation(file="app.py", line=2, label="execute(query)")
        ]
        assert result.evidence == evidence

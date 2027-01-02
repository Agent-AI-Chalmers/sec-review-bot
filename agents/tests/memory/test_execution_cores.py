from compression.zstd import decompress
from io import BytesIO
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest
from deepagents.backends import CompositeBackend

from sec_review_agents.agents.memory_extractor.model import MemoryObservationOutput
from sec_review_agents.agents.memory_extractor.prompts import build_extractor_prompt
from sec_review_agents.agents.memory_maintainer.model import (
    MemoryMaintenanceOutput,
    ObservationDecision,
)
from sec_review_agents.agents.memory_maintainer.prompts import build_maintenance_prompt
from sec_review_agents.artifacts import s3_adapter
from sec_review_agents.memory import coordinated_maintenance as coordinated
from sec_review_agents.memory import extractor, maintainer
from sec_review_agents.memory.catalog_client import MemoryCatalogClient
from sec_review_agents.memory.memory_tree_artifact import (
    build_memory_tree_artifact,
    materialize_memory_tree,
    memory_tree_artifact_s3_key,
)
from sec_review_agents.memory.trajectory_artifact import memory_agent_trajectory_s3_key
from sec_review_agents.resources.loader import load_prompt_resource

pytestmark = pytest.mark.asyncio


@pytest.mark.parametrize(
    ("explicit", "job", "expected_id", "bodies"),
    [
        ("Explicit Extraction/1", "job-2", "explicit-extraction-1", ["One.", "Two."]),
        (None, "Job 2", "job-2", []),
        (None, None, None, ["One."]),
    ],
)
async def test_extractor_stages_unique_sources_in_prompt_and_provenance_order(
    tmp_path, monkeypatch, explicit, job, expected_id, bodies
):
    root = tmp_path / "review"
    published = root / "trajectories"
    published.mkdir(parents=True)
    analyzer = published / "0001-analyzer-initial.jsonl"
    verifier = published / "0003-verifier-follow-up.jsonl"
    notes = tmp_path / "Notes.jsonl"
    verifier.write_bytes(b'{"seq":3}\n')
    (published / "0002-cvss-initial.jsonl").write_bytes(b'{"seq":2}\n')
    analyzer.write_bytes(b'{"seq":1}\n')
    notes.write_bytes(b'{"seq":4}\n')
    output = tmp_path / "extractor.jsonl"
    create = Mock()
    monkeypatch.setattr(extractor, "create_chat_model", create)

    async def invoke(
        *,
        model,
        backend,
        user_prompt,
        source_trajectory_root,
        extractor_trajectory_path,
    ):
        assert model is create.return_value
        assert isinstance(backend, CompositeBackend)
        assert extractor_trajectory_path == output
        assert {p.name: p.read_bytes() for p in source_trajectory_root.iterdir()} == {
            "0001-analyzer-initial.jsonl": analyzer.read_bytes(),
            "0002-verifier-follow-up.jsonl": verifier.read_bytes(),
            "0003-notes.jsonl": notes.read_bytes(),
        }
        assert user_prompt == build_extractor_prompt(
            [
                ("analyzer initial", Path("/trajectories/0001-analyzer-initial.jsonl")),
                (
                    "verifier follow-up",
                    Path("/trajectories/0002-verifier-follow-up.jsonl"),
                ),
                ("Notes", Path("/trajectories/0003-notes.jsonl")),
            ]
        )
        return MemoryObservationOutput(observations=bodies)

    monkeypatch.setattr(extractor, "run_memory_extractor_agent", invoke)
    preview = await extractor.preview_memory_observation_from_paths(
        [root, analyzer, verifier, notes],
        extraction_id_value=explicit,
        job_id=job,
        deployment="extract",
        source_workflow="issue-review",
        run_id="run-1",
        extractor_trajectory_path=output,
    )

    create.assert_called_once_with(
        agent_name="memory-extractor", deployment_override="extract"
    )
    assert preview.extraction_id == (
        expected_id or extractor.extraction_id([analyzer, verifier, notes])
    )
    assert preview.skipped is (not bodies)
    assert preview.extractor_trajectory_path == output
    assert preview.summary
    assert len(preview.observations) == len(bodies)
    for document, body in zip(preview.observations, bodies, strict=True):
        assert "issue-review" in document and "run-1" in document
        assert "analyzer initial, verifier follow-up, Notes" in document
        assert document.endswith(f"\n{body}\n")


async def test_extractor_distinguishes_empty_review_from_missing_input(
    tmp_path, monkeypatch
):
    create = Mock()
    monkeypatch.setattr(extractor, "create_chat_model", create)
    output = tmp_path / "extractor.jsonl"
    preview = await extractor.preview_memory_observation_from_paths(
        [tmp_path],
        extraction_id_value="---",
        job_id="job-1",
        extractor_trajectory_path=output,
    )
    assert preview.extraction_id == "trajectory"
    assert preview.skipped is True
    assert preview.summary
    assert preview.observations == []
    assert preview.extractor_trajectory_path is None
    missing = tmp_path / "missing.jsonl"
    with pytest.raises(FileNotFoundError) as error:
        await extractor.preview_memory_observation_from_paths(
            [missing], extractor_trajectory_path=output
        )
    assert str(missing) in str(error.value)
    create.assert_not_called()


def _base_tree(root: Path, topic: str | None) -> Path:
    (root / "topics").mkdir(parents=True)
    (root / "MEMORY.md").write_text("# Existing\n")
    if topic:
        (root / topic).parent.mkdir(parents=True, exist_ok=True)
        (root / topic).write_text("Existing topic.\n")
    return root


async def test_maintainer_edits_only_the_candidate_and_uses_the_requested_trajectory(
    tmp_path, monkeypatch
):
    base = _base_tree(tmp_path / "base", "topics/existing.md")
    candidate = tmp_path / "candidate"
    trajectory = tmp_path / "custom.jsonl"
    source = tmp_path / "source.md"
    source.write_text("New lesson.\n")
    report = MemoryMaintenanceOutput(
        observation_decisions=[
            ObservationDecision(
                observation_id="one", action="added", topics=["new.md"], reason="New."
            )
        ],
        summary="Updated.",
    )

    async def invoke(*, backend, worktree_root, trajectory_paths, **kwargs):
        assert worktree_root == candidate
        assert trajectory_paths == (trajectory,)
        assert backend.write("/memory/topics/new.md", "Added").error is None
        (worktree_root / "observations/observation-0001.md").write_text("Changed")
        return report

    create = Mock()
    monkeypatch.setattr(maintainer, "create_chat_model", create)
    monkeypatch.setattr(maintainer, "run_memory_maintainer_agent", invoke)
    result = await maintainer.maintain_memory_tree(
        base_memory_tree=base,
        observations=[("one", source)],
        worktree_root=candidate,
        maintainer_trajectory_path=trajectory,
    )

    create.assert_called_once_with(
        agent_name="memory-maintainer", deployment_override=None
    )
    assert result == maintainer.MemoryMaintenanceResult(candidate, trajectory, report)
    assert (candidate / "topics/new.md").read_text() == "Added"
    assert (candidate / "topics/existing.md").read_text() == "Existing topic.\n"
    assert not (base / "topics/new.md").exists()
    assert not (base / "observations").exists()
    assert source.read_text() == "New lesson.\n"


@pytest.mark.parametrize(
    ("reorganize", "base", "ids", "error"),
    [
        (True, None, [], ValueError),
        (True, "empty", [], ValueError),
        (True, "active", ["one"], ValueError),
        (False, "active", [], ValueError),
        (False, "no-index", ["one"], ValueError),
        (False, "active", ["same", "same"], ValueError),
        (False, "active", ["missing"], FileNotFoundError),
    ],
)
async def test_maintainer_rejects_invalid_inputs_before_model_creation(
    tmp_path, monkeypatch, reorganize, base, ids, error
):
    tree = _base_tree(
        tmp_path / "base", None if base == "empty" else "topics/existing.md"
    )
    if base == "no-index":
        (tree / "MEMORY.md").unlink()
    observations = []
    for i, name in enumerate(ids):
        source = tmp_path / f"{i}.md"
        if name != "missing":
            source.write_text(f"Lesson {i}.\n")
        observations.append((name, source))
    create = Mock()
    monkeypatch.setattr(maintainer, "create_chat_model", create)
    with pytest.raises(error):
        await maintainer.maintain_memory_tree(
            base_memory_tree=tree if base else None,
            observations=observations,
            worktree_root=tmp_path / "candidate",
            maintainer_trajectory_path=tmp_path / "maintainer.jsonl",
            reorganization=reorganize,
        )
    create.assert_not_called()


@pytest.fixture
def catalog() -> Mock:
    client = Mock(spec=MemoryCatalogClient)
    client.list_version_publications.return_value = []
    return client


@pytest.fixture
def objects(monkeypatch, catalog) -> dict[str, bytes]:
    """Keep real archive bytes across the temporary worktree's lifetime."""
    blobs: dict[str, bytes] = {}
    storage = Mock()

    def upload(*, Bucket, Key, Body, **kwargs):
        catalog.reserve_version_publication.assert_called_once()
        catalog.confirm_version_publication.assert_not_called()
        assert Bucket == "artifacts" and Key not in blobs
        blobs[Key] = Body.read()

    storage.put_object.side_effect = upload
    storage.get_object.side_effect = lambda *, Bucket, Key: {
        "ContentLength": len(blobs[Key]),
        "Body": BytesIO(blobs[Key]),
    }
    monkeypatch.setenv("SEC_REVIEW_ARTIFACT_S3_BUCKET", "artifacts")
    monkeypatch.setattr(s3_adapter, "_s3_client", lambda: storage)
    return blobs


def _active_reference(tmp_path: Path, objects: dict[str, bytes], topic: str | None):
    tree = _base_tree(tmp_path / "existing", topic)
    archive = build_memory_tree_artifact(
        memory_content_root=tree, output_dir=tmp_path / "active"
    )
    key = memory_tree_artifact_s3_key(archive.digest)
    objects[key] = Path.from_uri(archive.uri).read_bytes()
    return s3_adapter.planned_s3_artifact(archive, key=key).as_dict()


@pytest.mark.parametrize(
    ("kind", "version", "topic"),
    [
        ("learning", 0, None),
        ("learning", 3, "topics/existing.md"),
        ("reorganization", 1, "topics/web/auth.md"),
        ("reorganization", 2, "topics/existing.md"),
    ],
)
async def test_prepared_version_round_trips_the_candidate_trajectory_and_decisions(
    tmp_path, monkeypatch, catalog, objects, kind, version, topic
):
    active = _active_reference(tmp_path, objects, topic) if version else None
    learning = kind == "learning"
    lessons = {"obs-z": "First lesson.\n", "obs-a": "第二条。\n"} if learning else {}
    catalog.get_memory_tree.return_value = {
        "version": version,
        "memory_tree_reference": active,
    }
    catalog.get_learning_input.return_value = {
        "expected_active_version": version,
        "active_memory_tree_reference": active,
        "observations": [
            {"observation_id": oid, "body_markdown": body}
            for oid, body in lessons.items()
        ],
    }
    report = MemoryMaintenanceOutput(
        observation_decisions=[
            ObservationDecision(
                observation_id=oid,
                action="added",
                topics=["new.md"],
                reason="Relevant.",
            )
            for oid in lessons
        ],
        summary="Updated the index.",
    )
    trace = b'{"seq":1,"stage":"maintainer"}\n'
    create = Mock()

    async def invoke(
        *, model, backend, worktree_root, user_prompt, observation_ids, trajectory_paths
    ):
        assert model is create.return_value
        assert observation_ids == list(lessons)
        expected_index = (
            "# Existing\n"
            if version
            else load_prompt_resource("memory/initial-index.md") + "\n"
        )
        assert (worktree_root / "MEMORY.md").read_text() == expected_index
        assert (worktree_root / "topics").is_dir()
        staged = sorted((worktree_root / "observations").iterdir())
        assert [p.name for p in staged] == [
            f"observation-{i:04d}.md" for i in range(1, len(lessons) + 1)
        ]
        assert [p.read_text() for p in staged] == list(lessons.values())
        assert user_prompt == build_maintenance_prompt(
            [
                (oid, f"/memory/observations/observation-{i:04d}.md")
                for i, oid in enumerate(lessons, 1)
            ],
            reorganization=not learning,
        )
        assert backend.write("/memory/topics/new.md", "New topic.").error is None
        (worktree_root / "MEMORY.md").write_text("# Updated\n")
        (path,) = trajectory_paths
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_bytes(trace)
        return report

    monkeypatch.setattr(maintainer, "create_chat_model", create)
    monkeypatch.setattr(maintainer, "run_memory_maintainer_agent", invoke)
    if learning:
        commit = await coordinated.prepare_coordinated_memory_learning(
            catalog_client=catalog,
            operation_id="op-1",
            batch_size=5,
            deployment="memory",
        )
        catalog.get_learning_input.assert_called_once_with(limit=5)
        catalog.get_memory_tree.assert_not_called()
    else:
        result = await coordinated.prepare_coordinated_memory_reorganization(
            catalog_client=catalog, operation_id="op-1", deployment="memory"
        )
        assert result.summary
        commit = result.commit_input
        catalog.get_memory_tree.assert_called_once_with()
        catalog.get_learning_input.assert_not_called()

    create.assert_called_once_with(
        agent_name="memory-maintainer", deployment_override="memory"
    )
    catalog.list_version_publications.assert_called_once_with("op-1", kind=kind)
    assert commit is not None
    assert commit.operation_id == "op-1"
    assert commit.expected_active_version == version
    assert commit.source_kind == kind
    assert commit.observation_ids == tuple(lessons)
    assert commit.maintenance_report == report
    intent = {
        "expected_active_version": version,
        "memory_tree_reference": commit.memory_tree_reference.as_dict(),
        "source": {
            "kind": kind,
            "operation_id": "op-1",
            "trajectory_reference": commit.trajectory_reference.as_dict(),
            "maintenance_report": report.model_dump(mode="json"),
            **({"observation_ids": list(lessons)} if learning else {}),
        },
    }
    catalog.reserve_version_publication.assert_called_once_with(intent)
    catalog.confirm_version_publication.assert_called_once_with(intent)

    key = memory_agent_trajectory_s3_key(
        agent_name="memory-maintainer", digest=commit.trajectory_reference.digest
    )
    assert commit.trajectory_reference.uri == f"s3://artifacts/{key}"
    assert decompress(objects[key]) == trace
    tree = materialize_memory_tree(
        commit.memory_tree_reference, destination=tmp_path / "readback"
    )
    assert {p.name for p in tree.iterdir()} == {"MEMORY.md", "topics"}
    assert (tree / "MEMORY.md").read_text() == "# Updated\n"
    assert (tree / "topics/new.md").read_text() == "New topic."
    if topic:
        assert (tree / topic).read_text() == "Existing topic.\n"


@pytest.mark.parametrize("topic", [None, "topics/existing.md"])
async def test_reorganization_does_not_publish_an_empty_or_unchanged_tree(
    tmp_path, monkeypatch, catalog, objects, topic
):
    catalog.get_memory_tree.return_value = {
        "version": 1,
        "memory_tree_reference": _active_reference(tmp_path, objects, topic),
    }
    invoke = AsyncMock(
        return_value=MemoryMaintenanceOutput(
            observation_decisions=[], summary="No change."
        )
    )
    monkeypatch.setattr(maintainer, "create_chat_model", Mock())
    monkeypatch.setattr(maintainer, "run_memory_maintainer_agent", invoke)
    result = await coordinated.prepare_coordinated_memory_reorganization(
        catalog_client=catalog, operation_id="op-1"
    )

    assert result.commit_input is None
    assert result.summary
    if topic:
        invoke.assert_awaited_once()
        assert result.summary == "Reorganization produced no memory changes."
    else:
        invoke.assert_not_awaited()
    catalog.reserve_version_publication.assert_not_called()
    catalog.confirm_version_publication.assert_not_called()


@pytest.mark.parametrize(
    ("version", "reference"), [(0, {}), (True, {}), ("1", {}), (1, None), (1, [])]
)
async def test_reorganization_skips_missing_active_memory(catalog, version, reference):
    catalog.get_memory_tree.return_value = {
        "version": version,
        "memory_tree_reference": reference,
    }
    result = await coordinated.prepare_coordinated_memory_reorganization(
        catalog_client=catalog, operation_id="op-1"
    )
    assert result.commit_input is None
    assert result.summary == "No active memory to reorganize."
    catalog.reserve_version_publication.assert_not_called()


async def test_empty_learning_queue_stops_before_reservation(catalog):
    catalog.get_learning_input.return_value = None
    assert (
        await coordinated.prepare_coordinated_memory_learning(
            catalog_client=catalog, operation_id="op-1", batch_size=4
        )
        is None
    )
    catalog.reserve_version_publication.assert_not_called()


@pytest.mark.parametrize("learning", [True, False])
async def test_catalog_must_not_select_a_local_memory_archive(
    tmp_path, catalog, learning
):
    tree = _base_tree(tmp_path / "base", "topics/existing.md")
    active = build_memory_tree_artifact(
        memory_content_root=tree, output_dir=tmp_path / "published"
    ).as_dict()
    catalog.get_memory_tree.return_value = {
        "version": 1,
        "memory_tree_reference": active,
    }
    catalog.get_learning_input.return_value = {
        "expected_active_version": 1,
        "active_memory_tree_reference": active,
        "observations": [{"observation_id": "one", "body_markdown": "One."}],
    }
    with pytest.raises(ValueError, match="S3"):
        if learning:
            await coordinated.prepare_coordinated_memory_learning(
                catalog_client=catalog, operation_id="op-1", batch_size=3
            )
        else:
            await coordinated.prepare_coordinated_memory_reorganization(
                catalog_client=catalog, operation_id="op-1"
            )
    catalog.reserve_version_publication.assert_not_called()


@pytest.mark.parametrize(
    ("invalid", "diagnostic"),
    [
        ({"expected_active_version": "0"}, "expected active version"),
        ({"expected_active_version": False}, "expected active version"),
        ({"expected_active_version": -1}, "expected active version"),
        ({"expected_active_version": 1}, "null exactly at version 0"),
        ({"active_memory_tree_reference": []}, "active memory reference"),
        ({"active_memory_tree_reference": {}}, "null exactly at version 0"),
        ({"observations": ["one"]}, "observation"),
        (
            {"observations": [{"observation_id": 1, "body_markdown": "Text."}]},
            "observation_id",
        ),
        (
            {"observations": [{"observation_id": "", "body_markdown": "Text."}]},
            "observation_id",
        ),
        (
            {"observations": [{"observation_id": "one", "body_markdown": 1}]},
            "body_markdown",
        ),
        (
            {"observations": [{"observation_id": "one", "body_markdown": ""}]},
            "body_markdown",
        ),
        (None, "active memory"),
    ],
)
async def test_learning_rejects_invalid_catalog_inputs_before_model_creation(
    catalog, monkeypatch, invalid, diagnostic
):
    create = Mock()
    monkeypatch.setattr(maintainer, "create_chat_model", create)
    payload = {
        "expected_active_version": 0,
        "observations": [{"observation_id": "one", "body_markdown": "Text."}],
    }
    if invalid is not None:
        payload.update({"active_memory_tree_reference": None, **invalid})
    catalog.get_learning_input.return_value = payload
    with pytest.raises(ValueError, match=diagnostic):
        await coordinated.prepare_coordinated_memory_learning(
            catalog_client=catalog, operation_id="op-1", batch_size=3
        )
    create.assert_not_called()
    catalog.reserve_version_publication.assert_not_called()


@pytest.mark.parametrize("observations", [[], "one", None])
async def test_learning_requires_a_nonempty_batch_when_catalog_returns_input(
    catalog, observations
):
    catalog.get_learning_input.return_value = {
        "expected_active_version": 0,
        "active_memory_tree_reference": None,
        "observations": observations,
    }
    with pytest.raises(RuntimeError):
        await coordinated.prepare_coordinated_memory_learning(
            catalog_client=catalog, operation_id="op-1", batch_size=3
        )
    catalog.reserve_version_publication.assert_not_called()

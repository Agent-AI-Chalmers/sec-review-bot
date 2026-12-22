from pathlib import Path

import pytest

from sec_review_agents.filesystem.local_backend import LocalFilesystemBackend


@pytest.mark.parametrize(
    ("pattern", "expected"),
    [
        ("*.env", {"/app.env"}),
        (".*env", {"/.env"}),
        ("**/*.py", {"/app.py", "/nested/test.py"}),
        (
            "*.{py,env}",
            {"/app.py", "/app.env", "/nested/test.py", "/.hidden/secret.py"},
        ),
        ("**/.*env", {"/.env"}),
        ("!(app).py", set()),
    ],
)
def test_glob_preserves_hidden_file_and_pattern_boundaries(
    tmp_path: Path, pattern: str, expected: set[str]
) -> None:
    """Check hidden basenames separately from traversal through hidden directories.

    Unanchored patterns match basenames at any depth, including hidden directories.
    Negated extglobs are unsupported; do not silently treat them as exclusions.
    """
    for name in [".env", "app.env", "app.py", "nested/test.py", ".hidden/secret.py"]:
        target = tmp_path / name
        target.parent.mkdir(exist_ok=True)
        target.write_text("fixture")
    result = LocalFilesystemBackend(tmp_path).glob(pattern)
    assert result.error is None
    assert {match["path"] for match in result.matches or []} == expected


@pytest.mark.parametrize("directory", [False, True])
@pytest.mark.asyncio
async def test_read_only_delete_rejects_sync_and_async(tmp_path: Path, directory: bool):
    target = tmp_path / "target"
    if directory:
        target.mkdir()
        (target / "file").write_text("keep")
    else:
        target.write_text("keep")
    backend = LocalFilesystemBackend(tmp_path, writable=False)
    assert backend.delete("/target").error
    assert (await backend.adelete("/target")).error
    assert target.exists()


@pytest.mark.parametrize("path", ["/link", "/link/file"])
def test_delete_does_not_follow_symlinks(tmp_path: Path, path: str):
    target = tmp_path / "target"
    target.mkdir()
    (target / "file").write_text("keep")
    (tmp_path / "link").symlink_to(target, target_is_directory=True)
    result = LocalFilesystemBackend(tmp_path).delete(path)
    assert result.error
    assert (target / "file").read_text() == "keep"
    assert (tmp_path / "link").is_symlink()


def test_writable_delete_removes_regular_directory(tmp_path: Path):
    (tmp_path / "target").mkdir()
    (tmp_path / "target/file").write_text("remove")
    assert LocalFilesystemBackend(tmp_path).delete("/target").error is None
    assert not (tmp_path / "target").exists()


@pytest.mark.asyncio
async def test_read_only_mount_rejects_all_mutations(tmp_path: Path):
    path = tmp_path / "file"
    path.write_text("keep")
    backend = LocalFilesystemBackend(tmp_path, writable=False)
    assert backend.write("/file", "change").error
    assert backend.edit("/file", "keep", "change").error
    assert backend.upload_files([("/file", b"change")])[0].error
    assert (await backend.awrite("/file", "change")).error
    assert (await backend.aedit("/file", "keep", "change")).error
    assert (await backend.aupload_files([("/file", b"change")]))[0].error
    assert path.read_text() == "keep"


@pytest.mark.parametrize(
    ("original", "old", "new", "expected"),
    [
        (b"old\r\n", "old\n", "new\n", b"new\r\n"),
        (b"old\r\nlast", "old\nlast", "new\nlast", b"new\r\nlast"),
        (b"old\r\nkeep\n", "old", "new", b"new\r\nkeep\n"),
        (b"old\r\nkeep\n", "old\nkeep\n", "new\nkeep\n", b"new\nkeep\n"),
        (b"old\n", "old\n", "new\n", b"new\n"),
    ],
    ids=["crlf", "no-final-newline", "mixed-exact", "mixed-fallback", "lf"],
)
def test_local_edit_preserves_upstream_newline_semantics(
    tmp_path: Path, original: bytes, old: str, new: str, expected: bytes
):
    """LF reads must remain editable without rewriting pure CRLF files.

    Mixed endings survive exact matches; normalized fallback may convert to LF.
    """
    path = tmp_path / "file"
    path.write_bytes(original)
    backend = LocalFilesystemBackend(tmp_path)
    result = backend.read("/file")
    assert result.file_data == {
        "content": original.decode().replace("\r\n", "\n"),
        "encoding": "utf-8",
    }
    assert backend.edit("/file", old, new).error is None
    assert path.read_bytes() == expected

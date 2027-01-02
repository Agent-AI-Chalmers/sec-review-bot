import json
import tarfile
from pathlib import Path

from sec_review_agents.artifacts.reference import local_artifact_reference
from sec_review_agents.artifacts.tar_zstd import canonical_tar_info
from tests.contract_fixtures import contract_fixture


def write_test_input_bundle(
    root: Path, *, manifest: dict[str, object] | None = None
) -> dict[str, object]:
    root.mkdir(parents=True, exist_ok=True)
    if manifest is None:
        manifest = contract_fixture("input-bundle-manifest.json")
    (root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    (root / "workspace.snapshot.tar").touch()
    archive_path = Path(f"{root}.tar.zst")
    with tarfile.open(archive_path, mode="w:zst", format=tarfile.PAX_FORMAT) as archive:
        for name in ["manifest.json", "workspace.snapshot.tar"]:
            archive.add(root / name, arcname=name, filter=canonical_tar_info)
    return local_artifact_reference(archive_path).as_dict()

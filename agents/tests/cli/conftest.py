from pathlib import Path

import pytest

from sec_review_agents.cli.local_materialization.common import ReviewBundle
from tests.contract_fixtures import contract_fixture
from tests.input_bundle import write_test_input_bundle


@pytest.fixture
def local_issue(tmp_path: Path, monkeypatch) -> ReviewBundle:
    root = tmp_path / "run-1"
    monkeypatch.setenv("SEC_REVIEW_AGENT_INPUT_BUNDLE_ROOT", str(root))
    return ReviewBundle(
        workflow="issue-review",
        run_id=root.name,
        local_root_path=root,
        input=contract_fixture("issue-review-input.json")
        | {"input_bundle": write_test_input_bundle(root / "input")},
    )

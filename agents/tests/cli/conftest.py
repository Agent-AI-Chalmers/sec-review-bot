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


@pytest.fixture
def preview_record() -> dict:
    record = contract_fixture("review-record.json")
    record["analysis"]["narratives"][0]["control_review"] = {
        "reachable_assets": ["Queued retries"],
        "security_controls": ["Signature check"],
        "control_limits": ["No retry validation"],
    }
    # The final context line is a blank source line, significant to git apply.
    record["mitigation"]["patch_diff"] = (
        "--- a/src/webhook.ts\n+++ b/src/webhook.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n \n"
    )
    return record

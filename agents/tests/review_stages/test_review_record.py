import pytest
from pydantic import ValidationError
from temporalio.contrib.pydantic import pydantic_data_converter

from sec_review_agents.review_stages.cvss.result import build_cvss_v4_stage_result
from sec_review_agents.review_stages.mitigation.result import MitigationStageResult
from sec_review_agents.review_stages.record import ReviewRecord, build_review_record
from tests.analysis_fixtures import analysis_fixture
from tests.contract_fixtures import contract_validator
from tests.verification_fixtures import skipped_verification_fixture


def test_absent_stages_produce_empty_sections_and_no_scoring():
    record = build_review_record(
        analysis_result=None,
        mitigation_result=None,
        verifier_result=None,
        cvss_result=None,
    )
    assert isinstance(record, ReviewRecord)
    assert record == ReviewRecord()
    assert record.analysis.verdict is None
    assert record.cvss is None
    contract_validator("review-record.schema.json").validate(
        record.model_dump(mode="json")
    )


@pytest.mark.parametrize("verdict", ["unknown-verdict", ""])
def test_review_record_analysis_projection_rejects_unrecognized_verdicts(
    verdict,
) -> None:
    with pytest.raises(ValidationError) as error:
        ReviewRecord.model_validate({"analysis": {"verdict": verdict}})
    assert error.value.errors()[0]["loc"] == ("analysis", "verdict")


@pytest.mark.parametrize("reason", [None, "Insufficient evidence."])
def test_unscored_cvss_never_falls_back_to_raw_diagnostics(reason):
    record = ReviewRecord.model_validate(
        {
            "cvss": {
                "outcome": "not-scored",
                "not_scored_reason": reason,
                "raw": {"reason": "debug-only"},
            }
        }
    )
    cvss = record.model_dump(mode="json")["cvss"]
    assert cvss["outcome"] == "not-scored"
    assert cvss["not_scored_reason"] == reason
    assert cvss["severity"] is None
    assert cvss["base_score"] is None
    assert "raw" not in cvss


def test_repository_case_review_record_normalizes_integer_cvss_base_score() -> None:
    record = ReviewRecord.model_validate(
        {"cvss": {"outcome": "scored", "base_score": 10}}
    )
    score = record.model_dump(mode="json")["cvss"]["base_score"]
    assert isinstance(score, float)
    assert score == 10.0


@pytest.mark.asyncio
async def test_stage_models_project_to_record_without_losing_nested_narratives() -> (
    None
):
    """Keep validated narratives through projection and Temporal serialization."""
    analysis = analysis_fixture()
    mitigation = MitigationStageResult(
        overview="Removed entrypoint",
        file_changes=[{"path": "app.py", "status": "deleted"}],
        patch_diff="reference patch",
    )
    verification = skipped_verification_fixture(reason="Not requested")
    cvss = build_cvss_v4_stage_result(
        outcome="not-scored",
        overview="Needs impact evidence",
        not_scored_reason="Unknown impact",
    )
    record = build_review_record(
        analysis_result=analysis,
        mitigation_result=mitigation,
        verifier_result=verification,
        cvss_result=cvss,
    )
    assert record.analysis.narratives[0] is analysis.narratives[0]
    assert record.mitigation.file_changes == mitigation.file_changes
    assert record.verification.overview == verification.overview
    assert record.cvss is not None
    assert record.cvss.not_scored_reason == "Unknown impact"
    restored = await pydantic_data_converter.decode(
        await pydantic_data_converter.encode([record]), [ReviewRecord]
    )
    assert restored == [record]
    public = record.model_dump(mode="json", by_alias=True)
    assert public["analysis"]["narratives"] == [
        item.model_dump(mode="json", by_alias=True) for item in analysis.narratives
    ]
    contract_validator("review-record.schema.json").validate(public)


def test_review_record_rejects_incomplete_narrative() -> None:
    with pytest.raises(ValidationError):
        ReviewRecord.model_validate({"analysis": {"narratives": [{"priority": 1}]}})


def test_review_record_builder_does_not_hide_invalid_stage_result_as_not_run() -> None:
    """Only None means a stage did not run; broken internal values must fail."""
    with pytest.raises(ValidationError):
        build_review_record(
            analysis_result="broken",  # ty: ignore[invalid-argument-type]
            mitigation_result=None,
            verifier_result=None,
            cvss_result=None,
        )


@pytest.mark.parametrize(
    ("section", "field", "value"),
    [
        ("analysis", "overview", 42),
        ("mitigation", "overview", 42),
        ("mitigation", "patch_diff", 42),
        ("verification", "overview", 42),
        ("verification", "target_claim", 42),
        ("verification", "validation_level", "invalid"),
        ("verification", "coverage", "invalid"),
        ("verification", "regression", "invalid"),
        ("verification", "next_step", "invalid"),
        ("cvss", "outcome", "invalid"),
        ("cvss", "severity", 42),
        ("cvss", "vector", 42),
        ("cvss", "overview", 42),
        ("cvss", "not_scored_reason", 42),
        ("cvss", "base_score", True),
        ("cvss", "base_score", "8.1"),
    ],
)
def test_review_record_rejects_malformed_scalar_fields(section, field, value) -> None:
    with pytest.raises(ValidationError) as error:
        ReviewRecord.model_validate({section: {field: value}})
    assert error.value.errors()[0]["loc"] == (section, field)


@pytest.mark.parametrize(
    ("section", "field", "valid_item"),
    [
        ("mitigation", "file_changes", {"path": "app.py", "status": "deleted"}),
        ("verification", "findings", "Finding"),
        ("verification", "evidence", "Finding"),
        ("verification", "residual_risks", "Risk"),
    ],
)
@pytest.mark.parametrize("malformed_container", [True, False])
def test_review_record_rejects_malformed_lists(
    section, field, valid_item, malformed_container
) -> None:
    """A damaged result must not become an empty or partially retained list."""
    value = None if malformed_container else [valid_item, 42]
    with pytest.raises(ValidationError) as error:
        ReviewRecord.model_validate({section: {field: value}})
    location = error.value.errors()[0]["loc"]
    assert location[:2] == (section, field)
    if not malformed_container:
        assert location[2] == 1


def test_review_record_builder_rejects_damaged_stage_field() -> None:
    """Projection must surface invalid internal data even after model validation."""
    mitigation = MitigationStageResult.model_construct(file_changes=[42])
    with pytest.raises(ValidationError) as error:
        build_review_record(
            analysis_result=None,
            mitigation_result=mitigation,
            verifier_result=None,
            cvss_result=None,
        )
    assert error.value.errors()[0]["loc"][:2] == ("file_changes", 0)

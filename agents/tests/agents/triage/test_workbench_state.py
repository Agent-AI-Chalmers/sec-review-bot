from sec_review_agents.agents.discovery.model import (
    DiscoveryCandidate,
    DiscoveryLocation,
)
from sec_review_agents.agents.triage.workbench_state import build_case_from_candidates
from sec_review_agents.scan_stages.discovery.result import DiscoveryCandidateResult


def test_case_identity_includes_candidate_ids_and_ignores_member_order() -> None:
    signal = DiscoveryCandidate(
        category="xss",
        description="Same finding",
        locations=[DiscoveryLocation(file="app/views.py", line=10, label="sink")],
        evidence=["Observed input"],
    )
    first, second = [
        DiscoveryCandidateResult(
            candidate_id=key, candidate=signal, grounding_status="grounded"
        )
        for key in ("a", "b")
    ]

    def case_id(*members):
        return build_case_from_candidates(
            category="cross_site_scripting",
            impact=["integrity"],
            summary="Case",
            evidence=["Reviewed"],
            member_candidates=list(members),
        ).case_id

    assert case_id(first) != case_id(second)
    assert case_id(first, second) == case_id(second, first)


def test_case_exports_all_member_locations_without_promotion_metadata() -> None:
    candidates = [
        DiscoveryCandidateResult(
            candidate_id=f"cand-{index}",
            candidate=DiscoveryCandidate(
                category="xss",
                description="Candidate signal",
                locations=[
                    DiscoveryLocation(
                        file=f"app/file_{index}.py", line=index, label=f"sink {index}"
                    )
                ],
                evidence=[f"evidence {index}"],
            ),
            grounding_status="grounded",
        )
        for index in range(1, 6)
    ]

    case = build_case_from_candidates(
        category="cross_site_scripting",
        impact=["integrity"],
        summary="Merged case",
        evidence=["same root issue"],
        member_candidates=candidates,
    )

    assert {"vulnerability_type", "cwe_id", "cwe_name", "cwe_rationale"}.isdisjoint(
        case.model_dump()
    )
    assert [item.label for item in case.anchor_locations] == [
        "sink 1",
        "sink 2",
        "sink 3",
        "sink 4",
        "sink 5",
    ]

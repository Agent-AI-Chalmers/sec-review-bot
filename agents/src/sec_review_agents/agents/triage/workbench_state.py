import hashlib
import json
from copy import deepcopy
from dataclasses import dataclass, field
from typing import Any

from langchain_core.tools import ToolException
from pydantic import BaseModel, Field, model_validator

from sec_review_agents.agents.triage.vocabulary import (
    TRIAGE_CATEGORY_VALUES,
    TRIAGE_IMPACT_VALUES,
    TriageCategory,
    TriageImpact,
    validate_impact_selection,
)
from sec_review_agents.scan_stages.discovery.result import DiscoveryCandidateResult
from sec_review_agents.scan_stages.triage.result import (
    SuppressedCandidate,
    TriageCase,
)


class _CreateGroupInput(BaseModel):
    kind: str | None = None
    reason: str | None = None
    summary: str | None = None
    category: TriageCategory | None = None
    impact: list[TriageImpact] | None = None
    evidence: list[str] | None = None
    item_ids: list[str] | None = Field(default=None)

    model_config = {"extra": "forbid"}

    @model_validator(mode="after")
    def validate_create(self) -> _CreateGroupInput:
        if not _dedupe_ids(self.item_ids):
            raise ValueError("create_group requires non-empty item_ids.")
        validate_impact_selection(self.impact)
        kind = _normalized_group_kind(self.kind)
        if kind == "keep":
            if (
                not _normalized_text(self.summary)
                or not _normalized_text(self.category)
                or not _non_empty_strings(self.impact)
                or not _non_empty_strings(self.evidence)
            ):
                raise ValueError(
                    "create_group keep groups require summary, category, impact, "
                    "and non-empty evidence."
                )
        elif kind == "suppress" and not _normalized_text(self.reason):
            raise ValueError("create_group suppress groups require reason.")
        return self


class _UpdateGroupInput(BaseModel):
    group_id: str = Field()
    kind: str | None = None
    reason: str | None = None
    summary: str | None = None
    category: TriageCategory | None = None
    impact: list[TriageImpact] | None = None
    evidence: list[str] | None = None
    item_ids: list[str] | None = Field(default=None)

    @model_validator(mode="after")
    def validate_update(self) -> _UpdateGroupInput:
        if not _normalized_id(self.group_id):
            raise ValueError("update_group requires group_id.")
        validate_impact_selection(self.impact)
        if self.kind is not None:
            _normalized_group_kind(self.kind)
        if self.item_ids is not None and not _dedupe_ids(self.item_ids):
            raise ValueError("item_ids must contain at least one non-empty item id.")
        return self


class _DeleteGroupInput(BaseModel):
    group_id: str = Field()

    @model_validator(mode="after")
    def validate_delete(self) -> _DeleteGroupInput:
        if not _normalized_id(self.group_id):
            raise ValueError("delete_group requires group_id.")
        return self


class _CreateGroupsInput(BaseModel):
    groups: list[_CreateGroupInput] = Field(default_factory=list)

    model_config = {"extra": "forbid"}


class _UpdateGroupsInput(BaseModel):
    groups: list[_UpdateGroupInput] = Field(default_factory=list)


class _DeleteGroupsInput(BaseModel):
    group_ids: list[str] = Field()

    @model_validator(mode="after")
    def validate_delete_groups(self) -> _DeleteGroupsInput:
        if not _dedupe_ids(self.group_ids):
            raise ValueError("delete_groups requires at least one non-empty group id.")
        return self


@dataclass
class _TriageItem:
    item_id: str
    # Keep the original discovery candidate for system export; expose only payload
    # to the agent as the workbench item's evidence.
    candidate: DiscoveryCandidateResult


@dataclass
class _TriageGroup:
    group_id: str
    kind: str
    item_ids: list[str] = field(default_factory=list)
    reason: str | None = None
    summary: str | None = None
    category: TriageCategory | None = None
    impact: list[TriageImpact] | None = None
    evidence: list[str] | None = None


@dataclass
class TriageWorkbenchState:
    ordered_item_ids: list[str]
    items_by_id: dict[str, _TriageItem] = field(default_factory=dict)
    groups: dict[str, _TriageGroup] = field(default_factory=dict)
    _next_group_number: int = 1

    @classmethod
    def from_candidates(
        cls, candidates: list[DiscoveryCandidateResult]
    ) -> TriageWorkbenchState:
        ordered_item_ids: list[str] = []
        items_by_id: dict[str, _TriageItem] = {}
        for candidate in candidates:
            item_id = _normalized_id(candidate.candidate_id)
            if item_id is None or item_id in items_by_id:
                continue
            items_by_id[item_id] = _TriageItem(
                item_id=item_id,
                candidate=candidate,
            )
            ordered_item_ids.append(item_id)
        return cls(ordered_item_ids=ordered_item_ids, items_by_id=items_by_id)

    def check_constraints(self) -> dict[str, Any]:
        return self.constraints()

    def read_groups(self) -> dict[str, Any]:
        return {"groups": self._groups_view()}

    def create_group(
        self,
        *,
        kind: str | None = None,
        reason: str | None = None,
        summary: str | None = None,
        category: TriageCategory | None = None,
        impact: list[TriageImpact] | None = None,
        evidence: list[str] | None = None,
        item_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        payload = _CreateGroupInput(
            kind=kind,
            reason=reason,
            summary=summary,
            category=category,
            impact=impact,
            evidence=evidence,
            item_ids=item_ids,
        )
        created_group_id = self._create_group(payload)
        return self._mutation_result(
            operation="create_group",
            created_group_ids=[created_group_id],
            changed_group_ids=[created_group_id],
        )

    def create_groups(self, *, groups: list[dict[str, Any]]) -> dict[str, Any]:
        payload = _CreateGroupsInput(
            groups=[_CreateGroupInput.model_validate(group) for group in groups]
        )
        staged = deepcopy(self)
        preflight_group_ids = staged._next_create_group_ids(len(payload.groups))
        staged._validate_known_item_ids(
            [item_id for group in payload.groups for item_id in group.item_ids or []]
        )
        created_group_ids: list[str] = []
        for group, group_id in zip(payload.groups, preflight_group_ids, strict=True):
            created_group_ids.append(
                staged._create_group(
                    _CreateGroupInput(
                        kind=group.kind,
                        reason=group.reason,
                        summary=group.summary,
                        category=group.category,
                        impact=group.impact,
                        evidence=group.evidence,
                        item_ids=group.item_ids,
                    ),
                    group_id=group_id,
                )
            )
        self.groups = staged.groups
        self._next_group_number = staged._next_group_number
        return self._mutation_result(
            operation="create_groups",
            created_group_ids=created_group_ids,
            changed_group_ids=created_group_ids,
        )

    def update_group(
        self,
        *,
        group_id: str,
        kind: str | None = None,
        reason: str | None = None,
        summary: str | None = None,
        category: TriageCategory | None = None,
        impact: list[TriageImpact] | None = None,
        evidence: list[str] | None = None,
        item_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        payload = _UpdateGroupInput(
            group_id=group_id,
            kind=kind,
            reason=reason,
            summary=summary,
            category=category,
            impact=impact,
            evidence=evidence,
            item_ids=item_ids,
        )
        changed_group_id = self._update_group(payload)
        return self._mutation_result(
            operation="update_group",
            changed_group_ids=[changed_group_id],
        )

    def update_groups(self, *, groups: list[dict[str, Any]]) -> dict[str, Any]:
        payload = _UpdateGroupsInput(
            groups=[_UpdateGroupInput.model_validate(group) for group in groups]
        )
        staged = deepcopy(self)
        changed_group_ids: list[str] = []
        for group in payload.groups:
            changed_group_ids.append(staged._update_group(group))
        self.groups = staged.groups
        self._next_group_number = staged._next_group_number
        return self._mutation_result(
            operation="update_groups",
            changed_group_ids=changed_group_ids,
        )

    def delete_group(self, *, group_id: str) -> dict[str, Any]:
        payload = _DeleteGroupInput(group_id=group_id)
        deleted_group_id, unprocessed_item_ids = self._delete_group(payload)
        return self._mutation_result(
            operation="delete_group",
            deleted_group_ids=[deleted_group_id] if deleted_group_id else [],
            changed_item_ids=unprocessed_item_ids,
            unprocessed_item_ids=unprocessed_item_ids,
        )

    def delete_groups(self, *, group_ids: list[str]) -> dict[str, Any]:
        payload = _DeleteGroupsInput(group_ids=group_ids)
        staged = deepcopy(self)
        deleted_group_ids: list[str] = []
        unprocessed_item_ids: list[str] = []
        for group_id in _dedupe_ids(payload.group_ids):
            deleted_group_id, released_item_ids = staged._delete_group(
                _DeleteGroupInput(group_id=group_id)
            )
            if deleted_group_id:
                deleted_group_ids.append(deleted_group_id)
            unprocessed_item_ids.extend(released_item_ids)
        self.groups = staged.groups
        self._next_group_number = staged._next_group_number
        return self._mutation_result(
            operation="delete_groups",
            deleted_group_ids=deleted_group_ids,
            changed_item_ids=unprocessed_item_ids,
            unprocessed_item_ids=unprocessed_item_ids,
        )

    def finish(self) -> dict[str, Any]:
        constraints = self.constraints()
        if not constraints["ok"]:
            return {"ok": False, "constraints": constraints}
        cases, suppressed_candidates = self.export_cases_and_suppressions()
        return {
            "ok": True,
            "cases": [
                case.model_dump(mode="json", exclude_none=True) for case in cases
            ],
            "suppressed_candidates": [
                item.model_dump(mode="json") for item in suppressed_candidates
            ],
            "constraints": constraints,
        }

    def constraints(self) -> dict[str, Any]:
        errors: list[dict[str, Any]] = []
        unprocessed_item_ids = self._unprocessed_item_ids()
        if unprocessed_item_ids:
            errors.append(
                {"code": "incomplete_coverage", "item_ids": unprocessed_item_ids}
            )
        for group in self.groups.values():
            if not group.item_ids:
                errors.append({"code": "empty_group", "group_id": group.group_id})
                continue
            if group.kind == "keep":
                if not _normalized_text(group.summary):
                    errors.append(
                        {"code": "keep_missing_summary", "group_id": group.group_id}
                    )
                category = _normalized_text(group.category)
                if not category:
                    errors.append(
                        {"code": "keep_missing_category", "group_id": group.group_id}
                    )
                elif category not in TRIAGE_CATEGORY_VALUES:
                    errors.append(
                        {
                            "code": "keep_invalid_category",
                            "group_id": group.group_id,
                            "category": category,
                        }
                    )
                impact = _non_empty_strings(group.impact)
                if not impact:
                    errors.append(
                        {"code": "keep_missing_impact", "group_id": group.group_id}
                    )
                else:
                    invalid_impact = [
                        value for value in impact if value not in TRIAGE_IMPACT_VALUES
                    ]
                    if invalid_impact:
                        errors.append(
                            {
                                "code": "keep_invalid_impact",
                                "group_id": group.group_id,
                                "impact": invalid_impact,
                            }
                        )
                    if "unknown" in impact and len(impact) > 1:
                        errors.append(
                            {
                                "code": "keep_impact_unknown_with_other",
                                "group_id": group.group_id,
                                "impact": impact,
                            }
                        )
                if not _non_empty_strings(group.evidence):
                    errors.append(
                        {"code": "keep_missing_evidence", "group_id": group.group_id}
                    )
            elif group.kind == "suppress":
                if not _normalized_text(group.reason):
                    errors.append(
                        {"code": "suppress_missing_reason", "group_id": group.group_id}
                    )
            else:
                errors.append(
                    {
                        "code": "invalid_group_kind",
                        "group_id": group.group_id,
                        "kind": group.kind,
                    }
                )
        return {"ok": not errors, "errors": errors}

    def export_cases_and_suppressions(
        self,
    ) -> tuple[list[TriageCase], list[SuppressedCandidate]]:
        cases: list[TriageCase] = []
        suppressed_candidates: list[SuppressedCandidate] = []
        item_positions = {
            item_id: index for index, item_id in enumerate(self.ordered_item_ids)
        }
        ordered_groups = sorted(
            self.groups.values(),
            key=lambda group: (
                item_positions.get(group.item_ids[0], len(self.ordered_item_ids))
                if group.item_ids
                else len(self.ordered_item_ids)
            ),
        )
        for group in ordered_groups:
            member_candidates = [
                self.items_by_id[item_id].candidate
                for item_id in group.item_ids
                if item_id in self.items_by_id
            ]
            if not member_candidates:
                continue
            if group.kind == "keep":
                category = group.category
                impact = group.impact
                if category is None or not impact:
                    raise ValueError(
                        "keep group export requires a category and non-empty impact."
                    )
                cases.append(
                    build_case_from_candidates(
                        category=category,
                        summary=_normalized_text(group.summary)
                        or member_candidates[0].candidate.description.strip(),
                        impact=impact,
                        evidence=_non_empty_strings(group.evidence)
                        or _candidate_case_evidence(member_candidates[0]),
                        member_candidates=member_candidates,
                    )
                )
            elif group.kind == "suppress":
                reason = _normalized_text(group.reason) or "suppressed"
                for candidate in member_candidates:
                    suppressed_candidates.append(
                        SuppressedCandidate(
                            candidate_id=candidate.candidate_id,
                            reason=reason,
                            category=candidate.candidate.category,
                        )
                    )
        cases.sort(key=lambda item: item.case_id)
        return cases, suppressed_candidates

    def group_drafts(self) -> list[dict[str, Any]]:
        return [
            {
                "kind": group.kind,
                "reason": group.reason,
                "summary": group.summary,
                "category": group.category,
                "impact": list(group.impact or []),
                "evidence": group.evidence,
                "item_ids": list(group.item_ids),
            }
            for group in self.groups.values()
            if group.item_ids
        ]

    def prompt_items(self) -> list[dict[str, Any]]:
        return [
            {
                "item_id": item_id,
                "payload": _candidate_payload(self.items_by_id[item_id].candidate),
            }
            for item_id in self.ordered_item_ids
            if item_id in self.items_by_id
        ]

    def _create_group(
        self,
        payload: _CreateGroupInput,
        *,
        group_id: str | None = None,
    ) -> str:
        group_id = _normalized_id(group_id) or self._next_group_id()
        if group_id in self.groups:
            raise ValueError(f"group already exists: {group_id}")
        self._validate_known_item_ids(payload.item_ids)
        group = _TriageGroup(
            group_id=group_id,
            kind=_normalized_group_kind(payload.kind),
            reason=_normalized_text(payload.reason),
            summary=_normalized_text(payload.summary),
            category=payload.category,
            impact=(list(payload.impact) if payload.impact is not None else None),
            evidence=_non_empty_strings(payload.evidence),
        )
        self.groups[group_id] = group
        if payload.item_ids is not None:
            self._replace_group_items(group_id, payload.item_ids)
        return group_id

    def _next_create_group_ids(self, count: int) -> list[str]:
        existing_group_ids = set(self.groups)
        preflight_group_ids: list[str] = []
        next_group_number = self._next_group_number
        for _ in range(count):
            while True:
                group_id = f"group-{next_group_number}"
                next_group_number += 1
                if (
                    group_id not in existing_group_ids
                    and group_id not in preflight_group_ids
                ):
                    break
            preflight_group_ids.append(group_id)
        return preflight_group_ids

    def _update_group(self, payload: _UpdateGroupInput) -> str:
        group_id = _normalized_id(payload.group_id)
        if group_id is None or group_id not in self.groups:
            raise ToolException(f"unknown group_id: {payload.group_id}")
        self._validate_known_item_ids(payload.item_ids)
        group = self.groups[group_id]
        if payload.kind is not None:
            group.kind = _normalized_group_kind(payload.kind)
        if payload.reason is not None:
            group.reason = _normalized_text(payload.reason)
        if payload.summary is not None:
            group.summary = _normalized_text(payload.summary)
        if payload.category is not None:
            group.category = payload.category
        if payload.impact is not None:
            group.impact = list(payload.impact)
        if payload.evidence is not None:
            group.evidence = _non_empty_strings(payload.evidence)
        if payload.item_ids is not None:
            self._replace_group_items(group_id, payload.item_ids)
        return group_id

    def _delete_group(self, payload: _DeleteGroupInput) -> tuple[str | None, list[str]]:
        group_id = _normalized_id(payload.group_id)
        if group_id is None:
            return None, []
        group = self.groups.pop(group_id, None)
        if group is None:
            return None, []
        return group_id, list(group.item_ids)

    def _replace_group_items(self, group_id: str, item_ids: list[str]) -> None:
        group = self.groups[group_id]
        normalized_item_ids = _dedupe_ids(item_ids)
        self._validate_known_item_ids(normalized_item_ids)
        moved = set(normalized_item_ids)
        for other_group in self.groups.values():
            if other_group.group_id == group_id:
                continue
            other_group.item_ids = [
                item_id for item_id in other_group.item_ids if item_id not in moved
            ]
        group.item_ids = normalized_item_ids

    def _validate_known_item_ids(self, item_ids: list[str] | None) -> None:
        unknown_item_ids = [
            item_id
            for item_id in _dedupe_ids(item_ids)
            if item_id not in self.items_by_id
        ]
        if unknown_item_ids:
            raise ToolException(f"unknown item_id(s): {', '.join(unknown_item_ids)}")

    def _groups_view(self) -> list[dict[str, Any]]:
        item_positions = {
            item_id: index for index, item_id in enumerate(self.ordered_item_ids)
        }
        return [
            {
                "group_id": group.group_id,
                "kind": group.kind,
                "reason": group.reason,
                "summary": group.summary,
                "category": group.category,
                "impact": list(group.impact or []),
                "evidence": list(group.evidence or []),
                "item_ids": list(group.item_ids),
            }
            for group in sorted(
                self.groups.values(),
                key=lambda group: _group_sort_key(group, item_positions),
            )
        ]

    def _mutation_result(
        self,
        *,
        operation: str,
        created_group_ids: list[str] | None = None,
        changed_group_ids: list[str] | None = None,
        deleted_group_ids: list[str] | None = None,
        changed_item_ids: list[str] | None = None,
        unprocessed_item_ids: list[str] | None = None,
    ) -> dict[str, Any]:
        changed_group_ids = _dedupe_ids(changed_group_ids or [])
        changed_groups = [
            self._compact_group_view(self.groups[group_id])
            for group_id in changed_group_ids
            if group_id in self.groups
        ]
        derived_changed_item_ids = [
            item_id for group in changed_groups for item_id in group["item_ids"]
        ]
        constraints = self.constraints()
        result: dict[str, Any] = {
            "ok": True,
            "operation": operation,
            "created_group_ids": _dedupe_ids(created_group_ids or []),
            "changed_group_ids": changed_group_ids,
            "deleted_group_ids": _dedupe_ids(deleted_group_ids or []),
            "changed_item_ids": _dedupe_ids(
                (changed_item_ids or []) + derived_changed_item_ids
            ),
            "changed_groups": changed_groups,
            "constraints": {
                "ok": constraints["ok"],
                "error_count": len(constraints["errors"]),
            },
        }
        if unprocessed_item_ids is not None:
            result["unprocessed_item_ids"] = _dedupe_ids(unprocessed_item_ids)
        return result

    def _compact_group_view(self, group: _TriageGroup) -> dict[str, Any]:
        return {
            "group_id": group.group_id,
            "kind": group.kind,
            "item_ids": list(group.item_ids),
        }

    def _unprocessed_item_ids(self) -> list[str]:
        processed = {*group.item_ids for group in self.groups.values()}
        return [
            item_id for item_id in self.ordered_item_ids if item_id not in processed
        ]

    def _next_group_id(self) -> str:
        while True:
            group_id = f"group-{self._next_group_number}"
            self._next_group_number += 1
            if group_id not in self.groups:
                return group_id


def _candidate_payload(candidate: DiscoveryCandidateResult) -> dict[str, Any]:
    return {
        **candidate.candidate.model_dump(mode="json", exclude_none=True),
        "grounding_status": candidate.grounding_status,
    }


def build_case_from_candidates(
    *,
    category: TriageCategory,
    summary: str,
    evidence: list[str],
    member_candidates: list[DiscoveryCandidateResult],
    impact: list[TriageImpact],
) -> TriageCase:
    case_id = _stable_case_id(member_candidates)
    locations = [
        location
        for candidate in member_candidates
        for location in candidate.candidate.locations
    ]
    return TriageCase(
        case_id=case_id,
        category=category,
        summary=summary,
        impact=impact,
        evidence=_non_empty_strings(evidence),
        member_candidate_ids=[
            candidate.candidate_id for candidate in member_candidates
        ],
        anchor_locations=locations,
    )


def _stable_case_id(member_candidates: list[DiscoveryCandidateResult]) -> str:
    candidate_components = sorted(
        _candidate_case_component(candidate) for candidate in member_candidates
    )
    payload = "||".join(candidate_components)
    return hashlib.sha1(payload.encode("utf-8")).hexdigest()[:14]


def _candidate_case_component(candidate: DiscoveryCandidateResult) -> str:
    payload = {
        "candidate_id": candidate.candidate_id,
        "category": candidate.candidate.category,
        "locations": sorted(
            f"{item.file}:{item.line}"
            for item in candidate.candidate.locations
            if item.line is not None and item.line > 0
        ),
        "evidence": [
            _normalized_key_fragment(item)[:120]
            for item in candidate.candidate.evidence
            if _normalized_key_fragment(item)
        ],
    }
    return hashlib.sha1(
        json.dumps(payload, sort_keys=True).encode("utf-8")
    ).hexdigest()[:24]


def _candidate_case_evidence(candidate: DiscoveryCandidateResult) -> list[str]:
    evidence = _non_empty_strings(candidate.candidate.evidence)
    if evidence:
        return evidence
    labels = _non_empty_strings([item.label for item in candidate.candidate.locations])
    summary = candidate.candidate.description.strip()
    return labels or ([summary] if summary else [])


def _normalized_key_fragment(value: Any) -> str:
    import re

    return re.sub(r"[^a-z0-9]+", "-", str(value).lower()).strip("-")


def _group_sort_key(
    group: _TriageGroup, item_positions: dict[str, int]
) -> tuple[int, str]:
    if not group.item_ids:
        return (len(item_positions), group.group_id)
    return (
        item_positions.get(group.item_ids[0], len(item_positions)),
        group.group_id,
    )


def _normalized_id(value: Any) -> str | None:
    if value is None:
        return None
    normalized = str(value).strip()
    return normalized or None


def _normalized_group_kind(value: Any) -> str:
    kind = str(value or "keep").strip().lower()
    if kind in {"keep", "suppress"}:
        return kind
    raise ValueError(f"invalid triage group kind: {kind or value}")


def _normalized_text(value: Any) -> str | None:
    if value is None:
        return None
    normalized = str(value).strip()
    return normalized or None


def _dedupe_ids(values: list[str] | None) -> list[str]:
    deduped: list[str] = []
    seen: set[str] = set()
    for value in values or []:
        normalized = _normalized_id(value)
        if normalized is None or normalized in seen:
            continue
        seen.add(normalized)
        deduped.append(normalized)
    return deduped


def _non_empty_strings(values: Any) -> list[str]:
    if values is None:
        return []
    if not isinstance(values, list):
        values = [values]
    return [str(value or "").strip() for value in values if str(value or "").strip()]


__all__ = ["TriageWorkbenchState", "build_case_from_candidates"]

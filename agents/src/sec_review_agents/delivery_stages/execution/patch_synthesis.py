"""Synthesize patches for combined deliveries."""

from collections.abc import Sequence
from pathlib import Path
from typing import Any

from sec_review_agents.agents.patch_synthesis.agent import (
    run_patch_synthesis_agent,
)
from sec_review_agents.agents.patch_synthesis.backend import (
    create_patch_synthesis_backend,
)
from sec_review_agents.agents.patch_synthesis.prompts import (
    build_patch_synthesis_system_prompt,
    build_patch_synthesis_user_prompt,
)
from sec_review_agents.delivery_stages.execution.input import DeliveryPatchCase
from sec_review_agents.delivery_stages.model import (
    DeliveryEntry,
)
from sec_review_agents.runtime.backend_cleanup import amanaged_backend
from sec_review_agents.runtime.blocking_io import run_blocking_io, temporary_directory
from sec_review_agents.runtime.trajectories import remove_trajectories, trajectory_path
from sec_review_agents.utils.files import (
    persist_text_artifact,
    reset_stage_attempt_artifacts,
)
from sec_review_agents.utils.markdown import inline_code, md
from sec_review_agents.workspace.commits import (
    build_committed_patch,
    resolve_workspace_commit,
)
from sec_review_agents.workspace.file_changes import file_change_paths
from sec_review_agents.workspace.patches import PatchArtifact
from sec_review_agents.workspace.snapshots import restore_workspace_from_snapshot_tar


def _file_overlap_summary(
    case_payloads: Sequence[DeliveryPatchCase],
) -> dict[str, Any]:
    cases_by_file: dict[str, list[str]] = {}
    files_by_case: dict[str, list[str]] = {}
    for case_payload in case_payloads:
        case_id = case_payload.case_id
        if not case_id:
            continue
        changed_files: list[str] = []
        seen_paths: set[str] = set()
        for path in file_change_paths(case_payload.mitigator_file_changes):
            if path in seen_paths:
                continue
            seen_paths.add(path)
            changed_files.append(path)
        files_by_case[case_id] = changed_files
        for path in changed_files:
            cases_by_file.setdefault(path, []).append(case_id)

    overlapping_files = [
        {
            "path": path,
            "case_ids": case_ids,
            "case_count": len(case_ids),
        }
        for path, case_ids in sorted(cases_by_file.items())
        if len(case_ids) > 1
    ]
    return {
        "files_by_case": files_by_case,
        "overlapping_files": overlapping_files,
        "has_overlaps": bool(overlapping_files),
    }


def render_delivery_patch_synthesis_brief(
    *,
    delivery_entry: DeliveryEntry,
    case_items: Sequence[DeliveryPatchCase],
    case_ids: list[str] | None = None,
) -> str:
    resolved_case_ids = case_ids or [item.case_id for item in case_items]
    case_payloads = list(case_items)
    overlap = _file_overlap_summary(case_payloads)
    lines = [
        "# Patch Synthesis Brief",
        "",
        md(t"- Reason: {delivery_entry.reason or 'unspecified'}"),
        "- Case IDs: "
        + ", ".join(inline_code(case_id) for case_id in resolved_case_ids),
    ]

    lines.extend(["", "## Overlapping Case Files"])
    overlapping_files = overlap.get("overlapping_files") or []
    if overlapping_files:
        for item in overlapping_files:
            overlap_case_ids = ", ".join(
                inline_code(case_id) for case_id in item.get("case_ids") or []
            )
            path = inline_code(item.get("path"))
            lines.append(f"- {path}: {overlap_case_ids}")
    else:
        lines.append("- No case changed-file overlaps were reported.")

    lines.extend(["", "## Cases"])
    for case in case_payloads:
        case_id = case.case_id
        changed_files = (
            ", ".join(
                inline_code(path)
                for path in file_change_paths(case.mitigator_file_changes)
            )
            or "none"
        )
        lines.extend(
            [
                f"### {inline_code(case_id)}",
                "",
                f"- Changed files: {changed_files}",
                "",
                "#### Reference Patch",
            ]
        )
        patch_text = case.mitigator_patch_diff or ""
        if patch_text:
            lines.extend(["", "```diff", patch_text.rstrip("\n"), "```", ""])
        else:
            lines.extend(["- Patch unavailable.", ""])

    return "\n".join(lines).rstrip() + "\n"


def build_delivery_patch_synthesis_user_prompt(
    *,
    delivery_entry: DeliveryEntry,
    case_items: Sequence[DeliveryPatchCase],
    case_ids: list[str],
) -> str:
    return build_patch_synthesis_user_prompt(
        render_delivery_patch_synthesis_brief(
            delivery_entry=delivery_entry,
            case_items=case_items,
            case_ids=case_ids,
        )
    )


async def synthesize_combined_delivery_patch(
    *,
    workspace_snapshot_tar_path: Path,
    patch_synthesis_root: Path,
    delivery_entry: DeliveryEntry,
    case_items: Sequence[DeliveryPatchCase],
) -> PatchArtifact:
    """Build and persist the patch artifact for one combined delivery.

    Delivery execution owns status and error reporting. This function returns only
    patch data from the committed combined repair.
    """
    delivery_id = delivery_entry.delivery_id
    if not delivery_id:
        raise ValueError("Missing delivery_id for combined patch synthesis.")

    if not workspace_snapshot_tar_path.exists():
        raise FileNotFoundError(
            "Missing patch-synthesis baseline snapshot at "
            f"{workspace_snapshot_tar_path}."
        )

    case_ids = [item.case_id for item in case_items]
    user_prompt = build_delivery_patch_synthesis_user_prompt(
        delivery_entry=delivery_entry,
        case_items=case_items,
        case_ids=case_ids,
    )
    system_prompt = build_patch_synthesis_system_prompt()
    delivery_artifacts_root = patch_synthesis_root / delivery_id

    async with temporary_directory(
        prefix=f"sec-review-patch-synthesis-{delivery_id}-"
    ) as workspace_path:
        reset_stage_attempt_artifacts(
            delivery_artifacts_root,
            filenames=("workspace.patch",),
        )
        remove_trajectories((trajectory_path(delivery_artifacts_root),))
        await run_blocking_io(
            restore_workspace_from_snapshot_tar,
            tar_path=workspace_snapshot_tar_path,
            destination_path=workspace_path,
        )
        baseline_commit = await run_blocking_io(
            resolve_workspace_commit, workspace_path
        )
        backend = create_patch_synthesis_backend(
            workspace_root_path=workspace_path,
            workspace_writable=True,
        )
        async with amanaged_backend(backend):
            output = await run_patch_synthesis_agent(
                backend=backend,
                workspace_root_path=workspace_path,
                baseline_commit=baseline_commit,
                workspace_snapshot_tar_path=workspace_snapshot_tar_path,
                system_prompt=system_prompt,
                user_prompt=user_prompt,
                trajectory_paths=(trajectory_path(delivery_artifacts_root),),
            )

        patch_artifact = await run_blocking_io(
            build_committed_patch, workspace_path, baseline_commit=baseline_commit
        )
        if not patch_artifact.file_changes:
            # The agent commits nothing when the cases' intents contradict; its
            # overview is the only record of which cases conflict and why.
            raise ValueError(f"No committed repair. Agent overview: {output.overview}")
        persist_text_artifact(
            delivery_artifacts_root,
            "workspace.patch",
            patch_artifact.patch_diff,
        )
        return patch_artifact

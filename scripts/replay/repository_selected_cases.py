#!/usr/bin/env python3
# Experimental replay script. It may be destructive, may not track the latest
# package contracts, and may not fit current run artifacts. Results are not
# guaranteed; inspect the target artifacts and adjust this script before use.

import argparse
import asyncio
import json
import shutil
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from sec_review_agents.contract_versions import EXECUTION_API_VERSION
from sec_review_agents.review_stages.analysis.result import AnalysisStageResult
from sec_review_agents.review_stages.trajectories import (
    review_trajectories_root,
)
from sec_review_agents.scan_stages.triage.result import TriageCase, TriageResult
from sec_review_agents.temporal.config import DEFAULT_WORKFLOW_TIMEOUT_SECONDS
from sec_review_agents.utils.env import bootstrap_agents_env
from sec_review_agents.workflows.repository.case_execution_input import (
    prepare_case_execution_input,
)
from sec_review_agents.workflows.repository.result import (
    build_scan_summary,
)
from sec_review_agents.workflows.repository_case.direct import (
    run_repository_case_review_direct,
)
from sec_review_agents.workflows.repository_case.workflow import (
    RepositoryCaseReviewRequest,
)
from sec_review_agents.workflows.review_intent import require_review_intent
from sec_review_agents.workspace.file_changes import file_change_paths

from scripts.replay.input_bundle import (
    read_json,
    read_replay_workspace_snapshot_path,
)


def _resolve_run_artifacts(run_root: Path, run_artifacts_path: str | None) -> Path:
    if run_artifacts_path:
        return Path(run_artifacts_path).resolve()

    candidate = run_root / "artifacts" / run_root.name
    if candidate.is_dir():
        return candidate.resolve()

    artifacts_root = run_root / "artifacts"
    matches = (
        sorted(artifacts_root.glob("local-run-*")) if artifacts_root.is_dir() else []
    )
    if len(matches) == 1 and matches[0].is_dir():
        return matches[0].resolve()

    raise FileNotFoundError(
        "Could not resolve run artifacts path. Pass --run-artifacts-path explicitly."
    )


def _result_paths(run_root: Path, run_artifacts: Path) -> list[Path]:
    paths = [
        run_root / "repository-review-result.json",
        run_artifacts / "repository-review-result.json",
    ]
    return [path for i, path in enumerate(paths) if path not in paths[:i]]


def _case_id(item: dict[str, Any]) -> str | None:
    value = item.get("case_id")
    return value if isinstance(value, str) and value else None


def _case_index(case_results: list[dict[str, Any]], case_id: str) -> int:
    for index, item in enumerate(case_results):
        if _case_id(item) == case_id:
            return index
    raise KeyError(f"Case not found in repository result: {case_id}")


def _max_tokens_failure(run_artifacts: Path, case_id: str) -> bool:
    messages_path = run_artifacts / "cases" / case_id / "analyzer" / "trajectory.jsonl"
    if not messages_path.is_file():
        return False
    for line in messages_path.read_text(encoding="utf-8").split("\n"):
        if not line.strip():
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        message = event.get("message") if isinstance(event, dict) else None
        if not isinstance(message, dict):
            continue
        metadata = message.get("response_metadata") or {}
        if metadata.get("stop_reason") == "max_tokens":
            return True
    return False


def _analysis_diagnostics(run_artifacts: Path, case_id: str) -> dict[str, Any]:
    path = run_artifacts / "cases" / case_id / "analyzer" / "analysis-result.json"
    try:
        analysis = AnalysisStageResult.model_validate_json(
            path.read_text(encoding="utf-8")
        )
    except FileNotFoundError:
        return {
            "analysis_artifact_state": "missing",
            "analysis_verdict": None,
            "analysis_error": None,
        }
    except (ValueError, OSError) as error:
        return {
            "analysis_artifact_state": "invalid",
            "analysis_verdict": None,
            "analysis_error": str(error),
        }
    return {
        "analysis_artifact_state": "valid",
        "analysis_verdict": analysis.verdict,
        "analysis_error": None,
    }


def _prepare_replay_input(
    caller_input: dict[str, Any], run_root: Path, run_artifacts: Path
) -> dict[str, Any]:
    prepared = dict(caller_input)
    # Manual case replay resumes inside the repository workflow. These artifact
    # roots are internal runtime context, not public runner input fields.
    prepared["input_bundle_root_path"] = str(run_root / "input")
    prepared["artifact_paths"] = {
        "discovery": str(run_artifacts / "discovery"),
        "triage": str(run_artifacts / "triage"),
        "cases": str(run_artifacts / "cases"),
    }
    return prepared


def _copy_if_exists(source: Path, target: Path) -> None:
    if source.is_dir():
        shutil.copytree(source, target)
    elif source.is_file():
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)


def _backup(
    *,
    run_root: Path,
    run_artifacts: Path,
    case_ids: list[str],
) -> Path:
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    backup_root = run_artifacts / "manual-rerun-backups" / f"manual-case-replay-{stamp}"
    backup_root.mkdir(parents=True, exist_ok=False)

    _copy_if_exists(
        run_root / "repository-review-result.json",
        backup_root / "run" / "repository-review-result.json",
    )
    _copy_if_exists(
        run_artifacts / "repository-review-result.json",
        backup_root / "artifacts" / "repository-review-result.json",
    )
    for case_id in case_ids:
        _copy_if_exists(
            run_artifacts / "cases" / case_id,
            backup_root / "artifacts" / "cases" / case_id,
        )
    return backup_root


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Replay selected repository-scan cases in an existing materialized run."
    )
    parser.add_argument(
        "--run-root", required=True, help="Path to the local-run-* directory."
    )
    parser.add_argument(
        "--run-artifacts-path",
        default=None,
        help="Optional path to artifacts/local-run-*; defaults to <run-root>/artifacts/<run-id>.",
    )
    parser.add_argument(
        "--case-id",
        action="append",
        required=True,
        help="Case ID to replay. May be provided multiple times.",
    )
    parser.add_argument(
        "--jobs",
        type=int,
        default=1,
        help="Maximum replayed cases to run in parallel. Defaults to 1.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Inspect selected cases without writing or invoking LLMs.",
    )
    parser.add_argument(
        "--no-backup",
        action="store_true",
        help="Do not create a backup before overwriting artifacts.",
    )
    return parser.parse_args()


async def _replay_one_case(
    *,
    semaphore: asyncio.Semaphore,
    replay_input: dict[str, Any],
    run_id: str,
    workspace_snapshot_tar_path: Path,
    case_index: int,
    case: TriageCase,
    test_changes: Any,
) -> dict[str, Any]:
    async with semaphore:
        cases_artifacts_path = replay_input["artifact_paths"]["cases"]
        case_execution_input = prepare_case_execution_input(
            workspace_snapshot_tar_path=workspace_snapshot_tar_path,
            scan_mode=replay_input["scan_target"]["scan_mode"],
            case=case,
            test_changes=test_changes,
            base_sha=replay_input["scan_target"].get("base_sha"),
            head_sha=replay_input["scan_target"].get("head_sha"),
        )
        request: RepositoryCaseReviewRequest = RepositoryCaseReviewRequest(
            run_id=run_id,
            case_execution_input=case_execution_input,
            cases_artifacts_path=cases_artifacts_path,
            published_trajectories_path=str(
                review_trajectories_root(
                    Path(cases_artifacts_path) / case_execution_input.case_id
                )
            ),
            timeout_seconds=DEFAULT_WORKFLOW_TIMEOUT_SECONDS,
            runtime_context={},
        )
        result = await run_repository_case_review_direct(request)
        return result.model_dump(mode="json", by_alias=True)


async def _replay_case_outcome(
    *,
    case_id: str,
    semaphore: asyncio.Semaphore,
    replay_input: dict[str, Any],
    run_id: str,
    workspace_snapshot_tar_path: Path,
    case_index: int,
    case: TriageCase,
    test_changes: Any,
) -> tuple[str, dict[str, Any] | None, str | None]:
    try:
        result = await _replay_one_case(
            semaphore=semaphore,
            replay_input=replay_input,
            run_id=run_id,
            workspace_snapshot_tar_path=workspace_snapshot_tar_path,
            case_index=case_index,
            case=case,
            test_changes=test_changes,
        )
    # One failed replay must not cancel the other selected cases.
    except Exception as exc:  # noqa: BLE001
        return case_id, None, f"{type(exc).__name__}: {exc}"
    return case_id, result, None


def _summary_from_replayed(case_id: str, replayed: dict[str, Any]) -> dict[str, Any]:
    review_record = replayed.get("review_record") or {}
    analysis = review_record.get("analysis") or {}
    mitigation = review_record.get("mitigation") or {}
    verification = review_record.get("verification") or {}
    return {
        "case_id": case_id,
        "title": analysis.get("overview"),
        "deliverable": replayed.get("deliverable"),
        "reason": replayed.get("reason"),
        "analysis_status": analysis.get("status"),
        "analysis_verdict": analysis.get("verdict"),
        "mitigation_status": mitigation.get("status"),
        "verification_coverage": verification.get("coverage"),
        "changed_files": file_change_paths(mitigation.get("file_changes")),
    }


def _deletion_review_skipped(result: dict[str, Any]) -> bool:
    value = result.get("deletion_review_skipped")
    if isinstance(value, bool):
        return value
    raise ValueError(
        "Repository result is missing deletion_review_skipped; "
        "replay cannot tell whether deletion review ran"
    )


def _repository_result_from_replay(
    *,
    result: dict[str, Any],
    case_results: list[dict[str, Any]],
    replayed_case_ids: set[str],
) -> dict[str, Any]:
    scan_summary = result.get("scan_summary")
    return {
        "api_version": EXECUTION_API_VERSION,
        "scan_summary": (
            scan_summary
            if isinstance(scan_summary, dict)
            else build_scan_summary(scan_result=None).model_dump(mode="json")
        ),
        "deliveries": [
            item
            for item in (result.get("deliveries") or [])
            if isinstance(item, dict)
            # A combined patch cannot be split safely after one member changes.
            and not replayed_case_ids.intersection(item["case_ids"])
        ],
        "case_results": case_results,
        "case_count": len(case_results),
        # Rebuilt results satisfy the same contract as a live run, including this field. A missing
        # value is not "review ran": it means the source result predates the field, and guessing
        # false would turn an unreviewed window into a reviewed one.
        "deletion_review_skipped": _deletion_review_skipped(result),
    }


async def main() -> int:
    bootstrap_agents_env()
    args = _parse_args()
    run_root = Path(args.run_root).resolve()
    if not run_root.is_dir():
        raise FileNotFoundError(
            f"--run-root does not exist or is not a directory: {run_root}"
        )

    run_artifacts = _resolve_run_artifacts(run_root, args.run_artifacts_path)
    input_path = run_root / "repository-review-input.json"
    triage_path = run_artifacts / "triage" / "triage-result.json"
    result_paths = _result_paths(run_root, run_artifacts)

    if not input_path.is_file():
        raise FileNotFoundError(f"Missing repository input: {input_path}")
    if not result_paths or not result_paths[0].is_file():
        raise FileNotFoundError("Missing repository-review-result.json.")
    if not triage_path.is_file():
        raise FileNotFoundError(f"Missing triage result: {triage_path}")

    replay_input = _prepare_replay_input(read_json(input_path), run_root, run_artifacts)
    test_changes = require_review_intent(replay_input.get("review_intent")).test_changes
    workspace_snapshot_tar_path = read_replay_workspace_snapshot_path(
        run_root / "input"
    )
    result = read_json(result_paths[0])
    triage_result = TriageResult.model_validate(read_json(triage_path))
    case_results = result.get("case_results") or []
    if not isinstance(case_results, list) or not case_results:
        raise RuntimeError("Repository result does not contain case_results.")
    triage_cases = triage_result.cases

    def find_case_source(case_id: str) -> tuple[int, TriageCase] | None:
        for index, case in enumerate(triage_cases, start=1):
            if case.case_id.strip() == case_id:
                return index, case
        return None

    case_ids = list(dict.fromkeys(args.case_id))
    dry_run_rows: list[dict[str, Any]] = []
    for case_id in case_ids:
        item = case_results[_case_index(case_results, case_id)]
        case_source = find_case_source(case_id)
        case = case_source[1] if case_source else None
        dry_run_rows.append(
            {
                "case_id": case_id,
                "title": case.summary if case is not None else None,
                "current_deliverable": item.get("deliverable"),
                **_analysis_diagnostics(run_artifacts, case_id),
                "has_max_tokens_stop": _max_tokens_failure(run_artifacts, case_id),
                "case_artifacts_path": str(run_artifacts / "cases" / case_id),
            }
        )

    if args.dry_run:
        print(
            json.dumps(
                {
                    "ok": True,
                    "dry_run": True,
                    "run_root": str(run_root),
                    "artifact_root": str(run_artifacts),
                    "cases": dry_run_rows,
                    "would_write": [
                        *(str(path) for path in result_paths),
                    ],
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0

    backup_path = (
        None
        if args.no_backup
        else _backup(run_root=run_root, run_artifacts=run_artifacts, case_ids=case_ids)
    )
    max_workers = max(1, min(args.jobs, len(case_ids)))

    replay_summary: list[dict[str, Any]] = []
    replayed_by_case_id: dict[str, dict[str, Any]] = {}
    failed_cases: list[dict[str, str]] = []
    semaphore = asyncio.Semaphore(max_workers)
    tasks: list[asyncio.Task[tuple[str, dict[str, Any] | None, str | None]]] = []
    for case_id in case_ids:
        _case_index(case_results, case_id)
        case_source = find_case_source(case_id)
        if not case_source:
            raise KeyError(
                f"Raw case source not found for {case_id}; triage result must contain cases."
            )
        case_index, case = case_source
        print(f":: replay {case_id}: {case.summary}", flush=True)
        task = asyncio.create_task(
            _replay_case_outcome(
                case_id=case_id,
                semaphore=semaphore,
                replay_input=replay_input,
                run_id=run_artifacts.name,
                workspace_snapshot_tar_path=workspace_snapshot_tar_path,
                case_index=case_index,
                case=case,
                test_changes=test_changes,
            )
        )
        tasks.append(task)

    for task in asyncio.as_completed(tasks):
        case_id, replayed, error = await task
        if error is None and replayed is not None:
            replayed_by_case_id[case_id] = replayed
            continue
        failed_cases.append({"case_id": case_id, "error": error or "unknown error"})
        print(f":: replay failed {case_id}: {error}", flush=True)

    for case_id in case_ids:
        replayed = replayed_by_case_id.get(case_id)
        if replayed is None:
            continue
        case_results[_case_index(case_results, case_id)] = replayed

        replay_summary.append(_summary_from_replayed(case_id, replayed))

    if replayed_by_case_id:
        replayed_result = _repository_result_from_replay(
            result=result,
            case_results=case_results,
            replayed_case_ids=set(replayed_by_case_id),
        )
        content = json.dumps(replayed_result, ensure_ascii=False, indent=2) + "\n"
        for path in result_paths:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content, encoding="utf-8")

    print(
        json.dumps(
            {
                "ok": not failed_cases,
                "dry_run": False,
                "jobs": max_workers,
                "backup_path": str(backup_path) if backup_path else None,
                "summary": replay_summary,
                "failed_cases": failed_cases,
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 1 if failed_cases else 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))

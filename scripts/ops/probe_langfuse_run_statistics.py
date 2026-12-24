import argparse
import json
import os
from datetime import datetime
from urllib.parse import quote

import httpx2

from scripts.execution_statistics.langfuse_run import (
    OBSERVATIONS_PAGE_SIZE,
    aggregate_run,
    read_run_observations,
)


def _required_env(name: str) -> str:
    value = os.environ.get(name, "").strip()
    if not value:
        raise SystemExit(f"Missing required environment variable: {name}")
    return value


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Read one review run from Langfuse and print observed model-call "
            "statistics as JSON. This probe is read-only and does not persist data."
        )
    )
    parser.add_argument("run_id", help="Review execution run_id / Langfuse session ID.")
    parser.add_argument(
        "--page-size",
        type=int,
        default=OBSERVATIONS_PAGE_SIZE,
        help="Langfuse observations page size (default: %(default)s).",
    )
    parser.add_argument(
        "--started-at", help="Execution start in ISO 8601 with UTC offset."
    )
    parser.add_argument(
        "--finished-at", help="Execution finish in ISO 8601 with UTC offset."
    )
    args = parser.parse_args()
    if (args.started_at is None) != (args.finished_at is None):
        parser.error("Provide --started-at and --finished-at together.")
    return args


def execution_window(args: argparse.Namespace) -> tuple[datetime, datetime]:
    start, finish = args.started_at, args.finished_at
    if start is None:
        with httpx2.Client(
            base_url=_required_env("REVIEW_RUNS_URL"),
            headers={
                "Authorization": "Bearer " + _required_env("REVIEW_RUNS_READ_TOKEN")
            },
            timeout=30,
        ) as client:
            response = client.get(f"v1/runs/{quote(args.run_id, safe='')}")
            response.raise_for_status()
            execution = response.json()["run"]["execution"]
            start, finish = execution["started_at"], execution["finished_at"]
    if not start or not finish:
        raise SystemExit("The run has no complete execution window.")
    try:
        started_at, finished_at = (
            datetime.fromisoformat(start),
            datetime.fromisoformat(finish),
        )
    except ValueError as error:
        raise SystemExit("Expected ISO 8601 execution timestamps.") from error
    if (
        started_at.tzinfo is None
        or finished_at.tzinfo is None
        or finished_at < started_at
    ):
        raise SystemExit("Expected ordered execution timestamps with time zones.")
    return started_at, finished_at


def main() -> None:
    args = parse_args()
    if args.page_size < 1 or args.page_size > 1000:
        raise SystemExit("--page-size must be between 1 and 1000")

    started_at, finished_at = execution_window(args)
    with httpx2.Client(
        base_url=_required_env("LANGFUSE_BASE_URL"),
        auth=(
            _required_env("LANGFUSE_PUBLIC_KEY"),
            _required_env("LANGFUSE_SECRET_KEY"),
        ),
        timeout=30,
    ) as client:
        read_result = read_run_observations(
            client,
            run_id=args.run_id,
            started_at=started_at,
            finished_at=finished_at,
            page_size=args.page_size,
        )
    snapshot = aggregate_run(
        run_id=args.run_id,
        generations=read_result.generations,
        root_count=len(read_result.roots),
        excluded_non_review_root_count=read_result.excluded_non_review_root_count,
    )
    print(json.dumps(snapshot, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()

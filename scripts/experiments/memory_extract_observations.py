#!/usr/bin/env python3
# Experimental script. It may be incomplete, may not track the latest package
# APIs, and may not fit current run artifacts. Review and adapt this script for
# your own inputs and risk tolerance before use.

"""Preview memory observation extraction from explicit trajectory inputs."""

import argparse
import asyncio
from pathlib import Path
from uuid import uuid4

from sec_review_agents.memory.extractor import (
    preview_memory_observation_from_paths,
)
from sec_review_agents.runtime.trajectories import trajectory_path
from sec_review_agents.utils.env import bootstrap_agents_env
from sec_review_agents.utils.files import slug_filename_component

WARNING = (
    "Experimental preview script. This is not an operational memory ingestion "
    "path. It does not use Temporal, register an extraction with the Memory "
    "Catalog, publish artifacts, or validate that inputs came from a real review. "
    "It may not track the latest package APIs. Review and adapt the script before "
    "use; inspect outputs manually."
)


def _parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description=(
            "Experimentally read review trajectories and write observation Markdown "
            "files to an output directory. " + WARNING
        )
    )
    parser.add_argument(
        "inputs",
        nargs="+",
        type=Path,
        help=(
            "Review artifact directories containing trajectories/, or trajectory "
            "JSONL trajectory files."
        ),
    )
    parser.add_argument(
        "--output-dir",
        required=True,
        type=Path,
        help="Directory where observation Markdown files will be written.",
    )
    parser.add_argument(
        "--deployment",
        default=None,
        help="Optional LLM deployment override for the memory-extractor agent.",
    )
    id_group = parser.add_mutually_exclusive_group(required=True)
    id_group.add_argument(
        "--extraction-id",
        default=None,
        help="Stable extraction id for the collected trajectory sequence.",
    )
    parser.add_argument(
        "--source-workflow",
        default="experimental-preview",
        help="Provenance label written into observation headers.",
    )
    id_group.add_argument(
        "--job-id",
        default=None,
        help="Stable job id used to derive the extraction id.",
    )
    parser.add_argument(
        "--run-id",
        default=None,
        help="Optional provenance run id written into the observation header.",
    )
    return parser.parse_args()


def _write_observation(path: Path, content: str) -> None:
    """Write one normalized observation document to the requested preview path."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content.rstrip() + "\n", encoding="utf-8")


async def main() -> int:
    """Run one preview extraction attempt over the supplied trajectory sequence."""
    args = _parse_args()
    try:
        bootstrap_agents_env()
    except (OSError, ValueError) as error:
        raise SystemExit(str(error)) from None
    # Leave the final component intact so mkdir rejects dangling symlinks.
    requested = args.output_dir.expanduser()
    output_dir = requested.parent.resolve() / requested.name
    output_dir.mkdir(parents=True, exist_ok=False)
    run_label = slug_filename_component(
        args.extraction_id or args.job_id or args.source_workflow,
        fallback="preview",
    )
    trajectory_output = trajectory_path(
        output_dir,
        name=f"memory-extractor-{run_label}-{uuid4().hex}",
    )

    result = await preview_memory_observation_from_paths(
        args.inputs,
        deployment=args.deployment,
        extraction_id_value=args.extraction_id,
        job_id=args.job_id,
        source_workflow=args.source_workflow,
        run_id=args.run_id,
        extractor_trajectory_path=trajectory_output,
    )
    if result.extractor_trajectory_path is None:
        raise ValueError("No review trajectories found; extraction did not run.")
    if result.skipped or not result.observations:
        print(f"No observation written: {result.summary}")
        print(f"Extractor trajectory: {trajectory_output}")
        return 0

    for index, observation in enumerate(result.observations, start=1):
        target = output_dir / f"{result.extraction_id}-observation-{index:04d}.md"
        _write_observation(target, observation)
        print(f"Observation: {target}")
    print(f"Extractor trajectory: {trajectory_output}")
    print(WARNING)
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))

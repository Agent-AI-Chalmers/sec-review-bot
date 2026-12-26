# Repository Scripts

Language: English | [中文](README.zh.md)

This directory contains repository-level helper scripts. They are not part of the `sec_review_agents` package, and Python scripts here do not modify `sys.path` to find `agents/src`.

> [!NOTE]
> These scripts are convenience tools for repository maintainers. They are not a stable public interface and may follow internal code, local environment, and workflow changes without compatibility shims. Use the ones that help; ignore the ones that do not. If a script breaks, prefer updating or deleting it over preserving old behavior as a contract.

## Directory Layout

- `checks/`: repository-wide documentation checks and shared helpers.
- `dev/`: local development process launchers.
- `ops/`: maintenance, scheduling, and operational inspection scripts.
- `experiments/`: model and memory extraction probes.
- `execution_statistics/` and `tests/`: statistics helpers and repository script tests, respectively.

Repository-wide checks live in `checks/` and run as modules from the repository root.

## Check Entrypoints

Activate the [agents development environment](../agents/README.md#install-and-activate-the-environment), then run these checks from the repository root.

```bash
# Check local Markdown links.
python -m scripts.checks.markdown_links

# Check prose for hard wrapping.
python -m scripts.checks.markdown_wrapping

# Check translated headings, fact markers, and shell examples.
python -m scripts.checks.translated_doc_consistency
```

<!-- doc-default: scripts.markdown-links; source=scripts/checks/markdown_links.py -->

Use relative paths for local links and images so they work in a fresh checkout. Targets must exist inside the repository and be tracked by Git. A directory must contain at least one tracked file. Run `git add` on new files before checking links. The checker rejects absolute filesystem paths and `file:` URLs.

Markdown style is checked by rumdl, configured in the root `.rumdl.toml`. Run `pnpm run lint:md` from the repository root.

Repository-level files outside workspace packages are formatted by the root `.oxfmtrc.json`. Run `pnpm run format:root:check` from the repository root.

Chinese documentation spacing and punctuation are checked by AutoCorrect, configured in the root `.autocorrectrc`. Run `pnpm run lint:zh` from the repository root.

`translated_doc_consistency.py` compares tracked `*.zh.md` translations with their English `.md` sources. It checks heading levels and section numbers, then compares shell examples and the contents and counts of `doc-default` and `doc-time-sensitive` markers in corresponding sections. It also compares the URL, date, and occurrence count of links with a `checked=YYYY-MM-DD` title in each section.

Copy shell commands line for line, keeping the same block boundaries and order. Put translated comments on their own lines with a space after `#`. The checker skips those lines and blank lines, then compares the remaining text exactly, including inline comments. It does not check shell syntax. We borrowed the idea of handling code and comments separately from [FastAPI's translation script](https://github.com/fastapi/fastapi/blob/7cc661ea2f63568045e62e654fb1f5dc7beabc71/scripts/doc_parsing_utils.py#L570-L640).

Prose and non-shell examples may be localized, but their meaning still needs review. The checker flags possible omissions by comparing counts of paragraphs, list items, table rows, blockquote paragraphs, and non-shell examples per section. Translators can merge or split blocks, so differences in these counts only produce warnings and do not affect the exit code.

## Local Helpers

Repository tools import the local agents package and share its locked environment. Run these commands from the repository root. The scripts group supplies the HTTP client for operational probes and is included in the test and dev groups.

```bash
uv --project agents run python -m scripts.ops.memory_ops --help
uv --project agents run python -m pytest scripts/tests
```

The `--project` option selects the agents environment and keeps the current working directory. pytest reads `scripts/pytest.toml` for these tests. Ruff uses `scripts/ruff.toml` for both linting and formatting.

## Operational Probes

### Langfuse Run Statistics Probe

`ops/probe_langfuse_run_statistics.py` reads a run from the [Langfuse Observations API v2](https://langfuse.com/docs/api-and-data-platform/features/public-api#v2). It returns a fresh JSON summary using the same session, review agents and workflow groups as Review Runs. Late uploads can change the result after the stored snapshot settles. Raw JSON preserves the distinction between numbers, strings and booleans.

<!-- doc-default: scripts.langfuse-window; source=scripts/execution_statistics/langfuse_run.py -->

By default the probe reads execution timestamps from Review Runs. To skip that request, supply both timestamps with time zones using `--started-at` and `--finished-at`. In either mode the probe extends the execution interval by five minutes on each side. Supply the actual execution times without padding.

```bash
export LANGFUSE_PUBLIC_KEY=...
export LANGFUSE_SECRET_KEY=...
export LANGFUSE_BASE_URL=https://your-langfuse.example
REVIEW_RUNS_URL=https://your-review-runs.example \
REVIEW_RUNS_READ_TOKEN=... \
uv --project agents run python -m scripts.ops.probe_langfuse_run_statistics '<run_id>'

uv --project agents run python -m scripts.ops.probe_langfuse_run_statistics '<run_id>' \
  --started-at 2026-10-10T05:00:30Z --finished-at 2026-10-10T05:02:46Z
```

See [token-usage v1](../contracts/token-usage/v1/SPEC.md#aggregation) for the difference between complete totals and known lower bounds.

## Experimental Memory Probe

- `experiments/memory_extract_observations.py` runs the memory extractor against specified trajectory files or review artifact directories, producing observations and an extractor trajectory.
- `experiments/memory_maintain.py` calls the package memory maintainer directly to build or update a local memory tree from observations.

Both scripts read and write local files without Temporal, Memory Catalog, PostgreSQL, or object storage. Extraction requires a fresh output directory and writes one `<extraction-id>-observation-<ordinal>.md` file per independent lesson. An empty model result is a successful extraction with no Markdown files; missing trajectory inputs and model or execution failures fail the command.

```bash
# Build a new Memory tree from observation Markdown files.
uv --project agents run python -m scripts.experiments.memory_maintain \
  observations/*.md --output-dir runs/memory-01

# Absorb another batch into a copy of the previous tree.
uv --project agents run python -m scripts.experiments.memory_maintain \
  observations-next/*.md --base-memory runs/memory-01/memory \
  --output-dir runs/memory-02
```

Inputs are processed in argument order; filename stems identify observations and must be unique. `--deployment` optionally overrides the maintainer model deployment. The output directory must not exist. It contains `memory/`, a maintainer trajectory, and `manifest.json` with input hashes, base-tree fingerprints, the deployment override, timestamps, execution status, and successful output fingerprints. Input files and the base tree are not modified. Staged observations are removed from a successful Memory output; a failed attempt keeps its partial files and records failure. Retry into a new directory. Learning requires at least one observation; reorganization requires `--base-memory` and accepts no observations; no automatic batching or retry is performed.

## Local Development Workers

From the repository root, start the Execution, Memory Extraction, and Memory Maintenance workers together:

```bash
# Start the workers with the local Memory configuration.
uv --project agents run python -m scripts.dev.dev_workers --env-file compose.memory.env
```

The former `sec-review-agents-memory dev-workers` subcommand is removed; use the command above instead.

This development launcher maps role-specific storage credentials and stops the worker group when a worker exits or it receives SIGINT/SIGTERM. It requires the infrastructure described in [local Memory setup](../docs/operations/LOCAL_MEMORY_DEVELOPMENT.md); it does not start Compose services.

## Memory Operations

Run these commands from the repository root with the agents project environment:

```bash
# Start a maintenance workflow in Temporal.
uv --project agents run python -m scripts.ops.memory_ops --env-file compose.memory.env maintain

# Manually reorganize existing memory without consuming pending observations.
uv --project agents run python -m scripts.ops.memory_ops --env-file compose.memory.env maintain --mode reorganization

# Create or update the recurring maintenance schedule.
uv --project agents run python -m scripts.ops.memory_ops --env-file compose.memory.env schedules maintenance ensure
```

<!-- doc-default: memory-maintenance-mode; source=scripts/ops/memory_ops.py -->

`maintain` starts a maintenance workflow in Temporal. The default `--mode learning` consumes pending observations; `--mode reorganization` reorganizes the active memory without consuming observations and is manually triggered. `schedules maintenance ensure` creates or updates the periodic learning trigger. Both require the configured Temporal service; actual maintenance also requires the worker, Memory Catalog, and object storage. Use each subcommand's `--help` to inspect connection, timeout, batch, and schedule options.

# AGENTS.md

## Project Focus

For project facts, read the maintained docs:

- `README.md` for the repository overview and entry points.
- `docs/architecture/SYSTEM_ARCHITECTURE.md` for runtime entities, ownership, data flow, and cross-service boundaries.
- `docs/README.md` for the documentation map across architecture, contracts, workflows, agent design, and operations.
- The nearest package or directory `README.md` for local responsibilities, setup, and checks.
- `contracts/README.md` and the relevant contract-family README for cross-package interfaces and generated artifacts.
- `CONTRIBUTING.md` for repository-wide change and pull request expectations.

## Architecture And Contract Razor

Prefer deleting misleading compatibility, obsolete paths, and false abstractions over adding concepts. Add managers, registries, base classes, adapters, framework layers, or packages only when the current code is already failing without that boundary.

Do not add abstractions for a speculative future (YAGNI — You Aren't Gonna Need It). A seam whose default is an identity function or an empty adapter, and which no caller overrides, is a false abstraction, not an extension point — inline it, and add a real seam only once a second concrete implementation needs it.

Split code only when the current boundary causes bugs, misleads maintainers, leaks internals, or forces repeated local knowledge. Prefer small destructive cleanup over broad redesign: remove stale names and compatibility paths, inline false indirection, tighten inputs and outputs, and add short responsibility comments only when they prevent misreads.

Internal implementation choices are fair game when they create confusion, bug risk, implicit state, or maintenance cost. Public contracts can change too, but require stronger evidence and an explicit compatibility choice:

- Break compatibility only when the user explicitly approves the break, project policy already allows it, or the old contract is clearly harmful.
- Preserve compatibility only when current callers still need it and the compatibility path does not keep the harmful boundary alive.

Do not keep old public names, fields, formats, or paths just because they once existed. If compatibility stays, state why and keep the surface narrow.

## Intentional Shapes

- `direct` local execution reuses Temporal activity functions because it cannot execute Temporal workflows directly. Do not treat the duplicated orchestration shape as a bug by itself.
- `single_agent` and `two_stage` issue workflows are intentionally retained and isolated.
- Repository `reviewInput` is the boundary that prevents repository-case stages from depending on raw triage-case fields.
- Triage and delivery workbench states are intentionally separate despite similar tool shapes. Do not add a shared workbench base class just to remove repetition.
- `review_stages.record` owns generic review-record projection only. Domain-specific result builders belong near their workflows.

## Prompts, Skills, And External Tools

Treat prompt, skill, and MCP changes as architecture changes: they alter agent behavior even without Python or TypeScript control-flow changes. Use the maintained agent docs for the detailed boundaries:

- `docs/agent/SKILLS.md#design-principles-in-this-project` and `docs/agent/SKILLS.md#adding-or-updating-bundled-skills` for skill selection, materialization, mounting, and update rules.
- `docs/agent/EXTERNAL_TOOLS.md#self-describing-clis`, `docs/agent/EXTERNAL_TOOLS.md#why-joern-and-playwright-use-only-clis`, and `docs/agent/EXTERNAL_TOOLS.md#optional-mcp-integrations` for external-tool selection, CLI and skill boundaries, and optional MCP integration tests.
- `docs/agent/RELATED_ISSUES.md` for prompt/cache/structured-output design concerns.

For agent-facing Markdown such as skills and memory notes, do not hard-wrap prose to a fixed column width; prefer semantic paragraphs and short lists.

Build the smallest usable version first, then iterate with evidence. Prefer focused smoke probes before broader cases; use broader or randomized probes only with a stable oracle. Document the commands or probes run, relevant observations, and regression checks. Prefer rollback or a smaller change when evidence is weak.

## Working Rules

### Temporary Workspaces

- When a temporary checkout or Git worktree needs Node dependencies, run `pnpm install --frozen-lockfile` from its own repository root. Sharing the pnpm store is fine.
- Never copy, move, or symlink `node_modules` between workspaces, including package-level directories.
- Before removing a temporary workspace, verify that no dependency links in the original workspace point into it.

### Code Changes

Read code before proposing architecture changes. When something looks like legacy or compatibility code, search for tests and comments before judging it.

Keep patches small and close to the existing ownership boundary. Do not generate broad migration plans unless explicitly asked. Do not add abstractions for future reuse, testing convenience, or conceptual purity.

Use temporary workarounds for upstream limitations only as a last resort, when no supported approach meets the current requirement. If an upstream issue tracks the limitation, mark the workaround with `TODO(owner/repo#issue)`. Explain why the workaround is unavoidable and what would allow its removal. Re-evaluate it when upgrading the affected dependency.

### Test Changes

Before adding a test, check whether existing assertions would catch the same regression. When responsibilities change, test shared rules where they are enforced and keep caller-specific checks at each entry point.

Share setup while preserving distinct failure modes, boundary cases, and sequences of operations. Before merging or removing cases, identify which remaining assertions catch each regression that still matters. If unsure, [compare the old and new tests against the same fault](CONTRIBUTING.md#optional-mutation-testing) and restore any missing checks for supported behavior.

Tests use pytest style: prefer function tests, fixtures, plain `assert`, and `pytest.raises`; `unittest.mock` helpers such as `Mock`, `AsyncMock`, and `patch` are fine when they keep the test direct.

Test behavior and ownership boundaries rather than implementation wording. For composed prompts, prefer asserting that the intended complete resource is selected, omitted, or ordered correctly; do not pin individual sentences merely to prove that guidance exists. Exact text assertions are appropriate only when the text is itself a stable external contract.

Do not infer runtime behavior, data boundaries, or ownership from raw source-text searches or regular expressions. Test the produced value, serialized artifact, public interface, or dependency graph instead. Syntax-aware AST or import-boundary checks are appropriate when the syntax or dependency itself is the enforced policy. Source-text assertions are appropriate only when the text is the external contract.

Do not add tests that merely assert that documentation, comments, prompts, or source files contain particular explanatory phrases. For prompts, test complete resource selection, omission, and ordering; use a focused model probe only when behavior needs an oracle.

Add a test docstring when the protected policy, regression risk, or reason for an otherwise surprising case is not clear from the test name and assertions. Explain why the behavior matters or what regression the test prevents. Do not add docstrings mechanically to obvious tests, and do not use a docstring that only restates the test name.

### Python Code Style

Do not add `from __future__ import annotations`; PEP 649 gives 3.14 lazy annotations, and postponed annotations can still confuse runtime metadata such as `TypedDict.__required_keys__`. See [PEP 649](https://peps.python.org/pep-0649/).

Follow [PEP 585](https://peps.python.org/pep-0585/) type style: prefer built-in generics such as `list[str]`/`dict[str, int]`, and import ABC generics such as `Callable`, `Iterable`, `Mapping`, and `Sequence` from `collections.abc`; keep typing-only constructs in `typing`.

### Shell Code Style

Follow the repository root `.editorconfig` when editing maintained shell scripts. Do not apply repository formatting rules to shell scripts embedded in agent test workspaces or other fixtures.

### Python Checks

For Python changes under `agents/`, use the package-local checks from `agents/`:

Run them from `agents/`, and prefer `uv run ...` so the local `.venv` and package context are explicit; do not assume an activated shell environment.

```bash
uv run ruff check .
uv run ruff format --check .
uv run ty check . --error-on-warning
uv run python -m pytest
```

`uv run ruff check . --fix` is appropriate for local mechanical cleanup, especially import sorting and unused imports. Use the non-mutating commands above when reporting verification.

### TypeScript Checks

During development, run the relevant test files first, for example `pnpm test test/example.test.ts`. For repeated source edits, append `--since-last-run` to reuse recorded test dependencies; the first invocation runs every selected test, so retain a file filter when establishing a small baseline. Changes to files read outside the import graph, including contracts, fixtures, generated artifacts, environment, or configuration, require explicit test selection or a full run. Before finishing, run the complete package checks below; an incremental run does not replace them. Keep package launchers for Git isolation and disposable integration services.

For TypeScript changes, run checks from every affected package directory. The common baseline is:

```bash
pnpm run format:check
pnpm run lint
pnpm run typecheck
pnpm test
```

Read that package's `README.md` and `package.json` for additional required checks such as `build`, `test:integration`, or `test:smoke`. `pnpm run lint:fix` and `pnpm run format` are appropriate for local mechanical cleanup. Use the non-mutating commands when reporting verification.

### Contract Changes

For changes under `contracts/`, read `contracts/README.md` and the affected family README. Run the family tool from `contracts/<family>/tools/`:

```bash
pnpm run generate
pnpm run check
pnpm run format:check
pnpm run lint
pnpm --if-present run lint:contract
pnpm run typecheck
pnpm test
```

Commit regenerated projections with their source contract changes, and run the checks for every package that consumes the changed contract.

### Repository Scripts

Treat `scripts/` as maintained repository consumers even though they are not part of the installed agents package or a stable public interface. When changing agents APIs, workflow contracts, artifact paths or formats, CLI arguments, trajectory persistence, or runtime lifecycle helpers, search `scripts/` for affected imports, paths, filenames, and calling conventions and update them when needed. Do not assume that an experimental or repository-level script may retain an obsolete internal API.

Run the repository script checks from `scripts/`, using the agents project explicitly for Python dependencies:

```bash
uv --project ../agents run ruff check .
uv --project ../agents run ruff format --check .
python -m compileall -q .
```

Run the script tests from the repository root, as CI does, because they import `scripts.*` as a package:

```bash
uv --project agents run python -m pytest scripts/tests
```

Run targeted `--help` or fixture-based smoke checks for scripts affected by a change. Keep these probes focused on the relevant entrypoints and contracts rather than treating scripts as another fully typed application package.

### Documentation Checks

Before editing maintained documentation, follow `docs/DOCUMENTATION_GUIDE.md`, including its rules for durable statements and mutable-fact markers.

Run the Python checks below from the repository root with the [agents development environment](agents/README.md#install-and-activate-the-environment) active.

After documentation moves or local Markdown link edits, run:

```bash
python -m scripts.checks.markdown_links
```

For translated Markdown updates, check heading structure, fact markers, and shell examples:

```bash
python -m scripts.checks.translated_doc_consistency
```

For agent-facing Markdown such as skills and memory notes, prefer semantic paragraphs over fixed-column hard wrapping. To check likely hard-wrapped prose, run:

```bash
python -m scripts.checks.markdown_wrapping
```

For any Markdown change, run rumdl from the repository root. `pnpm run lint:md:fix` applies mechanical fixes:

```bash
pnpm run lint:md
```

Workspace packages and repository-level files share the root Oxfmt config (`.oxfmtrc.json`). Preserve Markdown paragraph wrapping and embedded examples. Run `pnpm run format:root` to apply it and `pnpm run format:root:check` to verify.

For `*.zh.md` changes, run `pnpm run lint:zh` to check spacing between Chinese and Latin text and Chinese punctuation. `pnpm run lint:zh:fix` applies the fixes.

`pnpm install` at the repository root installs a lefthook pre-commit hook (`lefthook.yml`) that runs Oxfmt, rumdl, and AutoCorrect on staged files, plus Ruff lint and format checks for staged Python files under `agents/` and `scripts/`. It does not replace the checks above; CI still runs them across the repository.

For translated contract documents, preserve code identifiers such as field names, interface names, workflow names, enum values, file paths, and directory names. Localize descriptive prose and section titles; project asset terms such as `schemas` and `fixtures` may remain in English when they refer to repository directories or test assets.

### General Change Rules

These rules also apply to new functionality, experiments, and internal ablations. Build the smallest usable version that fits the current code, then remove parts that become misleading or costly.

If a change requires preserving an old path, prefer deleting it instead of wrapping it again, unless current callers still require it and the user has not approved a breaking change.

For architecture review, report only the smallest set of changes that clearly removes real confusion, bug risk, implicit state, or maintenance cost.

### Pull Requests

When creating or updating a pull request, follow `CONTRIBUTING.md` and `.github/pull_request_template.md`. Keep the title, compatibility statement, validation evidence, and optional review notes accurate to the actual change. Additional headings are allowed when they make the pull request easier to review.

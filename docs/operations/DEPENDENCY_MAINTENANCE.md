# Dependency Maintenance

Language: English | [中文](DEPENDENCY_MAINTENANCE.zh.md)

This page describes how this repository handles dependency updates for the GitHub Integration, Python agents, GitHub Actions, and runtime and toolchain versions.

## Policy

- Keep lockfiles stable by default. Upstream releases should not change local, CI, or deployment behavior until a manifest or lockfile change is reviewed.
- Keep dependency updates separate from other changes.
- Start with actual usage. For direct dependencies, inspect imports, package scripts, configuration, and deployment paths; for transitive dependencies, identify the parent package. Check that the current integration works before deciding how to upgrade it.
- Consider removal before upgrading. Check whether the runtime or an existing dependency already supplies the required behavior, and remove unused or redundant dependencies once the replacement is verified.
- Update related packages as a compatible set under the owning dependency's constraints. Do not independently force transitive versions or update only one component of a coupled API, SDK, or exporter stack. If a security fix falls outside upstream ranges, explicitly assess the compatibility change rather than silently adding an override.
- Use targeted updates for security findings, known production bugs, or high-risk runtime packages.
- Use full lockfile refreshes only for dependency-only changes when the resolver has a solution, the update set is understandable, and package-local checks pass.

Dependabot is configured in [`.github/dependabot.yml`](../../.github/dependabot.yml) for `npm`, `uv`, `pip`, and GitHub Actions. Dependabot PRs are useful update probes, but grouped PRs usually update target dependencies and the lockfile changes needed for those targets; they do not necessarily raise every compatible transitive dependency to the newest resolvable version.

## Review Dependency Declarations

Recheck dependency declarations during maintenance and whenever imports, scripts, build steps, or deployment paths change. Remove obsolete entries and keep each dependency in the package and dependency group that uses it.

- Declare packages needed by the deployed application as runtime dependencies. Put tools used only for development, tests, linting, type checking, or building in development dependencies; check the actual install and deployment process before moving them.
- Explicitly declare packages that repository code imports or scripts invoke directly, even when another dependency already brings them in. Do not rely on accidental transitive availability.
- Do not promote an upstream package's internal dependencies to direct dependencies just to control their versions. Remove a direct declaration when no direct consumer remains, and let the parent package own its transitive constraints.

## Review Local Dependency Overrides

Dependency maintenance also includes wrappers, adapters, prompts, and tool-description overrides that compensate for upstream behavior. When a direct dependency changes, compare each local override with the current upstream implementation and the behavior it originally supplied. Keep only project-specific behavior that upstream does not own; replacing an upstream contract locally can hide later fixes and create a silent fork.

> **Example: Deep Agents filesystem tools.** Deep Agents 0.7.26 already provides literal `grep` guidance, regex-miss recovery, backend-aware `rg` fallback, `max_count`, offloaded-result instructions, complete `read_file` pagination and result-shape guidance, and an `execute.timeout` schema with an explicit upper limit. This repository therefore uses the upstream tool descriptions and adds project-specific requirements in the agent prompt. For example, test success must be judged from the original command's exit status, not a successful trailing `grep`; this does not require rewriting the entire `execute` tool description.

## Node Packages (pnpm)

<!-- doc-default: node-workspace; source=pnpm-workspace.yaml -->

Node.js packages have individual `package.json` manifests and share the root pnpm workspace and `pnpm-lock.yaml`. See `pnpm-workspace.yaml` for the package list. Dependency changes update the shared root lockfile rather than creating package-local lockfiles.

| Goal                          | Command (run in a package directory)               |
| ----------------------------- | -------------------------------------------------- |
| Inspect outdated dependencies | `pnpm outdated`                                    |
| Update within manifest ranges | `pnpm update`                                      |
| Local checks                  | `pnpm run lint`, `pnpm run typecheck`, `pnpm test` |

## Python Agents

The agents package uses `uv` in `agents/`. Direct dependencies live in [`agents/pyproject.toml`](../../agents/pyproject.toml); resolved packages live in [`agents/uv.lock`](../../agents/uv.lock).

| Goal                                | Command                                     |
| ----------------------------------- | ------------------------------------------- |
| Inspect top-level outdated packages | `uv tree --outdated --all-groups --depth 1` |
| Preview a full lockfile refresh     | `uv lock --upgrade --dry-run`               |
| Apply a full lockfile refresh       | `uv lock --upgrade`                         |

Checks:

```bash
uv sync --group dev
uv run ruff check .
uv run ruff format --check .
uv run ty check . --error-on-warning
uv run python -m pytest
```

## RustFS Init

The RustFS init container uses `pip` in `ops/rustfs-init/`; its only dependency is pinned in [`requirements.txt`](../../ops/rustfs-init/requirements.txt). Check it with `pip list --outdated`.

## GitHub Actions

Actions are pinned by major tag in `.github/workflows/` and updated by Dependabot's `github-actions` ecosystem. Treat a major bump as a behavior change and read its release notes before merging.

## Runtime And Toolchain Versions

<!-- doc-default: node-runtime; source=package.json -->

TypeScript packages declare their supported Node range in `engines.node`; CI selects Node from the package’s `package.json` via `node-version-file`. Consult the manifests for current version requirements.

<!-- doc-default: python-runtime; source=agents/pyproject.toml -->

The agents package declares its supported Python minor series in `requires-python` and records the exact patch in `agents/.python-version`. CI installs that interpreter via `python-version-file`.

<!-- doc-default: dependabot-runtime-types; source=.github/dependabot.yml -->

Dependabot ignores semver-major updates for `typescript` and `@types/node`; review those upgrades separately.

<!-- doc-default: typescript-compiler; source=contracts/codegen/package.json -->

TypeScript packages use the native TypeScript 7 compiler. Repository syntax tooling uses Oxc rather than the legacy TypeScript Compiler API.

Review major upgrades separately. Update version declarations, CI version configuration, and relevant Dockerfile base images together, then run the complete checks; a lockfile-only update is insufficient.

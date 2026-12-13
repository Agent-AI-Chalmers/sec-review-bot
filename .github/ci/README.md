# CI Checks

## Pull Requests

The pull request validators use only the Python standard library and support Python 3.10 or newer. Their workflows intentionally use the hosted runner's `python3` instead of installing the agents package's Python version; these short metadata checks do not depend on the agents runtime.

### Titles

`validate-pr-title.py` validates the repository's pull request title convention. Pass a title as one quoted argument to run the same check locally:

```bash
python3 .github/ci/validate-pr-title.py 'fix(scope): describe the change'
```

### Descriptions

`validate-pr-description.py` requires non-empty `Summary` and `Compatibility` sections and exactly one selected compatibility classification. Breaking changes must explain what breaks and how callers or operators migrate. Validation evidence beyond CI and review notes are optional; routine CI commands and results do not need to be repeated.

To validate a local Markdown file with the same entry point the workflow uses:

```bash
python3 .github/ci/validate-pr-description.py /path/to/pr-body.md
```

Dependabot descriptions are exempt from the human-authored template but must be non-empty.

## Workflow Boundaries

[The main CI workflow](../workflows/ci.yml) owns event triggers, change selection, job dependencies, and the required CI Status check. It calls these workflows at the same revision:

- [Browser checks](../workflows/ci-browser.yml) own the desktop/mobile matrix and failure diagnostics.
- [Contract checks](../workflows/ci-contracts.yml) own the tool-family matrix and generated-artifact freshness checks. The changed-area validator reads this workflow to check tool-directory coverage.

The called workflows use workflow_call; they do not trigger independent PR runs. Their caller jobs remain direct dependencies of CI Status, so their failures contribute to the aggregate. Their file paths are included in the corresponding changed areas.

GitHub displays called jobs beneath their caller names. Branch protection should require CI Status; installations that additionally require individual called-job check names must update those names when adopting this layout.

The main workflow runs deployment smoke on changes selected by the `smoke` area, merge queue candidates, and manual dispatch. Its result contributes to CI Status alongside package and integration tests; build and probe logs are uploaded as an artifact.

## Shared Node Setup

<!-- doc-default: shared-node-setup; source=.github/actions/setup-node/action.yml -->

[The Node setup action](../actions/setup-node/action.yml) owns pnpm setup, package-specific Node selection, dependency caching, and frozen-lockfile installation. Call it after checkout with a repository-relative package directory to select the Node version. The action uses the root lockfile for caching and installs the repository workspace once from the root, making dependencies available to all workspace packages.

Package checks and service containers live in the workflows; change conditions stay in [the main CI workflow](../workflows/ci.yml). Changes to the shared action trigger its consuming areas through `changed-areas.yml`.

## Node.js Package Boundaries

After installing dependencies, the shared Node setup action runs the package-boundary checker and its regression tests. To run the check locally after `pnpm install --frozen-lockfile`:

```bash
pnpm run check:boundaries
node --test .github/ci/check-package-boundaries.test.mjs
```

<!-- doc-default: node-package-boundaries; source=.github/ci/check-package-boundaries.mjs -->

Applications and services must not depend on or import other repository packages. Contract tools may use `contracts/codegen`. The checker validates dependency declarations and uses the TypeScript AST to inspect literal references, including type imports, re-exports, dynamic imports, `require`, and file URLs; it also resolves TypeScript path aliases. Contract schemas and fixtures remain available as data. Package tests follow the same boundaries as production code. Computed paths assembled at runtime are outside this static check's coverage.

## Shared Python Setup

The Agents job runs directly in the main CI workflow. After checkout, it calls [the Agents check action](../actions/check-agents/action.yml), which owns environment setup, lint, type checks, and tests. This composite action keeps the steps in a separate file without introducing another job layer.

[The Python setup action](../actions/setup-python/action.yml) installs the agents development environment for the Agents and Repository Scripts jobs. uv selects the managed Python version pinned in `agents/.python-version` and installs the frozen agents development dependencies. Script compilation runs through that same environment. Documentation checks install Python directly because they do not need agents dependencies.

## Service Checks

Review Runs and Memory Catalog each own a complete job in the main workflow: change conditions, PostgreSQL service configuration, package checks, and integration tests. They reuse Node environment setup, while their check sequences remain explicit and independently editable.

<!-- doc-default: ci.typecheck-commands; source=.github/workflows/ci.yml -->

The UI, GitHub Integration, and Review Runs `typecheck` commands include named compiler-only tests. CI uses those package commands instead of adding a second `test:types` step that would compile the same configuration again. The UI also checks its separate browser TypeScript configuration.

<!-- doc-default: ci.component-browser; source=.github/workflows/ci.yml -->

The UI package job installs Chrome for its Vitest component project before the normal package checks. Component tests use real application CSS and browser interactions; logic and API tests remain in Node. Component failure diagnostics are uploaded from `test-results/components/`. The separate browser matrix continues to run application E2E in desktop and mobile viewports.

## Automation Validators

Run these checks from the repository root:

```bash
ruby .github/ci/check-ci-status-dependencies.rb
ruby .github/ci/check-review-setup.rb
```

The first checks that every CI job contributes to `CI Status`. The second checks that trusted review setup installs every tracked pnpm package.

## Regression Probes

Run `python3 .github/ci/test_ci.py` from the repository root. The automation job runs the same probes for aggregate failure/cancellation handling and missing dependency rejection. They execute the real scripts and parsed workflow configuration using Python's standard library and Ruby's YAML parser.

## Changed-Area Model

<!-- doc-default: ci.changes; source=.github/workflows/ci.yml -->

On pull requests, the `changes` job checks file coverage before selecting which area jobs to run. An uncovered file fails CI Status even if no filter matches the pull request. Merge queue candidates run every area job.

That decision lives in **`changed-areas.yml`**:

- each top-level key is an **area** that a job gates on;
- the globs under it select the area;
- `ci.yml` reads the file **directly** (`filters: .github/ci/changed-areas.yml`);
- each job gates on its area with `needs.changes.outputs.<area> == 'true'`.

<!-- doc-default: ci.check-area-references; source=.github/ci/check-changed-areas.py -->

GitHub Actions requires a static `outputs:` map on the `changes` job. `check-changed-areas.py` verifies that each output reads the matching filter and that each job named after an area checks its own output. Multiple jobs can use the same area.

## Why the couplings are written down

CI cannot see a cross-package dependency in an import graph, so the couplings are declared as extra globs under the area they affect, and the checker verifies them:

- **Shared contract.** `contracts/**` is read by every consumer of a contract family, so it is listed under `contract-tools`, `review-runs`, `github-integration`, `control-plane-ui`, and `agents`.
- **Generated artifacts.** A contract tool renders a projection into another package, so `contract-tools` lists each one. The checker derives that set from the tools' `generated-artifacts.json` manifests, so a new projection cannot be added without wiring it up.

## What the checker does — and does not do

The model is trusted as given because it states intent. The checker checks **completeness**, meaning facts about the repository that no file can state about itself:

- every generated artifact (from the tools' manifests) is covered by `contract-tools`;
- every tracked file is covered by an area or acknowledged in `UNCOVERED`;
- no filter is dead (an area declared with no job, or a job gating on an area not declared).

It does not second-guess the model's own contents, since there is no rendered copy of the model to compare against.

## Files

| File                         | Role                                                                          |
| ---------------------------- | ----------------------------------------------------------------------------- |
| `changed-areas.yml`          | **The model.** The `dorny/paths-filter` filter set `ci.yml` reads. Edit this. |
| `check-changed-areas.py`     | The completeness checker.                                                     |
| `validate-pr-description.py` | The pull request description validator and local CLI.                         |
| `validate-pr-title.py`       | The pull request title validator and local CLI.                               |

## Editing

<!-- doc-default: ci.changed-areas-yaml; source=.github/ci/check-changed-areas.py -->

Edit `changed-areas.yml`, then run `python3 .github/ci/check-changed-areas.py`. The checker uses Ruby's standard YAML library to read the filters and workflows.

Each of these conditions fails the check.

- A job uses an undeclared area, or an area has no consumers.
- The `changes` job reads the wrong filter file, omits an area, or maps an output to a different filter.
- The `contract-tools` area misses a generated artifact.
- A tracked file falls outside both the area filters and the `UNCOVERED` allow-list.

A tracked file the model does not cover has to be added to an area, or to `UNCOVERED` with a reason. `UNCOVERED` is a short constant (report data, binary assets, root metadata) kept beside the check, so leaving a path uncovered is a deliberate choice that shows up in review.

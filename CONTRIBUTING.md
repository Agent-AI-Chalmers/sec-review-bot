# Contributing

Language: English | [中文](CONTRIBUTING.zh.md)

Keep each change focused on a concrete problem, keep component responsibilities clear, and check all affected packages and contracts. This guide explains the common contribution process. For installation, configuration, check commands, and contract-specific change requirements, read the README in the relevant directory.

## Find The Code Responsible For The Behavior

Before editing code, consult the documentation relevant to the change:

- Before changing calls between services or Workers, data storage, or deployment configuration, consult the [system architecture](docs/architecture/SYSTEM_ARCHITECTURE.md).
- Read the `README.md` in the directory containing the code you plan to change, or the nearest parent directory that has one. It explains what that code is responsible for, how to set it up and configure it, and which checks to run.
- If you need to change data exchanged between packages, first read the [contracts guide](contracts/README.md) and the README for the relevant contract. Identify which packages depend on these agreements and how the change would affect them.

Use the documented responsibilities and actual callers to determine who owns a change, rather than directory size or document length. Components in the same source package may still be responsible for different tasks.

## Guidelines For Making Changes

- Before deciding that code or a path is obsolete, look for its callers, related tests, repository scripts, and comments. If generated files are involved, also check where they are used.

- Prefer changing the code that implements the behavior.

  For example, suppose an HTTP endpoint and a CLI command use the same input-validation function. If that function accepts invalid input, fix the shared function and test the validation rules there. At the entry points, check the HTTP response and the CLI exit status for invalid input.

- Before adding a test, check which failures the existing tests would miss. When combining cases, share the setup and keep the operations and assertions that distinguish them.

  For example, if creating a single group can reuse an ID assigned by a previous batch, a test that only creates batches will miss the collision. Create a batch, then a single group, and check that its ID differs from every ID in the batch.

- Prefer removing an unnecessary intermediate layer over adding another wrapper.

  For example, consider `caller -> A() -> B()`. If `A()` only forwards arguments to `B()` and returns its result unchanged, with no other role such as validation, logging, or compatibility with an old interface, consider letting callers use `B()` directly. Check the callers first; if the old interface is still needed, do not simply delete `A()`. Handle any compatibility break as described below.

- Explain compatibility impacts when callers, artifacts, persisted data, configuration, or operational procedures are affected. For breaking changes, explain how to migrate.

- If a change affects component responsibilities, environment setup, configuration, public behavior, or operational steps, update the relevant documentation too.

- If you need to change a generated file, edit its source and run the corresponding generator. Do not edit the generated output directly.

## Validate The Affected Areas

Run checks from every affected package, not only from the package where the first edit occurred. The package README and `package.json` or `pyproject.toml` define the exact local commands.

| Area                                                         | Development guide                                                                                   | Basic checks                                                                                                                            |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Execution, Memory Extraction, and Memory Maintenance Workers | [`agents/README.md`](agents/README.md)                                                              | Ruff lint and format, ty, pytest                                                                                                        |
| GitHub Integration                                           | [`apps/github-integration/README.md`](apps/github-integration/README.md)                            | format, lint, typecheck, unit tests, build, optional S3 integration test for upload changes                                             |
| Review Runs                                                  | [`services/review-runs/README.md`](services/review-runs/README.md)                                  | format, lint, typecheck, tests, PostgreSQL integration tests, build                                                                     |
| Control Plane UI                                             | [`apps/control-plane-ui/README.md`](apps/control-plane-ui/README.md)                                | format, lint, typecheck, tests, build, browser smoke test for user-visible flows                                                        |
| Execution Gateway                                            | [`services/execution-gateway/README.md`](services/execution-gateway/README.md)                      | format, lint, typecheck, tests, Temporal integration tests, build                                                                       |
| Memory Catalog Server                                        | [`services/memory-catalog/README.md`](services/memory-catalog/README.md)                            | format, lint, typecheck, tests, PostgreSQL integration tests, build                                                                     |
| Deployment and submission smoke                              | [`smoke-tests/README.md`](smoke-tests/README.md)                                                    | format, lint, typecheck, build; run `pnpm run test:smoke` manually from `smoke-tests/` to exercise the Compose stack                    |
| Repository scripts                                           | [`scripts/README.md`](scripts/README.md)                                                            | Ruff lint and format, Python syntax checks; check the changed scripts as appropriate, for example with `--help` or test inputs          |
| Documentation                                                | [`docs/DOCUMENTATION_GUIDE.md`](docs/DOCUMENTATION_GUIDE.md) and [`docs/README.md`](docs/README.md) | As applicable, check that local links work, prose paragraphs remain unwrapped as required, and English/Chinese heading structures match |

After changing a contract, complete the checks required by the [contracts guide](contracts/README.md) and the relevant contract README, then check all affected packages.

List the commands you ran to check the change and report the results. Also note any relevant checks you did not run.

### Optional Mutation Testing

Passing tests and higher coverage alone cannot show whether a rewrite preserves regression protection. If in doubt, run the old and new tests against the same production code. Include any integration tests that took over checks from unit tests.

Once both versions pass, introduce one plausible fault in a temporary copy and rerun both. Check which assertions fail and why.

If only the old tests catch a fault that still matters to callers, restore the missing scenario or assertion. Verify that the revised tests fail for that fault and pass once you remove it.

You can also use mutation testing tools to generate faults. Start each example at the repository root.

Check `trajectory_path` with mutmut. This test file runs without repository-level contract fixtures. You can remove `agents/mutants/` after reviewing the results.

```bash
cd agents
PYTEST_ADDOPTS=tests/runtime/test_trajectory_paths.py uvx --with . mutmut run '*x_trajectory_path__*'
```

Open a temporary shell with `npx` to check GitHub default branch resolution with StrykerJS.

```bash
cd apps/github-integration
npx -p @stryker-mutator/core -p @stryker-mutator/vitest-runner
```

Run the following command in that shell. Change the source and test paths for subsequent runs, then type `exit` when done.

```bash
stryker run --testRunner vitest --reporters clear-text \
  -m src/github/default-branch-service.ts -t test/github/default-branch-service.test.ts
```

Review surviving mutations individually. Add a test when a mutation changes behavior that matters to callers.

## Formatting And Lint Responsibilities

<!-- doc-default: oxfmt-print-width; source=.oxfmtrc.json -->

All packages use the root `.oxfmtrc.json` with a 100-column target. Oxfmt preserves Markdown paragraph wrapping and leaves embedded code examples unchanged. Preserve fixture exclusions. Generated artifacts must pass formatting without another rewrite, and repeated generation must leave the same bytes. See the [contract tooling guide](contracts/codegen/README.md) when changing generators.

All TypeScript packages use the shared Oxlint correctness rules and type-aware checks. Keep imports before executable statements and use braces for control-flow bodies. Handle Promise failures explicitly.

<!-- doc-default: typescript-relative-imports; source=.oxlintrc.json -->

Use the actual source extension in relative TypeScript imports, re-exports and test mocks, such as `./parser.ts` or `./Button.tsx`. The compiler rewrites these paths when emitting JavaScript. Keep package specifiers and paths to compiled files such as `dist/server.js` unchanged.

Prefer inferred return types for simple internal functions and callbacks. Explicitly annotate exported functions that define a stable interface, unless their contract is already supplied by a contextual type or checked with `satisfies`.

Keep blank lines around declarations for readability; adjacent type aliases and function overloads may remain grouped.

## Submit A Pull Request

### Title

Use this format:

```text
<type>(<optional-scope>): <concise summary>
```

Allowed `type` values are `feat`, `fix`, `refactor`, `docs`, `test`, `chore`, `build`, and `ci`.

Use the optional `scope` to name the component being changed: `agents` in `fix(agents): ...`, for example. If no component needs naming, omit it and write `fix: ...`.

Add `!` before the colon for a breaking change.

Examples:

```text
refactor(agents): keep CVSS failure handling in scoring stage
fix(github-integration): preserve the review window after force push
docs: clarify runtime ownership
feat(contracts)!: remove legacy execution fields
```

Describe the primary result rather than listing every modified area. The repository checks this syntax on pull requests.

### Description

Follow [the pull request template](.github/pull_request_template.md):

- `Summary` is required: explain the concrete problem and resulting behavior.
- `Compatibility` is required: select exactly one of `No compatibility impact`, `Backward-compatible behavior change`, or `Breaking change`. For breaking changes, explain what breaks and how callers or operators migrate.
- `Validation` is optional: record evidence CI does not provide (manual reproduction, model probes, performance experiments) or important verification gaps. Do not repeat routine CI commands or results.
- `Review Notes` is optional: include specific review guidance or tradeoffs when useful.

Delete unused optional sections. The description validator requires non-empty `Summary` and `Compatibility` sections and exactly one compatibility classification; authors and reviewers remain responsible for identifying important verification gaps.

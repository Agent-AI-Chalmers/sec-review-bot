# Control Plane UI

Language: English | [中文](README.zh.md)

Internal web console for inspecting and operating review runs, execution archives and artifacts, agent memory, and trajectories. Server-backed data goes only through this application's same-origin BFF, which holds upstream credentials and proxies explicit route allowlists; the standalone trajectory Viewer processes uploaded or pasted input entirely in the browser.

## Interface preview

> The following fixture screenshots are also committed Playwright visual baselines.

### Runs

<img src="test/e2e/visual.spec.ts-snapshots/runs-list-light-desktop-linux.png" alt="Runs list on a desktop viewport in the light theme" width="900">

Filter runs by workflow, platform, lifecycle stage, or time range. On mobile, open **Filters** to edit the controls; applied conditions remain visible when the controls are collapsed. **Clear filters** removes the conditions and returns to the first page while keeping the page-size preference.

Changing filters or pages replaces the results with a loading indicator. If the request fails, the filters and **Retry** remain available. Refreshing the same selection keeps the last results visible, even as a relative time range advances. A refresh error stays visible until a request succeeds.

Relative ranges advance on the first page. Later pages and their links keep the time window of the first request that supplied the cursor. Returning to the first page resumes live updates. Run statuses can still change within that window.

### Memory

<img src="test/e2e/visual.spec.ts-snapshots/memory-light-desktop-linux.png" alt="Memory overview in the light theme" width="900">

### Viewer

<img src="test/e2e/visual.spec.ts-snapshots/viewer-light-desktop-linux.png" alt="Trajectory viewer in the light theme" width="900">

## Local development

From `apps/control-plane-ui`, install dependencies and start the fixture-backed preview:

```bash
pnpm install --frozen-lockfile
pnpm dev:mock
```

Open the URL printed by Vite, normally `http://localhost:5173`. This mode supplies representative run and memory states without requiring Review Runs, Memory Catalog, PostgreSQL, or RustFS. Memory pause, resume, edit, and restore controls are stateful fixtures. Memory tree and trajectory actions return small fixture attachments so their browser download behavior can be exercised without stored objects.

The fixture server also exposes stable full-page error states for visual inspection:

- `/memory/versions/404/tree` shows a memory-tree preview failure while preserving the artifact download.
- `/memory/versions/404/trajectory` shows a trajectory load failure.
- `/runs/fixture-artifact-load-error/files` shows a run-files load failure.

<!-- doc-default: control-plane-ui.viewer-input; source=apps/control-plane-ui/shared/trajectory-events.ts -->

The Viewer page runs entirely in the browser and accepts the project's event-based JSONL trajectory contract from a file or pasted content. Each nonempty line must contain a complete event with an increasing sequence number; message events require message IDs. Message arrays and wrapper objects are not supported. Input is not uploaded to the BFF.

The Viewer uses [token-usage v1](../../contracts/token-usage/v1/SPEC.md#aggregation) for the whole file, even when you filter messages. When a total is missing, it shows the known lower bound and how many recorded calls reported both input and output. For files with messages alone, the Viewer sums assistant usage and omits the call count because messages do not establish invocation boundaries.

<!-- doc-default: control-plane-ui.viewer-navigation; source=apps/control-plane-ui/browser/app/App.tsx -->

Viewer content and reading state stay in memory while navigating within the same tab. Returning restores the investigation; **Clear viewer** discards it. Reloading or closing the tab clears it, and no trajectory content is written to browser storage.

## Source layout

The package is organized by runtime first, then by browser feature ownership:

```text
browser/
  app/                application shell, session UI, preferences, and theme
  features/
    runs/             run list, detail, status, and Review Runs projections
    memory/           memory inspection and Memory Catalog projections
    workspace/        file browsing and editing used by runs and memory
    trajectory/       trajectory model and renderer
    viewer/           local trajectory viewer page
  shared/             browser-only infrastructure and small utilities
  styles/             ordered stylesheet sections
  main.tsx            browser entry point
server/               Node BFF
shared/               values imported by both browser and server
mock-api/             stateful mock API for development preview and local E2E
scripts/              command-line package checks and reports
test/                 browser and server tests
```

Feature domains must not import one another. Reusable browser capabilities live under `browser/features/` or `browser/shared/`, while package-level `shared/` is reserved for code that genuinely crosses the browser/server runtime boundary.

See [Mock API](mock-api/README.md) for development-server ownership, shared scenario data, and state lifetime.

The fixtures serve a few dozen runs at Review Runs' default page size and implement its cursor contract, so paging, the status filters, the detail timeline, and settled model-usage snapshots are all exercised without a backend. Every generated run is checked against the states the store can actually produce, so an unreachable combination fails data generation instead of appearing as plausible-looking demo data.

To develop against a running Review Runs, build and start the BFF in one terminal:

```bash
pnpm run build
REVIEW_RUNS_READ_TOKEN=local-read-token \
CONTROL_PLANE_UI_ACCESS_TOKEN=local-ui-token \
pnpm run server
```

Then start Vite in another terminal:

```bash
pnpm run dev
```

Vite proxies `/api` requests to the BFF at `http://127.0.0.1:8091`. The BFF connects to Review Runs at `http://127.0.0.1:8090` by default; set `REVIEW_RUNS_URL` when it runs elsewhere. Artifact downloads additionally require the S3 settings documented in [Local Integrated Deployment](../../docs/operations/LOCAL_INTEGRATED_DEPLOYMENT.md). AWS can use its default endpoint with `SEC_REVIEW_ARTIFACT_S3_ADDRESSING_STYLE=auto`; the local RustFS deployment supplies its endpoint and uses `path`.

The complete Compose deployment is available at `http://127.0.0.1:8091` by default.

The console supports continuously updated modern browsers. Keep your browser up to date; legacy browser versions are outside the support scope.

## Local checks

```bash
pnpm run lint
pnpm run format:check
pnpm run typecheck
pnpm run styles:report
pnpm test
pnpm run test:e2e
pnpm run build
```

Color and icon rules run as part of `pnpm test`. To run them separately or generate the informational style report:

- `pnpm test test/checks/color-rules.test.ts`: checks that custom colors exist in both themes, required text/background pairs remain readable, and the brand palette stays ordered from light to dark. Very similar neighboring shades are reported but do not fail CI.
- `pnpm test test/checks/icon-rules.test.ts`: requires browser icons to come from Tabler and use the shared `ICON_SIZE` scale.
- `pnpm run styles:report`: lists spacing, border-radius, and font-size values written directly in maintained CSS. This is an informational report and does not fail CI.

These checks read CSS and TSX files outside the test import graph. After editing theme CSS or application icons, explicitly run the relevant check above or the full `pnpm test`; incremental test selection alone may miss those edits.

### Test Coverage

- `pnpm test`: runs logic and API tests in Node and UI component tests in Chrome.
- `pnpm run test:logic`: runs logic and API tests. `pnpm run test:component` runs UI component tests in real Chrome with Vitest Browser Mode. During development, prefer a relevant test file, for example `pnpm test test/logic/api-error.test.ts`.
- `pnpm run typecheck`: checks browser and server source types and reports type-test results. CI uses this command. Use `pnpm run test:types` to view the type-test results separately.
- `pnpm run test:affected`: during development, reruns tests affected by source edits since their last recorded run. The first run establishes a baseline for all selected tests; append a file path to limit it, for example `pnpm run test:affected test/logic/api-error.test.ts`. This uses experimental dependency tracking. For contract, fixture, generated-file, environment, or configuration changes, explicitly run the relevant tests; finish with `pnpm test` and the other required checks.
- `pnpm run test:e2e`: runs desktop and mobile Chrome browser tests for layout, editor wrapping, scrolling, downloads, and other browser behavior, as well as accessibility and visual checks.

Test ownership follows the directories below. `test:logic` runs the Node tests in `logic/`, `server/`, and `checks/`.

| Directory under `test/` | Responsibility                                                                   |
| ----------------------- | -------------------------------------------------------------------------------- |
| `logic/`                | Pure browser and shared logic                                                    |
| `server/`               | BFF routes, upstream relay, storage and artifacts; server-only helpers stay here |
| `checks/`               | Styles, icons, import boundaries and development-fixture validation              |
| `types/`                | Compiler-only contracts                                                          |
| `components/`           | Real-browser component and React hook tests                                      |
| `e2e/`                  | Application user flows and visual baselines                                      |
| `browser-flows/`        | Existing reusable E2E flow functions                                             |
| `fixtures/`             | Test input assets                                                                |
| `support/`              | Helpers shared across test groups, including contract fixture loading            |

Component tests mount components with application CSS and use native browser interactions. Hook tests use the same browser project to exercise React lifecycle behavior. Playwright E2E covers application navigation and complete user flows. Module and API mocks remain local to tests that protect asynchronous ownership or error behavior.

<!-- doc-default: control-plane-ui.component-browser; source=apps/control-plane-ui/vitest.config.ts -->

Component tests require Chrome. Install it locally with `pnpm exec playwright install --with-deps chrome`, or set `CONTROL_PLANE_UI_CHROME_PATH` to an installed executable. CI uses the runner's preinstalled Chrome for both component tests and E2E. Component failure diagnostics are uploaded from `test-results/components/`. `pnpm test` and `pnpm run test:component` both include these browser tests.

<!-- doc-default: control-plane-ui.e2e-build; source=apps/control-plane-ui/test/e2e/global-setup.ts -->

Local browser tests build the frontend once into a temporary directory, then serve it with fresh mock API state for each test on a random port. Every local invocation, including a single-test run, performs a fresh production build; these E2E tests do not exercise Vite development mode. The temporary build is removed after the suite. Set `CONTROL_PLANE_UI_E2E_PORT` to use a fixed port when debugging.

The production smoke checks Viewer startup, styles, Markdown rendering, and Memory editor initialization against the shared production build. It skips external deployments.

<!-- doc-default: control-plane-ui.playwright-report; source=apps/control-plane-ui/playwright.config.ts -->

In CI, the Playwright HTML report includes only unexpected outcomes, flaky tests (including successful retries), and interrupted tests. Local runs retain the complete HTML report. Terminal progress remains visible in both modes. CI uploads the report, traces, and screenshots when the browser job fails.

### Test An External Deployment

Set `CONTROL_PLANE_UI_BASE_URL` to an already-running deployment. If sign-in is required, also set `CONTROL_PLANE_UI_ACCESS_TOKEN`.

External-deployment tests are read-only and use a single Playwright worker to reduce load on shared services.

### Accessibility And Visual Checks

Local browser tests use axe to check WCAG A/AA violations and check text contrast, keyboard focus, and disabled and loading control states.

Visual tests cover desktop and mobile viewports, light and dark themes, and error pages. Screenshots are compared with the committed baselines, allowing at most 0.1% of pixels to differ.

For an intentional UI change:

1. Inspect the new screenshots and confirm the changes are expected.
2. Run `pnpm run test:e2e:update-visuals`.
3. Commit the updated baseline images with the change.

## Server Configuration And Access Control

The production server requires `REVIEW_RUNS_READ_TOKEN` and `CONTROL_PLANE_UI_ACCESS_TOKEN`, which serve different purposes. The access token decides who may open the console: the browser exchanges it for an HTTP-only session cookie, and the token itself never reaches browser code or Vite variables. The backend uses the read token to call Review Runs query routes on the signed-in user's behalf, and it never leaves the server either. Because they are separate, a console account and a read key can be issued, rotated, and revoked independently. A read-only consumer such as a dashboard holds only the read token and has no console access.

<!-- doc-default: CONTROL_PLANE_UI_HOST; source=apps/control-plane-ui/server/main.ts -->

The production server binds to `127.0.0.1` by default. Set `CONTROL_PLANE_UI_HOST` only when a container network or reverse proxy must reach it. Browser sessions use independent random identifiers with a 12-hour server-side lifetime instead of deriving the cookie from the access token.

When an HTTPS reverse proxy terminates TLS, set `CONTROL_PLANE_UI_SECURE_COOKIES=true` so session and sign-out cookies carry the `Secure` attribute. Keep the plain HTTP listener unreachable from untrusted networks; the access token is submitted only to `/api/session`, but TLS remains the transport protection for that request.

The BFF also proxies execution archive downloads from private RustFS storage. It receives a dedicated `s3:GetObject` credential restricted to `sec-review/runs/*/artifacts/*`; the browser supplies only a run ID and never receives storage credentials or an object URI. Before responding to the browser, the BFF writes the object to a temporary file and verifies its size and SHA-256 digest against Review Runs metadata. Downloads are attachment-only, subject to a storage idle timeout, and protected by the same HTTP-only session.

## Memory Management

The server-side memory tree reader and builder implement the versioned [memory-tree profile](../../contracts/tar-zstd-artifact/profiles/memory-tree/README.md). This code is not included in the JavaScript files downloaded by the browser. The BFF is responsible for validation, digest calculation, and canonical object keys.

Set `MEMORY_CATALOG_URL` and `MEMORY_CATALOG_OPERATOR_TOKEN` to manage memory in the console: pause or resume automatic memory updates, edit the active memory tree, and restore an existing version.

The BFF accesses Catalog and object storage and verifies artifact size and SHA-256 digest before returning artifacts. The browser receives no storage URIs or credentials.

Editing and restoring leave automatic memory updates unchanged. If either operation fails, the dialog shows the error. Keep the editor open to preserve your draft. Unless there is a version conflict, you can retry the edit there.

<!-- doc-default: control-plane-ui.memory-recovery; source=apps/control-plane-ui/browser/features/memory/Memory.tsx -->

A version conflict disables submission in the open dialog. For an edit, copy your draft before closing the editor. Refresh the page, reopen the latest tree and reapply your changes. For a restore, close the dialog and select the version again after the list refreshes.

File creation rejects existing paths, and renaming a file to its current path leaves it unchanged. On narrow screens, version and observation lists keep identity and actions together, and selecting a graph node brings its details into view. Failed artifact previews can be retried without leaving the page.

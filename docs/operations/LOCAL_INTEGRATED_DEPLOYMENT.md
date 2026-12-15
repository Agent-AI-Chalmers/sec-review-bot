# Local Integrated Deployment

Language: English | [中文](LOCAL_INTEGRATED_DEPLOYMENT.zh.md)

This guide covers local deployment of the GitHub Integration, Review Runs, Execution Gateway, Temporal, object storage, and the host Execution, Memory Extraction, and Memory Maintenance Workers.

Use it to run the complete integrated path locally. For running agents directly without the HTTP Execution Gateway, or for debugging with `run-local-* --temporal`, see the [agents local running guide](../../agents/README.md).

For a standalone Memory development environment, see [Local Memory Development](LOCAL_MEMORY_DEVELOPMENT.md).

## Deployment Shape

![Local integrated deployment shape](../../assets/operations/local-integrated-deployment.svg)

`cloudflared` runs as a separately managed host service, outside Docker Compose.

Cloudflare Tunnel sends GitHub traffic to the integration service. Review Runs coordinates each review run, while Temporal dispatches review, memory extraction, and memory maintenance work to three independent worker pools. PostgreSQL stores control and catalog state, while RustFS stores run inputs, trajectories, memory versions, and artifacts.

Langfuse is independently deployed outside both Docker Compose and the host Worker boundary. Workers can export model-call records to it, and Review Runs reads those records to build model-usage snapshots; neither path blocks review execution or result publication.

Control Plane UI is a separately deployed console. Its same-origin server reads run state from Review Runs and proxies artifact downloads, so service and storage credentials remain outside browser code. See [Local GitHub Inbound Setup](LOCAL_GITHUB_INBOUND_SETUP.md) for public endpoint configuration.

Without the worker responsible for a task queue, tasks on that queue remain in Temporal waiting for execution.

Default local endpoints:

| Service               | URL                           |
| --------------------- | ----------------------------- |
| GitHub Integration    | `http://127.0.0.1:30000`      |
| Review Runs           | `http://127.0.0.1:8090`       |
| Control Plane UI      | `http://127.0.0.1:8091`       |
| Execution Gateway     | `http://127.0.0.1:8000`       |
| Memory Catalog Server | `http://127.0.0.1:8092`       |
| PostgreSQL            | `postgresql://127.0.0.1:5432` |
| Temporal gRPC         | `127.0.0.1:7233`              |
| Temporal Web UI       | `http://127.0.0.1:8233`       |
| RustFS API            | `http://127.0.0.1:9100`       |
| RustFS Console        | `http://127.0.0.1:9101`       |

Temporal is attached to a dedicated internal Compose network shared only with Execution Gateway. Its gRPC and Web UI ports are published on host loopback for the host workers and local operators.

## Prerequisites

### GitHub App Permission Settings

Required repository permissions:

- `Pull requests: Read and write`
- `Contents: Read and write`
- `Issues: Read and write`

Required webhook subscriptions:

- `Pull request`
- `Issues`
- `Issue comment`

Notes:

- `Metadata: Read-only` is a default GitHub App permission and does not need to be enabled manually.
- If you change App permissions, existing installations often need to approve the new permissions again.
- A common error when permissions are insufficient is `403 Resource not accessible by integration`.

### GitHub App Credentials

Download the private key from the GitHub App settings page. You can place it at the default path, `apps/github-integration/private-key.pem`.

Generate a secret in the GitHub App webhook settings and set `WEBHOOK_SECRET` in `apps/github-integration/.env` to the same value. The private key authenticates the GitHub App, while the webhook secret verifies incoming webhooks.

### GitHub App Webhook Configuration

To forward a public URL to the local GitHub Integration service, see [Local GitHub Inbound Setup](LOCAL_GITHUB_INBOUND_SETUP.md).

### Actions Secrets Configuration

Repository review is triggered through GitHub Actions: [`.github/workflows/sec-review-bot.yml`](../../.github/workflows/sec-review-bot.yml)

Configure this Actions secret in the target repository:

```bash
SEC_BOT_DISPATCH_URL=https://your-bot-dev.example.com/api/repository-review/dispatch
```

The repository review workflow authenticates to the App with GitHub Actions OIDC. The workflow must have `id-token: write`, and the OIDC audience is fixed to `sec-review-bot`.

## Deployment Configuration

For a new deployment, run the initializer from the repository root.

```bash
ops/init-local-deployment-config.sh
```

<!-- doc-default: deployment.config; source=ops/init-local-deployment-config.sh -->

The initializer creates the root `.env` for Compose, `apps/github-integration/.env`, `agents/config/model-providers.toml` and the worker files in `ops/systemd/` with mode `0600`. It refuses to overwrite existing files. Fill in the GitHub App identity, webhook secret, private key, model deployments and any external credentials such as Langfuse.

Local commands such as `run-local-*` read `agents/.env`. Compose and systemd workers do not load that file.

### 1. Compose `.env`

Compose-level defaults are documented in [compose.env.sample](../../compose.env.sample). This file controls how Compose starts containers, mounts local directories, and exposes ports.

<!-- doc-default: deployment.credentials; source=ops/init-local-deployment-config.sh -->

The initializer generates independent service tokens and PostgreSQL and RustFS passwords. It copies the Memory Catalog worker token and each storage credential to the workers that need them. Keep the operator token `AGENT_MEMORY_CATALOG_OPERATOR_TOKEN` in the root `.env` for Control Plane UI and Memory Catalog.

<!-- doc-default: deployment.state; source=compose.yaml -->

The integrated deployment uses `.agent-temporal-state`, `.agent-rustfs-state` and `.agent-postgres-state` by default. Compose supports `SEC_REVIEW_TEMPORAL_STATE_DIR`, `SEC_REVIEW_RUSTFS_STATE_DIR` and `SEC_REVIEW_POSTGRES_STATE_DIR` overrides for the separate Memory development environment.

RustFS credentials are assigned by storage responsibility:

- GitHub Integration writes input objects.
- Execution Worker reads inputs, writes execution archives, and reads the active memory version.
- Memory Extraction Worker and Memory Maintenance Worker share one storage credential to read execution archives and read/write memory versions and compressed memory-agent trajectories.
- The UI BFF reads stored execution archives for authenticated downloads.

### 2. GitHub Integration `.env`

GitHub Integration runtime settings are documented in [apps/github-integration/.env.sample](../../apps/github-integration/.env.sample). Minimum local configuration:

```bash
APP_ID=123456
WEBHOOK_SECRET=your_webhook_secret
PORT=30000
```

Compose injects the Execution API address and token only into Review Runs for initial submission, submission recovery, and terminal observation. The address currently resolves to the Execution Gateway service, but Review Runs is configured only in API terms. Compose injects the container private-key path, Review Runs address and token, and RustFS input storage configuration into the integration. PostgreSQL and execution credentials are not available to the integration. These values do not need to be repeated in `apps/github-integration/.env`.

Place the private key at `apps/github-integration/private-key.pem`. Compose mounts that host file into the container and overrides `PRIVATE_KEY_PATH`; the initialization command sets `PRIVATE_KEY_PATH` to the same file's absolute host path only so `apps/github-integration/.env` also works for direct, non-Compose startup.

### 3. Model Configuration

<!-- doc-default: MODEL_PROVIDERS_CONFIG_TOML; source=agents/src/sec_review_agents/llm/config.py -->

Edit `agents/config/model-providers.toml` using the [sample configuration](../../agents/config/model-providers.sample.toml). Keep the deployments you use, set their credentials and model limits, and bind each agent in `[agent_deployment_bindings]`. Workers read this file by default.

After changing model configuration or credentials, probe deployment availability:

```bash
cd agents
uv run sec-review-agents-check-llm-deployments
uv run sec-review-agents-check-llm-deployments --fail-fast
```

### 4. systemd Integrated Service Configuration

<!-- doc-default: systemd.execution; source=ops/systemd/sec-review-execution-worker@.service.in -->
<!-- doc-default: systemd.extraction; source=ops/systemd/sec-review-memory-extraction-worker@.service.in -->
<!-- doc-default: systemd.maintenance; source=ops/systemd/sec-review-memory-maintenance-worker.service.in -->

Edit the files in `ops/systemd/`. Each worker loads `workers.env` first and its role file second. Values in the role file take precedence. Use the shared file only for settings intended for all host workers. The units explicitly remove the other role's storage credentials and the Memory Catalog operator token before startup.

| Source file and sample                                                  | Settings                                                                                                        |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| [`workers.env`](../../ops/systemd/workers.env.sample)                   | Temporal connection, storage endpoint, Memory Catalog worker token, memory processing, diagnostics and Langfuse |
| [`execution-worker.env`](../../ops/systemd/execution-worker.env.sample) | Execution queue and concurrency, sandbox, memory consumption and execution storage credentials                  |
| [`memory-worker.env`](../../ops/systemd/memory-worker.env.sample)       | Extraction concurrency and storage credentials shared by extraction and maintenance                             |

<!-- doc-default: systemd.environment; source=ops/systemd/install.sh -->

The installer copies the worker files to `/etc/sec-review-bot/` with mode `0600`. It generates `compose.env` there with only the checkout path and the service user's UID and GID, and creates the local state directories for that user before Docker starts. Rerun the installer after moving the checkout or editing the worker files, then restart the target.

<!-- doc-default: worker.paths; source=agents/src/sec_review_agents/entrypoints/input_preparation.py -->

Workers start in the checkout root. Materialized inputs go to `.agent-run-inputs` and generated artifacts to `.agent-artifacts`. To change these paths or the model configuration file, set `SEC_REVIEW_AGENT_RUN_INPUT_ROOT`, `SEC_REVIEW_AGENT_ARTIFACT_ROOT` or `MODEL_PROVIDERS_CONFIG_TOML` to an absolute path in `workers.env`.

Core fields:

| Field                                                                      | Configuration                                                                                                                                                                    |
| -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TEMPORAL_ADDRESS`                                                         | Must use the host port exposed by `TEMPORAL_PORT` in the repository `.env`; the default is `127.0.0.1:7233`.                                                                     |
| `TEMPORAL_NAMESPACE`, `TEMPORAL_EXECUTION_TASK_QUEUE`                      | Must match the same-named values in the repository `.env`.                                                                                                                       |
| `AGENT_DOCKER_IMAGE`                                                       | Image used for Docker sandboxes; the default is a general-purpose image.                                                                                                         |
| `AGENT_SKILLS_ENABLED`                                                     | Materialize bundled skills for agents that declare them; defaults to `true`.                                                                                                     |
| `AGENT_JOERN_ENABLED`, `AGENT_PLAYWRIGHT_ENABLED`                          | Advertise the corresponding installed CLI to eligible agents; both default to `false`.                                                                                           |
| `AGENT_MCP_ENABLED`                                                        | Enable configured MCP integrations; defaults to `false`.                                                                                                                         |
| `AGENT_MEMORY_CONSUMPTION_ENABLED`                                         | Allow review agents to read curated memory; defaults to `true`.                                                                                                                  |
| `AGENT_MEMORY_PROCESSING_ENABLED`                                          | Allow trajectory extraction and memory maintenance; defaults to `true`.                                                                                                          |
| `SEC_REVIEW_ARTIFACT_S3_ENDPOINT`                                          | Optional custom S3-compatible endpoint. The local RustFS deployment uses `http://127.0.0.1:9100`; omit it to use the AWS endpoint selected from `AWS_REGION`.                    |
| `SEC_REVIEW_ARTIFACT_S3_ADDRESSING_STYLE`                                  | S3 request addressing: `auto`, `path`, or `virtual`. The local RustFS deployment uses `path`; external storage can use `auto` or `virtual` without changing artifact references. |
| `SEC_REVIEW_EXECUTION_S3_ACCESS_KEY`, `SEC_REVIEW_EXECUTION_S3_SECRET_KEY` | Execution Worker credential; it can read run inputs, write execution archives, and read active memory versions.                                                                  |
| `SEC_REVIEW_MEMORY_S3_ACCESS_KEY`, `SEC_REVIEW_MEMORY_S3_SECRET_KEY`       | Shared storage credential for both memory workers; it can read execution archives and read/write memory versions and compressed memory-agent trajectories.                       |
| `AGENT_MEMORY_CATALOG_URL`                                                 | Memory Catalog coordination API; the Compose default is `http://127.0.0.1:8092`.                                                                                                 |
| `AGENT_MEMORY_CATALOG_TOKEN`                                               | Worker credential for extraction and automatic maintenance; it grants no direct PostgreSQL access.                                                                               |

#### Artifacts And Storage Credentials

- Execution Worker publishes the authoritative archive to `runs/*/artifacts/*` before the workflow succeeds.
- Execution Gateway only validates and forwards the immutable reference. It holds no object-storage credentials and mounts no Worker artifact directories.
- Agent sandboxes receive no workload storage credentials.

#### Memory Catalog And Memory Storage

Memory Catalog Server is a separate TypeScript service, not part of Review Runs.

- **Database isolation.** Compose runs one PostgreSQL instance with separate `sec_review_review_runs` and `sec_review_memory_catalog` databases and login roles. Each service receives only its own database URL.
- **Stored state.** Memory Catalog stores extraction records and their optional observations, memory-tree version history, and the active version pointer. Each version also records its source and globally unique operation ID; learning and reorganization versions include a maintainer trajectory reference.
- **Execution and commits.** Temporal runs extraction and the singleton maintenance workflow; PostgreSQL stores catalog state and checks compare-and-swap conditions at commit. Host Workers call Memory Catalog with `AGENT_MEMORY_CATALOG_TOKEN`.
- **Object storage.** Memory-tree versions and memory-agent trajectories remain immutable objects in RustFS. Workers materialize them into invocation-scoped temporary worktrees; agent sandboxes see only the resulting filesystem mounts.

#### Control Plane UI Memory Management

Compose gives Control Plane UI `MEMORY_CATALOG_URL` and `MEMORY_CATALOG_OPERATOR_TOKEN`.

- Authenticated browser sessions inspect and manage memory through the BFF without receiving Catalog or object-storage credentials.
- The UI storage identity can read run artifacts, memory trees, and memory trajectories, but creates immutable objects only under `memory/trees/*`.
- Editing or restoring does not change memory-tree automation state. Operators can pause automatic version commits independently; manual edits and restores remain available while paused.
- Unreferenced memory objects are not cleaned up automatically.

#### PostgreSQL Initialization And Reinstallation

PostgreSQL initialization scripts run only when `.agent-postgres-state` is empty. After adopting or changing database names:

1. Stop the deployment.
2. Remove `.agent-postgres-state`.
3. Start Compose again.

**This deletes existing Review Runs and Memory Catalog data.**

Most local deployments can keep the defaults. Rerun the installer after moving the checkout. Add or change the following variables as needed.

#### Langfuse Tracing

[Langfuse](https://langfuse.com/docs) is optional for reviews. To enable both tracing and model-usage statistics, create a project in [Langfuse Cloud](https://cloud.langfuse.com) or a [self-hosted deployment](https://langfuse.com/self-hosting). Configure all three variables for the same project in both files.

<!-- doc-default: worker.langfuse; source=ops/systemd/workers.env.sample -->
<!-- doc-default: review-runs.langfuse; source=compose.yaml -->

- Host workers use `ops/systemd/workers.env` to export model calls.
- Review Runs uses the repository-root `.env` to read those calls. Leaving all three values empty there disables statistics.

```bash
LANGFUSE_PUBLIC_KEY=your_public_key
LANGFUSE_SECRET_KEY=your_secret_key
LANGFUSE_BASE_URL=https://cloud.langfuse.com
```

For self-hosted Langfuse, use a URL reachable from each process. The Review Runs container has its own `localhost`. Rerun the installer and restart the stack to apply changes to a running deployment.

#### Runtime Diagnostics

Set shared diagnostics in `ops/systemd/workers.env`.

```bash
AGENT_LOG_LEVEL=INFO
AGENT_MODEL_TURN_DIAGNOSTICS=1
AGENT_GRAPH_MAX_STEPS=24
AGENT_GRAPH_RECURSION_BUFFER=8
```

#### Repository Workflow Concurrency

Set repository review limits in `ops/systemd/execution-worker.env`.

```bash
AGENT_DISCOVERY_MAX_CONCURRENCY=1
AGENT_CASE_PROCESSING_MAX_CONCURRENCY=1
```

Concurrency values limit only the number of tasks in progress, not TPM/RPM rates. Quota pressure also depends on tokens per request, request frequency, and retry behavior.

#### Docker Sandbox

Docker is required for normal system operation.

<!-- doc-default: worker.sandbox; source=agents/src/sec_review_agents/filesystem/docker_runtime.py -->
<!-- doc-default: worker.external-tools; source=agents/src/sec_review_agents/external_tools/resolver.py -->
<!-- doc-default: AGENT_MCP_ENABLED; source=agents/src/sec_review_agents/features.py -->

The default sandbox uses a general-purpose image. Optional CLI prompts and MCP integrations are disabled by default.

```bash
# ops/systemd/execution-worker.env
AGENT_SANDBOX_BACKEND=docker
AGENT_DOCKER_IMAGE=mcr.microsoft.com/devcontainers/universal:6-noble
AGENT_DOCKER_NETWORK_MODE=none

# ops/systemd/workers.env
AGENT_JOERN_ENABLED=false
AGENT_PLAYWRIGHT_ENABLED=false
AGENT_MCP_ENABLED=false
```

Build the workspace tools image to use Joern and Playwright. Set the image in `execution-worker.env` and enable the CLI prompts in `workers.env`.

```bash
docker build -f agents/docker/workspace-tools.Dockerfile -t sec-review-bot-workspace:tools agents
```

```bash
# ops/systemd/execution-worker.env
AGENT_DOCKER_IMAGE=sec-review-bot-workspace:tools

# ops/systemd/workers.env
AGENT_JOERN_ENABLED=true
AGENT_PLAYWRIGHT_ENABLED=true
```

The same image supports CodeGraph and Playwright MCP integrations. Enable them separately in `workers.env` when needed.

```bash
AGENT_MCP_ENABLED=true
```

CodeGraph runs inside the sandbox, so it needs a backend that can execute commands: install `codegraph` in the workspace tools image and set `AGENT_MCP_ENABLED=true`. CodeGraph tools are attached only to stages that explicitly opt in and expose a writable `/workspace`.

### Integrated Deployment Paths

With the sample configuration, the integrated deployment stores runtime data in these repository-level paths:

| Path                    | Owner       | Purpose                                                                                                                            |
| ----------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `.agent-rustfs-state`   | RustFS      | Persistent object storage for run inputs, execution archives, memory-tree versions, memory-agent trajectories, and other artifacts |
| `.agent-run-inputs`     | Host worker | Materialized input for active runs; never included in published execution archives                                                 |
| `.agent-artifacts`      | Host worker | Agent artifacts and workflow output for each task                                                                                  |
| `.agent-postgres-state` | PostgreSQL  | Review Runs run state and Memory Catalog coordination state                                                                        |
| `.agent-temporal-state` | Temporal    | Workflow history and pending task state                                                                                            |

## Run The Deployment

### Integrated Service

Install the agents project, build all required images, and confirm that the current user can access Docker:

```bash
cd agents
uv sync --frozen --no-dev
cd ..
docker info
docker compose --profile app build
```

Review the worker files in `ops/systemd/` and install the systemd units. Pass the regular host user that runs Compose and the workers.

```bash
sudo ops/systemd/install.sh "$USER"
```

Start the complete integrated service and enable it at boot:

```bash
sudo systemctl enable --now sec-review-bot.target
```

> This command waits for the Compose startup health gate and normally takes tens of seconds. Follow progress from another terminal with `sudo journalctl -u sec-review-bot-compose-stack.service -f`.

`sec-review-bot.target` is the single systemd entry point for the complete deployment. It groups `sec-review-bot-compose-stack.service` with `sec-review-execution-worker@1.service`, `sec-review-memory-extraction-worker@1.service`, and the singleton `sec-review-memory-maintenance-worker.service` so they can be managed together.

The control plane includes GitHub Integration, Execution Gateway, and Temporal.

Startup and runtime failures are supervised differently, which affects how you diagnose a run:

- **Startup.** The unit waits for the Compose health gate before systemd starts dependent workers. A service that never becomes healthy, or a one-shot init service like `rustfs-init` that fails, therefore fails the start without exposing a partially ready stack to workers. The failed attempt is cleaned up before systemd performs a bounded retry; after the retry limit, the unit stays failed until an operator intervenes.
- **Runtime.** A crashing service restarts on its own, up to a bounded number of attempts, without affecting the rest of the stack, PostgreSQL in particular. Once a service exhausts its attempts it stays stopped, and **the unit still reports `active (running)`**, because the process keeping the journal fed follows logs rather than supervising health.

For routine lifecycle operations, use only the target:

```bash
sudo systemctl start sec-review-bot.target
sudo systemctl stop sec-review-bot.target
sudo systemctl restart sec-review-bot.target
```

Temporal development-server state is stored under `.agent-temporal-state`, so these routine lifecycle operations preserve workflow history and pending tasks. Stopping removes the Compose containers and network (`docker compose down`); every start creates them again, so a container can never outlive the network it was created on. All state lives in the repository-local bind mounts.

Inspect the deployment status and logs:

```bash
sudo systemctl status sec-review-bot.target
sudo systemctl status sec-review-bot-compose-stack.service
sudo systemctl status sec-review-execution-worker@1.service
sudo systemctl status sec-review-memory-extraction-worker@1.service
sudo systemctl status sec-review-memory-maintenance-worker.service
sudo journalctl \
  -u sec-review-bot-compose-stack.service \
  -u sec-review-execution-worker@1.service \
  -u sec-review-memory-extraction-worker@1.service \
  -u sec-review-memory-maintenance-worker.service \
  -f
```

`systemctl status` reports on the Compose process and the worker, not on the containers. A unit can be `active (running)` while a service has stopped, so also run `docker compose --profile app ps --all`.

Read the result as:

- `exited` on a long-running service means it stopped. It either exited cleanly, which the configured restart policy does not retry, or it used up its restart attempts. The journal and the exit status say which.
- `unhealthy` means the container is running but its health command fails; Compose reported this at startup, and at runtime it does not restart the container.
- A service absent even with `--all` means Compose never created it, usually because a dependency it waits on (`condition: service_healthy` or `service_completed_successfully`) never satisfied.

If the unit stopped after repeated startup failures, fixing the cause is not enough on its own: systemd remembers the failure and refuses to start it again. Clear that record first:

```bash
sudo systemctl reset-failed sec-review-bot-compose-stack.service
sudo systemctl start sec-review-bot.target
```

Disable automatic startup and stop the complete service immediately:

```bash
sudo systemctl disable --now sec-review-bot.target
```

If an upgrade changes the format of prepared review inputs in Temporal, pause new submissions and let active reviews finish before replacing all Execution Workers together. A worker can replay a pending review only if it can decode the inputs stored in its workflow history.

After changing code, rebuild the images and restart the complete service:

```bash
docker compose --profile app build
sudo systemctl restart sec-review-bot.target
```

After changing installation files under `ops/systemd`, run the installer again before restarting the service.

Check Execution Gateway:

```bash
curl -sS http://127.0.0.1:8000/healthz
```

Check whether Review Runs can safely accept coordination requests:

```bash
curl -sS http://127.0.0.1:8090/readyz
```

`/healthz` is process liveness only. `/readyz` returns `503` when PostgreSQL, its connection pool, or a schema ledger whose complete version set does not match this application is unavailable; it intentionally does not include the Execution API or GitHub reachability.

### Component-Level Operations

For troubleshooting or updating one component, restart the control plane or any worker separately:

```bash
sudo systemctl restart sec-review-bot-compose-stack.service
sudo systemctl restart sec-review-execution-worker@1.service
sudo systemctl restart sec-review-memory-extraction-worker@1.service
sudo systemctl restart sec-review-memory-maintenance-worker.service
```

For development, you can bypass systemd and run the Compose stack in the foreground:

```bash
docker compose --profile app up --build
```

This command does not start any host worker.

### Worker Concurrency

<!-- doc-default: TEMPORAL_EXECUTION_MAX_CONCURRENT_ACTIVITIES; source=agents/src/sec_review_agents/entrypoints/execution_worker/main.py -->
<!-- doc-default: TEMPORAL_MEMORY_EXTRACTION_MAX_CONCURRENT_ACTIVITIES; source=agents/src/sec_review_agents/entrypoints/memory_extraction_worker/main.py -->
<!-- doc-default: TEMPORAL_MEMORY_MAINTENANCE_MAX_CONCURRENT_ACTIVITIES; source=agents/src/sec_review_agents/entrypoints/memory_maintenance_worker/main.py -->

| Setting                                                 | Worker                    | Per-process activity concurrency limit                               |
| ------------------------------------------------------- | ------------------------- | -------------------------------------------------------------------- |
| `TEMPORAL_EXECUTION_MAX_CONCURRENT_ACTIVITIES`          | Execution Worker          | Defaults to `2`, limiting concurrent review activities.              |
| `TEMPORAL_MEMORY_EXTRACTION_MAX_CONCURRENT_ACTIVITIES`  | Memory Extraction Worker  | Defaults to `4`, independently limiting extraction activities.       |
| `TEMPORAL_MEMORY_MAINTENANCE_MAX_CONCURRENT_ACTIVITIES` | Memory Maintenance Worker | Fixed at `1`; its unit is not a template and must not be scaled out. |

Each review activity may create a sandbox and make multiple model calls, so a single-node deployment should start with the conservative default.

The systemd templates scale the Execution and Memory Extraction pools independently:

```bash
sudo systemctl enable --now sec-review-execution-worker@2.service
sudo systemctl enable --now sec-review-execution-worker@3.service
sudo systemctl enable --now sec-review-memory-extraction-worker@2.service
sudo systemctl enable --now sec-review-memory-extraction-worker@3.service
```

Temporal distributes tasks among instances that share a task queue. Keep at least one process in each pool. Add Execution Workers when review work queues and Memory Extraction Workers when extraction work queues; the two scalable pools need not use the same instance count or machine specification. Maintenance remains one process with one activity slot; its fixed workflow ID, schedule overlap policy, and Catalog compare-and-swap boundary provide the durable singleton guarantees.

## Cleanup

The installer creates the repository-local bind-mount roots and assigns them to the configured service user. Run the installer after changing the service user or deployment checkout:

```bash
sudo ops/systemd/install.sh "$USER"
```

Files inside the PostgreSQL, Temporal, and RustFS state directories retain the service-specific ownership required by their containers.

The PostgreSQL coordination store and Temporal state describe the same active runs. Do not delete `.agent-temporal-state` while retaining PostgreSQL records that still need polling or publication. To reset run execution and publication state, stop the complete service and remove both state directories together:

```bash
sudo systemctl stop sec-review-bot.target
sudo rm -rf .agent-temporal-state .agent-postgres-state
sudo systemctl start sec-review-bot.target
```

This permanently deletes workflow history, pending tasks, polling state, and publication state. The input materials uploaded to RustFS before execution and the archive produced afterward currently have no automatic retention period; their corresponding local files are also retained indefinitely by default for recovery, replay, and diagnostics. The deployment does not configure lifecycle expiration, so the operator must monitor disk usage. They can be removed manually after confirming that no retained run needs them:

```bash
sudo rm -rf .agent-rustfs-state .agent-run-inputs .agent-artifacts
```

### Backup and recovery

RustFS state and PostgreSQL state are independent data sets. Back up `.agent-rustfs-state` and `.agent-postgres-state` together with the deployment configuration, but store passwords and access keys in the secret manager rather than in the backup archive. A recovery must restore RustFS first, run the RustFS initializer to reconcile the bucket and policies, and then restore PostgreSQL so run records can resolve their stored artifact references. The initializer is safe to run repeatedly; it does not replace existing objects.

## Proxies

The GitHub Integration image build and Git workspace fetches use separate network settings. For Compose, set these variables in the repository `.env`; for non-Compose startup, set runtime variables in the GitHub Integration `.env`.

### pnpm And npm Registries

<!-- doc-default: node-workspace.package-manager; source=package.json -->

Node service builds copy pnpm from the official `ghcr.io/pnpm/pnpm:12-alpine` image. pnpm selects the project version declared in the root `package.json#packageManager`. Docker needs access to GHCR; pnpm uses the npm registry selected by `NPM_CONFIG_REGISTRY`.

pnpm uses `https://registry.npmjs.org` by default for project dependencies. If that endpoint is unavailable or unreliable, select a reachable npm registry:

```bash
NPM_CONFIG_REGISTRY=https://registry.npmmirror.com
```

This variable is passed only to pnpm during the image build; it does not change where Docker pulls the pnpm base image. After changing it, rebuild the Node service images with `docker compose --profile app build`.

### Git Fetch

GitHub Integration uses `git fetch` to retrieve the target commit while preparing a review input bundle. If the container cannot connect directly to GitHub, configure the host HTTP proxy only for these fetches:

```bash
GITHUB_INTEGRATION_GIT_HTTP_PROXY=http://host.docker.internal:7897
```

Compose maps `host.docker.internal` to the host. The proxy must listen on an address reachable from Docker containers instead of loopback only. This variable does not change the network path used by the GitHub API, Execution Gateway, worker, or sandboxes.

When running GitHub Integration without Compose, use an address reachable by the host process instead, for example:

```bash
GITHUB_INTEGRATION_GIT_HTTP_PROXY=http://127.0.0.1:7897
```

<!-- doc-default: GITHUB_INTEGRATION_GIT_TIMEOUT_MS; source=apps/github-integration/src/artifacts/git-workspace.ts -->

Each git and snapshot command has a `GITHUB_INTEGRATION_GIT_TIMEOUT_MS` timeout (default `600000`, i.e. 10 minutes) so a hung remote cannot stall input preparation indefinitely. Raise it for repositories whose cold clone legitimately takes longer.

## Why The Deployment Looks Like This

Two runtimes carry this deployment: Compose runs the coordinating services, while systemd manages host review-execution, memory-extraction, and memory-maintenance processes. Which runtime hosts each component follows from what that component does, and it also decides where supervision ends.

### The workers run on the host

Execution Worker uses the Docker daemon to create sandboxes that run code from the reviewed repository. This deployment runs the worker manager on the host under systemd for startup dependencies, logs, and restart handling. Memory Extraction and Memory Maintenance Workers have separate systemd units and do not create Docker sandboxes.

The trusted manager and the sandbox running repository code are separate boundaries. Docker daemon access belongs to the manager.

Temporal retains execution history while a worker is unavailable. Whether work can resume depends on task timeouts and retry policies.

### The coordinating services run in Compose

Compose manages PostgreSQL, Temporal, object storage, GitHub Integration, Review Runs, Execution Gateway, Memory Catalog, and Control Plane UI. Its configuration describes images, startup dependencies, networks, and persistent directories; host workers connect to those services at configured addresses.

### The same shape appears elsewhere

Separating the runner process from the environment executing job code is also common in CI systems:

- [GitHub self-hosted runners](https://docs.github.com/en/actions/reference/runners/self-hosted-runners) receive jobs from GitHub Actions and can execute jobs in configured containers.
- [Gitea act runner](https://docs.gitea.com/1.26/usage/actions/act-runner/) supports Docker job containers as well as execution directly in the runner environment.
- [GitLab Runner with the Docker executor](https://docs.gitlab.com/runner/executors/docker/) creates containers to execute jobs; the Runner process itself can run on the host or [in a container](https://docs.gitlab.com/runner/install/docker/).

These runners can run as host services and use Docker to create job containers. This project uses that deployment shape: systemd runs Execution Worker on the host, and Execution Worker uses Docker to create review sandboxes.

### What this costs

The control plane and workers share a machine, but failures appear differently: systemd marks a failed worker unit as failed, while the stack unit may still show `active (running)` after an individual Compose service exhausts its restarts and stops. The unit's foreground process follows logs; the current log-forwarding process does not exit when an individual container stops, so one service failure does not automatically become a whole-stack failure.

To detect failures after startup, check the individual containers rather than relying only on the systemd unit state. See the status checks above for the commands. Closing that gap inside Compose would need a supervisor that reads expected service states, and distinguishes long-running services from one-time initialization jobs. That trade has not been worth making for a local deployment where the operator is already at the machine. It would be the first thing to revisit if this deployment ever has to run unattended.

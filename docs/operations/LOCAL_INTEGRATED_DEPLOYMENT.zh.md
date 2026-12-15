# 本地集成部署

语言：[English](LOCAL_INTEGRATED_DEPLOYMENT.md) | 中文

本文为 [LOCAL_INTEGRATED_DEPLOYMENT.md](LOCAL_INTEGRATED_DEPLOYMENT.md) 的中文译文；如有差异，以英文版为准。

这是 GitHub Integration、Review Runs、Execution Gateway、Temporal、对象存储以及宿主机 Execution Worker、Memory Extraction Worker 和 Memory Maintenance Worker 的本地部署说明。

如果你要在本地跑完整集成链路，读本文。不经过 HTTP Execution Gateway、直接在本地运行 Agent，或使用 `run-local-* --temporal` 调试时，见 [agents](../../agents/README.zh.md)。

本地 Memory 开发环境见[本地 Memory 开发](LOCAL_MEMORY_DEVELOPMENT.zh.md)。

## 部署结构

![本地集成部署结构](../../assets/operations/local-integrated-deployment.zh.svg)

`cloudflared` 作为单独管理的宿主机服务运行，不由 Docker Compose 管理。

Cloudflare Tunnel 将 GitHub 流量转发到 GitHub Integration。Review Runs 协调每个 review run；Temporal 把 review、memory extraction 和 memory maintenance 工作分发给三个独立的 worker pool。PostgreSQL 保存控制和 catalog 状态，RustFS 保存运行输入、trajectory、memory version 和 artifact。

图中的 Langfuse 独立部署，位于 Docker Compose 和宿主机 Worker 边界之外。Worker 可以向其导出模型调用记录，Review Runs 再读取这些记录，生成模型用量快照；这两条链路都不会阻塞审查执行或结果发布。

Control Plane UI 是独立部署的控制台。它的同源服务端从 Review Runs 读取运行状态并代理 artifact 下载，因此服务凭据和存储凭据都不会进入浏览器代码。公网 endpoint 的配置见[本地 GitHub 入站设置](LOCAL_GITHUB_INBOUND_SETUP.zh.md)。

负责某条 task queue 的 worker 不存在时，该队列中的任务会停留在 Temporal 中等待执行。

默认本地端口：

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

Temporal 接入只与 Execution Gateway 共享的专用 Compose internal network。gRPC 与 Web UI 端口发布在宿主 loopback，供宿主 Worker 和本地 operator 使用。

## 前提

### GitHub App 权限设置

需要的 repository permissions：

- `Pull requests: Read and write`
- `Contents: Read and write`
- `Issues: Read and write`

需要订阅的 webhook：

- `Pull request`
- `Issues`
- `Issue comment`

补充：

- `Metadata: Read-only` 是 GitHub App 默认权限，不需要手动额外开启。
- 如果修改了 App 权限，已有 installation 往往需要重新批准权限。
- 权限不够时，常见报错是 `403 Resource not accessible by integration`。

### GitHub App 凭据

从 GitHub App 设置页面下载私钥，可以放在默认位置 `apps/github-integration/private-key.pem`。

在 GitHub App 的 webhook 设置中生成一个 secret，并把相同的值写入 `apps/github-integration/.env` 的 `WEBHOOK_SECRET`。私钥用于 GitHub App 身份认证，webhook secret 用于校验收到的 webhook。

### GitHub App webhook 配置

如果要把公网 URL 转发到本地 GitHub Integration，见 [本地 GitHub 入站设置](LOCAL_GITHUB_INBOUND_SETUP.zh.md)。

### Actions secrets 配置

仓库级 review 通过 GitHub Actions 触发：[`.github/workflows/sec-review-bot.yml`](../../.github/workflows/sec-review-bot.yml)

目标仓库需要配置 Actions secrets：

```bash
SEC_BOT_DISPATCH_URL=https://your-bot-dev.example.com/api/repository-review/dispatch
```

Repository review workflow 使用 GitHub Actions OIDC 向 App 鉴权。workflow 必须配置 `id-token: write`，OIDC audience 固定为 `sec-review-bot`。

## 部署配置

首次部署时，在仓库根目录运行初始化脚本。

```bash
ops/init-local-deployment-config.sh
```

<!-- doc-default: deployment.config; source=ops/init-local-deployment-config.sh -->

初始化脚本为 Compose 创建根目录 `.env`，同时创建 `apps/github-integration/.env`、`agents/config/model-providers.toml` 和 `ops/systemd/` 下的 Worker 配置文件。所有文件的权限均为 `0600`，脚本不会覆盖已有文件。随后请填写 GitHub App 身份、Webhook 密钥、私钥、模型部署以及 Langfuse 等外部服务的凭据。

`run-local-*` 等本地命令会读取 `agents/.env`。Compose 和 systemd 启动的 Worker 不会自动加载这个文件。

### 1. Compose `.env`

Compose 层默认值在 [compose.env.sample](../../compose.env.sample)。这个文件只管 Compose 怎么启动容器、挂载哪些本地目录、暴露哪些端口。

<!-- doc-default: deployment.credentials; source=ops/init-local-deployment-config.sh -->

初始化脚本为各服务生成独立的 token 以及 PostgreSQL 和 RustFS 密码，并将 Memory Catalog 的 Worker token 和各角色的存储凭据写入对应的 Worker 配置。请将 operator token `AGENT_MEMORY_CATALOG_OPERATOR_TOKEN` 仅放在根目录 `.env`，供 Control Plane UI 和 Memory Catalog 使用。

<!-- doc-default: deployment.state; source=compose.yaml -->

集成部署默认使用 `.agent-temporal-state`、`.agent-rustfs-state` 和 `.agent-postgres-state`。Compose 支持通过 `SEC_REVIEW_TEMPORAL_STATE_DIR`、`SEC_REVIEW_RUSTFS_STATE_DIR` 和 `SEC_REVIEW_POSTGRES_STATE_DIR` 为独立的 Memory 开发环境指定其他路径。

RustFS 按存储职责分配凭据：

- GitHub Integration 写入输入对象。
- Execution Worker 读取输入对象、写入执行归档，并读取当前启用的记忆版本。
- Memory Extraction Worker 和 Memory Maintenance Worker 共用一套存储凭据，用于读取执行归档，以及读写记忆版本和压缩后的 memory-agent 执行轨迹。
- UI BFF 读取已保存的执行归档，供经过认证的用户下载。

### 2. GitHub Integration `.env`

GitHub Integration 运行配置见 [apps/github-integration/.env.sample](../../apps/github-integration/.env.sample)。本地最小配置：

```bash
APP_ID=123456
WEBHOOK_SECRET=your_webhook_secret
PORT=30000
```

Compose 只把 Execution API 地址和 token 注入 Review Runs，用于初次提交、提交恢复和终态观察。该地址当前解析到 Execution Gateway 服务，但 Review Runs 的配置只使用 API 术语。Integration 只接收容器内私钥路径、Review Runs 地址和 token，以及 RustFS input storage 配置，不持有 PostgreSQL 或 execution 凭据。这些值不需要在 `apps/github-integration/.env` 中重复配置。

将私钥放在 `apps/github-integration/private-key.pem`。Compose 会把这个宿主机文件挂载到容器中并覆盖 `PRIVATE_KEY_PATH`；初始化命令同时把 `PRIVATE_KEY_PATH` 设置为该文件在宿主机上的绝对路径，仅用于让 `apps/github-integration/.env` 也能支持非 Compose 直接启动。

### 3. 模型配置

<!-- doc-default: MODEL_PROVIDERS_CONFIG_TOML; source=agents/src/sec_review_agents/llm/config.py -->

参照[示例配置](../../agents/config/model-providers.sample.toml) 编辑 `agents/config/model-providers.toml`。保留需要的模型部署，填写凭据和模型的 token 上限，并在 `[agent_deployment_bindings]` 中为每个 Agent 绑定部署。Worker 默认读取该文件。

修改模型配置或凭据后，可以探测 deployment 可用性：

```bash
cd agents
uv run sec-review-agents-check-llm-deployments
uv run sec-review-agents-check-llm-deployments --fail-fast
```

### 4. systemd 集成服务配置

<!-- doc-default: systemd.execution; source=ops/systemd/sec-review-execution-worker@.service.in -->
<!-- doc-default: systemd.extraction; source=ops/systemd/sec-review-memory-extraction-worker@.service.in -->
<!-- doc-default: systemd.maintenance; source=ops/systemd/sec-review-memory-maintenance-worker.service.in -->

请编辑 `ops/systemd/` 下的配置文件。每个 Worker 先加载 `workers.env`，再加载对应角色的配置文件。同名配置以后者为准。共享文件只放所有宿主机 Worker 都需要的设置。启动进程前，systemd 会移除另一角色的存储凭据和 Memory Catalog 的 operator token。

| 源文件及示例                                                            | 配置内容                                                                          |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| [`workers.env`](../../ops/systemd/workers.env.sample)                   | Temporal 连接、S3 endpoint、Memory Catalog Worker token、记忆处理、诊断、Langfuse |
| [`execution-worker.env`](../../ops/systemd/execution-worker.env.sample) | 执行队列与并发、沙箱、记忆读取以及执行角色的存储凭据                              |
| [`memory-worker.env`](../../ops/systemd/memory-worker.env.sample)       | 记忆提取并发，以及提取和维护共用的存储凭据                                        |

<!-- doc-default: systemd.environment; source=ops/systemd/install.sh -->

安装脚本将 Worker 配置文件以 `0600` 权限复制到 `/etc/sec-review-bot/`，并在此生成 `compose.env`，其中只包含仓库路径和服务用户的 UID、GID。脚本会在 Docker 启动前为该用户创建本地状态目录。移动仓库或修改 Worker 配置后，请重新运行安装脚本并重启服务。

<!-- doc-default: worker.paths; source=agents/src/sec_review_agents/entrypoints/input_preparation.py -->

Worker 从仓库根目录启动，默认将输入解包到 `.agent-run-inputs`，将产物写入 `.agent-artifacts`。如需更改这些路径或模型配置文件的位置，请在 `workers.env` 中将 `SEC_REVIEW_AGENT_RUN_INPUT_ROOT`、`SEC_REVIEW_AGENT_ARTIFACT_ROOT` 或 `MODEL_PROVIDERS_CONFIG_TOML` 设为绝对路径。

核心字段：

| Field                                                                      | 如何配置                                                                                                                                         |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `TEMPORAL_ADDRESS`                                                         | 必须使用根目录 `.env` 中 `TEMPORAL_PORT` 暴露的宿主机端口；默认是 `127.0.0.1:7233`。                                                             |
| `TEMPORAL_NAMESPACE`、`TEMPORAL_EXECUTION_TASK_QUEUE`                      | 必须与根目录 `.env` 中的同名值一致。                                                                                                             |
| `AGENT_DOCKER_IMAGE`                                                       | Docker sandbox 使用的镜像；默认使用通用镜像。                                                                                                    |
| `AGENT_SKILLS_ENABLED`                                                     | 为声明了 bundled skills 的 agent 物化对应 skills；默认是 `true`。                                                                                |
| `AGENT_JOERN_ENABLED`、`AGENT_PLAYWRIGHT_ENABLED`                          | 向适用的 agent 提示镜像中已安装的相应 CLI；两者默认均为 `false`。                                                                                |
| `AGENT_MCP_ENABLED`                                                        | 启用已配置的 MCP 集成；默认是 `false`。                                                                                                          |
| `AGENT_MEMORY_CONSUMPTION_ENABLED`                                         | 允许 review agent 读取整理后的 memory；默认是 `true`。                                                                                           |
| `AGENT_MEMORY_PROCESSING_ENABLED`                                          | 允许 trajectory extraction 和 memory maintenance；默认是 `true`。                                                                                |
| `SEC_REVIEW_ARTIFACT_S3_ENDPOINT`                                          | 可选的自定义 S3-compatible endpoint。本地 RustFS 部署使用 `http://127.0.0.1:9100`；使用由 `AWS_REGION` 选择的 AWS endpoint 时省略该项。          |
| `SEC_REVIEW_ARTIFACT_S3_ADDRESSING_STYLE`                                  | S3 请求寻址方式：`auto`、`path` 或 `virtual`。本地 RustFS 部署使用 `path`；外部存储可以使用 `auto` 或 `virtual`，无需改变 artifact reference。   |
| `SEC_REVIEW_EXECUTION_S3_ACCESS_KEY`、`SEC_REVIEW_EXECUTION_S3_SECRET_KEY` | Execution Worker 凭据；可读取 run input、写入执行归档，并读取 active memory version。                                                            |
| `SEC_REVIEW_MEMORY_S3_ACCESS_KEY`、`SEC_REVIEW_MEMORY_S3_SECRET_KEY`       | Memory Extraction Worker 和 Memory Maintenance Worker 共用的存储凭据；可读取执行归档，并读写 memory version 和压缩后的 memory-agent trajectory。 |
| `AGENT_MEMORY_CATALOG_URL`                                                 | Memory Catalog 协调状态 API；Compose 默认是 `http://127.0.0.1:8092`。                                                                            |
| `AGENT_MEMORY_CATALOG_TOKEN`                                               | Extraction 和自动 maintenance 使用的 worker 凭据；不提供 PostgreSQL 直连权限。                                                                   |

#### 产物与存储凭据

- Execution Worker 在 workflow 成功前，将权威归档发布到 `runs/*/artifacts/*`。
- Execution Gateway 只校验并转发不可变引用，不持有对象存储凭据，也不挂载 Worker 产物目录。
- Agent sandbox 不会收到 workload storage 凭据。

#### Memory Catalog 与记忆存储

Memory Catalog Server 是独立 TypeScript 服务，不属于 Review Runs。

- **数据库隔离。** Compose 运行一个 PostgreSQL 实例，其中有独立的 `sec_review_review_runs` 和 `sec_review_memory_catalog` database 与 login role。每个服务只接收自己的 database URL。
- **保存的状态。** Memory Catalog 保存 extraction records 及其可选 observations、memory-tree version history 和 active version pointer。每个 version 还记录 source 和全局唯一的 operation ID；learning 和 reorganization 版本包含 maintainer trajectory reference。
- **执行与提交。** Temporal 负责 extraction 执行和单例 maintenance workflow；PostgreSQL 保存 catalog 状态，并在提交时检查 compare-and-swap 条件。宿主 Worker 使用 `AGENT_MEMORY_CATALOG_TOKEN` 调用 Memory Catalog。
- **对象存储。** memory-tree versions 和 memory-agent trajectories 作为不可变对象保存在 RustFS 中。Worker 将对象物化到每次调用的临时 worktree，Agent sandbox 只看到最终的文件系统挂载。

#### Control Plane UI 的记忆管理

Compose 向 Control Plane UI 提供 `MEMORY_CATALOG_URL` 和 `MEMORY_CATALOG_OPERATOR_TOKEN`。

- 经过认证的 browser session 通过 BFF 查看和管理 memory，不会获得 Catalog 或对象存储凭据。
- UI storage identity 可以读取 run 产物、memory tree 和 memory trajectory，但只能在 `memory/trees/*` 下创建不可变对象。
- 编辑或恢复不会改变记忆树自动更新状态。operator 可以独立暂停自动版本提交；暂停期间仍可人工编辑或恢复版本。
- 系统不自动清理未引用的 memory object。

#### PostgreSQL 初始化与重新安装

PostgreSQL 初始化脚本只在 `.agent-postgres-state` 为空时执行。采用或修改 database 名称后：

1. 停止部署。
2. 删除 `.agent-postgres-state`。
3. 重新启动 Compose。

**此操作会删除已有的 Review Runs 和 Memory Catalog 数据。**

大多数本地部署可以保留默认值。移动 checkout 后，重新运行安装脚本。以下变量按需添加或修改。

#### Langfuse tracing

审查可以在未配置 [Langfuse](https://langfuse.com/docs) 的情况下运行。要同时启用调用追踪和模型用量统计，请在 [Langfuse Cloud](https://cloud.langfuse.com) 或[自托管的 Langfuse](https://langfuse.com/self-hosting) 中创建项目，并在以下两个文件中为同一项目配置全部三个变量。

<!-- doc-default: worker.langfuse; source=ops/systemd/workers.env.sample -->
<!-- doc-default: review-runs.langfuse; source=compose.yaml -->

- 宿主机上的 Worker 使用 `ops/systemd/workers.env` 中的配置上报模型调用记录。
- Review Runs 使用仓库根目录 `.env` 中的配置读取这些记录。如果这里的三项都留空，用量统计就不会启用。

```bash
LANGFUSE_PUBLIC_KEY=your_public_key
LANGFUSE_SECRET_KEY=your_secret_key
LANGFUSE_BASE_URL=https://cloud.langfuse.com
```

自托管 Langfuse 时，请分别填写各进程能访问的地址。Review Runs 容器里的 `localhost` 指向容器自身。要让已运行的部署应用新配置，请重新运行安装脚本并重启整套服务。

#### Runtime diagnostics

在 `ops/systemd/workers.env` 中设置共享的诊断选项。

```bash
AGENT_LOG_LEVEL=INFO
AGENT_MODEL_TURN_DIAGNOSTICS=1
AGENT_GRAPH_MAX_STEPS=24
AGENT_GRAPH_RECURSION_BUFFER=8
```

#### Repository workflow 并发

在 `ops/systemd/execution-worker.env` 中设置仓库审查的并发上限。

```bash
AGENT_DISCOVERY_MAX_CONCURRENCY=1
AGENT_CASE_PROCESSING_MAX_CONCURRENCY=1
```

并发值只限制同时推进的任务数，不等同于 TPM/RPM 限流；是否触发配额还取决于单次请求的 token 数量、请求频率和重试行为。

#### Docker sandbox

系统正常运行需要 Docker。

<!-- doc-default: worker.sandbox; source=agents/src/sec_review_agents/filesystem/docker_runtime.py -->
<!-- doc-default: worker.external-tools; source=agents/src/sec_review_agents/external_tools/resolver.py -->
<!-- doc-default: AGENT_MCP_ENABLED; source=agents/src/sec_review_agents/features.py -->

沙箱默认使用通用镜像，并关闭可选的 CLI 工具提示词和 MCP 集成。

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

如需使用 Joern 和 Playwright，请构建工具镜像，在 `execution-worker.env` 中指定镜像，并在 `workers.env` 中启用对应的 CLI 工具提示词。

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

同一镜像也支持 CodeGraph 和 Playwright MCP 集成。需要时在 `workers.env` 中单独启用。

```bash
AGENT_MCP_ENABLED=true
```

CodeGraph 在 sandbox 内运行，因此需要一个能执行命令的 backend：把 `codegraph` 装进 workspace tools 镜像，并设置 `AGENT_MCP_ENABLED=true`。CodeGraph tools 只会挂到显式 opt in、并且暴露可写 `/workspace` 的阶段。

### 集成部署路径

使用 sample 配置时，集成部署默认把运行数据写入以下仓库级路径：

| Path                    | Owner         | Purpose                                                                                               |
| ----------------------- | ------------- | ----------------------------------------------------------------------------------------------------- |
| `.agent-rustfs-state`   | RustFS        | run inputs、执行归档、memory-tree versions、memory-agent trajectories 及其他 artifacts 的持久对象存储 |
| `.agent-run-inputs`     | 宿主机 Worker | 活跃运行所需的本地输入；不会进入对外发布的执行归档                                                    |
| `.agent-artifacts`      | 宿主机 Worker | 每次运行的 agent 产物和 workflow 输出                                                                 |
| `.agent-postgres-state` | PostgreSQL    | Review Runs run 状态与 Memory Catalog 协调状态                                                        |
| `.agent-temporal-state` | Temporal      | workflow history 和待处理 task state                                                                  |

## 运行部署

### 集成服务

先安装 agents 项目，构建所有需要的镜像，并确认当前用户可以访问 Docker：

```bash
cd agents
uv sync --frozen --no-dev
cd ..
docker info
docker compose --profile app build
```

检查 `ops/systemd/` 下的 Worker 配置后，安装 systemd unit。参数指定运行 Compose 和 Worker 的普通宿主机用户。

```bash
sudo ops/systemd/install.sh "$USER"
```

启动完整集成服务，并配置为随系统启动：

```bash
sudo systemctl enable --now sec-review-bot.target
```

> 此命令会等待 Compose 启动健康门控，通常需要几十秒。可在另一个终端运行 `sudo journalctl -u sec-review-bot-compose-stack.service -f` 查看进度。

`sec-review-bot.target` 是整套部署统一的 systemd 入口。它把 `sec-review-bot-compose-stack.service`、`sec-review-execution-worker@1.service`、`sec-review-memory-extraction-worker@1.service` 和单例 `sec-review-memory-maintenance-worker.service` 组合起来统一管理。

控制平面包括 GitHub Integration、Execution Gateway 和 Temporal。

启动期失败和运行期失败的监督方式不同，排查时这个区别很关键：

- **启动期。** unit 会等待 Compose 健康门控通过，systemd 随后才启动依赖它的 worker。某个服务始终无法变为健康、或某个一次性 init 服务（如 `rustfs-init`）失败时，本次启动会失败，尚未就绪的 stack 不会暴露给 worker。失败的尝试会先被清理，再由 systemd 进行有上限的重试；达到上限后 unit 保持 failed，直到运维介入。
- **运行期。** 崩溃的服务会自行重启，重启次数有上限，且不影响栈内其余服务（尤其是 PostgreSQL）。某个服务用尽重启次数后就会停在停止状态，而 **unit 仍显示 `active (running)`**，因为维持日志转发的进程只负责跟随日志，并不监督健康状态。

日常启停和重启只操作 target：

```bash
sudo systemctl start sec-review-bot.target
sudo systemctl stop sec-review-bot.target
sudo systemctl restart sec-review-bot.target
```

Temporal development server 的状态保存在 `.agent-temporal-state` 下，因此上述日常启停和重启会保留 workflow history 与待处理任务。停止会移除 Compose 容器与网络（`docker compose down`），每次启动重新创建，因此容器不可能比它创建时所在的网络活得更久；所有状态都保存在仓库本地的 bind mount 中。

查看整体状态和日志：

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

`systemctl status` 反映的是 Compose 进程和 worker 的状态，不是容器的状态。某个服务可能已经停止而 unit 仍显示 `active (running)`，所以还要单独运行 `docker compose --profile app ps --all`。

结果这样读：

- 长驻服务显示 `exited`，表示它已经停止。可能是正常退出（当前配置的重启策略不会重启它），也可能是用尽了重启次数；是哪种要看 journal 和退出状态。
- 显示 `unhealthy`，表示容器还在运行但健康检查命令失败；启动期 Compose 会因此报错，运行期则不会重启该容器。
- 即使加了 `--all` 某个服务仍不在列表里，表示 Compose 从未创建它，通常是因为它等待的依赖（`condition: service_healthy` 或 `service_completed_successfully`）始终没有满足。

如果 unit 因反复启动失败而停止，仅修好原因还不够：systemd 记着这次失败，会拒绝再次启动。先清除该记录：

```bash
sudo systemctl reset-failed sec-review-bot-compose-stack.service
sudo systemctl start sec-review-bot.target
```

取消随系统启动并立即停止完整服务：

```bash
sudo systemctl disable --now sec-review-bot.target
```

如果升级会改变 Temporal 中已准备好的审查输入格式，请暂停提交新任务，等现有审查完成后再统一更新所有 Execution Worker。Worker 必须能解码工作流历史中保存的输入，才能重放未完成的审查。

修改代码后，重新构建镜像，再重启完整服务：

```bash
docker compose --profile app build
sudo systemctl restart sec-review-bot.target
```

修改 `ops/systemd` 下的安装文件后，先重新运行安装脚本，再重启服务。

验证 Execution Gateway：

```bash
curl -sS http://127.0.0.1:8000/healthz
```

验证 Review Runs 是否可以安全接收协调请求：

```bash
curl -sS http://127.0.0.1:8090/readyz
```

`/healthz` 仅表示进程存活。PostgreSQL、连接池或完整版本集合与本应用不一致的 schema ledger 不可用时，`/readyz` 返回 `503`；它有意不包含 Execution API 或 GitHub 的可达性。

### 组件级操作

排障或只更新一个组件时，可以分别重启控制平面或任一个 Worker：

```bash
sudo systemctl restart sec-review-bot-compose-stack.service
sudo systemctl restart sec-review-execution-worker@1.service
sudo systemctl restart sec-review-memory-extraction-worker@1.service
sudo systemctl restart sec-review-memory-maintenance-worker.service
```

开发调试时，也可以绕过 systemd，在前台启动 Compose stack：

```bash
docker compose --profile app up --build
```

这个命令不会启动任何宿主机 Worker。

### Worker 并发

<!-- doc-default: TEMPORAL_EXECUTION_MAX_CONCURRENT_ACTIVITIES; source=agents/src/sec_review_agents/entrypoints/execution_worker/main.py -->
<!-- doc-default: TEMPORAL_MEMORY_EXTRACTION_MAX_CONCURRENT_ACTIVITIES; source=agents/src/sec_review_agents/entrypoints/memory_extraction_worker/main.py -->
<!-- doc-default: TEMPORAL_MEMORY_MAINTENANCE_MAX_CONCURRENT_ACTIVITIES; source=agents/src/sec_review_agents/entrypoints/memory_maintenance_worker/main.py -->

| 配置项                                                  | 对应 Worker               | 每个进程的 activity 并发上限                    |
| ------------------------------------------------------- | ------------------------- | ----------------------------------------------- |
| `TEMPORAL_EXECUTION_MAX_CONCURRENT_ACTIVITIES`          | Execution Worker          | 默认 `2`，限制同时执行的 review activity 数量。 |
| `TEMPORAL_MEMORY_EXTRACTION_MAX_CONCURRENT_ACTIVITIES`  | Memory Extraction Worker  | 默认 `4`，独立限制提取 activity 数量。          |
| `TEMPORAL_MEMORY_MAINTENANCE_MAX_CONCURRENT_ACTIVITIES` | Memory Maintenance Worker | 固定为 `1`；unit 不是 template，不应扩容。      |

每个 review activity 都可能创建 sandbox 并发出多次模型请求，因此单机部署应从默认的保守值开始。

两套 systemd template 可以分别扩展 Execution 和 Memory Extraction worker pool：

```bash
sudo systemctl enable --now sec-review-execution-worker@2.service
sudo systemctl enable --now sec-review-execution-worker@3.service
sudo systemctl enable --now sec-review-memory-extraction-worker@2.service
sudo systemctl enable --now sec-review-memory-extraction-worker@3.service
```

Temporal 会在共用同一 task queue 的实例之间分配任务。每个 worker pool 至少保留一个进程；review 工作排队时增加 Execution Worker，extraction 工作排队时增加 Memory Extraction Worker。两个可扩容 pool 不必使用相同的实例数量或机器规格。Maintenance 始终只有一个进程和一个 activity slot；固定 workflow ID、schedule overlap policy 与 Catalog compare-and-swap 边界共同提供持久的单例保证。

## 清理

安装脚本会创建仓库内的 bind-mount 根目录，并将其 ownership 设置为配置的 service user。更换 service user 或部署 checkout 后，运行安装脚本：

```bash
sudo ops/systemd/install.sh "$USER"
```

PostgreSQL、Temporal 和 RustFS 状态目录内的文件保留各自容器所需的 ownership。

PostgreSQL 协调状态与 Temporal 状态描述的是同一批活跃 run。不要在保留仍需轮询或发布的 PostgreSQL 记录时单独删除 `.agent-temporal-state`。重置 run 执行与发布状态时，应先停止完整服务，再同时删除两个状态目录：

```bash
sudo systemctl stop sec-review-bot.target
sudo rm -rf .agent-temporal-state .agent-postgres-state
sudo systemctl start sec-review-bot.target
```

该操作会永久删除 workflow history、待处理任务、轮询状态和发布状态。运行前上传到 RustFS 的输入材料和执行后生成的归档当前没有自动保留期限；本地工作目录中的相应文件也一样默认无限期保留，用于恢复、重放和诊断。部署不会配置生命周期过期规则，因此磁盘用量由运维人员监控。确认没有仍需保留的 run 依赖它们后，才可以手动清理：

```bash
sudo rm -rf .agent-rustfs-state .agent-run-inputs .agent-artifacts
```

### 备份与恢复

RustFS 状态和 PostgreSQL 状态是两套独立数据。应将 `.agent-rustfs-state`、`.agent-postgres-state` 与部署配置一起备份，但不要把密码和 access key 写入备份包，应交由 secret manager 单独保存。恢复时先恢复 RustFS，再运行 RustFS 初始化器重新核对 bucket 和策略，最后恢复 PostgreSQL，这样 run 记录中的对象引用才有对应的存储内容。初始化器可以重复运行，不会覆盖已有对象。

## 代理

GitHub Integration 的镜像构建和 Git workspace 拉取使用不同的网络配置。Compose 部署在根目录 `.env` 中设置这些变量；非 Compose 启动时，在 GitHub Integration 的 `.env` 中设置运行时变量。

### pnpm 与 npm registry

<!-- doc-default: node-workspace.package-manager; source=package.json -->

Node 服务构建从官方 `ghcr.io/pnpm/pnpm:12-alpine` 镜像复制 pnpm。pnpm 根据根 `package.json#packageManager` 选择项目版本。Docker 需要能访问 GHCR；pnpm 使用 `NPM_CONFIG_REGISTRY` 选择的 npm registry。

pnpm 默认从 `https://registry.npmjs.org` 下载项目依赖。该地址不可用或速度不稳定时，可以改用可达的 npm registry：

```bash
NPM_CONFIG_REGISTRY=https://registry.npmmirror.com
```

这个变量只在镜像构建阶段传给 pnpm，不会改变 Docker 拉取 pnpm 基础镜像的位置。修改后使用 `docker compose --profile app build` 重新构建 Node 服务镜像。

### Git fetch

GitHub Integration 在准备 review input bundle 时通过 `git fetch` 拉取目标 commit。如果容器无法直接连接 GitHub，可以只为这些 fetch 配置宿主机 HTTP 代理：

```bash
GITHUB_INTEGRATION_GIT_HTTP_PROXY=http://host.docker.internal:7897
```

Compose 会把 `host.docker.internal` 映射到宿主机。代理必须监听 Docker 容器可访问的地址，而不是只监听 `127.0.0.1`。这个变量不会改变 GitHub API、Execution Gateway、worker 或 sandbox 的网络路径。

非 Compose 启动 GitHub Integration 时，可以改用宿主机进程能够访问的地址，例如：

```bash
GITHUB_INTEGRATION_GIT_HTTP_PROXY=http://127.0.0.1:7897
```

<!-- doc-default: GITHUB_INTEGRATION_GIT_TIMEOUT_MS; source=apps/github-integration/src/artifacts/git-workspace.ts -->

每条 git 命令和快照命令都受 `GITHUB_INTEGRATION_GIT_TIMEOUT_MS` 约束（默认 `600000`，即 10 分钟），避免远端挂起时无限拖住输入准备。若仓库的冷克隆确实更慢，可以提高该值。

## 为何这样部署

这套部署由两个运行时承担：Compose 跑协调服务，systemd 管理宿主机上的审查执行、记忆提取和记忆维护进程。哪个组件由哪个运行时承载，取决于该组件要做什么，这也决定了监督能覆盖到哪里。

### Worker 跑在宿主机上

Execution Worker 通过 Docker 守护进程创建沙箱，在沙箱内运行被审查仓库的代码。本项目将 Worker 管理进程放在宿主机，由 systemd 管理启动依赖、日志和重启；Memory Extraction Worker 与 Memory Maintenance Worker 也使用各自的 systemd unit，但不会创建 Docker 沙箱。

管理进程与执行仓库代码的沙箱是不同的边界。访问 Docker 守护进程的权限属于受信任管理进程。

Worker 暂时不可用时，Temporal 仍保留执行历史；后续能否继续执行，取决于任务的超时和重试配置。

### 协调服务跑在 Compose 里

PostgreSQL、Temporal、对象存储、GitHub Integration、Review Runs、Execution Gateway、Memory Catalog 和 Control Plane UI 由 Compose 管理。Compose 集中描述镜像、启动依赖、网络和持久化目录；宿主机 Worker 通过配置的地址访问这些服务。

### 同样的形态在别处也存在

CI 系统中也常见 runner 进程与执行任务代码的环境分开的做法：

- [GitHub self-hosted runner](https://docs.github.com/en/actions/reference/runners/self-hosted-runners) 从 GitHub Actions 接收任务，可以在配置的容器中执行 job。
- [Gitea act runner](https://docs.gitea.com/1.26/usage/actions/act-runner/) 支持用 Docker 容器执行 job，也支持直接在 runner 所在环境执行。
- [使用 Docker executor 的 GitLab Runner](https://docs.gitlab.com/runner/executors/docker/) 创建容器执行 job；Runner 进程本身既可以在宿主机上运行，也可以[在容器中运行](https://docs.gitlab.com/runner/install/docker/)。

这些系统的 runner 可以作为宿主机服务运行，再通过 Docker 创建任务容器。本项目也采用这种部署方式：Execution Worker 由 systemd 在宿主机上运行，并通过 Docker 创建审查沙箱。

### 这样做的代价

本项目的控制平面与 Worker 部署在同一台机器上，但两者呈现故障的方式不同：Worker 失败时，systemd 会将其 unit 标记为失败；Compose 中某个服务用尽重启次数并停止后，整体 unit 仍可能显示 `active (running)`。unit 的前台进程只负责跟随日志；当前日志转发进程不会因为某个容器停止而退出，因此单个服务失败不会自动变为整栈失败。

因此，服务启动后是否发生故障，需要检查各个容器，不能只看 systemd unit 的状态。具体命令见上文的状态检查说明。若要在 Compose 内部补上这个缺口，需要一个读取期望服务状态的监督器，并区分长驻服务与一次性初始化任务。对本地部署而言，运维人员本来就在机器前，这笔取舍并不划算。如果这套部署将来需要无人值守地运行，它会是第一个需要重新评估的地方。

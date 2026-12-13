<div align="center">

<img src="assets/sec-review-bot-mascot-400.png" alt="Sec Review Bot logo" width="200">

# Sec Review Bot

一个面向 GitHub issues、pull requests 和仓库级扫描的实验性安全审查 bot。

[![CI](https://github.com/Agent-AI-Chalmers/sec-review-bot/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Agent-AI-Chalmers/sec-review-bot/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

[![Python](https://img.shields.io/badge/Python-3.14-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![Node.js](https://img.shields.io/badge/Node.js-26_LTS-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![ECMAScript](https://img.shields.io/badge/ECMAScript-ES2025-4C78A8?logo=javascript&logoColor=white)](https://tc39.es/ecma262/2025/)

[English](README.md) · 中文

[架构](docs/architecture/SYSTEM_ARCHITECTURE.zh.md) · [文档](docs/README.zh.md) · [部署](docs/operations/LOCAL_INTEGRATED_DEPLOYMENT.zh.md) · [贡献指南](CONTRIBUTING.zh.md)

</div>

Sec Review Bot 支持使用 AI Agent 执行代码库安全审计，覆盖 issue、pull request、全仓扫描和增量扫描等安全审查任务。

本项目仍处于实验阶段，主要用于本地开发、集成测试和 workflow 研究。内部 package layout 和 agent workflow 仍可能调整。

Agent 的最终表现很大程度取决于底层 LLM 的代码理解、推理和补丁生成能力，也取决于输入质量和工具 / 运行时环境。

## 能力

| 能力                | 行为                                                                                                                                              |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Issue review        | 核查 Issue 报告、分析问题及其影响，再根据证据决定是否尝试修复，并独立验证分析结论和修复结果；有可交付补丁且指定 `--open-pr` 时，可创建 draft PR。 |
| Pull request review | 审查 PR 变更，并可发布 review suggestions。                                                                                                       |
| Repository review   | 对仓库执行全仓或增量扫描，并进行问题发现、筛选、逐项处理和交付规划。                                                                              |

GitHub 触发条件和命令见 [github-integration](apps/github-integration/README.zh.md#触发)。

### 运行结果示例

仓库审查会发布摘要，并在有符合发布条件的补丁时创建 draft PR：

<p align="center">
  <img src="assets/screenshots/repository-review-summary.png" alt="Repository review summary" width="720">
</p>

Draft PR 会包含修改文件、case 详情、analyzer / verifier 输出和补丁覆盖情况：

<p align="center">
  <img src="assets/screenshots/repository-delivery-pr.png" alt="Repository review delivery PR" width="720">
</p>

## 快速开始

按你的目标选择入口：

- **在本地运行一次审查**：按 [agents](agents/README.zh.md#安装激活环境) 安装并激活 Python 环境，完成 [LLM 配置](agents/README.zh.md#llm-配置)，再运行[本地审查命令](agents/README.zh.md#本地运行)。审查代码需要 Docker 和可用的模型配置，无需部署 GitHub 集成。
- **接入 GitHub**：按 [LOCAL_INTEGRATED_DEPLOYMENT](docs/operations/LOCAL_INTEGRATED_DEPLOYMENT.zh.md) 准备 GitHub App、模型和服务配置，再启动集成服务。需要将 GitHub 请求转发到本机时，参阅 [LOCAL_GITHUB_INBOUND_SETUP](docs/operations/LOCAL_GITHUB_INBOUND_SETUP.zh.md)。

## 架构概览

GitHub Integration 接收来自 GitHub 的审查请求，并将审查结果发布回 GitHub；Review Runs 保存任务状态并协调输入准备、执行和发布；Execution Gateway 将执行请求提交给 Temporal，由 Execution Worker 运行审查工作流。Memory Extraction Worker 和 Memory Maintenance Worker 负责提取与维护审查经验，Memory Catalog 记录经验提取结果，管理记忆树的修订历史和当前生效版本，Control Plane UI 提供运维界面。

![Sec Review Bot 运行拓扑](assets/architecture/runtime-topology.zh.svg)

组件职责与数据流见 [SYSTEM_ARCHITECTURE](docs/architecture/SYSTEM_ARCHITECTURE.zh.md)。

## 运行技术栈

<!-- doc-default: review-runs.http; source=services/review-runs/package.json -->
<!-- doc-default: control-plane-ui.stack; source=apps/control-plane-ui/package.json -->
<!-- doc-default: agents.runtime; source=agents/pyproject.toml -->
<!-- doc-default: agents.graph; source=agents/src/sec_review_agents/runtime/agent_runtime_graph.py -->
<!-- doc-default: agents.sandbox; source=agents/src/sec_review_agents/filesystem/backend_selection.py -->
<!-- doc-default: deployment.compose; source=compose.yaml -->
<!-- doc-default: deployment.systemd; source=ops/systemd/install.sh -->

| 组件            | 技术与用途                                                                                                                                                                                                                                                                              |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 服务端          | [TypeScript](https://www.typescriptlang.org/) 服务运行在 [Node.js](https://nodejs.org/) 上。Review Runs、Execution Gateway 和 Memory Catalog 通过 [Fastify](https://fastify.dev/) 提供 HTTP API。                                                                                       |
| 控制台          | Control Plane UI 使用 [React](https://react.dev/) 和 [Mantine](https://mantine.dev/) 构建界面，通过 [Vite](https://vitejs.dev/) 打包前端资源。                                                                                                                                          |
| Worker 与 Agent | Worker 使用 [Python](https://www.python.org/)。项目通过 [LangChain](https://www.langchain.com/) 组装 Agent，使用自定义中间件和部分 [deepagents](https://github.com/langchain-ai/deepagents) 组件。[LangGraph](https://langchain-ai.github.io/langgraph/) 负责执行模型与工具的调用循环。 |
| 工作流执行      | [Temporal](https://temporal.io/) 调度工作流和活动，向 Worker 分发任务，并管理重试和超时。                                                                                                                                                                                               |
| 存储            | [PostgreSQL](https://www.postgresql.org/) 保存协调状态。兼容 S3 的对象存储保存输入和产物，本地使用 [RustFS](https://github.com/rustfs/rustfs)。                                                                                                                                         |
| 可观测性        | 独立部署的 [Langfuse](https://langfuse.com/) 提供模型调用追踪和用量统计。核心审查流程可以在未配置 Langfuse 时运行。                                                                                                                                                                     |
| 执行隔离        | Execution Worker 在 [Docker](https://www.docker.com/) 沙箱中执行 Shell 命令。                                                                                                                                                                                                           |
| 本地部署        | [Docker Compose](https://docs.docker.com/compose/) 启动服务，[systemd](https://systemd.io/) 单元管理 Compose 服务栈和宿主机上的 Worker。                                                                                                                                                |

## 开发与文档

安装、配置和开发命令由各包的 README 维护：

| 目标                    | 入口                                           |
| ----------------------- | ---------------------------------------------- |
| 修改 Agent 或审查工作流 | [agents](agents/README.zh.md#开发者导航)       |
| 开发服务或控制台        | [文档地图](docs/README.zh.md)及对应包的 README |
| 修改契约或生成产物      | [contracts](contracts/README.zh.md)            |
| 提交贡献                | [CONTRIBUTING](CONTRIBUTING.zh.md)             |

## 论文

本项目是以下硕士论文的配套代码仓库：

**Agentic AI Framework for Web Vulnerability Detection, Mitigation and Patching**  
Liu Xuanhao 和 Xie Jiangzhao，Chalmers University of Technology，2026。

[论文记录](https://hdl.handle.net/20.500.12380/311951)

```bibtex
@mastersthesis{liu2026agentic,
  title = {Agentic AI Framework for Web Vulnerability Detection, Mitigation and Patching},
  author = {Liu, Xuanhao and Xie, Jiangzhao},
  school = {Chalmers University of Technology},
  year = {2026},
  url = {https://hdl.handle.net/20.500.12380/311951}
}
```

<div align="center">

<img src="assets/sec-review-bot-mascot-400.png" alt="Sec Review Bot logo" width="200">

# Sec Review Bot

An experimental security review bot for GitHub issues, pull requests, and repository scans.

[![CI](https://github.com/Agent-AI-Chalmers/sec-review-bot/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Agent-AI-Chalmers/sec-review-bot/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](LICENSE)

[![Python](https://img.shields.io/badge/Python-3.14-3776AB?logo=python&logoColor=white)](https://www.python.org/)
[![Node.js](https://img.shields.io/badge/Node.js-26_LTS-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![ECMAScript](https://img.shields.io/badge/ECMAScript-ES2025-4C78A8?logo=javascript&logoColor=white)](https://tc39.es/ecma262/2025/)

English · [中文](README.zh.md)

[Architecture](docs/architecture/SYSTEM_ARCHITECTURE.md) · [Documentation](docs/README.md) · [Deployment](docs/operations/LOCAL_INTEGRATED_DEPLOYMENT.md) · [Contributing](CONTRIBUTING.md)

</div>

Sec Review Bot uses AI agents to audit codebases and handle security-review tasks for issues, pull requests, full-repository scans, and incremental scans.

This project is experimental and intended for local development, integration testing, and workflow research. Internal package layout and agent workflows may still change.

The agent's final behavior depends heavily on the underlying LLM's code understanding, reasoning, and patch-generation ability, as well as input quality and the tool/runtime environment.

## Capabilities

| Capability          | What happens                                                                                                                                                                                                                                                |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Issue review        | Investigates issue reports, analyzes the problem and its impact, decides from evidence whether to attempt a repair, and independently verifies the analysis and repair outcome; a ready patch can be published as a draft PR when `--open-pr` is specified. |
| Pull request review | Reviews PR changes and can publish review suggestions.                                                                                                                                                                                                      |
| Repository review   | Runs full-repository or incremental scans with discovery, triage, case processing, and delivery planning.                                                                                                                                                   |

For GitHub triggers and commands, see [github-integration](apps/github-integration/README.md#triggers).

### What It Looks Like

Repository review publishes a summary and creates draft PRs when publishable patches are available:

<p align="center">
  <img src="assets/screenshots/repository-review-summary.png" alt="Repository review summary" width="720">
</p>

A draft PR includes modified files, case details, analyzer / verifier output, and patch coverage:

<p align="center">
  <img src="assets/screenshots/repository-delivery-pr.png" alt="Repository review delivery PR" width="720">
</p>

## Quick Start

Choose an entry point for your goal:

- **Run a review locally**: follow [agents](agents/README.md#install-and-activate-the-environment) to install and activate the Python environment, complete [LLM setup](agents/README.md#llm-setup), then run the [local review commands](agents/README.md#local-runs). Reviewing code requires Docker and a configured model; no GitHub Integration deployment is needed.
- **Connect to GitHub**: follow [LOCAL_INTEGRATED_DEPLOYMENT](docs/operations/LOCAL_INTEGRATED_DEPLOYMENT.md) to prepare the GitHub App, model, and service configuration, then start the integrated service. To forward GitHub requests to your machine, see [LOCAL_GITHUB_INBOUND_SETUP](docs/operations/LOCAL_GITHUB_INBOUND_SETUP.md).

## Architecture Overview

GitHub Integration receives review requests from GitHub and publishes review results back to GitHub. Review Runs persists task state and coordinates input preparation, execution, and publication. Execution Gateway submits execution requests to Temporal, and Execution Worker runs the review workflows. Memory Extraction Worker and Memory Maintenance Worker extract and maintain review experience, Memory Catalog records extraction results and manages memory-tree version history and the active version, and Control Plane UI provides the operator interface.

![Sec Review Bot runtime topology](assets/architecture/runtime-topology.svg)

See [SYSTEM_ARCHITECTURE](docs/architecture/SYSTEM_ARCHITECTURE.md) for component responsibilities and data flow.

## Runtime Stack

<!-- doc-default: review-runs.http; source=services/review-runs/package.json -->
<!-- doc-default: control-plane-ui.stack; source=apps/control-plane-ui/package.json -->
<!-- doc-default: agents.runtime; source=agents/pyproject.toml -->
<!-- doc-default: agents.graph; source=agents/src/sec_review_agents/runtime/agent_runtime_graph.py -->
<!-- doc-default: agents.sandbox; source=agents/src/sec_review_agents/filesystem/backend_selection.py -->
<!-- doc-default: deployment.compose; source=compose.yaml -->
<!-- doc-default: deployment.systemd; source=ops/systemd/install.sh -->

| Component          | Technology and role                                                                                                                                                                                                                                                                                       |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Services           | The [TypeScript](https://www.typescriptlang.org/) services run on [Node.js](https://nodejs.org/). Review Runs, Execution Gateway and Memory Catalog expose HTTP APIs through [Fastify](https://fastify.dev/).                                                                                             |
| Console            | Control Plane UI uses [React](https://react.dev/) and [Mantine](https://mantine.dev/). [Vite](https://vitejs.dev/) builds the frontend.                                                                                                                                                                   |
| Workers and agents | Workers run on [Python](https://www.python.org/). [LangChain](https://www.langchain.com/) builds the agents with custom middleware and selected [deepagents](https://github.com/langchain-ai/deepagents) components. [LangGraph](https://langchain-ai.github.io/langgraph/) runs the model and tool loop. |
| Workflow execution | [Temporal](https://temporal.io/) schedules workflows and activities, dispatches work to workers and manages retries and timeouts.                                                                                                                                                                         |
| Storage            | [PostgreSQL](https://www.postgresql.org/) stores coordination state. S3-compatible object storage holds inputs and artifacts. The local stack uses [RustFS](https://github.com/rustfs/rustfs).                                                                                                            |
| Observability      | A separately deployed [Langfuse](https://langfuse.com/) instance provides model-call traces and usage statistics. Core reviews can run without it.                                                                                                                                                        |
| Isolation          | Execution Worker runs shell commands in [Docker](https://www.docker.com/) sandboxes.                                                                                                                                                                                                                      |
| Local deployment   | [Docker Compose](https://docs.docker.com/compose/) starts the services. The [systemd](https://systemd.io/) units manage the Compose stack and host workers.                                                                                                                                               |

## Development And Documentation

Package READMEs maintain installation, configuration, and development commands:

| Goal                                    | Start here                                                          |
| --------------------------------------- | ------------------------------------------------------------------- |
| Change agents or review workflows       | [agents](agents/README.md#developer-navigation)                     |
| Develop services or the console         | [Documentation map](docs/README.md) and the relevant package README |
| Change contracts or generated artifacts | [contracts](contracts/README.md)                                    |
| Contribute                              | [CONTRIBUTING](CONTRIBUTING.md)                                     |

## Publication

This project accompanies the master's thesis:

**Agentic AI Framework for Web Vulnerability Detection, Mitigation and Patching**  
Xuanhao Liu and Jiangzhao Xie, Chalmers University of Technology, 2026.

[Thesis record](https://hdl.handle.net/20.500.12380/311951)

```bibtex
@mastersthesis{liu2026agentic,
  title = {Agentic AI Framework for Web Vulnerability Detection, Mitigation and Patching},
  author = {Liu, Xuanhao and Xie, Jiangzhao},
  school = {Chalmers University of Technology},
  year = {2026},
  url = {https://hdl.handle.net/20.500.12380/311951}
}
```

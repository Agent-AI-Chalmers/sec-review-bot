# 仓库脚本

语言：[English](README.md) | 中文

本目录包含仓库级辅助脚本。它们不属于 `sec_review_agents` 包；这里的 Python 脚本也不会通过修改 `sys.path` 来查找 `agents/src`。

> [!NOTE]
> 这些脚本是为仓库维护者提供的便利工具，不是稳定的公共接口，可以随内部代码、本地环境和工作流调整，无需保留兼容层。按需使用即可。脚本失效时，优先更新或删除，不要为了兼容而把旧行为保留为契约。

## 目录结构

- `checks/`：仓库级文档检查及共用辅助代码。
- `dev/`：本地开发进程启动器。
- `ops/`：维护、调度和运维检查脚本。
- `experiments/`：模型和 Memory 提取探针。
- `execution_statistics/` 和 `tests/`：分别存放统计辅助代码和仓库脚本测试。

仓库级检查统一放在 `checks/` 中，从仓库根目录以模块方式运行。

## 检查入口

激活 [agents 开发环境](../agents/README.zh.md#安装激活环境) 后，在仓库根目录运行以下检查。

```bash
# 检查本地 Markdown 链接。
python -m scripts.checks.markdown_links

# 检查正文是否存在固定列宽硬换行。
python -m scripts.checks.markdown_wrapping

# 检查中英文标题、事实标记和 shell 命令示例是否对齐。
python -m scripts.checks.translated_doc_consistency
```

<!-- doc-default: scripts.markdown-links; source=scripts/checks/markdown_links.py -->

本地链接和图片请使用相对路径，确保其他人克隆仓库后也能打开。目标必须在仓库内真实存在，并由 Git 跟踪。链接指向目录时，目录下至少要有一个已跟踪的文件。请先用 `git add` 添加新文件，再检查链接。检查脚本会拒绝绝对文件路径和 `file:` URL。

Markdown 格式由 rumdl 检查，配置在仓库根目录的 `.rumdl.toml`。在仓库根目录运行 `pnpm run lint:md`。

工作区包以外的仓库级文件由根目录的 `.oxfmtrc.json` 格式化。在仓库根目录运行 `pnpm run format:root:check`。

中文文档的中英文间距和标点由 AutoCorrect 检查，配置在仓库根目录的 `.autocorrectrc`。在仓库根目录运行 `pnpm run lint:zh`。

`translated_doc_consistency.py` 对照英文 `.md` 源文件检查 Git 跟踪的 `*.zh.md` 译文。它会核对标题层级和章节编号，再逐节比较 shell 命令示例以及 `doc-default` 和 `doc-time-sensitive` 标记的内容和出现次数。对于 title 为 `checked=YYYY-MM-DD` 的链接，脚本还会逐节核对 URL、日期和出现次数。

请逐行原样复制 Shell 命令，保持代码块的划分和顺序。需要翻译的注释请单独写一行，在 `#` 后加一个空格。脚本会跳过这样的注释行和空行，逐字比较其余内容，包括行尾注释。脚本不检查 Shell 语法。将代码和注释分开处理的做法借鉴了 [FastAPI 的翻译脚本](https://github.com/fastapi/fastapi/blob/7cc661ea2f63568045e62e654fb1f5dc7beabc71/scripts/doc_parsing_utils.py#L570-L640)。

正文和非 shell 示例可以翻译，其语义是否一致仍需审阅。脚本会按章节比较段落、列表项、表格行、引用段落和非 shell 示例的数量，提示可能的遗漏。翻译时可以合并或拆分内容块，因此数量差异只会触发警告，不影响退出码。

## 本地辅助工具

仓库工具会导入本地 agents 包，沿用它的锁文件和环境。请在仓库根目录运行以下命令。scripts 依赖组提供运维探针需要的 HTTP 客户端，test 和 dev 组都包含它。

```bash
uv --project agents run python -m scripts.ops.memory_ops --help
uv --project agents run python -m pytest scripts/tests
```

`--project` 指定 agents 环境，工作目录保持不变。pytest 从 `scripts/pytest.toml` 读取脚本测试配置。Ruff 从 `scripts/ruff.toml` 读取代码检查和格式化规则。

## 运维探针

### Langfuse 运行统计探针

`ops/probe_langfuse_run_statistics.py` 从 [Langfuse Observations API v2](https://langfuse.com/docs/api-and-data-platform/features/public-api#v2) 查询一个任务。探针和 Review Runs 使用相同的会话、审查 Agent 和工作流分组，输出本次查询的 JSON 摘要。线上快照确定后，迟到的数据仍可能改变探针结果。直接读取 JSON 能区分数字、字符串和布尔值。

<!-- doc-default: scripts.langfuse-window; source=scripts/execution_statistics/langfuse_run.py -->

探针默认从 Review Runs 读取执行起止时间。也可以同时传入带时区的 `--started-at` 和 `--finished-at`，跳过这次请求。两种方式都会向前和向后各扩展五分钟，请传入实际执行时间，无需自行扩展。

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

完整总量与已知下限的区别见 [token-usage v1](../contracts/token-usage/v1/SPEC.zh.md#汇总)。

## Memory 实验探针

- `experiments/memory_extract_observations.py` 对指定的执行轨迹文件或审查产物目录运行 memory extractor，输出 observation 和 extractor 执行轨迹。
- `experiments/memory_maintain.py` 直接调用主包的 memory maintainer，根据 observation 构建或更新本地记忆文件树。

这两个脚本直接读写本地文件，无需 Temporal、Memory Catalog、PostgreSQL 或对象存储。

```bash
# 从 observation Markdown 文件构建新的 Memory 文件树。
uv --project agents run python -m scripts.experiments.memory_maintain \
  observations/*.md --output-dir runs/memory-01

# 基于上一版文件树的副本吸收另一批 observations。
uv --project agents run python -m scripts.experiments.memory_maintain \
  observations-next/*.md --base-memory runs/memory-01/memory \
  --output-dir runs/memory-02
```

输入按参数顺序处理，使用不含扩展名的文件名作为 observation ID，且这些 ID 必须唯一。可用 `--deployment` 覆盖 maintainer 的模型部署。输出目录必须尚不存在，其中包含 `memory/`、记忆维护 Agent 执行轨迹和 `manifest.json`；清单记录输入哈希、基础文件树指纹、部署覆盖参数、时间戳、执行状态及成功输出的指纹。输入文件和基础文件树不会被修改。成功输出会移除暂存的 observation；失败尝试保留部分文件并记录失败状态。重试须使用新目录。learning 至少需要一条 observation；reorganization 必须提供 `--base-memory`，且不接收 observation。不自动分批或重试。

## 本地开发 Workers

从仓库根目录一起启动 Execution、Memory Extraction 和 Memory Maintenance Worker：

```bash
# 使用本地 Memory 开发配置启动 worker 进程组。
uv --project agents run python -m scripts.dev.dev_workers --env-file compose.memory.env
```

原 `sec-review-agents-memory dev-workers` 子命令已删除，改用上述命令。

这个开发启动器映射各角色的存储凭据，并在任一 Worker 退出或收到 SIGINT/SIGTERM 时停止 Worker 组。它依赖[本地 Memory 搭建说明](../docs/operations/LOCAL_MEMORY_DEVELOPMENT.zh.md)中的基础设施，不启动 Compose 服务。

## Memory 运维

从仓库根目录使用 agents 项目环境运行：

```bash
# 在 Temporal 中启动一次维护 workflow。
uv --project agents run python -m scripts.ops.memory_ops --env-file compose.memory.env maintain

# 在 Temporal 中手动启动一次仅整理已有记忆的 workflow。
uv --project agents run python -m scripts.ops.memory_ops --env-file compose.memory.env maintain --mode reorganization

# 创建或更新周期性维护触发计划。
uv --project agents run python -m scripts.ops.memory_ops --env-file compose.memory.env schedules maintenance ensure
```

<!-- doc-default: memory-maintenance-mode; source=scripts/ops/memory_ops.py -->

`maintain` 在 Temporal 中启动维护 workflow。默认的 `--mode learning` 处理待处理 observations；`--mode reorganization` 只整理当前生效记忆，不消费 observation，由人工手动触发。`schedules maintenance ensure` 创建或更新 learning 的周期触发计划。两者均需要配置好的 Temporal 服务；实际维护还需要 Worker、Memory Catalog 和对象存储。通过各子命令的 `--help` 查看连接、超时、批次及调度参数。

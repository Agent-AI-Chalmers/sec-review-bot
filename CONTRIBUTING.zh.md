# 贡献指南

语言：[English](CONTRIBUTING.md) | 中文

本文为 [CONTRIBUTING.md](CONTRIBUTING.md) 的中文译文；如有差异，以英文版为准。

每次修改应围绕明确的问题展开，保持各组件的职责清晰，并检查所有受影响的包和契约。本指南介绍通用的贡献流程。各包的安装、配置和检查命令，以及契约的修改要求，见对应目录的 README。

## 找到负责该功能的代码

修改代码前，根据修改涉及的内容查阅相关说明：

- 要改服务或 Worker 之间的调用、数据存储或部署配置，参阅[系统架构](docs/architecture/SYSTEM_ARCHITECTURE.zh.md)。
- 阅读准备修改的代码所在目录的 `README.md`；该目录没有时，向上查找最近一级目录的 README。通过它了解这部分代码负责什么、如何准备环境和配置，以及需要运行哪些检查。
- 如果需要修改多个包之间交换的数据，应先阅读[契约指南](contracts/README.zh.md)和相关契约目录的 README，确认哪些包依赖这些约定，以及修改会怎样影响它们。

判断由谁负责时，应看文档说明和实际调用关系，不能只看目录大小或文档篇幅。即使多个运行组件的代码放在同一个包中，它们也可能分别负责不同的任务。

## 修改时的注意事项

- 如果某段代码或某个路径看起来已经不用了，先查找调用方、相关测试、仓库脚本和注释，再判断它是否确实已经废弃。如果涉及生成文件，也要检查哪些地方还在使用这些文件。

- 优先修改实际负责该功能的代码。

  例如，HTTP 接口和命令行共用一个输入校验函数。如果它会放过非法输入，就修复这个函数，直接验证它能否拒绝这类输入。两个入口的测试分别检查 HTTP 响应和命令行退出码。

- 新增测试前，先看现有测试会漏掉哪些错误。合并用例时，共用准备步骤，保留能区分不同场景的操作和断言。

  例如，单独建组时可能会误用上一批组的 ID。只测批量建组就会漏掉这个问题。应先批量建组，再单独建组，检查新组的 ID 是否与已有 ID 冲突。

- 对没有必要的中间层，优先考虑移除，而不是继续加包装。

  例如，调用关系是 `调用方 -> A() -> B()`。如果 `A()` 只是把参数原样传给 `B()`，再原样返回结果，也不承担校验、日志记录或旧接口兼容等其他职责，就可以考虑让调用方直接调用 `B()`。删除前先检查调用方；如果仍需保留旧接口，就不能直接删掉 `A()`。涉及破坏性变更时，按下条要求处理。

- 涉及调用方、产物、已保存的数据、配置或运维操作时，说明兼容性影响。破坏性变更必须说明如何迁移。

- 如果修改改变了组件职责、环境准备方式、配置、对外行为或运维步骤，也要更新相应文档。

- 如果需要修改生成文件，应先修改其源文件，再运行对应的生成器，不要直接手改生成结果。

## 验证受影响区域

在每个受影响的包中运行检查，不要只检查直接改了代码的包。具体命令见各包的 README、`package.json` 或 `pyproject.toml`。

| 区域                                                      | 开发指南                                                                                                       | 基本检查                                                                                                  |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Execution、Memory Extraction 和 Memory Maintenance Worker | [`agents/README.zh.md`](agents/README.zh.md)                                                                   | Ruff 代码检查和格式化、ty、pytest                                                                         |
| GitHub Integration                                        | [`apps/github-integration/README.zh.md`](apps/github-integration/README.zh.md)                                 | format、lint、typecheck、单元测试、build，S3 上传变更时可选运行集成测试                                   |
| Review Runs                                               | [`services/review-runs/README.zh.md`](services/review-runs/README.zh.md)                                       | format、lint、typecheck、测试、PostgreSQL 集成测试、build                                                 |
| Control Plane UI                                          | [`apps/control-plane-ui/README.zh.md`](apps/control-plane-ui/README.zh.md)                                     | format、lint、typecheck、测试、build；涉及用户可见的界面或操作流程时，运行浏览器冒烟测试                  |
| Execution Gateway                                         | [`services/execution-gateway/README.zh.md`](services/execution-gateway/README.zh.md)                           | format、lint、typecheck、测试、Temporal 集成测试、build                                                   |
| Memory Catalog Server                                     | [`services/memory-catalog/README.zh.md`](services/memory-catalog/README.zh.md)                                 | format、lint、typecheck、测试、PostgreSQL 集成测试、build                                                 |
| 部署与提交链路冒烟测试                                    | [`smoke-tests/README.zh.md`](smoke-tests/README.zh.md)                                                         | format、lint、typecheck、build；在 `smoke-tests/` 中手动运行 `pnpm run test:smoke`，验证 Compose 服务链路 |
| 仓库脚本                                                  | [`scripts/README.md`](scripts/README.md)                                                                       | Ruff 代码检查和格式化、Python 语法检查；根据修改内容，运行脚本的 `--help` 或用测试数据检查相关功能        |
| 文档                                                      | [`docs/DOCUMENTATION_GUIDE.zh.md`](docs/DOCUMENTATION_GUIDE.zh.md) 和 [`docs/README.zh.md`](docs/README.zh.md) | 根据修改内容，检查本地链接是否有效、正文段落是否按要求不折行，以及中英文标题结构是否一致                  |

修改契约后，按[契约指南](contracts/README.zh.md)和相关契约目录 README 的要求完成检查，并检查所有受影响的包。

列出你实际运行的检查命令，并说明结果。如果还有与本次修改有关的检查没有运行，也要写清楚。

### 按需运行变异测试

测试全部通过、覆盖率提高，仍不足以证明重构后保留了原有的回归保护。拿不准时，可以在同一份生产代码上运行新旧两版测试。如果有些检查从单元测试移到了集成测试，也要把相应的集成测试纳入对照。

确认两版都通过后，在临时副本中引入一个可能发生的错误，再分别运行两版测试，检查哪些断言失败以及失败的原因。

如果只有旧测试能发现这个错误，且它仍会影响调用方，就补回缺失的场景或断言。确认调整后的测试能发现该错误，并在还原生产代码后通过。

也可以用变异测试工具生成这些错误。以下示例均从仓库根目录开始。

用 mutmut 检查 `trajectory_path`。选用的测试无需读取仓库级契约样例。检查完结果后可以删除 `agents/mutants/`。

```bash
cd agents
PYTEST_ADDOPTS=tests/runtime/test_trajectory_paths.py uvx --with . mutmut run '*x_trajectory_path__*'
```

用 `npx` 打开临时 Shell，在其中用 StrykerJS 检查 GitHub 默认分支解析。

```bash
cd apps/github-integration
npx -p @stryker-mutator/core -p @stryker-mutator/vitest-runner
```

在临时 Shell 中运行以下命令。可以更换源码和测试路径重复运行，完成后输入 `exit`。

```bash
stryker run --testRunner vitest --reporters clear-text \
  -m src/github/default-branch-service.ts -t test/github/default-branch-service.test.ts
```

逐个查看存活的变异。只有当变异改变了需要保护的行为时，才值得补测试。

## 格式化与 Lint 职责

<!-- doc-default: oxfmt-print-width; source=.oxfmtrc.json -->

所有包共用根目录的 `.oxfmtrc.json`，目标行宽为 100 列。Oxfmt 保留 Markdown 段落原有的换行和嵌入代码示例的格式。请保留 fixtures 排除规则。生成产物应直接通过格式检查，无须再次改写；重复生成应保持相同字节。修改生成器时，参阅[契约工具指南](contracts/codegen/README.zh.md)。

所有 TypeScript 包使用共享的 Oxlint 正确性规则和类型感知检查。import 应位于可执行语句之前，控制流程语句体应使用大括号，并明确处理 Promise 失败。

<!-- doc-default: typescript-relative-imports; source=.oxlintrc.json -->

在 TypeScript 中使用相对路径导入、重新导出或模拟测试依赖时，写出源文件的实际扩展名，例如 `./parser.ts` 或 `./Button.tsx`。编译器生成 JavaScript 时会重写这些路径。包名和指向编译产物的路径（如 `dist/server.js`）保持不变。

简单内部函数和回调优先推断返回类型。定义稳定接口的导出函数应显式标注；已有上下文类型或通过 `satisfies` 检查的契约无需重复标注。

声明前后留空行以便阅读，相邻类型别名和函数重载可保持分组。

## 提交 Pull Request

### 标题

使用以下格式：

```text
<type>(<optional-scope>): <concise summary>
```

允许的 `type` 包括 `feat`、`fix`、`refactor`、`docs`、`test`、`chore`、`build` 和 `ci`。

如果需要在标题中注明修改的组件，可以填写 `scope`，例如 `fix(agents): ...` 中的 `agents`。不需要注明时就省略，写成 `fix: ...`。

破坏性变更在冒号前添加 `!`。

示例：

```text
refactor(agents): keep CVSS failure handling in scoring stage
fix(github-integration): preserve the review window after force push
docs: clarify runtime ownership
feat(contracts)!: remove legacy execution fields
```

描述主要结果，不要罗列所有修改区域。仓库会检查 pull request 标题是否符合该语法。

### 描述

遵循 [pull request 模板](.github/pull_request_template.md)：

- `Summary` 必填：说明具体问题和修改后的行为。
- `Compatibility` 必填：必须且只能选择 `No compatibility impact`、`Backward-compatible behavior change` 或 `Breaking change` 之一。破坏性变更必须说明受影响内容，以及调用方或运维人员应如何迁移。
- `Validation` 可选：记录 CI 无法提供的证据（手动复现、模型探针、性能实验）或重要验证缺口。不要重复常规 CI 命令或结果。
- `Review Notes` 可选：有具体审查提示或需要解释的取舍时填写。

删除未使用的可选章节。描述校验脚本要求非空的 `Summary` 和 `Compatibility`，且必须只选择一个兼容性分类；作者和审查者仍需识别重要验证缺口。

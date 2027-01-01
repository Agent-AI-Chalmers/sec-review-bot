# 契约 OpenAPI 工具

语言：[English](README.md) | 中文

本文为 [README.md](README.md) 的中文译文；如有差异，以英文版为准。

本包仅用于开发，为 Execution API、Review Runs API 和 Memory Catalog API 的工具提供共用的 OpenAPI lint 策略和 TypeScript 代码生成规则。各类契约仍分别维护规范、生成命令、输出清单、格式和生成结果一致性检查。

使用本工具的包通过 `workspace:*` 声明依赖。在仓库根目录运行 `pnpm install --frozen-lockfile`，按统一锁文件安装即可。Node.js 可直接运行本包导出的 TypeScript 源码，无需单独构建。

`lint-openapi <openapi.yaml>` 使用 Spectral 官方 OpenAPI 规则，以及项目要求的操作级安全声明和 500/413 响应规则检查单个契约。各 API 契约的 `lint:contract` 脚本调用此命令。可执行规则集位于 `src/lint-openapi.ts`，直接导入规则函数，无需规则集打包器或 YAML 规则加载器。诊断包含源文件位置和规则代码；错误导致命令失败，警告不影响退出状态。

`renderOpenApiTypes()` 原样输出 Kubb 的声明，并在其后追加两个以 `operationId` 为键的操作映射。使用方只通过这两个映射获取操作级类型。`OperationOptionsById` 给出每个操作的请求参数（path、query、headers、body）。`OperationResponseById` 给出成功响应体：各 2xx 状态码的响应体，没有响应体的 2xx 状态码记为 `void`。错误响应体永远不算成功；Kubb 自带的 `…ResponseBody` 聚合类型在没有带响应体的成功状态码时会回退到错误响应体，其生成说明也不以此为准。以下情况生成会直接失败，不会产出有误导性的响应体类型：操作没有任何 2xx 状态码；2xx 的 content 没有声明 schema；某个 2xx 状态码有多种内容类型；使用 `2XX` 这类状态码范围；响应引用指向 `components.responses` 以外的位置；整个 path item 使用 `$ref` 引用。Kubb 的 resolver 将各操作的聚合类型命名为 `…ResponseBodyByStatus` 和 `…ResponseBody`，避免与 `HealthResponse` 等契约 schema 名称冲突。测试通过编译器检查最终类型的含义，不要求特定的声明写法。

`formatGenerated()` 每次渲染都读取仓库根目录的 `.oxfmtrc.json`。请传入产物的实际输出路径，供 Oxfmt 选择解析器。CLI 的忽略规则不影响已声明的产物。渲染器按共享的 `*.md` 规则保留段落换行和嵌入代码示例的格式，遇到不支持的覆盖规则会报错。请在产物清单的 `code_inputs` 中登记 `contracts/codegen/src/format-generated.ts` 和 `.oxfmtrc.json`。

在本目录运行检查：

```bash
pnpm run format:check
pnpm run lint
pnpm run typecheck
pnpm test
```

共用生成逻辑的行为测试放在本包。各类契约另行检查自己的生成结果及其一致性。修改生成逻辑后，应重新生成上述 API 契约的文件，并在使用这些文件的各个包中运行检查。

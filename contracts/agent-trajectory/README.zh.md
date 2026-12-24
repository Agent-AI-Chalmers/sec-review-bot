# Agent 执行轨迹

语言：[English](README.md) | 中文

本契约定义 Agent 运行时、记忆读取工具和控制台共用的 JSONL 执行轨迹格式。

- [v1 规范](v1/SPEC.zh.md)说明记录内容和使用规则。
- [记录 schema](v1/schemas/record.schema.json)用于校验结构。
- [共享测试输入](v1/corpus/manifest.json)列出必须接受和拒绝的完整轨迹。

## 生成与读取要求

生成方按规范输出记录。读取方在使用前校验 JSONL 格式、记录结构、序号顺序、消息标识，以及已提供的调用关系是否一致。缺少结束记录可以表示执行中断；格式错误的记录则必须拒绝。

Python 和 TypeScript 的读取组件分别执行同一套测试输入。生成方测试也用 schema 校验输出。各包不读取其他包的测试目录。

本契约没有需要生成的派生文件，也没有专用生成工具。修改 schema、测试输入或规范时，应一起审查相关读取组件。

记录 schema 引用 [token-usage v1](../token-usage/v1/SPEC.zh.md) 来定义 `message.usage_metadata`。校验记录时，按 `$id` 在本地注册[用量 schema](../token-usage/v1/schemas/token-usage.schema.json)。轨迹契约定义调用与响应的对应关系，以及响应缺失时如何处理。

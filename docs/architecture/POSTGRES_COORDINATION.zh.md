# 在 PostgreSQL 中协调工作

语言：[English](POSTGRES_COORDINATION.md) | 中文

本文为 [POSTGRES_COORDINATION.md](POSTGRES_COORDINATION.md) 的中文译文。如有差异，以英文版为准。

Review Runs 和 Memory Catalog 各自拥有独立的 PostgreSQL 数据库。两个服务都用手写 SQL 判断谁有权修改记录，并在同一事务里提交相关变更。Temporal 负责运行审查和记忆工作流。

## 为什么要持久化协调状态

假设连接器在 GitHub 上创建了一个草稿 PR，还没记录结果就停止运行。另一个连接器接手时，直接重试可能创建重复的 PR，直接报告成功又可能掩盖一次失败的请求。

接手方需要知道前一次尝试打算做什么、哪些结果仍不确定，再去 GitHub 核实。PostgreSQL 能保证本地决策的原子性，但无法回滚 GitHub 请求或对象上传。

## 哪些操作必须在一起

- **所有权与写入。** 在写入语句中校验令牌、预期版本或允许操作的状态，也可以在持锁期间完成判断和写入。保留锁顺序，以及为获取新快照而分开的语句。
- **身份与内容。** 身份相同、内容一致的重试可以重放已提交的结果。沿用同一身份却改变内容会产生冲突。
- **状态与凭据。** 状态转换、审计事件和相关通知在同一事务中提交。执行外部操作前先记录意图，方便接手方核实中断的尝试。

## 哪些工作具有队列语义

### Review Runs

准备、发布、通知和执行统计都有队列。工作进程可以跳过已锁定的行，领取其他可用任务。队列库可以处理轮询和重试，但领取发布任务还要检查执行结果和各发布步骤的状态。

<!-- doc-default: publication.claim-ownership; source=services/review-runs/src/persistence/publication-store.ts -->

发布租约过期后，其他进程可以接管。原令牌在被替换或清除前仍然有效。写入发布步骤前要先锁住所属的发布记录。领取方等到锁后，用一条新语句检查步骤，才能看到前一个写入方提交的变更。领取时还要保留结果未明的状态，并在同一事务内记录转换。

恢复和人工决策见[状态机参考](../../contracts/review-runs-api/v1/STATE_MACHINES.zh.md)，领取协议见[服务指南](../../services/review-runs/README.zh.md)。

### Memory Catalog

待处理的观察记录会积累起来。学习任务读取这些记录后，它们仍然待处理。只有新版本提交成功时，才会在同一事务里消费这些记录、写入版本并更新活动版本指针。即使单独引入任务确认机制，也要保证确认结果与这次提交一致。

预留发布候选时会记录完整意图。并发重试通过 `ON CONFLICT … DO SELECT FOR UPDATE` 锁住并返回已有候选，再核对意图，保留原有发布进度。详见 [artifact 发布](ARTIFACT_PUBLICATION.zh.md#发布候选状态)和 [Memory Catalog 指南](../../services/memory-catalog/README.zh.md)。

## 为什么把 SQL 放在操作附近

审查代码时，维护者需要一起看到锁、带条件的写入和操作顺序的理由。查询构建器能表达其中许多操作，独立 SQL 文件也便于调优单独的读查询。采用这些方式后，仍需核对参数绑定和事务边界。

<!-- doc-time-sensitive: pgtyped-typescript-support; checked=2026-12-13; source=https://registry.npmjs.org/@pgtyped/cli/2.4.3 -->
<!-- doc-time-sensitive: safeql-node-postgres-integration; checked=2026-12-13; source=https://registry.npmjs.org/@ts-safeql/eslint-plugin/5.4.6 -->
<!-- doc-time-sensitive: postgres-conflict-parser; checked=2026-12-13; source=https://registry.npmjs.org/libpg-query/18.3.0 -->

[PgTyped](https://pgtyped.dev/) 声明支持的 TypeScript 版本范围不包含本仓库使用的版本。[SafeQL](https://safeql.dev/compatibility/node-postgres.html) 需要适配现有的 lint 流程，实测的解析器也无法解析冲突选择语法。重新评估时，应同时检查静态查询和用共享片段拼成的查询。

## 修改查询时如何验证

重复使用的规则或投影只定义一次。用固定标识符构造 SQL 片段，调用方提供的值通过参数绑定。对于重复出现的一组字段，从同一份有序列表生成列名和对应的值。

`query<Row>()` 只声明预期类型。用明确的预期记录核对实际返回值，同类型字段应使用可区分的测试值。运行服务的 PostgreSQL 测试。修改并发逻辑时，复现竞争过程，同时检查操作结果和持久化记录。Review Runs 的状态机测试会比对已记录的转换和契约，但无法覆盖所有并发时序。

# Suggestion Comment 设计

语言：[English](SUGGESTION_COMMENT_DESIGN.md) | 中文

本文为 [SUGGESTION_COMMENT_DESIGN.md](SUGGESTION_COMMENT_DESIGN.md) 的中文译文；如有差异，以英文版为准。

## 目标

将修复补丁映射为 GitHub PR 的 inline suggestion，让审查者直接在 PR 页面应用修复：

![修改建议](../../../assets/screenshots/suggestion.png)

本项目通过这种评论提供与变更行关联的应用建议入口。普通摘要评论用于解释问题，补丁用于表达修改；它们不提供同样的行内操作。

参考资料：

- [GitHub REST API - Create a review for a pull request](https://docs.github.com/en/rest/pulls/reviews#create-a-review-for-a-pull-request)
- [GitHub REST API - Create a review comment for a pull request](https://docs.github.com/en/rest/pulls/comments)
- [GitHub Docs - Reviewing proposed changes in a pull request](https://docs.github.com/pull-requests/collaborating-with-pull-requests/reviewing-changes-in-pull-requests/reviewing-proposed-changes-in-a-pull-request)

## inline suggestion 的范围限制

GitHub suggestion 是锚定在 PR diff 上的审查评论，因此不能承载任意补丁。GitHub 要求每条 inline suggestion 必须：

- 对应 PR 变更文件列表中的文件；
- 能定位到 PR diff 中可见的行区间。

本流程只为修复补丁中能映射到这些 PR 可见行的部分生成 suggestion。超出 PR diff 的修改保留在修复补丁中，走标准摘要路径。

## 实现

### 发布条件

存在修复补丁，且至少一个 diff hunk 可以映射到 PR 可见行时，生成 candidate。每个 candidate 必须满足：

1. 文件出现在 PR 变更列表中，且有可用的 PR diff 内容。
2. diff hunk 能生成 suggestion block；删除操作允许替换内容为空。
3. diff hunk 能够定位到 PR diff 右侧，即当前版本的行区间。

这是 partial-admission pipeline：

- 每处修改独立判断，即使多处修改属于同一个 diff hunk。
- 跳过项记录在 suggestion manifest 的 `unmapped_changes` 中。

### 映射流程

#### 1. 解析修复补丁

把 unified diff 解析为按文件分组的 hunk。

#### 2. 筛选 PR 可见文件

只保留本次运行 review window 内的文件：完整审查时是整个 PR，增量审查时只是上次审查的 head 之后变更的文件。这些文件带有变更信息和 diff hunk，供第 4 步锚定使用。

#### 3. 构造替换内容和评论正文

将 diff hunk 中连续的增删行拆成 suggestion block：

- 替换操作使用新增行作为替换文本。
- 删除操作使用空替换文本。
- 纯插入或将原文替换为单个空行时，在替换文本中保留一行相邻的上下文。这样在 LF 和 CRLF 文件中都能区分空行和删除操作。
- 将替换文本放入 `suggestion` 代码块。围栏的反引号数量要超过正文中最长的连续反引号串。

#### 4. 根据重叠的 PR diff hunk 计算行位置

<!-- doc-default: github-integration.suggestion-anchor; source=apps/github-integration/src/reviews/pull-requests/suggestion-service.ts -->

使用 PR diff 右侧的当前文件行号。替换范围和所需的上下文必须完整落在同一个可见的 diff hunk 内。把完整的替换文本套用到部分可见行上，会留下本应被替换的原文。插入操作需要一行可见的相邻上下文。纯删除操作可以只删除与首个重叠 hunk 相交的部分。无法定位的修改记入 `unmapped_changes`。

#### 5. 在一次 Review 中发布 inline suggestion

创建一次 PR Review，包含：

- inline suggestion 评论：`path`、`body`、`line`、`side`，以及需要时的 `start_line`、`start_side`；
- `commit_id = head_sha`。

### 无法映射时如何处理

没有生成 candidate 时：

1. 不发布 inline suggestions。
2. 发布标准 top-level PR summary comment。

这样可以保持行为确定，并避免位置不准确或容易误导的 inline edits。

<!-- doc-default: github-integration.unmapped-ranges; source=apps/github-integration/src/reviews/pull-requests/publish.ts -->

如果只有部分修改可以定位，就为这些修改发布行内建议。审查正文的 `Unmapped Mitigation Changes` 一节最多列出前 10 项未定位的修改，超出部分只显示数量。

每个行号范围只包含对应的未定位修改，不含周围的上下文。`new` 表示应用补丁后的文件行号。对于纯删除操作，`old` 表示被删行在 PR 当前版本中的位置。

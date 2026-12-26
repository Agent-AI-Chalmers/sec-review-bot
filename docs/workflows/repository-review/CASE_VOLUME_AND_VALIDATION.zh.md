# 召回、验证与审查成本

语言：[English](CASE_VOLUME_AND_VALIDATION.md) | 中文

**case 数量反映有多少组线索需要查证。** Discovery 尽量不遗漏有价值的线索。逐一确认每条线索，需要针对该 case 的证据。线索积累得很快，而验证需要时间和费用。

## 为什么会产生大量 case

Discovery 负责尽可能多地找出有价值的线索，Triage 只根据收到的候选线索做初步分拣，不能查看仓库来补充证据。它会合并明显重复的线索，排除明显误报或低价值噪音，把还需要进一步查证的线索保留下来。保留下来的每组线索就是一个待查的 case。具体取舍见 [Triage 职责](TRIAGE_BOUNDARIES.zh.md)。

```mermaid
flowchart LR
    Discovery["Discovery<br/>高召回"] -->|"candidates"| Triage["Triage<br/>只看 candidate<br/>看不了仓库"]
    Triage -->|"keep"| Cases["Cases<br/>尚未确认"]
```

多条线索可能指向同一个问题，也可能在查证后全部被排除。单看 case 数，既无法推断有多少真实漏洞，也无法判断召回率是否提高。

## 提前停止的取舍

analyzer、mitigator、verifier 逐 case 处理。analyzer 可以查看仓库，但仍可能误判。这是一个有意的取舍：当前策略愿意承担后续验证成本，以降低 analyzer 误判成为最终结论的风险。提前停止可以省下初始 mitigator 与 verifier 工作以及可能的重试，但也会让 analyzer 的 false negative 成为最终结论。当前策略因此不把 analyzer verdict 当作准入门禁。

```mermaid
flowchart TD
    A["analyzer 结论"] -->|"当前策略：任何结论"| B["mitigator"]
    B --> C["verifier"]
    C -->|"next_step=retry-ai（有界一次）"| D["反馈给 mitigator"]
    D --> C
    A -.->|"提前停止：analyzer 否定"| E["不再复核"]
```

即使尚无补丁，verifier 也可能找到具体的修复目标。重试有界，只发生一次，并使用 verifier 给出的具体发现，不是重新运行 analyzer。[有限反馈重试](../BOUNDED_VERIFIER_FEEDBACK_RETRY.zh.md) 说明重试内容和停止条件。交付资格由已应用 patch 和 verifier 结果决定，不查询 analyzer verdict。

几个外部案例：

1. [英国政府 GC3](https://www.gov.uk/government/case-studies/when-ai-leaves-the-lab-testing-frontier-models-in-government-cyber-defence 'checked=2026-12-26')案例中，agent 生成候选的速度远超人工验证的速度。即使把工作拆成多个模型阶段，团队仍逐项检查结果、处理误报。案例描述了一个六阶段 agent pipeline：triage、validator、auditor、tracer、judge、summary，并对每一行做人工检查。另一个团队先用确定性扫描器生成排序后的 findings，再叠加模型阶段做发现、链式调查和 triage 确认。该试点报告称，在一个月内、九个政府组织中发现 407 个弱点，token 成本为 13,000 英镑。
2. [CMU SEI 的 LASAA](https://www.sei.cmu.edu/annual-reviews/mission-ready-research-2026/use-llms-to-improve-software-assurance/ 'checked=2026-12-26')只丢弃高度确定为误报的静态分析告警。判断不一致时，人工复核仍是必要的一步。文章还指出，漏掉一个 flaw 的代价远高于一次 false alarm。[LASAA 的论文](https://arxiv.org/abs/2607.09979 'checked=2026-12-26')指出，一致性检查会对每条告警多次调用 LLM；LRE 会让适用告警的 token 成本大约翻倍，而且 LRE 只在初始回答不一致时运行。
3. [OpenAI 的 Aardvark](https://openai.com/index/introducing-aardvark/ 'checked=2026-12-26')在仓库分析后，尝试在隔离沙盒中复现问题，用运行时证据判断可利用性。
4. [HackerOne](https://www.hackerone.com/blog/ai-driven-report-volume-insights-and-actions 'checked=2026-12-26')逐步把垃圾报告、重复报告等明确情形交给 agent 处理。它报告称，agent 在明确判定上的准确率达到或超过人工后，处理了接近总报告量一半的份额。复杂报告由人判断，研究者对自动关闭提出异议时也会回到人工复核。

**已知漏洞**则用以下方法安排优先级：

1. [EPSS](https://www.first.org/epss/ 'checked=2026-12-26')估计已发布 CVE 在未来 30 天内遭到实际利用的概率。

2. [CISA 的 SSVC](https://www.cisa.gov/resources-tools/resources/stakeholder-specific-vulnerability-categorization-ssvc 'checked=2026-12-26')结合利用状态、安全影响和任务相关性等因素，帮助团队决定响应优先级。

这些案例都是让模型先做分拣或验证，再用较少的人工复核。没有看到因为模型调用贵就跳过验证的做法。报告了 token 成本的案例，把钱花在 triage 和不确定告警上，而不是跳过验证。

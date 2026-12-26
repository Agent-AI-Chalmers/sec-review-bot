# Recall, Validation, and Review Cost

Language: English | [中文](CASE_VOLUME_AND_VALIDATION.zh.md)

**The case count tells us how many groups of leads need investigation.** Discovery aims to miss as few promising leads as possible. Establishing which claims hold takes evidence specific to each case. Leads can accumulate quickly while validation takes time and money.

## Why reviews produce many cases

Discovery is responsible for finding as many promising leads as possible. Triage performs an initial pass over the supplied candidates without inspecting the repository to resolve doubts. It merges obvious duplicates, suppresses clear false positives or low-value noise, and retains leads that need further investigation. Each retained group becomes a case to investigate. See [Triage boundaries](TRIAGE_BOUNDARIES.md) for the criteria.

```mermaid
flowchart LR
    Discovery["Discovery<br/>high recall"] -->|"candidates"| Triage["Triage<br/>sees candidates only<br/>no repository access"]
    Triage -->|"keep"| Cases["Cases<br/>not confirmed"]
```

Several leads may point to the same issue, or investigation may rule them all out. Case counts alone tell us neither how many vulnerabilities exist nor whether recall improved.

## The early-stop tradeoff

Analyzer, mitigator, and verifier process cases individually. The analyzer can inspect the repository and still make a mistake. This is a deliberate tradeoff: the workflow pays for later validation to reduce the chance that an analyzer false negative becomes final. Stopping after the analyzer would save the initial mitigator and verifier passes and any retry, but would make a wrong analyzer verdict final. The current policy therefore does not make the analyzer verdict an admission gate.

```mermaid
flowchart TD
    A["Analyzer verdict"] -->|"Current policy: any verdict"| B["Mitigator"]
    B --> C["Verifier"]
    C -->|"next_step=retry-ai (bounded once)"| D["Feedback to mitigator"]
    D --> C
    A -.->|"Early stop: analyzer rejection"| E["No further review"]
```

The verifier may identify what needs fixing even when there is no patch. The retry is bounded to one attempt and uses the verifier's concrete findings; it is not a rerun of the analyzer. [Bounded feedback](../BOUNDED_VERIFIER_FEEDBACK_RETRY.md) describes the retry contents and stop conditions. Delivery eligibility uses the applied patch and verifier result rather than the analyzer verdict.

A few external cases:

1. [The UK government’s GC3](https://www.gov.uk/government/case-studies/when-ai-leaves-the-lab-testing-frontier-models-in-government-cyber-defence 'checked=2026-12-26') case study describes agents producing leads faster than people could validate them. Even with several model stages, the team checked results individually and handled false positives. It describes a six-stage agent pipeline (triage, validator, auditor, tracer, judge, summary) with human review of every line. Another team first used deterministic scanners to build a ranked findings list and then layered model stages for discovery, chain investigation, and triage confirmation. The pilot reports £13,000 in token cost to find 407 findings across nine government organisations over a month.
2. [CMU SEI’s LASAA](https://www.sei.cmu.edu/annual-reviews/mission-ready-research-2026/use-llms-to-improve-software-assurance/ 'checked=2026-12-26') discards static analysis alerts only when it has high confidence they are false positives. Inconsistent judgments go to human reviewers. The article also states that a missed flaw costs far more than a false alarm. The [LASAA paper](https://arxiv.org/abs/2607.09979 'checked=2026-12-26') reports that its consistency check runs the LLM multiple times per alert, and that LRE roughly doubles token cost for the alerts where it is used. LRE runs only when the initial replies disagree.
3. [OpenAI’s Aardvark](https://openai.com/index/introducing-aardvark/ 'checked=2026-12-26') follows repository analysis with attempts to reproduce findings in an isolated sandbox, gathering runtime evidence about exploitability.
4. [HackerOne](https://www.hackerone.com/blog/ai-driven-report-volume-insights-and-actions 'checked=2026-12-26') gradually automated clear decisions such as spam and duplicate reports. It reports that, after the agents matched or beat human accuracy on these clear-cut verdicts, they processed close to half of total report volume. People review complex reports and revisit automated closures when researchers challenge them.

**Known vulnerabilities** use separate prioritization methods:

1. [EPSS](https://www.first.org/epss/ 'checked=2026-12-26') estimates the probability that a published CVE will be exploited in the wild in the next 30 days.

2. [CISA’s SSVC](https://www.cisa.gov/resources-tools/resources/stakeholder-specific-vulnerability-categorization-ssvc 'checked=2026-12-26') uses factors such as exploitation status, safety impact, and mission prevalence to prioritize the response.

These examples use models to sort or validate findings, then keep a smaller amount of independent or human review. None skips validation because model calls are expensive. The examples that report token cost spend it on triage and uncertain alerts, not on skipping validation.

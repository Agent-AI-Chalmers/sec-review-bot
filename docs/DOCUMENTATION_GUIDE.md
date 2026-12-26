# Documentation Guide

Language: English | [中文](DOCUMENTATION_GUIDE.zh.md)

This guide explains how to write and update documentation maintained by this project, including package READMEs, architecture and workflow descriptions, contract guides, and operations guides. Generated files and third-party material follow the rules of their respective sources.

## Prefer Durable Statements

Describe how the system works now rather than recounting each edit or refactor. Include historical context when readers need it to operate or maintain the system or interpret existing data.

Skip counts the reader can already see: when a list or the named services show what is included, you usually do not need to state the total. If you are giving examples, do not present them as a complete list. Prefer:

- `The supported execution paths are:` over `There are three execution paths:`;
- specific service names over `the two services`;
- `for example` or `includes` when listing examples, rather than presenting them as `all` or `the only` possibilities.

Do not delete a number just because it may change later. Keep values readers need to configure, operate, or understand the system, along with quantity limits enforced by the implementation or contract. For example, if a configuration table says "the timeout defaults to 60 seconds," do not replace the value with "a timeout is configured." Readers need the duration to judge whether to change it. The 60 seconds here is an example, not a project default.

## Mutable Facts

Keep information readers need. Mark its source only when the fact is likely to change with the implementation or external conditions and an outdated statement could lead readers to misconfigure the system, make an operational mistake, or misunderstand system behavior.

For example, “Execution Worker runs commands in a Docker sandbox” describes a component’s role and usually needs no marker. Mark the statement that `AGENT_DOCKER_NETWORK_MODE` defaults to `none` because operators use that default to decide whether to configure networking explicitly.

For a source that is a repository path, or for a dated fact with no single URL to cite, record the source in an HTML comment immediately before the relevant paragraph, list item, or table so maintainers can check it later. These comments are searchable in the Markdown source but hidden on the rendered GitHub page.

When a repository-owned default or implementation choice needs a marker, use this format:

```md
<!-- doc-default: <stable-key>; source=<repository-relative-path> -->
```

For `<stable-key>`, use the relevant environment variable name, configuration field, exported constant name, or package-qualified name. For `source`, give the path to the file that defines the value, relative to the repository root, rather than another documentation page. For example, `AGENT_DOCKER_NETWORK_MODE` is defined in `agents/src/sec_review_agents/filesystem/docker_runtime.py`.

Numbers used only for illustration need no source marker, but must be clearly identified as examples.

When a dated external fact cites a URL, put the checked date in that link's title:

```md
[UK GC3 case study](https://www.gov.uk/government/case-studies/when-ai-leaves-the-lab-testing-frontier-models-in-government-cyber-defence "checked=2026-12-26")
```

The link title records the date while keeping it with the URL, without duplicating the URL in an HTML comment. Use this form for a new or edited citation.

Use a `doc-time-sensitive` marker when the dated fact has no single URL to attach, such as a conclusion spanning several sources or a source that is a repository-relative path:

```md
<!-- doc-time-sensitive: <subject>; checked=<YYYY-MM-DD>; source=<URL-or-repository-relative-path> -->
```

`checked` records the date when you last verified the statement against its source. Update it only after checking again; rewording a sentence or fixing a typo is not a reason to replace it with today's date.

Date measurement and experiment results, and do not present a single result as a lasting guarantee. Keep the time context for dependency behavior and external release plans too.

When the source information changes, check and update the corresponding documentation. Corresponding link titles and markers in English and Chinese documents must carry the same `checked` dates and sources.

Find marked facts with:

```bash
rg 'doc-(default|time-sensitive):|checked=[0-9]{4}-[0-9]{2}-[0-9]{2}' --glob '*.md' --glob '!docs/DOCUMENTATION_GUIDE*.md'
```

## Explain How To Use It First

When documenting how to use a feature, first state what the reader can do and what they need to prepare, then give a minimal working example. Put implementation details after these instructions. For example, a service startup guide can cover preparing dependencies, setting configuration, running the startup command, and confirming that the service is available before explaining module layout and internal call flow.

## Wording In Chinese Documentation

Use natural Chinese for explanations and descriptive headings, while keeping code identifiers, commands, paths, protocol values, and component names unchanged. Briefly explain terms readers may not know when they first appear.

Keep punctuation outside bold and italic markers: write `**标签**：正文`, not `**标签：**正文`. GitHub's CommonMark parser does not close emphasis when punctuation sits just inside the marker and a Chinese character follows it without a space, so the asterisks render as literal text.

## Preserve Meaning When Rewriting

Rewriting should make explanations clearer without changing their meaning. For example, "may fail" does not mean "will fail," and shortening "validate the file before extraction" to "check the file" loses the required order of operations. For contract documentation, check field names, allowed values, specific numbers, and inputs that must be rejected against the contract definitions.

## Documentation Review

When reviewing maintained documentation:

1. Remove unnecessary counts and check that examples are not presented as a complete list.
2. Keep defaults, limits, dates, and measurement results that readers need to configure, operate, or understand the system.
3. Identify facts that could mislead readers if stale, add or update markers as needed, and verify the cited sources.
4. Check statements about system behavior against the implementation and relevant contracts.
5. Keep English and Chinese documents consistent in meaning, heading structure, and source markers.
6. Run the documentation checks listed in `AGENTS.md`.

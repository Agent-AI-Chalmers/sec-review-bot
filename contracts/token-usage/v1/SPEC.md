# Token usage v1

Language: English | [中文](SPEC.zh.md)

Start with the calls selected by the consumer. Keep a place for each call, including calls without measurements. Selection, deduplication, grouping and evidence that the recording is complete belong to the consumer.

## Canonical record

The [schema](schemas/token-usage.schema.json) defines a closed object. Each field is required. Use `null` for an unknown count and preserve an explicit `0`. The enclosing format decides whether the entire object may be omitted or null.

| Field                         | Meaning                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------- |
| `input_tokens`                | All input, including cache reads and writes                                     |
| `output_tokens`               | All output, including reasoning                                                 |
| `total_tokens`                | Sum of known input and output for the same call, or `null` if either is unknown |
| `cache_read_input_tokens`     | Input served from cache                                                         |
| `cache_creation_input_tokens` | Input written to cache, disjoint from cache reads                               |
| `reasoning_tokens`            | Output used for reasoning                                                       |

Counts are JSON integers in the inclusive range `0` to `9007199254740991`. The upper bound (2⁵³ − 1) lets JSON readers that use IEEE 754 double precision agree on every integer in this range ([RFC 8259, Section 6](https://www.rfc-editor.org/rfc/rfc8259#section-6)). An integral JSON number such as `3.0` has the same value as `3`. Reject booleans, strings, fractions and out-of-range values in canonical records.

For a single call, reject a missing or incorrect derived total when both sides are known, and reject a total when either side is unknown. The known cache counts together must fit within known input, even if only one cache count is reported. Known reasoning must fit within known output. A subset can be known when its parent count is unknown.

## Normalizing a source

Use inclusive input and output counts as defined by the OpenTelemetry GenAI accounting conventions. Convert raw measurements once, before aggregation. Keep the original measurements separate from the canonical record.

- If the reported input or output already includes a subset, keep the reported count. For example, an input of 10 including 3 cached tokens is still 10.
- If the source reports disjoint buckets, add each excluded subset once. For example, 6 ordinary input tokens, 3 cache reads and 1 cache write give 10 input tokens.
- When multiple names describe the same measurement, use the first valid value in source precedence order, including zero. Add distinct buckets for a subset only when they do not overlap.
- Treat invalid raw counts as unavailable. An absent optional bucket contributes nothing to the conversion and leaves that subset unknown. A missing ordinary count leaves the corresponding inclusive count unknown.
- If a subset conflicts with a known inclusive count, keep the inclusive count and mark the conflicting subset unknown. Check reads before writes so a valid read count survives an inconsistent write count.

Derive the total after normalization. A source total alone establishes no canonical count. If a reported total disagrees with the derived total, warn and keep the derived value.

If a sum of billing buckets exceeds the safe integer range, leave the affected count unknown. If both sides of a single call are known but their sum exceeds the limit, no valid per-call record can represent them. Count that call as reported and keep its place without measurements.

### Source formats

Choose the rule for the format you received. The same call can pass through several formats before you see it.

- In LangChain `usage_metadata` and OpenAI Chat Completions or Responses usage, input already includes cache reads and writes, and output includes reasoning. Combine disjoint details for each subset once.
- In raw Anthropic usage, add `cache_read_input_tokens` and `cache_creation_input_tokens` to ordinary `input_tokens` once. Thinking is part of output. Once converted to LangChain usage, the input already includes both cache counts.
- In Langfuse `usageDetails`, restore only the billing buckets excluded from ordinary input and output. Several names may represent the same bucket.

### Langfuse billing buckets

The [shared examples](fixtures/langfuse.json) specify alias precedence and how to combine cache writes by duration. Prefer the first valid native count over aliases, even when it is zero. Add separately billed duration buckets once. Use `ephemeral` details only when the base write count is absent or zero. A positive base already includes them.

For the Langfuse LangChain callback format in the examples, ordinary `input` and `output` include Priority. Flex is separate. Add `input_flex` and `input_flex_cache_read` to input. The former already includes Flex cache writes. Add `output_flex` and `output_flex_reasoning` to output.

For example, the same 10 input tokens with 3 cache reads and 1 cache write can appear as ordinary input of 6 plus 3 reads and 1 write, Priority input of 10 with both details included, or Flex input of 7 plus 3 reads. Each yields 10.

## Aggregation

Sum each field independently. A field is known only for a nonempty selection where every call reports it and its sum fits the safe integer range. An unrepresentable sum becomes `null` for that field. Never add cache or reasoning on top of inclusive counts. Derived quantities such as uncached input or ratios require every operand.

- `complete_token_call_count` counts calls with both normalized input and output, including explicit zeros. A missing subset does not change that count.
- `partial_tokens` is a lower bound when `total_tokens` is unknown. Sum every known input and every known output, including one-sided calls. Use `null` when the full total is available, no side is known, or the lower bound exceeds the safe integer range.
- `usage_reported_call_count` counts calls that supplied any recognized source measurement. For example, a source total alone counts as reported usage but contributes nothing to the lower bound.

For example, calls with input/output pairs `(100, 20)`, `(200, 40)` and `(300, null)` give `input_tokens = 600`, `output_tokens = null` and `total_tokens = null`. The known inputs and outputs give `partial_tokens = 660`. Two calls reported both sides. Label the lower bound as “at least 660”.

A total for the selected calls says nothing about calls absent from the selection. Full usage accounting requires complete recording and all fields known for every covered call. A consumer may display known totals without making that claim.

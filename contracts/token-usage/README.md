# Token usage

Language: English | [中文](README.zh.md)

[Token usage v1](v1/SPEC.md) defines how to normalize a model call’s token counts and sum an already selected set of calls. The caller decides which calls belong together and whether the recording is complete.

## Examples and checks

| Input                                            | What to check                                                                                                                                                                             |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [One record](v1/fixtures/manifest.json)          | Check the [schema](v1/schemas/token-usage.schema.json) first, then the relationships between counts. The manifest distinguishes valid records, structural errors and inconsistent values. |
| [Selected calls](v1/fixtures/aggregation.json)   | Compare each field’s sum, the number of calls with both input and output, and the known lower bound. A `null` entry represents a call without measurements.                               |
| [Raw billing buckets](v1/fixtures/langfuse.json) | Each entry in `calls` is a source `usageDetails` object. Check the conversion, reporting counts and aggregate. A true `mismatch` flags a conflicting source total.                        |

Change the specification and the relevant examples together. Implementations that perform the same calculation must agree on these examples.

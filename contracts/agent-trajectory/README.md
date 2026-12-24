# Agent Trajectory

Language: English | [中文](README.zh.md)

This contract owns the JSONL trajectory exchanged by agent runtimes, Memory readers and the UI.

- [v1 specification](v1/SPEC.md) defines the boundary.
- [Record schema](v1/schemas/record.schema.json) defines the structural shape.
- [Shared corpus](v1/corpus/manifest.json) lists accepted and rejected complete inputs.

## Ownership and Enforcement

Producers emit canonical records. Consumers validate JSONL, record shapes, sequence order, message identities, and the consistency of supplied call relationships before using them. Missing terminal records can describe interrupted execution; malformed records are rejected.

Python and TypeScript run the same corpus through their own readers. Producer tests also check emitted records against the schema. No package reads another package's test directory.

There are no generated projections or contract-specific generation tools. Changes to the schema, corpus, specification, and participating readers are reviewed together.

The record schema references [token-usage v1](../token-usage/v1/SPEC.md) for `message.usage_metadata`. Register the [token schema](../token-usage/v1/schemas/token-usage.schema.json) locally by its `$id` when validating records. The trajectory defines which response belongs to each call and what a missing response means.

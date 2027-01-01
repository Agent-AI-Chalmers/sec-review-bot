# Review Runs API contract tools

Language: English | [中文](README.zh.md)

This package generates and checks every artifact derived from the [OpenAPI contract](../v1/openapi.yaml): TypeScript types, operation-route mappings, and committed v1 JSON Schemas. The tools live beside the contract and remain responsible for checking outputs written into other packages.

## Commands

```bash
pnpm run generate
pnpm run check
pnpm run format:check
pnpm run lint
pnpm run lint:contract
pnpm run typecheck
pnpm test
```

`generate` and `check` use the same output descriptions from each generator's `generatedArtifacts()`, avoiding two separately maintained lists. `tools/generated-artifacts.json` lists the generated files. Package tests compare the list with the generators. The repository checker `.github/ci/check-changed-areas.py` verifies that each output triggers contract checks.

## Layout

```text
tools/
  generated-artifacts.json   what this contract derives and where
  src/
    generate.ts              pnpm run generate
    check.ts                 pnpm run check
    generated-artifact.ts    the { output, render } shape
    repo-root.ts             the repository root, for absolute output paths
    generate-types.ts        the API projections (types, error codes, console params)
    generate-schemas.ts      the committed v1 JSON Schemas
    generate-state-machines.ts  TypeScript view of the contract's x-state-machines
  test/
    generated-artifacts.test.ts       manifest ↔ generators
    contract-generation-guards.test.ts  generators fail on input they cannot represent
```

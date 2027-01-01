import { readFileSync } from 'node:fs'
import path from 'node:path'

import * as codegen from '@sec-review-bot/contract-codegen'
import { expect, test, vi } from 'vitest'

import { staleGeneratedArtifacts } from '../src/check.ts'
import { generatedArtifacts as schemas } from '../src/generate-schemas.ts'
import { generatedArtifacts as stateMachines } from '../src/generate-state-machines.ts'
import { generatedArtifacts as types } from '../src/generate-types.ts'
import { REPO_ROOT } from '../src/repo-root.ts'

const MANIFEST_PATH = path.join(
  REPO_ROOT,
  'contracts',
  'review-runs-api',
  'tools',
  'generated-artifacts.json'
)

interface Manifest {
  generators: Array<{
    name: string
    script: string
    code_inputs?: string[]
    inputs: string[]
    outputs: string[]
  }>
}

const ACTUAL_OUTPUTS: Record<string, string[]> = {
  types: types().map((a) => path.relative(REPO_ROOT, a.output)),
  schemas: schemas().map((a) => path.relative(REPO_ROOT, a.output)),
  'state-machines': stateMachines().map((a) => path.relative(REPO_ROOT, a.output))
}

test('every committed artifact matches a fresh render', async () => {
  const stale = await staleGeneratedArtifacts()
  expect(
    stale,
    `these are stale:\n${stale.map((s) => `  ${s.output} -> ${s.command}`).join('\n')}`
  ).toStrictEqual([])
})

test('schemas and state machines pass their declared file paths to the formatter', async () => {
  // A shared style can hide a schema URL or a different consumer's path in a byte comparison.
  const formatter = vi.spyOn(codegen, 'formatGenerated')
  try {
    for (const artifact of [...schemas(), ...stateMachines()]) {
      await artifact.render()
      expect(formatter).toHaveBeenLastCalledWith(artifact.output, expect.any(String))
    }
  } finally {
    formatter.mockRestore()
  }
})

test('the manifest lists exactly the artifacts the generators write', () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as Manifest
  const byName = new Map(manifest.generators.map((g) => [g.name, g.outputs]))
  expect(
    [...byName.keys()].sort(),
    'the manifest lists a different set of generators than the code has'
  ).toStrictEqual(Object.keys(ACTUAL_OUTPUTS).sort())
  for (const [name, outputs] of Object.entries(ACTUAL_OUTPUTS)) {
    expect(
      [...(byName.get(name) ?? [])].sort(),
      `manifest outputs for ${name} do not match the generator`
    ).toStrictEqual([...outputs].sort())
  }
})

test('every file the manifest names exists', () => {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as Manifest
  for (const generator of manifest.generators) {
    for (const file of [
      generator.script,
      ...(generator.code_inputs ?? []),
      ...generator.inputs,
      ...generator.outputs
    ]) {
      expect(
        () => readFileSync(path.join(REPO_ROOT, file)),
        `${file} is listed in the manifest but cannot be read`
      ).not.toThrow()
    }
  }
})

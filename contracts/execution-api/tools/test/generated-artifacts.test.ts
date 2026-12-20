// This family's manifest must match what the generators write, and CI must trigger on it.
//
// `generated-artifacts.json` lists what is derived from this family's contract and where it
// lands. If it drifts from the generators it guards nothing, so the manifest and the code
// check each other rather than each being trusted alone.
import { readFileSync } from 'node:fs'
import path from 'node:path'

import { parseSync } from 'oxc-parser'
import { ScriptTarget } from 'typescript/ast'
import { createFileSystemWithLib } from 'typescript/fs'
import { API, formatDiagnostics } from 'typescript/sync'
import { expect, test } from 'vitest'
import { parse } from 'yaml'

import { staleGeneratedArtifacts } from '../src/check.js'
import {
  generatedArtifacts as payloadTypes,
  renderExecutionApiDeclarations,
  renderWorkflowInputDeclarations,
  EXECUTION_API_VERSION
} from '../src/generate-api-types.js'
import {
  REVIEW_RUNS_OUTPUT_PATH,
  generatedArtifacts as types,
  renderExecutionApiTypes
} from '../src/generate-types.js'
import { REPO_ROOT } from '../src/repo-root.js'

const MANIFEST_PATH = path.join(
  REPO_ROOT,
  'contracts',
  'execution-api',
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

function exportedTypeNames(source: string): Set<string> {
  const { program, errors } = parseSync('generated.ts', source)
  expect(errors).toStrictEqual([])
  const names = new Set<string>()
  for (const statement of program.body) {
    if (statement.type !== 'ExportNamedDeclaration') {
      continue
    }
    const declaration = statement.declaration
    if (
      declaration?.type === 'TSInterfaceDeclaration' ||
      declaration?.type === 'TSTypeAliasDeclaration'
    ) {
      names.add(declaration.id.name)
    }
  }
  return names
}

const WORKFLOW_INPUT_TYPES = [
  'IssueReviewInput',
  'PullRequestReviewInput',
  'RepositoryReviewInput'
] as const

function assertHasWorkflowInputs(names: Set<string>): void {
  for (const name of WORKFLOW_INPUT_TYPES) {
    expect.assert(names.has(name), `generated declarations do not export ${name}`)
  }
}

test('the HTTP contract is a hand-maintained YAML source, not a service projection', () => {
  const sourcePath = path.join(REPO_ROOT, 'contracts', 'execution-api', 'v1', 'openapi.yaml')
  const contract = parse(readFileSync(sourcePath, 'utf8')) as {
    openapi?: unknown
    info?: { version?: unknown }
    'x-contract-source'?: unknown
  }
  expect(contract.openapi).toBe('3.1.0')
  expect(contract.info?.version).toBe(EXECUTION_API_VERSION)
  expect(contract['x-contract-source']).toBe('hand-maintained')
})

test('contract declaration projections expose only the types each consumer owns', async () => {
  const workflowInputs = exportedTypeNames(await renderWorkflowInputDeclarations())
  const executionApi = exportedTypeNames(await renderExecutionApiDeclarations())

  assertHasWorkflowInputs(workflowInputs)
  expect(workflowInputs.has('ReviewRecord')).toBe(false)
  expect(workflowInputs.has('FileChange')).toBe(false)

  assertHasWorkflowInputs(executionApi)
  expect(executionApi.has('ReviewRecord')).toBe(true)
  expect(executionApi.has('FileChange')).toBe(true)
})

test('the Execution API projection remains limited to workflow inputs', async () => {
  const names = exportedTypeNames(await renderExecutionApiTypes(REVIEW_RUNS_OUTPUT_PATH))

  assertHasWorkflowInputs(names)
  expect(names.has('ReviewRecord')).toBe(false)
  expect(names.has('FileChange')).toBe(false)
})

test('generated workflow mappings support correctly typed consumer requests', async () => {
  const consumerPath = path.resolve(import.meta.dirname, 'fixtures/workflow-input-consumer.ts')
  const output = path.resolve(import.meta.dirname, 'fixtures/generated.ts')
  using api = new API()
  using snapshot = api.createSnapshot({
    fileSystem: createFileSystemWithLib([
      [output, await renderExecutionApiTypes(REVIEW_RUNS_OUTPUT_PATH)],
      [consumerPath, readFileSync(consumerPath, 'utf8')]
    ]),
    createPrograms: [
      {
        rootFiles: [consumerPath],
        compilerOptions: {
          noEmit: true,
          strict: true,
          target: ScriptTarget.ESNext
        }
      }
    ]
  })
  using program = snapshot.operation.createdPrograms[0]
  const diagnostics = [
    ...program.getGlobalDiagnostics(),
    ...program.getProgramDiagnostics(),
    ...program.getSyntacticDiagnostics(),
    ...program.getSemanticDiagnostics()
  ]
  expect(diagnostics, formatDiagnostics(diagnostics, api)).toEqual([])
})

const ACTUAL_OUTPUTS: Record<string, string[]> = {
  types: types().map((a) => path.relative(REPO_ROOT, a.output)),
  'payload-types': payloadTypes().map((a) => path.relative(REPO_ROOT, a.output))
}

test('every committed artifact matches a fresh render', async () => {
  const stale = await staleGeneratedArtifacts()
  expect(
    stale,
    `these are stale:\n${stale.map((s) => `  ${s.output} -> ${s.command}`).join('\n')}`
  ).toStrictEqual([])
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
  for (const generator of (JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as Manifest)
    .generators) {
    for (const file of [
      generator.script,
      ...(generator.code_inputs ?? []),
      ...generator.inputs,
      ...generator.outputs
    ]) {
      expect(
        () => readFileSync(path.join(REPO_ROOT, file), 'utf8'),
        `${file} is listed in the manifest but cannot be read`
      ).not.toThrow()
    }
  }
})

test('the workflow byte limit is projected from common.schema.json', () => {
  const common = JSON.parse(
    readFileSync(
      path.join(
        REPO_ROOT,
        'contracts',
        'execution-api',
        EXECUTION_API_VERSION,
        'schemas',
        'common.schema.json'
      ),
      'utf8'
    )
  ) as { $defs: { workflowInputBytes: { const: number } } }
  const generated = readFileSync(
    path.join(
      REPO_ROOT,
      'apps',
      'github-integration',
      'src',
      'execution',
      'execution-api-types.generated.ts'
    ),
    'utf8'
  )
  expect(generated).toMatch(
    new RegExp(
      `export const MAX_WORKFLOW_INPUT_BYTES = ${common.$defs.workflowInputBytes.const}(?:\\n|$)`
    )
  )
})

test('the selected workflow schemas declare the generated contract version', () => {
  for (const schemaName of [
    'issue-review-input.schema.json',
    'pull-request-review-input.schema.json',
    'repository-review-input.schema.json'
  ]) {
    const schema = JSON.parse(
      readFileSync(
        path.join(
          REPO_ROOT,
          'contracts',
          'execution-api',
          EXECUTION_API_VERSION,
          'schemas',
          schemaName
        ),
        'utf8'
      )
    ) as { properties?: { api_version?: { const?: unknown } } }
    expect(
      schema.properties?.api_version?.const,
      `${schemaName} disagrees with the selected workflow contract version`
    ).toBe(EXECUTION_API_VERSION)
  }
})

/** Does any glob in `patterns` cover `filePath`? Supports `**` and `*`; exact strings match. */
function globCovers(patterns: string[], filePath: string): boolean {
  return patterns.some((pattern) => {
    if (pattern === filePath) {
      return true
    }
    const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    const regex = new RegExp(
      '^' +
        escaped
          .replace(/\*\*/g, '\uE000')
          .replace(/\*/g, '[^/]*')
          .replace(/\uE000/g, '.*') +
        '$'
    )
    return regex.test(filePath)
  })
}

test('the contract-tools CI filter triggers on every artifact of this family', () => {
  // The tool's staleness check runs in the contract-tools job, so its change filter has to fire
  // for a hand edit of any artifact this family produces — including the projections that land in
  // other packages. `.github/ci/changed-areas.yml` is CI's single source for this (read directly
  // by `dorny/paths-filter`; `.github/ci/check-changed-areas.mjs` guards the model itself).

  const filters = parse(
    readFileSync(path.join(REPO_ROOT, '.github', 'ci', 'changed-areas.yml'), 'utf8')
  ) as Record<string, string[]>
  const patterns = filters['contract-tools'] ?? []
  expect.assert(patterns.length > 0, 'no patterns for the contract-tools area')

  const required = (JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as Manifest).generators.flatMap(
    (generator) => generator.outputs
  )
  for (const output of required) {
    expect.assert(
      globCovers(patterns, output),
      `the contract-tools CI filter does not cover ${output}; a hand edit of it would run no ` +
        'job that detects the drift'
    )
  }
})

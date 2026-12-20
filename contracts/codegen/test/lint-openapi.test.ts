import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import spectralCore from '@stoplight/spectral-core'
import { afterEach, expect, test } from 'vitest'
import { stringify } from 'yaml'

import { lintOpenApi } from '../src/lint-openapi.js'

const directories: string[] = []

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true }))
  )
})

function document(operation: Record<string, unknown> = {}, method = 'get') {
  return {
    openapi: '3.1.0',
    info: { title: 'Lint policy', version: '1.0.0', description: 'Contract lint fixtures.' },
    paths: {
      '/probe': {
        [method]: {
          operationId: 'probe',
          description: 'Probe operation.',
          security: [],
          responses: {
            '200': { description: 'Success' },
            '500': { description: 'Internal error' }
          },
          ...operation
        }
      }
    }
  }
}

async function fixture(content: unknown) {
  const directory = await mkdtemp(join(tmpdir(), 'openapi-lint-'))
  directories.push(directory)
  const filename = join(directory, 'openapi.yaml')
  await writeFile(filename, typeof content === 'string' ? content : stringify(content))
  return filename
}

async function codes(operation: Record<string, unknown>, method = 'get') {
  return (await lintOpenApi(await fixture(document(operation, method)))).map((item) => item.code)
}

test('accepts explicitly public operations without root security or optional metadata', async () => {
  expect(await lintOpenApi(await fixture(document()))).toEqual([])
})

test.each(['get', 'post', 'put', 'patch', 'delete'])(
  'requires explicit security for %s',
  async (method) => {
    expect(await codes({ security: undefined }, method)).toContain('operation-requires-security')
  }
)

test('root security does not hide a missing per-operation declaration', async () => {
  const spec = { ...document({ security: undefined }), security: [] }
  const findings = await lintOpenApi(await fixture(spec))
  expect(findings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: 'operation-requires-security',
        severity: 0,
        path: ['paths', '/probe', 'get']
      })
    ])
  )
})

test.each([null, 'public', {}])('rejects a non-array security value: %j', async (security) => {
  expect(await codes({ security })).toContain('operation-requires-security')
})

test('preserves the custom rules method scope', async () => {
  const findings = await codes({ security: undefined, responses: {} }, 'options')
  expect(findings).not.toContain('operation-requires-security')
  expect(findings).not.toContain('operation-declares-server-errors')
})

test('response ranges and defaults do not replace explicit server-error status keys', async () => {
  const findings = await lintOpenApi(
    await fixture(
      document({
        requestBody: { content: { 'application/json': { schema: { type: 'object' } } } },
        responses: {
          '200': { description: 'Success' },
          '5XX': { description: 'Server errors' },
          default: { description: 'Other errors' }
        }
      })
    )
  )
  expect(findings.filter((item) => item.code === 'operation-declares-server-errors')).toHaveLength(
    2
  )
})

test('requires 413 only when the operation reads a request body', async () => {
  const requestBody = { content: { 'application/json': { schema: { type: 'object' } } } }
  expect(await codes({ requestBody })).toContain('operation-declares-server-errors')
  expect(
    await codes({
      requestBody,
      responses: {
        '200': { description: 'Success' },
        '500': { description: 'Internal' },
        '413': { description: 'Too large' }
      }
    })
  ).not.toContain('operation-declares-server-errors')
})

test('retains standard rules, warning severity, and actionable source locations', async () => {
  const filename = await fixture(document({ operationId: undefined, description: undefined }))
  const findings = await lintOpenApi(filename)
  expect(findings).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: 'operation-operationId', severity: 0, source: filename }),
      expect.objectContaining({ code: 'operation-description', severity: 1, source: filename })
    ])
  )
  expect(
    findings.every((item) => item.range.start.line >= 0 && item.range.start.character >= 0)
  ).toBe(true)
})

test('reports unresolved references and malformed YAML', async () => {
  expect(
    await codes({
      responses: {
        '200': { description: 'Success' },
        '500': { $ref: '#/components/responses/Missing' }
      }
    })
  ).toContain('invalid-ref')
  const findings = await lintOpenApi(await fixture('openapi: [\n'))
  expect(
    findings.some((item) => item.severity === spectralCore.getDiagnosticSeverity('error'))
  ).toBe(true)
})

function cli(args: string[]) {
  return spawnSync(
    process.execPath,
    ['--import', 'tsx', join(import.meta.dirname, '../src/lint-openapi-cli.ts'), ...args],
    { encoding: 'utf8' }
  )
}

test('CLI passes warnings and fails errors while printing locations', async () => {
  const warning = cli([await fixture(document({ description: undefined }))])
  expect(warning.status).toBe(0)
  expect(warning.stdout).toMatch(/openapi\.yaml:\d+:\d+ warning operation-description:/)
  const failure = cli([await fixture(document({ security: undefined }))])
  expect(failure.status).toBe(1)
  expect(failure.stdout).toMatch(/openapi\.yaml:\d+:\d+ error operation-requires-security:/)
})

test('CLI rejects missing arguments, extra arguments, and unreadable inputs', () => {
  for (const args of [[], ['one', 'two'], [join(import.meta.dirname, 'missing-openapi.yaml')]]) {
    const result = cli(args)
    expect(result.status).toBe(1)
    expect(result.stderr.length).toBeGreaterThan(0)
  }
})

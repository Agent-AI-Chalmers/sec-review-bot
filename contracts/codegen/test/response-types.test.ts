import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ScriptTarget } from 'typescript/ast'
import { createFileSystemWithLib } from 'typescript/fs'
import { API, formatDiagnostics } from 'typescript/sync'
import { expect, test } from 'vitest'

import { renderOpenApiTypes } from '../src/index.js'

const response = (schema: string) => ({
  description: schema,
  content: {
    'application/json': { schema: { $ref: `#/components/schemas/${schema}` } }
  }
})

const object = (property: string, type: string) => ({
  type: 'object',
  required: [property],
  properties: { [property]: { type } }
})

const components = {
  responses: { SharedResponse: response('Shared') },
  schemas: {
    HealthResponse: {
      type: 'object',
      required: ['status'],
      properties: { status: { type: 'string', enum: ['ok'] } }
    },
    Shared: { description: '响应 🧭 Shared', ...object('revision', 'integer') },
    Other: object('pending', 'boolean'),
    Failure: object('error', 'string')
  }
}

/** Render a one-off contract with the shared components and the given paths. */
async function render(
  paths: Record<string, unknown>
): Promise<{ directory: string; types: string }> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'contract-response-types-'))
  const spec = path.join(directory, 'openapi.json')
  await writeFile(
    spec,
    JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'Response selection', version: '1' },
      paths,
      components
    })
  )
  try {
    return { directory, types: await renderOpenApiTypes(spec) }
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
}

test('operation maps expose only successful bodies under distinct names', async () => {
  // Compile the consumer-visible types instead of pinning declaration text. Error bodies
  // must never become a success type, and a bodiless 2xx must be void rather than unknown.
  const { directory, types } = await render({
    '/health': {
      get: { operationId: 'health', responses: { '200': response('HealthResponse') } }
    },
    '/success': {
      get: {
        operationId: 'withSuccess',
        responses: {
          '200': response('Shared'),
          '201': response('Shared'),
          '202': response('Other'),
          '204': { description: 'No body' },
          '400': response('Failure')
        }
      }
    },
    '/no-content': {
      delete: {
        operationId: 'noContent',
        responses: { '204': { description: 'Deleted' }, '400': response('Failure') }
      }
    },
    '/items/{itemId}': {
      get: {
        operationId: 'referenced',
        parameters: [{ name: 'itemId', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { $ref: '#/components/responses/SharedResponse' },
          '404': response('Failure')
        }
      }
    },
    // spectral:oas allows any URL-safe operationId, so map keys must not assume identifiers.
    '/hyphenated': {
      get: { operationId: 'get-item', responses: { '200': response('Shared') } }
    },
    '/single': {
      get: {
        operationId: 'singleSuccess',
        responses: { '200': response('Shared'), '400': response('Failure') }
      }
    }
  })
  try {
    const output = path.resolve(import.meta.dirname, 'fixtures/generated.ts')
    const assertionsPath = path.resolve(import.meta.dirname, 'fixtures/response-type-assertions.ts')
    const assertions = await readFile(assertionsPath, 'utf8')
    using api = new API()
    using snapshot = api.createSnapshot({
      fileSystem: createFileSystemWithLib([
        [output, types],
        [assertionsPath, assertions]
      ]),
      createPrograms: [
        {
          rootFiles: [assertionsPath],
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
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

// Each of these would otherwise yield a success type that misstates the contract:
// an error body or void for an operation that never succeeds, void for a body of
// unknown shape, or a content-type envelope instead of a plain body.
test.each([
  {
    name: 'no 2xx response',
    responses: { '400': response('Failure'), default: response('Failure') },
    error: /declares no 2xx response/
  },
  {
    name: '2xx content without a schema',
    responses: { '200': { description: 'Opaque', content: { 'application/json': {} } } },
    error: /must declare a schema/
  },
  {
    name: 'several 2xx content types',
    responses: {
      '200': {
        description: 'Either',
        content: {
          'application/json': { schema: { $ref: '#/components/schemas/Shared' } },
          'text/plain': { schema: { type: 'string' } }
        }
      }
    },
    error: /multiple response content types/
  },
  {
    name: 'a 2XX status range',
    responses: { '2XX': response('Shared') },
    error: /status ranges/
  },
  {
    name: 'a response reference outside components.responses',
    responses: { '200': { $ref: './shared.yaml#/Shared' } },
    error: /Unsupported response reference/
  }
])('generation rejects $name', async ({ responses, error }) => {
  await expect(render({ '/item': { get: { operationId: 'item', responses } } })).rejects.toThrow(
    error
  )
})

test('generation rejects a path item reference instead of dropping its operations', async () => {
  await expect(render({ '/item': { $ref: './items.yaml#/item' } })).rejects.toThrow(
    /path item references are not supported/
  )
})

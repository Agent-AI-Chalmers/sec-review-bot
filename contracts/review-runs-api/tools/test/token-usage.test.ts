import { readFileSync } from 'node:fs'
import path from 'node:path'

import { expect, test } from 'vitest'
import { parse } from 'yaml'

import { REPO_ROOT, SPEC_PATH, type OpenApiDocument } from '../src/generate-types.js'

test('the self-contained ExecutionTokenUsage schema matches token-usage v1', () => {
  // Review Runs deploys openapi.yaml alone. Only the explanatory text can differ.
  const schemaPath = path.join(
    REPO_ROOT,
    'contracts/token-usage/v1/schemas/token-usage.schema.json'
  )
  const validationRules = (key: unknown, value: unknown) =>
    typeof key === 'string' && ['$schema', '$id', 'title', 'description'].includes(key)
      ? undefined
      : value
  const expected: unknown = JSON.parse(readFileSync(schemaPath, 'utf8'), validationRules)
  const api = parse(readFileSync(SPEC_PATH, 'utf8'), validationRules) as OpenApiDocument
  expect(api.components?.schemas?.ExecutionTokenUsage).toStrictEqual(expected)
})

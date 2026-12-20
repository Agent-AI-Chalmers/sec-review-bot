import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import spectralCore, { type RulesetFunction } from '@stoplight/spectral-core'
import spectralParsers from '@stoplight/spectral-parsers'
import spectralRulesets from '@stoplight/spectral-rulesets'

const { Document, Spectral, Ruleset } = spectralCore
const { Yaml } = spectralParsers
const { oas } = spectralRulesets

interface Operation {
  security?: unknown
  responses?: Record<string, unknown>
  requestBody?: unknown
}

// Explicit [] records a deliberate public operation; inherited root security is insufficient.
const operationRequiresSecurity: RulesetFunction<Operation> = (operation, _options, context) => {
  if (Array.isArray(operation.security)) {
    return
  }
  const path = context.path[context.path.length - 2]
  return [
    {
      message: `${path} must declare a security requirement (use \`security: []\` if it is deliberately public).`,
      path: [...context.path, 'security']
    }
  ]
}

// Require exact status keys without coupling the rule to particular shared response references.
const operationDeclaresServerErrors: RulesetFunction<Operation> = (
  operation,
  _options,
  context
) => {
  const responses = operation.responses ?? {}
  const problems = []
  if (responses['500'] === undefined) {
    problems.push({
      message: 'operation must declare a `500` response (any internal fault can return it).',
      path: [...context.path, 'responses']
    })
  }
  if (operation.requestBody !== undefined && responses['413'] === undefined) {
    problems.push({
      message: 'operation reads a request body, so it must declare a `413` response.',
      path: [...context.path, 'responses']
    })
  }
  return problems
}

/** Lint one contract with the shared OpenAPI policy, without a ruleset bundler. */
export async function lintOpenApi(filename: string) {
  const source = resolve(filename)
  const spectral = new Spectral()
  spectral.setRuleset({
    // Validate the published ruleset: its inferred declaration is wider than RulesetDefinition.
    extends: [new Ruleset(oas).definition],
    rules: {
      'operation-operationId': 'error',
      'operation-tags': 'off',
      'operation-description': 'warn',
      'oas3-api-servers': 'off',
      'info-contact': 'off',
      'operation-requires-security': {
        description:
          'Every operation must declare a security requirement (`security: []` if deliberately public).',
        message: '{{error}}',
        severity: 'error',
        given: '$.paths[*][get,post,put,patch,delete]',
        then: { function: operationRequiresSecurity }
      },
      'operation-declares-server-errors': {
        description: 'Every operation must declare `500`, and `413` when it reads a request body.',
        message: '{{error}}',
        severity: 'error',
        given: '$.paths[*][get,post,put,patch,delete]',
        then: { function: operationDeclaresServerErrors }
      }
    }
  })
  return spectral.run(new Document(await readFile(source, 'utf8'), Yaml, source))
}

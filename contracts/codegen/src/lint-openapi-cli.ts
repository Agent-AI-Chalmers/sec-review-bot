#!/usr/bin/env -S node --import tsx
import spectralCore from '@stoplight/spectral-core'

import { lintOpenApi } from './lint-openapi.js'

const [filename, ...extra] = process.argv.slice(2)
if (filename === undefined || extra.length > 0) {
  console.error('Usage: lint-openapi <openapi.yaml>')
  process.exitCode = 1
} else {
  try {
    const diagnostics = await lintOpenApi(filename)
    const severities = ['error', 'warning', 'info', 'hint']
    for (const diagnostic of diagnostics) {
      const { start } = diagnostic.range
      console.log(
        `${diagnostic.source ?? filename}:${start.line + 1}:${start.character + 1} ${severities[diagnostic.severity]} ${diagnostic.code}: ${diagnostic.message}`
      )
    }
    if (
      diagnostics.some(
        (diagnostic) => diagnostic.severity === spectralCore.getDiagnosticSeverity('error')
      )
    ) {
      process.exitCode = 1
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}

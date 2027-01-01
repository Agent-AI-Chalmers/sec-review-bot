import fs from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { format, type OxfmtConfig } from 'oxfmt'

const config = new URL('../../../.oxfmtrc.json', import.meta.url)

/** The CLI selects files and applies overrides. The format API takes only resolved options. */
export async function formatGenerated(file: string, source: string): Promise<string> {
  const output = path.resolve(file)
  const { overrides = [], ...options } = JSON.parse(
    await fs.readFile(config, 'utf8')
  ) as OxfmtConfig
  delete options.ignorePatterns
  for (const { files, options: settings, ...extra } of overrides) {
    if (!isDeepStrictEqual(files, ['*.md']) || Object.keys(extra).length > 0) {
      throw new Error(`Unsupported formatter overrides for generated output: ${config.pathname}`)
    }
    if (output.endsWith('.md')) {
      Object.assign(options, settings)
    }
  }
  const result = await format(output, source, options)
  if (result.errors.length > 0) {
    throw new Error(`Failed to format ${output}: ${JSON.stringify(result.errors)}`)
  }
  return result.code
}

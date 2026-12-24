import { readFileSync } from 'node:fs'
import path from 'node:path'

import { CONTRACTS_ROOT } from './project-paths.js'

export function tokenUsageFixture(name: string): unknown {
  return JSON.parse(
    readFileSync(path.join(CONTRACTS_ROOT, 'token-usage', 'v1', 'fixtures', name), 'utf8')
  ) as unknown
}

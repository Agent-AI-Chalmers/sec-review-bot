import { readFileSync } from 'node:fs'
import path from 'node:path'

import type { IssueReviewInput } from '../src/execution-api-types.generated.ts'
import { EXECUTION_API_VERSION } from '../src/execution-api-version.ts'
import { CONTRACTS_ROOT } from './project-paths.ts'

export function contractFixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      path.join(CONTRACTS_ROOT, 'execution-api', EXECUTION_API_VERSION, 'fixtures', name),
      'utf8'
    )
  )
}

export const issueInput = contractFixture('issue-review-input.json') as IssueReviewInput

export const archive = {
  kind: 'execution_archive',
  uri: 's3://sec-review/runs/run-1/artifacts/execution-archive.v1.tar.zst',
  media_type: 'application/tar+zstd',
  digest: `sha256:${'a'.repeat(64)}`,
  size_bytes: 42
} as const

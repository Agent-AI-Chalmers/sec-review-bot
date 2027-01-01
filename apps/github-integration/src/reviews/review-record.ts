import { assertReviewRecord } from '../execution/execution-api-schema.ts'
import type { ReviewRecord } from '../execution/execution-api-types.generated.ts'

export type { ReviewRecord }

export function parseReviewRecord(value: unknown): ReviewRecord {
  assertReviewRecord(value)
  return value as ReviewRecord
}

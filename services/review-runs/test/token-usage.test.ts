import { expect, test } from 'vitest'

import { TokenUsageTotals, type TokenUsage } from '../src/statistics/token-usage.js'
import { tokenUsageFixture } from './contract-fixtures.js'

const cases = tokenUsageFixture('aggregation.json') as {
  name: string
  calls: (TokenUsage | null)[]
  complete_token_call_count: number
  partial_tokens: number | null
  token_usage: TokenUsage
}[]

test.for(cases)('token usage aggregation: $name', (sample) => {
  const totals = new TokenUsageTotals()
  for (const usage of sample.calls) {
    totals.add(usage)
  }
  expect(totals.callCount).toBe(sample.calls.length)
  expect(totals.completeTokenCallCount).toBe(sample.complete_token_call_count)
  expect(totals.partialTokens).toBe(sample.partial_tokens)
  expect(totals.tokenUsage).toStrictEqual(sample.token_usage)
})

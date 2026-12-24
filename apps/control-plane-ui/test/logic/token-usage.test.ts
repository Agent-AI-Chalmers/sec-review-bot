import { expect, test } from 'vitest'

import {
  buildTrajectoryDocument,
  type TrajectoryEvent
} from '../../browser/features/trajectory/trajectory-model.js'
import { isTokenUsage, type TokenUsage } from '../../shared/token-usage.js'
import { validateTrajectoryEvent } from '../../shared/trajectory-events.js'
import { tokenUsageFixture } from '../support/contract-fixtures.js'

const { cases } = tokenUsageFixture('manifest.json') as {
  cases: { name: string; expect: 'accept' | 'reject_shape' | 'reject_values'; usage: unknown }[]
}

test.for(cases)('token usage v1: $name', ({ usage, expect: outcome }) => {
  expect(isTokenUsage(usage)).toBe(outcome === 'accept')
  const event = {
    seq: 1,
    event: 'message',
    message: { id: 'm', role: 'assistant', content: '', usage_metadata: usage }
  }
  if (usage === null || outcome === 'accept') {
    expect(validateTrajectoryEvent(event)).toStrictEqual(event)
  } else {
    expect(() => validateTrajectoryEvent(event)).toThrow('invalid_trajectory_artifact')
  }
})

const aggregation = tokenUsageFixture('aggregation.json') as {
  name: string
  calls: (TokenUsage | null)[]
  complete_token_call_count: number
  partial_tokens: number | null
  token_usage: TokenUsage
}[]

test.for(aggregation)('trajectory token totals: $name', (sample) => {
  const events: TrajectoryEvent[] = [{ seq: 1, event: 'model_calls_start' }]
  for (const usage of sample.calls) {
    const call_id = String(events.length)
    events.push({ seq: events.length + 1, event: 'model_call_start', call_id })
    if (usage !== null) {
      events.push({
        seq: events.length + 1,
        event: 'message',
        call_id,
        message: { id: call_id, role: 'assistant', content: '', usage_metadata: usage }
      })
      events.push({ seq: events.length + 1, event: 'model_call_end', call_id, message_id: call_id })
    }
  }
  const document = buildTrajectoryDocument(events)
  expect(document.totalUsage).toStrictEqual(sample.token_usage)
  expect(document.partialTokens).toBe(sample.partial_tokens)
  expect(document.recordedCalls).toStrictEqual(
    sample.calls.length
      ? { count: sample.calls.length, complete: sample.complete_token_call_count }
      : null
  )
})

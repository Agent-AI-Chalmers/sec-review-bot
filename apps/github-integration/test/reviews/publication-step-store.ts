import { vi } from 'vitest'

import type { PublicationStepRecord, PublicationStepStore } from '../../src/review-runs/client.ts'

export function publicationStep(
  step_key: string,
  overrides: Partial<PublicationStepRecord> = {}
): PublicationStepRecord {
  return {
    step_key,
    status: 'pending',
    attempt_count: 0,
    last_attempt_at: null,
    unresolved_recovery_count: 0,
    remote_object_id: null,
    remote_object_url: null,
    failure_code: null,
    failure_message: null,
    ...overrides
  }
}

export function publicationStepStore(steps: PublicationStepRecord[]) {
  return {
    initializePublicationSteps: vi
      .fn<PublicationStepStore['initializePublicationSteps']>()
      .mockResolvedValue(undefined),
    listPublicationSteps: vi
      .fn<PublicationStepStore['listPublicationSteps']>()
      .mockResolvedValue(steps),
    requirePublicationStepClaim: vi
      .fn<PublicationStepStore['requirePublicationStepClaim']>()
      .mockResolvedValue(undefined),
    completePublicationStep: vi
      .fn<PublicationStepStore['completePublicationStep']>()
      .mockResolvedValue(true),
    settleExhaustedPublicationStep: vi
      .fn<PublicationStepStore['settleExhaustedPublicationStep']>()
      .mockResolvedValue(true),
    failPublicationStep: vi
      .fn<PublicationStepStore['failPublicationStep']>()
      .mockResolvedValue(true)
  } satisfies PublicationStepStore
}

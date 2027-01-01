import type { PublicationStepErrorCode } from './error-codes.generated.ts'

/** Execution may have accepted the submission. Check execution.status for the current outcome. */
export const SUBMISSION_STATE_UNCERTAIN = 'SUBMISSION_STATE_UNCERTAIN'

// GitHub Integration must classify these as non-retryable (publication-error-code-alignment.test.ts).
// The generated type checks values. error-codes.test.ts checks that every contract code is mapped.
export const PUBLICATION_STEP_ERROR_CODES = {
  set_duplicate: 'PUBLICATION_STEP_SET_DUPLICATE',
  set_changed: 'PUBLICATION_STEP_SET_CHANGED',
  retry_exhausted: 'PUBLICATION_STEP_RETRY_EXHAUSTED',
  not_claimable: 'PUBLICATION_STEP_NOT_CLAIMABLE'
} as const satisfies Record<string, PublicationStepErrorCode>

export class DeterministicReviewRunError extends Error {
  readonly code: PublicationStepErrorCode

  constructor(message: string, code: PublicationStepErrorCode, options: ErrorOptions = {}) {
    super(message, options)
    this.name = 'DeterministicReviewRunError'
    this.code = code
  }
}

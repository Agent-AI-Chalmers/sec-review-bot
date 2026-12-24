const EMPTY_SUMS = {
  input_tokens: 0,
  output_tokens: 0,
  total_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  reasoning_tokens: 0
}

export type TokenUsage = Record<keyof typeof EMPTY_SUMS, number | null>
export const TOKEN_FIELDS = Object.keys(EMPTY_SUMS) as readonly (keyof TokenUsage)[]

export function tokenCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

/** Accumulate one selection of normalized calls, including missing measurements. */
export class TokenUsageTotals {
  callCount = 0
  completeTokenCallCount = 0
  private readonly sums = { ...EMPTY_SUMS }
  private readonly reported = { ...EMPTY_SUMS }

  add(usage: TokenUsage | null): void {
    this.callCount += 1
    if (usage === null) {
      return
    }
    if (usage.input_tokens !== null && usage.output_tokens !== null) {
      this.completeTokenCallCount += 1
    }
    for (const field of TOKEN_FIELDS) {
      const count = usage[field]
      if (count !== null) {
        this.sums[field] += count
        this.reported[field] += 1
      }
    }
  }

  get tokenUsage(): TokenUsage {
    const usage: TokenUsage = { ...this.sums }
    for (const field of TOKEN_FIELDS) {
      usage[field] =
        this.callCount > 0 && this.reported[field] === this.callCount
          ? tokenCount(this.sums[field])
          : null
    }
    return usage
  }

  get partialTokens(): number | null {
    if (this.completeTokenCallCount === this.callCount) {
      return null
    }
    if (!this.reported.input_tokens && !this.reported.output_tokens) {
      return null
    }
    return tokenCount(this.sums.input_tokens + this.sums.output_tokens)
  }
}

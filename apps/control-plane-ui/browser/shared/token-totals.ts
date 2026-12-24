import { TOKEN_FIELDS, type TokenUsage } from '../../shared/token-usage.js'

/** Strict field totals apply to both individual measurements and pre-aggregated groups. */
export function sumTokenUsage(records: (TokenUsage | null)[]): TokenUsage {
  const sum = (field: keyof TokenUsage): number | null => {
    let total = 0
    for (const record of records) {
      const value = record?.[field]
      if (value == null) {
        return null
      }
      total += value
    }
    return records.length && Number.isSafeInteger(total) ? total : null
  }
  return Object.fromEntries(TOKEN_FIELDS.map((field) => [field, sum(field)])) as TokenUsage
}

/** A group total loses one-sided measurements. Only use individual records here. */
export function summarizeTokenCalls(records: (TokenUsage | null)[]) {
  const totalUsage = sumTokenUsage(records)
  let complete = 0
  let known: number | null = null
  for (const record of records) {
    const input = record?.input_tokens
    const output = record?.output_tokens
    if (input != null && output != null) {
      complete += 1
    }
    if (input != null || output != null) {
      known = (known ?? 0) + (input ?? 0) + (output ?? 0)
    }
  }
  return {
    totalUsage,
    complete,
    partialTokens: totalUsage.total_tokens === null && Number.isSafeInteger(known) ? known : null
  }
}

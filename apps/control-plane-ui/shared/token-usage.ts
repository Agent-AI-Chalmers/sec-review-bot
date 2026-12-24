// The browser and the artifact reader both validate token-usage v1.
export const TOKEN_FIELDS = [
  'input_tokens',
  'output_tokens',
  'total_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'reasoning_tokens'
] as const

export type TokenUsage = Record<(typeof TOKEN_FIELDS)[number], number | null>

export function isTokenUsage(value: unknown): value is TokenUsage {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== TOKEN_FIELDS.length
  ) {
    return false
  }
  const usage = value as TokenUsage
  for (const field of TOKEN_FIELDS) {
    const count = usage[field]
    if (
      !Object.hasOwn(usage, field) ||
      (count !== null && (!Number.isSafeInteger(count) || count < 0))
    ) {
      return false
    }
  }
  const { input_tokens: input, output_tokens: output, reasoning_tokens: reasoning } = usage
  const cache = (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)
  return (
    usage.total_tokens === (input === null || output === null ? null : input + output) &&
    (input === null || cache <= input) &&
    (output === null || reasoning === null || reasoning <= output)
  )
}

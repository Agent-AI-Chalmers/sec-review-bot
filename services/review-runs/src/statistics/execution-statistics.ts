import crypto from 'node:crypto'

// Review Runs intentionally owns this allowlist because it decides what enters review totals.
// Keep it aligned with agents/src/sec_review_agents/runtime/agent_names.py when agents change.
export const REVIEW_AGENT_NAMES = new Set([
  'repository-discovery',
  'repository-triager',
  'issue-analyzer',
  'pull-request-analyzer',
  'repository-analyzer',
  'issue-mitigator',
  'issue-mitigator-self-check',
  'pull-request-mitigator',
  'repository-mitigator',
  'issue-verifier',
  'pull-request-verifier',
  'repository-verifier',
  'issue-single-agent',
  'repository-cvss-v4-scorer',
  'repository-delivery-planner',
  'patch-synthesizer'
])

export const TOKEN_FIELDS = [
  'input_tokens',
  'output_tokens',
  'total_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'reasoning_tokens'
] as const

type TokenField = (typeof TOKEN_FIELDS)[number]
export type TokenUsage = Record<TokenField, number | null>

export interface LangfuseObservation {
  id: string
  traceId: string
  metadata: Record<string, unknown>
  model?: string
  usageDetails?: Record<string, unknown>
}

export interface ExecutionStatisticsRead {
  roots: LangfuseObservation[]
  generations: LangfuseObservation[]
  excludedNonReviewRootCount: number
}

export interface ExecutionStatisticsGroup {
  agentName: string
  caseId: string | null
  deliveryId: string | null
  agentPhase: string | null
  feedbackRetryIndex: number | null
  batchIndex: number | null
  chunkId: string | null
  provider: string
  model: string | null
  modelCallCount: number
  usageReportedCallCount: number
  tokenUsage: TokenUsage
}

export interface ExecutionStatisticsSnapshot {
  observationSetHash: string
  rootTraceCount: number
  excludedNonReviewRootCount: number
  observedCallCount: number
  usageReportedCallCount: number
  usageCoverage: 'complete_for_observed_calls' | 'partial' | 'unavailable'
  tokenUsage: TokenUsage
  groups: ExecutionStatisticsGroup[]
}

interface GroupAccumulator {
  agentName: string
  caseId: string | null
  deliveryId: string | null
  agentPhase: string | null
  feedbackRetryIndex: number | null
  batchIndex: number | null
  chunkId: string | null
  provider: string
  model: string | null
  modelCallCount: number
  usageReportedCallCount: number
  sums: Record<TokenField, number>
  reported: Record<TokenField, number>
}

const AGENT_PHASE_ORDER: Record<string, number> = {
  initial: 0,
  draft: 1,
  refinement: 2,
  feedback: 3
}

// Snapshot equality must be independent of the host locale and Langfuse page order.
function compareText(left: string | null, right: string | null): number {
  if (left === right) {
    return 0
  }
  return left === null || (right !== null && left < right) ? -1 : 1
}

function emptyTokenSums(): Record<TokenField, number> {
  return {
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    reasoning_tokens: 0
  }
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null
}

function positiveInteger(value: unknown): number | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    return null
  }
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null
}

interface ParsedTokenUsage {
  usage: TokenUsage
  sourceTotalMismatch: boolean
}

function firstReported(...aliases: unknown[]): number | null {
  for (const alias of aliases) {
    const value = tokenValue(alias)
    if (value !== null) {
      return value
    }
  }
  return null
}

function sumReported(...counts: unknown[]): number | null {
  let sum: number | null = null
  for (const count of counts) {
    const value = tokenValue(count)
    if (value !== null) {
      sum = (sum ?? 0) + value
    }
  }
  return tokenValue(sum)
}

function cacheWrites(details: Record<string, unknown>): number | null {
  const base = firstReported(
    details.cache_creation_input_tokens,
    details.input_cache_creation,
    details.input_cache_write_tokens
  )
  // Langfuse subtracts its TTL buckets from the base. SDK ephemeral counts
  // are already included in a positive base, so use them only when it is absent or zero.
  let fiveMinutes = details.input_cache_creation_5m
  let oneHour = details.input_cache_creation_1h
  if (base === null || base === 0) {
    fiveMinutes = firstReported(
      details.cache_creation_ephemeral_5m_input_tokens,
      details.input_ephemeral_5m_input_tokens,
      fiveMinutes
    )
    oneHour = firstReported(
      details.cache_creation_ephemeral_1h_input_tokens,
      details.input_ephemeral_1h_input_tokens,
      oneHour
    )
  }
  return sumReported(
    base,
    fiveMinutes,
    oneHour,
    details.input_cache_write_30m_tokens,
    details.input_cache_write_12h_tokens
  )
}

function tokenUsage(observation: LangfuseObservation): ParsedTokenUsage | null {
  const details = observation.usageDetails
  if (details === undefined) {
    return null
  }
  const ordinaryInput = tokenValue(details.input)
  const ordinaryOutput = tokenValue(details.output)
  const total = tokenValue(details.total)
  // Prefer native names when LangChain aliases also appear on the same call.
  const read = firstReported(
    details.cache_read_input_tokens,
    details.input_cache_read,
    details.input_cached_tokens
  )
  const write = cacheWrites(details)
  const thinking = firstReported(
    details.reasoning,
    details.output_reasoning,
    details.output_reasoning_tokens
  )
  let cacheRead = sumReported(
    read,
    details.input_flex_cache_read,
    details.input_priority_cache_read
  )
  let cacheCreation = sumReported(
    write,
    details.input_flex_cache_creation,
    details.input_priority_cache_creation
  )
  let reasoning = sumReported(
    thinking,
    details.output_flex_reasoning,
    details.output_priority_reasoning
  )
  if (
    ordinaryInput === null &&
    ordinaryOutput === null &&
    total === null &&
    cacheRead === null &&
    cacheCreation === null &&
    reasoning === null
  ) {
    return null
  }

  // The callback leaves Priority in input/output but subtracts Flex. LangChain's
  // input_flex already includes Flex cache writes and excludes cache reads.
  const inputTokens =
    ordinaryInput === null
      ? null
      : sumReported(ordinaryInput, read, write, details.input_flex, details.input_flex_cache_read)
  const outputTokens =
    ordinaryOutput === null
      ? null
      : sumReported(ordinaryOutput, thinking, details.output_flex, details.output_flex_reasoning)
  // Inclusive tier counters can conflict with their reported subsets. Keep a
  // valid cache read even if the additional write count cannot fit.
  if (inputTokens !== null) {
    if (cacheRead !== null && cacheRead > inputTokens) {
      cacheRead = null
    }
    if (cacheCreation !== null && cacheCreation > inputTokens - (cacheRead ?? 0)) {
      cacheCreation = null
    }
  }
  if (outputTokens !== null && reasoning !== null && reasoning > outputTokens) {
    reasoning = null
  }
  // The total is ours, not the source's: forwarding a disagreeing source total
  // would put a second token vocabulary inside one contract.
  const derivedTotal =
    inputTokens === null || outputTokens === null ? null : tokenValue(inputTokens + outputTokens)
  const result: TokenUsage = {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    total_tokens: derivedTotal,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheCreation,
    reasoning_tokens: reasoning
  }
  return {
    usage: result,
    sourceTotalMismatch: total !== null && derivedTotal !== null && total !== derivedTotal
  }
}

function tokenValue(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function completeTotals(
  sums: Record<TokenField, number>,
  reported: Record<TokenField, number>,
  callCount: number
): TokenUsage {
  return Object.fromEntries(
    TOKEN_FIELDS.map((field) => [
      field,
      callCount > 0 && reported[field] === callCount ? tokenValue(sums[field]) : null
    ])
  ) as TokenUsage
}

/** Build the run snapshot from canonical LangChain generations returned by the client. */
export function aggregateExecutionStatistics(
  read: ExecutionStatisticsRead
): ExecutionStatisticsSnapshot {
  const sums = emptyTokenSums()
  const reported = emptyTokenSums()
  let usageReportedCallCount = 0
  let sourceTotalMismatchCount = 0
  const groups = new Map<string, GroupAccumulator>()

  for (const call of read.generations) {
    const agentName = stringValue(call.metadata.sec_review_agent) ?? 'unknown'
    const caseId = stringValue(call.metadata.sec_review_case_id)
    const deliveryId = stringValue(call.metadata.sec_review_delivery_id)
    const agentPhase = stringValue(call.metadata.sec_review_agent_phase)
    const feedbackRetryIndex =
      agentPhase === 'feedback'
        ? positiveInteger(call.metadata.sec_review_feedback_retry_index)
        : null
    const batchIndex = positiveInteger(call.metadata.sec_review_batch_index)
    const chunkId = stringValue(call.metadata.sec_review_chunk_id)
    const provider = stringValue(call.metadata.ls_provider) ?? 'unknown'
    const model = stringValue(call.model) ?? stringValue(call.metadata.ls_model_name)
    const key = JSON.stringify([
      agentName,
      caseId,
      deliveryId,
      agentPhase,
      feedbackRetryIndex,
      batchIndex,
      chunkId,
      provider,
      model
    ])
    let group = groups.get(key)
    if (group === undefined) {
      group = {
        agentName,
        caseId,
        deliveryId,
        agentPhase,
        feedbackRetryIndex,
        batchIndex,
        chunkId,
        provider,
        model,
        modelCallCount: 0,
        usageReportedCallCount: 0,
        sums: emptyTokenSums(),
        reported: emptyTokenSums()
      }
      groups.set(key, group)
    }
    group.modelCallCount += 1
    const parsed = tokenUsage(call)
    if (parsed !== null) {
      usageReportedCallCount += 1
      group.usageReportedCallCount += 1
      if (parsed.sourceTotalMismatch) {
        sourceTotalMismatchCount += 1
      }
      const usage = parsed.usage
      for (const field of TOKEN_FIELDS) {
        const value = usage[field]
        if (value === null) {
          continue
        }
        sums[field] += value
        reported[field] += 1
        group.sums[field] += value
        group.reported[field] += 1
      }
    }
  }

  if (sourceTotalMismatchCount > 0) {
    // The derived total replaced a source value that disagrees with its own
    // components. That is a source-vocabulary change, not a per-run failure, so
    // it is reported once per snapshot instead of once per call.
    console.warn(
      JSON.stringify({
        event: 'execution_statistics_source_total_mismatch',
        mismatched_calls: sourceTotalMismatchCount,
        observed_call_count: read.generations.length
      })
    )
  }
  const observedCallCount = read.generations.length
  // This only describes calls returned by Langfuse. The store separately refuses to interpret
  // an empty root set as proof of zero calls, because the producer may not be exporting.
  const usageCoverage =
    usageReportedCallCount === observedCallCount ? 'complete_for_observed_calls' : 'partial'
  const sortedGroups = [...groups.values()]
    .sort(
      (left, right) =>
        compareText(left.caseId, right.caseId) ||
        compareText(left.deliveryId, right.deliveryId) ||
        (AGENT_PHASE_ORDER[left.agentPhase ?? ''] ?? 4) -
          (AGENT_PHASE_ORDER[right.agentPhase ?? ''] ?? 4) ||
        compareText(left.agentPhase, right.agentPhase) ||
        (left.feedbackRetryIndex ?? 0) - (right.feedbackRetryIndex ?? 0) ||
        (left.batchIndex ?? 0) - (right.batchIndex ?? 0) ||
        compareText(left.chunkId, right.chunkId) ||
        compareText(left.agentName, right.agentName) ||
        compareText(left.provider, right.provider) ||
        compareText(left.model, right.model)
    )
    .map<ExecutionStatisticsGroup>((group) => ({
      agentName: group.agentName,
      caseId: group.caseId,
      deliveryId: group.deliveryId,
      agentPhase: group.agentPhase,
      feedbackRetryIndex: group.feedbackRetryIndex,
      batchIndex: group.batchIndex,
      chunkId: group.chunkId,
      provider: group.provider,
      model: group.model,
      modelCallCount: group.modelCallCount,
      usageReportedCallCount: group.usageReportedCallCount,
      tokenUsage: completeTotals(group.sums, group.reported, group.modelCallCount)
    }))
  const totals = completeTotals(sums, reported, observedCallCount)
  const fingerprint = {
    rootIds: read.roots.map(({ id }) => id).sort(),
    generationIds: read.generations.map(({ id }) => id).sort(),
    totals,
    groups: sortedGroups
  }

  return {
    observationSetHash: crypto
      .createHash('sha256')
      .update(JSON.stringify(fingerprint))
      .digest('hex'),
    rootTraceCount: read.roots.length,
    excludedNonReviewRootCount: read.excludedNonReviewRootCount,
    observedCallCount,
    usageReportedCallCount,
    usageCoverage,
    tokenUsage: totals,
    groups: sortedGroups
  }
}

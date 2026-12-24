import crypto from 'node:crypto'

import { tokenCount, TokenUsageTotals, type TokenUsage } from './token-usage.js'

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
  completeTokenCallCount: number
  partialTokens: number | null
  tokenUsage: TokenUsage
  groups: ExecutionStatisticsGroup[]
}

type GroupAccumulator = Omit<ExecutionStatisticsGroup, 'modelCallCount' | 'tokenUsage'> & {
  totals: TokenUsageTotals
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
  usage: TokenUsage | null
  sourceTotalMismatch: boolean
}

function firstReported(...aliases: unknown[]): number | null {
  for (const alias of aliases) {
    const value = tokenCount(alias)
    if (value !== null) {
      return value
    }
  }
  return null
}

function sumReported(...counts: unknown[]): number | null {
  let sum: number | null = null
  for (const count of counts) {
    const value = tokenCount(count)
    if (value !== null) {
      sum = (sum ?? 0) + value
    }
  }
  return tokenCount(sum)
}

function cacheWriteBuckets(details: Record<string, unknown>): unknown[] {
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
  // Sum these with their parent so an overflowing subtotal cannot look absent.
  return [
    base,
    fiveMinutes,
    oneHour,
    details.input_cache_write_30m_tokens,
    details.input_cache_write_12h_tokens
  ]
}

function tokenUsage(observation: LangfuseObservation): ParsedTokenUsage | null {
  const details = observation.usageDetails
  if (details === undefined) {
    return null
  }
  const ordinaryInput = tokenCount(details.input)
  const ordinaryOutput = tokenCount(details.output)
  const total = tokenCount(details.total)
  // Prefer native names when LangChain aliases also appear on the same call.
  const read = firstReported(
    details.cache_read_input_tokens,
    details.input_cache_read,
    details.input_cached_tokens
  )
  const writes = cacheWriteBuckets(details)
  const thinking = firstReported(
    details.reasoning,
    details.output_reasoning,
    details.output_reasoning_tokens
  )
  const readBuckets = [read, details.input_flex_cache_read, details.input_priority_cache_read]
  const writeBuckets = [
    ...writes,
    details.input_flex_cache_creation,
    details.input_priority_cache_creation
  ]
  const reasoningBuckets = [
    thinking,
    details.output_flex_reasoning,
    details.output_priority_reasoning
  ]
  if (
    firstReported(
      ordinaryInput,
      ordinaryOutput,
      total,
      ...readBuckets,
      ...writeBuckets,
      ...reasoningBuckets,
      details.input_flex,
      details.output_flex,
      details.input_priority,
      details.output_priority
    ) === null
  ) {
    return null
  }
  let cacheRead = sumReported(...readBuckets)
  let cacheCreation = sumReported(...writeBuckets)
  let reasoning = sumReported(...reasoningBuckets)

  // The callback leaves Priority in input/output but subtracts Flex. LangChain's
  // input_flex already includes Flex cache writes and excludes cache reads.
  const inputTokens =
    ordinaryInput === null
      ? null
      : sumReported(
          ordinaryInput,
          read,
          ...writes,
          details.input_flex,
          details.input_flex_cache_read
        )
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
    inputTokens === null || outputTokens === null ? null : tokenCount(inputTokens + outputTokens)
  if (inputTokens !== null && outputTokens !== null && derivedTotal === null) {
    // Both sides require a representable total in a canonical per-call record.
    return { usage: null, sourceTotalMismatch: false }
  }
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

/** Build the run snapshot from canonical LangChain generations returned by the client. */
export function aggregateExecutionStatistics(
  read: ExecutionStatisticsRead
): ExecutionStatisticsSnapshot {
  const run = new TokenUsageTotals()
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
    const group = groups.getOrInsertComputed(key, () => ({
      agentName,
      caseId,
      deliveryId,
      agentPhase,
      feedbackRetryIndex,
      batchIndex,
      chunkId,
      provider,
      model,
      usageReportedCallCount: 0,
      totals: new TokenUsageTotals()
    }))
    const parsed = tokenUsage(call)
    const usage = parsed?.usage ?? null
    run.add(usage)
    group.totals.add(usage)
    if (parsed !== null) {
      usageReportedCallCount += 1
      group.usageReportedCallCount += 1
      if (parsed.sourceTotalMismatch) {
        sourceTotalMismatchCount += 1
      }
    }
  }

  const observedCallCount = run.callCount
  if (sourceTotalMismatchCount > 0) {
    // The derived total replaced a source value that disagrees with its own
    // components. That is a source-vocabulary change, not a per-run failure, so
    // it is reported once per snapshot instead of once per call.
    console.warn(
      JSON.stringify({
        event: 'execution_statistics_source_total_mismatch',
        mismatched_calls: sourceTotalMismatchCount,
        observed_call_count: observedCallCount
      })
    )
  }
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
    .map<ExecutionStatisticsGroup>(({ totals, usageReportedCallCount, ...coordinates }) => ({
      ...coordinates,
      modelCallCount: totals.callCount,
      usageReportedCallCount,
      tokenUsage: totals.tokenUsage
    }))
  const { tokenUsage: totals, completeTokenCallCount, partialTokens } = run
  const fingerprint = {
    completeTokenCallCount,
    partialTokens,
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
    completeTokenCallCount,
    partialTokens,
    tokenUsage: totals,
    groups: sortedGroups
  }
}

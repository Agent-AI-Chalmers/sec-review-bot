import { ApiError } from './api-client.ts'
import type { Language, Translator } from './i18n.tsx'

export function workflowLabel(workflow: string, t: Translator): string {
  if (workflow === 'issue-review') {
    return t('workflowIssueReview')
  }
  if (workflow === 'pull-request-review') {
    return t('workflowPullRequestReview')
  }
  if (workflow === 'repository-review') {
    return t('workflowRepositoryReview')
  }
  return workflow
}

export function formatBytes(value: number): string {
  if (value < 1024) {
    return `${value} B`
  }
  if (value < 1024 * 1024) {
    return `${(value / 1024).toFixed(1)} KiB`
  }
  return `${(value / (1024 * 1024)).toFixed(1)} MiB`
}

export function abbreviate(value: string, head: number, tail: number): string {
  if (value.length <= head + tail) {
    return value
  }
  return `${value.slice(0, head)}…${value.slice(-tail)}`
}

export function failureReason(error: unknown, t: Translator): string | undefined {
  if (!(error instanceof ApiError)) {
    return undefined
  }
  if (error.code === 'review_runs_timeout') {
    return t('errorTimeout')
  }
  if (error.code === 'review_runs_unavailable') {
    return t('errorUnreachable')
  }
  if (error.code === 'memory_catalog_timeout') {
    return t('errorMemoryTimeout')
  }
  if (error.code === 'memory_catalog_unavailable') {
    return t('errorMemoryUnreachable')
  }
  return error.status >= 500 ? t('errorStatus', { status: String(error.status) }) : undefined
}

export function formatCount(value: number | null, language: Language): string {
  return value?.toLocaleString(language) ?? '—'
}

export function formatMetric(
  label: string,
  value: number | string | null,
  language: Language
): string {
  const formatted = typeof value === 'string' ? value : formatCount(value, language)
  return language === 'zh' ? `${label}：${formatted}` : `${label}: ${formatted}`
}

export function formatPartialTokenUsage(
  partialTokens: number | null,
  calls: { count: number; complete: number } | null,
  language: Language,
  t: Translator
): string {
  // Rounding up a lower bound could overstate the measured usage.
  const bound =
    partialTokens === null
      ? t('tokenUsageUnknown')
      : t('tokenUsageAtLeast', { count: formatCount(partialTokens, language) })
  const tokens = formatMetric(t('statisticsTokens'), bound, language)
  if (!calls) {
    return tokens
  }
  const reported = `${formatCount(calls.complete, language)}/${formatCount(calls.count, language)}`
  return `${tokens} · ${formatMetric(t('tokenUsageCompleteCalls'), reported, language)}`
}

import { Button, Popover, Text } from '@mantine/core'
import { IconCpu } from '@tabler/icons-react'
import React from 'react'

import type { TokenUsage } from '../../../shared/token-usage.ts'
import { ICON_SIZE } from '../../shared/design.ts'
import { formatCount, formatMetric } from '../../shared/format.ts'
import { useLanguage, useMessages, type Language } from '../../shared/i18n.tsx'

function formatCompactTokens(value: number, language: Language) {
  return new Intl.NumberFormat(language, {
    notation: value >= 10_000 ? 'compact' : 'standard',
    maximumFractionDigits: 2
  }).format(value)
}

function TokenUsageDetails({ usage }: { usage: TokenUsage }): React.JSX.Element {
  const t = useMessages()
  const { language } = useLanguage()
  const metric = (
    label: string,
    value: number | null,
    subsets: ReadonlyArray<readonly [string, number | null]> = []
  ): React.JSX.Element | null => {
    if (value === null && subsets.every(([, item]) => item === null)) {
      return null
    }
    return (
      <div className="trajectory-usage-group">
        <div className="trajectory-usage-metric">
          <Text size="xs">{label}</Text>
          <Text size="sm" fw={600}>
            {formatCount(value, language)}
          </Text>
        </div>
        {subsets.map(
          ([subsetLabel, subsetValue]) =>
            subsetValue !== null && (
              <div className="trajectory-usage-subset" key={subsetLabel}>
                <Text size="xs" c="var(--muted)">
                  {subsetLabel}
                </Text>
                <Text size="xs" c="var(--muted)">
                  {formatCount(subsetValue, language)}
                </Text>
              </div>
            )
        )}
      </div>
    )
  }
  return (
    <div className="trajectory-usage-details">
      {metric(t('trajectoryTokensIn'), usage.input_tokens, [
        [t('trajectoryCacheRead'), usage.cache_read_input_tokens],
        [t('trajectoryCacheCreation'), usage.cache_creation_input_tokens]
      ])}
      {metric(t('trajectoryTokensOut'), usage.output_tokens, [
        [t('trajectoryReasoningTokens'), usage.reasoning_tokens]
      ])}
      {usage.total_tokens !== null && (
        <div className="trajectory-usage-total">
          <Text size="xs">{t('trajectoryTokensTotal')}</Text>
          <Text size="sm" fw={600}>
            {formatCount(usage.total_tokens, language)}
          </Text>
        </div>
      )}
    </div>
  )
}

export function TokenUsagePopover({
  usage,
  compact = false
}: {
  usage: TokenUsage
  compact?: boolean
}): React.JSX.Element {
  const t = useMessages()
  const { language } = useLanguage()
  const total = usage.total_tokens
  const label =
    total === null
      ? t('trajectoryUsageDetails')
      : compact
        ? formatCompactTokens(total, language)
        : formatMetric(t('statisticsTokens'), total, language)
  return (
    <Popover width={248} position="bottom-end" shadow="xs" withArrow arrowSize={8}>
      <Popover.Target>
        <Button
          variant="subtle"
          color="gray"
          size="compact-xs"
          leftSection={<IconCpu size={ICON_SIZE.xs} />}
          aria-label={total === null ? undefined : `${label} · ${t('trajectoryUsageDetails')}`}
        >
          {label}
        </Button>
      </Popover.Target>
      <Popover.Dropdown>
        <TokenUsageDetails usage={usage} />
      </Popover.Dropdown>
    </Popover>
  )
}

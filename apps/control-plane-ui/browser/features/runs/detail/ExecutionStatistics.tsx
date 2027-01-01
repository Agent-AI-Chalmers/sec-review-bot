import { Accordion, Badge, Button, Drawer, Group, Table, Text, UnstyledButton } from '@mantine/core'
import React from 'react'

import { formatCount, formatMetric, formatPartialTokenUsage } from '../../../shared/format.ts'
import { formatDate, type Language, useLanguage, useMessages } from '../../../shared/i18n.tsx'
import { sumTokenUsage } from '../../../shared/token-totals.ts'
import type { Run } from '../api.ts'

type Statistics = NonNullable<Run['execution_statistics']>
type StatisticsGroup = Statistics['groups'][number]
type Usage = Statistics['token_usage']
type Workflow = Run['workflow']

interface UsageSection {
  key: string
  label: string
  groups: StatisticsGroup[]
}

interface AgentSummary {
  groups: StatisticsGroup[]
  breakdowns: Map<string, UsageSection[]>
}

function statusPresentation(statistics: Statistics): {
  color: string
  label: 'statisticsPending' | 'statisticsReconciling' | 'statisticsUnavailable'
} | null {
  if (statistics.reconciliation_status === 'pending') {
    return { color: 'gray', label: 'statisticsPending' }
  }
  if (statistics.reconciliation_status === 'reconciling') {
    return { color: 'blue', label: 'statisticsReconciling' }
  }
  if (statistics.reconciliation_status === 'unavailable') {
    return { color: 'red', label: 'statisticsUnavailable' }
  }
  return null
}

function UsageDetails({ usage }: { usage: Usage }): React.JSX.Element {
  const { language } = useLanguage()
  const t = useMessages()
  return (
    <div className="statistics-usage-details">
      <UsageMetric
        label={t('statisticsInputTokens')}
        value={usage.input_tokens}
        subsets={[
          [t('statisticsCacheReadTokens'), usage.cache_read_input_tokens],
          [t('statisticsCacheCreationTokens'), usage.cache_creation_input_tokens]
        ]}
        language={language}
      />
      <UsageMetric
        label={t('statisticsOutputTokens')}
        value={usage.output_tokens}
        subsets={[[t('statisticsReasoningTokens'), usage.reasoning_tokens]]}
        language={language}
      />
    </div>
  )
}

function UsageMetric({
  label,
  value,
  subsets,
  language
}: {
  label: string
  value: number | null
  subsets: ReadonlyArray<readonly [string, number | null]>
  language: Language
}) {
  return (
    <div className="statistics-usage-metric">
      <Text size="xs" c="dimmed">
        {label}
      </Text>
      <Text size="sm" fw={600} className="statistics-usage-value">
        {formatCount(value, language)}
      </Text>
      <div className="statistics-usage-subsets">
        {subsets.map(([subsetLabel, subsetValue]) => (
          <Text key={subsetLabel} size="xs" c="dimmed">
            {subsetLabel} {formatCount(subsetValue, language)}
          </Text>
        ))}
      </div>
    </div>
  )
}

function phaseLabel(group: StatisticsGroup, t: ReturnType<typeof useMessages>): string {
  if (group.agent_phase === 'feedback') {
    const label = t('statisticsFeedbackRetry')
    return group.feedback_retry_index === null ? label : `${label} ${group.feedback_retry_index}`
  }
  if (group.agent_phase === 'initial') {
    return t('statisticsInitialReview')
  }
  if (group.agent_phase === 'draft') {
    return group.batch_index === null
      ? t('statisticsDraft')
      : `${t('statisticsDraftBatch')} ${group.batch_index}`
  }
  if (group.agent_phase === 'refinement') {
    return t('statisticsRefinement')
  }
  return t('statisticsUnclassified')
}

function phaseSections(
  groups: StatisticsGroup[],
  t: ReturnType<typeof useMessages>
): UsageSection[] {
  return [
    ...Map.groupBy(groups, (group) =>
      JSON.stringify([group.agent_phase, group.feedback_retry_index, group.batch_index])
    )
  ].map(([key, phaseGroups]) => ({
    key,
    label: phaseLabel(phaseGroups[0]!, t),
    groups: phaseGroups
  }))
}

function groupCallCount(groups: StatisticsGroup[]) {
  return groups.reduce((sum, group) => sum + group.model_call_count, 0)
}

function agentGroupKey(group: StatisticsGroup) {
  return JSON.stringify([group.agent_name, group.provider, group.model])
}

function summedUsage(groups: StatisticsGroup[]): Usage {
  return sumTokenUsage(groups.map((group) => group.token_usage))
}

function summarizeAgents(
  groups: StatisticsGroup[],
  unclassifiedLabel: string,
  breakdownLabelFor: (group: StatisticsGroup) => string | null
): AgentSummary {
  const grouped = Map.groupBy(groups, agentGroupKey)
  const breakdownSections = (agentGroups: StatisticsGroup[]): UsageSection[] => {
    const byLabel = Map.groupBy(agentGroups, breakdownLabelFor)
    // Without any labels the row already shows the aggregate usage directly.
    if (byLabel.size === 1 && byLabel.has(null)) {
      return []
    }
    return [...byLabel].map(([label, entries]) => ({
      key: JSON.stringify(label),
      label: label ?? unclassifiedLabel,
      groups: entries
    }))
  }
  return {
    groups: [...grouped.values()].map((agentGroups) => {
      const first = agentGroups[0]!
      return {
        ...first,
        case_id: null,
        delivery_id: null,
        agent_phase: null,
        feedback_retry_index: null,
        batch_index: null,
        chunk_id: null,
        model_call_count: groupCallCount(agentGroups),
        usage_reported_call_count: agentGroups.reduce(
          (sum, group) => sum + group.usage_reported_call_count,
          0
        ),
        token_usage: summedUsage(agentGroups),
        agent_name: first.agent_name,
        provider: first.provider,
        model: first.model
      }
    }),
    breakdowns: new Map(
      grouped.entries().map(([key, agentGroups]) => [key, breakdownSections(agentGroups)])
    )
  }
}

function soleInitialReview(sections: UsageSection[]): UsageSection | undefined {
  const [section] = sections
  return sections.length === 1 &&
    section?.groups.every((group) => group.agent_phase === 'initial' && group.batch_index === null)
    ? section
    : undefined
}

function SummaryMetrics({
  groups,
  caseCount
}: {
  groups: StatisticsGroup[]
  caseCount?: number
}): React.JSX.Element {
  const { language } = useLanguage()
  const t = useMessages()
  return (
    <Text size="xs" c="dimmed" fw={400} className="usage-summary">
      {caseCount !== undefined && <>{formatMetric(t('statisticsCases'), caseCount, language)} · </>}
      {formatMetric(t('statisticsCalls'), groupCallCount(groups), language)} ·{' '}
      {formatMetric(t('statisticsTokens'), summedUsage(groups).total_tokens, language)}
    </Text>
  )
}

function AgentBreakdown({ sections }: { sections: UsageSection[] }): React.JSX.Element {
  const { language } = useLanguage()
  const t = useMessages()
  const totalUsage = summedUsage(sections.flatMap((section) => section.groups))
  const usageCells = (usage: Usage): React.JSX.Element[] => [
    <Table.Td key="input" ta="right">
      <Text size="xs" fw={600} inherit>
        {formatCount(usage.input_tokens, language)}
      </Text>
      <Text size="xs" c="dimmed" className="statistics-usage-cell-subset">
        {t('statisticsCacheReadTokens')} {formatCount(usage.cache_read_input_tokens, language)} ·{' '}
        {t('statisticsCacheCreationTokens')}{' '}
        {formatCount(usage.cache_creation_input_tokens, language)}
      </Text>
    </Table.Td>,
    <Table.Td key="output" ta="right">
      <Text size="xs" fw={600} inherit>
        {formatCount(usage.output_tokens, language)}
      </Text>
      <Text size="xs" c="dimmed" className="statistics-usage-cell-subset">
        {t('statisticsReasoningTokens')} {formatCount(usage.reasoning_tokens, language)}
      </Text>
    </Table.Td>
  ]
  return (
    <Table.ScrollContainer minWidth={300}>
      <Table className="statistics-agent-breakdown">
        <Table.Thead>
          <Table.Tr>
            <Table.Th>{t('statisticsCallBreakdown')}</Table.Th>
            <Table.Th ta="right">{t('statisticsInputTokens')}</Table.Th>
            <Table.Th ta="right">{t('statisticsOutputTokens')}</Table.Th>
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {sections.map((section) => (
            <Table.Tr key={section.key}>
              <Table.Td>{section.label}</Table.Td>
              {usageCells(summedUsage(section.groups))}
            </Table.Tr>
          ))}
          <Table.Tr className="statistics-agent-breakdown-total">
            <Table.Td>{t('statisticsTotal')}</Table.Td>
            {usageCells(totalUsage)}
          </Table.Tr>
        </Table.Tbody>
      </Table>
    </Table.ScrollContainer>
  )
}

function StatisticsTable({
  section,
  breakdowns,
  expandedGroups,
  toggleGroup
}: {
  section: UsageSection
  breakdowns?: Map<string, UsageSection[]>
  expandedGroups: Set<string>
  toggleGroup: (key: string) => void
}): React.JSX.Element {
  const { language } = useLanguage()
  const t = useMessages()
  return (
    <section className="statistics-section">
      {section.label !== '' && (
        <Group justify="space-between" gap="xs" wrap="wrap">
          <Text size="sm" fw={600}>
            {section.label}
          </Text>
          <Text size="xs" c="dimmed">
            {formatMetric(t('statisticsCalls'), groupCallCount(section.groups), language)}
          </Text>
        </Group>
      )}
      <Table.ScrollContainer minWidth={240}>
        <Table className="statistics-table">
          <Table.Thead>
            <Table.Tr>
              <Table.Th>{t('statisticsAgent')}</Table.Th>
              <Table.Th className="statistics-model-column">{t('statisticsModel')}</Table.Th>
              <Table.Th className="statistics-numeric-column" ta="right">
                {t('statisticsCalls')}
              </Table.Th>
              <Table.Th className="statistics-numeric-column" ta="right">
                {t('statisticsTokens')}
              </Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {section.groups.map((group) => {
              const key = JSON.stringify([
                section.key,
                group.agent_name,
                group.case_id,
                group.delivery_id,
                group.batch_index,
                group.chunk_id,
                group.provider,
                group.model
              ])
              const expanded = expandedGroups.has(key)
              const groupBreakdown = breakdowns?.get(agentGroupKey(group)) ?? []
              return (
                <React.Fragment key={key}>
                  <Table.Tr
                    className="statistics-group-row"
                    data-group-key={key}
                    onClick={() => toggleGroup(key)}
                  >
                    <Table.Td>
                      {/* The button's native keyboard click bubbles to the same row handler. */}
                      <UnstyledButton
                        aria-expanded={expanded}
                        aria-label={`${group.agent_name} ${group.provider}/${group.model ?? t('statisticsUnknownModel')}`}
                      >
                        <code>{group.agent_name}</code>
                      </UnstyledButton>
                      <div className="statistics-mobile-model">
                        <Text size="xs" className="statistics-model-identity">
                          <Text component="span" c="dimmed">
                            {group.provider}/
                          </Text>
                          <Text component="span" fw={600} ff="monospace">
                            {group.model ?? t('statisticsUnknownModel')}
                          </Text>
                        </Text>
                        <Text size="xs" c="dimmed" className="usage-summary">
                          {formatMetric(t('statisticsCalls'), group.model_call_count, language)} ·{' '}
                          {formatMetric(
                            t('statisticsTokens'),
                            group.token_usage.total_tokens,
                            language
                          )}
                        </Text>
                      </div>
                    </Table.Td>
                    <Table.Td className="statistics-model-column">
                      <Text size="sm" className="statistics-model-identity">
                        <Text component="span" c="dimmed">
                          {group.provider}/
                        </Text>
                        <Text component="span" fw={600} ff="monospace">
                          {group.model ?? t('statisticsUnknownModel')}
                        </Text>
                      </Text>
                    </Table.Td>
                    <Table.Td className="statistics-numeric-column" ta="right">
                      {formatCount(group.model_call_count, language)}
                    </Table.Td>
                    <Table.Td className="statistics-numeric-column" ta="right">
                      {formatCount(group.token_usage.total_tokens, language)}
                    </Table.Td>
                  </Table.Tr>
                  {expanded && (
                    <Table.Tr className="statistics-group-detail">
                      <Table.Td colSpan={4}>
                        {groupBreakdown.length > 0 && <AgentBreakdown sections={groupBreakdown} />}
                        {groupBreakdown.length === 0 && <UsageDetails usage={group.token_usage} />}
                      </Table.Td>
                    </Table.Tr>
                  )}
                </React.Fragment>
              )
            })}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
    </section>
  )
}

function RepositoryBreakdown({
  groups,
  expandedGroups,
  toggleGroup,
  openStages,
  onStagesChange,
  openCases,
  onCasesChange
}: {
  groups: StatisticsGroup[]
  expandedGroups: Set<string>
  toggleGroup: (key: string) => void
  openStages: string[]
  onStagesChange: (value: string[]) => void
  openCases: string[]
  onCasesChange: (value: string[]) => void
}): React.JSX.Element {
  const t = useMessages()
  const scanGroups = groups.filter(
    (group) =>
      group.case_id === null &&
      group.delivery_id === null &&
      group.agent_name !== 'repository-delivery-planner' &&
      group.agent_name !== 'patch-synthesizer'
  )
  const caseGroups = new Map<string, StatisticsGroup[]>()
  const deliveryStageGroups: StatisticsGroup[] = []

  for (const group of groups) {
    if (group.case_id !== null) {
      caseGroups.getOrInsertComputed(group.case_id, () => []).push(group)
    } else if (group.agent_name === 'repository-delivery-planner') {
      deliveryStageGroups.push(group)
    } else if (group.delivery_id !== null || group.agent_name === 'patch-synthesizer') {
      deliveryStageGroups.push(group)
    }
  }
  const scanSummary = summarizeAgents(scanGroups, t('statisticsUnclassified'), (group) =>
    group.agent_name === 'repository-triager' ? phaseLabel(group, t) : group.chunk_id
  )
  const deliverySummary = summarizeAgents(
    deliveryStageGroups,
    t('statisticsUnknownDelivery'),
    (group) => {
      if (group.agent_name === 'repository-delivery-planner') {
        return phaseLabel(group, t)
      }
      return group.delivery_id
    }
  )

  return (
    <Accordion
      multiple
      value={openStages}
      onChange={onStagesChange}
      keepMounted
      variant="unstyled"
      chevronPosition="left"
      className="statistics-workflow-stages"
    >
      <Accordion.Item value="scan" className="statistics-workflow-stage">
        <Accordion.Control className="statistics-workflow-stage-control">
          <Group justify="space-between" gap="xs">
            <span>{t('statisticsScanStage')}</span>
            <SummaryMetrics groups={scanGroups} />
          </Group>
        </Accordion.Control>
        <Accordion.Panel className="statistics-stage-panel">
          <div className="statistics-stage-body">
            <StatisticsTable
              section={{ key: 'scan', label: '', groups: scanSummary.groups }}
              breakdowns={scanSummary.breakdowns}
              expandedGroups={expandedGroups}
              toggleGroup={toggleGroup}
            />
          </div>
        </Accordion.Panel>
      </Accordion.Item>

      <Accordion.Item value="review" className="statistics-workflow-stage">
        <Accordion.Control className="statistics-workflow-stage-control">
          <Group justify="space-between" gap="xs">
            <span>{t('statisticsReviewStage')}</span>
            <SummaryMetrics groups={[...caseGroups.values()].flat()} caseCount={caseGroups.size} />
          </Group>
        </Accordion.Control>
        <Accordion.Panel className="statistics-stage-panel">
          <div className="statistics-stage-body statistics-units">
            <Accordion
              multiple
              value={openCases}
              onChange={onCasesChange}
              keepMounted
              variant="unstyled"
              chevronPosition="left"
            >
              {[...caseGroups].map(([caseId, caseUsageGroups]) => {
                const sections = phaseSections(caseUsageGroups, t)
                const onlyInitialReview = soleInitialReview(sections)
                return (
                  <Accordion.Item key={caseId} value={caseId} className="statistics-unit">
                    <Accordion.Control className="statistics-unit-control">
                      <Group justify="space-between" gap="xs">
                        <span>
                          {t('statisticsCase')} {caseId}
                        </span>
                        <SummaryMetrics groups={caseUsageGroups} />
                      </Group>
                    </Accordion.Control>
                    <Accordion.Panel className="statistics-unit-panel">
                      <div className="statistics-unit-body">
                        {onlyInitialReview ? (
                          <StatisticsTable
                            section={{
                              ...onlyInitialReview,
                              key: `case:${caseId}:initial`,
                              label: ''
                            }}
                            expandedGroups={expandedGroups}
                            toggleGroup={toggleGroup}
                          />
                        ) : (
                          sections.map((section) => (
                            <StatisticsTable
                              key={`${caseId}:${section.key}`}
                              section={{
                                ...section,
                                key: `case:${caseId}:${section.key}`
                              }}
                              expandedGroups={expandedGroups}
                              toggleGroup={toggleGroup}
                            />
                          ))
                        )}
                      </div>
                    </Accordion.Panel>
                  </Accordion.Item>
                )
              })}
            </Accordion>
          </div>
        </Accordion.Panel>
      </Accordion.Item>

      <Accordion.Item value="delivery" className="statistics-workflow-stage">
        <Accordion.Control className="statistics-workflow-stage-control">
          <Group justify="space-between" gap="xs">
            <span>{t('statisticsDeliveryStage')}</span>
            <SummaryMetrics groups={deliveryStageGroups} />
          </Group>
        </Accordion.Control>
        <Accordion.Panel className="statistics-stage-panel">
          <div className="statistics-stage-body">
            <StatisticsTable
              section={{
                key: 'delivery',
                label: '',
                groups: deliverySummary.groups
              }}
              breakdowns={deliverySummary.breakdowns}
              expandedGroups={expandedGroups}
              toggleGroup={toggleGroup}
            />
          </div>
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion>
  )
}

function PhaseBreakdown({
  sections,
  expandedGroups,
  toggleGroup,
  openStages,
  onStagesChange
}: {
  sections: UsageSection[]
  expandedGroups: Set<string>
  toggleGroup: (key: string) => void
  openStages: string[]
  onStagesChange: (value: string[]) => void
}): React.JSX.Element {
  const section = soleInitialReview(sections)
  if (section) {
    return (
      <StatisticsTable
        section={{ ...section, label: '' }}
        expandedGroups={expandedGroups}
        toggleGroup={toggleGroup}
      />
    )
  }
  return (
    <Accordion
      multiple
      value={openStages}
      onChange={onStagesChange}
      keepMounted
      variant="unstyled"
      chevronPosition="left"
      className="statistics-workflow-stages"
    >
      {sections.map((section) => (
        <Accordion.Item key={section.key} value={section.key} className="statistics-workflow-stage">
          <Accordion.Control className="statistics-workflow-stage-control">
            <Group justify="space-between" gap="xs">
              <span>{section.label}</span>
              <SummaryMetrics groups={section.groups} />
            </Group>
          </Accordion.Control>
          <Accordion.Panel className="statistics-stage-panel">
            <div className="statistics-stage-body">
              <StatisticsTable
                section={{ ...section, label: '' }}
                expandedGroups={expandedGroups}
                toggleGroup={toggleGroup}
              />
            </div>
          </Accordion.Panel>
        </Accordion.Item>
      ))}
    </Accordion>
  )
}

export function ExecutionStatistics({
  statistics,
  workflow
}: {
  statistics: Run['execution_statistics']
  workflow: Workflow
}): React.JSX.Element | null {
  const { language } = useLanguage()
  const t = useMessages()
  const [expandedGroups, setExpandedGroups] = React.useState<Set<string>>(() => new Set())
  const [detailsOpened, setDetailsOpened] = React.useState(false)
  const [openStages, setOpenStages] = React.useState<string[]>([])
  const [openCases, setOpenCases] = React.useState<string[]>([])
  const detailsRef = React.useRef<HTMLDivElement>(null)
  if (statistics === null) {
    return null
  }
  const status = statusPresentation(statistics)
  const noObservations = statistics.ingestion_status === 'no_observations'
  const calls = statistics.observed_call_count
  const total = statistics.token_usage.total_tokens
  const reportedCalls =
    calls > 0 && statistics.complete_token_call_count !== null
      ? { count: calls, complete: statistics.complete_token_call_count }
      : null
  const usageSummary =
    total !== null
      ? formatMetric(t('statisticsTokens'), total, language)
      : formatPartialTokenUsage(statistics.partial_tokens, reportedCalls, language, t)
  const partial = statistics.ingestion_status === 'partial_window' || (calls > 0 && total === null)
  // A successful empty read differs from a pending row with no snapshot.
  const hasObservedUsage =
    calls > 0 ||
    (!noObservations &&
      statistics.complete_token_call_count !== null &&
      statistics.reconciliation_status !== 'unavailable')
  const hasDetails = hasObservedUsage || statistics.groups.length > 0
  const sections = phaseSections(statistics.groups, t)
  const stageIds =
    workflow === 'repository-review'
      ? ['scan', 'review', 'delivery']
      : sections.map((section) => section.key)
  const caseIds = [
    ...new Set(
      statistics.groups
        .map((group) => group.case_id)
        .filter((caseId): caseId is string => caseId !== null)
    )
  ]
  const toggleGroup = (key: string): void => {
    setExpandedGroups((current) => {
      const next = new Set(current)
      if (next.has(key)) {
        next.delete(key)
      } else {
        next.add(key)
      }
      return next
    })
  }
  const expandAll = (): void => {
    setOpenStages(stageIds)
    setOpenCases(caseIds)
    const root = detailsRef.current
    if (root === null) {
      return
    }
    const keys = [...root.querySelectorAll<HTMLElement>('.statistics-group-row')]
      .map((row) => row.dataset.groupKey)
      .filter((key): key is string => key !== undefined)
    setExpandedGroups(new Set(keys))
  }
  const collapseAll = (): void => {
    setOpenStages([])
    setOpenCases([])
    setExpandedGroups(new Set())
  }

  return (
    <div className="execution-statistics" data-testid="execution-statistics">
      <Group gap="xs" align="center" wrap="wrap">
        <Text size="sm" fw={600}>
          {t('statisticsTitle')}
        </Text>
        {status !== null && (
          <Badge size="sm" color={status.color}>
            {t(status.label)}
          </Badge>
        )}
        {hasObservedUsage && (
          <Text size="sm" className="usage-summary">
            {(total !== null || reportedCalls === null) && (
              <>{formatMetric(t('statisticsCalls'), calls, language)} · </>
            )}
            {usageSummary}
          </Text>
        )}
        {hasDetails && (
          <Button
            variant="subtle"
            size="compact-xs"
            className="statistics-details-button"
            onClick={() => setDetailsOpened(true)}
          >
            {t('statisticsViewDetails')}
          </Button>
        )}
      </Group>
      {partial && (
        <Text size="xs" fw={500} mt={4} data-testid="statistics-warning">
          {t('statisticsPartialWarning')}
        </Text>
      )}
      {noObservations && (
        <Text size="xs" mt={4} data-testid="statistics-no-observations">
          {t('statisticsNoObservations')}
        </Text>
      )}
      {hasDetails && (
        <Drawer
          opened={detailsOpened}
          onClose={() => setDetailsOpened(false)}
          closeButtonProps={{ 'aria-label': t('statisticsCloseDetails') }}
          classNames={{ content: 'statistics-drawer' }}
          position="right"
          size="xl"
          title={
            <div>
              <Text size="md" fw={500}>
                {t('statisticsDetailsTitle')}
              </Text>
              <Text size="xs" c="dimmed">
                {t('statisticsUpdated')} {formatDate(statistics.updated_at, language)}
              </Text>
            </div>
          }
        >
          <div
            className="execution-statistics-details"
            data-testid="execution-statistics-details"
            ref={detailsRef}
          >
            {hasObservedUsage && total === null && (
              <Text size="sm" className="usage-summary">
                {usageSummary}
              </Text>
            )}
            <Group justify="flex-end" gap="xs" mb="xs">
              <Button variant="subtle" size="compact-xs" onClick={expandAll}>
                {t('statisticsExpandAll')}
              </Button>
              <Button variant="subtle" size="compact-xs" onClick={collapseAll}>
                {t('statisticsCollapseAll')}
              </Button>
            </Group>
            {hasObservedUsage && <UsageDetails usage={statistics.token_usage} />}
            <div className="statistics-groups">
              {workflow === 'repository-review' ? (
                <RepositoryBreakdown
                  groups={statistics.groups}
                  expandedGroups={expandedGroups}
                  toggleGroup={toggleGroup}
                  openStages={openStages}
                  onStagesChange={setOpenStages}
                  openCases={openCases}
                  onCasesChange={setOpenCases}
                />
              ) : (
                <PhaseBreakdown
                  sections={sections}
                  expandedGroups={expandedGroups}
                  toggleGroup={toggleGroup}
                  openStages={openStages}
                  onStagesChange={setOpenStages}
                />
              )}
            </div>
          </div>
        </Drawer>
      )}
    </div>
  )
}

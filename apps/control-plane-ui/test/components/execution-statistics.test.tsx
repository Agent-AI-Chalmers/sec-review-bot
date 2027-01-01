import { screen, waitFor, within } from '@testing-library/react'
import React from 'react'
import { expect, test } from 'vitest'
import { userEvent } from 'vitest/browser'

import observedRun from '../../../../contracts/review-runs-api/v1/fixtures/observed-run-agent-phases.json'
import type { Run } from '../../browser/features/runs/api.ts'
import { ExecutionStatistics } from '../../browser/features/runs/detail/ExecutionStatistics.tsx'
import { renderComponent } from './render.tsx'

const statistics: NonNullable<Run['execution_statistics']> = {
  reconciliation_status: 'settled',
  ingestion_status: 'settled',
  complete_token_call_count: 2,
  partial_tokens: null,
  root_trace_count: 1,
  excluded_non_review_root_count: 0,
  observed_call_count: 2,
  usage_reported_call_count: 2,
  token_usage: {
    input_tokens: 5_200,
    output_tokens: 1_000,
    total_tokens: 6_200,
    cache_read_input_tokens: 1_600,
    cache_creation_input_tokens: 104,
    reasoning_tokens: 150
  },
  groups: [],
  settled_at: '2026-10-23T07:42:10Z',
  updated_at: '2026-10-23T07:42:10Z'
}

test('execution details open in a drawer with the token breakdown', async () => {
  const user = userEvent.setup()
  renderComponent(<ExecutionStatistics statistics={statistics} workflow="pull-request-review" />)

  expect(screen.getByText('Calls: 2 · Tokens: 6,200')).toBeInTheDocument()

  await user.click(screen.getByRole('button', { name: 'View details' }))

  const drawer = await screen.findByRole('dialog')
  expect(within(drawer).getByText('Agent Execution Details')).toBeInTheDocument()
  expect(within(drawer).getByText('5,200')).toBeInTheDocument()
  expect(within(drawer).getByText('Cache read 1,600')).toBeInTheDocument()
  expect(within(drawer).getByText('Cache write 104')).toBeInTheDocument()
  expect(within(drawer).getByText('Reasoning 150')).toBeInTheDocument()
})

test.each([
  ['repository-discovery', 'Scan stage', { chunk_id: 'chunk-1' }, 'Other work'],
  ['patch-synthesizer', 'Delivery stage', { delivery_id: 'delivery-1' }, 'Unknown delivery']
] as const)(
  'missing IDs do not remove %s calls from expanded totals',
  async (agent, stage, id, other) => {
    const user = userEvent.setup()
    const base = (observedRun as Run).execution_statistics?.groups[0]
    expect.assert(base)
    const group = {
      ...base,
      agent_name: agent,
      agent_phase: null,
      token_usage: {
        cache_read_input_tokens: 800,
        cache_creation_input_tokens: 52,
        reasoning_tokens: 75,
        input_tokens: 2_600,
        output_tokens: 500,
        total_tokens: 3_100
      }
    }
    renderComponent(
      <ExecutionStatistics
        statistics={{ ...statistics, groups: [{ ...group, ...id }, group] }}
        workflow="repository-review"
      />
    )
    await user.click(screen.getByRole('button', { name: 'View details' }))
    const drawer = await screen.findByRole('dialog')
    await user.click(within(drawer).getByRole('button', { name: new RegExp(stage) }))
    await user.click(await within(drawer).findByRole('row', { name: new RegExp(agent) }))

    const total = await within(drawer).findByRole('row', { name: /^Total/ })
    expect(within(total).getByText('5,200')).toBeInTheDocument()
    expect(within(total).getByText('1,000')).toBeInTheDocument()
    expect(within(drawer).getByRole('cell', { name: other })).toBeVisible()
  }
)

test('distinct provider and model pairs expand independently even when names contain colons', async () => {
  const user = userEvent.setup()
  const group = (observedRun as Run).execution_statistics?.groups[0]
  expect.assert(group)
  const groups = [
    { ...group, provider: 'local', model: 'team:model' },
    { ...group, provider: 'local:team', model: 'model' }
  ]
  renderComponent(
    <ExecutionStatistics statistics={{ ...statistics, groups }} workflow="repository-review" />
  )
  await user.click(screen.getByRole('button', { name: 'View details' }))
  const drawer = await screen.findByRole('dialog')
  await user.click(within(drawer).getByRole('button', { name: /Scan stage/ }))
  const buttons = await within(drawer).findAllByRole('button', { name: /repository-triager/ })
  expect(buttons).toHaveLength(2)
  await user.click(buttons[0]!)
  expect(buttons[0]).toHaveAttribute('aria-expanded', 'true')
  expect(buttons[1]).toHaveAttribute('aria-expanded', 'false')
})

test('empty and partial snapshots expose only their applicable states', () => {
  const empty: NonNullable<Run['execution_statistics']> = {
    ...statistics,
    ingestion_status: 'no_observations',
    complete_token_call_count: 0,
    observed_call_count: 0,
    usage_reported_call_count: 0,
    token_usage: {
      input_tokens: null,
      output_tokens: null,
      total_tokens: null,
      cache_read_input_tokens: null,
      cache_creation_input_tokens: null,
      reasoning_tokens: null
    }
  }
  const { rerender } = renderComponent(
    <ExecutionStatistics statistics={empty} workflow="pull-request-review" />
  )

  expect(screen.getByTestId('statistics-no-observations')).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'View details' })).not.toBeInTheDocument()

  rerender(
    <ExecutionStatistics
      statistics={{
        ...statistics,
        ingestion_status: 'partial_window'
      }}
      workflow="pull-request-review"
    />
  )

  expect(screen.getByTestId('statistics-warning')).toBeInTheDocument()
  expect(screen.queryByTestId('statistics-no-observations')).not.toBeInTheDocument()
})

test('a single call and token use the same metric labels as larger counts', () => {
  const single = {
    ...statistics,
    observed_call_count: 1,
    usage_reported_call_count: 1,
    complete_token_call_count: 1,
    token_usage: {
      input_tokens: 1,
      output_tokens: 0,
      total_tokens: 1,
      cache_read_input_tokens: null,
      cache_creation_input_tokens: null,
      reasoning_tokens: null
    }
  }
  renderComponent(<ExecutionStatistics statistics={single} workflow="issue-review" />)
  expect(screen.getByText('Calls: 1 · Tokens: 1')).toBeVisible()
})

test('statistics render in the selected language', () => {
  renderComponent(<ExecutionStatistics statistics={statistics} workflow="pull-request-review" />, {
    language: 'zh'
  })

  expect(screen.getByText('模型用量')).toBeInTheDocument()
  expect(screen.getByText('调用数：2 · Token 数：6,200')).toBeVisible()
  expect(screen.getByRole('button', { name: '查看明细' })).toBeInTheDocument()
})

test.each(['en', 'zh'] as const)(
  'contract statistics retain draft, refinement and numbered feedback labels in %s',
  async (language) => {
    const user = userEvent.setup()
    const run = observedRun as Run
    const labels =
      language === 'en'
        ? {
            details: 'View details',
            scan: 'Scan stage',
            review: 'Review stage',
            counts: 'Cases: 1 · Calls: 3 · Tokens: 6',
            draft: 'Draft',
            refinement: 'Refinement',
            initial: 'Initial review',
            feedback: 'Feedback retry'
          }
        : {
            details: '查看明细',
            scan: '扫描阶段',
            review: '审查阶段',
            counts: 'Case 数：1 · 调用数：3 · Token 数：6',
            draft: '初稿',
            refinement: '全局修正',
            initial: '首次审查',
            feedback: '反馈重试'
          }
    renderComponent(
      <ExecutionStatistics statistics={run.execution_statistics} workflow={run.workflow} />,
      { language }
    )
    await user.click(screen.getByRole('button', { name: labels.details }))
    const drawer = await screen.findByRole('dialog')
    await user.click(within(drawer).getByRole('button', { name: new RegExp(labels.scan) }))
    await user.click(await within(drawer).findByRole('row', { name: /repository-triager/ }))
    await waitFor(() => {
      expect(within(drawer).getByText(labels.draft, { exact: true })).toBeVisible()
      expect(within(drawer).getByText(labels.refinement, { exact: true })).toBeVisible()
    })

    const review = within(drawer).getByRole('button', { name: new RegExp(labels.review) })
    expect(within(review).getByText(labels.counts)).toBeVisible()
    await user.click(review)
    await user.click(await within(drawer).findByRole('button', { name: /Case case-1/ }))
    await waitFor(() => {
      expect(within(drawer).getByText(labels.initial, { exact: true })).toBeVisible()
      expect(within(drawer).getByText(labels.feedback + ' 1', { exact: true })).toBeVisible()
      expect(within(drawer).getByText(labels.feedback + ' 2', { exact: true })).toBeVisible()
    })
  }
)

test('feedback without an observed retry number is not presented as retry one', async () => {
  const user = userEvent.setup()
  const run = observedRun as Run
  const feedback = run.execution_statistics!.groups.find(
    (group) => group.agent_phase === 'feedback'
  )!
  renderComponent(
    <ExecutionStatistics
      statistics={{
        ...statistics,
        groups: [{ ...feedback, feedback_retry_index: null }]
      }}
      workflow="issue-review"
    />
  )
  await user.click(screen.getByRole('button', { name: 'View details' }))
  const drawer = await screen.findByRole('dialog')
  expect(within(drawer).getByText('Feedback retry', { exact: true })).toBeInTheDocument()
  expect(within(drawer).queryByText('Feedback retry 1', { exact: true })).not.toBeInTheDocument()
})

test('partial readings distinguish known tokens, missing data and an explicit zero', () => {
  const partial = {
    ...statistics,
    complete_token_call_count: 1,
    partial_tokens: 8200,
    token_usage: { ...statistics.token_usage, output_tokens: null, total_tokens: null }
  }
  const view = (value: typeof statistics) => (
    <ExecutionStatistics statistics={value} workflow="issue-review" />
  )
  const { rerender } = renderComponent(view(partial))
  expect(
    screen.getByText('Tokens: at least 8,200 · Calls with both input and output: 1/2')
  ).toBeVisible()
  expect(screen.getByTestId('statistics-warning')).toBeVisible()
  const unknown = Object.fromEntries(
    Object.keys(statistics.token_usage).map((key) => [key, null])
  ) as typeof statistics.token_usage
  rerender(
    view({
      ...partial,
      usage_reported_call_count: 0,
      complete_token_call_count: 0,
      partial_tokens: null,
      token_usage: unknown
    })
  )
  expect(screen.getByText('Tokens: unknown · Calls with both input and output: 0/2')).toBeVisible()
  rerender(
    view({
      ...statistics,
      token_usage: { ...unknown, input_tokens: 0, output_tokens: 0, total_tokens: 0 }
    })
  )
  expect(screen.getByText('Calls: 2 · Tokens: 0')).toBeVisible()
  expect(screen.queryByTestId('statistics-warning')).toBeNull()
})

test('stage totals stay unknown for an empty selection or an unsafe sum', async () => {
  const base = (observedRun as Run).execution_statistics?.groups[0]
  expect.assert(base)
  const groups = [Number.MAX_SAFE_INTEGER, 1].map((input_tokens) => ({
    ...base,
    model_call_count: 1,
    usage_reported_call_count: 1,
    token_usage: {
      input_tokens,
      output_tokens: 0,
      total_tokens: input_tokens,
      cache_read_input_tokens: null,
      cache_creation_input_tokens: null,
      reasoning_tokens: null
    }
  }))
  renderComponent(
    <ExecutionStatistics
      statistics={{
        ...statistics,
        groups,
        token_usage: { ...groups[0]!.token_usage, input_tokens: null, total_tokens: null }
      }}
      workflow="repository-review"
    />
  )
  await userEvent.click(screen.getByRole('button', { name: 'View details' }))
  const drawer = await screen.findByRole('dialog')
  expect(
    within(drawer).getByRole('button', { name: /Scan stage.*Calls: 2 · Tokens: —/ })
  ).toBeVisible()
  expect(
    within(drawer).getByRole('button', { name: /Delivery stage.*Calls: 0 · Tokens: —/ })
  ).toBeVisible()
})

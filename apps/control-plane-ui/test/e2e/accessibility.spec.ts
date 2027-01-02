import AxeBuilder from '@axe-core/playwright'
import type { Page } from '@playwright/test'

import { reopenViewerInput } from '../browser-flows/viewer.ts'
import { reviewRunsFixture, trajectoryCorpus } from '../support/contract-fixtures.ts'
import { expect, openAuthenticatedRuns, test } from './fixtures.ts'

type AxeViolation = Readonly<{
  id: string
  impact: string | null | undefined
  help: string
  targets: unknown[]
}>

async function expectNoAccessibilityViolations(page: Page): Promise<void> {
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze()
  const violations: AxeViolation[] = results.violations.map((violation) => ({
    id: violation.id,
    impact: violation.impact,
    help: violation.help,
    targets: violation.nodes.map((node) => node.target)
  }))

  expect(violations).toEqual([])
}

test.beforeEach(async ({ fixtureRuntime }) => {
  test.skip(
    fixtureRuntime.server === undefined,
    'Accessibility baselines require the stable local fixture data.'
  )
})

for (const theme of ['light', 'dark'] as const) {
  test(`runs list and hovered parked queue meet WCAG A/AA in ${theme} theme`, async ({ page }) => {
    await page.addInitScript((value) => localStorage.setItem('ui-theme', value), theme)
    await openAuthenticatedRuns(page)
    await expect(page.locator('tbody tr').first()).toBeVisible()
    await expectNoAccessibilityViolations(page)
    await page.locator('.parked-runs-summary-trigger').hover()
    await expectNoAccessibilityViolations(page)
  })
}

test('run detail has no detectable WCAG A/AA violations', async ({ page }) => {
  await openAuthenticatedRuns(page)
  await page.locator('tbody tr:first-child td a').first().click()
  await page.locator('.run-progress-timeline').waitFor()
  await expectNoAccessibilityViolations(page)
})

test('partial run usage and its warning remain readable', async ({ page }) => {
  const run = reviewRunsFixture('observed-run-token-usage-partial.json') as { run_id: string }
  const path = `/runs/${run.run_id}`
  await page.route(`**/api${path}`, (route) => route.fulfill({ json: { run } }))
  await page.route(`**/api${path}/events`, (route) => route.fulfill({ json: { events: [] } }))
  await page.route(`**/api${path}/publication-steps`, (route) =>
    route.fulfill({ json: { publication_steps: [] } })
  )
  await page.goto(path, { waitUntil: 'domcontentloaded' })
  await expect(page.getByTestId('statistics-warning')).toBeVisible()
  await expectNoAccessibilityViolations(page)

  await page.getByRole('button', { name: 'View details' }).click()
  const details = page.getByRole('dialog')
  await expect(
    details.getByText('Tokens: at least 12 · Calls with both input and output: 1/2')
  ).toBeVisible()
  await details.getByRole('button', { name: 'Expand all' }).click()
  const agent = details.getByRole('button', { name: /repository-discovery/ })
  await expect(agent).toHaveAttribute('aria-expanded', 'true')
  await expectNoAccessibilityViolations(page)
  await agent.press('Space')
  await expect(agent).toHaveAttribute('aria-expanded', 'false')
  await agent.press('Enter')
  await expect(agent).toHaveAttribute('aria-expanded', 'true')
  await details.getByRole('button', { name: 'Close details' }).click()
  await expect(details).toBeHidden()
})

test('memory workspace has no detectable WCAG A/AA violations', async ({ page }) => {
  await page.goto('/memory', { waitUntil: 'domcontentloaded' })
  await page.locator('.memory-overview-metrics').waitFor()
  await expectNoAccessibilityViolations(page)
})

test('memory graph toolbar and nodes have no detectable WCAG A/AA violations', async ({ page }) => {
  await page.goto('/memory', { waitUntil: 'domcontentloaded' })
  await page.getByRole('tab', { name: 'Versions' }).click()
  await page.locator('.version-graph-node[data-current]').waitFor()
  await expectNoAccessibilityViolations(page)
})

test('memory loading state has no detectable WCAG A/AA violations', async ({ page }) => {
  let release!: () => void
  const ready = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/memory/overview?*', async (route) => {
    await ready
    await route.continue()
  })
  try {
    await page.goto('/memory', { waitUntil: 'domcontentloaded' })
    await page.getByRole('status').filter({ hasText: 'Loading…' }).first().waitFor()
    await expectNoAccessibilityViolations(page)
  } finally {
    release()
  }
})

test('trajectory viewer has no detectable WCAG A/AA violations', async ({ page }) => {
  await page.goto('/viewer', { waitUntil: 'domcontentloaded' })
  await page.locator('main').waitFor()
  await expectNoAccessibilityViolations(page)
  await page.getByLabel('Paste trajectory JSONL').fill(trajectoryCorpus('usage-partial.jsonl'))
  await page.getByRole('button', { name: 'Render', exact: true }).click()
  await expect(page.getByText('Tokens: at least 0')).toBeVisible()
  await expectNoAccessibilityViolations(page)
  await reopenViewerInput(page)
  await page.getByLabel('Paste trajectory JSONL').fill(trajectoryCorpus('usage-normalized.jsonl'))
  await page.getByRole('button', { name: 'Render', exact: true }).click()
  await page.getByRole('button', { name: /Tokens: 15.*Usage details/ }).click()
  // Measure the final foreground and background after the popover has faded in.
  await expect(page.getByRole('dialog')).toHaveCSS('opacity', '1')
  await expect(page.getByText('Cache read', { exact: true })).toBeVisible()
  await expectNoAccessibilityViolations(page)
})

test('stable error state has no detectable WCAG A/AA violations', async ({ page }) => {
  await page.goto('/runs/fixture-artifact-load-error/files', {
    waitUntil: 'domcontentloaded'
  })
  await page.getByText('The run files could not be opened.', { exact: true }).waitFor()
  await expectNoAccessibilityViolations(page)
})

test('populated memory files and observations keep readable text', async ({ page }) => {
  await page.goto('/memory/versions/2/tree', { waitUntil: 'domcontentloaded' })
  await expect(page.locator('.memory-markdown')).toBeVisible()
  await expectNoAccessibilityViolations(page)
  await page.goto('/memory', { waitUntil: 'domcontentloaded' })
  await page.getByRole('tab', { name: 'Observations', exact: true }).click()
  await expect(page.locator('.memory-table tbody tr').first()).toBeVisible()
  await expectNoAccessibilityViolations(page)
})

test('loaded trajectory tool calls keep readable text', async ({ page }) => {
  await page.goto('/viewer', { waitUntil: 'domcontentloaded' })
  await page.getByRole('textbox').fill(
    JSON.stringify({
      seq: 1,
      event: 'message',
      message: {
        id: 'assistant',
        role: 'assistant',
        content: 'Inspect this file.',
        tool_calls: [{ id: 'call', name: 'read_file', args: { path: 'MEMORY.md' } }]
      }
    })
  )
  await page.getByRole('button', { name: 'Render', exact: true }).click()
  await expect(page.locator('.trajectory-tool-call')).toBeVisible()
  await expectNoAccessibilityViolations(page)
})

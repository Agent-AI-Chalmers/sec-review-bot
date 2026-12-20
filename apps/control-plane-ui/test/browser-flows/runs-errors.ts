import assert from 'node:assert/strict'

import type { Page } from '@playwright/test'

export async function runFixtureAdminFlow({
  name,
  page,
  base,
  waitUntil
}: {
  name: string
  page: Page
  base: string
  waitUntil: (
    predicate: () => boolean | Promise<boolean>,
    message: string,
    options?: { timeoutMs?: number; intervalMs?: number }
  ) => Promise<void>
}) {
  await page.goto(`${base}/runs`, { waitUntil: 'domcontentloaded' })
  await page.getByTestId('parked-runs').waitFor()
  const parkedRunId = await page.evaluate(async () => {
    const response = await fetch('/api/runs/parked')
    const body = (await response.json()) as { blocks: { run_id: string }[] }
    const [block] = body.blocks
    if (!block) {
      throw new Error('Expected a parked run')
    }
    return block.run_id
  })
  await page
    .getByTestId('parked-runs')
    .getByRole('button', { name: /These runs need your review/ })
    .click()
  const parkedDrawer = page.getByRole('dialog')
  await parkedDrawer.waitFor()
  assert.match(
    (await parkedDrawer.textContent()) ?? '',
    /Waiting \d/,
    `${name} the parked queue must show how long each run has waited`
  )
  await page.keyboard.press('Escape')
  await parkedDrawer.waitFor({ state: 'hidden' })
  await page.goto(`${base}/runs/${encodeURIComponent(parkedRunId)}`, {
    waitUntil: 'domcontentloaded'
  })
  await page.getByTestId('blocked-run').waitFor()
  assert.match(
    (await page.getByTestId('blocked-run').textContent()) ?? '',
    /Waiting \d/,
    `${name} the parked detail banner must show how long the run has waited`
  )
  await page.route('**/api/admin/runs/*/resume', (route) =>
    route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: '{"error":"admin_token_required"}'
    })
  )
  await page.getByRole('button', { name: 'Resume', exact: true }).click()
  const resumeDialog = page.getByRole('dialog', { name: 'Resume this run' })
  await resumeDialog.getByLabel('Admin token').fill('rejected-token')
  await resumeDialog.getByRole('button', { name: 'Resume run', exact: true }).click()
  await resumeDialog.getByText('That admin token was rejected.', { exact: true }).waitFor()
  assert.strictEqual(
    await page.getByLabel('Access token').count(),
    0,
    'an admin-token 401 must stay in the maintenance dialog'
  )
  await page.unroute('**/api/admin/runs/*/resume')

  // Synthetic transitions keep both page shapes independent of how many real
  // transitions a fixture run happens to have: exactly one full page, then one
  // row more. Appending to real transitions can produce 24+ rows, making page
  // two legitimately full and indistinguishable from a page-change race.
  let syntheticTransitionCount = 12
  await page.route('**/api/runs/*/events', async (route) => {
    const response = await route.fetch()
    const body = (await response.json()) as {
      events: { from_status: string | null; occurred_at: string; [key: string]: unknown }[]
    }
    const sample = body.events.find((event) => event.from_status !== null)
    assert.ok(sample, `${name} fixtures need a transition to synthesize`)
    const transitions = Array.from({ length: syntheticTransitionCount }, (_, index) => ({
      ...sample,
      event_id: `synthetic-transition-${index}`,
      occurred_at: new Date(Date.parse(sample.occurred_at) + (index + 1) * 1000).toISOString()
    }))
    await route.fulfill({
      response,
      json: {
        events: [...body.events.filter((event) => event.from_status === null), ...transitions]
      }
    })
  })
  await page.goto(`${base}/runs`, { waitUntil: 'domcontentloaded' })
  await page.locator('tbody tr td a').first().click()
  await page.locator('.run-progress-timeline').waitFor()
  const transitions = page.locator('.run-transitions')
  await transitions.locator('.transitions-entry').click()
  await transitions.locator('.transitions-body').waitFor()
  assert.strictEqual(
    await transitions.locator('.run-transition').count(),
    12,
    `${name} a full single page must list every transition`
  )
  assert.strictEqual(
    await transitions.locator('.mantine-Pagination-root').count(),
    0,
    `${name} a single page of transitions must not render pagination`
  )

  syntheticTransitionCount = 13
  await page.reload({ waitUntil: 'domcontentloaded' })
  await page.locator('.run-progress-timeline').waitFor()
  await transitions.locator('.transitions-entry').click()
  await transitions.locator('.transitions-body').waitFor()
  assert.strictEqual(
    await transitions.locator('.run-transition').count(),
    12,
    `${name} transitions must cap a page at 12 rows`
  )
  const pager = transitions.locator('.mantine-Pagination-root')
  assert.strictEqual(await pager.count(), 1)
  assert.strictEqual(
    await pager.evaluate((element) => getComputedStyle(element).justifyContent),
    'center',
    `${name} transition pagination must be centered`
  )
  const secondPage = pager.getByRole('button', { name: '2', exact: true })
  // Active run details poll in the background. A refresh can replace Mantine's
  // page button between Playwright's pointer-down and pointer-up, leaving focus
  // on page two without dispatching its click. This flow tests pagination state,
  // so dispatch the DOM click atomically in the page instead of racing the poll.
  await secondPage.evaluate((element) => {
    if (!(element instanceof HTMLElement)) {
      throw new Error('Expected an HTML control')
    }
    element.click()
  })
  await waitUntil(
    async () => (await transitions.locator('.run-transition').count()) === 1,
    `${name} the second transition page must show the remaining row`
  )
  await page.unroute('**/api/runs/*/events')
}

export async function runRunsErrorFlow({
  name,
  runsPage: page,
  base,
  waitUntil
}: {
  name: string
  runsPage: Page
  base: string
  waitUntil: (
    predicate: () => boolean | Promise<boolean>,
    message: string,
    options?: { timeoutMs?: number; intervalMs?: number }
  ) => Promise<void>
}) {
  // The caller has already authenticated and loaded the Runs list.
  await page.getByRole('heading', { name: 'Runs' }).waitFor()
  await page.route('**/api/runs*', (route) =>
    route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: '{"error":"unauthorized"}'
    })
  )
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await page.getByLabel('Access token').waitFor({ state: 'visible' })
  await page.unroute('**/api/runs*')

  await page.goto(`${base}/runs`, { waitUntil: 'domcontentloaded' })
  await page.getByRole('heading', { name: 'Runs' }).waitFor()
  await page.route('**/api/runs*', (route) =>
    route.fulfill({
      status: 502,
      contentType: 'application/json',
      body: '{"error":"review_runs_unavailable"}'
    })
  )
  await page.getByRole('button', { name: 'Refresh', exact: true }).click()
  await waitUntil(
    async () =>
      /Review Runs is unavailable\./.test(
        (await page.locator('[role="alert"]').first().textContent()) ?? ''
      ),
    `${name} an unavailable Review Runs must say so`
  )
  await page.unroute('**/api/runs*')
}

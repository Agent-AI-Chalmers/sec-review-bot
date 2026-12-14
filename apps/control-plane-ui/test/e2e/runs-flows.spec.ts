import { setTimeout as delay } from 'node:timers/promises'

import type { Page } from '@playwright/test'
import type { PreviewServer } from 'vite'

import {
  runRunsChineseCheck,
  runRunsClockCheck,
  runRunsInputAndThemeChecks
} from '../browser-flows/runs-environments.js'
import { runFixtureAdminFlow, runRunsErrorFlow } from '../browser-flows/runs-errors.js'
import { runFixtureRunDeliveryFlow } from '../browser-flows/runs-fixture-delivery.js'
import {
  runFixtureRunListFlow,
  runFixtureRunRangeFlow
} from '../browser-flows/runs-fixture-list.js'
import { runFixtureRunStatisticsFlow } from '../browser-flows/runs-fixture-statistics.js'
import { runRunsTimelineFlow } from '../browser-flows/runs-timeline.js'
import { runRunsFlow } from '../browser-flows/runs.js'
import { MOCK_API_NOW, openAuthenticatedRuns, test } from './fixtures.js'

const EXPECTED_HEADERS = [
  'Run',
  'Workflow',
  'Platform',
  'Preparation',
  'Execution',
  'Publication',
  'Last activity',
  'Failure code'
]

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  message: string,
  { timeoutMs = 5_000, intervalMs = 50 } = {}
) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await predicate()) {
      return
    }
    if (Date.now() > deadline) {
      throw new Error(message)
    }
    await delay(intervalMs)
  }
}

async function waitUntilValue<T>(
  produce: () => Promise<T>,
  predicate: (value: T) => boolean,
  message: string,
  { timeoutMs = 5_000, intervalMs = 50 } = {}
) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await produce()
    if (predicate(value)) {
      return value
    }
    if (Date.now() > deadline) {
      throw new Error(message)
    }
    await delay(intervalMs)
  }
}

async function runFilesError(page: Page, baseURL: string) {
  await page.goto(`${baseURL}/runs/fixture-artifact-load-error/files`, {
    waitUntil: 'domcontentloaded'
  })
  await page.getByText('The run files could not be opened.', { exact: true }).waitFor()
  await page.getByRole('link', { name: 'Download execution archive' }).waitFor()
}

async function skipEmptyExternalRuns(
  page: Page,
  fixtureRuntime: { baseURL: string; server: PreviewServer | undefined }
) {
  if (fixtureRuntime.server !== undefined) {
    return
  }
  test.skip(
    (await page.locator('tbody tr').count()) === 0,
    'The external deployment currently has no runs to inspect.'
  )
}

test('runs browser behavior', async ({ page, fixtureRuntime }, testInfo) => {
  await openAuthenticatedRuns(page)

  const hasRuns = await runRunsFlow({
    name: testInfo.project.name,
    viewport: page.viewportSize(),
    page,
    server: fixtureRuntime.server,
    waitUntil,
    expectedHeaders: EXPECTED_HEADERS,
    screenshotPath: testInfo.outputPath('runs.png')
  })
  test.skip(!hasRuns, 'The external deployment currently has no runs to inspect.')
})

test('fixture run list covers pagination, filters and identity navigation', async ({
  page,
  fixtureRuntime
}, testInfo) => {
  test.skip(
    fixtureRuntime.server === undefined,
    'Fixture-specific list and detail cases are not run against an external deployment.'
  )
  await openAuthenticatedRuns(page)
  await runFixtureRunListFlow({
    name: testInfo.project.name,
    page,
    base: fixtureRuntime.baseURL,
    waitUntil
  })
})

test(
  'fixture time ranges wait for filtered responses',
  { tag: '@desktop-only' },
  async ({ page, fixtureRuntime }) => {
    test.skip(
      fixtureRuntime.server === undefined,
      'Time range expectations require stable local fixtures.'
    )
    await page.addInitScript(() => localStorage.setItem('ui-auto-refresh', 'false'))
    await openAuthenticatedRuns(page)
    let delayed = false
    await page.route('**/api/runs?*', async (route) => {
      if (!delayed && new URL(route.request().url()).searchParams.has('from')) {
        delayed = true
        // Deliberate network latency exceeds the old 5s DOM polling budget.
        // This is a fault injection, never a wait for the page to become ready.
        await delay(6500)
      }
      await route.continue()
    })
    try {
      await runFixtureRunRangeFlow({ page })
    } finally {
      await page.unrouteAll({ behavior: 'wait' })
    }
  }
)

test('fixture run detail explains statistics and transitions', async ({
  page,
  fixtureRuntime
}, testInfo) => {
  test.skip(
    fixtureRuntime.server === undefined,
    'Fixture-specific list and detail cases are not run against an external deployment.'
  )
  await runFixtureRunStatisticsFlow({
    name: testInfo.project.name,
    viewport: page.viewportSize(),
    page,
    base: fixtureRuntime.baseURL,
    waitUntil
  })
})

test('fixture run detail presents artifacts and delivery', async ({
  page,
  fixtureRuntime
}, testInfo) => {
  test.skip(
    fixtureRuntime.server === undefined,
    'Fixture-specific list and detail cases are not run against an external deployment.'
  )
  await runFixtureRunDeliveryFlow({
    name: testInfo.project.name,
    viewport: page.viewportSize(),
    page,
    base: fixtureRuntime.baseURL,
    waitUntil
  })
  await runFilesError(page, fixtureRuntime.baseURL)
})

test('runs remain usable with touch input and both themes', async ({
  page,
  browser,
  fixtureRuntime
}, testInfo) => {
  if (fixtureRuntime.server === undefined) {
    await openAuthenticatedRuns(page)
    await skipEmptyExternalRuns(page, fixtureRuntime)
  }
  await runRunsInputAndThemeChecks({
    name: testInfo.project.name,
    viewport: page.viewportSize(),
    browser,
    base: fixtureRuntime.baseURL,
    storageState: await page.context().storageState(),
    waitUntil,
    waitUntilValue
  })
})

test('run timeline preserves time and state semantics', async ({
  page,
  fixtureRuntime
}, testInfo) => {
  await openAuthenticatedRuns(page)
  await skipEmptyExternalRuns(page, fixtureRuntime)
  await runRunsTimelineFlow({
    name: testInfo.project.name,
    runsPage: page,
    base: fixtureRuntime.baseURL,
    waitUntil
  })
})

test(
  'fixture admin controls isolate credentials and paginate transitions',
  { tag: '@desktop-only' },
  async ({ page, fixtureRuntime }, testInfo) => {
    test.skip(
      fixtureRuntime.server === undefined,
      'Fixture admin scenarios are not run against an external deployment.'
    )
    await runFixtureAdminFlow({
      name: testInfo.project.name,
      page,
      base: fixtureRuntime.baseURL,
      waitUntil
    })
  }
)

test('run errors distinguish session expiry from backend failure', async ({
  page,
  fixtureRuntime
}, testInfo) => {
  await openAuthenticatedRuns(page)
  await runRunsErrorFlow({
    name: testInfo.project.name,
    runsPage: page,
    base: fixtureRuntime.baseURL,
    waitUntil
  })
})

test(
  'running duration advances without a refetch',
  { tag: '@desktop-only' },
  async ({ page, browser, fixtureRuntime }, testInfo) => {
    if (fixtureRuntime.server === undefined) {
      await openAuthenticatedRuns(page)
      await skipEmptyExternalRuns(page, fixtureRuntime)
    }
    await runRunsClockCheck({
      name: testInfo.project.name,
      viewport: page.viewportSize(),
      browser,
      base: fixtureRuntime.baseURL,
      storageState: await page.context().storageState(),
      now:
        fixtureRuntime.server === undefined
          ? await page.evaluate(() => Date.now())
          : Date.parse(MOCK_API_NOW),
      waitUntil
    })
  }
)

test(
  'Chinese run wording preserves publication and duration semantics',
  { tag: '@desktop-only' },
  async ({ page, browser, fixtureRuntime }, testInfo) => {
    if (fixtureRuntime.server === undefined) {
      await openAuthenticatedRuns(page)
      await skipEmptyExternalRuns(page, fixtureRuntime)
    }
    await runRunsChineseCheck({
      name: testInfo.project.name,
      viewport: page.viewportSize(),
      browser,
      base: fixtureRuntime.baseURL,
      storageState: await page.context().storageState(),
      waitUntilValue
    })
  }
)

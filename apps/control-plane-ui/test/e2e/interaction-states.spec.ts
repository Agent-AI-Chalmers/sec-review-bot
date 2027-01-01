import type { Locator, Page } from '@playwright/test'

import { expect, openAuthenticatedRuns, test } from './fixtures.ts'

async function tabTo(page: Page, target: Locator): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await page.keyboard.press('Tab')
    if (await target.evaluate((element) => element === document.activeElement)) {
      return
    }
  }
  throw new Error('Target was not reached through keyboard navigation')
}

async function expectKeyboardOutline(page: Page, target: Locator): Promise<void> {
  const before = await target.evaluate((element) => getComputedStyle(element).outline)
  await tabTo(page, target)
  await expect(target).toBeFocused()
  const focus = await target.evaluate((element) => {
    const style = getComputedStyle(element)
    // Let the browser resolve alpha for any CSS color syntax.
    const pixel = new OffscreenCanvas(1, 1).getContext('2d')!
    pixel.fillStyle = style.outlineColor
    pixel.fillRect(0, 0, 1, 1)
    return {
      focusVisible: element.matches(':focus-visible'),
      outline: style.outline,
      width: parseFloat(style.outlineWidth),
      alpha: pixel.getImageData(0, 0, 1, 1).data[3]
    }
  })
  expect(focus.focusVisible).toBe(true)
  expect(focus.outline).not.toBe(before)
  expect(focus.width).toBeGreaterThan(0)
  expect(focus.alpha).toBeGreaterThan(0)
}

test.beforeEach(async ({ fixtureRuntime }) => {
  test.skip(
    fixtureRuntime.server === undefined,
    'Interaction state checks require the stable local fixture data.'
  )
})

test('primary links and commands show a nontransparent outline on keyboard focus', async ({
  page
}) => {
  await openAuthenticatedRuns(page)

  await expectKeyboardOutline(page, page.getByRole('link', { name: 'Runs', exact: true }))
  await expectKeyboardOutline(page, page.getByRole('button', { name: 'Jump to run' }))
})

test('disabled and loading button states match their behavior', async ({ page }) => {
  await openAuthenticatedRuns(page)
  await expect(page.getByRole('button', { name: 'Previous page' })).toBeDisabled()

  let releaseRequest: (() => void) | undefined
  const requestGate = new Promise<void>((resolve) => {
    releaseRequest = resolve
  })
  await page.route('**/api/runs?**', async (route) => {
    await requestGate
    await route.continue()
  })

  const refresh = page.getByRole('button', { name: 'Refresh', exact: true })
  await refresh.click()
  await expect(refresh).toBeDisabled()
  await expect(refresh.locator('.mantine-Loader-root')).toBeVisible()

  releaseRequest?.()
  await expect(refresh).toBeEnabled()
  await expect(refresh.locator('.mantine-Loader-root')).toHaveCount(0)
})

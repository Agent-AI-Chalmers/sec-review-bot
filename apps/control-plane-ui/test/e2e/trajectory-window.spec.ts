import { Buffer } from 'node:buffer'

import type { Page } from '@playwright/test'

import { expect, test } from './fixtures.js'

const events = Array.from({ length: 161 }, (_, index) => {
  const id = String(index)
  const message =
    index === 0
      ? {
          role: 'assistant',
          id,
          content: 'Opening request',
          tool_calls: [{ id: 'lookup', name: 'lookup', args: {} }]
        }
      : index === 160
        ? { role: 'tool', id, tool_call_id: 'lookup', name: 'lookup', content: 'Final result' }
        : { role: 'user', id, content: `Reading entry ${index}.` }
  return { seq: index + 1, event: 'message', message }
})

async function loadViewer(page: Page) {
  await page.goto('/viewer')
  await page.locator('input[type=file]').setInputFiles({
    name: 'long.jsonl',
    mimeType: 'text/plain',
    buffer: Buffer.from(events.map((event) => JSON.stringify(event)).join('\n'))
  })
  await expect(page.getByText('Opening request', { exact: true })).toBeVisible()
  await expect(page.getByLabel('Paste trajectory JSONL')).toBeHidden()
}

test('offscreen tool links restore the request and its collapsed message', async ({ page }) => {
  await loadViewer(page)
  const forward = page.getByRole('button', { name: 'Jump to result' })
  const back = page.getByRole('button', { name: 'Back to call' })
  await expect(back).toHaveCount(0)
  const message = page.getByRole('button', { name: 'Message', exact: true }).first()
  await message.click()
  await forward.click()
  await expect(back).toBeInViewport()
  await expect(forward).toHaveCount(0)
  await back.click()
  await expect(forward).toBeInViewport()
  await expect(message).toHaveAttribute('aria-expanded', 'false')
})

test('the minimap follows filtered rows and restores the reading position @desktop-only', async ({
  page
}) => {
  await loadViewer(page)
  const slider = page.getByRole('slider')
  await expect(slider).toHaveAttribute('aria-valuemax', '161')
  await slider.press('End')
  await expect(page.locator('.trajectory-timeline').getByText('Final result')).toBeInViewport()
  await slider.press('Home')
  await expect(page.locator('.trajectory-timeline').getByText('Opening request')).toBeInViewport()
  await page.getByPlaceholder('Search messages, tools, and arguments').fill('Reading entry')
  await expect(slider).toHaveAttribute('aria-valuemax', '159')
  await slider.click({ position: { x: 5, y: 150 } })
  await expect(slider).toHaveAttribute('aria-valuenow', '80')
  const middle = page
    .locator('.trajectory-timeline')
    .getByText('Reading entry 80.', { exact: true })
  await expect(middle).toBeInViewport()
  await page.getByRole('link', { name: 'Memory', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Memory', exact: true })).toBeVisible()
  await page.getByRole('link', { name: 'Viewer', exact: true }).click()
  await expect(middle).toBeInViewport()
  await slider.focus()
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('ArrowDown')
  }
  await expect(slider).toHaveAttribute('aria-valuenow', '84')
  await expect(
    page.locator('.trajectory-timeline').getByText('Reading entry 84.', { exact: true })
  ).toBeInViewport()
})

test('a long memory trajectory scrolls inside its dialog', async ({ page }) => {
  await page.route('**/trajectory/content', (route) => route.fulfill({ json: { events } }))
  await page.goto('/memory')
  await page.getByRole('tab', { name: 'Versions', exact: true }).click()
  await page.getByText('List', { exact: true }).click()
  await page.getByRole('button', { name: 'Trajectory', exact: true }).first().click()
  const dialog = page.getByRole('dialog', { name: 'Memory maintainer trajectory' })
  const back = dialog.getByRole('button', { name: 'Back to call' })
  await dialog.getByRole('button', { name: 'Jump to result' }).click({ timeout: 10000 })
  await expect(back).toBeInViewport()
  await back.click()
  await expect(dialog.getByText('Opening request')).toBeInViewport()
})

for (const [paging, arrow, step] of [
  ['PageDown', 'ArrowDown', 1],
  ['PageUp', 'ArrowUp', -1]
] as const) {
  test(`minimap arrows follow the viewport after ${paging} @desktop-only`, async ({ page }) => {
    await loadViewer(page)
    const slider = page.getByRole('slider')
    await slider.click({ position: { x: 5, y: 150 } })
    await expect(slider).toHaveAttribute('aria-valuenow', '81')
    await expect(slider).toBeFocused()
    await page.keyboard.press(paging)
    // A single page key can emit several scrollend events as virtual rows are measured.
    let previous = ''
    let stableSamples = 0
    let position = 81
    await expect
      .poll(
        async () => {
          const sample = await slider.evaluate((element) => ({
            position: Number(element.getAttribute('aria-valuenow')),
            offset: window.scrollY,
            height: document.documentElement.scrollHeight
          }))
          position = sample.position
          const snapshot = JSON.stringify(sample)
          stableSamples = snapshot === previous ? stableSamples + 1 : 1
          previous = snapshot
          return (position - 81) * step > 0 && stableSamples >= 3
        },
        { intervals: [50], message: 'Paging and virtual row measurements should settle' }
      )
      .toBe(true)
    await page.keyboard.press(arrow)
    await expect(slider).toHaveAttribute('aria-valuenow', String(position + step))
  })
}

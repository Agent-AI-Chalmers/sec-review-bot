import { expect, test } from './fixtures.js'

test('production viewer and memory initialize with application styles @desktop-only', async ({
  page,
  fixtureRuntime
}) => {
  test.skip(
    fixtureRuntime.server === undefined,
    'This regression checks the local production bundle.'
  )
  const errors: Error[] = []
  page.on('pageerror', (error) => errors.push(error))
  await page.addInitScript(() => {
    localStorage.setItem('ui-language', 'en')
    localStorage.setItem('ui-theme', 'light')
  })
  await page.goto('/viewer', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: 'Trajectory Viewer', exact: true })).toBeVisible()
  const height = page.viewportSize()!.height
  await expect(page.getByRole('main')).toHaveCSS('min-height', `${height - 58}px`)
  await page.getByRole('textbox', { name: 'Paste trajectory JSONL' }).fill(
    JSON.stringify({
      seq: 1,
      event: 'message',
      message: { id: 'production-probe', role: 'assistant', content: '**Production evidence**' }
    })
  )
  await page.getByRole('button', { name: 'Render', exact: true }).click()
  await expect(page.locator('.trajectory-timeline strong')).toHaveText('Production evidence')

  // Viewer alone does not load the editor dependencies used by Memory.
  await page.goto('/memory', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: 'Memory', exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Edit current memory', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Edit memory files' })).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Workspace editor' })).toBeVisible()
  expect(errors).toEqual([])
})

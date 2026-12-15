import { expect, test } from './fixtures.js'

test('a failed range change retries the visible range and allows a new selection', async ({
  page,
  fixtureRuntime
}) => {
  test.skip(!fixtureRuntime.server, 'Range changes use a local memory fixture.')
  const requested = '**/api/memory/overview?range=90d'
  await page.route(requested, (route) => route.fulfill({ status: 503, json: {} }), { times: 1 })
  await page.goto('/memory')
  const ninetyDays = page.getByText('90 days', { exact: true })
  await ninetyDays.click()
  const error = page.getByRole('alert')
  const thirtyDays = page.getByRole('radio', { name: '30 days' })
  await expect(error).toBeVisible()
  await expect(thirtyDays).toBeChecked()

  const retry = page.waitForRequest('**/api/memory/overview*')
  await error.getByRole('button', { name: 'Retry' }).click()
  expect(new URL((await retry).url()).searchParams.get('range')).toBe('30d')
  await expect(error).toBeHidden()
  await expect(thirtyDays).toBeChecked()

  await ninetyDays.click()
  await expect(page.getByRole('radio', { name: '90 days' })).toBeChecked()
})

test(
  'long editor lines wrap within a narrow memory workspace',
  { tag: '@mobile-only' },
  async ({ page, fixtureRuntime }) => {
    test.skip(
      fixtureRuntime.server === undefined,
      'Editing checks require an isolated local memory fixture.'
    )
    await page.setViewportSize({ width: 320, height: 900 })
    await page.goto('/memory')
    await page.getByRole('button', { name: 'Edit current memory', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit memory files' })
    const editor = dialog.getByRole('textbox', { name: 'Workspace editor' })
    const content = 'A repository-specific observation. '.repeat(20)
    // Type through the keyboard so CodeMirror's input handling is exercised.
    await editor.click()
    await editor.press('ControlOrMeta+A')
    await page.keyboard.insertText(content)
    await expect(editor).toHaveText(content)
    await expect(editor.locator('.cm-line')).toHaveCount(1)

    // A single logical line must occupy multiple visual lines without overflowing.
    await expect
      .poll(() =>
        editor.locator('.cm-line').evaluate((line) => line.getBoundingClientRect().height)
      )
      .toBeGreaterThan(40)
    await expect
      .poll(() => editor.evaluate((element) => element.scrollWidth - element.clientWidth))
      .toBeLessThanOrEqual(1)
  }
)

test('memory-tree automation mutates only this test fixture server', async ({
  page,
  fixtureRuntime
}) => {
  test.skip(
    fixtureRuntime.server === undefined,
    'This state-mutating check is limited to an isolated local fixture server.'
  )

  await page.goto('/memory')

  const control = page.getByRole('switch', {
    name: 'Auto-update'
  })
  await expect(control).toBeChecked()

  await control.click()
  try {
    await expect(control).not.toBeChecked()
  } finally {
    if (!(await control.isChecked())) {
      await control.click()
    }
  }
  await expect(control).toBeChecked()
})

test('a pending memory commit protects the submitted draft until a response arrives', async ({
  page,
  fixtureRuntime
}) => {
  test.skip(!fixtureRuntime.server, 'Editing uses a disposable memory fixture.')
  const response = Promise.withResolvers<void>()
  await page.route('**/api/memory/edit', async (route) => {
    await response.promise
    await route.fulfill({ status: 503, json: { error: 'unavailable' } })
  })
  await page.goto('/memory')
  await page.getByRole('button', { name: 'Edit current memory' }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit memory files' })
  const editor = dialog.getByRole('textbox', { name: 'Workspace editor' })
  await editor.click()
  await editor.press('ControlOrMeta+A')
  await page.keyboard.insertText('Pending draft')
  const submitted = page.waitForRequest('**/api/memory/edit')
  try {
    await dialog.getByRole('button', { name: 'Commit version' }).click()
    await submitted
    await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(dialog).toBeVisible()
    await editor.focus()
    await expect(editor).not.toBeFocused()
    await expect(page.getByRole('dialog', { name: 'Discard memory changes?' })).not.toBeVisible()
  } finally {
    response.resolve()
  }
  await expect(dialog.getByText('The edit could not be committed.')).toBeVisible()
  await expect(editor).toHaveText('Pending draft')
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeEnabled()
})

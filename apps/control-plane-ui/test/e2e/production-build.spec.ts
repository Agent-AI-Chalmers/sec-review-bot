import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'
import { build, preview, type PreviewServer } from 'vite'
import { mockApi } from '../../mock-api/index.js'

test('production viewer and memory initialize with application styles @desktop-only', async ({
  page
}) => {
  test.skip(
    process.env.CONTROL_PLANE_UI_BASE_URL !== undefined,
    'This regression builds and serves a local production bundle.'
  )
  const root = fileURLToPath(new URL('../../', import.meta.url))
  const outDir = await mkdtemp(join(tmpdir(), 'control-plane-ui-production-'))
  let server: PreviewServer | undefined
  const previousNodeEnv = process.env.NODE_ENV
  const errors: Error[] = []
  page.on('pageerror', (error) => errors.push(error))
  try {
    // A development fixture cannot expose dependency initialization failures from chunk splitting.
    // Earlier Vite development fixtures can leave NODE_ENV set in this worker.
    process.env.NODE_ENV = 'production'
    await build({ root, build: { outDir, emptyOutDir: true } })
    server = await preview({
      root,
      plugins: [mockApi()],
      build: { outDir },
      preview: { host: '127.0.0.1', port: 0, strictPort: true }
    })
    const baseURL = server.resolvedUrls?.local[0]
    if (baseURL === undefined) {
      throw new Error('Production preview did not report a local URL.')
    }
    await page.addInitScript(() => {
      localStorage.setItem('ui-language', 'en')
      localStorage.setItem('ui-theme', 'light')
    })
    await page.goto(new URL('/viewer', baseURL).href)
    await expect(
      page.getByRole('heading', { name: 'Trajectory Viewer', exact: true })
    ).toBeVisible()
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
    await page.goto(new URL('/memory', baseURL).href, { waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { name: 'Memory', exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Edit current memory', exact: true }).click()
    await expect(page.getByRole('dialog', { name: 'Edit memory files' })).toBeVisible()
    await expect(page.getByRole('textbox', { name: 'Workspace editor' })).toBeVisible()
    expect(errors).toEqual([])
  } finally {
    try {
      await server?.close()
    } finally {
      if (previousNodeEnv === undefined) {
        delete process.env.NODE_ENV
      } else {
        process.env.NODE_ENV = previousNodeEnv
      }
      await rm(outDir, { recursive: true, force: true })
    }
  }
})

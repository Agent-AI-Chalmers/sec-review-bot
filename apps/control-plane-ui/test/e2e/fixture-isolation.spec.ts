import { preview } from 'vite'

import createViteConfig from '../../vite.config.js'
import { expect, test } from './fixtures.js'

test('preview fixtures keep sessions isolated while sharing the build @desktop-only', async ({
  request,
  fixtureRuntime
}) => {
  test.skip(fixtureRuntime.server === undefined, 'This check owns two local fixture servers.')
  const buildDirectory = process.env.CONTROL_PLANE_UI_E2E_BUILD_DIR
  if (buildDirectory === undefined) {
    throw new Error('The Playwright global setup did not prepare the E2E build.')
  }
  const other = await preview({
    ...createViteConfig(),
    configFile: false,
    build: { outDir: buildDirectory },
    preview: { host: '127.0.0.1', port: 0, strictPort: true }
  })
  try {
    const otherURL = other.resolvedUrls!.local[0]
    expect((await request.get('/api/runs?limit=20')).status()).toBe(200)
    expect((await request.delete('/api/session')).status()).toBe(204)
    expect((await request.get('/api/runs?limit=20')).status()).toBe(401)
    expect((await request.get(new URL('/api/runs?limit=20', otherURL).href)).status()).toBe(200)
  } finally {
    await other.close()
  }
})

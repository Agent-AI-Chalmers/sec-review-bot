import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'vite'

export default async function setup() {
  if (process.env.CONTROL_PLANE_UI_BASE_URL !== undefined) {
    return
  }

  const outDir = await mkdtemp(join(tmpdir(), 'control-plane-ui-e2e-'))
  const previousNodeEnv = process.env.NODE_ENV
  try {
    process.env.NODE_ENV = 'production'
    await build({
      root: fileURLToPath(new URL('../../', import.meta.url)),
      build: { outDir, emptyOutDir: true }
    })
    process.env.CONTROL_PLANE_UI_E2E_BUILD_DIR = outDir
  } catch (error) {
    await rm(outDir, { recursive: true, force: true })
    throw error
  } finally {
    if (previousNodeEnv === undefined) {
      delete process.env.NODE_ENV
    } else {
      process.env.NODE_ENV = previousNodeEnv
    }
  }

  return async () => {
    delete process.env.CONTROL_PLANE_UI_E2E_BUILD_DIR
    await rm(outDir, { recursive: true, force: true })
  }
}

import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { test } from 'vitest'

const execFileAsync = promisify(execFile)

test('test runner isolates inherited Git settings while preserving repository attributes', async () => {
  await using suite = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'git-isolation-test-'))
  const root = suite.path
  // The nested run has no workspace lockfile. Sharing the parent cache would invalidate
  // modules while the other workers are still loading them.
  await fs.writeFile(
    path.join(root, 'vitest.config.mjs'),
    "export default { test: { name: 'unit', fsModuleCachePath: './cache' } }\n"
  )
  await fs.copyFile(
    path.join(import.meta.dirname, 'fixtures', 'git-environment-probe.ts'),
    path.join(root, 'probe.test.ts')
  )
  await fs.mkdir(path.join(root, 'xdg', 'git'), { recursive: true })
  await fs.writeFile(path.join(root, 'xdg', 'git', 'attributes'), '* text eol=crlf\n')
  const config = path.join(root, 'user.gitconfig')
  await fs.writeFile(config, '[core]\n\tautocrlf = true\n[commit]\n\tgpgsign = true\n')
  await execFileAsync(
    process.execPath,
    [path.join(import.meta.dirname, '..', 'scripts', 'test-runner.mjs'), 'unit'],
    {
      cwd: root,
      timeout: 60_000,
      env: {
        ...process.env,
        XDG_CONFIG_HOME: path.join(root, 'xdg'),
        GIT_CONFIG_GLOBAL: config,
        GIT_DIR: path.join(root, 'nonexistent.git'),
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'core.autocrlf',
        GIT_CONFIG_VALUE_0: 'true'
      }
    }
  )
})

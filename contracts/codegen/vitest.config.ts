import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // TODO(vitest-dev/vitest#11748): Drop after upgrading to a stable Vitest with per-lockfile
    // caches. Concurrent package runs can clear shared cache files on 5.1.2.
    fsModuleCachePath: `${import.meta.dirname}/node_modules/.vitest-cache`,
    include: ['test/*.test.ts'],
    testTimeout: 30_000
  }
})

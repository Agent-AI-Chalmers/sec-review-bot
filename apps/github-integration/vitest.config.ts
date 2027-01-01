import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // TODO(vitest-dev/vitest#11748): Drop after upgrading to a stable Vitest with per-lockfile
    // caches. Concurrent package runs can clear shared cache files on 5.1.2.
    fsModuleCachePath: `${import.meta.dirname}/node_modules/.vitest-cache`,
    restoreMocks: true,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    projects: [
      {
        extends: true,
        test: {
          name: 'types',
          include: [],
          typecheck: {
            enabled: true,
            only: true,
            include: ['test/**/*.test-d.ts']
          }
        }
      },
      {
        extends: true,
        test: {
          name: 'unit',
          include: ['test/**/*.test.ts'],
          exclude: ['test/integration/**']
        }
      },
      {
        extends: true,
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.ts']
        }
      }
    ]
  }
})

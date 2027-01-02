import crypto from 'node:crypto'

import { Pool } from 'pg'
import { test as base } from 'vitest'

import { PostgresMemoryCatalogStore } from '../../src/catalog-store.ts'

export const databaseUrl = process.env.TEST_DATABASE_URL
if (databaseUrl === undefined) {
  throw new Error('TEST_DATABASE_URL is required for integration tests.')
}

export const test = base.extend<{
  catalog: { store: PostgresMemoryCatalogStore; pool: Pool }
}>({
  // Vitest requires destructuring even when the fixture has no dependencies.
  // oxlint-disable-next-line no-empty-pattern
  catalog: async ({}, use) => {
    const schema = `memory_catalog_${crypto.randomUUID().replaceAll('-', '_')}`
    await using resources = new AsyncDisposableStack()
    const administrator = new Pool({ connectionString: databaseUrl })
    resources.defer(() => administrator.end())
    await administrator.query(`create schema ${schema}`)
    resources.defer(async () => {
      await administrator.query(`drop schema if exists ${schema} cascade`)
    })
    const pool = new Pool({
      connectionString: databaseUrl,
      options: `-c search_path=${schema},public`
    })
    const store = new PostgresMemoryCatalogStore('unused', pool)
    resources.defer(() => store.close())
    await store.initialize()
    await use({ store, pool })
  }
})

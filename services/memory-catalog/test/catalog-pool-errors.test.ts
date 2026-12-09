import { Pool } from 'pg'
import { expect, test, vi } from 'vitest'

import { PostgresMemoryCatalogStore } from '../src/catalog-store.js'

test('idle pool failures are reported without terminating the catalog', async () => {
  const pool = new Pool({ connectionString: 'postgresql://unused@127.0.0.1:1/unused' })
  const store = new PostgresMemoryCatalogStore('unused', pool)
  const report = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  try {
    // An idle connection failure has no query promise to catch its error.
    expect(() => pool.emit('error', new Error('Connection terminated unexpectedly'))).not.toThrow()
    expect(() => pool.emit('error', new Error('Another idle connection closed'))).not.toThrow()
    expect(report).toHaveBeenCalledTimes(2)
    expect(report).toHaveBeenNthCalledWith(
      1,
      'memory_catalog_pool_idle_client_error',
      'Connection terminated unexpectedly'
    )
    expect(report).toHaveBeenNthCalledWith(
      2,
      'memory_catalog_pool_idle_client_error',
      'Another idle connection closed'
    )
  } finally {
    await store.close()
  }
})

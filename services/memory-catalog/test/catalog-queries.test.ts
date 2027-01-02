import { expect, test, vi } from 'vitest'

import { InvalidCatalogCursorError, PostgresMemoryCatalogQueries } from '../src/catalog-queries.ts'

const position = { createdAt: '2026-10-23T00:00:00Z', rowId: 'row-1' }

test.each([
  ['invalid JSON', 'not-json'],
  ['invalid date', JSON.stringify({ ...position, createdAt: 'invalid' })],
  ['empty row ID', JSON.stringify({ ...position, rowId: '' })],
  ['numeric row ID', JSON.stringify({ ...position, rowId: 1 })],
  ['extra field', JSON.stringify({ ...position, offset: 1 })]
] as const)('both lists reject a cursor with %s before querying', async (_, payload) => {
  const query = vi.fn((): never => {
    throw new Error('Unexpected database query')
  })
  const queries = new PostgresMemoryCatalogQueries({ query })
  const cursor = Buffer.from(payload).toString('base64url')

  await expect(queries.listObservations(cursor, 10, {})).rejects.toThrow(InvalidCatalogCursorError)
  await expect(queries.listExtractions(cursor, 10, {})).rejects.toThrow(InvalidCatalogCursorError)
  expect(query).not.toHaveBeenCalled()
})

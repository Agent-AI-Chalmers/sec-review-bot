import crypto from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { expect, test } from 'vitest'

import type { Pool, PoolClient } from 'pg'

import { applySchemaVersions } from '../src/database/schema-version-runner.js'

function poolWithAppliedVersions(
  rows: Array<{ version: number; name: string; checksum: string }>,
  statements: Array<{ sql: string; parameters?: unknown[] }> = []
): Pool {
  const client = {
    query: (sql: string, parameters?: unknown[]) => {
      statements.push({ sql, ...(parameters ? { parameters } : {}) })
      if (sql.includes('SELECT version, name, checksum')) {
        return Promise.resolve({ rows, rowCount: rows.length })
      }
      return Promise.resolve({ rows: [], rowCount: 0 })
    },
    release: () => undefined
  } as unknown as PoolClient
  return {
    connect: () => Promise.resolve(client)
  } as unknown as Pool
}

test('applies the complete catalog schema as version 1', async () => {
  const statements: Array<{ sql: string; parameters?: unknown[] }> = []

  await applySchemaVersions(poolWithAppliedVersions([], statements))

  const sql = await readFile(
    new URL('../src/database/schema-versions/001_initial_catalog.sql', import.meta.url),
    'utf8'
  )
  const applied = statements.findIndex((statement) => statement.sql === sql)
  expect(applied).toBeGreaterThanOrEqual(0)
  expect(statements[applied + 1]?.parameters).toStrictEqual([
    1,
    'initial_catalog',
    crypto.createHash('sha256').update(sql).digest('hex')
  ])
})

test('rejects a database schema newer than this catalog understands', async () => {
  await expect(
    applySchemaVersions(
      poolWithAppliedVersions([{ version: 2, name: 'future', checksum: 'future' }])
    )
  ).rejects.toThrow(/schema version 2 is newer/)
})

test('rejects changes to an applied schema version', async () => {
  await expect(
    applySchemaVersions(
      poolWithAppliedVersions([{ version: 1, name: 'initial_catalog', checksum: '0'.repeat(64) }])
    )
  ).rejects.toThrow(/no longer matches its checked-in SQL file/)
})

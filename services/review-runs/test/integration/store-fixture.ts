import { randomUUID } from 'node:crypto'

import { Pool } from 'pg'
import { test as base } from 'vitest'

import { ReviewRunStore, type DroppedRunRow } from '../../src/persistence/review-run-store.ts'
import { assertPublicationAxesFollowSteps } from './publication-invariants.ts'

const connectionString = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL

export function requireTestDatabase(): string {
  if (!connectionString) {
    throw new Error('TEST_DATABASE_URL is required for PostgreSQL store tests.')
  }
  return connectionString
}

export function connectorId() {
  return `test:${randomUUID()}`
}

// The observer is independent of every replica, including the one-connection
// and lock-holder cases. It also checks the invariant after a replica restarts.
export const test = base
  // oxlint-disable-next-line no-empty-pattern
  .extend('pool', ({}, { onCleanup }) => {
    const pool = new Pool({ connectionString: requireTestDatabase() })
    onCleanup(() => pool.end())
    return pool
  })
  .extend('stores', ({ pool }, { onCleanup }) => {
    const active = new Set<ReviewRunStore>()
    onCleanup(async () => {
      try {
        await assertPublicationAxesFollowSteps(
          pool,
          Array.from(active, (store) => store.connectorId)
        )
      } finally {
        await Promise.all(Array.from(active, (store) => store.close()))
      }
    })

    async function open({
      connectorId: owner = connectorId(),
      ...options
    }: {
      connectorId?: string
      claimTimeoutMs?: number
      pool?: Pool
      onDroppedRunRow?: (entry: DroppedRunRow) => void
    } = {}) {
      const store = new ReviewRunStore({
        connectionString: requireTestDatabase(),
        connectorId: owner,
        ...options
      })
      // Initialization can fail after connecting. Register the store before awaiting it.
      active.add(store)
      await store.initialize()
      return store
    }

    async function restart(store: ReviewRunStore) {
      await store.close()
      active.delete(store)
      return open({ connectorId: store.connectorId })
    }

    return { open, restart }
  })
  .extend('store', ({ stores }) => stores.open())

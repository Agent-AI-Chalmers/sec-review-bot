import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterAll, afterEach, beforeEach, expect, vi } from 'vitest'

import type { ReviewRunAdmission, ReviewRunsClient } from '../../src/review-runs/client.ts'
import type { PublishContext } from '../../src/review-runs/publish-context.ts'
import { inputBundlePublicationStore } from '../input-bundle-publication-store.ts'

// Configure file publication before loading the triggers. A previous run's object
// could otherwise satisfy a new submission even if the copy step disappeared.
const directory = await fs.mkdtempDisposable(path.join(os.tmpdir(), 'trigger-'))
vi.stubEnv('SEC_REVIEW_ARTIFACT_STORE', 'file')
const publishedRoot = path.join(directory.path, 'published')
vi.stubEnv('SEC_REVIEW_INPUT_BUNDLE_ROOT', publishedRoot)
const source = path.join(directory.path, 'bundle.tar.zst')
const bytes = Buffer.from('input bytes')
await fs.writeFile(source, bytes)
export const input_bundle = {
  uri: pathToFileURL(source).href,
  digest: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
  size_bytes: bytes.length,
  media_type: 'application/tar+zstd' as const
}
afterAll(async () => {
  vi.unstubAllEnvs()
  await directory.remove()
})

const { publishedInputBundleReference } = await import('../../src/artifacts/input-storage.ts')

// Preparation heartbeats use global intervals and cancel them via node:timers.
vi.mock(import('node:timers'), async (original) => ({
  ...(await original()),
  clearInterval: (timer) => globalThis.clearInterval(timer)
}))
beforeEach(async () => {
  await fs.rm(publishedRoot, { recursive: true, force: true })
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
})
afterEach(() => {
  vi.useRealTimers()
})

const now = '2026-01-01T00:00:00.000Z'
const pending = { status: 'pending' as const, started_at: null, finished_at: null, updated_at: now }

export function admission(
  workflow: ReviewRunAdmission['record']['workflow'],
  created = true
): ReviewRunAdmission {
  return {
    record: {
      workflow,
      run_id: 'run',
      source_platform: 'github',
      connector_id: 'github-integration:test',
      publish_context: {},
      preparation: {
        ...pending,
        status: created ? 'preparing' : 'submitted',
        started_at: now,
        finished_at: created ? null : now,
        attempt_count: 1,
        failure_code: null,
        disconnect_reason: null
      },
      execution: {
        ...pending,
        status: created ? 'pending' : 'running',
        started_at: created ? null : now
      },
      publication: pending,
      created_at: now,
      failure_code: null,
      failure_message: null,
      artifact_storage: null,
      notices: []
    },
    created,
    preparation_token: created ? 'claim' : null
  }
}

export function triggerStore() {
  const ledger = inputBundlePublicationStore()
  return {
    admitReviewRun: vi
      .fn<ReviewRunsClient['admitReviewRun']>()
      .mockImplementation(async ({ workflow }) => admission(workflow)),
    renewPreparationClaim: vi
      .fn<ReviewRunsClient['renewPreparationClaim']>()
      .mockResolvedValue(true),
    preparationHeartbeatIntervalMs: async () => 100,
    checkpointPreparationInput: vi
      .fn<ReviewRunsClient['checkpointPreparationInput']>()
      .mockResolvedValue(undefined),
    listInputBundleCandidates: vi.fn(ledger.listInputBundleCandidates),
    reserveInputBundleCandidate: vi.fn(ledger.reserveInputBundleCandidate),
    settleInputBundleCandidate: vi.fn(ledger.settleInputBundleCandidate),
    submitPreparedRun: vi.fn<ReviewRunsClient['submitPreparedRun']>().mockResolvedValue(undefined),
    failPreparation: vi
      .fn<ReviewRunsClient['failPreparation']>()
      .mockResolvedValue({ retry_scheduled: false })
  }
}

export async function expectPublished(
  store: ReturnType<typeof triggerStore>,
  context: PublishContext,
  input: Record<string, unknown>
) {
  const reference = publishedInputBundleReference(input_bundle, 'run')
  const published = { ...input, input_bundle: reference }
  expect(store.renewPreparationClaim.mock.calls).toEqual([
    ['run', 'claim'],
    ['run', 'claim']
  ])
  expect(store.listInputBundleCandidates).toHaveBeenCalledExactlyOnceWith('run', 'claim')
  expect(store.reserveInputBundleCandidate).toHaveBeenCalledExactlyOnceWith('run', 'claim', {
    reference,
    publish_context: context,
    input: published
  })
  expect(store.settleInputBundleCandidate).toHaveBeenCalledExactlyOnceWith(
    'run',
    'claim',
    reference.digest,
    'present'
  )
  expect(store.submitPreparedRun).toHaveBeenCalledExactlyOnceWith(
    'run',
    'claim',
    context,
    published
  )
  expect(store.renewPreparationClaim.mock.invocationCallOrder[1]).toBeLessThan(
    store.reserveInputBundleCandidate.mock.invocationCallOrder[0]!
  )
  expect(store.reserveInputBundleCandidate).toHaveBeenCalledBefore(store.settleInputBundleCandidate)
  expect(store.settleInputBundleCandidate).toHaveBeenCalledBefore(store.submitPreparedRun)
  expect(await fs.readFile(new URL(reference.uri), 'utf8')).toBe('input bytes')
  expect(store.failPreparation).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
}

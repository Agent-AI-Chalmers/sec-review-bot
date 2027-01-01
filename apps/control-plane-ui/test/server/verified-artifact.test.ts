import { createHash } from 'node:crypto'
import fs from 'node:fs'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import path from 'node:path'
import { PassThrough, Readable } from 'node:stream'

import { expect, test, vi } from 'vitest'

import {
  readVerifiedArtifactBuffer,
  withVerifiedArtifactFile
} from '../../server/artifacts/verified-artifact.ts'

for (const failure of ['metadata', 'storage'] as const) {
  test(`artifact ${failure} rejection closes a pending file before removing its directory`, async () => {
    // A busy filesystem can finish opening the sink after metadata rejects the download.
    // Hold the real open until failure cleanup destroys the sink, then let it finish.
    const open = fs.open
    const close = fs.close
    const rm = fsPromises.rm
    // Capture before spying; invoke with .call(this, error) below to retain the receiver.
    // oxlint-disable-next-line typescript/unbound-method
    const destroy = fs.WriteStream.prototype.destroy
    const pendingOpen = Promise.withResolvers<void>()
    const releaseOpen = Promise.withResolvers<void>()
    const sinkDestroyed = Promise.withResolvers<void>()
    let filename = ''
    // Record observations inside the spies and assert after completion, so cleanup code
    // that catches close/rm errors cannot swallow a failed ordering assertion.
    const directoryExistedAtClose: boolean[] = []
    const closesBeforeRemoval: number[] = []
    const observedClose = vi
      .spyOn(fs, 'close')
      .mockImplementation((...args: Parameters<typeof fs.close>) => {
        directoryExistedAtClose.push(fs.existsSync(path.dirname(filename)))
        return close(...args)
      })
    const delayedOpen = vi
      .spyOn(fs, 'open')
      .mockImplementation((...args: Parameters<typeof fs.open>) => {
        filename = String(args[0])
        pendingOpen.resolve()
        void releaseOpen.promise.then(() => open(...args))
      })
    const observedDestroy = vi
      .spyOn(fs.WriteStream.prototype, 'destroy')
      .mockImplementation(function (this: fs.WriteStream, error) {
        sinkDestroyed.resolve()
        return destroy.call(this, error)
      })
    const observedRemoval = vi
      .spyOn(fsPromises, 'rm')
      .mockImplementation(async (...args: Parameters<typeof fsPromises.rm>) => {
        closesBeforeRemoval.push(observedClose.mock.calls.length)
        await rm(...args)
      })
    // The implementation uses the named fs/promises export; keep it bound to the spy.
    syncBuiltinESMExports()
    let completion: Promise<void> | undefined
    try {
      completion = expect(
        withVerifiedArtifactFile(
          {
            getObject: async () => {
              if (failure === 'storage') {
                throw new Error('storage unavailable')
              }
              return { body: Readable.from(['wrong']), contentLength: 5 }
            }
          },
          {
            key: 'artifact',
            digest: `sha256:${'a'.repeat(64)}`,
            sizeBytes: 8,
            maximumSize: 8
          },
          { idleTimeoutMs: 1000, filename: 'artifact.tar.zst' },
          async () => expect.unreachable('an unverified artifact must not be served')
        )
      ).rejects.toThrow(
        failure === 'metadata' ? /artifact_identity_mismatch/ : /storage unavailable/
      )
      await pendingOpen.promise
      await sinkDestroyed.promise
      expect(observedClose).not.toHaveBeenCalled()
      expect(fs.existsSync(path.dirname(filename))).toBe(true)
      releaseOpen.resolve()
      await completion
      expect(observedClose, 'rejection must wait for the sink to close').toHaveBeenCalledTimes(1)
      expect(directoryExistedAtClose, 'the directory must survive until the sink closes').toEqual([
        true
      ])
      expect(closesBeforeRemoval, 'directory removal must start after the file closes').toEqual([1])
      expect(fs.existsSync(path.dirname(filename))).toBe(false)
    } finally {
      releaseOpen.resolve()
      try {
        await completion
      } finally {
        observedRemoval.mockRestore()
        observedDestroy.mockRestore()
        delayedOpen.mockRestore()
        observedClose.mockRestore()
        syncBuiltinESMExports()
      }
    }
  })
}

const artifact = {
  key: 'artifact',
  sizeBytes: 7,
  maximumSize: 7,
  digest: `sha256:${createHash('sha256').update('archive').digest('hex')}`
}

test('a progressing body can cross multiple idle deadlines and finish exactly at the limit', async (t) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  t.onTestFinished(() => {
    vi.useRealTimers()
  })
  const body = new PassThrough()
  const reading = readVerifiedArtifactBuffer({ getObject: async () => ({ body }) }, artifact, {
    idleTimeoutMs: 100
  })
  const observed = reading.catch((error: unknown) => error)
  for (const chunk of ['ar', 'chi', 've']) {
    await vi.advanceTimersByTimeAsync(75)
    body.write(chunk)
  }
  body.end()
  expect(await observed).toStrictEqual(Buffer.from('archive'))
  expect(vi.getTimerCount()).toBe(0)
})

test('the actual byte count, digest and byte limit must independently agree', async () => {
  for (const change of [
    { sizeBytes: 8, maximumSize: 8 },
    { digest: `sha256:${'a'.repeat(64)}` },
    { maximumSize: 6 }
  ]) {
    await expect(
      readVerifiedArtifactBuffer(
        { getObject: async () => ({ body: Readable.from(['arc', 'hive']) }) },
        { ...artifact, ...change },
        { idleTimeoutMs: 1000 }
      )
    ).rejects.toThrow('artifact_identity_mismatch')
  }
})

test('oversized metadata is rejected before reading, even if the expected length agrees', async () => {
  const body = Readable.from(['archive'])
  await expect(
    readVerifiedArtifactBuffer(
      { getObject: async () => ({ body, contentLength: 7 }) },
      { ...artifact, maximumSize: 6 },
      { idleTimeoutMs: 1000 }
    )
  ).rejects.toThrow('artifact_identity_mismatch')
  expect(body.readableDidRead).toBe(false)
  expect(body.destroyed).toBe(true)
})

test.for(['before', 'during'])(
  'caller cancellation %s storage lookup reaches the object request',
  async (when) => {
    const caller = new AbortController()
    if (when === 'before') {
      caller.abort()
    }
    const getObject = vi.fn(async (_key: string, signal: AbortSignal) => {
      if (when === 'during') {
        caller.abort()
      }
      signal.throwIfAborted()
      return { body: Readable.from(['archive']) }
    })
    await expect(
      readVerifiedArtifactBuffer({ getObject }, artifact, {
        idleTimeoutMs: 1000,
        signal: caller.signal
      })
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(getObject.mock.calls[0]?.[1].aborted).toBe(true)
  }
)

test('a verified file stays readable through the async consumer and is removed on failure', async (t) => {
  const cleanup = vi.spyOn(fsPromises, 'rm')
  syncBuiltinESMExports()
  t.onTestFinished(() => {
    cleanup.mockRestore()
    syncBuiltinESMExports()
  })
  const error = new Error('response closed')
  let filename = ''
  await expect(
    withVerifiedArtifactFile(
      { getObject: async () => ({ body: Readable.from(['arc', 'hive']) }) },
      artifact,
      { idleTimeoutMs: 1000, filename: 'download.bin' },
      async (file) => {
        filename = file.path
        expect(file.sizeBytes).toBe(7)
        expect(await fsPromises.readFile(filename, 'utf8')).toBe('archive')
        expect(cleanup).not.toHaveBeenCalled()
        throw error
      }
    )
  ).rejects.toBe(error)
  expect(path.basename(filename)).toBe('download.bin')
  expect(fs.existsSync(path.dirname(filename))).toBe(false)
})

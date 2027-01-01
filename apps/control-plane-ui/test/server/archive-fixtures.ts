import { buffer } from 'node:stream/consumers'
import { zstdCompressSync } from 'node:zlib'

import tar from 'tar-stream'
import { expect, vi, type TestContext } from 'vitest'

type ArchiveEntry = {
  name: string
  type?: tar.Header['type']
  linkname?: string
  body?: Buffer | string
}

export async function tarZstd(entries: readonly ArchiveEntry[]) {
  const pack = tar.pack()
  const bytes = buffer(pack)
  for (const { body, name, type = 'file', linkname } of entries) {
    const header = {
      name,
      type,
      ...(linkname === undefined ? {} : { linkname }),
      mode: type === 'directory' ? 0o755 : 0o644,
      size: body === undefined ? 0 : Buffer.byteLength(body),
      mtime: new Date(0),
      uid: 0,
      gid: 0
    }
    await new Promise<void>((resolve, reject) => {
      const done = (error?: Error | null) => (error ? reject(error) : resolve())
      if (body === undefined) {
        pack.entry(header, done)
      } else {
        pack.entry(header, body, done)
      }
    })
  }
  pack.finalize()
  return zstdCompressSync(await bytes)
}

export function executionEntries(runId: string) {
  return [
    {
      name: 'manifest.json',
      body: JSON.stringify({
        version: 1,
        run_id: runId,
        result: 'result.json',
        review_units: [{ id: 'unit-1', trajectories: ['artifact-tree/unit-1/review.jsonl'] }]
      })
    },
    { name: 'result.json', body: '{"status":"completed"}' },
    { name: 'artifact-tree/unit-1/review.jsonl', body: '{"event":"message"}\n' }
  ]
}

// An array has the right contents for Buffer.from but violates the parser's byte stream contract.
export function emitArrayChunks(t: TestContext) {
  const extract = tar.extract()
  extract.on('entry', (_header, stream) => {
    const iterator = stream[Symbol.asyncIterator]()
    vi.spyOn(stream, Symbol.asyncIterator).mockImplementation(async function* () {
      try {
        for (let chunk = await iterator.next(); !chunk.done; chunk = await iterator.next()) {
          expect.assert(chunk.value instanceof Uint8Array)
          yield Array.from(chunk.value)
        }
      } finally {
        await iterator.return?.()
      }
    })
  })
  const extracting = vi.spyOn(tar, 'extract').mockReturnValueOnce(extract)
  t.onTestFinished(() => {
    extracting.mockRestore()
    extract.destroy()
  })
}

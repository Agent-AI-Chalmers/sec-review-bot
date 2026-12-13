import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import tar from 'tar-stream'
import { expect, test, vi } from 'vitest'

import {
  buildMemoryTreeArtifact,
  memoryTreeObjectKey,
  readMemoryTreeArtifact
} from '../../server/memory/memory-tree-artifact.js'

const repositoryRoot = path.resolve(import.meta.dirname, '../../../..')

async function memoryTreeArchive(
  entries: Array<{
    name: string
    body?: Buffer | string
    type?: tar.Header['type']
  }>
): Promise<Buffer> {
  const pack = tar.pack()
  const chunks: Buffer[] = []
  const collecting = (async (): Promise<void> => {
    for await (const chunk of pack) {
      expect.assert(chunk instanceof Uint8Array)
      chunks.push(Buffer.from(chunk))
    }
  })()
  for (const item of entries) {
    const body =
      item.body === undefined
        ? undefined
        : Buffer.isBuffer(item.body)
          ? item.body
          : Buffer.from(item.body)
    const type = item.type ?? 'file'
    await new Promise<void>((resolve, reject) => {
      const header = {
        name: item.name,
        type,
        size: body?.length ?? 0,
        mode: type === 'directory' ? 0o755 : 0o644,
        mtime: new Date(0),
        uid: 0,
        gid: 0
      }
      const done = (error?: Error | null): void => (error ? reject(error) : resolve())
      if (body === undefined) {
        pack.entry(header, done)
      } else {
        pack.entry(header, body, done)
      }
    })
  }
  pack.finalize()
  await collecting
  return zstdCompressSync(Buffer.concat(chunks))
}

test('memory tree reader rejects non-byte chunks from its parser', async () => {
  // Array chunks preserve valid archive contents but must not be silently coerced by Buffer.from.
  const artifact = await buildMemoryTreeArtifact(new Map([['MEMORY.md', '# Index\n']]))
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
  try {
    await expect(readMemoryTreeArtifact(artifact.bytes)).rejects.toThrow(
      'invalid_memory_tree_artifact'
    )
  } finally {
    extracting.mockRestore()
    extract.destroy()
  }
})

test('TypeScript memory tree artifacts round trip deterministically', async () => {
  const content = new Map<string, string>([
    ['topics/parsing.md', '# Parsing\n'],
    ['MEMORY.md', '# Index\n']
  ])

  const first = await buildMemoryTreeArtifact(content)
  const second = await buildMemoryTreeArtifact(content)
  const restored = await readMemoryTreeArtifact(first.bytes)

  expect(first.bytes).toStrictEqual(second.bytes)
  expect(first.digest).toBe(second.digest)
  expect(first.objectKey).toBe(memoryTreeObjectKey(first.digest))
  expect(restored.get('MEMORY.md')?.toString('utf8')).toBe('# Index\n')
  expect(restored.get('topics/parsing.md')?.toString('utf8')).toBe('# Parsing\n')
})

test('TypeScript memory tree builder rejects content outside the contract', async () => {
  await expect(
    buildMemoryTreeArtifact(
      new Map([
        ['MEMORY.md', '# Index\n'],
        ['topics/data.bin', 'not markdown']
      ])
    )
  ).rejects.toThrow(/Invalid memory tree content path/)
  await expect(
    buildMemoryTreeArtifact(new Map([['topics/topic.md', '# Topic\n']]))
  ).rejects.toThrow(/requires MEMORY.md/)
})

test('file and directory names cannot overlap in a memory tree', async () => {
  await expect(
    buildMemoryTreeArtifact(
      new Map([
        ['MEMORY.md', '# Index'],
        ['topics/data.md', 'notes'],
        ['topics/data.md/chapter.md', 'chapter']
      ])
    )
  ).rejects.toThrow(/Invalid memory tree content path/)
})

test('TypeScript memory tree entry limit includes parent directories', async () => {
  const content = new Map<string, string>([['MEMORY.md', '# Index\n']])
  for (let index = 0; index < 4999; index += 1) {
    content.set(`topics/group-${index}/topic.md`, '# Topic\n')
  }

  await expect(buildMemoryTreeArtifact(content)).rejects.toThrow(/entry count limit/)
})

test('TypeScript memory tree builder uses PAX for long paths', async () => {
  const path = `topics/${'a'.repeat(101)}.md`
  const artifact = await buildMemoryTreeArtifact(
    new Map([
      ['MEMORY.md', '# Index\n'],
      [path, '# Topic\n']
    ])
  )
  const content = await readMemoryTreeArtifact(artifact.bytes)
  expect(content.get(path)?.toString()).toBe('# Topic\n')
})

test('TypeScript memory tree reader rejects duplicate directory paths', async () => {
  await expect(
    readMemoryTreeArtifact(
      await memoryTreeArchive([
        { name: 'manifest.json', body: '{"version":1}\n' },
        { name: 'memory/', type: 'directory' },
        { name: 'memory/', type: 'directory' },
        { name: 'memory/MEMORY.md', body: '# Index\n' },
        { name: 'memory/topics/', type: 'directory' }
      ])
    )
  ).rejects.toThrow(/duplicate entry: memory\//)
})

test('TypeScript reader matches the shared memory tree corpus', async () => {
  const fixtureRoot = path.join(
    repositoryRoot,
    'contracts',
    'tar-zstd-artifact',
    'profiles',
    'memory-tree',
    'v1',
    'corpus'
  )
  const manifest = JSON.parse(await readFile(path.join(fixtureRoot, 'manifest.json'), 'utf8')) as {
    corpus: Array<{ file: string; expected: 'valid' | 'invalid' }>
  }

  for (const fixture of manifest.corpus) {
    const bytes = await readFile(path.join(fixtureRoot, fixture.file))
    if (fixture.expected === 'valid') {
      await readMemoryTreeArtifact(bytes)
    } else {
      await expect(readMemoryTreeArtifact(bytes)).rejects.toSatisfy(() => true)
    }
  }
})

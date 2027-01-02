import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { expect, test } from 'vitest'

import {
  buildMemoryTreeArtifact,
  readMemoryTreeArtifact
} from '../../server/memory/memory-tree-artifact.ts'
import { emitArrayChunks, tarZstd } from './archive-fixtures.ts'

const repositoryRoot = path.resolve(import.meta.dirname, '../../../..')

test('the memory tree reader rejects non-byte chunks from its parser', async (t) => {
  const artifact = await buildMemoryTreeArtifact(new Map([['MEMORY.md', '# Index\n']]))
  emitArrayChunks(t)
  await expect(readMemoryTreeArtifact(artifact.bytes)).rejects.toThrow(
    'invalid_memory_tree_artifact'
  )
})

test('the same Markdown tree produces one object identity across input orders and PAX paths', async () => {
  const longName = 'topics/group/' + 'A'.repeat(101) + '.md'
  const content = new Map([
    [longName, Buffer.from('Résumé  ')],
    ['topics/B.md', Buffer.from('# Beta\n')],
    ['MEMORY.md', Buffer.from('# Home\n')]
  ])
  const first = await buildMemoryTreeArtifact(content)
  const second = await buildMemoryTreeArtifact(new Map([...content].toReversed()))
  const hex = createHash('sha256').update(first.bytes).digest('hex')
  expect(second).toStrictEqual({
    bytes: first.bytes,
    digest: 'sha256:' + hex,
    mediaType: 'application/tar+zstd',
    objectKey: 'memory/trees/' + hex + '/memory-tree.v1.tar.zst',
    sizeBytes: first.bytes.length
  })
  expect(first).toStrictEqual(second)
  expect(await readMemoryTreeArtifact(first.bytes)).toStrictEqual(content)
})

test('the 10,000 entry budget counts the manifest, root, index and each parent directory', async () => {
  const content = new Map([['MEMORY.md', '# Index\n']])
  // Four fixed entries include memory/topics/. Each group adds one folder and one file.
  for (let index = 0; index < 4998; index += 1) {
    content.set('topics/group-' + index + '/topic.md', '# Topic\n')
  }
  const archive = await buildMemoryTreeArtifact(content)
  expect(archive.sizeBytes).toBeGreaterThan(0)
  content.set('topics/extra.md', 'overflow')
  await expect(buildMemoryTreeArtifact(content)).rejects.toThrow(/entry count limit/)
})

test('the single-file budget accepts exactly 16 MiB of UTF-8 and rejects one more byte', async () => {
  const limit = 16 * 1024 * 1024
  const text = Buffer.alloc(limit, 'é')
  const archive = await buildMemoryTreeArtifact(new Map([['MEMORY.md', text]]))
  const restored = await readMemoryTreeArtifact(archive.bytes)
  expect(restored.get('MEMORY.md')?.equals(text)).toBe(true)
  const over = Buffer.concat([text, Buffer.from('!')])
  await expect(buildMemoryTreeArtifact(new Map([['MEMORY.md', over]]))).rejects.toThrow(
    /size limit/
  )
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

test('TypeScript memory tree reader rejects duplicate directory paths', async () => {
  await expect(
    readMemoryTreeArtifact(
      await tarZstd([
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
    corpus: Array<{
      file: string
      expected: 'valid' | 'invalid'
      entries?: Array<{ path: string; kind: string; sizeBytes: number }>
    }>
  }

  for (const fixture of manifest.corpus) {
    const bytes = await readFile(path.join(fixtureRoot, fixture.file))
    if (fixture.expected === 'valid') {
      const content = await readMemoryTreeArtifact(bytes)
      const expected = fixture.entries?.filter(
        (entry) => entry.kind === 'file' && entry.path.startsWith('memory/')
      )
      expect(
        [...content].map(([name, body]) => ({
          path: 'memory/' + name,
          kind: 'file',
          sizeBytes: body.length
        })),
        fixture.file
      ).toStrictEqual(expected)
    } else {
      await expect(readMemoryTreeArtifact(bytes), fixture.file).rejects.toThrow()
    }
  }
})

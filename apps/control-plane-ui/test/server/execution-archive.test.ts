import { readFile } from 'node:fs/promises'
import path from 'node:path'

import { expect, test } from 'vitest'

import { readExecutionArchive } from '../../server/run/execution-archive.ts'
import { emitArrayChunks, executionEntries, tarZstd } from './archive-fixtures.ts'

const repositoryRoot = path.resolve(import.meta.dirname, '../../../..')
const entries = executionEntries('run-1')

test('the execution reader rejects non-byte chunks from its parser', async (t) => {
  const bytes = await tarZstd(entries)
  emitArrayChunks(t)
  await expect(readExecutionArchive(bytes, 'run-1')).rejects.toThrow('invalid_execution_archive')
})

test('the preview keeps text verbatim and reports only sizes for binary files', async () => {
  const bytes = await tarZstd([
    ...entries,
    { name: 'artifact-tree/unit-1/', type: 'directory' },
    { name: 'artifact-tree/unit-1/notes', body: 'café\n' },
    { name: 'artifact-tree/empty', body: '' },
    { name: 'artifact-tree/nul', body: Buffer.from([0, 1, 2]) },
    { name: 'artifact-tree/binary', body: Buffer.from([0xff, 0xfa]) }
  ])
  const view = await readExecutionArchive(bytes, 'run-1')
  expect(view.files).toStrictEqual({
    ...Object.fromEntries(entries.map(({ name, body }) => [name, body])),
    'artifact-tree/unit-1/notes': 'café\n',
    'artifact-tree/empty': ''
  })
  expect(view.unpreviewableFiles).toStrictEqual({
    'artifact-tree/nul': { sizeBytes: 3 },
    'artifact-tree/binary': { sizeBytes: 2 }
  })
})

test('the 8 MiB file and 64 MiB total preview budgets count UTF-8 bytes including the manifest', async () => {
  const overhead = entries.reduce((sum, entry) => sum + Buffer.byteLength(entry.body), 0)
  const limit = 8 * 1024 * 1024
  const block = Buffer.alloc(limit, 'é')
  const bytes = await tarZstd([
    ...entries,
    { name: 'artifact-tree/oversize', body: Buffer.alloc(limit + 1, 'x') },
    ...Array.from({ length: 7 }, (_, index) => ({
      name: 'artifact-tree/block-' + index,
      body: block
    })),
    { name: 'artifact-tree/last', body: Buffer.alloc(limit - overhead, 'z') },
    { name: 'artifact-tree/extra', body: 'x' }
  ])
  const { files, unpreviewableFiles } = await readExecutionArchive(bytes, 'run-1')
  expect(files['artifact-tree/block-0']).toHaveLength(limit / 2)
  expect(files['artifact-tree/last']).toHaveLength(limit - overhead)
  expect(unpreviewableFiles).toStrictEqual({
    'artifact-tree/oversize': { sizeBytes: limit + 1 },
    'artifact-tree/extra': { sizeBytes: 1 }
  })
})

test('the manifest must belong to the requested run', async () => {
  const bytes = await tarZstd(executionEntries('run-2'))
  await expect(readExecutionArchive(bytes, 'run-1')).rejects.toThrow('invalid_execution_archive')
})

test.each([
  ['outside path', [...entries, { name: '../outside', body: 'no' }]],
  [
    'link in place of a trajectory',
    [
      ...entries.slice(0, 2),
      { name: 'artifact-tree/unit-1/review.jsonl', type: 'symlink', linkname: 'result.json' }
    ]
  ],
  ['missing manifest', entries.slice(1)],
  [
    'duplicate directory',
    [
      ...entries,
      { name: 'artifact-tree/', type: 'directory' },
      { name: 'artifact-tree/', type: 'directory' }
    ]
  ]
] as const)('the execution reader rejects %s', async (_case, items) => {
  await expect(readExecutionArchive(await tarZstd(items), 'run-1')).rejects.toThrow(
    'invalid_execution_archive'
  )
})

test('execution archive reader matches the shared profile corpus', async () => {
  const corpus = path.join(
    repositoryRoot,
    'contracts',
    'tar-zstd-artifact',
    'profiles',
    'execution-archive',
    'v1',
    'corpus'
  )
  const manifest = JSON.parse(await readFile(path.join(corpus, 'manifest.json'), 'utf8')) as {
    corpus: Array<{
      file: string
      expected: 'valid' | 'invalid'
      runId: string
      unitId: string
    }>
  }

  for (const item of manifest.corpus) {
    const read = readExecutionArchive(await readFile(path.join(corpus, item.file)), item.runId)
    if (item.expected === 'valid') {
      const { files } = await read
      const manifestText = files['manifest.json']
      expect.assert(manifestText)
      const metadata = JSON.parse(manifestText) as {
        review_units: Array<{ id: string; trajectories: string[] }>
      }
      const unit = metadata.review_units.find((entry) => entry.id === item.unitId)
      expect.assert(unit && unit.trajectories.length > 0)
      for (const trajectory of unit.trajectories) {
        expect(files[trajectory], item.file).toBeTypeOf('string')
      }
    } else {
      await expect(read, item.file).rejects.toThrow(/invalid_execution_archive/)
    }
  }
})

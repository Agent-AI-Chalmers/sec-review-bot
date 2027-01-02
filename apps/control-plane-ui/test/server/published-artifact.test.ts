import { expect, test } from 'vitest'

import { catalogArtifactReference } from '../../server/memory/artifact-reference.ts'
import { publishedExecutionArchive } from '../../server/run/artifact-reference.ts'

const digest = `sha256:${'a'.repeat(64)}`
const archiveKey = 'runs/run-1/artifacts/execution-archive.v1.tar.zst'
const archive = {
  kind: 'execution_archive',
  uri: `s3://sec-review/${archiveKey}`,
  media_type: 'application/tar+zstd',
  digest,
  size_bytes: 1024
}
const run = { run_id: 'run-1', artifact_storage: { status: 'available', artifact: archive } }

test('only the requested run with available storage can resolve its archive', () => {
  expect(publishedExecutionArchive(run, 'run-1', 'sec-review')).toStrictEqual({
    kind: 'available',
    artifact: { key: archiveKey, digest, sizeBytes: 1024, maximumSize: 128 * 1024 * 1024 }
  })
  for (const other of [
    undefined,
    { ...run, run_id: 'run-2' },
    { ...run, artifact_storage: { ...run.artifact_storage, status: 'pending' } }
  ]) {
    expect(publishedExecutionArchive(other, 'run-1', 'sec-review')).toStrictEqual({
      kind: 'invalid'
    })
  }
})

test('the complete bucket and object key must match the requested archive', () => {
  for (const uri of [
    `s3://new-bucket/${archiveKey}`,
    's3://sec-review/runs/run-2/artifacts/execution-archive.v1.tar.zst',
    's3://sec-review/runs/run-1/artifacts/other.v1.tar.zst'
  ]) {
    const artifact = { ...archive, uri }
    expect(
      publishedExecutionArchive(
        { ...run, artifact_storage: { status: 'available', artifact } },
        'run-1',
        'sec-review'
      )
    ).toStrictEqual({ kind: 'invalid' })
  }
})

test('malformed references fail before applying the byte budget', () => {
  for (const artifact of [
    null,
    undefined,
    'artifact',
    7,
    [],
    { ...archive, digest: 'sha256:xyz' },
    { ...archive, digest: `sha256:${'A'.repeat(64)}` },
    { ...archive, media_type: 'application/zstd' },
    { ...archive, size_bytes: -1 },
    { ...archive, size_bytes: 1.5 },
    { ...archive, size_bytes: 2 ** 53 },
    { ...archive, uri: 42 }
  ]) {
    expect(
      publishedExecutionArchive(
        { ...run, artifact_storage: { status: 'available', artifact } },
        'run-1',
        'sec-review'
      ),
      JSON.stringify(artifact)
    ).toStrictEqual({ kind: 'invalid' })
  }
})

test('execution archives include both byte boundaries and reject the next byte', () => {
  const limit = 128 * 1024 * 1024
  for (const size_bytes of [0, limit, limit + 1]) {
    const artifact = { ...archive, size_bytes }
    const value = publishedExecutionArchive(
      { ...run, artifact_storage: { status: 'available', artifact } },
      'run-1',
      'sec-review'
    )
    expect(value.kind).toBe(size_bytes > limit ? 'too_large' : 'available')
  }
})

test('tree keys are derived from the digest while trajectory keys belong to a writer', () => {
  const tree = `memory/trees/${'a'.repeat(64)}/memory-tree.v1.tar.zst`
  const trajectory = 'memory/trajectories/run-1.jsonl.zst'
  for (const [kind, key, media_type, maximumSize, other] of [
    [
      'tree',
      tree,
      'application/tar+zstd',
      64 * 1024 * 1024,
      tree.replace('a'.repeat(64), 'b'.repeat(64))
    ],
    ['trajectory', trajectory, 'application/zstd', 16 * 1024 * 1024, `old/${trajectory}`]
  ] as const) {
    const ref = { uri: `s3://sec-review/${key}`, digest, media_type, size_bytes: maximumSize }
    expect(catalogArtifactReference(ref, kind)).toStrictEqual({
      kind: 'available',
      artifact: { digest, key, maximumSize, sizeBytes: maximumSize }
    })
    expect(
      catalogArtifactReference({ ...ref, uri: `s3://sec-review/${other}` }, kind)
    ).toStrictEqual({ kind: 'invalid' })
    expect(catalogArtifactReference({ ...ref, size_bytes: maximumSize + 1 }, kind)).toStrictEqual({
      kind: 'too_large'
    })
  }
})

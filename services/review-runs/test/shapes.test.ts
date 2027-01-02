import { expect, test } from 'vitest'

import { normalizeArtifactStorage } from '../src/shapes.ts'

test('an available artifact storage record keeps its artifact reference', () => {
  const artifact = {
    kind: 'execution_archive' as const,
    uri: 's3://sec-review/runs/run-1/artifacts/execution-archive.v1.tar.zst',
    media_type: 'application/tar+zstd' as const,
    digest: `sha256:${'a'.repeat(64)}`,
    size_bytes: 42
  }

  expect(normalizeArtifactStorage({ status: 'available', artifact })).toStrictEqual({
    status: 'available',
    artifact
  })
})

// Execution permits optional archive fields. The stored available variant requires a reference.
test.each([{ status: 'available' as const }, { status: 'available' as const, artifact: null }])(
  'missing references identify the damaged record for %j',
  (storage) => {
    expect(() => normalizeArtifactStorage(storage, 'run 8c1f')).toThrow(/run 8c1f/)
    expect(() => normalizeArtifactStorage(storage)).toThrow(/artifact_storage/)
  }
)

test.each([
  null,
  { status: 'unavailable' as const },
  {
    status: 'failed' as const,
    error_code: 'ARTIFACT_UPLOAD_FAILED',
    message: 'Archive unavailable'
  }
])('preserves absent storage and reported failure details %j', (storage) => {
  expect(normalizeArtifactStorage(storage)).toStrictEqual(storage)
})

test('omits nullable provider fields from storage without a reference', () => {
  expect(
    normalizeArtifactStorage({ status: 'failed', artifact: null, error_code: null, message: null })
  ).toStrictEqual({ status: 'failed' })
})

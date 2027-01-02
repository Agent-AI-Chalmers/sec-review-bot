import { expect, test } from 'vitest'

import { parseExecutionArchiveArtifact } from '../src/temporal-execution-client.ts'
import { archive } from './execution-fixtures.ts'

const stored = { status: 'available', artifact: archive }

test.for([0, 42])('accepts a workflow-owned archive with %i bytes', (size_bytes) => {
  const value = { ...stored, artifact: { ...archive, size_bytes } }
  expect(parseExecutionArchiveArtifact(value, 'run-1')).toStrictEqual(value)
})

test('binds the diagnostic reference to the requested run', () => {
  expect(() => parseExecutionArchiveArtifact(stored, 'run-2')).toThrow(
    /invalid execution archive URI/
  )
})

test.for([undefined, { ...stored, status: 'unavailable' }, { status: 'available' }])(
  'requires a successful diagnostic publication %j',
  (value) => {
    expect(() => parseExecutionArchiveArtifact(value, 'run-1')).toThrow()
  }
)

const uri = archive.uri
for (const [name, change] of Object.entries({
  'wrong artifact kind': { kind: 'trajectory' },
  'wrong media type': { media_type: 'application/zstd' },
  'invalid digest': { digest: 'sha256:invalid' },
  'negative size': { size_bytes: -1 },
  'fractional size': { size_bytes: 1.5 },
  'coerced size': { size_bytes: '42' },
  'unsafe size': { size_bytes: 2 ** 53 },
  'deleted standalone trajectory': {
    uri: 's3://sec-review/runs/run-1/trajectories/review-trajectories.v1.tar.zst'
  },
  'local file URI': { uri: 'file:///tmp/execution-archive.v1.tar.zst' },
  'wrong protocol': { uri: uri.replace('s3:', 'https:') },
  'missing bucket': { uri: uri.replace('sec-review', '') },
  'URI credentials': { uri: uri.replace('sec-review', 'user@sec-review') },
  'URI port': { uri: uri.replace('sec-review', 'sec-review:9000') },
  'URI query': { uri: `${uri}?download=1` },
  'URI fragment': { uri: `${uri}#archive` }
})) {
  test(`rejects ${name}`, () => {
    const value = { ...stored, artifact: { ...archive, ...change } }
    expect(() => parseExecutionArchiveArtifact(value, 'run-1')).toThrow()
  })
}

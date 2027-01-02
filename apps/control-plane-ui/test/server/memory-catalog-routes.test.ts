import { createHash } from 'node:crypto'
import { createServer, type RequestListener } from 'node:http'
import { json } from 'node:stream/consumers'

import { expect, test, vi, type TestContext } from 'vitest'

import { createControlPlaneUiBffServer, type ArtifactStore } from '../../server/create-bff.ts'
import { MAX_REQUEST_BODY_BYTES } from '../../server/http.ts'
import { readMemoryTreeArtifact } from '../../server/memory/memory-tree-artifact.ts'
import { expectFailure, listen, loginCookie } from './support.ts'

const validMemoryWrites = {
  pause: { operation_id: 'pause-1', expected_version: 0 },
  resume: { operation_id: 'resume-1', expected_version: 1 },
  restore: { operation_id: 'restore-1', expected_active_version: 3, restored_version: 1 },
  edit: {
    operation_id: 'edit-1',
    expected_active_version: 0,
    files: { 'MEMORY.md': '# Memory\n' }
  }
}
const phases = [
  '/v1/memory-tree/versions/publications/reserve',
  '/v1/memory-tree/versions/publications/confirm',
  '/v1/memory-tree/versions'
] as const

async function memoryClient(
  t: TestContext,
  options: Partial<Parameters<typeof createControlPlaneUiBffServer>[0]> = {}
) {
  const base = await listen(
    t,
    createControlPlaneUiBffServer({
      reviewRunsUrl: 'http://127.0.0.1:1',
      reviewRunsToken: 'read-secret',
      accessToken: 'login-secret',
      memoryCatalogOperatorToken: 'catalog-secret',
      ...options
    })
  )
  const cookie = await loginCookie(base)
  const headers = { cookie, origin: base, 'content-type': 'application/json' }
  return {
    get: (path: string) => fetch(`${base}/api/memory/${path}`, { headers }),
    post: (path: string, body: string) =>
      fetch(`${base}/api/memory/${path}`, { method: 'POST', headers, body })
  }
}

test('missing Catalog configuration leaves old endpoints unmapped', async (t) => {
  const { get, post } = await memoryClient(t)
  await expectFailure(
    await post('tree/automation/pause', JSON.stringify(validMemoryWrites.pause)),
    503,
    'memory_catalog_unavailable'
  )
  await expectFailure(await get('tree'), 503, 'memory_catalog_unavailable')
  expect((await get('maintenance-control')).status).toBe(404)
  for (const path of ['pause', 'resume']) {
    const response = await post(path, '{}')
    expect(response.status).toBe(404)
  }
})

test('memory read routes preserve query parameters and project nested artifact references', async (t) => {
  const catalog = vi.fn<RequestListener>((_req, res) => {
    res.end(
      JSON.stringify({
        versions: [{ reference: { uri: 's3://example/tree', digest: 'digest' } }],
        source: { uri: 'https://example.test/issue' },
        cursor: null
      })
    )
  })
  const { get } = await memoryClient(t, {
    memoryCatalogUrl: await listen(t, createServer(catalog))
  })
  for (const [path, expected] of [
    ['tree?version=2', '/v1/memory-tree?version=2'],
    ['tree/automation', '/v1/memory-tree/automation'],
    ['overview?range=90d', '/v1/overview?range=90d'],
    ['versions?limit=50', '/v1/memory-tree/versions?limit=50'],
    ['versions/2', '/v1/memory-tree/versions/2'],
    ['extractions', '/v1/extractions'],
    ['extractions/task-2', '/v1/extractions/task-2'],
    ['observations?limit=1', '/v1/observations?limit=1']
  ] as const) {
    const response = await get(path)
    expect(response.status, path).toBe(200)
    expect(catalog.mock.calls.at(-1)?.[0].url).toBe(expected)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toStrictEqual({
      versions: [{ reference: { digest: 'digest' } }],
      source: { uri: 'https://example.test/issue' },
      cursor: null
    })
  }
  catalog.mockImplementationOnce((_req, res) => {
    res.writeHead(404).end('{"error":"version_missing"}')
  })
  await expectFailure(await get('versions/99'), 404, 'version_missing')
})

test('reads and writes use the Catalog timeout independently of Review Runs', async (t) => {
  const catalog = createServer((request, response) => {
    if (request.method === 'GET') {
      setTimeout(() => response.end('{}'), 100)
    }
  })
  const { get, post } = await memoryClient(t, {
    memoryCatalogUrl: await listen(t, catalog),
    reviewRunsRequestTimeoutMs: 20,
    memoryCatalogRequestTimeoutMs: 500
  })
  const read = await get('tree')
  expect(read.status).toBe(200)
  expect(await read.json()).toStrictEqual({})
  await expectFailure(
    await post('tree/automation/pause', JSON.stringify(validMemoryWrites.pause)),
    504,
    'memory_catalog_timeout'
  )
})

test('unreachable Catalog writes are reported as upstream failures', async (t) => {
  const { post } = await memoryClient(t, { memoryCatalogUrl: 'http://127.0.0.1:1' })
  await expectFailure(
    await post('tree/automation/pause', JSON.stringify(validMemoryWrites.pause)),
    502,
    'memory_catalog_unavailable'
  )
})

async function memoryWriteFixture(
  t: TestContext,
  options: { failedPath?: string; upload?: 'missing' | 'fails' } = {}
) {
  const writes: Array<{ path: string; body: unknown }> = []
  const sequence: string[] = []
  const catalog = createServer((request, response) => {
    void json(request)
      .then((body: unknown) => {
        const path = request.url ?? ''
        writes.push({ path, body })
        sequence.push(path)
        if (path === options.failedPath) {
          response.writeHead(409).end('{"error":"version_conflict"}')
        } else {
          response.writeHead(201).end(JSON.stringify({ resource: path }))
        }
      })
      .catch((error: unknown) =>
        response.destroy(error instanceof Error ? error : new Error('bad request'))
      )
  })
  const upload = vi.fn<NonNullable<ArtifactStore['putMemoryArtifact']>>(async () => {
    sequence.push('upload')
    if (options.upload === 'fails') {
      throw new Error('storage unavailable')
    }
  })
  const { post } = await memoryClient(t, {
    memoryCatalogUrl: await listen(t, catalog),
    artifactStore:
      options.upload === 'missing' ? undefined : { getObject: vi.fn(), putMemoryArtifact: upload }
  })
  return {
    post: (action: string, body: string) =>
      post(action === 'pause' || action === 'resume' ? `tree/automation/${action}` : action, body),
    writes,
    upload,
    sequence
  }
}

test('memory writes reject malformed JSON and non-object JSON without side effects', async (t) => {
  const fixture = await memoryWriteFixture(t)
  for (const action of Object.keys(validMemoryWrites)) {
    for (const body of ['', '{', 'null', '[]', '[{}]', '"text"', '42', 'true', 'false']) {
      const response = await fixture.post(action, body)
      expect(response.status, `${action}: ${body}`).toBe(400)
      expect(await response.json()).toStrictEqual({ error: 'invalid_request' })
    }
  }
  expect(fixture.writes).toStrictEqual([])
  expect(fixture.upload).not.toHaveBeenCalled()
})

test('memory writes require valid operation IDs before any Catalog or storage mutation', async (t) => {
  const fixture = await memoryWriteFixture(t)
  for (const [action, valid] of Object.entries(validMemoryWrites)) {
    for (const operation_id of [undefined, null, 1, true, [], {}, '', 'has space', 'has/slash']) {
      const response = await fixture.post(action, JSON.stringify({ ...valid, operation_id }))
      expect(response.status, `${action}: ${JSON.stringify(operation_id)}`).toBe(400)
      expect(await response.json()).toStrictEqual({ error: 'invalid_request' })
    }
  }
  expect(fixture.writes).toStrictEqual([])
  expect(fixture.upload).not.toHaveBeenCalled()
})

test('memory writes reject missing, coerced, fractional, negative, and unsafe counters', async (t) => {
  const fixture = await memoryWriteFixture(t)
  for (const [action, field] of [
    ['pause', 'expected_version'],
    ['resume', 'expected_version'],
    ['edit', 'expected_active_version'],
    ['restore', 'expected_active_version'],
    ['restore', 'restored_version']
  ] as const) {
    const invalid = [undefined, null, '1', true, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]
    if (action === 'restore') {
      invalid.push(0)
    }
    for (const value of invalid) {
      const response = await fixture.post(
        action,
        JSON.stringify({ ...validMemoryWrites[action], [field]: value })
      )
      expect(response.status, `${action}.${field}: ${JSON.stringify(value)}`).toBe(400)
      expect(await response.json()).toStrictEqual({ error: 'invalid_request' })
    }
  }
  expect(fixture.writes).toStrictEqual([])
  expect(fixture.upload).not.toHaveBeenCalled()
})

test('memory edits validate files before reserving or uploading artifacts', async (t) => {
  const fixture = await memoryWriteFixture(t)
  for (const files of [
    undefined,
    null,
    [],
    'content',
    1,
    { 'MEMORY.md': null },
    { 'MEMORY.md': 1 }
  ]) {
    const response = await fixture.post(
      'edit',
      JSON.stringify({ ...validMemoryWrites.edit, files })
    )
    expect(response.status).toBe(400)
    expect(await response.json()).toStrictEqual({
      error: 'invalid_memory_files'
    })
  }
  const badPath = await fixture.post(
    'edit',
    JSON.stringify({
      ...validMemoryWrites.edit,
      files: { 'MEMORY.md': '# Memory\n', '../MEMORY.md': '# Bad path\n' }
    })
  )
  expect(badPath.status).toBe(400)
  expect(await badPath.json()).toStrictEqual({
    error: 'Invalid memory tree content path: ../MEMORY.md'
  })
  expect(fixture.writes).toStrictEqual([])
  expect(fixture.upload).not.toHaveBeenCalled()
})

test('the request size limit is inclusive and runs before the first write', async (t) => {
  const { post, writes, upload } = await memoryWriteFixture(t)
  const body = JSON.stringify(validMemoryWrites.pause).padEnd(MAX_REQUEST_BODY_BYTES)
  await expectFailure(await post('pause', body + ' '), 413, 'request_too_large')
  expect(writes).toHaveLength(0)
  expect((await post('pause', body)).status).toBe(201)
  expect(writes).toHaveLength(1)
  expect(upload).not.toHaveBeenCalled()
})

test('control writes and restores forward only the requested counters and operation', async (t) => {
  const { post, writes, upload } = await memoryWriteFixture(t)
  for (const [action, body] of [
    ['pause', validMemoryWrites.pause],
    ['resume', { ...validMemoryWrites.resume, expected_version: 0 }],
    ['resume', validMemoryWrites.resume],
    ['restore', validMemoryWrites.restore]
  ] as const) {
    const response = await post(action, JSON.stringify({ ...body, actor: { id: 'untrusted' } }))
    expect(response.status).toBe(201)
    const path =
      action === 'restore' ? '/v1/memory-tree/restore' : `/v1/memory-tree/automation/${action}`
    expect(writes.at(-1)).toStrictEqual({ path, body })
  }
  expect(writes).toHaveLength(4)
  expect(upload).not.toHaveBeenCalled()
})

test.for([0, 2])(
  'edit at version %i binds all three writes to the uploaded tree',
  async (expected_active_version, t) => {
    const { post, writes, upload, sequence } = await memoryWriteFixture(t)
    const edit = { ...validMemoryWrites.edit, expected_active_version }
    const response = await post('edit', JSON.stringify(edit))
    expect(response.status).toBe(201)
    expect(await response.json()).toStrictEqual({ resource: phases[2] })
    expect(sequence).toStrictEqual([phases[0], 'upload', phases[1], phases[2]])
    const artifact = upload.mock.calls[0]?.[0]
    expect.assert(artifact)
    const { bytes } = artifact
    const hash = createHash('sha256').update(bytes).digest('hex')
    const key = `memory/trees/${hash}/memory-tree.v1.tar.zst`
    expect(await readMemoryTreeArtifact(bytes)).toStrictEqual(
      new Map([['MEMORY.md', Buffer.from(edit.files['MEMORY.md'])]])
    )
    expect(artifact).toMatchObject({
      digest: `sha256:${hash}`,
      mediaType: 'application/tar+zstd',
      sizeBytes: bytes.length,
      objectKey: key
    })
    const intent = {
      expected_active_version,
      memory_tree_reference: {
        uri: `s3://sec-review/${key}`,
        digest: `sha256:${hash}`,
        media_type: 'application/tar+zstd',
        size_bytes: bytes.length
      },
      source: { kind: 'manual', operation_id: edit.operation_id }
    }
    expect(writes).toStrictEqual(phases.map((path) => ({ path, body: intent })))
  }
)

test('invalid edits and missing upload capability stop before reservation', async (t) => {
  const { post, writes } = await memoryWriteFixture(t, { upload: 'missing' })
  await expectFailure(await post('edit', 'null'), 400, 'invalid_request')
  await expectFailure(
    await post('edit', JSON.stringify(validMemoryWrites.edit)),
    503,
    'memory_artifact_upload_unavailable'
  )
  expect(writes).toStrictEqual([])
})

test('failed uploads stop after reservation', async (t) => {
  const { post, sequence } = await memoryWriteFixture(t, { upload: 'fails' })
  await expectFailure(
    await post('edit', JSON.stringify(validMemoryWrites.edit)),
    502,
    'memory_artifact_upload_failed'
  )
  expect(sequence).toStrictEqual([phases[0], 'upload'])
})

test.for(phases)('a conflict at %s stops further writes and uploads', async (failedPath, t) => {
  const { post, writes, sequence } = await memoryWriteFixture(t, { failedPath })
  await expectFailure(
    await post('edit', JSON.stringify(validMemoryWrites.edit)),
    409,
    'version_conflict'
  )
  const expected = [phases[0], 'upload', phases[1], phases[2]]
  expect(sequence).toStrictEqual(expected.slice(0, expected.indexOf(failedPath) + 1))
  for (const { body } of writes) {
    expect(body).toStrictEqual(writes[0]?.body)
  }
})

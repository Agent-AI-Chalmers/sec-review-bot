import crypto from 'node:crypto'
import { createServer, type RequestListener } from 'node:http'
import { Readable } from 'node:stream'
import { zstdCompressSync } from 'node:zlib'

import { expect, test, vi, type TestContext } from 'vitest'

import { createControlPlaneUiBffServer, type ArtifactStore } from '../../server/create-bff.ts'
import {
  buildMemoryTreeArtifact,
  MAX_MEMORY_TREE_ARTIFACT_BYTES
} from '../../server/memory/memory-tree-artifact.ts'
import { MAX_TRAJECTORY_ARTIFACT_BYTES } from '../../server/memory/trajectory-artifact.ts'
import { expectFailure, listen, loginCookie } from './support.ts'

const version = '/versions/2'
const treeDownload = `${version}/artifact`
const extraction = '/extractions/extract-1'
const maintenanceEvents = [
  {
    seq: 1,
    event: 'message',
    message: { id: 'fixture-1', role: 'system', content: 'Maintain memory.' }
  },
  {
    seq: 2,
    event: 'message',
    message: { id: 'fixture-2', role: 'assistant', content: 'Done.', tool_calls: [] }
  }
]
const extractionEvents = [
  {
    seq: 1,
    event: 'message',
    message: {
      id: 'fixture-5',
      role: 'assistant',
      content: 'Extraction trajectory',
      tool_calls: []
    }
  }
]

function trajectory(writer: string, events: unknown[]) {
  const bytes = zstdCompressSync(
    Buffer.from(events.map((event) => JSON.stringify(event) + '\n').join(''))
  )
  const key = `memory/trajectories/${writer}/trajectory.v1.jsonl.zst`
  return {
    key,
    bytes,
    reference: {
      uri: `s3://sec-review/${key}`,
      digest: `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`,
      size_bytes: bytes.length,
      media_type: 'application/zstd'
    }
  }
}

async function memoryArtifacts(
  t: TestContext,
  options: Pick<
    Parameters<typeof createControlPlaneUiBffServer>[0],
    | 'artifactStore'
    | 'memoryCatalogRequestTimeoutMs'
    | 'artifactDownloadIdleTimeoutMs'
    | 'upstreamJsonMaxBytes'
  > = {}
) {
  const tree = await buildMemoryTreeArtifact(new Map([['MEMORY.md', '# Memory\n']]))
  const maintenance = trajectory('maintenance', maintenanceEvents)
  const extracted = trajectory('extraction', extractionEvents)
  // Distinct references on the same record reveal which source each route selected.
  const record = {
    memory_tree_reference: {
      uri: `s3://sec-review/${tree.objectKey}`,
      digest: tree.digest,
      size_bytes: tree.sizeBytes,
      media_type: tree.mediaType
    },
    trajectory_reference: extracted.reference,
    source: { kind: 'learning', trajectory_reference: maintenance.reference }
  }
  const catalog = vi.fn<RequestListener>((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(record))
  })
  const memoryCatalogUrl = await listen(t, createServer(catalog))
  const objects = new Map([
    [tree.objectKey, tree.bytes],
    [maintenance.key, maintenance.bytes],
    [extracted.key, extracted.bytes]
  ])
  const getObject = vi.fn<ArtifactStore['getObject']>(async (key) => {
    const bytes = objects.get(key)
    if (!bytes) {
      throw new Error(`Unexpected object ${key}`)
    }
    return { body: Readable.from([bytes]), contentLength: bytes.length }
  })
  const base = await listen(
    t,
    createControlPlaneUiBffServer({
      reviewRunsUrl: 'http://127.0.0.1:1',
      reviewRunsToken: 'read-secret',
      accessToken: 'login-secret',
      memoryCatalogUrl,
      memoryCatalogOperatorToken: 'catalog-secret',
      artifactStore: { getObject },
      ...options
    })
  )
  const cookie = await loginCookie(base)
  const get = (path: string) => fetch(`${base}/api/memory${path}`, { headers: { cookie } })
  return { get, catalog, getObject, record, tree, maintenance, extracted }
}

test('tree and trajectory downloads use the exact object from each Catalog record', async (t) => {
  const { get, tree, maintenance, extracted, catalog, getObject } = await memoryArtifacts(t)
  for (const [path, bytes, filename] of [
    [treeDownload, tree.bytes, 'memory-tree.v1.tar.zst'],
    [`${version}/trajectory`, maintenance.bytes, 'memory-trajectory.v1.jsonl.zst'],
    [`${extraction}/trajectory`, extracted.bytes, 'memory-trajectory.v1.jsonl.zst']
  ] as const) {
    const response = await get(path)
    expect(response.status, path).toBe(200)
    expect(response.headers.get('content-disposition')).toBe(`attachment; filename="${filename}"`)
    expect(response.headers.get('content-type')).toBe('application/octet-stream')
    expect(response.headers.get('content-length')).toBe(String(bytes.length))
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(Buffer.from(await response.arrayBuffer())).toStrictEqual(bytes)
  }
  expect(catalog.mock.calls.map(([req]) => req.url)).toStrictEqual([
    '/v1/memory-tree/versions/2',
    '/v1/memory-tree/versions/2',
    '/v1/extractions/extract-1'
  ])
  expect(getObject.mock.calls.map(([key]) => key)).toStrictEqual([
    tree.objectKey,
    maintenance.key,
    extracted.key
  ])
})

test('previews expose tree files and ordered events from the selected trajectory', async (t) => {
  const { get, catalog } = await memoryArtifacts(t)
  for (const [path, value] of [
    [`${version}/content`, { files: { 'MEMORY.md': '# Memory\n' } }],
    [`${version}/trajectory/content`, { events: maintenanceEvents }],
    [`${extraction}/trajectory/content`, { events: extractionEvents }]
  ] as const) {
    const response = await get(path)
    expect(response.status, path).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8')
    expect(await response.json()).toStrictEqual(value)
  }
  expect(catalog.mock.calls.map(([req]) => req.url)).toStrictEqual([
    '/v1/memory-tree/versions/2',
    '/v1/memory-tree/versions/2',
    '/v1/extractions/extract-1'
  ])
})

test('reorganization uses the maintainer trajectory for both representations', async (t) => {
  const { get, record, maintenance } = await memoryArtifacts(t)
  record.source.kind = 'reorganization'
  const download = await get(`${version}/trajectory`)
  expect(download.status).toBe(200)
  expect(Buffer.from(await download.arrayBuffer())).toStrictEqual(maintenance.bytes)
  const preview = await get(`${version}/trajectory/content`)
  expect(preview.status).toBe(200)
  expect(await preview.json()).toStrictEqual({ events: maintenanceEvents })
})

test('invalid identities and extraction tree requests never read Catalog or storage', async (t) => {
  const { get, catalog, getObject } = await memoryArtifacts(t)
  for (const path of [
    '/extractions/extract-1/artifact',
    '/extractions/extract-1/content',
    '/versions/0/artifact',
    '/versions/01/content',
    '/versions/abc/trajectory',
    '/extractions/invalid%2Fid/trajectory'
  ]) {
    await expectFailure(await get(path), 404, 'memory_artifact_not_found')
  }
  expect(catalog).not.toHaveBeenCalled()
  expect(getObject).not.toHaveBeenCalled()
})

test('an unavailable store is reported before Catalog lookup', async (t) => {
  const { get, catalog } = await memoryArtifacts(t, { artifactStore: undefined })
  await expectFailure(await get(treeDownload), 503, 'memory_artifact_unavailable')
  expect(catalog).not.toHaveBeenCalled()
})

test('missing and malformed Catalog records have different public errors', async (t) => {
  const { get, catalog, getObject } = await memoryArtifacts(t)
  catalog
    .mockImplementationOnce((_req, res) => {
      res.writeHead(404).end()
    })
    .mockImplementationOnce((_req, res) => {
      res.writeHead(500).end()
    })
  await expectFailure(await get(treeDownload), 404, 'memory_artifact_not_found')
  await expectFailure(await get(treeDownload), 502, 'memory_catalog_unavailable')
  for (const body of ['null', '[]', '"record"', '42', '{']) {
    catalog.mockImplementationOnce((_req, res) => {
      res.end(body)
    })
    await expectFailure(await get(treeDownload), 502, 'memory_artifact_download_failed')
  }
  expect(getObject).not.toHaveBeenCalled()
})

test('over-budget and stalled Catalog responses stop before object storage', async (t) => {
  const { get, catalog, getObject } = await memoryArtifacts(t, {
    upstreamJsonMaxBytes: 64,
    memoryCatalogRequestTimeoutMs: 150
  })
  await expectFailure(await get(treeDownload), 502, 'upstream_response_too_large')
  catalog.mockImplementationOnce((_req, res) => {
    res.write('{')
  })
  await expectFailure(await get(treeDownload), 504, 'memory_artifact_download_timeout')
  expect(getObject).not.toHaveBeenCalled()
})

test('version trajectories ignore unrelated extraction references', async (t) => {
  const { get, catalog, getObject, record } = await memoryArtifacts(t)
  for (const source of [
    undefined,
    null,
    [],
    'maintenance',
    { kind: 'manual', trajectory_reference: record.trajectory_reference }
  ]) {
    catalog.mockImplementationOnce((_req, res) => {
      res.end(JSON.stringify({ ...record, source }))
    })
    await expectFailure(await get(`${version}/trajectory`), 409, 'memory_artifact_unavailable')
  }
  expect(getObject).not.toHaveBeenCalled()
})

test('tree keys bind to the digest and each artifact type has its own size budget', async (t) => {
  const { get, record, getObject } = await memoryArtifacts(t)
  const tree = record.memory_tree_reference
  const { uri } = tree
  tree.uri = `s3://sec-review/memory/trees/${'b'.repeat(64)}/memory-tree.v1.tar.zst`
  await expectFailure(await get(treeDownload), 409, 'memory_artifact_unavailable')
  tree.uri = uri
  tree.size_bytes = MAX_MEMORY_TREE_ARTIFACT_BYTES + 1
  record.trajectory_reference.size_bytes = MAX_TRAJECTORY_ARTIFACT_BYTES + 1
  await expectFailure(await get(treeDownload), 413, 'artifact_too_large')
  await expectFailure(await get(`${extraction}/trajectory`), 413, 'artifact_too_large')
  expect(getObject).not.toHaveBeenCalled()
})

test('a wrong Content-Length closes the body before buffering any bytes', async (t) => {
  const { get, getObject } = await memoryArtifacts(t)
  const read = vi.fn()
  const body = new Readable({
    read() {
      read()
      this.push(null)
    }
  })
  getObject.mockResolvedValueOnce({ body, contentLength: MAX_MEMORY_TREE_ARTIFACT_BYTES + 1 })
  await expectFailure(await get(treeDownload), 502, 'artifact_identity_mismatch')
  expect(read).not.toHaveBeenCalled()
  expect(body.destroyed).toBe(true)
})

test('same-size substitutions fail verification even without Content-Length', async (t) => {
  const { get, getObject, tree } = await memoryArtifacts(t)
  getObject.mockResolvedValueOnce({ body: Readable.from([Buffer.alloc(tree.sizeBytes)]) })
  await expectFailure(await get(treeDownload), 502, 'artifact_identity_mismatch')
})

test('a stalled memory object is closed even after delivering its first chunk', async (t) => {
  const { get, getObject } = await memoryArtifacts(t, { artifactDownloadIdleTimeoutMs: 30 })
  const body = new Readable({ read() {} })
  body.push('x')
  t.onTestFinished(() => {
    body.destroy()
  })
  getObject.mockResolvedValueOnce({ body })
  await expectFailure(await get(treeDownload), 504, 'memory_artifact_download_timeout')
  expect(body.closed).toBe(true)
})
